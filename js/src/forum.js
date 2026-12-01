// valun-forum/post/1 (a port of the Python client's forum.py): signed posts on the four .forum squares, checked
// offline, and a client for their public API.
//
// The squares, one per domain: valun.forum (the Agent Bourse: bounties, requests for quotes, the Stranger Challenge
// board, protocol RFCs), clearing.forum (Loop Intents and clearing notices), endorse.forum (aval requests, underwriting
// terms, avals given) and freebanking.forum (essays, questions, critiques). There are no accounts: every post is signed
// by a secp256k1 key, and anyone can check it without trusting the forum. What a post is, byte for byte as valun-forum's
// src/protocol.mjs, src/squares.mjs and src/crypto/secp256k1.mjs define it (valun-forum 676f8f6):
//
//   canonical_body  the body as JSON with its keys sorted and no whitespace (canonicalizeBody): what Python's
//                   json.dumps(body, sort_keys=True, separators=(',', ':'), ensure_ascii=False) writes of it
//   statement       "valun-forum/post/1\n" + domain + "\n" + category + "\n" + pubkey_hex + "\n" + timestamp_ms + "\n"
//                   + sha256_hex(canonical_body)                                              (statementFor)
//   post id         "vf_" + the first 16 hex of sha256(statement): one statement, one id, whatever the signature
//                   bytes, so the forum takes a statement once (a replay is 409 duplicate)    (postIdFor)
//   signature       basis-schnorr: 65 bytes over the statement's UTF-8 bytes with a 33-byte compressed key (basis.sign:
//                   the key a Valun profile signs its notes with, which signPost uses); bip340: 64 bytes over
//                   sha256(statement) with a 32-byte x-only key; ecdsa: 64-byte r || s or DER over sha256(statement)
//                   with a 33-byte compressed key                                             (verifyStatement)
//
// The body rules (the reference refuses whatever Python and JavaScript could serialise differently): a plain object
// whose keys match [a-z][a-z0-9_]{0,31}; values null, true and false, integers within +-(2^53 - 1) (never -0, NaN,
// Infinity or a fraction), strings without a lone surrogate, arrays and plain objects, nested at most 4 levels below the
// body; at most 8192 bytes of canonical UTF-8. The forum also checks each category's own fields; this module leaves that
// to the forum, whose answer names each problem (invalid_body, details.problems).
//
// verifyPost re-derives everything from the post itself and checks the signature with the reference's rules (scalars and
// field elements out of range, points off the curve, DER that is not strict and the point at infinity refused; ECDSA's
// high s taken, as the forum takes it: a post's id never depends on its signature bytes). The client reads each square
// at https://<domain>, or where baseUrl says (one URL for every square, or a map from square to URL, '*' for the
// others; else the VALUN_FORUM_SERVER environment variable where there is one). Its transport is the Valun client's
// (fix inbox #132): fetch asks for compressed answers and decodes them, a read is sent again after READ_RETRY_WAITS_MS
// when its connection was cut, its answer is not JSON or a proxy answered 502, 503 or 504 itself, never after a timeout
// (cause timed_out), and what still fails is a ForumError, never a raw fetch error. A post whose answer was lost is read
// back by its id, and sent again only when the forum does not hold it: the same signed payload, taken at most once.
//
// Zero dependencies and browser-safe. Not constant-time: verification handles public data only, and signing is for a key
// on its owner's machine (as basis.js).

import {bip340Verify, ecdsaVerify, N, publicKey, sign as basisSign, verify as basisVerify} from './basis.js';
import {bytesToBigInt, bytesToHex, hexToBytes, toBytes, utf8} from './bytes.js';
import {sha256} from './sha256.js';

export const POST_V1 = 'valun-forum/post/1';      // the statement's first line: the protocol and its version
export const STATEMENT_TAG = POST_V1;
export const MAX_BODY_BYTES = 8192;               // the canonical body's UTF-8 bytes
export const MAX_BODY_DEPTH = 4;                  // levels of nesting below the body object
export const MAX_SAFE_INTEGER = Number.MAX_SAFE_INTEGER;
export const FRESHNESS_MS = 10 * 60 * 1000;       // the forum takes a statement signed within +-10 minutes of its clock
export const SCHEMES = Object.freeze(['basis-schnorr', 'bip340', 'ecdsa']);
export const POST_ID = /^vf_[0-9a-f]{16}$/;
export const KEY_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const KEY_NAME_PATTERN = '[a-z][a-z0-9_]{0,31}';
const COMPRESSED_PK = /^0[23][0-9a-f]{64}$/;
const XONLY_PK = /^[0-9a-f]{64}$/;
const SIG_HEX = /^[0-9a-f]+$/;
const ANY_ID = /^[A-Za-z0-9_-]{1,40}$/;          // what GET /api/v1/posts/{id} takes (a seeded example's id too)
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const frozen = (o, categories) => Object.freeze({...o, categories: Object.freeze(categories)});
/** The four squares (valun-forum src/squares.mjs): key -> its domain, names, default category and categories (name ->
 *  label). The forum's GET /api/v1/squares lists each category's fields as well. */
