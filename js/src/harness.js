// Wave 35 (valun 0.8.23; WIRE-SPEC-W35 section 3.2): the harness verifier, a port of python/src/valun/harness.py's
// checks. Nothing here runs a job: the entry bundle's sandbox (run_harness_job) stays in Python. What is here gives the
// Python answer, field for field (spec/vectors/wave35-patch-audit.json pins the two; js/test/patch-audit.test.js):
//
//   parseJobSpec(job)                a valun-harness-job/1 of either job type, validated and normalised: an entry
//                                    bundle (validateHarnessJob) or a patch-audit job; or a buyer's description (its
//                                    first valun-harness-job/1 object, else its first ```diff / ```patch block).
//   auditUnifiedPatch(patch, opts)   the deterministic audit of a unified diff: its form (hunk_integrity_ok,
//                                    problems), unsafe and sensitive paths, secrets in added lines, counts, clean.
//   checkPatchApplies(patch, files)  do its hunks apply to the files at their stated lines (no offset, no fuzz)?
//   runPatchAudit(job)               a patch-audit job's valun-harness-result/1. Pure: the same job, the same result.
//   verifyHarnessResult(result, job) a valun-harness-result/1 of its form, consistent, and (with the job) exactly the
//                                    audit run again here.
//   verifyDeliverable(d, job)        a valun-deliverable/1 of its form and (with the job) bound to that bundle.
//
// Browser-safe: no Node built-in.

import {utf8} from './bytes.js';
import {ValunError} from './errors.js';
import {canonicalStrict, sha256Hex} from './protocol.js';
import {cmpCodePoints, cpLength, isDict} from './py.js';

export const HARNESS_JOB_PROTOCOL = 'valun-harness-job/1';
export const DELIVERABLE_PROTOCOL = 'valun-deliverable/1';
export const HARNESS_RESULT_PROTOCOL = 'valun-harness-result/1';
export const HARNESS_SERVICES = Object.freeze(['repro-check', 'diff-fuzz', 'patch-audit']);
export const BACKENDS = Object.freeze(['docker', 'isolated-subprocess']);
export const JOB_KEYS = Object.freeze(['protocol', 'service', 'entry', 'files']);
export const JOB_OPTIONAL_KEYS = Object.freeze(['question']);
export const MAX_FILES = 32;
export const MAX_TOTAL_BYTES = 262_144;
export const MAX_SEGMENTS = 7;
export const QUESTION_MAX = 2000;
export const OUTPUT_PREVIEW_MAX = 65_536;
export const FINDINGS_MAX = 50;
export const FINDING_SEVERITIES = Object.freeze(['info', 'warning', 'error']);
export const FINDING_KINDS = Object.freeze(['timeout', 'exit', 'output_truncated', 'program']);
export const REVIEW_TEXT_MAX = 20_000;
export const DELIVERABLE_KEYS = Object.freeze(['protocol', 'service', 'bundle_sha256', 'execution', 'findings', 'model_review',
  'limitations']);
export const EXECUTION_KEYS = Object.freeze(['backend', 'exit_code', 'timed_out', 'duration_ms', 'stdout_sha256', 'stderr_sha256',
  'stdout_preview', 'stderr_preview']);

export const JOB_RUN_ENTRY = 'run-entry';
export const JOB_PATCH_AUDIT = 'patch-audit';
export const JOB_TYPES = Object.freeze([JOB_RUN_ENTRY, JOB_PATCH_AUDIT]);
export const PATCH_JOB_KEYS = Object.freeze(['protocol', 'job_type', 'patch']);
export const PATCH_JOB_OPTIONAL_KEYS = Object.freeze(['files', 'forbid_paths', 'require_tests']);
export const PATCH_MAX_BYTES = 262_144;
export const FORBID_PATHS_MAX = 50;
export const AUDIT_LIST_MAX = 100;
export const VERDICTS = Object.freeze(['clean', 'flagged']);
export const DEV_NULL = '/dev/null';
/** [name, pattern] over each added line (harness.SECRET_PATTERNS; ASCII-only, so both engines agree). */
export const SECRET_PATTERNS = Object.freeze([
  ['private-key', /PRIVATE KEY-----/],
  ['github-token', /(?<![A-Za-z0-9_])gh[pousr]_[A-Za-z0-9]{20,}/],
  ['github-pat', /github_pat_/],
  ['aws-access-key-id', /(?<![A-Za-z0-9])(?:AKIA|ASIA)[0-9A-Z]{16}/],
  ['sk-api-key', /(?<![A-Za-z0-9_-])sk-[A-Za-z0-9_-]{20,}/],
].map(Object.freeze));
export const KEY_FILE_PREFIXES = Object.freeze(['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519']);
export const TEST_SEGMENTS = Object.freeze(['test', 'tests', 'spec', 'specs', '__tests__']);
export const TEST_MARKERS = Object.freeze(['_test.', '.test.', '_spec.', '.spec.']);
export const LIMITATION_PATCH_AUDIT = 'Nothing ran: the patch text was read in-process by a deterministic analyzer. A clean verdict '
  + 'means none of its checks fired, not that the patch is correct or safe to merge.';
export const LIMITATION_SECRETS = 'Secrets are looked for in added lines only, by a fixed list of token patterns (private keys, '
  + 'GitHub, AWS and sk- keys); a secret in any other form is not found.';
export const LIMITATION_APPLY = 'applies_cleanly: each hunk was matched against the given files at its stated lines (no offset, '
  + 'no fuzz) in memory; git was not run.';
export const RESULT_KEYS = Object.freeze(['protocol', 'job_type', 'job_sha256', 'patch_sha256', 'verdict', 'patch_audit',
  'limitations']);
export const PATCH_AUDIT_KEYS = Object.freeze(['clean', 'hunk_integrity_ok', 'problems', 'unsafe_paths', 'sensitive_paths',
  'secret_findings', 'files_changed', 'paths', 'lines_added', 'lines_removed', 'touches_tests', 'require_tests',
  'applies_cleanly', 'apply_problems']);
const AUDIT_BOOLS = ['clean', 'hunk_integrity_ok', 'touches_tests', 'require_tests'];
const AUDIT_LISTS = ['problems', 'unsafe_paths', 'sensitive_paths', 'secret_findings', 'paths', 'apply_problems'];
const AUDIT_COUNTS = ['files_changed', 'lines_added', 'lines_removed'];
const JOB_SCAN_MAX = 200;

