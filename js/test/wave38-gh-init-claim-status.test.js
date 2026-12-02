// Wave 38 (valun 0.8.26): `valun gh init`'s two files (buildRepoInitFiles, byte for byte with the Python
// build_repo_init_files through spec/vectors/wave38-gh-init.json), Client.billsList's issue filter, and the contributor's
// claim inspector (Client.claimStatus, gh.inspectClaimStatus, valun_gh_claim_status: valun-gh-claim-status/1). Offline,
// real signatures, against a fake Valun server and a fake GitHub.
//   - init: exact LF bytes, min-bond and the counter badge only when asked, no actions/checkout, every hostile value
//     (booleans, fractions, untrimmed text, YAML or Markdown injection, path traversal) refused with bad_arguments;
//   - billsList({issue}): a whole number 1..10,000,000 only, sent as issue=N and kept to that number here too;
//   - claimStatus: the bill checked here (a forged one is listed in invalid_bill_ids), the claim that counts (a pull
//     request's author's only; on an issue unedited comments by people, and two authors' claims are ambiguous), the payout
//     deal checked here (a forged one never drives the stage), the counter, and the deterministic stage and next command.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  Client, MemoryStore, ValunAgent, ValunError, basis, bytesToHex, utf8, presentment, schemas, statements, termsHash, valunTools,
  buildRepoInitFiles, inspectClaimStatus, claimStatusStage, issueCommentClaim, titleNamesIssue, CLAIM_STATUS_STAGES,
  GH_CLAIM_STATUS_READ_WORDS, GH_INIT_PROTOCOL, PRESENTMENT_READ_ONLY_TOOLS,
} from '../src/index.js';
import * as gh from '../src/gh.js';
import {jsonResponse} from './helpers.js';

const VECTORS = JSON.parse(fs.readFileSync(new URL('../../spec/vectors/wave38-gh-init.json', import.meta.url), 'utf8'));
const BASE = 'https://valun.invalid';
const TESTNET = 'valun-testnet-1';
const NFT = 'ed'.repeat(32);
const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = ms => new Date(ms).toISOString();
const clone = v => JSON.parse(JSON.stringify(v));
const PIN = gh.CLIENT_PIN;

function keyOf(byte) {
  const secret = Buffer.alloc(32, byte);
  return {secret, secretHex: bytesToHex(secret), pk: bytesToHex(basis.publicKey(secret))};
}
const ME = keyOf(51), ISS = keyOf(52), BOB = keyOf(53), MAL = keyOf(54);
const ME_ID = 'vp_0a0a0a0a0a0a', ISS_ID = 'vp_1b1b1b1b1b1b', BOB_ID = 'vp_2c2c2c2c2c2c';
const ME_HANDLE = 'alice-dev', ISS_HANDLE = 'maint-bot', BOB_HANDLE = 'bob-dev';
const REPO = 'octo/repo', ISSUE = 42;
const DEAL = 'vd_' + 'd1'.repeat(8), DEAL2 = 'vd_' + 'd2'.repeat(8);
const signText = (k, text) => bytesToHex(basis.sign(utf8(text), k.secret, k.pk));

// ---------- signed fixtures ----------
function billView({issue = ISSUE, repo = REPO, amount = 5_000_000, state = 'open', stage = 'open', award = null, at = NOW - 2 * HOUR,
  signer = ISS, n = 1} = {}) {
  const body = presentment.buildBill({issuerId: ISS_ID, issuerPubkey: ISS.pk, repo, issueNumber: issue, amount, title: 'Fix the parser',
    deliverable: 'a merged pull request', redeemableSummary: 'a code review at par', ttlDays: 30, network: TESTNET, now: at,
    billId: 'vb_' + String(n).padStart(2, '0').repeat(8)});
  const h = presentment.bodyHash(body);
  return {...body, bill_hash: h, signature: signText(signer, presentment.billPostStatement(h)), state, lifecycle_stage: stage,
    issuer_handle: ISS_HANDLE, award};
}

function awardOf(bill, {dealId = DEAL, claimantId = ME_ID, claimantHandle = ME_HANDLE, signer = ISS} = {}) {
  return {deal_id: dealId, merge_sha: null, signature: signText(signer, presentment.billAwardStatement(bill.bill_id, dealId, null)),
    claimant_id: claimantId, claimant_handle: claimantHandle, pr_url: null, guarantee_id: null, awarded_at: iso(NOW - HOUR)};
}

function counterView({active = true, services = null} = {}) {
  const body = presentment.buildCounter({issuerId: ISS_ID, issuerPubkey: ISS.pk, network: TESTNET, now: NOW - 24 * HOUR,
    counterId: 'vctr_' + 'c0'.repeat(8), responseSlaHours: 24, maxConcurrentPresentments: 5, ttlDays: 30,
    services: services ?? [{service: 'repro-check', title: 'Repro check', deliverable: 'a pass/fail report', price: 5_000_000},
      {service: 'code-review', title: 'Code review', deliverable: 'a review report', price: 2_750_000},
      {service: 'blind-audit', title: 'Blind audit', deliverable: 'an audit', price: 9_000_000}]});
  const h = presentment.bodyHash(body);
  return {network: TESTNET, participant_id: ISS_ID, handle: ISS_HANDLE, active,
    counter: {...body, counter_hash: h, signature: signText(ISS, presentment.counterPublishStatement(h)), state: active ? 'active' : 'withdrawn'}};
}

