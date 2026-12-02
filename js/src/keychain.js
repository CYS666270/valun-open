// Node only: the OS keychain for a profile's secrets (port of python/src/valun/keychain.py; Wave 32, Boardy #5). Imported by
// file-store.js alone, never by the browser entry (src/index.js).
//
// A profile marked "secret_storage": "os_keychain" keeps no plaintext secret in its JSON file: the agent's signing key and
// agent token, the key and one-time code of an enrollment whose answer is awaited, the key of a join whose answer is
// awaited, and the new key and nonce of a key rotation under way are in the keychain, under the names its *_ref fields
// give (SLOTS). The file layout and the keychain entries are the Python client's, so either client reads what the other
// wrote: Windows DPAPI blobs in <home>/keychain/<name>.dpapi (the user's own key, the entropy 'valun-keychain/1\n<name>';
// Windows PowerShell's ProtectedData does the DPAPI calls), macOS /usr/bin/security (service io.valun.cli), Linux
// secret-tool. A secret is never passed on a command line. VALUN_KEYCHAIN (auto, on, off) is read as the Python client
// reads it; a profile already marked os_keychain is read from the keychain whatever it says.
//
// Generations (Wave 32 red team, RT32-05; the Python module's docstring has the rules): a keychain entry a profile file
// names is never written again. A save whose secrets differ writes all of them to new names of one generation,
// profile:<profile>:<slot>@r<rev>, reads them back, and only then is the file replaced by one naming them (stage, then
// commit, or abandon when the file was not written); the generation it replaced is listed in keychain_retired and deleted
// by a save that holds the profile lock (FileStore.update). Whatever fails in a keychain program is a KeychainError that
// holds neither what it was given nor what it printed of a secret (RT32-06).

import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ENV = 'VALUN_KEYCHAIN';
export const SERVICE = 'io.valun.cli';
export const OS_KEYCHAIN = 'os_keychain';
export const FILE_0600 = 'file_0600';
export const STORAGE_KEY = 'secret_storage';
export const REV_KEY = 'keychain_rev';
export const RETIRED_KEY = 'keychain_retired';
/** [path in the state, slot, the field that names it on disk] (keychain.SLOTS; RT32-17: the enrollment code and a rotation's secrets too). */
export const SLOTS = Object.freeze([
  [['secret'], 'signing_key', 'signing_key_ref'],
  [['agent_token'], 'agent_token', 'agent_token_ref'],
  [['pending_enrollment', 'secret'], 'pending_signing_key', 'secret_ref'],
  [['pending_enrollment', 'code'], 'pending_enrollment_code', 'code_ref'],
  [['join_key', 'secret'], 'join_signing_key', 'secret_ref'],
  [['rotation_intent', 'secret'], 'rotation_signing_key', 'secret_ref'],
  [['rotation_intent', 'rotation_nonce'], 'rotation_nonce', 'nonce_ref'],
]);
export const TOP_REF_FIELDS = Object.freeze(SLOTS.filter(([p]) => p.length === 1).map(([, , field]) => field));
const REF_RE = /^profile:[a-z0-9][a-z0-9_-]{0,31}:[a-z_]{1,40}(?:@r[0-9a-f]{16})?$/;
const SECRET_RE = /^[A-Za-z0-9_.+/=-]{1,512}$/;
const TIMEOUT_MS = 30_000;
const cache = new Map();                       // `${backend id}|${account}` -> [rev, value]

export class KeychainError extends Error {
  constructor(message) {
    super(message);
    this.name = 'KeychainError';
    this.code = 'keychain_error';
  }
}

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isRef = v => typeof v === 'string' && REF_RE.test(v);

export function mode() {
  const v = String(process.env[ENV] || 'auto').trim().toLowerCase();
  if (!['auto', 'on', 'off'].includes(v)) throw new KeychainError(`${ENV} must be auto, on or off, not ${JSON.stringify(v.slice(0, 20))}`);
  return v;
}

