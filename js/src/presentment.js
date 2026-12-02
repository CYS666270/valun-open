// Wave 33 (valun 0.8.21; WIRE-SPEC sections 0-3): Credits, Standing Redemption Counters (valun-counter/1), presentments
// (valun-presentment/1), certificates of dishonor (valun-protest/1) and git-native bounty bills (valun-bill/1). The Python
// client's valun/presentment.py is the same module, verdict for verdict and word for word; spec/vectors/wave33.json
// (spec/vectors/generate_wave33.py) pins the two. Zero dependencies; nothing here imports a Node built-in.
//
// Credits are a display unit only: 1 Credit = CREDIT_SCALE (1,000,000) base units (nanoERG on valun-testnet-1). Signed
// bodies keep exact whole base units; formatCredits and parseCredits convert with integer (BigInt) arithmetic only.
// The verifiers read no clock and send nothing. A signature shows what a key signed: not that a counter is still active,
// that a holder held the notes it presented, that an issuer did not deliver, or that a bill was paid.
// Numbers are read by value, as JSON.parse reads them (canonicalStrict): a bool is never a number. Text is refused when it
// holds a control, format (bidi, zero-width), surrogate, private-use or unassigned character, a line or paragraph
// separator, or another Default_Ignorable_Code_Point (single line). Identifiers are ASCII patterns.

import {verifyHex} from './basis.js';
import {dishonorRecordOf, verifyCardPacket} from './card.js';
import {bytesToHex, utf8} from './bytes.js';
import {ValunError} from './errors.js';
import {NETWORKS, TESTNET, canonicalStrict, networkOf, sha256Hex, statement} from './protocol.js';
import {cpLength, strip} from './py.js';
import {randomBytes as defaultRandomBytes} from './random.js';
import {verifyNoteReceipt} from './records.js';

export const CREDIT_SCALE = 1_000_000;
/** The server's per-deal cap (core.mjs PRICE_CAP, pc(1000)) in base units on valun-testnet-1: 1000 Credits. */
export const PRICE_CAP = 1_000 * CREDIT_SCALE;
export const CREDITS_TEXT_MAX = 32;
/** The one honesty line of every public bill comment (gh.js's footer; the Python HONESTY_FOOTNOTE, word for word). */
export const HONESTY_FOOTNOTE = 'Signed locally with secp256k1; issued notes commit to a public cryptographic state tree (no wallet, '
  + 'seed phrase, or gas needed to sign or verify). On valun-testnet-1, credits and test reserves carry no real-money value.';

export const COUNTER_PROTOCOL = 'valun-counter/1';
export const PRESENTMENT_PROTOCOL = 'valun-presentment/1';
export const PROTEST_PROTOCOL = 'valun-protest/1';
export const BILL_PROTOCOL = 'valun-bill/1';

export const COUNTER_FIELDS = Object.freeze(['protocol', 'network', 'counter_id', 'issuer', 'services', 'accepts_own_notes_at_par',
  'response_sla_hours', 'max_concurrent_presentments', 'created_at', 'expires_at']);
export const COUNTER_SERVICE_FIELDS = Object.freeze(['deliverable', 'price', 'service', 'title', 'unit']);
export const PRESENTMENT_FIELDS = Object.freeze(['protocol', 'network', 'presentment_id', 'counter_id', 'counter_hash', 'issuer',
  'holder', 'service', 'amount', 'unit', 'deal_id', 'deal_terms_hash', 'created_at']);
export const PROTEST_FIELDS = Object.freeze(['protocol', 'network', 'protest_id', 'presentment_id', 'counter_id', 'deal_id', 'issuer',
  'holder', 'amount', 'unit', 'sla_due_at', 'protested_at', 'holder_signature']);
export const BILL_FIELDS = Object.freeze(['protocol', 'network', 'bill_id', 'issuer', 'repo', 'issue_number', 'title', 'deliverable',
  'verify_hint', 'amount', 'unit', 'counter_id', 'redeemable_summary', 'created_at', 'expires_at']);

export const COUNTER_SERVICES_MAX = 10;
export const COUNTER_SLA_HOURS_MAX = 168;
export const COUNTER_CONCURRENT_MAX = 20;
export const MAX_TTL_DAYS = 90;
export const MAX_TTL_MS = MAX_TTL_DAYS * 86_400_000;
export const ISSUE_NUMBER_MAX = 10_000_000;
export const COUNTER_TEXT = Object.freeze({title: [1, 120], deliverable: [1, 300]});
export const BILL_TEXT = Object.freeze({title: [1, 140], deliverable: [1, 500], verify_hint: [0, 300], redeemable_summary: [1, 280]});

export const COUNTER_ID_RE = /^vctr_[0-9a-f]{16}$/;
export const PRESENTMENT_ID_RE = /^vpr_[0-9a-f]{16}$/;
export const PROTEST_ID_RE = /^vpst_[0-9a-f]{16}$/;
export const BILL_ID_RE = /^vb_[0-9a-f]{16}$/;
export const DEAL_ID_RE = /^vd_[0-9a-f]{16}$/;
export const GUARANTEE_ID_RE = /^vg_[0-9a-f]{16}$/;
export const PARTICIPANT_ID_RE = /^vp_[0-9a-f]{12}$/;
export const HANDLE_RE = /^[a-z][a-z0-9_-]{2,23}$/;
export const SERVICE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
export const HEX64_RE = /^[0-9a-f]{64}$/;
export const MERGE_SHA_RE = /^[0-9a-f]{7,64}$/;
const REPO_RE = /^([A-Za-z0-9_.-]{1,39})\/([A-Za-z0-9_.-]{1,100})$/;
const PR_URL_RE = /^https:\/\/github\.com\/([A-Za-z0-9_.-]{1,39})\/([A-Za-z0-9_.-]{1,100})\/(pull|issues)\/([1-9][0-9]{0,9})$/;
const CREDITS_RE = /^(0|[1-9][0-9]*)(?:\.([0-9]+))?$/;
const ISO_MS_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,6}))?Z$/;
// Default_Ignorable_Code_Point characters outside the categories C* (client.js IGNORABLE; the Python client's _IGNORABLE).
const IGNORABLE = [[0x034F, 0x034F], [0x115F, 0x1160], [0x17B4, 0x17B5], [0x180B, 0x180F], [0x3164, 0x3164],
  [0xFE00, 0xFE0F], [0xFFA0, 0xFFA0], [0xE0100, 0xE01EF]];
// Never \p{Cn} (unassigned): which code points are unassigned depends on the runtime's Unicode version (Node 24: 17.0,
// Python 3.14: 16.0), so refusing them would split the two clients' verdicts (Wave 33 parity sweep).
const UNSAFE_CATEGORY = /^[\p{Cc}\p{Cf}\p{Cs}\p{Co}]$/u;

/** The verdicts' codes, each with its problem (the Python presentment.PROBLEMS, word for word). */
export const PROBLEMS = Object.freeze({
  missing_field: 'a signed field is missing',
  unknown_field: 'it has a field its protocol does not sign',
  wrong_protocol: 'it is not of the protocol expected',
  wrong_network: 'it is signed for another network than the one expected, or for no network this client knows',
  bad_field: 'a signed field is not of its form',
  bad_time: 'its times are not of their form or order',
  unhashable: 'it cannot be hashed',
  counter_mismatch: 'it does not match the counter it names',
  presentment_mismatch: 'it does not match the presentment it names',
  bad_signature: 'its signature is not the named key over its statement',
});

/** A Credits amount parseCredits refuses: code bad_type, bad_number, bad_format, too_many_decimals, negative, zero or too_large. */
export class CreditsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'CreditsError';
    this.code = code;
  }
}

const isObject = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const own = (o, k) => Object.hasOwn(o, k);
const safeInt = v => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);

// ---------- Credits (section 0) ----------
/**
 * A whole number of base units as people read it in Credits: 1_000_000 -> '1 Credit', 5_000_000 -> '5 Credits', 900_000 ->
 * '0.9 Credits', 2_750_000 -> '2.75 Credits', 0 -> '0 Credits'. BigInt arithmetic only. TypeError for anything but a
 * whole number from 0 to 2^53 - 1.
 */
export function formatCredits(n) {
  const v = safeInt(n);
  if (v === null || v < 0) throw new TypeError('formatCredits takes a whole number of base units from 0 to 2^53 - 1');
  const b = BigInt(v), whole = b / 1_000_000n, frac = b % 1_000_000n;
  const text = frac === 0n ? String(whole) : `${whole}.${String(frac).padStart(6, '0')}`.replace(/0+$/, '');
  return `${text} ${v === CREDIT_SCALE ? 'Credit' : 'Credits'}`;
}

/**
 * A Credits amount as base units, exactly: a whole number (5 is 5 Credits) or decimal text ('5', '0.9', '2.50') with at
 * most 6 decimals, from 1 base unit to PRICE_CAP. Refused (CreditsError, its code): bad_type, bad_number, bad_format,
 * too_many_decimals, negative, zero, too_large (the Python parse_credits).
 */