const PATH_RE = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+){0,6}$/;
const RESERVED_NAMES = new Set(['CON', 'PRN', 'AUX', 'NUL', ...Array.from({length: 10}, (_, i) => `COM${i}`),
  ...Array.from({length: 10}, (_, i) => `LPT${i}`)]);
const ENTRY_EXTENSIONS = ['.py', '.js'];
const HEX64_RE = /^[0-9a-f]{64}$/;
const HUNK_RE = /^@@ -([0-9]{1,9})(?:,([0-9]{1,9}))? \+([0-9]{1,9})(?:,([0-9]{1,9}))? @@/;
const FENCE_OPEN_RE = /^(`{3,})[ \t]*(?:diff|patch)[ \t]*$/;
const FENCE_CLOSE_RE = /^(`{3,})[ \t]*$/;
const FORBID_RE = /^[\x20-\x5b\x5d-\x7e]{1,256}$/;
const CONTROL_RE = /[\x00-\x1f\x7f]/;
const DRIVE_RE = /^[A-Za-z]:/;
const LONE_SURROGATE = /\p{Cs}/u;
// git's extended header lines that name a path (`rename old` / `rename new`: git's older spelling, still read by git
// apply), and those that carry a file mode (harness._NAME_WORDS, _MODE_WORDS).
const NAME_WORDS = [['rename from ', 'from'], ['rename to ', 'to'], ['rename old ', 'from'], ['rename new ', 'to'],
  ['copy from ', 'from'], ['copy to ', 'to']];
const MODE_WORDS = ['old mode ', 'new mode ', 'new file mode ', 'deleted file mode '];
const MODE_RE = /^[0-7]{6}$/;
const STAMP_SPACES = 8;
// What macOS (HFS+) drops from a file name (git's is_hfs_dotgit list).
const HFS_IGNORABLE_RE = /[\u200c-\u200f\u202a-\u202e\u206a-\u206f\ufeff]/g;
const C_ESCAPES = new Map([['\\', 0x5c], ['"', 0x22], ['a', 0x07], ['b', 0x08], ['t', 0x09], ['n', 0x0a], ['v', 0x0b],
  ['f', 0x0c], ['r', 0x0d]]);
// The Python client's _unsafe_text (client.js unsafeText): controls but tab, LF and CR, format, surrogate, private-use,
// unassigned and the other Default_Ignorable_Code_Point characters.
const UNSAFE_CATEGORY = /^[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]$/u;
const IGNORABLE = [[0x034F, 0x034F], [0x115F, 0x1160], [0x17B4, 0x17B5], [0x180B, 0x180F], [0x3164, 0x3164],
  [0xFE00, 0xFE0F], [0xFFA0, 0xFFA0], [0xE0100, 0xE01EF]];

/** A job refused before anything else happens (harness.HarnessValidationError): code and the field (or path) to blame. */
export class HarnessValidationError extends Error {
  constructor(code, message, field = null) {
    super(message);
    this.name = 'HarnessValidationError';
    this.code = code;
    this.field = field;
  }
}

function refuse(code, message, field = null) {
  throw new HarnessValidationError(code, message, field);
}

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const keysOf = o => Object.keys(o);
const sameKeys = (o, keys) => { const k = keysOf(o); return k.length === keys.length && keys.every(x => own(o, x)); };
const firstMissingOrExtra = (o, keys) => keys.find(k => !own(o, k))
  ?? keysOf(o).filter(k => !keys.includes(k)).sort(cmpCodePoints)[0];
const safeInt = v => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
const isHex64 = v => typeof v === 'string' && HEX64_RE.test(v);
const noCr = line => (line.endsWith('\r') ? line.slice(0, -1) : line);
const lower = s => s.replace(/[A-Z]/g, c => String.fromCharCode(c.charCodeAt(0) + 32));
const byteLength = s => utf8(s).length;

function unsafeText(s) {
  for (const ch of s) {
    if (ch === '\t' || ch === '\n' || ch === '\r') continue;
    const cp = ch.codePointAt(0);
    if (UNSAFE_CATEGORY.test(ch) || IGNORABLE.some(([lo, hi]) => lo <= cp && cp <= hi)) return true;
  }
  return false;
}

/** os.path.splitext(path)[1]: the extension of the last segment, its leading dots not counted. */
function extensionOf(path) {
  const base = path.slice(path.lastIndexOf('/') + 1);
  let k = 0;
  while (base[k] === '.') k++;
  const i = base.lastIndexOf('.');
  return i >= k && i > 0 ? base.slice(i) : '';
}

// ---------- the entry bundle (valun-harness-job/1 without job_type) ----------
function pathProblem(path) {
  if (typeof path !== 'string' || !path) return 'a path is text';
  if (path.includes('\x00')) return 'a path holds a NUL';
  if (path.includes('\\')) return 'a path uses / only, never a backslash';
  if (path.startsWith('/') || DRIVE_RE.test(path)) return 'a path is relative: no leading / and no drive';
  if (!PATH_RE.test(path)) return `a path is at most ${MAX_SEGMENTS} segments of letters, digits, -, _ and .`;
  for (const seg of path.split('/')) {
    if (/^\.+$/.test(seg)) return 'a path never holds . or .. segments';
    if (seg.endsWith('.')) return 'a path segment never ends with a dot (Windows drops it)';
    if (RESERVED_NAMES.has(seg.split('.')[0].toUpperCase())) return `${seg} is a Windows device name`;
  }
  return null;
}

/** Refuse duplicate paths in any letter case, and a path that is both a file and a folder (`seen`: lower -> path). */
function checkFolders(seen) {
  for (const [key, path] of seen) {
    const parts = key.split('/');
    for (let n = 1; n < parts.length; n++) {
      const folder = parts.slice(0, n).join('/');
      if (seen.has(folder)) refuse('duplicate_path', `${seen.get(folder)} is a file and also a folder of ${path}`, path);
    }
  }
}

