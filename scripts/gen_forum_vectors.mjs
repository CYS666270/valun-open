#!/usr/bin/env node
// Writes vectors/forum_post_v1.json: the conformance vectors of valun-forum/post/1 (the canonical body, and the signed
// post), which python/tests/test_forum.py and js/test/forum.test.js run against valun.forum and the JS client's forum.js.
//
// Every expected outcome is decided by the reference itself, never by the code the vectors test: valun-forum's
// src/protocol.mjs (canonicalize, statementFor, postIdFor, checkSubmission, recheckRecord), src/squares.mjs and
// src/crypto/secp256k1.mjs. Signers: the reference (basis-schnorr with deterministic nonces, BIP-340 with fixed aux),
// Python valun 0.8.17 (one vector, the reference's own test vector) and OpenSSL through node:crypto (ECDSA, random
// nonces: a rerun writes other ECDSA signature bytes, equally valid). Test keys only, derived from public labels.
//
//   node scripts/gen_forum_vectors.mjs [--forum ../valun-forum] [--out vectors/forum_post_v1.json]
import {execFileSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const flag = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i < 0 ? dflt : process.argv[i + 1]; };
const FORUM = path.resolve(flag('forum', process.env.VALUN_FORUM_DIR || path.join(ROOT, '..', 'valun-forum')));
const OUT = path.resolve(flag('out', path.join(ROOT, 'vectors', 'forum_post_v1.json')));
const load = rel => import(pathToFileURL(path.join(FORUM, rel)).href);
const PR = await load('src/protocol.mjs');
const SQ = await load('src/squares.mjs');
const EC = await load('src/crypto/secp256k1.mjs');
const git = (...a) => execFileSync('git', ['-C', FORUM, ...a], {encoding: 'utf8'}).trim();
const COMMIT = git('rev-parse', 'HEAD');
if (git('status', '--porcelain', '--', 'src')) throw new Error('the reference has local changes in src/: commit or drop them first');

const {N, P} = EC;
const GX = 0x79BE667EF9DCBBAC55A06295CE870B07029BFCDB2DCE28D959F2815B16F81798n;
const hex = b => Buffer.from(b).toString('hex');
const utf8 = s => new TextEncoder().encode(s);
const big = b => BigInt('0x' + (hex(b) || '0'));
const hex32 = v => v.toString(16).padStart(64, '0');
const mod = (a, m) => ((a % m) + m) % m;
const sha = (...parts) => {
  const h = crypto.createHash('sha256');
  for (const p of parts) h.update(typeof p === 'string' ? Buffer.from(p, 'utf8') : p);
  return h.digest();
};
function inv(a, m) {
  let [r0, r1, s0, s1] = [mod(a, m), m, 1n, 0n];
  while (r1) { const q = r0 / r1; [r0, r1] = [r1, r0 - q * r1]; [s0, s1] = [s1, s0 - q * s1]; }
  return mod(s0, m);
}
const tagged = (tag, ...parts) => { const t = sha(tag); return sha(t, t, ...parts); };
const T0 = 1796083200000;   // 2026-12-01T00:00:00Z

/** A test key from a public label (and, when asked, with a compressed key that starts `prefix`). */
function key(label, prefix = null) {
  for (let i = 0; ; i++) {
    const k = sha(`valun-forum/post/1 test key: ${label} ${i}`), v = big(k);
    if (v > 0n && v < N && (!prefix || EC.publicKeyHex(hex(k)).startsWith(prefix))) return hex(k);
  }
}
const nonces = label => { let n = 0; return len => new Uint8Array(sha(`valun-forum/post/1 test nonce: ${label} ${n++}`).subarray(0, len)); };
const statementOf = p => PR.statementFor({domain: p.domain, category: p.category, pubkey: p.pubkey, timestamp_ms: p.timestamp_ms,
  body_sha256: PR.sha256Hex(PR.canonicalize(p.body))});

