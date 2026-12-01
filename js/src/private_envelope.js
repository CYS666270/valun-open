// valun-private/1: end-to-end encrypted deal fields between the two parties of a valun-deal/1 deal. A port of the
// Python client's private_envelope.py, byte for byte (spec/vectors/private-envelope.json pins both); spec/PROTOCOL.md
// section 21 has the whole specification and its threat model.
//
// The two parties derive a shared key from their own secp256k1 keys (static ECDH: the keys that sign their Basis notes),
// so the description and the deliverable of their terms, and the text of a delivery, travel through the coordinating
// server as ciphertext. terms_hash, the signatures over it and deliverable_sha256 cover the envelope strings exactly as
// they are, so nothing else changes.
//
// Envelope (ASCII): valun-private/1:<network>:<sender_pubkey>:<recipient_pubkey>:<field_kind>:<nonce>:<ciphertext>:<tag>
//   Z        = compress(secret · peer_pubkey)                                   static ECDH, 33 bytes
//   prk      = HMAC-SHA256(key=nonce, msg=Z || 0x00 || lo || 0x00 || hi)        HKDF-Extract, the keys sorted as hex
//   enc_key  = HMAC-SHA256(prk, "valun-private/1/enc" || 0x01)                  HKDF-Expand, L = 32
//   mac_key  = HMAC-SHA256(prk, "valun-private/1/mac" || 0x01)
//   block_i  = HMAC-SHA256(enc_key, nonce || uint32_be(i))                      keystream, XORed with the UTF-8 text
//   aad      = "valun-private/1\n" network "\n" sender "\n" recipient "\n" field_kind "\n" nonce_hex
//   tag      = HMAC-SHA256(mac_key, aad || uint32_be(len(ciphertext)) || ciphertext)   encrypt-then-MAC
// decrypt() checks the header against what the caller expects, then the tag in constant time (an XOR accumulator), and
// only then decrypts. Browser-safe: no Node built-in (the nonce comes from globalThis.crypto via random.js).
//
// Membership, not direction: static-static ECDH gives both parties the same encryption and MAC keys, so a valid tag shows
// that one of the pair {sender, recipient} made the envelope (confidentiality and integrity against any third party, the
// coordinating server included), never which of the two. Either party can write the other's key as sender_pubkey, so
// the header's sender (and decrypt's expectedSender) is a routing assertion, not proof of origin: directional
// non-repudiation between the two comes only from the outer signed message that carries the envelope (the payer's and
// payee's signatures over terms_hash, the payee's signed delivery over deliverable_sha256).

import {ecdh, publicKey, validatePublicKey} from './basis.js';
import {bytesToHex, equalBytes, hexToBytes, utf8} from './bytes.js';
import {randomBytes as defaultRandomBytes} from './random.js';
import {hmacSha256} from './sha256.js';

export const PROTOCOL = 'valun-private/1';
export const PREFIX = PROTOCOL + ':';
/** The fields an envelope can carry: service.description, service.deliverable (the agreed spec) and a delivery's content. */
export const FIELD_KINDS = Object.freeze(['description', 'deliverable_spec', 'deliverable']);
export const NONCE_BYTES = 24;
export const TAG_BYTES = 32;
export const MAX_PLAINTEXT_BYTES = 65536;
export const NETWORK_MAX_CHARS = 64;
/** Every code a refusal of this module carries (the Python client raises the same ones, for the same inputs). */
export const CODES = Object.freeze(['bad_arguments', 'bad_key', 'no_key', 'bad_plaintext', 'too_large', 'bad_envelope',
  'wrong_network', 'wrong_field_kind', 'not_a_party', 'wrong_peer', 'wrong_sender', 'bad_tag']);
const ENC_INFO = utf8('valun-private/1/enc\x01');
const MAC_INFO = utf8('valun-private/1/mac\x01');

const NETWORK_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const PUBKEY_RE = /^0[23][0-9a-f]{64}$/;
const PUBKEY_ANY_CASE_RE = /^0[23][0-9a-fA-F]{64}$/;
const SECRET_HEX_RE = /^[0-9a-fA-F]{64}$/;
const NONCE_RE = /^[0-9a-f]{48}$/;
const TAG_RE = /^[0-9a-f]{64}$/;
const B64URL_RE = /^[A-Za-z0-9_-]*$/;
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
const B64_INDEX = new Int16Array(128).fill(-1);
for (let i = 0; i < 64; i++) B64_INDEX[B64.charCodeAt(i)] = i;
const STRICT_UTF8 = new TextDecoder('utf-8', {fatal: true, ignoreBOM: true});   // keeps a leading U+FEFF, as Python does

