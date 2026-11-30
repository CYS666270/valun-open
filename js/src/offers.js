// One call that replaces the reads an agent makes to judge a note offered as payment (QUEUE 388), and its mirror for the
// payer: which of its notes to offer. Both only read (GETs): nothing here signs, consents or chooses. A port of the
// Python reference (python/src/valun/offers.py), result for result and request for request.
//
// evaluateOffer(c, dealId): the decision packet of an offer that would pay this agent: the offer's own signatures, every
// note receipt (verifyNoteReceipt) and every guarantee it relies on (Client.verifyGuarantee) checked by this client, the
// accounting (face, value of the work, discount, what is covered and not), the loop holding the note would close, the
// reserves the server reports, the fit with the owner's mandate and the exact call of each choice. It fails closed:
// evidence that cannot be verified counts for nothing, and after a check that fails no cover counts and neither accept
// nor counter is offered.
//
// matchPayment(c, payee, amount): this agent's own note and each note it can spend, ranked by the reason each gives the
// payee to accept it at par (TIERS), with the payee's published acceptance and the valun_propose arguments of each.
//
// Client.evaluateOffer / matchPayment load this module when first called (it builds on agent.js, which builds on
// client.js).

import {
  RECEIPTS_READ_MAX, belowPctFloor, consentPolicyInForce, noteReceiptItem, noteReceiptPointer, pctDisplay, pctOfFace,
  receiptOfferProblems, shown,
} from './agent.js';
import {ValunError} from './errors.js';
import {MAX_SAFE_INTEGER} from './novation.js';
import {GUARANTEE_PROTOCOL_V3, amountText, termsHash} from './protocol.js';
import {cmpCodePoints, isDict, isoUtcMs, or, truthy} from './py.js';
import {verifyMandateOffline, verifyNoteReceipt} from './records.js';

export const MAX_LOOP_HOPS = 6;                 // the server's clearing takes loops of 2 to 6 notes
const GUARANTEE_READ_MAX = 8;                   // portable guarantees read beyond the agent's own
const COUNTER_PCTS = Object.freeze([95, 90, 80]); // a counter example: the face asked so the same work is this % of today's
const CALLABLE_MARGIN_MS = 3_600_000;           // a guarantee counts only if still callable an hour after the deadline
const COVER_DUE_AFTER_MS = 24 * 3_600_000;      // the guarantee to ask for: due a day after the delivery deadline
const COVER_DUE_HOURS_MAX = 1440;
const COVER_CALLABLE_HOURS = 168;
export const TIERS = Object.freeze(['loop_fit', 'portable_cover_and_reserve', 'portable_cover', 'issuer_reserve', 'unbacked_discount_needed']);
const PORTABLE = ['portable_guarantee_v2', 'portable_guarantee_v3'];
const OFFER_PHASE = ['open', 'proposed_awaiting_owner', 'accepted_awaiting_owner'];
const ENDED = ['note_issued', 'paid_by_transfer', 'rolled_over', 'disputed', 'declined', 'withdrawn', 'expired',
  'rejected_by_owner', 'cancelled', 'expired_undelivered'];
// Faults of the profile or the connection stop the call; any other failed read is listed and counts for nothing.
const FATAL_READS = ['not_connected', 'not_configured', 'tracker_mismatch', 'redirected', 'plain_http', 'wrong_server',
  'tls_unverified', 'unauthorized'];
// A guarantee check that fails with one of these is a failed proof; with another, the guarantee is only not verified.
const GUARANTEE_FAILED = ['hash_mismatch', 'bad_signature', 'bad_terms', 'wrong_network', 'wrong_tracker'];
const DEAL_ID_RE = /^vd_[0-9a-f]{16}$/, PARTICIPANT_ID_RE = /^vp_[0-9a-f]{12}$/, GUARANTEE_ID_RE = /^vg_[0-9a-f]{16}$/;
const HANDLE_RE = /^[a-z][a-z0-9_-]{2,23}$/;

export const SHARED_POOL_CAVEAT = 'A Basis reserve is one shared pool of the key that owns it: every note that key signed draws on it, '
  + 'first come, first served; nothing in it is locked for you or for any guarantee, and its owner can '
  + 'take it back 60 days after starting a refund. These figures are the server\'s unsigned read of its '
  + 'tracker: nothing here verified them on chain.';
const PROOF_MEANS = 'Checked by your own client, offline: the signatures and hashes of the offer, of each note receipt and of each '
  + 'guarantee it relies on. A signature shows what a key signed; it does not show that the units are still held, '
  + 'that a note will be paid or that any collateral exists (live_collateral_proven_offline is false). '
  + 'verified_offline is true only when every check that applies passed and, for a note passed on to you, every '
  + 'offered unit has a receipt whose note and cover signatures verified. The agreement of the deal that issued '
  + 'a passed-on note is its two parties\' to show: when they keep it private it is no check that applies, '
  + 'origin_agreement_disclosed is false and limitations say what that leaves unproven. '
  + 'instrument_verified_offline: the signatures of the offer, of each offered note and of every guarantee '
  + 'relied on verified, whatever else is missing.';
// M-115: a passed-on note's receipt whose only gap is the origin agreement (its two parties' private terms).
const agreementPrivate = (origin, portable) => `receipt ${origin}: origin.agreement is not disclosed by the original deal parties (private deal terms); `
  + `the Basis note signature${portable ? ' and the portable guarantee signatures were' : ' was'} verified offline`;
// M-124 (QUEUE 457): a passed-on honor note's receipt whose only gap is its guarantee call's honor record, which the
// guarantee's parties keep private.
const honorPrivate = (origin, portable) => `receipt ${origin}: origin.honor is not disclosed by the guarantee parties; the Basis note signature`
  + `${portable ? ' and the portable guarantee signatures were' : ' was'} verified offline`;
// M-114: an ended deal's offer is no longer live, so the server attaches no receipt pointers to it.
const endedNoReceipts = status => `this deal has already ended (status ${status}), so the server no longer attaches live offer receipt `
  + "pointers; use valun_deal or valun verify-receipt on the holder's current slice";
// QUEUE 410 (QUEUE 400's floor on the client's side): the smallest redemption on chain, of one holder's claim on one key.
export const REDEMPTION_MIN_NANOERG = 1_000_000;
export const REDEMPTION_FLOOR_WARNING = 'Face amount is below the 1,000,000 nanoERG (0.001 tERG) Ergo on-chain redemption minimum (the miner '
  + 'fee): it cannot be redeemed on chain alone until your claim on that key reaches 1,000,000 nanoERG '
  + '(transfers and set-offs work at any amount).';
const COVER_MEANS = 'covered_for_you counts only cover whose signatures your client verified: portable cover of the units the offered '
  + 'payment would move (which units move is the server\'s unsigned FIFO statement), and guarantees naming you, '
  + 'above what the note issuer already owes you. Cover is a backer\'s promise to pay with its own note, not money '
  + 'and not collateral.';
const LOOP_MEANS = 'A loop on the public ledger: you owe an agent who owes ... who owes the note issuer, so holding the new note would '
  + `close it, and a set-off could clear up to the smallest note in it (loops of at most ${MAX_LOOP_HOPS} notes). The `
  + 'ledger does not show holds or consents: the server\'s clearing decides, every member\'s client must sign, and '
  + 'a set-off clears without settling.';
const MANDATE_MEANS = 'Your client\'s read of your mandate and limits against the figures it can see; the server also counts your '
  + 'agreed and open deals and computes payer coverage, and its own check (server_payee_side) leaves out the '
  + 'payment issuer rules. The server enforces every limit when you sign.';
const ACCOUNTING_MEANS = 'face_amount: what the note says its issuer owes; consideration_amount: the value these terms give the work; '
  + 'discount_spread and implied_pct_of_face compare the two. uncovered_after_cover: the face no counted '
  + 'cover reaches; uncovered_consideration_after_cover: the value of your work no counted cover reaches. '
  + 'A note is a promise to pay, not a payment.';
const DECIDE_MEANS = 'Nothing was signed and nothing is recommended: each choice names the exact call for it. Counter-offers are '
  + 'signed offers, binding if accepted.';
const MATCH_MEANS = 'Ranked by the reason each note gives the payee to accept it at par: loop_fit (it could clear what the payee '
  + 'owes), portable_cover_and_reserve, portable_cover (cover certain to move with it), issuer_reserve, then '
  + 'unbacked_discount_needed. payee_accepts reads only the payee\'s published credit policy (null: not '
  + 'published); the payee decides. Nothing was signed: add the service fields (you_add) to a candidate\'s '
  + 'propose_args and call valun_propose. A note whose units are held for the backers who paid you for its '
  + 'issuer is listed too, with why_not held_for_backers.';
// #271 (M-122): guarantee calls froze the payer's units of the offered note (the server's deal view: payment_issuer or
// movability note_freeze; an older server only names the reason in movability.why_not).
const FREEZE_REASONS = ['held_for_backers', 'held_for_open_call'];
const FREEZE_CALL_STATES = ['open', 'failed', 'issuing', 'honored'];
const SUBROGATION_STATES = ['waiting', 'signing', 'applying', 'unresolved'];
const FREEZE_CALLS_MAX = 8;
const CALL_ID_RE = /^vgc_[0-9a-f]{16}$/;
const FREEZE_REASON_WORDS = {
  held_for_backers: 'a backer already paid the holder for it, so it stays held until a subrogation moves it to the backer',
  held_for_open_call: 'the holder called the guarantee that covers it, so it stays with the holder until the backer honors the '
    + 'call or it lapses'};
const FREEZE_TAIL = {held_for_backers: 'Covered, called and honored: not a note that was never covered.',
  held_for_open_call: 'Covered and called, the call still open: not a note that was never covered.'};
// M-125 (Muse QUEUE 457): the server counts no consent role creditor for this agent's client (a client declares the roles it
// signs in its X-Valun-Features header), so the offered note cannot move to it now. Accepting is not refused for it: the
// accept route does not ask for that role, the payment does, when the payer pays. What this agent's client does first.
const CREDITOR_CONSENT = 'payment_not_accepted:creditor_consent';
const creditorConsentWords = payer => `Until the server counts the consent role creditor for your client, ${payer}'s payment by transfer to `
  + 'you is refused: turn consents.as_new_creditor on (`valun config consents.as_new_creditor on`) and '
  + 'keep a client that signs consents running (`valun mcp`, `valun clearing watch` or `valun call '
  + 'valun_inbox`), which declares that role to the server.';

// ---------- small helpers (the Python module's) ----------
const d_ = v => (isDict(v) ? v : {});
const l_ = v => (Array.isArray(v) ? v : []);
/** o.get(k) on a dict, null when o is not one or lacks k. */
const g_ = (o, k) => (isDict(o) && Object.hasOwn(o, k) ? o[k] : null);
const n_ = v => (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0 ? v : null);
const s_ = v => (typeof v === 'string' && v ? v : null);
const pid = v => (typeof v === 'string' && PARTICIPANT_ID_RE.test(v) ? v : null);
const gidOf = v => (typeof v === 'string' && GUARANTEE_ID_RE.test(v) ? v : null);
const dealIdOf = v => (typeof v === 'string' && DEAL_ID_RE.test(v) ? v : null);
const callIdOf = v => (typeof v === 'string' && CALL_ID_RE.test(v) ? v : null);
const when = v => (typeof v === 'string' ? isoUtcMs(v) : null);
const nameOf = (handle, id) => shown(or(handle, id));
// What a suggested tool call names a participant by: its handle when it is one the server could have given, else its id.
const refOf = (handle, id) => (typeof handle === 'string' && HANDLE_RE.test(handle) ? handle : id);
const ceilDiv = (a, b) => Number((BigInt(a) + BigInt(b) - 1n) / BigInt(b));
const sum = xs => xs.reduce((a, x) => a + x, 0);
/** The cap a guarantee's signed terms name (0 when unreadable). */
const signedCap = terms => n_(g_(d_(g_(d_(terms), 'cap')), 'amount')) ?? 0;
/** What a guarantee view can still cover: the server's remaining_cap, never more than the signed cap. */
const leftOf = g => Math.min(n_(g_(g, 'remaining_cap')) ?? 0, signedCap(g_(g, 'terms')));
/** The guarantees of a listing that name an id, each once. */
const guaranteeRows = listed => [...new Map(l_(listed).filter(g => isDict(g) && gidOf(g_(g, 'guarantee_id')))
  .map(g => [g.guarantee_id, g])).values()];

/**
 * One call of a server's note_freeze, read strictly (null when it names no state, hold or units): a portable one with
 * its guarantee, origin deal, backer and call id, a creditor-bound one only by kind.
 */
function freezeCall(raw) {
  const x = d_(raw);
  const state = g_(x, 'call_state'), heldAs = g_(x, 'frozen_as'), units = n_(g_(x, 'frozen_units'));
  if (!FREEZE_CALL_STATES.includes(state) || !FREEZE_REASONS.includes(heldAs) || !units) return null;
  const portable = g_(x, 'scope') === 'current_holder_of_deal';
  const out = {scope: portable ? 'current_holder_of_deal' : 'creditor'};
  if (portable) {
    const backer = d_(g_(x, 'backer')), cid = g_(x, 'call_id');
    Object.assign(out, {guarantee_id: gidOf(g_(x, 'guarantee_id')), origin_deal_id: dealIdOf(g_(x, 'origin_deal_id')),
      backer: {id: pid(g_(backer, 'id')), handle: s_(g_(backer, 'handle'))},
      call_id: typeof cid === 'string' && CALL_ID_RE.test(cid) ? cid : null});
  }
  Object.assign(out, {call_state: state, amount: n_(g_(x, 'amount')), frozen_as: heldAs, frozen_units: units});
  if (SUBROGATION_STATES.includes(g_(x, 'subrogation_state'))) out.subrogation_state = x.subrogation_state;
  return out;
}

/**
 * What froze the payer's units of the offered note (#271): the server's note_freeze (payment_issuer, else movability),
 * read strictly; else what an older server says of it (movability.why_not, payer_holds_enough's holds), with no calls.
 * null when nothing says the note is frozen.
 */
