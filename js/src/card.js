// Offline checks for the server-supplied edges in a budget-card proof packet. The caller obtains any trusted chain
// digest and tracker NFT independently; these checks do not establish complete edge coverage or solvency. A verified
// signed mandate binds one agent key to the agent, the one it names: an edge is attributed to the agent through that key
// only (key_bound); the other keys of anchor_proof.agent_pubkeys are the server's unsigned word (unproved_agent_pubkeys).
// The Python client's card_verify.verify_card_packet returns the same verdicts and fields
// (spec/vectors/verifier-parity.json pins the two).
//
// Wave 32 (Boardy #7): a card may carry agent_attestation, the agent's own signature (its key, basis-schnorr) over
// cardAttestStatement (valun-pilot/card-attest/1: participant id, key, card hash, tracker box id or 'unanchored', tracker
// digest or 'none'). verifyCardPacket checks it when present and fails closed (invalid_agent_attestation) when it does not
// verify, names another card, or is signed by a key that is not one of the card's agent_pubkeys; a card without one
// verifies as before, with agent_signed false. tracker_commitment is checked for its shape only.
import {debtKey, PROOF_PROTOCOL, r5Hex, R5_PREFIX, R5_SUFFIX, verifyKeyProof} from './avl.js';
import {verifyHex} from './basis.js';
import {bytesToHex, utf8} from './bytes.js';
import {canonicalStrict, sha256Hex} from './protocol.js';
import {cpLength} from './py.js';
import {verifyMandateOffline} from './records.js';

const HEX64 = /^[0-9a-f]{64}(?![\s\S])/, DIGEST = /^[0-9a-f]{66}(?![\s\S])/, PUBLIC_KEY = /^0[23][0-9a-f]{64}(?![\s\S])/;
const MANDATE_AUTHENTICITY = 'mandate authenticity';
const PID = /^vp_[0-9a-f]{12}(?![\s\S])/, SIG = /^0[23][0-9a-f]{128}(?![\s\S])/;
export const CARD_ATTEST_PREFIX = 'valun-pilot/card-attest/1';
export const CARD_ATTEST_PATH = '/pilot/v1/me/card-attest';

/**
 * The statement an agent signs to attest its own budget card (WIRE-SPEC section 7): valun-pilot/card-attest/1, then one
 * per line: participant id, pubkey, card hash, tracker box id (or 'unanchored') and tracker digest (or 'none'). Each part
 * must be of its shape, so that no part can carry a line of its own: TypeError otherwise.
 */
export function cardAttestStatement(participantId, pubkey, cardHash, trackerBoxId = null, trackerDigest = null) {
  if (!text(participantId, PID)) throw new TypeError('participant_id is vp_ and 12 hex digits');
  if (!text(pubkey, PUBLIC_KEY)) throw new TypeError('pubkey is a compressed public key (66 lowercase hex)');
  if (!text(cardHash, HEX64)) throw new TypeError('card_hash is 64 lowercase hex');
  if (trackerBoxId !== null && trackerBoxId !== undefined && !text(trackerBoxId, HEX64)) throw new TypeError('tracker_box_id is null or a box id (64 lowercase hex)');
  if (trackerDigest !== null && trackerDigest !== undefined && !text(trackerDigest, DIGEST)) throw new TypeError('tracker_digest is null or an AVL+ digest (66 lowercase hex)');
  return [CARD_ATTEST_PREFIX, participantId, pubkey, cardHash, trackerBoxId ?? 'unanchored', trackerDigest ?? 'none'].join('\n');
}

/** A card's tracker_commitment as checked here ({box_id, digest, confirmed_height}), null when none, false when malformed. */
export function trackerCommitmentOf(card) {
  if (!plain(card) || card.tracker_commitment === undefined || card.tracker_commitment === null) return null;
  const tc = card.tracker_commitment;
  if (!plain(tc)) return false;
  const box = tc.box_id ?? null, digest = tc.digest ?? null, height = tc.confirmed_height ?? null;
  if (!((box === null || text(box, HEX64)) && (digest === null || text(digest, DIGEST))
      && (height === null || (Number.isSafeInteger(height) && height >= 0)))) return false;
  return {box_id: box, digest, confirmed_height: height};
}

