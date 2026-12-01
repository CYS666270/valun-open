// Node only: the OS keychain for a profile's secrets (port of python/src/valun/keychain.py; Wave 32, Boardy #5). Imported by
// file-store.js alone, never by the browser entry (src/index.js).
//
// A profile marked "secret_storage": "os_keychain" keeps no plaintext secret in its JSON file: the agent's signing key and
// agent token (and the key of an enrollment or join whose answer is awaited) are in the keychain, under the names its
// *_ref fields give. The file layout and the keychain entries are the Python client's, so either client reads what the
// other wrote: Windows DPAPI blobs in <home>/keychain/<name>.dpapi (the user's own key, the entropy
// 'valun-keychain/1\n<name>'; Windows PowerShell's ProtectedData does the DPAPI calls), macOS /usr/bin/security (service
// io.valun.cli), Linux secret-tool. A secret is never passed on a command line. VALUN_KEYCHAIN (auto, on, off) is read as
// the Python client reads it; a profile already marked os_keychain is read from the keychain whatever it says.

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
/** [path in the state, slot, the field that names it on disk] (keychain.SLOTS). */
export const SLOTS = Object.freeze([
  [['secret'], 'signing_key', 'signing_key_ref'],
  [['agent_token'], 'agent_token', 'agent_token_ref'],
  [['pending_enrollment', 'secret'], 'pending_signing_key', 'secret_ref'],
  [['join_key', 'secret'], 'join_signing_key', 'secret_ref'],
]);
const REF_RE = /^profile:[a-z0-9][a-z0-9_-]{0,31}:[a-z_]{1,40}$/;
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

export function mode() {
  const v = String(process.env[ENV] || 'auto').trim().toLowerCase();
  if (!['auto', 'on', 'off'].includes(v)) throw new KeychainError(`${ENV} must be auto, on or off, not ${JSON.stringify(v.slice(0, 20))}`);
  return v;
}

export const refOf = (profile, slot) => `profile:${profile}:${slot}`;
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
  const input = JSON.stringify(ops.map(o => ({op: o.op, d: o.data.toString('base64'), e: o.entropy.toString('base64')})));
  let out;
  try {
    out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', DPAPI_PS],
      {input, encoding: 'utf8', timeout: TIMEOUT_MS, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']});
  } catch (e) {
    throw new KeychainError(`Windows DPAPI (PowerShell ProtectedData) failed: ${String(e.stderr || e.message).trim().slice(0, 200)}`);
  }
  const list = JSON.parse(out);
  return (Array.isArray(list) ? list : [list]).map(b => Buffer.from(b, 'base64'));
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
      fs.writeFileSync(tmp, blobs[i], {mode: 0o600, flag: 'wx'});
      fs.renameSync(tmp, file);
    });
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
        throw new KeychainError(`the macOS keychain did not give the secret back: ${String(e.stderr || e.message).trim().slice(0, 200)}`);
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
        throw new KeychainError(`the macOS keychain did not keep the secret: ${String(e.stderr || e.message).trim().slice(0, 200)}`);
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
      } catch {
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
        throw new KeychainError(`secret-tool did not keep the secret: ${String(e.stderr || e.message).trim().slice(0, 200)}`);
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
 * Read a keychain profile's secrets back (in place: `parsed` is the file's JSON; the nested ones go into their records,
 * whose secret_ref goes). Returns null, or why a secret could not be read (it is then left out).
 */
export function hydrate(parsed, filePath) {
  if (storageOf(parsed) !== OS_KEYCHAIN) return null;
  const wanted = [];
  for (const [p, , field] of SLOTS) {
    const parent = p.length === 1 ? parsed : parsed[p[0]];
    if (!isObject(parent)) continue;
    const ref = parent[field];
    if (parent[p.at(-1)] != null || !(typeof ref === 'string' && REF_RE.test(ref))) continue;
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

/**
 * What a profile's file holds of `data` (the full JSON, secrets included): for a keychain profile every secret goes to the
 * keychain first (KeychainError when it does not take one: nothing is written then) and is left out, its name in its
 * *_ref field; any other profile as it is. `data` itself is left as it is, but for its keychain_rev.
 */
export function seal(data, filePath) {
  if (storageOf(data) !== OS_KEYCHAIN) return data;
  const disk = {...data}, profile = profileName(filePath), toSet = [];
  let backend = null;
  for (const [p, slot, field] of SLOTS) {
    let parentMem, parentDisk;
    if (p.length === 1) { parentMem = data; parentDisk = disk; } else {
      parentMem = data[p[0]];
      if (!isObject(parentMem)) continue;
      parentDisk = disk[p[0]] = {...parentMem};
    }
    const value = parentMem[p.at(-1)];
    if (value === null || value === undefined) continue;
    const have = parentMem[field];
    const ref = typeof have === 'string' && REF_RE.test(have) ? have : refOf(profile, slot);
    backend ??= backendFor(homeOf(filePath), true);
    const hit = cache.get(`${backend.id}|${backend.account(ref)}`);
    if (!hit || hit[1] !== value) toSet.push([ref, value]);
    delete parentDisk[p.at(-1)];
    parentDisk[field] = ref;
  }
  if (toSet.length) {
    backend.setMany(toSet);
    disk[REV_KEY] = crypto.randomBytes(8).toString('hex');
    data[REV_KEY] = disk[REV_KEY];
  }
  if (backend) {
    for (const [p, , field] of SLOTS) {
      const parent = p.length === 1 ? disk : disk[p[0]];
      const value = p.length === 1 ? data[p[0]] : (isObject(data[p[0]]) ? data[p[0]][p[1]] : undefined);
      if (isObject(parent) && typeof parent[field] === 'string' && typeof value === 'string') {
        cache.set(`${backend.id}|${backend.account(parent[field])}`, [disk[REV_KEY] ?? null, value]);
      }
    }
  }
  return disk;
}
