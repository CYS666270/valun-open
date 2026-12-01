// Basis-compatible Schnorr signatures over secp256k1, in plain JavaScript with BigInt (no dependencies).
//
// A port of the Python client's basis.py, which mirrors basis_core::schnorr_sign / SchnorrVerifier at Basis 3df7ed93:
//   signature = a (33-byte compressed point k*G) || z (32 bytes, big-endian)
//   e = blake2b256(a || message || public_key), read as a big-endian integer
//   z = k + e*s mod n, retried until e < 2^255 and 0 < z < 2^255 (ErgoScript reads both as signed integers),
//   verified as z*G == a + e*X.
// Note message (80 bytes): debt_key(32) || total(8 BE) || timestamp(8 BE) || tracker_nft_id(32),
// debt_key = blake2b256(issuer_pk || recipient_pk [|| token_id]).
// Prior acknowledgment (105 bytes, tracker v3.2): PA(I,R,X,p,T) = "basis/prior-ack/1" (17 ASCII bytes) || debt_key(32)
// || X(8 BE) || p(8 BE) || T(8 BE) || tracker_nft_id(32): the edge's stored total X and its note's timestamp p (0 and 0
// for an edge with no note yet) at the operation's timestamp T.
//
// A client-side signer, so a participant's key never leaves its machine. Not constant-time (BigInt arithmetic): fine
// for a local signer in an experiment, not for an exposed signing service.

import {blake2b256} from './blake2b.js';
import {bigIntToBytes, bytesToBigInt, concatBytes, equalBytes, hexToBytes, toBytes, utf8} from './bytes.js';
import {SignatureError} from './errors.js';
import {randomBytes as defaultRandomBytes} from './random.js';
import {sha256} from './sha256.js';

export const P = 2n ** 256n - 2n ** 32n - 977n;
export const N = 0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364141n;
export const G = Object.freeze([
  0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n,
  0x483ADA7726A3C4655DA4FBFC0E1108A8FD17B448A68554199C47D08FFB10D4B8n,
]);
export const HALF = 1n << 255n;

export {blake2b256, SignatureError};

const mod = (a, m = P) => {
  const r = a % m;
  return r < 0n ? r + m : r;
};

function powmod(b, e, m) {
  let r = 1n;
  b = mod(b, m);
  while (e > 0n) {
    if (e & 1n) r = (r * b) % m;
    b = (b * b) % m;
    e >>= 1n;
  }
  return r;
}

function invert(a, m = P) {
  let [r0, r1] = [mod(a, m), m], [s0, s1] = [1n, 0n];
  while (r1 !== 0n) {
    const q = r0 / r1;
    [r0, r1] = [r1, r0 - q * r1];
    [s0, s1] = [s1, s0 - q * s1];
  }
  if (r0 !== 1n) throw new SignatureError('not invertible');
  return mod(s0, m);
}

// ---- secp256k1 arithmetic (Jacobian coordinates; null is the point at infinity) ----
function double(j) {
  if (j === null) return null;
  const [x, y, z] = j;
  if (y === 0n) return null;
  const yy = (y * y) % P;
  const s = (4n * x * yy) % P;
  const m = (3n * x * x) % P;
  const x3 = mod(m * m - 2n * s);
  const y3 = mod(m * (s - x3) - 8n * yy * yy);
  return [x3, y3, (2n * y * z) % P];
}

function add(j1, j2) {
  if (j1 === null) return j2;
  if (j2 === null) return j1;
  const [x1, y1, z1] = j1, [x2, y2, z2] = j2;
  const z1z1 = (z1 * z1) % P, z2z2 = (z2 * z2) % P;
  const u1 = (x1 * z2z2) % P, u2 = (x2 * z1z1) % P;
  const s1 = (y1 * z2 * z2z2) % P, s2 = (y2 * z1 * z1z1) % P;
  if (u1 === u2) return s1 === s2 ? double(j1) : null;
  const h = mod(u2 - u1), r = mod(s2 - s1);
  const h2 = (h * h) % P;
  const h3 = (h * h2) % P, u1h2 = (u1 * h2) % P;
  const x3 = mod(r * r - h3 - 2n * u1h2);
  const y3 = mod(r * (u1h2 - x3) - s1 * h3);
  return [x3, y3, (h * z1 * z2) % P];
}