export function parseCredits(value) {
  let units;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value)) {
      throw new CreditsError('bad_number', 'a Credits amount given as a number must be a whole number; write decimals as text ("0.9")');
    }
    units = BigInt(value) * 1_000_000n;
  } else if (typeof value === 'string') {
    if (cpLength(value) > CREDITS_TEXT_MAX) throw new CreditsError('bad_format', `a Credits amount is at most ${CREDITS_TEXT_MAX} characters`);
    const negative = value.startsWith('-');
    const m = CREDITS_RE.exec(negative ? value.slice(1) : value);
    if (m === null) throw new CreditsError('bad_format', 'a Credits amount is plain decimal digits, such as 5, 0.9 or 2.50');
    if (m[2] !== undefined && m[2].length > 6) {
      throw new CreditsError('too_many_decimals', 'a Credits amount has at most 6 decimals (1 base unit is 0.000001 Credits)');
    }
    units = BigInt(m[1]) * 1_000_000n + BigInt((m[2] ?? '').padEnd(6, '0'));
    if (negative) units = -units;
  } else {
    throw new CreditsError('bad_type', 'a Credits amount is a whole number or decimal text such as "5" or "0.9"');
  }
  if (units < 0n) throw new CreditsError('negative', 'a Credits amount is positive');
  if (units === 0n) throw new CreditsError('zero', 'a Credits amount is at least 0.000001 Credits (1 base unit)');
  if (units > BigInt(PRICE_CAP)) {
    throw new CreditsError('too_large', `a Credits amount is at most ${formatCredits(PRICE_CAP)} (the network's per-deal cap)`);
  }
  return Number(units);
}

// ---------- statements ----------
export const counterPublishStatement = h => statement('counter-publish', h);
export const counterWithdrawStatement = id => statement('counter-withdraw', id);
export const presentmentOpenStatement = h => statement('presentment-open', h);
export const presentmentProtestStatement = (presentmentId, protestId) => statement('presentment-protest', presentmentId, protestId);
export const billPostStatement = h => statement('bill-post', h);
/** mergeSha: 7 to 64 lowercase hex, or null (written 'none'). */
export const billAwardStatement = (billId, dealId, mergeSha = null) =>
  statement('bill-award', billId, dealId, mergeSha === null || mergeSha === undefined ? 'none' : mergeSha);
export const billWithdrawStatement = id => statement('bill-withdraw', id);

/** sha256 of a body's canonical JSON (canonicalStrict; ValunError bad_terms when it cannot be hashed). */
export function bodyHash(body) {
  return sha256Hex(canonicalStrict(body));
}
export const counterHash = bodyHash;
export const presentmentHash = bodyHash;
export const billHash = bodyHash;

// ---------- the shape of each field ----------
const intIn = (v, lo, hi) => { const n = safeInt(v); return n !== null && lo <= n && n <= hi; };
const matches = (re, v) => typeof v === 'string' && re.test(v);
const ignorable = cp => IGNORABLE.some(([lo, hi]) => lo <= cp && cp <= hi);
/** One of Unicode's 66 noncharacters (U+FDD0..U+FDEF, U+xFFFE and U+xFFFF): a fixed set in every Unicode version. */
export const noncharacter = cp => (cp >= 0xFDD0 && cp <= 0xFDEF) || (cp & 0xFFFE) === 0xFFFE;
/** Is `ch` refused in signed text (the Python unsafe_char): version-independent, never Cn. */
export function unsafeChar(ch) {
  const cp = ch.codePointAt(0);
  return cp === 0x2028 || cp === 0x2029 || UNSAFE_CATEGORY.test(ch) || noncharacter(cp) || ignorable(cp);
}
const isPubkey = v => typeof v === 'string' && /^0[23][0-9a-f]{64}$/.test(v);

/** Is `v` one line of safe text of lo to hi characters (code points), not blank unless it may be empty? */
export function safeLine(v, lo, hi) {
  if (typeof v !== 'string') return false;
  const n = cpLength(v);
  if (n < lo || n > hi) return false;
  if (v && !strip(v)) return false;
  for (const ch of v) if (unsafeChar(ch)) return false;
  return true;
}

const partyOk = v => isObject(v) && Object.keys(v).length === 2 && own(v, 'id') && own(v, 'pubkey')
  && matches(PARTICIPANT_ID_RE, v.id) && isPubkey(v.pubkey);

/** Is `v` a GitHub owner/repo (^[A-Za-z0-9_.-]{1,39}/[A-Za-z0-9_.-]{1,100}$), neither part . or ..? */
export function repoOk(v) {
  const m = typeof v === 'string' ? REPO_RE.exec(v) : null;
  return m !== null && !['.', '..'].includes(m[1]) && !['.', '..'].includes(m[2]);
}

/** Is `v` https://github.com/<owner>/<repo>/(pull|issues)/<n>, exactly (no query, fragment or other host)? */
export function prUrlOk(v) {
  const m = typeof v === 'string' ? PR_URL_RE.exec(v) : null;
  return m !== null && repoOk(`${m[1]}/${m[2]}`);
}

/** A time as the server writes it (ISO 8601 UTC) in ms, or null (the Python client's _iso_to_ms). */
export function isoMs(s) {
  const m = typeof s === 'string' ? ISO_MS_RE.exec(s) : null;
  if (m === null) return null;
  const [y, mo, d, hh, mm, ss] = m.slice(1, 7).map(Number);
  if (y < 1970 || mo < 1 || mo > 12 || hh > 23 || mm > 59 || ss > 59) return null;
  const t = Date.UTC(y, mo - 1, d, hh, mm, ss);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return t + Number((m[7] ?? '').padEnd(3, '0').slice(0, 3));
}

/** Whether sigHex is a Basis signature by pubkeyHex over the UTF-8 bytes of `text`; false for anything malformed. */
function textSigned(pubkeyHex, text, sigHex) {
  if (!(isPubkey(pubkeyHex) && typeof sigHex === 'string' && /^0[23][0-9a-f]{128}$/.test(sigHex))) return false;
  try {
    return verifyHex(sigHex, utf8(text), pubkeyHex) === true;
  } catch {
    return false;
  }
}

const utf16First = keys => [...keys].sort()[0];

function verdict(code, field = null, hashKey = null, h = null, body = null, extra = {}) {
  const text = v => (typeof v === 'string' ? v : null);
  const out = {ok: code === null, code, field};
  if (hashKey) out[hashKey] = h;
  Object.assign(out, extra);
  const b = isObject(body) ? body : null;
  out.network = b && own(b, 'network') ? text(b.network) : null;
  out.protocol = b && own(b, 'protocol') ? text(b.protocol) : null;
  out.problem = code === null ? null : PROBLEMS[code];
  return out;
}

class Refused extends Error {
  constructor(code, field = null) {
    super(code);
    this.code = code;
    this.field = field;
  }
}

function fields(body, names, protocol, expectedNetwork, exact = true) {
  if (!isObject(body)) throw new Refused('missing_field');
  const net = own(body, 'network') ? body.network : undefined;
  if (expectedNetwork && typeof net === 'string' && net !== expectedNetwork) throw new Refused('wrong_network', 'network');
  for (const k of names) if (!own(body, k)) throw new Refused('missing_field', k);
  if (exact) {
    const extra = Object.keys(body).filter(k => !names.includes(k));
    if (extra.length) throw new Refused('unknown_field', utf16First(extra));
  }
  if (body.protocol !== protocol) throw new Refused('wrong_protocol', 'protocol');
  if (typeof net !== 'string' || !own(NETWORKS, net)) throw new Refused('wrong_network', 'network');
  return NETWORKS[net].unit;
}

function checkTimes(body, start, end) {
  const a = isoMs(body[start]), b = isoMs(body[end]);
  if (a === null) throw new Refused('bad_time', start);
  if (b === null) throw new Refused('bad_time', end);
  if (b <= a || b - a > MAX_TTL_MS) throw new Refused('bad_time', end);
}