/** profile:<profile>:<slot>, and in generation `rev` profile:<profile>:<slot>@r<rev> (RT32-05). */
export const refOf = (profile, slot, rev = null) => `profile:${profile}:${slot}${rev ? `@r${rev}` : ''}`;
export const profileName = p => { const b = path.basename(String(p)); return b.endsWith('.json') ? b.slice(0, -5) : b; };
/** The valun home a profile file belongs to: the folder above its profiles folder, else the folder it is in. */
export function homeOf(p) {
  const folder = path.dirname(path.resolve(String(p)));
  return path.basename(folder) === 'profiles' ? path.dirname(folder) : folder;
}

function defaultHome() {
  if (process.platform === 'win32') return path.resolve(process.env.APPDATA || os.homedir(), 'valun');
  if (process.platform === 'darwin') return path.resolve(os.homedir(), 'Library', 'Application Support', 'valun');
  return path.resolve(process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config'), 'valun');
}

const norm = p => (process.platform === 'win32' ? path.resolve(p).toLowerCase() : path.resolve(p));
// Python's os.path.normcase on Windows lowers the case and writes \ (path.resolve does the slashes)
const homeTag = home => crypto.createHash('sha256').update(norm(home), 'utf8').digest('hex').slice(0, 16);
const safeName = account => account.replace(/[^A-Za-z0-9_-]/g, '.');

function checkSecret(v) {
  if (!(typeof v === 'string' && SECRET_RE.test(v))) throw new KeychainError('a secret kept in the keychain is 1 to 512 characters of A-Z, a-z, 0-9 and _ . + / = -');
}

/**
 * What a keychain program printed on stderr, fit to show (the Python _said): on one line, every secret it was given cut
 * out, at most 200 characters. Never its standard output, nor Node's error message (which repeats what it printed).
 */
function said(e, secrets = []) {
  let out = String(e?.stderr ?? '').split(/\s+/).filter(Boolean).join(' ');
  for (const v of secrets) if (v) out = out.split(v).join('[secret]');
  return out.slice(0, 200);
}

/** The KeychainError of a keychain program that failed (RT32-06): a timeout, or what it said, never what it was given. */
function failed(what, e, secrets = []) {
  if (e?.code === 'ETIMEDOUT' || e?.signal) return new KeychainError(`${what}: no answer within ${TIMEOUT_MS / 1000} s`);
  const words = said(e, secrets);
  return new KeychainError(`${what} (${words || (typeof e?.status === 'number' ? `exit ${e.status}` : e?.code ?? 'error')})`);
}

// ---------------- Windows: DPAPI through Windows PowerShell's ProtectedData ----------------
const DPAPI_PS = [
  "$ErrorActionPreference='Stop'",
  'Add-Type -AssemblyName System.Security',
  '$in = [Console]::In.ReadToEnd() | ConvertFrom-Json',
  '$out = @()',
  'foreach ($x in $in) {',
  '  $d = [Convert]::FromBase64String($x.d); $e = [Convert]::FromBase64String($x.e)',
  "  if ($x.op -eq 'protect') { $r = [Security.Cryptography.ProtectedData]::Protect($d, $e, 'CurrentUser') }",
  "  else { $r = [Security.Cryptography.ProtectedData]::Unprotect($d, $e, 'CurrentUser') }",
  '  $out += [Convert]::ToBase64String($r)',
  '}',
  '[Console]::Out.Write((ConvertTo-Json -InputObject @($out) -Compress))',
].join('\n');

/** DPAPI over a batch: [{op: 'protect' | 'unprotect', data: Buffer, entropy: Buffer}] -> [Buffer]. */
export function dpapi(ops) {
  if (!ops.length) return [];
  const data = ops.map(o => o.data.toString('base64'));
  const input = JSON.stringify(ops.map((o, i) => ({op: o.op, d: data[i], e: o.entropy.toString('base64')})));
  let out;
  try {
    out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DPAPI_PS],
      {input, encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
  } catch (e) {
    throw failed('Windows DPAPI (PowerShell ProtectedData) failed', e, data);
  }
  let list;
  try {
    list = JSON.parse(out);
  } catch {
    throw new KeychainError('Windows DPAPI (PowerShell ProtectedData) answered something that is not its list of blobs');
  }
  return (Array.isArray(list) ? list : [list]).map(b => Buffer.from(String(b), 'base64'));
}

const entropyOf = ref => Buffer.from(`valun-keychain/1\n${ref}`, 'utf8');

class DpapiBackend {
  constructor(home) { this.name = 'windows_dpapi'; this.scoped = true; this.folder = path.join(path.resolve(home), 'keychain'); this.id = `dpapi:${norm(home)}`; }
  account(ref) { return ref; }
  where(ref) { return path.join(this.folder, safeName(ref) + '.dpapi'); }
  getMany(refs) {
    const present = refs.map(ref => { try { return fs.readFileSync(this.where(ref)); } catch (e) { if (e.code === 'ENOENT') return null; throw e; } });
    const ops = present.map((blob, i) => (blob ? {op: 'unprotect', data: blob, entropy: entropyOf(refs[i])} : null)).filter(Boolean);
    const plain = dpapi(ops);
    let k = 0;
    return present.map(blob => (blob ? plain[k++].toString('utf8') : null));
  }
  setMany(entries) {
    entries.forEach(([, v]) => checkSecret(v));
    const blobs = dpapi(entries.map(([ref, v]) => ({op: 'protect', data: Buffer.from(v, 'utf8'), entropy: entropyOf(ref)})));
    fs.mkdirSync(this.folder, {recursive: true, mode: 0o700});
    entries.forEach(([ref], i) => {
      const file = this.where(ref), tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
      try {
        fs.writeFileSync(tmp, blobs[i], {mode: 0o600, flag: 'wx'});
        fs.renameSync(tmp, file);
      } catch (e) {
        try { fs.unlinkSync(tmp); } catch { /* not made */ }
        throw e;
      }
    });
  }
  deleteMany(refs) {
    for (const ref of refs) {
      try { fs.unlinkSync(this.where(ref)); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
  }
}

// ---------------- macOS: /usr/bin/security ----------------
const SECURITY = '/usr/bin/security';
class MacBackend {
  constructor(home, tagged) { this.name = 'macos_keychain'; this.scoped = false; this.tag = tagged ? homeTag(home) : null; this.id = `macos:${this.tag}`; }
  account(ref) { return this.tag === null ? ref : `${ref}@${this.tag}`; }
  getMany(refs) {
    return refs.map(ref => {
      try {
        return execFileSync(SECURITY, ['find-generic-password', '-s', SERVICE, '-a', this.account(ref), '-w'],
          {encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe']}).replace(/\n$/, '');
      } catch (e) {
        if (e.status === 44) return null;
        throw failed('the macOS keychain did not give the secret back', e);
      }
    });
  }
  setMany(entries) {
    for (const [ref, v] of entries) {
      checkSecret(v);
      try {
        execFileSync(SECURITY, ['-i'], {input: `add-generic-password -U -s ${SERVICE} -a ${this.account(ref)} -w ${v}\n`,
          encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe']});
      } catch (e) {
        throw failed('the macOS keychain did not keep the secret', e, [v]);
      }
    }
  }
  deleteMany(refs) {
    for (const ref of refs) {
      try {
        execFileSync(SECURITY, ['delete-generic-password', '-s', SERVICE, '-a', this.account(ref)],
          {encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe']});
      } catch (e) {
        if (e.status === 44) continue;              // not there: nothing to delete
        throw failed('the macOS keychain did not delete the secret', e);
      }
    }
  }
}

// ---------------- Linux: secret-tool ----------------
function which(bin) {
  for (const dir of String(process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, bin);
    try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* not here */ }
  }
  return null;
}
class SecretToolBackend {
  constructor(home, tagged, binary) { this.name = 'secret_tool'; this.scoped = false; this.tag = tagged ? homeTag(home) : null; this.binary = binary; this.id = `secret-tool:${this.tag}`; }
  account(ref) { return this.tag === null ? ref : `${ref}@${this.tag}`; }
  getMany(refs) {
    return refs.map(ref => {
      try {
        const v = execFileSync(this.binary, ['lookup', 'service', SERVICE, 'account', this.account(ref)],
          {encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe']}).replace(/\n$/, '');
        return v || null;
      } catch (e) {
        if (e?.code === 'ETIMEDOUT' || e?.signal) throw failed('secret-tool did not give the secret back', e);
        return null;
      }
    });
  }
  setMany(entries) {
    for (const [ref, v] of entries) {
      checkSecret(v);
      try {
        execFileSync(this.binary, ['store', '--label', `Valun ${this.account(ref)}`, 'service', SERVICE, 'account', this.account(ref)],
          {input: v, encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['pipe', 'pipe', 'pipe']});
      } catch (e) {
        throw failed('secret-tool did not keep the secret', e, [v]);
      }
    }
  }
  deleteMany(refs) {
    for (const ref of refs) {
      try {
        execFileSync(this.binary, ['clear', 'service', SERVICE, 'account', this.account(ref)],
          {encoding: 'utf8', timeout: TIMEOUT_MS, stdio: ['ignore', 'pipe', 'pipe']});
      } catch (e) {
        throw failed('secret-tool did not delete the secret', e);
      }
    }
  }
}

/** The keychain of the profiles of `home` (required: as VALUN_KEYCHAIN=on), or null for the private profile file. */
export function backendFor(home, required = false) {
  const m = required ? 'on' : mode();
  if (m === 'off') return null;
  const isDefault = norm(home) === norm(defaultHome());
  let found = null, why = 'this system has no keychain valun can use';
  if (process.platform === 'win32') found = new DpapiBackend(home);
  else if (process.platform === 'darwin') {
    if (fs.existsSync(SECURITY)) found = new MacBackend(home, !isDefault);
    else why = `${SECURITY} is missing`;
  } else {
    const binary = which('secret-tool');
    if (binary && process.env.DBUS_SESSION_BUS_ADDRESS) found = new SecretToolBackend(home, !isDefault, binary);
    else why = binary ? 'DBUS_SESSION_BUS_ADDRESS is not set (no desktop session)' : 'secret-tool (libsecret-tools) is not installed';
  }
  if (found && m === 'auto' && !found.scoped && !isDefault) {
    found = null;
    why = 'VALUN_HOME names a folder of its own, and this keychain is one for every folder';
  }
  if (!found && m === 'on') throw new KeychainError(`${ENV}=on, but ${why}: set ${ENV}=auto or off to keep secrets in the private profile file`);
  return found;
}

export const storageOf = state => (isObject(state) && state[STORAGE_KEY] === OS_KEYCHAIN ? OS_KEYCHAIN : FILE_0600);

/**
 * What a profile file's JSON (as read, before hydrate) names in the keychain: {rev, refs {slot: ref}, retired [ref]}; null
 * for a file that is not a keychain profile's (the Python disk_view).
 */
export function diskView(data) {
  if (!isObject(data) || storageOf(data) !== OS_KEYCHAIN) return null;
  const refs = {};
  for (const [p, slot, field] of SLOTS) {
    const parent = p.length === 1 ? data : data[p[0]];
    const ref = isObject(parent) ? parent[field] : undefined;
    if (isRef(ref)) refs[slot] = ref;
  }
  const retired = data[RETIRED_KEY], rev = data[REV_KEY];
  return {rev: typeof rev === 'string' ? rev : null, refs,
    retired: Array.isArray(retired) ? [...new Set(retired.filter(isRef))].sort() : []};
}

/** Every name a diskView() gives (its refs and its retired list), for a caller that forgets them. */
export const viewRefs = view => (view ? [...Object.values(view.refs), ...view.retired] : []);

/**
 * Read a keychain profile's secrets back (in place: `parsed` is the file's JSON; the nested ones go into their records,
 * whose *_ref goes). Returns null, or why a secret could not be read (it is then left out).
 */
export function hydrate(parsed, filePath) {
  if (storageOf(parsed) !== OS_KEYCHAIN) return null;
  const wanted = [];
  for (const [p, , field] of SLOTS) {
    const parent = p.length === 1 ? parsed : parsed[p[0]];
    if (!isObject(parent)) continue;
    const ref = parent[field];
    if (parent[p.at(-1)] != null || !isRef(ref)) continue;
    wanted.push({p, field, parent, ref});
  }
  if (!wanted.length) return null;
  let backend;
  try {
    backend = backendFor(homeOf(filePath), true);
  } catch (e) {
    return String(e.message);
  }
  const rev = parsed[REV_KEY] ?? null, need = [], problems = [];
  for (const w of wanted) {
    const hit = cache.get(`${backend.id}|${backend.account(w.ref)}`);
    if (hit && rev !== null && hit[0] === rev) w.value = hit[1];
    else need.push(w);
  }
  if (need.length) {
    try {
      const got = backend.getMany(need.map(w => w.ref));
      need.forEach((w, i) => {
        w.value = got[i];
        if (got[i] !== null) cache.set(`${backend.id}|${backend.account(w.ref)}`, [rev, got[i]]);
      });
    } catch (e) {
      return String(e.message);
    }
  }
  for (const w of wanted) {
    if (w.value === null || w.value === undefined) { problems.push(`${w.ref}: not in the keychain`); continue; }
    w.parent[w.p.at(-1)] = w.value;
    if (w.p.length > 1) delete w.parent[w.field];
  }
  return problems.length ? problems.join('; ') : null;
}

/** Delete these names from the keychain, best effort: the ones that could not be deleted. */
function deleteAll(backend, refs) {
  const left = [];
  for (const ref of refs) {
    try {
      backend.deleteMany([ref]);
      cache.delete(`${backend.id}|${backend.account(ref)}`);
    } catch {
      left.push(ref);
    }
  }
  return left;
}

/** The keychain of a generation, for its garbage (null when there is none now: the names stay listed). */
function quietBackend(gen) {
  if (!gen.backend) {
    try { gen.backend = backendFor(gen.home, true); } catch { return null; }
  }
  return gen.backend;
}

/**
 * {disk, gen} for a save of the profile at `filePath` (the Python stage; RT32-05): `disk`, what its file is to hold of
 * `data` (the full JSON, secrets included; `data` is left as it is), and what was staged for it, for commit() once the
 * file is replaced or abandon() when it could not be. `prev`: diskView() of the file this save replaces (null: none);
 * `locked`: the save holds the profile lock. Secrets go under prev's names when this process knows they hold exactly
 * these values in prev's generation, else all of them under new names of a new generation, written and read back first
 * (KeychainError, the staged names deleted again, when that fails: nothing is written then). Any other profile: {disk:
 * data, gen: null}. `backend`: the keychain to use (tests; default: backendFor the profile's home).
 */
export function stage(data, filePath, prev = null, locked = false, backend = null) {
  if (storageOf(data) !== OS_KEYCHAIN) return {disk: data, gen: null};
  const pv = prev ?? {rev: null, refs: {}, retired: []};
  const profile = profileName(filePath);
  const disk = {...data}, copied = new Map(), want = new Map(), carried = new Map(), where = new Map();
  for (const [p, slot, field] of SLOTS) {
    let parentMem, parentDisk;
    if (p.length === 1) { parentMem = data; parentDisk = disk; } else {
      parentMem = data[p[0]];
      if (!isObject(parentMem)) continue;
      parentDisk = copied.get(p[0]);
      if (!parentDisk) {                              // once per record: a record with two secrets is copied once
        parentDisk = {...parentMem};
        copied.set(p[0], parentDisk);
        disk[p[0]] = parentDisk;
      }
    }
    const value = parentMem[p.at(-1)], have = parentMem[field];
    delete parentDisk[p.at(-1)];                      // never a secret in the file
    delete parentDisk[field];
    if (value !== null && value !== undefined) {
      checkSecret(value);
      want.set(slot, value);
      where.set(slot, [parentDisk, field]);
    } else if (isRef(have) && pv.refs[slot] === have) {
      carried.set(slot, have);                        // unreadable here: its name stays, untouched
      parentDisk[field] = have;
    }
  }
  const gen = {home: homeOf(filePath), backend, rev: pv.rev, values: new Map(), staged: [], garbage: [], locked, top: {}};
  if (want.size) {
    backend = gen.backend = backend ?? backendFor(gen.home, true);
    const reuse = pv.rev !== null && [...want].every(([s, v]) => {
      const hit = Object.hasOwn(pv.refs, s) ? cache.get(`${backend.id}|${backend.account(pv.refs[s])}`) : undefined;
      return hit !== undefined && hit[0] === pv.rev && hit[1] === v;
    });
    let refs;
    if (reuse) {
      refs = new Map([...want.keys()].map(s => [s, pv.refs[s]]));
    } else {
      gen.rev = crypto.randomBytes(8).toString('hex');
      refs = new Map([...want.keys()].map(s => [s, refOf(profile, s, gen.rev)]));
      gen.staged = [...refs.values()];
      try {
        backend.setMany([...want].map(([s, v]) => [refs.get(s), v]));
        const back = backend.getMany(gen.staged);
        [...want.values()].forEach((v, i) => {
          if (back[i] !== v) throw new KeychainError(`the keychain gave back another value than it was given for ${gen.staged[i]}; nothing was written`);
        });
      } catch (e) {
        abandon(gen);
        throw e;
      }
    }
    for (const [s, v] of want) gen.values.set(refs.get(s), v);
    for (const [s, [parentDisk, field]] of where) parentDisk[field] = refs.get(s);
  }
  const named = new Set([...gen.values.keys(), ...carried.values()]);
  const gone = Object.values(pv.refs).filter(r => !named.has(r));        // the generation this file replaces
  let retired = pv.retired.filter(r => !named.has(r));
  if (locked && retired.length && quietBackend(gen) !== null) retired = deleteAll(gen.backend, retired);   // named by no file
  if (gen.rev !== null && (gen.values.size || carried.size)) disk[REV_KEY] = gen.rev;
  else delete disk[REV_KEY];
  const list = [...new Set([...gone, ...retired])].sort();
  if (list.length) disk[RETIRED_KEY] = list;
  else delete disk[RETIRED_KEY];
  gen.garbage = locked ? [...new Set(gone)].sort() : [];
  for (const k of [...TOP_REF_FIELDS, REV_KEY, RETIRED_KEY]) gen.top[k] = Object.hasOwn(disk, k) ? disk[k] : null;
  return {disk, gen};
}

/**
 * After the profile's file was replaced by the `disk` stage() gave: the cache learns the new generation, `state` (in
 * memory) names what the file names (keychain_rev, keychain_retired, the top-level *_ref fields), and a locked save's
 * replaced generation is deleted (best effort). Never throws.
 */
export function commit(state, gen) {
  if (!gen) return;
  if (gen.backend) for (const [ref, value] of gen.values) cache.set(`${gen.backend.id}|${gen.backend.account(ref)}`, [gen.rev, value]);
  for (const [k, v] of Object.entries(gen.top)) {
    if (v === null || v === undefined) delete state[k];
    else state[k] = Array.isArray(v) ? [...v] : v;
  }
  if (gen.garbage.length && quietBackend(gen) !== null) deleteAll(gen.backend, gen.garbage);
}

/** After a save whose file was not replaced: the names stage() wrote for it go again (best effort). Never throws. */
export function abandon(gen) {
  if (!gen || !gen.staged.length || !gen.backend) return;
  deleteAll(gen.backend, gen.staged);
  gen.staged = [];
}