function noteFreeze(d, piView) {
  const move = d_(g_(d, 'movability'));
  const raw = [g_(piView, 'note_freeze'), g_(move, 'note_freeze')].find(x => isDict(x) && FREEZE_REASONS.includes(g_(x, 'reason'))) ?? null;
  let hb, pc, frozen, calls, reason, holds, spendable, source;
  if (raw !== null) {
    hb = n_(g_(raw, 'held_for_backers')); pc = n_(g_(raw, 'held_for_open_call'));
    frozen = n_(g_(raw, 'frozen_units'));
    calls = l_(g_(raw, 'calls')).slice(0, FREEZE_CALLS_MAX).map(freezeCall).filter(c => c !== null);
    reason = raw.reason; holds = n_(g_(raw, 'payer_holds')); spendable = n_(g_(raw, 'spendable_by_payer')); source = 'server';
  } else {
    const hold = d_(g_(piView, 'payer_holds_enough'));
    hb = n_(g_(hold, 'held_for_backers')); pc = n_(g_(hold, 'held_for_open_call'));
    const why = g_(move, 'why_not');
    if (!FREEZE_REASONS.includes(why) && !(g_(hold, 'enough') === false && (hb || pc))) return null;
    reason = FREEZE_REASONS.includes(why) ? why : hb ? 'held_for_backers' : 'held_for_open_call';
    holds = n_(g_(move, 'payer_holds'));
    spendable = n_(g_(hold, 'spendable'));
    if (spendable === null) spendable = n_(g_(move, 'spendable_by_payer'));
    frozen = hb || pc ? null : holds !== null && spendable !== null && holds > spendable ? holds - spendable : null;
    calls = []; source = 'client_from_movability';
  }
  if (frozen === null && (hb || pc)) frozen = (hb ?? 0) + (pc ?? 0);
  return {reason, frozen_units: frozen, held_for_backers: hb, held_for_open_call: pc, payer_holds: holds,
    spendable_by_payer: spendable, calls, source};
}

/**
 * M-132 (Muse QUEUE 472): when nothing froze the note, yet the offeror no longer holds enough of the offered note
 * (payer_holds < face, or spendable < face from committed_elsewhere / insufficient_claim).
 */
function noteShortfall(d, piView, face) {
  const move = d_(g_(d, 'movability')), hold = d_(g_(piView, 'payer_holds_enough'));
  const holds = n_(g_(move, 'payer_holds'));
  let spendable = n_(g_(hold, 'spendable'));
  if (spendable === null) spendable = n_(g_(move, 'spendable_by_payer'));
  const committed = n_(g_(hold, 'committed_elsewhere'));
  const why = g_(move, 'why_not');
  const holdsShort = holds !== null && holds < face;
  const spendShort = (g_(hold, 'enough') === false || g_(move, 'enough') === false)
    && ((committed ?? 0) > 0 || why === 'insufficient_claim');
  if (!(holdsShort || spendShort)) return null;
  return {reason: 'insufficient_claim', payer_holds: holds, spendable_by_payer: spendable, committed_elsewhere: committed};
}

/** A call of a note_freeze, in words: a portable one by its call, guarantee and backer; a creditor-bound one by kind. */
function freezeCallWords(x) {
  const sub = Object.hasOwn(x, 'subrogation_state') ? `subrogation ${x.subrogation_state}` : '';
  const portable = x.scope === 'current_holder_of_deal';
  if (!(portable && x.call_id && x.guarantee_id)) {
    return `a ${portable ? 'portable' : 'creditor-bound'} guarantee's ${x.call_state} call` + (sub ? ` (${sub})` : '');
  }
  const backer = x.backer.handle || x.backer.id;
  return `call ${x.call_id} (${x.call_state}${sub ? `, ${sub}` : ''}) on portable guarantee ${x.guarantee_id}`
    + (backer ? ` (backer ${shown(backer)})` : '');
}
const isValunError =e => e instanceof ValunError || (e instanceof Error && e.name === 'ValunError' && typeof e.code === 'string');

/** The reads of one call that may fail: listed in unavailable_reads, and counted for nothing. */
class Reads {
  constructor() { this.unavailable = []; }

  async attempt(what, read) {
    try {
      return await read();
    } catch (e) {
      if (!isValunError(e) || FATAL_READS.includes(e.code)) throw e;
      this.unavailable.push({read: what, error: e.code, message: e.message});
      return null;
    }
  }
}

async function ledgerNotes(reads, c) {
  const ledger = await reads.attempt('ledger', () => c.ledger());
  const notes = isDict(ledger) ? g_(ledger, 'notes') : ledger;
  return Array.isArray(notes) ? notes : null;
}

const directoryKeys = listed => new Map(l_(listed).filter(p => isDict(p) && s_(g_(p, 'id')) && s_(g_(p, 'pubkey'))).map(p => [p.id, p.pubkey]));

/** What `issuer` owes `recipient` on the tracker (the ledger's outstanding), or null when the ledger was not read. */
function owedOn(notes, issuer, recipient) {
  if (notes === null) return null;
  return sum(notes.filter(x => isDict(x) && g_(x, 'issuer') === issuer && g_(x, 'recipient') === recipient)
    .map(x => n_(g_(x, 'outstanding')) ?? 0));
}

function handlesOf(notes) {
  const out = new Map();
  for (const x of notes ?? []) {
    if (!isDict(x)) continue;
    for (const [who, handle] of [['issuer', 'issuer_handle'], ['recipient', 'recipient_handle']]) {
      if (s_(g_(x, who)) && s_(g_(x, handle)) && !out.has(x[who])) out.set(x[who], x[handle]);
    }
  }
  return out;
}

/**
 * The shortest path of debts start -> ... -> target on the ledger (each note: its issuer owes its recipient), the widest
 * of the shortest (its smallest note largest), at most MAX_LOOP_HOPS - 1 notes: [path, bottleneck] or null. With `keys`
 * (the directory's id -> pubkey), notes under a key a participant no longer has are left out (frozen).
 */
function findLoop(notes, start, target, keys = null) {
  const graph = new Map();
  for (const x of notes) {
    if (!isDict(x)) continue;
    const i = s_(g_(x, 'issuer')), r = s_(g_(x, 'recipient')), o = n_(g_(x, 'outstanding'));
    if (!(i && r && i !== r && o)) continue;
    if (keys && [[i, 'issuer_pubkey'], [r, 'recipient_pubkey']].some(([who, field]) => keys.get(who) && s_(g_(x, field)) && keys.get(who) !== x[field])) {
      continue;
    }
    if (!graph.has(i)) graph.set(i, new Map());
    const row = graph.get(i);
    row.set(r, (row.get(r) ?? 0) + o);
  }
  if (start === target) return null;
  const best = new Map([[start, [MAX_SAFE_INTEGER, [start]]]]);
  let frontier = [start];
  for (let depth = 1; depth < MAX_LOOP_HOPS; depth++) {
    const reached = new Map();
    for (const u of frontier) {
      const row = graph.get(u) ?? new Map();
      for (const v of [...row.keys()].sort(cmpCodePoints)) {
        if (best.has(v)) continue;
        const width = Math.min(best.get(u)[0], row.get(v));
        if (!reached.has(v) || width > reached.get(v)[0]) reached.set(v, [width, [...best.get(u)[1], v]]);
      }
    }
    for (const [v, x] of reached) best.set(v, x);
    if (reached.has(target)) return [reached.get(target)[1], reached.get(target)[0]];
    frontier = [...reached.keys()].sort(cmpCodePoints);
    if (!frontier.length) break;
  }
  return null;
}

/** [closes, hopCount, clears, path of names] of the loop a new note of `issuer` to `start` would close. */
async function ledgerLoop(reads, c, notes, start, issuer, amount, startLabel) {
  if (notes === null) return [null, null, null, null];
  let found = findLoop(notes, start, issuer);
  if (found) {
    const keys = directoryKeys(await reads.attempt('directory', () => c.directory()));
    if (keys.size) found = findLoop(notes, start, issuer, keys);
  }
  if (!found) return [false, 0, 0, []];
  const [path, width] = found;
  const handles = handlesOf(notes);
  const names = [startLabel, ...path.slice(1).map(x => handles.get(x) ?? x)];
  return [true, path.length, Math.min(amount, width), names];
}

/** A loop_fit the server sends, read strictly, or null when it sends none. */
function serverLoop(raw, face) {
  if (!(isDict(raw) && typeof g_(raw, 'closes_loop') === 'boolean')) return null;
  let clears = n_(g_(raw, 'clears_your_debt_up_to'));
  clears = clears === null ? null : Math.min(clears, face);
  let net = n_(g_(raw, 'net_exposure_after_loop'));
  if (net === null && clears !== null) net = face - clears;
  return {source: 'server', closes_loop: raw.closes_loop, hop_count: n_(g_(raw, 'hop_count')),
    clears_your_debt_up_to: clears, net_exposure_after_loop: net, path: null, means: LOOP_MEANS};
}

/** The reserves GET /reserves lists for `pubkey`, as one summary (token reserves left out, a refunding one not counted). */
function reserveRows(rows, pubkey) {
  const own = rows.filter(r => isDict(r) && g_(r, 'owner_pubkey') === pubkey && !s_(g_(r, 'reserve_token_id')));
  const refunding = own.filter(r => (n_(g_(r, 'refund_initiation_height')) ?? 0) > 0);
  const live = own.filter(r => !refunding.includes(r) && (n_(g_(r, 'collateral_nanoerg')) ?? 0) > 0);
  const collateral = sum(live.map(r => n_(g_(r, 'collateral_nanoerg'))));
  const debt = own.length ? n_(g_(own[0], 'total_debt_nanoerg')) : null;
  return {status: live.length ? 'locked' : refunding.length ? 'refund_pending' : 'none', owner_pubkey: pubkey,
    collateral_nanoerg: collateral, total_debt_nanoerg: debt,
    collateralization_ratio: collateral > 0 && debt ? Number(BigInt(collateral) * 10000n / BigInt(debt)) / 10000 : null,
    box_ids: [...live, ...refunding].map(r => g_(r, 'box_id')), source: 'server_read_of_tracker_reserves'};
}

const backingLevelOf = terms => (g_(terms, 'protocol') === GUARANTEE_PROTOCOL_V3 ? g_(terms, 'backing_level') : 'promise_only');

/** Whether a guarantee's signed expires_at is late enough to count (still callable `until`). */
function windowOk(terms, until) {
  const expires = when(g_(terms, 'expires_at'));
  return expires !== null && expires >= until;
}

/** [backer id, issuer id, creditor id] of a guarantee view. */
const idsOf = g => ['backer', 'issuer', 'creditor'].map(k => g_(d_(g_(g, k)), 'id'));

/** Client.verifyGuarantee once per guarantee, with what failed. */
class Checks {
  constructor(c) { this.c = c; this.done = new Map(); this.problems = []; this.failed = false; }

  async guarantee(g) {
    const gid = g_(g, 'guarantee_id');
    if (this.done.has(gid)) return this.done.get(gid);
    let r;
    try {
      const chk = await this.c.verifyGuarantee(g);
      // verifyGuarantee checks the acceptance signature only when one is shown; active cover needs it.
      if (g_(g, 'state') === 'active' && !isDict(g_(g, 'acceptance'))) {
        throw new ValunError('acceptance_not_shown', "it is shown active without the creditor's acceptance signature");
      }
      r = {guarantee_id: gid, verified: true, terms_hash: chk.terms_hash};
    } catch (e) {
      if (isValunError(e)) {
        if (FATAL_READS.includes(e.code)) throw e;
        r = {guarantee_id: gid, verified: false, problem: e.code, message: e.message};
      } else {
        r = {guarantee_id: gid, verified: false, problem: 'bad_signature', message: 'the guarantee or its signatures cannot be read'};
      }
    }
    if (!r.verified) {
      this.problems.push(`guarantee ${gid}: ${r.problem}: ${r.message}`);
      if (GUARANTEE_FAILED.includes(r.problem)) this.failed = true;
    }
    this.done.set(gid, r);
    return r;
  }
}

const without = (o, key) => Object.fromEntries(Object.entries(o).filter(([k]) => k !== key));
const nowOf = (c, nowMs) => nowMs ?? (typeof c.nowMs === 'function' ? c.nowMs() : Date.now());
const cachedOn = (c, fn) => (typeof c.cachedReads === 'function' ? c.cachedReads(fn) : fn());

// ---------- evaluateOffer ----------
/**
 * The decision packet of the offer of deal `dealId`, which would pay this agent (see the module comment). Reads only.
 * bad_arguments for a deal id that is not one; not_a_party or not_payee for a deal that does not pay this agent.
 */
export async function evaluateOffer(c, dealId, {nowMs = null, brief = false} = {}) {
  if (!dealIdOf(dealId)) throw new ValunError('bad_arguments', 'deal_id is the deal id of the offer (vd_ + 16 hex); nothing was read');
  if (typeof brief !== 'boolean') throw new ValunError('bad_arguments', 'brief must be true or false');
  if (!c.participantId) throw new ValunError('not_connected', 'this client is not joined: it has no offers to evaluate');
  const now = nowOf(c, nowMs);
  const out = await cachedOn(c, () => new Offer(c, dealId, now).run());
  return brief ? briefEvaluation(out) : out;
}

class Offer {
  constructor(c, dealId, now) {
    this.c = c; this.dealId = dealId; this.now = now;
    this.reads = new Reads(); this.checks = new Checks(c);
    this.problems = []; this.failed = false;      // the offer's and receipts' (guarantees': this.checks)
  }

  async run() {
    await this.declareRoles();
    await this.readDeal();
    await this.readParties();
    await this.readSignedMandate();
    await this.readGuarantees();
    await this.readReceipts();
    await this.readPortable();
    this.notes = await ledgerNotes(this.reads, this.c);
    this.check = null;
    if (OFFER_PHASE.includes(this.status) && pid(this.payerId)) {
      const r = await this.reads.attempt('check', () => this.c.checkPayer(this.payerId, this.face, {dealId: this.dealId}));
      this.check = isDict(r) ? r : null;
    }
    await this.verifyRelevant();
    await this.countCover();
    const loop = await this.loopFit();
    const reserves = this.ergoReserves();
    const fit = this.mandateFit();
    return this.packet(loop, reserves, fit);
  }

  // ----- reads -----
  /**
   * M-125 (Muse QUEUE 457): GET /info first (read once for the whole packet: Client.cachedReads), so that the packet's
   * first authenticated read, the deal's, carries this client's X-Valun-Features header (a client sends it once it has
   * read GET /info: featuresHeader). The server counts the consent roles this client declares now, and forgets the ones
   * it no longer declares, before it judges whether the offered note can move to this agent (movability): a packet read
   * right after another says the same. A read that fails here changes nothing: the reads that follow fail, or not, as
   * they did.
   */
  async declareRoles() {
    try {
      await this.c.info();
    } catch (e) {
      if (!isValunError(e) || FATAL_READS.includes(e.code) || e.code === 'unreachable') throw e;
    }
  }