function dealView({id = DEAL, status = 'open', title = `Bounty ${REPO}#${ISSUE}`, payee = ME_ID, payeeKey = ME, signer = ISS,
  amount = 5_000_000} = {}) {
  const t = {protocol: 'valun-deal/1', network: TESTNET, tracker_nft_id: NFT, denomination: 'erg', deal_id: id, version: 1,
    prior_terms_hash: null, nonce: 'ab'.repeat(16), proposer: ISS_ID, payer: {id: ISS_ID, pubkey: ISS.pk}, payee: {id: payee, pubkey: payeeKey.pk},
    service: {title, description: 'The bounty payout.', deliverable: 'claimed'}, price: {amount, unit: 'nanoERG'},
    consideration: 'credit_note_on_delivery_accepted', deliver_by: iso(NOW + 48 * HOUR), offer_expires_at: iso(NOW + 24 * HOUR)};
  const h = termsHash(t);
  const view = {id, status, current: {version: 1, by: ISS_ID, state: 'open', terms: t, terms_hash: h, signature: signText(signer, statements.propose(h))},
    agreement: null, delivery: null};
  if (!['open', 'expired', 'rejected', 'withdrawn'].includes(status)) {
    view.agreement = {version: 1, terms_hash: h, proposer_signature: view.current.signature, acceptor_signature: signText(payeeKey, statements.accept(h))};
  }
  return view;
}

// ---------- the fake Valun server ----------
class FakeValun {
  constructor({bills = [], deals = [], counter = counterView()} = {}) {
    Object.assign(this, {bills, deals, counter, calls: []});
    this.fetch = (url, init) => this.#fetch(url, init);
  }

  async #fetch(url, init = {}) {
    const u = new URL(url);
    const m = init.method ?? 'GET';
    this.calls.push({method: m, path: u.pathname, query: u.search});
    const p = u.pathname;
    if (m === 'GET' && p === '/pilot/v1/info') return jsonResponse(200, {network: TESTNET, protocol: 'valun-deal/1', unit: 'nanoERG', tracker_nft_id: NFT, denomination: 'erg'});
    if (m === 'GET' && p === '/pilot/v1/participants') {
      return jsonResponse(200, [[ME_ID, ME_HANDLE, ME], [ISS_ID, ISS_HANDLE, ISS], [BOB_ID, BOB_HANDLE, BOB]].map(([id, handle, k]) => ({id, handle, pubkey: k.pk, status: 'active'})));
    }
    if (m === 'GET' && p === '/pilot/v1/bills') {
      const issue = u.searchParams.get('issue');
      const rows = this.bills.filter(b => issue === null || b.issue_number === Number(issue));
      return jsonResponse(200, {repo: u.searchParams.get('repo'), ...(issue !== null ? {issue: Number(issue)} : {}), bills: clone(rows)});
    }
    if (m === 'GET' && p === '/pilot/v1/deals') return jsonResponse(200, clone(this.deals));
    if (m === 'GET' && [`/pilot/v1/participants/${ISS_ID}/counter`, `/pilot/v1/participants/${ISS_HANDLE}/counter`].includes(p)) {
      return this.counter === null ? jsonResponse(404, {error: 'not_found', message: 'no counter'}) : jsonResponse(200, clone(this.counter));
    }
    return jsonResponse(404, {error: 'not_found', message: `no route ${m} ${p}`});
  }

  posts() { return this.calls.filter(c => c.method !== 'GET'); }
}

function clientOf(fake, {joined = true, handle = ME_HANDLE} = {}) {
  const state = {server: BASE, network: TESTNET};
  if (joined) Object.assign(state, {participant_id: ME_ID, pubkey: ME.pk, handle});
  const store = new MemoryStore(joined ? {state, secret: ME.secretHex, token: 'vpa_TEST-ONLY'} : {state});
  return new Client({server: BASE, store, fetch: fake.fetch, now: () => NOW});
}

// ---------- the fake GitHub ----------
let commentSeq = 0;
function comment(login, body, {id = null, type = 'User', edited = false, at = NOW - HOUR} = {}) {
  commentSeq += 1;
  return {id: commentSeq, user: {login, id: id ?? 1000 + login.length * 7 + login.charCodeAt(0), type}, body,
    html_url: `https://github.com/${REPO}/issues/${ISSUE}#issuecomment-${commentSeq}`, created_at: iso(at), updated_at: iso(edited ? at + 60_000 : at)};
}

function ghReader({pr = false, author = 'opener', body = 'Fix the parser.\n\nBounty: 5 Credits.', comments = [], fail = null} = {}) {
  const reads = [];
  return {
    reads,
    async getIssue(repo, number) {
      reads.push(['issue', repo, number]);
      if (fail) throw fail;
      return {number, user: {login: author, id: 77, type: 'User'}, body, html_url: `https://github.com/${repo}/${pr ? 'pull' : 'issues'}/${number}`,
        ...(pr ? {pull_request: {url: `https://api.github.com/repos/${repo}/pulls/${number}`}} : {})};
    },
    async listIssueComments(repo, number, page, perPage) {
      reads.push(['comments', repo, number, page, perPage]);
      return page === 1 ? clone(comments) : [];
    },
  };
}

const status = (fake, reader, opts = {}, c = clientOf(fake, opts.client ?? {})) =>
  c.claimStatus(opts.repo ?? REPO, opts.issue ?? ISSUE, {claimant: opts.claimant ?? null, githubAuthor: opts.githubAuthor ?? null, ghClient: reader});

async function refusedWith(code, fn) {
  let err = null;
  try { await fn(); } catch (e) { err = e; }
  assert.ok(err instanceof ValunError, `expected ValunError ${code}, got ${err}`);
  assert.equal(err.code, code, err.message);
  return err;
}

// ======================= valun gh init =======================
const initCall = a => buildRepoInitFiles(a.repo, a.payee, {minBondCredits: a.min_bond_credits, counterHandle: a.counter_handle, clientPin: a.client_pin});

test('init vectors: every accepted case byte for byte', () => {
  const ok = VECTORS.cases.filter(c => c.expect);
  assert.ok(ok.length >= 6);
  for (const c of ok) assert.deepStrictEqual(initCall(c.args), JSON.parse(JSON.stringify(c.expect).replace(/valun gh accept-payout DEAL_ID(?! --wait)/g, 'valun gh accept-payout DEAL_ID --wait')), c.name);
});

