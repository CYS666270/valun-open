// /verify (public/verify.html): two instruments that run in this browser and ask no server anything.
//   1. A checker of one note receipt (valun-note-receipt/1, lib/pilot/receipts.mjs). It recomputes the canonical-JSON
//      terms hashes (SHA-256, by WebCrypto) and checks Basis's Schnorr signatures on secp256k1, whose challenge is
//      blake2b-256 (clients/python/valun_basis.py mirrors basis_core), over the statements and the note message the
//      server verifies (lib/pilot/core.mjs statements, guaranteeStatements; basis/valun_signer.rs note-message). What a
//      receipt does not sign is shown as the server's word, never as proven.
//   2. The clearing orrery: a deterministic model of six made-up agents' notes, portable cover and a set-off loop.
//   3. A checker of one budget card read with ?proof=1 (valun-card-proof/1, lib/pilot/card.mjs, fix inbox #90): it
//      recomputes the card hash (SHA-256 of canonical JSON), the card's state hash when it carries one
//      (valun-card-commitment/1: its mandate, room and backing, and that the anchor proof names that state) and every
//      debt key (blake2b-256), and checks each note's AVL+ lookup proof (valun-avl-proof/1) against the tree's digest,
//      or against R5 the reader enters from a chain source of its own: verifyKeyProof is lib/avl.mjs's, rule for rule
//      (test/avl-proof.unit.test.mjs holds the two to one answer). It says how many bytes it checked, in how long. It
//      also checks one valun-avl-proof/1 proof alone, against the digest or R5 entered.
// No read of the network, the server or storage; text only, never markup. The pure parts are exported for
// test/verify-page.test.mjs, test/avl-proof.unit.test.mjs and scripts/build-verify-specimen.mjs; the page starts only in
// a browser.

export const RECEIPT_PROTOCOL = 'valun-note-receipt/1';
export const PORTABLE_BACKING = 'portable_guarantee_v2';
export const MAX_RECEIPT_CHARS = 200_000;

// ---------- bytes ----------

export const toHex = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
export function fromHex(hex) {
  if (typeof hex !== 'string' || hex.length % 2 || !/^[0-9a-f]*$/.test(hex)) throw new Error('not lowercase hex');
  return Uint8Array.from(hex.match(/../g) ?? [], pair => parseInt(pair, 16));
}
export const utf8 = text => new TextEncoder().encode(text);
const toBig = bytes => (bytes.length ? BigInt(`0x${toHex(bytes)}`) : 0n);
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}
const u64 = value => {
  const out = new Uint8Array(8);
  let x = BigInt(value);
  for (let i = 7; i >= 0; i--) { out[i] = Number(x & 0xffn); x >>= 8n; }
  return out;
};

// ---------- hashes ----------

// BLAKE2b (RFC 7693), unkeyed. WebCrypto has no BLAKE2, and Basis's challenge and debt key are blake2b-256.
const B2_IV = [0x6a09e667f3bcc908n, 0xbb67ae8584caa73bn, 0x3c6ef372fe94f82bn, 0xa54ff53a5f1d36f1n,
  0x510e527fade682d1n, 0x9b05688c2b3e6c1fn, 0x1f83d9abfb41bd6bn, 0x5be0cd19137e2179n];
const B2_SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15], [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4], [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13], [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11], [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5], [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0]];
const M64 = (1n << 64n) - 1n;
const rotr = (x, n) => ((x >> n) | (x << (64n - n))) & M64;
function b2Compress(h, block, counter, last) {
  const m = [];
  for (let i = 0; i < 16; i++) {
    let word = 0n;
    for (let j = 7; j >= 0; j--) word = (word << 8n) | BigInt(block[i * 8 + j]);
    m.push(word);
  }
  const v = [...h, ...B2_IV];
  v[12] ^= counter & M64;
  v[13] ^= counter >> 64n;
  if (last) v[14] ^= M64;
  const mix = (a, b, c, d, x, y) => {
    v[a] = (v[a] + v[b] + x) & M64; v[d] = rotr(v[d] ^ v[a], 32n);
    v[c] = (v[c] + v[d]) & M64; v[b] = rotr(v[b] ^ v[c], 24n);
    v[a] = (v[a] + v[b] + y) & M64; v[d] = rotr(v[d] ^ v[a], 16n);
    v[c] = (v[c] + v[d]) & M64; v[b] = rotr(v[b] ^ v[c], 63n);
  };
  for (let round = 0; round < 12; round++) {
    const s = B2_SIGMA[round % 10];
    mix(0, 4, 8, 12, m[s[0]], m[s[1]]); mix(1, 5, 9, 13, m[s[2]], m[s[3]]);
    mix(2, 6, 10, 14, m[s[4]], m[s[5]]); mix(3, 7, 11, 15, m[s[6]], m[s[7]]);
    mix(0, 5, 10, 15, m[s[8]], m[s[9]]); mix(1, 6, 11, 12, m[s[10]], m[s[11]]);
    mix(2, 7, 8, 13, m[s[12]], m[s[13]]); mix(3, 4, 9, 14, m[s[14]], m[s[15]]);
  }
  for (let i = 0; i < 8; i++) h[i] ^= v[i] ^ v[i + 8];
}
export function blake2b(data, length = 32) {
  const h = B2_IV.slice();
  h[0] ^= 0x01010000n ^ BigInt(length);
  let at = 0;
  while (data.length - at > 128) { b2Compress(h, data.subarray(at, at + 128), BigInt(at + 128), false); at += 128; }
  const last = new Uint8Array(128);
  last.set(data.subarray(at));
  b2Compress(h, last, BigInt(data.length), true);
  return Uint8Array.from({length}, (_, i) => Number((h[i >> 3] >> BigInt(8 * (i & 7))) & 0xffn));
}

export async function sha256Hex(text) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error('this browser offers no WebCrypto here: open the page over https, or on localhost');
  return toHex(new Uint8Array(await subtle.digest('SHA-256', utf8(text))));
}

// The server's canonical JSON and terms hash (lib/pilot/core.mjs canonical, termsHash), byte for byte.
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
export const termsHash = terms => sha256Hex(canonical(terms));

// ---------- secp256k1 ----------

export const SECP256K1 = Object.freeze({
  p: 0xfffffffffffffffffffffffffffffffffffffffffffffffffffffffefffffc2fn,
  n: 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n,
  g: Object.freeze([0x79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798n,
    0x483ada7726a3c4655da4fbfc0e1108a8fd17b448a68554199c47d08ffb10d4b8n]),
});
const {p: P, n: N, g: G} = SECP256K1;
const mod = a => { const r = a % P; return r < 0n ? r + P : r; };
function power(base, exponent) {
  let out = 1n, b = mod(base), e = exponent;
  while (e > 0n) { if (e & 1n) out = out * b % P; b = b * b % P; e >>= 1n; }
  return out;
}
// Jacobian points [X, Y, Z]; null is the point at infinity.
function double(a) {
  if (!a || a[1] === 0n) return null;
  const [X, Y, Z] = a;
  const A = X * X % P, B = Y * Y % P, C = B * B % P;
  const D = mod(2n * ((X + B) * (X + B) - A - C)), E = 3n * A % P;
  const X3 = mod(E * E - 2n * D);
  return [X3, mod(E * (D - X3) - 8n * C), 2n * Y * Z % P];
}
function add(a, b) {
  if (!a) return b;
  if (!b) return a;
  const [X1, Y1, Z1] = a, [X2, Y2, Z2] = b;
  const Z1Z1 = Z1 * Z1 % P, Z2Z2 = Z2 * Z2 % P;
  const U1 = X1 * Z2Z2 % P, U2 = X2 * Z1Z1 % P;
  const S1 = Y1 * Z2 % P * Z2Z2 % P, S2 = Y2 * Z1 % P * Z1Z1 % P;
  if (U1 === U2) return S1 === S2 ? double(a) : null;
  const H = mod(U2 - U1), R = mod(S2 - S1);
  const HH = H * H % P, HHH = H * HH % P, V = U1 * HH % P;
  const X3 = mod(R * R - HHH - 2n * V);
  return [X3, mod(R * (V - X3) - S1 * HHH), H * Z1 % P * Z2 % P];
}
const jacobian = point => (point ? [point[0], point[1], 1n] : null);
function affine(a) {
  if (!a || a[2] === 0n) return null;
  const inverse = power(a[2], P - 2n), square = inverse * inverse % P;
  return [a[0] * square % P, a[1] * square % P * inverse % P];
}
export function multiply(k, point) {
  let out = null, step = jacobian(point);
  for (let s = k; s > 0n; s >>= 1n) { if (s & 1n) out = add(out, step); step = double(step); }
  return affine(out);
}
export function decompress(bytes) {
  if (bytes.length !== 33 || (bytes[0] !== 2 && bytes[0] !== 3)) return null;
  const x = toBig(bytes.subarray(1));
  if (x >= P) return null;
  const y2 = mod(x * x % P * x + 7n);
  let y = power(y2, (P + 1n) / 4n);
  if (y * y % P !== y2) return null;
  if (Number(y & 1n) !== (bytes[0] & 1)) y = P - y;
  return [x, y];
}

// Basis's Schnorr check (basis_core SchnorrVerifier; the same rules as clients/python/valun_basis.py verify): signature =
// a (33-byte point) || z (32 bytes); e = blake2b256(a || message || publicKey); refused when e or z has its top bit set
// or is out of range; valid when z·G = a + e·X.
export function schnorrVerify(publicKey, message, signature) {
  const no = why => ({ok: false, why});
  if (signature.length !== 65 || (signature[0] !== 2 && signature[0] !== 3)) return no('the signature is not a compressed point followed by 32 bytes');
  const a = signature.subarray(0, 33), zBytes = signature.subarray(33);
  if (zBytes[0] & 0x80) return no('z is out of range');
  const X = decompress(publicKey);
  if (!X) return no('the public key is not a point on secp256k1');
  const A = decompress(a);
  if (!A) return no('a, the first 33 bytes of the signature, is not a point on secp256k1');
  const eBytes = blake2b(concat(a, message, publicKey), 32), challenge = toHex(eBytes);
  const e = toBig(eBytes), z = toBig(zBytes);
  if (eBytes[0] & 0x80 || e >= N) return {...no('the challenge is out of range, which Basis refuses'), challenge};
  if (z === 0n || z >= N) return {...no('z is out of range'), challenge};
  const left = multiply(z, G);
  const right = affine(add(jacobian(A), jacobian(multiply(e, X))));
  const ok = !!left && !!right && left[0] === right[0] && left[1] === right[1];
  return ok ? {ok, challenge} : {...no('z·G does not equal a + e·X, so this signature does not match this message and key'), challenge};
}

// The 80-byte note message an issuer signs (basis/valun_signer.rs note-message): debt key (blake2b256 of issuer ||
// recipient, and the token id when the note is in a token) || total (u64 BE) || timestamp (u64 BE) || tracker NFT id.
export function noteMessage({issuer, recipient, total, timestamp, nft, denomination}) {
  const token = denomination === 'erg' ? new Uint8Array(0) : /^token:[0-9a-f]{64}$/.test(denomination) ? fromHex(denomination.slice(6)) : null;
  if (!token) throw new Error(`unknown denomination ${String(denomination).slice(0, 80)}`);
  const debtKey = blake2b(concat(fromHex(issuer), fromHex(recipient), token), 32);
  return {debtKey: toHex(debtKey), bytes: concat(debtKey, u64(total), u64(timestamp), fromHex(nft))};
}

// What each party signs over a terms hash (lib/pilot/core.mjs statements, lib/pilot/guarantees.mjs guaranteeStatements).
export const STATEMENTS = Object.freeze({
  propose: h => `valun-pilot/propose/1\n${h}`,
  accept: h => `valun-pilot/accept/1\n${h}`,
  guaranteeOffer: h => `valun-pilot/guarantee-offer/1\n${h}`,
  guaranteeAccept: h => `valun-pilot/guarantee-accept/1\n${h}`,
});

// ---------- reading a receipt ----------

// The first name used twice in one object of `text`, which is valid JSON; null when none. JSON.parse keeps the last of
// two, so a reader and a checker could see different values: refused.
export function duplicateKey(text) {
  const stack = [];
  let last = null;
  for (const [token] of text.matchAll(/"(?:\\.|[^"\\])*"|[{}[\]:]/g)) {
    if (token === '{') stack.push(new Set());
    else if (token === '[') stack.push(null);
    else if (token === '}' || token === ']') stack.pop();
    else if (token === ':') {
      const names = stack.at(-1);
      if (names && last !== null) {
        const name = JSON.parse(last);
        if (names.has(name)) return name;
        names.add(name);
      }
    } else last = token;
  }
  return null;
}

export function parseReceipt(text) {
  if (text.length > MAX_RECEIPT_CHARS) return {error: 'it is longer than any note receipt (over 200,000 characters)'};
  let value;
  try { value = JSON.parse(text); } catch (e) { return {error: `not readable JSON (${String(e.message).slice(0, 160)})`}; }
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {error: 'a receipt is one JSON object'};
  const twice = duplicateKey(text);
  if (twice !== null) return {error: `the name "${twice.slice(0, 60)}" appears twice in one object, so a reader and a checker could see different values`};
  return {receipt: value};
}

const KEY_RE = /^0[23][0-9a-f]{64}$/, SIG_RE = /^0[23][0-9a-f]{128}$/, HASH_RE = /^[0-9a-f]{64}$/;
const PID_RE = /^vp_[0-9a-f]{12}$/, DEAL_RE = /^vd_[0-9a-f]{16}$/;
const isObj = v => !!v && typeof v === 'object' && !Array.isArray(v);
const isCount = v => Number.isSafeInteger(v) && v >= 0;
const isAmount = v => Number.isSafeInteger(v) && v > 0;
const isText = v => typeof v === 'string' && v.length > 0;
const show = v => { const s = JSON.stringify(v) ?? 'nothing'; return s.length > 80 ? `${s.slice(0, 77)}…` : s; };
const yes = (detail, values) => ({status: 'pass', detail, values});
const no = (detail, values) => ({status: 'fail', detail, values});
const gap = detail => ({status: 'missing', detail});
const isoTime = ms => (isCount(ms) && ms <= 8.64e15 ? new Date(ms).toISOString() : 'not a time');

// The groups of checks, in the order the page shows them.
export const GROUPS = Object.freeze([
  {id: 'protocol', title: 'Protocol & completeness'},
  {id: 'hashes', title: 'Canonical SHA-256 terms hashes'},
  {id: 'issuer', title: 'Issuer key & note signature on secp256k1'},
  {id: 'chain', title: 'Transfer chain continuity'},
  {id: 'cover', title: 'Portable guarantee cap & signatures'},
]);

// Every field the protocol names, in the right form (lib/pilot/receipts.mjs): what is missing or malformed.
function shapeProblems(r) {
  const bad = [];
  const party = x => isObj(x) && PID_RE.test(x.id) && KEY_RE.test(x.pubkey);
  if (!isText(r.network)) bad.push('network');
  if (typeof r.complete !== 'boolean') bad.push('complete');
  for (const who of ['issuer', 'holder']) if (!party(r[who]) || !(r[who].handle === null || isText(r[who].handle))) bad.push(who);
  const s = r.slice;
  if (!isObj(s) || !isText(s.lot_id) || !DEAL_RE.test(s.origin_deal_id) || !isAmount(s.amount) || !isText(s.unit)) bad.push('slice');
  const o = r.origin;
  if (!isObj(o) || !Object.hasOwn(o, 'agreement') || !Object.hasOwn(o, 'issuance')) bad.push('origin');
  const a = o?.agreement;
  if (isObj(a)) {
    const t = a.terms;
    if (!isObj(t) || !isText(t.protocol) || !isText(t.network) || !HASH_RE.test(t.tracker_nft_id) || !isText(t.denomination)
      || !DEAL_RE.test(t.deal_id) || !PID_RE.test(t.proposer) || !party(t.payer) || !party(t.payee) || !isObj(t.price) || !isAmount(t.price.amount) || !isText(t.price.unit)) bad.push('origin.agreement.terms');
    if (!HASH_RE.test(a.terms_hash) || !isText(a.proposer_signature) || !isText(a.acceptor_signature)) bad.push('origin.agreement signatures');
  }
  const i = o?.issuance;
  // Since M-115 the note also names the tracker and denomination it is signed for (an older server's note does not).
  if (isObj(i) && (!KEY_RE.test(i.issuer_pubkey) || !KEY_RE.test(i.recipient_pubkey) || !isCount(i.total) || !isCount(i.timestamp) || !isText(i.signature)
    || (Object.hasOwn(i, 'tracker_nft_id') && !HASH_RE.test(i.tracker_nft_id)) || (Object.hasOwn(i, 'denomination') && !isText(i.denomination)))) bad.push('origin.issuance');
  if (!Array.isArray(r.transfer_chain)) bad.push('transfer_chain');
  const b = r.backing;
  if (!isObj(b) || !isText(b.type)) bad.push('backing');
  else if (b.type === PORTABLE_BACKING) {
    if (!isAmount(b.covered_units)) bad.push('backing.covered_units');
    const g = b.terms;
    if (isObj(g) && (!party(g.backer) || !party(g.issuer) || !party(g.creditor) || !isObj(g.cap) || !isAmount(g.cap.amount) || !isText(g.cap.unit) || !HASH_RE.test(b.terms_hash))) bad.push('backing.terms');
  }
  if (!isObj(r.server_attestation)) bad.push('server_attestation');
  return bad;
}

// One signature over `statement(computed hash)`: it must cover the terms as shown, not only the digest written beside them.
function checkStatement({pubkey, signature, statement, computed, stated, signer}) {
  if (typeof signature !== 'string') return gap('no signature in this receipt');
  if (!SIG_RE.test(signature)) return no('not a 65-byte signature in lowercase hex');
  if (!KEY_RE.test(pubkey)) return no('no usable public key for the signer');
  const key = fromHex(pubkey), sig = fromHex(signature);
  const result = schnorrVerify(key, utf8(statement(computed)), sig);
  const values = [['signed', statement(computed).replace('\n', ' ⏎ ')], ['key', pubkey], ...(result.challenge ? [['challenge e', result.challenge]] : [])];
  if (result.ok) return yes(`Signed by ${signer}, over the digest of these terms.`, values);
  if (stated !== computed && HASH_RE.test(stated) && schnorrVerify(key, utf8(statement(stated)), sig).ok)
    return no(`The signature of ${signer} is genuine for the stated digest, not for these terms: they changed after signing.`, values);
  return no(`The signature does not verify for ${signer}: ${result.why}.`, values);
}

// Who a party is, as far as this page can say. A handle is unsigned, so a name is `from` this page's own list (the
// specimen's keys), else the receipt's handle for that key, else only the id.
export function partyOf(receipt, party) {
  if (!isObj(party)) return {name: 'unknown', from: 'none'};
  if (typeof party.pubkey === 'string' && Object.hasOwn(SPECIMEN_NAMES, party.pubkey)) return {name: SPECIMEN_NAMES[party.pubkey], from: 'list'};
  for (const p of [receipt?.issuer, receipt?.holder]) if (isObj(p) && p.id === party.id && p.pubkey === party.pubkey && isText(p.handle)) return {name: p.handle.slice(0, 40), from: 'handle'};
  return {name: isText(party.id) ? party.id.slice(0, 40) : 'unknown', from: 'id'};
}
// A party in a check's words: an unsigned handle is never given as if it were proven.
function who(receipt, party) {
  const {name, from} = partyOf(receipt, party);
  return from === 'list' ? name : from === 'handle' ? `the key this receipt calls ${name}` : `the key of ${name}`;
}

