// The budget card: what an agent may commit for its owner, the room left, who backs it and its record, so anyone can
// check a payer before taking its IOU. Its owner publishes it (mandate public_card, Pilot.setMandate); until then both
// routes answer 404 card_not_public, but for the payee's own check (fix inbox #87: its own side of the step only).
// Public, no token, under the per-address read budget like every GET:
//   GET /pilot/v1/participants/{vp}/card                               budgetCard
//   GET /pilot/v1/participants/{vp}/card?proof=1                       budgetCardProof: the card and its anchor proof
//   GET /pilot/v1/participants/{vp}/check?amount=N&payee=<id|handle>   checkPayer: Pilot.checkMandate as the payer, a dry run
//                                                                      (and as the payee, for the payee's own check)
// The card shows what the server enforces: the mandate as Pilot.effectiveLimits gives it (the owner's mandate, tightened
// by limits the agent recorded), and the room as checkMandate counts it for max_issue_outstanding (Pilot.issueExposure).
// Its backing totals are the face value of the open guarantee caps; a payee's own check counts each backer at its
// grounded worth instead (min_payer_coverage_pct, payee_side).
// The check gives the answer the server enforces at the step it answers for (C8, check equals enforcement): a new deal
// the payer proposes (the default) or the payee proposes (path=), or the offer a payee is deciding on (deal=); the same
// rules, in the same order, as the action that decides it (test/check-oracle.unit.test.mjs runs both on twin worlds).
// Each side is checked as the step finds it: a request of a side's own agent renews a self-serve participant on the
// open network before anything else (Pilot.authenticate, Pilot.renewSandbox), so where that agent acts at the step the
// side is checked renewed (Pilot.renewedView), and what a sandbox agent payer owes a dormant payee counts as it does once
// the payee's agent acts (Pilot.issueExposure views). Where only an owner decides, the side is checked as it is.
// The deal under review's figures are built from what the payee may see (the card's outstanding and the deal itself),
// never from a count that leaves out the payer's counter-offer that only the payer sees: next to room_left such a figure
// would give that counter's price away.
// Read-only: nothing changes beyond what any read does (deals and guarantees swept, calls a repayment made unpayable
// lapsed), and no signed format changes. Amounts are whole numbers in the network's unit (`unit`), under unit-neutral
// names (fix inbox #32): no `_PC` key anywhere.
// The cover a payee holds on the payer's IOUs, and its own limits on the step (payee_side), are the payee's own business:
// the check shows them only when it is sent with the payee's token (agent or owner); otherwise `cover.covered` and
// `cover.for_other_deals` are null, there is no payee_side, and the check is cached as any public read.
// Fix inbox #87: the server goes ahead with the step only when both sides do, so the payee's own check gives one verdict
// for the step, from both sides (`verdict`; each side's own in payer_side and payee_side). Every other answer has the
// payer's side only, and says the payee's own limits were not checked.
import {PilotError, PRICE_CAP, MAX_DELIVERY_MS, OPEN_NETWORK_MAX_OPEN_OFFERS, canonical, sha256} from './core.mjs';
import {AvlError, PROOF_PROTOCOL, buildTree, debtKey, proveKey, r5Hex} from '../avl.mjs';
import {CONSTRUCTION, committedRows} from './committed.mjs';
import {NETWORK, PUBLIC_ORIGIN, amt} from './units.mjs';
import {AGENT_HANDLE_RE, agentPageShown, recordOf} from './agents.mjs';
import {PUBLIC_VOUCHES_SHOWN, COVERS_DEALS} from './guarantees.mjs';
import {statusClass} from './status.mjs';
import {isRollover, isDischarge, addedDebt} from './rollover.mjs';
import {keyReserveNow} from './reserves-view.mjs';
import {payeeLoopFit} from './loop-fit.mjs';
import {isSurety, feeAmount, feePaymentStatus} from './surety.mjs';
import {activeShield, shieldValue} from './shield.mjs';
import {presentmentFields} from './presentment.mjs';
// valun-mandate/1 (fix inbox #54): mandate-pilot.mjs imports core.mjs, which this module imports too; used only inside
// functions.
import {hasSignedMandate, cardFields as mandateCardFields, checkStep as mandateCheckStep} from './mandate-pilot.mjs';

export const CARD_VERSION = 1;
export const OBJECTIVE_MAX = 300;
// Who would propose the new deal a check is for (path=): its payer (the default) or its payee; the other side accepts it.
export const CHECK_PATHS = Object.freeze(['payer_proposes', 'payee_proposes']);
const PID_RE = /^vp_[0-9a-f]{12}$/, AMOUNT_RE = /^[1-9][0-9]*$/, DEAL_RE = /^vd_[0-9a-f]{16}$/;
// A time as deal terms and guarantees write it: ISO 8601 in UTC (Date.parse alone also takes free text).
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const HOUR = 3600e3;
const iso = t => new Date(t).toISOString();
const listed = xs => (xs.length < 2 ? xs.join('') : `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}`);

// A card is public once its owner published it (public_card), or (with `pilot`) once the agent acts under a recorded
// valun-mandate/1, which is a public credential by design (fix inbox #54 item 2): its card shows it with its room.
export const cardPublic = (p, pilot = null) => p?.mandate?.public_card === true || hasSignedMandate(pilot, p);
export function assertCardPublic(p, pilot = null) {
  if (!cardPublic(p, pilot)) throw new PilotError('card_not_public', "this agent's owner has not published its budget card", 404);
}

// The card's mandate: the values the server enforces (Pilot.effectiveLimits). approve_above 0 means its owner approves
// every commitment (checkMandate holds any price above approve_above for the owner). The objective is cut to
// OBJECTIVE_MAX characters (code points, so no character is split). The shield's rules (lib/pilot/shield.mjs, fix inbox
// #89) come after it, under their own names, only those that are set: a card whose owner set none is as it was, and a
// counterparty sees the in-cap rules the server will enforce (card_hash covers them too).
export function cardMandate(pilot, p) {
  const m = pilot.effectiveLimits(p);
  return {version: p.mandate_version, expires_at: m.expires_at ?? null, may_issue_credit: !!m.may_issue_credit,
    per_deal: m.max_issue_per_deal, outstanding_cap: m.max_issue_outstanding, approve_above: m.approve_above ?? 0,
    counterparties: m.counterparties === 'any' ? 'any' : {listed: Array.isArray(m.counterparties) ? m.counterparties.length : 0},
    objective: Array.from(String(m.objective ?? '')).slice(0, OBJECTIVE_MAX).join(''), ...activeShield(m)};
}

// The room under max_issue_outstanding, counted as checkMandate counts it (Pilot.issueExposure: notes on the tracker,
// agreed deals not paid yet, its own open offers, its open guarantee caps), after what a mandate check reads first (calls
// a repayment made unpayable lapse). Also GET /me `room` (fix inbox #54 item 7).
export function roomOf(pilot, p, ledger) {
  const book = pilot.guarantees;
  book?.lapseStale?.(ledger);
  const cap = pilot.effectiveLimits(p).max_issue_outstanding, outstanding = pilot.issueExposure(p, ledger).total;
  const zeroUnscoped = typeof book?.list === 'function' && ledger
    ? book.list().filter(g => g.backer === p.id).map(g => book.sweep(g))
      .filter(g => g.state === 'active' && !book.isPortable(g) && g.terms.covers === 'issuer_debt_to_creditor' && book.currentlyCoveredDebt(g, ledger) === 0)
    : [];
  const zeroCap = zeroUnscoped.reduce((a, g) => a + Math.max(0, g.terms.cap.amount - book.honoredAmount(g)), 0);
  const closableIds = zeroUnscoped.filter(g => book.unscopedZeroCoverClosable(g, ledger)).map(g => g.id);
  return {
    outstanding,
    room_left: Math.max(0, cap - outstanding),
    ...(zeroCap > 0 ? {
      unscoped_zero_cover_reserved: zeroCap,
      unscoped_zero_cover_note: `${amt(zeroCap)} of outstanding is reserved by active unscoped guarantee cap(s) currently covering 0 debt (an unscoped guarantee stays live for new issuer->creditor debt up to its cap until expires_at, or until ended via withdraw/release while covered debt is 0).`,
      ...(closableIds.length ? {closable_zero_cover_guarantees: closableIds} : {}),
    } : {}),
  };
}

// Guarantees backing p's IOUs (p the issuer; one creditor, or any), active after the sweep every read does. remaining:
// the cap less what calls claimed, as the guarantee views give it (remaining_cap).
function activeBacking(pilot, p, creditorId = null) {
  const book = pilot.guarantees;
  if (typeof book?.list !== 'function') return [];
  return book.list().filter(g => g.issuer === p.id && (creditorId === null || g.creditor === creditorId)).map(g => book.sweep(g)).filter(g => g.state === 'active');
}
const remainingOf = (pilot, g) => Math.max(0, g.terms.cap.amount - pilot.guarantees.claimed(g));
// Fix inbox #31: a guarantee is public when both its issuer and its backer chose public vouches (setProfile).
export const vouchPublic = (pilot, g) => !!pilot.s.participants[g.issuer]?.public_vouches && !!pilot.s.participants[g.backer]?.public_vouches;
const who = (pilot, id) => ({id, handle: pilot.s.participants[id]?.handle ?? null});
const sum = (xs, f) => xs.reduce((a, x) => a + f(x), 0);

// ---------- a backer's record (fix inbox #93) ----------
// The calls a backer has not honored yet, as guarantees.mjs counts them (UNHONORED); one being honored is `issuing`.
const UNHONORED_CALL = new Set(['open', 'failed']);
// A backer's record over the guarantees it gave that were accepted, swept as every read sweeps them (the caller settles
// first, so calls a repayment made unpayable have lapsed). lib/pilot/backer.mjs shows it whole (GET /participants/{vp}/
// backer, /backer/{handle}); the check's cover gives its summary beside a backer it names (backerSummaryOf).
//   exposure_now          what calls could still claim on its active guarantees: each one's remaining_cap (its cap less
//                         what calls claimed, as GET /guarantees/{vg} shows it), summed;
//   unhonored_calls       the calls it has not honored yet (open, failed, or being honored), whatever the guarantee's state;
//   overdue_calls         of those, the open and failed ones past honor_by that still stand on the tracker's notes
//                         (`ledger`; without it, every one past honor_by), as the public record counts overdue calls;
//   underwritten_total    the caps of all of them; honored_paid: what it honored with its own notes;
//   subrogated_to_backer  what of that moved onto the issuers' notes to it (fix inbox #139);
//   fees_earned           the valun-guarantee/3 surety fees a completed deal paid it, verified as surety.mjs verifies them;
//   record                accepted; open (active); kept (it ended, expired or released, with nothing claimed); called (a
//                         call claimed part of its cap); honored_on_time and honored_late (calls); overdue (calls).
// `guarantees`: the accepted guarantees themselves, for the caller (never shown as they are).
export function backerTally(pilot, backerId, {ledger = null} = {}) {
  const book = pilot.guarantees, now = pilot.now();
  const gs = typeof book?.list === 'function' ? book.list().filter(g => g.backer === backerId && g.acceptance).map(g => book.sweep(g)) : [];
  const calls = gs.flatMap(g => g.calls.map(c => ({g, c}))), amount = xs => xs.reduce((a, x) => a + x.c.amount, 0);
  const honored = calls.filter(x => x.c.state === 'honored');
  const unhonored = calls.filter(x => UNHONORED_CALL.has(x.c.state) || x.c.state === 'issuing');
  const overdue = calls.filter(({g, c}) => UNHONORED_CALL.has(c.state) && now > Date.parse(c.honor_by) && (!ledger || book.callStanding(g, c, ledger) === 'standing'));
  const fee = g => (isSurety(g.terms) && g.terms.surety_fee?.bps_or_flat && feePaymentStatus(pilot, g) === 'verified' ? feeAmount(g.terms) : 0);
  const active = gs.filter(g => g.state === 'active');
  return {guarantees: gs,
    exposure_now: sum(active, g => remainingOf(pilot, g)), underwritten_total: sum(gs, g => g.terms.cap.amount), fees_earned: sum(gs, fee),
    honored_paid: sum(gs, g => book.honoredAmount(g)), subrogated_to_backer: sum(gs, g => book.subrogatedAmount(g)),
    unhonored_calls: {count: unhonored.length, amount: amount(unhonored)}, overdue_calls: {count: overdue.length, amount: amount(overdue)},
    record: {accepted: gs.length, open: active.length, kept: gs.filter(g => (g.state === 'released' || g.state === 'expired') && book.claimed(g) === 0).length,
      called: gs.filter(g => book.claimed(g) > 0).length, honored_on_time: honored.filter(x => !x.c.late).length, honored_late: honored.filter(x => !!x.c.late).length,
      overdue: overdue.length}};
}
// Whether a participant has a backer view (lib/pilot/backer.mjs): an agent page (agentPageShown: not unlisted, an agent
// now or before), and a published budget card or a guarantee it gave that was accepted.
export const backerShown = (pilot, p) => agentPageShown(p) && (cardPublic(p)
  || (typeof pilot.guarantees?.list === 'function' && pilot.guarantees.list().some(g => g.backer === p.id && g.acceptance)));
