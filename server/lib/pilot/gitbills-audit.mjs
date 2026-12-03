// A bounded, deterministic first pass over a public pull request's unified diff. This module never checks out
// or executes repository code. Findings contain rule names and locations, never added source or secret values.
import {PilotError, sha256} from './core.mjs';
import {REPO_RE, repoOk, billClient} from './bills.mjs';

export const AUDIT_PROTOCOL = 'gitbills-pr-audit/1';
export const MAX_DIFF_BYTES = 262144;
export const MAX_PR_JSON_BYTES = 65536;
export const AUDIT_MIN_CLIENT = 'valun==0.8.28';
const MAX_HUNK_PROBLEMS = 128, MAX_PROBLEM_PATH = 1024;

const REF_NUMBER_MAX = 10_000_000;
const badRef = () => { throw new PilotError('invalid_pr_ref', 'Use https://github.com/owner/repo/pull/123 or owner/repo#123.', 400); };

// Validate the original spelling, before URL parsing could normalize away dot segments, credentials or escapes.
export function parsePrRef(input) {
  if (typeof input !== 'string' || input.length > 200) return badRef();
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100})\/pull\/([1-9][0-9]{0,7})\/?$/.exec(input)
    ?? /^([A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100})#([1-9][0-9]{0,7})$/.exec(input);
  if (!m || m[0] !== input || !REPO_RE.test(m[1]) || !repoOk(m[1])) return badRef();
  const pull_number = Number(m[2]), repo = m[1].toLowerCase();
  if (pull_number > REF_NUMBER_MAX) return badRef();
  return {owner: repo.split('/')[0], repo, pull_number, pr_url: `https://github.com/${repo}/pull/${pull_number}`};
}

const SECRET_RULES = Object.freeze([
  ['aws_access_key', /AKIA[0-9A-Z]{16}/],
  ['github_token', /gh[pousr]_[A-Za-z0-9_]{20,}/],
  ['github_pat', /github_pat_[A-Za-z0-9_]{20,}/],
  ['anthropic_api_key', /sk-ant-[A-Za-z0-9_-]{20,}/],
  ['openai_api_key', /sk-(?:proj-)?[A-Za-z0-9_-]{20,}/],
  ['stripe_live_key', /sk_live_[A-Za-z0-9]{16,}/],
  ['private_key', /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/],
]);
const redact = value => SECRET_RULES.reduce((text, [, pattern]) => text.replace(new RegExp(pattern.source, 'g'), '[REDACTED]'), value);
// References are lowercased by parsePrRef, so use case-insensitive matching only for their displayed forms.
const redactRef = value => value === null ? null
  : SECRET_RULES.reduce((text, [, pattern]) => text.replace(new RegExp(pattern.source, 'gi'), '[REDACTED]'), value);
const sensitivePath = path => {
  const p = path.replaceAll('\\', '/').toLowerCase(), name = p.split('/').at(-1);
  return p.startsWith('.github/workflows/') || p.includes('/.github/workflows/')
    || ['dockerfile', '.env', 'package.json', 'pyproject.toml', 'id_rsa', 'cargo.toml'].includes(name)
    || name.startsWith('.env.')
    || /\.(?:pem|key)$/.test(name);
};
const testPath = path => /test|spec/i.test(path);

function boundedPatch(text) {
  if (typeof text !== 'string') throw new PilotError('invalid_diff', 'The pull request diff must be text.', 400);
  // Limit allocation even for a much larger direct input. The extra UTF-16 code unit preserves a surrogate pair
  // crossing the slice boundary. The digest commits to the exact bytes scanned, including a partial UTF-8 tail.
  const bytes = Buffer.from(text.slice(0, MAX_DIFF_BYTES + 1), 'utf8');
  const truncated = text.length > MAX_DIFF_BYTES || bytes.length > MAX_DIFF_BYTES;
  const prefix = bytes.subarray(0, MAX_DIFF_BYTES);
  return {text: prefix.toString('utf8'), bytes: prefix, truncated};
}