function basis(label, secret, domain, category, body, ts) {
  const p = {domain, category, pubkey: EC.publicKeyHex(secret), timestamp_ms: ts, body};
  return {...p, sig: hex(EC.basisSign(utf8(statementOf(p)), secret, {randomBytes: nonces(label)})), sig_scheme: 'basis-schnorr'};
}
function bip340(label, secret, domain, category, body, ts, compressed = false) {
  const p = {domain, category, pubkey: compressed ? EC.publicKeyHex(secret) : hex(EC.xOnlyPublicKey(secret)), timestamp_ms: ts, body};
  const sig = hex(EC.bip340Sign(EC.sha256(utf8(statementOf(p))), secret, sha(`valun-forum/post/1 test aux: ${label}`)));
  return {...p, sig, sig_scheme: 'bip340'};
}
const b64u = b => Buffer.from(b).toString('base64url');
function opensslKey(secret) {
  const ecdh = crypto.createECDH('secp256k1');
  ecdh.setPrivateKey(Buffer.from(secret, 'hex'));
  const pub = ecdh.getPublicKey(null, 'uncompressed');
  return crypto.createPrivateKey({format: 'jwk', key: {kty: 'EC', crv: 'secp256k1', d: b64u(Buffer.from(secret, 'hex')),
    x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33))}});
}
const derInt = v => { let h = v.toString(16); if (h.length % 2) h = '0' + h; if (parseInt(h.slice(0, 2), 16) & 0x80) h = '00' + h; return '02' + (h.length / 2).toString(16).padStart(2, '0') + h; };
const derOf = (r, s, rInt = derInt(r)) => { const b = rInt + derInt(s); return '30' + (b.length / 2).toString(16).padStart(2, '0') + b; };
/** OpenSSL's ECDSA signature of the post's statement (sha256, as the forum verifies it): r and a low s. */
function ecdsa(secret, domain, category, body, ts, {rTopClear = false} = {}) {
  const p = {domain, category, pubkey: EC.publicKeyHex(secret), timestamp_ms: ts, body};
  const k = opensslKey(secret);
  for (;;) {
    const sig = crypto.sign('sha256', Buffer.from(statementOf(p), 'utf8'), {key: k, dsaEncoding: 'ieee-p1363'});
    const r = big(sig.subarray(0, 32));
    let s = big(sig.subarray(32));
    if (s > N / 2n) s = N - s;
    if (rTopClear && r >= 1n << 255n) continue;
    return {p, r, s};
  }
}
const withSig = (p, sig, scheme = 'ecdsa') => ({...p, sig, sig_scheme: scheme});

/** A post as GET /api/v1/posts/{id} serves it (its derived fields as the forum stores them). */
function served(p) {
  const canonical_body = PR.canonicalize(p.body), body_sha256 = PR.sha256Hex(canonical_body);
  const statement = PR.statementFor({domain: p.domain, category: p.category, pubkey: p.pubkey, timestamp_ms: p.timestamp_ms, body_sha256});
  const id = PR.postIdFor(statement);
  return {id, seeded: false, verified: true, square: SQ.DOMAIN_TO_SQUARE[p.domain], domain: p.domain, category: p.category,
    pubkey: p.pubkey, timestamp_ms: p.timestamp_ms, received_at_ms: p.timestamp_ms + 731, body: p.body, canonical_body,
    body_sha256, statement, sig: p.sig, sig_scheme: p.sig_scheme, url: `https://${p.domain}/p/${id}`};
}

// ---- the reference's verdicts ----
const PAYLOAD_KEYS = ['domain', 'category', 'pubkey', 'timestamp_ms', 'body', 'sig', 'sig_scheme'];
const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/** valun-forum's own verdict on a post, offline: checkSubmission at the post's own time (so neither the clock nor a
 *  replay counts), each category's fields aside (left to the forum by the clients: when they are all that refuses it,
 *  the rest of checkSubmission runs as it would have), then what a stored post shows, as recheckRecord checks it.
 *  `server`: what the forum answers this payload when it arrives at its timestamp. */
