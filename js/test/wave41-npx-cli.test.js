// Wave 41: the npm entrypoint works cold; public reads never enroll or touch a profile.
// Every fixture, child process and temporary file stays inside this worktree.
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {basis, bytesToHex, utf8, presentment} from '../src/index.js';
import {buildRepoInitFiles} from '../src/gh.js';
import {runCli} from '../src/cli.js';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const CLI = fileURLToPath(new URL('../src/cli.js', import.meta.url));
const PACKAGE = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const BILL_ID = 'vb_4141414141414141';
const DEAL_ID = 'vd_4242424242424242';
const PR_URL = 'https://github.com/acme/demo/pull/41';
const KEY = Buffer.alloc(32, 41);
const PUBKEY = bytesToHex(basis.publicKey(KEY));
const sign = text => bytesToHex(basis.sign(utf8(text), KEY, PUBKEY));
const clone = value => JSON.parse(JSON.stringify(value));

function signedBill({awarded = false} = {}) {
  const body = presentment.buildBill({
    issuerId: 'vp_414141414141', issuerPubkey: PUBKEY, repo: 'acme/demo', issueNumber: 41,
    amount: 5_000_000, title: 'Ship the CLI', deliverable: 'A merged pull request',
    redeemableSummary: 'One review', now: Date.parse('2026-12-02T12:00:00Z'), billId: BILL_ID,
  });
  const billHash = presentment.bodyHash(body);
  const view = {...body, bill_hash: billHash, signature: sign(presentment.billPostStatement(billHash)), state: awarded ? 'awarded' : 'open', award: null};
  if (awarded) view.award = {
    deal_id: DEAL_ID, merge_sha: 'ab'.repeat(20), claimant_id: 'vp_424242424242',
    claimant_handle: 'contributor', pr_url: PR_URL, guarantee_id: null, awarded_at: '2026-12-02T13:00:00Z',
    signature: sign(presentment.billAwardStatement(BILL_ID, DEAL_ID, 'ab'.repeat(20))),
  };
  return view;
}

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(ROOT, '.wave41-cli-'));
  t.after(() => {
    const relative = path.relative(fs.realpathSync(ROOT), fs.realpathSync(dir));
    assert.ok(relative && relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative), 'cleanup stays in the worktree');
    fs.rmSync(dir, {recursive: true, force: true});
  });
  return dir;
}

async function run(args, options = {}) {
  const output = [], errors = [];
  const code = await runCli(args, {...options, out: line => output.push(line), err: line => errors.push(line)});
  return {code, output, errors, json: () => JSON.parse(output.join('\n'))};
}

function coldEnvironment(dir) {
  const home = path.join(dir, 'cold-home');
  fs.mkdirSync(path.join(home, 'profiles'), {recursive: true});
  const profile = path.join(home, 'profiles', 'default.json');
  fs.writeFileSync(profile, 'deliberately invalid JSON: cold commands must not open this\n');
  return {home, profile, env: {...process.env, VALUN_HOME: home, VALUN_PROFILE: 'default', VALUN_SERVER: 'http://127.0.0.1:1'}};
}

async function child(args, dir, env, entrypoint = CLI) {
  return new Promise((resolve, reject) => {
    // File descriptors also work in Windows sandboxes that disallow creating child stdio pipes.
    const stdoutPath = path.join(dir, '.cli-stdout'), stderrPath = path.join(dir, '.cli-stderr');
    const stdoutFd = fs.openSync(stdoutPath, 'w'), stderrFd = fs.openSync(stderrPath, 'w');
    let p;
    try { p = spawn(process.execPath, [entrypoint, ...args], {cwd: dir, env, windowsHide: true, stdio: ['ignore', stdoutFd, stderrFd]}); }
    catch (error) { reject(error); return; }
    finally { fs.closeSync(stdoutFd); fs.closeSync(stderrFd); }
    const timer = setTimeout(() => { p.kill(); reject(new Error(`CLI timed out: ${args.join(' ')}`)); }, 15_000);
    p.once('error', error => { clearTimeout(timer); reject(error); });
    p.once('close', code => {
      clearTimeout(timer);
      const stdout = fs.readFileSync(stdoutPath, 'utf8'), stderr = fs.readFileSync(stderrPath, 'utf8');
      fs.unlinkSync(stdoutPath); fs.unlinkSync(stderrPath);
      resolve({code, stdout, stderr});
    });
  });
}