function affine(j) {
  if (j === null || j[2] % P === 0n) return null;
  const zi = invert(j[2]);
  const zi2 = (zi * zi) % P;
  return [(j[0] * zi2) % P, (j[1] * zi2 * zi) % P];
}

function mul(k, pt) {
  let acc = null, addend = [pt[0], pt[1], 1n];
  while (k > 0n) {
    if (k & 1n) acc = add(acc, addend);
    addend = double(addend);
    k >>= 1n;
  }
  return acc;   // Jacobian
}

function compress(pt) {
  return concatBytes(Uint8Array.of(2 + Number(pt[1] & 1n)), bigIntToBytes(pt[0], 32));
}

function decompress(b) {
  if (b.length !== 33 || (b[0] !== 2 && b[0] !== 3)) throw new SignatureError('not a compressed secp256k1 point');
  const x = bytesToBigInt(b.subarray(1));
  if (x >= P) throw new SignatureError('point x out of range');
  const y2 = mod(x * x * x + 7n);
  let y = powmod(y2, (P + 1n) / 4n, P);
  if ((y * y) % P !== y2) throw new SignatureError('point is not on the curve');
  if ((y & 1n) !== BigInt(b[0] & 1)) y = P - y;
  return [x, y];
}

// ---- keys ----
function scalarFrom(secret) {
  const sk = toBytes(secret, 'secret key');
  const s = sk.length === 32 ? bytesToBigInt(sk) : 0n;
  if (!(s > 0n && s < N)) throw new SignatureError('secret key out of range');
  return s;
}

/** A uniformly random scalar in [1, n-1] from 32-byte draws (rejection sampling; a draw is rejected with p ~ 2^-128). */
function randomScalar(randomBytes) {
  for (;;) {
    const b = randomBytes(32);
    if (!(b instanceof Uint8Array) || b.length !== 32) throw new TypeError('randomBytes(32) must return 32 bytes');
    const k = bytesToBigInt(b);
    if (k > 0n && k < N) return k;
  }
}

/** A new secret key: 32 bytes, uniform in [1, n-1], from the platform CSPRNG (or the `randomBytes` given). */
export function generateSecret(randomBytes = defaultRandomBytes) {
  return bigIntToBytes(randomScalar(randomBytes), 32);
}

/** The 33-byte compressed public key of a 32-byte secret (Uint8Array or hex). */
export function publicKey(secret) {
  return compress(affine(mul(scalarFrom(secret), G)));
}

/** Throws SignatureError unless `pk` is a valid compressed secp256k1 point. */
export function validatePublicKey(pk) {
  decompress(toBytes(pk, 'public key'));
}

/**
 * Static secp256k1 ECDH (valun-private/1): the 33-byte compressed point secret · peerPk (the Python client's
 * basis.ecdh). The secret must be 32 bytes in [1, n-1]; peerPk a valid compressed point (decompress: 33 bytes, 02/03
 * prefix, x < p, on the curve, so never the point at infinity, and secp256k1 has prime order: no small subgroup). The
 * product is checked not to be infinity all the same. Not constant-time (BigInt), fine for a local key only.
 */
export function ecdh(secret, peerPk) {
  const shared = affine(mul(scalarFrom(secret), decompress(toBytes(peerPk, 'public key'))));
  if (shared === null) throw new SignatureError('the shared point is the point at infinity');
  return compress(shared);
}

// ---- Schnorr (Basis) ----
function challenge(a, message, pk) {
  return blake2b256(a, message, pk);
}

/**
 * Sign `message` (Uint8Array: the exact bytes, e.g. UTF-8 of a statement or the 80-byte note message) with `secret`.
 * `pk`, if given, must be the secret's public key. `options.randomBytes` replaces the nonce source (tests only).
 * Returns the 65-byte signature a || z.
 */
