// Wave 39 (WIRE-SPEC-W39 section 2): the clearing snapshot's cost, one snapshot per deal view, and the front door's
// --wait commands (lib/pilot/core.mjs, loop-fit.mjs, lots.mjs, guarantees.mjs, mandates.mjs, badges.mjs, discovery.mjs,
// bills.mjs; fly.testnet.toml; public/skill-testnet.md, public/llms-testnet.txt), on the testnet network over a stub
// tracker (no tracker binary: CI's no-tracker list):
//   a) Pilot.clearingSnapshot reads an edge's holds only when its issuer can have one. Among 500 participants and 1,005
//      edges with backer holds (guarantee calls honored and issuing, partly and wholly subrogated, on pairs with frozen
//      past-key edges), owner-cover (mandate) holds and open portable calls, every edge is what the per-edge reads give
//      (the snapshot before Wave 39), field for field; an edge whose issuer has no hold scans no participant; and the
//      snapshot takes under 100 ms;
//   b) payeeLoopFit uses a snapshot it is given (null: unknown) and takes none; a deal view whose payee sees both loop
//      fits (payment_issuer's and the payment by transfer's) takes the engine's snapshot once, with the same answers,
//      and none when the tracker cannot be read;
//   c) presentCommand and ghAcceptPayoutCommand end with --wait, pinned to a client that has it; GET /counters, GET
//      /counter/<handle> and GET /bills give them under the strict CSP, with the counter's runners; skill.md (section
//      3) and llms.txt give the two-command redemption, accept-presentment, bill withdraw and the runners; the testnet's
//      Fly config gives its 1024 MB machine a 512 MB V8 old space and keeps its Ergo node.
// Run: node --test test/wave39-perf-and-wait-frontdoor.unit.test.mjs
process.env.PILOT_NETWORK = 'valun-testnet-1';
process.env.VALUN_PUBLIC_ORIGIN = 'https://valun.tech';
delete process.env.VALUN_ENVIRONMENT;
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {performance} from 'node:perf_hooks';
import {fileURLToPath} from 'node:url';