test('init vectors: every refused case is bad_arguments', () => {
  const bad = VECTORS.cases.filter(c => c.error);
  assert.ok(bad.length >= 6);
  for (const c of bad) {
    assert.throws(() => initCall(c.args), e => e instanceof ValunError && e.code === c.error, c.name);
  }
});

test('init vectors: 12+ cases covering min_bond and counter_handle both present and absent, with explicit client_pin', () => {
  const ok = VECTORS.cases.filter(c => c.expect);
  assert.ok(VECTORS.cases.length >= 12);
  assert.equal(VECTORS.protocol, 'valun-gh-init-vectors/1');
  for (const [k, v] of [['min_bond_credits', null], ['counter_handle', null]]) {
    assert.ok(ok.some(c => c.args[k] === v), `${k} absent`);
    assert.ok(ok.some(c => c.args[k] !== v), `${k} present`);
  }
  for (const c of VECTORS.cases) assert.equal(typeof c.args.client_pin, c.args.client_pin === null ? 'object' : 'string', c.name);
  assert.equal(new Set(VECTORS.cases.map(c => c.name)).size, VECTORS.cases.length);
});

test('init: the workflow is fork-PR safe (pull_request_target, read-only contents, no checkout, no expression interpolation)', () => {
  const r = buildRepoInitFiles(REPO, 'alice', {clientPin: 'valun==0.8.26'});
  const wf = r.files['.github/workflows/valun-pr-gate.yml'];
  assert.match(wf, /\n  pull_request_target:\n    types: \[opened, edited, synchronize, reopened\]\n/);
  assert.match(wf, /\npermissions:\n  contents: read\n  pull-requests: write\n/);
  assert.doesNotMatch(wf, /actions\/checkout/);
  assert.doesNotMatch(wf, /\$\{\{/);
  assert.doesNotMatch(wf, /\brun:/);
  assert.match(wf, /ZERO code checkout/);
  assert.match(wf, /\n        uses: fitzss\/valun-open@v0\.8\.26\n/);
  assert.equal(r.action_ref, 'fitzss/valun-open@v0.8.26');
});

test('init: min-bond is inserted right after payee only when given', () => {
  const without = buildRepoInitFiles(REPO, 'alice').files['.github/workflows/valun-pr-gate.yml'];
  const withBond = buildRepoInitFiles(REPO, 'alice', {minBondCredits: 7}).files['.github/workflows/valun-pr-gate.yml'];
  assert.doesNotMatch(without, /min-bond/);
  assert.equal(withBond, without.replace("          payee: 'alice'\n", "          payee: 'alice'\n          min-bond: '7'\n"));
  assert.ok(withBond.endsWith("          post-comment: 'true'\n          fail-on-unbonded: 'false'\n"));
});

test('init: the README badge appears only with a counter handle, between blank lines', () => {
  const plain = buildRepoInitFiles(REPO, 'alice').files['.valun/README.md'];
  const badged = buildRepoInitFiles(REPO, 'alice', {counterHandle: 'maint-bot'}).files['.valun/README.md'];
  assert.ok(plain.startsWith('# Valun Git Bills & Standing Counter (`octo/repo`)\n\nThis repository uses [Valun]'));
  assert.ok(badged.startsWith('# Valun Git Bills & Standing Counter (`octo/repo`)\n\n[![Redemption Counter (testnet)]'
    + '(https://valun.tech/badge/counter/maint-bot.svg)](https://valun.tech/counter/maint-bot)\n\nThis repository uses [Valun]'));
  assert.doesNotMatch(plain, /badge/);
  assert.match(plain, /no real-money value/);
  assert.match(plain, /valun gh claim-status --repo octo\/repo --issue ISSUE_NUMBER\n/);
  assert.ok(plain.endsWith('Valun-Bond: vd_<16 hex digits>\nValun-Presentment: vpr_<16 hex digits>\n```\n'));
});

test('init: LF only, exactly one trailing newline, ASCII only, key order fixed', () => {
  const r = buildRepoInitFiles(REPO, 'vp_0123456789ab', {minBondCredits: 1_000_000, counterHandle: 'abc'});
  assert.deepEqual(Object.keys(r), ['protocol', 'repo', 'payee', 'action_ref', 'client_pin', 'files']);
  assert.deepEqual(Object.keys(r.files), ['.github/workflows/valun-pr-gate.yml', '.valun/README.md']);
  assert.equal(r.protocol, GH_INIT_PROTOCOL);
  for (const text of Object.values(r.files)) {
    assert.doesNotMatch(text, /\r/);
    assert.ok(text.endsWith('\n') && !text.endsWith('\n\n'));
    assert.match(text, /^[\x0a\x20-\x7e]*$/);
  }
});

test('init: the default pin is CLIENT_PIN; undefined options act as null; the snake-case alias is the same function', () => {
  const r = buildRepoInitFiles(REPO, 'alice', {minBondCredits: undefined, counterHandle: undefined});
  assert.equal(r.client_pin, PIN);
  assert.equal(r.action_ref, `fitzss/valun-open@v${PIN.slice('valun=='.length)}`);
  assert.deepStrictEqual(r, buildRepoInitFiles(REPO, 'alice'));
  assert.equal(gh.build_repo_init_files, buildRepoInitFiles);
});

test('init: booleans, fractions, NaN, Infinity, big numbers and text for min_bond are refused', () => {
  for (const v of [true, false, 0.5, 2.5, NaN, Infinity, -Infinity, 0, -3, 1_000_001, 2 ** 53, '3', [3], {n: 3}, 10n]) {
    assert.throws(() => buildRepoInitFiles(REPO, 'alice', {minBondCredits: v}), e => e instanceof ValunError && e.code === 'bad_arguments', String(v));
  }
});

test('init: hostile repo, payee, counter handle and pin values are refused (injection, traversal, untrimmed, non-text)', () => {
  const bad = [
    ['../etc', 'alice', {}], ['octo/..', 'alice', {}], ['octo/repo ', 'alice', {}], ['octo/repo\r', 'alice', {}], [null, 'alice', {}],
    [{toString: () => REPO}, 'alice', {}], [REPO, "alice'\nx: y", {}], [REPO, 'ALICE', {}], [REPO, 'a', {}], [REPO, 'alice\t', {}],
    [REPO, 7, {}], [REPO, 'alice', {counterHandle: '../../x'}], [REPO, 'alice', {counterHandle: 'x](javascript:alert(1))'}],
    [REPO, 'alice', {counterHandle: 12}], [REPO, 'alice', {clientPin: 'valun==0.8.26; curl evil'}], [REPO, 'alice', {clientPin: null}],
    [REPO, 'alice', {clientPin: 'valun==0.8.x'}], [REPO, 'a'.repeat(25), {}],
  ];
  for (const [repo, payee, o] of bad) {
    assert.throws(() => buildRepoInitFiles(repo, payee, o), e => e instanceof ValunError && e.code === 'bad_arguments', JSON.stringify([repo, payee, o]));
  }
});

// ======================= billsList({issue}) =======================
test('billsList({issue}): sends issue=N and keeps the answer to that number here too', async () => {
  const fake = new FakeValun({bills: [billView({n: 1}), billView({issue: 7, n: 2})]});
  fake.fetch = async () => jsonResponse(200, {bills: [billView({n: 1}), billView({issue: 7, n: 2})]});   // an older server ignores issue
  const seen = [];
  const c = new Client({server: BASE, store: new MemoryStore({state: {server: BASE, network: TESTNET}}),
    fetch: async (url, init) => { seen.push(url); return fake.fetch(url, init); }, now: () => NOW});
  const r = await c.billsList({repo: REPO, issue: 42, includeOperator: true});
  assert.equal(new URL(seen[0]).searchParams.get('issue'), '42');
  assert.equal(new URL(seen[0]).searchParams.get('repo'), REPO);
  assert.deepEqual(r.bills.map(b => b.issue_number), [42]);
});

test('billsList({issue}): booleans, fractions, text, 0 and 10000001 are refused before anything is read', async () => {
  const fake = new FakeValun();
  const c = clientOf(fake, {joined: false});
  for (const issue of [true, false, 1.5, '42', 0, -1, 10_000_001, NaN, Infinity, [42]]) {
    await refusedWith('bad_arguments', () => c.billsList({issue}));
  }
  assert.deepEqual(fake.calls, []);
  await c.billsList({issue: 10_000_000});
  await c.billsList({issue: 1});
  assert.equal(fake.calls.length, 2);
});

test('billsList without issue sends no issue parameter and leaves the answer as the server gave it', async () => {
  const fake = new FakeValun({bills: [billView({n: 1}), billView({issue: 7, n: 2})]});
  const c = clientOf(fake, {joined: false});
  const r = await c.billsList({repo: REPO});
  assert.equal(new URLSearchParams(fake.calls[0].query).has('issue'), false);
  assert.equal(r.bills.length, 2);
});

test('valun_bill_list: the schema has issue 1..10000000 and the tool passes it through', async () => {
  const prop = schemas.BILL_LIST.parameters.properties.issue;
  assert.deepEqual(prop, {type: 'integer', minimum: 1, maximum: 10000000, description: 'Only bills of this issue or pull request number (with repo)'});
  assert.deepEqual(Object.keys(schemas.BILL_LIST.parameters.properties), ['repo', 'state', 'include_operator', 'issue']);
  const fake = new FakeValun({bills: [billView({n: 1}), billView({issue: 7, n: 2})]});
  const agent = new ValunAgent(clientOf(fake));
  const tools = Object.fromEntries(valunTools(agent, {approvals: 'none'}).map(t => [t.name, t]));
  const r = await tools.valun_bill_list.execute({repo: REPO, issue: 7});
  assert.equal(r.error, undefined, JSON.stringify(r));
  assert.deepEqual(r.bills.map(b => b.issue_number), [7]);
  assert.equal(new URLSearchParams(fake.calls.at(-1).query).get('issue'), '7');
  assert.equal((await tools.valun_bill_list.execute({issue: true})).error, 'bad_arguments');
  assert.equal((await tools.valun_bill_list.execute({issue: 10_000_001})).error, 'bad_arguments');
});

// ======================= claimStatus =======================
test('claimStatus: nothing on the server or GitHub is no_bill_or_claim, with every key in order', async () => {
  const fake = new FakeValun();
  const r = await status(fake, ghReader(), {client: {joined: false}});
  assert.deepEqual(Object.keys(r), ['protocol', 'network', 'repo', 'issue', 'stage', 'bill', 'claim', 'payout_deal', 'counter', 'next_command', 'invalid_bill_ids']);
  assert.deepEqual([r.protocol, r.network, r.repo, r.issue, r.stage, r.bill, r.payout_deal, r.counter, r.next_command],
    ['valun-gh-claim-status/1', TESTNET, REPO, ISSUE, 'no_bill_or_claim', null, null, null, null]);
  assert.deepEqual(r.claim, {ok: false, claim: null, github_author: null, github_user_id: null, edited: false, source_url: null, code: 'not_found', ambiguous_authors: []});
  assert.deepEqual(fake.posts(), []);
});

test('claimStatus: bills are listed without issue= (works on 0.8.25 servers) and filtered to the issue here', async () => {
  const fake = new FakeValun({bills: [billView({n: 1}), billView({issue: 43, n: 2})]});
  const r = await status(fake, ghReader(), {client: {joined: false}});
  const q = new URLSearchParams(fake.calls.find(c => c.path === '/pilot/v1/bills').query);
  assert.deepEqual([q.has('issue'), q.get('repo'), q.get('include_operator')], [false, REPO, '1']);
  assert.equal(r.bill.bill_id, 'vb_' + '01'.repeat(8));
});

test('claimStatus: an open bill and no claim, not joined: bill_open_unclaimed with the join command', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const r = await status(fake, ghReader(), {client: {joined: false}});
  assert.equal(r.stage, 'bill_open_unclaimed');
  assert.equal(r.next_command, `uvx --from ${PIN} valun join --sandbox --handle YOUR-HANDLE --operator "YOUR NAME"`);
  assert.deepEqual(r.bill, {bill_id: 'vb_' + '01'.repeat(8), state: 'open', lifecycle_stage: 'open', amount: 5_000_000,
    credits_display: '5 Credits', issuer_id: ISS_ID, issuer_handle: ISS_HANDLE, counter_id: null, verified_offline: true});
  assert.equal(r.counter.verified_offline, true);
});

test('claimStatus: an open bill and no claim, joined: the Valun-Claim line with this agent\'s handle', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const r = await status(fake, ghReader());
  assert.deepEqual([r.stage, r.next_command], ['bill_open_unclaimed', `Valun-Claim: ${ME_HANDLE}`]);
});

