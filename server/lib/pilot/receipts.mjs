// Per-note offline verifiable receipt (#231, protocol valun-note-receipt/1): what a stranger C needs to judge one slice
// of one origin lot before taking it as payment (pay_with): the signed deal agreement or guarantee call and honor,
// the issuer's Basis signature of the note, any portable guarantee (valun-guarantee/2 or /3) with its signatures, and
// this server's own unsigned statement about the slice (for a /3 one, its fresh collateral read too). The clients
// check the signatures offline (valun.verify_note_receipt, verifyNoteReceipt); everything else is the server's word.
//
// One receipt: one origin lot (lib/pilot/lots.mjs; a deal's issued note or a guarantee's honor note) and one holder's
// slice of it. An honor's vgc_ id uses the same route: origin.agreement is null, origin.honor holds the guarantee's
// terms and two signatures plus the call and honor signatures, and slice.origin_call_id names the call. Deal receipts
// have no origin.honor field. receiptPointer includes both deal and honor lots on pass-on offers (note_receipt).
//
// Who gets one (GET /pilot/v1/deals/{origin}/receipt?holder={id}); every other request gets the same 404:
//   holder   the holder itself, with its agent or owner token;
//   backer   an honor note's backer reading the calling holder's nonempty slice;
//   offeree  the payee of a live offer of the holder that pays with the issuer's note (a deal naming payment_issuer that
//            the holder signed, or a live transfer), for the lots that offer would move (FIFO);
//   public   anyone, when the holder's owner set the mandate field receipt_disclosure 'public'.
// Which signed proofs are in it. A signed object (the agreement; a guarantee; the call and honor) is in a receipt only
// when the asker sees it already in its own views, or every other participant it names allows it: receipt_disclosure
// 'offerees' (to holders and offerees; the holder's own request or offer is its consent) or 'public' (to anyone). Default 'parties': the proof
// fields are null and the receipt says it is incomplete. A signed JSON object cannot be redacted, so it is whole or
// absent. Outside this, a deal's terms are seen by its two parties only (and the operator), and a check deal's
// description holds the work it pasted.
// An honor's call and honor name the backer and the calling holder. Units of an honor lot leave the calling holder
// only by a transfer it signed, so once a later holder holds the slice, that transfer is the caller's consent for the
// later holder and its offerees, as the caller's own offer is while it holds the slice (M-127, QUEUE 456): they need
// only the backer's 'offerees'. A public receipt still needs both at 'public'.
// The issuer's note (origin.issuance) says nothing of the deal: the two keys, the pair's cumulative total and time when
// the tracker recorded it, the tracker and unit it is signed for, and the issuer's signature. So the holder and an
// offeree always get it (M-115); a public receipt has it only with the agreement or disclosed call and honor.
// An accepted portable guarantee's terms and signatures are in GET /guarantees/{id} for any participant guarantees are
// available to (M-108), so the holder and an offeree see them already. Its non-party summary names no box in its
// collateral observation (#266), so a receipt that holds a /3 proof for that reason alone holds no observation.
// A /3 guarantee's terms also name its fee payer, whose consent is needed like a signer's.
// Never in a receipt: delivery content, owner decisions, mandates, tokens, or unrelated holders' slices or calls.
//
// A note discharged in full (M-116, QUEUE 407 and 422): once bilateral discharges cancelled all of a deal's note and no
// units of its lot are left with anyone, a request for a holder that holds none of it is 409 note_discharged (movable 0,
// the set-off, which is public) instead of the 404, for any authenticated asker, or anyone when that holder's
// receipt_disclosure is public: the answer is the same for every holder, so it says nothing of who held it. A note not
// discharged, or only in part, keeps the one 404. An honor also reports a partial discharge when the requested holder
// has no movable units left, under that holder's ordinary receipt access.
import {NETWORK, amt} from './units.mjs';
import {statusClass} from './status.mjs';
import {PilotError} from './core.mjs';
import {edgeKey} from './journal.mjs';
import {isPortableGuarantee, holderKeyUnclaimedCovered, syncOriginLotRedemptions, previewHolderLots, holderLotMovable, reconciledPair, ensureHonorCallLot} from './lots.mjs';
import {COVERS, COVERS_DEALS} from './guarantees.mjs';
import {isSurety, observeCollateral} from './surety.mjs';
import {noteDischarge} from './rollover.mjs';

