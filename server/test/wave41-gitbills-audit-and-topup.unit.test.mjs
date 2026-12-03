// Wave 41: deterministic public PR receipts and honest prepaid-credit quotes.
// No network calls: both GitHub reads use a bounded streamed Response fixture.
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {Readable} from 'node:stream';
import {fileURLToPath} from 'node:url';

process.env.PILOT_NETWORK = 'valun-testnet-1';
delete process.env.VALUN_ENVIRONMENT;
delete process.env.VALUN_PUBLIC_ORIGIN;

const {Pilot, PilotStore} = await import('../lib/pilot/core.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler, GITBILLS_HOSTS} = await import('../lib/http.mjs');
const {parsePrRef, auditPrDiff, fetchPublicPrAndAudit} = await import('../lib/pilot/gitbills-audit.mjs');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const T0 = Date.parse('2026-12-02T21:30:00.000Z');
const dirs = [];
after(() => { for (const dir of dirs) fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); });
const REF = {owner: 'acme', repo: 'acme/demo', pull_number: 42, pr_url: 'https://github.com/acme/demo/pull/42'};
const META = {...REF, number: 42, title: 'Tested change', user: {login: 'contributor'}, head: {sha: 'a'.repeat(40)}, body: ''};
const addFile = (name, lines = ['new content']) => [
  `diff --git a/${name} b/${name}`, 'new file mode 100644', '--- /dev/null', `+++ b/${name}`,
  `@@ -0,0 +1,${lines.length} @@`, ...lines.map(line => '+' + line), '',
].join('\n');
const CLEAN = addFile('src/sum.mjs', ['export const sum = (a, b) => a + b;'])
  + addFile('test/sum.test.mjs', ['assert.equal(sum(2, 3), 5);']);
const API = 'https://api.github.com/repos/acme/demo/pulls/42';
const auditUrl = (ref = 'acme/demo#42', page = false) => `${page ? '/gitbills/audit' : '/pilot/v1/gitbills/audit-pr'}?pr=${encodeURIComponent(ref)}`;
const json = res => JSON.parse(res.text);
const invalidRef = input => assert.throws(() => parsePrRef(input), e => e.code === 'invalid_pr_ref' && e.status === 400, String(input));
const problems = receipt => receipt.hunk_problems.map(problem => problem.rule);

function streamed(text, {status = 200, headers = {}, chunk = 17} = {}) {
  const bytes = Buffer.from(text);
  let offset = 0;
  return new Response(new ReadableStream({pull(controller) {
    if (offset >= bytes.length) { controller.close(); return; }
    controller.enqueue(bytes.subarray(offset, offset + chunk));
    offset += chunk;
  }}), {status, headers});
}

function github({patch = CLEAN, meta = META} = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const headers = new Headers(options.headers);
    calls.push({url: String(url), options, headers});
    assert.equal(String(url), API, 'all upstream reads use the constructed GitHub API URL');
    assert.equal(options.redirect, 'error', 'redirects cannot change the permitted upstream');
    assert.equal(headers.has('authorization'), false, 'no caller or server token reaches the public audit fetch');
    return /diff/.test(headers.get('accept') ?? '')
      ? streamed(patch, {headers: {'content-type': 'text/plain'}})
      : streamed(JSON.stringify(meta), {headers: {'content-type': 'application/json'}});
  };
  return {calls, fetchImpl};
}

function makeRes() {
  let status = 0, headers = {}, body = Buffer.alloc(0);
  return {
    writeHead(value, values = {}) { status = value; headers = {...values}; },
    end(value = '') { body = Buffer.isBuffer(value) ? value : Buffer.from(String(value), 'utf8'); },
    get status() { return status; },
    get headers() { return headers; },
    get text() { return body.toString('utf8'); },
  };
}

function world({fetchImpl, trustFlyClientIp = false} = {}) {
  const dir = fs.mkdtempSync(path.join(ROOT, '.tmp-w41-')); dirs.push(dir);
  const clock = {t: T0};
  const basis = {capabilities: async () => ({})};
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => clock.t});
  const upstream = github();
  const cfg = {deployment: 'hosted', trustFlyClientIp, githubFetch: fetchImpl ?? upstream.fetchImpl,
    pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6, pilotIpReadLimitPerMinute: 1e6};
  const handler = createHandler({service: {}, mcp: {handle: async () => null}, cfg, publicDir: path.join(ROOT, 'public'),
    pilotRoutes: createPilotRoutes({pilot, cfg})});
  const call = async (method, url, {body, host = 'gitbills.com', ip = '192.0.2.10', headers = {}} = {}) => {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(JSON.stringify(body))]);
    Object.assign(req, {method, url, headers: {host, ...(body === undefined ? {} : {'content-type': 'application/json'}), ...headers}, socket: {remoteAddress: ip}});
    const res = makeRes();
    await handler(req, res);
    return res;
  };
  return {pilot, clock, call, upstream, dir, basis};
}

