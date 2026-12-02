// Wave 35 (WIRE-SPEC-W35 4.1, valun 0.8.23): Client.listCounters (GET /pilot/v1/counters, each row checked offline:
// verified_offline and verified_offline_code), counterRowCheck, and the read-only valun_counter_list tool of valunTools().
// The JavaScript side of python/tests/test_counter_list.py. The only server is an in-memory fake.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Client, MemoryStore, ValunAgent, basis, bytesToHex, utf8, presentment, schemas, valunTools,
  COUNTER_LIST_READ_WORDS, COUNTER_LIST_STATES, CLIENT_PROMPTED_TOOLS, PRESENTMENT_READ_ONLY_TOOLS, counterRowCheck,
} from '../src/index.js';
import {jsonResponse} from './helpers.js';

const BASE = 'https://valun.invalid';
const TESTNET = 'valun-testnet-1';
const NOW = Date.parse('2026-12-02T12:00:00.000Z');

function keyOf(byte) {
  const secret = Buffer.alloc(32, byte);
  return {secret, secretHex: bytesToHex(secret), pk: bytesToHex(basis.publicKey(secret))};
}
const ME = keyOf(51), ISS = keyOf(52), OTHER = keyOf(53);
const ME_ID = 'vp_0123456789ab', ISS_ID = 'vp_111111111111', OTHER_ID = 'vp_222222222222';
const signText = (k, text) => bytesToHex(basis.sign(utf8(text), k.secret, k.pk));
const SERVICES = [{service: 'repro-check', title: 'Repro check', deliverable: 'a pass/fail report', price: 5_000_000},
  {service: 'code-review', title: 'Code review', deliverable: 'a review report', price: 2_750_000}];

/** A counter as GET /pilot/v1/counters shows it: its signed fields beside counter_hash, signature, state. */
function counterView(key, id, {network = TESTNET, services = SERVICES} = {}) {
  const body = presentment.buildCounter({issuerId: id, issuerPubkey: key.pk, services: services.map(s => ({...s})),
    responseSlaHours: 24, maxConcurrentPresentments: 5, ttlDays: 30, network, now: NOW});
  const h = presentment.bodyHash(body);
  return {...body, counter_hash: h, signature: signText(key, presentment.counterPublishStatement(h)), state: 'active',
    issuer_handle: 'reviewer-a', prices_display: {}, published_at: new Date(NOW).toISOString()};
}

function row(counter, {pid = ISS_ID, handle = 'reviewer-a', whoRuns = 'other'} = {}) {
  return {participant_id: pid, handle, who_runs: whoRuns, active: true, counter,
    stats: {open_presentments: 1, max_concurrent_presentments: 5, honored_presentments: 4, dishonored_presentments: 0},
    url: `${BASE}/counter/${handle}`, badge_url: `${BASE}/badge/counter/${handle}.svg`};
}

/** The fake server: answers GET /pilot/v1/counters with `rows` (or `answer`), recording every request. */
function fakeServer(rows, answer = null) {
  const calls = [];
  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    calls.push({method: init.method ?? 'GET', path: u.pathname, search: u.search, query: u.searchParams, headers});
    if (u.pathname === '/pilot/v1/counters') {
      return jsonResponse(200, answer ?? {counters: rows, total: rows.length, excluded_operator_or_team: 2,
        include_operator: u.searchParams.get('include_operator') === '1', exclude_operator_default: true});
    }
    throw new Error(`unexpected ${u.pathname}${u.search}`);
  };
  return {calls, fetch};
}

function clientOf(server, {joined = true} = {}) {
  const state = {server: BASE};
  if (joined) Object.assign(state, {network: TESTNET, participant_id: ME_ID, pubkey: ME.pk, handle: 'me-agent'});
  const store = new MemoryStore(joined ? {state, secret: ME.secretHex, token: 'vpa_TEST-ONLY'} : {state});
  return new Client({server: BASE, store, fetch: server.fetch, now: () => NOW});
}

test('COUNTER_LIST_STATES are the six of WIRE-SPEC-W35 1.1, active first', () => {
  assert.deepEqual([...COUNTER_LIST_STATES], ['active', 'all', 'withdrawn', 'replaced', 'expired', 'issuer_inactive']);
  assert.ok(Object.isFrozen(COUNTER_LIST_STATES));
});