export const RECEIPT_PROTOCOL = 'valun-note-receipt/1';
export const RECEIPT_DISCLOSURE_LEVELS = Object.freeze(['parties', 'offerees', 'public']);
export const RECEIPT_NOT_FOUND = 'no note receipt is available for this deal and holder';

const DEAL_RE = /^vd_[0-9a-f]{16}$/, CALL_RE = /^vgc_[0-9a-f]{16}$/, PID_RE = /^vp_[0-9a-f]{12}$/;
// A transfer is the holder's offer once the holder signed it and it collects the others' signatures; one waiting for the
// holder's owner (awaiting_owner) offers nothing yet.
const OFFERING_TRANSFER = new Set(['collecting', 'applying']);
const ATTESTATION_MEANS = 'An unsigned statement by this Valun server: what its lot ledger and the tracker showed at as_of. No participant signed it, anyone who passes the receipt on can change it, and the slice can move, shrink or lose its cover at any moment: read it from the server yourself, and check again when you are paid.';
const POINTER_MEANS = 'The origin lots the payer\'s live offers of this note to the payee would move, oldest first, each with its receipt route (send your agent token). Check a receipt\'s signatures with your client before you accept; what is not signed is only the server\'s word.';

const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const iso = t => new Date(t).toISOString();

export function receiptDisclosureOf(pilot, participantId) {
  const v = pilot.s.participants?.[participantId]?.mandate?.receipt_disclosure;
  return RECEIPT_DISCLOSURE_LEVELS.includes(v) ? v : 'parties';
}

export const receiptPath = (dealId, holderId) => `/pilot/v1/deals/${dealId}/receipt?holder=${holderId}`;

// A recorded honor is a note of the backer to the calling holder; the guarantee's issuer did not issue that note.
function honorOrigin(pilot, callId) {
  if (typeof callId !== 'string' || !CALL_RE.test(callId)) return null;
  for (const g of Object.values(pilot.s.guarantees || {})) {
    const c = g.calls?.find(c => c.id === callId && c.state === 'honored');
    if (c) return {g, c};
  }
  return null;
}

// The lot of a deal's issued note or a recorded guarantee honor, or null.
function originLot(pilot, dealId) {
  if (honorOrigin(pilot, dealId)) return ensureHonorCallLot(pilot, dealId);
  if (typeof dealId !== 'string' || !DEAL_RE.test(dealId) || !Object.hasOwn(pilot.s.deals || {}, dealId)) return null;
  const lots = pilot.s.origin_lots || {}, lot = Object.hasOwn(lots, dealId) ? lots[dealId] : null;
  return lot && lot.origin_deal_id === dealId && lot.issuer_id && pilot.s.deals[dealId].agreement ? lot : null;
}

// Deal `dealId`'s note discharged in full by bilateral set-offs (rollover.mjs noteDischarge), with no units of its lot
// left with any holder: {lot, settlement_state: 'discharged', discharged_amount, discharged_setoff_id}, or null.
export function dischargedInFull(pilot, dealId) {
  const lot = originLot(pilot, dealId), d = lot ? pilot.s.deals[dealId] : null, gone = d?.status === 'note_issued' ? noteDischarge(d) : null;
  return gone?.settlement_state === 'discharged' && !lot.slices.some(x => x.units > 0) ? {lot, ...gone} : null;
}

// The 409 for a holder with no slice of a note discharged in full (the header of this file), or null.
function dischargedRefusal(pilot, {dealId, holderId, viewer, ledger = null}) {
  const honor = honorOrigin(pilot, dealId);
  if (honor) {
    const {g, c} = honor, lot = originLot(pilot, dealId);
    if (!lot) return null;
    const whole = c.settlement_state === 'discharged', slice = holderSlice(pilot, lot, holderId);
    const empty = !slice || (ledger && movableUnits(pilot, {lot, holderId, slice, ledger}) === 0);
    // A full discharge is the same public fact for every holder. A partial one can reveal a holder's slice, so it
    // stays behind that holder's normal receipt access even when their slice is now empty.
    const allowed = whole ? viewer || receiptDisclosureOf(pilot, holderId) === 'public' : receiptAccess(pilot, {lot, holderId, viewer});
    if (!allowed || !(whole || (c.discharged_amount > 0 && empty))) return null;
    return new PilotError('note_discharged', `call ${c.id}'s honor note has no movable units for this holder after bilateral set-off ${c.discharged_setoff_id}`,
      409, {settlement_state: c.settlement_state, discharged_amount: c.discharged_amount, discharged_setoff_id: c.discharged_setoff_id,
        movable_units: 0, guarantee_id: g.id, call_id: c.id});
  }
  const x = dischargedInFull(pilot, dealId);
  if (!x || !(viewer || receiptDisclosureOf(pilot, holderId) === 'public')) return null;
  const {lot, ...gone} = x;
  return new PilotError('note_discharged', `deal ${dealId}'s note of ${amt(lot.face)} was discharged in full by bilateral set-off ${gone.discharged_setoff_id}; 0 units remain in circulation`,
    409, {deal_id: dealId, holder_id: holderId, ...gone, movable_units: 0});
}