/** A refusal of valun-private/1, with a stable code (CODES). Never carries a key or any plaintext. */
export class PrivateEnvelopeError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'PrivateEnvelopeError';
    this.code = code;
  }
}

const refuse = (code, message) => new PrivateEnvelopeError(code, message);

/** Is `value` a valun-private/1 envelope: a string that starts with 'valun-private/1:'? Says nothing of its form. */
export function isPrivateEnvelope(value) {
  return typeof value === 'string' && value.startsWith(PREFIX);
}

const b64Chars = n => Math.floor((4 * n + 2) / 3);

/** The length of the envelope of `plaintextBytes` bytes of UTF-8 for this network and field kind, in characters (ASCII). */
export function envelopeChars(plaintextBytes, network, fieldKind) {
  return PREFIX.length + network.length + 1 + 66 + 1 + 66 + 1 + fieldKind.length + 1 + 2 * NONCE_BYTES + 1
    + b64Chars(plaintextBytes) + 1 + 2 * TAG_BYTES;
}

/**
 * The most UTF-8 bytes of text whose envelope is at most maxChars characters long (a server's limit on the field it
 * travels in), at most MAX_PLAINTEXT_BYTES; -1 when not even an empty text fits.
 */
export function maxPlaintextBytes(maxChars, network, fieldKind) {
  const room = maxChars - envelopeChars(0, network, fieldKind);
  return room < 0 ? -1 : Math.min(MAX_PLAINTEXT_BYTES, Math.floor(room * 3 / 4));
}

export const MAX_ENVELOPE_CHARS = envelopeChars(MAX_PLAINTEXT_BYTES, 'n'.repeat(NETWORK_MAX_CHARS), 'deliverable_spec');

// ---- arguments ----
function checkNetwork(network) {
  if (!(typeof network === 'string' && NETWORK_RE.test(network))) {
    throw refuse('bad_arguments', 'network must be a Valun network name, such as valun-testnet-1');
  }
  return network;
}

function checkFieldKind(fieldKind) {
  if (!(typeof fieldKind === 'string' && FIELD_KINDS.includes(fieldKind))) {
    throw refuse('bad_arguments', 'field_kind must be description, deliverable_spec or deliverable');
  }
  return fieldKind;
}

function secretBytes(secret) {
  if (secret === null || secret === undefined) throw refuse('no_key', 'there is no secret key to open private fields with');
  if (secret instanceof Uint8Array && secret.length === 32) return Uint8Array.from(secret);
  if (typeof secret === 'string' && SECRET_HEX_RE.test(secret)) return hexToBytes(secret);
  throw refuse('bad_key', 'the secret key must be 32 bytes (64 hex characters)');
}

function ownKey(secret) {
  try {
    return bytesToHex(publicKey(secret));
  } catch {
    throw refuse('bad_key', 'the secret key is out of range (it must be 1 to n-1)');
  }
}

/** A compressed public key (66 hex, either case, or 33 bytes) checked to be a point on secp256k1, as lowercase hex. */
function keyHex(value, what) {
  const v = value instanceof Uint8Array ? bytesToHex(value) : value;
  if (!(typeof v === 'string' && PUBKEY_ANY_CASE_RE.test(v))) {
    throw refuse('bad_key', `${what} must be a compressed secp256k1 public key (66 hex characters)`);
  }
  const lower = v.toLowerCase();
  try {
    validatePublicKey(lower);
  } catch {
    throw refuse('bad_key', `${what} is not a point on secp256k1`);
  }
  return lower;
}