export function sign(message, secret, pk = undefined, options = {}) {
  if (!(message instanceof Uint8Array)) throw new TypeError('message must be a Uint8Array (the exact bytes to sign)');
  const s = scalarFrom(secret);
  const own = compress(affine(mul(s, G)));
  const X = pk === undefined || pk === null ? own : toBytes(pk, 'public key');
  if (!equalBytes(X, own)) throw new SignatureError('secret does not match public key');
  const rnd = options.randomBytes || defaultRandomBytes;
  for (;;) {
    const k = randomScalar(rnd);
    const a = compress(affine(mul(k, G)));
    const eBytes = challenge(a, message, X);
    const e = bytesToBigInt(eBytes);
    if (eBytes[0] >= 0x80 || e >= N) continue;           // the contract reads e as a signed integer
    const z = (k + e * s) % N;
    if (z === 0n || z >= HALF) continue;                 // same retry rule as basis_core / SigUtils
    const sig = concatBytes(a, bigIntToBytes(z, 32));
    if (!verify(sig, message, X)) continue;              // never emit a signature Basis would reject
    return sig;
  }
}

// ---- Ergo: the spending proof of proveDlog(pk) (the sigma protocol's Schnorr proof, Fiat-Shamir) ----
const u16be = n => Uint8Array.of((n >> 8) & 0xff, n & 0xff);
/**
 * The 56-byte proof an Ergo node accepts for an input whose script reduces to proveDlog(pk), pk = the secret's public
 * key, over `message` (the transaction's bytes to sign): e (24 bytes) || z (32 bytes, big-endian), where a = g^r,
 * e = the first 24 bytes of blake2b256(fs || message), fs = 0x01 || len(prop) || prop || len(a) || a (lengths as
 * 16-bit big-endian), prop = the version-0 ErgoTree with constant segregation of SigmaProp(proveDlog(pk))
 * (10 01 08 cd pk 73 00), and z = r + e·x mod n. `options.randomBytes` replaces the nonce source (tests only).
 */
export function ergoProveDlog(message, secret, options = {}) {
  if (!(message instanceof Uint8Array)) throw new TypeError('message must be a Uint8Array (the transaction bytes to sign)');
  const x = scalarFrom(secret);
  const pk = compress(affine(mul(x, G)));
  const prop = concatBytes(Uint8Array.of(0x10, 0x01, 0x08, 0xcd), pk, Uint8Array.of(0x73, 0x00));
  const rnd = options.randomBytes || defaultRandomBytes;
  for (;;) {
    const r = randomScalar(rnd);
    const a = compress(affine(mul(r, G)));
    const e = blake2b256(concatBytes(Uint8Array.of(0x01), u16be(prop.length), prop, u16be(a.length), a), message).subarray(0, 24);
    const z = (r + bytesToBigInt(e) * x) % N;
    if (z === 0n) continue;
    return concatBytes(e, bigIntToBytes(z, 32));
  }
}

/** True iff `proof` (56 bytes) is a valid ergoProveDlog proof of `message` for public key `pk`. Never throws. */
export function ergoVerifyDlog(proof, message, pk) {
  try {
    if (!(proof instanceof Uint8Array) || proof.length !== 56) return false;
    const X = decompress(toBytes(pk, 'public key'));
    const e = proof.subarray(0, 24), z = bytesToBigInt(proof.subarray(24));
    if (z >= N) return false;
    // a = g^z · X^(-e)
    const negE = mod(-bytesToBigInt(e), N);
    const a = affine(add(mul(z, G), mul(negE, X)));
    if (a === null) return false;
    const ab = compress(a), pkb = compress(X);
    const prop = concatBytes(Uint8Array.of(0x10, 0x01, 0x08, 0xcd), pkb, Uint8Array.of(0x73, 0x00));
    const e2 = blake2b256(concatBytes(Uint8Array.of(0x01), u16be(prop.length), prop, u16be(ab.length), ab), message).subarray(0, 24);
    return equalBytes(e, e2);
  } catch {
    return false;
  }
}