// Git quotes unusual path names with C escapes, including UTF-8 bytes written as octal escapes.
function gitPath(raw, stripPrefix = true) {
  let value = raw;
  if (value.startsWith('"')) {
    const token = /^"((?:\\.|[^"\\])*)"(?:\t.*)?$/.exec(value);
    if (!token) return undefined;
    const chunks = [], content = token[1];
    const escapes = {a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\'};
    let plain = '';
    const flush = () => { if (plain) { chunks.push(Buffer.from(plain, 'utf8')); plain = ''; } };
    for (let i = 0; i < content.length; i++) {
      if (content[i] !== '\\') { plain += content[i]; continue; }
      const octal = /^[0-7]{1,3}/.exec(content.slice(i + 1, i + 4));
      if (octal) { flush(); chunks.push(Buffer.from([parseInt(octal[0], 8)])); i += octal[0].length; }
      else { const escaped = content[++i]; if (!Object.hasOwn(escapes, escaped)) return undefined; plain += escapes[escaped]; }
    }
    flush(); value = Buffer.concat(chunks).toString('utf8');
  } else value = value.split('\t', 1)[0];
  if (value === '/dev/null') return null;
  if (stripPrefix) value = value.replace(/^[ab]\//, '');
  return value && !value.includes('\0') ? value : undefined;
}

function referenceOf(meta) {
  if (meta.repo !== undefined && meta.pull_number !== undefined) return parsePrRef(`${meta.repo}#${meta.pull_number}`);
  if (meta.pr_url !== undefined) return parsePrRef(meta.pr_url);
  return {repo: null, pull_number: null, pr_url: null};
}
const textField = (value, max) => typeof value === 'string' ? value.slice(0, max) : '';
const publicText = (value, max) => typeof value === 'string' ? redact(value).slice(0, max) : '';

