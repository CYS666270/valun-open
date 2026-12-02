// Wave 34 (WIRE-SPEC-W34 4.1, valun 0.8.22): the eight tools over Standing Redemption Counters, presentments, protests
// and bounty bills, listed by valunTools() after the credit tools while schemas.ALL stays the 17 credit tools. The
// JavaScript side of python/tests/test_mcp_wave34.py.
//
// The reads (valun_counter_show, valun_presentments_list, valun_bill_list, valun_bill_show) verify every signed body on
// this machine and return verified_offline beside the server's view. The four that sign (valun_counter_publish,
// valun_counter_withdraw, valun_present_note, valun_protest_presentment) follow the Python adapters' approval modes: none
// signs; ask asks the approve hook with exactly what is signed (and no hook refuses); client-prompt leaves it to the app's
// own confirmation (_meta requiresUserInteraction on their definitions); console refuses with console_cannot_hold and the
// exact CLI command. Every Valun server request goes to an in-memory fake (FakeValun) that checks each signature.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  Client, MemoryStore, ValunAgent, basis, bytesToHex, utf8, presentment, schemas, valunTools,
  CONSOLE_REFUSED_TOOLS, PRESENTMENT_READ_ONLY_TOOLS, PRESENTMENT_SIGNING_TOOLS, PRESENTMENT_TOOLS, SIGNING_TOOLS, TOOL_NAMES,
  APPROVAL_TEXT, CLIENT_PROMPTED_TOOLS, LIMIT_TOOLS, presentmentConsoleRefusal,
} from '../src/index.js';
import {jsonResponse} from './helpers.js';

