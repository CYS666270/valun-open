// #94 Phase 1: unit adversaries plus HTTP with real Basis v4.4.1 notes/signatures/set-off.
import {test} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import {Basis, makeSignerRunner} from '../lib/basis.mjs';
import {Pilot, PilotStore, DEFAULT_MANDATE, PILOT_TOKEN_ID, PILOT_DENOMINATION, NETWORK, PROTOCOL,
  canonical, sha256, termsHash, statements} from '../lib/pilot/core.mjs';
import {TAB_PROTOCOL, TAB_RECEIPT_PROTOCOL, tabReceiptStatement} from '../lib/pilot/tabs.mjs';
import {appendEntries, edgeKey} from '../lib/pilot/journal.mjs';
import {featuresFor} from '../lib/pilot/caps.mjs';
import {createPilotRoutes} from '../lib/pilot/http.mjs';
import {createHandler} from '../lib/http.mjs';
import {startTracker, runner, signerPath, capabilities, trackerSha256} from './tracker-harness.mjs';

const hex = n => crypto.randomBytes(n).toString('hex');
const textHex = s => Buffer.from(s).toString('hex');
const iso = t => new Date(t).toISOString();
const mockSign = (key, msg) => { const h = crypto.createHmac('sha256', key).update(msg).digest('hex'); return '02' + h + h; };
const bad = (code, status = undefined) => e => e.code === code && (status === undefined || e.status === status);

async function world(t, {real = null, now = Date.parse('2026-11-29T12:00:00.000Z'), options = {}} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-tabs-94-'));
  t.after(() => fs.rmSync(dir, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}));
  const notes = new Map(), clock = {t: now};
  const basis = real ?? {nft: '01'.repeat(32), denomination: PILOT_DENOMINATION,
    allNotes: async () => [...notes.values()].map(n => ({...n})),
    verify: async (key, msg, sig) => sig === mockSign(key, msg)};
  const opts = {basis, now: () => clock.t, log: () => {}, ...options};
  let pilot = new Pilot({store: new PilotStore(dir), ...opts});
  const tokens = new Map(), secrets = new Map();
  async function person(handle) {
    const k = real ? await real.keygen() : {pubkey_hex: '02' + hex(32), secret_hex: hex(32)};
    const agent = 'vpa_' + hex(32), owner = 'vpo_' + hex(32);
    const p = {id: 'vp_' + hex(6), handle, pubkey: k.pubkey_hex, display_name: handle, operator: 'tabs test', about: '', services: '',
      status: 'active', created_at: iso(clock.t), owner_token_hash: sha256(owner), agent_token_hash: sha256(agent), enrollment: null,
      mandate: {...DEFAULT_MANDATE, approve_above: 1000, max_issue_per_deal: 1000, max_issue_outstanding: 5000,
        max_accept_per_deal: 1000, max_accept_per_issuer: 5000, auto_clear: true, novate_own_debt: true,
        accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked'},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(clock.t), last_seen_owner: null};
    pilot.s.participants[p.id] = p;
    tokens.set(p.id, {agent, owner}); secrets.set(p.pubkey, k.secret_hex);
    pilot.save(); return p;
  }
  const sign = async (p, text) => real ? real.signHex(p.pubkey, textHex(text), secrets.get(p.pubkey)) : mockSign(p.pubkey, textHex(text));
  const a = await person('tabs-alice'), b = await person('tabs-bob'), c = await person('tabs-carol');
  const note = (i, r, total, {redeemed = 0, timestamp = clock.t - 3000, denomination = basis.denomination} = {}) => {
    notes.set(edgeKey(i.pubkey, r.pubkey) + denomination, {issuer_pubkey: i.pubkey, recipient_pubkey: r.pubkey,
      amount_collected: String(total), amount_redeemed: String(redeemed), timestamp, denomination});
  };
  async function receipt(amount, {view = null, proof = {}, rail = 'testnet-ack', signer = b, more = {}} = {}) {
    const v = view ?? await pilot.tabStatement(a, b.id);
    const r = {protocol: TAB_RECEIPT_PROTOCOL, statement_hash: v.statement_hash, issuer_id: a.id, creditor_id: b.id,
      amount, rail, proof, timestamp: iso(clock.t), ...more};
    return {statement: v.statement, receipt: r, signature: await sign(signer, tabReceiptStatement(sha256(canonical(r))))};
  }
  async function server() {
    const s = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: '.',
      pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000}})}));
    t.after(() => { s.closeAllConnections(); s.close(); });
    await new Promise(resolve => s.listen(0, '127.0.0.1', resolve));
    return async (method, url, body, p = a, role = 'agent') => {
      const r = await fetch(`http://127.0.0.1:${s.address().port}/pilot/v1${url}`, {method,
        headers: {'content-type': 'application/json', ...(p ? {authorization: `Bearer ${tokens.get(p.id)[role]}`} : {})},
        ...(body === undefined ? {} : {body: JSON.stringify(body)})});
      return {status: r.status, body: await r.json()};
    };
  }
  return {get pilot() { return pilot; }, a, b, c, clock, basis, notes, note, sign, receipt, server, tokens, person, secrets, dir,
    reload() { pilot = new Pilot({store: new PilotStore(dir), ...opts}); return pilot; }};
}