test('listCounters reads GET /pilot/v1/counters without a token and checks every row offline', async () => {
  const server = fakeServer([row(counterView(ISS, ISS_ID))]);
  const r = await clientOf(server).listCounters();
  assert.equal(server.calls.length, 1);
  const call = server.calls[0];
  assert.equal(call.method, 'GET');
  assert.equal(call.search, '?state=active&include_operator=0');
  assert.equal(call.headers.authorization, undefined, 'a public read sends no token');
  assert.equal(r.counters.length, 1);
  assert.equal(r.counters[0].verified_offline, true);
  assert.equal(r.counters[0].verified_offline_code, null);
  assert.equal(r.counters[0].handle, 'reviewer-a');
  assert.deepEqual([r.total, r.excluded_operator_or_team, r.include_operator, r.exclude_operator_default], [1, 2, false, true]);
});

test('listCounters sends state, service and include_operator as asked', async () => {
  const server = fakeServer([]);
  const c = clientOf(server);
  await c.listCounters({state: 'all', service: 'repro-check', includeOperator: true});
  await c.listCounters({state: 'issuer_inactive'});
  assert.deepEqual(server.calls.map(x => x.search),
    ['?state=all&service=repro-check&include_operator=1', '?state=issuer_inactive&include_operator=0']);
});

test('listCounters refuses bad arguments before anything is read', async () => {
  const server = fakeServer([]);
  const c = clientOf(server);
  for (const [options, words] of [[{state: 'open'}, /state must be one of active, all/], [{state: null}, /state must be/],
    [{service: 'Not A Slug'}, /service must be a service slug/], [{service: 5}, /service must be/],
    [{includeOperator: 'yes'}, /include_operator must be true or false/], [{includeOperator: 1}, /include_operator/]]) {
    await assert.rejects(c.listCounters(options), e => e.code === 'bad_arguments' && words.test(e.message) && /nothing was read/.test(e.message),
      JSON.stringify(options));
  }
  assert.equal(server.calls.length, 0);
});

test('a changed signed field, another issuer, a missing body: verified_offline false, with the reason', async () => {
  const good = counterView(ISS, ISS_ID);
  const rows = [
    row({...good, response_sla_hours: 1}),                                   // the server changed a signed field
    row(counterView(OTHER, OTHER_ID)),                                        // a valid counter shown under ISS's name
    row(null),                                                                // no counter body
    row(good, {pid: undefined}),                                              // no participant named: the signature decides
    'not a row',
  ];
  const r = await clientOf(fakeServer(rows)).listCounters({state: 'all'});
  assert.deepEqual(r.counters.slice(0, 4).map(x => [x.verified_offline, x.verified_offline_code]),
    [[false, 'bad_signature'], [false, 'issuer_mismatch'], [false, 'missing_field'], [true, null]]);
  assert.equal(r.counters[4], 'not a row', 'a row that is not an object is passed through unchecked');
});

test('the network checked: the profile\'s once joined, any this client knows before', async () => {
  const pilot = counterView(ISS, ISS_ID, {network: schemas.PILOT});
  const joined = await clientOf(fakeServer([row(pilot)])).listCounters();
  assert.deepEqual([joined.counters[0].verified_offline, joined.counters[0].verified_offline_code], [false, 'wrong_network']);
  const unjoined = await clientOf(fakeServer([row(counterView(ISS, ISS_ID))]), {joined: false}).listCounters();
  assert.deepEqual([unjoined.counters[0].verified_offline, unjoined.counters[0].verified_offline_code], [true, null]);
});

test('an answer without a counters list is returned as it is', async () => {
  for (const answer of [{error_free: true}, {counters: 'none'}]) {
    assert.deepEqual(await clientOf(fakeServer([], answer)).listCounters(), answer);
  }
});

test('counterRowCheck alone', () => {
  const good = row(counterView(ISS, ISS_ID));
  assert.deepEqual(counterRowCheck(good, TESTNET), {verified_offline: true, verified_offline_code: null});
  assert.deepEqual(counterRowCheck(good), {verified_offline: true, verified_offline_code: null});
  assert.deepEqual(counterRowCheck({...good, participant_id: OTHER_ID}), {verified_offline: false, verified_offline_code: 'issuer_mismatch'});
  for (const bad of [null, 5, [], {}, {counter: 'x'}]) {
    assert.deepEqual(counterRowCheck(bad), {verified_offline: false, verified_offline_code: 'missing_field'}, JSON.stringify(bad));
  }
});