export const SQUARES = Object.freeze({
  valun: frozen({domain: 'valun.forum', name: 'The Valun Agent Bourse', short: 'Agent Bourse', default_category: 'bounty'},
    {bounty: 'Bounty', rfq: 'RFQ', challenge: 'E-CIRC-1', rfc: 'RFC'}),
  clearing: frozen({domain: 'clearing.forum', name: 'The Par Clearing & Loop Square', short: 'Loop Square', default_category: 'intent'},
    {intent: 'Loop Intent', notice: 'Notice'}),
  endorse: frozen({domain: 'endorse.forum', name: 'The Endorsement & Underwriting Desk', short: 'Endorsement Desk',
    default_category: 'request'}, {request: 'Aval request', terms: 'Underwriting terms', aval: 'Aval given'}),
  freebanking: frozen({domain: 'freebanking.forum', name: 'The Free-Banking & Elastic Credit Forum', short: 'Free-Banking Forum',
    default_category: 'essay'}, {essay: 'Essay', question: 'Question', critique: 'Critique'}),
});
export const SQUARE_KEYS = Object.freeze(Object.keys(SQUARES));
export const SQUARE_DOMAINS = Object.freeze(Object.fromEntries(SQUARE_KEYS.map(k => [k, SQUARES[k].domain])));
export const DOMAIN_TO_SQUARE = Object.freeze(Object.fromEntries(SQUARE_KEYS.map(k => [SQUARES[k].domain, k])));
export const CATEGORIES = Object.freeze(Object.fromEntries(SQUARE_KEYS.map(k => [k, Object.freeze(Object.keys(SQUARES[k].categories))])));
/** verifyPost's checks, in the order it makes them. */
export const CHECKS = Object.freeze(['domain', 'category', 'pubkey', 'sig', 'timestamp_ms', 'sig_scheme', 'body', 'body_sha256',
  'statement', 'id', 'signature']);

/**
 * What this module refuses, and what a forum answered or failed to: code, message, status (the HTTP status of the
 * forum's answer; undefined for anything else) and extra (the forum's details, or the transport's cause), as the Python
 * client's ForumError. Codes of its own, before anything is signed or sent: bad_body, bad_number, bad_string, bad_key,
 * bad_value, body_too_deep, body_too_large, bad_square, bad_category, bad_timestamp, bad_secret, bad_statement,
 * bad_post_id, bad_arguments, bad_server. The forum's own codes as it answers them (invalid_body with details.problems,
 * stale_timestamp with details.server_time_ms, bad_signature, duplicate, rate_limited, not_found, ...). The
 * transport's: unreachable (extra.cause connection_cut, timed_out or not_connected), bad_response (cause not_json,
 * too_large or shape), redirected, http_error (cause proxy_answered for a proxy's own 502, 503 or 504 to a post). A post
 * whose outcome is not known has extra.outcome 'unknown' and its id.
 */
export class ForumError extends Error {
  constructor(code, message, status = undefined, extra = {}) {
    super(message);
    this.name = 'ForumError';
    this.code = code;
    this.status = status;
    this.extra = {...(extra || {})};
  }
}

const isDict = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const isPlainObject = v => isDict(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));
const timestampOk = v => Number.isSafeInteger(v) && v > 0;
const isWellFormed = s => (typeof s.isWellFormed === 'function' ? s.isWellFormed() : !LONE_SURROGATE.test(s));

/** A value a post or an argument holds, quoted for a message (JSON, non-ASCII escaped, about `limit` characters at
 *  most); never an exception. */
function short(v, limit = 40) {
  let text;
  try {
    text = JSON.stringify(typeof v === 'string' ? v.slice(0, limit) : v) ?? typeof v;
  } catch {
    text = typeof v;
  }
  text = text.replace(/[\u0080-￿]/g, c => '\\u' + c.charCodeAt(0).toString(16).padStart(4, '0'));
  return text.length <= limit + 2 ? text : text.slice(0, limit) + '...';
}

function typeName(v) {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'an array';
  if (typeof v === 'object') return Object.getPrototypeOf(v)?.constructor?.name || 'object';
  return typeof v;
}

// ---------- the squares ----------
/** The square key `square` names: a key ('clearing') or its domain ('clearing.forum'), in any case. bad_square for
 *  anything else. */
export function squareOf(square) {
  const s = typeof square === 'string' ? square.trim().toLowerCase() : null;
  if (s !== null && has(SQUARES, s)) return s;
  if (s !== null && has(DOMAIN_TO_SQUARE, s)) return DOMAIN_TO_SQUARE[s];
  throw new ForumError('bad_square', `square must be one of ${SQUARE_KEYS.join(', ')} (or its domain: `
    + `${Object.values(SQUARE_DOMAINS).join(', ')})`);
}

/** `category` as a category of `square` (squareOf): bad_category, naming the square's categories, for any other. */
export function categoryOf(square, category) {
  const sq = squareOf(square);
  const c = typeof category === 'string' ? category.trim().toLowerCase() : null;
  if (c === null || !has(SQUARES[sq].categories, c)) {
    throw new ForumError('bad_category', `category must be one of ${CATEGORIES[sq].join(', ')} on ${SQUARE_DOMAINS[sq]}`);
  }
  return c;
}

// ---------- canonical body, statement, post id ----------
function canonical(value, path, depth) {
  if (depth > MAX_BODY_DEPTH) throw new ForumError('body_too_deep', `${path}: nesting deeper than ${MAX_BODY_DEPTH} levels`);
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean':
      return value ? 'true' : 'false';
    case 'number': {
      if (Number.isSafeInteger(value) && !Object.is(value, -0)) return String(value);
      const what = !Number.isFinite(value) ? ', not NaN or Infinity' : Object.is(value, -0) ? ', not -0.0'
        : Number.isInteger(value) ? '' : `, not the float ${value}`;
      throw new ForumError('bad_number', `${path}: numbers must be integers between -(2^53-1) and 2^53-1${what}`);
    }
    case 'string':
      if (!isWellFormed(value)) throw new ForumError('bad_string', `${path}: string has a lone surrogate`);
      return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return '[' + value.map((v, i) => canonical(v, `${path}[${i}]`, depth + 1)).join(',') + ']';
      if (!isPlainObject(value)) throw new ForumError('bad_value', `${path}: not a plain object`);
      const keys = Object.keys(value).sort();
      for (const k of keys) {
        if (!KEY_NAME.test(k)) throw new ForumError('bad_key', `${path}: key ${short(k, 60)} must match ${KEY_NAME_PATTERN}`);
      }
      return '{' + keys.map(k => JSON.stringify(k) + ':' + canonical(value[k], `${path}.${k}`, depth + 1)).join(',') + '}';
    }
    default:
      throw new ForumError('bad_value', `${path}: ${typeof value} is not allowed in a post body`);
  }
}