test('canonical statement: multi-deal, applied loops, both directions, old keys, denomination and redemption', async t => {
  const w = await world(t), {pilot, a, b, c} = w;
  a.past_pubkeys.push({pubkey: '03' + 'ad'.repeat(32)});
  w.note(a, b, 100, {redeemed: 10}); w.note({pubkey: a.past_pubkeys[0].pubkey}, b, 30); w.note(b, a, 20);
  w.note(a, c, 999); w.note(a, b, 999, {denomination: 'erg'});
  for (const [id, payer, payee, amount, status] of [
    ['vd_one', a, b, 40, 'note_issued'], ['vd_two', a, b, 60, 'note_issued'], ['vd_three', b, a, 40, 'paid_by_transfer'],
    ['vd_other', a, c, 50, 'note_issued'], ['vd_open', a, b, 9, 'agreed']]) {
    pilot.s.deals[id] = {id, payer: payer.id, payee: payee.id, status, versions: [], journal_seq: 1,
      agreement: {terms: {price: {amount}, service: {title: id}}}};
  }
  pilot.s.setoffs.vs_done = {id: 'vs_done', members: [a.id, b.id], state: 'applied', amount: 20, applied_at: iso(w.clock.t - 2000)};
  pilot.s.setoffs.vs_pending = {id: 'vs_pending', members: [a.id, b.id], state: 'collecting', amount: 12};
  pilot.s.setoffs.vs_other = {id: 'vs_other', members: [a.id, c.id], state: 'applied', amount: 5};
  const x = await pilot.tabStatement(a, b.id), y = await pilot.tabStatement(b, a.handle);
  assert.equal(x.statement.protocol, TAB_PROTOCOL);
  assert.deepEqual(x.statement, y.statement, 'canonical party order is independent of the caller');
  assert.equal(x.statement_hash, sha256(canonical(x.statement)));
  assert.match(x.statement_hash, /^[0-9a-f]{64}$/);
  assert.equal(x.statement_hash, (await pilot.tabStatement(a, b.handle)).statement_hash);
  assert.equal(x.statement.network, NETWORK);
  assert.equal(x.statement.tracker_nft_id, w.basis.nft);
  assert.equal(x.statement.denomination, w.basis.denomination);
  assert.deepEqual([x.gross_owed_by_you, x.gross_owed_to_you, x.tracker_residual, x.settleable_residual.amount], [120, 20, 100, 100]);
  assert.equal(x.settleable_residual.direction, 'you_owe'); assert.equal(y.settleable_residual.direction, 'they_owe');
  assert.deepEqual(x.netted_loops, [{id: 'vs_done', amount: 20, applied_at: iso(w.clock.t - 2000)}]);
  assert.deepEqual([x.deals_between.count, x.deals_between.by_you.count, x.deals_between.by_you.amount, x.deals_between.to_you.count], [3, 2, 100, 1]);
  // Hash is also independent of the ledger's row order.
  const oldRead = w.basis.allNotes; w.basis.allNotes = async () => (await oldRead()).reverse();
  assert.equal(x.statement_hash, (await pilot.tabStatement(a, b.id)).statement_hash);
  w.note(b, a, 120);
  const even = await pilot.tabStatement(a, b.id);
  assert.equal(even.settleable_residual.direction, 'even'); assert.equal(even.statement.residual.issuer_id, null);
});