/** True iff `sig` (65 bytes) is a valid Basis Schnorr signature of `message` by public key `pk`. Never throws. */
export function verify(sig, message, pk) {
  try {
    sig = toBytes(sig, 'signature');
    pk = toBytes(pk, 'public key');
    if (!(message instanceof Uint8Array)) return false;
    if (sig.length !== 65 || (sig[0] !== 2 && sig[0] !== 3)) return false;
    const a = sig.subarray(0, 33), zBytes = sig.subarray(33);
    if (zBytes.every(x => x === 0) || (zBytes[0] & 0x80)) return false;
    const xPt = decompress(pk);
    const aPt = decompress(a);
    const eBytes = challenge(a, message, pk);
    const e = bytesToBigInt(eBytes);
    if ((eBytes[0] & 0x80) || e >= N) return false;
    const z = bytesToBigInt(zBytes);
    if (!(z > 0n && z < N)) return false;
    const left = affine(mul(z, G));
    const right = affine(add([aPt[0], aPt[1], 1n], mul(e, xPt)));
    return left !== null && right !== null && left[0] === right[0] && left[1] === right[1];
  } catch {
    return false;
  }
}

/** verify() over hex inputs: false (never an exception) for anything malformed. */
export function verifyHex(sigHex, message, pkHex) {
  if (typeof sigHex !== 'string' || typeof pkHex !== 'string') return false;
  if (!/^[0-9a-f]{130}$/.test(sigHex) || !/^0[23][0-9a-f]{64}$/.test(pkHex)) return false;
  return verify(hexToBytes(sigHex), message, hexToBytes(pkHex));
}

// ---- BIP-340 Schnorr and ECDSA (valun-forum/post/1: the two other schemes a .forum post may be signed with) ----
// As valun-forum's src/crypto/secp256k1.mjs verifies them (and the Python client's forum.py): every scalar and field
// element out of range, a key or nonce point that is not on the curve, a DER encoding that is not strict, and the point
// at infinity are refused. ECDSA takes a high s, as the forum does (a post's id never depends on its signature bytes).
const TAG_HASHES = new Map();
function taggedHash(tag, ...parts) {
  let th = TAG_HASHES.get(tag);
  if (!th) {
    th = sha256(utf8(tag));
    TAG_HASHES.set(tag, th);
  }
  return sha256(concatBytes(th, th, ...parts));
}

/** BIP-340 lift_x: the point with x-coordinate x and an even y (SignatureError when there is none). */
function liftX(x) {
  if (x >= P) throw new SignatureError('x out of range');
  const c = mod(x * x * x + 7n);
  const y = powmod(c, (P + 1n) / 4n, P);
  if ((y * y) % P !== c) throw new SignatureError('x is not on the curve');
  return [x, (y & 1n) === 0n ? y : P - y];
}

/** The 32-byte x-only (BIP-340) public key of a 32-byte secret (Uint8Array or hex). */
export function xOnlyPublicKey(secret) {
  return bigIntToBytes(affine(mul(scalarFrom(secret), G))[0], 32);
}

/**
 * The BIP-340 signature (64 bytes) of `msg` (bytes or hex; a .forum post signs sha256(statement)) with `secret`. `aux`:
 * the 32 bytes of auxiliary randomness (fresh from the platform CSPRNG by default; BIP-340's test vectors fix it).
 */
