// Offline checks for the server-supplied edges in a budget-card proof packet. The caller obtains any trusted chain
// digest and tracker NFT independently; these checks do not establish complete edge coverage or solvency.
import {debtKey, PROOF_PROTOCOL, r5Hex, R5_PREFIX, R5_SUFFIX, verifyKeyProof} from './avl.js';
import {bytesToHex} from './bytes.js';
import {canonical, sha256Hex} from './protocol.js';

const HEX64 = /^[0-9a-f]{64}(?![\s\S])/, DIGEST = /^[0-9a-f]{66}(?![\s\S])/, PUBLIC_KEY = /^0[23][0-9a-f]{64}(?![\s\S])/;
const LIMITS = Object.freeze(['that unlisted edges are absent', 'redemptions or outstanding balances', 'mandate authenticity', 'solvency']);
const plain = value => value !== null && typeof value === 'object'
  && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
const text = (value, re) => typeof value === 'string' && re.test(value);

function asDigest(value) {
  if (text(value, DIGEST)) return value;
  if (typeof value === 'string' && value.length === 74 && value.startsWith(R5_PREFIX) && value.endsWith(R5_SUFFIX)
      && DIGEST.test(value.slice(2, -6))) return value.slice(2, -6);
  return null;
}

/** Verify a card hash and the included AVL witnesses. Does not perform network or chain I/O. Never throws. */
export function verifyCardPacket(card, options = {}) {
  const coverage = () => ({edge_coverage: 'server_supplied_only', does_not_prove: [...LIMITS]});
  const fail = (code, reason) => ({valid: false, code, reason, ...coverage()});
  try {
    if (!plain(options)) return fail('invalid_card', 'verification options must be a plain object');
    const {expectedDigest = null, expectedTrackerNft = null} = options;
    if (!plain(card) || !plain(card.agent) || !plain(card.mandate) || !Number.isSafeInteger(card.card)
        || typeof card.network !== 'string' || typeof card.agent.id !== 'string') {
      return fail('invalid_card', 'card must include its version, network, agent, mandate and lowercase card_hash');
    }
    const cardHash = sha256Hex(canonical({card: card.card, network: card.network, agent: card.agent.id, mandate: card.mandate}));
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
      if (!agentKeys.has(edge.issuer_pubkey) && !agentKeys.has(edge.recipient_pubkey)) return fail('invalid_edge', `edge ${index} does not involve an agent public key`);
      let key;
      try { key = bytesToHex(debtKey(edge.issuer_pubkey, edge.recipient_pubkey, anchor.denomination)); }
      catch { return fail('invalid_edge', `edge ${index} has invalid public keys or denomination`); }
      if (key !== edge.debt_key) return fail('invalid_edge', `edge ${index} debt key does not match its public keys and denomination`);
      const result = verifyKeyProof(edge.avl_proof, expectedDigest ?? anchor.r5_hex, edge.debt_key);
      if (!result.valid) return fail('invalid_proof', `edge ${index}: ${result.reason}`);
      if ((result.found ? result.total : null) !== edge.recorded_total) return fail('recorded_total_mismatch', `edge ${index} recorded_total does not match its AVL proof`);
      edges.push({debt_key: edge.debt_key, ...result});
    }
    return {valid: true, card_hash: cardHash, tracker_nft_id: anchor.tracker_nft_id, digest: anchor.tree_digest,
      edge_count: edges.length, edges, ...coverage()};
  } catch {
    return fail('invalid_card', 'malformed card proof packet');
  }
}

export const verifyCardProof = verifyCardPacket;
