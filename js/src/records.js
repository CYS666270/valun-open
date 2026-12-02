// A participant's own record of the credit edges it is party to (port of python/src/valun/records.py, function for
// function: the same rules, the same refusals, the same shapes, so the Python and the JavaScript client can keep one
// profile between them).
//
// Pure: no I/O, and nothing but JSON values in and out. The record functions import nothing but the Python semantics they
// mirror; verifyNoteReceipt (below) also uses this package's Basis signatures and canonical JSON.
//
//     records = {pair: {confirmed: EdgeState | null, pending: [entry, ...]}, paid_deals: {...}}
//     pair    = '<issuer_pubkey>><recipient_pubkey>' (hex keys)
//
// records.paid_deals (the one key that is not a pair; novation.PAID_DEALS_KEY) = {deal_id: {route ('note' or
//            'transfer'), edge, total, timestamp}}: the deals a payment of this client is known to have paid, never paid
//            again (decision D-1 item 5; written by novation.markPaid and applyFindings). The functions here never read
//            or write it: no pair key can equal 'paid_deals'.
// EdgeState  {total, timestamp, signature}: the edge's note as last confirmed applied on the Basis tracker. The
//            signature is the issuer's: the tracker stores the issuer's new signature for notes, transfers and set-offs.
//            Latest confirmed and anchored state signatures are retained for the own-edge anchor monitor. Older
//            unanchored history can be pruned after 30 days.
// entry      {total, timestamp, kind, ref, direction, signed_at}: something this client signed for the edge whose
//            outcome is not known yet. kind: 'note' (a credit note) or a novation kind such as 'transfer' or 'setoff';
//            ref: the deal, transfer or set-off id; direction: 'out' when this client is the edge's issuer, 'in' when it
//            is the creditor; signed_at: when it was signed (ISO 8601, UTC), as the caller gives it. Since valun 0.7.2 a
//            consent's entry may also hold signature (noteSignature): the signature this client made over that edge state
//            (on an edge it issues, the issuer's own; on one it is the creditor of, its consent; fix inbox #86).
//
// Rules
// - A pending entry becomes confirmed only when a recorded outcome or the edge's current state shows it applied
//   (confirm, syncEdge). Nothing is confirmed just because it was signed: an owner can still reject a held credit note,
//   and a held note can go stale (OQ-23).
// - A tracker edge's timestamps strictly increase. Once a state at timestamp T is confirmed, a pending entry at or
//   before T can never apply, so it is dropped; and the confirmed state never moves back to an older timestamp.
// - acceptPrior: a prior note shown by the server is acceptable when it is the issuer's own signature (checked by the
//   caller's verifier) and is not older than the confirmed state. The tracker enforces the rest (bound notes).
//
// Errors are thrown as Python's are: a ValueError (an Error whose name is 'ValueError') for a malformed argument, and
// AttributeError where the Python code would call a dict method on something that is not a dict.

import {noteMessage, priorAckMessage, validatePublicKey, verify as basisVerify} from './basis.js';
import {bytesToHex, hexToBytes, utf8} from './bytes.js';
import {randomBytes} from './random.js';
import {NETWORKS, PROTOCOL, TESTNET, canonical, sha256Hex, statement, suretyProblems, termsHash} from './protocol.js';
import {PyError, cmpCodePoints, get as pyGet, isDict, isoUtcMs, pyEq, str, truthy} from './py.js';

/** 2^64: totals and timestamps are unsigned 64-bit on the tracker (here: safe integers, 0 <= v < 2^53). */
export const MAX_U64 = 2 ** 64;

function jsonEq(a, b) {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => jsonEq(x, b[i]));
  if (isDict(a) && isDict(b)) {
    const ks = Object.keys(a);
    return ks.length === Object.keys(b).length && ks.every(k => Object.hasOwn(b, k) && jsonEq(a[k], b[k]));
  }
  return false;
}

const valueError = message => new PyError('ValueError', message);

/** '<issuer_pubkey>><recipient_pubkey>'. */
export function pairKey(issuerPubkey, recipientPubkey) {
  return `${issuerPubkey}>${recipientPubkey}`;
}

/** A whole number 0 <= v < 2^64 (a JavaScript number: a safe integer; never a boolean or a string). */
function nat(v) {
  return typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 && v < MAX_U64;
}

/** str.partition('>'): [before, sep, after]. */
function partition(s) {
  const i = s.indexOf('>');
  return i < 0 ? [s, '', ''] : [s.slice(0, i), '>', s.slice(i + 1)];
}

/** A checked copy of an EdgeState {total, timestamp, signature}; ValueError when `s` is not one. */
export function edgeState(s) {
  if (!isDict(s) || !nat(pyGet(s, 'total')) || !nat(pyGet(s, 'timestamp')) || typeof pyGet(s, 'signature') !== 'string' || !s.signature) {
    throw valueError('an edge state is {total, timestamp, signature}: two whole numbers and a signature');
  }
  const a = s.anchored;
  return {total: s.total, timestamp: s.timestamp, signature: s.signature,
    ...(isDict(a) && typeof a.box_id === 'string' && /^[0-9a-f]{64}$/.test(a.box_id) && nat(a.height) ? {anchored: {...a}} : {})};
}

/** One edge's record, without adding it: {confirmed: EdgeState | null, pending: [entries]}. */
export function get(recs, pair) {
  let e = pyGet(truthy(recs) ? recs : {}, pair);
  e = isDict(e) ? e : {};
  const c = pyGet(e, 'confirmed'), p = pyGet(e, 'pending');
  return {confirmed: isDict(c) ? c : null, pending: Array.isArray(p) ? [...p] : []};
}

/** The confirmed total of one edge, or null when nothing on it is confirmed. */
export function confirmedTotal(recs, pair) {
  const c = get(recs, pair).confirmed;
  return truthy(c) ? pyGet(c, 'total') : null;
}

function entry(recs, pair) {
  let e = pyGet(recs, pair);
  if (!isDict(e)) {
    e = {};
    recs[pair] = e;
  }
  if (!isDict(pyGet(e, 'confirmed'))) e.confirmed = null;
  if (!Array.isArray(pyGet(e, 'pending'))) e.pending = [];
  return e;
}

/**
 * Record something just signed for `pair` whose outcome is not known yet. Returns the entry (an identical entry already
 * recorded is returned instead of a second copy).
 */
export function addPending(recs, pair, total, timestamp, kind, ref = null, direction = 'out', signedAt = null) {
  if (!(nat(total) && nat(timestamp))) throw valueError('a pending entry needs a whole-number total and timestamp');
  if (direction !== 'out' && direction !== 'in') throw valueError("direction is 'out' (I am the issuer) or 'in' (I am the creditor)");
  const e = entry(recs, pair);
  for (const p of e.pending) {
    if (isDict(p) && pyEq(pyGet(p, 'total'), total) && pyEq(pyGet(p, 'timestamp'), timestamp) && pyEq(pyGet(p, 'kind'), kind)
        && pyEq(pyGet(p, 'ref'), ref)) {
      return p;
    }
  }
  const p = {total, timestamp, kind, ref, direction, signed_at: signedAt};
  e.pending.push(p);
  return p;
}

/**
 * Keep on the pending entry of `pair` at (total, timestamp) for `ref` the signature this client made over that edge state
 * (a hex string): on an edge it issues, the issuer's own signature of the state the tracker records once it applies; on one
 * it is the creditor of, its consent to it. Returns how many entries got it (0: none is pending). The Python
 * records.note_signature.
 */
export function noteSignature(recs, pair, total, timestamp, ref, signature) {
  if (typeof signature !== 'string' || !signature) throw valueError('a signature is a non-empty hex string');
  const e = isDict(recs) ? pyGet(recs, pair) : null;
  let n = 0;
  for (const p of isDict(e) && Array.isArray(pyGet(e, 'pending')) ? e.pending : []) {
    if (isDict(p) && pyEq(pyGet(p, 'total'), total) && pyEq(pyGet(p, 'timestamp'), timestamp) && pyEq(pyGet(p, 'ref'), ref)) {
      p.signature = signature;
      n++;
    }
  }
  return n;
}

/** Forget a pending entry that can never apply (for example the server refused it). Returns how many were removed. */
export function removePending(recs, pair, total, timestamp, ref = null) {
  const e = isDict(recs) ? pyGet(recs, pair) : null;
  if (!isDict(e) || !Array.isArray(pyGet(e, 'pending'))) return 0;
  const keep = e.pending.filter(p => !(isDict(p) && pyEq(pyGet(p, 'total'), total) && pyEq(pyGet(p, 'timestamp'), timestamp)
    && (ref === null || ref === undefined || pyEq(pyGet(p, 'ref'), ref))));
  const removed = e.pending.length - keep.length;
  e.pending = keep;
  return removed;
}

function apply(recs, pair, st) {
  const e = entry(recs, pair);
  const cur = e.confirmed;
  if (cur !== null && nat(pyGet(cur, 'timestamp')) && st.timestamp < cur.timestamp) {
    return [e, null, [], false];                 // older than what is confirmed: nothing changes
  }
  const found = e.pending.find(p => isDict(p) && pyEq(pyGet(p, 'total'), st.total) && pyEq(pyGet(p, 'timestamp'), st.timestamp));
  const match = found === undefined ? null : found;
  const keep = [], dropped = [];
  for (const p of e.pending) {
    if (isDict(p) && nat(pyGet(p, 'timestamp')) && p.timestamp > st.timestamp) keep.push(p);   // may still apply later
    else if (p !== match) dropped.push(p);       // at or before the confirmed state: it can never apply
  }
  if (cur && (cur.timestamp !== st.timestamp || cur.total !== st.total)) {
    if (e.history === undefined) e.history = [];
    if (!Array.isArray(e.history)) throw valueError('an edge history is a list of confirmed states');
    if (!e.history.some(x => isDict(x) && x.timestamp === cur.timestamp && x.total === cur.total)) e.history.push({...cur});
  } else if (cur && isDict(cur.anchored) && !st.anchored) st.anchored = {...cur.anchored};
  for (const p of e.pending) {
    const a = isDict(p) ? p.anchored : null;
    if (!isDict(a) || typeof a.box_id !== 'string' || !/^[0-9a-f]{64}$/.test(a.box_id) || !nat(a.height)
        || !nat(p.total) || !nat(p.timestamp) || p.timestamp > st.timestamp || typeof p.signature !== 'string' || !p.signature) continue;
    if (p.total === st.total && p.timestamp === st.timestamp) {
      if (!st.anchored) st.anchored = {...a};
    } else {
      if (e.history === undefined) e.history = [];
      if (!Array.isArray(e.history)) throw valueError('an edge history is a list of confirmed states');
      if (!e.history.some(x => isDict(x) && x.timestamp === p.timestamp && x.total === p.total)) e.history.push(edgeState(p));
    }
  }
  e.confirmed = st;
  e.pending = keep;
  return [e, match, dropped, true];
}