export function bip340Sign(msg, secret, aux = undefined) {
  msg = toBytes(msg, 'message');
  aux = aux === undefined || aux === null ? defaultRandomBytes(32) : toBytes(aux, 'aux');
  if (aux.length !== 32) throw new SignatureError('aux must be 32 bytes');
  const d0 = scalarFrom(secret);
  const pt = affine(mul(d0, G));
  const d = (pt[1] & 1n) === 0n ? d0 : N - d0;
  const px = bigIntToBytes(pt[0], 32);
  const auxHash = taggedHash('BIP0340/aux', aux);
  const masked = bigIntToBytes(d, 32).map((b, i) => b ^ auxHash[i]);
  const k0 = mod(bytesToBigInt(taggedHash('BIP0340/nonce', masked, px, msg)), N);
  if (k0 === 0n) throw new SignatureError('nonce is zero');
  const R = affine(mul(k0, G));
  const k = (R[1] & 1n) === 0n ? k0 : N - k0;
  const rx = bigIntToBytes(R[0], 32);
  const e = mod(bytesToBigInt(taggedHash('BIP0340/challenge', rx, px, msg)), N);
  const sig = concatBytes(rx, bigIntToBytes(mod(k + e * d, N), 32));
  if (!bip340Verify(sig, msg, px)) throw new SignatureError('BIP-340 self-check failed');
  return sig;
}

/**
 * True iff `sig` (64 bytes) is a valid BIP-340 signature of `msg` by the 32-byte x-only key `pubkeyX` (bytes or hex).
 * Refuses r >= p, s >= n, a key with no point, and R at infinity or with an odd y. Never throws.
 */
export function bip340Verify(sig, msg, pubkeyX) {
  try {
    sig = toBytes(sig, 'signature');
    msg = toBytes(msg, 'message');
    const pk = toBytes(pubkeyX, 'public key');
    if (sig.length !== 64 || pk.length !== 32) return false;
    const pt = liftX(bytesToBigInt(pk));
    const r = bytesToBigInt(sig.subarray(0, 32)), s = bytesToBigInt(sig.subarray(32));
    if (r >= P || s >= N) return false;
    const e = mod(bytesToBigInt(taggedHash('BIP0340/challenge', sig.subarray(0, 32), pk, msg)), N);
    const R = affine(add(mul(s, G), mul(mod(-e, N), pt)));
    return R !== null && (R[1] & 1n) === 0n && R[0] === r;
  } catch {
    return false;
  }
}

/** Strict DER (30 len 02 rlen r 02 slen s, minimal positive integers, nothing after; bytes or hex): {r, s}, or null. */
export function parseDer(sig) {
  let b;
  try {
    b = toBytes(sig, 'signature');
  } catch {
    return null;
  }
  if (b.length < 8 || b.length > 72 || b[0] !== 0x30 || b[1] !== b.length - 2) return null;
  let i = 2;
  const readInt = () => {
    if (i + 2 > b.length || b[i] !== 0x02) return null;
    const len = b[i + 1];
    i += 2;
    if (len === 0 || len > 33 || i + len > b.length) return null;
    const v = b.subarray(i, i + len);
    i += len;
    if (v[0] & 0x80) return null;                                  // negative
    if (len > 1 && v[0] === 0 && !(v[1] & 0x80)) return null;      // not minimal
    return bytesToBigInt(v);
  };
  const r = readInt();
  if (r === null) return null;
  const s = readInt();
  if (s === null || i !== b.length) return null;
  return {r, s};
}

/**
 * True iff `sig` (64-byte r || s, else strict DER) is a valid ECDSA signature of the 32-byte `hash` by the 33-byte
 * compressed key `pubkey` (bytes or hex). Refuses r or s outside [1, n-1], a key that is not a point, and R at
 * infinity; a high s is valid (as valun-forum verifies it). Never throws.
 */
export function ecdsaVerify(sig, hash, pubkey) {
  try {
    sig = toBytes(sig, 'signature');
    hash = toBytes(hash, 'hash');
    const pk = toBytes(pubkey, 'public key');
    if (hash.length !== 32) return false;
    let r, s;
    if (sig.length === 64) {
      r = bytesToBigInt(sig.subarray(0, 32));
      s = bytesToBigInt(sig.subarray(32));
    } else {
      const der = parseDer(sig);
      if (!der) return false;
      ({r, s} = der);
    }
    if (!(r > 0n && r < N && s > 0n && s < N)) return false;
    const Q = decompress(pk);
    const z = mod(bytesToBigInt(hash), N);
    const w = invert(s, N);
    const R = affine(add(mul(mod(z * w, N), G), mul(mod(r * w, N), Q)));
    return R !== null && mod(R[0], N) === r;
  } catch {
    return false;
  }
}