// The holder's slice of the lot: its units under its current key or, when it has none there, the most under one earlier
// key (those are frozen). null when it holds none.
function holderSlice(pilot, lot, holderId) {
  const q = pilot.s.participants[holderId], byKey = new Map();
  for (const s of lot.slices) {
    if (s.holder_id !== holderId || !(s.units > 0)) continue;
    const k = s.holder_pubkey ?? q?.pubkey ?? null;
    if (k) byKey.set(k, (byKey.get(k) ?? 0) + s.units);
  }
  if (!byKey.size) return null;
  if (q?.pubkey && byKey.has(q.pubkey)) return {pubkey: q.pubkey, units: byKey.get(q.pubkey), current: true};
  const [pubkey, units] = [...byKey].sort((a, b) => b[1] - a[1] || cmp(a[0], b[0]))[0];
  return {pubkey, units, current: false};
}

// The holder's live offers to `payeeId` that pay with another participant's note: [{deal_id, issuer_id, issuer_pubkey,
// amount}]. A deal naming payment_issuer counts once the holder signed its terms (its own offered version, or the
// agreement); a payment by transfer once the holder signed it and it collects signatures.
export function holderOffers(pilot, holderId, payeeId) {
  if (!holderId || !payeeId || holderId === payeeId) return [];
  const out = new Map();
  for (const d of Object.values(pilot.s.deals || {})) {
    if (d.payer !== holderId || d.payee !== payeeId) continue;
    pilot.sweep(d);
    if (statusClass(d.status)?.terminal) continue;
    const cur = pilot.current(d);
    const terms = d.agreement?.terms ?? (cur.by === holderId && cur.offered_at ? cur.terms : null);
    const pi = terms?.payment_issuer;
    if (pi) out.set(d.id, {deal_id: d.id, issuer_id: pi.id, issuer_pubkey: pi.pubkey, amount: terms.price.amount});
  }
  for (const raw of Object.values(pilot.s.transfers || {})) {
    if (raw.payer?.id !== holderId || raw.payee?.id !== payeeId || raw.subrogation) continue;     // a subrogation (#139) offers nothing
    const t = pilot.sweepTransfer(raw);
    if (!OFFERING_TRANSFER.has(t.state)) continue;
    out.set(t.deal_id, {deal_id: t.deal_id, issuer_id: t.issuer.id, issuer_pubkey: t.issuer.pubkey, amount: t.amount});
  }
  return [...out.values()];
}

// The holder's lots on `issuerId` its live offers to `payeeId` would move, as the transfers will take them (FIFO). With
// `dealId`, nothing unless that deal is one of those offers.
function offeredLots(pilot, {holderId, payeeId, issuerId, dealId = null}) {
  const A = pilot.s.participants[issuerId], H = pilot.s.participants[holderId];
  const none = {amount: 0, lots: []};
  if (!A?.pubkey || !H?.pubkey) return none;
  const offers = holderOffers(pilot, holderId, payeeId).filter(o => o.issuer_id === issuerId && o.issuer_pubkey === A.pubkey);
  if (!offers.length || (dealId !== null && !offers.some(o => o.deal_id === dealId))) return none;
  const amount = offers.reduce((a, o) => a + o.amount, 0);
  return {amount, lots: previewHolderLots(pilot, {issuerPubkey: A.pubkey, holderId, holderPubkey: H.pubkey, amount})};
}