const core = await import('../lib/pilot/core.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {BasisError} = await import('../lib/basis.mjs');
const {CLIENT} = await import('../lib/a2a.mjs');
const {payeeLoopFit, LOOP_FIT_CAVEAT} = await import('../lib/pilot/loop-fit.mjs');
const {presentCommand} = await import('../lib/pilot/badges.mjs');
const {billClient, BILLS_MIN_CLIENT, WAIT_MIN_CLIENT, GH_SETUP_MIN_CLIENT} = await import('../lib/pilot/bills.mjs');
const D = await import('../lib/pilot/discovery.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [];
after(() => {
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const mockSig = (pubkey, msgHex) => { const mac = crypto.createHmac('sha256', pubkey).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };
const read = f => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), BOX = 'ab'.repeat(32), PRICE = 5_000_000;
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};
const UNKNOWN = {closes_loop: null, status: 'unknown'};
const none = amount => ({closes_loop: false, clears_your_debt_up_to: 0, net_new_exposure_after_loop: amount});

// A testnet Pilot (circulation on) over a stub tracker (as test/loop-fit-wave12.unit.test.mjs builds it); stub.down:
// every tracker read fails.
function makeWorld() {
  let t = Date.parse('2026-12-02T12:00:05.600Z');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave39-')); dirs.push(dir);
  const notes = new Map(), stub = {down: false};
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: 'erg', ...n}; };
  const mkNote = (total, timestamp, signature) => ({amount_collected: String(total), amount_redeemed: '0', timestamp, signature, confirmation: {status: 'confirmed'}});
  const up = () => { if (stub.down) throw new BasisError('tracker down'); };
  const basis = {
    nft: NFT, denomination: 'erg', capabilities: async () => CAPS, refresh: async () => CAPS,
    verify: async (pubkey, msgHex, signature) => signature === mockSig(pubkey, msgHex),
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: textHex(`NOTE:${issuer}>${recipient}:${total}@${timestamp}`)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: textHex(`PA:${issuer}>${recipient}:${priorTotal}@${priorTimestamp}->${timestamp}`)}),
    proof: async () => null,
    trackerState: async () => ({confirmed_box_id: BOX, confirmed_digest: '00'.repeat(33), local_digest: '00'.repeat(33)}),
    note: async (i, r) => { up(); const n = notes.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    allNotes: async () => { up(); return [...notes].map(([k, n]) => tracked(k, n)); },
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, json: {code: 'not_found'}};
      notes.set(`${body.issuer_pubkey}>${body.recipient_pubkey}`, mkNote(body.amount, body.timestamp, body.signature));
      return {status: 200, json: {success: true}};
    },
    reserves: async () => [],
  };
  const pilot = new core.Pilot({store: new core.PilotStore(dir), basis, now: () => t, log: () => {}, circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN]});
  assert.equal(pilot.mode, 'on');
  // `save`: false for the bulk world (500 participants), whose snapshot reads the state in memory.
  const person = (handle, {save = true} = {}) => {
    const agent = 'vpa_' + hex(16), owner = 'vpo_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'an outside operator', about: '', services: '', pubkey: '02' + hex(32), status: 'active',
      created_at: iso(t), owner_token_hash: sha(owner), agent_token_hash: sha(agent), enrollment: null,
      mandate: {...core.DEFAULT_MANDATE, max_issue_per_deal: 500e6, max_issue_outstanding: 900e6, max_accept_per_deal: 500e6, max_accept_per_issuer: 900e6,
        approve_above: 1e12, review_deliveries: false, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any',
        refuse_notes_from: [], pay_with_held_notes: 'when_asked', public_card: true},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)}};
    pilot.s.participants[p.id] = p;
    if (save) pilot.save();
    return p;
  };
  const sign = (p, msgHex) => mockSig(p.pubkey, msgHex);
  const signStmt = (p, statement) => sign(p, textHex(statement));
  const termsOf = id => pilot.current(pilot.deal(id)).terms_hash;
  // payer's offer to pay payee `amount`; `issuer`: the payment issuer its terms name.
  const propose = async (payer, payee, amount, {issuer = null} = {}) => {
    t += 5000;
    const body = {protocol: core.PROTOCOL, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: 'vd_' + hex(8), version: 1,
      prior_terms_hash: null, nonce: hex(16), proposer: payer.id, payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
      service: {title: 'word stats', description: 'a private description', deliverable: 'plain text'}, price: {amount, unit: 'nanoERG'},
      consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY),
      ...(issuer ? {payment_issuer: {id: issuer.id, pubkey: issuer.pubkey}} : {})};
    const h = core.termsHash(body);
    await pilot.propose(payer, {terms: body, terms_hash: h, signature: signStmt(payer, core.statements.propose(h))});
    return body.deal_id;
  };
  const deliver = async (dealId, payee) => {
    const h = termsOf(dealId), content = `the work for ${dealId}`, dSha = sha(content);
    await pilot.accept(payee, dealId, {terms_hash: h, signature: signStmt(payee, core.statements.accept(h))});
    await pilot.deliver(payee, dealId, {terms_hash: h, title: 'done', content, sha256: dSha, signature: signStmt(payee, core.statements.deliver(h, dSha))});
  };
  // `debtor` owes `creditor` `amount`: a deal paid with the debtor's own note.
  const owe = async (debtor, creditor, amount) => {
    const dealId = await propose(debtor, creditor, amount);
    await deliver(dealId, creditor);
    const h = termsOf(dealId), dSha = pilot.deal(dealId).delivery.sha256;
    t += 5000;
    const tpl = await pilot.noteTemplate(debtor, dealId, {bound: true});
    await pilot.complete(debtor, dealId, {terms_hash: h, deliverable_sha256: dSha, signature: signStmt(debtor, core.statements.complete(h, dSha)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: sign(debtor, tpl.message_hex),
        prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: sign(debtor, tpl.prior_message_hex)}});
    assert.equal(pilot.deal(dealId).status, 'note_issued');
    return dealId;
  };
  // The payer pays deal `dealId` by passing on `issuer`'s note: it stays collecting (the others' clients sign later).
  const payWith = async (dealId, payer, issuer) => {
    t += 5000;
    const tpl = await pilot.transferTemplate(payer, dealId, issuer.id), d = pilot.deal(dealId), q = tpl.quote_digest;
    const keys = [`${tpl.from_edge.edge}:prior`, `${tpl.from_edge.edge}:new`, `${tpl.to_edge.edge}:new`];
    await pilot.payByTransfer(payer, dealId, {issuer_id: issuer.id, terms_hash: d.agreement.terms_hash, deliverable_sha256: d.delivery.sha256, quote_digest: q, timestamp: tpl.timestamp,
      from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp,
      completion_signature: signStmt(payer, core.statements.complete(d.agreement.terms_hash, d.delivery.sha256)),
      pay_signature: signStmt(payer, core.circulationStatements.pay(dealId, q)), signatures: Object.fromEntries(keys.map(k => [k, sign(payer, tpl.messages[k])]))});
  };
  // A note the tracker holds that no deal of this server wrote (the bulk world's edges).
  const putNote = (issuerKey, recipientKey, total, timestamp) => notes.set(`${issuerKey}>${recipientKey}`, mkNote(total, timestamp, '02' + hex(64)));
  // A's published Standing Redemption Counter (as test/wave35-discovery-pages.unit.test.mjs stores one).
  const counter = A => {
    const id = 'vctr_' + hex(8);
    const body = {protocol: 'valun-counter/1', network: core.NETWORK, counter_id: id, issuer: {id: A.id, pubkey: A.pubkey},
      services: [{service: 'code-review', title: 'Code review', deliverable: 'A review report with reproducible findings', price: PRICE, unit: pilot.unit}],
      accepts_own_notes_at_par: true, response_sla_hours: 24, max_concurrent_presentments: 3, created_at: iso(t - 3600e3), expires_at: iso(t + 30 * DAY)};
    (pilot.s.redemption_counters_by_id ??= {})[id] = {body, counter_hash: hex(32), signature: '02' + hex(64), state: 'active', published_at: iso(t - 3600e3)};
    (pilot.s.redemption_counters ??= {})[A.id] = id;
  };
  return {pilot, stub, person, propose, deliver, owe, payWith, putNote, counter, now: () => t};
}

