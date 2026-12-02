import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {Client, MemoryStore, basis, bytesToHex, utf8, presentment, sha256Hex} from '../src/index.js';
import {runCli} from '../src/cli.js';

const secret = Buffer.alloc(32, 33), otherSecret = Buffer.alloc(32, 11);
const pk = bytesToHex(basis.publicKey(secret)), otherPk = bytesToHex(basis.publicKey(otherSecret));
const holder = 'vp_333333333333', issuer = 'vp_111111111111', dealId = 'vd_aaaaaaaaaaaaaaaa';
const now = Date.parse('2026-12-01T21:00:00Z');
const counter = presentment.buildCounter({issuerId: issuer, issuerPubkey: otherPk, services: [{service: 'review', title: 'Review', deliverable: 'Report', price: 5000000}], responseSlaHours: 24, maxConcurrentPresentments: 5, ttlDays: 30, now});
const body = presentment.buildPresentment({counter, holderId: holder, holderPubkey: pk, service: 'review', dealId, dealTermsHash: 'bb'.repeat(32), now});
const signature = bytesToHex(basis.sign(utf8(presentment.presentmentOpenStatement(presentment.bodyHash(body))), secret, pk));
const reportHash = sha256Hex('report');
function setup(state = 'delivered_on_time', own = holder) {
  const c = new Client({store: new MemoryStore({state: {participant_id: own, pubkey: pk, network: 'valun-testnet-1'}, secret: bytesToHex(secret), token: 'token'})});
  let reads = 0, runs = 0;
  c.presentmentGet = async () => ({...body, signature, state: ++reads > 1 && state === 'delivered_on_time' ? 'honored' : state});
  c.deal = async () => ({status: 'delivered', delivery: {content: 'report', sha256: reportHash}});
  c.verifiedAgreement = () => ({settlement_mode: 'bilateral_discharge', deal_id: dealId, network: 'valun-testnet-1', payer: {id: holder, pubkey: pk}, payee: {id: issuer}, price: {amount: body.amount}});
  c.decryptDealView = () => null;
  c.complete = async () => ({status: 'payment_due'});
  c.processConsents = async opts => { assert.equal(opts.valueSafeOnly, true); runs++; return {signed: [{}], refused: [], waiting: []}; };
  return {c, runs: () => runs};
}
test('accept presentment validates states, identity, agreement and honors a delivery', async () => {
  const {c, runs} = setup(); const r = await c.acceptPresentment(body.presentment_id, {wait: true, _sleep: async () => {}});
  assert.equal(r.honored, true); assert.equal(r.delivery_content, 'report'); assert.equal(r.completed_now, true); assert.equal(runs(), 1);
  for (const [state, code] of [['open', 'not_delivered'], ['protested', 'already_protested'], ['delivered_late', 'delivered_late']])
    await assert.rejects(setup(state).c.acceptPresentment(body.presentment_id), {code});
  await assert.rejects(setup('delivered_on_time', issuer).c.acceptPresentment(body.presentment_id), {code: 'not_holder'});
  assert.equal((await setup('delivered_late').c.acceptPresentment(body.presentment_id, {allowLate: true})).completed_now, true);
  const bad = setup().c; bad.verifiedAgreement = () => ({});
  await assert.rejects(bad.acceptPresentment(body.presentment_id), {code: 'bad_presentment'});
});
test('CLI waits, writes delivery, routes acceptance and bill withdrawal', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'w39-')), file = path.join(dir, 'out');
  const calls = [], output = [];
  const client = {presentNote: async o => { calls.push(o); return {presentment_id: body.presentment_id, honored: true, delivery_content: 'hello'}; },
    acceptPresentment: async (id, o) => { calls.push([id, o]); return {honored: true}; },
    billWithdraw: async id => {calls.push(id); return {repo: 'a/b', issue_number: 1};}};
  try {
    assert.equal(await runCli(['present', 'issuer', '--service', 'review', '--description', 'x', '--wait', '-o', file], {client, out: x => output.push(x)}), 0);
    assert.equal(fs.readFileSync(file, 'utf8'), 'hello'); assert.match(output.join('\n'), /Honored:/);
    assert.equal(await runCli(['accept-presentment', body.presentment_id, '--allow-late', '--wait'], {client, out: () => {}}), 0);
    assert.equal(calls[1][1].allowLate, true);
    assert.equal(await runCli(['bill', 'withdraw', 'vb_test'], {client, out: () => {}}), 0);
    assert.equal(await runCli(['present', 'issuer', '-o', file], {client, err: () => {}}), 2);
  } finally { fs.rmSync(dir, {recursive: true, force: true}); }
});

test('acceptance refuses forged records and stops for owner approval', async () => {
  const forged = setup().c;
  forged.presentmentGet = async () => ({...body, signature: '00'.repeat(64), state: 'delivered_on_time'});
  await assert.rejects(forged.acceptPresentment(body.presentment_id), {code: 'bad_presentment'});
  // Red-team P1-1: valid signature on a DIFFERENT presentment_id of the same holder must be refused.
  await assert.rejects(setup().c.acceptPresentment('vpr_ffffffffffffffff'), {code: 'bad_presentment'});
  // Red-team P1-2: tampered delivery content on an already-honored presentment must raise hash_mismatch.
  const tampered = setup('honored').c;
  tampered.deal = async () => ({status: 'note_issued', delivery: {content: 'tampered!', sha256: reportHash}});
  await assert.rejects(tampered.acceptPresentment(body.presentment_id), {code: 'hash_mismatch'});
  // Wrong key check:
  const wrongKey = setup().c;
  wrongKey.verifiedAgreement = () => ({settlement_mode: 'bilateral_discharge', deal_id: dealId, network: 'valun-testnet-1', payer: {id: holder, pubkey: otherPk}, payee: {id: issuer}, price: {amount: body.amount}});
  await assert.rejects(wrongKey.acceptPresentment(body.presentment_id), {code: 'wrong_key'});
  const held = setup().c;
  held.complete = async () => ({status: 'completion_awaiting_owner'});
  held.processConsents = async () => { throw Error('must not sign'); };
  const r = await held.acceptPresentment(body.presentment_id, {wait: true, _sleep: async () => { throw Error('must not sleep'); }});
  assert.equal(r.timed_out, false); assert.equal(r.honored, false);
});
test('CLI payout wait requires a paid status and validates timeout', async () => {
  const lines = [];
  const client = {acceptPayout: async (id, opts) => { assert.equal(opts.wait, true); return {status: 'delivered', timed_out: true}; }};
  assert.equal(await runCli(['gh', 'accept-payout', dealId, '--wait'], {client, out: x => lines.push(x)}), 1);
  assert.match(lines.join('\n'), /Timed out/);
  assert.equal(await runCli(['gh', 'accept-payout', dealId, '--timeout', 'NaN'], {client, err: () => {}}), 2);
});