test('verified partial and full receipts persist while every tracker total remains unchanged', async t => {
  const w = await world(t), {a, b} = w;
  w.note(a, b, 100);
  const before = await w.basis.allNotes(), preimage = '12'.repeat(32), payment_hash = sha256(Buffer.from(preimage, 'hex'));
  const body = await w.receipt(35, {rail: 'lightning-signet', proof: {preimage, payment_hash}});
  const out = await w.pilot.recordTabReceipt(a, body);
  assert.equal(out.receipt.preimage_verified, true);
  assert.equal(out.receipt.creditor_pubkey, b.pubkey);
  assert.deepEqual([out.tracker_residual, out.receipted_off_tracker, out.unreceipted_residual], [100, 35, 65]);
  assert.equal(out.tracker_mutated, false); assert.match(out.how_to_retire_on_tracker.setoff, /\/notes\/setoff/);
  body.receipt.amount = 99;
  assert.equal(w.pilot.s.tab_receipts[0].receipt.amount, 35, 'stored data cannot be changed through the caller body');
  const p = w.reload(), x = await p.tabStatement(p.participant(a.id), b.id);
  assert.deepEqual([x.tracker_residual, x.receipted_off_tracker, x.unreceipted_residual, x.settleable_residual.amount], [100, 35, 65, 65]);
  assert.equal(p.s.tab_receipts.length, 1);
  const full = await w.receipt(65, {proof: {ack: 'remaining claim satisfied'}});
  const done = await p.recordTabReceipt(p.participant(b.id), full);
  assert.equal(done.receipt.preimage_verified, false);
  assert.deepEqual([done.tracker_residual, done.receipted_off_tracker, done.unreceipted_residual], [100, 100, 0]);
  assert.deepEqual(await w.basis.allNotes(), before);
  const list = p.tabReceipts(a, b.id); list.receipts[0].receipt.amount = 1;
  assert.equal(p.s.tab_receipts[0].receipt.amount, 35, 'listing does not expose mutable state');
});

test('receipt refusals: wrong signer/direction, tampering, stale/cross-network statement, future time and invalid amounts', async t => {
  const w = await world(t), {pilot, a, b, c} = w; w.note(a, b, 100);
  await assert.rejects(pilot.recordTabReceipt(a, await w.receipt(10, {signer: a})), bad('bad_signature', 403));
  await assert.rejects(pilot.recordTabReceipt(c, await w.receipt(10)), bad('forbidden', 403));
  for (const amount of [0, -1, 1.5, '1', Number.MAX_SAFE_INTEGER + 1])
    await assert.rejects(pilot.recordTabReceipt(a, await w.receipt(amount)), bad('invalid_field'));
  await assert.rejects(pilot.recordTabReceipt(a, await w.receipt(101)), bad('exceeds_settleable_residual'));
  const body = await w.receipt(10); body.receipt.amount = 11;
  await assert.rejects(pilot.recordTabReceipt(a, body), bad('bad_signature'));
  const wrong = await w.receipt(10, {signer: a, more: {issuer_id: b.id, creditor_id: a.id}});
  await assert.rejects(pilot.recordTabReceipt(a, wrong), bad('wrong_creditor'));
  const tampered = await w.receipt(10); tampered.statement.gross_a_to_b++;
  await assert.rejects(pilot.recordTabReceipt(a, tampered), bad('invalid_statement'));
  const cross = await pilot.tabStatement(a, b.id); cross.statement.network = 'other-network'; cross.statement_hash = sha256(canonical(cross.statement));
  await assert.rejects(pilot.recordTabReceipt(a, await w.receipt(10, {view: cross})), bad('stale_statement'));
  await assert.rejects(pilot.recordTabReceipt(a, await w.receipt(10, {more: {timestamp: iso(w.clock.t + 1)}})), bad('invalid_field'));
  const stale = await w.receipt(10); w.note(a, b, 101);
  await assert.rejects(pilot.recordTabReceipt(a, stale), bad('stale_statement'));
  assert.equal(pilot.s.tab_receipts.length, 0);
});