function response(body, status = 200) {
  return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json'}});
}

test('version and help run without a client, including the injected package version', async () => {
  for (const flag of ['--version', '-V']) {
    const r = await run([flag], {pkgVersion: '9.8.7'});
    assert.equal(r.code, 0);
    assert.deepEqual(r.output, ['valun 9.8.7']);
    assert.deepEqual(r.errors, []);
  }
  for (const args of [[], ['--help'], ['-h']]) {
    const r = await run(args);
    assert.equal(r.code, 0);
    for (const command of ['gh init', 'bills', 'bill verify', 'gh audit-pr', 'gh claim-status', 'present', 'accept-presentment', 'accept-payout']) {
      assert.ok(r.output.join('\n').includes(command), `help lists ${command}`);
    }
    assert.deepEqual(r.errors, []);
  }
});

test('packaged top-level version/help work cold without reading or modifying the profile', async t => {
  const dir = tempDir(t), {home, profile, env} = coldEnvironment(dir);
  const original = fs.readFileSync(profile, 'utf8');
  assert.equal(path.resolve(path.dirname(fileURLToPath(new URL('../package.json', import.meta.url))), PACKAGE.bin.valun), CLI);
  for (const args of [['--version'], ['-V'], ['--help'], ['-h'], []]) {
    const r = await child(args, dir, env);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    if (args.includes('--version') || args.includes('-V')) assert.equal(r.stdout.trim(), `valun ${PACKAGE.version}`);
    else assert.match(r.stdout, /gh init/);
  }
  assert.equal(fs.readFileSync(profile, 'utf8'), original);
  assert.deepEqual(fs.readdirSync(home), ['profiles']);
  assert.deepEqual(fs.readdirSync(path.dirname(profile)), ['default.json']);
});

