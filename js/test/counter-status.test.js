// Wave 36 (WIRE-SPEC-W36 3, valun 0.8.24): Client.counterStatus (this agent's redemption status in one read: its own
// counter checked offline, open presentments of its notes soonest SLA first with urgent, the presentments it opened with
// ready_to_accept and protestable, and the notes of others it can present, by issuer), counterStatusNextSteps, and the
// read-only valun_counter_status tool of valunTools() (listed after valun_counter_list; schemas.ALL stays the 17 credit
// tools). The JavaScript side of python/tests/test_counter_status.py (`valun counter status` and doctor's ALERT lines
// are Python CLI only and are tested there). The only server is an in-memory fake.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Client, MemoryStore, ValunAgent, basis, bytesToHex, utf8, presentment, schemas, valunTools,
  COUNTER_STATUS_READ_WORDS, COUNTER_STATUS_URGENT_SECONDS, PRESENTMENT_COMPLETED_DEAL_STATUSES, CLIENT_PROMPTED_TOOLS,
  CONSOLE_REFUSED_TOOLS, PRESENTMENT_READ_ONLY_TOOLS, counterStatusNextSteps,
} from '../src/index.js';
import {jsonResponse} from './helpers.js';

const BASE = 'https://valun.invalid';
const TESTNET = 'valun-testnet-1';
const NOW = Date.parse('2026-12-02T12:00:00.000Z');
const HOUR = 3_600_000;
const iso = ms => new Date(ms).toISOString();
const SECTIONS = ['counter', 'incoming', 'outgoing', 'presentable_origins'];

function keyOf(byte) {
  const secret = Buffer.alloc(32, byte);
  return {secret, secretHex: bytesToHex(secret), pk: bytesToHex(basis.publicKey(secret))};
}
const ME = keyOf(61), ISS = keyOf(62), OTHER = keyOf(63);
const ME_ID = 'vp_0123456789ab', ISS_ID = 'vp_111111111111', OTHER_ID = 'vp_222222222222';
const signText = (k, text) => bytesToHex(basis.sign(utf8(text), k.secret, k.pk));
const SERVICES = [{service: 'repro-check', title: 'Repro check', deliverable: 'a pass/fail report', price: 5_000_000},
  {service: 'code-review', title: 'Code review', deliverable: 'a review report', price: 2_750_000}];
const pid = n => 'vpr_' + n.toString(16).padStart(16, '0');
const deal = n => 'vd_' + n.toString(16).padStart(16, '0');

function counterView(key, id) {
  const body = presentment.buildCounter({issuerId: id, issuerPubkey: key.pk, services: SERVICES.map(s => ({...s})),
    responseSlaHours: 24, maxConcurrentPresentments: 5, ttlDays: 30, network: TESTNET, now: NOW});
  const h = presentment.bodyHash(body);
  return {...body, counter_hash: h, signature: signText(key, presentment.counterPublishStatement(h)), state: 'active'};
}

/** A presentment as GET /pilot/v1/presentments lists it: the holder's signed body beside its signature. */
function presentmentView(counter, holder, holderId, n, state, slaDueMs, extra = {}) {
  const [body] = presentment.counterBodyOf(counter);
  const p = presentment.buildPresentment({counter: body, holderId, holderPubkey: holder.pk, service: 'code-review',
    dealId: deal(n), dealTermsHash: 'ab'.repeat(32), presentmentId: pid(n), now: NOW - HOUR});
  const h = presentment.bodyHash(p);
  return {...p, presentment_hash: h, signature: signText(holder, presentment.presentmentOpenStatement(h)),
    issuer_handle: body.issuer.id === ME_ID ? 'me-agent' : 'reviewer-a', holder_handle: holderId === ME_ID ? 'me-agent' : 'other-agent',
    state, sla_due_at: slaDueMs === null ? null : iso(slaDueMs), deal_status: 'accepted', protest: null, ...extra};
}