test('preimage verification, strict test rails, receipt and payment reuse across statements/rails/pairs', async t => {
  const w = await world(t), {pilot, a, b, c} = w; w.note(a, b, 100); w.note(c, b, 100);
  const preimage = 'ab'.repeat(32), payment_hash = sha256(Buffer.from(preimage, 'hex'));
  await assert.rejects(pilot.recordTabReceipt(a, await w.receipt(10, {proof: {preimage: '00'.repeat(32), payment_hash}})), bad('invalid_preimage'));
  for (const proof of [{preimage}, {payment_hash}, {preimage: 'abc', payment_hash}, {preimage: [preimage], payment_hash}])
    await assert.rejects(pilot.recordTabReceipt(a, await w.receipt(10, {proof})), bad('invalid_proof'));
  for (const rail of ['bitcoin-mainnet', 'lightning-mainnet'])
    await assert.rejects(pilot.recordTabReceipt(a, await w.receipt(10, {rail})), bad('mainnet_rail_disabled', 400));
  await assert.rejects(pilot.recordTabReceipt(a, await w.receipt(10, {rail: 'cash'})), bad('invalid_field'));
  const body = await w.receipt(10, {rail: 'lightning-regtest', proof: {preimage, payment_hash}});
  await pilot.recordTabReceipt(b, body);
  await assert.rejects(pilot.recordTabReceipt(b, body), bad('receipt_replayed', 409));
  w.clock.t++;
  await assert.rejects(pilot.recordTabReceipt(a, await w.receipt(11, {rail: 'lightning-signet', proof: {preimage, payment_hash}})), bad('payment_replayed', 409));
  const view = await pilot.tabStatement(c, b.id);
  await assert.rejects(pilot.recordTabReceipt(c, await w.receipt(10, {view, more: {issuer_id: c.id}, proof: {preimage, payment_hash}})), bad('payment_replayed'));
  const fresh = await w.receipt(1, {rail: 'ergo-testnet', proof: {tx_id: 'external-test-receipt'}});
  assert.equal((await pilot.recordTabReceipt(b, fresh)).receipt.preimage_verified, false);
});

test('held-for-backers allocation across keys and duplicate/concurrent capacity cannot be forgiven', async t => {
  const w = await world(t), {pilot, a, b} = w;
  const old = {pubkey: '03' + 'cd'.repeat(32)}; a.past_pubkeys.push(old);
  w.note(old, b, 40); w.note(a, b, 60);
  // Same paid-on-pair source used by heldForBackers (#107/#139), allocated old-key first.
  pilot.guarantees.paidOnPair = (i, c) => i === a.id && c === b.id ? 70 : 0;
  const v = await pilot.tabStatement(a, b.id);
  assert.equal(v.held_for_backers.owed_by_you, 70); assert.equal(v.settleable_residual.amount, 30);
  await assert.rejects(pilot.recordTabReceipt(b, await w.receipt(31)), bad('exceeds_settleable_residual'));
  const bodies = await Promise.all([w.receipt(20, {proof: {id: 'first'}}), w.receipt(20, {proof: {id: 'second'}})]);
  const results = await Promise.allSettled(bodies.map(x => pilot.recordTabReceipt(b, x)));
  assert.equal(results.filter(x => x.status === 'fulfilled').length, 1);
  assert.equal(results.find(x => x.status === 'rejected').reason.code, 'exceeds_settleable_residual');
  assert.equal(pilot.s.tab_receipts[0].allocations.length, 1);
  assert.equal(pilot.s.tab_receipts[0].allocations[0].edge, edgeKey(a.pubkey, b.pubkey));
  assert.equal((await pilot.tabStatement(a, b.id)).settleable_residual.amount, 10);
  await pilot.recordTabReceipt(a, await w.receipt(10));
  const end = await pilot.tabStatement(a, b.id);
  assert.deepEqual([end.tracker_residual, end.receipted_off_tracker, end.unreceipted_residual, end.settleable_residual.amount], [100, 30, 70, 0]);
});