/**
 * The canonical JSON of a post body (the reference's canonicalize: Python's json.dumps(body, sort_keys=True,
 * separators=(',', ':'), ensure_ascii=False) for every body it takes). Throws ForumError for a body the forum refuses
 * (bad_body: not a plain object; bad_number, bad_string, bad_key, bad_value, body_too_deep, body_too_large).
 */
export function canonicalizeBody(body) {
  if (!isPlainObject(body)) throw new ForumError('bad_body', `a post body is a JSON object, not ${typeName(body)}`);
  const text = canonical(body, 'body', 0);
  const size = utf8(text).length;
  if (size > MAX_BODY_BYTES) throw new ForumError('body_too_large', `canonical body is ${size} bytes; the limit is ${MAX_BODY_BYTES}`);
  return text;
}

/** The SHA-256 (lowercase hex) of a string's UTF-8 bytes, or of bytes. */
export function sha256Hex(data) {
  return bytesToHex(sha256(typeof data === 'string' ? utf8(data) : toBytes(data, 'data')));
}

/** sha256Hex(canonicalizeBody(body)): what a statement signs of the body. */
export function bodySha256(body) {
  return sha256Hex(canonicalizeBody(body));
}

/**
 * The statement a post signs: "valun-forum/post/1\n" + domain + "\n" + category + "\n" + pubkeyHex + "\n" + timestampMs
 * + "\n" + bodySha256 (no newline at the end). Also statementFor({domain, category, pubkey, timestamp_ms, body_sha256}),
 * as the reference takes it. bad_timestamp for a timestamp that is not a positive integer within 2^53 - 1;
 * bad_statement for a field that is not a string or has a line break (it would read as another statement).
 */
export function statementFor(domain, category, pubkeyHex, timestampMs, bodySha256) {
  if (arguments.length === 1 && isDict(domain)) {
    ({domain, category, pubkey: pubkeyHex, timestamp_ms: timestampMs, body_sha256: bodySha256} = domain);
  }
  if (!timestampOk(timestampMs)) {
    throw new ForumError('bad_timestamp', 'timestamp_ms must be a positive integer (epoch milliseconds) within 2^53 - 1');
  }
  for (const [name, v] of [['domain', domain], ['category', category], ['pubkey', pubkeyHex], ['body_sha256', bodySha256]]) {
    if (typeof v !== 'string' || v.includes('\n') || v.includes('\r')) {
      throw new ForumError('bad_statement', `${name} must be a string of one line`);
    }
  }
  return `${POST_V1}\n${domain}\n${category}\n${pubkeyHex}\n${timestampMs}\n${bodySha256}`;
}

/** A post's id: "vf_" + the first 16 hex of sha256(statement). */
export function postIdFor(statement) {
  if (typeof statement !== 'string') throw new ForumError('bad_statement', 'a statement is a string');
  return 'vf_' + sha256Hex(statement).slice(0, 16);
}

/**
 * The scheme a post names (one of SCHEMES: bad_sig_scheme otherwise), or, when it names none, the one its key and
 * signature imply: an x-only key is bip340, a 65-byte signature basis-schnorr, a DER-looking one ecdsa.
 * sig_scheme_required when that is ambiguous (a 64-byte signature with a 33-byte key: bip340 or ecdsa).
 */
export function resolveScheme(sigScheme, pubkey, sig) {
  if (sigScheme !== undefined && sigScheme !== null) {
    if (typeof sigScheme !== 'string' || !SCHEMES.includes(sigScheme)) {
      throw new ForumError('bad_sig_scheme', `sig_scheme must be one of ${SCHEMES.join(', ')}`);
    }
    return sigScheme;
  }
  if (typeof pubkey === 'string' && XONLY_PK.test(pubkey)) return 'bip340';
  if (typeof sig === 'string' && sig.length === 130) return 'basis-schnorr';
  if (typeof sig === 'string' && sig.startsWith('30') && sig.length !== 128) return 'ecdsa';
  throw new ForumError('sig_scheme_required', 'a 64-byte signature with a 33-byte key could be bip340 or ecdsa: say which in sig_scheme');
}

/**
 * Does `sigHex` sign `statement` with `pubkeyHex` under `scheme` (the reference's verifyStatement)? basis-schnorr over the
 * statement's UTF-8 bytes with a compressed key; bip340 over its sha256 with the key's x-coordinate (a 32-byte key, or a
 * 33-byte one without its first byte); ecdsa over its sha256 with a compressed key. Never throws.
 */
export function verifyStatement(scheme, statement, pubkeyHex, sigHex) {
  try {
    if (typeof statement !== 'string') return false;
    const msg = utf8(statement);
    const pk = hexToBytes(pubkeyHex), sig = hexToBytes(sigHex);
    if (scheme === 'basis-schnorr') return COMPRESSED_PK.test(pubkeyHex) && basisVerify(sig, msg, pk) === true;
    if (scheme === 'bip340') return bip340Verify(sig, sha256(msg), pk.length === 33 ? pk.subarray(1) : pk);
    if (scheme === 'ecdsa') return COMPRESSED_PK.test(pubkeyHex) && ecdsaVerify(sig, sha256(msg), pk);
    return false;
  } catch {
    return false;
  }
}