test('the CLI entrypoint runs through the symlink used by npm bin installs', async t => {
  const dir = tempDir(t), {profile, env} = coldEnvironment(dir);
  const original = fs.readFileSync(profile, 'utf8'), linkedDir = path.join(dir, 'bin');
  try { fs.symlinkSync(path.dirname(CLI), linkedDir, process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') { t.skip('creating links is not permitted'); return; } throw e; }
  const r = await child(['--version'], dir, env, path.join(linkedDir, 'cli.js'));
  assert.equal(r.code, 0, r.stderr);
  assert.equal(r.stdout.trim(), `valun ${PACKAGE.version}`);
  assert.equal(r.stderr, '');
  assert.equal(fs.readFileSync(profile, 'utf8'), original);
});

test('gh init creates exactly the builder files under --dir, with optional counter and bond', async t => {
  const dir = tempDir(t);
  const expected = buildRepoInitFiles('acme/demo', 'valun-auditor', {counterHandle: 'review-counter', minBondCredits: 12});
  const r = await run(['gh', 'init', '--repo', 'acme/demo', '--payee', 'valun-auditor', '--counter-handle', 'review-counter', '--min-bond', '12', '--dir', 'project', '--json'], {cwd: dir});
  assert.equal(r.code, 0, r.errors.join('\n'));
  assert.equal(r.json().protocol, expected.protocol);
  for (const [name, content] of Object.entries(expected.files)) assert.equal(fs.readFileSync(path.join(dir, 'project', name), 'utf8'), content);
  assert.deepEqual(fs.readdirSync(dir), ['project']);
});

test('gh init explains the missing cold payee and writes no files', async t => {
  const dir = tempDir(t);
  const r = await run(['gh', 'init', '--repo', 'acme/demo'], {cwd: dir});
  assert.equal(r.code, 2);
  assert.match(r.errors.join('\n'), /--payee/);
  assert.deepEqual(r.output, []);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('gh init uses an injected handle before participant ID, with explicit payee taking precedence', async t => {
  const dir = tempDir(t), participantId = 'vp_414141414141';
  const cases = [
    {client: {handle: 'injected-auditor', participantId}, extra: [], payee: 'injected-auditor'},
    {client: {participantId}, extra: [], payee: participantId},
    {client: {handle: 'injected-auditor', participantId}, extra: ['--payee', 'explicit-auditor'], payee: 'explicit-auditor'},
  ];
  for (const [index, {client, extra, payee}] of cases.entries()) {
    const relative = `project-${index}`;
    const r = await run(['gh', 'init', '--repo', 'acme/demo', '--dir', relative, '--json', ...extra], {cwd: dir, client});
    assert.equal(r.code, 0, r.errors.join('\n'));
    assert.equal(r.json().payee, payee);
    for (const [name, content] of Object.entries(buildRepoInitFiles('acme/demo', payee).files)) {
      assert.equal(fs.readFileSync(path.join(dir, relative, name), 'utf8'), content);
    }
  }
});

test('gh init preflights both destinations and requires --force before overwriting', async t => {
  const dir = tempDir(t);
  const expected = buildRepoInitFiles('acme/demo', 'valun-auditor');
  fs.mkdirSync(path.join(dir, '.valun'));
  const existing = path.join(dir, '.valun', 'README.md');
  fs.writeFileSync(existing, 'keep my existing setup\n');
  const args = ['gh', 'init', '--repo', 'acme/demo', '--payee', 'valun-auditor'];
  const refused = await run(args, {cwd: dir});
  assert.notEqual(refused.code, 0);
  assert.match(refused.errors.join('\n'), /exist|overwrite|force/i);
  assert.equal(fs.readFileSync(existing, 'utf8'), 'keep my existing setup\n');
  assert.equal(fs.existsSync(path.join(dir, '.github', 'workflows', 'valun-pr-gate.yml')), false);
  const forced = await run([...args, '--force'], {cwd: dir});
  assert.equal(forced.code, 0, forced.errors.join('\n'));
  for (const [name, content] of Object.entries(expected.files)) assert.equal(fs.readFileSync(path.join(dir, name), 'utf8'), content);
});

test('gh init rejects hostile inputs before writing any repository files', async t => {
  const dir = tempDir(t);
  for (const extra of [['--min-bond', '1.5'], ['--min-bond', '0'], ['--min-bond', '1000001'], ['--counter-handle', '../escape']]) {
    const r = await run(['gh', 'init', '--repo', 'acme/demo', '--payee', 'valun-auditor', ...extra], {cwd: dir});
    assert.notEqual(r.code, 0, extra.join(' '));
    assert.deepEqual(fs.readdirSync(dir), []);
  }
  const r = await run(['gh', 'init', '--repo', '../demo', '--payee', 'valun-auditor'], {cwd: dir});
  assert.notEqual(r.code, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test('gh init refuses a linked parent even with --force', async t => {
  const dir = tempDir(t), repo = path.join(dir, 'repo'), elsewhere = path.join(dir, 'elsewhere');
  fs.mkdirSync(repo); fs.mkdirSync(elsewhere);
  try { fs.symlinkSync(elsewhere, path.join(repo, '.github'), process.platform === 'win32' ? 'junction' : 'dir'); }
  catch (e) { if (e.code === 'EPERM' || e.code === 'EACCES') { t.skip('creating links is not permitted'); return; } throw e; }
  const r = await run(['gh', 'init', '--repo', 'acme/demo', '--payee', 'valun-auditor', '--force'], {cwd: repo});
  assert.notEqual(r.code, 0);
  assert.deepEqual(fs.readdirSync(elsewhere), []);
  assert.equal(fs.existsSync(path.join(repo, '.valun', 'README.md')), false);
});

test('top-level gh init writes the cold repository without loading a profile', async t => {
  const dir = tempDir(t), {profile, env} = coldEnvironment(dir);
  const original = fs.readFileSync(profile, 'utf8');
  const r = await child(['gh', 'init', '--repo', 'acme/demo', '--payee', 'valun-auditor', '--dir', 'repo', '--json'], dir, env);
  assert.equal(r.code, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).protocol, 'valun-gh-init/1');
  for (const [name, content] of Object.entries(buildRepoInitFiles('acme/demo', 'valun-auditor').files)) assert.equal(fs.readFileSync(path.join(dir, 'repo', name), 'utf8'), content);
  assert.equal(fs.readFileSync(profile, 'utf8'), original);
});

test('bills maps public filters into the injected client and preserves JSON output', async () => {
  const expected = {repo: 'acme/demo', bills: [signedBill()]}, calls = [];
  const client = {billsList: async opts => { calls.push(opts); return expected; }};
  const r = await run(['bills', '--repo', 'acme/demo', '--state', 'open', '--issue', '41', '--include-operator', '--json'], {client});
  assert.equal(r.code, 0);
  assert.deepEqual(calls, [{repo: 'acme/demo', state: 'open', issue: 41, includeOperator: true}]);
  assert.deepEqual(r.json(), expected);
});

test('human bills output uses display Credits or the signed amount and accepts array responses', async () => {
  const display = {...signedBill(), credits_display: '5 Credits'};
  const fallback = {...signedBill(), amount: 2_750_000, state: 'awarded', title: 'Review the parser'};
  for (const result of [{bills: [display, fallback]}, [display, fallback]]) {
    const r = await run(['bills'], {client: {billsList: async () => result}});
    assert.equal(r.code, 0);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.output, [
      `${BILL_ID} [open] 5 Credits acme/demo#41 \u2014 Ship the CLI`,
      `${BILL_ID} [awarded] 2.75 Credits acme/demo#41 \u2014 Review the parser`,
    ]);
  }
});

test('human bills output marks malformed public rows with question marks without crashing', async () => {
  const rows = [null, {}, {bill_id: BILL_ID, amount: 1.5, state: 'open', title: 'Incomplete record'}];
  const r = await run(['bills'], {client: {billsList: async () => rows}});
  assert.equal(r.code, 0);
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.output, [
    '? [?] ? ?#? \u2014 ',
    '? [?] ? ?#? \u2014 ',
    `${BILL_ID} [open] ? ?#? \u2014 Incomplete record`,
  ]);
});

test('bills fetches only the public GET with correctly encoded filters and no credentials', async () => {
  const calls = [], expected = {bills: [signedBill()]};
  const r = await run(['bills', '--repo', 'acme/demo', '--state', 'open', '--issue', '41', '--include-operator', '--server', 'https://valun.invalid/', '--json'], {
    fetchImpl: async (url, init = {}) => { calls.push({url: new URL(url), init}); return response(expected); },
  });
  assert.equal(r.code, 0, r.errors.join('\n'));
  assert.deepEqual(r.json(), expected);
  assert.equal(calls.length, 1);
  const {url, init} = calls[0];
  assert.equal(url.origin, 'https://valun.invalid');
  assert.equal(url.pathname, '/pilot/v1/bills');
  assert.deepEqual(Object.fromEntries(url.searchParams), {repo: 'acme/demo', state: 'open', issue: '41', include_operator: '1'});
  assert.equal(init.method ?? 'GET', 'GET');
  assert.equal(new Headers(init.headers).has('authorization'), false);
  assert.equal(init.body, undefined);
});

test('bill verify checks the real bill signature and the requested bill identity offline', async () => {
  const original = signedBill();
  const checks = [
    [original, 0],
    [{...clone(original), amount: original.amount + 1}, 1],
    [{...clone(original), signature: '00'.repeat(64)}, 1],
  ];
  for (const [view, code] of checks) {
    const reads = [];
    const r = await run(['bill', 'verify', BILL_ID, '--json'], {client: {billGet: async id => { reads.push(id); return view; }}});
    assert.equal(r.code, code, r.errors.join('\n'));
    assert.deepEqual(reads, [BILL_ID]);
    assert.equal(r.json().ok, code === 0);
    assert.equal(r.json().bill.ok, code === 0);
    assert.equal(r.json().bill_id, BILL_ID);
    assert.equal(r.json().award, null);
  }
  const r = await run(['bill', 'verify', 'vb_4343434343434343', '--json'], {client: {billGet: async () => original}});
  assert.equal(r.code, 1);
  assert.equal(r.json().ok, false);
  assert.equal(r.json().bill.code, 'bill_mismatch');
});

test('bill verify without a client fetches the public bill then rejects tampering locally', async () => {
  const original = signedBill();
  for (const [view, expectedCode] of [[original, 0], [{...clone(original), amount: original.amount + 1}, 1]]) {
    const calls = [];
    const r = await run(['bill', 'verify', BILL_ID, '--server', 'https://valun.invalid/', '--json'], {
      fetchImpl: async (url, init = {}) => { calls.push({url: new URL(url), init}); return response(view); },
    });
    assert.equal(r.code, expectedCode, r.errors.join('\n'));
    assert.equal(r.json().ok, expectedCode === 0);
    assert.equal(r.json().bill.ok, expectedCode === 0);
    if (expectedCode === 1) assert.equal(r.json().bill.code, 'bad_signature');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.href, `https://valun.invalid/pilot/v1/bills/${BILL_ID}`);
    assert.equal(calls[0].init.method ?? 'GET', 'GET');
    assert.equal(new Headers(calls[0].init.headers).has('authorization'), false);
    assert.equal(calls[0].init.body, undefined);
  }
});

test('bill verify checks an award signature, refuses a tampered or missing award', async () => {
  const valid = signedBill({awarded: true});
  const tampered = clone(valid); tampered.award.deal_id = 'vd_4343434343434343';
  const forged = clone(valid); forged.award.signature = '00'.repeat(64);
  const missing = {...clone(valid), award: null};
  for (const [view, code] of [[valid, 0], [tampered, 1], [forged, 1], [missing, 1]]) {
    const r = await run(['bill', 'verify', BILL_ID, '--json'], {client: {billGet: async () => view}});
    assert.equal(r.code, code, r.errors.join('\n'));
    assert.equal(r.json().ok, code === 0);
    assert.equal(r.json().bill.ok, true);
    assert.equal(r.json().award.ok, code === 0);
  }
});

test('gh audit-pr is a public GET and maps clean, flagged and error verdicts to exits', async () => {
  for (const [verdict, expectedCode] of [['clean', 0], ['flagged', 1], ['error', 2]]) {
    const expected = {verdict, findings: []}, calls = [];
    const r = await run(['gh', 'audit-pr', PR_URL, '--server', 'https://valun.invalid', '--json'], {
      fetchImpl: async (url, init = {}) => { calls.push({url: new URL(url), init}); return response(expected); },
    });
    assert.equal(r.code, expectedCode);
    assert.deepEqual(r.json(), expected);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url.pathname, '/pilot/v1/gitbills/audit-pr');
    assert.equal(calls[0].url.searchParams.get('pr'), PR_URL);
    assert.equal(calls[0].init.method ?? 'GET', 'GET');
    assert.equal(new Headers(calls[0].init.headers).has('authorization'), false);
  }
});

test('human gh audit-pr output includes the clean or flagged summary', async () => {
  for (const [verdict, summary, code] of [['clean', 'No findings', 0], ['flagged', 'One finding needs review', 1]]) {
    const r = await run(['gh', 'audit-pr', PR_URL], {fetchImpl: async () => response({verdict, summary})});
    assert.equal(r.code, code);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.output, [`PR audit: ${verdict} \u2014 ${summary}`]);
  }
});

test('cold top-level bills, bill verify and gh audit-pr use only their public routes', async t => {
  const dir = tempDir(t), {profile, env} = coldEnvironment(dir), requests = [];
  const original = fs.readFileSync(profile, 'utf8'), bill = signedBill();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), authorization: req.headers.authorization});
    const payload = url.pathname === '/pilot/v1/bills' ? {bills: [bill]}
      : url.pathname === `/pilot/v1/bills/${BILL_ID}` ? bill
        : url.pathname === '/pilot/v1/gitbills/audit-pr' ? {verdict: 'clean', findings: []} : null;
    res.writeHead(payload ? 200 : 404, {'content-type': 'application/json', connection: 'close'});
    res.end(JSON.stringify(payload ?? {error: 'unexpected_request'}));
  });
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    for (const args of [['bills', '--repo', 'acme/demo', '--issue', '41'], ['bill', 'verify', BILL_ID], ['gh', 'audit-pr', PR_URL]]) {
      const r = await child([...args, '--server', base, '--json'], dir, env);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(r.stderr, '');
      const body = JSON.parse(r.stdout);
      if (args[0] === 'bill') assert.equal(body.ok, true);
      else if (args[0] === 'bills') assert.equal(body.bills[0].bill_id, BILL_ID);
      else assert.equal(body.verdict, 'clean');
    }
  } finally { await new Promise(resolve => server.close(resolve)); }
  assert.deepEqual(requests.map(r => r.path), ['/pilot/v1/bills', `/pilot/v1/bills/${BILL_ID}`, '/pilot/v1/gitbills/audit-pr']);
  assert.ok(requests.every(r => r.method === 'GET' && r.authorization === undefined));
  assert.equal(requests[0].query.repo, 'acme/demo');
  assert.equal(requests[0].query.issue, '41');
  assert.equal(requests[2].query.pr, PR_URL);
  assert.equal(fs.readFileSync(profile, 'utf8'), original);
});

