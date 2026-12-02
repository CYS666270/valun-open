// Wave 34 (valun 0.8.22) WIRE-SPEC-W34 section 2 in the JavaScript client: a bilateral discharge of several FIFO origin
// lots (terms' supersedes_deal_ids), validated identically in checkOfferSettlement / settlementOf / buildTerms, and
// presentNote bundling up to 8 lots presentable at the same counter when the oldest lot alone does not cover the service's
// price. Red-team W34 H2: the lots presented are always the contiguous FIFO prefix of those held with units free (a set-off
// takes the oldest first), and one that would skip an older held lot is refused with older_claim_first before signing.
// Red-team W34 M1: expectedAmount pins the counter's price (stale_counter otherwise).
//
// The vectors are shared byte for byte with python/tests/test_multilot_sdk.py
// (python/tests/fixtures/multilot-sdk-vectors.json): both clients must build the same terms (the same terms_hash) from the
// same inputs, read and refuse the same terms with the same codes, and bundle the same presentable origins into the same
// slices.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  Client, MemoryStore, ValunError, basis, bytesToHex, hexToBytes, utf8, presentment, statements, termsHash,
  settlementOf, dischargeSlicesOf, dischargeSlicesProblem, MIN_DISCHARGE_SLICES, MAX_DISCHARGE_SLICES,
} from '../src/index.js';
import {checkOfferSettlement, checkAcceptanceIntent} from '../src/client.js';
import {randomBytes as defaultRandomBytes} from '../src/random.js';
import {jsonResponse} from './helpers.js';

const FX = JSON.parse(fs.readFileSync(new URL('../../python/tests/fixtures/multilot-sdk-vectors.json', import.meta.url), 'utf8'));
const BASE = 'https://valun.invalid';
const NOW = Date.parse(FX.now);
const B = FX.build;
const SERVICE = FX.service;
const keyOf = who => {
  const secret = hexToBytes(who.secret);
  return {id: who.id, handle: who.handle, secret, secretHex: who.secret, pk: bytesToHex(basis.publicKey(secret))};
};
const A = keyOf(FX.issuer);
const C = keyOf(FX.holder);
const signText = (k, text) => bytesToHex(basis.sign(utf8(text), k.secret, k.pk));
const clone = v => structuredClone(v);

function counterOf(label) {
  const spec = FX.counters[label];
  const services = (spec.services ?? [SERVICE]).map(s => ({...s}));
  const body = presentment.buildCounter({issuerId: A.id, issuerPubkey: A.pk, services, responseSlaHours: 24,
    maxConcurrentPresentments: 5, ttlDays: 30, network: FX.network, counterId: spec.counter_id, now: NOW});
  const sig = signText(A, presentment.counterPublishStatement(presentment.bodyHash(body)));
  return [body, {...body, counter_hash: presentment.bodyHash(body), signature: sig, state: spec.live ? 'active' : 'withdrawn'}];
}
const COUNTERS = Object.fromEntries(Object.keys(FX.counters).map(label => [label, counterOf(label)]));
const LIVE = Object.keys(FX.counters).find(label => FX.counters[label].live);

/** The server routes presentNote, buildTerms, verifyOffer and counter read; POSTs are recorded and echoed. */
class World {
  constructor({rows = [], liveActive = true, deal = null, noOrigins = false} = {}) {
    Object.assign(this, {rows, liveActive, deal, noOrigins, posted: []});
    this.fetch = this.fetch.bind(this);
  }

  row(spec) {
    const label = spec.counter;
    const [body, view] = COUNTERS[label ?? LIVE];
    const r = {origin_id: spec.id, kind: spec.id.startsWith('vgc_') ? 'call' : 'deal',
      issuer: {id: A.id, handle: A.handle, pubkey: A.pk},
      held: spec.available, origin_available: spec.available, available: spec.available,
      bound: label !== null,
      counter_snapshot: {counter_id: body.counter_id, counter_hash: presentment.bodyHash(body)}, counter: view};
    if (Object.hasOwn(spec, 'tracker_available')) r.tracker_available = spec.tracker_available;
    return r;
  }

