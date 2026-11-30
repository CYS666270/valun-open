import test from 'node:test';
import assert from 'node:assert/strict';
import {Client, MemoryStore, NETWORK, PILOT_DENOMINATION, TAB_PROTOCOL, TAB_RECEIPT_PROTOCOL, TAB_RAILS,
  TAB_RECEIPT_STATEMENT_PREFIX, tabReceiptStatement, basis, canonical, sha256Hex, bytesToHex, hexToBytes, utf8} from '../src/index.js';
import {testKey, fakeFetch} from './helpers.js';

const NOW = Date.parse('2026-11-29T12:00:00.000Z'), NFT = '11'.repeat(32), BASE = 'https://valun.invalid';
const key = name => {const secret = testKey(`tabs/${name}`); return {secret, pubkey: bytesToHex(basis.publicKey(secret))};};
const A = key('issuer'), B = key('creditor'), C = key('outsider');
const issuer = {id: 'vp_aaaaaaaaaaaa', handle: 'alice', pubkey: A.pubkey};
const creditor = {id: 'vp_bbbbbbbbbbbb', handle: 'bob', pubkey: B.pubkey};
function view() {
  const statement = {protocol: TAB_PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    as_of: new Date(NOW - 1000).toISOString(), party_a: issuer, party_b: creditor, gross_a_to_b: 20, gross_b_to_a: 5,
    residual: {issuer_id: issuer.id, issuer_pubkey: issuer.pubkey, creditor_id: creditor.id, creditor_pubkey: creditor.pubkey, amount: 15}};
  return {me: creditor, counterparty: issuer, statement, statement_hash: sha256Hex(canonical(statement)),
    settleable_residual: {direction: 'they_owe', issuer, creditor, amount: 10}, receipt_reconciliation_required: false,
    tracker_residual: 15, receipted_off_tracker: 0, unreceipted_residual: 15, tracker_mutated: false, meaning: 'acknowledgment only'};
}
const make = (fetch = fakeFetch({}), who = B, state = {}) => new Client({server: BASE, fetch, now: () => NOW,
  store: new MemoryStore({state: {participant_id: creditor.id, pubkey: who.pubkey, network: NETWORK,
    pins: {tracker_nft_id: NFT, denomination: PILOT_DENOMINATION}, ...state}, secret: bytesToHex(who.secret), token: 'test-token'})});
const code = name => e => e.code === name;

test('tabs: canonical statement hash is checked; receipt history uses an encoded counterparty', async () => {
  const v = view(), history = {receipts: [], tracker_mutated: false};
  const f = fakeFetch({'GET /pilot/v1/tabs?with=alice': {body: v}, 'GET /pilot/v1/tabs/receipts?with=alice%20%26%20bob': {body: history}});
  assert.deepEqual(await make(f).tab('alice'), v);
  assert.deepEqual(await make(f).tabReceipts(' alice & bob '), history);
  for (const bad of [{...v, statement_hash: '00'.repeat(32)}, {...v, statement: {...v.statement, gross_a_to_b: 21}}, {}, null]) {
    await assert.rejects(make(fakeFetch({'GET /pilot/v1/tabs?with=alice': {body: bad}})).tab('alice'), code('invalid_statement'));
  }
  const before = f.calls.length;
  await assert.rejects(make(f).tab(' '), code('invalid_field'));
  assert.equal(f.calls.length, before);
});

test('tabs: creditor signs canonical receipt locally with the exact server statement and POST body', async () => {
  const v = view(), preimage = '22'.repeat(32), proof = {payment_hash: sha256Hex(hexToBytes(preimage)), preimage, invoice: 'test-only'};
  const answer = {receipt: {id: 'recorded'}, tracker_mutated: false, tracker_residual: 15};
  const f = fakeFetch({'GET /pilot/v1/tabs?with=alice': {body: v}, 'POST /pilot/v1/tabs/receipts': {body: answer}});
  const c = make(f), before = structuredClone(c.state);
  assert.deepEqual(await c.recordTabReceipt('alice', 7, 'lightning-regtest', {proof}), answer);
  assert.deepEqual(c.state, before, 'receipt changes no local note or issued total');
  assert.equal(f.calls.length, 2);
  const body = f.calls[1].body;
  assert.deepEqual(Object.keys(body).sort(), ['receipt', 'signature', 'statement']);
  assert.deepEqual(body.statement, v.statement);
  assert.deepEqual(body.receipt, {protocol: TAB_RECEIPT_PROTOCOL, statement_hash: v.statement_hash,
    issuer_id: issuer.id, creditor_id: creditor.id, amount: 7, rail: 'lightning-regtest', proof, timestamp: new Date(NOW).toISOString()});
  const hash = sha256Hex(canonical(body.receipt));
  assert.equal(tabReceiptStatement(hash), TAB_RECEIPT_STATEMENT_PREFIX + hash);
  assert.equal(TAB_RECEIPT_STATEMENT_PREFIX, 'valun-pilot/tab-receipt/1\n');
  assert.ok(basis.verifyHex(body.signature, utf8(tabReceiptStatement(hash)), B.pubkey));
  assert.ok(!basis.verifyHex(body.signature, utf8(tabReceiptStatement(hash)), A.pubkey));
});

