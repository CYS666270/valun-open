// Offline checks for the server-supplied edges in a budget-card proof packet. The caller obtains any trusted chain
// digest and tracker NFT independently; these checks do not establish complete edge coverage or solvency.
import {debtKey, PROOF_PROTOCOL, r5Hex, R5_PREFIX, R5_SUFFIX, verifyKeyProof} from './avl.js';
import {bytesToHex} from './bytes.js';
import {canonical, sha256Hex} from './protocol.js';
import {verifyMandateOffline} from './records.js';

const HEX64 = /^[0-9a-f]{64}(?![\s\S])/, DIGEST = /^[0-9a-f]{66}(?![\s\S])/, PUBLIC_KEY = /^0[23][0-9a-f]{64}(?![\s\S])/;
const LIMITS = Object.freeze(['that unlisted edges are absent', 'redemptions or outstanding balances', 'mandate authenticity', 'solvency']);
const COMMITMENT_PROTOCOL = 'valun-card-commitment/1';
const COMMITMENT_COVERS = ['mandate', 'room', 'backing'];
const plain = value => value !== null && typeof value === 'object'
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const text = (value, re) => typeof value === 'string' && re.test(value);
const hasFields = (value, fields) => plain(value) && fields.every(field => Object.hasOwn(value, field));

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
        || canonical(commitment.covers) !== canonical(COMMITMENT_COVERS) || typeof card.unit !== 'string'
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
    if (canonical(commitment.room) !== canonical(room) || canonical(commitment.backing) !== canonical(backing)) return false;
    const state = {protocol: COMMITMENT_PROTOCOL, card: 1, network: card.network, unit: card.unit,
      agent_id: card.agent.id, card_hash: cardHash, mandate: card.mandate,
      room: commitment.room, backing: commitment.backing};
    return sha256Hex(canonical(state)) === commitment.state_hash;
  } catch {
    return false;
  }
}