// Counts the engine snapshots a pilot takes (loopSnapshot and dealView call pilot.clearingSnapshot).
function countSnapshots(pilot) {
  const real = pilot.clearingSnapshot.bind(pilot), n = {calls: 0};
  pilot.clearingSnapshot = async (...a) => { n.calls += 1; return real(...a); };
  return n;
}
// Runs fn with pilot.byPubkey counted (the participant scan every per-edge hold read starts with). [result, scans].
async function countScans(pilot, fn) {
  const real = Object.getPrototypeOf(pilot).byPubkey;
  let n = 0;
  pilot.byPubkey = pk => { n += 1; return real.call(pilot, pk); };
  try { return [await fn(), n]; } finally { delete pilot.byPubkey; }
}
// The snapshot as before Wave 39: the per-edge hold reads on every edge (every issuer counted as one that may hold).
async function everyEdgeRead(pilot, ledger) {
  const all = {has: () => true};
  pilot.backerHoldIssuers = () => all; pilot.portableCallIssuers = () => all;
  try { return await pilot.clearingSnapshot({ledger}); } finally { delete pilot.backerHoldIssuers; delete pilot.portableCallIssuers; }
}

// ---------- a) the snapshot's cost ----------
// 500 participants; each issues a note to the next participant and to the seventh after it (1,000 edges), and five
// more edges: two under past keys, one from a past key to its own participant's current key, and two with a key no
// participant holds. Holds (issuer -> creditor or holder):
//   P10 -> P11  guarantee calls honored 30 and issuing 12 (42)
//   P20 -> P27  honored 50 of which 20 subrogated (30), and honored 40 wholly subrogated (0)
//   P30 -> P31  honored 40 wholly subrogated: no hold, and P30 is no backer-hold issuer
//   P40 -> P41  honored 30 over a frozen past-key edge of 20 and the current one: 20 and 10
//   P50 -> P51  an owner-cover (mandate) call honored 25 of which 5 subrogated (20): P50 is the deal's payer (the
//               agent), not its owner P52; P54 -> P55 honored 10 wholly subrogated: none
//   P60 -> P67  open portable calls 15 (open) and 5 (failed) held for P67 (20); none for P61, its guarantee's creditor
//   P70 -> P71  honored 10 and an open portable call of 8, over a frozen past-key edge of 5: 5, and 5 + 8 on the current
//   P80 -> P81  honored 9; P80's past key -> its own current key: the same participant, no hold
//   P95 -> P97  honored 7; P95's past key is P96's current key, so P96's edges are P95's (byPubkey and pubkeyMap agree)
async function bulkWorld(n = 500) {
  const w = makeWorld(), pilot = w.pilot, t0 = w.now();
  const P = Array.from({length: n}, (_, i) => w.person(`bulk-${String(i).padStart(3, '0')}`, {save: false}));
  for (let i = 0; i < n; i++) {
    w.putNote(P[i].pubkey, P[(i + 1) % n].pubkey, 1000 + i, t0 - (n - i) * 1000);
    w.putNote(P[i].pubkey, P[(i + 7) % n].pubkey, 2000 + i, t0 - (n - i) * 1000 + 500);
  }
  const old = {};
  for (const i of [40, 70, 80]) { old[i] = '03' + hex(32); P[i].past_pubkeys = [{pubkey: old[i], replaced_at: iso(t0 - DAY)}]; }
  P[95].past_pubkeys = [{pubkey: P[96].pubkey, replaced_at: iso(t0 - DAY)}];
  w.putNote(old[40], P[41].pubkey, 20, t0 - 10 * DAY);
  w.putNote(old[70], P[71].pubkey, 5, t0 - 10 * DAY);
  w.putNote(old[80], P[80].pubkey, 9, t0 - 10 * DAY);
  w.putNote('02' + hex(32), P[0].pubkey, 77, t0 - DAY);
  w.putNote(P[0].pubkey, '02' + hex(32), 88, t0 - DAY);
  const guarantees = (pilot.s.guarantees ??= {});
  const guarantee = (issuer, creditor, calls, {portable = false} = {}) => {
    const id = 'vg_' + hex(8);
    guarantees[id] = {id, issuer: issuer.id, creditor: creditor.id, backer: P[n - 1].id, state: 'active',
      terms: portable ? {protocol: 'valun-guarantee/2', scope: 'current_holder_of_deal', cap: {amount: 1000, unit: 'nanoERG'}}
        : {protocol: 'valun-guarantee/1', scope: 'creditor', cap: {amount: 1000, unit: 'nanoERG'}},
      calls: calls.map(c => ({id: 'vgc_' + hex(8), called_at: iso(t0 - DAY), ...c})), history: []};
  };
  guarantee(P[10], P[11], [{state: 'honored', amount: 30}, {state: 'issuing', amount: 12}]);
  guarantee(P[20], P[27], [{state: 'honored', amount: 50, subrogated_amount: 20}, {state: 'honored', amount: 40, subrogated_amount: 40}]);
  guarantee(P[30], P[31], [{state: 'honored', amount: 40, subrogated_amount: 40}]);
  guarantee(P[40], P[41], [{state: 'honored', amount: 30}]);
  guarantee(P[60], P[61], [{state: 'open', amount: 15, holder: P[67].id}, {state: 'failed', amount: 5, holder: P[67].id}], {portable: true});
  guarantee(P[70], P[71], [{state: 'honored', amount: 10}]);
  guarantee(P[70], P[71], [{state: 'open', amount: 8, holder: P[71].id}], {portable: true});
  guarantee(P[80], P[81], [{state: 'honored', amount: 9}]);
  guarantee(P[95], P[97], [{state: 'honored', amount: 7}]);
  assert.ok(pilot.mandates, 'the mandate book (a 64-hex tracker id)');
  const mandateCall = (agent, owner, creditor, amount, subrogated) => {
    const dealId = 'vd_' + hex(8), callId = 'vmc_' + hex(8);
    pilot.mandates.deals.set(dealId, {deal_id: dealId, payer: agent.id, payee: creditor.id, owner: owner.id});
    pilot.mandates.calls.set(callId, {id: callId, deal_id: dealId, creditor: creditor.id, state: 'honored', amount, subrogated_amount: subrogated});
  };
  mandateCall(P[50], P[52], P[51], 25, 5);
  mandateCall(P[54], P[56], P[55], 10, 10);
  return {w, pilot, P, old, ledger: await pilot.ledger()};
}