/** Is a string well-formed UTF-16 (no lone surrogate)? Python refuses to encode one, so this client does too. */
function wellFormed(s) {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const d = s.charCodeAt(i + 1);
      if (!(d >= 0xdc00 && d <= 0xdfff)) return false;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function plaintextBytes(plaintext) {
  if (typeof plaintext !== 'string') throw refuse('bad_plaintext', 'the plaintext must be text (a string)');
  if (!wellFormed(plaintext)) throw refuse('bad_plaintext', 'the plaintext is not valid Unicode text (it holds a lone surrogate)');
  const data = utf8(plaintext);
  if (data.length > MAX_PLAINTEXT_BYTES) {
    throw refuse('too_large', `the plaintext is ${data.length} UTF-8 bytes; valun-private/1 holds at most ${MAX_PLAINTEXT_BYTES}`);
  }
  return data;
}

/**
 * The UTF-8 length of a text as encrypt() would encrypt it (Python utf8_length); bad_plaintext for anything that is not
 * valid text (a non-string, a lone surrogate). Never too_large: callers compare it with their own limit.
 */
export function utf8Length(plaintext) {
  if (typeof plaintext !== 'string') throw refuse('bad_plaintext', 'the plaintext must be text (a string)');
  if (!wellFormed(plaintext)) throw refuse('bad_plaintext', 'the plaintext is not valid Unicode text (it holds a lone surrogate)');
  return utf8(plaintext).length;
}

// ---- the construction ----
const u32be = n => Uint8Array.of((n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff);

/** Z: the 33-byte compressed ECDH point of a secret key (32 bytes or 64 hex) and a peer's public key. */
export function sharedPoint(secret, peerPubkey) {
  const sk = secretBytes(secret);
  try {
    const peer = keyHex(peerPubkey, 'the peer key');
    try {
      return ecdh(sk, hexToBytes(peer));
    } catch {
      throw refuse('bad_key', 'the secret key is out of range (it must be 1 to n-1)');
    }
  } finally {
    sk.fill(0);
  }
}

/**
 * [prk, encKey, macKey] of the shared point Z, the two parties' keys (lowercase hex, either order) and the 24-byte nonce:
 * HKDF-SHA256 (RFC 5869), salt = nonce, input Z || 0x00 || lo || 0x00 || hi (the keys sorted as hex), expanded once under
 * each label.
 */
export function deriveKeys(shared, pubkeyA, pubkeyB, nonce) {
  const [lo, hi] = [pubkeyA, pubkeyB].sort();
  const prk = hmacSha256(nonce, shared, Uint8Array.of(0), utf8(lo), Uint8Array.of(0), utf8(hi));
  return [prk, hmacSha256(prk, ENC_INFO), hmacSha256(prk, MAC_INFO)];
}

/** The header as the tag authenticates it: protocol, network, sender, recipient, field kind and nonce, one per line. */
export function associatedData(network, sender, recipient, fieldKind, nonceHex) {
  return utf8([PROTOCOL, network, sender, recipient, fieldKind, nonceHex].join('\n'));
}

/** The first n bytes of HMAC-SHA256(encKey, nonce || uint32_be(i)), i = 0, 1, ... */
export function keystream(encKey, nonce, n) {
  const out = new Uint8Array(n);
  for (let i = 0, o = 0; o < n; i++, o += 32) {
    const block = hmacSha256(encKey, nonce, u32be(i));
    out.set(n - o >= 32 ? block : block.subarray(0, n - o), o);
  }
  return out;
}

/** HMAC-SHA256(macKey, aad || uint32_be(len(ciphertext)) || ciphertext). */
export function computeTag(macKey, aad, ciphertext) {
  return hmacSha256(macKey, aad, u32be(ciphertext.length), ciphertext);
}

function xor(data, stream) {
  const out = new Uint8Array(data.length);
  for (let i = 0; i < data.length; i++) out[i] = data[i] ^ stream[i];
  return out;
}

function b64url(bytes) {
  const out = [];
  let i = 0;
  for (; i + 3 <= bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out.push(B64[n >>> 18], B64[(n >>> 12) & 63], B64[(n >>> 6) & 63], B64[n & 63]);
  }
  if (bytes.length - i === 1) {
    const n = bytes[i] << 16;
    out.push(B64[n >>> 18], B64[(n >>> 12) & 63]);
  } else if (bytes.length - i === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out.push(B64[n >>> 18], B64[(n >>> 12) & 63], B64[(n >>> 6) & 63]);
  }
  return out.join('');
}

function fromB64url(text) {
  if (!B64URL_RE.test(text) || text.length % 4 === 1) throw refuse('bad_envelope', 'the ciphertext is not base64url');
  const out = new Uint8Array(Math.floor(text.length * 3 / 4));
  let acc = 0, bits = 0, o = 0;
  for (let i = 0; i < text.length; i++) {
    acc = (acc << 6) | B64_INDEX[text.charCodeAt(i)];
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out[o++] = (acc >>> bits) & 0xff;
    }
    acc &= (1 << bits) - 1;
  }
  if (b64url(out) !== text) throw refuse('bad_envelope', 'the ciphertext is not canonical base64url');
  return out;
}

/**
 * The parts of an envelope: {network, sender, recipient, field_kind, nonce (hex), ciphertext (bytes), tag (hex)}. Strict:
 * eight parts separated by ':', each in its one canonical form (lowercase hex, canonical unpadded base64url), two
 * different keys, a field kind of FIELD_KINDS, at most MAX_PLAINTEXT_BYTES of ciphertext; bad_envelope otherwise. Checks
 * neither the keys' points nor the tag (decrypt does).
 */
export function parse(envelope) {
  if (!isPrivateEnvelope(envelope)) throw refuse('bad_envelope', 'not a valun-private/1 envelope');
  if (envelope.length > MAX_ENVELOPE_CHARS) throw refuse('bad_envelope', 'the envelope is longer than any valun-private/1 envelope');
  const parts = envelope.split(':');
  if (parts.length !== 8) throw refuse('bad_envelope', 'a valun-private/1 envelope has 8 parts separated by ":"');
  const [, network, sender, recipient, fieldKind, nonce, ciphertext, tag] = parts;
  if (!NETWORK_RE.test(network)) throw refuse('bad_envelope', 'the envelope names no valid network');
  if (!(PUBKEY_RE.test(sender) && PUBKEY_RE.test(recipient))) throw refuse('bad_envelope', 'the envelope keys are not 66 lowercase hex');
  if (sender === recipient) throw refuse('bad_envelope', 'the envelope names the same key as sender and recipient');
  if (!FIELD_KINDS.includes(fieldKind)) throw refuse('bad_envelope', 'the envelope names no valid field kind');
  if (!NONCE_RE.test(nonce)) throw refuse('bad_envelope', 'the envelope nonce is not 48 lowercase hex');
  if (!TAG_RE.test(tag)) throw refuse('bad_envelope', 'the envelope tag is not 64 lowercase hex');
  const data = fromB64url(ciphertext);
  if (data.length > MAX_PLAINTEXT_BYTES) throw refuse('bad_envelope', 'the envelope ciphertext is longer than valun-private/1 allows');
  return {network, sender, recipient, field_kind: fieldKind, nonce, ciphertext: data, tag};
}

/**
 * The valun-private/1 envelope of `plaintext` (text, at most MAX_PLAINTEXT_BYTES of UTF-8) from the key of `secret`
 * (32 bytes or 64 hex) to recipientPubkey, for fieldKind on network (Python encrypt). options.nonce: 24 bytes, for test
 * vectors and for a Client that draws it from its own randomBytes; by default 24 fresh bytes of the platform CSPRNG.
 * Throws PrivateEnvelopeError: bad_arguments, bad_plaintext, too_large, no_key, bad_key (also for a recipient that is the
 * sender's own key).
 */
export function encrypt(plaintext, secret, recipientPubkey, network, fieldKind, {nonce = null} = {}) {
  checkNetwork(network);
  checkFieldKind(fieldKind);
  const data = plaintextBytes(plaintext);
  const sk = secretBytes(secret);
  try {
    const sender = ownKey(sk);
    const recipient = keyHex(recipientPubkey, 'the recipient key');
    if (recipient === sender) throw refuse('bad_key', "the recipient key is the sender's own: an envelope is between two parties");
    let n = nonce;
    if (n === null || n === undefined) n = defaultRandomBytes(NONCE_BYTES);
    else if (!(n instanceof Uint8Array && n.length === NONCE_BYTES)) throw refuse('bad_arguments', `the nonce must be ${NONCE_BYTES} bytes`);
    const nonceHex = bytesToHex(n);
    const [, encKey, macKey] = deriveKeys(ecdh(sk, hexToBytes(recipient)), sender, recipient, n);
    const ciphertext = xor(data, keystream(encKey, n, data.length));
    const tag = computeTag(macKey, associatedData(network, sender, recipient, fieldKind, nonceHex), ciphertext);
    return [PROTOCOL, network, sender, recipient, fieldKind, nonceHex, b64url(ciphertext), bytesToHex(tag)].join(':');
  } finally {
    sk.fill(0);
  }
}

/**
 * The text of a valun-private/1 envelope, opened with the key of `secret` (Python decrypt). The caller says what it
 * expects: the network, the field kind, the other party's key (peerPubkey) and, optionally, which of the two the header
 * names as sender (options.expectedSender: the caller's key or the peer's). The header must name exactly these; the tag
 * is then checked in constant time before anything is decrypted. Throws PrivateEnvelopeError (bad_arguments, no_key,
 * bad_key, bad_envelope, wrong_network, wrong_field_kind, not_a_party, wrong_peer, wrong_sender, bad_tag, bad_plaintext,
 * in that order).
 *
 * What a successful decrypt proves: the envelope was made by one of the two parties, {sender, recipient}, and nobody else
 * changed it (confidentiality and integrity against any third party, the server included). It does not prove which of
 * the two made it: static-static ECDH gives both the same MAC key, so either can write either key as the header's
 * sender, and expectedSender checks that header assertion only (the caller itself could have written it). Directional
 * non-repudiation between the two endpoints comes from the outer signed message that carries the envelope (terms both
 * signed; the payee's signed delivery statement over deliverable_sha256), never from this symmetric HMAC tag alone.
 */
export function decrypt(envelope, secret, network, fieldKind, peerPubkey, {expectedSender = null} = {}) {
  checkNetwork(network);
  checkFieldKind(fieldKind);
  const sk = secretBytes(secret);
  try {
    const me = ownKey(sk);
    const peer = keyHex(peerPubkey, 'the peer key');
    if (peer === me) throw refuse('bad_key', "the peer key is this party's own: an envelope is between two parties");
    const sender = expectedSender === null || expectedSender === undefined ? null : keyHex(expectedSender, 'the expected sender key');
    if (sender !== null && sender !== me && sender !== peer) throw refuse('bad_arguments', 'the expected sender must be this party or the peer');
    const p = parse(envelope);
    if (p.network !== network) throw refuse('wrong_network', `the envelope is for the network ${p.network}, not ${network}`);
    if (p.field_kind !== fieldKind) throw refuse('wrong_field_kind', `the envelope holds a ${p.field_kind}, not a ${fieldKind}`);
    if (p.sender !== me && p.recipient !== me) throw refuse('not_a_party', "the envelope is not between this party's key and another");
    if ((p.sender === me ? p.recipient : p.sender) !== peer) throw refuse('wrong_peer', 'the envelope is not between this party and the expected peer');
    if (sender !== null && p.sender !== sender) throw refuse('wrong_sender', 'the envelope was not sent by the expected party');
    const nonce = hexToBytes(p.nonce);
    const [, encKey, macKey] = deriveKeys(ecdh(sk, hexToBytes(peer)), me, peer, nonce);
    const want = computeTag(macKey, associatedData(p.network, p.sender, p.recipient, p.field_kind, p.nonce), p.ciphertext);
    if (!equalBytes(want, hexToBytes(p.tag))) {     // constant time: an XOR accumulator over all 32 bytes
      throw refuse('bad_tag', 'the envelope does not authenticate: it was changed, or not made by these two parties');
    }
    const data = xor(p.ciphertext, keystream(encKey, nonce, p.ciphertext.length));
    try {
      return STRICT_UTF8.decode(data);
    } catch {
      throw refuse('bad_plaintext', 'the envelope authenticates but its text is not UTF-8');
    }
  } finally {
    sk.fill(0);
  }
}

// ---- deals ----
/** Where each field kind travels in a deal view (GET /deals/{id}): the current terms' service, and the delivery. */
export const DEAL_FIELDS = Object.freeze([['description', ['service', 'description']], ['deliverable_spec', ['service', 'deliverable']],
  ['deliverable', ['delivery', 'content']]].map(x => Object.freeze(x)));

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);