/** Verify a card hash, optional state commitment and included AVL witnesses. No network or chain I/O. Never throws. */
export function verifyCardPacket(card, options = {}) {
  const coverage = () => ({edge_coverage: 'server_supplied_only', does_not_prove: [...LIMITS]});
  const fail = (code, reason) => ({valid: false, code, reason, ...coverage()});
  try {
    if (!plain(options)) return fail('invalid_card', 'verification options must be a plain object');
    const {expectedDigest = null, expectedTrackerNft = null} = options;
    const mandateKey = options.mandate_record_pubkey ?? options.mandateRecordPubkey ?? null;
    let signedMandate = null;
    if (plain(card) && Object.hasOwn(card, 'signed_mandate') && card.signed_mandate !== null) {
      if (mandateKey === null) {
        return fail('mandate_key_not_pinned', 'the card carries a signed_mandate, so a pinned mandate_record_pubkey is required to verify it');
      }
      signedMandate = verifyMandateOffline(card.signed_mandate, {server_pubkey: mandateKey, now: options.now ?? null});
      if (!signedMandate.ok || card.signed_mandate.body.agent.participant_id !== card.agent?.id
          || card.signed_mandate.body.network !== card.network
          || card.signed_mandate.body.tracker_nft_id !== card.anchor_proof?.tracker_nft_id
          || (card.unit !== undefined && card.unit !== card.signed_mandate.body.unit)
          || (card.agent?.pubkey !== undefined && card.agent.pubkey !== card.signed_mandate.body.agent.pubkey)) {
        return fail('invalid_mandate', 'the signed mandate did not verify for this card');
      }
    }
    if (!plain(card) || !plain(card.agent) || !plain(card.mandate) || card.card !== 1
        || typeof card.network !== 'string' || typeof card.agent.id !== 'string') {
      return fail('invalid_card', 'card must include its version, network, agent, mandate and lowercase card_hash');
    }
    const cardHash = sha256Hex(canonical({card: card.card, network: card.network, agent: card.agent.id, mandate: card.mandate}));
    const commitmentVerified = Object.hasOwn(card, 'card_commitment');
    if (commitmentVerified && !verifyCommitment(card, cardHash)) return fail('card_commitment_mismatch', 'card_commitment_mismatch');
    if (cardHash !== card.card_hash) return fail('card_hash_mismatch', 'card_hash does not match the card mandate');
    const anchor = card.anchor_proof;
    if (!plain(anchor) || anchor.protocol !== 'valun-card-proof/1' || anchor.construction !== 'basis-avl/1'
        || anchor.proof_protocol !== PROOF_PROTOCOL || !text(anchor.tracker_nft_id, HEX64)
        || !text(anchor.tree_digest, DIGEST) || r5Hex(anchor.tree_digest) !== anchor.r5_hex
        || !text(anchor.denomination, /^(erg|token:[0-9a-f]{64})(?![\s\S])/)) return fail('invalid_anchor', 'invalid card anchor proof');
    if (expectedTrackerNft !== null && (!text(expectedTrackerNft, HEX64) || expectedTrackerNft !== anchor.tracker_nft_id)) {
      return fail('tracker_mismatch', 'tracker NFT does not match the expected tracker');
    }
    if (expectedDigest !== null && (asDigest(expectedDigest) === null || asDigest(expectedDigest) !== anchor.tree_digest)) {
      return fail('invalid_proof', 'tree digest does not match the expected digest');
    }
    if (!Array.isArray(anchor.agent_pubkeys) || !anchor.agent_pubkeys.every(key => text(key, PUBLIC_KEY))) {
      return fail('invalid_edges', 'agent_pubkeys must be compressed lowercase public keys');
    }
    if (!Array.isArray(anchor.edges)) return fail('invalid_edges', 'anchor edges must be an array');
    const seen = new Set(), edges = [], agentKeys = new Set(anchor.agent_pubkeys);
    for (let index = 0; index < anchor.edges.length; index++) {
      const edge = anchor.edges[index];
      if (!plain(edge) || !text(edge.debt_key, HEX64) || seen.has(edge.debt_key)) return fail('invalid_edge', `edge ${index} has an invalid or duplicate debt key`);
      seen.add(edge.debt_key);
      const direction = agentKeys.has(edge.issuer_pubkey) ? 'owes' : agentKeys.has(edge.recipient_pubkey) ? 'holds' : null;
      if (direction === null || edge.direction !== direction) return fail('edge_direction_invalid', 'edge_direction_invalid');
      let key;
      try { key = bytesToHex(debtKey(edge.issuer_pubkey, edge.recipient_pubkey, anchor.denomination)); }
      catch { return fail('invalid_edge', `edge ${index} has invalid public keys or denomination`); }
      if (key !== edge.debt_key) return fail('invalid_edge', `edge ${index} debt key does not match its public keys and denomination`);
      const result = verifyKeyProof(edge.avl_proof, expectedDigest ?? anchor.r5_hex, edge.debt_key);
      if (!result.valid) return fail('invalid_proof', `edge ${index}: ${result.reason}`);
      if ((result.found ? result.total : null) !== edge.recorded_total) return fail('recorded_total_mismatch', `edge ${index} recorded_total does not match its AVL proof`);
      edges.push({debt_key: edge.debt_key, ...result});
    }
    return {valid: true, card_hash: cardHash, commitment_verified: commitmentVerified,
      ...(signedMandate === null ? {} : {signed_mandate: signedMandate, mandate_verified: true}),
      tracker_nft_id: anchor.tracker_nft_id, digest: anchor.tree_digest,
      edge_count: edges.length, edges, ...coverage(),
      ...(signedMandate === null ? {} : {does_not_prove: LIMITS.filter(x => x !== 'mandate authenticity')})};
  } catch {
    return fail('invalid_card', 'malformed card proof packet');
  }
}

export const verifyCardProof = verifyCardPacket;
export const verifyCard = verifyCardPacket;