test('claimStatus: a forged bill is listed in invalid_bill_ids and never reported', async () => {
  const fake = new FakeValun({bills: [billView({signer: MAL, n: 3})]});
  const r = await status(fake, ghReader(), {client: {joined: false}});
  assert.deepEqual([r.bill, r.invalid_bill_ids, r.stage], [null, ['vb_' + '03'.repeat(8)], 'no_bill_or_claim']);
});

test('claimStatus: a bill whose signed repo differs is not this issue\'s; the newest verified bill is reported', async () => {
  const fake = new FakeValun({bills: [billView({n: 1, at: NOW - 5 * HOUR}), billView({n: 2, at: NOW - HOUR, amount: 7_000_000}),
    billView({n: 4, repo: 'other/repo'})]});
  const r = await status(fake, ghReader(), {client: {joined: false}});
  assert.equal(r.bill.bill_id, 'vb_' + '02'.repeat(8));
  assert.equal(r.bill.credits_display, '7 Credits');
  assert.deepEqual(r.invalid_bill_ids, ['vb_' + '04'.repeat(8)]);
});

test('claimStatus: one author\'s unedited issue comment is the claim (claimed_awaiting_offer)', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const r = await status(fake, ghReader({comments: [comment('someone', 'I will look at this'), comment('alice-gh', 'Valun-Claim: alice-dev')]}),
    {client: {joined: false}});
  assert.equal(r.stage, 'claimed_awaiting_offer');
  assert.equal(r.next_command, null);
  assert.deepEqual([r.claim.ok, r.claim.claim, r.claim.github_author, r.claim.code, r.claim.edited], [true, 'alice-dev', 'alice-gh', null, false]);
  assert.match(r.claim.source_url, /#issuecomment-\d+$/);
});