function dealParts(deal) {
  const cur = isObj(deal) ? deal.current : null;
  const terms = isObj(cur) && isObj(cur.terms) ? cur.terms : {};
  const service = isObj(terms.service) ? terms.service : {};
  const delivery = isObj(deal) && isObj(deal.delivery) ? deal.delivery : {};
  return [terms, {service, delivery}];
}

const own = (o, k) => (Object.hasOwn(o, k) ? o[k] : undefined);

/** {field kind: envelope} for each field of a deal view that is a valun-private/1 envelope ({} when none is). */
export function privateTexts(deal) {
  const [, where] = dealParts(deal);
  const out = {};
  for (const [kind, [part, key]] of DEAL_FIELDS) {
    if (isPrivateEnvelope(own(where[part], key))) out[kind] = where[part][key];
  }
  return out;
}

/** Do valun-deal/1 terms carry a private service text (description or deliverable)? */
export function termsArePrivate(terms) {
  const service = isObj(terms) ? terms.service : null;
  return isObj(service) && ['description', 'deliverable'].some(k => isPrivateEnvelope(own(service, k)));
}

/**
 * The private fields of a deal view, opened with this party's key (Python decrypt_deal_fields): null when the view holds
 * no valun-private/1 envelope, else {encrypted: true, decrypted: (every private field opened), protocol, and for each
 * private field its text (null where it could not be opened): description, deliverable_spec (the agreed deliverable),
 * deliverable (the delivery)}, with errors {field: {code, message}} for those not opened. The parties are the payer and
 * payee keys the current terms name (both signed them): myPubkey must be one, the envelope must be between the two, and
 * a delivery's header must name the payee as its sender. That is a check of the header, not proof that the payee wrote
 * the text: the tag authenticates membership in the {payer, payee} pair (nobody else, the server included, can make or
 * change the envelope), but both parties hold the same MAC key, so the payer could write an envelope naming the payee
 * as sender. That the payee delivered this envelope is shown by the payee's signed delivery statement over
 * deliverable_sha256 (the hash of the envelope exactly as delivered), which this function does not verify. The terms
 * and the delivery are never changed.
 */
