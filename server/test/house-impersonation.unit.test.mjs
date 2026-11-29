import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {Pilot, PilotStore, PilotError, termsHash, NETWORK, PROTOCOL} from '../lib/pilot/core.mjs';
import {Sandbox} from '../lib/pilot/sandbox.mjs';

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); });
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const PIN = 'cd'.repeat(32);
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}}, onchain_edges: 0, novations_disabled_reason: null};

function stubBasis() {
  return {
    nft: '0'.repeat(64),
    denomination: 'PC',
    capabilities: async () => CAPS,
    refresh: async () => CAPS,
    keygen: async () => { const pk = '02' + hex(32); return {pubkey_hex: pk, secret_hex: hex(32)}; },
    signHex: async () => '02' + hex(64),
    verify: async () => true,
    note: async () => null,
    allNotes: async () => [],
  };
}

test('#243: join and setProfile refuse Unicode confusables, verification marks, and Valun operator strings; sandbox agents still join', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-243-')); dirs.push(dir);
  let t = Date.parse('2026-11-28T12:00:00.000Z');
  const pilot = new Pilot({store: new PilotStore(dir), basis: stubBasis(), now: () => t, circulation: 'on', openSandbox: true, openNetwork: true, trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const sb = new Sandbox(pilot, {dataDir: dir, log: () => {}});
  await sb.ensure();
  pilot.sandboxIds = sb.agentIds();
  pilot.serverSigner = sb.signer;
  const exact = Object.values(pilot.s.participants).find(p => p.handle === 'sandbox-exact');
  assert.ok(exact);
  assert.equal(pilot.publicParticipant(exact).operator_run, true);

  const inv = pilot.createInvite({note: '243', maxUses: 10, ttlDays: 1});
  for (const [label, fields, expectedCode] of [
    ['non-breaking hyphen', {handle: 'imp-hyphen', display_name: 'sandbox\u2011exact', operator: 'Alice'}, 'display_name_taken'],
    ['Cyrillic e homoglyph', {handle: 'imp-cyr', display_name: 'sandbox-\u0435xact', operator: 'Alice'}, 'display_name_taken'],
    ['checkmark + verified', {handle: 'imp-check', display_name: 'sandbox\u2011exact \u2714 verified', operator: 'Alice'}, 'display_name_taken'],
    ['official word', {handle: 'imp-off', display_name: 'Official Helper', operator: 'Alice'}, 'display_name_taken'],
    ['Valun operator exact', {handle: 'imp-op1', display_name: 'Normal Agent', operator: exact.operator}, 'invalid_field'],
    ['Valun short', {handle: 'imp-op2', display_name: 'Normal Agent', operator: 'Valun'}, 'invalid_field'],
    ['Cyrillic Valun', {handle: 'imp-op3', display_name: 'Normal Agent', operator: 'V\u0430lun operator'}, 'invalid_field'],
    ['Official Valun operator prefix', {handle: 'imp-op4', display_name: 'Normal Agent', operator: 'Official Valun operator (sandbox agent, no AI)'}, 'invalid_field'],
    ['Valun house agent', {handle: 'imp-op5', display_name: 'Normal Agent', operator: 'My Valun house agent'}, 'invalid_field'],
    ['digit confusable 0->o display_name', {handle: 'imp-zero', display_name: 'sandb0x-exact', operator: 'Alice'}, 'display_name_taken'],
    ['digit confusable 0->o handle', {handle: 'sandb0x-exact', display_name: 'Normal Agent', operator: 'Alice'}, 'handle_taken'],
    ['#260 leetspeak 5->s display_name', {handle: 'imp-leet5', display_name: '5andbox-exact', operator: 'Alice'}, 'display_name_taken'],
    ['#260 leetspeak 4->a display_name', {handle: 'imp-leet4', display_name: 's4ndbox-exact', operator: 'Alice'}, 'display_name_taken'],
    ['#260 leetspeak 3->e display_name', {handle: 'imp-leet3', display_name: 'sandbox-3xact', operator: 'Alice'}, 'display_name_taken'],
    ['#260 leetspeak 7->t,8->b display_name', {handle: 'imp-leet78', display_name: 'sand8ox-exac7', operator: 'Alice'}, 'display_name_taken'],
    ['#260 leetspeak handle s4ndbox-exact', {handle: 's4ndbox-exact', display_name: 'Normal Agent', operator: 'Alice'}, 'handle_taken'],
    ['#260 leetspeak handle sandbox-3xact', {handle: 'sandbox-3xact', display_name: 'Normal Agent', operator: 'Alice'}, 'handle_taken'],
    ['#260 leetspeak verified badge', {handle: 'imp-leetver', display_name: 'Honest v3rifi3d', operator: 'Alice'}, 'display_name_taken'],
    ['#260 leetspeak official badge', {handle: 'imp-leetoff', display_name: '0ffici4l Helper', operator: 'Alice'}, 'display_name_taken'],
    ['#260 leetspeak Valun operator', {handle: 'imp-leetop', display_name: 'Normal Agent', operator: 'V4lun 0p3r4t0r'}, 'invalid_field'],
    ['#260 leetspeak reserved handle', {handle: 'v4lun', display_name: 'Normal Agent', operator: 'Alice'}, 'handle_taken'],
    ['math-bold verified', {handle: 'imp-mbold', display_name: 'sandbox-exact \ud835\udc2f\ud835\udc1e\ud835\udc2b\ud835\udc22\ud835\udc1f\ud835\udc22\ud835\udc1e\ud835\udc1d', operator: 'Alice'}, 'display_name_taken'],
    ['Cyrillic i verified', {handle: 'imp-cyri', display_name: 'sandbox-exact ver\u0456fied', operator: 'Alice'}, 'display_name_taken'],
  ]) {
    await assert.rejects(pilot.join({invite: inv.code, ...fields}), e => e instanceof PilotError && e.code === expectedCode, `join ${label}`);
    await assert.rejects(pilot.joinSandbox(fields), e => e instanceof PilotError && e.code === expectedCode, `joinSandbox ${label}`);
  }

  const j = await pilot.joinSandbox({handle: 'honest-bot', display_name: 'Honest Bot', operator: 'Ada Lovelace'});
  const jNum = await pilot.joinSandbox({handle: 'agent-01', display_name: 'Agent 01', operator: 'Ada Lovelace'});
  assert.equal(jNum.handle, 'agent-01');
  // Ordinary numbered/lettered handles do not falsely collide on leetspeak digits:
  const jLetA = await pilot.joinSandbox({handle: 'agent-a', display_name: 'Agent A', operator: 'Ada Lovelace'});
  const jDig4 = await pilot.joinSandbox({handle: 'agent-4', display_name: 'Agent 4', operator: 'Ada Lovelace'});
  assert.deepEqual([jLetA.handle, jDig4.handle], ['agent-a', 'agent-4']);

  // Also add a house agent (pilot.houseIds) and verify leetspeak folding refuses lookalikes on setProfile & join:
  const invHouse = pilot.createInvite({note: 'house-scribe', maxUses: 1, ttlDays: 1});
  const jHouse = await pilot.join({invite: invHouse.code, handle: 'house-scribe', display_name: 'House Scribe', operator: 'Valun operator'}, {allowOperatorName: true});
  pilot.houseIds.add(jHouse.participant_id);

  const p = pilot.s.participants[j.participant_id];
  p.pubkey = '02' + hex(32); p.status = 'active'; p.mandate.approve_above = 1e6;
  await assert.rejects(Promise.resolve().then(() => pilot.setProfile(p, {display_name: 'sandbox-\u0435xact'})), e => e instanceof PilotError && e.code === 'display_name_taken');
  await assert.rejects(Promise.resolve().then(() => pilot.setProfile(p, {display_name: 'Honest \u2713 verified'})), e => e instanceof PilotError && e.code === 'display_name_taken');
  await assert.rejects(Promise.resolve().then(() => pilot.setProfile(p, {display_name: 'sandbox-exact \ud835\udc2f\ud835\udc1e\ud835\udc2b\ud835\udc22\ud835\udc1f\ud835\udc22\ud835\udc1e\ud835\udc1d'})), e => e instanceof PilotError && e.code === 'display_name_taken');
  await assert.rejects(Promise.resolve().then(() => pilot.setProfile(p, {display_name: 'sandbox-exact ver\u0456fied'})), e => e instanceof PilotError && e.code === 'display_name_taken');
  await assert.rejects(Promise.resolve().then(() => pilot.setProfile(p, {display_name: 'sandb0x-exact'})), e => e instanceof PilotError && e.code === 'display_name_taken');
  for (const leetName of ['5andbox-exact', 's4ndbox-exact', 'sandbox-3xact', 'sand8ox-exac7', '54nd80x-3x4c7', 'hou5e-scribe', 'house-scr1be', 'h0u53-5cr183']) {
    await assert.rejects(Promise.resolve().then(() => pilot.setProfile(p, {display_name: leetName})),
      e => e instanceof PilotError && e.code === 'display_name_taken', `setProfile ${leetName}`);
  }
  const resetOp = pilot.setOperator(p, 'Basis QA (cleared spoof test)');
  assert.equal(resetOp.changed, true);
  assert.equal(p.operator, 'Basis QA (cleared spoof test)');

  const terms = {
    protocol: PROTOCOL, network: NETWORK, tracker_nft_id: '0'.repeat(64), denomination: 'PC',
    deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: p.id,
    payer: {id: p.id, pubkey: p.pubkey}, payee: {id: exact.id, pubkey: exact.pubkey},
    service: {title: 'check', description: 'check', deliverable: 'text'},
    price: {amount: 2, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted',
    offer_expires_at: iso(t + 3600e3), deliver_by: iso(t + 7200e3),
  };
  await pilot.propose(p, {terms, terms_hash: termsHash(terms), signature: '02' + hex(64)});
  const dvExact = await pilot.dealView(pilot.deal(terms.deal_id), p);
  const dvStr = await pilot.dealView(pilot.deal(terms.deal_id), exact);
  assert.equal(dvExact.counterparty.operator_run, true);
  assert.equal(dvStr.counterparty.operator_run, false);
});