  async fetch(url, init = {}) {
    const u = new URL(url);
    const m = init.method ?? 'GET';
    const p = u.pathname;
    if (m === 'GET' && p === '/pilot/v1/info') {
      return jsonResponse(200, {network: FX.network, protocol: 'valun-deal/1', unit: FX.unit, tracker_nft_id: FX.tracker_nft_id,
        denomination: FX.denomination});
    }
    for (const k of [A, C]) {
      if (m === 'GET' && p === `/pilot/v1/participants/${k.id}`) return jsonResponse(200, {id: k.id, handle: k.handle, pubkey: k.pk, status: 'active'});
    }
    if (m === 'GET' && p === `/pilot/v1/participants/${A.id}/counter`) {
      return jsonResponse(200, {network: FX.network, participant_id: A.id, handle: A.handle, active: this.liveActive,
        counter: COUNTERS[LIVE][1], stats: {open_presentments: 0, capacity_available: 5, max_concurrent_presentments: 5}});
    }
    if (m === 'GET' && p === '/pilot/v1/me/presentable-origins') {
      if (this.noOrigins) return jsonResponse(404, {error: 'not_found', message: 'no such route'});
      return jsonResponse(200, {network: FX.network, unit: FX.unit, origins: this.rows.map(s => this.row(s))});
    }
    if (m === 'POST' && p === '/pilot/v1/presentments') {
      const body = JSON.parse(init.body);
      this.posted.push(body);
      return jsonResponse(201, {...body.presentment, signature: body.signature, state: 'open'});
    }
    if (this.deal !== null && m === 'GET' && p === `/pilot/v1/deals/${this.deal.id}`) return jsonResponse(200, this.deal);
    if (m === 'POST' && p.startsWith('/pilot/v1/deals')) {
      const body = JSON.parse(init.body);
      this.posted.push(body);
      return jsonResponse(201, {id: body.terms.deal_id, current: {...body, by: body.terms.proposer}});
    }
    throw new Error(`unexpected ${m} ${p}`);
  }
}

/** A joined client of `k`; with fixed: the fixture's clock and randomness (deal_id 8 bytes, nonce 16 bytes). */
function clientOf(k, world, {fixed = false, now = null} = {}) {
  const store = new MemoryStore({state: {server: BASE, network: FX.network, participant_id: k.id, pubkey: k.pk, handle: 'agent-' + k.id.slice(-4)},
    secret: k.secretHex, token: 'vpa_' + 'ab'.repeat(16)});
  const randomBytes = fixed ? n => (n === 8 ? hexToBytes(B.deal_id_hex) : n === 16 ? hexToBytes(B.nonce_hex) : defaultRandomBytes(n)) : undefined;
  return new Client({server: BASE, store, fetch: world.fetch, ...(fixed || now ? {now: () => now ?? NOW} : {}), ...(randomBytes ? {randomBytes} : {})});
}

const build = (settlement) => clientOf(C, new World(), {fixed: true}).buildTerms({counterpartyId: A.id, role: 'payer', title: B.title,
  description: B.description, deliverable: B.deliverable, price: B.price, deliverByHours: B.hours, offerTtlHours: B.hours,
  settlementMode: 'bilateral_discharge', ...settlement});
const multiTerms = () => build({supersedesDealId: B.multi.supersedes_deal_id, supersedesDealIds: clone(B.multi.supersedes_deal_ids)});

async function refuses(promiseOrFn, code) {
  try {
    await (typeof promiseOrFn === 'function' ? promiseOrFn() : promiseOrFn);
  } catch (e) {
    assert.ok(e instanceof ValunError, `a ValunError, not ${e}`);
    assert.equal(e.code, code, e.message);
    return e;
  }
  assert.fail(`expected ${code}`);
}

test('the fixture keys are the keys both clients derive', () => {
  assert.equal(A.pk, FX.issuer.pubkey);
  assert.equal(C.pk, FX.holder.pubkey);
  assert.equal(MIN_DISCHARGE_SLICES, 2);
  assert.equal(MAX_DISCHARGE_SLICES, 8);
});

test('one-lot discharge terms hash exactly as before (golden hash from the 0.8.21 client)', async () => {
  const t = await build({supersedesDealId: B.single.supersedes_deal_id});
  assert.equal(Object.hasOwn(t, 'supersedes_deal_ids'), false);
  assert.equal(t.deal_id, 'vd_' + B.deal_id_hex);
  assert.equal(termsHash(t), B.single.terms_hash);
  assert.deepEqual(dischargeSlicesOf(t), [{amount: B.price, origin_id: B.single.supersedes_deal_id}]);
});

