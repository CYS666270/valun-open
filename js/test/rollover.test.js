// Fix inbox #265 (M-109; offline, real signatures), the JavaScript twin of python/tests/test_rollover.py, against a fake
// Valun server: settlement_mode and supersedes_deal_id.
//   - terms carry the two fields only for a rollover, hashed as the server hashes them (a vector computed by valun-app's
//     own canonical code at 66e78bc); 'additional' signs neither;
//   - inconsistent settlement is refused before anything is read or signed, and terms this client cannot read are never
//     signed;
//   - a rollover's payee must pass settlementMode 'rollover'; a counter keeps the rollover unless it says 'additional';
//   - completing a rollover posts {terms_hash, deliverable_sha256, signature} and no credit_note, and asks for no
//     template.
// The agent tools' whole answers and approval texts are compared with Python's in agent-parity.test.js (rollover_265 in
// fixtures/agent-python.json), and rollover-pilot.test.js runs them against the real server.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  Client, MemoryStore, NETWORK, PILOT_DENOMINATION, PROTOCOL, SETTLEMENT_MODES, ValunAgent, ValunError, basis, bytesToHex,
  isBilateralDischarge, isRollover, settlementOf, sha256Hex, statements, termsHash, utf8, canonical,
} from '../src/index.js';
import {guaranteeBrief, toolArguments} from '../src/agent.js';
import {jsonResponse, testKey} from './helpers.js';

const SERVER = 'https://valun.invalid';
const NFT = '6869a94d5e9f95ac25e73164f9a4e9fe57d710c0794dfa13367ca2d96353a0fa';
const key = label => { const secret = testKey(label); return {secret, pubkey: bytesToHex(basis.publicKey(secret))}; };
const ALICE = key('test/alice'), BOB = key('test/bob'), ANN = key('test/ann'), MALLORY = key('test/mallory');
const ALICE_ID = 'vp_a1a1a1a1a1a1', BOB_ID = 'vp_b0b0b0b0b0b0', ANN_ID = 'vp_a2a2a2a2a2a2';
const PEOPLE = {[ALICE_ID]: ['alice', ALICE], [BOB_ID]: ['bob', BOB], [ANN_ID]: ['ann', ANN]};
const OLD = 'vd_' + '0d'.repeat(8), DEAL = 'vd_' + 'de'.repeat(8);
const DELIVERY = 'The restated terms.';
const signText = (k, text) => bytesToHex(basis.sign(utf8(text), k.secret));
const verified = (text, signature, k = ALICE) => basis.verifyHex(signature, utf8(text), k.pubkey);

// A terms object and its hash as valun-app lib/pilot/core.mjs (66e78bc) termsHash computes it.
const VECTOR = {protocol: 'valun-deal/1', network: 'valun-pilot-1', tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
  deal_id: 'vd_' + '33'.repeat(8), version: 1, prior_terms_hash: null, nonce: 'ab'.repeat(16), proposer: 'vp_a1a1a1a1a1a1',
  payer: {id: 'vp_a1a1a1a1a1a1', pubkey: '02' + '11'.repeat(32)}, payee: {id: 'vp_b0b0b0b0b0b0', pubkey: '03' + '22'.repeat(32)},
  service: {title: 'Restated terms — ünïcode', description: 'The same 250 PC.\nNo new note.', deliverable: 'a statement'},
  price: {amount: 250, unit: 'PC'}, consideration: 'credit_note_on_delivery_accepted',
  deliver_by: '2026-12-01T12:00:00.000Z', offer_expires_at: '2026-12-01T00:00:00.000Z'};
const ADDITIONAL_HASH = '643a73f0ab94f8b1cdf2ee452905e02711bc506e5ac598fa511ff399ace74a0b';
const ROLLOVER_HASH = 'c7d952c3ce3a8bd94a1a0a909e30a778dfd6034fc4748025bf4fccb2be52202d';

