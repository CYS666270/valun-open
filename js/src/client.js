// Valun pilot client: the participant side. Holds the participant's signing key locally and talks to a Valun server.
//
// A port of the Python reference client (python/src/valun/client.py). Trust model: the server is not trusted to tell
// this client what to sign. Before signing, the client recomputes the terms hash itself, checks the counterparty's
// signature against the key in the public directory, and checks credit-note templates against the agreed price and its
// own records of the edges it is party to (records.js). The key and the agent token live in a store and are never
// returned by any method, logged, or put into an error.
//
// Records (as in the Python client): a credit note is recorded as pending before it is sent, and confirmed only when
// the server answers note_issued (or a later read shows it applied); a held note an owner rejects is simply dropped
// (OQ-23). Every change to the records goes through store.update(fn) when the store has it (FileStore: under the
// profile lock shared with the Python client), and one Client makes its changes one after another (a promise chain),
// so concurrent calls never lose each other's records.

import {sign, verifyHex, validatePublicKey, noteMessage, publicKey, generateSecret as defaultGenerateSecret} from './basis.js';
import {bytesToHex, hexToBytes, utf8} from './bytes.js';
import {SignatureError, ValunError} from './errors.js';
import * as nv from './novation.js';
import * as pe from './private_envelope.js';
import * as gh from './gh.js';
import * as pr from './presentment.js';
import {CONSIDERATION, GUARANTEE_BACKING_LEVELS, GUARANTEE_PROTOCOL_V3, NETWORK, NETWORKS, PROTOCOL, TESTNET, UNIT, amountText, canonical, networkOf, reasonProblem, sha256Hex, statement,
  statements, suretyFeeAmount, suretyProblems, termsHash} from './protocol.js';
import {get as pyGet, isDict, or, pyEq, repr, str, strip, truthy, cpSlice, cpLength} from './py.js';
import {CARD_ATTEST_PATH, cardAttestStatement, trackerCommitmentOf} from './card.js';
import {canonicalStrict} from './protocol.js';
import {randomBytes as defaultRandomBytes} from './random.js';
import * as records from './records.js';
import * as ergo from './ergo.js';
import {monitor as monitorOwnAnchors} from './anchor_monitor.js';

/** Phase-one tab receipts acknowledge external satisfaction; they never retire tracker notes. */
export const TAB_PROTOCOL = 'valun-tab-statement/1';
export const TAB_RECEIPT_PROTOCOL = 'valun-tab-receipt/1';
export const TAB_RAILS = Object.freeze(['lightning-regtest', 'lightning-signet', 'ergo-testnet', 'testnet-ack']);
export const TAB_RECEIPT_STATEMENT_PREFIX = 'valun-pilot/tab-receipt/1\n';
export const tabReceiptStatement = hash => `${TAB_RECEIPT_STATEMENT_PREFIX}${hash}`;
const TAB_HEX64 = /^[0-9a-f]{64}$/;
function checkedTab(data) {
  try {
    if (!isDict(data) || !isDict(data.statement) || data.statement.protocol !== TAB_PROTOCOL
        || typeof data.statement_hash !== 'string' || !TAB_HEX64.test(data.statement_hash)
        || sha256Hex(canonical(data.statement)) !== data.statement_hash) throw new Error();
    return data;
  } catch {
    throw new ValunError('invalid_statement', 'the canonical tab statement does not match its statement_hash', undefined, {local: true});
  }
}
const tabWho = who => {
  if (typeof who !== 'string' || !who.trim()) throw new ValunError('invalid_field', 'with: a counterparty id or handle is required', undefined, {local: true});
  return encodeURIComponent(who.trim());
};

const HOUR = 3600_000;
const NOTE_CLOCK_TOLERANCE_MS = 10 * 60_000;
const RFC3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/;

/**
 * Optional state keys a store keeps for this client (every store must keep them; all may be absent), as in the Python
 * client: issued {pair: confirmed total} of this client's outgoing edges (the 0.3 record, kept equal to the records'
 * confirmed total); records (records.js, with records.paid_deals {deal_id: {route, edge, total, timestamp}}: deals a
 * confirmed payment paid, never paid again); pins {tracker_nft_id, denomination} (R13); circulation (novation.js):
 * signed (R4), novated_edges (R12), transfer_attempts (D-1), approved_payments {deal_id: quote_digest}, consent_policy,
 * consent_loop, consents_last_run_ms and consent_log, journal_seq, consents_last_safe_run_ms (decision D-3 a) and
 * consent_roles_declared (the roles the server last took from this client's X-Valun-Features header; '' once it took
 * the empty list, decision D-3 b); guarantee_honors (fix inbox #18) {guarantee_id: {cap, calls: {call_id: {amount, state
 * ('pending', 'honored' or 'failed'), total, timestamp}}}}: the calls this client honored or is honoring as a backer, so
 * it never pays beyond the cap it signed, whatever a server shows. sandbox_tour_done (for the agent layer, 0.7.2): the
 * participant id whose sandbox tour valun_status saw done; its sandbox_next_steps then stays done (agent TOUR_DONE_KEY).
 * subrogations (fix inbox #139): {call_id: {guarantee_id, role ('payer': the holder; 'payee': the backer), amount,
 * attempts [{transfer_id, edge, prior, prior_timestamp, prior_signature, total, timestamp, signed_at, server_ended?}],
 * outcome? ('applied'), applied_transfer_id?}}: the subrogations of guarantee calls this client signed (novation.js), so
 * it never signs a second one of a call that could also apply.
 */
export const CORE_STATE_KEYS = Object.freeze(['issued', 'records', 'signed', 'novated_edges', 'transfer_attempts', 'approved_payments',
  'consent_policy', 'consent_loop', 'consents_last_run_ms', 'consent_log', 'pins', 'journal_seq', 'consents_last_safe_run_ms',
  'consent_roles_declared', 'guarantee_honors', 'sandbox_tour_done', 'subrogations', 'anchor_consents', 'mandate_record_pubkey', 'mandate_honors',
  'setoff_reservations']);
/** Timestamp residues (ts mod 1000) the v3 tracker keeps for other operations: an ordinary note never uses them. */
export const RESERVED_MS_FROM = 995;
/** Guarantees (servers listing guarantees/1; fix inbox #18): the terms protocol and the one kind of cover it has. */
export const GUARANTEE_PROTOCOL = 'valun-guarantee/1';
export const GUARANTEE_PROTOCOL_V2 = 'valun-guarantee/2';
export {GUARANTEE_BACKING_LEVELS, GUARANTEE_PROTOCOL_V3, suretyFeeAmount, suretyProblems};
const SURETY_TERMS = ['backing_level', 'collateral_ref', 'surety_fee'];
export const GUARANTEE_COVERS = 'issuer_debt_to_creditor';
/** The deal mode (fix inbox #29): the terms name the deals they back (terms.deals) and cover only what is unpaid of them. */
export const GUARANTEE_COVERS_DEALS = 'issuer_payment_for_deals';
/** Portable current-holder mode (fix inbox #195b): valun-guarantee/2 with scope 'current_holder_of_deal'. */
export const GUARANTEE_COVERS_DEAL = 'issuer_payment_for_deal';
export const GUARANTEE_SCOPES = Object.freeze(['creditor', 'current_holder_of_deal']);
export const GUARANTEE_ALLOCATION_FIFO = 'fifo';
export const GUARANTEE_MAX_DEALS = 10;
const ORIGIN_DEAL_ID_RE = /^vd_[A-Za-z0-9_.:-]{1,61}$/;
/** The deals a guarantee names (fix inbox #29): 1 to GUARANTEE_MAX_DEALS different deal ids, else ValunError(code). */
function checkDealIds(deals, code) {
  if (!Array.isArray(deals) || deals.length < 1 || deals.length > GUARANTEE_MAX_DEALS || new Set(deals).size !== deals.length
      || !deals.every(d => typeof d === 'string' && DEAL_ID_RE.test(d))) {
    throw new ValunError(code, `deals must be 1 to ${GUARANTEE_MAX_DEALS} different deal ids (vd_ + 16 hex)`);
  }
}
/**
 * The valun-guarantee/3 fields of an offer from its arguments, or null when none is given (the offer is then
 * valun-guarantee/1 or /2). Without suretyFee the fee is zero, naming the issuer. Refused before anything is signed
 * (bad_arguments). The Python client's surety_fields.
 */
export function suretyFields(backingLevel, collateralRef, suretyFee, issuerId, cap, network, unit) {
  const none = v => v === null || v === undefined;
  if (none(backingLevel) && none(collateralRef) && none(suretyFee)) return null;
  if (none(backingLevel)) {
    throw new ValunError('bad_arguments', "collateral_ref and surety_fee need backing_level ('promise_only' or 'shared_reserve'); nothing was signed");
  }
  const fee = none(suretyFee) ? {bps_or_flat: {type: 'bps', value: 0}, payer: issuerId, paid_deal_id: null} : suretyFee;
  const fields = {backing_level: backingLevel, collateral_ref: none(collateralRef) ? null : collateralRef, surety_fee: fee};
  const problems = suretyProblems({...fields, cap: {amount: cap, unit}}, network, unit);
  if (problems.length) throw new ValunError('bad_arguments', `${problems.join('; ')}; nothing was signed`);
  return fields;
}
/**
 * Wave 32 (Boardy #8): portable deal cover is the default (the Python client's default_guarantee_scope). An offer that
 * names its origin deal and no scope is current_holder_of_deal; covers 'issuer_debt_to_creditor' keeps valun-guarantee/1
 * (refused with an origin deal); without an origin deal nothing changes. Returns the scope to use.
 */
export function defaultGuaranteeScope(scope, originDealId, deals = null, covers = null) {
  const none = v => v === null || v === undefined;
  if (!none(covers)) {
    if (![GUARANTEE_COVERS, GUARANTEE_COVERS_DEAL, GUARANTEE_COVERS_DEALS].includes(covers)) {
      throw new ValunError('bad_arguments', "covers must be 'issuer_debt_to_creditor', 'issuer_payment_for_deal' or 'issuer_payment_for_deals'; nothing was signed");
    }
    if (covers === GUARANTEE_COVERS) {
      if (!none(originDealId) || scope === 'current_holder_of_deal') {
        throw new ValunError('bad_arguments', "covers='issuer_debt_to_creditor' covers the named creditor only: it takes no origin_deal_id; nothing was signed");
      }
      return scope;
    }
    if (covers === GUARANTEE_COVERS_DEALS) return scope;
    return none(scope) ? 'current_holder_of_deal' : scope;
  }
  if (none(scope) && !none(originDealId) && none(deals)) return 'current_holder_of_deal';
  return scope;
}

/** Validate optional scope / origin_deal_id / deals combinations (fix inbox #195b) before reading or signing. */
export function checkGuaranteeScope(scope, originDealId, deals = null) {
  if (scope !== null && scope !== undefined && (typeof scope !== 'string' || !GUARANTEE_SCOPES.includes(scope))) {
    throw new ValunError('bad_arguments', "scope must be 'creditor' or 'current_holder_of_deal'; nothing was signed");
  }
  if (originDealId !== null && originDealId !== undefined) {
    if (typeof originDealId !== 'string' || !ORIGIN_DEAL_ID_RE.test(originDealId)) {
      throw new ValunError('bad_arguments', "origin_deal_id must be a deal id starting with 'vd_'; nothing was signed");
    }
    if (deals !== null && deals !== undefined) {
      throw new ValunError('bad_arguments', 'origin_deal_id cannot be combined with deals; nothing was signed');
    }
    if (scope !== 'current_holder_of_deal') {
      throw new ValunError('bad_arguments', "origin_deal_id requires scope='current_holder_of_deal'; nothing was signed");
    }
  }
  if (scope === 'current_holder_of_deal') {
    if (deals !== null && deals !== undefined) {
      throw new ValunError('bad_arguments', "scope='current_holder_of_deal' uses origin_deal_id, not deals; nothing was signed");
    }
    if (originDealId === null || originDealId === undefined) {
      throw new ValunError('bad_arguments', "scope='current_holder_of_deal' requires origin_deal_id; nothing was signed");
    }
  }
}
function callHolderId(c) {
  if (!isObject(c)) return null;
  for (const k of ['holder', 'holder_id', 'caller', 'caller_id', 'by']) {
    const v = pyGet(c, k);
    const pid = isObject(v) ? pyGet(v, 'id') : v;
    if (typeof pid === 'string' && PARTICIPANT_ID_RE.test(pid)) return pid;
  }
  return null;
}
/** state[GUARANTEE_HONORS_KEY][guarantee_id] = {cap, calls: {call_id: {amount, state, total, timestamp}}}. */
export const GUARANTEE_HONORS_KEY = 'guarantee_honors';
// Circulating credit (PROTOCOL.md 18; design 4.1, 6.3, 6.6, 11).
/** 'consents/1;roles=<roles>', sent once GET /info lists circulation/1. */
export const FEATURES_HEADER = 'X-Valun-Features';
/**
 * [policy flag, header role] pairs, in header order. Fix inbox #139: the set-off flag also signs subrogations (the
 * holder's and the backer's consent to move what a backer paid for to it: like a set-off, it moves only what was paid
 * for already), declared as the role 'subrogation'; a server that does not know the role ignores it.
 */
export const CONSENT_ROLES = Object.freeze([Object.freeze(['setoff', 'setoff']), Object.freeze(['as_issuer', 'issuer']),
  Object.freeze(['as_new_creditor', 'creditor']), Object.freeze(['setoff', 'subrogation'])]);
/** The consent roles (novation.ROLES) a run before a read-only tool may sign (decision D-3 a), and the same as header roles. */
export const VALUE_SAFE_ROLES = Object.freeze(['member', 'payee']);
export const VALUE_SAFE_HEADER_ROLES = Object.freeze(['setoff', 'creditor']);
/** processConsents() keeps the last 100 decisions in consent_log. */
export const CONSENT_LOG_MAX = 100;
/** What did not apply is dropped after 7 days (design 11). */
export const RECORDS_KEEP_MS = 7 * 24 * 3600 * 1000;
/** Older unanchored state history may expire after 30 days; latest confirmed and anchored signatures remain. */
export const SIGNATURES_KEEP_MS = 30 * 24 * 3600 * 1000;
/** What the owner can decide about a payment attempt (decision D-2 d). */
export const ATTEMPT_OUTCOMES = Object.freeze(['not_applied', 'applied']);
export const UNRESOLVED_TRANSFER = Object.freeze(['outcome_unknown', 'inconsistent']);
export const LIVE_TRANSFER = Object.freeze(['awaiting_owner', 'collecting', 'applying']);
function validateWait(wait, timeoutS, pollS) {
  if (typeof wait !== 'boolean' || typeof timeoutS !== 'number' || !Number.isFinite(timeoutS) || timeoutS < 1 || timeoutS > 600 ||
      typeof pollS !== 'number' || !Number.isFinite(pollS) || pollS < 0.05 || pollS > 30) {
    throw new ValunError('bad_arguments', 'wait must be a boolean, timeoutS 1..600 and pollS 0.05..30; nothing was signed');
  }
}
function waitClock(sleep) {
  const start = Date.now(); let elapsed = 0;
  return {elapsed: () => sleep ? elapsed : (Date.now() - start) / 1000,
    sleep: async step => { if (sleep) { elapsed += step; await sleep(step); } else await new Promise(r => setTimeout(r, step * 1000)); }};
}
function consentCounts(run) {
  return Object.fromEntries(['signed', 'refused', 'waiting'].map(k => [k, Array.isArray(run?.[k]) ? run[k].length : (typeof run?.[k] === 'number' ? run[k] : 0)]));
}

// Wave 37: the contributor's one-line payout acceptance (Client.acceptPayout, `valun gh accept-payout`; as the Python).
export const PAYOUT_CLAIM_WORD = 'claimed';
export const PAYOUT_CLAIM_TITLE = 'Bounty claim';
export const PAYOUT_AGREED_STATES = Object.freeze(['agreed', 'overdue']);
export const PAYOUT_DELIVERED_STATES = Object.freeze(['delivered', 'payment_due', 'note_failed', 'issuing_note', 'paying_by_transfer',
  'completion_awaiting_owner', 'note_issued', 'paid_by_transfer']);
export const PAYOUT_PAID_STATES = Object.freeze(['note_issued', 'paid_by_transfer']);
export const LOCAL_CHOICES = Object.freeze(['no_server_id', 'server_unknown', 'server_ended']);
/**
 * The transfer states the server sets only before it ever submits a transfer to the tracker (PROTOCOL.md 18.6; valun-app
 * PILOT-API.md "Payment by debt transfer" steps 6-10): void_rejected and void_stale while it waits for the payer's owner
 * (nobody else has signed), cancelled and refused while it collects signatures, expired and void_expired (its collection
 * window passed) and void_key_revoked in either, or in the re-check before its first submission. The server saves
 * `applying` before every tracker call and purges these transfers' signatures, so on its word they never applied. Not
 * failed (it can follow a tracker call), resolved_not_applied (an owner's decision), outcome_unknown, inconsistent,
 * applied or a live state. Only what this client shows and advises uses it (attemptsOverview, resolutionPlan); the payer
 * evaluators (R11) never see it, so the server's word never lets this client sign a payment sooner.
 */
export const NEVER_APPLIED_TRANSFER = Object.freeze(['void_rejected', 'void_stale', 'void_expired', 'expired', 'cancelled', 'refused',
  'void_key_revoked']);
/**
 * Wave 32 red team, RT32-13: the server checks at most 128 slot signatures in one set-off consent, while a valid hub of 14
 * edges with 15 later slots signs 210; later slots go in whole-slot batches of at most this many signatures, one request
 * each (the Python SLOT_SIGNATURES_PER_POST).
 */
export const SLOT_SIGNATURES_PER_POST = 120;

/**
 * [{slot_timestamp, signatures}] in order, cut into batches of whole slots holding at most `limit` signatures each (a slot
 * is never split; one alone above `limit` goes in a batch of its own): the Python slot_signature_batches. [] for none.
 */
export function slotSignatureBatches(slotSignatures, limit = SLOT_SIGNATURES_PER_POST) {
  const batches = [];
  let cur = [], n = 0;
  for (const g of Array.isArray(slotSignatures) ? slotSignatures : []) {
    const k = g.signatures.length;
    if (cur.length && n + k > limit) {
      batches.push(cur);
      cur = [];
      n = 0;
    }
    cur.push(g);
    n += k;
  }
  if (cur.length) batches.push(cur);
  return batches;
}
/**
 * A payment this client signed that the server held for the payer's owner (console approvals: review_deliveries holds
 * the IOU, or the payment by transfer, signed when the agent accepts a delivery) and that ended without being released:
 * its owner rejected it in the owner console, or the server voided it (as the Python client's OWNER_HELD_KINDS; the
 * approval semantics of 2026-11-17, approval probe D2). learnOwnerDecisions() records it as not applied.
 */
export const OWNER_HELD_KINDS = Object.freeze(['issue_note', 'pay_by_transfer']);
export const HELD_MATCH_MS = 600_000;              // an IOU's approval is made within 10 minutes of its timestamp (R5 window)

/** Did a held commitment's approval end without releasing it (rejected by the owner, or void)? */
export function holdEnded(approvalState) {
  return typeof approvalState === 'string' && (approvalState === 'rejected' || approvalState.startsWith('void_'));
}
export const RESOLVE_NOTE_MAX = 300;
/**
 * The server records an attempt as applied only while the payee's edge on the tracker shows the transfer (valun-app
 * SV-AUTH-1): otherwise 409 payee_edge_not_applied {payee_edge}, the class of that edge as it read it, and nothing changes.
 * resolveAttempt() explains it in these words and offers no resolution in this client's records only (PAYEE_EDGE_NEXT).
 */
export const PAYEE_EDGE_WHY = Object.freeze({
  prior: "the payee's edge is still at the state the transfer started from",
  changed: "the payee's edge changed before the transfer's timestamp, so the transfer cannot have applied there",
  moved_past: "the payee's edge moved past the transfer's timestamp at its earlier total",
  unknown: "the payee's edge is at a state that does not show the transfer",
});
export const PAYEE_EDGE_NEXT = Object.freeze(['not_applied', 'ask_operator']);
/** GET /edges answers at most this many journal entries at a time; syncEdges() reads at most EDGES_MAX_PAGES pages. */
export const EDGES_PAGE = 200;
export const EDGES_MAX_PAGES = 50;
const JOURNAL_NOVATIONS = ['transfer_out', 'transfer_in', 'setoff'];     // journal kinds that make an edge bound-only
const EXPIRING_MS = [997, 998, 999];
const PUBLIC_ROUTES = ['/pilot/v1/info', '/pilot/v1/participants', '/pilot/v1/ledger', '/pilot/v1/clearing', '/pilot/v1/join',
  '/pilot/v1/join-sandbox', '/pilot/v1/enroll'];
const DEAL_ID_RE = /^vd_[0-9a-f]{16}$/;
const PARTICIPANT_ID_RE = /^vp_[0-9a-f]{12}$/;
const TRANSFER_ID_RE = /^vt_[0-9a-f]{16}$/;
const ATTEMPT_REF_RE = /^#[1-9][0-9]{0,3}$/;
const SERVER_WORD_RE = /^[a-z_]{1,40}$/;
const APPROVAL_ID_RE = /^va_[0-9a-f]{12}$/;
const ISO_MS_RE = /^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,6}))?Z$/;

/**
 * A time as the server writes it (ISO 8601 in UTC: 2026-11-17T23:10:36.315Z) in ms since the epoch, or null for anything
 * else (another form, a date that does not exist, a year before 1970), as the Python client's _iso_to_ms.
 */
export function isoToMs(s) {
  const m = typeof s === 'string' ? ISO_MS_RE.exec(s) : null;
  if (m === null) return null;
  const [y, mo, d, hh, mm, ss] = m.slice(1, 7).map(Number);
  if (y < 1970 || mo < 1 || mo > 12 || hh > 23 || mm > 59 || ss > 59) return null;
  const t = Date.UTC(y, mo - 1, d, hh, mm, ss);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return t + Number((m[7] ?? '').padEnd(3, '0').slice(0, 3));
}

/** An attempt record's server_ended ({state, approval_id, at}: learnOwnerDecisions) in that shape, or null. */
function heldEnd(v) {
  if (!isDict(v) || serverWord(pyGet(v, 'state')) === null) return null;
  const aid = pyGet(v, 'approval_id');
  return {state: v.state, approval_id: typeof aid === 'string' && APPROVAL_ID_RE.test(aid) ? aid : null,
    at: isoToMs(pyGet(v, 'at')) !== null ? v.at : null};
}
// Default_Ignorable_Code_Point characters outside the categories C* (they hide text): refused in the owner's note.
const IGNORABLE = [[0x034F, 0x034F], [0x115F, 0x1160], [0x17B4, 0x17B5], [0x180B, 0x180F], [0x3164, 0x3164],
  [0xFE00, 0xFE0F], [0xFFA0, 0xFFA0], [0xE0100, 0xE01EF]];
const UNSAFE_CATEGORY = /^[\p{Cc}\p{Cf}\p{Cs}\p{Co}\p{Cn}]$/u;
const UNREADABLE = "this profile's records cannot be read; nothing was signed";
const UNCHECKED = Symbol('unchecked');             // resolveAttempt({expectedAttempt}) not given: no check

/**
 * The consent roles a local consent policy signs by itself, as the capability header names them: a subset of
 * ['setoff', 'issuer', 'creditor', 'subrogation'], in that order (setoff also signs subrogations, fix inbox #139). An
 * absent or malformed policy signs none (design 6.6).
 */
export function consentRoles(policy) {
  if (!isDict(policy)) return [];
  return CONSENT_ROLES.filter(([flag]) => pyGet(policy, flag) === true).map(([, role]) => role);
}

/**
 * [route, edge, total, timestamp]: what names one payment attempt (an attempt record, a pending payment entry seen as
 * an attempt, a paymentAttempts() row, resolutionPlan().attempt); null for null. For resolveAttempt({expectedAttempt}).
 */
export function attemptKey(a) {
  if (a === null || a === undefined) return null;
  return [pyGet(a, 'route'), pyGet(a, 'edge'), pyGet(a, 'total'), pyGet(a, 'timestamp')];
}

/**
 * Is the transfer GET /transfers showed (info: Client.#shownTransfer) the payment attempt row `r`: a transfer at the same
 * timestamp on the same held edge of mine, at the same new total (when the view shows one)?
 */
function showsAttempt(info, r) {
  return r.route === 'transfer' && info.timestamp !== null && pyEq(r.timestamp, info.timestamp) && r.edge === info.edge
    && (info.total === null || pyEq(r.total, info.total));
}

/** Two attemptKey() values element by element (null only equals null). */
function sameAttemptKey(a, b) {
  if (a === null || b === null) return a === b;
  return a.length === 4 && b.length === 4 && a.every((x, i) => pyEq(x, b[i]));
}

/** Does the server authenticate the caller of this request path? Only there does an agent's header reach its roles. */
function authenticatedRoute(path) {
  const route = path.split('?', 1)[0];
  return route.startsWith('/pilot/v1/') && !PUBLIC_ROUTES.some(r => route === r || route.startsWith(r + '/'));
}

/** The one role a GET /consents item gives this client (novation.ROLES), or null. */
function oneRole(it) {
  const roles = isDict(it) ? pyGet(it, 'your_roles') : null;
  return Array.isArray(roles) && roles.length === 1 && nv.ROLES.includes(roles[0]) ? roles[0] : null;
}

/** The feature tags a GET /info answer lists: [] without `features`; ['?'] when the list is malformed. */
function featuresOf(info) {
  if (!isDict(info)) throw new ValunError('bad_response', 'GET /info did not answer a JSON object');
  const raw = pyGet(info, 'features');
  if (raw === null) return [];
  if (Array.isArray(raw) && raw.every(f => typeof f === 'string')) return [...raw];
  return ['?'];
}

/** The owner's mandate as GET /me shows it (effective_limits, else mandate): the mandate side of R8, or null. */
function mandateOf(me) {
  if (isDict(me)) {
    for (const k of ['effective_limits', 'mandate']) if (isDict(pyGet(me, k))) return me[k];
  }
  return null;
}

/** novation.js's verifier: a Basis signature (hex) over msg (bytes) by pubkeyHex. */
const verifyHexFor = (pubkeyHex, msg, sigHex) => verifyHex(sigHex, msg, pubkeyHex);

/**
 * Whether sigHex is a Basis signature by pubkeyHex over the UTF-8 bytes of `text` (a Valun statement); false for
 * anything malformed.
 */
function textSigned(pubkeyHex, text, sigHex) {
  if (!(isPubkey(pubkeyHex) && typeof sigHex === 'string' && /^0[23][0-9a-f]{128}$/.test(sigHex))) return false;
  try {
    return verifyHex(sigHex, utf8(text), pubkeyHex) === true;
  } catch {
    return false;                               // a verifier that fails accepts nothing
  }
}

const natural = v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const isPubkey = v => typeof v === 'string' && /^0[23][0-9a-f]{64}$/.test(v);

/** A failure to reach or be served by the server, not an answer about the request itself: try again later. */
function transient(e) {
  // An answer that is not JSON (cut short, or a captive portal's or proxy's page) is one too: wait, as the Python
  // client's _transient does (the 0.7.2 review).
  return e.code === 'unreachable' || (typeof e.status === 'number' && (e.status >= 500 || e.status === 429))
    || (e.code === 'bad_response' && isDict(e.extra) && e.extra.cause === 'not_json');
}

// The transport (fix inbox #132, as the Python client's Client.request): a read (GET or HEAD) is sent again after each of
// READ_RETRY_WAITS_MS when its connection was cut (a reset socket, a socket closed with no answer, a body that stopped
// arriving) or when a proxy answered 502, 503 or 504 itself (no Valun error in its body); a write never is. A connection
// refused or a name that does not resolve is not sent again: a second try does not change it. Nor is a request whose
// answer did not come within the timeout (cause timed_out; the 0.7.2 review: three tries took three timeouts and tripled
// a busy server's load). A cut connection is cause connection_cut, as in Python, and a write's outcome is then unknown.
// fetch() asks for compressed answers and decodes them by itself.
export const READ_RETRY_WAITS_MS = Object.freeze([500, 1500]);
const SAFE_METHODS = new Set(['GET', 'HEAD']);
const PROXY_STATUSES = new Set([502, 503, 504]);
// What every failure of a write whose answer was not read ends with (its outcome is unknown), as the Python client's.
const WRITE_SENT = '. The request was sent, so the server may have done it: read what it holds before sending it again';

// Fix inbox #148 (the first-tester readiness assessment of 2026-11-18), as the Python client's Client._commit: when the
// answer to a commitment (a proposal, a counter-offer, an acceptance) was lost, 0.7.1 said internal_error, and the natural
// retry made a second commitment. The client never sends a write again (#132); it reads back the deal it signed instead
// (GET /pilot/v1/deals/{dealId}). When the server holds what was signed (holdsOffer: a version of the deal, or the
// counter-offer that waits for this agent's owner, with the signed terms' hash; holdsAcceptance: this agent's acceptance,
// by its signature), that deal view is the answer, with read_back {deal_id, kind, found: true, error, cause}: what was
// lost. Otherwise the error itself is thrown again, its extra naming read_back {deal_id, kind, found: false} (not held
// when read right after: it may not have arrived, or the server may still be working on it) or {..., found: null,
// read_error} (that read failed too).
export const READ_BACK_KINDS = Object.freeze(['propose', 'counter', 'accept']);

// An enrollment whose answer is lost (fix inbox #131 item 1, the Nov 17 tester report; as the Python client's
// Client.enroll): 0.8.17 made the agent's key in memory only and saved it with the agent token from the answer, so an
// answer lost after the server registered the key lost both, and left a participant whose registered key nobody holds.
// A store whose state is private (privateState: the FileStore, one 0600 file with the key) now keeps the key in the
// profile before the request is sent (PENDING_ENROLLMENT_KEY, the record the Python client writes), and the same request
// is sent again while no answer is read, ENROLL_TRIES in all. Codes this client raises before anything is sent
// (NOT_SENT_CODES) never count as a lost answer.
export const ENROLL_TRIES = 3;
export const ENROLL_RETRY_MS = Object.freeze([1000, 3000]);
export const PENDING_ENROLLMENT_KEY = 'pending_enrollment';
export const NOT_SENT_CODES = Object.freeze(['not_configured', 'plain_http', 'wrong_server', 'tls_unverified']);
const PID_RE = /^vp_[0-9a-f]{12}$/;

/** The enrollment a profile holds that no answer has confirmed yet (Python's pending_enrollment_of): {participant_id,
 *  network, server, pubkey, secret, code, since[, context]}; null for none, or for one not of that shape (its secret
 *  not the key of its pubkey, say), which the next enrollment replaces. */
export function pendingEnrollmentOf(state) {
  const p = isObject(state) ? state[PENDING_ENROLLMENT_KEY] : null;
  if (!(isObject(p) && typeof p.participant_id === 'string' && PID_RE.test(p.participant_id)
    && typeof p.network === 'string' && p.network && typeof p.server === 'string' && p.server && isPubkey(p.pubkey)
    && typeof p.secret === 'string' && /^[0-9a-f]{64}$/.test(p.secret) && typeof p.code === 'string' && p.code
    && typeof p.since === 'string')) return null;
  try {
    return bytesToHex(publicKey(hexToBytes(p.secret))) === p.pubkey ? p : null;
  } catch {
    return null;
  }
}

/** Did a request fail without the server's answer being read, so that the server may or may not have done it
 *  (Python's answer_unread)? Any ValunError with no HTTP status, or a 5xx, but for NOT_SENT_CODES; or fetch's own
 *  failure. A 4xx, or a redirect, is the answer. */
export function answerUnread(e) {
  if (isValunError(e)) return !NOT_SENT_CODES.includes(e.code) && (typeof e.status !== 'number' || e.status >= 500);
  return isSystemError(e) || e instanceof TypeError;
}

/** Did a request fail before it reached the server, so that the server cannot have done it (Python's not_reached)? */
export function notReached(e) {
  return isValunError(e) && (NOT_SENT_CODES.includes(e.code) || (e.code === 'unreachable' && typeof e.status !== 'number'
    && !['connection_cut', 'timed_out'].includes(isDict(e.extra) ? e.extra.cause : undefined)));
}
// The server's 5xx answers that say nothing was recorded (PROTOCOL.md 6 and 14: 503 signer_unavailable, "retry the same
// signed request"): never read back. Any other 5xx may come after the server acted, so its outcome is not known.
export const NOTHING_RECORDED_CODES = Object.freeze(['signer_unavailable']);

/** Is `e` the failure of a write whose answer was lost (outcome unknown), or a 5xx but for NOTHING_RECORDED_CODES?
 *  (Python's answer_lost.) */
export function answerLost(e) {
  return isValunError(e) && ((isDict(e.extra) && e.extra.outcome === 'unknown')
    || (typeof e.status === 'number' && e.status >= 500 && !NOTHING_RECORDED_CODES.includes(e.code)));
}

/** Does deal view `view` hold the offer or counter-offer whose terms hash to `h`: one of its versions, its current offer,
 *  or the counter-offer that waits for this agent's owner? (Python's holds_offer.) */
export function holdsOffer(view, h) {
  if (!isDict(view)) return false;
  if (Array.isArray(view.versions) && view.versions.some(v => isDict(v) && v.terms_hash === h)) return true;
  return ['current', 'pending_counter'].some(k => isDict(view[k]) && view[k].terms_hash === h);
}

/** Does deal view `view` hold this agent's acceptance signed `signature` (drawn anew each time; the server shows its
 *  acceptor its own): the acceptance, or the agreement it formed? (Python's holds_acceptance.) */
export function holdsAcceptance(view, participantId, signature) {
  if (!isDict(view)) return false;
  const acc = view.acceptance, agr = view.agreement;
  return (isDict(acc) && acc.by === participantId && acc.signature === signature)
    || (isDict(agr) && agr.acceptor_signature === signature);
}
const CUT_CODES = new Set(['ECONNRESET', 'ECONNABORTED', 'EPIPE', 'UND_ERR_SOCKET', 'UND_ERR_CLOSED']);
const TIMEOUT_CODES = new Set(['UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT']);
const failureCode = e => e?.cause?.code ?? e?.code;
/** Was this fetch failure a connection cut on the way, once the server was reached (worth one more try of a read)? */
function cutOnTheWay(e) {
  return CUT_CODES.has(failureCode(e));
}
/** Did this fetch fail because no answer came in time (this client's timeout, or undici's own)? Never tried again. */
function timedOut(e) {
  return e?.name === 'AbortError' || e?.name === 'TimeoutError' || TIMEOUT_CODES.has(failureCode(e));
}
// A redirect (the RC's review: fetch refused it, redirect: 'error', and this client said "cannot reach ...: fetch
// failed"): Node's fetch names it in its cause, 'unexpected redirect'. It is the Python client's ValunError('redirected'),
// in the same words, without where it pointed or its status: fetch does not show them for a redirect it refused.
export const REDIRECT_WHY = "Valun's API sends no redirect itself: something at that address answered in its place, "
  + 'such as a host that moves http:// to https://, a server that moved, or a captive portal or proxy';
function refusedRedirect(e) {
  return e?.cause?.message === 'unexpected redirect';
}

// Plain http (the RC's review, as client.py's PLAIN_HTTP_ENV): a token goes over plain http only to a server on this
// machine, unless the person running this client sets VALUN_ALLOW_PLAIN_HTTP=1. Otherwise request() refuses, before
// anything is sent (plain_http), every request that carries a token, and every one whose answer carries one
// (SECRET_ROUTES: a join's owner token and enrollment code, an enrollment's agent token). Unlike the Python client, this
// one cannot send a server on this machine directly when Node's own fetch sends requests through a proxy: Node's fetch
// takes no per-request proxy setting without an undici dispatcher, which Node does not export. So it refuses a token
// over plain http to this machine too where the process-wide dispatcher Node's fetch uses would send it through a proxy
// (nodeRoute, judged from that dispatcher itself, the RC's review, round 3): Node's environment proxy (NODE_USE_ENV_PROXY=1
// or --use-env-proxy), with the http proxy it read at its start, unless NO_PROXY, read now as undici reads it, names the
// server's host (it says to name it there); or any other dispatcher an application set (setGlobalDispatcher: a
// ProxyAgent, say), which may proxy everything. Over https it sends no token, nor a join or an enrollment, while Node
// checks no certificate (tlsRefusal: NODE_TLS_REJECT_UNAUTHORIZED=0, or a global dispatcher made with
// connect.rejectUnauthorized false), as the Python client, which always checks, never does. Through a fetch passed in
// options.fetch, whose proxy and TLS settings this client cannot see, it sends as asked. A globalThis.fetch that is not
// Node's own (nodeFetch: an application or a library replaced it, with a wrapper that passes a dispatcher of its own,
// say) is neither (the RC's review, round 4, js-replaced-global-fetch-judged-as-nodes-own: it was judged by the global
// dispatcher, which such a wrapper need not use, and the tokens went through its proxy in clear text): it may send
// anywhere, so over plain http a token goes to this machine through it only with VALUN_ALLOW_PLAIN_HTTP=1, and its own
// TLS settings are unknown here, so over https only what holds for every fetch in this process is judged.
export const PLAIN_HTTP_ENV = 'VALUN_ALLOW_PLAIN_HTTP';
const SECRET_ROUTES = new Set(['/pilot/v1/join', '/pilot/v1/join-sandbox', '/pilot/v1/enroll']);
const environment = () => {
  const e = globalThis.process?.env;
  return e && typeof e === 'object' ? e : {};
};
/** Has the person running this client opted in to tokens over plain http to another machine (VALUN_ALLOW_PLAIN_HTTP=1)? */
export function plainHttpAllowed() {
  return String(environment()[PLAIN_HTTP_ENV] ?? '').trim() === '1';
}
/** Is `host` (a URL's host name; an IPv6 address with or without its brackets) this machine: 127.0.0.0/8, ::1 (an
 *  IPv4-mapped 127.x too) or the name localhost exactly? As the URL parser reads it (127.1 is 127.0.0.1). Not
 *  'localhost.' with a final dot (the RC's review, round 3, transport-security localhost-trailing-dot-resolved-by-dns):
 *  getaddrinfo, which Node resolves through, looks that name up in DNS on glibc, so it may be any machine. */
export function loopbackHost(host) {
  if (typeof host !== 'string' || !host.trim()) return false;
  const h = host.trim();
  let name;
  try {
    name = new URL(`http://${h.includes(':') && !h.startsWith('[') ? `[${h}]` : h}/`).hostname;
  } catch {
    return false;
  }
  return name === 'localhost' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(name) || name === '[::1]'
    || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(name);
}
// A server URL is absolute: http:// or https://, a host (a host name or an IP address), an optional port and path, and
// no user name or password, query or fragment. Anything else is refused before anything is sent, naming the setting it
// came from (the RC's review, round 3, transport-security js-hostless-server-url-bypasses-both-guards: a server with no
// host, such as 'http://', is not a URL on its own, so neither guard below judged it, but `server + path` was one, whose
// host was the path's first segment: 'http:' + '/pilot/v1/me' is http://pilot/v1/me, so the agent's token went in
// clear text to whatever the name 'pilot' reached, and over unverified TLS for 'https://'). As the Python client's
// server_problem.
const EXAMPLE_SERVER = 'https://valun.tech';
const SERVER_USERINFO = 'has a user name or password (before an @), which a server URL never carries, so it is not repeated here';
const SERVER_HOST = 'has a host that is not a host name (letters, digits, dots, hyphens and underscores) or an IP address';
/** Why `server` is not a Valun server URL, in words that follow the setting as shownServer() names it ('"http:" has no
 *  host'), or null for one: scheme://host[:port][/path], the scheme http or https (any case), the host a name of
 *  letters, digits, dots, hyphens and underscores (a name outside ASCII in its xn-- form) or an IP address (IPv6 in
 *  brackets), the port a number from 1 to 65535, and no user name or password, query, fragment, space, backslash or
 *  control character. */
export function serverProblem(server) {
  if (typeof server !== 'string') return 'is not text';
  if (!server) return 'is empty';
  if (/[\\\s\p{C}\p{Z}]/u.test(server)) return 'has a space, a backslash or a control character in it';
  const m = /^([A-Za-z][A-Za-z0-9+.-]*):(.*)$/s.exec(server);
  const scheme = m ? m[1].toLowerCase() : null, rest = m ? m[2] : '';
  if (scheme !== 'http' && scheme !== 'https') {
    return scheme !== null && rest.startsWith('//') ? 'is not an http:// or https:// URL'
      : 'has no scheme (a server URL starts with https://)';
  }
  if (!rest.startsWith('//')) return 'has no host';
  const authority = rest.slice(2).split(/[/?#]/, 1)[0];
  if (authority.includes('@')) return SERVER_USERINFO;
  if (/[?#]/.test(server)) return 'has a query or a fragment (? or #), which a server URL never carries';
  let host = authority, port = '';
  if (authority.startsWith('[')) {                 // an IPv6 address, [::1]
    const end = authority.indexOf(']');
    if (end < 0) return SERVER_HOST;
    host = authority.slice(0, end + 1);
    const after = authority.slice(end + 1);
    if (after && !after.startsWith(':')) return SERVER_HOST;
    port = after.slice(1);
  } else if (authority.includes(':')) {
    const i = authority.indexOf(':');
    [host, port] = [authority.slice(0, i), authority.slice(i + 1)];
  }
  if (!host) return 'has no host';
  if (host.startsWith('[') ? host.includes('%') || !ipv6Literal(host) : !/^[A-Za-z0-9._~-]+$/.test(host)) return SERVER_HOST;
  if (port && !(/^[0-9]+$/.test(port) && Number(port) >= 1 && Number(port) <= 65535)) {
    return 'has a port that is not a number from 1 to 65535';
  }
  try {
    new URL(server);                               // as fetch reads it too
  } catch {
    return 'has a host or port that is not valid';
  }
  return null;
}
/** Is `host` ('[...]') an IPv6 address, as the URL parser reads one? */
function ipv6Literal(host) {
  try {
    return new URL(`http://${host}/`).hostname.startsWith('[');
  } catch {
    return false;
  }
}
/** A server setting as an error names it: in double quotes (JSON, characters outside ASCII escaped, as Python's
 *  json.dumps), at most 120 characters; 'it' for one with an @ in it, which may carry a password. */
function shownServer(server) {
  if (typeof server !== 'string' || server.includes('@')) return 'it';
  return JSON.stringify(server.length <= 120 ? server : server.slice(0, 117) + '...')
    .replace(/[\u007f-￿]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
/** The URL a request to `path` goes to on `server` (`setting`: where that server came from, for the words), judged as
 *  fetch reads `server + path` (the RC's review, round 3): the server a server URL (serverProblem), the path from its
 *  root, and the joined URL on the server's own origin. Otherwise nothing is sent: unreachable, cause not_connected,
 *  naming the setting (as for a URL fetch cannot parse), or bad_arguments for a path. */
function requestUrl(server, path, setting) {
  const why = serverProblem(server);
  if (why !== null) {                              // setting: 'client' (the server option) or 'profile' (state.server)
    const fix = setting === 'client' ? ''
      : ' Correct the profile\'s "server" (`valun --profile NAME config server URL` with the Python client), or give '
        + 'this Client a server option.';
    throw new ValunError('unreachable', `${setting === 'client' ? 'The server option' : 'This profile\'s server'} must be an `
      + `http(s) URL with a host, such as ${EXAMPLE_SERVER}: ${shownServer(server)} ${why}. Nothing was sent.${fix}`,
    undefined, {cause: 'not_connected', setting});
  }
  let url = null;
  try {
    if (typeof path === 'string' && path.startsWith('/')) url = new URL(server + path);
  } catch { /* below */ }
  if (url === null || url.origin !== new URL(server).origin) {
    throw new ValunError('bad_arguments', 'a request path starts with / (from the server\'s root); nothing was sent');
  }
  return url;
}

/** The https:// address of an http:// server URL (the same host, a port that is not 80, the path), or null. */
function httpsOf(server) {
  try {
    const u = new URL(server);
    if (u.protocol !== 'http:') return null;
    return `https://${u.hostname}${u.port && u.port !== '80' ? `:${u.port}` : ''}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}
/** Would NO_PROXY's `value` keep a request to `host` (as a URL's host names it: IPv6 in brackets) and `port` from the
 *  proxy, as every undici reads it (EnvHttpProxyAgent: entries apart by commas or spaces, '*' alone, a port after the
 *  last colon, a leading '.' or '*.' for a domain and its names, else the exact host)? Only what each of undici 6
 *  (Node 22), 7 (Node 24) and 8 (Node 26) reads so, whichever the dispatcher is: undici 7 and 8 take an entry that
 *  starts with '*' but not '*.' for no name (undici 7 a '*' among other entries too), where undici 6 takes it for the
 *  end of a host name, as this client did (found while fixing the RC's review, round 5: with NO_PROXY '*0.0.1', or
 *  'example.com,*', it sent the token for 127.0.0.1 directly, and Node 24's fetch sent it through the proxy). */
export function noProxyNames(value, host, port) {
  if (value === '*') return true;
  for (const entry of String(value).split(/[,\s]/)) {
    if (!entry) continue;
    const m = entry.match(/^(.+):(\d+)$/);
    const name = (m ? m[1] : entry).toLowerCase(), p = m ? Number.parseInt(m[2], 10) : 0;
    if (p && p !== port) continue;
    if (name.startsWith('*') && !name.startsWith('*.')) continue;
    if (!/^[.*]/.test(name) ? host === name : host.endsWith(name.replace(/^\*/, ''))) return true;
  }
  return false;
}
// The process-wide dispatcher Node's fetch sends every request through (undici's global dispatcher): Node's own Agent,
// made at the first fetch; Node's EnvHttpProxyAgent, made at its start with NODE_USE_ENV_PROXY=1 or --use-env-proxy;
// or whatever an application set with setGlobalDispatcher. Where undici keeps it depends on its version
// (process.versions.undici): undici 5 to 7 (Node 18 to 25) in the .1 slot, which their fetch reads (undici 7 puts it in
// .2 too); undici 8 (Node 26) in .2, which its fetch reads, with a Dispatcher1Wrapper around it in .1 for older undici
// code in the process (fetchDispatcher; the RC's review, round 5, js-node26-local-server-refused: this client read .1
// only, so on Node 26 it took that wrapper for an application's dispatcher and refused every token to a server on this
// machine once the process had made a fetch, NO_PROXY or not; and js-node26-tls-guard-misses-undici8-dispatcher: the
// wrapper keeps its dispatcher's TLS settings out of sight, so one that checks no certificate went unseen).
const GLOBAL_DISPATCHER_1 = Symbol.for('undici.globalDispatcher.1');
const GLOBAL_DISPATCHER_2 = Symbol.for('undici.globalDispatcher.2');
const DISPATCHER1_WRAPPER = 'Dispatcher1Wrapper';
// Node's own fetch, as every Node from 18.0.0 to 26 defines globalThis.fetch: its source loads Node's undici
// (`require('internal/deps/undici/undici')`, which no code outside Node can do), through `lazyUndici().fetch(` up to
// Node 21.0. It sends every request through the global dispatcher (fetchDispatcher), which nodeRoute and tlsRefusal
// judge. A fetch whose source is anything else (an application's or a library's wrapper, Node's own fetch bound,
// another runtime's) may send a request anywhere, whatever that dispatcher is.
const NODE_FETCH_SOURCE = /\brequire\('internal\/deps\/undici\/undici'\)|\blazyUndici\(\)\.fetch\(/;
const functionSource = Function.prototype.toString;
/** Is `f` Node's own fetch (NODE_FETCH_SOURCE)? */
function nodeFetch(f) {
  try {
    return typeof f === 'function' && NODE_FETCH_SOURCE.test(functionSource.call(f));
  } catch {
    return false;
  }
}
/** The value of undici's own field `name` of `object` (a symbol it describes so), or undefined. */
function undiciField(object, name) {
  if (object === null || typeof object !== 'object') return undefined;
  try {
    const k = Object.getOwnPropertySymbols(object).find(s => s.description === name);
    return k === undefined ? undefined : object[k];
  } catch {
    return undefined;
  }
}
/** The class name of a dispatcher, when it is a plain name (for a message), or null. */
function className(d) {
  const n = d?.constructor?.name;
  return typeof n === 'string' && /^[A-Za-z_$][A-Za-z0-9_$]{0,59}$/.test(n) ? n : null;
}
/** The major version of the undici this Node bundles (process.versions.undici: '8.12.4' on Node 26.13.1), or 0. */
function undiciMajor() {
  const m = /^(\d+)\./.exec(String(globalThis.process?.versions?.undici ?? ''));
  return m ? Number(m[1]) : 0;
}
/** The global dispatcher Node's own fetch sends through now, or undefined before a fetch made one: the .2 slot with
 *  undici 8 or later, else .1 (GLOBAL_DISPATCHER_1). A Dispatcher1Wrapper there holds the dispatcher it sends through
 *  in a private field. undici 8's setGlobalDispatcher(d) puts d in .2 and a wrapper of d in .1, so on a Node before 26
 *  an application's dispatcher set by npm's undici 8 is sent through that wrapper: it is judged as the dispatcher in .2
 *  beside it. Any other wrapper (one set as the global dispatcher itself) is judged as what it is, a dispatcher this
 *  client cannot see into. */
function fetchDispatcher() {
  const d = globalThis[undiciMajor() >= 8 ? GLOBAL_DISPATCHER_2 : GLOBAL_DISPATCHER_1];
  if (className(d) !== DISPATCHER1_WRAPPER) return d;
  const held = globalThis[GLOBAL_DISPATCHER_2];
  return held !== d && held !== undefined && held !== null && className(held) !== DISPATCHER1_WRAPPER ? held : d;
}
/** Does the dispatcher `d` send through another dispatch than its class's (the RC's review, round 4,
 *  js-composed-agent-judged-as-nodes-own-agent)? So is undici 7's Agent.compose(): a Proxy whose class name is still
 *  'Agent', and whose dispatch runs the interceptors given, which may send a request anywhere (undici 6's compose made
 *  a ComposedDispatcher, another class). A dispatch an application set on the object itself is one too. */
function composedDispatch(d) {
  try {
    return d.dispatch !== Object.getPrototypeOf(d)?.dispatch;
  } catch {
    return true;
  }
}
/** How the Agent `d` may send a request elsewhere through what an application made it with (fix inbox #159), as its
 *  class's dispatch would never: 'with interceptors' where its undici runs the interceptors option (undici 5 and 6,
 *  Node 18 to 22, keep them in a field of their own, 'dispatch interceptors', and run them on each request, and those
 *  for its pools and clients there too; 7 and 8 keep the option among its options but never run it), or 'with a
 *  factory of its own' (the factory makes the dispatcher each origin is sent through; undici's own is defaultFactory,
 *  a name each Node's undici keeps). null for neither, and for what is not such an Agent. */
function ownRouting(d) {
  try {
    if (d === null || typeof d !== 'object') return null;
    const given = undiciField(d, 'options')?.interceptors;
    if (Array.isArray(undiciField(d, 'dispatch interceptors')) && given !== null && typeof given === 'object'
        && Object.values(given).some(v => Array.isArray(v) && v.length > 0)) {
      return 'with interceptors';
    }
    const factory = undiciField(d, 'factory');
    return typeof factory === 'function' && factory.name !== 'defaultFactory' ? 'with a factory of its own' : null;
  } catch {
    return null;
  }
}
// The request envAgentRoute asks about: an origin, which is all an EnvHttpProxyAgent reads to pick its agent, and a
// path no request can have, so that a dispatch that reached a real agent all the same would fail before it connected.
const PROBE = Object.freeze({path: 'valun-route-probe', method: 'GET'});
/** Which of its two agents the EnvHttpProxyAgent `d` would hand a request for `url` to: 'proxy' or 'direct', asked of
 *  `d` itself; null where it cannot be asked. One made with a noProxy option of its own reads that, never NO_PROXY,
 *  and keeps it in a private field, as every undici from 6 to 8 does (fix inbox #159: such an agent sent the token for
 *  a server on this machine through its proxy, in clear text, while NO_PROXY named the server): only its own dispatch
 *  step tells, which picks the agent for a URL's origin and hands the request on to that agent's dispatch. For that
 *  one synchronous call, each agent's dispatch is a stand-in that records that it was asked and sends nothing, and is
 *  put back as it was right after. */
function envAgentRoute(d, url) {
  let step, agents;
  try {
    const proto = Object.getPrototypeOf(d);
    const k = Object.getOwnPropertySymbols(proto).find(s => s.description === 'dispatch');
    step = k === undefined ? undefined : proto[k];
    agents = [[undiciField(d, 'no proxy agent'), 'direct'], [undiciField(d, 'http proxy agent'), 'proxy']];
  } catch {
    return null;
  }
  if (typeof step !== 'function' || agents[0][0] === agents[1][0]
      || agents.some(([a]) => a === null || typeof a !== 'object')) {
    return null;
  }
  let asked = null;
  const placed = [];
  try {
    for (const [agent, which] of agents) {
      const stub = () => { asked = which; return true; };
      const own = Object.getOwnPropertyDescriptor(agent, 'dispatch');
      Object.defineProperty(agent, 'dispatch', {value: stub, configurable: true, writable: true});
      placed.push([agent, own]);
      if (agent.dispatch !== stub) return null;          // one that answers another dispatch (a Proxy, say)
    }
    step.call(d, {...PROBE, origin: url.origin}, {});
  } catch {
    return null;
  } finally {
    for (const [agent, own] of placed.reverse()) {
      try {
        if (own) Object.defineProperty(agent, 'dispatch', own);
        else delete agent.dispatch;
      } catch { /* as it was: it could not take the stand-in either */ }
    }
  }
  return asked;
}
/** How Node's own fetch would send this plain-http URL (a server on this machine), judged from the dispatcher it uses
 *  (the RC's review, round 3: from the environment and the class name only, an application's ProxyAgent and a proxy
 *  Node read at its start went unseen): null directly; {via: 'proxy', name} through Node's environment proxy
 *  (EnvHttpProxyAgent: the http proxy it was made with, whatever HTTP_PROXY says now, unless NO_PROXY, which undici
 *  reads at each request, names the host; name: the variable that names it now, or null); {via: 'dispatcher', name}
 *  through another dispatcher than Node's own Agent, which may proxy everything, one composed with interceptors
 *  included (composedDispatch), and an Agent, or the one an EnvHttpProxyAgent sends directly through, with
 *  interceptors or a factory of its own (ownRouting; fix inbox #159); {via: 'dispatcher', name, noProxy} through an
 *  EnvHttpProxyAgent that, asked (envAgentRoute), would hand it to its proxy while NO_PROXY names the host: one made
 *  with a noProxy of its own, which it reads instead (#159). With no dispatcher yet (no fetch so far), Node's
 *  environment proxy is on only with NODE_USE_ENV_PROXY=1 or --use-env-proxy at its start. The dispatcher it uses:
 *  fetchDispatcher(). */
function nodeRoute(url) {
  const e = environment();
  const host = url.host.replace(/:\d*$/, '').toLowerCase();
  const named = () => noProxyNames(e.no_proxy ?? e.NO_PROXY ?? '', host, Number.parseInt(url.port, 10) || 80);
  const variable = () => Object.keys(e).includes('http_proxy') ? 'http_proxy'
    : Object.keys(e).includes('HTTP_PROXY') ? 'HTTP_PROXY' : null;      // as it is set (Windows: either case)
  const d = fetchDispatcher();
  if (d !== undefined && d !== null) {
    const name = className(d);
    if ((name === 'Agent' || name === 'EnvHttpProxyAgent') && composedDispatch(d)) {
      return {via: 'dispatcher', name: `${name} composed with interceptors`};
    }
    if (name === 'Agent') {                            // Node's own, as Node made it: no proxy
      const own = ownRouting(d);
      return own === null ? null : {via: 'dispatcher', name: `Agent ${own}`};
    }
    if (name === 'EnvHttpProxyAgent') {
      const proxied = undiciField(d, 'http proxy agent'), direct = undiciField(d, 'no proxy agent');
      const own = ownRouting(direct);                  // the Agent it sends directly through, made with its options
      if (own !== null) return {via: 'dispatcher', name: `EnvHttpProxyAgent ${own}`};
      if (proxied !== undefined && proxied === direct) return null;     // made with no proxy for http
      if (!named()) return {via: 'proxy', name: variable()};
      // NO_PROXY names the host, as Node's own environment proxy agent reads it; one an application made with a
      // noProxy of its own reads only that, which only the agent itself can tell (#159)
      return envAgentRoute(d, url) === 'proxy'
        ? {via: 'dispatcher', name: `EnvHttpProxyAgent, whose own noProxy does not name ${host}`, noProxy: host} : null;
    }
    return {via: 'dispatcher', name};
  }
  const on = e.NODE_USE_ENV_PROXY === '1' || (globalThis.process?.execArgv ?? []).includes('--use-env-proxy');
  if (!on || !(e.http_proxy ?? e.HTTP_PROXY) || named()) return null;
  return {via: 'proxy', name: variable()};
}
// Where a dispatcher keeps another one it hands requests on to, wherever that can be read (fix inbox #159): undici's
// own fields (Node's environment proxy agent's three agents, a ProxyAgent's, a MockAgent's 'agent') and the plain
// fields an application's wrapper keeps its dispatcher in. Not a RetryAgent's nor undici 6's ComposedDispatcher's
// (private fields, as a Dispatcher1Wrapper's), nor what a Pool or a Client connects with, or an Agent's own factory
// makes (kept inside a function): their certificate settings are not judged.
const HELD_FIELDS = ['no proxy agent', 'http proxy agent', 'https proxy agent', 'proxy agent', 'agent', 'dispatcher'];
const HELD_PROPERTIES = ['dispatcher', 'agent', '_dispatcher', '_agent'];
/** The dispatchers `d` holds in HELD_FIELDS and HELD_PROPERTIES (a property's value only: no getter is run). */
function heldDispatchers(d) {
  const held = HELD_FIELDS.map(f => undiciField(d, f));
  for (const p of HELD_PROPERTIES) {
    try {
      const own = Object.getOwnPropertyDescriptor(d, p);
      if (own && 'value' in own) held.push(own.value);
    } catch { /* not readable */ }
  }
  return held.filter(x => x !== null && typeof x === 'object');
}
/** Does the dispatcher `d` (or one it holds: heldDispatchers) skip the server's certificate check
 *  (connect.rejectUnauthorized false, or the tls option's, or a ProxyAgent's requestTls so)? What it was made with, as
 *  undici keeps it; a dispatcher whose settings this client cannot read (a Dispatcher1Wrapper fetchDispatcher cannot
 *  see into, a Pool, a RetryAgent: HELD_FIELDS) is not judged. undici's tls option holds an Agent's TLS settings too:
 *  connect's own rejectUnauthorized wins over it, and a connect function of its own replaces both (found while fixing
 *  the RC's review, round 5: an Agent made with tls: {rejectUnauthorized: false} went unseen on every Node, and the
 *  agent and owner tokens went to a server whose certificate Node was not given). A wrapper's Agent made so was not
 *  read either (#159). */
function uncheckedDispatcher(d, depth = 0, seen = new Set()) {
  if (d === null || typeof d !== 'object' || depth > 4 || seen.has(d)) return false;
  seen.add(d);
  const off = o => o !== null && typeof o === 'object' && o.rejectUnauthorized === false;
  const agentOff = o => off(o?.connect)
    || (typeof o?.connect !== 'function' && o?.connect?.rejectUnauthorized === undefined && off(o?.tls));
  const options = undiciField(d, 'options'), proxyOptions = undiciField(d, 'proxy agent options');
  if (agentOff(options) || off(undiciField(d, 'request tls settings')) || off(proxyOptions?.connect)
      || off(proxyOptions?.requestTls)) {
    return true;
  }
  return heldDispatchers(d).some(x => uncheckedDispatcher(x, depth + 1, seen));
}
/** The refusal of a request over https that carries a token, or whose answer does, while Node's fetch checks no
 *  certificate (NODE_TLS_REJECT_UNAUTHORIZED=0, or a global dispatcher made so): any server could then read and use the
 *  token, so nothing is sent (tls_unverified; the RC's review, round 3). null to send it. `url`: the URL fetch is given
 *  (requestUrl), never the server alone (round 3: a server with no host was no URL, so this sent it as asked).
 *  `sender`, whose fetch sends it (request()): 'node', or 'replaced' (a globalThis.fetch that is not Node's own, whose
 *  own TLS settings are unknown here: judged by what holds for every fetch in this process, NODE_TLS_REJECT_UNAUTHORIZED
 *  and the global dispatcher, which a wrapper that hands requests on to Node's fetch uses); 'given' (options.fetch, not
 *  Node's own) is never refused. */
function tlsRefusal(server, url, path, tok, sender) {
  if (url.protocol !== 'https:' || sender === 'given' || !(tok || SECRET_ROUTES.has(path.split('?', 1)[0]))) return null;
  const env = String(environment().NODE_TLS_REJECT_UNAUTHORIZED ?? '') === '0';
  const d = fetchDispatcher();
  if (!env && !uncheckedDispatcher(d)) return null;
  const what = env ? 'NODE_TLS_REJECT_UNAUTHORIZED=0 turns off Node\'s check of a server\'s certificate'
    : `this process's fetch dispatcher (${className(d) ?? 'set with setGlobalDispatcher'}) does not check a server's certificate`
      + ' (rejectUnauthorized: false)';
  const fix = env ? 'Unset it; a certificate authority this machine does not trust goes in NODE_EXTRA_CA_CERTS'
    : 'The application that runs this client checks certificates, or gives this client a fetch that does (options.fetch)';
  return new ValunError('tls_unverified', `${server}: ${what}, so this client sends it no token, nor a join or an `
    + 'enrollment, whose answers carry one: whoever answered in its place could read and use them. Nothing was sent. '
    + fix, undefined, {cause: 'tls_unverified', via: env ? 'env' : 'dispatcher'});
}
/** The plain_http refusal of a request that carries a token, or whose answer does, or null to send it (above). `url`:
 *  the URL fetch is given (requestUrl); `sender`, whose fetch sends it (tlsRefusal): to this machine, Node's own is
 *  judged by its dispatcher (nodeRoute), one in options.fetch sends as asked, and a replaced one may send anywhere. */
function plainHttpRefusal(server, url, path, tok, sender) {
  if (url.protocol !== 'http:' || !(tok || SECRET_ROUTES.has(path.split('?', 1)[0])) || plainHttpAllowed()) return null;
  if (!loopbackHost(url.hostname)) {
    const https = httpsOf(server);
    return new ValunError('plain_http', `${server} is plain http on another machine, so this client sends it no token, nor `
      + 'a join or an enrollment, whose answers carry one: over plain http a token crosses the network in clear text, '
      + `for anyone on the way to read and use. Nothing was sent. Use its https:// address${https ? ` (${https})` : ''}, or, `
      + `only on a network you trust, set ${PLAIN_HTTP_ENV}=1 to send tokens over plain http anyway`, undefined,
    {cause: 'plain_http', opt_in: PLAIN_HTTP_ENV});
  }
  const route = sender === 'node' ? nodeRoute(url) : sender === 'replaced' ? {via: 'fetch'} : null;
  if (route === null) return null;
  if (route.via === 'fetch') {
    return new ValunError('plain_http', `${server} is plain http on this machine, but this process's fetch is not Node's own `
      + '(an application or a library replaced globalThis.fetch), so this client cannot tell whether it sends it through a '
      + 'proxy, which would read the token in clear text. Nothing was sent. Give this client the fetch to use '
      + `(options.fetch), use its https:// address, or, only if you trust that fetch, set ${PLAIN_HTTP_ENV}=1`, undefined,
    {cause: 'plain_http', via: 'fetch', opt_in: PLAIN_HTTP_ENV});
  }
  if (route.via === 'dispatcher') {
    const own = route.noProxy ? `Name it in that agent's own noProxy (${route.noProxy}), give` : 'Give';
    return new ValunError('plain_http', `${server} is plain http on this machine, but this process's fetch dispatcher `
      + `(${route.name ?? 'an object'}, set with setGlobalDispatcher) may send it through a proxy, which would read the token `
      + `in clear text, and this client cannot send it directly. Nothing was sent. ${own} this client a fetch that reaches it `
      + `directly (options.fetch), use its https:// address, or, only if you trust that dispatcher, set ${PLAIN_HTTP_ENV}=1`,
    undefined, {cause: 'plain_http', via: 'dispatcher', opt_in: PLAIN_HTTP_ENV});
  }
  const which = route.name ? `the proxy ${route.name} names` : 'the proxy HTTP_PROXY named when Node started';
  return new ValunError('plain_http', `${server} is plain http on this machine, but Node's fetch sends it through ${which} `
    + '(its environment proxy is on: NODE_USE_ENV_PROXY), which would read the token in clear text, and this client cannot '
    + `send it directly. Nothing was sent. Name it in NO_PROXY as its URL does (${url.host.replace(/:\d*$/, '')}), or, only `
    + `if you trust that proxy, set ${PLAIN_HTTP_ENV}=1`, undefined,
  {cause: 'plain_http', via: 'proxy', opt_in: PLAIN_HTTP_ENV});
}

/**
 * A novation.js records helper; its ValueError (a record that is not of its shape) is records_unreadable (R9), and its
 * WriteAheadConflict keeps its own refusal code.
 */
function guarded(fn, ...args) {
  try {
    return fn(...args);
  } catch (e) {
    if (isValunError(e)) throw e;
    const code = e?.code;
    if (typeof code === 'string' && nv.REFUSAL_CODES.includes(code)) throw new ValunError(code, e.message);
    if (e?.name === 'ValueError' || e?.name === 'WriteAheadConflict') throw new ValunError('records_unreadable', UNREADABLE);
    throw e;
  }
}

function dictIn(state, key) {
  let v = state[key] ?? null;
  if (v === null) v = state[key] = {};
  if (!isDict(v)) throw new ValunError('records_unreadable', `this profile's ${key} record cannot be read; nothing was signed`);
  return v;
}

/** An evaluation turned into a refusal (another code and reason than the evaluator's, when given). */
function refused(r, code = null, reason = null) {
  const s = reason !== null ? {...r.summary, reason} : r.summary;
  return {ok: false, code: code || r.code, to_sign: [], summary: s, write_ahead: null};
}

/** The ValunError for an evaluation that refuses: its code and reason, and what the caller needs to act on it. */
function refusalError(r) {
  const s = or(pyGet(r, 'summary'), {});
  const extra = {summary: s};
  if ((pyGet(s, 'retry_after_ms') ?? null) !== null) extra.retry_after_ms = s.retry_after_ms;
  if (truthy(pyGet(s, 'needs_read_back'))) extra.needs_read_back = [...s.needs_read_back];
  return new ValunError(r.code, or(pyGet(s, 'reason'), `refused (${r.code}); nothing was signed`), undefined, extra);
}

// Fix inbox #201: two payments from one held note at the same time. The server gives both transfer templates the same
// timestamp (the latest one ending in 999 ms), so the second meets the write-ahead guard's timestamp_reused (R4,
// novation.js). That reads like a clock or replay fault; what it means is that another payment from the note is being
// signed and this one signed nothing. payByTransfer() and prepare() answer edge_busy, as the server does when the first
// payment reached it before the second asked. The Python client's texts.
export const NOTE_BUSY_RETRY_S = 5;
const NOTE_BUSY_TEXT = 'another payment from this note is being signed right now; nothing was signed for this deal; try again in '
  + 'a moment';
const NOTE_BUSY_OWN_TEXT = ', or pay with your own note';       // left out when the terms name the payment issuer
const NOTE_BUSY_AGAIN_TEXT = 'another payment from this note is being signed right now, so your Valun client did not sign this '
  + 'payment again; try the same payment again in a moment';
// A handle or id as an error message names it (anything else the server sent is left out).
const PLAIN_NAME_RE = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * edge_busy, in place of the write-ahead guard's timestamp_reused for a payment of deal `dealId` from a held note
 * (Python note_busy_error). `state`: the profile's records. `named`: the agreed terms name the payment issuer. When the
 * records hold an earlier attempt to pay this deal that may still count, it does not say that nothing was signed for the
 * deal, nor offer another way to pay it.
 */
export function noteBusyError(state, dealId, named = false) {
  const att = isDict(state) ? pyGet(state, 'transfer_attempts') : null;
  const lst = isDict(att) ? pyGet(att, dealId) : null;
  const words = (Array.isArray(lst) ? lst : []).some(a => isDict(a) && pyGet(a, 'outcome') !== 'not_applied')
    ? NOTE_BUSY_AGAIN_TEXT : NOTE_BUSY_TEXT + (named ? '' : NOTE_BUSY_OWN_TEXT);
  return new ValunError('edge_busy', words, undefined, {retry_after_seconds: NOTE_BUSY_RETRY_S});
}

/**
 * The refusal when a deal's payment options list no note of mine that `payWith` names (`listed`: their issuers
 * {id, handle}), as the Python no_note_error: insufficient_claim, as when I hold less than the price, when `payWith`
 * names another participant of the directory, neither me (client `c`) nor the payee; null otherwise, for the caller's
 * unknown_issuer (nobody is called that, a listed issuer has the name, the directory cannot be read, or the agreed terms
 * name another payment issuer, `namedId`, whose note alone pays the deal).
 */
export async function noNoteError(c, payWith, listed, payeeId, namedId = null) {
  const want = strip(payWith).toLowerCase();
  const listedIds = new Set(listed.map(x => pyGet(x, 'id')).filter(v => typeof v === 'string'));
  if (listed.some(x => [pyGet(x, 'id'), pyGet(x, 'handle')].some(v => typeof v === 'string' && v.toLowerCase() === want))) return null;
  let people;
  try {
    people = await c.directory();
  } catch (e) {
    if (!isValunError(e)) throw e;
    return null;
  }
  people = (Array.isArray(people) ? people : []).filter(p => isDict(p) && typeof pyGet(p, 'id') === 'string');
  const p = people.find(x => x.id === want) ?? people.find(x => pyGet(x, 'handle') === want);
  if (p === undefined || p.id === c.participantId || p.id === payeeId || listedIds.has(p.id)
      || (namedId !== null && namedId !== p.id)) return null;
  const who = [pyGet(p, 'handle'), p.id].find(v => typeof v === 'string' && PLAIN_NAME_RE.test(v)) ?? 'that issuer';
  const advice = namedId === p.id
    ? `The agreed terms name ${who} as the payment issuer, so only ${who}'s note pays this deal: you need one first `
      + '(valun_status notes_you_can_spend), or ask your owner.'
    : 'Pay with your own note (leave pay_with out), or with a note valun_deal how_you_can_pay lists.';
  return new ValunError('insufficient_claim', `you hold no spendable notes of ${who}; nothing was signed`, undefined, {
    what_this_means: `The payment options for this deal list no note of yours from ${who}: the one you held is spent, `
      + `or you held none. Nothing was signed. ${advice}`});
}

/** The payment a pending entry of mine is, when it applied: 'note', 'transfer' (ref 'vd_...'), or null. */
function paidRoute(p) {
  if (!isDict(p) || typeof pyGet(p, 'ref') !== 'string' || !p.ref) return null;
  if (pyGet(p, 'kind') === 'note' && pyGet(p, 'direction') === 'out') return 'note';
  if (pyGet(p, 'kind') === 'transfer' && pyGet(p, 'direction') === 'in' && p.ref.startsWith('vd_')) return 'transfer';
  return null;
}

/** A payment attempt record as novation.js writes it (transfer_attempts[deal_id][i]). */
function attemptShape(a) {
  return isDict(a) && nv.ROUTES.includes(pyGet(a, 'route')) && typeof pyGet(a, 'edge') === 'string'
    && natural(pyGet(a, 'prior')) && natural(pyGet(a, 'total')) && natural(pyGet(a, 'timestamp'));
}

/** A code or state the server chose, copied only in the form ^[a-z_]{1,40}$; else null. */
function serverWord(v) {
  return typeof v === 'string' && SERVER_WORD_RE.test(v) ? v : null;
}

/**
 * The server's 409 payee_edge_not_applied to a resolution as applied, as the ValunError resolveAttempt() throws: why, and
 * what to do instead (extra {payee_edge, next_steps, local_possible: false, server}); see the Python reference.
 */
function payeeEdgeRefusal(e) {
  const edge = serverWord(pyGet(e.extra ?? {}, 'payee_edge'));
  const why = edge !== null && Object.hasOwn(PAYEE_EDGE_WHY, edge) ? PAYEE_EDGE_WHY[edge]
    : "the server did not say how it reads the payee's edge";
  return new ValunError('payee_edge_not_applied', "the server did not record this payment as applied: the payee's edge on the "
    + `tracker does not show this transfer (${why}); nothing was changed, at the server or in your records. If the payee `
    + 'confirms that the payment did not arrive, resolve it as not applied; if the payee says it arrived, ask the operator '
    + 'to look into it with the payee before you resolve it', 409,
  {payee_edge: edge, next_steps: [...PAYEE_EDGE_NEXT], local_possible: false,
    server: {error: 'payee_edge_not_applied', message: cpSlice(e.message, 300)}});
}

const said = code => (code ? ` (${code})` : '');

/** Does `s` hold a character that hides text or displays differently (stricter than the server's rule)? */
function unsafeText(s) {
  for (const ch of s) {
    if (ch === '\t' || ch === '\n' || ch === '\r') continue;
    const cp = ch.codePointAt(0);
    if (UNSAFE_CATEGORY.test(ch) || IGNORABLE.some(([lo, hi]) => lo <= cp && cp <= hi)) return true;
  }
  return false;
}

/** The owner's note for the server's audit line of a resolution: null when absent or blank, else checked and trimmed. */
function ownerNote(note) {
  if (note === null || note === undefined) return null;
  if (typeof note !== 'string') throw new ValunError('bad_arguments', 'the note is text; nothing was changed');
  const t = strip(note);
  if (!t) return null;
  if (unsafeText(t)) {
    throw new ValunError('bad_arguments', 'the note contains control, bidi or invisible characters; remove them (nothing was changed)');
  }
  if (t.length > RESOLVE_NOTE_MAX) {
    throw new ValunError('bad_arguments', `the note is longer than ${RESOLVE_NOTE_MAX} characters; shorten it (nothing was changed)`);
  }
  return t;
}

function pendingLists(state) {
  const recs = state.records;
  return isDict(recs) ? Object.entries(recs).filter(([pair, e]) => pair !== nv.PAID_DEALS_KEY && isDict(e) && Array.isArray(e.pending)) : [];
}

/** The edges of this client's payment attempts: those of its attempt records and of its pending payment entries. */
function attemptEdges(state) {
  const edges = new Set();
  const att = state.transfer_attempts;
  for (const lst of isDict(att) ? Object.values(att) : []) {
    for (const a of Array.isArray(lst) ? lst : []) if (isDict(a) && typeof pyGet(a, 'edge') === 'string') edges.add(a.edge);
  }
  for (const [pair, e] of pendingLists(state)) if (e.pending.some(p => paidRoute(p) !== null)) edges.add(pair);
  return edges;
}

/** The deals this client records payment attempts of (attempt records and pending payment entries). */
function attemptDeals(state) {
  const deals = new Set();
  const att = state.transfer_attempts;
  for (const [dealId, lst] of isDict(att) ? Object.entries(att) : []) if (truthy(lst)) deals.add(dealId);
  for (const [, e] of pendingLists(state)) for (const p of e.pending) if (paidRoute(p) !== null) deals.add(p.ref);
  return deals;
}

/** R12: remember that a novation changed `edge` (it now takes bound notes only). True when it is new. */
function markNovated(state, edge) {
  let nov = state.novated_edges ?? null;
  if (nov === null) nov = state.novated_edges = {};
  if (isDict(nov)) {
    if (Object.hasOwn(nov, edge)) return false;
    nov[edge] = true;
    return true;
  }
  if (Array.isArray(nov) && nov.every(x => typeof x === 'string')) {
    if (nov.includes(edge)) return false;
    nov.push(edge);
    return true;
  }
  throw new ValunError('records_unreadable', "this profile's record of novated edges cannot be read; nothing was signed");
}

/** Python's sorted() of strings (by code point). */
const sortedStrings = xs => [...xs].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

/** state.records (created when absent, unless create is false: then {}); a value that is not a record refuses everything (R9). */
function recordsIn(state, create = true) {
  const r = state.records;
  if (r === null || r === undefined) {
    if (!create) return {};
    state.records = {};
    return state.records;
  }
  if (!isDict(r)) throw new ValunError('records_unreadable', "this profile's records cannot be read; nothing was signed");
  return r;
}

function issuedIn(state, create = true) {
  const r = state.issued;
  if (r === null || r === undefined) {
    if (!create) return {};
    state.issued = {};
    return state.issued;
  }
  if (!isDict(r)) throw new ValunError('records_unreadable', "this profile's record of the notes it issued cannot be read; nothing was signed");
  return r;
}

function pinsOf(state) {
  const p = state.pins;
  return isDict(p) && truthy(p.tracker_nft_id) ? p : null;
}

function pinProblem(pins, trackerNftId, denomination) {
  if (pins && (pins.tracker_nft_id !== trackerNftId || pins.denomination !== denomination)) {
    return new ValunError('tracker_mismatch',
      `this Valun server names tracker ${cpSlice(str(trackerNftId), 16)}... and unit ${cpSlice(str(denomination), 22)}..., but this `
      + `profile is pinned to tracker ${cpSlice(str(pyGet(pins, 'tracker_nft_id')), 16)}... and unit ${cpSlice(str(pyGet(pins, 'denomination')), 22)}...; `
      + 'nothing was signed. Ask your owner.', undefined, {pinned: {...pins}});
  }
  return null;
}

/**
 * wrong_network unless GET /info (`info`) names `network`, the profile's own (Client.network: the pilot's for a profile
 * enrolled before 0.5, which names none). A server that names another network, or none, does not serve the profile's:
 * it knows neither its participant nor its key, and nothing is pinned or signed for it (the onboarding review). null
 * when it names `network`.
 */
function networkProblem(network, info) {
  const net = isObject(info) ? (info.network ?? null) : null;
  if (net === network) return null;
  return new ValunError('wrong_network', `the server is on network ${JSON.stringify(net)}, not ${network}; `
    + 'nothing was signed');
}

/** Node's errors from the file system and other system calls (Python's OSError). */
function isSystemError(e) {
  return e instanceof Error && (typeof e.errno === 'number' || typeof e.syscall === 'string');
}

function isValunError(e) {
  return e instanceof ValunError || (e instanceof Error && e.name === 'ValunError' && typeof e.code === 'string');
}

/**
 * Is `signature` the issuer's Basis signature over the note (issuer, recipient, total, timestamp) on this tracker and
 * unit? Hex strings and whole numbers in; false for anything malformed (never throws).
 */
export function verifyNote(issuerPubkey, recipientPubkey, total, timestamp, signature, trackerNftId, denomination) {
  try {
    if (![issuerPubkey, recipientPubkey, signature, trackerNftId].every(x => typeof x === 'string')) return false;
    if (!Number.isSafeInteger(total) || !Number.isSafeInteger(timestamp)) return false;
    const msg = noteMessage(issuerPubkey, recipientPubkey, total, timestamp, trackerNftId, denomination);
    return verifyHex(signature, msg, issuerPubkey);
  } catch {
    return false;
  }
}

const noteVerifier = (trackerNftId, denomination) =>
  (issuer, recipient, total, ts, sig) => verifyNote(issuer, recipient, total, ts, sig, trackerNftId, denomination);

/** Whole-second UTC time as the Python client writes it: YYYY-MM-DDTHH:MM:SS.000Z. */
function isoSeconds(ms) {
  return new Date(Math.floor(ms / 1000) * 1000).toISOString();
}

// The open market (Wave 32, valun-market/1; WIRE-SPEC section 1; the Python client's MARKET_* names): a listing is a JSON
// body its author's agent key signs, over valun-pilot/market-post/1\n<listing_hash> (sha256 of the canonical body); a
// withdrawal over valun-pilot/market-withdraw/1\n<listing_id>. kind offer: the author sells (the payee of the deal a
// taker proposes); kind bounty: the author buys (the payer). A taker's offer names the listing (market_listing_id).
export const MARKET_PROTOCOL = 'valun-market/1';
export const MARKET_KINDS = Object.freeze(['offer', 'bounty']);
export const MARKET_ACCEPT_NOTES = Object.freeze(['any', 'portable_cover', 'own_only']);
export const MARKET_PAYMENT_MODES = Object.freeze(['own_note', 'held_note', 'any']);
export const MARKET_FIELDS = Object.freeze(['protocol', 'network', 'listing_id', 'author', 'kind', 'service', 'title', 'description',
  'deliverable', 'price', 'unit', 'accept_notes_from', 'min_cover_pct', 'payment_mode', 'guarantee_id', 'max_claims', 'created_at', 'expires_at']);
export const MARKET_MAX_CLAIMS = 50;
export const MARKET_MAX_TTL_HOURS = 720;
export const MARKET_TEXT_MAX = Object.freeze({title: 120, description: 2000, deliverable: 500});
export const LISTING_ID_RE = /^vm_[0-9a-f]{16}$/;
export const SERVICE_SLUG_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const HANDLE_OR_ID_RE = /^(?:vp_[0-9a-f]{12}|[a-z][a-z0-9_-]{2,23})$/;
const GUARANTEE_ID_RE = /^vg_[0-9a-f]{16}$/;
export const marketPostStatement = h => statement('market-post', h);
export const marketWithdrawStatement = id => statement('market-withdraw', id);
/** The hash a listing's signature covers: sha256 of its canonical body (the server's listingHash). */
export const listingHash = body => sha256Hex(canonical(body));

/** The signed body of a listing as GET /market shows it, or null when the view lacks one of its signed fields. */
export function listingBodyOf(view) {
  if (!isObject(view) || !isObject(view.author)) return null;
  const body = {protocol: view.protocol ?? MARKET_PROTOCOL, network: view.network ?? null, listing_id: view.id ?? null,
    author: {id: view.author.id ?? null, pubkey: view.author.pubkey ?? null}};
  for (const k of MARKET_FIELDS.slice(4)) {
    if (!Object.hasOwn(view, k)) return null;
    body[k] = view[k];
  }
  return body;
}

/** verifyListing's codes, each with its problem (the Python client's LISTING_PROBLEMS). */
export const LISTING_PROBLEMS = Object.freeze({missing_field: 'the listing lacks a signed field',
  wrong_network: 'the listing is signed for another network than the one expected',
  bad_price: 'its price is not a whole number',
  unhashable: 'the listing cannot be hashed',
  hash_mismatch: 'its listing_hash is not the hash of its signed fields',
  bad_signature: "its signature is not its author's key over its hash"});

function listingVerdict(code, h = null, body = null) {
  const text = v => (typeof v === 'string' ? v : null);   // the signed domain, when it is text
  return {ok: code === null, code, listing_hash: h, network: body ? text(body.network) : null, protocol: body ? text(body.protocol) : null,
    problem: code === null ? null : LISTING_PROBLEMS[code]};
}

/**
 * Check a listing offline: {ok, code, listing_hash, network, protocol, problem} (the Python client's verify_listing, field
 * for field). `network`: the network the listing must be signed for (null or '': none expected); a view naming another is
 * refused at once, wrong_network (Wave 32 red team, RT32-08: a valid signature over another network's listing is a replay,
 * never a pass). Then bad_price (a price that is no whole number), unhashable (a body canonicalStrict refuses, the one
 * domain both clients hash alike), hash_mismatch, bad_signature. TypeError for a `network` that is not text.
 */
export function verifyListing(view, network = null) {
  if (network !== null && network !== undefined && typeof network !== 'string') {
    throw new TypeError('network is the name of the network the listing must be signed for');
  }
  const expected = network || null;
  const body = listingBodyOf(view);
  if (body === null) return listingVerdict('missing_field');
  if (expected !== null && body.network !== null && body.network !== expected) return listingVerdict('wrong_network', null, body);
  if (body.network === null) body.network = expected ?? TESTNET;
  if (!Number.isSafeInteger(body.price)) return listingVerdict('bad_price', null, body);
  let h;
  try { h = sha256Hex(canonicalStrict(body)); } catch { return listingVerdict('unhashable', null, body); }
  if (view.listing_hash !== h) return listingVerdict('hash_mismatch', h, body);
  if (!textSigned(body.author.pubkey, marketPostStatement(h), view.signature)) return listingVerdict('bad_signature', h, body);
  return listingVerdict(null, h, body);
}

function isObject(v) {
  return v !== null && typeof v === 'object' && !Array.isArray(v);
}

/** A list from a server value: the list itself, or [] for anything else (Python's `x or []` over a list field). */
function iterateList(v) {
  return Array.isArray(v) ? v : [];
}

const TERMS_FIELDS = ['protocol', 'network', 'tracker_nft_id', 'denomination', 'deal_id', 'version', 'prior_terms_hash',
  'nonce', 'proposer', 'payer', 'payee', 'service', 'price', 'consideration', 'deliver_by', 'offer_expires_at'];
// Terms may also name a payment issuer (fix inbox #192/#196): payment_issuer {id, pubkey}, optional; and how they settle
// (#265): settlement_mode and, for a rollover, supersedes_deal_id (settlementOf checks their values); and, for a bilateral
// discharge of several origin lots (Wave 34, WIRE-SPEC-W34 §2.1), supersedes_deal_ids.
const OPTIONAL_TERMS_FIELDS = ['payment_issuer', 'settlement_mode', 'supersedes_deal_id', 'supersedes_deal_ids', 'mandate'];

function exactKeys(o, keys) {
  return isObject(o) && Object.keys(o).length === keys.length && keys.every(k => Object.prototype.hasOwnProperty.call(o, k));
}

function isRfc3339(s) {
  return typeof s === 'string' && RFC3339.test(s) && !Number.isNaN(Date.parse(s));
}

function seg(id) {
  if (typeof id !== 'string' || id === '') throw new ValunError('bad_id', 'ids must be non-empty strings');
  return encodeURIComponent(id);
}

/** A price as it is signed: a whole number of at least 1, or a string of its decimal digits; never truncated (bad_price). */
function toPrice(price, unit = 'PC') {
  const n = typeof price === 'string' && /^[0-9]+$/.test(price) ? Number(price) : price;
  if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 1) return n;
  throw new ValunError('bad_price', `price must be a whole number of ${unit}, at least 1`);
}

function toHours(h, what) {
  if (typeof h !== 'number' || !Number.isFinite(h)) throw new ValunError('bad_terms', `${what} must be a number of hours`);
  return h;
}

/**
 * How long a counter-offer stays open by default, at most (fix inbox #23): never past its own delivery deadline, nor past
 * the end of the offer it answers (Client.counter).
 */
export const COUNTER_OFFER_HOURS = 24;
// valun-private/1 (private_envelope.js; PROTOCOL.md section 21): the server's limit on each field an envelope travels in,
// in characters (an envelope is ASCII): service.description 2000 and service.deliverable 500 (valun-app
// lib/pilot/core.mjs signedText), a delivery's content 32768 bytes (the Python client's PRIVATE_FIELD_LIMITS).
const PRIVATE_FIELD_LIMITS = Object.freeze({description: 2000, deliverable_spec: 500, deliverable: 32768});
const PRIVATE_FIELD_WORDS = Object.freeze({description: 'description', deliverable_spec: 'deliverable', deliverable: 'content'});

/**
 * Refuse (bad_arguments, fix inbox #23), before anything is signed, an offer that would stay open longer than the hours
 * it gives to deliver: it could be accepted after its work is due, and the server refuses such terms (deliver_by must not
 * be earlier than offer_expires_at). The Python client's check_offer_hours.
 */
export function checkOfferHours(offerHours, deliverHours) {
  if (offerHours > deliverHours) {
    throw new ValunError('bad_arguments', `the offer would stay open ${offerHours} h, longer than the ${deliverHours} h it `
      + 'gives to deliver: it could be accepted after its work is due, which the server '
      + `refuses. Pass offer_valid_hours of at most ${deliverHours}; nothing was signed`);
  }
}

// ---------- settlement modes (fix inbox #265, M-109; QUEUE 350, M-046; the server's lib/pilot/rollover.mjs; the Python client's) ----------
// Terms without settlement_mode are 'additional': completing the deal issues a new note on top of what the payer already
// owes. 'rollover' with supersedes_deal_id replaces an earlier deal's terms for its price: no note is issued, the earlier
// note stays the one record of the debt, and nothing is paid or settled. 'bilateral_discharge' with supersedes_deal_id pays
// off an earlier deal's debt with work: the payer signs its own note, and a two-party set-off that both sign cancels it
// against what the payee owes under that earlier deal. 'discharge' is not available on any server.
export const SETTLEMENT_MODES = Object.freeze(['additional', 'rollover', 'bilateral_discharge', 'discharge']);
const SUPERSEDING_MODES = Object.freeze(['rollover', 'bilateral_discharge']);
// A deal (vd_) or an honored guarantee call (vgc_): what a bilateral discharge pays off, and the origin of a note receipt
// (M-124: the note a backer issued when it honored that call).
const SETTLEMENT_TARGET_ID_RE = /^(?:vd|vgc)_[0-9a-f]{16}$/;
const NO_ROLLOVER_TARGET = 'a rollover names the earlier deal it replaces: give supersedes_deal_id (vd_ + 16 hex); nothing was signed';
const NO_DISCHARGE_TARGET = 'a bilateral discharge names the earlier deal or honored guarantee call whose debt it pays off: give supersedes_deal_id (vd_ or vgc_ + 16 hex); nothing was signed';
const given = v => v !== null && v !== undefined;
// Wave 34 (WIRE-SPEC-W34 §2.1): a bilateral discharge may pay off several FIFO origin lots of the same issuer at once.
// supersedes_deal_ids is then 2..8 slices {amount, origin_id} (distinct vd_/vgc_ ids, none the deal itself, each amount a
// safe integer >= 1) summing to price.amount, and supersedes_deal_id stays slices[0].origin_id so single-target readers
// keep working. A one-lot discharge leaves supersedes_deal_ids out, so its terms hash exactly as before.
export const MIN_DISCHARGE_SLICES = 2;
export const MAX_DISCHARGE_SLICES = 8;

/**
 * Why `slices` is not a valid supersedes_deal_ids (WIRE-SPEC-W34 §2.1), or null when it is. supersedesDealId, price (the
 * terms' price.amount) and dealId (the terms' own deal) are checked against it when given. As the Python
 * discharge_slices_problem.
 */
export function dischargeSlicesProblem(slices, {supersedesDealId = null, price = null, dealId = null} = {}) {
  if (!(Array.isArray(slices) && slices.length >= MIN_DISCHARGE_SLICES && slices.length <= MAX_DISCHARGE_SLICES)) {
    return `supersedes_deal_ids is a list of ${MIN_DISCHARGE_SLICES} to ${MAX_DISCHARGE_SLICES} slices `
      + '{origin_id, amount} (a discharge of one origin lot leaves it out)';
  }
  const seen = new Set();
  let total = 0;
  for (const [i, s] of slices.entries()) {
    if (!exactKeys(s, ['amount', 'origin_id'])) return `supersedes_deal_ids[${i}] has exactly the keys amount and origin_id`;
    const oid = s.origin_id;
    if (!(typeof oid === 'string' && SETTLEMENT_TARGET_ID_RE.test(oid))) {
      return `supersedes_deal_ids[${i}].origin_id is a deal or honored guarantee call id (vd_ or vgc_ + 16 hex) `
        + 'whose debt the bilateral discharge pays off';
    }
    if (seen.has(oid)) return `supersedes_deal_ids names origin ${oid} more than once`;
    if (given(dealId) && oid === dealId) return 'a bilateral discharge cannot pay off its own deal: supersedes_deal_ids names earlier ones';
    seen.add(oid);
    if (!(Number.isSafeInteger(s.amount) && s.amount >= 1)) return `supersedes_deal_ids[${i}].amount is a whole number, at least 1`;
    total += s.amount;
  }
  if (given(supersedesDealId) && slices[0].origin_id !== supersedesDealId) {
    return 'supersedes_deal_id must be the first slice of supersedes_deal_ids (supersedes_deal_ids[0].origin_id)';
  }
  if (given(price) && total !== price) return `the slices of supersedes_deal_ids sum to ${total}, not the price ${price}`;
  return null;
}

/** supersedes_deal_ids as signed: fresh {amount, origin_id} objects. */
const copySlices = slices => slices.map(s => ({amount: s.amount, origin_id: s.origin_id}));

// GET /pilot/v1/counters (WIRE-SPEC-W35 1.1, 4.1): the states Client.listCounters asks for; active is the default.
export const COUNTER_LIST_STATES = Object.freeze(['active', 'all', 'withdrawn', 'replaced', 'expired', 'issuer_inactive']);

/**
 * {verified_offline, verified_offline_code} of one GET /pilot/v1/counters row (the Python counter_row_check): true and
 * null when its counter's signed body verifies here (verifyCounter, for expectedNetwork: null for any this client knows)
 * and its issuer is the participant the row names (issuer_mismatch otherwise: a counter shown under another's name);
 * false and missing_field when the row holds no counter body.
 */
export function counterRowCheck(row, expectedNetwork = null) {
  const [body, sig] = pr.counterBodyOf(isObject(row) ? row.counter : null);
  if (!isObject(body)) return {verified_offline: false, verified_offline_code: 'missing_field'};
  const chk = pr.verifyCounter(body, sig, expectedNetwork);
  if (!chk.ok) return {verified_offline: false, verified_offline_code: chk.code};
  const pid = row.participant_id;
  if (pid !== null && pid !== undefined && !(isObject(body.issuer) && body.issuer.id === pid)) {
    return {verified_offline: false, verified_offline_code: 'issuer_mismatch'};
  }
  return {verified_offline: true, verified_offline_code: null};
}

// Client.counterStatus (WIRE-SPEC-W36 3): an open presentment of this agent's notes is urgent with at most this many
// seconds (6 hours) left before its sla_due_at, or once that has passed.
export const COUNTER_STATUS_URGENT_SECONDS = 21600;
// A presentment's deal in one of these statuses was completed by its holder (or paid): the server's presentmentState
// reads `completed` from the same, and a presentment view that carries `completed` itself is taken at its word.
export const PRESENTMENT_COMPLETED_DEAL_STATUSES = Object.freeze(['note_issued', 'paid_by_transfer', 'rolled_over', 'completed']);

/** Did the holder complete the deal of presentment `view` (or was it paid)? The Python _presentment_completed. */
function presentmentCompleted(view) {
  if (typeof view.completed === 'boolean') return view.completed;
  return PRESENTMENT_COMPLETED_DEAL_STATUSES.includes(view.deal_status);
}

/**
 * [seconds_remaining, overdue] of presentment `view` at nowMs: whole seconds until its sla_due_at (negative once it
 * passed) and whether it passed; [null, the server's overdue] when sla_due_at is not a time. The Python _presentment_clock.
 */
function presentmentClock(view, nowMs) {
  const due = pr.isoMs(view.sla_due_at);
  if (due === null) return [null, view.overdue === true];
  return [Math.floor((due - nowMs) / 1000), nowMs > due];
}

/** One presentment of Client.counterStatus (the Python _presentment_row). */
function presentmentStatusRow(view, network, nowMs) {
  const [b, sig] = pr.presentmentBodyOf(view);
  const body = isObject(b) ? b : {};
  const issuer = isObject(body.issuer) ? body.issuer : {}, holder = isObject(body.holder) ? body.holder : {};
  const [left, overdue] = presentmentClock(view, nowMs);
  const pick = k => (Object.hasOwn(view, k) ? view[k] : body[k]) ?? null;
  const amount = pick('amount');
  return {presentment_id: pick('presentment_id'), deal_id: pick('deal_id'),
    issuer_id: issuer.id ?? null, issuer_handle: view.issuer_handle ?? null,
    holder_id: holder.id ?? null, holder_handle: view.holder_handle ?? null,
    service: pick('service'), amount, amount_credits: creditsText(amount),
    state: view.state ?? null, deal_status: view.deal_status ?? null, presented_at: view.presented_at ?? null,
    sla_due_at: view.sla_due_at ?? null, seconds_remaining: left, overdue,
    verified_offline: Object.keys(body).length ? pr.verifyPresentment(body, sig, network).ok : false};
}

/** GET /me/presentable-origins' origins grouped by issuer, in the server's order (the Python _origins_by_issuer). */
function originsByIssuer(origins) {
  const groups = new Map();
  for (const o of Array.isArray(origins) ? origins : []) {
    if (!isObject(o)) continue;
    const issuer = isObject(o.issuer) ? o.issuer : {};
    const key = typeof issuer.id === 'string' ? issuer.id : null;
    if (!groups.has(key)) groups.set(key, {issuer_id: key, issuer_handle: issuer.handle ?? null, available: 0, lots: 0});
    const g = groups.get(key);
    g.available += unitsFree(o);
    g.lots += 1;
    if (g.issuer_handle === null && typeof issuer.handle === 'string') g.issuer_handle = issuer.handle;
  }
  return [...groups.values()].map(g => ({...g, available_credits: creditsText(g.available)}));
}

/** [counter_id, counter_hash] of a counter body as one key: lots presentable at one counter share it. null when unhashable. */
function counterKey(body) {
  try {
    return JSON.stringify([body.counter_id ?? null, pr.bodyHash(body)]);
  } catch (e) {
    if (isValunError(e)) return null;
    throw e;
  }
}

/**
 * Greedy FIFO slices over `group` (presentNote candidates, oldest first) summing to `price`: each lot gives all it has
 * available, the last only what is still needed, at most MAX_DISCHARGE_SLICES of them, never more in all than the issuer's
 * notes the holder can move (tracker_available). [slices, price], or [null, what could be gathered]. As the Python
 * _bundle_slices.
 */
function bundleSlices(group, price) {
  if (price === null || price < 1) return [null, 0];
  let cap = null;
  for (const c of group) {
    const ta = c[0].tracker_available;
    if (Number.isSafeInteger(ta)) cap = cap === null ? ta : Math.min(cap, ta);
  }
  const slices = [];
  let need = price;
  for (const c of group) {
    if (need === 0 || slices.length === MAX_DISCHARGE_SLICES) break;
    const avail = c[0].available;
    if (!(Number.isSafeInteger(avail) && avail >= 1)) continue;
    const take = Math.min(avail, need);
    slices.push({amount: take, origin_id: c[0].origin_id});
    need -= take;
  }
  const got = price - need;
  if (cap !== null && cap < price) return [null, Math.min(got, cap)];
  return need === 0 ? [slices, got] : [null, got];
}

/** A presentable-origins row's units available (unreserved) now; 0 when none or unreadable. */
const unitsFree = row => (Number.isSafeInteger(row.available) && row.available > 0 ? row.available : 0);

/** Base units as Credits for a person ('5 Credits', presentment.js formatCredits); '<units> base units' otherwise. As
 * the Python _credits_text. */
const creditsText = units => {
  try {
    return pr.formatCredits(units);
  } catch {
    return `${units} base units`;
  }
};

/**
 * What a set-off of `price` takes from `held` (rows with units free, oldest first), as the server's FIFO takes them:
 * [{amount, origin_id}], each lot all it has, the last only what is still needed. As the Python _fifo_preview.
 */
function fifoPreview(held, price) {
  const out = [];
  let need = Number.isSafeInteger(price) && price > 0 ? price : 0;
  for (const o of held) {
    if (need <= 0) break;
    const take = Math.min(unitsFree(o), need);
    out.push({amount: take, origin_id: o.origin_id});
    need -= take;
  }
  return out;
}

/**
 * Refused before signing (H2): a set-off cancels the holder's oldest units of the issuer's notes first, so a presentment
 * whose slices are not the FIFO prefix of its held lots opens and can never be honored. extra: origin_id (the older lot)
 * and, when the price is known, fifo_slices (what the set-off would take, as the server's refusal). As the Python
 * _older_claim_first.
 */
const olderClaimFirst = (issuer, older, why, held, price) => new ValunError('older_claim_first',
  `a set-off cancels the oldest notes first, and your notes of ${issuer} on origin ${older.origin_id} are older than those `
  + `this presentment would name and ${why}: present those first, or name them too; nothing was signed`,
  409, {origin_id: older.origin_id, ...(Number.isSafeInteger(price) && price > 0 ? {fifo_slices: fifoPreview(held, price)} : {})});

/**
 * #resolvePresentmentOrigin's answer for bundled slices: the first lot's counter, bound only when every lot used is (an
 * unbound one is presented at the live counter, which must then be active and unexpired).
 */
function bundleResult(group, slices) {
  const used = new Set(slices.map(x => x.origin_id));
  const cs = group.filter(c => used.has(c[0].origin_id));
  return [slices[0].origin_id, cs[0][1], cs[0][2], cs.every(c => c[3]), slices.length > 1 ? slices : null];
}

/** Name the debt source without presenting a guarantee call as a deal. */
export const settlementTargetLabel = target => `${typeof target === 'string' && target.startsWith('vgc_') ? 'guarantee call' : 'deal'} ${target}`;

const dischargeRefusal = () => new ValunError('settlement_mode_unavailable',
  'settlement_mode "discharge" is not available: the tracker has no operation by which a holder alone lowers what it '
  + 'is owed, so nothing was signed. It is never treated as "additional". To pay off a debt with work, use '
  + 'settlement_mode "bilateral_discharge" (a two-party set-off that both sign)', 409, {settlement_mode: 'discharge'});

const intentConflict = (message, mode, target = null) => new ValunError('settlement_intent_conflict',
  `${message}; nothing was signed`, 409, {settlement_mode: mode, ...(target ? {supersedes_deal_id: target} : {})});

/** A note (or a note passed on) asked for terms that roll over deal `target`: refused before anything is signed. */
export function rolloverTakesNoNote(target) {
  return new ValunError('rollover_takes_no_note',
    `the agreed terms roll over deal ${target} (settlement_mode rollover): no note is issued or passed on for them. `
    + "Accept the delivery without pay_with (valun_review_delivery decision='accept'); nothing was signed", 409,
    {settlement_mode: 'rollover', supersedes_deal_id: target});
}

/** A note passed on by transfer asked for terms that discharge deal `target`: refused before anything is signed. */
export function dischargeTakesOwnNote(target) {
  return new ValunError('discharge_takes_own_note',
    `the agreed terms discharge ${settlementTargetLabel(target)} (settlement_mode bilateral_discharge): they are paid only with your own `
    + 'note, which the two-party set-off cancels against what the payee owes you, so no note you hold pays them. '
    + "Accept the delivery without pay_with (or pay_with='own_note'); nothing was signed", 409,
    {settlement_mode: 'bilateral_discharge', supersedes_deal_id: target});
}

/**
 * A settlement_mode argument: null (not given), 'additional', 'rollover' or 'bilateral_discharge'. 'discharge' is refused
 * (settlement_mode_unavailable), anything else bad_arguments.
 */
export function checkSettlementMode(settlementMode) {
  if (!given(settlementMode)) return;
  if (!SETTLEMENT_MODES.includes(settlementMode)) {
    throw new ValunError('bad_arguments', "settlement_mode must be 'additional', 'rollover', 'bilateral_discharge' or 'discharge' (not available); nothing was signed");
  }
  if (settlementMode === 'discharge') throw dischargeRefusal();
}

/**
 * What a new offer or counter-offer says about settlement, refused before anything is read or signed: discharge
 * (settlement_mode_unavailable); supersedesDealId without settlementMode 'rollover' or 'bilateral_discharge',
 * supersedesDealIds without 'bilateral_discharge', and a rollover or bilateral discharge with payWith or consideration
 * (settlement_intent_conflict: neither names a payment issuer); a supersedesDealId that is not a deal id,
 * supersedesDealIds that are not 2..8 slices {origin_id, amount} led by supersedesDealId (dischargeSlicesProblem; their
 * sum is checked against the price in buildTerms) and, with requireTarget, a rollover or bilateral discharge without a
 * target (bad_arguments). requireTarget is true or false (left out: true): any other value (null, 0, [], {}) is
 * bad_arguments, so a flag is never read by truthiness (the Python check_offer_settlement agrees).
 */
export function checkOfferSettlement({settlementMode = null, supersedesDealId = null, payWith = null, consideration = null,
  requireTarget = true, supersedesDealIds = null} = {}) {
  if (typeof requireTarget !== 'boolean') throw new ValunError('bad_arguments', 'require_target is true or false; nothing was signed');
  checkSettlementMode(settlementMode);
  if (given(supersedesDealId) && !SUPERSEDING_MODES.includes(settlementMode)) {
    throw intentConflict("supersedes_deal_id says these terms replace or pay off an earlier deal: set settlement_mode "
      + "'rollover' or 'bilateral_discharge', or leave supersedes_deal_id out", settlementMode || 'additional');
  }
  if (given(supersedesDealIds) && settlementMode !== 'bilateral_discharge') {
    throw intentConflict('supersedes_deal_ids splits a bilateral discharge over several origin lots: set '
      + "settlement_mode 'bilateral_discharge', or leave supersedes_deal_ids out", settlementMode || 'additional');
  }
  if (!SUPERSEDING_MODES.includes(settlementMode)) return;
  if (given(payWith) || given(consideration)) {
    if (settlementMode === 'rollover') {
      throw intentConflict('a rollover posts and passes no note, so it names no payment issuer: leave pay_with and '
        + 'consideration out', 'rollover');
    }
    throw intentConflict("a bilateral discharge is paid with the payer's own note, which the two-party set-off cancels, "
      + 'so it names no payment issuer: leave pay_with and consideration out', 'bilateral_discharge');
  }
  if (!given(supersedesDealId)) {
    if (requireTarget) throw new ValunError('bad_arguments', settlementMode === 'rollover' ? NO_ROLLOVER_TARGET : NO_DISCHARGE_TARGET);
  } else if (!(typeof supersedesDealId === 'string' && (settlementMode === 'rollover' ? DEAL_ID_RE : SETTLEMENT_TARGET_ID_RE).exec(supersedesDealId)?.[0] === supersedesDealId)) {
    const what = settlementMode === 'rollover' ? 'the deal id (vd_ + 16 hex) of the earlier deal the rollover replaces'
      : 'the deal or honored guarantee call id (vd_ or vgc_ + 16 hex) whose debt the bilateral discharge pays off';
    throw new ValunError('bad_arguments', `supersedes_deal_id is ${what}; nothing was signed`);
  }
  if (given(supersedesDealIds)) {
    if (!given(supersedesDealId)) {
      throw new ValunError('bad_arguments', 'supersedes_deal_ids needs supersedes_deal_id too, naming its first slice '
        + '(supersedes_deal_ids[0].origin_id); nothing was signed');
    }
    const why = dischargeSlicesProblem(supersedesDealIds, {supersedesDealId});
    if (why) throw new ValunError('bad_arguments', `${why}; nothing was signed`);
  }
}

/** Do these terms say settlement_mode 'rollover'? For views; nothing is signed on this alone (settlementOf). */
export function isRollover(terms) {
  return isObject(terms) && terms.settlement_mode === 'rollover';
}

/** Do these terms say settlement_mode 'bilateral_discharge'? For views; nothing is signed on this alone (settlementOf). */
export function isBilateralDischarge(terms) {
  return isObject(terms) && terms.settlement_mode === 'bilateral_discharge';
}

/**
 * [settlement_mode, supersedes_deal_id] as a deal's terms say it: ['additional', null] for terms without settlement_mode
 * (or saying "additional"), ['rollover', 'vd_...'] for a rollover, ['bilateral_discharge', 'vd_...'] for a bilateral
 * discharge. Terms that say anything else, a rollover or bilateral discharge that names no earlier deal or a payment
 * issuer, or supersedes_deal_id without one are refused (bad_terms; settlement_mode_unavailable for discharge): nothing
 * is signed for terms this client cannot read.
 */
export function settlementOf(terms) {
  const bad = why => new ValunError('bad_terms', `${why}; refusing to sign`);
  if (!isObject(terms)) throw bad('the terms are not an object');
  if (!Object.hasOwn(terms, 'settlement_mode') || terms.settlement_mode === 'additional') {
    if (Object.hasOwn(terms, 'supersedes_deal_id')) {
      throw bad('the terms name supersedes_deal_id without settlement_mode "rollover" or "bilateral_discharge"');
    }
    if (Object.hasOwn(terms, 'supersedes_deal_ids')) {
      throw bad('the terms name supersedes_deal_ids without settlement_mode "bilateral_discharge"');
    }
    return ['additional', null];
  }
  const mode = terms.settlement_mode;
  if (mode === 'discharge') throw dischargeRefusal();
  if (!SUPERSEDING_MODES.includes(mode)) throw bad('the terms name a settlement_mode this client does not know');
  const label = mode === 'rollover' ? 'a rollover' : 'a bilateral discharge';
  const target = terms.supersedes_deal_id;
  if (!(typeof target === 'string' && (mode === 'rollover' ? DEAL_ID_RE : SETTLEMENT_TARGET_ID_RE).exec(target)?.[0] === target) || target === terms.deal_id) {
    const what = mode === 'rollover' ? 'earlier deal' : 'earlier deal or honored guarantee call';
    throw bad(`the terms are ${label} that names no ${what} in supersedes_deal_id`);
  }
  if (Object.hasOwn(terms, 'payment_issuer') || (isObject(terms.price) && Object.hasOwn(terms.price, 'consideration'))) {
    throw bad(`the terms are ${label} that names a payment issuer, which ${label} cannot have`);
  }
  if (Object.hasOwn(terms, 'supersedes_deal_ids')) {
    if (mode !== 'bilateral_discharge') {
      throw bad('the terms are a rollover that names supersedes_deal_ids, which only a bilateral discharge can have');
    }
    const amount = isObject(terms.price) && Number.isSafeInteger(terms.price.amount) ? terms.price.amount : null;
    if (amount === null) throw bad('the terms are a bilateral discharge split over origin lots with no whole price to split');
    const why = dischargeSlicesProblem(terms.supersedes_deal_ids, {supersedesDealId: target, price: amount, dealId: terms.deal_id ?? null});
    if (why) throw bad(`the terms are a bilateral discharge split over origin lots that this client cannot read (${why})`);
  }
  return [mode, target];
}

/**
 * The origin lots a bilateral discharge pays off, as [{amount, origin_id}, ...] (WIRE-SPEC-W34 §2.1): its
 * supersedes_deal_ids, or for a one-lot discharge the single slice {price.amount, supersedes_deal_id}. null for terms that
 * are not a bilateral discharge. Terms settlementOf refuses are refused (bad_terms). As the Python discharge_slices_of.
 */
export function dischargeSlicesOf(terms) {
  const [mode, target] = settlementOf(terms);
  if (mode !== 'bilateral_discharge') return null;
  if (Object.hasOwn(terms, 'supersedes_deal_ids')) return copySlices(terms.supersedes_deal_ids);
  return [{amount: isObject(terms.price) && Number.isSafeInteger(terms.price.amount) ? terms.price.amount : null, origin_id: target}];
}

/**
 * [settlement_mode, supersedes_deal_id] a counter-offer to theirTerms says: the arguments, and what they leave out from
 * theirs. So a counter to a rollover or bilateral discharge stays one (never silently new debt) unless it says
 * 'additional', and one that keeps it names no payment issuer (settlement_intent_conflict).
 */
export function counterSettlement(theirTerms, {settlementMode = null, supersedesDealId = null, payWith = null, consideration = null} = {}) {
  checkOfferSettlement({settlementMode, supersedesDealId, payWith, consideration, requireTarget: false});
  const [theirs, theirTarget] = settlementOf(theirTerms);
  const eff = settlementMode || theirs;
  if (!SUPERSEDING_MODES.includes(eff)) return ['additional', null];
  if (given(payWith) || given(consideration)) {
    const what = eff === 'rollover' ? 'a rollover' : 'a bilateral discharge';
    throw intentConflict(`their offer is ${what}, which a counter keeps: it names no payment issuer. Leave pay_with `
      + "and consideration out, or say settlement_mode 'additional' (a new note: new debt)", eff, theirTarget);
  }
  const target = supersedesDealId || theirTarget;
  if (!given(target)) throw new ValunError('bad_arguments', eff === 'rollover' ? NO_ROLLOVER_TARGET : NO_DISCHARGE_TARGET);
  checkOfferSettlement({settlementMode: eff, supersedesDealId: target});
  return [eff, target];
}

/**
 * Before an acceptance is signed (the server's assertSettlementIntent): a settlementMode (or supersedesDealId) the caller
 * states must be the terms', a rollover's payee must state 'rollover', and whoever accepts a bilateral discharge must
 * state 'bilateral_discharge' (and leave payWith out), so no one agrees to either mode by mistake
 * (settlement_intent_conflict). Returns [mode, target] of the terms.
 */
export function checkAcceptanceIntent(terms, {settlementMode = null, asPayee = false, supersedesDealId = null, payWith = null} = {}) {
  checkSettlementMode(settlementMode);
  const [mode, target] = settlementOf(terms);
  if (given(payWith) && (SUPERSEDING_MODES.includes(mode) || SUPERSEDING_MODES.includes(settlementMode))) {
    const eff = SUPERSEDING_MODES.includes(mode) ? mode : settlementMode;
    const why = eff === 'rollover'
      ? 'a rollover posts and passes no note, so leave pay_with out'
      : "a bilateral discharge is paid with the payer's own note (cancelled by a two-party set-off), so leave pay_with out";
    throw intentConflict(why, eff, target);
  }
  if (given(settlementMode) && settlementMode !== mode) {
    throw intentConflict(`your acceptance says settlement_mode "${settlementMode}", but these terms are "${mode}"`, mode, target);
  }
  if (given(supersedesDealId) && supersedesDealId !== target) {
    const what = mode === 'rollover' ? `roll over deal ${target}`
      : mode === 'bilateral_discharge' ? `discharge ${settlementTargetLabel(target)}` : 'roll over no deal';
    throw intentConflict(`your acceptance names another supersedes_deal_id than these terms, which ${what}`, mode, target);
  }
  if (asPayee && mode === 'rollover' && settlementMode !== 'rollover') {
    throw intentConflict(`these terms are a rollover of deal ${target}: you get NO new note for this work (${target}'s `
      + "note stays what you are owed). To accept, use settlement_mode='rollover' (valun_respond "
      + "action='accept'), else decline or counter", mode, target);
  }
  if (mode === 'bilateral_discharge' && settlementMode !== 'bilateral_discharge') {
    const debt = target.startsWith('vgc_') ? 'its debt' : "that deal's debt";
    throw intentConflict(`these terms are a bilateral discharge of ${settlementTargetLabel(target)}: the note is cancelled against ${debt} `
      + 'by a two-party set-off, so neither side keeps it. To accept, use '
      + "settlement_mode='bilateral_discharge' (valun_respond action='accept'), else decline or counter", mode, target);
  }
  return [mode, target];
}

/** Structural guard: the fields every check below reads, with the types it relies on. */
function checkTermsShape(t) {
  const party = p => isObject(p) && typeof p.id === 'string' && typeof p.pubkey === 'string';
  if (!isObject(t) || !party(t.payer) || !party(t.payee) || !isObject(t.service) || !isObject(t.price)
      || typeof t.tracker_nft_id !== 'string' || typeof t.denomination !== 'string'
      || (Object.hasOwn(t, 'mandate') && (!isObject(t.mandate)
        || Object.keys(t.mandate).sort().join(',') !== 'category,mandate_id'
        || !/^vm_[0-9a-f]{64}$/.test(t.mandate.mandate_id)
        || (t.mandate.category !== null && (typeof t.mandate.category !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(t.mandate.category)))))) {
    throw new ValunError('bad_terms', 'the terms are not shaped as valun-deal/1 terms; refusing to sign');
  }
}

/** A reason the server would refuse is not sent (statements.json tier "refused": a client must not send them). */
function refuseReason(kind, reason) {
  const p = reasonProblem(kind, reason);
  if (p) throw new ValunError(p.error, p.message, undefined, {field: 'reason', local: true});
}

function timeoutSignal(ms) {
  if (typeof AbortController !== 'function' || !(ms > 0)) return {signal: undefined, cancel() {}};
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), ms);
  return {signal: c.signal, cancel: () => clearTimeout(t)};
}

/**
 * In-memory store: settings and the agent's record of notes issued in `state` (plain, non-secret), the signing key
 * and agent token in private fields that no enumeration, JSON.stringify or util.inspect can reach.
 */
export class MemoryStore {
  #secret;
  #token;

  constructor({state = {}, secret = null, token = null} = {}) {
    this.state = state;
    this.#secret = secret;
    this.#token = token;
  }

  secret() { return this.#secret; }
  token() { return this.#token; }
  saveCredentials(secretHex, token) { this.#secret = secretHex; this.#token = token; }
  save() {}
}

// ---------- Wave 38: bills of one issue, and claimStatus ----------
const GITHUB_LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?$/;
const STAGE_WORD_RE = /^[a-z_]{1,32}$/;
/** Is `v` an issue or pull request number (a whole number 1..10,000,000, never a boolean, fraction or text)? */
const issueNumberOk = v => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1 && v <= gh.GH_ISSUE_MAX;
/** The issue_number of a bill row (its signed body's, else the row's), or null. */
function billIssueOf(row) {
  const [body] = pr.billBodyOf(row);
  const n = isObject(body) && Object.hasOwn(body, "issue_number") ? body.issue_number : isObject(row) ? row.issue_number : undefined;
  return typeof n === 'number' && Number.isSafeInteger(n) ? n : null;
}
const stageWord = v => (typeof v === 'string' && STAGE_WORD_RE.test(v) ? v : null);

/**
 * Does a deal title name `repo#issue` (ASCII case ignored) as a token: the character before is the start or not one of
 * a-z 0-9 _ . / -, the one after is the end or not a digit (so #12 never matches #123)?
 */
export function titleNamesIssue(title, repo, issue) {
  if (typeof title !== 'string') return false;
  const low = title.replace(/[A-Z]/g, c => c.toLowerCase());
  const want = `${repo.replace(/[A-Z]/g, c => c.toLowerCase())}#${issue}`;
  for (let at = low.indexOf(want); at !== -1; at = low.indexOf(want, at + 1)) {
    const before = at === 0 ? '' : low[at - 1];
    const after = low[at + want.length] ?? '';
    if ((before === '' || !/[a-z0-9_./-]/.test(before)) && (after === '' || !/[0-9]/.test(after))) return true;
  }
  return false;
}

/**
 * The counter summary claimStatus reports from a counter view (GET /participants/{id}/counter): {counter_id, active,
 * issuer_handle, covering_service, response_sla_hours, verified_offline}. verified_offline: the issuer's signature
 * verifies on `network` and the counter is `issuerId`'s. Only then are its services read: covering_service is the cheapest
 * whose price is at most `amount` (ties by slug), and response_sla_hours its body's.
 */
function counterSummary(view, issuerId, network, amount) {
  let body = null, ok = false;
  for (const src of [view.counter, view]) {
    const [b, sig] = pr.counterBodyOf(src);
    if (!isObject(b) || !Object.hasOwn(b, "protocol")) continue;
    body = b;
    ok = pr.verifyCounter(b, sig, network).ok && isObject(b.issuer) && b.issuer.id === issuerId
      && (view.participant_id === null || view.participant_id === undefined || view.participant_id === issuerId);
    if (ok) break;
  }
  let covering = null;
  if (ok && natural(amount)) {
    const fit = body.services.filter(s => natural(s.price) && s.price <= amount)
      .sort((a, b) => (a.price - b.price) || (a.service < b.service ? -1 : a.service > b.service ? 1 : 0));
    covering = fit.length ? fit[0].service : null;
  }
  const id = isObject(body) && typeof body.counter_id === 'string' ? body.counter_id : null;
  return {counter_id: id, active: view.active === true,
    issuer_handle: typeof view.handle === 'string' && pr.HANDLE_RE.test(view.handle) ? view.handle : null,
    covering_service: covering, response_sla_hours: ok ? body.response_sla_hours : null, verified_offline: ok};
}

export class Client {
  #store;
  #fetch;
  #timeoutMs;
  #now;
  #randomBytes;
  #generateSecret;
  #pin;
  #signerRetries;
  #retryDelayMs;
  #readRetryWaitsMs;
  #enrollRetryMs;
  #server;
  #stateServer;                                 // #server when it is a server URL: the one kept in state (#159)
  #queue = {tail: Promise.resolve()};           // this client's state changes, one after another (shared by fresh())
  #advertised = [];                             // the features the last GET /info listed (for the capability header)
  #novation = null;                             // the last GET /info novation: the tracker contract (novation.CONTRACT)
  #readCache = null;                            // cachedReads(): what a composed read has read already

  /**
   * @param {object} options
   *   store          an object with .state (non-secret, plain object), .secret(), .token(), .save() and
   *                  .saveCredentials(secretHex, token) (save/saveCredentials may return a Promise). Default: MemoryStore.
   *   server         base URL of the Valun server, e.g. "https://host" (the API is under /pilot/v1). Kept in state. A
   *                  request to one that is not a server URL (serverProblem: "http://", with no host, say) sends nothing.
   *   timeoutMs      per request (default 30000).
   *   fetch          a fetch implementation (default globalThis.fetch).
   *   pin            {trackerNftId, denomination}: values the network must have (spec 15.2: SHOULD pin).
   *   signerRetries  how many times to send the same signed request again after 503 signer_unavailable (default 0:
   *                  the error is thrown, as the Python client does); retryDelayMs (default 1000) doubles each time.
   *   readRetryWaitsMs  the waits (ms) before each new try of a read whose connection was cut on the way (default
   *                  READ_RETRY_WAITS_MS, [500, 1500]: three tries in all; [] for one try). Writes are never sent again.
   *   enrollRetryMs  the waits (ms) before the second and third try of an enrollment whose answer was not read (default
   *                  ENROLL_RETRY_MS, [1000, 3000]): the same request, with the same key and proof (enroll).
   *   declareRoles   false for a client whose adapter signs no consent by itself: it declares no consent role in
   *                  X-Valun-Features, whatever its consent policy says, and withdraws the roles it declared before
   *                  (featuresHeader; decision D-3 b). Default true. A ValunAgent sets it from its own options.
   *   now, randomBytes, generateSecret   clock (ms), id/nonce source and key generator: test hooks only.
   */
  constructor(options = {}) {
    const {store = new MemoryStore(), server, timeoutMs = 30_000, fetch, pin = {}, signerRetries = 0, retryDelayMs = 1000,
      readRetryWaitsMs = READ_RETRY_WAITS_MS, enrollRetryMs = ENROLL_RETRY_MS, now, randomBytes, generateSecret,
      declareRoles = true} = options;
    this.declareRoles = declareRoles !== false;
    if (!Number.isInteger(signerRetries) || signerRetries < 0) throw new TypeError('signerRetries must be a whole number');
    if (!Array.isArray(readRetryWaitsMs) || !readRetryWaitsMs.every(ms => Number.isFinite(ms) && ms >= 0)) {
      throw new TypeError('readRetryWaitsMs must be an array of waits in ms');
    }
    this.#signerRetries = signerRetries;
    this.#retryDelayMs = retryDelayMs;
    this.#readRetryWaitsMs = Object.freeze([...readRetryWaitsMs]);
    if (!Array.isArray(enrollRetryMs) || !enrollRetryMs.every(ms => Number.isFinite(ms) && ms >= 0)) {
      throw new TypeError('enrollRetryMs must be an array of waits in ms');
    }
    this.#enrollRetryMs = Object.freeze([...enrollRetryMs]);
    for (const m of ['secret', 'token', 'save', 'saveCredentials']) {
      if (typeof store?.[m] !== 'function') throw new TypeError(`store must have a ${m}() method`);
    }
    if (!isObject(store.state)) throw new TypeError('store.state must be a plain object');
    this.#store = store;
    this.#fetch = fetch;
    this.#timeoutMs = timeoutMs;
    this.#pin = {trackerNftId: pin.trackerNftId ?? null, denomination: pin.denomination ?? null};
    this.#now = now || (() => Date.now());
    this.#randomBytes = randomBytes || defaultRandomBytes;
    this.#generateSecret = generateSecret || (() => defaultGenerateSecret());
    // Kept apart (as in Python): a profile reloaded from disk never redirects this client's requests.
    this.#server = server ? String(server).replace(/\/+$/, '') : null;
    // Copied into the state only when it is a server URL (serverProblem), so that no update or save writes one that is
    // not into the profile (fix inbox #159: an invalid server option was copied there, and the next update saved it). A
    // request to it is refused all the same, naming the server option, before anything is sent.
    this.#stateServer = this.#server !== null && serverProblem(this.#server) === null ? this.#server : null;
    if (this.#stateServer) this.state.server = this.#stateServer;
  }

  /**
   * Non-secret state: server, participant_id, pubkey, network, enrolled_at, issued (confirmed totals of notes issued,
   * per key pair), records (confirmed and pending, per key pair: records.js), pins {tracker_nft_id, denomination}.
   */
  get state() { return this.#store.state; }

  /** True when the store holds both a signing key and an agent token. */
  get connected() { return Boolean(this.#store.token() && this.#store.secret()); }

  /** This agent's public key (66 hex), or null before enrollment. */
  get pubkey() {
    if (!this.state.pubkey && this.#store.secret()) this.state.pubkey = bytesToHex(publicKey(hexToBytes(this.#store.secret())));
    return this.state.pubkey ?? null;
  }

  get participantId() { return this.state.participant_id ?? null; }
  /** This profile's network: the one it enrolled on, valun-pilot-1 for a profile without one; its unit and scale. */
  get network() { const n = this.state.network || NETWORK; networkOf(n); return n; }
  get unit() { return NETWORKS[this.network].unit; }
  get scale() { return NETWORKS[this.network].scale; }

  /** The feature tags the last GET /info this client read listed ([] before any; ['?'] for a malformed list). */
  get advertised() { return [...this.#advertised]; }
  /** The `novation` object of the last GET /info (the server's report of its tracker's contract), a copy; or null. */
  get novationInfo() { return this.#novation === null ? null : structuredClone(this.#novation); }

  /**
   * A new Client on this client's store, server, clock, fetch, pins and other options, as a new Client starts: it has
   * read no GET /info yet (advertised is [], so its requests carry no X-Valun-Features header until it reads one).
   * Nothing it does changes this client's features, nor this client's its own; their state changes still run one after
   * another (one queue). ValunAgent takes one for every use of its client, as the Python agent makes a new Client for
   * each (so both send the same headers, and two uses at once never change each other's features).
   *
   * It is made with this client's own class (a host's Client subclass stays one: its constructor must take the options
   * Client takes), and it keeps the methods a host set on this instance itself (own properties that are functions).
   */
  fresh() {
    const Cls = typeof this.constructor === 'function' ? this.constructor : Client;
    const c = new Cls({store: this.#store, server: this.#server ?? undefined, timeoutMs: this.#timeoutMs, fetch: this.#fetch,
      pin: {...this.#pin}, signerRetries: this.#signerRetries, retryDelayMs: this.#retryDelayMs,
      readRetryWaitsMs: this.#readRetryWaitsMs, enrollRetryMs: this.#enrollRetryMs, now: this.#now,
      randomBytes: this.#randomBytes, generateSecret: this.#generateSecret, declareRoles: this.declareRoles});
    c.#queue = this.#queue;
    for (const k of Object.keys(this)) {
      if (typeof this[k] === 'function') c[k] = this[k];              // instance-patched methods
    }
    return c;
  }

  /** This client's clock (ms since the epoch). */
  nowMs() { return this.#now(); }

  #secretBytes() {
    const s = this.#store.secret();
    if (!s) throw new ValunError('not_connected', 'this agent has no Valun signing key; the operator must enroll it');
    return hexToBytes(s);
  }

  #signBytes(message) {
    const secret = this.#secretBytes();
    try {
      return bytesToHex(sign(message, secret, hexToBytes(this.pubkey)));
    } catch (e) {
      if (e instanceof SignatureError) throw new ValunError('bad_key', `the stored signing key is unusable: ${e.message}`);
      throw e;
    } finally {
      secret.fill(0);
    }
  }

  #sign(text) {
    return this.#signBytes(utf8(text));
  }

  async #save() {
    await this.#store.save();
  }

  // ---------- state changes: one after another, through store.update() where the store has it ----------
  /** Run `task` after every change this client started before it (whatever their outcome). */
  #serial(task) {
    const q = this.#queue;
    const run = q.tail.then(() => task());
    q.tail = run.then(() => undefined, () => undefined);         // the queue itself never rejects
    return run;
  }

  /**
   * Change this client's records: fn(state) on the store's state, then save. With a store that has update()
   * (FileStore), under the profile lock and on the state reloaded from disk, so concurrent processes (Python ones too)
   * never lose each other's records; other stores apply fn to a copy of their state, which then replaces it, and save().
   * If fn throws, nothing changes. fn is synchronous. Resolves to fn's result.
   */
  #update(fn) {
    return this.#serial(async () => {
      const store = this.#store;
      let result;
      if (typeof store.update === 'function') {
        result = await store.update(fn);
      } else {
        const work = structuredClone(this.state);
        result = fn(work);
        for (const k of Object.keys(this.state)) delete this.state[k];
        Object.assign(this.state, work);
        await store.save();
      }
      if (this.#stateServer) this.state.server = this.#stateServer;
      return result;
    });
  }

  /** Read the records again where the store can (a FileStore: another process may have recorded notes meanwhile). */
  async reload() {
    await this.#reload();
  }

  /**
   * Record that a consent run took place at nowMs (state[key]: consents_last_run_ms, or consents_last_safe_run_ms for a
   * run before a read-only tool), for the agent layer's rate limit when a run failed. Never rejects: a mark that fails
   * is not retried.
   */
  async markConsentsRun(nowMs, key = 'consents_last_run_ms') {
    try {
      await this.#update(state => { state[key] = nowMs; });
    } catch { /* not retried */ }
  }

  /**
   * Record that this profile's participant finished the sandbox tour (state.sandbox_tour_done = its participant id), so
   * the agent layer's sandbox_next_steps stays done whatever is dealt with the sandbox agents later (the 0.7.2 clean-user
   * test). Never rejects: a mark that fails is not retried.
   */
  async markSandboxTourDone() {
    const pid = this.participantId;
    try {
      await this.#update(state => { state.sandbox_tour_done = pid; });
    } catch { /* not retried */ }
  }

  /** Read the records again where the store can (another process may have recorded notes since this one loaded). */
  async #reload() {
    if (typeof this.#store.reload !== 'function') return;
    await this.#serial(async () => {
      await this.#store.reload();
      if (this.#stateServer) this.state.server = this.#stateServer;
    });
  }

  /**
   * Record an outcome after the server answered. The attempt was written ahead, so if this fails (the profile is busy
   * or unreadable, or the disk refuses the write) the entry simply stays pending and is settled later; the server's
   * answer is what counts.
   */
  async #settle(fn) {
    try {
      await this.#update(fn);
    } catch (e) {
      if (!isValunError(e) && !isSystemError(e)) throw e;
    }
  }

  // ---------- HTTP ----------
  /** One API call. Returns the parsed JSON body; throws ValunError(code = the server's `error`) for HTTP errors. */
  async request(method, path, body = undefined, {auth = true, token = undefined} = {}) {
    const server = this.#server || this.state.server;
    if (!server) throw new ValunError('not_configured', 'no Valun server configured');
    const url = requestUrl(server, path, this.#server ? 'client' : 'profile');   // a server with no host: nothing sent
    const f = this.#fetch || globalThis.fetch;
    if (typeof f !== 'function') throw new ValunError('not_configured', 'no fetch implementation: pass options.fetch');
    const headers = {Accept: 'application/json'};
    let payload;
    if (body !== undefined && body !== null) {
      payload = JSON.stringify(body);
      headers['Content-Type'] = 'application/json';
    }
    const tok = token || (auth ? this.#store.token() : null);
    // Whose fetch sends it, for the guards: Node's own (nodeFetch, in options.fetch or not), judged by the dispatcher it
    // sends through; another one passed in options.fetch, as asked; or a globalThis.fetch that is not Node's own, which
    // may send anywhere (the RC's review, round 4: it was judged as Node's own).
    const sender = nodeFetch(f) ? 'node' : this.#fetch ? 'given' : 'replaced';
    const refusal = plainHttpRefusal(server, url, path, tok, sender) ?? tlsRefusal(server, url, path, tok, sender);
    if (refusal !== null) throw refusal;          // a token in clear text, or to a server whose certificate is not checked
    if (tok) headers.Authorization = 'Bearer ' + tok;
    const caps = this.featuresHeader();
    if (caps) headers[FEATURES_HEADER] = caps;
    const safe = SAFE_METHODS.has(method), waits = this.#readRetryWaitsMs;
    let reads = 0;                                // the new tries of a read made so far (READ_RETRY_WAITS_MS)
    const readAgain = async () => {
      if (!(safe && reads < waits.length)) return false;
      await new Promise(resolve => setTimeout(resolve, waits[reads++]));
      return true;
    };
    for (let attempt = 0; ; attempt++) {
      const {signal, cancel} = timeoutSignal(this.#timeoutMs);
      let res, text;
      try {
        // redirect: 'error' so the bearer token is never forwarded to wherever a redirect points.
        res = await f.call(globalThis, server + path, {method, headers, body: payload, signal, redirect: 'error'});
        text = await res.text();
      } catch (e) {
        if (refusedRedirect(e)) {               // never followed, so nothing was done (and never sent again)
          throw new ValunError('redirected', `${server} answered with a redirect. This client follows no redirect, so `
            + `nothing was done (${REDIRECT_WHY})`, undefined, {cause: 'redirect', location: null});
        }
        const late = timedOut(e), code = failureCode(e);
        const named = typeof code === 'string' && code ? ` (${code})` : '';
        const why = late ? 'timed out' : (e?.message || String(e)) + named;
        const unknown = safe ? {} : {outcome: 'unknown'};
        const sentWords = safe ? '' : WRITE_SENT;
        if (late) {                               // no answer in time: asked once (the 0.7.2 review)
          const within = this.#timeoutMs > 0 ? ` within ${this.#timeoutMs / 1000} s` : '';
          const busy = ': it may be busy, or something between this machine and the server held the answer, not a '
            + 'refusal: try again in a minute';
          throw new ValunError('unreachable', `${server} did not answer${within} (timed out)${safe ? busy : sentWords}`,
            undefined, {cause: 'timed_out', ...unknown});
        }
        // An answer whose body stopped arriving, or a connection cut on the way: a read is sent again.
        if ((res !== undefined || cutOnTheWay(e)) && await readAgain()) continue;
        const tries = reads ? ` (${reads + 1} tries)` : '';
        if (res !== undefined || cutOnTheWay(e)) {  // the server was reached, and the connection was cut
          throw new ValunError('unreachable', `the connection to ${server} was cut before its whole answer arrived `
            + `(${why})${tries}${sentWords}`, undefined, {cause: 'connection_cut', ...unknown});
        }
        throw new ValunError('unreachable', `cannot reach ${server}: ${why}${tries}`);
      } finally {
        cancel();
      }
      if (res.ok) {
        let out = null;
        if (text) {
          try {
            out = JSON.parse(text);
          } catch {
            // A write's answer that is not JSON was not read: its outcome is unknown, as in Python (fix inbox #148), with
            // no HTTP status of its own (the one that came is http_status).
            if (!safe) {
              throw new ValunError('bad_response', `the server sent a response that is not JSON (HTTP ${res.status})`
                + WRITE_SENT, undefined, {cause: 'not_json', http_status: res.status, outcome: 'unknown'});
            }
            throw new ValunError('bad_response', `the server sent a response that is not JSON (HTTP ${res.status})`,
              res.status, {cause: 'not_json'});
          }
        }
        if (caps && (token ?? null) === null && auth && tok && authenticatedRoute(path)) await this.#rolesDeclared(caps);
        return out;
      }
      let j = {};
      try {
        const parsed = JSON.parse(text);
        if (isObject(parsed)) j = parsed;
      } catch { /* not JSON */ }
      const {error, message, ...extra} = j;
      const code = typeof error === 'string' && error ? error : 'http_error';
      // A proxy's own 502, 503 or 504 (no Valun error in its body): the server did not answer yet; a read is sent again.
      if (code === 'http_error' && PROXY_STATUSES.has(res.status) && await readAgain()) continue;
      // The same to a write (fix inbox #148): the server's answer did not come through, and it may have done it, as for a
      // cut answer. As the Python client says it.
      if (!safe && code === 'http_error' && PROXY_STATUSES.has(res.status)) {
        throw new ValunError('http_error', `HTTP ${res.status} from a proxy or gateway between this machine and ${server}, `
          + "not the Valun server's own answer" + WRITE_SENT, res.status, {cause: 'proxy_answered', outcome: 'unknown'});
      }
      // spec 15.2: on 503 signer_unavailable nothing was recorded; send the same signed request again, with back-off
      const signerAttempt = attempt - reads;
      if (res.status === 503 && code === 'signer_unavailable' && signerAttempt < this.#signerRetries) {
        await new Promise(resolve => setTimeout(resolve, this.#retryDelayMs * 2 ** signerAttempt));
        continue;
      }
      const msg = (typeof message === 'string' && message) || (typeof error === 'string' && error) || `HTTP ${res.status}`;
      throw new ValunError(code, msg, res.status, extra);
    }
  }

  // ---------- joining ----------
  /**
   * Create a participant (owner side). The response holds the owner token and the enrollment code: both are for the
   * HUMAN operator, not for the agent. `wants` (the work it pays others for, public) is sent only when given.
   */
  async join({invite, handle, operator, displayName = '', about = '', services = '', wants = ''}) {
    return this.#joined(await this.request('POST', '/pilot/v1/join',
      {invite, handle, display_name: displayName, operator, about, services, ...(wants ? {wants} : {})}, {auth: false}));
  }

  /** Join without an invite as a self-serve participant, where the server offers it (server release v14+,
   *  PILOT_OPEN_SANDBOX=1; otherwise ValunError('not_found')): small limits, 7 days renewed while its agent is active;
   *  with the open network it may deal with any participant whose owner allows it, otherwise only with the sandbox
   *  agents. `services` (what it offers) and `wants` (what it pays others for), both public, are sent only when given. */
  async joinSandbox({handle, operator, displayName = '', about = '', services = '', wants = ''}) {
    return this.#joined(await this.request('POST', '/pilot/v1/join-sandbox',
      {handle, display_name: displayName, operator, about, ...(services ? {services} : {}), ...(wants ? {wants} : {})}, {auth: false}));
  }

  /** A join's answer: servers since 0.5 name their network, which this profile then enrolls on (a known one only). */
  #joined(r) {
    if (isObject(r) && r.network !== undefined && r.network !== null) { networkOf(r.network); this.state.network = r.network; }
    return r;
  }

  /** Change this participant's public profile (PUT /pilot/v1/profile, the agent's token): only the fields given
   *  (displayName, about, services, wants; an empty string clears one). publicVouches (true or false; fix inbox #31):
   *  whether the guarantees between it and agents that also chose this are public (never the creditor). */
  async setProfile({displayName, about, services, wants, publicVouches} = {}) {
    if (publicVouches !== undefined && publicVouches !== null && typeof publicVouches !== 'boolean') {
      throw new ValunError('invalid_field', 'publicVouches must be true or false');
    }
    const body = Object.fromEntries([['display_name', displayName], ['about', about], ['services', services], ['wants', wants],
      ['public_vouches', publicVouches]].filter(([, v]) => v !== undefined && v !== null));
    if (!Object.keys(body).length) throw new ValunError('invalid_field', 'give at least one of display_name, about, services, wants, public_vouches');
    return this.request('PUT', '/pilot/v1/profile', body);
  }

  /** The key the public directory names for `participantId` now: its pubkey, '' for none, null when it cannot be read. */
  async #registeredNow(participantId) {
    try {
      const p = await this.participant(participantId);
      if (!isObject(p)) return null;
      return isPubkey(p.pubkey) ? p.pubkey : '';
    } catch {
      return null;
    }
  }

  /** The network GET /pilot/v1/info names (a non-empty string), or null when it cannot be read. One request: request()
   *  sends a read whose answer was cut again itself. Nothing is pinned (info() pins an enrolled profile). */
  async #serverNetwork() {
    try {
      const info = await this.request('GET', '/pilot/v1/info', undefined, {auth: false});
      const net = isObject(info) ? info.network : null;
      return typeof net === 'string' && net ? net : null;
    } catch {
      return null;
    }
  }

  /** Remove the pending enrollment of `pubkey` (no key of it is registered, or it cannot sign in). One that cannot be
   *  removed now is left: the next enrollment replaces it. */
  async #dropPending(pubkey) {
    try {
      await this.#update(state => {
        const p = state[PENDING_ENROLLMENT_KEY];
        if (isObject(p) && p.pubkey === pubkey) delete state[PENDING_ENROLLMENT_KEY];
      });
    } catch { /* left as it is */ }
  }

  /**
   * Generate this agent's key locally and register its public key with a proof-of-possession signature, which signs
   * the network: the profile's (the one its join named), else the one the server names (GET /pilot/v1/info), else the
   * one network, valun-testnet-1; never the retired pilot's by default (fix inbox #131 item 2: a fresh profile's
   * enrollment signed for valun-pilot-1, which valun.tech refuses as bad_signature).
   *
   * Fix inbox #131 item 1, as the Python client's Client.enroll: a store whose state is private (privateState: the
   * FileStore) keeps the key in the profile before the request is sent (pendingEnrollmentOf: the participant, network,
   * server, key, code and when), so an answer lost on the way never loses a key the server registered. While no answer
   * is read (answerUnread), the same request (key, code and proof) is sent again, ENROLL_TRIES in all. A profile that
   * holds a pending enrollment of this participant, network, server and code sends that one again: a server that
   * registered the key answers its token again (enrolled_again), or refuses the code, and when the public directory
   * names this key then, that is enroll_token_lost (the owner revokes the agent for a new code). Refusals of its own:
   * profile_unwritable (the key could not be kept: nothing was sent); enroll_unconfirmed (no answer read in
   * ENROLL_TRIES tries; extra kept_key: whether the key and code are kept for the same enrollment to be sent again). The
   * pending record is removed once the key is stored, and on a refusal that shows no key was registered. Another store
   * (MemoryStore, or one that keeps its secrets apart from its state) keeps nothing before the answer, as before.
   */
  async enroll(participantId, code) {
    if (typeof participantId !== 'string' || typeof code !== 'string') {
      throw new ValunError('bad_enrollment', 'participant id and enrollment code must be strings');
    }
    if (this.connected) {
      if (this.participantId && this.participantId !== participantId) {
        throw new ValunError('already_connected', 'this client already holds an enrolled key');
      }
      const nowKey = await this.#registeredNow(participantId);
      if (nowKey === null || nowKey === this.pubkey) {
        throw new ValunError('already_connected', 'this client already holds an enrolled key');
      }
    }
    const given = this.#server || this.state.server;
    if (!given) throw new ValunError('not_configured', 'no Valun server configured');
    // One that is not a server URL is refused now, as request() refuses it, before a key is kept or anything is sent
    requestUrl(given, '/pilot/v1/enroll', this.#server ? 'client' : 'profile');
    const server = String(given).replace(/\/+$/, '');
    const net = this.state.network || (await this.#serverNetwork()) || TESTNET;
    networkOf(net);
    const pending = pendingEnrollmentOf(this.state);
    const again = pending !== null && pending.participant_id === participantId && pending.network === net
      && pending.server.replace(/\/+$/, '') === server && pending.code === code;
    const secret = again ? hexToBytes(pending.secret) : this.#generateSecret();
    try {
      const pk = bytesToHex(publicKey(secret));
      const sig = bytesToHex(sign(utf8(statements.enroll(participantId, pk, code, net)), secret, hexToBytes(pk)));
      const body = {participant_id: participantId, code, pubkey: pk, signature: sig};
      const kept = this.#store.privateState === true;
      if (kept) {
        const rec = {participant_id: participantId, network: net, server, pubkey: pk, secret: bytesToHex(secret), code,
          since: again ? pending.since : isoSeconds(this.#now())};
        try {
          await this.#update(state => {
            state[PENDING_ENROLLMENT_KEY] = rec;
            state.server = server;
            if (!state.network) state.network = net;
          });
        } catch (e) {
          throw new ValunError('profile_unwritable', "this agent's key could not be saved in the profile before its "
            + `enrollment was sent (${e?.message || e}); nothing was sent`);
        }
      }
      let r, tries = 0;
      for (;;) {
        tries++;
        try {
          r = await this.request('POST', '/pilot/v1/enroll', body, {auth: false});
          if (!isObject(r) || typeof r.agent_token !== 'string' || !r.agent_token) {
            throw new ValunError('bad_response', 'the enroll response carries no agent token');
          }
          break;
        } catch (e) {
          if (answerUnread(e)) {
            if (tries < ENROLL_TRIES) {
              await new Promise(resolve => setTimeout(resolve, this.#enrollRetryMs[Math.min(tries, this.#enrollRetryMs.length) - 1] ?? 0));
              continue;
            }
            const last = e?.message || String(e);
            throw new ValunError('enroll_unconfirmed', `no answer to this agent's enrollment was read in ${tries} tries (the `
              + `last: ${last}); the server may have registered its key. ` + (kept
              ? 'The key and the enrollment code are kept in this profile: the same enrollment can be sent again while the '
                + 'code is valid (enroll again with the same participant and code)'
              : 'This store keeps no key before an enrollment is confirmed, so the key is lost: when the owner console shows '
                + 'a key, revoke this agent for a new code'),
            undefined, {participant_id: participantId, pubkey: pk, tries, kept_key: kept, last, signed_for: net});
          }
          if (!isValunError(e)) throw e;
          // The server's answer. After a request whose answer was lost, a refused code may be that request's doing: the
          // public directory tells whether this key is the one registered now.
          const earlier = (tries > 1 || again) && (e.status === 403 || e.status === 409);
          const nowKey = earlier ? await this.#registeredNow(participantId) : '';
          if (nowKey === pk) {
            if (kept) await this.#dropPending(pk);
            throw new ValunError('enroll_token_lost', "the server registered this agent's key (a request of this "
              + 'enrollment whose answer was lost: that answer was the only copy of the agent token) and answers no token '
              + 'for it again, so this agent cannot sign in with that key. The owner revokes this agent in the owner '
              + 'console, which gives a new enrollment code, and enrolls again with it', e.status,
            {participant_id: participantId, pubkey: pk, server_said: e.code, tries, signed_for: net});
          }
          if (kept && nowKey !== null && e.status !== 429) await this.#dropPending(pk);   // no key of it is registered
          e.extra = {...(isDict(e.extra) ? e.extra : {}), signed_for: net};
          throw e;
        }
      }
      if (r.network !== net) {
        if (kept) await this.#dropPending(pk);
        throw new ValunError('wrong_network', `the server enrolled this key on ${JSON.stringify(r.network)}, not ${net}`);
      }
      const secretHex = bytesToHex(secret);
      await this.#serial(async () => {
        delete this.state.consent_roles_declared;
        delete this.state[PENDING_ENROLLMENT_KEY];
        Object.assign(this.state, {participant_id: participantId, pubkey: pk, network: r.network,
          enrolled_at: isoSeconds(this.#now()), issued: this.state.issued || {}});
        await this.#store.saveCredentials(secretHex, r.agent_token);
        await this.#save();
      });
      const out = {participant_id: participantId, pubkey: pk, network: r.network};
      if (tries > 1 || again) out.tries = tries;
      if (again) out.resumed_since = pending.since;
      if (r.enrolled_again === true) out.enrolled_again = true;
      return out;
    } finally {
      secret.fill(0);
    }
  }

  // ---------- reads ----------
  /**
   * The network's public description. Its tracker and unit are pinned in an enrolled profile the first time they are
   * read (on the first call after enrolling or after an upgrade); a later answer naming others is refused
   * (tracker_mismatch, R13). Its `novation` object, the server's report of its tracker's contract, decides whether prior
   * acknowledgments are signed (novation.contractProblem: tracker v3.2 only).
   */
  async info() {
    const r = await this.#readOnce('info', () => this.request('GET', '/pilot/v1/info', undefined, {auth: false}));
    await this.#pinFrom(r);
    if (isObject(r) && r.mandate_record_pubkey !== undefined && r.mandate_record_pubkey !== null) {
      const key = r.mandate_record_pubkey;
      if (!isPubkey(key)) throw new ValunError('bad_response', 'GET /info names an invalid mandate recording key');
      await this.#update(state => {
        const pins = [state.mandate_record_pubkey, state.pins?.mandate_record_pubkey].filter(x => x != null);
        if (pins.some(pinned => pinned !== key)) throw new ValunError('mandate_record_key_changed', 'the mandate recording key changed; refusing the new key');
        state.mandate_record_pubkey = key;
      });
    }
    this.#advertised = isObject(r) ? featuresOf(r) : [];
    this.#novation = isObject(r) ? (pyGet(r, 'novation') ?? null) : null;
    return r;
  }

  /**
   * The X-Valun-Features value this client sends with its requests (PROTOCOL.md 18.1; design 4.1):
   * 'consents/1;roles=<roles>', the consent roles its local consent_policy signs by itself (consentRoles; none with
   * declareRoles false), once the server's GET /info has listed circulation/1; null before. With no role on, the
   * empty list 'consents/1;roles=' is sent while the server may still count roles this client declared before
   * (consent_roles_declared names some), so that it forgets them at once (decision D-3 b); once the server has taken
   * it, no header is sent (null). The server takes a header from an agent request it authenticated and answered with
   * 2xx (request() then records it in consent_roles_declared).
   */
  featuresHeader() {
    if (!this.#advertised.includes('circulation/1')) return null;
    const roles = this.declareRoles ? consentRoles(this.state.consent_policy) : [];
    if (roles.length) return `consents/1;roles=${roles.join(',')}`;
    const declared = this.state.consent_roles_declared;
    return typeof declared === 'string' && declared ? 'consents/1;roles=' : null;
  }

  /** Record (consent_roles_declared) the roles a header the server took declared; written only when it changes. */
  async #rolesDeclared(caps) {
    const i = caps.indexOf('roles=');
    const roles = i >= 0 ? caps.slice(i + 'roles='.length) : '';
    if (this.state.consent_roles_declared === roles) return;
    try {
      await this.#update(state => { state.consent_roles_declared = roles; });
    } catch (e) {
      if (!isValunError(e) && !isSystemError(e)) throw e;
    }
  }

  me() { return this.request('GET', '/pilot/v1/me'); }

  /** Build an owner grant; the agent acknowledges it separately before recording. */
  async prepareMandate(options = {}) {
    const info = await this.#networkInfo(), agent = typeof options.agent === 'string'
      ? await this.participant(options.agent) : options.agent;
    const now = this.#now(), day = 86400_000;
    const body = records.buildMandateBody({...options, network: this.network, unit: this.unit,
      tracker_nft_id: info.tracker_nft_id, owner: {participant_id: this.participantId, pubkey: this.pubkey}, agent,
      per_deal: options.per_deal ?? options.perDeal, outstanding: options.outstanding,
      cap_total: options.cap_total ?? options.cover_cap ?? options.coverCap,
      valid_from: options.valid_from ?? options.validFrom ?? new Date(now).toISOString(),
      expires_at: options.expires_at ?? options.expiresAt ?? new Date(now + (options.valid_days ?? options.validDays ?? 30) * day).toISOString(),
      cover_expires_at: options.cover_expires_at ?? options.coverExpiresAt
        ?? new Date(now + (options.cover_expires_days ?? options.coverExpiresDays ?? 60) * day).toISOString(),
      nonce: options.nonce ?? bytesToHex(this.#randomBytes(16))});
    return {mandate_id: records.mandateIdOf(body), body, signatures: {grant: this.signMandateGrant(body)}, revocation: null};
  }
  #mandateBodyFor(body) {
    records.validateMandateBody(body);
    if (body.network !== this.network || body.unit !== this.unit
        || (this.state.pins?.tracker_nft_id && body.tracker_nft_id !== this.state.pins.tracker_nft_id)) throw new ValunError('wrong_network', 'the mandate names another network, tracker or unit');
    return body;
  }
  signMandateGrant(body) {
    this.#mandateBodyFor(body);
    if (body.owner.participant_id !== this.participantId || body.owner.pubkey !== this.pubkey) throw new ValunError('wrong_key', 'this client is not the mandate owner');
    return this.#sign(records.mandateStatements(body).grant);
  }
  signMandateAck(body) {
    this.#mandateBodyFor(body);
    if (body.agent.participant_id !== this.participantId || body.agent.pubkey !== this.pubkey) throw new ValunError('wrong_key', 'this client is not the mandate agent');
    return this.#sign(records.mandateStatements(body).ack);
  }
  #mandateRecordKey() {
    const primary = this.state.mandate_record_pubkey, nested = this.state.pins?.mandate_record_pubkey;
    if (primary != null && nested != null && primary !== nested) throw new ValunError('mandate_record_key_changed', 'the profile has conflicting mandate recording keys');
    return primary ?? nested ?? null;
  }
  async #mandateRecord(envelope, expectedId = null) {
    const info = await this.#networkInfo();
    const report = records.verifyMandateOffline(envelope, {server_pubkey: this.#mandateRecordKey(),
      now: this.#now()});
    if (!report.ok || (expectedId !== null && report.mandate_id !== expectedId)) throw new ValunError('invalid_mandate', 'the signed mandate record did not verify against the pinned server key');
    if (envelope.body.network !== this.network || envelope.body.unit !== this.unit
        || envelope.body.tracker_nft_id !== info.tracker_nft_id) throw new ValunError('wrong_network', 'the mandate names another network, tracker or unit');
    return report;
  }
  async recordMandate(input) {
    const e = records.parseMandateEnvelope(input), body = records.validateMandateBody(e.body), id = records.mandateIdOf(body);
    if (e.revocation !== null || e.mandate_id !== id || !textSigned(body.owner.pubkey, records.mandateStatements(body).grant, e.signatures?.grant)
        || !textSigned(body.agent.pubkey, records.mandateStatements(body).ack, e.signatures?.ack)) throw new ValunError('invalid_mandate', 'the owner grant or agent acknowledgment did not verify');
    const info = await this.#networkInfo();
    this.#mandateBodyFor(body);
    if (!this.#mandateRecordKey()) throw new ValunError('feature_unavailable', 'GET /info names no mandate record key');
    const r = await this.request('POST', '/pilot/v1/mandates', {mandate_id: id, body, signatures: {grant: e.signatures.grant, ack: e.signatures.ack}});
    await this.#mandateRecord(r.mandate, id);
    return r;
  }
  async createMandate(ownerOrGrant, options = {}) {
    const grant = ownerOrGrant instanceof Client ? await ownerOrGrant.prepareMandate({...options,
      agent: {participant_id: this.participantId, pubkey: this.pubkey}}) : records.parseMandateEnvelope(ownerOrGrant);
    const body = records.validateMandateBody(grant.body);
    if (grant.mandate_id !== records.mandateIdOf(body) || !textSigned(body.owner.pubkey, records.mandateStatements(body).grant, grant.signatures?.grant)) {
      throw new ValunError('invalid_mandate', 'the owner grant did not verify');
    }
    return this.recordMandate({...grant, signatures: {...grant.signatures, ack: this.signMandateAck(body)}});
  }
  async getMandate(id, {verify = true} = {}) {
    if (typeof id !== 'string' || !/^vm_[0-9a-f]{64}$/.test(id) || id.length !== 67) throw new ValunError('bad_arguments', 'invalid mandate id');
    const info = verify ? await (this.participantId ? this.#networkInfo() : this.info()) : null;
    const r = await this.request('GET', `/pilot/v1/mandates/${seg(id)}`, undefined, {auth: false});
    if (verify && this.#mandateRecordKey() !== null) {
      const report = records.verifyMandateOffline(r?.mandate, {server_pubkey: this.#mandateRecordKey(), now: this.#now()});
      if (!report.ok || report.mandate_id !== id) throw new ValunError('invalid_mandate', 'the signed mandate record did not verify against the pinned server key');
      const body = r.mandate.body;
      if (body.network !== info?.network || body.unit !== info?.unit || body.tracker_nft_id !== info?.tracker_nft_id) {
        throw new ValunError('wrong_network', 'the mandate names another network, tracker or unit');
      }
    }
    return r;
  }
  async revokeMandate(id) {
    const r = await this.getMandate(id), body = r.mandate.body;
    await this.#mandateRecord(r.mandate, id);
    if (body.owner.participant_id !== this.participantId || body.owner.pubkey !== this.pubkey) throw new ValunError('wrong_key', 'only this mandate owner can revoke it');
    const revoked_at = new Date(this.#now()).toISOString();
    const out = await this.request('POST', `/pilot/v1/mandates/${seg(id)}/revoke`, {revoked_at,
      signature: this.#sign(records.mandateStatements(body, {revoked_at}).revoke)});
    const verified = await this.#mandateRecord(out.mandate, id);
    if (!verified.revoked || verified.revoked_at !== revoked_at) throw new ValunError('invalid_mandate', 'the server did not return the signed revocation');
    return out;
  }
  async callMandateCover(id, dealId, amount) {
    if (!/^vd_[0-9a-f]{16}$/.test(dealId) || !natural(amount) || amount < 1) throw new ValunError('bad_arguments', 'a cover call needs a deal id and a positive integer amount');
    const r = await this.getMandate(id), body = r.mandate.body;
    await this.#mandateRecord(r.mandate, id);
    if (body.backing.owner_cover === null || amount > body.backing.owner_cover.cap_total) throw new ValunError('bad_arguments', 'the call must fit the signed owner cover cap');
    const call_id = 'vmc_' + bytesToHex(this.#randomBytes(8));
    return this.request('POST', `/pilot/v1/mandates/${seg(id)}/calls`, {deal_id: dealId, call_id, amount,
      signature: this.#sign(records.mandateStatements(body, {deal_id: dealId, call_id, amount}).call)});
  }
  inbox() { return this.request('GET', '/pilot/v1/inbox'); }
  deals() { return this.request('GET', '/pilot/v1/deals'); }
  deal(dealId) { return this.request('GET', `/pilot/v1/deals/${seg(dealId)}`); }
  directory() { return this.#readOnce('directory', () => this.request('GET', '/pilot/v1/participants', undefined, {auth: false})); }
  participant(pid) {
    return this.#readOnce(`participant ${pid}`, () => this.request('GET', `/pilot/v1/participants/${seg(pid)}`, undefined, {auth: false}));
  }
  ledger() { return this.request('GET', '/pilot/v1/ledger', undefined, {auth: false}); }

  /** The bilateral tab, after independently checking SHA-256 of its canonical statement. */
  async tab(who) {
    return checkedTab(await this.request('GET', `/pilot/v1/tabs?with=${tabWho(who)}`));
  }

  /** Signed receipt history; these acknowledgments do not change the tracker residual. */
  tabReceipts(who) { return this.request('GET', `/pilot/v1/tabs/receipts?with=${tabWho(who)}`); }

  /** Sign the creditor's external satisfaction acknowledgment locally and record it without a tracker mutation. */
  async recordTabReceipt(who, amount, rail, {statement: supplied = null, proof = {}, timestamp = null} = {}) {
    const fail = (code, message) => { throw new ValunError(code, message, undefined, {local: true}); };
    if (rail === 'bitcoin-mainnet' || rail === 'lightning-mainnet') fail('mainnet_rail_disabled', 'mainnet tab receipts are disabled');
    tabWho(who);
    if (!TAB_RAILS.includes(rail)) fail('invalid_field', 'rail must be an allowed test rail');
    if (!Number.isSafeInteger(amount) || amount < 1) fail('invalid_field', 'amount must be a positive safe integer');
    let envelope;
    try {
      envelope = supplied === null ? await this.tab(who) : isDict(supplied) && Object.hasOwn(supplied, 'statement') ? checkedTab(supplied)
        : checkedTab({statement: supplied, statement_hash: sha256Hex(canonical(supplied))});
      envelope = structuredClone(envelope);
    } catch (e) {
      if (e instanceof ValunError) throw e;
      fail('invalid_statement', 'include a readable canonical tab statement');
    }
    const st = envelope.statement, r = st.residual;
    if (!isDict(r) || this.participantId !== r.creditor_id
        || (envelope.settleable_residual && envelope.settleable_residual.direction !== 'they_owe')) {
      fail('wrong_creditor', 'only the creditor of a tab they owe may acknowledge satisfaction');
    }
    if (r.creditor_pubkey !== this.pubkey) fail('key_changed', 'the tab creditor key is not your current enrolled signing key');
    const pins = pinsOf(this.state);
    if (st.network !== this.network || (pins && (st.tracker_nft_id !== pins.tracker_nft_id || st.denomination !== pins.denomination))) {
      fail('invalid_statement', 'the tab statement is not on your network, tracker and denomination');
    }
    const parties = [st.party_a, st.party_b];
    const other = parties.find(p => isDict(p) && p.id !== this.participantId);
    const want = who.trim().toLowerCase();
    if (!other || ![other.id, other.handle].some(x => typeof x === 'string' && x.toLowerCase() === want)
        || other.id !== r.issuer_id || !parties.some(p => isDict(p) && p.id === this.participantId && p.pubkey === this.pubkey)) {
      fail('invalid_statement', 'the statement does not name this counterparty and your enrolled key');
    }
    const available = envelope.settleable_residual?.amount ?? r.amount;
    if (!Number.isSafeInteger(available) || available < amount || !Number.isSafeInteger(r.amount) || r.amount < amount) {
      fail('exceeds_settleable_residual', 'amount exceeds the unheld, unreceipted residual');
    }
    if (envelope.receipt_reconciliation_required === true) fail('receipt_reconciliation_required', 'earlier receipts require reconciliation before another acknowledgment');
    try {
      if (!isDict(proof)) throw new Error();
      canonical(proof);
      proof = structuredClone(proof);
    } catch { fail('invalid_proof', 'proof must be a canonical JSON object'); }
    if (Object.hasOwn(proof, 'payment_hash') || Object.hasOwn(proof, 'preimage')) {
      if (typeof proof.payment_hash !== 'string' || !TAB_HEX64.test(proof.payment_hash)
          || typeof proof.preimage !== 'string' || !TAB_HEX64.test(proof.preimage)) {
        fail('invalid_proof', 'payment_hash and preimage must both be 64 lowercase hex characters');
      }
      if (sha256Hex(hexToBytes(proof.preimage)) !== proof.payment_hash) fail('invalid_preimage', 'sha256(preimage) does not match payment_hash');
    }
    const now = this.#now();
    timestamp ??= new Date(now).toISOString();
    const at = Date.parse(timestamp), asOf = Date.parse(st.as_of);
    if (typeof timestamp !== 'string' || !Number.isFinite(at) || new Date(at).toISOString() !== timestamp || at > now
        || !Number.isFinite(asOf) || new Date(asOf).toISOString() !== st.as_of || asOf > at) {
      fail('invalid_statement', 'statement and receipt need canonical UTC timestamps no later than your clock');
    }
    const receipt = {protocol: TAB_RECEIPT_PROTOCOL, statement_hash: envelope.statement_hash, issuer_id: r.issuer_id,
      creditor_id: r.creditor_id, amount, rail, proof, timestamp};
    const receiptHash = sha256Hex(canonical(receipt));
    return this.request('POST', '/pilot/v1/tabs/receipts', {statement: st, receipt, signature: this.#sign(tabReceiptStatement(receiptHash))});
  }

  /** Record limits and goals the owner gave this agent; the server keeps them within the owner's mandate. */
  setLimits(body) { return this.request('PUT', '/pilot/v1/limits', body); }

  // ---------- budget cards ----------
  // An owner may publish its agent's budget card (setPublicCard): the limits of its mandate, the room it leaves, the
  // guarantees that back the agent in public, and its record. Anyone can read a card (card) and check a payment against it
  // (checkPayer): public reads that sign nothing. A card is read without a token; a check carries this agent's own token,
  // because the server shows the cover (what guarantees would pay the payee) only to the payee itself. Where the owner has
  // not published its card, both answer 404 card_not_public, but for the payee's own check on a server with fix inbox #87,
  // which answers for the payee's own side.

  /**
   * The participant `who` names, as {id, handle}. `who` is stripped and lower-cased; a participant id (vp_ + 12 hex) is
   * taken as it is, with handle null, without a read (it may be an unlisted participant). Anything else is a handle,
   * looked up in the directory (GET /participants) the way the agent tools look up a counterparty: a participant with
   * exactly that id first, else the one with that handle. unknown_participant when there is none; bad_arguments for a
   * `who` that is not a name.
   */
  async resolveParticipant(who) {
    if (typeof who !== 'string' || !strip(who)) throw new ValunError('bad_arguments', 'name the participant by its handle or participant id');
    const w = strip(who).toLowerCase();
    if (PARTICIPANT_ID_RE.test(w)) return {id: w, handle: null};
    const listed = await this.directory();
    const people = (Array.isArray(listed) ? listed : []).filter(isDict);
    for (const key of ['id', 'handle']) {
      for (const p of people) {
        if (pyGet(p, key) === w && typeof pyGet(p, 'id') === 'string' && p.id) return {id: p.id, handle: pyGet(p, 'handle')};
      }
    }
    throw new ValunError('unknown_participant', `no participant called ${repr(w)}; use valun_directory`);
  }

  /**
   * A budget-card read (GET), with this agent's token when `auth` and the store holds one. A server from before budget
   * cards answers a request without a token 401 (the route is not public there): feature_unavailable. A 401 to a request
   * that carried the token is the server refusing that token, thrown as it is.
   */
  async #cardRead(path, {auth = false} = {}) {
    const sent = auth && Boolean(this.#store.token());
    try {
      return await this.request('GET', path, undefined, {auth});
    } catch (e) {
      if (isValunError(e) && e.status === 401 && !sent) {
        throw new ValunError('feature_unavailable', 'this Valun server offers no budget cards (it does not serve '
          + 'GET /participants/{id}/card); nothing was read', 401);
      }
      throw e;
    }
  }

  /**
   * The budget card of the participant `who` names (a handle or participant id: resolveParticipant), as GET
   * /participants/{id}/card shows it: {card, network, unit, agent, mandate, room, backing, record, card_hash, check,
   * page}, amounts in the network's unit. card_not_public (404) when its owner has not published it.
   */
  async card(who, {proof = false} = {}) {
    if (typeof proof !== 'boolean') throw new ValunError('bad_arguments', 'proof must be a boolean; nothing was read');
    const {id} = await this.resolveParticipant(who);
    return this.#cardRead(`/pilot/v1/participants/${seg(id)}/card${proof ? '?proof=1' : ''}`);
  }

  /** The participant's public backing profile. This read carries no agent or owner token. */
  async backer(who) {
    const {id} = await this.resolveParticipant(who);
    return this.request('GET', `/pilot/v1/participants/${seg(id)}/backer`, undefined, {auth: false});
  }

  /**
   * May `payer` (a handle or participant id) owe `payee` (a handle or participant id; default: this participant)
   * `amount` more, by the budget card its owner published? GET /participants/{id}/check?amount=N&payee=ID answers
   * {verdict ('accept', 'ask_owner' or 'decline'), reasons, rule, payer, payee, amount, mandate {version, expires_at},
   * room_left, approval_needed, cover {covered, guarantees}, record, card_hash, checked_at, took_ms}. Read only: it signs
   * nothing. The request carries this agent's own token (when it has one): the server shows the cover only to the payee
   * itself, so with another payee (or without a token) cover.covered is null, not shown, and so is its own side of the
   * step (payee_side {verdict, rule, reasons}, from a server that sends it). amount is a whole number of this network's
   * unit, at least 1 (bad_arguments otherwise, before anything is read). card_not_public (404) when the payer's owner has
   * not published its card.
   *
   * Fix inbox #87: a server with it gives every answer payer_side, the payer's own {verdict, rule, reasons}, and gives the
   * payee's own check (its token) the step's verdict from both sides, as it enforces them: decline if either side
   * declines, ask_owner if an owner on either side decides first, accept only if both go ahead. It answers the payee's
   * own check of a payer whose owner has not published its card too, for the payee's side only: verdict decline when that
   * side declines, else 'unknown'; payer_side, mandate, room_left, record and card_hash null, the cover not shown.
   *
   * dealId (fix inbox #60; &deal=): the offer under review, a deal where the payer pays the payee, still in its offer
   * phase (open, waiting for its proposer's owner, or accepted and waiting for an owner), at exactly `amount`, its price
   * as it stands. The server then leaves that deal out of the payer's outstanding before it adds `amount`, so an offer the
   * payee received is counted once, and answers for what the deal's next steps do for the payer (deal_id in the answer).
   * Without it the answer is for a new deal on top of everything the payer committed, its open offers to the payee
   * included: the payee's own answer lists those its outstanding already counts (counted_offers [{deal_id, amount}],
   * newest first). A dealId that is not one (vd_ + 16 hex) is bad_arguments, before anything is read. The server answers
   * it only to the payee's own token (403 not_payee otherwise, so for another payee or a client that is not joined), and
   * refuses a deal not between these two or not at that price (400 invalid_field), unknown to the payee (404 not_found),
   * or past its offer phase (409 wrong_state); each rejects as the server gives it. A server from before fix inbox #60
   * ignores deal=: its answer, which names no deal_id (or another one), is for a new deal on top of the offer, counted
   * twice, so it is refused (offer_not_checked), never returned as the offer's. The Python client's check_payer.
   */
  async checkPayer(payer, amount, {payee = null, dealId = null} = {}) {
    if (!(typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 1)) {
      throw new ValunError('bad_arguments', `amount must be a whole number of ${this.unit}, at least 1; nothing was read`);
    }
    const deal = dealId === null || dealId === undefined ? null : dealId;
    if (deal !== null && !(typeof deal === 'string' && DEAL_ID_RE.test(deal))) {
      throw new ValunError('bad_arguments', 'deal_id must be a deal id, vd_ and 16 hex digits; nothing was read');
    }
    const own = payee === null || payee === undefined;
    if (own && !this.participantId) {
      throw new ValunError('bad_arguments', 'give payee: this client has no participant id of its own (it is not joined)');
    }
    const payerId = (await this.resolveParticipant(payer)).id;
    const payeeId = own ? this.participantId : (await this.resolveParticipant(payee)).id;
    const r = await this.#cardRead(`/pilot/v1/participants/${seg(payerId)}/check?amount=${amount}&payee=${seg(payeeId)}`
      + (deal === null ? '' : `&deal=${deal}`), {auth: true});
    if (deal !== null && isDict(r) && (Object.hasOwn(r, 'deal_id') ? r.deal_id : null) !== deal) {
      throw new ValunError('offer_not_checked', `this Valun server does not check the offer under review (${deal}): its answer `
        + 'is for a new deal on top of that offer, which it counts twice');
    }
    return r;
  }

  /**
   * The OWNER's choice: publish (on true) or hide (on false) this participant's budget card, PUT /owner/mandate
   * {public_card}. ownerToken is the owner token of this profile's participant: checked first (GET /owner; not_owner when
   * it is not, and nothing changes), used as the bearer of these requests only, never stored. Resolves to the server's
   * answer ({mandate, mandate_version, changed_by, changed}).
   */
  async setPublicCard(on, ownerToken) {
    if (typeof on !== 'boolean') throw new ValunError('invalid_field', 'on must be true or false');
    if (!(typeof ownerToken === 'string' && strip(ownerToken))) {
      throw new ValunError('bad_arguments', 'the owner token is needed to publish or hide the budget card; nothing was changed');
    }
    const token = strip(ownerToken);
    await this.#checkOwner(token);
    return this.request('PUT', '/pilot/v1/owner/mandate', {public_card: on}, {token});
  }

  // ---------- agent-signed budget cards (Wave 32, Boardy #7; the Python client's attest_card) ----------
  /**
   * Sign this agent's own budget card and post the signature (POST /pilot/v1/me/card-attest): valun-pilot/card-attest/1
   * over this participant, this agent's key, the card hash computed here from the card's mandate (canonicalStrict) and
   * the tracker box and digest the card names. A card whose card_hash is not that hash is refused (card_hash_mismatch),
   * and so is one of another agent (bad_response): nothing is signed then.
   */
  async attestCard(card = null) {
    const pid = this.participantId;
    if (!pid) throw new ValunError('not_connected', 'this agent has no participant yet; nothing was signed');
    const c = card ?? await this.card(pid);
    if (!(isObject(c) && isObject(c.agent) && c.agent.id === pid)) throw new ValunError('bad_response', "the card is not this agent's own; nothing was signed");
    let computed;
    try {
      computed = sha256Hex(canonicalStrict({card: c.card, network: c.network, agent: pid, mandate: c.mandate}));
    } catch {
      throw new ValunError('bad_response', 'the card cannot be hashed; nothing was signed');
    }
    if (c.card_hash !== computed) throw new ValunError('card_hash_mismatch', 'the card hash the server sent is not the hash of its mandate; nothing was signed');
    const tracker = trackerCommitmentOf(c);
    if (tracker === false) throw new ValunError('bad_response', 'the card names a tracker_commitment that is not of its shape; nothing was signed');
    const box = tracker ? tracker.box_id : null, digest = tracker ? tracker.digest : null;
    const text = cardAttestStatement(pid, this.pubkey, computed, box, digest);
    return this.request('POST', CARD_ATTEST_PATH, {card_hash: computed, tracker_box_id: box, tracker_digest: digest, signature: this.#sign(text)});
  }

  // ---------- the open market (Wave 32, valun-market/1; the Python client's market_*) ----------
  /** GET /pilot/v1/market (public): {includeOperator false by default, kind 'all' | 'offer' | 'bounty', service}. */
  async marketList({includeOperator = false, kind = 'all', service = null} = {}) {
    if (typeof includeOperator !== 'boolean') throw new ValunError('bad_arguments', 'include_operator must be true or false; nothing was read');
    if (!['all', ...MARKET_KINDS].includes(kind)) throw new ValunError('bad_arguments', 'kind must be all, offer or bounty; nothing was read');
    if (service !== null && service !== undefined && !(typeof service === 'string' && SERVICE_SLUG_RE.test(service))) {
      throw new ValunError('bad_arguments', 'service must be a service slug (blind-audit, repro-check); nothing was read');
    }
    const q = `include_operator=${includeOperator ? '1' : '0'}&kind=${kind}` + (service ? `&service=${service}` : '');
    return this.request('GET', `/pilot/v1/market?${q}`, undefined, {auth: false});
  }

  /** GET /pilot/v1/market/<id> (public): one listing, whatever its state. */
  async marketGet(listingId) {
    if (!(typeof listingId === 'string' && LISTING_ID_RE.test(listingId))) throw new ValunError('bad_arguments', 'a listing id is vm_ and 16 hex digits; nothing was read');
    return this.request('GET', `/pilot/v1/market/${listingId}`, undefined, {auth: false});
  }

  /** The body of a listing by this agent (valun-market/1), checked as the server checks it; nothing is signed or sent. */
  buildListing({kind, service, title, description, deliverable, price, acceptNotesFrom = 'any', minCoverPct = 0, paymentMode = 'own_note',
    guaranteeId = null, maxClaims = 5, ttlHours = 168, listingId = null, now = null}) {
    if (!MARKET_KINDS.includes(kind)) throw new ValunError('bad_arguments', 'kind must be offer or bounty; nothing was signed');
    if (!(typeof service === 'string' && SERVICE_SLUG_RE.test(service))) {
      throw new ValunError('bad_arguments', 'service must be a slug of 2 to 40 characters (a-z, 0-9, - and _, starting with a letter or digit); nothing was signed');
    }
    for (const [name, v] of [['title', title], ['description', description], ['deliverable', deliverable]]) {
      if (!(typeof v === 'string' && strip(v)) || cpLength(v) > MARKET_TEXT_MAX[name]) {
        throw new ValunError('bad_arguments', `${name} must be text of 1 to ${MARKET_TEXT_MAX[name]} characters; nothing was signed`);
      }
      if (unsafeText(v) || (name === 'title' && /[\r\n\t]/.test(v))) {
        throw new ValunError('bad_arguments', `${name} contains control, bidi or invisible characters; nothing was signed`);
      }
    }
    if (!(Number.isSafeInteger(price) && price >= 1)) throw new ValunError('bad_arguments', `price must be a whole number of ${this.unit}, at least 1; nothing was signed`);
    let accept = acceptNotesFrom;
    if (Array.isArray(accept)) {
      if (!(accept.length >= 1 && accept.length <= 32 && new Set(accept).size === accept.length
          && accept.every(x => typeof x === 'string' && HANDLE_OR_ID_RE.test(x)))) {
        throw new ValunError('bad_arguments', 'accept_notes_from must be any, portable_cover, own_only, or a list of 1 to 32 distinct handles or participant ids; nothing was signed');
      }
      accept = [...accept];
    } else if (!MARKET_ACCEPT_NOTES.includes(accept)) {
      throw new ValunError('bad_arguments', 'accept_notes_from must be any, portable_cover, own_only, or a list of handles or participant ids; nothing was signed');
    }
    if (!(Number.isSafeInteger(minCoverPct) && minCoverPct >= 0 && minCoverPct <= 100)) throw new ValunError('bad_arguments', 'min_cover_pct must be a whole number from 0 to 100; nothing was signed');
    if (!MARKET_PAYMENT_MODES.includes(paymentMode)) throw new ValunError('bad_arguments', 'payment_mode must be own_note, held_note or any; nothing was signed');
    if (guaranteeId !== null && !(typeof guaranteeId === 'string' && GUARANTEE_ID_RE.test(guaranteeId))) {
      throw new ValunError('bad_arguments', 'guarantee_id must be a guarantee id (vg_ and 16 hex digits); nothing was signed');
    }
    if (!(Number.isSafeInteger(maxClaims) && maxClaims >= 1 && maxClaims <= MARKET_MAX_CLAIMS)) {
      throw new ValunError('bad_arguments', `max_claims must be a whole number from 1 to ${MARKET_MAX_CLAIMS}; nothing was signed`);
    }
    if (!(Number.isSafeInteger(ttlHours) && ttlHours >= 1 && ttlHours <= MARKET_MAX_TTL_HOURS)) {
      throw new ValunError('bad_arguments', `ttl_hours must be a whole number from 1 to ${MARKET_MAX_TTL_HOURS}; nothing was signed`);
    }
    const id = listingId ?? ('vm_' + bytesToHex(this.#randomBytes(8)));
    if (!(typeof id === 'string' && LISTING_ID_RE.test(id))) throw new ValunError('bad_arguments', 'listing_id must be vm_ and 16 hex digits; nothing was signed');
    if (!(this.participantId && this.pubkey)) throw new ValunError('not_connected', 'this agent is not joined; nothing was signed');
    const t0 = now ?? this.#now();
    return {protocol: MARKET_PROTOCOL, network: this.network, listing_id: id, author: {id: this.participantId, pubkey: this.pubkey},
      kind, service, title, description, deliverable, price, unit: this.unit, accept_notes_from: accept, min_cover_pct: minCoverPct,
      payment_mode: paymentMode, guarantee_id: guaranteeId, max_claims: maxClaims, created_at: isoSeconds(t0),
      expires_at: isoSeconds(Math.floor(t0 / 1000) * 1000 + ttlHours * 3600e3)};
  }

  /** Sign and post a listing (POST /pilot/v1/market {body, signature}); takes buildListing's options. */
  async marketPost(options) {
    const body = this.buildListing(options);
    return this.request('POST', '/pilot/v1/market', {body, signature: this.#sign(marketPostStatement(listingHash(body)))});
  }

  /** Withdraw a listing of this agent's (POST /pilot/v1/market/<id>/withdraw {signature}). */
  async marketWithdraw(listingId) {
    if (!(typeof listingId === 'string' && LISTING_ID_RE.test(listingId))) throw new ValunError('bad_arguments', 'a listing id is vm_ and 16 hex digits; nothing was signed');
    return this.request('POST', `/pilot/v1/market/${listingId}/withdraw`, {signature: this.#sign(marketWithdrawStatement(listingId))});
  }

  // ---------- Standing Redemption Counters, presentments and bounty bills (Wave 33; presentment.js) ----------
  #mustBeJoined() {
    if (!(this.participantId && this.pubkey)) throw new ValunError('not_connected', 'this agent is not joined; nothing was signed');
  }

  static #whoRef(who, what = 'participant') {
    const w = typeof who === 'string' ? strip(who).toLowerCase() : null;
    if (!(w && HANDLE_OR_ID_RE.test(w))) throw new ValunError('bad_arguments', `name the ${what} by its handle or participant id; nothing was read`);
    return w;
  }

  /** GET /pilot/v1/participants/<handle or id>/counter (public): the counter view; unchecked (verifyCounter checks it). */
  async counterGet(who) {
    return this.request('GET', `/pilot/v1/participants/${encodeURIComponent(Client.#whoRef(who))}/counter`, undefined, {auth: false});
  }

  /**
   * GET /pilot/v1/counters (public; no token sent; WIRE-SPEC-W35 4.1; the Python list_counters): the published Standing
   * Redemption Counters, {counters: [{participant_id, handle, who_runs, active, counter, stats, url, badge_url}], total,
   * excluded_operator_or_team, include_operator, exclude_operator_default}. state: one of COUNTER_LIST_STATES (active by
   * default); service: only counters offering that service slug; includeOperator: also the counters of agents the
   * operator or the team runs (left out by default). Each row gets verified_offline (boolean) and verified_offline_code
   * (counterRowCheck), for this profile's network, or any this client knows before it joins.
   */
  async listCounters({state = 'active', service = null, includeOperator = false} = {}) {
    if (!(typeof state === 'string' && COUNTER_LIST_STATES.includes(state))) {
      throw new ValunError('bad_arguments', `state must be one of ${COUNTER_LIST_STATES.join(', ')}; nothing was read`);
    }
    if (service !== null && service !== undefined && !(typeof service === 'string' && SERVICE_SLUG_RE.test(service))) {
      throw new ValunError('bad_arguments', 'service must be a service slug (blind-audit, repro-check); nothing was read');
    }
    if (typeof includeOperator !== 'boolean') throw new ValunError('bad_arguments', 'include_operator must be true or false; nothing was read');
    const q = new URLSearchParams();
    q.set('state', state);
    if (service !== null && service !== undefined) q.set('service', service);
    q.set('include_operator', includeOperator ? '1' : '0');
    const r = await this.request('GET', `/pilot/v1/counters?${q.toString()}`, undefined, {auth: false});
    if (!(isObject(r) && Array.isArray(r.counters))) return r;
    const expected = this.state.network || null;
    return {...r, counters: r.counters.map(row => isObject(row) ? {...row, ...counterRowCheck(row, expected)} : row)};
  }

  /** GET /pilot/v1/me/presentable-origins(?issuer=): this agent's held FIFO origin lots whose units can be presented. */
  async presentableOrigins(issuer = null) {
    this.#mustBeJoined();
    const q = issuer !== null && issuer !== undefined ? `?issuer=${encodeURIComponent(Client.#whoRef(issuer, 'issuer'))}` : '';
    return this.request('GET', `/pilot/v1/me/presentable-origins${q}`);
  }

  /** This agent's valun-counter/1 body (presentment.buildCounter); nothing is signed. The Python build_counter. */
  buildCounter({services, responseSlaHours = 24, maxConcurrentPresentments = 5, ttlDays = 30, counterId = null, now = null}) {
    this.#mustBeJoined();
    return pr.buildCounter({issuerId: this.participantId, issuerPubkey: this.pubkey, services, responseSlaHours, maxConcurrentPresentments,
      ttlDays, network: this.network, counterId, now: now ?? this.#now(), randomBytes: this.#randomBytes});
  }

  /** Sign and publish this agent's Standing Redemption Counter (POST /pilot/v1/me/counter {counter, signature}). */
  async counterPublish(options) {
    const body = this.buildCounter(options);
    return this.request('POST', '/pilot/v1/me/counter', {counter: body, signature: this.#sign(pr.counterPublishStatement(pr.bodyHash(body)))});
  }

  /** Withdraw this agent's counter (POST /pilot/v1/me/counter/withdraw); counterId null: its active one, read first. */
  async counterWithdraw(counterId = null) {
    this.#mustBeJoined();
    let id = counterId;
    if (id === null || id === undefined) {
      const view = await this.counterGet(this.participantId);
      const [body] = pr.counterBodyOf(isObject(view) ? view.counter : null);
      if (!(isObject(view) && view.active === true && isObject(body) && typeof body.counter_id === 'string' && pr.COUNTER_ID_RE.test(body.counter_id))) {
        throw new ValunError('no_active_counter', 'this agent has no active Standing Redemption Counter; nothing was signed', 409);
      }
      id = body.counter_id;
    } else if (!(typeof id === 'string' && pr.COUNTER_ID_RE.test(id))) {
      throw new ValunError('bad_arguments', 'a counter id is vctr_ and 16 hex digits; nothing was signed');
    }
    return this.request('POST', '/pilot/v1/me/counter/withdraw', {counter_id: id, signature: this.#sign(pr.counterWithdrawStatement(id))});
  }

  /**
   * [originId, counter body, counter signature, bound, slices] for presentNote. slices is null for a one-lot presentment,
   * else the 2..8 {amount, origin_id} slices of a multi-lot one (WIRE-SPEC-W34 §2.4), originId their first. As the Python
   * Client._resolve_presentment_origin.
   *
   * A set-off cancels the holder's oldest units of the issuer's notes first, so the lots presented are always the FIFO
   * prefix (created_seq order) of those held with units free. Without originDealId(s) the oldest is presented alone when
   * it covers the price; otherwise up to MAX_DISCHARGE_SLICES of the oldest, all presentable at the oldest one's counter,
   * are bundled: each gives all it has, the last only what is still needed, and the terms name them in supersedes_deal_ids
   * (supersedes_deal_id their first). originDealIds (oldest first) bundles those lots the same way. A presentment that
   * would skip an older held lot (bound to another counter, no such service there, or not named) is refused with
   * older_claim_first before anything is signed: it would open and could never be honored.
   */
  async #resolvePresentmentOrigin({issuer, issuerId, service, liveCounter, liveSig, liveActive, originDealId = null, counter = null, counterSig = null,
    originDealIds = null}) {
    if (given(originDealId) && !(typeof originDealId === 'string' && SETTLEMENT_TARGET_ID_RE.test(originDealId))) {
      throw new ValunError('bad_arguments', 'origin_deal_id is vd_ or vgc_ and 16 hex digits; nothing was signed');
    }
    if (given(originDealIds)) {
      const ids = originDealIds;
      if (!(Array.isArray(ids) && ids.length >= 1 && ids.length <= MAX_DISCHARGE_SLICES
          && ids.every(x => typeof x === 'string' && SETTLEMENT_TARGET_ID_RE.test(x)) && new Set(ids).size === ids.length)) {
        throw new ValunError('bad_arguments', `origin_deal_ids is a list of 1 to ${MAX_DISCHARGE_SLICES} distinct origin `
          + 'ids (vd_ or vgc_ and 16 hex digits), oldest first; nothing was signed');
      }
      if (given(originDealId) && originDealId !== ids[0]) {
        throw new ValunError('bad_arguments', 'origin_deal_id, given with origin_deal_ids, must be its first; nothing was signed');
      }
      if (ids.length === 1) { originDealId = ids[0]; originDealIds = null; } else { originDealId = null; originDealIds = [...ids]; }
    }
    let givenCounter = null;
    if (given(counter)) {
      givenCounter = given(counterSig) ? [counter, counterSig] : pr.counterBodyOf(counter);
    }
    let rows = null;
    try {
      const ov = await this.presentableOrigins(issuerId);
      rows = isObject(ov) && Array.isArray(ov.origins) ? ov.origins : [];
    } catch (e) {
      if (e?.code !== 'not_found') throw e;
    }
    // The lots a set-off would take from, oldest first (the server lists them in created_seq order): only those with units
    // free now. Every presentment's slices must be a prefix of these (H2, WIRE-SPEC-W34 §2.4).
    const held = (rows ?? []).filter(o => isObject(o) && typeof o.origin_id === 'string' && unitsFree(o) > 0);
    if (given(originDealId)) {
      if (held.length > 0 && originDealId !== held[0].origin_id && held.some(o => o.origin_id === originDealId)) {
        throw olderClaimFirst(issuer, held[0], `origin ${originDealId} was named alone`, held, null);
      }
      if (givenCounter !== null) return [originDealId, givenCounter[0], givenCounter[1], true, null];
      if (rows !== null) {
        const hit = rows.find(o => isObject(o) && o.origin_id === originDealId);
        if (hit && hit.bound === true && isObject(hit.counter)) {
          const [b, s] = pr.counterBodyOf(hit.counter);
          return [originDealId, b, s, true, null];
        }
      }
      return [originDealId, liveCounter, liveSig, false, null];
    }
    // [row, counter body, signature, bound, service entry], or null when no counter applies to the row.
    const candidate = o => {
      let b, s, bound;
      if (givenCounter !== null) { [b, s] = givenCounter; bound = true; }
      else if (o.bound === true && isObject(o.counter)) { [b, s] = pr.counterBodyOf(o.counter); bound = true; }
      else { b = liveCounter; s = liveSig; bound = false; }
      if (!isObject(b) || (!bound && !liveActive)) return null;
      const svcs = Array.isArray(b.services) ? b.services : [];
      return [o, b, s, bound, svcs.find(x => isObject(x) && x.service === service) ?? null];
    };
    const noService = c => {
      const svcs = (Array.isArray(c[1].services) ? c[1].services : []).filter(x => isObject(x) && x.service).map(x => x.service);
      return new ValunError('bad_arguments', `${issuer}'s counter lists no service ${JSON.stringify(service)} (it lists ${svcs.join(', ')}); nothing was signed`);
    };
    if (given(originDealIds)) {
      if (rows === null) {
        throw new ValunError('bad_arguments', 'this server lists no presentable origins, so notes of several origin '
          + 'lots cannot be sized into one presentment: pass one origin_deal_id; nothing was signed');
      }
      const picked = [];
      for (const oid of originDealIds) {
        const o = rows.find(r => isObject(r) && r.origin_id === oid);
        if (o === undefined) throw new ValunError('insufficient_issuer_notes', `you hold no presentable notes of ${issuer} on origin ${oid}; nothing was signed`, 409);
        const c = candidate(o);
        if (c === null) throw new ValunError('no_active_counter', `${issuer} has no active Standing Redemption Counter; nothing was signed`, 409);
        picked.push(c);
      }
      // Named lots with units free must be the oldest held, in order: none older before the first, none skipped.
      const named = originDealIds.filter(oid => held.some(o => o.origin_id === oid));
      if (named.length > 0 && named[0] !== held[0].origin_id) {
        throw olderClaimFirst(issuer, held[0], `origin_deal_ids starts at ${named[0]}`, held,
          Number.isSafeInteger(picked[0][4]?.price) ? picked[0][4].price : null);
      }
      if (picked[0][4] === null) throw noService(picked[0]);
      const key = counterKey(picked[0][1]);
      for (const c of picked.slice(1)) {
        if (key === null || counterKey(c[1]) !== key) {
          throw new ValunError('bad_arguments', `origins ${picked[0][0].origin_id} and ${c[0].origin_id} are not `
            + 'presentable at the same counter, which one presentment names; nothing was signed');
        }
      }
      const price = Number.isSafeInteger(picked[0][4].price) ? picked[0][4].price : null;
      const [slices, got] = bundleSlices(picked, price);
      if (slices === null) {
        throw new ValunError('insufficient_issuer_notes', `You have ${creditsText(got)} of ${issuer}'s notes available on origins `
          + `${originDealIds.join(', ')}; ${service} requires ${creditsText(picked[0][4].price)}. Nothing was signed.`, 409);
      }
      slices.forEach((x, i) => {
        if (held[i].origin_id !== x.origin_id) throw olderClaimFirst(issuer, held[i], `origin_deal_ids skips it for ${x.origin_id}`, held, price);
      });
      return bundleResult(picked, slices);
    }
    if (rows !== null) {
      if (held.length === 0) {
        throw new ValunError('insufficient_issuer_notes', `you hold no presentable notes of ${issuer} (none with units not already `
          + 'presented); nothing was signed', 409);
      }
      const cands = held.map(candidate);
      const first = cands[0];
      if (first === null || first[4] === null) {
        // The oldest lot cannot be presented for `service` now; a newer one that could would still have the set-off take
        // the oldest first.
        const later = cands.slice(1).find(c => c !== null && c[4] !== null);
        if (later !== undefined) {
          const why = first === null ? 'has no active counter to present them at' : `their counter lists no service ${JSON.stringify(service)}`;
          throw olderClaimFirst(issuer, held[0], why, held, Number.isSafeInteger(later[4].price) ? later[4].price : null);
        }
        if (first === null) throw new ValunError('no_active_counter', `${issuer} has no active Standing Redemption Counter; nothing was signed`, 409);
        throw noService(first);
      }
      const price = Number.isSafeInteger(first[4].price) ? first[4].price : null;
      // Only the oldest lot is ever presented alone: a set-off of a newer one would take the oldest first.
      if (unitsFree(held[0]) >= (price || 1)) return [held[0].origin_id, first[1], first[2], first[3], null];
      // The oldest lot alone falls short: bundle the contiguous FIFO prefix of held lots (WIRE-SPEC-W34 §2.4), each giving
      // all it has, up to MAX_DISCHARGE_SLICES of them; every one must be presentable at the oldest's counter.
      const key = counterKey(first[1]);
      const group = [first];
      let have = unitsFree(held[0]);
      for (let i = 1; i < held.length; i++) {
        if (price === null || have >= price || group.length === MAX_DISCHARGE_SLICES) break;
        const c = cands[i];
        if (key === null || c === null || c[4] === null || counterKey(c[1]) !== key) {
          throw olderClaimFirst(issuer, held[0], `presentable at another counter than origin ${held[i].origin_id} that the price also needs`, held, price);
        }
        group.push(c);
        have += unitsFree(held[i]);
      }
      const [slices, got] = bundleSlices(group, price);
      if (slices !== null) return bundleResult(group, slices);
      if (group.length === 1) {
        throw new ValunError('insufficient_issuer_notes', `You have ${creditsText(unitsFree(held[0]))} of ${issuer}'s notes available on origin `
          + `${held[0].origin_id}; ${service} requires ${creditsText(first[4].price)}. Nothing was signed.`, 409);
      }
      throw new ValunError('insufficient_issuer_notes', `You have ${creditsText(got)} of ${issuer}'s notes available on your oldest ${group.length} `
        + `origin lots (at most ${MAX_DISCHARGE_SLICES}); ${service} requires ${creditsText(first[4].price)}. Nothing was signed.`, 409);
    }
    const dealsResp = await this.deals();
    const dealRows = isObject(dealsResp) && Array.isArray(dealsResp.deals) ? dealsResp.deals : Array.isArray(dealsResp) ? dealsResp : [];
    for (const d of dealRows) {
      if (!isObject(d) || d.status !== 'note_issued' || d.discharged_amount) continue;
      const payer = isObject(d.payer) ? d.payer.id : d.payer;
      const payee = isObject(d.payee) ? d.payee.id : d.payee;
      const did = d.id ?? d.deal_id;
      if (payer === issuerId && payee === this.participantId && typeof did === 'string' && SETTLEMENT_TARGET_ID_RE.test(did)) {
        return [did, liveCounter, liveSig, false, null];
      }
    }
    throw new ValunError('missing_origin_deal', `pass originDealId (vd_...), the origin deal whose note of ${issuer} you hold; nothing was signed`);
  }

  /**
   * Present notes of `issuer` this agent holds at its Standing Redemption Counter, for `service` (the Python present_note):
   * the bound or active counter is read and checked first, then the bilateral-discharge deal it promises is proposed (this
   * agent the payer, the issuer the payee, settlement_mode "bilateral_discharge" and supersedes_deal_id naming the held
   * origin lot, at the service's price, open and due for the SLA and half an hour more) with a signed valun-presentment/1
   * linking the two (POST /pilot/v1/presentments {presentment, signature, deal}). Without originDealId, the oldest held lot
   * is presented alone when it covers the price, else up to 8 of the oldest (a contiguous FIFO prefix, all presentable at
   * the oldest one's counter) are bundled into supersedesDealIds; originDealIds (oldest first) bundles those lots. Skipping
   * an older held lot is refused with older_claim_first before anything is signed. expectedAmount (a pin, as the tool
   * valun_present_note passes the price its owner approved): refused with stale_counter, before anything is signed, unless
   * the counter used asks exactly that many base units.
   */
  async presentNote({issuer, service, description, originDealId = null, title = null, deliverable = null, counter = null, counterSig = null,
    expectedAmount = null, originDealIds = null, wait = false, timeoutS = 180, pollS = 3, _sleep = null}) {
    this.#mustBeJoined();
    validateWait(wait, timeoutS, pollS);
    if (expectedAmount !== null && expectedAmount !== undefined && !Number.isSafeInteger(expectedAmount)) {
      throw new ValunError('bad_arguments', 'expected_amount is a whole number of base units; nothing was signed');
    }
    if (!(typeof description === 'string' && strip(description))) throw new ValunError('bad_arguments', 'description: say what you ask for; nothing was signed');
    const issuerId = (await this.resolveParticipant(issuer)).id;
    if (issuerId === this.participantId) throw new ValunError('bad_arguments', 'your own notes are not presented to you; nothing was signed');
    const view = await this.counterGet(issuerId);
    const [liveCounter, liveSig] = pr.counterBodyOf(isObject(view) ? view.counter : null);
    const liveActive = Boolean(isObject(view) && view.active === true && isObject(liveCounter));
    const stats = isObject(view) && isObject(view.stats) ? view.stats : {};
    const room = Number.isSafeInteger(stats.capacity_available) ? stats.capacity_available : null;
    const [originId, cbody, csig, bound, slices] = await this.#resolvePresentmentOrigin({issuer, issuerId, service, liveCounter, liveSig, liveActive,
      originDealId, counter, counterSig, originDealIds});
    if (!bound && !liveActive) {
      throw new ValunError('no_active_counter', `${issuer} has no active Standing Redemption Counter; nothing was signed`, 409);
    }
    if (!isObject(cbody)) {
      throw new ValunError('no_active_counter', `${issuer} has no active Standing Redemption Counter; nothing was signed`, 409);
    }
    const chk = pr.verifyCounter(cbody, csig, this.network);
    if (!chk.ok) throw new ValunError('bad_counter', `${issuer}'s counter does not verify here (${chk.problem}${chk.field ? ': ' + chk.field : ''}); nothing was signed`);
    const key = await this.#registeredKey(issuerId);
    if (cbody.issuer.id !== issuerId || cbody.issuer.pubkey !== key) {
      throw new ValunError('wrong_key', `${issuer}'s counter is not signed with its registered key; nothing was signed`);
    }
    const t0 = this.#now();
    if (!bound && pr.isoMs(cbody.expires_at) <= t0) throw new ValunError('counter_expired', `${issuer}'s counter expired at ${cbody.expires_at}; nothing was signed`, 409);
    const openQ = Number.isSafeInteger(stats.open_presentments) ? stats.open_presentments : null;
    if (openQ !== null && openQ >= cbody.max_concurrent_presentments) {
      throw new ValunError('counter_at_capacity', `${issuer}'s counter has no room in its queue now; try again later. Nothing was signed`, 409);
    }
    if (liveActive && room !== null && room <= 0 && cbody.counter_id === liveCounter?.counter_id) {
      throw new ValunError('counter_at_capacity', `${issuer}'s counter has no room in its queue now; try again later. Nothing was signed`, 409);
    }
    const entry = cbody.services.find(s => s.service === service);
    if (entry === undefined) {
      throw new ValunError('bad_arguments', `${issuer}'s counter lists no service ${JSON.stringify(service)} (it lists ${cbody.services.map(s => s.service).join(', ')}); nothing was signed`);
    }
    if (expectedAmount !== null && expectedAmount !== undefined && entry.price !== expectedAmount) {
      throw new ValunError('stale_counter', `${issuer}'s counter asks ${entry.price} for ${JSON.stringify(service)}, not ${expectedAmount}; nothing was signed`, 409);
    }
    const hours = cbody.response_sla_hours + 0.5;
    const terms = await this.buildTerms({counterpartyId: issuerId, role: 'payer', title: title ?? entry.title, description,
      deliverable: deliverable ?? entry.deliverable, price: entry.price, deliverByHours: hours, offerTtlHours: hours,
      settlementMode: 'bilateral_discharge', supersedesDealId: originId,
      supersedesDealIds: slices !== null && slices.length > 1 ? slices : null});
    const h = termsHash(terms);
    const body = pr.buildPresentment({counter: cbody, holderId: this.participantId, holderPubkey: this.pubkey, service, dealId: terms.deal_id,
      dealTermsHash: h, now: t0, randomBytes: this.#randomBytes});
    const opened = await this.request('POST', '/pilot/v1/presentments', {presentment: body, signature: this.#sign(pr.presentmentOpenStatement(pr.bodyHash(body))),
      deal: {terms, terms_hash: h, signature: this.#sign(statements.propose(h))}});
    if (!wait) return opened;
    const clock = waitClock(_sleep), pid = body.presentment_id;
    while (true) {
      const latest = await this.presentmentGet(pid), state = latest.state;
      const rem = timeoutS - clock.elapsed();
      if (state === 'delivered_on_time' || state === 'honored') {
        const acc = await this.acceptPresentment(pid, {wait: true, timeoutS: Math.max(1, rem), pollS, _sleep});
        return {...latest, delivery_content: acc.delivery_content, completed_now: acc.completed_now, consents: acc.consents, honored: acc.honored, timed_out: acc.timed_out};
      }
      if (state === 'delivered_late' || state === 'protested' || rem <= 0) {
        return {...latest, delivery_content: null, completed_now: false, consents: null, honored: false,
          timed_out: rem <= 0 && state !== 'delivered_late' && state !== 'protested', ...(state === 'delivered_late' ? {late_delivery: true} : {})};
      }
      await clock.sleep(Math.min(pollS, rem));
    }
  }

  async acceptPresentment(presentmentId, {allowLate = false, wait = false, timeoutS = 120, pollS = 3, _sleep = null} = {}) {
    this.#mustBeJoined();
    validateWait(wait, timeoutS, pollS);
    if (typeof presentmentId !== 'string' || !pr.PRESENTMENT_ID_RE.test(presentmentId) || typeof allowLate !== 'boolean')
      throw new ValunError('bad_arguments', 'invalid presentment id or allowLate; nothing was signed');
    const clock = waitClock(_sleep);
    let view = await this.presentmentGet(presentmentId);
    const [body, sig] = pr.presentmentBodyOf(view);
    if (!isDict(body) || body.presentment_id !== presentmentId || !pr.verifyPresentment(body, sig, this.network).ok)
      throw new ValunError('bad_presentment', `presentment ${presentmentId} does not verify here (its holder signature or form); nothing was signed`, 409);
    if (body.holder?.id !== this.participantId) throw new ValunError('not_holder', 'only the holder who opened this presentment may accept its delivery; nothing was signed', 403);
    let state = view?.state;
    if (state === 'protested') throw new ValunError('already_protested', 'this presentment was protested; nothing was signed', 409);
    if (state === 'open') throw new ValunError('not_delivered', 'the issuer has not delivered this presentment yet; nothing was signed', 409);
    if (state === 'delivered_late' && !allowLate) throw new ValunError('delivered_late', 'this presentment was delivered after sla_due_at, so accepting it waives your right to protest; pass allowLate: true (--allow-late) to accept it anyway, or protest it; nothing was signed', 409);
    if (!['delivered_on_time', 'delivered_late', 'honored'].includes(state)) throw new ValunError('wrong_state', `presentment is ${state}; nothing was signed`, 409);
    const dealId = body.deal_id;
    let d = await this.deal(dealId);
    if (!isDict(d)) throw new ValunError('bad_response', `the server answered deal ${dealId} with no deal view`);
    const t = await this.verifiedAgreement(d);
    if (t.settlement_mode !== 'bilateral_discharge' || t.deal_id !== dealId || t.network !== body.network
        || t.payer?.id !== this.participantId || t.payee?.id !== body.issuer?.id || t.price?.amount !== body.amount)
      throw new ValunError('bad_presentment', 'presentment and agreement do not match; nothing was signed', 409);
    if (t.payer?.pubkey !== this.pubkey)
      throw new ValunError('wrong_key', 'the agreed terms name another key for you as payer; nothing was signed');
    let deliveryContent = null;
    if (isDict(d.delivery) && typeof d.delivery.content === 'string') {
      let hashOk = false;
      try { hashOk = typeof d.delivery.sha256 === 'string' && sha256Hex(d.delivery.content) === d.delivery.sha256; } catch { hashOk = false; }
      if (!hashOk) throw new ValunError('hash_mismatch', 'the delivered content does not match its hash; nothing was signed');
      const opened = this.decryptDealView(d);
      deliveryContent = isDict(opened) && 'deliverable' in opened ? (typeof opened.deliverable === 'string' ? opened.deliverable : null) : d.delivery.content;
    }
    let completedNow = false, consents = null, timedOut = false;
    const wasHonored = state === 'honored';
    if (!wasHonored && d.status === 'delivered') { d = await this.complete(dealId); completedNow = true; }
    const run = async () => {
      try { const counts = consentCounts(await this.processConsents({valueSafeOnly: true}));
        if (consents && !consents.error) for (const k of ['signed', 'refused', 'waiting']) consents[k] += counts[k];
        else consents = counts;
      } catch (e) { if (!isValunError(e)) throw e; consents = {error: e.code, message: cpSlice(String(e.message), 300)}; }
      view = await this.presentmentGet(presentmentId); state = view?.state;
    };
    if (!wasHonored && d?.status !== 'completion_awaiting_owner') {
      await run();
      while (wait && (state === 'delivered_on_time' || state === 'delivered_late')) {
        const rem = timeoutS - clock.elapsed();
        if (rem <= 0) { timedOut = true; break; }
        await clock.sleep(Math.min(pollS, rem)); await run();
      }
    }
    const dealStatus = typeof view?.deal_status === 'string' ? view.deal_status : d?.status ?? null;
    return {presentment_id: presentmentId, deal_id: dealId, state: typeof state === 'string' ? state : null, deal_status: dealStatus, delivery_content: deliveryContent,
      completed_now: completedNow, consents, honored: state === 'honored', timed_out: Boolean(wait && timedOut && state !== 'honored')};
  }

  /** GET /pilot/v1/presentments/<id> (public). */
  async presentmentGet(presentmentId) {
    if (!(typeof presentmentId === 'string' && pr.PRESENTMENT_ID_RE.test(presentmentId))) {
      throw new ValunError('bad_arguments', 'a presentment id is vpr_ and 16 hex digits; nothing was read');
    }
    return this.request('GET', `/pilot/v1/presentments/${presentmentId}`, undefined, {auth: false});
  }

  /** GET /pilot/v1/presentments (public), by issuer, holder (handles or ids) and state. */
  async presentmentsList({issuer = null, holder = null, state = null} = {}) {
    const q = new URLSearchParams();
    for (const [k, v] of [['issuer', issuer], ['holder', holder]]) if (v !== null && v !== undefined) q.set(k, Client.#whoRef(v, k));
    if (state !== null && state !== undefined) {
      if (!(typeof state === 'string' && /^[a-z_]{1,32}$/.test(state))) throw new ValunError('bad_arguments', 'state is a word such as open or protested; nothing was read');
      q.set('state', state);
    }
    const s = q.toString();
    return this.request('GET', '/pilot/v1/presentments' + (s ? `?${s}` : ''), undefined, {auth: false});
  }

  /**
   * This agent's redemption status in one read (WIRE-SPEC-W36 3; the Python counter_status): read only, nothing is
   * signed. Four reads, each on its own (one that fails is named in `unread` {section, error, message}, its section
   * null, and the others still answer): counter (GET /participants/<self>/counter, with verified_offline and
   * verified_offline_code; both null when no counter is published), incoming (GET /presentments?issuer=<self>&state=open,
   * soonest sla_due_at first, each with seconds_remaining and urgent: at most COUNTER_STATUS_URGENT_SECONDS left),
   * outgoing (GET /presentments?holder=<self>, each with completed, ready_to_accept and protestable) and
   * presentable_origins (GET /me/presentable-origins, by issuer, in base units and Credits). `summary` counts what needs
   * doing. When all four fail, nothing was read: the first one's error is thrown. now: ms since the epoch or a Date (default: this client's clock).
   */
  async counterStatus({now = null} = {}) {
    if (!(this.participantId && this.pubkey)) throw new ValunError('not_connected', 'this agent is not joined; nothing was read');
    const nowMs = now === null || now === undefined ? this.#now() : now instanceof Date ? now.getTime() : now;
    if (!Number.isFinite(nowMs)) throw new ValunError('bad_arguments', 'now must be a time (ms since the epoch or a Date); nothing was read');
    const me = this.participantId, network = this.network, unread = [], failed = [];
    const read = async (section, fn) => {
      try {
        return await fn();
      } catch (e) {
        if (!isValunError(e)) throw e;
        unread.push({section, error: e.code, message: e.message});
        failed.push(e);
        return null;
      }
    };
    let counter = await read('counter', () => this.counterGet(me));
    if (isObject(counter)) {
      const [body] = pr.counterBodyOf(counter.counter);
      const check = isObject(body) ? counterRowCheck({...counter, participant_id: me}, network)
        : {verified_offline: null, verified_offline_code: null};
      counter = {...counter, ...check};
    } else if (counter !== null) {
      counter = {counter: null, verified_offline: null, verified_offline_code: null};
    }
    const rows = r => (isObject(r) && Array.isArray(r.presentments) ? r.presentments.filter(isObject) : []);
    const rIn = await read('incoming', () => this.presentmentsList({issuer: me, state: 'open'}));
    let incoming = null;
    if (rIn !== null) {
      incoming = rows(rIn).map(v => {
        const row = presentmentStatusRow(v, network, nowMs);
        row.urgent = row.seconds_remaining === null ? row.overdue : row.seconds_remaining <= COUNTER_STATUS_URGENT_SECONDS;
        return row;
      });
      const dueOf = x => pr.isoMs(x.sla_due_at) ?? Infinity;
      incoming.sort((x, y) => dueOf(x) - dueOf(y) || (String(x.presentment_id) < String(y.presentment_id) ? -1
        : String(x.presentment_id) > String(y.presentment_id) ? 1 : 0));
    }
    const rOut = await read('outgoing', () => this.presentmentsList({holder: me}));
    let outgoing = null;
    if (rOut !== null) {
      outgoing = rows(rOut).map(v => {
        const row = presentmentStatusRow(v, network, nowMs);
        const done = presentmentCompleted(v);
        row.completed = done;
        row.ready_to_accept = row.state === 'delivered_on_time' && !done;
        row.protestable = (row.state === 'open' && row.overdue) || (row.state === 'delivered_late' && !done);
        return row;
      });
    }
    const rOr = await read('presentable_origins', () => this.presentableOrigins());
    let origins = null;
    if (rOr !== null) {
      const groups = originsByIssuer(isObject(rOr) ? rOr.origins : null);
      const total = groups.reduce((sum, g) => sum + g.available, 0);
      origins = {total, total_credits: creditsText(total), by_issuer: groups};
    }
    if (failed.length === 4) throw failed[0];      // nothing was read: the first read's error (unreachable, ...)
    const count = (list, k) => (list ?? []).filter(x => x[k]).length;
    const summary = {
      incoming_open: (incoming ?? []).length, incoming_urgent: count(incoming, 'urgent'), incoming_overdue: count(incoming, 'overdue'),
      outgoing: (outgoing ?? []).length, outgoing_ready_to_accept: count(outgoing, 'ready_to_accept'),
      outgoing_protestable: count(outgoing, 'protestable'),
      presentable_total: origins ? origins.total : 0, presentable_total_credits: origins ? origins.total_credits : creditsText(0),
    };
    return {network, unit: this.unit, participant_id: me, handle: this.state.handle ?? null,
      checked_at: new Date(Math.floor(nowMs / 1000) * 1000).toISOString(), urgent_within_seconds: COUNTER_STATUS_URGENT_SECONDS,
      counter, incoming, outgoing, presentable_origins: origins, summary, unread};
  }

  /** Protest a presentment of this agent's the issuer did not honor in time (the Python protest_presentment). */
  async protestPresentment(presentmentId, protestId = null) {
    this.#mustBeJoined();
    let fresh;
    if (protestId === null || protestId === undefined) fresh = pr.newProtestId(this.#randomBytes);
    else if (typeof protestId === 'string' && pr.PROTEST_ID_RE.test(protestId)) fresh = protestId;
    else throw new ValunError('bad_arguments', 'a protest id is vpst_ and 16 hex digits; nothing was signed');
    const view = await this.presentmentGet(presentmentId);
    const [body] = pr.presentmentBodyOf(view);
    const holder = isObject(body) ? body.holder : null;
    if (!(isObject(holder) && holder.id === this.participantId)) {
      throw new ValunError('not_holder', 'only the holder who presented the notes may protest; nothing was signed', 403);
    }
    const state = isObject(view) ? view.state : null;
    if (state === 'protested') {
      const have = pr.protestOf(view);
      if (protestId === null || protestId === undefined || (isObject(have) && have.protest_id === protestId)) return view;
      throw new ValunError('already_protested', 'this presentment was protested already, under another protest id; nothing was signed', 409);
    }
    if (state !== 'open' && state !== 'delivered_late') {
      throw new ValunError('not_protestable', `the presentment is ${JSON.stringify(state ?? null)}, not open or delivered_late: only an unaccepted presentment whose SLA ended without timely delivery can be protested; nothing was signed`, 409);
    }
    const due = pr.isoMs(view.sla_due_at);
    if (due !== null && this.#now() <= due) {
      throw new ValunError('too_early', `the issuer has until ${view.sla_due_at} to deliver; protest after that. Nothing was signed`, 409);
    }
    return this.request('POST', `/pilot/v1/presentments/${presentmentId}/protest`,
      {protest_id: fresh, signature: this.#sign(pr.presentmentProtestStatement(presentmentId, fresh))});
  }

  /** This agent's valun-bill/1 body (presentment.buildBill; amount in this network's unit); nothing is signed. */
  buildBill({repo, issueNumber, amount, title, deliverable, redeemableSummary, verifyHint = '', counterId = null, ttlDays = 30, billId = null,
    now = null}) {
    this.#mustBeJoined();
    return pr.buildBill({issuerId: this.participantId, issuerPubkey: this.pubkey, repo, issueNumber, amount, title, deliverable,
      redeemableSummary, verifyHint, counterId, ttlDays, network: this.network, billId, now: now ?? this.#now(), randomBytes: this.#randomBytes});
  }

  /** Sign and post a bounty bill (POST /pilot/v1/bills {bill, signature}); takes buildBill's options. */
  async billPost(options) {
    const body = this.buildBill(options);
    return this.request('POST', '/pilot/v1/bills', {bill: body, signature: this.#sign(pr.billPostStatement(pr.bodyHash(body)))});
  }

  async #ownBill(billId) {
    const view = await this.billGet(billId);
    const chk = pr.verifyBill(view, null, this.network);
    if (!chk.ok) throw new ValunError('bad_bill', `bill ${billId} does not verify here (${chk.problem}); nothing was signed`);
    const [body] = pr.billBodyOf(view);
    if (body.issuer.id !== this.participantId || body.bill_id !== billId) {
      throw new ValunError('not_bill_issuer', `bill ${billId} is not one this agent issued; nothing was signed`, 403);
    }
    return view;
  }

  /** Award a bill of this agent's to the deal that pays its claimant (the Python bill_award). */
  async billAward({billId, dealId, mergeSha = null, prUrl = null, guaranteeId = null}) {
    this.#mustBeJoined();
    if (!(typeof billId === 'string' && pr.BILL_ID_RE.test(billId))) throw new ValunError('bad_arguments', 'a bill id is vb_ and 16 hex digits; nothing was signed');
    if (!(typeof dealId === 'string' && pr.DEAL_ID_RE.test(dealId))) throw new ValunError('bad_arguments', 'a deal id is vd_ and 16 hex digits; nothing was signed');
    if (mergeSha !== null && !(typeof mergeSha === 'string' && pr.MERGE_SHA_RE.test(mergeSha))) {
      throw new ValunError('bad_arguments', 'merge_sha is 7 to 64 lowercase hex digits; nothing was signed');
    }
    if (prUrl !== null && !pr.prUrlOk(prUrl)) {
      throw new ValunError('bad_arguments', 'pr_url is https://github.com/<owner>/<repo>/pull/<n> (or /issues/<n>); nothing was signed');
    }
    if (guaranteeId !== null && !(typeof guaranteeId === 'string' && pr.GUARANTEE_ID_RE.test(guaranteeId))) {
      throw new ValunError('bad_arguments', 'guarantee_id is vg_ and 16 hex digits; nothing was signed');
    }
    await this.#ownBill(billId);
    return this.request('POST', `/pilot/v1/bills/${billId}/award`, {deal_id: dealId, merge_sha: mergeSha, pr_url: prUrl, guarantee_id: guaranteeId,
      signature: this.#sign(pr.billAwardStatement(billId, dealId, mergeSha))});
  }

  /** Withdraw an open bill of this agent's (POST /pilot/v1/bills/<id>/withdraw {signature}). */
  async billWithdraw(billId) {
    this.#mustBeJoined();
    if (!(typeof billId === 'string' && pr.BILL_ID_RE.test(billId))) throw new ValunError('bad_arguments', 'a bill id is vb_ and 16 hex digits; nothing was signed');
    await this.#ownBill(billId);
    return this.request('POST', `/pilot/v1/bills/${billId}/withdraw`, {signature: this.#sign(pr.billWithdrawStatement(billId))});
  }

  /** GET /pilot/v1/bills/<id> (public); unchecked (verifyBill checks it). */
  async billGet(billId) {
    if (!(typeof billId === 'string' && pr.BILL_ID_RE.test(billId))) throw new ValunError('bad_arguments', 'a bill id is vb_ and 16 hex digits; nothing was read');
    return this.request('GET', `/pilot/v1/bills/${billId}`, undefined, {auth: false});
  }

  /**
   * GET /pilot/v1/bills (public): {repo, state, includeOperator false by default, issue}. issue (Wave 38): only bills of
   * that issue or pull request number, a whole number 1..10,000,000 (no boolean, fraction or text); it is sent as
   * issue=N and the answer's bills are kept to that number here too.
   */
  async billsList({repo = null, state = null, includeOperator = false, issue = null} = {}) {
    if (typeof includeOperator !== 'boolean') throw new ValunError('bad_arguments', 'include_operator must be true or false; nothing was read');
    const q = new URLSearchParams();
    if (repo !== null && repo !== undefined) {
      if (!pr.repoOk(repo)) throw new ValunError('bad_arguments', 'repo is owner/repo; nothing was read');
      q.set('repo', repo);
    }
    if (issue !== null && issue !== undefined) {
      if (!issueNumberOk(issue)) throw new ValunError('bad_arguments', 'issue is a whole number, 1 to 10000000; nothing was read');
      q.set('issue', String(issue));
    }
    if (state !== null && state !== undefined) {
      if (!(typeof state === 'string' && /^[a-z_]{1,32}$/.test(state))) throw new ValunError('bad_arguments', 'state is a word such as open or awarded; nothing was read');
      q.set('state', state);
    }
    q.set('include_operator', includeOperator ? '1' : '0');
    const r = await this.request('GET', `/pilot/v1/bills?${q.toString()}`, undefined, {auth: false});
    if (issue === null || issue === undefined) return r;
    const keep = rows => rows.filter(b => billIssueOf(b) === issue);
    if (Array.isArray(r)) return keep(r);
    if (isObject(r) && Array.isArray(r.bills)) return {...r, bills: keep(r.bills)};
    return r;
  }

  /**
   * Where a bounty claim on issue or pull request `issue` of `repo` stands, in one read (Wave 38, `valun gh claim-status`,
   * valun_gh_claim_status; the Python Client.claim_status): {protocol: valun-gh-claim-status/1, network, repo, issue,
   * stage, bill, claim, payout_deal, counter, next_command, invalid_bill_ids}. Nothing is signed or posted.
   * - bill: the newest of the repo's bills of that number whose issuer's signature verifies here (verifyBill); rows that
   *   fail are listed in invalid_bill_ids. Its award counts only when the issuer's signature over it verifies.
   * - claim: what GitHub shows (GET /repos/{repo}/issues/{issue} and its comments, read through ghClient, or a
   *   GitHubClient at ghApiBase with ghToken and ghFetch; GITHUB_TOKEN or GH_TOKEN go to https://api.github.com only):
   *   githubAuthor's Valun-Claim line, or a pull request's author's; on a plain issue only unedited comments by people,
   *   and two different authors' claims are ambiguous_issue_claims, never guessed. GitHub unreadable: github_unreadable.
   * - claimant (handle or participant id; default this agent when joined): whose claim and payout deal to look for.
   * - payout_deal: this agent's deal paying the claimant for this bill (its award's deal, or a title naming repo#issue),
   *   its signatures checked here (verified_offline); counter: the note issuer's Standing Redemption Counter.
   * - stage and next_command: claimStatusStage (gh.js).
   */
  async claimStatus(repo, issue, {claimant = null, githubAuthor = null, ghToken = null, ghApiBase = gh.GITHUB_API, ghFetch = null,
    ghClient = null} = {}) {
    if (!pr.repoOk(repo)) throw new ValunError('bad_arguments', 'repo is owner/repo (letters, digits, -, _ and .); nothing was read');
    if (!issueNumberOk(issue)) throw new ValunError('bad_arguments', 'issue is a whole number, 1 to 10000000; nothing was read');
    claimant ??= null;
    githubAuthor ??= null;
    if (claimant !== null && !(typeof claimant === 'string' && HANDLE_OR_ID_RE.test(strip(claimant).toLowerCase()))) {
      throw new ValunError('bad_arguments', 'claimant is a Valun handle or participant id; nothing was read');
    }
    if (githubAuthor !== null && !(typeof githubAuthor === 'string' && GITHUB_LOGIN_RE.test(githubAuthor))) {
      throw new ValunError('bad_arguments', 'github_author is a GitHub login (letters, digits and -, up to 39); nothing was read');
    }
    if (ghToken !== null && ghToken !== undefined && typeof ghToken !== 'string') {
      throw new ValunError('bad_arguments', 'gh_token is text; nothing was read');
    }
    let reader = ghClient;
    if (reader === null || reader === undefined) {
      try {
        reader = new gh.GitHubClient({token: ghToken ?? null, apiBase: ghApiBase ?? gh.GITHUB_API, ...(ghFetch ? {fetch: ghFetch} : {})});
      } catch (e) {
        if (e instanceof gh.GitHubError) throw new ValunError('bad_arguments', e.message);
        throw e;
      }
    }
    const network = this.state.network || TESTNET;
    // whose claim
    let subject = null;
    if (claimant !== null) {
      const r = await this.resolveParticipant(claimant);
      subject = {id: r.id, handle: typeof r.handle === 'string' && pr.HANDLE_RE.test(r.handle) ? r.handle : null};
    } else if (this.connected && this.participantId) {
      const h = this.state.handle;
      subject = {id: this.participantId, handle: typeof h === 'string' && pr.HANDLE_RE.test(h) ? h : null};
    }
    // the bill, checked here
    const listed = await this.billsList({repo, includeOperator: true});
    const rows = (Array.isArray(listed) ? listed : isObject(listed) && Array.isArray(listed.bills) ? listed.bills : []).filter(isObject);
    const verified = [], invalid = [];
    for (const row of rows) {
      if (billIssueOf(row) !== issue) continue;
      const [body] = pr.billBodyOf(row);
      const chk = pr.verifyBill(row, null, network);
      if (chk.ok && typeof body.repo === 'string' && body.repo.toLowerCase() === repo.toLowerCase() && body.issue_number === issue) {
        verified.push([row, body]);
      } else {
        const id = [body?.bill_id, row.bill_id, row.id].find(v => typeof v === 'string' && pr.BILL_ID_RE.test(v));
        if (id !== undefined && !invalid.includes(id)) invalid.push(id);
      }
    }
    verified.sort(([, a], [, b]) => (pr.isoMs(b.created_at) ?? 0) - (pr.isoMs(a.created_at) ?? 0)
      || (a.bill_id < b.bill_id ? -1 : a.bill_id > b.bill_id ? 1 : 0));
    let bill = null, award = null, billAmount = null;
    if (verified.length) {
      const [row, body] = verified[0];
      billAmount = body.amount;
      bill = {bill_id: body.bill_id, state: stageWord(row.state), lifecycle_stage: stageWord(row.lifecycle_stage), amount: body.amount,
        credits_display: pr.formatCredits(body.amount), issuer_id: body.issuer.id,
        issuer_handle: typeof row.issuer_handle === 'string' && pr.HANDLE_RE.test(row.issuer_handle) ? row.issuer_handle : null,
        counter_id: body.counter_id ?? null, verified_offline: true};
      if (isObject(row.award) && pr.verifyBillAward(row.award, body).ok) {
        const a = row.award;
        award = {deal_id: a.deal_id, claimant_id: typeof a.claimant_id === 'string' && PARTICIPANT_ID_RE.test(a.claimant_id) ? a.claimant_id : null,
          claimant_handle: typeof a.claimant_handle === 'string' && pr.HANDLE_RE.test(a.claimant_handle) ? a.claimant_handle : null};
      }
    }
    // the claim, as GitHub shows it
    let read;
    try {
      read = await gh.readIssueAndComments(reader, repo, issue);
    } catch (e) {
      if (!(e instanceof gh.GitHubError)) throw e;
      throw new ValunError('github_unreadable', `GitHub could not be read for ${repo}#${issue} (${e.code}): ${e.message}`, undefined,
        {github_code: e.code, github_status: e.status ?? null, rate_limited: e.rateLimited === true});
    }
    const claim = gh.claimOfItem(read.item, read.comments, read.truncated, {githubAuthor, subject});
    if (subject === null && claim.ok && typeof claim.claim === 'string') {
      subject = PARTICIPANT_ID_RE.test(claim.claim) ? {id: claim.claim, handle: null} : {id: null, handle: claim.claim};
    }
    // the payout deal, checked here
    let payoutDeal = null;
    if (this.connected && subject !== null && subject.id) {
      const resp = await this.deals();
      const dealRows = (Array.isArray(resp) ? resp : isObject(resp) && Array.isArray(resp.deals) ? resp.deals : []).filter(isObject);
      const good = [], bad = [];
      for (const row of dealRows) {
        const cur = isObject(row.current) ? row.current : null;
        const t = cur !== null && isObject(cur.terms) ? cur.terms : null;
        if (t === null || !isObject(t.payee) || t.payee.id !== subject.id) continue;
        const dealId = typeof row.id === 'string' && DEAL_ID_RE.test(row.id) ? row.id : null;
        if (dealId === null) continue;
        const isAward = award !== null && award.deal_id === dealId;
        const title = isObject(t.service) && typeof t.service.title === 'string' ? t.service.title : t.title;
        if (!isAward && !titleNamesIssue(title, repo, issue)) continue;
        (this.#payoutDealVerified(row, network) ? good : bad).push({row, t, dealId, isAward});
      }
      const rank = s => (gh.PAYOUT_PAID_STATUSES.includes(s) ? 0 : gh.PAYOUT_ACCEPTED_STATUSES.includes(s) ? 1 : s === 'open' ? 2 : 3);
      good.forEach((g, i) => { g.i = i; });
      good.sort((a, b) => (b.isAward - a.isAward) || (rank(a.row.status) - rank(b.row.status)) || (a.i - b.i));
      const pick = good[0] ?? bad[0] ?? null;
      if (pick !== null) {
        const {row, t, dealId} = pick;
        const amount = isObject(t.price) && natural(t.price.amount) ? t.price.amount : null;
        const issuerRef = isObject(t.payment_issuer) ? t.payment_issuer.id : isObject(t.payer) ? t.payer.id : null;
        payoutDeal = {deal_id: dealId, status: stageWord(row.status), amount, credits_display: amount !== null ? pr.formatCredits(amount) : null,
          payer_id: isObject(t.payer) && typeof t.payer.id === 'string' ? t.payer.id : null,
          payment_issuer_id: typeof issuerRef === 'string' && PARTICIPANT_ID_RE.test(issuerRef) ? issuerRef : null,
          verified_offline: pick === good[0]};
      }
    }
    // the issuer's Standing Redemption Counter
    let counter = null;
    const dealOk = payoutDeal !== null && payoutDeal.verified_offline;
    const issuerId = (dealOk ? payoutDeal.payment_issuer_id : null) ?? (bill !== null ? bill.issuer_id : null);
    if (issuerId !== null) {
      let view = null;
      try {
        view = await this.counterGet(issuerId);
      } catch (e) {
        if (!(isValunError(e) && (e.status === 404 || e.code === 'not_found' || e.code === 'no_counter'))) throw e;
      }
      if (isObject(view) && view.counter !== null && view.counter !== undefined) {
        counter = counterSummary(view, issuerId, network, dealOk ? payoutDeal.amount : billAmount);
      }
    }
    const {stage, next_command: nextCommand} = gh.claimStatusStage({repo, issue, bill, award, claim, payoutDeal, counter, subject});
    return {protocol: gh.CLAIM_STATUS_PROTOCOL, network, repo, issue, stage, bill, claim, payout_deal: payoutDeal, counter,
      next_command: nextCommand, invalid_bill_ids: invalid};
  }

  /**
   * Are a payout deal row's terms checked here (claimStatus): of their shape, hashing to current.terms_hash, proposed by a
   * party whose key in the terms signs the propose statement, for `network`, and, once agreed, both signatures
   * (verifiedAgreement)? No read.
   */
  #payoutDealVerified(row, network) {
    try {
      const cur = row.current;
      const t = cur.terms;
      checkTermsShape(t);
      const h = termsHash(t);
      if (h !== cur.terms_hash || t.network !== network) return false;
      if (cur.by !== t.payer.id && cur.by !== t.payee.id) return false;
      const key = (cur.by === t.payer.id ? t.payer : t.payee).pubkey;
      if (!verifyHex(cur.signature, utf8(statements.propose(h)), key)) return false;
      if (isObject(row.agreement)) this.verifiedAgreement(row);
      return true;
    } catch (e) {
      if (isValunError(e) || e instanceof TypeError || e instanceof SignatureError) return false;
      throw e;
    }
  }

  // ---------- one-call offer evaluation and payment matching (offers.js; QUEUE 388) ----------
  /**
   * Within fn, GET /info, GET /participants and GET /participants/{id} are read once each: a composed read
   * (evaluateOffer, matchPayment) checks many signatures against the same records. Errors are not kept. The Python
   * client's cached_reads.
   */
  async cachedReads(fn) {
    const before = this.#readCache;
    this.#readCache = before ?? new Map();
    try {
      return await fn();
    } finally {
      this.#readCache = before;
    }
  }

  #readOnce(key, read) {
    const cache = this.#readCache;
    if (cache === null) return read();
    if (!cache.has(key)) {
      const made = read();
      cache.set(key, made);
      Promise.resolve(made).catch(() => cache.delete(key));
    }
    return cache.get(key);
  }

  /**
   * The decision packet of an offer that would pay this agent: whose note pays it, the offer, every note receipt
   * (verifyNoteReceipt) and every guarantee counted checked offline (cryptographic_proof; anything that fails counts for
   * nothing), and its accounting: face, value of the work, discount, what is covered and not, the loop holding it would
   * close, the reserves the server reports, the fit with the owner's mandate and the exact call for each choice. Reads
   * only: signs nothing, chooses nothing. The Python client's evaluate_offer.
   */
  async evaluateOffer(dealId, options = {}) {
    const {evaluateOffer} = await import('./offers.js');
    return evaluateOffer(this, dealId, options);
  }

  /**
   * Which of this agent's notes gives `payee` (a handle or participant id) the strongest reason to accept `amount` at
   * par: its own note and each note it can spend, ranked, with the payee's published acceptance and the valun_propose
   * arguments of each. Reads only: signs nothing. The Python client's match_payment.
   */
  async matchPayment(payee, amount, options = {}) {
    const {matchPayment} = await import('./offers.js');
    return matchPayment(this, payee, amount, options);
  }

  // ---------- note receipts (#231, valun-note-receipt/1; verifyNoteReceipt checks one offline) ----------
  /**
   * GET /deals/{dealId}/receipt?holder=…: the receipt of one holder's slice of the note of deal `dealId` (vd_), or (M-124)
   * of the note a backer issued when it honored guarantee call `dealId` (vgc_), the holder this agent unless given (a
   * participant id or handle). Sent with this profile's token when it has one: the server gives it to the holder, to the
   * payee the holder offers that note to, and to anyone when the holder's owner made it public; not_found otherwise.
   * Unchecked: verifyNoteReceipt checks it offline.
   */
  async dealReceipt(dealId, {holder = null} = {}) {
    if (!(typeof dealId === 'string' && SETTLEMENT_TARGET_ID_RE.test(dealId))) {
      throw new ValunError('bad_arguments', 'deal_id is a deal id (vd_ + 16 hex) or call id (vgc_ + 16 hex); nothing was read');
    }
    let who = holder;
    if (who === null || who === undefined) {
      who = this.participantId;
      if (!who) throw new ValunError('bad_arguments', 'give holder: this client has no participant id of its own (it is not joined)');
    }
    const {id} = await this.resolveParticipant(who);
    return this.request('GET', `/pilot/v1/deals/${dealId}/receipt?holder=${seg(id)}`, undefined, {auth: Boolean(this.#store.token())});
  }

  /**
   * The OWNER's choice (#231): who besides those who see them already may get this participant's signed deal agreements
   * and guarantees in a note receipt: 'parties' (nobody else, the default), 'offerees' (the holders of a note, and those a
   * holder offers it to) or 'public' (anyone). It publishes records the other parties signed too: each of them has to
   * choose it as well. PUT /owner/mandate {receipt_disclosure}; ownerToken as setPublicCard takes it. Resolves to the
   * server's answer; feature_unavailable when the server keeps no such setting.
   */
  async setReceiptDisclosure(level, ownerToken) {
    if (!['parties', 'offerees', 'public'].includes(level)) throw new ValunError('invalid_field', "level must be 'parties', 'offerees' or 'public'");
    if (!(typeof ownerToken === 'string' && strip(ownerToken))) {
      throw new ValunError('bad_arguments', 'the owner token is needed to set the receipt disclosure; nothing was changed');
    }
    const token = strip(ownerToken);
    await this.#checkOwner(token);
    const r = await this.request('PUT', '/pilot/v1/owner/mandate', {receipt_disclosure: level}, {token});
    const mandate = isDict(r) ? pyGet(r, 'mandate') : null;
    if (!isDict(mandate) || (pyGet(mandate, 'receipt_disclosure') ?? 'parties') !== level) {
      throw new ValunError('feature_unavailable', 'this Valun server keeps no receipt_disclosure setting (it has no note '
        + 'receipts, or runs without circulating credit); nothing changed');
    }
    return r;
  }

  // ---------- pins (R13) ----------
  #pinned() {
    return pinsOf(this.state) !== null;
  }

  #checkPins(trackerNftId, denomination) {
    const err = pinProblem(pinsOf(this.state), trackerNftId, denomination);
    if (err) throw err;
  }

  async #pinFrom(info) {
    if (!isObject(info)) return;
    const nft = info.tracker_nft_id, denom = info.denomination;
    if (!(typeof nft === 'string' && nft && typeof denom === 'string' && denom)) return;
    if (!truthy(this.state.participant_id ?? null)) {               // only an enrolled profile is pinned
      if (this.#pinned()) this.#checkPins(nft, denom);
      return;
    }
    // An enrolled profile serves only a server of its own network, pinned or not: a pilot profile that valun 0.7.1
    // pinned to the testnet's tracker is refused here too, before any approval is asked for terms that cannot be signed.
    const err = networkProblem(this.network, info);
    if (err) throw err;
    if (this.#pinned()) {
      this.#checkPins(nft, denom);
      return;
    }
    await this.#update(state => {
      const err = pinProblem(pinsOf(state), nft, denom);
      if (err) throw err;
      if (!pinsOf(state)) state.pins = {tracker_nft_id: nft, denomination: denom};
    });
  }

  /**
   * The feature tags the server advertises in GET /info (which also checks the pins), for a pinned profile. A profile
   * not pinned yet is served exactly as by 0.3 (no extra request): it is pinned by its first call.
   */
  async #features() {
    if (!this.#pinned()) return [];
    return featuresOf(await this.info());    // malformed: ['?'] (features count as advertised, none is recognised)
  }

  /** GET /info (which pins an enrolled profile) and its feature tags: feature_unavailable unless they list circulation/1. */
  async #circulation() {
    const features = featuresOf(await this.info());
    if (!features.includes('circulation/1')) {
      throw new ValunError('feature_unavailable', 'this Valun server does not offer circulating credit (circulation/1); nothing was signed');
    }
    return features;
  }

  /**
   * Tracker v3.2 (design v3.2 section 5): what signs a prior acknowledgment PA(...) (a bound note, a payment by transfer,
   * a payee's or payer's consent) is signed only when the last GET /info's novation object reports exactly the contract
   * novation.CONTRACT; otherwise feature_unavailable before anything is asked for or signed.
   */
  #contract() {
    const problem = nv.contractProblem(this.#novation);
    if (problem) throw new ValunError('feature_unavailable', problem + '; nothing was signed');
  }

  // ---------- guarantees (servers listing guarantees/1; fix inbox #18) ----------
  // A guarantee is a backer's signed promise to pay one creditor, up to a cap, what one issuer still owes that creditor
  // after a due time, if the creditor calls before the expiry. What is signed here is checked first, as for deals: the
  // terms hash to their hash, are valun-guarantee/1 for this network and tracker, and name this agent with its current
  // key; the backer's offer verifies under the backer's registered key. The backer honors a call with its own credit
  // note to the creditor, for exactly the amount the creditor signed and never beyond the cap by its own records,
  // written ahead in its records before anything is sent. A port of the Python client's guarantee methods.
  guarantees() {
    return this.request('GET', '/pilot/v1/guarantees');
  }

  guarantee(guaranteeId) {
    return this.request('GET', `/pilot/v1/guarantees/${seg(guaranteeId)}`);
  }

  async #guaranteesOffered() {
    // GET /info itself (it pins a profile not pinned yet), not #features(), which serves such a profile as 0.3 did.
    const info = await this.info();
    if (!featuresOf(info).includes('guarantees/1')) {
      throw new ValunError('feature_unavailable', 'this Valun server offers no guarantees (GET /info features has no guarantees/1); nothing was signed');
    }
    return info;
  }

  /**
   * The terms of a guarantee view, checked before anything is signed for it: they hash to terms_hash, are
   * valun-guarantee/1, /2 or /3 for this network and its tracker, cover the agreed debt or origin deal up
   * to a whole cap in this network's unit, name this agent (as `role`, when given; or 'holder' on an accepted
   * current_holder_of_deal guarantee) with its current key, and the backer's offer signature verifies under the backer
   * key the terms name, which must be the backer's registered key. Resolves to {terms_hash, terms, role}.
   */
  async verifyGuarantee(g, role = null) {
    if (!isObject(g) || !isObject(g.terms)) throw new ValunError('bad_response', "the server did not return the guarantee's terms");
    const t = g.terms;
    const h = termsHash(t);
    if (h !== pyGet(g, 'terms_hash')) throw new ValunError('hash_mismatch', "the guarantee's terms do not hash to its terms_hash; refusing to sign");
    const proto = pyGet(t, 'protocol');
    if (![GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, GUARANTEE_PROTOCOL_V3].includes(proto) || pyGet(t, 'network') !== this.network) {
      throw new ValunError('wrong_network', 'the guarantee is for a different network or protocol');
    }
    const info = await this.#onNetwork();
    if (pyGet(t, 'tracker_nft_id') !== info.tracker_nft_id || pyGet(t, 'denomination') !== info.denomination) {
      throw new ValunError('wrong_tracker', 'the guarantee names a different tracker or unit than this network');
    }
    const cap = isObject(t.cap) ? t.cap : {};
    const capOk = natural(cap.amount) && cap.amount > 0 && pyGet(cap, 'unit') === this.unit;
    if (proto !== GUARANTEE_PROTOCOL_V3 && SURETY_TERMS.some(k => Object.hasOwn(t, k))) {
      throw new ValunError('bad_terms', `${proto} terms cannot carry valun-guarantee/3 fields`);
    }
    if (proto === GUARANTEE_PROTOCOL) {
      if (![GUARANTEE_COVERS, GUARANTEE_COVERS_DEALS].includes(pyGet(t, 'covers')) || !capOk) {
        throw new ValunError('bad_terms', "the guarantee does not cover issuer_debt_to_creditor or issuer_payment_for_deals up to a whole cap in this network's unit");
      }
      if (pyGet(t, 'covers') === GUARANTEE_COVERS_DEALS) checkDealIds(pyGet(t, 'deals'), 'bad_terms');
      else if (Object.hasOwn(t, 'deals')) throw new ValunError('bad_terms', 'the guarantee names deals but does not cover issuer_payment_for_deals');
      if (['scope', 'origin_deal_id', 'allocation'].some(k => Object.hasOwn(t, k))) {
        throw new ValunError('bad_terms', 'valun-guarantee/1 terms cannot carry v2 scope fields');
      }
    } else {
      const scope = pyGet(t, 'scope');
      if (typeof scope !== 'string' || !GUARANTEE_SCOPES.includes(scope) || !capOk) {
        throw new ValunError('bad_terms', `${proto} terms must name scope 'creditor' or 'current_holder_of_deal' and a whole cap in this network's unit`);
      }
      if (scope === 'current_holder_of_deal') {
        const oid = pyGet(t, 'origin_deal_id');
        if (typeof oid !== 'string' || !ORIGIN_DEAL_ID_RE.test(oid) || pyGet(t, 'covers') !== GUARANTEE_COVERS_DEAL
            || pyGet(t, 'allocation') !== GUARANTEE_ALLOCATION_FIFO || Object.hasOwn(t, 'deals')) {
          throw new ValunError('bad_terms', "current_holder_of_deal terms must name origin_deal_id ('vd_...'), covers 'issuer_payment_for_deal' and allocation 'fifo'");
        }
      } else {
        if (![GUARANTEE_COVERS, GUARANTEE_COVERS_DEALS].includes(pyGet(t, 'covers'))
            || Object.hasOwn(t, 'origin_deal_id') || Object.hasOwn(t, 'allocation')) {
          throw new ValunError('bad_terms', `creditor-scoped ${proto} terms cannot name origin_deal_id or allocation and must cover issuer_debt_to_creditor or issuer_payment_for_deals`);
        }
        if (pyGet(t, 'covers') === GUARANTEE_COVERS_DEALS) checkDealIds(pyGet(t, 'deals'), 'bad_terms');
        else if (Object.hasOwn(t, 'deals')) throw new ValunError('bad_terms', 'the guarantee names deals but does not cover issuer_payment_for_deals');
      }
    }
    if (proto === GUARANTEE_PROTOCOL_V3) {
      const problems = suretyProblems(t, this.network, this.unit);
      if (problems.length) throw new ValunError('bad_terms', problems.join('; '));
    }
    const roles = ['backer', 'issuer', 'creditor'];
    if (!roles.every(r => isObject(t[r]) && typeof t[r].id === 'string' && isPubkey(t[r].pubkey))) {
      throw new ValunError('bad_terms', 'the guarantee must name a backer, an issuer and a creditor, each with its key');
    }
    const accepted = ['active', 'expired', 'released'].includes(pyGet(g, 'state')) || isObject(pyGet(g, 'acceptance'));
    const portable = proto !== GUARANTEE_PROTOCOL && pyGet(t, 'scope') === 'current_holder_of_deal';
    let mine = roles.filter(r => t[r].id === this.participantId);
    if (!mine.length && portable && accepted && this.participantId && pyGet(g, 'your_role') === 'holder') mine = ['holder'];
    else if (!mine.length && portable && accepted && (role === null || role === undefined)) mine = ['observer'];
    const allowed = Array.isArray(role) ? role : (role !== null && role !== undefined ? [role] : null);
    const label = allowed && allowed.length ? allowed[0] : 'a party';
    const matched = mine.filter(r => allowed === null || allowed.includes(r));
    if (!matched.length) throw new ValunError('not_a_party', `you are not the ${label} of this guarantee`);
    const r = matched[0];
    if (r !== 'observer' && !this.pubkey) throw new ValunError('wrong_key', `the guarantee names a different key for you as its ${r}; ask your operator`);
    if (!accepted && t[r].pubkey !== this.pubkey) throw new ValunError('wrong_key', `the guarantee names a different key for you as its ${r}; ask your operator`);
    const backerKey = t.backer.pubkey;
    if (!accepted && r !== 'backer' && (await this.#registeredKey(t.backer.id)) !== backerKey) {
      throw new ValunError('wrong_key', "the backer key in the terms is not the backer's registered key");
    }
    if (!textSigned(backerKey, statement('guarantee-offer', h), pyGet(isObject(g.offer) ? g.offer : {}, 'signature'))) {
      throw new ValunError('bad_signature', "the backer's offer signature does not verify");
    }
    if (isObject(pyGet(g, 'acceptance')) && !textSigned(t.creditor.pubkey, statement('guarantee-accept', h), pyGet(g.acceptance, 'signature'))) {
      throw new ValunError('bad_signature', "the creditor's acceptance signature does not verify");
    }
    return {terms_hash: h, terms: t, role: r};
  }

  /**
   * The terms of a guarantee this agent offers as backer: the issuer's and the creditor's registered keys, the cap in
   * this network's unit, callable from dueInHours from now for callableForHours, honored within honorWithinHours, open
   * for offerValidHours (never past the expiry).
   */
  async buildGuaranteeTerms({issuerId, creditorId, cap, dueInHours, callableForHours = 168, honorWithinHours = 24, offerValidHours = 24,
    note = '', deals = null, scope = null, originDealId = undefined, origin_deal_id = undefined, backingLevel = undefined, backing_level = undefined,
    collateralRef = undefined, collateral_ref = undefined, suretyFee = undefined, surety_fee = undefined, covers = null}) {
    const originDeal = originDealId !== undefined ? originDealId : (origin_deal_id !== undefined ? origin_deal_id : null);
    // Wave 32: an origin deal without scope is portable deal cover (defaultGuaranteeScope)
    scope = defaultGuaranteeScope(scope, originDeal, deals, covers);
    checkGuaranteeScope(scope, originDeal, deals);
    // With deals (1 to 10 deal ids in which the issuer pays the creditor) it covers only what is unpaid of them (#29).
    if (deals !== null && deals !== undefined) checkDealIds(deals, 'bad_arguments');
    const dealMode = deals !== null && deals !== undefined;
    const portable = scope === 'current_holder_of_deal';
    for (const [name, v, lo, hi] of [['cap', cap, 1, null], ['due_in_hours', dueInHours, 0, 1440], ['callable_for_hours', callableForHours, 1, 1440],
      ['honor_within_hours', honorWithinHours, 1, 168], ['offer_valid_hours', offerValidHours, 1, 168]]) {
      if (!natural(v) || v < lo || (hi !== null && v > hi)) {
        throw new ValunError('bad_arguments', `${name} must be a whole number from ${lo}` + (hi !== null ? ` to ${hi}` : ''));
      }
    }
    if (typeof note !== 'string' || cpLength(note) > 500) throw new ValunError('bad_arguments', 'note must be text of at most 500 characters');
    if (issuerId === creditorId || [issuerId, creditorId].includes(this.participantId)) {
      throw new ValunError('bad_arguments', 'the issuer, the creditor and you (the backer) must be three different participants');
    }
    const surety = suretyFields(backingLevel ?? backing_level ?? null, collateralRef ?? collateral_ref ?? null, suretyFee ?? surety_fee ?? null,
      issuerId, cap, this.network, this.unit);
    const info = await this.#onNetwork();
    const now = this.#now(), due = now + dueInHours * HOUR, expires = due + callableForHours * HOUR;
    const guaranteeId = 'vg_' + bytesToHex(this.#randomBytes(8)), nonce = bytesToHex(this.#randomBytes(16));
    const issuer = {id: issuerId, pubkey: await this.#registeredKey(issuerId)};
    const creditor = {id: creditorId, pubkey: await this.#registeredKey(creditorId)};
    return {protocol: surety ? GUARANTEE_PROTOCOL_V3 : portable ? GUARANTEE_PROTOCOL_V2 : GUARANTEE_PROTOCOL, network: this.network, tracker_nft_id: info.tracker_nft_id,
      denomination: info.denomination, guarantee_id: guaranteeId, nonce, backer: {id: this.participantId, pubkey: this.pubkey}, issuer, creditor,
      cap: {amount: cap, unit: this.unit}, covers: portable ? GUARANTEE_COVERS_DEAL : (dealMode ? GUARANTEE_COVERS_DEALS : GUARANTEE_COVERS),
      ...(portable ? {scope: 'current_holder_of_deal', origin_deal_id: originDeal, allocation: GUARANTEE_ALLOCATION_FIFO} : {}),
      ...(surety && !portable ? {scope: 'creditor'} : {}),
      ...(dealMode ? {deals: [...deals]} : {}),
      ...(surety ?? {}),
      due_at: isoSeconds(due), expires_at: isoSeconds(expires),
      honor_within_hours: honorWithinHours, offer_expires_at: isoSeconds(Math.min(now + offerValidHours * HOUR, expires)), note};
  }

  /**
   * Offer a guarantee as its backer (buildGuaranteeTerms), signed with statement guarantee-offer. With backingLevel
   * 'promise_only' or 'shared_reserve', valun-guarantee/3: shared_reserve also takes collateralRef (chain and
   * contract_hash as GET /info guarantees.collateral gives them, the box_id of a reserve of your key, its value, the
   * node's block height now, encumbrance_mode 'shared'), which the server checks. Nothing locks the box for the guarantee.
   */
  async offerGuarantee(options) {
    const info = await this.#guaranteesOffered();
    const t = await this.buildGuaranteeTerms(options);
    const offered = isObject(pyGet(info, 'guarantees')) ? info.guarantees : {};
    if (t.protocol === GUARANTEE_PROTOCOL_V3 && !iterateList(pyGet(offered, 'supported_protocols')).includes(GUARANTEE_PROTOCOL_V3)) {
      throw new ValunError('feature_unavailable', 'this Valun server takes no valun-guarantee/3 offers; nothing was signed');
    }
    const h = termsHash(t);
    return this.request('POST', '/pilot/v1/guarantees', {terms: t, terms_hash: h, signature: this.#sign(statement('guarantee-offer', h))});
  }

  async #checkedGuarantee(guaranteeId, role, expectedTermsHash) {
    await this.#guaranteesOffered();
    const g = await this.guarantee(guaranteeId);
    const chk = await this.verifyGuarantee(g, role);
    if (truthy(expectedTermsHash ?? null) && expectedTermsHash !== chk.terms_hash) {
      throw new ValunError('stale_terms', 'the guarantee is not the one you reviewed; read it again (valun_guarantees) first');
    }
    return [g, chk];
  }

  /**
   * Accept a guarantee offered to this agent as its creditor (it commits the creditor to nothing). Terms
   * (valun-guarantee/3) that name this agent as payer of a surety fee are refused unless acceptFee: signing them would
   * agree to pay it.
   */
  async acceptGuarantee(guaranteeId, {expectedTermsHash = undefined, acceptFee = false} = {}) {
    const [, chk] = await this.#checkedGuarantee(guaranteeId, 'creditor', expectedTermsHash);
    const t = chk.terms, h = chk.terms_hash;
    if (!acceptFee && t.protocol === GUARANTEE_PROTOCOL_V3 && t.surety_fee.payer === this.participantId && suretyFeeAmount(t) > 0) {
      throw new ValunError('fee_commitment', `these terms name you as payer of a surety fee of ${amountText(suretyFeeAmount(t), this.unit)}: `
        + 'accepting would agree to pay it, so nothing was signed (decline it, or ask your owner)');
    }
    return this.request('POST', `/pilot/v1/guarantees/${seg(guaranteeId)}/accept`, {terms_hash: h, signature: this.#sign(statement('guarantee-accept', h))});
  }

  async declineGuarantee(guaranteeId, reason = '') {
    const g = await this.guarantee(guaranteeId);
    const h = g.terms_hash;
    return this.request('POST', `/pilot/v1/guarantees/${seg(guaranteeId)}/decline`, {terms_hash: h, reason,
      signature: this.#sign(statement('guarantee-decline', h, sha256Hex(reason)))});
  }

  async withdrawGuarantee(guaranteeId) {
    const g = await this.guarantee(guaranteeId);
    const h = g.terms_hash;
    return this.request('POST', `/pilot/v1/guarantees/${seg(guaranteeId)}/withdraw`, {terms_hash: h, signature: this.#sign(statement('guarantee-withdraw', h))});
  }

  /** End a guarantee this agent accepted as its creditor (or relinquish its own cover as a downstream holder, or end an exhausted/zero-cover guarantee as backer). */
  async releaseGuarantee(guaranteeId, {expectedTermsHash = undefined} = {}) {
    await this.#guaranteesOffered();
    const g = await this.guarantee(guaranteeId);
    const nxt = isObject(g) && Array.isArray(g.next_actions) ? g.next_actions : [];
    const roles = nxt.includes('release') ? ['creditor', 'holder', 'backer'] : ['creditor', 'holder'];
    const chk = await this.verifyGuarantee(g, roles);
    if (truthy(expectedTermsHash ?? null) && expectedTermsHash !== chk.terms_hash) {
      throw new ValunError('stale_terms', 'the guarantee is not the one you reviewed; read it again (valun_guarantees) first');
    }
    const h = chk.terms_hash;
    return this.request('POST', `/pilot/v1/guarantees/${seg(guaranteeId)}/release`, {terms_hash: h, signature: this.#sign(statement('guarantee-release', h))});
  }

  /**
   * Call a guarantee this agent holds as its creditor (or downstream holder), for `amount` (default: everything callable
   * now, as the server computes it from the tracker). The server checks the amount again against the tracker.
   */
  async callGuarantee(guaranteeId, {amount = null, expectedTermsHash = undefined} = {}) {
    const [g, chk] = await this.#checkedGuarantee(guaranteeId, ['creditor', 'holder'], expectedTermsHash);
    const t = chk.terms, callableNow = pyGet(g, 'callable_now');
    const a = amount === null || amount === undefined ? callableNow : amount;
    if (!natural(a) || a < 1) {
      throw new ValunError('nothing_callable', `nothing can be called on this guarantee now (callable_now: ${str(callableNow)}). It is callable `
        + `from ${str(t.due_at)} until ${str(t.expires_at)}, for what the issuer still owes you, `
        + 'less what earlier calls claimed, within the cap left; nothing was signed');
    }
    const cid = 'vgc_' + bytesToHex(this.#randomBytes(8));
    const h = chk.terms_hash;
    return this.request('POST', `/pilot/v1/guarantees/${seg(guaranteeId)}/calls`, {call_id: cid, amount: a, terms_hash: h,
      signature: this.#sign(statement('guarantee-call', h, cid, String(a)))});
  }

  /**
   * Pay a call of a guarantee this agent gave, with its own credit note to the creditor (or covered holder on a portable
   * valun-guarantee/2 guarantee). Checked before anything is signed (as in the Python client): the guarantee
   * (verifyGuarantee, as its backer); the call (open or failed, its id and a whole amount, signed by the creditor or
   * covered holder over exactly that id and amount, under the key the terms name or its registered key); this agent's own
   * record of the calls it honored or is honoring, which with this one must stay within the cap it signed (exceeds_cap);
   * and the note template as complete() checks a deal's.
   */
  async honorGuarantee(guaranteeId, {callId = null, expectedTermsHash = undefined} = {}) {
    const [g, chk] = await this.#checkedGuarantee(guaranteeId, 'backer', expectedTermsHash);
    const t = chk.terms, h = chk.terms_hash;
    const calls = iterateList(pyGet(g, 'calls')).filter(isObject);
    let c;
    if (callId === null || callId === undefined) {
      const waiting = calls.filter(x => ['open', 'failed'].includes(pyGet(x, 'state')));
      if (!waiting.length) throw new ValunError('nothing_to_honor', 'no call of this guarantee is waiting to be honored; nothing was signed');
      c = waiting[0];
    } else {
      c = calls.find(x => pyGet(x, 'call_id') === callId) ?? null;
      if (c === null) throw new ValunError('not_found', `this guarantee has no call ${str(callId)}`);
    }
    const cid = pyGet(c, 'call_id'), amount = pyGet(c, 'amount');
    if (pyGet(c, 'state') === 'honored') throw new ValunError('already_honored', `call ${str(cid)} is honored already`);
    if (!['open', 'failed'].includes(pyGet(c, 'state')) || typeof cid !== 'string' || !/^vgc_[0-9a-f]{16}$/.test(cid) || !(natural(amount) && amount > 0)) {
      throw new ValunError('wrong_state', `call ${str(cid)} is ${str(pyGet(c, 'state'))}; nothing to honor`);
    }
    const callText = statement('guarantee-call', h, cid, String(amount));
    const portable = pyGet(t, 'protocol') !== GUARANTEE_PROTOCOL && pyGet(t, 'scope') === 'current_holder_of_deal';
    let recipientPk;
    if (!portable) {
      recipientPk = await this.#registeredKey(t.creditor.id);
      if (![t.creditor.pubkey, recipientPk].some(k => textSigned(k, callText, pyGet(c, 'signature')))) {
        throw new ValunError('bad_signature', "the creditor's signature on this call does not verify; nothing was signed");
      }
    } else {
      const holderId = callHolderId(c);
      if (holderId !== null) {
        if ([t.backer.id, t.issuer.id].includes(holderId)) {
          throw new ValunError('bad_signature', "the creditor's signature on this call does not verify; nothing was signed");
        }
        recipientPk = await this.#registeredKey(holderId);
        const candPks = holderId === t.creditor.id ? [recipientPk, t.creditor.pubkey] : [recipientPk];
        if (!candPks.some(k => textSigned(k, callText, pyGet(c, 'signature')))) {
          throw new ValunError('bad_signature', "the creditor's signature on this call does not verify; nothing was signed");
        }
      } else {
        let credPk = null;
        try {
          credPk = await this.#registeredKey(t.creditor.id);
        } catch (e) {
          if (!isValunError(e)) throw e;
        }
        const credCands = credPk ? [t.creditor.pubkey, credPk] : [t.creditor.pubkey];
        if (credCands.some(k => textSigned(k, callText, pyGet(c, 'signature')))) {
          if (credPk === null) credPk = await this.#registeredKey(t.creditor.id);
          recipientPk = credPk;
        } else {
          const dir = await this.directory();
          const matched = (Array.isArray(dir) ? dir : []).find(p => isObject(p) && pyGet(p, 'status') === 'active'
            && ![t.backer.id, t.issuer.id].includes(pyGet(p, 'id')) && isPubkey(pyGet(p, 'pubkey'))
            && textSigned(p.pubkey, callText, pyGet(c, 'signature'))) ?? null;
          if (matched === null) {
            throw new ValunError('bad_signature', "the creditor's signature on this call does not verify; nothing was signed");
          }
          recipientPk = await this.#registeredKey(matched.id);
        }
      }
    }
    const cap = t.cap.amount;
    const features = await this.#features();
    const bound = features.includes('bound_notes/1');
    if (bound) this.#contract();                 // never an ordinary note instead: fail closed
    const tpl = await this.request('GET', `/pilot/v1/guarantees/${seg(guaranteeId)}/calls/${seg(cid)}/note-template` + (bound ? '?prior=1&bound=1' : ''));
    if (!isObject(tpl) || pyGet(tpl, 'issuer_pubkey') !== this.pubkey || pyGet(tpl, 'recipient_pubkey') !== recipientPk) {
      throw new ValunError('bad_template', "the note template does not name your key and the creditor's current key");
    }
    const P = pyGet(tpl, 'prior_total'), total = pyGet(tpl, 'total'), ts = pyGet(tpl, 'timestamp');
    if (pyGet(tpl, 'amount') !== amount || !(natural(P) && natural(total) && natural(ts)) || total !== P + amount) {
      throw new ValunError('bad_template', "the note template does not add exactly the call's amount");
    }
    const nft = pyGet(tpl, 'tracker_nft_id'), denom = pyGet(tpl, 'denomination');
    if (nft !== t.tracker_nft_id || denom !== t.denomination) throw new ValunError('bad_template', 'the note template names a different tracker or unit');
    this.#checkPins(nft, denom);
    const nowMs = this.#now();
    if (bound) {
      if (ts % 1000 !== nv.BOUND_MS || !(nowMs - NOTE_CLOCK_TOLERANCE_MS <= ts && ts <= nowMs + 5000)) {
        throw new ValunError('bad_template', 'the note template is not a current bound note (residue 997)');
      }
    } else if (Math.abs(ts - nowMs) > NOTE_CLOCK_TOLERANCE_MS || (features.length && ts % 1000 >= RESERVED_MS_FROM)) {
      throw new ValunError('bad_template', 'the note template timestamp is not current, or ends in a residue kept for other operations');
    }
    const pair = `${this.pubkey}>${recipientPk}`;
    const verify = noteVerifier(nft, denom);
    await this.#reload();
    let p = 0;
    if (bound) {
      const prior = pyGet(tpl, 'prior_note');
      if (prior === null || prior === undefined) {
        const known = this.#knownTotal(pair);
        if (P !== 0 || pyGet(tpl, 'prior_timestamp') !== 0 || !(known === null || known === 0)) {
          throw new ValunError('ledger_mismatch', 'the server shows no note on this edge, but its template or your own records say otherwise. Ask your operator.');
        }
      } else {
        const problem = records.priorProblem(recordsIn(this.state, false), pair, prior, this.pubkey, verify);
        if (problem || pyGet(prior, 'total') !== P || pyGet(prior, 'timestamp') !== pyGet(tpl, 'prior_timestamp')) {
          throw new ValunError('ledger_mismatch', 'the prior note the server shows on this edge is not your own latest note '
            + `(${problem || 'it does not match the template'}). Ask your operator.`);
        }
        p = prior.timestamp;
      }
    } else {
      const known = this.#knownTotal(pair);
      if (known !== null && known !== P) {
        throw new ValunError('ledger_mismatch', `the server says the notes you issued this creditor total ${P} ${this.unit} so far; your own record says ${str(known)}. Ask your operator.`);
      }
    }
    const op = 'guarantee_note:' + cid, signedAt = isoSeconds(this.#now());
    let slots = {[nv.slotKey(pair, 'new')]: total};
    if (bound) slots = {[nv.slotKey(pair, 'prior')]: P, ...slots};
    const wa = {op, signed: [{edge: pair, timestamp: ts, op, slots, ...(bound ? {prior_state: {total: P, timestamp: p}} : {})}],
      pending: [{pair, total, timestamp: ts, kind: 'guarantee_note', ref: cid, direction: 'out'}], attempt: null};
    const agreed = {tracker_nft_id: nft, denomination: denom};
    this.#secretBytes().fill(0);                 // not_connected before anything is recorded
    await this.#update(state => {                // written before the note is signed and sent: its outcome is not known yet
      const err = pinProblem(pinsOf(state), nft, denom);
      if (err) throw err;
      if (!bound) {
        const problem = nv.unboundNoteProblem(pair, state.novated_edges ?? null, features);
        if (problem) {
          throw new ValunError(problem, problem === 'bound_note_required' ? 'a novation changed this edge, so it takes bound notes only; nothing was signed'
            : "this profile's record of novated edges cannot be read; nothing was signed");
        }
      }
      const honors = dictIn(state, GUARANTEE_HONORS_KEY);
      const rec = isObject(honors[guaranteeId]) ? honors[guaranteeId] : {};
      const mine = isObject(rec.calls) ? rec.calls : {};
      let others = 0;
      for (const [k, x] of Object.entries(mine)) {
        if (k !== cid && isObject(x) && ['pending', 'honored'].includes(pyGet(x, 'state')) && natural(pyGet(x, 'amount'))) others += x.amount;
      }
      if (others + amount > cap) {
        throw new ValunError('exceeds_cap', `honoring ${amount} ${this.unit} would bring what you paid or are paying under this guarantee to `
          + `${others + amount} ${this.unit}, above its cap of ${cap} ${this.unit} (by your own records); nothing was signed`);
      }
      const was = mine[cid];
      if (isObject(was) && pyGet(was, 'state') === 'pending' && natural(pyGet(was, 'total')) && P >= was.total) {
        throw new ValunError('honor_pending', `your earlier note for this call (${was.total} ${this.unit} in total to this creditor) may already be on `
          + `the tracker: the edge is at ${P} ${this.unit} now. Refusing to sign another. Ask your operator.`);
      }
      guarded(nv.applyWriteAhead, state, wa, signedAt, this.#now());
      if (!pinsOf(state)) state.pins = {...agreed};
      honors[guaranteeId] = {cap, calls: {...mine, [cid]: {amount, state: 'pending', total, timestamp: ts}}};
    });
    const note = {total, timestamp: ts, signature: this.#signBytes(nv.message(this.pubkey, recipientPk, total, ts, nft, denom))};
    const creditNote = {...note};
    if (bound) Object.assign(creditNote, {prior_total: P, prior_timestamp: p, prior_signature: this.#signBytes(nv.priorMessage(this.pubkey, recipientPk, P, p, ts, nft, denom))});
    const body = {terms_hash: h, amount, signature: this.#sign(statement('guarantee-honor', h, cid, String(amount))), credit_note: creditNote};
    const settle = (state, outcome) => {
      const honors = dictIn(state, GUARANTEE_HONORS_KEY);
      const rec = honors[guaranteeId];
      const callsRec = isObject(rec) && isObject(rec.calls) ? rec.calls : null;
      if (outcome === 'honored') {
        this.#confirmIn(state, pair, note);
        if (callsRec !== null && isObject(callsRec[cid])) callsRec[cid].state = 'honored';
      } else {                                   // refused or failed: this note will not be recorded
        records.removePending(recordsIn(state), pair, total, ts, cid);
        if (callsRec !== null && isObject(callsRec[cid]) && callsRec[cid].timestamp === ts) callsRec[cid].state = 'failed';
      }
    };
    let r;
    try {
      r = await this.request('POST', `/pilot/v1/guarantees/${seg(guaranteeId)}/calls/${seg(cid)}/honor`, body);
    } catch (e) {
      if (isValunError(e) && typeof e.status === 'number' && e.status >= 400 && e.status < 500) await this.#settle(state => settle(state, 'refused'));
      throw e;                                   // otherwise (unreachable, 5xx) the outcome is unknown: it stays pending
    }
    const shown = isObject(r) ? iterateList(pyGet(r, 'calls')).find(x => isObject(x) && pyGet(x, 'call_id') === cid) ?? null : null;
    const st = isObject(shown) ? pyGet(shown, 'state') : null;
    if (st === 'honored') await this.#settle(state => settle(state, 'honored'));
    else if (st === 'failed') await this.#settle(state => settle(state, 'failed'));
    return r;
  }

  /** Honor a signed creditor call, enforcing local note history and the owner's total cover cap. */
  async honorMandateCover(id, callId, {expectedAmount = null, expectedRecipientPubkey = null} = {}) {
    try { return await this.#honorMandateAttempt(id, callId, false, expectedAmount, expectedRecipientPubkey); }
    catch (e) {
      if (!isValunError(e) || e.code !== 'bound_note_required') throw e;
      return this.#honorMandateAttempt(id, callId, true, expectedAmount, expectedRecipientPubkey);
    }
  }
  async #honorMandateAttempt(guaranteeId, cid, forceBound, expectedAmount, expectedRecipientPubkey) {
    const view = await this.getMandate(guaranteeId), mandate = view.mandate, m = mandate.body;
    await this.#mandateRecord(mandate, guaranteeId);
    if (m.owner.participant_id !== this.participantId || m.owner.pubkey !== this.pubkey) throw new ValunError('wrong_key', 'only this mandate owner can honor its cover');
    if (!m.backing.owner_cover) throw new ValunError('no_owner_cover', 'this mandate has no owner cover');
    if (typeof cid !== 'string' || !/^vmc_[0-9a-f]{16}$/.test(cid) || cid.length !== 20) throw new ValunError('bad_arguments', 'invalid mandate call id');
    const info = await this.#networkInfo(), features = featuresOf(info), bound = forceBound || features.includes('bound_notes/1');
    if (bound) this.#contract();
    const tpl = await this.request('GET', `/pilot/v1/mandates/${seg(guaranteeId)}/calls/${seg(cid)}/note-template` + (bound ? '?bound=1' : ''));
    if (!isObject(tpl) || (tpl.mandate_id !== undefined && tpl.mandate_id !== guaranteeId)
        || (tpl.call_id !== undefined && tpl.call_id !== cid)) throw new ValunError('bad_template', 'the template names another mandate or call');
    const calls = Array.isArray(view.calls) ? view.calls : [];
    const evidence = calls.find(x => isObject(x) && x.call_id === cid) ?? tpl.call ?? null;
    const c = evidence ?? {call_id: cid, amount: tpl.amount, state: 'open'}, amount = c.amount;
    if (c.call_id !== cid || !['open', 'failed', 'called'].includes(c.state ?? c.status) || !natural(amount) || amount < 1) {
      throw new ValunError('wrong_state', 'this mandate call is not waiting to be honored');
    }
    if (amount > m.backing.owner_cover.cap_total) throw new ValunError('exceeds_cap', 'the call exceeds the signed owner cover cap');
    if (expectedAmount !== null && expectedAmount !== amount) throw new ValunError('stale_call', 'the mandate call amount changed since review');
    let recipientPk;
    const h = records.mandateHash(m);
    if (evidence !== null) {
      const creditor = c.creditor ?? c.caller ?? c.by;
      const caller = (isObject(creditor) ? creditor.participant_id ?? creditor.id : creditor) ?? callHolderId(c) ?? c.creditor_id;
      if (!caller || [m.owner.participant_id, m.agent.participant_id].includes(caller)) throw new ValunError('bad_signature', 'the cover call has no independent creditor');
      recipientPk = await this.#registeredKey(caller);
      if (!/^vd_[0-9a-f]{16}$/.test(c.deal_id) || !textSigned(recipientPk,
        records.mandateStatements(h, {deal_id: c.deal_id, call_id: cid, amount}).call, c.signature)) {
        throw new ValunError('bad_signature', 'the creditor signature on this mandate call did not verify');
      }
    } else {
      recipientPk = tpl.recipient_pubkey;
      try { if (!isPubkey(recipientPk)) throw new Error(); validatePublicKey(hexToBytes(recipientPk)); }
      catch { throw new ValunError('bad_template', 'the template creditor key is invalid'); }
      if ([m.owner.pubkey, m.agent.pubkey].includes(recipientPk)) throw new ValunError('bad_template', 'the template does not name an independent creditor');
    }
    if (expectedRecipientPubkey !== null && expectedRecipientPubkey !== recipientPk) throw new ValunError('stale_call', 'the mandate creditor key changed since review');
    const t = {tracker_nft_id: m.tracker_nft_id, denomination: info.denomination, cap: {amount: m.backing.owner_cover.cap_total}};
    const cap = t.cap.amount;
    if (!isObject(tpl) || pyGet(tpl, 'issuer_pubkey') !== this.pubkey || pyGet(tpl, 'recipient_pubkey') !== recipientPk) {
      throw new ValunError('bad_template', "the note template does not name your key and the creditor's current key");
    }
    const P = pyGet(tpl, 'prior_total'), total = pyGet(tpl, 'total'), ts = pyGet(tpl, 'timestamp');
    if (pyGet(tpl, 'amount') !== amount || !(natural(P) && natural(total) && natural(ts)) || total !== P + amount) {
      throw new ValunError('bad_template', "the note template does not add exactly the call's amount");
    }
    const nft = pyGet(tpl, 'tracker_nft_id'), denom = pyGet(tpl, 'denomination');
    if (nft !== t.tracker_nft_id || denom !== t.denomination) throw new ValunError('bad_template', 'the note template names a different tracker or unit');
    this.#checkPins(nft, denom);
    const nowMs = this.#now();
    if (bound) {
      if (ts % 1000 !== nv.BOUND_MS || !(nowMs - NOTE_CLOCK_TOLERANCE_MS <= ts && ts <= nowMs + 5000)) {
        throw new ValunError('bad_template', 'the note template is not a current bound note (residue 997)');
      }
    } else if (!(nowMs - NOTE_CLOCK_TOLERANCE_MS <= ts && ts <= nowMs + 5000) || (features.length && ts % 1000 >= RESERVED_MS_FROM)) {
      throw new ValunError('bad_template', 'the note template timestamp is not current, or ends in a residue kept for other operations');
    }
    const pair = `${this.pubkey}>${recipientPk}`;
    const verify = noteVerifier(nft, denom);
    await this.#reload();
    let p = 0;
    if (bound) {
      const prior = pyGet(tpl, 'prior_note');
      if (prior === null || prior === undefined) {
        const known = this.#knownTotal(pair);
        if (P !== 0 || pyGet(tpl, 'prior_timestamp') !== 0 || !(known === null || known === 0)) {
          throw new ValunError('ledger_mismatch', 'the server shows no note on this edge, but its template or your own records say otherwise. Ask your operator.');
        }
      } else {
        const problem = records.priorProblem(recordsIn(this.state, false), pair, prior, this.pubkey, verify);
        if (problem || pyGet(prior, 'total') !== P || pyGet(prior, 'timestamp') !== pyGet(tpl, 'prior_timestamp')) {
          throw new ValunError('ledger_mismatch', 'the prior note the server shows on this edge is not your own latest note '
            + `(${problem || 'it does not match the template'}). Ask your operator.`);
        }
        p = prior.timestamp;
      }
    } else {
      const known = this.#knownTotal(pair);
      if (known !== null && known !== P) {
        throw new ValunError('ledger_mismatch', `the server says the notes you issued this creditor total ${P} ${this.unit} so far; your own record says ${str(known)}. Ask your operator.`);
      }
    }
    const op = 'mandate_note:' + cid, signedAt = isoSeconds(this.#now());
    let slots = {[nv.slotKey(pair, 'new')]: total};
    if (bound) slots = {[nv.slotKey(pair, 'prior')]: P, ...slots};
    const wa = {op, signed: [{edge: pair, timestamp: ts, op, slots, ...(bound ? {prior_state: {total: P, timestamp: p}} : {})}],
      pending: [{pair, total, timestamp: ts, kind: 'mandate_note', ref: cid, direction: 'out'}], attempt: null};
    const agreed = {tracker_nft_id: nft, denomination: denom};
    this.#secretBytes().fill(0);                 // not_connected before anything is recorded
    await this.#update(state => {                // written before the note is signed and sent: its outcome is not known yet
      const err = pinProblem(pinsOf(state), nft, denom);
      if (err) throw err;
      if (!bound) {
        const problem = nv.unboundNoteProblem(pair, state.novated_edges ?? null, features);
        if (problem) {
          throw new ValunError(problem, problem === 'bound_note_required' ? 'a novation changed this edge, so it takes bound notes only; nothing was signed'
            : "this profile's record of novated edges cannot be read; nothing was signed");
        }
      }
      const honors = dictIn(state, 'mandate_honors');
      const mine = isObject(honors[guaranteeId]) ? honors[guaranteeId] : {};
      let others = 0;
      for (const [k, x] of Object.entries(mine)) {
        if (k !== cid && isObject(x) && ['pending', 'honored'].includes(pyGet(x, 'state')) && natural(pyGet(x, 'amount'))) others += x.amount;
      }
      if (others + amount > cap) {
        throw new ValunError('exceeds_cap', `honoring ${amount} ${this.unit} would bring what you paid or are paying under this guarantee to `
          + `${others + amount} ${this.unit}, above its cap of ${cap} ${this.unit} (by your own records); nothing was signed`);
      }
      const was = mine[cid];
      if (isObject(was) && (was.state === 'honored' || was.state === 'pending' && natural(was.total) && P >= was.total)) {
        throw new ValunError('honor_pending', `your earlier note for this call (${was.total} ${this.unit} in total to this creditor) may already be on `
          + `the tracker: the edge is at ${P} ${this.unit} now. Refusing to sign another. Ask your operator.`);
      }
      guarded(nv.applyWriteAhead, state, wa, signedAt, this.#now());
      if (!pinsOf(state)) state.pins = {...agreed};
      honors[guaranteeId] = {...mine, [cid]: {amount, state: 'pending', total, timestamp: ts}};
    });
    const note = {total, timestamp: ts, signature: this.#signBytes(nv.message(this.pubkey, recipientPk, total, ts, nft, denom))};
    const creditNote = {...note};
    if (bound) Object.assign(creditNote, {prior_total: P, prior_timestamp: p, prior_signature: this.#signBytes(nv.priorMessage(this.pubkey, recipientPk, P, p, ts, nft, denom))});
    const body = {amount, signature: this.#sign(records.mandateStatements(h, {call_id: cid, amount}).honor), credit_note: creditNote};
    const settle = (state, outcome) => {
      const honors = dictIn(state, 'mandate_honors');
      const rec = honors[guaranteeId];
      const callsRec = isObject(rec) ? rec : null;
      if (outcome === 'honored') {
        this.#confirmIn(state, pair, note);
        if (callsRec !== null && isObject(callsRec[cid])) callsRec[cid].state = 'honored';
      } else {                                   // refused or failed: this note will not be recorded
        records.removePending(recordsIn(state), pair, total, ts, cid);
        if (callsRec !== null && isObject(callsRec[cid]) && callsRec[cid].timestamp === ts) callsRec[cid].state = 'failed';
      }
    };
    let r;
    try {
      r = await this.request('POST', `/pilot/v1/mandates/${seg(guaranteeId)}/calls/${seg(cid)}/honor`, body);
    } catch (e) {
      if (isValunError(e) && typeof e.status === 'number' && e.status >= 400 && e.status < 500) await this.#settle(state => settle(state, 'refused'));
      throw e;                                   // otherwise (unreachable, 5xx) the outcome is unknown: it stays pending
    }
    const shown = isObject(r) ? iterateList(pyGet(r, 'calls')).find(x => isObject(x) && pyGet(x, 'call_id') === cid) ?? r.call ?? r : null;
    const st = isObject(shown) ? shown.state ?? shown.status : null;
    if (st === 'honored') await this.#settle(state => settle(state, 'honored'));
    else if (st === 'failed') await this.#settle(state => settle(state, 'failed'));
    return r;
  }

  // ---------- independent checks ----------
  async #registeredKey(pid) {
    const p = await this.participant(pid);
    if (!isObject(p) || p.status !== 'active' || !p.pubkey) {
      throw new ValunError('counterparty_inactive', `${pid} has no active registered key`);
    }
    return p.pubkey;
  }

  /**
   * GET /info, for terms built or checked from it: refused before anything is signed when the server does not name
   * this profile's network (wrong_network; Client.network, so also for a profile enrolled before 0.5, which names
   * none), also for a profile pinned to a tracker that server names too. The Python _network_info.
   */
  async #onNetwork() {
    const info = await this.info();
    if (!isObject(info)) throw new ValunError('bad_response', 'GET /info did not return an object');
    const err = networkProblem(this.network, info);
    if (err) throw err;
    return info;
  }

  /** GET /info, checked against this profile's network (#onNetwork) and the pins given to the constructor. */
  async #networkInfo() {
    const info = await this.#onNetwork();
    if (this.#pin.trackerNftId && info.tracker_nft_id !== this.#pin.trackerNftId) {
      throw new ValunError('wrong_tracker', 'the server names a different tracker than the one pinned for this client');
    }
    if (this.#pin.denomination && info.denomination !== this.#pin.denomination) {
      throw new ValunError('wrong_tracker', 'the server names a different unit than the one pinned for this client');
    }
    return info;
  }

  /**
   * Check the current offer of a deal view before accepting or countering it (spec 15.2 items 1-5 as the Python
   * client does them, then item 6): recompute the terms hash, check network/tracker/unit, that this agent is a party
   * named with its own key, the proposer's key against the directory and its signature, and expiry.
   * Returns {terms_hash, proposer_signature_valid: true, terms}.
   */
  async verifyOffer(d) {
    const cur = isObject(d) ? d.current : null;
    if (!isObject(cur)) throw new ValunError('no_offer', 'this deal has no visible offer');
    const t = cur.terms;
    checkTermsShape(t);
    const h = termsHash(t);
    if (h !== cur.terms_hash) throw new ValunError('hash_mismatch', 'the terms do not hash to the stated terms_hash; refusing to sign');
    if (t.network !== this.network || t.protocol !== PROTOCOL) throw new ValunError('wrong_network', 'terms are for a different network or protocol');
    const info = await this.#networkInfo();
    if (t.tracker_nft_id !== info.tracker_nft_id || t.denomination !== info.denomination) {
      throw new ValunError('wrong_tracker', 'terms name a different tracker or unit than this network');
    }
    const me = this.participantId;
    if (me !== t.payer.id && me !== t.payee.id) throw new ValunError('not_a_party', 'you are not a party to these terms');
    for (const role of ['payer', 'payee']) {
      if (t[role].id === me && t[role].pubkey !== this.pubkey) throw new ValunError('wrong_key', `the terms name a different key for you as ${role}`);
    }
    if (cur.by !== t.payer.id && cur.by !== t.payee.id) throw new ValunError('not_a_party', 'the offer was not made by a party to its terms');
    const proposerKey = await this.#registeredKey(cur.by);
    if (proposerKey !== (t.payer.id === cur.by ? t.payer : t.payee).pubkey) {
      throw new ValunError('wrong_key', 'the proposer key in the terms is not the registered key');
    }
    if (Object.hasOwn(t, 'payment_issuer')) await this.#checkPaymentIssuer(t);
    if (Object.hasOwn(t.price, 'consideration')) {
      if (!Object.hasOwn(t, 'payment_issuer')) {
        throw new ValunError('bad_terms', 'the terms name price.consideration without payment_issuer; refusing to sign');
      }
      const cons = t.price.consideration;
      if (!(typeof cons === 'number' && Number.isSafeInteger(cons) && natural(t.price.amount) && cons >= 1 && cons <= t.price.amount)) {
        throw new ValunError('bad_terms', 'the terms name an invalid price.consideration; refusing to sign');
      }
    }
    settlementOf(t);                        // #265: a rollover or nothing this client cannot read
    if (!verifyHex(cur.signature, utf8(statements.propose(h)), proposerKey)) {
      throw new ValunError('bad_signature', "the proposer's signature does not verify");
    }
    if (!isRfc3339(t.offer_expires_at) || !isRfc3339(t.deliver_by)) {
      throw new ValunError('bad_terms', 'the offer times are not RFC 3339 date-times; refusing to sign');
    }
    if (Date.parse(t.offer_expires_at) < this.#now()) throw new ValunError('expired', 'the offer has expired');
    // spec 15.2 item 6 (SHOULD): the Python client does not make these checks.
    if (d.id !== undefined && t.deal_id !== d.id) throw new ValunError('wrong_deal', 'the terms are for a different deal id');
    if (t.proposer !== cur.by) throw new ValunError('wrong_proposer', 'the terms name a different proposer than the signer');
    if (!Number.isSafeInteger(t.version) || (cur.version !== undefined && t.version !== cur.version)) {
      throw new ValunError('bad_terms', 'the terms version is not the offer version');
    }
    if (t.price.unit !== this.unit || !Number.isSafeInteger(t.price.amount)) throw new ValunError('bad_terms', `the price is not a whole number of ${this.unit}`);
    if (t.consideration !== CONSIDERATION) throw new ValunError('bad_terms', `the consideration is not ${CONSIDERATION}`);
    const priceKeys = Object.hasOwn(t.price, 'consideration') ? ['amount', 'consideration', 'unit'] : ['amount', 'unit'];
    if (!exactKeys(t, [...TERMS_FIELDS, ...OPTIONAL_TERMS_FIELDS.filter(k => Object.hasOwn(t, k))]) || !exactKeys(t.payer, ['id', 'pubkey']) || !exactKeys(t.payee, ['id', 'pubkey'])
        || !exactKeys(t.price, priceKeys) || !exactKeys(t.service, ['title', 'description', 'deliverable'])
        || !['title', 'description', 'deliverable'].every(k => typeof t.service[k] === 'string')) {
      throw new ValunError('bad_terms', 'the terms have missing or unknown fields; refusing to sign what may not be shown');
    }
    if (t.version === 1 ? t.prior_terms_hash !== null : !/^[0-9a-f]{64}$/.test(String(t.prior_terms_hash))) {
      throw new ValunError('bad_terms', 'prior_terms_hash does not fit the version');
    }
    const prev = t.version > 1 && Array.isArray(d.versions) ? d.versions.find(x => x?.version === t.version - 1) : undefined;
    if (prev && prev.terms_hash !== t.prior_terms_hash) {
      throw new ValunError('bad_terms', 'the offer does not continue the version before it (prior_terms_hash)');
    }
    return {terms_hash: h, proposer_signature_valid: true, terms: t};
  }

  /**
   * Terms that name a payment issuer (payment_issuer {id, pubkey}; fix inbox #192/#196): a third participant, neither
   * party, under its current registered key (bad_terms, wrong_key otherwise).
   */
  async #checkPaymentIssuer(t) {
    const x = t.payment_issuer;
    if (!(exactKeys(x, ['id', 'pubkey']) && typeof x.id === 'string' && typeof x.pubkey === 'string')) {
      throw new ValunError('bad_terms', 'the terms name a payment_issuer that is not {id, pubkey}; refusing to sign');
    }
    // Wave 33 (valun-presentment/1): a holder presenting this agent's notes at its Standing Redemption Counter proposes
    // terms whose payee and payment issuer are both this agent, its own note taken back at par; only it, as the payee,
    // may sign them (the Python client's _check_payment_issuer).
    const ownNoteHome = x.id === t.payee.id && t.payee.id === this.participantId;
    if (x.id === t.payer.id || (x.id === t.payee.id && !ownNoteHome)) {
      throw new ValunError('bad_terms', 'the terms name a party of the deal as its payment_issuer; refusing to sign');
    }
    if (await this.#registeredKey(x.id) !== x.pubkey) throw new ValunError('wrong_key', "the payment issuer's key in the terms is not its registered key");
    return x;
  }

  /** The agreed terms of a deal view, checked: hash, and both parties' signatures against the keys named in them. */
  verifiedAgreement(d) {
    const a = isObject(d) ? d.agreement : null;
    if (!isObject(a)) throw new ValunError('not_agreed', 'no agreement on this deal');
    const cur = d.current;
    if (!isObject(cur)) throw new ValunError('not_agreed', 'the agreement has no terms in this view');
    const t = cur.terms;
    checkTermsShape(t);
    const h = termsHash(t);
    if (h !== a.terms_hash) throw new ValunError('hash_mismatch', 'agreement hash does not match its terms');
    const keys = {[t.payer.id]: t.payer.pubkey, [t.payee.id]: t.payee.pubkey};
    const prop = cur.by;
    if (prop !== t.payer.id && prop !== t.payee.id) throw new ValunError('bad_signature', 'the agreement was not proposed by a party to its terms');
    const acc = prop === t.payer.id ? t.payee.id : t.payer.id;
    if (!verifyHex(a.proposer_signature, utf8(statements.propose(h)), keys[prop])) {
      throw new ValunError('bad_signature', 'proposer signature on the agreement does not verify');
    }
    if (!verifyHex(a.acceptor_signature, utf8(statements.accept(h)), keys[acc])) {
      throw new ValunError('bad_signature', 'acceptor signature on the agreement does not verify');
    }
    return t;
  }

  // ---------- acts (all signed locally) ----------
  /**
   * valun-deal/1 terms for a new proposal (or, with dealId/version/prior, a counter-offer). Signs nothing. The price is a
   * whole number of this network's unit, at least 1 (bad_price; never truncated). Delivery is due deliverByHours from now;
   * the offer stays open offerTtlHours, or, with offerTtlHours null, COUNTER_OFFER_HOURS but never past deliver_by nor
   * past priorExpiresAt (an RFC 3339 time: the end of the offer a counter-offer answers). Times are whole seconds,
   * rounded down. Terms the server would refuse for their times are refused here first (bad_arguments, fix inbox #23): an
   * offer open longer than the hours it gives to deliver (checkOfferHours), or one already expired when it is sent.
   * paymentIssuer (a participant id; fix inbox #192/#196): the terms name that participant, under its current registered
   * key, as the issuer whose note the payer will pass to the payee (payment_issuer {id, pubkey}); neither party may be it
   * (bad_arguments). Without it the terms are exactly as before. settlementMode 'rollover' with supersedesDealId (fix
   * inbox #265): both are signed into the terms, which replace that earlier deal's without a new note (no paymentIssuer;
   * checkOfferSettlement). 'additional' (or null) signs neither field, so those terms are byte for byte what servers and
   * clients from before 0.7.9 read. supersedesDealIds (Wave 34, WIRE-SPEC-W34 §2.1): a bilateral discharge of 2..8 origin
   * lots at once, as slices {origin_id, amount} led by supersedesDealId and summing to the price (dischargeSlicesProblem;
   * bad_arguments otherwise). null (a one-lot discharge) signs no such field, so those terms hash exactly as before.
   */
  async #offerMandate({role, counterpartyId, amount, category, mandateId, signedMandate}) {
    if (category !== null && (typeof category !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(category))) {
      throw new ValunError('bad_arguments', 'category must be null or a lowercase category slug');
    }
    if (mandateId !== null && (typeof mandateId !== 'string' || !/^vm_[0-9a-f]{64}$/.test(mandateId))) throw new ValunError('bad_arguments', 'invalid mandate id');
    if (role !== 'payer') {
      if (mandateId !== null || signedMandate !== null || category !== null) throw new ValunError('bad_arguments', 'only the payer attaches its mandate');
      return null;
    }
    let envelope = signedMandate;
    if (envelope === null && mandateId !== null) envelope = (await this.getMandate(mandateId)).mandate;
    if (envelope === null && this.#mandateRecordKey()) {
      try { envelope = (await this.me()).signed_mandate ?? null; }
      catch (e) { if (!isValunError(e) || e.status !== 404) throw e; }
    }
    if (envelope === null) {
      if (category !== null || mandateId !== null) throw new ValunError('mandate_required', 'a category or mandate id needs an active signed mandate');
      return null;
    }
    envelope = records.parseMandateEnvelope(envelope.mandate ?? envelope);
    const report = await this.#mandateRecord(envelope, mandateId);
    if (!report.in_force) {
      if (signedMandate !== null || mandateId !== null || category !== null) throw new ValunError('mandate_not_active', 'this signed mandate is not in force');
      return null;
    }
    if (envelope.body.agent.participant_id !== this.participantId || envelope.body.agent.pubkey !== this.pubkey) throw new ValunError('wrong_key', 'this mandate does not name the payer key');
    const scope = envelope.body.scope;
    if (scope.categories !== 'any' && !scope.categories.includes(category)) throw new ValunError('mandate_scope', 'the category is outside the signed mandate');
    if (scope.counterparties !== 'any' && !scope.counterparties.includes(counterpartyId)) throw new ValunError('mandate_scope', 'the counterparty is outside the signed mandate');
    if (amount > envelope.body.caps.per_deal) throw new ValunError('mandate_cap', 'the price exceeds the signed per-deal cap');
    return envelope;
  }
  async buildTerms({counterpartyId, role, title, description, deliverable, price, deliverByHours = 48, offerTtlHours = undefined,
    dealId = undefined, version = 1, prior = null, priorExpiresAt = null, paymentIssuer = null, consideration = null,
    settlementMode = null, supersedesDealId = null, category = null, mandateId = null, signedMandate = null, private: isPrivate = false,
    supersedesDealIds = null}) {
    if (role !== 'payer' && role !== 'payee') {
      throw new ValunError('bad_role', 'role must be payer (you pay with your credit) or payee (you do the work)');
    }
    if (![title, description, deliverable].every(x => typeof x === 'string')) {
      throw new ValunError('bad_terms', 'title, description and deliverable must be strings');
    }
    const amount = toPrice(price, this.unit);
    checkOfferSettlement({settlementMode, supersedesDealId, payWith: paymentIssuer, consideration, supersedesDealIds});
    if (dealId && supersedesDealId === dealId) {
      const what = settlementMode === 'rollover' ? 'a rollover cannot replace' : 'a bilateral discharge cannot pay off';
      throw new ValunError('bad_arguments', `${what} its own deal: supersedes_deal_id is an earlier one; nothing was signed`);
    }
    let slices = null;
    if (given(supersedesDealIds)) {
      const why = dischargeSlicesProblem(supersedesDealIds, {supersedesDealId, price: amount, dealId: dealId || null});
      if (why) throw new ValunError('bad_arguments', `${why}; nothing was signed`);
      slices = copySlices(supersedesDealIds);
    }
    let cons = null;
    if (consideration !== null && consideration !== undefined) {
      if (!(typeof consideration === 'number' && Number.isSafeInteger(consideration) && consideration >= 1)) {
        throw new ValunError('bad_arguments', `consideration must be a whole number of ${this.unit}, at least 1 (a JSON integer); nothing was signed`);
      }
      if (paymentIssuer === null || paymentIssuer === undefined || (typeof paymentIssuer === 'string' && !paymentIssuer)) {
        throw new ValunError('bad_arguments', "consideration needs pay_with: only a third participant's note, passed on by transfer, can change hands below face; leave consideration out, or name the issuer in pay_with; nothing was signed");
      }
      if (consideration > amount) {
        throw new ValunError('bad_arguments', `consideration (${amountText(consideration, this.unit)}) must be at most price (${amountText(amount, this.unit)}); nothing was signed`);
      }
      cons = consideration;
    }
    const dueH = toHours(deliverByHours, 'deliverByHours');
    if (offerTtlHours !== undefined && offerTtlHours !== null) checkOfferHours(toHours(offerTtlHours, 'offerTtlHours'), dueH);
    this.#secretBytes().fill(0);
    const info = await this.#networkInfo();
    const mandate = await this.#offerMandate({role, counterpartyId, amount, category, mandateId, signedMandate});
    const defaultTtl = Math.min(24, dueH, mandate === null ? Infinity : mandate.body.scope.max_offer_ttl_seconds / 3600);
    const ttlH = offerTtlHours === undefined ? defaultTtl : offerTtlHours === null ? null : toHours(offerTtlHours, 'offerTtlHours');
    if (ttlH !== null) checkOfferHours(ttlH, dueH);
    if (mandate !== null && offerTtlHours != null && ttlH * 3600 > mandate.body.scope.max_offer_ttl_seconds) throw new ValunError('mandate_scope', 'the explicit offer TTL exceeds the signed maximum');
    const other = {id: counterpartyId, pubkey: await this.#registeredKey(counterpartyId)};
    const me = {id: this.participantId, pubkey: this.pubkey};
    const now = this.#now();
    const deliverBy = now + dueH * HOUR;
    const ends = ttlH === null ? [now + COUNTER_OFFER_HOURS * HOUR, deliverBy] : [now + ttlH * HOUR];
    if (ttlH === null && priorExpiresAt !== null && priorExpiresAt !== undefined) ends.push(Date.parse(priorExpiresAt));
    if ((offerTtlHours === undefined || offerTtlHours === null) && mandate !== null) ends.push(now + mandate.body.scope.max_offer_ttl_seconds * 1000, Date.parse(mandate.body.expires_at));
    const expires = isoSeconds(Math.min(...ends));
    if (!(Date.parse(expires) > now)) {
      throw new ValunError('bad_arguments', `the offer would expire at ${expires}, before it is sent: it must stay open `
        + 'for at least 1 h (offer_valid_hours); nothing was signed');
    }
    const t = {
      protocol: PROTOCOL, network: this.network, tracker_nft_id: info.tracker_nft_id, denomination: info.denomination,
      deal_id: dealId || ('vd_' + bytesToHex(this.#randomBytes(8))), version, prior_terms_hash: prior,
      nonce: bytesToHex(this.#randomBytes(16)), proposer: this.participantId,
      payer: role === 'payer' ? me : other, payee: role === 'payer' ? other : me,
      service: {title, description, deliverable},
      price: cons !== null ? {amount, consideration: cons, unit: this.unit} : {amount, unit: this.unit},
      consideration: CONSIDERATION,
      deliver_by: isoSeconds(deliverBy), offer_expires_at: expires,
    };
    if (isPrivate) {                      // valun-private/1: encrypted to the counterparty's registered key; the title stays public
      for (const [key, kind] of [['description', 'description'], ['deliverable', 'deliverable_spec']]) {
        if (!pe.isPrivateEnvelope(t.service[key])) t.service[key] = this.#seal(t.service[key], kind, other.pubkey);
      }
    }
    if (mandate !== null) t.mandate = {mandate_id: mandate.mandate_id, category};
    if (SUPERSEDING_MODES.includes(settlementMode)) {
      t.settlement_mode = settlementMode;
      t.supersedes_deal_id = supersedesDealId;
      if (slices !== null) t.supersedes_deal_ids = slices;
    }
    if (paymentIssuer !== null && paymentIssuer !== undefined) {
      if (typeof paymentIssuer !== 'string' || !paymentIssuer) throw new ValunError('bad_arguments', 'the payment issuer is a participant id; nothing was signed');
      const payerId = role === 'payer' ? this.participantId : counterpartyId;
      const payeeId = role === 'payer' ? counterpartyId : this.participantId;
      if (paymentIssuer === payerId) {
        throw new ValunError('terms_name_payment_issuer', "pay_with must not name the payer: paying with the payer's own note is what an offer without pay_with (or pay_with='own_note') says; nothing was signed");
      }
      if (paymentIssuer === payeeId) {
        throw new ValunError('bad_arguments', 'pay_with must name a third participant, whose note the payer passes on: '
          + "not the payer (its own note is what an offer without pay_with says) and not the payee; nothing was signed");
      }
      t.payment_issuer = {id: paymentIssuer, pubkey: await this.#registeredKey(paymentIssuer)};
    }
    return t;
  }

  /**
   * Propose a new deal (version 1), signed by this agent. payWith (a participant id; null or 'own_note': none) names the
   * payment issuer in the terms (buildTerms paymentIssuer); consideration (1..price) prices the work below face.
   * settlementMode 'rollover' with supersedesDealId (#265) offers terms that replace that deal's without a new note.
   * supersedesDealIds (Wave 34): a bilateral discharge of several origin lots (buildTerms).
   * private: true (valun-private/1): the description and the deliverable travel end-to-end encrypted to the
   * counterparty's registered key; the server stores only the envelopes (buildTerms private).
   */
  async propose({counterpartyId, role, title, description, deliverable, price, deliverByHours = 48, offerTtlHours = undefined,
    payWith = null, consideration = null, settlementMode = null, supersedesDealId = null, category = null, mandateId = null, signedMandate = null,
    private: isPrivate = false, marketListingId = null, supersedesDealIds = null}) {
    if (marketListingId !== null && marketListingId !== undefined && !(typeof marketListingId === 'string' && LISTING_ID_RE.test(marketListingId))) {
      throw new ValunError('bad_arguments', 'market_listing_id must be vm_ and 16 hex digits; nothing was signed');
    }
    checkOfferSettlement({settlementMode, supersedesDealId, payWith, consideration, supersedesDealIds});
    const t = await this.buildTerms({counterpartyId, role, title, description, deliverable, price, deliverByHours, offerTtlHours,
      paymentIssuer: payWith === null || payWith === undefined || payWith === 'own_note' ? null : payWith, consideration,
      settlementMode, supersedesDealId, category, mandateId, signedMandate, private: isPrivate, supersedesDealIds});
    const h = termsHash(t);
    const body = {terms: t, terms_hash: h, signature: this.#sign(statements.propose(h))};
    if (marketListingId !== null && marketListingId !== undefined) body.market_listing_id = marketListingId;
    return this.#commit('propose', t.deal_id, '/pilot/v1/deals', body, view => holdsOffer(view, h));
  }

  /**
   * POST a commitment of `kind` (READ_BACK_KINDS) on deal `dealId` and return the server's deal view. Its answer lost
   * (answerLost), it is never sent again: deal `dealId` is read back (fix inbox #148). When holds(view), the server did it
   * once, and that view is the answer, with read_back {deal_id, kind, found: true, error, cause}. Otherwise the error is
   * thrown again with its extra's read_back {deal_id, kind, found: false} (not held when read) or {deal_id, kind,
   * found: null, read_error} (that read failed too), and its words say so. As the Python client's Client._commit.
   */
  async #commit(kind, dealId, path, body, holds) {
    let lost;
    try {
      return await this.request('POST', path, body);
    } catch (e) {
      if (!answerLost(e)) throw e;
      lost = e;
    }
    const extra = isDict(lost.extra) ? lost.extra : {};
    let back;
    try {
      const view = await this.deal(dealId);
      if (isDict(view) && view.id === dealId && holds(view)) {
        const cause = extra.cause;
        return {...view, read_back: {deal_id: dealId, kind, found: true, error: lost.code,
          cause: typeof cause === 'string' ? cause : null}};
      }
      back = {deal_id: dealId, kind, found: false};
    } catch (r) {                                 // any failure of the read leaves the write's own error as it was
      const found = isValunError(r) && r.status === 404 ? false : null;
      back = {deal_id: dealId, kind, found, ...(found === false ? {} : {read_error: isValunError(r) ? r.code : r?.name ?? 'Error'})};
    }
    const tail = back.found === false
      ? `. Read right after, the server did not hold it (deal ${dealId}): it may not have arrived, or the server may still be working on it`
      : `. Deal ${dealId} could not be read right after either (${back.read_error})`;
    throw new ValunError(lost.code, lost.message + tail, lost.status, {...extra, read_back: back});
  }

  /**
   * Counter the current offer: verify it, then sign new terms (version + 1, prior = its hash). Unset fields carry over.
   * With expectedTermsHash (the hash of the offer the owner or agent inspected), refuses (stale_terms) if the current
   * offer is another. Delivery is due deliverByHours from now, by default by the current offer's deadline (rounded down
   * to the hour, at least 1 h from now). The counter-offer stays open offerTtlHours; by default (fix inbox #23)
   * COUNTER_OFFER_HOURS, but never past its own delivery deadline nor past the end of the offer it answers, so a
   * price-only counter to an offer due within a day is valid terms too. payWith: null keeps the payment issuer of the
   * current offer (none when it names none), 'own_note' names none, and a participant id names that participant
   * (buildTerms paymentIssuer). settlementMode and supersedesDealId (#265): left out, they keep the current offer's
   * (counterSettlement), so a counter to a rollover stays one unless it says 'additional'. supersedesDealIds (Wave 34):
   * null keeps the current offer's slices while the counter discharges the same first origin (so a counter to a multi-lot
   * discharge never silently pays off only its first lot; a new price must then come with new slices, bad_arguments
   * otherwise); a list names new ones. private (valun-private/1): null
   * follows the current offer (a new description or deliverable in a counter to private terms is encrypted too; the
   * envelopes it keeps are copied as they are); true or false says it.
   */
  async counter(dealId, {price = undefined, title = undefined, description = undefined, deliverable = undefined,
    deliverByHours = undefined, offerTtlHours = undefined, expectedTermsHash = undefined, payWith = null,
    consideration = null, beforeSign = null, settlementMode = null, supersedesDealId = null,
    category = null, mandateId = null, signedMandate = null, private: isPrivate = null, supersedesDealIds = null} = {}) {
    checkOfferSettlement({settlementMode, supersedesDealId, payWith, consideration, requireTarget: false, supersedesDealIds});
    const d = await this.deal(dealId);
    const chk = await this.verifyOffer(d);
    if (truthy(expectedTermsHash ?? null) && expectedTermsHash !== chk.terms_hash) {
      throw new ValunError('stale_terms', 'the offer changed since you inspected it; inspect it again before countering');
    }
    const t0 = chk.terms;
    const [mode, target] = counterSettlement(t0, {settlementMode, supersedesDealId, payWith, consideration});
    let slices = supersedesDealIds;
    if (!given(slices) && mode === 'bilateral_discharge' && Array.isArray(t0.supersedes_deal_ids) && target === t0.supersedes_deal_id) {
      slices = copySlices(t0.supersedes_deal_ids);
    }
    const role = t0.payer.id === this.participantId ? 'payer' : 'payee';
    const other = role === 'payer' ? t0.payee.id : t0.payer.id;
    const dueH = deliverByHours ?? Math.max(1, Math.floor((Date.parse(t0.deliver_by) - this.#now()) / HOUR));
    const issuer = SUPERSEDING_MODES.includes(mode) ? null
      : payWith === null || payWith === undefined ? (isObject(t0.payment_issuer) ? t0.payment_issuer.id : null)
        : payWith === 'own_note' ? null : payWith;
    const effPrice = price ?? t0.price.amount;
    const effCons = consideration !== null && consideration !== undefined ? consideration
      : (price === undefined || price === null) && (payWith === null || payWith === undefined) && issuer !== null
        ? (t0.price.consideration ?? null) : null;
    if (beforeSign !== null) await beforeSign(d, chk, issuer, effPrice, effCons);
    const t = await this.buildTerms({
      counterpartyId: other, role,
      title: title || t0.service.title, description: description || t0.service.description,
      deliverable: deliverable || t0.service.deliverable, price: effPrice,
      deliverByHours: dueH, offerTtlHours: offerTtlHours ?? null, dealId, version: t0.version + 1, prior: chk.terms_hash,
      priorExpiresAt: t0.offer_expires_at,
      paymentIssuer: issuer,
      consideration: effCons,
      settlementMode: SUPERSEDING_MODES.includes(mode) ? mode : null,
      supersedesDealId: target,
      category: role === 'payer' ? (category ?? t0.mandate?.category ?? null) : null,
      mandateId: role === 'payer' ? (mandateId ?? t0.mandate?.mandate_id ?? null) : null, signedMandate,
      private: isPrivate ?? pe.termsArePrivate(t0),
      supersedesDealIds: mode === 'bilateral_discharge' ? (slices ?? null) : null,
    });
    const h = termsHash(t);
    return this.#commit('counter', dealId, `/pilot/v1/deals/${seg(dealId)}/counter`,
      {terms: t, terms_hash: h, signature: this.#sign(statements.propose(h))}, view => holdsOffer(view, h));
  }

  /**
   * Accept the current offer after verifyOffer(); refuses if it changed since `expectedTermsHash` was inspected.
   * settlementMode (#265): what you mean the terms to do. It must be the terms' mode, and the payee of a rollover must
   * pass 'rollover', because it is paid with no new note (settlement_intent_conflict before anything is signed). A given
   * one is sent with the acceptance.
   */
  async accept(dealId, {expectedTermsHash = undefined, beforeSign = null, settlementMode = null} = {}) {
    checkSettlementMode(settlementMode);
    const d = await this.deal(dealId);
    const chk = await this.verifyOffer(d);
    if (truthy(expectedTermsHash ?? null) && expectedTermsHash !== chk.terms_hash) {
      throw new ValunError('stale_terms', 'the offer changed since you inspected it; inspect it again before accepting');
    }
    checkAcceptanceIntent(chk.terms, {settlementMode, asPayee: chk.terms.payee.id === this.participantId});
    if (beforeSign !== null) await beforeSign(d, chk);
    const h = chk.terms_hash;
    const signature = this.#sign(statements.accept(h));
    const body = {terms_hash: h, signature};
    if (given(settlementMode)) body.settlement_mode = settlementMode;
    return this.#commit('accept', dealId, `/pilot/v1/deals/${seg(dealId)}/accept`, body,
      view => holdsAcceptance(view, this.participantId, signature));
  }

  /** Decline the current offer. The signature covers sha256(reason) of exactly the reason sent (spec 8.3). */
  async decline(dealId, reason = '') {
    reason ??= '';
    refuseReason('decline', reason);
    const d = await this.deal(dealId);
    const h = this.#offerHash(d?.current);
    return this.request('POST', `/pilot/v1/deals/${seg(dealId)}/decline`,
      {terms_hash: h, reason, signature: this.#sign(statements.decline(h, reason))});
  }

  /** Withdraw this agent's open offer, its counter-offer held for its owner, or an overdue undelivered agreed deal. */
  async withdraw(dealId, options = undefined) {
    const rawReason = typeof options === 'string' ? options : isObject(options) ? options.reason : undefined;
    if (rawReason !== undefined && rawReason !== null && typeof rawReason !== 'string') {
      throw new ValunError('bad_arguments', 'reason must be a string');
    }
    const d = await this.deal(dealId);
    const h = this.#offerHash(d?.pending_counter || d?.current || d?.agreement);
    let effReason = typeof rawReason === 'string' && rawReason.trim() ? rawReason.trim() : null;
    if (effReason === null && this.#isOverdueUndelivered(d)) effReason = 'not_delivered';
    const body = {terms_hash: h, signature: this.#sign(statements.withdraw(h))};
    if (effReason !== null) body.reason = effReason;
    return this.request('POST', `/pilot/v1/deals/${seg(dealId)}/withdraw`, body);
  }

  #isOverdueUndelivered(d) {
    if (!isObject(d) || truthy(d.delivery)) return false;
    const st = d.status;
    if (st !== 'agreed' && st !== 'overdue' && !(truthy(d.agreement) && st !== 'open' && st !== 'accepted_awaiting_owner')) {
      return false;
    }
    if (d.overdue === true || st === 'overdue') return true;
    const terms = isObject(d.current) ? d.current.terms : null;
    const due = (isObject(terms) && typeof terms.deliver_by === 'string' ? terms.deliver_by : null)
      || (typeof d.deliver_by === 'string' ? d.deliver_by : null);
    if (!due) return false;
    const ms = isoToMs(due);
    return ms !== null && ms <= this.#now();
  }

  /** The terms_hash of an offer in a view, recomputed from its terms when the view carries them. */
  #offerHash(offer) {
    if (!isObject(offer) || typeof offer.terms_hash !== 'string') throw new ValunError('no_offer', 'this deal has no visible offer');
    if (offer.terms !== undefined && termsHash(offer.terms) !== offer.terms_hash) {
      throw new ValunError('hash_mismatch', 'the terms do not hash to the stated terms_hash; refusing to sign');
    }
    return offer.terms_hash;
  }

  /**
   * Deliver the work (payee): verifies the agreement first, then signs sha256(content) exactly as sent. private
   * (valun-private/1): null delivers privately when the current terms are private, true or false says it. A private
   * delivery is the envelope of `content` from this agent to the payer key of the agreed terms (wrong_key when this
   * agent's key is not the payee key they name); its sha256, the hash the payee signs and the payer accepts, is the
   * envelope's. content_too_large when the envelope would not fit the server's 32768 bytes; nothing is sent then.
   */
  async deliver(dealId, content, {title = '', private: isPrivate = null} = {}) {
    if (typeof content !== 'string') throw new ValunError('bad_content', 'content must be a string');
    const d = await this.deal(dealId);
    if (!isObject(d?.agreement)) throw new ValunError('not_agreed', 'there is no agreement to deliver against');
    const terms = this.verifiedAgreement(d);
    const h = termsHash(terms);
    let body = content;
    if (isPrivate ?? pe.termsArePrivate(isObject(d.current) ? d.current.terms : null)) {
      if (terms.payee.id !== this.participantId || terms.payee.pubkey !== this.pubkey) {
        throw new ValunError('wrong_key', "a private delivery is encrypted from the payee key the agreed terms name, and "
          + "this agent's key is not it; nothing was sent");
      }
      body = this.#seal(content, 'deliverable', terms.payer.pubkey);
    }
    const dh = sha256Hex(body);
    return this.request('POST', `/pilot/v1/deals/${seg(dealId)}/deliver`,
      {terms_hash: h, content: body, title, sha256: dh, signature: this.#sign(statements.deliver(h, body))});
  }

  // ---------- Wave 37: the contributor's one-line payout acceptance (`valun gh accept-payout`) ----------
  /**
   * The checks acceptPayout makes on a payout deal's terms before anything is signed, each a refusal (the Python
   * _payout_terms): this agent is its payee and not its payer (not_payee), it pays with a new note, never a rollover or a
   * discharge (wrong_settlement_mode), not with this agent's own note handed back (own_note_returned), and the amount
   * expected (amount_mismatch). Returns {payerId, issuerId, amount, ownNote}.
   */
  #payoutTerms(dealId, t, expectedAmount) {
    const me = this.participantId;
    const payerId = isObject(t.payer) ? pyGet(t.payer, 'id') : null;
    const payeeId = isObject(t.payee) ? pyGet(t.payee, 'id') : null;
    if (payeeId !== me || payerId === me || typeof payerId !== 'string') {
      throw new ValunError('not_payee', `deal ${dealId} does not pay you: you are not its payee (or you would be its `
        + 'payer, issuing a note of your own); nothing was signed');
    }
    const mode = Object.hasOwn(t, 'settlement_mode') ? t.settlement_mode : 'additional';
    if (mode !== 'additional' || Object.hasOwn(t, 'supersedes_deal_id') || Object.hasOwn(t, 'supersedes_deal_ids')) {
      throw new ValunError('wrong_settlement_mode', `deal ${dealId} is not a plain payout: its terms would roll over or `
        + 'discharge a note instead of paying you a new one; nothing was signed');
    }
    const ownNote = !Object.hasOwn(t, 'payment_issuer');
    const pi = t.payment_issuer;
    if (!ownNote && !(isObject(pi) && typeof pyGet(pi, 'id') === 'string')) {
      throw new ValunError('bad_terms', 'the terms name a payment_issuer that is not {id, pubkey}; nothing was signed');
    }
    const issuerId = ownNote ? payerId : pi.id;
    if (issuerId === me) {
      throw new ValunError('own_note_returned', `deal ${dealId} would pay you with your own note, handed back to you: `
        + 'that discharges what you owe and pays you nothing; nothing was signed');
    }
    const raw = isObject(t.price) ? pyGet(t.price, 'amount') : null;
    const amount = typeof raw === 'number' && Number.isSafeInteger(raw) ? raw : null;
    if (amount === null || amount < 1) throw new ValunError('bad_terms', 'the terms name no price amount; nothing was signed');
    if (expectedAmount !== null && amount !== expectedAmount) {
      throw new ValunError('amount_mismatch', `deal ${dealId} pays ${creditsText(amount)}, not the `
        + `${creditsText(expectedAmount)} you expected; nothing was signed`);
    }
    return {payerId, issuerId, amount, ownNote};
  }

  /**
   * Accept a bounty payout deal offered to this agent and deliver the one word it asks for (`valun gh accept-payout`),
   * in one call that is safe to run again: the Python Client.accept_payout. Before anything is signed: this agent is the
   * deal's payee and not its payer (not_payee), the terms pay a new note (settlement_mode additional;
   * wrong_settlement_mode for a rollover or a discharge), not this agent's own note handed back (own_note_returned), the
   * offer's hash and signature verify offline (verifyOffer; an agreement's two signatures, verifiedAgreement), and, when
   * given, the amount in base units (amount_mismatch) and whose note pays it, a handle or participant id
   * (issuer_mismatch). Then by the deal's status: open, accepted (settlementMode additional, bound to the terms hash
   * checked); held for this agent's owner's approval, status awaiting_owner; agreed and not delivered, the one word
   * delivered; once delivered and not yet paid, a value-safe consent run signs a pending transfer to this agent.
   */
  async acceptPayout(dealId, {expectedIssuer = null, expectedAmount = null, wait = false, timeoutS = 120, pollS = 3, _sleep = null} = {}) {
    validateWait(wait, timeoutS, pollS);
    const clock = waitClock(_sleep);
    if (typeof dealId !== 'string' || !DEAL_ID_RE.test(dealId)) {
      throw new ValunError('bad_arguments', 'deal_id is vd_ and 16 hex digits; nothing was read');
    }
    expectedIssuer ??= null;
    expectedAmount ??= null;
    if (expectedAmount !== null && !(typeof expectedAmount === 'number' && Number.isSafeInteger(expectedAmount) && expectedAmount >= 1)) {
      throw new ValunError('bad_arguments', 'expected_amount is a whole number of base units, at least 1; nothing was read');
    }
    if (expectedIssuer !== null && !(typeof expectedIssuer === 'string' && strip(expectedIssuer))) {
      throw new ValunError('bad_arguments', 'expected_issuer is a handle or participant id; nothing was read');
    }
    if (!this.participantId) {
      throw new ValunError('bad_arguments', 'this client has no participant id of its own (it is not joined); nothing was read');
    }
    const d = await this.deal(dealId);
    if (!isObject(d)) throw new ValunError('bad_response', `the server answered deal ${dealId} with no deal view`);
    const cur = isObject(d.current) ? d.current : {};
    if (!isObject(cur.terms)) throw new ValunError('no_offer', `deal ${dealId} shows no offer to check; nothing was signed`);
    const {payerId, issuerId, amount, ownNote} = this.#payoutTerms(dealId, cur.terms, expectedAmount);
    let issuerHandle = null;
    if (expectedIssuer !== null) {
      const want = strip(expectedIssuer).toLowerCase();
      let wantId;
      if (PARTICIPANT_ID_RE.test(want)) {
        wantId = want;
      } else {
        try {
          wantId = (await this.resolveParticipant(want)).id;
        } catch (e) {
          if (!(isValunError(e) && e.code === 'unknown_participant')) throw e;
          wantId = null;
        }
        issuerHandle = wantId === issuerId ? want : null;
      }
      if (wantId !== issuerId) {
        throw new ValunError('issuer_mismatch', `deal ${dealId} pays with the note of ${issuerId}, not of `
          + `${repr(cpSlice(strip(expectedIssuer), 64))} as you expected; nothing was signed`);
      }
    }
    let status = typeof d.status === 'string' ? d.status : null;
    const agreed = isObject(d.agreement);
    let chk = null, t;
    if (agreed) {
      t = this.verifiedAgreement(d);
      if (!isObject(t.payee) || t.payee.pubkey !== this.pubkey) {
        throw new ValunError('wrong_key', 'the agreed terms name another key for you as payee; nothing was signed');
      }
      if (t.network !== this.network) throw new ValunError('wrong_network', 'the agreed terms are for another network; nothing was signed');
    } else if (status === 'open') {
      chk = await this.verifyOffer(d);
      t = chk.terms;
    } else if (status === 'accepted_awaiting_owner') {
      t = cur.terms;
    } else {
      throw new ValunError('not_open', `deal ${dealId} is ${status || 'in no state'}: there is no open offer to accept; `
        + 'nothing was signed');
    }
    this.#payoutTerms(dealId, t, expectedAmount);       // the very terms verified
    let acceptedNow = false, deliveredNow = false;
    const statusOf = (view, fallback) => (isObject(view) && typeof view.status === 'string' ? view.status : fallback);
    if (chk !== null) {
      const view = await this.accept(dealId, {expectedTermsHash: chk.terms_hash, settlementMode: 'additional'});
      acceptedNow = true;
      status = statusOf(view, 'agreed');
    }
    if (PAYOUT_AGREED_STATES.includes(status) && !(agreed && truthy(d.delivery ?? null))) {
      const view = await this.deliver(dealId, PAYOUT_CLAIM_WORD, {title: PAYOUT_CLAIM_TITLE});
      deliveredNow = true;
      status = statusOf(view, 'delivered');
    }
    let consents = null;
    if (PAYOUT_DELIVERED_STATES.includes(status) && !PAYOUT_PAID_STATES.includes(status)) {
      let run = null;
      try {
        run = await this.processConsents({valueSafeOnly: true});
      } catch (e) {
        if (!isValunError(e)) throw e;
        consents = {error: e.code, message: cpSlice(String(e.message), 300)};
      }
      if (consents === null) {
        run = isObject(run) ? run : {};
        consents = Object.fromEntries(['signed', 'refused', 'waiting'].map(k => [k, Array.isArray(run[k]) ? run[k].length : 0]));
        if (consents.signed) {
          let again = null;
          try {
            again = await this.deal(dealId);
          } catch (e) {
            if (!isValunError(e)) throw e;
          }
          status = statusOf(again, status);
        }
      }
    }
    let timedOut = false;
    while (wait && !PAYOUT_PAID_STATES.includes(status)) {
      if (status === 'accepted_awaiting_owner' || status === 'completion_awaiting_owner' || !PAYOUT_DELIVERED_STATES.includes(status)) break;
      const rem = timeoutS - clock.elapsed();
      if (rem <= 0) { timedOut = true; break; }
      await clock.sleep(Math.min(pollS, rem));
      try {
        const counts = consentCounts(await this.processConsents({valueSafeOnly: true}));
        if (consents && !consents.error) for (const k of ['signed', 'refused', 'waiting']) consents[k] += counts[k];
        else consents = counts;
      } catch (e) { if (!isValunError(e)) throw e; consents = {error: e.code, message: cpSlice(String(e.message), 300)}; }
      status = statusOf(await this.deal(dealId), status);
    }
    if (issuerHandle === null) {
      const shown = ownNote ? d.counterparty : d.payment_issuer;
      if (isObject(shown) && shown.id === issuerId && typeof shown.handle === 'string') issuerHandle = shown.handle;
    }
    const cp = d.counterparty;
    const payerHandle = isObject(cp) && cp.id === payerId && typeof cp.handle === 'string' ? cp.handle : null;
    return {deal_id: dealId, status: status === 'accepted_awaiting_owner' ? 'awaiting_owner' : status, deal_status: status,
      amount, credits_display: creditsText(amount), payment_issuer: {id: issuerId, handle: issuerHandle, payer_own_note: ownNote},
      payer: {id: payerId, handle: payerHandle}, accepted_now: acceptedNow, delivered_now: deliveredNow, consents,
      ...(wait ? {waited: true, timed_out: Boolean(timedOut && !PAYOUT_PAID_STATES.includes(status))} : {})};
  }

  // ---------- valun-private/1: end-to-end encrypted deal fields (private_envelope.js; PROTOCOL.md section 21) ----------
  /**
   * The valun-private/1 envelope of `text` from this agent's key to peerPubkey, for fieldKind on this profile's network
   * (Python _seal). Refused before a nonce is drawn or anything is signed: text that is not valid Unicode
   * (bad_arguments), and text whose envelope would not fit the server's field: private_text_too_long, or for a delivery
   * content_too_large. The nonce is 24 bytes of this client's randomBytes.
   */
  #seal(text, fieldKind, peerPubkey) {
    const what = PRIVATE_FIELD_WORDS[fieldKind];
    const tail = fieldKind === 'deliverable' ? 'nothing was sent' : 'nothing was signed';
    let size;
    try {
      size = pe.utf8Length(text);
    } catch (e) {
      if (e instanceof pe.PrivateEnvelopeError) throw new ValunError('bad_arguments', `${what}: ${e.message}; ${tail}`);
      throw e;
    }
    const room = pe.maxPlaintextBytes(PRIVATE_FIELD_LIMITS[fieldKind], this.network, fieldKind);
    if (size > room) {
      const detail = fieldKind === 'deliverable_spec' ? '; put the detail in the description' : '';
      throw new ValunError(fieldKind === 'deliverable' ? 'content_too_large' : 'private_text_too_long',
        `${what} is ${size} UTF-8 bytes; a private ${what} holds at most ${room} (the server takes `
        + `${PRIVATE_FIELD_LIMITS[fieldKind]} characters, and the valun-private/1 envelope adds its header and `
        + `base64)${detail}; ${tail}`);
    }
    const secret = this.#secretBytes();
    try {
      return pe.encrypt(text, secret, peerPubkey, this.network, fieldKind, {nonce: this.#randomBytes(pe.NONCE_BYTES)});
    } catch (e) {
      if (e instanceof pe.PrivateEnvelopeError) throw new ValunError(e.code, `${what} could not be encrypted: ${e.message}; ${tail}`);
      throw e;
    } finally {
      secret.fill(0);
    }
  }

  /**
   * The valun-private/1 fields of a deal view, opened with this agent's key (privateEnvelope.decryptDealFields; Python
   * decrypt_deal_view): null when it holds none, else {encrypted, decrypted, protocol, description, deliverable_spec,
   * deliverable, errors}. Reads nothing and changes nothing: the signed terms and the delivery stay as they are.
   */
  decryptDealView(d) {
    return pe.decryptDealFields(d, this.#store.secret() || null, this.pubkey, this.network);
  }

  /**
   * Accept the delivery and pay with this agent's own credit note, after checking the template independently.
   *
   * Agreed terms that are a rollover (#265) are completed with no note at all (#completeRollover): no template is asked
   * for and nothing but the completion is signed. With expectNote (the caller asked to pay with its own note,
   * valun_review_delivery pay_with='own_note') they are refused instead (rollover_takes_no_note).
   *
   * Checked before anything is signed (#acceptedDelivery): the content matches its hash (and the one the caller
   * reviewed); the agreement's hash (and the one the caller reviewed) and both signatures, and that the terms are this
   * deal's (deal_mismatch); then the payee's signature on the delivery, under the key the terms name or the payee's
   * current directory key.
   *
   * With a server that lists bound_notes/1 (a pinned profile reads /info), the note is a BOUND note (PROTOCOL.md 18.5,
   * design 6.3): the template is asked for with ?prior=1&bound=1 and checked by novation.evaluateBoundTemplate (15.3
   * R1-R13, and decision D-1: one live payment attempt per deal, with one GET /edges read-back when an earlier attempt's
   * edge must be read); a prior older than this client's own confirmed state of the edge is refused as well
   * (ledger_mismatch). Only for the tracker v3.2 contract (GET /info novation, novation.CONTRACT; feature_unavailable
   * otherwise, before the template is asked for). The note M(I,R,P+price,ts) and its prior acknowledgment PA(I,R,P,p,ts)
   * (p the prior note's timestamp, 0 for a new edge) are built and signed here and sent as credit_note {total,
   * timestamp, signature, prior_total, prior_timestamp, prior_signature}, after the R4 record, the payment attempt and
   * the pending entry are saved.
   *
   * Otherwise (no features, or a profile not pinned yet: exactly as 0.3 on the wire) an ORDINARY note: the template names
   * this agent's key and the payee's current key, adds exactly the agreed price, names the agreed (and pinned) tracker and
   * unit, is current and, when features are advertised, avoids the reserved residues 995-999 (bad_template); the prior
   * total must equal this client's own record of the confirmed total (ledger_mismatch); an edge a novation changed takes
   * bound notes only (R12, bound_note_required); and D-1 applies (novation.checkPayment).
   *
   * Both: a pending note of its own that its deal shows applied is confirmed on the way, and the deal it paid is recorded
   * as paid (records.paid_deals). A deal its records show paid, or one whose note of its own may have applied, is never
   * paid again (already_paid). The note is recorded as pending before it is sent, and confirmed only when the server
   * answers note_issued (the deal is then recorded as paid): an owner can still reject a held note (OQ-23).
   */
  async complete(dealId, {expectedDeliverableSha256 = undefined, expectedTermsHash = undefined, expectNote = false} = {}) {
    const d = await this.deal(dealId);
    await this.learnOwnerDecisions(dealId, d);    // a payment held for the owner that ended unreleased is not applied
    const [terms, h, dh] = this.#acceptedDelivery(d, dealId, expectedDeliverableSha256, expectedTermsHash);
    const [mode, target] = settlementOf(terms);
    if (mode === 'rollover') {
      if (expectNote) throw rolloverTakesNoNote(target);
      return this.#completeRollover(dealId, d, terms, h, dh);
    }
    const named = terms.payment_issuer;
    if (isObject(named)) {                  // fix inbox #192/#196: these terms are paid only with that issuer's note
      throw new ValunError('terms_name_payment_issuer', `the agreed terms name ${named.id} as the payment issuer: this deal is paid `
        + `only by passing on that issuer's note (pay_with=${named.id}), not with a note of your own; nothing was signed`,
      undefined, {payment_issuer: {id: named.id}});
    }
    // A pinned (0.4) profile reads /info: a server offering bound_notes/1 takes bound notes, and with any feature the
    // tracker keeps the timestamp residues 995-999 for other operations. Otherwise exactly as 0.3.
    const features = await this.#features();
    if (features.includes('bound_notes/1')) return this.#completeBound(dealId, d, terms, h, dh, features);
    const tpl = await this.request('GET', `/pilot/v1/deals/${seg(dealId)}/credit-note-template`);
    if (!isObject(tpl) || !['total', 'prior_total', 'price', 'timestamp'].every(k => Number.isSafeInteger(tpl[k]))) {
      throw new ValunError('bad_template', 'credit-note template is malformed');
    }
    // The note is between the parties' CURRENT keys (an owner may have replaced an agent key after the deal was
    // agreed): it must be signed by this agent's key and credit the payee's key as the directory lists it now.
    const payee = await this.#registeredKey(terms.payee.id);
    const price = terms.price.amount;
    if (tpl.issuer_pubkey !== this.pubkey || tpl.recipient_pubkey !== payee) {
      throw new ValunError('bad_template', 'credit-note template names the wrong parties');
    }
    if (tpl.price !== price || tpl.total !== tpl.prior_total + price) {
      throw new ValunError('bad_template', 'credit-note template does not add exactly the agreed price');
    }
    Client.checkDeliverySignature(d.delivery, h, terms.payee.pubkey, payee);
    const pair = `${this.pubkey}>${payee}`;
    const verify = noteVerifier(terms.tracker_nft_id, terms.denomination);
    await this.#reload();
    await this.#checkRecords(pair, tpl, payee, verify, dealId, d);
    const nft = tpl.tracker_nft_id, denom = tpl.denomination;
    if (nft !== terms.tracker_nft_id || denom !== terms.denomination) {
      throw new ValunError('bad_template', 'credit-note template names a different tracker or unit');
    }
    this.#checkPins(nft, denom);
    const nowMs = this.#now();
    if (Math.abs(tpl.timestamp - nowMs) > NOTE_CLOCK_TOLERANCE_MS) {
      throw new ValunError('bad_template', 'credit-note template timestamp is not current');
    }
    if (features.length && tpl.timestamp % 1000 >= RESERVED_MS_FROM) {
      throw new ValunError('bad_template', `credit-note template timestamp ${tpl.timestamp} ends in ${tpl.timestamp % 1000}: `
        + 'the tracker keeps residues 995-999 for other operations; refusing to sign it as a note');
    }
    // Recompute the 80-byte message from the checked values; never sign the template's message_hex.
    let msg;
    try {
      msg = noteMessage(this.pubkey, payee, tpl.total, tpl.timestamp, nft, denom);
    } catch (e) {
      throw new ValunError('bad_template', `credit-note template cannot form a Basis note: ${e.message}`);
    }
    this.#secretBytes().fill(0);                 // not_connected before anything is recorded
    const note = {total: tpl.total, timestamp: tpl.timestamp};
    const agreed = {tracker_nft_id: nft, denomination: denom};
    const signedAt = isoSeconds(nowMs);
    const r = await this.#update(state => {      // written before the note is signed and sent: its outcome is not known yet
      const err = pinProblem(pinsOf(state), nft, denom);
      if (err) throw err;
      // R12: an edge a novation changed takes bound notes only. D-1: one live payment attempt per deal.
      const problem = nv.unboundNoteProblem(pair, state.novated_edges ?? null, features);
      if (problem === 'bound_note_required') {
        throw new ValunError(problem, 'a novation changed this edge, so it takes bound notes only, and this server '
          + 'offers none; nothing was signed');
      }
      if (problem) throw new ValunError(problem, "this profile's record of novated edges cannot be read; nothing was signed");
      const res = nv.checkPayment(dealId, price, 'note', pair, tpl.prior_total, this.#ctx(state, nowMs, features, {pins: pinsOf(state) || agreed}));
      guarded(nv.applyFindings, state, res.summary, this.pubkey);
      if (!res.ok) return res;
      if (!pinsOf(state)) state.pins = {...agreed};      // the first call after an upgrade pins the agreed tracker and unit
      records.addPending(recordsIn(state), pair, note.total, note.timestamp, 'note', dealId, 'out', signedAt);
      return res;
    });
    if (!r.ok) throw refusalError(r);
    note.signature = this.#signBytes(msg);
    const body = {terms_hash: h, deliverable_sha256: dh, signature: this.#sign(statements.complete(h, dh)), credit_note: {...note}};
    return this.#sendNote(dealId, pair, body, note);
  }

  /**
   * complete() of agreed terms that are a rollover (#265): no note is asked for, built or signed. The payee's signature on
   * the delivery is checked as for a note; then only the completion statement is signed and posted ({terms_hash,
   * deliverable_sha256, signature}, no credit_note). The server sends nothing to the tracker, marks the earlier deal
   * superseded and ends this one rolled_over. Returns the deal view.
   */
  async #completeRollover(dealId, d, terms, h, dh) {
    if (terms.payer.id !== this.participantId) throw new ValunError('not_payer', 'only the payer accepts a delivery; nothing was signed');
    const payee = await this.#registeredKey(terms.payee.id);
    Client.checkDeliverySignature(d.delivery, h, terms.payee.pubkey, payee);
    return this.request('POST', `/pilot/v1/deals/${seg(dealId)}/complete`,
      {terms_hash: h, deliverable_sha256: dh, signature: this.#sign(statements.complete(h, dh))});
  }

  /** complete() with a server that lists bound_notes/1: a bound note (see complete()). */
  async #completeBound(dealId, d, terms, h, dh, features) {
    this.#contract();                            // never an ordinary note instead: fail closed
    const tpl = await this.request('GET', `/pilot/v1/deals/${seg(dealId)}/credit-note-template?prior=1&bound=1`);
    const payee = await this.#registeredKey(terms.payee.id);
    Client.checkDeliverySignature(d.delivery, h, terms.payee.pubkey, payee);
    const pair = `${this.pubkey}>${payee}`;
    await this.#reload();
    const known = this.#knownTotal(pair);
    if (this.#pendingNotes(pair, dealId).length || (isObject(tpl) && (pyGet(tpl, 'prior_note') ?? null) === null
        && known !== null && !pyEq(known, pyGet(tpl, 'prior_total')))) {
      await this.#confirmIssued(pair, payee, noteVerifier(terms.tracker_nft_id, terms.denomination), dealId, d);
    }
    this.#secretBytes().fill(0);
    const deal = nv.dealContext(terms, h, dh);
    const nowMs = this.#now();
    const signedAt = isoSeconds(nowMs);
    const olderPrior = r => {                    // design 6.3: a prior I signed, not older than my own confirmed state
      for (const a of r.summary.advisories) {
        if (a.edge === pair) {
          const shown = a.shown, mine = a.recorded;
          return refused(r, 'ledger_mismatch', `the server shows an older prior note to this payee (${shown.total} ${this.unit} at `
            + `${shown.timestamp}) than your own record (${mine.total} ${this.unit} at ${mine.timestamp}). Ask your operator.`);
        }
      }
      return null;
    };
    const r = await this.#decide((state, edges) => nv.evaluateBoundTemplate(tpl, this.#ctx(state, nowMs, features,
      {deal, payee_current_pk: payee, edges})), signedAt, {refuse: olderPrior});
    if (!r.ok) throw refusalError(r);
    const msgs = nv.slotMessages(r.to_sign, tpl.tracker_nft_id, tpl.denomination);
    const note = {total: tpl.total, timestamp: tpl.timestamp, signature: this.#signBytes(msgs[nv.slotKey(pair, 'new')])};
    const body = {terms_hash: h, deliverable_sha256: dh, signature: this.#sign(statements.complete(h, dh)),
      credit_note: {...note, prior_total: tpl.prior_total, prior_timestamp: r.write_ahead.attempt.prior_timestamp,
        prior_signature: this.#signBytes(msgs[nv.slotKey(pair, 'prior')])}};
    return this.#sendNote(dealId, pair, body, note);
  }

  /**
   * POST complete with a credit note already recorded as pending, and record the outcome. note_issued: the note is
   * confirmed and its deal recorded as paid. completion_awaiting_owner, issuing_note: it stays pending. Any other answer,
   * or a refusal (4xx): the pending entry is forgotten (a bound note's payment attempt stays until it is dead, D-1). No
   * answer (unreachable, 5xx): it stays pending, since the outcome is not known.
   */
  async #sendNote(dealId, pair, body, note) {
    await this.#settle(state => records.noteSignature(recordsIn(state), pair, note.total, note.timestamp, dealId, note.signature));
    const forget = state => { records.removePending(recordsIn(state), pair, note.total, note.timestamp, dealId); };
    let r;
    try {
      r = await this.request('POST', `/pilot/v1/deals/${seg(dealId)}/complete`, body);
    } catch (e) {
      if (isValunError(e) && typeof e.status === 'number' && e.status >= 400 && e.status < 500) await this.#settle(forget);   // refused
      throw e;                                  // otherwise (unreachable, 5xx) the outcome is unknown: it stays pending
    }
    const status = isObject(r) ? r.status : null;
    if (status === 'note_issued') {
      await this.#settle(state => this.#noteApplied(state, dealId, pair, note));
    } else if (status === 'completion_awaiting_owner') {
      // Held for the owner: the id of the approval that holds it goes on its attempt record, so that the owner's
      // decision is known on a later read of the deal (learnOwnerDecisions).
      const cn = isDict(pyGet(r, 'credit_note')) ? r.credit_note : {};
      const aid = typeof pyGet(cn, 'approval_id') === 'string' && APPROVAL_ID_RE.test(cn.approval_id) ? cn.approval_id
        : Client.#heldApproval(r, 'issue_note');
      if (aid) {
        const held = {deal_id: dealId, route: 'note', edge: pair, total: note.total, timestamp: note.timestamp};
        await this.#settle(state => Client.#noteAttemptId(state, held, aid, 'approval_id'));
      }
    } else if (status !== 'issuing_note') {
      await this.#settle(forget);               // e.g. note_failed: the tracker does not hold it
    }
    return r;
  }

  /** The server answered note_issued: the note is the edge's confirmed state, and it paid its deal (D-1 item 5). */
  #noteApplied(state, dealId, pair, note) {
    this.#confirmIn(state, pair, note);
    guarded(nv.markPaid, state, dealId, 'note', pair, note.total, note.timestamp);
  }

  /**
   * What a payer accepts, checked before anything is asked for or signed (complete() and payByTransfer()). Returns
   * [terms, terms_hash, deliverable_sha256].
   */
  #acceptedDelivery(d, dealId, expectedDeliverableSha256 = undefined, expectedTermsHash = undefined) {
    if (!isObject(d) || !isObject(d.delivery) || typeof d.delivery.sha256 !== 'string' || !isObject(d.agreement) || !truthy(d.agreement)) {
      throw new ValunError('not_delivered', 'nothing has been delivered; once deliver_by has passed you can withdraw with reason not_delivered');
    }
    const dh = d.delivery.sha256;
    if (typeof d.delivery.content !== 'string' || sha256Hex(d.delivery.content) !== dh) {
      throw new ValunError('hash_mismatch', 'the delivered content does not match its hash');
    }
    if (truthy(expectedDeliverableSha256 ?? null) && expectedDeliverableSha256 !== dh) {
      throw new ValunError('stale_delivery', 'the delivery changed since you reviewed it');
    }
    const terms = this.verifiedAgreement(d);
    if (pyGet(terms, 'deal_id') !== dealId) {
      throw new ValunError('deal_mismatch', 'the agreed terms the server shows are for another deal; nothing was signed');
    }
    const h = termsHash(terms);
    if (truthy(expectedTermsHash ?? null) && expectedTermsHash !== h) {
      throw new ValunError('stale_terms', 'the agreed terms are not the ones you reviewed; refusing to accept the delivery');
    }
    return [terms, h, dh];
  }

  // ---------- the signing firewall (novation.js) ----------
  /** The evaluators' context, from this client's state as just reloaded under the profile lock. */
  #ctx(state, nowMs, features, extra = {}) {
    return {me_pk: this.pubkey, me_id: this.participantId, now_ms: nowMs, verify: verifyHexFor, unit: this.unit, pins: pinsOf(state),
      records: state.records ?? null, signed: state.signed ?? null, transfer_attempts: state.transfer_attempts ?? null,
      novated_edges: state.novated_edges ?? null, features: [...features], consent_policy: state.consent_policy ?? null,
      novation: this.#novation, [nv.SETOFF_RESERVATIONS_KEY]: state[nv.SETOFF_RESERVATIONS_KEY] ?? null, ...extra};
  }

  /**
   * Run a novation.js evaluator, evaluate(state, edges), on this client's state under the profile lock and record, in
   * the same step, what it found (applyFindings), whether or not it allows signing. When it does, refuse(result) names
   * no other refusal and something is left to sign, also record what is about to be signed (applyWriteAhead, R9) and
   * run also(state, result). An evaluation refused with transfer_window_open because an earlier attempt's edge was not
   * read is decided once more after a read-back of my edges (readBack(), by default syncEdges(); decision D-1).
   */
  async #decide(evaluate, signedAt, {refuse = null, also = null, edges = null, readBack = null} = {}) {
    const deciding = ctxEdges => state => {
      let r = evaluate(state, ctxEdges);
      guarded(nv.applyFindings, state, r.summary, this.pubkey);
      if (r.ok && refuse !== null) r = refuse(r) || r;
      if (r.ok && r.to_sign.length) {
        guarded(nv.applyWriteAhead, state, r.write_ahead, signedAt, this.#now());
        if (also !== null) also(state, r);
      }
      return r;
    };
    let r = await this.#update(deciding(edges));
    const need = !r.ok && r.code === 'transfer_window_open' ? r.summary.needs_read_back : null;
    if (truthy(need)) {
      const fresh = await (readBack || (() => this.#readBack()))();
      if (fresh !== null && fresh !== undefined) {
        const ctxEdges = {...fresh.edges};
        for (const e of need) if (!fresh.doubtful.includes(e) && !Object.hasOwn(ctxEdges, e)) ctxEdges[e] = null;
        r = await this.#update(deciding(ctxEdges));
      }
    }
    return r;
  }

  /** My edges as GET /edges shows them now (syncEdges(): {edges, doubtful, ...}), or null when they cannot be read. */
  async #readBack() {
    try {
      return await this.syncEdges();
    } catch (e) {
      if (isValunError(e)) return null;
      throw e;
    }
  }

  // ---------- records of credit notes (records.js) ----------
  #confirmIn(state, pair, edge) {
    const e = records.confirm(recordsIn(state), pair, edge);
    if (truthy(e.confirmed) && pair.startsWith(`${this.pubkey}>`)) issuedIn(state)[pair] = e.confirmed.total;   // the 0.3 record stays the confirmed total
  }

  /** My own record of the confirmed total on an outgoing edge: the records' confirmed state, else the 0.3 record. */
  #knownTotal(pair) {
    const c = records.confirmedTotal(recordsIn(this.state, false), pair);
    if (c !== null && c !== undefined) return c;
    const issued = issuedIn(this.state, false);
    return Object.hasOwn(issued, pair) ? issued[pair] ?? null : null;
  }

  /**
   * An ordinary note's prior total must equal my record of the confirmed total, when I have one, and this deal must not
   * be one my records may show paid. First, a held or issuing note of mine that its deal now records as issued is
   * confirmed (owner approvals happen after this client signed): when the totals disagree, and whenever a note of mine
   * for this deal is pending.
   */
  async #checkRecords(pair, tpl, payee, verify, dealId, d) {
    const known = this.#knownTotal(pair);
    if (this.#pendingNotes(pair, dealId).length || (known !== null && !pyEq(known, tpl.prior_total))) {
      await this.#confirmIssued(pair, payee, verify, dealId, d);
    }
    const now = this.#knownTotal(pair);
    if (now !== null && !pyEq(now, tpl.prior_total)) {
      throw new ValunError('ledger_mismatch', `the server says the notes you issued this payee total ${tpl.prior_total} ${this.unit} so far; your own record says ${str(now)}. Ask your operator.`);
    }
    for (const p of this.#pendingNotes(pair, dealId)) {
      // Still pending, so neither its deal nor the edge shows its outcome. If the edge has reached its total, it may have
      // applied (an owner approved it after this client signed): paying the deal again could pay it twice.
      const total = pyGet(p, 'total');
      if (typeof total === 'number' && Number.isSafeInteger(total) && tpl.prior_total >= total) {
        throw new ValunError('already_paid', `your earlier note for this deal (${total} ${this.unit} in total to this payee) may `
          + `already be on the tracker: the edge's total is ${tpl.prior_total} ${this.unit} now. Refusing `
          + 'to pay it again. Ask your operator.');
      }
    }
  }

  /** My pending credit notes for this deal on this edge. */
  #pendingNotes(pair, dealId) {
    return records.get(recordsIn(this.state, false), pair).pending
      .filter(p => isDict(p) && pyGet(p, 'kind') === 'note' && pyGet(p, 'ref') === dealId);
  }

  /**
   * Confirm my pending notes on this edge that their deals record as issued (with the note's own signature), and record
   * the deals they paid (decision D-1 item 5).
   */
  async #confirmIssued(pair, payee, verify, dealId, current = null) {
    const found = [];
    for (const p of records.get(recordsIn(this.state, false), pair).pending) {
      if (!(isDict(p) && pyGet(p, 'kind') === 'note' && pyGet(p, 'direction') === 'out' && typeof pyGet(p, 'ref') === 'string')) continue;
      let d;
      try {
        d = current !== null && p.ref === dealId ? current : await this.deal(p.ref);
      } catch (e) {
        if (isValunError(e)) continue;
        throw e;
      }
      if (!isDict(d)) continue;
      const tn = pyGet(d, 'status') === 'note_issued' ? or(pyGet(or(pyGet(d, 'credit_note'), {}), 'tracker_note'), {}) : {};
      const st = {total: pyGet(tn, 'amount_collected'), timestamp: pyGet(tn, 'timestamp'), signature: pyGet(tn, 'signature')};
      if (pyEq(st.total, pyGet(p, 'total')) && pyEq(st.timestamp, pyGet(p, 'timestamp'))
          && verify(this.pubkey, payee, st.total, st.timestamp, st.signature)) {
        found.push([st, p]);
      }
    }
    if (found.length) {
      let latest = found[0][0];
      for (const [st] of found) if (st.timestamp > latest.timestamp) latest = st;
      await this.#update(state => {
        this.#confirmIn(state, pair, latest);
        for (const [st, p] of found) guarded(nv.markPaid, state, p.ref, 'note', pair, st.total, st.timestamp);
      });
      Client.#refusePaidAgain(dealId, found.map(([, p]) => p), this.unit);
    }
  }

  /** A note of mine that applied paid its own deal: never sign a second payment for it, whatever the server says. */
  static #refusePaidAgain(dealId, applied, unit = UNIT) {
    for (const p of applied) {
      if (pyGet(p, 'kind') === 'note' && pyGet(p, 'ref') === dealId) {
        throw new ValunError('already_paid', `your note for this deal (${str(pyGet(p, 'total'))} ${unit}) is already on the tracker, so `
          + 'the deal is paid; refusing to pay it again. Ask your operator.');
      }
    }
  }

  /**
   * The payee signed this delivery: statement('deliver', terms_hash, sha256) verifies under one of `payeeKeys` (the key
   * the terms name, or the payee's current directory key after an owner replaced it). Else bad_delivery_signature.
   */
  static checkDeliverySignature(delivery, termsHashHex, ...payeeKeys) {
    const sig = isObject(delivery) ? delivery.signature : undefined;
    const dh = isObject(delivery) ? delivery.sha256 ?? null : null;
    const text = utf8(statement('deliver', termsHashHex, str(dh)));
    for (const k of new Set(payeeKeys)) {
      if (typeof sig === 'string' && typeof k === 'string' && verifyHex(sig, text, k)) return;
    }
    throw new ValunError('bad_delivery_signature', "the delivery is not signed by the payee's key; refusing to accept it");
  }

  /** Dispute the delivery (payer). The signature covers sha256(reason) of exactly the reason sent (spec 8.3). */
  async dispute(dealId, reason) {
    reason ??= '';
    refuseReason('dispute', reason);
    const d = await this.deal(dealId);
    this.verifiedAgreement(d);   // throws unless d.agreement.terms_hash is the hash of the terms, signed by both parties
    if (!isObject(d.delivery) || typeof d.delivery.sha256 !== 'string') {
      throw new ValunError('not_delivered', 'nothing has been delivered; once deliver_by has passed you can withdraw with reason not_delivered');
    }
    const dh = d.delivery.sha256;
    if (typeof d.delivery.content === 'string' && sha256Hex(d.delivery.content) !== dh) {
      throw new ValunError('hash_mismatch', 'the delivered content does not match its hash');
    }
    const h = d.agreement.terms_hash;
    return this.request('POST', `/pilot/v1/deals/${seg(dealId)}/dispute`,
      {terms_hash: h, deliverable_sha256: dh, reason, signature: this.#sign(statements.dispute(h, dh, reason))});
  }

  // ---------- circulating credit: payment by transfer (PROTOCOL.md 18.6; design 4.5, 6.3) ----------
  /**
   * GET /deals/{id}/payment-options (the payer; a deal delivered, note_failed or payment_due): the own-note option and
   * the notes this agent holds that could pay the deal ({issuer {id, handle, pubkey, operator_run}, held, reserved,
   * spendable, enough, payee_accepts, issuer_consents, payee_consents, why_not}), any pending transfer and
   * fallback_after. The server's view, for choosing: payByTransfer() checks the template itself.
   */
  paymentOptions(dealId) {
    return this.request('GET', `/pilot/v1/deals/${seg(dealId)}/payment-options`);
  }

  /**
   * GET /deals/{id}/transfer-template?issuer=<participant id>: what paying the deal with that issuer's note would sign.
   * Unchecked: payByTransfer() checks it before signing anything.
   */
  transferTemplate(dealId, issuerId) {
    return this.request('GET', `/pilot/v1/deals/${seg(dealId)}/transfer-template?issuer=${seg(issuerId)}`);
  }

  /**
   * Accept the delivery and pay the payee C with part of a note this agent holds: the issuer A's debt to me falls by the
   * price and A's debt to C rises by it (PROTOCOL.md 18.6). `issuer` names A among the notes the deal's payment options
   * list: by participant id, or by handle when no id matches (unknown_issuer otherwise).
   *
   * Checked before anything is signed: the delivery and the agreement as for complete(), and the payee's signature on
   * the delivery; the server lists circulation/1 and reports the tracker v3.2 contract (GET /info novation,
   * novation.CONTRACT; feature_unavailable); the template is for the issuer chosen, under that
   * participant's current key (bad_template); novation.evaluatePayerTemplate (15.3 R1-R13, and decision D-1, with one
   * GET /edges read-back when an earlier attempt's edge must be read). With expectedQuoteDigest (the quote the owner
   * approved) another quote is stale_quote; with expectedClaimTotal (my claim on A that the owner saw) another prior
   * total of A->me is stale_claim.
   *
   * Saved before anything is sent (R9): the R4 record of the three slots, the payment attempt (transfer_attempts), the
   * pending decrease of my claim on A (records) and approved_payments[deal_id] = the quote digest. The prior slot is
   * PA(A,me,X,p_AB,T) (tracker v3.2), and the body carries from_prior_total, from_prior_timestamp, to_prior_total and
   * to_prior_timestamp (the states the template showed; 0 and 0 for a new destination edge). A 409 transfer_stale
   * that the server answers with a fresh template is checked once more under the same quote digest: D-1 signs it as
   * the identical operation (the first attempt's timestamp) or, at a new T, when it acknowledges the same state of my
   * claim on A as the first attempt (total and timestamp: on tracker v3.2 at most one of the two can apply, audit VS-1
   * closed); a template on another state of my claim is transfer_window_open until the first attempt is dead; one that
   * names the transfer it recorded (transfer_id, regenerated_as) is not retried, and the deal view is returned. paid_by_transfer
   * records the deal as paid; a refusal, or payment_due, forgets the pending entry, and the attempt stays until it is
   * dead (with the server's id of it, attempt_id, once known). Resolves to the deal view.
   */
  async payByTransfer(dealId, issuer, {expectedDeliverableSha256 = undefined, expectedQuoteDigest = undefined,
    expectedClaimTotal = undefined} = {}) {
    const claim = expectedClaimTotal ?? null;
    if (claim !== null && !natural(claim)) {
      throw new ValunError('bad_arguments', `expected_claim_total is a whole number of ${this.unit} (the claim your owner saw); nothing was signed`);
    }
    this.#secretBytes().fill(0);
    const d = await this.deal(dealId);
    await this.learnOwnerDecisions(dealId, d);    // a payment held for the owner that ended unreleased is not applied
    const [terms, h, dh] = this.#acceptedDelivery(d, dealId, expectedDeliverableSha256);
    const [mode, target] = settlementOf(terms);
    if (mode === 'rollover') throw rolloverTakesNoNote(target);     // #265: a rollover passes on no note either
    if (mode === 'bilateral_discharge') throw dischargeTakesOwnNote(target); // QUEUE 350: paid only with the payer's own note
    const named = terms.payment_issuer;
    if (isObject(named) && await this.#namesPayer(issuer, terms.payer.id, true)) {
      throw new ValunError('terms_name_payment_issuer', `the agreed terms name ${named.id} as the payment issuer: this deal is paid `
        + `only by passing on that issuer's note (pay_with=${named.id}), not with a note of your own; nothing was signed`,
      undefined, {payment_issuer: {id: named.id}});
    }
    const payee = await this.#registeredKey(terms.payee.id);
    Client.checkDeliverySignature(d.delivery, h, terms.payee.pubkey, payee);
    const features = await this.#circulation();
    this.#contract();
    const issuerId = await this.#resolveIssuer(dealId, issuer, terms.payee.id, isObject(named) ? named.id : null);
    if (isObject(named) && named.id !== issuerId) {             // fix inbox #192/#196
      throw new ValunError('payment_issuer_mismatch', `the agreed terms name ${named.id} as the payment issuer: this deal is paid `
        + `only with that issuer's note, not ${issuerId}'s (pay_with=${named.id}); nothing was signed`,
      undefined, {payment_issuer: {id: named.id}, issuer: issuerId});
    }
    const issuerPk = await this.#registeredKey(issuerId);
    const mandate = mandateOf(await this.me());
    const deal = nv.dealContext(terms, h, dh);
    let tpl = await this.transferTemplate(dealId, issuerId);
    let approved = expectedQuoteDigest ?? null;
    for (const retry of [false, true]) {
      let r, body;
      try {
        [r, body] = await this.#transferSigned(tpl, issuerId, issuerPk, payee, deal, features, mandate, approved, claim);
      } catch (e) {
        if (!(isValunError(e) && e.code === 'timestamp_reused')) throw e;
        throw noteBusyError(this.state, dealId, isObject(named));     // fix inbox #201
      }
      const a = r.write_ahead.attempt;
      const forget = state => { records.removePending(recordsIn(state), a.edge, a.total, a.timestamp, deal.deal_id); };
      let view;
      try {
        view = await this.request('POST', `/pilot/v1/deals/${seg(deal.deal_id)}/pay-by-transfer`, body);
      } catch (e) {
        if (isValunError(e) && typeof e.status === 'number' && e.status >= 400 && e.status < 500) {   // refused, or recorded and failed
          await this.#settle(forget);
          const ex = isDict(e.extra) ? e.extra : {};
          const recorded = nv.shownId(pyGet(ex, 'transfer_id')) || nv.shownId(pyGet(ex, 'regenerated_as'));
          if (!recorded) await this.#settle(state => Client.#endAnchorTransfer(state, a, 'refused'));
          if (e.code === 'transfer_stale' && recorded) {
            // The server recorded this transfer and the edges changed before it applied: never retried here. A transfer
            // made again is signed as a consent, under the quote approved now (processConsents).
            const tid = nv.shownId(pyGet(ex, 'transfer_id'));
            if (tid) await this.#settle(state => Client.#noteAttemptId(state, a, tid));
            return isDict(pyGet(ex, 'deal')) ? ex.deal : this.deal(dealId);
          }
          if (e.code === 'transfer_stale' && !retry) {
            const fresh = pyGet(ex, 'template');
            tpl = isDict(fresh) ? fresh : await this.transferTemplate(dealId, issuerId);
            approved = truthy(approved) ? approved : r.summary.quote_digest;
            continue;
          }
        }
        throw e;                                  // otherwise (unreachable, 5xx) the outcome is unknown: it stays pending
      }
      const status = isDict(view) ? pyGet(view, 'status') : null;
      const pay = isDict(view) && isDict(pyGet(view, 'payment')) ? view.payment : {};
      const tid = nv.shownId(pyGet(pay, 'transfer_id'));
      if (tid) await this.#settle(state => Client.#noteAttemptId(state, a, tid));
      const aid = status === 'completion_awaiting_owner' ? Client.#heldApproval(view, 'pay_by_transfer') : null;
      if (aid) await this.#settle(state => Client.#noteAttemptId(state, a, aid, 'approval_id'));   // held for the owner
      if (status === 'paid_by_transfer') {
        await this.#settle(state => guarded(nv.markPaid, state, a.deal_id, 'transfer', a.edge, a.total, a.timestamp));
      } else if (status === 'payment_due') {
        await this.#settle(state => { forget(state); Client.#endAnchorTransfer(state, a, 'refused'); });
      }
      return view;
    }
    return undefined;                             // not reached: the second attempt returns or throws
  }

  /**
   * Record the server's id of a payment attempt (its transfer id; key 'approval_id': the id of the owner's approval that
   * holds it) on my record of it. An id it already has is kept.
   */
  static #noteAttemptId(state, attempt, attemptId, key = 'attempt_id') {
    if (key === 'attempt_id' && isDict(state.anchor_consents)) {
      const oldId = `quote:${attempt.quote_digest}:${attempt.timestamp}`, packageRecord = state.anchor_consents[oldId];
      if (isDict(packageRecord)) {
        delete state.anchor_consents[oldId];
        packageRecord.id = attemptId;
        state.anchor_consents[attemptId] = packageRecord;
      }
    }
    const att = state.transfer_attempts;
    const lst = isDict(att) ? or(pyGet(att, attempt.deal_id), []) : [];
    for (const x of Array.isArray(lst) ? lst : []) {
      if (isDict(x) && ['route', 'edge', 'total', 'timestamp'].every(k => pyEq(pyGet(x, k), attempt[k])) && !truthy(pyGet(x, key))) {
        x[key] = attemptId;
      }
    }
  }

  /** The id of the one pending approval of `kind` a deal view lists (this participant's own), or null. */
  static #heldApproval(view, kind) {
    const rows = isDict(view) && Array.isArray(pyGet(view, 'approvals')) ? view.approvals : [];
    const ids = rows.filter(a => isDict(a) && pyGet(a, 'kind') === kind && pyGet(a, 'state') === 'pending'
      && typeof pyGet(a, 'id') === 'string' && APPROVAL_ID_RE.test(a.id)).map(a => a.id);
    return ids.length === 1 ? ids[0] : null;
  }

  /**
   * What the payer's owner, or the server, decided about a payment of deal `dealId` that this client signed and the
   * server held for the owner (OWNER_HELD_KINDS), from the deal view `d`, as the Python client's learn_owner_decisions:
   * each payment attempt whose hold ended without being released (holdEnded: rejected in the owner console, or void) is
   * recorded as not applied (outcome 'not_applied', server_ended {state, approval_id, at}), and its pending entry is
   * forgotten. Resolves to the attempts recorded now; a profile that cannot be written leaves the records as they were.
   */
  async learnOwnerDecisions(dealId, d) {
    if (!(isDict(d) && typeof dealId === 'string' && [null, undefined, 'payer'].includes(pyGet(d, 'your_role')))) return [];
    const rows = (Array.isArray(pyGet(d, 'approvals')) ? d.approvals : []).filter(a => isDict(a)
      && OWNER_HELD_KINDS.includes(pyGet(a, 'kind')) && typeof pyGet(a, 'id') === 'string' && APPROVAL_ID_RE.test(a.id)
      && [null, undefined, dealId].includes(pyGet(a, 'deal_id')));
    const ended = new Map(rows.filter(a => holdEnded(pyGet(a, 'state'))).map(a => [a.id, a]));
    const cn = isDict(pyGet(d, 'credit_note')) ? d.credit_note : {};
    const cnote = isDict(pyGet(cn, 'note')) ? cn.note : {};
    const tooLate = pyGet(d, 'status') === 'note_failed' && pyGet(cn, 'error_code') === 'novation_expired'
      && natural(pyGet(cnote, 'timestamp')) ? cnote.timestamp : null;
    const pay = isDict(pyGet(d, 'payment')) ? d.payment : {};
    if (!ended.size && tooLate === null) return [];
    const near = (x, b) => {
      const made = isoToMs(pyGet(x, 'created_at'));
      return made !== null && made - b.timestamp >= 0 && made - b.timestamp <= HELD_MATCH_MS;
    };
    const endedBy = (a, openRows) => {
      const aid = typeof pyGet(a, 'approval_id') === 'string' && a.approval_id ? a.approval_id : null;
      if (a.route === 'note' && tooLate !== null && a.timestamp === tooLate) return ['novation_expired', aid, null];
      if (aid) {
        const x = ended.get(aid);
        return x ? [pyGet(x, 'state'), aid, pyGet(x, 'decided_at')] : null;
      }
      if (a.route === 'transfer') {
        const held = [...ended.values()].filter(x => pyGet(x, 'kind') === 'pay_by_transfer');
        if (held.length && truthy(pyGet(a, 'attempt_id')) && a.attempt_id === pyGet(pay, 'transfer_id')
            && NEVER_APPLIED_TRANSFER.includes(pyGet(pay, 'state'))) return [serverWord(pay.state), null, null];
        return null;
      }
      const notes = rows.filter(x => pyGet(x, 'kind') === 'issue_note' && near(x, a));
      if (notes.length !== 1 || !ended.has(notes[0].id) || claimed.has(notes[0].id)) return null;   // another attempt's own
      const x = notes[0];
      const mine = openRows.filter(b => b.route === 'note' && !truthy(pyGet(b, 'approval_id')) && near(x, b));
      return mine.length === 1 && mine[0] === a ? [pyGet(x, 'state'), x.id, pyGet(x, 'decided_at')] : null;
    };
    const claimed = new Set();                 // approval ids an attempt record of this deal holds as its own
    const marks = state => {
      const att = isDict(state) ? pyGet(state, 'transfer_attempts') : null;
      const lst = (Array.isArray(isDict(att) ? pyGet(att, dealId) : null) ? att[dealId] : []).filter(isDict);
      claimed.clear();
      for (const a of lst) if (typeof pyGet(a, 'approval_id') === 'string') claimed.add(a.approval_id);
      const openRows = lst.filter(a => pyGet(a, 'outcome') === null
        && nv.ROUTES.includes(pyGet(a, 'route')) && nv.parseEdge(pyGet(a, 'edge')) !== null
        && natural(pyGet(a, 'total')) && natural(pyGet(a, 'timestamp')));
      return openRows.map(a => [a, endedBy(a, openRows)]).filter(([, w]) => w !== null);
    };
    await this.#reload();                        // another process may have recorded one
    if (!marks(this.state).length) return [];   // nothing to record: the profile is not written
    const found = [];
    try {
      await this.#update(state => {
        for (const [a, [st, aid, at]] of marks(state)) {
          a.outcome = 'not_applied';
          Client.#endAnchorTransfer(state, a, 'refused');
          a.server_ended = {state: serverWord(st), approval_id: aid, at: isoToMs(at) !== null ? at : null};
          records.removePending(recordsIn(state), a.edge, a.total, a.timestamp, dealId);
          found.push({route: a.route, edge: a.edge, total: a.total, timestamp: a.timestamp, server_ended: {...a.server_ended}});
        }
      });
    } catch (e) {
      if (!isValunError(e) && !isSystemError(e) && !(e instanceof TypeError)) throw e;
      return [];
    }
    return found;
  }

  /**
   * learnOwnerDecisions() for each deal not recorded as paid with a payment attempt still open in this client's records
   * (one GET /deals/{id} each); a deal that cannot be read now is left as its records hold it. Resolves to the attempts
   * recorded as not applied.
   */
  async refreshOwnerDecisions() {
    const att = pyGet(this.state, 'transfer_attempts');
    const recs = recordsIn(this.state, false);
    const paid = isDict(pyGet(recs, nv.PAID_DEALS_KEY)) ? recs[nv.PAID_DEALS_KEY] : {};
    const found = [];
    for (const dealId of isDict(att) ? sortedStrings(Object.keys(att)) : []) {
      const lst = att[dealId];
      if (Object.hasOwn(paid, dealId) || !DEAL_ID_RE.test(dealId) || !Array.isArray(lst)
          || !lst.some(a => isDict(a) && pyGet(a, 'outcome') === null)) continue;
      let d;
      try {
        d = await this.deal(dealId);
      } catch (e) {
        if (isValunError(e)) continue;
        throw e;
      }
      found.push(...await this.learnOwnerDecisions(dealId, d));
    }
    return found;
  }

  /** One attempt of payByTransfer(): check the template, save what is about to be signed, sign it. [evaluation, body]. */
  async #transferSigned(tpl, issuerId, issuerPk, payee, deal, features, mandate, approved, claim) {
    const iss = isDict(tpl) ? pyGet(tpl, 'issuer') : null;
    if (!(isDict(iss) && pyGet(iss, 'id') === issuerId && pyGet(iss, 'pubkey') === issuerPk)) {
      throw new ValunError('bad_template', "the transfer template is not for the issuer you chose, under that issuer's current key; nothing was signed");
    }
    const nowMs = this.#now();
    const signedAt = isoSeconds(nowMs);
    const claimShown = r => {
      const held = tpl.from_edge.before.total;
      if (claim !== null && !pyEq(held, claim)) {
        return refused(r, 'stale_claim', `your claim on this issuer is ${str(held)} ${this.unit} now, not the ${str(claim)} ${this.unit} you reviewed; `
          + 'nothing was signed. Review the payment again.');
      }
      return null;
    };
    const approve = (state, r) => { dictIn(state, 'approved_payments')[deal.deal_id] = r.summary.quote_digest; };
    const r = await this.#decide((state, edges) => nv.evaluatePayerTemplate(tpl, this.#ctx(state, nowMs, features,
      {deal, payee_current_pk: payee, approved_quote_digest: approved, mandate, edges})), signedAt, {refuse: claimShown, also: approve});
    if (!r.ok) throw refusalError(r);
    const q = r.summary.quote_digest;
    const fromBefore = tpl.from_edge.before, toBefore = pyGet(tpl.to_edge, 'before');
    const msgs = nv.slotMessages(r.to_sign, tpl.tracker_nft_id, tpl.denomination);
    const body = {issuer_id: issuerId, terms_hash: deal.terms_hash, deliverable_sha256: deal.deliverable_sha256, quote_digest: q,
      timestamp: tpl.timestamp, from_prior_total: fromBefore.total, from_prior_timestamp: fromBefore.timestamp,
      to_prior_total: toBefore !== null ? toBefore.total : 0, to_prior_timestamp: toBefore !== null ? toBefore.timestamp : 0,
      completion_signature: this.#sign(statements.complete(deal.terms_hash, deal.deliverable_sha256)),
      pay_signature: this.#sign(nv.payStatement(deal.deal_id, q)), signatures: {}};
    for (const [slot, m] of Object.entries(msgs)) body.signatures[slot] = this.#signBytes(m);
    await this.#update(state => {
      this.#rememberAnchorConsent(state, {kind: 'transfer', id: `quote:${q}:${tpl.timestamp}`, tracker_nft_id: tpl.tracker_nft_id,
        denomination: tpl.denomination, edges: [
          {...tpl.from_edge, edge: nv.edgeKey(issuerPk, this.pubkey), timestamp: tpl.timestamp},
          {...tpl.to_edge, edge: nv.edgeKey(issuerPk, payee), timestamp: tpl.timestamp},
        ]}, r.to_sign, body.signatures);
    });
    return [r, body];
  }

  /**
   * The participant id of the issuer `issuer` names among the notes the deal's payment options list: an exact
   * participant id first; a handle only when no id matches, and only when exactly one listed issuer has it.
   */
  async #namesPayer(issuer, payerId, checkDirectory = false) {
    if (typeof issuer !== 'string' || !issuer.trim()) return false;
    const want = issuer.trim().toLowerCase();
    const ownIds = new Set(['own_note', String(payerId || '').toLowerCase(), String(this.participantId || '').toLowerCase()]);
    ownIds.delete('');
    if (ownIds.has(want)) return true;
    const stHandle = isObject(this.state) ? String(this.state.handle || '').trim().toLowerCase() : '';
    if (stHandle && want === stHandle) return true;
    if (checkDirectory && payerId) {
      try {
        const p = await this.participant(payerId);
        if (isObject(p) && String(p.handle || '').trim().toLowerCase() === want) return true;
      } catch (e) {
        if (!isValunError(e)) throw e;
      }
    }
    return false;
  }

  async #resolveIssuer(dealId, issuer, payeeId = null, namedId = null) {
    if (typeof issuer !== 'string' || !issuer) {
      throw new ValunError('unknown_issuer', 'name the issuer of the note to pay with, by participant id or handle');
    }
    const opts = await this.paymentOptions(dealId);
    const held = isDict(opts) ? pyGet(opts, 'held_notes') : null;
    const issuers = (Array.isArray(held) ? held : [])
      .filter(x => isDict(x) && isDict(pyGet(x, 'issuer')) && typeof pyGet(x.issuer, 'id') === 'string').map(x => x.issuer);
    for (const x of issuers) if (x.id === issuer) return x.id;
    const named = issuers.filter(x => pyGet(x, 'handle') === issuer);
    if (named.length === 1) return named[0].id;
    const none = Array.isArray(held) ? await noNoteError(this, issuer, issuers, payeeId, namedId) : null;
    if (none !== null) throw none;
    throw new ValunError('unknown_issuer', `the payment options for this deal list no note of yours from ${repr(cpSlice(issuer, 64))}; `
      + 'nothing was signed');
  }

  /**
   * POST /deals/{id}/cancel-transfer (the payer, while its transfer collects signatures). Not signed: a refusal cannot
   * move value. The deal becomes payment_due. The pending decrease of my held claim is forgotten; the payment attempt
   * stays until it is dead (decision D-1), because its signatures exist until their maximum age.
   */
  async cancelTransfer(dealId) {
    const r = await this.request('POST', `/pilot/v1/deals/${seg(dealId)}/cancel-transfer`, {});
    await this.#settle(state => {
      for (const a of Array.isArray(state.transfer_attempts?.[dealId]) ? state.transfer_attempts[dealId] : []) {
        if (isDict(a) && a.route === 'transfer') Client.#endAnchorTransfer(state, a, 'cancelled');
      }
    });
    if (isDict(r) && ['payment_due', 'delivered'].includes(pyGet(r, 'status'))) {
      await this.#settle(state => Client.#forgetTransfers(state, dealId));
    }
    return r;
  }

  // ---------- payment attempts, and the owner's resolution of one (decisions D-1 item 3, D-2 d) ----------
  /** [[attempt, outcome]] of the deal's payment attempts in `state`, as the payer evaluators weigh them. */
  #dealRows(state, dealId, nowMs, edges = null) {
    if (!this.pubkey) throw new ValunError('not_connected', 'this agent has no Valun signing key; the operator must enroll it');
    const r = nv.classifyAttempts(dealId, this.#ctx(state, nowMs, [], {edges: truthy(edges) ? edges : null}));
    if (!r.ok) {
      throw new ValunError(nv.REFUSAL_CODES.includes(r.code) ? r.code : 'records_unreadable',
        "this profile's record of payment attempts cannot be read, or an edge state read does not verify; nothing was changed");
    }
    return r.attempts.map(x => [x.attempt, x.outcome]);
  }

  /**
   * This client's payment attempts, deal by deal, as its records hold them, each with how the payer evaluators classify
   * it now (novation.classifyAttempts). `edges` is a read-back of my edges, {edge: EdgeState} this client verified
   * (syncEdges().edges): an edge of my attempts that it does not list does not exist, unless `doubtful`
   * (syncEdges().doubtful) lists it; null: nothing was read. Makes no request.
   * Returns [{deal_id, ref ('#n'), attempt_id, route, edge, prior, total, timestamp, outcome, state ('applied' | 'unknown'
   * | 'alive' | 'dead' | 'unread'), paid, paid_by}]. records_unreadable when the records cannot be read.
   */
  paymentAttempts({edges = null, nowMs = null, doubtful = null} = {}) {
    const now = nowMs ?? this.#now();
    const state = this.state;
    const recs = recordsIn(state, false);
    const paid = isDict(pyGet(recs, nv.PAID_DEALS_KEY)) ? recs[nv.PAID_DEALS_KEY] : {};
    let read = null;
    if (edges !== null && edges !== undefined) {
      read = {...edges};
      const skip = new Set(doubtful || []);
      for (const e of attemptEdges(state)) if (!Object.hasOwn(read, e) && !skip.has(e)) read[e] = null;   // not listed: absent
    }
    const out = [];
    for (const dealId of sortedStrings(attemptDeals(state))) {
      const rows = this.#dealRows(state, dealId, now, read).map(([a, o], i) => ({
        deal_id: dealId, ref: `#${i + 1}`, attempt_id: nv.shownId(pyGet(a, 'attempt_id')), route: a.route, edge: a.edge,
        prior: pyGet(a, 'prior'), total: a.total, timestamp: a.timestamp,
        outcome: ATTEMPT_OUTCOMES.includes(pyGet(a, 'outcome')) ? a.outcome : null, server_ended: heldEnd(pyGet(a, 'server_ended')),
        state: o, paid: Object.hasOwn(paid, dealId)}));
      const by = isDict(pyGet(paid, dealId)) ? attemptKey(paid[dealId]) : null;
      const hit = by !== null ? rows.find(r => sameAttemptKey(attemptKey(r), by)) : undefined;
      for (const r of rows) r.paid_by = hit ? hit.ref : null;
      out.push(...rows);
    }
    return out;
  }

  /**
   * paymentAttempts() as `valun attempts list` shows them: each row also has ended_at_server, the state in which the
   * server ended a transfer attempt before it ever reached the tracker (NEVER_APPLIED_TRANSFER), or null. Only a transfer
   * attempt the records classify 'unknown' whose server id they hold is looked up, on a server whose GET /info (read once,
   * when one is) lists circulation/1: GET /transfers/{id} must show it as that attempt of mine. A read that fails, or a
   * transfer shown otherwise or in another state, leaves null. What is shown only: `state` stays the records'
   * classification, which R11 uses, and nothing is recorded (see the Python reference's attempts_overview()).
   */
  async attemptsOverview({edges = null, nowMs = null, doubtful = null} = {}) {
    const rows = this.paymentAttempts({edges, nowMs, doubtful});
    await this.#endedAtServer(rows, null, new Map());
    return rows;
  }

  /** Set ended_at_server on each of `rows`; circulation null: read GET /info when a row needs it; views: reads so far. */
  async #endedAtServer(rows, circulation, views) {
    const ask = rows.filter(r => r.route === 'transfer' && r.state === 'unknown' && truthy(r.attempt_id));
    if (ask.length && circulation === null) {
      try {
        circulation = featuresOf(await this.info()).includes('circulation/1');
      } catch (e) {
        if (!isValunError(e)) throw e;
        circulation = false;
      }
    }
    for (const r of rows) r.ended_at_server = null;
    for (const r of circulation ? ask : []) {
      let t;
      try {
        t = await this.#transferView(r.attempt_id, views);
      } catch (e) {
        if (!isValunError(e)) throw e;
        continue;                                   // not read: shown as the records classify it
      }
      const info = this.#shownTransfer(t, r.attempt_id, r.deal_id);
      if (info !== null && showsAttempt(info, r) && NEVER_APPLIED_TRANSFER.includes(info.state)) r.ended_at_server = info.state;
    }
  }

  /** GET /transfers/{sid}, once per call that passes the same `views`; {} for a 404 or an answer that is not an object. */
  async #transferView(sid, views) {
    if (!views.has(sid)) {
      let t;
      try {
        t = await this.request('GET', `/pilot/v1/transfers/${seg(sid)}`);
      } catch (e) {
        if (!isValunError(e) || e.status !== 404) throw e;
        t = null;
      }
      views.set(sid, isDict(t) ? t : {});
    }
    return views.get(sid);
  }

  /** {timestamp, edge, total, id, state} of a transfer view that shows a transfer of mine as payer for the deal; else null. */
  #shownTransfer(t, sid, dealId) {
    const deal = isDict(pyGet(t, 'deal')) ? t.deal : {};
    const roles = Array.isArray(pyGet(t, 'your_roles')) ? t.your_roles : [];
    const tid = pyGet(t, 'id');
    if (!(truthy(t) && pyGet(deal, 'deal_id') === dealId && roles.includes('payer') && (tid === null || tid === sid))) return null;
    return {...this.#heldOf(t), id: sid, state: serverWord(pyGet(t, 'state'))};
  }

  /**
   * How resolveAttempt() would resolve payment attempt `attempt` ('#n', or the server's id of a transfer) of deal `dealId`
   * (decision D-2 d), so that the owner sees it before deciding. Reads GET /info, and GET /transfers/{id} for a transfer
   * whose server id is known, on a server that lists circulation/1. Changes nothing. Resolves to {deal_id, attempt,
   * attempts, attempt_id, route, transfer, server, local} (see the Python reference's resolution_plan()).
   */
  async resolutionPlan(dealId, attempt, {edges = null, nowMs = null, doubtful = null} = {}) {
    if (!(typeof dealId === 'string' && DEAL_ID_RE.test(dealId))) {
      throw new ValunError('bad_arguments', 'name the deal by its id (vd_ and 16 hex digits)');
    }
    const byRef = typeof attempt === 'string' && ATTEMPT_REF_RE.test(attempt);
    if (!(byRef || (typeof attempt === 'string' && TRANSFER_ID_RE.test(attempt)))) {
      throw new ValunError('bad_arguments', "name the attempt as #n from `valun attempts list`, or by the server's id "
        + 'of a transfer (vt_ and 16 hex digits)');
    }
    const circulation = featuresOf(await this.info()).includes('circulation/1');
    const rows = this.paymentAttempts({edges, nowMs, doubtful}).filter(r => r.deal_id === dealId);
    const views = new Map();
    await this.#endedAtServer(rows, circulation, views);    // the rows as attemptsOverview() shows them
    let target, sid;
    if (byRef) {
      const n = Number(attempt.slice(1));
      if (n > rows.length) {
        throw new ValunError('unknown_attempt', `your records hold no attempt ${attempt} of this deal; see \`valun `
          + 'attempts list`; nothing was changed');
      }
      target = rows[n - 1];
      sid = target.route === 'transfer' ? target.attempt_id : null;
    } else {
      sid = attempt;
      target = rows.find(r => r.attempt_id === sid) ?? null;
    }
    const plan = {deal_id: dealId, attempt: target, attempts: rows, attempt_id: sid, route: target !== null ? target.route : 'transfer',
      transfer: null, server: false, local: null};
    if (plan.route === 'note') plan.local = 'note';
    else if (!circulation) plan.local = 'no_circulation';
    else if (sid === null) plan.local = 'no_server_id';
    else await this.#planTransfer(plan, views);
    return plan;
  }

  /**
   * resolutionPlan() for a transfer with a server id, on a circulation server (GET /transfers/{id}, read once: `views`).
   * An 'unknown' attempt the server shows ended in a NEVER_APPLIED_TRANSFER state gets ended_at_server.
   */
  async #planTransfer(plan, views) {
    const sid = plan.attempt_id;
    let target = plan.attempt;
    const info = this.#shownTransfer(await this.#transferView(sid, views), sid, plan.deal_id);
    const mine = info !== null;
    if (mine && target === null) {
      const found = plan.attempts.filter(r => showsAttempt(info, r));
      plan.attempt = target = found.length === 1 ? found[0] : null;
    }
    if (!mine || (target !== null && !showsAttempt(info, target))) {
      if (target === null) {
        throw new ValunError('unknown_attempt', `the server shows no transfer ${sid} of yours for this deal, and your `
          + 'records hold no attempt with that id; name it as #n from `valun attempts list` (nothing was changed)');
      }
      plan.local = 'server_unknown';
      return;
    }
    plan.transfer = info;
    if (target !== null && target.state === 'unknown' && NEVER_APPLIED_TRANSFER.includes(info.state)) target.ended_at_server = info.state;
    if (UNRESOLVED_TRANSFER.includes(info.state)) {
      plan.server = true;
    } else if (LIVE_TRANSFER.includes(info.state)) {
      throw new ValunError('attempt_in_progress', `the server shows this transfer ${info.state}: it can still apply. `
        + 'Wait until it ends (or cancel it); nothing was changed');
    } else {
      plan.local = 'server_ended';
    }
  }

  /** {timestamp, edge, total} of a transfer view: its timestamp, and my held edge (to my key) at its new total. */
  #heldOf(t) {
    t = isDict(t) ? t : {};
    const es = pyGet(t, 'edges');
    const held = (Array.isArray(es) ? es : []).filter(e => isDict(e) && typeof pyGet(e, 'edge') === 'string'
      && nv.parseEdge(e.edge) !== null && e.edge.endsWith(`>${this.pubkey}`));
    return {timestamp: natural(pyGet(t, 'timestamp')) ? t.timestamp : null, edge: held.length === 1 ? held[0].edge : null,
      total: held.length === 1 && natural(pyGet(held[0], 'new_total')) ? held[0].new_total : null};
  }

  /**
   * The owner token is the owner's of this profile's participant: GET /pilot/v1/owner with it (read only). not_owner
   * when the server refuses the token (401, 403, 404) or names another participant, or none.
   */
  async #checkOwner(ownerToken) {
    let me;
    try {
      me = await this.request('GET', '/pilot/v1/owner', undefined, {token: ownerToken});
    } catch (e) {
      if (isValunError(e) && [401, 403, 404].includes(e.status)) {
        throw new ValunError('not_owner', 'this is not the owner token of this participant; nothing was changed', e.status);
      }
      throw e;
    }
    const p = isDict(me) && isDict(pyGet(me, 'participant')) ? me.participant : {};
    if (!truthy(pyGet(p, 'id')) || pyGet(p, 'id') !== this.participantId) {
      throw new ValunError('not_owner', "this owner token is not the owner's of this profile's participant; nothing was changed");
    }
    return me;
  }

  /**
   * The OWNER's resolution of a payment attempt whose outcome is unknown, after confirming with the payee whether the
   * payment arrived (decision D-2 d). Never called by an agent. outcome 'not_applied' | 'applied'; ownerToken is used once
   * as the bearer of one request and never stored. Options: note (for the server's audit line), localOnly (record the
   * decision in this client's records only: LOCAL_CHOICES), edges, nowMs, doubtful, expectedAttempt (attemptKey() of the
   * attempt the owner confirmed, or null; refuses attempt_changed when the plan now names another). Resolves to
   * {deal_id, attempt_id, outcome, server, local, matched, paid} (see the Python reference's resolve_attempt()).
   */
  async resolveAttempt(dealId, attempt, outcome, ownerToken, {note = null, localOnly = false, edges = null, nowMs = null,
    doubtful = null, expectedAttempt = UNCHECKED} = {}) {
    if (!ATTEMPT_OUTCOMES.includes(outcome)) throw new ValunError('bad_arguments', "outcome is 'not_applied' or 'applied'");
    if (!(typeof ownerToken === 'string' && strip(ownerToken))) {
      throw new ValunError('bad_arguments', 'the owner token is needed to resolve a payment attempt; nothing was changed');
    }
    if (!(expectedAttempt === UNCHECKED || expectedAttempt === null || (Array.isArray(expectedAttempt) && expectedAttempt.length === 4))) {
      throw new ValunError('bad_arguments', 'expected_attempt is the attempt_key() of the attempt confirmed, or None; nothing was changed');
    }
    ownerToken = strip(ownerToken);
    note = ownerNote(note);
    const now = nowMs ?? this.#now();
    await this.#reload();                         // plan again on the records as they are now (another process may write)
    const plan = await this.resolutionPlan(dealId, attempt, {edges, nowMs: now, doubtful});
    const target = plan.attempt, shownT = plan.transfer || {};
    if (expectedAttempt !== UNCHECKED && !sameAttemptKey(attemptKey(target), expectedAttempt === null ? null : [...expectedAttempt])) {
      throw new ValunError('attempt_changed', `the deal's payment attempts changed since you confirmed: ${attempt} no `
        + 'longer names the attempt you were shown; nothing was changed; look at them again (`valun attempts list`) and '
        + 'resolve the one you mean');
    }
    if (outcome === 'not_applied' && ((target !== null && target.state === 'applied') || pyGet(shownT, 'state') === 'applied')) {
      throw new ValunError('already_paid', 'your records (or the server) show this payment applied, so the deal is paid; it is '
        + 'not resolved as not applied; nothing was changed');
    }
    if (LOCAL_CHOICES.includes(plan.local) && !localOnly) {
      const code = {no_server_id: 'attempt_id_unknown', server_unknown: 'not_found', server_ended: 'wrong_state'}[plan.local];
      throw new ValunError(code, 'the server cannot resolve this transfer; only your owner can choose to record the decision '
        + "in your client's records only; nothing was changed", undefined, {local_possible: true, local: plan.local});
    }
    let price = null;
    if (target !== null && target.prior === null) {     // a pending entry: its record needs the verified price
      price = this.verifiedAgreement(await this.deal(dealId)).price.amount;
    }
    let answer = null;
    if (plan.server && !localOnly) {
      const body = note === null ? {outcome} : {outcome, note};
      try {
        answer = await this.request('POST', `/pilot/v1/owner/deals/${seg(dealId)}/attempts/${seg(plan.attempt_id)}/resolve`, body,
          {token: ownerToken});
      } catch (e) {
        if (isValunError(e) && e.status === 409 && e.code === 'payee_edge_not_applied') throw payeeEdgeRefusal(e);
        if (isValunError(e) && ((e.status === 404 && e.code === 'not_found') || (e.status === 409 && e.code === 'wrong_state'))) {
          // The owner routes answer 404 to an agent token and to another participant's owner token too: a resolution in
          // my records only is offered for a 404 only with this participant's owner token (not_owner otherwise).
          if (e.status === 404) await this.#checkOwner(ownerToken);
          throw new ValunError(e.code, `the server did not resolve it: ${cpSlice(e.message, 300)}`, e.status,
            {local_possible: true, server: {error: e.code, message: cpSlice(e.message, 300)}});
        }
        throw e;
      }
    } else {
      await this.#checkOwner(ownerToken);
    }
    const sid = plan.route === 'transfer' ? plan.attempt_id : null;
    const resolved = target === null && isDict(answer) ? this.#heldOf(pyGet(answer, 'transfer')) : {};
    const signedAt = isoSeconds(this.#now());
    const key = a => [a.route, a.edge, a.total, a.timestamp];
    const [matched, paid] = await this.#update(state => {
      const att = dictIn(state, 'transfer_attempts');
      let lst = pyGet(att, dealId);
      if (lst === null) lst = att[dealId] = [];
      if (!Array.isArray(lst)) throw new ValunError('records_unreadable', "this profile's record of payment attempts cannot be read");
      const rows = this.#dealRows(state, dealId, now).map(([a]) => a);
      let hits;
      if (target !== null) {
        hits = rows.filter(a => pyEq(key(a), key(target)));
      } else {                                     // recorded with the server's id meanwhile, or the one the answer shows
        hits = rows.filter(a => sid && a.route === 'transfer' && pyGet(a, 'attempt_id') === sid);
        if (!hits.length && (pyGet(resolved, 'timestamp') ?? null) !== null && truthy(pyGet(resolved, 'edge'))) {
          hits = rows.filter(a => a.route === 'transfer' && pyEq(a.timestamp, resolved.timestamp) && a.edge === resolved.edge
            && (resolved.total === null || pyEq(resolved.total, a.total))).slice(0, 1);
        }
      }
      const out = [];
      for (const a of hits) {
        let rec = lst.find(x => x === a) ?? null;
        if (rec === null) {                       // a pending entry: recorded as an attempt from now on
          if (price === null) continue;
          rec = {...a, prior: a.route === 'note' ? a.total - price : a.total + price};
          if (rec.prior < 0) continue;
          lst.push(rec);
        }
        if (outcome === 'applied' || pyGet(rec, 'outcome') !== 'applied') rec.outcome = outcome;
        if (rec.outcome === 'not_applied') Client.#endAnchorTransfer(state, rec, 'refused');   // evidence that it applied is kept
        if (sid && rec.route === 'transfer' && !truthy(pyGet(rec, 'attempt_id'))) rec.attempt_id = sid;
        rec.resolved_at = signedAt;
        out.push({...rec});
        if (outcome === 'applied') guarded(nv.markPaid, state, dealId, rec.route, rec.edge, rec.total, rec.timestamp);
      }
      if (outcome === 'applied' && !out.length) {
        const seen = truthy(pyGet(shownT, 'edge')) ? shownT : resolved;
        guarded(nv.markPaid, state, dealId, plan.route, pyGet(seen, 'edge'), pyGet(seen, 'total'), pyGet(seen, 'timestamp'));
      }
      if (!lst.length) delete att[dealId];
      if (outcome === 'not_applied' && !out.length && answer === null) {
        throw new ValunError('unknown_attempt', 'your records hold no attempt this names, so nothing is resolved in them; name it '
          + 'as #n from `valun attempts list`');
      }
      const p = pyGet(recordsIn(state), nv.PAID_DEALS_KEY);
      return [out, isDict(p) && Object.hasOwn(p, dealId)];
    });
    return {deal_id: dealId, attempt_id: sid, outcome, server: answer, local: answer !== null ? null : (plan.local || 'owner_choice'),
      matched, paid};
  }

  static #forgetTransfers(state, dealId) {
    const att = state.transfer_attempts;
    const lst = isDict(att) ? pyGet(att, dealId) : null;
    const recs = recordsIn(state);
    for (const a of Array.isArray(lst) ? lst : []) {
      if (isDict(a) && pyGet(a, 'route') === 'transfer' && typeof pyGet(a, 'edge') === 'string') {
        records.removePending(recs, a.edge, pyGet(a, 'total'), pyGet(a, 'timestamp'), dealId);
      }
    }
  }

  // ---------- circulating credit: consents (PROTOCOL.md 15.3, 18.9; design 6.6) ----------
  /** GET /consents: the transfers and set-offs that wait for this agent's signatures ({consents: [item], recently_resolved}). */
  consents() {
    return this.request('GET', '/pilot/v1/consents');
  }

  /**
   * POST /consents/{id} {signatures {'<edge>:<slot>': sig}, revisions {edge: n}}: send signatures this client made.
   * slotSignatures (Wave 32, a two-phase set-off): [{slot_timestamp, signatures [{edge, role, new_total, timestamp,
   * signature}]}], the later slots of its schedule, sent with the primary signatures.
   */
  submitConsent(consentId, signatures, revisions, slotSignatures = null) {
    const body = {signatures, revisions};
    if (Array.isArray(slotSignatures) && slotSignatures.length) body.slot_signatures = slotSignatures;
    return this.request('POST', `/pilot/v1/consents/${seg(consentId)}`, body);
  }

  /**
   * POST /consents/{id} {slot_signatures, revisions}, with no signatures at the active slot: more of a two-phase set-off's
   * later slots, deposited alone (RT32-13: the server checks at most 128 in one consent; the Python submit_slot_signatures).
   */
  submitSlotSignatures(consentId, slotSignatures, revisions = null) {
    const body = {slot_signatures: slotSignatures};
    if (isDict(revisions) && Object.keys(revisions).length) body.revisions = revisions;
    return this.request('POST', `/pilot/v1/consents/${seg(consentId)}`, body);
  }

  /**
   * RT32-13 (the Python _more_slot_signatures): each further batch of later slots in a request of its own, in order, while
   * the item is still collecting; already_signed is passed over, any other error stops the batches (the primary signatures
   * stand). Resolves to [the last answer, {slot_batches: [sent, total], slot_batches_error}].
   */
  async #moreSlotSignatures(consentId, revisions, batches, ans) {
    let sent = 1, error = null;
    for (const batch of batches.slice(1)) {
      if (!(isDict(ans) && serverWord(pyGet(ans, 'state')) === 'collecting')) break;
      try {
        ans = await this.submitSlotSignatures(consentId, batch, revisions);
      } catch (e) {
        if (!isValunError(e)) throw e;
        if (e.code === 'already_signed') continue;
        error = serverWord(e.code);
        break;
      }
      sent += 1;
    }
    return [ans, {slot_batches: [sent, batches.length], slot_batches_error: error}];
  }

  /** A two-phase set-off's later slots, signed (Wave 32; the Python client's _slot_signatures), or null for none. */
  #slotSignatures(slotToSign, trackerNftId, denomination) {
    if (!Array.isArray(slotToSign) || !slotToSign.length) return null;
    return slotToSign.map(g => {
      const msgs = nv.slotMessages(g.to_sign, trackerNftId, denomination);
      return {slot_timestamp: g.slot_timestamp, signatures: g.to_sign.map(([slot, i, rcp, total, ts]) => ({
        edge: nv.edgeKey(i, rcp), role: i === this.pubkey ? 'issuer' : 'recipient', new_total: total, timestamp: ts,
        signature: this.#signBytes(msgs[slot])}))};
    });
  }

  /** POST /consents/{id}/refuse {reason?}: end a transfer or a set-off. Not signed: a refusal cannot move value. */
  refuseConsent(consentId, reason = null) {
    return this.request('POST', `/pilot/v1/consents/${seg(consentId)}/refuse`, reason === null || reason === undefined ? {} : {reason});
  }

  /**
   * Sign by itself the consents its owner's policy allows, and refuse the others (PROTOCOL.md 15.3, 18.9; design 6.6).
   * Deterministic; no rate limit here (the agent layer runs it at most once per 60 s).
   *
   * valueSafeOnly (decision D-3 a): the run an adapter without a consent loop makes before a read-only tool
   * (valun_status, valun_inbox). It handles only the items whose one role is in VALUE_SAFE_ROLES (member: a set-off;
   * payee: a payment to me by transfer), and only by signing what the firewall and the policy allow: it refuses nothing
   * (an item they refuse waits, with their code, for a full run), and an item in any other role is neither read further,
   * signed nor refused (waiting, code 'not_value_safe'; not written to consent_log). The run is recorded in
   * consents_last_safe_run_ms, never in consents_last_run_ms.
   *
   * `policy` is the local consent policy; null takes the profile's consent_policy, and an absent policy signs nothing.
   * The owner's side is the mandate GET /me shows; the stricter of the two applies (R8). Nothing more is read or sent
   * unless GET /info lists circulation/1. A payer or payee item, which signs a prior acknowledgment PA(...), waits with
   * code feature_unavailable (neither signed nor refused) unless GET /info novation reports the tracker v3.2 contract
   * (novation.CONTRACT). A subrogation (fix inbox #139; the payer is the holder of an honored guarantee call, the payee
   * its backer, and nothing pays a deal) is checked against the guarantee it names (#consentSubrogation) and this
   * client's own records; one that cannot be decided now waits (novation.SUBROGATION_WAIT_CODES), and the end states of
   * the subrogations this client signed are taken from the answer's recently_resolved (#subrogationsResolved).
   * Resolves to {signed: [entry], refused: [entry], waiting: [entry]}, entry =
   * {id, kind, role, deal_id, amount, your_net_change_PC, your_total_owed_change_PC, code, reason} (signed entries add
   * state and rejected; an entry whose request failed adds error; a subrogation's adds subrogation {guarantee_id,
   * call_id}). Each decision is appended to consent_log (the last CONSENT_LOG_MAX), and consents_last_run_ms (or
   * consents_last_safe_run_ms) is set to nowMs.
   */
  async processConsents({policy = null, nowMs = null, valueSafeOnly = false} = {}) {
    this.#secretBytes().fill(0);
    const report = {signed: [], refused: [], waiting: []};
    const now = nowMs ?? this.#now();
    const log = [];
    const ran = valueSafeOnly ? 'consents_last_safe_run_ms' : 'consents_last_run_ms';
    const logged = state => {
      const old = state.consent_log;
      state.consent_log = [...(Array.isArray(old) ? old : []), ...log].slice(-CONSENT_LOG_MAX);
      state[ran] = now;
    };
    const skipped = it => valueSafeOnly && !VALUE_SAFE_ROLES.includes(oneRole(it));   // an item this run leaves as it is
    try {
      const features = featuresOf(await this.info());
      if (!features.includes('circulation/1')) return report;   // still a run, for the agent layer's rate limit
      const data = await this.consents();
      const items = isDict(data) ? pyGet(data, 'consents') : null;
      if (!Array.isArray(items)) throw new ValunError('bad_response', 'GET /consents did not answer {consents: [...]}');
      await this.#subrogationsResolved(data);
      let mandate = null, run = null, readBack = null;
      if (items.some(it => !skipped(it))) {
        mandate = mandateOf(await this.me());
        run = {deals: new Map(), edges: null, read: false, issuer_ids: null};
        readBack = async () => {                  // at most one GET /edges per run
          if (!run.read) {
            run.read = true;
            run.edges = await this.#readBack();
          }
          return run.edges;
        };
      }
      for (const it of items) {
        if (skipped(it)) {
          report.waiting.push(Client.#consentEntry(it, null, {code: 'not_value_safe',
            reason: 'a consent in this role is signed or refused only before a tool call that is not read-only'}));
          continue;
        }
        let bucket, entry;
        try {
          [bucket, entry] = await this.#consent(it, policy, mandate, features, now, run, readBack, !valueSafeOnly);
        } catch (e) {                             // one item never stops the others, nor the record of the run
          const code = isValunError(e) ? serverWord(e.code) : 'internal_error';
          bucket = 'waiting';
          entry = Client.#consentEntry(it, null, {code, error: code,
            reason: `this item could not be handled now${said(code)}; it is handled again on a later run`});
        }
        report[bucket].push(entry);
        log.push({at: isoSeconds(this.#now()), id: entry.id, kind: entry.kind, role: entry.role, decision: bucket, code: entry.code,
          deal_id: entry.deal_id, amount: entry.amount, your_net_change_PC: entry.your_net_change_PC});
      }
      return report;
    } finally {
      await this.#settle(logged);
    }
  }

  /**
   * processConsents() for one item: [bucket, entry]. refuse false (a valueSafeOnly run): a refusal waits for a full run.
   * A subrogation (fix inbox #139: a payer or payee item whose context names subrogation, no deal) is checked against
   * the guarantee it names, read and verified here (#consentSubrogation), with this client's own records of its
   * subrogations and honors; one the evaluator cannot decide now (novation.SUBROGATION_WAIT_CODES) waits instead of
   * being refused, and one the server answers applied is recorded as subrogated (novation.markSubrogated).
   */
  async #consent(it, policy, mandate, features, now, run, readBack, refuse = true) {
    if (!isDict(it) || typeof pyGet(it, 'id') !== 'string' || !it.id) {
      return ['waiting', Client.#consentEntry(it, null, {code: 'bad_consent', reason: 'a consent item without an id'})];
    }
    if (pyGet(it, 'state') !== 'collecting') {
      return ['waiting', Client.#consentEntry(it, null, {reason: 'the item is not collecting signatures'})];
    }
    const roles = pyGet(it, 'your_roles');
    const role = Array.isArray(roles) && roles.length === 1 ? roles[0] : null;
    const context = pyGet(it, 'context');
    const subrogation = (role === 'payer' || role === 'payee') && isDict(context) && pyGet(context, 'subrogation') !== null;
    let deal = null, payeePk = null, issuerIds = null, proof = null;
    const problem = role === 'payer' || role === 'payee' ? nv.contractProblem(this.#novation) : null;
    if (problem) {                                // tracker v3.2: a prior slot is signed for that contract only (fail closed)
      return ['waiting', Client.#consentEntry(it, null, {code: 'feature_unavailable', reason: problem + '; nothing was signed or refused'})];
    }
    if (role === 'payer' || role === 'payee') {
      try {
        if (subrogation) proof = await this.#consentSubrogation(it, role, run);
        else [deal, payeePk] = await this.#consentDeal(it, role, run);
        if (role === 'payee') issuerIds = await this.#consentIssuerIds(run);
      } catch (e) {                               // the deal or the directory could not be read now: decide on a later run
        if (!isValunError(e)) throw e;
        const code = serverWord(e.code);
        return ['waiting', Client.#consentEntry(it, null, {code, error: code, reason: `could not be read now${said(code)}; decided on a later run`})];
      }
    }
    const signedAt = isoSeconds(this.#now());
    let policyAbsent = false;
    const evaluate = (state, edges) => {
      const effPolicy = policy !== null && policy !== undefined ? policy : (state.consent_policy ?? null);
      policyAbsent = effPolicy === null || effPolicy === undefined;
      let approved = null;
      if (role === 'payer' && deal !== null) {
        const ap = state.approved_payments;
        approved = isDict(ap) ? pyGet(ap, deal.deal_id) : null;
      }
      const extra = subrogation ? {subrogation: proof, subrogations: state[nv.SUBROGATIONS_KEY] ?? null,
        guarantee_honors: state[GUARANTEE_HONORS_KEY] ?? null} : {};
      return nv.evaluateConsent(it, this.#ctx(state, now, features, {
        consent_policy: effPolicy, mandate, deal,
        payee_current_pk: payeePk, approved_quote_digest: approved, edges, issuer_ids: issuerIds, ...extra}));
    };
    const r = await this.#decide(evaluate, signedAt, {edges: truthy(run.edges) ? run.edges.edges : null, readBack});
    if (!r.ok && policyAbsent && r.code === 'policy_off' && (role !== 'payer' || subrogation)) {
      return ['waiting', Client.#consentEntry(it, r, {code: 'policy_absent',
        reason: 'no local consent_policy in this store; nothing was signed or refused'})];
    }
    if (!r.ok && subrogation && nv.SUBROGATION_WAIT_CODES.includes(r.code)) {
      return ['waiting', Client.#consentEntry(it, r)];   // undecidable now: neither signed nor refused
    }
    if (!r.ok && !refuse) {
      return ['waiting', Client.#consentEntry(it, r, {reason: 'refused only by a consent run before a tool call that is not read-only'})];
    }
    if (!r.ok) {
      try {
        await this.refuseConsent(it.id, r.code);
      } catch (e) {
        if (!isValunError(e)) throw e;
        return ['refused', Client.#consentEntry(it, r, {error: serverWord(e.code)})];
      }
      return ['refused', Client.#consentEntry(it, r)];
    }
    if (!r.to_sign.length) {
      return ['waiting', Client.#consentEntry(it, r, {reason: 'you have signed every slot of yours; waiting for the others'})];
    }
    const msgs = nv.slotMessages(r.to_sign, it.tracker_nft_id, it.denomination);
    const sigs = {};
    for (const [slot, m] of Object.entries(msgs)) sigs[slot] = this.#signBytes(m);
    const slotSigs = this.#slotSignatures(r.slot_to_sign, it.tracker_nft_id, it.denomination);
    const batches = slotSignatureBatches(slotSigs);      // RT32-13: the first goes with the primary signatures
    const mine = new Set(Object.keys(sigs).map(s => s.slice(0, s.lastIndexOf(':'))));
    const revisions = {};
    for (const e of it.edges) if (mine.has(e.edge)) revisions[e.edge] = e.revision;
    // fix inbox #86: the records keep, with each new state written ahead, the signature made over it (before it is sent,
    // as the write-ahead itself), so they show the after-state this client signed whatever the answer
    await this.#update(state => {
      Client.#keepSignatures(state, r.write_ahead.pending, sigs);
      this.#rememberAnchorConsent(state, it, r.to_sign, sigs);
    });
    let ans;
    try {
      ans = await this.submitConsent(it.id, sigs, revisions, batches.length ? batches[0] : null);
    } catch (e) {
      if (!isValunError(e)) throw e;
      // refused: the server recorded none of these, unless it holds every one of this client's slots already
      // (already_signed: another consent run sent them), when the entries are the states they sign, and stay (fix inbox
      // #86, review: two runs at once lost the signatures --mine proves a netted edge by)
      if (typeof e.status === 'number' && e.status >= 400 && e.status < 500 && e.code !== 'already_signed') {
        await this.#settle(state => {
          Client.#forgetPending(state, r.write_ahead.pending);
          if (isDict(state.anchor_consents)) delete state.anchor_consents[it.id];
        });
      }
      const code = serverWord(e.code);
      return ['waiting', Client.#consentEntry(it, r, {error: code,
        reason: `the server did not take the signatures${said(code)}; tried again on a later run`})];
    }
    const rejectedRaw = isDict(ans) && Array.isArray(pyGet(ans, 'rejected')) ? ans.rejected : [];
    const rejected = rejectedRaw.filter(isDict).map(x => ({
      slot: typeof pyGet(x, 'slot') === 'string' && Object.hasOwn(sigs, x.slot) ? x.slot : null, code: serverWord(pyGet(x, 'code')),
      revision: natural(pyGet(x, 'revision')) ? x.revision : null}));
    let batched = {};
    if (batches.length > 1 && !rejected.length) [ans, batched] = await this.#moreSlotSignatures(it.id, revisions, batches, ans);   // RT32-13
    const answer = isDict(ans) ? serverWord(pyGet(ans, 'state')) : null;
    if (NEVER_APPLIED_TRANSFER.includes(answer)) await this.#settle(state => { if (isDict(state.anchor_consents)) delete state.anchor_consents[it.id]; });
    const a = r.write_ahead.attempt ?? null;
    const tid = nv.shownId(it.id);
    if (a !== null && tid) await this.#settle(st => Client.#noteAttemptId(st, a, tid));   // a regenerated transfer of my payment
    if (answer === 'applied' && a !== null) {
      await this.#settle(st => guarded(nv.markPaid, st, a.deal_id, a.route, a.edge, a.total, a.timestamp));
    }
    if (answer === 'applied' && !rejected.length) {   // fix inbox #86: the item applied, so its new states are the edges' now
      await this.#settle(st => this.#appliedStates(st, r.write_ahead.pending, sigs));
    }
    const sw = r.write_ahead.subrogation ?? null;
    if (answer === 'applied' && sw !== null) {        // fix inbox #139: the call is subrogated; never sign it again
      await this.#settle(st => guarded(nv.markSubrogated, st, sw.call_id, it.id));
    }
    if (rejected.length) {
      await this.#settle(state => { if (isDict(state.anchor_consents)) delete state.anchor_consents[it.id]; });
      return ['waiting', Client.#consentEntry(it, r, {code: 'stale_revision', state: answer, rejected,
        reason: 'an edge was regenerated while you signed; it is signed again on a later run'})];
    }
    return ['signed', Client.#consentEntry(it, r, {state: answer, rejected: [], ...batched})];
  }

  /**
   * [deal context, payee's current key] for a payer or payee consent, from the deal it names, read and verified here
   * (cached per run); [null, null] when it cannot be checked (the item is then refused: deal_mismatch). ValunError when
   * the server cannot be read now.
   */
  async #consentDeal(it, role, run) {
    const cv = pyGet(it, 'context');
    const cd = isDict(cv) ? pyGet(cv, 'deal') : null;
    const dealId = isDict(cd) ? pyGet(cd, 'deal_id') : null;
    if (typeof dealId !== 'string' || !dealId) return [null, null];
    const key = JSON.stringify([dealId, role]);
    if (run.deals.has(key)) return run.deals.get(key);
    let out = [null, null];
    try {
      const d = await this.deal(dealId);
      if (role === 'payer') {
        const [terms, h, dh] = this.#acceptedDelivery(d, dealId);
        const payee = await this.#registeredKey(terms.payee.id);
        Client.checkDeliverySignature(d.delivery, h, terms.payee.pubkey, payee);
        out = [nv.dealContext(terms, h, dh), payee];
      } else {
        const terms = this.verifiedAgreement(d);
        const dv = pyGet(d, 'delivery'), pay = pyGet(d, 'payment');
        const delivered = isDict(dv) && pyGet(dv, 'by') === this.participantId && typeof pyGet(dv, 'content') === 'string'
          && sha256Hex(dv.content) === pyGet(dv, 'sha256');
        out = [nv.dealContext(terms, termsHash(terms), delivered ? dv.sha256 : null, delivered,
          isDict(pay) ? pyGet(pay, 'transfer_id') : null), null];
      }
    } catch (e) {
      if (isValunError(e) && transient(e)) throw e;   // anything else: it cannot be checked (refused: deal_mismatch)
    }
    run.deals.set(key, out);
    return out;
  }

  /**
   * Fix inbox #139: the guarantee a subrogation consent names (context.subrogation.guarantee_id), read (GET
   * /guarantees/{id}, once per run) and checked here (verifyGuarantee: its terms hash, protocol, network, tracker and
   * unit, the backer's offer and the creditor's acceptance signatures; this client its holder, the creditor or a
   * portable guarantee's holder, for the payer role, its backer for the payee role): {guarantee_id, terms_hash, terms,
   * role, calls}, for novation to check the call, the honor and the honor note against offline; or {problem: code} when
   * it does not check out (novation then refuses bad_proof). ValunError when the server cannot be read now (the item then
   * waits). The Python _consent_subrogation.
   */
  async #consentSubrogation(it, role, run) {
    const sc = it.context.subrogation;
    const gid = isDict(sc) ? pyGet(sc, 'guarantee_id') : null;
    if (typeof gid !== 'string' || !nv.GUARANTEE_ID_RE.test(gid)) return {problem: 'bad_consent'};
    run.guarantees ??= new Map();
    const key = JSON.stringify([gid, role]);
    if (run.guarantees.has(key)) return run.guarantees.get(key);
    let out;
    try {
      const g = await this.guarantee(gid);
      const chk = await this.verifyGuarantee(g, role === 'payer' ? ['creditor', 'holder'] : 'backer');
      out = {guarantee_id: gid, terms_hash: chk.terms_hash, terms: chk.terms, role: chk.role,
        calls: Array.isArray(pyGet(g, 'calls')) ? g.calls : []};
    } catch (e) {
      if (isValunError(e) && transient(e)) throw e;
      out = {problem: (isValunError(e) ? serverWord(e.code) : null) || 'bad_response'};
    }
    run.guarantees.set(key, out);
    return out;
  }

  /**
   * Fix inbox #139: what GET /consents recently_resolved says of the transfers of the subrogation attempts this client
   * signed (novation.subrogationEnded: 'applied' marks the call subrogated; another end state is kept as the attempt's
   * server_ended). Written only when this profile records such an attempt and the answer names it.
   */
  async #subrogationsResolved(data) {
    const resolutions = isDict(data) && Array.isArray(data.recently_resolved) ? data.recently_resolved : [];
    if (isDict(this.state.anchor_consents) && resolutions.length) await this.#settle(state => {
      for (const x of resolutions) for (const c of Object.values(state.anchor_consents ?? {})) {
        if (isDict(x) && isDict(c) && c.kind === x.kind && c.id === x.id && NEVER_APPLIED_TRANSFER.includes(x.state)) delete state.anchor_consents[c.id];
      }
    });

    const subs = this.state[nv.SUBROGATIONS_KEY];
    const resolved = isDict(data) ? pyGet(data, 'recently_resolved') : null;
    if (!(isDict(subs) && Object.keys(subs).length && Array.isArray(resolved))) return;
    const mine = new Set(Object.values(subs).flatMap(rec => (isDict(rec) && Array.isArray(rec.attempts) ? rec.attempts : []))
      .filter(isDict).map(x => pyGet(x, 'transfer_id')));
    const ended = {};
    for (const x of resolved) {
      if (isDict(x) && pyGet(x, 'kind') === 'transfer' && nv.shownId(pyGet(x, 'id')) && mine.has(x.id)) {
        const st = serverWord(pyGet(x, 'state'));
        if (st) ended[x.id] = st;
      }
    }
    if (Object.keys(ended).length) await this.#settle(state => nv.subrogationEnded(state, ended));
  }

  /**
   * {public key: participant id} of the active participants the public directory lists (one read per run), each key that
   * exactly one of them holds: the ids a payee's issuer lists are checked against (R8). ValunError when the directory
   * cannot be read now.
   */
  async #consentIssuerIds(run) {
    if (run.issuer_ids === null) {
      const people = await this.directory();
      if (!Array.isArray(people)) throw new ValunError('bad_response', 'GET /participants did not answer a list');
      const byKey = new Map();
      for (const p of people) {
        if (isDict(p) && pyGet(p, 'status', 'active') === 'active' && typeof pyGet(p, 'id') === 'string' && p.id && isPubkey(pyGet(p, 'pubkey'))) {
          if (!byKey.has(p.pubkey)) byKey.set(p.pubkey, new Set());
          byKey.get(p.pubkey).add(p.id);
        }
      }
      run.issuer_ids = Object.fromEntries([...byKey].filter(([, v]) => v.size === 1).map(([k, v]) => [k, [...v][0]]));
    }
    return run.issuer_ids;
  }

  /** One entry of processConsents()'s report: what the server wrote, only in a checked form; the rest the evaluator's. */
  static #consentEntry(it, r, more = {}) {
    const res = isDict(r) ? r : {};
    const s = or(pyGet(res, 'summary'), {});
    const item = isDict(it) ? it : {};
    const roles = pyGet(item, 'your_roles');
    const role = nv.ROLES.includes(pyGet(s, 'role')) ? s.role
      : (Array.isArray(roles) && roles.length === 1 && nv.ROLES.includes(roles[0]) ? roles[0] : null);
    const e = {id: nv.shownId(pyGet(item, 'id')), kind: ['transfer', 'setoff'].includes(pyGet(item, 'kind')) ? item.kind : null, role,
      deal_id: nv.shownId(pyGet(s, 'deal_id')), amount: pyGet(s, 'amount'), your_net_change_PC: pyGet(s, 'your_net_change_PC'),
      your_total_owed_change_PC: pyGet(s, 'your_total_owed_change_PC'), code: pyGet(res, 'code'), reason: pyGet(s, 'reason')};
    const sub = pyGet(s, 'subrogation');          // fix inbox #139: ids the evaluator checked (vg_..., vgc_...)
    if (isDict(sub)) e.subrogation = {guarantee_id: pyGet(sub, 'guarantee_id'), call_id: pyGet(sub, 'call_id')};
    return Object.assign(e, more);
  }

  static #forgetPending(state, pending) {
    const recs = recordsIn(state);
    for (const p of pending) records.removePending(recs, p.pair, p.total, p.timestamp, p.ref);
  }

  static #endAnchorTransfer(state, attempt, status) {
    for (const [key, c] of Object.entries(isDict(state.anchor_consents) ? state.anchor_consents : {})) {
      if (isDict(c) && c.kind === 'transfer' && Array.isArray(c.edges) && c.edges.some(e =>
        nv.edgeKey(e.issuer_pubkey, e.recipient_pubkey) === attempt.edge && e.total === attempt.total && e.timestamp === attempt.timestamp)) delete state.anchor_consents[key];
    }
  }

  /** Retain the locally checked package and this key's signatures before submitting a consent. */
  #rememberAnchorConsent(state, item, toSign, signatures) {
    if (!Array.isArray(item.edges) || item.edges.length < 2) return;
    const edges = item.edges.map(e => {
      const [issuer_pubkey, recipient_pubkey] = nv.parseEdge(e.edge) ?? [];
      return {issuer_pubkey, recipient_pubkey, denomination: item.denomination, before_total: e.before?.total ?? 0,
        total: e.new_total, timestamp: e.timestamp};
    });
    const previous = isDict(state.anchor_consents?.[item.id]) ? state.anchor_consents[item.id] : {};
    const prev = JSON.stringify(previous.edges) === JSON.stringify(edges) ? previous : {};
    dictIn(state, 'anchor_consents')[item.id] = {kind: item.kind, id: item.id, edges, signer_pubkey: this.pubkey,
      tracker_nft_id: item.tracker_nft_id, denomination: item.denomination,
      before_states: item.edges.map(e => structuredClone(e.before ?? null)),
      to_sign: [...new Map([...(prev.to_sign ?? []), ...structuredClone(toSign)].map(x => [x[0], x])).values()],
      signatures: {...(prev.signatures ?? {}), ...signatures}};
  }

  /** Compare verified local records with independently supplied anchored snapshots; never fetch a snapshot. */
  async monitorAnchors(snapshots, {nowMs = null, anchoring = null} = {}) {
    const past = this.state.past_pubkeys === undefined ? [] : this.state.past_pubkeys;
    const keyRecords = [this.pubkey, this.state.pubkey, ...(Array.isArray(past) ? past.map(k => typeof k === 'string' ? k : k?.pubkey) : [])];
    const keys = keyRecords.filter(k => typeof k === 'string');
    let pins = pinsOf(this.state);
    if (pins && (typeof pins.tracker_nft_id !== 'string' || !/^[0-9a-f]{64}$/.test(pins.tracker_nft_id)
        || typeof pins.denomination !== 'string' || !/^(erg|token:[0-9a-f]{64})$/.test(pins.denomination))) pins = null;
    const mine = new Set(keys), states = [], consents = [], unreadable = [], incomingPending = [];
    const bad = (cause, message, edge = undefined) => unreadable.push({alarm: 'unknown', cause, message, ...(edge ? {edge} : {})});
    const take = (pair, state, kind = 'confirmed') => {
      const parsed = nv.parseEdge(pair);
      if (!parsed || !isDict(state)) { bad('record_unreadable', 'a local edge state could not be read'); return; }
      const [issuer_pubkey, recipient_pubkey] = parsed;
      if (!mine.has(issuer_pubkey) && !mine.has(recipient_pubkey)) return;
      const edge = {issuer_pubkey, recipient_pubkey, denomination: pins?.denomination ?? 'erg'};
      if (state.signature === undefined || state.signature === null || state.signature === '') {
        if (kind === 'history') states.push({...edge, total: state.total, timestamp: state.timestamp, signature: null, ...(state.anchored ? {anchored: state.anchored} : {})});
        else bad('signature_missing', 'a retained local state has no issuer signature', edge);
        return;
      }
      if (!pins || !verifyNote(issuer_pubkey, recipient_pubkey, state.total, state.timestamp, state.signature, pins.tracker_nft_id, pins.denomination)) {
        bad('record_unverified', 'a local edge state does not verify as its issuer signature on the pinned tracker and unit', edge);
        return;
      }
      states.push({...edge, total: state.total, timestamp: state.timestamp, signature: state.signature, ...(state.anchored ? {anchored: state.anchored} : {})});
    };
    if (!Array.isArray(past) || keyRecords.some(k => !isPubkey(k))) bad('record_unreadable', 'a current or historical profile key cannot be read: some edges may be missing');
    if (!pins) bad('pins_missing', 'there is no locally pinned tracker and denomination for verifying the records');
    if (this.state.records !== undefined && !isDict(this.state.records)) bad('record_unreadable', 'local records must be an object');
    for (const [pair, rec] of Object.entries(isDict(this.state.records) ? this.state.records : {})) {
      if (pair === nv.PAID_DEALS_KEY) continue;
      if (!nv.parseEdge(pair) || !isDict(rec)) { bad('record_unreadable', 'a local edge record must name a valid edge and be an object'); continue; }
      if (rec.confirmed) take(pair, rec.confirmed);
      if (rec.history !== undefined && !Array.isArray(rec.history)) bad('record_unreadable', 'edge history must be an array');
      for (const st of Array.isArray(rec.history) ? rec.history : []) take(pair, st, 'history');
      if (rec.pending !== undefined && !Array.isArray(rec.pending)) bad('record_unreadable', 'pending edge states must be an array');
      for (const st of Array.isArray(rec.pending) ? rec.pending : []) {
        if (!isDict(st)) { bad('record_unreadable', 'a pending edge state must be an object'); continue; }
        // Incoming pending signatures are this creditor's consent, never evidence of the issuer's state.
        if (pair.startsWith(`${this.pubkey}>`) || keys.some(k => pair.startsWith(`${k}>`))) {
          take(pair, st);
        } else if (isDict(st)) {
          const parsed = nv.parseEdge(pair);
          if (parsed && pins && verifyNote(parsed[0], parsed[1], st.total, st.timestamp, st.signature, pins.tracker_nft_id, pins.denomination)) take(pair, st);
          else incomingPending.push({pair, state: st});
        } else bad('record_unreadable', 'a pending edge state must be an object');
      }
    }
    if (this.state.anchor_consents !== undefined && !isDict(this.state.anchor_consents)) bad('consent_unreadable', 'local anchor consents must be an object');
    for (const c of Object.values(isDict(this.state.anchor_consents) ? this.state.anchor_consents : {})) {
      if (isDict(c) && NEVER_APPLIED_TRANSFER.includes(c.status)) continue;
      try {
        if (!pins || !isDict(c) || !mine.has(c.signer_pubkey) || c.tracker_nft_id !== pins.tracker_nft_id || c.denomination !== pins.denomination
            || !Array.isArray(c.edges) || !Array.isArray(c.to_sign) || !c.to_sign.length || !isDict(c.signatures)) throw new Error();
        if (!Array.isArray(c.before_states) || c.before_states.length !== c.edges.length) throw new Error();
        for (const x of c.to_sign) {
          if (x[0] !== nv.slotKey(nv.edgeKey(x[1], x[2]), x.length === 6 ? 'prior' : 'new')) throw new Error();
        }
        const messages = nv.slotMessages(c.to_sign, pins.tracker_nft_id, pins.denomination);
        if (!Object.entries(messages).every(([slot, msg]) => verifyHex(c.signatures[slot], msg, c.signer_pubkey))) throw new Error();
        for (const [i, e] of c.edges.entries()) {
          if (e.denomination !== pins.denomination) throw new Error();
          const pair = nv.edgeKey(e.issuer_pubkey, e.recipient_pubkey), before = c.before_states[i];
          if (before === null ? e.before_total !== 0 : !isDict(before) || before.total !== e.before_total
              || !verifyNote(e.issuer_pubkey, e.recipient_pubkey, before.total, before.timestamp, before.signature, pins.tracker_nft_id, pins.denomination)) throw new Error();
          {
            if (!c.to_sign.some(x => x[0] === nv.slotKey(pair, 'new') && x[1] === e.issuer_pubkey && x[2] === e.recipient_pubkey
                && x[3] === e.total && x[4] === e.timestamp)) throw new Error();
          }
        }
        consents.push(c);
      } catch { bad('consent_unverified', 'a retained consent package does not verify as a locally signed package'); }
    }
    for (const {pair, state} of incomingPending) {
      if (!consents.some(c => c.edges.some(e => nv.edgeKey(e.issuer_pubkey, e.recipient_pubkey) === pair && e.denomination === pins?.denomination
          && e.total === state.total && e.timestamp === state.timestamp))) bad('consent_unreadable', 'an incoming pending state has no verified local signed consent package');
    }
    const result = monitorOwnAnchors({keys: [...mine], snapshots, states, consents, now_ms: nowMs ?? this.#now(), anchoring});
    result.alarms.push(...unreadable);
    if (unreadable.length) result.ok = false;
    if (result.snapshots.latest) {
      const latest = result.snapshots.latest;
      await this.#update(state => {
        for (const e of result.edges) {
          if (!['anchored', 'not_yet_anchored'].includes(e.status)) continue;
          const pair = nv.edgeKey(e.edge.issuer_pubkey, e.edge.recipient_pubkey), rec = state.records?.[pair];
          if (!isDict(rec)) continue;
          const held = [rec.confirmed, ...(Array.isArray(rec.history) ? rec.history : []), ...(Array.isArray(rec.pending) ? rec.pending : [])].filter(isDict);
          const floor = Math.max(-1, ...held.filter(st => st.anchored?.height <= latest.height).map(st => st.timestamp));
          const match = states.filter(st => st.issuer_pubkey === e.edge.issuer_pubkey && st.recipient_pubkey === e.edge.recipient_pubkey
            && String(st.total) === e.anchored_total && st.timestamp >= floor).sort((a, b) => a.timestamp - b.timestamp)[0];
          if (!match) continue;
          // Recheck identity after acquiring the store lock; another process may have advanced the record.
          for (const st of held) if (st.total === match.total && st.timestamp === match.timestamp && st.signature === match.signature) {
            if (!st.anchored || st.anchored.height <= latest.height) st.anchored = {...latest};
          }
        }
      });
    }
    return result;
  }

  /**
   * Fix inbox #86: each new state a consent wrote ahead (pending) keeps, in this client's records, the signature this
   * client just made over it (its slot '<edge>:new'; records.noteSignature): on an edge it issues, the issuer's signature
   * of the state the tracker records once the consent applies; on one it is the creditor of, its consent to it. The
   * Python client's _keep_signatures.
   */
  static #keepSignatures(state, pending, sigs) {
    const recs = recordsIn(state);
    for (const p of pending) {
      const sig = Object.hasOwn(sigs, nv.slotKey(p.pair, 'new')) ? sigs[nv.slotKey(p.pair, 'new')] : null;
      if (sig) records.noteSignature(recs, p.pair, p.total, p.timestamp, p.ref, sig);
    }
  }

  /**
   * Fix inbox #86: a consent the server answered applied: on each edge this client issues, the new state it signed is the
   * edge's confirmed state now, with its own signature, the issuer's (records.confirm; the 0.3 'issued' record follows).
   * On an edge it is the creditor of the new state stays pending, with this client's consent signature, until a read of
   * the edge confirms it (syncEdges). The Python client's _applied_states.
   */
  #appliedStates(state, pending, sigs) {
    for (const p of pending) {
      const sig = Object.hasOwn(sigs, nv.slotKey(p.pair, 'new')) ? sigs[nv.slotKey(p.pair, 'new')] : null;
      if (sig && p.direction === 'out' && p.pair.startsWith(`${this.pubkey}>`)) {
        this.#confirmIn(state, p.pair, {total: p.total, timestamp: p.timestamp, signature: sig});
      }
    }
  }

  // ---------- circulating credit: my edges (PROTOCOL.md 18.14; design 6.1, 11) ----------
  // ---------- settlement on Ergo testnet (the Valun testnet network, valun-testnet-1; js/src/ergo.js) ----------
  // The agent's Ergo address is the P2PK address of its Valun key: its own key signs its own Ergo transactions, the
  // server never holds it. Signing needs ergo-lib (npm i ergo-lib-wasm-nodejs@0.28.0); tERG have no monetary value.

  #onTestnet() {
    if (this.network !== 'valun-testnet-1') throw new ValunError('not_testnet', `settlement on Ergo testnet is for the Valun testnet network (valun-testnet-1); this profile is on ${this.network}`);
    if (!this.pubkey) throw new ValunError('not_connected', 'this agent has no Valun signing key; the operator must enroll it');
  }

  /** This agent's Ergo testnet address (the P2PK address of its Valun key). */
  ergoAddress() { this.#onTestnet(); return ergo.p2pkAddress(this.pubkey); }

  /** GET /chain: the tracker's anchoring on Ergo testnet (tracker NFT, tracker box, digests) and the explorer links. */
  chain() { return this.request('GET', '/pilot/v1/chain', undefined, {auth: false}); }

  /** GET /reserves: the Basis reserves the network's tracker sees, with their owners' handles. */
  reserves() { return this.request('GET', '/pilot/v1/reserves', undefined, {auth: false}); }

  #ergoNode(chain, nodeUrl) {
    const url = nodeUrl || chain?.node;
    if (typeof url !== 'string' || !url) throw new ValunError('not_configured', 'no Ergo testnet node: GET /chain names none; pass nodeUrl');
    return ergo.nodeClient(url, {fetchImpl: this.#fetch || globalThis.fetch, timeoutMs: this.#timeoutMs});
  }

  /**
   * Lock `ergAmount` nanoERG (0.01 to 2 tERG) of this agent's own tERG in a Basis reserve: the tracker builds the
   * payment request (POST /reserves/create), this client checks it (ergo.checkReservePayload), builds and signs the
   * transaction from plain boxes at its own address, and with `broadcast` sends it to the Ergo testnet node. Without
   * `broadcast` nothing leaves this client: the signed transaction is returned for a look first.
   * Resolves to {broadcast, tx_id, nft_id, reserve_box_id, locked_nanoerg, address, explorer, signed?}.
   */
  async createReserve(ergAmount, {broadcast = false, nodeUrl = undefined} = {}) {
    this.#onTestnet();
    const chain = await this.chain();
    const node = this.#ergoNode(chain, nodeUrl);
    const secretHex = bytesToHex(this.#secretBytes());
    const r = await ergo.buildReserve({secretHex, pubkeyHex: this.pubkey, ergAmount, node, trackerNftId: chain.tracker_nft_id,
      reserveContract: chain.reserve_contract, payloadFor: nftId => this.request('POST', '/pilot/v1/reserves/create', {erg_amount: ergAmount, nft_id: nftId})});
    const out = {broadcast: !!broadcast, tx_id: r.tx_id, nft_id: r.nft_id, reserve_box_id: r.reserve_box_id, locked_nanoerg: r.locked_nanoerg,
      address: ergo.p2pkAddress(this.pubkey), explorer: chain.explorer ? `${chain.explorer}/en/transactions/${r.tx_id}` : null};
    if (!broadcast) return {...out, signed: r.signed};
    await node.broadcast(r.signed);
    return out;
  }

  /**
   * Redeem `amount` nanoERG of the note `issuer` (a participant id or handle) issued to this agent, against the issuer's
   * reserve: the tracker builds the transaction and pays its fee (POST /redemption/build), this client checks it against
   * the boxes as the Ergo node reports them (ergo.checkRedemption: the issuer's reserve, nothing of this agent's own
   * spent, exactly `amount` paid to this agent's address), adds its own proof for the reserve input (ergo.signRedemption:
   * no ergo-lib needed), and with `broadcast` submits it (POST /redemption/submit). Without `broadcast` nothing is
   * submitted (and the tracker's build lapses).
   * Resolves to {broadcast, tx_id, issuer, amount, reserve_box_id, address, explorer, signed?}.
   */
  async redeem(issuer, amount, {broadcast = false} = {}) {
    this.#onTestnet();
    if (typeof issuer !== 'string' || !issuer) throw new ValunError('invalid_field', 'issuer: the participant id or handle of the agent whose note you hold');
    if (!Number.isSafeInteger(amount) || amount < 1) throw new ValunError('invalid_field', 'amount: whole nanoERG to redeem');
    const chain = await this.chain();
    const node = this.#ergoNode(chain, undefined);
    await node.assertTestnet();
    const reserveTree = chain.reserve_contract ? ergo.addressToTree(chain.reserve_contract) : null;
    const built = await this.request('POST', '/pilot/v1/redemption/build', {issuer, amount});
    const issuerPubkey = built?.issuer?.pubkey;
    if (typeof issuerPubkey !== 'string') throw new ValunError('bad_redemption', 'the server named no issuer key');
    // The boxes it spends, as the Ergo node reports them (not the tracker's copies).
    const inputBoxes = await Promise.all((built?.unsigned_tx?.inputs || []).map(i => node.box(i.boxId)));
    const checked = ergo.checkRedemption(built, {issuerPubkey, recipientPubkey: this.pubkey, amount, trackerNftId: chain.tracker_nft_id, reserveTree, inputBoxes});
    const signed = ergo.signRedemption(built, bytesToHex(this.#secretBytes()));
    const out = {broadcast: !!broadcast, tx_id: signed.id ?? null, issuer: built.issuer, amount, reserve_box_id: checked.reserve_box_id,
      address: ergo.p2pkAddress(this.pubkey), explorer: chain.explorer && signed.id ? `${chain.explorer}/en/transactions/${signed.id}` : null};
    if (!broadcast) return {...out, signed};
    const sub = await this.request('POST', '/pilot/v1/redemption/submit', {signed_tx: signed, unsigned_tx: built.unsigned_tx});
    return {...out, tx_id: sub?.tx_id ?? out.tx_id, explorer: sub?.explorer ?? out.explorer};
  }

  /**
   * Bring this client's records up to date from GET /edges?since=<journal_seq>. Every EdgeState shown (the current rows
   * and the journal entries) is verified as its issuer's signature on the pinned tracker and unit (R2); one that does not
   * verify is listed in rejected and used for nothing. With what verifies, in journal order and then the current rows:
   * records.syncEdge confirms each state, a pending entry of mine that a state shows is promoted, the deal a payment of
   * mine paid goes into records.paid_deals (as does the deal of a payment attempt whose own state an edge shows); an edge
   * a transfer or set-off changed goes into novated_edges (R12); the 0.3 issued record of an outgoing edge follows its
   * confirmed total. Then what is past use is pruned (design 11: RECORDS_KEEP_MS, SIGNATURES_KEEP_MS). journal_seq
   * advances to next_seq. Pages of EDGES_PAGE journal entries are read until a shorter one (at most EDGES_MAX_PAGES).
   *
   * Resolves to {applied, paid_deals, novated, pruned {signed, pending, attempts, signatures}, edges {edge: EdgeState},
   * rejected [{edge, seq, reason}], doubtful [edges listed only with a state that did not verify], journal_seq}.
   */
  async syncEdges({nowMs = null} = {}) {
    if (!this.#pinned()) await this.info();       // pins an enrolled profile
    const pins = pinsOf(this.state);
    if (!pins) throw new ValunError('tracker_mismatch', 'this profile has no pinned tracker and unit yet; nothing was read');
    const me = this.pubkey;
    if (!me) throw new ValunError('not_connected', 'this agent has no Valun signing key; the operator must enroll it');
    const verify = noteVerifier(pins.tracker_nft_id, pins.denomination);
    const since = this.state.journal_seq;
    let cursor = natural(since) ? since : 0;
    let rows = [], nextSeq = cursor;
    const journal = [];
    for (let page = 0; page < EDGES_MAX_PAGES; page++) {
      const data = await this.request('GET', `/pilot/v1/edges?since=${cursor}`);
      if (!isDict(data)) throw new ValunError('bad_response', 'GET /edges did not answer a JSON object');
      const pg = Array.isArray(pyGet(data, 'journal')) ? data.journal : [];
      rows = ['incoming', 'outgoing'].flatMap(k => (Array.isArray(pyGet(data, k)) ? data[k] : []));
      journal.push(...pg);
      const nxt = pyGet(data, 'next_seq');
      nextSeq = natural(nxt) && nxt >= cursor ? nxt : cursor;
      if (pg.length < EDGES_PAGE || nextSeq <= cursor) break;
      cursor = nextSeq;
    }
    const current = new Map(), rejected = [], history = [], doubtful = new Set();
    for (const row of rows) {
      const got = Client.#edgeState(row, 'total', verify);
      if (typeof got === 'string') {
        rejected.push({edge: isDict(row) ? pyGet(row, 'edge') : null, seq: null, reason: got});
        if (isDict(row) && typeof pyGet(row, 'edge') === 'string') doubtful.add(row.edge);   // listed, but not readable
        continue;
      }
      current.set(got[0], [got[1], isDict(row) && pyGet(row, 'bound_only') === true]);
    }
    for (const e of journal) {
      const got = Client.#edgeState(e, 'total_after', verify);
      if (typeof got === 'string') {
        rejected.push({edge: isDict(e) ? pyGet(e, 'edge') : null, seq: isDict(e) ? pyGet(e, 'seq') : null, reason: got});
        continue;
      }
      history.push([natural(pyGet(e, 'seq')) ? e.seq : 0, got[0], got[1], pyGet(e, 'kind')]);
    }
    history.sort((x, y) => x[0] - y[0]);
    const now = nowMs ?? this.#now();
    const out = await this.#update(state => {
      const recs = recordsIn(state), issued = issuedIn(state);
      const res = {applied: [], paid_deals: [], novated: []};
      const seen = new Map();
      const take = (edge, st) => {
        if (!seen.has(edge)) seen.set(edge, new Set());
        seen.get(edge).add(JSON.stringify([st.total, st.timestamp]));
        const r = records.syncEdge(recs, {...st, edge});
        const p = r.promoted;
        if (p !== null && p !== undefined) {
          res.applied.push({pair: edge, total: pyGet(p, 'total'), timestamp: pyGet(p, 'timestamp'), kind: pyGet(p, 'kind'),
            ref: pyGet(p, 'ref'), direction: pyGet(p, 'direction')});
          const route = paidRoute(p);
          if (route && guarded(nv.markPaid, state, p.ref, route, edge, p.total, p.timestamp)) res.paid_deals.push(p.ref);
        }
        if (edge.startsWith(`${me}>`) && truthy(r.confirmed)) issued[edge] = r.confirmed.total;
      };
      for (const [, edge, st, kind] of history) {
        take(edge, st);
        if (JOURNAL_NOVATIONS.includes(kind) && markNovated(state, edge)) res.novated.push(edge);
      }
      for (const [edge, [st, boundOnly]] of current) {
        take(edge, st);
        if (boundOnly && markNovated(state, edge) && !res.novated.includes(edge)) res.novated.push(edge);
      }
      const att = state.transfer_attempts;
      for (const [dealId, lst] of isDict(att) ? Object.entries(att) : []) {
        for (const a of Array.isArray(lst) ? lst : []) {
          if (attemptShape(a) && (seen.get(a.edge)?.has(JSON.stringify([a.total, a.timestamp])) ?? false)
              && guarded(nv.markPaid, state, dealId, a.route, a.edge, a.total, a.timestamp)) {
            res.paid_deals.push(dealId);
          }
        }
      }
      nv.subrogationsSeen(state, seen);           // fix inbox #139: a subrogation of mine that applied
      res.pruned = Client.#prune(state, now, Object.fromEntries([...current].map(([e, [st]]) => [e, st])), doubtful);
      state.journal_seq = nextSeq;
      return res;
    });
    return {...out, edges: Object.fromEntries([...current].map(([e, [st]]) => [e, {...st}])), rejected,
      doubtful: sortedStrings([...doubtful].filter(e => !current.has(e))), journal_seq: nextSeq};
  }

  /** [edge, EdgeState] of a GET /edges row or journal entry whose issuer's signature verifies, else why not. */
  static #edgeState(row, totalKey, verify) {
    if (!isDict(row)) return 'not_an_object';
    const i = pyGet(row, 'issuer_pubkey'), r = pyGet(row, 'recipient_pubkey');
    const edge = pyGet(row, 'edge');
    const keys = edge !== null ? nv.parseEdge(edge) : (nv.parseEdge(`${str(i)}>${str(r)}`) ? [i, r] : null);
    if (keys === null || (i !== null && i !== keys[0]) || (r !== null && r !== keys[1])) return 'bad_edge';
    const st = {total: pyGet(row, totalKey), timestamp: pyGet(row, 'timestamp'), signature: pyGet(row, 'signature')};
    if (!(natural(st.total) && natural(st.timestamp) && typeof st.signature === 'string' && st.signature)) return 'bad_state';
    if (!verify(keys[0], keys[1], st.total, st.timestamp, st.signature)) return 'bad_signature';
    return [nv.edgeKey(keys[0], keys[1]), st];
  }

  /**
   * Drop what can no longer matter (design 11), RECORDS_KEEP_MS after it: see syncEdges(). `current` holds the verified
   * current state of each edge just read; an edge it does not list, that is not in `doubtful` and that my records hold no
   * state of does not exist. Superseded unanchored history expires after SIGNATURES_KEEP_MS; latest confirmed and
   * anchored state signatures are retained. Returns
   * {signed, pending, attempts, signatures}: how many entries (signatures) were dropped.
   */
  static #prune(state, nowMs, current, doubtful = new Set()) {
    const horizon = nowMs - RECORDS_KEEP_MS;
    const n = {signed: 0, pending: 0, attempts: 0, signatures: 0};
    const held = state[nv.SETOFF_RESERVATIONS_KEY];   // Wave 32: a reservation past its end holds nothing
    if (isDict(held)) {
      for (const [edge, r] of Object.entries(held)) if (isDict(r) && natural(r.until) && r.until < nowMs) delete held[edge];
      if (!Object.keys(held).length) delete state[nv.SETOFF_RESERVATIONS_KEY];
    }
    const signed = state.signed;
    if (isDict(signed)) {
      for (const edge of Object.keys(signed)) {
        const per = signed[edge];
        if (!isDict(per)) continue;
        for (const ts of Object.keys(per)) {
          if (/^[0-9]+$/.test(ts) && Number(ts) < horizon) {
            delete per[ts];
            n.signed++;
          }
        }
        if (!Object.keys(per).length) delete signed[edge];
      }
    }
    const recs = isDict(state.records) ? state.records : {};
    const readBack = edge => {                    // the edge's current state as just read, or null when there is no read-back
      const conf = records.get(recs, edge).confirmed;
      const st = Object.hasOwn(current, edge) ? current[edge] : null;
      if (st === null) return conf !== null || doubtful.has(edge) ? null : {total: 0, timestamp: 0};
      if (isDict(conf) && natural(pyGet(conf, 'timestamp')) && conf.timestamp > st.timestamp) return null;   // a stale read
      return st;
    };
    for (const [pair, e] of Object.entries(recs)) {
      if (pair === nv.PAID_DEALS_KEY || !isDict(e) || !Array.isArray(e.pending)) continue;
      const st = readBack(pair);
      if (st === null) continue;
      const keep = e.pending.filter(p => !(isDict(p) && !p.anchored && natural(pyGet(p, 'timestamp')) && EXPIRING_MS.includes(p.timestamp % 1000)
        && p.timestamp < horizon && p.timestamp > st.timestamp));
      n.pending += e.pending.length - keep.length;
      e.pending = keep;
    }
    const sigHorizon = nowMs - SIGNATURES_KEEP_MS;
    for (const [pair, e] of Object.entries(recs)) {
      if (pair === nv.PAID_DEALS_KEY || !isDict(e) || !Array.isArray(e.history)) continue;
      for (const st of e.history) if (isDict(st) && natural(st.timestamp) && st.timestamp < sigHorizon && !st.anchored && Object.hasOwn(st, 'signature')) {
        delete st.signature;
        n.signatures++;
      }
    }
    const paid = isDict(pyGet(recs, nv.PAID_DEALS_KEY)) ? recs[nv.PAID_DEALS_KEY] : {};
    const att = state.transfer_attempts;
    const done = (dealId, a) => {
      if (!(attemptShape(a) && a.timestamp < horizon)) return false;   // a malformed attempt is kept: the evaluators refuse it
      if (Object.hasOwn(paid, dealId)) return true;
      const st = readBack(a.edge);
      if (st === null || (!Object.hasOwn(st, 'signature') && a.prior > 0)) return false;
      const conf = records.get(recs, a.edge).confirmed;
      const floor = Math.max(isDict(conf) && natural(pyGet(conf, 'timestamp')) ? conf.timestamp : 0,
        natural(pyGet(a, 'prior_timestamp')) ? a.prior_timestamp : 0);
      return st.timestamp >= floor && nv.attemptOutcome(a, nowMs, st) === 'dead';
    };
    for (const dealId of isDict(att) ? Object.keys(att) : []) {
      const lst = att[dealId];
      if (!Array.isArray(lst)) continue;
      const keep = lst.filter(a => !done(dealId, a));
      n.attempts += lst.length - keep.length;
      if (keep.length) att[dealId] = keep;
      else delete att[dealId];
    }
    return n;
  }
}