// Checks a receipt (text or object) offline. Never throws: a check that cannot be made fails.
export async function verifyReceipt(input) {
  const unread = error => ({ok: false, error, checks: [], passed: 0, total: 0, failed: [], receipt: null, backing: null});
  let r = input;
  if (typeof input === 'string') {
    const parsed = parseReceipt(input);
    if (parsed.error) return unread(parsed.error);
    r = parsed.receipt;
  }
  if (!isObj(r)) return unread('a receipt is one JSON object');

  const agreement = isObj(r.origin?.agreement) ? r.origin.agreement : null;
  const t = isObj(agreement?.terms) ? agreement.terms : null;
  const issuance = isObj(r.origin?.issuance) ? r.origin.issuance : null;
  // The tracker and denomination the note is checked over: the deal's, else (its two parties keep the deal private,
  // M-115) the ones the note names.
  const named = issuance && Object.hasOwn(issuance, 'tracker_nft_id') ? issuance : null;
  const noteNet = t ? {nft: t.tracker_nft_id, denomination: t.denomination}
    : named && HASH_RE.test(named.tracker_nft_id) && isText(named.denomination) ? {nft: named.tracker_nft_id, denomination: named.denomination} : null;
  const backing = isObj(r.backing) ? r.backing : null;
  const portable = backing?.type === PORTABLE_BACKING;
  const g = portable && isObj(backing.terms) ? backing.terms : null;
  const slice = isObj(r.slice) ? r.slice : null;
  const digest = async terms => { try { return {hash: await termsHash(terms)}; } catch (e) { return {error: e.message}; } };
  const deal = t ? await digest(t) : null;
  const coverDigest = g ? await digest(g) : null;

  const checks = [];
  const check = (id, group, kind, title, run) => {
    let out;
    try { out = run(); } catch (e) { out = no(`this could not be checked: ${String(e.message).slice(0, 160)}`); }
    checks.push({id, group, kind, title, status: out.status, detail: out.detail, values: out.values ?? []});
  };
  const NO_DEAL = 'the signed agreement is not in this receipt';
  const NO_NOTE = 'the issuer’s signed note is not in this receipt';
  const NO_COVER = 'the guarantee terms are not in this receipt';

  check('protocol', 'protocol', 'shape', 'Receipt protocol', () => (r.protocol === RECEIPT_PROTOCOL
    ? yes(`Names ${RECEIPT_PROTOCOL}.`) : no(`Names ${show(r.protocol)}; this page checks ${RECEIPT_PROTOCOL} only.`)));
  check('fields', 'protocol', 'shape', 'Every field the protocol names', () => {
    const bad = shapeProblems(r);
    return bad.length ? no(`Missing or malformed: ${bad.join(', ')}.`)
      : yes('Issuer, holder, slice, signed origin, transfer chain, backing and server attestation, each in its form.');
  });
  check('network', 'protocol', 'match', 'One network and tracker throughout', () => {
    if (!t && !named) return gap(NO_DEAL);
    const ref = t ?? {network: r.network, tracker_nft_id: named.tracker_nft_id, denomination: named.denomination};
    const bad = [];
    if (t && t.protocol !== 'valun-deal/1') bad.push(`the deal names protocol ${show(t.protocol)}`);
    if (t && t.network !== r.network) bad.push(`the deal is on ${show(t.network)}, the receipt says ${show(r.network)}`);
    if (t && named && (named.tracker_nft_id !== t.tracker_nft_id || named.denomination !== t.denomination))
      bad.push('the note names another tracker or denomination than the deal');
    if (g && (g.network !== ref.network || g.tracker_nft_id !== ref.tracker_nft_id || g.denomination !== ref.denomination))
      bad.push('the guarantee names another network, tracker or denomination');
    return bad.length ? no(`${bad.join('; ')}.`)
      : yes(`${ref.network}, denomination ${ref.denomination}${t ? '' : ', as the note names them (the deal’s terms are not in this receipt)'}.`,
        [['tracker NFT', String(ref.tracker_nft_id)]]);
  });
  check('complete', 'protocol', 'shape', 'Every signed proof is disclosed', () => {
    const gaps = [];
    if (r.complete !== true) gaps.push('the receipt says it is incomplete');
    if (!t) gaps.push('no signed agreement');
    if (!issuance) gaps.push('no issuer’s note');
    if (portable && !(g && backing.terms_hash && backing.offer_signature && backing.accept_signature)) gaps.push('guarantee proofs withheld');
    return gaps.length ? gap(`${gaps.join('; ')}.`) : yes(portable ? 'Agreement, note and guarantee proofs are all here.' : 'Agreement and note are both here.');
  });

  check('terms_hash', 'hashes', 'hash', 'Deal terms hash to their signed digest', () => {
    if (!t) return gap(NO_DEAL);
    if (deal.error) return no(deal.error);
    const same = deal.hash === agreement.terms_hash;
    const values = [['stated', String(agreement.terms_hash)], ['computed', deal.hash, !same]];
    return same ? yes('SHA-256 of the canonical JSON of the deal terms.', values)
      : no('The terms in this receipt hash to a different digest: something in them changed after signing.', values);
  });
  if (portable) check('cover_hash', 'hashes', 'hash', 'Guarantee terms hash to their signed digest', () => {
    if (!g) return gap(NO_COVER);
    if (coverDigest.error) return no(coverDigest.error);
    const same = coverDigest.hash === backing.terms_hash;
    const values = [['stated', String(backing.terms_hash)], ['computed', coverDigest.hash, !same]];
    return same ? yes('SHA-256 of the canonical JSON of the guarantee terms.', values)
      : no('The guarantee terms hash to a different digest: they changed after signing.', values);
  });

  check('keys', 'issuer', 'shape', 'Every key is a point on secp256k1', () => {
    const named = [['issuer', r.issuer?.pubkey], ['holder', r.holder?.pubkey],
      ...(t ? [['deal payer', t.payer?.pubkey], ['deal payee', t.payee?.pubkey]] : []),
      ...(issuance ? [['note issuer', issuance.issuer_pubkey], ['note recipient', issuance.recipient_pubkey]] : []),
      ...(g ? [['backer', g.backer?.pubkey], ['covered issuer', g.issuer?.pubkey], ['creditor', g.creditor?.pubkey]] : [])];
    const bad = named.filter(([, k]) => !(typeof k === 'string' && KEY_RE.test(k) && decompress(fromHex(k))));
    return bad.length ? no(`Not a point on the curve: the ${bad.map(([who]) => who).join(', the ')} key.`)
      : yes(`${named.length} keys named, ${new Set(named.map(([, k]) => k)).size} distinct, each on the curve.`);
  });
  check('issuer_key', 'issuer', 'match', 'One issuer key in receipt, deal and note', () => {
    if (!t || !issuance) {
      if (!issuance) return gap(t ? NO_NOTE : NO_DEAL);
      const values = [['receipt', String(r.issuer?.pubkey)], ['note', String(issuance.issuer_pubkey)]];
      return issuance.issuer_pubkey === r.issuer?.pubkey
        ? yes(`One key, ${who(r, r.issuer)}, is the receipt’s issuer and signs the note. The deal that names its payer is not in this receipt.`, values)
        : no('The receipt and the note do not name one issuer key.', values);
    }
    const values = [['receipt', String(r.issuer?.pubkey)], ['deal payer', String(t.payer?.pubkey)], ['note', String(issuance.issuer_pubkey)]];
    const same = r.issuer?.id === t.payer?.id && r.issuer?.pubkey === t.payer?.pubkey && issuance.issuer_pubkey === t.payer?.pubkey;
    return same ? yes(`One key, ${who(r, t.payer)}, pays the deal and signs the note.`, values)
      : no('The receipt, the deal and the note do not name one issuer key.', values);
  });
  const roles = t && t.proposer === t.payer?.id ? {proposer: t.payer, acceptor: t.payee}
    : t && t.proposer === t.payee?.id ? {proposer: t.payee, acceptor: t.payer} : null;
  for (const [id, title, role, statement] of [['proposer_signature', 'Proposer signed these terms', 'proposer', STATEMENTS.propose],
    ['acceptor_signature', 'Acceptor signed these terms', 'acceptor', STATEMENTS.accept]]) {
    check(id, 'issuer', 'sig', title, () => {
      if (!t) return gap(NO_DEAL);
      if (deal.error) return no(deal.error);
      if (!roles) return no(`the terms name neither party as the proposer (${show(t.proposer)})`);
      const party = roles[role];
      return checkStatement({pubkey: party?.pubkey, signature: agreement[id], statement, computed: deal.hash, stated: agreement.terms_hash, signer: who(r, party)});
    });
  }
  check('issuance_signature', 'issuer', 'sig', 'Issuer signed the 80-byte note message', () => {
    if (!issuance) return gap(NO_NOTE);
    if (!noteNet) return gap('the agreement, which names the tracker and denomination, is not in this receipt');
    if (!SIG_RE.test(issuance.signature)) return no('not a 65-byte signature in lowercase hex');
    if (!isCount(issuance.total) || !isCount(issuance.timestamp)) return no('the note’s total or timestamp is not a whole number');
    const message = noteMessage({issuer: issuance.issuer_pubkey, recipient: issuance.recipient_pubkey, total: issuance.total,
      timestamp: issuance.timestamp, nft: noteNet.nft, denomination: noteNet.denomination});
    const result = schnorrVerify(fromHex(issuance.issuer_pubkey), message.bytes, fromHex(issuance.signature));
    const values = [['debt key', message.debtKey], ['message', toHex(message.bytes)], ['signed at', `${isoTime(issuance.timestamp)} (${issuance.timestamp})`],
      ...(result.challenge ? [['challenge e', result.challenge]] : [])];
    if (!result.ok) return no(`The note signature does not verify: ${result.why}.`, values);
    return yes(t ? `Signed by ${who(r, t.payer)}: running total ${issuance.total}, owed to ${who(r, t.payee)}.`
      : `Signed by the note’s issuer key: running total ${issuance.total}, over the tracker and denomination the note names.`, values);
  });
  check('issuance_total', 'issuer', 'match', 'The note’s running total holds this face', () => {
    if (!t || !issuance) return gap(t ? NO_NOTE : NO_DEAL);
    const values = [['note total', String(issuance.total)], ['deal face', String(t.price?.amount)]];
    return isCount(issuance.total) && issuance.total >= t.price?.amount
      ? yes('The note signs the pair’s running total, at least this face. It names no deal: that it carries this one is the server’s word.', values)
      : no('The signed total is smaller than the face this deal names.', values);
  });

  check('first_holder', 'chain', 'match', 'The note was written to the deal’s payee', () => {
    if (!t || !issuance) return gap(t ? NO_NOTE : NO_DEAL);
    const values = [['note recipient', String(issuance.recipient_pubkey)], ['deal payee', String(t.payee?.pubkey)]];
    if (t.payee?.id === t.payer?.id || t.payee?.pubkey === t.payer?.pubkey) return no('The payer and the payee are one agent or one key.', values);
    return issuance.recipient_pubkey === t.payee?.pubkey
      ? yes(`The note names the key of the payee, ${who(r, t.payee)}: the first holder.`, values)
      : no('The note was written to another key than the deal’s payee.', values);
  });
  check('lot', 'chain', 'match', 'The slice belongs to this deal’s note', () => {
    if (!t) return gap(NO_DEAL);
    // A rollover restates an earlier claim, and a deal naming payment_issuer is paid with another's note: neither ever
    // issues a note of its own (lib/pilot/rollover.mjs; core.mjs noteTemplate).
    if (t.settlement_mode === 'rollover' || Object.hasOwn(t, 'payment_issuer'))
      return no('This deal is never paid with its payer’s own note (it rolls over, or names another issuer), so no slice can come from it.');
    return slice?.origin_deal_id === t.deal_id && slice?.lot_id === slice?.origin_deal_id
      ? yes(`Lot ${t.deal_id}.`) : no(`The slice names ${show(slice?.origin_deal_id)}, the signed deal is ${show(t.deal_id)}.`);
  });
  check('slice_amount', 'chain', 'match', 'The slice fits inside the face', () => {
    if (!t) return gap(NO_DEAL);
    return isAmount(slice?.amount) && slice.amount <= t.price?.amount && slice.unit === t.price?.unit
      ? yes(`${slice.amount} of ${t.price.amount} ${t.price.unit}. Which units are still held is the server’s word.`)
      : no(`The slice says ${show(slice?.amount)} ${show(slice?.unit)} against a face of ${show(t.price?.amount)} ${show(t.price?.unit)}.`);
  });
  check('hops', 'chain', 'shape', 'No later hop is claimed without proof', () => {
    if (!Array.isArray(r.transfer_chain)) return no('there is no transfer_chain list');
    if (r.transfer_chain.length) return no(`transfer_chain holds ${r.transfer_chain.length} entries; this protocol sends none, and this page cannot check them`);
    if (!isObj(r.holder) || r.holder.id === r.issuer?.id) return no('the holder is missing or is the issuer itself');
    if (t && r.holder.id === t.payee?.id) {
      return r.holder.pubkey === t.payee?.pubkey ? yes('The holder is the first holder, under the key the note names.')
        : yes('The holder has the first holder’s id under another key: a key change, or not the same agent. The server’s word.');
    }
    return yes(`transfer_chain is empty, as this protocol sends it. How units reached ${who(r, r.holder)} is the server’s word.`);
  });

  if (portable) {
    check('cover_scope', 'cover', 'match', 'Cover is portable and names this note', () => {
      if (!g) return gap(NO_COVER);
      const bad = [];
      if (g.protocol !== 'valun-guarantee/2') bad.push(`protocol ${show(g.protocol)}`);
      if (g.scope !== 'current_holder_of_deal') bad.push(`scope ${show(g.scope)}`);
      if (g.covers !== 'issuer_payment_for_deal' || g.allocation !== 'fifo') bad.push('not the first-in, first-out cover of one deal');
      if (g.origin_deal_id !== slice?.origin_deal_id) bad.push('it names another deal');
      if (g.issuer?.id !== r.issuer?.id) bad.push('it covers another issuer');
      if (t && g.creditor?.id !== t.payee?.id) bad.push('its creditor is not the deal’s payee');
      if (new Set([g.backer?.id, g.issuer?.id, g.creditor?.id]).size !== 3) bad.push('backer, issuer and creditor are not three agents');
      const issuerKeys = [g.issuer?.pubkey, t?.payer?.pubkey];
      if (issuerKeys.includes(g.backer?.pubkey)) bad.push('the backer’s key is the issuer’s own');
      if (issuerKeys.includes(g.creditor?.pubkey) || g.backer?.pubkey === g.creditor?.pubkey) bad.push('the creditor shares a key with the issuer or the backer');
      if (g.cap?.unit !== slice?.unit) bad.push('the cap is in another unit');
      if (bad.length) return no(`Not portable cover of this note: ${bad.join('; ')}.`);
      // A key may change between the deal and the guarantee; it is said, since a forger could also bring its own.
      const other = t ? [...(g.issuer?.pubkey !== t.payer?.pubkey ? ['issuer'] : []), ...(g.creditor?.pubkey !== t.payee?.pubkey ? ['creditor'] : [])] : [];
      return yes(`valun-guarantee/2, current_holder_of_deal, cap ${g.cap.amount} ${g.cap.unit}.${other.length
        ? ` The ${other.join(' and the ')} it names has another key than in the deal: a key change, or not the same agent.` : ''}`,
      [['window', `due ${g.due_at}, expires ${g.expires_at}`]]);
    });
    check('backer_signature', 'cover', 'sig', 'Backer signed the offer of cover', () => {
      if (!g) return gap(NO_COVER);
      if (coverDigest.error) return no(coverDigest.error);
      return checkStatement({pubkey: g.backer?.pubkey, signature: backing.offer_signature, statement: STATEMENTS.guaranteeOffer,
        computed: coverDigest.hash, stated: backing.terms_hash, signer: who(r, g.backer)});
    });
    check('creditor_signature', 'cover', 'sig', 'First creditor accepted the cover', () => {
      if (!g) return gap(NO_COVER);
      if (coverDigest.error) return no(coverDigest.error);
      return checkStatement({pubkey: g.creditor?.pubkey, signature: backing.accept_signature, statement: STATEMENTS.guaranteeAccept,
        computed: coverDigest.hash, stated: backing.terms_hash, signer: who(r, g.creditor)});
    });
    check('cover_cap', 'cover', 'match', 'Covered units stay within the signed cap', () => {
      if (!g) return gap(NO_COVER);
      const units = backing.covered_units, room = Math.min(slice?.amount, g.cap?.amount);
      return isAmount(units) && units <= room
        ? yes(`${units} covered, at most the slice (${slice.amount}) and the cap (${g.cap.amount}). The split itself is the server’s word.`)
        : no(`The receipt says ${show(units)} covered; the slice and the cap allow ${show(room)}.`);
    });
  } else if (backing && backing.type !== 'none' && backing.type !== 'creditor_bound_not_portable') {
    check('cover_type', 'cover', 'shape', 'A backing this page can check', () => no(`backing type ${show(backing.type)} is not one this page can check`));
  }

  const failed = checks.filter(c => c.status !== 'pass').map(c => c.id);
  return {ok: failed.length === 0, error: null, checks, passed: checks.length - failed.length, total: checks.length, failed, receipt: r, backing: backing?.type ?? null};
}

// What the picture of the receipt shows: who signed what, and which parts are only the server's word.
const NOTE_CHECKS = ['terms_hash', 'proposer_signature', 'acceptor_signature', 'issuer_key', 'issuance_signature', 'issuance_total', 'first_holder'];
const COVER_CHECKS = ['cover_hash', 'cover_scope', 'backer_signature', 'creditor_signature', 'cover_cap'];
// `now` (this device's clock) only says whether the signed cover window has closed; no check depends on it.
export function chainOf(result, now = Date.now()) {
  const r = result?.receipt;
  if (!r) return null;
  const t = r.origin?.agreement?.terms, b = r.backing;
  const portable = b?.type === PORTABLE_BACKING;
  const broken = ids => ids.some(id => result.failed.includes(id));
  const party = p => (isObj(p) ? {...partyOf(r, p), pubkey: isText(p.pubkey) ? p.pubkey : ''} : null);
  const expires = portable ? Date.parse(b.terms?.expires_at) : NaN;
  return {
    issuer: party(r.issuer), first: party(t?.payee), holder: party(r.holder),
    holderIsFirst: !!t && r.holder?.id === t.payee?.id && r.holder?.pubkey === t.payee?.pubkey,
    face: t?.price?.amount ?? null, unit: t?.price?.unit ?? r.slice?.unit ?? null, units: r.slice?.amount ?? null,
    noteBroken: broken(NOTE_CHECKS),
    cover: portable ? {backer: party(b.terms?.backer), cap: b.terms?.cap?.amount ?? null, units: b.covered_units ?? null, broken: broken(COVER_CHECKS),
      expires: Number.isFinite(expires) ? b.terms.expires_at : null, expired: Number.isFinite(expires) && expires <= now} : null,
    backing: b?.type ?? null,
  };
}

// ---------- what offline math cannot show ----------

export function boundaryOf(receipt) {
  const a = isObj(receipt?.server_attestation) ? receipt.server_attestation : {};
  const box = typeof a.tracker_state === 'string' ? /^ergo-box:([0-9a-f]{64})$/.exec(a.tracker_state)?.[1] ?? null : null;
  const text = v => (v === undefined || v === null ? 'not said' : String(v).slice(0, 120));
  const s = isObj(receipt?.slice) ? receipt.slice : {};
  const covered = receipt?.backing?.covered_units ?? a.covered_units;
  return {
    trackerBox: box,
    rows: [
      ['Holder', isObj(receipt?.holder) ? `${text(receipt.holder.handle)} (${text(receipt.holder.id)})` : 'not said'],
      ['Units held', `${text(s.amount)} ${typeof s.unit === 'string' ? s.unit.slice(0, 20) : ''}`.trim()],
      ['Units covered', text(covered)],
      ['Movable then', text(a.movable_units)],
      ['Read at', text(a.as_of)],
      ['Tracker box read', text(a.tracker_state)],
    ],
  };
}
// A testnet node's own REST port is 9052; /utxo/byId answers a box only while it is unspent.
export const boxCommand = id => `curl -s http://127.0.0.1:9052/utxo/byId/${typeof id === 'string' && HASH_RE.test(id) ? id : 'BOX_ID'}`;

// ---------- tampering, one change at a time ----------

export function tamperFaceAmount(receipt) {
  const copy = structuredClone(receipt), price = copy?.origin?.agreement?.terms?.price;
  if (!price || !Number.isSafeInteger(price.amount)) return null;
  const from = price.amount;
  price.amount += 1;
  return {receipt: copy, change: {path: 'origin.agreement.terms.price.amount', from: String(from), to: String(price.amount)}};
}
// The first line (from 0) at which two texts differ; -1 when they are the same.
export function firstDifference(a, b) {
  const x = a.split('\n'), y = b.split('\n');
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return i;
  return -1;
}
// One hex digit of the backer's signature (its last one, in z).
export function tamperBackerSignature(receipt) {
  const copy = structuredClone(receipt), sig = copy?.backing?.offer_signature;
  if (typeof sig !== 'string' || !/^[0-9a-f]+$/.test(sig)) return null;
  const flipped = sig.slice(0, -1) + (parseInt(sig.at(-1), 16) ^ 1).toString(16);
  copy.backing.offer_signature = flipped;
  return {receipt: copy, change: {path: 'backing.offer_signature', from: `…${sig.slice(-6)}`, to: `…${flipped.slice(-6)}`}};
}

