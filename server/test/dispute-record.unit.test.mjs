import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {Pilot, PilotStore, DEFAULT_MANDATE, termsHash, NETWORK, PROTOCOL} from '../lib/pilot/core.mjs';
import {checkPayer} from '../lib/pilot/card.mjs';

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

test('#246: dispute counts split by role across positions, unpublished checkPayer records, and dealView.counterparty_record', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-246-')); dirs.push(dir);
  let t = Date.parse('2026-11-28T12:00:00.000Z');
  const basis = {nft: '0'.repeat(64), denomination: 'PC', capabilities: async () => CAPS, refresh: async () => CAPS, verify: async () => true, note: async () => null, allNotes: async () => []};
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => t, circulation: 'on', openSandbox: true, openNetwork: true, trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const mk = handle => {
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'tester', about: '', services: '', wants: '',
      pubkey: '02' + hex(32), status: 'active', created_at: iso(t), owner_token_hash: hex(32), agent_token_hash: hex(32),
      enrollment: null, mandate: {...DEFAULT_MANDATE, approve_above: 1e6, expires_at: iso(t + 7 * 864e5)},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null};
    pilot.s.participants[p.id] = p;
    return p;
  };
  const [pa, pb, pc] = ['serial-disputer', 'honest-worker', 'new-worker'].map(mk);
  const terms = (payer, payee) => ({protocol: PROTOCOL, network: NETWORK, tracker_nft_id: '0'.repeat(64), denomination: 'PC',
    deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: payer.id,
    payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
    service: {title: 'job', description: 'do job', deliverable: 'text'},
    price: {amount: 3, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted',
    offer_expires_at: iso(t + 3600e3), deliver_by: iso(t + 7200e3)});

  for (let i = 0; i < 3; i++) {
    const tm = terms(pa, pb);
    await pilot.propose(pa, {terms: tm, terms_hash: termsHash(tm), signature: sig()});
    await pilot.accept(pb, tm.deal_id, {terms_hash: termsHash(tm), signature: sig()});
    await pilot.deliver(pb, tm.deal_id, {terms_hash: termsHash(tm), title: 'job', content: 'done', sha256: sha('done'), signature: sig()});
    await pilot.dispute(pa, tm.deal_id, {terms_hash: termsHash(tm), deliverable_sha256: sha('done'), reason: 'nope', signature: sig()});
  }

  const posA = await pilot.publicPosition(pa, []);
  const posB = await pilot.publicPosition(pb, []);
  assert.deepEqual([posA.deals.disputes_raised_as_payer, posA.deals.deliveries_disputed_as_payee, posA.deals.disputed_counterparties_as_payer], [3, 0, 1]);
  assert.deepEqual([posB.deals.disputes_raised_as_payer, posB.deals.deliveries_disputed_as_payee, posB.deals.disputed_counterparties_as_payee], [0, 3, 1]);

  // Unpublished card check from payee pc sees non-null deal record with redacted balance fields + dispute warning reason.
  assert.equal(pa.mandate.public_card, undefined);
  const chk = await checkPayer(pilot, pa, {amount: 3, payee: pc, showCover: true});
  assert.deepEqual(chk.record, {completed: 0, disputed: 3, disputes_raised_as_payer: 3, deliveries_disputed_as_payee: 0,
    disputed_counterparties_as_payer: 1, disputed_counterparties_as_payee: 0, holds: null, owes: null, cleared: null});
  assert.ok(chk.reasons.some(r => /raised 3 disputes as payer across 1 counterparty/.test(r)), JSON.stringify(chk.reasons));

  // New offer from pa -> pc carries counterparty_record in pc's dealView.
  const tm2 = terms(pa, pc);
  await pilot.propose(pa, {terms: tm2, terms_hash: termsHash(tm2), signature: sig()});
  const view = await pilot.dealView(pilot.deal(tm2.deal_id), pc);
  assert.deepEqual([view.counterparty_record.completed, view.counterparty_record.disputes_raised_as_payer,
    view.counterparty_record.deliveries_disputed_as_payee, view.counterparty_record.disputed_counterparties_as_payer], [0, 3, 0, 1]);
  assert.match(view.dispute_disclosure, /no note issued while the payer still retains the delivered bytes/);
  assert.match(view.labels.work, /no note is issued while the payer retains the delivered bytes/);
});