export function decryptDealFields(deal, secret, myPubkey, network) {
  const found = privateTexts(deal);
  if (Object.keys(found).length === 0) return null;
  const [terms] = dealParts(deal);
  const keys = Object.fromEntries(['payer', 'payee'].map(r => [r, isObj(terms[r]) ? (own(terms[r], 'pubkey') ?? null) : null]));
  const out = {encrypted: true, decrypted: false, protocol: PROTOCOL}, errors = {};
  for (const [kind, envelope] of Object.entries(found)) {
    try {
      if (!(typeof myPubkey === 'string' && myPubkey && Object.values(keys).includes(myPubkey))) {
        throw refuse('not_a_party', "this agent's key is not a party key of these terms");
      }
      const peer = myPubkey === keys.payer ? keys.payee : keys.payer;
      // The header of a delivery must name the payee. A header check only: either party can name either key as sender
      // (static-static ECDH), so the payee's signed delivery, not this, proves who delivered it.
      out[kind] = decrypt(envelope, secret, network, kind, peer, {expectedSender: kind === 'deliverable' ? keys.payee : null});
    } catch (e) {
      if (!(e instanceof PrivateEnvelopeError)) throw e;
      out[kind] = null;
      errors[kind] = {code: e.code, message: e.message};
    }
  }
  out.decrypted = Object.keys(errors).length === 0;
  if (!out.decrypted) out.errors = errors;
  return out;
}

/**
 * A copy of a deal view with each private field decryptDealFields opened replaced by its text, to measure and to show;
 * never to hash, verify or sign (the envelopes are what was signed). The view itself when nothing was opened.
 */
export function plaintextView(deal, fields) {
  const kinds = DEAL_FIELDS.map(([k]) => k);
  const opened = Object.fromEntries(Object.entries(isObj(fields) ? fields : {}).filter(([k, v]) => kinds.includes(k) && typeof v === 'string'));
  if (Object.keys(opened).length === 0) return deal;
  const view = structuredClone(deal);
  const [, where] = dealParts(view);
  for (const [kind, [part, key]] of DEAL_FIELDS) {
    if (Object.hasOwn(opened, kind) && isPrivateEnvelope(own(where[part], key))) where[part][key] = opened[kind];
  }
  return view;
}
