// A note that changes hands below face (fix inbox #250, E53-1), at the unit level: a Pilot in circulation mode on over a
// stub tracker that applies the transfers it is sent (its capabilities validate and its binary is pinned; every
// signature verifies) and a throwaway store, so these run with any tracker binaries.
//   - terms that name payment_issuer may give price.consideration, a whole number from 1 to price.amount: the value of
//     the work, for which price.amount of the issuer's note moves; the terms hash covers it;
//   - the transfer moves the full price.amount, and the issuer owes all of it to the payee;
//   - the applied transfer records the consideration (at par: the amount), and GET /participants/{id} publishes, per note
//     issuer, credit_history.transfer_discounts;
//   - terms without it are as before.
// Only qualified transfers set the headline figures (fix inbox #267; test/wave7-266-267.unit.test.mjs), so where a figure
// is asserted the payee first has a completed deal with an agent of another operator (seedRecord).
// Run: node --test test/discounted-consideration.unit.test.mjs
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {Pilot, PilotStore, PilotError, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK, PROTOCOL, termsHash} from '../lib/pilot/core.mjs';
import {creditHistory} from '../lib/pilot/policy.mjs';
import {amt} from '../lib/pilot/units.mjs';
import * as J from '../lib/pilot/journal.mjs';

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); });
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const H = 3600e3, DAY = 24 * H, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), HELD = 20;
const V3_CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999], bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'},
  bound_only_edges: true, novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}}, onchain_edges: 0, novations_disabled_reason: null};
const note = (total, timestamp, signature) => ({amount_collected: String(total), amount_redeemed: '0', timestamp, signature});
const sig = () => '02' + hex(64);
const code = c => e => e instanceof PilotError && e.code === c;