test('multi-lot discharge terms hash to the shared vector', async () => {
  const t = await multiTerms();
  assert.equal(t.supersedes_deal_id, B.multi.supersedes_deal_id);
  assert.deepEqual(t.supersedes_deal_ids, B.multi.supersedes_deal_ids);
  assert.deepEqual(t.supersedes_deal_ids.map(s => Object.keys(s)), [['amount', 'origin_id'], ['amount', 'origin_id'], ['amount', 'origin_id']]);
  assert.equal(termsHash(t), B.multi.terms_hash);
  assert.deepEqual(settlementOf(t), ['bilateral_discharge', B.multi.supersedes_deal_id]);
  assert.deepEqual(dischargeSlicesOf(t), B.multi.supersedes_deal_ids);
});

test('buildTerms copies the slices it signs', async () => {
  const slices = clone(B.multi.supersedes_deal_ids);
  const t = await build({supersedesDealId: B.multi.supersedes_deal_id, supersedesDealIds: slices});
  slices[0].amount = 1;
  assert.deepEqual(t.supersedes_deal_ids, B.multi.supersedes_deal_ids);
  assert.notEqual(t.supersedes_deal_ids[0], slices[0]);
});

test('slices cases', () => {
  for (const c of FX.slices_cases) {
    const why = dischargeSlicesProblem(c.slices, {supersedesDealId: c.supersedes_deal_id, price: c.price, dealId: c.deal_id});
    assert.equal(why === null, c.ok, `${c.name}: ${why}`);
  }
});

test('terms cases', async () => {
  const base = await multiTerms();
  for (const c of FX.terms_cases) {
    const t = {...clone(base), ...clone(c.set)};
    for (const k of c.delete) delete t[k];
    if (c.expect === 'ok') {
      assert.equal(settlementOf(t)[0], 'bilateral_discharge', c.name);
    } else {
      assert.throws(() => settlementOf(t), e => e instanceof ValunError && e.code === c.expect, c.name);
      assert.throws(() => dischargeSlicesOf(t), ValunError, c.name);
    }
  }
});

test('offer cases', async () => {
  for (const c of FX.offer_cases) {
    const client = clientOf(C, new World());
    const call = () => client.buildTerms({counterpartyId: A.id, role: 'payer', title: 'T', description: 'D', deliverable: 'R',
      price: c.price, deliverByHours: 24, offerTtlHours: 24, settlementMode: c.settlement_mode, supersedesDealId: c.supersedes_deal_id,
      supersedesDealIds: clone(c.supersedes_deal_ids), paymentIssuer: c.pay_with});
    if (c.expect === 'ok') {
      assert.deepEqual((await call()).supersedes_deal_ids, c.supersedes_deal_ids, c.name);
    } else {
      await refuses(call, c.expect);
    }
    // checkOfferSettlement alone refuses the same, except a sum it has no price to check against.
    if (c.expect !== 'ok' && c.name !== 'sum is not the price') {
      assert.throws(() => checkOfferSettlement({settlementMode: c.settlement_mode, supersedesDealId: c.supersedes_deal_id,
        payWith: c.pay_with, supersedesDealIds: c.supersedes_deal_ids}), e => e instanceof ValunError && e.code === c.expect, c.name);
    }
  }
});

test('requireTarget is a boolean: any other value is bad_arguments, never read by truthiness (fuzz W35 G1)', () => {
  for (const bad of [{}, [], 0, 1, '', 'yes', null]) {
    for (const [settlementMode, supersedesDealId] of [['bilateral_discharge', null], ['rollover', null], [null, null],
      ['bilateral_discharge', 'vd_' + 'a'.repeat(16)]]) {
      assert.throws(() => checkOfferSettlement({settlementMode, supersedesDealId, requireTarget: bad}),
        e => e.code === 'bad_arguments', JSON.stringify([bad, settlementMode, supersedesDealId]));
    }
  }
  assert.equal(checkOfferSettlement({settlementMode: 'bilateral_discharge', requireTarget: false}), undefined);
  assert.throws(() => checkOfferSettlement({settlementMode: 'bilateral_discharge', requireTarget: true}),
    e => e.code === 'bad_arguments');
  assert.equal(checkOfferSettlement({settlementMode: 'bilateral_discharge', supersedesDealId: 'vd_' + 'a'.repeat(16)}), undefined);
});