function attestationOf(att, card, cardHash, agentKeys, tracker) {
  if (!plain(att)) return null;
  const {pubkey, card_hash: h, signature: sig} = att;
  const box = att.tracker_box_id ?? null, digest = att.tracker_digest ?? null;
  if (!(typeof pubkey === 'string' && agentKeys.includes(pubkey) && typeof h === 'string' && h === cardHash && text(sig, SIG))) return null;
  try {
    if (verifyHex(sig, utf8(cardAttestStatement(card.agent.id, pubkey, h, box, digest)), pubkey) !== true) return null;
  } catch {
    return null;
  }
  const signedAt = typeof att.signed_at === 'string' && cpLength(att.signed_at) > 0 && cpLength(att.signed_at) <= 40 ? att.signed_at : null;  // code points, as Python's len
  const matches = tracker ? tracker.box_id === box && tracker.digest === digest : null;
  return {pubkey, card_hash: h, tracker_box_id: box, tracker_digest: digest, signed_at: signedAt, signature: sig,
    matches_tracker_commitment: matches};
}
// anchor_proof.agent_pubkeys is the server's unsigned list (the agent's current key and its earlier ones). A verified
// signed mandate binds the one key it names; nothing in a packet shows who holds any other (no signed key history).
const KEY_OWNERSHIP = 'that agent_pubkeys a verified signed mandate does not name (unproved_agent_pubkeys: earlier or '
  + 'unrelated keys) belong to this agent';
const LIMITS = Object.freeze(['that unlisted edges are absent', 'redemptions or outstanding balances', MANDATE_AUTHENTICITY,
  KEY_OWNERSHIP, 'solvency']);
const COMMITMENT_PROTOCOL = 'valun-card-commitment/1';
const COMMITMENT_COVERS = ['mandate', 'room', 'backing'];
const plain = value => value !== null && typeof value === 'object'
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const text = (value, re) => typeof value === 'string' && re.test(value);
const hasFields = (value, fields) => plain(value) && fields.every(field => Object.hasOwn(value, field));

const PROTEST_ID = /^vpst_[0-9a-f]{16}(?![\s\S])/, PRESENTMENT_ID = /^vpr_[0-9a-f]{16}(?![\s\S])/;

/**
 * A card's dishonored_own_note ({count, protests}: the issuer's valun-protest/1 certificates) as the server's cardHashOf
 * reads it: null when the card has none, the record when it is of its form, or false when it is there and not (the
 * Python card_verify.dishonor_record_of). Ids are read as text only. The certificates' signatures are not checked here
 * (presentment.verifyProtest is).
 */
export function dishonorRecordOf(card) {
  if (!plain(card) || !Object.hasOwn(card, 'dishonored_own_note')) return null;
  const d = card.dishonored_own_note;
  if (!plain(d)) return false;
  const count = Object.hasOwn(d, 'count') ? d.count : undefined, protests = Object.hasOwn(d, 'protests') ? d.protests : undefined;
  if (!Number.isSafeInteger(count) || count < 0 || !Array.isArray(protests) || count !== protests.length) return false;
  const agentId = plain(card.agent) ? card.agent.id : undefined;
  const seen = new Set();
  for (const p of Array.from(protests)) {
    if (!(plain(p) && p.protocol === 'valun-protest/1' && p.network === card.network && plain(p.issuer) && p.issuer.id === agentId
        && text(p.protest_id, PROTEST_ID) && text(p.presentment_id, PRESENTMENT_ID))) return false;
    seen.add(p.presentment_id);
  }
  return seen.size === count ? d : false;
}

/**
 * What card_hash is the sha256 of (canonicalStrict): {card, network, agent: its id, mandate}, and dishonored_own_note when
 * its count is positive (the server's cardHash). Throws when the dishonor record is not of its form.
 */
export function cardHashContent(card) {
  const d = dishonorRecordOf(card);
  if (d === false) throw new TypeError('malformed dishonored_own_note');
  return {card: card.card, network: card.network, agent: card.agent.id, mandate: card.mandate,
    ...(d !== null && d.count > 0 ? {dishonored_own_note: d} : {})};
}

function asDigest(value) {
  if (text(value, DIGEST)) return value;
  if (typeof value === 'string' && value.length === 74 && value.startsWith(R5_PREFIX) && value.endsWith(R5_SUFFIX)
      && DIGEST.test(value.slice(2, -6))) return value.slice(2, -6);
  return null;
}