// How the asker may get the holder's receipt of this lot ('holder', 'backer', 'offeree', 'public'), or null.
function receiptAccess(pilot, {lot, holderId, viewer}) {
  if (viewer && viewer.id === holderId) return 'holder';
  const honor = honorOrigin(pilot, lot.origin_call_id);
  if (viewer && honor && viewer.id === honor.g.backer && holderId === (honor.c.holder ?? honor.g.creditor)
    && holderSlice(pilot, lot, holderId)) return 'backer';
  if (viewer && offeredLots(pilot, {holderId, payeeId: viewer.id, issuerId: lot.issuer_id}).lots.some(x => x.lot_id === lot.lot_id)) return 'offeree';
  return receiptDisclosureOf(pilot, holderId) === 'public' ? 'public' : null;
}

// Whether a signed object naming `signers` goes into this receipt (the header of this file).
function mayDisclose(pilot, {signers, seesAlready, access, holderId}) {
  if (seesAlready) return true;
  const ids = [...new Set(signers)];
  if ((access === 'holder' || access === 'offeree') && ids.filter(id => id !== holderId).every(id => receiptDisclosureOf(pilot, id) !== 'parties')) return true;
  return ids.every(id => receiptDisclosureOf(pilot, id) === 'public');
}

function signedAgreement(d) {
  const a = d.agreement;
  if (!a?.terms || !a.terms_hash || !a.proposer_signature || !a.acceptor_signature) return null;
  return {terms: structuredClone(a.terms), terms_hash: a.terms_hash, proposer_signature: a.proposer_signature, acceptor_signature: a.acceptor_signature};
}

// The issuer's Basis note for the deal, as the tracker held it when it recorded it: the pair's cumulative total then.
// With the tracker and unit it is signed for (the deal's, which are this server's), so that it can be checked without the
// agreement (M-115).
function issuanceNote(pilot, d) {
  const cn = d.credit_note;
  if (cn?.state !== 'recorded') return null;
  const t = cn.tracker_note?.signature ? {total: Number(cn.tracker_note.amount_collected), timestamp: cn.tracker_note.timestamp, signature: cn.tracker_note.signature}
    : cn.note?.signature ? {total: cn.note.total, timestamp: cn.note.timestamp, signature: cn.note.signature} : null;
  if (!t || !Number.isSafeInteger(t.total) || !Number.isSafeInteger(t.timestamp)) return null;
  const {issuer, recipient} = pilot.noteKeysOf(d), {tracker_nft_id, denomination} = d.agreement.terms;
  return {issuer_pubkey: issuer, recipient_pubkey: recipient, total: t.total, timestamp: t.timestamp, tracker_nft_id, denomination, signature: t.signature};
}

function honorIssuance({g, c}) {
  const n = c.tracker_note?.signature ? {total: Number(c.tracker_note.amount_collected), timestamp: c.tracker_note.timestamp, signature: c.tracker_note.signature}
    : c.note?.signature ? {total: c.note.total, timestamp: c.note.timestamp, signature: c.note.signature} : null;
  if (!n || !c.keys?.issuer || !c.keys?.recipient || !Number.isSafeInteger(n.total) || !Number.isSafeInteger(n.timestamp)) return null;
  return {issuer_pubkey: c.keys.issuer, recipient_pubkey: c.keys.recipient, ...n,
    tracker_nft_id: g.terms.tracker_nft_id, denomination: g.terms.denomination};
}