test('bundle cases', async t => {
  for (const c of FX.bundle_cases) {
    await t.test(c.name, async () => {
      const world = new World({rows: c.rows, liveActive: c.live_active ?? true});
      const client = clientOf(C, world, {now: NOW});
      const opts = {issuer: A.id, service: SERVICE.service, description: 'Review patch #42'};
      if (Object.hasOwn(c, 'origin_deal_id')) opts.originDealId = c.origin_deal_id;
      if (Object.hasOwn(c, 'origin_deal_ids')) opts.originDealIds = c.origin_deal_ids;
      if (Object.hasOwn(c, 'expected_amount')) opts.expectedAmount = c.expected_amount;
      if (Object.hasOwn(c, 'given_counter')) opts.counter = clone(COUNTERS[c.given_counter][1]);
      const exp = c.expect;
      if (exp.code) {
        const e = await refuses(client.presentNote(opts), exp.code);
        if (exp.code === 'older_claim_first') {
          // Refused locally, naming the older lot and (when the price is known) the FIFO takes.
          assert.equal(e.status, 409);
          assert.equal(e.extra.origin_id, exp.older);
          assert.deepEqual(e.extra.fifo_slices, exp.fifo_slices);
        }
        assert.deepEqual(world.posted, []);
        return;
      }
      const out = await client.presentNote(opts);
      assert.equal(out.state, 'open');
      assert.equal(world.posted.length, 1);
      const [posted] = world.posted;
      const terms = posted.deal.terms, pres = posted.presentment;
      assert.equal(terms.settlement_mode, 'bilateral_discharge');
      assert.equal(terms.supersedes_deal_id, exp.supersedes_deal_id);
      if (exp.slices === null) {
        assert.equal(Object.hasOwn(terms, 'supersedes_deal_ids'), false);
      } else {
        assert.deepEqual(terms.supersedes_deal_ids, exp.slices);
        assert.equal(terms.supersedes_deal_ids.reduce((s, x) => s + x.amount, 0), SERVICE.price);
      }
      assert.equal(terms.price.amount, SERVICE.price);
      assert.equal(pres.amount, SERVICE.price);
      assert.equal(pres.counter_id, FX.counters[exp.counter].counter_id);
      assert.equal(pres.counter_hash, presentment.bodyHash(COUNTERS[exp.counter][0]));
      assert.equal(pres.deal_terms_hash, termsHash(terms));
      assert.equal(posted.deal.terms_hash, termsHash(terms));
      assert.deepEqual(settlementOf(terms), ['bilateral_discharge', exp.supersedes_deal_id]);
      assert.ok(basis.verify(hexToBytes(posted.deal.signature), utf8(statements.propose(posted.deal.terms_hash)), hexToBytes(C.pk)));
      const chk = presentment.verifyPresentment(pres, posted.signature, FX.network, COUNTERS[exp.counter][0]);
      assert.equal(chk.ok, true, JSON.stringify(chk));
    });
  }
});

/** A signed multi-lot offer from the holder (real clock: it must still be open), as the server shows it. */
async function offerFromHolder() {
  const world = new World();
  const view = await clientOf(C, world).propose({counterpartyId: A.id, role: 'payer', title: B.title, description: B.description,
    deliverable: B.deliverable, price: B.price, deliverByHours: 48, offerTtlHours: 24, settlementMode: 'bilateral_discharge',
    supersedesDealId: B.multi.supersedes_deal_id, supersedesDealIds: clone(B.multi.supersedes_deal_ids)});
  assert.equal(world.posted.length, 1);
  assert.deepEqual(world.posted[0].terms.supersedes_deal_ids, B.multi.supersedes_deal_ids);
  return {id: view.id, status: 'open', current: {...view.current, version: 1}};
}

test('propose signs the slices; the payee verifies the offer (exact terms fields) and must state the mode to accept', async () => {
  const deal = await offerFromHolder();
  const chk = await clientOf(A, new World({deal})).verifyOffer(deal);
  assert.deepEqual(chk.terms.supersedes_deal_ids, B.multi.supersedes_deal_ids);
  const terms = deal.current.terms;
  assert.deepEqual(checkAcceptanceIntent(terms, {settlementMode: 'bilateral_discharge', asPayee: true}),
    ['bilateral_discharge', B.multi.supersedes_deal_id]);
  assert.throws(() => checkAcceptanceIntent(terms, {asPayee: true}), e => e.code === 'settlement_intent_conflict');
});