test('rotation requires the current creditor key; old receipts remain verifiable with their stored key', async t => {
  const w = await world(t), {pilot, a, b} = w; w.note(a, b, 100);
  const signed = await w.receipt(20), old = {...b};
  b.past_pubkeys.push({pubkey: b.pubkey}); b.pubkey = '03' + hex(32);
  await assert.rejects(pilot.recordTabReceipt(a, signed), bad('bad_signature'));
  const fresh = await w.receipt(20, {signer: old});
  await assert.rejects(pilot.recordTabReceipt(a, fresh), bad('bad_signature'));
  const out = await pilot.recordTabReceipt(a, await w.receipt(20));
  assert.equal(out.receipt.creditor_pubkey, b.pubkey);
  assert.equal(out.receipt.allocations[0].edge, edgeKey(a.pubkey, old.pubkey));
});

test('tracker reductions never silently retire receipts or hide reissued debt; unsafe tracker amounts fail closed', async t => {
  const w = await world(t), {pilot, a, b} = w; w.note(a, b, 100);
  await pilot.recordTabReceipt(a, await w.receipt(100));
  w.note(a, b, 0, {timestamp: w.clock.t - 1000});
  let v = await pilot.tabStatement(a, b.id);
  assert.equal(v.tracker_residual, 0); assert.equal(v.receipts_by_direction.owed_by_you, 100);
  assert.equal(v.receipt_reconciliation_required, true);
  w.note(a, b, 100, {timestamp: w.clock.t - 500});
  v = await pilot.tabStatement(a, b.id);
  assert.equal(v.unreceipted_residual, null); assert.equal(v.settleable_residual.amount, 0);
  await assert.rejects(pilot.recordTabReceipt(a, await w.receipt(1)), bad('receipt_reconciliation_required'));
  w.note(a, b, Number.MAX_SAFE_INTEGER + 1);
  await assert.rejects(pilot.tabStatement(a, b.id), bad('tab_amount_unavailable', 503));
});

test('opposite debt after an 80 receipt on 100 requires reconciliation when the raw balance flips to 10', async t => {
  const w = await world(t), {pilot, a, b} = w;
  w.note(a, b, 100);
  await pilot.recordTabReceipt(b, await w.receipt(80));
  assert.equal((await pilot.tabStatement(a, b.id)).unreceipted_residual, 20);
  w.note(b, a, 110, {timestamp: w.clock.t - 1000});
  appendEntries(pilot, [{kind: 'issue', delta: 110, total_after: 110, timestamp: w.clock.t - 1000,
    issuer_pubkey: b.pubkey, recipient_pubkey: a.pubkey}]);
  const before = await w.basis.allNotes(), receipts = structuredClone(pilot.s.tab_receipts);
  const call = await w.server();
  const body = await w.receipt(10, {signer: a, more: {issuer_id: b.id, creditor_id: a.id}});
  const refused = await call('POST', '/tabs/receipts', body, b);
  assert.deepEqual([refused.status, refused.body.error], [409, 'receipt_reconciliation_required']);
  for (const p of [pilot, w.reload()]) {
    const x = await p.tabStatement(p.participant(a.id), b.id), y = await p.tabStatement(p.participant(b.id), a.id);
    assert.deepEqual(x.statement, y.statement);
    for (const v of [x, y]) {
      assert.deepEqual([v.tracker_residual, v.statement.residual.amount, v.receipted_off_tracker], [10, 10, 0]);
      assert.deepEqual([v.receipt_reconciliation_required, v.unreceipted_residual, v.settleable_residual.amount], [true, null, 0]);
    }
    assert.deepEqual(x.receipts_by_direction, {owed_by_you: 80, owed_to_you: 0});
    assert.deepEqual(y.receipts_by_direction, {owed_by_you: 0, owed_to_you: 80});
    assert.equal(x.gross_owed_to_you - x.receipts_by_direction.owed_to_you
      - (x.gross_owed_by_you - x.receipts_by_direction.owed_by_you), 90, 'directional receipts retain the effective claim');
    for (const submitter of [a, b])
      await assert.rejects(p.recordTabReceipt(p.participant(submitter.id), body), bad('receipt_reconciliation_required', 409));
    assert.deepEqual(p.s.tab_receipts, receipts, 'refusals leave the signed history intact');
  }
  assert.deepEqual(await w.basis.allNotes(), before, 'reconciliation never rewrites tracker debt');
});