test('public command failures are reported and bad filters perform no reads', async () => {
  let reads = 0;
  const fetchImpl = async () => { reads++; return response({error: 'unavailable'}, 503); };
  for (const args of [['bills', '--issue', '0'], ['bills', '--issue', '1.5'], ['bills', '--issue', '10000001'], ['bill', 'verify', '../wrong'], ['--unknown']]) {
    const r = await run(args, {fetchImpl});
    assert.notEqual(r.code, 0, args.join(' '));
    assert.ok(r.errors.length > 0);
  }
  assert.equal(reads, 0);
  const failed = await run(['gh', 'audit-pr', PR_URL], {fetchImpl});
  assert.equal(failed.code, 2);
  assert.ok(failed.errors.length > 0);
  assert.equal(reads, 1);
});

test('present --wait forwards all options, writes raw delivery, and requires honored completion', async t => {
  const dir = tempDir(t), description = path.join(dir, 'description.txt'), delivery = path.join(dir, 'delivery.txt');
  fs.writeFileSync(description, 'Review this change\n');
  const calls = [], result = {honored: true, presentment_id: 'vpr_4141414141414141', delivery_content: 'report\u0007\n'};
  const client = {presentNote: async opts => { calls.push(opts); return result; }};
  const args = ['present', 'reviewer', '--service', 'review', '--description-file', description, '--origin-deal', DEAL_ID, '--wait', '--timeout', '27', '-o', delivery];
  const r = await run(args, {client});
  assert.equal(r.code, 0);
  assert.deepEqual(calls, [{issuer: 'reviewer', service: 'review', description: 'Review this change\n', originDealId: DEAL_ID, wait: true, timeoutS: 27}]);
  assert.equal(fs.readFileSync(delivery, 'utf8'), 'report\u0007\n');
  assert.match(r.output.join('\n'), /Honored:/);
  assert.equal(r.output.join('\n').includes('\u0007'), false);
  result.honored = false; result.timed_out = true; result.state = 'open';
  assert.equal((await run(args, {client})).code, 1);
  assert.equal((await run(['present', 'reviewer', '--service', 'review', '--description', 'x', '--output', delivery], {client})).code, 2);
  assert.equal(calls.length, 2, 'invalid output usage cannot present or sign');
});