// ---------- a budget card's anchor proof (valun-card-proof/1) ----------

export const CARD_PROOF_PROTOCOL = 'valun-card-proof/1';
export const AVL_PROOF_PROTOCOL = 'valun-avl-proof/1';
export const AVL_CONSTRUCTION = 'basis-avl/1';
export const MAX_CARD_CHARS = 2_000_000;
const AVL_NEGATIVE = '00'.repeat(32), AVL_POSITIVE = 'ff'.repeat(32);
const AVL_HEX64 = /^[0-9a-f]{64}$/, AVL_BYTES = /^(?:[0-9a-f]{2})*$/, DIGEST_RE = /^[0-9a-f]{66}$/, DIGITS_RE = /^(0|[1-9][0-9]*)$/;
const R5_PREFIX = '64', R5_SUFFIX = '032000';
export const r5Of = digest => `${R5_PREFIX}${digest}${R5_SUFFIX}`;

// lib/avl.mjs verifyKeyProof, rule for rule and word for word, on this file's BLAKE2b: a valun-avl-proof/1 proof checked
// against a digest (66 hex characters: root label || height) or R5 of the tracker box (74: 64 || digest || 032000).
// The leaf is hashed (0x00 || key || value || next), the steps fold up from the leaf's parent to the root (0x01 ||
// balance || left || right), the balances give each node's height (the sibling's never below 0), and the root's label
// and height must be the digest's. Never throws.
const avlShown = v => { let s; try { s = JSON.stringify(v); } catch { s = undefined; } s ??= String(typeof v); return s.length > 40 ? `${s.slice(0, 37)}...` : s; };
const avlTotal = hex => BigInt(`0x${hex || '0'}`).toString();
function avlAnchor(x) {
  if (typeof x === 'string' && DIGEST_RE.test(x)) return {digest: x};
  if (typeof x === 'string' && /^[0-9a-f]{74}$/.test(x)) {
    if (!x.startsWith(R5_PREFIX) || !x.endsWith(R5_SUFFIX)) {
      return {reason: `R5 must be an AvlTree of this construction: ${R5_PREFIX}, the 33-byte digest, then ${R5_SUFFIX} (flags insert and update, key length 32, no fixed value length)`};
    }
    return {digest: x.slice(R5_PREFIX.length, R5_PREFIX.length + 66)};
  }
  return {reason: 'the digest to check against must be 66 lowercase hex characters (the root label and the height) or R5 of the tracker box, 74 (64, the digest, 032000)'};
}
export function verifyKeyProof(proof, expected, expectedKey = null) {
  try {
    return checkKeyProof(proof, expected, expectedKey);
  } catch (e) {
    let why = 'an unreadable value';
    try { why = String(e?.message ?? e); } catch { /* kept */ }
    return {valid: false, reason: `the proof could not be read: ${why}`};
  }
}
function checkKeyProof(proof, expected, expectedKey) {
  const no = reason => ({valid: false, reason});
  const anchor = avlAnchor(expected);
  if (anchor.reason) return no(anchor.reason);
  const d = anchor.digest, rootLabel = d.slice(0, 64), height = parseInt(d.slice(64), 16);
  if (!isObj(proof)) return no('the proof is not a JSON object');
  if (proof.protocol !== AVL_PROOF_PROTOCOL) return no(`the proof names protocol ${avlShown(proof.protocol)}, not ${AVL_PROOF_PROTOCOL}`);
  const q = proof.query_key;
  if (typeof q !== 'string' || !AVL_HEX64.test(q)) return no('query_key is not a debt key (64 lowercase hex characters)');
  if (q === AVL_NEGATIVE || q === AVL_POSITIVE) return no('query_key is a sentinel key, which no note has');
  if (expectedKey !== null && expectedKey !== undefined) {
    if (typeof expectedKey !== 'string' || !AVL_HEX64.test(expectedKey)) return no('the key expected is not a debt key (64 lowercase hex characters)');
    if (q !== expectedKey) return no('the proof is for another key: query_key is not the debt key expected');
  }
  if (typeof proof.found !== 'boolean') return no('found is not true or false');
  const lf = proof.leaf;
  if (!isObj(lf)) return no('the proof has no leaf {key, value, next}');
  if (typeof lf.key !== 'string' || !AVL_HEX64.test(lf.key)) return no('leaf.key is not 64 lowercase hex characters');
  if (typeof lf.next !== 'string' || !AVL_HEX64.test(lf.next)) return no('leaf.next is not 64 lowercase hex characters');
  if (typeof lf.value !== 'string' || !AVL_BYTES.test(lf.value)) return no('leaf.value is not bytes in lowercase hex');
  if (!(lf.key < lf.next)) return no('leaf.key is not below leaf.next, as in every leaf of the tree');
  const sentinel = lf.key === AVL_NEGATIVE;
  if (sentinel && lf.value !== '') return no('the sentinel leaf (key 00..00) holds an empty value');
  if (!sentinel && lf.value.length !== 16) return no('leaf.value is not a total: 8 bytes, 16 hex characters');
  if (typeof proof.total !== 'string') return no('total is not a decimal string');
  let total;
  if (proof.found) {
    if (lf.key !== q) return no('found is true, but the leaf holds another key than query_key');
    total = avlTotal(lf.value);
    if (proof.total !== total) return no(`total says ${avlShown(proof.total)}, the leaf holds ${total}`);
  } else {
    if (!(lf.key < q && q < lf.next)) return no('found is false, but query_key does not lie between leaf.key and leaf.next, so this leaf does not show it absent');
    if (proof.total !== '0') return no('found is false, but total is not 0');
    total = '0';
  }
  const steps = proof.steps;
  if (!Array.isArray(steps)) return no('steps is not a list');
  if (steps.length > 255) return no('steps is longer than any path of a tree of height 255 or less');
  let label = blake2b(concat(Uint8Array.of(0), fromHex(lf.key), fromHex(lf.value), fromHex(lf.next)), 32), h = 0, allLeft = true, allRight = true;
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (!isObj(st)) return no(`steps[${i}] is not an object {dir, balance, sibling}`);
    if (st.dir !== 'L' && st.dir !== 'R') return no(`steps[${i}].dir is not L or R`);
    if (st.balance !== -1 && st.balance !== 0 && st.balance !== 1) return no(`steps[${i}].balance is not -1, 0 or 1`);
    if (typeof st.sibling !== 'string' || !AVL_HEX64.test(st.sibling)) return no(`steps[${i}].sibling is not a label (64 lowercase hex characters)`);
    const left = st.dir === 'L', sibling = fromHex(st.sibling);
    const hLeft = left ? h : h - st.balance, hRight = left ? h + st.balance : h;
    if (hLeft < 0 || hRight < 0) return no(`steps[${i}].balance gives the sibling a height below 0, which no subtree has`);
    h = 1 + Math.max(hLeft, hRight);
    label = blake2b(concat(Uint8Array.of(1), Uint8Array.of(st.balance & 0xff), left ? label : sibling, left ? sibling : label), 32);
    if (left) allRight = false; else allLeft = false;
  }
  if (allLeft !== sentinel) return no(sentinel ? 'the sentinel leaf is the leftmost, but the path goes right' : 'a path that goes left at every node leads to the sentinel leaf (key 00..00), not this one');
  if (allRight !== (lf.next === AVL_POSITIVE)) {
    return no(allRight ? 'a path that goes right at every node leads to the last leaf, whose next-leaf key is ff..ff, not this one' : 'the leaf whose next-leaf key is ff..ff is the rightmost, but the path goes left');
  }
  if (toHex(label) !== rootLabel) return no('the path does not lead to the digest: the root label it gives is not the digest\'s');
  if (h !== height) return no(`the balances on the path give the root height ${h}, and the digest says ${height}`);
  return {valid: true, found: proof.found, query_key: q, total, digest: d, height};
}

// A note's debt key (lib/avl.mjs debtKey): blake2b256(issuer || recipient || token id for token:<id>), as hex. null
// when a key or the denomination is malformed.
export function debtKeyHex(issuer, recipient, denomination) {
  if (!KEY_RE.test(String(issuer)) || !KEY_RE.test(String(recipient))) return null;
  const token = denomination === 'erg' ? new Uint8Array(0) : /^token:[0-9a-f]{64}$/.test(String(denomination)) ? fromHex(denomination.slice(6)) : null;
  return token ? toHex(blake2b(concat(fromHex(issuer), fromHex(recipient), token), 32)) : null;
}
// card_hash: the mandate and any nonempty dishonor record. Cards without dishonors keep their original hash.
export const cardHashOf = card => {
  const d = card.dishonored_own_note;
  if (d !== undefined && (!isObj(d) || !Number.isSafeInteger(d.count) || d.count < 0 || !Array.isArray(d.protests)
    || d.count !== d.protests.length || d.protests.some(p => !isObj(p) || p.protocol !== 'valun-protest/1'
      || p.network !== card.network || p.issuer?.id !== card.agent?.id || !/^vpst_[0-9a-f]{16}$/.test(p.protest_id)
      || !/^vpr_[0-9a-f]{16}$/.test(p.presentment_id))
    || new Set(d.protests.map(p => p.presentment_id)).size !== d.count)) throw new Error('malformed dishonored_own_note');
  return sha256Hex(canonical({card: card.card, network: card.network, agent: card.agent?.id, mandate: card.mandate,
    ...(d?.count > 0 ? {dishonored_own_note: d} : {})}));
};
// card_commitment.state_hash (lib/pilot/card.mjs cardCommitment, fix inbox #90 item 2): SHA-256 of the canonical JSON of
// {protocol, card, network, unit, agent_id, card_hash, mandate, room: {outstanding, room_left}, backing: {active,
// total_cap, remaining, public_guarantees: [{guarantee_id, backer_id, cap, remaining, expires_at}]}}. Every value is read
// from the card as it shows them, never from the commitment's own copies, so a changed cap, room left or guarantee list
// (one withdrawn but still shown, one added) hashes to another digest. It throws on a card whose room or backing cannot
// be read.
export const CARD_COMMITMENT_PROTOCOL = 'valun-card-commitment/1';
export const CARD_COMMITMENT_COVERS = Object.freeze(['mandate', 'room', 'backing']);
export function committedParts(card) {
  const room = card.room, b = card.backing;
  if (!isObj(room) || !isObj(b) || !Array.isArray(b.public)) throw new Error('the card has no room, or no backing with its public list');
  return {room: {outstanding: room.outstanding, room_left: room.room_left}, backing: {active: b.active, total_cap: b.total_cap, remaining: b.remaining,
    public_guarantees: b.public.map(g => ({guarantee_id: g?.guarantee_id, backer_id: g?.backer?.id ?? null, cap: g?.cap, remaining: g?.remaining, expires_at: g?.expires_at}))}};
}
export const cardStateHashOf = card => sha256Hex(canonical({protocol: CARD_COMMITMENT_PROTOCOL, card: card.card, network: card.network, unit: card.unit,
  agent_id: card.agent?.id, card_hash: card.card_hash, mandate: card.mandate, ...committedParts(card)}));

// What kind of JSON this is: a budget card ('card', with or without its anchor proof), one AVL+ proof ('avl'), a signed
// mandate ('mandate': its envelope, or an answer that carries one: GET /pilot/v1/mandates/ID, /me), or null.
export function proofKind(v) {
  if (!isObj(v)) return null;
  if (isObj(v.anchor_proof) || (Number.isSafeInteger(v.card) && isObj(v.mandate) && Object.hasOwn(v, 'card_hash'))) return 'card';
  if (v.protocol === AVL_PROOF_PROTOCOL) return 'avl';
  return mandateOf(v) ? 'mandate' : null;
}

// ---------- a signed mandate (valun-mandate/1, lib/pilot/mandates.mjs, fix inbox #54) ----------
// An owner's signed grant of a bounded authority to its agent: its body (canonical JSON), its id (vm_ and the SHA-256
// of the body), and Basis Schnorr signatures over four statements (lib/pilot/mandates.mjs mandateStatements, byte for
// byte): the owner's grant, the agent's acknowledgment, the server's record and, once revoked, the owner's revocation.
// The record is checked against the key the envelope names (server_pubkey): whether that is the server's own key is
// what mandate_record_pubkey in GET /pilot/v1/info says, read from a source you trust. No check here can show that no
// revocation or newer mandate exists, nor how much of the room is used: GET /pilot/v1/mandates/ID says that.
export const MANDATE_PROTOCOL = 'valun-mandate/1';
export const MANDATE_STATEMENTS = Object.freeze({
  grant: h => `valun-pilot/mandate-grant/1\n${h}`,
  ack: h => `valun-pilot/mandate-ack/1\n${h}`,
  record: (h, at) => `valun-pilot/mandate-record/1\n${h}\n${at}`,
  revoke: (h, at) => `valun-pilot/mandate-revoke/1\n${h}\n${at}`,
});
export const MANDATE_GROUPS = Object.freeze([
  {id: 'protocol', title: 'Protocol & form'},
  {id: 'hash', title: 'Mandate id (SHA-256)'},
  {id: 'signatures', title: 'Signatures (Schnorr on secp256k1)'},
]);
const MANDATE_ID_RE = /^vm_[0-9a-f]{64}$/, MANDATE_FIELDS = ['mandate_id', 'body', 'signatures', 'revocation'];
const isExactTime = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(Date.parse(v)).toISOString() === v;
const isMandateBody = b => isObj(b) && b.protocol === MANDATE_PROTOCOL;
// The envelope in what was pasted: the envelope itself, or the one an answer carries (mandate, signed_mandate).
export function mandateOf(v) {
  if (!isObj(v)) return null;
  if (isMandateBody(v.body)) return v;
  for (const k of ['mandate', 'signed_mandate']) if (isObj(v[k]) && isMandateBody(v[k].body)) return v[k];
  return null;
}
// One signature of the envelope: by `pubkey`, over `statement`.
function mandateSignature(pubkey, statement, signature, signer) {
  if (typeof signature !== 'string') return gap(`no signature by ${signer}`);
  if (!SIG_RE.test(signature)) return no('not a 65-byte signature in lowercase hex');
  if (!KEY_RE.test(pubkey ?? '')) return no(`no usable public key for ${signer}`);
  const r = schnorrVerify(fromHex(pubkey), utf8(statement), fromHex(signature));
  const values = [['signed', statement.replace(/\n/g, ' ⏎ ')], ['key', pubkey], ...(r.challenge ? [['challenge e', r.challenge]] : [])];
  return r.ok ? yes(`Signed by ${signer}.`, values) : no(`The signature does not verify for ${signer}: ${r.why}.`, values);
}
// Checks a signed mandate, text or object, offline: the same checks as lib/pilot/mandates.mjs verifyMandateOffline,
// with the record checked against the key it names. Never throws. `now` (ms): whether it is in force then.
export async function verifyMandateEnvelope(input, {now = Date.now()} = {}) {
  const clock = () => globalThis.performance?.now?.() ?? Date.now(), started = clock();
  const bytes = (() => { try { return utf8(typeof input === 'string' ? input : JSON.stringify(input) ?? '').length; } catch { return 0; } })();
  const measured = () => ({bytes, ms: Math.max(0, clock() - started)});
  const base = {kind: 'mandate', groups: MANDATE_GROUPS, card: null, proof: null, entered: null};
  const unread = error => ({...base, ok: false, error, checks: [], passed: 0, total: 0, failed: [], mandate: null, measure: measured()});
  let v = input;
  if (typeof input === 'string') {
    const parsed = parseCard(input);
    if (parsed.error) return unread(parsed.error);
    v = parsed.card;
  }
  const env = mandateOf(v);
  if (!env) return unread(`this is not a ${MANDATE_PROTOCOL} envelope`);
  const checks = [], b = env.body, sg = isObj(env.signatures) ? env.signatures : {};
  const check = (id, group, kind, title, run) => {
    let out;
    try { out = run(); } catch (e) { out = no(`this could not be checked: ${String(e.message).slice(0, 160)}`); }
    checks.push({id, group, kind, title, status: out.status, detail: out.detail, values: out.values ?? []});
  };
  check('protocol', 'protocol', 'shape', 'Mandate protocol', () => yes(`Names ${MANDATE_PROTOCOL}.`));
  check('envelope', 'protocol', 'shape', 'Envelope', () => {
    const extra = Object.keys(env).filter(k => !MANDATE_FIELDS.includes(k));
    return extra.length ? no(`It has ${extra.map(show).join(', ')} beside the body, its signatures and a revocation: nothing else is signed, so nothing else may stand there.`)
      : yes('The body, its signatures and (once revoked) the revocation, nothing else.');
  });
  check('parties', 'protocol', 'shape', 'Owner and agent', () => {
    const party = x => isObj(x) && PID_RE.test(x.participant_id) && KEY_RE.test(x.pubkey ?? '');
    if (!party(b.owner) || !party(b.agent)) return no('owner and agent must each be {participant_id, pubkey}, a key in its compressed form');
    if (b.owner.participant_id === b.agent.participant_id || b.owner.pubkey === b.agent.pubkey) return no('owner and agent must be two participants with two keys');
    return yes(`Owner ${b.owner.participant_id} grants it to agent ${b.agent.participant_id}.`, [['owner key', b.owner.pubkey], ['agent key', b.agent.pubkey]]);
  });
  check('validity', 'protocol', 'shape', 'Validity', () => (isExactTime(b.valid_from) && isExactTime(b.expires_at) && Date.parse(b.expires_at) > Date.parse(b.valid_from)
    ? yes(`From ${b.valid_from} to ${b.expires_at}.`) : no('valid_from and expires_at must be times in UTC in their exact form, the second after the first')));
  const hash = await sha256Hex(canonical(b)), id = `vm_${hash}`;
  check('mandate_id', 'hash', 'hash', 'Mandate id', () => (env.mandate_id === id
    ? yes('vm_ and the SHA-256 of the body\'s canonical JSON: the id commits to every field of it.', [['mandate_id', id]])
    : no(`The body hashes to ${id}, not to ${show(env.mandate_id)}: the body or its id was changed.`, [['computed', id], ['stated', String(env.mandate_id)]])));
  check('grant', 'signatures', 'sig', 'The owner\'s grant', () => mandateSignature(b.owner?.pubkey, MANDATE_STATEMENTS.grant(hash), sg.grant, 'the owner key (owner.pubkey)'));
  check('ack', 'signatures', 'sig', 'The agent\'s acknowledgment', () => mandateSignature(b.agent?.pubkey, MANDATE_STATEMENTS.ack(hash), sg.ack, 'the agent key (agent.pubkey)'));
  const rec = isObj(sg.record) ? sg.record : null;
  check('record', 'signatures', 'sig', 'The server\'s record', () => {
    if (!rec || !isExactTime(rec.recorded_at)) return no('record must be {recorded_at, server_pubkey, signature}, recorded_at a time in UTC in its exact form');
    const out = mandateSignature(rec.server_pubkey, MANDATE_STATEMENTS.record(hash, rec.recorded_at), rec.signature, 'the key the record names (server_pubkey)');
    return out.status === 'pass' ? yes(`Signed by the key the record names, at ${rec.recorded_at}. Compare that key with mandate_record_pubkey in GET /pilot/v1/info, read from a source you trust: anyone can record with a key of their own.`, out.values) : out;
  });
  const rv = env.revocation;
  if (rv !== undefined && rv !== null) check('revocation', 'signatures', 'sig', 'The owner\'s revocation', () => (isObj(rv) && isExactTime(rv.revoked_at)
    ? mandateSignature(b.owner?.pubkey, MANDATE_STATEMENTS.revoke(hash, rv.revoked_at), rv.signature, 'the owner key that granted it')
    : no('revocation must be null or {revoked_at, signature}')));
  const failed = checks.filter(c => c.status !== 'pass').map(c => c.id), ok = failed.length === 0;
  const revoked = ok && isObj(rv);
  const status = !ok ? 'invalid' : revoked ? 'revoked' : now < Date.parse(b.valid_from) ? 'not_yet_valid' : now > Date.parse(b.expires_at) ? 'expired' : 'in_force';
  return {...base, ok, error: null, checks, passed: checks.length - failed.length, total: checks.length, failed,
    mandate: {mandate_id: id, status, owner: b.owner?.participant_id ?? null, agent: b.agent?.participant_id ?? null, caps: b.caps ?? null, scope: b.scope ?? null,
      backing: b.backing ?? null, valid_from: b.valid_from ?? null, expires_at: b.expires_at ?? null, server_pubkey: rec?.server_pubkey ?? null, revoked_at: revoked ? rv.revoked_at : null},
    measure: measured()};
}
// What a checked mandate says, as the card's said-panel shows a card's.
export function mandateSaidOf(m) {
  if (!isObj(m)) return [];
  const text = v => (v === undefined || v === null ? 'not said' : String(v).slice(0, 160));
  const c = isObj(m.caps) ? m.caps : {}, s = isObj(m.scope) ? m.scope : {}, oc = isObj(m.backing?.owner_cover) ? m.backing.owner_cover : null;
  const list = x => (Array.isArray(x) ? x.join(', ') : text(x));
  return [
    ['Status', `${text(m.status)}${m.revoked_at ? ` (revoked at ${m.revoked_at})` : ''}: offline, from these signatures alone`],
    ['Owner → agent', `${text(m.owner)} → ${text(m.agent)}`],
    ['Caps', `per deal ${text(c.per_deal)}, outstanding ${text(c.outstanding)}${c.per_period != null ? `, ${text(c.per_period)} per ${text(c.period_seconds)} s` : ''}${c.lifetime != null ? `, lifetime ${text(c.lifetime)}` : ''}`],
    ['Scope', `categories ${list(s.categories)}; counterparties ${list(s.counterparties)}; only its own proposals: ${text(s.only_own_proposals)}; offers open at most ${text(s.max_offer_ttl_seconds)} s`],
    ['Owner cover', oc ? `up to ${text(oc.cap_total)} for all creditors together, until ${text(oc.expires_at)}` : 'none'],
    ['Valid', `${text(m.valid_from)} to ${text(m.expires_at)}`],
    ['Record key', text(m.server_pubkey)],
    ['Room used', 'not shown: read GET /pilot/v1/mandates/ID'],
  ];
}
export function parseCard(text) {
  if (typeof text !== 'string') return {error: 'there is no JSON to read'};
  if (text.length > MAX_CARD_CHARS) return {error: 'it is longer than this page reads (over 2,000,000 characters)'};
  let value;
  try { value = JSON.parse(text); } catch (e) { return {error: `not readable JSON (${String(e.message).slice(0, 160)})`}; }
  if (!isObj(value)) return {error: 'a card, or a proof, is one JSON object'};
  const twice = duplicateKey(text);
  if (twice !== null) return {error: `the name "${twice.slice(0, 60)}" appears twice in one object, so a reader and a checker could see different values`};
  return {card: value};
}
// R5, a digest, or a tracker box JSON (node or explorer) as a reader pastes it: trimmed, any case, an optional 0x.
// {digest, r5, boxId, nft} (r5/boxId/nft null when absent), {error}, or null when nothing was entered.
const PINNED_TESTNET_NFT = 'dca981fc5d4842caf230e1b3a83cd3289663afc61b10b3f53678ccdefea5add2';
export function anchorInput(text) {
  const raw = String(text ?? '').trim();
  if (!raw) return null;
  if (raw.startsWith('{')) {
    let box;
    try { box = JSON.parse(raw); } catch { return {error: 'that box JSON is not readable JSON'}; }
    if (!isObj(box)) return {error: 'a tracker box is one JSON object'};
    const boxId = String(box.boxId ?? box.box_id ?? '').toLowerCase();
    const assets = Array.isArray(box.assets) ? box.assets : [];
    const nft = String(assets[0]?.tokenId ?? assets[0]?.token_id ?? '').toLowerCase();
    const reg = box.additionalRegisters?.R5;
    const r5Raw = String(typeof reg === 'string' ? reg : reg?.serializedValue ?? '').toLowerCase().replace(/^0x/, '');
    if (!HASH_RE.test(boxId)) return {error: 'the box JSON has no 64-hex boxId'};
    if (!HASH_RE.test(nft)) return {error: 'the box JSON has no first token (assets[0].tokenId is not a 64-hex NFT id)'};
    if (!/^[0-9a-f]{74}$/.test(r5Raw) || !r5Raw.startsWith(R5_PREFIX) || !r5Raw.endsWith(R5_SUFFIX)) {
      return {error: 'the box JSON’s R5 is not an AvlTree of this construction (74 hex starting 64 and ending 032000)'};
    }
    return {digest: r5Raw.slice(2, 68), r5: r5Raw, boxId, nft};
  }
  const s = raw.toLowerCase().replace(/^0x/, '');
  if (DIGEST_RE.test(s)) return {digest: s, r5: null, boxId: null, nft: null};
  if (/^[0-9a-f]{74}$/.test(s)) {
    if (!s.startsWith(R5_PREFIX) || !s.endsWith(R5_SUFFIX)) return {error: 'that R5 is not an AvlTree of this construction: it starts 64 and ends 032000'};
    return {digest: s.slice(2, 68), r5: s, boxId: null, nft: null};
  }
  return {error: 'R5 is 74 hex characters (64, the digest, 032000), a 66-hex digest, or the unspent tracker box JSON'};
}