test('opposite debt reconciles as soon as it exceeds the unreceipted balance, including a raw zero', async t => {
  for (const opposite of [10, 20, 21, 100]) await t.test(`opposite debt ${opposite}`, async t => {
    const w = await world(t), {pilot, a, b} = w;
    w.note(a, b, 100);
    await pilot.recordTabReceipt(b, await w.receipt(80));
    const stale = await w.receipt(1);
    w.note(b, a, opposite);
    const v = await pilot.tabStatement(a, b.id), raw = 100 - opposite, reconcile = opposite > 20;
    assert.equal(v.tracker_residual, raw);
    assert.equal(v.receipt_reconciliation_required, reconcile);
    assert.deepEqual(v.receipts_by_direction, {owed_by_you: 80, owed_to_you: 0});
    assert.equal(v.unreceipted_residual, reconcile && raw > 0 ? null : Math.max(0, raw - 80));
    assert.equal(v.settleable_residual.amount, Math.max(0, 20 - opposite));
    await assert.rejects(pilot.recordTabReceipt(b, stale), bad('stale_statement', 409));
    if (reconcile) {
      await assert.rejects(pilot.recordTabReceipt(b, await w.receipt(1)), bad('receipt_reconciliation_required', 409));
    } else if (opposite === 10) {
      const out = await pilot.recordTabReceipt(b, await w.receipt(10));
      assert.deepEqual([out.tracker_residual, out.receipted_off_tracker, out.unreceipted_residual], [90, 90, 0]);
    } else {
      await assert.rejects(pilot.recordTabReceipt(b, await w.receipt(1)), bad('exceeds_settleable_residual'));
    }
  });
});

test('new journaled deals extend the tab; reduction/reissue and unjournaled replacements require reconciliation', async t => {
  const w = await world(t), {pilot, a, b} = w;
  const journal = (kind, delta, total, timestamp) => appendEntries(pilot, [{kind, delta, total_after: total, timestamp,
    issuer_pubkey: a.pubkey, recipient_pubkey: b.pubkey}]);
  w.note(a, b, 100); journal('issue', 100, 100, w.clock.t - 3000);
  await pilot.recordTabReceipt(a, await w.receipt(40));
  w.note(a, b, 150, {timestamp: w.clock.t - 2000}); journal('issue', 50, 150, w.clock.t - 2000);
  const growing = await pilot.tabStatement(a, b.id);
  assert.deepEqual([growing.receipt_reconciliation_required, growing.tracker_residual, growing.receipted_off_tracker, growing.unreceipted_residual], [false, 150, 40, 110]);
  await pilot.recordTabReceipt(b, await w.receipt(10));
  journal('setoff', -40, 110, w.clock.t - 1500);
  w.note(a, b, 170, {timestamp: w.clock.t - 1000}); journal('issue', 60, 170, w.clock.t - 1000);
  assert.equal((await pilot.tabStatement(a, b.id)).unreceipted_residual, null, 'even a larger final total cannot erase the earlier reduction');
  const other = await world(t); other.note(other.a, other.b, 100);
  await other.pilot.recordTabReceipt(other.a, await other.receipt(100));
  other.note(other.a, other.b, 200, {timestamp: other.clock.t - 2000});
  assert.equal((await other.pilot.tabStatement(other.a, other.b.id)).unreceipted_residual, null, 'an unjournaled change cannot prove absence of a reduction/reissue');
});

