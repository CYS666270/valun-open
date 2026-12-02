// Loop fit (adverse clearing, wave 12A): a stranger's note is worth its face to a payee that already owes its issuer,
// directly or through a chain of debts, because taking it closes a loop that a set-off cancels with nothing paid. This
// module finds that loop and says so where the decision is made:
//   - to the payee: loop_fit on its deal view (payment_issuer, and a payment by transfer under way) and on its own check
//     of a payer (lib/pilot/card.mjs);
//   - to the payer: payee_loop_fit, portable_cover_available and issuer_has_reserve on each note it holds, best first
//     (GET /deals/{vd}/payment-options, and GET /pay-fit before it proposes).
// The finder (computeLoopFit, loopFinder) is pure. It searches the clearing engine's eligible graph of the engine's own
// snapshot (Pilot.clearingSnapshot), so a loop runs only through debts a set-off could take now: current keys, clearing
// members (auto_clear and the rest of Pilot.clearingParticipantCheck), reconciled pairs, nothing held, reserved or busy,
// in cycles of 2 to MAX_CYCLE_LENGTH debts. Presence, cooldowns and the engine's caps on collecting set-offs are left
// out: the engine waits for those, and every loop is said to apply only once its members sign (LOOP_FIT_CAVEAT).
// Privacy: no answer says why there is no loop, or which member stops one (an owner's policy stays private); a
// participant the operator unlisted is never named ('(unlisted)', unless it is the viewer itself); the payer's views
// name no member of a loop; nothing of any deal, service or mandate is in an answer.
// Read-only: nothing is proposed or recorded.
import {eligibleGraph, cycleThrough, edgeKeyOf, MAX_CYCLE_LENGTH} from './clearing.mjs';
import {reserveRead} from './reserves-view.mjs';
import {BasisError} from '../basis.mjs';

export const LOOP_FIT_CAVEAT = 'Applies only once all cycle members sign the set-off while tracker boxes stay fresh.';
export const UNLISTED_HANDLE = '(unlisted)';
// The payer's tenders, best first: a loop the payee closes with two signatures, one with more, portable cover with a
// tERG reserve behind it, portable cover, a reserve of the issuer, nothing.
export const TENDER_CLASSES = Object.freeze(['direct_2_loop', 'multi_hop_loop', 'portable_cover_with_reserve', 'portable_cover', 'issuer_reserve', 'unbacked']);
// What every view says when the tracker cannot be read: unknown, never "no loop".
const unknown = () => ({closes_loop: null, status: 'unknown'});

// find(payeeId, issuerId, amount) over one snapshot: the loop that taking `amount` of the issuer's note would close for
// the payee, {members: [participant ids: the payee first, the issuer last], clears}, or null.
// The note adds `amount` to what the issuer owes the payee. The loop is a cycle through that debt, and what the issuer
// owes the payee already competes for the same cycle, so `clears` counts only what the new amount adds. A direct loop
// (the payee owes the issuer) comes first, since only two members sign it; otherwise the widest cycle (the shortest
// among equally wide ones), as the engine's cycleThrough finds it.
export function loopFinder(snapshot, {maxLen = MAX_CYCLE_LENGTH} = {}) {
  const graph = eligibleGraph(snapshot);
  const pairs = new Map((snapshot?.edges ?? []).map(e => [edgeKeyOf(e.issuer_pubkey, e.recipient_pubkey), e]));
  return (payeeId, issuerId, amount) => {
    const P = snapshot?.participants?.[payeeId], A = snapshot?.participants?.[issuerId];
    if (!(amount >= 1) || !P?.pubkey || !A?.pubkey || P.pubkey === A.pubkey || !P.member || !A.member) return null;
    if (snapshot.mode === 'sandbox' && !(P.sandbox && A.sandbox)) return null;
    const key = edgeKeyOf(A.pubkey, P.pubkey), pair = pairs.get(key);
    // A pair that does not reconcile with Valun's journal is set off by nobody: no loop closes through the new debt.
    if (Number(pair?.outstanding) > 0 && !pair.reconciled) return null;
    const owed = Math.max(0, Number(pair?.outstanding ?? 0) - Number(pair?.reserved ?? 0));
    const serverOnly = !!P.server_run && !!A.server_run;
    const added = {key, from: A.pubkey, to: P.pubkey, available: owed + amount, total: Number(pair?.total ?? 0) + amount,
      timestamp: pair?.timestamp ?? 0, signature: null, server_only: serverOnly, kept: 0};
    // Of a cycle `width` wide, what the new amount adds to what the debt already there would clear.
    const gain = width => Math.max(0, Math.min(added.available, width) - owed);
    const direct = graph.edges.get(edgeKeyOf(P.pubkey, A.pubkey));
    if (direct) {
      const clears = gain(direct.available - (serverOnly ? direct.kept : 0));
      if (clears >= 1) return {members: [P.id, A.id], clears};
    }
    const nodes = new Map(graph.nodes);
    for (const x of [P, A]) if (!nodes.has(x.pubkey)) nodes.set(x.pubkey, {key: x.pubkey, id: x.id, server_run: !!x.server_run});
    const out = new Map(graph.out).set(A.pubkey, [...(graph.out.get(A.pubkey) ?? []).filter(k => k !== key), key]);
    const cycle = cycleThrough({...graph, nodes, edges: new Map(graph.edges).set(key, added), out}, key, {maxLen});
    const clears = cycle ? gain(cycle.amount) : 0;
    if (!(clears >= 1)) return null;
    // cycle.nodes are the issuers of its debts, the new one's (A) first: turned to start at the payee.
    return {members: [...cycle.nodes.slice(1), cycle.nodes[0]].map(k => nodes.get(k).id), clears};
  };
}