/** harness.validate_harness_job: the entry bundle, checked and normalised (HarnessValidationError otherwise). */
export function validateHarnessJob(job) {
  if (!isDict(job)) refuse('bad_job', 'a job is a JSON object');
  for (const k of JOB_KEYS) if (!own(job, k)) refuse('missing_field', `the job has no ${k}`, k);
  const extra = keysOf(job).filter(k => !JOB_KEYS.includes(k) && !JOB_OPTIONAL_KEYS.includes(k)).sort(cmpCodePoints);
  if (extra.length) refuse('unknown_field', `the job has a field '${extra[0]}' that valun-harness-job/1 does not have`, extra[0]);
  if (job.protocol !== HARNESS_JOB_PROTOCOL) refuse('wrong_protocol', `the job is not ${HARNESS_JOB_PROTOCOL}`, 'protocol');
  if (!HARNESS_SERVICES.includes(job.service)) refuse('bad_service', `service is one of ${HARNESS_SERVICES.join(', ')}`, 'service');
  const files = job.files;
  if (!Array.isArray(files) || files.length < 1 || files.length > MAX_FILES) refuse('bad_files', `a job has 1 to ${MAX_FILES} files`, 'files');
  const out = [], seen = new Map();
  let total = 0;
  files.forEach((f, i) => {
    if (!(isDict(f) && sameKeys(f, ['path', 'content']))) refuse('bad_file', 'each file is {path, content}', `files[${i}]`);
    const {path, content} = f;
    const why = pathProblem(path);
    if (why) refuse('bad_path', why, `files[${i}].path`);
    if (typeof content !== 'string') refuse('bad_content', 'a file content is text', path);
    if (content.includes('\x00')) refuse('bad_content', 'a file content holds a NUL', path);
    if (LONE_SURROGATE.test(content)) refuse('bad_content', 'a file content is not valid Unicode (a lone surrogate)', path);
    total += byteLength(content);
    if (total > MAX_TOTAL_BYTES) refuse('too_large', `the files hold more than ${MAX_TOTAL_BYTES} bytes of UTF-8`, 'files');
    const key = path.toLowerCase();
    if (seen.has(key)) refuse('duplicate_path', `${path} and ${seen.get(key)} are the same path in some letter case`, path);
    seen.set(key, path);
    out.push({path, content});
  });
  checkFolders(seen);
  const entry = job.entry;
  if (typeof entry !== 'string' || !out.some(f => f.path === entry)) refuse('bad_entry', 'the entry is the path of one of its files', 'entry');
  if (!ENTRY_EXTENSIONS.includes(extensionOf(entry))) refuse('bad_entry', 'the entry is a .py or .js file', 'entry');
  const norm = {protocol: HARNESS_JOB_PROTOCOL, service: job.service, entry, files: out};
  if (own(job, 'question')) {
    const q = job.question;
    if (typeof q !== 'string' || cpLength(q) > QUESTION_MAX || unsafeText(q)) {
      refuse('bad_question', `the question is text of at most ${QUESTION_MAX} characters, without control, bidi or invisible `
        + 'characters', 'question');
    }
    norm.question = q;
  }
  return norm;
}

/** harness.bundle_sha256: the SHA-256 a deliverable binds its bundle by. */
export const bundleSha256 = job => sha256Hex(canonicalStrict(validateHarnessJob(job)));

// ---------- the patch-audit analyzer ----------
function decodeUtf8(bytes) {
  try {
    return new TextDecoder('utf-8', {fatal: true, ignoreBOM: true}).decode(new Uint8Array(bytes));
  } catch {
    return null;
  }
}

/** [name, rest] of the C-quoted name git writes at the start of `s`, or [null, ''] (harness._unquote). */
function unquote(s) {
  const out = [];
  let i = 1;
  while (i < s.length) {
    const ch = s[i];
    if (ch === '"') {
      const name = decodeUtf8(out);
      return name === null ? [null, ''] : [name, s.slice(i + 1)];
    }
    if (ch === '\\') {
      const e = s.slice(i + 1, i + 2);
      if (e && C_ESCAPES.has(e)) {
        out.push(C_ESCAPES.get(e));
        i += 2;
        continue;
      }
      const o = s.slice(i + 1, i + 4);
      if (o.length === 3 && /^[0-3][0-7]{2}$/.test(o)) {
        out.push(parseInt(o, 8));
        i += 4;
        continue;
      }
      return [null, ''];
    }
    const c = String.fromCodePoint(s.codePointAt(i));
    out.push(...utf8(c));
    i += c.length;
  }
  return [null, ''];
}

function headerName(rest, cutTab) {
  if (rest.startsWith('"')) return unquote(rest)[0];
  return cutTab ? rest.split('\t')[0] : rest;
}

function gitHeaderNames(rest) {
  if (rest.startsWith('"')) {
    const [a, tail0] = unquote(rest);
    if (a === null || !tail0.startsWith(' ')) return null;
    const tail = tail0.slice(1);
    const b = tail.startsWith('"') ? unquote(tail)[0] : tail;
    return b === null ? null : [a, b];
  }
  const half = Math.floor((rest.length - 1) / 2);
  if (rest.length % 2 === 1 && rest[half] === ' ' && rest.startsWith('a/') && rest.slice(half + 1).startsWith('b/')
      && rest.slice(2, half) === rest.slice(half + 3)) return [rest.slice(0, half), rest.slice(half + 1)];
  return null;
}

/** harness._mode_problem: symlink_mode, gitlink_mode, bad_file_mode, or null for a regular file's mode. */
function modeProblem(mode) {
  if (!MODE_RE.test(mode)) return 'bad_file_mode';
  const kind = parseInt(mode, 8) & 0o170000;
  if (kind === 0o120000) return 'symlink_mode';
  if (kind === 0o160000) return 'gitlink_mode';
  return kind === 0o100000 ? null : 'bad_file_mode';
}

/** harness._stamp_cuts: an unquoted ---/+++ name cut before each of its last STAMP_SPACES spaces (a timestamp). */
function stampCuts(name) {
  const at = [];
  for (let k = name.indexOf(' '); k >= 0; k = name.indexOf(' ', k + 1)) at.push(k);
  return at.slice(-STAMP_SPACES).map(k => name.slice(0, k));
}

/** harness._segment: ASCII lower case, without HFS+-ignored characters and the trailing dots and spaces Windows drops. */
const segment = seg => lower(seg).replace(HFS_IGNORABLE_RE, '').replace(/[. ]+$/, '');