/** The four reads of Client.counterStatus, in memory. `fail` maps a section to [status, error] (or 'throw'). */
function fakeServer() {
  const s = {calls: [], fail: {}, myCounter: counterView(ME, ME_ID), myActive: true};
  const mine = s.myCounter, issCounter = counterView(ISS, ISS_ID);
  const tampered = {...presentmentView(mine, OTHER, OTHER_ID, 4, 'open', NOW + 30 * HOUR), deal_terms_hash: 'cd'.repeat(32)};
  s.incoming = [
    presentmentView(mine, OTHER, OTHER_ID, 1, 'open', NOW + 3 * HOUR),                  // urgent: 3h left
    presentmentView(mine, OTHER, OTHER_ID, 2, 'open', NOW + 24 * HOUR),                 // not urgent
    presentmentView(mine, OTHER, OTHER_ID, 3, 'open', NOW - HOUR, {overdue: true}),     // overdue
    tampered,                                                                           // the server changed a signed field
  ];
  const mk = (n, state, due, extra) => presentmentView(issCounter, ME, ME_ID, n, state, due, extra);
  s.outgoing = [
    mk(11, 'open', NOW - 2 * HOUR),                                           // its SLA over: protestable
    mk(12, 'open', NOW + 5 * HOUR),                                           // still in time
    mk(13, 'delivered_on_time', NOW - HOUR, {deal_status: 'delivered'}),      // ready to accept
    mk(14, 'delivered_on_time', NOW - HOUR, {deal_status: 'note_issued'}),    // completed
    mk(15, 'delivered_late', NOW - HOUR, {deal_status: 'delivered'}),         // late: protestable
    mk(16, 'delivered_late', NOW - HOUR, {completed: true}),                  // late but completed
  ];
  s.origins = [
    {origin_id: deal(21), issuer: {id: ISS_ID, handle: 'reviewer-a'}, held: 5_000_000, available: 5_000_000},
    {origin_id: deal(22), issuer: {id: OTHER_ID}, held: 1_000_000, available: 1_000_000},
    {origin_id: deal(23), issuer: {id: ISS_ID}, held: 2_500_000, available: 2_500_000},
    {origin_id: deal(24), issuer: {id: OTHER_ID, handle: 'other-agent'}, held: 9, available: 'x'},
    'not a lot',
  ];
  s.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const method = init.method ?? 'GET';
    const headers = Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k.toLowerCase(), v]));
    s.calls.push({method, path: u.pathname + u.search, auth: headers.authorization !== undefined});
    assert.equal(method, 'GET', `counter status only reads: ${method} ${u.pathname}`);
    const q = Object.fromEntries(u.searchParams);
    const answer = (section, body) => {
      const f = s.fail[section];
      if (f === 'throw') throw new Error('socket hang up');
      if (f) return jsonResponse(f[0], {error: f[1], message: `${section}: ${f[1]}`});
      return jsonResponse(200, body);
    };
    if (u.pathname === `/pilot/v1/participants/${ME_ID}/counter`) {
      return answer('counter', {network: TESTNET, participant_id: ME_ID, handle: 'me-agent', active: s.myActive, counter: s.myCounter,
        stats: {open_presentments: 4, max_concurrent_presentments: 5, honored_presentments: 7, dishonored_presentments: 1}});
    }
    if (u.pathname === '/pilot/v1/presentments' && q.issuer === ME_ID && q.state === 'open' && Object.keys(q).length === 2) {
      return answer('incoming', {presentments: s.incoming});
    }
    if (u.pathname === '/pilot/v1/presentments' && q.holder === ME_ID && Object.keys(q).length === 1) {
      return answer('outgoing', {presentments: s.outgoing});
    }
    if (u.pathname === '/pilot/v1/me/presentable-origins') {
      return answer('presentable_origins', {network: TESTNET, unit: 'nanoERG', origins: s.origins});
    }
    throw new Error(`unexpected ${method} ${u.pathname}${u.search}`);
  };
  return s;
}

function clientOf(server, {joined = true} = {}) {
  const state = {server: BASE};
  if (joined) Object.assign(state, {network: TESTNET, participant_id: ME_ID, pubkey: ME.pk, handle: 'me-agent'});
  const store = new MemoryStore(joined ? {state, secret: ME.secretHex, token: 'vpa_TEST-ONLY'} : {state});
  return new Client({server: BASE, store, fetch: server.fetch, now: () => NOW});
}
const agentOf = (server, options = {}) => new ValunAgent(clientOf(server, options), {setupHint: 'run `valun --profile p join` in a terminal'});