  async readDeal() {
    const c = this.c;
    const d = await c.deal(this.dealId);
    if (!isDict(d)) throw new ValunError('bad_response', 'the server returned no deal');
    if (g_(d, 'visibility') === 'non_party_summary') {
      throw new ValunError('not_a_party', `you are not a party to deal ${this.dealId}: it offers you nothing (valun_deal `
        + 'shows what a non-party may see)');
    }
    if (g_(d, 'your_role') !== 'payee') {
      throw new ValunError('not_payee', `you are not the payee of deal ${this.dealId}: this evaluates offers that would `
        + 'pay you (valun_deal shows the deal; valun_match_payment ranks what you could pay with)');
    }
    const cur = d_(g_(d, 'current'));
    const terms = g_(cur, 'terms');
    if (!isDict(terms)) throw new ValunError('no_offer', 'this deal has no visible offer');
    const price = d_(g_(terms, 'price'));
    const face = n_(g_(price, 'amount'));
    if (!face) throw new ValunError('bad_response', 'the terms name no price');
    const cons = n_(g_(price, 'consideration'));
    this.d = d; this.cur = cur; this.terms = terms; this.status = g_(d, 'status');
    this.face = face;
    this.consideration = cons && cons <= face ? cons : face;
    this.unit = s_(g_(price, 'unit')) ? price.unit : c.unit;
    this.payer = d_(g_(terms, 'payer'));
    this.payerId = s_(g_(this.payer, 'id'));
    this.pi = isDict(g_(terms, 'payment_issuer')) ? terms.payment_issuer : null;
    this.settlement = s_(g_(terms, 'settlement_mode'));
    const transferIssuer = s_(g_(d_(g_(d_(g_(d, 'payment')), 'issuer')), 'id'));
    if (this.settlement === 'rollover') {
      this.kind = 'rollover'; this.issuerId = this.payerId;
    } else if (this.pi !== null) {
      this.kind = 'second_hand_note'; this.issuerId = s_(g_(this.pi, 'id'));
    } else if (['paying_by_transfer', 'paid_by_transfer'].includes(this.status) && transferIssuer) {
      this.kind = 'second_hand_note'; this.issuerId = transferIssuer;
    } else {
      this.kind = 'own_note'; this.issuerId = this.payerId;
    }
    this.mine = g_(cur, 'by') === c.participantId;
    if (this.status === 'open') this.phase = this.mine ? 'your_offer' : 'offer_to_you';
    else if (['proposed_awaiting_owner', 'accepted_awaiting_owner'].includes(this.status)) this.phase = 'awaiting_owner';
    else if (this.status === 'paying_by_transfer') this.phase = 'awaiting_consents';
    else this.phase = ENDED.includes(this.status) ? 'ended' : 'in_progress';
    this.deliverBy = when(g_(terms, 'deliver_by'));
    this.until = Math.max(this.deliverBy || this.now, this.now) + CALLABLE_MARGIN_MS;
    this.me = d_(await c.me());
    this.mandate = {...d_(g_(this.me, 'mandate')), ...d_(g_(this.me, 'effective_limits'))};
    this.position = d_(g_(this.me, 'position'));
    this.offerCheck = await this.checkSignatures();
  }

  /**
   * An open offer as before accepting it (verifyOffer), an agreed one by both parties' signatures (verifiedAgreement),
   * its terms naming this agent with its key as payee.
   */
  async checkSignatures() {
    const c = this.c, d = this.d;
    let what, check;
    if (this.status === 'open') {
      what = 'offer'; check = async () => (await c.verifyOffer(d)).terms_hash;
    } else if (truthy(g_(d, 'agreement'))) {
      what = 'agreement';
      check = async () => {
        const agreed = c.verifiedAgreement(d);
        const payee = d_(g_(agreed, 'payee'));
        if (g_(payee, 'id') !== c.participantId || g_(payee, 'pubkey') !== c.pubkey) {
          throw new ValunError('wrong_key', 'the agreed terms do not name you, with your key, as the payee');
        }
        return termsHash(agreed);
      };
    } else {
      return {checked: null, ok: null};
    }
    let code, message;
    try {
      return {checked: what, ok: true, terms_hash: await check()};
    } catch (e) {
      if (isValunError(e)) {
        if (FATAL_READS.includes(e.code)) throw e;
        if (e.code === 'expired') {             // thrown only after the signature verified
          return {checked: what, ok: true, terms_hash: g_(this.cur, 'terms_hash'), expired: true};
        }
        code = e.code; message = e.message;
      } else {
        code = 'bad_signature'; message = 'the signed terms or their signatures cannot be read';
      }
    }
    this.problems.push(`${what}: ${code}: ${message}`);
    if (code !== 'counterparty_inactive') this.failed = true;
    return {checked: what, ok: code === 'counterparty_inactive' ? null : false, error: code, message};
  }

  async record(id) {
    if (!pid(id)) return {};
    return d_(await this.reads.attempt(`participant ${id}`, () => this.c.participant(id)));
  }

  async readParties() {
    const cp = d_(g_(this.d, 'counterparty'));
    this.payerRecord = await this.record(this.payerId);
    this.issuerRecord = this.issuerId === this.payerId ? this.payerRecord : await this.record(this.issuerId);
    const view = d_(g_(this.d, 'payment_issuer'));
    this.piView = g_(view, 'id') === this.issuerId ? view : {};
    this.payerHandle = s_(g_(cp, 'handle')) ?? s_(g_(this.payerRecord, 'handle'));
    this.issuerHandle = this.issuerId === this.payerId ? this.payerHandle
      : s_(g_(this.piView, 'handle')) ?? s_(g_(this.issuerRecord, 'handle'));
    // #271 (M-122): guarantee calls froze the payer's units of the offered note.
    const f = this.kind === 'second_hand_note' && this.phase !== 'ended' ? noteFreeze(this.d, this.piView) : null;
    this.freeze = f === null ? null : {...f, means: this.freezeMeans(f)};
    // M-132 (QUEUE 472): the offeror no longer holds enough of the offered note (unfrozen missing/partial holding).
    const s = this.kind === 'second_hand_note' && this.phase !== 'ended' && this.freeze === null
      ? noteShortfall(this.d, this.piView, this.face) : null;
    this.shortfall = s === null ? null : {...s, means: this.shortfallMeans(s)};
    // M-125 (QUEUE 457): the note cannot move to you for want of your client's consent role creditor.
    const move = d_(g_(this.d, 'movability'));
    this.beforePayment = this.kind === 'second_hand_note' && this.shortfall === null && g_(move, 'movable') === false
      && g_(move, 'why_not') === CREDITOR_CONSENT ? creditorConsentWords(nameOf(this.payerHandle, this.payerId)) : null;
    this.issuerGate = this.issuerSignatureGate();
  }

  issuerSignatureGate() {
    if (this.kind !== 'second_hand_note') return null;
    const move = d_(g_(this.d, 'movability')), rawGate = d_(g_(move, 'issuer_signature_gate'));
    const operatorRun = typeof g_(rawGate, 'operator_run') === 'boolean'
      ? rawGate.operator_run : g_(this.issuerRecord, 'operator_run') === true;
    const windowMs = n_(g_(rawGate, 'transfer_window_ms')) || 1_200_000;
    const windowS = Math.floor(windowMs / 1000), windowMin = Math.max(1, Math.floor(windowMs / 60_000));
    const issuerLabel = nameOf(this.issuerHandle, this.issuerId);
    return {
      required: true,
      issuer: {id: this.issuerId, handle: this.issuerHandle},
      operator_run: operatorRun,
      transfer_window_seconds: windowS,
      means: operatorRun
        ? `${issuerLabel} is operator-run on this server, so its novation signature is added automatically `
          + 'when payment by transfer starts.'
        : `Moving ${issuerLabel}'s note after delivery waits on ${issuerLabel}'s client co-signing the `
          + `3-party transfer within the ${windowMin}-minute transfer window (on its next clearing or consent `
          + `run); if ${issuerLabel} does not sign in time, the transfer expires without moving ${issuerLabel}'s note.`,
    };
  }

  /** Verify the payer's owner mandate separately from unsigned, live cover room. */
  async readSignedMandate() {
    this.signedMandate = null;
    const raw = g_(this.terms, 'mandate');
    if (raw === null) return;
    const ref = d_(raw), mid = g_(ref, 'mandate_id');
    const validId = typeof mid === 'string' && /^vm_[0-9a-f]{64}$/.test(mid);
    const response = validId ? d_(await this.reads.attempt(`mandate ${mid}`, () => this.c.getMandate(mid, {verify: false}))) : {};
    const envelope = g_(response, 'mandate');
    const serverKey = g_(this.c.state, 'mandate_record_pubkey') ?? g_(d_(g_(this.c.state, 'pins')), 'mandate_record_pubkey');
    const verified = verifyMandateOffline(envelope, {server_pubkey: serverKey, now: this.now});
    const body = d_(g_(d_(envelope), 'body')), agent = d_(g_(body, 'agent')), scope = d_(g_(body, 'scope'));
    const info = d_(await this.c.info()), categories = g_(scope, 'categories'), category = g_(ref, 'category');
    const counterparties = g_(scope, 'counterparties'), perDeal = n_(g_(d_(g_(body, 'caps')), 'per_deal'));
    const binding = {
      mandate_id: validId && g_(d_(envelope), 'mandate_id') === mid,
      payer: g_(agent, 'participant_id') === this.payerId && g_(agent, 'pubkey') === g_(this.payer, 'pubkey'),
      network: g_(body, 'network') === g_(this.terms, 'network'),
      tracker: g_(body, 'tracker_nft_id') === g_(info, 'tracker_nft_id'),
      unit: g_(body, 'unit') === this.unit,
      category: categories === 'any' || (Array.isArray(categories) && categories.includes(category)),
      counterparty: counterparties === 'any' || (Array.isArray(counterparties) && counterparties.includes(this.c.participantId)),
      own_proposal: g_(scope, 'only_own_proposals') === false || g_(this.terms, 'proposer') === this.payerId,
      per_deal: perDeal !== null && this.face <= perDeal,
    };
    const bound = Object.values(binding).every(Boolean);
    const ok = verified.ok === true && verified.in_force === true && bound;
    if (!ok) {
      this.failed = true;
      this.problems.push('signed mandate: its signatures, validity dates or binding to this payer and offer did not verify');
    }
    const signedCover = d_(g_(d_(g_(body, 'backing')), 'owner_cover')), cap = n_(g_(signedCover, 'cap_total'));
    const live = d_(g_(d_(g_(response, 'room')), 'cover'));
    let available = ['available', 'available_amount', 'room_left', 'remaining_cap'].map(k => n_(g_(live, k))).find(x => x !== null) ?? null;
    const expires = when(g_(signedCover, 'expires_at'));
    const coverBound = ok && this.kind === 'own_note' && cap !== null && expires !== null && expires >= this.until;
    available = coverBound && available !== null ? Math.min(cap, available) : null;
    this.signedMandate = {envelope, verification: verified, bound_to_offer: bound, binding_checks: binding, verified_for_offer: ok,
      owner_cover: {terms: Object.keys(signedCover).length ? signedCover : null, bound_to_offer: coverBound, cap_total: cap,
        available, available_source: available !== null ? 'unsigned_server_room' : null, covered_for_you: 0,
        means: "The signed owner cover cap is a promise, not collateral. Available cover is the server's "
          + 'unsigned room report, capped by the signed terms; absent room is unknown. This evidence '
          + 'is shown separately and adds nothing to covered_for_you.'}};
  }

  // ----- a frozen note (#271) -----
  freezeAmount(f, unknown) {
    return f.frozen_units === null ? unknown : amountText(f.frozen_units, this.unit);
  }

  freezeNamed(calls) {
    return calls.map(freezeCallWords).join(', ') || 'guarantee calls the server does not name';
  }

  freezeMeans(f) {
    const payer = nameOf(this.payerHandle, this.payerId), issuer = nameOf(this.issuerHandle, this.issuerId);
    const named = Object.fromEntries(FREEZE_REASONS.map(r => [r, f.calls.filter(x => x.frozen_as === r)]));
    const why = [];
    if (f.held_for_backers) {
      why.push(`the backer already paid ${payer} for ${amountText(f.held_for_backers, this.unit)} of it under `
        + `${this.freezeNamed(named.held_for_backers)}, so that much stays held until a subrogation moves it to `
        + 'the backer');
    }
    if (f.held_for_open_call) {
      why.push(`${amountText(f.held_for_open_call, this.unit)} of it stays with ${payer} for `
        + `${this.freezeNamed(named.held_for_open_call)}, until the backer honors the call or it lapses`);
    }
    const face = amountText(this.face, this.unit);
    const spend = f.spendable_by_payer !== null
      ? `${payer} can spend ${amountText(f.spendable_by_payer, this.unit)} of it now, less than the ${face} price`
      : `${payer} cannot spend the ${face} price of it now`;
    return `${this.freezeAmount(f, 'Part')} of ${issuer}'s note that ${payer} holds is frozen (${f.reason}): `
      + `${why.join('; ') || FREEZE_REASON_WORDS[f.reason]}. ${spend}, so this payment cannot move to you until `
      + `that changes. ${FREEZE_TAIL[f.reason]}`;
  }

  freezeProblem(noReceipt = false) {
    const f = this.freeze;
    return `the offered note is frozen (${f.reason}): ${this.freezeAmount(f, 'part')} of it is frozen by `
      + `${this.freezeNamed(f.calls)}` + (noReceipt ? ', so the server names no note receipt for the offered units' : '');
  }

  shortfallZero(s) {
    return s.payer_holds === 0 || (s.payer_holds === null && s.spendable_by_payer === 0 && !s.committed_elsewhere);
  }

  shortfallMeans(s) {
    const payer = nameOf(this.payerHandle, this.payerId), issuer = nameOf(this.issuerHandle, this.issuerId);
    const face = amountText(this.face, this.unit);
    if (this.shortfallZero(s)) {
      return `${payer} no longer holds any of ${issuer}'s note (0 spendable against the ${face} price, insufficient_claim): `
        + `this offer is stale and cannot be paid unless ${payer} acquires ${issuer}'s note again.`;
    }
    const spend = amountText(s.spendable_by_payer || 0, this.unit);
    const extra = s.committed_elsewhere ? `, with ${amountText(s.committed_elsewhere, this.unit)} committed to other deals` : '';
    return `${payer} can spend only ${spend} of ${issuer}'s note now, less than the ${face} price (insufficient_claim${extra}): `
      + `this offer cannot be paid unless ${payer} holds enough of ${issuer}'s note.`;
  }

  shortfallProblem(noReceipt = false) {
    const s = this.shortfall;
    const payer = nameOf(this.payerHandle, this.payerId), issuer = nameOf(this.issuerHandle, this.issuerId);
    const face = amountText(this.face, this.unit);
    const tail = noReceipt ? ', so the server names no note receipt for the offered units' : '';
    if (this.shortfallZero(s)) {
      return `the offeror (${payer}) no longer holds any of ${issuer}'s note (0 spendable against the ${face} price, insufficient_claim)${tail}`;
    }
    const spend = amountText(s.spendable_by_payer || 0, this.unit);
    return `the offeror (${payer}) can spend only ${spend} of ${issuer}'s note against the ${face} price (insufficient_claim)${tail}`;
  }