function stripPrefix(token) {
  const i = token.indexOf('/');
  return i > 0 ? token.slice(i + 1) : token;
}

function badPath(s) {
  if (!s || CONTROL_RE.test(s) || s.includes('\\') || s.startsWith('/') || DRIVE_RE.test(s)) return true;
  return s.split('/').some(seg => {
    const n = segment(seg);
    return n === '' || n === '.git' || n === 'git~1';
  });
}

function forbidden(path, forbidPaths) {
  const p = path.split('/').map(segment).join('/');
  const base = p.slice(p.lastIndexOf('/') + 1);
  for (const f0 of forbidPaths) {
    const f = lower(f0);
    if (f.startsWith('*.')) {
      if (base.endsWith(f.slice(1))) return true;
    } else if (f.endsWith('/')) {
      if (p.startsWith(f)) return true;
    } else if (p === f || p.startsWith(f + '/')) return true;
  }
  return false;
}

/** harness.is_sensitive_path: CI configuration, .env files, Dockerfiles, keys, or one of forbidPaths. */
export function isSensitivePath(path, forbidPaths = []) {
  const segs = path.split('/').map(segment);
  const base = segs[segs.length - 1];
  if (segs.some(s => s === '.github' || s === '.circleci' || s.startsWith('.gitlab-ci') || s === '.env' || s.startsWith('.env.'))) return true;
  if (base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile') || base === 'jenkinsfile') return true;
  if (base.endsWith('.pem') || base.endsWith('.key') || KEY_FILE_PREFIXES.some(k => base.startsWith(k))) return true;
  return forbidden(path, forbidPaths);
}

/** harness.is_test_path. */
export function isTestPath(path) {
  const segs = lower(path).split('/');
  const base = segs[segs.length - 1];
  return segs.slice(0, -1).some(s => TEST_SEGMENTS.includes(s)) || base.startsWith('test') || TEST_MARKERS.some(m => base.includes(m));
}

const newBlock = (git, at) => ({git, at, minus: null, plus: null, headers: false, hdr: null, from: null, to: null, copy: false,
  new_file: false, deleted: false, binary: false, hunks: [], bad_names: [], stamp_names: [], special_mode: false});

function readHunk(lines, i, os, oc, ns, nc) {
  const body = [], n = lines.length;
  let ro = oc, rn = nc, j = i + 1, broken = false;
  while ((ro > 0 || rn > 0) && j < n) {
    const raw = lines[j];
    const c = raw.slice(0, 1);
    let kind, content;
    if (raw === '') [kind, content] = [' ', ''];
    else if (c === ' ' || c === '-' || c === '+') [kind, content] = [c, raw.slice(1)];
    else if (c === '\\' && body.length) {
      body[body.length - 1][2] = true;
      j++;
      continue;
    } else break;
    if ((kind === ' ' && (ro === 0 || rn === 0)) || (kind === '-' && ro === 0) || (kind === '+' && rn === 0)) {
      broken = true;
      break;
    }
    if (kind !== '+') ro--;
    if (kind !== '-') rn--;
    body.push([kind, content, false]);
    j++;
  }
  broken = broken || ro !== 0 || rn !== 0;
  if (j < n && lines[j].startsWith('\\') && body.length) {
    body[body.length - 1][2] = true;
    j++;
  }
  return [{at: i + 1, os, oc, ns, nc, lines: body}, j, broken];
}

function parsePatch(text) {
  const lines = text.split('\n');
  if (text.endsWith('\n')) lines.pop();
  const n = lines.length, problems = [], blocks = [];
  let cur = null, i = 0, afterHunk = false;
  while (i < n) {
    const line = noCr(lines[i]), at = i + 1;
    if (line.startsWith('diff --git ')) {
      cur = newBlock(true, at);
      blocks.push(cur);
      cur.hdr = gitHeaderNames(line.slice(11));
      afterHunk = false;
      i++;
      continue;
    }
    if (line.startsWith('--- ') && i + 1 < n && noCr(lines[i + 1]).startsWith('+++ ')) {
      if (cur === null || !cur.git || cur.headers) {
        cur = newBlock(false, at);
        blocks.push(cur);
      }
      for (const [key, rest, where] of [['minus', line.slice(4), at], ['plus', noCr(lines[i + 1]).slice(4), at + 1]]) {
        let name = headerName(rest, true);
        if (name === null) {
          problems.push(`bad_quoted_path at line ${where}`);
          cur.bad_names.push(rest);
          cur[key] = name;
          continue;
        }
        if (!rest.startsWith('"')) {
          if (name.startsWith(`${DEV_NULL} `)) name = DEV_NULL;      // git's is_dev_null: /dev/null and then a timestamp
          cur.stamp_names.push(...stampCuts(name));
        }
        cur[key] = name;
      }
      cur.headers = true;
      afterHunk = false;
      i += 2;
      continue;
    }
    if (line.startsWith('@@')) {
      const m = HUNK_RE.exec(line);
      if (!m) {
        problems.push(`bad_hunk_header at line ${at}`);
        afterHunk = false;
        i++;
        continue;
      }
      const [hunk, next, broken] = readHunk(lines, i, Number(m[1]), Number(m[2] ?? '1'), Number(m[3]), Number(m[4] ?? '1'));
      i = next;
      if (broken) problems.push(`hunk_count_mismatch at line ${at}`);
      if (cur === null || !cur.headers) problems.push(`hunk_without_file_header at line ${at}`);
      else cur.hunks.push(hunk);
      afterHunk = !broken;
      continue;
    }
    const c = line.slice(0, 1);
    if (afterHunk && (c === ' ' || c === '-' || c === '+') && line !== '-- ') {
      problems.push(`hunk_count_mismatch at line ${at}`);
    } else if (line.startsWith('Binary files ') || line === 'GIT binary patch') {
      if (cur !== null && cur.git && !cur.headers) cur.binary = true;
      else problems.push(`binary_patch at line ${at}`);
    } else if (cur !== null && cur.git && !cur.headers) {
      const named = NAME_WORDS.find(([w]) => line.startsWith(w));
      if (named) {
        const [word, key] = named;
        const name = headerName(line.slice(word.length), false);
        if (name === null) {
          problems.push(`bad_quoted_path at line ${at}`);
          cur.bad_names.push(line.slice(word.length));
        }
        cur[key] = name;
        cur.copy = cur.copy || word.startsWith('copy');
      } else {
        const modes = [];
        const word = MODE_WORDS.find(w => line.startsWith(w));
        if (word) {
          modes.push(line.slice(word.length));
          cur.new_file = cur.new_file || word === 'new file mode ';
          cur.deleted = cur.deleted || word === 'deleted file mode ';
        } else if (line.startsWith('index ')) {           // index <old>..<new>[ <mode>]: the mode when it is kept
          const sp = line.indexOf(' ', 6);
          if (sp >= 0) modes.push(line.slice(sp + 1));
        }
        for (const mode of modes) {
          const why = modeProblem(mode);
          if (why) {
            problems.push(`${why} at line ${at}`);
            cur.special_mode = true;
          }
        }
      }
    }
    afterHunk = false;
    i++;
  }
  for (const b of blocks) finishBlock(b, problems);
  if (!blocks.length) problems.push('no_file_diffs at line 1');
  return [blocks, problems];
}

function finishBlock(b, problems) {
  const hdr = b.hdr;
  b.new_file = b.new_file || b.minus === DEV_NULL;
  b.deleted = b.deleted || b.plus === DEV_NULL;
  const names = [];
  if (b.headers) {
    for (const t of [b.minus, b.plus]) if (t !== null && t !== DEV_NULL) names.push([t, stripPrefix(t)]);
    for (const t of b.stamp_names) if (t !== DEV_NULL) names.push([t, stripPrefix(t)]);
  }
  for (const t of [b.from, b.to]) if (t !== null) names.push([t, t]);
  for (const t of hdr || []) names.push([t, stripPrefix(t)]);
  b.names = names;
  const side = (header, renamed, hdrName) => {
    if (b.headers) return header === null ? '' : header === DEV_NULL ? null : stripPrefix(header);
    if (renamed !== null) return renamed;
    return hdrName === null ? '' : stripPrefix(hdrName);
  };
  b.old = side(b.minus, b.from, hdr ? hdr[0] : null);
  b.new = side(b.plus, b.to, hdr ? hdr[1] : null);
  if (b.new_file) b.old = null;
  if (b.deleted) b.new = null;
  const at = b.at;
  if (b.binary) problems.push(`binary_patch at line ${at}`);
  if (b.old === '' || b.new === '' || (b.old === null && b.new === null)) problems.push(`no_file_path at line ${at}`);
  if (b.headers && !b.hunks.length) problems.push(`file_without_hunks at line ${at}`);
  let end = 1;
  for (const h of b.hunks) {
    if ((h.os === 0 && h.oc) || (h.ns === 0 && h.nc) || (b.new_file && (h.os || h.oc)) || (b.deleted && (h.ns || h.nc))) {
      problems.push(`bad_hunk_range at line ${h.at}`);
    }
    const start = h.oc ? h.os : h.os + 1;
    if (start < end) problems.push(`hunk_out_of_order at line ${h.at}`);
    end = Math.max(end, start + h.oc);
  }
}

function capped(items) {
  return [...new Set(items)].slice(0, AUDIT_LIST_MAX);
}

function checkPatchText(patch, field = 'patch') {
  if (typeof patch !== 'string') refuse('bad_patch', 'the patch is text', field);
  if (LONE_SURROGATE.test(patch)) refuse('bad_patch', 'the patch is not valid Unicode (a lone surrogate)', field);
  const size = byteLength(patch);
  if (size === 0) refuse('bad_patch', 'the patch is empty', field);
  if (size > PATCH_MAX_BYTES) refuse('too_large', `the patch is more than ${PATCH_MAX_BYTES} bytes of UTF-8`, field);
}

function checkForbidPaths(forbidPaths) {
  if (!Array.isArray(forbidPaths) || forbidPaths.length > FORBID_PATHS_MAX
      || !forbidPaths.every(f => typeof f === 'string' && FORBID_RE.test(f))) {
    refuse('bad_forbid_paths', `forbid_paths is a list of at most ${FORBID_PATHS_MAX} paths of 1 to 256 printable ASCII `
      + 'characters, without a backslash', 'forbid_paths');
  }
  return [...forbidPaths];
}

function audit(blocks, problems, forbidPaths, requireTests) {
  const unsafe = [], sensitive = [], found = [], paths = [];
  let touches = false, added = 0, removed = 0;
  for (const b of blocks) {
    unsafe.push(...b.bad_names);
    for (const [token, path] of b.names) {
      if (b.special_mode || badPath(token) || badPath(path)) unsafe.push(token);
      else if (isSensitivePath(path, forbidPaths)) sensitive.push(path);
    }
    const where = b.new || b.old || '';
    if (where) paths.push(where);
    if (b.new && isTestPath(b.new)) touches = true;
    for (const h of b.hunks) {
      let lineNo = h.ns;
      for (const [kind, content] of h.lines) {
        if (kind === '-') {
          removed++;
          continue;
        }
        if (kind === '+') {
          added++;
          for (const [name, rx] of SECRET_PATTERNS) if (rx.test(content)) found.push(`${where}:${lineNo}: ${name}`);
        }
        lineNo++;
      }
    }
  }
  const ok = problems.length === 0;
  const clean = ok && !unsafe.length && !sensitive.length && !found.length && (touches || !requireTests);
  return {clean, hunk_integrity_ok: ok, problems: problems.slice(0, AUDIT_LIST_MAX), unsafe_paths: capped(unsafe),
    sensitive_paths: capped(sensitive), secret_findings: capped(found), files_changed: blocks.length, paths: capped(paths),
    lines_added: added, lines_removed: removed, touches_tests: touches, require_tests: requireTests};
}

function auditOptions(opts) {
  const o = opts ?? {};
  return [o.forbidPaths ?? o.forbid_paths ?? [], o.requireTests ?? o.require_tests ?? false];
}

/** harness.audit_unified_patch: the deterministic audit of a unified diff. opts: {forbidPaths, requireTests} (or
 * forbid_paths, require_tests). HarnessValidationError for arguments it cannot read. */
export function auditUnifiedPatch(patchText, opts = {}) {
  const [forbidPaths, requireTests] = auditOptions(opts);
  checkPatchText(patchText);
  const forbid = checkForbidPaths(forbidPaths);
  if (typeof requireTests !== 'boolean') refuse('bad_require_tests', 'require_tests is true or false', 'require_tests');
  const [blocks, problems] = parsePatch(patchText);
  return audit(blocks, problems, forbid, requireTests);
}

function applyHunks(src, hunks) {
  const lines = src ? src.split('\n') : [];
  const eol = !lines.length || lines[lines.length - 1] === '';
  if (lines.length && eol) lines.pop();
  let out = [], cur = 0, outEol = eol;
  for (let k = 1; k <= hunks.length; k++) {
    const h = hunks[k - 1];
    const old = h.lines.filter(l => l[0] !== '+'), neu = h.lines.filter(l => l[0] !== '-');
    const s = h.oc ? h.os - 1 : h.os;
    if (s < cur || s + old.length > lines.length) return [null, k];
    for (let t = 0; t < old.length; t++) {
      const [, c, nl] = old[t];
      if (lines[s + t] !== c || nl !== (s + t === lines.length - 1 && !eol)) return [null, k];
    }
    out = out.concat(lines.slice(cur, s), neu.map(l => l[1]));
    cur = s + old.length;
    const atEnd = cur === lines.length;
    if (neu.slice(0, -1).some(l => l[2]) || (neu.length && neu[neu.length - 1][2] && !atEnd)) return [null, k];
    if (atEnd) outEol = neu.length ? !neu[neu.length - 1][2] : true;
  }
  out = out.concat(lines.slice(cur));
  return [out.join('\n') + (out.length && outEol ? '\n' : ''), null];
}

function applyBlocks(blocks, problems, files) {
  if (problems.length) return {applies_cleanly: false, apply_problems: ['malformed_patch']};
  const tree = new Map(Object.entries(files)), out = [];
  for (const b of blocks) {
    let old = b.old, src;
    const neu = b.new;
    if (b.new_file) {
      if (tree.has(neu)) {
        out.push(`already_exists: ${neu}`);
        continue;
      }
      src = '';
    } else if (tree.has(old)) src = tree.get(old);
    else if (!b.git && tree.has(neu)) [old, src] = [neu, tree.get(neu)];
    else {
      out.push(`missing_file: ${old}`);
      continue;
    }
    const [text, k] = applyHunks(src, b.hunks);
    if (text === null) {
      out.push(`context_mismatch: ${old || neu} (hunk ${k})`);
      continue;
    }
    if (b.deleted) {
      if (text) out.push(`delete_incomplete: ${old}`);
      else tree.delete(old);
      continue;
    }
    if (b.git && old !== null && old !== neu && !b.copy) {
      if (tree.has(neu)) {
        out.push(`already_exists: ${neu}`);
        continue;
      }
      tree.delete(old);
    }
    tree.set(neu, text);
  }
  return {applies_cleanly: !out.length, apply_problems: capped(out)};
}

/** harness.check_patch_applies: {applies_cleanly, apply_problems} of the patch against files ({path: content}). */
export function checkPatchApplies(patchText, files) {
  checkPatchText(patchText);
  const [blocks, problems] = parsePatch(patchText);
  return applyBlocks(blocks, problems, files);
}

function validatePatchJob(job) {
  for (const k of PATCH_JOB_KEYS) if (!own(job, k)) refuse('missing_field', `the job has no ${k}`, k);
  const extra = keysOf(job).filter(k => !PATCH_JOB_KEYS.includes(k) && !PATCH_JOB_OPTIONAL_KEYS.includes(k)).sort(cmpCodePoints);
  if (extra.length) refuse('unknown_field', `the job has a field '${extra[0]}' that a patch-audit job does not have`, extra[0]);
  if (job.protocol !== HARNESS_JOB_PROTOCOL) refuse('wrong_protocol', `the job is not ${HARNESS_JOB_PROTOCOL}`, 'protocol');
  checkPatchText(job.patch);
  const files = own(job, 'files') ? job.files : {};
  if (!isDict(files) || keysOf(files).length > MAX_FILES) {
    refuse('bad_files', `files is an object of at most ${MAX_FILES} paths and their text`, 'files');
  }
  const seen = new Map(), normFiles = [];
  let total = 0;
  for (const path of keysOf(files).sort(cmpCodePoints)) {
    const content = files[path];
    const why = pathProblem(path);
    if (why) refuse('bad_path', why, 'files');
    if (typeof content !== 'string' || content.includes('\x00')) refuse('bad_content', 'a file content is text without a NUL', path);
    if (LONE_SURROGATE.test(content)) refuse('bad_content', 'a file content is not valid Unicode (a lone surrogate)', path);
    total += byteLength(content);
    if (total > MAX_TOTAL_BYTES) refuse('too_large', `the files hold more than ${MAX_TOTAL_BYTES} bytes of UTF-8`, 'files');
    const key = path.toLowerCase();
    if (seen.has(key)) refuse('duplicate_path', `${path} and ${seen.get(key)} are the same path in some letter case`, path);
    seen.set(key, path);
    normFiles.push([path, content]);
  }
  checkFolders(seen);
  const forbid = checkForbidPaths(own(job, 'forbid_paths') ? job.forbid_paths : []);
  const requireTests = own(job, 'require_tests') ? job.require_tests : false;
  if (typeof requireTests !== 'boolean') refuse('bad_require_tests', 'require_tests is true or false', 'require_tests');
  return {protocol: HARNESS_JOB_PROTOCOL, job_type: JOB_PATCH_AUDIT, patch: job.patch, files: Object.fromEntries(normFiles),
    forbid_paths: forbid, require_tests: requireTests};
}

/** harness.find_patch_block: the first ```diff or ```patch fenced block of `text`, or null. */
export function findPatchBlock(text) {
  if (typeof text !== 'string') return null;
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = FENCE_OPEN_RE.exec(noCr(lines[i]));
    if (!m) continue;
    for (let j = i + 1; j < lines.length; j++) {
      const c = FENCE_CLOSE_RE.exec(noCr(lines[j]));
      if (c && c[1].length >= m[1].length) {
        const inner = lines.slice(i + 1, j);
        return inner.join('\n') + (inner.length ? '\n' : '');
      }
    }
    return null;
  }
  return null;
}