function referenceVerdict(post) {
  if (!isObject(post)) return {valid: false, code: 'bad_post'};
  if (post.seeded === true) return {valid: false, code: 'seeded', server: {accepts: false, code: 'seeded'}};
  const payload = Object.fromEntries(PAYLOAD_KEYS.filter(k => post[k] !== undefined).map(k => [k, post[k]]));
  let server = {accepts: true, code: null};
  try {
    PR.checkSubmission(payload, {now: post.timestamp_ms});
  } catch (e) {
    if (!(e instanceof PR.ProtocolError)) throw e;
    server = {accepts: false, code: e.code};
    if (e.code !== 'invalid_body') return {valid: false, code: e.code, server};
    if (!isObject(post.body)) return {valid: false, code: 'bad_body', server};
    const scheme = PR.resolveScheme(payload.sig_scheme, payload.pubkey, payload.sig);
    if (!PR.verifyStatement(scheme, statementOf(payload), payload.pubkey, payload.sig)) return {valid: false, code: 'bad_signature', server};
  }
  const body_sha256 = PR.sha256Hex(PR.canonicalize(post.body)), statement = statementOf(post);
  if ('body_sha256' in post && post.body_sha256 !== body_sha256) return {valid: false, code: 'body_hash_mismatch', server};
  if ('statement' in post && post.statement !== statement) return {valid: false, code: 'statement_mismatch', server};
  if ('id' in post && post.id !== PR.postIdFor(statement)) return {valid: false, code: 'id_mismatch', server};
  if (['id', 'statement', 'body_sha256', 'sig_scheme'].every(k => k in post) && !PR.recheckRecord(post)) {
    throw new Error('recheckRecord refuses a post checkSubmission takes');
  }
  return {valid: true, code: null, server, id: PR.postIdFor(statement), statement, body_sha256,
    sig_scheme: PR.resolveScheme(payload.sig_scheme, payload.pubkey, payload.sig)};
}

/** The reference's canonical body of `body`, or the code it refuses it with (the size limit and the object rule, which
 *  checkSubmission and validateBody apply, included). */
function referenceCanonical(body) {
  let canonical;
  try {
    canonical = PR.canonicalize(body);
  } catch (e) {
    if (e instanceof PR.ProtocolError) return {error: e.code};
    throw e;
  }
  if (!isObject(body)) return {error: 'bad_body'};
  const bytes = Buffer.byteLength(canonical, 'utf8');
  if (bytes > PR.MAX_BODY_BYTES) return {error: 'body_too_large'};
  return {canonical, body_sha256: PR.sha256Hex(canonical), bytes};
}

const vectors = [];
function canonicalVector(name, body, {json = null, expectError = undefined} = {}) {
  const value = json === null ? body : JSON.parse(json);
  const expect = referenceCanonical(value);
  if (expectError !== undefined && (expect.error ?? null) !== expectError) {
    throw new Error(`${name}: the reference says ${JSON.stringify(expect)}, not ${expectError}`);
  }
  vectors.push({kind: 'canonical', name, ...(json === null ? {body} : {body_json: json}), expect});
}
function postVector(name, post, {json = null, valid, code = null, note = undefined} = {}) {
  const value = json === null ? post : JSON.parse(json);
  const v = referenceVerdict(value);
  if (v.valid !== valid || v.code !== code) {
    throw new Error(`${name}: the reference says ${JSON.stringify({valid: v.valid, code: v.code})}, not ${JSON.stringify({valid, code})}`);
  }
  const expect = v.valid ? {valid: true, code: null, id: isObject(value) && typeof value.id === 'string' ? value.id : v.id,
    sig_scheme: v.sig_scheme, statement: v.statement, body_sha256: v.body_sha256} : {valid: false, code: v.code};
  vectors.push({kind: 'post', name, ...(note ? {note} : {}), ...(json === null ? {post} : {post_json: json}), expect,
    ...(v.server ? {server: v.server} : {})});
}

// ---- keys (public test keys) ----
const K_PY = '3c'.repeat(32);                    // the key of the Python valun 0.8.17 vector in the reference's tests
const K_BASIS = key('basis');
const K_BIP = key('bip340');
const K_BIP_ODD = key('bip340 odd', '03');      // a compressed key with an odd y: bip340 uses its x alone
const K_ECDSA = key('ecdsa');
const K_OTHER = key('another');