export function auditPrDiff(patchText, prMeta = {}) {
  const meta = prMeta && typeof prMeta === 'object' ? prMeta : {}, ref = referenceOf(meta);
  const bounded = boundedPatch(patchText), lines = bounded.text.split('\n');
  const files = [], secretRules = new Set(), hunk_problems = [];
  let file = null, hunk = null, lines_added = 0, lines_removed = 0;
  const pathOf = () => file?.newPath ?? file?.oldPath ?? null;
  const problemPaths = new Map();
  const problem = (rule, line, path = pathOf()) => {
    // A long filename repeated on many malformed lines must not amplify a bounded input into an enormous receipt.
    if (hunk_problems.length >= MAX_HUNK_PROBLEMS) return;
    if (hunk_problems.length === MAX_HUNK_PROBLEMS - 1) {
      hunk_problems.push({rule: 'additional_problems_omitted', path: null, line}); return;
    }
    if (path !== null && !problemPaths.has(path)) problemPaths.set(path, redact(path).slice(0, MAX_PROBLEM_PATH));
    hunk_problems.push({rule, path: path === null ? null : problemPaths.get(path), line});
  };
  const finishHunk = () => {
    if (hunk && (hunk.oldSeen !== hunk.oldCount || hunk.newSeen !== hunk.newCount)) problem('hunk_count_mismatch', hunk.line);
    hunk = null;
  };
  const newFile = (oldPath, newPath) => {
    finishHunk(); file = {oldPath, newPath, oldHeader: false, newHeader: false}; files.push(file);
  };
  const setPath = (side, raw, line, stripPrefix = true) => {
    const path = gitPath(raw, stripPrefix);
    if (path === undefined) problem('malformed_file_path', line);
    else file[side] = path;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].replace(/\r$/, ''), lineNumber = i + 1;
    if (line.startsWith('diff --git ')) {
      const pair = /^("(?:\\.|[^"\\])*"|a\/.*?) ("(?:\\.|[^"\\])*"|b\/.*)$/.exec(line.slice(11));
      newFile(null, null);
      if (pair) { setPath('oldPath', pair[1], lineNumber); setPath('newPath', pair[2], lineNumber); }
      else problem('malformed_file_header', lineNumber);
      continue;
    }
    if (line.startsWith('@@')) {
      finishHunk();
      const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:.*)$/.exec(line);
      const numbers = match ? [Number(match[1]), Number(match[2] ?? 1), Number(match[3]), Number(match[4] ?? 1)] : [];
      if (!match || !numbers.every(Number.isSafeInteger)) { problem('malformed_hunk', lineNumber); continue; }
      if (!file || !file.oldHeader || !file.newHeader) problem('missing_file_header', lineNumber);
      hunk = {oldCount: numbers[1], newCount: numbers[3], oldSeen: 0, newSeen: 0, newStart: numbers[2], line: lineNumber};
      continue;
    }
    // A plain unified diff can concatenate file sections without Git's diff --git separator. Only recognize the
    // next header pair after this hunk's declared counts are complete; header-like changed source still counts.
    if (hunk && hunk.oldSeen === hunk.oldCount && hunk.newSeen === hunk.newCount
      && line.startsWith('--- ') && lines[i + 1]?.startsWith('+++ ')) finishHunk();
    // Within a hunk, +++ and --- are ordinary changed source lines, not file headers.
    if (hunk && (line.startsWith('+') || line.startsWith('-') || line.startsWith(' '))) {
      if (line[0] === '+') {
        lines_added++;
        for (const [rule, pattern] of SECRET_RULES) if (pattern.test(line.slice(1))) secretRules.add(rule);
        hunk.newSeen++;
      } else if (line[0] === '-') { lines_removed++; hunk.oldSeen++; }
      else { hunk.oldSeen++; hunk.newSeen++; }
      continue;
    }
    // A blank line inside a hunk is a context line whose leading space an editor stripped: git apply reads it
    // the same way, and the Python engine counts it as context. Only while the hunk still needs lines, and
    // never the final split element: that empty string is the trailing newline, not a hunk line.
    if (hunk && line === '' && i !== lines.length - 1 && (hunk.oldSeen < hunk.oldCount || hunk.newSeen < hunk.newCount)) {
      hunk.oldSeen++; hunk.newSeen++; continue;
    }
    if (line === '\\ No newline at end of file') continue;
    if (line.startsWith('--- ')) {
      finishHunk();
      if (!file || file.oldHeader) newFile(null, null);
      setPath('oldPath', line.slice(4), lineNumber); file.oldHeader = true;
      continue;
    }
    if (line.startsWith('+++ ')) {
      finishHunk();
      if (!file) newFile(null, null);
      setPath('newPath', line.slice(4), lineNumber); file.newHeader = true;
      continue;
    }
    if (/^(?:new file mode|deleted file mode|old mode|new mode|index)\b/.test(line)) {
      finishHunk();
      if (/(?:^| )120000$/.test(line)) problem('symlink_mode', lineNumber);
      if (/(?:^| )160000$/.test(line)) problem('submodule_mode', lineNumber);
      continue;
    }
    if (line === ('GIT ' + 'binary patch') || /^Binary\s+files .* differ$/.test(line)) {
      finishHunk(); problem('binary_diff', lineNumber); if (file) file.binary = true; continue;
    }
    if (/^Submodule /.test(line)) { finishHunk(); problem('submodule_diff', lineNumber); continue; }
    if (line.startsWith('rename from ') || line.startsWith('copy from ')) {
      if (file) setPath('oldPath', line.replace(/^(?:rename|copy) from /, ''), lineNumber, false);
      continue;
    }
    if (line.startsWith('rename to ') || line.startsWith('copy to ')) {
      if (file) setPath('newPath', line.replace(/^(?:rename|copy) to /, ''), lineNumber, false);
      continue;
    }
    if (/^(?:similarity|dissimilarity) index \d+%$/.test(line)) continue;
    // A terminal newline is not hunk content. Other malformed content must not silently earn a clean result.
    if (line === '' && i === lines.length - 1) continue;
    if (hunk) { problem('malformed_hunk_line', lineNumber); finishHunk(); }
    else if (line.startsWith('+') || line.startsWith('-')) {
      problem('change_outside_hunk', lineNumber);
      if (line[0] === '+') {
        lines_added++;
        for (const [rule, pattern] of SECRET_RULES) if (pattern.test(line.slice(1))) secretRules.add(rule);
      } else lines_removed++;
    }
    else if (line && !file?.binary) problem('malformed_diff', lineNumber);
  }
  finishHunk();
  const rawPaths = [...new Set(files.flatMap(f => [f.oldPath, f.newPath]).filter(p => typeof p === 'string'))].sort();
  const paths = [...new Set(rawPaths.map(redact))], sensitive_paths = [...new Set(rawPaths.filter(sensitivePath).map(redact))];
  const touches_tests = rawPaths.some(testPath), secret_findings = [...secretRules].sort();
  const truncated_diff = bounded.truncated || meta.truncated_diff === true;
  if (truncated_diff) problem('truncated_diff', lines.length);
  const claim = /^[ \t]*Valun-Claim:[ \t]*([^\r\n]*)/im.exec(textField(meta.body, MAX_PR_JSON_BYTES));
  const claim_marker = {present: !!claim, claim: claim ? redact(claim[1].trim()).slice(0, 256) || null : null};
  const pinMatch = typeof meta.clientPin === 'string' && meta.clientPin.length <= 64 ? /^valun==\d+\.\d+\.\d+$/.exec(meta.clientPin) : null;
  const pin = billClient(pinMatch?.[0] === meta.clientPin ? meta.clientPin : AUDIT_MIN_CLIENT, AUDIT_MIN_CLIENT);
  const version = pin.slice('valun=='.length);
  const pr_url = redactRef(ref.pr_url), repo = redactRef(ref.repo);
  const command = `present valun-auditor --service blind-diff-audit --description "Audit ${pr_url ?? 'YOUR-PR-URL'}" --wait`;
  return {
    protocol: AUDIT_PROTOCOL, repo, pull_number: ref.pull_number, pr_url,
    title: publicText(meta.title, 1000), author: publicText(meta.author ?? meta.user?.login, 100) || null,
    head_sha: publicText(meta.head_sha ?? meta.head?.sha, 100) || null,
    diff_sha256: sha256(bounded.bytes), truncated_diff,
    verdict: secret_findings.length || hunk_problems.length || (sensitive_paths.length && !touches_tests) ? 'flagged' : 'clean',
    files_changed: files.length, paths, lines_added, lines_removed, touches_tests, sensitive_paths,
    secret_findings, hunk_problems, claim_marker, checked_at: typeof meta.checked_at === 'string' ? redact(meta.checked_at) : null,
    deep_audit_npx: `npx --yes @fitzdoud/valun@${version} ${command}`,
    deep_audit_uvx: `uvx --from ${pin} valun ${command}`,
  };
}