/** The JSON value that starts at text[i] (a '{'), as Python's raw_decode reads it, or undefined: the end is its
 * matching brace (strings skipped), and JSON.parse reads that much exactly as Python's strict decoder does. */
function jsonObjectAt(text, i) {
  let depth = 0, inString = false;
  for (let j = i; j < text.length; j++) {
    const c = text[j];
    if (inString) {
      if (c === '\\') j++;
      else if (c === '"') inString = false;
      continue;
    }
    if (c === '"') inString = true;
    else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(i, j + 1));
        } catch {
          return undefined;
        }
      }
    }
  }
  return undefined;
}

/** harness.find_harness_job (strict JSON): the first valun-harness-job/1 object of `text` whose '{' starts a line. */
export function findHarnessJob(text) {
  if (typeof text !== 'string') return null;
  let tried = 0, i = 0;
  while (tried < JOB_SCAN_MAX) {
    i = text.indexOf('{', i);
    if (i < 0) return null;
    const lineStart = text.lastIndexOf('\n', i - 1) + 1;
    if (/^[ \t]*$/.test(text.slice(lineStart, i))) {
      tried++;
      const v = jsonObjectAt(text, i);
      if (isDict(v) && v.protocol === HARNESS_JOB_PROTOCOL) return v;
    }
    i++;
  }
  return null;
}