const fixture = name => JSON.parse(fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8'));
const BASE = 'https://valun.invalid';
const TESTNET = 'valun-testnet-1';
const NFT = 'ed'.repeat(32);
const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = ms => new Date(ms).toISOString();

function keyOf(byte) {
  const secret = Buffer.alloc(32, byte);
  return {secret, secretHex: bytesToHex(secret), pk: bytesToHex(basis.publicKey(secret))};
}
const ME = keyOf(41), ISS = keyOf(42);
const ME_ID = 'vp_0123456789ab', ISS_ID = 'vp_111111111111';
const ME_HANDLE = 'me-agent', ISS_HANDLE = 'reviewer-a';
const ORIGIN = 'vd_' + '12'.repeat(8);
const SIGNING = ['valun_counter_publish', 'valun_counter_withdraw', 'valun_present_note', 'valun_protest_presentment'];
const READS = ['valun_counter_show', 'valun_counter_list', 'valun_counter_status', 'valun_presentments_list', 'valun_bill_list',
  'valun_bill_show', 'valun_verify_bundle', 'valun_gh_claim_status'];   // valun_counter_list: Wave 35; valun_counter_status: Wave 36; valun_verify_bundle: Wave 37; valun_gh_claim_status: Wave 38
const SERVICES = [{service: 'repro-check', title: 'Repro check', deliverable: 'a pass/fail report', price: 5_000_000},
  {service: 'code-review', title: 'Code review', deliverable: 'a review report', price: 2_750_000}];
const MODES = ['none', 'console', 'ask', 'client-prompt'];
const signText = (k, text) => bytesToHex(basis.sign(utf8(text), k.secret, k.pk));
const signedBy = (pk, text, sig) => basis.verifyHex(sig, utf8(text), pk) === true;
const clone = v => JSON.parse(JSON.stringify(v));

/**
 * The Valun server's Wave 33 routes, in memory (the Python test's FakeValun). Every signed POST is verified with the
 * profile's key; reads answer the views the real server gives (signed fields beside their signature).
 */
class FakeValun {
  constructor() {
    this.calls = [];
    this.myCounter = null;                          // [view of the counter, active]
    const iss = presentment.buildCounter({issuerId: ISS_ID, issuerPubkey: ISS.pk, services: [{...SERVICES[1]}],
      responseSlaHours: 24, maxConcurrentPresentments: 5, ttlDays: 30, network: TESTNET, now: NOW});
    this.issCounter = FakeValun.counterView(iss, ISS);
    this.presentments = {};
    this.late = this.presentment('open', iso(NOW - 2 * HOUR));       // mine, its SLA over: protestable
    this.presentments[this.late.presentment_id] = this.late;
    const bill = presentment.buildBill({issuerId: ISS_ID, issuerPubkey: ISS.pk, repo: 'octo/repo', issueNumber: 42, amount: 3_000_000,
      title: 'Fix the parser', deliverable: 'a merged pull request', redeemableSummary: 'a code review at par', ttlDays: 30,
      network: TESTNET, now: NOW});
    const bh = presentment.bodyHash(bill);
    this.bill = {...bill, bill_hash: bh, signature: signText(ISS, presentment.billPostStatement(bh)), lifecycle_stage: 'Open', state: 'open'};
    this.fetch = (url, init) => this.#fetch(url, init);
  }

  static counterView(body, key) {
    const h = presentment.bodyHash(body);
    return {...body, counter_hash: h, signature: signText(key, presentment.counterPublishStatement(h)), state: 'active'};
  }

  presentment(state, slaDueAt, n = 0) {
    const [counter] = presentment.counterBodyOf(this.issCounter);
    const body = presentment.buildPresentment({counter, holderId: ME_ID, holderPubkey: ME.pk, service: 'code-review',
      dealId: 'vd_' + 'ee'.repeat(8), dealTermsHash: 'ab'.repeat(32), now: NOW - (n + 1) * HOUR});
    const h = presentment.bodyHash(body);
    return {...body, presentment_hash: h, signature: signText(ME, presentment.presentmentOpenStatement(h)), issuer_handle: ISS_HANDLE,
      holder_handle: ME_HANDLE, state, sla_due_at: slaDueAt, protest: null};
  }

  posts() {
    return this.calls.filter(c => c.method === 'POST');
  }

  posted(path) {
    return this.posts().filter(c => c.path === path).map(c => c.body);
  }

  async #fetch(url, init = {}) {
    const u = new URL(url);
    const m = init.method ?? 'GET';
    const p = u.pathname, q = u.searchParams;
    const body = init.body ? JSON.parse(init.body) : undefined;
    this.calls.push({method: m, path: p, url: p + u.search, body});
    const ok = (v, status = 200) => jsonResponse(status, v);
    const refuse = (status, error, message) => jsonResponse(status, {error, message});
    if (m === 'GET' && p === '/pilot/v1/info') return ok({network: TESTNET, protocol: 'valun-deal/1', unit: 'nanoERG', tracker_nft_id: NFT, denomination: 'erg'});
    if (m === 'GET' && p === '/pilot/v1/participants') {
      return ok([{id: ISS_ID, handle: ISS_HANDLE, pubkey: ISS.pk, status: 'active'}, {id: ME_ID, handle: ME_HANDLE, pubkey: ME.pk, status: 'active'}]);
    }
    if (m === 'GET' && p === `/pilot/v1/participants/${ISS_ID}`) return ok({id: ISS_ID, handle: ISS_HANDLE, pubkey: ISS.pk, status: 'active'});
    if (m === 'GET' && p === `/pilot/v1/participants/${ME_ID}`) return ok({id: ME_ID, handle: ME_HANDLE, pubkey: ME.pk, status: 'active'});
    if (m === 'GET' && [`/pilot/v1/participants/${ISS_ID}/counter`, `/pilot/v1/participants/${ISS_HANDLE}/counter`].includes(p)) {
      return ok({network: TESTNET, participant_id: ISS_ID, handle: ISS_HANDLE, active: true, counter: this.issCounter,
        stats: {open_presentments: 1, capacity_available: 4, max_concurrent_presentments: 5, honored_presentments: 3, dishonored_presentments: 0}});
    }
    if (m === 'GET' && [`/pilot/v1/participants/${ME_ID}/counter`, `/pilot/v1/participants/${ME_HANDLE}/counter`].includes(p)) {
      const [view, active] = this.myCounter ?? [null, false];
      return ok({network: TESTNET, participant_id: ME_ID, handle: ME_HANDLE, active, counter: view,
        stats: {open_presentments: 0, capacity_available: 5, max_concurrent_presentments: 5, honored_presentments: 0, dishonored_presentments: 0}});
    }
    if (m === 'POST' && p === '/pilot/v1/me/counter') {
      const c = body.counter;
      assert.equal(presentment.verifyCounter(c, body.signature, TESTNET).ok, true, 'a counter signed with the profile key');
      assert.deepEqual(c.issuer, {id: ME_ID, pubkey: ME.pk});
      this.myCounter = [{...c, counter_hash: presentment.bodyHash(c), signature: body.signature, state: 'active'}, true];
      return ok({counter: this.myCounter[0], active: true}, 201);
    }
    if (m === 'POST' && p === '/pilot/v1/me/counter/withdraw') {
      assert.ok(signedBy(ME.pk, presentment.counterWithdrawStatement(body.counter_id), body.signature), 'a withdrawal signed with the profile key');
      const [view] = this.myCounter;
      assert.equal(view.counter_id, body.counter_id);
      this.myCounter = [{...view, state: 'withdrawn'}, false];
      return ok({counter_id: body.counter_id, state: 'withdrawn'});
    }
    if (m === 'GET' && p === '/pilot/v1/me/presentable-origins') {
      return ok({network: TESTNET, unit: 'nanoERG', origins: [{origin_id: ORIGIN, kind: 'deal',
        issuer: {id: ISS_ID, handle: ISS_HANDLE, pubkey: ISS.pk}, held: 9_000_000, available: 9_000_000, bound: false}]});
    }
    if (m === 'POST' && p === '/pilot/v1/presentments') {
      const pr = body.presentment, sig = body.signature;
      const [counter] = presentment.counterBodyOf(this.issCounter);
      assert.equal(presentment.verifyPresentment(pr, sig, TESTNET, counter).ok, true, 'a presentment the holder signed');
      const terms = body.deal.terms;
      assert.deepEqual([terms.settlement_mode, terms.supersedes_deal_id], ['bilateral_discharge', ORIGIN]);
      const view = {...pr, presentment_hash: presentment.bodyHash(pr), signature: sig, issuer_handle: ISS_HANDLE, state: 'open',
        sla_due_at: iso(NOW + 24 * HOUR), protest: null};
      this.presentments[pr.presentment_id] = view;
      return ok(view, 201);
    }
    if (m === 'GET' && p === '/pilot/v1/presentments') {
      const rows = Object.values(this.presentments).filter(v => (!q.has('state') || v.state === q.get('state'))
        && (!q.has('holder') || [v.holder.id, v.holder_handle].includes(q.get('holder'))));
      return ok({network: TESTNET, unit: 'nanoERG', total: rows.length, presentments: rows});
    }
    const protest = /^\/pilot\/v1\/presentments\/(vpr_[0-9a-f]{16})\/protest$/.exec(p);
    if (m === 'POST' && protest) {
      const pid = protest[1], v = this.presentments[pid];
      assert.ok(signedBy(ME.pk, presentment.presentmentProtestStatement(pid, body.protest_id), body.signature), 'a protest the holder signed');
      const cert = {protocol: presentment.PROTEST_PROTOCOL, network: v.network, protest_id: body.protest_id, presentment_id: pid,
        counter_id: v.counter_id, deal_id: v.deal_id, issuer: v.issuer, holder: v.holder, amount: v.amount, unit: v.unit,
        sla_due_at: v.sla_due_at, protested_at: iso(NOW), holder_signature: body.signature};
      this.presentments[pid] = {...v, state: 'protested', protest: cert};
      return ok(this.presentments[pid]);
    }
    if (m === 'GET' && p.startsWith('/pilot/v1/presentments/')) {
      const pid = p.split('/').pop();
      return Object.hasOwn(this.presentments, pid) ? ok(this.presentments[pid]) : refuse(404, 'not_found', `unknown presentment ${pid}`);
    }
    if (m === 'GET' && p === '/pilot/v1/counters') {                          // Wave 35 (valun_counter_list)
      return ok({counters: [{participant_id: ISS_ID, handle: ISS_HANDLE, who_runs: 'other', active: true, counter: this.issCounter,
        stats: {open_presentments: 1, max_concurrent_presentments: 5, honored_presentments: 3, dishonored_presentments: 0},
        url: `${BASE}/counter/${ISS_HANDLE}`, badge_url: `${BASE}/badge/counter/${ISS_HANDLE}.svg`}],
      total: 1, excluded_operator_or_team: 0, include_operator: q.get('include_operator') === '1', exclude_operator_default: true});
    }
    if (m === 'GET' && p === '/pilot/v1/bills') return ok({network: TESTNET, total: 1, excluded_operator_or_team: 0, bills: [this.bill]});
    if (m === 'GET' && p === `/pilot/v1/bills/${this.bill.bill_id}`) return ok(this.bill);
    if (m === 'GET' && p.startsWith('/pilot/v1/bills/')) return refuse(404, 'not_found', 'unknown bill');
    throw new Error(`unexpected ${m} ${p}${u.search}`);
  }
}