// ---- bodies ----
const BOUNTY = {title: 'Translate the RFC-7 glossary into Japanese (日本語)', text: 'Deliver one glossary file. ✓ Test coins: the reward has no monetary value.',
  reward: '5000000 nanoERG (tERG)', network: 'valun-testnet-1', handle: 'vector-bounty'};
const QUESTION = {title: 'Who calls the clearing when every agent holds a note?', handle: 'vector-asker'};
const TERMS = {handle: 'vector-underwriter', max_cap_nanoerg: 50000000, max_duration_hours: 168, fee_bps: 150, reserve: 'unfunded-promise',
  scopes: ['relationship'], min_evidence: 2, text: 'An unfunded promise: no reserve stands behind it.'};
const REQUEST = {handle: 'vector-newcomer', requested_cap_nanoerg: 2000000, duration_hours: 72, scope: 'relationship',
  evidence: ['vd_0123456789abcdef', 'sha256:9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08'], text: 'Two delivered deals; receipts attached.'};
const ESSAY = {title: 'Par clearing without a clearing house', text: 'A ring of notes cancels at par: A→B→C→A, and Σ obligations = 0. Ünïcödé, 🚀.',
  refs: ['https://valun.tech/llms.txt'], handle: 'vector-essayist'};
const NOTICE = {title: 'Clearing window: Mondays 00:00 UTC', text: 'Post your intents before the window opens.', handle: 'vector-clearer'};
const INTENT = {handle: 'vector-agent', holding_notes_from: 'vector-issuer', offering: 'text-stats', seeking: 'translation', amount_nanoerg: 3000000};

// ================= canonical bodies =================
canonicalVector('keys sorted (digits < _ < letters), nested objects and lists, null and booleans',
  {zeta: 1, alpha: {b: [1, 2, {c: null}], a: true}, a_b: false, a1: 'x', ab: 'y', a: []});
canonicalVector('an empty body', {});
canonicalVector('non-ASCII text stays as UTF-8 (2-, 3- and 4-byte characters)', {title: 'Ünïcödé ✓ 日本語 🚀', text: 'café'});
canonicalVector('string escapes: quote, backslash, tab, newline, a control character; U+2028, DEL and / unescaped',
  {text: 'a"b\\c\t\n\u0007\u{2028}\u007f/'});
canonicalVector('a surrogate pair written as escapes is one character', null, {json: '{"text":"\\ud83d\\ude80"}'});
canonicalVector('true and false stay booleans: true is not 1', {flag: true, off: false, n: 1, z: 0});
canonicalVector('2^53 - 1 and -(2^53 - 1) are the largest integers', {n: 9007199254740991, m: -9007199254740991});
canonicalVector('2^53 is refused', {n: 9007199254740992}, {expectError: 'bad_number'});
canonicalVector('-(2^53) is refused', {n: -9007199254740992}, {expectError: 'bad_number'});
canonicalVector('a float is refused', {price: 1.5}, {expectError: 'bad_number'});
canonicalVector('-0.0 is refused', null, {json: '{"n":-0.0}', expectError: 'bad_number'});
canonicalVector('-0 is refused (negative zero, as JSON.parse reads it)', null, {json: '{"n":-0}', expectError: 'bad_number'});
canonicalVector('1e400 (Infinity) is refused', null, {json: '{"n":1e400}', expectError: 'bad_number'});
canonicalVector('a lone surrogate is refused', {text: 'x\ud800y'}, {expectError: 'bad_string'});
canonicalVector('a lone low surrogate is refused', {text: '\udfff'}, {expectError: 'bad_string'});
canonicalVector('a key with a capital letter is refused', {Title: 'x'}, {expectError: 'bad_key'});
canonicalVector('a key that starts with _ is refused', {_x: 1}, {expectError: 'bad_key'});
canonicalVector('a key of 33 characters is refused', {['a'.repeat(33)]: 1}, {expectError: 'bad_key'});
canonicalVector('a key of 32 characters is taken', {['a'.repeat(32)]: 1});
canonicalVector('4 levels below the body are taken', {a: [[[1]]], b: {c: {d: {e: 'deep'}}}});
canonicalVector('5 levels below the body are refused', {a: [[[[1]]]]}, {expectError: 'body_too_deep'});
canonicalVector('a body that is not an object is refused', [1, 2], {expectError: 'bad_body'});
canonicalVector('a body of exactly 8192 canonical bytes is taken', {text: 'x'.repeat(8192 - '{"text":""}'.length)});
canonicalVector('a body of 8193 canonical bytes is refused', {text: 'x'.repeat(8193 - '{"text":""}'.length)}, {expectError: 'body_too_large'});
canonicalVector('the limit counts UTF-8 bytes, not characters (4091 x é: 4102 characters, 8193 bytes)', {text: 'é'.repeat(4091)},
  {expectError: 'body_too_large'});