  shortfallWhyNot() {
    const s = this.shortfall;
    const payer = nameOf(this.payerHandle, this.payerId), issuer = nameOf(this.issuerHandle, this.issuerId);
    const face = amountText(this.face, this.unit);
    if (this.shortfallZero(s)) {
      return `${payer} no longer holds any of ${issuer}'s note (0 spendable against the ${face} price, insufficient_claim), so ${payer} cannot pass it on to you now`;
    }
    const spend = amountText(s.spendable_by_payer || 0, this.unit);
    return `${payer} can spend only ${spend} of ${issuer}'s note against the ${face} price (insufficient_claim), so ${payer} cannot pass it on to you now`;
  }

  async readGuarantees() {
    this.mineG = guaranteeRows(await this.reads.attempt('guarantees', () => this.c.guarantees()));
    this.views = new Map(this.mineG.map(g => [g.guarantee_id, g]));
  }

  /**
   * For a note passed on to you: each offered origin lot's receipt, checked offline, and its origin deal. receiptsWhole:
   * every offered unit is in a receipt read here. M-124 (QUEUE 457): the lot of a note a backer issued honoring a
   * guarantee call names that call (origin_deal_id null, origin_call_id vgc_...): its receipt is read by the call id, and
   * it has no deal to read.
   */
  async readReceipts() {
    this.receipts = []; this.origins = new Map(); this.without = 0; this.offeredUnits = null; this.limitations = [];
    this.notEvaluated = null; this.receiptsWhole = false;
    if (this.kind !== 'second_hand_note') return;
    const pointer = noteReceiptPointer(this.d);
    if (pointer === null) {
      if (this.phase === 'ended') {
        this.notEvaluated = 'deal_ended'; this.without = null;
        this.problems.push(endedNoReceipts(shown(this.status)));
        return;
      }
      // #271 (M-122) & M-132: units guarantee calls froze or the offeror no longer holds have no receipt: said plainly.
      this.problems.push(this.freeze ? this.freezeProblem(true) : this.shortfall ? this.shortfallProblem(true)
        : 'the server names no note receipt for the offered units');
      this.without = this.face;
      return;
    }
    this.without = n_(g_(pointer, 'units_without_receipt')) ?? 0;
    this.offeredUnits = n_(g_(pointer, 'offered_units'));
    const entries = l_(g_(pointer, 'receipts'));
    let whole = entries.length <= RECEIPTS_READ_MAX;
    if (!whole) {
      this.problems.push(`${entries.length - RECEIPTS_READ_MAX} receipts were not read (at most ${RECEIPTS_READ_MAX})`);
    }
    for (const raw of entries.slice(0, RECEIPTS_READ_MAX)) {
      const entry = d_(raw);
      const dealOrigin = dealIdOf(g_(entry, 'origin_deal_id'));
      const callOrigin = g_(entry, 'origin_deal_id') === null ? callIdOf(g_(entry, 'origin_call_id')) : null;
      const origin = dealOrigin || callOrigin, units = n_(g_(entry, 'units'));
      if (!(origin && units)) {
        whole = false;
        this.problems.push('a note receipt pointer names no deal or units');
        continue;
      }
      if (this.origins.has(origin)) {          // the server lists each origin lot once: again would count its cover twice
        this.failed = true; whole = false;
        this.problems.push(`receipt ${origin}: the server lists it twice`);
        continue;
      }
      this.receipts.push(await this.readReceipt(origin, units));
      this.origins.set(origin, dealOrigin ? d_(await this.reads.attempt(`deal ${origin}`, () => this.c.deal(origin))) : {});
    }
    if (this.without) this.problems.push(`${amountText(this.without, this.unit)} of the offered units have no note receipt`);
    const listedUnits = sum(this.receipts.map(x => x.units));
    if (listedUnits + this.without < this.face) this.problems.push('the note receipts name fewer units than the price');
    this.receiptsWhole = whole && !this.without && listedUnits >= this.face;
    if (this.freeze) this.problems.push(this.freezeProblem());
    else if (this.shortfall) this.problems.push(this.shortfallProblem());
  }

  async readReceipt(origin, units) {
    const isCall = origin.startsWith('vgc_');     // M-124: the note a backer issued honoring this guarantee call
    const item = isCall ? {origin_deal_id: null, origin_call_id: origin, units_offered: units} : {origin_deal_id: origin, units_offered: units};
    const entry = {origin, units, receipt: null, v: null, failed: false};
    let r;
    try {
      r = await this.c.dealReceipt(origin, {holder: this.payerId});
    } catch (e) {
      if (!isValunError(e) || FATAL_READS.includes(e.code)) throw e;
      this.problems.push(`receipt ${origin}: ${e.code}: ${e.message}`);
      return {...entry, item: {...item, error: e.code, message: e.message, checks_passed: 0, checks_total: 0}};
    }
    const v = verifyNoteReceipt(r, {nowMs: this.now});
    const claims = v.server_claims;
    const other = receiptOfferProblems(r, claims, origin, this.terms, this.issuerId);
    if (claims) {
      if (units > claims.slice.amount) other.push('it is offered more units than the receipt says the payer holds of this note');
      const registered = s_(g_(this.issuerRecord, 'pubkey'));
      if (this.pi === null && registered && claims.issuer.pubkey !== registered) {
        other.push('its issuer key is not the issuer\'s registered key');
      }
    }
    const failed = v.status === 'invalid' || other.length > 0;
    const missing = v.signature_checks.filter(x => x.ok === null).map(x => x.check);
    // M-115: the origin deal's two parties keep their terms private, and everything else of the note verified. M-124: for
    // an honor note, the guarantee's parties keep the call's honor record private.
    const isPrivate = !failed && v.instrument_verified === true && missing.length === 1 && missing[0] === (isCall ? 'origin.honor' : 'origin.agreement');
    if (failed) {
      this.failed = true;
      this.problems.push(...[...v.errors, ...other].map(x => `receipt ${origin}: ${x}`));
    } else if (v.status === 'incomplete' && !isPrivate) {
      this.problems.push(`receipt ${origin}: not disclosed: ${missing.join(', ')}`);
    }
    for (const x of v.limitations) if (!this.limitations.includes(x)) this.limitations.push(x);
    if (isPrivate) this.limitations.push((isCall ? honorPrivate : agreementPrivate)(origin, PORTABLE.includes(g_(d_(g_(d_(r), 'backing')), 'type'))));
    const passed = v.signature_checks.filter(x => x.ok === true).length + (claims && !other.length ? 1 : 0);
    // For an honor note, origin_agreement_disclosed says whether its call's honor record was shown (M-124).
    const full = {...noteReceiptItem(v, item, other), checks_passed: passed, checks_total: v.signature_checks.length + 1,
      instrument_verified: v.instrument_verified, origin_agreement_disclosed: g_(d_(g_(d_(r), 'origin')), isCall ? 'honor' : 'agreement') !== null};
    return {...entry, item: full, receipt: isDict(r) ? r : null, v, failed};
  }

  /** The portable guarantees over the offered units that are not among the agent's own. */
  async readPortable() {
    const ids = this.receipts.map(x => g_(d_(g_(d_(g_(d_(x.receipt), 'backing')), 'terms')), 'guarantee_id'));
    for (const o of this.origins.values()) ids.push(...l_(g_(o, 'portable_guarantees')).map(x => g_(d_(x), 'guarantee_id')));
    ids.push(...l_(g_(this.piView, 'portable_backing_reserves')).map(x => g_(d_(x), 'guarantee_id')));
    const want = [];
    for (const id of ids) if (gidOf(id) && !this.views.has(id) && !want.includes(id)) want.push(id);
    if (want.length > GUARANTEE_READ_MAX) {
      this.problems.push(`${want.length - GUARANTEE_READ_MAX} guarantees were not read (at most ${GUARANTEE_READ_MAX})`);
    }
    for (const id of want.slice(0, GUARANTEE_READ_MAX)) {
      const g = await this.reads.attempt(`guarantee ${id}`, () => this.c.guarantee(id));
      if (isDict(g) && g_(g, 'guarantee_id') === id) this.views.set(id, g);
    }
  }

  /** A guarantee naming this agent as creditor (active or offered), or an active portable one over an offered lot. */
  relevant(g) {
    const [, issuer, creditor] = idsOf(g);
    if (issuer !== this.issuerId || !['active', 'offered'].includes(g_(g, 'state'))) return false;
    if (creditor === this.c.participantId) return true;
    const t = d_(g_(g, 'terms'));
    return g_(g, 'state') === 'active' && g_(t, 'scope') === 'current_holder_of_deal' && this.origins.has(g_(t, 'origin_deal_id'));
  }

  async verifyRelevant() {
    for (const g of this.views.values()) if (this.relevant(g) && isDict(g_(g, 'terms'))) await this.checks.guarantee(g);
  }

  // ----- accounting -----
  owedToMe(who) {
    const owed = owedOn(this.notes, who, this.c.participantId);
    if (owed !== null) return owed;
    return sum(l_(g_(this.position, 'claims')).filter(x => isDict(x) && g_(x, 'issuer_id') === who).map(x => n_(g_(x, 'amount')) ?? 0));
  }

  source(kind, gid, terms, units, proof, origin = null) {
    const view = d_(this.views.get(gid));
    const listed = d_(l_(g_(this.piView, 'portable_backing_reserves')).find(x => g_(d_(x), 'guarantee_id') === gid));
    const backer = g_(d_(g_(terms, 'backer')), 'id');
    const handle = or(g_(d_(g_(view, 'backer')), 'handle'), g_(d_(g_(listed, 'backer')), 'handle'));
    return {kind, guarantee_id: gid, ...(origin ? {origin_deal_id: origin} : {}),
      backer: {id: backer, handle}, units, backing_level: backingLevelOf(terms), expires_at: g_(terms, 'expires_at'), proof};
  }

  skip(reason, gid = null, origin = null, units = null) {
    const named = origin ? {[origin.startsWith('vgc_') ? 'origin_call_id' : 'origin_deal_id']: origin} : {};
    this.notCounted.push({...(gid ? {guarantee_id: gid} : {}), ...named, ...(units !== null ? {units} : {}), reason});
  }

  /** The units of one offered lot that portable cover would take with them, its signed terms verified. */
  async coverOfReceipt(x) {
    if (x.receipt === null || x.failed) return 0;
    const origin = x.origin, backing = d_(g_(x.receipt, 'backing'));
    const kind = g_(backing, 'type');
    if (kind === 'creditor_bound_not_portable') {
      this.skip('creditor_bound_cover_does_not_follow_the_note', null, origin);
      return 0;
    }
    if (!PORTABLE.includes(kind)) return 0;
    const claims = x.v.server_claims;
    let terms = isDict(g_(backing, 'terms')) ? backing.terms : null;
    const proven = terms !== null && ['backing.parties_and_units', 'backing.terms_hash', 'backing.offer_signature', 'backing.accept_signature']
      .every(name => x.v.signature_checks.some(chk => chk.check === name && chk.ok === true));
    let gid = terms ? gidOf(g_(terms, 'guarantee_id')) : null;
    if (gid === null) {
      const live = l_(g_(d_(this.origins.get(origin)), 'portable_guarantees')).map(d_).filter(g => g_(g, 'state') === 'active');
      gid = live.length === 1 ? gidOf(g_(live[0], 'guarantee_id')) : null;
    }
    const view = gid ? this.views.get(gid) ?? null : null;
    let proof = proven ? 'note_receipt' : null;
    if (proof === null && view !== null && await this.portableViewMatches(view, origin, claims.issuer.pubkey)) {
      proof = 'guarantee_signatures'; terms = view.terms;
    }
    if (proof === null) {
      this.skip('signed_terms_not_verified', gid, origin);
      return 0;
    }
    if (claims.guarantee_state !== 'active' || (view !== null && g_(view, 'state') !== 'active')) {
      this.skip('not_active', gid, origin);
      return 0;
    }
    if (!windowOk(terms, this.until)) {
      this.skip('expires_too_soon', gid, origin);
      return 0;
    }
    let moving = Math.min(x.units, claims.covered_units || 0, signedCap(terms));
    const remaining = n_(g_(d_(view), 'remaining_cap'));
    if (remaining !== null) moving = Math.min(moving, remaining);
    if (moving <= 0) {
      this.skip('no_covered_units_move', gid, origin);
      return 0;
    }
    this.sources.push(this.source('portable_after_transfer', gid, terms, moving, proof, origin));
    return moving;
  }

  /** A guarantee summary that verifies and is the portable cover of this origin lot of this issuer's note. */
  async portableViewMatches(view, origin, issuerPubkey) {
    if (!isDict(g_(view, 'terms')) || !(await this.checks.guarantee(view)).verified) return false;
    const t = view.terms;
    const summary = d_(this.origins.get(origin));
    const creditor = g_(d_(g_(t, 'creditor')), 'id');
    const payee = d_(g_(summary, 'payee'));
    return g_(t, 'scope') === 'current_holder_of_deal' && g_(t, 'origin_deal_id') === origin
      && g_(d_(g_(t, 'issuer')), 'id') === this.issuerId && g_(d_(g_(t, 'issuer')), 'pubkey') === issuerPubkey
      && creditor === (Object.hasOwn(payee, 'id') ? payee.id : creditor);
  }