function checkCounter(body, expectedNetwork = null) {
  const unit = fields(body, COUNTER_FIELDS, COUNTER_PROTOCOL, expectedNetwork);
  if (!matches(COUNTER_ID_RE, body.counter_id)) throw new Refused('bad_field', 'counter_id');
  if (!partyOk(body.issuer)) throw new Refused('bad_field', 'issuer');
  const services = body.services;
  if (!Array.isArray(services) || services.length < 1 || services.length > COUNTER_SERVICES_MAX) throw new Refused('bad_field', 'services');
  const seen = new Set();
  services.forEach((s, i) => {
    const where = `services[${i}]`;
    if (!isObject(s)) throw new Refused('bad_field', where);
    for (const k of COUNTER_SERVICE_FIELDS) if (!own(s, k)) throw new Refused('missing_field', `${where}.${k}`);
    const extra = Object.keys(s).filter(k => !COUNTER_SERVICE_FIELDS.includes(k));
    if (extra.length) throw new Refused('unknown_field', `${where}.${utf16First(extra)}`);
    if (!matches(SERVICE_SLUG_RE, s.service) || seen.has(s.service)) throw new Refused('bad_field', `${where}.service`);
    seen.add(s.service);
    for (const [k, [lo, hi]] of Object.entries(COUNTER_TEXT)) if (!safeLine(s[k], lo, hi)) throw new Refused('bad_field', `${where}.${k}`);
    if (!intIn(s.price, 1, PRICE_CAP)) throw new Refused('bad_field', `${where}.price`);
    if (s.unit !== unit) throw new Refused('bad_field', `${where}.unit`);
  });
  if (body.accepts_own_notes_at_par !== true) throw new Refused('bad_field', 'accepts_own_notes_at_par');
  if (!intIn(body.response_sla_hours, 1, COUNTER_SLA_HOURS_MAX)) throw new Refused('bad_field', 'response_sla_hours');
  if (!intIn(body.max_concurrent_presentments, 1, COUNTER_CONCURRENT_MAX)) throw new Refused('bad_field', 'max_concurrent_presentments');
  checkTimes(body, 'created_at', 'expires_at');
}

function checkPresentment(body, expectedNetwork = null) {
  const unit = fields(body, PRESENTMENT_FIELDS, PRESENTMENT_PROTOCOL, expectedNetwork);
  for (const [k, re] of [['presentment_id', PRESENTMENT_ID_RE], ['counter_id', COUNTER_ID_RE], ['counter_hash', HEX64_RE]]) {
    if (!matches(re, body[k])) throw new Refused('bad_field', k);
  }
  for (const k of ['issuer', 'holder']) if (!partyOk(body[k])) throw new Refused('bad_field', k);
  if (body.holder.id === body.issuer.id) throw new Refused('bad_field', 'holder');
  if (!matches(SERVICE_SLUG_RE, body.service)) throw new Refused('bad_field', 'service');
  if (!intIn(body.amount, 1, PRICE_CAP)) throw new Refused('bad_field', 'amount');
  if (body.unit !== unit) throw new Refused('bad_field', 'unit');
  for (const [k, re] of [['deal_id', DEAL_ID_RE], ['deal_terms_hash', HEX64_RE]]) if (!matches(re, body[k])) throw new Refused('bad_field', k);
  if (isoMs(body.created_at) === null) throw new Refused('bad_time', 'created_at');
}

function checkProtest(body, expectedNetwork = null) {
  const unit = fields(body, PROTEST_FIELDS, PROTEST_PROTOCOL, expectedNetwork, false);
  for (const [k, re] of [['protest_id', PROTEST_ID_RE], ['presentment_id', PRESENTMENT_ID_RE], ['counter_id', COUNTER_ID_RE],
    ['deal_id', DEAL_ID_RE]]) {
    if (!matches(re, body[k])) throw new Refused('bad_field', k);
  }
  for (const k of ['issuer', 'holder']) if (!partyOk(body[k])) throw new Refused('bad_field', k);
  if (body.holder.id === body.issuer.id) throw new Refused('bad_field', 'holder');
  if (!intIn(body.amount, 1, PRICE_CAP)) throw new Refused('bad_field', 'amount');
  if (body.unit !== unit) throw new Refused('bad_field', 'unit');
  const due = isoMs(body.sla_due_at), at = isoMs(body.protested_at);
  if (due === null) throw new Refused('bad_time', 'sla_due_at');
  if (at === null || at <= due) throw new Refused('bad_time', 'protested_at');
}

function checkBill(body, expectedNetwork = null) {
  const unit = fields(body, BILL_FIELDS, BILL_PROTOCOL, expectedNetwork);
  if (!matches(BILL_ID_RE, body.bill_id)) throw new Refused('bad_field', 'bill_id');
  if (!partyOk(body.issuer)) throw new Refused('bad_field', 'issuer');
  if (!repoOk(body.repo)) throw new Refused('bad_field', 'repo');
  if (!intIn(body.issue_number, 1, ISSUE_NUMBER_MAX)) throw new Refused('bad_field', 'issue_number');
  for (const k of ['title', 'deliverable', 'verify_hint']) {
    const [lo, hi] = BILL_TEXT[k];
    if (!safeLine(body[k], lo, hi)) throw new Refused('bad_field', k);
  }
  if (!intIn(body.amount, 1, PRICE_CAP)) throw new Refused('bad_field', 'amount');
  if (body.unit !== unit) throw new Refused('bad_field', 'unit');
  if (body.counter_id !== null && !matches(COUNTER_ID_RE, body.counter_id)) throw new Refused('bad_field', 'counter_id');
  const [lo, hi] = BILL_TEXT.redeemable_summary;
  if (!safeLine(body.redeemable_summary, lo, hi)) throw new Refused('bad_field', 'redeemable_summary');
  checkTimes(body, 'created_at', 'expires_at');
}

function expected(expectedNetwork) {
  if (expectedNetwork !== null && expectedNetwork !== undefined && typeof expectedNetwork !== 'string') {
    throw new TypeError('expected_network is the name of the network the body must be signed for');
  }
  return expectedNetwork || null;
}

function hashed(body) {
  try {
    return bodyHash(body);
  } catch {
    throw new Refused('unhashable');
  }
}

function refusal(e) {
  if (e instanceof Refused) return e;
  throw e;
}

// ---------- the verifiers ----------
/**
 * Check a valun-counter/1 body and its issuer's signature offline: {ok, code, field, counter_hash, network, protocol,
 * problem} (the Python verify_counter, field for field). TypeError for an expectedNetwork that is not text.
 */
export function verifyCounter(counter, signature, expectedNetwork = null) {
  const exp = expected(expectedNetwork);
  let h;
  try {
    checkCounter(counter, exp);
    h = hashed(counter);
  } catch (e) {
    const r = refusal(e);
    return verdict(r.code, r.field, 'counter_hash', null, counter);
  }
  if (!textSigned(counter.issuer.pubkey, counterPublishStatement(h), signature)) return verdict('bad_signature', 'signature', 'counter_hash', h, counter);
  return verdict(null, null, 'counter_hash', h, counter);
}

function counterMismatch(p, counter) {
  let h;
  try {
    checkCounter(counter);
    h = hashed(counter);
  } catch (e) {
    refusal(e);
    return 'counter';
  }
  if (p.counter_hash !== h) return 'counter_hash';
  if (p.counter_id !== counter.counter_id) return 'counter_id';
  if (p.network !== counter.network) return 'network';
  if (p.issuer.id !== counter.issuer.id || p.issuer.pubkey !== counter.issuer.pubkey) return 'issuer';
  const entry = counter.services.find(s => s.service === p.service);
  if (entry === undefined) return 'service';
  if (safeInt(entry.price) !== safeInt(p.amount)) return 'amount';
  return null;
}

/**
 * Check a valun-presentment/1 body and its holder's signature offline: {ok, code, field, presentment_hash, network,
 * protocol, problem}; counter_mismatch when `counter` is given and the presentment does not match it (the Python
 * verify_presentment).
 */
export function verifyPresentment(presentment, signature, expectedNetwork = null, counter = null) {
  const exp = expected(expectedNetwork);
  let h;
  try {
    checkPresentment(presentment, exp);
    h = hashed(presentment);
  } catch (e) {
    const r = refusal(e);
    return verdict(r.code, r.field, 'presentment_hash', null, presentment);
  }
  if (counter !== null && counter !== undefined) {
    const where = counterMismatch(presentment, counter);
    if (where !== null) return verdict('counter_mismatch', where, 'presentment_hash', h, presentment);
  }
  if (!textSigned(presentment.holder.pubkey, presentmentOpenStatement(h), signature)) {
    return verdict('bad_signature', 'signature', 'presentment_hash', h, presentment);
  }
  return verdict(null, null, 'presentment_hash', h, presentment);
}

export const PROTEST_BINDS = Object.freeze(['network', 'presentment_id', 'counter_id', 'deal_id', 'issuer', 'holder', 'amount', 'unit']);

/**
 * Check a valun-protest/1 certificate offline: {ok, code, field, protest_id, presentment_id, network, protocol, problem}
 * (the Python verify_protest). With `presentment`, presentment_mismatch when the two name other ids, parties, amount,
 * unit or network. It proves the holder protested; that the issuer did not deliver in time is the server's word.
 */