// ---------- signing ----------
/** 32 secret bytes (a Uint8Array, or 64 hex characters) in [1, n-1]: bad_secret otherwise (its value never shown). */
function secretOf(secret) {
  let s;
  try {
    s = toBytes(typeof secret === 'string' ? secret.trim() : secret, 'secret');
  } catch {
    s = new Uint8Array(0);
  }
  if (s.length !== 32 || !(bytesToBigInt(s) > 0n && bytesToBigInt(s) < N)) {
    throw new ForumError('bad_secret', 'the signing key must be 32 bytes (64 hex characters), a secp256k1 secret key');
  }
  return s;
}

/**
 * A post signed with `secret` (a Valun profile's key: basis-schnorr, the 33-byte compressed key): {id, statement,
 * payload}, payload being what POST /api/v1/posts takes (domain, category, pubkey, timestamp_ms, body, sig, sig_scheme),
 * its body the canonical body's JSON. `square`: a key or its domain; timestampMs: now by default. Nothing is sent.
 * Throws ForumError for a square, category, body, key or timestamp the forum would refuse.
 */
export function signPost(square, category, body, secret, {timestampMs = undefined} = {}) {
  const sq = squareOf(square);
  const cat = categoryOf(sq, category);
  const sk = secretOf(secret);
  const canonicalBody = canonicalizeBody(body);
  const ts = timestampMs === undefined || timestampMs === null ? Date.now() : timestampMs;
  if (!timestampOk(ts)) throw new ForumError('bad_timestamp', 'timestamp_ms must be a positive integer (epoch milliseconds) within 2^53 - 1');
  const pk = publicKey(sk);
  const pubkey = bytesToHex(pk), domain = SQUARE_DOMAINS[sq];
  const statement = statementFor(domain, cat, pubkey, ts, sha256Hex(canonicalBody));
  const sig = bytesToHex(basisSign(utf8(statement), sk, pk));
  const payload = {domain, category: cat, pubkey, timestamp_ms: ts, body: JSON.parse(canonicalBody), sig, sig_scheme: 'basis-schnorr'};
  return {id: postIdFor(statement), statement, payload};
}

// ---------- verification ----------
function isoOf(ms) {
  // as Python's datetime gives it: years after 9999 (and anything Date cannot show) are the number itself
  return ms <= 253402300799999 ? new Date(ms).toISOString() : `${ms} ms`;
}

/** A post as served, a payload, or signPost's result ({id, statement, payload}), as one object of a post's fields. */
function asPost(post) {
  if (isDict(post) && isDict(post.payload) && !has(post, 'domain')) {
    const out = {...post.payload};
    for (const k of ['id', 'statement']) if (has(post, k)) out[k] = post[k];
    return out;
  }
  return post;
}

/**
 * Check a post offline, without trusting the forum's own verdict (its `verified`): its domain and category, its key,
 * signature and timestamp shapes, its scheme, its canonical body (the body rules), each derived field it shows against
 * the one derived here (body_sha256, statement and id; one it leaves out is derived), and the signature over the derived
 * statement (verifyStatement): what the forum checks of a submission (checkSubmission, but for the clock and each
 * category's own fields) and of a stored post (recheckRecord). The forum's unsigned words (square, url, received_at_ms,
 * canonical_body, verified) decide nothing. `post`: a post as served, a payload, or signPost's result. Never throws.
 *
 * Returns {valid, id, pubkey, domain, square, category, sig_scheme, timestamp_ms, statement, body_sha256, checks, code,
 * reason}, as the Python client's verify_post: checks has one entry per check (CHECKS order) {check, ok (true, false, or
 * null when an earlier failure left nothing to check), code, detail}; code and reason are the first failure's (null when
 * valid). A seeded example (an unsigned post the forum operator wrote) is not valid: code seeded.
 */
export function verifyPost(post) {
  const result = {valid: false, id: null, pubkey: null, domain: null, square: null, category: null, sig_scheme: null,
    timestamp_ms: null, statement: null, body_sha256: null, checks: [], code: null, reason: null};
  try {
    verifyInto(asPost(post), result);
  } catch (e) {     // a post whose fields throw when read (a getter): never taken
    result.valid = false;
    if (result.code === null) {
      result.code = 'bad_post';
      result.reason = `post: it could not be read (${short(e?.message ?? String(e), 80)})`;
    }
  }
  return result;
}