// This commitment binds the displayed state to its hash; it does not authenticate that state or anchor it on chain.
function verifyCommitment(card, cardHash) {
  try {
    const commitment = card.card_commitment;
    if (!hasFields(commitment, ['protocol', 'state_hash', 'covers', 'card_hash', 'room', 'backing'])
        || commitment.protocol !== COMMITMENT_PROTOCOL || !text(commitment.state_hash, HEX64)
        || commitment.card_hash !== cardHash || !Array.isArray(commitment.covers)
        || canonicalStrict(commitment.covers) !== canonicalStrict(COMMITMENT_COVERS) || typeof card.unit !== 'string'
        || !hasFields(card.room, ['outstanding', 'room_left'])
        || !hasFields(card.backing, ['active', 'total_cap', 'remaining', 'public'])
        || !Array.isArray(card.backing.public)) return false;
    const room = {outstanding: card.room.outstanding, room_left: card.room.room_left};
    const publicGuarantees = [];
    for (const guarantee of card.backing.public) {
      if (!hasFields(guarantee, ['guarantee_id', 'backer', 'cap', 'remaining', 'expires_at'])
          || !hasFields(guarantee.backer, ['id'])) return false;
      publicGuarantees.push({guarantee_id: guarantee.guarantee_id, backer_id: guarantee.backer.id,
        cap: guarantee.cap, remaining: guarantee.remaining, expires_at: guarantee.expires_at});
    }
    const backing = {active: card.backing.active, total_cap: card.backing.total_cap, remaining: card.backing.remaining,
      public_guarantees: publicGuarantees};
    if (canonicalStrict(commitment.room) !== canonicalStrict(room)
        || canonicalStrict(commitment.backing) !== canonicalStrict(backing)) return false;
    const state = {protocol: COMMITMENT_PROTOCOL, card: 1, network: card.network, unit: card.unit,
      agent_id: card.agent.id, card_hash: cardHash, mandate: card.mandate,
      room: commitment.room, backing: commitment.backing};
    return sha256Hex(canonicalStrict(state)) === commitment.state_hash;
  } catch {
    return false;
  }
}

/**
 * Verify a card hash, optional state commitment and included AVL witnesses. No network or chain I/O. Never throws.
 * Hashes are over canonicalStrict (protocol.js), the one value domain the JavaScript and Python clients read identically
 * from the same JSON text. With a card_commitment, anchor_proof.card_state_hash must be its state_hash (the state the
 * proofs were served with); a card_state_hash without a commitment is refused too (card_state_hash_mismatch).
 *
 * options: expectedDigest, expectedTrackerNft, mandate_record_pubkey (mandateRecordPubkey), now (when a signed mandate's
 * dates are judged: null is this computer's clock), strictIdentity (strict_identity, a boolean). mandate_verified is the
 * signed mandate's authenticity, mandate_in_force whether it is active at `now`. Only the agent key it names
 * (mandate_agent_pubkey) is bound to the agent: each verified edge says whether the endpoint its direction attributes to
 * the agent (the issuer of an `owes` edge, the recipient of a `holds` one) is that key (key_bound), and
 * unproved_agent_pubkeys lists every other key of anchor_proof.agent_pubkeys, all of them when no mandate verified. Their
 * edges are reported, never attributed to the agent as mandate-authenticated; with strictIdentity such a packet is
 * refused instead (unbound_agent_pubkeys).
 */