export function verifyProtest(protest, expectedNetwork = null, presentment = null) {
  const exp = expected(expectedNetwork);
  const ids = p => ({protest_id: isObject(p) && own(p, 'protest_id') && matches(PROTEST_ID_RE, p.protest_id) ? p.protest_id : null,
    presentment_id: isObject(p) && own(p, 'presentment_id') && matches(PRESENTMENT_ID_RE, p.presentment_id) ? p.presentment_id : null});
  try {
    checkProtest(protest, exp);
  } catch (e) {
    const r = refusal(e);
    return verdict(r.code, r.field, null, null, protest, ids(protest));
  }
  if (presentment !== null && presentment !== undefined) {
    try {
      checkPresentment(presentment);
    } catch (e) {
      refusal(e);
      return verdict('presentment_mismatch', 'presentment', null, null, protest, ids(protest));
    }
    for (const k of PROTEST_BINDS) {
      const a = protest[k], b = presentment[k];
      let same;
      if (k === 'amount') same = safeInt(a) === safeInt(b);
      else if (k === 'issuer' || k === 'holder') same = a.id === b.id && a.pubkey === b.pubkey;
      else same = a === b;
      if (!same) return verdict('presentment_mismatch', k, null, null, protest, ids(protest));
    }
  }
  const text = presentmentProtestStatement(protest.presentment_id, protest.protest_id);
  if (!textSigned(protest.holder.pubkey, text, protest.holder_signature)) {
    return verdict('bad_signature', 'holder_signature', null, null, protest, ids(protest));
  }
  return verdict(null, null, null, null, protest, ids(protest));
}

/**
 * Check a valun-bill/1 body and its issuer's signature offline: {ok, code, field, bill_hash, network, protocol, problem}.
 * `bill` is the body, or (signature null) a bill view or bundle that holds one (billBodyOf). The Python verify_bill.
 */
export function verifyBill(bill, signature = null, expectedNetwork = null) {
  const exp = expected(expectedNetwork);
  let body = bill, sig = signature;
  if (sig === null || sig === undefined) [body, sig] = billBodyOf(bill);
  let h;
  try {
    checkBill(body, exp);
    h = hashed(body);
  } catch (e) {
    const r = refusal(e);
    return verdict(r.code, r.field, 'bill_hash', null, body);
  }
  if (!textSigned(body.issuer.pubkey, billPostStatement(h), sig)) return verdict('bad_signature', 'signature', 'bill_hash', h, body);
  return verdict(null, null, 'bill_hash', h, body);
}

// ---------- signed bodies inside the server's views ----------
function bodyOf(view, nested, names, idKey, sigKeys) {
  if (!isObject(view)) return [null, null];
  const sigKey = sigKeys.find(k => own(view, k) && typeof view[k] === 'string');
  const sig = sigKey === undefined ? null : view[sigKey];
  for (const k of [nested, 'body']) if (own(view, k) && isObject(view[k])) return [view[k], sig];
  const found = {};
  for (const k of names) if (own(view, k)) found[k] = view[k];
  if (!own(found, idKey) && own(view, 'id')) found[idKey] = view.id;
  const body = {};
  for (const k of names) if (own(found, k)) body[k] = found[k];
  return [body, sig];
}

/** [valun-counter/1 body, signature] of a counter as the server shows it (the Python counter_body_of). */
export const counterBodyOf = view => bodyOf(view, 'counter', COUNTER_FIELDS, 'counter_id', ['signature', 'issuer_signature']);
/** [valun-presentment/1 body, holder signature] of a presentment view or {presentment, signature} bundle. */
export const presentmentBodyOf = view => bodyOf(view, 'presentment', PRESENTMENT_FIELDS, 'presentment_id',
  ['signature', 'holder_signature', 'presentment_signature']);
/** [valun-bill/1 body, issuer signature] of a bill view (GET /bills/{id}) or {bill, signature} bundle. */
export const billBodyOf = view => bodyOf(view, 'bill', BILL_FIELDS, 'bill_id', ['signature', 'issuer_signature', 'bill_signature']);

/** The valun-protest/1 certificate a presentment view carries (its `protest`), or the view itself when it is one. */
export function protestOf(view) {
  if (isObject(view) && own(view, 'protest') && isObject(view.protest)) return view.protest;
  return isObject(view) && view.protocol === PROTEST_PROTOCOL ? view : null;
}

// ---------- portable offline bill bundles (Wave 35, WIRE-SPEC 4.2: valun-bill-bundle/1) ----------
// One JSON file that carries a bill and what shows it was honored, checked with no network: the signed bill and its
// issuer's signature; the award (the issuer's signature over valun-pilot/bill-award/1\n<bill_id>\n<deal_id>\n<merge_sha or
// none>, beside the server's unsigned claimant, pull request, guarantee and time), or null; the issuer's signed
// valun-counter/1 ({counter, signature}), or null; a valun-note-receipt/1 of the awarded deal's note, or null; and the
// server's unsigned words about it (server_statement). The Python verify_bill_bundle gives the same verdict.
export const BILL_BUNDLE_PROTOCOL = 'valun-bill-bundle/1';
export const BILL_BUNDLE_FIELDS = Object.freeze(['protocol', 'bill', 'signature', 'award', 'counter', 'receipt', 'server_statement']);
export const BILL_AWARD_FIELDS = Object.freeze(['deal_id', 'merge_sha', 'signature', 'claimant_id', 'pr_url', 'guarantee_id', 'awarded_at']);
export const BUNDLE_COUNTER_FIELDS = Object.freeze(['counter', 'signature']);
export const BUNDLE_SERVER_FIELDS = Object.freeze(['state', 'lifecycle_stage', 'issuer_handle', 'claimant_handle']);
const PORTABLE_BACKING = ['portable_guarantee_v2', 'portable_guarantee_v3'];
const STAGE_RE = /^[a-z_]{1,32}$/;

/** The bundle verdict's codes, each with its problem (the Python presentment.BUNDLE_PROBLEMS, word for word). */
export const BUNDLE_PROBLEMS = Object.freeze({
  not_a_bundle: 'it is not a JSON object',
  wrong_protocol: 'it is not a valun-bill-bundle/1',
  missing_field: 'a field of the bundle is missing',
  unknown_field: 'it has a field the bundle does not define',
  bad_field: 'a field of the bundle is not of its form',
  bad_bill: 'its bill does not verify',
  bad_award: "its award is not of its form or not signed by the bill's issuer",
  bad_counter: 'its counter does not verify',
  counter_mismatch: "its counter is not the bill issuer's, or not the one the bill names",
  bad_receipt: 'its note receipt does not verify',
  receipt_mismatch: "its note receipt is not of the awarded deal's note from the bill's issuer",
});
/** What no bundle proves, whatever it holds (the Python BILL_BUNDLE_LIMITS). */
export const BILL_BUNDLE_LIMITS = Object.freeze([
  'Checked offline: nothing was read from a server. A signature shows which key signed what, not that the key is the '
    + "issuer's now (Directory key match: not checked offline; compare the issuer's key with one you trust).",
  "That the bill is still open, awarded or paid, and that the counter is still active, is the server's word "
    + '(server_statement is unsigned).',
  "The award's signature covers the bill id, the deal id and the merge commit only: its claimant, pull request, "
    + "guarantee and time are the server's unsigned word.",
  "A note receipt's slice and cover are the server's unsigned statement at its as_of: an offline bundle cannot show "
    + 'that the units were not spent or the cover not released since.',
]);

const word = (v, re) => (typeof v === 'string' && re.test(v) ? v : null);
const clone = v => (v === undefined ? null : structuredClone(v));
const field = (o, k) => (isObject(o) && own(o, k) ? o[k] : undefined);

function bundleCounterOf(counterView) {
  let v = counterView;
  if (!isObject(v)) throw new ValunError('bad_arguments', 'counter_view is the counter as the server shows it; nothing was built');
  if (!own(v, 'protocol') && own(v, 'counter') && typeof field(v, 'signature') !== 'string') {
    v = v.counter; // GET /participants/{id}/counter: {..., active, counter: {fields, signature}}
    if (v === null) return null;
  }
  const [body, sig] = counterBodyOf(v);
  if (!body || Object.keys(body).length === 0) throw new ValunError('bad_arguments', 'counter_view holds no valun-counter/1 body; nothing was built');
  return {counter: clone(body), signature: sig};
}

/**
 * A valun-bill-bundle/1 of a bill as the server shows it (GET /bills/{id}, or a bundle): the signed bill and its signature,
 * its award or null, the issuer's signed counter from counterView (GET /participants/{id}/counter, or {counter, signature})
 * or null, the note receipt of the awarded deal's note or null, and the server's unsigned state words. Nothing is checked
 * or read from a network (verifyBillBundle checks it). ValunError bad_arguments when billView holds no bill. The Python
 * build_bill_bundle builds the same object.
 */