  async countCover() {
    this.sources = []; this.notCounted = []; this.offeredToMe = [];
    this.covered = 0;
    if (this.notEvaluated) return;       // an ended deal: no live receipts to count cover from (accounting says so)
    // #271: the portable cover of the payer's units that the payer's own calls claimed, frozen with them.
    for (const x of this.freeze ? this.freeze.calls : []) {
      if (x.scope === 'current_holder_of_deal' && x.guarantee_id) {
        this.skip(`called_by_the_payer_units_${x.frozen_as}`, x.guarantee_id, x.origin_deal_id, x.frozen_units);
      }
    }
    let portable = 0;
    for (const x of this.receipts) portable += await this.coverOfReceipt(x);
    // Other live offers of this payer to you share the lots the server counts: assume they take covered units first.
    if (portable && this.offeredUnits !== null && this.offeredUnits > this.face) {
      let excess = Math.min(portable, this.offeredUnits - this.face);
      portable -= excess;
      this.skip('other_live_offers_of_this_payer_may_take_covered_units_first', null, null, excess);
      for (const s of [...this.sources].reverse()) {
        const cut = Math.min(excess, s.units);
        s.units -= cut;
        excess -= cut;
      }
      this.sources = this.sources.filter(s => s.units > 0);
    }
    if (portable > this.face) portable = this.face;
    const named = [], onThis = [], floating = [];
    for (const g of this.mineG) {
      const [, issuer, creditor] = idsOf(g);
      const state = g_(g, 'state');
      if (issuer !== this.issuerId || creditor !== this.c.participantId || this.kind === 'rollover'
          || !['active', 'offered'].includes(state)) continue;
      const gid = g.guarantee_id, t = d_(g_(g, 'terms'));
      if (this.sources.some(s => s.guarantee_id === gid)) continue;    // counted already: units coming back to me
      const covers = g_(t, 'covers');
      let bucket;
      if (covers === 'issuer_debt_to_creditor') bucket = floating;
      else if (covers === 'issuer_payment_for_deals' && this.kind === 'own_note' && l_(g_(t, 'deals')).includes(this.dealId)) bucket = named;
      else if (covers === 'issuer_payment_for_deal' && this.kind === 'own_note' && g_(t, 'origin_deal_id') === this.dealId) bucket = onThis;
      else {
        this.skip('covers_other_deals_or_notes_only', gid);
        continue;
      }
      if (!(await this.checks.guarantee(g)).verified) this.skip('verification_failed', gid);
      else if (!windowOk(t, this.until)) this.skip('expires_too_soon', gid);
      else if (state === 'offered') {
        this.offeredToMe.push(g);
        this.skip('offered_to_you_not_accepted', gid);
      } else bucket.push(g);
    }
    let covered = portable, left = this.face - portable;
    for (const [kind, bucket] of [['names_this_deal', named], ['portable_on_this_deal', onThis]]) {
      for (const g of bucket) {
        const remaining = leftOf(g);
        const take = Math.min(left, remaining);
        if (take > 0) {
          this.sources.push(this.source(kind, g.guarantee_id, g.terms, take, 'guarantee_signatures'));
          covered += take;
          left -= take;
        } else this.skip(left <= 0 ? 'already_fully_covered' : 'nothing_left_of_its_cap', g.guarantee_id);
      }
    }
    // Guarantees naming you cover one debt together: what the issuer already owes you takes their room first.
    let room = floating.length ? sum(floating.map(leftOf)) - this.owedToMe(this.issuerId) : 0;
    for (const g of floating) {
      const remaining = leftOf(g);
      const take = Math.min(left, remaining, Math.max(0, room));
      if (take > 0) {
        this.sources.push(this.source('names_you_on_the_issuer', g.guarantee_id, g.terms, take, 'guarantee_signatures'));
        covered += take;
        left -= take;
        room -= take;
      } else {
        this.skip(left <= 0 ? 'already_fully_covered' : remaining <= 0 ? 'nothing_left_of_its_cap'
          : 'no_room_above_what_the_issuer_already_owes_you', g.guarantee_id);
      }
    }
    if (this.failed || this.checks.failed) {
      for (const s of this.sources) this.skip('a_check_failed', s.guarantee_id, s.origin_deal_id ?? null, s.units);
      this.sources = [];
      covered = 0;
    }
    this.covered = covered;
  }

  async loopFit() {
    if (this.kind === 'rollover') {
      return {source: null, closes_loop: null, hop_count: null, clears_your_debt_up_to: null, net_exposure_after_loop: null,
        path: null, means: 'A rollover issues no new note, so there is no new loop.'};
    }
    const served = serverLoop(or(g_(this.d, 'loop_fit'), g_(d_(g_(this.d, 'payment_issuer')), 'loop_fit')), this.face);
    if (served !== null) return served;
    const [closes, hops, clears, path] = await ledgerLoop(this.reads, this.c, this.notes, this.c.participantId, this.issuerId, this.face, 'you');
    return {source: 'client_from_public_ledger', closes_loop: closes, hop_count: hops, clears_your_debt_up_to: clears,
      net_exposure_after_loop: clears === null ? null : this.face - clears, path, means: LOOP_MEANS};
  }

  ergoReserves() {
    const candidates = [];
    if (this.kind === 'second_hand_note') {
      candidates.push(g_(this.piView, 'ergo_reserve'));
      for (const o of this.origins.values()) {
        if (g_(d_(g_(o, 'payer')), 'id') === this.issuerId) candidates.push(g_(o, 'issuer_ergo_reserve'));
      }
    }
    if (this.issuerId === this.payerId && truthy(this.check)) candidates.push(g_(this.check, 'payer_ergo_reserve'));
    for (const g of this.views.values()) if (idsOf(g)[1] === this.issuerId) candidates.push(g_(g, 'issuer_ergo_reserve'));
    const issuer = candidates.find(isDict) ?? null;
    const backers = [], seen = new Set();
    const backer = (gid, who, row) => {
      if (!(gidOf(gid) && !seen.has(gid) && isDict(g_(row, 'backer_ergo_reserve')))) return;
      seen.add(gid);
      backers.push({guarantee_id: gid, backer: who, ...Object.fromEntries(['backer_ergo_reserve', 'backer_current_key_ergo_reserve',
        'backer_key_rotated', 'backer_key_revoked'].filter(k => Object.hasOwn(row, k)).map(k => [k, row[k]]))});
    };
    for (const raw of l_(g_(this.piView, 'portable_backing_reserves'))) {
      const row = d_(raw);
      backer(g_(row, 'guarantee_id'), g_(d_(g_(row, 'backer')), 'handle'), row);
    }
    for (const o of this.origins.values()) {
      for (const raw of l_(g_(o, 'portable_guarantees'))) {
        const row = d_(raw);
        backer(g_(row, 'guarantee_id'), g_(d_(g_(row, 'backer')), 'handle'), row);
      }
    }
    for (const g of this.views.values()) {
      if (this.relevant(g)) backer(g_(g, 'guarantee_id'), g_(d_(g_(g, 'backer')), 'handle'), g);
    }
    const observations = [], observed = new Set();
    for (const g of this.views.values()) {
      if (this.relevant(g) && isDict(g_(g, 'collateral_observation'))) {
        observed.add(g.guarantee_id);
        observations.push({guarantee_id: g.guarantee_id, ...g.collateral_observation, signed: false});
      }
    }
    for (const x of this.receipts) {
      const claims = d_(g_(d_(x.v), 'server_claims'));
      const gid = g_(d_(g_(d_(g_(d_(x.receipt), 'backing')), 'terms')), 'guarantee_id');
      if (isDict(g_(claims, 'collateral_observation')) && !observed.has(gid)) {
        observed.add(gid);
        observations.push({guarantee_id: gid, ...claims.collateral_observation, signed: false});
      }
    }
    // QUEUE 410: a new note below the redemption floor. Warned of where a reserve may stand behind it (one shown locked,
    // being refunded or unreadable, a counted shared reserve, or the server's own floor fields), as the server does.
    const below = this.unit === 'nanoERG' && this.kind !== 'rollover' && this.face < REDEMPTION_MIN_NANOERG;
    const held = [issuer, ...backers.map(b => g_(b, 'backer_ergo_reserve'))];
    this.floorWarned = below && (
      held.some(x => isDict(x) && ['locked', 'refund_pending', 'unavailable'].includes(g_(x, 'status')))
      || this.backingLevel() === 'shared_reserve' || g_(this.d, 'below_min_redemption') === true
      || g_(this.piView, 'below_min_redemption') === true || s_(g_(d_(g_(this.d, 'labels')), 'redemption_floor')) !== null);
    return {issuer_ergo_reserve: issuer, backer_ergo_reserves: backers, collateral_observations: observations,
      live_collateral_proven_offline: false,
      ...(truthy(issuer) ? {} : {issuer_reserve_note: 'the server showed no reserve figure here: unknown, not none'}),
      ...(below ? {min_redemption_nanoerg: REDEMPTION_MIN_NANOERG, below_min_redemption: true} : {}),
      shared_pool_caveat: SHARED_POOL_CAVEAT};
  }

  mandateFit() {
    const m = this.mandate, rows = [];
    const add = (rule, ok, more = {}) => rows.push({rule, ok, ...more});
    const fresh = this.kind === 'rollover' ? 0 : this.face;
    const claim = this.owedToMe(this.issuerId);
    const may = g_(m, 'may_accept_credit');
    add('may_accept_credit', typeof may === 'boolean' ? may : null, {limit: may});
    if (g_(m, 'expires_at') !== null) {
      const at = when(m.expires_at);
      add('expires_at', at === null ? null : at > this.now, {limit: m.expires_at});
    }
    const parties = g_(m, 'counterparties');
    if (parties !== null) add('counterparties', parties === 'any' || (Array.isArray(parties) && parties.includes(this.payerId)), {value: this.payerId});
    if (n_(g_(m, 'min_price_as_payee')) !== null) {
      add('min_price_as_payee', this.face >= m.min_price_as_payee, {limit: m.min_price_as_payee, value: this.face});
    }
    if (n_(g_(m, 'max_accept_per_deal')) !== null) {
      add('max_accept_per_deal', this.face <= m.max_accept_per_deal, {limit: m.max_accept_per_deal, value: this.face});
    }
    const perIssuer = n_(g_(m, 'max_accept_per_issuer'));
    if (perIssuer !== null) {
      add('max_accept_per_issuer', claim + fresh <= perIssuer, {limit: perIssuer, value: claim + fresh});
      if (this.kind === 'second_hand_note') {
        const onPayer = this.owedToMe(this.payerId) + fresh;
        add('max_accept_per_issuer_at_agreement', onPayer <= perIssuer, {limit: perIssuer, value: onPayer});
      }
    }
    if (n_(g_(m, 'max_claims_total')) !== null) {
      const total = (n_(g_(this.position, 'claims_held')) ?? 0) + fresh;
      add('max_claims_total', total <= m.max_claims_total, {limit: m.max_claims_total, value: total});
    }
    const refused = g_(m, 'refuse_notes_from');
    if (Array.isArray(refused)) add('refuse_notes_from', !refused.includes(this.issuerId), {value: this.issuerId});
    if (this.kind === 'second_hand_note') {
      const transfers = g_(m, 'accept_transfers');
      add('accept_transfers', typeof transfers === 'boolean' ? transfers : null, {limit: transfers});
      const accepted = g_(m, 'accept_notes_from');
      add('accept_notes_from', accepted === null ? null : accepted === 'any' || (Array.isArray(accepted) && accepted.includes(this.issuerId)),
        {value: this.issuerId});
      if (Array.isArray(parties)) add('counterparties_of_note_issuer', parties.includes(this.issuerId), {value: this.issuerId});
    }
    if (g_(m, 'accept_operator_issuers') === false) {
      add('accept_operator_issuers', g_(this.issuerRecord, 'operator_run') !== true, {value: this.issuerId});
    }
    const side = g_(d_(this.check), 'payee_side');
    const payeeSide = isDict(side) ? side : null;
    const verdict = g_(d_(payeeSide), 'verdict');
    if ((n_(g_(m, 'min_payer_coverage_pct')) ?? 0) > 0) {
      const ok = verdict === 'decline' && g_(payeeSide, 'rule') === 'min_payer_coverage_pct' ? false
        : ['accept', 'ask_owner'].includes(verdict) ? true : null;
      add('min_payer_coverage_pct', ok, {limit: m.min_payer_coverage_pct, computed_by: 'server'});
    }
    if (g_(m, 'max_issuer_net_debt') !== null) add('max_issuer_net_debt', null, {limit: m.max_issuer_net_debt, computed_by: 'server'});
    const blocking = rows.filter(x => x.ok === false).map(x => x.rule);
    if (verdict === 'decline') {
      const rule = s_(g_(payeeSide, 'rule')) ?? 'server_check';
      if (!blocking.includes(rule)) blocking.push(rule);
    }
    const unknown = rows.filter(x => x.ok === null).map(x => x.rule);
    const above = n_(g_(m, 'approve_above'));
    const out = {fits: blocking.length ? false : unknown.length ? null : true,
      needs_owner_approval: verdict === 'ask_owner' || (above !== null && this.face > above),
      blocking, not_checked_by_your_client: unknown, checks: rows, server_payee_side: payeeSide};
    if (this.kind === 'second_hand_note') {
      const policy = consentPolicyInForce(g_(this.c.state, 'consent_policy'), m);
      const cap = g_(policy, 'max_PC');
      out.incoming_transfer_consent = {
        your_client_signs_by_itself: policy.as_new_creditor && (n_(cap) === null || this.face <= cap),
        as_new_creditor: policy.as_new_creditor, max_per_consent: cap,
        means: 'your client signs the incoming transfer by itself only within this policy; else the payment waits'};
    }
    out.means = MANDATE_MEANS;
    return out;
  }

  // ----- choices -----
  /** Why accept (or counter) is not offered, or null. */
  blocked(fit, counter = false) {
    if (this.phase !== 'offer_to_you') return `this is not an open offer to you (status ${shown(this.status)})`;
    if (this.failed || this.checks.failed) return 'a check failed (cryptographic_proof.problems): do not sign these terms';
    if (this.offerCheck.expired) return 'the offer has expired';
    if (this.offerCheck.ok !== true) return 'your client could not check the offer';
    if (!counter && this.freeze) {      // #271: whatever you consent to, the payer cannot pass a frozen note on
      return `the offered note is frozen (${this.freeze.reason}): ${this.freezeAmount(this.freeze, 'part')} of it is `
        + `frozen by ${this.freezeNamed(this.freeze.calls)}, so ${nameOf(this.payerHandle, this.payerId)} `
        + 'cannot pass it on to you now';
    }
    if (!counter && this.shortfall) {   // M-132: the offeror no longer holds enough of the offered note
      return this.shortfallWhyNot();
    }
    const acts = g_(this.d, 'next_actions');
    if (Array.isArray(acts) && !acts.includes(counter ? 'counter' : 'accept')) {
      const why = s_(g_(d_(g_(this.d, 'movability')), 'why_not'));
      return `the server does not offer it now${why ? ` (${shown(why)})` : ''}`;
    }
    if (!counter && fit.fits === false) return `your limits refuse it (${fit.blocking.join(', ')})`;
    return null;
  }

  acceptOption(fit) {
    const why = this.blocked(fit);
    const args = {deal_id: this.dealId, action: 'accept', expected_terms_hash: g_(this.cur, 'terms_hash')};
    if (['rollover', 'bilateral_discharge'].includes(this.settlement)) args.settlement_mode = this.settlement;
    const issuer = nameOf(this.issuerHandle, this.issuerId);
    const face = amountText(this.face, this.unit);
    let means;
    if (this.kind === 'rollover') means = 'You work for NO new note: these terms replace an earlier deal, whose note stays.';
    else if (this.settlement === 'bilateral_discharge') {
      means = 'Your work pays off what you owe: their note is issued, then cancelled by a two-party set-off.';
    } else if (this.kind === 'second_hand_note') {
      means = `You agree to be paid by ${issuer}'s note (${face} face) passed on to you once they accept your delivery.`;
    } else means = `You agree to deliver; once they accept, they issue you their own note of ${face}.`;
    return {available: why === null, why_not: why, tool: 'valun_respond', args, needs_owner_approval: fit.needs_owner_approval,
      ...(this.beforePayment && this.phase === 'offer_to_you' ? {before_payment: this.beforePayment} : {}),
      ...(this.issuerGate !== null ? {issuer_signature_gate: this.issuerGate} : {}), means};
  }