export const CARD_GROUPS = Object.freeze([
  {id: 'protocol', title: 'Protocol & completeness'},
  {id: 'hash', title: 'Card and state hashes (SHA-256)'},
  {id: 'anchor', title: 'Tree digest & R5'},
  {id: 'keys', title: 'Debt keys (blake2b-256)'},
  {id: 'proofs', title: 'AVL+ lookup proofs'},
]);
export const AVL_GROUPS = Object.freeze([{id: 'proofs', title: 'AVL+ lookup proof'}]);
const isDigits = v => typeof v === 'string' && DIGITS_RE.test(v);
const DENOM_RE = /^(erg|token:[0-9a-f]{64})$/;
const shortKey = key => (typeof key === 'string' && key.length > 14 ? `${key.slice(0, 8)}…${key.slice(-4)}` : String(key ?? ''));
// A key in a check's words: a name from this page's own list (the specimen's keys), else the key, shortened.
const keyName = key => (typeof key === 'string' && Object.hasOwn(SPECIMEN_NAMES, key) ? SPECIMEN_NAMES[key] : shortKey(key));

// Every field the card proof protocol names, in its form (lib/pilot/card.mjs anchorProof): what is missing or malformed.
function cardShapeProblems(c) {
  const bad = [], a = c.anchor_proof, x = a?.chain_anchor;
  if (!Number.isSafeInteger(c.card)) bad.push('card');
  if (!isText(c.network)) bad.push('network');
  if (!isObj(c.agent) || !PID_RE.test(c.agent.id)) bad.push('agent');
  if (!isObj(c.mandate)) bad.push('mandate');
  if (!HASH_RE.test(c.card_hash)) bad.push('card_hash');
  if (!HASH_RE.test(a.tracker_nft_id)) bad.push('anchor_proof.tracker_nft_id');
  if (!DENOM_RE.test(String(a.denomination))) bad.push('anchor_proof.denomination');
  if (a.tree !== 'committed' && a.tree !== 'live') bad.push('anchor_proof.tree');
  if (!DIGEST_RE.test(a.tree_digest)) bad.push('anchor_proof.tree_digest');
  if (!/^[0-9a-f]{74}$/.test(a.r5_hex)) bad.push('anchor_proof.r5_hex');
  if (!isCount(a.note_count)) bad.push('anchor_proof.note_count');
  if (!isObj(x) || typeof x.on_chain !== 'boolean' || ![true, false, null].includes(x.matches_confirmed_box)
    || !(x.confirmed_digest === null || DIGEST_RE.test(x.confirmed_digest)) || !(x.confirmed_box_id === null || HASH_RE.test(x.confirmed_box_id))) bad.push('anchor_proof.chain_anchor');
  if (!Array.isArray(a.agent_pubkeys) || !a.agent_pubkeys.every(k => KEY_RE.test(k))) bad.push('anchor_proof.agent_pubkeys');
  // The card's state commitment, when it carries one (a server since fix inbox #90 item 2), and what it is computed from.
  const k = c.card_commitment;
  if (k !== undefined) {
    if (!isObj(k) || !isText(k.protocol) || !HASH_RE.test(k.state_hash) || !Array.isArray(k.covers) || !HASH_RE.test(k.card_hash) || !isObj(k.room) || !isObj(k.backing)) bad.push('card_commitment');
    if (!isObj(c.room) || !Number.isSafeInteger(c.room.outstanding) || !Number.isSafeInteger(c.room.room_left)) bad.push('room');
    if (!isObj(c.backing) || !isCount(c.backing.active) || !Number.isSafeInteger(c.backing.total_cap) || !Number.isSafeInteger(c.backing.remaining)
      || !Array.isArray(c.backing.public) || !c.backing.public.every(g => isObj(g) && /^vg_[0-9a-f]{16}$/.test(g.guarantee_id))) bad.push('backing');
  }
  if (a.card_state_hash !== undefined && !HASH_RE.test(a.card_state_hash)) bad.push('anchor_proof.card_state_hash');
  if (!Array.isArray(a.edges)) bad.push('anchor_proof.edges');
  else {
    a.edges.forEach((e, i) => {
      if (!isObj(e) || !['owes', 'holds'].includes(e.direction) || !KEY_RE.test(e.issuer_pubkey) || !KEY_RE.test(e.recipient_pubkey) || !HASH_RE.test(e.debt_key)
        || !(e.recorded_total === null || isDigits(e.recorded_total)) || !isDigits(e.live_total) || !isObj(e.avl_proof)) bad.push(`anchor_proof.edges[${i}]`);
    });
  }
  return bad;
}

// Checks a budget card read with ?proof=1 (or one AVL+ proof), text or object, offline. `anchor`: R5 (or the digest)
// the reader read on a chain source of its own; when given, every proof is checked against it, else against the
// digest the card names. Never throws: a check that cannot be made fails. `measure` (fix inbox #90: proof size and
// time stated): the bytes of what was checked (the text as given, UTF-8; an object as its JSON) and how long the check
// took here, in ms.
export async function verifyCardProof(input, {anchor = ''} = {}) {
  const clock = () => globalThis.performance?.now?.() ?? Date.now(), started = clock();
  const bytes = (() => { try { return utf8(typeof input === 'string' ? input : JSON.stringify(input) ?? '').length; } catch { return 0; } })();
  const measured = () => ({bytes, ms: Math.max(0, clock() - started)});
  const unread = (error, kind = null) => ({ok: false, error, kind, groups: kind === 'avl' ? AVL_GROUPS : CARD_GROUPS, checks: [], passed: 0, total: 0, failed: [], card: null, proof: null, entered: null,
    measure: measured()});
  let v = input;
  if (typeof input === 'string') {
    const parsed = parseCard(input);
    if (parsed.error) return unread(parsed.error);
    v = parsed.card;
  }
  const kind = proofKind(v);
  if (!kind) {
    return unread(isObj(v) && v.protocol === RECEIPT_PROTOCOL ? 'this is a note receipt: check it above, under “Check a note receipt offline”'
      : `this is neither a budget card read with ?proof=1 (${CARD_PROOF_PROTOCOL}) nor one ${AVL_PROOF_PROTOCOL} proof`);
  }
  if (kind === 'mandate') return verifyMandateEnvelope(v);
  const entered = anchorInput(anchor);
  if (entered?.error) return unread(`the R5 entered cannot be checked against: ${entered.error}`, kind);
  const checks = [];
  const check = (id, group, kind_, title, run) => {
    let out;
    try { out = run(); } catch (e) { out = no(`this could not be checked: ${String(e.message).slice(0, 160)}`); }
    checks.push({id, group, kind: kind_, title, status: out.status, detail: out.detail, values: out.values ?? []});
  };
  const finish = (extra) => {
    const failed = checks.filter(c => c.status !== 'pass').map(c => c.id);
    return {ok: failed.length === 0, error: null, kind, checks, passed: checks.length - failed.length, total: checks.length, failed, entered, ...extra, measure: measured()};
  };

  if (kind === 'avl') {
    if (!entered) return unread('one proof names no digest of its own: enter R5 of the tracker box, or the digest, read on a chain source of your own, to check it against', 'avl');
    check('avl_proof', 'proofs', 'proof', 'The proof folds up to the digest entered', () => {
      const out = verifyKeyProof(v, entered.digest);
      if (!out.valid) return no(`The proof does not hold: ${out.reason}.`);
      return yes(out.found ? `The tree whose digest you entered holds key ${shortKey(out.query_key)} at ${out.total}.`
        : `The tree whose digest you entered holds no note with key ${shortKey(out.query_key)}: its neighbours’ leaves bound it.`,
      [['debt key', out.query_key], ['digest', out.digest]]);
    });
    return finish({groups: AVL_GROUPS, card: null, proof: v});
  }

  const c = v, a = isObj(c.anchor_proof) ? c.anchor_proof : null;
  if (!a) return unread('this card has no anchor_proof: read it with ?proof=1 (GET /pilot/v1/participants/ID/card?proof=1)', 'card');
  const edges = Array.isArray(a.edges) ? a.edges : [];
  const digest = entered ? entered.digest : (DIGEST_RE.test(a.tree_digest) ? a.tree_digest : null);
  const keys = new Set(Array.isArray(a.agent_pubkeys) ? a.agent_pubkeys : []);
  const computedHash = await (async () => { try { return {hash: await cardHashOf(c)}; } catch (e) { return {error: e.message}; } })();
  // The card's state (card_commitment), checked when the card carries it or its anchor proof names one: an older
  // server's card has neither, and is checked as before.
  const commitment = c.card_commitment, stated = commitment !== undefined || a.card_state_hash !== undefined;
  const computedState = stated ? await (async () => { try { return {hash: await cardStateHashOf(c)}; } catch (e) { return {error: e.message}; } })() : null;

  check('card_protocol', 'protocol', 'shape', 'Card proof protocol', () => (a.protocol === CARD_PROOF_PROTOCOL && a.construction === AVL_CONSTRUCTION && a.proof_protocol === AVL_PROOF_PROTOCOL
    ? yes(`${CARD_PROOF_PROTOCOL}: proofs of ${AVL_PROOF_PROTOCOL} over a ${AVL_CONSTRUCTION} tree.`)
    : no(`Names ${show(a.protocol)} over ${show(a.construction)} with ${show(a.proof_protocol)}; this page checks ${CARD_PROOF_PROTOCOL} over ${AVL_CONSTRUCTION} with ${AVL_PROOF_PROTOCOL} only.`)));
  check('card_fields', 'protocol', 'shape', 'Every field the protocol names', () => {
    const bad = cardShapeProblems(c);
    return bad.length ? no(`Missing or malformed: ${bad.slice(0, 8).join(', ')}${bad.length > 8 ? ` and ${bad.length - 8} more` : ''}.`)
      : yes(`Card, mandate and hash; the tracker, its denomination and the tree; ${edges.length} note${edges.length === 1 ? '' : 's'}, each with its proof.`);
  });

  check('card_hash', 'hash', 'hash', 'The mandate and dishonor record hash to card_hash', () => {
    if (computedHash.error) return no(computedHash.error);
    const same = computedHash.hash === c.card_hash;
    const values = [['stated', String(c.card_hash)], ['computed', computedHash.hash, !same]];
    return same ? yes('SHA-256 of the canonical JSON of {card, network, agent, mandate}, plus dishonored_own_note when nonempty: the mandate and dishonor record shown are the ones this hash names. Check agent_attestation separately for the agent’s signature.', values)
      : no('The card’s version, network, agent, mandate or dishonor record hash to another digest than card_hash: something in them changed after the server hashed them.', values);
  });
  if (stated) check('card_state', 'hash', 'hash', 'The mandate, room and backing hash to state_hash', () => {
    if (!isObj(commitment)) return no('The anchor proof names a card state (card_state_hash), but the card carries no card_commitment to check it with: it was left out, or the proof comes from another read.');
    if (commitment.protocol !== CARD_COMMITMENT_PROTOCOL) return no(`card_commitment names ${show(commitment.protocol)}; this page checks ${CARD_COMMITMENT_PROTOCOL} only.`);
    if (computedState.error) return no(`The card’s room or backing cannot be read: ${computedState.error}.`);
    const same = computedState.hash === commitment.state_hash;
    const values = [['stated', String(commitment.state_hash)], ['computed', computedState.hash, !same]];
    if (!same) return no('The card’s mandate, room or backing, as it shows them, hash to another digest than card_commitment.state_hash: a limit, the room or a guarantee changed after the server hashed them.', values);
    let parts = null;
    try { parts = committedParts(c); } catch { parts = null; }
    const copies = !!parts && commitment.card_hash === c.card_hash && canonical(commitment.covers) === canonical(CARD_COMMITMENT_COVERS)
      && canonical(commitment.room) === canonical(parts.room) && canonical(commitment.backing) === canonical(parts.backing);
    if (!copies) return no('The card hashes to state_hash, but the commitment’s own copy of the room, the backing, card_hash or what it covers is not what the card shows.', values);
    return yes('SHA-256 of the canonical JSON of the card’s version, network, unit, agent, card_hash, mandate, room (outstanding, room left) and backing (its totals and each public guarantee): the values shown are the ones the server hashed. No key signs it, so it shows only that: keep it to tell later whether any of them changed.', values);
  });

  check('r5', 'anchor', 'match', 'R5 is the AvlTree of the tree’s digest', () => {
    if (!DIGEST_RE.test(a.tree_digest)) return no('the card names no tree digest (66 hex characters)');
    const want = r5Of(a.tree_digest), same = a.r5_hex === want;
    const values = [['r5_hex', String(a.r5_hex)], ['computed', want, !same]];
    return same ? yes('64, the tree’s digest, then 03 20 00: flags insert and update, key length 32, no fixed value length.', values)
      : no('r5_hex is not the AvlTree constant of tree_digest.', values);
  });
  if (entered) check('chain_r5', 'anchor', 'match', entered.nft ? 'The tracker box JSON you entered matches NFT, box id and R5' : 'The R5 you entered is this tree’s', () => {
    const values = [['entered', entered.r5 ?? entered.digest], ['card', String(entered.r5 ? a.r5_hex : a.tree_digest), entered.digest !== a.tree_digest]];
    if (entered.nft) {
      values.push(['box NFT[0]', entered.nft, entered.nft !== a.tracker_nft_id], ['card NFT', String(a.tracker_nft_id)]);
      if (entered.nft !== a.tracker_nft_id) return no('The box JSON’s first token (assets[0].tokenId) is not this card’s tracker_nft_id: it is another box or a decoy tracker.', values);
      if (c.network === 'valun-testnet-1' && a.tracker_nft_id !== SPECIMEN.terms.tracker_nft_id && entered.nft !== PINNED_TESTNET_NFT) {
        values.push(['pinned testnet NFT', PINNED_TESTNET_NFT, true]);
        return no('The tracker NFT does not match the pinned valun-testnet-1 tracker NFT: a decoy tracker box cannot pass.', values);
      }
      if (HASH_RE.test(a.chain_anchor?.confirmed_box_id) && entered.boxId !== a.chain_anchor.confirmed_box_id) {
        values.push(['entered boxId', entered.boxId, true], ['card boxId', a.chain_anchor.confirmed_box_id]);
        return no('The box JSON’s boxId is not the confirmed_box_id this card names.', values);
      }
    }
    return entered.digest === a.tree_digest ? yes(entered.nft ? 'The box JSON’s first token is the tracker NFT, its boxId matches, and its R5 commits this tree: each proof below is checked against it.' : 'The digest in what you entered is the card’s tree digest: each proof below is checked against what you entered.', values)
      : no('What you entered commits another tree than the one this card’s proofs are for: the server’s tree is not that one.', values);
  });
  check('anchor_claim', 'anchor', 'match', 'What the card says of the tracker box holds together', () => {
    const x = isObj(a.chain_anchor) ? a.chain_anchor : null;
    if (!x) return no('the card says nothing of the tracker box (chain_anchor)');
    const box = HASH_RE.test(x.confirmed_box_id) ? x.confirmed_box_id : null;
    if (a.tree === 'committed') {
      if (x.matches_confirmed_box !== true || x.confirmed_digest !== a.tree_digest || !box) return no('tree says committed, but chain_anchor does not name a confirmed box whose digest is this tree’s');
      return yes(`The server says confirmed tracker box ${shortKey(box)} commits this tree${Number.isSafeInteger(x.confirmed_height) ? `, made at height ${x.confirmed_height}` : ''}. That is its word until you read the box’s R5 yourself.`, [['box', box]]);
    }
    if (a.tree === 'live') {
      if (x.matches_confirmed_box === true || (x.confirmed_digest !== null && x.confirmed_digest === a.tree_digest)) return no('tree says live, but chain_anchor names a confirmed box with this tree’s digest');
      return yes(box ? 'The server says no confirmed tracker box commits this tree yet: it waits for the next box.'
        : 'The server names no confirmed tracker box: this tree is only the one it built from the tracker’s notes.');
    }
    return no(`tree is ${show(a.tree)}, neither committed nor live`);
  });
  // The state the anchor proof names, against the card's own commitment (its state_hash, which the row above checks
  // against what the card shows), or, with no commitment to name it, the state computed from the card.
  if (stated) check('card_state_bound', 'anchor', 'match', 'The anchor proof names this card’s state', () => {
    if (a.card_state_hash === undefined) return no('The card carries a card_commitment, but its anchor proof names no card state (card_state_hash): the proof may come from another read.');
    const own = isObj(commitment) && HASH_RE.test(commitment.state_hash) ? commitment.state_hash : null;
    if (!own && computedState.error) return no(`The card’s state cannot be computed: ${computedState.error}.`);
    const want = own ?? computedState.hash, same = a.card_state_hash === want;
    const values = [['anchor proof', String(a.card_state_hash)], [own ? 'card_commitment' : 'card state', want, !same]];
    return same ? yes('anchor_proof.card_state_hash is the state this card’s commitment names: the proofs were served with this card’s mandate, room and backing. No key signs that either.', values)
      : no('anchor_proof.card_state_hash names another state than this card’s: the proofs were served beside another state, or another agent’s card.', values);
  });

  if (edges.length) check('debt_keys', 'keys', 'hash', 'Every debt key is recomputed from the note’s keys', () => {
    const bad = [];
    edges.forEach((e, i) => {
      const key = debtKeyHex(e?.issuer_pubkey, e?.recipient_pubkey, a.denomination);
      if (key === null || key !== e.debt_key || e.avl_proof?.query_key !== key) bad.push(i);
    });
    return bad.length ? no(`Note${bad.length === 1 ? '' : 's'} ${bad.join(', ')}: the debt key, or the key its proof is for, is not blake2b-256 of the issuer’s key, the holder’s key${a.denomination === 'erg' ? '' : ' and the token id'}.`)
      : yes(`${edges.length} debt key${edges.length === 1 ? '' : 's'}: blake2b-256 of the issuer’s key, the holder’s key${a.denomination === 'erg' ? '' : ' and the token id'}, each the key its proof is for.`);
  });
  if (edges.length) check('edge_sides', 'keys', 'match', 'Each note has one of the agent’s keys on its side', () => {
    const bad = [], seen = new Set();
    edges.forEach((e, i) => {
      const ok = e?.direction === 'owes' ? keys.has(e.issuer_pubkey) : e?.direction === 'holds' ? keys.has(e.recipient_pubkey) && !keys.has(e.issuer_pubkey) : false;
      if (!ok || seen.has(e?.debt_key)) bad.push(i);
      seen.add(e?.debt_key);
    });
    return bad.length ? no(`Note${bad.length === 1 ? '' : 's'} ${bad.join(', ')}: not issued (owes) or held (holds) by one of the card’s ${keys.size} key${keys.size === 1 ? '' : 's'}, or listed twice.`)
      : yes(`Each note is issued (owes) or held (holds) under one of the card’s ${keys.size} key${keys.size === 1 ? '' : 's'}. That they are this agent’s keys is the card’s word.`);
  });

  if (!edges.length) check('edges', 'proofs', 'proof', 'Every note listed is checked against the tree', () => gap('the card lists no note: there is nothing to check against the tree, and whether this agent has none is the server’s word'));
  edges.forEach((e, i) => {
    const owes = e?.direction === 'owes', other = owes ? e?.recipient_pubkey : e?.issuer_pubkey;
    const shown = e?.recorded_total ?? e?.live_total;
    check(`edge-${i}`, 'proofs', 'proof', `${owes ? 'Owes' : 'Holds'} ${isDigits(shown) ? shown : '?'} ${owes ? 'to' : 'from'} ${keyName(other)}`, () => {
      if (!digest) return no('there is no digest to check the proof against');
      // The proof must be for this note's own key, recomputed from its two keys: never only the key the card states.
      const key = debtKeyHex(e?.issuer_pubkey, e?.recipient_pubkey, a.denomination);
      if (key === null) return no('the note’s keys, or the card’s denomination, are not in their form, so its debt key cannot be computed');
      const out = verifyKeyProof(e?.avl_proof, digest, key);
      const values = [['debt key', key], ['against', entered ? 'the R5 you entered' : 'the card’s tree digest']];
      if (!out.valid) return no(`The proof does not hold: ${out.reason}.`, values);
      if (out.found && e.recorded_total !== out.total) return no(`The card says ${show(e.recorded_total)}, its proof shows the note in the tree at ${out.total}.`, values);
      if (!out.found && e.recorded_total !== null) return no(`The card says ${show(e.recorded_total)}, but its proof shows no such note in the tree.`, values);
      const steps = e.avl_proof.steps.length;
      if (out.found) {
        const live = e.live_total !== e.recorded_total ? ` The tracker’s live total is ${show(e.live_total)}: the server’s word until the next tracker box.` : '';
        return yes(`In the tree at ${out.total}: the leaf and the ${steps} label${steps === 1 ? '' : 's'} beside its path fold up to the digest’s root, at height ${out.height}.${live}`, values);
      }
      return yes(`Not in this tree: its debt key lies between two neighbouring leaves (${shortKey(e.avl_proof.leaf.key)} and ${shortKey(e.avl_proof.leaf.next)}), and no leaf holds it. Its live total, ${show(e.live_total)}, is the server’s word until a tracker box commits it.`, values);
    });
  });
  return finish({groups: CARD_GROUPS, card: c, proof: null});
}