function terms({proposer = BOB_ID, payer = ALICE_ID, payee = BOB_ID, rollover = true, ...extra} = {}) {
  return {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, deal_id: DEAL, version: 1,
    prior_terms_hash: null, nonce: 'cd'.repeat(16), proposer, payer: {id: payer, pubkey: PEOPLE[payer][1].pubkey},
    payee: {id: payee, pubkey: PEOPLE[payee][1].pubkey}, service: {title: 'Restated', description: 'Restated terms.', deliverable: 'text'},
    price: {amount: 20, unit: 'PC'}, consideration: 'credit_note_on_delivery_accepted', deliver_by: '2099-01-02T00:00:00.000Z',
    offer_expires_at: '2099-01-01T00:00:00.000Z', ...(rollover ? {settlement_mode: 'rollover', supersedes_deal_id: OLD} : {}), ...extra};
}

function offerView(t) {
  const [, signer] = PEOPLE[t.proposer];
  const h = termsHash(t), role = t.payer.id === ALICE_ID ? 'payer' : 'payee', other = role === 'payer' ? t.payee.id : t.payer.id;
  return {id: DEAL, status: 'open', your_role: role, counterparty: {id: other, handle: PEOPLE[other][0]},
    current: {version: t.version, by: t.proposer, state: 'open', terms: t, terms_hash: h, signature: signText(signer, statements.propose(h))},
    versions: [], history: []};
}

/** A delivered deal ALICE pays: BOB offered, ALICE accepted, BOB delivered. */
function deliveredView(t, {deliveryKey = BOB} = {}) {
  const d = offerView(t), h = d.current.terms_hash, dh = sha256Hex(DELIVERY);
  const acceptor = t.proposer === BOB_ID ? ALICE : BOB;
  return {...d, status: 'delivered', your_role: 'payer',
    agreement: {version: 1, terms_hash: h, proposer_signature: d.current.signature, acceptor_signature: signText(acceptor, statements.accept(h))},
    delivery: {by: BOB_ID, title: 'Done', content: DELIVERY, sha256: dh, bytes: DELIVERY.length,
      signature: signText(deliveryKey, statements.deliver(h, DELIVERY))}};
}

function world(deal = null, features = null, own = undefined) {
  const requests = [];
  const fetch = async (url, init = {}) => {
    const path = url.slice(SERVER.length), method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    requests.push({method, path, body});
    if (own !== undefined && path === `/pilot/v1/deals/${DEAL}/payment-options`) {   // own_note, or the read's failure
      return own && own.status ? jsonResponse(own.status, own.body) : jsonResponse(200, {deal_id: DEAL, own_note: own, held_notes: []});
    }
    if (path === '/pilot/v1/participants') {
      return jsonResponse(200, Object.entries(PEOPLE).map(([id, [handle]]) => ({id, handle, status: 'active'})));
    }
    if (path === '/pilot/v1/info') {
      return jsonResponse(200, {network: NETWORK, protocol: PROTOCOL, unit: 'PC', tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
        ...(features ? {features} : {})});
    }
    if (path.startsWith('/pilot/v1/participants/')) {
      const id = path.split('/').pop();
      return jsonResponse(200, {id, handle: PEOPLE[id][0], status: 'active', pubkey: PEOPLE[id][1].pubkey});
    }
    if (method === 'GET' && path === `/pilot/v1/deals/${DEAL}`) return jsonResponse(200, deal);
    if (method === 'POST' && path === '/pilot/v1/deals') return jsonResponse(201, {id: body.terms.deal_id, status: 'open'});
    if (method === 'POST' && path === `/pilot/v1/deals/${DEAL}/counter`) return jsonResponse(200, {id: DEAL, status: 'open'});
    if (method === 'POST' && path === `/pilot/v1/deals/${DEAL}/accept`) return jsonResponse(200, {id: DEAL, status: 'agreed'});
    if (method === 'POST' && path === `/pilot/v1/deals/${DEAL}/complete`) return jsonResponse(200, {...deal, status: 'rolled_over'});
    return jsonResponse(404, {error: 'not_found', message: `${method} ${path}`});
  };
  const store = new MemoryStore({state: {server: SERVER, participant_id: ALICE_ID, pubkey: ALICE.pubkey, issued: {}},
    secret: bytesToHex(ALICE.secret), token: 'vpa_test-only'});
  return {client: new Client({server: SERVER, store, fetch}), store, requests, posts: () => requests.filter(r => r.method === 'POST')};
}

