// Fix inbox #118: a guarantee counted by the creditor's min_payer_coverage_pct when a committed deal was agreed is held
// (409 guarantee_in_use) whether the creditor accepted the deal, proposed v1, countered (including at the same price),
// had an owner approve/confirm, or agreed before proposer_mandate_check was always stored.
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {Pilot, PilotStore, PilotError, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK, PROTOCOL, statements, guaranteeStatements, termsHash, sha256} from '../lib/pilot/core.mjs';
import {appendEntries} from '../lib/pilot/journal.mjs';
import {GUARANTEE_PROTOCOL, COVERS, COVERS_DEALS} from '../lib/pilot/guarantees.mjs';

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); });
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const HOUR = 3600e3, PIN = 'ef'.repeat(32), NFT = 'ab'.repeat(32);

const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'],
    prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}}, onchain_edges: 0, novations_disabled_reason: null};

const mockSig = (pubkey, msgHex) => { const mac = crypto.createHmac('sha256', pubkey).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };

function makeWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-hold-118-')); dirs.push(dir);
  let t = Date.parse('2026-11-29T12:00:05.600Z');
  const edges = new Map();
  const basis = {
    nft: NFT, denomination: PILOT_DENOMINATION,
    capabilities: async () => CAPS, refresh: async () => CAPS,
    verify: async (pub, msg, sig) => sig === mockSig(pub, msg),
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: textHex(`NOTE:${issuer}>${recipient}:${total}@${timestamp}`)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: textHex(`PA:${issuer}>${recipient}:${priorTotal}@${priorTimestamp}->${timestamp}`)}),
    proof: async () => null,
    note: async (i, r) => { const e = edges.get(`${i}>${r}`); return e ? {issuer_pubkey: i, recipient_pubkey: r, ...e} : null; },
    allNotes: async () => [...edges.entries()].map(([k, e]) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, ...e}; }),
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, json: {code: 'not_found'}};
      edges.set(`${body.issuer_pubkey}>${body.recipient_pubkey}`, {amount_collected: body.amount, amount_redeemed: 0, timestamp: body.timestamp, signature: body.signature, confirmation: {status: 'local_only'}});
      return {status: 200, json: {success: true}};
    },
  };
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => t, circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const person = (handle, mandate = {}) => {
    const pubkey = '02' + hex(32), token = `vpa_${handle}_${hex(8)}`;
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test', about: '', services: '', pubkey, status: 'active',
      created_at: iso(t), owner_token_hash: sha256(`vpo_${token}`), agent_token_hash: sha256(token), enrollment: null,
      mandate: {...DEFAULT_MANDATE, max_issue_per_deal: 25, max_issue_outstanding: 50, max_accept_per_deal: 25, max_accept_per_issuer: 50, approve_above: 1000,
        auto_clear: false, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked', ...mandate},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null};
    pilot.s.participants[p.id] = p;
    return p;
  };
  const signStmt = (p, stmt) => mockSig(p.pubkey, textHex(stmt));
  const A = person('alice');
  const B = person('bob');
  const C = person('charlie', {min_payer_coverage_pct: 100, accept_notes_from: [B.id]});
  const E = person('eve');
  // Eve owes Bob 30 so Bob's backing is grounded when Charlie trusts Bob.
  const sigEB = mockSig(E.pubkey, textHex(`NOTE:${E.pubkey}>${B.pubkey}:30@${t - 60e3}`));
  edges.set(`${E.pubkey}>${B.pubkey}`, {amount_collected: 30, amount_redeemed: 0, timestamp: t - 60e3, signature: sigEB, confirmation: {status: 'local_only'}});
  appendEntries(pilot, [{kind: 'issue', ref: 'vd_' + hex(8), issuer_pubkey: E.pubkey, recipient_pubkey: B.pubkey, delta: 30, total_after: 30, timestamp: t - 60e3, signature: sigEB}]);

  const makeGuarantee = async ({cap = 5, extra = {}} = {}) => {
    const gt = {protocol: GUARANTEE_PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, guarantee_id: 'vg_' + hex(8), nonce: hex(16),
      backer: {id: B.id, pubkey: B.pubkey}, issuer: {id: A.id, pubkey: A.pubkey}, creditor: {id: C.id, pubkey: C.pubkey},
      cap: {amount: cap, unit: 'PC'}, covers: COVERS, due_at: iso(t), expires_at: iso(t + 6 * HOUR), honor_within_hours: 24, offer_expires_at: iso(t + HOUR), note: 'cover', ...extra};
    const gh = termsHash(gt);
    await pilot.guarantees.offer(B, {terms: gt, terms_hash: gh, signature: signStmt(B, guaranteeStatements.offer(gh))});
    return pilot.guarantees.accept(C, gt.guarantee_id, {terms_hash: gh, signature: signStmt(C, guaranteeStatements.accept(gh))});
  };
  const release = g => pilot.guarantees.release(C, g.guarantee_id, {terms_hash: g.terms_hash, signature: signStmt(C, guaranteeStatements.release(g.terms_hash))});
  const dealTerms = ({proposer, payer = A, payee = C, price = 5, version = 1, prior = null, dealId = 'vd_' + hex(8), extra = {}}) => ({
    protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, deal_id: dealId, version, prior_terms_hash: prior, nonce: hex(16),
    proposer: proposer.id, payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
    service: {title: 'audit', description: 'review', deliverable: 'report'}, price: {amount: price, unit: 'PC'},
    consideration: 'credit_note_on_delivery_accepted', deliver_by: iso(t + 2 * HOUR), offer_expires_at: iso(t + HOUR), ...extra,
  });
  return {pilot, book: pilot.guarantees, A, B, C, E, signStmt, makeGuarantee, release, dealTerms, advance: ms => { t += ms; }, get t() { return t; }};
}