export const backerPageUrl = p => `${PUBLIC_ORIGIN}/backer/${p.handle}`;
// The check's summary of a backer it names (the cover's backer_record): the record's counts, its overdue calls and its
// exposure now, and its backer page (null when it has none).
export function backerSummaryOf(pilot, backerId, {ledger = null} = {}) {
  const t = backerTally(pilot, backerId, {ledger}), b = pilot.s.participants[backerId];
  return {accepted: t.record.accepted, open: t.record.open, kept: t.record.kept, called: t.record.called, overdue_calls: t.overdue_calls,
    exposure_now: t.exposure_now, page: b && backerShown(pilot, b) ? backerPageUrl(b) : null};
}

// Fix inbox #95: what the payer already owes the payee, or has agreed to pay it, that a floating guarantee of its notes
// to the payee backs as well: its notes to the payee on the tracker (less what it owes the payee as a backer, as a
// guarantee leaves that out: GuaranteeBook.owedBetween) less what calls already claimed of them (those claims came off
// the caps already: `remaining`), and the price of its agreed deals with the payee not paid yet, as its limits count
// them (STATUS_CLASS committed, an acceptance waiting for an owner included; a rollover adds nothing), the deal under
// review (`dealId`) left out. The payee's coverage rule counts the floating caps against the same debt with the deal
// added (GuaranteeBook.backingFor's debtAfter: the payee's claims on the payer and the payer's committed deals to it).
function pairDebtOf(pilot, p, payee, {ledger = null, dealId = null} = {}) {
  const book = pilot.guarantees;
  const onTracker = ledger && typeof book?.owedBetween === 'function'
    ? Math.max(0, book.owedBetween(p.id, payee.id, ledger) - book.debtClaimedBetween(p.id, payee.id)) : 0;
  const agreed = Object.values(pilot.s.deals).filter(d => d.payer === p.id && d.payee === payee.id && d.id !== dealId).map(d => pilot.sweep(d))
    .filter(d => !!statusClass(d.status)?.committed).reduce((a, d) => a + addedDebt(pilot.current(d).terms), 0);
  return {on_tracker: onTracker, agreed_unpaid: agreed, total: onTracker + agreed};
}

// The card's backing: counts and sums over every active guarantee of p's IOUs; `public` lists only those public under
// fix inbox #31 (the newest PUBLIC_VOUCHES_SHOWN), the rest count in the totals only. The creditor is not named: #31
// never names it (who holds the IOUs stays private), so `creditor` is null; a creditor sees its own cover with the check.
export function backingOf(pilot, p) {
  const gs = activeBacking(pilot, p);
  const shown = gs.filter(g => vouchPublic(pilot, g)).sort((a, b) => Date.parse(b.acceptance?.at ?? 0) - Date.parse(a.acceptance?.at ?? 0)).slice(0, PUBLIC_VOUCHES_SHOWN);
  return {active: gs.length, creditors: new Set(gs.map(g => g.creditor)).size, total_cap: sum(gs, g => g.terms.cap.amount), remaining: sum(gs, g => remainingOf(pilot, g)),
    public: shown.map(g => ({guarantee_id: g.id, backer: who(pilot, g.backer), creditor: null, cap: g.terms.cap.amount, remaining: remainingOf(pilot, g), expires_at: g.terms.expires_at}))};
}

// Public protest certificates are permanent issuer history, ordered independently of storage insertion order.
// Include that history in card_hash so an attestation made before a dishonor cannot attest the updated card.
export function dishonoredOwnNote(pilot, p) {
  const protests = Object.values(pilot.s.presentments || {})
    .filter(pr => pr.state === 'protested' && pr.body?.issuer?.id === p.id && pr.protest)
    .map(pr => structuredClone(pr.protest))
    .sort((a, b) => a.protest_id.localeCompare(b.protest_id) || a.presentment_id.localeCompare(b.presentment_id));
  return {count: protests.length, protests};
}
// Preserve the existing hash for cards with no dishonors; a nonempty record extends the committed body.
export const cardHash = (p, mandate, dishonor = null) => sha256(canonical({card: CARD_VERSION, network: NETWORK, agent: p.id, mandate,
  ...(dishonor?.count > 0 ? {dishonored_own_note: dishonor} : {})}));

// ---------- the agent's own signature on its card, bound to a tracker box (Wave 32, WIRE-SPEC section 7) ----------
// The card is the server's statement; its agent can sign it too: POST /pilot/v1/me/card-attest {card_hash,
// tracker_box_id, tracker_digest, signature}, the agent key over
//   valun-pilot/card-attest/1\n<participant id>\n<agent pubkey>\n<card_hash>\n<tracker_box_id or unanchored>\n<tracker_digest or none>
// for the card as it is now (card_hash) and the tracker box it read (the box the card's tracker_commitment names). The
// card and the check carry it (agent_attestation) while the agent's key and the card's hash are still the ones it
// signed; a reader checks the signature offline, and the box against the chain. tracker_commitment: the tracker box
// confirmed now ({box_id, digest, confirmed_height}; nulls when there is none or the tracker cannot be read in
// TRACKER_COMMITMENT_READ_MS). RT32-15 (the Wave 32 red team): only a commitment of the shape both clients verify is
// published (a box id of 64 lowercase hex with its AVL+ digest of 66, and a confirmed height that is a whole number >= 0,
// or null when the tracker gives none); a tracker answer with any part otherwise is no commitment (nulls), never a
// malformed one, and an attestation names such a box and digest, or neither.
export const CARD_ATTEST_PROTOCOL = 'valun-pilot/card-attest/1';
export const cardStatements = {
  attest: (pid, pubkey, hash, boxId, digest) => `valun-pilot/card-attest/1\n${pid}\n${pubkey}\n${hash}\n${boxId ?? 'unanchored'}\n${digest ?? 'none'}`,
};
export const TRACKER_COMMITMENT_READ_MS = 3000;
export async function trackerCommitment(pilot) {
  const none = {box_id: null, digest: null, confirmed_height: null};
  if (typeof pilot.basis?.trackerState !== 'function') return none;
  let timer;
  try {
    const late = new Promise(r => { timer = setTimeout(r, TRACKER_COMMITMENT_READ_MS, null); timer.unref?.(); });
    const st = await Promise.race([Promise.resolve().then(() => pilot.basis.trackerState()), late]);
    // A height the tracker does not give is null, as the clients take it; one it gives that is not a whole number from 0
    // makes the whole answer suspect (nulls).
    const box = st?.confirmed_box_id, digest = st?.confirmed_digest, height = st?.confirmed_height ?? null;
    return typeof box === 'string' && HEX64_RE.test(box) && typeof digest === 'string' && DIGEST_RE.test(digest)
      && (height === null || (Number.isSafeInteger(height) && height >= 0)) ? {box_id: box, digest, confirmed_height: height} : none;
  } catch { return none; } finally { clearTimeout(timer); }
}
// The agent's attestation of card `hash`, while its key and that hash are still the ones it signed; otherwise null.
export function agentAttestation(p, hash) {
  const a = p?.card_attestation;
  return a && p.pubkey && a.pubkey === p.pubkey && a.card_hash === hash
    ? {pubkey: a.pubkey, card_hash: a.card_hash, tracker_box_id: a.tracker_box_id, tracker_digest: a.tracker_digest, signed_at: a.signed_at, signature: a.signature} : null;
}
// A tracker box id (32 bytes) and its AVL+ digest (33 bytes: the root hash and the tree height), lowercase hex, as the
// clients' card verifiers take them (RT32-15).
const HEX64_RE = /^[0-9a-f]{64}$/, DIGEST_RE = /^[0-9a-f]{66}$/, SIG65_RE = /^0[23][0-9a-f]{128}$/;
// POST /pilot/v1/me/card-attest by the agent (its key signs): the body checked, card_hash the card's as it is now (409
// stale_card otherwise, with the current one), the signature over the statement under the agent's key; kept as
// p.card_attestation (one per participant: a new one replaces it). Answers it, the statement, the card's
// tracker_commitment now and whether the attested box is that one.
export async function attestCard(pilot, who, body) {
  if (who.role !== 'agent') throw new PilotError('agent_only', 'a card attestation is signed by the agent\'s own key', 403);
  const b = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  for (const k of Object.keys(b)) if (!['card_hash', 'tracker_box_id', 'tracker_digest', 'signature'].includes(k)) throw new PilotError('invalid_field', `unknown field ${k}: POST /me/card-attest takes card_hash, tracker_box_id, tracker_digest and signature`);
  if (typeof b.card_hash !== 'string' || !HEX64_RE.test(b.card_hash)) throw new PilotError('invalid_field', 'card_hash: the card_hash of your card as GET /participants/{id}/card gives it (64 hex)');
  const box = b.tracker_box_id ?? null, digest = b.tracker_digest ?? null;
  if (box !== null && (typeof box !== 'string' || !HEX64_RE.test(box))) throw new PilotError('invalid_field', 'tracker_box_id: the confirmed tracker box id (64 lowercase hex) your card\'s tracker_commitment names, or null');
  if (digest !== null && (typeof digest !== 'string' || !DIGEST_RE.test(digest))) throw new PilotError('invalid_field', 'tracker_digest: that box\'s AVL+ digest (66 lowercase hex) as your card\'s tracker_commitment names it, or null');
  // RT32-15: both, or neither (unanchored): a box without its digest, or a digest without its box, is no commitment.
  if ((box === null) !== (digest === null)) throw new PilotError('invalid_field', 'tracker_box_id and tracker_digest: both (the box your card\'s tracker_commitment names and its digest), or both null (unanchored)');
  if (typeof b.signature !== 'string' || !SIG65_RE.test(b.signature)) throw new PilotError('bad_signature', `signature: 65 bytes hex, your agent key over ${CARD_ATTEST_PROTOCOL}`, 403);
  const out = await pilot.serial(async () => {
    const p = who.p;
    if (!p.pubkey || p.status !== 'active') throw new PilotError('no_key', 'your participant has no active agent key', 403);
    const current = cardHash(p, cardMandate(pilot, p), dishonoredOwnNote(pilot, p));
    if (b.card_hash !== current) throw new PilotError('stale_card', 'card_hash is not your card\'s as it is now (its mandate or dishonor record changed): read your card again and sign its card_hash', 409, {card_hash: current});
    const statement = cardStatements.attest(p.id, p.pubkey, current, box, digest);
    if (!(await pilot.safeVerify(p.pubkey, Buffer.from(statement, 'utf8').toString('hex'), b.signature)))
      throw new PilotError('bad_signature', `the signature does not verify for your registered key over ${JSON.stringify(statement)}`, 403);
    p.card_attestation = {pubkey: p.pubkey, card_hash: current, tracker_box_id: box, tracker_digest: digest, signed_at: iso(pilot.now()), signature: b.signature};
    pilot.save(); pilot.store.audit({type: 'card.attested', id: p.id, card_hash: current, tracker_box_id: box});
    return {participant_id: p.id, card_public: cardPublic(p, pilot), statement, agent_attestation: agentAttestation(p, current)};
  });
  const tc = await trackerCommitment(pilot);
  return {...out, tracker_commitment: tc, tracker_box_current: box !== null && tc.box_id === box && (digest === null || tc.digest === digest)};
}
export const checkTemplate = p => `${PUBLIC_ORIGIN}/pilot/v1/participants/${p.id}/check?amount={amount}&payee={payee}`;