/** harness.parse_job_spec: a job of either type validated and normalised, or a buyer's description read for one. */
export function parseJobSpec(job) {
  if (typeof job === 'string') {
    let found = findHarnessJob(job);
    if (found === null) {
      const patch = findPatchBlock(job);
      if (patch === null) refuse('no_job', `the text holds no ${HARNESS_JOB_PROTOCOL} object and no \`\`\`diff or \`\`\`patch block`);
      found = {protocol: HARNESS_JOB_PROTOCOL, job_type: JOB_PATCH_AUDIT, patch};
    }
    job = found;
  }
  if (!isDict(job)) refuse('bad_job', 'a job is a JSON object');
  if (own(job, 'job_type') && !JOB_TYPES.includes(job.job_type)) refuse('bad_job_type', `job_type is one of ${JOB_TYPES.join(', ')}`, 'job_type');
  if (own(job, 'job_type') && job.job_type === JOB_PATCH_AUDIT) return validatePatchJob(job);
  return validateHarnessJob(Object.fromEntries(Object.entries(job).filter(([k]) => k !== 'job_type')));
}

/** harness.job_type_of. */
export const jobTypeOf = norm => (isDict(norm) ? (own(norm, 'job_type') ? norm.job_type : JOB_RUN_ENTRY) : null);
/** harness.job_sha256: the SHA-256 of a parsed job's canonical JSON. */
export const jobSha256 = norm => sha256Hex(canonicalStrict(norm));