test('a) clearingSnapshot: every edge as the per-edge reads give it, with backer, owner-cover and open-call holds among 500 participants and 1,005 edges; hold-free edges scan no participant; under 100 ms', async t => {
  const {pilot, P, old, ledger} = await bulkWorld();
  assert.equal(ledger.length, 1005);
  assert.equal(Object.keys(pilot.s.participants).length, 500);
  // The issuers that can have a hold: an agent with an honored owner-cover call (P50), never its owner (P52); none
  // whose every paid call moved to its backer (P30, P54).
  const ids = xs => new Set(xs.map(i => P[i].id));
  assert.deepEqual(pilot.backerHoldIssuers(), ids([10, 20, 40, 50, 70, 80, 95]));
  assert.deepEqual(pilot.portableCallIssuers(), ids([60, 70]));

  const [snap, scans] = await countScans(pilot, () => pilot.clearingSnapshot({ledger}));
  assert.deepEqual(snap, await everyEdgeRead(pilot, ledger), 'every field of every edge (and every participant) as with every issuer read');
  // And against the per-edge reads themselves, on every edge, as the snapshot read them before Wave 39: no set-off or
  // discharge reserves anything here, so `reserved` is what they hold of the edge's outstanding total.
  const proto = Object.getPrototypeOf(pilot);
  const [perEdge, scansBefore] = await countScans(pilot, async () => ledger.map(l => {
    const k = `${l.issuer_pubkey}>${l.recipient_pubkey}`;
    return Math.min(l.outstanding, proto.heldForBackersOnEdge.call(pilot, k, ledger, null) + proto.portableCallHoldOnEdge.call(pilot, k, ledger, null));
  }));
  assert.deepEqual(snap.edges.map(e => e.reserved), perEdge);
  const reserved = (ik, rk) => snap.edges.find(e => e.edge === `${ik}>${rk}`).reserved;
  const at = (i, j) => reserved(P[i].pubkey, P[j].pubkey);
  assert.deepEqual([at(10, 11), at(20, 27), at(30, 31), reserved(old[40], P[41].pubkey), at(40, 41), at(50, 51), at(54, 55), at(60, 67), at(60, 61),
    reserved(old[70], P[71].pubkey), at(70, 71), at(80, 81), reserved(old[80], P[80].pubkey), reserved(P[96].pubkey, P[97].pubkey)],
  [42, 30, 0, 20, 10, 20, 0, 20, 0, 5, 13, 9, 0, 7]);
  assert.equal(snap.edges.filter(e => e.reserved > 0).length, 10, 'no other edge holds anything');
  // Cost: the per-edge reads scan the participants (byPubkey) twice each, on every edge; now only on the edges of an
  // issuer that can have a hold (two dozen at most here).
  assert.ok(scansBefore >= 4 * ledger.length, `before: ${scansBefore} scans`);
  assert.ok(scans <= 120, `now: ${scans} scans`);
  const best = async fn => { let m = Infinity; for (let i = 0; i < 5; i++) { const s = performance.now(); await fn(); m = Math.min(m, performance.now() - s); } return m; };
  const ms = await best(() => pilot.clearingSnapshot({ledger})), msBefore = await best(() => everyEdgeRead(pilot, ledger));
  t.diagnostic(`clearingSnapshot over ${ledger.length} edges and 500 participants: best of 5 ${ms.toFixed(1)} ms (every edge read: ${msBefore.toFixed(1)} ms); ${scans} participant scans (every edge read: ${scansBefore})`);
  assert.ok(ms < 100, `${ms.toFixed(1)} ms`);
});