// The payee's view of a loop: loop_fit. `handleOf` names each member (the payee first and last).
function loopFitView(loop, amount, handleOf) {
  if (!loop) return {closes_loop: false, clears_your_debt_up_to: 0, net_new_exposure_after_loop: amount};
  return {closes_loop: true, hop_count: loop.members.length, clears_your_debt_up_to: loop.clears, net_new_exposure_after_loop: amount - loop.clears,
    cycle_handles: [...loop.members, loop.members[0]].map(handleOf), caveat: LOOP_FIT_CAVEAT};
}

// The payee's loop_fit for taking `amount` of the issuer's note (participant ids), from the engine's snapshot; unknown
// without one (the tracker could not be read).
export function computeLoopFit({snapshot, payee, issuer, amount, handleOf = id => id, maxLen = MAX_CYCLE_LENGTH}) {
  if (!snapshot) return unknown();
  return loopFitView(loopFinder(snapshot, {maxLen})(payee, issuer, amount), amount, handleOf);
}

// The payer's view of the same loop: payee_loop_fit. No member is named.
const payeeFitView = loop => (loop ? {closes_loop: true, hop_count: loop.members.length, clears_payee_debt_up_to: loop.clears, caveat: LOOP_FIT_CAVEAT}
  : {closes_loop: false, hop_count: null, clears_payee_debt_up_to: 0});

// A note's tender class (TENDER_CLASSES) from its payee_loop_fit, cover and reserves; an unknown fit or reserve counts
// for nothing.
export function tenderClass({payee_loop_fit: fit, portable_cover_available: covered, cover_backer_has_reserve: backed, issuer_has_reserve: reserve}) {
  if (fit?.closes_loop === true) return fit.hop_count === 2 ? 'direct_2_loop' : 'multi_hop_loop';
  if (covered) return backed === true || reserve === true ? 'portable_cover_with_reserve' : 'portable_cover';
  return reserve === true ? 'issuer_reserve' : 'unbacked';
}

// Tenders, best first: those the payment could use now (why_not null, enough) before the others, then by class, then by
// what they clear of the payee's debt (more first), the loop's length (shorter first) and the issuer's handle.
const usableTender = r => (r.why_not ?? null) === null && r.enough !== false;
export function rankTenders(rows) {
  const order = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
  return [...rows].sort((a, b) => Number(usableTender(b)) - Number(usableTender(a))
    || TENDER_CLASSES.indexOf(a.tender_class) - TENDER_CLASSES.indexOf(b.tender_class)
    || (b.payee_loop_fit?.clears_payee_debt_up_to ?? 0) - (a.payee_loop_fit?.clears_payee_debt_up_to ?? 0)
    || (a.payee_loop_fit?.hop_count ?? 0) - (b.payee_loop_fit?.hop_count ?? 0)
    || order(a.issuer?.handle ?? '', b.issuer?.handle ?? ''));
}