// The backing of this slice: the portable guarantee covering the most of it (server-attested FIFO units); else whether a
// guarantee that stays with one creditor covers it (one naming this deal, or one of what the issuer owes this holder),
// which a payment by transfer leaves behind (named only by kind: no backer, no terms); else none. `observe`: whether
// noteReceipt reads a /3 proof's collateral for this asker.
function backingOf(pilot, {lot, holderId, slice, viewer, access}) {
  const none = {backing: {type: 'none'}, state: null, covered: 0, others: 0, observe: false};
  const book = pilot.guarantees;
  if (!book) return none;
  const active = book.list().filter(g => g.issuer === lot.issuer_id && g.acceptance).map(g => book.sweep(g)).filter(g => g.state === 'active');
  // The cover on this slice's own key (red-team RT-M2): what a transfer of these units could carry, not the holder's
  // cover under another key.
  const portable = active.filter(g => isPortableGuarantee(g) && g.terms.origin_deal_id === lot.origin_deal_id)
    .map(g => ({g, units: Math.min(holderKeyUnclaimedCovered(pilot, g, holderId, slice.pubkey), slice.units)}))
    .filter(x => x.units > 0)
    .sort((a, b) => b.units - a.units || cmp(a.g.id, b.g.id));
  if (portable.length) {
    const {g, units} = portable[0], surety = isSurety(g.terms);
    const signers = [g.backer, g.issuer, g.creditor, ...(surety ? [g.terms.surety_fee.payer] : [])];
    const allowed = mayDisclose(pilot, {signers, seesAlready: !!viewer && book.visibleTo(g, viewer), access, holderId});
    // M-115: the holder and an offeree read the terms in GET /guarantees/{id} already (M-108), as its non-party summary.
    const summarized = !allowed && (access === 'holder' || access === 'offeree') && book.summaryShowsTerms(g, viewer);
    const open = allowed || summarized;
    return {
      // collateral_observation (noteReceipt fills it) is unsigned, apart from the signed terms; it names the box, so it
      // goes only where the terms go as a party's view or with every signer's consent, never on the summary's account.
      backing: {type: surety ? 'portable_guarantee_v3' : 'portable_guarantee_v2', terms: open ? structuredClone(g.terms) : null, terms_hash: open ? g.terms_hash : null,
        offer_signature: open ? g.offer.signature : null, accept_signature: open ? g.acceptance.signature : null, covered_units: units,
        ...(surety ? {collateral_observation: null} : {})},
      state: g.state, covered: units, others: portable.length - 1, observe: surety && allowed,
    };
  }
  const bound = active.some(g => !isPortableGuarantee(g)
    && ((g.terms.covers === COVERS && g.creditor === holderId) || (g.terms.covers === COVERS_DEALS && (g.terms.deals || []).includes(lot.origin_deal_id))));
  return bound ? {...none, backing: {type: 'creditor_bound_not_portable'}} : none;
}

// Units of the slice a transfer could move now: its unreserved lot units, at most what the pair's note holds less what
// is held for backers or by an open call; 0 for a frozen key or an issuer that cannot sign transfers.
function movableUnits(pilot, {lot, holderId, slice, ledger}) {
  const A = pilot.s.participants[lot.issuer_id], H = pilot.s.participants[holderId];
  if (!slice.current || A?.status !== 'active' || H?.status !== 'active' || A.pubkey !== lot.issuer_pubkey || !pilot.issuerCanNovate(A)) return 0;
  const row = ledger.find(l => l.issuer_pubkey === lot.issuer_pubkey && l.recipient_pubkey === slice.pubkey);
  if (!row) return 0;
  const k = edgeKey(lot.issuer_pubkey, slice.pubkey);
  const held = pilot.heldForBackersOnEdge(k, ledger) + pilot.portableCallHoldOnEdge(k, ledger);
  return Math.max(0, Math.min(slice.units, holderLotMovable(pilot, lot, holderId, slice.pubkey), row.outstanding - held));
}

// A reference to the tracker state the snapshot was read beside: its confirmed box, else its digest; null if unread.
async function trackerReference(pilot) {
  try {
    const st = await pilot.basis.trackerState?.();
    if (typeof st?.confirmed_box_id === 'string' && st.confirmed_box_id) return `ergo-box:${st.confirmed_box_id}`;
    if (typeof st?.local_digest === 'string' && st.local_digest) return `tracker-digest:${st.local_digest}`;
  } catch { /* the receipt then names no tracker state */ }
  return null;
}