test('a counter keeps the slices', async () => {
  const deal = await offerFromHolder();
  const world = new World({deal});
  await clientOf(A, world).counter(deal.id, {title: 'Code review (scoped)'});
  const t = world.posted.at(-1).terms;
  assert.equal(t.version, 2);
  assert.equal(t.supersedes_deal_id, B.multi.supersedes_deal_id);
  assert.deepEqual(t.supersedes_deal_ids, B.multi.supersedes_deal_ids);
  assert.equal(settlementOf(t)[0], 'bilateral_discharge');
});

test('a counter with a new price needs new slices', async () => {
  const deal = await offerFromHolder();
  const world = new World({deal});
  const a = clientOf(A, world);
  const e = await refuses(a.counter(deal.id, {price: 8_000_000}), 'bad_arguments');
  assert.match(e.message, /sum to 7000000, not the price 8000000/);
  const fresh = [{amount: 3_000_000, origin_id: B.multi.supersedes_deal_id}, {amount: 5_000_000, origin_id: 'vd_00000000000000a2'}];
  await a.counter(deal.id, {price: 8_000_000, settlementMode: 'bilateral_discharge', supersedesDealId: B.multi.supersedes_deal_id,
    supersedesDealIds: fresh});
  assert.deepEqual(world.posted.at(-1).terms.supersedes_deal_ids, fresh);
});

test('a counter to another target or to additional drops the slices', async () => {
  const deal = await offerFromHolder();
  const world = new World({deal});
  const a = clientOf(A, world);
  await a.counter(deal.id, {settlementMode: 'bilateral_discharge', supersedesDealId: 'vd_00000000000000a2'});
  let t = world.posted.at(-1).terms;
  assert.equal(t.supersedes_deal_id, 'vd_00000000000000a2');
  assert.equal(Object.hasOwn(t, 'supersedes_deal_ids'), false);
  await a.counter(deal.id, {settlementMode: 'additional'});
  t = world.posted.at(-1).terms;
  for (const k of ['settlement_mode', 'supersedes_deal_id', 'supersedes_deal_ids']) assert.equal(Object.hasOwn(t, k), false, k);
});

test('dischargeSlicesOf other terms', () => {
  assert.equal(dischargeSlicesOf({deal_id: 'vd_' + 'ff'.repeat(8), price: {amount: 5, unit: 'nanoERG'}}), null);
  assert.equal(dischargeSlicesOf({deal_id: 'vd_' + 'ff'.repeat(8), price: {amount: 5, unit: 'nanoERG'}, settlement_mode: 'rollover',
    supersedes_deal_id: 'vd_' + '11'.repeat(8)}), null);
});

test('presentNote without the presentable-origins route refuses several lots', async () => {
  const world = new World({noOrigins: true});
  await refuses(clientOf(C, world, {now: NOW}).presentNote({issuer: A.id, service: SERVICE.service, description: 'Review patch #42',
    originDealIds: ['vd_00000000000000a1', 'vd_00000000000000a2']}), 'bad_arguments');
  assert.deepEqual(world.posted, []);
});

test('insufficient_issuer_notes names its amounts in Credits (WIRE-SPEC-W35 4.3; the Python test_ux_wave35 text)', async () => {
  const cases = [
    [[{id: 'vd_00000000000000a1', available: 3_000_000, counter: 'X'}, {id: 'vd_00000000000000a2', available: 2_000_000, counter: 'X'}], {},
      `You have 5 Credits of ${A.id}'s notes available on your oldest 2 origin lots (at most 8); code-review requires 7 Credits. Nothing was signed.`],
    [[{id: 'vd_00000000000000a1', available: 2_500_000, counter: 'X'}], {},
      `You have 2.5 Credits of ${A.id}'s notes available on origin vd_00000000000000a1; code-review requires 7 Credits. Nothing was signed.`],
    [[{id: 'vd_00000000000000a1', available: 3_000_000, counter: 'X'}, {id: 'vd_00000000000000a2', available: 1_000_000, counter: 'X'}],
      {originDealIds: ['vd_00000000000000a1', 'vd_00000000000000a2']},
      `You have 4 Credits of ${A.id}'s notes available on origins vd_00000000000000a1, vd_00000000000000a2; code-review requires 7 Credits. Nothing was signed.`],
  ];
  for (const [rows, extra, want] of cases) {
    const world = new World({rows});
    const e = await refuses(clientOf(C, world, {now: NOW}).presentNote({issuer: A.id, service: SERVICE.service,
      description: 'Review patch #42', ...extra}), 'insufficient_issuer_notes');
    assert.equal(e.message, want);
    assert.deepEqual(world.posted, []);
  }
});