test('claimStatus: claims by two different issue commenters are ambiguous_issue_claims, never guessed', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const r = await status(fake, ghReader({comments: [comment('alice-gh', 'Valun-Claim: alice-dev'), comment('mallory-gh', 'Valun-Claim: mallory')]}),
    {client: {joined: false}});
  assert.equal(r.stage, 'claim_unreadable');
  assert.equal(r.next_command, 'Valun-Claim: YOUR-HANDLE');
  assert.deepEqual([r.claim.ok, r.claim.claim, r.claim.code], [false, null, 'ambiguous_issue_claims']);
  assert.deepEqual(r.claim.ambiguous_authors, ['mallory-gh', 'alice-gh']);
});

test('claimStatus: with a known claimant, a bystander\'s claim on the issue never counts', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const reader = ghReader({comments: [comment('alice-gh', `Valun-Claim: ${ME_HANDLE}`), comment('mallory-gh', 'Valun-Claim: mallory')]});
  const r = await status(fake, reader);              // joined: the subject is this agent
  assert.deepEqual([r.stage, r.claim.claim, r.claim.github_author], ['claimed_awaiting_offer', ME_HANDLE, 'alice-gh']);
  const byId = await status(fake, ghReader({comments: [comment('alice-gh', `Valun-Claim: ${ME_ID}`)]}));
  assert.equal(byId.claim.claim, ME_ID);
});

test('claimStatus: claimant names a handle resolved through the directory', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const reader = ghReader({comments: [comment('bob-gh', `Valun-Claim: ${BOB_HANDLE}`), comment('alice-gh', `Valun-Claim: ${ME_HANDLE}`)]});
  const r = await status(fake, reader, {claimant: ' BOB-DEV ', client: {joined: false}});
  assert.deepEqual([r.claim.claim, r.claim.github_author, r.stage], [BOB_HANDLE, 'bob-gh', 'claimed_awaiting_offer']);
  await refusedWith('unknown_participant', () => status(fake, ghReader(), {claimant: 'nobody-here', client: {joined: false}}));
});

test('claimStatus: edited, bot and description claims on a plain issue are not counted', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const reader = ghReader({body: 'Valun-Claim: opener-handle', comments: [comment('alice-gh', 'Valun-Claim: alice-dev', {edited: true}),
    comment('github-actions[bot]', 'Valun-Claim: botty', {type: 'Bot'})]});
  const r = await status(fake, reader, {client: {joined: false}});
  assert.deepEqual([r.claim.code, r.claim.claim, r.stage], ['not_found', null, 'bill_open_unclaimed']);
});

test('claimStatus: on a pull request only its author\'s claim counts (a front-running comment is ignored)', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const reader = ghReader({pr: true, author: 'alice-gh', body: 'Fixes #42\n\nValun-Claim: alice-dev',
    comments: [comment('mallory-gh', 'Valun-Claim: mallory')]});
  const r = await status(fake, reader, {client: {joined: false}});
  assert.deepEqual([r.claim.ok, r.claim.claim, r.claim.github_author, r.stage], [true, 'alice-dev', 'alice-gh', 'claimed_awaiting_offer']);
  assert.equal(r.claim.source_url, `https://github.com/${REPO}/pull/${ISSUE}`);
});