/**
 * A recorded outcome shows `state` (an EdgeState) applied on `pair`: it becomes the confirmed state, a matching pending
 * entry is promoted, and pending entries at or before its timestamp are dropped. A state older than the one already
 * confirmed changes nothing. Returns the edge's record.
 */
export function confirm(recs, pair, state) {
  return apply(recs, pair, edgeState(state))[0];
}

/**
 * Apply one row of the edge's current state as the server shows it ({edge, or issuer_pubkey and recipient_pubkey,
 * total, timestamp, signature}; the caller verifies the signature first). Promotes a matching pending entry, drops
 * pending entries older than the new confirmed timestamp, and never moves the confirmed state back in time.
 * Returns {pair, changed, promoted (the pending entry that applied, or null), dropped [entries], confirmed}.
 */
export function syncEdge(recs, edge) {
  if (!isDict(edge)) throw valueError('an edge row is a JSON object');
  let pair = pyGet(edge, 'edge') ?? null;
  if (pair === null && typeof pyGet(edge, 'issuer_pubkey') === 'string' && typeof pyGet(edge, 'recipient_pubkey') === 'string') {
    pair = pairKey(edge.issuer_pubkey, edge.recipient_pubkey);
  }
  const [issuer, sep, recipient] = typeof pair === 'string' ? partition(pair) : ['', '', ''];
  if (!(sep && issuer && recipient && !recipient.includes('>'))) {
    throw valueError('an edge row names its edge as "<issuer_pubkey>><recipient_pubkey>"');
  }
  const [e, match, dropped, changed] = apply(recs, pair, edgeState(edge));
  return {pair, changed, promoted: match, dropped, confirmed: e.confirmed};
}

/**
 * Why `priorNote` (the current note on my outgoing edge `pair`, as the server shows it) is not an acceptable prior, or
 * null when it is. verify(issuerPubkey, recipientPubkey, total, timestamp, signature) -> boolean checks the issuer's
 * Basis note signature (the caller binds the tracker and unit).
 *   'bad_prior_signature'  it is not my own signature as the edge's issuer (or it is malformed)
 *   'stale_prior'          it is older than the state my records confirm (or contradicts it at the same timestamp)
 */
export function priorProblem(recs, pair, priorNote, myPubkey, verify) {
  const [issuer, sep, recipient] = partition(str(pair));
  if (!sep || issuer !== myPubkey || !recipient || !isDict(priorNote)) return 'bad_prior_signature';
  const total = pyGet(priorNote, 'total'), ts = pyGet(priorNote, 'timestamp'), sig = pyGet(priorNote, 'signature');
  if (!(nat(total) && nat(ts) && typeof sig === 'string' && sig)) return 'bad_prior_signature';
  let ok;
  try {
    ok = verify(issuer, recipient, total, ts, sig) === true;
  } catch {
    ok = false;                                  // a verifier that fails accepts nothing
  }
  if (!ok) return 'bad_prior_signature';
  const cur = get(recs, pair).confirmed;
  if (cur !== null && nat(pyGet(cur, 'timestamp'))) {
    if (ts < cur.timestamp || (ts === cur.timestamp && !pyEq(total, pyGet(cur, 'total')))) return 'stale_prior';
  }
  return null;
}

/** True when `priorNote` is a prior I signed as the edge's issuer and is not older than my confirmed state. */
export function acceptPrior(recs, pair, priorNote, myPubkey, verify) {
  return priorProblem(recs, pair, priorNote, myPubkey, verify) === null;
}


// ---------- note receipts (#231, protocol valun-note-receipt/1): offline verification ----------
// A receipt is what someone offered a note as payment gets about one holder's slice of one deal's note (the server's
// GET /deals/{id}/receipt, or a holder passing its own on). verifyNoteReceipt checks every signature in it over a message
// it rebuilds itself, offline, and keeps apart what only the server says. It reads no network and does not throw for a
// malformed receipt. The Python records.verify_note_receipt is the same, check for check (shared test vectors and
// parity fixtures).
// M-124: the note a backer issued when it honored a guarantee call has no deal: its slice names the call (origin_deal_id
// null, origin_call_id vgc_...; GET /deals/{vgc_...}/receipt), and in place of a deal agreement its origin holds the call's
// honor record (origin.honor: the guarantee's signed terms, the caller's call and the backer's honor), or null when the
// guarantee's parties keep it private.

export const NOTE_RECEIPT_PROTOCOL = 'valun-note-receipt/1';
export const NOTE_RECEIPT_BACKING = Object.freeze(['none', 'creditor_bound_not_portable', 'portable_guarantee_v2', 'portable_guarantee_v3',
  'ergo_reserve', 'sats_htlc_lock']);
// The portable kinds and the terms protocol each proves (valun-guarantee/3: fix inbox #92, #105).
const PORTABLE_BACKING = Object.freeze({portable_guarantee_v2: 'valun-guarantee/2', portable_guarantee_v3: 'valun-guarantee/3'});
const OBSERVATION_STATUSES = Object.freeze(['verified', 'unavailable', 'unconfirmed', 'unknown']);
export const NOTE_RECEIPT_MAX_TRANSFERS = 64;
export const NOTE_RECEIPT_STALE_MS = 300_000;
const GUARANTEE_STATES = Object.freeze(['awaiting_owner', 'offered', 'active', 'expired', 'released', 'declined', 'withdrawn',
  'rejected_by_owner', 'offer_expired', 'void_key_revoked']);
// The seven slots of a transfer, in the tracker's fields: [signature field, the signer's key field, edge, slot]. A 'prior'
// slot signs the prior acknowledgment of that edge's state; a 'new' slot signs the edge's new note.
const TRANSFER_SIGNATURES = Object.freeze([
  ['from_recipient_prior_signature', 'from_recipient_pubkey', 'from', 'prior'],
  ['from_recipient_signature', 'from_recipient_pubkey', 'from', 'new'],
  ['from_recipient_to_signature', 'from_recipient_pubkey', 'to', 'new'],
  ['issuer_from_signature', 'issuer_pubkey', 'from', 'new'],
  ['issuer_to_signature', 'issuer_pubkey', 'to', 'new'],
  ['to_recipient_prior_signature', 'to_recipient_pubkey', 'to', 'prior'],
  ['to_recipient_signature', 'to_recipient_pubkey', 'to', 'new'],
]);
/** What no receipt proves, whatever it holds; each verification puts what is particular to its receipt before these. */
export const NOTE_RECEIPT_LIMITS = Object.freeze([
  "A signature proves that a key signed a statement. That the key belongs to the participant named, and that the "
    + "handles are who you think, is the server's word: compare the keys with ones you trust (the directory, or the "
    + "payment_issuer key of terms you were offered).",
  "The slice (its amount, that this holder holds it, what of it can move, its FIFO cover, releases and calls) is the "
    + "server's unsigned statement. An offline receipt cannot show that the units were not spent since, and cannot "
    + "prevent a double spend: read it again and check again when you are paid.",
  "The note signature covers the pair's cumulative total when the deal's note was recorded, not this slice, this "
    + "deal, or what is still owed now.",
  "Whoever passed this receipt to you could have changed or left out its unsigned parts: read it from the server "
    + "yourself.",
]);
/** A receipt without the origin agreement (its two parties keep their deal private: M-115). */
export const NOTE_RECEIPT_NO_AGREEMENT = "The origin deal's agreement is not in this receipt: its two parties keep their deal's terms private, so nothing "
  + "here shows that deal's price or payee, or that the issuer agreed to it.";
/** M-124: a receipt of a note a backer issued when it honored a guarantee call, without the call's honor record. */
export const NOTE_RECEIPT_NO_HONOR = "The guarantee call's honor record is not in this receipt: its parties keep it private, so nothing here shows which "
  + "guarantee or call issued this note, or the call's amount.";
// The guarantee protocols whose calls a backer honors with its own note (M-124).
const HONOR_GUARANTEE_PROTOCOLS = Object.freeze(['valun-guarantee/1', 'valun-guarantee/2', 'valun-guarantee/3']);

const isNull = v => v === null || v === undefined;
const field = (o, k) => (isDict(o) && Object.hasOwn(o, k) ? o[k] : null);
const matches = (re, v) => typeof v === 'string' && re.test(v);
const PUBKEY = /^0[23][0-9a-f]{64}$/, SIGNATURE = /^0[23][0-9a-f]{128}$/, HEX64 = /^[0-9a-f]{64}$/;
const PERSON_ID = /^vp_[0-9a-f]{12}$/, DEAL_ID = /^vd_[0-9a-f]{16}$/, CALL_ID = /^vgc_[0-9a-f]{16}$/;
const LOT_ID = /^(?:(?:vd|vgc)_[0-9a-f]{16}|(?:seq|tin)_[0-9]{1,16})$/;

