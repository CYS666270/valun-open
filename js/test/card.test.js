import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {test} from 'node:test';
import {avl, bytesToHex, canonical, verifyCardPacket} from '../src/index.js';
import './card-verify.test.js';

const A = `02${'11'.repeat(32)}`, B = `02${'33'.repeat(32)}`;
const PROTOCOL = 'valun-card-commitment/1';
const COVERS = ['mandate', 'room', 'backing'];
const hash = value => createHash('sha256').update(canonical(value)).digest('hex');
const hashCard = card => hash({card: card.card, network: card.network, agent: card.agent.id, mandate: card.mandate});
const hashState = card => hash({protocol: PROTOCOL, card: 1, network: card.network, unit: card.unit,
  agent_id: card.agent.id, card_hash: hashCard(card), mandate: card.mandate,
  room: card.card_commitment.room, backing: card.card_commitment.backing});

function packet({committed = true} = {}) {
  const rows = [{issuer_pubkey: A, recipient_pubkey: B, total: '12'}];
  const tree = avl.buildTree(rows), key = bytesToHex(avl.debtKey(A, B));
  const card = {card: 1, network: 'valun-testnet-1', unit: 'nanoERG',
    agent: {id: 'vp_a1a1a1a1a1a1', handle: 'alice', display_name: 'Alice'},
    mandate: {version: 4, may_issue_credit: true, per_deal: 30, outstanding_cap: 40, objective: 'Write caf\u00e9 briefs.'},
    room: {outstanding: 9, room_left: 31},
    backing: {active: 1, total_cap: 10, remaining: 3, public: [{guarantee_id: 'vg_0123456789abcdef',
      backer: {id: 'vp_b0b0b0b0b0b0', handle: 'bob'}, cap: 10, remaining: 3, expires_at: '2026-12-31T00:00:00.000Z'}]},
    anchor_proof: {protocol: 'valun-card-proof/1', construction: 'basis-avl/1', proof_protocol: avl.PROOF_PROTOCOL,
      tracker_nft_id: 'd1'.repeat(32), denomination: 'erg', tree_digest: tree.digest, r5_hex: avl.r5Hex(tree.digest),
      agent_pubkeys: [A], edges: [{direction: 'owes', issuer_pubkey: A, recipient_pubkey: B, debt_key: key,
        recorded_total: '12', avl_proof: avl.proveKey(tree, key)}]}};
  card.card_hash = hashCard(card);
  if (committed) {
    card.card_commitment = {protocol: PROTOCOL, covers: [...COVERS], card_hash: card.card_hash,
      room: {outstanding: 9, room_left: 31}, backing: {active: 1, total_cap: 10, remaining: 3,
        public_guarantees: [{guarantee_id: 'vg_0123456789abcdef', backer_id: 'vp_b0b0b0b0b0b0',
          cap: 10, remaining: 3, expires_at: '2026-12-31T00:00:00.000Z'}]}};
    card.card_commitment.state_hash = hashState(card);
    // As the server's budgetCardProof: the anchor proof names the committed state it was served with.
    card.anchor_proof.card_state_hash = card.card_commitment.state_hash;
  }
  return card;
}

function rejects(card, code, label) {
  const result = verifyCardPacket(card);
  assert.equal(result.valid, false, label);
  assert.equal(result.code, code, label);
  assert.equal(result.reason, code, label);
  assert.equal(result.edge_coverage, 'server_supplied_only', label);
  assert.ok(result.does_not_prove.includes('solvency'), label);
}

test('card version must be exactly the number 1 even with a recomputed card hash', () => {
  for (const version of [0, 2, -1, true, false, '1', null, 1.5]) {
    const card = packet({committed: false});
    card.card = version;
    card.card_hash = hashCard(card);
    assert.equal(verifyCardPacket(card).code, 'invalid_card', String(version));
  }
  const missing = packet(); delete missing.card;
  assert.equal(verifyCardPacket(missing).code, 'invalid_card');
});

test('edge directions follow agent keys with issuer precedence when both endpoints belong to the agent', () => {
  for (const [keys, direction] of [[[A], 'owes'], [[B], 'holds'], [[A, B], 'owes']]) {
    const card = packet();
    card.anchor_proof.agent_pubkeys = keys;
    card.anchor_proof.edges[0].direction = direction;
    assert.equal(verifyCardPacket(card).valid, true, direction);
  }
  for (const [keys, direction] of [[[A], 'holds'], [[B], 'owes'], [[A, B], 'holds'], [[], 'owes'], [[], 'holds']]) {
    const card = packet();
    card.anchor_proof.agent_pubkeys = keys;
    card.anchor_proof.edges[0].direction = direction;
    rejects(card, 'edge_direction_invalid', `${keys}: ${direction}`);
  }
  for (const direction of [undefined, null, '', 'OWES', 'unknown', true, 1, [], {}]) {
    const card = packet();
    card.anchor_proof.edges[0].direction = direction;
    if (direction === undefined) delete card.anchor_proof.edges[0].direction;
    rejects(card, 'edge_direction_invalid', String(direction));
  }
});