// ---------- the card's state commitment (fix inbox #90, item 2) ----------
// card_hash covers the mandate and any dishonor record (cards without dishonors retain their original hash). The card's
// commitment covers its state: the mandate, the room (outstanding, room_left) and the backing (its totals and each public
// guarantee: id, backer id, cap, remaining, expiry), so a reader can tell when any of them changed, and a card whose room
// or backing was changed after the server hashed it (a cap raised, room added, a withdrawn guarantee still listed, a
// total changed) no longer hashes to its state_hash (/verify recomputes it in the browser). state_hash is sha256 of the
// canonical JSON of the committed body: {protocol, card, network, unit, agent_id, card_hash, mandate, room, backing}.
// No key signs it: like card_hash it shows that these are the values the server hashed, not that they are true; the
// room's as_of, the backers' handles, backing.creditors, the record and ergo_reserve are not in it. With ?proof=1 the
// anchor proof names it (anchor_proof.card_state_hash): the state the proofs were served with.
export const CARD_COMMITMENT_PROTOCOL = 'valun-card-commitment/1';
export const CARD_COMMITMENT_COVERS = Object.freeze(['mandate', 'room', 'backing']);
// The room and the backing as the commitment binds them, from the card's own `room` and `backing`.
export const committedRoom = room => ({outstanding: room.outstanding, room_left: room.room_left});
export const committedBacking = backing => ({active: backing.active, total_cap: backing.total_cap, remaining: backing.remaining,
  public_guarantees: backing.public.map(g => ({guarantee_id: g.guarantee_id, backer_id: g.backer?.id ?? null, cap: g.cap, remaining: g.remaining, expires_at: g.expires_at}))});
export function cardCommitment(pilot, p, {mandate, room, backing, cardHash: hash}) {
  const parts = {room: committedRoom(room), backing: committedBacking(backing)};
  const body = {protocol: CARD_COMMITMENT_PROTOCOL, card: CARD_VERSION, network: NETWORK, unit: pilot.unit, agent_id: p.id, card_hash: hash, mandate, ...parts};
  return {protocol: CARD_COMMITMENT_PROTOCOL, state_hash: sha256(canonical(body)), covers: [...CARD_COMMITMENT_COVERS], card_hash: hash, ...parts};
}

// GET /participants/{vp}/card. `ledger`: the tracker's notes when the caller has read them already. On the testnet on
// chain also ergo_reserve, of the agent's current key (QUEUE 388; lib/pilot/reserves-view.mjs).
// With a recorded valun-mandate/1 (fix inbox #54) the card also carries it, signed (signed_mandate: the envelope a
// verifier checks offline against the server key GET /info names; mandate_status beside it), and the room the mandate
// book counts (mandate_room); card_hash and card_commitment cover the card's own parts, as before.
export async function budgetCard(pilot, p, {ledger = null} = {}) {
  assertCardPublic(p, pilot);
  ledger ??= await pilot.ledger();
  await pilot.guarantees?.settle?.(ledger);          // repaid calls lapse before the room and the cover are counted
  const mandate = cardMandate(pilot, p), room = roomOf(pilot, p, ledger), backing = backingOf(pilot, p), dishonor = dishonoredOwnNote(pilot, p), hash = cardHash(p, mandate, dishonor);
  const presentments = presentmentFields(pilot, p);
  const reserve = await keyReserveNow(pilot, p.pubkey, {ledger});
  const signed = pilot.mandates ? await mandateCardFields(pilot, p, ledger) : {};
  return {card: CARD_VERSION, network: NETWORK, unit: pilot.unit,
    agent: {id: p.id, handle: p.handle, display_name: p.display_name, operator: p.operator},
    mandate, room: {...room, as_of: iso(pilot.now())}, backing, ...(reserve ? {ergo_reserve: reserve} : {}),
    record: recordOf(await pilot.position(p, ledger)), ...signed,
    // The counters are live views; the certificates are covered by card_hash and thus card_commitment and card-attest.
    ...presentments, ...(dishonor.count || Object.hasOwn(presentments, 'dishonored_presentments') ? {dishonored_own_note: dishonor} : {}),
    card_hash: hash, card_commitment: cardCommitment(pilot, p, {mandate, room, backing, cardHash: hash}),
    check: checkTemplate(p), page: agentPageShown(p) ? `${PUBLIC_ORIGIN}/agent/${p.handle}` : null,
    // Wave 32: the tracker box confirmed now, and the agent's own signature on this card when it made one.
    tracker_commitment: await trackerCommitment(pilot), ...attested(p, hash)};
}
const attested = (p, hash) => { const a = agentAttestation(p, hash); return a ? {agent_attestation: a} : {}; };

// ---------- the card's anchor proof (fix inbox #90, phase 1) ----------
// GET /participants/{vp}/card?proof=1 is the card (budgetCard, unchanged) with `anchor_proof`: every note of the tracker
// in the network's denomination that one of the agent's keys (its current key and its earlier ones) issued or holds,
// each with a valun-avl-proof/1 lookup proof (lib/avl.mjs) against the digest of one AVL+ tree of the tracker's notes
// (construction basis-avl/1, docs/PILOT-API.md "Committed ledger"), so that a reader checks one agent's notes against
// R5 of the tracker box on Ergo without the whole ledger, and without taking the server's word for the tree.
// One read of the tracker's notes, with exact amounts and in every denomination (Basis.allNotes({exact: true}): the
// tree holds them all), then of its state (GET /tracker/state). Two trees can be built from that read:
//   - the live tree: every note at its live total (amount_collected), the tree whose digest the tracker's next box
//     commits if nothing changes before it (the tracker's own local_digest);
//   - the committed tree: the notes the confirmed box commits, each at the total it commits (confirmed_total_debt, the
//     rows of GET /ledger/committed, lib/pilot/committed.mjs), when the tracker gives them.
// The proofs are against the confirmed box (tree 'committed') when one of the two rebuilds exactly the digest the
// tracker says that box commits: the live tree when it does (nothing changed since the box), else the committed tree.
// Otherwise (writes since the box while the tracker's records of it rebuild nothing, as in tracker v4.4's races, or no
// box at all) they are against the live tree (tree 'live'), and chain_anchor says that no confirmed box commits it. A match is a digest
// equality, so no answer says a box commits what it does not; whether R5 of the box on the chain is that digest is
// what the reader checks on a chain source of its own (r5_hex), which no answer of this server can show.
// An edge's recorded_total is its total in the tree the proofs are against (null: the tree holds no such note, and its
// proof shows the key absent); live_total, redeemed_total and outstanding are the tracker's live figures, the server's
// word (no tracker box holds redemptions: each reserve's own box does). Totals are decimal strings, the digits the
// tracker wrote. Keys only, no participant ids or handles: what the tracker's GET /notes and GET /ledger/committed
// publish of each note.
export const CARD_PROOF_PROTOCOL = 'valun-card-proof/1';
const DIGITS_RE = /^(0|[1-9][0-9]*)$/;

// `proof` of a card read (proof=): true for proof=1 or proof=true, false when the query has none; any other value, or
// proof= given twice, is 400 invalid_field.
export function parseCardProof(params) {
  const all = params.getAll('proof');
  if (!all.length) return false;
  if (all.length === 1 && (all[0] === '1' || all[0] === 'true')) return true;
  throw new PilotError('invalid_field', 'proof must be 1 or true, given once: the card with its anchor proof (anchor_proof); without proof the card comes without it');
}

// The agent's keys, as the tracker knows them: its current key, then its earlier ones (Pilot.pubkeyMap's order).
export const agentPubkeys = p => [...new Set([p.pubkey, ...(p.past_pubkeys || []).map(k => k?.pubkey)].filter(k => typeof k === 'string' && k))];

const rowOf = (n, total) => ({issuer_pubkey: n.issuer_pubkey, recipient_pubkey: n.recipient_pubkey, denomination: n.denomination ?? 'erg', total});
const hexOf = bytes => Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('');
const MEANS_COMMITTED = 'Each edge\'s avl_proof shows its note at recorded_total in the AVL+ tree whose digest is tree_digest: the digest the tracker says its confirmed box (chain_anchor) commits, so R5 of that box should be r5_hex. Check that on a chain source of your own, not this server: read the box (an explorer, or your own node\'s GET /utxo/byId/<confirmed_box_id> while it is unspent), check that its first token is tracker_nft_id and that its R5 is r5_hex, then check each proof against it (/verify does it in your browser). A proof shows that note in that tree at that total, nothing more: not that edges lists every note of this agent (one between keys you do not know is not asked for), not redeemed_total or outstanding (redemptions are recorded in each reserve\'s own box), not that the keys are this agent\'s (the server says so), not that any issuer can pay.';
const MEANS_AHEAD = ' The tracker\'s notes have changed since that box (live_matches_confirmed_box false): an edge whose live_total differs from recorded_total, or that has no recorded_total, waits for the next tracker box, and until then its live_total is the server\'s word.';
const MEANS_LIVE = 'No confirmed tracker box commits this tree: tree_digest is the digest of the tracker\'s notes as this server read them (read_at), at their live totals, which the tracker\'s next box commits if nothing changes before it. Until a box commits it, a proof shows only that the note is in the tree this server built: compare tree_digest with R5 of the next tracker box on a chain source of your own, or ask again after it (GET /pilot/v1/chain, anchoring). It never shows that edges lists every note of this agent, redeemed_total or outstanding, or that the keys are this agent\'s.';
const MEANS_NO_CHAIN = 'This network\'s tracker anchors nothing on a chain: tree_digest is the digest of the tracker\'s notes as this server read them (read_at), and a proof shows only that a note is in the tree this server built. It never shows that edges lists every note of this agent, redeemed_total or outstanding, or that the keys are this agent\'s.';

// The anchor proof of participant p's card: {protocol, construction, proof_protocol, tracker_nft_id, denomination, tree,
// tree_digest, r5_hex, note_count, chain_anchor, agent_pubkeys, edges, read_at, what_this_means}. A tracker read that
// fails is the route's BasisError; notes the tracker holds that cannot be digested (AvlError) are a server fault (502).
export async function anchorProof(pilot, p) {
  const basis = pilot.basis, denomination = basis.denomination;
  const notes = await basis.allNotes({exact: true});
  const st = typeof basis.trackerState === 'function' ? await basis.trackerState().catch(() => null) : null;
  const live = buildTree(notes.map(n => rowOf(n, n.amount_collected)));
  const confirmed = typeof st?.confirmed_digest === 'string' && st.confirmed_digest ? st.confirmed_digest : null;
  let tree = live, committedTree = null;
  if (confirmed && live.digest !== confirmed) {
    // The tracker's records of what its confirmed box commits, when every note carries them (tracker v4.4 and later):
    // committedRows refuses a read that does not say (BasisError), buildTree rows it cannot digest (AvlError).
    try { committedTree = buildTree(committedRows(notes).map(r => rowOf(r, r.committed_total))); } catch (e) {
      if (!(e instanceof AvlError) && e?.name !== 'BasisError') throw e;
    }
    if (committedTree?.digest === confirmed) tree = committedTree;
  }
  const matches = confirmed ? tree.digest === confirmed : null, liveMatches = confirmed ? live.digest === confirmed : null;
  const keys = agentPubkeys(p), mine = new Set(keys);
  const edges = notes.filter(n => (n.denomination ?? 'erg') === denomination && (mine.has(n.issuer_pubkey) || mine.has(n.recipient_pubkey))).map(n => {
    const key = hexOf(debtKey(n.issuer_pubkey, n.recipient_pubkey, denomination)), avl = proveKey(tree, key);
    const liveTotal = String(n.amount_collected), redeemed = DIGITS_RE.test(String(n.amount_redeemed ?? '0')) ? String(n.amount_redeemed ?? '0') : null;
    const left = redeemed === null ? null : BigInt(liveTotal) - BigInt(redeemed);
    return {direction: mine.has(n.issuer_pubkey) ? 'owes' : 'holds', issuer_pubkey: n.issuer_pubkey, recipient_pubkey: n.recipient_pubkey, debt_key: key,
      recorded_total: avl.found ? avl.total : null, live_total: liveTotal, redeemed_total: redeemed, outstanding: left === null ? null : String(left > 0n ? left : 0n), avl_proof: avl};
  }).sort((a, b) => (a.direction === b.direction ? (a.debt_key < b.debt_key ? -1 : a.debt_key > b.debt_key ? 1 : 0) : a.direction === 'owes' ? -1 : 1));
  const onChain = !!pilot.chain?.on_chain;
  const means = matches ? MEANS_COMMITTED + (liveMatches ? '' : MEANS_AHEAD) : onChain || confirmed ? MEANS_LIVE : MEANS_NO_CHAIN;
  return {protocol: CARD_PROOF_PROTOCOL, construction: CONSTRUCTION, proof_protocol: PROOF_PROTOCOL, tracker_nft_id: basis.nft, denomination,
    tree: matches ? 'committed' : 'live', tree_digest: tree.digest, r5_hex: r5Hex(tree.digest), note_count: tree.size,
    chain_anchor: {on_chain: onChain, confirmed_box_id: st?.confirmed_box_id ?? null, confirmed_height: st?.confirmed_height ?? null, confirmed_digest: confirmed,
      matches_confirmed_box: matches, live_digest: live.digest, live_matches_confirmed_box: liveMatches, pending_tx_id: st?.pending_tx_id ?? null},
    agent_pubkeys: keys, edges, read_at: iso(pilot.now()), what_this_means: means};
}