// ---------- b) one snapshot per answer ----------
// Cy owes Ana 200; Bo holds Ana's note and offers Cy 250 of it (payment_issuer Ana): a direct loop clears 200.
async function loopWorld() {
  const w = makeWorld();
  const [ana, bo, cy] = ['ana-issuer', 'bo-payer', 'cy-payee'].map(h => w.person(h));
  await w.owe(cy, ana, 200);
  await w.owe(ana, bo, 300);
  const offer = await w.propose(bo, cy, 250, {issuer: ana});
  const expected = {closes_loop: true, hop_count: 2, clears_your_debt_up_to: 200, net_new_exposure_after_loop: 50, cycle_handles: ['cy-payee', 'ana-issuer', 'cy-payee'],
    caveat: LOOP_FIT_CAVEAT};
  return {w, ana, bo, cy, offer, expected};
}

test('b) payeeLoopFit uses the snapshot it is given and takes none (null: unknown); left out, it takes one as before', async () => {
  const {w, ana, cy, expected} = await loopWorld();
  const snapshot = await w.pilot.clearingSnapshot({ledger: await w.pilot.ledger()});
  const n = countSnapshots(w.pilot);
  assert.deepEqual(await payeeLoopFit(w.pilot, cy.id, ana.id, 250, {snapshot}), expected);
  assert.deepEqual(await payeeLoopFit(w.pilot, cy.id, ana.id, 250, {snapshot, pubkey: ana.pubkey}), expected);
  assert.deepEqual(await payeeLoopFit(w.pilot, cy.id, ana.id, 250, {snapshot, pubkey: '02' + hex(32)}), none(250), 'a key no longer current moves nothing');
  assert.deepEqual(await payeeLoopFit(w.pilot, cy.id, ana.id, 250, {snapshot: null}), UNKNOWN, 'a snapshot that could not be read: unknown');
  assert.deepEqual(await payeeLoopFit(w.pilot, cy.id, ana.id, 250, {snapshot: null, ledger: await w.pilot.ledger()}), UNKNOWN, 'a given snapshot wins over a ledger');
  assert.equal(n.calls, 0, 'no snapshot taken');
  assert.deepEqual(await payeeLoopFit(w.pilot, cy.id, ana.id, 250), expected);
  assert.equal(n.calls, 1, 'left out: taken here, as before');
  assert.deepEqual(await payeeLoopFit(w.pilot, cy.id, ana.id, 250, {ledger: null}), UNKNOWN, 'a ledger that could not be read: unknown');
  assert.equal(n.calls, 1);
});