// The receipt from the state as it is (the caller synced redemptions and holds the lock), with whether to read its /3
// proof's collateral (observe); null when it is not available to this asker, or the holder's edges do not reconcile
// (unavailable until they do).
function buildReceipt(pilot, {dealId, holderId, viewer, ledger, trackerState}) {
  const lot = originLot(pilot, dealId);
  if (!lot) return null;
  const slice = holderSlice(pilot, lot, holderId);
  const access = slice && receiptAccess(pilot, {lot, holderId, viewer});
  if (!access || !reconciledPair(pilot, lot.issuer_id, holderId, ledger)) return null;
  const honor = honorOrigin(pilot, dealId), d = honor ? null : pilot.s.deals[dealId];
  const A = pilot.s.participants[lot.issuer_id], H = pilot.s.participants[holderId];
  if (!A || !H) return null;
  const seesAgreement = !!viewer && !!d && (viewer.id === d.payer || viewer.id === d.payee) && pilot.visibleTo(d, viewer);
  const openOrigin = !!d && mayDisclose(pilot, {signers: [d.payer, d.payee], seesAlready: seesAgreement, access, holderId});
  let originHonor = null, openCall = false;
  if (honor) {
    const book = pilot.guarantees;
    const callHolder = honor.c.holder ?? honor.g.creditor;
    const callerPubkey = honor.c.creditor_pubkey ?? honor.c.keys?.recipient ?? null;
    const gSigners = [honor.g.backer, honor.g.issuer, honor.g.creditor, ...(isSurety(honor.g.terms) ? [honor.g.terms.surety_fee.payer] : [])];
    const seesGuarantee = !!viewer && !!book && (book.visibleTo(honor.g, viewer)
      || ((access === 'holder' || access === 'offeree') && book.summaryShowsTerms(honor.g, viewer)));
    const openGuarantee = mayDisclose(pilot, {signers: gSigners, seesAlready: seesGuarantee, access, holderId});
    const seesCall = !!viewer && (viewer.id === honor.g.backer || viewer.id === callHolder);
    // M-127 (QUEUE 456): the caller's signed transfer of the slice to a later holder is its consent there (the header
    // of this file), so a later holder and its offerees need only the backer's. A public reader still needs the caller's.
    const callSigners = (access === 'holder' || access === 'offeree') && holderId !== callHolder ? [honor.g.backer] : [honor.g.backer, callHolder];
    openCall = mayDisclose(pilot, {signers: callSigners, seesAlready: seesCall, access, holderId});
    if (openGuarantee && openCall && honor.g.terms && honor.g.terms_hash && honor.g.offer?.signature
      && honor.g.acceptance?.signature && honor.c.signature && honor.c.honor_signature && callerPubkey) {
      originHonor = {
        guarantee: {
          terms: structuredClone(honor.g.terms),
          terms_hash: honor.g.terms_hash,
          offer_signature: honor.g.offer.signature,
          accept_signature: honor.g.acceptance.signature,
        },
        call_id: honor.c.id,
        amount: honor.c.amount,
        caller: {id: callHolder, pubkey: callerPubkey},
        call_signature: honor.c.signature,
        honor_signature: honor.c.honor_signature,
      };
    }
  }
  const showsNote = (honor ? openCall : openOrigin) || access === 'holder' || access === 'offeree'; // M-115
  // An honor has its own signed origin proof, never a manufactured two-party deal agreement.
  const agreement = openOrigin && d ? signedAgreement(d) : null, issuance = showsNote ? (honor ? honorIssuance(honor) : issuanceNote(pilot, d)) : null;
  const b = backingOf(pilot, {lot, holderId, slice, viewer, access});
  const undisclosed = [...(honor ? (originHonor ? [] : ['origin.honor']) : (openOrigin ? [] : ['origin.agreement'])), ...(showsNote ? [] : ['origin.issuance']),
    ...(b.backing.type.startsWith('portable_guarantee_') && !b.backing.terms ? ['backing'] : [])];
  const row = ledger.find(l => l.issuer_pubkey === lot.issuer_pubkey && l.recipient_pubkey === slice.pubkey) ?? null;
  const receipt = {
    protocol: RECEIPT_PROTOCOL,
    network: NETWORK,
    complete: Boolean((honor ? originHonor : agreement) && issuance && !undisclosed.includes('backing')),
    issuer: {id: A.id, handle: A.handle, pubkey: lot.issuer_pubkey},
    holder: {id: H.id, handle: H.handle, pubkey: slice.pubkey},
    slice: {lot_id: lot.lot_id, origin_deal_id: honor ? null : dealId, ...(honor ? {origin_call_id: dealId} : {}),
      amount: slice.units, unit: honor ? honor.g.terms.cap.unit : d.agreement.terms.price.unit},
    origin: honor ? {agreement: null, honor: originHonor, issuance} : {agreement, issuance},
    // Which transfers carried these units here is not recorded lot by lot, so none is claimed (never a made-up proof).
    transfer_chain: [],
    backing: b.backing,
    server_attestation: {
      signed: false,
      means: ATTESTATION_MEANS,
      as_of: iso(pilot.now()),
      journal_seq: pilot.s.origin_lots_meta?.last_seq ?? 0,
      tracker_state: trackerState,
      movable_units: movableUnits(pilot, {lot, holderId, slice, ledger}),
      covered_units: b.covered,
      guarantee_state: b.state,
      holder_is_original_creditor: holderId === lot.original_creditor_id,
      holder_key_current: slice.current,
      issuer_key_current: A.status === 'active' && A.pubkey === lot.issuer_pubkey,
      ledger_confirmation: row?.confirmation ?? null,
      access,
      undisclosed,
      ...(b.others ? {other_portable_guarantees: b.others} : {}),
    },
  };
  return {receipt, observe: b.observe};
}