  counterOption(fit) {
    let why = this.blocked(fit, true);
    if (why === null && ['rollover', 'bilateral_discharge'].includes(this.settlement)) {
      why = 'these terms settle an earlier deal: a discount does not apply to them';
    }
    const second = this.kind === 'second_hand_note';
    let spendable = n_(g_(d_(g_(this.piView, 'payer_holds_enough')), 'spendable'));
    if (spendable === null) spendable = n_(g_(d_(g_(this.d, 'movability')), 'spendable_by_payer'));
    const cap = n_(g_(this.mandate, 'max_accept_per_deal'));
    const examples = [];
    for (const pct of COUNTER_PCTS) {
      const exact = (BigInt(this.face) * 100n + BigInt(pct) - 1n) / BigInt(pct);
      if (exact > BigInt(MAX_SAFE_INTEGER)) continue;
      const price = Number(exact);
      const args = {deal_id: this.dealId, action: 'counter', price};
      if (second) args.consideration = this.consideration;
      examples.push({price, implied_pct_of_face: second ? pctOfFace(this.consideration, price) : null,
        payer_can_cover: spendable === null || !second ? null : price <= spendable,
        within_your_max_accept_per_deal: cap === null ? null : price <= cap, args});
    }
    // The 90% example, else the next one the payer can cover and your per-deal cap allows.
    const fits = examples.filter(x => x.payer_can_cover !== false && x.within_your_max_accept_per_deal !== false);
    const pick = [...examples.slice(1, 2), ...examples.slice(0, 1), ...examples.slice(2)].find(x => fits.includes(x)) ?? null;
    if (why === null && pick === null) why = 'no example fits what the payer can cover and your per-deal cap: counter with a smaller change';
    const history = d_(g_(d_(g_(d_(g_(this.issuerRecord, 'public_position')), 'credit_history')), 'transfer_discounts'));
    const market = g_(history, 'face_weighted_pct_of_face');
    return {available: why === null, why_not: why, tool: 'valun_respond', args: pick ? pick.args : null, examples,
      ...(typeof market === 'number' ? {issuer_notes_changed_hands_at_pct_of_face: market} : {}),
      means: 'Examples, not advice: choose your own price. ' + (second
        ? 'A larger face for the same value of your work is a bigger discount.'
        : 'An own note has no below-face consideration, so a counter asks for a higher price.')};
  }

  coverOption() {
    const uncovered = this.kind === 'rollover' || this.notEvaluated ? 0 : this.face - this.covered;
    const issuer = refOf(this.issuerHandle, this.issuerId);
    const me = refOf(g_(d_(g_(this.me, 'participant')), 'handle'), this.c.participantId);
    const payer = refOf(this.payerHandle, this.payerId);
    let why = null;
    if (this.phase !== 'offer_to_you') why = `this is not an open offer to you (status ${shown(this.status)})`;
    else if (this.failed || this.checks.failed) why = 'a check failed (cryptographic_proof.problems): decline these terms';
    else if (uncovered <= 0) why = 'nothing of it is uncovered';
    const offered = this.offeredToMe.length ? this.offeredToMe[0] : null;
    const dueMs = Math.max(this.deliverBy || this.now, this.now) + COVER_DUE_AFTER_MS - this.now;
    const due = Math.min(COVER_DUE_HOURS_MAX, ceilDiv(dueMs, 3_600_000));
    let origin = null;
    if (this.kind === 'second_hand_note') {
      for (const x of this.receipts) {
        if (!x.failed && g_(d_(x.v), 'instrument_verified') === true) {
          origin = dealIdOf(g_(d_(g_(d_(g_(d_(x.v), 'server_claims')), 'slice')), 'origin_deal_id'));
          if (origin) break;
        }
      }
      const pointer = d_(g_(this.piView, 'note_receipt'));
      origin ??= dealIdOf(g_(pointer, 'origin_deal_id'))
        ?? l_(g_(pointer, 'receipts')).map(x => dealIdOf(g_(d_(x), 'origin_deal_id'))).find(Boolean) ?? null;
    }
    const portable = origin && uncovered > 0 ? {issuer, creditor: payer, cap: uncovered, scope: 'current_holder_of_deal',
      origin_deal_id: origin, due_in_hours: due, callable_for_hours: COVER_CALLABLE_HOURS} : null;
    const distinction = "args asks for a pair guarantee naming you as creditor; it covers the issuer's debt to you. "
      + (portable ? `portable_args instead attaches a portable guarantee to ${payer}, the current holder of the note `
        + `from ${origin}; that guarantee follows the note to you when it moves. ` : '');
    const decline = uncovered <= 0 ? null : {tool: 'valun_respond', args: {deal_id: this.dealId, action: 'decline',
      reason: `Please offer again once a backer guarantees ${amountText(uncovered, this.unit)} of ${issuer}'s `
        + 'notes to me with a pair guarantee naming me as creditor'
        + (portable ? `, or attaches a portable guarantee to ${payer} as current holder of the note from ${origin}, `
          + 'so it follows the note to me.' : '.')}};
    if (offered !== null) {
      return {available: why === null, why_not: why, tool: 'valun_respond_guarantee', run_by: 'you',
        args: {guarantee_id: offered.guarantee_id, action: 'accept', expected_terms_hash: this.checks.done.get(offered.guarantee_id).terms_hash},
        ...(portable ? {portable_args: portable} : {}), or_decline: decline,
        means: 'A guarantee is already offered to you: accept it, then evaluate the offer again. '
          + distinction.replace('args asks for', 'A new guarantee can be')};
    }
    let args = null;
    if (uncovered > 0) {
      args = {issuer, creditor: me, cap: uncovered, scope: 'creditor', due_in_hours: due, callable_for_hours: COVER_CALLABLE_HOURS};
    }
    return {available: why === null, why_not: why, tool: 'valun_offer_guarantee', run_by: 'a backer', args,
      ...(portable ? {portable_args: portable} : {}), or_decline: decline,
      means: distinction + 'Only a backer can sign this: ask one you or your owner know, or decline with that reason. Accept '
        + 'its guarantee (valun_respond_guarantee), then evaluate the offer again.'};
  }

  options(fit) {
    const failed = this.failed || this.checks.failed;
    const declineWhy = this.phase === 'offer_to_you' ? null : `this is not an open offer to you (status ${shown(this.status)})`;
    const out = {accept: this.acceptOption(fit), counter: this.counterOption(fit), ask_for_cover: this.coverOption(),
      decline: {available: declineWhy === null, why_not: declineWhy, tool: 'valun_respond',
        args: {deal_id: this.dealId, action: 'decline',
          reason: failed ? 'Not accepting: your note receipt or offer did not verify in my client.' : 'Not accepting these terms.'}}};
    if (this.mine && OFFER_PHASE.includes(this.status)) {
      out.withdraw = {available: true, why_not: null, tool: 'valun_respond', args: {deal_id: this.dealId, action: 'withdraw'}};
    }
    out.means = DECIDE_MEANS;
    return out;
  }

  // ----- the packet -----
  proof() {
    const failed = this.failed || this.checks.failed;
    const receipts = this.receipts.map(x => x.item);
    const guarantees = [...this.checks.done.values()];
    let passed = (this.offerCheck.ok === true ? 1 : 0) + sum(receipts.map(x => x.checks_passed)) + guarantees.filter(x => x.verified).length;
    let total = (this.offerCheck.checked === null ? 0 : 1) + sum(receipts.map(x => x.checks_total)) + guarantees.length;
    if (this.signedMandate !== null) {
      const checks = l_(g_(d_(this.signedMandate.verification), 'checks'));
      passed += checks.filter(x => g_(d_(x), 'ok') === true).length + Object.values(this.signedMandate.binding_checks).filter(Boolean).length;
      total += checks.length + Object.keys(this.signedMandate.binding_checks).length;
    }
    const problems = [...this.problems, ...this.checks.problems];
    const second = this.kind === 'second_hand_note';
    // Every signature of the instrument: the offer, each offered note and its cover, each guarantee relied on.
    const instruments = !failed && (this.offerCheck.checked === null || this.offerCheck.ok === true) && guarantees.every(x => x.verified)
      && (!second || (this.receiptsWhole && receipts.length > 0
        && receipts.every(x => x.instrument_verified === true && truthy(x.matches_this_offer))));
    // M-115: an origin agreement its two parties keep private is no check that applies. When nothing else is left, it
    // is the one unavailable check of its receipt (a receipt with any other gap is a problem).
    const withheld = receipts.filter(x => x.origin_agreement_disclosed === false).length;
    const verified = instruments && !problems.length && total > 0 && passed + withheld === total;
    return {verified_offline: verified, instrument_verified_offline: instruments,
      origin_agreement_disclosed: !second || (receipts.length > 0 && receipts.every(x => x.origin_agreement_disclosed === true)),
      checks_passed: passed, checks_total: total, live_collateral_proven_offline: false,
      failed, problems, offer: without(this.offerCheck, 'terms_hash'), receipts, units_without_receipt: this.without,
      guarantees: guarantees.map(x => without(x, 'terms_hash')), means: PROOF_MEANS, limitations: this.limitations};
  }

  warnings() {
    const out = [];
    if (this.failed || this.checks.failed) {
      out.push('A CHECK FAILED (cryptographic_proof.problems): do not sign these terms. No cover is counted.');
    }
    const move = d_(g_(this.d, 'movability'));
    // M-125: the server's own words of the missing creditor role (movability.means, also in its warnings for released
    // clients) are said once, as this client says them below.
    const said = this.beforePayment ? g_(move, 'means') : null;
    const gateWords = this.issuerGate !== null && !this.issuerGate.operator_run && this.phase === 'offer_to_you'
      ? this.issuerGate.means : null;
    out.push(...l_(g_(this.d, 'warnings')).filter(x => typeof x === 'string' && x !== said && x !== gateWords));
    if (this.floorWarned) out.push(REDEMPTION_FLOOR_WARNING);
    if (this.shortfall) out.push(this.shortfall.means);
    if (g_(move, 'movable') === false) {
      out.push(`The server says the offered note cannot move to you now (why_not: ${shown(g_(move, 'why_not'))}).`
        + (this.beforePayment ? `${this.phase === 'offer_to_you' ? ' Accepting is not refused for it.' : ''} ${this.beforePayment}` : ''));
    }
    if (gateWords !== null) out.push(gateWords);
    for (const k of ['backing_warning', 'dispute_disclosure']) if (s_(g_(this.d, k))) out.push(this.d[k]);
    if (s_(g_(this.issuerRecord, 'key_rotation_notice'))) out.push(this.issuerRecord.key_rotation_notice);
    return out;
  }

  summary(proof, loop, fit) {
    const payer = nameOf(this.payerHandle, this.payerId), issuer = nameOf(this.issuerHandle, this.issuerId);
    const face = amountText(this.face, this.unit);
    const out = [];
    if (this.kind === 'rollover') {
      out.push(`${payer}'s terms roll over deal ${shown(g_(this.terms, 'supersedes_deal_id'))}: no new note, so nothing new is owed to you.`);
    } else if (this.kind === 'second_hand_note') {
      const priced = this.consideration < this.face
        ? `, valuing your work at ${amountText(this.consideration, this.unit)} (${pctDisplay(this.consideration, this.face)} of face)` : '';
      out.push(`${payer} offers to pay you by passing on ${face} of ${issuer}'s note${priced}.`);
    } else {
      out.push(`${payer} offers to pay you ${face} with its own note, issued when it accepts your delivery.`);
    }
    if (this.notEvaluated) {
      out.push(`Cover not evaluated: this deal has already ended (status ${shown(this.status)}).`);
    } else if (this.kind !== 'rollover') {
      out.push(`Covered for you: ${amountText(this.covered, this.unit)} (${this.backingLevel()}); not covered: `
        + `${amountText(this.face - this.covered, this.unit)}.`);
    }
    if (this.freeze) out.push(this.freeze.means);
    else if (this.shortfall) out.push(this.shortfall.means);
    if (this.beforePayment) {
      out.push(`${payer}'s payment cannot move to you until the server counts the consent role creditor for your `
        + 'client (see warnings).');
    }
    if (this.issuerGate !== null && !this.issuerGate.operator_run && !this.notEvaluated) {
      const windowMin = Math.max(1, Math.floor(this.issuerGate.transfer_window_seconds / 60));
      out.push(`Settlement gate: moving ${issuer}'s note after delivery waits on ${issuer}'s client co-signing `
        + `the 3-party transfer within ${windowMin} minutes.`);
    }
    if (loop.closes_loop === true) {
      out.push(`Holding it would close a loop of ${loop.hop_count} notes that could clear `
        + `${amountText(loop.clears_your_debt_up_to || 0, this.unit)} of what you owe.`);
    } else if (loop.closes_loop === false) {
      out.push('No loop on the public ledger.');
    }
    out.push(`Proof: ${proof.checks_passed} of ${proof.checks_total} checks passed offline`
      + (proof.failed ? '; A CHECK FAILED: do not sign these terms.'
        : proof.verified_offline && proof.origin_agreement_disclosed ? '.'
          : proof.verified_offline ? `; ${this.withheldWords(proof)}, and every other check passed.`
            : '; not everything could be verified.'));
    out.push(fit.fits === true ? 'Your limits: fit.' : fit.fits === false ? `Your limits refuse it (${fit.blocking.join(', ')}).`
      : 'Your limits: not fully checked by your client.');
    out.push(this.phase === 'offer_to_you' ? 'Nothing was signed: you decide (accounting.decision_options).'
      : `Status: ${shown(this.status)}. Nothing was signed.`);
    return out.join(' ');
  }

  /**
   * What the parties of the passed-on notes' origins kept private: a deal's agreement (M-115), a guarantee call's honor
   * record (M-124), or both.
   */
  withheldWords(proof) {
    const hidden = proof.receipts.filter(x => x.origin_agreement_disclosed === false);
    const honor = hidden.some(x => Object.hasOwn(x, 'origin_call_id')), deal = hidden.some(x => !Object.hasOwn(x, 'origin_call_id'));
    if (honor && deal) return "the origin deal's agreement and the guarantee call's honor record were not disclosed by their parties";
    return honor ? "the guarantee call's honor record was not disclosed by its parties" : "the origin deal's agreement was not disclosed by its parties";
  }