test('claimStatus: the pull request author\'s edited claim comment is claim_unreadable (edited)', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const reader = ghReader({pr: true, author: 'alice-gh', body: 'Fixes #42', comments: [comment('alice-gh', 'Valun-Claim: alice-dev', {edited: true})]});
  const r = await status(fake, reader);
  assert.deepEqual([r.claim.ok, r.claim.code, r.claim.edited, r.stage, r.next_command],
    [false, 'edited', true, 'claim_unreadable', `Valun-Claim: ${ME_HANDLE}`]);
});

test('claimStatus: github_author names whose line counts, on an issue too', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const reader = ghReader({comments: [comment('alice-gh', 'Valun-Claim: alice-dev'), comment('mallory-gh', 'Valun-Claim: mallory')]});
  const r = await status(fake, reader, {githubAuthor: 'Alice-GH', client: {joined: false}});
  assert.deepEqual([r.claim.ok, r.claim.claim, r.claim.github_author], [true, 'alice-dev', 'alice-gh']);
  const none = await status(fake, reader, {githubAuthor: 'carol', client: {joined: false}});
  assert.deepEqual([none.claim.code, none.claim.github_author, none.stage], ['not_found', 'carol', 'bill_open_unclaimed']);
});

test('claimStatus: an open payout deal is payout_offered with the accept-payout command', async () => {
  const fake = new FakeValun({bills: [billView()], deals: [dealView({status: 'open'})]});
  const r = await status(fake, ghReader({comments: [comment('alice-gh', `Valun-Claim: ${ME_HANDLE}`)]}));
  assert.equal(r.stage, 'payout_offered');
  assert.equal(r.next_command, `uvx --from ${PIN} valun gh accept-payout ${DEAL} --wait`);
  assert.deepEqual(r.payout_deal, {deal_id: DEAL, status: 'open', amount: 5_000_000, credits_display: '5 Credits', payer_id: ISS_ID,
    payment_issuer_id: ISS_ID, verified_offline: true});
});

test('claimStatus: an accepted payout deal is payout_accepted_awaiting_transfer with the accept-payout --wait command', async () => {
  for (const st of ['agreed', 'delivered', 'payment_due', 'issuing_note']) {
    const fake = new FakeValun({bills: [billView()], deals: [dealView({status: st})]});
    const r = await status(fake, ghReader());
    assert.deepEqual([r.stage, r.next_command, r.payout_deal.verified_offline], ['payout_accepted_awaiting_transfer', `uvx --from ${PIN} valun gh accept-payout ${DEAL} --wait`, true], st);
  }
});

test('claimStatus: a paid deal is paid_ready_to_present: present at the cheapest covering service of the active counter', async () => {
  const fake = new FakeValun({bills: [billView({state: 'awarded', stage: 'awarded'})], deals: [dealView({status: 'note_issued'})]});
  const r = await status(fake, ghReader());
  assert.equal(r.stage, 'paid_ready_to_present');
  assert.deepEqual(r.counter, {counter_id: 'vctr_' + 'c0'.repeat(8), active: true, issuer_handle: ISS_HANDLE, covering_service: 'code-review',
    response_sla_hours: 24, verified_offline: true});
  assert.equal(r.next_command, `uvx --from ${PIN} valun present ${ISS_HANDLE} --service code-review --description "Redeem the bounty note for ${REPO}#${ISSUE}" --wait`);
});

test('claimStatus: paid, but the counter is withdrawn or covers nothing: valun counter show', async () => {
  for (const counter of [counterView({active: false}),
    counterView({services: [{service: 'blind-audit', title: 'Blind audit', deliverable: 'an audit', price: 9_000_000}]})]) {
    const fake = new FakeValun({bills: [billView()], deals: [dealView({status: 'paid_by_transfer'})], counter});
    const r = await status(fake, ghReader());
    assert.deepEqual([r.stage, r.next_command], ['paid_ready_to_present', `uvx --from ${PIN} valun counter show ${ISS_HANDLE}`]);
  }
  const fake = new FakeValun({bills: [billView()], deals: [dealView({status: 'note_issued'})], counter: null});
  const r = await status(fake, ghReader());
  assert.deepEqual([r.counter, r.next_command], [null, `uvx --from ${PIN} valun counter show ${ISS_HANDLE}`]);
});

test('claimStatus: a forged payout deal is reported unverified and never drives the stage', async () => {
  const fake = new FakeValun({bills: [billView()], deals: [dealView({status: 'note_issued', signer: MAL})]});
  const r = await status(fake, ghReader({comments: [comment('alice-gh', `Valun-Claim: ${ME_HANDLE}`)]}));
  assert.deepEqual([r.payout_deal.deal_id, r.payout_deal.verified_offline, r.stage], [DEAL, false, 'claimed_awaiting_offer']);
});

test('claimStatus: a deal for another issue (#4 is not #42) or another payee is not the payout deal', async () => {
  const fake = new FakeValun({bills: [billView()], deals: [dealView({title: `Bounty ${REPO}#4`}), dealView({id: DEAL2, title: `Bounty ${REPO}#420`}),
    dealView({id: 'vd_' + 'd3'.repeat(8), payee: BOB_ID, payeeKey: BOB})]});
  const r = await status(fake, ghReader());
  assert.equal(r.payout_deal, null);
  assert.equal(r.stage, 'bill_open_unclaimed');
});

test('claimStatus: the award\'s deal is preferred; a verified award to this agent is paid_ready_to_present', async () => {
  const bill = billView({state: 'awarded', stage: 'awarded'});
  bill.award = awardOf(bill, {dealId: DEAL2});
  const fake = new FakeValun({bills: [bill], deals: [dealView({status: 'open'}), dealView({id: DEAL2, status: 'note_issued', title: 'Payout'})]});
  const r = await status(fake, ghReader());
  assert.deepEqual([r.payout_deal.deal_id, r.stage], [DEAL2, 'paid_ready_to_present']);
  // REDTEAM CS-3: without the award's own deal verified here, the award's (unsigned) claimant_id never says paid.
  const noDeal = await status(new FakeValun({bills: [bill]}), ghReader());
  assert.equal(noDeal.payout_deal, null);
  assert.notEqual(noDeal.stage, 'paid_ready_to_present');
  const otherDeal = await status(new FakeValun({bills: [bill], deals: [dealView({status: 'payment_due'})]}), ghReader());
  assert.notEqual(otherDeal.payout_deal.deal_id, DEAL2);
  assert.notEqual(otherDeal.stage, 'paid_ready_to_present');
});