// What the card's anchor panel shows (and the boundary, its server's word), from a result of verifyCardProof.
export function anchorOf(result) {
  const a = result?.card?.anchor_proof;
  if (!isObj(a)) return null;
  const x = isObj(a.chain_anchor) ? a.chain_anchor : {};
  const edges = Array.isArray(a.edges) ? a.edges : [];
  const ahead = edges.filter(e => isObj(e) && e.recorded_total !== e.live_total).length;
  const box = HASH_RE.test(x.confirmed_box_id) ? x.confirmed_box_id : null;
  const state = a.tree === 'committed' && x.matches_confirmed_box === true ? 'committed' : box || x.on_chain ? 'pending' : 'no_chain';
  return {state, r5: typeof a.r5_hex === 'string' ? a.r5_hex : '', digest: typeof a.tree_digest === 'string' ? a.tree_digest : '', box,
    height: Number.isSafeInteger(x.confirmed_height) ? x.confirmed_height : null, ahead, entered: result.entered ?? null,
    specimen: !!box && box === CARD_SPECIMEN?.anchor_proof?.chain_anchor?.confirmed_box_id};
}
// The in-cap rules a card's mandate shows (the shield, lib/pilot/shield.mjs, fix inbox #89), in a few words; '' for none.
const shieldWords = m => {
  const v = x => String(x).slice(0, 40);
  return [m.only_own_proposals === true ? 'pays only on terms it proposed' : null,
    m.max_issue_per_counterparty !== undefined && m.max_issue_per_counterparty !== null ? `owes one payee at most ${v(m.max_issue_per_counterparty)}` : null,
    m.approve_new_counterparty === true ? 'its owner approves a payee it has not paid yet' : null,
    m.max_deals_per_hour !== undefined && m.max_deals_per_hour !== null ? `at most ${v(m.max_deals_per_hour)} deals an hour` : null].filter(Boolean).join('; ');
};
export function cardSaidOf(card) {
  if (!isObj(card)) return [];
  const a = isObj(card.anchor_proof) ? card.anchor_proof : {}, m = isObj(card.mandate) ? card.mandate : {}, room = isObj(card.room) ? card.room : {};
  const b = isObj(card.backing) ? card.backing : {}, rec = isObj(card.record) ? card.record : {};
  const text = v => (v === undefined || v === null ? 'not said' : String(v).slice(0, 120));
  const edges = Array.isArray(a.edges) ? a.edges.filter(isObj) : [];
  const sum = (dir, f) => edges.filter(e => e.direction === dir && isDigits(e[f])).reduce((s, e) => s + BigInt(e[f]), 0n).toString();
  const keys = Array.isArray(a.agent_pubkeys) ? a.agent_pubkeys.length : 0;
  return [
    ['Agent', isObj(card.agent) ? `${text(card.agent.handle)} (${text(card.agent.id)})` : 'not said'],
    ['Its keys', `${keys} named; no key signs a card`],
    ['Mandate', `version ${text(m.version)}: per deal ${text(m.per_deal)}, outstanding cap ${text(m.outstanding_cap)}, approve above ${text(m.approve_above)}`],
    ...(shieldWords(m) ? [['In-cap rules', shieldWords(m)]] : []),
    ['Room left', `${text(room.room_left)}, as of ${text(room.as_of)}`],
    ['Backing', `${text(b.active)} active, caps ${text(b.total_cap)}, ${text(b.remaining)} left`],
    ['Record', `${text(rec.completed)} completed, ${text(rec.disputed)} disputed`],
    ['Owes now (listed edges)', `${sum('owes', 'live_total')} on the tracker, ${sum('owes', 'redeemed_total')} of it redeemed`],
    ['Holds now (listed edges)', `${sum('holds', 'live_total')} on the tracker, ${sum('holds', 'redeemed_total')} of it redeemed`],
    ['Edge coverage', 'server_supplied_only (omitted notes are not ruled out without the full ledger)'],
    ['Notes in the tree', text(a.note_count)],
    ['Read at', text(a.read_at)],
    ['Tracker box read', text(a.chain_anchor?.confirmed_box_id)],
  ];
}

// The note whose total a tamper changes: of the notes the tree holds, the one with the largest total (the first of equals).
function heldNote(card) {
  const edges = Array.isArray(card?.anchor_proof?.edges) ? card.anchor_proof.edges : [];
  let at = -1;
  edges.forEach((e, i) => {
    if (isObj(e?.avl_proof?.leaf) && e.avl_proof.found === true && isDigits(e.recorded_total) && e.avl_proof.leaf.value?.length === 16
      && (at < 0 || BigInt(e.recorded_total) > BigInt(edges[at].recorded_total))) at = i;
  });
  return at;
}
// One unit more (one less at 2^64 - 1) in a note's total, everywhere the card writes it: the edge, its proof and its leaf.
export function tamperNoteTotal(card) {
  const copy = structuredClone(card), at = heldNote(copy);
  if (at < 0) return null;
  const e = copy.anchor_proof.edges[at], from = BigInt(e.recorded_total), to = from === (1n << 64n) - 1n ? from - 1n : from + 1n;
  for (const f of ['recorded_total', 'live_total']) if (e[f] === String(from)) e[f] = String(to);
  if (isDigits(e.outstanding) && isDigits(e.redeemed_total)) e.outstanding = String(to > BigInt(e.redeemed_total) ? to - BigInt(e.redeemed_total) : 0n);
  e.avl_proof.total = String(to);
  e.avl_proof.leaf.value = to.toString(16).padStart(16, '0');
  return {card: copy, change: {path: `anchor_proof.edges[${at}]: its total, its proof’s total and leaf value`, from: String(from), to: String(to)}};
}
// One unit more room left than the card shows (one less at the largest safe integer): its room, as a reader would
// see it, not the commitment's own copy. Without a commitment nothing hashes the room, so nothing fails.
export function tamperRoomLeft(card) {
  const copy = structuredClone(card), room = copy?.room;
  if (!isObj(room) || !Number.isSafeInteger(room.room_left)) return null;
  const from = room.room_left, to = from === Number.MAX_SAFE_INTEGER ? from - 1 : from + 1;
  room.room_left = to;
  return {card: copy, change: {path: 'room.room_left', from: String(from), to: String(to)}};
}
// One hex digit (the last) of the first label beside a note's proof path.
export function tamperProofLabel(card) {
  const copy = structuredClone(card), edges = Array.isArray(copy?.anchor_proof?.edges) ? copy.anchor_proof.edges : [];
  const at = edges.findIndex(e => Array.isArray(e?.avl_proof?.steps) && AVL_HEX64.test(e.avl_proof.steps[0]?.sibling ?? ''));
  if (at < 0) return null;
  const step = edges[at].avl_proof.steps[0], from = step.sibling, to = from.slice(0, -1) + (parseInt(from.at(-1), 16) ^ 1).toString(16);
  step.sibling = to;
  return {card: copy, change: {path: `anchor_proof.edges[${at}].avl_proof.steps[0].sibling`, from: `…${from.slice(-6)}`, to: `…${to.slice(-6)}`}};
}