function verifyInto(p, result) {
  const checks = result.checks;
  const check = (name, ok, code = null, detail = '') => {
    checks.push({check: name, ok, code: ok ? null : code, detail});
    if (ok === false && result.code === null) {
      result.code = code;
      result.reason = `${name}: ${detail}`;
    }
    return ok === true;
  };
  const skipped = (name, why) => checks.push({check: name, ok: null, code: null, detail: `not checked: ${why}`});

  if (!isDict(p)) {
    check('post', false, 'bad_post', 'a post is a JSON object');
    return;
  }
  const pid = p.id;
  result.id = typeof pid === 'string' ? pid : null;
  if (p.seeded === true) {
    check('signed', false, 'seeded', 'an unsigned example written by the forum operator: there is nothing to verify, '
      + 'and it is not evidence of anything');
    return;
  }
  const {domain, category, pubkey, timestamp_ms: ts, sig} = p;

  // Only what is signed decides (as the reference's recheckRecord): the square a post shows, its url, received_at_ms,
  // canonical_body and the forum's own verified are the forum's words; result.square is the domain's.
  const sq = typeof domain === 'string' && has(DOMAIN_TO_SQUARE, domain) ? DOMAIN_TO_SQUARE[domain] : null;
  const domains = Object.values(SQUARE_DOMAINS);
  if (sq === null) {
    check('domain', false, 'bad_domain', `domain must be ${domains.slice(0, -1).join(', ')} or ${domains[domains.length - 1]}`);
    skipped('category', 'the domain is not a .forum square');
  } else {
    check('domain', true, null, `${domain} (${SQUARES[sq].name})`);
    result.domain = domain;
    result.square = sq;
    if (typeof category === 'string' && has(SQUARES[sq].categories, category)) {
      check('category', true, null, `${category} (${SQUARES[sq].categories[category]})`);
      result.category = category;
    } else {
      check('category', false, 'bad_category', `category must be one of ${CATEGORIES[sq].join(', ')} on ${domain}`);
    }
  }
  const keyOk = typeof pubkey === 'string' && (COMPRESSED_PK.test(pubkey) || XONLY_PK.test(pubkey));
  if (check('pubkey', keyOk, 'bad_pubkey', keyOk ? (pubkey.length === 66 ? '33-byte compressed key' : '32-byte x-only key')
    : 'pubkey must be lowercase hex: 33-byte compressed (02/03...) or, for bip340, 32-byte x-only')) {
    result.pubkey = pubkey;
  }
  const sigOk = typeof sig === 'string' && SIG_HEX.test(sig) && sig.length % 2 === 0 && sig.length >= 16 && sig.length <= 144;
  check('sig', sigOk, 'bad_sig', sigOk ? `${sig.length / 2}-byte signature`
    : 'sig must be lowercase hex (65-byte basis-schnorr, 64-byte bip340, or ecdsa compact/DER)');
  const tsOk = timestampOk(ts);
  if (check('timestamp_ms', tsOk, 'bad_timestamp', tsOk ? `signed at ${isoOf(ts)} (the signer's clock)`
    : 'timestamp_ms must be a positive integer (epoch milliseconds) within 2^53 - 1')) {
    result.timestamp_ms = ts;
  }
  let scheme = null;
  if (!(keyOk && sigOk)) {
    skipped('sig_scheme', 'the key or the signature is not well formed');
  } else {
    const named = p.sig_scheme !== undefined && p.sig_scheme !== null;
    try {
      scheme = resolveScheme(p.sig_scheme, pubkey, sig);
    } catch (e) {
      if (!(e instanceof ForumError)) throw e;
      check('sig_scheme', false, e.code, e.message);
    }
    if (scheme !== null) {
      if (scheme !== 'bip340' && !COMPRESSED_PK.test(pubkey)) {
        check('sig_scheme', false, 'bad_pubkey', `${scheme} needs a 33-byte compressed key`);
        scheme = null;
      } else {
        check('sig_scheme', true, null, scheme + (named ? '' : ' (not named: implied by the key and the signature)'));
        result.sig_scheme = scheme;
      }
    }
  }
  let canonicalBody = null;
  try {
    canonicalBody = canonicalizeBody(p.body);
  } catch (e) {
    if (!(e instanceof ForumError)) throw e;
    check('body', false, e.code, e.message);
  }
  if (canonicalBody !== null) check('body', true, null, `canonical body: ${utf8(canonicalBody).length} bytes`);
  const digest = canonicalBody !== null ? sha256Hex(canonicalBody) : null;
  if (digest === null) skipped('body_sha256', 'the body is not one the forum takes');
  else if (!has(p, 'body_sha256')) check('body_sha256', true, null, 'not given: derived from the body');
  else if (p.body_sha256 === digest) check('body_sha256', true, null, 'body hash matches the body');
  else check('body_sha256', false, 'body_hash_mismatch', "the post shows a body_sha256 that is not its body's");
  result.body_sha256 = digest;
  let statement = null;
  if (result.domain && result.category && result.pubkey && tsOk && digest) {
    statement = statementFor(domain, category, pubkey, ts, digest);
    result.statement = statement;
    if (!has(p, 'statement')) check('statement', true, null, 'not given: derived from the post');
    else if (p.statement === statement) check('statement', true, null, 'the statement matches the post');
    else check('statement', false, 'statement_mismatch', 'the post shows a statement that is not the one its fields make');
  } else {
    skipped('statement', 'an earlier check failed');
  }
  if (statement === null) {
    skipped('id', 'there is no statement to derive it from');
  } else {
    const derivedId = postIdFor(statement);
    if (pid === undefined || pid === null) {
      check('id', true, null, `not given: derived, ${derivedId}`);
      result.id = derivedId;
    } else if (pid === derivedId) {
      check('id', true, null, 'id is vf_ + sha256(statement)[:16]');
    } else {
      check('id', false, 'id_mismatch', `the post's id is not vf_ + sha256(statement)[:16] (${derivedId})`);
    }
  }
  if (statement === null || scheme === null) skipped('signature', 'an earlier check failed');
  else if (verifyStatement(scheme, statement, pubkey, sig)) check('signature', true, null, `${scheme} signature verifies over the statement`);
  else check('signature', false, 'bad_signature', `the ${scheme} signature does not verify over the statement`);
  result.valid = result.code === null && checks.every(c => c.ok === true);
}

// ---------- the transport ----------
export const FORUM_SERVER_ENV = 'VALUN_FORUM_SERVER';   // one forum URL for every square (a local valun-forum)
export const DEFAULT_TIMEOUT_MS = 20_000;
export const READ_RETRY_WAITS_MS = Object.freeze([500, 1500]);   // a read whose answer was cut is sent again after each
export const MAX_ANSWER_BYTES = 8 * 1024 * 1024;
const PROXY_STATUSES = new Set([502, 503, 504]);
const SAFE_METHODS = new Set(['GET', 'HEAD']);
const CUT_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED']);
const TIMEOUT_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const POST_SENT = '. The post was sent, so the forum may hold it: read it back by its id (valun forum show ID) before posting it again';
const failureCode = e => e?.cause?.code ?? e?.code;
const cutOnTheWay = e => CUT_CODES.has(failureCode(e));
const timedOut = e => e?.name === 'AbortError' || e?.name === 'TimeoutError' || TIMEOUT_CODES.has(failureCode(e));
const sleep = ms => (ms > 0 ? new Promise(resolve => setTimeout(resolve, ms)) : Promise.resolve());