export function buildBillBundle(billView, {counterView = null, receipt = null} = {}) {
  const [body, sig] = billBodyOf(billView);
  if (!body || Object.keys(body).length === 0) throw new ValunError('bad_arguments', 'bill_view holds no valun-bill/1 body; nothing was built');
  const a = field(billView, 'award');
  const award = isObject(a) ? Object.fromEntries(BILL_AWARD_FIELDS.map(k => [k, clone(field(a, k))])) : null;
  let said = field(billView, 'server_statement');
  if (!isObject(said)) {
    said = {state: field(billView, 'state'), lifecycle_stage: field(billView, 'lifecycle_stage'),
      issuer_handle: field(billView, 'issuer_handle'), claimant_handle: field(a, 'claimant_handle')};
  }
  const statementWords = Object.fromEntries(BUNDLE_SERVER_FIELDS.map(k => [k, word(field(said, k), k.endsWith('_handle') ? HANDLE_RE : STAGE_RE)]));
  if (receipt !== null && receipt !== undefined && !isObject(receipt)) {
    throw new ValunError('bad_arguments', 'receipt is a valun-note-receipt/1 object; nothing was built');
  }
  return {protocol: BILL_BUNDLE_PROTOCOL, bill: clone(body), signature: sig, award,
    counter: counterView !== null && counterView !== undefined ? bundleCounterOf(counterView) : null,
    receipt: receipt !== null && receipt !== undefined ? clone(receipt) : null, server_statement: statementWords};
}

function awardVerdict(award, bill) {
  const ok = isObject(award);
  const deal = ok && matches(DEAL_ID_RE, field(award, 'deal_id')) ? award.deal_id : null;
  const sha = ok && matches(MERGE_SHA_RE, field(award, 'merge_sha')) ? award.merge_sha : null;
  const out = (code, f = null) => ({ok: code === null, code, field: f, deal_id: deal, merge_sha: sha, problem: code === null ? null : PROBLEMS[code]});
  if (!ok) return out('bad_field', 'award');
  for (const k of BILL_AWARD_FIELDS) if (!own(award, k)) return out('missing_field', k);
  const extra = Object.keys(award).filter(k => !BILL_AWARD_FIELDS.includes(k));
  if (extra.length) return out('unknown_field', utf16First(extra));
  if (deal === null) return out('bad_field', 'deal_id');
  if (award.merge_sha !== null && sha === null) return out('bad_field', 'merge_sha');
  if (award.claimant_id !== null && !matches(PARTICIPANT_ID_RE, award.claimant_id)) return out('bad_field', 'claimant_id');
  if (award.pr_url !== null && !prUrlOk(award.pr_url)) return out('bad_field', 'pr_url');
  if (award.guarantee_id !== null && !matches(GUARANTEE_ID_RE, award.guarantee_id)) return out('bad_field', 'guarantee_id');
  if (award.awarded_at !== null && isoMs(award.awarded_at) === null) return out('bad_time', 'awarded_at');
  if (!textSigned(bill.issuer.pubkey, billAwardStatement(bill.bill_id, deal, sha), award.signature)) return out('bad_signature', 'signature');
  return out(null);
}

/**
 * Check the award a bill view carries (Wave 38, Client.claimStatus): its BILL_AWARD_FIELDS (any other key the server adds,
 * such as claimant_handle, is left aside; a missing one is null) and the bill issuer's signature over
 * valun-pilot/bill-award/1, as verifyBillBundle checks a bundle's award: {ok, code, field, deal_id, merge_sha, problem}.
 * `bill` is the bill body verifyBill accepted.
 */
export function verifyBillAward(awardView, bill) {
  if (!isObject(awardView)) return awardVerdict(awardView, bill);
  const a = Object.fromEntries(BILL_AWARD_FIELDS.map(k => [k, own(awardView, k) ? awardView[k] : null]));
  return awardVerdict(a, bill);
}

// A bundle's counter entry ({counter, signature}): its form, then verifyCounter's verdict on `network` (null: any this
// client knows); and its counter_id when it is of its form (the Python _counter_entry_check).
function counterEntryCheck(entry, network) {
  const ok = isObject(entry);
  const body = ok ? field(entry, 'counter') : undefined;
  const cid = matches(COUNTER_ID_RE, field(body, 'counter_id')) ? body.counter_id : null;
  let v;
  if (!ok) v = verdict('bad_field', 'counter', 'counter_hash', null, null);
  else if (BUNDLE_COUNTER_FIELDS.some(k => !own(entry, k))) {
    v = verdict('missing_field', BUNDLE_COUNTER_FIELDS.find(k => !own(entry, k)), 'counter_hash', null, null);
  } else if (Object.keys(entry).some(k => !BUNDLE_COUNTER_FIELDS.includes(k))) {
    v = verdict('unknown_field', utf16First(Object.keys(entry).filter(k => !BUNDLE_COUNTER_FIELDS.includes(k))), 'counter_hash', null, null);
  } else {
    v = verifyCounter(body, entry.signature, network);
  }
  return [v, body, cid];
}

function counterEntryVerdict(entry, bill) {
  let [v, body, cid] = counterEntryCheck(entry, bill.network);
  if (v.ok) {
    if (body.issuer.id !== bill.issuer.id || body.issuer.pubkey !== bill.issuer.pubkey) {
      v = verdict('counter_mismatch', 'issuer', 'counter_hash', v.counter_hash, body);
    } else if (bill.counter_id !== null && body.counter_id !== bill.counter_id) {
      v = verdict('counter_mismatch', 'counter_id', 'counter_hash', v.counter_hash, body);
    }
  }
  return {...v, counter_id: cid};
}

function receiptVerdict(receipt, bill, award, nowMs) {
  const r = verifyNoteReceipt(receipt, {nowMs});
  const rec = isObject(receipt) ? receipt : {};
  const sl = isObject(field(rec, 'slice')) ? rec.slice : {};
  const origin = matches(DEAL_ID_RE, field(sl, 'origin_deal_id')) ? sl.origin_deal_id : null;
  const issuer = isObject(field(rec, 'issuer')) ? rec.issuer : {};
  const holder = isObject(field(rec, 'holder')) ? rec.holder : {};
  const holderId = matches(PARTICIPANT_ID_RE, field(holder, 'id')) ? holder.id : null;
  const claims = isObject(r.server_claims) ? r.server_claims : {};
  const backing = typeof field(claims, 'backing_type') === 'string' ? claims.backing_type : null;
  const covered = safeInt(field(claims, 'covered_units'));
  const cover = typeof field(claims, 'cover_by_signed_dates') === 'string' ? claims.cover_by_signed_dates : null;
  const claimant = isObject(award) && typeof field(award, 'claimant_id') === 'string' ? award.claimant_id : null;
  const failed = r.signature_checks.filter(c => c.ok === false).map(c => c.check);
  let code = null, f = null;
  if (!r.instrument_verified) {
    const missing = r.signature_checks.filter(c => c.ok === null).map(c => c.check);
    [code, f] = ['bad_receipt', [...failed, ...missing, 'receipt'][0]];
  } else if (award === null) [code, f] = ['receipt_mismatch', 'award'];
  else if (field(rec, 'network') !== bill.network) [code, f] = ['receipt_mismatch', 'network'];
  else if (field(issuer, 'id') !== bill.issuer.id || field(issuer, 'pubkey') !== bill.issuer.pubkey) [code, f] = ['receipt_mismatch', 'issuer'];
  else if (origin === null || origin !== award.deal_id) [code, f] = ['receipt_mismatch', 'slice.origin_deal_id'];
  const counted = code === null && PORTABLE_BACKING.includes(backing) && cover !== 'expired' && covered !== null;
  const out = {ok: code === null, code, field: f, status: r.status, instrument_verified: r.instrument_verified, failed_checks: failed,
    origin_deal_id: origin, holder_id: holderId, holder_is_claimant: claimant === null || holderId === null ? null : holderId === claimant,
    backing_type: backing, covered_units: covered, cover_by_signed_dates: cover, covered_for_you: counted ? covered : 0,
    problem: code === null ? null : BUNDLE_PROBLEMS[code]};
  if (own(r, 'reason')) out.reason = r.reason;
  return out;
}

/**
 * Check a valun-bill-bundle/1 offline, reading no network: {ok, code, field, protocol, bill_id, bill_hash, network, bill,
 * award, counter, receipt, covered_for_you, offline, problem, limitations} (the Python verify_bill_bundle, field for
 * field): its form; the bill and its issuer's signature (verifyBill; expectedNetwork); the award's form and the bill
 * issuer's signature over valun-pilot/bill-award/1; the counter (verifyCounter on the bill's network, the bill issuer's
 * id and key, the counter the bill names); the note receipt (verifyNoteReceipt at nowMs: of the awarded deal's note,
 * from the bill's issuer). TypeError for an expectedNetwork that is not text; it does not throw for a malformed bundle.
 */