/** v as a number JavaScript and Python read the same (a safe integer; never a boolean or a string), else null. */
const safeInt = v => (typeof v === 'number' && Number.isSafeInteger(v) ? v : null);
const positive = v => { const n = safeInt(v); return n !== null && n > 0 ? n : null; };
const natural = v => { const n = safeInt(v); return n !== null && n >= 0 ? n : null; };

// v as signed terms hold it, or a throw: ASCII keys, text without lone surrogates, safe whole numbers. Then both clients
// write the same canonical JSON as the server.
function signedValue(v, depth = 0) {
  if (depth > 16) throw new RangeError('too deeply nested');
  if (v === null || typeof v === 'boolean') return v;
  if (typeof v === 'string') {
    if (/\p{Surrogate}/u.test(v)) throw new RangeError('a lone surrogate');
    return v;
  }
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new RangeError('a number that is not a safe whole number');
    return v;
  }
  if (Array.isArray(v)) return v.map(x => signedValue(x, depth + 1));
  // eslint-disable-next-line no-control-regex
  if (isDict(v) && Object.keys(v).every(k => /^[\x00-\x7f]*$/.test(k))) return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, signedValue(x, depth + 1)]));
  throw new RangeError('a value signed terms do not hold');
}

// One verification: its checks (ok true, false: invalid, or null: the evidence is not there) and what they read.
class Receipt {
  constructor() {
    this.checks = [];
    this.errors = [];
    this.missing = [];
    this.surety = null;                 // a valun-guarantee/3 proof's terms, once its /3 fields check
    this.noteNet = null;                // without the agreement: the tracker and unit the note names (M-115)
    this.isHonor = false;               // M-124: the slice is of a note a backer issued honoring a guarantee call
  }

  check(name, ok, detail) {
    this.checks.push({check: name, ok, detail});
    if (ok === false) this.errors.push(`${name}: ${detail}`);
    else if (ok === null) this.missing.push(name);
    return ok === true;
  }

  validKey(pk) {
    if (!matches(PUBKEY, pk)) return false;
    try {
      validatePublicKey(hexToBytes(pk));
    } catch {
      return false;
    }
    return true;
  }

  signature(name, sig, message, pubkey, detail) {
    if (isNull(sig)) return this.check(name, null, 'missing');
    const ok = matches(SIGNATURE, sig) && matches(PUBKEY, pubkey) && basisVerify(hexToBytes(sig), message, hexToBytes(pubkey));
    return this.check(name, ok === true, detail);
  }

  statement(name, sig, kind, termsHashHex, pubkey, who) {
    return this.signature(name, sig, utf8(statement(kind, termsHashHex)), pubkey, `valun-pilot/${kind}/1 over the terms hash, by ${who}`);
  }

  person(receipt, name) {
    const x = field(receipt, name);
    if (!(isDict(x) && matches(PERSON_ID, field(x, 'id')) && this.validKey(field(x, 'pubkey')))) {
      this.check(`receipt.${name}`, false, 'it must be {id: vp_ + 12 hex, handle, pubkey: a secp256k1 key}');
      return null;
    }
    const handle = field(x, 'handle');
    return {id: x.id, handle: matches(/^[a-z][a-z0-9_-]{2,23}$/, handle) ? handle : null, pubkey: x.pubkey};
  }

  party(terms, role) {
    const x = field(terms, role);
    const ok = isDict(x) && Object.keys(x).sort().join() === 'id,pubkey' && matches(PERSON_ID, x.id) && this.validKey(x.pubkey);
    return ok ? x : null;
  }

  // [terms, their recomputed hash] of {terms, terms_hash, ...}; the hash null unless it is the one named.
  signedTerms(obj, name) {
    let terms, h;
    try {
      terms = signedValue(field(obj, 'terms'));
      if (!isDict(terms)) throw new RangeError('terms must be an object');
      h = termsHash(terms);
    } catch {
      this.check(`${name}.terms_hash`, false, 'the terms are not a JSON object as Valun signs it');
      return [null, null];
    }
    const ok = this.check(`${name}.terms_hash`, field(obj, 'terms_hash') === h, 'SHA-256 of the canonical terms');
    return [terms, ok ? h : null];
  }

  // Whether terms name a tracker and the network's denomination (testnet: erg; the pilot network: a token).
  networkTerms(terms, network) {
    const d = field(terms, 'denomination');
    const known = network === TESTNET ? d === 'erg' : matches(/^token:[0-9a-f]{64}$/, d);
    return matches(HEX64, field(terms, 'tracker_nft_id')) && known;
  }

  // The origin deal's agreement: its hash, both statements under the parties' keys, and that it is this slice's deal.
  // Returns {terms, payer, payee, amount} when its parties could be read.
  agreement(agreement) {
    if (isNull(agreement)) {
      this.check('origin.agreement', null, 'not in this receipt (not disclosed)');
      return null;
    }
    if (!isDict(agreement)) {
      this.check('origin.agreement', false, 'it must be an object or null');
      return null;
    }
    const [terms, h] = this.signedTerms(agreement, 'origin.agreement');
    if (terms === null) return null;
    const {issuer, holder, slice: sl} = this;
    const payer = this.party(terms, 'payer'), payee = this.party(terms, 'payee');
    const price = isDict(field(terms, 'price')) ? terms.price : {};
    const amount = positive(field(price, 'amount'));
    const problems = [];
    if (field(terms, 'protocol') !== PROTOCOL) problems.push('the terms are not valun-deal/1');
    if (field(terms, 'network') !== this.network) problems.push('the terms name another network');
    if (field(terms, 'deal_id') !== sl.origin_deal_id) problems.push('the terms are of another deal');
    if (!payer || !payee || payer.id === payee.id) {
      problems.push('payer and payee must be two participants {id, pubkey}');
    } else {
      if (payer.id !== issuer.id) {
        problems.push("the deal's payer is not the receipt's issuer");
      } else if (payer.pubkey !== issuer.pubkey) {
        problems.push("the issuer's key is not the one the agreement names (replaced before the note was issued, "
          + 'or another note): nothing signed links them');
      }
      if (payee.id === holder.id && payee.pubkey !== holder.pubkey) problems.push("the holder is the deal's payee under another key than the agreement names");
    }
    if (amount === null || field(price, 'unit') !== sl.unit) problems.push("the price is not a positive amount of the slice's unit");
    else if (sl.amount > amount) problems.push("the slice is larger than the deal's price");
    if (!this.networkTerms(terms, this.network)) problems.push("the tracker or denomination is not this network's");
    const parties = [payer, payee].filter(Boolean).map(x => x.id);
    if (!parties.includes(field(terms, 'proposer'))) problems.push('the proposer is not a party');
    this.check('origin.agreement.parties_and_units', problems.length === 0,
      problems.join('; ') || "the issuer paid this deal, in the slice's unit, on this network");
    if (!payer || !payee) return null;
    if (h !== null && parties.includes(field(terms, 'proposer'))) {
      const [proposer, acceptor] = terms.proposer === payer.id ? [payer, payee] : [payee, payer];
      this.statement('origin.agreement.proposer_signature', field(agreement, 'proposer_signature'), 'propose', h, proposer.pubkey, proposer.id);
      this.statement('origin.agreement.acceptor_signature', field(agreement, 'acceptor_signature'), 'accept', h, acceptor.pubkey, acceptor.id);
    }
    return {terms, payer, payee, amount};
  }