test('#118: creditor proposes v1 (payer accepts) -> guarantee counted by proposer coverage rule refuses release with 409 guarantee_in_use until paid', async () => {
  const w = makeWorld(), {pilot, A, C, signStmt, makeGuarantee, release, dealTerms} = w;
  const g = await makeGuarantee({cap: 5});
  const t1 = dealTerms({proposer: C, price: 5}), h1 = termsHash(t1);
  await pilot.propose(C, {terms: t1, terms_hash: h1, signature: signStmt(C, statements.propose(h1))});
  await pilot.accept(A, t1.deal_id, {terms_hash: h1, signature: signStmt(A, statements.accept(h1))});

  const d = pilot.s.deals[t1.deal_id];
  assert.equal(d.status, 'agreed');
  assert.ok(d.acceptance.proposer_mandate_check, 'proposer_mandate_check stored on acceptance');
  await assert.rejects(release(g), e => e instanceof PilotError && e.code === 'guarantee_in_use' && e.status === 409 && e.extra.deals.includes(t1.deal_id));

  // Once the deal is delivered and paid, the guarantee can be released if nothing else relies on it (after repaying or with 0 owed? No: active guarantee with no relied-on deal can be released by creditor!).
  const content = 'delivered report', dSha = sha256(content);
  await pilot.deliver(C, t1.deal_id, {terms_hash: h1, title: 'done', content, sha256: dSha, signature: signStmt(C, statements.deliver(h1, dSha))});
  // Still committed while delivered!
  await assert.rejects(release(g), e => e instanceof PilotError && e.code === 'guarantee_in_use' && e.extra.deals.includes(t1.deal_id));

  w.advance(5000);
  const tpl = await pilot.noteTemplate(A, t1.deal_id, {bound: true, wait: false});
  await pilot.complete(A, t1.deal_id, {terms_hash: h1, deliverable_sha256: dSha, signature: signStmt(A, statements.complete(h1, dSha)),
    credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: mockSig(A.pubkey, tpl.message_hex),
      prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: mockSig(A.pubkey, tpl.prior_message_hex)}});
  assert.equal(pilot.s.deals[t1.deal_id].status, 'note_issued');
  assert.equal((await release(g)).state, 'released');
});