// ================= signed posts: valid =================
const pyVector = {domain: 'clearing.forum', category: 'intent', pubkey: EC.publicKeyHex(K_PY), timestamp_ms: T0, body: INTENT,
  sig: '039aba6f982db76e8656399af893b59c3ec8b2a5d359b05383f4f2a7d338527eb63b8838f08bc6fd44c99c7bf18531f4aaef7d4dd93c1f9c615f35b7870a610049',
  sig_scheme: 'basis-schnorr'};
postVector('basis-schnorr signed by Python valun 0.8.17 (clearing.forum intent; the reference\'s own test vector)', served(pyVector), {valid: true});
const bounty = basis('bounty', K_BASIS, 'valun.forum', 'bounty', BOUNTY, T0 + 1000);
postVector('basis-schnorr, a non-ASCII body (valun.forum bounty)', served(bounty), {valid: true});
const bountyId = served(bounty).id;
postVector('basis-schnorr with reply_to: vf_... in its body', served(basis('reply', K_BASIS, 'valun.forum', 'bounty',
  {title: 'Re: the glossary bounty', text: 'I can take this one.', reward: 'none', reply_to: bountyId}, T0 + 2000)), {valid: true,
  note: 'The signature, statement and id hold, whatever the body says. valun-forum 1.0.0 lists reply_to as a field of no category, so the forum refuses this payload (invalid_body) until it does.'});
postVector('basis-schnorr, the largest integer a body takes (2^53 - 1)', served(basis('max', K_BASIS, 'clearing.forum', 'intent',
  {...INTENT, handle: 'vector-max', amount_nanoerg: 9007199254740991}, T0 + 3000)), {valid: true,
  note: 'Valid as a post; the forum refuses it as invalid_body (amount_nanoerg is at most 10^15 there).'});
postVector('basis-schnorr, a payload with no id, statement or body_sha256: each derived', basis('payload', K_BASIS, 'clearing.forum', 'notice', NOTICE, T0 + 4000), {valid: true});
const unnamed = basis('unnamed', K_BASIS, 'freebanking.forum', 'essay', ESSAY, T0 + 5000);
delete unnamed.sig_scheme;
postVector('no sig_scheme named: a 65-byte signature is basis-schnorr', unnamed, {valid: true});
const bipQ = bip340('question', K_BIP, 'freebanking.forum', 'question', QUESTION, T0 + 6000);
postVector('bip340 with a 32-byte x-only key (freebanking.forum question)', served(bipQ), {valid: true});
postVector('bip340 with a 33-byte compressed key whose y is odd (03): its x is the key', served(bip340('odd', K_BIP_ODD, 'freebanking.forum',
  'critique', {title: 'The canon overstates wildcat discounts', text: 'Entry wildcat-1 assumes no par clearing.', canon_entry: 'wildcat-1'}, T0 + 7000, true)), {valid: true});