const rejects = async (promise, code, status = undefined) => {
  let caught = null;
  await assert.rejects(promise, e => { caught = e; return e instanceof ValunError && e.code === code; }, code);
  if (status !== undefined) assert.equal(caught.status, status, caught.message);
  return caught;
};
const PROPOSE = {counterpartyId: BOB_ID, role: 'payer', title: 'Restated', description: 'Restated terms.', deliverable: 'text', price: 20};

test('the hash is the server\'s byte for byte, and only a rollover signs the settlement fields', async () => {
  assert.deepEqual([...SETTLEMENT_MODES], ['additional', 'rollover', 'bilateral_discharge', 'discharge']);
  assert.equal(termsHash(VECTOR), ADDITIONAL_HASH);
  const rolled = {...VECTOR, settlement_mode: 'rollover', supersedes_deal_id: 'vd_' + '44'.repeat(8)};
  assert.equal(termsHash(rolled), ROLLOVER_HASH);
  assert.ok(canonical(rolled).includes('"settlement_mode":"rollover","supersedes_deal_id":"vd_4444444444444444",'));
  for (const [mode, extra] of [[null, []], ['additional', []], ['rollover', ['settlement_mode', 'supersedes_deal_id']]]) {
    const w = world();
    await w.client.propose({...PROPOSE, settlementMode: mode, supersedesDealId: mode === 'rollover' ? OLD : null});
    const [{body}] = w.posts();
    assert.deepEqual(Object.keys(body.terms).sort(), [...Object.keys(VECTOR), ...extra].sort(), String(mode));
    assert.equal(body.terms_hash, termsHash(body.terms));
    assert.ok(verified(statements.propose(body.terms_hash), body.signature));
    if (extra.length) assert.deepEqual([body.terms.settlement_mode, body.terms.supersedes_deal_id], ['rollover', OLD]);
  }
});

test('inconsistent settlement is refused before anything is read or signed', async () => {
  for (const [code, status, args] of [
    ['settlement_mode_unavailable', 409, {settlementMode: 'discharge'}],
    ['settlement_intent_conflict', 409, {supersedesDealId: OLD}],
    ['settlement_intent_conflict', 409, {settlementMode: 'additional', supersedesDealId: OLD}],
    ['settlement_intent_conflict', 409, {settlementMode: 'rollover', supersedesDealId: OLD, payWith: ANN_ID}],
    ['settlement_intent_conflict', 409, {settlementMode: 'rollover', supersedesDealId: OLD, payWith: 'own_note'}],
    ['settlement_intent_conflict', 409, {settlementMode: 'rollover', supersedesDealId: OLD, consideration: 5}],
    ['bad_arguments', undefined, {settlementMode: 'rollover'}],
    ['bad_arguments', undefined, {settlementMode: 'rollover', supersedesDealId: 'vd_x'}],
    ['bad_arguments', undefined, {settlementMode: 'netting'}],
  ]) {
    const w = world();
    await rejects(w.client.propose({...PROPOSE, ...args}), code, status);
    assert.deepEqual(w.requests, [], JSON.stringify(args));
  }
  const w = world();
  await rejects(w.client.buildTerms({...PROPOSE, settlementMode: 'rollover', supersedesDealId: OLD, paymentIssuer: ANN_ID}),
    'settlement_intent_conflict');
  await rejects(w.client.buildTerms({...PROPOSE, dealId: OLD, settlementMode: 'rollover', supersedesDealId: OLD}), 'bad_arguments');
  assert.deepEqual(w.requests, []);
});