/** A world: the fake server and an agent over a profile of it (joined unless joined is false). */
function world({joined = true, server = null} = {}) {
  const fake = server ?? new FakeValun();
  const state = {server: BASE, network: TESTNET};
  if (joined) Object.assign(state, {participant_id: ME_ID, pubkey: ME.pk, handle: ME_HANDLE});
  const store = new MemoryStore(joined ? {state, secret: ME.secretHex, token: 'vpa_TEST-ONLY'} : {state});
  const agent = new ValunAgent(new Client({server: BASE, store, fetch: fake.fetch, now: () => NOW}),
    {setupHint: 'run `valun --profile p join` in a terminal'});
  return {fake, agent};
}

/** Publish this profile's counter in none mode, on `fake` (for the withdraw tests); its counter id. */
async function publishMine(fake) {
  const r = await world({server: fake}).agent.call('valun_counter_publish', {services: SERVICES});
  assert.equal(r.published, true);
  return r.counter.counter_id;
}

function argsFor(name, fake) {
  return {valun_counter_publish: {services: clone(SERVICES), response_sla_hours: 12},
    valun_counter_withdraw: {},
    valun_present_note: {issuer: ISS_HANDLE, service: 'code-review', description: 'Review patch #42'},
    valun_protest_presentment: {presentment_id: fake.late.presentment_id}}[name];
}

async function prepareWorld(name, fake) {
  if (name === 'valun_counter_withdraw') await publishMine(fake);
}

function postedFor(name, fake) {
  const path = {valun_counter_publish: '/pilot/v1/me/counter', valun_counter_withdraw: '/pilot/v1/me/counter/withdraw',
    valun_present_note: '/pilot/v1/presentments',
    valun_protest_presentment: `/pilot/v1/presentments/${fake.late.presentment_id}/protest`}[name];
  return fake.posted(path);
}

/** valunTools() of the agent in one of the four modes; ask mode with a hook answering from `answers` (true by default). */
function toolsIn(agent, mode, {answers = [], asked = [], command = 'valun --profile p', compact = false} = {}) {
  const options = {command, compact};
  if (mode === 'ask') {
    options.approve = async (text, name, args) => {
      asked.push({text, name, args});
      return answers.length ? answers.shift() : true;
    };
  } else if (mode === 'no-hook') {
    // neither a hook nor a mode: commitments fail closed (approval_unavailable)
  } else {
    options.approvals = mode;
  }
  return Object.fromEntries(valunTools(agent, options).map(t => [t.name, t]));
}