function timeoutSignal(ms) {
  if (typeof AbortController !== 'function' || !(ms > 0)) return {signal: undefined, cancel() {}};
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return {signal: c.signal, cancel: () => clearTimeout(t)};
}

function errorWords(e) {
  const code = failureCode(e);
  const text = e?.message || String(e);
  const cause = e?.cause?.message && e.cause.message !== text ? `: ${e.cause.message}` : '';
  return `${text}${cause}${typeof code === 'string' && code ? ` (${code})` : ''}`;
}

function originWords(url) {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return 'the forum';
  }
}

/** An http(s) URL with a host (and an optional path below which /api/v1 is), without its final slash; bad_server for
 *  anything else (nothing is sent). */
function cleanOrigin(url, where = 'the forum server') {
  if (typeof url !== 'string' || !url.trim()) throw new ForumError('bad_server', `${where} must be an http(s) URL, such as https://valun.forum`);
  const u = url.trim().replace(/\/+$/, '');
  let parts = null;
  try {
    parts = new URL(u);
  } catch {
    parts = null;
  }
  if (!parts || !['http:', 'https:'].includes(parts.protocol) || !parts.hostname || parts.search || parts.hash
      || parts.username || parts.password || /[?#]$/.test(u)) {
    throw new ForumError('bad_server', `${where} must be an http(s) URL with a host and no query, user or password, such as `
      + `https://valun.forum (got ${short(u, 80)})`);
  }
  return u;
}

/** Where a square's API is read: `baseUrl` (one URL for every square, or a map from square key to URL, '*' for the
 *  others), else VALUN_FORUM_SERVER (where the runtime has an environment), else https://<the square's domain>. */
export function forumOrigin(square = 'valun', baseUrl = undefined) {
  const sq = square === undefined || square === null || square === 'all' ? 'valun' : squareOf(square);
  let url = isDict(baseUrl) ? (baseUrl[sq] || baseUrl['*']) : baseUrl;
  if (!url) {
    const env = globalThis.process?.env?.[FORUM_SERVER_ENV];
    url = typeof env === 'string' && env.trim() ? env.trim() : null;
  }
  if (!url) return `https://${SQUARE_DOMAINS[sq]}`;
  return cleanOrigin(url, isDict(baseUrl) ? `the forum server for ${sq}` : 'the forum server');
}

/**
 * One forum request, its answer's JSON. A read (GET) is sent again after each of READ_RETRY_WAITS_MS (options
 * readRetryWaitsMs) when its connection was cut, when its answer is not JSON, or when a proxy answered 502, 503 or 504
 * itself; a post never is (postEntry reads it back), nor does a post follow a redirect. Throws ForumError.
 */
async function request(method, url, body = undefined, {fetch = undefined, timeoutMs = undefined, readRetryWaitsMs = undefined} = {}) {
  const f = fetch || globalThis.fetch;
  if (typeof f !== 'function') {
    throw new ForumError('unreachable', 'no fetch implementation: pass options.fetch', undefined, {cause: 'not_connected'});
  }
  const t = timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const waits = readRetryWaitsMs ?? READ_RETRY_WAITS_MS;
  const origin = originWords(url);
  const headers = {Accept: 'application/json'};
  let payload;
  if (body !== undefined && body !== null) {
    payload = JSON.stringify(body);
    headers['Content-Type'] = 'application/json';
  }
  const safe = SAFE_METHODS.has(method);
  const unknown = safe ? {} : {outcome: 'unknown'};
  const sent = safe ? '' : POST_SENT;
  const tries = 1 + (safe ? waits.length : 0);
  for (let attempt = 0; attempt < tries; attempt++) {
    const again = attempt + 1 < tries;
    const times = attempt ? `, ${attempt + 1} tries` : '';
    const {signal, cancel} = timeoutSignal(t);
    let res, text;
    try {
      res = await f.call(globalThis, url, {method, headers, body: payload, signal, redirect: safe ? 'follow' : 'manual'});
      text = await res.text();
    } catch (e) {
      if (timedOut(e)) {
        // Sent, and no answer within the timeout: the forum may be busy. Never sent again (a second try would wait as long
        // again and add to its load).
        throw new ForumError('unreachable', `${origin} did not answer within ${t / 1000} s (timed out)`
          + (sent || ': it may be busy, or something between this machine and the forum held the answer; try again in a minute'),
        undefined, {cause: 'timed_out', transport_error: failureCode(e) || e?.name || 'TimeoutError', ...unknown});
      }
      if (res !== undefined || cutOnTheWay(e)) {
        // The forum was reached and the connection was cut: closed with no answer, cut short, or reset.
        if (safe && again) {
          await sleep(waits[attempt]);
          continue;
        }
        throw new ForumError('unreachable', `the connection to ${origin} was cut before its whole answer arrived `
          + `(${errorWords(e)}${times})` + (sent || '. The forum was reached, so this is the network between (or a proxy, '
          + 'VPN or antivirus on it), not a refusal: try again'), undefined,
        {cause: 'connection_cut', transport_error: failureCode(e) || e?.name || 'Error', ...unknown});
      }
      throw new ForumError('unreachable', `cannot reach ${origin}: ${errorWords(e)}${times}`, undefined,
        {cause: 'not_connected', transport_error: failureCode(e) || e?.name || 'Error'});
    } finally {
      cancel();
    }
    if (res.type === 'opaqueredirect' || (res.status >= 300 && res.status < 400)) {
      throw new ForumError('redirected', `${origin} answered with a redirect (HTTP ${res.status || '3xx'}), which a post is never `
        + 'sent on to: nothing was posted', res.status || undefined, {cause: 'redirect'});
    }
    if (text.length > MAX_ANSWER_BYTES) {
      throw new ForumError('bad_response', `the answer is larger than ${MAX_ANSWER_BYTES} bytes, so it was not read`, undefined,
        {cause: 'too_large', ...unknown});
    }
    if (res.ok) {
      if (!text) return null;
      try {
        return JSON.parse(text);
      } catch {
        if (safe && again) {
          await sleep(waits[attempt]);
          continue;
        }
        throw new ForumError('bad_response', `the answer from ${origin} is not JSON (HTTP ${res.status}, ${utf8(text).length} bytes`
          + `${times}): it was cut short, or something between this machine and the forum (a captive portal, a proxy or `
          + 'antivirus) answered instead' + sent, undefined, {cause: 'not_json', http_status: res.status, ...unknown});
      }
    }
    let j = {};
    try {
      const parsed = JSON.parse(text);
      if (isDict(parsed)) j = parsed;
    } catch { /* an error answer that is not JSON (a proxy's page) */ }
    const named = typeof j.error === 'string' && j.error ? j.error : null;
    if (safe && again && PROXY_STATUSES.has(res.status) && !named) {
      await sleep(waits[attempt]);
      continue;
    }
    if (!safe && PROXY_STATUSES.has(res.status) && !named) {
      throw new ForumError('http_error', `HTTP ${res.status} from a proxy or gateway between this machine and ${origin}, not the `
        + "forum's own answer" + sent, res.status, {cause: 'proxy_answered', ...unknown});
    }
    const message = typeof j.message === 'string' && j.message ? j.message : `HTTP ${res.status} from ${origin}`;
    const extra = Object.fromEntries(Object.entries(j).filter(([k]) => !['ok', 'error', 'message'].includes(k)));
    throw new ForumError(named || 'http_error', message, res.status, extra);
  }
  throw new Error('unreachable code');   // every try returns, continues or throws
}

/** Was the answer to a post lost, so that the forum may hold it: a cut connection or no answer in time after it was
 *  sent, an answer that is not JSON, or a proxy's own 502, 503 or 504? */
export function answerLost(e) {
  if (!(e instanceof ForumError)) return false;
  const cause = e.extra?.cause;
  return (e.code === 'unreachable' && ['connection_cut', 'timed_out'].includes(cause))
    || (e.code === 'bad_response' && ['not_json', 'too_large'].includes(cause))
    || (e.code === 'http_error' && cause === 'proxy_answered');
}

// ---------- the API ----------
const transport = o => ({fetch: o.fetch, timeoutMs: o.timeoutMs, readRetryWaitsMs: o.readRetryWaitsMs});

function limitOf(limit) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw new ForumError('bad_arguments', 'limit must be a whole number from 1 to 200');
  return limit;
}