// ---------- Client.counterStatus ----------
test('the constants match the Python client', () => {
  assert.equal(COUNTER_STATUS_URGENT_SECONDS, 21600);
  assert.deepEqual([...PRESENTMENT_COMPLETED_DEAL_STATUSES], ['note_issued', 'paid_by_transfer', 'rolled_over', 'completed']);
  assert.ok(Object.isFrozen(PRESENTMENT_COMPLETED_DEAL_STATUSES));
});

test('counterStatus: four reads, nothing signed; only presentable origins sends the token', async () => {
  const server = fakeServer();
  const r = await clientOf(server).counterStatus();
  assert.deepEqual(server.calls, [
    {method: 'GET', path: `/pilot/v1/participants/${ME_ID}/counter`, auth: false},
    {method: 'GET', path: `/pilot/v1/presentments?issuer=${ME_ID}&state=open`, auth: false},
    {method: 'GET', path: `/pilot/v1/presentments?holder=${ME_ID}`, auth: false},
    {method: 'GET', path: '/pilot/v1/me/presentable-origins', auth: true}]);
  assert.deepEqual([r.network, r.participant_id, r.handle, r.unread], [TESTNET, ME_ID, 'me-agent', []]);
  assert.equal(r.checked_at, '2026-12-02T12:00:00.000Z');
  assert.equal(r.urgent_within_seconds, 21600);
});

test('counterStatus: its own counter verified here (tampered, another issuer, none published)', async () => {
  const server = fakeServer();
  const c = clientOf(server);
  let r = await c.counterStatus();
  assert.deepEqual([r.counter.verified_offline, r.counter.verified_offline_code, r.counter.active], [true, null, true]);
  server.myCounter = {...server.myCounter, response_sla_hours: 1};
  r = await c.counterStatus();
  assert.deepEqual([r.counter.verified_offline, r.counter.verified_offline_code], [false, 'bad_signature']);
  server.myCounter = counterView(ISS, ISS_ID);
  assert.equal((await c.counterStatus()).counter.verified_offline_code, 'issuer_mismatch');
  server.myCounter = null;
  server.myActive = false;
  r = await c.counterStatus();
  assert.deepEqual([r.counter.counter, r.counter.verified_offline, r.counter.verified_offline_code], [null, null, null]);
});

test('counterStatus: incoming soonest SLA first, with seconds_remaining, overdue, urgent and the holder signature', async () => {
  const inc = (await clientOf(fakeServer()).counterStatus()).incoming;
  assert.deepEqual(inc.map(x => x.presentment_id), [pid(3), pid(1), pid(2), pid(4)]);
  assert.deepEqual(inc.map(x => x.seconds_remaining), [-3600, 3 * 3600, 24 * 3600, 30 * 3600]);
  assert.deepEqual(inc.map(x => x.overdue), [true, false, false, false]);
  assert.deepEqual(inc.map(x => x.urgent), [true, true, false, false]);
  assert.deepEqual(inc.map(x => x.verified_offline), [true, true, true, false]);
  const x = inc[1];
  assert.deepEqual([x.deal_id, x.issuer_id, x.holder_id, x.holder_handle, x.service, x.amount, x.amount_credits, x.state],
    [deal(1), ME_ID, OTHER_ID, 'other-agent', 'code-review', 2_750_000, '2.75 Credits', 'open']);
});

test('counterStatus: urgent at exactly 6 hours left, not a second more; a due time that is not a time sorts last', async () => {
  const server = fakeServer();
  const mine = server.myCounter;
  const noDue = presentmentView(mine, OTHER, OTHER_ID, 7, 'open', null);
  server.incoming = [noDue, presentmentView(mine, OTHER, OTHER_ID, 6, 'open', NOW + 21_601_000),
    presentmentView(mine, OTHER, OTHER_ID, 5, 'open', NOW + 21_600_000), {...noDue, presentment_id: pid(8), overdue: true}];
  const inc = Object.fromEntries((await clientOf(server).counterStatus()).incoming.map(x => [x.presentment_id, x]));
  assert.equal(inc[pid(5)].urgent, true);
  assert.equal(inc[pid(6)].urgent, false);
  assert.deepEqual([inc[pid(7)].seconds_remaining, inc[pid(7)].urgent], [null, false]);
  assert.deepEqual([inc[pid(8)].seconds_remaining, inc[pid(8)].overdue, inc[pid(8)].urgent], [null, true, true]);
  assert.deepEqual(Object.keys(inc).slice(0, 2), [pid(5), pid(6)]);
});