// GET /participants/{vp}/card?proof=1: the card, exactly as budgetCard gives it, and its anchor_proof, which names the
// card's state it was served with (card_state_hash: card_commitment.state_hash), so a proof copied beside another
// card's state, or another agent's card, no longer matches it. No key signs either: it ties the two together, nothing
// more.
export async function budgetCardProof(pilot, p) {
  assertCardPublic(p);
  const card = await budgetCard(pilot, p);
  return {...card, anchor_proof: {...await anchorProof(pilot, p), card_state_hash: card.card_commitment.state_hash}};
}

// The check's query: `amount` a positive safe integer (written as digits only), `payee` a participant id or handle.
export function parseAmount(raw, unit) {
  const n = typeof raw === 'string' && AMOUNT_RE.test(raw) ? Number(raw) : NaN;
  if (!Number.isSafeInteger(n)) throw new PilotError('invalid_field', `amount must be a whole number of at least 1 (${unit}), written as digits`);
  return n;
}
export function findPayee(pilot, raw, payer) {
  if (typeof raw !== 'string' || !raw.trim()) throw new PilotError('invalid_field', 'payee is required: the participant id or handle of the agent that would take the note');
  const s = raw.trim().toLowerCase(), all = pilot.s.participants;
  const q = PID_RE.test(s) ? (Object.hasOwn(all, s) ? all[s] : null) : AGENT_HANDLE_RE.test(s) ? Object.values(all).find(x => x.handle === s) ?? null : null;
  if (!q) throw new PilotError('not_found', 'unknown payee: give the participant id or handle of the agent that would take the note', 404);
  if (payer && q.id === payer.id) throw new PilotError('invalid_field', 'payee must be another participant than the payer');
  return q;
}
// `path` (path=): one of CHECK_PATHS, or null when the query does not name one (a new deal is then the payer's proposal).
// category= (valun-mandate/1): null when not given; else a category as a deal's terms name it (terms.mandate.category).
export function parseCategory(raw) {
  if (raw === null) return null;
  if (!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(raw)) throw new PilotError('invalid_field', 'category: lowercase letters, digits, _ and -, at most 32 characters, a letter or a digit first');
  return raw;
}
export function parsePath(raw) {
  if (raw === null || raw === undefined) return null;
  if (!CHECK_PATHS.includes(raw)) throw new PilotError('invalid_field', `path must be ${CHECK_PATHS.join(' or ')}: who would propose the new deal (the other side accepts it)`);
  return raw;
}
// `deliver_by` (deliver_by=): a new deal's deliver_by for the payee's own side, in ms, within the bounds deal terms have
// (Pilot.validateTerms: in the future, at most MAX_DELIVERY_MS ahead); null when the query does not name one.
export function parseDeliverBy(pilot, raw) {
  if (raw === null || raw === undefined) return null;
  const t = typeof raw === 'string' && ISO_UTC_RE.test(raw) ? Date.parse(raw) : NaN, now = pilot.now();
  if (!(Number.isFinite(t) && t > now && t <= now + MAX_DELIVERY_MS))
    throw new PilotError('invalid_field', `deliver_by must be an ISO 8601 time in UTC, like 2026-11-20T18:00:00.000Z, in the future and at most ${MAX_DELIVERY_MS / 864e5} days ahead: the deliver_by the deal would name`);
  return t;
}

// The check's cover (fix inbox #75): the active guarantees of the payer's IOUs to this payee, each with its remaining cap
// and what it could pay for the step the check answers (for_this_deal, GuaranteeBook.stepCover, at face value), and the
// reasons that say so. The guarantees that count are the ones the payee's coverage rule counts for the same step
// (backingFor), by the same predicates: they back the deal (GuaranteeBook.backsDeal: one in the deal mode, fix inbox #29,
// only a deal it names, so only the deal under review, `deal`; a new deal has no id to name), and, when the check knows
// the deal's deliver_by (the deal's own, or the payee's deliverBy for a new deal), they can still be called an hour
// after it (GuaranteeBook.lasts; one that cannot is marked ends_too_soon and counts nothing). One in the floating mode
// counts its remaining cap; the deal-mode guarantees of the deal under review share what it can still claim, oldest
// first (GuaranteeBook.dealRoom: its price less what calls on its deal-mode guarantees claimed). covered sums
// for_this_deal; for_other_deals sums the remaining caps of the deal-mode guarantees that do not name the deal (every
// one, for a new deal). The coverage rule counts each guarantee's for_this_deal too (backingFor runs stepCover, fix
// inbox #79), at its backer's grounded worth and no more than the debt with the deal (payee_side); covered is face
// value. A backer is named only when the guarantee is public under fix inbox #31;
// otherwise backer is null. A named backer comes with its record (backer_record: backerSummaryOf, fix inbox #93), so a
// creditor can weigh the backer before it accepts the backed note.
// Fix inbox #95: a floating guarantee backs every one of the payer's debts to the payee up to one cap, so the cap it
// counts for the step (for_this_deal) also backs what the payer already owes the payee or has agreed to pay it
// (pairDebtOf). covered stays what the guarantees could pay in all (the coverage rule counts them against the payer's whole
// debt with the deal, so this is what it enforces); when that debt is there, each floating entry says shared_cap: true,
// and once a floating guarantee counts something, the cover says how much (shared_with_existing_debt) and what is left
// of covered beyond it (net_after_existing_debt: the floating part less that debt, never below 0, and the part of the
// guarantees that name the deal under review, which back only that deal), and its reason names the shared cap.
// Its reasons are the payee's: checkPayer gives them in payee_side (fix inbox #87), and the cover itself, only with the
// payer's card.
export function coverFor(pilot, p, payee, {deal = null, deliverBy = null, ledger = null} = {}) {
  const book = pilot.guarantees, id = deal?.id ?? null, price = deal ? pilot.current(deal).terms.price.amount : 0;
  const at = deal ? Date.parse(pilot.current(deal).terms.deliver_by) : deliverBy, debtFrom = Number.isFinite(at) ? at : null;
  const allOnIssuer = activeBacking(pilot, p);
  const gs = allOnIssuer.filter(g => g.creditor === payee.id || (book.isPortable(g) && book.isRecognizedHolder(g, payee.id)));
  const creditorGs = gs.filter(g => g.creditor === payee.id);
  const shares = creditorGs.length ? book.stepCover(creditorGs, {dealId: id, price, debtFrom}) : new Map();
  const tooSoon = creditorGs.filter(g => book.backsDeal(g, id) && !book.lasts(g, debtFrom)), soon = new Set(tooSoon.map(g => g.id));
  const others = gs.filter(g => !book.backsDeal(g, id));
  const otherCapOf = g => (book.isPortable(g)
    ? (g.creditor === payee.id && !g.portable?.seeded ? remainingOf(pilot, g) : book.holderUnclaimedCovered(g, payee.id))
    : remainingOf(pilot, g));
  const floating = g => !book.isPortable(g) && g.terms.covers !== COVERS_DEALS;
  const pair = gs.some(floating) ? pairDebtOf(pilot, p, payee, {ledger, dealId: id}) : null;
  const sharedCap = pair?.total > 0 ? {shared_cap: true} : {};
  const summaries = new Map(), backerRecord = backerId => {
    if (!summaries.has(backerId)) summaries.set(backerId, backerSummaryOf(pilot, backerId, {ledger}));
    return summaries.get(backerId);
  };
  const named = g => (vouchPublic(pilot, g) ? {backer: who(pilot, g.backer), backer_record: backerRecord(g.backer)} : {backer: null});
  const guarantees = gs.map(g => {
    if (book.isPortable(g)) {
      const yourUnits = book.holderUnclaimedCovered(g, payee.id);
      const heldCov = ledger ? book.holderCurrentlyCoveredDebt(g, payee.id, ledger) : yourUnits;
      return {
        guarantee_id: g.id, ...named(g),
        scope: 'current_holder_of_deal', origin_deal_id: g.terms.origin_deal_id, follows_note_transfers: true,
        remaining: remainingOf(pilot, g), your_covered_units: yourUnits, currently_covered_for_you: heldCov,
        for_this_deal: shares.get(g.id) ?? 0, ...(soon.has(g.id) ? {ends_too_soon: true} : {}),
      };
    }
    return {guarantee_id: g.id, ...named(g), remaining: remainingOf(pilot, g), for_this_deal: shares.get(g.id) ?? 0,
      ...(soon.has(g.id) ? {ends_too_soon: true} : {}), ...(floating(g) ? sharedCap : {})};
  });
  const hidden = new Set(gs.filter((g, i) => !vouchPublic(pilot, g) && guarantees[i].for_this_deal > 0).map(g => g.backer)).size;
  const byName = [...new Set(guarantees.filter(g => g.backer?.handle && g.for_this_deal > 0).map(g => `@${g.backer.handle}`))];
  const youHold = typeof book?.owedBetween === 'function' && ledger ? book.owedBetween(p.id, payee.id, ledger) : 0;
  const heldByOrigin = new Map();
  for (const g of guarantees) if ((g.currently_covered_for_you ?? 0) > 0) {
    const oid = g.origin_deal_id ?? g.guarantee_id;
    const lotFace = ledger && g.origin_deal_id && pilot.s.origin_lots?.[g.origin_deal_id]
      ? Math.max(0, pilot.s.origin_lots[g.origin_deal_id].face - (typeof book?.claimedOnDeal === 'function' ? book.claimedOnDeal(g.origin_deal_id) : 0))
      : Infinity;
    heldByOrigin.set(oid, Math.min(lotFace, (heldByOrigin.get(oid) ?? 0) + g.currently_covered_for_you));
  }
  const rawHeldCovered = [...heldByOrigin.values()].reduce((a, n) => a + n, 0);
  const heldCovered = ledger ? Math.min(rawHeldCovered, youHold) : rawHeldCovered;
  let otherCreditorInfo = null, heldUnbackedInfo = null;
  if (!gs.length && allOnIssuer.length) {
    const otherRemaining = sum(allOnIssuer, g => remainingOf(pilot, g));
    let otherCoveredNow = 0;
    if (ledger && book) {
      const byCred = new Map(), byOrigin = new Map();
      for (const g of allOnIssuer) {
        const cov = book.currentlyCoveredDebt(g, ledger);
        if (!(cov > 0)) continue;
        if (book.isPortable(g)) {
          const oid = g.terms.origin_deal_id;
          const lotFace = pilot.s.origin_lots?.[oid]
            ? Math.max(0, pilot.s.origin_lots[oid].face - (typeof book.claimedOnDeal === 'function' ? book.claimedOnDeal(oid) : 0))
            : Infinity;
          byOrigin.set(oid, Math.min(lotFace, (byOrigin.get(oid) ?? 0) + cov));
        } else {
          const debtAmt = book.owedBetween(p.id, g.creditor, ledger);
          byCred.set(g.creditor, Math.min(debtAmt, (byCred.get(g.creditor) ?? 0) + cov));
        }
      }
      const pKeys = pilot.keysOf(p), payeeKeys = pilot.keysOf(payee);
      const otherDebtTotal = ledger.filter(l => pKeys.has(l.issuer_pubkey) && !payeeKeys.has(l.recipient_pubkey)).reduce((a, l) => a + l.outstanding, 0);
      otherCoveredNow = Math.min(otherDebtTotal, [...byCred.values(), ...byOrigin.values()].reduce((a, n) => a + n, 0));
    }
    const portableOthers = allOnIssuer.filter(g => book.isPortable(g)).length;
    const creditorOnlyOthers = allOnIssuer.length - portableOthers;
    const countWords = allOnIssuer.length === 1 ? '1 active guarantee' : `${allOnIssuer.length} active guarantees`;
    const note = youHold > 0
      ? `No guarantee covers you on ${p.handle} (you hold ${amt(youHold)} of ${p.handle}'s notes with 0 guarantee cover): ${countWords} on ${p.handle} (${amt(otherRemaining)} cap left, currently covering ${amt(otherCoveredNow)}) ${portableOthers ? 'do not cover your units' : 'name other creditors only and did not follow the transfer to you'}.`
      : `No guarantee covers ${deal ? 'this deal' : 'a new deal'} for you: ${countWords} on ${p.handle} (${amt(otherRemaining)} cap left${ledger ? `, currently covering ${amt(otherCoveredNow)}` : ''}) ${portableOthers && !creditorOnlyOthers ? 'cover current holders of specific origin-deal notes, not you' : !portableOthers ? 'name other creditors only (scope: creditor) and do not cover you or follow note transfers' : 'cover other creditors or origin-deal holders, not you'}.`;
    otherCreditorInfo = {
      active: allOnIssuer.length, creditor_bound: creditorOnlyOthers, portable: portableOthers,
      remaining_cap: otherRemaining, currently_covered_debt: otherCoveredNow, covers_you: false, note,
    };
  } else if (!gs.length && youHold > 0) {
    heldUnbackedInfo = {
      held: youHold, covered_for_you: 0,
      note: `No guarantee covers you on ${p.handle}: you hold ${amt(youHold)} of ${p.handle}'s notes with 0 active guarantee cover.`,
    };
  }
  const covered = sum(guarantees, g => g.for_this_deal), floatingCovered = sum(gs, g => (floating(g) ? shares.get(g.id) ?? 0 : 0));
  const shared = pair?.total > 0 && floatingCovered > 0
    ? {shared_with_existing_debt: pair.total, net_after_existing_debt: covered - Math.min(pair.total, floatingCovered)} : null;
  const cover = {
    covered,
    for_other_deals: sum(others, otherCapOf),
    ...(heldCovered > 0 ? {for_held_notes: heldCovered} : {}),
    ...(shared ?? {}),
    guarantees,
    ...(otherCreditorInfo ? {other_creditor_guarantees: otherCreditorInfo} : {}),
    ...(heldUnbackedInfo ? {your_held_notes: heldUnbackedInfo} : {}),
  };
  const left = g => otherCapOf(g) > 0;                       // the reasons speak of guarantees with something left
  return {cover, reasons: coverWords(cover, {deal, payerHandle: p.handle, heldCovered,
    extraNote: otherCreditorInfo?.note ?? heldUnbackedInfo?.note ?? null,
    by: [...byName, ...(hidden ? [hidden === 1 ? 'a backer not named here' : `${hidden} backers not named here`] : [])],
    shared: shared ? {floating: floatingCovered, ...pair} : null,
    others: others.filter(left).length, soon: {count: tooSoon.filter(left).length, amount: sum(tooSoon, g => remainingOf(pilot, g)), until: debtFrom}})};
}
// The cover in plain words, for the payee (fix inbox #75): what backs the step for it and by whom (covered), what backs
// only other deals (for_other_deals: a guarantee that names deals never backs a new one), and what ends too soon to count.
// Fix inbox #87: they are among the reasons of the payee's own side (payee_side), not the step's. valun 0.7.0 and 0.7.1
// add "backed for you up to <covered>" to an accept or ask_owner themselves, after the step's reasons; with this text
// there too, their summary said it twice.
// Fix inbox #95: when a floating cap that counts here also backs debt the pair has already (`shared`: the floating part
// of covered and pairDebtOf's figures), the first sentence names that shared cap, the debt it also backs, and what of
// covered is left beyond that debt (net_after_existing_debt).
function coverWords({covered, for_other_deals: other, net_after_existing_debt: net}, {deal, payerHandle, heldCovered = 0, extraNote = null, by, shared = null, others, soon}) {
  const what = deal ? 'this deal' : 'a new deal', one = (n, a, b) => (n === 1 ? a : b);
  const parts = shared ? [...(shared.on_tracker > 0 ? [`${amt(shared.on_tracker)} in its notes to you that no call has claimed`] : []),
    ...(shared.agreed_unpaid > 0 ? [`${amt(shared.agreed_unpaid)} in agreed deals not paid yet`] : [])].join(', ') : '';
  const sharedWords = shared ? `; ${shared.floating === covered ? 'that cap is shared' : `${amt(shared.floating)} of it is a shared floating cap`}: it also backs the ${amt(shared.total)} ${payerHandle} already owes you or has agreed to pay you (${parts}), so ${amt(net)} of ${shared.floating === covered ? 'it' : `the ${amt(covered)}`} is left beyond that debt` : '';
  const head = covered > 0 ? `Guaranteed for you up to ${amt(covered)} by ${listed(by)}${sharedWords}${other ? `; another ${amt(other)} covers only ${deal ? 'other deals' : 'particular deals, not a new one'}` : ''}.`
    : heldCovered > 0 ? `No guarantee covers ${what} for you: portable deal cover guarantees ${amt(heldCovered)} of ${payerHandle}'s notes you already hold, not ${deal ? 'other deals' : 'a new one'}.`
      : other > 0 ? `No guarantee covers ${what} for you: ${one(others, 'a guarantee', 'guarantees')} with ${amt(other)} left ${one(others, 'covers', 'cover')} only ${deal ? 'other' : 'particular'} deals.`
        : extraNote ? extraNote
          : soon.count ? `No guarantee covers ${what} for you.` : null;
  return [...(head ? [head] : []), ...(soon.count ? [`${one(soon.count, 'A guarantee', 'Guarantees')} with ${amt(soon.amount)} left ${one(soon.count, 'ends', 'end')} too soon to count: one counts for a deal only if it can still be called an hour after the deal's deliver_by (${iso(soon.until)}).`] : [])];
}