// ---------- the listing ----------
test('schemas.ALL stays 17; the 12 follow the credit tools, exactly the Python schemas (full and compact)', () => {
  assert.equal(schemas.ALL.length, 17);
  assert.equal(TOOL_NAMES.length, 17);
  assert.deepEqual([...schemas.PRESENTMENT_TOOL_NAMES], [...READS, ...SIGNING]);
  assert.deepEqual([...PRESENTMENT_TOOLS], [...READS, ...SIGNING]);
  assert.deepEqual([...PRESENTMENT_READ_ONLY_TOOLS], READS);
  assert.deepEqual([...PRESENTMENT_SIGNING_TOOLS], SIGNING);
  assert.deepEqual([...CONSOLE_REFUSED_TOOLS], SIGNING);
  assert.equal(PRESENTMENT_TOOLS.filter(n => TOOL_NAMES.includes(n) || SIGNING_TOOLS.includes(n)).length, 0);
  // the Python reference, as js/test/fixtures/generate_python_fixtures.py recorded it
  assert.deepEqual(clone(schemas.PRESENTMENT_TOOLS), fixture('schemas-python.json').presentment_tools);
  assert.deepEqual(clone(schemas.presentmentToolSchemas(true)), fixture('compact-schemas-python.json').presentment_tools);
  assert.equal(schemas.presentmentToolSchemas(false), schemas.PRESENTMENT_TOOLS);
  for (const t of schemas.presentmentToolSchemas(true)) assert.doesNotMatch(JSON.stringify(t.parameters), /"description":"/);
  for (const compact of [false, true]) {
    for (const network of [TESTNET, schemas.PILOT, null]) {
      const names = schemas.allToolSchemas(network, compact).map(t => t.name);
      assert.deepEqual(names, [...schemas.forNetwork(network, compact).map(t => t.name), ...READS, ...SIGNING]);
      assert.equal(names.length, 29);                  // 17 + 12 (valun_counter_list: Wave 35; valun_counter_status: Wave 36; valun_verify_bundle: Wave 37; valun_gh_claim_status: Wave 38)
    }
  }
});

test('valunTools() lists 29 tools in every mode; client-prompt alone marks what signs with requiresUserInteraction', () => {
  for (const mode of [...MODES, 'no-hook']) {
    for (const compact of [false, true]) {
      const {agent} = world();
      const list = Object.values(toolsIn(agent, mode, {compact}));
      assert.deepEqual(list.map(t => t.name), schemas.allToolSchemas(TESTNET, compact).map(t => t.name), mode);
      for (const t of list) {
        const def = schemas.allToolSchemas(TESTNET, compact).find(d => d.name === t.name);
        assert.equal(t.description, def.description);
        assert.deepEqual(t.parameters, clone(def.parameters));
        const prompted = mode === 'client-prompt' && CLIENT_PROMPTED_TOOLS.includes(t.name);
        assert.deepEqual(Object.keys(t), prompted ? ['name', 'description', 'parameters', '_meta', 'execute']
          : ['name', 'description', 'parameters', 'execute'], `${mode} ${t.name}`);
        if (prompted) assert.deepEqual(t._meta, {'anthropic/requiresUserInteraction': true});
      }
      if (mode === 'client-prompt') {
        for (const name of SIGNING) assert.ok(CLIENT_PROMPTED_TOOLS.includes(name), name);
        for (const name of READS) assert.ok(!CLIENT_PROMPTED_TOOLS.includes(name), name);
        assert.deepEqual([...CLIENT_PROMPTED_TOOLS], [...SIGNING_TOOLS, ...LIMIT_TOOLS, ...SIGNING]);
      }
    }
  }
  const {agent} = world();
  assert.throws(() => valunTools(agent, {approvals: 'console', approve: async () => true}), /contradict/);
  assert.throws(() => valunTools(agent, {approvals: 'client-prompt', approve: async () => true}), /contradict/);
  assert.throws(() => valunTools(agent, {approvals: 'later'}), /approvals must be/);
  for (const mode of ['none', 'console', 'client-prompt']) {
    const a = world().agent;
    valunTools(a, {approvals: mode});
    assert.equal(a.approvals, APPROVAL_TEXT[mode], `${mode}: valun_status tells the model where approvals happen`);
  }
});

test('classification: the reads never commit, the four that sign always do', async () => {
  const {agent} = world();
  for (const name of READS) assert.equal(await agent.isCommitment(name, {}), false, name);
  for (const name of SIGNING) assert.equal(await agent.isCommitment(name, {}), true, name);
});

// ---------- the reads ----------
test('valun_counter_show verifies offline and checks the directory key; a changed signed field fails', async () => {
  const {fake, agent} = world();
  let r = await agent.call('valun_counter_show', {who: ISS_HANDLE});
  assert.equal(r.verified_offline.ok, true, JSON.stringify(r.verified_offline));
  assert.equal(r.verified_offline.counter_hash, fake.issCounter.counter_hash);
  assert.equal(r.issuer_key_registered, true);
  assert.deepEqual(r.prices, [{service: 'code-review', price: 2_750_000, price_credits: '2.75 Credits'}]);
  assert.equal(r.stats.honored_presentments, 3);
  assert.match(r.what_this_means, /signed promise/);
  fake.issCounter = {...fake.issCounter, response_sla_hours: 1};            // the server changed a signed field
  r = await agent.call('valun_counter_show', {who: ISS_ID});
  assert.deepEqual([r.verified_offline.ok, r.verified_offline.code], [false, 'bad_signature']);
  assert.equal(r.issuer_key_registered, null);
});

test('valun_counter_show defaults to mine; before a join it needs who', async () => {
  const {fake, agent} = world();
  let r = await agent.call('valun_counter_show', {});
  assert.equal(r.verified_offline, null);                                   // none published yet
  assert.equal(r.active, false);
  await publishMine(fake);
  r = await agent.call('valun_counter_show', {});
  assert.equal(r.verified_offline.ok, true);
  assert.equal(r.active, true);
  const unjoined = world({joined: false, server: fake}).agent;
  assert.equal((await unjoined.callSafe('valun_counter_show', {})).error, 'not_connected');
  assert.equal((await unjoined.call('valun_counter_show', {who: ISS_HANDLE})).verified_offline.ok, true);
});

test('valun_presentments_list verifies each presentment and each protest', async () => {
  const {fake, agent} = world();
  let r = await agent.call('valun_presentments_list', {holder: ME_HANDLE});
  assert.equal(r.count, 1);
  let row = r.presentments[0];
  assert.equal(row.verified_offline.ok, true, JSON.stringify(row.verified_offline));
  assert.equal(row.amount_credits, '2.75 Credits');
  assert.equal(Object.hasOwn(row, 'protest_verified_offline'), false);
  await agent.call('valun_protest_presentment', {presentment_id: fake.late.presentment_id});
  row = (await agent.call('valun_presentments_list', {state: 'protested'})).presentments[0];
  assert.equal(row.protest_verified_offline.ok, true, JSON.stringify(row.protest_verified_offline));
  const pid = row.presentment_id;
  fake.presentments[pid] = {...fake.presentments[pid], amount: 1};       // tampered: no longer what was signed
  row = (await agent.call('valun_presentments_list', {})).presentments[0];
  assert.equal(row.verified_offline.ok, false);
  assert.equal(row.protest_verified_offline.ok, false);
});

test('valun_bill_list and valun_bill_show verify offline', async () => {
  const {fake, agent} = world();
  let r = await agent.call('valun_bill_list', {repo: 'octo/repo'});
  assert.equal(r.count, 1);
  assert.equal(r.bills[0].verified_offline.ok, true);
  assert.equal(r.bills[0].amount_credits, '3 Credits');
  assert.match(fake.calls.find(c => c.path === '/pilot/v1/bills').url, /include_operator=0/);
  await agent.call('valun_bill_list', {include_operator: true});
  assert.match(fake.calls.at(-1).url, /include_operator=1/);
  const bid = fake.bill.bill_id;
  r = await agent.call('valun_bill_show', {bill_id: bid});
  assert.equal(r.verified_offline.ok, true);
  assert.equal(r.verified_offline.bill_hash, fake.bill.bill_hash);
  assert.equal(r.issuer_key_registered, true);
  assert.equal(r.amount_credits, '3 Credits');
  fake.bill = {...fake.bill, amount: 9_000_000};
  r = await agent.call('valun_bill_show', {bill_id: bid});
  assert.deepEqual([r.verified_offline.ok, r.issuer_key_registered], [false, null]);
  assert.equal((await agent.callSafe('valun_bill_show', {bill_id: 'vb_' + '0'.repeat(16)})).error, 'not_found');
  assert.equal((await agent.callSafe('valun_bill_show', {bill_id: 'nope'})).error, 'bad_arguments');
});

test('the reads never ask and run in every mode; nothing is posted', async () => {
  for (const mode of [...MODES, 'no-hook']) {
    const {fake, agent} = world();
    const asked = [];
    const tools = toolsIn(agent, mode, {asked});
    for (const name of READS.filter(n => n !== 'valun_gh_claim_status')) {   // it reads GitHub too: wave38-gh-init-claim-status.test.js
      const r = await tools[name].execute(name === 'valun_bill_show' ? {bill_id: fake.bill.bill_id}
        : name === 'valun_verify_bundle' ? {bundle: '{"protocol": "x/1"}'} : {});
      assert.equal(r.error, undefined, `${mode} ${name}: ${JSON.stringify(r)}`);
      assert.match(JSON.stringify(r), name === 'valun_verify_bundle' ? /unknown_bundle_protocol/ : /verified_offline/);
    }
    assert.equal((await tools.valun_counter_show.execute(JSON.stringify({who: ISS_HANDLE}))).verified_offline.ok, true, mode);
    assert.deepEqual(asked, [], `${mode}: never asked`);
    assert.deepEqual(fake.posts(), [], mode);
  }
});

test('the reads\' arguments are checked before anything is read', async () => {
  const {fake, agent} = world();
  for (const [name, args, words] of [['valun_counter_show', {who: 5}, 'who must be a string'],
    ['valun_bill_show', {}, 'missing bill_id'],
    ['valun_bill_list', {include_operator: 'yes'}, 'include_operator must be true or false'],
    ['valun_presentments_list', [], 'not a JSON object']]) {
    const r = await agent.callSafe(name, args);
    assert.equal(r.error, 'bad_arguments', name);
    assert.ok(r.message.includes(words), `${name}: ${r.message}`);
    assert.ok(r.message.includes('nothing was read'), r.message);
  }
  assert.deepEqual(fake.calls, []);
});

// ---------- none ----------
test('none: each of the four signs through the agent', async () => {
  const {fake, agent} = world();
  const check = (name, r) => {
    assert.equal(r.error, undefined, JSON.stringify(r));
    assert.equal(postedFor(name, fake).length, 1, name);
    assert.ok(r.what_this_means, name);
  };
  let r = await agent.call('valun_counter_publish', {services: clone(SERVICES), response_sla_hours: 12, ttl_days: 7});
  check('valun_counter_publish', r);
  const sent = postedFor('valun_counter_publish', fake)[0].counter;
  assert.deepEqual([sent.response_sla_hours, sent.services.length], [12, 2]);
  r = await agent.call('valun_counter_withdraw', {});
  check('valun_counter_withdraw', r);
  assert.equal(postedFor('valun_counter_withdraw', fake)[0].counter_id, sent.counter_id);
  r = await agent.call('valun_present_note', argsFor('valun_present_note', fake));
  check('valun_present_note', r);
  assert.deepEqual([r.presented, r.amount, r.amount_credits], [true, 2_750_000, '2.75 Credits']);
  r = await agent.call('valun_protest_presentment', argsFor('valun_protest_presentment', fake));
  check('valun_protest_presentment', r);
  assert.equal(r.protested, true);
  assert.equal(r.protest_verified_offline.ok, true, JSON.stringify(r.protest_verified_offline));
});

test('none: valunTools signs each of the four without asking', async () => {
  for (const name of SIGNING) {
    const {fake, agent} = world();
    await prepareWorld(name, fake);
    const before = postedFor(name, fake).length;
    const r = await toolsIn(agent, 'none')[name].execute(argsFor(name, fake));
    assert.equal(r.error, undefined, `${name}: ${JSON.stringify(r)}`);
    assert.equal(postedFor(name, fake).length, before + 1, name);
  }
});

test('none: the arguments of the four are checked before anything is sent', async () => {
  const {fake, agent} = world();
  const present = argsFor('valun_present_note', fake);
  for (const [name, args, words] of [
    ['valun_counter_publish', {}, 'missing services'],
    ['valun_counter_publish', {services: []}, 'services must be a JSON array of 1 to 10 entries'],
    ['valun_counter_publish', {services: [{...SERVICES[0], price: '5'}]}, 'services[0].price must be a whole number'],
    ['valun_counter_publish', {services: [{...SERVICES[0], extra: 1}]}, "services[0]: unknown field 'extra'"],
    ['valun_counter_publish', {services: [{service: 'x'}]}, 'services[0]: missing title, deliverable, price'],
    ['valun_counter_publish', {services: SERVICES, response_sla_hours: 169}, 'response_sla_hours must be a whole number from 1 to 168'],
    ['valun_counter_publish', {services: [{...SERVICES[0], service: 'Bad Slug'}]}, 'service'],
    ['valun_counter_withdraw', {counter_id: 'nope'}, 'a counter id is vctr_'],
    ['valun_present_note', {issuer: ISS_HANDLE, service: 'code-review'}, 'missing description'],
    ['valun_present_note', {...present, nope: 1}, "unknown argument 'nope'"],
    ['valun_present_note', {...present, expected_amount: 0}, 'expected_amount must be a whole number from 1'],
    ['valun_protest_presentment', {}, 'missing presentment_id'],
    ['valun_protest_presentment', {presentment_id: 'vpr_x'}, 'a presentment id is vpr_']]) {
    const r = await agent.callSafe(name, args);
    assert.equal(r.error, 'bad_arguments', `${name} ${JSON.stringify(args)}: ${JSON.stringify(r)}`);
    assert.ok(r.message.includes(words), `${name}: ${r.message}`);
  }
  assert.deepEqual(fake.posts(), []);
});

test('none: valun_present_note and valun_counter_withdraw refusals sign nothing', async () => {
  const {fake, agent} = world();
  const present = argsFor('valun_present_note', fake);
  let r = await agent.callSafe('valun_present_note', {...present, expected_amount: 1_000_000});
  assert.equal(r.error, 'stale_counter');
  r = await agent.callSafe('valun_present_note', {...present, service: 'nope'});
  assert.equal(r.error, 'bad_arguments');
  assert.match(r.message, /lists no service/);
  r = await agent.callSafe('valun_counter_withdraw', {});
  assert.equal(r.error, 'no_active_counter');
  assert.deepEqual(fake.posts(), []);
});

// ---------- console ----------
const COMMANDS = {
  valun_counter_publish: '`valun --profile p counter publish --service "repro-check:5:Repro check:a pass/fail report" '
    + '--service "code-review:2.75:Code review:a review report" --sla-hours 12`',
  valun_counter_withdraw: '`valun --profile p counter withdraw`',
  valun_present_note: '`valun --profile p present reviewer-a --service code-review --description "Review patch #42"`',
};
const expectedCommand = (name, fake) => (name === 'valun_protest_presentment'
  ? `\`valun --profile p protest ${fake.late.presentment_id}\`` : COMMANDS[name]);

test('console: valunTools refuses each of the four with the exact command, before anything is read', async () => {
  const {fake, agent} = world();
  const tools = toolsIn(agent, 'console');
  for (const name of SIGNING) {
    for (const raw of [argsFor(name, fake), JSON.stringify(argsFor(name, fake))]) {
      const e = await tools[name].execute(raw);
      assert.equal(e.error, 'console_cannot_hold', name);
      assert.match(e.message, /console approvals/);
      assert.match(e.message, /Nothing was signed/);
      assert.ok(e.what_this_means.includes(expectedCommand(name, fake)), `${name}: ${e.what_this_means}`);
      assert.ok(e.what_this_means.includes('`valun --profile p config approvals none`'), e.what_this_means);
      assert.equal(e.command, expectedCommand(name, fake).slice(1, -1));
      assert.deepEqual(e.arguments ?? {}, argsFor(name, fake));
    }
  }
  assert.deepEqual(fake.calls, [], 'refused before anything is read');
  // what the owner console can hold still runs: a credit-tool read, and the Wave 34 reads
  assert.equal((await tools.valun_bill_list.execute({})).count, 1);
});

test('console: unwritable values become placeholders and the arguments are echoed', () => {
  const args = {services: [{service: 'x-y', title: 'A: b', deliverable: 'd', price: 1}]};
  let e = presentmentConsoleRefusal('valun_counter_publish', 'valun --profile p', args);
  assert.match(e.command, /--service SLUG:CREDITS:TITLE:DELIVERABLE/);
  assert.match(e.what_this_means, /CAPITALIZED/);
  assert.deepEqual(e.arguments, args);
  e = presentmentConsoleRefusal('valun_present_note', 'valun', {issuer: 'a', service: 's', description: 'say $(rm -rf /)'});
  assert.match(e.command, /--description DESCRIPTION/);
  assert.doesNotMatch(e.command, /rm -rf/);
  e = presentmentConsoleRefusal('valun_present_note', 'valun', {issuer: 'a', service: 's', description: 'bidi ‮ text'});
  assert.match(e.command, /--description DESCRIPTION/);
  e = presentmentConsoleRefusal('valun_present_note', 'valun',
    {issuer: ISS_HANDLE, service: 'code-review', description: 'Review patch #42', origin_deal_id: ORIGIN, title: 'T'});
  assert.ok(e.command.includes(`--origin-deal ${ORIGIN}`), e.command);
  assert.match(e.what_this_means, /the service's own title and deliverable/);
  e = presentmentConsoleRefusal('valun_counter_withdraw', 'valun', {counter_id: 'vctr_' + '1'.repeat(16)});
  assert.match(e.what_this_means, /withdraws the active counter/);
  e = presentmentConsoleRefusal('valun_protest_presentment', 'valun', {presentment_id: 'evil; rm'});
  assert.equal(e.command, 'valun protest PRESENTMENT_ID');
  e = presentmentConsoleRefusal('valun_counter_publish', 'valun', {services: [{...SERVICES[0], price: 900_000}],
    response_sla_hours: 6, max_concurrent_presentments: 2, ttl_days: 3});
  assert.equal(e.command, 'valun counter publish --service "repro-check:0.9:Repro check:a pass/fail report" --sla-hours 6 '
    + '--max-concurrent 2 --ttl-days 3');
  assert.equal(presentmentConsoleRefusal('valun_counter_withdraw').arguments, undefined);
});

// ---------- ask ----------
const TEXTS = fake => ({
  valun_counter_publish: ['sign and publish your Standing Redemption Counter', '"repro-check"', '5 Credits (5000000 nanoERG)',
    '2.75 Credits', 'within 12 h', ME.pk],
  valun_counter_withdraw: ['withdraw your Standing Redemption Counter vctr_', '"code-review" at 2.75 Credits'],
  valun_present_note: [`present notes of ${ISS_HANDLE} (${ISS_ID})`, fake.issCounter.counter_id, '2.75 Credits (2750000 nanoERG)',
    'bilateral-discharge', '"Review patch #42"', 'within 24 h'],
  valun_protest_presentment: [`protest presentment ${fake.late.presentment_id}`, `${ISS_HANDLE} (${ISS_ID})`, '2.75 Credits', 'dishonor'],
});

test('ask: declined, dismissed and refused answers sign nothing; an approval signs exactly what was shown', async () => {
  for (const name of SIGNING) {
    const {fake, agent} = world();
    await prepareWorld(name, fake);
    const before = postedFor(name, fake).length;
    const asked = [];
    const tools = toolsIn(agent, 'ask', {asked, answers: ['decline', {action: 'cancel'}, false, {action: 'accept', content: {approve: true}}]});
    assert.equal((await tools[name].execute(argsFor(name, fake))).error, 'owner_declined', name);
    assert.equal((await tools[name].execute(argsFor(name, fake))).error, 'approval_prompt_dismissed', name);
    assert.equal((await tools[name].execute(argsFor(name, fake))).error, 'owner_declined', name);
    assert.equal(postedFor(name, fake).length, before, `${name}: nothing signed yet`);
    const r = await tools[name].execute(argsFor(name, fake));
    assert.equal(r.error, undefined, `${name}: ${JSON.stringify(r)}`);
    assert.equal(postedFor(name, fake).length, before + 1, name);
    assert.equal(asked.length, 4, name);
    for (const words of TEXTS(fake)[name]) assert.ok(asked[0].text.includes(words), `${name}: ${words} in ${asked[0].text}`);
    assert.ok(asked.every(a => a.name === name));
    assert.ok(Object.isFrozen(asked[0].args), 'the hook gets a frozen copy of what is signed');
  }
});

test('ask: the hook sees the pinned arguments (the price shown, the counter shown); a changed price signs nothing', async () => {
  const {fake, agent} = world();
  const asked = [];
  const tools = toolsIn(agent, 'ask', {asked});
  await tools.valun_present_note.execute(argsFor('valun_present_note', fake));
  assert.deepEqual(asked[0].args, {...argsFor('valun_present_note', fake), expected_amount: 2_750_000});
  const [prepared, refusal] = await agent.prepareOrRefusal('valun_present_note', argsFor('valun_present_note', fake));
  assert.equal(refusal, null);
  assert.equal(prepared.args.expected_amount, 2_750_000);
  // the counter changed its price after the owner approved: nothing is signed
  const [body] = presentment.counterBodyOf(fake.issCounter);
  fake.issCounter = FakeValun.counterView({...body, services: [{...body.services[0], price: 1_000_000}]}, ISS);
  const posts = postedFor('valun_present_note', fake).length;
  assert.equal((await agent.callSafe('valun_present_note', prepared.args)).error, 'stale_counter');
  assert.equal(postedFor('valun_present_note', fake).length, posts);
  const cid = await publishMine(fake);
  await tools.valun_counter_withdraw.execute({});
  assert.deepEqual(asked.at(-1).args, {counter_id: cid});
});

test('ask: prepareOrRefusal pins and refuses as the Python core does', async () => {
  const {fake, agent} = world();
  let [, refusal] = await agent.prepareOrRefusal('valun_counter_withdraw', {});
  assert.equal(refusal.error, 'no_active_counter');
  const cid = await publishMine(fake);
  let [prepared] = await agent.prepareOrRefusal('valun_counter_withdraw', {});
  assert.deepEqual(prepared.args, {counter_id: cid});
  const soon = fake.presentment('open', iso(NOW + 3 * HOUR), 1);
  fake.presentments[soon.presentment_id] = soon;
  [, refusal] = await agent.prepareOrRefusal('valun_protest_presentment', {presentment_id: soon.presentment_id});
  assert.equal(refusal.error, 'too_early');
  const theirs = {...fake.late, holder: {id: ISS_ID, pubkey: ISS.pk}, presentment_id: 'vpr_' + '9'.repeat(16)};
  fake.presentments[theirs.presentment_id] = theirs;
  [, refusal] = await agent.prepareOrRefusal('valun_protest_presentment', {presentment_id: theirs.presentment_id});
  assert.equal(refusal.error, 'not_holder');
  [, refusal] = await agent.prepareOrRefusal('valun_counter_publish', {services: [{...SERVICES[0], title: ''}]});
  assert.equal(refusal.error, 'bad_arguments');
  [, refusal] = await agent.prepareOrRefusal('valun_present_note', {issuer: ISS_HANDLE, service: 'code-review'});
  assert.equal(refusal.error, 'bad_arguments');
  [prepared, refusal] = await agent.prepareOrRefusal('valun_bill_list', {});
  assert.deepEqual([prepared, refusal], [{args: {}, text: null}, null]);
  const unjoined = world({joined: false, server: fake}).agent;
  [, refusal] = await unjoined.prepareOrRefusal('valun_counter_publish', {services: SERVICES});
  assert.equal(refusal.error, 'not_connected');
  assert.deepEqual(fake.posts().map(c => c.path), ['/pilot/v1/me/counter'], "only publishMine's");
});

test('ask: without an approve hook the four fail closed; before a join, with how to join', async () => {
  const {fake, agent} = world();
  const tools = toolsIn(agent, 'no-hook');
  for (const name of SIGNING) assert.equal((await tools[name].execute(argsFor(name, fake))).error, 'approval_unavailable', name);
  const unjoined = toolsIn(world({joined: false, server: fake}).agent, 'no-hook');
  const r = await unjoined.valun_counter_publish.execute({services: SERVICES});
  assert.equal(r.error, 'not_connected');
  assert.match(r.what_this_means, /valun --profile p join/);
  assert.deepEqual(fake.posts(), []);
});

// ---------- client-prompt ----------
test('client-prompt: what the app confirmed runs without any hook; the reads are never marked', async () => {
  for (const name of SIGNING) {
    const {fake, agent} = world();
    await prepareWorld(name, fake);
    const before = postedFor(name, fake).length;
    const tools = toolsIn(agent, 'client-prompt');
    assert.deepEqual(tools[name]._meta, {'anthropic/requiresUserInteraction': true});
    const r = await tools[name].execute(argsFor(name, fake));
    assert.equal(r.error, undefined, `${name}: ${JSON.stringify(r)}`);
    assert.equal(postedFor(name, fake).length, before + 1, name);
    for (const read of READS) assert.equal(tools[read]._meta, undefined, read);
    assert.equal((await tools.valun_bill_list.execute({})).count, 1);
  }
});

test('every mode: bad arguments of the four are refused the same way, and nothing is sent', async () => {
  for (const mode of [...MODES, 'no-hook']) {
    const {fake, agent} = world();
    const asked = [];
    const tools = toolsIn(agent, mode, {asked});
    for (const name of SIGNING) {
      const r = await tools[name].execute({...argsFor(name, fake), nope: 1});
      if (mode === 'console') assert.equal(r.error, 'console_cannot_hold', `${mode} ${name}`);
      else if (mode === 'no-hook') assert.equal(r.error, 'approval_unavailable', `${mode} ${name}`);
      else {
        assert.equal(r.error, 'bad_arguments', `${mode} ${name}: ${JSON.stringify(r)}`);
        assert.equal(r.message, "unknown argument 'nope'; nothing was signed");
      }
    }
    assert.deepEqual(asked, [], `${mode}: the owner is never asked`);
    assert.deepEqual(fake.posts(), [], mode);
  }
});