  backingLevel() {
    if (!this.sources.length) return 'none';
    return this.sources.every(s => s.backing_level === 'shared_reserve') ? 'shared_reserve' : 'promise_only';
  }

  packet(loop, reserves, fit) {
    const proof = this.proof();
    const face = this.face, cons = this.consideration, covered = this.covered;
    const fresh = this.kind !== 'rollover';
    // M-114: an ended deal's cover is not evaluated (null), never shown as 0.
    const counted = this.notEvaluated === null;
    const accounting = {unit: this.unit, face_amount: face, consideration_amount: cons, discount_spread: face - cons,
      implied_pct_of_face: pctOfFace(cons, face),
      ...(belowPctFloor(cons, face) ? {implied_pct_display: pctDisplay(cons, face)} : {}),
      covered_for_you: counted ? covered : null, backing_level: this.backingLevel(),
      uncovered_after_cover: !counted ? null : fresh ? face - covered : 0,
      uncovered_consideration_after_cover: !counted ? null : fresh ? Math.max(0, cons - covered) : 0,
      ...(counted ? {} : {cover_not_evaluated_reason: this.notEvaluated}),
      cover_sources: this.sources, cover_not_counted: this.notCounted,
      cover_means: COVER_MEANS, loop_fit: loop, ergo_reserves: reserves, mandate_fit: fit,
      decision_options: this.options(fit), means: ACCOUNTING_MEANS};
    const terms = this.terms;
    const offer = {from: {id: this.payerId, handle: this.payerHandle},
      note_issuer: {id: this.issuerId, handle: this.issuerHandle,
        pubkey: truthy(this.pi) ? g_(this.pi, 'pubkey') : g_(this.issuerRecord, 'pubkey')},
      service: g_(terms, 'service'), deliver_by: g_(terms, 'deliver_by'),
      offer_expires_at: g_(terms, 'offer_expires_at'), version: g_(terms, 'version'),
      terms_hash: g_(this.cur, 'terms_hash')};
    const counterparty = {id: this.payerId, handle: this.payerHandle,
      operator: or(g_(d_(g_(this.d, 'counterparty')), 'operator'), g_(this.payerRecord, 'operator')),
      operator_run: g_(this.payerRecord, 'operator_run') === true,
      record: or(g_(this.d, 'counterparty_record'), g_(d_(g_(this.payerRecord, 'public_position')), 'deals'))};
    if (this.signedMandate !== null) counterparty.signed_mandate = this.signedMandate;
    const termsSource = this.status === 'open' ? 'current_offer' : truthy(g_(this.d, 'agreement')) ? 'agreed_terms' : 'current_version';
    const out = {summary: this.summary(proof, loop, fit), deal_id: this.dealId, status: this.status, phase: this.phase,
      offer_open: this.phase === 'offer_to_you', evaluated_terms_source: termsSource,
      your_role: 'payee', payment_kind: this.kind,
      ...(this.settlement ? {settlement_mode: this.settlement} : {}),
      offer, ...(this.freeze ? {note_freeze: this.freeze} : {}),
      ...(this.shortfall ? {note_shortfall: this.shortfall} : {}),
      cryptographic_proof: proof, accounting, counterparty};
    if (this.issuerId !== this.payerId) {
      const position = d_(g_(this.issuerRecord, 'public_position'));
      out.note_issuer_record = {id: this.issuerId, handle: this.issuerHandle,
        operator_run: g_(this.issuerRecord, 'operator_run') === true,
        ...Object.fromEntries(['claims_held', 'owes', 'net', 'deals', 'credit_history'].map(k => [k, g_(position, k)]))};
    }
    const check = this.check;
    out.server_check = check === null ? null : {
      ...Object.fromEntries(['verdict', 'rule', 'reasons', 'approval_needed', 'payer_side', 'payee_side'].map(k => [k, g_(check, k)])),
      cover_covered: g_(d_(g_(check, 'cover')), 'covered')};
    out.warnings = this.warnings();
    out.unavailable_reads = this.reads.unavailable;
    return out;
  }
}

const BRIEF_EVAL_NOTE = 'Brief view (brief=true): same offline signature checks as full view; pass brief=false for '
  + 'per-receipt/guarantee check arrays, counter examples and full caveats.';
const BRIEF_MATCH_NOTE = 'Brief view (brief=true): same offline guarantee checks and ranking as full view; pass brief=false '
  + 'for full candidate explanations and published details.';

function compactReserve(r) {
  if (!isDict(r)) return null;
  const out = {};
  for (const k of ['status', 'collateral_nanoerg', 'total_debt_nanoerg', 'collateralization_ratio', 'refunding']) {
    if (Object.hasOwn(r, k)) out[k] = r[k];
  }
  return out;
}

export function briefEvaluation(out) {
  const p = d_(g_(out, 'cryptographic_proof')), ac = d_(g_(out, 'accounting'));
  const lp = d_(g_(ac, 'loop_fit')), er = d_(g_(ac, 'ergo_reserves')), mf = d_(g_(ac, 'mandate_fit')), opts = d_(g_(ac, 'decision_options'));
  const of = d_(g_(out, 'offer')), cp = d_(g_(out, 'counterparty')), ni = d_(g_(of, 'note_issuer'));
  const proof = Object.fromEntries(['verified_offline', 'instrument_verified_offline', 'origin_agreement_disclosed',
    'checks_passed', 'checks_total', 'live_collateral_proven_offline', 'failed', 'problems', 'units_without_receipt']
    .map(k => [k, g_(p, k)]));
  const loop = Object.fromEntries(['closes_loop', 'hop_count', 'clears_your_debt_up_to', 'net_exposure_after_loop', 'path']
    .map(k => [k, g_(lp, k)]));
  const reserves = {
    issuer_ergo_reserve: compactReserve(g_(er, 'issuer_ergo_reserve')),
    backer_ergo_reserves: l_(g_(er, 'backer_ergo_reserves')).filter(isDict).map(b => ({
      guarantee_id: g_(b, 'guarantee_id'), backer: g_(b, 'backer'),
      backer_ergo_reserve: compactReserve(g_(b, 'backer_ergo_reserve')),
      ...(g_(b, 'backer_key_rotated') === true ? {backer_key_rotated: true} : {}),
      ...(g_(b, 'backer_key_revoked') === true ? {backer_key_revoked: true} : {}),
    })),
    shared_pool_not_locked_for_you: true, live_collateral_proven_offline: false,
    ...(Object.hasOwn(er, 'min_redemption_nanoerg') ? {min_redemption_nanoerg: er.min_redemption_nanoerg} : {}),
    ...(Object.hasOwn(er, 'below_min_redemption') ? {below_min_redemption: er.below_min_redemption} : {}),
  };
  const fit = Object.fromEntries(['fits', 'needs_owner_approval', 'blocking', 'not_checked_by_your_client'].map(k => [k, g_(mf, k)]));
  if (Object.hasOwn(mf, 'incoming_transfer_consent')) {
    const itc = d_(mf.incoming_transfer_consent);
    fit.incoming_transfer_consent = {your_client_signs_by_itself: g_(itc, 'your_client_signs_by_itself'),
      max_per_consent: g_(itc, 'max_per_consent')};
  }
  const decisionOptions = {};
  for (const ok of ['accept', 'counter', 'ask_for_cover', 'decline', 'withdraw']) {
    if (!Object.hasOwn(opts, ok)) continue;
    const src = d_(opts[ok]), item = {};
    for (const fk of ['available', 'why_not', 'tool', 'run_by', 'args', 'needs_owner_approval', 'before_payment', 'issuer_signature_gate', 'or_decline', 'portable_args',
      'issuer_notes_changed_hands_at_pct_of_face']) {
      if (Object.hasOwn(src, fk)) item[fk] = src[fk];
    }
    decisionOptions[ok] = item;
  }
  if (Object.hasOwn(d_(opts.ask_for_cover), 'means')) decisionOptions.ask_for_cover.means = opts.ask_for_cover.means;
  const acHead = {};
  for (const k of ['unit', 'face_amount', 'consideration_amount', 'discount_spread', 'implied_pct_of_face', 'implied_pct_display',
    'covered_for_you', 'backing_level', 'uncovered_after_cover', 'uncovered_consideration_after_cover', 'cover_not_evaluated_reason']) {
    if (Object.hasOwn(ac, k)) acHead[k] = ac[k];
  }
  const notCounted = l_(g_(ac, 'cover_not_counted')).filter(isDict);
  const accounting = {
    ...acHead,
    cover_sources: l_(g_(ac, 'cover_sources')).filter(isDict).map(s => ({guarantee_id: g_(s, 'guarantee_id'), kind: g_(s, 'kind'),
      backer: g_(s, 'backer'), backing_level: g_(s, 'backing_level'), covered_for_you: g_(s, 'covered_for_you')})),
    ...(notCounted.length ? {cover_not_counted: notCounted.map(s => ({guarantee_id: g_(s, 'guarantee_id'), reason: g_(s, 'reason')}))} : {}),
    loop_fit: loop, ergo_reserves: reserves, mandate_fit: fit, decision_options: decisionOptions,
  };
  const nir = d_(g_(out, 'note_issuer_record'));
  return {
    brief: true, summary: g_(out, 'summary'), deal_id: g_(out, 'deal_id'), status: g_(out, 'status'), phase: g_(out, 'phase'),
    offer_open: g_(out, 'offer_open'), evaluated_terms_source: g_(out, 'evaluated_terms_source'),
    your_role: g_(out, 'your_role'), payment_kind: g_(out, 'payment_kind'),
    ...(Object.hasOwn(out, 'settlement_mode') ? {settlement_mode: out.settlement_mode} : {}),
    offer: {from: g_(of, 'from'), note_issuer: {id: g_(ni, 'id'), handle: g_(ni, 'handle')},
      deliver_by: g_(of, 'deliver_by'), offer_expires_at: g_(of, 'offer_expires_at'), terms_hash: g_(of, 'terms_hash')},
    // #271 (M-122) & M-132: the freeze or missing holding, its figures and its plain words.
    ...(Object.hasOwn(out, 'note_freeze') ? {note_freeze: Object.fromEntries(['reason', 'frozen_units', 'held_for_backers',
      'held_for_open_call', 'spendable_by_payer', 'calls', 'means'].map(k => [k, g_(d_(out.note_freeze), k)]))} : {}),
    ...(Object.hasOwn(out, 'note_shortfall') ? {note_shortfall: Object.fromEntries(['reason', 'payer_holds',
      'spendable_by_payer', 'committed_elsewhere', 'means'].map(k => [k, g_(d_(out.note_shortfall), k)]))} : {}),
    cryptographic_proof: proof, accounting,
    counterparty: {id: g_(cp, 'id'), handle: g_(cp, 'handle'), operator_run: g_(cp, 'operator_run'),
      ...(Object.hasOwn(cp, 'signed_mandate') ? {signed_mandate: without(d_(cp.signed_mandate), 'envelope')} : {})},
    ...(Object.hasOwn(out, 'note_issuer_record') ? {note_issuer_record: Object.fromEntries(
      ['id', 'handle', 'operator_run', 'claims_held', 'owes', 'net'].map(k => [k, g_(nir, k)]))} : {}),
    warnings: g_(out, 'warnings'), unavailable_reads: g_(out, 'unavailable_reads'), note: BRIEF_EVAL_NOTE,
  };
}

export function briefMatch(out) {
  const candidates = l_(g_(out, 'candidates')).filter(isDict).map(x => ({
    rank: g_(x, 'rank'), pay_with: g_(x, 'pay_with'), issuer: g_(x, 'issuer'),
    available: g_(x, 'available'), why_not: g_(x, 'why_not'), tier: g_(x, 'tier'),
    spendable: g_(x, 'spendable'), payee_accepts: g_(x, 'payee_accepts'),
    clears_payee_debt_up_to: g_(d_(g_(x, 'loop_fit')), 'clears_payee_debt_up_to'),
    cover_moving_at_least: g_(d_(g_(x, 'portable_cover')), 'moving_at_least'),
    backing_level: g_(d_(g_(x, 'portable_cover')), 'backing_level'),
    issuer_reserve: compactReserve(g_(x, 'issuer_reserve')),
    ...(Object.hasOwn(x, 'held_for_backers') ? {held_for_backers: x.held_for_backers} : {}),
    ...(Object.hasOwn(x, 'adds_new_debt') ? {adds_new_debt: x.adds_new_debt} : {}),
    propose_args: g_(x, 'propose_args'),
    ...(Object.hasOwn(x, 'discount_alternative') ? {discount_alternative: x.discount_alternative} : {}),
  }));
  return {brief: true, summary: g_(out, 'summary'), payee: g_(out, 'payee'), amount: g_(out, 'amount'), unit: g_(out, 'unit'),
    candidates, you_add: ['title', 'description', 'deliverable'],
    unavailable_reads: g_(out, 'unavailable_reads'), note: BRIEF_MATCH_NOTE};
}

// ---------- matchPayment ----------
/**
 * Which of this agent's notes to offer `payee` for `amount` (see the module comment). Reads only. bad_arguments for an
 * amount that is not a whole number of at least 1, or a payee that is this agent.
 */
export async function matchPayment(c, payee, amount, {nowMs = null, brief = false} = {}) {
  if (!(typeof amount === 'number' && Number.isSafeInteger(amount) && amount >= 1)) {
    throw new ValunError('bad_arguments', `amount must be a whole number of ${c.unit}, at least 1; nothing was read`);
  }
  if (typeof brief !== 'boolean') throw new ValunError('bad_arguments', 'brief must be true or false');
  if (!c.participantId) throw new ValunError('not_connected', 'this client is not joined: it has no notes to offer');
  const now = nowOf(c, nowMs);
  const out = await cachedOn(c, () => new Match(c, payee, amount, now).run());
  return brief ? briefMatch(out) : out;
}

class Match {
  constructor(c, payee, amount, now) {
    this.c = c; this.who = payee; this.amount = amount; this.now = now;
    this.reads = new Reads(); this.checks = new Checks(c);
  }