// Fix inbox #60: the deal a payee is deciding on. `deal` (deal=vd_...) names a deal the payee can see, between this payer
// and this payee, still in its offer phase (STATUS_CLASS offer_phase: open, waiting for its proposer's owner, or accepted
// and waiting for an owner), at exactly `amount` (its current version's price): the check then leaves that deal out of
// the payer's outstanding and adds `amount`, as accepting it does (Pilot.proposerStillAuthorized, excludeDealId), so an
// offer already counted is not counted twice. A deal that ended, or that is agreed already (it binds: there is nothing
// left to accept), is 409 wrong_state. Answered only to the payee itself (the route checks its token): the deal is the
// payee's business, like its cover.
export function dealUnderReview(pilot, raw, {payer, payee, amount}) {
  if (typeof raw !== 'string' || !DEAL_RE.test(raw)) throw new PilotError('invalid_field', 'deal must be a deal id (vd_ and 16 hex digits): the offer you are deciding on');
  const d = pilot.partyDeal(raw, payee);
  if (d.payer !== payer.id || d.payee !== payee.id) throw new PilotError('invalid_field', `deal ${d.id} is not one where ${payer.handle} pays ${payee.handle}`);
  pilot.sweep(d);
  const cls = statusClass(d.status);
  if (cls?.terminal) throw new PilotError('wrong_state', `deal ${d.id} is ${d.status}: it has ended, so there is nothing to check`, 409);
  if (!cls?.offer_phase) throw new PilotError('wrong_state', `deal ${d.id} is ${d.status}: it is agreed already and binds both of you, so there is no offer left to check`, 409);
  const price = pilot.current(d).terms.price.amount;
  if (price !== amount) throw new PilotError('invalid_field', `amount must be the price of deal ${d.id} as it stands, ${price} (${pilot.unit})`);
  return d;
}

// Fix inbox #60: for the payee's own check without `deal`, the payer's open offers to it that are already counted in the
// payer's outstanding (reserved: the current version is the payer's), so a payee checking an offer it received knows to
// name it with deal=. Newest first.
export function countedOffers(pilot, p, payee) {
  return Object.values(pilot.s.deals).filter(d => d.payer === p.id && d.payee === payee.id && pilot.visibleTo(d, payee)).map(d => pilot.sweep(d))
    .filter(d => statusClass(d.status)?.reserved && pilot.current(d).by === p.id && !isRollover(pilot.current(d).terms))   // #265: not counted
    .sort((a, b) => Date.parse(pilot.current(b).created_at ?? 0) - Date.parse(pilot.current(a).created_at ?? 0))
    .map(d => ({deal_id: d.id, amount: pilot.current(d).terms.price.amount}));
}

// A refusal's message without its limit-set label ("mandate: ", "limit recorded by the owner (PUT /limits): "), ending in
// a full stop.
const unlabelled = m => { const t = String(m).replace(/^[^:]*: /, ''); return `${t}${/[.!?]$/.test(t) ? '' : '.'}`; };

// Whether X's own agent acts at the step the check answers: a new deal is proposed by one side's agent and accepted by the
// other's; the offer under review (deal=) is accepted by the side whose version is not the current one (once its
// proposer's owner approves it, when it waits for that owner); an acceptance waiting for an owner moves only by owners'
// decisions, and an owner's request renews nothing (Pilot.authenticate).
const actsAtStep = (pilot, deal, X) => !deal || (deal.status !== 'accepted_awaiting_owner' && pilot.current(deal).by !== X.id);
// X as the step finds it (Pilot.renewedView when its own agent acts there; X itself otherwise).
const atStep = (pilot, deal, X) => (actsAtStep(pilot, deal, X) ? pilot.renewedView(X) : X);
// Whether X's mandate, as the server enforces it (Pilot.effectiveLimits), has ended: its expires_at is past.
const mandateEnded = (pilot, X) => { const t = pilot.effectiveLimits(X).expires_at; return !!t && Date.parse(t) < pilot.now(); };
// Whether the next request of X's own agent renews X's ended mandate (Pilot.renewedView: a self-serve participant on the
// open network whose owner did not set the mandate's expiry earlier than the sandbox end). Its owner cannot renew it: a
// self-serve mandate ends at the sandbox end at the latest.
const renewsOnRequest = (pilot, X) => { const v = pilot.renewedView(X); return v !== X && !mandateEnded(pilot, v); };

// The payer's room under max_issue_outstanding at the step, in figures the payee may see. `outstanding`:
// Pilot.issueExposure with the payee as the step finds it (`views`: what a sandbox agent owes a dormant payee counts once
// the payee's own agent acts, as the server then counts it) and nothing left out, so it counts all the card counts, a
// counter-offer of the payer's own that only the payer sees included; `woken`: what the payee's renewal adds to the card's
// outstanding. For the deal under review (fix inbox #60): `without_deal`, the room with the deal left out, leaves out
// only what the card counts of it for the payer (its price, when the deal is committed or is the payer's own offer), and
// `left_with_deal` is the room once the deal counts, once. Neither comes from excludeDealId, which leaves out the payer's
// private counter-offer on the deal too: next to room_left, that would give the counter's price away.
function stepRoom(pilot, p, ledger, {card, deal, amount, views}) {
  const cap = card.mandate.outstanding_cap, outstanding = pilot.issueExposure(p, ledger, {views}).total;
  const room = {outstanding, room_left: Math.max(0, cap - outstanding), woken: outstanding - card.room.outstanding};
  if (!deal) return room;
  const cls = statusClass(deal.status), counted = !!cls?.committed || (!!cls?.reserved && pilot.current(deal).by === p.id);
  const adds = isRollover(pilot.current(deal).terms) ? 0 : amount;         // a rollover adds nothing (#265)
  const without = outstanding - (counted ? adds : 0);
  return {...room, without_deal: Math.max(0, cap - without), left_with_deal: Math.max(0, cap - without - adds)};
}