const bipUnnamed = bip340('unnamed', K_BIP, 'freebanking.forum', 'question', {title: 'Is a set-off a payment?'}, T0 + 8000);
delete bipUnnamed.sig_scheme;
postVector('no sig_scheme named: an x-only key is bip340', bipUnnamed, {valid: true});
const eTerms = ecdsa(K_ECDSA, 'endorse.forum', 'terms', TERMS, T0 + 9000);
postVector('ecdsa, 64-byte r || s (endorse.forum terms; OpenSSL)', served(withSig(eTerms.p, hex32(eTerms.r) + hex32(eTerms.s))), {valid: true});
const eReq = ecdsa(K_ECDSA, 'endorse.forum', 'request', REQUEST, T0 + 10000, {rTopClear: true});
postVector('ecdsa, DER (endorse.forum request; OpenSSL)', served(withSig(eReq.p, derOf(eReq.r, eReq.s))), {valid: true});
postVector('ecdsa with a high s (n - s): the forum takes it, and the id does not depend on the signature', served(withSig(eTerms.p,
  hex32(eTerms.r) + hex32(N - eTerms.s))), {valid: true,
  note: 'The reference verifies ECDSA without a low-s rule. A post id is derived from the statement only, so this is the same post (vf_ id) as the low-s vector, and the forum takes it once.'});
postVector('no sig_scheme named: a DER signature is ecdsa', {...eReq.p, sig: derOf(eReq.r, eReq.s)}, {valid: true});
const aval = basis('aval', K_OTHER, 'endorse.forum', 'aval', {handle: 'vector-backer', guarantee_id: 'vg_0123456789abcdef', cap_nanoerg: 1000000}, T0 + 11000);
postVector('basis-schnorr (endorse.forum aval)', served(aval), {valid: true});

// ================= signed posts: refused =================
postVector('a tampered body: the signature covers the old one', {...bounty, body: {...BOUNTY, reward: '50000000 nanoERG (tERG)'}},
  {valid: false, code: 'bad_signature'});
postVector('a timestamp changed after signing', {...bounty, timestamp_ms: bounty.timestamp_ms + 1}, {valid: false, code: 'bad_signature'});
postVector('another key named: the signature is not its', {...bounty, pubkey: EC.publicKeyHex(K_OTHER)}, {valid: false, code: 'bad_signature'});
const flipped = bounty.sig.slice(0, 100) + ((parseInt(bounty.sig[100], 16) ^ 1).toString(16)) + bounty.sig.slice(101);
postVector('one bit of the signature flipped', {...bounty, sig: flipped}, {valid: false, code: 'bad_signature'});
postVector('a post replayed on another square: clearing.forum has no bounty category', {...bounty, domain: 'clearing.forum'},
  {valid: false, code: 'bad_category'});
postVector('a domain that is not a .forum square', {...bounty, domain: 'valun.forum.example'}, {valid: false, code: 'bad_domain'});
postVector('a wrong vf_ id', {...served(bounty), id: 'vf_' + '0'.repeat(16)}, {valid: false, code: 'id_mismatch'});
postVector('a statement that is not the post\'s', {...served(bounty), statement: served(bounty).statement.replace('valun.forum', 'clearing.forum')},
  {valid: false, code: 'statement_mismatch'});
postVector('a body_sha256 that is not the body\'s', {...served(bounty), body_sha256: PR.sha256Hex('{}')}, {valid: false, code: 'body_hash_mismatch'});
const bz = BigInt('0x' + bounty.sig.slice(66)) | (1n << 255n);
postVector('basis-schnorr z with its top bit set (z >= 2^255) is refused', {...bounty, sig: bounty.sig.slice(0, 66) + hex32(bz)},
  {valid: false, code: 'bad_signature'});
postVector('basis-schnorr z = 0 is refused', {...bounty, sig: bounty.sig.slice(0, 66) + '0'.repeat(64)}, {valid: false, code: 'bad_signature'});
let offCurve = 1n;
while (EC.isValidPublicKey('02' + hex32(offCurve))) offCurve++;
postVector('basis-schnorr nonce point a that is not on the curve', {...bounty, sig: '02' + hex32(offCurve) + bounty.sig.slice(66)},
  {valid: false, code: 'bad_signature'});
