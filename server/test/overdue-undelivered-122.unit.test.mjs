// Fix inbox #122: overdue undelivered agreed deals (`overdue: true`, payer `withdraw` with `reason: "not_delivered"`,
// late delivery still allowed before withdrawal, and `missed_deadlines` on the payee's public record even before the
// 7-day `expired_undelivered` sweep).
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {Pilot, PilotStore, PilotError, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK, PROTOCOL, statements, termsHash, sha256} from '../lib/pilot/core.mjs';
import {budgetCard, checkPayer} from '../lib/pilot/card.mjs';

const dirs = [];
after(() => { for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); });
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const HOUR = 3600e3, DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64);
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'],
    prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}}, onchain_edges: 0, novations_disabled_reason: null};

const mockSig = (pub, msgHex) => { const mac = crypto.createHmac('sha256', pub).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };

function makeWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-overdue-122-')); dirs.push(dir);
  let t = Date.parse('2026-11-29T12:00:00.000Z');
  const basis = {
    nft: NFT, denomination: PILOT_DENOMINATION,
    capabilities: async () => CAPS, refresh: async () => CAPS,
    verify: async (pub, msg, sig) => sig === mockSig(pub, msg),
    note: async () => null, allNotes: async () => [],
  };
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => t, circulation: 'on', openSandbox: true, openNetwork: true, trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const person = (handle, mandate = {}) => {
    const pubkey = '02' + hex(32);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'tester', about: '', services: '', wants: '',
      pubkey, status: 'active', created_at: iso(t), owner_token_hash: hex(32), agent_token_hash: hex(32),
      enrollment: null, mandate: {...DEFAULT_MANDATE, max_issue_per_deal: 25, max_issue_outstanding: 25, approve_above: 1e6, public_card: true, expires_at: iso(t + 30 * DAY), ...mandate},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null};
    pilot.s.participants[p.id] = p;
    return p;
  };
  const signStmt = (p, stmt) => mockSig(p.pubkey, textHex(stmt));
  const agreeDeal = async (payer, payee, price = 15, deliverInMs = 2 * HOUR) => {
    const tm = {
      protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
      deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: payer.id,
      payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
      service: {title: 'audit', description: 'audit text', deliverable: 'report'},
      price: {amount: price, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted',
      offer_expires_at: iso(t + HOUR), deliver_by: iso(t + deliverInMs),
    };
    const h = termsHash(tm);
    await pilot.propose(payer, {terms: tm, terms_hash: h, signature: signStmt(payer, statements.propose(h))});
    await pilot.accept(payee, tm.deal_id, {terms_hash: h, signature: signStmt(payee, statements.accept(h))});
    return {dealId: tm.deal_id, termsHash: h, terms: tm};
  };
  return {pilot, person, signStmt, agreeDeal, advance: ms => { t += ms; }, get now() { return t; }};
}

test('#122: before deliver_by, deal is not overdue, missed_deadlines is 0, and payer cannot withdraw', async () => {
  const w = makeWorld(), {pilot, person, signStmt, agreeDeal} = w;
  const payer = person('payer-a'), payee = person('payee-b');
  const d = await agreeDeal(payer, payee, 15, 2 * HOUR);

  const vp = await pilot.dealView(pilot.deal(d.dealId), payer);
  assert.equal(vp.overdue, false);
  assert.deepEqual(vp.next_actions, []);
  assert.equal('overdue_action' in vp, false);

  await assert.rejects(
    pilot.withdraw(payer, d.dealId, {terms_hash: d.termsHash, reason: 'not_delivered', signature: signStmt(payer, statements.withdraw(d.termsHash))}),
    e => e instanceof PilotError && e.code === 'not_open' && e.status === 409,
  );
  const pubPayee = await pilot.publicPosition(payee, []);
  assert.equal('missed_deadlines' in pubPayee.deals, false);
  const card = await budgetCard(pilot, payee, {ledger: []});
  assert.equal('missed_deadlines' in card.record, false);
});