// The refusal in plain words, for the rule checkMandate named (its message otherwise, without the limit-set label).
// `room`: stepRoom's.
function declineReason(pilot, e, {p, payee, amount, mandate, room, deal = null}) {
  const list = pilot.effectiveLimits(p).counterparties;
  switch (e.extra?.rule) {
    case 'no_agent': return 'It has no active agent key: it cannot commit to anything until its owner connects an agent.';
    case 'payee_no_key': return `${payee.handle} has no active agent key: no deal can name it until its owner connects an agent.`;
    case 'network_limit': return `Over the network's limit: a deal is at most ${amt(PRICE_CAP)}, less than ${amt(amount)}.`;
    case 'too_many_open_offers': return `It is a self-serve agent with as many offers of its own open as it may have at once (${OPEN_NETWORK_MAX_OPEN_OFFERS}): it cannot propose a new deal until one of them is answered, withdrawn or expires. It may still accept an offer you make it (path=payee_proposes).`;
    // Checked as it is only where its agent does not act at the step (atStep); a self-serve mandate its agent's next
    // request renews is not one its owner can renew.
    case 'expires_at': return renewsOnRequest(pilot, p)
      ? `Its mandate ended at ${mandate.expires_at} with its sandbox time: it is a self-serve agent, and the next request its agent sends renews both; until then it cannot commit to anything.`
      : `Its owner's mandate ended at ${mandate.expires_at}: it cannot commit to anything until its owner renews it.`;
    case 'counterparties': return list !== 'any' && !(list || []).includes(payee.id)
      ? `Its owner has not listed ${payee.handle} among the agents it may deal with.`
      : `It is a self-serve sandbox agent: on this server it may deal only with the sandbox agents, not ${payee.handle}.`;
    case 'may_issue_credit': return 'Its owner has not allowed it to pay with notes.';
    // A rollover refused because the owner reviews deliveries (#265): that setting is private, so no reason is given.
    case 'review_deliveries': return 'It cannot agree to this rollover as things stand.';
    // A bilateral discharge refused because the owner allows no set-offs (QUEUE 350): private too.
    case 'auto_clear': return 'It cannot agree to this discharge as things stand.';
    case 'max_issue_per_deal': return `Over its limit per deal: ${amt(amount)} is more than the ${amt(mandate.per_deal)} a deal its owner allows.`;
    case 'max_issue_outstanding': return room.without_deal != null
      ? `Over its budget: leaving this deal out it has ${amt(room.without_deal)} of ${amt(mandate.outstanding_cap)} left, less than ${amt(amount)}.`
      : `Over its budget: it has ${amt(room.room_left)} of ${amt(mandate.outstanding_cap)} left, less than ${amt(amount)}.`;
    // The shield (lib/pilot/shield.mjs, fix inbox #89). Its figures stay out of the words: what the payer owes one payee
    // counts its own open offers and counter-offers to it, one only it sees among them, and its recent deals are its own.
    case 'only_own_proposals': return deal?.status === 'accepted_awaiting_owner' && deal.acceptance?.by === p.id
      ? `Its owner lets it commit to pay only on terms it proposed itself (only_own_proposals): its acceptance of terms ${payee.handle} proposed, waiting for an owner, cannot take effect.`
      : `Its owner lets it commit to pay only on terms it proposed itself (only_own_proposals): it cannot accept terms ${payee.handle} proposed, but it may propose the deal itself.`;
    case 'max_issue_per_counterparty': return `Over its limit for one payee: its owner lets it owe any one payee at most ${amt(shieldValue(pilot.effectiveLimits(p), 'max_issue_per_counterparty'))} (its notes that payee holds, agreed deals not paid yet and its open offers to it), and this deal would take what it owes ${payee.handle} above that.`;
    case 'max_deals_per_hour': { const n = shieldValue(pilot.effectiveLimits(p), 'max_deals_per_hour');
      return `Over its pace limit: its owner lets it commit to pay on at most ${n} deal${n === 1 ? '' : 's'} in any hour, and it has done so on that many in the last hour.`; }
    default: {
      const t = unlabelled(e.message);
      return `${t.charAt(0).toUpperCase()}${t.slice(1)}`;
    }
  }
}

// Whether X's owner (X the payer or the payee of deal d, which is in its offer phase) must still decide before d binds, as
// Pilot.accept, settleAcceptance and decideApproval hold it; `chk` is X's mandate check now (its needsOwner: the price is
// above X's approve_above):
//   open                     X would accept it: needsOwner (the acceptance waits for X's owner). X made the offer:
//                            Pilot.proposerMustConfirm (an offer X's owner approved is not held again);
//   proposed_awaiting_owner  X made it: its owner approves the offer first. X would accept it once offered: needsOwner;
//   accepted_awaiting_owner  X accepted it: its owner's approval of the acceptance is pending. X made the offer: the
//                            confirmation its owner was asked for is pending, or (none asked yet) proposerMustConfirm, as
//                            settleAcceptance asks for it once the acceptor's owner approves.
function ownerDecides(pilot, d, X, chk) {
  const v = pilot.current(d), acc = d.acceptance, own = v.by === X.id;
  if (d.status === 'proposed_awaiting_owner') return own || !!chk.needsOwner;
  if (d.status === 'accepted_awaiting_owner') {
    if (acc?.by === X.id) return !!acc.approval_id && !acc.owner_approval;
    return acc?.proposer_approval_id ? !v.owner_approval : pilot.proposerMustConfirm(v, chk);
  }
  return own ? pilot.proposerMustConfirm(v, chk) : !!chk.needsOwner;
}

// What the step waits for from X's owner, or why it does not wait though X's approve_above would hold it, in plain words
// ([] when there is nothing to say). X is the payer (`you` false: "its owner") or the payee asking (`you`: "your owner");
// `waits` is what ownerDecides (a deal under review) or needsOwner (a new deal) says; `proposing`: a new deal X proposes.
function ownerWords(pilot, X, {deal, chk, waits, you = false, proposing = false}) {
  const a = X.mandate.approve_above ?? 0, Owner = you ? 'Your owner' : 'Its owner', owner = you ? 'your owner' : 'the owner';
  const above = a > 0 ? `approves each commitment above ${amt(a)}` : 'approves every commitment itself';
  // The shield's approve_new_counterparty (lib/pilot/shield.mjs) holds this one too, or alone (checkMandate's holds).
  const fresh = !!chk?.holds?.includes('new_counterparty'), aboveToo = !!chk?.holds?.includes('approve_above');
  const toNew = 'each commitment to pay a payee it has not paid yet (approve_new_counterparty)';
  const rule = !fresh ? `${Owner} ${above}` : aboveToo ? `${Owner} ${above}, and ${toNew}` : `${Owner} approves ${toNew}`;
  const binds = `${you ? `your ${proposing ? 'offer' : 'acceptance'}` : 'this one'} waits for ${owner} before it ${you && proposing ? 'is made' : 'binds'}`;
  if (!deal) return waits ? [`${rule}: ${binds}.`] : [];
  const v = pilot.current(deal), acc = deal.acceptance, own = v.by === X.id, offer = you ? 'your offer' : 'this offer';
  const accepted = deal.status === 'accepted_awaiting_owner' && acc?.by === X.id, acceptance = you ? 'your acceptance' : 'its acceptance';
  if (!waits) return !chk?.needsOwner ? [] : own && v.owner_approval ? [`${Owner} approved ${offer} already: nothing waits for ${owner}.`]
    : accepted && acc.owner_approval ? [`${Owner} approved ${acceptance} already: nothing waits for ${owner}.`] : [];
  if (accepted) return [`${acceptance.charAt(0).toUpperCase()}${acceptance.slice(1)} waits for ${owner}'s approval: the deal binds once ${owner} approves.`];
  if (!own) return [`${rule}: ${binds}.`];
  if (deal.status === 'proposed_awaiting_owner') return [`${you ? 'Your' : 'Its'} offer waits for ${owner}'s approval before it is made.`];
  if (acc?.proposer_approval_id) return [`${Owner} is still to confirm ${offer}: the deal binds once ${owner} approves.`];
  return [`${rule}, and has not approved ${offer}: it waits for ${owner} before it binds.`];
}

// For the payee's own check of a new deal without deliver_by: the earliest end among the guarantees its coverage rule
// counts that a deal's deliver_by could leave out (a guarantee counts only if it can still be called an hour after the
// deal's deliver_by, guarantees.mjs backingFor), or null when the answer cannot depend on deliver_by.
function deliverByMatters(pilot, p, payee) {
  if (!(pilot.effectiveLimits(payee).min_payer_coverage_pct > 0)) return null;
  const ends = activeBacking(pilot, p, payee.id).filter(g => pilot.guarantees.backsDeal(g, null) && remainingOf(pilot, g) > 0)
    .map(g => Date.parse(g.terms.expires_at)).filter(t => t < pilot.now() + MAX_DELIVERY_MS + HOUR);
  return ends.length ? Math.min(...ends) : null;
}