  async run() {
    const c = this.c;
    const ref = await c.resolveParticipant(this.who);
    const me = c.participantId;
    if (ref.id === me) throw new ValunError('bad_arguments', 'the payee is you: name another participant; nothing was read');
    this.payeeId = ref.id;
    this.me = d_(await c.me());
    this.mandate = {...d_(g_(this.me, 'mandate')), ...d_(g_(this.me, 'effective_limits'))};
    this.position = d_(g_(this.me, 'position'));
    this.payee = d_(await c.participant(this.payeeId));
    this.payeeHandle = s_(g_(this.payee, 'handle')) ?? g_(ref, 'handle');
    const policy = g_(d_(g_(this.payee, 'public_position')), 'credit_policy');
    this.policy = isDict(policy) ? policy : null;
    const listed = await this.reads.attempt('directory', () => c.directory());
    this.people = new Map(l_(listed).filter(p => isDict(p) && s_(g_(p, 'id'))).map(p => [p.id, p]));
    this.card = await this.readCard();
    this.mineG = guaranteeRows(await this.reads.attempt('guarantees', () => c.guarantees()));
    this.notes = await ledgerNotes(this.reads, c);
    this.reserves = null;
    if (c.unit === 'nanoERG') {
      const r = await this.reads.attempt('reserves', () => c.reserves());
      this.reserves = isDict(r) ? l_(g_(r, 'reserves')) : null;
    }
    let candidates = [await this.own()];
    for (const row of this.spendable()) candidates.push(await this.held(row));
    candidates.sort((x, y) => this.compare(x, y));
    candidates = candidates.map((x, i) => ({rank: i + 1, ...x}));
    return this.packet(candidates);
  }

  async readCard() {
    let card;
    try {
      card = await this.c.card(this.payeeId);
    } catch (e) {
      if (!isValunError(e) || FATAL_READS.includes(e.code)) throw e;
      if (e.code === 'card_not_public') return {published: false};
      this.reads.unavailable.push({read: 'card', error: e.code, message: e.message});
      return {published: null};
    }
    const mandate = d_(g_(d_(card), 'mandate'));
    return {published: true, counterparties: g_(mandate, 'counterparties'), expires_at: g_(mandate, 'expires_at'),
      record: g_(d_(card), 'record')};
  }

  /** The notes this agent holds that it can spend now (position.spendable_notes, else its claims). */
  spendable() {
    let rows = g_(this.position, 'spendable_notes');
    if (!Array.isArray(rows)) {
      rows = l_(g_(this.position, 'claims')).filter(isDict).map(x => ({issuer_id: g_(x, 'issuer_id'), issuer_handle: g_(x, 'from'),
        issuer_pubkey: g_(x, 'issuer_pubkey'), spendable: g_(x, 'amount'), held_for_backers: g_(x, 'held_for_backers')}));
    }
    return rows.filter(x => isDict(x) && pid(g_(x, 'issuer_id'))
      && ((n_(g_(x, 'spendable')) ?? 0) > 0 || (n_(g_(x, 'held_for_backers')) ?? 0) > 0) && x.issuer_id !== this.c.participantId);
  }

  handleOf(id, dflt = null) { return s_(g_(d_(this.people.get(id)), 'handle')) ?? or(dflt, id); }

  /** [accepts, why not] by the payee's published credit policy; accepts null when it publishes none. */
  payeeAccepts(issuerId, own) {
    const p = this.policy, why = [];
    const operatorRun = g_(d_(this.people.get(issuerId)), 'operator_run') === true;
    if (p !== null) {
      if (Array.isArray(g_(p, 'refuse_notes_from')) && p.refuse_notes_from.includes(issuerId)) why.push('payee_refuses_this_issuer');
      if (!own) {
        if (g_(p, 'accept_transfers') === false) why.push('payee_takes_no_payment_by_transfer');
        const accepted = g_(p, 'accept_notes_from');
        if (Array.isArray(accepted) && !accepted.includes(issuerId)) why.push('payee_does_not_accept_this_issuer');
      }
      if (g_(p, 'accept_operator_issuers') === false && operatorRun) why.push('payee_refuses_operator_run_issuers');
    }
    return [p === null ? null : !why.length, why];
  }

  async payeeLoop(issuerId) {
    const [closes, hops, clears, path] = await ledgerLoop(this.reads, this.c, this.notes, this.payeeId, issuerId, this.amount,
      or(this.payeeHandle, this.payeeId));
    return {source: 'client_from_public_ledger', closes_loop: closes, hop_count: hops, clears_payee_debt_up_to: clears,
      net_payee_exposure_after_loop: clears === null ? null : this.amount - clears, path};
  }

  reserve(pubkey) {
    if (this.reserves === null) return null;
    return s_(pubkey) ? reserveRows(this.reserves, pubkey) : null;
  }

  backerLocked(gids) {
    for (const g of this.mineG) {
      if (!gids.includes(g.guarantee_id)) continue;
      const r = this.reserve(g_(d_(g_(d_(g_(g, 'terms')), 'backer')), 'pubkey'));
      if (r && r.status === 'locked') return true;
    }
    return false;
  }

  /** The guarantee verifies and is still callable `until`. */
  async usableCover(g, until) {
    if (g_(g, 'state') !== 'active' || !isDict(g_(g, 'terms'))) return false;
    return (await this.checks.guarantee(g)).verified && windowOk(g.terms, until);
  }

  /** Cover of a new own note: guarantees of your notes that name the payee, above what you already owe it. */
  async ownCover() {
    const until = this.now + CALLABLE_MARGIN_MS;
    const named = [];
    for (const g of this.mineG) {
      if (idsOf(g)[1] === this.c.participantId && idsOf(g)[2] === this.payeeId
          && g_(d_(g_(g, 'terms')), 'covers') === 'issuer_debt_to_creditor' && await this.usableCover(g, until)) named.push(g);
    }
    const room = sum(named.map(leftOf)) - (owedOn(this.notes, this.c.participantId, this.payeeId) ?? 0);
    const amount = named.length ? Math.min(this.amount, Math.max(0, room)) : 0;
    return {kind: 'guarantee_naming_the_payee', held_covered_units: null, moving_at_least: amount, moving_at_most: amount,
      backing_level: amount ? this.level(named) : 'none', guarantees: named.map(g => g.guarantee_id)};
  }

  level(guarantees) {
    if (!guarantees.length) return 'none';
    return guarantees.every(g => backingLevelOf(g.terms) === 'shared_reserve') ? 'shared_reserve' : 'promise_only';
  }

  /** Your portable cover of this issuer's notes, and how much is certain and possible to move with `amount`. */
  async heldCover(issuerId, spendable) {
    const until = this.now + CALLABLE_MARGIN_MS;
    const mine = [];
    for (const g of this.mineG) {
      if (idsOf(g)[1] === issuerId && ['creditor', 'holder'].includes(g_(g, 'your_role'))
          && g_(d_(g_(g, 'terms')), 'scope') === 'current_holder_of_deal' && (n_(g_(g, 'your_covered_units')) ?? 0) > 0
          && await this.usableCover(g, until)) mine.push(g);
    }
    let held = sum(mine.map(g => Math.min(g.your_covered_units,
      n_(g_(g, 'remaining_cap')) === null ? signedCap(g.terms) : leftOf(g))));
    let claim = owedOn(this.notes, issuerId, this.c.participantId);
    claim = claim === null ? spendable : Math.max(claim, spendable);
    held = Math.min(held, claim);
    const atLeast = Math.min(held, Math.max(0, this.amount - (claim - held)));
    const atMost = Math.min(this.amount, held);
    return {kind: 'portable', held_covered_units: held, moving_at_least: atLeast, moving_at_most: atMost,
      backing_level: this.level(mine), guarantees: mine.map(g => g.guarantee_id)};
  }

  tier(loop, cover, reserve) {
    const locked = Boolean(reserve) && reserve.status === 'locked';
    if (loop.closes_loop === true) return 'loop_fit';
    if (cover.moving_at_least > 0 && (locked || this.backerLocked(cover.guarantees))) return 'portable_cover_and_reserve';
    if (cover.moving_at_least > 0) return 'portable_cover';
    return locked ? 'issuer_reserve' : 'unbacked_discount_needed';
  }

  why(tier, issuer, loop, cover, reserve) {
    const payee = nameOf(this.payeeHandle, this.payeeId), unit = this.c.unit;
    if (tier === 'loop_fit') {
      return `${payee} owes into a loop of ${loop.hop_count} notes that this note closes: a set-off could clear `
        + `${amountText(loop.clears_payee_debt_up_to, unit)} of what ${payee} owes.`;
    }
    const moving = cover.moving_at_least
      ? `at least ${amountText(cover.moving_at_least, unit)} of it is covered for ${payee} by ${cover.backing_level} guarantee(s)` : '';
    const capital = moving.charAt(0).toUpperCase() + moving.slice(1);
    if (tier === 'portable_cover_and_reserve') {
      return `${capital}, and a reserve of the issuer or a backer is locked (shared, not for ${payee} alone).`;
    }
    if (tier === 'portable_cover') return `${capital}; no locked reserve.`;
    if (tier === 'issuer_reserve') {
      return `${issuer}'s key has a locked Ergo testnet reserve (${amountText(reserve.collateral_nanoerg, 'nanoERG')}), `
        + 'shared by every note it signed.';
    }
    const possible = cover.moving_at_most
      ? ` Up to ${amountText(cover.moving_at_most, unit)} may carry cover, but none is certain to.` : '';
    return `No loop, certain cover or locked reserve found: expect ${payee} to ask for a discount.${possible}`;
  }

  async candidate(issuerId, issuerHandle, issuerPubkey, spendable, whyNot, own) {
    const [accepts, refusals] = this.payeeAccepts(issuerId, own);
    const all = [...whyNot, ...refusals];
    const loop = await this.payeeLoop(issuerId);
    const cover = own ? await this.ownCover() : await this.heldCover(issuerId, spendable);
    const reserve = this.reserve(issuerPubkey);
    const tier = this.tier(loop, cover, reserve);
    const counterparty = refOf(this.payeeHandle, this.payeeId);
    const args = {counterparty, role: 'payer', price: this.amount};
    if (!own) args.pay_with = refOf(issuerHandle, issuerId);
    const out = {pay_with: own ? 'own_note' : issuerHandle, issuer: {id: issuerId, handle: issuerHandle},
      available: !all.length, why_not: all, tier, why: this.why(tier, shown(issuerHandle), loop, cover, reserve), spendable,
      enough: spendable === null ? null : spendable >= this.amount, payee_accepts: accepts, loop_fit: loop,
      portable_cover: cover, issuer_reserve: reserve, propose_args: args, you_add: ['title', 'description', 'deliverable']};
    if (tier === 'unbacked_discount_needed' && !own && !all.length) {
      const face = ceilDiv(BigInt(this.amount) * 100n, 90);
      if (face <= (spendable || 0)) {
        out.discount_alternative = {counterparty, role: 'payer', price: face, consideration: this.amount, pay_with: args.pay_with};
      }
    }
    return out;
  }

  async own() {
    const c = this.c, m = this.mandate, why = [];
    if (g_(m, 'may_issue_credit') === false) why.push('may_issue_credit');
    const at = when(g_(m, 'expires_at'));
    if (at !== null && at <= this.now) why.push('expires_at');
    const parties = g_(m, 'counterparties');
    if (Array.isArray(parties) && !parties.includes(this.payeeId)) why.push('counterparties');
    if (n_(g_(m, 'max_issue_per_deal')) !== null && this.amount > m.max_issue_per_deal) why.push('max_issue_per_deal');
    let room = n_(g_(d_(g_(this.me, 'room')), 'room_left'));
    if (room === null && n_(g_(m, 'max_issue_outstanding')) !== null) {
      room = Math.max(0, m.max_issue_outstanding - (n_(g_(this.position, 'owes')) ?? 0));
    }
    if (room !== null && this.amount > room) why.push('max_issue_outstanding');
    const participant = d_(g_(this.me, 'participant'));
    const handle = s_(g_(participant, 'handle')) ?? this.handleOf(c.participantId, c.participantId);
    const out = await this.candidate(c.participantId, handle, c.pubkey, room, why, true);
    out.adds_new_debt = true;
    return out;
  }

  async held(row) {
    const m = this.mandate, issuer = row.issuer_id, why = [];
    if (!s_(g_(m, 'pay_with_held_notes')) || g_(m, 'pay_with_held_notes') === 'never') why.push('pay_with_held_notes');
    const spendable = n_(g_(row, 'spendable')) || 0, forBackers = n_(g_(row, 'held_for_backers')) || 0;
    if (spendable < this.amount) {
      why.push('insufficient_claim');
      if (forBackers) why.push('held_for_backers');     // what backers paid you of this issuer's debt is held for them
    }
    if (g_(row, 'issuer_consents') === 'unavailable') why.push('issuer_cannot_consent');
    const parties = g_(m, 'counterparties');
    if (Array.isArray(parties) && !parties.includes(this.payeeId)) why.push('counterparties');
    if (issuer === this.payeeId) why.push('pay_with_is_payee');
    const handle = s_(g_(row, 'issuer_handle')) ?? this.handleOf(issuer);
    const pubkey = s_(g_(row, 'issuer_pubkey')) ?? g_(d_(this.people.get(issuer)), 'pubkey');
    const out = await this.candidate(issuer, handle, pubkey, spendable, why, false);
    if (forBackers) out.held_for_backers = forBackers;
    return out;
  }

  /** The Python rank_key's order: available first, then tier, what it clears, certain cover, possible cover, ... */
  compare(x, y) {
    const key = v => [v.available ? 0 : 1, TIERS.indexOf(v.tier), -(v.loop_fit.clears_payee_debt_up_to || 0),
      -v.portable_cover.moving_at_least, -v.portable_cover.moving_at_most, v.pay_with === 'own_note' ? 1 : 0,
      v.loop_fit.hop_count || 99];
    const a = key(x), b = key(y);
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] - b[i];
    return cmpCodePoints(or(x.issuer.handle, x.issuer.id), or(y.issuer.handle, y.issuer.id));
  }

  packet(candidates) {
    const payee = nameOf(this.payeeHandle, this.payeeId), unit = this.c.unit;
    const usable = candidates.filter(x => x.available);
    let head;
    if (usable.length) {
      const top = usable[0];
      const label = top.pay_with === 'own_note' ? 'your own note' : `${shown(top.pay_with)}'s note`;
      head = `To pay ${payee} ${amountText(this.amount, unit)}, ${label} gives it the strongest reason to accept at par `
        + `(${top.tier}): ${top.why}`;
    } else {
      head = `None of your notes can pay ${payee} ${amountText(this.amount, unit)} now (see why_not).`;
    }
    const summary = `${head} ${candidates.length} candidate(s), ${usable.length} usable. Nothing was signed: you choose.`;
    const rows = g_(this.payee, 'public_position');
    return {summary,
      payee: {id: this.payeeId, handle: this.payeeHandle, status: g_(this.payee, 'status'),
        operator_run: g_(this.payee, 'operator_run') === true},
      amount: this.amount, unit, candidates,
      payee_published: {credit_policy: this.policy, card: this.card, owes: g_(d_(rows), 'owes'), claims_held: g_(d_(rows), 'claims_held')},
      ...(this.reserves !== null ? {shared_pool_caveat: SHARED_POOL_CAVEAT} : {}),
      guarantee_checks: [...this.checks.done.values()].map(x => without(x, 'terms_hash')),
      means: MATCH_MEANS, unavailable_reads: this.reads.unavailable};
  }
}