test('legacy packets remain valid and report that no state commitment was verified', () => {
  const card = packet({committed: false});
  assert.equal(verifyCardPacket(card).commitment_verified, false);
  card.room.outstanding++;
  card.backing.remaining++;
  assert.equal(verifyCardPacket(card).valid, true);
  card.mandate.per_deal++;
  assert.equal(verifyCardPacket(card).code, 'card_hash_mismatch');
  card.card_hash = hashCard(card);
  assert.equal(verifyCardPacket(card).valid, true);
});

test('valid state commitments verify with only their named room and backing projections', () => {
  const card = packet(), result = verifyCardPacket(card);
  // Shared with Python's independently assembled UTF-8 canonical commitment vector.
  assert.equal(card.card_hash, 'c917286e470bc64ee7af07a4729a5f8a696230499ab5041e57159ea3a5a59b03');
  assert.equal(card.card_commitment.state_hash, 'a9267bd7eb8e3d22ed1ebb6b61dbffc32921008048a67f09a7f23b90dd9762c7');
  assert.equal(result.valid, true, result.reason);
  assert.equal(result.commitment_verified, true);
  assert.equal(result.card_hash, card.card_hash);
  assert.equal(result.edge_count, 1);
  assert.ok(result.does_not_prove.includes('redemptions or outstanding balances'));
  card.card_commitment.metadata = {source: 'server'};
  card.room.as_of = '2026-11-29T12:00:00.000Z';
  card.backing.public[0].backer.handle = 'renamed';
  card.backing.public[0].creditor = {id: 'vp_cccccccccccc'};
  assert.equal(verifyCardPacket(card).valid, true, 'unprojected display metadata does not change the commitment');
});

test('commitment checks precede legacy mandate hash checks', () => {
  for (const refreshed of [false, true]) {
    const card = packet();
    card.mandate.per_deal++;
    if (refreshed) card.card_hash = hashCard(card);
    rejects(card, 'card_commitment_mismatch', `refreshed card hash: ${refreshed}`);
  }
  for (const mutate of [c => { c.network = 'valun-pilot-1'; }, c => { c.unit = 'PC'; },
    c => { c.agent.id = 'vp_cccccccccccc'; }]) {
    const card = packet(); mutate(card);
    rejects(card, 'card_commitment_mismatch', mutate.toString());
  }
});

test('every room and backing field is bound to the displayed card state', () => {
  const mutations = [
    c => { c.room.outstanding++; }, c => { c.room.room_left++; },
    c => { c.backing.active++; }, c => { c.backing.total_cap++; }, c => { c.backing.remaining++; },
    c => { c.backing.public[0].guarantee_id = 'vg_fedcba9876543210'; },
    c => { c.backing.public[0].backer.id = 'vp_cccccccccccc'; },
    c => { c.backing.public[0].cap++; }, c => { c.backing.public[0].remaining++; },
    c => { c.backing.public[0].expires_at = '2027-12-31T00:00:00.000Z'; },
    c => { c.backing.public = []; }, c => { c.backing.public.push(structuredClone(c.backing.public[0])); },
  ];
  for (const mutate of mutations) {
    const card = packet(); mutate(card);
    rejects(card, 'card_commitment_mismatch', mutate.toString());
  }
});

test('commitment projections cannot be changed even with a refreshed state hash', () => {
  const mutations = [
    c => { c.room.outstanding++; }, c => { c.room.room_left++; },
    c => { c.backing.active++; }, c => { c.backing.total_cap++; }, c => { c.backing.remaining++; },
    c => { c.backing.public_guarantees[0].guarantee_id = 'vg_fedcba9876543210'; },
    c => { c.backing.public_guarantees[0].backer_id = 'vp_cccccccccccc'; },
    c => { c.backing.public_guarantees[0].cap++; }, c => { c.backing.public_guarantees[0].remaining++; },
    c => { c.backing.public_guarantees[0].expires_at = '2027-12-31T00:00:00.000Z'; },
    c => { c.backing.public_guarantees = []; },
  ];
  for (const mutate of mutations) {
    for (const refreshed of [false, true]) {
      const card = packet(); mutate(card.card_commitment);
      if (refreshed) card.card_commitment.state_hash = hashState(card);
      rejects(card, 'card_commitment_mismatch', `${mutate}: refreshed ${refreshed}`);
    }
  }
});

test('the state hash detects coordinated changes to displayed state and its commitment projection', () => {
  const mutations = [
    c => { c.room.room_left++; c.card_commitment.room.room_left++; },
    c => { c.backing.remaining++; c.card_commitment.backing.remaining++; },
    c => { c.backing.public[0].cap++; c.card_commitment.backing.public_guarantees[0].cap++; },
    c => {
      c.mandate.outstanding_cap++;
      c.card_hash = hashCard(c);
      c.card_commitment.card_hash = c.card_hash;
    },
  ];
  for (const mutate of mutations) {
    const card = packet(); mutate(card);
    rejects(card, 'card_commitment_mismatch', mutate.toString());
  }
});