// ---------- the server's reads ----------
// The engine's snapshot for one answer, or null when the tracker cannot be read. `ledger`: Pilot.ledger() rows the
// caller read already (null: that read failed); left out, they are read here.
export async function loopSnapshot(pilot, ledger) {
  if (ledger === null) return null;
  try { return await pilot.clearingSnapshot({ledger: ledger ?? await pilot.ledger()}); }
  catch (e) { if (e instanceof BasisError) return null; throw e; }
}

// A member's handle as an answer to `viewerId` gives it: never that of a participant the operator unlisted (setListed).
const handleFor = (pilot, viewerId) => id => {
  const q = pilot.s.participants[id];
  return !q ? null : q.unlisted && id !== viewerId ? UNLISTED_HANDLE : q.handle;
};

// The payee's loop_fit, for its own views. `pubkey`: the issuer key the terms or the transfer name; once that is no
// longer the issuer's current key, that note cannot move, so it closes no loop. `snapshot` (Wave 39): loopSnapshot's
// answer the caller has already, so the fits of one answer share one (Pilot.dealView); null: that read failed (unknown).
// Left out, it is read here from `ledger`.
export async function payeeLoopFit(pilot, payeeId, issuerId, amount, {ledger, pubkey = null, snapshot: given} = {}) {
  const snapshot = given !== undefined ? given : await loopSnapshot(pilot, ledger);
  if (snapshot && pubkey !== null && pilot.s.participants[issuerId]?.pubkey !== pubkey) return loopFitView(null, amount);
  return computeLoopFit({snapshot, payee: payeeId, issuer: issuerId, amount, handleOf: handleFor(pilot, payeeId)});
}

// true if any is true; else null (unknown) if any is unknown; else false.
const anyOf = values => (values.includes(true) ? true : values.includes(null) ? null : false);

// The payer's notes `rows` (payment options' held_notes, or pay-fit's) as tenders of `amount` to the payee, best first
// (rankTenders). Each adds: payee_loop_fit; portable_cover_available (portable guarantee cover moves with that amount,
// and then cover_backer_has_reserve: a backer of it has a live tERG reserve under its current key); issuer_has_reserve
// (one under the key that signed the note); tender_class. A note under a past key cannot be passed: it closes no loop and
// carries no cover. A reserve that cannot be read is null; where there are none, false. `ledger`: Pilot.ledger() rows.
export async function annotateTenders(pilot, rows, {payerId, payeeId, amount, ledger}) {
  if (!rows.length) return [];
  const snapshot = await loopSnapshot(pilot, ledger), find = snapshot ? loopFinder(snapshot) : null;
  const reserves = await reserveRead(pilot, {ledger});
  const reserveOf = key => {
    if (!reserves || !key) return false;
    const s = reserves.of(key);
    return s.status === 'unavailable' ? null : s.has_live_reserve === true;
  };
  const B = pilot.s.participants[payerId];
  return rankTenders(rows.map(row => {
    const A = pilot.s.participants[row.issuer.id];
    const current = A?.status === 'active' && B?.status === 'active' && row.issuer.pubkey === A.pubkey
      && ledger.some(l => l.issuer_pubkey === A.pubkey && l.recipient_pubkey === B.pubkey && l.outstanding > 0);
    const cover = current ? pilot.portableTransferBacking(A.id, payerId, amount, {ledger}) : null;
    const covered = !!cover && cover.moving_covered_amount > 0;
    // A call on portable cover is paid with the backer's note, signed with its current key.
    const backerKeys = covered ? cover.guarantees.filter(g => g.moving_covered_amount > 0)
      .map(g => { const q = pilot.s.participants[g.backer_id]; return q?.status === 'active' ? q.pubkey : null; }) : [];
    const tender = {...row,
      payee_loop_fit: find ? payeeFitView(current ? find(payeeId, A.id, amount) : null) : unknown(),
      portable_cover_available: covered,
      ...(covered ? {cover_backer_has_reserve: anyOf(backerKeys.map(reserveOf))} : {}),
      issuer_has_reserve: reserveOf(row.issuer.pubkey)};
    return {...tender, tender_class: tenderClass(tender)};
  }));
}