  // M-124: the honor record of the guarantee call that issued this note (the backer's note to the caller): the
  // guarantee's hash and both its statements, the caller's call and the backer's honor over the call id and amount, and
  // that it is this slice's call. Returns {terms, payer (the backer), payee (the caller), amount (the call's)}, as the
  // agreement of a deal's note, when its parties could be read.
  honor(honor) {
    if (isNull(honor)) {
      this.check('origin.honor', null, 'not in this receipt (not disclosed)');
      return null;
    }
    if (!isDict(honor)) {
      this.check('origin.honor', false, 'it must be an object or null');
      return null;
    }
    const g = field(honor, 'guarantee');
    if (!isDict(g) || ['terms', 'terms_hash', 'offer_signature', 'accept_signature'].some(k => isNull(field(g, k)))) {
      this.check('origin.honor.guarantee', false, 'it must be {terms, terms_hash, offer_signature, accept_signature}');
      return null;
    }
    const [terms, h] = this.signedTerms(g, 'origin.honor.guarantee');
    if (terms === null) return null;
    const {issuer, holder, slice: sl} = this;
    const protocol = field(terms, 'protocol');
    const [backer, guaranteed, creditor] = ['backer', 'issuer', 'creditor'].map(k => this.party(terms, k));
    const caller = this.party(honor, 'caller');
    const cap = isDict(field(terms, 'cap')) ? terms.cap : {};
    const capAmount = positive(field(cap, 'amount')), callAmount = positive(field(honor, 'amount')), callId = field(honor, 'call_id');
    const portable = field(terms, 'scope') === 'current_holder_of_deal';
    const problems = [];
    if (!HONOR_GUARANTEE_PROTOCOLS.includes(protocol)) problems.push('the guarantee terms are not valun-guarantee/1, /2 or /3');
    if (field(terms, 'network') !== this.network) problems.push('the guarantee names another network');
    if (callId !== sl.origin_call_id) problems.push('the honor record is of another call');
    if (!(backer && guaranteed && creditor) || new Set([backer, guaranteed, creditor].map(x => x.id)).size !== 3) {
      problems.push('backer, issuer and creditor must be three participants {id, pubkey}');
    } else if (backer.id !== issuer.id) {
      problems.push("the guarantee's backer is not the receipt's issuer");
    } else if (backer.pubkey !== issuer.pubkey) {
      problems.push("the issuer's key is not the one the guarantee names (replaced before the honor note was issued, "
        + 'or another note): nothing signed links them');
    }
    if (!caller) {
      problems.push('caller must be {id, pubkey}');
    } else {
      if (backer && guaranteed && [backer.id, guaranteed.id].includes(caller.id)) problems.push('the caller cannot be the backer or the guaranteed issuer');
      if (!portable && creditor && caller.id !== creditor.id) problems.push('on a creditor-bound guarantee the caller must be its creditor');
      if (caller.id === holder.id && caller.pubkey !== holder.pubkey) problems.push("the holder is the call's caller under another key than the call names");
    }
    if (portable) {
      if (!['valun-guarantee/2', 'valun-guarantee/3'].includes(protocol) || field(terms, 'covers') !== 'issuer_payment_for_deal'
        || field(terms, 'allocation') !== 'fifo' || !matches(DEAL_ID, field(terms, 'origin_deal_id'))) {
        problems.push('a portable guarantee must be valun-guarantee/2 or /3 covering issuer_payment_for_deal '
          + '(origin_deal_id vd_..., allocation fifo)');
      }
    } else if (![null, 'creditor'].includes(field(terms, 'scope'))
      || !['issuer_debt_to_creditor', 'issuer_payment_for_deals'].includes(field(terms, 'covers'))) {
      problems.push('a creditor-bound guarantee must cover issuer_debt_to_creditor or issuer_payment_for_deals');
    }
    if (capAmount === null || field(cap, 'unit') !== sl.unit) problems.push("the guarantee cap is not a positive amount of the slice's unit");
    if (callAmount === null) problems.push('the call amount must be a positive whole number');
    else if (capAmount !== null && callAmount > capAmount) problems.push('the call amount exceeds the guarantee cap');
    else if (sl.amount > callAmount) problems.push('the slice is larger than the honored call amount');
    if (!this.networkTerms(terms, this.network)) problems.push("the tracker or denomination is not this network's");
    this.check('origin.honor.parties_and_units', problems.length === 0,
      problems.join('; ') || "the backer honored this call, in the slice's unit, on this network");
    if (protocol === 'valun-guarantee/3') {
      const surety = suretyProblems(terms, this.network, sl.unit);
      this.check('origin.honor.surety_terms', surety.length === 0, surety.join('; ') || 'the signed backing level, collateral reference and fee');
    }
    if (!(backer && creditor && caller && callAmount !== null && matches(CALL_ID, callId))) return null;
    if (h !== null) {
      this.statement('origin.honor.guarantee.offer_signature', field(g, 'offer_signature'), 'guarantee-offer', h, backer.pubkey, backer.id);
      this.statement('origin.honor.guarantee.accept_signature', field(g, 'accept_signature'), 'guarantee-accept', h, creditor.pubkey, creditor.id);
      this.signature('origin.honor.call_signature', field(honor, 'call_signature'),
        utf8(statement('guarantee-call', h, callId, String(callAmount))), caller.pubkey,
        `valun-pilot/guarantee-call/1 over the terms hash, call id and amount, by ${caller.id}`);
      this.signature('origin.honor.honor_signature', field(honor, 'honor_signature'),
        utf8(statement('guarantee-honor', h, callId, String(callAmount))), backer.pubkey,
        `valun-pilot/guarantee-honor/1 over the terms hash, call id and amount, by ${backer.id}`);
    }
    return {terms, payer: backer, payee: caller, amount: callAmount};
  }

  // The issuer's Basis note for the deal, over the message rebuilt with the agreement's tracker and unit; without the
  // agreement, with the tracker and unit the note names (servers name them since M-115; they must be this network's). An
  // older server's note names neither, and cannot be checked without the agreement. M-124: for a note a backer issued
  // honoring a guarantee call, `agreement` is the call's honor record (honor), its guarantee naming the tracker and unit.
  issuance(issuance, agreement) {
    if (isNull(issuance)) {
      this.check('origin.issuance', null, 'not in this receipt (not disclosed)');
      return;
    }
    if (!isDict(issuance)) {
      this.check('origin.issuance', false, 'it must be an object or null');
      return;
    }
    const i = field(issuance, 'issuer_pubkey'), r = field(issuance, 'recipient_pubkey');
    const total = positive(field(issuance, 'total')), ts = natural(field(issuance, 'timestamp'));
    if (!(this.validKey(i) && this.validKey(r)) || total === null || ts === null) {
      this.check('origin.issuance.fields', false, 'two keys, a positive total and a timestamp');
      return;
    }
    const named = Object.hasOwn(issuance, 'tracker_nft_id') || Object.hasOwn(issuance, 'denomination');
    const net = named ? {tracker_nft_id: field(issuance, 'tracker_nft_id'), denomination: field(issuance, 'denomination')} : null;
    const honor = this.isHonor;
    const problems = [];
    if (i !== this.issuer.pubkey) problems.push("the note is not under the issuer's key");
    if (net && !this.networkTerms(net, this.network)) problems.push("the tracker or denomination the note names is not this network's");
    if (agreement) {
      if (i !== agreement.payer.pubkey || r !== agreement.payee.pubkey) {
        problems.push(honor ? "the note's keys are not the honor record's backer and caller" : "the note's keys are not the agreement's payer and payee");
      }
      if (agreement.amount !== null && total < agreement.amount) {
        problems.push(honor ? "the pair's total is less than the honored call's amount" : "the pair's total is less than the deal's price");
      }
      if (net && Object.keys(net).some(k => !jsonEq(net[k], field(agreement.terms, k)))) {
        problems.push(honor ? 'the note names another tracker or unit than the guarantee' : 'the note names another tracker or unit than the agreement');
      }
    } else if (this.slice.amount > total) {
      problems.push("the slice is larger than the pair's total the note signs");
    }
    this.check('origin.issuance.parties_and_units', problems.length === 0, problems.join('; ')
      || (agreement ? (honor ? "the note of the guarantee's backer to the call's caller" : "the note of the agreement's payer to its payee")
        : "the note of the receipt's issuer, at least the slice"));
    const terms = agreement ? agreement.terms : net;
    if (terms === null) {
      this.check('origin.issuance.signature', null, honor ? 'the honor record that names its tracker and unit is missing'
        : 'the agreement that names its tracker and unit is missing');
      return;
    }
    if (!this.networkTerms(terms, this.network)) {
      this.check('origin.issuance.signature', false, 'no tracker and unit to rebuild the note message with');
      return;
    }
    if (!agreement) this.noteNet = {tracker_nft_id: terms.tracker_nft_id, denomination: terms.denomination};
    const message = noteMessage(hexToBytes(i), hexToBytes(r), total, ts, hexToBytes(terms.tracker_nft_id), terms.denomination);
    this.signature('origin.issuance.signature', field(issuance, 'signature'), message, i,
      "the issuer's Basis note over (issuer, recipient, total, timestamp)" + (agreement ? '' : ', on the tracker and unit the note names'));
  }

  // A portable guarantee: that it backs this deal's note, its hash and both signatures, and for valun-guarantee/3 its
  // signed backing level, collateral reference and fee. Returns its signed window {due_at, expires_at} in ms when the
  // terms could be read.
  guarantee(backing, agreement) {
    const {slice: sl, issuer} = this;
    const protocol = PORTABLE_BACKING[backing.type];
    const covered = positive(field(backing, 'covered_units'));
    this.check('backing.covered_units', covered !== null && covered <= sl.amount, 'a positive amount within the slice');
    if (['terms', 'terms_hash', 'offer_signature', 'accept_signature'].some(k => isNull(field(backing, k)))) {
      this.check('backing.guarantee', null, "the guarantee's signed terms are not in this receipt (not disclosed)");
      return null;
    }
    const [terms, h] = this.signedTerms(backing, 'backing');
    if (terms === null) return null;
    const [backer, guaranteed, creditor] = ['backer', 'issuer', 'creditor'].map(k => this.party(terms, k));
    const cap = isDict(field(terms, 'cap')) ? terms.cap : {};
    const capAmount = positive(field(cap, 'amount'));
    const due = isoUtcMs(field(terms, 'due_at')), expires = isoUtcMs(field(terms, 'expires_at'));
    const problems = [];
    if (field(terms, 'protocol') !== protocol || field(terms, 'scope') !== 'current_holder_of_deal') {
      problems.push(`not a portable ${protocol} (scope current_holder_of_deal)`);
    }
    if (field(terms, 'covers') !== 'issuer_payment_for_deal' || field(terms, 'allocation') !== 'fifo') {
      problems.push('it must cover issuer_payment_for_deal, allocated fifo');
    }
    if (field(terms, 'origin_deal_id') !== sl.origin_deal_id) problems.push('it guarantees another deal');
    if (field(terms, 'network') !== this.network) problems.push('it names another network');
    if (!(backer && guaranteed && creditor) || new Set([backer, guaranteed, creditor].map(x => x.id)).size !== 3) {
      problems.push('backer, issuer and creditor must be three participants {id, pubkey}');
    } else {
      const keys = [issuer.pubkey, ...(agreement ? [agreement.payer.pubkey] : [])];
      if (guaranteed.id !== issuer.id || !keys.includes(guaranteed.pubkey)) problems.push('it guarantees another issuer');
      if (agreement && creditor.id !== agreement.payee.id) {
        if (this.isHonor) problems.push("its creditor is not the call's caller");
        else this.laterCreditor = true;
      }
    }
    if (capAmount === null || field(cap, 'unit') !== sl.unit) problems.push("the cap is not a positive amount of the slice's unit");
    else if (covered !== null && covered > Math.min(sl.amount, capAmount)) problems.push('covered_units exceeds the slice or the cap');
    if (due === null || expires === null || !(due < expires)) problems.push('due_at and expires_at must be ISO 8601 UTC times, due before expiry');
    if (agreement) {
      if (['tracker_nft_id', 'denomination'].some(k => !jsonEq(field(terms, k), field(agreement.terms, k)))) {
        problems.push(this.isHonor ? "another tracker or unit than the honored guarantee's" : "another tracker or unit than the deal's");
      }
    } else if (this.noteNet) {
      if (Object.entries(this.noteNet).some(([k, v]) => !jsonEq(field(terms, k), v))) problems.push("another tracker or unit than the note's");
    }
    // Unconditional (Wave 33, Bounty #3 follow-through; the Python guarantee): a guarantee that names another tracker than
    // the deal's AND one that is not this network's reports both; neither problem masks the other.
    if (!this.networkTerms(terms, this.network)) {
      problems.push("the tracker or denomination is not this network's");
    }
    this.check('backing.parties_and_units', problems.length === 0, problems.join('; ') || 'its scope, deal, issuer, cap and unit');
    if (protocol === 'valun-guarantee/3') {
      const surety = suretyProblems(terms, this.network, sl.unit);
      this.check('backing.surety_terms', surety.length === 0, surety.join('; ') || 'the signed backing level, collateral reference and fee');
      this.surety = surety.length ? null : terms;
    }
    if (h !== null && backer && creditor) {
      this.statement('backing.offer_signature', backing.offer_signature, 'guarantee-offer', h, backer.pubkey, backer.id);
      this.statement('backing.accept_signature', backing.accept_signature, 'guarantee-accept', h, creditor.pubkey, creditor.id);
    }
    return due === null || expires === null ? null : {due_at: due, expires_at: expires};
  }

