import assert from 'node:assert/strict';
import {test} from 'node:test';
import {avl, bytesToHex, canonical, sha256Hex, Client, MemoryStore, ValunError, verifyCardPacket, verifyCardProof} from '../src/index.js';
import {fakeFetch} from './helpers.js';

const A = `02${'11'.repeat(32)}`, B = `03${'22'.repeat(32)}`, C = `02${'33'.repeat(32)}`;
const ID = 'vp_' + 'ab'.repeat(6), NFT = 'cd'.repeat(32), BASE = 'https://valun.invalid';
const KEY_OWNERSHIP = 'that agent_pubkeys a verified signed mandate does not name (unproved_agent_pubkeys: earlier or '
  + 'unrelated keys) belong to this agent';
const LIMITS = ['that unlisted edges are absent', 'redemptions or outstanding balances', 'mandate authenticity', KEY_OWNERSHIP, 'solvency'];
const hashCard = card => sha256Hex(canonical({card: card.card, network: card.network, agent: card.agent.id, mandate: card.mandate}));

function packet({empty = false, absent = false, token = false, total = '18446744073709551615'} = {}) {
  const denomination = token ? `token:${'ef'.repeat(32)}` : 'erg';
  const rows = empty || absent ? [] : [{issuer_pubkey: A, recipient_pubkey: B, denomination, total}];
  const tree = avl.buildTree(rows), key = bytesToHex(avl.debtKey(A, B, denomination));
  const card = {card: 1, network: 'valun-testnet-1', agent: {id: ID, handle: 'alice'}, mandate: {version: 2, objective: 'Buy notes. 🪙', per_deal: 100},
    anchor_proof: {protocol: 'valun-card-proof/1', construction: 'basis-avl/1', proof_protocol: avl.PROOF_PROTOCOL,
      tracker_nft_id: NFT, denomination, tree: 'committed', tree_digest: tree.digest, r5_hex: avl.r5Hex(tree.digest), note_count: rows.length,
      chain_anchor: {on_chain: true, confirmed_box_id: 'da'.repeat(32), confirmed_height: 400, confirmed_digest: tree.digest,
        matches_confirmed_box: true, live_digest: tree.digest, live_matches_confirmed_box: true, pending_tx_id: null},
      agent_pubkeys: [A], edges: empty ? [] : [{direction: 'owes', issuer_pubkey: A, recipient_pubkey: B, debt_key: key,
        recorded_total: absent ? null : rows[0].total, live_total: absent ? '0' : rows[0].total, redeemed_total: '0', outstanding: '0',
        avl_proof: avl.proveKey(tree, key)}]}};
  card.card_hash = hashCard(card);
  return card;
}

test('verifyCardPacket verifies exact membership, nonmembership, token denominations and empty packets with explicit scope', () => {
  assert.equal(verifyCardProof, verifyCardPacket);
  for (const args of [{}, {absent: true}, {token: true}, {empty: true}, {total: '0'}, {total: '9007199254740993'}]) {
    const card = packet(args), anchor = card.anchor_proof, result = verifyCardPacket(card, {expectedDigest: anchor.r5_hex, expectedTrackerNft: NFT});
    assert.equal(result.valid, true, result.reason);
    assert.equal(result.card_hash, card.card_hash);
    assert.equal(result.digest, anchor.tree_digest);
    assert.equal(result.tracker_nft_id, NFT);
    assert.equal(result.edge_count, anchor.edges.length);
    assert.equal(result.edge_coverage, 'server_supplied_only');
    assert.deepEqual(result.does_not_prove, LIMITS);
    // No signed mandate: nothing binds the listed key to the agent, so no edge is key-bound.
    assert.deepEqual([result.mandate_verified, result.mandate_in_force, result.mandate_agent_pubkey], [false, false, null]);
    assert.deepEqual(result.unproved_agent_pubkeys, [A]);
    assert.ok(result.edges.every(e => e.key_bound === false && e.direction === 'owes'));
    assert.equal(verifyCardPacket(card, {expectedDigest: anchor.tree_digest}).valid, true);
    assert.equal(verifyCardPacket(card).valid, true);
    assert.equal(verifyCardPacket(card, {strictIdentity: true}).code, 'unbound_agent_pubkeys');
  }
});

test('card hash binds mandate fields and exact ECMAScript canonical Unicode', () => {
  const card = packet();
  card.mandate.per_deal++;
  assert.equal(verifyCardPacket(card).code, 'card_hash_mismatch');
  card.card_hash = hashCard(card);
  assert.equal(verifyCardPacket(card).valid, true, 'a hash binds content without authenticating the mandate');
  card.room = {outstanding: 999};
  card.anchor_proof.edges[0].redeemed_total = '999999';
  card.anchor_proof.edges[0].outstanding = '999999';
  assert.equal(verifyCardPacket(card).valid, true, 'room, redemptions and outstanding are outside this proof');
});