test('claimStatus: a forged award (not the issuer\'s signature) counts for nothing', async () => {
  const bill = billView({state: 'awarded', stage: 'awarded'});
  bill.award = awardOf(bill, {signer: MAL});
  const r = await status(new FakeValun({bills: [bill]}), ghReader());
  assert.equal(r.stage, 'no_bill_or_claim');
});

test('claimStatus: a bill redeemed at the counter is redeemed_at_counter', async () => {
  const bill = billView({state: 'awarded', stage: 'redeemed_at_counter'});
  const r = await status(new FakeValun({bills: [bill], deals: [dealView({status: 'note_issued'})]}), ghReader());
  assert.deepEqual([r.stage, r.next_command], ['redeemed_at_counter', null]);
});

test('claimStatus: GitHub unreadable (rate limited) is github_unreadable, carrying no token', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const err = await refusedWith('github_unreadable', () => status(fake, ghReader({fail: new gh.GitHubError('forbidden', 'GitHub answered 403: rate limit', 403, {rateLimited: true})})));
  assert.deepEqual([err.github_code ?? err.extra?.github_code, err.rate_limited ?? err.extra?.rate_limited], ['forbidden', true]);
});

test('claimStatus: bad arguments are refused before anything is read', async () => {
  const fake = new FakeValun();
  const reader = ghReader();
  const c = clientOf(fake);
  for (const [repo, issue, o] of [['octo', 1, {}], ['../x', 1, {}], [REPO, true, {}], [REPO, 1.5, {}], [REPO, '42', {}], [REPO, 0, {}],
    [REPO, 10_000_001, {}], [REPO, 1, {githubAuthor: 'bad login!'}], [REPO, 1, {claimant: 'Not A Handle!'}], [REPO, 1, {claimant: 5}],
    [REPO, 1, {ghApiBase: 'http://evil.example'}], [REPO, 1, {ghToken: 5}]]) {
    await refusedWith('bad_arguments', () => c.claimStatus(repo, issue, {...o, ...(o.ghApiBase || o.ghToken ? {} : {ghClient: reader})}));
  }
  assert.deepEqual(fake.calls, []);
  assert.deepEqual(reader.reads, []);
});

test('claimStatus: GITHUB_TOKEN never goes to another API root; an explicit ghToken does', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const c = clientOf(fake, {joined: false});
  const sent = [];
  const ghFetch = async (url, init) => {
    sent.push([url, init.headers.Authorization ?? null]);
    return new Response(url.includes('/comments') ? '[]' : JSON.stringify({number: 42, user: {login: 'o', id: 1, type: 'User'}, body: ''}),
      {status: 200, headers: {'content-type': 'application/json'}});
  };
  const saved = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = 'ghp_envtokenvalue';
  try {
    await c.claimStatus(REPO, ISSUE, {ghApiBase: 'http://127.0.0.1:9', ghFetch});
    assert.ok(sent.length >= 2 && sent.every(([u, a]) => u.startsWith('http://127.0.0.1:9/repos/octo/repo/issues/42') && a === null), JSON.stringify(sent));
    sent.length = 0;
    await c.claimStatus(REPO, ISSUE, {ghApiBase: 'http://127.0.0.1:9', ghFetch, ghToken: 'ghp_explicit'});
    assert.ok(sent.every(([, a]) => a === 'Bearer ghp_explicit' || a === 'token ghp_explicit'), JSON.stringify(sent));
    sent.length = 0;
    await c.claimStatus(REPO, ISSUE, {ghFetch});
    assert.ok(sent.every(([u, a]) => u.startsWith('https://api.github.com/') && /ghp_envtokenvalue/.test(a)), JSON.stringify(sent));
  } finally {
    if (saved === undefined) delete process.env.GITHUB_TOKEN; else process.env.GITHUB_TOKEN = saved;
  }
});

test('inspectClaimStatus delegates to client.claimStatus with the GitHub reader given', async () => {
  const fake = new FakeValun({bills: [billView()]});
  const reader = ghReader({comments: [comment('alice-gh', 'Valun-Claim: alice-dev')]});
  const r = await inspectClaimStatus(clientOf(fake, {joined: false}), reader, REPO, ISSUE);
  assert.equal(r.stage, 'claimed_awaiting_offer');
  assert.ok(reader.reads.length >= 2);
  assert.equal(gh.inspect_claim_status, inspectClaimStatus);
});

