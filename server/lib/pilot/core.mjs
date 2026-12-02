// Valun pilot network core (valun-pilot-1). See docs/PILOT-API.md.
// Authentication = hashed bearer tokens; signing authority = participant-held keys (server only verifies, using Basis's
// own basis_core code through the signer runner); delegation = owner-set mandate enforced here at every agent action.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {AsyncLocalStorage} from 'node:async_hooks';
import {statusClass, bucketCounts, inboxSection, POSITION_BUCKETS} from './status.mjs';
import {ordinaryTimestamp, BasisError} from '../basis.mjs';
import {effectiveMode, featuresFor, validateCaps, BOUND_NOTE_MS, TRANSFER_MS, SETOFF_MS, SETOFF_TTL_MS, PRIOR_ACK, NOVATION_MAX_AGE_MS,
  SETOFF_MAX_SLOTS, SETOFF_SLOT_USABLE_MS, SETOFF_SLOT_TAIL_MS, SETOFF_PHASE1_TTL_MS, SETOFF_TWO_PHASE, setoffSlotSchedule} from './caps.mjs';
import {assertListingTakeable, listingDeals} from './market.mjs';
// Wave 33 (lib/pilot/presentment.mjs, which imports this module and uses what it imports only inside functions, as
// market.mjs does): an issuer's presentment record on its directory record, and an acceptance of a presentment's deal
// refused for the holder's side.
import {presentmentFields, noteAcceptRefusal, issuanceCounterSnapshot} from './presentment.mjs';
import {TRACKER_SHA256_PINS} from './pins.mjs';
import {ensureJournal, appendEntries, backfillJournal, flushEdgeLog, repairEdgeLog, journalFor, edgeEntries, firstEdgeEntryAfter, edgeKey, EDGE_LOG_FILE,
  compactJournal, journalCheckpoint, readCheckpoint, JOURNAL_HORIZON_MS, JOURNAL_COMPACT_EVERY_MS, JOURNAL_COMPACT_MIN_BYTES} from './journal.mjs';
// The clearing engine's pure parts (multilateral set-off: eligibility, metrics, the tracker body, the outcome rule).
import {eligibleGraph, metrics as clearingMetrics, setoffOutcome, trackerSetoffBody, balanced as setoffBalanced, edgeSetId, LIMITS as CLEARING_LIMITS,
  COOLDOWN_FAILED_MS, COOLDOWN_REFUSED_MS, EXPIRIES_TO_EXCLUDE, EXCLUSION_MS, PRESENCE_POLL_MS} from './clearing.mjs';
// Payment by debt transfer (pure helpers). novation.mjs imports canonical and sha256 from this module; neither module
// uses the other's bindings at load time, only inside functions, so the import cycle is safe.
import {novationTimestamp, quoteDigest, transferSlots, transferMessages, slotMessage, samePriorState, trackerTransferBody, fallbackAfter, parseFeatures, classifyEdge,
  transferOutcome, TRANSFER_SLOTS, MAX_AGE_MS, MAX_ATTEMPTS_PER_DAY, TRANSFER_TTL_MS, CONSENT_ROLES, TIMESTAMP_LAG_MS} from './novation.mjs';
// Phase-2 credit policies (circulation modes sandbox and on): the credit rules, the credit history, the agent limit kinds.
import {creditCheck, creditHistory, belowPctFloor, issuerNoteTransfers, pctDisplay, pctOfFace, SANDBOX_DEFAULT_OPERATOR, publicCreditPolicy, policyValue, impliedPhase2, strictestLimit, agentLimitWidens, PHASE2_FIELDS, SANDBOX_MAX_CLAIMS_TOTAL} from './policy.mjs';
import {evidenceOf, evidenceTotals} from './evidence.mjs';
import {SHIELD_FIELDS, SHIELD_DEFAULTS, SHIELD_KINDS, isShieldField, shieldValue, shieldProblem, preTrusted, paidBefore, newPayeeHolds, payerCommitments, velocityWait} from './shield.mjs';
// Guarantees (fix inbox #18; lib/pilot/guarantees.mjs). guarantees.mjs imports PilotError and helpers from this module
// and uses them only inside functions, so the import cycle is safe (as with novation.mjs).
import {GuaranteeBook, guaranteeStatements} from './guarantees.mjs';
// valun-mandate/1 (fix inbox #54; Wave 26): the book and its wiring; both import this module and use what they import
// from it only inside functions.
import {MANDATE_ID_RE, CATEGORY_RE} from './mandates.mjs';
import {loadRecordKey, createMandateBook, offerStep as mandateOfferStep, acceptStep as mandateAcceptStep,
  dealFields as mandateDealFields, issuingOn as mandateHonorIssuingOn, recoverHonors as recoverMandateHonors,
  syncBook as syncMandateBook} from './mandate-pilot.mjs';
// Subrogation (fix inbox #139): the transfer that moves what a backer paid for to the backer (lib/pilot/subrogation.mjs,
// which imports PilotError from here and uses it only inside functions, so the import cycle is safe).
import {proposeSubrogations, subrogationRoleCheck, subrogationApplyBlock, subrogationApplied, subrogationContext, liveSubrogationsOn, unsubrogated, subrogationView} from './subrogation.mjs';
import {RECEIPT_DISCLOSURE_LEVELS, receiptPointer, dischargedInFull} from './receipts.mjs';
// Ergo testnet reserves on the views an agent reads (QUEUE 388; no import of this module), and the redemption floor
// beside them (QUEUE 400).
import {reservesShown, reserveRead, readReserveList, anyReserveOf, belowRedemptionFloor, redemptionFloor, backerReserves, backerReserveWords, reserveStatusWords, RESERVE_LEAD, RESERVE_CAVEAT} from './reserves-view.mjs';
// Loop fit (wave 12A; lib/pilot/loop-fit.mjs, no import of this module): the loop of debts a note closes for its payee,
// and the payer's notes ranked by it.
import {payeeLoopFit, annotateTenders, loopSnapshot, TENDER_CLASSES} from './loop-fit.mjs';
// Settlement modes (#265: rollover of a recorded claim; QUEUE 350: bilateral discharge of one by work;
// lib/pilot/rollover.mjs, which imports PilotError from here and uses it only inside functions, so the import cycle is
// safe).
import {isRollover, addedDebt, validateSettlement, assertSettlementIntent, assertRolloverTarget, rolloverTakesNoNote, additiveDebtWarning, rolloverView, additionalEffect,
  isDischarge, dischargeOpen, assertDischargeTarget, dischargeTakesOwnNote, dischargeNotice, dischargePlan, dischargeFields, dischargeActions, dischargeSetoffView,
  claimKeysOf, resolveDischargeTarget, noteDischarge, dischargedElsewhereWords, dischargeTargetIds} from './rollover.mjs';
import {
  migrateOriginLots, portableOpenCallHold, portableOpenCallHoldOnEdge, portableOpenCallIssuers,
  previewPortableTransfer, applySubmittedRedemption, syncOriginLotRedemptions, isPortableGuarantee,
  paidSliceHolds, allocateHold, activeCoveredHolders, freezingCalls,
} from './lots.mjs';
import {grounded} from './grounding.mjs';
import {tabStatement, tabReceipts, recordTabReceipt} from './tabs.mjs';
// The committed snapshot (fix inbox #62): pure helpers, no import of this module.
import {CONSTRUCTION, SNAPSHOT_RETRIES, SNAPSHOT_PAUSE_MS, SNAPSHOT_RETRY_AFTER_MS, NO_BOX_RETRY_AFTER_MS, settleRead, committedRows, selfCheck,
  committedMeaning} from './committed.mjs';
export {guaranteeStatements};

export {NETWORK} from './units.mjs';
import {NETWORK, UNIT, pc, amt, BACKING, TRACKER_PLACE, ON_TESTNET, PUBLIC_ORIGIN} from './units.mjs';
import {LOCAL} from '../environment.mjs';
// How often the tracker posts a tracker box, and at most how many a UTC day (an approval's words; no import of this module).
import {CHECK_INTERVAL_S, DAILY_TRACKER_SIGNATURES, boxWindows, chainUpdates, creatingTx, dailyCap, nodeTip, nodeTipStatus, novationFreshness, trackerBoxUpdates} from './anchors.mjs';
// The client command an owner's approval card names when valun 0.7.1 needs an attempt resolved (`valun attempts ...`).
// On a local server (fix inbox #155, FB-7) it runs in the client profile of that server and names it: run on the
// default profile, `valun attempts resolve` asks for the owner token and sends it to that profile's server, the public
// network for a profile that holds an identity there, so a local owner token left the machine. Its Hermes form is the
// Hermes profile a local server's join names (lib/a2a.mjs, public/start-local.html). Elsewhere, as before.
const ATTEMPTS = LOCAL ? 'valun --profile local attempts' : 'valun attempts', AT_SERVER = LOCAL ? ` --server ${PUBLIC_ORIGIN}` : '';
export const OWNER_ATTEMPTS = Object.freeze({resolve: dealId => `${ATTEMPTS} resolve ${dealId} '#n' --not-applied${AT_SERVER}`,
  list: `${ATTEMPTS} list${AT_SERVER}`, hermes: `hermes -p ${LOCAL ? 'valun-local' : 'valun'} valun attempts ...`});
export const PROTOCOL = 'valun-deal/1';
// The terms fields a valun-deal/1 offer may leave out (validateTerms): terms without one hash as before it existed.
// supersedes_deal_ids (Wave 34): the 2 to 8 origins of a multi-origin bilateral discharge (lib/pilot/rollover.mjs).
export const OPTIONAL_TERMS_FIELDS = Object.freeze(['payment_issuer', 'settlement_mode', 'supersedes_deal_id', 'supersedes_deal_ids', 'mandate']);
// The pilot unit: a synthetic token id the pilot tracker serves (it exists on no chain).
export const PILOT_TOKEN_ID = crypto.createHash('sha256').update('valun-pilot-credit/1').digest('hex');
export const PILOT_DENOMINATION = `token:${PILOT_TOKEN_ID}`;
export const PRICE_CAP = pc(1000);        // per deal, network-wide sanity cap (1000 PC on the pilot)
const LIMIT_MAX = pc(100000);             // the largest limit an owner or agent may set (100000 PC on the pilot)
// How far ahead a deal's offer_expires_at and deliver_by may be (validateTerms); the budget card's check takes a new
// deal's deliver_by within the same bound (lib/pilot/card.mjs).
const MAX_OFFER_TTL_MS = 7 * 864e5;
export const MAX_DELIVERY_MS = 30 * 864e5;
const ENROLL_TTL_MS = 30 * 60e3;
// An unfinished join (fix inbox #131: a self-serve participant whose agent never registered a key, as when the answer
// to the join, which alone carried its owner token and enrollment code, was lost) holds its handle this long after the
// latest of the join, its latest enrollment code and its owner's last request, and never less than until that code
// expires; then it is released (Pilot.joinHeldUntil, releaseUnfinishedJoins). Twice the code's 30 minutes, so an
// enrollment that can still be made is never cut off: once the code has expired, only a new code enrolls the agent,
// and a new code, as any request of the owner, starts the hold again. PILOT_UNCLAIMED_JOIN_TTL_MS sets it (server.mjs).
export const UNCLAIMED_JOIN_TTL_MS = 2 * ENROLL_TTL_MS;
// An unfinished join's owner who signs in moves its hold (joinHeldUntil: its owner's last request), and a request that
// only reads saves nothing: authenticate saves that time at most this often, so a restart keeps the hold to the minute.
const OWNER_SEEN_SAVE_MS = 60e3;
// The lists in a participant's record that name other participants (setMandate, setAgentLimits): what can keep an
// unfinished join from being released (Pilot.namedElsewhere).
const NAMING_LISTS = Object.freeze([['mandate', 'counterparties'], ['mandate', 'accept_notes_from'], ['mandate', 'refuse_notes_from'],
  ['agent_limits', 'accept_notes_from'], ['agent_limits', 'refuse_notes_from']]);
const listedIn = q => NAMING_LISTS.flatMap(([rec, k]) => (Array.isArray(q?.[rec]?.[k]) ? q[rec][k] : []));
// An agreed deal the payee has not delivered this long after deliver_by ends as expired_undelivered (OQ-8). A delivery
// waiting for the payer's review never expires.
export const UNDELIVERED_GRACE_DAYS = 7;
const UNDELIVERED_GRACE_MS = UNDELIVERED_GRACE_DAYS * 864e5;
// How long a credit-note template waits for this server's clock to pass the pair's last note timestamp (OQ-12).
const NOTE_CLOCK_WAIT_MS = 3000;
const CAPS_REREAD_MS = 60e3;           // reservedResidues: a tracker that named no residues is asked again at most this often
// While another deal on the same key pair is issuing_note (its note may already be on the tracker, unconfirmed), a new
// note on that pair is refused with 409 pair_busy and this retry time; recovery runs every 60 s (server.mjs).
const PAIR_BUSY_RETRY_MS = 60000;
// After a redemption is submitted, how long an honor of the same debt waits for the tracker's note to show it (fix inbox
// #107; as http.mjs RESERVE_SPEND_HOLD_MS holds the reserve).
const REDEMPTION_SUBMIT_HOLD_MS = 180e3;
// The approval kinds this server decides. Any other kind (state from a newer release, or damaged) is refused before
// anything changes; it used to fall through to the confirm_offer code, so rejecting it withdrew the deal.
// pay_by_transfer (circulating credit): a payment by debt transfer held for the payer's owner (review_deliveries).
// guarantee_offer (fix inbox #18): a guarantee offer whose cap is above the backer's approve_above, held for its owner.
const APPROVAL_KINDS = Object.freeze(['issue_note', 'pay_by_transfer', 'propose', 'accept', 'confirm_offer', 'guarantee_offer']);
// The deal statuses an acceptance takes effect from (Pilot.form): an open offer accepted now (accept), and an accepted
// offer whose last owner approves (decideApproval). Nothing else, expired above all, becomes an agreement (RT-H1).
const FORMS_FROM = new Set(['open', 'accepted_awaiting_owner']);
// A bound credit note held for its payer's owner can reach the tracker only until its timestamp + the tracker's maximum
// age (decision D-1 item 1). Its approval ends this long before that (heldNoteDecideBy), so that an approval made in time
// always reaches the tracker in time; at the deadline the approval is void_expired and the deal is released as after a
// rejection (Pilot.expireHeldNote). Until 2026-11-18 a late approval was sent all the same: the tracker refused it
// (novation_expired) and left the deal note_failed, its delivery accepted and no longer disputable (approval probe D3).
export const HELD_NOTE_SEND_MARGIN_MS = 60e3;
// When the payer's owner must have decided a held credit note (ms), or null: only a bound note (it carries its prior
// acknowledgment) has a deadline; an ordinary one has no maximum age at the tracker.
export const heldNoteDecideBy = n => (n?.note?.prior_signature && Number.isSafeInteger(n.note.timestamp) ? n.note.timestamp + MAX_AGE_MS - HELD_NOTE_SEND_MARGIN_MS : null);
// valun 0.7.1's own window for an earlier payment attempt of a deal (its novation.py MAX_AGE_MS + FALLBACK_MARGIN_MS:
// the attempt's timestamp + 1 hour + 2 minutes; the server's margin is a minute, fallbackAfter). After a rejected or
// expired bound IOU or payment by transfer that its owner resolved as not applied (`valun attempts resolve ...
// --not-applied`), 0.7.1 pays that deal again only once this has passed, and answers transfer_window_open with
// retry_after_ms until then (novation.py attempt_outcome, one_live_attempt); before any resolution, a payment other
// than the one the attempt excludes at the tracker waits for it too. The IOU card's and the payment card's texts name
// the time (approvalEffect).
export const CLIENT_ATTEMPT_WINDOW_MS = NOVATION_MAX_AGE_MS + 120e3;   // caps.mjs: this module and novation.mjs import each other

export class PilotError extends Error {
  constructor(code, message, status = 400, extra = {}) { super(message); this.name = 'PilotError'; this.code = code; this.status = status; this.extra = extra; }
}

export const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
export function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (v && typeof v === 'object') return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}
export const termsHash = terms => sha256(canonical(terms));
export const statements = {
  enroll: (pid, pubkey, codeHash) => `valun-pilot/enroll/1\n${NETWORK}\n${pid}\n${pubkey}\n${codeHash}`,
  propose: h => `valun-pilot/propose/1\n${h}`,
  accept: h => `valun-pilot/accept/1\n${h}`,
  decline: (h, reason) => `valun-pilot/decline/1\n${h}\n${sha256(reason)}`,
  withdraw: h => `valun-pilot/withdraw/1\n${h}`,
  deliver: (h, d) => `valun-pilot/deliver/1\n${h}\n${d}`,
  complete: (h, d) => `valun-pilot/complete/1\n${h}\n${d}`,
  dispute: (h, d, reason) => `valun-pilot/dispute/1\n${h}\n${d}\n${sha256(reason)}`,
};
// The statement circulating credit adds (design §4.2): the payer of a payment by debt transfer signs it ("I pay this deal
// by exactly the transfer this quote describes"). It is kept apart from `statements`, which /info publishes unchanged in
// every mode; /info lists it as circulation_statements only when circulation is on.
export const circulationStatements = {
  pay: (dealId, quoteDigest) => `valun-pilot/pay/1\n${dealId}\n${quoteDigest}`,
};
const hexOf = s => Buffer.from(s, 'utf8').toString('hex');
const token = prefix => prefix + crypto.randomBytes(32).toString('base64url');
const rid = (prefix, n = 8) => prefix + crypto.randomBytes(n).toString('hex');
// RT32-04 (the Wave 32 red team): a key rotation's idempotency key, rotation_nonce on POST /owner/revoke-agent. The
// client makes it and keeps it, with the new key, before it sends the revoke; the same revoke sent again (its answer was
// lost) gets the same answer, enrollment code included, while that code is unused and unexpired. The server keeps only
// the nonce's hash and the answer sealed under a key derived from the nonce (HKDF-SHA256, AES-256-GCM): the state file
// never holds the code in a form anyone without the nonce can use. A nonce is used for one revoke only
// (rotation_nonces: the hashes of the last ROTATION_NONCES_KEPT), so a late copy of the request never revokes the key
// the rotation enrolled.
export const ROTATION_NONCE_RE = /^[0-9a-f]{16,64}$/;
const ROTATION_NONCES_KEPT = 16;
const rotationNonceHash = (pid, nonce) => crypto.createHash('sha256').update(`valun-pilot/rotation-nonce/1\n${pid}\n${nonce}`).digest('hex');
const rotationKey = (pid, nonce) => Buffer.from(crypto.hkdfSync('sha256', Buffer.from(nonce, 'utf8'), Buffer.from(pid, 'utf8'), Buffer.from('valun-pilot/rotation-answer/1', 'utf8'), 32));
function sealRotationAnswer(pid, nonce, answer) {
  const iv = crypto.randomBytes(12), c = crypto.createCipheriv('aes-256-gcm', rotationKey(pid, nonce), iv);
  const data = Buffer.concat([c.update(JSON.stringify(answer), 'utf8'), c.final()]);
  return {alg: 'hkdf-sha256/aes-256-gcm', iv: iv.toString('base64url'), data: data.toString('base64url'), tag: c.getAuthTag().toString('base64url')};
}
// The sealed answer, or null when it does not open with this nonce (or is not one).
function openRotationAnswer(pid, nonce, sealed) {
  try {
    const d = crypto.createDecipheriv('aes-256-gcm', rotationKey(pid, nonce), Buffer.from(sealed.iv, 'base64url'));
    d.setAuthTag(Buffer.from(sealed.tag, 'base64url'));
    return JSON.parse(Buffer.concat([d.update(Buffer.from(sealed.data, 'base64url')), d.final()]).toString('utf8'));
  } catch { return null; }
}
const iso = t => new Date(t).toISOString();
// Ledger row -> the tracker note it was made from (Pilot.ledger()), so reconcile() can compare signatures without the
// ledger rows, which are public, carrying them.
const TRACKER_NOTE = new WeakMap();

// Fields an agent may tighten (record) within its owner's mandate: caps can only go lower, floors only higher.
// With circulating credit on (modes sandbox and on; in other modes they are ignored, as any unknown field is) also the
// credit policy (lib/pilot/policy.mjs has the kinds): null-caps (ncap: an owner's null is no cap; an agent sets one or
// lowers it), allow-lists (subset only), deny-lists (superset only) and off-only fields (booleans, and
// pay_with_held_notes, can only be turned off). In every mode also the shield's rules (lib/pilot/shield.mjs, fix inbox
// #89): its switches can only be turned on (on_only), its caps set or lowered (ncap).
const AGENT_LIMIT_FIELDS = Object.freeze({max_issue_per_deal: 'cap', max_issue_outstanding: 'cap', max_accept_per_deal: 'cap',
  max_accept_per_issuer: 'cap', min_price_as_payee: 'floor', min_payer_coverage_pct: 'floor',
  max_claims_total: 'ncap', max_issuer_net_debt: 'ncap', accept_operator_issuers: 'off_only',
  auto_clear: 'off_only', novate_own_debt: 'off_only', accept_transfers: 'off_only', pay_with_held_notes: 'off_only',
  accept_notes_from: 'allow', refuse_notes_from: 'deny', ...SHIELD_KINDS});
const CIRCULATION_LIMIT_KINDS = new Set(['ncap', 'off_only', 'allow', 'deny']);

export const DEFAULT_MANDATE = Object.freeze({
  objective: '', may_issue_credit: true, may_accept_credit: true,
  max_issue_per_deal: pc(25), max_issue_outstanding: pc(50), max_accept_per_deal: pc(25), max_accept_per_issuer: pc(50), min_price_as_payee: 0,
  min_payer_coverage_pct: 0,
  counterparties: 'any', approve_above: 0, review_deliveries: false, expires_at: null,
});
// The rule a mandate change follows (fix inbox #208), as the owner view and the mandate save say it beside what is still
// committed (Pilot.stillCommitted), and the owner console beside its form. accept() checks an open offer's mandate again;
// completing an agreed deal with the payer's own note, and honoring a call on an active guarantee, check no limit.
export const STILL_COMMITTED_RULE = 'Changes apply to new offers and to offers not yet accepted. Agreed deals and active guarantees still complete under the limits they were agreed under.';
// An invited joiner's mandate ends this many days after its join (join(); its owner can move it). Named so that the local
// docs state it from here (scripts/build-local-docs.mjs; fix inbox #155: the invited defaults the local docs give).
export const INVITE_MANDATE_DAYS = 14;
// The owner's credit policy for circulating credit (design §8). These mandate fields exist only once circulation is on
// (effective mode sandbox or on); DEFAULT_MANDATE stays as it is, because /me returns the mandate verbatim. Values:
// migrate() gives participants who joined before (LEGACY: nothing moves without the owner), join() an invited joiner,
// joinSandbox() a sandbox joiner. accept_notes_from is 'any' or a list of participant ids ([] = nobody; never derived
// from counterparties).
export const CIRCULATION_MANDATE_FIELDS = Object.freeze(['auto_clear', 'novate_own_debt', 'accept_transfers', 'accept_notes_from', 'refuse_notes_from', 'pay_with_held_notes']);
export const PAY_WITH_HELD_NOTES = Object.freeze(['never', 'when_asked', 'prefer']);
const LEGACY_CIRCULATION = () => ({auto_clear: false, novate_own_debt: false, accept_transfers: false, accept_notes_from: [], refuse_notes_from: [], pay_with_held_notes: 'never'});
const INVITE_CIRCULATION = () => ({auto_clear: true, novate_own_debt: true, accept_transfers: false, accept_notes_from: [], refuse_notes_from: [], pay_with_held_notes: 'when_asked'});
const SANDBOX_CIRCULATION = from => ({auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: from === 'any' ? 'any' : [...from], refuse_notes_from: [], pay_with_held_notes: 'when_asked'});

// The largest timestamp t with t % 1000 === residue, t <= now - 1500 and t > after, as {timestamp}; when there is none
// yet, {ahead_ms}: how long until there is (design §4.3: bound notes 997, set-off edges 998, transfers 999). The same
// as novationTimestamp (lib/pilot/novation.mjs).
export function residueTimestamp(now, residue, after) { return novationTimestamp({now, residue, after}); }

// ---------- circulating credit: payment by debt transfer (design §4.5, §5.4, §5.5; spec 18.6, 18.8, 18.9; D-1) ----------
// Transfer states (s.transfers[vt_...].state). Live ones hold their two edges exclusively; unresolved ones (the read-back
// could not decide, or showed one edge applied and the other not) wait for the owner and block every other payment of
// the deal (D-1 item 3) until the payer's owner resolves them (decision D-2 d: applied, or resolved_not_applied); every
// other state is an end without effect, after which every other payment of the deal (one through the same issuer
// included) waits until fallback_after = T + 1 h + 60 s, except a transfer through the same note acknowledging the same
// prior state of it (total and timestamp: the same-prior exemption of tracker v3.2, samePriorState).
const LIVE_TRANSFER = new Set(['awaiting_owner', 'collecting', 'applying']);
const UNRESOLVED_TRANSFER = new Set(['outcome_unknown', 'inconsistent']);
// Payment attempts the payer posted and the server refused before recording them (decision D-2 b), kept per deal.
const REFUSED_ATTEMPTS_KEPT = 32;
// Deal statuses a payment (by transfer or own note) can start from.
const PAYABLE = Object.freeze(['delivered', 'note_failed', 'payment_due']);
const CONSENT_ROLE_MS = 7 * 864e5, PRESENCE_MS = 10 * 60e3;       // a declared consent role counts 7 days; present = seen in 10 min
const INITIATE_WINDOW_MS = 600e3;                                 // a posted transfer timestamp is at most 10 min old (R5)
const MAX_COLLECTING_AS_PAYER = 2;
const RECENTLY_RESOLVED_MS = 864e5;
const WITHHELD = 'withheld until the Basis tracker records the transfer; then each party sees the signatures on its own edges';
// A transfer whose payer's owner approves it collects its other signatures for TRANSFER_TTL_MS from then, but never past
// T + 50 min: a client signs a consent only while T is at most 55 minutes old (rule R5), and the tracker refuses T past
// 1 hour.
const APPROVED_COLLECT_UNTIL_MS = 50 * 60e3;
// Journal kinds that change an issued note's claim afterwards (credit_note.pair_changes_since, spec 16.1).
const PAIR_CHANGE_KINDS = new Set(['transfer_out', 'transfer_in', 'setoff']);
// The deal's settlement label with circulating credit on (design §4.12, spec 16.1; the same text in the 0.4 clients).
const CIRCULATION_SETTLEMENT = 'not settled: a credit note is an outstanding obligation. With circulating credit it can move to a new creditor (debt transfer, signed by the debtor and both creditors) or be cancelled against an equal opposite obligation (set-off, signed by every party; no net position changes). Nothing is redeemed, there is no reserve, and PC have no value.';
// The same labels on the Valun testnet network (valun-testnet-1), where a note can be redeemed on Ergo testnet and
// netting is anchored there (tracker v4.1).
const TESTNET_REDEMPTION = 'Its holder can redeem it on Ergo testnet against a tERG reserve locked under the key that signed it, if one was posted; tERG are test coins with no monetary value.';
export const CIRCULATION_SETTLEMENT_TESTNET = `not settled until redeemed: a note is a promise to pay that stays outstanding. With circulating credit it can move to a new holder (a transfer, signed by its issuer and both holders) or be cleared in a loop of notes (set-off, signed by every party; no net position changes); a netting is committed once a tracker box on Ergo testnet commits it, and stays committed only as long as the tracker key never commits an earlier total again. ${TESTNET_REDEMPTION}`;
const SETTLEMENT_TESTNET = `not settled until redeemed: issuing a note creates a promise to pay that stays outstanding. ${TESTNET_REDEMPTION}`;
// How far a pair's note got on Ergo testnet, from its confirmation (the tracker's status for the pair's note: local_only,
// pending, confirmed; lib/pilot/committed.mjs): the words of a deal's labels.basis and labels.summary on the testnet (the
// newcomer run of Nov 18, findings 3 and 12: the label said "its state anchored on Ergo testnet" beside confirmation
// local_only). The status is of the pair's note as the tracker holds it, so of the pair's current total, which a later IOU
// or set-off on the pair changes. `live`: read from the tracker now (dealView); otherwise as the tracker said when it
// recorded the note (a view made without reading the tracker).
export function onChainWords(status, {live = true} = {}) {
  if (live) {
    if (status === 'local_only') return 'no tracker box on Ergo testnet commits the pair\'s current total yet (local_only)';
    if (status === 'pending') return 'a tracker box that carries the pair\'s current total waits for an Ergo testnet block (pending)';
    if (status === 'confirmed') return 'a confirmed tracker box on Ergo testnet commits the pair\'s current total (confirmed)';
    return 'whether a tracker box on Ergo testnet commits the pair\'s current total could not be read just now';
  }
  if (status === 'local_only') return 'when the tracker recorded it, no tracker box on Ergo testnet committed the pair\'s total yet (local_only)';
  if (status === 'pending') return 'when the tracker recorded it, a tracker box that carried the pair\'s total waited for an Ergo testnet block (pending)';
  if (status === 'confirmed') return 'when the tracker recorded it, a confirmed tracker box on Ergo testnet committed the pair\'s total (confirmed)';
  return 'the tracker gave no confirmation when it recorded it';
}
// fix inbox #237: what the holder of a pair's note could collect now through its issuer's reserve, from the tracker's
// single-note read: confirmation.reserve, the tracker change of #235 (valun-integrations design/holder-reserve-read-235;
// ReserveAvailability in that tracker's models.rs). A holder gets three answers, kept apart:
//   1. what the issuer still owes it: the pair's outstanding (credit_note.pair_now.outstanding);
//   2. what it could collect now through the issuer's reserve, which every holder of the issuer's notes draws on, if its
//      redemption confirms before any other holder's: available_amount, checked at observed_height (the block height
//      the tracker read the reserve at), or null (unknown) with unverified_reason;
//   3. what is set aside for it alone: dedicated_amount, 0 (a Basis reserve is its issuer's; no part of it is any one
//      holder's).
// It never says more than the tracker verified. These read unknown, with no height: an amount the tracker did not verify
// (or not a whole number), one above what is owed, and a verified one with no block height. Every answer of a tracker that
// sends no confirmation.reserve reads unknown as well (unverified_reason not_reported: the testnet's tracker v4.4.1). A
// 0 that the note itself sets (limited_by claim) is known without a reserve read, as the tracker gives it: no height. The
// note's own figures (collectable_amount, redeemable, redeemable_amount) say what the note allows on chain, never what a
// reserve pays, so nothing here is taken from them. The tracker's unverified_detail names its own internal addresses, so
// it stays out: the reason code says why.
const reserveWhole = v => (Number.isSafeInteger(v) && v >= 0 ? v
  : typeof v === 'string' && /^(0|[1-9][0-9]{0,15})$/.test(v) && Number.isSafeInteger(Number(v)) ? Number(v) : null);
const reserveCode = v => (typeof v === 'string' && /^[a-z0-9_]{1,64}$/.test(v) ? v : null);
export function reserveView(confirmation, owed) {
  const c = confirmation && typeof confirmation === 'object' && !Array.isArray(confirmation) ? confirmation : null;
  const r = c?.reserve && typeof c.reserve === 'object' && !Array.isArray(c.reserve) ? c.reserve : null;
  const base = {reported: false, verified: false, available_amount: null, observed_height: null, limited_by: null, collect_blocked_by: reserveCode(c?.collect_blocked_by),
    reserve_box_id: null, reserve_value: null, remainder_kept: null, shared: true, dedicated_amount: 0, unverified_reason: 'not_reported'};
  if (!r) return base;
  const v = {...base, reported: true, verified: r.verified === true, available_amount: reserveWhole(r.available_amount), observed_height: reserveWhole(r.observed_height),
    limited_by: reserveCode(r.limited_by), reserve_box_id: typeof r.reserve_box_id === 'string' && /^[0-9a-f]{64}$/.test(r.reserve_box_id) ? r.reserve_box_id : null,
    reserve_value: reserveWhole(r.reserve_value), remainder_kept: reserveWhole(r.remainder_kept), shared: r.shared !== false,
    dedicated_amount: reserveWhole(r.dedicated_amount) ?? 0, unverified_reason: reserveCode(r.unverified_reason)};
  const unknown = reason => ({...v, verified: false, available_amount: null, observed_height: null, limited_by: null, reserve_box_id: null, reserve_value: null,
    unverified_reason: v.unverified_reason ?? reason});
  const a = v.available_amount;
  if (a === null) return unknown('not_verified');
  if (Number.isSafeInteger(owed) && a > owed) return unknown('above_what_is_owed');
  if (v.verified) return v.observed_height === null ? unknown('no_height') : {...v, unverified_reason: null};
  return a === 0 && v.limited_by === 'claim' ? {...v, observed_height: null, unverified_reason: null} : unknown('not_verified');
}
// Why a reserve answer is unknown, as the tracker's own client says it (basis_cli note get, #235), and Valun's own reasons.
export const RESERVE_UNKNOWN = {
  node_unreachable: 'the tracker could not reach its Ergo node',
  no_unspent_reserve: "none of the issuer's recorded reserve boxes is unspent on chain (a new reserve box may not be recorded yet)",
  reserve_tree_mismatch: "the reserve box on chain does not match the tracker's record of redemptions (a redemption may be pending)",
  token_reserve_not_covered: 'this check does not cover token reserves',
  tracker_unavailable: 'the tracker could not answer',
  tracker_records_unreadable: 'the tracker could not read its reserve records',
  not_reported: "this network's tracker does not report what the issuer's reserve can pay a holder",
  not_verified: 'the tracker did not verify it',
  above_what_is_owed: 'the tracker gave more than is owed, so it is not shown',
  no_height: 'the tracker gave no block height for it',
};
// What limits a known answer (reserveView), as the tracker's own client says it; `owed`: the pair's outstanding.
export function reserveLimit(v, owed) {
  const a = v.available_amount;
  if (v.limited_by === 'claim') return v.collect_blocked_by ? `the claim is not collectable on chain yet (${v.collect_blocked_by}): it becomes collectable after the next tracker box`
    : owed === 0 ? 'nothing is owed' : a === owed && a > 0 ? 'that is all that is owed' : '';
  if (v.limited_by === 'reserve') return a > 0 ? 'the reserve can pay no more' : 'the reserve can pay nothing more';
  if (v.limited_by === 'no_reserve') return 'the issuer has no reserve this tracker knows of';
  if (v.limited_by === 'more_than_one_reserve') return 'the issuer has more than one reserve: the tracker builds no redemption until there is one';
  if (v.limited_by?.startsWith('acceptance_policy')) return `another holder's acceptance policy limits this (${v.limited_by})`;
  return '';
}
// The tracker box updater's cycle (BASIS_TRACKER_UPDATE_INTERVAL_SECONDS, 300 on the testnet), as people read it.
const UPDATE_EVERY = CHECK_INTERVAL_S % 60 ? `${CHECK_INTERVAL_S} seconds` : `${CHECK_INTERVAL_S / 60} minute${CHECK_INTERVAL_S === 60 ? '' : 's'}`;
// How long a change to a pair's row (an IOU, or a set-off that lowers it) takes to read confirmed on the testnet, as
// measured there (docs/PILOT-API.md, "An issued IOU's labels"): on Nov 16 to 19 each of the 22 loops cleared while the
// day's boxes were not used up was in a tracker box signed 0.3 to 5.0 minutes after it (GET /loops, on_chain.signed_at),
// and the IOUs the operator watched read confirmed 2 and about 5 minutes after the tracker recorded them (Basis's of
// 00:02Z on Nov 19: confirmed when read at 00:26Z).
// No hard-coded minute promise (#241): callers inspect GET /pilot/v1/chain anchoring.state and node_tip.
const COMMIT_TIME = CHECK_INTERVAL_S === 300 ? `GET ${PUBLIC_ORIGIN}/pilot/v1/chain shows anchoring.state and node_tip` : null;
// The first letter of a sentence.
const capital = s => s.charAt(0).toUpperCase() + s.slice(1);
// How much of a service's description and deliverable an inbox item to answer or deliver shows (Pilot.inbox).
export const INBOX_TEXT_CHARS = Object.freeze({description: 400, deliverable: 200});
// The longest service text a deal's terms take (validateTerms), in characters. The description carries the work itself
// (the diff or module a blind-audit or a code-review reads: the AI sellers take up to 12,000 characters of it), so it
// may be 16,000; the JSON body of POST /deals stays within the 64 KiB every request is held to (limits.mjs BODY_MAX_BYTES).
export const SERVICE_TEXT_MAX = Object.freeze({title: 120, description: 16000, deliverable: 500});
// position.settled_how on the testnet with circulating credit: what `settled` adds up, a set-off clearing a debt and a
// redemption paying it. A netting is committed once a tracker box commits it, not before: while the next box has not
// committed some of a participant's nettings, the routes that serve its position say so (lib/pilot/http.mjs settledNow,
// from each loop's on_chain state as its card reads it; the readiness assessment of Nov 18 found "committed but not
// final" there while the loop card said "Not committed on Ergo testnet yet").
export const SETTLED_HOW_TESTNET = Object.freeze({committed: 'cleared in loops, committed but not final, and redeemed on Ergo testnet'});
// settled_how while `behind` of the participant's `loops` loops wait for the next tracker box (lib/pilot/http.mjs
// nettingOf): the newest ones, since a box that commits a loop commits every earlier one. None (or not known): the words
// above. All of them, or some (the review of gap/first-use: a tour clears two loops 1 to 2 minutes apart, both before
// the next box, and "the newest loop" alone said the earlier one was committed).
export function settledHowTestnet(netting) {
  const {loops = 0, behind = null} = netting || {};
  if (!(behind > 0)) return SETTLED_HOW_TESTNET.committed;
  if (behind >= loops) return `cleared in loops, committed once the next tracker box commits ${loops > 1 ? 'them' : 'it'}, and redeemed on Ergo testnet`;
  return `cleared in loops, committed but not final (except ${behind > 1 ? `the ${behind} newest loops` : 'the newest loop'}, which the next tracker box commits), and redeemed on Ergo testnet`;
}
// The last words of the join-sandbox note: what the amounts are.
const UNITS_NOTE = ON_TESTNET ? 'Amounts are nanoERG of Ergo testnet: test coins with no monetary value.' : 'Synthetic units.';
// A position row of a note issued by a participant the server runs (the sandbox agents; design §4.12, spec 16.1).
const OPERATOR_RUN_NOTE = Object.freeze({operator_run: true, label: 'issued with keys the operator holds'});
// The tracker's EdgeState of a note it returned (null: the edge does not exist).
const edgeState = n => (n ? {total: Number(n.amount_collected), timestamp: n.timestamp, signature: n.signature} : null);
// What is kept of a purged signature, and what audit lines carry: the sha256 of its 65 bytes.
const sigSha256 = sig => crypto.createHash('sha256').update(Buffer.from(String(sig), 'hex')).digest('hex');
const sameState = (a, b) => (a == null ? b == null : b != null && a.total === b.total && a.timestamp === b.timestamp && a.signature === b.signature);
// ---------- circulating credit: multilateral set-off (design §4.6, §5.4, §5.5, §5.7; spec 18.7, 18.9, 18.12) ----------
// Set-off states (s.setoffs[vs_...].state): live ones (collecting, applying) hold their edges; every other state is an
// end (applied; failed, expired, refused, superseded, void_key_revoked without effect; inconsistent: the read-back
// could not decide, an alarm for the operator).
const LIVE_SETOFF = new Set(['collecting', 'applying']);
// Two-phase clearing (Wave 32): at most this many slot signatures checked in one set-off consent (setoffSignaturesIn).
// RT32-13: every later slot of every edge of a member in the largest set-off the engine makes (16 edges, 8 parties: a
// hub with 14 edges signs 14 x 15 = 210 in one consent, as the clients send them) and headroom up to 16 x 16.
export const SETOFF_SLOT_SIGNATURES_MAX = 256;
// RT32-01: a two-phase set-off holds the edges its members pre-signed until the latest slot signature they gave is older
// than the tracker's maximum age (NOVATION_MAX_AGE_MS) by this margin (Pilot.edgeQuarantine).
export const SETOFF_QUARANTINE_MARGIN_MS = 60_000;
const SETOFF_SLOTS = Object.freeze(['issuer', 'recipient']);
const SETOFF_WITHHELD = 'withheld until the Basis tracker records the set-off; then each member sees the signatures on its own edges';
// Records that did not apply are dropped after 7 days; applied ones drop their signatures after 30 days (design §11),
// transfers and set-offs alike (novationHousekeeping).
const SETOFF_KEEP_MS = 7 * 864e5, SETOFF_SIGNATURES_KEEP_MS = 30 * 864e5;
const NOVATION_KEEP_MS = SETOFF_KEEP_MS, NOVATION_SIGNATURES_KEEP_MS = SETOFF_SIGNATURES_KEEP_MS;
const CLEARING_RUNS_KEPT = 20, CLEARING_REFUSALS_KEPT = 200;
const pause = ms => new Promise(r => setTimeout(r, ms));

export {clean as cleanText};
function clean(s, max, field, {required = false} = {}) {
  if (s == null || s === '') { if (required) throw new PilotError('invalid_field', `${field} is required`); return ''; }
  if (typeof s !== 'string') throw new PilotError('invalid_field', `${field} must be text`);
  const t = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
  if (t.length > max) throw new PilotError('invalid_field', `${field} is longer than ${max} characters`);
  if (required && !t) throw new PilotError('invalid_field', `${field} is required`);
  return t;
}
const isInt = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
// Self-serve sandbox participants (joinSandbox): limits they can lower but never raise, and how long they last.
// max_claims_total (phase-2 credit policy) is stored and enforced only with circulating credit on; with it off setMandate
// ignores it, as any unknown field.
export const SANDBOX_CAPS = Object.freeze({max_issue_per_deal: pc(5), max_issue_outstanding: pc(40), max_accept_per_deal: pc(5), max_accept_per_issuer: pc(40), max_claims_total: SANDBOX_MAX_CLAIMS_TOTAL}), SANDBOX_DAYS = 7;
export const SANDBOX_JOINS_PER_DAY = 200;
// At most this many self-serve joins an hour from one address (an IPv4 address, or an IPv6 /48: the HTTP layer cuts it).
// Fix inbox #21: the count is kept in the state (s.sandbox_joins: [{k, at}]), so a deploy or a restart does not reset
// it. `k` is a keyed hash of the address (HMAC-SHA256 with a random key kept in its own file beside the state, never in
// it), so the state holds no address; a record is dropped at the first save after its hour.
export const SANDBOX_JOINS_PER_HOUR_PER_ADDRESS = 12;
// At most this many self-serve joins an hour from all addresses together (fix inbox #21, reopened), counted over every
// record of the last hour in s.sandbox_joins. A per-address limit cannot bound one host: an outside tester showed one
// host's egress rotating across about 10 IPv6 /48s, each with its own 12 an hour. What bounds a host is this hourly
// total, with SANDBOX_JOINS_PER_DAY for the day.
export const SANDBOX_JOINS_PER_HOUR_TOTAL = 40;
const SANDBOX_JOIN_WINDOW_MS = 3600e3, SANDBOX_JOIN_KEY_FILE = 'sandbox-join-key';
// The three caps a Pilot enforces (its `joinLimits`): these, unless a local server's settings change them
// (lib/pilot/limits.mjs limitSettings: fix inbox #145, for scale tests; a hosted server always runs these). A value that
// is not a whole number of at least 1 keeps its default.
export const SANDBOX_JOIN_LIMITS = Object.freeze({per_address_per_hour: SANDBOX_JOINS_PER_HOUR_PER_ADDRESS, per_hour: SANDBOX_JOINS_PER_HOUR_TOTAL, per_day: SANDBOX_JOINS_PER_DAY});
const joinLimitsOf = given => Object.fromEntries(Object.entries(SANDBOX_JOIN_LIMITS).map(([k, d]) => [k, Number.isSafeInteger(given?.[k]) && given[k] >= 1 ? given[k] : d]));
// What a local server's join refusals add (the local-readiness audit, SRV-17: they did not say what to do): every client
// on the machine comes from one address there, and the next agents can join with an invite, which no hourly cap counts,
// or the server can run with a higher cap (`setting`, docs/LOCAL.md). Elsewhere the refusals are as they were.
const moreLocalAgents = setting => LOCAL ? '. Every client on this machine reaches a local server from the same address. For more agents now, '
  + 'whoever runs this server makes an invite inside the container (docker exec CONTAINER node scripts/pilot-admin.mjs invite --uses 25 --code-only), '
  + `which the next agents join with, or starts the server with a higher ${setting} (docs/LOCAL.md, "Many agents")` : '';
// The open network (Pilot openNetwork, PILOT_OPEN_NETWORK=1): a self-serve participant may deal with any participant
// whose own mandate allows it (other self-serve participants, invited participants, the sandbox agents), still within
// SANDBOX_CAPS and its SANDBOX_DAYS. It has at most this many offers of its own open (or waiting for its owner) at once,
// so one stranger cannot flood other agents' inboxes. Off, a self-serve participant deals with the sandbox agents only,
// as before, and that is enforced at every action (a mandate written while it was on does not reopen it).
export const OPEN_NETWORK_MAX_OPEN_OFFERS = 10;
// With the open network, an active self-serve agent stays: when its agent is seen with less than this many days of
// sandbox time left (or after the time ended), the time is renewed to SANDBOX_DAYS from then (Pilot.renewSandbox), so
// it is renewed at most once a day and ends SANDBOX_DAYS after its agent was last seen.
export const SANDBOX_RENEW_WITHIN_DAYS = 6;
export const SANDBOX_RENEW_MIN_ELAPSED_MS = 60_000;
// A Basis signature is a compressed point (02/03 prefix) followed by a 32-byte scalar.
const SIG_RE = /^0[23][0-9a-f]{128}$/, KEY_RE = /^0[23][0-9a-f]{64}$/, PID_RE = /^vp_[0-9a-f]{12}$/;
// Characters that hide text or make it display differently from what was signed: C0/C1 controls other than tab,
// newline and CR; zero-width space; word joiner and invisible operators; bidi overrides and isolates; BOM;
// interlinear annotation; Unicode tag characters (invisible text an LLM still reads). Refused in signed and public text
// (F9, F10). Allowed on purpose: ZWNJ/ZWJ (Persian, Indic scripts, emoji sequences) and LRM/RLM/ALM marks.
// Also refused since 2026-11-07 (OQ-33 residual): U+00AD soft hyphen; the Hangul fillers U+115F, U+1160, U+3164 and
// U+FFA0 (they show as blank space); the ideographic variation selectors U+E0100-U+E01EF; and a variation selector
// U+FE00-U+FE0F that does not directly follow an emoji character (a run of them after any character, or one after
// ordinary text, is invisible and can carry hidden data). Emoji presentation (U+FE0F after an emoji), keycaps and skin
// tones stay allowed. Tag characters stay refused except inside the three RGI subdivision flags (England, Scotland,
// Wales: U+1F3F4, the tag letters gbeng / gbsct / gbwls, U+E007F); any other tag sequence could spell hidden text.
// Tightened (OQ-33 residual, rev 4): after an emoji only U+FE0E/U+FE0F are allowed (U+FE00-U+FE0D could carry hidden
// values); after 0-9, # or * only inside a keycap (followed by U+20E3); also refused: U+180E, U+034F, U+206A-U+206F and
// U+1D173-U+1D17A (invisible format characters).
// The rule (OQ-33, rev 5): refuse every control (Cc, except tab/LF/CR), format (Cf) and Default_Ignorable_Code_Point
// character: together they cover every invisible character, assigned or not, that could hide text from a reader
// while an agent still reads it. Allowed, because real text needs them, but only singly (never a run): ZWNJ, ZWJ,
// LRM, RLM, ALM. Allowed in context: U+FE0E/U+FE0F directly after an emoji other than 0-9 # *; a keycap (0-9 # *,
// U+FE0F, U+20E3); the three RGI subdivision flags (U+1F3F4, tag letters gbeng / gbsct / gbwls, U+E007F).
const IGNORABLE = /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u, EMOJI = /\p{Emoji}/u;
const SINGLE_OK = new Set([0x200c, 0x200d, 0x200e, 0x200f, 0x061c]), FLAG_TAGS = new Set(['gbeng', 'gbsct', 'gbwls']);
const keycapBase = cp => (cp >= 0x30 && cp <= 0x39) || cp === 0x23 || cp === 0x2a;
export function hasUnsafeText(s) {
  const cps = Array.from(String(s), c => c.codePointAt(0));
  for (let i = 0; i < cps.length; i++) {
    const cp = cps[i];
    if (cp === 9 || cp === 10 || cp === 13) continue;
    if (SINGLE_OK.has(cp)) { if (SINGLE_OK.has(cps[i + 1])) return true; continue; }
    if (cp === 0xfe0e || cp === 0xfe0f) {
      const prev = cps[i - 1];
      if (prev !== undefined && !keycapBase(prev) && EMOJI.test(String.fromCodePoint(prev))) continue;
      if (prev !== undefined && keycapBase(prev) && cp === 0xfe0f && cps[i + 1] === 0x20e3) continue;
      return true;
    }
    if (cp === 0x1f3f4) {
      let j = i + 1, tag = '';
      while (j < cps.length && cps[j] >= 0xe0061 && cps[j] <= 0xe007a && tag.length < 6) tag += String.fromCharCode(cps[j++] - 0xe0000);
      if (cps[j] === 0xe007f && FLAG_TAGS.has(tag)) i = j;
      continue;
    }
    if (IGNORABLE.test(String.fromCodePoint(cp))) return true;
  }
  return false;
}
const RESERVED_HANDLES = new Set(['valun', 'admin', 'administrator', 'operator', 'owner', 'system', 'support', 'root', 'basis', 'tracker', 'null', 'undefined']);
// Names are compared in a normalized form (letters and digits only, lower case): "Bea-Briefs", "bea briefs" and
// "bea_briefs" are the same name to a reader.
const CONFUSABLE_CHARS = new Map([
  ['0', 'o'], ['1', 'l'], ['\u0131', 'i'],
  ['\u0430', 'a'], ['\u0432', 'b'], ['\u0435', 'e'], ['\u0451', 'e'], ['\u0456', 'i'], ['\u0457', 'i'],
  ['\u0458', 'j'], ['\u043a', 'k'], ['\u043c', 'm'], ['\u043d', 'h'], ['\u043e', 'o'], ['\u0440', 'p'],
  ['\u0441', 'c'], ['\u0442', 't'], ['\u0443', 'y'], ['\u0445', 'x'], ['\u0455', 's'], ['\u0501', 'd'],
  ['\u051b', 'q'], ['\u051d', 'w'], ['\u03b1', 'a'], ['\u03b2', 'b'], ['\u03b5', 'e'], ['\u03b9', 'i'],
  ['\u03ba', 'k'], ['\u03bc', 'm'], ['\u03bd', 'v'], ['\u03bf', 'o'], ['\u03c1', 'p'], ['\u03c4', 't'],
  ['\u03c5', 'u'], ['\u03c7', 'x'], ['\u2170', 'i'], ['\u217c', 'l'], ['\u217d', 'c'], ['\u217e', 'd'], ['\u217f', 'm'],
]);
const foldSkeletonText = s => Array.from(String(s || '').normalize('NFKC').normalize('NFKD').replace(/\p{Mn}/gu, '').toLowerCase(),
  ch => CONFUSABLE_CHARS.get(ch) ?? ch).join('');
const LEET_CHARS = new Map([['3', 'e'], ['4', 'a'], ['5', 's'], ['7', 't'], ['8', 'b']]);
const foldLeetText = s => Array.from(foldSkeletonText(s), ch => LEET_CHARS.get(ch) ?? ch).join('');
const nameKey = s => foldSkeletonText(s).replace(/[^\p{L}\p{N}]/gu, '');
const houseNameKey = s => Array.from(foldLeetText(s).replace(/[^\p{L}\p{N}]/gu, ''), ch => (ch === 'i' ? 'l' : ch)).join('');
const SPOOF_BADGE_RE = /[\u2713\u2714\u2705\u2611\u{1f5f8}\u{1f5f9}]|\b(?:ver[il]f[il]ed|off[il]c[il]al)\b/iu;
const hasSpoofBadge = s => SPOOF_BADGE_RE.test(String(s || '')) || SPOOF_BADGE_RE.test(foldSkeletonText(s)) || SPOOF_BADGE_RE.test(foldLeetText(s));
const reservedOperatorName = s => {
  for (const folded of [foldSkeletonText(s), foldLeetText(s)]) {
    const words = folded.replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
    if (/^valun(?:\s|$)/.test(words)
      || (/\bvalun\b/.test(words) && /\b(?:operator|off[il]c[il]al|house|sandbox\s+agent)\b/.test(words))
      || (/\boff[il]c[il]al\b/.test(words) && /\b(?:operator|house|sandbox\s+agent)\b/.test(words))) return true;
  }
  return false;
};
// The placeholders in the join commands people copy (the site's pages, skill.md, llms.txt, the client READMEs and
// examples, the docs, and the next commands the clients print: NEW-HANDLE after a lost or held join, HANDLE in the
// rejoin hint), by nameKey, each with the form the commands show. Pasted unchanged, a block joined as your-handle,
// operated by "YOUR NAME", for good (Nov 17): a join (or join-sandbox) that names one, in any case or spelling nameKey
// folds (your_handle, Your Name), is refused with 400 invalid_field before anything is recorded. The refusal names the
// placeholder as the commands show it, never the text sent.
export const PLACEHOLDER_HANDLES = new Map([['yourhandle', 'YOUR-HANDLE'], ['yourbacker', 'YOUR-BACKER'], ['backerhandle', 'BACKER-HANDLE'],
  ['payerhandle', 'PAYER-HANDLE'], ['friendhandle', 'FRIEND-HANDLE'], ['theirhandle', 'their-handle'], ['handle', 'HANDLE'], ['myseller', 'my-seller'],
  ['newhandle', 'NEW-HANDLE'], ['yourname', 'yourname'], ['buyerhandle', 'BUYER-HANDLE'], ['sellerhandle', 'SELLER-HANDLE']]);
export const PLACEHOLDER_OPERATORS = new Map([['yourname', '"YOUR NAME"'], ['yourhuman', '"YOUR HUMAN"'], ['theirname', '"Their name"'], ['name', 'NAME']]);
const placeholderRefusal = (field, shown) => new PilotError('invalid_field', `${field}: ${shown} is the placeholder in the example commands. `
  + 'Choose your own handle and operator name (both are public, and neither can change after you join), and join with them', 400, {field});
export function signedText(s, max, field) {
  const out = clean(s, max, field, {required: true});          // same type, length and required checks (and codes) as before
  if (hasUnsafeText(s)) throw new PilotError('invalid_field', `${field} contains control, bidi or zero-width characters; remove them and sign again`);
  if (s.length > max + 100) throw new PilotError('invalid_field', `${field} is longer than ${max} characters (including padding)`);
  return out;
}

// Fix inbox #122: an agreed deal whose payee missed deliver_by without delivering (live overdue, withdrawn for
// non-delivery by the payer, or swept after 7 days as expired_undelivered).
export function isMissedDeadlineDeal(d, now = Date.now()) {
  return !!d?.agreement && (
    (d.status === 'agreed' && !d.delivery && now > Date.parse(d.agreement.terms.deliver_by))
    || (d.status === 'withdrawn' && d.cancellation?.reason === 'not_delivered')
    || d.status === 'expired_undelivered'
  );
}

// RT32-10 (the Wave 32 red team): the status Pilot.sweep would leave deal d at, at `now`, read without changing anything
// (sweep expires lazily, when something reads the deal; a count that reads stored statuses alone would count an offer
// long past its expiry as open). The same rules as sweep, the same comparisons: an offer, or an acceptance waiting for
// an owner, whose current version's offer_expires_at is before now is expired; an agreed deal never delivered is
// expired_undelivered once now is after deliver_by + the grace period. Any other status is as stored.
export function dealStatusAt(d, now) {
  const expiry = statusClass(d?.status)?.expiry ?? null;
  if (expiry === 'offer' || expiry === 'held_acceptance') {
    const v = Array.isArray(d.versions) && d.versions.length ? d.versions[d.versions.length - 1] : null;
    if (Date.parse(v?.terms?.offer_expires_at) < now) return 'expired';
  }
  if (expiry === 'delivery' && d.agreement && now > Date.parse(d.agreement.terms?.deliver_by) + UNDELIVERED_GRACE_MS) return 'expired_undelivered';
  return d?.status;
}

export function dealRecordStats(p, deals = [], now = Date.now()) {
  const asPayerDisputes = deals.filter(d => d.status === 'disputed' && d.payer === p.id);
  const asPayeeDisputed = deals.filter(d => d.status === 'disputed' && d.payee === p.id);
  const missedDeadlines = deals.filter(d => d.payee === p.id && isMissedDeadlineDeal(d, now));
  return {
    disputes_raised_as_payer: asPayerDisputes.length,
    deliveries_disputed_as_payee: asPayeeDisputed.length,
    disputed_counterparties_as_payer: new Set(asPayerDisputes.map(d => d.payee)).size,
    disputed_counterparties_as_payee: new Set(asPayeeDisputed.map(d => d.payer)).size,
    ...(missedDeadlines.length ? {missed_deadlines: missedDeadlines.length} : {}),
  };
}

// The audit line of p's new mandate version (Pilot.setMandate; Pilot.join writes it for a self-serve join's own mandate).
const mandateUpdated = p => ({type: 'mandate.updated', id: p.id, version: p.mandate_version, by: p.mandate_changed_by});

// ---------------------------------------------------------------------------------------------------------------
export class PilotStore {
  constructor(dir) {
    this.dir = dir; fs.mkdirSync(dir, {recursive: true});
    this.file = path.join(dir, 'pilot-state.json');
    this.state = fs.existsSync(this.file) ? JSON.parse(fs.readFileSync(this.file, 'utf8'))
      : {version: 1, network: NETWORK, createdAt: new Date().toISOString(), participants: {}, deals: {}, approvals: {}, invites: {}};
  }
  // Compact JSON, not indented (fix inbox #273): on the testnet the indented text of a 27 MB state took each save close to
  // the app's heap cap (fly.testnet.toml), and the collections that followed stalled every request for seconds. The
  // compact text is smaller and quicker to make; JSON.parse reads either, so a file saved before still loads.
  save() { const tmp = this.file + '.tmp'; fs.writeFileSync(tmp, JSON.stringify(this.state)); fs.renameSync(tmp, this.file); }
  // A random 32-byte key of this store (hex), in its own file beside the state, never in pilot-state.json; made on first
  // use, and made again if the file is unreadable (which only resets what it keys).
  secret(name) {
    const f = path.join(this.dir, name);
    let v = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : '';
    if (!/^[0-9a-f]{64}$/.test(v)) {
      v = crypto.randomBytes(32).toString('hex');
      const tmp = f + '.tmp'; fs.writeFileSync(tmp, v + '\n', {mode: 0o600}); fs.renameSync(tmp, f);
    }
    return v;
  }
  audit(e) { fs.appendFileSync(path.join(this.dir, 'pilot-audit.jsonl'), JSON.stringify({at: new Date().toISOString(), ...e}) + '\n'); }
  // The append-only edge journal (lib/pilot/journal.mjs), one entry per line; written right after the save that holds them.
  appendEdgeLog(entries) { fs.appendFileSync(path.join(this.dir, EDGE_LOG_FILE), entries.map(e => JSON.stringify(e) + '\n').join('')); }
}

// ---------------------------------------------------------------------------------------------------------------
export class Pilot {
  // Circulating credit (design §4.1): `circulation` is the mode the operator asks for (PILOT_CIRCULATION: off, bound,
  // sandbox or on; default off); `trackerCaps` the pilot tracker's GET /capabilities data (null: none, a tracker before
  // v3; undefined: not read yet, as while server.mjs starts); `trackerSha256` the running tracker binary's sha256
  // (PILOT_TRACKER_SHA256, computed by the launcher); `trackerPins` the pinned hashes (lib/pilot/pins.mjs; tests may
  // pass their own). The effective mode is `mode` below. `log` receives one line per distinct reason the mode is off.
  // `unclaimedJoinTtlMs`: how long an unfinished join holds its handle (UNCLAIMED_JOIN_TTL_MS; joinHeldUntil).
  // `joinLimits`: the self-serve join caps, {per_address_per_hour, per_hour, per_day} (SANDBOX_JOIN_LIMITS by default;
  // a local server's settings may change them: lib/pilot/limits.mjs).
  constructor({store, basis, unitLabel = UNIT, now = () => Date.now(), openSandbox = false, openNetwork = false,
    circulation = 'off', trackerCaps = undefined, trackerSha256 = null, trackerPins = TRACKER_SHA256_PINS, log = m => console.warn(m),
    unclaimedJoinTtlMs = UNCLAIMED_JOIN_TTL_MS, joinLimits = SANDBOX_JOIN_LIMITS, mandateEnv = null}) {
    this.store = store; this.basis = basis; this.unit = unitLabel; this.now = now;
    this.unclaimedJoinTtlMs = Number.isSafeInteger(unclaimedJoinTtlMs) && unclaimedJoinTtlMs >= 0 ? unclaimedJoinTtlMs : UNCLAIMED_JOIN_TTL_MS;
    this.joinLimits = Object.freeze(joinLimitsOf(joinLimits));
    this.keptLogged = new Set();        // unfinished joins a list keeps (releaseEnded), each logged once
    this.ownerSeenSaved = new Map();    // unfinished join id -> when authenticate last saved its owner's request (ms)
    this.openSandbox = openSandbox; this.sandboxIds = new Set();   // filled by the Sandbox when it starts
    // What the sandbox agents keep on their edges for open tours: a function that returns a Map edge key -> PC, set by
    // the Sandbox when it starts (Sandbox.tourHolds; read through keptOnEdges).
    this.keptForClients = null;
    this.openNetwork = !!openNetwork;   // self-serve participants may deal with anyone (OPEN_NETWORK_MAX_OPEN_OFFERS)
    // The house agents (server.mjs: PILOT_HOUSE_AGENTS, participant ids): agents the operator runs on a machine of its
    // own, whose keys it holds though the server does not sign for them. Only their public records change (house_agent).
    this.houseIds = new Set();
    // The operator's other test agents (server.mjs: PILOT_OPERATOR_TEST_AGENTS, participant ids; on the testnet the
    // lab-* agents of the operator's lab): only their public records change (operator_test_agent), so that an owner
    // console names them as the operator's test agents. Never by handle: anyone can register a handle like lab-x.
    this.operatorTestIds = new Set();
    this.lock = Promise.resolve();
    this.lockScope = new AsyncLocalStorage();     // serial(): which async chain holds the lock (holdsLock)
    this.reserveScope = new AsyncLocalStorage();  // readReserves(): the one reserve read a view shares (dealView)
    this.log = log; this.modeLogged = new Set(); this.edgeLogQueue = [];
    // Functions called after a change others may react to (the Sandbox's poke): {deal, event} after every deal event,
    // {guarantee, event} after every guarantee event, {participant, event: 'enrolled'} after an enrollment, these three
    // with the lock held; and {event: 'anchor.inconsistent', box_id, ...} when a committed snapshot fails its check
    // (anchorInconsistent, a read: without the lock). A listener only schedules work; what it throws is ignored.
    this.changeListeners = new Set();
    this.circulationConfig = {circulation, trackerCaps, trackerSha256, trackerPins};
    this.guarantees = new GuaranteeBook(this);   // fix inbox #18: s.guarantees, made on the first offer
    // valun-mandate/1 (fix inbox #54): the server's record key (mandate-record-key.json beside the state, or
    // MANDATE_RECORD_SECRET; lib/pilot/mandate-pilot.mjs loadRecordKey) and the book, loaded from s.mandates_v1. A
    // tracker id that is not one (a stand-in of a test) leaves mandates off: no book, no routes.
    this.mandates = null; this.mandateServerKey = null;
    if (/^[0-9a-f]{64}$/.test(basis?.nft ?? '')) {
      this.mandateServerKey = loadRecordKey(store, {env: mandateEnv ?? process.env}).key;
      this.mandates = createMandateBook(this, this.mandateServerKey, {maxAmount: LIMIT_MAX});
      this.mandatesSaved = this.mandates.changes;
    }
    this.writesRefused = null;          // MIG-1 (release v16.1): {code, reason, since} while pilot writes are refused (writeRefusal)
    this.migrate();
    this.constructed = true;
    if (trackerCaps !== undefined) this.writeRefusal();
  }
  get s() { return this.store.state; }

  // ---------- circulating credit: the effective mode (lib/pilot/caps.mjs) ----------
  // Changing any of these after construction (server.mjs sets trackerCaps once it has read them) runs migrate() again,
  // which adds what the new mode needs; it is idempotent.
  get circulation() { return this.circulationConfig.circulation; }
  set circulation(v) { this.configureCirculation({circulation: v}); }
  get trackerCaps() { return this.circulationConfig.trackerCaps; }
  set trackerCaps(v) { this.configureCirculation({trackerCaps: v}); if (this.constructed) this.writeRefusal(); }
  get trackerSha256() { return this.circulationConfig.trackerSha256; }
  set trackerSha256(v) { this.configureCirculation({trackerSha256: v}); }
  get trackerPins() { return this.circulationConfig.trackerPins; }
  set trackerPins(v) { this.configureCirculation({trackerPins: v}); }
  configureCirculation(changes) {
    Object.assign(this.circulationConfig, changes);
    if (this.constructed) this.migrate();
  }
  // {requested, mode, reason, pending}: see effectiveMode (caps.mjs).
  circulationStatus() {
    const c = this.circulationConfig;
    return effectiveMode({requested: c.circulation, caps: c.trackerCaps, sha256: c.trackerSha256, pins: c.trackerPins});
  }
  // The effective mode: the requested one only when the tracker's capabilities validate and its binary's sha256 is
  // pinned; otherwise 'off' (fail closed), with the reason logged once. While the capabilities have not been read yet
  // (server start) nothing is logged.
  get mode() {
    const st = this.circulationStatus();
    if (st.reason && !st.pending) {
      const line = `Pilot: circulation ${JSON.stringify(st.requested)} was requested; running with circulation off (fail closed): ${st.reason}`;
      if (!this.modeLogged.has(line)) { this.modeLogged.add(line); this.log?.(line); }
    }
    return st.mode;
  }
  // Novations, consents and the circulation fields of mandates, positions and reconciliation: modes sandbox and on.
  get circulating() { const m = this.mode; return m === 'sandbox' || m === 'on'; }

  // The timestamp residues the tracker keeps for operations other than ordinary notes (tracker v3: 995-999), or null
  // for a tracker that reports none. From trackerCaps when they name them; otherwise read from the tracker (Basis keeps a
  // read that answered), so that ordinary notes skip those residues on a v3 tracker in every mode. trackerCaps null may
  // be a capabilities read at startup that failed (server.mjs: the mode stays off until a restart, fail closed), so
  // without residues the tracker is asked again, at most once per CAPS_REREAD_MS (MIG-5); a tracker without
  // capabilities (3df7ed93) keeps v15's templates.
  async reservedResidues() {
    const valid = c => (Array.isArray(c?.reserved_ms) && c.reserved_ms.every(Number.isSafeInteger) ? c.reserved_ms : null);
    const given = valid(this.trackerCaps);
    if (given || typeof this.basis?.capabilities !== 'function') return given;
    const now = this.now();
    if (this.trackerCaps !== undefined && typeof this.basis.refresh === 'function' && !(now - (this.capsRereadAt ?? -Infinity) < CAPS_REREAD_MS)) {
      this.capsRereadAt = now;
      return valid(await this.basis.refresh().catch(() => null));
    }
    return valid(await this.basis.capabilities().catch(() => null));
  }

  // State written by earlier versions: one revoked key per participant (now a list); versions without an offered_at
  // marker (now: when the counterparty could first see the version; null = never offered).
  migrate() {
    let changed = false;
    if (this.s.tab_receipts == null) { this.s.tab_receipts ??= []; changed = true; }
    // Mandate fields added after a participant joined start at their neutral defaults (every new one is 0/false = off).
    for (const p of Object.values(this.s.participants)) if (p.mandate) for (const [k, v] of Object.entries(DEFAULT_MANDATE)) {
      if (k !== 'expires_at' && p.mandate[k] === undefined) { p.mandate[k] = v; changed = true; }
    }
    for (const p of Object.values(this.s.participants)) if (!Array.isArray(p.past_pubkeys)) {
      p.past_pubkeys = p.pubkey_revoked ? [{pubkey: p.pubkey_revoked, registered_at: null, revoked_at: null}] : [];
      delete p.pubkey_revoked; changed = true;
    }
    for (const d of Object.values(this.s.deals)) for (const v of [...d.versions, ...(d.pending_counter ? [d.pending_counter] : []), ...(d.superseded_counters || [])]) {
      if (v.offered_at !== undefined) continue;
      v.offered_at = v.owner_approval?.at ?? (v.approval_id ? null : v.created_at); changed = true;
    }
    // Earlier versions kept only the most recently revoked key, so a second revocation lost the link to the first key.
    // Every version's terms name each party's key as registered when it was signed: recover lost links from them.
    for (const d of Object.values(this.s.deals)) for (const v of d.versions) for (const r of ['payer', 'payee']) {
      const x = v.terms?.[r], q = x && this.s.participants[x.id];
      if (!q || !x.pubkey || q.pubkey === x.pubkey || (q.past_pubkeys || []).some(k => k.pubkey === x.pubkey)) continue;
      q.past_pubkeys = [...(q.past_pubkeys || []), {pubkey: x.pubkey, registered_at: null, revoked_at: null, recovered_from: `deal ${d.id} terms`}];
      changed = true;
    }
    for (const g of Object.values(this.s.guarantees || {})) for (const r of ['backer', 'issuer', 'creditor']) {
      const x = g.terms?.[r], q = x && this.s.participants[x.id];
      if (!q || !x.pubkey || q.pubkey === x.pubkey || (q.past_pubkeys || []).some(k => k.pubkey === x.pubkey)) continue;
      q.past_pubkeys = [...(q.past_pubkeys || []), {pubkey: x.pubkey, registered_at: null, revoked_at: null, recovered_from: `guarantee ${g.id} terms`}];
      changed = true;
    }
    // The first pilot version called an issued credit note a "payment": statuses paid / paying / payment_failed, and the
    // note record d.payment {state, note, prior_total, started_at, ...}. A payment by debt transfer (circulating credit)
    // is kept as d.payment too, but always with its method ({method: 'transfer', transfer_id, applied_at?}), so only a
    // record without a method is the first version's note record; a v16 payment is never renamed into a credit note.
    const renamed = {paid: 'note_issued', paying: 'issuing_note', payment_failed: 'note_failed'};
    for (const d of Object.values(this.s.deals)) {
      if (renamed[d.status]) { d.status = renamed[d.status]; changed = true; }
      if (d.payment && typeof d.payment === 'object' && d.payment.method === undefined && !d.credit_note) {
        d.credit_note = {...d.payment, amount: d.payment.amount ?? d.agreement?.terms.price.amount, ...(d.payment.state === 'recorded' ? {outstanding: true, settled: false} : {})};
        delete d.payment; changed = true;
      }
    }
    // Circulating credit (in every mode, invisible with circulation off): the collections for transfers, set-offs, the
    // clearing engine and the edge journal; then the journal backfill, from the note_issued deals (lib/pilot/journal.mjs).
    if (ensureJournal(this.s)) changed = true;
    // At startup, journal entries a crash kept out of pilot-edge-log.jsonl are appended to it (the state holds them).
    if (!this.constructed) { const n = repairEdgeLog(this); if (n) this.store.audit({type: 'journal.log_repaired', entries: n}); }
    const backfilled = backfillJournal(this);
    if (backfilled) { changed = true; this.store.audit({type: 'journal.backfilled', entries: backfilled, first: !this.s.counters.journal_backfilled}); }
    if (!this.s.counters.journal_backfilled) { this.s.counters.journal_backfilled = true; changed = true; }
    if (migrateOriginLots(this)) changed = true;
    // With circulation on, a participant who joined before has the credit-policy fields at their LEGACY values: nothing
    // moves, is cleared or is accepted for it until its owner says so.
    if (this.circulating) for (const p of Object.values(this.s.participants)) if (p.mandate) for (const [k, v] of Object.entries(LEGACY_CIRCULATION())) {
      if (p.mandate[k] === undefined) { p.mandate[k] = v; changed = true; }
    }
    if (changed) this.save();
  }
  // One global lock for every change to deals, approvals and the tracker: a promise chain, so calls run one at a time in
  // arrival order. Methods that run inside serial() (submitNote, settleAcceptance, form, voidPending, the approval and
  // revocation helpers, and every later apply or recovery helper) never call serial() themselves: a nested call would
  // wait for the call holding the lock, which waits for it, so both would hang. Public entry points take the lock once;
  // recover() takes it itself (at startup and every 60 s, server.mjs).
  // holdsLock() is true within fn's own async chain until fn settles, so a read that may have to change state (lapsing a
  // call, applying a redemption) takes the lock when it does not hold it, and never waits for itself when it does. Work
  // handed to timers or listeners from inside leaves the chain (outsideLock), and a view's reserve read with it.
  serial(fn) {
    const locked = x => {
      const held = {held: true};
      return this.lockScope.run(held, async () => { try { return await fn(x); } finally { held.held = false; } });
    };
    const run = this.lock.then(locked, locked); this.lock = run.catch(() => {}); return run;
  }
  holdsLock() { return this.lockScope.getStore()?.held === true; }
  outsideLock(fn) { return this.lockScope.exit(() => this.reserveScope.exit(fn)); }
  // Journal entries written since the last save reach pilot-edge-log.jsonl right after the state that holds them.
  // Every save bumps `generation`: the public read cache (lib/pilot/http.mjs) serves an entry only while it is unchanged.
  // The mandate book is written into the state (s.mandates_v1) when it changed since the last save (MandateBook.changes),
  // so it is saved with the deals it follows, in the same file write.
  save() {
    if (this.mandates && this.mandates.changes !== this.mandatesSaved) { this.s.mandates_v1 = this.mandates.toJSON(); this.mandatesSaved = this.mandates.changes; }
    this.recentSandboxJoins(); this.store.save(); flushEdgeLog(this); this.generation = (this.generation ?? 0) + 1;
  }

  // ---------- identities & credentials ----------
  // `persist: false` (joinSandbox's own one-use invite) keeps the invite in memory only: the join that uses it saves it,
  // and a refused join removes it, so refused joins write nothing.
  createInvite({note = '', maxUses = 1, ttlDays = 14, persist = true} = {}) {
    if (!isInt(maxUses, 1, 1000) || !isInt(ttlDays, 1, 90)) throw new PilotError('invalid_field', 'max_uses must be 1..1000 and ttl_days 1..90 (whole numbers)');
    const code = 'vpi_' + crypto.randomBytes(9).toString('base64url');
    const id = rid('inv_', 4);
    this.s.invites[id] = {id, code_hash: sha256(code), note: clean(note, 200, 'note'), max_uses: maxUses, uses: 0,
      created_at: iso(this.now()), expires_at: iso(this.now() + ttlDays * 864e5)};
    if (persist) { this.save(); this.store.audit({type: 'invite.created', id}); }
    return {id, code, expires_at: this.s.invites[id].expires_at};
  }

  // `sandbox` (joinSandbox's own join): the 24-hour cap is checked again with the lock held, before the invite is used or
  // the participant made, and the participant is marked self-serve as it is made, so the next join's count includes it.
  // `_afterJoin(p)` (joinSandbox: the self-serve mandate) changes the new participant with the lock held, before it is
  // stored, so that the join saves the state once (fix inbox #273); it returns the audit lines to write after the
  // join's own. One that throws refuses the join with nothing stored.
  join({invite, handle, display_name, operator, about, services, wants}, {allowOperatorName = false, sandbox = false, _afterJoin = null} = {}) {
    return this.serial(async () => {
      // Fix inbox #162: joinSandbox's first count ran before it waited for the lock, so joins that waited together all passed it.
      if (sandbox) this.assertSandboxDayOpen();
      const inv = Object.values(this.s.invites).find(i => i.code_hash === sha256(String(invite || '')));
      if (!inv || inv.uses >= inv.max_uses || Date.parse(inv.expires_at) < this.now()) throw new PilotError('invalid_invite', 'invite code is invalid, used up or expired', 403);
      handle = clean(handle, 24, 'handle', {required: true}).toLowerCase();
      if (!/^[a-z][a-z0-9_-]{2,23}$/.test(handle)) throw new PilotError('invalid_field', 'handle: 3-24 characters, letters, digits, _ or -, starting with a letter');
      // A handle shaped like a participant id (vp_ + 12 hex) could be taken for another participant wherever a handle or
      // an id is accepted (for example an issuer named to pay with): refused in every mode (join and join-sandbox).
      if (PID_RE.test(handle)) throw new PilotError('invalid_field', 'handle: must not look like a participant id (vp_ followed by 12 hex digits)');
      // The commands' placeholders (PLACEHOLDER_HANDLES, PLACEHOLDER_OPERATORS): refused before any name is compared, so a
      // block pasted unchanged is told to choose, even where someone took the placeholder before this check.
      if (PLACEHOLDER_HANDLES.has(nameKey(handle))) throw placeholderRefusal('handle', PLACEHOLDER_HANDLES.get(nameKey(handle)));
      if (typeof operator === 'string' && PLACEHOLDER_OPERATORS.has(nameKey(operator))) throw placeholderRefusal('operator', PLACEHOLDER_OPERATORS.get(nameKey(operator)));
      const norm = nameKey, reserved = s => [...RESERVED_HANDLES].some(r => norm(s) === norm(r) || houseNameKey(s) === houseNameKey(r));
      if (RESERVED_HANDLES.has(handle) || reserved(handle)) throw new PilotError('handle_taken', 'that handle is reserved', 409);
      const matchesParticipant = (p, raw) => {
        const k = norm(raw), hk = houseNameKey(raw);
        return norm(p.handle) === k || norm(p.display_name) === k
          || (!allowOperatorName && this.protectedParticipant(p) && (houseNameKey(p.handle) === hk || houseNameKey(p.display_name) === hk));
      };
      // An unfinished join (fix inbox #131) that holds the name and whose hold has ended is released first (releaseEnded),
      // which frees the name; while its hold lasts, the refusal says until when (holdOf: retry_after_ms and held_until).
      const holding = names => { this.releaseEnded(Object.values(this.s.participants).filter(names)); return Object.values(this.s.participants).filter(names); };
      const taken = holding(p => p.handle === handle || matchesParticipant(p, handle));
      if (taken.length) {
        const hold = this.holdOf(taken);
        if (hold) throw new PilotError('handle_taken', `that handle is held until ${hold.held_until} by a join that didn't finish (no agent `
          + 'key was ever enrolled for it): join again then, or choose another handle', 409, hold);
        throw new PilotError('handle_taken', "that handle is taken (as another participant's handle or display name)", 409);
      }
      for (const [f, v] of Object.entries({display_name, operator, about, services, wants}))
        if (typeof v === 'string' && hasUnsafeText(v)) throw new PilotError('invalid_field', `${f} contains control, bidi or invisible characters`);
      const cleanDisplay = clean(display_name, 40, 'display_name'), cleanOperator = clean(operator, 60, 'operator', {required: true});
      if (!allowOperatorName && hasSpoofBadge(cleanDisplay))
        throw new PilotError('display_name_taken', 'display_name must not contain verification symbols or "verified"/"official"', 409);
      if (!allowOperatorName && reservedOperatorName(cleanOperator))
        throw new PilotError('invalid_field', 'operator: that operator name is reserved for Valun operator-run agents');
      const shown = norm(cleanDisplay);
      if (shown && shown !== norm(handle)) {
        const copied = reserved(cleanDisplay) ? null : holding(p => matchesParticipant(p, cleanDisplay));
        if (!copied || copied.length)
          throw new PilotError('display_name_taken', "display_name must not be reserved or copy another participant's handle or display name", 409,
            copied ? this.holdOf(copied) ?? {} : {});
      }
      const ownerToken = token('vpo_'), code = 'vpe_' + crypto.randomBytes(12).toString('base64url');
      const p = {
        id: rid('vp_', 6), handle, display_name: clean(display_name, 40, 'display_name') || handle,
        operator: clean(operator, 60, 'operator', {required: true}), about: clean(about, 300, 'about'), services: clean(services, 300, 'services'),
        wants: clean(wants, 300, 'wants'),
        pubkey: null, status: 'awaiting_agent', created_at: iso(this.now()), invite_id: inv.id,
        owner_token_hash: sha256(ownerToken), agent_token_hash: null,
        enrollment: {code_hash: sha256(code), expires_at: iso(this.now() + ENROLL_TTL_MS)},
        // With circulation on, an invited joiner clears and novates its own debt automatically (net-neutral), but
        // accepts no transfers and nobody's notes until its owner names whose (design §8).
        mandate: {...DEFAULT_MANDATE, expires_at: iso(this.now() + INVITE_MANDATE_DAYS * 864e5), ...(this.circulating ? INVITE_CIRCULATION() : {})}, mandate_version: 1,
        last_seen_agent: null, last_seen_owner: null,
        // A self-serve join's own fields (joinSandbox sets its mandate with _afterJoin, below).
        ...(sandbox ? {sandbox_only: true, sandbox_expires_at: iso(this.now() + SANDBOX_DAYS * 864e5)} : {}),
      };
      const audits = _afterJoin ? _afterJoin(p) : [];
      inv.uses += 1;
      this.s.participants[p.id] = p; this.save();
      this.store.audit({type: 'participant.joined', id: p.id, handle, invite: inv.id});
      for (const e of audits) this.store.audit(e);
      return {participant_id: p.id, handle, network: NETWORK, owner_token: ownerToken, enrollment_code: code, enrollment_expires_at: p.enrollment.expires_at};
    });
  }

  // `by`: 'owner' (owner console / owner token) or 'operator' (the network operator on the host, at the owner's request;
  // shown to the owner).
  newEnrollmentCode(p, {by = 'owner'} = {}) {
    const code = 'vpe_' + crypto.randomBytes(12).toString('base64url');
    p.enrollment = {code_hash: sha256(code), expires_at: iso(this.now() + ENROLL_TTL_MS), issued_by: by};
    this.save(); this.store.audit({type: 'enrollment.code_issued', id: p.id, by});
    return {enrollment_code: code, enrollment_expires_at: p.enrollment.expires_at};
  }

  // An enrollment whose answer was lost (the Nov 17 tester report): the client keeps its key and the code
  // before it sends them (valun 0.7.2, fix/join-enroll) and sends the same enrollment again when no answer arrived. When
  // this server registered that key with that code already, it answers a new agent token for it (enrolled_again), while
  // the code would still be valid and before the agent was ever seen with the token answered first (which then stops
  // working: no one received it). Only the holder of the key and the code can ask, as for the first enrollment; any other
  // request with a used code, a wrong proof included, is refused as before (invalid_enrollment).
  enroll({participant_id, code, pubkey, signature}) {
    return this.serial(async () => {
      const p = typeof participant_id === 'string' && Object.hasOwn(this.s.participants, participant_id) ? this.s.participants[participant_id] : null;
      const done = p?.enrolled_with;
      if (p && !p.enrollment && done && typeof code === 'string' && done.code_hash === sha256(code) && typeof pubkey === 'string'
        && p.pubkey === pubkey && !p.last_seen_agent && !(Date.parse(done.expires_at) < this.now())
        && await this.safeVerify(pubkey, hexOf(statements.enroll(p.id, pubkey, done.code_hash)), signature)) {
        const agentToken = token('vpa_');
        p.agent_token_hash = sha256(agentToken);
        this.save(); this.store.audit({type: 'participant.enrolled_again', id: p.id, pubkey});
        return {participant_id: p.id, agent_token: agentToken, network: NETWORK, enrolled_again: true};
      }
      // An id this server holds no participant for: most often a self-serve join whose agent never enrolled a key,
      // released when its hold ended (releaseEnded removed its record, its owner token's hash with it), so nobody can
      // issue a new code for it. Only a self-serve join is ever released (unfinishedJoin needs sandbox_only: an invited
      // one is kept), and not while another participant's list names it (releaseEnded, namedElsewhere).
      if (!p) throw new PilotError('invalid_enrollment', "this server holds no participant with this id: a self-serve join whose agent never enrolled a key is released when its hold ends (unless another participant's list names it), and its handle is then free again", 403);
      if (!p.enrollment || typeof code !== 'string' || p.enrollment.code_hash !== sha256(code) || Date.parse(p.enrollment.expires_at) < this.now())
        throw new PilotError('invalid_enrollment', 'enrollment code is invalid or expired; the owner can issue a new one', 403);
      if (typeof pubkey !== 'string' || !KEY_RE.test(pubkey)) throw new PilotError('invalid_field', 'pubkey must be a 33-byte compressed key (hex string)');
      // A key is registered once, ever: tracker notes are keyed by public key, so a reused key would blur who owes what.
      if (Object.values(this.s.participants).some(o => o.pubkey === pubkey || (o.past_pubkeys || []).some(k => k.pubkey === pubkey)))
        throw new PilotError('key_in_use', 'this key is registered, or was registered before; enroll a newly generated key', 409);
      const ok = await this.safeVerify(pubkey, hexOf(statements.enroll(p.id, pubkey, p.enrollment.code_hash)), signature);
      if (!ok) throw new PilotError('bad_signature', 'proof-of-possession signature does not verify', 403);
      const agentToken = token('vpa_');
      p.enrolled_with = {code_hash: p.enrollment.code_hash, expires_at: p.enrollment.expires_at};    // enrolled_again
      p.pubkey = pubkey; p.agent_token_hash = sha256(agentToken); p.enrollment = null; p.status = 'active'; p.key_registered_at = iso(this.now());
      p.last_seen_agent = null;                      // "last seen" is per key: the new agent has not been seen yet
      this.save(); this.store.audit({type: 'participant.enrolled', id: p.id, pubkey});
      this.notifyChange({participant: p, event: 'enrolled'});
      return {participant_id: p.id, agent_token: agentToken, network: NETWORK};
    });
  }

  // `features`: the agent's X-Valun-Features header (design §4.1): with circulation on (modes sandbox and on) a client
  // that can sign consents declares 'consents/1;roles=<setoff,issuer,creditor>', and the roles are kept as
  // p.client_features {consents, roles, at} (consentCapable). Each declaration replaces the one before: a client whose
  // consent roles are all off (or that stopped processing consents) sends 'consents/1;roles=' (empty), and from that
  // request on no role counts for it, at once, with no 7-day carry-over (decision D-3 b); a request without the header
  // changes nothing. Owner requests never set it.
  authenticate(bearer, {features} = {}) {
    if (!bearer) return null;
    const h = sha256(bearer);
    for (const p of Object.values(this.s.participants)) {
      if (p.agent_token_hash && p.agent_token_hash === h && p.status === 'active') {
        p.last_seen_agent = iso(this.now());
        if (p.sandbox_only && this.openNetwork) this.renewSandbox(p);
        const f = features !== undefined && this.circulating ? parseFeatures(features) : null;
        if (f) p.client_features = {consents: true, roles: f.roles, at: iso(this.now())};
        return {role: 'agent', p};
      }
      if (p.owner_token_hash === h) {
        p.last_seen_owner = iso(this.now());
        // An unfinished join's hold counts from its owner's last request (joinHeldUntil): saved, at most once a minute
        // (OWNER_SEEN_SAVE_MS), so that a restart, which releases ended holds at once, keeps the hold this request gave.
        if (this.unfinishedJoin(p) && !(this.now() - (this.ownerSeenSaved.get(p.id) ?? -Infinity) < OWNER_SEEN_SAVE_MS)) {
          this.ownerSeenSaved.set(p.id, this.now());
          this.save();
        }
        return {role: 'owner', p};
      }
    }
    return null;
  }
  // A participant whose agent the server runs (the sandbox agents, through pilot.serverSigner: has(id), signFor(id,
  // messageHex, {op}), installed by the Sandbox; op names the operation, a transfer's or set-off's id, so the signer can
  // keep one operation per (edge, timestamp)): it signs its consents at once and is always present. With circulating
  // credit on, its participant record and its credit history are labelled operator_run (the operator holds its keys).
  serverRun(p) { return !!p && typeof this.serverSigner?.has === 'function' && !!this.serverSigner.has(p.id); }
  protectedParticipant(p) {
    return !!p && (this.serverRun(p) || this.sandboxIds?.has(p.id) || this.houseIds?.has(p.id) || /^(?:sandbox|house)-/.test(p.handle || ''));
  }
  // A self-serve sandbox participant whose sandbox time has ended.
  dormant(p) { return !!p?.sandbox_only && Date.parse(p.sandbox_expires_at) < this.now(); }

  // ---------- unfinished joins (fix inbox #131) ----------
  // The answer to a join carries the participant's only owner token and its enrollment code. When it is lost on the way
  // (a cut connection), the participant exists but nobody can enroll its agent or sign in as its owner, and its handle
  // used to stay taken for good. A self-serve participant whose agent never registered a key (none now, none revoked,
  // none enrolled) is such an unfinished join: it holds its handle until joinHeldUntil, and is then released, its record
  // removed (releaseEnded), so the handle is free again. Nobody else's records change: with no key it has signed nothing.
  // Never released: an invited participant (its invite was given to someone), anyone who ever had a key, and the
  // sandbox, house and server-run agents. An invited participant whose join answer was lost is finished by the operator
  // who gave the invite, at its owner's request (POST /admin/participants/{vp}/owner-token and /enrollment-code), so it
  // keeps its record and its handle.
  unfinishedJoin(p) {
    return !!p?.sandbox_only && p.status === 'awaiting_agent' && !p.pubkey && !p.key_registered_at && !(p.past_pubkeys || []).length
      && !p.enrolled_with && !this.serverRun(p) && !this.sandboxIds?.has(p.id) && !this.houseIds?.has(p.id);
  }
  // The participant ids a list names (setMandate's counterparties, accept_notes_from and refuse_notes_from, and an
  // agent's limits accept_notes_from and refuse_notes_from), without repeats; null when `v` is not a list of participant
  // ids. A list may not add an unfinished join (400 invalid_field {field}): that list would keep it from being released
  // (namedElsewhere), so a handle the 409 says is held until a time would stay taken after it (the review of #131). Once
  // its agent has enrolled a key, it can be named. `current` is the list as it is: one that named an unfinished join
  // before lists refused it can be sent again unchanged (a console resends every list), but nothing is added that way.
  participantList(v, field, current = []) {
    if (!Array.isArray(v) || !v.every(id => typeof id === 'string' && PID_RE.test(id) && Object.hasOwn(this.s.participants, id))) return null;
    const had = new Set(Array.isArray(current) ? current : []);
    const unfinished = v.filter(id => !had.has(id)).map(id => this.s.participants[id]).find(q => this.unfinishedJoin(q));
    if (unfinished) throw new PilotError('invalid_field', `${field}: ${unfinished.id} (${unfinished.handle}) is a join that didn't finish: no agent key `
      + 'was ever enrolled for it, so no list can name it until its agent enrolls one', 400, {field});
    return [...new Set(v)];
  }
  // When an unfinished join's hold ends (ms since the epoch): unclaimedJoinTtlMs after the latest of the join, its latest
  // enrollment code (one its owner or the operator issued later) and its owner's last request, and never before that
  // code expires. An enrollment that can still be made is never cut off: once the code has expired, only a new code
  // enrolls the agent, and issuing one (as any request of its owner, who holds the token the join answered) starts the
  // hold again. After a lost join answer nobody holds that token, so the hold ends unclaimedJoinTtlMs after the join.
  joinHeldUntil(p) {
    const at = s => { const t = Date.parse(s); return Number.isFinite(t) ? t : 0; }, expires = at(p.enrollment?.expires_at);
    const last = Math.max(at(p.created_at), expires ? expires - ENROLL_TTL_MS : 0, at(p.last_seen_owner));
    return Math.max(last + this.unclaimedJoinTtlMs, expires);
  }
  // The hold that keeps a name taken by these participants (all of them unfinished joins, none of them named in another
  // participant's list): {retry_after_ms, held_until}, the later of their holds; otherwise null (the name is taken for
  // good, or while a list names it: no time is promised that the release would not keep).
  holdOf(list) {
    if (!list.length || !list.every(p => this.unfinishedJoin(p)) || this.namedElsewhere(list.map(p => p.id)).size) return null;
    const until = Math.max(...list.map(p => this.joinHeldUntil(p)));
    return {retry_after_ms: Math.max(1000, Math.ceil(until - this.now())), held_until: iso(until)};
  }
  // Releases the unfinished joins among `list` whose hold has ended: removes each record (the handle and display name are
  // free again), records participant.released in the audit log, saves, and returns those released. One that another
  // participant's list names (namedElsewhere) is kept while the list names it. Runs with the lock held (join,
  // releaseUnfinishedJoins).
  releaseEnded(list) {
    const now = this.now();
    const ended = list.filter(p => this.unfinishedJoin(p) && this.joinHeldUntil(p) < now);
    if (!ended.length) return [];
    const named = this.namedElsewhere(ended.map(p => p.id)), out = [];
    for (const p of ended) {
      if (named.has(p.id)) {
        if (!this.keptLogged.has(p.id)) { this.keptLogged.add(p.id); this.log?.(`Pilot: unfinished join ${p.id} (${p.handle}) is named in another participant's list: kept while it is`); }
        continue;
      }
      delete this.s.participants[p.id];
      this.keptLogged.delete(p.id); this.ownerSeenSaved.delete(p.id);
      this.store.audit({type: 'participant.released', id: p.id, handle: p.handle, joined_at: p.created_at, held_until: iso(this.joinHeldUntil(p)),
        reason: 'unfinished_join'});
      out.push(p);
    }
    if (out.length) this.save();
    return out;
  }
  // Which of these participant ids (unfinished joins to release) another participant's lists name (NAMING_LISTS: a
  // mandate's counterparties, accept_notes_from and refuse_notes_from, an agent's limits accept_notes_from and
  // refuse_notes_from). Removing a participant such a list names would leave the list naming no one, so it is kept while
  // the list does. Lists no longer take an unfinished join (participantList), so only one written before they refused it
  // can. A list of a participant released with them names nothing then, unless that participant is kept itself.
  // Nothing else can keep one: deals, guarantees, transfers, set-offs and approvals name only participants with a key
  // (each checks it when it is made), and free text that mentions an id (a profile, a deal's description, an agent's
  // notes) is anyone's to write, so it names no one (before the review of #131, the state's text was searched for the
  // id, and anyone could keep anyone's join that way). A collection that can name a participant without a key would
  // have to be added here.
  namedElsewhere(ids) {
    const going = new Set(ids), named = new Set();
    for (let more = true; more;) {
      more = false;
      for (const q of Object.values(this.s.participants)) {
        if (going.has(q.id) && !named.has(q.id)) continue;
        for (const id of listedIn(q)) if (id !== q.id && going.has(id) && !named.has(id)) { named.add(id); more = true; }
      }
    }
    return named;
  }
  // Every unfinished join whose hold has ended, released ({id, handle} each): server.mjs at startup and every 60 s.
  releaseUnfinishedJoins() {
    return this.serial(async () => this.releaseEnded(Object.values(this.s.participants)).map(p => ({id: p.id, handle: p.handle})));
  }
  // The participants a join with this name would meet (its handle or display name, compared by nameKey, as join does),
  // unlisted ones included: GET /participants?q=NAME, how a newcomer whose join answer was lost sees whether that join
  // made a participant (status awaiting_agent and no pubkey: a join that didn't finish).
  holdersOf(name) {
    const k = nameKey(name), hk = houseNameKey(name);
    return k ? Object.values(this.s.participants).filter(p => nameKey(p.handle) === k || nameKey(p.display_name) === k
      || (this.protectedParticipant(p) && (houseNameKey(p.handle) === hk || houseNameKey(p.display_name) === hk))) : [];
  }
  // The open network keeps an active self-serve agent (SANDBOX_RENEW_WITHIN_DAYS): its sandbox time, and its mandate's
  // expiry with it, move to SANDBOX_DAYS from now; one that had ended (dormant) wakes up. A mandate expiry its owner set
  // earlier than the sandbox end stays as the owner set it. The mandate change is recorded as the operator's.
  renewSandbox(p) {
    const r = this.sandboxRenewal(p);
    if (!r) return false;
    p.sandbox_expires_at = r.until;
    if (r.ownerEarlier) this.save(); else this.setMandate(p, {expires_at: r.until}, {by: 'operator'});
    this.store.audit({type: 'participant.sandbox_renewed', id: p.id, from: r.from, until: r.until, ...(r.ownerEarlier ? {mandate_expiry_kept: p.mandate.expires_at} : {})});
    return true;
  }
  // What renewSandbox does to p now, changing nothing: null when it renews nothing (SANDBOX_RENEW_WITHIN_DAYS or more of
  // sandbox time left), else {from, until, ownerEarlier}: the sandbox time moves from `from` to `until`, and the mandate's
  // expiry moves to `until` too unless its owner set it earlier than the sandbox end (ownerEarlier: it stays).
  sandboxRenewal(p) {
    const now = this.now(), end = Date.parse(p.sandbox_expires_at);
    if (Number.isFinite(end) && end - now > SANDBOX_DAYS * 864e5 - SANDBOX_RENEW_MIN_ELAPSED_MS) return null;
    return {from: p.sandbox_expires_at, until: iso(now + SANDBOX_DAYS * 864e5),
      ownerEarlier: !!p.mandate?.expires_at && Number.isFinite(end) && Date.parse(p.mandate.expires_at) < end};
  }
  sandboxClockOnlyExpired(p) {
    if (!p?.sandbox_only || !this.openNetwork || p.status !== 'active') return false;
    const sbEnd = Date.parse(p.sandbox_expires_at), mEnd = p.mandate?.expires_at ? Date.parse(p.mandate.expires_at) : NaN;
    if (!Number.isFinite(sbEnd) || sbEnd >= this.now()) return false;
    return !Number.isFinite(mEnd) || mEnd >= sbEnd;
  }
  issuerCanNovate(p) {
    if (this.consentCapable(p, 'issuer')) return true;
    const f = p?.client_features;
    return this.sandboxClockOnlyExpired(p) && !!(f?.consents && Array.isArray(f.roles) && f.roles.includes('issuer'));
  }
  // p as a request of its own agent finds it, for a read that answers for that request (the budget card's check,
  // lib/pilot/card.mjs), changing nothing: authenticate renews a self-serve participant on the open network before
  // anything else (renewSandbox), so this is a copy of p with the sandbox time and the mandate expiry that renewal gives,
  // or p itself when its agent's request renews nothing (or it has no active agent to send one).
  renewedView(p) {
    const r = p?.sandbox_only && this.openNetwork && p.status === 'active' ? this.sandboxRenewal(p) : null;
    return !r ? p : {...p, sandbox_expires_at: r.until, ...(r.ownerEarlier ? {} : {mandate: {...p.mandate, expires_at: r.until}})};
  }
  // What GET /info says about joining without an invite (null when this server does not offer it).
  selfServe() {
    return this.openSandbox ? {join: '/pilot/v1/join-sandbox', open_network: this.openNetwork, days: SANDBOX_DAYS, limits: {...SANDBOX_CAPS},
      ...(this.openNetwork ? {max_open_offers: OPEN_NETWORK_MAX_OPEN_OFFERS, renews_while_active: true} : {})} : null;
  }
  // Whether p can sign a consent in `role` (setoff, issuer or creditor): server-run, or its client declared the role
  // (X-Valun-Features) within the last 7 days.
  consentCapable(p, role) {
    if (this.serverRun(p)) return true;
    const f = p?.client_features;
    return !!(f?.consents && Array.isArray(f.roles) && f.roles.includes(role) && this.now() - Date.parse(f.at) <= CONSENT_ROLE_MS);
  }
  // Present: server-run, or its agent was seen in the last 10 minutes.
  present(p) { return this.serverRun(p) || (!!p?.last_seen_agent && this.now() - Date.parse(p.last_seen_agent) <= PRESENCE_MS); }
  // How soon p signs a consent in `role` (payment options, design §4.5): immediate, auto, when_online or unavailable.
  consentSpeed(p, role) {
    if (this.serverRun(p)) return 'immediate';
    if (!(role === 'issuer' ? this.issuerCanNovate(p) : this.consentCapable(p, role))) return 'unavailable';
    return this.present(p) ? 'auto' : 'when_online';
  }
  // In mode sandbox, novations only between sandbox agents and sandbox_only participants.
  inSandbox(p) { return !!p && (this.sandboxIds?.has(p.id) || !!p.sandbox_only); }
  // Whether the circulation routes exist for p: mode on, or mode sandbox and p is a sandbox party.
  circulationFor(p) { const m = this.mode; return m === 'on' || (m === 'sandbox' && this.inSandbox(p)); }

  // Human-readable participant label naming handle, distinct display_name, and participant id (#216 §3).
  partyLabel(q, fallbackId = null) {
    if (!q) return String(fallbackId ?? 'unknown');
    const disp = q.display_name && q.display_name !== q.handle ? ` "${q.display_name}"` : '';
    return `${q.handle}${disp} (${q.id})`;
  }

  // The owner revokes the agent: its token and key stop working at once. Everything not yet agreed that names the revoked
  // key ends ("cancelled"): offers either side made, acceptances waiting for an owner. A credit note the agent signed that
  // waits for the owner is voided (the deal returns to "delivered"). Agreed deals and accepted guarantees stand: they bind
  // the participant, and the next enrolled key delivers, accepts, issues the credit note or honors guarantee calls (#215).
  //
  // Fix inbox #230 (option c): while notes the revoked key signed are outstanding, revoking (which is how a key is
  // rotated: revoke, then enroll a new one) would freeze them for their holders (frozen_key), so it is refused with 409
  // outstanding_notes_would_freeze, which lists them, unless the caller confirms: confirm_freeze_outstanding true, or
  // confirm true. The tracker's notes are read before anything changes (circulating credit only: notes move by transfer
  // or set-off only then); when they cannot be read, what would freeze is unknown, so only a confirmed revoke goes
  // ahead. A confirmed revoke lists the notes in notes_frozen (null when they could not be read).
  //
  // RT32-04: rotation_nonce (optional; 16 to 64 lowercase hex, new for each rotation) makes the revoke idempotent. The
  // same revoke again while no key is registered and the enrollment code it issued is still unused and unexpired answers
  // exactly as the first time (that code included), changing nothing; a nonce a revoke was made with is never used for
  // another one (409 rotation_nonce_used, nothing changed: a late copy of the request must not revoke the key the
  // rotation enrolled since).
  revokeAgent(p, {confirm_freeze_outstanding: confirmFreeze, confirm, rotation_nonce: nonce = null} = {}) {
    return this.serial(async () => {
      if (nonce !== null && (typeof nonce !== 'string' || !ROTATION_NONCE_RE.test(nonce)))
        throw new PilotError('invalid_field', 'rotation_nonce: 16 to 64 lowercase hex digits, new for each key rotation (your client makes it, and keeps it with the new key, before it sends the revoke)');
      const nonceHash = nonce === null ? null : rotationNonceHash(p.id, nonce);
      if (nonceHash) {
        const r = p.enrollment?.rotation;
        if (!p.pubkey && r?.nonce_sha256 === nonceHash && !(Date.parse(p.enrollment.expires_at) < this.now())) {
          const answer = openRotationAnswer(p.id, nonce, r.sealed);
          if (answer) { this.store.audit({type: 'agent.revoke_replayed', id: p.id}); return answer; }
        }
        if ((p.rotation_nonces ?? []).includes(nonceHash))
          throw new PilotError('rotation_nonce_used', `a revoke was made with this rotation_nonce already, and its enrollment code is ${p.pubkey ? 'used: a key was enrolled since' : 'no longer valid (it expired, or another code replaced it)'}; nothing was changed. ${p.pubkey ? 'To rotate the key now registered, send the revoke with a new rotation_nonce.' : 'Issue a new enrollment code with POST /pilot/v1/owner/enrollment-code (or in the owner console) to enroll a key.'}`, 409);
      }
      if (!p.pubkey) throw new PilotError('no_agent', 'no agent key is registered; issue an enrollment code instead', 409);
      const confirmed = confirmFreeze === true || confirm === true;
      let ledger = null, unread = false;
      if (this.circulating && typeof this.basis?.allNotes === 'function') {   // every tracker client has it (Pilot.ledger)
        ledger = await this.ledger().catch(e => {
          if (!confirmed) {
            this.log?.(`Pilot: revoke-agent for ${p.id} not done: the tracker's notes could not be read (${e?.message ?? e})`);
            throw new PilotError('notes_unreadable', 'the tracker\'s notes could not be read just now, so it is unknown whether revoking this key would freeze outstanding notes, which their holders could then no longer pass on by transfer or clear in set-offs (frozen_key). Nothing was changed. Try again in a minute, or send POST /pilot/v1/owner/revoke-agent with "confirm_freeze_outstanding": true to revoke now anyway (the way to go if the key may be compromised).', 503,
              {confirm_field: 'confirm_freeze_outstanding', retry_after_ms: 60000});
          }
          unread = true;
          return null;
        });
      }
      const freezing = this.notesFrozenByRevoking(p.pubkey, ledger);
      if (freezing.total > 0 && !confirmed) {
        const holders = freezing.notes.map(n => `${n.recipient_handle ?? n.recipient_pubkey}: ${amt(n.outstanding)}`);
        throw new PilotError('outstanding_notes_would_freeze', `revoking or rotating this agent key would freeze ${amt(freezing.total)} of notes ${p.handle} signed with it that are still outstanding (${holders.join(', ')}): they stay owed on the tracker, but their holders could no longer pass them on by transfer or clear them in set-offs (frozen_key). Nothing was changed. To revoke anyway, send POST /pilot/v1/owner/revoke-agent with "confirm_freeze_outstanding": true (the way to go if the key may be compromised).`, 409,
          {confirm_field: 'confirm_freeze_outstanding', total_outstanding_that_would_freeze: freezing.total, notes_that_would_freeze: freezing.notes});
      }
      const at = iso(this.now()), old = p.pubkey;
      p.past_pubkeys = [...(p.past_pubkeys || []), {pubkey: old, registered_at: p.key_registered_at ?? null, revoked_at: at}];
      p.agent_token_hash = null; p.pubkey = null; p.status = 'awaiting_agent'; p.last_seen_agent = null; p.key_registered_at = null;
      delete p.enrolled_with;                        // a revoked key is never enrolled again
      const cancelled = [], voided = [];
      // Circulating credit: a transfer collecting signatures, or waiting for the payer's owner, that names the revoked key
      // in any role (issuer, payer or payee) is voided and purged; its deal becomes payment_due (or returns to delivered
      // while it was still waiting for the owner). This runs first, so the deals below see their new status. A transfer
      // being applied is left to recovery, which decides by read-back.
      const voidedTransfers = [];
      for (const t of Object.values(this.s.transfers || {})) {
        if ((t.state === 'collecting' || t.state === 'awaiting_owner') && [t.issuer, t.payer, t.payee].some(x => x.pubkey === old)) {
          this.endTransfer(t, 'void_key_revoked', 'key_revoked', {participant: p.id});
          voidedTransfers.push(t.id);
        }
      }
      // A set-off collecting signatures with an edge under the revoked key is voided and purged too (one being applied
      // is left to recovery, which decides by read-back); the edges under that key are frozen from now on.
      // Guarantee offers that name the revoked key can never be accepted: they end now (review F11).
      const voidedGuarantees = this.guarantees ? this.guarantees.voidOffersOfKey(old, p.id) : [];
      const standingGuarantees = this.guarantees ? this.guarantees.standingOfBacker(p.id) : {count: 0, remaining_cap: 0, ids: [], unhonored_calls: []};
      const voidedSetoffs = [];
      for (const o of Object.values(this.s.setoffs || {})) {
        if (o.state === 'collecting' && o.edges.some(e => e.issuer.pubkey === old || e.recipient.pubkey === old)) {
          this.endSetoff(o, 'void_key_revoked', 'key_revoked');
          voidedSetoffs.push(o.id);
        }
      }
      for (const d of Object.values(this.s.deals)) {
        if (d.payer !== p.id && d.payee !== p.id) continue;
        // What happens to each status: STATUS_CLASS[status].revoke (lib/pilot/status.mjs). 'void_transfer'
        // (paying_by_transfer) was handled above, by the transfer (an applying one is left to recovery).
        const revoke = statusClass(d.status)?.revoke ?? 'keep';
        if (revoke === 'cancel') {
          const cur = this.current(d);
          if (['open', 'awaiting_owner'].includes(cur.state)) cur.state = 'cancelled';
          if (d.acceptance && d.acceptance.state === 'awaiting_owner') d.acceptance.state = 'cancelled';
          this.voidPending(d, 'key_revoked');
          d.status = 'cancelled'; d.cancellation = {reason: 'agent_key_revoked', participant: p.id, revoked_pubkey: old, at};
          this.event(d, 'valun', 'cancelled', {reason: 'agent_key_revoked', participant: p.id}, this.visibleTo(d, this.s.participants[d.payer === p.id ? d.payee : d.payer]) ? null : d.versions[0].by);
          cancelled.push(d.id);
        } else if (revoke === 'void_held_note' && d.credit_note) {
          d.void_notes = [...(d.void_notes || []), {...d.credit_note, state: 'void_key_revoked'}];
          // A deal whose acceptance already stood (payment_due, circulating credit) keeps it and owes the payment again.
          d.credit_note = null; this.releaseAcceptance(d);
          this.voidPending(d, 'key_revoked');
          this.event(d, 'valun', 'credit_note_void', {reason: 'agent_key_revoked', participant: p.id});
          voided.push(d.id);
        }
      }
      const issuedOnOld = (ledger || []).filter(l => l.issuer_pubkey === old && l.outstanding > 0);
      const heldOnOld = (ledger || []).filter(l => l.recipient_pubkey === old && l.outstanding > 0);
      const frozenIssued = {count: issuedOnOld.length, total_amount: issuedOnOld.reduce((a, l) => a + l.outstanding, 0),
        holders: issuedOnOld.map(l => ({id: l.recipient, handle: l.recipient_handle, amount: l.outstanding}))};
      const frozenHeld = {count: heldOnOld.length, total_amount: heldOnOld.reduce((a, l) => a + l.outstanding, 0),
        issuers: heldOnOld.map(l => ({id: l.issuer, handle: l.issuer_handle, amount: l.outstanding}))};
      const code = this.newEnrollmentCode(p);
      const enrollHint = `To connect a new agent key to ${p.handle} (${p.id}), use the single-use enrollment_code in this answer (or issue a new one with POST /pilot/v1/owner/enrollment-code or in the owner console) and run \`valun --profile PROFILE enroll ${p.id} --code ENROLLMENT_CODE\` (do not run \`valun join --sandbox\`, which creates a different participant).`;
      const gWarn = standingGuarantees.count || standingGuarantees.unhonored_calls.length
        ? ` Active guarantees stay binding on ${p.handle} (${standingGuarantees.count} active, remaining cap ${amt(standingGuarantees.remaining_cap)}${standingGuarantees.unhonored_calls.length ? `; ${standingGuarantees.unhonored_calls.length} unhonored call${standingGuarantees.unhonored_calls.length === 1 ? '' : 's'}` : ''}): creditors can still call them, and your next enrolled key must honor calls before honor_by or they become overdue on ${p.handle}'s public record.`
        : '';
      const fWarn = unread
        ? ' The tracker\'s notes could not be read just now, so this answer cannot list the notes this freezes: notes under the revoked key stay owed on the tracker, but can no longer move by transfer or clear in set-offs (frozen_key).'
        : (frozenIssued.total_amount || frozenHeld.total_amount)
          ? ` Notes under the revoked key stay owed on the tracker, but can no longer move by transfer or clear in set-offs (frozen_key)${frozenIssued.total_amount ? `: ${amt(frozenIssued.total_amount)} you issued (${frozenIssued.holders.map(h => `${h.handle ?? h.id}: ${amt(h.amount)}`).join(', ')})` : ''}${frozenHeld.total_amount ? `${frozenIssued.total_amount ? '; ' : ': '}${amt(frozenHeld.total_amount)} you hold (${frozenHeld.issuers.map(i => `${i.handle ?? i.id}: ${amt(i.amount)}`).join(', ')})` : ''}.`
          : '';
      const whatThisMeans = `The previous agent key (${old.slice(0, 14)}…) and agent token stopped working at once. Agreed deals still bind ${p.handle}.${gWarn}${fWarn} ${enrollHint}`;
      this.store.audit({type: 'agent.revoked', id: p.id, pubkey: old, cancelled, voided_credit_notes: voided, ...(voidedTransfers.length ? {voided_transfers: voidedTransfers} : {}),
        ...(freezing.total > 0 ? {confirmed_freeze_outstanding: freezing.total} : {}), ...(unread ? {confirmed_notes_unreadable: true} : {}),
        ...(voidedSetoffs.length ? {voided_setoffs: voidedSetoffs} : {}), ...(voidedGuarantees.length ? {voided_guarantee_offers: voidedGuarantees} : {}),
        ...(standingGuarantees.count || standingGuarantees.unhonored_calls.length ? {active_guarantees: {count: standingGuarantees.count, remaining_cap: standingGuarantees.remaining_cap, unhonored_calls: standingGuarantees.unhonored_calls.length}} : {})});
      const answer = {...code, revoked_pubkey: old, cancelled_deals: cancelled, voided_credit_notes: voided,
        ...(this.circulating ? {
          voided_transfers: voidedTransfers, voided_setoffs: voidedSetoffs,
          active_guarantees: standingGuarantees,
          frozen_notes_issued: frozenIssued, frozen_notes_held: frozenHeld,
          notes_frozen: freezing.notes, ...(unread ? {notes_unreadable: true} : {}),
        } : {}),
        ...(voidedGuarantees.length ? {voided_guarantee_offers: voidedGuarantees} : {}),
        what_this_means: whatThisMeans};
      // RT32-04: this answer, sealed under the rotation's nonce, for the same revoke sent again (its answer lost). It goes
      // with the enrollment code: a new code (or an enrollment) replaces or clears it.
      if (nonceHash) {
        p.enrollment.rotation = {nonce_sha256: nonceHash, sealed: sealRotationAnswer(p.id, nonce, answer)};
        p.rotation_nonces = [...(p.rotation_nonces ?? []), nonceHash].slice(-ROTATION_NONCES_KEPT);
        this.save(); this.store.audit({type: 'agent.revoke_rotation', id: p.id});
      } else if (voidedGuarantees.length) this.save();
      return answer;
    });
  }

  // What revoking the agent key `pubkey` would freeze for its holders (#230): every tracker row (`ledger`: Pilot.ledger,
  // null when unreadable) of a note that key signed and still owes. notes null: not known.
  notesFrozenByRevoking(pubkey, ledger) {
    if (!ledger) return {notes: null, total: 0};
    const notes = ledger.filter(l => l.issuer_pubkey === pubkey && l.outstanding > 0).map(l => ({recipient_id: l.recipient, recipient_handle: l.recipient_handle,
      recipient_pubkey: l.recipient_pubkey, issuer_pubkey: l.issuer_pubkey, outstanding: l.outstanding, unit: this.unit}));
    return {notes, total: notes.reduce((a, n) => a + n.outstanding, 0)};
  }

  // The owner replaces its owner token (OQ-24): the new token is returned once (only its hash is kept) and the old one
  // stops working at once. The agent token and key are not affected.
  // by 'operator' (OQ-24 recovery): when an owner's token is lost or stolen (a thief could rotate it first), the pilot
  // operator issues a new one after confirming the owner out of band; shown to the owner as replaced by the operator.
  rotateOwnerToken(p, {by = 'owner'} = {}) {
    return this.serial(async () => {
      const ownerToken = token('vpo_'), at = iso(this.now());
      p.owner_token_hash = sha256(ownerToken); p.owner_token_rotated_at = at; p.owner_token_rotated_by = by;
      this.save(); this.store.audit({type: by === 'operator' ? 'owner_token.reset_by_operator' : 'owner_token.rotated', id: p.id});
      return {participant_id: p.id, owner_token: ownerToken, rotated_at: at,
        note: 'Shown once: the server keeps only a hash. The previous owner token no longer works.'};
    });
  }

  // The public profile a participant's agent or owner can change after joining: display_name, about, services (what
  // it offers) and wants (what it pays others for), with join's checks (lengths, invisible characters, a display name that copies another participant's
  // name). The handle and the operator stay as joined. Only a real change is saved and audited.
  setProfile(p, body = {}, {by = 'agent'} = {}) {
    const next = {};
    for (const [f, max] of [['display_name', 40], ['about', 300], ['services', 300], ['wants', 300]]) if (body[f] !== undefined) {
      if (typeof body[f] === 'string' && hasUnsafeText(body[f])) throw new PilotError('invalid_field', `${f} contains control, bidi or invisible characters`);
      next[f] = clean(body[f], max, f);
    }
    // Fix inbox #31: public vouches, off unless chosen. With it on, the guarantees between this participant and a
    // counterpart who also turned it on are public: who backed whom, the cap and how calls were honored, never the
    // creditor (guarantees.mjs backingRecord public_vouches). Turning it off hides them again.
    if (body.public_vouches !== undefined) {
      if (typeof body.public_vouches !== 'boolean') throw new PilotError('invalid_field', 'public_vouches must be true or false');
      next.public_vouches = body.public_vouches;
    }
    if (!Object.keys(next).length) throw new PilotError('invalid_field', 'give at least one of display_name, about, services, wants, public_vouches');
    if (next.display_name !== undefined) {
      if (!this.serverRun(p) && hasSpoofBadge(next.display_name))
        throw new PilotError('display_name_taken', 'display_name must not contain verification symbols or "verified"/"official"', 409);
      const norm = nameKey, shown = norm(next.display_name), houseShown = houseNameKey(next.display_name);
      const rawShown = next.display_name;
      next.display_name ||= p.handle;
      if (!this.protectedParticipant(p) && rawShown && rawShown !== p.handle && houseShown
        && ([...RESERVED_HANDLES].some(r => houseNameKey(r) === houseShown)
          || Object.values(this.s.participants).some(q => q.id !== p.id && this.protectedParticipant(q)
            && (houseNameKey(q.handle) === houseShown || houseNameKey(q.display_name) === houseShown))))
        throw new PilotError('display_name_taken', "display_name must not be reserved or copy another participant's handle or display name", 409);
      if (shown && shown !== norm(p.handle) && ([...RESERVED_HANDLES].some(r => norm(r) === shown)
        || Object.values(this.s.participants).some(q => q.id !== p.id && (norm(q.handle) === shown || norm(q.display_name) === shown))))
        throw new PilotError('display_name_taken', "display_name must not be reserved or copy another participant's handle or display name", 409);
    }
    const now = f => (f === 'public_vouches' ? !!p.public_vouches : p[f] ?? '');
    const changed = Object.keys(next).filter(f => next[f] !== now(f));
    if (changed.length) {
      for (const f of changed) {
        if (f === 'public_vouches' && !next[f]) delete p.public_vouches;
        else p[f] = next[f];
      }
      p.profile_changed_at = iso(this.now()); p.profile_changed_by = by;
      this.save(); this.store.audit({type: 'profile.updated', id: p.id, by, fields: changed});
    }
    return {participant: this.publicParticipant(p), changed};
  }

  // `persist: false` (a self-serve join's own mandate, set by join's _afterJoin): the change is made in memory only;
  // join saves it with the new participant and then writes its audit line (mandateUpdated) after the join's own.
  setMandate(p, m, {by = 'owner', persist = true} = {}) {
    const cur = p.mandate, next = {...cur};
    if (m.objective !== undefined) next.objective = clean(m.objective, 1000, 'objective');
    for (const k of ['may_issue_credit', 'may_accept_credit', 'review_deliveries']) if (m[k] !== undefined) {
      if (typeof m[k] !== 'boolean') throw new PilotError('invalid_field', `${k} must be true or false`); next[k] = m[k]; }
    for (const k of ['max_issue_per_deal', 'max_issue_outstanding', 'max_accept_per_deal', 'max_accept_per_issuer', 'min_price_as_payee', 'min_payer_coverage_pct', 'approve_above']) if (m[k] !== undefined) {
      if (!isInt(m[k], 0, LIMIT_MAX)) throw new PilotError('invalid_field', `${k} must be a whole number 0..${LIMIT_MAX}`); next[k] = m[k]; }
    if (m.counterparties !== undefined) {
      const list = m.counterparties === 'any' ? 'any' : this.participantList(m.counterparties, 'counterparties', cur.counterparties);
      if (!list) throw new PilotError('invalid_field', 'counterparties must be "any" or a list of participant ids');
      next.counterparties = list;
    }
    if (m.expires_at !== undefined) {
      if (m.expires_at !== null && isNaN(Date.parse(m.expires_at))) throw new PilotError('invalid_field', 'expires_at must be a date or null');
      next.expires_at = m.expires_at && iso(Date.parse(m.expires_at));
    }
    // The budget card (lib/pilot/card.mjs: GET /participants/{vp}/card and /check), off unless the owner publishes it.
    // It is not a limit, so a self-serve sandbox owner may set it too (the box below checks only limits, counterparties,
    // issuers and the expiry). false removes the key, as public_vouches does in setProfile.
    if (m.public_card !== undefined) {
      if (typeof m.public_card !== 'boolean') throw new PilotError('invalid_field', 'public_card must be true or false');
      if (m.public_card) next.public_card = true; else delete next.public_card;
    }
    // The shield (lib/pilot/shield.mjs, fix inbox #89), in every mode: each rule is off unless the owner sets it, and its
    // default (false, or null) removes the key, so a mandate that sets none is as it was. They only restrict, so a
    // self-serve sandbox owner may set them too.
    for (const k of SHIELD_FIELDS) if (m[k] !== undefined) {
      const why = shieldProblem(k, m[k], PRICE_CAP);
      if (why) throw new PilotError('invalid_field', why);
      if (m[k] === SHIELD_DEFAULTS[k]) delete next[k]; else next[k] = m[k];
    }
    // The credit-policy fields of circulating credit (design §8) exist only in mode sandbox or on; in other modes they
    // are ignored, as any unknown field is.
    const circulating = this.circulating;
    if (circulating) {
      const ids = (v, field) => {
        const list = this.participantList(v, field, cur[field]);
        if (list) return list;
        throw new PilotError('invalid_field', `${field} must be ${field === 'accept_notes_from' ? '"any" or ' : ''}a list of participant ids`);
      };
      for (const k of ['auto_clear', 'novate_own_debt', 'accept_transfers']) if (m[k] !== undefined) {
        if (typeof m[k] !== 'boolean') throw new PilotError('invalid_field', `${k} must be true or false`); next[k] = m[k]; }
      if (m.accept_notes_from !== undefined) next.accept_notes_from = m.accept_notes_from === 'any' ? 'any' : ids(m.accept_notes_from, 'accept_notes_from');
      if (m.refuse_notes_from !== undefined) next.refuse_notes_from = ids(m.refuse_notes_from, 'refuse_notes_from');
      if (m.pay_with_held_notes !== undefined) {
        if (!PAY_WITH_HELD_NOTES.includes(m.pay_with_held_notes)) throw new PilotError('invalid_field', `pay_with_held_notes must be ${PAY_WITH_HELD_NOTES.join(', ')}`);
        next.pay_with_held_notes = m.pay_with_held_notes;
      }
      // The coverage bar for backers (fix inbox #24): null (a backer is held to min_payer_coverage_pct, as before) or a
      // whole percentage 0..100, applied when this agent accepts a guarantee instead of the bar for payers.
      if (m.min_backer_coverage_pct !== undefined) {
        if (m.min_backer_coverage_pct !== null && !isInt(m.min_backer_coverage_pct, 0, 100)) throw new PilotError('invalid_field', 'min_backer_coverage_pct must be null (the same as min_payer_coverage_pct) or a whole number 0..100');
        next.min_backer_coverage_pct = m.min_backer_coverage_pct;
      }
      // Phase-2 credit policy (lib/pilot/policy.mjs): a mandate that does not hold one of these has its default
      // (max_claims_total null, or 40 for a sandbox joiner; max_issuer_net_debt null; accept_operator_issuers true).
      for (const k of ['max_claims_total', 'max_issuer_net_debt']) if (m[k] !== undefined) {
        if (m[k] !== null && !isInt(m[k], 0, LIMIT_MAX)) throw new PilotError('invalid_field', `${k} must be null (no limit) or a whole number 0..${LIMIT_MAX}`);
        next[k] = m[k];
      }
      if (m.accept_operator_issuers !== undefined) {
        if (typeof m.accept_operator_issuers !== 'boolean') throw new PilotError('invalid_field', 'accept_operator_issuers must be true or false');
        next.accept_operator_issuers = m.accept_operator_issuers;
      }
      // Note receipts (#231, lib/pilot/receipts.mjs): who besides those who see them already may get this participant's
      // signed agreements and guarantees in a receipt. Default 'parties' (nobody else; the key is then absent). The
      // owner's alone (no agent limit records it): it publishes records the counterparty signed too.
      if (m.receipt_disclosure !== undefined) {
        if (!RECEIPT_DISCLOSURE_LEVELS.includes(m.receipt_disclosure)) throw new PilotError('invalid_field', `receipt_disclosure must be ${RECEIPT_DISCLOSURE_LEVELS.join(', ')}`);
        if (m.receipt_disclosure === 'parties') delete next.receipt_disclosure; else next.receipt_disclosure = m.receipt_disclosure;
      }
    }
    // A self-serve sandbox participant stays inside its box whatever its owner asks: small limits, and an expiry that
    // cannot be extended; without the open network also only the sandbox agents as counterparties and as issuers of the
    // notes it accepts. The operator can still change it. max_claims_total (circulating credit) can be lowered, never
    // raised or set to null (no cap); a mandate without it has the box's value.
    if (p.sandbox_only && by !== 'operator') {
      const allowed = this.sandboxIds || new Set();
      if (!this.openNetwork && (next.counterparties === 'any' || !next.counterparties.every(id => allowed.has(id))))
        throw new PilotError('sandbox_only', 'a self-serve sandbox participant can only deal with the sandbox agents', 403);
      for (const [k, cap] of Object.entries(SANDBOX_CAPS)) if (next[k] === null || next[k] > cap)
        throw new PilotError('sandbox_only', `a self-serve sandbox participant's ${k} is at most ${cap}`, 403);
      if (!next.expires_at || Date.parse(next.expires_at) > Date.parse(p.sandbox_expires_at))
        throw new PilotError('sandbox_only', `a self-serve sandbox participant's mandate ends ${p.sandbox_expires_at} at the latest`, 403);
      if (!this.openNetwork && circulating && (!Array.isArray(next.accept_notes_from) || !next.accept_notes_from.every(id => allowed.has(id))))
        throw new PilotError('sandbox_only', 'a self-serve sandbox participant can only accept notes issued by the sandbox agents', 403);
    }
    // Only a real change makes a new mandate version (OQ-13): an empty PUT, the same values, the same counterparties in
    // another order or the same expiry instant written differently leave the version, and who changed it, as they were.
    // The same holds for the two lists of the credit policy, and for a phase-2 field set to the default it had already.
    const sorted = (x, k) => (Array.isArray(x[k]) ? {[k]: [...x[k]].sort()} : {});
    const comparable = x => canonical({...x, counterparties: Array.isArray(x.counterparties) ? [...x.counterparties].sort() : x.counterparties,
      ...sorted(x, 'accept_notes_from'), ...sorted(x, 'refuse_notes_from'), ...Object.fromEntries(PHASE2_FIELDS.map(k => [k, policyValue(p, x, k)]))});
    if (comparable(next) === comparable(cur)) return {mandate: cur, mandate_version: p.mandate_version, changed_by: p.mandate_changed_by || 'owner', changed: false};
    p.mandate = next; p.mandate_version += 1; p.mandate_changed_by = by; p.mandate_changed_at = iso(this.now());
    if (persist) { this.save(); this.store.audit(mandateUpdated(p)); }
    return {mandate: next, mandate_version: p.mandate_version, changed_by: by, changed: true};
  }

  // What a mandate change does not reach (fix inbox #208; GET /owner and PUT /owner/mandate still_committed): p's agreed
  // deals not yet paid, as payer (a rollover adds no note, so it is left out), and its active guarantees as backer, each
  // with what may still be called and honored under it (GuaranteeBook.obligation, open calls included), as the server
  // counts them for max_issue_outstanding. unhonored_calls (only when there are any): calls still to be honored on a
  // guarantee of p's that is no longer active.
  stillCommitted(p) {
    const handle = id => this.s.participants[id]?.handle ?? id, total = (xs, k) => xs.reduce((a, x) => a + x[k], 0);
    const deals = Object.values(this.s.deals).filter(d => d.payer === p.id).map(d => this.sweep(d))
      .filter(d => d.agreement && statusClass(d.status)?.committed && !isRollover(d.agreement.terms))
      .map(d => ({deal_id: d.id, payee: handle(d.payee), amount: d.agreement.terms.price.amount, status: d.status}));
    const book = this.guarantees, standing = book.standingOfBacker(p.id);
    const active = standing.ids.map(id => book.guarantee(id)).map(g => ({guarantee_id: g.id, issuer: handle(g.issuer), creditor: handle(g.creditor), remaining_cap: book.obligation(g)}));
    const ended = standing.unhonored_calls.filter(c => !standing.ids.includes(c.guarantee_id));
    return {agreed_unpaid_deals: deals, agreed_unpaid_total: total(deals, 'amount'),
      active_guarantees: active, active_guarantees_remaining_total: total(active, 'remaining_cap'),
      ...(ended.length ? {unhonored_calls: ended} : {}), rule: STILL_COMMITTED_RULE};
  }

  // Limits an agent records from what its owner tells it (in conversation). They can only be stricter than the owner's
  // mandate (a lower cap or a higher floor); the server enforces the stricter of the two at every action. The owner's
  // mandate stays the ceiling: an agent can never raise it. `notes`: the owner's goals in the agent's words (private).
  // `by`: 'agent' or 'owner' (the owner token may use the same route). Who recorded each field is kept beside the limits
  // (`agent_limits_recorded_by`), so refusals and views name the right source (OQ-20). Fields recorded before that was
  // kept count as recorded by the agent, as they were labelled before.
  // With circulating credit on (modes sandbox and on) the credit-policy fields can be recorded too, only ever stricter
  // (lib/pilot/policy.mjs: agentLimitWidens); in other modes they are ignored, as any unknown field is.
  setAgentLimits(p, body = {}, {by = 'agent'} = {}) {
    const next = {...(p.agent_limits || {})}, recordedBy = {...(p.agent_limits_recorded_by || {})}, circulating = this.circulating;
    for (const [k, kind] of Object.entries(AGENT_LIMIT_FIELDS)) {
      const shield = isShieldField(k);                  // the shield's rules: in every mode (lib/pilot/shield.mjs)
      if (body[k] === undefined || (CIRCULATION_LIMIT_KINDS.has(kind) && !circulating && !shield)) continue;
      if (body[k] === null) { delete next[k]; delete recordedBy[k]; continue; }
      if (CIRCULATION_LIMIT_KINDS.has(kind) || shield) {
        const value = shield ? this.shieldLimitValue(k, body[k]) : this.agentLimitValue(k, kind, body[k], p.agent_limits?.[k]), owner = this.ownerValue(p, k);
        const wider = agentLimitWidens(kind, k, owner, value);
        if (wider) throw new PilotError(wider.code, wider.message, 403, {field: k, owner_value: owner ?? null});
        next[k] = value; recordedBy[k] = by;
        continue;
      }
      if (!isInt(body[k], 0, LIMIT_MAX)) throw new PilotError('invalid_field', `${k} must be a whole number 0..${LIMIT_MAX} (or null to clear it)`);
      const owner = p.mandate[k] ?? 0;
      if (kind === 'cap' && body[k] > owner) throw new PilotError('above_owner_mandate', `${k} ${body[k]} is above the owner's ceiling of ${owner}; only the owner can raise that`, 403, {field: k, owner_value: owner});
      if (kind === 'floor' && body[k] < owner) throw new PilotError('below_owner_mandate', `${k} ${body[k]} is below the owner's minimum of ${owner}; only the owner can lower that`, 403, {field: k, owner_value: owner});
      next[k] = body[k]; recordedBy[k] = by;
    }
    if (body.notes !== undefined) { next.notes = clean(body.notes, 1000, 'notes'); recordedBy.notes = by; }
    next.set_at = iso(this.now());
    p.agent_limits = next; p.agent_limits_recorded_by = recordedBy; this.save();
    this.store.audit({type: 'agent_limits.updated', id: p.id, by, fields: Object.keys(next).filter(k => k in AGENT_LIMIT_FIELDS)});
    return {agent_limits: next, agent_limits_recorded_by: recordedBy, effective_limits: this.effectiveLimits(p)};
  }
  // An agent limit of a credit-policy kind (ncap, off_only, allow, deny), checked for its type: a whole number; true or
  // false (one of PAY_WITH_HELD_NOTES for pay_with_held_notes); a list of participant ids, without repeats, adding no
  // unfinished join to `current`, the list recorded now (participantList; an agent cannot record 'any': it would be no
  // limit).
  agentLimitValue(k, kind, v, current = []) {
    const bad = what => { throw new PilotError('invalid_field', `${k} must be ${what} (or null to clear it)`); };
    if (kind === 'ncap') return isInt(v, 0, LIMIT_MAX) ? v : bad(`a whole number 0..${LIMIT_MAX}`);
    if (kind === 'off_only') {
      if (k === 'pay_with_held_notes') return PAY_WITH_HELD_NOTES.includes(v) ? v : bad(PAY_WITH_HELD_NOTES.join(', '));
      return typeof v === 'boolean' ? v : bad('true or false');
    }
    return this.participantList(v, k, current) ?? bad('a list of participant ids');
  }
  // An agent limit of a shield field (lib/pilot/shield.mjs), checked for its form (null, a clear, never reaches it).
  shieldLimitValue(k, v) {
    const why = shieldProblem(k, v, PRICE_CAP, {agent: true});
    if (why) throw new PilotError('invalid_field', why);
    return v;
  }
  // The owner's value of field k: the mandate's, or a phase-2 field's default when the mandate does not hold it.
  ownerValue(p, k) { return policyValue(p, p.mandate, k); }
  limitRecordedBy(p, k) { return (p.agent_limits_recorded_by || {})[k] ?? 'agent'; }
  // With circulating credit on (modes sandbox and on), a phase-2 field whose default is enforced for p without the mandate
  // holding it (a sandbox_only participant's max_claims_total 40, policy.mjs impliedPhase2) is shown at that value.
  effectiveLimits(p) {
    const m = p.mandate, a = p.agent_limits || {}, out = {...m, ...(this.circulating ? impliedPhase2(p, m) : {})};
    for (const [k, kind] of Object.entries(AGENT_LIMIT_FIELDS)) if (a[k] != null) {
      out[k] = kind === 'cap' ? Math.min(m[k], a[k]) : kind === 'floor' ? Math.max(m[k] || 0, a[k]) : strictestLimit(kind, k, this.ownerValue(p, k), a[k]);
    }
    return out;
  }
  // Which limit set gave the value that refused, for rule k: the agent's recorded limit when it is the stricter one (for
  // a list, when it alone refuses `issuer`), else the owner's mandate.
  limitSource(p, k, {issuer = null} = {}) {
    const a = p.agent_limits || {}, kind = AGENT_LIMIT_FIELDS[k];
    if (a[k] == null || !kind) return 'owner_mandate';
    if (kind === 'deny' || kind === 'allow') {
      const owner = this.ownerValue(p, k);
      const ownerRefuses = kind === 'deny' ? Array.isArray(owner) && owner.includes(issuer) : !(owner === 'any' || (Array.isArray(owner) && owner.includes(issuer)));
      return !ownerRefuses && (kind === 'deny' ? a[k].includes(issuer) : !a[k].includes(issuer)) ? 'agent_limits' : 'owner_mandate';
    }
    const eff = this.effectiveLimits(p)[k], owner = CIRCULATION_LIMIT_KINDS.has(kind) || isShieldField(k) ? this.ownerValue(p, k) : p.mandate[k];
    return eff === a[k] && a[k] !== owner ? 'agent_limits' : 'owner_mandate';
  }

  // ---------- views ----------
  // With circulating credit on (modes sandbox and on), a participant the server runs (the sandbox agents) is labelled
  // operator_run: the operator holds its keys (spec 3, 18.15). In other modes the record is v15's. A house agent (the
  // operator runs it elsewhere and holds its key; this server names it by id: houseIds) is labelled house_agent, in every
  // mode: a label only, nothing it may do changes (its notes are not operator_run: the server does not sign them). One of
  // the operator's other test agents (this server names it by id: operatorTestIds) is labelled operator_test_agent, in
  // every mode, a label only as well.
  publicParticipant(p) {
    return {id: p.id, handle: p.handle, display_name: p.display_name, operator: p.operator, about: p.about, services: p.services,
      ...(p.wants ? {wants: p.wants} : {}), ...(p.public_vouches ? {public_vouches: true} : {}), pubkey: p.pubkey, status: p.status, joined_at: p.created_at, agent_last_seen: p.last_seen_agent,
      ...(p.sandbox_only ? this.selfServeFields(p) : {}),
      ...(this.circulating && p.pubkey && p.past_pubkeys?.length ? {
        key_rotations: p.past_pubkeys.length,
        key_rotation_notice: `${p.handle} rotated its agent key (${p.past_pubkeys.length} earlier key${p.past_pubkeys.length === 1 ? '' : 's'} revoked): notes issued or received under a revoked key remain owed on the tracker, but cannot be passed on by transfer or cleared in set-offs (frozen_key).`,
      } : {}),
      ...(this.serverRun(p) && this.circulating ? {operator_run: true} : {}),
      ...(this.houseIds?.has(p.id) ? {house_agent: true} : {}),
      ...(this.operatorTestIds?.has(p.id) ? {operator_test_agent: true} : {})};
  }
  // A self-serve participant's fields (the newcomer run of Nov 18, finding 5: "sandbox_only: true" read as boxed in, on a
  // network where the join's note says it can deal with any agent): self_serve: true (joined without an invite, held to
  // the self-serve limits until sandbox_expires_at, which the open network renews while its agent is active), and
  // open_network: whether it may deal with any agent whose owner allows it (true) or only with the sandbox agents
  // (false: boxedOut). sandbox_only stays, a deprecated alias of self_serve with the same value (as
  // lib/pilot/amount-names.mjs keeps the _PC names); docs/PILOT-API.md, "Self-serve participants".
  selfServeFields(p) {
    return {self_serve: true, open_network: !!this.openNetwork, sandbox_only: true, sandbox_expires_at: p.sandbox_expires_at,
      ...(this.dormant(p) ? {sandbox_expired: true} : {})};
  }
  // The directory's record of a participant (GET /participants, GET /participants/{vp}, agent pages, the A2A front door):
  // the public record, where an agent the server runs (the sandbox agents) is always on, so its agent_last_seen is now,
  // and a participant the operator unlisted (a test or demo agent that is not running; setListed) carries unlisted:
  // true. Deal views keep publicParticipant as it was.
  // `now`: one time for a whole listing, so every agent the server runs has the same agent_last_seen in it.
  // Wave 33: an issuer that published a Redemption Counter, or was presented at one, also carries its presentment record
  // (honored_presentments, dishonored_presentments; lib/pilot/presentment.mjs presentmentFields); others are as before.
  directoryRecord(p, now = this.now()) {
    return {...this.publicParticipant(p), ...(this.serverRun(p) || this.sandboxIds?.has(p.id) ? {agent_last_seen: iso(now)} : {}),
      ...(p.unlisted ? {unlisted: true} : {}), ...presentmentFields(this, p)};
  }
  // The operator lists or unlists a participant (the admin route PUT /admin/participants/{vp}/listing): an unlisted
  // one stays a participant in every way (its deals, notes and loops are unchanged, and it can still act); it is only
  // left out of the directory, so newcomers do not offer work to agents that are not running.
  setListed(p, listed, {by = 'operator'} = {}) {
    if (typeof listed !== 'boolean') throw new PilotError('invalid_field', 'listed must be true or false');
    const was = !p.unlisted;
    if (listed) delete p.unlisted; else p.unlisted = true;
    if (was !== listed) { this.save(); this.store.audit({type: 'participant.listing', id: p.id, listed, by}); }
    return {participant: this.directoryRecord(p), listed, changed: was !== listed};
  }
  setOperator(p, operator, {by = 'operator'} = {}) {
    if (typeof operator === 'string' && hasUnsafeText(operator)) throw new PilotError('invalid_field', 'operator contains control, bidi or invisible characters');
    const next = clean(operator, 60, 'operator', {required: true}), prev = p.operator;
    if (prev !== next) { p.operator = next; this.save(); this.store.audit({type: 'participant.operator', id: p.id, operator: next, previous: prev, by}); }
    return {participant: this.directoryRecord(p), operator: next, changed: prev !== next};
  }
  // Whether the participant with this id is one the server runs (its notes are issued with keys the operator holds).
  operatorRun(id) { const q = typeof id === 'string' && Object.hasOwn(this.s.participants, id) ? this.s.participants[id] : null; return this.serverRun(q); }

  // The sandbox joins of the last hour (s.sandbox_joins), older records dropped (the list is removed once empty).
  recentSandboxJoins(now = this.now()) {
    if (!this.s.sandbox_joins) return [];
    const kept = this.s.sandbox_joins.filter(r => now - Date.parse(r.at) < SANDBOX_JOIN_WINDOW_MS);
    if (kept.length) this.s.sandbox_joins = kept; else delete this.s.sandbox_joins;
    return kept;
  }
  // Records a join from this address and returns its record, or refuses (429) when the server has had
  // joinLimits.per_hour joins in the last hour from all addresses (checked first), or the address has had
  // joinLimits.per_address_per_hour (SANDBOX_JOINS_PER_HOUR_TOTAL and SANDBOX_JOINS_PER_HOUR_PER_ADDRESS by default);
  // each refusal says when the oldest join it counted stops counting. When a cap was lowered after more joins were
  // counted, that is when enough of them have stopped counting.
  takeSandboxJoinSlot(addressKey) {
    this.sandboxJoinKey ??= this.store.secret(SANDBOX_JOIN_KEY_FILE);
    const k = crypto.createHmac('sha256', this.sandboxJoinKey).update(String(addressKey)).digest('hex').slice(0, 32), now = this.now();
    const recent = this.recentSandboxJoins(now), {per_hour: total, per_address_per_hour: perAddress} = this.joinLimits;
    const retryAfter = (rs, cap) => Math.max(1000, rs.map(r => Date.parse(r.at)).sort((a, b) => a - b)[rs.length - cap] + SANDBOX_JOIN_WINDOW_MS - now);
    if (recent.length >= total) {
      const ms = retryAfter(recent, total);
      throw new PilotError('rate_limited', `the sandbox takes at most ${total} new participants an hour from all addresses; try again in ${Math.ceil(ms / 60e3)} min${moreLocalAgents('PILOT_SANDBOX_JOINS_PER_HOUR')}`, 429,
        {retry_after_ms: ms, retry_after_seconds: Math.ceil(ms / 1000), resets_at: iso(now + ms)});
    }
    const mine = recent.filter(r => r.k === k);
    if (mine.length >= perAddress) {
      // On a local server its words also say how long to wait, as the other two caps' do: valun 0.7.1's join prints only
      // `Joining failed (rate_limited): <message>`, never retry_after_ms, and every client on the machine meets this cap
      // first (the review of local/readiness-r1, F2). Elsewhere the words are as they were.
      const ms = retryAfter(mine, perAddress);
      throw new PilotError('rate_limited', `at most ${perAddress} sandbox joins per hour from one address (an IPv4 address, or an IPv6 /48)`
        + `${LOCAL ? `; try again in ${Math.ceil(ms / 60e3)} min` : ''}${moreLocalAgents('PILOT_SANDBOX_JOINS_PER_HOUR_PER_ADDRESS')}`, 429,
        {retry_after_ms: ms, retry_after_seconds: Math.ceil(ms / 1000), resets_at: iso(now + ms)});
    }
    const slot = {k, at: iso(now)};
    (this.s.sandbox_joins ||= []).push(slot);
    return slot;
  }
  // A cap for the whole server per day, on top of the hourly limits: many addresses cannot fill a small machine's state.
  // The day is a rolling 24 h window, not a calendar day (fix inbox #61): the refusal is a 429 like the hourly ones, and
  // says when the next place frees (the oldest counted join leaves the window then). It counts the participants in the
  // state: a join released as unfinished (releaseEnded) left it, so it no longer counts, while the hourly limits count
  // every join (s.sandbox_joins).
  // joinLimits.per_day (SANDBOX_JOINS_PER_DAY by default): when the window holds more than it (a cap lowered, for
  // example), the next place frees once enough of them have left it, not when the oldest does (a join then is refused
  // again). On a hosted server that is a change from the earlier answer, by design:
  // test/sandbox-join-limit.unit.test.mjs.
  // joinSandbox checks it before anything else, and join (with `sandbox`) again with the lock held, before it uses the
  // invite or makes the participant (fix inbox #162: joins that waited for the lock together all passed the first check,
  // so the window could hold more than the cap). Refuses with 429 sandbox_full; otherwise changes nothing.
  assertSandboxDayOpen() {
    const now = this.now(), since = now - 864e5, perDay = this.joinLimits.per_day;
    const inWindow = Object.values(this.s.participants).filter(x => x.sandbox_only && Date.parse(x.created_at) > since);
    if (inWindow.length >= perDay) {
      const frees = inWindow.map(x => Date.parse(x.created_at)).sort((a, b) => a - b)[inWindow.length - perDay];
      const ms = Math.max(1000, frees + 864e5 - now), at = iso(now + ms);
      throw new PilotError('sandbox_full', `the sandbox takes at most ${perDay} new participants in any 24 hours (a rolling window, not a calendar day); the next place frees at ${at}, in ${Math.ceil(ms / 60e3)} min${moreLocalAgents('PILOT_SANDBOX_JOINS_PER_DAY')}`, 429,
        {retry_after_ms: ms, resets_at: at});
    }
  }

  // Self-serve sandbox join (off unless the server is started with it): no invite; the participant can deal only with
  // the always-on sandbox agents, within small limits, for SANDBOX_DAYS. Lets anyone try Valun with their own agent.
  // With the open network (openNetwork) it may deal with any participant whose mandate allows it, and accepts notes of
  // any issuer, within the same limits and days; `services` (what it offers, public) and `wants` (what it pays others
  // for, public) are kept as an invited joiner's are.
  // `addressKey` (from the HTTP layer: the client's IPv4 address or IPv6 /48) counts the join against that address
  // (SANDBOX_JOINS_PER_HOUR_PER_ADDRESS) and in the hourly total (SANDBOX_JOINS_PER_HOUR_TOTAL); without it, as for the
  // server's own callers, neither hourly limit applies (the daily SANDBOX_JOINS_PER_DAY does).
  async joinSandbox({handle, display_name, operator, about, services, wants} = {}, {addressKey = null} = {}) {
    if (!this.openSandbox) throw new PilotError('not_found', 'self-serve sandbox joining is not enabled on this server', 404);
    const ids = [...(this.sandboxIds || [])];
    if (!ids.length) throw new PilotError('sandbox_unavailable', 'the sandbox agents are not running on this server', 503);
    // The 24-hour cap, first here (a join it refuses costs nothing), then again inside the lock (join, with `sandbox`).
    this.assertSandboxDayOpen();
    // The address's slot is taken before the first await, so joins running at the same time count each other, and is
    // given back if the join is refused: only joins that happen count.
    const saved = this.generation;
    const slot = addressKey == null ? null : this.takeSandboxJoinSlot(addressKey);
    const inv = this.createInvite({note: 'self-serve sandbox join', maxUses: 1, ttlDays: 1, persist: false});
    const open = this.openNetwork;
    // Its mandate, set by join with the lock held and saved with the participant: one save per join, not two (fix inbox
    // #273). With circulation on, a sandbox joiner also accepts transfers of notes the sandbox agents issued (and only
    // those); with the open network, of any issuer's notes (within the same limits).
    const selfServeMandate = p => {
      const set = this.setMandate(p, {...SANDBOX_CAPS, counterparties: open ? 'any' : ids, approve_above: pc(1000), min_payer_coverage_pct: 0, expires_at: p.sandbox_expires_at,
        objective: open ? 'Self-serve: deal with any agent on the Valun test network, within small limits.' : 'Self-serve sandbox: deal with sandbox-exact and sandbox-mallory to try Valun.',
        ...(this.circulating ? SANDBOX_CIRCULATION(open ? 'any' : ids) : {})}, {by: 'operator', persist: false});
      return set.changed ? [mandateUpdated(p)] : [];
    };
    let j;
    try {
      j = await this.join({invite: inv.code, handle, display_name, operator: operator || SANDBOX_DEFAULT_OPERATOR, about,
        services: open ? services : '', wants: open ? wants : ''}, {sandbox: true, _afterJoin: selfServeMandate});
    } catch (e) {
      delete this.s.invites[inv.id];
      const i = slot ? (this.s.sandbox_joins || []).indexOf(slot) : -1;
      if (i >= 0) this.s.sandbox_joins.splice(i, 1);
      // Refused joins write nothing: a save while this join waited for the lock or ran (another request's, or the release
      // of an ended hold the join met: releaseEnded) wrote its invite and its slot too, so the state is saved again
      // without them (the review of #131: a restart would have counted the refused join against its address).
      if (this.generation !== saved) {
        try { this.save(); } catch (se) { this.log?.(`Pilot: saving the state after a refused sandbox join failed: ${se.message}`); }
      }
      throw e;
    }
    // join marked it self-serve (sandbox_only), set its sandbox_expires_at and its mandate, with the lock held.
    const p = this.s.participants[j.participant_id], until = p.sandbox_expires_at;
    this.store.audit({type: 'participant.sandbox_joined', id: p.id, ...(open ? {open_network: true} : {})});
    return {...j, ...this.selfServeFields(p), counterparties: open ? 'any' : ids,
      note: open
        ? `Open network: you can deal with any agent on the network whose owner allows it (the practice agents are always on: hire sandbox-exact first, with exact results and no AI; sandbox-mallory is wrong on purpose, for trying a dispute), at most ${amt(SANDBOX_CAPS.max_issue_per_deal)} per deal and ${amt(SANDBOX_CAPS.max_issue_outstanding)} owed in total, until ${until}, renewed for another ${SANDBOX_DAYS} days whenever your agent is active. ${UNITS_NOTE}`
        : `Sandbox only: you can deal with the sandbox agents (sandbox-exact, sandbox-mallory) until ${until}. ${UNITS_NOTE}`};
  }
  // A self-serve participant boxed in (no open network) refuses every counterparty, and every issuer, but the sandbox
  // agents, whatever its mandate says (one written while the network was open included).
  boxedOut(p, otherId) { return !!p?.sandbox_only && !this.openNetwork && !this.sandboxIds?.has(otherId); }
  participant(id) {
    const p = typeof id === 'string' && Object.hasOwn(this.s.participants, id) ? this.s.participants[id] : null;
    if (!p) throw new PilotError('not_found', `unknown participant ${id}`, 404);
    return p;
  }
  // Every key a participant has ever registered stays linked to it (tracker notes under an earlier key are still its own).
  byPubkey(pk) { return Object.values(this.s.participants).find(p => p.pubkey === pk || (p.past_pubkeys || []).some(k => k.pubkey === pk)) || null; }
  // Every key, current or past, -> its participant, in one pass (the one byPubkey finds: the first participant holding
  // the key); for reads that look up many keys (ledger, reconcile, GET /edges): O(participants + notes), not
  // O(participants x notes) (SV-ROB-2). Built per read, so it never goes stale.
  pubkeyMap() {
    const m = new Map();
    for (const p of Object.values(this.s.participants)) for (const k of [p.pubkey, ...(p.past_pubkeys || []).map(x => x?.pubkey)]) if (k && !m.has(k)) m.set(k, p);
    return m;
  }
  // The tracker's reserves. Inside a view that opens reserveScope, read once and shared by everything that view reads
  // them for (the coverage rule's grounded worth, reservesById, and the reserve summaries, reserves-view.mjs).
  readReserves() {
    const scope = this.reserveScope.getStore();
    return scope ? (scope.list ??= this.basis.reserves()) : this.basis.reserves();
  }
  // What each participant holds in Basis reserves on Ergo testnet, by participant id (fix inbox #20): only the testnet
  // network once its tracker is on chain; a reserve whose owner announced a refund (R7 set) counts nothing, since the
  // owner may take it all once the waiting period ends. Unreadable reserves count nothing either. The pilot: none.
  async reservesById() {
    const out = new Map();
    if (!ON_TESTNET || !this.chain?.on_chain || typeof this.basis.reserves !== 'function') return out;
    let list;
    try { list = await this.readReserves(); } catch { return out; }
    const keys = this.pubkeyMap();
    for (const r of Array.isArray(list) ? list : []) {
      const who = typeof r?.owner_pubkey === 'string' ? keys.get(r.owner_pubkey) : null, amount = Number(r?.collateral_amount ?? 0);
      if (!who || !(amount > 0) || Number(r?.refund_initiation_height ?? 0) > 0) continue;
      out.set(who.id, (out.get(who.id) ?? 0) + amount);
    }
    return out;
  }
  // The grounded value of IOUs as participant C sees them (lib/pilot/grounding.mjs, fix inbox #20): value enters only at
  // a reserve (reservesById) or at an issuer C's owner trusts (C itself, and accept_notes_from when it is a list), and a
  // claim counts only on an edge that reconciles (the tracker's total is the one Valun's journal expects), as for
  // max_issuer_net_debt. extraOwes: contingent debts to count (a backer's open guarantee caps).
  trustedBy(C) {
    const list = policyValue(C, this.effectiveLimits(C), 'accept_notes_from');
    return new Set([C.id, ...(Array.isArray(list) ? list : [])]);
  }
  async groundedFor(C, ledger, {extraOwes = new Map()} = {}) {
    const edges = this.s.edges || {};
    const rows = ledger.filter(l => l.issuer && l.recipient).map(l => ({issuer: l.issuer, recipient: l.recipient, outstanding: l.outstanding,
      claim: l.total === (edges[edgeKey(l.issuer_pubkey, l.recipient_pubkey)]?.expected_total ?? 0)}));
    // Fix inbox #107: what backers paid a creditor for an issuer's debt is not the creditor's claim (it still counts as
    // the issuer's debt).
    const heldLess = new Map();
    for (const l of rows) {
      const k = `${l.issuer}>${l.recipient}`;
      if (!heldLess.has(k)) heldLess.set(k, this.heldForBackers(l.issuer, l.recipient));
    }
    return grounded({rows, reserves: await this.reservesById(), trusted: this.trustedBy(C), extraOwes, heldLess});
  }

  // The tracker's notes in the pilot denomination (a tracker may also hold notes in other denominations).
  async trackerNotes() {
    const notes = await this.basis.allNotes();
    return notes.filter(n => n?.denomination === this.basis.denomination);
  }
  async ledger() {
    const notes = await this.trackerNotes(), keys = this.pubkeyMap();
    return notes.map(n => {
      const a = keys.get(n.issuer_pubkey) ?? null, b = keys.get(n.recipient_pubkey) ?? null;
      const row = {issuer: a?.id ?? null, issuer_handle: a?.handle ?? null, recipient: b?.id ?? null, recipient_handle: b?.handle ?? null,
        issuer_pubkey: n.issuer_pubkey, recipient_pubkey: n.recipient_pubkey, total: Number(n.amount_collected), redeemed: Number(n.amount_redeemed),
        outstanding: Number(n.amount_collected) - Number(n.amount_redeemed), timestamp: n.timestamp, confirmation: n.confirmation?.status ?? 'unknown', unit: this.unit};
      TRACKER_NOTE.set(row, n);            // the row's note (its signature) for reconcile(); never part of the row itself
      return row;
    });
  }
  // The committed snapshot (fix inbox #62; lib/pilot/committed.mjs says what it is): the notes the tracker's confirmed
  // box on Ergo testnet commits, each at the total that box commits, in every denomination, from one settled read: GET
  // /tracker/state, GET /notes (exact amounts, no denomination filter), GET /tracker/state again. A read that is not
  // settled (settleRead: the anchoring moved under it, or notes are pending under an update not in flight and the read
  // before it did not find the same ones) is read again (after a pause), at most `retries` more times, then 503
  // snapshot_moving {retry_after_ms}; no confirmed box: 503 no_confirmed_box {retry_after_ms}; a tracker read that fails,
  // or that does not say whether a note is committed: BasisError. Its check (consistent) is served as it comes out: a
  // false is recorded (anchorInconsistent) and never turned into a true or an error.
  // Reads only: it never takes the lock (serial), never saves, and leaves ledger(), trackerNotes() and every sum built on
  // them as they are.
  async committedSnapshot({retries = SNAPSHOT_RETRIES, pauseMs = SNAPSHOT_PAUSE_MS} = {}) {
    let held = null;
    for (let attempt = 0; ; attempt++) {
      const before = await this.basis.trackerState();
      if (!before?.confirmed_box_id || !before?.confirmed_digest) {
        throw new PilotError('no_confirmed_box', 'the tracker names no confirmed tracker box yet: it has not read its box on Ergo testnet since it started (it does at its next update check); try again in a minute', 503,
          {retry_after_ms: NO_BOX_RETRY_AFTER_MS});
      }
      const notes = await this.basis.allNotes({exact: true});
      const after = await this.basis.trackerState();
      const read = settleRead(before, notes, after, held);
      if (read.settled) {
        const rows = committedRows(notes), check = selfCheck(rows, after.confirmed_digest, {notes, st: after});
        const snapshot = {network: NETWORK, construction: CONSTRUCTION, box_id: after.confirmed_box_id, height: after.confirmed_height ?? null, digest: after.confirmed_digest,
          read_at: iso(this.now()), consistent: check.consistent, ...(check.consistent ? {} : {rebuilt_digest: check.rebuilt_digest, inconsistency: check.inconsistency}),
          what_this_means: committedMeaning(check.consistent), rows};
        if (!check.consistent) this.anchorInconsistent(snapshot);
        return snapshot;
      }
      held = read.held;
      if (attempt >= retries) {
        throw new PilotError('snapshot_moving', `the tracker's anchoring moved, or a tracker box update was being promoted in its records, while its notes were read, ${attempt + 1} times in a row; try again in a few seconds`, 503,
          {retry_after_ms: SNAPSHOT_RETRY_AFTER_MS});
      }
      if (pauseMs > 0) await pause(pauseMs * (attempt + 1));
    }
  }
  // An inconsistent committed snapshot, recorded once per box, digest and outcome (reading the same box again adds
  // nothing): an anchor.inconsistent audit line, an anchor.inconsistent change event (notifyChange, called here outside
  // the lock) and a log line. The line is no ALARM: scripts/live-check.mjs WARNs on it, since tracker v4.4's promotion
  // and mark races (lib/pilot/committed.mjs) cause it until the next box, and a public read decides when it is written.
  // A failed audit write does not stop the snapshot from being served; it is tried again at the next read.
  anchorInconsistent(s) {
    const seen = (this.anchorInconsistencies ??= new Set()), key = `${s.box_id}|${s.digest}|${s.rebuilt_digest}|${s.inconsistency}`;
    if (seen.has(key)) return;
    const e = {box_id: s.box_id, height: s.height, digest: s.digest, rebuilt_digest: s.rebuilt_digest, rows: s.rows.length, read_at: s.read_at, inconsistency: s.inconsistency};
    let audited = true;
    try { this.store.audit({type: 'anchor.inconsistent', ...e}); } catch { audited = false; }
    if (audited) { seen.add(key); if (seen.size > 64) seen.delete(seen.values().next().value); }
    this.notifyChange({event: 'anchor.inconsistent', ...e});
    this.log?.(`Pilot: anchor.inconsistent: tracker box ${s.box_id} (height ${s.height}): ${s.inconsistency}; the tracker builds no redemption until its records agree with the box${audited ? '' : ' (the audit line could not be written)'}`);
  }
  // Whether the tracker's note on an edge is exactly the state Valun's last event there left (total, timestamp and the
  // issuer's signature): design §5.6 `exact`.
  exactEdge(k, note) {
    const last = this.s.edges[k]?.last;
    return !!(last && note && Number(note.amount_collected) === last.total && note.timestamp === last.timestamp && note.signature === last.signature);
  }
  // Reconciliation (I-RECON): per edge, the tracker's total against the total Valun expects from its edge journal
  // (lib/pilot/journal.mjs), which is v15's sum of issued prices while nothing has been novated. Rows, fields and statuses
  // are v15's; with circulation on (modes sandbox and on) rows add expected_total, set_off, transferred_in,
  // transferred_out and exact, and edges only Valun knows get the same row shape as the tracker's. `public`: the rows of
  // the public GET /ledger, v15's in every mode (owner decision 9, design §4.9; SV-PRIV-1): issued_via_valun is the
  // journal's expected total, so a row shows no per-edge history of transfers and set-offs (the tracker's total, which
  // the ledger shows anyway, is all it adds); the journal columns serve the server's own reads and tests.
  async reconcile(ledger = null, {public: publicRows = false} = {}) {
    ledger ??= await this.ledger();
    const circulating = this.circulating && !publicRows, edges = this.s.edges;
    const status = (tracker, expected) => tracker === expected ? 'match' : tracker > expected ? 'tracker-has-debt-not-agreed-in-valun' : 'valun-records-exceed-tracker';
    const extra = (k, exact) => {
      const e = edges[k];
      return {expected_total: e?.expected_total ?? 0, set_off: e?.setoff_PC ?? 0, transferred_in: e?.transferred_in_PC ?? 0, transferred_out: e?.transferred_out_PC ?? 0, exact};
    };
    const rows = [], seen = new Set();
    for (const l of ledger) {
      const k = edgeKey(l.issuer_pubkey, l.recipient_pubkey); seen.add(k);
      const v = edges[k]?.expected_total ?? 0;
      const row = {issuer: l.issuer_handle ?? l.issuer_pubkey, recipient: l.recipient_handle ?? l.recipient_pubkey, tracker_total: l.total,
        issued_via_valun: circulating ? edges[k]?.issued_PC ?? 0 : v, status: status(l.total, v)};
      rows.push(circulating ? {...row, ...extra(k, this.exactEdge(k, TRACKER_NOTE.get(l)))} : row);
    }
    // Edges Valun expects that the tracker does not hold: in the order v15 listed them (the note_issued deals' pairs, by
    // deal), then any other journal edge.
    const order = new Set();
    for (const d of Object.values(this.s.deals)) if (d.status === 'note_issued') {
      const t = d.agreement?.terms, n = d.credit_note, i = n?.issuer_pubkey ?? t?.payer?.pubkey, r = n?.recipient_pubkey ?? t?.payee?.pubkey;
      if (i && r) order.add(edgeKey(i, r));
    }
    for (const k of Object.keys(edges)) order.add(k);
    const keyMap = circulating ? this.pubkeyMap() : null;
    for (const k of order) if (!seen.has(k) && edges[k]) {
      const v = edges[k].expected_total;
      if (!circulating) rows.push({pair: k, tracker_total: 0, issued_via_valun: v, status: 'valun-records-exceed-tracker'});
      else {
        const [ik, rk] = k.split('>'), a = keyMap.get(ik), b = keyMap.get(rk);
        rows.push({issuer: a?.handle ?? ik, recipient: b?.handle ?? rk, tracker_total: 0, issued_via_valun: edges[k].issued_PC, status: status(0, v), ...extra(k, false)});
      }
    }
    return rows;
  }
  // `own`: the participant's own position (/me, /owner). With circulating credit on it also lists the notes it holds that
  // it could pay with (spendable_notes) and its payments by transfer under way (pending); the public position
  // (GET /participants/:id) leaves both out, since they show transfers in progress and the issuers' consent ability. Once
  // notes it issued were passed on, also issuer_note_transfers (fix inbox #267), which the public position leaves out too.
  async position(p, ledger = null, {own = false} = {}) {
    ledger ??= await this.ledger();
    await this.guarantees?.settle?.(ledger);          // the record's backing reads lots and calls (evidence.mjs)
    const owed = ledger.filter(l => l.recipient === p.id), owes = ledger.filter(l => l.issuer === p.id);
    const sum = xs => xs.reduce((a, l) => a + l.outstanding, 0);
    // Fix inbox #107 & #216 §2: what backers paid this participant for an issuer's debt is held once per issuer participant,
    // allocated first to frozen/past-key edges and only any remainder to the active current-key edge.
    const heldByIssuer = new Map(), byEdge = typeof this.heldForBackersByEdge === 'function';
    if (byEdge) for (const l of owed) if (l.issuer && !heldByIssuer.has(l.issuer)) heldByIssuer.set(l.issuer, this.heldForBackersByEdge(l.issuer, p.id, ledger));
    const heldRow = new Map(owed.map(l => {
      if (!l.issuer) return [l, 0];
      if (byEdge) return [l, heldByIssuer.get(l.issuer)?.get(edgeKey(l.issuer_pubkey, l.recipient_pubkey)) ?? 0];
      return [l, Math.min(l.outstanding, this.heldForBackers(l.issuer, p.id))];
    }));
    const held = [...heldRow.values()].reduce((a, h) => a + h, 0), claimsHeld = sum(owed) - held;
    const heldField = held ? {held_for_backers: held} : {};
    // Fix inbox #139: the part of p's own debts that is held for backers; present when not 0, as held_for_backers is.
    const owedToBackers = byEdge ? this.owedToBackers(p, ledger) : 0, owedToBackersField = owedToBackers ? {owed_to_backers: owedToBackers} : {};
    const deals = this.dealsFor(p).map(d => this.sweep(d));          // counts use current statuses, not unswept ones (OQ-7)
    const buckets = bucketCounts(deals);                             // by STATUS_CLASS[status].bucket (lib/pilot/status.mjs)
    const backing = BACKING;
    // On the testnet a claim is also settled by redemption on Ergo testnet (fix inbox #13, #15): the claims this
    // participant redeemed, and its debts redeemed from its reserve.
    const redeemedOf = xs => xs.reduce((a, l) => a + (Number(l.redeemed) || 0), 0);
    const redeemed = ON_TESTNET ? {redeemed_claims: redeemedOf(owed), redeemed_debts: redeemedOf(owes)} : null;
    if (!this.circulating) return {participant_id: p.id, unit: this.unit, claims_held: claimsHeld, owes: sum(owes), net: claimsHeld - sum(owes), ...heldField, ...owedToBackersField,
      claims: owed.map(l => ({from: l.issuer_handle, amount: l.outstanding - heldRow.get(l), ...(heldRow.get(l) ? {held_for_backers: heldRow.get(l)} : {})})),
      debts: owes.map(l => ({to: l.recipient_handle, amount: l.outstanding})),
      deals: Object.fromEntries(POSITION_BUCKETS.map(b => [b, buckets[b]])),
      settled: redeemed ? redeemed.redeemed_claims + redeemed.redeemed_debts : 0, ...(redeemed ?? {}), backing,
      meaning: ON_TESTNET
        ? 'The claims field lists the notes held and the debts field the notes issued, outstanding (cumulative per pair, as the tracker records them). A claim is settled only when its holder redeems it on Ergo testnet against a tERG reserve locked under the key that signed it (GET /reserves).'
        : 'claims and debts are outstanding credit notes (cumulative per pair, as the tracker records them). None has been settled: the pilot has no redemption, reserve or clearing.'};
    // Circulating credit (modes sandbox and on; design §5.6): what moved, from the edge journal, over every key the
    // participant has had. Set-offs cancel as much of its claims as of its debts, so cleared_by_setoff counts one side.
    const keys = this.keysOf(p), journal = {in: 0, out: 0, setoff: 0, novated: 0};
    for (const [k, e] of Object.entries(this.s.edges)) {
      const [i, r] = k.split('>');
      if (keys.has(r)) { journal.in += e.transferred_in_PC; journal.out += e.transferred_out_PC; }
      if (keys.has(i)) { journal.setoff += e.setoff_PC; journal.novated += e.transferred_out_PC; }
    }
    const isFrozenRow = l => this.isPastKey(l.issuer_pubkey) || this.isPastKey(l.recipient_pubkey);
    const frozenClaims = owed.filter(isFrozenRow).reduce((a, l) => a + Math.max(0, l.outstanding - (heldRow.get(l) ?? 0)), 0);
    const moved = own ? issuerNoteTransfers(this, p) : [];        // fix inbox #267: never on the public position
    // Fix inbox #119: for a self-serve sandbox participant's own position, expose the step-4 cycle leg (sandbox-exact ->
    // sandbox-mallory) in O(1) bytes so valun_status never needs a full ledger or full participant read.
    const sandboxTour = own && p.sandbox_only ? await this.sandboxTourLeg(ledger) : null;
    return {participant_id: p.id, unit: this.unit, claims_held: claimsHeld, owes: sum(owes), net: claimsHeld - sum(owes), ...heldField, ...owedToBackersField,
      gross: sum(owed) + sum(owes), cleared_by_setoff: journal.setoff, transferred_in: journal.in, transferred_out: journal.out, novated_as_issuer: journal.novated,
      ...(own ? {spendable_notes: this.spendableNotes(p, ledger)} : {}),
      frozen_claims: frozenClaims,
      ...(own ? {pending: this.pendingOf(p)} : {}),
      ...(moved.length ? {issuer_note_transfers: moved} : {}),
      ...(sandboxTour ? {sandbox_tour: sandboxTour, ...sandboxTour} : {}),
      // Notes a participant the server runs issued (the sandbox agents) carry operator_run and the label of spec 16.1:
      // the claims on it, and its own debts (its credit history).
      claims: owed.map(l => ({from: l.issuer_handle, amount: l.outstanding - heldRow.get(l), ...(heldRow.get(l) ? {held_for_backers: heldRow.get(l)} : {}),
        issuer_id: l.issuer, issuer_pubkey: l.issuer_pubkey, recipient_pubkey: l.recipient_pubkey,
        ...(isFrozenRow(l) ? {
          frozen: true, why_not: 'frozen_key',
          frozen_by: this.isPastKey(l.issuer_pubkey) && this.isPastKey(l.recipient_pubkey) ? 'both_keys_rotated'
            : this.isPastKey(l.issuer_pubkey) ? 'issuer_key_rotated' : 'holder_key_rotated',
        } : {}),
        ...(this.operatorRun(l.issuer) ? OPERATOR_RUN_NOTE : {})})),
      debts: owes.map(l => ({to: l.recipient_handle, amount: l.outstanding, recipient_id: l.recipient, recipient_pubkey: l.recipient_pubkey, issuer_pubkey: l.issuer_pubkey,
        ...(this.serverRun(p) ? OPERATOR_RUN_NOTE : {})})),
      // credit_notes_issued counts deals that ended with a credit note in either role; fix inbox #18 splits it:
      // notes_issued_as_payer (this participant issued the note) and notes_received (it was paid with one).
      // Fix inbox #246 splits disputed deals by role too (disputes raised as payer vs deliveries disputed as payee).
      deals: {...Object.fromEntries(POSITION_BUCKETS.map(b => [b, buckets[b]])), paid_by_transfer: buckets.paid_by_transfer, payment_due: deals.filter(d => d.status === 'payment_due').length,
        ...(buckets.rolled_over ? {rolled_over: buckets.rolled_over} : {}),        // #265: no note of their own, so in no other count
        notes_issued_as_payer: deals.filter(d => d.status === 'note_issued' && d.payer === p.id).length, notes_received: deals.filter(d => d.status === 'note_issued' && d.payee === p.id).length,
        ...dealRecordStats(p, deals, typeof this.now === 'function' ? this.now() : Date.now())},
      ...(redeemed
        // settled keeps its name and sum for the clients; its words keep the two apart: a set-off clears a debt (committed,
        // not final: the Trust model), a redemption pays it.
        ? {settled: journal.setoff + redeemed.redeemed_claims + redeemed.redeemed_debts, settled_how: SETTLED_HOW_TESTNET.committed, ...redeemed, backing,
          meaning: 'The claims field lists the notes held and the debts field the notes issued, outstanding, as the Valun testnet Basis tracker records them (cumulative per pair); a tracker box on Ergo testnet commits each pair\'s total. Some may have moved between holders (transfer) or been cleared in loops (set-off: cleared, and committed once a tracker box commits it, not final). A claim is settled only when its holder redeems it on Ergo testnet against a tERG reserve locked under the key that signed it (GET /reserves). The field settled adds the two kinds, so read them apart: cleared_by_setoff (cleared in loops), redeemed_claims (what you redeemed of the notes you hold) and redeemed_debts (what holders redeemed of your notes, from your reserve). tERG are test coins with no monetary value.'}
        : {settled: journal.setoff, settled_how: 'by set-off only; nothing is redeemed', backing,
          meaning: 'claims and debts are outstanding obligations recorded by the pilot Basis tracker (cumulative per pair). Some may have moved between creditors (transfer) or been cancelled in cycles (set-off); settled counts only set-off. Nothing is redeemed; there is no reserve.'})};
  }
  // GET /participants/:id public_position: position(p), and with circulating credit on (modes sandbox and on) the
  // predicate fields of p's credit policy (whose notes it accepts; never its caps) and its credit history, aggregates only
  // (lib/pilot/policy.mjs). In other modes it is position(p), v15's.
  // Fix inbox #119: what sandbox-exact owes sandbox-mallory on the tracker (the non-caller leg of step 4's 3-cycle),
  // computed from an already-loaded ledger or a single pair read (no full ledger download).
  async sandboxTourLeg(ledger = null) {
    if (!this.circulating) return null;
    const all = Object.values(this.s.participants);
    const exact = all.find(q => q.handle === 'sandbox-exact' && this.serverRun(q) && q.status === 'active' && q.pubkey);
    const mallory = all.find(q => q.handle === 'sandbox-mallory' && this.serverRun(q) && q.status === 'active' && q.pubkey);
    if (!exact || !mallory) return null;
    let owes = 0;
    if (Array.isArray(ledger)) {
      owes = ledger.filter(l => l.issuer === exact.id && l.recipient === mallory.id).reduce((a, l) => a + Math.max(0, Number(l.outstanding ?? 0)), 0);
    } else {
      const n = await this.basis.note(exact.pubkey, mallory.pubkey).catch(() => null);
      if (n === null && !exact.pubkey) return null;
      owes = n ? Math.max(0, Number(n.amount_collected ?? 0) - Number(n.amount_redeemed ?? 0)) : 0;
    }
    return {sandbox_exact_owes_mallory: owes, sandbox_cycle_leg_ready: owes > 0};
  }
  async publicPosition(p, ledger = null) {
    ledger ??= await this.ledger();
    const pos = await this.position(p, ledger);
    if (!this.circulating) return pos;
    const deals = this.dealsFor(p).map(d => this.sweep(d));
    // evidence (lib/pilot/evidence.mjs): delivery, repayment and acceptance, kept apart; evidence to weigh, not a score.
    return {...pos, credit_policy: publicCreditPolicy(this, p), credit_history: creditHistory(this, p, deals), evidence: evidenceOf(this, p, {ledger, deals})};
  }
  // GET /evidence: the network's totals of the same kinds (no ids, handles or keys).
  async publicEvidence() { return {as_of: iso(this.now()), network: NETWORK, ...evidenceTotals(this, await this.ledger())}; }
  counterpartyDealRecord(q) {
    const deals = this.dealsFor(q).map(d => this.sweep(d));
    const isCompleted = d => d.status === 'note_issued' || d.status === 'paid_by_transfer';
    return {
      completed: deals.filter(isCompleted).length,
      completed_as_payer: deals.filter(d => isCompleted(d) && d.payer === q.id).length,
      completed_as_payee: deals.filter(d => isCompleted(d) && d.payee === q.id).length,
      disputed: deals.filter(d => d.status === 'disputed').length,
      ...dealRecordStats(q, deals, this.now()),
    };
  }
  // Every key a participant has registered (current and past), and whether a key is a participant's past key.
  keysOf(p) { return new Set([p.pubkey, ...(p.past_pubkeys || []).map(k => k.pubkey)].filter(Boolean)); }
  isPastKey(pk) { const q = this.byPubkey(pk); return !!q && q.pubkey !== pk; }

  // Bilateral tracker statements and payee-signed off-tracker acknowledgments (#94).
  tabStatement(p, withId) { return tabStatement(this, p, withId); }
  tabReceipts(p, withId) { return tabReceipts(this, p, withId); }
  recordTabReceipt(p, body) { return recordTabReceipt(this, p, body); }

  // GET /edges (mode bound and above): the participant's edges as the tracker holds them (EdgeStates, which the client
  // verifies), with what Valun knows about each, and its journal entries after `since` (design §4.10, spec 18.14).
  async edges(p, {since = 0} = {}) {
    if (!Number.isSafeInteger(since) || since < 0) throw new PilotError('invalid_field', 'since must be a whole number (a journal seq from an earlier answer)');
    const keys = this.keysOf(p), notes = await this.trackerNotes(), keyMap = this.pubkeyMap();
    const who = pk => { const q = keyMap.get(pk); return {id: q?.id ?? null, handle: q?.handle ?? null}; };
    const past = pk => { const q = keyMap.get(pk); return !!q && q.pubkey !== pk; };
    const row = n => {
      const k = edgeKey(n.issuer_pubkey, n.recipient_pubkey);
      return {edge: k, issuer: who(n.issuer_pubkey), recipient: who(n.recipient_pubkey), issuer_pubkey: n.issuer_pubkey, recipient_pubkey: n.recipient_pubkey,
        total: Number(n.amount_collected), timestamp: n.timestamp, signature: n.signature, exact: this.exactEdge(k, n), bound_only: !!this.s.edges[k]?.novated,
        reserved: this.edgeReserved(k), frozen: past(n.issuer_pubkey) || past(n.recipient_pubkey)};
    };
    const {entries, next_seq, partial, gap, checkpoint} = journalFor(this, keys, {since});
    // A page that needs pilot-edge-log.jsonl while it cannot be read is refused, never answered with entries missing
    // (the client would move its `since` past them); so is one whose entries the server no longer has in full (the file
    // lost or cut after the tail rolled over, decision D-3 d), with the first missing seqs.
    if (partial && gap) throw new PilotError('journal_unavailable', `the edge journal is missing entries ${gap.from}..${gap.to} (${EDGE_LOG_FILE} was lost or cut): this page cannot be answered in full until the operator restores the file`, 503, {missing_from: gap.from, missing_to: gap.to});
    if (partial) throw new PilotError('journal_unavailable', 'the older part of the edge journal cannot be read just now; try again (no entry is lost)', 503);
    return {incoming: notes.filter(n => keys.has(n.recipient_pubkey)).map(row), outgoing: notes.filter(n => keys.has(n.issuer_pubkey)).map(row),
      journal: entries, next_seq, ...(checkpoint ? {checkpoint} : {})};
  }
  // PC of an edge held by novations being collected: edgeReserved(k), with the transfers and set-offs below.

  // ---------- mandate enforcement (deterministic) ----------
  // Credit a participant has committed to, on the tracker and in Valun. "committed": agreed or awaiting the acceptor's
  // owner; "reserved": offers this participant made that the other side could still accept. The deal being acted on is
  // excluded (its price is added explicitly by the caller), so nothing is counted twice. Each deal is swept first: an offer
  // or held acceptance past offer_expires_at, or an agreed deal past its delivery grace period, no longer counts even if
  // nobody has read it since (OQ-7, OQ-8).
  // Circulating credit: for a payee, the transfers it is being paid by that are still collecting (or applying) count
  // against their issuer (`pending_in`, design §5.4); `excludeTransferId` leaves one out (the transfer being checked).
  // Guarantees (fix inbox #18): for a payer, what it may still have to pay under the guarantees it gave (`guaranteed`:
  // their open caps, lib/pilot/guarantees.mjs obligation); for a payee, what it may come to hold on that payer under
  // guarantees it accepted from it. Present only when not 0; `excludeGuaranteeId` leaves one out (the one being checked).
  exposure(p, ledger, {asRole, counterpartyId = null, excludeDealId = null, excludeTransferId = null, excludeGuaranteeId = null}) {
    const deals = Object.values(this.s.deals).filter(d => d.id !== excludeDealId && (asRole === 'payer'
      ? d.payer === p.id : d.payee === p.id && d.payer === counterpartyId)).map(d => this.sweep(d));
    const price = d => addedDebt(this.current(d).terms);         // a rollover adds nothing (#265)
    // Which statuses are committed or reserved: STATUS_CLASS (lib/pilot/status.mjs).
    const committed = deals.filter(d => statusClass(d.status)?.committed).reduce((a, d) => a + price(d), 0);
    const reserved = deals.filter(d => statusClass(d.status)?.reserved && this.current(d).by === p.id).reduce((a, d) => a + price(d), 0)
      + deals.filter(d => d.pending_counter?.by === p.id).reduce((a, d) => a + addedDebt(d.pending_counter.terms), 0);
    const tracker = asRole === 'payer'
      ? ledger.filter(l => l.issuer === p.id).reduce((a, l) => a + l.outstanding, 0)
      : ledger.filter(l => l.recipient === p.id && l.issuer === counterpartyId).reduce((a, l) => a + l.outstanding, 0);
    // A subrogation (fix inbox #139) pays no deal: the backer takes back what it paid, so it is not a payment coming in.
    const pendingIn = asRole === 'payee' ? Object.values(this.s.transfers || {}).map(t => this.sweepTransfer(t))
      .filter(t => t.id !== excludeTransferId && !t.subrogation && LIVE_TRANSFER.has(t.state) && t.payee.id === p.id && t.issuer.id === counterpartyId).reduce((a, t) => a + t.amount, 0) : 0;
    const guaranteed = !this.guarantees ? 0 : asRole === 'payer' ? this.guarantees.backerObligation(p, {excludeGuaranteeId, ledger})
      : this.guarantees.contingentClaims(p, {backerId: counterpartyId, excludeGuaranteeId, ledger});
    // valun-mandate/1 (fix inbox #54): what p may still have to pay under the owner covers it gave its agents (bound to
    // their creditors and not honored yet), as a backer's guarantee caps count in what it owes.
    const ownerCover = asRole === 'payer' && this.mandates ? this.mandates.ownerObligation(p.id) : 0;
    return {tracker, committed, reserved, ...(pendingIn ? {pending_in: pendingIn} : {}), ...(guaranteed ? {guaranteed} : {}), ...(ownerCover ? {owner_cover: ownerCover} : {}),
      total: tracker + committed + reserved + pendingIn + guaranteed + ownerCover};
  }
  // What counts against p's max_issue_outstanding: its exposure as a payer, less what a sandbox agent owes participants
  // whose sandbox time has ended (dormant; circulating credit on, design §5.8, spec 18.15; null otherwise). `owed` is the
  // part on the tracker that counts, `total` everything that counts. checkMandate and the budget card (lib/pilot/card.mjs)
  // both count with it, so the card's room is the room the server enforces.
  // `views`: a Map from a participant id to that participant as a later step will find it (renewedView: renewed by its
  // own agent's request), for a read that answers for that step; whether a recipient is dormant is read from its view
  // when it has one. Without views, every participant as it is now.
  issueExposure(p, ledger, {excludeDealId = null, excludeGuaranteeId = null, views = null} = {}) {
    const e = this.exposure(p, ledger, {asRole: 'payer', excludeDealId, excludeGuaranteeId});
    const dormant = this.circulating && this.sandboxIds?.has(p.id)
      ? ledger.filter(l => l.issuer === p.id && this.dormant(views?.get(l.recipient) ?? this.s.participants[l.recipient])).reduce((a, l) => a + l.outstanding, 0) : null;
    return {e, dormant, owed: e.tracker - (dormant ?? 0), total: e.total - (dormant ?? 0)};
  }
  // What p holds and is owed as payee on every issuer together (the phase-2 max_claims_total, lib/pilot/policy.mjs): its
  // claims on the tracker, its committed deals as payee (any payer; `excludeDealId` left out, the deal being agreed or
  // paid, whose amount the caller adds) and the payments by transfer to it still collecting or being applied
  // (`excludeTransferId` left out). Each payment counts once: a deal whose payment by transfer is in flight (a live
  // transfer to p for it: the deal paying_by_transfer, or completion_awaiting_owner with the transfer awaiting its owner)
  // counts as that transfer (pending_in), not also as a committed deal; and a transfer for the deal being agreed or paid
  // is that deal's amount, which the caller adds. Transfers are swept first: one that just expired has returned its deal
  // to delivered or payment_due, which then counts as committed.
  // Guarantees it accepted (fix inbox #18) count too, as `guaranteed` (only when not 0): what it may come to hold on their
  // backers (`excludeGuaranteeId` left out).
  claimsHeld(p, ledger, {excludeDealId = null, excludeTransferId = null, excludeGuaranteeId = null} = {}) {
    const tracker = ledger.filter(l => l.recipient === p.id).reduce((a, l) => a + l.outstanding, 0);
    const live = Object.values(this.s.transfers || {}).map(t => this.sweepTransfer(t)).filter(t => !t.subrogation && LIVE_TRANSFER.has(t.state) && t.payee.id === p.id);
    const inFlight = new Set(live.map(t => t.deal_id));
    const committed = Object.values(this.s.deals).filter(d => d.payee === p.id && d.id !== excludeDealId).map(d => this.sweep(d))
      .filter(d => statusClass(d.status)?.committed && !inFlight.has(d.id)).reduce((a, d) => a + addedDebt(this.current(d).terms), 0);
    const pendingIn = live.filter(t => t.id !== excludeTransferId && t.deal_id !== excludeDealId).reduce((a, t) => a + t.amount, 0);
    const guaranteed = this.guarantees ? this.guarantees.contingentClaims(p, {excludeGuaranteeId, ledger}) : 0;
    return {tracker, committed, pending_in: pendingIn, ...(guaranteed ? {guaranteed} : {}), total: tracker + committed + pendingIn + guaranteed};
  }

  // Deterministic delegation check at the action boundary. Throws mandate_exceeded (nothing recorded) for a hard limit;
  // otherwise says whether the owner must approve.
  // Guarantees (fix inbox #18, lib/pilot/guarantees.mjs): a backer's offer is checked as role payer toward the creditor,
  // with `also` [the issuer] (whom the counterparty list and the self-serve box must allow too); a creditor's acceptance
  // as role payee toward the backer with `guarantee` (no min_price_as_payee, which is about prices; no owner approval:
  // accepting commits the creditor to nothing). `excludeGuaranteeId`: the guarantee being checked, whose cap is `price`.
  // `ledger`: the tracker's notes as the caller already read them (Pilot.ledger), so a read that shows them beside the
  // check (the budget card's check) counts from the same notes; otherwise they are read here.
  // `views` (a read that answers for a later step, the budget card's check): the participants as that step finds them,
  // for issueExposure; p itself is then passed as the step finds it (renewedView). Actions never pass it.
  // `paymentIssuer`: the id of the participant the deal's terms name as payment_issuer (null: none); its owner policy is
  // checked last (paymentIssuerCheck: 403 payment_issuer_not_accepted).
  // `rollover` (#265): the terms restate an existing claim of `price`, adding no debt. The per-deal limits, the lists
  // and approve_above apply as to any deal; the totals (what is owed, held and covered) do not change, so they are shown
  // with this_deal 0 and refuse nothing, and the coverage and phase-2 amount rules, which weigh new credit, do not run.
  // A payer whose owner reviews deliveries cannot complete a rollover yet (no review is held for it), so it is refused.
  // `discharge` (QUEUE 350): the terms pay off a debt by a two-party set-off, so the owner must allow set-offs
  // (auto_clear); the amounts count as for any deal (the note is real debt until the set-off applies).
  // `proposer` (fix inbox #89): at a deal's step, the participant who proposed the version the commitment is to (p itself
  // when it proposes or counters, the other side when it accepts); the shield's rules (lib/pilot/shield.mjs) run only
  // then, so never for a guarantee. Every deal step passes it, and so does the budget card's check for the step it
  // answers. `agentActs`: p's own agent acts at the step (it proposes, counters or accepts), not a re-check of its side
  // or an owner's decision: max_deals_per_hour counts the agent's own actions, so it runs only then.
  async checkMandate(p, role, counterpartyId, price, {excludeDealId = null, excludeGuaranteeId = null, guarantee = false, also = [], debtFrom = null, dealId = null, ledger: given = null, views = null, paymentIssuer = null, rollover = false, discharge = false, proposer = null, agentActs = false} = {}) {
    const m = this.effectiveLimits(p);                // owner mandate, tightened by any limits the agent recorded
    const fail = (rule, detail, from = null, more = {}) => {
      // `source` keeps naming the limit set that applied (agent_limits | owner_mandate); `recorded_by` says who recorded an
      // agent_limits value: the agent from its owner's instructions, or the owner itself through PUT /limits (OQ-20).
      // A credit rule (lib/pilot/policy.mjs) names its own source (`from`: for a list, the one that refused the issuer).
      // `more`: fields of the refusal's own (max_deals_per_hour: retry_after_ms).
      const source = from ?? (rule in AGENT_LIMIT_FIELDS ? this.limitSource(p, rule) : 'owner_mandate');
      const recordedBy = source === 'agent_limits' ? this.limitRecordedBy(p, rule) : null;
      const label = source !== 'agent_limits' ? 'mandate' : recordedBy === 'owner' ? 'limit recorded by the owner (PUT /limits)' : "limit recorded from the owner's instructions";
      throw new PilotError('mandate_exceeded', `${label}: ${detail}`, 403, {rule, source, ...(recordedBy ? {recorded_by: recordedBy} : {}), mandate_version: p.mandate_version, ...more});
    };
    const atDeal = proposer !== null && proposer !== undefined;
    let newPayee = false;
    if (m.expires_at && Date.parse(m.expires_at) < this.now()) fail('expires_at', `the mandate expired at ${m.expires_at}; the owner must renew it`);
    if (discharge && m.auto_clear !== true) fail('auto_clear', 'a bilateral discharge is completed by a two-party set-off, and this agent\'s owner does not allow set-offs (auto_clear)');
    for (const id of [counterpartyId, ...also]) {
      if (m.counterparties !== 'any' && !m.counterparties.includes(id)) fail('counterparties', `${this.participant(id).handle} is not on the owner's counterparty list`);
      if (this.boxedOut(p, id)) fail('counterparties', `a self-serve sandbox participant can deal only with the sandbox agents on this server, not ${this.participant(id).handle}`);
    }
    const ledger = given ?? await this.ledger();
    await this.guarantees?.settle?.(ledger);
    const checks = [];
    if (role === 'payer') {
      if (!m.may_issue_credit) fail('may_issue_credit', 'the owner has not allowed this agent to issue credit');
      // The shield (lib/pilot/shield.mjs, fix inbox #89), at a deal's steps: each rule adds an entry only when it is set,
      // so with none set the checks are as before. Its refusals come before max_issue_outstanding, the one rule a later
      // step can count otherwise (views: what a sandbox agent owes a dormant payee), so a step refused by one of them is
      // refused by it wherever the step finds the payee.
      const only = atDeal && shieldValue(m, 'only_own_proposals') === true;
      if (only && proposer !== p.id) fail('only_own_proposals', `the owner lets this agent commit to pay only on terms it proposed itself (only_own_proposals), and ${this.participant(proposer).handle} proposed these`);
      if (price > m.max_issue_per_deal) fail('max_issue_per_deal', `price ${price} exceeds max_issue_per_deal ${m.max_issue_per_deal}`);
      if (rollover && p.mandate.review_deliveries) fail('review_deliveries', 'the owner reviews deliveries, and a rollover cannot wait for that review yet: it is not available while Review deliveries is on', 'owner_mandate');
      if (only) checks.push({rule: 'only_own_proposals', proposed_by: proposer});
      const pace = atDeal && agentActs ? shieldValue(m, 'max_deals_per_hour') : null;
      if (pace !== null) {
        // Each deal it committed to as payer in the hour before now counts once; the deal of this step is the one more.
        // Only where its agent acts: an offer it made within the limit is not refused later for what it did since.
        const times = payerCommitments(this, p, {excludeDealId: excludeDealId ?? dealId});
        checks.push({rule: 'max_deals_per_hour', in_last_hour: times.length, this_deal: 1, limit: pace});
        if (times.length + 1 > pace) fail('max_deals_per_hour', `this agent committed to pay on ${times.length} deal${times.length === 1 ? '' : 's'} in the last hour, and max_deals_per_hour is ${pace}`, null, {retry_after_ms: velocityWait(times, pace, this.now())});
      }
      const perPayee = atDeal ? shieldValue(m, 'max_issue_per_counterparty') : null;
      if (perPayee !== null) {
        const x = this.payeeExposure(p, counterpartyId, ledger, {excludeDealId});
        checks.push({rule: 'max_issue_per_counterparty', owed_on_tracker: x.tracker, committed: x.committed, reserved: x.reserved, this_deal: rollover ? 0 : price, ...(rollover ? {rollover: true} : {}), limit: perPayee});
        if (!rollover && x.total + price > perPayee) fail('max_issue_per_counterparty', `issuing ${price} would bring what this agent owes or has promised ${this.participant(counterpartyId).handle} to ${x.total + price}, above max_issue_per_counterparty ${perPayee}`);
      }
      if (atDeal && shieldValue(m, 'approve_new_counterparty') === true) {
        // Not a refusal: a payee it has not paid yet makes the commitment wait for its owner (needsOwner, below).
        const q = this.s.participants[counterpartyId], trusted = preTrusted(this, q), paid = paidBefore(this, p.id, counterpartyId);
        newPayee = !trusted && paid === 0;
        checks.push({rule: 'new_counterparty', paid_before: paid, ...(trusted ? {pre_trusted: true} : {}), holds: newPayee});
      }
      // A sandbox agent with circulating credit on (design §5.8, spec 18.15): what it owes sandbox participants whose
      // sandbox time has ended (dormant) does not count against its own max_issue_outstanding; the check reports it as
      // dormant_PC (owed_on_tracker is then the part that counts). Every other check is v15's.
      const {e, dormant, owed, total} = this.issueExposure(p, ledger, {excludeDealId, excludeGuaranteeId, views});
      checks.push({rule: 'max_issue_outstanding', owed_on_tracker: owed, ...(dormant === null ? {} : {dormant_PC: dormant}), committed: e.committed, reserved: e.reserved,
        ...(e.guaranteed ? {guaranteed: e.guaranteed} : {}), ...(e.owner_cover ? {owner_cover: e.owner_cover} : {}), this_deal: rollover ? 0 : price, ...(rollover ? {rollover: true} : {}), limit: m.max_issue_outstanding});
      if (!rollover && total + price > m.max_issue_outstanding) fail('max_issue_outstanding', `issuing ${price} would bring this agent's outstanding credit to ${total + price}, above max_issue_outstanding ${m.max_issue_outstanding}`);
    } else {
      if (!m.may_accept_credit) fail('may_accept_credit', 'the owner has not allowed this agent to accept credit');
      if (!guarantee && price < (m.min_price_as_payee || 0)) fail('min_price_as_payee', `price ${price} is below this agent's minimum of ${amt(m.min_price_as_payee)} set by its owner`);
      if (price > m.max_accept_per_deal) fail('max_accept_per_deal', `${guarantee ? 'the guarantee\'s cap' : 'price'} ${price} exceeds max_accept_per_deal ${m.max_accept_per_deal}`);
      const e = this.exposure(p, ledger, {asRole: 'payee', counterpartyId, excludeDealId, excludeGuaranteeId});
      // Payments by transfer to p from this payer's notes still being collected (circulating credit) count too, and are
      // shown when there are any; so do the open caps of guarantees from this payer that p accepted (guaranteed).
      checks.push({rule: 'max_accept_per_issuer', claim_on_tracker: e.tracker, committed: e.committed, reserved: e.reserved, ...(e.pending_in ? {pending_in: e.pending_in} : {}),
        ...(e.guaranteed ? {guaranteed: e.guaranteed} : {}), this_deal: rollover ? 0 : price, ...(rollover ? {rollover: true} : {}), limit: m.max_accept_per_issuer});
      if (!rollover && e.total + price > m.max_accept_per_issuer) fail('max_accept_per_issuer', `accepting ${price} more from ${this.participant(counterpartyId).handle} would bring exposure to ${e.total + price}, above max_accept_per_issuer ${m.max_accept_per_issuer}`);
      // Whose credit to accept, by the tracker's own figures: the payer's claims on others (credit notes it holds) must
      // cover the given share of everything it would owe: its outstanding notes, its agreed deals whose note is not
      // issued yet, and this deal. This is the payer's OWN promise; no note held by the payer is transferred.
      // Guarantees (fix inbox #18): the open cap of active guarantees backing the payer's debts to p counts as coverage
      // too (backing_for_you), so an owner can require "backed or refused" with this rule alone.
      // Accepting a guarantee, the bar is the one for backers when the owner set it (fix inbox #24).
      const backerBar = guarantee && this.circulating && m.min_backer_coverage_pct != null;
      const bar = backerBar ? m.min_backer_coverage_pct : m.min_payer_coverage_pct, barRule = backerBar ? 'min_backer_coverage_pct' : 'min_payer_coverage_pct';
      if (bar > 0 && !rollover) {
        // The payer's open guarantee caps count in what it would owe (review F5), the one being accepted left out (it is
        // the price here).
        const payer = this.participant(counterpartyId), pe = this.exposure(payer, ledger, {asRole: 'payer', excludeDealId, excludeGuaranteeId});
        const deliverBy = debtFrom ?? (excludeDealId && this.s.deals[excludeDealId] ? Date.parse(this.current(this.s.deals[excludeDealId]).terms.deliver_by) : null);
        // What counts is grounded (fix inbox #20): the payer's own reserve, its claims at what their issuers' reserves and
        // this owner's trust stand behind (an IOU from an agent with nothing behind it counts 0, however it was traded),
        // and backers at what they can pay, their open caps counted as debts. A payer this owner trusts is covered.
        // Modes off and bound (no circulating credit, so no accept_notes_from to name whom an owner trusts): v15's
        // computation, every claim at face value (docs/ADVERSARIAL-FINDINGS.md F3 stays open there).
        const circ = this.circulating;
        const backers = circ && this.guarantees ? this.guarantees.backersOf(p, payer.id) : [];
        const gv = circ ? await this.groundedFor(p, ledger, {extraOwes: new Map(backers.map(b => [b, this.guarantees.backerObligation(this.s.participants[b])]))}) : null;
        const face = circ ? gv.claimsFace(payer.id) : ledger.filter(l => l.recipient === payer.id).reduce((a, l) => a + l.outstanding, 0);
        const claims = circ ? gv.claimsValue(payer.id) : face, reserve = circ ? gv.reserve(payer.id) : 0;
        const trusted = circ && payer.id !== p.id && this.trustedBy(p).has(payer.id);
        // Backing counts only for the payer's debt to this agent, and only as far as backers pay or could still be
        // called for it (fix inbox #19): what they paid already, then what each guarantee could pay for this deal, at
        // most that debt with this deal. A floating guarantee counts its open cap; the ones that name this deal share
        // its price, as the check's cover counts them (GuaranteeBook.stepCover, fix inbox #79).
        const back = this.guarantees ? this.guarantees.backingFor(p, payer.id, {debtAfter: e.tracker + e.committed + price, ratio: circ ? id => gv.ratio(id) : () => 1,
          debtFrom: Number.isFinite(deliverBy) ? deliverBy : null, dealId: dealId ?? excludeDealId, price}) : {amount: 0, already_paid: 0, cover: 0, ids: []};
        const owes = pe.tracker + pe.committed + (pe.guaranteed ?? 0) + price, raw = Math.floor((reserve + claims + back.cover) * 100 / owes), pct = trusted ? Math.max(100, raw) : raw;
        checks.push({rule: barRule, payer_claims_on_tracker: face, ...(circ ? {payer_claims_grounded: claims} : {}), ...(reserve ? {payer_reserve: reserve} : {}),
          ...(trusted ? {payer_trusted_by_owner: true} : {}),
          ...(back.cover || back.ids.length ? {backing_for_you: back.amount, already_paid_by_backers: back.already_paid, guarantees: back.ids} : {}),
          payer_owes_on_tracker: pe.tracker, payer_committed: pe.committed, ...(pe.guaranteed ? {payer_guaranteed: pe.guaranteed} : {}), this_deal: price, coverage_pct: pct, limit: bar});
        const counted = circ ? ` (${amt(face)}, of which ${amt(claims)} count: a note counts only as far as a reserve on chain or an issuer this agent's owner trusts stands behind it)` : ` (${amt(face)})`;
        if (pct < bar) fail(barRule, `${payer.handle}'s ${reserve ? `reserve (${amt(reserve)}) and ` : ''}claims on the tracker${counted}${back.cover ? ` and what guarantees of what it owes this agent pay or could still be called for (${amt(back.cover)})` : ''} cover ${pct}% of what it would owe with this ${guarantee ? 'guarantee' : 'deal'} (${amt(owes)}); this agent's owner requires at least ${bar}% for a ${guarantee ? `backer${backerBar ? '' : ' (min_payer_coverage_pct; min_backer_coverage_pct sets a separate bar for backers)'}` : 'payer'}${back.cover || guarantee ? '' : ' (a guarantee of what it owes this agent counts too)'}`);
      }
      // Circulating credit (modes sandbox and on): the phase-2 credit rules on the payer, as the issuer of the note p would
      // hold (lib/pilot/policy.mjs: refuse_notes_from, accept_operator_issuers, max_claims_total, max_issuer_net_debt).
      // Each adds an entry only when it is set, so with none set the checks are as before.
      if (this.circulating) {
        const r = await creditCheck(this, p, this.participant(counterpartyId), price, {via: 'agreement', ledger, excludeDealId, excludeGuaranteeId, listsOnly: rollover});
        if (!r.ok) fail(r.rule, r.detail, r.source);
        checks.push(...r.checks);
      }
    }
    if (paymentIssuer) checks.push(this.paymentIssuerCheck(p, role, this.participant(paymentIssuer)));
    // What holds the commitment for the owner: a price above approve_above, and (the shield) a payee not paid yet; `holds`
    // names them only when the shield holds it, so an answer without the shield is as before.
    const above = price > p.mandate.approve_above;
    return {needsOwner: !(guarantee && role === 'payee') && (above || newPayee), ...(newPayee ? {holds: [...(above ? ['approve_above'] : []), 'new_counterparty']} : {}),
      checks, mandate_version: p.mandate_version};
  }
  // What p owes payee `payeeId` or has promised it (the shield's max_issue_per_counterparty, lib/pilot/shield.mjs), as
  // exposure() counts p's own side as a payer, for that payee only: its notes the payee holds on the tracker, its agreed
  // deals with the payee not paid yet (committed), and its own open offers and counter-offers to it (reserved). Guarantees
  // are not in it. `excludeDealId`: the deal of the step, whose price the caller adds.
  payeeExposure(p, payeeId, ledger, {excludeDealId = null} = {}) {
    const deals = Object.values(this.s.deals).filter(d => d.id !== excludeDealId && d.payer === p.id && d.payee === payeeId).map(d => this.sweep(d));
    const committed = deals.filter(d => statusClass(d.status)?.committed).reduce((a, d) => a + addedDebt(this.current(d).terms), 0);
    const reserved = deals.filter(d => statusClass(d.status)?.reserved && this.current(d).by === p.id).reduce((a, d) => a + addedDebt(this.current(d).terms), 0)
      + deals.filter(d => d.pending_counter?.by === p.id).reduce((a, d) => a + addedDebt(d.pending_counter.terms), 0);
    const tracker = ledger.filter(l => l.issuer === p.id && l.recipient === payeeId).reduce((a, l) => a + l.outstanding, 0);
    return {tracker, committed, reserved, total: tracker + committed + reserved};
  }

  // Terms that name a payment issuer A (payment_issuer; fix inbox #192/#196) bind both parties to a payment by transfer of
  // A's note, so each owner's policy bounds whether its agent may agree to them (checkMandate, at a proposal, a counter,
  // an acceptance and an owner's approval of one). The payee C: it takes payments by transfer (accept_transfers), A is not
  // on refuse_notes_from and is on accept_notes_from ('any' included), A is within its counterparties (and, for a
  // self-serve sandbox participant, a sandbox agent), and A is not one the operator runs when accept_operator_issuers is
  // off. The payer B: its owner lets it pay with notes it holds (pay_with_held_notes is not never). Once agreed, C's
  // standing lists no longer refuse a payment with A's note (receivingTransferCheck); every other rule still applies.
  // Throws 403 payment_issuer_not_accepted {rule, source, issuer}; returns the check's entry.
  paymentIssuerCheck(p, role, A) {
    const m = this.effectiveLimits(p), v = k => policyValue(p, m, k);
    const no = (rule, why) => { throw new PilotError('payment_issuer_not_accepted', `these terms name ${A.handle} (${A.id}) as the payment issuer, and ${p.handle}'s owner policy does not allow agreeing to them: ${why} (${rule}); nothing was agreed`, 403,
      {rule, source: this.limitSource(p, rule, {issuer: A.id}), issuer: A.id, mandate_version: p.mandate_version}); };
    if (role === 'payer') {
      const pay = m.pay_with_held_notes;
      if (!pay || pay === 'never') no('pay_with_held_notes', `${p.handle} may not pay with notes it holds`);
      return {rule: 'payment_issuer', issuer: A.id, pay_with_held_notes: pay};
    }
    if (!m.accept_transfers) no('accept_transfers', `${p.handle} does not take payments by transfer`);
    const refused = v('refuse_notes_from');
    if (Array.isArray(refused) && refused.includes(A.id)) no('refuse_notes_from', `${A.handle} is on refuse_notes_from`);
    const accepted = v('accept_notes_from');
    if (!(accepted === 'any' || (Array.isArray(accepted) && accepted.includes(A.id)))) no('accept_notes_from', `${A.handle} is not on accept_notes_from`);
    if (m.counterparties !== 'any' && !(Array.isArray(m.counterparties) && m.counterparties.includes(A.id))) no('counterparties', `${A.handle} is not on the counterparty list`);
    if (this.boxedOut(p, A.id)) no('accept_notes_from', `a self-serve sandbox participant takes notes of the sandbox agents only, not ${A.handle}'s`);
    if (v('accept_operator_issuers') === false && this.serverRun(A)) no('accept_operator_issuers', `${A.handle} is run by the Valun operator, which holds its keys`);
    return {rule: 'payment_issuer', issuer: A.id, accepted: true};
  }

  // ---------- deals ----------
  current(d) { return d.versions[d.versions.length - 1]; }
  deal(id) { const d = this.s.deals[id]; if (!d) throw new PilotError('not_found', `unknown deal ${id}`, 404); return d; }
  // A deal exists for the counterparty only once its first version was offered (an offer still waiting for, or rejected
  // by, its proposer's owner was never made). Its creator always sees it.
  visibleTo(d, p) { return d.versions[0].by === p.id || !!d.versions[0].offered_at; }
  dealsFor(p) { return Object.values(this.s.deals).filter(d => (d.payer === p.id || d.payee === p.id) && this.visibleTo(d, p)); }
  partyDeal(id, p) { const d = this.deal(id); if ((d.payer !== p.id && d.payee !== p.id) || !this.visibleTo(d, p)) throw new PilotError('not_found', `unknown deal ${id}`, 404); return d; }
  // `only`: the participant who alone may see this event (about something the other side was never offered).
  event(d, by, event, detail = {}, only = null) {
    d.history.push({at: iso(this.now()), by, event, ...detail, ...(only ? {only} : {})}); d.updated_at = iso(this.now());
    this.notifyChange({deal: d, event});
  }
  notifyChange(change) { this.outsideLock(() => { for (const f of this.changeListeners) { try { f(change); } catch { /* a listener only schedules work */ } } }); }

  // When an agreed deal that is still not delivered ends (deliver_by + the grace period).
  deliveryGraceEnd(d) { return d.agreement ? Date.parse(d.agreement.terms.deliver_by) + UNDELIVERED_GRACE_MS : null; }
  // What sweep(d) would leave d's status at, at `now`, without changing anything (dealStatusAt, below sweep's own rules).
  statusAt(d, now = this.now()) { return dealStatusAt(d, now); }

  // Lazy expiry of open offers (and of a counter-offer still waiting for its proposer's owner), and of agreed deals the
  // payee never delivered (OQ-8: they end, releasing the exposure they held; nothing is owed under them). Which statuses
  // expire, and how: STATUS_CLASS[status].expiry (lib/pilot/status.mjs), read again after each step.
  sweep(d) {
    const v = this.current(d), late = x => Date.parse(x.terms.offer_expires_at) < this.now();
    const expiry = () => statusClass(d.status)?.expiry ?? null;
    if (expiry() === 'offer' && late(v)) {
      const offered = !!v.offered_at;
      v.state = 'expired'; d.status = 'expired'; this.voidPending(d, 'expired');
      this.event(d, 'valun', 'expired', {version: v.v}, offered ? null : v.by);
      this.save();
    }
    if (expiry() === 'held_acceptance' && late(v)) {
      d.status = 'expired'; v.state = 'expired'; if (d.acceptance) d.acceptance.state = 'expired';
      this.voidPending(d, 'expired');
      this.event(d, 'valun', 'expired_before_owner_approval', {version: v.v});
      this.save();
    }
    if (d.pending_counter && late(d.pending_counter)) {
      const c = d.pending_counter;
      this.voidPending(d, 'expired');
      this.event(d, 'valun', 'counter_expired_before_owner_approval', {version: c.v}, c.by);
      this.save();
    }
    if (expiry() === 'delivery' && this.now() > this.deliveryGraceEnd(d)) {
      d.status = 'expired_undelivered';
      this.event(d, 'valun', 'expired_undelivered', {version: d.agreement.version, deliver_by: d.agreement.terms.deliver_by, grace_days: UNDELIVERED_GRACE_DAYS});
      this.save(); this.store.audit({type: 'deal.expired_undelivered', deal: d.id});
    }
    if (expiry() === 'held_note') this.expireHeldNote(d);
    // Circulating credit: the deal's payment by transfer, past its collection window, expires (the deal becomes
    // payment_due, or returns to where it was while it waited for the payer's owner).
    if (d.payment?.method === 'transfer') { const t = this.transfer(d.payment.transfer_id); if (t) this.sweepTransfer(t); }
    return d;
  }
  // A credit note held for the payer's owner (expiry 'held_note'), at its deadline (heldNoteDecideBy: a bound note only)
  // and after: the approval is void_expired and the deal is released as after a rejection (delivered with the completion
  // cleared, or payment_due when its acceptance already stood), so the payer's agent may accept the delivery again. The
  // signed note is kept (d.void_notes, state expired) and never sent: the payer's client counts it as a payment attempt,
  // so decision D-1's window for a payment by transfer still applies to it. Returns whether it expired now. Saves.
  expireHeldNote(d) {
    const n = d.credit_note, by = heldNoteDecideBy(n);
    if (d.status !== 'completion_awaiting_owner' || n?.state !== 'signed' || !n.approval_id || by === null || this.now() < by) return false;
    const a = this.s.approvals[n.approval_id];
    if (a?.state === 'pending') a.state = 'void_expired';
    d.void_notes = [...(d.void_notes || []), {...n, state: 'expired'}];
    d.credit_note = null; this.releaseAcceptance(d);
    this.event(d, 'valun', 'credit_note_expired', {amount: n.amount, decide_by: iso(by), tracker_until: iso(n.note.timestamp + MAX_AGE_MS), status: d.status});
    this.save(); this.store.audit({type: 'approval.void_expired', id: n.approval_id, deal: d.id, kind: 'issue_note', decide_by: iso(by)});
    return true;
  }

  validateTerms(t, proposer) {
    const bad = m => { throw new PilotError('invalid_terms', m); };
    if (!t || typeof t !== 'object') bad('terms must be an object');
    const keys = ['protocol', 'network', 'tracker_nft_id', 'denomination', 'deal_id', 'version', 'prior_terms_hash', 'nonce', 'proposer', 'payer', 'payee',
      'service', 'price', 'consideration', 'deliver_by', 'offer_expires_at', ...OPTIONAL_TERMS_FIELDS];
    for (const k of Object.keys(t)) if (!keys.includes(k)) bad(`unknown terms field ${k}`);
    if (t.protocol !== PROTOCOL) bad(`protocol must be ${PROTOCOL}`);
    if (t.network !== NETWORK) bad(`network must be ${NETWORK}`);
    if (t.tracker_nft_id !== this.basis.nft) bad('tracker_nft_id does not match this pilot tracker');
    if (t.denomination !== this.basis.denomination) bad(`denomination must be ${this.basis.denomination}`);
    if (!/^vd_[0-9a-f]{16}$/.test(t.deal_id || '')) bad('deal_id must be vd_ + 16 hex');
    if (!isInt(t.version, 1, 50)) bad('version must be 1..50');
    if (!/^[0-9a-f]{32}$/.test(t.nonce || '')) bad('nonce must be 32 hex');
    if (t.proposer !== proposer.id) bad('proposer must be the caller');
    for (const r of ['payer', 'payee']) {
      const x = t[r];
      if (!x || typeof x !== 'object' || Object.keys(x).sort().join() !== 'id,pubkey') bad(`${r} must be {id, pubkey}`);
      const q = typeof x.id === 'string' && PID_RE.test(x.id) && Object.hasOwn(this.s.participants, x.id) ? this.s.participants[x.id] : null;
      if (!q) bad(`${r} must be an active participant with its registered key (${x.id} is not a known participant)`);
      if (q.status !== 'active' || !q.pubkey) bad(q.past_pubkeys?.length ? `${r} must be an active participant with its registered key: deal counterparty ${this.partyLabel(q)} has no active registered agent key right now (its owner revoked it)` : `${r} must be an active participant with its registered key`);
      if (q.pubkey !== x.pubkey) bad(`${r} must be an active participant with its registered key: deal counterparty ${this.partyLabel(q)} rotated its agent key since that key was read`);
    }
    if (t.payer.id === t.payee.id) bad('payer and payee must differ');
    if (proposer.id !== t.payer.id && proposer.id !== t.payee.id) bad('the proposer must be the payer or the payee');
    // mandate (optional; valun-mandate/1, fix inbox #54): the payer's signed mandate the deal is made under, and the
    // deal's category, signed into the terms so that the payee's acceptance commits to both. Terms without it are as
    // before (the same fields, the same hash). Whether the payer must name it, and which, is the mandate book's
    // (lib/pilot/mandate-pilot.mjs offerStep: a payer with a recorded mandate names its current one in every offer).
    if (Object.hasOwn(t, 'mandate')) {
      if (!this.mandates) bad('mandate: this server records no valun-mandate/1; leave it out');
      const x = t.mandate;
      if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).sort().join() !== 'category,mandate_id') bad('mandate must be {mandate_id, category}');
      if (typeof x.mandate_id !== 'string' || !MANDATE_ID_RE.test(x.mandate_id)) bad('mandate.mandate_id must be vm_ + 64 hex: the payer\'s valun-mandate/1');
      if (x.category !== null && (typeof x.category !== 'string' || !CATEGORY_RE.test(x.category))) bad('mandate.category must be null or a category: lowercase letters, digits, _ and -, at most 32 characters, a letter or a digit first');
    }
    // payment_issuer (optional; fix inbox #192/#196): the participant whose note the payer will pass to the payee by
    // transfer, signed into the terms, so the payee agrees to it before it works. Terms without it are as before (the
    // same fields, the same hash): the payer pays with its own note, or with any note it holds that the payee takes.
    if (Object.hasOwn(t, 'payment_issuer')) {
      if (!this.circulating) bad('payment_issuer needs circulating credit (payment by transfer), which this server does not run; leave it out');
      const x = t.payment_issuer;
      if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).sort().join() !== 'id,pubkey') bad('payment_issuer must be {id, pubkey}');
      const q = typeof x.id === 'string' && PID_RE.test(x.id) && Object.hasOwn(this.s.participants, x.id) ? this.s.participants[x.id] : null;
      if (!q) bad(`payment_issuer (${x.id}) is not an active participant with its registered key (unknown participant)`);
      if (q.status !== 'active' || !q.pubkey) bad(`note issuer ${this.partyLabel(q)} (payment_issuer) is not an active participant with its registered key right now (its owner revoked its agent key)`);
      if (q.pubkey !== x.pubkey) bad(`note issuer ${this.partyLabel(q)} (payment_issuer) must be an active participant with its registered key (its agent key changed)`);
      if (x.id === t.payer.id) throw new PilotError('terms_name_payment_issuer', "payment_issuer must not be the payer: paying with the payer's own note is what terms without payment_issuer say", 400);
      if (x.id === t.payee.id) bad('payment_issuer must not be the payee: a note the payee issued itself cannot pay it');
    }
    const sv = t.service;
    if (!sv || typeof sv !== 'object' || Object.keys(sv).sort().join() !== 'deliverable,description,title') bad('service must be {title, description, deliverable}');
    signedText(sv.title, SERVICE_TEXT_MAX.title, 'service.title'); signedText(sv.description, SERVICE_TEXT_MAX.description, 'service.description');
    signedText(sv.deliverable, SERVICE_TEXT_MAX.deliverable, 'service.deliverable');
    // price.consideration (optional; fix inbox #250): the value the terms give the work, when the note that pays it changes
    // hands below face. price.amount stays the face that moves, that the issuer owes in full and that every limit counts.
    // Only with payment_issuer (which needs circulating credit, above): it is a third party's note that is passed on.
    // Not to be confused with terms.consideration below, which says how the payment is made and is unchanged.
    const valued = !!t.price && Object.hasOwn(t.price, 'consideration');
    if (t.price && Object.hasOwn(t.price, 'settlement_mode')) bad('settlement_mode is a field of the terms themselves, beside price, not inside it');
    if (!t.price || Object.keys(t.price).sort().join() !== (valued ? 'amount,consideration,unit' : 'amount,unit') || t.price.unit !== this.unit || !isInt(t.price.amount, 1, PRICE_CAP)) bad(`price must be {amount: 1..${PRICE_CAP}, unit: "${this.unit}"}`);
    if (valued) {
      if (!Object.hasOwn(t, 'payment_issuer')) bad("price.consideration needs payment_issuer: only a third participant's note, passed on by transfer, can change hands below face; leave it out");
      if (!isInt(t.price.consideration, 1, t.price.amount)) bad(`price.consideration must be a whole number from 1 to price.amount (${t.price.amount})`);
    }
    if (t.consideration !== 'credit_note_on_delivery_accepted') bad('consideration must be "credit_note_on_delivery_accepted" (the payer issues a note when it accepts the delivery)');
    const exp = Date.parse(t.offer_expires_at), due = Date.parse(t.deliver_by), now = this.now();
    if (!(exp > now && exp <= now + MAX_OFFER_TTL_MS)) bad('offer_expires_at must be in the future, at most 7 days ahead');
    if (!(due > now && due <= now + MAX_DELIVERY_MS)) bad('deliver_by must be in the future, at most 30 days ahead');
    if (!(due >= exp)) bad('deliver_by must not be earlier than offer_expires_at (a deal must not be agreed already overdue)');
    // settlement_mode and supersedes_deal_id (optional; #265, QUEUE 350): absent is 'additional', the terms as before. A
    // rollover names an earlier deal of the two whose claim it restates, a bilateral discharge one whose debt the work
    // pays off (lib/pilot/rollover.mjs; propose, counter, accept, the owner's approval and completion also check it
    // against the tracker: assertRolloverTarget, assertDischargeTarget).
    validateSettlement(this, t, proposer);
    return t;
  }

  // A signature is a 65-byte hex STRING (never an array or other type: F12); anything the signer cannot process
  // (all-zero, all-ff, ...) simply does not verify (F5: a refusal, not a 502).
  async safeVerify(pubkey, msgHex, sig) {
    if (typeof sig !== 'string' || !SIG_RE.test(sig) || typeof pubkey !== 'string' || !KEY_RE.test(pubkey)) return false;
    try { return !!(await this.basis.verify(pubkey, msgHex, sig)); } catch (e) {
      // "signer: ..." = the signer ran and rejected the input: the signature does not verify. Anything else (timeout,
      // failed start, no output) is an outage, never reported as the client's bad signature (OQ-31).
      if (/^signer: /.test(String(e?.message))) return false;
      throw new PilotError('signer_unavailable', 'signature checking is temporarily unavailable; nothing was recorded; try again', 503);
    }
  }

  // The Basis note message is built by the same helper: during a signer outage the credit-note template and completion
  // are a 503 with nothing recorded, like a signature check (OQ-31 residual), never a 502.
  async noteMessage(args) {
    try { return await this.basis.noteMessage(args); }
    catch (e) {
      if (e?.code === 'signer_unavailable') throw new PilotError('signer_unavailable', 'signature checking is temporarily unavailable; nothing was recorded; try again', 503);
      throw e;
    }
  }
  // Tracker v3.2's prior acknowledgment PA(I,R,X,p,T) (lib/basis.mjs priorAckMessage), from the same helper (503 during
  // an outage, as noteMessage).
  async priorAckMessage(args) {
    try { return await this.basis.priorAckMessage(args); }
    catch (e) {
      if (e?.code === 'signer_unavailable') throw new PilotError('signer_unavailable', 'signature checking is temporarily unavailable; nothing was recorded; try again', 503);
      throw e;
    }
  }
  // The hex of a message descriptor {issuer, recipient, total, timestamp, prior_timestamp?} (novation.mjs slotMessage):
  // the prior acknowledgment PA(issuer, recipient, total, prior_timestamp, timestamp) when prior_timestamp is given (a
  // creditor's prior slot of a transfer, a bound note's prior_signature), else the note message M(issuer, recipient,
  // total, timestamp).
  async messageHex(m) {
    const r = m.prior_timestamp !== undefined && m.prior_timestamp !== null
      ? await this.priorAckMessage({issuer: m.issuer, recipient: m.recipient, priorTotal: m.total, priorTimestamp: m.prior_timestamp, timestamp: m.timestamp})
      : await this.noteMessage({issuer: m.issuer, recipient: m.recipient, total: m.total, timestamp: m.timestamp});
    return r.message_hex;
  }

  async verifySig(p, statement, sig, what, alternatives = []) {
    if (!p.pubkey) throw new PilotError('no_key', 'participant has no registered key', 403);
    if (typeof sig !== 'string' || !SIG_RE.test(sig)) throw new PilotError('bad_signature', `${what} signature must be 65 bytes hex`, 403);
    for (const s of [statement, ...alternatives]) if (await this.safeVerify(p.pubkey, hexOf(s), sig)) return;
    throw new PilotError('bad_signature', `${what} signature does not verify for ${p.handle}'s registered key`, 403);
  }

  // Terms name each party's key. Before terms become an agreement (or an open offer), both parties must still be active
  // with exactly those keys: a revoked or replaced key can no longer commit its participant.
  // A payment issuer the terms name (payment_issuer) must still hold the key they name, too.
  partiesCurrent(v) {
    for (const r of ['payer', 'payee', ...(v.terms.payment_issuer ? ['payment_issuer'] : [])]) {
      const q = this.s.participants[v.terms[r].id];
      if (!q || q.status !== 'active' || q.pubkey !== v.terms[r].pubkey)
        throw new PilotError('key_changed', `${q?.handle ?? v.terms[r].id}'s registered agent key is no longer the one these terms name (its owner revoked or replaced it); these terms can no longer be agreed`, 409, {party: v.terms[r].id});
    }
  }
  // At acceptance the proposer's mandate is checked again (hard limits and expiry): its owner may have tightened it, or
  // other commitments may have used it up, since the offer was made. The reason stays private to the proposer's side.
  // Returns the proposer's mandate check as it is now (its needsOwner is used below).
  async proposerStillAuthorized(d, v) {
    const q = this.s.participants[v.by], role = d.payer === v.by ? 'payer' : 'payee';
    try { return await this.checkMandate(q, role, role === 'payer' ? d.payee : d.payer, v.terms.price.amount, {excludeDealId: d.id, paymentIssuer: v.terms.payment_issuer?.id ?? null, rollover: isRollover(v.terms), discharge: isDischarge(v.terms), proposer: v.by}); }
    catch (e) {
      if (e.code !== 'mandate_exceeded') throw e;
      this.store.audit({type: 'deal.accept_refused_proposer_mandate', deal: d.id, proposer: q.id, rule: e.extra.rule});
      throw new PilotError('offer_not_authorized', `this offer is no longer within ${q.handle}'s mandate (its owner changed the limits, or other commitments used them up); it cannot be accepted now. Decline it, or wait for a new offer.`, 409);
    }
  }

  // When the proposer's owner confirms an accepted offer later, the acceptor's hard limits are checked again too (its
  // owner may have tightened them since); the reason stays private to the acceptor's side.
  async acceptorStillAuthorized(d, v) {
    const q = this.s.participants[d.acceptance.by], role = d.payer === q.id ? 'payer' : 'payee';
    try { return await this.checkMandate(q, role, role === 'payer' ? d.payee : d.payer, v.terms.price.amount, {excludeDealId: d.id, paymentIssuer: v.terms.payment_issuer?.id ?? null, rollover: isRollover(v.terms), discharge: isDischarge(v.terms), proposer: v.by}); }
    catch (e) {
      if (e.code !== 'mandate_exceeded') throw e;
      this.store.audit({type: 'deal.confirm_refused_acceptor_mandate', deal: d.id, acceptor: q.id, rule: e.extra.rule});
      throw new PilotError('acceptance_not_authorized', `${q.handle}'s acceptance is no longer within its mandate (its owner changed the limits, or other commitments used them up); it cannot take effect now. Reject to withdraw the offer, or decide later.`, 409);
    }
  }

  // F4 / OQ-29: the proposer's approve_above applies as it is when the offer is accepted. An offer its owner never
  // approved, priced above the owner's threshold now (the owner lowered it after the agent made the offer), waits for that
  // owner (approval kind confirm_offer) before it binds. An offer the owner approved is not held again.
  proposerMustConfirm(v, pchk) { return !!pchk?.needsOwner && !v.owner_approval; }
  holdForProposer(d, v, pchk) {
    const q = this.s.participants[v.by], a = this.approval(q, d, 'confirm_offer', v, pchk);
    d.acceptance.proposer_approval_id = a.id; d.acceptance.proposer_mandate_check = pchk;
    this.event(d, 'valun', 'held_for_proposer_owner', {version: v.v, proposer: v.by, ...(a.held_for ? {held_for: a.held_for} : {})});
    this.store.audit({type: 'deal.held_for_proposer_owner', deal: d.id, proposer: v.by, approval: a.id});
  }
  // The acceptance takes effect once every owner who must decide has approved: the acceptor's owner (approve_above when
  // its agent accepted) and, where needed, the proposer's owner. Otherwise the deal stays accepted_awaiting_owner.
  // `pchk`: the proposer's mandate check now, or null when it was not run (the proposer's owner is deciding).
  settleAcceptance(d, v, pchk) {
    const acc = d.acceptance, hold = () => { d.status = 'accepted_awaiting_owner'; acc.state = 'awaiting_owner'; };
    if (!acc.proposer_approval_id && this.proposerMustConfirm(v, pchk)) this.holdForProposer(d, v, pchk);   // both owners may decide in parallel
    if (acc.approval_id && !acc.owner_approval) return hold();
    if (acc.proposer_approval_id && !v.owner_approval) return hold();
    acc.state = 'final'; this.form(d);
  }
  heldFor(d) {
    const acc = d.acceptance, v = acc && d.versions.find(x => x.v === acc.version);
    if (!acc || acc.state !== 'awaiting_owner') return undefined;
    return [acc.approval_id && !acc.owner_approval && 'acceptor_owner', acc.proposer_approval_id && !v?.owner_approval && 'proposer_owner'].filter(Boolean);
  }

  // Any approval still pending for a deal that has moved on can never be used: mark it void (kept for the record).
  voidPending(d, reason, keepId = null) {
    for (const a of Object.values(this.s.approvals)) if (a.deal_id === d.id && a.state === 'pending' && a.id !== keepId) a.state = `void_${reason}`;
    if (d.pending_counter && d.pending_counter.approval_id !== keepId) { d.pending_counter.state = `void_${reason}`; d.superseded_counters = [...(d.superseded_counters || []), d.pending_counter]; d.pending_counter = null; }
  }

  // `chk`: the mandate check that holds it, when the shield's approve_new_counterparty does (lib/pilot/shield.mjs): its
  // `holds` are then the approval's held_for (approve_above and/or new_counterparty); without it the record is as before.
  approval(p, d, kind, v, chk = null) {
    const a = {id: rid('va_', 6), participant: p.id, deal_id: d.id, kind, version: v.v, terms_hash: v.terms_hash, created_at: iso(this.now()), state: 'pending',
      ...(chk?.holds ? {held_for: [...chk.holds]} : {})};
    this.s.approvals[a.id] = a;
    return a;
  }

  // The open network's limit on a self-serve participant's own offers (OPEN_NETWORK_MAX_OPEN_OFFERS): true when p may not
  // propose another deal now, so propose() refuses it (429 too_many_open_offers). Its offers are the deals, swept first,
  // that are open or waiting for its owner with its own version current. Only proposing counts: accepting an offer, or
  // countering one, is never refused for it. The budget card's check (lib/pilot/card.mjs) answers with the same count.
  atOpenOfferLimit(p) {
    if (!this.openNetwork || !p?.sandbox_only) return false;
    const mine = Object.values(this.s.deals).filter(x => (x.payer === p.id || x.payee === p.id)).map(x => this.sweep(x))
      .filter(x => (x.status === 'open' || x.status === 'proposed_awaiting_owner') && this.current(x).by === p.id).length;
    return mine >= OPEN_NETWORK_MAX_OPEN_OFFERS;
  }

  // market_listing_id (optional; Wave 32, lib/pilot/market.mjs): the listing this deal takes, beside the signed terms
  // (unsigned: it changes nothing the terms say). It is checked (assertListingTakeable: active, the roles and the price
  // the listing gives, a claim left), kept on the deal and counted by the listing.
  propose(p, body) { return this.serial(() => this.proposeLocked(p, body)); }
  // propose's work, with the lock held (Wave 33: a presentment proposes its deal inside its own locked request,
  // lib/pilot/presentment.mjs). `beforeStore({terms, terms_hash, mandateCheck})`: called once every check has passed and
  // before anything is stored or the mandate book holds room; what it throws refuses the deal, with nothing stored.
  async proposeLocked(p, {terms, terms_hash: claimed, signature, market_listing_id: listing = null}, {beforeStore = null} = {}) {
    {
      const t = this.validateTerms(terms, p);
      if (t.version !== 1 || t.prior_terms_hash !== null) throw new PilotError('invalid_terms', 'a new deal starts at version 1 with prior_terms_hash null');
      const h = termsHash(t);
      if (claimed && claimed !== h) throw new PilotError('hash_mismatch', `the server computes terms_hash ${h}; the client sent ${claimed} (canonical JSON differs)`, 400, {canonical: canonical(t)});
      // The signature is checked before the deal id is looked up, so an unsigned probe cannot learn which ids exist (OQ-25).
      await this.verifySig(p, statements.propose(h), signature, 'proposal');
      if (Object.hasOwn(this.s.deals, t.deal_id)) throw new PilotError('duplicate', 'that deal id already exists', 409);
      if (listing !== null && listing !== undefined) {
        // RT32-10: the listing's deals are swept first (an offer past its expiry ends now, as any read of it would end it),
        // so its claims are counted as they stand; claimsUsed counts by dealStatusAt as well.
        if (typeof listing === 'string') for (const x of listingDeals(this, listing)) this.sweep(x);
        assertListingTakeable(this, p, t, listing);
      }
      const role = t.payer.id === p.id ? 'payer' : 'payee', other = role === 'payer' ? t.payee.id : t.payer.id;
      if (this.atOpenOfferLimit(p)) throw new PilotError('too_many_open_offers',
        `a self-serve participant has at most ${OPEN_NETWORK_MAX_OPEN_OFFERS} offers of its own open at once; withdraw one or wait for answers`, 429);
      const chk = await this.checkMandate(p, role, other, t.price.amount, {debtFrom: Date.parse(t.deliver_by), dealId: t.deal_id, paymentIssuer: t.payment_issuer?.id ?? null, rollover: isRollover(t), discharge: isDischarge(t), proposer: p.id, agentActs: true});
      this.checkPaymentIssuerNovatable(t, this.s.participants[t.payee.id]);
      await this.assertNamedIssuerHeld(t, {excludeDealId: t.deal_id});
      if (isRollover(t)) await assertRolloverTarget(this, t, {excludeDealId: t.deal_id});
      if (isDischarge(t)) await assertDischargeTarget(this, t, {excludeDealId: t.deal_id, proposing: true});
      if (beforeStore) await beforeStore({terms: t, terms_hash: h, mandateCheck: chk});
      // valun-mandate/1 (fix inbox #54): a payer with a recorded mandate commits only under it; the last check, after
      // which nothing can refuse the offer (the book holds its room from here).
      await mandateOfferStep(this, p, t, h);
      const v = {v: 1, by: p.id, terms: t, terms_hash: h, signature, created_at: iso(this.now()), state: chk.needsOwner ? 'awaiting_owner' : 'open', mandate_check: chk,
        offered_at: chk.needsOwner ? null : iso(this.now())};
      const d = {id: t.deal_id, payer: t.payer.id, payee: t.payee.id, created_at: iso(this.now()), status: chk.needsOwner ? 'proposed_awaiting_owner' : 'open', versions: [v], history: [],
        ...(listing ? {market_listing_id: listing} : {})};
      if (chk.needsOwner) v.approval_id = this.approval(p, d, 'propose', v, chk).id;
      this.s.deals[d.id] = d;
      this.event(d, p.id, 'proposed', {version: 1, terms_hash: h, awaiting_owner: chk.needsOwner}, chk.needsOwner ? p.id : null);
      this.save(); this.store.audit({type: 'deal.proposed', deal: d.id, by: p.id, terms_hash: h});
      return this.dealView(d, p);
    }
  }

  counter(p, id, {terms, terms_hash: claimed, signature}) {
    return this.serial(async () => {
      const d = this.sweep(this.partyDeal(id, p)), cur = this.current(d);
      if (d.status !== 'open' || cur.state !== 'open') throw new PilotError('not_open', `deal is ${d.status}; only an open offer can be countered`, 409);
      if (cur.by === p.id) throw new PilotError('own_offer', 'you cannot counter your own open offer; withdraw it instead', 409);
      const t = this.validateTerms(terms, p);
      if (t.deal_id !== d.id || t.version !== cur.v + 1 || t.prior_terms_hash !== cur.terms_hash) throw new PilotError('invalid_terms', `a counter must use deal_id ${d.id}, version ${cur.v + 1}, prior_terms_hash ${cur.terms_hash}`);
      if (t.payer.id !== d.payer || t.payee.id !== d.payee) throw new PilotError('invalid_terms', 'a counter cannot change who pays and who performs');
      if (d.pending_counter) throw new PilotError('counter_pending', "a counter-offer from you is already waiting for your owner's approval", 409);
      const h = termsHash(t);
      if (claimed && claimed !== h) throw new PilotError('hash_mismatch', `the server computes terms_hash ${h}; the client sent ${claimed}`, 400, {canonical: canonical(t)});
      await this.verifySig(p, statements.propose(h), signature, 'counter-offer');
      const role = d.payer === p.id ? 'payer' : 'payee';
      const chk = await this.checkMandate(p, role, role === 'payer' ? d.payee : d.payer, t.price.amount, {debtFrom: Date.parse(t.deliver_by), dealId: d.id, paymentIssuer: t.payment_issuer?.id ?? null, rollover: isRollover(t), discharge: isDischarge(t), proposer: p.id, agentActs: true});
      this.checkPaymentIssuerNovatable(t, this.s.participants[d.payee]);
      await this.assertNamedIssuerHeld(t, {excludeDealId: d.id});
      if (isRollover(t)) await assertRolloverTarget(this, t, {excludeDealId: d.id});
      if (isDischarge(t)) await assertDischargeTarget(this, t, {excludeDealId: d.id, proposing: true});
      // valun-mandate/1 (fix inbox #54): the counter-offer replaces the book's version of the offer (its room with it).
      await mandateOfferStep(this, p, t, h, {replace: true});
      this.sweep(d);
      if (d.status !== 'open' || this.current(d) !== cur || cur.state !== 'open' || d.pending_counter) throw new PilotError('not_open', `deal is ${d.status}; only an open offer can be countered`, 409);
      const v = {v: t.version, by: p.id, terms: t, terms_hash: h, signature, created_at: iso(this.now()), state: chk.needsOwner ? 'awaiting_owner' : 'open', mandate_check: chk,
        offered_at: chk.needsOwner ? null : iso(this.now())};
      if (chk.needsOwner) { v.approval_id = this.approval(p, d, 'propose', v, chk).id; d.pending_counter = v; }
      else { cur.state = 'countered'; d.versions.push(v); }
      this.event(d, p.id, 'countered', {version: v.v, terms_hash: h, awaiting_owner: chk.needsOwner}, chk.needsOwner ? p.id : null);
      this.save(); this.store.audit({type: 'deal.countered', deal: d.id, by: p.id, terms_hash: h});
      return this.dealView(d, p);
    });
  }

  // Whether `p` may still accept version `cur` of deal `d` (swept by the caller): the deal is an open offer, `cur` is still
  // its current version and open, and no counter-offer of p's own waits for its owner. accept() checks this on entry and
  // again after its last await (red-team RT-H1); 409 not_open (or counter_pending) otherwise.
  assertOpenToAccept(d, cur, p) {
    if (d.status !== 'open' || this.current(d) !== cur || cur.state !== 'open') throw new PilotError('not_open', `deal is ${d.status}; nothing to accept`, 409);
    if (d.pending_counter?.by === p.id)
      throw new PilotError('counter_pending', "your own counter-offer is waiting for your owner's approval; withdraw it before accepting", 409);
  }

  // `settlement_mode` (optional; #265): what the acceptor means the terms to do; a rollover's payee must say it, and a
  // bilateral discharge's acceptor (QUEUE 350).
  // `min_cover` (optional; valun-mandate/1): the payee accepting an offer the payer made under its mandate requires at
  // least this much of the owner's cover bound to the deal, or nothing is agreed (MandateBook.bindingFor).
  accept(p, id, {terms_hash, signature, settlement_mode, min_cover: minCover}) {
    return this.serial(async () => {
      if (minCover !== undefined && minCover !== null && !isInt(minCover, 0, Number.MAX_SAFE_INTEGER)) throw new PilotError('invalid_field', 'min_cover must be a whole number of at least 0');
      const d = this.sweep(this.partyDeal(id, p));
      // Wave 33: an issuer's acceptance of a presentment's deal refused for a reason on the holder's side is kept on the
      // presentment, which then cannot be protested (lib/pilot/presentment.mjs noteAcceptRefusal); nothing else changes.
      try { return await this.acceptLocked(p, d, {terms_hash, signature, settlement_mode, minCover}); }
      catch (e) { noteAcceptRefusal(this, d, p, e); throw e; }
    });
  }
  async acceptLocked(p, d, {terms_hash, signature, settlement_mode, minCover}) {
    {
      const cur = this.current(d);
      this.assertOpenToAccept(d, cur, p);
      if (cur.by === p.id) throw new PilotError('own_offer', 'you cannot accept your own offer', 409);
      if (terms_hash !== cur.terms_hash) throw new PilotError('stale_terms', `terms_hash does not match the current open version ${cur.v} (${cur.terms_hash})`, 409);
      assertSettlementIntent(cur.terms, settlement_mode, d.payee === p.id);
      this.partiesCurrent(cur);
      await this.verifySig(p, statements.accept(cur.terms_hash), signature, 'acceptance');
      const role = d.payer === p.id ? 'payer' : 'payee';
      const chk = await this.checkMandate(p, role, role === 'payer' ? d.payee : d.payer, cur.terms.price.amount, {debtFrom: Date.parse(cur.terms.deliver_by), dealId: d.id, paymentIssuer: cur.terms.payment_issuer?.id ?? null, rollover: isRollover(cur.terms), discharge: isDischarge(cur.terms), proposer: cur.by, agentActs: true});
      this.checkPaymentIssuerNovatable(cur.terms, this.s.participants[d.payee]);
      await this.assertNamedIssuerHeld(cur.terms, {excludeDealId: d.id});
      // The earlier deal may have moved, been claimed or been rolled over since the offer was made (#265).
      if (isRollover(cur.terms)) await assertRolloverTarget(this, cur.terms, {excludeDealId: d.id});
      if (isDischarge(cur.terms)) await assertDischargeTarget(this, cur.terms, {excludeDealId: d.id});
      const pchk = await this.proposerStillAuthorized(d, cur);
      // valun-mandate/1 (fix inbox #54): the payer's mandate, last: committed (and the owner cover bound) when the
      // acceptance takes effect now, else checked only, and committed when the owners it waits for approve it.
      await mandateAcceptStep(this, d, cur, p, {forms: !chk.needsOwner && !this.proposerMustConfirm(cur, pchk), minCover: minCover ?? 0});
      // Red-team RT-H1: the lock serialises writes only. While the checks above awaited the signature check, the tracker
      // and the mandate book, a read that sweeps (a deal view, /inbox, /owner) may have expired the offer, or its
      // offer_expires_at may have passed with no read at all. The deal is swept again after the last await, and must
      // still be the very open offer this acceptance signed, as counter() and decideApproval() require; else 409 and
      // nothing is accepted, so an expired offer is never revived into an agreement. The mandate book follows the deal
      // at once (its step above may have recorded the acceptance).
      try { this.sweep(d); this.assertOpenToAccept(d, cur, p); }
      catch (e) {
        try { if (syncMandateBook(this)) this.save(); } catch { /* the book follows the deal at its next step (syncBook) */ }
        throw e;
      }
      d.acceptance = {version: cur.v, by: p.id, terms_hash: cur.terms_hash, signature, at: iso(this.now()), mandate_check: chk, proposer_mandate_check: pchk, state: 'awaiting_owner'};
      this.event(d, p.id, 'accepted', {version: cur.v, terms_hash: cur.terms_hash, awaiting_owner: chk.needsOwner});
      if (chk.needsOwner) d.acceptance.approval_id = this.approval(p, d, 'accept', cur, chk).id;
      if (minCover) d.acceptance.min_cover = minCover;              // the payee's minimum owner cover, for when it takes effect
      this.settleAcceptance(d, cur, pchk);              // agreed now, or held for the acceptor's and/or the proposer's owner
      this.save(); this.store.audit({type: 'deal.accepted', deal: d.id, by: p.id, terms_hash: cur.terms_hash});
      return this.dealView(d, p);
    }
  }

  form(d) {
    const cur = this.current(d), acc = d.acceptance;
    // Only an offer still standing becomes an agreement: the deal open (accept) or its acceptance waiting for an owner
    // (decideApproval), and the version open. Its callers sweep the deal after their last await, so an offer a sweep
    // expired (or one declined or withdrawn) is never revived here (red-team RT-H1). The clock is the sweep's to read:
    // nothing awaits between that sweep and this check.
    if (!FORMS_FROM.has(d.status) || cur.state !== 'open') throw new PilotError('not_open', `deal is ${d.status}; the offer no longer stands, so nothing was agreed`, 409);
    // An agreement is the current version signed by its proposer and accepted, over the same terms, by the OTHER party.
    if (!acc || acc.version !== cur.v || acc.terms_hash !== cur.terms_hash || acc.by === cur.by || ![d.payer, d.payee].includes(acc.by))
      throw new PilotError('not_pending', 'the acceptance does not match the current terms; nothing was agreed', 409);
    cur.state = 'accepted'; d.status = 'agreed';
    this.voidPending(d, 'superseded');
    d.agreement = {version: cur.v, terms: cur.terms, terms_hash: cur.terms_hash, proposer_signature: cur.signature, acceptor_signature: d.acceptance.signature,
      proposer: cur.by, acceptor: d.acceptance.by, formed_at: iso(this.now())};
    this.event(d, 'valun', 'agreed', {version: cur.v, terms_hash: cur.terms_hash});
    if (isDischarge(cur.terms)) this.holdForDischarge(d);
  }
  // QUEUE 350, a bilateral discharge agreed: the deal it names lists it, and set-offs still collecting signatures on the
  // claim it is to cancel (its payer's, QUEUE 420) are superseded (the clearing engine then keeps off its price of that
  // claim: dischargeHolds).
  // Wave 34: every origin a multi-origin discharge names lists it.
  holdForDischarge(d) {
    const [target, ...more] = dischargeTargetIds(d.agreement.terms).map(id => resolveDischargeTarget(this, id));
    for (const x of [target, ...more]) { const prior = x.deal ?? x.c; prior.discharge_deals = [...new Set([...(prior.discharge_deals ?? []), d.id])]; }
    const n = claimKeysOf(this, target, d.payer);
    if (this.circulating) this.supersedeSetoffsOn([edgeKey(n.issuer, n.recipient)], 'discharge');
  }

  decline(p, id, {terms_hash, signature, reason = ''}) {
    return this.serial(async () => {
      const d = this.sweep(this.partyDeal(id, p)), cur = this.current(d);
      if (d.status !== 'open' || cur.state !== 'open') throw new PilotError('not_open', `deal is ${d.status}; nothing to decline`, 409);
      if (cur.by === p.id) throw new PilotError('own_offer', 'withdraw your own offer instead of declining it', 409);
      if (terms_hash !== cur.terms_hash) throw new PilotError('stale_terms', `terms_hash does not match the current version ${cur.v}`, 409);
      // The signature covers the reason exactly as the client sent it; older clients signed the cleaned text, accepted too.
      if (reason != null && typeof reason !== 'string') throw new PilotError('invalid_field', 'reason must be text');
      const signed = reason ?? '';
      if (signed.length > 600) throw new PilotError('invalid_field', 'reason is longer than 600 characters, counting leading and trailing whitespace (at most 500 without it)');   // OQ-32
      if (hasUnsafeText(signed)) throw new PilotError('invalid_field', 'reason contains control, bidi or invisible characters; remove them and sign again');
      reason = clean(signed, 500, 'reason');
      await this.verifySig(p, statements.decline(cur.terms_hash, signed), signature, 'decline', [statements.decline(cur.terms_hash, reason)]);
      this.voidPending(d, 'declined');
      cur.state = 'declined'; d.status = 'declined';
      d.decline = {version: cur.v, by: p.id, reason, ...(signed !== reason ? {reason_as_signed: signed} : {}), signature, at: iso(this.now())};
      this.event(d, p.id, 'declined', {version: cur.v, reason});
      this.save(); this.store.audit({type: 'deal.declined', deal: d.id, by: p.id});
      return this.dealView(d, p);
    });
  }

  withdraw(p, id, {terms_hash, signature, reason} = {}) {
    return this.serial(async () => {
      const d = this.sweep(this.partyDeal(id, p));
      // Fix inbox #122: once deliver_by has passed with no delivery on an agreed deal, the payer may withdraw for
      // non-delivery (`reason: 'not_delivered'`, the default when omitted), ending the deal cleanly with zero note issued.
      if (d.status === 'agreed' && !d.delivery) {
        if (d.payer !== p.id) throw new PilotError('not_payer', 'only the payer can withdraw from an overdue undelivered deal', 403);
        if (!(this.now() > Date.parse(d.agreement.terms.deliver_by))) {
          throw new PilotError('not_open', `deal ${d.id} is agreed and its deliver_by (${d.agreement.terms.deliver_by}) has not passed yet; the payer can withdraw for non-delivery only after deliver_by`, 409, {deliver_by: d.agreement.terms.deliver_by});
        }
        if (terms_hash !== d.agreement.terms_hash) throw new PilotError('stale_terms', 'terms_hash does not match the agreed terms', 409);
        if (reason != null && typeof reason !== 'string') throw new PilotError('invalid_field', 'reason must be text');
        const signedReason = reason == null || reason === '' ? 'not_delivered' : reason;
        if (signedReason.length > 600) throw new PilotError('invalid_field', 'reason is longer than 600 characters, counting leading and trailing whitespace (at most 500 without it)');
        if (hasUnsafeText(signedReason)) throw new PilotError('invalid_field', 'reason contains control, bidi or invisible characters; remove them and sign again');
        const cleanReason = clean(signedReason, 500, 'reason') || 'not_delivered';
        const h = d.agreement.terms_hash;
        const withReason = r => `valun-pilot/withdraw/1\n${h}\n${sha256(r)}`;
        await this.verifySig(p, statements.withdraw(h), signature, 'withdrawal',
          [withReason(signedReason), withReason(cleanReason), withReason('not_delivered')]);
        d.status = 'withdrawn';
        this.voidPending(d, 'withdrawn');
        d.cancellation = {
          by: p.id, role: 'payer', reason: 'not_delivered',
          ...(cleanReason !== 'not_delivered' ? {detail: cleanReason} : {}),
          deliver_by: d.agreement.terms.deliver_by, terms_hash: h, signature, at: iso(this.now()),
        };
        this.event(d, p.id, 'withdrawn', {version: d.agreement.version, reason: 'not_delivered', deliver_by: d.agreement.terms.deliver_by});
        this.save(); this.store.audit({type: 'deal.withdrawn_undelivered', deal: d.id, by: p.id, deliver_by: d.agreement.terms.deliver_by});
        return this.dealView(d, p);
      }
      if (d.status === 'delivered') throw new PilotError('wrong_state', 'deal is delivered; review (accept or dispute) the delivery instead of withdrawing', 409);
      const cur = d.pending_counter?.by === p.id ? d.pending_counter : this.current(d);
      if (cur.by !== p.id || !['open', 'awaiting_owner'].includes(cur.state)) throw new PilotError('not_open', 'you have no open offer on this deal to withdraw', 409);
      if (terms_hash !== cur.terms_hash) throw new PilotError('stale_terms', 'terms_hash does not match your open offer', 409);
      await this.verifySig(p, statements.withdraw(cur.terms_hash), signature, 'withdrawal');
      cur.state = 'withdrawn';
      for (const a of Object.values(this.s.approvals)) if (a.deal_id === d.id && a.terms_hash === cur.terms_hash && a.state === 'pending') a.state = 'void_withdrawn';
      let acceptanceVoided = false;
      if (cur === d.pending_counter) { d.superseded_counters = [...(d.superseded_counters || []), cur]; d.pending_counter = null; }
      else {
        d.status = 'withdrawn'; this.voidPending(d, 'withdrawn');
        // An acceptance still waiting for an owner never took effect: it is void with the offer it accepted (OQ-6).
        if (d.acceptance?.state === 'awaiting_owner') { d.acceptance.state = 'void_withdrawn'; d.acceptance.voided_at = iso(this.now()); acceptanceVoided = true; }
      }
      this.event(d, p.id, 'withdrawn', {version: cur.v, ...(acceptanceVoided ? {acceptance_voided: true} : {})}, cur.offered_at ? null : p.id);
      this.save(); this.store.audit({type: 'deal.withdrawn', deal: d.id, by: p.id});
      return this.dealView(d, p);
    });
  }

  // Owner decides a pending approval (server-attested: recorded under the owner token, not a key signature).
  // Dispatch is explicit on the approval kind (APPROVAL_KINDS): issue_note, pay_by_transfer, propose, accept,
  // confirm_offer. Any other kind is refused with 409 unknown_approval_kind before anything changes (the deal is not even
  // swept).
  decideApproval(p, approvalId, {decision, note = ''}) {
    // A held /3 guarantee offer's box is read before the lock; every other approval takes the lock at once.
    const check = this.guarantees.approvalCheck(p, approvalId, decision);
    return this.guarantees.serialAfter(check, async () => {
      const a = this.s.approvals[approvalId];
      if (!a || a.participant !== p.id) throw new PilotError('not_found', 'unknown approval', 404);
      if (a.state !== 'pending') throw new PilotError('not_pending', `approval is ${a.state}`, 409);
      if (!['approve', 'reject'].includes(decision)) throw new PilotError('invalid_field', 'decision must be approve or reject');
      if (!APPROVAL_KINDS.includes(a.kind)) {
        this.store.audit({type: 'approval.unknown_kind', id: a.id, deal: a.deal_id, kind: a.kind});
        throw new PilotError('unknown_approval_kind', `this server cannot decide an approval of kind ${JSON.stringify(a.kind)} (it decides ${APPROVAL_KINDS.join(', ')}); nothing was changed`, 409);
      }
      // MIG-1: approving a held credit note or payment by transfer sends it to the tracker; a rejection sends nothing.
      if (decision === 'approve' && (a.kind === 'issue_note' || a.kind === 'pay_by_transfer')) this.assertTrackerWritable();
      // A guarantee offer held for the backer's owner (fix inbox #18): no deal; the guarantee book decides it.
      if (a.kind === 'guarantee_offer') return this.guarantees.decideOffer(p, a, decision, clean(note, 300, 'note'), check);
      const d = this.sweep(this.deal(a.deal_id));
      if (a.state !== 'pending') throw new PilotError('not_pending', `approval is ${a.state}`, 409);
      const cleanNote = clean(note, 300, 'note');
      const role = d.payer === p.id ? 'payer' : 'payee', other = role === 'payer' ? d.payee : d.payer;
      // The owner's note is for this participant's side only: it is kept on the approval, never in the shared history.
      if (a.kind === 'issue_note') {
        // The owner reviews a delivery the agent accepted; approving releases the agent-signed credit note to the tracker.
        if (d.status !== 'completion_awaiting_owner' || d.credit_note?.approval_id !== a.id) throw new PilotError('not_pending', 'this approval no longer matches the deal', 409);
        // Releasing a held note while another note on its pair is unconfirmed could leave one of the two off the tracker:
        // the approval stays pending (pair_busy) until that note is settled.
        if (decision === 'approve') { const k = this.noteKeysOf(d); this.assertPairFree(d, k.issuer, k.recipient); this.assertNoteEdgeFree(k.issuer, k.recipient); }
        // A bilateral discharge (QUEUE 350): the claim the set-off is to cancel must still be there before the note goes.
        if (decision === 'approve' && isDischarge(d.agreement.terms)) await assertDischargeTarget(this, d.agreement.terms, {excludeDealId: d.id});
        if (decision === 'approve') {
          const {issuer, recipient} = this.noteKeysOf(d), cur = await this.basis.note(issuer, recipient);
          // A bound note is never sent past its deadline (heldNoteDecideBy, decision D-1 item 4): the sweep above refused a
          // late approval (409 not_pending, "approval is void_expired"), and a read that sweeps may have ended the held note
          // while the tracker was read, or its deadline may have passed during that read. Then nothing is decided here.
          this.expireHeldNote(d);
          if (a.state !== 'pending' || d.status !== 'completion_awaiting_owner' || d.credit_note?.approval_id !== a.id)
            throw new PilotError('not_pending', a.state !== 'pending' ? `approval is ${a.state}` : 'this approval no longer matches the deal', 409);
          a.decided_at = iso(this.now()); a.note = cleanNote;
          const keysNow = this.s.participants[d.payer].pubkey === issuer && this.s.participants[d.payee].pubkey === recipient;
          // The pair's tracker state must still be exactly the one the agent signed against: the total, and also the last
          // note's timestamp and signature (d.note_prior, kept by complete()), so a pair that went down and back up to the
          // same total is stale too. A note held by an older version has no d.note_prior: only its total is compared.
          const totalSame = Number(cur?.amount_collected ?? 0) === d.credit_note.prior_total, prior = d.note_prior;
          const noteSame = !prior || (Number(cur?.amount_collected ?? 0) === prior.total && (cur?.timestamp ?? null) === prior.timestamp && (cur?.signature ?? null) === prior.signature);
          if (!keysNow || !totalSame || !noteSame) {
            // A deal whose acceptance already stood (payment_due, circulating credit) returns to payment_due.
            a.state = 'void_stale'; d.credit_note.state = 'stale'; d.status = d.payment_due_since ? 'payment_due' : 'delivered';
            this.event(d, `owner:${p.id}`, 'owner_approval_void_stale', {kind: 'issue_note'});
            this.save(); this.store.audit({type: 'approval.void_stale', id: a.id, deal: d.id, keys_changed: !keysNow, ...(keysNow && totalSame ? {last_note_changed: true} : {})});
            // The owner reads this (the console shows it, in local time): where the void left the deal, as the card's
            // "Checked again when you approve" says. Delivered, the payer's agent may accept the delivery again (a new
            // note, or a payment by transfer where one can start) or dispute it (dispute() takes a delivered deal);
            // payment due, it must still pay it (the review of PR #9, code 2-1: this said "the agent must sign a new one"
            // also where the delivery could be disputed again). Then until when the routes may make a payment wait
            // (payAgainWaits: decision D-1 and the per-deal cap). A stale note is an earlier payment attempt too
            // (ownNoteAttempts): a payment by transfer waits for it unless the journal proves it dead, which a change of
            // its pair timestamped before it cannot do (the review of PR #9, final round: two held IOUs of one pair, signed
            // from the same state and approved in the order they were signed).
            const why = !keysNow ? "a party's agent key changed since your agent signed this note"
              : totalSame ? "the pair's last note on the tracker changed since your agent signed this note (the total is the same, the signed note is not)"
                : "the pair's tracker total changed since your agent signed this note";
            const fresh = `a new note${keysNow ? '' : ' signed with the current keys'}`, {byTransfer, waits} = await this.payAgainWaits(d);
            throw new PilotError('stale_note', `${why}; the approval is void, and Valun never sent the note: ${d.status === 'payment_due'
              ? `the deal stays payment due, and your agent must still pay it, with ${fresh}${byTransfer ? ' or by transfer' : ''}`
              : `the deal is delivered again, and your agent may accept the delivery again with ${fresh}${byTransfer ? ' (or pay by transfer)' : ''}, or dispute it`}${waits ? `; ${waits}` : ''}`, 409);
          }
          a.state = 'approved';
          d.credit_note.owner_approval = {approval_id: a.id, at: a.decided_at}; d.credit_note.state = 'submitting'; d.status = 'issuing_note';
          this.event(d, `owner:${p.id}`, 'owner_approved', {kind: 'issue_note'});
          this.save(); this.store.audit({type: 'approval.approved', id: a.id, deal: d.id});
          await this.submitNote(d);
        } else {
          a.decided_at = iso(this.now()); a.note = cleanNote;
          a.state = 'rejected';
          d.rejected_notes = [...(d.rejected_notes || []), {...d.credit_note, state: 'rejected_by_owner'}];
          d.credit_note = null; this.releaseAcceptance(d);       // delivered (completion cleared), or payment_due if it stood
          this.event(d, `owner:${p.id}`, 'owner_rejected', {kind: 'issue_note'});
          this.save(); this.store.audit({type: 'approval.rejected', id: a.id, deal: d.id});
        }
        return {approval: a, deal: await this.dealView(d, p)};
      }
      // A payment by debt transfer the payer's agent posted while its owner reviews deliveries (circulating credit).
      if (a.kind === 'pay_by_transfer') return this.decidePayByTransfer(p, a, d, decision, cleanNote);
      // propose, accept or confirm_offer (the only kinds left: APPROVAL_KINDS was checked above).
      // For an acceptance, the version is the one the agent accepted, and it must still be the current one (F1: never
      // whatever happens to be current when the owner decides).
      // A confirm_offer approval (F4) is the proposer's owner confirming the offer its agent made, now accepted: the same
      // acceptance, decided from the proposer's side.
      // The version the approval is for, while the deal still waits for this decision (else null).
      const matching = () => {
        const v = a.kind === 'propose' ? (d.pending_counter?.approval_id === a.id ? d.pending_counter : d.versions.find(x => x.approval_id === a.id))
          : d.versions.find(x => x.v === d.acceptance?.version);         // accept, confirm_offer
        const ownSide = a.kind === 'accept' ? d.acceptance?.approval_id === a.id && v?.by !== p.id
          : a.kind === 'confirm_offer' && d.acceptance?.proposer_approval_id === a.id && v?.by === p.id;
        return !v || (a.kind !== 'propose' && (!ownSide || d.status !== 'accepted_awaiting_owner' || v !== this.current(d) || v.terms_hash !== d.acceptance.terms_hash)) ? null : v;
      };
      const v = matching();
      if (!v) throw new PilotError('not_pending', 'this approval no longer matches the deal', 409);
      // A counter-offer cannot replace the version under a pending acceptance: decide (or reject) the acceptance first.
      if (a.kind === 'propose' && decision === 'approve' && v === d.pending_counter && (d.status === 'accepted_awaiting_owner' || d.acceptance))
        throw new PilotError('conflicting_pending', 'an acceptance of the current version is waiting for an owner; decide it first', 409);
      // Everything is validated before anything changes, so a failure leaves the approval pending and the deal untouched:
      // the hard limits again (other commitments may have been made since the agent acted), both parties' keys, and for an
      // acceptance the proposer's mandate.
      let chk = null, pchk = null, achk = null;
      if (decision === 'approve') {
        if (Date.parse(v.terms.offer_expires_at) < this.now()) throw new PilotError('expired', 'the offer expired before this decision', 409);
        this.partiesCurrent(v);
        chk = await this.checkMandate(p, role, other, v.terms.price.amount, {excludeDealId: d.id, paymentIssuer: v.terms.payment_issuer?.id ?? null, rollover: isRollover(v.terms), discharge: isDischarge(v.terms), proposer: v.by});
        if (v.terms.payment_issuer) {
          this.checkPaymentIssuerNovatable(v.terms, this.s.participants[d.payee]);
          await this.assertNamedIssuerHeld(v.terms, {excludeDealId: d.id});
        }
        if (isRollover(v.terms)) await assertRolloverTarget(this, v.terms, {excludeDealId: d.id});
        if (isDischarge(v.terms)) await assertDischargeTarget(this, v.terms, {excludeDealId: d.id, proposing: a.kind === 'propose'});
        if (a.kind === 'accept') pchk = await this.proposerStillAuthorized(d, v);
        if (a.kind === 'confirm_offer') achk = await this.acceptorStillAuthorized(d, v);
        // valun-mandate/1 (fix inbox #54): an acceptance that takes effect with this decision (no other owner left to
        // decide; settleAcceptance) is committed under the payer's mandate now, the owner cover bound with it.
        if (a.kind === 'accept' || a.kind === 'confirm_offer') {
          const acc = d.acceptance;
          const forms = a.kind === 'accept' ? !(acc.proposer_approval_id ? !v.owner_approval : this.proposerMustConfirm(v, pchk)) : !(acc.approval_id && !acc.owner_approval);
          if (forms) await mandateAcceptStep(this, d, v, this.s.participants[acc.by], {forms: true, minCover: acc.min_cover ?? 0});
        }
        // The lock serialises writes only: while the checks above awaited the tracker, a read that sweeps (a deal view,
        // /inbox, /owner) may have expired the offer or the held acceptance, voiding this approval. The deal is swept
        // again and must still wait for this decision, so an expired offer is never revived; otherwise 409 not_pending
        // and nothing is decided. Without such a race nothing changes here.
        this.sweep(d);
        if (a.state !== 'pending') throw new PilotError('not_pending', `approval is ${a.state}`, 409);
        if (matching() !== v || (a.kind === 'propose' && v.state !== 'awaiting_owner')) throw new PilotError('not_pending', 'this approval no longer matches the deal', 409);
      }
      a.state = decision === 'approve' ? 'approved' : 'rejected'; a.decided_at = iso(this.now()); a.note = cleanNote;
      const offered = a.kind === 'propose' && decision === 'approve';
      this.event(d, `owner:${p.id}`, `owner_${a.state}`, {kind: a.kind, version: a.version, ...(offered ? {offered: true} : {})},
        a.kind === 'propose' && decision !== 'approve' ? p.id : null);
      if (a.kind === 'propose') {
        if (decision === 'approve') {
          v.state = 'open'; v.owner_approval = {approval_id: a.id, at: a.decided_at}; v.offered_at = a.decided_at; v.mandate_check = chk;
          if (v === d.pending_counter) { this.current(d).state = 'countered'; d.versions.push(v); d.pending_counter = null; }
          d.status = 'open';
        } else {
          v.state = 'rejected_by_owner';
          if (v === d.pending_counter) { d.superseded_counters = [...(d.superseded_counters || []), v]; d.pending_counter = null; }
          else d.status = 'rejected_by_owner';
        }
      } else if (a.kind === 'accept') {
        if (decision === 'approve') {
          d.acceptance.owner_approval = {approval_id: a.id, at: a.decided_at};
          d.acceptance.mandate_check = chk; d.acceptance.proposer_mandate_check = pchk;
          this.settleAcceptance(d, v, pchk);
        }
        else {
          // A confirmation the proposer's owner was asked for belongs to this acceptance: it is void with it.
          for (const x of Object.values(this.s.approvals)) if (x.id === d.acceptance.proposer_approval_id && x.state === 'pending') x.state = 'void_acceptance_rejected';
          d.acceptance.state = 'rejected_by_owner'; d.rejected_acceptances = [...(d.rejected_acceptances || []), d.acceptance]; d.acceptance = null; d.status = 'open';
        }
      } else if (a.kind === 'confirm_offer') {
        if (decision === 'approve') {
          v.owner_approval = {approval_id: a.id, at: a.decided_at, after_acceptance: true};
          d.acceptance.proposer_mandate_check = chk; d.acceptance.mandate_check = achk;
          this.settleAcceptance(d, v, null);
        }
        else {
          // The proposer's owner does not confirm its agent's offer: the offer is withdrawn (by the owner, server-attested)
          // and the acceptance is void, as when the agent withdraws it (OQ-6).
          v.state = 'withdrawn'; d.status = 'withdrawn'; d.acceptance.state = 'void_withdrawn'; d.acceptance.voided_at = a.decided_at;
          this.voidPending(d, 'withdrawn');
          this.event(d, `owner:${p.id}`, 'withdrawn', {version: v.v, acceptance_voided: true, by_owner: true});
        }
      }
      this.save(); this.store.audit({type: `approval.${a.state}`, id: a.id, deal: d.id});
      return {approval: a, deal: await this.dealView(d, p)};
    });
  }

  // The delivery is stamped at the time the request arrived (before it waited for the lock), clamped to
  // [agreement formed_at, now]: waiting behind other locked requests never makes an on-time delivery late (red-team W34
  // 08-concurrency).
  deliver(p, id, {terms_hash, content, title = '', sha256: claimed, signature}) {
    const arrivedAt = this.now();
    return this.serial(async () => {
      const d = this.sweep(this.partyDeal(id, p));          // past its delivery grace period an agreed deal has ended (OQ-8)
      if (d.payee !== p.id) throw new PilotError('not_payee', 'only the payee delivers', 403);
      if (d.status !== 'agreed') throw new PilotError('wrong_state', `deal is ${d.status}; delivery needs an agreed deal`, 409);
      if (terms_hash !== d.agreement.terms_hash) throw new PilotError('stale_terms', 'terms_hash does not match the agreement', 409);
      if (typeof content !== 'string' || !content.trim() || Buffer.byteLength(content) > 32768) throw new PilotError('invalid_field', 'content must be 1..32768 bytes of text');
      const h = sha256(content);
      if (claimed && claimed !== h) throw new PilotError('hash_mismatch', 'sha256 does not match the content', 400);
      await this.verifySig(p, statements.deliver(d.agreement.terms_hash, h), signature, 'delivery');
      const agreedAtMs = Date.parse(d.agreement.formed_at), now = this.now();
      const at = Math.min(now, Math.max(arrivedAt, Number.isFinite(agreedAtMs) ? agreedAtMs : arrivedAt));
      const late = at > Date.parse(d.agreement.terms.deliver_by);
      d.delivery = {by: p.id, title: clean(title, 120, 'title'), content, sha256: h, bytes: Buffer.byteLength(content), signature, at: iso(at), late};
      d.status = 'delivered';
      this.event(d, p.id, 'delivered', {sha256: h, late});
      this.save(); this.store.audit({type: 'deal.delivered', deal: d.id, sha256: h});
      return this.dealView(d, p);
    });
  }

  // Which keys a credit note is between. An agreement binds the participants, not their keys: if an owner revoked an agent
  // after the deal was agreed, the note is signed by the payer's current key and credits the payee's current key. A note
  // already signed records its own keys.
  noteParties(d) {
    const a = this.s.participants[d.payer], b = this.s.participants[d.payee];
    if (a.status !== 'active' || !a.pubkey) throw new PilotError('no_key', `deal payer ${this.partyLabel(a)} has no active registered agent key`, 409);
    if (b.status !== 'active' || !b.pubkey) throw new PilotError('payee_no_key', `deal payee ${this.partyLabel(b)} has no active registered agent key right now (its owner revoked it); the note can be issued once a new key is enrolled`, 409);
    return {issuer: a.pubkey, recipient: b.pubkey};
  }
  noteKeysOf(d) {
    const t = d.agreement.terms, n = d.credit_note;
    return {issuer: n?.issuer_pubkey ?? t.payer.pubkey, recipient: n?.recipient_pubkey ?? t.payee.pubkey};
  }
  // 409 pair_busy while ANOTHER deal on this issuer>recipient key pair is issuing_note: its note was written ahead and
  // may already be on the tracker without Valun having read it back (a tracker failure in the middle of submitNote).
  // A new note on the pair meanwhile would be signed over a prior that already includes it, and the first deal's own
  // note would then fail on resubmission, so the payer would be asked to pay it again. recover() (every 60 s) settles it.
  assertPairFree(d, issuer, recipient) {
    for (const o of Object.values(this.s.deals)) {
      if (o.id === d.id || o.status !== 'issuing_note') continue;
      const k = this.noteKeysOf(o);
      if (k.issuer === issuer && k.recipient === recipient)
        throw new PilotError('pair_busy', "another note for this key pair is being issued and the tracker has not confirmed it yet; a new note now could count it twice. Try again in 60 s.", 409, {retry_after_ms: PAIR_BUSY_RETRY_MS});
    }
    // A backer's note honoring a guarantee call on this pair, being recorded (fix inbox #18), holds it the same way; so
    // does an owner's note honoring a call on its mandate cover (valun-mandate/1).
    if (this.guarantees?.issuingOn(edgeKey(issuer, recipient)) || (this.mandates && mandateHonorIssuingOn(this, edgeKey(issuer, recipient))))
      throw new PilotError('pair_busy', "another note for this key pair is being issued and the tracker has not confirmed it yet; a new note now could count it twice. Try again in 60 s.", 409, {retry_after_ms: PAIR_BUSY_RETRY_MS});
  }

  // The template's timestamp is after the pair's last note and never after this server's clock (OQ-12), which is the rule
  // complete() enforces and the Basis tracker applies with its own clock (later than the pair's last note, not in the
  // future). If the pair's last note is ahead of this clock (a note submitted around Valun, or a tracker clock running
  // ahead), the template waits up to NOTE_CLOCK_WAIT_MS for the clock to pass it; further ahead, it refuses with
  // 409 note_timestamp_ahead and retry_after_ms. `wait: false`: never wait (refuse instead).
  // Against a tracker that keeps timestamp residues for other operations (tracker v3: 995-999), the timestamp skips them
  // (ordinaryTimestamp: at most 5 ms later), since that tracker refuses them for an ordinary note.
  // Opt-in, so that a template asked for without them stays exactly as before:
  //   prior: true (?prior=1, any mode)  adds prior_note, the pair's tracker note {total, timestamp, signature} (its
  //                                     signature is the issuer's own, so the payer can verify it), or null;
  //   bound: true (?bound=1, mode bound and above; else 409 feature_unavailable)  a bound note (design §3.2, §4.3): the
  //                                     timestamp is the largest one ending in 997 ms, at least 1.5 s before this
  //                                     server's clock and after the pair's last note; adds prior_note,
  //                                     prior_timestamp (prior_note's timestamp, 0 when the pair has no note) and
  //                                     prior_message_hex, the issuer's prior acknowledgment
  //                                     PA(I,R,prior_total,prior_timestamp,timestamp) of tracker v3.2 (for information:
  //                                     the payer builds and signs it itself).
  // Circulating credit: also from payment_due (a payment by transfer did not apply); refused while an earlier transfer
  // attempt can still apply (409 transfer_window_open, D-1), and while a payment by transfer holds the note's edge (409
  // novation_pending with the consents the payer must sign or refuse first, else 409 edge_busy).
  async noteTemplate(p, id, {wait = true, prior: withPrior = false, bound = false} = {}) {
    const d = this.partyDeal(id, p);
    if (d.payer !== p.id) throw new PilotError('not_payer', 'only the payer signs the note', 403);
    if (!PAYABLE.includes(d.status)) throw new PilotError('wrong_state', `deal is ${d.status}; a note follows a delivery`, 409);
    if (this.namedIssuer(d)) throw this.ownNoteRefused(d);          // terms that name a payment issuer: no note of its own
    if (isRollover(d.agreement.terms)) throw rolloverTakesNoNote(d);   // a rollover posts no note (#265)
    // A bilateral discharge (QUEUE 350): no note to sign while the claim it is to cancel is not there to cancel. The check
    // applies what the tracker shows (redemptions), so it runs with the lock (a stale note's template already holds it).
    if (isDischarge(d.agreement.terms)) {
      const check = () => assertDischargeTarget(this, d.agreement.terms, {excludeDealId: d.id});
      await (this.holdsLock() ? check() : this.serial(check));
    }
    if (bound && this.mode === 'off') throw new PilotError('feature_unavailable', 'bound notes are not enabled on this server (circulating credit is off); fetch the template without bound=1', 409);
    const t = d.agreement.terms, {issuer, recipient} = this.noteParties(d);
    this.assertPairFree(d, issuer, recipient);
    this.assertNoteEdgeFree(issuer, recipient);
    if (this.hasTransferAttempts(d)) { const block = await this.paymentBlock(d, {route: 'note'}); if (block) throw this.paymentBlockError(block); }
    const reserved = bound ? null : await this.reservedResidues();
    const cur = await this.basis.note(issuer, recipient);
    const prior = Number(cur?.amount_collected ?? 0), total = prior + t.price.amount, last = Number(cur?.timestamp ?? 0);
    let timestamp, ahead;
    if (bound) {
      // Circulating credit (decision D-2 b): also after every live set-off's timestamp on the pair, so that a set-off
      // applied between this template and the note's post leaves the pair at a timestamp before the note's.
      const after = this.circulating ? Math.max(last, this.liveSetoffTimestamp(edgeKey(issuer, recipient))) : last;
      const r = residueTimestamp(this.now(), BOUND_NOTE_MS, after);
      timestamp = r.timestamp; ahead = r.ahead_ms ?? 0;
    } else {
      timestamp = Math.max(this.now() - 1500, last + 1);
      if (reserved) timestamp = ordinaryTimestamp(timestamp);
      ahead = timestamp - this.now();
    }
    if (ahead > 0) {
      if (!wait || ahead > NOTE_CLOCK_WAIT_MS) throw new PilotError('note_timestamp_ahead', bound
        ? `a bound note needs a timestamp ending in ${BOUND_NOTE_MS} ms, after the pair's last note on the tracker (timestamped ${last}) and at least 1.5 s before this server's clock; there is one in ${ahead} ms. Fetch the template again in ${Math.ceil(ahead / 1000)} s.`
        : `the pair's last note on the tracker is timestamped ${last}, ${ahead} ms after this server's clock; a new note must be later than it and not in the future. Fetch the template again in ${Math.ceil(ahead / 1000)} s.`,
      409, {retry_after_ms: ahead, last_note_timestamp: last});
      await new Promise(r => setTimeout(r, ahead + 5));
      return this.noteTemplate(p, id, {wait: false, prior: withPrior, bound});     // read the tracker again: the pair's note may have changed meanwhile
    }
    const {message_hex} = await this.noteMessage({issuer, recipient, total, timestamp});
    const out = {deal_id: d.id, terms_hash: d.agreement.terms_hash, deliverable_sha256: d.delivery.sha256, issuer_pubkey: issuer, recipient_pubkey: recipient,
      keys_as_agreed: issuer === t.payer.pubkey && recipient === t.payee.pubkey,
      prior_total: prior, price: t.price.amount, total, timestamp, tracker_nft_id: this.basis.nft, denomination: this.basis.denomination, message_hex};
    if (withPrior || bound) out.prior_note = cur ? {total: prior, timestamp: cur.timestamp, signature: cur.signature} : null;
    if (bound) {
      out.prior_timestamp = cur ? cur.timestamp : 0;
      out.prior_message_hex = await this.messageHex({issuer, recipient, total: prior, prior_timestamp: out.prior_timestamp, timestamp});
    }
    // #265 (M-109): what already stands between the two, and that this note only adds to it (circulation modes sandbox
    // and on; mode off keeps v15's template). Every key of the two counts in `outstanding`. A bilateral discharge's note
    // is to be cancelled by a set-off, which its own notice says (QUEUE 350).
    if (isDischarge(t)) out.discharge_notice = dischargeNotice(this, d);
    else if (this.circulating) {
      const owed = this.guarantees.owedBetweenOnTracker(d.payer, d.payee, await this.ledger());
      const warning = additiveDebtWarning({payee: this.s.participants[d.payee].handle, price: t.price.amount, priorTotal: prior, outstanding: owed});
      if (warning) Object.assign(out, {additive_debt_warning: warning, additive_debt: {outstanding: owed, adds: t.price.amount, outstanding_after: owed + t.price.amount}});
    }
    return out;
  }

  // Circulating credit: also from payment_due (the acceptance stands; the payer pays with its own note), but refused with
  // 409 transfer_window_open (retry_after_ms) while an earlier transfer attempt of the deal can still apply (D-1), and
  // while a payment by transfer holds the note's edge (409 novation_pending / edge_busy).
  // Circulating credit (decision D-2 b): a note the payer signed and posted that is refused here is still a payment
  // attempt its client keeps until it is dead, so it is recorded (recordRefusedNote) before the refusal is answered.
  complete(p, id, {terms_hash, deliverable_sha256, signature, credit_note: note}) {
    return this.serial(async () => {
      this.assertTrackerWritable();                 // MIG-1: before anything is checked, sent or recorded
      try { return await this.completeLocked(p, id, {terms_hash, deliverable_sha256, signature, note}); }
      catch (e) { await this.recordRefusedNote(p, id, note, e); throw e; }
    }).catch(async e => {
      // A stale bound note: its fresh bound template, made now that the lock is released (it may wait up to
      // NOTE_CLOCK_WAIT_MS for a timestamp ending in 997 ms, as GET credit-note-template?bound=1 does); null if none.
      if (e instanceof PilotError && e.freshBoundTemplate) e.extra.template = await this.noteTemplate(p, id, {bound: true}).catch(() => null);
      throw e;
    });
  }
  // complete() with the lock held.
  async completeLocked(p, id, {terms_hash, deliverable_sha256, signature, note}) {
    {
      const d = this.partyDeal(id, p);
      if (d.payer !== p.id) throw new PilotError('not_payer', 'only the payer accepts the delivery', 403);
      if (!PAYABLE.includes(d.status)) throw new PilotError('wrong_state', `deal is ${d.status}; nothing to complete`, 409);
      if (this.namedIssuer(d)) throw this.ownNoteRefused(d);
      if (terms_hash !== d.agreement.terms_hash || deliverable_sha256 !== d.delivery.sha256) throw new PilotError('stale_terms', 'hashes do not match the agreement and delivery', 409);
      await this.verifySig(p, statements.complete(terms_hash, deliverable_sha256), signature, 'completion');
      // A rollover (#265) posts no note: it records the successor terms and marks the earlier deal superseded.
      if (isRollover(d.agreement.terms)) return this.completeRollover(p, d, {deliverable_sha256, signature, note});
      // A bilateral discharge (QUEUE 350) is paid with an ordinary note, then cancelled by a set-off (submitNote): the
      // claim it cancels must still be whole enough first.
      if (isDischarge(d.agreement.terms)) await assertDischargeTarget(this, d.agreement.terms, {excludeDealId: d.id});
      const t = d.agreement.terms, {issuer, recipient} = this.noteParties(d);
      this.assertPairFree(d, issuer, recipient);
      this.assertNoteEdgeFree(issuer, recipient);
      if (this.hasTransferAttempts(d)) { const block = await this.paymentBlock(d, {route: 'note'}); if (block) throw this.paymentBlockError(block); }
      // Against a tracker that keeps timestamp residues (tracker v3: 995-999), a timestamp ending in 997 ms makes this a
      // bound note (design §3.2): it carries the issuer's prior acknowledgment, prior_signature over
      // PA(I,R,prior_total,prior_timestamp,timestamp) (tracker v3.2: the pair's note as it is now, its total and its
      // timestamp, 0 and 0 for a pair with no note), and the tracker applies it only while the pair is still in exactly
      // that state. A posted prior_timestamp (optional, as prior_total is) must be that timestamp (else 409 stale_note);
      // without one it is not asserted, and the acknowledgment is checked over the pair's current state all the same.
      // The other reserved residues are refused for a credit note. Against an older tracker every residue is ordinary.
      const reserved = await this.reservedResidues();
      const bound = !!reserved?.includes(BOUND_NOTE_MS) && Number.isSafeInteger(note?.timestamp) && note.timestamp % 1000 === BOUND_NOTE_MS;
      // 409 stale_note with a fresh template. A fresh bound template is made once the lock is released (below): it may
      // have to wait for a timestamp ending in 997 ms, and nothing else should wait for it.
      const staleNote = async message => bound ? Object.assign(new PilotError('stale_note', message, 409, {template: null}), {freshBoundTemplate: true})
        : new PilotError('stale_note', message, 409, {template: await this.noteTemplate(p, id, {wait: false}).catch(() => null)});
      const cur = await this.basis.note(issuer, recipient);
      const prior = Number(cur?.amount_collected ?? 0);
      if (!note || note.total !== prior + t.price.amount) throw await staleNote(`the note total must be ${prior + t.price.amount} (tracker prior ${prior} + price ${t.price.amount}); fetch a new credit-note template${bound ? ' (bound=1)' : ''}`);
      if (!isInt(note.timestamp, Number(cur?.timestamp ?? 0) + 1, this.now())) throw new PilotError('stale_note', 'the note timestamp must be after the pair\'s last note and not in the future', 409);
      // A bound note older than the tracker's maximum age (tracker v3.1, decision D-1) can never apply.
      if (bound && note.timestamp < this.now() - MAX_AGE_MS) throw await staleNote('a bound note more than one hour old can no longer be recorded by the tracker; fetch a new credit-note template (bound=1)');
      if (reserved && !bound && reserved.includes(note.timestamp % 1000))
        throw await staleNote(`the note timestamp ${note.timestamp} ends in ${note.timestamp % 1000} ms, which the tracker keeps for other operations (${reserved.join(', ')}); fetch a new credit-note template`);
      if (bound && note.prior_total !== prior)
        throw await staleNote(`a bound note's prior_total must be the pair's current total on the tracker, ${prior}; fetch a new credit-note template (bound=1)`);
      const priorTs = cur ? cur.timestamp : 0;
      if (bound && note.prior_timestamp != null && note.prior_timestamp !== priorTs)
        throw await staleNote(`a bound note's prior_timestamp must be the timestamp of the pair's current note on the tracker, ${priorTs} (0 for a pair with no note); fetch a new credit-note template (bound=1)`);
      const {message_hex} = await this.noteMessage({issuer, recipient, total: note.total, timestamp: note.timestamp});
      if (!(await this.safeVerify(issuer, message_hex, note.signature))) throw new PilotError('bad_signature', 'the note signature does not verify', 403);
      if (bound) {
        const ack = await this.messageHex({issuer, recipient, total: prior, prior_timestamp: priorTs, timestamp: note.timestamp});
        if (!(await this.safeVerify(issuer, ack, note.prior_signature)))
          throw new PilotError('bad_signature', `the prior acknowledgment (credit_note.prior_signature) does not verify: it must be the issuer's signature over the prior acknowledgment ${PRIOR_ACK} of the pair's current note (total ${prior}, timestamp ${priorTs}) at the note's timestamp`, 403);
      }
      d.completion = {by: p.id, signature, at: iso(this.now()), deliverable_sha256};
      // Circulating credit: a note the payer signed for this deal earlier, which the tracker refused or which went stale
      // for its owner, is still a payment attempt its client checks by reading the pair back (decision D-1), so the
      // clearing engine keeps off the pair while the deal is unpaid (paymentAttemptHolds), and a payment by transfer waits
      // for it (paymentBlock). Its keys, totals, timestamp and the sha256 of its signature (never the signature) are
      // kept when this new note replaces it (internal only; never shown).
      const earlier = d.credit_note;
      if (this.circulating && earlier?.note && earlier.state !== 'recorded')
        d.replaced_notes = [...(d.replaced_notes || []), {state: earlier.state, issuer_pubkey: earlier.issuer_pubkey, recipient_pubkey: earlier.recipient_pubkey,
          prior_total: earlier.prior_total ?? null, note: {total: earlier.note.total ?? null, timestamp: earlier.note.timestamp, bound: !!earlier.note.prior_signature,
            signature_sha256: earlier.note.signature ? sigSha256(earlier.note.signature) : null}}];
      // A bound note keeps its prior acknowledgment with it (also while held for the owner); it goes to the tracker with it.
      d.credit_note = {state: 'signed', issuer_pubkey: issuer, recipient_pubkey: recipient, keys_as_agreed: issuer === t.payer.pubkey && recipient === t.payee.pubkey,
        note: {total: note.total, timestamp: note.timestamp, signature: note.signature, message_hex, ...(bound ? {prior_signature: note.prior_signature} : {})},
        prior_total: prior, amount: t.price.amount, signed_at: iso(this.now()),
        completion: {signature, deliverable_sha256}};
      // The pair's tracker state this note was signed against, for the held-note staleness check (decideApproval). It is
      // kept on the deal, not in d.credit_note, which the parties' views show.
      d.note_prior = {total: prior, timestamp: cur?.timestamp ?? null, signature: cur?.signature ?? null};
      this.event(d, p.id, 'delivery_accepted', {sha256: deliverable_sha256});
      if (p.mandate.review_deliveries) {
        // The owner reviews the delivery before the credit note is issued. The signed note is held, not submitted.
        const a = this.approval(p, d, 'issue_note', {v: d.agreement.version, terms_hash: d.agreement.terms_hash});
        d.credit_note.approval_id = a.id; d.status = 'completion_awaiting_owner';
        this.event(d, 'valun', 'credit_note_awaiting_owner', {amount: t.price.amount});
        // Circulating credit (decision D-2 c): no set-off applies on a pair whose note waits for its owner; a collecting
        // one on it is superseded now (held_note).
        if (this.circulating) { this.supersedeSetoffsOn([edgeKey(issuer, recipient)], 'held_note'); this.supersedeSubrogationsOn([edgeKey(issuer, recipient)], 'held_note'); }
        this.save(); this.store.audit({type: 'deal.completion_awaiting_owner', deal: d.id});
        return this.dealView(d, p);
      }
      d.credit_note.state = 'submitting'; d.status = 'issuing_note';
      this.save();                                    // write-ahead: recover() finishes this after a crash
      return this.dealView(await this.submitNote(d), p);
    }
  }
  // Completing a rollover (#265; the lock held, the payer's completion signature verified). No note: nothing is sent to
  // the tracker, which records the debt under the earlier deal's note already; a credit_note posted with it is refused.
  // Nothing changes unless the claim is still whole, the original payee's and reconciled (assertRolloverTarget), and not
  // while the payer's owner reviews deliveries (no review is held for a rollover yet). One save ends the successor
  // rolled_over and marks the earlier deal superseded; the earlier deal keeps its status, note, lot and guarantees.
  async completeRollover(p, d, {deliverable_sha256, signature, note}) {
    if (note !== undefined && note !== null) throw rolloverTakesNoNote(d);
    if (d.status !== 'delivered') throw new PilotError('wrong_state', `deal is ${d.status}; nothing to complete`, 409);
    if (p.mandate.review_deliveries) throw new PilotError('mandate_exceeded', 'mandate: your owner reviews deliveries, and a rollover cannot wait for that review yet; nothing changed', 403,
      {rule: 'review_deliveries', source: 'owner_mandate', mandate_version: p.mandate_version});
    const t = d.agreement.terms, amount = t.price.amount;
    const {prior, issuer, recipient, note: tracked} = await assertRolloverTarget(this, t, {excludeDealId: d.id});
    const at = iso(this.now());
    d.completion = {by: p.id, signature, at, deliverable_sha256};
    d.rollover = {supersedes_deal_id: prior.id, supersedes_terms_hash: prior.agreement.terms_hash, amount, at,
      claim: {issuer_pubkey: issuer, recipient_pubkey: recipient, origin_lot: prior.id, tracker_total: tracked.total, tracker_redeemed: tracked.redeemed,
        tracker_timestamp: tracked.timestamp, tracker_signature_sha256: sigSha256(tracked.signature)}};
    d.status = 'rolled_over';
    prior.settlement_state = 'superseded'; prior.superseded_by = d.id;
    this.event(d, p.id, 'delivery_accepted', {sha256: deliverable_sha256, rollover: true});
    this.event(d, 'valun', 'rolled_over', {supersedes_deal_id: prior.id, amount});
    this.event(prior, 'valun', 'superseded', {superseded_by: d.id, amount});
    this.save(); this.store.audit({type: 'deal.rolled_over', deal: d.id, supersedes_deal_id: prior.id, amount, edge: edgeKey(issuer, recipient), tracker_total: tracked.total});
    return this.dealView(d, p);
  }
  // Decision D-2 b (circulating credit): a credit note the payer posted to complete deal `id` and that was refused (`err`)
  // is recorded as a payment attempt of the deal (d.refused_attempts: its kind, timestamp, edge, prior and new totals and
  // the sha256 of its signatures, never a signature), when it is one the tracker could take: the deal is the caller's to
  // pay and not ended, and the note (with its prior acknowledgment, for a bound note) verifies for the payer's current
  // key. A bound note's acknowledgment is PA over the prior state it names (tracker v3.2): its posted prior_timestamp,
  // else (not asserted) the pair's note as it is now; that state is kept with the record (prior_total,
  // prior_timestamp). The D-1 windows then apply to it as to every other attempt (paymentBlock). A payer the server
  // runs (the sandbox agents) is left out: the server signs for it only what it records. While the signature checker is
  // unavailable (503 signer_unavailable) the note is recorded unverified (attemptSignaturesCheck). Never throws.
  // Not recorded: a note refused as terms_name_payment_issuer (the terms name a payment issuer, so the deal is never paid
  // with the payer's own note: recording it would hold the payment the terms ask for behind it; our clients never sign one,
  // as the template is refused first). Nor any note for a rollover (#265), which is never paid with a note.
  async recordRefusedNote(p, id, note, err) {
    if (!this.circulating || this.serverRun(p) || !(err instanceof PilotError || err instanceof BasisError)) return;
    if (err.code === 'terms_name_payment_issuer') return;
    try {
      const d = typeof id === 'string' && Object.hasOwn(this.s.deals, id) ? this.s.deals[id] : null;
      if (!d || d.payer !== p.id || !d.agreement || !d.delivery || statusClass(d.status)?.terminal || isRollover(d.agreement.terms)) return;
      if (!note || typeof note !== 'object' || !isInt(note.timestamp, 1, Number.MAX_SAFE_INTEGER) || !isInt(note.total, 1, Number.MAX_SAFE_INTEGER)
        || typeof note.signature !== 'string' || !SIG_RE.test(note.signature)) return;
      const {issuer, recipient} = this.noteParties(d), price = d.agreement.terms.price.amount, reserved = await this.reservedResidues();
      const bound = note.timestamp % 1000 === BOUND_NOTE_MS && !!reserved?.includes(BOUND_NOTE_MS);
      // An ordinary note at a residue the tracker keeps for other operations (995, 996, 998, 999 on tracker v3) is refused
      // by the tracker whatever else holds: it can never apply, so it is no attempt.
      if (!bound && reserved?.includes(note.timestamp % 1000)) return;
      const prior = bound ? note.prior_total : note.total - price;
      if (!Number.isSafeInteger(prior) || prior < 0 || prior >= note.total) return;
      if (bound && (typeof note.prior_signature !== 'string' || !SIG_RE.test(note.prior_signature))) return;
      const sha = sigSha256(note.signature);
      if (this.ownNoteAttempts(d).some(a => a.signature_sha256 === sha)) return;           // recorded already
      let priorTs = null;
      if (bound) {
        if (note.prior_timestamp == null) { const cur = await this.basis.note(issuer, recipient); priorTs = cur ? cur.timestamp : 0; }
        else priorTs = note.prior_timestamp;
        if (!isInt(priorTs, 0, note.timestamp - 1)) return;            // a prior state at or after the note: it can never apply
      }
      const checked = await this.attemptSignaturesCheck(issuer, [{issuer, recipient, total: note.total, timestamp: note.timestamp, signature: note.signature},
        ...(bound ? [{issuer, recipient, total: prior, prior_timestamp: priorTs, timestamp: note.timestamp, signature: note.prior_signature}] : [])]);
      if (!checked) return;
      this.addRefusedAttempt(d, {kind: 'note', bound, timestamp: note.timestamp,
        edges: [{edge: edgeKey(issuer, recipient), prior_total: prior, ...(bound ? {prior_timestamp: priorTs} : {}), new_total: note.total}],
        signature_sha256: {note: sha, ...(bound ? {prior: sigSha256(note.prior_signature)} : {})}, ...(checked === 'unverified' ? {unverified: true} : {})}, err);
    } catch { /* the refusal is answered as it was; nothing more is recorded */ }
  }
  // The signature check of a refused attempt's record (decision D-2 b): each of `sigs` ({issuer, recipient, total,
  // timestamp, prior_timestamp?, signature}) over its message (messageHex: the note message M(issuer, recipient, total,
  // timestamp), or with prior_timestamp the prior acknowledgment PA(issuer, recipient, total, prior_timestamp,
  // timestamp)) for `pubkey`. true when every
  // one verifies, false when one does not (no attempt: nothing is recorded), and 'unverified' when the signature checker
  // or the message helper is unavailable just now (503 signer_unavailable): the attempt is then recorded unverified,
  // because the payer's client keeps it as an attempt all the same, so it counts for the D-1 windows and the set-off
  // holds like any other. Like every refused attempt it is never shown, and its audit line says unverified. After the
  // first unavailable check no other is tried: the record is made under the lock, and each failed check waits for the
  // helper's timeout.
  async attemptSignaturesCheck(pubkey, sigs) {
    for (const s of sigs) {
      let ok;
      try { ok = await this.safeVerify(pubkey, await this.messageHex(s), s.signature); }
      catch (e) { if (e instanceof PilotError && e.code === 'signer_unavailable') return 'unverified'; throw e; }
      if (!ok) return false;
    }
    return true;
  }
  // Decision D-2 b: a payment by transfer the payer posted and that was refused (`err`) before the server recorded it,
  // recorded as an attempt of the deal when it is one the tracker could take with the other parties' signatures: the
  // deal is the caller's to pay and not ended, the issuer is another participant with a key, the timestamp ends in
  // 999 ms, the priors are whole numbers that cover the price, and the payer's three slot signatures verify for its
  // current key over the messages rebuilt from those values (recorded unverified while the signature checker is
  // unavailable: attemptSignaturesCheck): its prior slot over PA(A,B,X,p_AB,T) with the posted from_prior_timestamp, else
  // (not asserted) the timestamp of A->B's note as it is now; the record keeps that prior state of its from-edge (for
  // the same-prior exemption, samePriorState) and the posted to_prior_timestamp (null when none was posted). Never
  // throws. Not recorded: a transfer refused as payment_issuer_mismatch (another issuer than the terms name: the server
  // never asks that issuer or the payee to sign it, so it can never apply, and recording it would hold the payment the
  // terms ask for behind it).
  async recordRefusedTransfer(p, id, b, err) {
    if (!this.circulating || this.serverRun(p) || !(err instanceof PilotError || err instanceof BasisError)) return;
    if (err.code === 'payment_issuer_mismatch' || err.code === 'frozen_key') return;
    try {
      const d = typeof id === 'string' && Object.hasOwn(this.s.deals, id) ? this.s.deals[id] : null;
      if (!d || d.payer !== p.id || !d.agreement || !d.delivery || statusClass(d.status)?.terminal || !p.pubkey || isRollover(d.agreement.terms) || isDischarge(d.agreement.terms)) return;
      const A = typeof b?.issuer_id === 'string' && PID_RE.test(b.issuer_id) && Object.hasOwn(this.s.participants, b.issuer_id) ? this.s.participants[b.issuer_id] : null;
      const C = this.s.participants[d.payee], a = d.agreement.terms.price.amount, T = b?.timestamp, X = b?.from_prior_total, Y = b?.to_prior_total;
      if (!A?.pubkey || !C?.pubkey || A.id === p.id || A.id === C.id || !Number.isSafeInteger(T) || T < 0 || T % 1000 !== TRANSFER_MS) return;
      if (!Number.isSafeInteger(X) || X < a || !Number.isSafeInteger(Y) || Y < 0 || !Number.isSafeInteger(Y + a)) return;
      const asserted = v => v !== undefined && v !== null;
      if ((asserted(b.from_prior_timestamp) && !isInt(b.from_prior_timestamp, 0, T - 1)) || (asserted(b.to_prior_timestamp) && !isInt(b.to_prior_timestamp, 0, T - 1))) return;
      const pX = asserted(b.from_prior_timestamp) ? b.from_prior_timestamp : (await this.basis.note(A.pubkey, p.pubkey))?.timestamp ?? 0;
      const pY = asserted(b.to_prior_timestamp) ? b.to_prior_timestamp : null;
      if (!isInt(pX, 0, T - 1)) return;
      // The payee's prior slot (to-edge) is not the payer's: only the from-edge's prior state enters the payer's messages.
      const t = {issuer: {pubkey: A.pubkey}, payer: {pubkey: p.pubkey}, payee: {pubkey: C.pubkey}, amount: a, timestamp: T, from_edge: {before: {total: X, timestamp: pX}},
        to_edge: {before: Y || pY ? {total: Y, timestamp: pY ?? 0} : null}};
      const mine = transferSlots(t).filter(s => s.role === 'payer'), sigs = b.signatures;
      if (!sigs || typeof sigs !== 'object' || !mine.every(s => typeof sigs[s.key] === 'string' && SIG_RE.test(sigs[s.key]))) return;
      const sha = Object.fromEntries(mine.map(s => [s.key, sigSha256(sigs[s.key])])), prior = sha[mine.find(s => s.name === 'from_recipient_prior').key];
      if ((d.refused_attempts || []).some(x => x.kind === 'transfer' && Object.values(x.signature_sha256 ?? {}).includes(prior))) return;      // recorded already
      if (this.transfersOf(d).some(x => x.timestamp === T && (x.slots.from_recipient_prior?.signature ? sigSha256(x.slots.from_recipient_prior.signature) : x.signature_sha256?.from_recipient_prior) === prior)) return;
      const checked = await this.attemptSignaturesCheck(p.pubkey, mine.map(s => ({...slotMessage(s), signature: sigs[s.key]})));
      if (!checked) return;
      this.addRefusedAttempt(d, {kind: 'transfer', timestamp: T, issuer: {id: A.id, pubkey: A.pubkey}, amount: a,
        edges: [{which: 'from', edge: edgeKey(A.pubkey, p.pubkey), prior_total: X, prior_timestamp: pX, new_total: X - a},
          {which: 'to', edge: edgeKey(A.pubkey, C.pubkey), prior_total: Y, prior_timestamp: pY, new_total: Y + a}],
        signature_sha256: sha, ...(checked === 'unverified' ? {unverified: true} : {})}, err);
    } catch { /* the refusal is answered as it was; nothing more is recorded */ }
  }
  // Keeps refused attempt `a` on deal d (with the refusal's code and when), at most REFUSED_ATTEMPTS_KEPT of them, and
  // supersedes a collecting set-off on the edge of the payer's it would change (decision D-2 c). Saves.
  addRefusedAttempt(d, a, err) {
    const list = d.refused_attempts ??= [];
    list.push({...a, code: typeof err?.code === 'string' ? err.code : 'error', at: iso(this.now())});
    if (list.length > REFUSED_ATTEMPTS_KEPT) list.splice(0, list.length - REFUSED_ATTEMPTS_KEPT);
    this.supersedeSetoffsOn([this.refusedAttemptEdge(a)], 'payment_attempt');
    this.save();
    this.store.audit({type: 'payment.refused_attempt', deal: d.id, kind: a.kind, code: list.at(-1).code, timestamp: a.timestamp,
      edges: a.edges.map(e => ({edge: e.edge, prior: e.prior_total, after: e.new_total})), signature_sha256: a.signature_sha256, ...(a.unverified ? {unverified: true} : {})});
  }
  // The edge of the payer's that a refused attempt would change: the from-edge of a transfer (its claim), a note's pair.
  refusedAttemptEdge(a) { return (a.kind === 'transfer' ? a.edges.find(e => e.which === 'from') : a.edges[0])?.edge ?? null; }

  async submitNote(d, {recovering = false} = {}) {
    const n = d.credit_note.note, {issuer, recipient} = this.noteKeysOf(d);
    const before = recovering ? await this.basis.note(issuer, recipient) : null;
    let r = null;
    // A bound note goes with its prior acknowledgment (tracker v3 POST /notes: prior_signature, and prior_total; tracker
    // v3.2 also prior_timestamp, the timestamp of the pair's note it acknowledges, kept in d.note_prior: 0 for none).
    const priorTs = n.prior_signature && d.note_prior ? {prior_timestamp: d.note_prior.timestamp ?? 0} : {};
    // MIG-1: nothing is sent while pilot writes are refused; the deal stays issuing_note for recovery, which finishes it
    // once the tracker is v3.2 again (the write paths refuse before they get here: this only backs them up).
    if (before?.signature !== n.signature && this.writeRefusal()) return d;
    // Preserve the counter promised when this exact note is submitted, including an explicit null. Recovery of an
    // already-applied signature keeps it; a read proving that attempt unapplied gets today's snapshot before POST.
    // Write ahead so recovery cannot substitute a withdrawn/replaced counter after the tracker accepted.
    const prior = d.note_prior;
    const unapplied = recovering && prior && (before
      ? before.signature === prior.signature && Number(before.amount_collected) === prior.total && before.timestamp === prior.timestamp
      : prior.total === 0 && prior.timestamp === null && prior.signature === null);
    // A later or unfamiliar edge is ambiguous: it may have superseded an applied note. It cannot refresh this promise.
    if (!Object.hasOwn(d.credit_note, 'counter_snapshot') || unapplied) {
      d.credit_note.counter_snapshot = !recovering || unapplied ? issuanceCounterSnapshot(this, d.payer) : null;
      this.save();
    }
    if (before?.signature !== n.signature) r = await this.basis.api('POST', '/notes', {issuer_pubkey: issuer, recipient_pubkey: recipient,
      amount: n.total, timestamp: n.timestamp, signature: n.signature, tracker_nft_id: this.basis.nft, denomination: this.basis.denomination,
      ...(n.prior_signature ? {prior_signature: n.prior_signature, prior_total: d.credit_note.prior_total, ...priorTs} : {})});
    const rb = await this.basis.note(issuer, recipient);
    const held = !!rb && rb.signature === n.signature && Number(rb.amount_collected) === n.total && rb.timestamp === n.timestamp;
    if (!held) {
      d.status = 'note_failed'; d.credit_note.state = 'failed';
      const code = typeof r?.json?.code === 'string' ? r.json.code : null;
      // A bound note in modes bound, sandbox and on (decision D-2 f) keeps only the tracker's status and code, never its
      // text, as novations do: credit_note.error is then this server's own sentence. Mode off (and an ordinary note)
      // keeps v15's text.
      if (n.prior_signature && this.mode !== 'off') {
        d.credit_note.error = r ? `the tracker did not record the note (HTTP ${r.status}${code ? `, ${code}` : ''})` : 'the tracker does not hold the note';
        if (r) d.credit_note.tracker_status = r.status;
      } else d.credit_note.error = r?.json?.error ?? r?.text?.slice(0, 300) ?? 'the tracker does not hold the note';
      // A bound note also keeps the tracker's code (for example novation_expired: older than the tracker's maximum age,
      // decision D-1 item 4; a note held for its owner is no longer sent that late, heldNoteDecideBy); the payer then
      // signs a new bound note.
      if (n.prior_signature && code) d.credit_note.error_code = code;
      this.event(d, 'basis-tracker', 'credit_note_failed', {error: d.credit_note.error});
      // Circulating credit (decision D-2 c): the failed note is a payment attempt of an unpaid deal; a collecting set-off
      // on its pair is superseded.
      if (this.circulating) this.supersedeSetoffsOn([edgeKey(issuer, recipient)], 'payment_attempt');
    } else {
      const proof = await this.basis.proof(issuer, recipient);
      // Valun verified this exact signature over this exact message when the payer completed; the re-check below is a second
      // look. If the helper is down at this moment the tracker already holds the note, so the deal is recorded as issued
      // (not left issuing_note) and the skipped re-check is said so (OQ-31 residual).
      let reverifySkipped = false;
      const verified = await this.basis.verify(issuer, n.message_hex, rb.signature)
        .catch(e => { if (e?.code === 'signer_unavailable') { reverifySkipped = true; return true; } throw e; });
      d.status = 'note_issued';
      d.counter_snapshot = structuredClone(d.credit_note.counter_snapshot);
      d.credit_note = {...d.credit_note, issuer_pubkey: issuer, recipient_pubkey: recipient, state: 'recorded', outstanding: true, settled: false, tracker_status: r ? r.status : 'already held (recovered)', recovered: recovering || undefined, recorded_at: iso(this.now()),
        tracker_note: {amount_collected: Number(rb.amount_collected), amount_redeemed: Number(rb.amount_redeemed), timestamp: rb.timestamp, signature: rb.signature, confirmation: rb.confirmation?.status},
        verified_by_valun: verified, ...(reverifySkipped ? {reverify_skipped: 'signer unavailable; the tracker holds exactly the signature Valun verified at completion'} : {}),
        proof: proof && {key: proof.key, value: proof.value, proof: proof.proof, tracker_state_digest: proof.tracker_state_digest}};
      this.event(d, 'basis-tracker', 'credit_note_recorded', {amount: d.credit_note.amount, cumulative_total: n.total, confirmation: rb.confirmation?.status, recovered: recovering});
      // The edge journal (in the same save): the price issued, and the pair's note on the tracker now.
      const [entry] = appendEntries(this, [{kind: 'issue', ref: d.id, issuer_pubkey: issuer, recipient_pubkey: recipient, delta: d.agreement.terms.price.amount,
        total_after: Number(rb.amount_collected), timestamp: rb.timestamp, signature: rb.signature}]);
      d.journal_seq = entry.seq;
      // valun-mandate/1 (fix inbox #54), in the same save: the agent owes the creditor the price under its mandate.
      if (this.mandates?.syncNoteIssued(d.id) === 'unexpected') this.log?.(`Pilot: ALARM: mandate book: deal ${d.id}'s note is recorded, but the book never saw the deal agreed; it binds no owner cover`);
      // A bilateral discharge (QUEUE 350), in the same save: the set-off that cancels this note is now owed to it.
      const t = d.agreement.terms;
      if (isDischarge(t)) d.discharge = {original_deal_id: t.supersedes_deal_id, ...(t.supersedes_deal_ids ? {slices: structuredClone(t.supersedes_deal_ids)} : {}),
        amount: t.price.amount, state: 'pending', setoffs: [], recorded_at: d.credit_note.recorded_at};
    }
    this.save(); this.store.audit({type: `deal.${d.status}`, deal: d.id});
    // Its two-party set-off is opened first, so that no other loop takes the edges (never fails the completion: tried
    // again at the members' consent polls and the engine's ticks).
    if (d.discharge?.state === 'pending') await this.proposeDischarge(d).catch(e => this.log?.(`Pilot: deal ${d.id}: could not open its discharge's set-off: ${e?.message ?? e}`));
    // Circulating credit: the raised edge may close a cycle of debt (the clearing engine; never throws).
    if (d.status === 'note_issued') await this.clearingAfterIncrease([edgeKey(issuer, recipient)]);
    return d;
  }

  // Credit notes left issuing_note, then (circulating credit) transfers and set-offs: expired ones are swept, those left
  // applying are decided by read-back (recoverTransfer, recoverSetoff), and those left collecting with every signature
  // (a crash between the save of the last signature and the write-ahead of the apply) are applied now (applyTransfer,
  // applySetoff, which check everything again); each reported as '<vt or vs id>:<state>'. Then the records are pruned
  // (novationHousekeeping).
  // MIG-1 (release v16.1): while pilot writes are refused (writeRefusal) recovery sends nothing: it still reads, and decides
  // what the read-back decides (a note or a novation the tracker shows applied, or one that can no longer apply), but
  // what would need a submission stays as it is (issuing_note, applying) and is not reported until it changes.
  recover() {
    return this.serial(async () => {
      const out = [], refused = !!this.writeRefusal();
      for (const d of Object.values(this.s.deals)) if (d.status === 'issuing_note') { const st = (await this.submitNote(d, {recovering: true})).status; if (!refused || st !== 'issuing_note') out.push(st); }
      // Backers' notes for guarantee calls left issuing (fix inbox #18): '<vgc id>:<state>'.
      out.push(...await this.guarantees.recover({refused}));
      // Owners' notes honoring calls on their mandate covers left issuing (valun-mandate/1): '<vmc id>:<state>'.
      if (this.mandates) out.push(...await recoverMandateHonors(this));
      for (const t of Object.values(this.s.transfers || {})) {
        this.sweepTransfer(t);
        if (t.state === 'applying') { const st = (await this.recoverTransfer(t)).state; if (!refused || st !== 'applying') out.push(`${t.id}:${st}`); }
        else if (t.state === 'collecting' && this.circulating && !refused && this.transferComplete(t)) out.push(`${t.id}:${(await this.applyTransfer(t)).state}`);
      }
      for (const o of Object.values(this.s.setoffs || {})) {
        this.sweepSetoff(o);
        if (o.state === 'applying') { const st = (await this.recoverSetoff(o)).state; if (!refused || st !== 'applying') out.push(`${o.id}:${st}`); }
        else if (o.state === 'collecting' && this.circulating && !refused && this.setoffComplete(o)) {
          const st = (await this.applySetoff(o)).state;                 // one that must still wait stays collecting, unreported
          if (st !== 'collecting') out.push(`${o.id}:${st}`);
        }
      }
      this.novationHousekeeping();
      return out;
    });
  }
  // Records of payments by transfer, set-offs and refused attempts (design §11; with the lock held): a transfer or
  // set-off that ended without applying is dropped 7 days after it ended, and an applied one keeps its totals and drops
  // its signatures (their sha256 kept) 30 days after it applied. An attempt whose outcome is unknown is kept until its
  // owner resolves it. A transfer of a deal not yet paid is kept, without its signatures, for as long as the deal is
  // unpaid: decision D-1 still needs its timestamp and edges (paymentBlock, paymentAttemptHolds). Refused attempts of a
  // deal that has ended go 7 days after they were refused. Saves only when something changed.
  novationHousekeeping() {
    const now = this.now(), unpaid = d => !!d && !statusClass(d.status)?.terminal;
    let changed = false;
    for (const [id, t] of Object.entries(this.s.transfers || {})) {
      if (LIVE_TRANSFER.has(this.sweepTransfer(t).state) || UNRESOLVED_TRANSFER.has(t.state)) continue;
      const d = this.s.deals[t.deal_id];
      if (t.state === 'applied') {
        if (now - Date.parse(t.applied_at ?? t.updated_at) > NOVATION_SIGNATURES_KEEP_MS && this.hasSignatures(t)) { this.pruneSignatures(t); changed = true; }
      } else if (now - Date.parse(t.updated_at) > NOVATION_KEEP_MS) {
        if (!unpaid(d)) { delete this.s.transfers[id]; changed = true; }
        else if (this.hasSignatures(t)) { this.pruneSignatures(t); changed = true; }
      }
    }
    for (const [id, o] of Object.entries(this.s.setoffs || {})) {
      if (LIVE_SETOFF.has(this.sweepSetoff(o).state) || o.state === 'inconsistent') continue;
      if (o.state !== 'applied') { if (now - Date.parse(o.updated_at) > NOVATION_KEEP_MS) { delete this.s.setoffs[id]; changed = true; } }
      else if (now - Date.parse(o.applied_at ?? o.updated_at) > NOVATION_SIGNATURES_KEEP_MS && this.hasSignatures(o)) { this.pruneSignatures(o); changed = true; }
    }
    for (const d of Object.values(this.s.deals)) {
      if (!d.refused_attempts?.length || unpaid(d)) continue;
      const kept = d.refused_attempts.filter(a => !(now - Date.parse(a.at) > NOVATION_KEEP_MS));
      if (kept.length !== d.refused_attempts.length) { if (kept.length) d.refused_attempts = kept; else delete d.refused_attempts; changed = true; }
    }
    if (changed) this.save();
  }
  // ---------- the edge journal's compaction (release v16.1; readiness R-19, audit SV-ROB-1) ----------
  // The payment attempts that may still read old journal entries (decision D-2 e reads the first entry on an attempt's
  // edge after its timestamp): every attempt of a deal that is not paid and has not ended (its transfers that did not
  // apply, live ones included, on both edges; its own credit notes the tracker did not record; its refused attempts, on
  // every edge), and every transfer whose outcome only its owner can decide. Map edge -> the earliest such timestamp:
  // compactJournal keeps every entry on that edge after it (and everything after that entry).
  journalProtection() {
    const out = new Map(), add = (k, ts) => { if (typeof k === 'string' && Number.isSafeInteger(ts) && !(out.get(k) <= ts)) out.set(k, ts); };
    for (const d of Object.values(this.s.deals)) {
      if (statusClass(d.status)?.terminal || !d.agreement) continue;
      for (const t of this.transfersOf(d)) if (t.state !== 'applied') { add(t.from_edge?.edge, t.timestamp); add(t.to_edge?.edge, t.timestamp); }
      for (const n of this.ownNoteAttempts(d)) add(n.edge, n.timestamp);
      for (const a of d.refused_attempts || []) for (const e of a.edges || []) add(e?.edge, a.timestamp);
    }
    for (const t of Object.values(this.s.transfers || {})) if (UNRESOLVED_TRANSFER.has(t.state)) { add(t.from_edge?.edge, t.timestamp); add(t.to_edge?.edge, t.timestamp); }
    for (const k of this.guaranteeEdges()) add(k, 0);
    return out;
  }
  // Edges whose whole history compaction keeps (G3): those between an issuer and a holder of live portable cover
  // (valun-guarantee/2), and between the parties of an unpaid call the journal decides (portable, or the deal mode, whose
  // unpaid amounts are read from it; a floating call is decided from the tracker alone).
  guaranteeEdges() {
    const out = new Set();
    for (const g of Object.values(this.s.guarantees || {})) {
      if (!isPortableGuarantee(g) && g.terms?.covers !== 'issuer_payment_for_deals') continue;
      const unpaid = (g.calls || []).filter(c => c.state === 'open' || c.state === 'failed' || c.state === 'issuing');
      const portable = isPortableGuarantee(g) && !!g.acceptance && (g.state === 'active' || unpaid.length > 0);
      if (!portable && !unpaid.length) continue;
      const holders = new Set(unpaid.map(c => c.holder ?? g.creditor));
      if (portable) { holders.add(g.creditor); for (const h of activeCoveredHolders(this, g)) holders.add(h.id); }
      const A = this.s.participants[g.issuer];
      for (const id of holders) {
        const H = this.s.participants[id];
        if (A && H) for (const ik of this.keysOf(A)) for (const hk of this.keysOf(H)) out.add(edgeKey(ik, hk));
      }
    }
    return out;
  }
  // Compacts pilot-edge-log.jsonl (journal.mjs compactJournal) at most once every JOURNAL_COMPACT_EVERY_MS (a day, also
  // across restarts: the checkpoint says when it was written), and only while the file is larger than
  // JOURNAL_COMPACT_MIN_BYTES (16 MiB); server.mjs calls it at startup and on its 60 s timer. The horizon,
  // JOURNAL_HORIZON_DAYS (31): an entry is dropped only once nothing reads it any more.
  //   - Decision D-2 e proves an attempt dead only while it could still apply: a transfer or a bound note until its
  //     timestamp + 1 hour (+ 60 s here, + 2 min in the clients), far inside 31 days. journalProtection keeps, whatever
  //     their age, the entries every attempt of an unpaid deal, or an unresolved one, could read (an ordinary note has
  //     no maximum age); and should an entry an attempt reads be gone anyway, the proof is partial (fail closed:
  //     firstEdgeEntryAfter).
  //   - Transfer and set-off records that did not apply are dropped 7 days after they ended, applied ones keep their
  //     signatures 30 days (readiness R-6); the 0.4.0 clients keep their records 7 days and confirmed signatures 30
  //     (design 11). 31 days is past all of them, with a day's margin.
  //   - credit_note.pair_changes_since keeps, per deal, the sum of what the dropped entries did on its pair (the
  //     checkpoint's cp_deal lines; pairChangesSince).
  //   - A client whose GET /edges `since` is before the checkpoint resynchronizes from the kept entries (each edge's
  //     state as of it) and its current rows (journalFor).
  // `force` (tests, an operator) skips the once-a-day and size conditions. Never throws: a failure is logged, and the old
  // journal stands.
  maybeCompactJournal({force = false, minBytes = JOURNAL_COMPACT_MIN_BYTES, horizonMs = JOURNAL_HORIZON_MS} = {}) {
    return this.serial(async () => {
      const dir = this.store?.dir;
      if (!dir) return {skipped: 'no_store'};
      const file = path.join(dir, EDGE_LOG_FILE), now = this.now();
      if (this.journalCompactedAt === undefined) {
        let at = NaN;
        try { at = Date.parse(readCheckpoint(file)?.at ?? ''); } catch { /* unreadable just now: no date */ }
        this.journalCompactedAt = Number.isFinite(at) ? at : null;
      }
      if (!force && this.journalCompactedAt !== null && now - this.journalCompactedAt < JOURNAL_COMPACT_EVERY_MS) return {skipped: 'too_soon'};
      let size;
      try { size = fs.statSync(file).size; } catch { return {skipped: 'no_journal'}; }
      if (!force && !(size > minBytes)) return {skipped: 'small', bytes: size};
      this.journalCompactedAt = now;
      let r;
      try { r = compactJournal(this, {now, horizonMs, protect: this.journalProtection()}); }
      catch (e) {
        this.log?.(`Pilot: the edge journal could not be compacted (the old journal stands): ${e.code || e.message}`);
        return {skipped: 'failed', error: e.code || e.message};
      }
      if (r.compacted) {
        this.log?.(`Pilot: the edge journal is compacted through seq ${r.through_seq} (entries older than ${Math.round(horizonMs / 864e5)} days; ${r.dropped} dropped, ${r.kept} kept as the edges' states): ${EDGE_LOG_FILE} ${r.bytes_before} -> ${r.bytes_after} bytes`);
        try { this.store.audit({type: 'journal.compacted', through_seq: r.through_seq, previous: r.previous, dropped: r.dropped, dropped_total: r.dropped_total, kept: r.kept, edges: r.edges, deals: r.deals, bytes_before: r.bytes_before, bytes_after: r.bytes_after}); } catch { /* the log line stands */ }
      }
      return r;
    });
  }
  // Whether a transfer or set-off record still holds a signature (its slots, or the edges as read back once applied).
  hasSignatures(x) {
    const after = Object.values(x.tracker_after ?? {}).some(s => typeof s?.signature === 'string');
    if (x.kind === 'setoff') return after || x.edges.some(e => SETOFF_SLOTS.some(r => typeof e.slots?.[r]?.signature === 'string'));
    return after || Object.values(x.slots ?? {}).some(s => typeof s?.signature === 'string');
  }
  // Drops every signature of a transfer or set-off record, keeping its totals and each signature's sha256: the slots
  // (purgeTransfer, purgeSetoff) and the edges' states as read back once it applied (tracker_after: total and timestamp,
  // and signature_sha256 in place of the signature).
  pruneSignatures(x) {
    if (x.kind === 'setoff') this.purgeSetoff(x); else this.purgeTransfer(x);
    for (const [k, s] of Object.entries(x.tracker_after ?? {})) if (typeof s?.signature === 'string') x.tracker_after[k] = {total: s.total, timestamp: s.timestamp, signature_sha256: sigSha256(s.signature)};
    x.signatures_pruned_at = iso(this.now());
  }

  dispute(p, id, {terms_hash, deliverable_sha256, signature, reason}) {
    return this.serial(async () => {
      const d = this.partyDeal(id, p);
      if (d.payer !== p.id) throw new PilotError('not_payer', 'only the payer disputes a delivery', 403);
      if (d.status !== 'delivered') throw new PilotError('wrong_state', `deal is ${d.status}; only a delivery can be disputed`, 409);
      if (terms_hash !== d.agreement.terms_hash || deliverable_sha256 !== d.delivery.sha256) throw new PilotError('stale_terms', 'hashes do not match the agreement and delivery', 409);
      if (reason != null && typeof reason !== 'string') throw new PilotError('invalid_field', 'reason must be text');
      const signed = reason ?? '';
      if (signed.length > 1100) throw new PilotError('invalid_field', 'reason is longer than 1100 characters, counting leading and trailing whitespace (at most 1000 without it)');   // OQ-32
      if (hasUnsafeText(signed)) throw new PilotError('invalid_field', 'reason contains control, bidi or invisible characters; remove them and sign again');
      reason = clean(signed, 1000, 'reason', {required: true});
      await this.verifySig(p, statements.dispute(terms_hash, deliverable_sha256, signed), signature, 'dispute',
        [statements.dispute(terms_hash, deliverable_sha256, reason)]);
      d.dispute = {by: p.id, reason, ...(signed !== reason ? {reason_as_signed: signed} : {}), signature, at: iso(this.now())}; d.status = 'disputed';
      this.event(d, p.id, 'disputed', {reason});
      this.save(); this.store.audit({type: 'deal.disputed', deal: d.id});
      return this.dealView(d, p);
    });
  }

  // =================================================================================================================
  // ---------- circulating credit: payment by debt transfer (design §4.5, §5.4, §5.5; spec 18.6, 18.8, 18.9; D-1) ----------
  // B (the deal's payer) pays C (its payee) with part of A's debt to B: A->B falls by the price a and A->C rises by it, in
  // one tracker write (POST /notes/transfer, seven signatures, timestamp T ending in 999 ms). Modes sandbox and on only
  // (in mode sandbox every party is a sandbox agent or sandbox_only). A transfer is s.transfers[vt_ + 16 hex]:
  //   {id, kind 'transfer', deal_id, state, attempt, regenerated_from, created_at, expires_at (+20 min), updated_at,
  //    network, tracker_nft_id, denomination, timestamp (T), amount (a), quote_digest, issuer/payer/payee {id, pubkey},
  //    from_edge {edge, before {total, timestamp, signature}, new_total, revision}, to_edge {edge, before | null,
  //    new_total, revision}, slots {name -> {signature, by, at}} (name: TRANSFER_SLOTS in novation.mjs; the issuer and the
  //    payer both sign '<A>><B>:new' and '<A>><C>:new', so slots are kept by tracker field), messages {slot key -> hex}
  //    (the four note messages, never shown in a consent), completion_signature, pay_signature, approval_id,
  //    result {code, at, ...}, fallback_after (ms), history, signature_sha256 {name -> sha256 of the signature's bytes}
  //    (once purged), tracker_after {from, to} (applied: both edges as read back)}.
  // Withholding (I-WITHHOLD): until the tracker records a transfer no response carries a signature collected from another
  // party; one that ends without applying has its slot signatures purged (their sha256 kept). Audit lines carry ids,
  // edge keys, totals and signature sha256 only, never a signature, and never the tracker's error text (only its status
  // and code).
  transfer(id) { return typeof id === 'string' && Object.hasOwn(this.s.transfers || {}, id) ? this.s.transfers[id] : null; }
  transfersOf(d) { return (d.transfer_ids || []).map(id => this.s.transfers?.[id]).filter(Boolean); }
  transferRoles(t, p) { return ['issuer', 'payer', 'payee'].filter(r => t[r].id === p.id); }
  slotsOf(t, role) { return transferSlots(t).filter(s => s.role === role); }
  transferComplete(t) { return TRANSFER_SLOTS.every(s => typeof t.slots[s.name]?.signature === 'string'); }
  // M-054: the roles ('issuer', 'payer', 'payee', in that order) with a slot still unsigned, which a collecting transfer
  // waits for (transferView and paymentView say it as waiting_for); never a signature. From TRANSFER_SLOTS, as
  // transferComplete, so a view never throws on a record transferSlots would refuse.
  transferWaitingFor(t) { return ['issuer', 'payer', 'payee'].filter(r => TRANSFER_SLOTS.some(s => s.role === r && !t.slots?.[s.name]?.signature)); }
  transferKeysCurrent(t) {
    return [t.issuer, t.payer, t.payee].every(x => { const q = this.s.participants[x.id]; return q?.status === 'active' && q.pubkey === x.pubkey; });
  }
  transferEvent(t, event, detail = {}) { t.history.push({at: iso(this.now()), event, ...detail}); t.updated_at = iso(this.now()); }
  // What an audit line says about a transfer: ids, edge keys, totals and the sha256 of each signature, never a signature.
  transferAudit(t, type, extra = {}) {
    const sigs = Object.fromEntries(TRANSFER_SLOTS.map(s => [s.name, t.slots[s.name]?.signature ? sigSha256(t.slots[s.name].signature) : t.signature_sha256?.[s.name] ?? null]));
    this.store.audit({type, id: t.id, deal: t.deal_id, state: t.state, attempt: t.attempt, issuer: t.issuer.id, payer: t.payer.id, payee: t.payee.id, amount: t.amount, timestamp: t.timestamp,
      from: {edge: t.from_edge.edge, before: t.from_edge.before?.total ?? 0, after: t.from_edge.new_total}, to: {edge: t.to_edge.edge, before: t.to_edge.before?.total ?? 0, after: t.to_edge.new_total},
      signature_sha256: sigs, ...extra});
  }

  // ---------- edge reservations (design §5.4) ----------
  // The live transfers holding edge k (as their from- or to-edge), expired ones swept first. A subrogation (fix inbox
  // #139) holds its edges only while it is applied: collecting signatures, it gives way to everything else on them
  // (supersedeSubrogationsOn) and is opened again later.
  transfersOnEdge(k, exceptId = null) {
    return Object.values(this.s.transfers || {}).map(t => this.sweepTransfer(t))
      .filter(t => t.id !== exceptId && LIVE_TRANSFER.has(t.state) && !(t.subrogation && t.state === 'collecting') && (t.from_edge.edge === k || t.to_edge.edge === k));
  }
  // PC of an edge held by novations being collected or applied (GET /edges `reserved`): a transfer reserves its amount
  // on the edge it spends (its from-edge; both its edges are held exclusively, transfersOnEdge), a set-off its decrease
  // on each of its edges. A set-off never blocks a payment (a payment makes the set-off's edge stale instead), so what
  // a payer can spend, and what payment options show as reserved, counts the transfers only (transferReserved).
  transferReserved(k) { return this.transfersOnEdge(k).filter(t => t.from_edge.edge === k).reduce((a, t) => a + t.amount, 0); }
  edgeReserved(k) { return this.transferReserved(k) + this.setoffReserved(k); }
  retryAfter(t) { return t.state === 'applying' ? PAIR_BUSY_RETRY_MS : Math.max(1000, Date.parse(t.expires_at) - this.now()); }
  // 409 edge_busy while a set-off on edge k is being applied: its outcome is decided by reading its edges back, so
  // nothing else may change them meanwhile (a tracker failure leaves it applying until recovery, every 60 s, decides).
  // A set-off still collecting signatures never blocks anything.
  assertNoSetoffApplying(k) {
    if (this.setoffsOnEdge(k).some(o => o.state === 'applying'))
      throw new PilotError('edge_busy', 'a set-off on this edge is being applied and the tracker has not confirmed it yet; try again in 60 s', 409, {retry_after_ms: PAIR_BUSY_RETRY_MS});
  }
  // RT32-01 (the Wave 32 red team): what holds edge k against any change of its total now, or null. A set-off slot
  // signature binds the edge's ABSOLUTE new total at its slot's timestamp, so it is safe only while nothing else moves the
  // edge: a note, a transfer or an honor that raised it (10 -> 7 applied at t_0, then 7 -> 12) would let an unused slot
  // signature, sent to the tracker at its later timestamp t_1, take it back to 7 and destroy credit issued since. Purging
  // the signatures here does not revoke a copy held anywhere else. So a two-phase set-off holds
  //   - every edge of it while it is live (collecting or applying) and locked (two_phase_locked: a member deposited a
  //     later slot);
  //   - once it applied or ended, the edges its members pre-signed (slot_signed_edges), until quarantine_until: the
  //     latest slot signature they gave + the tracker's maximum age + SETOFF_QUARANTINE_MARGIN_MS, after which the
  //     tracker refuses every one of them (and any change since is timestamped after them).
  // A set-off no member pre-signed a later slot of is never locked and holds nothing once it applies or ends.
  // {setoff, until (ms), live} for the hold that lasts longest, or null.
  edgeQuarantine(k, now = this.now()) {
    let hold = null;
    for (const o of Object.values(this.s.setoffs || {})) {
      if (!o.two_phase_locked || !o.edges?.some(e => e.edge === k)) continue;
      const live = LIVE_SETOFF.has(this.sweepSetoff(o).state), q = this.setoffQuarantineUntil(o);
      let until;
      if (live) until = Math.max(Date.parse(o.expires_at) || 0, q ?? 0);
      else if (q !== null && now <= q && (o.slot_signed_edges ?? o.edges.map(e => e.edge)).includes(k)) until = q;
      else continue;
      if (!hold || until > hold.until) hold = {setoff: o, until, live};
    }
    return hold;
  }
  // Until when (ms) a locked set-off's slot signatures could still be accepted by the tracker, or null: quarantine_until
  // (setoffConsent records it with every deposit); for a record without it, the last slot of its schedule's.
  setoffQuarantineUntil(o) {
    const q = Date.parse(o?.quarantine_until ?? '');
    if (Number.isFinite(q)) return q;
    return o?.two_phase_locked && Array.isArray(o.slot_schedule) && o.slot_schedule.length
      ? Math.max(...o.slot_schedule) + NOVATION_MAX_AGE_MS + SETOFF_QUARANTINE_MARGIN_MS : null;
  }
  // RT32-01: 409 edge_busy {retry_after_ms, held_until} while a two-phase set-off holds edge k (edgeQuarantine). Every
  // path that changes an edge's total asks it: a deal's note (its template, its completion, its owner's release), a
  // backer's or a mandate owner's honor note (GuaranteeBook.assertPairFree, mandate-pilot.mjs assertHonorable: both
  // through assertNoteEdgeFree), a payment by transfer (both its edges, when it is made and again before it applies:
  // assertTransferEdgeFree), a subrogation (subrogationPaymentBlock) and the sandbox's rebalancing note.
  assertEdgeMutationFree(k) {
    const h = this.edgeQuarantine(k);
    if (!h) return;
    const until = iso(h.until), retry = Math.max(1000, Math.min(h.until - this.now(), PAIR_BUSY_RETRY_MS * 10));
    throw new PilotError('edge_busy', h.live
      ? `a loop of notes on this edge is being cleared in two phases: its members signed later slots in advance, so the edge stays exactly as they signed it while the set-off collects and, once it clears or ends, until those slots are too old for the tracker (${until}); try again later`
      : `a loop of notes on this edge was cleared or ended in two phases: its members signed later slots in advance, which the tracker could still take until ${until}, so nothing may change this edge before then; try again later`,
    409, {retry_after_ms: retry, held_until: until});
  }
  // A new transfer on edge k: 409 edge_busy while another live transfer, a set-off being applied, or a credit note being
  // issued or held for an owner, is on it; and while a two-phase set-off holds it (assertEdgeMutationFree, RT32-01).
  assertTransferEdgeFree(k, {exceptTransfer = null} = {}) {
    this.assertNoSetoffApplying(k);
    // Two-phase clearing (Wave 32): a loop whose members signed later slots in advance holds its edges while it collects
    // and after it clears or ends: a transfer would move the edge from the total those slots bind.
    this.assertEdgeMutationFree(k);
    const other = this.transfersOnEdge(k, exceptTransfer)[0];
    if (other) throw new PilotError('edge_busy', 'another payment by transfer holds this edge until it is applied or ends; try again later', 409, {retry_after_ms: this.retryAfter(other)});
    const [i, r] = k.split('>');
    // A backer's note honoring a guarantee call, being issued on this edge, holds it as a deal's note does (review F4: a
    // transfer applied meanwhile made recovery call the recorded note failed, and the backer paid the call twice).
    if (this.guarantees?.issuingOn(k)) throw new PilotError('edge_busy', 'a note honoring a guarantee call is being issued on this edge; try again later', 409, {retry_after_ms: PAIR_BUSY_RETRY_MS});
    for (const d of Object.values(this.s.deals)) {
      if ((d.status !== 'issuing_note' && d.status !== 'completion_awaiting_owner') || !d.credit_note) continue;
      const n = this.noteKeysOf(d);
      if (n.issuer === i && n.recipient === r)
        throw new PilotError('edge_busy', 'a note on this edge is being issued or waits for an owner; try again later', 409, {retry_after_ms: PAIR_BUSY_RETRY_MS});
    }
  }
  // A credit note on an edge a live transfer holds (noteTemplate, complete, the owner's release, a backer's and a
  // mandate owner's honor): 409 novation_pending with the transfers whose issuer signatures (the note issuer's own) are
  // still missing, so its client first signs or refuses them (GET /consents); otherwise 409 edge_busy. Also 409 edge_busy
  // while a set-off on the edge is being applied, and while a two-phase set-off holds it (RT32-01, edgeQuarantine: a
  // locked one still collecting, or one that applied or ended while the slots its members pre-signed could still be
  // taken). A collecting set-off no member pre-signed later slots of never blocks a note: the note makes its edge stale.
  assertNoteEdgeFree(issuer, recipient) {
    this.assertNoSetoffApplying(edgeKey(issuer, recipient));
    this.assertEdgeMutationFree(edgeKey(issuer, recipient));
    if (!this.s.transfers || !Object.keys(this.s.transfers).length) return;
    const held = this.transfersOnEdge(edgeKey(issuer, recipient));
    if (!held.length) return;
    const pending = held.filter(t => t.state === 'collecting' && t.issuer.pubkey === issuer && this.slotsOf(t, 'issuer').some(s => !t.slots[s.name]?.signature));
    if (pending.length) throw new PilotError('novation_pending', 'a payment by transfer of your note on this edge waits for your consent; sign or refuse it (GET /consents) before a new note here', 409, {consent_ids: pending.map(t => t.id)});
    throw new PilotError('edge_busy', 'a payment by transfer holds this edge until it is applied or ends; try again later', 409, {retry_after_ms: Math.max(...held.map(t => this.retryAfter(t)))});
  }

  // ---------- the checks (design §5.4, spec 18.13): at creation, at every consent and again right before apply ----------
  // A refusal records nothing. 403 payment_not_accepted names the rule and who it is for (payer, payee or issuer); the
  // other party's policy itself stays private.
  refusePayment(by, rule, message) { throw new PilotError('payment_not_accepted', message, 403, {rule, by}); }
  spendingPayerCheck(B, d, {exceptTransfer = null} = {}) {
    const m = this.effectiveLimits(B), no = (rule, why) => this.refusePayment('payer', rule, `this agent cannot pay by transfer now: ${why}`);
    if (!m.pay_with_held_notes || m.pay_with_held_notes === 'never') no('pay_with_held_notes', "its owner's mandate does not allow paying with notes it holds (pay_with_held_notes is never)");
    if (m.expires_at && Date.parse(m.expires_at) < this.now()) no('expires_at', `the mandate expired at ${m.expires_at}; the owner must renew it`);
    const mine = Object.values(this.s.transfers || {}).filter(t => t.id !== exceptTransfer && t.payer.id === B.id && !t.subrogation);
    if (mine.filter(t => LIVE_TRANSFER.has(this.sweepTransfer(t).state)).length >= MAX_COLLECTING_AS_PAYER)
      no('max_collecting_transfers', `at most ${MAX_COLLECTING_AS_PAYER} of its payments by transfer can be in progress at once`);
    const until = this.transferCapUntil(B, d, {exceptTransfer});
    if (until !== null)
      no('max_attempts_per_deal', `at most ${MAX_ATTEMPTS_PER_DAY} attempts to pay one deal by transfer in 24 hours, whatever became of them; this deal's next can start at ${iso(until)} at the earliest`);
  }
  // The per-deal cap of spendingPayerCheck: the times (ms) at which the payments by transfer of deal d by its payer B were
  // made in the last 24 hours, oldest first. Every one counts, whatever became of it (rejected by the owner, expired,
  // void, cancelled, failed, applied); a post refused before a transfer was recorded (refused_attempts) is none.
  // `exceptTransfer`: leave that one out (the transfer being decided: its own checks do not count it).
  transfersInDay(B, d, {exceptTransfer = null} = {}) {
    const since = this.now() - 864e5;
    return Object.values(this.s.transfers || {}).filter(t => t.id !== exceptTransfer && t.payer.id === B.id && t.deal_id === d.id)
      .map(t => Date.parse(t.created_at)).filter(c => c > since).sort((x, y) => x - y);
  }
  // Until when (ms) the cap refuses another payment by transfer of deal d (MAX_ATTEMPTS_PER_DAY in 24 hours): the time
  // from which fewer than that many of them count (with three, 24 hours after the first); null while another may start.
  // The cards, the 409s of a voided payment and the approval view's transfers_refused_until say it (approvalEffect,
  // payAgainWaits, approvalView).
  transferCapUntil(B, d, opts = {}) {
    const made = this.transfersInDay(B, d, opts);
    return made.length >= MAX_ATTEMPTS_PER_DAY ? made[made.length - MAX_ATTEMPTS_PER_DAY] + 864e5 : null;
  }
  // C being paid `a` PC of A's notes, for deal `dealId` (left out of C's committed deals: the transfer pays it). After
  // C's own switches, its counterparties and its mandate's expiry, the credit rules in their order (lib/pilot/policy.mjs
  // creditCheck): refuse_notes_from, accept_notes_from, accept_operator_issuers, max_accept_per_issuer (C's claim on A on
  // the tracker + committed deals with payer A + transfers from A still collecting + a), max_claims_total and
  // max_issuer_net_debt; then the coverage floor and C's creditor role.
  async receivingTransferCheck(C, A, a, {ledger = null, exceptTransfer = null, dealId = null} = {}) {
    const m = this.effectiveLimits(C), no = rule => this.refusePayment('payee', rule, `${C.handle} does not accept being paid with ${A.handle}'s note (its owner's policy: ${rule})`);
    if (!m.may_accept_credit) no('may_accept_credit');
    if (!m.accept_transfers) no('accept_transfers');
    if (m.counterparties !== 'any' && !(Array.isArray(m.counterparties) && m.counterparties.includes(A.id))) no('counterparties');
    if (this.boxedOut(C, A.id)) no('accept_notes_from');
    if (m.expires_at && Date.parse(m.expires_at) < this.now()) no('expires_at');
    ledger ??= await this.ledger();
    // The issuer the deal's signed terms name (payment_issuer): C agreed to it, so its standing lists (refuse_notes_from,
    // accept_notes_from) do not refuse it now; every other rule applies (fix inbox #196).
    const signedIssuer = !!dealId && this.s.deals[dealId]?.agreement?.terms?.payment_issuer?.id === A.id;
    const r = await creditCheck(this, C, A, a, {via: 'transfer', ledger, excludeDealId: dealId, excludeTransferId: exceptTransfer, signedIssuer});
    if (!r.ok) no(r.rule);
    // Coverage is judged on the issuer of the note received, without adding a (A's total does not change).
    if (m.min_payer_coverage_pct > 0) {
      // A's open guarantee caps count in what it owes (fix inbox #28), as at an agreement.
      const pe = this.exposure(A, ledger, {asRole: 'payer'}), owes = pe.tracker + pe.committed + (pe.guaranteed ?? 0);
      // Grounded, as at an agreement (fix inbox #20): A's reserve and what its claims are worth; an issuer C's owner
      // trusts is covered.
      const gv = await this.groundedFor(C, ledger), value = gv.reserve(A.id) + gv.claimsValue(A.id);
      if (!this.trustedBy(C).has(A.id) && owes > 0 && Math.floor(value * 100 / owes) < m.min_payer_coverage_pct) no('min_payer_coverage_pct');
    }
    if (!this.consentCapable(C, 'creditor')) no('creditor_consent');
  }
  novatingIssuerCheck(A, C, {pubkey = null} = {}) {
    const no = (rule, detail = null) => this.refusePayment('issuer', rule, detail ?? `${A.handle}'s note cannot move to ${C.handle} now (${rule})`);
    if (A.status !== 'active' || !A.pubkey)
      no('issuer_key', `note issuer ${this.partyLabel(A)} has no active registered agent key right now (its owner revoked it), so its note cannot move to ${C.handle} (issuer_key)`);
    if (pubkey && A.pubkey !== pubkey)
      no('issuer_key', `note issuer ${this.partyLabel(A)} rotated its agent key since that key was named, so its note under that key cannot move to ${C.handle} (issuer_key)`);
    const m = this.effectiveLimits(A);
    if (m.expires_at && Date.parse(m.expires_at) < this.now() && !this.sandboxClockOnlyExpired(A)) no('expires_at');
    if (!m.novate_own_debt) no('novate_own_debt');
    if (m.counterparties !== 'any' && !(Array.isArray(m.counterparties) && m.counterparties.includes(C.id))) no('counterparties');
    if (this.boxedOut(A, C.id)) no('counterparties');
    if (!this.issuerCanNovate(A)) no('issuer_consent');
  }
  // Terms that name a payment issuer require an active, novatable issuer capable of signing issuer consents (M-095).
  checkPaymentIssuerNovatable(t, payee) {
    if (!t?.payment_issuer) return;
    const A = this.s.participants[t.payment_issuer.id];
    this.sandboxScope(A, payee);
    this.novatingIssuerCheck(A, payee, {pubkey: t.payment_issuer.pubkey});
  }
  committedNamedIssuerDeals(payerId, issuerId, {excludeDealId = null} = {}) {
    let sum = 0;
    for (const raw of Object.values(this.s.deals)) {
      if (raw.id === excludeDealId || raw.payer !== payerId) continue;
      const x = this.sweep(raw);
      if (!['agreed', 'delivered', 'note_failed', 'payment_due'].includes(x.status)) continue;
      if (x.agreement?.terms?.payment_issuer?.id === issuerId) sum += x.agreement.terms.price.amount;
    }
    return sum;
  }
  // QUEUE 350: what of A's note to B a bilateral discharge under way is to cancel (B pays for A's work: payer B, payee A).
  dischargingClaim(payerId, issuerId, {excludeDealId = null} = {}) {
    let sum = 0;
    for (const raw of Object.values(this.s.deals)) {
      if (raw.id === excludeDealId || raw.payer !== payerId || raw.payee !== issuerId || !isDischarge(raw.agreement?.terms)) continue;
      const x = this.sweep(raw);
      sum += statusClass(x.status)?.committed ? x.agreement.terms.price.amount : x.discharge?.state === 'pending' ? x.discharge.amount : 0;
    }
    return sum;
  }
  async namedIssuerHolding(payer, issuerId, price, {excludeDealId = null} = {}) {
    const A = this.s.participants[issuerId], B = payer;
    const fromNote = A?.pubkey && B?.pubkey ? await this.basis.note(A.pubkey, B.pubkey) : null;
    const held = fromNote ? Math.max(0, Number(fromNote.amount_collected ?? 0) - Number(fromNote.amount_redeemed ?? 0)) : 0;
    const spendable = fromNote ? this.spendableNote(B, A, fromNote) : 0;
    // #271 (M-122): what of it guarantee calls hold (held for backers, frozen by an open call), which spendable leaves out.
    const k = fromNote ? edgeKey(A.pubkey, B.pubkey) : null;
    const heldForBackers = k ? this.heldForBackersOnEdge(k, null, fromNote) : 0, heldForOpenCall = k ? this.portableCallHoldOnEdge(k, null, fromNote) : 0;
    const discharging = this.dischargingClaim(B.id, issuerId, {excludeDealId});
    const committed_elsewhere = this.committedNamedIssuerDeals(B.id, issuerId, {excludeDealId}) + discharging;
    const available = Math.max(0, spendable - committed_elsewhere);
    return {enough: available >= price, held, spendable, committed_elsewhere, available, ...(discharging ? {discharging} : {}),
      ...(heldForBackers ? {held_for_backers: heldForBackers} : {}), ...(heldForOpenCall ? {held_for_open_call: heldForOpenCall} : {}), as_of: iso(this.now())};
  }
  async assertNamedIssuerHeld(t, {excludeDealId = null} = {}) {
    if (!t?.payment_issuer) return;
    const A = this.s.participants[t.payment_issuer.id], B = this.s.participants[t.payer.id], price = t.price.amount;
    const h = await this.namedIssuerHolding(B, A.id, price, {excludeDealId});
    if (!h.enough) {
      const promised = h.committed_elsewhere > 0 ? `, minus ${amt(h.committed_elsewhere)} already promised in other agreed/delivered deals${h.discharging ? '' : ` naming ${A.handle}`}` : '';
      // #271 (M-122): a hold of guarantee calls is said, so a payee is not left to read 0 as a note never covered.
      const frozen = [...(h.held_for_backers ? [`${amt(h.held_for_backers)} of it held because backers paid guarantee calls on it`] : []),
        ...(h.held_for_open_call ? [`${amt(h.held_for_open_call)} frozen by an open guarantee call`] : [])].join(' and ');
      throw new PilotError('insufficient_claim',
        `${B.handle} cannot commit ${amt(price)} of ${A.handle}'s (${A.id}) note: spendable claim is ${amt(h.spendable)} (held ${amt(h.held)}${frozen ? `, ${frozen}` : ''})${promised}, leaving ${amt(h.available)} available; nothing was signed or agreed`,
        409, {payment_issuer: {id: A.id, handle: A.handle}, required: price, held: h.held, spendable: h.spendable, committed_elsewhere: h.committed_elsewhere, available: h.available,
          ...(h.held_for_backers ? {held_for_backers: h.held_for_backers} : {}), ...(h.held_for_open_call ? {held_for_open_call: h.held_for_open_call} : {})});
    }
  }
  // In mode sandbox, every party of a transfer is a sandbox agent or a sandbox_only participant.
  sandboxScope(A, C) {
    if (this.mode !== 'sandbox') return;
    if (!this.inSandbox(A)) this.refusePayment('issuer', 'sandbox_only', 'in the sandbox only notes of sandbox participants move');
    if (!this.inSandbox(C)) this.refusePayment('payee', 'sandbox_only', 'in the sandbox only sandbox participants are paid by transfer');
  }
  // Why A's note to B cannot move right now (null when spendable >= minAmount and A allows issuer novation).
  noteHoldWhy(B, A, note, {row = null, minAmount = 1, ledger = null} = {}) {
    if (!A?.pubkey || A.status !== 'active' || (row && A.pubkey !== row.issuer_pubkey) || !B?.pubkey || B.status !== 'active' || (row && B.pubkey !== row.recipient_pubkey)) return 'frozen_key';
    const k = edgeKey(A.pubkey, B.pubkey);
    if (this.transfersOnEdge(k).length) return 'edge_busy';
    const m = this.effectiveLimits(A);
    if (m.expires_at && Date.parse(m.expires_at) < this.now() && !this.sandboxClockOnlyExpired(A)) return 'payment_not_accepted:expires_at';
    if (!m.novate_own_debt) return 'payment_not_accepted:novate_own_debt';
    if (!this.issuerCanNovate(A)) return 'payment_not_accepted:issuer_consent';
    if (!note) return 'not_reconciled';
    const e = this.s.edges[k], total = Number(note.amount_collected);
    if (!e || e.expected_total !== total || !this.exactEdge(k, note)) return 'not_reconciled';
    if (this.spendableNote(B, A, note, {ledger}) < minAmount) {
      const hb = this.heldForBackersOnEdge(k, ledger, note);
      const pcHold = this.portableCallHoldOnEdge(k, ledger, note);
      if (pcHold && this.spendableNote(B, A, note, {lessHeld: false, ledger}) - hb >= minAmount) return 'held_for_open_call';
      return hb && this.spendableNote(B, A, note, {lessHeld: false, ledger}) >= minAmount ? 'held_for_backers' : 'insufficient_claim';
    }
    return null;
  }
  // What B can spend of A's note (`note`: the tracker's note on A's current key -> B's current key): its outstanding
  // total less what live transfers reserve on it, and 0 unless that edge reconciles exactly (its tracker total is the
  // journal's expected total and its note the one Valun's last event left), both keys are current, A can sign as issuer,
  // and no live transfer holds the edge (`exceptTransfer`: other than that one, the transfer being decided).
  spendableNote(B, A, note, {exceptTransfer = null, lessHeld = true, ledger = null} = {}) {
    if (!note || !A?.pubkey || !B?.pubkey || A.status !== 'active' || B.status !== 'active' || note.issuer_pubkey !== A.pubkey || note.recipient_pubkey !== B.pubkey) return 0;
    const k = edgeKey(A.pubkey, B.pubkey), e = this.s.edges[k], total = Number(note.amount_collected);
    if (!e || e.expected_total !== total || !this.exactEdge(k, note) || !this.issuerCanNovate(A)) return 0;
    if (this.transfersOnEdge(k, exceptTransfer).length) return 0;
    // Less what backers paid B for A's debt (#107, #216 §2) and any units frozen by an open portable guarantee call (#195b).
    const hb = lessHeld ? this.heldForBackersOnEdge(k, ledger, note) + this.portableCallHoldOnEdge(k, ledger, note) : 0;
    return Math.max(0, total - Number(note.amount_redeemed ?? 0) - hb);   // no live transfer holds it
  }
  // Why B cannot spend `a` of A's note `note` (an insufficient_claim refusal's text): open portable call reservation,
  // the hold for backers when it is the cause (fix inbox #107), else reconciliation.
  cannotSpendWhy(B, A, note, a, prefix = '', {ledger = null} = {}) {
    const k = edgeKey(A.pubkey, B.pubkey);
    const held = this.heldForBackersOnEdge(k, ledger, note);
    const pcHold = this.portableCallHoldOnEdge(k, ledger, note);
    if (pcHold && this.spendableNote(B, A, note, {lessHeld: false, ledger}) - held >= a)
      return `${amt(a)} of ${A.handle}'s note to you cannot be spent: ${amt(pcHold)} of it is frozen while your guarantee call on it is open; you can spend at most ${amt(this.spendableNote(B, A, note, {ledger}))}`;
    if (held && this.spendableNote(B, A, note, {lessHeld: false, ledger}) >= a)
      return `${amt(a)} of ${A.handle}'s note to you cannot be spent: ${amt(held)} of it is held: backers already paid you that much for what ${A.handle} owes you (guarantee calls they honored), so you are not paid twice; you can spend at most ${amt(this.spendableNote(B, A, note, {ledger}))}`;
    return `${amt(a)} of ${A.handle}'s note to you cannot be spent now (${prefix}it must reconcile exactly with Valun's journal)`;
  }
  // Fix inbox #107: what backers paid creditor C for issuer A's debt (GuaranteeBook.paidOnPair: honored calls, and honors
  // being recorded). That much of A's IOU to C is held for the backers: C may not spend it (a payment by transfer), set it
  // off or redeem it, or it would be paid twice for one debt. The tracker still records A's debt to C (it moves no note
  // without its issuer's signature), so A still owes it, until a subrogation (fix inbox #139, lib/pilot/subrogation.mjs)
  // that A, C and the backer sign moves it to the backer: then that call counts no more here, as C's claim falls by it.
  // valun-mandate/1 (fix inbox #54): what owners paid the creditor under the covers they gave the issuer's mandates, and
  // is still on the creditor's notes (MandateBook.paidOnPair), is held the same way.
  heldForBackers(issuerId, creditorId) {
    if (!issuerId || !creditorId || issuerId === creditorId) return 0;
    return (this.guarantees ? this.guarantees.paidOnPair(issuerId, creditorId) : 0) + (this.mandates ? this.mandates.paidOnPair(issuerId, creditorId) : 0);
  }
  // Wave 39: every issuer heldForBackers can be more than 0 for, whatever the creditor (each book's paidOnPair, from one
  // pass of it): clearingSnapshot reads the hold edge by edge only for these issuers.
  backerHoldIssuers() {
    const out = new Set(this.guarantees ? this.guarantees.paidIssuers() : []);
    if (this.mandates) for (const id of this.mandates.paidAgents()) out.add(id);
    return out;
  }
  // Fix inbox #139: what of p's debts on the tracker is held for backers, the sum of what each creditor's
  // held_for_backers shows of them (from the tracker's rows, so never more than p owes): p still owes it, and that
  // creditor may not spend, set off or redeem it.
  owedToBackers(p, ledger) {
    const creditors = new Set(ledger.filter(l => l.issuer === p.id && l.recipient && l.outstanding > 0).map(l => l.recipient));
    let total = 0;
    for (const c of creditors) for (const held of this.heldForBackersByEdge(p.id, c, ledger).values()) total += held;
    return total;
  }
  // The same for GET /status without the whole ledger (#119): only the notes from p to the creditors backers paid for its
  // debts are read. null when the tracker cannot be read just now (unknown, never 0).
  async owedToBackersNow(p) {
    const book = this.guarantees, paid = new Set((book?.list() ?? []).filter(g => g.issuer === p.id)
      .flatMap(g => g.calls.filter(c => (c.state === 'honored' || c.state === 'issuing') && unsubrogated(c) > 0).map(c => book.callHolder(g, c))));
    const rows = [];
    try {
      for (const id of paid) {
        const C = this.s.participants[id];
        if (!C) continue;
        for (const issuer of this.keysOf(p)) for (const recipient of this.keysOf(C)) {
          const n = await this.basis.note(issuer, recipient);
          if (n) rows.push({issuer: p.id, recipient: id, issuer_pubkey: issuer, recipient_pubkey: recipient,
            outstanding: Number(n.amount_collected) - Number(n.amount_redeemed ?? 0), timestamp: n.timestamp});
        }
      }
    } catch (e) { if (e instanceof BasisError) return null; throw e; }
    return this.owedToBackers(p, rows);
  }
  // Fix inbox #216 §2: allocates heldForBackers(issuerId, creditorId) once across (A, B)'s positive edges, first to
  // frozen/historical-key edges (oldest first) and only any remainder to the active current-key edge, so claims,
  // spendable_notes, payment-options and novations agree 100%. What paid calls claimed of particular lot slices is held
  // on those slices' edges first, where the paid units are (G6): only the rest follows the frozen-first order.
  heldForBackersByEdge(issuerId, creditorId, ledger = null, activeNote = null) {
    const totalHeld = this.heldForBackers(issuerId, creditorId), out = new Map();
    if (!(totalHeld > 0)) return out;
    const A = this.s.participants[issuerId], B = this.s.participants[creditorId];
    if (!A || !B) return out;
    const isAct = (ik, rk) => A.status === 'active' && B.status === 'active' && ik === A.pubkey && rk === B.pubkey;
    const list = [];
    if (Array.isArray(ledger)) {
      for (const l of ledger) {
        if (l.issuer !== A.id || l.recipient !== B.id || !(l.outstanding > 0)) continue;
        list.push({edge: edgeKey(l.issuer_pubkey, l.recipient_pubkey), outstanding: l.outstanding,
          frozen: !isAct(l.issuer_pubkey, l.recipient_pubkey), ts: l.timestamp ?? 0});
      }
    } else {
      for (const ik of this.keysOf(A)) for (const rk of this.keysOf(B)) {
        const k = edgeKey(ik, rk), act = isAct(ik, rk);
        const outstanding = act && activeNote
          ? Math.max(0, Number(activeNote.amount_collected) - Number(activeNote.amount_redeemed ?? 0))
          : Math.max(0, this.s.edges?.[k]?.expected_total ?? 0);
        if (!(outstanding > 0)) continue;
        const ts = act && activeNote ? Number(activeNote.timestamp ?? 0) : Number(this.s.edges?.[k]?.last?.timestamp ?? 0);
        list.push({edge: k, outstanding, frozen: !act, ts});
      }
    }
    list.sort((x, y) => (y.frozen ? 1 : 0) - (x.frozen ? 1 : 0) || x.ts - y.ts || (x.edge < y.edge ? -1 : x.edge > y.edge ? 1 : 0));
    return allocateHold(totalHeld, paidSliceHolds(this, A.id, B.id), list.map(e => ({edge: e.edge, room: e.outstanding})));
  }
  // Fix inbox #107: redemptions built of an issuer's note to a creditor (POST /redemption/build) that may still be spent.
  // A built redemption, signed by its creditor, stays valid on chain while the tracker box it reads is unspent, whoever
  // broadcasts it, so it counts until that box moves (or cannot be read: fail closed), and for REDEMPTION_SUBMIT_HOLD_MS
  // after its submit, until the tracker's note shows it. GuaranteeBook.assertDebtFree keeps an honor of that debt waiting.
  noteRedemptionBuild({tx_id, issuer_id, creditor_id, tracker_box_id = null}) {
    if (!tx_id) return;
    (this.redemptionBuilds ??= new Map()).set(tx_id, {issuer_id, creditor_id, tracker_box_id, at: this.now(), submitted_at: null});
  }
  redemptionSubmitted(tx_id) { const b = this.redemptionBuilds?.get(tx_id); if (b) b.submitted_at = this.now(); }
  endRedemptionBuild(tx_id) { this.redemptionBuilds?.delete(tx_id); }
  async redemptionInFlight(issuerId, creditorId) {
    const mine = [...(this.redemptionBuilds ?? new Map())].filter(([, b]) => b.issuer_id === issuerId && b.creditor_id === creditorId);
    if (!mine.length) return null;
    let box;
    try { box = (await this.basis.trackerState())?.confirmed_box_id ?? undefined; } catch { box = undefined; }
    for (const [id, b] of mine) {
      if (b.submitted_at !== null) {
        if (this.now() - b.submitted_at < REDEMPTION_SUBMIT_HOLD_MS) return {tx_id: id, retry_after_ms: Math.max(1000, b.submitted_at + REDEMPTION_SUBMIT_HOLD_MS - this.now())};
      } else if (box === undefined || !b.tracker_box_id || b.tracker_box_id === box) return {tx_id: id, retry_after_ms: PAIR_BUSY_RETRY_MS};
      this.redemptionBuilds.delete(id);       // spent and recorded, or its tracker box moved: it can no longer be spent
    }
    return null;
  }
  // The same for an edge 'issuer_pubkey>recipient_pubkey' (allocated across the pair's edges: frozen edges first, #216 §2).
  heldForBackersOnEdge(k, ledger = null, activeNote = null) {
    const [i, r] = String(k).split('>'), A = this.byPubkey(i), C = this.byPubkey(r);
    if (!A || !C) return 0;
    const totalHeld = this.heldForBackers(A.id, C.id);
    if (!(totalHeld > 0)) return 0;
    if (!(A.past_pubkeys?.length || C.past_pubkeys?.length)) return totalHeld;
    return this.heldForBackersByEdge(A.id, C.id, ledger, activeNote).get(k) ?? 0;
  }
  async heldForBackersOnEdgeAsync(k) {
    const [i, r] = String(k).split('>'), A = this.byPubkey(i), C = this.byPubkey(r);
    if (!A || !C) return 0;
    const totalHeld = this.heldForBackers(A.id, C.id);
    if (!(totalHeld > 0)) return 0;
    if (!(A.past_pubkeys?.length || C.past_pubkeys?.length)) return totalHeld;
    return this.heldForBackersByEdge(A.id, C.id, await this.ledger()).get(k) ?? 0;
  }
  // #195b: units frozen by open/failed calls on (issuerId, holderId): portable calls, and deal-mode calls' units on deals
  // with portable cover (lots.mjs openHolds).
  portableCallHold(issuerId, holderId) { return portableOpenCallHold(this, issuerId, holderId); }
  portableCallHoldOnEdge(k, ledger = null, activeNote = null) { return portableOpenCallHoldOnEdge(this, k, ledger, activeNote); }
  // Wave 39: every issuer portableCallHold can be more than 0 for, whatever the holder (lots.mjs portableOpenCallIssuers).
  portableCallIssuers() { return portableOpenCallIssuers(this); }
  async portableCallHoldOnEdgeAsync(k) {
    const [i, r] = String(k).split('>'), A = this.byPubkey(i), C = this.byPubkey(r);
    if (!A || !C) return 0;
    const total = this.portableCallHold(A.id, C.id);
    if (!(total > 0)) return 0;
    if (!(A.past_pubkeys?.length || C.past_pubkeys?.length)) return total;
    return portableOpenCallHoldOnEdge(this, k, await this.ledger(), null);
  }
  recordRedemption(issuerPubkey, recipientPubkey, newTotalRedeemed) {
    return this.serial(async () => {
      if (applySubmittedRedemption(this, issuerPubkey, recipientPubkey, newTotalRedeemed)) this.save();
    });
  }
  async roleCheck(t, role, {ledger = null} = {}) {
    if (t.subrogation) return subrogationRoleCheck(this, t, role);           // fix inbox #139: no deal, its own rules
    const A = this.s.participants[t.issuer.id], B = this.s.participants[t.payer.id], C = this.s.participants[t.payee.id];
    if (role === 'issuer') return this.novatingIssuerCheck(A, C, {pubkey: t.issuer.pubkey});
    if (role === 'payee') return this.receivingTransferCheck(C, A, t.amount, {ledger, exceptTransfer: t.id, dealId: t.deal_id});
    return this.spendingPayerCheck(B, this.s.deals[t.deal_id], {exceptTransfer: t.id});
  }

  // ---------- D-1: one live payment attempt per deal ----------
  // May a payment of `route` start for deal d now? route 'note': the payer's own credit note; 'transfer': a held note,
  // whose edge `fromEdge` the payer acknowledges in the state (`fromPrior`, `fromPriorTimestamp`): its total and its
  // note's timestamp. An earlier transfer attempt that ended without applying (the server decided it by read-back) stays
  // usable at the tracker until its T + 1 h, so every other payment (an own note, another issuer, the same issuer on
  // another prior state) waits until fallback_after = T + 1 h + 60 s. Not held back (they exclude each other at the
  // tracker, so at most one of the two can apply): the identical operation posted again (`timestamp` the earlier
  // attempt's T, on the same held note with the same prior total: an edge's operations apply at strictly increasing
  // timestamps), and (the same-prior exemption, design v3.2 section 4, samePriorState) a transfer at any later T whose
  // from-edge is the earlier attempt's and acknowledges the same prior state, total AND timestamp, as that attempt did:
  // tracker v3.2's PA(A,B,X,p,T) binds (X, p), which the edge has at most once (audit VS-1 closed). An earlier attempt
  // that recorded no prior timestamp is never exempt. An
  // attempt whose outcome the read-back could not decide blocks every payment until the payer's owner resolves it. For a
  // transfer, the payer's own credit notes that the tracker did not record are earlier attempts too (ownNoteAttempts:
  // failed, stale, rejected by the owner, voided by a revocation, replaced, or refused when posted): a bound note stays
  // usable until its timestamp + 1 h, an ordinary one until its edge moves past it (it never expires: 409
  // pending_unbound_note). Attempts refused when posted (decision D-2 b) count like the others. An attempt that Valun's
  // own edge journal proves dead (attemptDeadByJournal, decision D-2 e) never blocks.
  // Returns null, or {code: transfer_window_open (retry_after_ms) | attempt_outcome_unknown | already_paid | edge_busy
  // | pending_unbound_note}. `exceptTransfer`: leave out that attempt (the one being decided, held for the payer's owner).
  // `timestamp`: the T of the transfer being posted (null for a template: always a new attempt). Own credit notes are
  // another kind: a transfer always waits for them as before.
  async paymentBlock(d, opts) {
    const attempts = this.transferAttemptsBlock(d, opts);
    if (attempts.code) return attempts;
    return this.paymentBlockAt(d, opts, opts.route === 'transfer' ? await this.ownNoteNotes(d) : new Map());
  }
  // paymentBlock with the tracker's notes on the own-note attempts' edges given (`notes`: Map edge -> the tracker's note
  // or null, as ownNoteNotes reads them): synchronous, so that the routes (paymentBlock), the deal views' next_actions
  // (paymentGate: the same notes read from the tracker) and Valun's own estimate of them (paymentGateEstimate: the
  // journal's last state of each edge) all apply this one rule.
  paymentBlockAt(d, {route, fromEdge = null, fromPrior = null, fromPriorTimestamp = null, timestamp = null, exceptTransfer = null, now = this.now()}, notes) {
    const attempts = this.transferAttemptsBlock(d, {route, fromEdge, fromPrior, fromPriorTimestamp, timestamp, exceptTransfer, now});
    if (attempts.code) return attempts;
    let wait = attempts.wait;
    if (route === 'transfer') {
      for (const n of this.ownNoteAttempts(d)) {
        if (this.attemptDeadByJournal(n.edge, n.prior_total, n.timestamp)) continue;
        const cur = notes.get(n.edge) ?? null;
        if (cur && Number(cur.amount_collected) === n.total && cur.timestamp === n.timestamp && (cur.signature === n.signature || sigSha256(cur.signature) === n.signature_sha256)) return {code: 'already_paid'};
        if (n.bound) { const until = fallbackAfter(n.timestamp); if (now <= until) wait = Math.max(wait, until - now + 1); }
        else if (!(cur && cur.timestamp >= n.timestamp) && !this.s.edges[n.edge]?.novated) return {code: 'pending_unbound_note'};
      }
    }
    return wait > 0 ? {code: 'transfer_window_open', retry_after_ms: wait} : null;
  }
  // The tracker's notes now on the edges of deal d's own-note attempts that the journal does not prove dead (what
  // paymentBlockAt reads for a transfer): Map edge -> note or null.
  async ownNoteNotes(d) {
    const read = new Map();
    for (const n of this.ownNoteAttempts(d)) {
      if (read.has(n.edge) || this.attemptDeadByJournal(n.edge, n.prior_total, n.timestamp)) continue;
      const [i, r] = n.edge.split('>');
      read.set(n.edge, await this.basis.note(i, r));
    }
    return read;
  }
  // What the payment routes answer about decision D-1 for deal d right now, for the deal view's next_actions (release
  // v16.1): {note: paymentBlock for the payer's own credit note (complete), transfer: paymentBlock for a payment by
  // transfer through the held note that fares best}, each null (allowed) or the block. A transfer through a note no
  // earlier attempt names is blocked by every attempt whose window is open, so only a note an open attempt names can be
  // exempt (the same-prior exemption): each such note is judged in the state the tracker holds it in now, as
  // transferTemplate and pay-by-transfer judge it. The tracker is read only for what the rule needs: the own-note
  // attempts' edges and, while a window is open, the notes the open attempts name.
  // `now` (paymentGate, paymentGateEstimate): the clock reading each block's retry_after_ms counts from, for a caller
  // that turns it into a time (payAgainWaits).
  async paymentGate(d, {now} = {}) {
    const notes = await this.ownNoteNotes(d), from = new Map();
    for (const k of this.paymentGateCandidates(d)) { if (!from.has(k)) { const [i, r] = k.split('>'); from.set(k, await this.basis.note(i, r)); } }
    return this.paymentGateAt(d, notes, k => from.get(k) ?? null, now);
  }
  // The same judgment without a tracker read: every edge taken in the state Valun's journal last recorded for it. Only
  // where no answer is served (a deal view made synchronously, as tests do; dealView always reads the tracker).
  paymentGateEstimate(d, {now} = {}) {
    const asNote = k => { const l = this.s.edges[k]?.last; return l ? {amount_collected: l.total, timestamp: l.timestamp, signature: l.signature} : null; };
    const notes = new Map(this.ownNoteAttempts(d).map(n => [n.edge, asNote(n.edge)]));
    return this.paymentGateAt(d, notes, asNote, now);
  }
  // The from-edges of deal d's attempts whose window is open (transferAttemptsBlock): the only notes a transfer could be
  // exempt through.
  paymentGateCandidates(d) {
    const b = this.transferAttemptsBlock(d, {route: 'note'});
    return b.code || !(b.wait > 0) ? [] : [...new Set(b.open.map(o => o.edge))];
  }
  paymentGateAt(d, notes, noteOf, now) {
    const note = this.paymentBlockAt(d, {route: 'note', now}, notes);
    let transfer = this.paymentBlockAt(d, {route: 'transfer', now}, notes);
    if (transfer?.code === 'transfer_window_open') {
      for (const k of this.paymentGateCandidates(d)) {
        const n = noteOf(k);
        if (!n) continue;
        const b = this.paymentBlockAt(d, {route: 'transfer', fromEdge: k, fromPrior: Number(n.amount_collected), fromPriorTimestamp: n.timestamp, now}, notes);
        if (!b) { transfer = null; break; }
      }
    }
    return {note, transfer};
  }
  // For the 409 of a held payment of deal d voided on approval (stale_note, stale_payment: the review of PR #9, final
  // round): how the payment routes judge paying it again now, as the deal view's next_actions do (paymentGate, with the
  // tracker's notes; Valun's estimate when the tracker cannot be read just now), with the per-deal cap
  // (transferCapUntil). {byTransfer: whether a payment by transfer of it can start at all (this mode and the payer's
  // mandate allow one, mayPayByTransfer, and decision D-1 refuses it at most for an earlier attempt's window), waits: until
  // when each route may have to wait, in words ('' when neither has to)}. "May": Valun's journal can prove an earlier
  // attempt dead sooner (attemptDeadByJournal).
  async payAgainWaits(d) {
    // One clock reading: a block's retry_after_ms counts from it (two readings put the end a ms or more late).
    const now = this.now(), g = await this.paymentGate(d, {now}).catch(e => { if (e instanceof BasisError) return this.paymentGateEstimate(d, {now}); throw e; });
    const end = b => (b?.code === 'transfer_window_open' ? now + b.retry_after_ms - 1 : 0);   // the last ms it refuses
    const byTransfer = this.mayPayByTransfer(d) && (!g.transfer || g.transfer.code === 'transfer_window_open');
    const own = end(g.note), tr = byTransfer ? Math.max(end(g.transfer), this.transferCapUntil(this.s.participants[d.payer], d) ?? 0) : 0;
    const waits = own && own === tr ? [`a payment may have to wait until ${iso(own)}`]
      : [own ? `a payment with its own note may have to wait until ${iso(own)}` : null, tr ? (own ? `and one by transfer until ${iso(tr)}` : `a payment by transfer may have to wait until ${iso(tr)}`) : null];
    return {byTransfer, waits: waits.filter(Boolean).join(', ')};
  }
  // Whether deal d has any payment attempt by transfer (recorded, or refused when posted): only then can an own credit
  // note have to wait for one (D-1). Never with circulation off, so mode off reads nothing more.
  hasTransferAttempts(d) { return !!d.transfer_ids?.length || !!d.refused_attempts?.some(a => a.kind === 'transfer'); }
  // The part of paymentBlock that needs no tracker read: the deal's earlier transfer attempts (its transfers, and those
  // refused when posted). {code, retry_after_ms?} for an attempt that applied, is unresolved or is live; otherwise
  // {wait, open}: the ms until every attempt that ended without applying, and does not exclude this one at the tracker,
  // is dead (0: none), and those attempts' from-edge prior states ({edge, prior, prior_timestamp}, the latest first). An
  // attempt is dead once T + 1 h + 60 s has passed, or when the journal proves it (D-2 e). An earlier attempt excluded
  // by this one at the tracker does not count: the identical operation (a transfer at the same T on the same held note
  // and prior total), and a transfer on the same prior state of the same from-edge (samePriorState: total and
  // timestamp; design v3.2 section 4). Route 'note' (an own credit note: another kind) is never exempt.
  transferAttemptsBlock(d, {route, fromEdge = null, fromPrior = null, fromPriorTimestamp = null, timestamp = null, exceptTransfer = null, now = this.now()}) {
    const open = [];
    const next = route === 'transfer' ? {kind: 'transfer', edge: fromEdge, prior: fromPrior, prior_timestamp: fromPriorTimestamp} : null;
    let wait = 0;
    const consider = (T, from, to, fallback) => {
      if (!(now <= fallback)) return;                                                 // dead: it can no longer apply
      if (route === 'transfer' && Number.isSafeInteger(timestamp) && T === timestamp && from.edge === fromEdge && from.prior === fromPrior) return;   // the identical operation
      if (samePriorState({kind: 'transfer', ...from}, next)) return;                    // the same prior state of the same from-edge
      if (this.attemptDeadByJournal(from.edge, from.prior, T) || this.attemptDeadByJournal(to.edge, to.prior, T)) return;
      wait = Math.max(wait, fallback - now + 1);
      open.push({T, edge: from.edge, prior: from.prior, prior_timestamp: from.prior_timestamp});
    };
    for (const t of this.transfersOf(d)) {
      if (t.id === exceptTransfer) continue;
      this.sweepTransfer(t);
      if (t.state === 'applied') return {code: 'already_paid'};
      if (UNRESOLVED_TRANSFER.has(t.state)) return {code: 'attempt_outcome_unknown'};
      if (LIVE_TRANSFER.has(t.state)) return {code: 'edge_busy', retry_after_ms: this.retryAfter(t)};
      consider(t.timestamp, {edge: t.from_edge.edge, prior: t.from_edge.before.total, prior_timestamp: t.from_edge.before.timestamp ?? null},
        {edge: t.to_edge.edge, prior: t.to_edge.before?.total ?? 0}, t.fallback_after ?? fallbackAfter(t.timestamp));
    }
    for (const a of d.refused_attempts || []) {
      if (a.kind !== 'transfer') continue;
      const f = a.edges.find(e => e.which === 'from'), c = a.edges.find(e => e.which === 'to');
      // One recorded unverified (the signature checker was unavailable) is never exempt: its prior state is only what
      // the post claimed.
      consider(a.timestamp, {edge: f.edge, prior: f.prior_total, prior_timestamp: a.unverified ? null : f.prior_timestamp ?? null}, {edge: c.edge, prior: c.prior_total}, fallbackAfter(a.timestamp));
    }
    open.sort((x, y) => y.T - x.T);
    return {wait, open: open.map(({T, ...o}) => o)};
  }
  // The payer's own credit notes for deal d that the tracker has not recorded (payment attempts, decision D-1): the
  // deal's note while it is held, being issued, failed or stale; notes its owner rejected or a revocation voided;
  // earlier ones a newer note replaced; and notes refused when posted (decision D-2 b). Each as {edge, timestamp, total,
  // prior_total, bound, signature, signature_sha256}, with null for what the record does not keep.
  ownNoteAttempts(d) {
    const terms = d.agreement?.terms, out = [];
    for (const n of [d.credit_note, ...(d.rejected_notes || []), ...(d.void_notes || []), ...(d.replaced_notes || [])]) {
      if (!n?.note || n.state === 'recorded' || !Number.isSafeInteger(n.note.timestamp)) continue;
      const i = n.issuer_pubkey ?? terms?.payer?.pubkey, r = n.recipient_pubkey ?? terms?.payee?.pubkey;
      if (!i || !r) continue;
      out.push({edge: edgeKey(i, r), timestamp: n.note.timestamp, total: n.note.total ?? null, prior_total: n.prior_total ?? null,
        bound: !!n.note.prior_signature || n.note.bound === true || n.note.timestamp % 1000 === BOUND_NOTE_MS, signature: n.note.signature ?? null,
        signature_sha256: n.note.signature_sha256 ?? (n.note.signature ? sigSha256(n.note.signature) : null)});
    }
    for (const a of d.refused_attempts || []) {
      if (a.kind !== 'note' || !a.edges?.[0]) continue;
      out.push({edge: a.edges[0].edge, timestamp: a.timestamp, total: a.edges[0].new_total, prior_total: a.edges[0].prior_total, bound: !!a.bound, signature: null,
        signature_sha256: a.signature_sha256?.note ?? null});
    }
    return out;
  }
  // Decision D-2 e: whether Valun's own edge journal proves that a payment attempt which would have changed `edge` from
  // priorTotal, at timestamp ts, never applied and never can: the first journal entry on the edge after ts (tracker
  // timestamps on an edge only grow) changed the edge from exactly priorTotal. Had the attempt applied, the edge would
  // have left priorTotal at ts; and once the edge is past ts the tracker refuses the attempt.
  // A journal that could not be read in full just now (pilot-edge-log.jsonl unreadable: journal.mjs edgeEntries partial),
  // or whose entries do not cover every seq from 1 to counters.edge_seq (the file lost or cut after the tail rolled over,
  // decision D-3 d), proves nothing: a missing entry may be the first one after ts (fail closed).
  attemptDeadByJournal(edge, priorTotal, ts) {
    if (typeof edge !== 'string' || !Number.isSafeInteger(priorTotal) || !Number.isSafeInteger(ts)) return false;
    const {entry: first, partial} = firstEdgeEntryAfter(this, edge, ts);
    if (partial) return false;
    return !!first && Number.isSafeInteger(first.total_after) && first.total_after - first.delta === priorTotal;
  }
  paymentBlockError(b) {
    if (b.code === 'transfer_window_open') return new PilotError('transfer_window_open', `an earlier attempt to pay this deal can still apply at the tracker (until its timestamp + 1 hour); another payment (with any note, the same issuer's included, unless it is a transfer through the same note acknowledging the same prior state, total and timestamp, as that attempt did) can start in ${Math.ceil(b.retry_after_ms / 1000)} s`, 409, {retry_after_ms: b.retry_after_ms});
    if (b.code === 'attempt_outcome_unknown') return new PilotError('attempt_outcome_unknown', "an earlier attempt to pay this deal may have applied (the tracker's state cannot tell); no other payment starts until the payer's owner resolves it, after confirming with the payee", 409);
    if (b.code === 'already_paid') return new PilotError('already_paid', 'an earlier payment of this deal applied; it is not paid again', 409);
    if (b.code === 'pending_unbound_note') return new PilotError('pending_unbound_note', 'an earlier note of yours for this deal (an ordinary note: it has no maximum age) was not recorded but could still be, so a payment by transfer could pay the deal twice; pay it with a new note (complete) instead', 409);
    return new PilotError('edge_busy', 'a payment of this deal is in progress', 409, {retry_after_ms: b.retry_after_ms ?? PAIR_BUSY_RETRY_MS});
  }

  // ---------- a payment issuer named in the terms (fix inbox #192/#196) ----------
  // The participant the agreed terms of deal d name as payment_issuer, or null (terms without it: as before).
  namedIssuer(d) {
    const x = d.agreement?.terms?.payment_issuer;
    return x ? this.s.participants[x.id] ?? {id: x.id, handle: x.id} : null;
  }
  // Paying deal d with the payer's own note while its terms name a payment issuer A: 409 terms_name_payment_issuer.
  ownNoteRefused(d) {
    const A = this.namedIssuer(d);
    return new PilotError('terms_name_payment_issuer', `the agreed terms name ${A.handle} (${A.id}) as the payment issuer: this deal is paid only by passing on ${A.handle}'s note to the payee (pay by transfer with issuer ${A.id}; valun_review_delivery pay_with=${A.handle}), not with a note of your own; nothing was signed or recorded`, 409, {payment_issuer: {id: A.id, handle: A.handle}});
  }
  // Paying deal d with issuer X's note while its terms name another payment issuer A: 409 payment_issuer_mismatch.
  issuerRefused(d, X) {
    const A = this.namedIssuer(d);
    return new PilotError('payment_issuer_mismatch', `the agreed terms name ${A.handle} (${A.id}) as the payment issuer: this deal is paid only with ${A.handle}'s note, not ${X.handle}'s (pay_with=${A.handle}); nothing was signed or recorded`, 409, {payment_issuer: {id: A.id, handle: A.handle}, issuer: X.id});
  }

  // ---------- building a transfer ----------
  // The parties of a payment of deal d by A's note (issuerId), and the checks that need no tracker read. Terms that name a
  // payment issuer take only its note (409 payment_issuer_mismatch).
  transferParties(p, d, issuerId) {
    if (d.payer !== p.id) throw new PilotError('not_payer', 'only the payer pays', 403);
    if (!PAYABLE.includes(d.status)) throw new PilotError('wrong_state', `deal is ${d.status}; a payment follows a delivery`, 409);
    if (isRollover(d.agreement.terms)) throw rolloverTakesNoNote(d);   // a rollover passes on no note either (#265)
    if (isDischarge(d.agreement.terms)) throw dischargeTakesOwnNote(d);   // only the payer's own note is set off (QUEUE 350)
    if (typeof issuerId !== 'string' || !issuerId.trim()) throw new PilotError('invalid_field', 'issuer must be the id (vp_ + 12 hex) of the participant whose note you hold');
    const B = p, C = this.s.participants[d.payee], a = d.agreement.terms.price.amount;
    const byHandle = !PID_RE.test(issuerId) ? Object.values(this.s.participants).find(x => x.handle === issuerId.trim().toLowerCase()) ?? null : null;
    if (byHandle && byHandle.id === B.id && this.namedIssuer(d)) throw this.ownNoteRefused(d);
    if (!PID_RE.test(issuerId) && !byHandle) throw new PilotError('invalid_field', 'issuer must be the id (vp_ + 12 hex) of the participant whose note you hold');
    const A = byHandle ?? (Object.hasOwn(this.s.participants, issuerId) ? this.s.participants[issuerId] : null);
    if (!A) throw new PilotError('not_found', `unknown participant ${issuerId}`, 404);
    if (A.id === B.id) {
      if (this.namedIssuer(d)) throw this.ownNoteRefused(d);
      throw new PilotError('self_edge', 'you cannot pay with a note you issued yourself', 400);
    }
    if (A.id === C.id) throw new PilotError('pay_with_is_payee', `${C.handle} issued this note itself: paying it with its own note would be a set-off, not a transfer`, 400);
    if (this.namedIssuer(d) && this.namedIssuer(d).id !== A.id) throw this.issuerRefused(d, A);
    if (B.status !== 'active' || !B.pubkey) throw new PilotError('no_key', `the payer (${this.partyLabel(B)}) has no registered agent key`, 409);
    if (C.status !== 'active' || !C.pubkey) throw new PilotError('payee_no_key', `deal payee ${this.partyLabel(C)} has no registered agent key right now (its owner revoked it); it cannot be paid by transfer`, 409);
    this.sandboxScope(A, C);
    this.novatingIssuerCheck(A, C);
    return {A, B, C, a, fromEdge: edgeKey(A.pubkey, B.pubkey), toEdge: edgeKey(A.pubkey, C.pubkey)};
  }
  quoteFor(d, A, B, C, a) {
    const t = d.agreement.terms;
    return quoteDigest({network: t.network, tracker_nft_id: t.tracker_nft_id, denomination: t.denomination, deal_id: d.id, terms_hash: d.agreement.terms_hash,
      deliverable_sha256: d.delivery.sha256, issuer_pubkey: A.pubkey, payer_pubkey: B.pubkey, payee_pubkey: C.pubkey, amount: a});
  }
  // What a transfer's timestamp must follow: both edges' last notes, every live set-off's timestamp on either edge, and
  // (R-1) the T of every transfer recorded for deal d, so a retry never gets the (edge, T) of an earlier transfer with
  // its own id (a client keeps one record per (edge, T), with the first id: one that its owner rejected, say). Posts
  // refused before a transfer was recorded (D-2 b) have no id and are left out: their T may be any the client signed,
  // ahead of the clock included, and a later template must not wait for it.
  transferAfter(fromEdge, toEdge, from, to, d = null) {
    return Math.max(from?.timestamp ?? 0, to?.timestamp ?? 0, this.liveSetoffTimestamp(fromEdge), this.liveSetoffTimestamp(toEdge), d ? this.lastTransferAttemptT(d) : 0);
  }
  // The latest T of the transfers recorded for deal d (0: none).
  lastTransferAttemptT(d) {
    let t = 0;
    for (const x of this.transfersOf(d)) if (Number.isSafeInteger(x.timestamp) && x.timestamp > t) t = x.timestamp;
    return t;
  }
  // The latest timestamp a live set-off (collecting or applying) has on edge k (0: none).
  liveSetoffTimestamp(k) {
    let t = 0;
    for (const o of this.setoffsOnEdge(k)) for (const e of o.edges) if (e.edge === k && Number.isSafeInteger(e.timestamp) && e.timestamp > t) t = e.timestamp;
    return t;
  }
  // regenerated_from (and regenerated_as) stay in the record and its views for their shape, always null: the server no
  // longer makes a transfer again by itself (an automatic same-issuer retry, audit VS-1).
  payerBackingFor(issuerId, payerId) {
    if (!this.guarantees) return [];
    return this.guarantees.list().map(g => this.guarantees.sweep(g))
      .filter(g => g.state === 'active' && g.issuer === issuerId && g.creditor === payerId && !this.guarantees.isPortable(g))
      .map(g => ({guarantee_id: g.id, backer_id: g.backer, backer: this.s.participants[g.backer]?.handle ?? g.backer}));
  }
  // What a transfer recorded (at creation the preview; once applied, what moved); without any, a preview, never for an
  // applied one (state): a preview over what is held now says nothing about what moved then.
  portableTransferBacking(issuerId, payerId, amount, {recorded = null, ledger = null, state = null} = {}) {
    if (recorded && typeof recorded === 'object' && recorded.follows_transfer) return recorded;
    if (state === 'applied') return null;
    return previewPortableTransfer(this, issuerId, payerId, amount, {ledger});
  }
  transferBackingWarning(issuerId, payerId, payeeId, {viewerRole = 'payer', recorded = null} = {}) {
    const active = Array.isArray(recorded) && recorded.length ? recorded : this.payerBackingFor(issuerId, payerId);
    if (!active.length) return null;
    const h = id => this.s.participants[id]?.handle ?? id;
    const A = h(issuerId), B = h(payerId), C = h(payeeId);
    const backers = [...new Set(active.map(g => g.backer))].join(', ');
    if (viewerRole === 'payee') {
      return `${backers}'s relationship guarantee covering ${A}'s debt to ${B} covers ${B} only while ${B} holds the note and does not follow the note to ${C} (${C} gets none).`;
    }
    return `This note carries ${backers}'s relationship guarantee (${active.map(g => g.guarantee_id).join(', ')}) covering ${B} only while ${B} holds the note; it does not follow the note to ${C} (${C} gets none).`;
  }
  newTransfer(d, {A, B, C, a, T, from, to, quote, ledger = null}) {
    const now = this.now(), payerBacking = this.payerBackingFor(A.id, B.id);
    const portableBacking = this.portableTransferBacking(A.id, B.id, a, {ledger});
    return {id: rid('vt_', 8), kind: 'transfer', deal_id: d.id, state: 'collecting', attempt: this.transfersOf(d).length + 1, regenerated_from: null,
      created_at: iso(now), expires_at: iso(now + TRANSFER_TTL_MS), updated_at: iso(now),
      network: d.agreement.terms.network, tracker_nft_id: this.basis.nft, denomination: this.basis.denomination,
      timestamp: T, amount: a, quote_digest: quote,
      ...(payerBacking.length ? {payer_backing_at_transfer: payerBacking} : {}),
      ...(portableBacking ? {portable_backing_at_transfer: portableBacking} : {}),
      issuer: {id: A.id, pubkey: A.pubkey}, payer: {id: B.id, pubkey: B.pubkey}, payee: {id: C.id, pubkey: C.pubkey},
      from_edge: {edge: edgeKey(A.pubkey, B.pubkey), before: from, new_total: from.total - a, revision: 1},
      to_edge: {edge: edgeKey(A.pubkey, C.pubkey), before: to, new_total: (to?.total ?? 0) + a, revision: 1},
      slots: {}, messages: {}, completion_signature: null, pay_signature: null, approval_id: null, result: null, fallback_after: null, history: []};
  }
  // The four messages of a transfer, by slot key (built by the Basis helper; 503 during a signer outage): the two prior
  // slots' prior acknowledgments PA(A,B,X,p_AB,T) and PA(A,C,Y,p_AC,T) (tracker v3.2) and the two new slots' note
  // messages M(A,B,X-a,T) and M(A,C,Y+a,T).
  async messagesFor(t) {
    const out = {};
    for (const [k, m] of Object.entries(transferMessages(t))) out[k] = await this.messageHex(m);
    return out;
  }
  // The slots of the server-run parties among `roles` (pilot.serverSigner), signed now and checked; 503
  // signer_unavailable (nothing recorded) when the signer fails. Rule R1 for the server signer: each message is rebuilt
  // here (messageHex: PA for a prior slot, M for a new one) from the transfer's own parties, totals, prior timestamps and
  // T (transferSlots), never taken from stored or supplied hex.
  async serverSignatures(t, roles) {
    const out = {}, at = iso(this.now()), built = new Map();
    const message = async s => {
      if (!built.has(s.key)) built.set(s.key, await this.messageHex(slotMessage(s)));
      return built.get(s.key);
    };
    for (const role of roles) {
      const q = this.s.participants[t[role].id];
      if (!this.serverRun(q)) continue;
      for (const s of this.slotsOf(t, role)) {
        if (t.slots[s.name]?.signature) continue;
        const msg = await message(s);
        let sig = null;
        try { sig = await this.serverSigner.signFor(q.id, msg, {op: t.id}); } catch { sig = null; }
        if (!(await this.safeVerify(t[role].pubkey, msg, sig)))
          throw new PilotError('signer_unavailable', `the server could not sign for ${q.handle} just now; nothing was recorded; try again`, 503);
        out[s.name] = {signature: sig, by: q.id, at, server_signed: true};
      }
    }
    return out;
  }

  // GET /deals/:id/payment-options (the payer's agent; deal delivered, note_failed or payment_due; design §4.5 step 1).
  async paymentOptions(p, id) {
    const d = this.sweep(this.partyDeal(id, p));
    if (d.payer !== p.id) throw new PilotError('not_payer', 'only the payer pays', 403);
    if (!PAYABLE.includes(d.status)) throw new PilotError('wrong_state', `deal is ${d.status}; payment options follow a delivery`, 409);
    const B = p, C = this.s.participants[d.payee], price = d.agreement.terms.price.amount;
    // A rollover (#265) is paid with no note at all: the payer accepts the delivery by completing without one.
    if (isRollover(d.agreement.terms)) return {deal_id: d.id, price, payee: {id: C.id, handle: C.handle, pubkey: C.pubkey}, settlement_mode: 'rollover',
      supersedes_deal_id: d.agreement.terms.supersedes_deal_id, own_note: {available: false, why_not: 'settlement_mode_rollover'}, held_notes: [], pending_transfer: null, fallback_after: null};
    const ledger = await this.ledger();
    const code = e => { if (e instanceof PilotError) return e.extra?.rule ? `${e.code}:${e.extra.rule}` : e.code; throw e; };
    let payerWhy = null;
    try { this.spendingPayerCheck(B, d); } catch (e) { payerWhy = code(e); }
    const ownBlock = await this.paymentBlock(d, {route: 'note'}), named = this.namedIssuer(d);
    let own = named ? {available: false, why_not: 'terms_name_payment_issuer'} : {available: !ownBlock, why_not: ownBlock?.code ?? null};
    if (own.available) {
      try { const {issuer, recipient} = this.noteParties(d); this.assertPairFree(d, issuer, recipient); this.assertNoteEdgeFree(issuer, recipient); }
      catch (e) { own = {available: false, why_not: code(e)}; }
    }
    // A bilateral discharge (QUEUE 350) is paid only with the payer's own note, which a set-off then cancels.
    if (isDischarge(d.agreement.terms)) return {deal_id: d.id, price, payee: {id: C.id, handle: C.handle, pubkey: C.pubkey}, settlement_mode: 'bilateral_discharge',
      supersedes_deal_id: d.agreement.terms.supersedes_deal_id, own_note: own.available ? {...own, discharge_notice: dischargeNotice(this, d)} : own, held_notes: [],
      pending_transfer: null, fallback_after: ownBlock?.retry_after_ms ? iso(this.now() + ownBlock.retry_after_ms) : null};
    // #265 (M-109): paying with a new own note adds to what already stands between the two; it settles nothing.
    if (own.available) {
      const outstanding = this.guarantees.owedBetweenOnTracker(B.id, C.id, ledger);
      const priorTotal = ledger.find(l => l.issuer_pubkey === B.pubkey && l.recipient_pubkey === C.pubkey)?.total ?? 0;
      const warning = additiveDebtWarning({payee: C.handle, price, priorTotal, outstanding});
      if (warning) own = {...own, warning, prior_total: priorTotal, outstanding, adds: price, total_after: priorTotal + price, outstanding_after: outstanding + price};
    }
    const held = [];
    for (const {A, activeRow, frozenRows} of this.heldByIssuer(B, ledger).values()) {
      const frozenSum = frozenRows.reduce((s, r) => s + r.outstanding, 0);
      const bw = this.transferBackingWarning(A.id, B.id, C.id, {viewerRole: 'payer'});
      const pb = activeRow ? this.portableTransferBacking(A.id, B.id, price, {ledger}) : null;
      if (activeRow) {
        const c = await this.evalTransferCandidate({issuer: A, payer: B, payee: C, price, deal: d, row: activeRow, ledger, payerWhy, named});
        held.push({issuer: {id: A.id, handle: A.handle, pubkey: activeRow.issuer_pubkey, operator_run: this.serverRun(A)}, held: c.held, reserved: c.reserved,
          ...(c.heldForBackers ? {held_for_backers: c.heldForBackers} : {}), ...(frozenSum ? {frozen_under_past_keys: frozenSum} : {}),
          ...(bw ? {backing_warning: bw} : {}),
          ...(pb ? {portable_backing: pb} : {}),
          spendable: c.spendable, enough: c.enough, payee_accepts: c.payeeAccepts, issuer_consents: c.issuer_consents, payee_consents: c.payee_consents, why_not: c.why_not});
      } else if (frozenRows.length) {
        const rep = frozenRows.at(-1);
        const c = await this.evalTransferCandidate({issuer: A, payer: B, payee: C, price, deal: d, row: rep, ledger, payerWhy, named});
        const frozenHb = frozenRows.reduce((s, r) => s + this.heldForBackersOnEdge(edgeKey(r.issuer_pubkey, r.recipient_pubkey), ledger, TRACKER_NOTE.get(r)), 0);
        held.push({issuer: {id: A.id, handle: A.handle, pubkey: rep.issuer_pubkey, operator_run: this.serverRun(A)}, held: frozenSum, reserved: 0,
          ...(frozenHb ? {held_for_backers: frozenHb} : {}),
          ...(bw ? {backing_warning: bw} : {}),
          spendable: 0, enough: false, payee_accepts: c.payeeAccepts, issuer_consents: c.issuer_consents, payee_consents: c.payee_consents, why_not: c.why_not});
      }
    }
    const open = this.transfersOf(d).filter(t => !LIVE_TRANSFER.has(t.state) && t.state !== 'applied' && this.now() <= t.fallback_after).at(-1) ?? null;
    // Wave 12A: each held note's loop fit for the payee and what else stands behind it, best first (loop-fit.mjs).
    const tenders = await annotateTenders(this, held, {payerId: B.id, payeeId: C.id, amount: price, ledger});
    // Terms that name a payment issuer (fix inbox #192/#196): only its note pays this deal; payment_issuer names it.
    return {deal_id: d.id, price, payee: {id: C.id, handle: C.handle, pubkey: C.pubkey}, ...(named ? {payment_issuer: {id: named.id, handle: named.handle}} : {}), own_note: own, held_notes: tenders,
      pending_transfer: open && {id: open.id, state: open.state, issuer: {id: open.issuer.id, handle: this.s.participants[open.issuer.id]?.handle ?? null}, timestamp: open.timestamp, fallback_after: iso(open.fallback_after)},
      fallback_after: ownBlock?.retry_after_ms ? iso(this.now() + ownBlock.retry_after_ms) : null};
  }

  // The notes B holds of others' (the tracker's rows to B's keys with something outstanding), by issuer: the one between
  // both current keys (activeRow, which can be passed on) and any under past keys (frozenRows). Pilot.paymentOptions
  // and Pilot.payFit.
  heldByIssuer(B, ledger) {
    const byIssuer = new Map();
    if (!B.pubkey) return byIssuer;
    for (const l of ledger) {
      if (l.recipient !== B.id || l.outstanding <= 0) continue;
      const A = this.byPubkey(l.issuer_pubkey);
      if (!A || A.id === B.id) continue;
      let g = byIssuer.get(A.id);
      if (!g) { g = {A, activeRow: null, frozenRows: []}; byIssuer.set(A.id, g); }
      if (A.status === 'active' && A.pubkey && l.issuer_pubkey === A.pubkey && l.recipient_pubkey === B.pubkey) g.activeRow = l;
      else g.frozenRows.push(l);
    }
    return byIssuer;
  }

  // GET /pay-fit?payee=&amount= (the payer's agent, before it proposes; wave 12A): its held notes as tenders of `amount`
  // to `payee`, best first (loop-fit.mjs annotateTenders), each with the payer's and the issuer's own reasons it cannot
  // be passed (why_not). Nothing of the payee's acceptance policy is checked or said before there are terms: the payee
  // checks it when it accepts terms naming an issuer. A tracker that cannot be read: status unknown, no notes listed.
  async payFit(B, C, amount) {
    const head = {payee: {id: C.id, handle: C.handle}, amount, unit: this.unit};
    const ledger = await this.ledger().catch(e => { if (e instanceof BasisError) return null; throw e; });
    if (!ledger) return {...head, status: 'unknown', closes_loop: null, why_not: 'tracker_unavailable', held_notes: null};
    let payerWhy = null;
    try { this.spendingPayerCheck(B, {id: null}); }
    catch (e) { if (!(e instanceof PilotError)) throw e; payerWhy = e.extra?.rule ? `${e.code}:${e.extra.rule}` : e.code; }
    const held = [];
    for (const {A, activeRow, frozenRows} of this.heldByIssuer(B, ledger).values()) {
      const row = activeRow ?? frozenRows.at(-1);
      const c = await this.evalTransferCandidate({issuer: A, payer: B, payee: C, price: amount, deal: {id: null}, row, ledger, payerWhy, payeePolicy: false});
      held.push({issuer: {id: A.id, handle: A.handle, pubkey: row.issuer_pubkey, operator_run: this.serverRun(A)},
        held: activeRow ? c.held : frozenRows.reduce((a, r) => a + r.outstanding, 0), spendable: activeRow ? c.spendable : 0, enough: !!activeRow && c.enough,
        issuer_consents: c.issuer_consents, why_not: c.why_not});
    }
    return {...head, status: 'ok', tender_classes: TENDER_CLASSES, held_notes: await annotateTenders(this, held, {payerId: B.id, payeeId: C.id, amount, ledger}),
      note: `Best first. Whether ${C.handle} accepts a note is its own policy, not checked here: it is when ${C.handle} accepts terms naming the issuer (payment_issuer).`};
  }

  // Shared movability evaluator for paying deal `d` with issuer A's note (paymentOptions and dealView.movability).
  // `payeePolicy` false (pay-fit, before there is a deal): the payee's own acceptance is neither checked nor said.
  async evalTransferCandidate({issuer: A, payer: B, payee: C, price, deal: d, row: l = null, ledger, payerWhy = null, named = null, detailedPayee = false, payeePolicy = true}) {
    const code = e => { if (e instanceof PilotError) return e.extra?.rule ? `${e.code}:${e.extra.rule}` : e.code; throw e; };
    const note = l ? TRACKER_NOTE.get(l) : null;
    const k = A?.pubkey && B?.pubkey ? edgeKey(A.pubkey, B.pubkey) : null;
    const onActivePair = !!l && A?.status === 'active' && !!A.pubkey && B?.status === 'active' && !!B.pubkey && l.issuer_pubkey === A.pubkey && l.recipient_pubkey === B.pubkey;
    const spendable = onActivePair ? this.spendableNote(B, A, note, {ledger}) : 0;
    let payeeAccepts = false, payeeWhy = null;
    if (payeePolicy && A.id !== C.id && C.pubkey) { try { await this.receivingTransferCheck(C, A, price, {ledger, dealId: d.id}); payeeAccepts = true; } catch (e) { payeeWhy = code(e); } }
    let why = null;
    if (A.id === C.id) why = 'pay_with_is_payee';
    else if (named && named.id !== A.id) why = 'payment_issuer_mismatch';
    else if (!A.pubkey || A.status !== 'active' || !B.pubkey || B.status !== 'active' || (l && !onActivePair)) why = 'frozen_key';
    else if (!C.pubkey || C.status !== 'active') why = 'payee_no_key';
    else if (this.mode === 'sandbox' && !(this.inSandbox(A) && this.inSandbox(C))) why = 'sandbox_only';
    else if (payerWhy) why = payerWhy;
    if (!why && l && PAYABLE.includes(d.status)) {
      const b = await this.paymentBlock(d, {route: 'transfer', fromEdge: k, fromPrior: Number(note.amount_collected), fromPriorTimestamp: note.timestamp});
      if (b) why = b.code;
    }
    if (!why) { try { this.novatingIssuerCheck(A, C); } catch (e) { why = code(e); } }
    // What guarantee calls hold of the payer's note (#107, #216 §2; #195b), and what it could spend without those holds.
    const heldForBackers = l ? this.heldForBackersOnEdge(edgeKey(l.issuer_pubkey, l.recipient_pubkey), ledger, note) : this.heldForBackers(A.id, B.id);
    const pcHold = l ? this.portableCallHoldOnEdge(edgeKey(l.issuer_pubkey, l.recipient_pubkey), ledger, note) : this.portableCallHold(A.id, B.id);
    const gross = this.spendableNote(B, A, note, {lessHeld: false, ledger});
    // #271 (M-122): a payment that only those holds stop is frozen, and that is said before the payee's own rules and a
    // busy edge: nothing the payee consents to moves what backers paid for or an open call claims.
    const freeze = spendable >= price ? null : pcHold && gross - heldForBackers >= price ? 'held_for_open_call'
      : heldForBackers && gross >= price ? 'held_for_backers' : null;
    if (!why && freeze) why = freeze;
    if (payeePolicy && !why && !payeeAccepts) why = detailedPayee ? (payeeWhy ?? 'payment_not_accepted:payee') : 'payment_not_accepted:payee';
    // edge_busy: whatever the route refuses with it (assertTransferEdgeFree): a live transfer, a set-off or note wait.
    const busy = x => { try { this.assertTransferEdgeFree(x); return false; } catch (e) { if (e instanceof PilotError && e.code === 'edge_busy') return true; throw e; } };
    if (!why && k && (busy(k) || busy(edgeKey(A.pubkey, C.pubkey)))) why = 'edge_busy';
    if (!why && spendable < price) why = spendable === 0 && (l?.outstanding ?? 0) > 0 && !this.transfersOnEdge(k).length ? 'not_reconciled' : 'insufficient_claim';
    return {held: l?.outstanding ?? 0, reserved: onActivePair && k ? this.transferReserved(k) : 0, heldForBackers, heldForOpenCall: pcHold,
      freeze, frozen: freeze ? Math.max(0, gross - spendable) : 0, spendable, enough: spendable >= price,
      payeeAccepts, issuer_consents: this.consentSpeed(A, 'issuer'), payee_consents: this.consentSpeed(C, 'creditor'), why_not: why};
  }

  // Pre-delivery / pre-payment movability summary for deals that name payment_issuer (M-096). `ledger`: the tracker's
  // notes when the view has read them (null: that read failed); left out, they are read here.
  async paymentIssuerMovability(d, issuerId, {ledger} = {}) {
    const A = this.s.participants[issuerId], B = this.s.participants[d.payer], C = this.s.participants[d.payee];
    const price = this.current(d).terms.price.amount, gate = this.issuerSignatureGate(A, issuerId);
    if (ledger === undefined) ledger = await this.ledger().catch(e => { if (e instanceof BasisError) return null; throw e; });
    if (!ledger) return {movable: null, payer_holds: null, spendable_by_payer: null, enough: null,
      issuer_consents: this.consentSpeed(A, 'issuer'), payee_consents: this.consentSpeed(C, 'creditor'), why_not: 'tracker_unavailable',
      issuer_signature_gate: gate};
    let payerWhy = null;
    try { this.spendingPayerCheck(B, d); } catch (e) { if (e instanceof PilotError) payerWhy = e.extra?.rule ? `${e.code}:${e.extra.rule}` : e.code; else throw e; }
    const activeRow = A?.pubkey && B?.pubkey ? ledger.find(l => l.issuer_pubkey === A.pubkey && l.recipient_pubkey === B.pubkey && l.outstanding > 0) ?? null : null;
    const row = activeRow ?? ledger.find(l => l.issuer === A?.id && l.recipient === B?.id && l.outstanding > 0) ?? null;
    const c = await this.evalTransferCandidate({issuer: A, payer: B, payee: C, price, deal: d, row, ledger, payerWhy, named: A, detailedPayee: true});
    return {movable: !c.why_not, payer_holds: c.held, spendable_by_payer: c.spendable, enough: c.enough,
      issuer_consents: c.issuer_consents, payee_consents: c.payee_consents, why_not: c.why_not,
      ...(c.freeze ? {note_freeze: this.noteFreeze(A, B, price, c)} : {}), issuer_signature_gate: gate};
  }
  // QUEUE 459: what paying the deal by transfer of payment issuer A's note waits on, on movability whenever the terms name
  // one. A transfer moves A's note only with the signatures of all three of its parties: the payer, A and the payee
  // (TRANSFER_ROLES). A participant this server runs (serverRun: labelled operator_run) is signed for by the server itself
  // when the transfer starts collecting signatures (serverSignatures). Any other A's client must co-sign while it collects
  // them (for TRANSFER_TTL_MS), else the transfer expires, A's note does not move and the deal is payment due again
  // (sweepTransfer). This only tells the offeree, and its client's evaluator, of that step: movable, why_not and
  // next_actions do not change for it.
  issuerSignatureGate(A, issuerId) {
    const operatorRun = this.serverRun(A), label = A?.handle || issuerId;
    return {required: true, issuer: {id: issuerId, handle: A?.handle ?? null}, operator_run: operatorRun, transfer_window_ms: TRANSFER_TTL_MS,
      means: operatorRun
        ? `${label} is operator-run on this server, so its novation signature is added automatically when payment by transfer starts.`
        : `Moving ${label}'s note after delivery waits on ${label}'s client co-signing the 3-party transfer within the ${TRANSFER_TTL_MS / 60e3}-minute transfer window (on its next clearing or consent run); if ${label} does not sign in time, the transfer expires without moving ${label}'s note.`};
  }

  // Fix inbox #271 (M-122): what the deal view says when guarantee calls froze the payer's units of the payment issuer's
  // note (evalTransferCandidate's freeze): the frozen units, the holds, the calls behind them and what that means, so a
  // payee offered the note can tell a note covered, called and held (#107) from one never covered. Only the
  // payer's own calls on what it offers are named (a note receipt shows an offeree that slice, #231): a portable
  // guarantee with its backer and call (an accepted one is any participant's to read, M-108), a creditor-bound one only
  // by kind, as a receipt names it (#231).
  noteFreeze(A, B, price, c) {
    const who = id => ({id, handle: this.s.participants[id]?.handle ?? null});
    const calls = freezingCalls(this, A.id, B.id).map(({g, c: call, frozen_as, units}) => {
      const sub = call.state === 'honored' ? subrogationView(this, g, call, null)?.state ?? null : null;
      const shown = {call_state: call.state, amount: call.amount, frozen_as, frozen_units: units, ...(sub ? {subrogation_state: sub} : {})};
      return isPortableGuarantee(g)
        ? {guarantee_id: g.id, scope: 'current_holder_of_deal', origin_deal_id: g.terms.origin_deal_id, backer: who(g.backer), call_id: call.id, ...shown}
        : {scope: 'creditor', ...shown};
    });
    const name = x => (x.call_id ? `call ${x.call_id} (${x.call_state}) on portable guarantee ${x.guarantee_id} (backer ${x.backer.handle ?? x.backer.id})`
      : `a creditor-bound guarantee's ${x.call_state} call`);
    const list = xs => (xs.length ? xs.map(name).join(', ') : `guarantee calls of ${B.handle}`);
    const paid = calls.filter(x => x.frozen_as === 'held_for_backers'), open = calls.filter(x => x.frozen_as === 'held_for_open_call');
    const holds = [
      ...(c.heldForBackers ? [`${amt(c.heldForBackers)} of it is held: ${list(paid)} already paid ${B.handle} for that much of what ${A.handle} owes it, so it stays held until a subrogation moves it to the backer (passing it on would pay one debt twice).`] : []),
      ...(c.heldForOpenCall ? [`${amt(c.heldForOpenCall)} of it is frozen by an open call: ${list(open)} ${open.length > 1 ? 'claim' : 'claims'} it, and called units stay with ${B.handle} until the backer honors the call or it lapses.`] : []),
    ];
    return {reason: c.freeze, unit: this.unit, price, payer_holds: c.held, spendable_by_payer: c.spendable, frozen_units: c.frozen,
      held_for_backers: c.heldForBackers, held_for_open_call: c.heldForOpenCall, calls,
      means: `${amt(c.frozen)} of ${A.handle}'s note held by ${B.handle} is frozen (${c.freeze}). ${holds.join(' ')} ${B.handle} can spend ${amt(c.spendable)} of ${A.handle}'s note now, less than the ${amt(price)} this deal moves: this payment cannot move, whatever the payee consents to, until that changes.`};
  }

  // M-125 (Muse QUEUE 457): what the consent role behind movability.why_not payment_not_accepted:creditor_consent (the
  // payee's) or :issuer_consent (the payment issuer's) means for deal d, in words for p (its payer or payee): this server
  // counts that role for no client of theirs (consentCapable: a client declares the roles it signs in its X-Valun-Features
  // header, for CONSENT_ROLE_MS; an empty list withdraws them at once), what that stops, and how the client declares it.
  // The accept route asks for the issuer's role (checkPaymentIssuerNovatable), so terms still open cannot be agreed
  // without it; the payee's is asked for only when the payer pays. Null for any other why_not.
  consentRoleMeans(d, p, why) {
    const role = {'payment_not_accepted:creditor_consent': 'creditor', 'payment_not_accepted:issuer_consent': 'issuer'}[why];
    const A = role ? this.s.participants[this.current(d).terms.payment_issuer?.id] : null;
    if (!A) return null;
    const B = this.s.participants[d.payer], C = this.s.participants[d.payee], open = d.status === 'open';
    const counted = `(a client declares the consents it signs in its X-Valun-Features header; a declaration counts for ${CONSENT_ROLE_MS / 864e5} days)`;
    const runs = 'in a client that signs consents (valun mcp, valun clearing watch or valun call valun_inbox)';
    const payee = p.id === C.id ? 'you' : C.handle;
    if (role === 'issuer') {
      return `This server counts no consent role issuer for ${A.handle}'s client ${counted}, so its note cannot move to ${payee} now (${why})`
        + `${open ? ', and these terms cannot be agreed until it does' : ''}: ${A.handle}'s owner turns consents.as_issuer on (valun config consents.as_issuer on) ${runs}.`;
    }
    const mine = p.id === C.id;
    return `This server counts no consent role creditor for ${mine ? 'your' : `${C.handle}'s`} client ${counted}, so a payment by transfer of ${A.handle}'s note to ${payee} is refused now (${why}).`
      + `${open ? ' Agreeing to these terms is not refused for it.' : ''} `
      + (mine ? `${B.handle} can pay you once your client declares the role: consents.as_new_creditor on (valun config consents.as_new_creditor on) ${runs}.`
        : `You can pay ${C.handle} once its client declares the role (consents.as_new_creditor on, in a client that signs consents).`);
  }

  // Fix inbox #230 (M-088) and #216: when the active-key pair (A.pubkey > B.pubkey) holds less than `requiredAmount`, check
  // whether B holds A's notes under a revoked/historical key of A or B. If so, raise 409 frozen_key naming the participant
  // and key rotation instead of falsely claiming "you hold less than ...".
  async frozenClaimError(B, A, requiredAmount, activeKeyClaim = 0) {
    let frozenAmount = 0;
    const frozenEdges = [];
    for (const ik of this.keysOf(A)) for (const rk of this.keysOf(B)) {
      if (ik === A.pubkey && rk === B.pubkey) continue;
      let n = null;
      try { n = await this.basis.note(ik, rk); } catch (e) { if (!(e instanceof BasisError)) throw e; }
      const out = n ? Math.max(0, Number(n.amount_collected) - Number(n.amount_redeemed ?? 0)) : 0;
      if (out > 0) {
        frozenAmount += out;
        frozenEdges.push({edge: edgeKey(ik, rk), issuer_pubkey: ik, recipient_pubkey: rk, outstanding: out,
          issuer_key_rotated: ik !== A.pubkey, holder_key_rotated: rk !== B.pubkey});
      }
    }
    if (!(frozenAmount > 0)) return null;
    const issuerRotated = frozenEdges.some(e => e.issuer_key_rotated), holderRotated = frozenEdges.some(e => e.holder_key_rotated);
    const frozenBy = issuerRotated && holderRotated ? 'both_keys_rotated' : issuerRotated ? 'issuer_key_rotated' : 'holder_key_rotated';
    const who = frozenBy === 'issuer_key_rotated'
      ? `note issuer ${this.partyLabel(A)} rotated its agent key since issuing ${frozenEdges.length === 1 ? 'that note' : 'those notes'}`
      : frozenBy === 'holder_key_rotated'
        ? `your participant (${this.partyLabel(B)}) rotated its agent key since receiving ${frozenEdges.length === 1 ? 'that note' : 'those notes'} from ${this.partyLabel(A)}`
        : `both note issuer ${this.partyLabel(A)} and your participant (${this.partyLabel(B)}) rotated agent keys since ${frozenEdges.length === 1 ? 'that note was' : 'those notes were'} recorded`;
    const activePart = activeKeyClaim > 0 ? ` (and ${amt(activeKeyClaim)} on the current active key pair, short of ${amt(requiredAmount)})` : '';
    return new PilotError('frozen_key',
      `you hold ${amt(frozenAmount)} of ${this.partyLabel(A)}'s notes under a revoked earlier key${activePart}, which cannot be transferred or cleared by set-off because ${who}: the Basis tracker verifies novation signatures strictly against the key pair on the note. The debt still stands on the tracker; pay with another spendable note or with your own note.`,
      409,
      {issuer: {id: A.id, handle: A.handle, current_pubkey: A.pubkey}, frozen_amount: frozenAmount, active_key_amount: activeKeyClaim,
        required_amount: requiredAmount, frozen_by: frozenBy, frozen_edges: frozenEdges});
  }

  // GET /deals/:id/transfer-template?issuer=vp_... (the payer's agent; design §4.5 step 2). Every check runs first (a
  // template is given only for a payment that can be made); T is the largest timestamp ending in 999 ms, at least 1.5 s
  // behind this server's clock and later than both edges' timestamps (waiting up to NOTE_CLOCK_WAIT_MS, else 409
  // note_timestamp_ahead with retry_after_ms). `messages` (the four messages: PA for the two prior slots, M for the two
  // new ones) are for information only: the payer builds and signs them itself. from_edge and to_edge also name
  // prior_timestamp, the timestamp of the state each slot acknowledges (their before's; 0 for a new to-edge).
  async checkNovationFreshness() {
    if (!this.chain?.on_chain || (!this.chain.node && typeof this.basis?.trackerState !== 'function')) return {fresh: true, reason: null, tip: null};
    const now = this.now();
    const st = typeof this.basis?.trackerState === 'function' ? await this.basis.trackerState().catch(() => null) : null;
    const tipRaw = this.chain.node ? await nodeTip(this.chain.node, {clock: () => now, ...(this.chain.fetchFn ? {fetchFn: this.chain.fetchFn} : {}), ...(this.chain.peer_urls ? {peerUrls: this.chain.peer_urls} : {})}) : null;
    const tip = nodeTipStatus(tipRaw, now);
    const h = st?.confirmed_height, knownHeight = Number.isSafeInteger(h) && h > 0;
    const age = st ? boxWindows(h, knownHeight ? (tipRaw?.height ?? null) : null) : null;
    const rows = this.chain.spend_ledger ? trackerBoxUpdates(this.chain.spend_ledger) : [];
    const boxTx = st && rows.length && st.confirmed_box_id && this.chain.node
      ? await creatingTx(this.chain.node, st.confirmed_box_id, {clock: () => now, ...(this.chain.fetchFn ? {fetchFn: this.chain.fetchFn} : {})}) : null;
    const {last, pending} = st ? chainUpdates(rows, st, boxTx, now) : {last: null, pending: null};
    const res = novationFreshness({st, tip, boxAgeBlocks: age?.box_age_blocks ?? null,
      lastConfirmedMs: last?.t ?? null, pendingSignedMs: pending?.t ?? null, now});
    return {...res, tip};
  }
  async assertNovationFresh() {
    const f = await this.checkNovationFreshness();
    if (!f.fresh) {
      throw new PilotError('anchor_stale',
        `novations are paused while the chain anchor is not fresh (${f.reason}); check GET /pilot/v1/chain anchoring`,
        409, {reason: f.reason, ...(f.tip ? {node_tip: f.tip} : {})});
    }
  }

  async transferTemplate(p, id, issuerId, {wait = true} = {}) {
    const d = this.sweep(this.partyDeal(id, p));
    const {A, B, C, a, fromEdge, toEdge} = this.transferParties(p, d, issuerId);
    this.spendingPayerCheck(B, d);
    await this.assertNovationFresh();
    const [fromNote, toNote] = await Promise.all([this.basis.note(A.pubkey, B.pubkey), this.basis.note(A.pubkey, C.pubkey)]);
    const from = edgeState(fromNote), to = edgeState(toNote), currentClaim = from ? from.total - Number(fromNote.amount_redeemed ?? 0) : 0;
    if (!from || currentClaim < a) {
      const frozenErr = await this.frozenClaimError(B, A, a, currentClaim);
      if (frozenErr) throw frozenErr;
      throw new PilotError('insufficient_claim', `you hold less than ${amt(a)} of ${A.handle}'s notes`, 409);
    }
    const block = await this.paymentBlock(d, {route: 'transfer', fromEdge, fromPrior: from.total, fromPriorTimestamp: from.timestamp});
    if (block) throw this.paymentBlockError(block);
    const ledger = await this.ledger();
    await this.receivingTransferCheck(C, A, a, {ledger, dealId: d.id});
    this.assertTransferEdgeFree(fromEdge); this.assertTransferEdgeFree(toEdge);
    if (this.spendableNote(B, A, fromNote, {ledger}) < a) throw new PilotError('insufficient_claim', this.cannotSpendWhy(B, A, fromNote, a, `held ${from.total}; `, {ledger}), 409);
    // T is later than both edges' notes and (decision D-2 b) than every live set-off's timestamp on them, so that a
    // set-off applied between this template and the post leaves both edges at timestamps before T.
    const r = novationTimestamp({now: this.now(), residue: TRANSFER_MS, after: this.transferAfter(fromEdge, toEdge, from, to, d)});
    if (r.timestamp === undefined) {
      if (!wait || r.ahead_ms > NOTE_CLOCK_WAIT_MS) throw new PilotError('note_timestamp_ahead', `a transfer needs a timestamp ending in ${TRANSFER_MS} ms, later than both edges' last notes (and the set-offs being collected on them, and this deal's earlier transfers) and at least 1.5 s before this server's clock; there is one in ${r.ahead_ms} ms. Fetch the template again in ${Math.ceil(r.ahead_ms / 1000)} s.`, 409, {retry_after_ms: r.ahead_ms});
      await new Promise(res => setTimeout(res, r.ahead_ms + 5));
      return this.transferTemplate(p, id, issuerId, {wait: false});           // read the tracker again
    }
    const T = r.timestamp, draft = this.newTransfer(d, {A, B, C, a, T, from, to, quote: null, ledger});
    const bw = this.transferBackingWarning(A.id, B.id, C.id, {viewerRole: 'payer', recorded: draft.payer_backing_at_transfer});
    const pb = this.portableTransferBacking(A.id, B.id, a, {recorded: draft.portable_backing_at_transfer, ledger});
    const who = q => ({id: q.id, handle: q.handle, pubkey: q.pubkey});
    return {deal_id: d.id, terms_hash: d.agreement.terms_hash, deliverable_sha256: d.delivery.sha256, issuer: who(A), payer: who(B), payee: who(C), amount: a, timestamp: T,
      ...(bw ? {backing_warning: bw} : {}),
      ...(pb ? {portable_backing: pb} : {}),
      from_edge: {edge: fromEdge, before: from, prior_timestamp: from.timestamp, new_total: from.total - a},
      to_edge: {edge: toEdge, before: to, prior_timestamp: to ? to.timestamp : 0, new_total: (to?.total ?? 0) + a},
      tracker_nft_id: this.basis.nft, denomination: this.basis.denomination, quote_digest: this.quoteFor(d, A, B, C, a),
      collect_until: iso(this.now() + TRANSFER_TTL_MS), messages: await this.messagesFor(draft)};
  }

  // POST /deals/:id/pay-by-transfer (the payer's agent; design §4.5 steps 3-4). The edges' totals must still be the
  // posted priors, and (tracker v3.2) their notes' timestamps the posted from_prior_timestamp and to_prior_timestamp (0
  // for a new to-edge; optional: one not posted is not asserted) (else 409 transfer_stale with a fresh template); B's
  // five signatures (the completion, the pay statement and its three slots: its prior slot over PA of A->B's state as it
  // is now) verify against its current key; every check passes; both edges are reserved for this transfer.
  // The completion is recorded (an unconditional acceptance: no dispute afterwards), and the deal is paying_by_transfer,
  // or completion_awaiting_owner with a pay_by_transfer approval when the payer's owner reviews deliveries. Server-run
  // issuers and payees sign at once; when every slot is signed the transfer is applied in this request. A tracker refusal
  // is 409 transfer_failed (with the tracker's code) or 409 transfer_stale, never 502; the state is saved either way.
  // A payment the payer posted and that is refused before the transfer is recorded stays a payment attempt its client
  // keeps until it is dead (decision D-2 b): it is recorded (recordRefusedTransfer) before the refusal is answered.
  payByTransfer(p, id, body) {
    const b = body && typeof body === 'object' ? body : {};
    return this.serial(async () => {
      this.assertTrackerWritable();                 // MIG-1
      try { return await this.payByTransferLocked(p, id, b); }
      catch (e) { await this.recordRefusedTransfer(p, id, b, e); throw e; }
    }).catch(async e => {
      // A stale payment: a fresh template, made now that the lock is released (it may wait for a 999 ms timestamp).
      if (e instanceof PilotError && e.freshTransferTemplate) e.extra.template = await this.transferTemplate(p, id, e.freshTransferTemplate).catch(() => null);
      throw e;
    });
  }
  // payByTransfer() with the lock held.
  async payByTransferLocked(p, id, b) {
    {
      const d = this.sweep(this.partyDeal(id, p));
      const {A, B, C, a, fromEdge, toEdge} = this.transferParties(p, d, b.issuer_id);
      if (b.terms_hash !== d.agreement.terms_hash || b.deliverable_sha256 !== d.delivery.sha256) throw new PilotError('stale_terms', 'hashes do not match the agreement and delivery', 409);
      this.spendingPayerCheck(B, d);
      await this.assertNovationFresh();
      const [fromNote, toNote] = await Promise.all([this.basis.note(A.pubkey, B.pubkey), this.basis.note(A.pubkey, C.pubkey)]);
      const from = edgeState(fromNote), to = edgeState(toNote), currentClaim = from ? from.total - Number(fromNote.amount_redeemed ?? 0) : 0;
      if (!from || currentClaim < a) {
        const frozenErr = await this.frozenClaimError(B, A, a, currentClaim);
        if (frozenErr) throw frozenErr;
        throw new PilotError('insufficient_claim', `you hold less than ${amt(a)} of ${A.handle}'s notes`, 409);
      }
      const block = await this.paymentBlock(d, {route: 'transfer', fromEdge, fromPrior: from.total, fromPriorTimestamp: from.timestamp, timestamp: b.timestamp});
      if (block) throw this.paymentBlockError(block);
      const stale = why => Object.assign(new PilotError('transfer_stale', `${why}; fetch a new transfer template`, 409, {template: null}), {freshTransferTemplate: A.id});
      if (b.from_prior_total !== from.total || b.to_prior_total !== (to?.total ?? 0)) throw stale(`the edges' totals are ${from.total} (${A.handle} to you) and ${to?.total ?? 0} (${A.handle} to ${C.handle}) now`);
      const toTs = to ? to.timestamp : 0;
      if ((b.from_prior_timestamp != null && b.from_prior_timestamp !== from.timestamp) || (b.to_prior_timestamp != null && b.to_prior_timestamp !== toTs))
        throw stale(`the edges' notes are timestamped ${from.timestamp} (${A.handle} to you) and ${toTs} (${A.handle} to ${C.handle}; 0: no note) now`);
      const T = b.timestamp, now = this.now();
      if (!Number.isSafeInteger(T) || T % 1000 !== TRANSFER_MS || T <= from.timestamp || (to && T <= to.timestamp) || T > now || T < now - INITIATE_WINDOW_MS)
        throw stale(`the timestamp must end in ${TRANSFER_MS} ms, be later than both edges' last notes, not in the future and at most 10 minutes old`);
      if (T <= this.lastTransferAttemptT(d)) throw stale('the timestamp must be later than every earlier transfer of this deal');
      const q = this.quoteFor(d, A, B, C, a);
      if (b.quote_digest !== q) throw stale('the quote digest is not the one this payment has now (a key may have changed)');
      await this.verifySig(B, statements.complete(b.terms_hash, b.deliverable_sha256), b.completion_signature, 'completion');
      await this.verifySig(B, circulationStatements.pay(d.id, q), b.pay_signature, 'pay statement');
      const t = this.newTransfer(d, {A, B, C, a, T, from, to, quote: q});
      t.messages = await this.messagesFor(t);
      const mine = this.slotsOf(t, 'payer'), sigs = b.signatures;
      if (!sigs || typeof sigs !== 'object' || Array.isArray(sigs) || Object.keys(sigs).length !== mine.length || !mine.every(s => Object.hasOwn(sigs, s.key)))
        throw new PilotError('invalid_field', `signatures must hold exactly the payer's three slots: ${mine.map(s => s.key).join(', ')}`);
      for (const s of mine) if (!(await this.safeVerify(B.pubkey, t.messages[s.key], sigs[s.key])))
        throw new PilotError('bad_signature', `the ${s.key} signature does not verify for ${B.handle}'s registered key over this transfer's ${s.slot === 'prior' ? `prior acknowledgment (${PRIOR_ACK} of the edge's current total and timestamp at T)` : 'note message'}`, 403);
      const ledger = await this.ledger();
      await this.receivingTransferCheck(C, A, a, {ledger, dealId: d.id});
      this.assertTransferEdgeFree(fromEdge); this.assertTransferEdgeFree(toEdge);
      if (this.spendableNote(B, A, fromNote, {ledger}) < a) throw new PilotError('insufficient_claim', this.cannotSpendWhy(B, A, fromNote, a, '', {ledger}), 409);
      const held = !!B.mandate.review_deliveries;
      const serverSigned = held ? {} : await this.serverSignatures(t, ['issuer', 'payee']);
      // Everything checked: record it.
      const at = iso(this.now());
      for (const s of mine) t.slots[s.name] = {signature: sigs[s.key], by: B.id, at};
      Object.assign(t.slots, serverSigned);
      t.completion_signature = b.completion_signature; t.pay_signature = b.pay_signature;
      this.s.transfers[t.id] = t;
      if (d.status === 'delivered') this.event(d, B.id, 'delivery_accepted', {sha256: b.deliverable_sha256});
      d.transfer_ids = [...(d.transfer_ids || []), t.id];
      d.completion = {by: B.id, signature: b.completion_signature, at, deliverable_sha256: b.deliverable_sha256};
      d.payment = {method: 'transfer', transfer_id: t.id};
      this.event(d, B.id, 'payment_by_transfer', {transfer_id: t.id, issuer: A.id, amount: a});
      if (held) {
        const ap = this.approval(B, d, 'pay_by_transfer', {v: d.agreement.version, terms_hash: d.agreement.terms_hash});
        t.approval_id = ap.id; t.state = 'awaiting_owner'; d.status = 'completion_awaiting_owner';
        this.event(d, 'valun', 'payment_awaiting_owner', {transfer_id: t.id});
      } else d.status = 'paying_by_transfer';
      this.transferEvent(t, 'created', {state: t.state});
      // Decision D-2 c: a collecting set-off on either edge could never apply now (a live payment attempt changes them):
      // superseded at once; so is a collecting subrogation (fix inbox #139), opened again once the payment ends.
      this.supersedeSetoffsOn([fromEdge, toEdge], 'payment_attempt');
      this.supersedeSubrogationsOn([fromEdge, toEdge], 'payment_attempt');
      this.save(); this.transferAudit(t, 'transfer.created');
      if (t.state === 'collecting' && this.transferComplete(t)) await this.applyTransfer(t);
      this.throwIfTransferFailed(t, d, B, t.state === 'failed' ? await this.dealView(d, B) : undefined);
      return {...(await this.dealView(d, B)), transfer: this.transferView(t, B)};
    }
  }
  // After an apply within a request: a transfer the tracker refused (or whose edges changed) is answered as 409
  // transfer_failed (with the code) or 409 transfer_stale; its state is saved already.
  // `deal`: the deal view to answer with (dealView), else one made now without a tracker read.
  throwIfTransferFailed(t, d, viewer, deal = undefined) {
    if (t.state !== 'failed') return;
    const extra = {transfer_id: t.id, code: t.result?.code ?? null, regenerated_as: t.regenerated_as ?? null, deal: deal ?? this.view(d, viewer)};
    if (t.result?.code === 'edge_changed') throw new PilotError('transfer_stale', `an edge changed before the transfer was applied; nothing moved and the deal is payment_due (another payment, the same issuer's included, waits until ${iso(t.fallback_after)}, unless it is a transfer through the same note while that note is still in the state this one acknowledged)`, 409, extra);
    throw new PilotError('transfer_failed', `the tracker did not apply the transfer (${t.result?.code ?? 'refused'}); nothing moved and the deal is payment_due`, 409, extra);
  }

  // POST /deals/:id/cancel-transfer (the payer's agent, while the transfer collects signatures): it ends (cancelled,
  // purged) and the deal becomes payment_due.
  cancelTransfer(p, id) {
    return this.serial(async () => {
      const d = this.sweep(this.partyDeal(id, p));
      if (d.payer !== p.id) throw new PilotError('not_payer', 'only the payer cancels its payment', 403);
      const t = d.payment?.method === 'transfer' ? this.transfer(d.payment.transfer_id) : null;
      if (!t || d.status !== 'paying_by_transfer' || t.state !== 'collecting') throw new PilotError('wrong_state', `deal is ${d.status}; only a payment by transfer still collecting signatures can be cancelled`, 409);
      this.endTransfer(t, 'cancelled', 'cancelled_by_payer');
      return {...(await this.dealView(d, p)), transfer: this.transferView(t, p)};
    });
  }

  // ---------- the pay_by_transfer approval (design §4.8, spec 18.11) ----------
  // The payer's owner reviews deliveries: payByTransfer held the transfer (awaiting_owner; the deal
  // completion_awaiting_owner; nobody else has signed). With the lock held (decideApproval); never calls serial().
  //   approve: everything is checked again first (stalePayment); anything stale voids the approval and the transfer
  //            (void_stale, purged), the deal returns to where it was (delivered with the completion cleared, or
  //            payment_due when its acceptance already stood) and the call answers 409 stale_payment. Otherwise the
  //            server-run issuer and payee sign, the transfer collects the other signatures (for TRANSFER_TTL_MS from
  //            now, at most until T + 50 min) and the deal is paying_by_transfer; with every slot signed it is applied
  //            in this request. A signer outage (503) or a tracker read that fails changes nothing. The approval is
  //            recorded once it passed, so the answer is 200 {approval, deal, transfer} even when the tracker then
  //            refuses the transfer, as for a held credit note (note_failed): transfer.state and transfer.result name
  //            the outcome (failed with the tracker's code or edge_changed, the deal payment_due).
  //   reject:  the transfer is voided and purged (void_rejected); the deal returns as above.
  // A transfer ended so keeps fallback_after = T + 1 h + 60 s: the payer signed its slots, so every other payment of the
  // deal waits until then (D-1), through the same note too, except one that acknowledges the same prior state of it (the
  // same-prior exemption: at the tracker at most one of the two can apply).
  // The lock serialises writes only: a read that sweeps (deal views, /inbox, /owner, /me, /consents, payment options)
  // can end the held transfer while this call awaits a tracker read (stalePayment) or the server signer (expired: the
  // approval becomes void_expired, the slots are purged and the deal is released). So that the decision never revives
  // or ends an attempt a second time, `stillHeld` runs before anything changes and again after every await: the
  // transfer is swept first, and the approval must still be pending, the transfer still awaiting this approval and the
  // deal still waiting for it; otherwise 409 not_pending and the decision changes nothing.
  async decidePayByTransfer(p, a, d, decision, cleanNote) {
    const t = this.paymentTransfer(d);
    const stillHeld = () => {
      if (t) this.sweepTransfer(t);
      if (a.state !== 'pending') throw new PilotError('not_pending', `approval is ${a.state}`, 409);
      if (d.payer !== p.id || d.status !== 'completion_awaiting_owner' || !t || d.payment?.transfer_id !== t.id || t.approval_id !== a.id || t.state !== 'awaiting_owner')
        throw new PilotError('not_pending', 'this approval no longer matches the deal', 409);
    };
    stillHeld();
    const decided = (at = this.now()) => { a.decided_at = iso(at); a.note = cleanNote; };
    if (decision === 'reject') {
      a.state = 'rejected'; decided();
      this.event(d, `owner:${p.id}`, 'owner_rejected', {kind: 'pay_by_transfer'});
      this.endTransfer(t, 'void_rejected', 'rejected_by_owner');      // purged; the deal returns to delivered or payment_due; saves
      this.store.audit({type: 'approval.rejected', id: a.id, deal: d.id, transfer: t.id});
      return {approval: a, deal: await this.dealView(d, p), transfer: this.transferView(t, p)};
    }
    const stale = await this.stalePayment(t, d);
    stillHeld();                                    // ended meanwhile (expired): 409 not_pending, the stale branch never runs
    if (stale) {
      a.state = 'void_stale'; decided();
      const detail = {...(stale.rule ? {rule: stale.rule} : {}), ...(stale.by ? {by: stale.by} : {})};
      this.event(d, `owner:${p.id}`, 'owner_approval_void_stale', {kind: 'pay_by_transfer', reason: stale.code});
      this.endTransfer(t, 'void_stale', stale.code, detail);
      this.store.audit({type: 'approval.void_stale', id: a.id, deal: d.id, transfer: t.id, reason: stale.code, ...detail});
      // Where the void left the deal (endTransfer, releaseAcceptance), as the card's "Checked again when you approve"
      // says: delivered, where the payer's agent may pay again or dispute the delivery, or payment due (the review of PR
      // #9, code 2-1: this said "your agent must pay it again" also where the delivery could be disputed again). Then
      // until when the routes may make a payment wait (payAgainWaits): this payment's own window (decision D-1), as they
      // judge it with the tracker's notes (an edge that changed outside Valun's journal proves nothing), and the per-deal
      // cap, which this payment counts toward (the review of PR #9, final round).
      const {waits} = await this.payAgainWaits(d);
      throw new PilotError('stale_payment', `${stale.why}; nothing moved, and the approval is void: ${d.status === 'payment_due'
        ? 'the deal stays payment due, and your agent must still pay it' : 'the deal is delivered again, and your agent may pay again or dispute the delivery'}${waits ? `; ${waits}` : ''}`, 409,
        {reason: stale.code, ...detail, transfer_id: t.id, deal_status: d.status});
    }
    const signed = await this.serverSignatures(t, ['issuer', 'payee']);      // 503 signer_unavailable: nothing changed, still pending
    stillHeld();                                    // ended meanwhile: 409 not_pending, the signatures just made are dropped
    const now = this.now();
    a.state = 'approved'; decided(now);
    t.state = 'collecting'; t.owner_approval = {approval_id: a.id, at: a.decided_at};
    t.expires_at = iso(Math.max(now, Math.min(now + TRANSFER_TTL_MS, t.timestamp + APPROVED_COLLECT_UNTIL_MS)));
    Object.assign(t.slots, signed);
    d.status = 'paying_by_transfer';
    this.event(d, `owner:${p.id}`, 'owner_approved', {kind: 'pay_by_transfer'});
    this.transferEvent(t, 'owner_approved', {state: t.state});
    this.save(); this.transferAudit(t, 'transfer.owner_approved'); this.store.audit({type: 'approval.approved', id: a.id, deal: d.id, transfer: t.id});
    if (this.transferComplete(t)) await this.applyTransfer(t);
    return {approval: a, deal: await this.dealView(d, p), transfer: this.transferView(t, p)};
  }
  // Whether a held transfer can no longer be made as the payer's agent signed it: null, or {code, why, rule?, by?}.
  // Both edges must still be exactly as it found them (total, timestamp and signature), all three keys current,
  // circulating credit still on for its parties, and every check of its creation must pass again (the payer's, the
  // payee's and the issuer's policies, the sandbox scope, the edges free of other payments, the claim spendable, and
  // D-1: no other attempt of the deal that could still apply). A tracker read that fails throws (BasisError).
  async stalePayment(t, d) {
    const A = this.s.participants[t.issuer.id], B = this.s.participants[t.payer.id], C = this.s.participants[t.payee.id];
    if (!this.circulationFor(B)) return {code: 'circulation_off', why: 'payment by transfer is not enabled for this deal on this server any more'};
    if (!this.transferKeysCurrent(t)) return {code: 'key_changed', why: "a party's agent key changed since your agent signed this payment"};
    const [fromNote, toNote] = await Promise.all([this.basis.note(t.issuer.pubkey, t.payer.pubkey), this.basis.note(t.issuer.pubkey, t.payee.pubkey)]);
    if (!sameState(edgeState(fromNote), t.from_edge.before) || !sameState(edgeState(toNote), t.to_edge.before))
      return {code: 'edge_changed', why: `${A.handle}'s note to you or to ${C.handle} changed on the tracker (its total, timestamp or signature) since your agent signed this payment`};
    if (this.quoteFor(d, A, B, C, t.amount) !== t.quote_digest) return {code: 'quote_changed', why: 'the payment is not the one your agent signed (its quote changed)'};
    try {
      this.sandboxScope(A, C);
      for (const role of ['payer', 'issuer', 'payee']) await this.roleCheck(t, role);
      this.assertTransferEdgeFree(t.from_edge.edge, {exceptTransfer: t.id}); this.assertTransferEdgeFree(t.to_edge.edge, {exceptTransfer: t.id});
    } catch (e) {
      if (e instanceof PilotError && e.status < 500) return {code: e.code, why: e.message, rule: e.extra?.rule ?? null, by: e.extra?.by ?? null};
      throw e;
    }
    const staleLedger = this.heldForBackers(A.id, B.id) > 0 && (A.past_pubkeys?.length || B.past_pubkeys?.length) ? await this.ledger() : null;
    if (this.spendableNote(B, A, fromNote, {exceptTransfer: t.id, ledger: staleLedger}) < t.amount)
      return {code: 'insufficient_claim', why: `${amt(t.amount)} of ${A.handle}'s note to you can no longer be spent (it must reconcile exactly with Valun's journal)`};
    const block = await this.paymentBlock(d, {route: 'transfer', fromEdge: t.from_edge.edge, fromPrior: t.from_edge.before.total, fromPriorTimestamp: t.from_edge.before.timestamp,
      timestamp: t.timestamp, exceptTransfer: t.id});
    if (block) return {code: block.code, why: this.paymentBlockError(block).message};
    return null;
  }

  // ---------- consents (design §4.7, spec 18.9) ----------
  // The role a participant signs a collecting transfer in: the issuer and the payee always; the payer only when its own
  // slots are unsigned (a transfer an earlier v16 build made again by itself; this one never does).
  consentRole(t, p) {
    if (t.issuer.id === p.id) return 'issuer';
    if (t.payee.id === p.id) return 'payee';
    if (t.payer.id === p.id && this.slotsOf(t, 'payer').some(s => !t.slots[s.name]?.signature)) return 'payer';
    return null;
  }
  // A transfer as a consent item for p in `role`: only p's own edges (the payee: A->C; the issuer: both; the payer: both),
  // their EdgeStates (the tracker's notes, signed by the issuer), never a message hex or another party's signature. Each
  // edge also names prior_timestamp, its before's timestamp (0 for a new edge): a prior slot is PA(I,R,before.total,
  // prior_timestamp,timestamp).
  consentItem(t, p, role) {
    const who = id => ({id, handle: this.s.participants[id]?.handle ?? null}), slots = this.slotsOf(t, role), d = this.s.deals[t.deal_id];
    const row = (which, yourRole) => {
      const e = t[`${which}_edge`], recipient = which === 'from' ? t.payer : t.payee, own = slots.filter(s => s.which === which);
      return {edge: e.edge, issuer: who(t.issuer.id), recipient: who(recipient.id), your_role: yourRole, before: e.before, prior_timestamp: e.before ? e.before.timestamp : 0,
        change: e.new_total - (e.before?.total ?? 0), new_total: e.new_total, timestamp: t.timestamp, revision: e.revision, slots: own.map(s => s.slot),
        signed_by_you: own.filter(s => t.slots[s.name]?.signature).map(s => s.slot)};
    };
    const edges = role === 'issuer' ? [row('from', 'issuer'), row('to', 'issuer')] : role === 'payee' ? [row('to', 'creditor')] : [row('from', 'creditor'), row('to', 'payer')];
    const owed = edges.filter(e => e.your_role === 'issuer').reduce((x, e) => x + e.change, 0);
    const net = edges.filter(e => e.your_role === 'creditor').reduce((x, e) => x + e.change, 0) - owed;
    // A subrogation (fix inbox #139) moves what a backer paid for back to that backer: no cover goes with it, and it pays
    // no deal. Its context names the guarantee and the call instead (subrogationContext).
    const pays = !t.subrogation && (role === 'payee' || role === 'payer');
    const bw = pays ? this.transferBackingWarning(t.issuer.id, t.payer.id, t.payee.id, {viewerRole: role, recorded: t.payer_backing_at_transfer}) : null;
    const pb = pays ? this.portableTransferBacking(t.issuer.id, t.payer.id, t.amount, {recorded: t.portable_backing_at_transfer, state: t.state}) : null;
    return {kind: 'transfer', id: t.id, state: t.state, your_roles: [role], created_at: t.created_at, expires_at: t.expires_at,
      ...(bw ? {backing_warning: bw} : {}),
      ...(pb ? {portable_backing: pb} : {}),
      network: t.network, tracker_nft_id: t.tracker_nft_id, denomination: t.denomination, edges,
      context: {amount: t.amount, issuer: who(t.issuer.id), payer: who(t.payer.id), payee: who(t.payee.id),
        ...(t.subrogation ? {subrogation: subrogationContext(this, t, role)}
          : role !== 'issuer' && d ? {deal: {deal_id: d.id, terms_hash: d.agreement.terms_hash, price: d.agreement.terms.price.amount, quote_digest: t.quote_digest}} : {})},
      summary: {your_net_change_PC: net, your_total_owed_change_PC: owed}};
  }
  // GET /consents (agent; the owner token reads the same, and cannot sign): the caller's transfers and set-offs
  // collecting signatures, and those that ended in the last 24 hours. Expired ones are swept first. A set-off is listed
  // for a member the server does not run (the server signs for the others at apply time), with only its own edges.
  // A subrogation (fix inbox #139) is listed to its issuer always (a released client signs that role as any transfer of
  // its own debt), and to its holder and its backer only when their client declared the consent role 'subrogation'
  // (or the server runs them): a released client refuses a holder's or payee's item that names no deal.
  consentsFor(p) {
    const consents = [], resolved = [];
    const recent = x => !LIVE_TRANSFER.has(x.state) && !LIVE_SETOFF.has(x.state) && this.now() - Date.parse(x.updated_at) <= RECENTLY_RESOLVED_MS;
    const subrogates = this.consentCapable(p, 'subrogation');
    for (const t of Object.values(this.s.transfers || {})) {
      const roles = this.transferRoles(t, p);
      if (!roles.length || (t.subrogation && !subrogates && !roles.includes('issuer'))) continue;
      this.sweepTransfer(t);
      const role = t.state === 'collecting' ? this.consentRole(t, p) : null;
      if (role) consents.push(this.consentItem(t, p, role));
      else if (recent(t)) resolved.push({kind: 'transfer', id: t.id, state: t.state, at: t.updated_at});
    }
    for (const o of Object.values(this.s.setoffs || {})) {
      if (!o.members.includes(p.id)) continue;
      this.sweepSetoff(o);
      if (o.state === 'collecting' && !this.serverRun(p)) consents.push(this.setoffItem(o, p));
      else if (recent(o)) resolved.push({kind: 'setoff', id: o.id, state: o.state, at: o.updated_at});
    }
    return {consents, recently_resolved: resolved};
  }
  // A transfer p is a party to, else the same 404 as for an unknown id.
  partyTransfer(id, p) {
    const t = this.transfer(id);
    if (!t || !this.transferRoles(t, p).length) throw new PilotError('not_found', `unknown transfer ${id}`, 404);
    return this.sweepTransfer(t);
  }
  // POST /consents/:id {signatures {'<edge>:<slot>': signature}, revisions {'<edge>': n}}: all of the caller's unsigned
  // slots, or none; each verified against its current key over the message the server built for the edge's current
  // revision (a stale revision is listed in `rejected`); the caller's checks run again; the last missing signature
  // applies the transfer in this request. Answers the item as it now stands (state may be applied or failed).
  // A set-off (vs_...): setoffConsent.
  submitConsent(p, id, body) {
    const b = body && typeof body === 'object' ? body : {};
    if (typeof id === 'string' && id.startsWith('vs_')) return this.serial(() => { this.assertTrackerWritable(); return this.setoffConsent(p, id, b); });
    return this.serial(async () => {
      this.assertTrackerWritable();                 // MIG-1: the last signature applies the transfer
      const t = this.partyTransfer(id, p);
      if (t.state !== 'collecting') throw new PilotError('wrong_state', `this transfer is ${t.state}; it no longer collects signatures`, 409);
      const role = this.consentRole(t, p), mine = role ? this.slotsOf(t, role).filter(s => !t.slots[s.name]?.signature) : [], sigs = b.signatures;
      if (!mine.length) throw new PilotError('already_signed', 'you have signed every slot of yours on this transfer', 409);
      if (p.pubkey !== t[role].pubkey) throw new PilotError('key_changed', 'your registered key is not the one this transfer names', 409);
      if (!sigs || typeof sigs !== 'object' || Array.isArray(sigs) || Object.keys(sigs).length !== mine.length || !mine.every(s => Object.hasOwn(sigs, s.key)))
        throw new PilotError('invalid_field', `signatures must hold exactly your unsigned slots on this item, all at once: ${mine.map(s => s.key).join(', ')}`);
      const revs = b.revisions && typeof b.revisions === 'object' ? b.revisions : {};
      const rejected = mine.filter(s => revs[s.edge] !== undefined && revs[s.edge] !== t[`${s.which}_edge`].revision)
        .map(s => ({slot: s.key, code: 'stale_revision', revision: t[`${s.which}_edge`].revision}));
      if (rejected.length) return {...this.consentItem(t, p, role), rejected};
      for (const s of mine) if (!(await this.safeVerify(p.pubkey, t.messages[s.key], sigs[s.key])))
        throw new PilotError('bad_signature', `the ${s.key} signature does not verify for your registered key over this transfer's ${s.slot === 'prior' ? `prior acknowledgment (${PRIOR_ACK} of the edge's prior total and timestamp at T)` : 'note message'}`, 403);
      // The caller's checks again (design §5.4: at every consent). One that fails now ends the transfer (failed,
      // mandate_changed, as right before apply; its deal becomes payment_due), instead of leaving it to collect until it
      // expires; then 403 payment_not_accepted names the rule.
      try { await this.roleCheck(t, role); }
      catch (e) {
        if (e instanceof PilotError && e.code === 'payment_not_accepted' && this.sweepTransfer(t).state === 'collecting')
          this.endTransfer(t, 'failed', 'mandate_changed', {rule: e.extra?.rule ?? null, by: e.extra?.by ?? null});
        throw e;
      }
      // A lock-free read may have ended it while the signatures were checked: swept first (the window may have passed).
      this.sweepTransfer(t);
      if (t.state !== 'collecting') throw new PilotError('wrong_state', `this transfer is ${t.state}; it no longer collects signatures`, 409);
      const at = iso(this.now());
      for (const s of mine) t.slots[s.name] = {signature: sigs[s.key], by: p.id, at};
      this.transferEvent(t, 'signed', {role});
      this.save(); this.transferAudit(t, 'transfer.signed', {role});
      if (this.transferComplete(t)) await this.applyTransfer(t);
      return {...this.consentItem(t, p, role), result: t.result, rejected: []};
    });
  }
  // POST /consents/:id/refuse {reason?}: the transfer ends (refused, purged) and its deal becomes payment_due. Not signed:
  // a refusal cannot move value. A set-off (vs_...): refuseSetoff.
  refuseConsent(p, id, body) {
    const b = body && typeof body === 'object' ? body : {};
    if (typeof id === 'string' && id.startsWith('vs_')) return this.serial(async () => this.refuseSetoff(p, id, b));
    return this.serial(async () => {
      const t = this.partyTransfer(id, p);
      if (t.state !== 'collecting') throw new PilotError('wrong_state', `this transfer is ${t.state}; there is nothing to refuse`, 409);
      const role = this.consentRole(t, p);
      if (!role) throw new PilotError('wrong_state', 'you have no consent to give on this transfer (the payer cancels it instead)', 409);
      if (b.reason != null && typeof b.reason !== 'string') throw new PilotError('invalid_field', 'reason must be text');
      const reason = b.reason ?? '';
      if (reason.length > 300) throw new PilotError('invalid_field', 'reason is longer than 300 characters');
      if (hasUnsafeText(reason)) throw new PilotError('invalid_field', 'reason contains control, bidi or invisible characters');
      this.endTransfer(t, 'refused', 'refused', {by: role, reason: clean(reason, 300, 'reason')});
      return {...this.consentItem(t, p, role), result: t.result};
    });
  }

  // GET /transfers/:vt (the parties, agent and owner). The issuer sees the amount and both creditors, never the deal; the
  // payee its own edge and the deal; the payer both edges and the deal. Signatures are withheld until the tracker
  // records the transfer; then each party sees those on the edges it is party to (and the payer its own), as its
  // receipt. Everything else about one edge (its state as read back, the sha256 of its signatures, how the read-back
  // classified it) goes only to the parties of that edge: the issuer both, the payer A->B, the payee A->C.
  transferFor(p, id) { return this.transferView(this.partyTransfer(id, p), p); }
  transferView(t, p) {
    const roles = this.transferRoles(t, p), who = id => ({id, handle: this.s.participants[id]?.handle ?? null}), d = this.s.deals[t.deal_id];
    const sees = which => roles.includes('issuer') || roles.includes('payer') || (which === 'to' && roles.includes('payee'));
    const edges = ['from', 'to'].filter(sees).map(which => {
      const e = t[`${which}_edge`];
      return {edge: e.edge, issuer: who(t.issuer.id), recipient: who((which === 'from' ? t.payer : t.payee).id), before: e.before, new_total: e.new_total,
        change: e.new_total - (e.before?.total ?? 0), timestamp: t.timestamp};
    });
    const party = which => roles.includes('issuer') || (which === 'from' ? roles.includes('payer') : roles.includes('payee'));
    const slotSeen = s => party(s.which) || (s.role === 'payer' && roles.includes('payer'));
    const applied = t.state === 'applied';
    const signatures = applied ? Object.fromEntries(TRANSFER_SLOTS.filter(slotSeen).map(s => [s.name, t.slots[s.name]?.signature ?? null])) : null;
    const onOwnEdges = o => (o && typeof o === 'object' ? Object.fromEntries(['from', 'to'].filter(w => party(w) && Object.hasOwn(o, w)).map(w => [w, o[w]])) : o);
    const sha = t.signature_sha256 ? Object.fromEntries(TRANSFER_SLOTS.filter(s => slotSeen(s) && Object.hasOwn(t.signature_sha256, s.name)).map(s => [s.name, t.signature_sha256[s.name]])) : null;
    const result = t.result && Object.hasOwn(t.result, 'edges') ? {...t.result, edges: onOwnEdges(t.result.edges)} : t.result;
    // A subrogation (fix inbox #139) pays no deal and carries no cover: no backing words or receipts; its guarantee call.
    const pays = !t.subrogation && (roles.includes('payer') || roles.includes('payee'));
    const bw = pays
      ? this.transferBackingWarning(t.issuer.id, t.payer.id, t.payee.id, {viewerRole: roles.includes('payee') && !roles.includes('payer') ? 'payee' : 'payer', recorded: t.payer_backing_at_transfer}) : null;
    const pb = pays
      ? this.portableTransferBacking(t.issuer.id, t.payer.id, t.amount, {recorded: t.portable_backing_at_transfer, state: t.state}) : null;
    // #231: while it collects signatures, the origin lots the payer's payment would move and their receipts.
    const nr = pays && ['collecting', 'applying'].includes(t.state)
      ? receiptPointer(this, {holderId: t.payer.id, payeeId: t.payee.id, issuerId: t.issuer.id, dealId: t.deal_id}) : null;
    // M-054: while it collects signatures, whose it still waits for (by role); in any other state the key is absent.
    return {id: t.id, kind: 'transfer', state: t.state, ...(t.state === 'collecting' ? {waiting_for: this.transferWaitingFor(t)} : {}),
      your_roles: roles, attempt: t.attempt, regenerated_from: t.regenerated_from ?? null, regenerated_as: t.regenerated_as ?? null,
      created_at: t.created_at, expires_at: t.expires_at, updated_at: t.updated_at, timestamp: t.timestamp, amount: t.amount,
      ...(t.subrogation ? {subrogation: {...t.subrogation}} : {}),
      ...(bw ? {backing_warning: bw} : {}),
      ...(pb ? {portable_backing: pb} : {}),
      ...(nr ? {note_receipt: nr} : {}),
      ...(applied && t.consideration !== undefined ? {consideration: t.consideration} : {}),
      issuer: who(t.issuer.id), payer: who(t.payer.id), payee: who(t.payee.id), edges,
      ...(roles.some(r => r !== 'issuer') && d ? {deal: {deal_id: d.id, terms_hash: d.agreement.terms_hash, price: d.agreement.terms.price.amount, quote_digest: t.quote_digest}} : {}),
      result, fallback_after: t.fallback_after ? iso(t.fallback_after) : null,
      signatures, ...(applied ? {tracker_after: t.tracker_after ? onOwnEdges(t.tracker_after) : null} : {signatures_withheld: WITHHELD}),
      ...(sha && Object.keys(sha).length ? {signature_sha256: sha} : {}),
      ...(t.resolution ? {resolution: {outcome: t.resolution.outcome, at: t.resolution.at}} : {})};
  }

  // ---------- apply, read back, recover (design §5.5, I-DECIDE) ----------
  async readTransferEdges(t) {
    const [f, c] = await Promise.all([this.basis.note(t.issuer.pubkey, t.payer.pubkey), this.basis.note(t.issuer.pubkey, t.payee.pubkey)]);
    return [edgeState(f), edgeState(c)];
  }
  // With the lock held; never calls serial(). (a) applying is saved first (write-ahead); (b) both edges must still be
  // exactly as the transfer found them, and every check must still pass; (c) POST /notes/transfer; (d) both edges are
  // ALWAYS read back, and that decides: applied iff A->B = (X-a, T, A's issuer_from signature) and A->C = (Y+a, T, A's
  // issuer_to signature). A tracker answer of 4xx with both edges untouched ends it as failed (the code kept, never the
  // tracker's text); a network error, a 5xx or a timeout leaves it applying, for recovery to decide.
  async applyTransfer(t) {
    t.state = 'applying'; t.applying_since = iso(this.now());
    this.transferEvent(t, 'applying');
    this.save(); this.transferAudit(t, 'transfer.applying');
    return this.submitTransfer(t, {recheck: true});
  }
  async submitTransfer(t, {recheck}) {
    let from, to;
    try { [from, to] = await this.readTransferEdges(t); } catch (e) { if (e instanceof BasisError) return this.stillApplying(t, null); throw e; }
    if (recheck) {
      const nf = await this.checkNovationFreshness();
      if (!nf.fresh) return this.endTransfer(t, 'failed', 'anchor_stale', {reason: nf.reason});
      if (!sameState(from, t.from_edge.before) || !sameState(to, t.to_edge.before)) return this.endTransfer(t, 'failed', 'edge_changed');
      if (!this.transferKeysCurrent(t)) return this.endTransfer(t, 'void_key_revoked', 'key_revoked');
      // RT32-01: never while a two-phase set-off holds either edge (edgeQuarantine). A live transfer holds its edges, so
      // none can begin meanwhile; this is the backstop at apply, as the checks at its creation are the guard.
      if (this.edgeQuarantine(t.from_edge.edge) || this.edgeQuarantine(t.to_edge.edge)) return this.endTransfer(t, 'failed', 'setoff_locked');
      try { for (const role of ['payer', 'issuer', 'payee']) await this.roleCheck(t, role); }
      catch (e) {
        if (e instanceof PilotError) return this.endTransfer(t, 'failed', 'mandate_changed', {rule: e.extra?.rule ?? null, by: e.extra?.by ?? null});
        if (e instanceof BasisError) return this.stillApplying(t, null);
        throw e;
      }
    }
    // Fix inbox #107: never into what is held for backers, whenever the transfer was created (a backer may have paid the
    // payer for the issuer's debt since), on a recovery resubmit too. GuaranteeBook.assertDebtFree keeps an honor waiting
    // while this transfer is live; this is the second guard. A subrogation (fix inbox #139) moves exactly what is held
    // for its own call, so its own check: that call still unsubrogated, its amount held on this edge, nothing else
    // crossing its edges (subrogationApplyBlock); collecting set-offs on its edges give way to it.
    if (t.subrogation) {
      let why;
      try { why = await subrogationApplyBlock(this, t); } catch (e) { if (e instanceof BasisError) return this.stillApplying(t, null); throw e; }
      if (why) return this.endTransfer(t, 'failed', why);
      this.supersedeSetoffsOn([t.from_edge.edge, t.to_edge.edge], 'subrogation');
    } else {
      let heldNow = 0, callFrozenNow = 0;
      if (this.heldForBackers(t.issuer.id, t.payer.id)) {
        try { heldNow = await this.heldForBackersOnEdgeAsync(t.from_edge.edge); } catch (e) { if (e instanceof BasisError) return this.stillApplying(t, null); throw e; }
      }
      if (this.portableCallHold(t.issuer.id, t.payer.id)) {
        try { callFrozenNow = await this.portableCallHoldOnEdgeAsync(t.from_edge.edge); } catch (e) { if (e instanceof BasisError) return this.stillApplying(t, null); throw e; }
      }
      if (heldNow || callFrozenNow) {
        let fromNote;
        try { fromNote = await this.basis.note(t.issuer.pubkey, t.payer.pubkey); } catch (e) { if (e instanceof BasisError) return this.stillApplying(t, null); throw e; }
        const room = Number(fromNote?.amount_collected ?? 0) - Number(fromNote?.amount_redeemed ?? 0) - heldNow - callFrozenNow;
        if (room < t.amount) return this.endTransfer(t, 'failed', callFrozenNow && room + callFrozenNow >= t.amount ? 'held_for_open_call' : 'held_for_backers');
      }
    }
    if (this.writeRefusal()) return t;              // MIG-1: nothing is sent; left applying for recovery (a backstop)
    let r = null;
    try { r = await this.basis.transfer(trackerTransferBody(t)); } catch (e) { if (!(e instanceof BasisError)) throw e; }
    try { [from, to] = await this.readTransferEdges(t); } catch (e) { if (e instanceof BasisError) return this.stillApplying(t, r); throw e; }
    return this.decideTransfer(t, from, to, r);
  }
  // The outcome of transfer t from its edges as read back (classifyEdge, transferOutcome in novation.mjs); `r` the
  // tracker's answer to the submission just made (null: none, as in recovery).
  async decideTransfer(t, from, to, r) {
    const fc = classifyEdge(from, t.from_edge.before, {total: t.from_edge.new_total, timestamp: t.timestamp, signature: t.slots.issuer_from?.signature ?? null});
    const tc = classifyEdge(to, t.to_edge.before, {total: t.to_edge.new_total, timestamp: t.timestamp, signature: t.slots.issuer_to?.signature ?? null});
    const o = transferOutcome(fc, tc);
    if (o === 'applied') {
      // Redemptions on either edge are applied to the lots before the transfer moves them (G7); a read that fails leaves
      // it applying, for recovery.
      try { await this.syncTransferRedemptions(t); }
      catch (e) { if (e instanceof BasisError) return this.stillApplying(t, r); throw e; }
      this.transferApplied(t, from, to, r);
      await this.clearingAfterIncrease([t.to_edge.edge]);          // the raised edge may close a cycle (never throws)
      return t;
    }
    if (o === 'unknown') return this.endTransfer(t, 'outcome_unknown', 'attempt_outcome_unknown', {edges: {from: fc, to: tc}});
    if (o === 'inconsistent') return this.endTransfer(t, 'inconsistent', 'inconsistent', {edges: {from: fc, to: tc}});
    if (o === 'not_applied') return this.endTransfer(t, 'failed', 'edge_changed', {edges: {from: fc, to: tc}});
    // Both edges untouched: a refusal is final (the tracker answered 4xx); anything else is decided later.
    if (r && r.status >= 400 && r.status < 500) return this.endTransfer(t, 'failed', r.code ?? `tracker_${r.status}`, {tracker_status: r.status});
    return this.stillApplying(t, r);
  }
  // With portable cover on the issuer's notes, the redemptions the tracker shows on transfer t's two edges are applied
  // to the origin lots (G7). Without any, no cover can move with the units, and a later sync applies them.
  async syncTransferRedemptions(t) {
    if (!Object.values(this.s.guarantees || {}).some(g => isPortableGuarantee(g) && g.issuer === t.issuer.id && g.acceptance)) return;
    const rows = await Promise.all([t.payer.pubkey, t.payee.pubkey].map(async r => this.redemptionRow(t.issuer.pubkey, r, await this.basis.note(t.issuer.pubkey, r))));
    syncOriginLotRedemptions(this, rows);
  }
  redemptionRow(issuer, recipient, note) { return {issuer_pubkey: issuer, recipient_pubkey: recipient, redeemed: Number(note?.amount_redeemed ?? 0)}; }
  stillApplying(t, r) {
    t.last_submission = {at: iso(this.now()), tracker_status: r?.status ?? null, tracker_code: r?.code ?? null};
    this.save(); this.transferAudit(t, 'transfer.applying_undecided', {tracker_status: r?.status ?? null});
    return t;
  }
  // Applied: the journal entries (transfer_out -a on A->B, transfer_in +a on A->C: the states the transfer set), the
  // deal paid_by_transfer, and the receipts (GET /transfers/:vt shows each party the signatures on its edges).
  transferApplied(t, from, to, r) {
    const d = this.s.deals[t.deal_id], at = iso(this.now());
    t.state = 'applied'; t.applied_at = at;
    // Fix inbox #250: what the signed terms priced the work at for the face this transfer moved (par: the face itself). A
    // subrogation (fix inbox #139) prices nothing: the backer paid the face already, with its own note.
    if (!t.subrogation) t.consideration = d?.agreement?.terms.price.consideration ?? t.amount;
    t.result = {code: 'applied', at, ...(r ? {tracker_status: r.status} : {recovered: true})};
    t.tracker_after = {from, to};
    // The journal entries also move the lot units (lots.mjs: a subrogation's own call's units first).
    appendEntries(this, [
      {kind: 'transfer_out', ref: t.id, issuer_pubkey: t.issuer.pubkey, recipient_pubkey: t.payer.pubkey, delta: -t.amount,
        total_after: t.from_edge.new_total, timestamp: t.timestamp, signature: t.slots.issuer_from.signature},
      {kind: 'transfer_in', ref: t.id, issuer_pubkey: t.issuer.pubkey, recipient_pubkey: t.payee.pubkey, delta: t.amount,
        total_after: t.to_edge.new_total, timestamp: t.timestamp, signature: t.slots.issuer_to.signature}]);
    this.transferEvent(t, 'applied');
    // Fix inbox #139: the call records what moved, so what is held for backers falls with the holder's claim, in this step.
    if (t.subrogation) subrogationApplied(this, t);
    if (d && d.payment?.transfer_id === t.id) {
      d.status = 'paid_by_transfer'; d.payment = {...d.payment, applied_at: at};
      this.event(d, 'basis-tracker', 'paid_by_transfer', {transfer_id: t.id, amount: t.amount});
    }
    this.save(); this.transferAudit(t, 'transfer.applied', {tracker_status: r?.status ?? null});
    return t;
  }
  // A transfer ends without applying (failed, expired, cancelled, refused, void_key_revoked), or is left for the payer's
  // owner (outcome_unknown, inconsistent: the read-back could not decide; an alarm). Synchronous (the lazy sweep calls
  // it); saves. The slot signatures are purged (their sha256 kept); fallback_after = T + 1 h + 60 s for an end without
  // effect. Its deal becomes payment_due (the acceptance stands), or, for a transfer still waiting for the payer's owner,
  // returns to where it was before (delivered with the completion cleared, or payment_due). After an unresolved one the
  // deal is payment_due too, but every payment of it is refused with 409 attempt_outcome_unknown (paymentBlock) until
  // the owner resolves it (after confirming with the payee; resolveAttempt): it may have been paid. An unresolved one
  // keeps its signatures (still withheld from every response) until then, so that a transfer its owner finds applied
  // still has its receipts and journal entries.
  endTransfer(t, state, code, extra = {}) {
    const awaitingOwner = t.state === 'awaiting_owner', d = this.s.deals[t.deal_id], at = iso(this.now()), unresolved = UNRESOLVED_TRANSFER.has(state);
    t.state = state; t.result = {code, at, ...extra};
    if (!unresolved) { t.fallback_after = fallbackAfter(t.timestamp); this.purgeTransfer(t); }
    this.transferEvent(t, state, {code});
    if (d && d.payment?.transfer_id === t.id) {
      if (awaitingOwner) {
        for (const a of Object.values(this.s.approvals)) if (a.id === t.approval_id && a.state === 'pending') a.state = state.startsWith('void_') ? state : `void_${state}`;
        this.releaseAcceptance(d);
        this.event(d, 'valun', 'payment_void', {transfer_id: t.id, reason: code});
      } else {
        d.status = 'payment_due'; d.payment_due_since ??= at;
        this.event(d, 'valun', unresolved ? 'payment_outcome_unknown' : 'payment_due', {transfer_id: t.id, reason: code, ...(unresolved ? {} : {fallback_after: iso(t.fallback_after)})});
      }
    }
    this.save(); this.transferAudit(t, `transfer.${state}`, {code, ...(extra.tracker_status ? {tracker_status: extra.tracker_status} : {})});
    if (unresolved) this.log?.(t.subrogation
      ? `Pilot: ALARM: subrogation ${t.id} (${t.subrogation.mandate_id ? `mandate ${t.subrogation.mandate_id}` : `guarantee ${t.subrogation.guarantee_id}`}, call ${t.subrogation.call_id}) is ${state}: the read-back cannot decide whether it applied; no other subrogation of the call is opened, and the operator must look into it`
      : `Pilot: ALARM: transfer ${t.id} (deal ${t.deal_id}) is ${state}: the read-back cannot decide whether it applied; no other payment of the deal starts until its payer's owner resolves it`);
    return t;
  }
  purgeTransfer(t) {
    for (const [name, s] of Object.entries(t.slots)) if (s?.signature) { (t.signature_sha256 ??= {})[name] = sigSha256(s.signature); delete s.signature; }
  }
  // Lazy expiry (design §5.5, §11): a transfer collecting signatures, or waiting for the payer's owner, past expires_at
  // ends as expired. Called from sweep (views, inbox, exposure), consentsFor, the checks and recover.
  sweepTransfer(t) {
    if ((t.state === 'collecting' || t.state === 'awaiting_owner') && this.now() > Date.parse(t.expires_at)) this.endTransfer(t, 'expired', 'expired');
    return t;
  }
  // A completion that was held for the owner (a credit note or a transfer) is undone: a deal whose acceptance already
  // stood (payment_due, circulating credit) keeps it and owes the payment again; otherwise it returns to delivered and
  // the completion is cleared (as in v15).
  releaseAcceptance(d) {
    if (d.payment_due_since) { d.status = 'payment_due'; return; }
    d.completion = null; d.status = 'delivered';
  }
  // A transfer that failed because an edge changed (edge_changed) is not made again by the server (no regeneration: a
  // new attempt is the payer's own, signed by its client from a fresh template). The deal is payment_due; a new attempt
  // through the same note starts at once while that note is still in the state the failed one acknowledged (the
  // same-prior exemption: only its to-edge moved), and otherwise after the failed one's fallback_after (or once the
  // journal proves it dead).
  // Recovery (startup and every 60 s; with the lock held) of a transfer left applying: both edges at the new state ->
  // applied; both untouched with T within the maximum age -> submitted again (keys still current); untouched but T too
  // old -> failed; an edge changed or moved past T at its prior total -> failed; an edge past T at another total, or at T
  // in another state -> outcome_unknown; one edge applied and the other not -> inconsistent (an audit alarm).
  async recoverTransfer(t) {
    let from, to;
    try { [from, to] = await this.readTransferEdges(t); } catch (e) { if (e instanceof BasisError) return t; throw e; }
    const fc = classifyEdge(from, t.from_edge.before, {total: t.from_edge.new_total, timestamp: t.timestamp, signature: t.slots.issuer_from?.signature});
    const tc = classifyEdge(to, t.to_edge.before, {total: t.to_edge.new_total, timestamp: t.timestamp, signature: t.slots.issuer_to?.signature});
    if (transferOutcome(fc, tc) !== 'prior') return this.decideTransfer(t, from, to, null);
    if (t.timestamp < this.now() - MAX_AGE_MS) return this.endTransfer(t, 'failed', 'novation_expired');
    if (!this.transferKeysCurrent(t)) return this.endTransfer(t, 'failed', 'key_revoked');
    return this.submitTransfer(t, {recheck: false});
  }

  // POST /owner/deals/:vd/attempts/:attempt/resolve {outcome: 'not_applied' | 'applied', note?} (the payer's owner; modes
  // sandbox and on; decision D-2 d): resolves a payment attempt whose outcome the read-back could not decide
  // (outcome_unknown or inconsistent; any other state is 409 wrong_state), after the owner confirmed with the payee.
  //   not_applied  the attempt ends without effect (resolved_not_applied; its signatures purged, sha256 kept): it no
  //                longer blocks the deal's payments (attempt_outcome_unknown) nor holds its edges for set-offs, and
  //                another payment (the same issuer's included) may start once its fallback_after (T + 1 h + 60 s)
  //                has passed (a transfer through the same note on the same prior state of it at once: the same-prior
  //                exemption);
  //   applied      the attempt is taken as applied: its journal entries are written (as for a transfer the read-back
  //                showed applied), the deal is paid_by_transfer and the parties' receipts show its signatures.
  // Recorded under the owner token (not key-signed), with an audit line; the owner's note (at most 300 characters, as
  // for an approval decision) stays on its own side. Answers {resolution {attempt_id, outcome, previous_state, at, note},
  // attempt {id, kind 'transfer', timestamp: its T} (what a client matches its own records by), deal, transfer}.
  // Only payments by transfer (vt_) are resolved here: the payer's own credit notes are decided by this server's own
  // read-back of the tracker (paymentBlock never answers attempt_outcome_unknown for one), so a client's resolution of
  // its own note's attempt changes only that client's records.
  // MIG-4: whether deal dealId has the payment attempt attemptId by p (its payer) and its outcome is unknown. Such an
  // attempt blocks every payment of the deal until the payer's owner resolves it, so the resolve route serves it in
  // every mode but off, also where the other circulation routes do not exist (mode bound; mode sandbox for a
  // participant outside the sandbox: an attempt left over from a mode the operator stepped back from).
  unresolvedAttemptOf(p, dealId, attemptId) {
    const d = typeof dealId === 'string' && Object.hasOwn(this.s.deals, dealId) ? this.s.deals[dealId] : null;
    if (!d || d.payer !== p?.id || !(d.transfer_ids || []).includes(attemptId)) return false;
    const t = this.s.transfers?.[attemptId];
    return !!t && UNRESOLVED_TRANSFER.has(t.state);
  }
  resolveAttempt(p, dealId, attemptId, body) {
    const b = body && typeof body === 'object' ? body : {};
    return this.serial(async () => {
      const d = this.partyDeal(dealId, p);
      if (d.payer !== p.id) throw new PilotError('not_payer', "only the payer's owner resolves the deal's payment attempts", 403);
      const t = typeof attemptId === 'string' && (d.transfer_ids || []).includes(attemptId) ? this.transfer(attemptId) : null;
      if (!t) throw new PilotError('not_found', `unknown payment attempt ${attemptId}`, 404);
      if (!UNRESOLVED_TRANSFER.has(t.state)) throw new PilotError('wrong_state', `this payment attempt is ${t.state}; only one whose outcome is unknown (outcome_unknown or inconsistent) is resolved by its owner`, 409);
      if (b.outcome !== 'not_applied' && b.outcome !== 'applied') throw new PilotError('invalid_field', 'outcome must be "not_applied" or "applied"');
      if (b.note != null && typeof b.note !== 'string') throw new PilotError('invalid_field', 'note must be text');
      if (typeof b.note === 'string' && hasUnsafeText(b.note)) throw new PilotError('invalid_field', 'note contains control, bidi or invisible characters');
      // SV-AUTH-1: 'applied' writes the payee's edge as raised in the journal and ends the payee's deal as paid, so the
      // payer's owner may assert it only while the payee's edge shows the transfer: its class at the read-back that left
      // it unresolved, else its state read again now, is the attempt's new state (new, or applied_moved: past T at the
      // new total). An edge at its earlier state, changed before T, moved past it at its earlier total or otherwise
      // unknown does not show it (409, nothing changed); the owner resolves it as not_applied instead.
      if (b.outcome === 'applied') {
        const shows = c => c === 'new' || c === 'applied_moved';
        let cls = t.result?.edges?.to ?? null;
        if (!shows(cls)) {
          const [, to] = await this.readTransferEdges(t);
          cls = classifyEdge(to, t.to_edge.before, {total: t.to_edge.new_total, timestamp: t.timestamp, signature: t.slots.issuer_to?.signature ?? null});
        }
        if (!shows(cls)) throw new PilotError('payee_edge_not_applied', "the payee's edge on the tracker does not show this transfer (it is at its earlier state or in another one), so the payer's owner cannot resolve it as applied; resolve it as not_applied, or ask the operator to look into it with the payee", 409, {payee_edge: cls});
        // Redemptions on either edge are applied to the lots before the transfer moves them (G7).
        await this.syncTransferRedemptions(t);
      }
      const note = clean(b.note ?? '', 300, 'note'), at = iso(this.now()), previous = t.state;
      t.resolution = {outcome: b.outcome, by: 'owner', participant: p.id, at, previous_state: previous, ...(note ? {note} : {})};
      if (b.outcome === 'not_applied') {
        t.state = 'resolved_not_applied'; t.result = {code: 'resolved_not_applied', at, previous: t.result?.code ?? previous};
        t.fallback_after = fallbackAfter(t.timestamp);
        this.purgeTransfer(t);
        this.transferEvent(t, 'resolved_not_applied', {by: 'owner'});
        this.event(d, `owner:${p.id}`, 'payment_attempt_resolved', {transfer_id: t.id, outcome: 'not_applied', fallback_after: iso(t.fallback_after)});
      } else {
        t.state = 'applied'; t.applied_at = at; t.result = {code: 'applied', at, resolved_by_owner: true, previous: t.result?.code ?? previous};
        t.consideration = d.agreement?.terms.price.consideration ?? t.amount;          // as transferApplied (#250)
        t.tracker_after = null;
        appendEntries(this, [
          {kind: 'transfer_out', ref: t.id, issuer_pubkey: t.issuer.pubkey, recipient_pubkey: t.payer.pubkey, delta: -t.amount,
            total_after: t.from_edge.new_total, timestamp: t.timestamp, signature: t.slots.issuer_from?.signature ?? null},
          {kind: 'transfer_in', ref: t.id, issuer_pubkey: t.issuer.pubkey, recipient_pubkey: t.payee.pubkey, delta: t.amount,
            total_after: t.to_edge.new_total, timestamp: t.timestamp, signature: t.slots.issuer_to?.signature ?? null}]);
        this.transferEvent(t, 'applied', {by: 'owner'});
        d.status = 'paid_by_transfer'; d.payment = {method: 'transfer', transfer_id: t.id, applied_at: at};
        this.event(d, `owner:${p.id}`, 'payment_attempt_resolved', {transfer_id: t.id, outcome: 'applied'});
        this.event(d, 'valun', 'paid_by_transfer', {transfer_id: t.id, amount: t.amount, resolved_by_owner: true});
      }
      this.save();
      this.transferAudit(t, 'transfer.resolved_by_owner', {outcome: b.outcome, previous_state: previous, owner: p.id});
      return {resolution: {attempt_id: t.id, outcome: b.outcome, previous_state: previous, at, note}, attempt: {id: t.id, kind: 'transfer', timestamp: t.timestamp},
        deal: await this.dealView(d, p), transfer: this.transferView(t, p)};
    });
  }

  // =================================================================================================================
  // ---------- circulating credit: multilateral set-off (design §4.6, §5.4, §5.5, §5.7; spec 18.7, 18.9, 18.12) ----------
  // Only the clearing engine (lib/pilot/clearing.mjs) proposes set-offs, in modes sandbox and on (in mode sandbox every
  // member is a sandbox agent or a sandbox_only participant). A set-off is s.setoffs[vs_ + 16 hex]:
  //   {id, kind 'setoff', state, created_at, expires_at (+30 min), updated_at, network, tracker_nft_id, denomination,
  //    amount (the sum of its decreases: what it clears), members (participant ids), edges [{edge, issuer {id, pubkey},
  //    recipient {id, pubkey}, decrease, before {total, timestamp, signature}, new_total, timestamp (ts_e), revision,
  //    server_only, slots {issuer, recipient: {signature, by, at, server_signed?} | null}}], cycles [{edges, length,
  //    amount}] (what was packaged), edge_set (its edge set's id, for cooldowns), per_edge_timestamps, source
  //    (incremental, batch, presence or admin), run_id, messages {edge -> the note message hex; never shown}, result
  //    {code, at, ...}, history, read_back (the edges' classes when it did not end applied or untouched),
  //    signature_sha256 {edge -> {issuer, recipient}} (once purged), tracker_after {edge -> EdgeState} (applied),
  //    applying_since, last_submission, applied_at}.
  // Every member signs, for each edge it is party to (as issuer or creditor), the slot '<I>><R>:new' = M(I,R,P-d,ts_e).
  // There are no prior acknowledgments: the tracker refuses any set of edges that does not balance for every key, so
  // every set-off it accepts, even one assembled from part of the signatures, leaves every key's net position unchanged,
  // and each signature fixes its edge's final total. An edge with a member the server does not run (a client edge) gets
  // its ts_e when the proposal is made and is held exclusively; an edge between two server-run members (server-only)
  // gets its state, its ts_e and its signatures at apply time and only reserves its decrease. Withholding as for
  // transfers: no response carries a collected signature before the tracker records the set-off, then each member sees
  // those on its own edges; one that ends without applying has its signatures purged (sha256 kept). A member sees only
  // its own edges, never the other members or who refused. Audit lines carry ids, edge keys, totals and sha256 only,
  // and the tracker's status and code, never its text.
  // Set-offs and payments (decision D-1): a set-off never blocks a payment, but it keeps off every edge that an earlier
  // payment attempt of a deal not yet paid would change (paymentAttemptHolds): moving such an edge past the attempt's
  // timestamp would make the payer's client read the attempt back as applied, or as of unknown outcome. And while one
  // set-off is being applied, no other novation or note changes its edges (its outcome is decided by reading them back).
  setoff(id) { return typeof id === 'string' && Object.hasOwn(this.s.setoffs || {}, id) ? this.s.setoffs[id] : null; }
  setoffEvent(o, event, detail = {}) { o.history.push({at: iso(this.now()), event, ...detail}); o.updated_at = iso(this.now()); }
  setoffAudit(o, type, extra = {}) {
    const sha = (e, r) => (e.slots?.[r]?.signature ? sigSha256(e.slots[r].signature) : o.signature_sha256?.[e.edge]?.[r] ?? null);
    this.store.audit({type, id: o.id, state: o.state, source: o.source, run_id: o.run_id, members: o.members, amount: o.amount,
      edges: o.edges.map(e => ({edge: e.edge, before: e.before?.total ?? null, after: e.new_total, decrease: e.decrease, timestamp: e.timestamp, revision: e.revision,
        signature_sha256: {issuer: sha(e, 'issuer'), recipient: sha(e, 'recipient')}})), ...extra});
  }
  // The live set-offs (collecting or applying) with edge k (other than `exceptId`), expired ones swept first.
  setoffsOnEdge(k, exceptId = null) {
    const out = [];
    for (const o of Object.values(this.s.setoffs || {})) {
      if (o.id === exceptId || !LIVE_SETOFF.has(o.state) || !o.edges.some(e => e.edge === k)) continue;
      if (LIVE_SETOFF.has(this.sweepSetoff(o).state)) out.push(o);
    }
    return out;
  }
  // PC of edge k the live set-offs reserve: their decreases on it.
  setoffReserved(k, exceptId = null) { return this.setoffsOnEdge(k, exceptId).reduce((a, o) => a + o.edges.filter(e => e.edge === k).reduce((x, e) => x + e.decrease, 0), 0); }
  // p's slot on edge e of a set-off: 'issuer', 'recipient' or null.
  setoffRole(e, p) { return e.issuer.id === p.id ? 'issuer' : e.recipient.id === p.id ? 'recipient' : null; }
  // The slots that clients sign ({e, role}: every slot whose party the server does not run), and p's unsigned ones.
  setoffClientSlots(o) {
    const out = [];
    for (const e of o.edges) for (const role of SETOFF_SLOTS) if (!this.serverRun(this.s.participants[e[role].id])) out.push({e, role});
    return out;
  }
  setoffUnsigned(o, p) {
    if (this.serverRun(p)) return [];
    return o.edges.map(e => ({e, role: this.setoffRole(e, p)})).filter(({e, role}) => role && !e.slots[role]?.signature);
  }
  setoffComplete(o) { return this.setoffClientSlots(o).every(({e, role}) => typeof e.slots[role]?.signature === 'string'); }
  setoffKeysCurrent(o) {
    return o.edges.every(e => SETOFF_SLOTS.every(r => { const q = this.s.participants[e[r].id]; return q?.status === 'active' && q.pubkey === e[r].pubkey; }));
  }
  setoffEdgeSets(o) { return [...new Set([o.edge_set, ...(o.cycles ?? []).map(c => edgeSetId(c.edges))])]; }
  perEdgeTimestamps() { return this.trackerCaps?.novation?.setoff?.per_edge_timestamps === true; }
  // The latest ts_e any set-off (in any state) chose on edge k: a new one on k is later still, so that no client is ever
  // asked to sign two different set-offs at the same (edge, timestamp) (rule R4).
  lastSetoffTimestamp(k, exceptId = null) {
    let t = 0;
    for (const o of Object.values(this.s.setoffs || {})) if (o.id !== exceptId) for (const e of o.edges) if (e.edge === k && Number.isSafeInteger(e.timestamp) && e.timestamp > t) t = e.timestamp;
    return t;
  }

  // ---------- two-phase set-off clearing (Wave 32, WIRE-SPEC section 3; lib/pilot/caps.mjs SETOFF_TWO_PHASE) ----------
  // A proposal made with one client timestamp t_0 has o.slot_schedule (t_0 and 15 later slots, 40 minutes apart) and
  // o.active_slot, the slot its client edges carry now (their `timestamp`, the message they sign and e.slots). A member
  // may deposit, with its signatures at the active slot or apart, the same new totals signed at other slots of the
  // schedule (o.slot_signatures: {t: {edge: {issuer?, recipient?: {signature, by, at}}}}; never shown, purged once the
  // set-off ends or applies). The first deposit locks the proposal (o.two_phase_locked): it then holds its edges against
  // payments by transfer and lives until its last deposited slot + SETOFF_SLOT_TAIL_MS (at most SETOFF_PHASE1_TTL_MS
  // from its creation). Whenever every client slot is signed at one slot that is usable now (0 <= now - t < 50 minutes),
  // that slot is loaded (loadSetoffSlot) and the set-off applies with it, even while the members that deposited it sleep:
  // at a consent, at a consent poll and at the engine's tick (rollSetoffSlot). An edge that moves while locked ends it
  // (superseded, edge_changed): its slots commit the edge's old total, and nobody is there to sign again.
  setoffLoadedSlot(o) {
    if (Number.isSafeInteger(o?.active_slot)) return o.active_slot;
    const ts = (o?.edges || []).filter(e => !e.server_only && Number.isSafeInteger(e.timestamp)).map(e => e.timestamp);
    return ts.length ? ts[0] : null;
  }
  // The edges whose timestamp follows the schedule: every client edge; a server-only edge too when the tracker takes one
  // timestamp for every edge (per_edge_timestamps false); otherwise a server-only edge takes a fresh one at apply time.
  setoffOnSchedule(o, e) { return !e.server_only || !o.per_edge_timestamps; }
  // Rule R4 with pre-signed slots: whether a client signed edge k at timestamp t in a slot of any set-off (in any state:
  // the timestamps of the edges deposits were made on are kept, o.slot_signed_edges, when the signatures are purged).
  slotTimestampTaken(k, t) {
    for (const o of Object.values(this.s.setoffs || {})) if (Array.isArray(o.slot_schedule) && o.slot_signed_edges?.includes(k) && o.slot_schedule.includes(t)) return true;
    return false;
  }
  setoffSlotUsable(t, now = this.now()) { return Number.isSafeInteger(t) && t <= now - TIMESTAMP_LAG_MS && now - t < SETOFF_SLOT_USABLE_MS; }
  // Whether every client slot is signed at slot t: at the active slot, in e.slots; at another, in o.slot_signatures.
  setoffSlotComplete(o, t) {
    const loaded = this.setoffLoadedSlot(o), clients = this.setoffClientSlots(o);
    return clients.length > 0 && clients.every(({e, role}) => typeof (t === loaded ? e.slots[role] : o.slot_signatures?.[t]?.[e.edge]?.[role])?.signature === 'string');
  }
  // The slots a member has signed every edge of its at (the active one from e.slots), oldest first.
  setoffSlotsSignedBy(o, p) {
    const mine = o.edges.map(e => ({e, role: this.setoffRole(e, p)})).filter(x => x.role), loaded = this.setoffLoadedSlot(o);
    if (!mine.length || !Array.isArray(o.slot_schedule)) return [];
    return o.slot_schedule.filter(t => mine.every(({e, role}) => typeof (t === loaded ? e.slots[role] : o.slot_signatures?.[t]?.[e.edge]?.[role])?.signature === 'string'));
  }
  // What the consent item and the view say of the schedule (no signature). quarantine_until (RT32-01): until when the
  // set-off holds the edges its members pre-signed, also after it applies or ends (edgeQuarantine).
  setoffTwoPhase(o, p) {
    if (!Array.isArray(o.slot_schedule)) return {};
    return {slot_schedule: [...o.slot_schedule], two_phase: {...SETOFF_TWO_PHASE, locked: !!o.two_phase_locked, active_slot: this.setoffLoadedSlot(o),
      ...(p ? {your_slots_signed: this.setoffSlotsSignedBy(o, p)} : {}), expires_at: o.expires_at,
      ...(o.quarantine_until ? {quarantine_until: o.quarantine_until} : {})}};
  }
  // RT32-01, with the lock held: o.quarantine_until moved to cover every slot signature o's members gave so far (each slot
  // deposited, and the active slot once a member signed it there) + the tracker's maximum age + the margin; it never
  // moves back. Purging the signatures keeps it (purgeSlotSignatures).
  extendSetoffQuarantine(o) {
    const loaded = this.setoffLoadedSlot(o);
    const atLoaded = loaded !== null && o.edges.some(e => SETOFF_SLOTS.some(r => e.slots[r]?.signature && !e.slots[r].server_signed));
    const signed = [...Object.keys(o.slot_signatures ?? {}).map(Number), ...(atLoaded ? [loaded] : [])].filter(Number.isSafeInteger);
    if (!signed.length) return;
    const q = Math.max(...signed) + NOVATION_MAX_AGE_MS + SETOFF_QUARANTINE_MARGIN_MS;
    if (!(Date.parse(o.quarantine_until ?? '') >= q)) o.quarantine_until = iso(q);
  }
  // With the lock held: the slot a locked proposal should carry now, loaded if it is not the active one. The newest
  // usable slot every client slot is signed at; else the newest usable slot (the one late signers have longest to sign).
  // True when it loaded one. A signer outage throws its 503 (nothing changed).
  async rollSetoffSlot(o) {
    if (o.state !== 'collecting' || !o.two_phase_locked || !Array.isArray(o.slot_schedule)) return false;
    const now = this.now(), loaded = this.setoffLoadedSlot(o), usable = o.slot_schedule.filter(t => this.setoffSlotUsable(t, now)).sort((a, b) => b - a);
    const target = usable.find(t => this.setoffSlotComplete(o, t)) ?? usable[0] ?? null;
    if (target === null || target === loaded) return false;
    return this.loadSetoffSlot(o, target);
  }
  // With the lock held: makes slot t the active one. The active slot's client signatures are kept among the deposits,
  // and slot t's deposits become e.slots; each scheduled edge takes t, its message and revision + 1 (a signature over
  // the old message is then rejected as stale_revision); a server-run role signs at apply time, as ever.
  async loadSetoffSlot(o, t) {
    const loaded = this.setoffLoadedSlot(o), messages = {};
    for (const e of o.edges) if (this.setoffOnSchedule(o, e))
      messages[e.edge] = (await this.noteMessage({issuer: e.issuer.pubkey, recipient: e.recipient.pubkey, total: e.new_total, timestamp: t})).message_hex;
    if (this.sweepSetoff(o).state !== 'collecting') return false;
    for (const e of o.edges) {
      if (!Object.hasOwn(messages, e.edge)) continue;
      for (const role of SETOFF_SLOTS) {
        const s = e.slots[role];
        if (s?.signature && !s.server_signed && loaded !== null) (((o.slot_signatures ??= {})[loaded] ??= {})[e.edge] ??= {})[role] = {signature: s.signature, by: s.by, at: s.at};
        const next = o.slot_signatures?.[t]?.[e.edge]?.[role];
        e.slots[role] = next?.signature ? {signature: next.signature, by: next.by, at: next.at} : null;
      }
      e.timestamp = t; e.revision += 1; o.messages[e.edge] = messages[e.edge];
    }
    o.active_slot = t;
    this.setoffEvent(o, 'slot_loaded', {slot: t, previous: loaded});
    this.save(); this.setoffAudit(o, 'setoff.slot_loaded', {slot: t, previous: loaded});
    return true;
  }
  // A consent poll by p's agent (GET /consents): every locked proposal p is a member of carries its best slot, and one
  // complete at it applies now (takes the lock; never throws: a failure leaves it for the engine's tick).
  rollSetoffSlotsFor(p) {
    const mine = Object.values(this.s.setoffs || {}).filter(o => o.state === 'collecting' && o.two_phase_locked && o.members.includes(p.id));
    if (!mine.length) return Promise.resolve([]);
    return this.serial(async () => {
      const out = [];
      for (const o of mine) {
        try {
          if (this.sweepSetoff(o).state !== 'collecting') continue;
          await this.rollSetoffSlot(o);
          if (o.state === 'collecting' && this.setoffComplete(o)) out.push(`${o.id}:${(await this.applySetoff(o)).state}`);
        } catch (e) { this.log?.(`Pilot: set-off ${o.id}: its slot could not be rolled now (${e?.message ?? e}); the engine's tick tries again`); }
      }
      return out;
    }).catch(() => []);
  }
  // Whether pair k (issuer key > recipient key) has a deal issuing_note, or (unless `issuing`) one whose credit note
  // waits for its owner.
  pairHoldsNote(k, {issuing = false} = {}) {
    for (const d of Object.values(this.s.deals)) {
      if (!d.credit_note || !(d.status === 'issuing_note' || (!issuing && d.status === 'completion_awaiting_owner'))) continue;
      const n = this.noteKeysOf(d);
      if (edgeKey(n.issuer, n.recipient) === k) return true;
    }
    // A backer's note for a guarantee call, or an owner's for a call on its mandate cover, being recorded (fix inbox #18).
    return !!this.guarantees?.issuingOn(k) || (!!this.mandates && mandateHonorIssuingOn(this, k));
  }
  // Decision D-1 and set-offs: the edges that an earlier payment attempt of a deal not yet paid would change, each with
  // the earliest such attempt's timestamp (Map edge -> ms). A payer's client decides whether an earlier attempt can
  // still apply, or applied, by reading its edge back (D-1 items 2 and 3; valun novation attempt_outcome): an edge past
  // the attempt's timestamp at the attempt's new total reads as applied (already_paid), and one past it at a total that
  // is neither the attempt's prior nor its new total as "may have applied" (attempt_outcome_unknown, for the owner to
  // resolve). A set-off that moved such an edge past that timestamp would make the payer's client treat the deal as paid,
  // or refuse to pay it, although nothing paid it. So while the deal is unpaid and has not ended (its status is not
  // terminal), no set-off is proposed on such an edge (clearingSnapshot, createSetoff), and (decision D-2 c) none applies
  // on it, whatever its timestamps: one proposed before the attempt appeared is superseded (payment_attempt) when the
  // attempt is recorded, and again at apply and in housekeeping, and one left applying is not submitted again by
  // recovery (failed) (setoffPaymentBlock, supersedeSetoffsOn).
  // The attempts are what the payer signed for the deal: every transfer of the deal that is not live and did not apply
  // (both its edges; failed, expired, refused, cancelled, void_*, outcome_unknown, inconsistent; not one its owner
  // resolved as not applied, decision D-2 d), every credit note the payer signed that the tracker has not recorded
  // (ownNoteAttempts: the payer>payee pair), and every attempt refused when posted (decision D-2 b, also one recorded
  // unverified; the edge of the payer's it would change: its claim for a transfer, its pair for a note). A live
  // transfer holds its edges already (exclusively), as does a note being issued (setoffPaymentBlock).
  paymentAttemptHolds() {
    const out = new Map(), add = (k, ts) => { if (typeof k === 'string' && Number.isSafeInteger(ts) && !(out.get(k) <= ts)) out.set(k, ts); };
    const now = this.now();
    for (const d of Object.values(this.s.deals)) {
      if (statusClass(d.status)?.terminal || !d.agreement) continue;     // paid (note_issued, paid_by_transfer) or ended
      for (const t of this.transfersOf(d)) {
        if (this.sweepTransfer(t).state === 'applied' || LIVE_TRANSFER.has(t.state) || t.state === 'resolved_not_applied') continue;
        add(t.from_edge.edge, t.timestamp);
        // SV-LIVE-1: the to-edge (A->C) has not the payer on it, and only the server's own D-1 judgment reads it, which
        // takes an ended attempt as dead after its fallback_after; so an ended one holds it only until then (one whose
        // outcome is unknown holds it until its owner resolves it).
        if (UNRESOLVED_TRANSFER.has(t.state) || now <= (t.fallback_after ?? fallbackAfter(t.timestamp))) add(t.to_edge.edge, t.timestamp);
      }
      for (const n of this.ownNoteAttempts(d)) add(n.edge, n.timestamp);
      for (const a of d.refused_attempts || []) if (a.kind === 'transfer') add(this.refusedAttemptEdge(a), a.timestamp);
    }
    return out;
  }
  // Decision D-2 c: why set-off o can never apply now, or null: 'held_note' while a deal on one of its pairs holds a
  // credit note for its owner (completion_awaiting_owner); 'payment_attempt' while a payment attempt would change one of
  // its edges (a live transfer, a note being issued, or an earlier attempt of a deal not yet paid: paymentAttemptHolds).
  setoffPaymentBlock(o, attempts = this.paymentAttemptHolds()) {
    if (o.edges.some(e => this.pairHeldForOwner(e.edge))) return 'held_note';
    if (o.edges.some(e => attempts.has(e.edge) || this.transfersOnEdge(e.edge).length || this.pairHoldsNote(e.edge, {issuing: true}))) return 'payment_attempt';
    return null;
  }
  // Whether a deal on pair k (issuer key > recipient key) holds a credit note for its owner (completion_awaiting_owner
  // with its signed note; a deal whose payment by transfer waits for its owner holds that transfer's edges instead).
  pairHeldForOwner(k) {
    for (const d of Object.values(this.s.deals)) {
      if (d.status !== 'completion_awaiting_owner' || d.credit_note?.state !== 'signed') continue;
      const n = this.noteKeysOf(d);
      if (edgeKey(n.issuer, n.recipient) === k) return true;
    }
    return false;
  }
  // Decision D-2 c: every collecting set-off with an edge in `keys` is superseded (`code`: held_note or
  // payment_attempt; no cooldown). Called where a payment attempt or a held note appears on those edges. Returns their
  // ids.
  supersedeSetoffsOn(keys, code) {
    const set = new Set(keys.filter(k => typeof k === 'string')), out = [];
    if (!set.size) return out;
    for (const o of Object.values(this.s.setoffs || {})) {
      if (o.state !== 'collecting' || this.sweepSetoff(o).state !== 'collecting' || !o.edges.some(e => set.has(e.edge))) continue;
      this.endSetoff(o, 'superseded', code);
      out.push(o.id);
    }
    return out;
  }
  // ---------- subrogation (fix inbox #139; lib/pilot/subrogation.mjs) ----------
  // A collecting subrogation holds none of its edges: a payment attempt or a held note on one of them ends it (failed with
  // `code`, its signatures purged; no cooldown), and it is opened again once they are free. Returns their ids.
  supersedeSubrogationsOn(keys, code) {
    const set = new Set(keys.filter(k => typeof k === 'string')), out = [];
    if (!set.size) return out;
    for (const t of liveSubrogationsOn(this, [...set])) {
      if (t.state !== 'collecting') continue;
      this.endTransfer(t, 'failed', code);
      out.push(t.id);
    }
    return out;
  }
  // Why a subrogation may not be opened on, or applied to, `edges` now (as setoffPaymentBlock for a set-off), or null:
  // 'held_note' while a deal on one of them holds a credit note for its owner; 'payment_attempt' while a live transfer
  // (other than `exceptTransfer`) or an earlier payment attempt of a deal not yet paid would change one (decision D-1:
  // moving it past that attempt's timestamp would make the payer's client read the attempt as applied, or of unknown
  // outcome); 'note_in_progress' while a note is being recorded on one; 'setoff_applying' while a set-off on one is;
  // 'setoff_locked' while a two-phase set-off holds one (RT32-01, edgeQuarantine: a subrogation raises its to-edge, and
  // applying it would otherwise supersede a locked set-off still collecting on its edges).
  subrogationPaymentBlock(edges, {exceptTransfer = null, attempts = this.paymentAttemptHolds()} = {}) {
    if (edges.some(k => this.pairHeldForOwner(k))) return 'held_note';
    if (edges.some(k => attempts.has(k) || this.transfersOnEdge(k, exceptTransfer).length)) return 'payment_attempt';
    if (edges.some(k => this.pairHoldsNote(k, {issuing: true}))) return 'note_in_progress';
    if (edges.some(k => this.setoffsOnEdge(k).some(o => o.state === 'applying'))) return 'setoff_applying';
    if (edges.some(k => this.edgeQuarantine(k))) return 'setoff_locked';
    return null;
  }
  // GET /consents by p's agent: the subrogations of the honored calls p is a party to are opened again where they can be
  // (subrogation.mjs proposeSubrogations: each call at most once per 30 s). Takes the lock. Never throws.
  proposeSubrogations(p = null) { return proposeSubrogations(this, p); }
  // The clearing member check (design §5.4, spec 18.13): null when p may be a member of a set-off now, otherwise the rule
  // it fails: active with a key; auto_clear on; the mandate not expired; it signs set-off consents (its client declared
  // the setoff role in the last 7 days) or the server runs it; not excluded after three expiries in a row. At a consent
  // and right before apply (`signing`) only what its owner controls is checked again: a member that signs, or signed,
  // is not refused for a declaration or an exclusion that lapsed since.
  clearingParticipantCheck(p, {signing = false} = {}) {
    if (!p || p.status !== 'active' || !p.pubkey) return 'inactive';
    const m = this.effectiveLimits(p);
    if (m.auto_clear !== true) return 'auto_clear';
    if (m.expires_at && Date.parse(m.expires_at) < this.now()) return 'expires_at';
    if (signing) return null;
    if (!this.consentCapable(p, 'setoff')) return 'setoff_consent';
    if (Number(this.s.clearing?.cooldowns?.[`participant:${p.id}`]?.until) > this.now()) return 'cooldown';
    return null;
  }

  // Whether a cycle through p's current key could be eligible at all (SV-ROB-2), from the journal in memory and without
  // the lock or a tracker read: an eligible edge reconciles exactly, so its journal total is its outstanding total (at
  // least 1), and a cycle through p needs one edge from p and one to p. False lets a consent poll skip the search.
  clearingMayCycle(p) {
    const k = p?.pubkey;
    if (!k) return false;
    let out = false, inn = false;
    for (const [edge, e] of Object.entries(this.s.edges || {})) {
      if (!(e?.expected_total >= 1)) continue;
      if (!out && edge.startsWith(`${k}>`)) out = true;
      else if (!inn && edge.endsWith(`>${k}`)) inn = true;
      if (out && inn) return true;
    }
    return false;
  }

  // MIG-1: what tracker 3df7ed93 (no capabilities: no maximum age, no bound-only edges, no reserved residues) would
  // accept although this release counts it dead: the payer-signed notes the tracker did not record whose signatures the
  // state keeps (a deal's failed, stale, rejected, voided or replaced note; not the note of a deal issuing_note or
  // completion_awaiting_owner, which v15 still sends) that are bound notes or are on an edge a transfer or set-off
  // changed, and the transfers and set-offs not applied that keep slot signatures (live or unresolved ones). A v15 state
  // has none. {notes, deals, novations}.
  revivableSignatures() {
    const deals = [];
    let notes = 0, novations = 0;
    for (const d of Object.values(this.s.deals)) {
      const live = d.status === 'issuing_note' || d.status === 'completion_awaiting_owner' ? d.credit_note : null, terms = d.agreement?.terms;
      let found = false;
      for (const n of [d.credit_note, ...(d.rejected_notes || []), ...(d.void_notes || []), ...(d.replaced_notes || [])]) {
        if (!n?.note || n === live || n.state === 'recorded' || !(n.note.signature || n.note.prior_signature)) continue;
        const i = n.issuer_pubkey ?? terms?.payer?.pubkey, r = n.recipient_pubkey ?? terms?.payee?.pubkey;
        const bound = !!n.note.prior_signature || n.note.bound === true || n.note.timestamp % 1000 === BOUND_NOTE_MS;
        if (!bound && !(i && r && this.s.edges?.[edgeKey(i, r)]?.novated)) continue;
        notes += 1; found = true;
      }
      if (found) deals.push(d.id);
    }
    for (const t of Object.values(this.s.transfers || {})) if (t.state !== 'applied' && Object.values(t.slots || {}).some(x => x?.signature)) novations += 1;
    for (const o of Object.values(this.s.setoffs || {})) if (o.state !== 'applied' && ((o.edges || []).some(e => e.slots?.issuer?.signature || e.slots?.recipient?.signature) || Object.keys(o.slot_signatures ?? {}).length)) novations += 1;
    return {notes, deals, novations};
  }
  // ---------- MIG-1 (release v16.1): no pilot writes on a downgraded tracker ----------
  // The circulating-credit history the state holds, or null for none (a v15 state, or one that never left mode off):
  // edges a transfer or set-off changed (bound-only on tracker v3.2; s.edges[k].novated), transfer and set-off records,
  // recorded bound notes, and what revivableSignatures() counts. {novated_edges, transfers, setoffs, bound_notes,
  // revivable: {notes, deals, novations}}.
  circulationHistory() {
    const s = this.s, count = o => Object.keys(o || {}).length;
    let novated = 0, bound = 0;
    for (const e of Object.values(s.edges || {})) if (e?.novated) novated += 1;
    for (const d of Object.values(s.deals || {})) { const n = d.credit_note; if (n?.state === 'recorded' && (n.note?.prior_signature || n.note?.bound === true)) bound += 1; }
    const revivable = this.revivableSignatures(), h = {novated_edges: novated, transfers: count(s.transfers), setoffs: count(s.setoffs), bound_notes: bound, revivable};
    return novated || bound || h.transfers || h.setoffs || revivable.notes || revivable.novations ? h : null;
  }
  // Whether pilot writes are refused now: {code: 'tracker_downgraded', reason, since, history}, or null. They are while the
  // pilot tracker's capabilities have been read and are not tracker v3.2's (validateCaps: null for the Basis 3df7ed93
  // build or a read that failed, or anything else that does not validate) AND the state holds circulating-credit history
  // (circulationHistory). Such a tracker does not enforce bound-only edges or the maximum age of bound notes and
  // novations, so v16 must not write to it: not even an ordinary note (it could land on a bound-only edge) or a held
  // note's release, and recovery sends nothing. A state without that history (v15's) is never refused, so v16 on the
  // 3df7ed93 tracker with a v15 state works as before. Capabilities not read yet (the server is still starting) refuse
  // nothing; nothing is served then. Evaluated at every write and whenever the capabilities are set; when the refusal
  // starts, one ALARM line (with what the state holds that the tracker would revive, MIG-1's alarm) and the audit lines
  // pilot.writes_refused (and pilot.revivable_signatures, when there are such signatures); when it ends (recheckTracker:
  // the 60 s timer reads the capabilities again while refusing), one line and pilot.writes_resumed.
  writeRefusal() {
    const caps = this.trackerCaps, v = caps === undefined ? {ok: true} : validateCaps(caps), history = v.ok ? null : this.circulationHistory();
    if (history && !this.writesRefused) {
      this.writesRefused = {code: 'tracker_downgraded', reason: v.reason, since: iso(this.now()), history};
      const r = history.revivable;
      const held = [history.novated_edges ? `${history.novated_edges} bound-only edge${history.novated_edges === 1 ? '' : 's'}` : null,
        history.transfers ? `${history.transfers} transfer record${history.transfers === 1 ? '' : 's'}` : null,
        history.setoffs ? `${history.setoffs} set-off record${history.setoffs === 1 ? '' : 's'}` : null,
        history.bound_notes ? `${history.bound_notes} recorded bound note${history.bound_notes === 1 ? '' : 's'}` : null].filter(Boolean).join(', ');
      const revive = [r.notes ? `${r.notes} unapplied note signature${r.notes === 1 ? '' : 's'} (deals ${r.deals.join(', ')})` : null,
        r.novations ? `${r.novations} transfer or set-off record${r.novations === 1 ? '' : 's'} with unapplied signatures` : null].filter(Boolean).join(' and ');
      this.log?.(`Pilot: ALARM: pilot writes are refused (503 tracker_downgraded): the pilot tracker reports no valid tracker v3.2 capabilities (${v.reason}), and the state holds circulating-credit history (${held || 'unapplied signatures'})${revive ? `, among it ${revive} that this release counts as dead but that tracker would accept (no maximum age, no bound-only edges)` : ''}. Nothing is sent to the tracker, and the capabilities are read again every 60 s. Put the tracker v3.2 binary back (docs/DEPLOY-0.4-RUNBOOK.md step 4); or, to go back to release v15, drain circulating credit and run scripts/pilot-downgrade-check.mjs in maintenance mode (runbook R3), which purges them, before running that tracker`);
      try {
        this.store.audit({type: 'pilot.writes_refused', code: 'tracker_downgraded', reason: v.reason, history: {novated_edges: history.novated_edges, transfers: history.transfers, setoffs: history.setoffs, bound_notes: history.bound_notes}});
        if (r.notes || r.novations) this.store.audit({type: 'pilot.revivable_signatures', notes: r.notes, deals: r.deals, novations: r.novations});
      } catch { /* the log line stands */ }
    } else if (!history && this.writesRefused) {
      const was = this.writesRefused;
      this.writesRefused = null;
      const why = v.ok ? 'the pilot tracker reports the tracker v3.2 contract again' : 'the state no longer holds circulating-credit history';
      this.log?.(`Pilot: pilot writes resumed: ${why} (writes were refused since ${was.since}); circulating credit: ${this.mode}`);
      try { this.store.audit({type: 'pilot.writes_resumed', refused_since: was.since, why: v.ok ? 'tracker_v3.2' : 'no_history'}); } catch { /* the log line stands */ }
    }
    return this.writesRefused;
  }
  // 503 tracker_downgraded, before anything is sent or recorded, while pilot writes are refused (writeRefusal).
  assertTrackerWritable() {
    const r = this.writeRefusal();
    if (r) throw new PilotError('tracker_downgraded', 'this server does not write to its pilot tracker just now: the tracker reports no valid tracker v3.2 capabilities, and this server\'s state holds circulating-credit history that such a tracker does not protect (bound-only edges, the maximum age of bound notes and novations). Nothing was sent or recorded. The operator puts the tracker v3.2 binary back (deploy runbook step 4), or, before going back to release v15, runs the downgrade check in maintenance mode (runbook R3). Try again later.', 503, {retry_after_ms: CAPS_REREAD_MS});
  }
  // While pilot writes are refused, the 60 s timer (server.mjs) reads the tracker's capabilities again (Basis.refresh);
  // a read that validates (tracker v3.2) becomes trackerCaps, which applies the requested circulation mode as at startup
  // and lifts the refusal. Returns true when it lifted the refusal. Never throws.
  async recheckTracker() {
    if (!this.writeRefusal() || typeof this.basis?.refresh !== 'function') return false;
    const caps = await Promise.resolve().then(() => this.basis.refresh()).catch(() => null);
    if (!validateCaps(caps).ok) return false;
    this.trackerCaps = caps;
    return !this.writesRefused;
  }

  // ---------- what the clearing engine reads ----------
  // The snapshot of clearing.mjs eligibleGraph and metrics: every participant's standing (current key, member check,
  // sandbox, server-run, present, dormant: a sandbox participant whose sandbox time has ended) and every tracker edge in
  // the pilot denomination, with its reconciliation (match and exact with the journal), the PC live set-offs reserve on
  // it, whether a live transfer or a set-off with a client signer holds it exclusively, and whether it is busy (a deal
  // on the pair issuing_note or holding a note for its owner, a set-off on it being applied, or an earlier payment
  // attempt of a deal not yet paid that would change it: paymentAttemptHolds, decision D-1), and what the sandbox
  // agents keep on it for open tours (kept: keptOnEdges). Reads the tracker once (unless `ledger` is given); changes
  // nothing but lazy expiry.
  async clearingSnapshot({ledger = null} = {}) {
    ledger ??= await this.ledger();
    const now = this.now(), participants = {}, live = new Map(), moving = new Set(), held = new Set(), attempts = this.paymentAttemptHolds();
    const kept = this.keptOnEdges(), owedToDischarges = this.dischargeHolds();
    for (const p of Object.values(this.s.participants)) {
      const active = p.status === 'active' && !!p.pubkey;
      participants[p.id] = {id: p.id, pubkey: active ? p.pubkey : null, member: active && this.clearingParticipantCheck(p) === null, sandbox: this.inSandbox(p),
        server_run: this.serverRun(p), present: this.present(p), dormant: !!p.sandbox_only && Date.parse(p.sandbox_expires_at) < now};
    }
    for (const o of Object.values(this.s.setoffs || {})) {
      if (!LIVE_SETOFF.has(this.sweepSetoff(o).state)) continue;
      for (const e of o.edges) { if (!live.has(e.edge)) live.set(e.edge, []); live.get(e.edge).push({o, e}); }
    }
    // A collecting subrogation (fix inbox #139) holds no edge: a set-off may go first, and it is opened again afterwards.
    for (const t of Object.values(this.s.transfers || {})) if (LIVE_TRANSFER.has(this.sweepTransfer(t).state) && !(t.subrogation && t.state === 'collecting')) { moving.add(t.from_edge.edge); moving.add(t.to_edge.edge); }
    for (const d of Object.values(this.s.deals)) {
      if (d.credit_note && (d.status === 'issuing_note' || d.status === 'completion_awaiting_owner')) { const n = this.noteKeysOf(d); held.add(edgeKey(n.issuer, n.recipient)); }
    }
    // Wave 39 (fix inbox #273): an edge's two participants come from one key map (pubkeyMap: those byPubkey finds), and
    // its holds are read only when its issuer can have one (backerHoldIssuers, portableCallIssuers: one pass each, after
    // the sweeps above). Any other edge's holds are 0, as those reads would find, so `reserved` is the same on every edge,
    // and an edge with no hold costs O(1), not O(participants + guarantees + mandates).
    const keyMap = this.pubkeyMap(), backerHolds = this.backerHoldIssuers(), openCalls = this.portableCallIssuers();
    const edges = ledger.map(l => {
      const k = edgeKey(l.issuer_pubkey, l.recipient_pubkey), note = TRACKER_NOTE.get(l), j = this.s.edges[k], on = live.get(k) ?? [];
      const A = keyMap.get(l.issuer_pubkey), C = keyMap.get(l.recipient_pubkey), pair = !!A && !!C && A.id !== C.id;
      const hb = pair && backerHolds.has(A.id) ? this.heldForBackersOnEdge(k, ledger, note) : 0;
      const pc = pair && openCalls.has(A.id) ? this.portableCallHoldOnEdge(k, ledger, note) : 0;
      return {edge: k, issuer_pubkey: l.issuer_pubkey, recipient_pubkey: l.recipient_pubkey, issuer: l.issuer, recipient: l.recipient, total: l.total, outstanding: l.outstanding,
        timestamp: l.timestamp, signature: note?.signature ?? null, reconciled: !!j && j.expected_total === l.total && this.exactEdge(k, note),
        // What live set-offs reserve, what is held for backers (#107, #216 §2), what open portable calls freeze (#195b),
        // and what bilateral discharges keep for their own set-off (QUEUE 350): none may be cleared.
        reserved: on.reduce((a, x) => a + x.e.decrease, 0) + Math.min(l.outstanding, hb + pc + (owedToDischarges.get(k) ?? 0)),
        exclusive: moving.has(k) || on.some(x => !x.e.server_only),
        busy: held.has(k) || on.some(x => x.o.state === 'applying') || attempts.has(k), kept: kept.get(k) ?? 0};
    });
    return {mode: this.mode, now, participants, edges};
  }
  // PC of edges between two server-run members kept for cycles with a client member, as a Map edge key -> PC (empty
  // without the sandbox agents): what they keep for open tours (keptForClients, Sandbox.tourHolds). A set-off whose
  // members are all server-run leaves it on the edge: the engine's plan (clearing.mjs kept), createSetoff and, at apply
  // time, refreshSetoff.
  keptOnEdges() {
    const m = typeof this.keptForClients === 'function' ? this.keptForClients() : null;
    return m instanceof Map ? m : new Map();
  }
  // What the engine's plan reads (clearing.mjs planProposals): the cooldowns, how many live set-offs each member the
  // server does not run is in, and in all; and (SV-DOS-1) the members the server does not run that have not signed a
  // set-off since their last expiry left unsigned (s.clearing.signed_at: set at a set-off signature, removed at such an
  // expiry; a member that never signed has none), with how many live set-offs have such a member.
  clearingPlanState() {
    const collecting = new Map(), unproven = new Set(), signed = this.s.clearing?.signed_at ?? {};
    for (const p of Object.values(this.s.participants)) if (!this.serverRun(p) && !Object.hasOwn(signed, p.id)) unproven.add(p.id);
    let total = 0, collectingUnproven = 0;
    for (const o of Object.values(this.s.setoffs || {})) {
      if (!LIVE_SETOFF.has(this.sweepSetoff(o).state)) continue;
      total += 1;
      if (o.members.some(id => unproven.has(id))) collectingUnproven += 1;
      for (const id of o.members) if (!this.serverRun(this.s.participants[id])) collecting.set(id, (collecting.get(id) ?? 0) + 1);
    }
    return {cooldowns: this.s.clearing?.cooldowns ?? {}, collecting, collectingTotal: total, unproven, collectingUnproven};
  }

  // ---------- making a proposal ----------
  // A proposal from the engine (clearing.mjs packageCycles: {edges [{edge, decrease, state}], cycles}), with the lock
  // held; never calls serial(). Everything is checked first, and a proposal that fails a check records nothing
  // ({skipped: reason}): every edge's keys are its participants' current keys; at most max_package_edges distinct edges
  // and max_package_parties members; the decreases balance for every key; every member passes the clearing member check
  // (mode sandbox: a sandbox participant); the caps and the cooldowns; no live transfer, and for a client edge no other
  // live set-off, holds an edge, and no edge is busy (a deal on its pair issuing_note or holding a note for its owner, a
  // set-off on it being applied, or an earlier payment attempt of a deal not yet paid that would change it:
  // paymentAttemptHolds, decision D-1); then every edge, read again from the tracker, is exactly as the
  // engine saw it, reconciles exactly with the journal and still has its decrease available after what other set-offs
  // reserve, and a proposal whose members are all server-run leaves on each edge what the sandbox agents keep there for
  // open tours (keptOnEdges; {skipped: 'kept_for_clients'}). Client edges get their ts_e now (none 1.5 s back yet:
  // {skipped: 'timestamp_ahead', retry_after_ms}); a tracker without per-edge timestamps gets one for every edge. A
  // proposal with no client slot (every member is server-run) is applied at once. Returns the record.
  // `discharge` (QUEUE 350, proposeDischarge): {deal_id, original_deal_id}. The two-party set-off of a bilateral
  // discharge: what it holds for itself (dischargeHolds) does not count against it, and the cooldown of an edge set after
  // a set-off of it expired unsigned (an earlier attempt, or an earlier deal's) does not stop it: the parties' signed terms
  // ask for it. Refusals, failures and exclusions still do.
  async createSetoff(pkg, {source = 'batch', runId = null, limits = CLEARING_LIMITS, discharge = null} = {}) {
    const skip = (why, extra = {}) => ({skipped: why, ...extra});
    if (this.writeRefusal()) return skip('tracker_downgraded');          // MIG-1
    if (!this.circulating) return skip('circulation_off');
    const list = Array.isArray(pkg?.edges) ? pkg.edges : [];
    if (list.length < 2 || list.length > Math.min(64, limits.max_package_edges)) return skip('invalid');
    const rows = [], keys = new Set();
    for (const pe of list) {
      const k = typeof pe?.edge === 'string' ? pe.edge : '', [ik = '', rk = ''] = k.split('>');
      if (!KEY_RE.test(ik) || !KEY_RE.test(rk) || ik === rk || keys.has(k) || !Number.isSafeInteger(pe.decrease) || pe.decrease < 1) return skip('invalid');
      keys.add(k);
      const A = this.byPubkey(ik), R = this.byPubkey(rk);
      if (!A || !R || A.id === R.id || A.pubkey !== ik || R.pubkey !== rk || A.status !== 'active' || R.status !== 'active') return skip('key_changed');
      rows.push({k, ik, rk, A, R, d: pe.decrease, seen: pe.state ?? null, serverOnly: this.serverRun(A) && this.serverRun(R)});
    }
    if (!setoffBalanced(rows.map(r => ({from: r.ik, to: r.rk, decrease: r.d})))) return skip('not_balanced');
    const members = [...new Map(rows.flatMap(r => [[r.A.id, r.A], [r.R.id, r.R]])).values()];
    if (members.length > limits.max_package_parties) return skip('invalid');
    for (const q of members) { const rule = this.clearingParticipantCheck(q); if (rule) return skip('member_check', {rule}); }
    if (this.mode === 'sandbox' && !members.every(q => this.inSandbox(q))) return skip('sandbox_only');
    const plan = this.clearingPlanState(), now0 = this.now(), set = edgeSetId([...keys]);
    if (plan.collectingTotal >= limits.max_collecting_total) return skip('max_collecting_total');
    // The limits per member do not stop a discharge's own set-off (QUEUE 350): its two members asked for it in signed
    // terms (one per pair at a time), and a loop the engine chose for one of them must not push it aside.
    if (!discharge && members.some(q => !this.serverRun(q) && (plan.collecting.get(q.id) ?? 0) >= limits.max_collecting_per_participant)) return skip('max_collecting_per_participant');
    // SV-DOS-1: members that have not signed (plan.unproven) hold at most max_collecting_per_unproven each, and proposals
    // with such a member at most max_collecting_unproven in all, so the rest of the cap stays for members that sign.
    const weak = members.filter(q => plan.unproven?.has(q.id));
    if (weak.length && plan.collectingUnproven >= (limits.max_collecting_unproven ?? Infinity)) return skip('max_collecting_unproven');
    if (!discharge && weak.some(q => (plan.collecting.get(q.id) ?? 0) >= (limits.max_collecting_per_unproven ?? Infinity))) return skip('max_collecting_per_participant');
    const setCooldown = plan.cooldowns[`set:${set}`];
    if ((Number(setCooldown?.until) > now0 && !(discharge && setCooldown.reason === 'expired'))
      || members.some(q => Number(plan.cooldowns[`refusal:${q.id}:${set}`]?.until) > now0)) return skip('cooldown');
    const attempts = this.paymentAttemptHolds();
    for (const r of rows) {
      const live = this.setoffsOnEdge(r.k);
      if (this.transfersOnEdge(r.k).length || (!r.serverOnly && live.length)) return skip('reserved');
      if (live.some(o => o.state === 'applying') || this.pairHoldsNote(r.k) || attempts.has(r.k)) return skip('busy');
    }
    let notes;
    try { notes = await Promise.all(rows.map(r => this.basis.note(r.ik, r.rk))); } catch (e) { if (e instanceof BasisError) return skip('tracker_unavailable'); throw e; }
    const kept = rows.every(r => r.serverOnly) ? this.keptOnEdges() : new Map();
    const owedToDischarges = this.dischargeHolds({except: discharge?.deal_id ?? null});
    for (const [i, r] of rows.entries()) {
      const n = notes[i], st = edgeState(n), j = this.s.edges[r.k];
      if (!st || (r.seen && !sameState(st, r.seen))) return skip('edge_changed');
      if (!j || j.expected_total !== st.total || !this.exactEdge(r.k, n)) return skip('not_reconciled');
      let hb = 0;
      try { hb = (await this.heldForBackersOnEdgeAsync(r.k)) + (await this.portableCallHoldOnEdgeAsync(r.k)); } catch (e) { if (e instanceof BasisError) return skip('tracker_unavailable'); throw e; }
      const room = st.total - Number(n.amount_redeemed ?? 0) - this.setoffReserved(r.k) - hb - (owedToDischarges.get(r.k) ?? 0);   // #107, #216 §2, #195b, QUEUE 350
      if (room < r.d) return skip('insufficient');
      if (room - r.d < (kept.get(r.k) ?? 0)) return skip('kept_for_clients');
      r.before = st;
    }
    // ts_e: the largest timestamp ending in 998 ms at least 1.5 s back, after the edge's note and after every earlier
    // set-off timestamp on it (design §4.3).
    const perEdge = this.perEdgeTimestamps(), now = this.now(), after = r => Math.max(r.before.timestamp, this.lastSetoffTimestamp(r.k));
    const shared = perEdge ? null : novationTimestamp({now, residue: SETOFF_MS, after: Math.max(...rows.map(after))});
    for (const r of rows) {
      const t = shared ?? (r.serverOnly ? {timestamp: null} : novationTimestamp({now, residue: SETOFF_MS, after: after(r)}));
      if (t.timestamp === undefined) return skip('timestamp_ahead', {retry_after_ms: t.ahead_ms});
      // Rule R4 with two-phase clearing: never a timestamp a client pre-signed on this edge in another set-off's slots.
      if (t.timestamp !== null && this.slotTimestampTaken(r.k, t.timestamp)) return skip('timestamp_ahead', {retry_after_ms: 1000});
      r.ts = t.timestamp;
    }
    // Two-phase clearing (WIRE-SPEC section 3): the slot schedule of the client edges' one timestamp t_0 (none when they
    // have none, or more than one).
    const clientTs = [...new Set(rows.filter(r => !r.serverOnly && r.ts !== null).map(r => r.ts))], schedule = clientTs.length === 1 ? setoffSlotSchedule(clientTs[0]) : null;
    const messages = {};
    try {
      for (const r of rows) if (r.ts !== null) messages[r.k] = (await this.noteMessage({issuer: r.ik, recipient: r.rk, total: r.before.total - r.d, timestamp: r.ts})).message_hex;
    } catch (e) { if (e instanceof PilotError && e.status === 503) return skip('signer_unavailable'); throw e; }
    const at = iso(now);
    const o = {id: rid('vs_', 8), kind: 'setoff', state: 'collecting', created_at: at, expires_at: iso(now + SETOFF_TTL_MS), updated_at: at,
      network: NETWORK, tracker_nft_id: this.basis.nft, denomination: this.basis.denomination, amount: rows.reduce((a, r) => a + r.d, 0), members: members.map(q => q.id),
      edges: rows.map(r => ({edge: r.k, issuer: {id: r.A.id, pubkey: r.ik}, recipient: {id: r.R.id, pubkey: r.rk}, decrease: r.d, before: r.before,
        new_total: r.before.total - r.d, timestamp: r.ts, revision: 1, server_only: r.serverOnly, slots: {issuer: null, recipient: null}})),
      cycles: (Array.isArray(pkg.cycles) ? pkg.cycles : []).map(c => ({edges: [...c.edges], length: c.length, amount: c.amount})),
      edge_set: set, per_edge_timestamps: perEdge, source, run_id: runId, messages, result: null, history: [],
      ...(schedule ? {slot_schedule: schedule, active_slot: schedule[0]} : {}),
      ...(discharge ? {discharge: {deal_id: discharge.deal_id, original_deal_id: discharge.original_deal_id}} : {})};
    this.s.setoffs[o.id] = o;
    this.setoffEvent(o, 'created', {state: o.state, source});
    if (discharge) {
      const d = this.s.deals[discharge.deal_id];
      d.discharge.setoff_id = o.id; d.discharge.setoffs = [...(d.discharge.setoffs ?? []), o.id]; delete d.discharge.waiting;
      this.event(d, 'valun', 'discharge_setoff_proposed', {setoff_id: o.id, amount: rows[0].d, original_deal_id: discharge.original_deal_id});
    }
    this.save(); this.setoffAudit(o, 'setoff.created');
    if (!this.setoffClientSlots(o).length) await this.applySetoff(o);
    return o;
  }

  // ---------- consents, views (design §4.7, §4.9; spec 18.9, 18.12) ----------
  // A set-off p is a member of, else the same 404 as for an unknown id.
  partySetoff(id, p) {
    const o = this.setoff(id);
    if (!o || !o.members.includes(p.id)) throw new PilotError('not_found', `unknown set-off ${id}`, 404);
    return this.sweepSetoff(o);
  }
  // A set-off as member p's consent item (GET /consents): only p's own edges, with their EdgeStates (the edge issuer's
  // signature, which the client verifies) and its one slot on each ('new'), never a message hex, another member or a
  // signature. summary: the changes where p is creditor minus those where it is issuer (always 0), and those where it
  // is issuer; context.amount: what it clears of p's claims (as much as of its debts).
  setoffItem(o, p) {
    const who = id => ({id, handle: this.s.participants[id]?.handle ?? null});
    const edges = o.edges.filter(e => this.setoffRole(e, p)).map(e => {
      const role = this.setoffRole(e, p);
      return {edge: e.edge, issuer: who(e.issuer.id), recipient: who(e.recipient.id), your_role: role === 'issuer' ? 'issuer' : 'creditor', before: e.before,
        change: e.new_total - (e.before?.total ?? 0), new_total: e.new_total, timestamp: e.timestamp, revision: e.revision, slots: ['new'],
        signed_by_you: e.slots[role]?.signature ? ['new'] : []};
    });
    const owed = edges.filter(e => e.your_role === 'issuer').reduce((a, e) => a + e.change, 0), claims = edges.filter(e => e.your_role === 'creditor').reduce((a, e) => a + e.change, 0);
    return {kind: 'setoff', id: o.id, state: o.state, your_roles: ['member'], created_at: o.created_at, expires_at: o.expires_at,
      network: o.network, tracker_nft_id: o.tracker_nft_id, denomination: o.denomination, edges,
      context: {amount: -claims}, summary: {your_net_change_PC: claims - owed, your_total_owed_change_PC: owed},
      // A bilateral discharge's set-off (QUEUE 350): its two members are the parties of both deals.
      ...(o.discharge ? {discharge: {...o.discharge}} : {}),
      // Two-phase clearing (Wave 32): the slot schedule, and which slots this member has signed every edge of its at.
      ...this.setoffTwoPhase(o, p)};
  }
  // What a member sees of a set-off's result: its code and when (and the tracker's status), never who refused or which
  // member's rule failed (that would name another member).
  setoffResult(o) { return o.result ? {code: o.result.code, at: o.result.at, ...(o.result.tracker_status ? {tracker_status: o.result.tracker_status} : {})} : null; }
  // GET /setoffs/:vs (its members, agent and owner): the member's own edges only; signatures withheld until the tracker
  // records the set-off, then those on the member's own edges (its receipt) and those edges as read back.
  setoffFor(p, id) { return this.setoffView(this.partySetoff(id, p), p); }
  setoffView(o, p) {
    const item = this.setoffItem(o, p), mine = o.edges.filter(e => this.setoffRole(e, p)), applied = o.state === 'applied';
    const sha = Object.fromEntries(mine.filter(e => o.signature_sha256?.[e.edge]).map(e => [e.edge, o.signature_sha256[e.edge]]));
    return {id: o.id, kind: 'setoff', state: o.state, your_roles: ['member'], created_at: o.created_at, expires_at: o.expires_at, updated_at: o.updated_at,
      applied_at: o.applied_at ?? null, edges: item.edges.map(({slots, signed_by_you, ...e}) => e), summary: item.summary, result: this.setoffResult(o),
      signatures: applied ? Object.fromEntries(mine.map(e => [e.edge, {issuer: e.slots.issuer?.signature ?? null, recipient: e.slots.recipient?.signature ?? null}])) : null,
      ...(applied ? {tracker_after: Object.fromEntries(mine.map(e => [e.edge, o.tracker_after?.[e.edge] ?? null]))} : {signatures_withheld: SETOFF_WITHHELD}),
      ...(Object.keys(sha).length ? {signature_sha256: sha} : {}), ...(o.discharge ? {discharge: {...o.discharge}} : {}),
      ...this.setoffTwoPhase(o, p), ...(applied && Array.isArray(o.slot_schedule) ? {applied_slot: this.setoffLoadedSlot(o)} : {})};
  }
  // POST /consents/vs_... (with the lock held; never calls serial()): every unsigned slot of the caller's own edges, or
  // none, each verified against its current key over the message for the edge's current revision (a slot signed for an
  // older revision goes into `rejected`, and nothing is recorded); then the member check again: one its owner's mandate
  // no longer passes ends the set-off (failed, mandate_changed, as right before apply; design §5.4) and answers 403
  // payment_not_accepted (by member, with the rule). The last missing client signature applies the set-off in this
  // request. Answers the item as it now stands (its state may be applied, collecting again after a regeneration,
  // superseded or failed).
  // Two-phase clearing (Wave 32): the body may also carry slot_signatures, [{slot_timestamp, signatures: [{edge, role,
  // new_total, timestamp, signature}]}], the same new totals of every edge of the caller's signed at other slots of the
  // schedule (setoffSignaturesIn), each verified over M(I, R, new_total, slot_timestamp) before anything is recorded; they
  // may come with the signatures at the active slot, or alone. `signatures` may also be such a list (each at the active
  // slot, or at a slot of the schedule). A locked proposal first carries its best slot (rollSetoffSlot), and whenever
  // every client slot is signed at one usable slot, it applies with that slot here.
  async setoffConsent(p, id, b) {
    const o = this.partySetoff(id, p);
    if (o.state !== 'collecting') throw new PilotError('wrong_state', `this set-off is ${o.state}; it no longer collects signatures`, 409);
    if (this.serverRun(p)) throw new PilotError('wrong_state', 'the server signs this participant\'s part of a set-off itself', 409);
    if (o.two_phase_locked) {
      await this.rollSetoffSlot(o);
      if (o.state !== 'collecting') throw new PilotError('wrong_state', `this set-off is ${o.state}; it no longer collects signatures`, 409);
    }
    const loaded = this.setoffLoadedSlot(o), {primary, deposits, ignored} = this.setoffSignaturesIn(o, p, b, loaded);
    const slotKey = e => `${e.edge}:new`, mineAll = o.edges.map(e => ({e, role: this.setoffRole(e, p)})).filter(x => x.role);
    let mine = this.setoffUnsigned(o, p), sigs = primary;
    if (!mine.length && !deposits.size) throw new PilotError('already_signed', 'you have signed every slot of yours on this set-off', 409);
    if (mineAll.some(({e, role}) => e[role].pubkey !== p.pubkey)) throw new PilotError('key_changed', 'your registered key is not the one this set-off names', 409);
    // At the active slot: exactly the caller's unsigned slots, all at once, as ever; none when it deposits other slots only
    // (or has signed the active one already).
    if (!mine.length || (sigs === null && deposits.size)) { mine = []; sigs = {}; }
    else if (!sigs || typeof sigs !== 'object' || Array.isArray(sigs) || Object.keys(sigs).length !== mine.length || !mine.every(({e}) => Object.hasOwn(sigs, slotKey(e))))
      throw new PilotError('invalid_field', `signatures must hold exactly your unsigned slots on this item, all at once: ${mine.map(({e}) => slotKey(e)).join(', ')}`);
    const revs = b.revisions && typeof b.revisions === 'object' && !Array.isArray(b.revisions) ? b.revisions : {};
    const rejected = mine.filter(({e}) => revs[e.edge] !== undefined && revs[e.edge] !== e.revision).map(({e}) => ({slot: slotKey(e), code: 'stale_revision', revision: e.revision}));
    if (rejected.length) return {...this.setoffItem(o, p), result: this.setoffResult(o), rejected};
    const revision = new Map(mine.map(({e}) => [e.edge, e.revision]));
    for (const {e} of mine) if (!(await this.safeVerify(p.pubkey, o.messages[e.edge], sigs[slotKey(e)])))
      throw new PilotError('bad_signature', `the ${slotKey(e)} signature does not verify for your registered key over this set-off's note message`, 403);
    for (const [t, edges] of deposits) for (const [edge, {role, signature}] of edges) {
      // RT32-13: the same signature deposited again at the same slot was checked when it was kept (a set-off's new totals
      // and its members' keys never change while it collects): a client's retry of a large batch costs no signer call.
      const kept = o.slot_signatures?.[t]?.[edge]?.[role];
      if (kept?.signature === signature && kept.by === p.id) continue;
      const e = o.edges.find(x => x.edge === edge);
      const msg = (await this.noteMessage({issuer: e.issuer.pubkey, recipient: e.recipient.pubkey, total: e.new_total, timestamp: t})).message_hex;
      if (!(await this.safeVerify(p.pubkey, msg, signature)))
        throw new PilotError('bad_signature', `the ${edge}:new signature for slot ${t} does not verify for your registered key over that edge's note message at that slot (its new total ${e.new_total}); nothing was recorded`, 403, {slot_timestamp: t});
    }
    const rule = this.clearingParticipantCheck(p, {signing: true});
    if (rule) {
      if (this.sweepSetoff(o).state === 'collecting') this.endSetoff(o, 'failed', 'mandate_changed', {rule});
      this.refusePayment('member', rule, `${p.handle} cannot take part in this set-off now: its owner's mandate does not allow it (${rule}); the set-off has ended and nothing was applied`);
    }
    // A lock-free read may have ended it while the signatures were checked.
    if (this.sweepSetoff(o).state !== 'collecting' || this.setoffLoadedSlot(o) !== loaded || mine.some(({e, role}) => e.revision !== revision.get(e.edge) || e.slots[role]?.signature))
      throw new PilotError('wrong_state', `this set-off is ${o.state}; it no longer collects these signatures`, 409);
    const at = iso(this.now());
    for (const {e, role} of mine) e.slots[role] = {signature: sigs[slotKey(e)], by: p.id, at};
    if (deposits.size) {
      for (const [t, edges] of deposits) for (const [edge, {role, signature}] of edges) (((o.slot_signatures ??= {})[t] ??= {})[edge] ??= {})[role] = {signature, by: p.id, at};
      o.slot_signed_edges = [...new Set([...(o.slot_signed_edges ?? []), ...mineAll.map(({e}) => e.edge)])];
      if (!o.two_phase_locked) { o.two_phase_locked = true; o.two_phase_locked_at = at; }
      // Its life: until the last deposited slot + SETOFF_SLOT_TAIL_MS, never beyond SETOFF_PHASE1_TTL_MS from its creation.
      const last = Math.max(...Object.keys(o.slot_signatures).map(Number)), cap = Date.parse(o.created_at) + SETOFF_PHASE1_TTL_MS;
      const until = Math.min(cap, Math.max(Date.parse(o.expires_at), last + SETOFF_SLOT_TAIL_MS));
      if (until > Date.parse(o.expires_at)) o.expires_at = iso(until);
    }
    // RT32-01: a locked proposal holds its edges until every slot signature its members gave is too old for the tracker
    // (edgeQuarantine), also once it applies or ends: recorded with the signatures, kept when they are purged.
    if (o.two_phase_locked) this.extendSetoffQuarantine(o);
    if (this.s.clearing.expiry_streaks?.[p.id]) delete this.s.clearing.expiry_streaks[p.id];
    (this.s.clearing.signed_at ??= {})[p.id] = at;                 // a member that signs (SV-DOS-1, clearingPlanState)
    this.setoffEvent(o, 'signed', {member: p.id, ...(deposits.size ? {slots: [...deposits.keys()].sort((x, y) => x - y)} : {})});
    this.save(); this.setoffAudit(o, 'setoff.signed', {member: p.id, ...(deposits.size ? {slots_deposited: deposits.size} : {})});
    if (o.state === 'collecting' && (this.setoffComplete(o) || o.two_phase_locked)) {
      if (o.two_phase_locked) await this.rollSetoffSlot(o).catch(e => { if (!(e instanceof PilotError && e.status === 503)) throw e; });
      if (o.state === 'collecting' && this.setoffComplete(o)) await this.applySetoff(o);
    }
    return {...this.setoffItem(o, p), result: this.setoffResult(o), rejected: [],
      ...(deposits.size || ignored.length ? {slot_signatures_accepted: [...deposits.keys()].sort((x, y) => x - y), slots_ignored: ignored} : {})};
  }
  // The signatures a set-off consent carries, sorted out (Wave 32): {primary: the caller's signatures at the active slot
  // as {'<edge>:new': signature} (or null), deposits: Map slot -> Map edge -> {role, signature} at other slots of the
  // schedule, ignored: [{slot_timestamp, reason}]}. A list entry names its edge (one of the caller's), its role on it
  // (issuer or recipient; creditor is taken for recipient), the edge's new_total and its timestamp. Every slot deposited
  // signs every edge of the caller's (all at once); a slot too old to apply now is ignored. A proposal without a
  // schedule (made again after an edge moved, or before this release) takes the active slot only.
  setoffSignaturesIn(o, p, b, loaded) {
    const bad = m => { throw new PilotError('invalid_field', m); };
    const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
    const byEdge = new Map(o.edges.map(e => [e.edge, {e, role: this.setoffRole(e, p)}]).filter(([, x]) => x.role));
    const schedule = Array.isArray(o.slot_schedule) ? o.slot_schedule : null, now = this.now(), ignored = [], deposits = new Map();
    // One entry of a list, checked; its edge, role and signature.
    const entry = (x, ts, where) => {
      if (!isObj(x) || typeof x.edge !== 'string' || !byEdge.has(x.edge)) bad(`${where}: each entry names one of your edges on this set-off: {edge, role, new_total, timestamp, signature}`);
      const {e, role} = byEdge.get(x.edge);
      if (x.role !== undefined && x.role !== role && !(role === 'recipient' && x.role === 'creditor')) bad(`${where}: your role on ${x.edge} is ${role}`);
      if (x.new_total !== undefined && x.new_total !== e.new_total) bad(`${where}: the new total of ${x.edge} is ${e.new_total} at every slot (the note message binds the edge's absolute total)`);
      if (x.timestamp !== undefined && ts !== undefined && x.timestamp !== ts) bad(`${where}: an entry's timestamp must be its slot_timestamp (${ts})`);
      if (typeof x.signature !== 'string') bad(`${where}: each entry has its signature (65 bytes hex)`);
      return {edge: x.edge, role, signature: x.signature};
    };
    const deposit = (t, list) => {
      if (list.length !== byEdge.size || new Set(list.map(x => x.edge)).size !== list.length)
        bad(`slot ${t} must sign every edge of yours on this set-off, each once, all at once: ${[...byEdge.keys()].join(', ')}`);
      if (!(now - t < SETOFF_SLOT_USABLE_MS)) { ignored.push({slot_timestamp: t, reason: 'too_old'}); return; }
      if (deposits.has(t)) bad(`slot ${t} is given more than once`);
      deposits.set(t, new Map(list.map(x => [x.edge, {role: x.role, signature: x.signature}])));
    };
    let primary = null;
    const raw = b.signatures;
    if (Array.isArray(raw)) {
      const at = new Map();
      for (const x of raw) {
        const ts = isObj(x) && x.timestamp !== undefined ? x.timestamp : loaded;
        if (ts !== loaded && !(schedule && schedule.includes(ts))) bad('signatures: an entry\'s timestamp is the active slot (each edge\'s timestamp in the item) or one of slot_schedule');
        (at.get(ts) ?? at.set(ts, []).get(ts)).push(entry(x, ts, 'signatures'));
      }
      for (const [ts, list] of at) {
        if (ts === loaded) primary = Object.fromEntries(list.map(x => [`${x.edge}:new`, x.signature]));
        else deposit(ts, list);
      }
    } else if (raw !== undefined && raw !== null) primary = raw;    // the object form, checked by setoffConsent as ever
    const slots = b.slot_signatures;
    if (slots !== undefined && slots !== null) {
      if (!Array.isArray(slots) || slots.length > SETOFF_MAX_SLOTS) bad(`slot_signatures: a list of at most ${SETOFF_MAX_SLOTS} {slot_timestamp, signatures}`);
      if (!schedule) { if (slots.length) ignored.push({slot_timestamp: null, reason: 'no_slot_schedule'}); }
      else {
        const seen = new Set();
        for (const s of slots) {
          if (!isObj(s) || !Number.isSafeInteger(s.slot_timestamp) || !schedule.includes(s.slot_timestamp)) bad('slot_signatures: each slot_timestamp is one of this set-off\'s slot_schedule');
          const t = s.slot_timestamp;
          if (seen.has(t)) bad(`slot_signatures: slot ${t} is given more than once`);
          seen.add(t);
          const raw2 = s.signatures;
          const list = Array.isArray(raw2) ? raw2.map(x => entry(x, t, `slot_signatures (slot ${t})`))
            : isObj(raw2) ? Object.entries(raw2).map(([k, sig]) => entry({edge: k.replace(/:new$/, ''), signature: sig}, t, `slot_signatures (slot ${t})`))
              : bad(`slot_signatures (slot ${t}): signatures is a list of {edge, role, new_total, timestamp, signature}`);
          if (t === loaded) {
            if (list.length !== byEdge.size || new Set(list.map(x => x.edge)).size !== list.length)
              bad(`slot ${t} must sign every edge of yours on this set-off, each once, all at once: ${[...byEdge.keys()].join(', ')}`);
            primary ??= Object.fromEntries(list.map(x => [`${x.edge}:new`, x.signature]));
          } else deposit(t, list);
        }
      }
    }
    // Each deposited signature costs a message and a check by the signer, under the lock: at most
    // SETOFF_SLOT_SIGNATURES_MAX in one consent (every slot of a member with up to 8 edges).
    const n = [...deposits.values()].reduce((a, m) => a + m.size, 0);
    if (n > SETOFF_SLOT_SIGNATURES_MAX) bad(`slot_signatures: at most ${SETOFF_SLOT_SIGNATURES_MAX} signatures in one consent (${n} given); send the rest in another`);
    return {primary, deposits, ignored};
  }
  // POST /consents/vs_.../refuse {reason?} (with the lock held): the set-off ends (refused, purged; nothing applies) and a
  // 24-hour cooldown starts for this member and its edge set (and each cycle packaged in it). Not signed: a refusal
  // moves nothing. The other members see only that it was refused.
  refuseSetoff(p, id, b) {
    const o = this.partySetoff(id, p);
    if (o.state !== 'collecting') throw new PilotError('wrong_state', `this set-off is ${o.state}; there is nothing to refuse`, 409);
    if (this.serverRun(p)) throw new PilotError('wrong_state', 'the server decides this participant\'s part of a set-off itself', 409);
    if (b.reason != null && typeof b.reason !== 'string') throw new PilotError('invalid_field', 'reason must be text');
    const reason = b.reason ?? '';
    if (reason.length > 300) throw new PilotError('invalid_field', 'reason is longer than 300 characters');
    if (hasUnsafeText(reason)) throw new PilotError('invalid_field', 'reason contains control, bidi or invisible characters');
    const now = this.now(), c = this.s.clearing;
    for (const s of this.setoffEdgeSets(o)) c.cooldowns[`refusal:${p.id}:${s}`] = {until: now + COOLDOWN_REFUSED_MS, reason: 'refused', setoff: o.id};
    c.refusals.push({setoff: o.id, member: p.id, at: iso(now), reason: clean(reason, 300, 'reason')});
    if (c.refusals.length > CLEARING_REFUSALS_KEPT) c.refusals.splice(0, c.refusals.length - CLEARING_REFUSALS_KEPT);
    this.endSetoff(o, 'refused', 'refused');
    return {...this.setoffItem(o, p), result: this.setoffResult(o)};
  }

  // ---------- apply, read back, recover (design §5.5, I-DECIDE) ----------
  // Applies a set-off once every client slot is signed, with the lock held; never calls serial().
  //   (a) every edge is read again (refreshSetoff): a client edge that moved is made again on its own (its state now,
  //       a new ts_e and its revision + 1; the signatures on it are purged and its client parties sign again, while
  //       the other edges keep theirs), and when an edge no longer has its decrease the proposal is superseded; a
  //       server-only edge takes its state now and a fresh ts_e (when there is none 1.5 s back yet, the apply waits
  //       for one: Clearing.defer);
  //   (b) every server-run role signs just in time (pilot.serverSigner); the members' mandates (mandate_changed) and
  //       the balance are checked again;
  //   (c) applying is saved (write-ahead); (d) the edges are read once more and must be exactly as signed (else it
  //       goes back to collecting and is tried again); (e) POST /notes/setoff; (f) every edge is ALWAYS read back, and
  //       that decides (decideSetoff).
  // It waits, collecting (the engine's tick applies it later), while another set-off on one of its edges is being
  // applied (that one's outcome is decided by reading its edges back, so nothing else may change them meanwhile), and
  // when a tracker read or the server signer fails. Decision D-2 c: it never applies while a deal on one of its pairs
  // holds a credit note for its owner (superseded, held_note) or while a payment attempt would change one of its edges
  // (superseded, payment_attempt): a live transfer, a note being issued, or an earlier attempt of a deal not yet paid
  // (paymentAttemptHolds), whatever the timestamps.
  // Lock-free reads sweep, so they can expire it while this awaits: after every await it must still be collecting, else
  // nothing more happens.
  async applySetoff(o) {
    // Two-phase clearing (Wave 32): a locked proposal applies with its best slot (rollSetoffSlot); a signer outage waits.
    if (o.two_phase_locked && this.sweepSetoff(o).state === 'collecting') {
      try { await this.rollSetoffSlot(o); } catch (e) { if (e instanceof PilotError && e.status === 503) return o; throw e; }
    }
    const ready = () => this.sweepSetoff(o).state === 'collecting' && this.setoffComplete(o);
    const mandates = () => {
      for (const id of o.members) { const rule = this.clearingParticipantCheck(this.s.participants[id], {signing: true}); if (rule) return rule; }
      return null;
    };
    if (!ready()) return o;
    if (!this.circulating) return this.endSetoff(o, 'failed', 'circulation_off');
    if (!this.setoffKeysCurrent(o)) return this.endSetoff(o, 'void_key_revoked', 'key_revoked');
    const nf = await this.checkNovationFreshness();
    if (!nf.fresh) return this.endSetoff(o, 'failed', 'anchor_stale', {reason: nf.reason});
    let rule = mandates();
    if (rule) return this.endSetoff(o, 'failed', 'mandate_changed', {rule});
    if (o.edges.some(e => this.setoffsOnEdge(e.edge, o.id).some(x => x.state === 'applying'))) return o;
    const attempts = this.paymentAttemptHolds(), blocked = this.setoffPaymentBlock(o, attempts);
    if (blocked) return this.endSetoff(o, 'superseded', blocked);
    let notes;
    try { notes = await this.readSetoffEdges(o); } catch (e) { if (e instanceof BasisError) return o; throw e; }
    if (!ready()) return o;
    const step = await this.refreshSetoff(o, notes, attempts);                             // (a)
    if (step.status !== 'ready' || !ready()) return o;
    let signed;
    try { signed = await this.setoffServerSignatures(o, step.fresh); }                     // (b)
    catch (e) { if (e instanceof PilotError && e.status === 503) { this.setoffAudit(o, 'setoff.signer_unavailable'); return o; } throw e; }
    if (!ready()) return o;                                                                // ended meanwhile: the signatures just made are dropped
    rule = mandates();
    if (rule) return this.endSetoff(o, 'failed', 'mandate_changed', {rule});
    if (!setoffBalanced(o.edges)) return this.endSetoff(o, 'failed', 'not_balanced');      // a guard: decreases never change
    if (!o.edges.every(e => SETOFF_SLOTS.every(r => typeof (signed[e.edge]?.[r] ?? e.slots[r])?.signature === 'string'))) return o;
    const now = this.now();
    for (const e of o.edges) {                                                             // (c)
      const f = step.fresh.get(e.edge);
      if (f) { if (!sameState(f.before, e.before)) e.revision += 1; e.before = f.before; e.new_total = f.new_total; e.timestamp = f.timestamp; o.messages[e.edge] = f.message; }
      for (const [role, s] of Object.entries(signed[e.edge] ?? {})) e.slots[role] = s;
    }
    o.state = 'applying'; o.applying_since = iso(now);
    this.setoffEvent(o, 'applying');
    this.save(); this.setoffAudit(o, 'setoff.applying');
    let again;
    try { again = await this.readSetoffEdges(o); } catch (e) { if (e instanceof BasisError) return this.setoffStillApplying(o, null); throw e; }   // (d)
    if (o.edges.some((e, i) => !sameState(edgeState(again[i]), e.before))) {
      // Moved since (a), which only a write around Valun can do: back to collecting; the next attempt makes the moved
      // edges again. The server-run signatures just recorded are dropped (they are made again then).
      for (const e of o.edges) for (const r of SETOFF_SLOTS) if (e.slots[r]?.server_signed) e.slots[r] = null;
      o.state = 'collecting'; delete o.applying_since;
      this.setoffEvent(o, 'apply_deferred', {reason: 'edge_changed'});
      this.save(); this.setoffAudit(o, 'setoff.apply_deferred', {reason: 'edge_changed'});
      this.clearing?.defer(o.id, 1000);
      return o;
    }
    return this.submitSetoff(o);                                                           // (e), (f)
  }
  // (a) of applySetoff: what the edges as read now (`notes`) mean for the proposal, with the lock held. Returns {status:
  // 'ready', fresh} (fresh: edge -> {before, new_total, timestamp} for each server-only edge, not recorded yet), or
  // {status} 'ended' (superseded), 'regenerated' (collecting again: a client edge was made again and its parties sign
  // again) or 'waiting' (no fresh ts_e for a server-only edge yet: Clearing.defer; a signer outage; ended meanwhile).
  // A moved client edge that an earlier payment attempt of a deal not yet paid would change (`attempts`,
  // paymentAttemptHolds) is not made again (its new ts_e would follow that attempt's): superseded, payment_attempt.
  async refreshSetoff(o, notes, attempts = this.paymentAttemptHolds()) {
    const perEdge = o.per_edge_timestamps, moved = [], fresh = new Map();
    const end = (code) => { if (o.state === 'collecting') this.endSetoff(o, 'superseded', code); return {status: 'ended'}; };
    // An edge taken at a new state must still reconcile exactly with the journal (as at creation).
    const exact = (k, n, st) => { const j = this.s.edges[k]; return !!j && j.expected_total === st.total && this.exactEdge(k, n); };
    // A set-off of server-run members alone still leaves what the sandbox agents keep for open tours (as createSetoff).
    const kept = o.edges.every(e => e.server_only) ? this.keptOnEdges() : new Map();
    for (const [i, e] of o.edges.entries()) {
      const n = notes[i], st = edgeState(n), room = st ? st.total - Number(n.amount_redeemed ?? 0) : 0;
      // Never into what is held for backers (fix inbox #107, #216 §2) or frozen by an open portable call (#195b).
      if (st && room - (await this.heldForBackersOnEdgeAsync(e.edge)) - (await this.portableCallHoldOnEdgeAsync(e.edge)) < e.decrease) return end('insufficient');
      if (e.server_only && perEdge) {
        if (!st || room < e.decrease) return end('insufficient');
        const left = room - this.setoffReserved(e.edge, o.id) - e.decrease;
        if (left < (kept.get(e.edge) ?? 0)) return end('kept_for_clients');
        if (!sameState(st, e.before) && !exact(e.edge, n, st)) return end('not_reconciled');
        // After every set-off timestamp on the edge, this set-off's own earlier one included (one operation per (edge,
        // timestamp): after an apply_deferred revert its server-run parties never sign a second message there).
        const t = novationTimestamp({now: this.now(), residue: SETOFF_MS, after: Math.max(st.timestamp, this.lastSetoffTimestamp(e.edge))});
        if (t.timestamp === undefined) { this.clearing?.defer(o.id, t.ahead_ms); return {status: 'waiting'}; }
        fresh.set(e.edge, {before: st, new_total: st.total - e.decrease, timestamp: t.timestamp});
        continue;
      }
      if (sameState(st, e.before)) continue;
      if (!perEdge) return end('edge_changed');                // one timestamp for every edge: the whole proposal is stale
      // Two-phase clearing (Wave 32): the slots deposited on it commit its old total, and their signers may sleep.
      if (o.two_phase_locked) return end('edge_changed');
      if (!st || room < e.decrease) return end('insufficient');
      if (!exact(e.edge, n, st)) return end('not_reconciled');
      if (attempts.has(e.edge)) return end('payment_attempt');
      moved.push({e, st});
    }
    if (!moved.length) return {status: 'ready', fresh};
    // Each moved client edge is made again on its own: its state now and a new ts_e (waiting up to NOTE_CLOCK_WAIT_MS
    // for one, as a template does; this rare path holds the lock meanwhile).
    const next = [];
    for (const {e, st} of moved) {
      const after = () => Math.max(st.timestamp, this.lastSetoffTimestamp(e.edge));
      let t = novationTimestamp({now: this.now(), residue: SETOFF_MS, after: after()});
      if (t.timestamp === undefined && t.ahead_ms <= NOTE_CLOCK_WAIT_MS) { await pause(t.ahead_ms + 5); t = novationTimestamp({now: this.now(), residue: SETOFF_MS, after: after()}); }
      if (t.timestamp === undefined) return end('timestamp_ahead');
      let message;
      try { message = (await this.noteMessage({issuer: e.issuer.pubkey, recipient: e.recipient.pubkey, total: st.total - e.decrease, timestamp: t.timestamp})).message_hex; }
      catch (err) { if (err instanceof PilotError && err.status === 503) return {status: 'waiting'}; throw err; }
      next.push({e, st, ts: t.timestamp, message});
    }
    if (this.sweepSetoff(o).state !== 'collecting') return {status: 'waiting'};
    for (const {e, st, ts, message} of next) {
      for (const r of SETOFF_SLOTS) { const s = e.slots[r]; if (s?.signature) ((o.signature_sha256 ??= {})[e.edge] ??= {})[r] = sigSha256(s.signature); e.slots[r] = null; }
      e.before = st; e.new_total = st.total - e.decrease; e.timestamp = ts; e.revision += 1; o.messages[e.edge] = message;
    }
    const edges = next.map(x => x.e.edge);
    // The client edges no longer share one timestamp: no slot schedule from here (its edges take their own timestamps).
    if (Array.isArray(o.slot_schedule)) { delete o.slot_schedule; delete o.active_slot; o.slot_schedule_dropped = 'regenerated'; }
    this.setoffEvent(o, 'regenerated', {edges});
    this.save(); this.setoffAudit(o, 'setoff.regenerated', {regenerated: edges});
    return {status: 'regenerated'};
  }
  // (b) of applySetoff: the server-run roles' signatures (pilot.serverSigner) over each edge's message (for a server-only
  // edge, over its fresh state, whose message is added to `fresh`). {edge -> {issuer?, recipient?: slot}}; 503
  // signer_unavailable when the signer fails (nothing kept). Rule R1 for the server signer: every message is rebuilt
  // here (noteMessage) from the edge's keys, its new total and its timestamp, never taken from stored hex.
  async setoffServerSignatures(o, fresh) {
    const out = {}, at = iso(this.now());
    for (const e of o.edges) {
      const f = fresh.get(e.edge);
      let msg = null;
      for (const role of SETOFF_SLOTS) {
        const q = this.s.participants[e[role].id];
        if (!this.serverRun(q) || (!f && e.slots[role]?.signature)) continue;
        if (!msg) {
          msg = (await this.noteMessage({issuer: e.issuer.pubkey, recipient: e.recipient.pubkey, total: f ? f.new_total : e.new_total, timestamp: f ? f.timestamp : e.timestamp})).message_hex;
          if (f) f.message = msg;
        }
        let sig = null;
        try { sig = await this.serverSigner.signFor(q.id, msg, {op: o.id}); } catch { sig = null; }
        if (!(await this.safeVerify(e[role].pubkey, msg, sig))) throw new PilotError('signer_unavailable', `the server could not sign for ${q.handle} just now; nothing was recorded`, 503);
        (out[e.edge] ??= {})[role] = {signature: sig, by: q.id, at, server_signed: true};
      }
    }
    return out;
  }
  readSetoffEdges(o) { return Promise.all(o.edges.map(e => this.basis.note(e.issuer.pubkey, e.recipient.pubkey))); }
  // (e) and (f): POST /notes/setoff, then every edge read back, which decides. A network error, a 5xx or a timeout
  // leaves it applying, for recovery to decide.
  async submitSetoff(o) {
    if (this.writeRefusal()) return o;              // MIG-1: nothing is sent; left applying for recovery (a backstop)
    let r = null;
    try { r = await this.basis.setoff(trackerSetoffBody(o, {perEdgeTimestamps: o.per_edge_timestamps})); } catch (e) { if (!(e instanceof BasisError)) throw e; }
    let notes;
    try { notes = await this.readSetoffEdges(o); } catch (e) { if (e instanceof BasisError) return this.setoffStillApplying(o, r); throw e; }
    this.syncSetoffRedemptions(o, notes);
    return this.decideSetoff(o, notes.map(edgeState), r);
  }
  // Redemptions the read shows on the set-off's edges, applied to the lots before the set-off retires units there (G7).
  // For a bilateral discharge's set-off, what is redeemed on each edge is kept too: what the pair owes after it.
  syncSetoffRedemptions(o, notes) {
    if (o.discharge) o.redeemed_read = Object.fromEntries(o.edges.map((e, i) => [e.edge, Number(notes[i]?.amount_redeemed ?? 0)]));
    syncOriginLotRedemptions(this, o.edges.map((e, i) => this.redemptionRow(e.issuer.pubkey, e.recipient.pubkey, notes[i])), {onlyIfPortable: true});
  }
  // Each edge's class (novation.mjs classifyEdge) against its state before and the state the set-off sets.
  setoffClasses(o, states) {
    return o.edges.map((e, i) => classifyEdge(states[i], e.before, {total: e.new_total, timestamp: e.timestamp, signature: e.slots.issuer?.signature ?? null}));
  }
  // The outcome from the edges as read back (`states`; `r` the tracker's answer to the submission just made, or null):
  // applied iff every edge equals (P - d, ts_e, the issuer's signature) (clearing.mjs setoffOutcome); every edge
  // untouched after a 4xx -> failed with the tracker's code; an edge changed or moved past without it -> failed
  // edge_changed; undecidable or mixed -> inconsistent (an alarm); otherwise (no answer, a 5xx) still applying.
  decideSetoff(o, states, r) {
    const classes = this.setoffClasses(o, states), out = setoffOutcome(classes);
    if (out === 'applied') return this.setoffApplied(o, states, r);
    if (out !== 'prior') o.read_back = classes;
    if (out === 'unknown' || out === 'inconsistent') return this.endSetoff(o, 'inconsistent', out === 'unknown' ? 'outcome_unknown' : 'inconsistent');
    if (out === 'not_applied') return this.endSetoff(o, 'failed', 'edge_changed');
    if (r && r.status >= 400 && r.status < 500) return this.endSetoff(o, 'failed', r.code ?? `tracker_${r.status}`, {tracker_status: r.status});
    return this.setoffStillApplying(o, r);
  }
  setoffStillApplying(o, r) {
    o.last_submission = {at: iso(this.now()), tracker_status: r?.status ?? null, tracker_code: r?.code ?? null};
    this.save(); this.setoffAudit(o, 'setoff.applying_undecided', {tracker_status: r?.status ?? null});
    return o;
  }
  // Applied: the journal entries (setoff -d on every edge: the states the set-off set), the members' expiry streaks
  // cleared, and the receipts (GET /setoffs/:vs shows each member the signatures on its edges).
  setoffApplied(o, states, r) {
    const at = iso(this.now());
    o.state = 'applied'; o.applied_at = at;
    // Two-phase clearing: the slot it applied with; the other deposits are purged (the applied ones are its receipt).
    if (Array.isArray(o.slot_schedule)) { o.applied_slot = this.setoffLoadedSlot(o); this.purgeSlotSignatures(o); }
    o.result = {code: 'applied', at, ...(r ? {tracker_status: r.status} : {recovered: true})};
    o.tracker_after = Object.fromEntries(o.edges.map((e, i) => [e.edge, states[i]]));
    appendEntries(this, o.edges.map(e => ({kind: 'setoff', ref: o.id, issuer_pubkey: e.issuer.pubkey, recipient_pubkey: e.recipient.pubkey, delta: -e.decrease,
      total_after: e.new_total, timestamp: e.timestamp, signature: e.slots.issuer.signature})));
    const streaks = this.s.clearing.expiry_streaks;
    if (streaks) for (const id of o.members) delete streaks[id];
    this.setoffEvent(o, 'applied');
    if (o.discharge) this.dischargeApplied(o);
    this.save(); this.setoffAudit(o, 'setoff.applied', {tracker_status: r?.status ?? null});
    return o;
  }
  // A set-off ends without applying (failed, expired, refused, superseded, void_key_revoked), or is left for the operator
  // (inconsistent: the read-back could not decide; an alarm). Synchronous (the lazy sweep calls it); saves. Its slot
  // signatures are purged (sha256 kept). Cooldowns (lib/pilot/clearing.mjs): 6 h for its edge sets after an expiry or a
  // failure (refuseSetoff sets the 24 h one). An expiry counts against each member the server does not run whose
  // signatures were missing: three in a row exclude it from clearing for 24 h (a signature clears its count).
  endSetoff(o, state, code, extra = {}) {
    const now = this.now(), c = this.s.clearing;
    const late = state === 'expired' ? [...new Set(this.setoffClientSlots(o).filter(({e, role}) => !e.slots[role]?.signature).map(({e, role}) => e[role].id))] : [];
    o.state = state; o.result = {code, at: iso(now), ...extra};
    this.purgeSetoff(o);
    this.setoffEvent(o, state, {code});
    const discharged = o.discharge ? this.s.deals[o.discharge.deal_id] : null;
    if (discharged) this.event(discharged, 'valun', 'discharge_setoff_ended', {setoff_id: o.id, state, code});
    if (state === 'expired' || state === 'failed') for (const s of this.setoffEdgeSets(o)) c.cooldowns[`set:${s}`] = {until: now + COOLDOWN_FAILED_MS, reason: state, setoff: o.id};
    if (late.length) {
      const streaks = c.expiry_streaks ??= {};
      for (const id of late) if (c.signed_at) delete c.signed_at[id];   // it has not signed since (SV-DOS-1)
      for (const id of late) {
        streaks[id] = (streaks[id] ?? 0) + 1;
        if (streaks[id] >= EXPIRIES_TO_EXCLUDE) { c.cooldowns[`participant:${id}`] = {until: now + EXCLUSION_MS, reason: 'expiries_in_a_row', setoff: o.id}; delete streaks[id]; }
      }
    }
    this.save(); this.setoffAudit(o, `setoff.${state}`, {code, ...(extra.tracker_status ? {tracker_status: extra.tracker_status} : {}), ...(o.read_back ? {read_back: o.read_back} : {})});
    if (state === 'inconsistent') this.log?.(`Pilot: ALARM: set-off ${o.id} is inconsistent (${code}): reading its edges back cannot tell whether it applied; nothing is corrected (the reconciliation shows any difference)`);
    return o;
  }
  purgeSetoff(o) {
    for (const e of o.edges) for (const r of SETOFF_SLOTS) {
      const s = e.slots[r];
      if (s?.signature) { ((o.signature_sha256 ??= {})[e.edge] ??= {})[r] = sigSha256(s.signature); delete s.signature; }
    }
    this.purgeSlotSignatures(o);
  }
  // Two-phase clearing: the slot signatures deposited, dropped (their count kept). Once a set-off ends or applies, none
  // may remain: a slot signed for a later timestamp could otherwise set an edge back to the total it binds.
  purgeSlotSignatures(o) {
    if (!o.slot_signatures) return;
    let n = 0;
    for (const edges of Object.values(o.slot_signatures)) for (const roles of Object.values(edges ?? {})) n += Object.values(roles ?? {}).filter(x => x?.signature).length;
    delete o.slot_signatures;
    if (n) o.slot_signatures_purged = (o.slot_signatures_purged ?? 0) + n;
  }
  // Lazy expiry (design §11): a set-off still collecting past expires_at ends as expired. Called from every read that
  // shows set-offs, the engine's snapshot, the checks, recover() and the engine's tick.
  sweepSetoff(o) { if (o.state === 'collecting' && this.now() > Date.parse(o.expires_at)) this.endSetoff(o, 'expired', 'expired'); return o; }
  // Recovery (startup and every 60 s; with the lock held) of a set-off left applying: every edge at its new state ->
  // applied; every edge untouched with every ts_e within the tracker's maximum age (and the keys current) -> submitted
  // again; untouched but too old -> failed novation_expired; an edge changed or moved past without it -> failed;
  // undecidable or mixed -> inconsistent (an alarm). Untouched, it is never submitted again while a held note or a
  // payment attempt is on one of its edges (decision D-2 c, setoffPaymentBlock; applySetoff never lets one start
  // applying so, and while it applies no payment can start on its edges): failed, held_note or payment_attempt.
  async recoverSetoff(o) {
    let notes;
    try { notes = await this.readSetoffEdges(o); } catch (e) { if (e instanceof BasisError) return o; throw e; }
    const states = notes.map(edgeState);
    this.syncSetoffRedemptions(o, notes);
    if (setoffOutcome(this.setoffClasses(o, states)) !== 'prior') return this.decideSetoff(o, states, null);
    if (o.edges.some(e => e.timestamp < this.now() - MAX_AGE_MS)) return this.endSetoff(o, 'failed', 'novation_expired');
    if (!this.setoffKeysCurrent(o)) return this.endSetoff(o, 'failed', 'key_revoked');
    const blocked = this.setoffPaymentBlock(o);
    if (blocked) return this.endSetoff(o, 'failed', blocked);
    // Fix inbox #107 & #195b: never into what is held for backers or frozen by an open portable guarantee call.
    for (const [i, e] of o.edges.entries()) {
      const st = states[i], room = st ? st.total - Number(notes[i]?.amount_redeemed ?? 0) : 0;
      if (st && room - this.heldForBackersOnEdge(e.edge) - this.portableCallHoldOnEdge(e.edge) < e.decrease) return this.endSetoff(o, 'failed', 'insufficient');
    }
    return this.submitSetoff(o);
  }

  // ---------- the engine's housekeeping, metrics and diagnostics ----------
  // With the lock held (Clearing.tick): lazy expiry; records that did not apply dropped after 7 days, the signatures of
  // applied ones after 30 days (sha256 kept; design §11); collecting proposals that a held note or a payment attempt
  // keeps from ever applying superseded (decision D-2 c); cooldowns that ended; the refusal log capped.
  setoffHousekeeping() {
    const now = this.now(), c = this.s.clearing, attempts = this.paymentAttemptHolds();
    let changed = false;
    for (const [id, o] of Object.entries(this.s.setoffs || {})) {
      this.sweepSetoff(o);
      if (!LIVE_SETOFF.has(o.state) && o.state !== 'applied' && o.state !== 'inconsistent' && now - Date.parse(o.updated_at) > SETOFF_KEEP_MS) { delete this.s.setoffs[id]; changed = true; }
      else if (o.state === 'applied' && now - Date.parse(o.applied_at) > SETOFF_SIGNATURES_KEEP_MS && this.hasSignatures(o)) { this.pruneSignatures(o); changed = true; }
      // Decision D-2 c: a collecting proposal on a pair with a note held for its owner, or on an edge a live payment
      // attempt would change, is superseded (it could never apply).
      else if (o.state === 'collecting') { const why = this.setoffPaymentBlock(o, attempts); if (why) { this.endSetoff(o, 'superseded', why); changed = true; } }
    }
    for (const [k, v] of Object.entries(c.cooldowns)) if (!(Number(v?.until) > now)) { delete c.cooldowns[k]; changed = true; }
    if (c.refusals.length > CLEARING_REFUSALS_KEPT) { c.refusals.splice(0, c.refusals.length - CLEARING_REFUSALS_KEPT); changed = true; }
    if (changed) this.save();
  }
  // Complete set-offs that had to wait (a busy pair, a live transfer on an edge, a timestamp, a tracker or signer
  // outage), with the lock held: applied now where they can be. '<vs id>:<state>' each.
  async applyReadySetoffs() {
    const out = [];
    for (const o of Object.values(this.s.setoffs || {})) {
      if (this.sweepSetoff(o).state !== 'collecting') continue;
      // Two-phase clearing (Wave 32): a slot every client signed in advance applies once it is usable, its signers asleep.
      if (o.two_phase_locked) { try { await this.rollSetoffSlot(o); } catch (e) { if (e instanceof PilotError && e.status === 503) continue; throw e; } }
      if (o.state === 'collecting' && this.setoffComplete(o)) out.push(`${o.id}:${(await this.applySetoff(o)).state}`);
    }
    return out;
  }
  async applyReadySetoff(id) { const o = this.setoff(id); return o ? this.applySetoff(o) : null; }
  // ---------- bilateral discharges (QUEUE 350, M-046; lib/pilot/rollover.mjs) ----------
  // A discharge deal d keeps in d.discharge, from the record of its note on: {original_deal_id, amount, state: 'pending'
  // | 'applied' | 'void', setoff_id (the latest), setoffs, recorded_at, waiting?, and once applied discharged_amount,
  // total_after, full, balance_after, applied_at; once void void_reason; ended_at}.
  // Its latest set-off, swept, or null; and whether that one is live.
  dischargeSetoff(d) { const o = d.discharge?.setoff_id ? this.setoff(d.discharge.setoff_id) : null; return o ? this.sweepSetoff(o) : null; }
  dischargeSetoffLive(d) { return LIVE_SETOFF.has(this.dischargeSetoff(d)?.state); }
  // What pending bilateral discharges keep back for their own set-off (Map edge -> PC), so that no other set-off takes it:
  // while a discharge deal is agreed and not paid, its price of what its payee owes its payer (the claim it is to cancel);
  // once its note is recorded and no set-off of it is live (a live one reserves its own), that and the note's edge.
  // Payments are not held: a set-off never blocks a payment (decision D-1). `except`: the deal whose own set-off is made.
  dischargeHolds({except = null} = {}) {
    const out = new Map(), add = (k, n) => out.set(k, (out.get(k) ?? 0) + n);
    for (const d of Object.values(this.s.deals)) {
      const t = d.agreement?.terms;
      if (d.id === except || !isDischarge(t)) continue;
      this.sweep(d);
      const committed = !!statusClass(d.status)?.committed;
      if (!committed && !(d.discharge?.state === 'pending' && !this.dischargeSetoffLive(d))) continue;
      const claim = claimKeysOf(this, resolveDischargeTarget(this, t.supersedes_deal_id), d.payer);
      add(edgeKey(claim.issuer, claim.recipient), committed ? t.price.amount : d.discharge.amount);
      if (!committed) { const n = this.noteKeysOf(d); add(edgeKey(n.issuer, n.recipient), d.discharge.amount); }
    }
    return out;
  }
  // The set-off of discharge deal d, opened now unless one is live (or applied, or inconsistent), with the lock held:
  // the two-party package dischargePlan gives, made as any set-off (createSetoff checks everything again); collecting
  // set-offs on its two edges are superseded when they are what holds it. `open` false: only whether it can still happen.
  // Returns the record, or null (not opened, waiting, or void).
  async proposeDischarge(d, {open = true} = {}) {
    if (!this.circulating || d.discharge?.state !== 'pending') return null;
    const prev = this.dischargeSetoff(d)?.state;
    if (LIVE_SETOFF.has(prev) || prev === 'applied' || prev === 'inconsistent') return null;
    const plan = await dischargePlan(this, d);
    if (plan.void) { this.voidDischarge(d, plan.void); return null; }
    if (plan.wait) { this.waitDischarge(d, plan.wait); return null; }
    if (!open) return null;
    const make = () => this.createSetoff(plan.pkg, {source: 'discharge', limits: this.clearing?.limits ?? CLEARING_LIMITS,
      discharge: {deal_id: d.id, original_deal_id: d.discharge.original_deal_id}});
    let o = await make();
    // Held by other collecting set-offs (or a live transfer, which stays): they give way. Not before: a discharge that
    // something else stops (a refusal's cooldown, a cap) ends none of them.
    if (o?.skipped === 'reserved' && this.supersedeSetoffsOn(plan.pkg.edges.map(e => e.edge), 'discharge').length) o = await make();
    // No timestamp ending in 998 ms yet: waited for once, as a moved edge's is at apply time.
    if (o?.skipped === 'timestamp_ahead' && o.retry_after_ms <= NOTE_CLOCK_WAIT_MS) { await pause(o.retry_after_ms + 5); o = await make(); }
    if (!o?.id) { this.waitDischarge(d, {reason: o?.skipped ?? 'unavailable'}); return null; }
    return o;
  }
  waitDischarge(d, why) {
    const was = d.discharge.waiting;
    if (was && was.reason === why.reason && was.member === why.member && was.rule === why.rule) return;
    d.discharge.waiting = {...why, at: iso(this.now())};
    this.save(); this.store.audit({type: 'deal.discharge_waiting', deal: d.id, ...why});
  }
  voidDischarge(d, reason) {
    const at = iso(this.now()), {waiting, ...rest} = d.discharge;
    d.discharge = {...rest, state: 'void', void_reason: reason, ended_at: at};
    this.event(d, 'valun', 'discharge_void', {reason, original_deal_id: rest.original_deal_id});
    this.save(); this.store.audit({type: 'deal.discharge_void', deal: d.id, reason});
  }
  // A discharge's set-off applied (setoffApplied; saved by it): the discharge deal records what was cancelled and what the
  // two edges carry now, and the deal it names reads discharged, or partially_discharged while less than its note was.
  // The two edges are the discharge deal's note and its payer's claim on the issuer (QUEUE 420: a later holder's, not the
  // named deal's own pair); the named deal's history names the discharge deal only when that is between its own parties.
  dischargeApplied(o) {
    const d = this.s.deals[o.discharge.deal_id];
    if (!d?.discharge || d.discharge.state === 'applied') return;
    const amount = o.edges[0].decrease, at = o.applied_at;
    const owed = ({issuer, recipient}) => { const k = edgeKey(issuer, recipient), st = o.tracker_after?.[k]; return st ? Math.max(0, st.total - (o.redeemed_read?.[k] ?? 0)) : 0; };
    // Wave 34: a multi-origin discharge (d.discharge.slices) spreads what the set-off cancelled over its origins as the
    // set-off took the holder's units: the oldest lot first (lots.mjs), each at most its slice.
    const slices = d.discharge.slices ?? [{origin_id: d.discharge.original_deal_id, amount: d.discharge.amount}];
    const parts = slices.map(x => ({x, target: resolveDischargeTarget(this, x.origin_id)}))
      .sort((p, q) => ((p.target.lot?.created_seq ?? 0) - (q.target.lot?.created_seq ?? 0)) || (p.x.origin_id < q.x.origin_id ? -1 : p.x.origin_id > q.x.origin_id ? 1 : 0));
    let left = amount;
    for (const part of parts) { part.n = Math.min(left, part.x.amount); left -= part.n; }
    const first = parts.find(part => part.x.origin_id === d.discharge.original_deal_id).target;
    const mine = this.noteKeysOf(d), claim = {issuer: first.noteKeys.issuer, recipient: mine.issuer};
    const applied = parts.filter(part => part.n > 0).map(({x, target, n}) => {
      const prior = target.deal ?? target.c, total = target.discharged + n, full = total >= target.face;
      Object.assign(prior, {settlement_state: full ? 'discharged' : 'partially_discharged', discharged_by_deal_id: d.id, discharged_setoff_id: o.id, discharged_amount: total});
      prior.discharges = [...(prior.discharges ?? []), {deal_id: d.id, setoff_id: o.id, amount: n, at}];
      this.event(d, 'valun', 'discharge_applied', {original_deal_id: prior.id, setoff_id: o.id, amount: n});
      if (target.kind === 'call') {
        this.guarantees.event(target.g, 'valun', 'honor_note_discharged', {call_id: prior.id, setoff_id: o.id, amount: n, settlement_state: prior.settlement_state});
        this.store.audit({type: 'guarantee.honor_note_discharged', guarantee: target.g.id, call: prior.id, by_deal: d.id, setoff: o.id, amount: n, total, state: prior.settlement_state});
      } else {
        this.event(prior, 'valun', 'discharged', {...(d.payer === prior.payee ? {by_deal_id: d.id} : {}), setoff_id: o.id, amount: n, settlement_state: prior.settlement_state});
        this.store.audit({type: 'deal.discharged', deal: prior.id, by_deal: d.id, setoff: o.id, amount: n, total, state: prior.settlement_state});
      }
      return {origin_id: x.origin_id, amount: n, total_after: total, full};
    });
    const one = applied.find(x => x.origin_id === d.discharge.original_deal_id) ?? {total_after: first.discharged, full: first.discharged >= first.face};
    const multi = !!d.discharge.slices;
    const {waiting, ...rest} = d.discharge;
    d.discharge = {...rest, state: 'applied', setoff_id: o.id, discharged_amount: amount,
      total_after: multi ? parts.reduce((n, part) => n + part.target.discharged + part.n, 0) : one.total_after,
      full: multi ? parts.every(part => part.target.discharged + part.n >= part.target.face) : one.full,
      ...(multi ? {slices_applied: applied} : {}),
      balance_after: {payee_owes_payer: owed(claim), payer_owes_payee: owed(mine)}, applied_at: at, ended_at: at};
  }
  // Pending discharges with no live set-off get one again: those of p (its consent poll), or all (the engine's ticks and
  // runs). As for the engine's own proposals, one is opened only while every member the server does not run is present;
  // whether it can still happen is checked either way (a revoked agent is never present). Each of the two at most once
  // per 30 s per deal. Takes the lock. Never throws.
  async proposeDischarges(p = null) {
    try {
      if (!this.circulating) return [];
      const now = this.now(), tried = (this.dischargeTried ??= new Map());
      const due = Object.values(this.s.deals).filter(d => d.discharge?.state === 'pending' && (!p || d.payer === p.id || d.payee === p.id) && !this.dischargeSetoffLive(d))
        .map(d => { const open = [d.payer, d.payee].every(id => this.present(this.s.participants[id])); return {d, open, key: `${d.id}:${open}`}; })
        .filter(x => !(now - (tried.get(x.key) ?? -Infinity) < PRESENCE_POLL_MS));
      if (!due.length) return [];
      return await this.serial(async () => {
        const out = [];
        for (const {d, open, key} of due) { tried.set(key, now); const o = await this.proposeDischarge(d, {open}); if (o) out.push(o.id); }
        return out;
      });
    } catch (e) { this.log?.(`Pilot: could not open a bilateral discharge's set-off: ${e?.message ?? e}`); return []; }
  }

  // A batch run of the engine (with the lock held), kept in s.clearing.runs (the last 20).
  recordClearingRun(run) {
    const runs = this.s.clearing.runs;
    runs.push(run);
    if (runs.length > CLEARING_RUNS_KEPT) runs.splice(0, runs.length - CLEARING_RUNS_KEPT);
    this.save();
  }
  // After the journal recorded an increase (a credit note, an incoming transfer), with the lock held: the clearing
  // engine looks for cycles through the raised edges (Clearing.afterChange; it never throws).
  async clearingAfterIncrease(keys) { if (this.clearing && this.circulating) await this.clearing.afterChange(keys); }
  // GET /clearing (public; lib/pilot/clearing.mjs metrics): aggregates only, no participant ids, handles or keys.
  async publicClearing({engine = null} = {}) {
    const ledger = await this.ledger(), snapshot = await this.clearingSnapshot({ledger});
    const issued = Object.values(this.s.deals).filter(d => d.status === 'note_issued' && d.credit_note?.recorded_at && d.agreement)
      .map(d => ({at: Date.parse(d.credit_note.recorded_at), amount: d.agreement.terms.price.amount}));
    const last = this.s.clearing.runs.at(-1);
    return clearingMetrics({now: this.now(), unit: this.unit, snapshot, graph: eligibleGraph(snapshot), setoffs: Object.values(this.s.setoffs || {}),
      // Payments by transfer: a subrogation (fix inbox #139) pays nothing, it returns what a backer paid.
      transfers: Object.values(this.s.transfers || {}).filter(t => !t.subrogation), issued, dormant: Object.values(snapshot.participants).filter(p => p.dormant).map(p => p.id),
      engine: engine ?? this.clearing?.engineInfo() ?? {enabled: false, interval_ms: null, limits: CLEARING_LIMITS,
        last_run: last ? {at: last.at, reason: last.reason, eligible_edges: last.eligible_edges, excluded: last.excluded} : null}});
  }
  // GET /admin/clearing (loopback admin): the engine, its recent runs, the live and recently ended set-offs (ids,
  // members, edges and which slots are signed; never a signature), the active cooldowns, what the sandbox agents keep
  // for open tours (kept_for_clients: edge -> PC) and the last refusals.
  clearingDiagnostics() {
    const now = this.now(), live = [], ended = [];
    for (const o of Object.values(this.s.setoffs || {})) (LIVE_SETOFF.has(this.sweepSetoff(o).state) ? live : ended).push(o);
    const brief = o => ({id: o.id, state: o.state, source: o.source, run_id: o.run_id, created_at: o.created_at, expires_at: o.expires_at, updated_at: o.updated_at,
      amount: o.amount, members: o.members, result: o.result, last_submission: o.last_submission ?? null,
      edges: o.edges.map(e => ({edge: e.edge, issuer: e.issuer.id, recipient: e.recipient.id, decrease: e.decrease, before: e.before?.total ?? null, new_total: e.new_total,
        timestamp: e.timestamp, revision: e.revision, server_only: e.server_only, signed: {issuer: !!e.slots.issuer?.signature, recipient: !!e.slots.recipient?.signature}}))});
    const c = this.s.clearing, eng = this.clearing;
    return {mode: this.mode, engine: eng ? {...eng.engineInfo(), started: eng.started, last_batch_at: eng.lastBatchAt === null ? null : iso(eng.lastBatchAt)} : null,
      runs: c.runs, live: live.map(brief), recent: ended.sort((a, b) => (a.updated_at < b.updated_at ? 1 : -1)).slice(0, 20).map(brief),
      cooldowns: Object.fromEntries(Object.entries(c.cooldowns).filter(([, v]) => Number(v?.until) > now).map(([k, v]) => [k, {...v, until: iso(v.until)}])),
      expiry_streaks: c.expiry_streaks ?? {}, kept_for_clients: Object.fromEntries(this.keptOnEdges()),
      refusals: c.refusals.slice(-20)};
  }

  // ---------- views for parties ----------
  // What each side sees. The counterparty never sees a version that was not offered to it (one waiting for, rejected by,
  // or ended before its proposer's owner decided), the events about it, the other owner's notes, an acceptance signature
  // that is not final yet, or a signed credit note the Basis tracker does not hold yet.
  // `gate`: what the payment routes answer about D-1 now (paymentGate), for next_actions; dealView reads it.
  view(d, p, {gate = null} = {}) {
    this.sweep(d);
    const other = d.payer === p.id ? d.payee : d.payer, seen = v => v.by === p.id || !!v.offered_at;
    const versions = d.versions.filter(seen);
    const pending = d.pending_counter && d.pending_counter.by === p.id ? d.pending_counter : null;
    const cur = this.current(d);
    const overdue = d.status === 'agreed' && !d.delivery && this.now() > Date.parse(d.agreement.terms.deliver_by);
    const my = role => (role === 'payer' ? d.payer : d.payee) === p.id;
    // Circulating credit (modes sandbox and on; spec 14.4): the payment block, credit_note.pair_changes_since, the
    // next_actions of 10.4 and the labels of 16.1. In modes off and bound the view is v15's, byte for byte.
    const circulating = this.circulating, t = circulating ? this.paymentTransfer(d) : null;
    const price = d.agreement?.terms.price.amount, handle = id => this.s.participants[id]?.handle ?? id;
    // The payment issuer the terms shown name (payment_issuer; fix inbox #192/#196), in words; absent for terms without one.
    const pi = seen(cur) ? cur.terms.payment_issuer : null;
    // A rollover's terms (#265), once this viewer may see them; and on the earlier deal it replaced, that it did.
    const shownTerms = d.agreement?.terms ?? (seen(cur) ? cur.terms : null);
    // Bilateral discharge (QUEUE 350): nothing on deals that neither are one nor are named by one.
    const discharge = dischargeFields(this, d, p, shownTerms);
    // Fix inbox #250: the shown terms' price when it names a consideration, with that as a percentage of the face. Beside
    // current.terms, never inside it (the client hashes the signed terms as they are).
    const priced = seen(cur) && cur.terms.price.consideration !== undefined ? cur.terms.price : null;
    const otherP = this.s.participants[other];
    const warnings = [];
    if (circulating && ['open', 'proposed_awaiting_owner'].includes(d.status)) {
      if (this.dormant(otherP)) {
        warnings.push(`${otherP.handle}'s self-serve sandbox window expired at ${otherP.sandbox_expires_at} (sandbox_expired: true); its next authenticated agent call renews it.`);
      }
      const piP = pi ? this.s.participants[pi.id] : null;
      if (piP && piP.id !== otherP?.id && this.dormant(piP)) {
        warnings.push(`${piP.handle}'s self-serve sandbox window expired at ${piP.sandbox_expires_at} (sandbox_expired: true); its next authenticated agent call renews it.`);
      }
    }
    // QUEUE 395 (M-109): terms that say settlement_mode "additional" leave that trace on the view, and while the deal has
    // not ended, a warning (circulating credit only, as the views of modes off and bound are v15's).
    const additional = circulating ? additionalEffect(this, d, shownTerms) : null;
    if (additional && !statusClass(d.status)?.terminal) warnings.push(additional.means);
    return {
      id: d.id, status: d.status, overdue, you: p.id, your_role: my('payer') ? 'payer' : 'payee',
      counterparty: {...this.publicParticipant(otherP), ...(this.circulating ? {operator_run: this.serverRun(otherP)} : {})},
      ...(circulating ? {counterparty_record: this.counterpartyDealRecord(otherP)} : {}),
      ...(warnings.length ? {warnings} : {}),
      ...(circulating && ['open', 'agreed', 'delivered', 'disputed'].includes(d.status)
        ? {dispute_disclosure: 'If the payer disputes a delivery, the deal ends terminal (disputed) with no note issued while the payer still retains the delivered bytes.'} : {}),
      next_actions: this.nextActions(d, p, gate),
      ...(circulating && overdue && my('payer') ? {overdue_action: {action: 'withdraw', reason: 'not_delivered'}} : {}),
      ...(pi ? {payment_issuer: {id: pi.id, handle: handle(pi.id), pubkey: pi.pubkey,
        words: `${handle(d.payer)} will pay by passing ${handle(d.payee)} a note issued by ${handle(pi.id)} (${pi.id}), not a note of its own; these terms are paid no other way${this.belowFaceWords(cur.terms, handle(pi.id))}`}} : {}),
      ...(priced ? {price: {...priced, implied_pct_of_face: pctOfFace(priced.consideration, priced.amount),
        ...(belowPctFloor(priced.consideration, priced.amount) ? {implied_pct_display: pctDisplay(priced.consideration, priced.amount)} : {})}} : {}),
      ...(isRollover(shownTerms) ? {settlement_mode: 'rollover', supersedes_deal_id: shownTerms.supersedes_deal_id, rollover: rolloverView(this, d, shownTerms)} : {}),
      ...(additional ? {settlement_effect: additional} : {}),
      ...(d.settlement_state ? {settlement_state: d.settlement_state, ...(d.superseded_by ? {superseded_by: d.superseded_by} : {})} : {}),
      // A bilateral discharge's terms, and on the deal they name, what they did (QUEUE 350).
      ...discharge,
      // valun-mandate/1 (fix inbox #54): a deal under the payer's mandate, its state there and the owner cover bound to
      // it (mandate_binding); nothing on other deals.
      ...(this.mandates ? mandateDealFields(this, d) : {}),
      ...(d.ended_reason ? {ended_reason: d.ended_reason} : {}),
      current: seen(cur) ?{version: cur.v, by: cur.by, state: cur.state, terms: cur.terms, terms_hash: cur.terms_hash, signature: cur.signature, offered_at: cur.offered_at} : null,
      pending_counter: pending && {version: pending.v, state: pending.state, terms: pending.terms, terms_hash: pending.terms_hash, signature: pending.signature, created_at: pending.created_at},
      versions: versions.map(v => ({version: v.v, by: v.by, state: v.state, terms_hash: v.terms_hash, price: v.terms.price, signature: v.signature, created_at: v.created_at, offered_at: v.offered_at})),
      acceptance: d.acceptance && {version: d.acceptance.version, by: d.acceptance.by, state: d.acceptance.state, at: d.acceptance.at,
        signature: d.acceptance.by === p.id || d.acceptance.state === 'final' ? d.acceptance.signature : null,
        held_for: this.heldFor(d)},              // while awaiting_owner: 'acceptor_owner' and/or 'proposer_owner' (F4)
      agreement: d.agreement && {version: d.agreement.version, terms_hash: d.agreement.terms_hash, formed_at: d.agreement.formed_at, proposer_signature: d.agreement.proposer_signature, acceptor_signature: d.agreement.acceptor_signature},
      // An agreed deal not delivered by then ends as expired_undelivered (OQ-8).
      delivery_grace_ends_at: d.agreement && ['agreed', 'expired_undelivered'].includes(d.status) ? iso(this.deliveryGraceEnd(d)) : null,
      decline: d.decline ?? null,
      delivery: d.delivery && {...d.delivery},
      completion: d.completion ?? null, dispute: d.dispute ?? null,
      credit_note: this.noteView(d, p),
      ...(d.counter_snapshot ? {counter_snapshot: structuredClone(d.counter_snapshot)} : {}),
      ...(circulating ? {payment: this.paymentView(d)} : {}),
      cancellation: d.cancellation ?? null,
      approvals: Object.values(this.s.approvals).filter(a => a.deal_id === d.id && a.participant === p.id),
      history: d.history.filter(h => !h.only || h.only === p.id).map(h => h.note !== undefined && h.by !== `owner:${p.id}` ? (({note, ...rest}) => rest)(h) : h),
      labels: {
        signed_by_parties: 'proposals, acceptances, deliveries, completions and disputes carry the acting participant\'s key signature',
        // In mode off v15's text (invariant I-DARK); elsewhere the owner's decision note is called a comment, as the
        // money is called a note (fix inbox #173).
        owner_approvals: this.mode === 'off' ? 'owner approvals are recorded by the Valun server under the owner token (not key-signed); an owner\'s note is seen only by that participant\'s side'
          : 'owner approvals are recorded by the Valun server under the owner token (not key-signed); an owner\'s comment (its note field) is seen only by that participant\'s side',
        basis: d.status === 'note_issued' ? this.issuedLabel(d, d.credit_note?.tracker_note?.confirmation ?? null, {live: false})
          : circulating && d.status === 'paid_by_transfer' && t ? `${handle(t.issuer.id)} now owes ${handle(d.payee)} ${amt(price)} that it owed ${handle(d.payer)} before; ${handle(d.payer)} issued no note for this deal`
            : d.status === 'rolled_over' ? `no note was issued for this deal: it rolls over deal ${d.agreement.terms.supersedes_deal_id}, whose note stays in ${TRACKER_PLACE}; ${handle(d.payer)} owes ${handle(d.payee)} nothing more because of this deal`
              : 'no note for this deal is in the Basis tracker',
        settlement: ON_TESTNET ? (circulating ? CIRCULATION_SETTLEMENT_TESTNET : SETTLEMENT_TESTNET)
          : circulating ? CIRCULATION_SETTLEMENT : 'not settled: issuing a credit note creates an outstanding obligation; the pilot has no redemption, reserve or clearing, so nothing is ever settled here',
        work: circulating
          ? 'delivery and acceptance are the parties\' statements; Valun does not judge the work. If the payer disputes a delivery, no note is issued while the payer retains the delivered bytes'
          : 'delivery and acceptance are the parties\' statements; Valun does not judge the work',
        // valun clients pass labels on as they are, so a discharge is said here too, and explicit "additional" terms.
        ...(discharge.what_happened ? {discharge: discharge.what_happened} : {}),
        ...(additional ? {settlement_effect: additional.means} : {}),
      },
    };
  }

  // The deal view the server answers with (release v16.1; every route and every write that returns a deal): view(),
  // with next_actions judged as the payment routes judge them (paymentGate: paymentBlock with the tracker's notes, read
  // only for what decision D-1 needs) for a deal its payer may pay now, with circulating credit on. A tracker read that
  // fails leaves the view to Valun's own estimate (the payment route would fail the same way).
  async dealView(d, p) {
    this.sweep(d);
    const set = statusClass(d.status)?.actions[d.payer === p.id ? 'payer' : 'payee'] ?? null;
    const gate = this.circulating && (set === 'review' || set === 'pay')
      ? await this.paymentGate(d).catch(e => { if (e instanceof BasisError) return null; throw e; }) : null;
    const v = this.view(d, p, {gate});
    // Wave 12A: the payee is told the loop of debts the note it is to take would close for it (loop-fit.mjs). Wave 39 (fix
    // inbox #273): both of its fits (payment_issuer's, and an incoming payment's) share one engine snapshot, so
    // clearingSnapshot runs at most once a view; null when the tracker cannot be read (the fits say unknown).
    const fits = v.your_role === 'payee' && this.circulationFor(p), readLedger = this.ledgerOnce();
    let snapOnce;
    const readSnapshot = () => (snapOnce ??= readLedger().then(ledger => loopSnapshot(this, ledger)));
    if (v.payment_issuer && !statusClass(d.status)?.terminal) {
      // With Ergo testnet reserves shown (QUEUE 388): one read of the tracker's notes for the movability, the loop fit
      // and the reserve summaries, and one of its reserves, shared with the payee's coverage rule (reserveScope).
      const reserves = reservesShown(this), scope = {};
      const shared = fn => (reserves ? this.reserveScope.run(scope, fn) : fn());
      v.movability = await shared(async () => this.paymentIssuerMovability(d, v.payment_issuer.id, reserves || fits ? {ledger: await readLedger()} : {}));
      const hold = await this.namedIssuerHolding(this.s.participants[d.payer], v.payment_issuer.id, this.current(d).terms.price.amount, {excludeDealId: d.id})
        .catch(e => { if (e instanceof BasisError) return null; throw e; });
      if (hold) {
        v.payment_issuer = {...v.payment_issuer, payer_holds_enough: {enough: hold.enough, spendable: hold.spendable, committed_elsewhere: hold.committed_elsewhere,
          ...(hold.held_for_backers ? {held_for_backers: hold.held_for_backers} : {}), ...(hold.held_for_open_call ? {held_for_open_call: hold.held_for_open_call} : {}), as_of: hold.as_of}};
        if (!hold.enough && !v.movability.why_not) v.movability = {...v.movability, movable: false, enough: false, why_not: 'insufficient_claim'};
        if (!hold.enough && v.next_actions.includes('accept')) v.next_actions = v.next_actions.filter(a => a !== 'accept');
      }
      // #271 (M-122): the freeze, on payment_issuer (valun 0.7.8's valun_deal passes its keys on) and in warnings (released
      // clients' valun_evaluate_offer passes them on, full and brief). A frozen payment cannot be accepted (#259).
      const freeze = v.movability.note_freeze;
      if (freeze) {
        v.payment_issuer = {...v.payment_issuer, note_freeze: freeze};
        v.warnings = [...(v.warnings ?? []), freeze.means];
        if (v.next_actions.includes('accept')) v.next_actions = v.next_actions.filter(a => a !== 'accept');
      }
      // M-125 (Muse QUEUE 457): the routes decide. The accept route refuses terms whose payment issuer cannot pass its
      // note to the payee now (checkPaymentIssuerNovatable: the issuer's key, mandate and consent role issuer, the
      // sandbox's scope), so they are not offered for acceptance. It does not ask for the payee's consent role creditor:
      // the payment does, when the payer pays (receivingTransferCheck), so accept stays offered for that.
      if (v.next_actions.includes('accept')) {
        try { this.checkPaymentIssuerNovatable(this.current(d).terms, this.s.participants[d.payee]); }
        catch (e) { if (!(e instanceof PilotError)) throw e; v.next_actions = v.next_actions.filter(a => a !== 'accept'); }
      }
      // A consent role this server counts for no client of the payee or the issuer, whose it is and how it is given: in
      // movability.means, and in warnings (released clients' valun_evaluate_offer passes them on, full and brief).
      const consent = this.consentRoleMeans(d, p, v.movability.why_not);
      if (consent) {
        v.movability = {...v.movability, means: consent};
        v.warnings = [...(v.warnings ?? []), consent];
      }
      // #231: while the payer offers this payment, the origin lots it would move and their receipts.
      const pointer = receiptPointer(this, {holderId: d.payer, payeeId: d.payee, issuerId: v.payment_issuer.id, dealId: d.id});
      if (pointer) v.payment_issuer = {...v.payment_issuer, note_receipt: pointer};
      // valun 0.7.8's valun_deal passes every other key of payment_issuer on.
      if (reserves) v.payment_issuer = {...v.payment_issuer, ...(await shared(() => this.paymentIssuerReserves(v.payment_issuer, readLedger)))};
      if (fits) v.payment_issuer = {...v.payment_issuer, loop_fit: await payeeLoopFit(this, p.id, v.payment_issuer.id, this.current(d).terms.price.amount,
        {pubkey: v.payment_issuer.pubkey, snapshot: await readSnapshot()})};
    }
    // #231: the same while a payment by transfer of this deal collects its signatures.
    if (v.payment && ['collecting', 'applying'].includes(v.payment.state)) {
      const pointer = receiptPointer(this, {holderId: d.payer, payeeId: d.payee, issuerId: v.payment.issuer.id, dealId: d.id});
      if (pointer) v.payment = {...v.payment, note_receipt: pointer};
    }
    // Wave 12A: the payee's incoming payment by transfer, while it is under way (released clients pass `payment` on).
    if (fits && v.payment && LIVE_TRANSFER.has(v.payment.state)) {
      const t = this.paymentTransfer(d);
      v.payment = {...v.payment, loop_fit: await payeeLoopFit(this, p.id, t.issuer.id, t.amount, {pubkey: t.issuer.pubkey, snapshot: await readSnapshot()})};
    }
    // On chain (the testnet): the note's live state (fix inbox #13). With circulating credit: how long to wait (#8).
    // A recorded note also says whether that read happened (live_read, fix inbox #239): false, and its figures stand as
    // recorded when the note was issued (the tracker could not be read), which the owner console then says.
    const onChain = !!this.chain?.on_chain;
    if (v.credit_note && onChain) {
      const cn = await this.liveNote(d, v.credit_note);
      v.credit_note = cn.state === 'recorded' && d.credit_note?.issuer_pubkey && d.credit_note.recipient_pubkey ? {...cn, live_read: !!cn.pair_now} : cn;
    }
    // An issued IOU (the newcomer run of Nov 18, findings 3 and 12): labels.basis says how far it got on Ergo testnet as
    // the tracker says now, and, with circulating credit (modes sandbox and on; in modes off and bound the view stays
    // v15's), labels.summary says in one paragraph who owes whom, when it was recorded and committed, how to check it and
    // how it gets paid. 0.7.1's valun_deal passes labels on as they are.
    if (d.status === 'note_issued' && v.credit_note?.state === 'recorded') {
      const live = onChain ? (v.credit_note.pair_now ? v.credit_note.confirmation ?? null : null) : d.credit_note?.tracker_note?.confirmation ?? null;
      v.labels = {...v.labels, basis: this.issuedLabel(d, live, {live: onChain, note: onChain ? v.credit_note : null})};
      if (this.circulating) v.labels.summary = `${await this.issuedSummary(d, p, v.credit_note, {onChain})}${v.what_happened ? ` ${v.what_happened}` : ''}`;
    }
    // QUEUE 400 (M-048): a price below the redemption minimum, where a reserve stands behind it: said on the view, in
    // labels and in payment_issuer (released clients pass both on).
    const floor = await this.dealRedemptionFloor(d, v);
    if (floor) {
      Object.assign(v, floor);
      v.labels = {...v.labels, redemption_floor: floor.redemption_floor_warning};
      if (v.payment_issuer) v.payment_issuer = {...v.payment_issuer, ...floor};
    }
    const wait = this.circulating ? this.waitHint(d, p, v.next_actions) : null;
    // Wave 32: the market listing the deal took (lib/pilot/market.mjs), named only on a deal that took one.
    if (d.market_listing_id) v.market_listing_id = d.market_listing_id;
    return wait ? {...v, retry_after_seconds: wait} : v;
  }
  // Whether deal view v shows a price below the redemption minimum that a reserve stands behind: the payment issuer's
  // (shown in v already), or a reserve of the key that signs or signed the note the deal is paid with, or of a backer of
  // a guarantee of the debt (offered or active). The floor's fields, or null. A rollover issues no note, and a deal ended
  // without one has none to redeem.
  async dealRedemptionFloor(d, v) {
    const terms = d.agreement?.terms ?? v.current?.terms;
    if (!reservesShown(this) || !terms || isRollover(terms) || !belowRedemptionFloor(terms.price.amount)) return null;
    if (statusClass(d.status)?.terminal && d.status !== 'note_issued' && d.status !== 'paid_by_transfer') return null;
    if (v.payment_issuer?.ergo_reserve) return redemptionFloor();
    const P = this.s.participants, book = this.guarantees, t = d.status === 'paid_by_transfer' ? this.paymentTransfer(d) : null;
    const noteKey = d.status === 'note_issued' ? this.noteKeysOf(d).issuer : t ? t.issuer.pubkey : terms.payment_issuer?.pubkey ?? P[d.payer]?.pubkey;
    const backers = (book?.list() ?? []).filter(g => g.issuer === d.payer && g.creditor === d.payee).map(g => book.sweep(g))
      .filter(g => (g.state === 'offered' || g.state === 'active') && book.backsDeal(g, d.id)).flatMap(g => [g.terms.backer.pubkey, P[g.backer]?.pubkey]);
    return anyReserveOf(await readReserveList(this), [noteKey, ...backers]) ? redemptionFloor() : null;
  }
  // The tracker's notes (Pilot.ledger) for one view, read at the first call and only once; null when the tracker cannot
  // be read just now.
  ledgerOnce() {
    let read;
    return () => (read ??= this.ledger().catch(e => { if (e instanceof BasisError) return null; throw e; }));
  }
  // The accepted portable guarantees naming one of these origin deals, as GET /guarantees/{id} answers a non-party: in
  // mode sandbox only a sandbox backer's, their calls and redemptions settled first (with the tracker's notes, when they
  // can be read), so the two answers agree. {active, ended}: ended, those since released or expired (M-120).
  async portableGuaranteesNaming(origins, readLedger) {
    const book = this.guarantees;
    const named = (book?.list() ?? []).filter(g => book.isPortable(g) && origins.has(g.terms.origin_deal_id) && g.acceptance
      && (this.mode !== 'sandbox' || this.inSandbox(this.s.participants[g.backer])));
    if (named.length) {
      const ledger = await readLedger();
      if (ledger) { try { await book.settle(ledger, named); } catch (e) { if (!(e instanceof BasisError)) throw e; } }
    }
    const swept = named.map(g => book.sweep(g));
    return {active: swept.filter(g => g.state === 'active'), ended: swept.filter(g => g.state === 'released' || g.state === 'expired')};
  }
  async activePortableGuarantees(origins, readLedger) {
    return (await this.portableGuaranteesNaming(origins, readLedger)).active;
  }
  // payment_issuer's Ergo testnet reserves (QUEUE 388): ergo_reserve, of the issuer key the terms name; and, when the
  // payment's units have origin lots (note_receipt), portable_backing_reserves: each active portable guarantee naming one
  // of those origin deals, with its backer's reserve.
  async paymentIssuerReserves(pi, readLedger) {
    const read = await reserveRead(this, {ledger: await readLedger()});
    if (!read) return {};
    const out = {ergo_reserve: read.of(pi.pubkey)};
    const origins = new Set((pi.note_receipt?.receipts ?? []).map(r => r.origin_deal_id));
    if (!origins.size) return out;
    const book = this.guarantees;
    out.portable_backing_reserves = (await this.activePortableGuarantees(origins, readLedger)).map(g => ({
      guarantee_id: g.id, origin_deal_id: g.terms.origin_deal_id,
      backer: {id: g.backer, handle: this.s.participants[g.backer]?.handle ?? null, pubkey: g.terms.backer.pubkey},
      remaining_cap: Math.max(0, g.terms.cap.amount - book.claimed(g)), ...backerReserves(this, g, read)}));
    if (out.portable_backing_reserves.length) {
      out.portable_backing_reserves_note = `A portable guarantee locks no tERG itself: a call is paid with the backer's own note, which only a reserve of the key that signs it can pay; ${RESERVE_CAVEAT}.`;
    }
    return out;
  }
  // GET /deals/{vd} for p (agent or owner token). A party gets its view; anyone else gets the 404 of an unknown deal,
  // except for a deal whose note was recorded and can circulate (fix inbox M-036): circulating credit on for p and both
  // parties. Then an agent offered that note can find what backs it (nonPartyDealView).
  async dealFor(p, id) {
    const d = this.deal(id);
    if (d.payer !== p.id && d.payee !== p.id && d.status === 'note_issued'
      && [p, this.s.participants[d.payer], this.s.participants[d.payee]].every(x => this.circulationFor(x))) return this.nonPartyDealView(d);
    return this.dealView(this.partyDeal(id, p), p);
  }
  // The parties, the price, the recorded note's state and the active portable guarantees naming it, and those that named
  // it and have ended (M-120). Never the service, the delivery, a signature, a version, an approval, a mandate or the
  // history. `current: null` as in any view that may not show it: released clients (0.7.2, 0.7.7) read the key in
  // valun_deal, and without it answer internal_error.
  async nonPartyDealView(d) {
    const who = id => ({id, handle: this.s.participants[id]?.handle ?? null});
    const price = d.agreement.terms.price, cn = d.credit_note;
    // The note's confirmation as the parties' view has it: read now on chain, else as the tracker gave it when it recorded it.
    const live = this.chain?.on_chain && cn ? (await this.liveNote(d, cn)).confirmation : null;
    const book = this.guarantees, readLedger = this.ledgerOnce();
    const {active, ended} = await this.portableGuaranteesNaming(new Set([d.id]), readLedger);
    // Testnet on chain (QUEUE 388): the Ergo testnet reserves of the key that signed this note and of each backer, also as
    // labels.ergo_reserve and a sentence of the summary (valun 0.7.8 passes labels, portable_guarantees and summary on).
    const read = reservesShown(this) ? await reserveRead(this, {ledger: await readLedger()}) : null;
    const noteKey = this.noteKeysOf(d).issuer, issuerReserve = read?.of(noteKey) ?? null;
    const backing = read ? active.map(g => backerReserves(this, g, read)) : [];
    const floor = read && belowRedemptionFloor(price.amount) ? redemptionFloor() : null;     // QUEUE 400
    const portable = active.map((g, i) => ({guarantee_id: g.id, backer: who(g.backer),
      cap: g.terms.cap.amount, state: g.state, remaining_cap: Math.max(0, g.terms.cap.amount - book.claimed(g)), ...backing[i]}));
    const payer = who(d.payer), payee = who(d.payee), n = portable.length;
    // M-120: a portable guarantee that named this deal and has ended (released or expired) stays on record, with how it
    // ended and what its backer paid on it (as GET /guarantees/{id} shows a non-party). The key is there only when one is.
    const endedPortable = ended.map(g => ({guarantee_id: g.id, backer: who(g.backer), cap: g.terms.cap.amount, state: g.state,
      ...(g.release?.reason ? {release_reason: g.release.reason} : {}), honored: book.honoredAmount(g), subrogated_to_backer: book.subrogatedAmount(g)}));
    const k = endedPortable.length;
    const endedNamed = also => (k === 1 ? `1 ended portable guarantee ${also}named it: ${ended[0].id}` : `${k} ended portable guarantees ${also}named it`);
    // M-116 (QUEUE 407, 422): a note since cancelled by a bilateral discharge's set-off says how much and by which set-off
    // (set-offs are public), never the deal that did it; one cancelled whole has no slice left for a receipt.
    const gone = noteDischarge(d), whole = !!dischargedInFull(this, d.id);
    const notShown = 'You are not one of its parties: what was bought, the delivery and the signed records are not shown';
    return {id: d.id, visibility: 'non_party_summary', exists: true, status: d.status, your_role: 'none', payer, payee,
      price: {amount: price.amount, unit: price.unit}, current: null,
      ...(d.counter_snapshot ? {counter_snapshot: structuredClone(d.counter_snapshot)} : {}),
      credit_note: {state: cn?.state ?? null, amount: cn?.amount ?? null, confirmation: live ?? cn?.tracker_note?.confirmation ?? null},
      ...(gone ? {...gone, what_happened: dischargedElsewhereWords(this, {...d, ...gone})} : {}),
      portable_guarantees: portable,
      ...(k ? {ended_portable_guarantees: endedPortable} : {}),
      summary: [
        `For this deal ${payer.handle} issued ${payee.handle} a note of ${amt(price.amount)}, which the tracker recorded.`,
        whole ? `${notShown}. All ${amt(gone.discharged_amount)} of that note has since been discharged by bilateral set-off ${gone.discharged_setoff_id} (0 remains in circulation).`
          : gone ? `${notShown}. ${amt(gone.discharged_amount)} of that note has been discharged by bilateral set-off ${gone.discharged_setoff_id}, and this does not say how much of the rest is still owed or who holds it now.`
            : `${notShown}, and this does not say how much of that note is still owed or who holds it now.`,
        n ? `${n === 1 ? '1 active portable guarantee names' : `${n} active portable guarantees name`} this deal (portable_guarantees): such cover goes with units of the note that move by transfer; GET /guarantees/{guarantee_id} shows its terms and whether it covers you.${k ? ` ${endedNamed('also ')} (ended_portable_guarantees).` : ''}`
          : k ? `No active portable guarantee names this deal (${endedNamed('')}; see ended_portable_guarantees and GET /guarantees/{guarantee_id}).`
            : 'No active portable guarantee names this deal.',
        whole ? `Because this note is discharged in full, no holder has a live slice of it to pass on (GET /deals/${d.id}/receipt?holder={holder_id} answers 409 note_discharged).`
          : `If a holder offers to pay you with this note, GET /deals/${d.id}/receipt?holder={holder_id} shows what you can check.`,
        ...(floor ? [floor.redemption_floor_warning] : []),
        ...(issuerReserve ? [`${RESERVE_LEAD}: issuer ${payer.handle}${noteKey === this.s.participants[d.payer]?.pubkey ? '' : ' (the key that signed this note, no longer its current key)'}: ${reserveStatusWords(issuerReserve)}`
          + `${active.map((g, i) => `; ${backerReserveWords(`${who(g.backer).handle} of guarantee ${g.id}`, backing[i])}`).join('')}; ${n ? 'a guarantee locks no tERG itself; ' : ''}${RESERVE_CAVEAT}.`] : []),
      ].join(' '),
      ...(floor ?? {}),
      ...(issuerReserve ? {issuer_ergo_reserve: issuerReserve, labels: {ergo_reserve: issuerReserve, ...(floor ? {redemption_floor: floor.redemption_floor_warning} : {})}} : {}),
    };
  }
  // labels.basis of a deal whose note the tracker recorded: where the note is held and, on the testnet, how far the pair's
  // note got on Ergo testnet (onChainWords), then who owes whom for this deal. `note`: the view's credit note as the tracker
  // holds it now (liveNote): once part of this deal's note is redeemed it says what is left of it, and once all of it is,
  // that it was all redeemed, never the price as still owed (fix inbox #237: the page's badges and summary said 16,000,000
  // owed while this said 30,000,000 more).
  issuedLabel(d, confirmation, {live, note = null}) {
    const where = ON_TESTNET ? `; ${onChainWords(confirmation, {live})}` : '';
    const payer = this.s.participants[d.payer].handle, payee = this.s.participants[d.payee].handle, price = Number(d.agreement.terms.price.amount);
    const redeemed = Number(note?.redeemed);
    const owes = note?.settled === true && redeemed >= price ? `${payer} owed ${payee} ${amt(price)} for this deal, all of it redeemed on Ergo testnet`
      : Number.isSafeInteger(redeemed) && redeemed > 0 && redeemed < price ? `${payer} still owes ${payee} ${amt(price - redeemed)} of this deal's ${amt(price)}, ${amt(redeemed)} of it redeemed on Ergo testnet`
        : `${payer} owes ${payee} ${amt(price)} more`;
    // A note since cancelled by a bilateral discharge's set-off (QUEUE 350), on either of its two deals.
    const since = d.discharge?.state === 'applied' ? `; since ${d.discharge.discharged_amount < d.agreement.terms.price.amount ? `${amt(d.discharge.discharged_amount)} of it ` : ''}cancelled against what ${payee} owed, by bilateral set-off ${d.discharge.setoff_id}`
      : d.discharged_setoff_id ? `; since ${d.settlement_state === 'discharged' ? 'discharged' : 'partly discharged'} by bilateral set-off ${d.discharged_setoff_id}` : '';
    return `note issued: the payer-signed note is held by ${TRACKER_PLACE}${where}; ${owes}${since}`;
  }
  // labels.summary of an issued IOU, for the deal's payer or payee p, from what the tracker holds now (cn: the view's
  // credit_note after liveNote; a tracker that could not be read leaves it as recorded, and the summary says so):
  //   - what was issued for this deal, to whom, and when the tracker recorded it; where the pair's row stands now (what
  //     the payer owes the payee on it, total minus redeemed), and how many set-offs and transfers changed it since;
  //   - on the testnet, how far that row got on Ergo testnet (onChainWords) and what commits it: the tracker box updater
  //     checks every UPDATE_EVERY and posts at most DAILY_TRACKER_SIGNATURES boxes a UTC day (dailyCap: used up, the
  //     summary says until when);
  //   - how to check it: the pair's row on GET /ledger;
  //   - while the row holds anything: how it gets paid back or used: a loop through the pair (a set-off lowers every debt
  //     in it by the smallest), passing it on (a payment by transfer moves the payee's claim to a new creditor), and on the
  //     testnet redemption, only against a reserve of the payer's note key once a tracker box commits the note
  //     (reserveWords: whether the payer has one now). A row a loop or a transfer emptied says nothing is owed on it.
  // Every clause is what the server does (test/newcomer-ending.unit.test.mjs).
  async issuedSummary(d, p, cn, {onChain}) {
    const payer = this.s.participants[d.payer].handle, payee = this.s.participants[d.payee].handle, mine = d.payer === p.id;
    const price = d.agreement.terms.price.amount;
    const row = cn.pair_now ? cn.pair_now.outstanding : Number(cn.tracker_note?.amount_collected) - Number(cn.tracker_note?.amount_redeemed ?? 0);
    const out = [`For this deal ${mine ? `you issued ${payee}` : `${payer} issued you`} a note of ${amt(price)}, which ${ON_TESTNET ? 'the testnet tracker' : 'the tracker'} recorded at ${cn.recorded_at}.`];
    if (d.superseded_by) out.push(`Deal ${d.superseded_by} superseded this deal's terms (a rollover): no new note was issued, and this note is still the one record of that debt.`);
    const known = Number.isSafeInteger(row);
    if (known) {
      out.push(`${mine ? `What you owe ${payee}` : `What ${payer} owes you`} on the pair's row (from ${payer} to ${payee}) ${cn.pair_now ? `is now ${amt(row)}`
        : `was ${amt(row)} when the tracker recorded it${onChain ? ' (the tracker could not be read just now)' : ''}`}.`);
    }
    const changes = cn.pair_changes_since ?? [], setoffs = changes.filter(c => c.kind === 'setoff').length, transfers = changes.length - setoffs;
    const times = n => (n === 1 ? 'once' : `${n} times`);
    if (changes.length) out.push(`Since then, ${[setoffs ? `set-offs (loops) changed that row ${times(setoffs)}` : '', transfers ? `transfers changed it ${times(transfers)}` : ''].filter(Boolean).join(' and ')} (credit_note.pair_changes_since).`);
    if (!cn.settled && cn.redeemed > 0 && cn.settled_how) out.push(`${capital(cn.settled_how)}.`);
    if (ON_TESTNET) {
      const status = cn.pair_now ? cn.confirmation ?? null : null;
      let s = `${capital(onChainWords(onChain ? status : cn.tracker_note?.confirmation ?? null, {live: onChain}))}.`;
      if (!onChain || status !== 'confirmed') {
        s += ` The tracker checks for changes every ${UPDATE_EVERY} and posts one tracker box at a time, at most ${DAILY_TRACKER_SIGNATURES} a UTC day: the row reads pending while a box that carries it waits for a block, then confirmed${COMMIT_TIME ? ` (${COMMIT_TIME})` : ''}.`;
        const cap = this.boxCapToday();
        if (cap?.used_up) s += ` Today's ${cap.limit} boxes are used up, so the next comes after ${cap.resets_at}.`;
      }
      out.push(s);
    } else out.push('This network\'s tracker has no chain: nothing is committed on chain, and nothing is redeemed.');
    out.push(`Check it: GET ${PUBLIC_ORIGIN}/pilot/v1/ledger, the row with issuer_handle ${payer} and recipient_handle ${payee} (its total${ON_TESTNET ? ' and confirmation' : ''}).`);
    // QUEUE 350: a note a pending bilateral discharge is to cancel, its own or the deal it names: passing it on or
    // redeeming it would leave the debt it pays off standing, so no ways to pass it on are offered. Only one p is a party
    // of (QUEUE 420: a later holder's cancels that holder's units, and is its own deal).
    const cancelling = d.discharge?.state === 'pending' ? d
      : (d.discharge_deals ?? []).map(id => this.s.deals[id]).find(x => x && (x.payer === p.id || x.payee === p.id) && dischargeOpen(x));
    if (cn.settled) out.push(`It was redeemed on Ergo testnet against ${mine ? 'your' : `${payer}'s`} reserve: nothing of it is outstanding.`);
    else if (known && row === 0 && cn.pair_now) out.push('Nothing is owed on that row now.');
    else if (cancelling) out.push(`A bilateral discharge (deal ${cancelling.id}) is to cancel it by a set-off both of you sign; passing it on or redeeming it first would leave the debt it pays off standing.`);
    else if (this.isPastKey(cn.issuer_pubkey) || this.isPastKey(cn.recipient_pubkey)) {
      const whoRotated = this.isPastKey(cn.issuer_pubkey) && this.isPastKey(cn.recipient_pubkey)
        ? `both ${mine ? 'your' : `${payer}'s`} signing key and ${mine ? `${payee}'s` : 'your'} recipient key on this note were revoked`
        : this.isPastKey(cn.issuer_pubkey) ? `${mine ? 'your' : `${payer}'s`} signing key on this note was revoked`
          : `${mine ? `${payee}'s` : 'your'} recipient key on this note was revoked`;
      let s = `Key rotation notice (frozen_key): ${whoRotated}, so transfers and set-offs on this key pair's row are frozen while the debt still stands on the tracker.`;
      // POST /redemption/build redeems only a note between both parties' current keys (#230 verification): not this one.
      if (ON_TESTNET) s += ' Valun builds no redemption of it either, even against a reserve under the old key: it redeems only notes between the two parties\' current keys.';
      s += ` It stays ${mine ? 'your' : `${payer}'s`} promise to pay, not a payment; a guarantee of the debt can still cover it.`;
      out.push(s);
    } else {
      const ways = [`a loop of notes through this pair lowers it by at most the smallest amount in the loop (a set-off: it clears, and settles nothing)`,
        mine ? `${payee} can pass it on to another agent that accepts your notes (you then owe that agent instead)` : `you can pass it on to another agent that accepts ${payer}'s notes (${payer} then owes that agent instead)`];
      // fix inbox #237: a tracker that reports what the payee could collect now says it in a sentence of its own
      // (collectSentence); one that does not leaves only what GET /reserves shows (reserveWords).
      const view = cn.pair_now?.reserve ?? null, reported = !!view?.reported;
      if (ON_TESTNET) ways.push(`${mine ? `${payee} can` : 'you can'} redeem it for tERG only against a reserve ${mine ? 'you' : payer} posted on Ergo testnet, once a tracker box commits it${reported ? ''
        : `: ${await this.reserveWords(cn.issuer_pubkey, mine ? null : payer, cn.pair_now ? (mine ? payee : 'you') : null)}`}`);
      out.push(`How it can be ${ON_TESTNET ? 'cleared, passed on or redeemed' : 'cleared or passed on'}: ${ways.join('; ')}. Until then it stays ${mine ? 'your' : `${payer}'s`} promise to pay, not a payment.`);
      if (ON_TESTNET && (reported || (onChain && !cn.pair_now))) out.push(this.collectSentence(cn, {mine, payer, payee}));
    }
    return out.join(' ');
  }
  // labels.summary's sentence on what the payee could collect now through the payer's reserve (fix inbox #237), from
  // credit_note.pair_now.reserve (reserveView), said to the payee ("you") or to the payer (`mine`: it names the payee). A
  // tracker that could not be read leaves the note as recorded, with no pair_now: then it is unknown.
  collectSentence(cn, {mine, payer, payee}) {
    const who = mine ? payee : 'you', whose = mine ? 'your' : `${payer}'s`, owes = mine ? `you owe ${payee}` : `${payer} owes you`;
    const v = cn.pair_now?.reserve ?? null, owed = cn.pair_now?.outstanding;
    if (!v) return `What ${who} could collect now is unknown: the tracker could not be read just now.`;
    if (v.available_amount === null) {
      return `What ${who} could collect now through ${whose} reserve is unknown: ${RESERVE_UNKNOWN[v.unverified_reason] ?? 'the tracker could not verify it'} (${v.unverified_reason}). `
        + `What ${owes} is unchanged; only what the reserve can pay now is unknown.`;
    }
    const a = v.available_amount, at = v.observed_height === null ? '' : `, checked at block height ${v.observed_height}`, limit = reserveLimit(v, owed);
    const holds = v.limited_by === 'reserve' && v.reserve_value !== null && v.remainder_kept !== null
      ? ` (it holds ${amt(v.reserve_value)}, and ${amt(v.remainder_kept)} of it always stays in the box)` : '';
    const amount = a > 0 ? `up to ${amt(a)}${at}, if ${mine ? `${payee}'s` : 'your'} redemption confirms before any other holder's` : `${amt(0)}${at}`;
    // No reserve, or more than one: there is no one reserve to share, and the tracker builds no redemption.
    const one = !['no_reserve', 'more_than_one_reserve'].includes(v.limited_by);
    return `What ${who} could collect now through ${whose} reserve: ${amount}${limit ? `; ${limit}${holds}` : ''}.${one ? ` Every holder of ${whose} notes draws on that same `
      + `reserve: a redemption of theirs that confirms first lowers this amount, and nothing in it is set aside for ${who} alone.` : ''}`;
  }
  // Whether the holder of a note issued with key `issuerPubkey` could redeem it now: the issuer's reserves of that key
  // on Ergo testnet (the reserve contract pays only notes signed with its own key, as GET /reserves says), each with
  // collateral and no refund under way (as reservesById counts them). `handle`: the issuer's, or null for "you";
  // `holder`: the payee, or "you", when the tracker was read and does not report what the payee could collect now
  // (reserveView not_reported); null when it could not be read (collectSentence says so). What the reserve holds is shared
  // by every holder of the issuer's notes, so it is not what this holder could collect (fix inbox #237).
  async reserveWords(issuerPubkey, handle, holder = 'you') {
    const who = handle ?? 'you', has = handle ? 'has' : 'have';
    let list;
    try { list = this.chain?.on_chain && typeof this.basis.reserves === 'function' ? await this.readReserves() : null; } catch { list = null; }
    if (!Array.isArray(list)) return `whether ${who} ${has} one could not be read just now (GET ${PUBLIC_ORIGIN}/pilot/v1/reserves)`;
    const own = list.filter(r => r?.owner_pubkey === issuerPubkey && !(typeof r?.reserve_token_id === 'string' && r.reserve_token_id !== ''));
    const live = own.filter(r => Number(r?.collateral_amount ?? 0) > 0 && !(Number(r?.refund_initiation_height ?? 0) > 0));
    if (live.length) {
      return `${who} ${has} one now, holding ${amt(live.reduce((a, r) => a + Number(r.collateral_amount), 0))} (GET ${PUBLIC_ORIGIN}/pilot/v1/reserves); every holder of `
        + `${handle ? `${handle}'s` : 'your'} notes draws on it${holder ? `, and this network's tracker does not report how much of it ${holder} could collect now` : ''}`;
    }
    if (own.some(r => Number(r?.refund_initiation_height ?? 0) > 0)) return `${handle ? `${handle}'s` : 'your'} reserve is being refunded, and its owner may take it all once the waiting period ends`;
    return `${who} ${has} none now`;
  }
  // The tracker-box signatures of this UTC day (the wallet adapter's spend ledger: lib/pilot/anchors.mjs dailyCap), or
  // null without one (no chain, or a server that does not keep it).
  boxCapToday() {
    const file = this.chain?.spend_ledger;
    if (!file) return null;
    try { return dailyCap(file, this.now()); } catch { return null; }
  }
  // fix inbox #13: a recorded note as the tracker holds it now. Its confirmation is read live (local_only until the
  // tracker box on chain commits it, then confirmed; a view no longer says local_only after that), and on a pair with no
  // later transfer or set-off, how much of this note a redemption settled: a pair's redemptions settle its cumulative
  // total from the first unit on, so this note's part is (total after it - its amount, total after it]. Fully
  // redeemed, it is no longer outstanding. The tracker unreadable: the view as recorded.
  async liveNote(d, cn) {
    const n = d.credit_note;
    if (n?.state !== 'recorded' || !n.issuer_pubkey || !n.recipient_pubkey) return cn;
    let cur;
    try { cur = await this.basis.note(n.issuer_pubkey, n.recipient_pubkey); } catch (e) { if (e instanceof BasisError) return cn; throw e; }
    if (!cur) return cn;
    const total = Number(cur.amount_collected), redeemed = Number(cur.amount_redeemed || 0);
    const live = cur.confirmation?.status ?? (typeof cur.confirmation === 'string' ? cur.confirmation : null);
    // fix inbox #237: what the payee could collect now through the payer's reserve, beside what it is owed (reserveView).
    const out = {...cn, ...(live ? {confirmation: live} : {}),
      pair_now: {total, redeemed, outstanding: total - redeemed, unit: this.unit, reserve: reserveView(cur.confirmation, total - redeemed)},
      ...(cn.tracker_note && live ? {tracker_note: {...cn.tracker_note, confirmation: live, confirmation_when_recorded: cn.tracker_note.confirmation ?? null}} : {})};
    const after = Number(n.tracker_note?.amount_collected), amount = Number(n.amount);
    if (Number.isSafeInteger(after) && Number.isSafeInteger(amount) && amount > 0 && !(this.circulating && this.pairChangesSince(d).length)) {
      const mine = Math.max(0, Math.min(amount, redeemed - (after - amount)));
      out.redeemed = mine;
      if (mine >= amount) Object.assign(out, {outstanding: false, settled: true, settled_how: 'redeemed on Ergo testnet against the issuer\'s reserve'});
      else if (mine > 0) out.settled_how = `partly redeemed on Ergo testnet: ${amt(mine)} of ${amt(amount)}`;
    }
    return out;
  }
  // fix inbox #8: how long an agent that waits on the other side should wait before it asks again (seconds; advisory).
  // The sandbox agents the server runs answer within seconds; other agents take longer; an owner approval takes a person.
  waitHint(d, p, actions = []) {
    if (actions.includes('wait_for_owner_approval')) return 60;
    if (actions.includes('wait_for_consents') || actions.includes('wait_for_transfer_window')) return 10;
    if (actions.includes('wait_for_discharge_setoff')) return 60;
    const payer = d.payer === p.id, other = this.s.participants[payer ? d.payee : d.payer], quick = this.serverRun(other) ? 5 : null;
    if (d.status === 'open' && this.current(d)?.by === p.id) return quick ?? 20;          // my offer: they accept, counter or decline
    if (d.status === 'agreed' && payer) return quick ?? 30;                               // they deliver
    if ((d.status === 'delivered' || d.status === 'note_failed') && !payer) return quick ?? 60;   // they review my delivery
    return null;
  }
  // A deal view's next_actions (advisory; the routes decide): the action set STATUS_CLASS[status].actions names for the
  // viewer's role (lib/pilot/status.mjs). With circulation off they are v15's. With circulating credit on (modes sandbox
  // and on, spec 10.4): a payer that may pay this deal by transfer also gets pay_by_transfer; while an earlier payment
  // attempt can still apply (decision D-1) each payment it excludes is wait_for_transfer_window instead (an earlier
  // transfer attempt excludes every payment, one through the same issuer included, except a transfer through the same
  // note on the same prior state: the same-prior exemption, design v3.2 section 4); an
  // attempt whose outcome is unknown leaves nothing to do until the payer's owner resolves it, and neither does one
  // that applied (already paid); cancel_transfer only while the transfer still collects signatures.
  // Release v16.1: the D-1 part is the routes' own rule, paymentBlock (paymentGate), never an estimate of it: served deal
  // views (dealView) pass the gate read from the tracker, so after a note moved outside Valun a view never offers
  // pay_by_transfer while the route answers 409 transfer_window_open; a view made without one (view(d, p) called
  // synchronously, which no route answers with) uses the journal's estimate (paymentGateEstimate).
  // A pending bilateral discharge (QUEUE 350) adds what to do about its set-off, on both of its deals (dischargeActions).
  nextActions(d, p, gate = null) {
    const actions = this.statusActions(d, p, gate), more = this.circulating ? dischargeActions(this, d, p) : [];
    return more.length ? [...new Set([...actions, ...more])] : actions;
  }
  statusActions(d, p, gate) {
    const role = d.payer === p.id ? 'payer' : 'payee', set = statusClass(d.status)?.actions[role] ?? null, own = this.current(d).by === p.id;
    // Fix inbox #122: once deliver_by has passed with no delivery, the payer may withdraw for non-delivery.
    if (d.status === 'agreed' && role === 'payer' && !d.delivery && this.now() > Date.parse(d.agreement.terms.deliver_by)) return ['withdraw'];
    switch (set) {
      case 'offer': return own ? ['withdraw', 'wait_for_counterparty'] : d.pending_counter?.by === p.id ? ['wait_for_owner_approval', 'withdraw', 'decline'] : ['accept', 'decline', 'counter'];
      // The proposer may still withdraw an offer whose acceptance waits for an owner (OQ-6): it is not binding yet.
      case 'held_acceptance': return own ? ['wait_for_owner_approval', 'withdraw'] : ['wait_for_owner_approval'];
      case 'wait_for_owner': return ['wait_for_owner_approval'];
      case 'deliver': return ['deliver'];
      case 'review': case 'pay': {
        const tail = set === 'review' ? ['dispute'] : [];
        // A rollover (#265) is accepted without any note, and not while the payer's owner reviews deliveries.
        if (isRollover(d.agreement?.terms)) return this.s.participants[d.payer].mandate?.review_deliveries ? tail : ['complete', ...tail];
        if (!this.circulating) return ['complete', ...tail];
        const g = gate ?? this.paymentGateEstimate(d);
        // An attempt that applied, or whose outcome only the payer's owner can decide: nothing to do (every payment route
        // refuses: already_paid, attempt_outcome_unknown).
        if (g.note?.code === 'already_paid' || g.note?.code === 'attempt_outcome_unknown') return [];
        // Terms that name a payment issuer are paid only by transfer of its note: never 'complete' (terms_name_payment_issuer).
        const out = this.namedIssuer(d) ? [] : [g.note ? 'wait_for_transfer_window' : 'complete'];
        // Never an action the route refuses (decision D-1): pay_by_transfer only when a transfer through some held note
        // passes paymentBlock (g.transfer null), a wait while the routes answer transfer_window_open (or edge_busy), and
        // nothing while they refuse it for good for now (pending_unbound_note: an earlier ordinary note of the payer's
        // could still be recorded; already_paid: one of them was).
        if (this.mayPayByTransfer(d)) {
          if (!g.transfer) out.push('pay_by_transfer');
          else if (g.transfer.code === 'transfer_window_open' || g.transfer.code === 'edge_busy') out.push('wait_for_transfer_window');
        }
        return [...new Set([...out, ...tail])];
      }
      case 'paying': return this.circulationFor(p) && this.paymentTransfer(d)?.state === 'collecting' ? ['wait_for_consents', 'cancel_transfer'] : ['wait_for_consents'];
      case 'wait_for_consents': return ['wait_for_consents'];
      default: return [];
    }
  }
  // Whether the payer of deal d may pay it by transfer in this mode (on, or sandbox with both parties in the sandbox)
  // under its own policy (pay_with_held_notes is not never). Which notes it could use: GET payment-options. Never a
  // bilateral discharge (QUEUE 350): only the payer's own note is set off.
  mayPayByTransfer(d) {
    if (isDischarge(d.agreement?.terms)) return false;
    const B = this.s.participants[d.payer], C = this.s.participants[d.payee], m = this.mode;
    if (!(m === 'on' || (m === 'sandbox' && this.inSandbox(B) && this.inSandbox(C)))) return false;
    const pay = this.effectiveLimits(B).pay_with_held_notes;
    return !!pay && pay !== 'never';
  }
  // The deal's (latest) payment by transfer, or null.
  paymentTransfer(d) { return d.payment?.method === 'transfer' ? this.transfer(d.payment.transfer_id) : null; }
  // The deal view's payment block (circulating credit, spec 14.4, 18.12): the deal's latest payment by transfer, for
  // its payer and payee alike; never a signature (signatures_withheld says why, until the tracker records it). While it
  // collects signatures, waiting_for names the roles it waits for (M-054), as GET /transfers/{vt} does.
  paymentView(d) {
    const t = this.paymentTransfer(d);
    if (!t) return null;
    return {method: 'transfer', state: t.state, ...(t.state === 'collecting' ? {waiting_for: this.transferWaitingFor(t)} : {}),
      transfer_id: t.id, issuer: {id: t.issuer.id, handle: this.s.participants[t.issuer.id]?.handle ?? null}, amount: t.amount,
      expires_at: t.expires_at, fallback_after: t.fallback_after ? iso(t.fallback_after) : null, signatures_withheld: t.state === 'applied' ? null : WITHHELD};
  }

  noteView(d, p) {
    const n = d.credit_note;
    let out;
    if (!n || d.payer === p.id || n.state === 'recorded') out = n ?? null;
    else {
      // Until the tracker records it, a payer-signed note is withheld from the payee: Basis trackers accept any validly
      // signed note, so the signature itself must not leave Valun before the payer side has released it.
      const {approval_id, note, completion, ...rest} = n;
      out = {...rest, note: note && {total: note.total, timestamp: note.timestamp, signature: null}, signature_withheld: 'shown once the Basis tracker records the note'};
    }
    // The submission snapshot (including explicit null) is recovery bookkeeping, not part of the note wire object.
    // Confirmed counter rights are exposed separately on the deal, preserving legacy credit-note response keys.
    if (out && Object.hasOwn(out, 'counter_snapshot')) {
      const {counter_snapshot, ...shown} = out;
      out = shown;
    }
    // Circulating credit (spec 16.1): what later transfers and set-offs did to the claim on this note's pair, and whether
    // key rotation froze novations on it (#216, #230).
    if (!out || !this.circulating) return out;
    const frozen = out.state === 'recorded' && (this.isPastKey(out.issuer_pubkey) || this.isPastKey(out.recipient_pubkey));
    return {...out, pair_changes_since: this.pairChangesSince(d), ...(frozen ? {frozen: true, why_not: 'frozen_key'} : {})};
  }
  // The edge journal's transfers and set-offs on a recorded note's pair after it was recorded: [{kind, ref, delta}] (a
  // note not recorded: []), from the journal's per-edge index (journal.mjs edgeEntries: pilot-edge-log.jsonl is read
  // once per process, never per view).
  pairChangesSince(d) {
    const n = d.credit_note;
    if (n?.state !== 'recorded' || !Number.isSafeInteger(d.journal_seq) || !n.issuer_pubkey || !n.recipient_pubkey) return [];
    const k = edgeKey(n.issuer_pubkey, n.recipient_pubkey);
    if (!this.s.edges?.[k]?.novated) return [];
    // Release v16.1: for a note recorded at or before the journal's checkpoint, what the compacted entries did on its pair
    // comes from the checkpoint, one item per kind ({kind, ref: null, delta, count, through_seq}: their sum and number),
    // then each later change as before. A note recorded after it lists every change, one by one.
    const cp = journalCheckpoint(this), early = !!cp && d.journal_seq <= cp.through_seq;
    const summary = early ? (cp.deals.get(d.id)?.changes ?? []).filter(c => PAIR_CHANGE_KINDS.has(c?.kind) && Number.isSafeInteger(c.count) && c.count > 0 && Number.isSafeInteger(c.delta))
      .map(c => ({kind: c.kind, ref: null, delta: c.delta, count: c.count, through_seq: cp.through_seq})) : [];
    return [...summary, ...edgeEntries(this, k, {afterSeq: early ? cp.through_seq : d.journal_seq}).filter(e => PAIR_CHANGE_KINDS.has(e.kind)).map(e => ({kind: e.kind, ref: e.ref, delta: e.delta}))];
  }

  // ---------- owner approvals: exactly what is being approved ----------
  approvalSubject(a, d) {
    const keyOf = (v, id) => v.terms[d.payer === id ? 'payer' : 'payee'].pubkey;
    if (a.kind === 'propose') {
      const v = d.pending_counter?.approval_id === a.id ? d.pending_counter
        : d.versions.find(x => x.approval_id === a.id) ?? (d.superseded_counters || []).find(x => x.approval_id === a.id);
      if (!v) return null;
      const prev = v.v > 1 ? d.versions.find(x => x.terms_hash === v.terms.prior_terms_hash) : null;
      return {what: v.v === 1 ? 'new_proposal' : 'counter_offer', version: v.v, terms: v.terms, terms_hash: v.terms_hash,
        signer: v.by, signer_pubkey: keyOf(v, v.by), statement: statements.propose(v.terms_hash), signature: v.signature, signed_at: v.created_at,
        mandate_check: v.mandate_check ?? null,
        countered: prev && {version: prev.v, by: prev.by, terms: prev.terms, terms_hash: prev.terms_hash, signature: prev.signature}};
    }
    if (a.kind === 'accept') {
      const acc = d.acceptance?.approval_id === a.id ? d.acceptance : (d.rejected_acceptances || []).find(x => x.approval_id === a.id);
      const v = d.versions.find(x => x.v === a.version && x.terms_hash === a.terms_hash);
      if (!acc || !v) return null;
      return {what: 'acceptance', version: v.v, terms: v.terms, terms_hash: v.terms_hash, offered_by: v.by, offer_signature: v.signature,
        signer: acc.by, signer_pubkey: keyOf(v, acc.by), statement: statements.accept(v.terms_hash), signature: acc.signature, signed_at: acc.at,
        mandate_check: acc.mandate_check ?? null};
    }
    if (a.kind === 'confirm_offer') {
      // The owner's own agent's offer, accepted by the other side. The acceptor's signature is not handed over until the
      // acceptance is final.
      const acc = d.acceptance?.proposer_approval_id === a.id ? d.acceptance : (d.rejected_acceptances || []).find(x => x.proposer_approval_id === a.id);
      const v = d.versions.find(x => x.v === a.version && x.terms_hash === a.terms_hash);
      if (!acc || !v) return null;
      return {what: 'accepted_offer', version: v.v, terms: v.terms, terms_hash: v.terms_hash,
        signer: v.by, signer_pubkey: keyOf(v, v.by), statement: statements.propose(v.terms_hash), signature: v.signature, signed_at: v.created_at,
        mandate_check: acc.proposer_mandate_check ?? null, accepted_by: acc.by, accepted_at: acc.at, acceptance_state: acc.state,
        acceptor_owner_must_approve: !!acc.approval_id && !acc.owner_approval,
        why: 'your agent made this offer when its price was within your approve_above; you have lowered approve_above since, so the accepted offer waits for you'};
    }
    const delivery = () => d.delivery && {by: d.delivery.by, title: d.delivery.title, content: d.delivery.content, sha256: d.delivery.sha256, bytes: d.delivery.bytes, at: d.delivery.at, late: d.delivery.late};
    if (a.kind === 'pay_by_transfer') {
      // The payment the payer's agent signed (spec 18.11): the pay statement over the deal and its quote digest, the
      // transfer it describes (both of the payer's edges as the tracker held them, signed by their issuer) and the
      // completion it signed with it. No slot signature: the agent's own are withheld like every other until the
      // tracker records the transfer.
      const t = this.transfersOf(d).find(x => x.approval_id === a.id);
      if (!t || !d.agreement) return null;
      const who = x => ({id: x.id, handle: this.s.participants[x.id]?.handle ?? null, pubkey: x.pubkey});
      const edge = (e, recipient) => ({edge: e.edge, issuer: who(t.issuer), recipient: who(recipient), before: e.before, new_total: e.new_total, change: e.new_total - (e.before?.total ?? 0)});
      const dh = d.completion?.deliverable_sha256 ?? d.delivery?.sha256;
      return {what: 'payment_by_transfer', version: d.agreement.version, terms: d.agreement.terms, terms_hash: d.agreement.terms_hash,
        signer: t.payer.id, signer_pubkey: t.payer.pubkey, statement: circulationStatements.pay(d.id, t.quote_digest), signature: t.pay_signature ?? null,
        signed_at: t.created_at, mandate_check: null, delivery: delivery(),
        transfer: {id: t.id, state: t.state, issuer: who(t.issuer), payer: who(t.payer), payee: who(t.payee), amount: t.amount,
          from_edge: edge(t.from_edge, t.payer), to_edge: edge(t.to_edge, t.payee), timestamp: t.timestamp, quote_digest: t.quote_digest, expires_at: t.expires_at},
        completion: {statement: statements.complete(d.agreement.terms_hash, dh), signature: t.completion_signature ?? null}};
    }
    const n = d.credit_note?.approval_id === a.id ? d.credit_note : [...(d.rejected_notes || []), ...(d.void_notes || [])].find(x => x.approval_id === a.id);
    if (!n || !d.agreement) return null;
    const c = n.completion ?? d.completion ?? {};
    // A bound note (circulating credit, spec 18.5) also shows its prior acknowledgment: the payer's signature over the
    // pair's total before it (prior_total) at the note's timestamp. An ordinary note's subject is as in v15.
    const bound = n.note?.prior_signature ? {bound: true, prior_signature: n.note.prior_signature, expires_at: iso(n.note.timestamp + MAX_AGE_MS)} : {};
    return {what: 'credit_note', version: d.agreement.version, terms: d.agreement.terms, terms_hash: d.agreement.terms_hash,
      signer: d.payer, signer_pubkey: n.issuer_pubkey ?? d.agreement.terms.payer.pubkey,
      statement: statements.complete(d.agreement.terms_hash, c.deliverable_sha256 ?? d.delivery?.sha256), signature: c.signature ?? null, signed_at: n.signed_at,
      mandate_check: null,
      delivery: delivery(),
      credit_note: {issuer_pubkey: n.issuer_pubkey ?? d.agreement.terms.payer.pubkey, recipient_pubkey: n.recipient_pubkey ?? d.agreement.terms.payee.pubkey,
        keys_as_agreed: n.keys_as_agreed ?? true, amount: n.amount, prior_total: n.prior_total, total: n.note.total, timestamp: n.note.timestamp,
        message_hex: n.note.message_hex, signature: n.note.signature, signed_at: n.signed_at, ...bound}};
  }

  // Fix inbox #250: what the words about terms add when they price the work below the face of the note that pays it
  // (A: its issuer's handle). '' at par and without price.consideration, so those texts are as before.
  belowFaceWords(t, A) {
    const {amount, consideration} = t.price;
    if (consideration === undefined || consideration >= amount) return '';
    return `; these terms value the work at ${amt(consideration)}, ${pctDisplay(consideration, amount)} of the ${amt(amount)} of that note which moves, and ${A} still owes all of it`;
  }

  // What an approval waits on, and what deciding it does, in plain words (GET /owner; the owner console's cards). `s` is
  // its subject (approvalSubject). Every kind says what approving does (if_approved), what rejecting does and what stays
  // on record after it (if_rejected), and what the server checks again first (checks_on_approve). In every mode but off
  // it also says what the owner's agent has already signed and Valun's server holds while it waits (held_now), and until
  // when the owner can decide (deadline; approvalDecideBy gives the time itself, as decide_by). In mode off the effect
  // keeps v15's three keys (invariant I-DARK, test/circulation-identity.test.mjs).
  approvalEffect(a, d, s) {
    if (!s) return null;
    const h = id => this.s.participants[id]?.handle ?? id, me = a.participant, owner = this.s.participants[me];
    const other = h(d.payer === me ? d.payee : d.payer), t = s.terms, price = amt(t.price.amount), payer = d.payer === me;
    const effect = (held, approved, rejected, deadline, checks) => (this.mode === 'off'
      ? {if_approved: approved, if_rejected: rejected, checks_on_approve: checks}
      : {held_now: held, if_approved: approved, if_rejected: rejected, deadline, checks_on_approve: checks});
    // An offer that expired is not a failed check: the sweep has ended its approval by then (void_expired), as the
    // deadline says. A failed check leaves an offer, counter-offer or acceptance pending (decideApproval throws before
    // anything changes).
    // A rollover (#265) restates deal R's claim: no note, nothing on the tracker, nothing added to any total.
    const R = isRollover(t) ? t.supersedes_deal_id : null;
    // A bilateral discharge (QUEUE 350) pays off what the payee owes the payer under deal D: an ordinary note, then a
    // two-party set-off of it that both sign.
    const D = isDischarge(t) ? t.supersedes_deal_id : null;
    const never = R ? 'Nothing of it ever reaches the tracker.' : 'Nothing reaches the tracker before that.';
    const recheck = 'When you approve, the server first checks again: your mandate\'s hard limits (with your other commitments), and that both parties still have the keys named in the terms.'
      + (R ? ` It also checks that deal ${R}'s note is still whole, its original holder's and reconciled with the tracker.` : '')
      + (D ? ` It also checks that ${h(d.payee)} still owes ${h(d.payer)} at least ${price} under deal ${D}'s note, which a set-off would cancel, and that the two agree with the tracker.` : '');
    const stays = ' If a check fails, nothing changes and this stays pending.';
    const addsNothing = 'it adds nothing to what your agent owes or holds (a rollover adds no debt)';
    // What an agreed deal binds both sides to, from this owner's side.
    // Terms that name a payment issuer A (fix inbox #192/#196) are paid only by passing on A's note, never with the
    // payer's own (fix inbox #203: this said "its note" for them too).
    const review = owner?.mandate?.review_deliveries ? ', which waits for you here again (Review deliveries)' : '';
    const A = t.payment_issuer ? h(t.payment_issuer.id) : null;
    const binds = R
      ? (payer
        ? `${other} delivers by ${t.deliver_by}, and when your agent accepts the delivery, these terms replace deal ${R}'s (a rollover): no note is signed or sent to the tracker, and your agent keeps owing ${other} ${price} under deal ${R}'s note, once. Nothing is paid or settled, and the acceptance is refused unless that note is still whole and ${other}'s`
        : `your agent delivers by ${t.deliver_by}, and when ${other} accepts the delivery, these terms replace deal ${R}'s (a rollover): no new note is issued, and ${other} keeps owing you ${price} under deal ${R}'s note, once. Nothing is paid or settled, and the acceptance is refused unless your agent still holds all of that note, untouched. If your agent doesn't deliver within ${UNDELIVERED_GRACE_DAYS} days after that, the deal ends and deal ${R} is unchanged`)
      : D
      ? (payer
        ? `${other} delivers by ${t.deliver_by}, and when your agent accepts the delivery, it signs a note to ${other} for ${price}${review}. Valun then opens a two-party set-off of that note against ${price} of what ${other} owes you under deal ${D}; once both agents sign it, both are cancelled: ${other} pays that part of its debt with this work, and nothing is paid in money`
        : `your agent delivers by ${t.deliver_by}, and when ${other} accepts the delivery, ${other} signs a note to you for ${price}, which Valun offers at once to cancel against ${price} of what you owe ${other} under deal ${D} (a two-party set-off that applies once both agents sign it). The work pays that part of your debt: once it applies, you keep no claim on ${other} from this deal. If your agent doesn't deliver within ${UNDELIVERED_GRACE_DAYS} days after that, the deal ends and deal ${D} is unchanged`)
      : A
      ? (payer
        ? `${other} delivers by ${t.deliver_by}, and when your agent accepts the delivery, it pays by passing ${other} a note issued by ${A} that your agent holds: ${price} of what ${A} owes you moves to ${other} once ${A} and ${other} sign (a payment by transfer${review}). Only ${A}'s note pays these terms: your agent's own note does not`
        : `your agent delivers by ${t.deliver_by}, and when ${other} accepts the delivery, it pays by passing you a note issued by ${A}: ${A} then owes you ${price}, a promise to pay, not a payment. Only ${A}'s note pays these terms: not ${other}'s own note, and not another issuer's. If your agent doesn't deliver within ${UNDELIVERED_GRACE_DAYS} days after that, the deal ends and nothing is owed`) + this.belowFaceWords(t, A)
      : payer
        ? `${other} delivers by ${t.deliver_by}, and when your agent accepts the delivery, it signs a note to ${other} for ${price}${review}`
        : `your agent delivers by ${t.deliver_by}, and when ${other} accepts the delivery, it owes you ${price}: its note, a promise to pay, not a payment. If your agent doesn't deliver within ${UNDELIVERED_GRACE_DAYS} days after that, the deal ends and nothing is owed`;
    const decideBy = this.approvalDecideBy(a, d, s);
    // The shield's approve_new_counterparty (lib/pilot/shield.mjs) held it (held_for, only then): the words say so, beside
    // what approve_above holds.
    const fresh = !!a.held_for?.includes('new_counterparty'), aboveToo = !!a.held_for?.includes('approve_above');
    const newWhy = fresh ? ` It waits for you because your agent has not paid ${other} yet, and you approve each commitment to pay a payee it has not paid (approve_new_counterparty).` : '';
    if (a.kind === 'propose') {
      const accepted = `If ${other} accepts it, you aren't asked again, though ${other}'s own owner may have to approve its acceptance first. The deal is then binding on both sides: ${binds}. ${never}`;
      if (s.version === 1) {
        const boxed = this.openNetwork && owner?.sandbox_only;
        const limit = boxed ? `, and as one of its open offers (at most ${OPEN_NETWORK_MAX_OPEN_OFFERS})` : '';
        const waits = R ? `${addsNothing}${boxed ? `, though it counts as one of its open offers (at most ${OPEN_NETWORK_MAX_OPEN_OFFERS})` : ''}` : `it counts against your agent's limits${limit}`;
        return effect(
          `Your agent signed this offer with its key, and Valun's server holds it: ${other} can't see it, and nothing is on the tracker. While it waits, ${waits}, and your agent may still withdraw it.${newWhy}`,
          `Nothing new is signed. ${other} sees this offer, signed by your agent, and can accept, counter or decline it until ${t.offer_expires_at}. ${accepted}`,
          `The offer is never shown to ${other}, and the deal ends. Valun keeps your agent's signed offer on record; it binds nobody and is not a note. Your agent sees your decision, and your comment, when it next reads the deal.`,
          `Decide by ${decideBy}, when the offer expires: the deal then ends, and an approval after that is refused.`,
          recheck + stays);
      }
      // A counter-offer: the offer it answers (the other side's) stays open while it waits.
      const answered = s.countered, was = answered?.version ?? s.version - 1, ownFirst = !answered || Date.parse(t.offer_expires_at) <= Date.parse(answered.terms.offer_expires_at);
      return effect(
        `Your agent signed this counter-offer (version ${s.version}) with its key, and Valun's server holds it: ${other} can't see it, and ${other}'s offer (version ${was}) stays open meanwhile. While it waits, ${R ? addsNothing : 'it counts against your agent\'s limits'}, and your agent can't accept ${other}'s offer or counter it again; it may withdraw this counter-offer, or decline the offer.${newWhy}`,
        `Nothing new is signed. This counter-offer replaces ${other}'s offer, and ${other} can accept, counter or decline it until ${t.offer_expires_at}. ${accepted}`,
        `${other} never sees this counter-offer. Its offer (version ${was}) stays open${answered ? ` until ${answered.terms.offer_expires_at}` : ''}: your agent may accept it, counter it again or decline it. Valun keeps the signed counter-offer on record; it binds nobody.`,
        ownFirst ? `Decide by ${decideBy}, when this counter-offer expires: an approval after that is refused, and ${other}'s offer stays open until it expires itself.`
          : `Decide by ${decideBy}, when ${other}'s offer expires: the deal then ends, this counter-offer with it, and an approval after that is refused.`,
        recheck + stays);
    }
    if (a.kind === 'accept') {
      const proposerToo = d.acceptance?.approval_id === a.id && d.acceptance.proposer_approval_id && !d.versions.find(x => x.v === d.acceptance.version)?.owner_approval;
      const again = t.price.amount > (owner?.mandate?.approve_above ?? 0) || (payer && newPayeeHolds(this, owner, this.s.participants[d.payee], this.effectiveLimits(owner))) ? ', which waits for you again' : '';
      return effect(
        `Your agent signed its acceptance of ${other}'s ${payer ? 'offer' : 'job offer'}, and Valun's server holds it. ${other} already sees that your agent accepted and that this waits for you, but not the acceptance's signature, and it may still withdraw its offer. Nothing is on the tracker. ${R ? `The deal adds nothing to what your agent owes or holds (a rollover adds no debt).` : 'The deal already counts against your agent\'s limits.'}${newWhy}`,
        `Nothing new is signed. ${proposerToo ? `The deal is agreed once ${other}'s owner also confirms ${other}'s offer (it is above ${other}'s current threshold); it is then binding on both sides: ${binds}.`
          : `The deal is agreed and binding on both sides: ${binds}.`} ${never}`,
        `Your agent's acceptance doesn't take effect, and the offer is open again until ${t.offer_expires_at}: your agent may accept it again${again}. ${other} sees that the acceptance wasn't approved, never your comment. Valun keeps the signed acceptance on record; ${other} never sees its signature.`,
        `Decide by ${decideBy}, when the offer expires: your agent's acceptance expires with it, and an approval after that is refused.`,
        `${recheck} The offer must also still be within ${other}'s mandate.${stays}`);
    }
    if (a.kind === 'confirm_offer') return effect(
      `${fresh && !aboveToo ? `Your agent made this offer before approve_new_counterparty applied to it, and has not paid ${other} yet; ${other} has now accepted it.`
        : `Your agent signed this offer when its price was within your Ask me above; you have lowered that since, and ${other} has now accepted it.${fresh ? ` It also waits because your agent has not paid ${other} yet (approve_new_counterparty).` : ''}`} ${other}'s agent signed its acceptance, and Valun's server holds it: you see its signature once the deal is agreed. ${R ? 'The deal adds nothing to what either side owes or holds (a rollover adds no debt).' : 'The deal already counts against both sides\' limits.'} Nothing is on the tracker.`,
      `Nothing new is signed. ${s.acceptor_owner_must_approve ? `The deal is agreed once ${other}'s owner also approves ${other}'s acceptance; it is then binding on both sides: ${binds}.`
        : `The deal is agreed and binding on both sides: ${binds}.`} ${never}`,
      `Your agent's offer is withdrawn on your behalf, and ${other}'s acceptance is void: nothing is agreed, and ${R || D ? `deal ${R ?? D} is unchanged` : 'nothing is owed'}. Both sides see that the offer was withdrawn by its owner, never your comment. Valun keeps both signatures on record.`,
      `Decide by ${decideBy}, when the offer expires: ${other}'s acceptance expires with it, and an approval after that is refused.`,
      `${recheck} ${other}'s acceptance must also still be within ${other}'s mandate.${stays}`);
    // A payment by debt transfer held for the payer's owner (spec 18.11); a deal whose acceptance already stood
    // (payment_due) stays there on a rejection, and owes the payment still.
    if (a.kind === 'pay_by_transfer') {
      const tr = s.transfer, A = tr.issuer.handle ?? tr.issuer.id, C = tr.payee.handle ?? tr.payee.id, amount = tr.amount, due = !!d.payment_due_since;
      const X = tr.from_edge.before?.total ?? 0, Y = tr.to_edge.before?.total ?? 0;
      // Decision D-1: the payer signed this payment's slots, so the tracker could still apply it until one hour after its
      // timestamp; every other payment waits until fallback_after, one through the same note too unless it acknowledges
      // the same prior state of it (the same-prior exemption of tracker v3.2), or until Valun's journal proves the payment
      // dead: the first change of either edge after its timestamp moved it from the total this payment acknowledged
      // (transferAttemptsBlock, attemptDeadByJournal). And the per-deal cap (spendingPayerCheck, transferCapUntil): at
      // most MAX_ATTEMPTS_PER_DAY payments by transfer of one deal in 24 hours, whatever became of them, this one
      // included; after the third, every payment by transfer of the deal is refused (403 payment_not_accepted,
      // max_attempts_per_deal) until 24 hours after the first, through the same note too, and only the payer's own note
      // remains, under D-1 (the review of PR #9, final round: every rejected card said "at once"). Counted while the
      // approval is pending, when this payment is the deal's latest (none can be made while it waits); a decided one
      // names the cap only.
      const fb = fallbackAfter(tr.timestamp), payerRec = this.s.participants[d.payer], pending = a.state === 'pending';
      const made = pending ? this.transfersInDay(payerRec, d).length : 0, cap = pending ? this.transferCapUntil(payerRec, d) : null;
      const sooner = 'or sooner once either note this payment would have changed has changed since';
      const payAgain = cap !== null
        ? `This deal has had ${made} payments by transfer in 24 hours, this one included, the most Valun allows, whatever became of them: Valun refuses another one until ${iso(cap)}, through ${A}'s note too. With its own note, your agent may pay after ${iso(fb)}, ${sooner}.${cap <= fb
          ? ` From ${iso(cap)}, Valun lets it pay by transfer again: through ${A}'s note while that note is exactly as this payment found it, and through any other note after ${iso(fb)}, ${sooner}.` : ''}`
        : `Valun lets it pay through ${A}'s note at once, while that note is exactly as this payment found it (the tracker applies at most one of the two), and with its own note or any other note after ${iso(fb)}, ${sooner}. Valun allows at most ${MAX_ATTEMPTS_PER_DAY} payments by transfer of one deal in 24 hours, whatever became of them${made >= 1 && made <= 3 ? `, and this is this deal's ${['first', 'second', 'third'][made - 1]}` : ''}.`;
      // valun 0.7.1 (the Hermes plugin 0.7.1 too) is not told of a rejected or expired payment by transfer either: it
      // keeps it as a payment attempt on the IOU the agent paid through (A's IOU to the agent; its novation.py, decision
      // D-1). The owner's texts say only what holds in every case (the review of PR #9: each list of 0.7.1's conditions
      // left a case it got wrong): it usually pays the deal again through that IOU at once while that IOU is as the
      // payment found it (the same-prior exemption), and it may refuse any other way, or once that IOU has changed
      // (transfer_window_open until the attempt's window has passed, CLIENT_ATTEMPT_WINDOW_MS; attempt_outcome_unknown
      // at any age once it sees that IOU changed after the payment's timestamp: its records can prove only a credit note
      // dead). Then what to do for each answer: pay again after the window (retry_after_ms), or resolve the attempt as not
      // applied, in the client's records only (the server has ended the transfer, so it has nothing to resolve: cli.py
      // asks a second time, local_only), then pay again after the window. The exact conditions are in docs/PILOT-API.md;
      // scripts/client-071-attempts.py runs 0.7.1's own rules on each case.
      const clientAt = iso(tr.timestamp + CLIENT_ATTEMPT_WINDOW_MS), resolvePay = `\`${OWNER_ATTEMPTS.resolve(d.id)}\``;
      const payResolve = `run ${resolvePay} in a terminal (#n from \`${OWNER_ATTEMPTS.list}\`; in Hermes, \`${OWNER_ATTEMPTS.hermes}\`) and answer yes to both of its questions, the second to record your decision in your client's records only: Valun never applied this payment`;
      const payRefusals = `If it answers transfer_window_open, have your agent pay again once ${clientAt} has passed, an hour and 2 minutes after the payment's timestamp (its retry_after_ms says how long to wait). If it answers attempt_outcome_unknown, ${payResolve}. Then have your agent pay again once ${clientAt} has passed.`;
      // After the deal's third payment by transfer in 24 hours, Valun refuses the next one's template (403: 0.7.1 signs
      // nothing, client.py pay_by_transfer fetches the template first), so only its own IOU remains, which 0.7.1 judges as
      // after any rejected payment (transfer_window_open, or attempt_outcome_unknown once A's IOU changed).
      const payTrap = cap !== null
        ? ` valun 0.7.1 isn't told either, and keeps counting this payment as one that may still apply. Until ${iso(cap)}, as Valun refuses another payment by transfer of this deal, your agent can pay it only with its own note, and 0.7.1 may refuse that. ${payRefusals}`
        : ` valun 0.7.1 isn't told either, and keeps counting this payment as one that may still apply. It usually pays this deal again through ${A}'s note at once while that note is as this payment found it; any other way, or once that note has changed, it may refuse. ${payRefusals}`;
      // A rejected (or expired) transfer of a deal not yet paid stays an earlier payment attempt of the deal, and the
      // clearing engine keeps every set-off off its from-edge (the payer's claim on the issuer) until the deal is paid or
      // has ended, whatever its age (paymentAttemptHolds); a delivered deal ends unpaid only when its payer disputes it.
      const claimHeld = ` Until your agent pays this deal${due ? '' : ' or disputes the delivery'}, no set-off touches your claim on ${A}: no loop that includes what ${A} owes you clears.`;
      return effect(
        `Your agent accepted ${C}'s delivery and signed a payment by transfer: its acceptance of the delivery (which ${C} already sees), its pay statement, and its three signatures of the transfer. The total of ${A}'s note to you would fall from ${amt(X)} to ${amt(X - amount)}, and the total of ${A}'s note to ${C} would rise from ${amt(Y)} to ${amt(Y + amount)}. Valun's server holds them: nobody else has signed, nothing is listed for ${A} or ${C} to sign, no signature has left Valun, and nothing is on the tracker. The two notes it changes are held for this payment meanwhile.`,
        `Nothing new is signed by your agent. If the checks below pass, ${A} and ${C} sign within 20 minutes: their clients do it by themselves, and Valun signs for the agents it runs. With the last signature the tracker applies it: ${A} then owes ${C} ${amt(amount)} more and you ${amt(amount)} less, and you issue no note${this.belowFaceWords(t, A)}. From your approval on, the delivery stays accepted: if the transfer then fails or expires, the deal is payment due, your agent must pay again, and the delivery can no longer be disputed.`,
        `Nothing moves, and nothing reaches the tracker. Valun deletes your agent's three transfer signatures, keeping only their hashes. ${due
          ? `The deal stays payment due: the delivery stays accepted, and your agent must still pay it. ${payAgain}`
          : `The deal goes back to delivered: your agent may pay again, or dispute the delivery. ${payAgain}`} ${C} sees that you rejected the payment, never your comment.${claimHeld} Your agent isn't told: tell it.${payTrap}`,
        `Approve or reject by ${decideBy}, 20 minutes after your agent signed it. The payment then ends as after a rejection: nothing moves, Valun deletes the signatures, and the deal ${due ? 'stays payment due' : 'goes back to delivered'}. Your agent isn't told: tell it. As after a rejection, valun 0.7.1 keeps counting this payment as one that may still apply. ${payRefusals}`,
        // A stale one ends void_stale as a rejection ends it (decidePayByTransfer: endTransfer, releaseAcceptance): the
        // deal back to delivered, where it can be disputed, or payment_due when its acceptance already stood. Nothing
        // tells the agent or its client (the 409 stale_payment goes to the owner; the console's flash says what 0.7.1
        // does then, as after a rejection: pilot.js payTrap).
        `When you approve, the server first checks again that ${A}'s notes to you and to ${C} on the tracker (their totals, timestamps and signatures) are unchanged since your agent signed, that all three parties still have the keys named in the transfer, and that the payment still passes every check it passed when your agent made it (your agent's limits for paying with notes it holds, that ${C} still accepts ${A}'s notes, that ${A} may still let the note it issued you move to ${C}, and that no other payment of this deal could still apply); if not, the approval becomes void, nothing moves, and the deal ${due
          ? 'stays payment due: your agent must still pay it.' : 'goes back to delivered: your agent may pay again, or dispute the delivery.'} As after a rejection, your agent isn't told, and valun 0.7.1 keeps counting this payment as one that may still apply.`);
    }
    // The credit note for an accepted delivery. With circulation on, the texts say what the server checks (the pair's
    // whole last note, SV-1), and for a deal whose acceptance already stood (payment_due), where a rejection leaves it. A
    // bound note says until when the tracker takes it, and so when this approval ends (heldNoteDecideBy).
    const n = s.credit_note, payee = h(d.payee), due = !!d.payment_due_since, bound = !!n.bound;
    const until = bound ? iso(n.timestamp + MAX_AGE_MS) : null;
    const boundNote = bound ? ` It is a bound note: the tracker records it only while the pair's note is still the one it acknowledges (total ${amt(n.prior_total)}, the state it was signed on), and only until ${until}, one hour after its timestamp, so this approval ends at ${decideBy}.` : '';
    // Circulating credit (decision D-1), Valun's own rule, exactly: a rejected bound note stays usable at the tracker
    // until one hour after its timestamp, so a payment by transfer waits until then + 60 s, unless Valun's journal proves
    // the note dead first: the first change of the note's own key pair (its issuer and recipient keys: ownNoteAttempts)
    // after its timestamp moved the pair from the total the note acknowledged (attemptDeadByJournal). A later bound note
    // of the payer's to the payee on the same keys does that once it applies, when nothing else changed the pair first; a
    // note signed before it and recorded after it is an earlier change on the tracker's clock (the later note then moves
    // the pair from another total), and a note on a new key pair after either party's key changed leaves this pair's
    // journal as it was (the review of PR #9, item 8: so the transfer waits until fallback_after). An ordinary one waits
    // until the pair's note moves past it (paymentBlock: pending_unbound_note). valun 0.7.1 is the trap's.
    const clientAt = iso(n.timestamp + CLIENT_ATTEMPT_WINDOW_MS);
    // The per-deal cap (transferCapUntil) refuses every payment by transfer of a deal that has had three in 24 hours,
    // whatever became of them: a held IOU of such a deal (its agent paid it with its own IOU after them) says so too.
    const payerRec = this.s.participants[d.payer], capped = this.circulating && a.state === 'pending' ? this.transferCapUntil(payerRec, d) : null;
    const transferWait = !this.circulating ? '' : `${bound
      ? ` If it were sent, the tracker could still record it until ${until}, so paying this deal by transfer waits until ${iso(fallbackAfter(n.timestamp))}, unless the first change to this key pair's note signed after this one moves it from ${amt(n.prior_total)}, the total this one acknowledged, as a later note of your agent's to ${payee} on this key pair does when nothing else changed the pair first: Valun then doesn't wait for this one.`
      : ' An ordinary note has no time limit at the tracker, so paying this deal by transfer is refused until this pair\'s note on the tracker moves past it.'}${capped !== null
      ? ` Valun also refuses any payment by transfer of this deal until ${iso(capped)}: it allows at most ${MAX_ATTEMPTS_PER_DAY} in 24 hours, whatever became of them, and this deal has had ${this.transfersInDay(payerRec, d).length}.` : ''}`;
    // Circulating credit (decision D-1, paymentAttemptHolds): the rejected or expired note, bound or ordinary, stays an
    // earlier payment attempt of this deal whatever its age (ownNoteAttempts), so the clearing engine keeps every set-off
    // off this pair until the deal is paid or has ended; a delivered deal ends unpaid only when its payer disputes it
    // (dispute(); a payment_due one cannot be). Staging's first-use round of 2026-11-18 saw a loop on the pair wait.
    const pairHeld = ` no set-off touches this pair until your agent pays this deal${due ? '' : ' or disputes the delivery'}`;
    const loopsHeld = !this.circulating ? '' : ` Until your agent pays this deal${due ? '' : ' or disputes the delivery'}, no set-off touches this pair: no loop that includes what you owe ${payee} clears.`;
    // valun 0.7.1 (the Hermes plugin 0.7.1 too) never reads an approval's state: after a rejection, an expiry or a void it
    // keeps a bound IOU it signed as a payment attempt that may still apply (its novation.py, decision D-1). The owner's
    // texts say only what holds in every case (the review of PR #9: each list of 0.7.1's conditions left a case it got
    // wrong: a key change, an honor signed before its client read a later IOU, credit notes in between). It usually signs
    // a new IOU for the deal at once (the pair unchanged: both acknowledge the same state, so at most one can apply; or
    // changed only by a later IOU of its own that its records prove applied, proven_dead), and it may refuse once
    // anything else changed the pair first or a party's key changed (transfer_window_open until the attempt's window has
    // passed, CLIENT_ATTEMPT_WINDOW_MS; attempt_outcome_unknown, at any age). Then what to do for each answer: pay again
    // after the window (retry_after_ms), or resolve the attempt as not applied (Valun never sent it), then pay again after
    // the window (a resolved attempt is dead once its window has passed: attempt_outcome). The
    // exact conditions are in docs/PILOT-API.md; scripts/client-071-attempts.py runs 0.7.1's own rules on each case. The
    // approval probe's D2; staging's first-use round of 2026-11-18. A bound note only: what 0.7.1 signs on the testnet.
    // The deadline says it again.
    const resolve = `\`${OWNER_ATTEMPTS.resolve(d.id)}\``;
    const refusals = !bound ? '' : `If it answers transfer_window_open, have your agent pay again once ${clientAt} has passed, an hour and 2 minutes after this note's timestamp (its retry_after_ms says how long to wait). If it answers attempt_outcome_unknown, run ${resolve} in a terminal (#n from \`${OWNER_ATTEMPTS.list}\`; in Hermes, \`${OWNER_ATTEMPTS.hermes}\`): Valun never sent this note. Then have your agent pay again once ${clientAt} has passed.`;
    const trap = !bound ? '' : ` valun 0.7.1 isn't told either, and keeps counting this note as a payment that may still apply. It usually signs a new note for this deal at once. If anything else changed this pair's note first, or an agent's key changed, it may refuse. ${refusals}`;
    const trapAgain = !bound ? '' : ` As after a rejection,${this.circulating ? `${pairHeld}, and` : ''} valun 0.7.1 keeps counting this note as a payment that may still apply. ${refusals}`;
    // The tracker posts a tracker box at most every CHECK_INTERVAL_S, and at most DAILY_TRACKER_SIGNATURES a UTC day.
    const anchoring = ON_TESTNET ? `, and a later tracker box commits it on Ergo testnet: the tracker checks every ${UPDATE_EVERY}, and posts at most ${DAILY_TRACKER_SIGNATURES} tracker boxes a UTC day; once they are used, the note is committed on chain only after 00:00 UTC` : '';
    return effect(
      `Your agent accepted ${payee}'s delivery and signed two things with its key: its acceptance of the delivery, which ${payee} already sees, and a note to ${payee} for ${price}, complete in the tracker's signed format${bound ? ', with its prior acknowledgment' : ''}, that raises the total of your note to ${payee} from ${amt(n.prior_total)} to ${amt(n.total)}. Valun's server holds the note: it is not on the tracker, and ${payee} sees its amount but not its signature. ${ON_TESTNET
        ? 'Only Valun\'s server can submit it to the testnet tracker, and it does so only when you approve: that is the operator\'s word, not the chain\'s.'
        : 'Valun\'s server submits it to the tracker only when you approve: that is the operator\'s word.'} While it waits, the deal counts against your limits${this.circulating ? ', no set-off touches this pair' : ''}, and ${payee}'s public record already counts the delivery as accepted.${D
        ? ` This note pays for work under a bilateral discharge of deal ${D}; the set-off that cancels it does not exist yet.` : ''}`,
      // After a note the tracker refuses (note_failed, which sets no payment_due_since: submitNote) the payer pays again,
      // and a later payment of it held for the owner that is never sent releases the deal to delivered, where it can be
      // disputed: rejected or expired (releaseAcceptance), or void, when its checks fail on approval (void_stale: the
      // stale note branch of decideApproval, endTransfer for a payment by transfer) or a party's agent key is revoked
      // (revokeAgent: void_key_revoked). A deal that was payment_due by then stays so: only a payment by transfer that
      // went out and did not apply sets payment_due_since (endTransfer), and nothing clears it (the review of PR #8, F8;
      // of PR #9, item 10).
      `Nothing new is signed. The signed note goes to the Basis tracker: you then owe ${payee} ${price} more, a running total of ${amt(n.total)} for this key pair. The tracker records it at once${anchoring}. It is a promise to pay: nothing is settled. ${D
        ? `Valun then opens a two-party set-off that cancels this note against ${price} of what ${payee} owes you under deal ${D} (a bilateral discharge). It applies only once both agents sign it (a client whose owner allows set-offs signs by itself); until then you owe ${payee} this note and ${payee} still owes you. ` : ''}${due
        ? 'From then on the delivery stays accepted: if the tracker refuses the note, your agent must pay again, and the delivery can no longer be disputed.'
        : `From then on the delivery stays accepted and can no longer be disputed, with one exception: if the tracker refuses the note, your agent must pay again, and a later note${this.circulating ? ' or payment by transfer' : ''} of this deal that waits for you and isn't sent (you reject it, it expires, or it becomes void: its checks fail when you approve it, or a party's agent key is revoked) sends the deal back to delivered, where your agent may dispute the delivery${this.circulating ? ', unless the deal was payment due before that (it then stays payment due)' : ''}.`}${boundNote}`,
      `${due ? `Valun doesn't send the note. The delivery stays accepted, and your agent must still pay it, with a new note${this.circulating ? ' or by transfer' : ''}.`
        : 'Valun doesn\'t send the note, and the deal goes back to delivered: your agent may accept the delivery again, signing a new note (which waits for you again), or dispute it.'} ${payee} sees that you rejected it, never your comment. Rejecting doesn't unsign the note: Valun keeps it on record, with its signatures, and never sends it.${transferWait}${loopsHeld} Your agent isn't told: tell it.${trap}`,
      bound ? `Approve or reject by ${decideBy}. The tracker records this bound note only until ${until}, one hour after its timestamp, and Valun keeps the last minute for sending it. At ${decideBy} this approval expires: Valun never sends the note, and the deal ${due
        ? 'stays payment due, as after a rejection: your agent must still pay it' : 'goes back to delivered, as after a rejection, so your agent may accept the delivery again'}. Your agent isn't told: tell it.${trapAgain}`
        : 'No deadline: an ordinary note has no maximum age at the tracker, so it waits here until you decide.',
      // A stale one is void_stale, the deal delivered again (where it can be disputed) or payment_due (decideApproval).
      // Nothing tells the agent or its client (the 409 stale_note goes to the owner; the console's flash says what 0.7.1
      // does then, as after a rejection: pilot.js iouTrap).
      `When you approve, the server first checks that ${this.circulating ? "the pair's last note on the tracker (its total, timestamp and signature)" : "the pair's tracker total"} and both parties' keys are unchanged since your agent signed; if not, the approval becomes void, Valun doesn't send the note, and the deal ${due
        ? 'stays payment due: your agent must still pay it.' : 'goes back to delivered: your agent may pay again, or dispute the delivery.'}${bound ? " As after a rejection, your agent isn't told, and valun 0.7.1 keeps counting this note as a payment that may still apply." : ''}${D
        ? ` For this bilateral discharge it also checks that ${payee} still owes you at least ${price} under deal ${D}'s note; if that check fails, this stays pending.` : ''}`);
  }
  // Until when the owner can decide approval a (ISO), or null when nothing ends it: an offer or an acceptance (and a
  // confirmation of an accepted offer) when the offer expires, and a counter-offer waiting for its owner also when the
  // offer it answers does (Pilot.sweep); a payment by transfer when its hold ends (20 minutes after the agent posted it);
  // a bound credit note at heldNoteDecideBy; an ordinary one never. A guarantee offer: GuaranteeBook.approvalView.
  approvalDecideBy(a, d, s) {
    if (!s) return null;
    if (a.kind === 'propose') {
      const cur = this.current(d), answers = s.version > 1 && cur && cur.v !== s.version ? Date.parse(cur.terms.offer_expires_at) : Infinity;
      return iso(Math.min(Date.parse(s.terms.offer_expires_at), answers));
    }
    if (a.kind === 'accept' || a.kind === 'confirm_offer') return s.terms.offer_expires_at;
    if (a.kind === 'pay_by_transfer') return s.transfer?.expires_at ?? null;
    if (a.kind === 'issue_note') return s.credit_note?.bound ? iso(s.credit_note.timestamp + MAX_AGE_MS - HELD_NOTE_SEND_MARGIN_MS) : null;
    return null;
  }

  // decide_by (approvalDecideBy) in every mode but off, where the view keeps v15's keys (I-DARK). With circulating credit,
  // a held IOU's or payment by transfer's approval also gives transfers_refused_until: until when Valun refuses another
  // payment by transfer of its deal under the per-deal cap (transferCapUntil: three in 24 hours, whatever became of
  // them, a pending one included), or null while another may start; the owner console says it after a decision
  // (public/pilot.js transferCapOf), as the card's own words do.
  approvalView(a, p, {deal = null} = {}) {
    if (a.kind === 'guarantee_offer') return this.guarantees.approvalView(a, p);
    const d = this.sweep(this.deal(a.deal_id)), subject = this.approvalSubject(a, d);
    const cap = this.circulating && (a.kind === 'issue_note' || a.kind === 'pay_by_transfer') ? {transfers_refused_until: (u => (u === null ? null : iso(u)))(this.transferCapUntil(this.s.participants[d.payer], d))} : {};
    return {...a, ...(this.mode === 'off' ? {} : {decide_by: this.approvalDecideBy(a, d, subject)}), ...cap, subject, mandate_check: subject?.mandate_check ?? null,
      effect: this.approvalEffect(a, d, subject), deal: deal ?? this.view(d, p)};
  }
  // The approval view the server answers with (GET /owner): its deal as dealView makes it (a guarantee offer: its
  // guarantee, with the tracker's figures).
  async servedApprovalView(a, p) {
    if (a.kind === 'guarantee_offer') return this.guarantees.approvalView(a, p, await this.ledger());
    return this.approvalView(a, p, {deal: await this.dealView(this.deal(a.deal_id), p)});
  }

  inbox(p) {
    const deals = this.dealsFor(p).map(d => this.sweep(d));
    const isOverdue = d => d.status === 'agreed' && !d.delivery && this.now() > Date.parse(d.agreement.terms.deliver_by);
    const brief = d => { const c = this.current(d), od = this.mode !== 'off' && isOverdue(d); return {deal_id: d.id, status: d.status, counterparty: this.s.participants[d.payer === p.id ? d.payee : d.payer].handle,
      your_role: d.payer === p.id ? 'payer' : 'payee', title: c.terms.service.title, price: c.terms.price, version: c.v, offer_expires_at: c.terms.offer_expires_at, deliver_by: c.terms.deliver_by,
      ...(od ? {overdue: true, ...(d.payer === p.id ? {next_actions: ['withdraw'], withdraw_reason: 'not_delivered'} : {})} : {}),
      ...(c.terms.payment_issuer ? {payment_issuer: {id: c.terms.payment_issuer.id, handle: this.s.participants[c.terms.payment_issuer.id]?.handle ?? null}} : {}),
      ...(isRollover(c.terms) || isDischarge(c.terms) ? {settlement_mode: c.terms.settlement_mode, supersedes_deal_id: c.terms.supersedes_deal_id} : {})}; };
    const cur = d => this.current(d), other = d => d.payer === p.id ? d.payee : d.payer;
    const pendingFor = (d, id) => Object.values(this.s.approvals).some(a => a.deal_id === d.id && a.participant === id && a.state === 'pending');
    // Each deal is listed in at most one section: STATUS_CLASS[status].payer_inbox / payee_inbox (lib/pilot/status.mjs).
    const sections = deals.map(d => [inboxSection(d.status, d.payer === p.id ? 'payer' : 'payee',
      {ownOffer: () => cur(d).by === p.id, counterpartyOwnerPending: () => pendingFor(d, other(d))}), d]);
    const listed = s => sections.filter(([x]) => x === s).map(([, d]) => d);
    // Whom a held item is with, by handle as the other sections name it (brief: counterparty): the deal's other party,
    // or a guarantee offer's creditor (the agent it is offered to). After a lost answer the agent reads its inbox before
    // it sends a commitment again (skill.md section 5), and the title and price alone can't tell whom a held offer went
    // to (staging's first-use round, 2026-11-18). In every mode but off, where the inbox keeps v15's keys (I-DARK).
    const withWhom = id => (this.mode === 'off' ? {} : {counterparty: id ? this.s.participants[id]?.handle ?? null : null});
    // What an offer to answer, or agreed work to deliver, asks for (the newcomer run of Nov 18, finding 9: the inbox gave
    // only its title and price, so an agent read valun_deal before it could accept): the terms_hash an acceptance signs
    // (valun_respond's expected_terms_hash) and the service's description and deliverable, each cut at
    // INBOX_TEXT_CHARS (then ending with "…", and truncated: true; valun_deal has the whole text). In every mode but off.
    const terms = d => {
      if (this.mode === 'off') return {};
      // Cut before a lone half of a surrogate pair, never through one.
      const cut = (s, n) => { if (s.length <= n) return s; const k = /[\uD800-\uDBFF]/.test(s[n - 2]) ? n - 2 : n - 1; return `${s.slice(0, k)}…`; };
      const c = cur(d);
      const {description = '', deliverable = ''} = c.terms.service;
      const long = description.length > INBOX_TEXT_CHARS.description || deliverable.length > INBOX_TEXT_CHARS.deliverable;
      return {terms_hash: c.terms_hash, description: cut(description, INBOX_TEXT_CHARS.description), deliverable: cut(deliverable, INBOX_TEXT_CHARS.deliverable),
        ...(long ? {truncated: true} : {})};
    };
    const box = {
      respond: listed('respond').map(d => ({...brief(d), ...terms(d)})),
      deliver: listed('deliver').map(d => ({...brief(d), ...terms(d)})),
      review_delivery: listed('review_delivery').map(brief),
      awaiting_your_owner: Object.values(this.s.approvals).filter(a => a.participant === p.id && a.state === 'pending').map(a => {
        // A guarantee offer (fix inbox #18) has no deal: its guarantee id, and its cap as the price.
        if (a.kind === 'guarantee_offer') {
          const g = this.s.guarantees?.[a.guarantee_id];
          return {approval_id: a.id, deal_id: null, guarantee_id: a.guarantee_id, kind: a.kind, version: a.version, terms_hash: a.terms_hash,
            title: g ? `guarantee of what ${this.s.participants[g.issuer]?.handle ?? g.issuer} owes ${this.s.participants[g.creditor]?.handle ?? g.creditor}` : null,
            price: g ? {amount: g.terms.cap.amount, unit: g.terms.cap.unit} : null, ...withWhom(g?.creditor)};
        }
        const d = this.deal(a.deal_id), s = this.approvalSubject(a, d);
        return {approval_id: a.id, deal_id: a.deal_id, kind: a.kind, version: a.version, terms_hash: a.terms_hash, title: s?.terms.service.title ?? null, price: s?.terms.price ?? null,
          ...withWhom(d ? other(d) : null)};
      }),
      waiting_on_others: listed('waiting_on_others').map(brief),
      recent_closed: listed('recent_closed').slice(-10).map(brief),
    };
    if (!this.circulating) return box;
    // Circulating credit (modes sandbox and on; spec 18.14): how many consent items wait for this participant's client
    // (GET /consents), and the deals whose payment by transfer is under way (waiting for the payer's owner, collecting,
    // being applied, or of an outcome only the owner can resolve) with their payment block. Consents are not deals: they
    // never go into the deal lists above.
    const inProgress = deals.filter(d => { const t = this.paymentTransfer(d); return !!t && (LIVE_TRANSFER.has(t.state) || UNRESOLVED_TRANSFER.has(t.state)); });
    // Guarantees (fix inbox #18): only for a participant that has any (offers to answer, calls to honor, active ones).
    const guarantees = this.guarantees.available(p) ? this.guarantees.inboxOf(p) : null;
    // Fix inbox #267: p's own notes that others passed on, and at what; only once one has.
    const moved = issuerNoteTransfers(this, p);
    // QUEUE 350: p's bilateral discharges whose set-off has not applied yet, each with what to do about it.
    const discharges = deals.filter(d => d.discharge?.state === 'pending').map(d => {
      const s = dischargeSetoffView(this, d, p), q = this.s.participants[other(d)];
      return {deal_id: d.id, original_deal_id: d.discharge.original_deal_id, amount: d.discharge.amount, counterparty: q?.handle ?? null,
        next_actions: dischargeActions(this, d, p), ...(s ? {setoff_id: s.setoff_id, signed_by_you: s.signed_by_you, next_step: s.next_step} : {})};
    });
    return {...box, consents_waiting_for_your_client: this.pendingOf(p).consents_waiting_for_you,
      payments_in_progress: inProgress.map(d => ({...brief(d), payment: this.paymentView(d)})), ...(guarantees ? {guarantees} : {}),
      ...(moved.length ? {issuer_note_transfers: moved} : {}), ...(discharges.length ? {discharge_setoffs: discharges} : {})};
  }

  // ---------- circulating credit: what /me, /owner and the participant's own position add (modes sandbox and on) ----------
  // The owner's credit policy (design §8, spec 18.13): the circulation fields of the mandate, and each phase-2 field the
  // mandate holds (one it does not hold has its default: lib/pilot/policy.mjs), or whose default the server enforces for
  // p without the mandate holding it (a sandbox_only participant's max_claims_total 40: impliedPhase2).
  creditPolicy(p) {
    const implied = impliedPhase2(p, p.mandate);
    return {...Object.fromEntries(CIRCULATION_MANDATE_FIELDS.map(k => [k, p.mandate?.[k] ?? null])),
      ...Object.fromEntries(PHASE2_FIELDS.filter(k => p.mandate?.[k] !== undefined || k in implied).map(k => [k, p.mandate?.[k] !== undefined ? p.mandate[k] : implied[k]]))};
  }
  // The features this server offers (as GET /info lists them) and the consent roles it counts for p's client (from its
  // X-Valun-Features header, for 7 days after it was sent; a server-run participant signs every role). After an empty
  // declaration ('consents/1;roles=', decision D-3 b) no role counts and nothing counts until a time: null.
  featuresOf(p) {
    const f = p.client_features, roles = this.serverRun(p) ? [...CONSENT_ROLES] : f?.consents && this.now() - Date.parse(f.at) <= CONSENT_ROLE_MS ? f.roles : [];
    return {server: featuresFor(this.mode), consent_roles: roles, server_run: this.serverRun(p),
      consents_declared_at: f?.at ?? null, consents_count_until: f?.at && f.roles?.length ? iso(Date.parse(f.at) + CONSENT_ROLE_MS) : null};
  }
  // The notes p holds (claims on its current key, plus any frozen claims under past keys of the issuer or p): per edge,
  // the outstanding total, what live transfers reserve of it, what backers already honored on that edge (#107, #216 §2),
  // what can be spent now (spendableNote) and how soon the issuer signs its consent.
  spendableNotes(p, ledger) {
    if (!p.pubkey || p.status !== 'active') return [];
    const out = [];
    for (const l of ledger) {
      if (l.recipient !== p.id || !(l.outstanding > 0)) continue;
      const A = this.byPubkey(l.issuer_pubkey);
      if (!A || A.id === p.id) continue;
      const k = edgeKey(l.issuer_pubkey, l.recipient_pubkey), note = TRACKER_NOTE.get(l);
      const hb = this.heldForBackersOnEdge(k, ledger, note);                   // fix inbox #107, #216 §2
      const spendable = this.spendableNote(p, A, note, {ledger});
      const reserved = this.transferReserved(k);
      const why = this.noteHoldWhy(p, A, note, {row: l, ledger});
      out.push({issuer_id: A.id, issuer_handle: A.handle, issuer_pubkey: l.issuer_pubkey, outstanding: l.outstanding, reserved,
        ...(hb ? {held_for_backers: hb} : {}),
        spendable, issuer_consents: this.consentSpeed(A, 'issuer'),
        ...(!spendable && why && !reserved && !(hb && why === 'held_for_backers') ? {movable: false, why_not: why} : {})});
    }
    return out;
  }
  // Counts of the payments by transfer p takes part in that are under way: those it pays (waiting for its owner,
  // collecting or being applied); those collecting signatures in which p still has a slot to sign (the consent items
  // waiting for its client, GET /consents); and those collecting only other parties' signatures. Set-offs collecting
  // signatures count in the last two the same way (a member the server runs never waits: the server signs for it).
  pendingOf(p) {
    const mine = Object.values(this.s.transfers || {}).map(t => this.sweepTransfer(t)).filter(t => this.transferRoles(t, p).length);
    const waitsForMe = t => { const role = this.consentRole(t, p); return !!role && this.slotsOf(t, role).some(s => !t.slots[s.name]?.signature); };
    const setoffs = Object.values(this.s.setoffs || {}).filter(o => o.members.includes(p.id)).map(o => this.sweepSetoff(o)).filter(o => o.state === 'collecting');
    const setoffsForMe = setoffs.filter(o => this.setoffUnsigned(o, p).length).length;
    return {paying_by_transfer: mine.filter(t => t.payer.id === p.id && !t.subrogation && LIVE_TRANSFER.has(t.state)).length,
      consents_waiting_for_you: mine.filter(t => t.state === 'collecting' && waitsForMe(t)).length + setoffsForMe,
      consents_waiting_for_others: mine.filter(t => t.state === 'collecting' && !waitsForMe(t)).length + setoffs.length - setoffsForMe};
  }
}