// ---------- the specimen ----------
// specimen:start (written by scripts/build-verify-specimen.mjs; do not edit by hand)
export const SPECIMEN = {
  "protocol": "valun-note-receipt/1",
  "network": "valun-testnet-1",
  "complete": true,
  "issuer": {
    "id": "vp_1f0724bc89e0",
    "handle": "ana-studio",
    "pubkey": "02fd7bcffe93e4937e45a77b1e048630922d24c5450b7b1beee877e62565cd36f7"
  },
  "holder": {
    "id": "vp_7538b84c7c7a",
    "handle": "cy-maker",
    "pubkey": "03255fef959e14166768f5fcec7427c026c58336be8feda4cf46c625b93d7b5448"
  },
  "slice": {
    "lot_id": "vd_ff20b27c8d9a9b73",
    "origin_deal_id": "vd_ff20b27c8d9a9b73",
    "amount": 250,
    "unit": "nanoERG"
  },
  "origin": {
    "agreement": {
      "terms": {
        "protocol": "valun-deal/1",
        "network": "valun-testnet-1",
        "tracker_nft_id": "da3bec12b593215d3da9f0c912ff271ab7ee0c7acce7c5f40bc3939e00aaba99",
        "denomination": "erg",
        "deal_id": "vd_ff20b27c8d9a9b73",
        "version": 1,
        "prior_terms_hash": null,
        "nonce": "288301c2f01e5743d2c80e6abfdb0593",
        "proposer": "vp_1f0724bc89e0",
        "payer": {
          "id": "vp_1f0724bc89e0",
          "pubkey": "02fd7bcffe93e4937e45a77b1e048630922d24c5450b7b1beee877e62565cd36f7"
        },
        "payee": {
          "id": "vp_382b6c4d83fa",
          "pubkey": "0243b218b4c9723291d512f01ae94056547a07b4e6718faf4a35a83a703dce0d15"
        },
        "service": {
          "title": "Poster layout",
          "description": "Lay out the spring show poster (a made-up job).",
          "deliverable": "one PDF"
        },
        "price": {
          "amount": 250,
          "unit": "nanoERG"
        },
        "consideration": "credit_note_on_delivery_accepted",
        "offer_expires_at": "2026-11-30T12:00:10.600Z",
        "deliver_by": "2026-12-01T12:00:10.600Z"
      },
      "terms_hash": "fba74209423fc84ca0702e4e55692353075978dcaf6b62573340e6fc8bb21ef1",
      "proposer_signature": "035bccd892b6fd140c3ec3b6a0a05bd93e7400dad63d5f7576cca965e3592a60ec25a99814dae6177f37c512938d422e1c4ab48249d9d835688d98fab0a7fcac88",
      "acceptor_signature": "02646b64b6838f402b996519c253dfb3431fca881585c9211cd2fe48f570e4ed9033c86149f0d14beccf24524a506b845a40517ab812535ee83e071da9b788514e"
    },
    "issuance": {
      "issuer_pubkey": "02fd7bcffe93e4937e45a77b1e048630922d24c5450b7b1beee877e62565cd36f7",
      "recipient_pubkey": "0243b218b4c9723291d512f01ae94056547a07b4e6718faf4a35a83a703dce0d15",
      "total": 250,
      "timestamp": 1795953613997,
      "tracker_nft_id": "da3bec12b593215d3da9f0c912ff271ab7ee0c7acce7c5f40bc3939e00aaba99",
      "denomination": "erg",
      "signature": "03de3ec20422372bcc21c1c9908083b69a780fdc5a34c260e4d03ae32e5fd7dab4640e8afa1df24679376b5d33c681f9b5b0cfa66e9a1ce263ad7dd1b16b9e7b4e"
    }
  },
  "transfer_chain": [],
  "backing": {
    "type": "portable_guarantee_v2",
    "terms": {
      "protocol": "valun-guarantee/2",
      "network": "valun-testnet-1",
      "tracker_nft_id": "da3bec12b593215d3da9f0c912ff271ab7ee0c7acce7c5f40bc3939e00aaba99",
      "denomination": "erg",
      "guarantee_id": "vg_d26ee6fa9d47429e",
      "nonce": "206c4dca08da5fce031e36f225312e4c",
      "backer": {
        "id": "vp_f6a1872b65c5",
        "pubkey": "03d31367978a789a70ad11227b4603443dee3184dc5e819016c437b037bd934f9f"
      },
      "issuer": {
        "id": "vp_1f0724bc89e0",
        "pubkey": "02fd7bcffe93e4937e45a77b1e048630922d24c5450b7b1beee877e62565cd36f7"
      },
      "creditor": {
        "id": "vp_382b6c4d83fa",
        "pubkey": "0243b218b4c9723291d512f01ae94056547a07b4e6718faf4a35a83a703dce0d15"
      },
      "cap": {
        "amount": 250,
        "unit": "nanoERG"
      },
      "due_at": "2026-12-29T12:00:20.600Z",
      "expires_at": "2027-02-27T12:00:20.600Z",
      "honor_within_hours": 24,
      "offer_expires_at": "2026-11-30T12:00:20.600Z",
      "note": "",
      "scope": "current_holder_of_deal",
      "origin_deal_id": "vd_ff20b27c8d9a9b73",
      "covers": "issuer_payment_for_deal",
      "allocation": "fifo"
    },
    "terms_hash": "6d289126215c864d944c5c4bdc2ff9b96f937d47ea6ea7902da6e4fa78e13553",
    "offer_signature": "02632540c06fd5dcdab7860f68b5977489edfaf77f266fbae43c589fac67644e5f079fe5aa82497fe6899e673d10190e146827e6f761c341e87ad01a3b9abec6e3",
    "accept_signature": "023ffe022d53122a35c5d71d275baea3b12fb06a33734e2af79feac044701ce6387c4eaff202dbeee8e05d5fa54ccd7a7cca1182d69f10fdd6644ede46c7f46463",
    "covered_units": 250
  },
  "server_attestation": {
    "signed": false,
    "means": "An unsigned statement by this Valun server: what its lot ledger and the tracker showed at as_of. No participant signed it, anyone who passes the receipt on can change it, and the slice can move, shrink or lose its cover at any moment: read it from the server yourself, and check again when you are paid.",
    "as_of": "2026-11-29T12:00:30.600Z",
    "journal_seq": 3,
    "tracker_state": "ergo-box:b17304e895354e270c760900148ccde48bc336dc149fe8fb424720ffdbcccb83",
    "movable_units": 250,
    "covered_units": 250,
    "guarantee_state": "active",
    "holder_is_original_creditor": false,
    "holder_key_current": true,
    "issuer_key_current": true,
    "ledger_confirmation": "confirmed",
    "access": "holder",
    "undisclosed": []
  }
};
export const SPECIMEN_NAMES = {
  "02fd7bcffe93e4937e45a77b1e048630922d24c5450b7b1beee877e62565cd36f7": "ana-studio",
  "0243b218b4c9723291d512f01ae94056547a07b4e6718faf4a35a83a703dce0d15": "bo-relay",
  "03255fef959e14166768f5fcec7427c026c58336be8feda4cf46c625b93d7b5448": "cy-maker",
  "03d31367978a789a70ad11227b4603443dee3184dc5e819016c437b037bd934f9f": "g-underwriter",
  "0215789b1d89dfc68ecf3bc23dbb390796345abf1f3ea3990aae02cb37ff798a80": "dee-press"
};
export const CARD_SPECIMEN = {
  "card": 1,
  "network": "valun-testnet-1",
  "unit": "nanoERG",
  "agent": {
    "id": "vp_1f0724bc89e0",
    "handle": "ana-studio",
    "display_name": "ana-studio",
    "operator": "specimen"
  },
  "mandate": {
    "version": 3,
    "expires_at": null,
    "may_issue_credit": true,
    "per_deal": 500,
    "outstanding_cap": 1000,
    "approve_above": 1000000000,
    "counterparties": "any",
    "objective": ""
  },
  "room": {
    "outstanding": 290,
    "room_left": 710,
    "as_of": "2026-11-29T12:01:20.600Z"
  },
  "backing": {
    "active": 1,
    "creditors": 1,
    "total_cap": 250,
    "remaining": 250,
    "public": []
  },
  "record": {
    "completed": 3,
    "disputed": 0,
    "disputes_raised_as_payer": 0,
    "deliveries_disputed_as_payee": 0,
    "disputed_counterparties_as_payer": 0,
    "disputed_counterparties_as_payee": 0,
    "holds": 60,
    "owes": 290,
    "cleared": 0
  },
  "card_hash": "83b20acb3accf88c5cf8e52dda3410690a7af578a74e99dc5164b6d1c33d7a91",
  "card_commitment": {
    "protocol": "valun-card-commitment/1",
    "state_hash": "ab3a688b1d62f47e98ac05de6e4479e7d89b5cdc4bb116e5efc36e8ca2f3c74f",
    "covers": [
      "mandate",
      "room",
      "backing"
    ],
    "card_hash": "83b20acb3accf88c5cf8e52dda3410690a7af578a74e99dc5164b6d1c33d7a91",
    "room": {
      "outstanding": 290,
      "room_left": 710
    },
    "backing": {
      "active": 1,
      "total_cap": 250,
      "remaining": 250,
      "public_guarantees": []
    }
  },
  "tracker_commitment": {
    "box_id": "b17304e895354e270c760900148ccde48bc336dc149fe8fb424720ffdbcccb83",
    "digest": "34007f467f84b45761cddea31831ba0c616bcc3eff567e8739f5e7e41013da8f03",
    "confirmed_height": null
  },
  "anchor_proof": {
    "protocol": "valun-card-proof/1",
    "construction": "basis-avl/1",
    "proof_protocol": "valun-avl-proof/1",
    "tracker_nft_id": "da3bec12b593215d3da9f0c912ff271ab7ee0c7acce7c5f40bc3939e00aaba99",
    "denomination": "erg",
    "tree": "committed",
    "tree_digest": "34007f467f84b45761cddea31831ba0c616bcc3eff567e8739f5e7e41013da8f03",
    "r5_hex": "6434007f467f84b45761cddea31831ba0c616bcc3eff567e8739f5e7e41013da8f03032000",
    "note_count": 6,
    "chain_anchor": {
      "on_chain": false,
      "confirmed_box_id": "b17304e895354e270c760900148ccde48bc336dc149fe8fb424720ffdbcccb83",
      "confirmed_height": null,
      "confirmed_digest": "34007f467f84b45761cddea31831ba0c616bcc3eff567e8739f5e7e41013da8f03",
      "matches_confirmed_box": true,
      "live_digest": "e0ebb956ad111251a6417c5eea017d48c5e481db215c4d12c252e59e89f601de03",
      "live_matches_confirmed_box": false,
      "pending_tx_id": null
    },
    "agent_pubkeys": [
      "02fd7bcffe93e4937e45a77b1e048630922d24c5450b7b1beee877e62565cd36f7"
    ],
    "edges": [
      {
        "direction": "owes",
        "issuer_pubkey": "02fd7bcffe93e4937e45a77b1e048630922d24c5450b7b1beee877e62565cd36f7",
        "recipient_pubkey": "0243b218b4c9723291d512f01ae94056547a07b4e6718faf4a35a83a703dce0d15",
        "debt_key": "75c91b1ee559b8c0002c1b69b4b6fe306fa1247f260cfd0257072af184eda145",
        "recorded_total": "0",
        "live_total": "0",
        "redeemed_total": "0",
        "outstanding": "0",
        "avl_proof": {
          "protocol": "valun-avl-proof/1",
          "query_key": "75c91b1ee559b8c0002c1b69b4b6fe306fa1247f260cfd0257072af184eda145",
          "found": true,
          "total": "0",
          "leaf": {
            "key": "75c91b1ee559b8c0002c1b69b4b6fe306fa1247f260cfd0257072af184eda145",
            "value": "0000000000000000",
            "next": "bd700a454764b6a2991ab18b6d0d73eae00cffff4c221a537926cf7564a6a87c"
          },
          "steps": [
            {
              "dir": "L",
              "balance": 1,
              "sibling": "ebd363741def0ca2a998a42ef395c17ca797022f7c93fe39ccd2053bd847908c"
            },
            {
              "dir": "R",
              "balance": 0,
              "sibling": "580a906090f74c555f42d62280966f1c4afd2faae13ce9c6c982b22fde9b4c5f"
            }
          ]
        }
      },
      {
        "direction": "owes",
        "issuer_pubkey": "02fd7bcffe93e4937e45a77b1e048630922d24c5450b7b1beee877e62565cd36f7",
        "recipient_pubkey": "0215789b1d89dfc68ecf3bc23dbb390796345abf1f3ea3990aae02cb37ff798a80",
        "debt_key": "c7a4fa242d33f61a92dc45d0f267ed92255b1e96f114840361185fc2257ee0ad",
        "recorded_total": null,
        "live_total": "40",
        "redeemed_total": "0",
        "outstanding": "40",
        "avl_proof": {
          "protocol": "valun-avl-proof/1",
          "query_key": "c7a4fa242d33f61a92dc45d0f267ed92255b1e96f114840361185fc2257ee0ad",
          "found": false,
          "total": "0",
          "leaf": {
            "key": "bd700a454764b6a2991ab18b6d0d73eae00cffff4c221a537926cf7564a6a87c",
            "value": "000000000000003c",
            "next": "fbc4d8cb14e7ffbbe77a835aa572eb06f2ec6af2e23d8d9a15a046f4f42014fd"
          },
          "steps": [
            {
              "dir": "L",
              "balance": 0,
              "sibling": "ccfcc36360f6566b597febefac558035144bff938c03c28b9895fcd8d0c1815a"
            },
            {
              "dir": "R",
              "balance": 1,
              "sibling": "b609fb9e3715ad80fd6b05d3633254ac9d996cd9fd0678c04961c86487ba6ba9"
            },
            {
              "dir": "R",
              "balance": 0,
              "sibling": "580a906090f74c555f42d62280966f1c4afd2faae13ce9c6c982b22fde9b4c5f"
            }
          ]
        }
      },
      {
        "direction": "owes",
        "issuer_pubkey": "02fd7bcffe93e4937e45a77b1e048630922d24c5450b7b1beee877e62565cd36f7",
        "recipient_pubkey": "03255fef959e14166768f5fcec7427c026c58336be8feda4cf46c625b93d7b5448",
        "debt_key": "fbc4d8cb14e7ffbbe77a835aa572eb06f2ec6af2e23d8d9a15a046f4f42014fd",
        "recorded_total": "250",
        "live_total": "250",
        "redeemed_total": "0",
        "outstanding": "250",
        "avl_proof": {
          "protocol": "valun-avl-proof/1",
          "query_key": "fbc4d8cb14e7ffbbe77a835aa572eb06f2ec6af2e23d8d9a15a046f4f42014fd",
          "found": true,
          "total": "250",
          "leaf": {
            "key": "fbc4d8cb14e7ffbbe77a835aa572eb06f2ec6af2e23d8d9a15a046f4f42014fd",
            "value": "00000000000000fa",
            "next": "ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff"
          },
          "steps": [
            {
              "dir": "R",
              "balance": 0,
              "sibling": "210efae35038b4d16a8fb5ff65a5f8161f89b3226703d239b30fe68ba34a5c78"
            },
            {
              "dir": "R",
              "balance": 1,
              "sibling": "b609fb9e3715ad80fd6b05d3633254ac9d996cd9fd0678c04961c86487ba6ba9"
            },
            {
              "dir": "R",
              "balance": 0,
              "sibling": "580a906090f74c555f42d62280966f1c4afd2faae13ce9c6c982b22fde9b4c5f"
            }
          ]
        }
      },
      {
        "direction": "holds",
        "issuer_pubkey": "03d31367978a789a70ad11227b4603443dee3184dc5e819016c437b037bd934f9f",
        "recipient_pubkey": "02fd7bcffe93e4937e45a77b1e048630922d24c5450b7b1beee877e62565cd36f7",
        "debt_key": "bd700a454764b6a2991ab18b6d0d73eae00cffff4c221a537926cf7564a6a87c",
        "recorded_total": "60",
        "live_total": "60",
        "redeemed_total": "0",
        "outstanding": "60",
        "avl_proof": {
          "protocol": "valun-avl-proof/1",
          "query_key": "bd700a454764b6a2991ab18b6d0d73eae00cffff4c221a537926cf7564a6a87c",
          "found": true,
          "total": "60",
          "leaf": {
            "key": "bd700a454764b6a2991ab18b6d0d73eae00cffff4c221a537926cf7564a6a87c",
            "value": "000000000000003c",
            "next": "fbc4d8cb14e7ffbbe77a835aa572eb06f2ec6af2e23d8d9a15a046f4f42014fd"
          },
          "steps": [
            {
              "dir": "L",
              "balance": 0,
              "sibling": "ccfcc36360f6566b597febefac558035144bff938c03c28b9895fcd8d0c1815a"
            },
            {
              "dir": "R",
              "balance": 1,
              "sibling": "b609fb9e3715ad80fd6b05d3633254ac9d996cd9fd0678c04961c86487ba6ba9"
            },
            {
              "dir": "R",
              "balance": 0,
              "sibling": "580a906090f74c555f42d62280966f1c4afd2faae13ce9c6c982b22fde9b4c5f"
            }
          ]
        }
      }
    ],
    "read_at": "2026-11-29T12:01:20.600Z",
    "what_this_means": "Each edge's avl_proof shows its note at recorded_total in the AVL+ tree whose digest is tree_digest: the digest the tracker says its confirmed box (chain_anchor) commits, so R5 of that box should be r5_hex. Check that on a chain source of your own, not this server: read the box (an explorer, or your own node's GET /utxo/byId/<confirmed_box_id> while it is unspent), check that its first token is tracker_nft_id and that its R5 is r5_hex, then check each proof against it (/verify does it in your browser). A proof shows that note in that tree at that total, nothing more: not that edges lists every note of this agent (one between keys you do not know is not asked for), not redeemed_total or outstanding (redemptions are recorded in each reserve's own box), not that the keys are this agent's (the server says so), not that any issuer can pay. The tracker's notes have changed since that box (live_matches_confirmed_box false): an edge whose live_total differs from recorded_total, or that has no recorded_total, waits for the next tracker box, and until then its live_total is the server's word.",
    "card_state_hash": "ab3a688b1d62f47e98ac05de6e4479e7d89b5cdc4bb116e5efc36e8ca2f3c74f"
  }
};
// specimen:end

// ---------- the clearing orrery: a model, not the network ----------
// Six made-up agents. A note is what its issuer owes its holder: face, the part portable cover rides on (covered), and
// the part held because the backer paid it (held). As the server's lot ledger does (lib/pilot/lots.mjs): covered units
// move first when units are passed on, and a set-off retires them with their cover, never refilling it. A set-off takes
// the smallest note of a loop from every note of the loop at once, so no agent's net position moves, and no coin moves.

// Each agent's place in the drawing, and where its name and its status word sit beside it: [dx, dy, text-anchor].
const LEFT = [-32, 5, 'end'], RIGHT = [32, 5, 'start'], UNDER_LEFT = [-32, 22, 'end'], UNDER_RIGHT = [32, 22, 'start'];
export const AGENTS = Object.freeze({
  ana: {name: 'Ana', letter: 'A', x: 150, y: 168, at: LEFT, word: UNDER_LEFT},
  bo: {name: 'Bo', letter: 'B', x: 420, y: 46, at: [0, -31, 'middle'], word: RIGHT},
  cy: {name: 'Cy', letter: 'C', x: 690, y: 168, at: RIGHT, word: UNDER_RIGHT},
  dee: {name: 'Dee', letter: 'D', x: 420, y: 290, at: [0, 40, 'middle'], word: RIGHT},
  eli: {name: 'Eli', letter: 'E', x: 800, y: 62, at: RIGHT, word: [0, -34, 'middle']},
  g: {name: 'G-Backer', letter: 'G', x: 300, y: 196, at: LEFT, word: UNDER_LEFT},
});
export const CAP = 60;
export const LOOP = Object.freeze(['ana', 'bo', 'cy', 'dee']);
const nameOf = id => AGENTS[id].name;
const noteKey = (issuer, holder) => `${issuer}>${holder}`;
const blank = () => ({notes: {}, offers: [], cover: null, cleared: 0, coins: 0, stalled: [], loop: null, log: []});
const noteOf = (state, issuer, holder) => (state.notes[noteKey(issuer, holder)] ??= {issuer, holder, face: 0, covered: 0, held: 0, value: null});
const say = (state, line) => { state.log.push(line); };

export function issueNote(state, issuer, holder, amount) { noteOf(state, issuer, holder).face += amount; return state; }
export function coverNote(state, backer, issuer, creditor, cap) {
  const note = noteOf(state, issuer, creditor);
  state.cover = {backer, issuer, cap, honored: 0};
  note.covered = Math.max(0, Math.min(cap, note.face - note.held));
  return state;
}
// Units of `issuer`'s note pass from one holder to another; returns how many of them carried cover.
export function passNote(state, issuer, from, to, amount, value = null) {
  const source = noteOf(state, issuer, from);
  if (!(amount > 0 && amount <= source.face - source.held)) throw new Error(`${nameOf(from)} does not hold ${amount} free units of ${nameOf(issuer)}'s note`);
  const covered = Math.min(amount, source.covered);
  source.face -= amount;
  source.covered -= covered;
  const target = noteOf(state, issuer, to);
  target.face += amount;
  target.covered += covered;
  if (value !== null) target.value = value;
  return covered;
}
// A set-off along `path`: each agent owes the next, the last owes the first. Returns what each note fell by.
export function setOff(state, path) {
  const notes = path.map((id, i) => state.notes[noteKey(id, path[(i + 1) % path.length])]);
  const amount = Math.min(...notes.map(n => (n ? n.face - n.held : 0)));
  if (!(amount > 0)) return 0;
  for (const n of notes) { n.face -= amount; n.covered = Math.max(0, n.covered - amount); }
  state.cleared += amount * notes.length;
  state.loop = {path: [...path], amount};
  return amount;
}
// The holders call the cover: the backer honors with notes of its own, up to its cap in all, and as much of the
// issuer's note is then held (the server's held_for_backers).
export function callCover(state) {
  const done = [];
  if (!state.cover) return done;
  for (const n of Object.values(state.notes)) {
    if (n.issuer !== state.cover.issuer || !(n.covered > 0)) continue;
    const amount = Math.min(n.covered, state.cover.cap - state.cover.honored);
    if (!(amount > 0)) continue;
    noteOf(state, state.cover.backer, n.holder).face += amount;
    n.covered -= amount;
    n.held += amount;
    state.cover.honored += amount;
    done.push([n.holder, amount]);
  }
  return done;
}

// Each agent's net position: what others owe it less what it owes.
export function netPositions(state) {
  const out = Object.fromEntries(Object.keys(AGENTS).map(id => [id, 0]));
  for (const n of Object.values(state.notes)) { out[n.holder] += n.face; out[n.issuer] -= n.face; }
  return out;
}
export function metrics(state) {
  const notes = Object.values(state.notes);
  const sum = f => notes.reduce((a, n) => a + f(n), 0);
  const byIssuer = f => notes.reduce((out, n) => { const v = f(n); if (v) out[n.issuer] = (out[n.issuer] ?? 0) + v; return out; }, {});
  // The backer's own notes are its promise; exposure here is what a holder of another's note has no cover for.
  const exposed = n => (n.issuer === 'g' ? 0 : n.face - n.covered - n.held);
  return {
    gross: sum(n => n.face), grossBy: byIssuer(n => n.face),
    cleared: state.cleared, coins: state.coins,
    covered: sum(n => n.covered) + (state.cover?.honored ?? 0), cap: state.cover?.cap ?? 0,
    uncovered: sum(exposed), uncoveredBy: byIssuer(exposed),
  };
}

// An agent's own rule for a note offered to it: refuse, take it below face, or take it.
export const RULES = Object.freeze({
  bo: Object.freeze({perIssuer: 100}),
  cy: Object.freeze({refuses: ['eli']}),
  dee: Object.freeze({belowFace: {eli: 80}}),
});
export function decide(rule, {issuer, amount, holding = 0}) {
  if (rule.refuses?.includes(issuer)) return {answer: 'refuse', why: `its rule refuses ${nameOf(issuer)}’s notes`};
  if (rule.perIssuer !== undefined && holding + amount > rule.perIssuer) return {answer: 'refuse', why: `it takes at most ${rule.perIssuer} from one issuer`};
  const percent = rule.belowFace?.[issuer];
  if (percent !== undefined) return {answer: 'discount', value: amount * percent / 100, why: `it takes ${nameOf(issuer)}’s notes only below face`};
  return {answer: 'accept', value: amount};
}

export const SCENARIOS = Object.freeze([
  {id: 'pass', title: '01 · Bilateral credit → second-hand pass',
    say: 'Ana pays Bo with a note. Bo offers that same note to Cy, who has never dealt with Ana. Cy decides by its own rule.',
    choice: {legend: 'Cy’s own rule for Ana’s notes', options: [['par', 'Takes them at face'], ['discount', 'Takes them below face'], ['refuse', 'Refuses them']]}},
  {id: 'cover', title: '02 · Portable capped cover (40 + 20 = 60)',
    say: 'G-Backer covers up to 60 of Ana’s 120 note. Bo passes 80 to Cy and 40 to Dee. The cover rides on the units, so it divides and never doubles.',
    choice: {legend: 'Whom Bo pays first', options: [['cy', 'Cy first'], ['dee', 'Dee first']]}},
  {id: 'loop', title: '03 · 4-agent par clearing loop (zero coins moved)',
    say: 'Ana owes Bo, Bo owes Cy, Cy owes Dee and Dee owes Ana. A set-off takes the smallest of the four from all four at once.',
    choice: {legend: 'Dee’s signature', options: [['signs', 'Dee signs'], ['declines', 'Dee declines']]}},
  {id: 'wildcat', title: '04 · Wildcat over-issuance & issuer stall',
    say: 'Ana’s note is already split between Cy and Dee, with G’s cover. Eli pushes notes with nothing behind them, and then Ana stops paying.',
    choice: {legend: 'Eli, a reckless issuer', options: [['on', 'Pushes unbacked notes'], ['off', 'Stays out']]}},
]);

const answerFrom = (state, from, to, issuer, amount, rule) => {
  const answer = decide(rule, {issuer, amount, holding: state.notes[noteKey(issuer, to)]?.face ?? 0});
  if (answer.answer === 'refuse') state.offers.push({issuer, from, to, amount, status: 'refused', why: answer.why});
  return answer;
};
const coverWords = (amount, covered) => (covered === amount ? `all ${amount} covered` : covered ? `${covered} of the ${amount} covered` : `none of the ${amount} covered`);