test('tabs: supplied envelope or raw statement avoids a read and canonicalizes independently', async () => {
  for (const supplied of [view(), view().statement]) {
    const f = fakeFetch({'POST /pilot/v1/tabs/receipts': {body: {tracker_mutated: false}}});
    await make(f).recordTabReceipt(issuer.id, 2, 'testnet-ack', {statement: supplied, proof: {reason: 'external satisfaction'}});
    assert.deepEqual(f.calls.map(x => x.key), ['POST /pilot/v1/tabs/receipts']);
  }
  assert.deepEqual(TAB_RAILS, ['lightning-regtest', 'lightning-signet', 'ergo-testnet', 'testnet-ack']);
});

test('tabs: mainnet rails are refused before any HTTP or signing, even without a connected profile', async () => {
  const f = fakeFetch({}), c = new Client({server: BASE, fetch: f});
  for (const rail of ['bitcoin-mainnet', 'lightning-mainnet']) await assert.rejects(c.recordTabReceipt('alice', 1, rail), code('mainnet_rail_disabled'));
  assert.deepEqual(f.calls, []);
});

test('tabs: creditor identity, direction, key, counterparty, hash, pins and available amount are checked before signing', async () => {
  const cases = [
    [v => {v.statement.residual.creditor_id = issuer.id;}, 'wrong_creditor'],
    [v => {v.settleable_residual.direction = 'you_owe';}, 'wrong_creditor'],
    [v => {v.statement.residual.creditor_pubkey = C.pubkey;}, 'key_changed'],
    [v => {v.counterparty = {...issuer, handle: 'eve'}; v.statement.party_a = v.counterparty;}, 'invalid_statement'],
    [v => {v.statement.network = 'another-network';}, 'invalid_statement'],
    [v => {v.statement.tracker_nft_id = '33'.repeat(32);}, 'invalid_statement'],
    [v => {v.statement.denomination = 'erg';}, 'invalid_statement'],
    [v => {v.settleable_residual.amount = 0;}, 'exceeds_settleable_residual'],
    [v => {v.receipt_reconciliation_required = true;}, 'receipt_reconciliation_required'],
  ];
  for (const [change, expected] of cases) {
    const v = view(); change(v); v.statement_hash = sha256Hex(canonical(v.statement));
    const f = fakeFetch({});
    await assert.rejects(make(f).recordTabReceipt('alice', 1, 'testnet-ack', {statement: v}), code(expected));
    assert.equal(f.calls.length, 0, expected);
  }
  const v = view(); v.statement_hash = '00'.repeat(32);
  const f = fakeFetch({});
  await assert.rejects(make(f).recordTabReceipt('alice', 1, 'testnet-ack', {statement: v}), code('invalid_statement'));
  assert.equal(f.calls.length, 0);
});

test('tabs: malformed proof and incorrect preimage never reach the server', async () => {
  for (const [proof, expected] of [
    [null, 'invalid_proof'], [[], 'invalid_proof'], [{payment_hash: '11'.repeat(32)}, 'invalid_proof'],
    [{preimage: '22'.repeat(32)}, 'invalid_proof'], [{payment_hash: '11'.repeat(32), preimage: '22'.repeat(32)}, 'invalid_preimage'],
    [{payment_hash: 'A'.repeat(64), preimage: '22'.repeat(32)}, 'invalid_proof'], [{value: Infinity}, 'invalid_proof'],
  ]) {
    const f = fakeFetch({});
    await assert.rejects(make(f).recordTabReceipt('alice', 1, 'testnet-ack', {statement: view(), proof}), code(expected));
    assert.equal(f.calls.length, 0);
  }
});

test('tabs: invalid amounts, test rails and timestamps are local refusals; HTTP failures preserve their code', async () => {
  const f = fakeFetch({});
  for (const amount of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) await assert.rejects(make(f).recordTabReceipt('alice', amount, 'testnet-ack'), code('invalid_field'));
  await assert.rejects(make(f).recordTabReceipt('alice', 1, 'bitcoin-testnet'), code('invalid_field'));
  for (const timestamp of [new Date(NOW + 1).toISOString(), new Date(NOW - 2000).toISOString(), '2026-11-29T12:00:00Z', 'never']) {
    await assert.rejects(make(f).recordTabReceipt('alice', 1, 'testnet-ack', {statement: view(), timestamp}), code('invalid_statement'));
  }
  assert.equal(f.calls.length, 0);
  const refused = fakeFetch({'POST /pilot/v1/tabs/receipts': {status: 409, body: {error: 'stale_statement', message: 'fetch a new statement'}}});
  await assert.rejects(make(refused).recordTabReceipt('alice', 1, 'testnet-ack', {statement: view()}), code('stale_statement'));
});