const unavailable = () => new PilotError('github_unavailable', 'GitHub could not return this public pull request. Try again shortly.', 502);
const invalidResponse = () => new PilotError('github_invalid_response', 'GitHub returned an invalid pull request response.', 502);

async function readBounded(response, limit) {
  if (!response.body) return {text: '', bytes: Buffer.alloc(0), truncated: false};
  if (typeof response.body.getReader !== 'function') throw invalidResponse();
  const reader = response.body.getReader(), chunks = [];
  let size = 0, truncated = false, closed = false;
  try {
    while (true) {
      const {done, value} = await reader.read();
      if (done) { closed = true; break; }
      if (!(value instanceof Uint8Array)) throw invalidResponse();
      const remaining = limit - size;
      if (value.byteLength > remaining) {
        if (remaining) chunks.push(Buffer.from(value.subarray(0, remaining)));
        size += remaining; truncated = true;
        try { await reader.cancel(); } catch { /* The capped prefix remains usable if upstream cancellation fails. */ }
        closed = true; break;
      }
      chunks.push(Buffer.from(value)); size += value.byteLength;
    }
  } finally {
    if (!closed) { try { await reader.cancel(); } catch { /* Preserve the original read failure. */ } }
    reader.releaseLock();
  }
  const bytes = Buffer.concat(chunks, size);
  return {text: bytes.toString('utf8'), bytes, truncated};
}

export async function fetchPublicPrAndAudit(prRef, {fetchImpl = globalThis.fetch, now = Date.now, clientPin = AUDIT_MIN_CLIENT} = {}) {
  const ref = parsePrRef(prRef);
  // Never follow metadata html_url, diff_url, links, redirects, or an input URL. Only validated components enter this URL.
  const url = `https://api.github.com/repos/${ref.repo}/pulls/${ref.pull_number}`;
  const request = async (accept, limit) => {
    try {
      const response = await fetchImpl(url, {method: 'GET', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: {Accept: accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'GitBills-PR-Audit'}});
      if (response && (response.redirected || !response.ok)) {
        try { await response.body?.cancel(); } catch { /* Only the safe status mapping below is exposed. */ }
      }
      if (!response || response.redirected) throw unavailable();
      if (response.status === 404) throw new PilotError('pr_not_found', 'This public GitHub pull request was not found.', 404);
      if (response.status === 403 || response.status === 429)
        throw new PilotError('github_rate_limited', 'GitHub is rate limiting public pull request checks. Try again shortly.', 503);
      if (!response.ok) throw unavailable();
      return await readBounded(response, limit);
    } catch (error) {
      if (error instanceof PilotError) throw error;
      throw unavailable();
    }
  };
  const metadata = await request('application/vnd.github+json', MAX_PR_JSON_BYTES);
  if (metadata.truncated) throw invalidResponse();
  let meta;
  try { meta = JSON.parse(metadata.text); } catch { throw invalidResponse(); }
  if (!meta || typeof meta !== 'object' || Array.isArray(meta)) throw invalidResponse();
  const patch = await request('application/vnd.github.diff', MAX_DIFF_BYTES);
  const checked_at = new Date(typeof now === 'function' ? now() : now).toISOString();
  const audit = auditPrDiff(patch.text, {repo: ref.repo, pull_number: ref.pull_number, title: meta.title, user: meta.user,
    head: meta.head, body: meta.body, checked_at, clientPin, truncated_diff: patch.truncated});
  // Decoding an incomplete UTF-8 tail can introduce a replacement character. The receipt still hashes the original
  // capped response bytes, exactly as the direct helper hashes its capped input bytes.
  audit.diff_sha256 = sha256(patch.bytes);
  return audit;
}