test('card verifier rejects protocol, root, key, scope, proof, exact-total and tracker tampering', () => {
  const mutations = [
    c => { c.anchor_proof.protocol = 'valun-card-proof/2'; }, c => { c.anchor_proof.construction = 'other'; },
    c => { c.anchor_proof.proof_protocol = 'other'; }, c => { c.anchor_proof.tracker_nft_id = NFT.toUpperCase(); },
    c => { c.anchor_proof.r5_hex = '65' + c.anchor_proof.r5_hex.slice(2); }, c => { c.anchor_proof.tree_digest = 'AB'.repeat(33); },
    c => { c.anchor_proof.denomination = 'ERG'; }, c => { c.anchor_proof.agent_pubkeys = [C]; },
    c => { c.anchor_proof.agent_pubkeys = 'bad'; }, c => { c.anchor_proof.agent_pubkeys = [`02${'AA'.repeat(32)}`]; },
    c => { c.anchor_proof.edges = null; }, c => { c.anchor_proof.edges.push(structuredClone(c.anchor_proof.edges[0])); },
    c => { c.anchor_proof.edges[0].debt_key = '01'.repeat(32); }, c => { c.anchor_proof.edges[0].issuer_pubkey = C; },
    c => { c.anchor_proof.edges[0].recipient_pubkey = C; }, c => { c.anchor_proof.denomination = `token:${'ef'.repeat(32)}`; },
    c => { c.anchor_proof.edges[0].avl_proof.total = '18446744073709551614'; }, c => { c.anchor_proof.edges[0].avl_proof.query_key = 'ab'.repeat(32); },
    c => { c.anchor_proof.edges[0].recorded_total = 18446744073709551615; }, c => { c.anchor_proof.edges[0].recorded_total = null; },
    c => { delete c.anchor_proof.edges[0].recorded_total; }, c => { delete c.anchor_proof; },
    c => { c.anchor_proof.tracker_nft_id += '\n'; }, c => { c.anchor_proof.tree_digest += '\n'; },
    c => { c.anchor_proof.r5_hex += '\n'; }, c => { c.anchor_proof.denomination += '\n'; },
    c => { c.anchor_proof.agent_pubkeys[0] += '\n'; }, c => { c.anchor_proof.edges[0].debt_key += '\n'; },
  ];
  for (const mutate of mutations) {
    const card = packet(); mutate(card);
    const result = verifyCardPacket(card);
    assert.equal(result.valid, false, mutate.toString());
    assert.equal(typeof result.code, 'string'); assert.equal(typeof result.reason, 'string');
    assert.equal(result.edge_coverage, 'server_supplied_only'); assert.deepEqual(result.does_not_prove, LIMITS);
  }
  const absent = packet({absent: true});
  absent.anchor_proof.edges[0].recorded_total = '0';
  assert.equal(verifyCardPacket(absent).code, 'recorded_total_mismatch');
  for (const empty of [false, true]) {
    const card = packet({empty});
    assert.equal(verifyCardPacket(card, {expectedTrackerNft: '00'.repeat(32)}).code, 'tracker_mismatch');
    for (const expectedDigest of ['bad', '', '00'.repeat(33), card.anchor_proof.r5_hex.toUpperCase(), card.anchor_proof.tree_digest + '\n']) {
      assert.equal(verifyCardPacket(card, {expectedDigest}).valid, false, `${empty}, ${expectedDigest}`);
    }
  }
});

test('card verifier rejects untrusted object shapes without throwing', () => {
  const hostile = new Proxy({}, {get() { throw new Error('hostile'); }});
  for (const card of [null, undefined, 1, true, [], new Date(), hostile, Object.create(packet())]) {
    assert.doesNotThrow(() => assert.equal(verifyCardPacket(card).valid, false));
  }
  for (const options of [null, [], true, hostile]) assert.doesNotThrow(() => assert.equal(verifyCardPacket(packet(), options).valid, false));
  const cycle = packet(); cycle.mandate.cycle = cycle;
  assert.equal(verifyCardPacket(cycle).valid, false);
  const c = packet(); c.anchor_proof.edges[0] = Object.create(c.anchor_proof.edges[0]);
  assert.equal(verifyCardPacket(c).valid, false);
});

test('card proof option and backer resolve public routes without carrying any stored token', async () => {
  const card = packet(), backer = {backer: {id: ID}, active: 2};
  const fetch = fakeFetch({
    'GET /pilot/v1/participants': {body: [{id: ID, handle: 'alice'}]},
    [`GET /pilot/v1/participants/${ID}/card`]: {body: card},
    [`GET /pilot/v1/participants/${ID}/card?proof=1`]: {body: card},
    [`GET /pilot/v1/participants/${ID}/backer`]: {body: backer},
  });
  const c = new Client({server: BASE, fetch, store: new MemoryStore({state: {server: BASE, participant_id: ID}, token: 'secret-token'})});
  assert.deepEqual(await c.card(ID), card);
  assert.deepEqual(await c.card(' Alice ', {proof: true}), card);
  assert.deepEqual(await c.card(ID, {proof: false}), card);
  assert.deepEqual(await c.backer('ALICE'), backer);
  assert.deepEqual(await c.backer(ID.toUpperCase()), backer);
  assert.equal(fetch.calls.filter(call => call.key.endsWith('/participants')).length, 2);
  assert.equal(fetch.calls.filter(call => call.key.endsWith('/card?proof=1')).length, 1);
  for (const call of fetch.calls) assert.equal(call.headers.Authorization, undefined);
  const before = fetch.calls.length;
  for (const proof of [null, 0, 1, 'true', [], {}]) {
    await assert.rejects(c.card('alice', {proof}), e => e instanceof ValunError && e.code === 'bad_arguments');
  }
  assert.equal(fetch.calls.length, before, 'bad options are refused before directory or card reads');
});