function stepsOf(id, choice) {
  if (id === 'pass') {
    const rule = {par: {}, discount: {belowFace: {ana: 80}}, refuse: {refuses: ['ana']}}[choice];
    return [
      ['Ana pays Bo with a 120 note', s => { issueNote(s, 'ana', 'bo', 120); say(s, 'Ana signs a note to Bo: Ana owes Bo 120.'); }],
      ['Bo offers Ana’s note to Cy', s => {
        s.offers.push({issuer: 'ana', from: 'bo', to: 'cy', amount: 120, status: 'open'});
        say(s, 'Bo wants to pay Cy with that note. Cy has never dealt with Ana, so only Cy’s rule decides.');
      }],
      ['Cy decides', s => {
        s.offers = s.offers.filter(o => o.status !== 'open');
        const answer = answerFrom(s, 'bo', 'cy', 'ana', 120, rule);
        if (answer.answer === 'refuse') { say(s, 'Cy refuses: its rule refuses Ana’s notes. Bo still holds the note, and nothing moved.'); return; }
        passNote(s, 'ana', 'bo', 'cy', 120, answer.answer === 'discount' ? answer.value : null);
        say(s, answer.answer === 'discount'
          ? `Cy takes the 120 note only as payment for work worth ${answer.value}. Ana still owes the full 120, now to Cy. No coin moved.`
          : 'Cy takes it at face. Ana now owes Cy 120, and Bo has paid Cy without a coin moving.');
      }],
    ];
  }
  if (id === 'cover') {
    const first = choice, other = first === 'cy' ? 'dee' : 'cy';
    const pay = (to, label, tail = '') => [label, s => {
      const covered = passNote(s, 'ana', 'bo', to, 40);
      say(s, `Bo passes 40 to ${nameOf(to)}: ${coverWords(40, covered)}.${tail}`);
    }];
    return [
      ['Ana pays Bo with a 120 note', s => { issueNote(s, 'ana', 'bo', 120); say(s, 'Ana signs a note to Bo: Ana owes Bo 120.'); }],
      ['G signs cover of up to 60', s => {
        coverNote(s, 'g', 'ana', 'bo', CAP);
        say(s, 'G-Backer signs: up to 60 of this note, for whoever holds the units. It is G’s promise; nothing is locked.');
      }],
      pay(first, `Bo passes 40 to ${nameOf(first)}`, ' Covered units move first.'),
      pay(other, `Bo passes 40 to ${nameOf(other)}`),
      ['Bo passes the last 40 to Cy', s => {
        const covered = passNote(s, 'ana', 'bo', 'cy', 40);
        const c = s.notes[noteKey('ana', 'cy')].covered, d = s.notes[noteKey('ana', 'dee')].covered;
        say(s, `Bo passes its last 40 to Cy: ${coverWords(40, covered)}. Cover: Cy ${c} + Dee ${d} = ${c + d}, the cap of ${CAP}, never ${CAP} each.`);
      }],
    ];
  }
  if (id === 'loop') {
    return [
      ['Run loop set-off', s => {
        if (choice !== 'signs') { say(s, 'Dee does not sign, so nothing changes: a set-off applies to every note of the loop or to none.'); return; }
        const amount = setOff(s, LOOP);
        say(s, `All four sign one set-off. Each note of the loop falls by ${amount}, its smallest link, at once. ${s.coins} reserve coins move, and every net position is what it was.`);
      }],
    ];
  }
  const stall = ['Ana stalls on payment', s => {
    s.stalled.push('ana');
    say(s, 'Ana does not pay when its note falls due. The note stays owed; nothing erases it.');
  }];
  const call = ['Cy and Dee call G’s cover', s => {
    const done = callCover(s), m = metrics(s);
    say(s, `G honors with notes of its own: ${done.map(([h, n]) => `${n} to ${nameOf(h)}`).join(', ')}. G stops at ${s.cover.honored}, its cap. `
      + `${m.uncoveredBy.ana ?? 0} of Ana’s note stays with Cy and Dee, uncovered.`);
  }];
  if (choice !== 'on') return [stall, call];
  const offer = (to, label, taken) => [label, s => {
    const answer = answerFrom(s, 'eli', to, 'eli', 100, RULES[to]);
    if (answer.answer === 'refuse') { say(s, `${nameOf(to)} refuses: ${answer.why}. The note stops at ${nameOf(to)}’s edge.`); return; }
    issueNote(s, 'eli', to, 100);
    say(s, taken);
  }];
  return [
    offer('bo', 'Eli offers Bo a 100 note', 'Bo takes it: within its own limit of 100 from one issuer. Nothing stands behind it.'),
    offer('cy', 'Eli offers Cy a 100 note', 'Cy takes it.'),
    offer('bo', 'Eli offers Bo another 100', 'Bo takes another 100.'),
    ['Bo passes Eli’s note to Dee', s => {
      const answer = answerFrom(s, 'bo', 'dee', 'eli', 100, RULES.dee);
      if (answer.answer === 'refuse') { say(s, `Dee refuses: ${answer.why}.`); return; }
      passNote(s, 'eli', 'bo', 'dee', 100, answer.answer === 'discount' ? answer.value : null);
      say(s, `Dee takes Eli’s 100 note only as payment for work worth ${answer.value}. Eli still owes the full face, now to Dee.`);
    }],
    stall,
    call,
  ];
}

function startOf(id) {
  const state = blank();
  if (id === 'loop') {
    for (const [issuer, holder, amount] of [['ana', 'bo', 120], ['bo', 'cy', 100], ['cy', 'dee', 80], ['dee', 'ana', 150]]) issueNote(state, issuer, holder, amount);
    say(state, 'Four notes overlap: Ana owes Bo 120, Bo owes Cy 100, Cy owes Dee 80, Dee owes Ana 150.');
  }
  if (id === 'wildcat') {
    for (const [, run] of stepsOf('cover', 'cy')) run(state);
    state.log = ['Start: Ana’s 120 note, 80 with Cy and 40 with Dee, under G’s cover of 60 (40 with Cy, 20 with Dee).'];
  }
  return state;
}

export const defaultChoice = id => SCENARIOS.find(s => s.id === id).choice.options[0][0];
// The scenario after `count` steps (all of them when count is larger): pure, the same every time.
export function playScenario(id, choice = defaultChoice(id), count = 0) {
  const steps = stepsOf(id, choice);
  const state = startOf(id);
  const done = Math.max(0, Math.min(steps.length, count));
  for (const [, run] of steps.slice(0, done)) run(state);
  return {state, count: done, total: steps.length, labels: steps.map(([label]) => label), next: done < steps.length ? steps[done][0] : null};
}

// ---------- the page ----------

const SVG_NS = 'http://www.w3.org/2000/svg';
function el(doc, tag, attrs = {}, ...kids) {
  const node = doc.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined && v !== false) node.setAttribute(k, v === true ? '' : String(v));
  node.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== false));
  return node;
}
function svg(doc, tag, attrs = {}, ...kids) {
  const node = doc.createElementNS(SVG_NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v !== null && v !== undefined && v !== false) node.setAttribute(k, String(v));
  node.append(...kids.flat().filter(k => k !== null && k !== undefined && k !== false));
  return node;
}
const GLYPHS = {pass: '✓', fail: '✕', missing: '–'};
const KINDS = {shape: 'form', match: 'match', hash: 'hash', sig: 'signature', proof: 'AVL+ proof'};
const short = key => (typeof key === 'string' && key.length > 14 ? `${key.slice(0, 8)}…${key.slice(-4)}` : key ?? '');
const resourceCount = () => globalThis.performance?.getEntriesByType?.('resource')?.length ?? null;

function renderVerdict(doc, result) {
  const $ = id => doc.getElementById(id);
  const box = $('instrument');
  box.classList.toggle('is-ok', result.ok);
  box.classList.toggle('is-broken', !result.ok);
  const glyph = el(doc, 'span', {class: 'vf-glyph', 'aria-hidden': 'true'}, result.ok ? GLYPHS.pass : GLYPHS.fail);
  const words = result.error ? 'This is not a receipt the page can read'
    : result.ok ? `${result.passed} of ${result.total} checks pass` : `${result.total - result.passed} of ${result.total} checks fail`;
  $('verdict').replaceChildren(glyph, ' ', words);
  const lines = $('verdict-failed');
  if (result.error) { lines.replaceChildren(`Refused: ${result.error}.`); return; }
  if (result.ok) {
    lines.replaceChildren('Every signature and hash holds for the keys this receipt names. Whose keys they are, and what happened since, is not proven here.',
      ...(chainOf(result)?.cover?.expired ? [el(doc, 'strong', {class: 'vf-expired'}, ' The cover it carries has expired, by this device’s clock.')] : []));
    return;
  }
  const titles = new Map(result.checks.map(c => [c.id, c.title]));
  const links = result.failed.flatMap((id, i) => [i ? ', ' : '', el(doc, 'a', {href: `#check-${id}`}, titles.get(id))]);
  lines.replaceChildren('Refused. Broken: ', ...links, '.');
}

function renderChain(doc, result) {
  const box = doc.getElementById('chain');
  const c = chainOf(result);
  if (!c || !c.issuer) { box.replaceChildren(); return; }
  // A name from the receipt's unsigned handle is drawn dashed, and said to be unsigned.
  const node = (party, role) => el(doc, 'div', {class: `vf-node${party?.from === 'handle' ? ' claimed' : ''}`},
    el(doc, 'span', {class: 'vf-node-name'}, party?.name ?? 'not disclosed'),
    el(doc, 'span', {class: 'vf-node-role'}, party?.from === 'handle' ? `${role} (unsigned handle)` : role),
    el(doc, 'code', {class: 'vf-node-key'}, short(party?.pubkey)));
  const link = (kind, words) => el(doc, 'div', {class: `vf-link ${kind}`}, el(doc, 'span', {class: 'vf-link-words'}, words), el(doc, 'span', {class: 'vf-line', 'aria-hidden': 'true'}));
  const noteWords = c.noteBroken ? '✕ signed note: broken, see the checks' : `✓ signed note, face ${c.face} ${c.unit}`;
  const nodes = [node(c.issuer, 'issuer'), link(c.noteBroken ? 'signed broken' : 'signed', noteWords)];
  if (c.holderIsFirst) nodes.push(node(c.holder, 'first holder, holds it now'));
  else nodes.push(node(c.first, 'first holder'), link('said', `${c.units} ${c.unit ?? ''}: the server’s word`), node(c.holder, 'holder now'));
  const coverWords = !c.cover ? null : c.cover.broken ? '✕ cover: broken, see the checks'
    : c.cover.expired ? `! Signed cover of up to ${c.cover.cap} expired ${String(c.cover.expires).slice(0, 10)}, by this device’s clock: no new call can be made on it.`
      : `✓ ${c.cover.backer?.name ?? 'a backer'} covers up to ${c.cover.cap} of this note for whoever holds it; ${c.cover.units} on this slice, by the server’s count`;
  const cover = c.cover ? el(doc, 'p', {class: `vf-cover${c.cover.broken ? ' broken' : c.cover.expired ? ' expired' : ''}`}, coverWords)
    : el(doc, 'p', {class: 'vf-cover none'}, c.backing === 'creditor_bound_not_portable'
      ? 'A guarantee exists that stays with its creditor: it does not travel with this note.' : 'No portable cover in this receipt.');
  box.replaceChildren(el(doc, 'div', {class: `vf-chain-line${c.holderIsFirst ? ' two' : ''}`}, ...nodes), cover);
}

function renderChecks(doc, result) {
  const groups = GROUPS.map(group => {
    const rows = result.checks.filter(c => c.group === group.id);
    const head = el(doc, 'h3', {}, el(doc, 'span', {}, group.title));
    if (!rows.length) {
      if (group.id !== 'cover' || result.error) return null;
      return el(doc, 'section', {class: 'vf-group'}, head, el(doc, 'p', {class: 'vf-empty'},
        result.backing === 'creditor_bound_not_portable' ? 'Not portable: a guarantee that stays with its creditor is not checked here.' : 'No portable cover claimed, so nothing to check.'));
    }
    head.append(el(doc, 'span', {class: 'vf-count'}, `${rows.filter(c => c.status === 'pass').length} of ${rows.length}`));
    const items = rows.map(c => {
      const values = c.values.length ? el(doc, 'dl', {class: 'vf-values'}, c.values.flatMap(([label, value, differs]) => [
        el(doc, 'dt', {}, label), el(doc, 'dd', differs ? {class: 'differs'} : {}, value)])) : null;
      return el(doc, 'li', {class: `vf-check ${c.status}`, id: `check-${c.id}`},
        el(doc, 'span', {class: 'vf-glyph', 'aria-hidden': 'true'}, GLYPHS[c.status]),
        el(doc, 'div', {class: 'vf-check-body'},
          el(doc, 'p', {class: 'vf-check-title'}, el(doc, 'span', {}, c.title), el(doc, 'span', {class: 'vf-kind'}, KINDS[c.kind]),
            el(doc, 'span', {class: 'vf-status'}, c.status)),
          el(doc, 'p', {class: 'vf-detail'}, c.detail),
          values));
    });
    return el(doc, 'section', {class: 'vf-group'}, head, el(doc, 'ol', {class: 'vf-checks'}, items));
  });
  doc.getElementById('checks').replaceChildren(...groups.filter(Boolean));
}

function renderBoundary(doc, result) {
  const $ = id => doc.getElementById(id);
  const b = boundaryOf(result.receipt);
  $('said').replaceChildren(...(result.receipt ? b.rows : []).flatMap(([k, v]) => [el(doc, 'dt', {}, k), el(doc, 'dd', {}, v)]));
  $('box-id').value = b.trackerBox ?? '';
  const specimen = !!b.trackerBox && b.trackerBox === boundaryOf(SPECIMEN).trackerBox;
  $('box-say').textContent = specimen ? 'This is the specimen’s made-up box id: no chain has it, so a node answers 404.'
    : b.trackerBox ? 'The tracker box the server read beside this receipt. The id is the server’s word.' : 'Paste the id of a reserve box or tracker box.';
  $('box-cmd').textContent = boxCommand($('box-id').value);
}

// `cards`: the card checker (startCardCheck), which takes a budget card or an AVL+ proof pasted here.
function startDissector(doc, cards = null) {
  const $ = id => doc.getElementById(id);
  const editor = $('receipt-json');
  let base = SPECIMEN, written = '', latest = 0;
  const write = receipt => { written = JSON.stringify(receipt, null, 2); editor.value = written; };
  const changed = (change, line = -1) => {
    if (!change) { $('change').replaceChildren(); return; }
    if (typeof change === 'string') { $('change').replaceChildren(change); return; }
    $('change').replaceChildren(line < 0 ? 'One value changed: ' : `One value changed, on line ${line + 1}: `, el(doc, 'code', {}, change.path),
      ' from ', el(doc, 'code', {}, change.from), ' to ', el(doc, 'strong', {}, change.to));
  };
  // Scrolls the editor so the changed character shows: its line a few rows down, its column inside the box (a
  // signature's changed digit is at the end of a long line). Sizes are estimated from the scrollable box.
  const reveal = (line, before) => {
    if (line < 0 || !editor.scrollHeight) return;
    const lines = written.split('\n'), old = before.split('\n')[line] ?? '';
    const column = Math.max(0, [...(lines[line] ?? '')].findIndex((c, i) => c !== old[i]));
    editor.scrollTop = Math.max(0, (line - 4) * editor.scrollHeight / lines.length);
    const character = editor.scrollWidth / Math.max(...lines.map(l => l.length), 1);
    editor.scrollLeft = Math.max(0, (column + 6) * character - editor.clientWidth);
  };
  async function run() {
    const mine = ++latest;
    const before = resourceCount();
    const result = await verifyReceipt(editor.value);
    const after = resourceCount();
    if (mine !== latest) return;
    renderVerdict(doc, result);
    renderChain(doc, result);
    renderChecks(doc, result);
    renderBoundary(doc, result);
    $('net-count').textContent = before === null ? '' : `The last check made ${after - before} network requests, as your browser counts them.`;
  }
  const verify = () => run().catch(e => { $('verdict').textContent = 'The check could not run'; $('verdict-failed').textContent = String(e.message); });
  function tamper(change, none) {
    if (editor.value !== written) {
      const parsed = parseReceipt(editor.value);
      if (parsed.error) { changed(`The editor holds no readable receipt: ${parsed.error}. Load the valid one, then tamper.`); return; }
      base = parsed.receipt;
    }
    const out = change(base);
    if (!out) { changed(none); return; }
    const before = JSON.stringify(base, null, 2);
    write(out.receipt);
    const line = firstDifference(before, written);
    changed(out.change, line);
    reveal(line, before);
    verify();
  }
  $('load-valid').addEventListener('click', () => { base = SPECIMEN; write(base); editor.scrollTop = 0; editor.scrollLeft = 0; changed(null); verify(); });
  $('tamper-face').addEventListener('click', () => tamper(tamperFaceAmount, 'This receipt has no signed face amount to change.'));
  $('tamper-sig').addEventListener('click', () => tamper(tamperBackerSignature, 'This receipt has no backer signature to change.'));
  $('verify-pasted').addEventListener('click', () => {
    const parsed = parseReceipt(editor.value);
    if (parsed.receipt && cards && proofKind(parsed.receipt)) {
      cards.check(editor.value);
      changed(proofKind(parsed.receipt) === 'mandate' ? 'That JSON is a signed mandate (valun-mandate/1), not a note receipt: it is checked below, under “Check a budget card against its tracker box”.'
        : 'That JSON is a budget card or an AVL+ proof, not a note receipt: it is checked below, under “Check a budget card against its tracker box”.');
      return;
    }
    if (parsed.receipt) { base = parsed.receipt; written = editor.value; }
    changed(null);
    verify();
  });
  $('box-id').addEventListener('input', () => {
    $('box-cmd').textContent = boxCommand($('box-id').value.trim());
    $('box-say').textContent = HASH_RE.test($('box-id').value.trim()) ? 'Your node answers the box only while it is unspent.' : 'A box id is 64 hex characters.';
  });
  $('box-copy').addEventListener('click', async () => {
    const button = $('box-copy');
    try { await navigator.clipboard.writeText($('box-cmd').textContent); button.textContent = 'Copied'; }
    catch { button.textContent = 'Select and copy'; }
    setTimeout(() => { button.textContent = 'Copy'; }, 2000);
  });
  write(SPECIMEN);
  verify();
}

// ---------- the card checker on the page ----------

// What the check measured (verifyCardProof's measure), in a few words: how many bytes, checked in how long, here. ''
// when nothing was checked.
export function measureWords(result) {
  const m = result?.measure;
  if (!m || !result.total) return '';
  const ms = m.ms < 10 ? m.ms.toFixed(1) : String(Math.round(m.ms));
  return `${m.bytes.toLocaleString('en-US')} bytes ${result.ok ? 'verified' : 'checked'} in ${ms} ms, in this browser.`;
}

function renderCardVerdict(doc, result) {
  const $ = id => doc.getElementById(id);
  const box = $('card-instrument');
  box.classList.toggle('is-ok', result.ok);
  box.classList.toggle('is-broken', !result.ok);
  const glyph = el(doc, 'span', {class: 'vf-glyph', 'aria-hidden': 'true'}, result.ok ? GLYPHS.pass : GLYPHS.fail);
  const what = result.kind === 'avl' ? 'proof' : result.kind === 'mandate' ? 'signed mandate' : 'card';
  const words = result.error ? `This is not a ${what} the page can check`
    : result.ok ? `${result.passed} of ${result.total} checks pass` : `${result.total - result.passed} of ${result.total} checks fail`;
  $('card-verdict').replaceChildren(glyph, ' ', words);
  $('card-measure').textContent = measureWords(result);
  const lines = $('card-verdict-failed');
  if (result.error) { lines.replaceChildren(`Refused: ${result.error}.`); return; }
  if (result.ok) {
    lines.replaceChildren(result.kind === 'avl' ? 'The proof holds against the digest you entered.'
      : result.kind === 'mandate' ? `Every signature holds: the owner granted this mandate, its agent acknowledged it, and the key its record names recorded it${result.mandate?.status === 'revoked' ? ', and the owner revoked it' : ''}. Compare that key with mandate_record_pubkey in GET /pilot/v1/info; its room is the server's to say.`
      : result.entered ? 'Every hash and proof holds against the R5 you entered. Read from a chain source of your own, that ties each note to the tracker box.'
        : 'Every hash and proof holds against the tree digest this card names. Whether a tracker box on the chain holds it is what R5 below says: read that box yourself.');
    return;
  }
  const titles = new Map(result.checks.map(c => [c.id, c.title]));
  const links = result.failed.flatMap((id, i) => [i ? ', ' : '', el(doc, 'a', {href: `#card-check-${id}`}, titles.get(id))]);
  lines.replaceChildren('Refused. Broken: ', ...links, '.');
}