  // One supplied transfer: each slot against its signer over its rebuilt message. Proves those signatures only.
  transfer(n, t, agreement) {
    const name = `transfer_chain[${n}]`;
    if (!isDict(t)) {
      this.check(name, false, 'it must be an object');
      return;
    }
    const keys = ['issuer_pubkey', 'from_recipient_pubkey', 'to_recipient_pubkey'].map(k => field(t, k));
    const amount = positive(field(t, 'amount')), ts = natural(field(t, 'timestamp'));
    const [x, y, px, py] = ['from_prior_total', 'to_prior_total', 'from_prior_timestamp', 'to_prior_timestamp'].map(k => natural(field(t, k)));
    if (!keys.every(k => this.validKey(k)) || new Set(keys).size !== 3 || [amount, ts, x, y, px, py].includes(null)) {
      this.check(`${name}.fields`, false, 'three keys, a positive amount, the timestamp and both prior states');
      return;
    }
    if (keys[0] !== this.issuer.pubkey || ts % 1000 !== 999 || x < amount || px >= ts || py >= ts || !Number.isSafeInteger(y + amount)) {
      this.check(`${name}.fields`, false, "not a well-formed transfer of this issuer's note");
      return;
    }
    const terms = agreement && this.networkTerms(agreement.terms, this.network) ? agreement.terms : this.noteNet;
    if (!terms) {
      this.check(`${name}.signatures`, null, this.isHonor ? 'the honor record that names the tracker and unit is missing'
        : 'the agreement that names the tracker and unit is missing');
      return;
    }
    if (field(t, 'denomination') !== terms.denomination) {
      this.check(`${name}.fields`, false, agreement ? (this.isHonor ? "another unit than the guarantee's" : "another unit than the deal's")
        : "another unit than the note's");
      return;
    }
    const nft = hexToBytes(terms.tracker_nft_id), denomination = terms.denomination;
    const issuer = hexToBytes(keys[0]);
    const recipient = {from: hexToBytes(keys[1]), to: hexToBytes(keys[2])};
    const before = {from: x, to: y}, after = {from: x - amount, to: y + amount}, beforeTs = {from: px, to: py};
    for (const [f, signer, edge, slot] of TRANSFER_SIGNATURES) {
      const message = slot === 'prior' ? priorAckMessage(issuer, recipient[edge], before[edge], beforeTs[edge], ts, nft, denomination)
        : noteMessage(issuer, recipient[edge], after[edge], ts, nft, denomination);
      this.signature(`${name}.${f}`, field(t, f), message, t[signer], slot === 'prior' ? 'prior acknowledgment' : 'note');
    }
  }

  // The server's unsigned read of a shared reserve, strictly read: never an amount for one holder, nothing locked.
  observation(backing, contradictions) {
    const o = field(backing, 'collateral_observation');
    if (isNull(o)) return null;
    const terms = this.surety;
    if (!(isDict(o) && terms && field(terms, 'backing_level') === 'shared_reserve')) {
      contradictions.push('a collateral observation without signed shared_reserve terms');
      return null;
    }
    const status = field(o, 'status'), tip = natural(field(o, 'tip_height')), at = isoUtcMs(field(o, 'checked_at'));
    const amounts = [field(o, 'available_amount'), field(o, 'exclusively_locked')];
    if (!OBSERVATION_STATUSES.includes(status) || at === null) contradictions.push('the collateral observation has no known status and time');
    if (field(o, 'box_id') !== terms.collateral_ref.box_id) contradictions.push('the collateral observation is of another box than the signed one');
    if (amounts.some(v => v !== null && v !== 0)) contradictions.push('a shared reserve has no amount available to one holder and nothing locked for it');
    return {
      status: OBSERVATION_STATUSES.includes(status) ? status : null, checked_at: at !== null ? o.checked_at : null, tip_height: tip,
      box_id: matches(HEX64, field(o, 'box_id')) ? o.box_id : null, reason: matches(/^[a-z_]{1,40}$/, field(o, 'reason')) ? o.reason : null,
      signed: false,
    };
  }

  // What only the server says, read strictly (no free text is passed on), and where it contradicts the receipt.
  serverClaims(attestation, backing, window, agreement, nowMs) {
    const {slice: sl, holder} = this;
    const movable = natural(field(attestation, 'movable_units')), covered = natural(field(attestation, 'covered_units'));
    const state = field(attestation, 'guarantee_state'), asOf = isoUtcMs(field(attestation, 'as_of'));
    const journalSeq = natural(field(attestation, 'journal_seq')), trackerState = field(attestation, 'tracker_state');
    const knownState = typeof state === 'string' && GUARANTEE_STATES.includes(state) ? state : null;
    const problems = [];
    if (asOf === null) problems.push('as_of is not an ISO 8601 UTC time');
    if (journalSeq === null) problems.push('journal_seq is not a whole number');
    if (movable === null || covered === null) problems.push('movable_units and covered_units must be whole numbers');
    if (!isNull(state) && knownState === null) problems.push('guarantee_state is not a guarantee state');
    this.check('server_attestation', problems.length === 0, problems.join('; ') || 'an unsigned server statement');
    const portable = Object.hasOwn(PORTABLE_BACKING, backing.type);
    const claimed = portable ? positive(field(backing, 'covered_units')) : 0;
    const contradictions = [];
    if (movable !== null && movable > sl.amount) contradictions.push('more movable units than the slice holds');
    if (covered !== null && covered > sl.amount) contradictions.push('more covered units than the slice holds');
    if (covered !== null && claimed !== null && covered !== claimed) contradictions.push("the attested covered units are not the backing's");
    if (portable && state !== 'active') contradictions.push('portable cover under a guarantee the server does not call active');
    if (!portable && !isNull(state)) contradictions.push('a guarantee state without a portable guarantee');
    if (window && asOf !== null && asOf >= window.expires_at) contradictions.push('cover claimed as of a time after the signed expiry');
    const original = field(attestation, 'holder_is_original_creditor');
    if (agreement && typeof original === 'boolean' && original !== (holder.id === agreement.payee.id)) {
      contradictions.push(this.isHonor ? 'holder_is_original_creditor contradicts the honor record' : 'holder_is_original_creditor contradicts the agreement');
    }
    const observed = backing.type === 'portable_guarantee_v3' ? this.observation(backing, contradictions) : null;
    this.check('server_claims.consistent', contradictions.length === 0, contradictions.join('; ') || 'no contradiction within the receipt');
    let cover = null;
    if (portable && window) cover = nowMs >= window.expires_at ? 'expired' : nowMs < window.due_at ? 'before_due' : 'within_window';
    const age = asOf === null ? null : Math.floor((nowMs - asOf) / 1000);
    return {
      signed: false, issuer: this.issuer, holder, slice: sl, backing_type: backing.type,
      as_of: asOf !== null ? attestation.as_of : null, age_seconds: age,
      stale: age !== null && age > Math.floor(NOTE_RECEIPT_STALE_MS / 1000), journal_seq: journalSeq,
      tracker_state: matches(/^(?:ergo-box|tracker-digest):[0-9a-f]{2,80}$/, trackerState) ? trackerState : null,
      movable_units: movable, covered_units: covered, guarantee_state: knownState,
      cover_by_signed_dates: cover, contradictions,
      ...(backing.type === 'portable_guarantee_v3' ? {collateral_observation: observed} : {}),
    };
  }

