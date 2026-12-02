// Guarantees (fix inbox #18; docs/BACKING-DESIGN.md, "Built: the guarantee"): a backer's signed promise to pay, up to a
// cap, what one issuer still owes one creditor on the tracker, if the creditor calls after the due time and before the
// expiry. Circulation modes sandbox and on, between participants circulating credit is on for (Pilot.circulationFor).
//
// The terms (protocol valun-guarantee/1) are signed by the backer (statement guarantee-offer) and accepted by the
// creditor (guarantee-accept). The issuer is named and sees the guarantee, but does not sign: a guarantee changes
// nothing the issuer owes.
//   {protocol, network, tracker_nft_id, denomination, guarantee_id, nonce, backer {id, pubkey}, issuer {id, pubkey},
//    creditor {id, pubkey}, cap {amount, unit}, covers 'issuer_debt_to_creditor', due_at, expires_at,
//    honor_within_hours, offer_expires_at, note}
// What it covers: what the issuer owes the creditor on the tracker when the creditor calls (every key either has had;
// outstanding = recorded minus redeemed), up to the cap in all. A call claims at most what is still owed less what
// earlier calls claimed, so a creditor that was repaid has nothing to call, and repayment after a call makes the call
// lapse (it would pay more than is owed); the creditor may then call again for what is left.
// The remedy is the backer's own IOU: a call (the creditor's signed claim of an amount) is honored by the backer's credit
// note to the creditor for exactly that amount, signed by the backer's key and recorded by the tracker like any note,
// within honor_within_hours. Past that it is overdue, and the record shows it. The issuer's IOU to the creditor stays as
// it is (Basis changes no note without its issuer's signature), but once backers pay, the same amount of it is held (fix
// inbox #107, Pilot.heldForBackers): the server no longer lets the creditor spend, set off or redeem that part, so the creditor
// is not paid twice. Then the backer takes over that part (fix inbox #139, lib/pilot/subrogation.mjs): a transfer of the
// issuer's note from the creditor (or the calling holder) to the backer that all three sign, opened once the holder's
// and the backer's clients sign it by themselves; once the tracker applies it, the call records subrogated_amount, the
// hold and the holder's claim fall by it together, and the issuer owes it to the backer (subrogated_to_backer). What the
// creditor recovers from the issuer beyond the part the backers did not pay, before that, is shown as the backers'
// (recovered_for_backer, with what was subrogated: shown, not enforced).
// On the testnet the backer's note is redeemable against the backer's own tERG reserve, like any of its notes.
//
// What a guarantee is not: a score, or a credit limit Valun grants. The backer's own limits apply to it (its open cap
// counts against max_issue_outstanding), and the creditor's (it counts as a claim the creditor may come to hold on the
// backer); a creditor's min_payer_coverage_pct counts what the guarantees backing a payer to it could pay for the deal
// (backingFor).
//
// State: s.guarantees[vg_...] = {id, terms, terms_hash, backer, issuer, creditor (participant ids), state, offer,
// acceptance, decline, withdrawal, release, calls [...], history, created_at, updated_at}. States:
//   awaiting_owner  the backer's owner approves the offer first (cap above approve_above); only the backer sees it
//   offered         the creditor may accept or decline it; the backer may withdraw it
//   active          accepted; callable from due_at until expires_at
//   expired         past expires_at: no new call (an open call stays to be honored)
//   released        the creditor ended it (open calls void with it)
//   declined, withdrawn, rejected_by_owner, offer_expired   ended before it was accepted
// A call: {id vgc_..., amount, signature, called_at, honor_by, state, owed_at_call, claimed_before, keys?, note?,
// tracker_note?, honored_at?, late?, error?, journal_seq?}, state open | issuing | failed | honored | lapsed | released.
import crypto from 'node:crypto';
import {PilotError, sha256, canonical, termsHash, residueTimestamp, signedText, cleanText} from './core.mjs';
import {ordinaryTimestamp} from '../basis.mjs';
import {BOUND_NOTE_MS, PRIOR_ACK} from './caps.mjs';
import {MAX_AGE_MS} from './novation.mjs';
import {appendEntries, edgeKey, edgeEntries} from './journal.mjs';
import {
  isPortableGuarantee, syncOriginLotRedemptions, redemptionsPending, seedPortableGuarantee,
  holderLotUnits, holderUnclaimedCovered, totalUnclaimedCovered, activeCoveredHolders,
  lotClaimedUnitsForHolder, lotCarriesCover, claimSlices, reservePortableCall, restoreLapsedPortableCall,
  extinguishPaidCover, relinquishHolderCover, reconciledPair, reconciledLotForHolder, portableViolations, ensureOriginLots,
} from './lots.mjs';
import {NETWORK, ON_TESTNET, amt} from './units.mjs';
import {readReserveList, reservesOfKeys, guaranteeReserves, reservesShown, belowRedemptionFloor, redemptionFloor} from './reserves-view.mjs';
import {statusClass} from './status.mjs';
// rollover.mjs imports PilotError from core.mjs and uses it only inside functions (as this module does).
import {isRollover} from './rollover.mjs';
// valun-guarantee/3 (surety.mjs imports PilotError and BACKING_LEVELS and uses them only inside functions).
import {isSurety, validateSurety, startCheck, requireCollateral, observeCollateral, publicObservation, suretyView, suretyWords} from './surety.mjs';
// Subrogation (fix inbox #139): used only inside functions (subrogation.mjs imports core.mjs, which imports this module).
import {unsubrogated, subrogatedOf, subrogationView, subrogationNote, proposeAfterHonor} from './subrogation.mjs';

export const GUARANTEE_PROTOCOL = 'valun-guarantee/1';
export const GUARANTEE_PROTOCOL_V2 = 'valun-guarantee/2';
export const GUARANTEE_PROTOCOL_V3 = 'valun-guarantee/3';
export const GUARANTEE_PROTOCOLS = Object.freeze([GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, GUARANTEE_PROTOCOL_V3]);
// What valun-guarantee/3 terms add to /2's (surety.mjs), and the backing levels this server takes.
export const SURETY_FIELDS = Object.freeze(['backing_level', 'collateral_ref', 'surety_fee']);
export const BACKING_LEVELS = Object.freeze(['promise_only', 'shared_reserve']);
export const GUARANTEE_SCOPES = Object.freeze(['creditor', 'current_holder_of_deal']);
export const COVERS = 'issuer_debt_to_creditor';
// The deal mode (fix inbox #29): the guarantee names the deals it backs (terms.deals, 1 to MAX_DEALS deal ids between the
// issuer as payer and the creditor as payee) and covers only what is unpaid of them.
export const COVERS_DEALS = 'issuer_payment_for_deals';
// Portable deal-note mode (#195b, valun-guarantee/2 scope 'current_holder_of_deal'): covers current FIFO holders of one
// origin deal's issued note up to one conserved cap.
export const COVERS_PORTABLE_DEAL = 'issuer_payment_for_deal';
export const COVERS_MODES = Object.freeze([COVERS, COVERS_DEALS]);
const MAX_DEALS = 10, DEAL_RE = /^vd_[0-9a-f]{16}$/;
// The statuses of a deal that has ended without a note to cover: the deal mode names only deals in none of them (the
// sandbox's creditor checks them again when it answers an offer, lib/pilot/sandbox.mjs).
export const DEAD_DEAL = new Set(['declined', 'expired', 'withdrawn', 'cancelled', 'disputed', 'expired_undelivered', 'rejected_by_owner', 'rolled_over']);
// A rollover deal (#265) never issues a note of its own: the earlier deal it names keeps the note, so a guarantee of a
// deal names that one.
const rolloverNamed = (id, terms) => `deal ${id} is a rollover of deal ${terms.supersedes_deal_id}, so it never issues a note of its own: name deal ${terms.supersedes_deal_id}`;
export const GUARANTEE_FIELDS = Object.freeze(['protocol', 'network', 'tracker_nft_id', 'denomination', 'guarantee_id', 'nonce', 'backer', 'issuer', 'creditor',
  'cap', 'covers', 'due_at', 'expires_at', 'honor_within_hours', 'offer_expires_at', 'note']);
export const PORTABLE_EXTRA_FIELDS = Object.freeze(['scope', 'origin_deal_id', 'allocation']);
// Bounds: due_at at most 60 days ahead (or up to an hour past: callable as soon as it is accepted); between due_at and
// expires_at at least an hour and at most 60 days; an offer open at most 7 days; honored within 1 to 168 hours.
export const GUARANTEE_LIMITS = Object.freeze({max_due_days: 60, due_past_minutes: 60, min_call_window_hours: 1, max_call_window_days: 60, max_offer_days: 7,
  honor_within_hours: Object.freeze([1, 168]), note_max_chars: 500, max_open_offers_per_backer: 10});
const DAY = 864e5, HOUR = 3600e3;
const GID_RE = /^vg_[0-9a-f]{16}$/, CID_RE = /^vgc_[0-9a-f]{16}$/, PID_RE = /^vp_[0-9a-f]{12}$/;
// A guarantee's times: ISO 8601 in UTC, as the clients write them (review F10: Date.parse alone also takes free text and
// times without an offset, read in the server's local time).
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
// What ended an offer that was never accepted (ENDED_UNACCEPTED): also void_key_revoked (review F11).
// Calls that claim part of the cap (a lapsed or released call claims nothing).
const CLAIMING = new Set(['open', 'issuing', 'failed', 'honored']);
const UNHONORED = new Set(['open', 'failed']);
const OPEN_OFFER = new Set(['awaiting_owner', 'offered']);
const ENDED_UNACCEPTED = new Set(['declined', 'withdrawn', 'rejected_by_owner', 'offer_expired', 'void_key_revoked']);
const LIVE_TRANSFER = new Set(['awaiting_owner', 'collecting', 'applying']);
const NOTE_CLOCK_WAIT_MS = 3000;

// The statements each party signs (GET /info guarantee_statements). The call and the honor name the amount, so a
// signature covers exactly that amount of exactly that call.
export const guaranteeStatements = {
  offer: h => `valun-pilot/guarantee-offer/1\n${h}`,
  accept: h => `valun-pilot/guarantee-accept/1\n${h}`,
  decline: (h, reason) => `valun-pilot/guarantee-decline/1\n${h}\n${sha256(reason)}`,
  withdraw: h => `valun-pilot/guarantee-withdraw/1\n${h}`,
  release: h => `valun-pilot/guarantee-release/1\n${h}`,
  call: (h, callId, amount) => `valun-pilot/guarantee-call/1\n${h}\n${callId}\n${amount}`,
  honor: (h, callId, amount) => `valun-pilot/guarantee-honor/1\n${h}\n${callId}\n${amount}`,
};

export const COVERS_TEXT = 'What the issuer owes the creditor on the tracker when the creditor calls (recorded minus redeemed, on every key either has had), up to the cap in all, between due_at and expires_at. A call claims at most what is still owed less what earlier calls claimed. This includes notes issued after the guarantee was accepted: the cap, not what is owed today, is the backer\'s exposure.';
export const COVERS_DEALS_TEXT = 'What the issuer still owes the creditor for the deals the terms name, up to the cap in all, between due_at and expires_at: each deal\'s price once its note is issued, less what the issuer repaid since (set-offs, transfers out and redemptions of its notes to the creditor, which retire the oldest amount owed first), so notes issued after a deal\'s note never count toward it. A call claims at most that less what earlier calls claimed.';
export const COVERS_PORTABLE_TEXT = 'What the issuer still owes the current holders of origin_deal_id\'s credit note (allocated FIFO across partial transfers, set-offs and redemptions), up to one conserved cap across all holders, between due_at and expires_at. Unclaimed covered units plus claiming calls never exceed the cap; set-offs and redemptions retire FIFO units and extinguish their cover without refilling.';
const WHAT_IT_MEANS = `A guarantee is the backer's signed promise to pay the creditor, up to the cap, what the issuer still owes the creditor after due_at, if the creditor calls before expires_at. The backer pays a call with its own note to the creditor for that amount, within honor_within_hours: a note like any other${ON_TESTNET ? ', redeemable on Ergo testnet against the backer\'s tERG reserve if it posted one' : ''}. Once a backer pays, the same amount of the issuer's note is held, so the creditor isn't paid twice: the creditor can't spend, set off or redeem that part (held_for_backers). Then the backer takes over that part of the claim (subrogation): a transfer of the issuer's note from the creditor to the backer, which the issuer, the creditor and the backer all sign. Valun opens it once the creditor's and the backer's clients say they sign it by themselves (the consent role subrogation) and their owners allow set-offs; the issuer's client signs it as any transfer of its own debt. Until the tracker applies it the part stays held, and the issuer's note stays the creditor's. Then the issuer owes that part to the backer instead (subrogated_to_backer): a note, not coins, until the issuer clears it with the backer or the backer redeems it. recovered_for_backer counts that, and what the creditor recovered from the issuer beyond the part the backers did not pay before it, which is only shown. It is not a score and grants no credit limit.`;

// GET /info guarantees: the protocol, supported protocols & scopes, what it covers, the bounds and the statements' meaning.
export const GUARANTEE_INFO = Object.freeze({
  protocol: GUARANTEE_PROTOCOL,
  supported_protocols: GUARANTEE_PROTOCOLS,
  supported_backing_levels: BACKING_LEVELS,
  backing_levels_mean: 'valun-guarantee/3 signs a backing level, a collateral reference and a surety fee. promise_only names no collateral. shared_reserve names a confirmed tERG reserve box of the backer\'s key, which is not locked for the guarantee: every note of that key can draw on it, and its owner can start a refund. collateral_observation is this server\'s fresh read of it, unsigned. dedicated_box is not supported.',
  scopes: GUARANTEE_SCOPES,
  covers: COVERS,
  covers_means: COVERS_TEXT,
  limits: GUARANTEE_LIMITS,
  means: WHAT_IT_MEANS,
  // Wave 32 (WIRE-SPEC section 8): what the clients offer by default for a guarantee of a deal's note (origin_deal_id
  // given): portable deal cover, which follows the note to whoever holds it (valun-guarantee/1 stays as it is).
  recommended_default: Object.freeze({protocol: GUARANTEE_PROTOCOL_V2, covers: COVERS_PORTABLE_DEAL, scope: 'current_holder_of_deal', allocation: 'fifo'}),
});

const iso = t => new Date(t).toISOString();
const isInt = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;
const sum = xs => xs.reduce((a, c) => a + c.amount, 0);
// Fix inbox #139: what calls claim of the holder's debt as it stands on the tracker now. A subrogated call's amount moved
// to its backer with the debt it paid for (subrogation.mjs), so it is part of neither the holder's debt nor its claims:
// it still counts toward the cap (claimed) and toward what backers paid (honored), but not toward what is held for
// backers, what is claimed on the debt or what the holder's units carry (lots.mjs lotClaims leaves it out too).
const sumRetained = xs => xs.reduce((a, c) => a + unsubrogated(c), 0);
const sumSubrogated = xs => xs.reduce((a, c) => a + subrogatedOf(c), 0);
// M-120: an accepted guarantee that ended (released or expired) in one sentence: how it ended (its state, and the
// release reason when its backer closed it: scope_exhausted, zero_covered_debt) and what its backer honored of its cap.
// "Unused" only when no call claims any of it; on an expired one, calls still open stay to be honored (expiry only stops
// new calls), which is said. `claimed` and `honored`: GuaranteeBook claimed and honoredAmount.
const isEnded = g => g.state === 'released' || g.state === 'expired';
function endedWords(subject, g, {claimed, honored}) {
  const how = `${g.state}${g.release?.reason ? `: ${g.release.reason}` : ''}`, cap = `of its ${amt(g.terms.cap.amount)} cap`;
  if (!(claimed > 0)) return `${subject} has ended unused (${how}) with ${amt(0)} honored ${cap}.`;
  const open = Math.max(0, claimed - honored);
  return `${subject} has ended (${how}) with ${amt(honored)} honored ${cap}${open ? `; ${amt(open)} called on it is still to be honored` : ''}.`;
}

export class GuaranteeBook {
  constructor(pilot) { this.pilot = pilot; }
  get P() { return this.pilot; }
  all() { return this.P.s.guarantees || {}; }
  list() { return Object.values(this.all()); }
  now() { return this.P.now(); }