export function verifyBillBundle(bundle, expectedNetwork = null, nowMs = null) {
  const exp = expected(expectedNetwork);
  const out = {ok: false, code: null, field: null, protocol: typeof field(bundle, 'protocol') === 'string' ? bundle.protocol : null,
    bill_id: null, bill_hash: null, network: null, bill: null, award: null, counter: null, receipt: null, covered_for_you: null,
    offline: true, problem: null, limitations: [...BILL_BUNDLE_LIMITS]};
  const done = (code, f = null) => {
    Object.assign(out, {ok: code === null, code, field: f, problem: code === null ? null : BUNDLE_PROBLEMS[code]});
    if (code !== null && out.receipt !== null) out.covered_for_you = 0; // no cover counts in a bundle that does not verify
    return out;
  };
  if (!isObject(bundle)) return done('not_a_bundle');
  if (own(bundle, 'protocol') && bundle.protocol !== BILL_BUNDLE_PROTOCOL) return done('wrong_protocol', 'protocol');
  for (const k of BILL_BUNDLE_FIELDS) if (!own(bundle, k)) return done('missing_field', k);
  const extra = Object.keys(bundle).filter(k => !BILL_BUNDLE_FIELDS.includes(k));
  if (extra.length) return done('unknown_field', utf16First(extra));
  if (bundle.server_statement !== null && !isObject(bundle.server_statement)) return done('bad_field', 'server_statement');
  const body = bundle.bill;
  const bill = verifyBill(body, typeof bundle.signature === 'string' ? bundle.signature : '', exp);
  Object.assign(out, {bill, bill_hash: bill.bill_hash, network: bill.network,
    bill_id: matches(BILL_ID_RE, field(body, 'bill_id')) ? body.bill_id : null});
  if (!bill.ok) {
    const f = bill.field;
    return done('bad_bill', bill.code === 'bad_signature' ? 'signature' : f ? `bill.${f}` : 'bill');
  }
  let award = null;
  if (bundle.award !== null) {
    out.award = awardVerdict(bundle.award, body);
    award = out.award.ok ? bundle.award : null;
  }
  if (bundle.counter !== null) out.counter = counterEntryVerdict(bundle.counter, body);
  if (bundle.receipt !== null) {
    out.receipt = receiptVerdict(bundle.receipt, body, award, nowMs);
    out.covered_for_you = out.receipt.covered_for_you;
  }
  for (const part of ['award', 'counter', 'receipt']) {
    const v = out[part];
    if (v !== null && !v.ok) {
      const code = part === 'award' ? 'bad_award' : part === 'counter' ? (v.code === 'counter_mismatch' ? v.code : 'bad_counter') : v.code;
      const f = v.field;
      return done(code, f && (f === part || f.startsWith(`${part}.`)) ? f : f ? `${part}.${f}` : part);
    }
  }
  return done(null);
}

// ---------- portable offline counter bundles (Wave 36, WIRE-SPEC-W36 4: valun-counter-bundle/1) ----------
// One JSON file that carries a Standing Redemption Counter and its issuer's public record, checked with no network: the
// issuer's signed valun-counter/1 ({counter, signature}); its public budget card with its proof (GET
// /participants/{id}/card?proof=1), or null; the valun-protest/1 certificates of dishonor against the issuer, or null;
// and the server's unsigned words about the counter (server_statement). The Python verify_counter_bundle gives the same
// verdict.
export const COUNTER_BUNDLE_PROTOCOL = 'valun-counter-bundle/1';
export const COUNTER_BUNDLE_FIELDS = Object.freeze(['protocol', 'counter', 'card', 'protests', 'server_statement']);
export const COUNTER_BUNDLE_SERVER_FIELDS = Object.freeze(['handle', 'state', 'open_presentments', 'honored_presentments', 'dishonored_presentments']);
export const COUNTER_BUNDLE_PROTESTS_MAX = 1000;
const COUNTS = ['open_presentments', 'honored_presentments', 'dishonored_presentments'];

/** The counter bundle verdict's codes, each with its problem (the Python presentment.COUNTER_BUNDLE_PROBLEMS, word for word). */
export const COUNTER_BUNDLE_PROBLEMS = Object.freeze({
  not_a_bundle: 'it is not a JSON object',
  wrong_protocol: 'it is not a valun-counter-bundle/1',
  missing_field: 'a field of the bundle is missing',
  unknown_field: 'it has a field the bundle does not define',
  bad_field: 'a field of the bundle is not of its form',
  bad_counter: 'its counter does not verify',
  bad_card: 'its card packet does not verify',
  card_mismatch: "its card is not the counter issuer's (participant, network or key)",
  bad_protest: 'a certificate of dishonor does not verify',
  protest_mismatch: "a certificate of dishonor is not against the counter's issuer, or of another network",
  dishonor_mismatch: "its certificates of dishonor are not those its card's dishonor record counts",
});
/** What no counter bundle proves, whatever it holds (the Python COUNTER_BUNDLE_LIMITS). */
export const COUNTER_BUNDLE_LIMITS = Object.freeze([
  'Checked offline: nothing was read from a server. A signature shows which key signed what, not that the key is the '
    + "issuer's now (Directory key match: not checked offline; compare the issuer's key with one you trust).",
  "That the counter is still active, its queue and its honored and dishonored counts, are the server's word "
    + '(server_statement is unsigned).',
  "A protest's holder signature shows the holder protested, not that the issuer failed to deliver: that is the "
    + "server's word.",
  "The card's dishonor record is the server's statement, bound to the card's hash: an offline bundle cannot show that "
    + "no certificate was left out of it unless the issuer signed that card (the card's agent_signed).",
]);

const countWord = v => {
  const n = safeInt(v);
  return n !== null && n >= 0 ? n : null;
};

/**
 * A valun-counter-bundle/1 of a counter as the server shows it (GET /participants/{id}/counter, a {counter, signature}
 * entry, or a bundle): the issuer's signed counter and its signature; `card`, the issuer's public budget card with its
 * proof, or null; `protests`, the certificates of dishonor against the issuer (valun-protest/1 certificates, or
 * presentment views that carry one), or null; and the server's unsigned words. Nothing is checked or read from a network
 * (verifyCounterBundle checks it). ValunError bad_arguments when counterRead holds no counter, card is not an object, or
 * protests is not a list of certificates. The Python build_counter_bundle builds the same object.
 */
export function buildCounterBundle(counterRead, {card = null, protests = null} = {}) {
  // a bundle: its {counter, signature} entry
  const entry = bundleCounterOf(field(counterRead, 'protocol') === COUNTER_BUNDLE_PROTOCOL ? counterRead.counter : counterRead);
  if (entry === null) throw new ValunError('bad_arguments', 'the participant shows no counter: a counter bundle needs one; nothing was built');
  if (card !== null && card !== undefined && !isObject(card)) {
    throw new ValunError('bad_arguments', 'card is the budget card packet as the server shows it; nothing was built');
  }
  let certs = null;
  if (protests !== null && protests !== undefined) {
    if (!Array.isArray(protests)) throw new ValunError('bad_arguments', 'protests is a list of valun-protest/1 certificates; nothing was built');
    certs = Array.from(protests, p => {
      const cert = protestOf(p);
      if (cert === null) {
        throw new ValunError('bad_arguments', 'each protest is a valun-protest/1 certificate, or a presentment view that carries one; nothing was built');
      }
      return clone(cert);
    });
  }
  let said = field(counterRead, 'server_statement');
  if (!isObject(said)) {
    const nested = isObject(field(counterRead, 'counter')) ? counterRead.counter : {};
    const stats = isObject(field(counterRead, 'stats')) ? counterRead.stats : {};
    let state = own(nested, 'state') ? nested.state : field(counterRead, 'state');
    if ((state === null || state === undefined) && typeof field(counterRead, 'active') === 'boolean') state = counterRead.active ? 'active' : null;
    said = {handle: own(counterRead, 'handle') ? counterRead.handle : field(nested, 'issuer_handle'), state,
      ...Object.fromEntries(COUNTS.map(k => [k, field(stats, k)]))};
  }
  const words = {handle: word(field(said, 'handle'), HANDLE_RE), state: word(field(said, 'state'), STAGE_RE),
    ...Object.fromEntries(COUNTS.map(k => [k, countWord(field(said, k))]))};
  return {protocol: COUNTER_BUNDLE_PROTOCOL, counter: entry, card: card !== null && card !== undefined ? clone(card) : null,
    protests: certs, server_statement: words};
}

// One certificate of dishonor checked against a (verified) counter: verifyProtest on the counter's network (its
// wrong_network is a protest_mismatch), then protest_mismatch when it is against another issuer (id only).
function protestEntryVerdict(protest, counter) {
  let v = verifyProtest(protest, counter.network);
  if (v.ok && protest.issuer.id !== counter.issuer.id) {
    v = verdict('protest_mismatch', 'issuer', null, null, protest, {protest_id: v.protest_id, presentment_id: v.presentment_id});
    v.problem = COUNTER_BUNDLE_PROBLEMS.protest_mismatch;
  }
  return v;
}

const protestCode = v => (v.code === 'protest_mismatch' || v.code === 'wrong_network' ? 'protest_mismatch' : 'bad_protest');