  // Every check; returns [server_claims or null, the limitations particular to this receipt].
  run(receipt, nowMs) {
    if (!isDict(receipt)) {
      this.check('receipt', false, 'a receipt is a JSON object');
      return [null, []];
    }
    if (!this.check('receipt.protocol', field(receipt, 'protocol') === NOTE_RECEIPT_PROTOCOL, `protocol ${NOTE_RECEIPT_PROTOCOL}`)) return [null, []];
    const network = field(receipt, 'network');
    if (!this.check('receipt.network', typeof network === 'string' && Object.hasOwn(NETWORKS, network), 'a Valun network this client knows')) return [null, []];
    this.network = network;
    const issuer = this.person(receipt, 'issuer'), holder = this.person(receipt, 'holder');
    const sl = isDict(field(receipt, 'slice')) ? receipt.slice : {};
    const amount = positive(field(sl, 'amount')), unit = NETWORKS[network].unit;
    // The note of a deal (origin_deal_id vd_..., no call), or (M-124) the note a backer issued when it honored a guarantee
    // call (origin_deal_id null, origin_call_id vgc_...).
    const called = isNull(field(sl, 'origin_deal_id')) && !isNull(field(sl, 'origin_call_id'));
    const originOk = (matches(DEAL_ID, field(sl, 'origin_deal_id')) && isNull(field(sl, 'origin_call_id')))
      || (isNull(field(sl, 'origin_deal_id')) && matches(CALL_ID, field(sl, 'origin_call_id')));
    const ok = this.check('receipt.slice', amount !== null && originOk
      && matches(LOT_ID, field(sl, 'lot_id')) && field(sl, 'unit') === unit, `a ${called ? 'call' : 'deal'} id, a lot id and a positive whole amount of ${unit}`);
    if (!(issuer && holder && ok)) return [null, []];
    if (!this.check('receipt.issuer_is_not_holder', issuer.id !== holder.id && issuer.pubkey !== holder.pubkey, 'nobody holds its own note')) return [null, []];
    this.issuer = issuer;
    this.holder = holder;
    this.isHonor = called;
    this.laterCreditor = false;
    this.slice = called ? {lot_id: sl.lot_id, origin_deal_id: null, origin_call_id: sl.origin_call_id, amount, unit}
      : {lot_id: sl.lot_id, origin_deal_id: sl.origin_deal_id, amount, unit};
    const origin = field(receipt, 'origin'), backing = field(receipt, 'backing'), attestation = field(receipt, 'server_attestation');
    const chain = Object.hasOwn(receipt, 'transfer_chain') ? receipt.transfer_chain : [];
    if (!this.check('receipt.shape', isDict(origin) && isDict(backing) && isDict(attestation) && Array.isArray(chain),
      'origin, backing and server_attestation objects, transfer_chain a list')) return [null, []];
    const kind = field(backing, 'type');
    if (!this.check('backing.type', typeof kind === 'string' && NOTE_RECEIPT_BACKING.includes(kind), 'a known backing type')) return [null, []];
    if (!this.check('transfer_chain.length', chain.length <= NOTE_RECEIPT_MAX_TRANSFERS, `at most ${NOTE_RECEIPT_MAX_TRANSFERS} transfers`)) return [null, []];
    let agreement;
    if (called) {
      // M-124: an honor note has no deal agreement; its call's honor record stands in its place.
      if (!isNull(field(origin, 'agreement'))) this.check('origin.agreement', false, 'an honor receipt has no deal agreement (origin.agreement must be null)');
      agreement = this.honor(field(origin, 'honor'));
    } else {
      agreement = this.agreement(field(origin, 'agreement'));
    }
    this.issuance(field(origin, 'issuance'), agreement);
    const window = Object.hasOwn(PORTABLE_BACKING, kind) ? this.guarantee(backing, agreement) : null;
    chain.forEach((t, n) => this.transfer(n, t, agreement));
    const claims = this.serverClaims(attestation, backing, window, agreement, nowMs);
    const limits = [];
    if (claims.cover_by_signed_dates === 'expired') limits.push("By your clock the guarantee's signed expires_at has passed: it takes no new call.");
    if (claims.cover_by_signed_dates === 'before_due') limits.push('The guarantee can be called only from its signed due_at.');
    if (Object.hasOwn(PORTABLE_BACKING, kind)) {
      limits.push("covered_units is the server's FIFO allocation, not signed by the backer; calls, releases and "
        + "other holders' cover are not shown.");
      if (this.laterCreditor) {
        limits.push("The guarantee names a later holder as creditor (not the origin deal's payee): that it held "
          + "unpaid units of this deal's note when the guarantee took effect is the server's lot-ledger "
          + "record, not proven by a signature in this receipt.");
      }
    }
    if (this.surety && this.surety.backing_level === 'shared_reserve') {
      limits.push(`The signatures cover a shared reserve reference (box ${this.surety.collateral_ref.box_id}), `
        + "which is not locked for this guarantee: every note of the backer's key can draw on it, and its owner "
        + 'can start a refund. Nothing offline shows that the box exists, is a reserve, is unspent, confirmed, free '
        + 'of a refund or collectible: on a trusted Ergo testnet node check its contract (contract_hash), that '
        + "its owner (R4) is the backer's key and that it is unspent, and read the tracker and the lots, before "
        + "relying on it. collateral_observation is the server's unsigned read.");
    }
    if (this.surety && this.surety.backing_level === 'promise_only') limits.push('Backing level promise_only: the signed terms name no collateral.');
    if (this.surety) limits.push('The surety fee is a signed term: nothing here shows it was paid.');
    if (kind === 'creditor_bound_not_portable') limits.push('Its backing stays with one creditor: it does not follow a transfer to you.');
    if (kind === 'ergo_reserve' || kind === 'sats_htlc_lock') limits.push('Reserve evidence has no verifier yet: it is unverified. Do not treat the note as funded.');
    if (called) {
      if (isNull(field(origin, 'honor'))) limits.push(NOTE_RECEIPT_NO_HONOR);
      if (agreement && holder.id !== agreement.payee.id && chain.length === 0) {
        limits.push("No signature in this receipt shows how the units reached this holder (it is not the call's caller).");
      }
    } else {
      if (isNull(field(origin, 'agreement'))) limits.push(NOTE_RECEIPT_NO_AGREEMENT);
      if (agreement && holder.id !== agreement.payee.id && chain.length === 0) {
        limits.push("No signature in this receipt shows how the units reached this holder (it is not the deal's payee).");
      }
    }
    if (chain.length) {
      limits.push('Transfer signatures prove those signatures, not that the tracker applied the transfers, nor that '
        + (called ? "they carried this call's units" : "they carried this deal's units") + " (FIFO provenance is the server's record).");
    }
    const signed = field(attestation, 'signed');
    if (signed !== null && signed !== false) limits.push("This version verifies no server signature: the server's statement counts as unsigned.");
    if (claims.stale) limits.push(`The server's statement is ${Math.floor(claims.age_seconds / 60)} minutes old.`);
    if (claims.age_seconds !== null && claims.age_seconds < -Math.floor(NOTE_RECEIPT_STALE_MS / 1000)) {
      limits.push("The server's statement is dated after your clock: one of the two clocks is wrong.");
    }
    return [claims, limits];
  }
}

// The clock a note receipt's signed dates are judged at: whole epoch milliseconds that a Date can hold (its time value
// range, 8.64e15 ms either side of 1970, inside the safe integers, so every comparison and age is the same number in both
// clients). Anything else (a boolean, text, NaN, an infinity, a fraction, an array or an object) is no clock: NaN compares
// false with every date, which would make an unusable clock read as within the guarantee's window. Python:
// records.note_receipt_clock and its constants.
export const NOTE_RECEIPT_CLOCK_LIMIT_MS = 8.64e15;
export const INVALID_CLOCK = 'invalid_clock';
export const INVALID_CLOCK_DETAIL = 'invalid_clock: the clock must be whole epoch milliseconds that a JavaScript Date can hold (a '
  + 'safe integer, at most 8.64e15 from 1970); nothing else was checked';

/** nowMs as the epoch milliseconds verifyNoteReceipt judges dates at (null or undefined: this computer's clock), or null
 * when it is no clock. -0 is 0. */
export function noteReceiptClock(nowMs) {
  if (nowMs === null || nowMs === undefined) return Date.now();
  return Number.isSafeInteger(nowMs) && Math.abs(nowMs) <= NOTE_RECEIPT_CLOCK_LIMIT_MS ? nowMs + 0 : null;
}

/**
 * Check a valun-note-receipt/1 offline (the Python records.verify_note_receipt). Returns
 * {valid, status, instrument_verified, signature_checks, errors, server_claims, reserve_proof,
 * live_collateral_proven_offline, limitations}. live_collateral_proven_offline is always false: signatures never show a
 * box's state. status: 'verified' (every piece of evidence it claims is there and checks), 'incomplete' (some is not
 * there: an absent proof is unavailable, never valid) or 'invalid'; valid is status === 'verified'.
 * instrument_verified (M-115): the signatures of the note itself verified, nothing failed, and nothing is missing but
 * the origin agreement (its two parties may keep their deal private) or, for the note a backer issued honoring a
 * guarantee call (M-124: slice.origin_call_id), the call's honor record (origin.honor, its parties' to show): the
 * issuer's note and, for portable cover, the guarantee's hash and both signatures. A disclosed honor record is checked
 * like an agreement: the guarantee's hash and offer and acceptance, the caller's call and the backer's honor, each over
 * the message rebuilt here. signature_checks: [{check, ok (true, false, or null: unavailable), detail}].
 * server_claims: what only the server says (null when the receipt cannot be read). reserve_proof: 'unavailable' (none
 * in the receipt) or 'unverified' (reserve or HTLC evidence, or a signed shared reserve reference: no offline
 * verifier). nowMs: the time the signed dates are judged at (default: this computer's clock), whole epoch milliseconds
 * (noteReceiptClock); any other value is refused before anything is read: status 'invalid', the one failed check
 * 'clock' and reason 'invalid_clock' (the only result that carries a reason). It reads no network and does not throw
 * for a malformed receipt or clock.
 */
export function verifyNoteReceipt(receipt, {nowMs = null} = {}) {
  const now = noteReceiptClock(nowMs);
  const report = new Receipt();
  let claims = null, limits = [];
  if (now === null) report.check('clock', false, INVALID_CLOCK_DETAIL);
  else {
    try {
      [claims, limits] = report.run(receipt, now);
    } catch {
      report.check('receipt', false, 'it cannot be read');
    }
  }
  const status = report.errors.length ? 'invalid' : report.missing.length ? 'incomplete' : 'verified';
  const backing = isDict(field(receipt, 'backing')) ? receipt.backing : {};
  const terms = isDict(field(backing, 'terms')) ? backing.terms : {};
  const referenced = ['ergo_reserve', 'sats_htlc_lock'].includes(field(backing, 'type'))
    || (field(backing, 'type') === 'portable_guarantee_v3' && field(terms, 'backing_level') === 'shared_reserve');
  const passed = new Set(report.checks.filter(c => c.ok === true).map(c => c.check));
  const portable = typeof field(backing, 'type') === 'string' && Object.hasOwn(PORTABLE_BACKING, backing.type);
  const instrument = !report.errors.length && report.missing.every(m => m.startsWith('origin.agreement') || m.startsWith('origin.honor'))
    && passed.has('origin.issuance.signature')
    && (!portable || ['terms_hash', 'offer_signature', 'accept_signature'].every(k => passed.has(`backing.${k}`)));
  return {
    valid: status === 'verified',
    status,
    instrument_verified: instrument,
    signature_checks: report.checks,
    errors: report.errors,
    server_claims: claims,
    reserve_proof: referenced ? 'unverified' : 'unavailable',
    live_collateral_proven_offline: false,
    limitations: [...limits, ...NOTE_RECEIPT_LIMITS],
    ...(now === null ? {reason: INVALID_CLOCK} : {}),
  };
}