/** harness.run_patch_audit: a patch-audit job's valun-harness-result/1. */
export function runPatchAudit(job) {
  const norm = parseJobSpec(job);
  if (jobTypeOf(norm) !== JOB_PATCH_AUDIT) refuse('bad_job_type', 'run_patch_audit runs patch-audit jobs', 'job_type');
  const [blocks, problems] = parsePatch(norm.patch);
  const hasFiles = keysOf(norm.files).length > 0;
  const pa = {...audit(blocks, problems, norm.forbid_paths, norm.require_tests),
    ...(hasFiles ? applyBlocks(blocks, problems, norm.files) : {applies_cleanly: null, apply_problems: []})};
  const verdict = pa.clean && pa.applies_cleanly !== false ? 'clean' : 'flagged';
  const limits = [LIMITATION_PATCH_AUDIT, LIMITATION_SECRETS, ...(hasFiles ? [LIMITATION_APPLY] : [])];
  return {protocol: HARNESS_RESULT_PROTOCOL, job_type: JOB_PATCH_AUDIT, job_sha256: jobSha256(norm),
    patch_sha256: sha256Hex(norm.patch), verdict, patch_audit: pa, limitations: limits};
}

const textList = (v, max) => Array.isArray(v) && v.length <= max && v.every(x => typeof x === 'string');
const limitationsOk = lim => Array.isArray(lim) && lim.length >= 1 && lim.length <= 10
  && lim.every(x => typeof x === 'string' && cpLength(x) > 0 && cpLength(x) <= 500);

function resultProblem(r) {
  if (!isDict(r)) return ['bad_result', null];
  if (!sameKeys(r, RESULT_KEYS)) return ['bad_fields', firstMissingOrExtra(r, RESULT_KEYS)];
  if (r.protocol !== HARNESS_RESULT_PROTOCOL) return ['wrong_protocol', 'protocol'];
  if (r.job_type !== JOB_PATCH_AUDIT) return ['bad_field', 'job_type'];
  for (const k of ['job_sha256', 'patch_sha256']) if (!isHex64(r[k])) return ['bad_field', k];
  if (!VERDICTS.includes(r.verdict)) return ['bad_field', 'verdict'];
  const pa = r.patch_audit;
  if (!isDict(pa)) return ['bad_field', 'patch_audit'];
  if (!sameKeys(pa, PATCH_AUDIT_KEYS)) return ['bad_field', `patch_audit.${firstMissingOrExtra(pa, PATCH_AUDIT_KEYS)}`];
  for (const k of AUDIT_BOOLS) if (typeof pa[k] !== 'boolean') return ['bad_field', `patch_audit.${k}`];
  if (pa.applies_cleanly !== null && typeof pa.applies_cleanly !== 'boolean') return ['bad_field', 'patch_audit.applies_cleanly'];
  for (const k of AUDIT_LISTS) if (!textList(pa[k], AUDIT_LIST_MAX)) return ['bad_field', `patch_audit.${k}`];
  for (const k of AUDIT_COUNTS) {
    const v = safeInt(pa[k]);
    if (v === null || v < 0) return ['bad_field', `patch_audit.${k}`];
  }
  if (!limitationsOk(r.limitations)) return ['bad_field', 'limitations'];
  if (pa.hunk_integrity_ok !== (pa.problems.length === 0)) return ['inconsistent', 'patch_audit.hunk_integrity_ok'];
  const clean = pa.hunk_integrity_ok && !pa.unsafe_paths.length && !pa.sensitive_paths.length && !pa.secret_findings.length
    && (pa.touches_tests || !pa.require_tests);
  if (pa.clean !== clean) return ['inconsistent', 'patch_audit.clean'];
  if (r.verdict !== (pa.clean && pa.applies_cleanly !== false ? 'clean' : 'flagged')) return ['inconsistent', 'verdict'];
  return null;
}