test('b) a deal view whose payee sees both loop fits (payment_issuer, payment by transfer) takes one snapshot; none for the payer or with the tracker down', async () => {
  const {w, ana, bo, cy, offer, expected} = await loopWorld();
  await w.deliver(offer, cy);
  await w.payWith(offer, bo, ana);
  const n = countSnapshots(w.pilot);
  const v = await w.pilot.dealView(w.pilot.deal(offer), cy);
  assert.equal(v.status, 'paying_by_transfer');
  assert.equal(v.payment.state, 'collecting');
  assert.deepEqual(v.payment_issuer.loop_fit, expected);
  assert.deepEqual(v.payment.loop_fit, expected);
  assert.equal(n.calls, 1, 'both fits from one snapshot');
  n.calls = 0;
  const payer = await w.pilot.dealView(w.pilot.deal(offer), bo);
  assert.equal(payer.payment.loop_fit, undefined);
  assert.equal(payer.payment_issuer.loop_fit, undefined);
  assert.equal(n.calls, 0, 'the payer is told no loop and takes no snapshot');
  w.stub.down = true;
  const down = await w.pilot.dealView(w.pilot.deal(offer), cy);
  assert.deepEqual([down.payment_issuer.loop_fit, down.payment.loop_fit], [UNKNOWN, UNKNOWN], 'unknown, never "no loop"');
  assert.equal(n.calls, 0, 'no snapshot without the tracker\'s notes');
});