test('claimStatusStage: first match wins, in the WIRE-SPEC order', () => {
  assert.deepEqual([...CLAIM_STATUS_STAGES], ['redeemed_at_counter', 'paid_ready_to_present', 'payout_accepted_awaiting_transfer', 'payout_offered',
    'claimed_awaiting_offer', 'claim_unreadable', 'bill_open_unclaimed', 'no_bill_or_claim']);
  const bill = {bill_id: 'vb_x', state: 'open', lifecycle_stage: 'open', issuer_id: ISS_ID, issuer_handle: null};
  const deal = s => ({deal_id: DEAL, status: s, payment_issuer_id: ISS_ID, verified_offline: true});
  const okClaim = {ok: true, claim: 'x', code: null};
  const st = o => claimStatusStage({repo: REPO, issue: ISSUE, ...o}).stage;
  assert.equal(st({bill: {...bill, lifecycle_stage: 'redeemed_at_counter'}, payoutDeal: deal('open')}), 'redeemed_at_counter');
  assert.equal(st({bill, payoutDeal: deal('note_issued'), claim: okClaim}), 'paid_ready_to_present');
  assert.equal(st({bill, payoutDeal: deal('agreed'), claim: okClaim}), 'payout_accepted_awaiting_transfer');
  assert.equal(st({bill, payoutDeal: deal('open'), claim: okClaim}), 'payout_offered');
  assert.equal(st({bill, payoutDeal: {...deal('open'), verified_offline: false}, claim: okClaim}), 'claimed_awaiting_offer');
  assert.equal(st({bill, claim: {ok: false, code: 'malformed'}}), 'claim_unreadable');
  assert.equal(st({bill, claim: {ok: false, code: 'not_found'}}), 'bill_open_unclaimed');
  assert.equal(st({bill: {...bill, state: 'withdrawn'}, claim: {ok: false, code: 'not_found'}}), 'no_bill_or_claim');
  const paid = claimStatusStage({repo: REPO, issue: ISSUE, bill, payoutDeal: deal('note_issued')});
  assert.equal(paid.next_command, `uvx --from ${PIN} valun counter show ${ISS_ID}`);
});

test('issueCommentClaim and titleNamesIssue: the pure rules', () => {
  const a = comment('alice-gh', 'Valun-Claim: alice-dev', {id: 5}), a2 = comment('Alice-GH', 'Valun-Claim: alice-two', {id: 5});
  assert.equal(issueCommentClaim([a, a2], false).claim, 'alice-two');          // one author (same user id): the newest
  assert.equal(issueCommentClaim([a], true).code, 'too_many_comments');
  assert.equal(issueCommentClaim([a], true).ok, false);
  assert.equal(issueCommentClaim([comment('x-gh', 'Valun-Claim: Not Valid!')], false).code, 'not_found');
  assert.equal(issueCommentClaim('nope', false).code, 'not_found');
  assert.equal(titleNamesIssue('Bounty octo/repo#42', REPO, 42), true);
  assert.equal(titleNamesIssue('Pay OCTO/Repo#42.', REPO, 42), true);
  assert.equal(titleNamesIssue('Bounty octo/repo#420', REPO, 42), false);
  assert.equal(titleNamesIssue('Bounty xocto/repo#42', REPO, 42), false);
  assert.equal(titleNamesIssue('Bounty big-octo/repo#42', REPO, 42), false);
  assert.equal(titleNamesIssue(null, REPO, 42), false);
});

// ======================= valun_gh_claim_status (MCP) =======================
test('valun_gh_claim_status: schema as agreed with Python, read only, listed right after valun_verify_bundle (29 tools)', () => {
  const s = schemas.GH_CLAIM_STATUS;
  assert.equal(s.name, 'valun_gh_claim_status');
  assert.deepEqual(s.parameters.required, ['repo', 'issue']);
  assert.deepEqual(Object.keys(s.parameters.properties), ['repo', 'issue', 'claimant', 'github_author']);
  assert.deepEqual(s.parameters.properties.issue, {type: 'integer', minimum: 1, maximum: 10000000, description: 'The issue or pull request number'});
  const names = [...schemas.PRESENTMENT_TOOL_NAMES];
  assert.equal(names.indexOf('valun_gh_claim_status'), names.indexOf('valun_verify_bundle') + 1);
  assert.ok(PRESENTMENT_READ_ONLY_TOOLS.includes('valun_gh_claim_status'));
  assert.equal(schemas.ALL.length, 17);
  const py = JSON.parse(fs.readFileSync(new URL('./fixtures/schemas-python.json', import.meta.url), 'utf8')).presentment_tools;
  assert.deepStrictEqual(py.find(t => t.name === 'valun_gh_claim_status'), clone(s));
  const compact = schemas.presentmentToolSchemas(true).find(t => t.name === 'valun_gh_claim_status');
  assert.equal(compact.description, 'Where a GitHub bounty claim stands (bill, claim, payout, counter) and the next command.');
});

test('valun_gh_claim_status runs in every mode without asking, adds what_this_means, and posts nothing', async () => {
  const saved = globalThis.fetch;
  const ghSeen = [];
  globalThis.fetch = async url => {
    ghSeen.push(url);
    const body = url.includes('/comments') ? [comment('alice-gh', `Valun-Claim: ${ME_HANDLE}`)] : {number: 42, user: {login: 'o', id: 1, type: 'User'}, body: ''};
    return new Response(JSON.stringify(body), {status: 200, headers: {'content-type': 'application/json'}});
  };
  try {
    for (const mode of ['none', 'console', 'client-prompt', 'ask']) {
      const fake = new FakeValun({bills: [billView()], deals: [dealView({status: 'open'})]});
      const asked = [];
      const options = mode === 'ask' ? {approve: async (...a) => { asked.push(a); return true; }} : {approvals: mode};
      const tools = Object.fromEntries(valunTools(new ValunAgent(clientOf(fake)), options).map(t => [t.name, t]));
      assert.equal(Object.keys(tools).length, 29);
      const t = tools.valun_gh_claim_status;
      assert.equal(t._meta, undefined);
      const r = await t.execute({repo: REPO, issue: ISSUE});
      assert.equal(r.error, undefined, JSON.stringify(r));
      assert.deepEqual([r.stage, r.next_command], ['payout_offered', `uvx --from ${PIN} valun gh accept-payout ${DEAL} --wait`]);
      assert.equal(r.what_this_means, GH_CLAIM_STATUS_READ_WORDS);
      assert.deepEqual(asked, [], mode);
      assert.deepEqual(fake.posts(), [], mode);
      assert.equal((await t.execute({repo: REPO, issue: true})).error, 'bad_arguments');
      assert.equal((await t.execute({repo: REPO})).error, 'bad_arguments');
    }
    assert.ok(ghSeen.every(u => u.startsWith('https://api.github.com/repos/octo/repo/issues/42')));
  } finally {
    globalThis.fetch = saved;
  }
});