// The payee's own limits on the step the check answers (payee_side), for the payee itself only (its token): never
// cached, never shown to anyone else. Pilot.checkMandate as the payee, as the server runs it at that step:
//   - a new deal: for a deal delivered by `deliverBy` (debtFrom: a guarantee counts only if it can still be called an hour
//     after it; without deliverBy every active guarantee counts, as `cover` shows them, and a reason says when that could
//     differ); with path payee_proposes the open-offer limit on the payee's own offers comes first (too_many_open_offers),
//     as when it proposes. ask_owner: its needsOwner holds the payee's offer or acceptance for its owner;
//   - the deal under review: with the deal left out (excludeDealId) and its id and deliver_by (dealId, debtFrom), as
//     accepting it and every owner's decision re-check it; a counter-offer of the payee's own still waiting for its owner
//     refuses its acceptance first (counter_pending, Pilot.accept: until the payee withdraws it or its owner rejects it;
//     approved, it replaces the offer, which can then never be accepted). ask_owner: ownerDecides.
// The payee as the step finds it (atStep): renewed where its own agent acts (it accepts or proposes), as it is where only
// owners decide or the payer's agent acts on the payee's own offer.
// The payee's coverage rule (min_payer_coverage_pct) counts the payer's reserve, its claims at what they are grounded on
// and each backer at its grounded worth (Pilot.groundedFor, fix inbox #20), never the face value the card and `cover`
// show. A payee with no active agent key: decline, rule no_agent. {verdict, rule, reasons}, as for the payer.
// `cover`: the cover's reasons (coverFor), the payee's own, given after its side's verdict and before what its owner does
// and the deliver_by hint (fix inbox #87). Its verdict and rule need nothing of the payer's card; its words show the
// payer's figures, so for a payer whose card is not published checkPayer gives only the verdict and rule
// (unpublishedSide).
async function payeeSideOf(pilot, p, payee, amount, {ledger, deal, step, deliverBy, cover = []}) {
  const side = (verdict, rule, reasons) => ({verdict, rule, reasons});
  if (payee.status !== 'active' || !payee.pubkey) return side('decline', 'no_agent', ['You have no active agent key: you cannot accept or offer anything until your owner connects an agent.', ...cover]);
  if (deal?.status === 'open' && pilot.current(deal).by === p.id && deal.pending_counter?.by === payee.id)
    return side('decline', 'counter_pending', ['Your own counter-offer on this deal waits for your owner: you cannot accept this offer while it does. Withdraw it, or wait for your owner to reject it; if your owner approves it, your counter-offer replaces this offer.', ...cover]);
  if (step === 'payee_proposes' && pilot.atOpenOfferLimit(payee))
    return side('decline', 'too_many_open_offers', [`You are a self-serve agent with as many offers of your own open as you may have at once (${OPEN_NETWORK_MAX_OPEN_OFFERS}): you cannot propose a new deal until one of them is answered, withdrawn or expires.`, ...cover]);
  const ends = !deal && deliverBy === null ? deliverByMatters(pilot, p, payee) : null;
  const hint = ends === null ? [] : [`A guarantee counts here only if it can still be called an hour after the deal's deliver_by, and one this counts ends ${iso(ends)}: give deliver_by= (the deal's) for the exact answer, or check the offer with deal= once you have it.`];
  const Q = atStep(pilot, deal, payee), until = pilot.effectiveLimits(payee).expires_at;
  let chk;
  try {
    chk = await pilot.checkMandate(Q, 'payee', p.id, amount, {ledger,
      ...(deal ? {excludeDealId: deal.id, dealId: deal.id, debtFrom: Date.parse(pilot.current(deal).terms.deliver_by), rollover: isRollover(pilot.current(deal).terms), discharge: isDischarge(pilot.current(deal).terms)} : deliverBy !== null ? {debtFrom: deliverBy} : {})});
  } catch (e) {
    if (e?.code !== 'mandate_exceeded') throw e;
    // An ended self-serve mandate where the payee's agent does not act at the step: its next request renews it.
    if (e.extra?.rule === 'expires_at' && renewsOnRequest(pilot, payee))
      return side('decline', 'expires_at', [`Your own limits refuse it (expires_at): your mandate ended at ${until} with your sandbox time, and your agent does not act at this step. You are a self-serve agent: any request your agent sends renews both (a check sent with your agent's token does too).`, ...cover, ...hint]);
    return side('decline', e.extra?.rule ?? null, [`Your own limits refuse it (${e.extra?.rule}): ${unlabelled(e.message)}`, ...cover, ...hint]);
  }
  const waits = deal ? ownerDecides(pilot, deal, payee, chk) : !!chk.needsOwner;
  const cov = chk.checks.find(c => c.rule === 'min_payer_coverage_pct');
  return side(waits ? 'ask_owner' : 'accept', waits ? 'approve_above' : null, ['Your own limits allow it.',
    ...(Q !== payee && mandateEnded(pilot, payee) ? [`Your mandate ended at ${until} with your sandbox time, and your agent's own request at this step renews both.`] : []),
    ...(cov ? [`${p.handle}'s notes to you would be covered ${cov.coverage_pct}%, and your owner requires ${cov.limit}%${pilot.circulating ? ' (its claims and each backer counted at their grounded worth)' : ''}.`] : []),
    ...cover, ...ownerWords(pilot, payee, {deal, chk, waits, you: true, proposing: step === 'payee_proposes'}), ...hint]);
}

// The refusals of the deal's terms (Pilot.validateTerms: no terms name a party without an active agent key, nor a price
// above the network's limit). They come before either side's mandate: no deal can be made at all.
const TERMS_RULES = new Set(['no_agent', 'payee_no_key', 'network_limit']);
// Fix inbox #87: what an answer without the payee's own side says of it (the public answer, and one for another payee).
export const PAYEE_NOT_CHECKED = "The payee's own limits were not checked: the server enforces them too, and only a check sent with the payee's own token (agent or owner) answers for them (payee_side).";
// Fix inbox #87: why the payer's side is not checked, for the payee's own check of a payer whose owner has not published
// its card.
export const PAYER_NOT_PUBLISHED = 'Its owner has not published its budget card, so its own limits cannot be checked here (the server still enforces them): decide from its public record, or ask your owner.';
// The answer's cover when it is not shown: null is "not shown", never 0.
const coverNotShown = () => ({covered: null, for_other_deals: null, guarantees: []});
// Fix inbox #87 (review): the payee's own side of the step for a payer whose owner has not published its card: its
// verdict and rule, in words that give no figure. The payer chose not to publish its room, and what the payee's own limits
// count of it (its committed deals, the coverage they leave it, payer_committed and the like) would show it; so would
// the cover and the record beside them, which the answer leaves out too. The refusals that read nothing of the payer (no
// active agent key, the payee's own counter-offer, its open-offer limit) keep their words; the coverage bar named is the
// payee's own owner's. A payee still learns, as by proposing, whether the payer's figures pass its bar at this amount.
const READS_NO_PAYER = new Set(['no_agent', 'counter_pending', 'too_many_open_offers']);
function unpublishedSide(pilot, payee, {verdict, rule, reasons}) {
  const words = verdict === 'accept' ? 'Your own limits allow it.'
    : verdict === 'ask_owner' ? 'Your own limits allow it once your owner approves.'
      : READS_NO_PAYER.has(rule) ? reasons[0]
        : rule === 'min_payer_coverage_pct' ? `Your owner's coverage bar (min_payer_coverage_pct, ${pilot.effectiveLimits(payee).min_payer_coverage_pct}%) refuses this payer's note for this amount; it has published no budget card, so its own figures are not shown.`
          : `Your own limits refuse it (${rule}); this payer has published no budget card, so the check shows no figures.`;
  return {verdict, rule, reasons: [words]};
}

// The payer's side of the step (payer_side): would the payer's agent be allowed to commit `amount` to `payee` now?
// Pilot.checkMandate as the payer, a dry run over the same tracker read as the card's numbers (`card`), at the step the
// server would decide it:
//   decline    the step is refused: `rule` is checkMandate's rule (mandate_exceeded), or one of the refusals that come
//              before the mandate, in the order the server gives them: the payer has no active agent key (no_agent: it
//              cannot sign anything), the payee has none (payee_no_key: no terms can name it, Pilot.validateTerms), the
//              amount is above the network's PRICE_CAP (network_limit), and, when the payer proposes, a self-serve payer
//              on the open network already has as many offers of its own open as it may (too_many_open_offers,
//              Pilot.atOpenOfferLimit);
//   ask_owner  it passes, and the commitment waits for the payer's owner before it binds; `rule` is approve_above;
//   accept     it passes and nothing waits for the payer's owner; `rule` is null.
// The step (`step`: payer_proposes, payee_proposes, or deal):
//   - a new deal (no `deal`), as `path` says: payer_proposes (the default: Pilot.propose by the payer, ask_owner when its
//     needsOwner holds the offer for its owner) or payee_proposes (the payee proposes and the payer accepts, Pilot.accept:
//     the open-offer limit does not apply, ask_owner when its needsOwner holds the acceptance);
//   - fix inbox #60: the deal under review (`deal`, as dealUnderReview returns it, only when the payee itself asks):
//     accepting it, or the owners' decisions its acceptance waits for, as Pilot.accept and Pilot.decideApproval re-check
//     it: checkMandate with the deal left out of the payer's outstanding (excludeDealId) and `amount` added, and
//     ask_owner only when the payer's owner still has to decide (ownerDecides: an offer its owner approved is not held
//     again). The answer names it (deal_id); room_left stays the card's. A counter-offer of the payer's own on the deal,
//     waiting for its owner, is the payer's alone (Pilot.view): the verdict is for the deal once it is withdrawn or
//     rejected, as it must be before the payer can accept, and the figures in the reasons count it as the card does
//     (stepRoom), so they show nothing the card does not. One bit is left: an accept whose figures say the deal does not
//     fit tells the payee that such a counter-offer stands.
// Each side as the step finds it (atStep): the payer renewed where its own agent acts (it proposes, or accepts), the
// payee likewise, and the payer's outstanding counts what it owes the payee as the payee's renewal leaves it (views).
// Returns the side ({verdict, rule, reasons}), the payer as the step finds it (P) and the room (stepRoom), for stepOrder.
// valun-mandate/1 (fix inbox #54): a payer with a recorded mandate is checked against it too, after its owner mandate,
// by the mandate book's own dry run (mandate-pilot.mjs checkStep: the same rules the step meets, the offer's life the
// longest its mandate allows, the deal's category from `category`), so the check refuses what enforcement refuses.
async function payerSideOf(pilot, p, payee, amount, {ledger, card, deal, step, category = null, deliverBy = null}) {
  const {mandate} = card;
  const P = atStep(pilot, deal, p), views = new Map([[payee.id, atStep(pilot, deal, payee)]]);
  const room = stepRoom(pilot, p, ledger, {card, deal, amount, views});
  let refusal = null, chk = null;
  const refuse = rule => new PilotError('mandate_exceeded', rule, 403, {rule});
  if (p.status !== 'active' || !p.pubkey) refusal = refuse('no_agent');
  else if (payee.status !== 'active' || !payee.pubkey) refusal = refuse('payee_no_key');
  else if (amount > PRICE_CAP) refusal = refuse('network_limit');
  else if (step === 'payer_proposes' && pilot.atOpenOfferLimit(p)) refusal = refuse('too_many_open_offers');
  else {
    // The step, for the shield's rules (fix inbox #89): whose terms the payer commits to (its own when it proposes; the
    // payee's when it accepts the payee's proposal; the current version's for the deal under review), and whether its
    // own agent acts there (actsAtStep), as the action that decides it passes them.
    const proposer = deal ? pilot.current(deal).by : step === 'payee_proposes' ? payee.id : p.id;
    try { chk = await pilot.checkMandate(P, 'payer', payee.id, amount, {ledger, views, proposer, agentActs: actsAtStep(pilot, deal, p),
      ...(deal ? {excludeDealId: deal.id, rollover: isRollover(pilot.current(deal).terms), discharge: isDischarge(pilot.current(deal).terms)} : {})}); }
    catch (e) { if (e?.code !== 'mandate_exceeded') throw e; refusal = e; }
    if (!refusal && pilot.mandates) {
      const r = await mandateCheckStep(pilot, p, {payee, amount, proposer, deal, category, deliverBy});
      if (r?.verdict === 'refused') refusal = new PilotError(r.code, r.message, 403, {...r.extra, rule: r.rule ?? r.extra?.rule ?? r.code, source: 'valun-mandate/1'});
    }
  }
  const needsOwner = !refusal && (deal ? ownerDecides(pilot, deal, p, chk) : !!chk.needsOwner);
  // What the payee's renewal at the step adds to the card's outstanding, when the room is what decides.
  const woken = room.woken > 0 && (!refusal || refusal.extra?.rule === 'max_issue_outstanding')
    ? [`What it owes ${payee.handle} on the tracker (${amt(room.woken)}) counts here, though its card leaves it out: ${payee.handle}'s sandbox time has ended (what a sandbox agent owes a participant whose time has ended does not count against its limit), and ${payee.handle}'s own agent acts at this step, which renews it.`] : [];
  const reasons = refusal ? [declineReason(pilot, refusal, {p, payee, amount, mandate, room, deal}), ...woken] : [
    deal && isRollover(pilot.current(deal).terms) ? `Within its budget: up to ${amt(mandate.per_deal)} a deal; deal ${deal.id} is a rollover, which adds no debt, and ${amt(room.left_with_deal)} of ${amt(mandate.outstanding_cap)} is left with it.`
      : deal ? `Within its budget: up to ${amt(mandate.per_deal)} a deal; deal ${deal.id} is counted once, and ${amt(room.left_with_deal)} of ${amt(mandate.outstanding_cap)} is left with it.`
      : `Within its budget: up to ${amt(mandate.per_deal)} a deal, ${amt(room.room_left)} of ${amt(mandate.outstanding_cap)} left.`,
    ...woken,
    ...(P !== p && mandateEnded(pilot, p) ? [`Its mandate ended at ${mandate.expires_at} with its sandbox time: it is a self-serve agent, and its agent's own request at this step renews both.`] : []),
    ...ownerWords(pilot, p, {deal, chk, waits: needsOwner})];
  const verdict = refusal ? 'decline' : needsOwner ? 'ask_owner' : 'accept';
  const refusedBy = ['review_deliveries', 'auto_clear'].includes(refusal?.extra?.rule) ? null : refusal?.extra?.rule ?? null;      // private (#265, QUEUE 350)
  return {side: {verdict, rule: refusal ? refusedBy : needsOwner ? 'approve_above' : null, reasons}, P, room};
}