export function verifyCardPacket(card, options = {}) {
  const coverage = () => ({edge_coverage: 'server_supplied_only', does_not_prove: [...LIMITS]});
  const fail = (code, reason) => ({valid: false, code, reason, ...coverage()});
  try {
    if (!plain(options)) return fail('invalid_card', 'verification options must be a plain object');
    const {expectedDigest = null, expectedTrackerNft = null} = options;
    const mandateKey = options.mandate_record_pubkey ?? options.mandateRecordPubkey ?? null;
    const strictIdentity = options.strictIdentity ?? options.strict_identity ?? false;
    if (typeof strictIdentity !== 'boolean') return fail('invalid_card', 'strict_identity must be true or false');
    // Wave 33 parity sweep: every check in the order, and with the code, of the Python reference (card_verify.py):
    // the card and its hash, the anchor's protocols and tracker, the expected tracker, then the signed mandate, then the
    // anchor's R5 and denomination. A packet with two problems gets the same code from both clients.
    if (!plain(card) || !plain(card.agent) || !plain(card.mandate) || card.card !== 1
        || typeof card.network !== 'string' || typeof card.agent.id !== 'string') {
      return fail('invalid_card', 'card must include its version, network, agent, mandate and lowercase card_hash');
    }
    // canonicalStrict throws for a value outside the shared domain, and cardHashContent for a dishonor record not of its
    // form: the catch below makes either invalid_card.
    const cardHash = sha256Hex(canonicalStrict(cardHashContent(card)));
    const commitmentVerified = Object.hasOwn(card, 'card_commitment');
    if (commitmentVerified && !verifyCommitment(card, cardHash)) return fail('card_commitment_mismatch', 'card_commitment_mismatch');
    if (cardHash !== card.card_hash) return fail('card_hash_mismatch', 'card_hash does not match the card mandate');
    const anchor = card.anchor_proof;
    if (!plain(anchor) || anchor.protocol !== 'valun-card-proof/1' || anchor.construction !== 'basis-avl/1'
        || anchor.proof_protocol !== PROOF_PROTOCOL || !text(anchor.tracker_nft_id, HEX64)) return fail('invalid_anchor', 'invalid card anchor proof');
    if (expectedTrackerNft !== null && (!text(expectedTrackerNft, HEX64) || expectedTrackerNft !== anchor.tracker_nft_id)) {
      return fail('tracker_mismatch', 'tracker NFT does not match the expected tracker');
    }
    let signedMandate = null, agentKey = null;
    if (Object.hasOwn(card, 'signed_mandate') && card.signed_mandate !== null) {
      if (mandateKey === null) {
        return fail('mandate_key_not_pinned', 'the card carries a signed_mandate, so a pinned mandate_record_pubkey is required to verify it');
      }
      signedMandate = verifyMandateOffline(card.signed_mandate, {server_pubkey: mandateKey, now: options.now ?? null});
      if (!signedMandate.ok) return {...fail('invalid_signed_mandate', 'the signed mandate failed verification'), signed_mandate: signedMandate};
      const body = card.signed_mandate.body;
      if (body.agent.participant_id !== card.agent.id || body.network !== card.network || body.tracker_nft_id !== anchor.tracker_nft_id
          || (Object.hasOwn(card, 'unit') && card.unit !== body.unit)
          || (Object.hasOwn(card.agent, 'pubkey') && card.agent.pubkey !== body.agent.pubkey)) {
        return fail('signed_mandate_mismatch', 'the signed mandate names another agent, network, tracker or unit');
      }
      agentKey = body.agent.pubkey;   // the one key the owner, the agent and the record bind to it
    }
    if (!text(anchor.tree_digest, DIGEST) || r5Hex(anchor.tree_digest) !== anchor.r5_hex
        || !text(anchor.denomination, /^(erg|token:[0-9a-f]{64})(?![\s\S])/)) return fail('invalid_anchor', 'invalid card anchor proof');
    if (expectedDigest !== null && (asDigest(expectedDigest) === null || asDigest(expectedDigest) !== anchor.tree_digest)) {
      return fail('invalid_proof', 'tree digest does not match the expected digest');
    }
    // The proof names the committed state it was served with (the server's budgetCardProof: card_state_hash =
    // card_commitment.state_hash), so a proof copied beside another card's state, or another agent's card, no longer
    // matches. With a commitment it must be exactly that state_hash; without one it must be absent (a proof that names a
    // state the card does not show). Unsigned, like the commitment: it ties the two together, nothing more.
    if (commitmentVerified) {
      const link = Object.hasOwn(anchor, 'card_state_hash') ? anchor.card_state_hash : undefined;
      if (!text(link, HEX64) || link !== card.card_commitment.state_hash) return fail('card_state_hash_mismatch', 'card_state_hash_mismatch');
    } else if (Object.hasOwn(anchor, 'card_state_hash')) {
      return fail('card_state_hash_mismatch', 'card_state_hash_mismatch');
    }
    // Array.from reads a hole of a sparse array as undefined (every and for-of would skip or pass it).
    if (!Array.isArray(anchor.agent_pubkeys) || !Array.from(anchor.agent_pubkeys).every(key => text(key, PUBLIC_KEY))) {
      return fail('invalid_edges', 'agent_pubkeys must be compressed lowercase public keys');
    }
    if (!Array.isArray(anchor.edges)) return fail('invalid_edges', 'anchor edges must be an array');
    const unproved = [];
    for (const key of anchor.agent_pubkeys) if (key !== agentKey && !unproved.includes(key)) unproved.push(key);
    if (strictIdentity && unproved.length > 0) {
      return fail('unbound_agent_pubkeys', 'agent_pubkeys names keys that no verified signed mandate binds to this agent');
    }
    const seen = new Set(), edges = [], agentKeys = new Set(anchor.agent_pubkeys);
    for (let index = 0; index < anchor.edges.length; index++) {
      const edge = anchor.edges[index];
      // The Python reference's order (Wave 33 parity sweep): the debt key from the edge's keys first, then that it is the
      // one the edge names and no other edge's, then the direction.
      if (!plain(edge)) return fail('invalid_edge', `edge ${index} must be an object`);
      let key;
      try { key = bytesToHex(debtKey(edge.issuer_pubkey, edge.recipient_pubkey, anchor.denomination)); }
      catch { return fail('invalid_edge', `edge ${index} has invalid public keys or denomination`); }
      if (edge.debt_key !== key || seen.has(key)) return fail('invalid_edge', `edge ${index} has a wrong or duplicate debt key`);
      seen.add(key);
      const direction = agentKeys.has(edge.issuer_pubkey) ? 'owes' : agentKeys.has(edge.recipient_pubkey) ? 'holds' : null;
      if (direction === null || edge.direction !== direction) return fail('edge_direction_invalid', 'edge_direction_invalid');
      const result = verifyKeyProof(edge.avl_proof, expectedDigest ?? anchor.r5_hex, edge.debt_key);
      if (!result.valid) return fail('invalid_proof', `edge ${index}: ${result.reason}`);
      if ((result.found ? result.total : null) !== edge.recorded_total) return fail('recorded_total_mismatch', `edge ${index} recorded_total does not match its AVL proof`);
      // The agent's side of the edge is the issuer of what it owes and the recipient of what it holds; only that key being
      // the mandate's binds the edge to the agent (for an edge between two listed keys, the other side does not).
      const agentSide = direction === 'owes' ? edge.issuer_pubkey : edge.recipient_pubkey;
      edges.push({debt_key: edge.debt_key, ...result, direction, key_bound: agentKey !== null && agentSide === agentKey});
    }
    const tracker = trackerCommitmentOf(card);
    if (tracker === false) return fail('invalid_tracker_commitment', 'the tracker_commitment is not {box_id, digest, confirmed_height}');
    let attestation = null;
    if (card.agent_attestation !== undefined && card.agent_attestation !== null) {
      attestation = attestationOf(card.agent_attestation, card, cardHash, Array.from(anchor.agent_pubkeys), tracker);
      if (attestation === null) return fail('invalid_agent_attestation', "the agent_attestation is not the agent's own signature over this card (valun-pilot/card-attest/1)");
      attestation.key_bound = agentKey !== null && attestation.pubkey === agentKey;
    }
    const bound = agentKey !== null;
    return {valid: true, card_hash: cardHash, commitment_verified: commitmentVerified,
      ...(signedMandate === null ? {} : {signed_mandate: signedMandate}),
      mandate_verified: bound, mandate_in_force: bound && signedMandate.in_force === true,
      mandate_agent_pubkey: agentKey, unproved_agent_pubkeys: unproved,
      agent_signed: attestation !== null,
      tracker_box_bound: attestation !== null && attestation.tracker_box_id !== null && attestation.tracker_digest !== null,
      tracker_commitment: tracker,
      ...(attestation === null ? {} : {agent_attestation: attestation}),
      tracker_nft_id: anchor.tracker_nft_id, digest: anchor.tree_digest,
      edge_count: edges.length, edges, edge_coverage: 'server_supplied_only',
      does_not_prove: LIMITS.filter(x => !bound || !(x === MANDATE_AUTHENTICITY || (x === KEY_OWNERSHIP && unproved.length === 0)))};
  } catch {
    return fail('invalid_card', 'malformed card proof packet');
  }
}

export const verifyCardProof = verifyCardPacket;
export const verifyCard = verifyCardPacket;