// The card of a bundle checked against its (verified) counter (the Python _card_verdict).
function cardVerdict(card, counter, mandateRecordPubkey, nowMs) {
  const issuer = counter.issuer;
  const out = {ok: false, code: null, field: null, card_hash: null, agent_id: null, issuer_key_listed: null, mandate_verified: null,
    mandate_agent_pubkey: null, issuer_key_bound: null, agent_signed: null, dishonored_count: null, dishonor_verified: null, problem: null};
  const agent = isObject(field(card, 'agent')) ? card.agent : {};
  out.agent_id = matches(PARTICIPANT_ID_RE, field(agent, 'id')) ? agent.id : null;
  const done = (code, f = null) => {
    Object.assign(out, {ok: code === null, code, field: f,
      problem: code === null ? null : own(COUNTER_BUNDLE_PROBLEMS, code) ? COUNTER_BUNDLE_PROBLEMS[code] : 'its card packet does not verify'});
    return out;
  };
  if (!isObject(card)) return done('invalid_card', 'card');
  const r = verifyCardPacket(card, {mandate_record_pubkey: mandateRecordPubkey ?? null, now: nowMs ?? null});
  if (!r.valid) return done(r.code, 'card');
  const anchor = card.anchor_proof;
  Object.assign(out, {card_hash: r.card_hash, mandate_verified: r.mandate_verified, mandate_agent_pubkey: r.mandate_agent_pubkey,
    agent_signed: r.agent_signed, issuer_key_listed: anchor.agent_pubkeys.includes(issuer.pubkey),
    issuer_key_bound: r.mandate_agent_pubkey === issuer.pubkey});
  const record = dishonorRecordOf(card);
  const certs = record ? record.protests : [];
  out.dishonored_count = certs.length;
  if (agent.id !== issuer.id) return done('card_mismatch', 'agent.id');
  if (card.network !== counter.network) return done('card_mismatch', 'network');
  if (own(agent, 'pubkey') && agent.pubkey !== issuer.pubkey) return done('card_mismatch', 'agent.pubkey');
  if (!out.issuer_key_listed) return done('card_mismatch', 'anchor_proof.agent_pubkeys');
  if (certs.length > COUNTER_BUNDLE_PROTESTS_MAX) return done('bad_protest', 'dishonored_own_note.protests');
  for (let i = 0; i < certs.length; i++) {
    const v = protestEntryVerdict(certs[i], counter);
    if (!v.ok) return done(protestCode(v), `dishonored_own_note.protests[${i}]` + (v.field ? `.${v.field}` : ''));
  }
  out.dishonor_verified = certs.length;
  return done(null);
}

/**
 * Check a valun-counter-bundle/1 offline, reading no network: {ok, code, field, protocol, counter_id, counter_hash, issuer_id,
 * network, counter, card, protests, dishonored_count, protests_verified, offline, problem, limitations} (the Python
 * verify_counter_bundle, field for field): its form; the counter and its issuer's signature (verifyCounter; expectedNetwork);
 * the card (verifyCardPacket with mandateRecordPubkey and nowMs, then the issuer's: agent id, network, key among its
 * agent_pubkeys, and each certificate of its dishonor record); each certificate of dishonor (verifyProtest on the counter's
 * network, against its issuer); and with both, that the certificates are those the card's dishonor record counts. TypeError
 * for an expectedNetwork that is not text; it does not throw for a malformed bundle.
 */
export function verifyCounterBundle(bundle, expectedNetwork = null, nowMs = null, {mandateRecordPubkey = null, mandate_record_pubkey = null} = {}) {
  const exp = expected(expectedNetwork);
  const out = {ok: false, code: null, field: null, protocol: typeof field(bundle, 'protocol') === 'string' ? bundle.protocol : null,
    counter_id: null, counter_hash: null, issuer_id: null, network: null, counter: null, card: null, protests: null, dishonored_count: null,
    protests_verified: null, offline: true, problem: null, limitations: [...COUNTER_BUNDLE_LIMITS]};
  const done = (code, f = null) => {
    Object.assign(out, {ok: code === null, code, field: f, problem: code === null ? null : COUNTER_BUNDLE_PROBLEMS[code]});
    return out;
  };
  if (!isObject(bundle)) return done('not_a_bundle');
  if (own(bundle, 'protocol') && bundle.protocol !== COUNTER_BUNDLE_PROTOCOL) return done('wrong_protocol', 'protocol');
  for (const k of COUNTER_BUNDLE_FIELDS) if (!own(bundle, k)) return done('missing_field', k);
  const extra = Object.keys(bundle).filter(k => !COUNTER_BUNDLE_FIELDS.includes(k));
  if (extra.length) return done('unknown_field', utf16First(extra));
  if (bundle.server_statement !== null && !isObject(bundle.server_statement)) return done('bad_field', 'server_statement');
  const protests = bundle.protests;
  if (protests !== null) {
    if (!Array.isArray(protests) || protests.length > COUNTER_BUNDLE_PROTESTS_MAX) return done('bad_field', 'protests');
    const seen = {protest_id: new Set(), presentment_id: new Set()};
    for (let i = 0; i < protests.length; i++) {
      for (const [k, ids] of Object.entries(seen)) {
        const id = typeof field(protests[i], k) === 'string' ? protests[i][k] : null;
        if (id !== null && ids.has(id)) return done('bad_field', `protests[${i}].${k}`);
        ids.add(id);
      }
    }
  }
  const [v0, body, cid] = counterEntryCheck(bundle.counter, exp);
  const v = out.counter = {...v0, counter_id: cid};
  Object.assign(out, {counter_id: cid, counter_hash: v.counter_hash, network: v.network, issuer_id: v.ok ? body.issuer.id : null});
  if (!v.ok) {
    const f = v.field;
    return done('bad_counter', f && (f === 'counter' || f.startsWith('counter.')) ? f : f ? `counter.${f}` : 'counter');
  }
  if (bundle.card !== null) out.card = cardVerdict(bundle.card, body, mandateRecordPubkey ?? mandate_record_pubkey, nowMs);
  if (protests !== null) {
    out.protests = Array.from(protests, p => protestEntryVerdict(p, body));
    out.protests_verified = out.protests.filter(p => p.ok).length;
  }
  const card = out.card;
  out.dishonored_count = card !== null && card.ok ? card.dishonored_count : protests !== null ? protests.length : null;
  if (card !== null && !card.ok) {
    const code = own(COUNTER_BUNDLE_PROBLEMS, card.code) ? card.code : 'bad_card';
    return done(code, card.field === 'card' ? 'card' : `card.${card.field}`);
  }
  for (let i = 0; i < (out.protests || []).length; i++) {
    const p = out.protests[i];
    if (!p.ok) return done(protestCode(p), `protests[${i}]` + (p.field ? `.${p.field}` : ''));
  }
  if (card !== null && protests !== null) {
    const pair = p => `${p.protest_id} ${p.presentment_id}`;
    const mine = protests.map(pair).sort();
    const record = field(bundle.card, 'dishonored_own_note');
    const theirs = isObject(record) ? record.protests.map(pair).sort() : [];
    if (mine.length !== theirs.length) return done('dishonor_mismatch', 'card.dishonored_own_note.count');
    if (mine.some((x, i) => x !== theirs[i])) return done('dishonor_mismatch', 'protests');
  }
  return done(null);
}

// ---------- one offline check for any portable file (Wave 37: verifyBundle, the valun_verify_bundle tool) ----------
export const NOTE_RECEIPT_PROTOCOL = 'valun-note-receipt/1'; // records.NOTE_RECEIPT_PROTOCOL
export const BUNDLE_PROTOCOLS = Object.freeze([BILL_BUNDLE_PROTOCOL, COUNTER_BUNDLE_PROTOCOL, NOTE_RECEIPT_PROTOCOL]);
export const UNKNOWN_BUNDLE_PROBLEM = 'it is not a valun-bill-bundle/1, a valun-counter-bundle/1 or a valun-note-receipt/1 (its '
  + 'protocol names none of them)';
export const RECEIPT_BUNDLE_PROBLEMS = Object.freeze({bad_receipt: 'its note receipt does not verify', wrong_network: PROBLEMS.wrong_network});
// A protocol name echoed back as it is written: lower-case ASCII words and a version (else null: text from a stranger)
const PROTOCOL_WORD_RE = /^[a-z0-9][a-z0-9._-]{0,63}\/[0-9]{1,4}$/;

/**
 * Check any portable Valun file offline, reading no network, by its `protocol`: a valun-bill-bundle/1 (verifyBillBundle),
 * a valun-counter-bundle/1 (verifyCounterBundle, with mandateRecordPubkey for a card that carries a signed mandate) or a
 * valun-note-receipt/1 (verifyNoteReceipt at nowMs: {ok, code, field, protocol, network, offline, problem, result}, ok its
 * `valid`, and wrong_network when it verifies but names another network than expectedNetwork). Any other protocol, none,
 * or a bundle that is not a JSON object: {ok: false, code 'unknown_bundle_protocol', field, protocol (the one it names
 * when it is a protocol word, else null), known_protocols, offline, problem}. TypeError for an expectedNetwork that is
 * not text; it does not throw for a malformed bundle. The Python verify_bundle gives the same verdict.
 */