function sameValue(a, b) {
  try {
    return canonicalStrict(a) === canonicalStrict(b);
  } catch (e) {
    if (e instanceof ValunError) return false;
    throw e;
  }
}

/** harness.verify_harness_result: {ok, code, field, job_sha256, verdict}; with `job`, the audit run again here and
 * compared field by field (job_mismatch, audit_mismatch). */
export function verifyHarnessResult(result, job = null) {
  const problem = resultProblem(result);
  const h = isDict(result) ? result.job_sha256 : null, verdict = isDict(result) ? result.verdict : null;
  const out = {ok: false, code: null, field: null, job_sha256: isHex64(h) ? h : null,
    verdict: typeof verdict === 'string' && VERDICTS.includes(verdict) ? verdict : null};
  if (problem) {
    [out.code, out.field] = problem;
    return out;
  }
  if (job !== null && job !== undefined) {
    let norm;
    try {
      norm = parseJobSpec(job);
    } catch (e) {
      if (!(e instanceof HarnessValidationError)) throw e;
      [out.code, out.field] = ['bad_job', e.field];
      return out;
    }
    if (jobTypeOf(norm) !== JOB_PATCH_AUDIT) {
      [out.code, out.field] = ['bad_job', 'job_type'];
      return out;
    }
    if (jobSha256(norm) !== result.job_sha256) {
      [out.code, out.field] = ['job_mismatch', 'job_sha256'];
      return out;
    }
    const again = runPatchAudit(norm);
    const fields = RESULT_KEYS.filter(k => k !== 'patch_audit').map(k => [k, again[k], result[k]]);
    fields.splice(4, 0, ...PATCH_AUDIT_KEYS.map(a => [`patch_audit.${a}`, again.patch_audit[a], result.patch_audit[a]]));
    for (const [name, want, got] of fields) {
      if (!sameValue(want, got)) {
        [out.code, out.field] = ['audit_mismatch', name];
        return out;
      }
    }
  }
  out.ok = true;
  return out;
}

// ---------- the valun-deliverable/1 of an entry bundle ----------
function deliverableProblem(d) {
  if (!isDict(d)) return ['bad_deliverable', null];
  if (!sameKeys(d, DELIVERABLE_KEYS)) return ['bad_fields', firstMissingOrExtra(d, DELIVERABLE_KEYS)];
  if (d.protocol !== DELIVERABLE_PROTOCOL) return ['wrong_protocol', 'protocol'];
  if (!HARNESS_SERVICES.includes(d.service)) return ['bad_field', 'service'];
  if (!isHex64(d.bundle_sha256)) return ['bad_field', 'bundle_sha256'];
  const e = d.execution;
  if (!(isDict(e) && sameKeys(e, EXECUTION_KEYS))) return ['bad_field', 'execution'];
  if (!BACKENDS.includes(e.backend)) return ['bad_field', 'execution.backend'];
  if (typeof e.timed_out !== 'boolean') return ['bad_field', 'execution.timed_out'];
  if (e.exit_code !== null && safeInt(e.exit_code) === null) return ['bad_field', 'execution.exit_code'];
  if (e.timed_out !== (e.exit_code === null)) return ['bad_field', 'execution.exit_code'];
  const ms = safeInt(e.duration_ms);
  if (ms === null || ms < 0) return ['bad_field', 'execution.duration_ms'];
  for (const k of ['stdout_sha256', 'stderr_sha256']) if (!isHex64(e[k])) return ['bad_field', `execution.${k}`];
  for (const k of ['stdout_preview', 'stderr_preview']) {
    if (typeof e[k] !== 'string' || cpLength(e[k]) > OUTPUT_PREVIEW_MAX) return ['bad_field', `execution.${k}`];
  }
  const f = d.findings;
  if (!Array.isArray(f) || f.length > FINDINGS_MAX + 3) return ['bad_field', 'findings'];
  for (let i = 0; i < f.length; i++) {
    const x = f[i];
    if (!(isDict(x) && sameKeys(x, ['kind', 'severity', 'summary']) && FINDING_KINDS.includes(x.kind)
        && FINDING_SEVERITIES.includes(x.severity) && typeof x.summary === 'string' && cpLength(x.summary) <= 500)) {
      return ['bad_field', `findings[${i}]`];
    }
  }
  const r = d.model_review;
  if (r !== null && !(isDict(r) && sameKeys(r, ['model', 'text']) && typeof r.model === 'string' && cpLength(r.model) > 0
      && cpLength(r.model) <= 128 && typeof r.text === 'string' && cpLength(r.text) <= REVIEW_TEXT_MAX)) {
    return ['bad_field', 'model_review'];
  }
  if (!limitationsOk(d.limitations)) return ['bad_field', 'limitations'];
  return null;
}

/** harness.verify_deliverable: {ok, code, field, bundle_sha256, backend}; with `job`, bound to that bundle. */
export function verifyDeliverable(deliverable, job = null) {
  const problem = deliverableProblem(deliverable);
  const h = isDict(deliverable) ? deliverable.bundle_sha256 : null;
  const backend = isDict(deliverable) && isDict(deliverable.execution) ? deliverable.execution.backend : null;
  const out = {ok: false, code: null, field: null, bundle_sha256: typeof h === 'string' ? h : null,
    backend: BACKENDS.includes(backend) ? backend : null};
  if (problem) {
    [out.code, out.field] = problem;
    return out;
  }
  if (job !== null && job !== undefined) {
    let norm;
    try {
      norm = validateHarnessJob(job);
    } catch (e) {
      if (!(e instanceof HarnessValidationError)) throw e;
      [out.code, out.field] = ['bad_job', e.field];
      return out;
    }
    if (sha256Hex(canonicalStrict(norm)) !== deliverable.bundle_sha256) {
      [out.code, out.field] = ['bundle_mismatch', 'bundle_sha256'];
      return out;
    }
    if (norm.service !== deliverable.service) {
      [out.code, out.field] = ['bundle_mismatch', 'service'];
      return out;
    }
  }
  out.ok = true;
  return out;
}