test('#118: payer proposes v1, deal-scoped guarantee formed, creditor counters at same price (payer accepts v2) -> 409 guarantee_in_use', async () => {
  const w = makeWorld(), {pilot, A, C, signStmt, makeGuarantee, release, dealTerms} = w;
  const t1 = dealTerms({proposer: A, price: 5}), h1 = termsHash(t1);
  await pilot.propose(A, {terms: t1, terms_hash: h1, signature: signStmt(A, statements.propose(h1))});

  // Backer offers deal-scoped guarantee naming t1.deal_id while v1 is open; creditor counters at the same price (e.g. deliverable wording).
  const g = await makeGuarantee({cap: 5, extra: {covers: COVERS_DEALS, deals: [t1.deal_id]}});
  const t2 = dealTerms({proposer: C, price: 5, version: 2, prior: h1, dealId: t1.deal_id, extra: {service: {title: 'audit', description: 'review v2', deliverable: 'markdown report'}}});
  const h2 = termsHash(t2);
  await pilot.counter(C, t1.deal_id, {terms: t2, terms_hash: h2, signature: signStmt(C, statements.propose(h2))});
  await pilot.accept(A, t1.deal_id, {terms_hash: h2, signature: signStmt(A, statements.accept(h2))});

  assert.equal(pilot.s.deals[t1.deal_id].status, 'agreed');
  await assert.rejects(release(g), e => e instanceof PilotError && e.code === 'guarantee_in_use' && e.status === 409 && e.extra.deals.includes(t1.deal_id));
});

test('#118: fallback to agreed version mandate_check for pre-fix deals without proposer_mandate_check, and owner confirm_offer path', async () => {
  const w = makeWorld(), {pilot, A, C, signStmt, makeGuarantee, release, dealTerms} = w;
  const g = await makeGuarantee({cap: 5});

  // 1. Pre-fix fallback: simulate a deal agreed before proposer_mandate_check was stored on ordinary acceptances.
  const t1 = dealTerms({proposer: C, price: 5}), h1 = termsHash(t1);
  await pilot.propose(C, {terms: t1, terms_hash: h1, signature: signStmt(C, statements.propose(h1))});
  await pilot.accept(A, t1.deal_id, {terms_hash: h1, signature: signStmt(A, statements.accept(h1))});
  delete pilot.s.deals[t1.deal_id].acceptance.proposer_mandate_check;
  await assert.rejects(release(g), e => e instanceof PilotError && e.code === 'guarantee_in_use' && e.extra.deals.includes(t1.deal_id));

  // 2. Owner confirm_offer path: creditor proposes while approve_above is high, then owner lowers approve_above before payer accepts.
  const g2 = await makeGuarantee({cap: 5});
  pilot.s.deals[t1.deal_id].status = 'disputed'; // end t1 so g2 is what covers t2
  await release(g);
  const t2 = dealTerms({proposer: C, price: 5}), h2 = termsHash(t2);
  await pilot.propose(C, {terms: t2, terms_hash: h2, signature: signStmt(C, statements.propose(h2))});
  C.mandate.approve_above = 2; // force confirm_offer hold when A accepts
  await pilot.accept(A, t2.deal_id, {terms_hash: h2, signature: signStmt(A, statements.accept(h2))});
  assert.equal(pilot.s.deals[t2.deal_id].status, 'accepted_awaiting_owner');
  const app = Object.values(pilot.s.approvals).find(a => a.deal_id === t2.deal_id && a.kind === 'confirm_offer');
  await pilot.decideApproval(C, app.id, {decision: 'approve', note: 'confirmed'});
  assert.equal(pilot.s.deals[t2.deal_id].status, 'agreed');
  await assert.rejects(release(g2), e => e instanceof PilotError && e.code === 'guarantee_in_use' && e.extra.deals.includes(t2.deal_id));
});
