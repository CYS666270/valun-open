import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {Pilot, PilotStore, PILOT_DENOMINATION, termsHash, NETWORK, PROTOCOL, DEFAULT_MANDATE, SANDBOX_CAPS} from '../lib/pilot/core.mjs';
import * as J from '../lib/pilot/journal.mjs';

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); });
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sig = () => '02' + hex(64);
const sha = s => crypto.createHash('sha256').update(s).digest('hex');

const PIN = 'cd'.repeat(32);
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}}, onchain_edges: 0, novations_disabled_reason: null};

test('#234: sandbox_expired visibility, deal/guarantee warnings, consistent 7d renewal after 18h, and unblocked transfers of expired sandbox issuer notes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-234-')); dirs.push(dir);
  const DAY = 864e5;
  let t = Date.parse('2026-11-28T12:00:00.000Z');
  const notes = new Map();
  const nk = (i, r) => `${i}>${r}`;
  const basis = {
    nft: '0'.repeat(64), denomination: PILOT_DENOMINATION,
    capabilities: async () => CAPS, refresh: async () => CAPS,
    verify: async () => true,
    noteMessage: async () => ({message_hex: '00'.repeat(80)}),
    priorAckMessage: async () => ({message_hex: '00'.repeat(105)}),
    note: async (i, r) => notes.get(nk(i, r)) ?? null,
    allNotes: async () => [...notes.values()],
  };
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => t, circulation: 'on', openSandbox: true, openNetwork: true, trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const tokens = new Map();
  const mk = handle => {
    const agentTok = 'vpa_' + hex(12), ownerTok = 'vpo_' + hex(12);
    const until = iso(t + 7 * DAY);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'tester', about: '', services: '', wants: '',
      pubkey: '02' + hex(32), status: 'active', created_at: iso(t), owner_token_hash: sha(ownerTok), agent_token_hash: sha(agentTok),
      enrollment: null, sandbox_only: true, sandbox_expires_at: until,
      mandate: {...DEFAULT_MANDATE, ...SANDBOX_CAPS, approve_above: 1e6, expires_at: until,
        auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'auto'},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['setoff', 'issuer', 'creditor'], at: iso(t)}};
    pilot.s.participants[p.id] = p;
    tokens.set(p.id, {agent: agentTok, owner: ownerTok});
    return p;
  };
  const [A, B, C, G] = ['exp-issuer', 'holder-b', 'payee-c', 'backer-g'].map(mk);

  // 1. Renewal after 18 hours (within the 6..7d window that previously skipped renewal on society agents):
  t += 18 * 3600e3;
  pilot.authenticate(tokens.get(B.id).agent);
  assert.equal(B.sandbox_expires_at, iso(t + 7 * DAY), 'renewed to now + 7d even when >6d remained');
  assert.equal(B.mandate.expires_at, B.sandbox_expires_at);

  // 2. Record A->B note (5 PC), then advance 9 days while B and C stay active and A expires:
  const ts0 = t - 2000 - ((t - 2000 - 997 + 1000) % 1000);
  const sig0 = sig();
  J.appendEntries(pilot, [{kind: 'issue', ref: 'vd_' + hex(8), issuer_pubkey: A.pubkey, recipient_pubkey: B.pubkey, delta: 5, total_after: 5, timestamp: ts0, signature: sig0}]);
  notes.set(nk(A.pubkey, B.pubkey), {issuer_pubkey: A.pubkey, recipient_pubkey: B.pubkey, denomination: PILOT_DENOMINATION, amount_collected: '5', amount_redeemed: '0', timestamp: ts0, signature: sig0});
  pilot.save();

  t += 9 * DAY;
  const feat = {features: 'consents/1;roles=setoff,issuer,creditor'};
  pilot.authenticate(tokens.get(B.id).agent, feat);
  pilot.authenticate(tokens.get(C.id).agent, feat);
  pilot.authenticate(tokens.get(G.id).agent, feat);

  // 3. Public participant and directory row expose sandbox_expired: true on A (and omit it on active B):
  const pubA = pilot.publicParticipant(A), dirA = pilot.directoryRecord(A);
  assert.equal(pubA.sandbox_expired, true);
  assert.equal(dirA.sandbox_expired, true);
  assert.equal(pubA.sandbox_expires_at, A.sandbox_expires_at);
  assert.equal(pilot.publicParticipant(B).sandbox_expired, undefined);

  // 4. Proposing a deal or offering a guarantee naming expired A includes a clear sandbox_expired warning:
  const tmWarn = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: '0'.repeat(64), denomination: PILOT_DENOMINATION,
    deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: B.id,
    payer: {id: B.id, pubkey: B.pubkey}, payee: {id: A.id, pubkey: A.pubkey},
    service: {title: 'ping', description: 'ping', deliverable: 'text'},
    price: {amount: 1, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted',
    offer_expires_at: iso(t + 3600e3), deliver_by: iso(t + 7200e3)};
  const warnView = await pilot.propose(B, {terms: tmWarn, terms_hash: termsHash(tmWarn), signature: sig()});
  assert.equal(warnView.counterparty.sandbox_expired, true);
  assert.ok(warnView.warnings?.some(w => w.includes('sandbox_expired: true') && w.includes(A.handle)));

  const gt = {protocol: 'valun-guarantee/1', network: NETWORK, tracker_nft_id: '0'.repeat(64), denomination: PILOT_DENOMINATION,
    guarantee_id: 'vg_' + hex(8), nonce: hex(16),
    backer: {id: G.id, pubkey: G.pubkey}, issuer: {id: A.id, pubkey: A.pubkey}, creditor: {id: B.id, pubkey: B.pubkey},
    covers: 'issuer_debt_to_creditor', cap: {amount: 2, unit: pilot.unit},
    due_at: iso(t + 3600e3), expires_at: iso(t + 3 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + 3600e3), note: ''};
  const gView = await pilot.guarantees.offer(G, {terms: gt, terms_hash: termsHash(gt), signature: sig()});
  assert.ok(gView.warnings?.some(w => w.includes('sandbox_expired: true') && w.includes(A.handle)));

  // 5. Holder B can build a transfer template and initiate pay_with on A's already-signed note even though A is sandbox_expired:
  const tmPay = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: '0'.repeat(64), denomination: PILOT_DENOMINATION,
    deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: B.id,
    payer: {id: B.id, pubkey: B.pubkey}, payee: {id: C.id, pubkey: C.pubkey},
    service: {title: 'work', description: 'work', deliverable: 'text'},
    price: {amount: 3, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted',
    offer_expires_at: iso(t + 3600e3), deliver_by: iso(t + 7200e3)};
  await pilot.propose(B, {terms: tmPay, terms_hash: termsHash(tmPay), signature: sig()});
  await pilot.accept(C, tmPay.deal_id, {terms_hash: termsHash(tmPay), signature: sig()});
  await pilot.deliver(C, tmPay.deal_id, {terms_hash: termsHash(tmPay), title: 'work', content: 'done', sha256: sha('done'), signature: sig()});

  const opts = await pilot.paymentOptions(B, tmPay.deal_id);
  const optA = opts.held_notes.find(h => h.issuer.id === A.id);
  assert.equal(optA.spendable, 5);
  assert.equal(optA.why_not, null, 'expired sandbox clock does not freeze A\'s note in paymentOptions');

  const tpl = await pilot.transferTemplate(B, tmPay.deal_id, A.id);
  assert.equal(tpl.amount, 3);
  assert.equal(tpl.issuer.id, A.id);
});