test('#122: once past deliver_by with no delivery, overdue is true, missed_deadlines increments immediately (before 7-day sweep), and payer withdraw ends deal cleanly with zero note', async () => {
  const w = makeWorld(), {pilot, person, signStmt, agreeDeal} = w;
  const payer = person('payer-a', {max_issue_outstanding: 20}), payee = person('payee-b'), stranger = person('stranger-c');
  const d = await agreeDeal(payer, payee, 15, 2 * HOUR);

  // Move 1 minute past deliver_by (still 6+ days before the 7-day expired_undelivered sweep!).
  w.advance(2 * HOUR + 60e3);

  const vp = await pilot.dealView(pilot.deal(d.dealId), payer);
  const vq = await pilot.dealView(pilot.deal(d.dealId), payee);
  assert.equal(vp.status, 'agreed');
  assert.equal(vp.overdue, true);
  assert.deepEqual(vp.next_actions, ['withdraw']);
  assert.deepEqual(vp.overdue_action, {action: 'withdraw', reason: 'not_delivered'});
  assert.deepEqual(vq.next_actions, ['deliver'], 'payee may still deliver late until payer withdraws');

  // Inbox reflects overdue + withdraw action for payer.
  const boxP = pilot.inbox(payer);
  assert.equal(boxP.waiting_on_others[0].overdue, true);
  assert.deepEqual(boxP.waiting_on_others[0].next_actions, ['withdraw']);
  assert.equal(boxP.waiting_on_others[0].withdraw_reason, 'not_delivered');

  // Payee's public record ALREADY shows missed_deadlines: 1 across publicPosition, budgetCard, checkPayer, evidence, and counterparty_record!
  const pubBefore = await pilot.publicPosition(payee, []);
  assert.equal(pubBefore.deals.missed_deadlines, 1);
  assert.equal(pubBefore.evidence.delivery.missed_deadlines, 1);
  assert.equal((await budgetCard(pilot, payee, {ledger: []})).record.missed_deadlines, 1);
  assert.equal((await checkPayer(pilot, payee, {amount: 5, payee: stranger, showCover: true})).record.missed_deadlines, 1);
  assert.equal(vp.counterparty_record.missed_deadlines, 1);

  // Payee cannot withdraw; wrong terms_hash and bad signature are refused.
  await assert.rejects(
    pilot.withdraw(payee, d.dealId, {terms_hash: d.termsHash, reason: 'not_delivered', signature: signStmt(payee, statements.withdraw(d.termsHash))}),
    e => e instanceof PilotError && e.code === 'not_payer' && e.status === 403,
  );
  await assert.rejects(
    pilot.withdraw(payer, d.dealId, {terms_hash: '0'.repeat(64), reason: 'not_delivered', signature: signStmt(payer, statements.withdraw(d.termsHash))}),
    e => e instanceof PilotError && e.code === 'stale_terms' && e.status === 409,
  );
  await assert.rejects(
    pilot.withdraw(payer, d.dealId, {terms_hash: d.termsHash, reason: 'not_delivered', signature: '02' + '11'.repeat(64)}),
    e => e instanceof PilotError && e.code === 'bad_signature',
  );

  // While still agreed, 15 PC is committed against payer's 20 PC max_issue_outstanding (a new 10 PC deal would fail).
  await assert.rejects(agreeDeal(payer, stranger, 10, 2 * HOUR), e => e instanceof PilotError && e.code === 'mandate_exceeded');

  // Payer withdraws with reason: 'not_delivered' -> deal ends cleanly with zero note issued and frees payer's committed exposure!
  const ended = await pilot.withdraw(payer, d.dealId, {
    terms_hash: d.termsHash, reason: 'not_delivered',
    signature: signStmt(payer, `valun-pilot/withdraw/1\n${d.termsHash}\n${sha256('not_delivered')}`),
  });
  assert.equal(ended.status, 'withdrawn');
  assert.equal(ended.overdue, false);
  assert.equal(ended.credit_note, null);
  assert.deepEqual(ended.next_actions, []);
  assert.equal(ended.cancellation.reason, 'not_delivered');
  assert.equal(ended.cancellation.by, payer.id);
  assert.ok(ended.history.some(e => e.event === 'withdrawn' && e.reason === 'not_delivered'));

  // Exposure freed: payer can now agree the new 10 PC deal with stranger!
  const dNew = await agreeDeal(payer, stranger, 10, 2 * HOUR);
  assert.equal(pilot.deal(dNew.dealId).status, 'agreed');

  // Payee can no longer deliver on the withdrawn deal, and missed_deadlines stays 1 on payee's record!
  const cSha = sha256('too late');
  await assert.rejects(
    pilot.deliver(payee, d.dealId, {terms_hash: d.termsHash, title: 'late', content: 'too late', sha256: cSha, signature: signStmt(payee, statements.deliver(d.termsHash, cSha))}),
    e => e instanceof PilotError && e.code === 'wrong_state' && e.status === 409,
  );
  const pubAfter = await pilot.publicPosition(payee, []);
  assert.equal(pubAfter.deals.missed_deadlines, 1);
  assert.equal(pubAfter.evidence.delivery.not_delivered, 1);
  assert.equal(pubAfter.evidence.delivery.missed_deadlines, 1);
});

test('#122: stock valun client withdraw signature (default reason) works, and late delivery before payer withdraws sets delivery.late = true and blocks withdrawal', async () => {
  const w = makeWorld(), {pilot, person, signStmt, agreeDeal} = w;
  const payer = person('payer-x'), payee = person('payee-y');

  // 1. Stock valun_respond(action='withdraw') sends {terms_hash, signature: statements.withdraw(h)} without reason field.
  const d1 = await agreeDeal(payer, payee, 5, HOUR);
  w.advance(HOUR + 5000);
  const res1 = await pilot.withdraw(payer, d1.dealId, {terms_hash: d1.termsHash, signature: signStmt(payer, statements.withdraw(d1.termsHash))});
  assert.equal(res1.status, 'withdrawn');
  assert.equal(res1.cancellation.reason, 'not_delivered');

  // 2. Late delivery before payer withdraws succeeds with delivery.late = true, and payer can no longer withdraw (must accept or dispute).
  const d2 = await agreeDeal(payer, payee, 5, HOUR);
  w.advance(HOUR + 5000);
  const content = 'delivered 5s late', cSha = sha256(content);
  const deliv = await pilot.deliver(payee, d2.dealId, {
    terms_hash: d2.termsHash, title: 'report', content, sha256: cSha,
    signature: signStmt(payee, statements.deliver(d2.termsHash, cSha)),
  });
  assert.equal(deliv.status, 'delivered');
  assert.equal(deliv.delivery.late, true);
  await assert.rejects(
    pilot.withdraw(payer, d2.dealId, {terms_hash: d2.termsHash, reason: 'not_delivered', signature: signStmt(payer, statements.withdraw(d2.termsHash))}),
    e => e instanceof PilotError && e.code === 'wrong_state' && e.status === 409,
  );
});