test('legacy migration, persistence failure rollback and serial replay checks', async t => {
  const w = await world(t), {pilot, a, b} = w; w.note(a, b, 100);
  delete pilot.s.tab_receipts; pilot.store.save();
  let p = w.reload();
  assert.deepEqual(p.s.tab_receipts, []);
  assert.deepEqual(JSON.parse(fs.readFileSync(p.store.file, 'utf8')).tab_receipts, []);
  const signed = await w.receipt(10), save = p.store.save;
  p.store.save = () => { throw Error('disk failed'); };
  await assert.rejects(p.recordTabReceipt(p.participant(a.id), signed), /disk failed/);
  assert.equal(p.s.tab_receipts.length, 0);
  p.store.save = save;
  const results = await Promise.allSettled([p.recordTabReceipt(a, signed), p.recordTabReceipt(b, signed)]);
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal(results.find(r => r.status === 'rejected').reason.code, 'receipt_replayed');
  p = w.reload();
  await assert.rejects(p.recordTabReceipt(a, signed), bad('receipt_replayed'));
  assert.equal(p.s.tab_receipts.length, 1);
});

test('HTTP authentication, receipt privacy, mainnet refusals and info compatibility', async t => {
  const w = await world(t), {a, b, c} = w; w.note(a, b, 100);
  const call = await w.server();
  for (const route of ['/tabs?with=' + b.id, '/tabs/receipts?with=' + b.id]) assert.equal((await call('GET', route, undefined, null)).status, 401);
  const tab = await call('GET', '/tabs?with=' + b.handle, undefined, a, 'owner');
  assert.equal(tab.status, 200); assert.equal(tab.body.tracker_residual, 100);
  assert.equal((await call('GET', '/tabs')).status, 400);
  assert.equal((await call('GET', '/tabs?with=unknown')).status, 404);
  assert.equal((await call('GET', '/tabs?with=' + a.id)).status, 400);
  assert.equal((await call('POST', '/tabs/receipts', await w.receipt(20), c)).status, 403);
  for (const rail of ['bitcoin-mainnet', 'lightning-mainnet']) {
    const r = await call('POST', '/tabs/receipts', await w.receipt(20, {rail}));
    assert.deepEqual([r.status, r.body.error], [400, 'mainnet_rail_disabled']);
  }
  const r = await call('POST', '/tabs/receipts', await w.receipt(20), b, 'owner');
  assert.equal(r.status, 201); assert.equal(r.body.tracker_mutated, false);
  const mine = await call('GET', '/tabs/receipts?with=' + a.id, undefined, b, 'owner');
  assert.equal(mine.body.receipts.length, 1);
  assert.equal((await call('GET', '/tabs/receipts?with=' + b.id, undefined, c)).body.receipts.length, 0);
  const info = await call('GET', '/info', undefined, null);
  assert.equal(info.body.tab_statements, undefined); assert.equal(info.body.features, undefined);
  assert.deepEqual(featuresFor('on'), ['bound_notes/1', 'circulation/1', 'guarantees/1', 'mandates/1']);
});