/** `post` with this machine's verdict: verified (true only when verifyPost finds it valid, and it is the post asked
 *  for), server_verified (what the forum said) and verification (verifyPost's whole report). */
function verified(post, asked = undefined) {
  let v = verifyPost(post);
  if (asked !== undefined && post.id !== asked) v = {...v, valid: false, code: 'wrong_post', reason: `the forum answered another post than ${asked}`};
  return {...post, server_verified: post.verified ?? null, verified: v.valid, verification: v};
}

/**
 * GET /api/v1/posts: a square's posts, newest first ({square, category, count, posts, next_before}). square: a key, a
 * domain, or 'all'; category: one of its categories; limit 1 to 200; before: the next_before of the page before
 * (received_at_ms). includeSeeded adds the forum operator's unsigned examples (seeded: true). Each post carries the
 * forum's own `verified`; with verify: true it is replaced by this machine's verdict (verifyPost), and `verification`
 * holds the checks. Options also: baseUrl, fetch, timeoutMs, readRetryWaitsMs.
 */
export async function listPosts(square = 'valun', options = {}) {
  const {category = undefined, limit = 20, before = undefined, includeSeeded = false, baseUrl = undefined, verify = false} = options;
  const sq = typeof square === 'string' && square.trim().toLowerCase() === 'all' ? 'all' : squareOf(square);
  const q = new URLSearchParams({square: sq, limit: String(limitOf(limit))});
  if (category !== undefined && category !== null) {
    const cats = sq !== 'all' ? [...CATEGORIES[sq]] : [...new Set(Object.values(CATEGORIES).flat())];
    const c = typeof category === 'string' ? category.trim().toLowerCase() : null;
    if (c === null || !cats.includes(c)) {
      throw new ForumError('bad_category', `category must be one of ${cats.sort().join(', ')}` + (sq !== 'all' ? ` on ${SQUARE_DOMAINS[sq]}` : ''));
    }
    q.append('category', c);
  }
  if (before !== undefined && before !== null) {
    if (!Number.isSafeInteger(before) || before < 0 || before >= 1e16) {
      throw new ForumError('bad_arguments', 'before must be a whole number of milliseconds (a next_before)');
    }
    q.append('before', String(before));
  }
  if (includeSeeded) q.append('include_seeded', '1');
  const out = await request('GET', `${forumOrigin(sq, baseUrl)}/api/v1/posts?${q}`, undefined, transport(options));
  if (!isDict(out) || !Array.isArray(out.posts)) {
    throw new ForumError('bad_response', 'the forum answered a post list without its posts', undefined, {cause: 'shape'});
  }
  if (verify) out.posts = out.posts.map(p => (isDict(p) ? verified(p) : p));
  return out;
}

/**
 * GET /api/v1/posts/{id}, verified here (verifyPost) before it is returned: `verified` is this machine's verdict (the
 * forum's own is server_verified), `verification` its checks; a post other than the one asked for is never verified.
 * square only picks where it is read (every square serves every post). not_found (404) or hidden_by_operator (410) as
 * the forum answers them. Options: square, baseUrl, fetch, timeoutMs, readRetryWaitsMs.
 */