export function verifyBundle(bundle, expectedNetwork = null, nowMs = null, {mandateRecordPubkey = null, mandate_record_pubkey = null} = {}) {
  const exp = expected(expectedNetwork);
  const named = isObject(bundle) ? field(bundle, 'protocol') : undefined;
  if (named === BILL_BUNDLE_PROTOCOL) return verifyBillBundle(bundle, exp, nowMs);
  if (named === COUNTER_BUNDLE_PROTOCOL) {
    return verifyCounterBundle(bundle, exp, nowMs, {mandateRecordPubkey: mandateRecordPubkey ?? mandate_record_pubkey});
  }
  if (named === NOTE_RECEIPT_PROTOCOL) {
    const r = verifyNoteReceipt(bundle, {nowMs});
    const said = field(bundle, 'network');
    const network = typeof said === 'string' && Object.hasOwn(NETWORKS, said) ? said : null;
    let [code, f] = r.valid ? [null, null] : ['bad_receipt', null];
    if (code === null && exp !== null && said !== exp) [code, f] = ['wrong_network', 'network'];
    return {ok: code === null, code, field: f, protocol: NOTE_RECEIPT_PROTOCOL, network, offline: true,
      problem: code === null ? null : RECEIPT_BUNDLE_PROBLEMS[code], result: r};
  }
  const shown = typeof named === 'string' && PROTOCOL_WORD_RE.test(named) ? named : null;
  return {ok: false, code: 'unknown_bundle_protocol', field: isObject(bundle) ? 'protocol' : null, protocol: shown,
    known_protocols: [...BUNDLE_PROTOCOLS], offline: true, problem: UNKNOWN_BUNDLE_PROBLEM};
}

// ---------- building bodies (nothing is signed here) ----------
const isoSeconds = ms => new Date(Math.floor(ms / 1000) * 1000).toISOString();

function refuse(r, what) {
  throw new ValunError('bad_arguments', `${what}: ${r.field || 'the body'} is not valid (${PROBLEMS[r.code]}); nothing was signed`,
    undefined, {field: r.field, reason: r.code});
}

function checked(check, body, network, what) {
  try {
    check(body, network);
  } catch (e) {
    refuse(refusal(e), what);
  }
  return body;
}

const randomHex = (randomBytes, n) => bytesToHex((randomBytes || defaultRandomBytes)(n));

/** One entry of a counter's services, keys in the order the server lists them. */
export function counterService(service, title, deliverable, price, unit = 'nanoERG') {
  return {deliverable, price, service, title, unit};
}

/**
 * A valun-counter/1 body, checked as verifyCounter checks it (ValunError bad_arguments, naming the field, otherwise).
 * services: entries {service, title, deliverable, price} (price in base units). now: ms. Nothing is signed.
 */
export function buildCounter({issuerId, issuerPubkey, services, responseSlaHours = 24, maxConcurrentPresentments = 5, ttlDays = 30,
  network = TESTNET, counterId = null, now = null, randomBytes = null}) {
  const unit = networkOf(network).unit;
  const entries = [];
  for (const s of Array.isArray(services) ? services : []) {
    if (!isObject(s)) throw new ValunError('bad_arguments', 'each service is {service, title, deliverable, price}; nothing was signed');
    if (!Number.isSafeInteger(s.price)) throw new ValunError('bad_arguments', 'each service price is a whole number of base units; nothing was signed');
    entries.push(counterService(s.service, s.title, s.deliverable, s.price, own(s, 'unit') ? s.unit : unit));
  }
  for (const [name, v] of [['response_sla_hours', responseSlaHours], ['max_concurrent_presentments', maxConcurrentPresentments], ['ttl_days', ttlDays]]) {
    if (!Number.isSafeInteger(v)) throw new ValunError('bad_arguments', `${name} is a whole number; nothing was signed`);
  }
  if (ttlDays < 1 || ttlDays > MAX_TTL_DAYS) throw new ValunError('bad_arguments', `ttl_days is 1 to ${MAX_TTL_DAYS}; nothing was signed`);
  const t0 = Math.floor((now ?? Date.now()) / 1000) * 1000;
  const body = {protocol: COUNTER_PROTOCOL, network, counter_id: counterId ?? ('vctr_' + randomHex(randomBytes, 8)),
    issuer: {id: issuerId, pubkey: issuerPubkey}, services: entries, accepts_own_notes_at_par: true, response_sla_hours: responseSlaHours,
    max_concurrent_presentments: maxConcurrentPresentments, created_at: isoSeconds(t0), expires_at: isoSeconds(t0 + ttlDays * 86_400_000)};
  return checked(checkCounter, body, network, 'the counter');
}

/**
 * A valun-presentment/1 body at `counter` (checked), for `service` at that service's price, linked to the deal the holder
 * proposes with it. ValunError bad_arguments when it is not of its form. Nothing is signed.
 */
export function buildPresentment({counter, holderId, holderPubkey, service, dealId, dealTermsHash, presentmentId = null, now = null,
  randomBytes = null}) {
  checked(checkCounter, counter, null, 'the counter');
  const entry = counter.services.find(s => s.service === service);
  if (entry === undefined) {
    throw new ValunError('bad_arguments', `the counter lists no service ${JSON.stringify(service)} (it lists ${counter.services.map(s => s.service).join(', ')}); nothing was signed`);
  }
  const body = {protocol: PRESENTMENT_PROTOCOL, network: counter.network,
    presentment_id: presentmentId ?? ('vpr_' + randomHex(randomBytes, 8)), counter_id: counter.counter_id, counter_hash: bodyHash(counter),
    issuer: {id: counter.issuer.id, pubkey: counter.issuer.pubkey}, holder: {id: holderId, pubkey: holderPubkey}, service,
    amount: entry.price, unit: entry.unit, deal_id: dealId, deal_terms_hash: dealTermsHash, created_at: isoSeconds(now ?? Date.now())};
  return checked(checkPresentment, body, counter.network, 'the presentment');
}

/**
 * A valun-bill/1 body (amount in base units: parseCredits reads Credits), checked as verifyBill checks it (ValunError
 * bad_arguments, naming the field). ttlDays: 1 to 90. Nothing is signed.
 */
export function buildBill({issuerId, issuerPubkey, repo, issueNumber, amount, title, deliverable, redeemableSummary, verifyHint = '',
  counterId = null, ttlDays = 30, network = TESTNET, billId = null, now = null, randomBytes = null}) {
  for (const [name, v] of [['issue_number', issueNumber], ['amount', amount], ['ttl_days', ttlDays]]) {
    if (!Number.isSafeInteger(v)) throw new ValunError('bad_arguments', `${name} is a whole number; nothing was signed`);
  }
  if (ttlDays < 1 || ttlDays > MAX_TTL_DAYS) throw new ValunError('bad_arguments', `ttl_days is 1 to ${MAX_TTL_DAYS}; nothing was signed`);
  const t0 = Math.floor((now ?? Date.now()) / 1000) * 1000;
  const body = {protocol: BILL_PROTOCOL, network, bill_id: billId ?? ('vb_' + randomHex(randomBytes, 8)),
    issuer: {id: issuerId, pubkey: issuerPubkey}, repo, issue_number: issueNumber, title, deliverable, verify_hint: verifyHint, amount,
    unit: networkOf(network).unit, counter_id: counterId, redeemable_summary: redeemableSummary, created_at: isoSeconds(t0),
    expires_at: isoSeconds(t0 + ttlDays * 86_400_000)};
  return checked(checkBill, body, network, 'the bill');
}

export const newProtestId = (randomBytes = null) => 'vpst_' + randomHex(randomBytes, 8);

// Python spellings, for code ported from the Python client.
export const format_credits = formatCredits;
export const parse_credits = parseCredits;
export const verify_counter = verifyCounter;
export const verify_presentment = verifyPresentment;
export const verify_protest = verifyProtest;
export const verify_bill = verifyBill;
export const build_bill_bundle = (billView, {counter_view = null, receipt = null} = {}) => buildBillBundle(billView, {counterView: counter_view, receipt});
export const verify_bill_bundle = verifyBillBundle;
export const build_counter_bundle = buildCounterBundle;
export const verify_counter_bundle = (bundle, expectedNetwork = null, nowMs = null, options = {}) =>
  verifyCounterBundle(bundle, expectedNetwork, nowMs, options);
export const verify_bundle = (bundle, expectedNetwork = null, nowMs = null, options = {}) => verifyBundle(bundle, expectedNetwork, nowMs, options);