function cleanPage(res) {
  assert.equal(res.status, 200, res.text);
  assert.match(res.headers['Content-Type'] ?? '', /^text\/html/);
  assert.match(res.headers['Content-Security-Policy'] ?? '', /default-src 'self'/);
  assert.doesNotMatch(res.headers['Content-Security-Policy'] ?? '', /unsafe-inline|unsafe-eval/);
  const tags = (res.text.match(/<[^>]*>/g) ?? []).map(tag => tag.replace(/="[^"]*"/g, '=""')).join('\n');
  assert.doesNotMatch(tags, /<script\b|<style\b|\sstyle\s*=|\son[a-z]+\s*=/i);
  assert.doesNotMatch(res.text, /\bErgo\b|\btERG\b|\bnanoERG\b|test coins|\bblockchain\b/i);
  assert.match(res.text, /GitBills/);
}

test('Wave 41 PR refs: canonical GitHub URLs and shorthand normalize repository case', () => {
  for (const input of ['acme/demo#42', 'Acme/DEMO#42', 'https://github.com/acme/demo/pull/42', 'https://github.com/Acme/DEMO/pull/42',
    'https://github.com/acme/demo/pull/42/']) {
    assert.deepEqual(parsePrRef(input), REF);
  }
  assert.equal(parsePrRef('a/repo.name-with_under#1').pull_number, 1);
  assert.equal(parsePrRef('acme/demo#10000000').pull_number, 10000000);
});

test('Wave 41 PR refs: schemes, credentials, host tricks, route tricks and invalid numbers are rejected', () => {
  for (const input of [null, {}, 42, '', 'demo#42', 'acme/demo', 'acme/demo#0', 'acme/demo#-1', 'acme/demo#1.5',
    'acme/demo#1e2', 'acme/demo#042', 'acme/demo#10000001', `acme/demo#${Number.MAX_SAFE_INTEGER + 1}`, 'acme/demo#99999999999999999999999999',
    'http://github.com/acme/demo/pull/42', 'ftp://github.com/acme/demo/pull/42', 'file:///acme/demo/pull/42',
    'http://127.0.0.1', 'http://127.0.0.1/acme/demo/pull/42', 'https://evil.com', 'https://evil.com/acme/demo/pull/42',
    'https://github.com.evil.test/acme/demo/pull/42', 'https://evil.test/acme/demo/pull/42',
    'https://github.com@evil.test/acme/demo/pull/42', 'https://user:secret@github.com/acme/demo/pull/42',
    'https://user@github.com/acme/demo/pull/42', 'https://github.com:444/acme/demo/pull/42',
    'https://github.com./acme/demo/pull/42', '//github.com/acme/demo/pull/42',
    'https://github.com/acme/demo/issues/42', 'https://github.com/acme/demo/pulls/42',
    'https://github.com/acme/demo/pull/42/files', 'https://github.com/acme/demo/pull/42?x=1',
    'https://github.com/acme/demo/pull/42#discussion', 'https://github.com/acme/../demo/pull/42',
    'https://github.com/acme/./demo/pull/42', 'https://github.com/acme/%2e%2e/demo/pull/42',
    'https://github.com/acme/demo/pull/%34%32', 'https://github.com/acme%2fdemo/pull/42',
    'https://github.com\\evil.test/acme/demo/pull/42', 'acme/../demo#42', 'acme/demo#42\nmalicious', 'acme/demo#42\n',
    'https://github.com/acme/demo/pull/42\n',
  ]) invalidRef(input);
});

test('Wave 41 audit: a complete tested diff is deterministic and carries review metadata', () => {
  const meta = {...META, checked_at: new Date(T0).toISOString(), clientPin: 'valun==0.8.28'};
  const receipt = auditPrDiff(CLEAN, meta);
  assert.deepEqual(receipt, auditPrDiff(CLEAN, meta));
  assert.equal(receipt.verdict, 'clean');
  assert.equal(receipt.repo, REF.repo);
  assert.equal(receipt.pr_url, REF.pr_url);
  assert.equal(receipt.pull_number, 42);
  assert.equal(receipt.touches_tests, true);
  assert.deepEqual(receipt.paths, ['src/sum.mjs', 'test/sum.test.mjs']);
  assert.deepEqual(receipt.secret_findings, []);
  assert.deepEqual(receipt.hunk_problems, []);
  assert.equal(receipt.truncated_diff, false);
  assert.deepEqual(receipt.claim_marker, {present: false, claim: null});
});

test('Wave 41 audit: secret findings expose only redacted rule names and never secret values', () => {
  const secrets = [
    ['aws_access_key', 'AKIA' + 'A'.repeat(16)],
    ['github_token', 'ghp_' + 'b'.repeat(36)],
    ['github_pat', 'github_pat_' + 'c'.repeat(82)],
    ['anthropic_api_key', 'sk-ant-' + 'd'.repeat(48)],
    ['openai_api_key', 'sk-' + 'e'.repeat(48)],
    ['stripe_live_key', 'sk_live_' + 'f'.repeat(32)],
    ['private_key', '-----BEGIN RSA PRIVATE KEY-----'],
  ];
  const patch = addFile('config.mjs', secrets.map(([, value], i) => `export const value${i} = "${value}";`));
  const receipt = auditPrDiff(patch, META);
  assert.equal(receipt.verdict, 'flagged');
  for (const [rule, secret] of secrets) {
    assert.ok(receipt.secret_findings.includes(rule), `detects ${rule}`);
    assert.equal(JSON.stringify(receipt).includes(secret), false, `${rule} is redacted from the whole receipt`);
  }
  assert.ok(receipt.secret_findings.every(finding => typeof finding === 'string'));
  assert.equal(new Set(receipt.secret_findings).size, receipt.secret_findings.length, 'rule names are unique');
  const deletion = ['diff --git a/config.mjs b/config.mjs', '--- a/config.mjs', '+++ b/config.mjs', '@@ -1 +1 @@',
    '-' + secrets[1][1], '+safe', ''].join('\n');
  assert.deepEqual(auditPrDiff(deletion, META).secret_findings, [], 'removed secrets are not newly introduced secrets');
  const secret = secrets[1][1];
  const hostile = auditPrDiff(addFile(`test/${secret}.test.mjs`, ['safe']), {...META,
    title: secret, user: {login: secret}, body: `Valun-Claim: ${secret}`});
  assert.equal(JSON.stringify(hostile).includes(secret), false, 'metadata and filenames cannot smuggle a recognized secret into a receipt');
});

test('Wave 41 audit: workflow changes without tests are flagged and claims remain unverified metadata', () => {
  const receipt = auditPrDiff(addFile('.github/workflows/build.yml', ['name: build']), {...META, body: 'Details\nValun-Claim: vc_example\nMore details'});
  assert.equal(receipt.verdict, 'flagged');
  assert.equal(receipt.touches_tests, false);
  assert.ok(receipt.sensitive_paths.includes('.github/workflows/build.yml'));
  assert.deepEqual(receipt.claim_marker, {present: true, claim: 'vc_example'});
  assert.deepEqual(auditPrDiff(CLEAN, {...META, body: 'Valun-Claim:   \n'}).claim_marker, {present: true, claim: null});
});

test('Wave 41 audit: spec files and test-prefixed source names count as touched tests', () => {
  for (const name of ['src/widget.spec.ts', 'src/testWidget.js']) {
    const receipt = auditPrDiff(addFile('.github/workflows/build.yml', ['name: build']) + addFile(name, ['assert.ok(true);']), META);
    assert.equal(receipt.touches_tests, true, name);
    assert.equal(receipt.verdict, 'clean', name);
    assert.deepEqual(receipt.hunk_problems, []);
  }
});

test('Wave 41 audit: secret redaction precedes metadata length limits without leaking partial tokens', () => {
  const secret = 'ghp_' + 'z'.repeat(36);
  const receipt = auditPrDiff(CLEAN, {...META, title: 't'.repeat(990) + secret, author: 'a'.repeat(90) + secret});
  assert.equal(receipt.title, 't'.repeat(990) + '[REDACTED]');
  assert.equal(receipt.author, 'a'.repeat(90) + '[REDACTED]');
  assert.equal(receipt.title.length, 1000);
  assert.equal(receipt.author.length, 100);
  assert.doesNotMatch(JSON.stringify(receipt), /ghp_|zzzz/);
});

test('Wave 41 hunks: omitted counts, zero ranges, and no-newline markers preserve exact counts', () => {
  const valid = [
    ['@@ -1 +1 @@', '-old', '+new'],
    ['@@ -0,0 +1 @@', '+new'],
    ['@@ -1 +0,0 @@', '-old'],
    ['@@ -1,2 +1,2 @@', ' context', '-old', '+new'],
    ['@@ -1 +1 @@', '-old', '\\ No newline at end of file', '+new', '\\ No newline at end of file'],
  ];
  for (const lines of valid) {
    const patch = ['diff --git a/test/a.test.mjs b/test/a.test.mjs', '--- a/test/a.test.mjs', '+++ b/test/a.test.mjs', ...lines, ''].join('\n');
    assert.deepEqual(auditPrDiff(patch, META).hunk_problems, [], lines.join('\n'));
  }
});

test('Wave 41 hunks: a blank line inside a hunk is a context line, not a malformed line', () => {
  // Drop 3 differential bounty #1: git apply reads a blank hunk line as a context line whose leading space an
  // editor stripped, and the Python engine counts it as context; auditPrDiff flagged it malformed_hunk_line.
  const patch = ['diff --git a/foo.txt b/foo.txt', '--- a/foo.txt', '+++ b/foo.txt', '@@ -1,3 +1,3 @@',
    ' context', '', '-old', '+new', ''].join('\n');
  const receipt = auditPrDiff(patch, META);
  assert.equal(receipt.verdict, 'clean');
  assert.deepEqual(receipt.hunk_problems, []);
  assert.equal(receipt.lines_added, 1);
  assert.equal(receipt.lines_removed, 1);
  // A blank line after a hunk's counts are complete is still not hunk content: git apply rejects it there.
  const between = ['diff --git a/foo.txt b/foo.txt', '--- a/foo.txt', '+++ b/foo.txt', '@@ -1,1 +1,1 @@',
    ' context', '', '@@ -3,1 +3,1 @@', '-old', '+new', ''].join('\n');
  assert.ok(problems(auditPrDiff(between, META)).includes('malformed_hunk_line'));
});

test('Wave 41 hunks: concatenated plain unified diffs keep file headers separate from header-like source', () => {
  const patch = [
    '--- a/src/widget.mjs', '+++ b/src/widget.mjs', '@@ -1,2 +1,2 @@',
    ' unchanged', '--- old header-like source', '+++ new header-like source',
    '--- /dev/null', '+++ b/test/widget.spec.ts', '@@ -0,0 +1,2 @@',
    '+assert.equal(widget(), 1);', '+assert.equal(widget(2), 2);', '',
  ].join('\n');
  const receipt = auditPrDiff(patch, META);
  assert.equal(receipt.verdict, 'clean');
  assert.deepEqual(receipt.hunk_problems, []);
  assert.equal(receipt.files_changed, 2);
  assert.deepEqual(receipt.paths, ['src/widget.mjs', 'test/widget.spec.ts']);
  assert.equal(receipt.lines_added, 3);
  assert.equal(receipt.lines_removed, 1);
  assert.equal(receipt.touches_tests, true);
});

test('Wave 41 hunks: missing, extra, or malformed hunk data never produces a clean receipt', () => {
  const invalid = [
    ['@@ -1,2 +1,2 @@', '-old', '+new'],
    ['@@ -0,0 +1 @@', '+one', '+two'],
    ['@@ -1 +1 @@', 'unprefixed data'],
    ['@@ broken @@', '+new'],
    ['@@ -1,-1 +1,1 @@', '+new'],
    ['@@ -9007199254740992 +1 @@', '-old', '+new'],
    ['@@ -1 +1 @@', '-old'],
  ];
  for (const lines of invalid) {
    const patch = ['diff --git a/test/a.test.mjs b/test/a.test.mjs', '--- a/test/a.test.mjs', '+++ b/test/a.test.mjs', ...lines, ''].join('\n');
    const receipt = auditPrDiff(patch, META);
    assert.equal(receipt.verdict, 'flagged', lines.join('\n'));
    assert.ok(receipt.hunk_problems.length > 0, lines.join('\n'));
  }
});

test('Wave 41 audit: a malformed hunk does not suppress secret scanning of added lines', () => {
  const secret = 'ghp_' + 'm'.repeat(36);
  const patch = ['diff --git a/config.mjs b/config.mjs', '--- a/config.mjs', '+++ b/config.mjs',
    '@@ malformed @@', `+const token = "${secret}";`, `+const duplicate = "${secret}";`, ''].join('\n');
  const receipt = auditPrDiff(patch, META);
  assert.equal(receipt.verdict, 'flagged');
  assert.ok(problems(receipt).includes('malformed_hunk'));
  assert.ok(problems(receipt).includes('change_outside_hunk'));
  assert.deepEqual(receipt.secret_findings, ['github_token']);
  assert.equal(receipt.lines_added, 2);
  assert.equal(JSON.stringify(receipt).includes(secret), false);
});

test('Wave 41 audit: pathological long paths and malformed lines produce bounded flagged receipts', () => {
  const name = 'test/' + 'a'.repeat(4000) + '.test.mjs';
  const patch = [`diff --git a/${name} b/${name}`, `--- a/${name}`, `+++ b/${name}`, '@@ malformed @@',
    ...Array.from({length: 1000}, (_, i) => `+malformed added line ${i}`), ''].join('\n');
  const receipt = auditPrDiff(patch, META);
  assert.equal(receipt.verdict, 'flagged');
  assert.ok(receipt.hunk_problems.length > 0);
  assert.ok(receipt.hunk_problems.length < 1000, 'repeated problems have an output bound');
  assert.ok(problems(receipt).includes('additional_problems_omitted'), 'bounded findings disclose that more problems were omitted');
  assert.ok(Buffer.byteLength(JSON.stringify(receipt)) < 250 * 1024, 'long finding paths cannot amplify a small diff into a huge receipt');
});

test('Wave 41 audit: newline-suffixed client pins fall back before entering deep-audit commands', () => {
  for (const clientPin of ['valun==0.8.99\n', 'valun==0.8.99\r\n']) {
    const receipt = auditPrDiff(CLEAN, {...META, clientPin});
    assert.match(receipt.deep_audit_npx, /@fitzdoud\/valun@0\.8\.28 /);
    assert.match(receipt.deep_audit_uvx, /--from valun==0\.8\.28 /);
    for (const command of [receipt.deep_audit_npx, receipt.deep_audit_uvx]) assert.doesNotMatch(command, /0\.8\.99|[\r\n]/);
  }
});

test('Wave 41 audit: rename and copy metadata preserve real leading a/ and b/ path components', () => {
  for (const operation of ['rename', 'copy']) {
    for (const [source, destination] of [['a/previous', 'b/.env'], ['b/previous', 'a/.env']]) {
      const patch = [`diff --git a/${source} b/${destination}`, 'similarity index 100%',
        `${operation} from ${source}`, `${operation} to ${destination}`, ''].join('\n');
      const receipt = auditPrDiff(patch, META);
      assert.deepEqual(receipt.paths, [source, destination].sort(), `${operation} ${source} -> ${destination}`);
      assert.deepEqual(receipt.sensitive_paths, [destination]);
      assert.deepEqual(receipt.hunk_problems, []);
      assert.equal(receipt.files_changed, 1);
      assert.equal(receipt.verdict, 'flagged', 'sensitive renamed/copied files still need tests');
    }
  }
});

test('Wave 41 audit: binary changes, symlinks and submodules are explicit review problems', () => {
  for (const [rule, patch] of [
    ['binary_diff', 'diff --git a/image.png b/image.png\n' + 'Binary ' + 'files a/image.png and b/image.png differ\n'],
    ['binary_diff', 'diff --git a/image.png b/image.png\n' + 'GIT ' + 'binary patch\nliteral 1\nA\n'],
    ['symlink_mode', 'diff --git a/link b/link\nnew file mode 120000\n--- /dev/null\n+++ b/link\n@@ -0,0 +1 @@\n+target\n'],
    ['submodule_mode', 'diff --git a/vendor b/vendor\nindex aaaaaaa..bbbbbbb 160000\n--- a/vendor\n+++ b/vendor\n@@ -1 +1 @@\n-Subproject commit aaaaaaa\n+Subproject commit bbbbbbb\n'],
  ]) {
    const receipt = auditPrDiff(patch, META);
    assert.equal(receipt.verdict, 'flagged');
    assert.ok(problems(receipt).includes(rule), `${rule}: ${JSON.stringify(receipt.hunk_problems)}`);
  }
});

test('Wave 41 audit: the 262144-byte cap counts UTF-8 bytes and never claims a truncated diff is clean', () => {
  const prefix = ['diff --git a/test/a.test.mjs b/test/a.test.mjs', '--- a/test/a.test.mjs', '+++ b/test/a.test.mjs', '@@ -0,0 +1 @@', '+'].join('\n');
  const exact = prefix + 'x'.repeat(262144 - Buffer.byteLength(prefix) - 1) + '\n';
  assert.equal(Buffer.byteLength(exact), 262144);
  assert.equal(auditPrDiff(exact, META).truncated_diff, false);
  const unicode = prefix + 'é'.repeat(140000) + '\n';
  assert.ok(unicode.length < 262144 && Buffer.byteLength(unicode) > 262144);
  const receipt = auditPrDiff(unicode, META);
  assert.equal(receipt.truncated_diff, true);
  assert.equal(receipt.verdict, 'flagged');
});

test('Wave 41 GitHub fetch: fixed public endpoints, metadata then diff, and timestamped receipt', async () => {
  const upstream = github();
  const receipt = await fetchPublicPrAndAudit('Acme/DEMO#42', {fetchImpl: upstream.fetchImpl, now: () => T0});
  assert.equal(upstream.calls.length, 2);
  assert.match(upstream.calls[0].headers.get('accept'), /json/);
  assert.match(upstream.calls[1].headers.get('accept'), /diff/);
  assert.equal(receipt.verdict, 'clean');
  assert.equal(receipt.checked_at, new Date(T0).toISOString());
  assert.equal(receipt.repo, 'acme/demo');
});

test('Wave 41 GitHub fetch: upstream refusals are useful errors and invalid references never fetch', async () => {
  for (const [status, code, expectedStatus] of [[404, 'pr_not_found', 404], [403, 'github_rate_limited', 503], [429, 'github_rate_limited', 503], [500, 'github_unavailable', 502], [302, 'github_unavailable', 502]]) {
    await assert.rejects(fetchPublicPrAndAudit('acme/demo#42', {fetchImpl: async () => streamed('untrusted response', {status})}),
      e => e.code === code && e.status === expectedStatus);
  }
  await assert.rejects(fetchPublicPrAndAudit('acme/demo#42', {fetchImpl: async () => streamed('{invalid json')}), e => e.code === 'github_invalid_response');
  let calls = 0;
  await assert.rejects(fetchPublicPrAndAudit('https://evil.test/a/b/pull/1', {fetchImpl: async () => { calls++; }}), e => e.code === 'invalid_pr_ref');
  assert.equal(calls, 0);
});

test('Wave 41 GitHub fetch: streamed oversized diffs are flagged and metadata is bounded', async () => {
  const upstream = github({patch: addFile('test/large.test.mjs', ['é'.repeat(140000)])});
  const receipt = await fetchPublicPrAndAudit('acme/demo#42', {fetchImpl: upstream.fetchImpl});
  assert.equal(receipt.truncated_diff, true);
  assert.equal(receipt.verdict, 'flagged');
  await assert.rejects(fetchPublicPrAndAudit('acme/demo#42', {fetchImpl: async () => streamed(JSON.stringify({...META, body: 'x'.repeat(65536)}))}),
    e => e.code === 'github_invalid_response' && e.status === 502);
});

test('Wave 41 GitHub fetch: a cap through a UTF-8 character hashes the original scanned bytes', async () => {
  const header = ['diff --git a/test/utf8.spec.ts b/test/utf8.spec.ts', '--- /dev/null', '+++ b/test/utf8.spec.ts', '@@ -0,0 +1 @@', '+'].join('\n');
  const prefix = header + 'x'.repeat((262144 - Buffer.byteLength(header)) % 2 === 0 ? 1 : 0);
  const patch = prefix + 'é'.repeat(140000) + '\n';
  const bytes = Buffer.from(patch).subarray(0, 262144);
  assert.equal(bytes.at(-1), 0xc3, 'the cap falls after the first byte of a two-byte character');
  const upstream = github({patch});
  const receipt = await fetchPublicPrAndAudit('acme/demo#42', {fetchImpl: upstream.fetchImpl});
  assert.equal(receipt.truncated_diff, true);
  assert.equal(receipt.diff_sha256, crypto.createHash('sha256').update(bytes).digest('hex'));
});

test('Wave 41 public receipts: JSON and HTML share a normalized 60-second cache', async () => {
  const w = world();
  const first = await w.call('GET', auditUrl());
  assert.equal(first.status, 200, first.text);
  assert.equal(json(first).verdict, 'clean');
  assert.equal(w.upstream.calls.length, 2);
  const page = await w.call('GET', auditUrl('https://github.com/Acme/DEMO/pull/42', true));
  cleanPage(page);
  assert.match(page.text, /acme\/demo/);
  assert.match(page.text, /valun==0\.8\.28/);
  assert.equal(w.upstream.calls.length, 2, 'API and page use one normalized cache entry');
  w.clock.t += 59999;
  assert.equal((await w.call('GET', auditUrl('ACME/demo#42'))).status, 200);
  assert.equal(w.upstream.calls.length, 2);
  w.clock.t++;
  const expired = await w.call('GET', auditUrl());
  assert.equal(expired.status, 200);
  assert.equal(w.upstream.calls.length, 4, 'cache expires at 60 seconds');
  assert.notEqual(json(first).checked_at, json(expired).checked_at);
});

test('Wave 41 public audit: page and API share 12 requests/minute per client address even on cache hits', async () => {
  const w = world({trustFlyClientIp: true});
  const client = {'fly-client-ip': '198.51.100.12'};
  for (let i = 0; i < 12; i++) {
    const res = await w.call('GET', auditUrl(i % 2 ? 'Acme/DEMO#42' : 'acme/demo#42', i % 2 === 1), {headers: client});
    assert.equal(res.status, 200, `request ${i + 1}: ${res.text}`);
  }
  assert.equal(w.upstream.calls.length, 2);
  assert.equal((await w.call('GET', auditUrl(), {headers: client})).status, 429);
  assert.equal((await w.call('GET', auditUrl('acme/demo#42', true), {headers: client})).status, 429);
  assert.equal((await w.call('GET', auditUrl(), {headers: {'fly-client-ip': '198.51.100.13'}})).status, 200, 'another client has its own budget');
  w.clock.t += 60000;
  assert.equal((await w.call('GET', auditUrl(), {headers: client})).status, 200);
});

test('Wave 41 public audit: retry duration includes refused requests retained in the minute window', async () => {
  const w = world();
  assert.equal((await w.call('GET', auditUrl())).status, 200);
  w.clock.t += 59000;
  for (let i = 0; i < 11; i++) assert.equal((await w.call('GET', auditUrl())).status, 200);
  const refused = await w.call('GET', auditUrl());
  assert.equal(refused.status, 429);
  assert.equal(json(refused).retry_after_ms, 60000, 'the refused hit keeps the budget full after the first hit expires');
  const page = await w.call('GET', auditUrl('acme/demo#42', true));
  assert.equal(page.status, 429);
  assert.equal(page.headers['Retry-After'], '60');
  w.clock.t += 60000;
  assert.equal((await w.call('GET', auditUrl())).status, 200, 'the advertised wait is sufficient');
});

test('Wave 41 pages: branded aliases are host-scoped, and forms are CSP-clean with an honest free earn path', async () => {
  const w = world();
  for (const host of GITBILLS_HOSTS) {
    for (const url of ['/audit', '/topup', '/gitbills/audit', '/gitbills/topup']) cleanPage(await w.call('GET', url, {host}));
  }
  for (const host of ['valun.tech', 'gitbills.com.evil.test', 'localhost']) {
    for (const url of ['/audit', '/topup']) assert.equal((await w.call('GET', url, {host})).status, 404, `${host}${url}`);
    for (const url of ['/gitbills/audit', '/gitbills/topup']) cleanPage(await w.call('GET', url, {host}));
  }
  const page = await w.call('GET', '/gitbills/topup');
  assert.match(page.text, /Free Earn Path/i);
  assert.match(page.text, /starter_20/);
  assert.match(page.text, /maintainer_50/);
  assert.match(page.text, /does not automatically mint credits|do not[^.]*mint credits/i);
});

test('Wave 41 receipt HTML escapes hostile GitHub metadata and invalid references cannot fetch', async () => {
  const upstream = github({meta: {...META, title: '<script>alert("title")</script>', body: 'Valun-Claim: <img src=x onerror=alert(1)>'}});
  const w = world({fetchImpl: upstream.fetchImpl});
  const page = await w.call('GET', auditUrl('acme/demo#42', true));
  cleanPage(page);
  assert.doesNotMatch(page.text, /<script|<img src=x/i);
  const before = upstream.calls.length;
  for (const pageMode of [false, true]) {
    const res = await w.call('GET', auditUrl('https://github.com.evil.test/a/b/pull/1', pageMode));
    assert.equal(res.status, 400);
  }
  assert.equal(upstream.calls.length, before);
});

const CHECKOUT_ENV = ['GITBILLS_STRIPE_STARTER_URL', 'GITBILLS_STRIPE_MAINTAINER_URL', 'GITBILLS_LN_CHECKOUT_URL'];
async function checkoutEnv(values, fn) {
  const old = Object.fromEntries(CHECKOUT_ENV.map(key => [key, process.env[key]]));
  try {
    for (const key of CHECKOUT_ENV) { if (values[key] === undefined) delete process.env[key]; else process.env[key] = values[key]; }
    await fn();
  } finally {
    for (const key of CHECKOUT_ENV) { if (old[key] === undefined) delete process.env[key]; else process.env[key] = old[key]; }
  }
}

test('Wave 41 quotes: fixed packs expose exact prices and persist quotes without issuing paid credits', async () => {
  await checkoutEnv({}, async () => {
    const w = world();
    for (const [pack, credits, sats, cents, floor] of [['starter_20', 20, 10000, 1000, 2000], ['maintainer_50', 50, 25000, 2500, 5000]]) {
      const res = await w.call('POST', '/pilot/v1/gitbills/topup-quote', {body: {pack, handle: 'alice-dev', repo_issue: 'acme/demo#42'}});
      assert.equal(res.status, 201, res.text);
      const quote = json(res);
      assert.match(quote.quote_id, /^vq_[0-9a-f]{16}$/);
      assert.deepEqual([quote.credits, quote.price_sats, quote.price_usd_cents, quote.floor_reserve_sats], [credits, sats, cents, floor]);
      assert.equal(quote.sats_per_credit, 500);
      assert.equal(quote.floor_reserve_sats_per_credit, 100);
      assert.equal(quote.checkout_url, null);
      assert.equal(quote.checkout_mode, 'earn_or_operator_invoice');
      assert.ok(w.pilot.s.gitbills_quotes.some(saved => saved.quote_id === quote.quote_id));
    }
    const restarted = new Pilot({store: new PilotStore(w.dir), basis: w.basis, now: () => T0});
    assert.equal(restarted.s.gitbills_quotes.length, 2, 'quotes survive a store reload');
    assert.equal(Object.keys(w.pilot.s.participants).length, 0, 'a quote does not create funded participants');
    assert.equal(Object.keys(w.pilot.s.deals).length, 0, 'a quote does not create payment deals');
  });
});

test('Wave 41 quotes: invalid packs, optional fields, and unknown keys are refused without saving', async () => {
  const w = world();
  for (const body of [{}, {pack: 'starter'}, {pack: 'STARTER_20'}, {pack: 20}, {pack: 'starter_20', extra: true},
    ...['ab', 'Alice', '1alice', 'a'.repeat(25), 'alice@example.com', '<script>', 'alice space', ''].map(handle => ({pack: 'starter_20', handle})),
    ...['acme/demo', 'acme/demo#0', 'acme/demo#-1', 'acme/demo#1.2', 'https://github.com/acme/demo/issues/42', 'acme/../demo#42'].map(repo_issue => ({pack: 'starter_20', repo_issue})),
    {pack: 'starter_20', handle: null}, {pack: 'starter_20', repo_issue: 42}]) {
    const res = await w.call('POST', '/pilot/v1/gitbills/topup-quote', {body});
    assert.equal(res.status, 400, JSON.stringify(body));
    assert.equal(json(res).error, 'invalid_field', res.text);
  }
  assert.equal(w.pilot.s.gitbills_quotes?.length ?? 0, 0);
  for (const handle of ['abc', 'a_b', 'a-b', 'a'.repeat(24)]) {
    assert.equal((await w.call('POST', '/pilot/v1/gitbills/topup-quote', {body: {pack: 'starter_20', handle}})).status, 201);
  }
});

test('Wave 41 quotes: the persisted ring keeps the latest 500 and drops the oldest first', async () => {
  const w = world();
  w.pilot.s.gitbills_quotes = Array.from({length: 500}, (_, i) => ({quote_id: `vq_${i.toString(16).padStart(16, '0')}`}));
  for (let i = 0; i < 2; i++) assert.equal((await w.call('POST', '/pilot/v1/gitbills/topup-quote', {body: {pack: 'starter_20'}})).status, 201);
  assert.equal(w.pilot.s.gitbills_quotes.length, 500);
  assert.equal(w.pilot.s.gitbills_quotes[0].quote_id, 'vq_0000000000000002');
  assert.equal(new Pilot({store: new PilotStore(w.dir), basis: w.basis}).s.gitbills_quotes.length, 500);
});

test('Wave 41 checkout: configured Stripe pack links take priority, Lightning is the fallback, and absent or unsafe URLs stay honest', async () => {
  for (const [values, pack, mode, url] of [
    [{GITBILLS_STRIPE_STARTER_URL: 'https://buy.stripe.com/starter', GITBILLS_LN_CHECKOUT_URL: 'https://pay.example/ln'}, 'starter_20', 'stripe', 'https://buy.stripe.com/starter'],
    [{GITBILLS_STRIPE_MAINTAINER_URL: 'https://buy.stripe.com/maintainer'}, 'maintainer_50', 'stripe', 'https://buy.stripe.com/maintainer'],
    [{GITBILLS_LN_CHECKOUT_URL: 'https://pay.example/ln'}, 'maintainer_50', 'lightning', 'https://pay.example/ln'],
    [{}, 'starter_20', 'earn_or_operator_invoice', null],
    [{GITBILLS_STRIPE_STARTER_URL: 'javascript:alert(1)', GITBILLS_LN_CHECKOUT_URL: 'http://pay.example/ln'}, 'starter_20', 'earn_or_operator_invoice', null],
  ]) await checkoutEnv(values, async () => {
    const w = world();
    const res = await w.call('POST', '/pilot/v1/gitbills/topup-quote', {body: {pack}});
    assert.equal(res.status, 201, res.text);
    assert.equal(json(res).checkout_mode, mode);
    assert.equal(json(res).checkout_url, url);
    cleanPage(await w.call('GET', '/gitbills/topup'));
  });
});