test('commitment protocol, covers, hashes and required fields must be well formed', () => {
  const mutations = [
    c => { c.protocol = 'valun-card-commitment/2'; }, c => { c.protocol = null; },
    c => { c.covers = ['room', 'mandate', 'backing']; }, c => { c.covers = ['mandate', 'room']; },
    c => { c.covers = [...COVERS, 'record']; }, c => { c.covers = 'mandate,room,backing'; },
    c => { c.covers = new Array(3); }, c => { c.covers = null; },
    c => { c.state_hash = '00'.repeat(32); }, c => { c.state_hash = c.state_hash.toUpperCase(); },
    c => { c.state_hash += '\n'; }, c => { c.state_hash = null; }, c => { c.state_hash = {}; },
    c => { c.card_hash = '00'.repeat(32); }, c => { c.card_hash += '\n'; }, c => { c.card_hash = null; },
  ];
  for (const field of ['protocol', 'covers', 'state_hash', 'card_hash', 'room', 'backing']) {
    mutations.push(c => { delete c[field]; });
  }
  for (const mutate of mutations) {
    const card = packet(); mutate(card.card_commitment);
    rejects(card, 'card_commitment_mismatch', mutate.toString());
  }
});

test('present malformed commitments never fall back to legacy verification or throw', () => {
  const hostile = new Proxy({}, {get() { throw new Error('hostile'); }});
  for (const value of [undefined, null, false, 1, '', [], new Date(), hostile, Object.create(packet().card_commitment)]) {
    const card = packet(); card.card_commitment = value;
    assert.doesNotThrow(() => rejects(card, 'card_commitment_mismatch', String(typeof value)));
  }
  const card = packet();
  Object.defineProperty(card, 'card_commitment', {get() { throw new Error('hostile'); }});
  rejects(card, 'card_commitment_mismatch', 'throwing commitment getter');
});

test('malformed source and commitment projections are rejected without throwing', () => {
  const mutations = [
    c => { c.card_commitment.room = null; }, c => { c.card_commitment.room = []; },
    c => { delete c.card_commitment.room.room_left; }, c => { c.card_commitment.room.extra = 1; },
    c => { c.card_commitment.backing = null; }, c => { c.card_commitment.backing = []; },
    c => { delete c.card_commitment.backing.active; }, c => { c.card_commitment.backing.extra = 1; },
    c => { c.card_commitment.backing.public_guarantees = null; },
    c => { c.card_commitment.backing.public_guarantees = [null]; },
    c => { c.card_commitment.backing.public_guarantees[0].extra = 1; },
    c => { delete c.card_commitment.backing.public_guarantees[0].backer_id; },
    c => { c.room = null; }, c => { c.room = []; }, c => { delete c.room.outstanding; },
    c => { c.room.outstanding = undefined; }, c => { c.room.room_left = NaN; },
    c => { c.backing = null; }, c => { c.backing = []; }, c => { delete c.backing.total_cap; },
    c => { delete c.backing.public; }, c => { c.backing.public = null; },
    c => { c.backing.public = {}; }, c => { c.backing.public = [null]; },
    c => { c.backing.public = new Array(1); }, c => { c.backing.public[0].backer = null; },
    c => { c.backing.public[0].backer = {}; }, c => { delete c.backing.public[0].expires_at; },
    c => { delete c.unit; }, c => { c.unit = null; }, c => { c.unit = 1; },
  ];
  for (const mutate of mutations) {
    const card = packet(); mutate(card);
    assert.doesNotThrow(() => rejects(card, 'card_commitment_mismatch', mutate.toString()));
  }
  const cycle = packet(); cycle.card_commitment.room.outstanding = cycle.card_commitment;
  rejects(cycle, 'card_commitment_mismatch', 'cyclic commitment');
});

test('anchor_proof.card_state_hash must name the committed state the proofs were served with', () => {
  assert.equal(verifyCardPacket(packet()).valid, true);
  for (const value of [undefined, null, '00'.repeat(32), 1, 'upper']) {
    const card = packet();
    if (value === undefined) delete card.anchor_proof.card_state_hash;
    else card.anchor_proof.card_state_hash = value === 'upper' ? card.anchor_proof.card_state_hash.toUpperCase() : value;
    rejects(card, 'card_state_hash_mismatch', String(value));
  }
  // A proof that names a committed state beside a card that shows none was copied, or its commitment stripped.
  const stripped = packet();
  delete stripped.card_commitment;
  rejects(stripped, 'card_state_hash_mismatch', 'stripped commitment');
  // The legacy packet (no commitment, no card_state_hash) still verifies, without a state commitment.
  assert.equal(verifyCardPacket(packet({committed: false})).commitment_verified, false);
});