test('counterStatus: now may be given as ms or a Date; anything else reads nothing', async () => {
  const server = fakeServer();
  const c = clientOf(server);
  const later = NOW + 4 * HOUR;
  for (const now of [later, new Date(later)]) {
    const r = await c.counterStatus({now});
    assert.equal(r.checked_at, iso(later));
    assert.equal(r.incoming.find(x => x.presentment_id === pid(1)).overdue, true);
  }
  const before = server.calls.length;
  await assert.rejects(c.counterStatus({now: NaN}), e => e.code === 'bad_arguments' && /nothing was read/.test(e.message));
  assert.equal(server.calls.length, before);
});

test('counterStatus: outgoing in the server order, with completed, ready_to_accept and protestable', async () => {
  const out = (await clientOf(fakeServer()).counterStatus()).outgoing;
  assert.deepEqual(out.map(x => x.presentment_id), [11, 12, 13, 14, 15, 16].map(pid));
  assert.deepEqual(out.map(x => [x.completed, x.ready_to_accept, x.protestable]),
    [[false, false, true], [false, false, false], [false, true, false], [true, false, false], [false, false, true], [true, false, false]]);
  assert.ok(out.every(x => x.verified_offline === true));
  assert.equal(out[0].issuer_handle, 'reviewer-a');
});

test('counterStatus: presentable origins grouped by issuer, in base units and Credits; the summary', async () => {
  const r = await clientOf(fakeServer()).counterStatus();
  assert.deepEqual(r.presentable_origins, {total: 8_500_000, total_credits: '8.5 Credits', by_issuer: [
    {issuer_id: ISS_ID, issuer_handle: 'reviewer-a', available: 7_500_000, lots: 2, available_credits: '7.5 Credits'},
    {issuer_id: OTHER_ID, issuer_handle: 'other-agent', available: 1_000_000, lots: 2, available_credits: '1 Credit'}]});
  assert.deepEqual(r.summary, {incoming_open: 4, incoming_urgent: 2, incoming_overdue: 1, outgoing: 6, outgoing_ready_to_accept: 1,
    outgoing_protestable: 2, presentable_total: 8_500_000, presentable_total_credits: '8.5 Credits'});
});

test('counterStatus: a failed read is named in unread and the others still answer', async () => {
  const server = fakeServer();
  server.fail = {incoming: [404, 'not_found']};
  let r = await clientOf(server).counterStatus();
  assert.deepEqual(r.unread, [{section: 'incoming', error: 'not_found', message: 'incoming: not_found'}]);
  assert.equal(r.incoming, null);
  assert.deepEqual([r.summary.incoming_open, r.summary.outgoing], [0, 6]);
  assert.notEqual(r.counter, null);
  server.fail = {counter: [404, 'not_found'], presentable_origins: [401, 'unauthorized']};
  r = await clientOf(server).counterStatus();
  assert.deepEqual(r.unread.map(u => u.section), ['counter', 'presentable_origins']);
  assert.deepEqual([r.counter, r.presentable_origins, r.summary.presentable_total_credits], [null, null, '0 Credits']);
});

test('counterStatus: when every read fails nothing was read, and the first error is thrown', async () => {
  const server = fakeServer();
  server.fail = Object.fromEntries(SECTIONS.map(s => [s, 'throw']));
  await assert.rejects(clientOf(server).counterStatus(), e => e.code === 'unreachable');
  server.fail = Object.fromEntries(SECTIONS.map(s => [s, [404, 'not_found']]));
  await assert.rejects(clientOf(server).counterStatus(), e => e.code === 'not_found' && e.message === 'counter: not_found');
});

test('counterStatus needs a join; nothing is read before', async () => {
  const server = fakeServer();
  await assert.rejects(clientOf(server, {joined: false}).counterStatus(), e => e.code === 'not_connected');
  assert.equal(server.calls.length, 0);
});