// Owner-signed spending mandates. The envelope is evidence; room and balances remain server observations.
// Every refusal below (validateMandateBody, parseMandateEnvelope, verifyMandateOffline and strictJson) is checked in the
// order, and worded word for word, as python/src/valun/records.py checks and words it, so a failed check's detail is the
// same text in both clients (test/mandates.test.js replays the Python reports in fixtures/mandate-parity-python.json).
export const MANDATE_PROTOCOL = 'valun-mandate/1';
const mandateMatch = (re, value) => typeof value === 'string' && re.exec(value)?.[0] === value;
const MANDATE_CATEGORY = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const MANDATE_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
/** The milliseconds of a real date written YYYY-MM-DDTHH:mm:ss.sssZ (years 0001 to 9999), else null. */
const mandateDateMs = value => {
  if (typeof value !== 'string' || !MANDATE_DATE.test(value)) return null;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && new Date(ms).getUTCFullYear() >= 1 && new Date(ms).toISOString() === value ? ms : null;
};
const mandateDate = value => mandateDateMs(value) !== null;
/** records._mandate_date: a mandate date's milliseconds, or ValueError in the Python client's words. */
function checkedMandateDate(value) {
  if (typeof value !== 'string' || !MANDATE_DATE.test(value)) throw valueError('mandate dates must be YYYY-MM-DDTHH:mm:ss.sssZ');
  const ms = mandateDateMs(value);
  if (ms === null) throw valueError('invalid mandate date');
  return ms;
}
/** records._mandate_keys: `value` is an object with exactly these keys (space-separated, as the message lists them). */
function mandateKeys(value, keys, label) {
  const want = keys.split(' ');
  if (!isDict(value) || Object.keys(value).length !== want.length || !want.every(k => Object.hasOwn(value, k))) {
    throw valueError(`${label} must contain exactly: ${keys}`);
  }
}
/** records._mandate_integer: a positive safe integer (or, when nullable, null). */
function mandateInteger(value, name, nullable = false) {
  if (nullable && value === null) return;
  if (positive(value) === null) throw valueError(`${name} must be a positive safe integer${nullable ? ' or null' : ''}`);
}
/** Validate every signed field; returns a detached body and throws ValueError on malformed input (port of
 * records.validate_mandate_body: the same checks, in the same order, in the same words). */
export function validateMandateBody(body) {
  mandateKeys(body, 'protocol network tracker_nft_id unit owner agent caps scope backing valid_from expires_at nonce', 'body');
  if (body.protocol !== MANDATE_PROTOCOL) throw valueError('unsupported mandate protocol');
  if (typeof body.network !== 'string' || !body.network || typeof body.unit !== 'string' || !body.unit) {
    throw valueError('mandate network and unit must be nonempty text');
  }
  if (!mandateMatch(HEX64, body.tracker_nft_id) || !mandateMatch(/^[0-9a-f]{32}$/, body.nonce)) throw valueError('mandate tracker or nonce is malformed');
  for (const role of ['owner', 'agent']) {
    const party = body[role];
    mandateKeys(party, 'participant_id pubkey', role);
    if (!mandateMatch(PERSON_ID, party.participant_id) || !mandateMatch(PUBKEY, party.pubkey)) {
      throw valueError(`${role} must name a participant id and compressed public key`);
    }
    validatePublicKey(hexToBytes(party.pubkey));
  }
  if (body.owner.participant_id === body.agent.participant_id || body.owner.pubkey === body.agent.pubkey) throw valueError('owner and agent must be distinct');
  const caps = body.caps;
  mandateKeys(caps, 'per_deal outstanding per_period period_seconds lifetime', 'caps');
  for (const name of Object.keys(caps)) mandateInteger(caps[name], `caps.${name}`, ['per_period', 'period_seconds', 'lifetime'].includes(name));
  if ((caps.per_period === null) !== (caps.period_seconds === null)) throw valueError('per_period and period_seconds must both be set or both null');
  const scope = body.scope;
  mandateKeys(scope, 'categories counterparties only_own_proposals max_offer_ttl_seconds', 'scope');
  for (const [name, re] of [['categories', MANDATE_CATEGORY], ['counterparties', PERSON_ID]]) {
    const value = scope[name];
    if (value === 'any') continue;
    if (!Array.isArray(value) || !value.every(v => mandateMatch(re, v)) || value.some((v, i) => i > 0 && value[i - 1] >= v)) {
      throw valueError(`scope.${name} must be any or a sorted, deduplicated array`);
    }
  }
  if (typeof scope.only_own_proposals !== 'boolean') throw valueError('only_own_proposals must be a boolean');
  mandateInteger(scope.max_offer_ttl_seconds, 'max_offer_ttl_seconds');
  mandateKeys(body.backing, 'owner_cover', 'backing');
  const start = checkedMandateDate(body.valid_from), end = checkedMandateDate(body.expires_at);
  if (end <= start) throw valueError('expires_at must be after valid_from');
  const cover = body.backing.owner_cover;
  if (cover !== null) {
    mandateKeys(cover, 'cap_total call_after_hours honor_within_hours expires_at', 'owner_cover');
    for (const name of ['cap_total', 'call_after_hours', 'honor_within_hours']) mandateInteger(cover[name], `owner_cover.${name}`);
    if (checkedMandateDate(cover.expires_at) < end) throw valueError('owner cover must not expire before the mandate');
  }
  return JSON.parse(canonical(signedValue(body)));
}
/** Builder accepts snake_case wire fields, plus flat cap/scope/owner-cover options. */
export function buildMandateBody(options) {
  const o = options ?? {}, c = o.caps ?? {}, s = o.scope ?? {};
  const party = p => ({participant_id: p?.participant_id ?? p?.id, pubkey: p?.pubkey});
  const list = v => Array.isArray(v) ? [...new Set(v)].sort() : v;
  if (o.owner_cover != null && o.cap_total != null) throw valueError('give owner_cover or cap_total, not both');
  const date = v => v instanceof Date ? v.toISOString() : v;
  const cover = o.backing?.owner_cover ?? o.owner_cover ?? (o.cap_total == null ? null : {cap_total: o.cap_total,
    expires_at: o.cover_expires_at ?? o.expires_at, call_after_hours: o.call_after_hours, honor_within_hours: o.honor_within_hours});
  return validateMandateBody({protocol: MANDATE_PROTOCOL, network: o.network ?? TESTNET,
    tracker_nft_id: o.tracker_nft_id, unit: o.unit ?? NETWORKS[o.network ?? TESTNET]?.unit,
    owner: party(o.owner), agent: party(o.agent),
    caps: {per_deal: c.per_deal ?? o.per_deal, outstanding: c.outstanding ?? o.outstanding,
      per_period: c.per_period ?? o.per_period ?? null, period_seconds: c.period_seconds ?? o.period_seconds ?? null,
      lifetime: c.lifetime ?? o.lifetime ?? null},
    scope: {categories: list(s.categories ?? o.categories ?? 'any'), counterparties: list(s.counterparties ?? o.counterparties ?? 'any'),
      only_own_proposals: s.only_own_proposals ?? o.only_own_proposals ?? true,
      max_offer_ttl_seconds: s.max_offer_ttl_seconds ?? o.max_offer_ttl_seconds ?? 7200},
    backing: {owner_cover: cover === null ? null : {cap_total: cover.cap_total,
      call_after_hours: cover.call_after_hours ?? o.call_after_hours ?? 24, honor_within_hours: cover.honor_within_hours ?? o.honor_within_hours ?? 72, expires_at: date(cover.expires_at ?? o.cover_expires_at ?? o.expires_at)}},
    valid_from: date(o.valid_from ?? new Date()), expires_at: date(o.expires_at), nonce: o.nonce ?? bytesToHex(randomBytes(16))});
}
export function mandateHash(body) { return sha256Hex(canonical(validateMandateBody(body))); }
export function mandateIdOf(body) { return `vm_${mandateHash(body)}`; }
/** Every statement is text encoded directly as UTF-8 for Basis Schnorr, never a prehashed signature message. */
export function mandateStatements(bodyOrHash, {recorded_at, revoked_at, deal_id, call_id, amount} = {}) {
  const h = typeof bodyOrHash === 'string' ? bodyOrHash : mandateHash(bodyOrHash);
  if (!mandateMatch(HEX64, h)) throw valueError('invalid mandate hash');
  const prefix = kind => `valun-pilot/mandate-${kind}/1\n${h}`;
  const out = {grant: prefix('grant'), ack: prefix('ack')};
  if (recorded_at != null && !mandateDate(recorded_at)) throw valueError('invalid recording date');
  if (revoked_at != null && !mandateDate(revoked_at)) throw valueError('invalid revocation date');
  if (recorded_at != null) out.record = `${prefix('record')}\n${recorded_at}`;
  if (revoked_at != null) out.revoke = `${prefix('revoke')}\n${revoked_at}`;
  if (call_id != null || amount != null || deal_id != null) {
    if (!mandateMatch(/^vmc_[0-9a-f]{16}$/, call_id) || positive(amount) === null) throw valueError('invalid call id or amount');
    out.honor = `${prefix('honor')}\n${call_id}\n${amount}`;
    if (deal_id != null && !mandateMatch(DEAL_ID, deal_id)) throw valueError('invalid deal id');
    if (deal_id != null) out.call = `${prefix('call')}\n${deal_id}\n${call_id}\n${amount}`;
  }
  return out;
}
/** The value of JSON text, refusing a duplicate key (including escaped spellings and nested objects), NaN or Infinity, a
 * number beyond the range of a double (JSON.parse would read Infinity, and JSON.stringify would then write it as null),
 * a malformed string (in these words, not the engine's), and nesting deeper than MANDATE_JSON_DEPTH; throws ValueError.
 * records._strict_json is its port: the same grammar and the same words. */