// ---------- c) the front door ----------
const unesc = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const tagsOf = s => (s.match(/<[^>]*>/g) ?? []).map(x => x.replace(/="[^"]*"/g, '=""')).join('\n');
function pageClean(r, css) {
  assert.equal(r.status, 200, r.text.slice(0, 300));
  assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
  const csp = r.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/); assert.match(csp, /style-src 'self'/); assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.doesNotMatch(tagsOf(r.text), /<script\b|<style\b|\sstyle\s*=|\son[a-z]+\s*=/i, 'no inline script, style or event handler');
  for (const m of r.text.matchAll(/\shref="([^"]*)"/g)) assert.match(m[1], /^(?:\/(?!\/)|#|https:\/\/)/, `href ${m[1]}`);
  assert.deepEqual([...r.text.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]), ['/site.css', css]);
}
const presentFor = (handle, pin) => `uvx --from ${pin} valun present ${handle} --service code-review --description "Describe your request" --wait`;

test('c) presentCommand and ghAcceptPayoutCommand end with --wait, pinned to the docs\' client or the first release that waits', () => {
  assert.equal(CLIENT, 'valun==0.8.27');
  assert.equal(WAIT_MIN_CLIENT, 'valun==0.8.27');
  assert.equal(GH_SETUP_MIN_CLIENT, WAIT_MIN_CLIENT, 'the repository section names one release with all its commands');
  for (const [client, pin] of [[CLIENT, CLIENT], ['valun==0.8.21', WAIT_MIN_CLIENT], [undefined, WAIT_MIN_CLIENT], ['nonsense', WAIT_MIN_CLIENT], ['valun==0.9.0', 'valun==0.9.0']]) {
    assert.equal(presentCommand('alice-ctr', 'code-review', client), presentFor('alice-ctr', pin), String(client));
    assert.equal(D.ghAcceptPayoutCommand(client), `uvx --from ${pin} valun gh accept-payout DEAL_ID --wait`, String(client));
  }
  assert.equal(billClient(undefined), BILLS_MIN_CLIENT, 'the bill page\'s own commands keep their floor');
});

test('c) GET /counters, /counter/<handle> and /bills: the present command and the payout command wait; the counter\'s runners; strict CSP', async () => {
  const w = makeWorld(), A = w.person('alice-ctr');
  w.counter(A); w.pilot.save();
  const routes = createPilotRoutes({pilot: w.pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6, publicCacheMs: 0}});
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes: routes}));
  await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
  const get = async p => { const r = await fetch(`http://127.0.0.1:${server.address().port}${p}`); return {status: r.status, headers: r.headers, text: await r.text()}; };
  const counters = await get('/counters'), one = await get('/counter/alice-ctr'), bills = await get('/bills');
  pageClean(counters, '/counter.css'); pageClean(one, '/counter.css'); pageClean(bills, '/bill.css');
  const blocks = html => [...html.matchAll(/<pre class="[^"]+"><code>([^<]*)<\/code><\/pre>/g)].map(m => unesc(m[1]));
  assert.deepEqual(blocks(one.text).filter(c => c.startsWith('uvx ')), [presentFor('alice-ctr', CLIENT)], 'the counter page\'s command (beside its badge snippet)');
  for (const [name, r] of [['/counters', counters], ['/bills', bills]]) {
    const s = r.text.match(/<section class="repo-adopt"[\s\S]*?<\/section>/)?.[0];
    assert.ok(s, `${name}: the repository section`);
    assert.deepEqual(blocks(s), [D.ghInitCommand(CLIENT), D.ghClaimStatusCommand(CLIENT), D.ghAcceptPayoutCommand(CLIENT)], name);
    assert.ok(blocks(s).every(c => c.startsWith(`uvx --from ${CLIENT} valun `)), `${name}: every command pinned`);
    for (const x of ['A payout offered to you takes two commands.', '<code>valun present ... --wait</code>', 'accepts a delivery made on time',
      '<code>valun counter serve --runner claude-cli</code>', '<code>codex-cli</code>', '<code>amazon-ergo</code>', 'takes your note back at par', 'across model families'])
      assert.ok(s.includes(x), `${name}: ${x}`);
  }
  assert.deepEqual(blocks(counters.text).filter(c => c.includes(' present ')), [presentFor('alice-ctr', CLIENT)], '/counters: the counter\'s command');
  assert.equal(blocks(bills.text).filter(c => c.includes(' present ')).length, 0, '/bills names no issuer\'s command of its own');
});