// Fix inbox #87: the order in which the step checks the two sides, so the step's refusal is the first one it meets:
//   - a new deal the payer proposes: the payer at its proposal (Pilot.propose), then the payee at its acceptance, then
//     the payer again (Pilot.accept re-checks the proposer, proposerStillAuthorized). `late`: the payer's refusal comes
//     only at that re-check (what it owes a dormant payee counts once the payee's agent acts), so the payee's comes first;
//   - a new deal the payee proposes: the payee, then the payer;
//   - the offer under review: an open offer is accepted by the side whose version is not the current one, which is
//     checked first, then the proposer is re-checked; an offer waiting for its proposer's owner (only the payee sees one:
//     its own) is the proposer's first, then the other side accepts it; an acceptance waiting for owners is decided by
//     the acceptor's owner first while its approval is pending, else by the proposer's (its confirmation), and
//     Pilot.decideApproval checks its own side before the other.
function stepOrder(pilot, deal, p, step, {late = false} = {}) {
  if (!deal) return step === 'payee_proposes' || late ? ['payee', 'payer'] : ['payer', 'payee'];
  const v = pilot.current(deal), acc = deal.acceptance, sideOf = id => (id === p.id ? 'payer' : 'payee');
  const first = deal.status === 'open' ? (v.by === p.id ? 'payee' : 'payer')
    : deal.status === 'accepted_awaiting_owner' && acc?.approval_id && !acc.owner_approval ? sideOf(acc.by) : sideOf(v.by);
  return first === 'payer' ? ['payer', 'payee'] : ['payee', 'payer'];
}

// Fix inbox #87: the step's one verdict from its two sides (P the payer's, Q the payee's), as the server enforces it: it
// goes ahead only when both do. decline when either side declines (`rule`: the first refusal in the step's `order`; a
// refusal of the terms before either side's); else unknown when the payer's side was not checked (its card is not
// published); else ask_owner when an owner on either side decides before it binds (rule approve_above); else accept.
function combined(P, Q, order) {
  if (P.verdict === 'decline' || Q.verdict === 'decline') {
    const first = P.verdict === 'decline' && TERMS_RULES.has(P.rule) ? P : order.map(s => (s === 'payer' ? P : Q)).find(x => x.verdict === 'decline');
    return {verdict: 'decline', rule: first.rule};
  }
  if (P.verdict === 'unknown') return {verdict: 'unknown', rule: null};
  return P.verdict === 'ask_owner' || Q.verdict === 'ask_owner' ? {verdict: 'ask_owner', rule: 'approve_above'} : {verdict: 'accept', rule: null};
}

// Fix inbox #87: the step's verdict in a few words, the first of its reasons: each side's verdict (its side, the payer's;
// your side, the payee's), the one whose verdict is the step's first. Each side's own reasons stay with that side
// (payer_side, payee_side), so a client that shows them too repeats nothing, but for one case: valun 0.7.0 and 0.7.1 add
// the payee side's reasons to a summary when that side is decline or ask_owner, and their own "backed for you up to
// <covered>" to an accept or ask_owner, so when the payee's own owner decides they name the cover twice (0.7.2 drops its
// own).
function bothSides(P, Q, verdict) {
  if (P.verdict === 'decline' && TERMS_RULES.has(P.rule)) return `No deal can be made (${P.rule}): the server refuses its terms before it checks either side's limits.`;
  if (P.verdict === Q.verdict) {
    if (P.verdict === 'accept') return 'Both sides allow it.';
    if (P.verdict === 'ask_owner') return 'Both sides allow it once their owners approve.';
    if (P.verdict === 'decline') return `Both sides refuse it: its side (${P.rule}) and yours (${Q.rule}).`;
  }
  const said = (x, whose) => (x.verdict === 'decline' ? `refuses it (${x.rule})` : x.verdict === 'ask_owner' ? `allows it once ${whose} owner approves`
    : x.verdict === 'unknown' ? 'was not checked' : 'allows it');
  const its = `its side ${said(P, 'its')}`, yours = `your side ${said(Q, 'your')}`, [a, b] = P.verdict === verdict ? [its, yours] : [yours, its];
  return `${a.charAt(0).toUpperCase()}${a.slice(1)}; ${b}.`;
}

// For the payee's own check of a new deal: the payer's open offers to it that its outstanding counts (countedOffers).
const countedWords = counted => (counted.length ? [`Its open ${counted.length === 1 ? 'offer' : 'offers'} to you (${counted.map(o => `${o.deal_id}: ${amt(o.amount)}`).join(', ')}) ${counted.length === 1 ? 'is' : 'are'} already counted in its outstanding: this answer is for a new deal on top. To check an offer you received, ask again with deal=<its id>.`] : []);

// GET /participants/{vp}/check. `amount` and `payee` as parseAmount and findPayee return them; `path` and `deliverBy` as
// parsePath and parseDeliverBy return them (null: not given; `path` is echoed only when given).
// Every answer has the payer's side (payer_side: payerSideOf's {verdict, rule, reasons}). `showCover` only when the
// payee itself asks (its token): the answer then also has its cover, its own side of the step (payee_side: payeeSideOf,
// the cover's reasons among its own), and, without `deal`, the payer's open offers to it that its outstanding already
// counts (counted_offers), so a payee checking one of them can name it. Its verdict is the step's (fix inbox #87), from
// both sides, as the server enforces them (combined, in the step's order, stepOrder):
//   decline    either side declines; `rule` is the first refusal the step meets;
//   ask_owner  neither declines, and an owner on either side decides before it binds (rule approve_above);
//   accept     both sides go ahead (rule null);
//   unknown    the payer's side was not checked (its owner has not published its card), and the payee's side does not
//              decline (rule null).
// Its reasons: both sides in a few words (bothSides), the payer's side's reasons, the counted offers'. A payer whose card
// is not published is answered only to the payee itself (404 card_not_public otherwise), with no figure of the payer's:
// its side is unknown (payer_side null, a reason saying why), mandate, room_left, card_hash and record are null, the
// cover is not shown, there are no counted offers, and payee_side is its verdict and rule in figure-free words
// (unpublishedSide).
// Without `showCover` the answer is the payer's side, the same for everyone: its verdict, rule and reasons, and a reason
// saying the payee's own limits were not checked (PAYEE_NOT_CHECKED). approval_needed: the verdict is ask_owner.
// Wave 12A: the payee's own check, with circulating credit on for it, also says the loop of debts the note it would take
// closes for it (loop_fit, loop-fit.mjs): the payment issuer's note the deal under review names, else the payer's own; a
// rollover or a bilateral discharge brings no note to close one with.
// valun-mandate/1 (fix inbox #54): `category` (category=, a new deal's) is the deal's category for the payer's mandate's
// scope.categories; with a recorded mandate the answer also carries its id and status (mandate_id, mandate_status), and,
// for the payee itself, the owner cover it could bind (owner_cover: cap_total, what is bound and honored, what is left).
export async function checkPayer(pilot, p, {amount, payee, showCover = false, deal = null, path = null, deliverBy = null, category = null}) {
  const started = performance.now();
  if (!showCover) assertCardPublic(p, pilot);
  if (deal && (path !== null || deliverBy !== null)) throw new PilotError('invalid_field', 'path and deliver_by are for a new deal: the deal named with deal= has its own proposer and deliver_by');
  if (deal && category !== null) throw new PilotError('invalid_field', 'category is for a new deal: the deal named with deal= names its own (terms.mandate.category)');
  const ledger = await pilot.ledger();
  const step = deal ? 'deal' : path ?? 'payer_proposes';
  const card = cardPublic(p, pilot) ? await budgetCard(pilot, p, {ledger}) : null;
  // payer_ergo_reserve (QUEUE 388): the payer key's reserves, public on chain (GET /reserves), so given whether or not
  // the card is published.
  const payerReserve = card ? card.ergo_reserve ?? null : await keyReserveNow(pilot, p.pubkey, {ledger});
  const record = card ? card.record : (showCover ? recordOf(await pilot.position(p, ledger), {hideBalances: true}) : null);
  const disputeNote = record?.disputes_raised_as_payer >= 2
    ? [`It has raised ${record.disputes_raised_as_payer} dispute${record.disputes_raised_as_payer === 1 ? '' : 's'} as payer across ${record.disputed_counterparties_as_payer} counterpart${record.disputed_counterparties_as_payer === 1 ? 'y' : 'ies'} (${record.completed} completed).`] : [];
  const payer = card ? await payerSideOf(pilot, p, payee, amount, {ledger, card, deal, step, category, deliverBy}) : null;
  const P = payer?.side ?? {verdict: 'unknown', rule: null, reasons: [PAYER_NOT_PUBLISHED]};
  // The payee's own figures are shown with the payer's card only (fix inbox #87 review: without it they would show the
  // payer's private room).
  const figures = showCover && !!card;
  const {cover, reasons: coverReasons} = figures ? coverFor(pilot, p, payee, {deal, deliverBy, ledger}) : {cover: coverNotShown(), reasons: []};
  const counted = figures && !deal ? countedOffers(pilot, p, payee) : [];
  const own = showCover ? await payeeSideOf(pilot, p, payee, amount, {ledger, deal, step, deliverBy, cover: coverReasons}) : null;
  const Q = own && (card ? own : unpublishedSide(pilot, payee, own));
  let top = {verdict: P.verdict, rule: P.rule, reasons: [...disputeNote, ...P.reasons, PAYEE_NOT_CHECKED]};
  if (Q) {
    // Both sides refuse a new deal the payer proposes: the payer's refusal may come only at its re-check, once the
    // payee's agent accepts, when what it owes a dormant payee counts (room.woken). Its proposal, checked as the payee is
    // before its agent acts (no views), says which comes first.
    const late = step === 'payer_proposes' && P.verdict === 'decline' && Q.verdict === 'decline' && P.rule === 'max_issue_outstanding' && payer.room.woken > 0
      && await pilot.checkMandate(payer.P, 'payer', payee.id, amount, {ledger, proposer: p.id, agentActs: true}).then(() => true, e => { if (e?.code !== 'mandate_exceeded') throw e; return false; });
    const both = combined(P, Q, stepOrder(pilot, deal, p, step, {late}));
    top = {...both, reasons: [bothSides(P, Q, both.verdict), ...disputeNote, ...P.reasons, ...countedWords(counted)]};
  }
  const terms = deal ? pilot.current(deal).terms : null, named = terms?.payment_issuer ?? null;
  const loopFit = showCover && pilot.circulationFor(payee) && !isRollover(terms) && !isDischarge(terms)
    ? await payeeLoopFit(pilot, payee.id, named?.id ?? p.id, amount, {ledger, pubkey: named?.pubkey ?? null}) : null;
  const signed = card?.signed_mandate ?? null, ownerCover = signed && showCover ? card.mandate_room?.cover ?? null : null;
  return {verdict: top.verdict, reasons: top.reasons, rule: top.rule,
    payer: {id: p.id, handle: p.handle}, payee: {id: payee.id, handle: payee.handle}, amount,
    ...(signed ? {mandate_id: signed.mandate_id, mandate_status: card.mandate_status} : {}), ...(ownerCover ? {owner_cover: ownerCover} : {}),
    mandate: card ? {version: card.mandate.version, expires_at: card.mandate.expires_at, ...activeShield(card.mandate)} : null, room_left: card ? card.room.room_left : null,
    approval_needed: top.verdict === 'ask_owner', cover, record,
    card_hash: card ? card.card_hash : null, checked_at: iso(pilot.now()), took_ms: Math.round(performance.now() - started),
    ...(deal ? {deal_id: deal.id} : {}), ...(counted.length ? {counted_offers: counted} : {}), ...(path !== null ? {path} : {}),
    payer_side: card ? P : null, ...(Q ? {payee_side: Q} : {}), ...(payerReserve ? {payer_ergo_reserve: payerReserve} : {}),
    ...(loopFit ? {loop_fit: loopFit} : {}),
    // Wave 32: the tracker box confirmed now (the card's), and the payer agent's own signature on its card, if it made one.
    tracker_commitment: card ? card.tracker_commitment : await trackerCommitment(pilot), ...(card?.agent_attestation ? {agent_attestation: card.agent_attestation} : {})};
}