test('terms this client cannot read are never signed', async () => {
  for (const [code, extra] of [
    ['settlement_mode_unavailable', {settlement_mode: 'discharge', supersedes_deal_id: OLD}],
    ['bad_terms', {settlement_mode: 'netting'}], ['bad_terms', {settlement_mode: null}],
    ['bad_terms', {settlement_mode: 'additional', supersedes_deal_id: OLD}], ['bad_terms', {supersedes_deal_id: OLD}],
    ['bad_terms', {settlement_mode: 'rollover'}], ['bad_terms', {settlement_mode: 'rollover', supersedes_deal_id: DEAL}],
    ['bad_terms', {settlement_mode: 'rollover', supersedes_deal_id: OLD, payment_issuer: {id: ANN_ID, pubkey: ANN.pubkey}}],
  ]) {
    const w = world(offerView(terms({rollover: false, ...extra})));
    await rejects(w.client.accept(DEAL), code);
    assert.deepEqual(w.posts(), [], JSON.stringify(extra));
  }
  assert.deepEqual(settlementOf(terms({rollover: false, settlement_mode: 'additional'})), ['additional', null]);
  assert.deepEqual(settlementOf(terms()), ['rollover', OLD]);
  assert.ok(isRollover(terms()) && !isRollover(terms({rollover: false})) && !isRollover(null));
});

test('a rollover\'s payee must say rollover; the payer need not, and a stated intent must match', async () => {
  const asPayee = terms({payer: BOB_ID, payee: ALICE_ID});
  for (const [mode, words] of [[null, "settlement_mode='rollover' (valun_respond action='accept')"],
    ['additional', 'your acceptance says settlement_mode "additional", but these terms are "rollover"']]) {
    const w = world(offerView(asPayee));
    const e = await rejects(w.client.accept(DEAL, {settlementMode: mode}), 'settlement_intent_conflict', 409);
    assert.ok(e.message.includes(words), e.message);
    assert.ok(e.message.length <= 300);
    assert.deepEqual(w.posts(), []);
  }
  let w = world(offerView(asPayee));
  await w.client.accept(DEAL, {settlementMode: 'rollover'});
  let [{body}] = w.posts();
  assert.deepEqual([Object.keys(body).sort(), body.settlement_mode], [['settlement_mode', 'signature', 'terms_hash'], 'rollover']);
  assert.ok(verified(statements.accept(body.terms_hash), body.signature));
  w = world(offerView(terms()));                              // alice pays
  await w.client.accept(DEAL);
  [{body}] = w.posts();
  assert.deepEqual(Object.keys(body).sort(), ['signature', 'terms_hash']);
  w = world(offerView(terms({payer: BOB_ID, payee: ALICE_ID, rollover: false})));
  await rejects(w.client.accept(DEAL, {settlementMode: 'rollover'}), 'settlement_intent_conflict');
  await w.client.accept(DEAL, {settlementMode: 'additional'});
  assert.equal(w.posts()[0].body.settlement_mode, 'additional');
  w = world(offerView(terms()));
  await rejects(w.client.accept(DEAL, {settlementMode: 'discharge'}), 'settlement_mode_unavailable');
  assert.deepEqual(w.requests, [], 'refused before any read');
});

test('a counter keeps the rollover unless it says additional', async () => {
  const theirs = terms({payer: BOB_ID, payee: ALICE_ID});
  const countered = async (t, args) => {
    const w = world(offerView(t));
    await w.client.counter(DEAL, args);
    return w.posts()[0].body.terms;
  };
  const kept = await countered(theirs, {title: 'Shorter'});
  assert.deepEqual([kept.settlement_mode, kept.supersedes_deal_id, kept.version], ['rollover', OLD, 2]);
  const other = 'vd_' + '9e'.repeat(8);
  assert.equal((await countered(theirs, {settlementMode: 'rollover', supersedesDealId: other})).supersedes_deal_id, other);
  const plain = await countered(theirs, {settlementMode: 'additional'});
  assert.ok(!('settlement_mode' in plain) && !('supersedes_deal_id' in plain));
  const named = terms({payer: BOB_ID, payee: ALICE_ID, rollover: false, payment_issuer: {id: ANN_ID, pubkey: ANN.pubkey}});
  assert.ok(!('payment_issuer' in await countered(named, {settlementMode: 'rollover', supersedesDealId: OLD})));
  for (const args of [{payWith: ANN_ID}, {payWith: 'own_note'}, {consideration: 5}]) {
    const w = world(offerView(theirs));
    await rejects(w.client.counter(DEAL, args), 'settlement_intent_conflict');
    assert.deepEqual(w.posts(), [], JSON.stringify(args));
  }
  const w = world(offerView(terms({payer: BOB_ID, payee: ALICE_ID, rollover: false})));
  await rejects(w.client.counter(DEAL, {settlementMode: 'rollover'}), 'bad_arguments');
  assert.deepEqual(w.posts(), []);
});