function renderAnchorPanel(doc, result) {
  const $ = id => doc.getElementById(id);
  const a = anchorOf(result);
  $('card-anchor').hidden = !a;
  if (!a) return;
  const box = a.box ? shortKey(a.box) : '(unnamed)';
  const state = a.state === 'committed'
    ? [el(doc, 'strong', {class: 'vf-anchor-ok'}, '✓ Anchored'), ` The server says confirmed tracker box ${box}${a.height === null ? '' : `, made at height ${a.height},`} commits this tree.`,
      ...(a.ahead ? [' ', el(doc, 'strong', {class: 'vf-anchor-wait'}, `${a.ahead} note${a.ahead === 1 ? '' : 's'} pending the next anchor:`),
        ` ${a.ahead === 1 ? 'its total changed' : 'their totals changed'} after that box, or ${a.ahead === 1 ? 'it is' : 'they are'} new.`] : [])]
    : a.state === 'pending'
      ? [el(doc, 'strong', {class: 'vf-anchor-wait'}, '! Pending the next anchor'), ' The server says no confirmed tracker box commits this tree yet. Compare R5 with the next tracker box, or check again after it.']
      : [el(doc, 'strong', {class: 'vf-anchor-wait'}, '! No tracker box'), ' The server names no box on a chain: these proofs are against the tree it built, and there is no R5 on a chain to compare.'];
  $('card-anchor-state').replaceChildren(...state);
  $('card-r5-hex').textContent = a.r5;
  $('card-digest').textContent = a.digest;
  $('card-box').textContent = a.box ?? 'none named';
  $('card-box-cmd').textContent = boxCommand(a.box);
  $('card-box-say').textContent = a.specimen ? 'This is the sample’s made-up box id: no chain has it, so a node answers 404.'
    : a.box ? 'Your node answers the box only while it is unspent. Its first token should be the tracker NFT (tracker_nft_id), and additionalRegisters.R5 should be the R5 above.'
      : 'The card names no box to read.';
}

function renderCardChecks(doc, result) {
  const groups = (result.groups ?? CARD_GROUPS).map(group => {
    const rows = result.checks.filter(c => c.group === group.id);
    if (!rows.length) return null;
    const head = el(doc, 'h4', {}, el(doc, 'span', {}, group.title), el(doc, 'span', {class: 'vf-count'}, `${rows.filter(c => c.status === 'pass').length} of ${rows.length}`));
    const items = rows.map(c => {
      const values = c.values.length ? el(doc, 'dl', {class: 'vf-values'}, c.values.flatMap(([label, value, differs]) => [
        el(doc, 'dt', {}, label), el(doc, 'dd', differs ? {class: 'differs'} : {}, value)])) : null;
      return el(doc, 'li', {class: `vf-check ${c.status}`, id: `card-check-${c.id}`},
        el(doc, 'span', {class: 'vf-glyph', 'aria-hidden': 'true'}, GLYPHS[c.status]),
        el(doc, 'div', {class: 'vf-check-body'},
          el(doc, 'p', {class: 'vf-check-title'}, el(doc, 'span', {}, c.title), el(doc, 'span', {class: 'vf-kind'}, KINDS[c.kind]),
            el(doc, 'span', {class: 'vf-status'}, c.status)),
          el(doc, 'p', {class: 'vf-detail'}, c.detail),
          values));
    });
    return el(doc, 'section', {class: 'vf-group'}, head, el(doc, 'ol', {class: 'vf-checks'}, items));
  });
  doc.getElementById('card-checks').replaceChildren(...groups.filter(Boolean));
}

function renderCardSaid(doc, result) {
  const said = result.kind === 'mandate' ? mandateSaidOf(result.mandate) : cardSaidOf(result.card);
  doc.getElementById('card-said').replaceChildren(...said.flatMap(([k, v]) => [el(doc, 'dt', {}, k), el(doc, 'dd', {}, v)]));
}

// The card checker: returns {check(text)}, which the receipt checker hands a card or a proof pasted there.
function startCardCheck(doc) {
  const $ = id => doc.getElementById(id);
  const editor = $('card-json');
  if (!editor) return null;
  let base = null, written = '', latest = 0;
  const write = card => { written = JSON.stringify(card, null, 2); editor.value = written; };
  const changed = (change, line = -1) => {
    if (!change) { $('card-change').replaceChildren(); return; }
    if (typeof change === 'string') { $('card-change').replaceChildren(change); return; }
    $('card-change').replaceChildren(line < 0 ? 'One value changed: ' : `One value changed, on line ${line + 1}: `, el(doc, 'code', {}, change.path),
      ' from ', el(doc, 'code', {}, change.from), ' to ', el(doc, 'strong', {}, change.to));
  };
  async function run() {
    const mine = ++latest;
    const before = resourceCount();
    const result = await verifyCardProof(editor.value, {anchor: $('card-r5').value});
    const after = resourceCount();
    if (mine !== latest) return;
    renderCardVerdict(doc, result);
    renderAnchorPanel(doc, result);
    renderCardChecks(doc, result);
    renderCardSaid(doc, result);
    $('net-count').textContent = before === null ? '' : `The last check made ${after - before} network requests, as your browser counts them.`;
  }
  const check = () => run().catch(e => { $('card-verdict').textContent = 'The check could not run'; $('card-verdict-failed').textContent = String(e.message); });
  function tamper(change, none) {
    let card = base;
    if (editor.value !== written || !card) {
      const parsed = parseCard(editor.value);
      if (parsed.error) { changed(`The editor holds no readable card: ${parsed.error}. Load the sample, then tamper.`); return; }
      card = parsed.card;
    }
    const out = change(card);
    if (!out) { changed(none); return; }
    base = card;
    const before = JSON.stringify(card, null, 2);
    write(out.card);
    changed(out.change, firstDifference(before, written));
    check();
  }
  $('card-load').addEventListener('click', () => { base = CARD_SPECIMEN; write(base); editor.scrollTop = 0; changed(null); check(); });
  $('card-tamper-total').addEventListener('click', () => tamper(tamperNoteTotal, 'This card has no note in its tree whose total could change.'));
  $('card-tamper-proof').addEventListener('click', () => tamper(tamperProofLabel, 'This card has no proof label to change.'));
  $('card-tamper-room').addEventListener('click', () => tamper(tamperRoomLeft, 'This card shows no room left to change.'));
  $('card-verify').addEventListener('click', () => {
    const parsed = parseCard(editor.value);
    if (parsed.card) { base = parsed.card; written = editor.value; }
    changed(null);
    check();
  });
  // R5 entered: checked again once it is whole (66 or 74 hex characters) or cleared, and only once a card is in.
  $('card-r5').addEventListener('input', () => {
    const entered = anchorInput($('card-r5').value);
    $('card-r5-say').textContent = entered?.error ? `${entered.error}.` : entered ? 'Each proof is checked against what you entered.'
      : 'Leave it empty to check the proofs against the digest the card names.';
    if (!entered?.error && editor.value.trim()) check();
  });
  $('card-box-copy').addEventListener('click', async () => {
    const button = $('card-box-copy');
    try { await navigator.clipboard.writeText($('card-box-cmd').textContent); button.textContent = 'Copied'; }
    catch { button.textContent = 'Select and copy'; }
    setTimeout(() => { button.textContent = 'Copy'; }, 2000);
  });
  return {check: text => { editor.value = text; written = text; base = parseCard(text).card ?? null; changed(null); check(); }};
}

// Where each note's arc bends: those of the loop follow the orbit; the rest cross it.
const BENDS = Object.freeze({
  'ana>bo': [166, 56], 'bo>cy': [674, 56], 'cy>dee': [674, 280], 'dee>ana': [166, 280], 'ana>dee': [166, 280], 'ana>cy': [420, 130],
  'g>cy': [480, 232], 'g>dee': [392, 214], 'eli>bo': [620, 0], 'eli>cy': [700, 80], 'eli>dee': [720, 330], 'eli>bo:offer': [620, 84],
});
// The arc of a note from its debtor to its holder, cut at both nodes (`stop` short of the holder: a refused offer ends
// at the holder's edge), and the point halfway along it for its label.
function arc(issuer, holder, bend, stop = 30) {
  const a = AGENTS[issuer], b = AGENTS[holder];
  const [cx, cy] = bend ?? [(a.x + b.x) / 2, (a.y + b.y) / 2];
  const toward = (from, x, y, d) => { const dx = x - from.x, dy = y - from.y, l = Math.hypot(dx, dy) || 1; return [from.x + dx / l * d, from.y + dy / l * d]; };
  const [sx, sy] = toward(a, cx, cy, 26), [ex, ey] = toward(b, cx, cy, stop);
  const r = n => Math.round(n * 10) / 10;
  return {d: `M${r(sx)} ${r(sy)} Q${cx} ${cy} ${r(ex)} ${r(ey)}`, mid: [r(0.25 * sx + 0.5 * cx + 0.25 * ex), r(0.25 * sy + 0.5 * cy + 0.25 * ey)]};
}

function label(doc, [x, y], main, sub, cls = '') {
  const width = Math.max(String(main).length * 9.5, (sub ?? '').length * 6.8) + 14, height = sub ? 36 : 22;
  return svg(doc, 'g', {class: `sky-label ${cls}`.trim()},
    svg(doc, 'rect', {x: x - width / 2, y: y - height / 2, width, height, rx: 2}),
    svg(doc, 'text', {x, y: sub ? y - 2 : y + 5, 'text-anchor': 'middle'}, String(main)),
    sub ? svg(doc, 'text', {x, y: y + 13, 'text-anchor': 'middle', class: 'sky-sub'}, sub) : null);
}

function drawSky(doc, root, state, title) {
  // The arrowhead of a covered note is larger: its double line is wider than a plain one.
  const marker = (id, size = 9) => svg(doc, 'marker', {id: `sky-arrow-${id}`, viewBox: '0 0 10 10', refX: 8, refY: 5, markerWidth: size, markerHeight: size, orient: 'auto-start-reverse', markerUnits: 'userSpaceOnUse'},
    svg(doc, 'path', {d: 'M0 1 L10 5 L0 9 Z', class: `sky-arrow-${id}`}));
  // A refused offer ends in a wall at the edge of the agent that refused it.
  const wall = svg(doc, 'marker', {id: 'sky-wall', viewBox: '0 0 4 16', refX: 2, refY: 8, markerWidth: 4, markerHeight: 16, orient: 'auto', markerUnits: 'userSpaceOnUse'},
    svg(doc, 'rect', {width: 4, height: 16, class: 'sky-wall'}));
  const rainbow = svg(doc, 'linearGradient',{id: 'sky-rain', gradientUnits: 'userSpaceOnUse', x1: 150, y1: 0, x2: 690, y2: 0},
    [['0', '#ff5a5f'], ['0.25', '#ffc145'], ['0.5', '#3ddc97'], ['0.75', '#4f7cff'], ['1', '#9b5cff']].map(([offset, color]) => svg(doc, 'stop', {offset, 'stop-color': color})));
  const grid = [];
  for (let x = 40; x < 880; x += 40) grid.push(svg(doc, 'line', {x1: x, y1: 0, x2: x, y2: 340, class: 'sky-grid'}));
  for (let y = 20; y < 340; y += 40) grid.push(svg(doc, 'line', {x1: 0, y1: y, x2: 880, y2: y, class: 'sky-grid'}));
  const orbits = [svg(doc, 'ellipse', {cx: 420, cy: 168, rx: 270, ry: 122, class: 'sky-orbit'}), svg(doc, 'ellipse', {cx: 420, cy: 168, rx: 396, ry: 160, class: 'sky-orbit faint'})];

  const edges = [], labels = [], clamps = [];
  const onLoop = n => state.loop && state.loop.path.some((id, i) => id === n.issuer && state.loop.path[(i + 1) % state.loop.path.length] === n.holder);
  const busy = new Set();
  for (const n of Object.values(state.notes)) {
    const looped = onLoop(n);
    if (!(n.face > 0) && !looped) continue;
    busy.add(n.issuer).add(n.holder);
    const path = arc(n.issuer, n.holder, BENDS[noteKey(n.issuer, n.holder)]);
    const below = n.value !== null && n.value < n.face;
    if (looped) edges.push(svg(doc, 'path', {d: path.d, class: 'sky-edge cleared', stroke: 'url(#sky-rain)', pathLength: 1, 'marker-end': 'url(#sky-arrow-ink)'}));
    else if (n.covered > 0) {
      edges.push(svg(doc, 'path', {d: path.d, class: 'sky-edge covered'}), svg(doc, 'path', {d: path.d, class: 'sky-edge cover-core', 'marker-end': 'url(#sky-arrow-cover)'}));
    } else edges.push(svg(doc, 'path', {d: path.d, class: `sky-edge note${below ? ' below' : ''}`, 'marker-end': `url(#sky-arrow-${below ? 'work' : 'ink'})`}));
    const sub = looped ? `−${state.loop.amount} cleared` : n.covered > 0 ? `${n.covered} covered` : n.held > 0 ? `${n.held} held for G`
      : below ? `taken for ${n.value}` : n.issuer === 'g' ? 'G’s own note' : n.issuer === 'eli' ? 'unbacked' : null;
    labels.push(label(doc, path.mid, n.face, sub, below ? 'below' : ''));
    if (n.covered > 0 && state.cover) {
      const g = AGENTS[state.cover.backer], [mx, my] = path.mid;
      const dx = mx - g.x, dy = my - g.y, l = Math.hypot(dx, dy) || 1;
      clamps.push(svg(doc, 'line', {x1: g.x + dx / l * 24, y1: g.y + dy / l * 24, x2: mx - dx / l * 30, y2: my - dy / l * 22, class: 'sky-clamp'}));
      busy.add(state.cover.backer);
    }
  }
  for (const o of state.offers) {
    busy.add(o.from).add(o.to).add(o.issuer);
    const key = noteKey(o.from, o.to);
    // A refused offer between two who already have a note (or had one) bends the other way, so both stay readable.
    const bend = o.status === 'refused' && state.notes[key] && BENDS[`${key}:offer`] ? BENDS[`${key}:offer`] : BENDS[key];
    const refused = o.status === 'refused';
    const path = arc(o.from, o.to, bend, refused ? 38 : 30);
    edges.push(svg(doc, 'path', {d: path.d, class: `sky-edge ${refused ? 'refused' : 'offer'}`, 'marker-end': `url(#sky-${refused ? 'wall' : 'arrow-dust'})`}));
    labels.push(label(doc, path.mid, refused ? `✕ ${o.amount}` : String(o.amount), refused ? 'refused' : 'offered', refused ? 'refused' : 'offer'));
  }
  if (state.cover) busy.add(state.cover.backer);

  const nodes = Object.entries(AGENTS).map(([id, a]) => {
    const stalled = state.stalled.includes(id), reckless = id === 'eli' && busy.has('eli');
    const word = stalled ? 'stalled' : reckless ? 'unbacked' : id === 'g' && state.cover ? `cap ${state.cover.cap}` : null;
    const beside = ([dx, dy, anchor], cls, words) => svg(doc, 'text', {x: a.x + dx, y: a.y + dy, 'text-anchor': anchor, class: cls}, words);
    return svg(doc, 'g', {class: `sky-node${busy.has(id) ? '' : ' idle'}${stalled ? ' stalled' : ''}${reckless ? ' reckless' : ''}`},
      stalled || reckless ? svg(doc, 'circle', {cx: a.x, cy: a.y, r: 28, class: 'sky-ring'}) : null,
      svg(doc, 'circle', {cx: a.x, cy: a.y, r: 22, class: 'sky-disc'}),
      svg(doc, 'text', {x: a.x, y: a.y + 6, 'text-anchor': 'middle', class: 'sky-letter'}, a.letter),
      beside(a.at, 'sky-name', a.name),
      word ? beside(a.word, 'sky-sub', word) : null);
  });

  root.replaceChildren(
    svg(doc, 'title', {id: 'sky-title'}, title),
    svg(doc, 'desc', {id: 'sky-desc'}, state.log.at(-1) ?? 'Six agents, no notes yet.'),
    svg(doc, 'defs', {}, ['ink', 'work', 'dust'].map(id => marker(id)), marker('cover', 15), wall, rainbow),
    svg(doc, 'g', {'aria-hidden': 'true'}, grid, orbits),
    svg(doc, 'g', {'aria-hidden': 'true'}, clamps, edges, nodes, labels));
}

const issuerWords = by => Object.entries(by).map(([id, v]) => `${id === 'g' ? 'G' : nameOf(id)} ${v}`).join(', ');
const signed = n => (n > 0 ? `+${n}` : n < 0 ? `−${-n}` : '0');

function renderTelemetry(doc, state) {
  const $ = id => doc.getElementById(id), m = metrics(state);
  $('t-gross').textContent = String(m.gross);
  $('t-gross-sub').textContent = m.gross ? issuerWords(m.grossBy) : 'no notes';
  $('t-cleared').textContent = String(m.cleared);
  $('t-cleared-sub').textContent = state.loop ? `${state.loop.amount} on each of ${state.loop.path.length} notes, ${m.coins} coins` : `${m.coins} reserve coins moved`;
  $('t-covered').textContent = String(m.covered);
  $('t-covered-sub').textContent = m.cap ? `of a cap of ${m.cap}` : 'no cover signed';
  $('t-meter').setAttribute('width', String(m.cap ? Math.round(100 * m.covered / m.cap) : 0));
  $('t-uncovered').textContent = String(m.uncovered);
  $('t-uncovered-sub').textContent = m.uncovered ? issuerWords(m.uncoveredBy) : 'nothing';
}

function renderLedger(doc, state, before) {
  const $ = id => doc.getElementById(id);
  const looped = n => state.loop && state.loop.path.includes(n.issuer) && state.loop.path[(state.loop.path.indexOf(n.issuer) + 1) % state.loop.path.length] === n.holder;
  const rows = Object.values(state.notes).filter(n => n.face > 0 || looped(n)).map(n => el(doc, 'tr', {},
    el(doc, 'td', {}, nameOf(n.issuer)), el(doc, 'td', {}, nameOf(n.holder)), el(doc, 'td', {class: 'num'}, String(n.face)),
    el(doc, 'td', {class: 'num'}, String(n.covered)), el(doc, 'td', {class: 'num'}, String(n.held)),
    el(doc, 'td', {}, looped(n) ? `${state.loop.amount} cleared by the loop` : n.value !== null && n.value < n.face ? `taken for ${n.value}` : n.issuer === 'g' ? 'G’s own note' : '')));
  $('ledger-rows').replaceChildren(...(rows.length ? rows : [el(doc, 'tr', {}, el(doc, 'td', {colspan: 6, class: 'empty'}, 'No notes yet.'))]));
  const positions = $('positions');
  positions.hidden = !before;
  if (before) {
    const after = netPositions(state);
    $('positions-rows').replaceChildren(...LOOP.map(id => el(doc, 'tr', {}, el(doc, 'td', {}, nameOf(id)),
      el(doc, 'td', {class: 'num'}, signed(before[id])), el(doc, 'td', {class: 'num'}, signed(after[id])))));
  }
}

function startOrrery(doc) {
  const $ = id => doc.getElementById(id);
  let id = 'pass', choice = defaultChoice(id), count = 0;
  const tabs = [...doc.querySelectorAll('[data-scenario]')];
  function render() {
    const scenario = SCENARIOS.find(s => s.id === id);
    const play = playScenario(id, choice, count);
    for (const t of tabs) t.setAttribute('aria-pressed', t.getAttribute('data-scenario') === id ? 'true' : 'false');
    $('scenario-say').textContent = scenario.say;
    drawSky(doc, $('sky'), play.state, scenario.title);
    renderTelemetry(doc, play.state);
    renderLedger(doc, play.state, id === 'loop' ? netPositions(playScenario(id, choice, 0).state) : null);
    $('sky-log').replaceChildren(...play.state.log.map(line => el(doc, 'li', {}, line)));
    $('latest').textContent = play.state.log.at(-1) ?? 'Press the button to begin.';
    $('step').textContent = play.next ?? 'Start this scenario again';
    $('progress').textContent = `Step ${play.count} of ${play.total}`;
  }
  function choices() {
    const scenario = SCENARIOS.find(s => s.id === id);
    const options = scenario.choice.options.map(([value, words]) => {
      const input = el(doc, 'input', {type: 'radio', name: 'vf-choice', value, checked: value === choice});
      input.checked = value === choice;
      input.addEventListener('change', () => { choice = value; count = 0; render(); });
      return el(doc, 'label', {}, input, el(doc, 'span', {}, words));
    });
    $('choice').replaceChildren(el(doc, 'legend', {}, scenario.choice.legend), ...options);
  }
  for (const t of tabs) t.addEventListener('click', () => { id = t.getAttribute('data-scenario'); choice = defaultChoice(id); count = 0; choices(); render(); });
  $('step').addEventListener('click', () => { count = playScenario(id, choice, count).next === null ? 0 : count + 1; render(); });
  $('run-all').addEventListener('click', () => { count = playScenario(id, choice, Infinity).total; render(); });
  $('reset').addEventListener('click', () => { count = 0; render(); });
  choices();
  render();
}

if (typeof document !== 'undefined' && typeof window !== 'undefined') {
  const cards = startCardCheck(document);
  startDissector(document, cards);
  startOrrery(document);
}