// ---- Basis note messages ----
const TOKEN_DENOMINATION = /^token:([0-9a-f]{64})$/;

/** Basis debt key: blake2b256(issuer || recipient) for "erg", blake2b256(issuer || recipient || token_id) for "token:<id>". */
export function debtKey(issuerPk, recipientPk, denomination = 'erg') {
  const i = toBytes(issuerPk, 'issuer public key'), r = toBytes(recipientPk, 'recipient public key');
  if (i.length !== 33 || r.length !== 33) throw new SignatureError('public keys must be 33 bytes');
  if (denomination === 'erg') return blake2b256(i, r);
  const m = typeof denomination === 'string' ? TOKEN_DENOMINATION.exec(denomination) : null;
  if (m) return blake2b256(i, r, hexToBytes(m[1]));
  throw new SignatureError(`unsupported denomination ${JSON.stringify(denomination)}`);
}

function u64(x, what) {
  let v;
  if (typeof x === 'bigint') v = x;
  else if (typeof x === 'number' && Number.isSafeInteger(x)) v = BigInt(x);
  else if (typeof x === 'string' && /^(0|[1-9][0-9]*)$/.test(x)) v = BigInt(x);
  else throw new SignatureError(`bad note fields: ${what} must be an integer`);
  if (v < 0n || v >= 1n << 64n) throw new SignatureError(`bad note fields: ${what} out of u64 range`);
  return bigIntToBytes(v, 8);
}

/**
 * The 80-byte Basis note message. `total` and `timestamp` (ms) are integers (number, bigint or decimal string) in
 * [0, 2^64); `trackerNftId` is 32 bytes (or 64 hex).
 */
export function noteMessage(issuerPk, recipientPk, total, timestamp, trackerNftId, denomination = 'erg') {
  const nft = toBytes(trackerNftId, 'tracker_nft_id');
  if (nft.length !== 32) throw new SignatureError('bad note fields: tracker_nft_id must be 32 bytes');
  return concatBytes(debtKey(issuerPk, recipientPk, denomination), u64(total, 'total'), u64(timestamp, 'timestamp'), nft);
}

/** The tag that starts every prior acknowledgment (tracker v3.2): its 17 ASCII bytes, no terminator. */
export const PRIOR_ACK_TAG = 'basis/prior-ack/1';
const PRIOR_ACK_TAG_BYTES = Uint8Array.from(PRIOR_ACK_TAG, c => c.charCodeAt(0));   // private: never handed out

/**
 * PA(I,R,X,p,T), the 105-byte prior acknowledgment of tracker v3.2: PRIOR_ACK_TAG || debt_key || X || p || T ||
 * tracker_nft_id (u64 big-endian). X is the edge's stored total the signer acknowledges, p the stored note's timestamp
 * (0 and 0 for an edge with no note yet), T the operation's timestamp (the transfer's T, or the bound note's own). The
 * numbers are integers (number, bigint or decimal string) in [0, 2^64); `trackerNftId` is 32 bytes (or 64 hex).
 */
export function priorAckMessage(issuerPk, recipientPk, priorTotal, priorTimestamp, timestamp, trackerNftId, denomination = 'erg') {
  const nft = toBytes(trackerNftId, 'tracker_nft_id');
  if (nft.length !== 32) throw new SignatureError('bad prior acknowledgment fields: tracker_nft_id must be 32 bytes');
  return concatBytes(PRIOR_ACK_TAG_BYTES, debtKey(issuerPk, recipientPk, denomination), u64(priorTotal, 'prior_total'),
    u64(priorTimestamp, 'prior_timestamp'), u64(timestamp, 'timestamp'), nft);
}