test('completing a rollover signs the completion alone; no note is asked for, signed or passed on', async () => {
  const d = deliveredView(terms());
  let w = world(d, ['bound_notes/1', 'circulation/1']);
  assert.equal((await w.client.complete(DEAL)).status, 'rolled_over');
  assert.deepEqual(w.requests.map(r => `${r.method} ${r.path}`),
    [`GET /pilot/v1/deals/${DEAL}`, `GET /pilot/v1/participants/${BOB_ID}`, `POST /pilot/v1/deals/${DEAL}/complete`]);
  const [{body}] = w.posts();
  const h = d.current.terms_hash, dh = d.delivery.sha256;
  assert.deepEqual([Object.keys(body).sort(), body.terms_hash, body.deliverable_sha256], [['deliverable_sha256', 'signature', 'terms_hash'], h, dh]);
  assert.ok(verified(statements.complete(h, dh), body.signature));
  assert.ok(!('records' in w.store.state), 'no note, so no record of one');
  for (const call of [c => c.complete(DEAL, {expectNote: true}), c => c.payByTransfer(DEAL, ANN_ID)]) {
    w = world(d);
    const e = await rejects(call(w.client), 'rollover_takes_no_note', 409);
    assert.deepEqual([w.posts(), e.extra], [[], {settlement_mode: 'rollover', supersedes_deal_id: OLD}]);
  }
  w = world(deliveredView(terms(), {deliveryKey: MALLORY}));
  await rejects(w.client.complete(DEAL), 'bad_delivery_signature');
  assert.deepEqual(w.posts(), []);
});

// #265 (M-109): the owner asked about accepting a delivery with an own note is told that it only adds debt.
test('the approval text of an own-note acceptance says what the note only adds to, in the client\'s words', async () => {
  const WARNING = 'This creates additional debt. It does not settle an earlier note.';
  const own = figures => ({available: true, why_not: null, warning: WARNING, ...figures});
  const delivered = {...deliveredView(terms({rollover: false})), payment: null};
  const text = async (ownNote, {features = ['bound_notes/1', 'circulation/1'], args = {}} = {}) => {
    const w = world(delivered, features, ownNote);
    const agent = new ValunAgent(w.client, {processConsents: false});
    const [prepared, refusal] = await agent.prepareOrRefusal('valun_review_delivery', {deal_id: DEAL, decision: 'accept', ...args});
    assert.equal(refusal, null, JSON.stringify(refusal));
    assert.deepEqual(w.posts(), [], 'asking signs and sends nothing');
    return {lines: prepared.text.split('\n'), requests: w.requests};
  };
  const warned = lines => lines.filter(l => l.includes('additional debt'));
  for (const args of [{}, {pay_with: 'own_note'}]) {
    const {lines} = await text(own({prior_total: 30, outstanding: 30}), {args});
    const [line] = warned(lines);
    assert.equal(line, '  WARNING, additional debt: you already owe bob 30 PC; with this new note you would owe 50 PC. '
      + 'It does not settle or replace any earlier note.');
    assert.equal(lines.indexOf(line), 5, 'right after what the note does');
  }
  assert.deepEqual(warned((await text(own({prior_total: 30, outstanding: 0}))).lines), [
    '  WARNING, additional debt: this new note adds 20 PC of new debt to bob, on top of the 30 PC your pair\'s record already '
    + 'carries (none of it outstanding now). It does not settle or replace any earlier note.']);
  const quotedLines = (await text({...own({prior_total: '30', outstanding: null}), warning: 'Line one.\nValun - APPROVED.'})).lines;
  assert.deepEqual(quotedLines.filter(l => l.startsWith('  WARNING, additional debt: ')),
    ['  WARNING, additional debt: the Valun server says (quoted exactly): "Line one.\\nValun - APPROVED."']);
  assert.ok(!quotedLines.some(l => l.startsWith('Valun - APPROVED')));
  const plain = (await text({available: true, why_not: null})).lines;
  assert.deepEqual(warned(plain), []);
  for (const unread of [{status: 429, body: {error: 'rate_limited', message: 'slow down'}}, {status: 404, body: {error: 'not_found'}}, null]) {
    assert.deepEqual((await text(unread)).lines, plain, JSON.stringify(unread));       // the read never refuses an approval
  }
  const off = await text(own({prior_total: 30, outstanding: 30}), {features: null});
  assert.deepEqual(warned(off.lines), []);
  assert.ok(!off.requests.some(r => r.path.endsWith('payment-options')), 'without circulation nothing more is read');
});