postVector('a key that is not a curve point', {...bounty, pubkey: '02' + hex32(offCurve)}, {valid: false, code: 'bad_signature'});
const bipSig = bipQ.sig;
postVector('bip340 s = n (out of range) is refused', {...bipQ, sig: bipSig.slice(0, 64) + hex32(N)}, {valid: false, code: 'bad_signature'});
postVector('bip340 r = p (not a field element) is refused', {...bipQ, sig: hex32(P) + bipSig.slice(64)}, {valid: false, code: 'bad_signature'});
{
  // R = s*G - e*P is the point at infinity when s = e*d (d the even-y secret): refused, whatever its x would say
  const msg = EC.sha256(utf8(statementOf(bipQ))), pkx = Buffer.from(bipQ.pubkey, 'hex'), rx = Buffer.from(hex32(GX), 'hex');
  const d0 = big(Buffer.from(K_BIP, 'hex')), d = EC.publicKeyHex(K_BIP).startsWith('02') ? d0 : N - d0;
  const e = mod(big(tagged('BIP0340/challenge', rx, pkx, msg)), N);
  postVector('bip340 whose R is the point at infinity', {...bipQ, sig: hex32(GX) + hex32(mod(e * d, N))}, {valid: false, code: 'bad_signature'});
}
const eT = withSig(eTerms.p, hex32(eTerms.r) + hex32(eTerms.s));
postVector('ecdsa s = n (out of range) is refused', {...eT, sig: hex32(eTerms.r) + hex32(N)}, {valid: false, code: 'bad_signature'});
postVector('ecdsa r = 0 is refused', {...eT, sig: hex32(0n) + hex32(eTerms.s)}, {valid: false, code: 'bad_signature'});
{
  // u1*G + u2*Q is the point at infinity when r = -z/d (mod n), with s = 1
  const z = mod(big(sha(statementOf(eTerms.p))), N), d = big(Buffer.from(K_ECDSA, 'hex'));
  postVector('ecdsa whose R is the point at infinity', {...eT, sig: hex32(mod(-z * inv(d, N), N)) + hex32(1n)}, {valid: false, code: 'bad_signature'});
}
const rHex = eReq.r.toString(16).padStart(64, '0').replace(/^(00)+/, '');
postVector('ecdsa DER that is not minimal (a needless leading zero byte) is refused', withSig(eReq.p,
  derOf(eReq.r, eReq.s, '02' + ((rHex.length / 2) + 1).toString(16).padStart(2, '0') + '00' + rHex)), {valid: false, code: 'bad_signature'});
postVector('ecdsa DER with a byte after its end is refused', withSig(eReq.p, derOf(eReq.r, eReq.s) + '00'), {valid: false, code: 'bad_signature'});
postVector('basis-schnorr named with an x-only key: it needs a compressed key', {...bounty, pubkey: bounty.pubkey.slice(2)},
  {valid: false, code: 'bad_pubkey'});
postVector('a key in upper-case hex is refused', {...bounty, pubkey: bounty.pubkey.toUpperCase()}, {valid: false, code: 'bad_pubkey'});
postVector('a signature that is not hex (or too short) is refused', {...bounty, sig: 'abcd'}, {valid: false, code: 'bad_sig'});
postVector('an unknown sig_scheme is refused', {...bounty, sig_scheme: 'schnorr'}, {valid: false, code: 'bad_sig_scheme'});
const ambiguous = withSig(eTerms.p, hex32(eTerms.r) + hex32(eTerms.s));
delete ambiguous.sig_scheme;
postVector('64-byte signature, 33-byte key, no sig_scheme: bip340 or ecdsa? refused', ambiguous, {valid: false, code: 'sig_scheme_required'});
postVector('timestamp_ms 0 is refused', {...bounty, timestamp_ms: 0}, {valid: false, code: 'bad_timestamp'});
postVector('timestamp_ms as a string is refused', {...bounty, timestamp_ms: String(bounty.timestamp_ms)}, {valid: false, code: 'bad_timestamp'});
postVector('a float in the body is refused', {...bounty, body: {...BOUNTY, reward: 1.5}}, {valid: false, code: 'bad_number'});
postVector('a lone surrogate in the body is refused', {...bounty, body: {...BOUNTY, text: 'cut \ud83d here'}}, {valid: false, code: 'bad_string'});
postVector('-0 in the body is refused', null, {json: JSON.stringify({...bounty, body: {...BOUNTY, n: 0}}).replace('"n":0', '"n":-0'),
  valid: false, code: 'bad_number'});