  // ---------- reading ----------
  scopeOf(g) { return g?.terms?.scope ?? 'creditor'; }
  isPortable(g) { return isPortableGuarantee(g); }
  callHolder(g, c) { return c?.holder ?? g.creditor; }
  holderUnclaimedCovered(g, holderId) { return holderUnclaimedCovered(this.P, g, holderId); }
  totalUnclaimedCovered(g) { return totalUnclaimedCovered(this.P, g); }
  isRecognizedHolder(g, pId) {
    if (!this.isPortable(g) || !pId || !g.offer?.offered_at || pId === g.backer || pId === g.issuer || pId === g.creditor) return false;
    return this.holderUnclaimedCovered(g, pId) > 0
      || g.calls.some(c => this.callHolder(g, c) === pId)
      || !!g.portable?.relinquished?.[pId];
  }
  roleOf(g, pId) {
    if (g.backer === pId) return 'backer';
    if (g.issuer === pId) return 'issuer';
    if (g.creditor === pId) return 'creditor';
    return this.isRecognizedHolder(g, pId) ? 'holder' : null;
  }
  // Whether guarantees exist for p on this server (circulating credit on for p).
  available(p) { return this.P.circulating && !!p && this.P.circulationFor(p); }
  assertAvailable(p) {
    if (!this.available(p)) throw new PilotError('feature_unavailable', 'guarantees are not available on this server for this participant (they need circulating credit: GET /info features guarantees/1)', 409);
  }
  // The creditor, the issuer, and (for valun-guarantee/2 portable cover) recognized current/past holders see a guarantee once offered; the backer always.
  visibleTo(g, p) {
    if (!p) return false;
    if (g.backer === p.id) return true;
    if (!g.offer?.offered_at) return false;
    return g.creditor === p.id || g.issuer === p.id || this.isRecognizedHolder(g, p.id);
  }
  guarantee(id) {
    const g = typeof id === 'string' && GID_RE.test(id) && Object.hasOwn(this.all(), id) ? this.all()[id] : null;
    if (!g) throw new PilotError('not_found', `unknown guarantee ${id}`, 404);
    return g;
  }
  party(id, p) { const g = this.guarantee(id); if (!this.visibleTo(g, p)) throw new PilotError('not_found', `unknown guarantee ${id}`, 404); return this.sweep(g); }
  callOf(g, callId) {
    const c = g.calls.find(x => x.id === callId);
    if (!c) throw new PilotError('not_found', `unknown call ${callId} of guarantee ${g.id}`, 404);
    return c;
  }
  claimed(g) { return sum(g.calls.filter(c => CLAIMING.has(c.state))); }
  honoredAmount(g) { return sum(g.calls.filter(c => c.state === 'honored')); }
  // The same, less what was subrogated to the backer (fix inbox #139): what still claims the holder's debt as it is now.
  claimedRetained(g) { return sumRetained(g.calls.filter(c => CLAIMING.has(c.state))); }
  honoredRetained(g) { return sumRetained(g.calls.filter(c => c.state === 'honored')); }
  subrogatedAmount(g, calls = g.calls) { return sumSubrogated(calls.filter(c => c.state === 'honored')); }
  openCall(g) { return g.calls.find(c => c.state === 'open' || c.state === 'issuing' || c.state === 'failed') ?? null; }
  openCallForHolder(g, holderId) {
    return g.calls.find(c => this.callHolder(g, c) === holderId && (c.state === 'open' || c.state === 'issuing' || c.state === 'failed')) ?? null;
  }
  // One debt, every guarantee of it (fix inbox #19). Every guarantee naming the same issuer and creditor covers the same
  // debt, so a call on any of them claims part of that one debt: what is callable or honorable on one counts the calls on
  // all of them, ever (a creditor repaid after backers paid holds what they paid as cover for the issuer's next debt).
  // Without this, N guarantees of one debt each paid it in full (the creditor collected N + 1 times).
  // With portable guarantees (#195b), calls by holder H on portable guarantees of issuer A also claim (A -> H)'s debt!
  ofDebt(g) { return this.list().filter(x => x.issuer === g.issuer && x.creditor === g.creditor); }
  // Every claim on the debt: the guarantees' (guaranteeClaimsBetween) and the calls on owner covers of the issuer's
  // valun-mandate/1 (MandateBook.claimsOnPair: open calls and honors still held on the holder's notes), so a guarantee
  // and an owner cover of one debt never pay more than it, in either order (fix inbox #19; the mandate book counts the
  // guarantees' claims in turn, lib/pilot/mandate-pilot.mjs otherClaims).
  debtClaimedBetween(issuerId, holderId) {
    return this.guaranteeClaimsBetween(issuerId, holderId) + (this.P.mandates?.claimsOnPair(issuerId, holderId) ?? 0);
  }
  guaranteeClaimsBetween(issuerId, holderId) {
    return this.list().filter(x => x.issuer === issuerId)
      .reduce((a, x) => a + sumRetained(x.calls.filter(c => CLAIMING.has(c.state) && this.callHolder(x, c) === holderId)), 0);
  }
  // Fix inbox #139: what backers took over by subrogation of `issuerId`'s debt to `holderId`, over every guarantee.
  debtSubrogatedBetween(issuerId, holderId) {
    return this.list().filter(x => x.issuer === issuerId)
      .reduce((a, x) => a + sumSubrogated(x.calls.filter(c => c.state === 'honored' && this.callHolder(x, c) === holderId)), 0);
  }
  debtHonoredBetween(issuerId, holderId) {
    return this.list().filter(x => x.issuer === issuerId)
      .reduce((a, x) => a + sum(x.calls.filter(c => c.state === 'honored' && this.callHolder(x, c) === holderId)), 0);
  }
  debtClaimed(g) { return this.debtClaimedBetween(g.issuer, g.creditor); }
  debtHonored(g) { return this.debtHonoredBetween(g.issuer, g.creditor); }
  // Fix inbox #107: what backers paid holder/creditor `creditorId` for `issuerId`'s debt, over every guarantee (honored
  // calls and honors being recorded, including portable calls honored to `call.holder`). That much of the issuer's IOU
  // to `creditorId` is held for backers (Pilot.heldForBackers) so `creditorId` cannot spend, set off, or redeem it twice.
  // A call subrogated to its backer (fix inbox #139) counts no more: its amount left the holder's claim with it.
  paidOnPair(issuerId, creditorId) {
    return this.list().filter(g => g.issuer === issuerId)
      .reduce((a, g) => a + sumRetained(g.calls.filter(c => (c.state === 'honored' || c.state === 'issuing') && this.callHolder(g, c) === creditorId)), 0);
  }
  // Wave 39: every issuer paidOnPair can be more than 0 for, whatever the creditor: the issuer of a guarantee with a paid
  // call (honored, issuing) not wholly subrogated. One pass (Pilot.backerHoldIssuers).
  paidIssuers() {
    const out = new Set();
    for (const g of this.list()) if (g.calls.some(c => (c.state === 'honored' || c.state === 'issuing') && unsubrogated(c) > 0)) out.add(g.issuer);
    return out;
  }
  // What the creditor recovered from the issuer beyond the part the backers did not pay (paid on the debt and not
  // subrogated, less what the issuer still owes), shared among the backers in proportion to what each paid of it
  // (largest remainder, earliest first). Shown, not enforced: the tracker moves no note without its issuer's signature.
  recoveredShares(g, owed, holderId = g.creditor) {
    const honFor = x => sumRetained(x.calls.filter(c => c.state === 'honored' && this.callHolder(x, c) === holderId));
    const gs = this.list().filter(x => x.issuer === g.issuer && honFor(x) > 0).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    const H = gs.reduce((a, x) => a + honFor(x), 0), R = Math.max(0, H - owed), out = new Map();
    if (!R) return {total: 0, honored: H, of: () => 0};
    let left = R;
    const parts = gs.map(x => { const n = BigInt(R) * BigInt(honFor(x)), q = Number(n / BigInt(H)); left -= q; return {id: x.id, q, r: n % BigInt(H)}; });
    for (const p of [...parts].sort((a, b) => (b.r > a.r ? 1 : b.r < a.r ? -1 : 0))) { if (left <= 0) break; p.q += 1; left -= 1; }
    for (const p of parts) out.set(p.id, p.q);
    return {total: R, honored: H, of: id => out.get(id) ?? 0};
  }
  owedBetweenOnTracker(issuerId, holderId, ledger) {
    const iq = this.P.s.participants[issuerId], cq = this.P.s.participants[holderId];
    if (!iq || !cq || !ledger) return 0;
    const ik = this.P.keysOf(iq), ck = this.P.keysOf(cq);
    return ledger.filter(l => ik.has(l.issuer_pubkey) && ck.has(l.recipient_pubkey)).reduce((a, l) => a + l.outstanding, 0);
  }
  // What `issuerId` owes `holderId` as a backer: its honor notes to that holder on guarantees it backs, honored and being
  // recorded (issuing), as paidOnPair counts them. An issuing call's note may already be on the tracker (its POST applied
  // and only the read-back failed, so it waits for recover()), and so in the tracker's debt (owedBetweenOnTracker): until
  // recovery proves the tracker never recorded it (failed), a guarantee of what `issuerId` owes `holderId` must not count
  // it as debt it covers, or a second layer could pay the holder again for the root loss (red-team RT-H2).
  honorDebtBetween(issuerId, holderId) {
    return this.list().filter(x => x.backer === issuerId)
      .reduce((a, x) => a + sum(x.calls.filter(c => (c.state === 'honored' || c.state === 'issuing') && this.callHolder(x, c) === holderId)), 0);
  }
  owedBetween(issuerId, holderId, ledger) {
    return Math.max(0, this.owedBetweenOnTracker(issuerId, holderId, ledger) - this.honorDebtBetween(issuerId, holderId));
  }
  // What the issuer owes the creditor on the tracker (every key either has registered).
  owedOnTracker(g, ledger) { return this.owedBetweenOnTracker(g.issuer, g.creditor, ledger); }
  // What the issuer owes the creditor because it paid the creditor as a backer: its honor notes on other guarantees to
  // that creditor (fix inbox #19, chains: Basis E8, T19-7).
  honorDebt(g) { return this.honorDebtBetween(g.issuer, g.creditor); }
  // The deal mode (fix inbox #29): what is still unpaid of the named deals, first in, first out. A deal counts once its
  // credit note is recorded: its price P, noted at timestamp t. Repayments (set-offs, transfers out, redemptions) retire
  // the oldest debt first, so what is outstanding now is the newest debt; of it, the debt added after t (notes and
  // transfers in on the pair, on every key) came after the deal. So unpaid = min(P, max(0, owed now - added after t)).
  // A made-up deal after the named one adds debt after t and can never raise what the named one covers.
  // Fails closed: when the journal cannot show every change on the pair since a deal's note (edgeEntries partial: the
  // index has a gap, or a compaction dropped entries the deal predates), debt added after it may be missing from `after`,
  // which would overstate what is unpaid; such a deal then counts 0 (it is not callable until the journal is whole).
  pairEntries(g) {
    const iq = this.P.s.participants[g.issuer], cq = this.P.s.participants[g.creditor];
    if (!iq || !cq) return null;
    const edges = [];
    for (const i of this.P.keysOf(iq)) for (const r of this.P.keysOf(cq)) edges.push(edgeKey(i, r));
    const lists = edges.map(k => edgeEntries(this.P, k));
    return lists.some(l => l.partial) ? null : lists.flat();
  }
  // What is unpaid of each named deal (Map deal id -> amount), or null for a guarantee not in the deal mode.
  // A subrogation (fix inbox #139) is no repayment of the oldest debt: it takes the very units its call paid for, of the
  // deals the call named. So what moved of a deal comes off that deal, and what moved of a later deal's note on the pair
  // is not debt added after this one.
  unpaidByDeal(g, ledger) {
    if (g.terms.covers !== COVERS_DEALS) return null;
    const out = new Map(g.terms.deals.map(id => [id, 0]));
    const owed = this.owedOnTracker(g, ledger), entries = this.pairEntries(g);
    if (entries === null) return out;
    const moved = this.subrogatedByDeal(g.issuer, g.creditor), noteAt = id => this.P.s.deals[id]?.credit_note?.note?.timestamp;
    for (const id of g.terms.deals) {
      const d = this.P.s.deals[id], n = d?.credit_note;
      if (!d || d.status !== 'note_issued' || n?.state !== 'recorded' || !Number.isSafeInteger(n.note?.timestamp)) continue;
      const after = entries.filter(e => e.timestamp > n.note.timestamp && e.delta > 0).reduce((a, e) => a + e.delta, 0);
      const laterMoved = [...moved].reduce((a, [other, units]) => a + (other !== id && noteAt(other) > n.note.timestamp ? units : 0), 0);
      out.set(id, Math.max(0, Math.min(n.amount - (moved.get(id) ?? 0), owed - Math.max(0, after - laterMoved))));
    }
    return out;
  }
  // What subrogations took of each deal between `issuerId` (payer) and `holderId` (payee) on the pair, by the units their
  // calls named: Map deal id -> units (calls of the floating mode name none).
  subrogatedByDeal(issuerId, holderId) {
    const out = new Map(), add = (id, n) => { if (n > 0) out.set(id, (out.get(id) ?? 0) + n); };
    for (const x of this.list()) {
      if (x.issuer !== issuerId) continue;
      for (const c of x.calls) {
        if (!(subrogatedOf(c) > 0) || this.callHolder(x, c) !== holderId) continue;
        if (this.isPortable(x)) add(x.terms.origin_deal_id, subrogatedOf(c));
        else if (c.deal_units) for (const [id, n] of Object.entries(c.deal_units)) add(id, n);
      }
    }
    for (const id of [...out.keys()]) {
      const d = this.P.s.deals[id];
      if (!d || d.payer !== issuerId || d.payee !== holderId) out.delete(id);
    }
    return out;
  }
  dealsUnpaid(g, ledger) {
    const m = this.unpaidByDeal(g, ledger);
    return m === null ? null : [...m.values()].reduce((a, v) => a + v, 0);
  }
  // The debt a guarantee covers: what the issuer owes the creditor on the tracker, less what it owes it as a backer.
  // A guarantee of a backer's debts therefore never pays the creditor again for a default another guarantee already
  // paid: in a chain (g2 backs the note b1 honored g1 with, g3 the note b2 honored g2 with...) only the first layer pays,
  // and all of them together recover at most the root debt. Conservative: honor notes that were set off or redeemed
  // since are still subtracted, so such a guarantee may cover less of the backer's other debt to the creditor.
  owed(g, ledger) { return Math.max(0, this.owedOnTracker(g, ledger) - this.honorDebt(g)); }
  due(g) { return this.now() >= Date.parse(g.terms.due_at); }
  // The deal mode's claims on its deals (fix inbox #19's rule, per deal): the calls on this guarantee and on every other
  // deal-mode guarantee of the same debt that names any of the same deals, and the portable calls on any of them. Several
  // backers of one named deal pay what is unpaid of it once between them; without this, each paid the deal's price again
  // whenever the pair carried other debt (dealsUnpaid reads the tracker, which no backer's payment changes), and a
  // portable call and a deal-mode one each paid it (G4). Conservative for partly overlapping lists: the other
  // guarantee's calls count in full against this one's deals.
  // `retained` (fix inbox #139): only what is not subrogated, for a comparison with what the holder holds now.
  dealModeClaimed(g, {retained = false} = {}) {
    const mine = new Set(g.terms.deals || []), of = retained ? sumRetained : sum;
    return this.ofDebt(g).filter(x => x.terms.covers === COVERS_DEALS && (x.id === g.id || (x.terms.deals || []).some(id => mine.has(id))))
      .reduce((a, x) => a + of(x.calls.filter(c => CLAIMING.has(c.state))), 0);
  }
  // Portable calls on any of the deals g names (by `holderId`, what is not subrogated of them; or anyone, all of them).
  portableClaimsOn(g, holderId = null) {
    const mine = new Set(g.terms.deals || []), of = holderId === null ? sum : sumRetained;
    return this.list().filter(x => this.isPortable(x) && x.issuer === g.issuer && mine.has(x.terms.origin_deal_id))
      .reduce((a, x) => a + of(x.calls.filter(c => CLAIMING.has(c.state) && (holderId === null || this.callHolder(x, c) === holderId))), 0);
  }
  dealsClaimed(g) { return this.dealModeClaimed(g) + this.portableClaimsOn(g); }
  // What the creditor itself claimed of them: what its own holdings of the deals no longer back for it (a subrogated call
  // left with the units it paid for).
  dealsClaimedByCreditor(g) { return this.dealModeClaimed(g, {retained: true}) + this.portableClaimsOn(g, g.creditor); }
  // The face of a named deal (its recorded note), 0 with none.
  dealFace(id) {
    const d = this.P.s.deals[id];
    return d?.status === 'note_issued' && d.credit_note?.state === 'recorded' ? d.credit_note.amount : 0;
  }
  dealsFace(g) { return (g.terms.deals || []).reduce((a, id) => a + this.dealFace(id), 0); }
  // What claiming calls took of deal `dealId`: portable calls on it, and deal-mode calls naming it (what each recorded on
  // it; all of one that recorded nothing). By `holderId` (what it still holds of them: a subrogated call left with its
  // units, fix inbox #139), `retained` (only what has not moved by subrogation: units subrogated onto the honoring backer
  // remain unpaid debt of the issuer on that lot, M-133/M-136), or anyone (every claim on the deal's face, subrogated or not).
  claimedOnDeal(dealId, {holderId = null, retained = false} = {}) {
    let total = 0;
    for (const g of this.list()) {
      const portable = this.isPortable(g);
      if (portable ? g.terms.origin_deal_id !== dealId : !(g.terms.covers === COVERS_DEALS && (g.terms.deals || []).includes(dealId))) continue;
      for (const c of g.calls) {
        if (!CLAIMING.has(c.state) || (holderId !== null && (this.callHolder(g, c) !== holderId || unsubrogated(c) === 0))) continue;
        const units = !portable && c.deal_units ? c.deal_units[dealId] ?? 0 : c.amount;
        const sub = !portable && Array.isArray(c.subrogated_lot_units)
          ? c.subrogated_lot_units.filter(p => p.lot_id === dealId).reduce((a, p) => a + p.units, 0)
          : Math.min(units, subrogatedOf(c));
        total += retained ? Math.max(0, units - sub) : units;
      }
    }
    return total;
  }
  // What a deal-mode guarantee may still claim of one named deal: what is unpaid of it less what the creditor claimed of
  // it, within its face less every claim on it, and, when portable cover could move with its units, no more than the
  // creditor still holds of it unclaimed (G5: units it passed on are no longer its debt).
  dealRoomFor(g, dealId, unpaid, ledger) {
    let room = Math.min((unpaid ?? 0) - this.claimedOnDeal(dealId, {holderId: g.creditor}), this.dealFace(dealId) - this.claimedOnDeal(dealId));
    const lot = this.P.s.origin_lots?.[dealId];
    if (room > 0 && lot && lotCarriesCover(this.P, lot)) {
      if (!reconciledPair(this.P, g.issuer, g.creditor, ledger)) return 0;
      room = Math.min(room, holderLotUnits(this.P, dealId, g.creditor) - lotClaimedUnitsForHolder(this.P, lot, g.creditor));
    }
    return Math.max(0, room);
  }
  // What a deal-mode guarantee may still claim of its deals in all.
  dealsRoom(g, ledger) {
    const unpaid = this.unpaidByDeal(g, ledger);
    if (unpaid === null || !ledger) return 0;
    const byUnpaid = [...unpaid.values()].reduce((a, v) => a + v, 0) - this.dealsClaimedByCreditor(g);
    const byFace = this.dealsFace(g) - this.dealsClaimed(g);
    const byDeal = g.terms.deals.reduce((a, id) => a + this.dealRoomFor(g, id, unpaid.get(id), ledger), 0);
    return Math.max(0, Math.min(byUnpaid, byFace, byDeal));
  }
  // Whether g backs the debt a deal adds (dealId: that deal; null for a new deal, which has no id a guarantee could name
  // yet): one in the floating mode backs any debt of its issuer to its creditor, one in the deal mode (fix inbox #29) or
  // portable deal mode (#195b) only the deal(s) it names. The coverage rule (backingFor) and the check's cover (stepCover) count by it.
  backsDeal(g, dealId) {
    if (this.isPortable(g)) return !!dealId && g.terms.origin_deal_id === dealId;
    return g.terms.covers !== COVERS_DEALS || (!!dealId && (g.terms.deals || []).includes(dealId));
  }
  // Whether g can still be called an hour after debtFrom (ms), when the debt it would cover can first arise (a deal's
  // deliver_by; null when no such time is known, and then it can): review F6b, one callable for an hour must not cover a
  // deal delivered in days. The coverage rule (backingFor) and the check's cover (stepCover) count by it.
  lasts(g, debtFrom) { return debtFrom === null || Date.parse(g.terms.expires_at) >= debtFrom + GUARANTEE_LIMITS.min_call_window_hours * HOUR; }
  dealRoom(g, dealId, price) {
    const claimed = this.list().filter(x => x.issuer === g.issuer && x.creditor === g.creditor && (
      (x.terms.covers === COVERS_DEALS && (x.terms.deals || []).includes(dealId))
      || (this.isPortable(x) && x.terms.origin_deal_id === dealId)
    )).reduce((a, x) => a + this.claimed(x), 0);
    return Math.max(0, price - claimed);
  }
  stepCover(gs, {dealId = null, price = 0, debtFrom = null} = {}) {
    const isDealMode = g => g.terms.covers === COVERS_DEALS || this.isPortable(g);
    const open = g => Math.max(0, g.terms.cap.amount - this.claimed(g)), out = new Map(gs.map(g => [g.id, 0]));
    const counts = gs.filter(g => g.state === 'active' && this.backsDeal(g, dealId) && this.lasts(g, debtFrom));
    for (const g of counts) if (!isDealMode(g)) out.set(g.id, open(g));
    const shared = counts.filter(isDealMode).sort((a, b) => a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id));
    let left = shared.length ? this.dealRoom(shared[0], dealId, price) : 0;
    for (const g of shared) { const n = Math.min(open(g), left); out.set(g.id, n); left -= n; }
    return out;
  }
  // Eligible unclaimed origin debt for holder `holderId` on portable guarantee `g` (less overlapping claims across all guarantees).
  portableEligibleForHolder(g, holderId, ledger) {
    if (!this.isPortable(g) || !ledger) return 0;
    if (!reconciledLotForHolder(this.P, g, holderId, ledger)) return 0;
    const dealId = g.terms.origin_deal_id;
    const lot = this.P.s.origin_lots?.[dealId];
    if (!lot) return 0;
    // The holder's units of the deal less what it claimed of them, portable or deal-mode (G4, G5); and no more than what is
    // left of the deal's face after every claim on it.
    const lotAvailable = Math.max(0, holderLotUnits(this.P, dealId, holderId) - lotClaimedUnitsForHolder(this.P, lot, holderId));
    const dealAvailable = Math.max(0, lot.face - this.claimedOnDeal(dealId, {retained: true}));
    const pairAvailable = Math.max(0, this.owedBetween(g.issuer, holderId, ledger) - this.debtClaimedBetween(g.issuer, holderId));
    return Math.min(lotAvailable, dealAvailable, pairAvailable);
  }
  callableForHolder(g, holderId, ledger) {
    if (!this.isPortable(g)) return holderId === g.creditor ? this.callable(g, ledger ? this.owed(g, ledger) : null, ledger ? this.dealsUnpaid(g, ledger) : null, ledger) : 0;
    if (g.state !== 'active' || !this.due(g) || this.now() >= Date.parse(g.terms.expires_at) || !ledger || !holderId) return 0;
    if (this.openCallForHolder(g, holderId)) return 0;
    const holderUnclaimed = this.holderUnclaimedCovered(g, holderId);
    if (!(holderUnclaimed > 0)) return 0;
    const eligible = this.portableEligibleForHolder(g, holderId, ledger);
    const remainingCap = Math.max(0, g.terms.cap.amount - this.claimed(g));
    return Math.max(0, Math.min(holderUnclaimed, eligible, remainingCap));
  }
  callable(g, owed, unpaid = null, ledger = null) {
    if (this.isPortable(g)) {
      if (g.state !== 'active' || !this.due(g) || this.now() >= Date.parse(g.terms.expires_at) || !ledger) return 0;
      const remainingCap = Math.max(0, g.terms.cap.amount - this.claimed(g));
      const sumCallable = activeCoveredHolders(this.P, g).reduce((a, h) => a + this.callableForHolder(g, h.id, ledger), 0);
      return Math.min(remainingCap, sumCallable);
    }
    if (g.state !== 'active' || !this.due(g) || this.now() >= Date.parse(g.terms.expires_at) || this.openCall(g) || owed === null) return 0;
    const deals = g.terms.covers === COVERS_DEALS ? this.dealsRoom(g, ledger) : Infinity;
    return Math.max(0, Math.min(g.terms.cap.amount - this.claimed(g), owed - this.debtClaimed(g), deals));
  }
  honorable(g, c, owed, unpaid = null, ledger = null) {
    if (!UNHONORED.has(c.state)) return false;
    if (!ledger) return this.isPortable(g) || (owed >= this.debtClaimed(g) && (g.terms.covers !== COVERS_DEALS || unpaid === null || unpaid >= this.dealsClaimedByCreditor(g)));
    return this.callStanding(g, c, ledger, {owed, unpaid}) === 'standing';
  }
  // What a read of the tracker shows of an unhonored call (G2): 'standing' (the debt it claims is there), 'repaid' (a
  // read that agrees with Valun's records shows it is gone; only this may lapse a call), or 'unknown' (the read does not
  // agree with them, as while a note or payment is between the tracker and the journal: nothing changes on it).
  callStanding(g, c, ledger, {owed = null, unpaid = null} = {}) {
    if (!ledger) return 'unknown';
    const holderId = this.callHolder(g, c);
    if (this.isPortable(g)) {
      if (!reconciledLotForHolder(this.P, g, holderId, ledger)) return 'unknown';
      const dealId = g.terms.origin_deal_id, lot = this.P.s.origin_lots?.[dealId];
      if (!lot) return 'unknown';
      // A portable call's units are held, so the pair debt must cover the claims that hold units (paid ones and open
      // held calls). A call that holds nothing (floating, or deal-mode with no portable cover) is junior: one the debt
      // moved from under must lapse itself, not the held portable call.
      const there = holderLotUnits(this.P, dealId, holderId) >= lotClaimedUnitsForHolder(this.P, lot, holderId)
        && this.owedBetween(g.issuer, holderId, ledger) >= this.P.heldForBackers(g.issuer, holderId) + this.P.portableCallHold(g.issuer, holderId)
        && this.claimedOnDeal(dealId, {retained: true}) <= lot.face;
      return there ? 'standing' : 'repaid';
    }
    owed ??= this.owed(g, ledger);
    // A read showing less than the journal expects on the pair (stale, or a note not read back) proves no repayment.
    const behind = () => this.trackerBehindJournal(g.issuer, g.creditor, ledger);
    if (g.terms.covers !== COVERS_DEALS) {
      if (owed >= this.debtClaimed(g)) return 'standing';
      return behind() ? 'unknown' : 'repaid';
    }
    unpaid ??= this.dealsUnpaid(g, ledger);
    if (owed >= this.debtClaimed(g) && unpaid >= this.dealsClaimedByCreditor(g) && this.dealsFace(g) >= this.dealsClaimed(g)) {
      // The units it claimed of a deal whose portable cover could move with them must still be the creditor's (G5).
      const moved = g.terms.deals.some(id => {
        const lot = this.P.s.origin_lots?.[id];
        return !!lot && lotCarriesCover(this.P, lot) && holderLotUnits(this.P, id, g.creditor) < lotClaimedUnitsForHolder(this.P, lot, g.creditor);
      });
      if (!moved) return 'standing';
      return reconciledPair(this.P, g.issuer, g.creditor, ledger) ? 'repaid' : 'unknown';
    }
    return this.pairEntries(g) === null || behind() ? 'unknown' : 'repaid';
  }
  // Whether the tracker's notes from issuer to holder (on any of their keys) total less than Valun's journal expects.
  trackerBehindJournal(issuerId, holderId, ledger) {
    const i = this.P.s.participants[issuerId], h = this.P.s.participants[holderId];
    if (!i || !h) return true;
    const totals = new Map(ledger.map(l => [edgeKey(l.issuer_pubkey, l.recipient_pubkey), l.total]));
    for (const ik of this.P.keysOf(i)) for (const hk of this.P.keysOf(h)) {
      const k = edgeKey(ik, hk);
      if ((totals.get(k) ?? 0) < (this.P.s.edges?.[k]?.expected_total ?? 0)) return true;
    }
    return false;
  }
  notReconciled() {
    return new PilotError('not_reconciled', 'the tracker and Valun\'s records of what the issuer owes do not agree right now (a note or payment between them may still be on its way): nothing changed; try again in 60 s', 409, {retry_after_ms: 60000});
  }

  // Lazy expiry (as deals are swept): an offer past offer_expires_at, an active guarantee past expires_at. Saves when
  // something changed.
  sweep(g) {
    const now = this.now();
    let changed = false;
    if (OPEN_OFFER.has(g.state) && Date.parse(g.terms.offer_expires_at) <= now) {
      const was = g.state;
      g.state = 'offer_expired'; this.voidApproval(g, 'void_expired');
      this.event(g, 'valun', 'offer_expired', {}, was === 'awaiting_owner' ? g.backer : null);
      changed = true;
    }
    if (g.state === 'active' && Date.parse(g.terms.expires_at) <= now) {
      g.state = 'expired'; this.event(g, 'valun', 'expired', {open_call: this.openCall(g)?.id ?? null});
      changed = true;
    }
    if (changed) { this.P.save(); this.P.store.audit({type: `guarantee.${g.state}`, guarantee: g.id}); }
    return g;
  }
  // Every event also tells the change listeners (Pilot.notifyChange: the sandbox's poke, so sandbox-exact answers an
  // offer naming it as creditor within about 200 ms; fix inbox #84).
  event(g, by, event, detail = {}, only = null) {
    g.history.push({at: iso(this.now()), by, event, ...detail, ...(only ? {only} : {})}); g.updated_at = iso(this.now());
    this.P.notifyChange?.({guarantee: g, event});
  }
  voidApproval(g, state) {
    for (const a of Object.values(this.P.s.approvals)) if (a.guarantee_id === g.id && a.state === 'pending') a.state = state;
  }

  // ---------- the terms ----------
  // A portable guarantee (scope current_holder_of_deal) covers origin_deal_id's note wherever it is: its creditor is the
  // deal's payee (the note's first holder, before or after its note is issued), or (M-133, QUEUE 476) a participant who
  // holds unpaid units of that note now, once it is recorded and has circulated (s.origin_lots: holderLotUnits > 0), so
  // that a note already in circulation can be backed again by naming its current holder, whose cover then follows the
  // note on (lots.mjs seedPortableGuarantee seeds the creditor's own units). Before its lot exists the payee holds the
  // whole note, so only the payee is named then.
  assertOriginDealEligible(dealId, issuerId, creditorId, bad) {
    const P = this.P;
    if (typeof dealId !== 'string' || !DEAL_RE.test(dealId)) bad('origin_deal_id must be a deal id (vd_ + 16 hex)');
    const d = Object.hasOwn(P.s.deals, dealId) ? P.sweep(P.s.deals[dealId]) : null;
    if (!d || d.payer !== issuerId) {
      bad(`origin_deal_id must name an existing deal in which the issuer (${issuerId}) pays: the deal whose note this guarantee covers`);
    }
    if (d.payee !== creditorId) {
      ensureOriginLots(P.s);
      const recorded = d.status === 'note_issued' && d.credit_note?.state === 'recorded';
      const holds = recorded && Object.hasOwn(P.s.origin_lots, dealId) && holderLotUnits(P, dealId, creditorId) > 0;
      if (!holds) bad(`for scope current_holder_of_deal the creditor must be origin_deal_id ${dealId}'s payee (${d.payee}), or a participant who holds unpaid units of its recorded note now; ${creditorId} is neither${recorded ? '' : ' (its note is not recorded yet, so only its payee holds it)'}`);
    }
    const rolled = d.agreement?.terms ?? P.current(d)?.terms;
    if (isRollover(rolled)) bad(`origin_deal_id: ${rolloverNamed(dealId, rolled)}`);
    if (DEAD_DEAL.has(d.status)) {
      bad(`origin_deal_id ${dealId} has ended (${d.status}) without an issued credit note`);
    }
    if (d.status === 'paid_by_transfer' || (d.status === 'paying_by_transfer' && d.payment?.method === 'transfer')) {
      bad(`origin_deal_id ${dealId} is ${d.status} (paid by transferring a third party's note, not an issued credit note of the issuer)`);
    }
    const dealTerms = d.agreement?.terms ?? P.current(d)?.terms;
    if (dealTerms?.payment_issuer) {
      bad(`origin_deal_id ${dealId} names payment_issuer (${dealTerms.payment_issuer.id}), so it never issues the payer's own credit note`);
    }
    if (d.status === 'note_issued' && d.credit_note?.state !== 'recorded') {
      bad(`origin_deal_id ${dealId} has no recorded credit note`);
    }
    return d;
  }
  validateTerms(t, backer) {
    const P = this.P, bad = m => { throw new PilotError('invalid_terms', m); };
    if (!t || typeof t !== 'object' || Array.isArray(t)) bad('terms must be an object');
    if (!GUARANTEE_PROTOCOLS.includes(t.protocol)) bad(`protocol must be ${GUARANTEE_PROTOCOLS.join(' or ')}`);
    // /2 and /3 are scoped; /3 also signs the backing level, collateral and fee (SURETY_FIELDS).
    const scoped = t.protocol !== GUARANTEE_PROTOCOL;
    const fields = isSurety(t) ? [...GUARANTEE_FIELDS, ...SURETY_FIELDS] : GUARANTEE_FIELDS;
    if (!scoped) {
      for (const k of Object.keys(t)) if (!GUARANTEE_FIELDS.includes(k) && k !== 'deals') bad(`unknown terms field ${k}`);
      for (const k of GUARANTEE_FIELDS) if (!(k in t)) bad(`terms field ${k} is missing`);
    } else {
      for (const k of fields) if (!(k in t)) bad(`terms field ${k} is missing`);
      if (!('scope' in t)) bad('terms field scope is missing');
      if (!GUARANTEE_SCOPES.includes(t.scope)) bad(`scope must be ${GUARANTEE_SCOPES.map(s => `"${s}"`).join(' or ')}`);
      if (t.scope === 'creditor') {
        for (const k of Object.keys(t)) if (!fields.includes(k) && k !== 'scope' && k !== 'deals') bad(`unknown terms field ${k}`);
      } else {
        for (const k of Object.keys(t)) if (!fields.includes(k) && !PORTABLE_EXTRA_FIELDS.includes(k)) bad(`unknown terms field ${k}`);
        for (const k of PORTABLE_EXTRA_FIELDS) if (!(k in t)) bad(`terms field ${k} is missing`);
      }
    }
    if (t.network !== NETWORK) bad(`network must be ${NETWORK}`);
    if (t.tracker_nft_id !== P.basis.nft) bad('tracker_nft_id does not match this server\'s tracker');
    if (t.denomination !== P.basis.denomination) bad(`denomination must be ${P.basis.denomination}`);
    if (typeof t.guarantee_id !== 'string' || !GID_RE.test(t.guarantee_id)) bad('guarantee_id must be vg_ + 16 hex');
    if (typeof t.nonce !== 'string' || !/^[0-9a-f]{32}$/.test(t.nonce)) bad('nonce must be 32 hex');
    for (const r of ['backer', 'issuer', 'creditor']) {
      const x = t[r];
      if (!x || typeof x !== 'object' || Object.keys(x).sort().join() !== 'id,pubkey') bad(`${r} must be {id, pubkey}`);
      const q = typeof x.id === 'string' && PID_RE.test(x.id) && Object.hasOwn(P.s.participants, x.id) ? P.s.participants[x.id] : null;
      if (!q || q.status !== 'active' || !q.pubkey || q.pubkey !== x.pubkey) bad(`${r} must be an active participant with its registered key`);
    }
    if (t.backer.id !== backer.id) bad('backer must be the caller');
    if (new Set([t.backer.id, t.issuer.id, t.creditor.id]).size !== 3) bad('the backer, the issuer and the creditor must be three different participants');
    if (!t.cap || typeof t.cap !== 'object' || Object.keys(t.cap).sort().join() !== 'amount,unit' || t.cap.unit !== P.unit || !isInt(t.cap.amount, 1, Number.MAX_SAFE_INTEGER))
      bad(`cap must be {amount: a whole number of at least 1, unit: "${P.unit}"}`);
    if (scoped && t.scope === 'current_holder_of_deal') {
      if (t.covers !== COVERS_PORTABLE_DEAL) bad(`covers must be "${COVERS_PORTABLE_DEAL}" when scope is "current_holder_of_deal"`);
      if (t.allocation !== 'fifo') bad('allocation must be "fifo" when scope is "current_holder_of_deal"');
      this.assertOriginDealEligible(t.origin_deal_id, t.issuer.id, t.creditor.id, bad);
    } else {
      if (!COVERS_MODES.includes(t.covers)) bad(`covers must be "${COVERS}" (what the issuer owes the creditor on the tracker, up to the cap) or "${COVERS_DEALS}" (only the deals in deals)`);
      if (t.covers === COVERS_DEALS) {
        if (!Array.isArray(t.deals) || t.deals.length < 1 || t.deals.length > MAX_DEALS || new Set(t.deals).size !== t.deals.length || !t.deals.every(id => typeof id === 'string' && DEAL_RE.test(id)))
          bad(`deals must be 1 to ${MAX_DEALS} different deal ids (vd_ + 16 hex)`);
        for (const id of t.deals) {
          const d = Object.hasOwn(P.s.deals, id) ? P.s.deals[id] : null;
          const terms = d?.payer === t.issuer.id && d?.payee === t.creditor.id ? d.agreement?.terms ?? P.current(d)?.terms : null;
          if (isRollover(terms)) bad(rolloverNamed(id, terms));
          if (!d || d.payer !== t.issuer.id || d.payee !== t.creditor.id || DEAD_DEAL.has(d.status))
            bad(`each deal must be a deal, not ended, in which the issuer pays the creditor (${id} is not)`);
        }
      } else if (t.deals !== undefined) bad(`deals is only for covers "${COVERS_DEALS}"`);
    }
    if (!isInt(t.honor_within_hours, ...GUARANTEE_LIMITS.honor_within_hours)) bad(`honor_within_hours must be a whole number from ${GUARANTEE_LIMITS.honor_within_hours[0]} to ${GUARANTEE_LIMITS.honor_within_hours[1]}`);
    if (typeof t.note !== 'string') bad('note must be text (it may be empty)');
    if (t.note !== '') signedText(t.note, GUARANTEE_LIMITS.note_max_chars, 'note');
    const now = this.now(), due = Date.parse(t.due_at), exp = Date.parse(t.expires_at), offer = Date.parse(t.offer_expires_at);
    for (const k of ['due_at', 'expires_at', 'offer_expires_at']) if (typeof t[k] !== 'string' || !ISO_UTC_RE.test(t[k]) || !Number.isFinite(Date.parse(t[k]))) bad(`${k} must be an ISO 8601 time in UTC, like 2026-11-13T18:00:00.000Z`);
    if (!(due >= now - GUARANTEE_LIMITS.due_past_minutes * 60e3 && due <= now + GUARANTEE_LIMITS.max_due_days * DAY)) bad(`due_at must be at most ${GUARANTEE_LIMITS.max_due_days} days ahead (or up to ${GUARANTEE_LIMITS.due_past_minutes} minutes past: callable as soon as it is accepted)`);
    if (!(exp >= due + GUARANTEE_LIMITS.min_call_window_hours * HOUR && exp <= due + GUARANTEE_LIMITS.max_call_window_days * DAY)) bad(`expires_at must be at least ${GUARANTEE_LIMITS.min_call_window_hours} hour and at most ${GUARANTEE_LIMITS.max_call_window_days} days after due_at`);
    if (!(offer > now && offer <= now + GUARANTEE_LIMITS.max_offer_days * DAY)) bad(`offer_expires_at must be in the future, at most ${GUARANTEE_LIMITS.max_offer_days} days ahead`);
    if (!(offer <= exp)) bad('offer_expires_at must not be after expires_at');
    if (isSurety(t)) validateSurety(P, t, bad);
    return t;
  }
  // The three parties, as the terms name them, must still be active with exactly those keys (an acceptance, an owner's
  // approval).
  partiesCurrent(g) {
    for (const r of ['backer', 'issuer', 'creditor']) {
      const q = this.P.s.participants[g.terms[r].id];
      if (!q || q.status !== 'active' || q.pubkey !== g.terms[r].pubkey)
        throw new PilotError('key_changed', `${q?.handle ?? g.terms[r].id}'s registered agent key is no longer the one these terms name; this guarantee can no longer be agreed. The backer can offer a new one.`, 409, {party: g.terms[r].id});
    }
  }

  // ---------- the mandates ----------
  // The backer's owner's mandate, as for a deal the backer pays (Pilot.checkMandate as payer, toward the creditor):
  // may_issue_credit, the cap within max_issue_per_deal, everything it owes and has committed (the open caps of its other
  // guarantees included) plus this cap within max_issue_outstanding, its counterparty list and the self-serve box, which
  // must allow the issuer too. Returns the check, with needsOwner when the cap is above approve_above.
  async backerCheck(B, t, {excludeGuaranteeId = null} = {}) {
    return this.P.checkMandate(B, 'payer', t.creditor.id, t.cap.amount, {excludeGuaranteeId, also: [t.issuer.id]});
  }
  async backerStillAuthorized(g) {
    const B = this.P.s.participants[g.backer];
    try { await this.backerCheck(B, g.terms, {excludeGuaranteeId: g.id}); }
    catch (e) {
      if (e.code !== 'mandate_exceeded') throw e;
      this.P.store.audit({type: 'guarantee.accept_refused_backer_mandate', guarantee: g.id, rule: e.extra.rule});
      throw new PilotError('offer_not_authorized', `this guarantee is no longer within ${B.handle}'s mandate (its owner changed the limits, or other commitments used them up); it cannot be accepted now. Decline it, or ask for a new one.`, 409);
    }
  }

  // `fn` under the pilot lock. A /3 box check it uses (startCheck) answers first, so the lock is not held for the node.
  serialAfter(check, fn) {
    const run = () => this.P.serial(fn);
    return check ? check.then(run, run) : run();
  }
  // The box check of an owner's approval of a held /3 offer, started before the lock (Pilot.decideApproval); else null.
  approvalCheck(owner, approvalId, decision) {
    const a = decision === 'approve' ? this.P.s.approvals[approvalId] : null;
    if (a?.kind !== 'guarantee_offer' || a.participant !== owner.id || a.state !== 'pending') return null;
    const g = this.all()[a.guarantee_id];
    return g?.state === 'awaiting_owner' ? startCheck(this.P, g.terms) : null;
  }

  // ---------- the backer: offer, withdraw ----------
  offer(p, {terms, terms_hash: claimed, signature} = {}) {
    const check = this.available(p) ? startCheck(this.P, terms) : null;
    return this.serialAfter(check, async () => {
      const P = this.P;
      this.assertAvailable(p);
      const t = this.validateTerms(terms, p), h = termsHash(t);
      if (claimed && claimed !== h) throw new PilotError('hash_mismatch', `the server computes terms_hash ${h}; the client sent ${claimed} (canonical JSON differs)`, 400, {canonical: canonical(t)});
      // The signature is checked before the id is looked up, so an unsigned probe cannot learn which ids exist.
      await P.verifySig(p, guaranteeStatements.offer(h), signature, 'guarantee offer');
      if (Object.hasOwn(this.all(), t.guarantee_id)) throw new PilotError('duplicate', 'that guarantee id already exists', 409);
      for (const id of [t.issuer.id, t.creditor.id]) {
        const x = P.s.participants[id];
        if (!this.available(x)) throw new PilotError('feature_unavailable', `${x.handle} does not have circulating credit on this server, so it cannot take part in a guarantee`, 409);
      }
      const open = this.list().map(g => this.sweep(g)).filter(g => g.backer === p.id && OPEN_OFFER.has(g.state)).length;
      if (open >= GUARANTEE_LIMITS.max_open_offers_per_backer) throw new PilotError('too_many_open_offers', `a backer has at most ${GUARANTEE_LIMITS.max_open_offers_per_backer} guarantee offers open at once; withdraw one or wait for answers`, 429);
      const chk = await this.backerCheck(p, t);
      // /3 shared_reserve: the named box was read for this request; no offer is made that it does not stand behind.
      const collateral = await requireCollateral(P, t, {atOffer: true, check});
      const now = iso(this.now()), needsOwner = t.cap.amount > (p.mandate.approve_above ?? 0);
      const g = {id: t.guarantee_id, terms: t, terms_hash: h, backer: p.id, issuer: t.issuer.id, creditor: t.creditor.id, state: needsOwner ? 'awaiting_owner' : 'offered',
        offer: {by: p.id, signature, at: now, mandate_check: {checks: chk.checks, mandate_version: chk.mandate_version}, offered_at: needsOwner ? null : now},
        acceptance: null, calls: [], history: [], created_at: now, updated_at: now};
      if (needsOwner) {
        const a = {id: 'va_' + crypto.randomBytes(6).toString('hex'), participant: p.id, deal_id: null, guarantee_id: g.id, kind: 'guarantee_offer', version: 1, terms_hash: h,
          created_at: now, state: 'pending'};
        P.s.approvals[a.id] = a; g.offer.approval_id = a.id;
      }
      (P.s.guarantees ??= {})[g.id] = g;
      this.event(g, p.id, 'offered', {terms_hash: h, awaiting_owner: needsOwner}, needsOwner ? p.id : null);
      P.save(); P.store.audit({type: 'guarantee.offered', guarantee: g.id, by: p.id, terms_hash: h, awaiting_owner: needsOwner});
      return this.view(g, p, await P.ledger(), {collateral});
    });
  }
  withdraw(p, id, {terms_hash, signature} = {}) {
    return this.P.serial(async () => {
      const g = this.party(id, p);
      if (g.backer !== p.id) throw new PilotError('not_backer', 'only the backer withdraws its offer', 403);
      const ledger = await this.P.ledger();
      const exhausted = g.state === 'active' && this.dealScopeExhausted(g, ledger);
      const zeroCoverClosable = !exhausted && g.state === 'active' && this.unscopedZeroCoverClosable(g, ledger);
      if (!OPEN_OFFER.has(g.state) && !exhausted && !zeroCoverClosable) throw new PilotError('not_open', `guarantee is ${g.state}; only an offer not yet accepted (or an active deal-scoped guarantee with 0 remaining scoped debt, or an active unscoped guarantee currently covering 0 debt with no committed deal in progress) can be withdrawn`, 409);
      if (terms_hash !== g.terms_hash) throw new PilotError('stale_terms', `terms_hash does not match this guarantee (${g.terms_hash})`, 409);
      await this.P.verifySig(p, guaranteeStatements.withdraw(g.terms_hash), signature, 'withdrawal');
      if (exhausted || zeroCoverClosable) {
        const reason = exhausted ? 'scope_exhausted' : 'zero_covered_debt';
        g.state = 'released'; g.release = {by: p.id, role: 'backer', reason, signature, at: iso(this.now())};
        this.event(g, p.id, 'released', {by_role: 'backer', reason});
        this.P.save(); this.P.store.audit({type: 'guarantee.released', guarantee: g.id, by: p.id, reason});
        return this.view(g, p, ledger);
      }
      const was = g.state;
      g.state = 'withdrawn'; g.withdrawal = {by: p.id, signature, at: iso(this.now())}; this.voidApproval(g, 'void_withdrawn');
      this.event(g, p.id, 'withdrawn', {}, was === 'awaiting_owner' ? p.id : null);
      this.P.save(); this.P.store.audit({type: 'guarantee.withdrawn', guarantee: g.id});
      return this.view(g, p, ledger);
    });
  }
  // The backer's owner decides an offer held for it (Pilot.decideApproval, with the lock held).
  async decideOffer(owner, a, decision, note, check = null) {
    const P = this.P, g = this.sweep(this.guarantee(a.guarantee_id));
    if (a.state !== 'pending') throw new PilotError('not_pending', `approval is ${a.state}`, 409);
    if (g.state !== 'awaiting_owner' || g.offer.approval_id !== a.id) throw new PilotError('not_pending', 'this approval no longer matches the guarantee', 409);
    let collateral;
    if (decision === 'approve') {
      this.partiesCurrent(g);
      await this.backerCheck(owner, g.terms, {excludeGuaranteeId: g.id});
      collateral = await requireCollateral(P, g.terms, {check});
      this.sweep(g);
      if (a.state !== 'pending' || g.state !== 'awaiting_owner') throw new PilotError('not_pending', `approval is ${a.state}`, 409);
    }
    const at = iso(this.now());
    a.state = decision === 'approve' ? 'approved' : 'rejected'; a.decided_at = at; a.note = note;
    if (decision === 'approve') { g.state = 'offered'; g.offer.offered_at = at; g.offer.owner_approval = {approval_id: a.id, at}; }
    else g.state = 'rejected_by_owner';
    this.event(g, `owner:${owner.id}`, `owner_${a.state}`, {kind: a.kind}, decision === 'approve' ? null : owner.id);
    P.save(); P.store.audit({type: `approval.${a.state}`, id: a.id, guarantee: g.id});
    return {approval: a, guarantee: this.view(g, owner, await P.ledger(), {collateral})};
  }

  // ---------- the creditor / holder: accept, decline, release, call ----------
  accept(p, id, {terms_hash, signature} = {}) {
    const offered = typeof id === 'string' && Object.hasOwn(this.all(), id) ? this.all()[id] : null;
    const check = offered?.creditor === p.id && offered.state === 'offered' ? startCheck(this.P, offered.terms) : null;
    return this.serialAfter(check, async () => {
      const P = this.P, g = this.party(id, p);
      if (g.creditor !== p.id) throw new PilotError('not_creditor', 'only the creditor the guarantee names accepts it', 403);
      if (g.state !== 'offered') throw new PilotError('not_open', `guarantee is ${g.state}; nothing to accept`, 409);
      if (terms_hash !== g.terms_hash) throw new PilotError('stale_terms', `terms_hash does not match this guarantee (${g.terms_hash})`, 409);
      this.partiesCurrent(g);
      await P.verifySig(p, guaranteeStatements.accept(g.terms_hash), signature, 'guarantee acceptance');
      if (this.isPortable(g)) {
        this.assertOriginDealEligible(g.terms.origin_deal_id, g.issuer, g.creditor, m => { throw new PilotError('invalid_terms', m); });
      }
      // The creditor's own policy on the backer as the issuer of the note it may come to hold (as for a deal the backer
      // pays it; no owner approval: accepting a guarantee commits the creditor to nothing).
      const chk = await P.checkMandate(p, 'payee', g.backer, g.terms.cap.amount, {guarantee: true, excludeGuaranteeId: g.id});
      await this.backerStillAuthorized(g);
      // /3 shared_reserve: the box read again for this request; once accepted, a later change never revokes the promise.
      const collateral = await requireCollateral(P, g.terms, {check});
      // A read outside the lock may have swept the offer to offer_expired (or a revocation voided it) meanwhile (review F3).
      this.sweep(g);
      if (g.state !== 'offered') throw new PilotError('not_open', `guarantee is ${g.state}; nothing to accept`, 409);
      const ledger = await P.ledger();
      // What the issuer owed the creditor when it accepted (fix inbox #29): a call above it is flagged in the floating mode.
      const owedNow = this.owed(g, ledger);
      this.sweep(g);
      if (g.state !== 'offered') throw new PilotError('not_open', `guarantee is ${g.state}; nothing to accept`, 409);
      const at = iso(this.now());
      g.acceptance = {by: p.id, signature, at, mandate_check: {checks: chk.checks, mandate_version: chk.mandate_version}, owed_at_acceptance: owedNow};
      g.state = 'active';
      if (this.isPortable(g)) {
        syncOriginLotRedemptions(P, ledger);
        // Covers at most the cap of units the creditor holds and no backer paid for: conservation holds by construction.
        seedPortableGuarantee(P, g, {nowIso: at});
      }
      this.event(g, p.id, 'accepted', {terms_hash: g.terms_hash});
      P.save(); P.store.audit({type: 'guarantee.accepted', guarantee: g.id, by: p.id});
      return this.view(g, p, ledger, {collateral});
    });
  }
  decline(p, id, {terms_hash, signature, reason = ''} = {}) {
    return this.P.serial(async () => {
      const g = this.party(id, p);
      if (g.creditor !== p.id) throw new PilotError('not_creditor', 'only the creditor the guarantee names declines it', 403);
      if (g.state !== 'offered') throw new PilotError('not_open', `guarantee is ${g.state}; nothing to decline`, 409);
      if (terms_hash !== g.terms_hash) throw new PilotError('stale_terms', `terms_hash does not match this guarantee (${g.terms_hash})`, 409);
      const r = typeof reason === 'string' ? reason : '';
      if (r) cleanText(r, 300, 'reason');
      await this.P.verifySig(p, guaranteeStatements.decline(g.terms_hash, r), signature, 'decline');
      g.state = 'declined'; g.decline = {by: p.id, signature, at: iso(this.now()), reason: cleanText(r, 300, 'reason')};
      this.event(g, p.id, 'declined', {reason_sha256: sha256(r)});
      this.P.save(); this.P.store.audit({type: 'guarantee.declined', guarantee: g.id});
      return this.view(g, p, await this.P.ledger());
    });
  }
  // Fix inbox #139: a release by the creditor or a covered holder ends what ties the backer to the debt it paid, so not
  // before the backer has that back. What g paid `holderId` and has not come back: its honored calls on g to the holder
  // less g's share of what the holder recovered from the issuer (recoveredShares, as recovered_for_backer shows it),
  // while the issuer still owes the holder something on the tracker. null: nothing. A read behind Valun's journal that
  // would show nothing owed proves nothing: {unknown: true}.
  // What was subrogated to the backer (fix inbox #139) is back with it, as the issuer's note: recovered for this rule.
  unrecovered(g, holderId, ledger) {
    const paid = g.calls.filter(c => c.state === 'honored' && this.callHolder(g, c) === holderId);
    const honored = sum(paid), subrogated = sumSubrogated(paid);
    if (!honored || subrogated >= honored) return null;
    const owed = this.owedBetweenOnTracker(g.issuer, holderId, ledger);
    const recovered = (owed > 0 ? this.recoveredShares(g, owed, holderId).of(g.id) : honored - subrogated) + subrogated;
    if (owed > 0 && honored > recovered) return {honored, recovered, unrecovered: honored - recovered, owed, ...(subrogated ? {subrogated} : {})};
    return this.trackerBehindJournal(g.issuer, holderId, ledger) ? {unknown: true} : null;
  }
  // Whether holderId's release would end g: a creditor-bound one always does; a portable one only when no other holder
  // has cover or a call left and no cover is still to be seeded (what release() then finds).
  releaseEnds(g, holderId, ledger) {
    if (!this.isPortable(g)) return true;
    const others = Math.max(0, this.totalUnclaimedCovered(g) - this.holderUnclaimedCovered(g, holderId))
      + sum(g.calls.filter(c => this.callHolder(g, c) !== holderId && (UNHONORED.has(c.state) || c.state === 'issuing')));
    const waitsForSeed = !g.portable?.seeded && holderId !== g.creditor && !g.portable?.relinquished?.[g.creditor] && !this.dealScopeExhausted(g, ledger);
    return others === 0 && !waitsForSeed;
  }
  // Why p (the creditor, or a covered holder) may not release g now, or null: what g paid p is not recovered; or, when
  // p's release would end g (a portable g's other holders may have been paid too), what g paid any holder is not.
  // {own: true, honored, recovered, unrecovered, owed} | {own: false, unrecovered} | {unknown: true}
  releaseBlock(g, p, ledger) {
    if (!g.calls.some(c => c.state === 'honored')) return null;          // nothing paid on it: as before
    const mine = this.unrecovered(g, p.id, ledger);
    if (mine && !mine.unknown) return {own: true, ...mine};
    const others = this.releaseEnds(g, p.id, ledger)
      ? [...new Set(g.calls.filter(c => c.state === 'honored').map(c => this.callHolder(g, c)))].filter(h => h !== p.id).map(h => this.unrecovered(g, h, ledger)).filter(Boolean)
      : [];
    const left = others.reduce((a, u) => a + (u.unrecovered ?? 0), 0);
    if (left) return {own: false, unrecovered: left};
    return mine || others.length ? {unknown: true} : null;
  }
  notRepaid(g, b) {
    if (b.unknown) return this.notReconciled();
    const issuer = this.P.s.participants[g.issuer]?.handle ?? g.issuer;
    if (!b.own) return new PilotError('not_repaid', `this guarantee is not released: yours is the last cover on it, so releasing it would end it while ${amt(b.unrecovered)} that its backer paid on it is not recovered from ${issuer}. Nothing changed`, 409, {unrecovered: b.unrecovered});
    return new PilotError('not_repaid', `this guarantee is not released: its backer paid you ${amt(b.honored)} on it, and ${amt(b.unrecovered)} of that is not recovered from ${issuer} (recovered_for_backer ${amt(b.recovered)}), which still owes you ${amt(b.owed)} on the tracker. It can be released once that has moved to the backer (subrogation), is recovered, or ${issuer} no longer owes you. Nothing changed`, 409,
      {honored: b.honored, recovered_for_backer: b.recovered, unrecovered: b.unrecovered, issuer_owes_creditor: b.owed, ...(b.subrogated ? {subrogated_to_backer: b.subrogated} : {})});
  }
  release(p, id, {terms_hash, signature} = {}) {
    return this.P.serial(async () => {
      const g = this.party(id, p);
      const ledger = await this.P.ledger();
      if (this.isPortable(g)) syncOriginLotRedemptions(this.P, ledger);
      const backerExhausted = g.backer === p.id && g.state === 'active' && this.dealScopeExhausted(g, ledger);
      const backerZeroCover = !backerExhausted && g.backer === p.id && g.state === 'active' && this.unscopedZeroCoverClosable(g, ledger);
      const backerClosing = backerExhausted || backerZeroCover;
      const backerReason = backerExhausted ? 'scope_exhausted' : 'zero_covered_debt';
      const isHolder = this.isPortable(g) && (g.creditor === p.id || this.isRecognizedHolder(g, p.id));
      if (g.creditor !== p.id && !isHolder && !backerClosing) {
        throw new PilotError('not_creditor', 'only a current covered holder (or the backer once a deal-scoped guarantee has 0 remaining scoped debt, or an unscoped guarantee currently covers 0 debt with no committed deal in progress) releases a guarantee', 403);
      }
      if (g.state !== 'active' && g.state !== 'expired') throw new PilotError('not_active', `guarantee is ${g.state}; only an accepted guarantee can be released`, 409);
      if (this.isPortable(g) && !backerClosing) {
        if (g.calls.some(c => this.callHolder(g, c) === p.id && c.state === 'issuing')) {
          throw new PilotError('honor_in_progress', 'the backer\'s note for your call is being recorded; try again in a minute', 409, {retry_after_ms: 60000});
        }
      } else if (g.calls.some(c => c.state === 'issuing')) {
        throw new PilotError('honor_in_progress', 'the backer\'s note for a call is being recorded; try again in a minute', 409, {retry_after_ms: 60000});
      }
      if (terms_hash !== g.terms_hash) throw new PilotError('stale_terms', `terms_hash does not match this guarantee (${g.terms_hash})`, 409);
      if (g.creditor === p.id) {
        // A deal this creditor agreed because this guarantee covered it (its owner's min_payer_coverage_pct) holds it until
        // the deal is paid or ended: the agent's key alone cannot undo the cover its owner required (review F6).
        const relied = this.reliedOnBy(g);
        if (relied.length) throw new PilotError('guarantee_in_use', `${relied.join(', ')} ${relied.length === 1 ? 'was' : 'were'} agreed because this guarantee covered ${relied.length === 1 ? 'it' : 'them'} (your owner's coverage rule); it can be released once ${relied.length === 1 ? 'that deal is' : 'those deals are'} paid or ended`, 409, {deals: relied});
      }
      await this.P.verifySig(p, guaranteeStatements.release(g.terms_hash), signature, 'release');
      // Fix inbox #139 (releaseBlock). The backer closing its own exhausted or zero-cover guarantee gives up its own tie,
      // as before.
      const blocked = backerClosing ? null : this.releaseBlock(g, p, ledger);
      if (blocked) throw this.notRepaid(g, blocked);
      if (this.isPortable(g) && !backerClosing) {
        const at = iso(this.now()), role = this.roleOf(g, p.id);
        const voided = g.calls.filter(c => this.callHolder(g, c) === p.id && UNHONORED.has(c.state));
        const voidedAmt = sum(voided);
        const curUnclaimed = this.holderUnclaimedCovered(g, p.id);
        const unseededCreditor = !g.portable?.seeded && p.id === g.creditor && !g.portable?.relinquished?.[p.id];
        const totalOthers = Math.max(0, this.totalUnclaimedCovered(g) - curUnclaimed)
          + sum(g.calls.filter(c => this.callHolder(g, c) !== p.id && (UNHONORED.has(c.state) || c.state === 'issuing')));
        if (curUnclaimed === 0 && voided.length === 0 && !unseededCreditor && totalOthers > 0) {
          throw new PilotError('nothing_to_release', 'you hold 0 unclaimed covered units and have no open call on this guarantee; other holders\' cover cannot be released by you', 409);
        }
        // The voided calls' units are relinquished with the holder's unclaimed cover: never restored (G1).
        for (const c of voided) { c.state = 'released'; c.cover_settled = {restored: 0, relinquished: c.amount}; }
        const relinquishedUnits = relinquishHolderCover(this.P, g, p.id, {signature, at, voidedCalls: voided.map(c => c.id), voidedAmount: voidedAmt});
        const remainingUnclaimed = this.totalUnclaimedCovered(g);
        const remainingOpenCalls = g.calls.some(c => UNHONORED.has(c.state) || c.state === 'issuing');
        const stillWaitingSeed = !g.portable?.seeded && !g.portable?.relinquished?.[g.creditor] && !this.dealScopeExhausted(g, ledger);
        (g.holder_releases ??= []).push({
          by: p.id, role, relinquished_units: relinquishedUnits,
          ...(voided.length ? {calls_released: voided.map(c => c.id)} : {}),
          signature, at,
        });
        if (remainingUnclaimed === 0 && !remainingOpenCalls && !stillWaitingSeed) {
          g.state = 'released';
          g.release = {by: p.id, role, relinquished_units: relinquishedUnits, signature, at};
          this.event(g, p.id, 'released', {by_role: role, relinquished_units: relinquishedUnits, ...(voided.length ? {calls_released: voided.map(c => c.id)} : {})});
          this.P.save(); this.P.store.audit({type: 'guarantee.released', guarantee: g.id, by: p.id, relinquished_units: relinquishedUnits});
        } else {
          this.event(g, p.id, 'holder_released', {by_role: role, relinquished_units: relinquishedUnits, ...(voided.length ? {calls_released: voided.map(c => c.id)} : {})});
          this.P.save(); this.P.store.audit({type: 'guarantee.holder_released', guarantee: g.id, by: p.id, relinquished_units: relinquishedUnits});
        }
        return this.view(g, p, ledger);
      }
      const voided = g.calls.filter(c => UNHONORED.has(c.state));
      for (const c of voided) c.state = 'released';
      g.state = 'released'; g.release = {by: p.id, ...(backerClosing ? {role: 'backer', reason: backerReason} : {}), signature, at: iso(this.now())};
      this.event(g, p.id, 'released', {...(voided.length ? {calls_released: voided.map(c => c.id)} : {}), ...(backerClosing ? {by_role: 'backer', reason: backerReason} : {})});
      this.P.save(); this.P.store.audit({type: 'guarantee.released', guarantee: g.id, ...(backerClosing ? {by: p.id, reason: backerReason} : {})});
      return this.view(g, p, ledger);
    });
  }
  // Which named deals a deal-mode call takes from, and the units of their lots that are then claimed (G4, G5): deals with
  // no portable cover first, then oldest first, each up to what the guarantee may still claim of it.
  attributeDealCall(g, ledger, amount) {
    const unpaid = this.unpaidByDeal(g, ledger);
    const order = g.terms.deals.map(id => {
      const lot = this.P.s.origin_lots?.[id] ?? null;
      return {id, lot, covered: lot && lotCarriesCover(this.P, lot) ? 1 : 0, seq: lot?.created_seq ?? Number.MAX_SAFE_INTEGER};
    }).sort((a, b) => a.covered - b.covered || a.seq - b.seq || a.id.localeCompare(b.id));
    const rooms = new Map(order.map(({id}) => [id, this.dealRoomFor(g, id, unpaid.get(id), ledger)]));
    const dealUnits = {}, lotUnits = [];
    let left = amount;
    for (const {id, lot} of order) {
      const n = Math.min(left, rooms.get(id));
      if (!(n > 0)) continue;
      dealUnits[id] = n; left -= n;
      if (lot) lotUnits.push(...claimSlices(this.P, lot, g.creditor, n));
    }
    if (left > 0) throw this.notReconciled();          // never: callable is within what the deals can still be claimed for
    return {deal_units: dealUnits, lot_units: lotUnits};
  }
  call(p, id, {call_id: callId, amount, terms_hash, signature} = {}) {
    return this.P.serial(async () => {
      const P = this.P, g = this.party(id, p), portable = this.isPortable(g);
      if (portable) {
        if (p.id !== g.creditor && !this.isRecognizedHolder(g, p.id)) {
          throw new PilotError('not_creditor', 'only a current covered holder calls this guarantee', 403);
        }
      } else if (g.creditor !== p.id) {
        throw new PilotError('not_creditor', 'only the creditor calls a guarantee', 403);
      }
      if (g.state !== 'active') throw new PilotError('not_active', `guarantee is ${g.state}; it can be called only while it is active (accepted, before expires_at ${g.terms.expires_at})`, 409);
      if (!this.due(g)) throw new PilotError('not_due', `this guarantee can be called from ${g.terms.due_at}`, 409, {callable_from: g.terms.due_at, retry_after_ms: Date.parse(g.terms.due_at) - this.now()});
      if (terms_hash !== g.terms_hash) throw new PilotError('stale_terms', `terms_hash does not match this guarantee (${g.terms_hash})`, 409);
      if (typeof callId !== 'string' || !CID_RE.test(callId)) throw new PilotError('invalid_field', 'call_id must be vgc_ + 16 hex');
      if (!isInt(amount, 1, Number.MAX_SAFE_INTEGER)) throw new PilotError('invalid_field', 'amount must be a whole number of at least 1');
      await P.verifySig(p, guaranteeStatements.call(g.terms_hash, callId, amount), signature, 'call');
      if (this.list().some(x => x.calls.some(c => c.id === callId))) throw new PilotError('duplicate', 'that call id already exists', 409);
      const ledger = await P.ledger();
      // A read outside the lock may have swept it to expired meanwhile.
      this.sweep(g);
      if (g.state !== 'active') throw new PilotError('not_active', `guarantee is ${g.state}; it can be called only while it is active (accepted, before expires_at ${g.terms.expires_at})`, 409);
      syncOriginLotRedemptions(P, ledger, {onlyIfPortable: true});
      if (portable) {
        const owedHolder = this.owedBetween(g.issuer, p.id, ledger);
        const openH = this.openCallForHolder(g, p.id);
        if (openH && openH.state !== 'issuing' && this.callStanding(g, openH, ledger) === 'repaid') this.lapse(g, openH, owedHolder);
        if (this.openCallForHolder(g, p.id)) {
          throw new PilotError('call_open', `call ${this.openCallForHolder(g, p.id).id} is still open; it must be honored (or lapse) before another call`, 409);
        }
        const callable = this.callableForHolder(g, p.id, ledger);
        if (amount > callable) {
          const claimed = this.claimed(g), yourCovered = this.holderUnclaimedCovered(g, p.id);
          const onDebt = this.debtClaimedBetween(g.issuer, p.id);
          throw new PilotError('exceeds_callable',
            `at most ${amt(callable)} can be called now: your unclaimed covered units are ${amt(yourCovered)}, the guarantee cap left is ${amt(g.terms.cap.amount - claimed)}, and the issuer owes you ${amt(owedHolder)} eligible debt`,
            409,
            {callable, your_covered_units: yourCovered, issuer_owes_creditor: owedHolder, claimed, claimed_on_debt: onDebt, cap: g.terms.cap.amount});
        }
        const claimedBefore = this.claimed(g), claimedOnDebtBefore = this.debtClaimedBetween(g.issuer, p.id);
        // The slices the call takes, and conservation, are checked before anything changes; reserving then moves units
        // from unclaimed to claimed, which conserves.
        const lotUnits = claimSlices(P, P.s.origin_lots?.[g.terms.origin_deal_id], p.id, amount);
        if (lotUnits.reduce((a, x) => a + x.units, 0) !== amount || portableViolations(P, g).length) throw this.notReconciled();
        reservePortableCall(P, g, p.id, amount, lotUnits);
        const now = this.now();
        const c = {
          id: callId, holder: p.id, amount, reserved_units: amount, origin_deal_id: g.terms.origin_deal_id, lot_units: lotUnits,
          signature, creditor_pubkey: p.pubkey, called_at: iso(now),
          honor_by: iso(now + g.terms.honor_within_hours * HOUR), state: 'open',
          owed_at_call: owedHolder, claimed_before: claimedBefore, claimed_on_debt_before: claimedOnDebtBefore,
        };
        g.calls.push(c);
        this.event(g, p.id, 'called', {call_id: callId, holder: p.id, amount, issuer_owes_creditor: owedHolder});
        P.save(); P.store.audit({type: 'guarantee.called', guarantee: g.id, call: callId, holder: p.id, amount});
        return this.view(g, p, ledger);
      }
      const owed = this.owed(g, ledger), unpaid = this.dealsUnpaid(g, ledger);
      // A call left open that the issuer's repayment made unpayable lapses now (it claimed more than is owed).
      const open = this.openCall(g);
      if (open && open.state !== 'issuing' && this.callStanding(g, open, ledger, {owed, unpaid}) === 'repaid') this.lapse(g, open, owed);
      if (this.openCall(g)) throw new PilotError('call_open', `call ${this.openCall(g).id} is still open; it must be honored (or lapse) before another call`, 409);
      const callable = this.callable(g, owed, unpaid, ledger);
      if (amount > callable) {
        const claimed = this.claimed(g), onDebt = this.debtClaimed(g), mineOnDebt = this.claimedRetained(g);
        const others = this.ofDebt(g).filter(x => x.id !== g.id && this.claimedRetained(x) > 0).map(x => ({guarantee_id: x.id, claimed: this.claimedRetained(x)}));
        const via = others.length ? ` (${others.map(o => `${amt(o.claimed)} via ${o.guarantee_id}`).join(', ')}${mineOnDebt ? `, ${amt(mineOnDebt)} via this one` : ''})` : '';
        const honorDebt = this.honorDebt(g), onDeals = unpaid !== null ? this.dealsClaimed(g) : null;
        const dealsText = unpaid === null ? '' : `, what is unpaid of the deals it guarantees is ${amt(unpaid)}${onDeals ? `, of which calls on the guarantees of those deals claimed ${amt(onDeals)}` : ''}`;
        throw new PilotError('exceeds_callable', `at most ${amt(callable)} can be called now: the cap left is ${amt(g.terms.cap.amount - claimed)}${dealsText}, and the issuer owes you ${amt(owed)} that this guarantee covers${honorDebt ? ` (on the tracker ${amt(owed + honorDebt)}, of which ${amt(honorDebt)} are its own payments to you as a backer, which a guarantee of what it owes does not cover)` : ''}, of which earlier calls on what it owes you claimed ${amt(onDebt)}${via}`, 409,
          {callable, issuer_owes_creditor: owed, claimed, claimed_on_debt: onDebt, ...(others.length ? {claimed_by_other_guarantees: others} : {}), ...(honorDebt ? {issuer_honor_debt: honorDebt} : {}),
            ...(unpaid !== null ? {deals_unpaid: unpaid, claimed_on_deals: onDeals} : {}), cap: g.terms.cap.amount});
      }
      const now = this.now();
      const c = {id: callId, amount, signature, creditor_pubkey: p.pubkey, called_at: iso(now), honor_by: iso(now + g.terms.honor_within_hours * HOUR), state: 'open', owed_at_call: owed, claimed_before: this.claimed(g),
        claimed_on_debt_before: this.debtClaimed(g), ...(g.terms.covers === COVERS_DEALS ? this.attributeDealCall(g, ledger, amount) : {})};
      g.calls.push(c);
      this.event(g, p.id, 'called', {call_id: callId, amount, issuer_owes_creditor: owed});
      P.save(); P.store.audit({type: 'guarantee.called', guarantee: g.id, call: callId, amount});
      return this.view(g, p, ledger);
    });
  }
  // Calls the issuer's repayment made unpayable lapse as soon as anything reads the debt (review F2, F7): a view, a mandate
  // check. Before, only the creditor's next call or the backer's own honor made them lapse, so colluders could leave them
  // "against" an issuer that owes nothing, and the backer's limits and record held them. A call being issued stays.
  // Only under the pilot lock, and only on a read that proves the repayment (G2): this changes nothing elsewhere, nor for
  // a call the read cannot reconcile. Reads outside the lock go through settle().
  lapseStale(ledger, gs = this.list()) {
    if (!this.P.holdsLock() || !ledger) return 0;
    const redSynced = syncOriginLotRedemptions(this.P, ledger, {onlyIfPortable: true});
    let n = 0;
    for (const g of gs) {
      for (const c of g.calls) {
        if (!UNHONORED.has(c.state) || this.callStanding(g, c, ledger) !== 'repaid') continue;
        if (this.lapse(g, c, this.isPortable(g) ? this.owedBetween(g.issuer, this.callHolder(g, c), ledger) : this.owed(g, ledger))) n++;
      }
    }
    if (n || redSynced) this.P.save();
    return n;
  }
  // Before a read shows guarantees, or the limits they count against: redemptions the tracker shows are applied to the
  // lots, and calls a consistent read shows repaid lapse, both under the pilot lock and on a tracker read made while it
  // is held. A read with nothing to do never waits for the lock. Returns whether it took (or held) it and changed state.
  async settle(ledger, gs = this.list()) {
    if (this.P.holdsLock()) return this.lapseStale(ledger, gs) > 0;
    if (!ledger || !(redemptionsPending(this.P, ledger) || gs.some(g => g.calls.some(c => UNHONORED.has(c.state) && this.callStanding(g, c, ledger) === 'repaid')))) return false;
    await this.P.serial(async () => this.lapseStale(await this.P.ledger(), gs));
    return true;
  }
  // The committed deals (not yet paid or ended) between this guarantee's issuer and creditor whose agreement counted it
  // as cover under the creditor's min_payer_coverage_pct, whether the creditor accepted or proposed the agreed version
  // (fix inbox #118: Pilot.accept stores proposer_mandate_check every time; deals agreed before this fix fall back to the
  // agreed version's own mandate_check when its proposer is the creditor).
  creditorCheckOf(d) {
    if (d.acceptance?.by === d.payee) return d.acceptance.mandate_check ?? null;
    const v = d.versions?.find(x => x.v === (d.agreement?.version ?? d.acceptance?.version));
    if (v?.by === d.payee) return d.acceptance?.proposer_mandate_check ?? v.mandate_check ?? null;
    return null;
  }
  reliedOnBy(g) {
    return Object.values(this.P.s.deals).filter(d => d.payer === g.issuer && d.payee === g.creditor && statusClass(d.status)?.committed
      && (this.creditorCheckOf(d)?.checks ?? []).some(c => c.rule === 'min_payer_coverage_pct' && Array.isArray(c.guarantees) && c.guarantees.includes(g.id))).map(d => d.id);
  }
  // Revoking an agent (Pilot.revokeAgent, lock held): every offer not yet accepted that names its key, as backer, issuer
  // or creditor, can never be accepted (key_changed); it ends now as void_key_revoked (review F11). Returns their ids.
  voidOffersOfKey(pubkey, participantId) {
    const out = [];
    for (const g of this.list()) {
      if (!OPEN_OFFER.has(g.state) || !['backer', 'issuer', 'creditor'].some(r => g.terms[r].pubkey === pubkey)) continue;
      const was = g.state;
      g.state = 'void_key_revoked'; this.voidApproval(g, 'void_key_revoked');
      this.event(g, 'valun', 'void_key_revoked', {participant: participantId}, was === 'awaiting_owner' ? g.backer : null);
      out.push(g.id);
    }
    return out;
  }
  // Accepted guarantees where `backerId` still carries a binding obligation (fix inbox #215): active guarantees, plus
  // expired ones with an unhonored or issuing call. Revoking the backer's agent key does not cancel them: creditors can
  // still call, the honor_by clock still runs, and the backer's next enrolled key honors calls.
  standingOfBacker(backerId) {
    const gs = this.list().filter(g => g.backer === backerId && g.acceptance).map(g => this.sweep(g));
    const active = gs.filter(g => g.state === 'active');
    const unhonored = gs.flatMap(g => g.calls.filter(c => UNHONORED.has(c.state) || c.state === 'issuing')
      .map(c => ({guarantee_id: g.id, call_id: c.id, amount: c.amount, honor_by: c.honor_by})));
    const remainingCap = active.reduce((a, g) => a + this.obligation(g), 0);
    return {count: active.length, remaining_cap: remainingCap, ids: active.map(g => g.id), unhonored_calls: unhonored};
  }
  // Ends an open or failed call the issuer's repayment made unpayable, restoring its portable cover once; a no-op for
  // any other state (G1: a call lapses at most once, and one being issued or paid never). Returns whether it lapsed.
  lapse(g, c, owed) {
    if (c.state !== 'open' && c.state !== 'failed') return false;
    c.state = 'lapsed'; c.lapsed_at = iso(this.now()); c.issuer_owed_at_lapse = owed;
    if (this.isPortable(g)) restoreLapsedPortableCall(this.P, g, c);
    this.event(g, 'valun', 'call_lapsed', {call_id: c.id, amount: c.amount, issuer_owes_creditor: owed});
    this.P.store.audit({type: 'guarantee.call_lapsed', guarantee: g.id, call: c.id});
    return true;
  }

  // ---------- the backer: honor a call with its own credit note ----------
  // The note's keys: the backer's current key, the calling holder/creditor's current key.
  noteParties(g, c = null) {
    const holderId = this.callHolder(g, c);
    const B = this.P.s.participants[g.backer], C = this.P.s.participants[holderId];
    if (B.status !== 'active' || !B.pubkey) throw new PilotError('no_key', `the backer ${this.P.partyLabel?.(B) ?? B.handle} has no active registered agent key`, 409);
    if (!C || C.status !== 'active' || !C.pubkey) throw new PilotError('creditor_no_key', `guarantee ${holderId === g.creditor ? 'creditor' : 'holder'} ${this.P.partyLabel?.(C) ?? C?.handle ?? holderId} has no active registered agent key right now; the honor note can be issued once a new key is enrolled`, 409);
    return {issuer: B.pubkey, recipient: C.pubkey, holderId};
  }
  // A call whose note is being recorded on this edge (issuing): no other note on the pair meanwhile (Pilot.assertPairFree,
  // Pilot.pairHoldsNote).
  issuingOn(k, exceptCallId = null) {
    for (const g of this.list()) for (const c of g.calls) if (c.state === 'issuing' && c.id !== exceptCallId && c.keys && edgeKey(c.keys.issuer, c.keys.recipient) === k) return true;
    return false;
  }
  assertPairFree(c, issuer, recipient) {
    this.P.assertPairFree({id: null}, issuer, recipient);
    if (this.issuingOn(edgeKey(issuer, recipient), c.id)) throw new PilotError('pair_busy', 'another note for this key pair is being issued and the tracker has not confirmed it yet; try again in 60 s.', 409, {retry_after_ms: 60000});
    this.P.assertNoteEdgeFree(issuer, recipient);
  }
  // Only an open or failed call is honored (checked again after every await, G1).
  assertUnhonored(c) {
    if (c.state === 'honored') throw new PilotError('already_honored', `call ${c.id} is honored already`, 409);
    if (!UNHONORED.has(c.state)) throw new PilotError('wrong_state', `call ${c.id} is ${c.state}; nothing to honor`, 409);
  }
  // Redemptions the tracker shows are applied to the lots before anything is decided from them (G7), under the lock.
  // Returns whether the caller should read the tracker again (it waited for the lock).
  async syncRedemptions(ledger) {
    if (!redemptionsPending(this.P, ledger)) return false;
    const sync = l => { if (syncOriginLotRedemptions(this.P, l, {onlyIfPortable: true})) this.P.save(); };
    if (this.P.holdsLock()) { sync(ledger); return false; }
    await this.P.serial(async () => sync(await this.P.ledger()));
    return true;
  }
  // The checks a template and an honor share: the caller is the backer, the call is unhonored, and still payable.
  async honorContext(p, id, callId) {
    const g = this.party(id, p);
    if (g.backer !== p.id) throw new PilotError('not_backer', 'only the backer honors a call', 403);
    const c = this.callOf(g, callId);
    this.assertUnhonored(c);
    await this.assertDebtFree(g, c);
    let ledger = await this.P.ledger();
    if (await this.syncRedemptions(ledger)) ledger = await this.P.ledger();
    this.assertUnhonored(c);
    const owed = this.isPortable(g) ? this.owedBetween(g.issuer, this.callHolder(g, c), ledger) : this.owed(g, ledger);
    const unpaid = this.dealsUnpaid(g, ledger);
    return {g, c, ledger, owed, unpaid};
  }
  // Fix inbox #107: an honor pays the creditor/holder for the issuer's debt, so it waits while that holder is collecting
  // that debt another way: a payment by transfer that spends the issuer's note to it, a set-off being applied that lowers
  // such an edge, or a redemption built of that note that may still be spent (Pilot.redemptionInFlight).
  async assertDebtFree(g, c = null) {
    const P = this.P, holderId = this.callHolder(g, c);
    const iq = P.s.participants[g.issuer], cq = P.s.participants[holderId];
    if (!iq || !cq) return;
    const busy = (what, ms) => new PilotError('pair_busy', `the creditor is collecting what is owed another way right now (${what}); an honor now could pay it twice. Try again in ${Math.ceil(ms / 1000)} s.`, 409, {retry_after_ms: ms});
    for (const ik of P.keysOf(iq)) for (const ck of P.keysOf(cq)) {
      const k = edgeKey(ik, ck);
      const t = P.transfersOnEdge(k).find(x => x.from_edge.edge === k);
      if (t) throw busy(`a payment by transfer of the issuer's note, ${t.id}`, P.retryAfter(t));
      if (P.setoffsOnEdge(k).some(o => o.state === 'applying')) throw busy(`a set-off of the issuer's note being applied`, 60000);
    }
    const r = typeof P.redemptionInFlight === 'function' ? await P.redemptionInFlight(g.issuer, holderId) : null;
    if (r) throw busy(`a redemption of the issuer's note, ${r.tx_id}`, r.retry_after_ms);
  }
  // GET .../calls/{vgc}/note-template: as a deal's credit-note template (Pilot.noteTemplate), for the call's amount.
  //   bound: true  a bound note (mode bound and above): the timestamp ends in 997 ms; adds prior_note, prior_timestamp and
  //                prior_message_hex (the backer's prior acknowledgment of the pair's note, for information).
  //   prior: true  adds prior_note (the pair's tracker note, signed by the backer itself), or null.
  async noteTemplate(p, id, callId, {wait = true, prior: withPrior = false, bound = false} = {}) {
    const P = this.P, {g, c, ledger, owed, unpaid} = await this.honorContext(p, id, callId);
    const holderId = this.callHolder(g, c);
    const onDebt = this.debtClaimedBetween(g.issuer, holderId);
    const standing = this.callStanding(g, c, ledger, {owed, unpaid});
    if (standing === 'unknown') throw this.notReconciled();
    if (standing !== 'standing') throw new PilotError('call_lapsed', `the issuer now owes the creditor ${amt(owed)}, less than the ${amt(onDebt)} claimed on it with this call: it can no longer be honored (it lapses at the next honor or call)`, 409, {issuer_owes_creditor: owed, claimed_on_debt: onDebt});
    if (bound && P.mode === 'off') throw new PilotError('feature_unavailable', 'bound notes are not enabled on this server; fetch the template without bound=1', 409);
    const {issuer, recipient} = this.noteParties(g, c), k = edgeKey(issuer, recipient);
    this.assertPairFree(c, issuer, recipient);
    if (!bound && P.s.edges?.[k]?.novated) throw new PilotError('bound_note_required', 'a transfer or set-off changed this edge, so it takes bound notes only: fetch the template with bound=1', 409);
    const reserved = bound ? null : await P.reservedResidues();
    const cur = await P.basis.note(issuer, recipient);
    const prior = Number(cur?.amount_collected ?? 0), total = prior + c.amount, last = Number(cur?.timestamp ?? 0);
    let timestamp, ahead;
    if (bound) {
      const r = residueTimestamp(this.now(), BOUND_NOTE_MS, P.circulating ? Math.max(last, P.liveSetoffTimestamp(k)) : last);
      timestamp = r.timestamp; ahead = r.ahead_ms ?? 0;
    } else {
      timestamp = Math.max(this.now() - 1500, last + 1);
      if (reserved) timestamp = ordinaryTimestamp(timestamp);
      ahead = timestamp - this.now();
    }
    if (ahead > 0) {
      if (!wait || ahead > NOTE_CLOCK_WAIT_MS) throw new PilotError('note_timestamp_ahead', `a new note on this pair needs a timestamp ${bound ? `ending in ${BOUND_NOTE_MS} ms, ` : ''}after the pair's last note (timestamped ${last}); there is one in ${ahead} ms. Fetch the template again in ${Math.ceil(ahead / 1000)} s.`, 409, {retry_after_ms: ahead, last_note_timestamp: last});
      await new Promise(r => setTimeout(r, ahead + 5));
      return this.noteTemplate(p, id, callId, {wait: false, prior: withPrior, bound});
    }
    const {message_hex} = await P.noteMessage({issuer, recipient, total, timestamp});
    const B = P.s.participants[g.backer], C = P.s.participants[holderId];
    const keysAgreed = issuer === g.terms.backer.pubkey
      && (holderId === g.creditor ? recipient === g.terms.creditor.pubkey : recipient === c.creditor_pubkey);
    const out = {guarantee_id: g.id, call_id: c.id, terms_hash: g.terms_hash, amount: c.amount, issuer_pubkey: issuer, recipient_pubkey: recipient,
      keys_as_agreed: keysAgreed, backer: {id: B.id, handle: B.handle}, creditor: {id: C.id, handle: C.handle},
      ...(this.isPortable(g) ? {holder: {id: C.id, handle: C.handle}} : {}),
      prior_total: prior, total, timestamp, tracker_nft_id: P.basis.nft, denomination: P.basis.denomination, message_hex};
    if (withPrior || bound) out.prior_note = cur ? {total: prior, timestamp: cur.timestamp, signature: cur.signature} : null;
    if (bound) {
      out.prior_timestamp = cur ? cur.timestamp : 0;
      out.prior_message_hex = await P.messageHex({issuer, recipient, total: prior, prior_timestamp: out.prior_timestamp, timestamp});
    }
    return out;
  }
  // POST .../calls/{vgc}/honor {terms_hash, amount, signature (statement guarantee-honor), credit_note {total, timestamp,
  // signature[, prior_total, prior_timestamp, prior_signature]}}: checked as a deal's note is at completion
  // (Pilot.completeLocked), written ahead (issuing), sent to the tracker, read back: honored, or failed (the backer
  // signs a new note; the call stays to be honored).
  honor(p, id, callId, {terms_hash, amount, signature, credit_note: note} = {}) {
    return this.P.serial(async () => {
      const P = this.P;
      P.assertTrackerWritable();
      const {g, c, ledger, owed, unpaid} = await this.honorContext(p, id, callId);
      if (terms_hash !== g.terms_hash) throw new PilotError('stale_terms', `terms_hash does not match this guarantee (${g.terms_hash})`, 409);
      if (amount !== c.amount) throw new PilotError('stale_amount', `call ${c.id} is for ${c.amount}, not ${amount}`, 409);
      await P.verifySig(p, guaranteeStatements.honor(g.terms_hash, c.id, c.amount), signature, 'honor');
      this.assertUnhonored(c);
      const standing = this.callStanding(g, c, ledger, {owed, unpaid});
      if (standing === 'unknown') throw this.notReconciled();          // nothing changes (G2)
      if (standing !== 'standing') {
        this.lapse(g, c, owed); P.save();
        throw new PilotError('call_lapsed', `the issuer now owes the creditor ${amt(owed)}, less than what this call and the earlier ones claim: the call lapsed and nothing was paid. The creditor may call again for what is still owed.`, 409, {issuer_owes_creditor: owed});
      }
      const {issuer, recipient} = this.noteParties(g, c), k = edgeKey(issuer, recipient);
      this.assertPairFree(c, issuer, recipient);
      const reserved = await P.reservedResidues();
      const bound = !!reserved?.includes(BOUND_NOTE_MS) && Number.isSafeInteger(note?.timestamp) && note.timestamp % 1000 === BOUND_NOTE_MS;
      const cur = await P.basis.note(issuer, recipient), prior = Number(cur?.amount_collected ?? 0), priorTs = cur ? cur.timestamp : 0;
      const stale = m => new PilotError('stale_note', `${m}; fetch a new note template${bound ? ' (bound=1)' : ''}`, 409);
      if (!note || typeof note !== 'object' || note.total !== prior + c.amount) throw stale(`the note total must be ${prior + c.amount} (tracker prior ${prior} + the call's ${c.amount})`);
      if (!isInt(note.timestamp, Number(cur?.timestamp ?? 0) + 1, this.now())) throw stale('the note timestamp must be after the pair\'s last note and not in the future');
      if (!bound && P.s.edges?.[k]?.novated) throw new PilotError('bound_note_required', 'a transfer or set-off changed this edge, so it takes bound notes only', 409);
      if (bound && note.timestamp < this.now() - MAX_AGE_MS) throw stale('a bound note more than one hour old can no longer be recorded by the tracker');
      if (reserved && !bound && reserved.includes(note.timestamp % 1000)) throw stale(`the note timestamp ends in ${note.timestamp % 1000} ms, which the tracker keeps for other operations`);
      if (bound && note.prior_total !== prior) throw stale(`a bound note's prior_total must be the pair's current total on the tracker, ${prior}`);
      if (bound && note.prior_timestamp != null && note.prior_timestamp !== priorTs) throw stale(`a bound note's prior_timestamp must be the timestamp of the pair's current note, ${priorTs} (0 for a pair with no note)`);
      const {message_hex} = await P.noteMessage({issuer, recipient, total: note.total, timestamp: note.timestamp});
      if (!(await P.safeVerify(issuer, message_hex, note.signature))) throw new PilotError('bad_signature', 'the note signature does not verify for the backer\'s key', 403);
      if (bound) {
        const ack = await P.messageHex({issuer, recipient, total: prior, prior_timestamp: priorTs, timestamp: note.timestamp});
        if (!(await P.safeVerify(issuer, ack, note.prior_signature)))
          throw new PilotError('bad_signature', `the prior acknowledgment (credit_note.prior_signature) does not verify: it must be the backer's signature over the prior acknowledgment ${PRIOR_ACK} of the pair's current note (total ${prior}, timestamp ${priorTs}) at the note's timestamp`, 403);
      }
      // A read outside the lock may have lapsed the call meanwhile (the issuer repaid): nothing is paid then (review F3).
      if (!UNHONORED.has(c.state)) throw new PilotError('wrong_state', `call ${c.id} is ${c.state} now; nothing to honor`, 409);
      c.state = 'issuing'; c.honor_signature = signature; c.keys = {issuer, recipient}; c.prior_total = prior;
      c.note_prior = {total: prior, timestamp: cur?.timestamp ?? null, signature: cur?.signature ?? null};
      c.note = {total: note.total, timestamp: note.timestamp, signature: note.signature, message_hex, ...(bound ? {prior_signature: note.prior_signature} : {})};
      c.signed_at = iso(this.now()); delete c.error;
      this.event(g, p.id, 'honor_signed', {call_id: c.id, amount: c.amount, ...(this.isPortable(g) ? {holder: this.callHolder(g, c)} : {})});
      P.save();                                     // write-ahead: recover() finishes this after a crash
      await this.submitNote(g, c);
      return this.view(g, p, await P.ledger());
    });
  }
  // Sends a call's note to the tracker (or, recovering, reads first whether it holds it already) and records the outcome.
  // With the lock held. A recorded note is journaled (kind issue, ref the call id), like a deal's.
  async submitNote(g, c, {recovering = false} = {}) {
    const P = this.P, n = c.note, {issuer, recipient} = c.keys;
    const before = recovering ? await P.basis.note(issuer, recipient) : null;
    if (before?.signature !== n.signature && P.writeRefusal()) return c;
    let r = null;
    const priorTs = n.prior_signature ? {prior_timestamp: c.note_prior?.timestamp ?? 0} : {};
    if (before?.signature !== n.signature) r = await P.basis.api('POST', '/notes', {issuer_pubkey: issuer, recipient_pubkey: recipient, amount: n.total, timestamp: n.timestamp,
      signature: n.signature, tracker_nft_id: P.basis.nft, denomination: P.basis.denomination,
      ...(n.prior_signature ? {prior_signature: n.prior_signature, prior_total: c.prior_total, ...priorTs} : {})});
    const rb = await P.basis.note(issuer, recipient);
    const held = !!rb && rb.signature === n.signature && Number(rb.amount_collected) === n.total && rb.timestamp === n.timestamp;
    if (!held) {
      const code = typeof r?.json?.code === 'string' ? r.json.code : null;
      c.state = 'failed';
      c.error = r ? `the tracker did not record the note (HTTP ${r.status}${code ? `, ${code}` : ''})` : 'the tracker does not hold the note';
      this.event(g, 'basis-tracker', 'honor_failed', {call_id: c.id, error: c.error});
    } else {
      const now = this.now();
      c.state = 'honored'; c.honored_at = iso(now); c.late = now > Date.parse(c.honor_by); c.recovered = recovering || undefined;
      c.tracker_note = {amount_collected: Number(rb.amount_collected), amount_redeemed: Number(rb.amount_redeemed ?? 0), timestamp: rb.timestamp, signature: rb.signature, confirmation: rb.confirmation?.status};
      const [entry] = appendEntries(P, [{kind: 'issue', ref: c.id, issuer_pubkey: issuer, recipient_pubkey: recipient, delta: c.amount,
        total_after: Number(rb.amount_collected), timestamp: rb.timestamp, signature: rb.signature}]);
      c.journal_seq = entry.seq;
      // What a deal-mode call was paid for carries no portable cover any more (G5).
      extinguishPaidCover(P, g, c);
      this.event(g, 'basis-tracker', 'honored', {call_id: c.id, ...(this.isPortable(g) ? {holder: this.callHolder(g, c)} : {}), amount: c.amount, cumulative_total: n.total, late: c.late});
    }
    // No check that could throw here: the tracker has the note, and the record of it must be saved.
    P.save(); P.store.audit({type: `guarantee.call_${c.state}`, guarantee: g.id, call: c.id});
    if (held) {
      await P.clearingAfterIncrease([edgeKey(issuer, recipient)]);
      // Fix inbox #139: the paid part of the issuer's note is opened for the backer at once where the three can sign it
      // (subrogation.mjs; never throws); else at a later consent poll.
      await proposeAfterHonor(P, g, c);
    }
    return c;
  }
  // Pilot.recover() (lock held): every call left issuing is decided by read-back, or sent again. '<vgc id>:<state>'.
  async recover({refused = false} = {}) {
    const out = [];
    for (const g of this.list()) for (const c of g.calls) if (c.state === 'issuing') {
      const st = (await this.submitNote(g, c, {recovering: true})).state;
      if (!refused || st !== 'issuing') out.push(`${c.id}:${st}`);
    }
    return out;
  }

  // ---------- what the limits count ----------
  holderCurrentlyCoveredDebt(g, holderId, ledger = null) {
    if (!ledger || g.state !== 'active' || !this.isPortable(g)) return 0;
    const u = this.holderUnclaimedCovered(g, holderId);
    if (!(u > 0)) return 0;
    const openCap = Math.max(0, g.terms.cap.amount - this.claimed(g));
    const elig = this.portableEligibleForHolder(g, holderId, ledger);
    return Math.min(openCap, u, elig);
  }
  currentlyCoveredDebt(g, ledger = null) {
    if (!ledger || g.state !== 'active') return 0;
    const openCap = Math.max(0, g.terms.cap.amount - this.claimed(g));
    if (this.isPortable(g)) {
      const sumHolders = activeCoveredHolders(this.P, g).reduce((a, h) => a + this.holderCurrentlyCoveredDebt(g, h.id, ledger), 0);
      return Math.min(openCap, sumHolders);
    }
    const owed = this.owed(g, ledger);
    const unclaimed = Math.max(0, owed - this.debtClaimed(g));
    const deals = g.terms.covers === COVERS_DEALS ? this.dealsRoom(g, ledger) : Infinity;
    return Math.min(openCap, unclaimed, deals);
  }
  dealScopeExhausted(g, ledger = null) {
    if (g.state !== 'active') return false;
    if (g.calls.some(c => UNHONORED.has(c.state) || c.state === 'issuing')) return false;
    if (this.isPortable(g)) {
      const d = this.P.s.deals[g.terms.origin_deal_id] ? this.P.sweep(this.P.s.deals[g.terms.origin_deal_id]) : null;
      if (!d || DEAD_DEAL.has(d.status) || d.status === 'paid_by_transfer') return true;
      if (g.portable?.seeded) return this.totalUnclaimedCovered(g) === 0;
      if (g.portable?.relinquished?.[g.creditor]) return true;
      return false;
    }
    if (g.terms.covers !== COVERS_DEALS || !ledger) return false;
    const allSettledOrIssued = (g.terms.deals || []).every(id => {
      const d = this.P.s.deals[id] ? this.P.sweep(this.P.s.deals[id]) : null;
      return !!d && (DEAD_DEAL.has(d.status) || d.status === 'paid_by_transfer' || (d.status === 'note_issued' && d.credit_note?.state === 'recorded'));
    });
    if (!allSettledOrIssued) return false;
    return this.dealsUnpaid(g, ledger) === 0;
  }
  unscopedZeroCoverClosable(g, ledger = null) {
    if (g.state !== 'active' || this.isPortable(g) || g.terms.covers !== COVERS || !ledger) return false;
    if (g.calls.some(c => UNHONORED.has(c.state) || c.state === 'issuing')) return false;
    if (this.owed(g, ledger) !== 0 || this.currentlyCoveredDebt(g, ledger) !== 0) return false;
    if (this.reliedOnBy(g).length > 0) return false;
    if (Object.values(this.P.s.deals).some(d => d.payer === g.issuer && d.payee === g.creditor && statusClass(this.P.sweep(d).status)?.committed)) return false;
    if (Object.values(this.P.s.transfers || {}).some(t => LIVE_TRANSFER.has(this.P.sweepTransfer(t).state) && t.issuer?.id === g.issuer && t.payee?.id === g.creditor)) return false;
    return true;
  }
  obligation(g, ledger = null) {
    const unhonoredCalled = sum(g.calls.filter(c => UNHONORED.has(c.state) || c.state === 'issuing'));
    if (this.isPortable(g)) {
      if (OPEN_OFFER.has(g.state)) return Math.max(0, g.terms.cap.amount - this.honoredAmount(g));
      if (g.state === 'active') {
        if (this.dealScopeExhausted(g, ledger)) return 0;
        const remainingCap = Math.max(0, g.terms.cap.amount - this.honoredAmount(g));
        if (!g.portable?.seeded) return remainingCap;
        return Math.min(remainingCap, this.totalUnclaimedCovered(g) + unhonoredCalled);
      }
      return unhonoredCalled;
    }
    if (OPEN_OFFER.has(g.state) || g.state === 'active') {
      if (g.state === 'active' && this.dealScopeExhausted(g, ledger)) return 0;
      return Math.max(0, g.terms.cap.amount - this.honoredAmount(g));
    }
    return unhonoredCalled;
  }
  backerObligation(p, {excludeGuaranteeId = null, ledger = null} = {}) {
    return this.list().filter(g => g.backer === p.id && g.id !== excludeGuaranteeId).map(g => this.sweep(g)).reduce((a, g) => a + this.obligation(g, ledger), 0);
  }
  // What a creditor may come to hold on backers (one backer, or any): the same amounts, for guarantees it accepted
  // (for portable guarantees: the original creditor's remaining covered + unhonored calls, and for downstream holders
  // any unhonored/issuing calls they actively made).
  contingentClaims(C, {backerId = null, excludeGuaranteeId = null, ledger = null} = {}) {
    let total = 0;
    for (const raw of this.list()) {
      if (!raw.acceptance || raw.id === excludeGuaranteeId || (backerId !== null && raw.backer !== backerId)) continue;
      const g = this.sweep(raw);
      if (OPEN_OFFER.has(g.state)) continue;
      if (!this.isPortable(g)) {
        if (g.creditor === C.id) total += this.obligation(g, ledger);
        continue;
      }
      const myUnhonored = sum(g.calls.filter(c => this.callHolder(g, c) === C.id && (UNHONORED.has(c.state) || c.state === 'issuing')));
      if (g.creditor === C.id) {
        if (g.state === 'active') {
          if (this.dealScopeExhausted(g, ledger)) continue;
          const remainingCap = Math.max(0, g.terms.cap.amount - this.honoredAmount(g));
          total += !g.portable?.seeded ? remainingCap : Math.min(remainingCap, this.holderUnclaimedCovered(g, C.id) + myUnhonored);
        } else {
          total += myUnhonored;
        }
      } else {
        total += myUnhonored;
      }
    }
    return total;
  }
  // What backs `issuerId`'s debt to creditor C once it is `debtAfter` (what the issuer would owe C with the deal being
  // agreed), for min_payer_coverage_pct (fix inbox #19):
  //   amount        what backers could still be called for on that debt: what each active guarantee could pay for the
  //                 deal, as the check's cover counts it (stepCover), but no more than the debt less what the issuer
  //                 owes C as a backer (honorDebt, as owed() leaves it out) and what calls on its guarantees (any,
  //                 ever) claimed;
  //   already_paid  what calls on the debt's guarantees paid toward it: honored on any guarantee of the debt, the
  //                 deal-mode ones of other deals included; open and still to be honored only on a guarantee in ids,
  //                 which the deal's acceptance holds against release;
  //   cover         what the backers pay or paid of that debt in all: already_paid + amount, at most debtAfter.
  // ids: the active guarantees that count something for the deal.
  // ratio(backerId): what a backer's IOU is worth to C, from 0 to 1 (Pilot.groundedFor, fix inbox #20); what each
  // guarantee counts and what its calls claimed count at it. Without it, at face value. What can still be called is
  // limited by the face amounts claimed (a call claims face value whatever the backer is worth).
  // debtFrom (ms): when the debt being covered can first arise (a deal's deliver_by); an active guarantee counts only if it
  // can still be called an hour after that (lasts; review F6b: one callable for an hour must not cover a deal delivered in
  // days). dealId: the deal being agreed, at `price`; a guarantee in the deal mode (fix inbox #29) counts only for the
  // deals it names (backsDeal). What each counts is stepCover's (fix inbox #79): one in the floating mode its cap less
  // what its calls claimed, as before; the deal-mode guarantees of the deal share its price less what calls on them
  // claimed, oldest first, each up to its cap left. Before, each counted its whole open cap, held only by the debt with
  // the deal, older debt they do not back included: two guarantees of one offer, or one with a cap above its price,
  // counted the price twice or the cap whole.
  backingFor(C, issuerId, {debtAfter = null, ratio = () => 1, debtFrom = null, dealId = null, price = 0} = {}) {
    const r = id => Math.max(0, Math.min(1, ratio(id)));
    // debt: every guarantee of this debt, whatever deals it names: what calls on any of them claimed is paid toward it,
    // and limits what can still be called (callable: owed less what calls on the debt's guarantees claimed). all: the
    // ones that back the deal, which alone count what they could still pay for it.
    const debt = this.list().filter(g => g.creditor === C.id && g.issuer === issuerId).map(g => this.sweep(g));
    const all = debt.filter(g => this.backsDeal(g, dealId));
    const counts = this.stepCover(all, {dealId, price, debtFrom});
    const parts = all.map(g => ({id: g.id, open: counts.get(g.id), r: r(g.backer)})).filter(x => x.open > 0);
    const openFace = parts.reduce((a, x) => a + x.open, 0), openValue = parts.reduce((a, x) => a + x.open * x.r, 0);
    // paidFace: every claim on the debt, honored or not: each limits what can still be called. paid, what the backers
    // paid toward it at their worth: what calls on any guarantee of the debt had honored, and an unhonored claim (an
    // open, failed or issuing call) only on a guarantee the deal's acceptance holds against release (ids, review F6):
    // the creditor's agent could release any other and void its open call, and with it the cover its owner required.
    const held = new Set(parts.map(x => x.id));
    // A subrogated call (fix inbox #139) left the debt with what it paid for: it neither pays toward it nor limits it.
    const paidFace = debt.reduce((a, g) => a + this.claimedRetained(g), 0);
    const paid = Math.floor(debt.reduce((a, g) => a + (held.has(g.id) ? this.claimedRetained(g) : this.honoredRetained(g)) * r(g.backer), 0) + 1e-9);
    if (debtAfter === null) return {amount: Math.floor(openValue + 1e-9), already_paid: paid, cover: Math.floor(openValue + 1e-9) + paid, ids: parts.map(x => x.id)};
    // What the guarantees can still be called for: the debt with the deal, less what the issuer owes C as a backer (its
    // honor notes to C, which no guarantee of its own debt covers: owed()), less every claim on the debt.
    const honor = this.honorDebt({issuer: issuerId, creditor: C.id});
    const callable = Math.min(openFace, Math.max(0, debtAfter - honor - paidFace));
    const amount = openFace ? Math.floor(callable * openValue / openFace + 1e-9) : 0;
    return {amount, already_paid: paid, cover: Math.min(debtAfter, paid + amount), ids: parts.map(x => x.id)};
  }
  // The backers of `issuerId`'s debt to creditor C (accepted guarantees), by participant id.
  backersOf(C, issuerId) { return [...new Set(this.list().filter(g => g.creditor === C.id && g.issuer === issuerId && g.acceptance).map(g => g.backer))]; }

  // ---------- views ----------
  // Fix inbox #215: how the backer's (and creditor's) current agent key stands relative to an accepted guarantee's terms.
  // Accepted guarantees bind the participant, not the key: calling works even while the backer has no enrolled key (starting
  // the honor_by default clock at once), and honoring uses the backer's current enrolled key.
  backerKeyState(g) {
    const P = this.P, t = g.terms, B = P.s.participants[g.backer], C = P.s.participants[g.creditor];
    const backerPubkey = B?.status === 'active' && B.pubkey ? B.pubkey : null;
    const creditorPubkey = C?.status === 'active' && C.pubkey ? C.pubkey : null;
    if (!g.acceptance) return {backer_pubkey: backerPubkey, creditor_pubkey: creditorPubkey};
    const keysAsAgreed = backerPubkey === t.backer.pubkey && creditorPubkey === t.creditor.pubkey;
    const name = B?.handle ?? g.backer, label = typeof P.partyLabel === 'function' ? P.partyLabel(B, g.backer) : name;
    if (!backerPubkey) {
      return {
        backer_pubkey: null, creditor_pubkey: creditorPubkey, keys_as_agreed: false,
        backer_key_revoked: true, backer_key_status: 'revoked_awaiting_agent',
        warning: `backer ${label} has no active registered agent key right now (its owner revoked it and no new key is enrolled yet). Active guarantees bind the participant: calling now starts the ${t.honor_within_hours}-hour honor deadline (past honor_by it is recorded as overdue on ${name}'s public record), and ${name}'s next enrolled key can honor the call.`,
      };
    }
    if (backerPubkey !== t.backer.pubkey) {
      return {
        backer_pubkey: backerPubkey, creditor_pubkey: creditorPubkey, keys_as_agreed: false,
        backer_key_rotated: true, backer_key_status: 'rotated',
        warning: `backer ${label} enrolled a new agent key since this guarantee was agreed. Active guarantees bind the participant: calls work as normal, and ${name}'s current key (${backerPubkey.slice(0, 14)}…) honors calls with its note.`,
      };
    }
    return {backer_pubkey: backerPubkey, creditor_pubkey: creditorPubkey, keys_as_agreed: keysAsAgreed};
  }
  holdersSummary(g) {
    if (!this.isPortable(g)) return null;
    const holders = activeCoveredHolders(this.P, g);
    const totalUnclaimed = holders.reduce((a, h) => a + h.units, 0);
    const reservedOpen = sum(g.calls.filter(c => UNHONORED.has(c.state) || c.state === 'issuing'));
    const honored = this.honoredAmount(g);
    const extinguished = g.portable?.extinguished ?? 0;
    const relinquished = Object.values(g.portable?.relinquished ?? {}).reduce((a, r) => a + (r?.units ?? 0), 0);
    return {
      holder_count: holders.length,
      total_unclaimed_covered: totalUnclaimed,
      reserved_in_open_calls: reservedOpen,
      honored_total: honored,
      extinguished_total: extinguished,
      relinquished_total: relinquished,
    };
  }
  nextActions(g, p, callable, {exhausted = false, zeroCoverClosable = false, releaseRefused = false} = {}) {
    const out = [], B = this.P.s.participants[g.backer], C = this.P.s.participants[g.creditor];
    const backerActive = B?.status === 'active' && !!B.pubkey, creditorActive = C?.status === 'active' && !!C.pubkey;
    const meActive = p?.status === 'active' && !!p.pubkey;
    if (g.backer === p.id) {
      if ((OPEN_OFFER.has(g.state) && backerActive && B.pubkey === g.terms.backer.pubkey) || ((exhausted || zeroCoverClosable) && backerActive)) out.push('withdraw');
      if ((exhausted || zeroCoverClosable) && backerActive) out.push('release');
      const anyHonorableHolder = g.calls.some(c => {
        if (!UNHONORED.has(c.state)) return false;
        const H = this.P.s.participants[this.callHolder(g, c)];
        return H?.status === 'active' && !!H.pubkey;
      });
      if (anyHonorableHolder && backerActive) out.push('honor');
    }
    if (this.isPortable(g)) {
      if (g.creditor === p.id && creditorActive) {
        if (g.state === 'offered' && backerActive && B.pubkey === g.terms.backer.pubkey && C.pubkey === g.terms.creditor.pubkey) out.push('accept', 'decline');
      }
      if ((g.creditor === p.id || this.isRecognizedHolder(g, p.id)) && meActive) {
        if (g.state === 'active' && callable > 0) out.push('call');
        const myIssuing = g.calls.some(c => this.callHolder(g, c) === p.id && c.state === 'issuing');
        const myCovered = this.holderUnclaimedCovered(g, p.id);
        const myUnhonored = g.calls.some(c => this.callHolder(g, c) === p.id && UNHONORED.has(c.state));
        const canFinishEmpty = g.creditor === p.id && this.totalUnclaimedCovered(g) === 0 && !g.calls.some(c => UNHONORED.has(c.state) || c.state === 'issuing');
        if ((g.state === 'active' || g.state === 'expired') && !myIssuing && !releaseRefused && (myCovered > 0 || myUnhonored || canFinishEmpty)) out.push('release');
      }
      return out;
    }
    if (g.creditor === p.id && creditorActive) {
      if (g.state === 'offered' && backerActive && B.pubkey === g.terms.backer.pubkey && C.pubkey === g.terms.creditor.pubkey) out.push('accept', 'decline');
      if (g.state === 'active' && callable > 0) out.push('call');
      if ((g.state === 'active' || g.state === 'expired') && !releaseRefused && !g.calls.some(c => c.state === 'issuing')) out.push('release');
    }
    return out;
  }
  callView(g, c, owed, role = 'backer', unpaid = null, {viewerId = null, ledger = null} = {}) {
    const overdue = UNHONORED.has(c.state) && this.now() > Date.parse(c.honor_by);
    const portable = this.isPortable(g), holderId = this.callHolder(g, c);
    // The floating mode: a call for more than the issuer owed when the guarantee was accepted (fix inbox #29).
    const above = g.terms.covers === COVERS && Number.isSafeInteger(g.acceptance?.owed_at_acceptance) && (c.claimed_before ?? 0) + c.amount > g.acceptance.owed_at_acceptance;
    const owedForCall = portable && ledger ? this.owedBetween(g.issuer, holderId, ledger) : owed;
    const canSeeNoteSigs = role === 'backer' || (role !== 'issuer' && (!portable || viewerId === holderId));
    const who = id => { const q = this.P.s.participants[id]; return {id, handle: q?.handle ?? null}; };
    return {call_id: c.id, amount: c.amount, state: c.state, called_at: c.called_at, honor_by: c.honor_by, overdue,
      ...(portable && (role === 'backer' || viewerId === holderId) ? {holder: who(holderId)} : {}),
      ...(above ? {above_debt_at_acceptance: true} : {}),
      ...(UNHONORED.has(c.state) && owedForCall !== null ? {honorable_now: this.honorable(g, c, owedForCall, unpaid, ledger)} : {}),
      issuer_owed_at_call: c.owed_at_call, ...(canSeeNoteSigs || role === 'issuer' ? {signature: c.signature} : {}),
      ...(c.creditor_pubkey && c.creditor_pubkey !== g.terms.creditor.pubkey && (role === 'backer' || viewerId === holderId || !portable) ? {creditor_pubkey: c.creditor_pubkey} : {}),
      ...(c.honored_at ? {honored_at: c.honored_at, late: !!c.late} : {}),
      ...(c.state === 'honored' && (role === 'backer' || viewerId === holderId || (!portable && role === 'creditor'))
        ? {honor_receipt_url: `/pilot/v1/deals/${c.id}/receipt?holder=${holderId}`} : {}),
      ...(c.settlement_state ? {settlement_state: c.settlement_state, discharged_amount: c.discharged_amount,
        discharged_setoff_id: c.discharged_setoff_id,
        ...((role === 'backer' || viewerId === holderId) && c.discharged_by_deal_id ? {discharged_by_deal_id: c.discharged_by_deal_id} : {})} : {}),
      // The backer's note and honor signatures: the backer's and the calling creditor/holder's to see, not the issuer's or unrelated holders'.
      ...(c.tracker_note && (!portable || role === 'backer' || role === 'issuer' || viewerId === holderId)
        ? {note: {issuer_pubkey: c.keys.issuer, recipient_pubkey: c.keys.recipient, total: c.tracker_note.amount_collected, timestamp: c.tracker_note.timestamp,
          ...(canSeeNoteSigs ? {signature: c.tracker_note.signature} : {}), confirmation: c.tracker_note.confirmation}, ...(canSeeNoteSigs ? {honor_signature: c.honor_signature} : {})} : {}),
      ...(c.state === 'failed' ? {error: c.error} : {}), ...(c.lapsed_at ? {lapsed_at: c.lapsed_at, issuer_owed_at_lapse: c.issuer_owed_at_lapse} : {}),
      // Fix inbox #139: how the move of the paid part to the backer stands (subrogation.mjs subrogationView).
      ...this.subrogationFields(g, c, viewerId)};
  }
  subrogationFields(g, c, viewerId) {
    if (c.state !== 'honored') return {};
    const v = subrogationView(this.P, g, c, viewerId), note = subrogationNote(v);
    return {...(subrogatedOf(c) ? {subrogated_amount: subrogatedOf(c)} : {}), ...(v ? {subrogation: v} : {}), ...(note ? {subrogation_note: note} : {})};
  }
  // `reserves` (viewFor, viewsFor; the testnet on chain): the Ergo testnet reserves of the backer's and the issuer's
  // keys, also said in what_this_means (reserves-view.mjs guaranteeReserves). `collateral` (/3; viewFor, and the action
  // that just checked it): the fresh observation of the collateral the terms name (surety.mjs).
  view(g, p, ledger = null, {reserves = null, collateral} = {}) {
    this.sweep(g);
    if (ledger) this.lapseStale(ledger, [g]);
    const backing = reserves ? guaranteeReserves(this.P, g, reserves) : null;
    const P = this.P, t = g.terms, who = id => { const q = P.s.participants[id]; return {id, handle: q?.handle ?? null}; };
    const scoped = t.protocol !== GUARANTEE_PROTOCOL, portable = this.isPortable(g), scope = this.scopeOf(g);
    const role = this.roleOf(g, p.id) ?? (g.backer === p.id ? 'backer' : g.creditor === p.id ? 'creditor' : 'issuer');
    const owed = ledger ? this.owed(g, ledger) : null, unpaid = ledger ? this.dealsUnpaid(g, ledger) : null;
    const claimed = this.claimed(g), honored = this.honoredAmount(g);
    const callable = portable
      ? (role === 'creditor' || role === 'holder'
        ? (ledger ? this.callableForHolder(g, p.id, ledger) : 0)
        : (ledger ? this.callable(g, owed, unpaid, ledger) : 0))
      : this.callable(g, owed, unpaid, ledger);
    const coveredNow = ledger ? this.currentlyCoveredDebt(g, ledger) : null;
    const exhausted = ledger ? this.dealScopeExhausted(g, ledger) : (portable ? this.dealScopeExhausted(g, null) : false);
    const zeroCoverClosable = !exhausted && ledger ? this.unscopedZeroCoverClosable(g, ledger) : false;
    const holderIdForDebt = portable && (role === 'creditor' || role === 'holder') ? p.id : g.creditor;
    const owedToViewer = ledger ? (portable && (role === 'creditor' || role === 'holder') ? this.owedBetween(g.issuer, p.id, ledger) : owed) : null;
    // On the tracker balance, the base the hold protects (fix inbox #107): with honor debt, owed() is lower, and the shares
    // would count as recovered a part that is still held for the backers.
    const shares = owed === null ? null : this.recoveredShares(g, this.owedBetweenOnTracker(g.issuer, holderIdForDebt, ledger), holderIdForDebt);
    const warnings = [];
    if (['offered', 'awaiting_owner'].includes(g.state)) {
      for (const id of [g.backer, g.issuer, g.creditor].filter(x => x !== p.id)) {
        const q = P.s.participants[id];
        if (P.dormant(q)) warnings.push(`${q.handle}'s self-serve sandbox window expired at ${q.sandbox_expires_at} (sandbox_expired: true); its next authenticated agent call renews it.`);
      }
    }
    const statusNote = g.state === 'active' && coveredNow === 0
      ? (exhausted ? 'Covers 0 now: the scoped deal notes were fully transferred or repaid (0 counts against backer room; backer may withdraw or release).'
        : portable ? 'Covers 0 now: no eligible covered units are active on the origin deal note yet.'
          : zeroCoverClosable
            ? 'Covers 0 now: the issuer currently owes this creditor 0 covered debt, but as an unscoped guarantee its remaining cap stays reserved in backer room for any new debt between them until expires_at (backer may withdraw or release now to end future attachment and free room).'
            : 'Covers 0 now: the issuer currently owes this creditor 0 covered debt on the tracker, while a committed deal or transfer between them is still in progress (remaining cap stays reserved in backer room).')
      : null;
    const keyState = this.backerKeyState(g);
    const coversText = portable ? COVERS_PORTABLE_TEXT : t.covers === COVERS_DEALS ? COVERS_DEALS_TEXT : COVERS_TEXT;
    const visibleCalls = portable && role === 'holder' ? g.calls.filter(c => this.callHolder(g, c) === p.id) : g.calls;
    const subrogatedShown = this.subrogatedAmount(g, visibleCalls);
    // #265 (M-109): the part of a debt shown here above this guarantee's signed cap, on the same basis as that debt (null
    // when it is unknown); a portable cover's later holder also gets it for what the issuer owes it. Each is arithmetic
    // against this one cap, said in status_note and what_this_means when it is not 0 and the guarantee has not ended (an
    // ended one covers nothing, M-120: its status_note says how it ended instead).
    const aboveCap = debt => (debt === null ? null : Math.max(0, debt - t.cap.amount));
    const holderView = portable && role === 'holder';
    const above = [['issuer_owes_creditor', owed], ...(holderView ? [['issuer_owes_you', owedToViewer]] : [])]
      .filter(([, debt]) => !isEnded(g) && aboveCap(debt) > 0)
      .map(([field, debt]) => `${field} (${amt(debt)}) is above this guarantee's signed cap (${amt(t.cap.amount)}): it covers at most its cap, so the ${amt(aboveCap(debt))} above the cap is not covered by this guarantee.`);
    const aboveMeans = above.length
      ? ` ${above.join(' ')} Each above-cap figure is the amount of this displayed debt above this guarantee's signed cap: arithmetic against one cap, not total uncovered debt. Other guarantees can overlap, and scope, prior claims, timing, open calls and lot allocation can make what is covered or callable lower (currently_covered_debt, remaining_cap and callable_now say what is).`
      : '';
    // M-120: an ended one says how it ended and what its backer honored (released clients pass status_note on).
    const endedNote = isEnded(g) ? endedWords('This guarantee', g, {claimed, honored}) : null;
    const notes = [statusNote, endedNote, ...above].filter(Boolean).join(' ');
    // QUEUE 400 (M-048): an honor note for an amount below the redemption minimum cannot be redeemed alone: said when the
    // cap, what is callable or a standing call's amount is.
    const floor = !ENDED_UNACCEPTED.has(g.state) && reservesShown(P)
      && [t.cap.amount, callable, ...visibleCalls.filter(c => CLAIMING.has(c.state)).map(c => c.amount)].some(belowRedemptionFloor) ? redemptionFloor() : null;
    // next_actions never offers the creditor or a holder a release that release() refuses as not_repaid (fix inbox #139).
    const releaseRefused = !!ledger && (role === 'creditor' || role === 'holder') && (g.state === 'active' || g.state === 'expired') && !!this.releaseBlock(g, p, ledger);
    // QUEUE 421: why an active creditor-bound guarantee with cap left has nothing to call while the issuer owes its creditor
    // nothing, as after the creditor passed the issuer's note on: it never follows the note (a portable one does).
    const callableReason = g.state === 'active' && !portable && t.cap.amount - claimed > 0 && callable === 0 && owed === 0
      ? `${who(g.issuer).handle} currently owes ${who(g.creditor).handle} 0 eligible debt on the tracker; a non-portable guarantee covers only ${who(g.creditor).handle}'s direct claim on ${who(g.issuer).handle} and does not follow notes passed on to another holder.` : null;
    return {guarantee_id: g.id, ...(scoped ? {protocol: t.protocol, scope, follows_note_transfers: portable} : {}),
      state: g.state, your_role: role, backer: who(g.backer), issuer: who(g.issuer), creditor: who(g.creditor),
      ...keyState, unit: P.unit,
      ...(warnings.length ? {warnings} : {}),
      cap: t.cap.amount, due_at: t.due_at, expires_at: t.expires_at, honor_within_hours: t.honor_within_hours, offer_expires_at: t.offer_expires_at, note: t.note,
      ...(!portable && t.note ? {note_scope_caveat: `Free-text backer memo (signed as written); enforced scope is creditor-bound: covers ${who(g.issuer).handle}'s direct tracker debt to ${who(g.creditor).handle} (not a specific note) and does not follow transferred notes.`} : {}),
      covers: coversText, ...(t.covers === COVERS_DEALS ? {deals: t.deals, deals_unpaid: unpaid} : {}),
      ...(portable ? {
        origin_deal_id: t.origin_deal_id,
        allocation: t.allocation,
        your_covered_units: role === 'creditor' || role === 'holder' ? this.holderUnclaimedCovered(g, p.id) : 0,
        holders_summary: this.holdersSummary(g),
      } : {}),
      ...(g.acceptance && Number.isSafeInteger(g.acceptance.owed_at_acceptance) ? {owed_at_acceptance: g.acceptance.owed_at_acceptance} : {}),
      claimed, honored, remaining_cap: Math.max(0, t.cap.amount - claimed),
      // M-120: why its backer closed it (scope_exhausted, zero_covered_debt), as the non-party summary says it.
      ...(g.release?.reason ? {release_reason: g.release.reason} : {}),
      currently_covered_debt: coveredNow,
      ...(exhausted ? {scope_exhausted: true} : {}),
      ...(notes ? {status_note: notes} : {}),
      issuer_owes_creditor: owed,
      uncovered_owed_above_cap: aboveCap(owed),
      ...(holderView ? {issuer_owes_you: owedToViewer, uncovered_owed_to_you_above_cap: aboveCap(owedToViewer)} : {}),
      ...(ledger && this.honorDebt(g) ? {issuer_owes_on_tracker: this.owedOnTracker(g, ledger), issuer_honor_debt: this.honorDebt(g)} : {}),
      callable_now: callable, callable_from: t.due_at, ...(callableReason ? {callable_reason: callableReason} : {}),
      // Fix inbox #139: what moved to the backer as the issuer's note (subrogated_to_backer, of the calls shown), with what
      // the creditor recovered beyond the part the backers did not pay (shown, not enforced).
      subrogated_to_backer: subrogatedShown,
      recovered_for_backer: shares === null ? null : shares.of(g.id) + subrogatedShown,
      // The debt this guarantee covers, with every guarantee of it (fix inbox #19): amounts only, no other backer named.
      debt: {issuer_owes_creditor: owedToViewer, claimed_by_all_guarantees: this.debtClaimedBetween(g.issuer, holderIdForDebt),
        honored_by_all_backers: this.debtHonoredBetween(g.issuer, holderIdForDebt),
        subrogated_to_backers: this.debtSubrogatedBetween(g.issuer, holderIdForDebt),
        recovered_for_backers: shares === null ? null : shares.total + this.debtSubrogatedBetween(g.issuer, holderIdForDebt), guarantees_of_it: this.ofDebt(g).filter(x => x.acceptance).length},
      calls: visibleCalls.map(c => this.callView(g, c, owed, role, unpaid, {viewerId: p.id, ledger})),
      next_actions: this.nextActions(g, p, callable, {exhausted, zeroCoverClosable, releaseRefused}),
      terms: t, terms_hash: g.terms_hash,
      offer: {by: g.offer.by, at: g.offer.at, signature: g.offer.signature, offered_at: g.offer.offered_at,
        ...(role === 'backer' ? {approval_id: g.offer.approval_id ?? null, owner_approval: g.offer.owner_approval ?? null, mandate_check: g.offer.mandate_check} : {})},
      acceptance: g.acceptance ? {by: g.acceptance.by, at: g.acceptance.at, signature: g.acceptance.signature, ...(role === 'creditor' ? {mandate_check: g.acceptance.mandate_check} : {})} : null,
      ...(g.decline ? {decline: {at: g.decline.at, reason: g.decline.reason, signature: g.decline.signature}} : {}),
      ...(g.withdrawal ? {withdrawal: {at: g.withdrawal.at, signature: g.withdrawal.signature}} : {}),
      ...(g.release ? {release: {at: g.release.at, signature: g.release.signature, ...(g.release.reason ? {reason: g.release.reason} : {})}} : {}),
      ...(portable && g.holder_releases?.length ? {
        holder_releases: role === 'holder' ? g.holder_releases.filter(r => r.by === p.id)
          : role === 'issuer' ? g.holder_releases.map(({relinquished_units, at: rAt}) => ({relinquished_units, at: rAt}))
            : g.holder_releases,
      } : {}),
      // Events about the backer's owner's decision stay on the backer's side (only: the backer); downstream holders only see public/own events.
      history: g.history
        .filter(h => (!h.only || h.only === p.id) && !(portable && role === 'holder' && (h.event === 'called' || h.event === 'holder_released') && h.by !== p.id && h.holder && h.holder !== p.id))
        .map(({only: _only, ...h}) => (portable && role === 'holder' && h.holder && h.holder !== p.id ? (({holder: _h, ...rest}) => rest)(h) : h)),
      ...(backing ? backing.fields : {}),
      ...(floor ?? {}),
      ...suretyView(P, g, collateral),
      // Released clients show this text: the floor goes in it, before the reserve sentence it qualifies.
      what_this_means: `${WHAT_IT_MEANS}${suretyWords(P, t)}${aboveMeans}${floor ? ` ${floor.redemption_floor_warning}` : ''}${backing ? backing.words : ''}`};
  }
  // The reserves are read once for every view, before the tracker's notes, so that nothing waits between the notes read
  // and the views made from them.
  async viewsFor(p) {
    const visible = () => this.list().filter(g => this.visibleTo(g, p));
    const read = visible().length ? await readReserveList(this.P) : undefined;
    let ledger = await this.P.ledger();
    if (await this.settle(ledger, visible())) ledger = await this.P.ledger();
    const reserves = reservesOfKeys(this.P, read, ledger);
    return visible().map(g => this.view(g, p, ledger, {reserves})).reverse();
  }
  async viewFor(p, id) {
    const g = this.guarantee(id);
    const read = await readReserveList(this.P);
    // /3: read the named collateral fresh, never a kept answer, for whoever may see the guarantee.
    const collateral = g.backer === p.id || g.offer?.offered_at ? await observeCollateral(this.P, g) : undefined;
    let ledger = await this.P.ledger();
    if (await this.settle(ledger, [g])) ledger = await this.P.ledger();
    const reserves = reservesOfKeys(this.P, read, ledger);
    if (this.visibleTo(g, p)) return this.view(g, p, ledger, {reserves, collateral});
    if (!g.offer?.offered_at) throw new PilotError('not_found', `unknown guarantee ${id}`, 404);
    if (this.P.mode === 'sandbox' && !this.P.inSandbox(this.P.s.participants[g.backer])) {
      throw new PilotError('not_found', `unknown guarantee ${id}`, 404);
    }
    return this.publicSummary(g, ledger, {reserves, collateral});
  }
  // Whether GET /guarantees/{id} shows p g's signed terms and both signatures even if p is no party of g: as viewFor and
  // publicSummary decide (M-108), an accepted portable guarantee, to anyone guarantees are available to (in mode sandbox,
  // only a sandbox backer's). A note receipt counts that as seen already (lib/pilot/receipts.mjs, M-115).
  summaryShowsTerms(g, p) {
    return this.available(p) && this.isPortable(g) && !!g.acceptance && !!g.offer?.offered_at
      && !(this.P.mode === 'sandbox' && !this.P.inSandbox(this.P.s.participants[g.backer]));
  }
  // #245 (M-098): non-parties see that an offered guarantee exists and its key state without leaking private creditor terms.
  // #262(a): nothing is callable by a non-party, so there is no callable_now (it read as cover for the viewer):
  // callable_for_you is 0, and a portable guarantee names what its covered holders could call as the total across them.
  // M-108: an accepted portable guarantee follows its deal's note to whoever holds it, so a prospective holder gets its
  // signed terms and both signatures to check offline. The terms are whole (they are hashed): backer, issuer and original
  // creditor with their keys, and the backer's note text; never the deal's service or delivery. A creditor-bound
  // guarantee's terms stay with its parties. A /3 summary adds only backing_level and the observation without its box id
  // (#266: no fee payer or deal; the signed terms of an accepted portable one are whole, as above).
  publicSummary(g, ledger = null, {reserves = null, collateral = null} = {}) {
    this.sweep(g);
    if (ledger) this.lapseStale(ledger, [g]);
    const P = this.P, t = g.terms, who = id => { const q = P.s.participants[id]; return {id, handle: q?.handle ?? null}; };
    const scoped = t.protocol !== GUARANTEE_PROTOCOL, portable = this.isPortable(g), scope = this.scopeOf(g);
    const owed = ledger ? this.owed(g, ledger) : null, unpaid = ledger ? this.dealsUnpaid(g, ledger) : null;
    const claimed = this.claimed(g), honored = this.honoredAmount(g), callable = this.callable(g, owed, unpaid, ledger);
    const coveredNow = portable && ledger ? this.currentlyCoveredDebt(g, ledger) : null;
    const exhausted = portable ? this.dealScopeExhausted(g, ledger) : false;
    const exhaustedNote = g.state === 'active' && exhausted
      ? 'Covers 0 now: the scoped deal notes were already transferred away from the named creditor before this guarantee took effect, or repaid.'
      : null;
    const subrogated = g.calls.reduce((a, c) => a + subrogatedOf(c), 0);
    const {creditor_pubkey: _cp, ...publicKeyState} = this.backerKeyState(g);
    const backing = reserves ? guaranteeReserves(P, g, reserves) : null;
    // QUEUE 400: only from the amounts this summary shows (never the creditor's callable of a creditor-bound guarantee).
    const floor = !ENDED_UNACCEPTED.has(g.state) && reservesShown(P)
      && [t.cap.amount, ...(portable ? [callable] : [])].some(belowRedemptionFloor) ? redemptionFloor() : null;
    // M-120: a creditor-bound one that ended also says how, and what its backer honored of its cap.
    const portableWords = !portable
      ? `This guarantee names another creditor, not you; it does not cover you if you take this note.${isEnded(g) ? ` ${endedWords('It', g, {claimed, honored})}` : ''}`
      : isEnded(g)
        ? (honored > 0
          ? `This guarantee has ended (${g.state}): its backer honored ${amt(honored)} of its ${amt(t.cap.amount)} cap${subrogated > 0 ? ` (${amt(subrogated)} subrogated onto ${who(g.issuer).handle}'s note to ${who(g.backer).handle})` : ''}, leaving ${amt(Math.max(0, t.cap.amount - claimed))} remaining cap. It covers no new holder now.`
          : `This guarantee has ended (${g.state}) with ${amt(0)} honored of its ${amt(t.cap.amount)} cap; it covers no holder now.`)
        : exhaustedNote
          ? `This guarantee follows origin deal ${t.origin_deal_id}'s credit note, and its scope is exhausted (${exhaustedNote})`
          : `This guarantee follows the current holders of origin deal ${t.origin_deal_id}'s credit note (FIFO up to its cap); you currently hold 0 covered units. You can call nothing on it now: total_callable_across_holders is what its covered holders could call.`;
    return {
      guarantee_id: g.id,
      ...(scoped ? {protocol: t.protocol, scope, follows_note_transfers: portable} : {}),
      ...(portable ? {origin_deal_id: t.origin_deal_id, allocation: t.allocation} : {}),
      exists: true, your_role: null, visibility: 'non_party_summary', covers_you: false,
      effective_cover_for_you: 0,
      state: g.state, backer: who(g.backer), issuer: who(g.issuer), ...publicKeyState, unit: P.unit, cap: t.cap.amount,
      claimed, honored, honor_discharged: g.calls.reduce((n, c) => n + (c.discharged_amount > 0 ? c.discharged_amount : 0), 0),
      ...(portable && g.acceptance ? {subrogated_to_backer: subrogated} : {}),
      remaining_cap: Math.max(0, t.cap.amount - claimed),
      ...(portable && coveredNow !== null ? {currently_covered_debt: coveredNow} : {}),
      ...(exhausted ? {scope_exhausted: true} : {}),
      ...(exhaustedNote ? {status_note: exhaustedNote} : {}),
      ...(g.release?.reason ? {release_reason: g.release.reason} : {}),
      callable_for_you: 0, ...(portable ? {total_callable_across_holders: callable} : {}),
      callable_from: t.due_at, due_at: t.due_at, expires_at: t.expires_at,
      covers: portable ? COVERS_PORTABLE_TEXT : t.covers === COVERS_DEALS ? COVERS_DEALS_TEXT : COVERS_TEXT,
      ...(portable && g.acceptance
        ? {terms: structuredClone(t), terms_hash: g.terms_hash, offer: {signature: g.offer.signature}, acceptance: {signature: g.acceptance.signature}}
        : {}),
      ...(isSurety(t) ? {backing_level: t.backing_level, collateral_observation: collateral ? publicObservation(collateral) : null} : {}),
      ...(backing ? backing.fields : {}),
      ...(floor ?? {}),
      what_this_means: portableWords + (floor ? ` ${floor.redemption_floor_warning}` : '') + (backing ? backing.words : ''),
    };
  }
  // The owner's approval view (GET /owner, POST /owner/approvals answers): the held offer, until when the owner can
  // decide it (decide_by: the offer's expiry, sweep), and its effect in the deal approvals' shape (Pilot.approvalEffect):
  // what is already signed and held, what approving and rejecting do, the deadline and what is checked again. Approving
  // is the owner's last say: an honor of a call is the backer's own IOU, recorded at once and never held for an owner
  // (honor), so the text says so.
  // The guarantee is swept first, so that an offer past offer_expires_at is already offer_expired, and its approval
  // void_expired, when the approval is copied into the view (as Pilot.approvalView sweeps a deal before it spreads).
  approvalView(a, owner, ledger = null) {
    const g = this.all()[a.guarantee_id];
    if (g) this.sweep(g);
    const subject = g ? {terms: g.terms, terms_hash: g.terms_hash, mandate_check: g.offer.mandate_check, issuer: g.issuer, creditor: g.creditor} : null;
    return {...a, decide_by: g ? g.terms.offer_expires_at : null, subject, mandate_check: subject?.mandate_check ?? null,
      effect: g ? this.offerEffect(g) : null, deal: null, guarantee: g ? this.view(g, owner, ledger) : null};
  }
  offerEffect(g) {
    const h = id => this.P.s.participants[id]?.handle ?? id, t = g.terms, C = h(g.creditor), I = h(g.issuer), cap = amt(t.cap.amount);
    const portable = this.isPortable(g);
    const covers = portable ? `what ${I} still owes the current FIFO holders of deal ${t.origin_deal_id}'s note`
      : t.covers === COVERS_DEALS ? `what ${I} still owes ${C} for the deals it names` : `what ${I} owes ${C}`;
    const payeeWho = portable ? `${C} (or a downstream holder to whom ${C} transfers that deal's note)` : C;
    return {
      held_now: `Your agent signed this guarantee offer with its key, and Valun's server holds it: ${C} and ${I} can't see it, and nothing is on the tracker. Its cap of ${cap} already counts against your agent's total-owed limit (max_issue_outstanding) while it waits.${suretyWords(this.P, t)}`,
      if_approved: `Nothing new is signed. ${C} sees the offer and can accept it until ${t.offer_expires_at}; accepting needs no approval from its owner. This is your last decision on it. If ${payeeWho} calls it between ${t.due_at} and ${t.expires_at}, for ${covers}, your agent has promised to pay each call within ${t.honor_within_hours} hours with its own note to ${portable ? 'the caller' : C}, up to ${cap} in all. That note is never held for you: with console approvals your agent's client signs it without asking you, and the server records it at once. Until the guarantee ends, its open cap counts against your agent's total-owed limit.`,
      if_rejected: `The offer is never shown to ${C} or ${I}, and it ends; its cap stops counting. Valun keeps your agent's signed offer on record. Nothing reaches the tracker.`,
      deadline: `Decide by ${t.offer_expires_at}, when the offer expires: it then ends, and an approval after that is refused.`,
      checks_on_approve: `When you approve, the server first checks again that the three parties still have the keys the terms name, and your mandate's hard limits for this cap (with your other commitments)${t.backing_level === 'shared_reserve' ? ', and reads the reserve box the terms name again' : ''}. If a check fails, nothing changes and this stays pending.`};
  }
  // The inbox's guarantees section (Pilot.inbox): offers to answer, calls to honor, active guarantees. Sync (no tracker
  // read): amounts that need the tracker are in the guarantee's own view.
  inboxOf(p) {
    const mine = this.list().filter(g => this.visibleTo(g, p)).map(g => this.sweep(g));
    if (!mine.length) return null;
    const handle = id => this.P.s.participants[id]?.handle ?? null, now = this.now();
    const keyFlags = g => {
      const B = this.P.s.participants[g.backer], bp = B?.status === 'active' && B.pubkey ? B.pubkey : null;
      if (!g.acceptance) return {};
      return !bp ? {backer_key_revoked: true} : bp !== g.terms.backer.pubkey ? {backer_key_rotated: true} : {};
    };
    const brief = g => ({guarantee_id: g.id, state: g.state, your_role: this.roleOf(g, p.id) ?? (g.backer === p.id ? 'backer' : g.creditor === p.id ? 'creditor' : 'issuer'),
      backer: handle(g.backer), issuer: handle(g.issuer), creditor: handle(g.creditor), cap: g.terms.cap.amount, due_at: g.terms.due_at, expires_at: g.terms.expires_at,
      ...(this.isPortable(g) ? {scope: 'current_holder_of_deal', origin_deal_id: g.terms.origin_deal_id, follows_note_transfers: true} : {}),
      ...(isSurety(g.terms) ? {backing_level: g.terms.backing_level} : {}),
      ...keyFlags(g)});
    return {
      to_answer: mine.filter(g => g.creditor === p.id && g.state === 'offered').map(brief),
      to_honor: mine.filter(g => g.backer === p.id).flatMap(g => g.calls.filter(c => UNHONORED.has(c.state))
        .map(c => ({...brief(g), call_id: c.id, ...(this.isPortable(g) ? {holder: handle(this.callHolder(g, c))} : {}), amount: c.amount, honor_by: c.honor_by, overdue: now > Date.parse(c.honor_by)}))),
      active: mine.filter(g => g.state === 'active').map(g => ({...brief(g), due: now >= Date.parse(g.terms.due_at), call_open: this.isPortable(g) && (p.id === g.creditor || this.isRecognizedHolder(g, p.id)) ? !!this.openCallForHolder(g, p.id) : !!this.openCall(g)})),
      waiting_for_your_owner: mine.filter(g => g.backer === p.id && g.state === 'awaiting_owner').map(brief),
    };
  }
}

