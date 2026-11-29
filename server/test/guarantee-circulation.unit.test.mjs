import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {Pilot, PilotStore, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK, PROTOCOL, termsHash} from '../lib/pilot/core.mjs';
import {checkPayer, roomOf} from '../lib/pilot/card.mjs';
import * as J from '../lib/pilot/journal.mjs';

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); });
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sig = () => '02' + hex(64);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

const PIN = 'cd'.repeat(32), NFT = '0'.repeat(64);
const V3_CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}}, onchain_edges: 0, novations_disabled_reason: null};
const note = (total, timestamp, signature) => ({amount_collected: String(total), amount_redeemed: '0', timestamp, signature});

test('#195(a), #197, #198 (E38): transfer backing_warning to B and C, public backed_as_issuer cover (its entries only with mutual public vouches, #266), and deal-scoped guarantee room release + backer withdraw', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-e38-')); dirs.push(dir);
  let t = Date.parse('2026-11-28T12:00:05.600Z');
  const DAY = 864e5;
  const edges = new Map();
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: PILOT_DENOMINATION, ...n}; };
  const basis = {
    nft: NFT, denomination: PILOT_DENOMINATION,
    capabilities: async () => V3_CAPS, refresh: async () => V3_CAPS,
    verify: async () => true,
    noteMessage: async () => ({message_hex: '00'.repeat(80)}),
    priorAckMessage: async () => ({message_hex: '00'.repeat(105)}),
    note: async (i, r) => { const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    allNotes: async () => [...edges].map(([k, n]) => tracked(k, n)),
    transfer: async body => {
      edges.set(`${body.issuer_pubkey}>${body.from_recipient_pubkey}`, note(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature));
      edges.set(`${body.issuer_pubkey}>${body.to_recipient_pubkey}`, note(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
  };
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => t, circulation: 'on', trackerCaps: V3_CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const mk = handle => {
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test', about: '', services: '', pubkey: '02' + hex(32),
      status: 'active', created_at: iso(t), owner_token_hash: hex(32), agent_token_hash: hex(32), enrollment: null,
      mandate: {...DEFAULT_MANDATE, max_issue_outstanding: 10, approve_above: 1e9, auto_clear: true, novate_own_debt: true,
        accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'auto'},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)}};
    pilot.s.participants[p.id] = p;
    return p;
  };
  const [A, B, C, G] = ['e38-a', 'e38-b', 'e38-c', 'e38-g'].map(mk);

  // Deal X: A pays B 3 PC; note recorded on tracker and journal.
  const tmX = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: A.id,
    payer: {id: A.id, pubkey: A.pubkey}, payee: {id: B.id, pubkey: B.pubkey},
    service: {title: 'job x', description: 'x', deliverable: 'text'},
    price: {amount: 3, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted',
    offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY)};
  await pilot.propose(A, {terms: tmX, terms_hash: termsHash(tmX), signature: sig()});
  await pilot.accept(B, tmX.deal_id, {terms_hash: termsHash(tmX), signature: sig()});
  await pilot.deliver(B, tmX.deal_id, {terms_hash: termsHash(tmX), title: 'x', content: 'done', sha256: sha('done'), signature: sig()});
  const tsX = t - 3000 - ((t - 3000 - 997 + 1000) % 1000), sigX = sig();
  const dX = pilot.deal(tmX.deal_id);
  dX.status = 'note_issued';
  dX.credit_note = {state: 'recorded', issuer_pubkey: A.pubkey, recipient_pubkey: B.pubkey, amount: 3, prior_total: 0,
    note: {total: 3, timestamp: tsX, signature: sigX}, recorded_at: iso(t), tracker_note: {amount_collected: 3, amount_redeemed: 0, timestamp: tsX, signature: sigX}};
  J.appendEntries(pilot, [{kind: 'issue', ref: dX.id, issuer_pubkey: A.pubkey, recipient_pubkey: B.pubkey, delta: 3, total_after: 3, timestamp: tsX, signature: sigX}]);
  edges.set(`${A.pubkey}>${B.pubkey}`, note(3, tsX, sigX));
  pilot.save();

  // G offers and B accepts two guarantees: G1 (unscoped, cap 2) and G2 (deal-scoped to dX.id, cap 1).
  const mkG = (cap, deals = null) => ({protocol: 'valun-guarantee/1', network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    guarantee_id: 'vg_' + hex(8), nonce: hex(16),
    backer: {id: G.id, pubkey: G.pubkey}, issuer: {id: A.id, pubkey: A.pubkey}, creditor: {id: B.id, pubkey: B.pubkey},
    covers: deals ? 'issuer_payment_for_deals' : 'issuer_debt_to_creditor', ...(deals ? {deals} : {}),
    cap: {amount: cap, unit: pilot.unit}, due_at: iso(t - 60e3), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: ''});
  const gt1 = mkG(2), gt2 = mkG(1, [dX.id]);
  await pilot.guarantees.offer(G, {terms: gt1, terms_hash: termsHash(gt1), signature: sig()});
  await pilot.guarantees.accept(B, gt1.guarantee_id, {terms_hash: termsHash(gt1), signature: sig()});
  await pilot.guarantees.offer(G, {terms: gt2, terms_hash: termsHash(gt2), signature: sig()});
  await pilot.guarantees.accept(B, gt2.guarantee_id, {terms_hash: termsHash(gt2), signature: sig()});

  // Before transfer: #197 A's public record shows what is covered now (3) and by what kind; G's room counts 3. Without
  // public vouches (#266, keeping #31) it lists no guarantee and names no backer, creditor, guarantee or deal.
  const backedAsIssuer = async () => (await pilot.publicPosition(A)).evidence.backing.backed_as_issuer;
  const namesNobody = bi => { for (const x of [G.handle, G.id, B.handle, B.id, gt1.guarantee_id, gt2.guarantee_id, dX.id]) assert.ok(!JSON.stringify(bi).includes(x), x); };
  const biBefore = await backedAsIssuer();
  assert.equal(biBefore.currently_covered_debt, 3);
  assert.deepEqual([biBefore.portable_covered_debt, biBefore.creditor_bound_covered_debt, biBefore.active, biBefore.total_cap, biBefore.active_cap], [0, 3, 2, 3, 3]);
  assert.deepEqual(biBefore.by_type, {guarantee_promised: {accepted: 1, active: 1, active_cap: 2}, guarantee_deal_scoped: {accepted: 1, active: 1, active_cap: 1}});
  assert.deepEqual(biBefore.guarantees, []);
  namesNobody(biBefore);
  // The issuer itself sees each guarantee whole: backer, creditor and what it covers now (#197 "for whom").
  assert.deepEqual((await pilot.guarantees.viewsFor(A)).map(v => [v.guarantee_id, v.backer.handle, v.creditor.handle, v.currently_covered_debt]).sort(),
    [[gt1.guarantee_id, G.handle, B.handle, 2], [gt2.guarantee_id, G.handle, B.handle, 1]].sort());
  // With public vouches on both sides, each has its entry (#197 per guarantee), the creditor and deal never named.
  pilot.setProfile(A, {public_vouches: true});
  assert.deepEqual((await backedAsIssuer()).guarantees, [], 'the backer has not chosen them');
  pilot.setProfile(G, {public_vouches: true});
  assert.deepEqual((await backedAsIssuer()).guarantees.map(x => [x.guarantee_id, x.backer, x.type, x.cap, x.currently_covered_debt, x.creditor, x.deal_id]), [
    [gt1.guarantee_id, G.handle, 'guarantee_promised', 2, 2, null, null],
    [gt2.guarantee_id, G.handle, 'guarantee_deal_scoped', 1, 1, null, null],
  ]);
  for (const x of [B.handle, B.id, dX.id]) assert.ok(!JSON.stringify(await backedAsIssuer()).includes(x), x);
  assert.equal(roomOf(pilot, G, await pilot.ledger()).outstanding, 3);
  pilot.setMandate(A, {public_card: true});
  // #261(a) Before transfer: C checks A -> cover.guarantees is [] for C, and other_creditor_guarantees states 2 creditor-bound guarantees cover 3 PC for other creditors!
  const chkBefore = await checkPayer(pilot, A, {amount: 1, payee: C, showCover: true});
  assert.deepEqual(chkBefore.cover.guarantees, []);
  assert.equal(chkBefore.cover.other_creditor_guarantees.active, 2);
  assert.equal(chkBefore.cover.other_creditor_guarantees.creditor_bound, 2);
  assert.equal(chkBefore.cover.other_creditor_guarantees.currently_covered_debt, 3);
  assert.equal(chkBefore.cover.other_creditor_guarantees.covers_you, false);
  assert.ok(chkBefore.payee_side.reasons.some(r => /name other creditors only/.test(r)));

  // Deal Y: B hires C for 3 PC and transfers A's 3 PC note to C.
  t += 10_000;
  const tmY = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: B.id,
    payer: {id: B.id, pubkey: B.pubkey}, payee: {id: C.id, pubkey: C.pubkey},
    service: {title: 'job y', description: 'y', deliverable: 'text'},
    price: {amount: 3, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted',
    offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY)};
  await pilot.propose(B, {terms: tmY, terms_hash: termsHash(tmY), signature: sig()});
  await pilot.accept(C, tmY.deal_id, {terms_hash: termsHash(tmY), signature: sig()});
  await pilot.deliver(C, tmY.deal_id, {terms_hash: termsHash(tmY), title: 'y', content: 'done-y', sha256: sha('done-y'), signature: sig()});

  // #195(a): B sees backing_warning on paymentOptions and transferTemplate before signing!
  const opts = await pilot.paymentOptions(B, tmY.deal_id);
  assert.match(opts.held_notes.find(h => h.issuer.id === A.id).backing_warning, /only while e38-b holds the note; it does not follow the note to e38-c/);
  const tpl = await pilot.transferTemplate(B, tmY.deal_id, A.id);
  assert.match(tpl.backing_warning, /only while e38-b holds the note; it does not follow the note to e38-c/);

  const from = tpl.from_edge.edge, to = tpl.to_edge.edge;
  const payRes = await pilot.payByTransfer(B, tmY.deal_id, {
    issuer_id: A.id, terms_hash: tmY.deal_id ? pilot.deal(tmY.deal_id).agreement.terms_hash : '', deliverable_sha256: sha('done-y'),
    timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
    to_prior_total: 0, to_prior_timestamp: 0, quote_digest: tpl.quote_digest, completion_signature: sig(), pay_signature: sig(),
    signatures: {[`${from}:prior`]: sig(), [`${from}:new`]: sig(), [`${to}:new`]: sig()},
  });
  assert.match(payRes.transfer.backing_warning, /does not follow the note to e38-c/);

  // #195(a): C sees backing_warning in its transfer consent item AND transferView!
  const cConsent = pilot.consentsFor(C).consents.find(x => x.id === payRes.transfer.id);
  assert.match(cConsent.backing_warning, /does not follow the note to e38-c \(e38-c gets none\)/);
  assert.match(pilot.transferFor(C, payRes.transfer.id).backing_warning, /does not follow the note to e38-c/);

  // Complete transfer consents -> transfer applies: A owes B 0, A owes C 3.
  await pilot.submitConsent(A, payRes.transfer.id, {signatures: {[`${from}:new`]: sig(), [`${to}:new`]: sig()}});
  await pilot.submitConsent(C, payRes.transfer.id, {signatures: {[`${to}:prior`]: sig(), [`${to}:new`]: sig()}});
  assert.equal(pilot.s.transfers[payRes.transfer.id].state, 'applied');

  // #197: After transfer, A's publicPosition shows currently_covered_debt: 0 on BOTH G1 and G2 (never overstating backing)!
  const biAfter = await backedAsIssuer();
  assert.equal(biAfter.currently_covered_debt, 0);
  assert.deepEqual([biAfter.portable_covered_debt, biAfter.creditor_bound_covered_debt, biAfter.active_cap], [0, 0, 2], 'G2 is exhausted; G1 stays open for new debt and covers nothing now');
  assert.deepEqual(biAfter.guarantees.map(x => [x.guarantee_id, x.currently_covered_debt]), [
    [gt1.guarantee_id, 0],
    [gt2.guarantee_id, 0],
  ]);

  // #198: Deal-scoped G2 now counts 0 against G's room (only unscoped G1's 2 PC remains), shows scope_exhausted + "Covers 0 now", and G can withdraw G2 cleanly!
  assert.equal(roomOf(pilot, G, await pilot.ledger()).outstanding, 2, 'deal-scoped G2 cap (1 PC) freed from G room');
  const g2View = await pilot.guarantees.viewFor(G, gt2.guarantee_id);
  assert.equal(g2View.currently_covered_debt, 0);
  assert.equal(g2View.scope_exhausted, true);
  assert.match(g2View.status_note, /Covers 0 now/);
  assert.ok(g2View.next_actions.includes('withdraw'));

  const released = await pilot.guarantees.withdraw(G, gt2.guarantee_id, {terms_hash: termsHash(gt2), signature: sig()});
  assert.equal(released.state, 'released');
  const gRoomAfterG2 = roomOf(pilot, G, await pilot.ledger());
  assert.equal(gRoomAfterG2.outstanding, 2);
  // #261(b): G's room explicitly explains why unscoped G1 still reserves 2 PC, and G1's view offers withdraw/release!
  assert.equal(gRoomAfterG2.unscoped_zero_cover_reserved, 2);
  assert.deepEqual(gRoomAfterG2.closable_zero_cover_guarantees, [gt1.guarantee_id]);
  assert.match(gRoomAfterG2.unscoped_zero_cover_note, /2 PC of outstanding is reserved by active unscoped guarantee/);
  const g1View = await pilot.guarantees.viewFor(G, gt1.guarantee_id);
  assert.equal(g1View.currently_covered_debt, 0);
  assert.match(g1View.status_note, /remaining cap stays reserved in backer room.*backer may withdraw or release now/);
  assert.deepEqual(g1View.next_actions, ['withdraw', 'release']);

  // #261(a) After transfer (while G1 still active): C holds 3 PC of A's note with 0 cover, and checkPayer explicitly tells C why!
  const chkAfterTransfer = await checkPayer(pilot, A, {amount: 1, payee: C, showCover: true});
  assert.deepEqual(chkAfterTransfer.cover.guarantees, []);
  assert.equal(chkAfterTransfer.cover.other_creditor_guarantees.active, 1);
  assert.equal(chkAfterTransfer.cover.other_creditor_guarantees.currently_covered_debt, 0);
  assert.match(chkAfterTransfer.cover.other_creditor_guarantees.note, /you hold 3 PC of e38-a's notes with 0 guarantee cover.*did not follow the transfer to you/);

  // #261(b) Safety guard: if A and B agree a new deal in progress, G cannot unilaterally withdraw/release G1 mid-deal!
  const tmInProg = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: A.id,
    payer: {id: A.id, pubkey: A.pubkey}, payee: {id: B.id, pubkey: B.pubkey},
    service: {title: 'job z', description: 'z', deliverable: 'text'},
    price: {amount: 1, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted',
    offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY)};
  await pilot.propose(A, {terms: tmInProg, terms_hash: termsHash(tmInProg), signature: sig()});
  await pilot.accept(B, tmInProg.deal_id, {terms_hash: termsHash(tmInProg), signature: sig()});
  assert.deepEqual((await pilot.guarantees.viewFor(G, gt1.guarantee_id)).next_actions, []);
  await assert.rejects(pilot.guarantees.withdraw(G, gt1.guarantee_id, {terms_hash: termsHash(gt1), signature: sig()}), e => e.code === 'not_open');
  pilot.s.deals[tmInProg.deal_id].status = 'cancelled';
  pilot.save();

  // Once no committed deal is in progress and covered debt is 0, G withdraws/releases G1 cleanly and frees its 2 PC room!
  const g1Closed = await pilot.guarantees.withdraw(G, gt1.guarantee_id, {terms_hash: termsHash(gt1), signature: sig()});
  assert.equal(g1Closed.state, 'released');
  assert.deepEqual(roomOf(pilot, G, await pilot.ledger()), {outstanding: 0, room_left: 10});

  // Even after all guarantees on A are closed, C's checkPayer still explicitly states its 3 PC held note has 0 guarantee cover!
  const chkAfterClosed = await checkPayer(pilot, A, {amount: 1, payee: C, showCover: true});
  assert.equal(chkAfterClosed.cover.your_held_notes.held, 3);
  assert.equal(chkAfterClosed.cover.your_held_notes.covered_for_you, 0);
  assert.match(chkAfterClosed.cover.your_held_notes.note, /you hold 3 PC of e38-a's notes with 0 active guarantee cover/);
});