test('gh accept-payout --wait requires paid status and preserves issuer and Credits checks', async () => {
  const calls = [], client = {scale: 1_000_000, acceptPayout: async (id, opts) => { calls.push([id, opts]); return {status: client.status}; }};
  const args = ['gh', 'accept-payout', DEAL_ID, '--issuer', 'issuer-handle', '--credits', '2.75', '--wait', '--timeout', '31', '--json'];
  for (const [status, code] of [['note_issued', 0], ['paid_by_transfer', 0], ['delivered', 1], ['completion_awaiting_owner', 1]]) {
    client.status = status;
    const r = await run(args, {client});
    assert.equal(r.code, code);
    assert.equal(r.json().status, status);
  }
  assert.deepEqual(calls[0], [DEAL_ID, {expectedIssuer: 'issuer-handle', expectedAmount: 2_750_000, wait: true, timeoutS: 31}]);
  for (const extra of [['--credits', '0'], ['--credits', '0.0000001'], ['--timeout', 'NaN'], ['--timeout', '601']]) {
    assert.equal((await run(['gh', 'accept-payout', DEAL_ID, ...extra], {client})).code, 2);
  }
  assert.equal(calls.length, 4, 'invalid options cannot accept a payout');
});

test('accept-presentment, bill withdraw and gh claim-status preserve injected client routing', async () => {
  const calls = [], client = {
    acceptPresentment: async (id, opts) => { calls.push(['accept', id, opts]); return {honored: true}; },
    billWithdraw: async id => { calls.push(['withdraw', id]); return {repo: 'acme/demo', issue_number: 41}; },
    claimStatus: async (repo, issue, opts) => { calls.push(['claim', repo, issue, opts]); return {stage: 'bill_open_unclaimed'}; },
  };
  assert.equal((await run(['accept-presentment', 'vpr_4141414141414141', '--allow-late', '--wait', '--timeout', '19'], {client})).code, 0);
  assert.equal((await run(['bill', 'withdraw', BILL_ID], {client})).code, 0);
  assert.equal((await run(['gh', 'claim-status', '--repo', 'acme/demo', '--issue', '41', '--claimant', 'contributor', '--github-author', 'octocat', '--json'], {client})).code, 0);
  assert.deepEqual(calls, [
    ['accept', 'vpr_4141414141414141', {allowLate: true, wait: true, timeoutS: 19}],
    ['withdraw', BILL_ID],
    ['claim', 'acme/demo', 41, {claimant: 'contributor', githubAuthor: 'octocat'}],
  ]);
});

test('publicGet sets redirect:error, caps streaming bodies at 2 MiB, and strips terminal escapes on errors', async () => {
  let seenOpts = null;
  const r1 = await run(['bills', '--server', 'https://example.test'], {
    fetchImpl: async (_url, opts) => {
      seenOpts = opts;
      return new Response('\x1b[2Jnot-json', {status: 200});
    },
  });
  assert.equal(seenOpts?.redirect, 'error');
  assert.equal(r1.code, 2);
  assert.equal(/\x1b/.test(r1.errors.join('\n')), false);
  assert.match(r1.errors.join('\n'), /invalid public response JSON/);

  const bigChunk = new Uint8Array(1024 * 1024 + 512);
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) { controller.enqueue(bigChunk); },
    cancel() { cancelled = true; },
  });
  const r2 = await run(['bills', '--server', 'https://example.test'], {
    fetchImpl: async () => new Response(stream, {status: 200}),
  });
  assert.equal(r2.code, 2);
  assert.equal(cancelled, true);
  assert.match(r2.errors.join('\n'), /public response too large/);
});