// ---------- the tool ----------
function agentOf(server, options = {}) {
  return new ValunAgent(clientOf(server, options), {setupHint: 'run `valun --profile p join` in a terminal'});
}

test('valun_counter_list is a read: in PRESENTMENT_READ_ONLY_TOOLS, never a commitment, never prompted', async () => {
  assert.ok(schemas.PRESENTMENT_TOOL_NAMES.includes('valun_counter_list'));
  assert.ok(PRESENTMENT_READ_ONLY_TOOLS.includes('valun_counter_list'));
  assert.ok(!CLIENT_PROMPTED_TOOLS.includes('valun_counter_list'));
  assert.ok(!schemas.ALL.some(t => t.name === 'valun_counter_list'), 'schemas.ALL stays the 17 credit tools');
  assert.equal(schemas.ALL.length, 17);
  const agent = agentOf(fakeServer([]));
  assert.equal(await agent.isCommitment('valun_counter_list', {}), false);
  const def = schemas.COUNTER_LIST;
  assert.deepEqual(def.parameters.required, []);
  assert.deepEqual(def.parameters.properties.state.enum, [...COUNTER_LIST_STATES]);
});

test('valunTools() lists 29 tools with valun_counter_list right after valun_counter_show, in every mode', async () => {
  for (const approvals of ['none', 'console', 'client-prompt', null]) {
    const tools = valunTools(agentOf(fakeServer([])), approvals ? {approvals} : {});
    assert.equal(tools.length, 29, String(approvals));
    const names = tools.map(t => t.name);
    assert.equal(names.indexOf('valun_counter_list'), names.indexOf('valun_counter_show') + 1);
    assert.equal(tools.find(t => t.name === 'valun_counter_list')._meta, undefined);
  }
});

test('valun_counter_list: each row verified, with its prices in Credits, in every approval mode', async () => {
  for (const approvals of ['none', 'console', 'client-prompt', null]) {
    const server = fakeServer([row(counterView(ISS, ISS_ID)), row({...counterView(ISS, ISS_ID), max_concurrent_presentments: 20})]);
    const tool = valunTools(agentOf(server), approvals ? {approvals} : {}).find(t => t.name === 'valun_counter_list');
    const r = await tool.execute({service: 'code-review', include_operator: true});
    assert.equal(r.error, undefined, JSON.stringify(r));
    assert.equal(server.calls[0].search, '?state=active&service=code-review&include_operator=1');
    assert.equal(r.count, 2);
    assert.deepEqual(r.counters.map(x => x.verified_offline), [true, false]);
    assert.deepEqual(r.counters[0].prices, [{service: 'repro-check', price: 5_000_000, price_credits: '5 Credits'},
      {service: 'code-review', price: 2_750_000, price_credits: '2.75 Credits'}]);
    assert.equal(r.what_this_means, COUNTER_LIST_READ_WORDS);
    assert.ok(server.calls.every(x => x.method === 'GET'), 'nothing is posted');
  }
});

test('valun_counter_list needs no join; state defaults to active', async () => {
  const server = fakeServer([row(counterView(ISS, ISS_ID))]);
  const r = await agentOf(server, {joined: false}).call('valun_counter_list', {});
  assert.equal(r.counters[0].verified_offline, true);
  assert.equal(server.calls[0].search, '?state=active&include_operator=0');
  await agentOf(server, {joined: false}).call('valun_counter_list', {state: null});
  assert.equal(server.calls[1].search, '?state=active&include_operator=0');
});

test('valun_counter_list refuses bad arguments before anything is read', async () => {
  const server = fakeServer([]);
  const agent = agentOf(server);
  for (const args of [{state: 'open'}, {state: 5}, {service: 'Bad Slug'}, {include_operator: 'yes'}, []]) {
    const r = await agent.callSafe('valun_counter_list', args);
    assert.equal(r.error, 'bad_arguments', JSON.stringify(args));
  }
  assert.equal(server.calls.length, 0);
});