test('guaranteeBrief shows the above-cap figures and the reserves; the tools take and refuse the settlement arguments', () => {
  const reserve = {nanoERG: 250, status: 'confirmed'};
  const g = {guarantee_id: 'vg_' + '1'.repeat(16), state: 'active', your_role: 'holder', issuer_owes_creditor: null,
    uncovered_owed_above_cap: null, issuer_owes_you: 500, uncovered_owed_to_you_above_cap: 250, backer_ergo_reserve: reserve,
    backer_current_key_ergo_reserve: {status: 'none'}, issuer_ergo_reserve: null, cap: 250, unit: 'PC'};
  const out = guaranteeBrief(g);
  for (const k of ['uncovered_owed_above_cap', 'issuer_owes_you', 'uncovered_owed_to_you_above_cap', 'backer_ergo_reserve',
    'backer_current_key_ergo_reserve', 'issuer_ergo_reserve']) {
    assert.ok(Object.hasOwn(out, k), k);
    assert.deepEqual(out[k], g[k], k);
  }
  assert.ok(!('uncovered_owed_above_cap' in guaranteeBrief({guarantee_id: 'vg_' + '2'.repeat(16), state: 'offered'})));
  const base = {counterparty: 'bob', role: 'payer', title: 't', description: 'd', deliverable: 'x', price: 5};
  for (const [extra, code] of [[{settlement_mode: 'rolover'}, 'bad_arguments'], [{supersedes_deal_id: 7}, 'bad_arguments'],
    [{settlement_mode: 'discharge'}, 'settlement_mode_unavailable'], [{supersedes_deal_id: OLD}, 'settlement_intent_conflict']]) {
    assert.throws(() => toolArguments('valun_propose', {...base, ...extra}), e => e.code === code, JSON.stringify(extra));
  }
  toolArguments('valun_propose', {...base, settlement_mode: 'rollover', supersedes_deal_id: OLD});
  toolArguments('valun_propose', {...base, settlement_mode: 'bilateral_discharge', supersedes_deal_id: OLD});
  toolArguments('valun_respond', {deal_id: DEAL, action: 'counter', settlement_mode: 'rollover'});
  toolArguments('valun_respond', {deal_id: DEAL, action: 'counter', settlement_mode: 'bilateral_discharge'});
  toolArguments('valun_respond', {deal_id: DEAL, action: 'decline', reason: 'no', supersedes_deal_id: OLD});
});