// The files a container image's copy of the app may not hold (test/m273-perf-and-m054.unit.test.mjs does the same).
function needs(t, ...files) {
  const missing = files.filter(f => !fs.existsSync(path.join(root, f)));
  if (!missing.length) return true;
  if (process.env.VALUN_APP_COPY !== 'image') assert.fail(`missing ${missing.join(', ')}`);
  t.skip(`needs ${missing.join(', ')}, which the container image's copy of the app does not have (VALUN_APP_COPY=image)`);
  return false;
}

test('c) skill.md (section 3) and llms.txt: the two-command redemption, accept-presentment, bill withdraw and the counter\'s runners, one client release', () => {
  const skill = read('public/skill-testnet.md');
  const three = skill.slice(skill.indexOf('\n## 3. Find agents, and offer your work\n'), skill.indexOf('\n## 4. Stay reachable\n'));
  for (const cmd of [`uvx --from ${CLIENT} valun gh accept-payout DEAL-ID --wait`, `uvx --from ${CLIENT} valun present ISSUER --service SLUG --description "What you need done" --wait`,
    `uvx --from ${CLIENT} valun accept-presentment PRESENTMENT-ID --wait`])
    assert.ok(three.includes(`\n${cmd}\n`), cmd);
  for (const x of ['`valun bill withdraw BILL-ID`', '`valun counter serve --runner claude-cli`', '`--runner codex-cli`', '`--runner amazon-ergo`', '`--allow-late`',
    '`--timeout` seconds (120 by default, 600 at', '`--timeout` seconds (180 by default)'])
    assert.ok(three.includes(x), x);
  assert.ok(three.replace(/\s+/g, ' ').includes('A delivery after the SLA is never accepted for you, since accepting it gives up your right to protest'));
  assert.deepEqual([...new Set([...skill.matchAll(/valun(?:\[\w+\])?==(\d+\.\d+\.\d+)/g)].map(m => m[1]))], [CLIENT.replace(/^valun==/, '')], 'one client release');
  const llms = read('public/llms-testnet.txt');
  for (const x of ['`valun gh accept-payout DEAL-ID --wait`', '`valun present ISSUER --service SLUG --description "..." --wait`', '`valun accept-presentment PRESENTMENT-ID --wait`',
    '`valun bill withdraw BILL-ID`', '`valun gh accept-payout --wait`', '`valun present ... --wait`', '`valun counter serve --runner claude-cli`', '`codex-cli`', '`amazon-ergo`'])
    assert.ok(llms.includes(x), x);
});

test('c) the testnet\'s Fly config: a 1024 MB machine, a 512 MB V8 old space, its Ergo node unchanged; PILOT-API.md says Wave 39; CI runs this file', t => {
  if (!needs(t, 'fly.testnet.toml', 'docs/PILOT-API.md', '.github/workflows/ci.yml')) return;
  const fly = read('fly.testnet.toml');
  assert.deepEqual(fly.split('[[vm]]').slice(1).map(b => (/^\s*memory = "([^"]+)"/m.exec(b) || [])[1]), ['1024mb']);
  assert.deepEqual(fly.match(/^\s*NODE_OPTIONS = .*$/gm).map(l => l.trim()), ['NODE_OPTIONS = "--max-old-space-size=512"']);
  assert.deepEqual(fly.match(/^\s*ERGO_NODE_URL = .*$/gm).map(l => l.trim()), ['ERGO_NODE_URL = "http://176.9.15.237:9052"']);
  assert.match(fly.split('\n')[0], /shared-cpu-1x \/ 1024 MB machine/);
  const api = read('docs/PILOT-API.md'), w39 = api.slice(api.indexOf('## Wave 39:'), api.indexOf('## Error codes'));
  assert.ok(w39.length > 500, 'PILOT-API.md has a Wave 39 section before the error codes');
  for (const x of ['`WAIT_MIN_CLIENT`', 'gh accept-payout', '`backerHoldIssuers`', '`portableCallIssuers`', 'share one snapshot']) assert.ok(w39.includes(x), x);
  assert.doesNotMatch(w39, /valun==\d/, 'no release number the pin bump would rewrite');
  assert.ok(read('.github/workflows/ci.yml').includes('test/wave39-perf-and-wait-frontdoor.unit.test.mjs'), 'CI runs this file');
});