test('real v4.4.1 HTTP: completed deals, signed set-off, preimage receipt and reload leave the residual on tracker', async t => {
  const tracker = await startTracker(3194, {servedTokenId: PILOT_TOKEN_ID});
  t.after(() => tracker.stop());
  const basis = new Basis({trackerUrl: tracker.url, trackerNftId: tracker.nft, denomination: PILOT_DENOMINATION,
    runSigner: makeSignerRunner({mode: runner, signerPath})});
  const caps = await capabilities(tracker.url), pin = await trackerSha256();
  if (caps?.commit !== '7c3c0db093f9292cc887e27860075599e8706a8e') return t.skip('this gate runs against tracker v4.4.1');
  const w = await world(t, {real: basis, now: Date.now() - 60000,
    options: {circulation: 'on', trackerCaps: caps, trackerSha256: pin}}), {pilot, a, b} = w;
  assert.equal(pilot.mode, 'on');
  async function issue(payer, payee, amount) {
    w.clock.t += 5000;
    const terms = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: tracker.nft, denomination: basis.denomination,
      deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: payer.id,
      payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
      service: {title: 'Tab work', description: 'A completed test service', deliverable: 'text'}, price: {amount, unit: pilot.unit},
      consideration: 'credit_note_on_delivery_accepted', deliver_by: iso(w.clock.t + 864e5), offer_expires_at: iso(w.clock.t + 3600e3)};
    const h = termsHash(terms), d = terms.deal_id, content = 'completed ' + d, dh = sha256(content);
    await pilot.propose(payer, {terms, signature: await w.sign(payer, statements.propose(h))});
    await pilot.accept(payee, d, {terms_hash: h, signature: await w.sign(payee, statements.accept(h))});
    await pilot.deliver(payee, d, {terms_hash: h, content, signature: await w.sign(payee, statements.deliver(h, dh))});
    const tpl = await pilot.noteTemplate(payer, d, {bound: true});
    await pilot.complete(payer, d, {terms_hash: h, deliverable_sha256: dh, signature: await w.sign(payer, statements.complete(h, dh)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp,
        signature: await basis.signHex(payer.pubkey, tpl.message_hex, w.secrets.get(payer.pubkey)),
        prior_signature: await basis.signHex(payer.pubkey, tpl.prior_message_hex, w.secrets.get(payer.pubkey))}});
    assert.equal(pilot.deal(d).status, 'note_issued');
  }
  await issue(a, b, 70); await issue(a, b, 50); await issue(b, a, 40);
  w.clock.t += 5000;
  const timestamp = Math.floor((w.clock.t - 2000) / 1000) * 1000 + 998, edges = [], entries = [];
  for (const [i, r] of [[a, b], [b, a]]) {
    const n = await basis.note(i.pubkey, r.pubkey), total = Number(n.amount_collected) - 40;
    const msg = (await basis.noteMessage({issuer: i.pubkey, recipient: r.pubkey, total, timestamp})).message_hex;
    const sig = await basis.signHex(i.pubkey, msg, w.secrets.get(i.pubkey));
    edges.push({issuer_pubkey: i.pubkey, recipient_pubkey: r.pubkey, decrease: 40, timestamp, issuer_signature: sig,
      recipient_signature: await basis.signHex(r.pubkey, msg, w.secrets.get(r.pubkey))});
    entries.push({kind: 'setoff', ref: 'vs_' + '94'.repeat(8), issuer_pubkey: i.pubkey, recipient_pubkey: r.pubkey,
      delta: -40, total_after: total, timestamp, signature: sig});
  }
  const setoff = await basis.setoff({denomination: basis.denomination, timestamp, edges});
  assert.equal(setoff.success, true, JSON.stringify(setoff));
  appendEntries(pilot, entries);
  const id = entries[0].ref;
  pilot.s.setoffs[id] = {id, state: 'applied', members: [a.id, b.id], amount: 40, applied_at: iso(w.clock.t), edges: []}; pilot.save();
  const call = await w.server();
  const info = await call('GET', '/info');
  assert.deepEqual(info.body.features, ['bound_notes/1', 'circulation/1', 'guarantees/1', 'mandates/1']);
  assert.equal(info.body.tab_statements.protocol, TAB_PROTOCOL);
  const v = (await call('GET', '/tabs?with=' + b.id)).body;
  assert.deepEqual([v.gross_owed_by_you, v.gross_owed_to_you, v.tracker_residual, v.deals_between.count], [80, 0, 80, 3]);
  assert.deepEqual(v.netted_loops, [{id, amount: 40, applied_at: iso(w.clock.t)}]);
  assert.equal(v.statement_hash, (await call('GET', '/tabs?with=' + a.handle, undefined, b)).body.statement_hash);
  const before = await basis.note(a.pubkey, b.pubkey), preimage = hex(32), proof = {preimage, payment_hash: sha256(Buffer.from(preimage, 'hex'))};
  const body = await w.receipt(30, {view: v, rail: 'lightning-signet', proof});
  const recorded = await call('POST', '/tabs/receipts', body);
  assert.equal(recorded.status, 201, JSON.stringify(recorded.body)); assert.equal(recorded.body.receipt.preimage_verified, true);
  assert.deepEqual(await basis.note(a.pubkey, b.pubkey), before);
  assert.equal((await call('POST', '/tabs/receipts', body)).body.error, 'receipt_replayed');
  const p = w.reload(), restored = await p.tabStatement(p.participant(a.id), b.id);
  assert.deepEqual([restored.tracker_residual, restored.receipted_off_tracker, restored.unreceipted_residual], [80, 30, 50]);
  const stored = p.s.tab_receipts[0];
  assert.equal(await basis.verify(stored.creditor_pubkey, textHex(tabReceiptStatement(stored.receipt_hash)), stored.signature), true);
});