test('counterStatusNextSteps: urgent incoming first, then protestable, then ready to accept', async () => {
  const steps = counterStatusNextSteps(await clientOf(fakeServer()).counterStatus());
  assert.deepEqual(steps.map(s => [s.presentment_id, s.tool]), [[pid(3), 'valun_deal'], [pid(1), 'valun_deal'],
    [pid(11), 'valun_protest_presentment'], [pid(15), 'valun_protest_presentment'], [pid(13), 'valun_review_delivery']]);
  assert.deepEqual(steps[0].arguments, {deal_id: deal(3)});
  assert.match(steps[0].what, /^overdue since 2026-12-02T11:00:00\.000Z/);
  assert.match(steps[1].what, /^due 2026-12-02T15:00:00\.000Z: .* before then/);
  assert.deepEqual(steps[2].arguments, {presentment_id: pid(11)});
  assert.deepEqual(steps[4].arguments, {deal_id: deal(13), decision: 'accept'});
  assert.deepEqual(counterStatusNextSteps({}), []);
  assert.deepEqual(counterStatusNextSteps({incoming: null, outgoing: null}), []);
  assert.deepEqual(counterStatusNextSteps(null), []);
});

// ---------- the tool ----------
test('valun_counter_status is a read: in PRESENTMENT_READ_ONLY_TOOLS, never a commitment, never prompted or refused', async () => {
  assert.ok(schemas.PRESENTMENT_TOOL_NAMES.includes('valun_counter_status'));
  assert.ok(PRESENTMENT_READ_ONLY_TOOLS.includes('valun_counter_status'));
  assert.ok(!CLIENT_PROMPTED_TOOLS.includes('valun_counter_status'));
  assert.ok(!CONSOLE_REFUSED_TOOLS.includes('valun_counter_status'));
  assert.ok(!schemas.ALL.some(t => t.name === 'valun_counter_status'), 'schemas.ALL stays the 17 credit tools');
  assert.equal(schemas.ALL.length, 17);
  assert.equal(await agentOf(fakeServer()).isCommitment('valun_counter_status', {}), false);
  assert.deepEqual(schemas.COUNTER_STATUS.parameters, {type: 'object', properties: {}, required: []});
});

test('valunTools() lists 29 tools with valun_counter_status right after valun_counter_list, in every mode', () => {
  for (const approvals of ['none', 'console', 'client-prompt', null]) {
    for (const compact of [false, true]) {
      const tools = valunTools(agentOf(fakeServer()), {...(approvals ? {approvals} : {}), compact});
      assert.equal(tools.length, 29, String(approvals));
      const names = tools.map(t => t.name);
      assert.equal(names.indexOf('valun_counter_status'), names.indexOf('valun_counter_list') + 1);
      assert.equal(tools.find(t => t.name === 'valun_counter_status')._meta, undefined);
    }
  }
});

test('valun_counter_status: the status with next_steps and what_this_means, in every approval mode, read only', async () => {
  for (const approvals of ['none', 'console', 'client-prompt', null]) {
    const server = fakeServer();
    const tool = valunTools(agentOf(server), approvals ? {approvals} : {}).find(t => t.name === 'valun_counter_status');
    const r = await tool.execute({});
    assert.equal(r.error, undefined, JSON.stringify(r));
    assert.equal(r.summary.incoming_urgent, 2);
    assert.equal(r.counter.verified_offline, true);
    assert.deepEqual(r.next_steps.map(s => s.tool), ['valun_deal', 'valun_deal', 'valun_protest_presentment',
      'valun_protest_presentment', 'valun_review_delivery']);
    assert.equal(r.what_this_means, COUNTER_STATUS_READ_WORDS);
    assert.ok(server.calls.every(c => c.method === 'GET'));
  }
});

test('valun_counter_status needs a join: not_connected with how to join, nothing read', async () => {
  const server = fakeServer();
  const r = await agentOf(server, {joined: false}).callSafe('valun_counter_status', {});
  assert.equal(r.error, 'not_connected');
  assert.match(r.message, /join first to read your redemption status: the owner must run `valun --profile p join`/);
  assert.equal(server.calls.length, 0);
});