const MANDATE_JSON_DEPTH = 24;
function strictJson(input) {
  let pos = 0;
  const ws = () => { while (/[\t\n\r ]/.test(input[pos] ?? '\0')) pos++; };
  const string = () => {
    const start = pos++;
    while (pos < input.length) {
      if (input[pos] === '\\') { pos += 2; continue; }
      if (input[pos++] === '"') {
        try { return JSON.parse(input.slice(start, pos)); } catch { throw valueError('invalid JSON string'); }
      }
    }
    throw valueError('unterminated JSON string');
  };
  const value = depth => {
    if (depth > MANDATE_JSON_DEPTH) throw valueError('mandate JSON is too deeply nested');
    ws();
    if (input[pos] === '"') return string();
    if (input[pos] === '{' || input[pos] === '[') {
      const object = input[pos++] === '{', out = object ? Object.create(null) : [], seen = new Set(), end = object ? '}' : ']';
      ws(); if (input[pos] === end) { pos++; return out; }
      for (;;) {
        ws(); let key;
        if (object) {
          if (input[pos] !== '"') throw valueError('expected JSON key');
          key = string(); if (seen.has(key)) throw valueError(`duplicate JSON key: ${key}`); seen.add(key);
          ws(); if (input[pos++] !== ':') throw valueError('expected JSON colon');
        }
        const v = value(depth + 1); if (object) out[key] = v; else out.push(v);
        ws(); const ch = input[pos++]; if (ch === end) return out;
        if (ch !== ',') throw valueError('expected JSON comma');
      }
    }
    const match = /^(?:null|true|false|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(input.slice(pos));
    if (!match) throw valueError('invalid JSON value');
    pos += match[0].length;
    const scalar = JSON.parse(match[0]);
    if (typeof scalar === 'number' && !Number.isFinite(scalar)) throw valueError('JSON number out of range');
    return scalar;
  };
  const result = value(0); ws(); if (pos !== input.length) throw valueError('trailing JSON content');
  return JSON.parse(JSON.stringify(result));
}
/** Parse JSON without silently accepting duplicate keys (including escaped spellings and nested objects). Port of
 * records.parse_mandate_envelope: the same checks, in the same order, in the same words. */
export function parseMandateEnvelope(input) {
  const value = typeof input === 'string' ? strictJson(input) : input;
  mandateKeys(value, 'mandate_id body signatures revocation', 'mandate envelope');
  validateMandateBody(value.body);
  if (!mandateMatch(/^vm_[0-9a-f]{64}$/, value.mandate_id)) throw valueError('malformed mandate_id');
  const sigs = value.signatures;
  if (!isDict(sigs) || !Object.hasOwn(sigs, 'grant') || Object.keys(sigs).some(k => !['grant', 'ack', 'record'].includes(k))) {
    throw valueError('signatures must contain grant and optional ack and record');
  }
  for (const kind of ['grant', 'ack']) {
    if (Object.hasOwn(sigs, kind) && !mandateMatch(SIGNATURE, sigs[kind])) throw valueError(`malformed ${kind} signature`);
  }
  if (Object.hasOwn(sigs, 'record')) {
    const r = sigs.record;
    mandateKeys(r, 'recorded_at server_pubkey signature', 'record');
    checkedMandateDate(r.recorded_at);
    if (!mandateMatch(PUBKEY, r.server_pubkey) || !mandateMatch(SIGNATURE, r.signature)) throw valueError('malformed record key or signature');
  }
  if (value.revocation !== null) {
    const r = value.revocation;
    mandateKeys(r, 'revoked_at signature', 'revocation');
    checkedMandateDate(r.revoked_at);
    if (!mandateMatch(SIGNATURE, r.signature)) throw valueError('malformed revocation signature');
  }
  return structuredClone(value);
}
/** The time a mandate's dates are judged at, in epoch milliseconds (records._verification_ms takes it the same way):
 * null (this computer's clock), a canonical date, a finite number of epoch milliseconds, or a Date. */
function verificationMs(now) {
  let ms = now;
  if (now === null) ms = Date.now();
  else if (now instanceof Date) ms = now.getTime();
  else if (typeof now === 'string') {
    ms = mandateDateMs(now);
    if (ms === null) throw valueError('now must be a canonical date');
  }
  if (typeof ms !== 'number' || !Number.isFinite(ms)) throw valueError('invalid verification time');
  return ms;
}
/** Offline evidence check. A trusted server key is required; its key inside an envelope is never a trust anchor. */
export function verifyMandateOffline(input, {server_pubkey = null, now = null} = {}) {
  const out = {protocol: MANDATE_PROTOCOL, ok: false, status: 'invalid', in_force: false, mandate_id: null, mandate_hash: null,
    revoked: false, revoked_at: null, checks: [], what_this_means: [
      'Signatures prove the statements signed by these keys, not participant identity or solvency.',
      'An offline envelope does not prove remaining room or the absence of a later revocation.']};
  const check = (name, ok, detail) => { out.checks.push({name, ok, detail}); return ok; };
  const signed = (pk, message, signature) => {
    try { return mandateMatch(SIGNATURE, signature) && basisVerify(hexToBytes(signature), utf8(message), hexToBytes(pk)); } catch { return false; }
  };
  try {
    const env = parseMandateEnvelope(input), body = env.body, sigs = env.signatures;
    check('body', true, 'Exact valun-mandate/1 body and canonical dates');
    const h = mandateHash(body);
    out.mandate_id = env.mandate_id; out.mandate_hash = h;
    check('mandate_id', env.mandate_id === `vm_${h}`, 'SHA-256 of canonical body');
    const texts = mandateStatements(h);
    for (const [kind, role] of [['grant', 'owner'], ['ack', 'agent']]) check(kind, signed(body[role].pubkey, texts[kind], sigs[kind]), `${role} signature`);
    const rec = sigs.record ?? {};
    check('record', Boolean(rec.recorded_at) && signed(rec.server_pubkey, mandateStatements(h, {recorded_at: rec.recorded_at}).record, rec.signature),
      'Server signature over the mandate hash and recorded time');
    check('server_key', mandateMatch(PUBKEY, server_pubkey) && rec.server_pubkey === server_pubkey,
      'Record key matches the independently supplied server key');
    if (env.revocation !== null) {
      const r = env.revocation;
      const valid = signed(body.owner.pubkey, mandateStatements(h, {revoked_at: r.revoked_at}).revoke, r.signature);
      check('revocation', valid, 'Owner signature over the mandate hash and revoked time');
      if (valid) { out.revoked = true; out.revoked_at = r.revoked_at; }
    }
    const nowMs = verificationMs(now);
    out.ok = out.checks.every(c => c.ok === true);
    if (out.ok) {
      out.status = out.revoked ? 'revoked' : nowMs < Date.parse(body.valid_from) ? 'not_yet_valid'
        : nowMs >= Date.parse(body.expires_at) ? 'expired' : 'active';
      out.in_force = out.status === 'active';
    }
  } catch (e) { check('envelope', false, e.message); }
  return out;
}
/** M-137: what verifyMandateAnswer adds to its report when it read the envelope out of a saved mandate answer. */
export const MANDATE_ANSWER_WORDS = 'Read from the "mandate" field of a saved mandate answer (what valun mandate show and valun_mandate '
  + "show print): the answer's other fields (answer_fields_not_checked) are the server's unsigned claims, not checked here.";
/** {envelope, fields}: the envelope in the "mandate" field of a saved mandate answer ({mandate: envelope, status, room, ...}:
 * an object, or its JSON text, with a "mandate" object and no "body") and the answer's other keys, sorted; otherwise the
 * input as it was given, fields null. Text strictJson cannot read is no answer (the verifier then says why it is no envelope
 * either). Port of the Python records._mandate_answer. */
function mandateAnswer(input) {
  let value = input;
  if (typeof input === 'string') {
    try { value = strictJson(input); } catch { return {envelope: input, fields: null}; }
  }
  if (isDict(value) && !Object.hasOwn(value, 'body') && Object.hasOwn(value, 'mandate') && isDict(value.mandate)) {
    // Code point order, as the Python sorted() (Wave 33 parity sweep: .sort() is UTF-16 order).
    return {envelope: value.mandate, fields: Object.keys(value).filter(k => k !== 'mandate').sort(cmpCodePoints)};
  }
  return {envelope: input, fields: null};
}
/** verifyMandateOffline of a mandate envelope, or (M-137) of the envelope a saved mandate answer holds: the JSON that
 * `valun mandate show`, valun_mandate show and GET /pilot/v1/mandates/{id} give, {mandate: envelope, status, room, ...}.
 * Only the envelope is verified, as strictly as verifyMandateOffline verifies it: the answer's other fields are the
 * server's unsigned claims, named in the report's answer_fields_not_checked (and its what_this_means). Anything that is
 * not such an answer is verified exactly as verifyMandateOffline verifies it. */
export function verifyMandateAnswer(input, {server_pubkey = null, now = null} = {}) {
  const {envelope, fields} = mandateAnswer(input);
  const out = verifyMandateOffline(envelope, {server_pubkey, now});
  if (fields !== null) {
    out.answer_fields_not_checked = fields;
    out.what_this_means.push(MANDATE_ANSWER_WORDS);
  }
  return out;
}