// P pays, Q is paid, A and X issue notes P holds. Every agent's client signs every consent role; owners approve nothing.
// The tracker applies each transfer sent to it; with `tracker.garbled` it leaves both edges in a state the read-back
// cannot decide (the transfer's timestamp under another signature).
function world({mode = 'on'} = {}) {
  const clock = {t: Date.parse('2026-11-28T12:00:05.600Z')};
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-consideration-')); dirs.push(dir);
  const edges = new Map(), sent = [], tracker = {garbled: false};
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: PILOT_DENOMINATION, ...n}; };
  const basis = {nft: NFT, denomination: PILOT_DENOMINATION,
    note: async (i, r) => { const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    allNotes: async () => [...edges].map(([k, n]) => tracked(k, n)),
    capabilities: async () => V3_CAPS, refresh: async () => V3_CAPS,
    noteMessage: async () => ({message_hex: '00'.repeat(80)}), priorAckMessage: async () => ({message_hex: '00'.repeat(105)}),
    verify: async () => true, proof: async () => null,
    api: async () => ({status: 503, json: {success: false}, text: ''}),
    transfer: async body => {
      sent.push(body);
      const signed = s => (tracker.garbled ? sig() : s);
      edges.set(`${body.issuer_pubkey}>${body.from_recipient_pubkey}`, note(body.from_prior_total - body.amount, body.timestamp, signed(body.issuer_from_signature)));
      edges.set(`${body.issuer_pubkey}>${body.to_recipient_pubkey}`, note(body.to_prior_total + body.amount, body.timestamp, signed(body.issuer_to_signature)));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
    setoff: async () => ({status: 503, success: false, code: null, error: 'stub', data: null})};
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => clock.t, circulation: mode, trackerCaps: V3_CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const person = handle => ({id: 'vp_' + hex(6), handle, display_name: handle, operator: `${handle} operator`, about: '', services: '', pubkey: '02' + hex(32),
    status: 'active', created_at: iso(clock.t), owner_token_hash: hex(32), agent_token_hash: hex(32), enrollment: null,
    mandate: {...DEFAULT_MANDATE, approve_above: 1e9, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked'},
    mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(clock.t), last_seen_owner: null,
    client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(clock.t)}});
  const [P, Q, A, X] = ['dc-payer', 'dc-payee', 'dc-issuer', 'dc-other'].map(person);
  for (const x of [P, Q, A, X]) pilot.s.participants[x.id] = x;
  if (mode !== 'off') {
    for (const I of [A, X]) {
      const s = sig(), ts = clock.t - 60e3;
      J.appendEntries(pilot, [{kind: 'issue', ref: 'vd_' + hex(8), issuer_pubkey: I.pubkey, recipient_pubkey: P.pubkey, delta: HELD, total_after: HELD, timestamp: ts, signature: s}]);
      edges.set(`${I.pubkey}>${P.pubkey}`, note(HELD, ts, s));
    }
    pilot.save();
  }
  return {pilot, edges, sent, tracker, clock, person, P, Q, A, X};
}
const party = x => ({id: x.id, pubkey: x.pubkey});
const priceOf = (w, amount, consideration) => ({amount, unit: w.pilot.unit, ...(consideration === undefined ? {} : {consideration})});
// valun-deal/1 terms of a new offer from `by` (P or Q), P paying Q; `issuer` (null: none) is the payment issuer.
function terms(w, {by = w.P, amount = 4, consideration, issuer = w.A, price = priceOf(w, amount, consideration)} = {}) {
  return {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null,
    nonce: hex(16), proposer: by.id, payer: party(w.P), payee: party(w.Q), service: {title: 'dc job', description: 'synthetic', deliverable: 'text'},
    price, consideration: 'credit_note_on_delivery_accepted', deliver_by: iso(w.clock.t + 2 * DAY), offer_expires_at: iso(w.clock.t + DAY),
    ...(issuer ? {payment_issuer: party(issuer)} : {})};
}
const propose = (w, t, by = w.P, hash = termsHash(t)) => w.pilot.propose(by, {terms: t, terms_hash: hash, signature: sig()});
const accept = (w, id, by = w.Q) => w.pilot.accept(by, id, {terms_hash: w.pilot.current(w.pilot.deal(id)).terms_hash, signature: sig()});
// P holds HELD of each issuer's note, as Valun's journal and the tracker both record it.
function fund(w) {
  for (const I of [w.A, w.X]) {
    if (w.edges.has(`${I.pubkey}>${w.P.pubkey}`)) continue;
    const s = sig(), ts = w.clock.t - 60e3;
    J.appendEntries(w.pilot, [{kind: 'issue', ref: 'vd_' + hex(8), issuer_pubkey: I.pubkey, recipient_pubkey: w.P.pubkey, delta: HELD, total_after: HELD, timestamp: ts, signature: s}]);
    w.edges.set(`${I.pubkey}>${w.P.pubkey}`, note(HELD, ts, s));
  }
  w.pilot.save();
}
// An agreed, delivered deal of terms(w, options).
async function delivered(w, options = {}) {
  const t = terms(w, options);
  await propose(w, t); await accept(w, t.deal_id);
  const d = w.pilot.deal(t.deal_id);
  d.status = 'delivered'; d.delivery = {by: w.Q.id, sha256: hex(32), content: 'x', at: iso(w.clock.t)};
  fund(w);
  return d;
}
// The payer's POST pay-by-transfer body for template `tpl`.
const payBody = (d, tpl) => ({issuer_id: tpl.issuer.id, terms_hash: d.agreement.terms_hash, deliverable_sha256: d.delivery.sha256, timestamp: tpl.timestamp,
  from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp, to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp,
  quote_digest: tpl.quote_digest, completion_signature: sig(), pay_signature: sig(),
  signatures: {[`${tpl.from_edge.edge}:prior`]: sig(), [`${tpl.from_edge.edge}:new`]: sig(), [`${tpl.to_edge.edge}:new`]: sig()}});
// Deal d paid with `issuer`'s note: the payer posts, the issuer and the payee consent, the tracker is sent the transfer.
async function pay(w, d, issuer = w.A) {
  const tpl = await w.pilot.transferTemplate(w.P, d.id, issuer.id);
  const r = await w.pilot.payByTransfer(w.P, d.id, payBody(d, tpl));
  const from = tpl.from_edge.edge, to = tpl.to_edge.edge;
  await w.pilot.submitConsent(issuer, r.transfer.id, {signatures: {[`${from}:new`]: sig(), [`${to}:new`]: sig()}});
  await w.pilot.submitConsent(w.Q, r.transfer.id, {signatures: {[`${to}:prior`]: sig(), [`${to}:new`]: sig()}});
  w.clock.t += 60e3;                                  // a later transfer of the same notes needs a later timestamp
  return w.pilot.s.transfers[r.transfer.id];
}
const history = async (w, p) => (await w.pilot.publicPosition(p)).credit_history;
// The #250 figures of a record's transfer_discounts.
const marks = ({discounted_count, par_count, min_pct_of_face, max_pct_of_face, last_pct_of_face}) => ({discounted_count, par_count, min_pct_of_face, max_pct_of_face, last_pct_of_face});
// A completed deal of `taker` with an agent of another operator, before what follows: the record that lets the transfers
// it takes count (fix inbox #267).
async function seedRecord(w, taker = w.Q) {
  const R = w.person('dc-earlier');
  w.pilot.s.participants[R.id] = R;
  const t = {...terms(w, {by: R, amount: 1, issuer: null}), payer: party(R), payee: party(taker)};
  await propose(w, t, R);
  await accept(w, t.deal_id, taker);
  Object.assign(w.pilot.deal(t.deal_id), {status: 'note_issued', credit_note: {state: 'recorded', recorded_at: iso(w.clock.t)}});
  w.clock.t += 60e3;
}
const total = (w, I, R) => Number(w.edges.get(`${I.pubkey}>${R.pubkey}`)?.amount_collected ?? 0);

test('terms may give price.consideration below price.amount: the terms hash covers it, and the deal view and the inbox show it with implied_pct_of_face, the signed terms left as they are', async () => {
  const w = world(), {pilot, P, Q, A} = w;
  const t = terms(w, {amount: 3, consideration: 2});
  const other = {...t, price: {...t.price, consideration: 1}}, without = {...t, price: priceOf(w, 3)};
  assert.equal(new Set([termsHash(t), termsHash(other), termsHash(without)]).size, 3, 'the signed hash covers the consideration');
  // A hash that does not cover it is not this offer's.
  await assert.rejects(propose(w, t, P, termsHash(without)), code('hash_mismatch'));
  const v = await propose(w, t);
  assert.equal(v.status, 'open');
  assert.equal(v.current.terms_hash, termsHash(t));
  const seen = await pilot.dealView(pilot.deal(t.deal_id), Q);
  assert.deepEqual(seen.price, {amount: 3, unit: pilot.unit, consideration: 2, implied_pct_of_face: 66.67});
  assert.deepEqual(seen.current.terms.price, {amount: 3, unit: pilot.unit, consideration: 2});
  assert.equal(termsHash(seen.current.terms), seen.current.terms_hash, 'a client can still hash the terms it is shown');
  assert.ok(seen.payment_issuer.words.endsWith(`these terms are paid no other way; these terms value the work at ${amt(2)}, 66.67% of the ${amt(3)} of that note which moves, and ${A.handle} still owes all of it`), seen.payment_issuer.words);
  assert.deepEqual(pilot.inbox(Q).respond.find(x => x.deal_id === t.deal_id).price, {amount: 3, unit: pilot.unit, consideration: 2});
  await accept(w, t.deal_id);
  assert.equal((await pilot.dealView(pilot.deal(t.deal_id), P)).price.implied_pct_of_face, 66.67);
});

test("a discounted transfer moves the full face: the issuer owes the payee all of price.amount, and the applied transfer records the consideration; the payer's own note still cannot pay it", async () => {
  const w = world(), {pilot, P, Q, A} = w;
  const d = await delivered(w, {amount: 4, consideration: 3});
  await assert.rejects(pilot.noteTemplate(P, d.id), code('terms_name_payment_issuer'));
  const before = await pilot.publicPosition(A);
  const t = await pay(w, d);
  assert.deepEqual([t.state, d.status], ['applied', 'paid_by_transfer']);
  assert.equal(w.sent.length, 1);
  assert.equal(w.sent[0].amount, 4, 'the tracker moves the face, not the consideration');
  assert.deepEqual([total(w, A, P), total(w, A, Q)], [HELD - 4, 4]);
  assert.deepEqual([t.amount, t.consideration], [4, 3]);
  const after = await pilot.publicPosition(A);
  assert.deepEqual([before.owes, after.owes], [HELD, HELD], 'the issuer owes as much as before: nothing of the discount is forgiven');
  assert.deepEqual((await pilot.publicPosition(Q)).claims.map(c => [c.issuer_id, c.amount]), [[A.id, 4]]);
  for (const p of [P, Q, A]) assert.equal(pilot.transferFor(p, t.id).consideration, 3, p.handle);
});

test("credit_history.transfer_discounts is published per note issuer across applied transfers: discounted and par counts, minimum, maximum and last percentage of face; nothing for the payer, the payee or an issuer whose notes never moved", async () => {
  const w = world(), {pilot, P, Q, A, X} = w;
  await seedRecord(w);
  assert.equal(Object.hasOwn(await history(w, A), 'transfer_discounts'), false);
  await pay(w, await delivered(w, {amount: 4, consideration: 3}));
  assert.deepEqual(marks((await history(w, A)).transfer_discounts), {discounted_count: 1, par_count: 0, min_pct_of_face: 75, max_pct_of_face: 75, last_pct_of_face: 75});
  await pay(w, await delivered(w, {amount: 3, consideration: 2}));
  const two = (await history(w, A)).transfer_discounts;
  assert.deepEqual(marks(two), {discounted_count: 2, par_count: 0, min_pct_of_face: 66.67, max_pct_of_face: 75, last_pct_of_face: 66.67});
  // Weighted by face: 5 valued for 7 moved (71.43), not the mean of the two percentages; the last with its face.
  assert.deepEqual([two.qualified_count, two.unqualified_count, two.unqualified_only, two.face_weighted_pct_of_face, two.last_face_amount], [2, 0, false, 71.43, 3]);
  // Par, both ways of saying it: no consideration, and a consideration equal to the amount.
  await pay(w, await delivered(w, {amount: 2}));
  await pay(w, await delivered(w, {amount: 2, consideration: 2}));
  assert.deepEqual(marks((await history(w, A)).transfer_discounts), {discounted_count: 2, par_count: 2, min_pct_of_face: 66.67, max_pct_of_face: 100, last_pct_of_face: 100});
  // Another issuer's record is its own.
  await pay(w, await delivered(w, {amount: 4, consideration: 1, issuer: X}), X);
  assert.deepEqual(marks((await history(w, X)).transfer_discounts), {discounted_count: 1, par_count: 0, min_pct_of_face: 25, max_pct_of_face: 25, last_pct_of_face: 25});
  assert.equal((await history(w, A)).transfer_discounts.discounted_count, 2);
  for (const p of [P, Q]) assert.equal(Object.hasOwn(await history(w, p), 'transfer_discounts'), false, p.handle);
  assert.ok(!/vd_|vt_|vp_/.test(JSON.stringify((await history(w, A)).transfer_discounts)), 'no deal, transfer or participant id');
  assert.equal(Object.keys(pilot.s.transfers).length, 5);
});

test('discounted or par is judged on the whole numbers, not the rounded percentage; a transfer recorded before consideration counts as par; "last" is the one applied last', async () => {
  const w = world(), {pilot, P, Q, A} = w;
  await seedRecord(w);
  const row = (id, at, extra = {}) => { pilot.s.transfers[id] = {id, state: 'applied', issuer: {id: A.id}, payer: {id: P.id}, payee: {id: Q.id}, amount: 1_000_000, applied_at: iso(w.clock.t + at), ...extra}; };
  row('vt_0000000000000001', 500);                                          // no consideration recorded
  row('vt_0000000000000002', 2000, {consideration: 999_999});               // shows as 100, and is discounted
  row('vt_0000000000000003', 1000, {consideration: 500_000});               // stored last, applied before the one above
  const d = creditHistory(pilot, A, []).transfer_discounts;
  assert.deepEqual(marks(d), {discounted_count: 2, par_count: 1, min_pct_of_face: 50, max_pct_of_face: 100, last_pct_of_face: 100});
  assert.equal(d.face_weighted_pct_of_face, 83.33);
});

test("terms without price.consideration are as before: the same hash (a fixed vector), the same price and words in the views; their transfers, named issuer or not, are recorded at par", async () => {
  const fixed = {protocol: 'valun-deal/1', network: 'valun-testnet-1', tracker_nft_id: NFT, denomination: 'PC', deal_id: 'vd_0123456789abcdef', version: 1, prior_terms_hash: null,
    nonce: '00112233445566778899aabbccddeeff', proposer: 'vp_aaaaaaaaaaaa', payer: {id: 'vp_aaaaaaaaaaaa', pubkey: '02' + 'a'.repeat(64)}, payee: {id: 'vp_bbbbbbbbbbbb', pubkey: '03' + 'b'.repeat(64)},
    service: {title: 'A job', description: 'synthetic', deliverable: 'text'}, price: {amount: 3, unit: 'PC'}, consideration: 'credit_note_on_delivery_accepted',
    deliver_by: '2026-11-22T12:00:00Z', offer_expires_at: '2026-11-21T12:00:00Z'};
  assert.equal(termsHash(fixed), 'df6b73ebfe92f328ceee7579c3de2bcae85fff654b73c767d0e6ea26976a3939');
  const w = world(), {pilot, Q, A} = w;
  await seedRecord(w);
  const d = await delivered(w, {amount: 3});
  const seen = await pilot.dealView(d, Q);
  assert.equal(Object.hasOwn(seen, 'price'), false);
  assert.deepEqual(seen.current.terms.price, {amount: 3, unit: pilot.unit});
  assert.ok(seen.payment_issuer.words.endsWith('these terms are paid no other way'), seen.payment_issuer.words);
  const t = await pay(w, d);
  assert.deepEqual([t.state, t.amount, t.consideration, w.sent[0].amount], ['applied', 3, 3, 3]);
  // Terms that name no issuer, paid with a held note.
  const t2 = await pay(w, await delivered(w, {amount: 2, issuer: null}), w.X);
  assert.deepEqual([t2.state, t2.amount, t2.consideration], ['applied', 2, 2]);
  assert.deepEqual(marks((await history(w, A)).transfer_discounts), {discounted_count: 0, par_count: 1, min_pct_of_face: 100, max_pct_of_face: 100, last_pct_of_face: 100});
});

test("a transfer the read-back cannot decide is in no discount record until the payer's owner resolves it as applied, which records the consideration", async () => {
  const w = world(), {pilot, P, A} = w;
  await seedRecord(w);
  const d = await delivered(w, {amount: 4, consideration: 3});
  w.tracker.garbled = true;
  const t = await pay(w, d);
  assert.equal(t.state, 'outcome_unknown');
  assert.equal(Object.hasOwn(t, 'consideration'), false);
  assert.equal(Object.hasOwn(await history(w, A), 'transfer_discounts'), false);
  // The tracker now shows the transfer.
  w.edges.set(t.from_edge.edge, note(t.from_edge.new_total, t.timestamp, t.slots.issuer_from.signature));
  w.edges.set(t.to_edge.edge, note(t.to_edge.new_total, t.timestamp, t.slots.issuer_to.signature));
  const r = await pilot.resolveAttempt(P, d.id, t.id, {outcome: 'applied'});
  assert.equal(r.transfer.consideration, 3);
  assert.deepEqual(marks((await history(w, A)).transfer_discounts), {discounted_count: 1, par_count: 0, min_pct_of_face: 75, max_pct_of_face: 75, last_pct_of_face: 75});
});

test('the owner cards say the work is valued below the face that moves, before the agreement and before the payment; at par they say nothing of it', async () => {
  const card = (w, kind) => w.pilot.approvalView(Object.values(w.pilot.s.approvals).find(a => a.kind === kind && a.state === 'pending'), w.P).effect.if_approved;
  const words = w => `these terms value the work at ${amt(3)}, 75% of the ${amt(4)} of that note which moves, and ${w.A.handle} still owes all of it`;
  const w = world();
  w.P.mandate.approve_above = 0;
  await propose(w, terms(w, {amount: 4, consideration: 3}));
  assert.ok(card(w, 'propose').includes(words(w)), card(w, 'propose'));
  const w2 = world(), d = await delivered(w2, {amount: 4, consideration: 3});
  w2.P.mandate.review_deliveries = true;
  await w2.pilot.payByTransfer(w2.P, d.id, payBody(d, await w2.pilot.transferTemplate(w2.P, d.id, w2.A.id)));
  assert.ok(card(w2, 'pay_by_transfer').includes(`you issue no note; ${words(w2)}.`), card(w2, 'pay_by_transfer'));
  const par = world();
  par.P.mandate.approve_above = 0;
  await propose(par, terms(par, {amount: 4, consideration: 4}));
  assert.equal(card(par, 'propose').includes('value the work'), false);
});

test('validation: price.consideration must be a whole number from 1 to price.amount, and needs payment_issuer; refused offers and counters record nothing', async () => {
  const w = world(), {pilot, Q} = w;
  const refused = (options, re) => assert.rejects(propose(w, terms(w, options)), e => code('invalid_terms')(e) && re.test(e.message), JSON.stringify(options));
  const range = /price\.consideration must be a whole number from 1 to price\.amount \(4\)/;
  for (const consideration of [5, 0, -1, 1.5, '3', null, true, [3], Number.MAX_SAFE_INTEGER + 1]) await refused({amount: 4, consideration}, range);
  await refused({amount: 4, consideration: 3, issuer: null}, /price\.consideration needs payment_issuer/);
  await refused({amount: 4, consideration: 4, issuer: null}, /price\.consideration needs payment_issuer/);
  await refused({price: {amount: 4, unit: pilot.unit, consideration: 3, discount: 1}}, /price must be/);
  await refused({price: {amount: 4, unit: pilot.unit, discount: 3}}, /price must be/);
  await refused({price: {unit: pilot.unit, consideration: 3}}, /price must be/);
  assert.equal(Object.keys(pilot.s.deals).length, 0);
  // A counter is held to the same rules.
  const first = terms(w, {amount: 4});
  await propose(w, first);
  const counter = {...terms(w, {by: Q, amount: 4, consideration: 5}), deal_id: first.deal_id, version: 2, prior_terms_hash: pilot.current(pilot.deal(first.deal_id)).terms_hash};
  await assert.rejects(pilot.counter(Q, first.deal_id, {terms: counter, terms_hash: termsHash(counter), signature: sig()}), e => code('invalid_terms')(e) && range.test(e.message));
  assert.equal(pilot.deal(first.deal_id).versions.length, 1);
  // The ends of the range are allowed.
  for (const consideration of [1, 4]) assert.equal((await propose(w, terms(w, {amount: 4, consideration}))).status, 'open');
  // With circulating credit off there is no payment by transfer, so neither field is taken.
  const off = world({mode: 'off'});
  await assert.rejects(propose(off, terms(off, {consideration: 3})), e => code('invalid_terms')(e) && /needs circulating credit/.test(e.message));
  await assert.rejects(propose(off, terms(off, {consideration: 3, issuer: null})), e => code('invalid_terms')(e) && /needs payment_issuer/.test(e.message));
});