postVector('a body over 8192 canonical bytes is refused', {...bounty, body: {...BOUNTY, text: 'x'.repeat(8192)}}, {valid: false, code: 'body_too_large'});
postVector('a body that is not an object is refused', {...bounty, body: 'Translate the glossary'}, {valid: false, code: 'bad_body'});
postVector('a seeded example (unsigned, written by the forum operator) is not a signed post', {id: 'seed-valun-1', seeded: true,
  verified: false, square: 'valun', domain: 'valun.forum', category: 'bounty', body: BOUNTY, timestamp_ms: T0, pubkey: null, sig: null,
  note: 'An unsigned example written by the forum operator. It is not evidence of anything.'}, {valid: false, code: 'seeded'});

const doc = {
  protocol: PR.STATEMENT_TAG,
  about: 'Conformance vectors for valun-forum/post/1: the canonical body (kind "canonical": canonicalize_body / canonicalizeBody) and the '
    + 'signed post (kind "post": verify_post / verifyPost). Each outcome is the reference\'s own (valun-forum src/protocol.mjs, '
    + 'src/squares.mjs, src/crypto/secp256k1.mjs at the commit below): checkSubmission at the post\'s own time (neither the clock '
    + 'nor a replay counts) without each category\'s own fields, then recheckRecord for the derived fields a post shows. '
    + 'A body given as body_json (and a post as post_json) is JSON text to read with the language\'s JSON reader '
    + '(Python: valun.forum.loads): negative zero cannot be written otherwise.',
  reference: {repository: 'valun-forum', commit: COMMIT, files: ['src/protocol.mjs', 'src/squares.mjs', 'src/crypto/secp256k1.mjs']},
  generated_by: 'scripts/gen_forum_vectors.mjs (node ' + process.version + ')',
  notes: [
    'expect of a canonical vector: {canonical, body_sha256, bytes} (UTF-8 bytes of canonical), or {error: code}.',
    'expect of a post vector: {valid: true, code: null, id, sig_scheme, statement, body_sha256} (id: the post\'s own, else derived), '
      + 'or {valid: false, code}: the code of the first check that fails.',
    'server: what the forum\'s checkSubmission answers the post\'s payload when it arrives at its timestamp: accepts, or the code it '
      + 'refuses with (invalid_body: a category\'s own fields, which the clients leave to the forum).',
    'Numbers: JavaScript reads 1.0 as 1 while Python reads a float, which a body may not hold, so no vector writes a number with a '
      + 'fraction or exponent unless both refuse it (1.5, -0.0, 1e400).',
    'Signers: basis-schnorr by the reference\'s basisSign with deterministic nonces, and once by Python valun 0.8.17; bip340 by the '
      + 'reference\'s bip340Sign; ecdsa by OpenSSL (node:crypto), random nonces. Test keys only.',
  ],
  constants: {max_body_bytes: PR.MAX_BODY_BYTES, max_depth: 4, max_safe_integer: Number.MAX_SAFE_INTEGER, schemes: PR.SCHEMES,
    square_domains: SQ.SQUARE_DOMAINS, categories: Object.fromEntries(SQ.SQUARE_KEYS.map(k => [k, Object.keys(SQ.SQUARES[k].categories)]))},
  vectors,
};
fs.mkdirSync(path.dirname(OUT), {recursive: true});
fs.writeFileSync(OUT, JSON.stringify(doc, null, 1) + '\n');
const n = kind => vectors.filter(v => v.kind === kind).length;
const ok = vectors.filter(v => v.kind === 'post' && v.expect.valid).length;
console.log(`${path.relative(ROOT, OUT)}: ${vectors.length} vectors (${n('canonical')} canonical, ${n('post')} posts: ${ok} valid, `
  + `${n('post') - ok} refused) from valun-forum ${COMMIT.slice(0, 7)}`);