// GET /pilot/v1/deals/{dealId}/receipt?holder={holderId}; `viewer` is the authenticated participant, or null.
export async function noteReceipt(pilot, {dealId, holderId, viewer = null}) {
  const missing = () => new PilotError('not_found', RECEIPT_NOT_FOUND, 404);
  // No slice for this holder: a note discharged in full says so (409 note_discharged); anything else is the one 404.
  const noSlice = () => dischargedRefusal(pilot, {dealId, holderId, viewer}) ?? missing();
  const assertAvailable = () => {
    const lot = originLot(pilot, dealId);
    if (!lot || typeof holderId !== 'string' || !PID_RE.test(holderId) || !Object.hasOwn(pilot.s.participants, holderId)) throw missing();
    const gone = dischargedRefusal(pilot, {dealId, holderId, viewer});
    if (gone) throw gone;
    if (!holderSlice(pilot, lot, holderId)) throw noSlice();
    if (!receiptAccess(pilot, {lot, holderId, viewer})) throw missing();
  };
  assertAvailable();       // before the lock and any tracker read: a request that gets nothing costs and learns nothing
  // One snapshot, with no write between: the ledger read, redemptions and lapsed calls synced to it, then the receipt.
  const {receipt, observe} = await pilot.serial(async () => {
    const trackerState = await trackerReference(pilot);
    const ledger = await pilot.ledger();
    if (syncOriginLotRedemptions(pilot, ledger)) pilot.save();
    pilot.guarantees?.lapseStale(ledger);
    const gone = dischargedRefusal(pilot, {dealId, holderId, viewer, ledger});
    if (gone) throw gone;
    const built = buildReceipt(pilot, {dealId, holderId, viewer, ledger, trackerState});
    if (!built) { const lot = originLot(pilot, dealId); throw lot && !holderSlice(pilot, lot, holderId) ? noSlice() : missing(); }
    return built;
  });
  // A /3 guarantee's collateral is read after the snapshot, outside the lock; the observation carries its own time.
  const {backing} = receipt;
  if (observe && backing.terms) backing.collateral_observation = await observeCollateral(pilot, pilot.guarantees.guarantee(backing.terms.guarantee_id));
  return receipt;
}

// What a view of deal `dealId` (or of its payment by transfer) shows while `holderId` offers to pay `payeeId` with a
// note of `issuerId`: the origin lots its live offers of that note would move, each with its receipt route. null when
// this deal is not such an offer, or the holder holds nothing of it.
export function receiptPointer(pilot, {holderId, payeeId, issuerId, dealId}) {
  const {amount, lots} = offeredLots(pilot, {holderId, payeeId, issuerId, dealId});
  if (!lots.length) return null;
  const who = id => ({id, handle: pilot.s.participants[id]?.handle ?? null});
  const receipts = lots.filter(x => originLot(pilot, x.origin_deal_id ?? x.origin_call_id))
    .map(x => {
      const oid = x.origin_deal_id ?? x.origin_call_id;
      return {
        origin_deal_id: x.origin_deal_id,
        ...(x.origin_call_id ? {origin_call_id: x.origin_call_id} : {}),
        units: x.units,
        receipt_url: receiptPath(oid, holderId),
      };
    });
  return {protocol: RECEIPT_PROTOCOL, holder: who(holderId), issuer: who(issuerId), offered_units: amount, receipts,
    units_without_receipt: amount - receipts.reduce((a, x) => a + x.units, 0), means: POINTER_MEANS};
}