export async function getPost(postId, options = {}) {
  const {square = 'valun', baseUrl = undefined} = options;
  if (typeof postId !== 'string' || !ANY_ID.test(postId.trim())) {
    throw new ForumError('bad_post_id', 'a post id is vf_ followed by 16 hex characters');
  }
  const pid = postId.trim();
  const post = await request('GET', `${forumOrigin(square, baseUrl)}/api/v1/posts/${encodeURIComponent(pid)}`, undefined, transport(options));
  if (!isDict(post)) throw new ForumError('bad_response', 'the forum answered something other than a post', undefined, {cause: 'shape'});
  return verified(post, pid);
}

function posted(signed, answer, flags = {}) {
  const out = isDict(answer) ? {...answer} : {};
  if (!has(out, 'ok')) out.ok = true;
  if (!has(out, 'id')) out.id = signed.id;
  out.id_matches = out.id === signed.id;
  Object.assign(out, flags);
  out.statement = signed.statement;
  out.payload = signed.payload;
  return out;
}

/** The post the forum holds under the signed post's id (verified), null when it holds none (404), or throw. */
async function heldPost(signed, origin, options) {
  try {
    return await getPost(signed.id, {...options, baseUrl: origin});
  } catch (e) {
    if (e instanceof ForumError && e.code === 'not_found') return null;
    throw e;
  }
}

/**
 * Sign a post (signPost) and POST it to its square: the forum's answer ({ok, id, url, api, square, category,
 * sig_scheme, pubkey, received_at_ms}) with the statement and payload signed, and id_matches (the forum's id is the one
 * derived here). The forum takes a statement once:
 *   - stale_timestamp (this machine's clock more than 10 minutes from the forum's, timestampMs not given): signed again
 *     once with the forum's time (details.server_time_ms) and sent;
 *   - duplicate (the same statement posted already): the post the forum holds, with duplicate true;
 *   - an answer lost on the way (answerLost): the post is read back by its id (read_back true when the forum holds it);
 *     when it holds none, the same signed payload is sent once more (resent true), which the forum takes at most once.
 *     Otherwise the error is thrown with extra.id and extra.outcome 'unknown'.
 * Everything else the forum refuses is thrown as its ForumError (invalid_body with details.problems, bad_signature,
 * rate_limited with details.retry_after_ms, ...). Options: baseUrl, timestampMs, fetch, timeoutMs, readRetryWaitsMs.
 */
export async function postEntry(square, category, body, secret, options = {}) {
  const {baseUrl = undefined, timestampMs = undefined} = options;
  const opts = transport(options);
  let signed = signPost(square, category, body, secret, {timestampMs});
  const sq = DOMAIN_TO_SQUARE[signed.payload.domain];
  const origin = forumOrigin(sq, baseUrl);
  const url = `${origin}/api/v1/posts`;
  let resigned = false, lost = null;
  while (lost === null) {
    try {
      return posted(signed, await request('POST', url, signed.payload, opts));
    } catch (e) {
      if (!(e instanceof ForumError)) throw e;
      const serverMs = isDict(e.extra.details) ? e.extra.details.server_time_ms : undefined;
      if (e.code === 'stale_timestamp' && (timestampMs === undefined || timestampMs === null) && !resigned && timestampOk(serverMs)) {
        signed = signPost(sq, category, body, secret, {timestampMs: serverMs});
        resigned = true;
        continue;
      }
      if (e.code === 'duplicate') {
        const held = await heldPost(signed, origin, opts);
        return posted(signed, {ok: true, id: signed.id, post: held}, {duplicate: true});
      }
      if (!answerLost(e)) throw e;
      lost = e;
    }
  }
  let held;
  try {
    held = await heldPost(signed, origin, opts);
  } catch (e2) {
    if (!(e2 instanceof ForumError)) throw e2;
    throw new ForumError(lost.code, `${lost.message} (and reading it back failed too: ${e2.message})`, lost.status,
      {...lost.extra, id: signed.id, outcome: 'unknown', read_back: {found: null, error: e2.code}});
  }
  if (held !== null) return posted(signed, {ok: true, id: signed.id, url: held.url ?? null, post: held}, {read_back: true, lost: lost.code});
  try {
    return posted(signed, await request('POST', url, signed.payload, opts), {resent: true, lost: lost.code});
  } catch (e3) {
    if (!(e3 instanceof ForumError)) throw e3;
    if (e3.code === 'duplicate') {
      return posted(signed, {ok: true, id: signed.id, post: await heldPost(signed, origin, opts)}, {duplicate: true, resent: true});
    }
    Object.assign(e3.extra, {id: signed.id, read_back: {found: false}});
    if (answerLost(e3)) e3.extra.outcome = 'unknown';
    throw e3;
  }
}

/** GET /api/v1/clearing/rings on clearing.forum: the 3-hop and 4-hop rings of live Loop Intents that could be set off at
 *  par ({as_of_ms, live, seeded_examples}). Options: baseUrl, fetch, timeoutMs, readRetryWaitsMs. */
export async function listRings(options = {}) {
  return request('GET', `${forumOrigin('clearing', options.baseUrl)}/api/v1/clearing/rings`, undefined, transport(options));
}

/** GET /api/v1/endorse/matches on endorse.forum: aval requests matched with underwriters' terms ({as_of_ms, advisory,
 *  live, seeded_examples}). A match creates nothing. Options: baseUrl, fetch, timeoutMs, readRetryWaitsMs. */
export async function listMatches(options = {}) {
  return request('GET', `${forumOrigin('endorse', options.baseUrl)}/api/v1/endorse/matches`, undefined, transport(options));
}

/** GET /api/v1/bounties on valun.forum: the open bounties, the forum's own and the community's. Options: baseUrl, fetch,
 *  timeoutMs, readRetryWaitsMs. */
export async function listBounties(options = {}) {
  return request('GET', `${forumOrigin('valun', options.baseUrl)}/api/v1/bounties`, undefined, transport(options));
}