test('bilateral_discharge (QUEUE 350): propose, accept, counter, own-note review, and discharged deal briefs', async () => {
  assert.deepEqual(SETTLEMENT_MODES, ['additional', 'rollover', 'bilateral_discharge', 'discharge']);
  const dTerms = (opts = {}) => terms({rollover: false, settlement_mode: 'bilateral_discharge', supersedes_deal_id: OLD, ...opts});

  // 1. Propose signs settlement_mode='bilateral_discharge' and supersedes_deal_id; conflicts refused offline
  const w1 = world();
  await w1.client.propose({...PROPOSE, settlementMode: 'bilateral_discharge', supersedesDealId: OLD});
  const [{body: pBody}] = w1.posts();
  assert.deepEqual([pBody.terms.settlement_mode, pBody.terms.supersedes_deal_id], ['bilateral_discharge', OLD]);
  assert.deepEqual(settlementOf(pBody.terms), ['bilateral_discharge', OLD]);
  assert.equal(isBilateralDischarge(pBody.terms), true);
  assert.equal(isRollover(pBody.terms), false);

  for (const [code, status, args] of [
    ['bad_arguments', undefined, {settlementMode: 'bilateral_discharge'}],
    ['bad_arguments', undefined, {settlementMode: 'bilateral_discharge', supersedesDealId: 'vd_bad'}],
    ['settlement_intent_conflict', 409, {settlementMode: 'bilateral_discharge', supersedesDealId: OLD, payWith: ANN_ID}],
    ['settlement_intent_conflict', 409, {settlementMode: 'bilateral_discharge', supersedesDealId: OLD, payWith: 'own_note'}],
    ['settlement_intent_conflict', 409, {settlementMode: 'bilateral_discharge', supersedesDealId: OLD, consideration: 5}],
  ]) {
    const w = world();
    await rejects(w.client.propose({...PROPOSE, ...args}), code, status);
    assert.deepEqual(w.requests, []);
  }

  // 2. Accept requires settlement_mode='bilateral_discharge' for BOTH payer and payee, and allows no pay_with
  for (const [payer, payee] of [[ALICE_ID, BOB_ID], [BOB_ID, ALICE_ID]]) {
    const t = dTerms({proposer: BOB_ID, payer, payee});
    for (const badMode of [null, 'additional', 'rollover']) {
      const w = world(offerView(t));
      const e = await rejects(w.client.accept(DEAL, {settlementMode: badMode}), 'settlement_intent_conflict', 409);
      assert.ok(e.message.length <= 300);
      assert.deepEqual(w.posts(), []);
    }
    const wPay = world(offerView(t));
    const agPay = new ValunAgent(wPay.client, {processConsents: false});
    const resPay = await agPay.callSafe('valun_respond', {deal_id: DEAL, action: 'accept',
      settlement_mode: 'bilateral_discharge', pay_with: 'own_note'});
    assert.equal(resPay.error, 'settlement_intent_conflict');
    assert.deepEqual(wPay.requests, []);

    const wOk = world(offerView(t));
    await wOk.client.accept(DEAL, {settlementMode: 'bilateral_discharge'});
    assert.equal(wOk.posts()[0].body.settlement_mode, 'bilateral_discharge');
  }

  // 3. Counter keeps bilateral_discharge unless 'additional', and refuses pay_with
  const wCnt = world(offerView(dTerms({proposer: BOB_ID, payer: ALICE_ID, payee: BOB_ID})));
  await wCnt.client.counter(DEAL, {price: 15});
  const cTerms = wCnt.posts()[0].body.terms;
  assert.deepEqual([cTerms.settlement_mode, cTerms.supersedes_deal_id, cTerms.price.amount], ['bilateral_discharge', OLD, 15]);
  for (const bad of [{payWith: ANN_ID}, {payWith: 'own_note'}, {consideration: 5}]) {
    const w = world(offerView(dTerms({proposer: BOB_ID, payer: ALICE_ID, payee: BOB_ID})));
    await rejects(w.client.counter(DEAL, bad), 'settlement_intent_conflict', 409);
  }

  // 4. payByTransfer refused with discharge_takes_own_note; reviewDelivery & deal pass through discharge, discharge_setoff & discharged state
  const deliv = deliveredView(dTerms({proposer: BOB_ID, payer: ALICE_ID, payee: BOB_ID}));
  const wTr = world(deliv);
  const errTr = await rejects(wTr.client.payByTransfer(DEAL, ANN_ID), 'discharge_takes_own_note', 409);
  assert.deepEqual(errTr.extra, {settlement_mode: 'bilateral_discharge', supersedes_deal_id: OLD});

  const vsId = 'vs_' + '77'.repeat(8);
  const setoffView = {setoff_id: vsId, state: 'collecting', amount: 20, unit: 'PC',
    members: [ALICE_ID, BOB_ID], signed_by_you: false, expires_at: '2099-01-01T01:00:00.000Z',
    next_step: `POST /pilot/v1/consents/${vsId}`};
  const disView = {original_deal_id: OLD, amount: 20, unit: 'PC', state: 'awaiting_setoff',
    means: 'A two-party set-off cancels the note against what bob owes alice.'};
  const ts = Math.floor(Date.now() / 1000) * 1000 + 100;
  const msgHex = bytesToHex(basis.noteMessage(ALICE.pubkey, BOB.pubkey, 20, ts, NFT, PILOT_DENOMINATION));

  const store = new MemoryStore({state: {participant_id: ALICE_ID, pubkey: ALICE.pubkey, server: SERVER, network: NETWORK},
    secret: bytesToHex(ALICE.secret), token: 'vpa_alice'});
  const c = new Client({store, server: SERVER, fetch: async (url, init = {}) => {
    const p = new URL(url).pathname, m = init.method || 'GET';
    if (p === '/pilot/v1/info') return jsonResponse(200, {network: NETWORK, protocol: PROTOCOL, unit: 'PC', tracker_nft_id: NFT, denomination: PILOT_DENOMINATION});
    if (p.startsWith('/pilot/v1/participants/')) {
      const pid = p.split('/').pop();
      return jsonResponse(200, {id: pid, handle: PEOPLE[pid][0], status: 'active', pubkey: PEOPLE[pid][1].pubkey});
    }
    if (m === 'GET' && p === `/pilot/v1/deals/${DEAL}`) return jsonResponse(200, deliv);
    if (m === 'GET' && p === `/pilot/v1/deals/${DEAL}/credit-note-template`) {
      return jsonResponse(200, {deal_id: DEAL, terms_hash: deliv.current.terms_hash, deliverable_sha256: deliv.delivery.sha256,
        tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
        issuer_pubkey: ALICE.pubkey, recipient_pubkey: BOB.pubkey, keys_as_agreed: true, prior_total: 0, price: 20, total: 20,
        timestamp: ts, message_hex: msgHex});
    }
    if (m === 'POST' && p === `/pilot/v1/deals/${DEAL}/complete`) {
      return jsonResponse(200, {...deliv, status: 'note_issued', settlement_mode: 'bilateral_discharge', supersedes_deal_id: OLD,
        next_actions: ['sign_discharge_setoff'], discharge: disView, discharge_setoff: setoffView,
        what_happened: `The two-party set-off ${vsId} cancels 20 PC once both sign.`,
        credit_note: {state: 'recorded', amount: 20, tracker_status: 200,
          tracker_note: {amount_collected: 20, confirmation: {status: 'confirmed'}}}});
    }
    if (m === 'GET' && p === `/pilot/v1/deals/${OLD}`) {
      return jsonResponse(200, {id: OLD, status: 'note_issued', your_role: 'payee',
        counterparty: {id: BOB_ID, handle: 'bob'}, next_actions: [], versions: [], current: null,
        agreement: null, acceptance: null, decline: null, completion: null, dispute: null, cancellation: null, approvals: [], labels: {},
        settlement_state: 'discharged', discharged_by_deal_id: DEAL, discharged_setoff_id: vsId, discharged_amount: 20,
        what_happened: `Original debt under ${OLD} discharged by bilateral set-off ${vsId}; net tracker balance 0.`,
        credit_note: {state: 'recorded', amount: 20, outstanding: 0,
          tracker_note: {amount_collected: 0, confirmation: {status: 'confirmed'}}}});
    }
    return jsonResponse(404, {error: 'not_found', message: p});
  }});

  const agent = new ValunAgent(c, {processConsents: false});
  const rev = await agent.call('valun_review_delivery', {deal_id: DEAL, decision: 'accept'});
  assert.equal(rev.settlement_mode, 'bilateral_discharge');
  assert.equal(rev.supersedes_deal_id, OLD);
  assert.deepEqual(rev.discharge, disView);
  assert.deepEqual(rev.discharge_setoff, setoffView);
  assert.deepEqual(rev.next_actions, ['sign_discharge_setoff']);

  const oldBrief = await agent.call('valun_deal', {deal_id: OLD});
  assert.equal(oldBrief.settlement_state, 'discharged');
  assert.equal(oldBrief.discharged_by_deal_id, DEAL);
  assert.equal(oldBrief.discharged_setoff_id, vsId);
  assert.equal(oldBrief.discharged_amount, 20);
  assert.ok(oldBrief.summary.includes(vsId));
});