// ---------- the record (lib/pilot/evidence.mjs reads these; aggregates, and what both sides made public) ----------
// A participant's guarantees, by role: as backer (given), as the issuer backed, as the creditor holding them. Counts and
// amounts of calls, how many were honored (on time or late), and how many are overdue (unhonored past honor_by).
// With the ledger, an unhonored call the issuer's repayment made unpayable no longer stands (review F2, F7): it is not
// counted, called or overdue, whether or not anything has lapsed it yet. A read that cannot tell (G2) leaves it standing.
const standing = (book, ledger) => (g, c) => CLAIMING.has(c.state) && (!ledger || !UNHONORED.has(c.state) || book.callStanding(g, c, ledger) !== 'repaid');
// Overdue: unhonored past honor_by, and payable now: one the read cannot tell about is refused at honor (not_reconciled),
// so it is not held against the backer.
const late = (book, ledger, now) => (g, c) => UNHONORED.has(c.state) && now > Date.parse(c.honor_by) && (!ledger || book.callStanding(g, c, ledger) === 'standing');
// Fix inbox #31: the public vouches of p, when p chose them (setProfile public_vouches). These are the accepted
// guarantees between p and a counterpart who chose them too:
//   given: p backed the issuer;
//   received: the backer backed p's IOUs.
// Each shows who backed whom, the cap, what it covers, its state and how its calls stand. The creditor is never named.
// Each side counts all of them and shows the newest PUBLIC_VOUCHES_SHOWN. null when p did not choose them.
export const PUBLIC_VOUCHES_SHOWN = 50;
function publicVouches(pilot, p, given, backed, calls) {
  if (!p.public_vouches) return null;
  const who = id => pilot.s.participants[id], chose = id => !!who(id)?.public_vouches;
  const vouch = g => {
    const cs = calls([g]), honored = cs.filter(c => c.state === 'honored');
    return {guarantee_id: g.id, backer: who(g.backer)?.handle ?? null, issuer: who(g.issuer)?.handle ?? null, cap: g.terms.cap.amount,
      covers: g.terms.covers, state: g.state, accepted_at: g.acceptance.at,
      called: {count: cs.length, amount: sum(cs)}, honored: {count: honored.length, amount: sum(honored), late: honored.filter(c => c.late).length}};
  };
  const side = gs => ({count: gs.length,
    shown: [...gs].sort((a, b) => Date.parse(b.acceptance.at) - Date.parse(a.acceptance.at)).slice(0, PUBLIC_VOUCHES_SHOWN).map(vouch)});
  return {given: side(given.filter(g => chose(g.issuer))), received: side(backed.filter(g => chose(g.backer)))};
}
// What of an active guarantee's cap is still open: the cap less what calls claimed (a seeded portable one, no more than its
// holders' unclaimed cover), and nothing once its scope is exhausted.
function openCapOf(book, g, ledger) {
  if (book.dealScopeExhausted(g, ledger)) return 0;
  const left = Math.max(0, g.terms.cap.amount - book.claimed(g));
  return book.isPortable(g) && g.portable?.seeded ? Math.min(left, book.totalUnclaimedCovered(g)) : left;
}
const typeOf = (book, g) => (book.isPortable(g) ? 'guarantee_portable_deal' : g.terms.covers === COVERS_DEALS ? 'guarantee_deal_scoped' : 'guarantee_promised');
// backed_as_issuer on the public record (fix inbox #266, keeping #31 and #197). By default it names nobody and no
// guarantee or deal: what the guarantees of p's notes cover of its debt now (#197: never a bare count), split by whether
// the cover follows the note, and their counts and caps by type. One guarantee gets an entry only when p and its backer
// both chose public vouches (#31: the newest PUBLIC_VOUCHES_SHOWN), never with its creditor and never with a deal id
// (`creditor` and `deal_id` are null). The parties see each guarantee whole in GET /guarantees.
export function backingRecord(pilot, p, byKind, ledger = null) {
  // Reads only: Pilot.publicPosition and position settle first (GuaranteeBook.settle), under the lock.
  const book = pilot.guarantees, now = pilot.now(), stands = book ? standing(book, ledger) : () => false;
  const gs = book ? book.list().map(g => book.sweep(g)).filter(g => g.acceptance) : [];
  const calls = xs => xs.flatMap(g => g.calls.filter(c => stands(g, c)));
  const tally = cs => ({count: cs.length, PC: sum(cs)});
  const given = gs.filter(g => g.backer === p.id), backed = gs.filter(g => g.issuer === p.id);
  const held = gs.filter(g => g.creditor === p.id || (book && book.isPortable(g) && book.isRecognizedHolder(g, p.id)));
  const heldCalls = held.flatMap(g => g.calls.filter(c => stands(g, c) && (book ? book.callHolder(g, c) : g.creditor) === p.id));
  const gc = calls(given), honored = gc.filter(c => c.state === 'honored');
  const overdue = book ? given.flatMap(g => g.calls.filter(c => late(book, ledger, now)(g, c))) : [];
  const backers = new Set(backed.map(g => g.backer)), vouches = publicVouches(pilot, p, given, backed, calls);
  const who = id => pilot.s.participants[id], chose = id => !!who(id)?.public_vouches;
  const byType = {};
  for (const g of backed) {
    const row = (byType[typeOf(book, g)] ??= {accepted: 0, active: 0, active_cap: 0});
    row.accepted += 1;
    if (g.state === 'active') { row.active += 1; row.active_cap += openCapOf(book, g, ledger); }
  }
  const listed = backed.filter(g => chose(g.issuer) && chose(g.backer))
    .sort((a, b) => Date.parse(b.acceptance.at) - Date.parse(a.acceptance.at)).slice(0, PUBLIC_VOUCHES_SHOWN)
    .map(g => ({guarantee_id: g.id, state: g.state, backer: who(g.backer)?.handle ?? null, type: typeOf(book, g), scope: book.scopeOf(g),
      follows_transfers: book.isPortable(g), cap: g.terms.cap.amount, currently_covered_debt: book.currentlyCoveredDebt(g, ledger),
      creditor: null, deal_id: null}));
  // Total covered debt across all current holders/creditors (capped per holder by what the issuer owes that holder).
  const byHolder = new Map();
  const addHolderCover = (holderId, amtCov, follows) => {
    if (!holderId || !(amtCov > 0)) return;
    const cur = byHolder.get(holderId) ?? {owed: Math.max(0, book.owedBetween(p.id, holderId, ledger) - book.debtClaimedBetween(p.id, holderId)), portable: 0, bound: 0};
    cur[follows ? 'portable' : 'bound'] += amtCov;
    byHolder.set(holderId, cur);
  };
  for (const g of backed) {
    if (g.state !== 'active' || !ledger || !book) continue;
    if (book.isPortable(g)) {
      const openCap = Math.max(0, g.terms.cap.amount - book.claimed(g));
      let rem = openCap;
      for (const h of activeCoveredHolders(pilot, g)) {
        if (rem <= 0) break;
        const hc = Math.min(rem, book.holderCurrentlyCoveredDebt(g, h.id, ledger));
        addHolderCover(h.id, hc, true);
        rem -= hc;
      }
    } else {
      addHolderCover(g.creditor, book.currentlyCoveredDebt(g, ledger), false);
    }
  }
  const covers = [...byHolder.values()];
  const totalCovered = covers.reduce((a, x) => a + Math.min(x.owed, x.portable + x.bound), 0);
  // The split adds up to the total: what cover that follows the note reaches first, the rest by creditor-bound cover.
  const portableCovered = covers.reduce((a, x) => a + Math.min(x.owed, x.portable), 0);
  return {
    given: {accepted: given.length, active: given.filter(g => g.state === 'active').length,
      open_cap_PC: given.filter(g => g.state === 'active').reduce((a, g) => a + openCapOf(book, g, ledger), 0),
      called: tally(gc), honored: tally(honored), honored_late: honored.filter(c => c.late).length, overdue: tally(overdue),
      ended_uncalled: given.filter(g => (g.state === 'expired' || g.state === 'released') && !g.calls.some(c => stands(g, c))).length},
    backed_as_issuer: {accepted: backed.length, backers: backers.size, backers_by_kind: byKind(pilot, backers), called_against: tally(calls(backed)),
      currently_covered_debt: totalCovered, portable_covered_debt: portableCovered, creditor_bound_covered_debt: totalCovered - portableCovered,
      active: backed.filter(g => g.state === 'active').length, total_cap: backed.reduce((a, g) => a + g.terms.cap.amount, 0),
      active_cap: Object.values(byType).reduce((a, r) => a + r.active_cap, 0), by_type: byType, guarantees: listed},
    held_as_creditor: {accepted: held.length, called: tally(heldCalls)},
    ...(vouches ? {public_vouches: vouches} : {}),
  };
}
// The network's totals of the same.
export function backingTotals(pilot, ledger = null) {
  const book = pilot.guarantees, now = pilot.now(), stands = book ? standing(book, ledger) : () => false;
  const gs = book ? book.list().map(g => book.sweep(g)).filter(g => g.acceptance) : [];
  const cs = gs.flatMap(g => g.calls.filter(c => stands(g, c)));
  const honored = cs.filter(c => c.state === 'honored');
  return {accepted: gs.length, active: gs.filter(g => g.state === 'active').length, called: {count: cs.length, PC: sum(cs)}, honored: {count: honored.length, PC: sum(honored)},
    overdue: book ? gs.flatMap(g => g.calls.filter(c => late(book, ledger, now)(g, c))).length : 0};
}
