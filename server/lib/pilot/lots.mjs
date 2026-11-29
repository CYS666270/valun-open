// Origin-lot & covered-unit ledger for opt-in portable deal guarantees (#195b, protocol valun-guarantee/2,
// scope 'current_holder_of_deal').
//
// The Basis tracker records aggregate cumulative edges (issuer_pubkey > recipient_pubkey), not origin lots.
// This ledger persists origin lots in `s.origin_lots` (with replay cursors in `s.origin_lots_meta`), seeded
// deterministically on every confirmed note issuance (`issue` / `backfill` in journal.mjs) and updated atomically
// once per journal sequence (`transfer_out` + `transfer_in`, `setoff`) and tracker redemption.
//
// FIFO & Conservation rules:
//   1. Each issued note creates a lot `{lot_id, origin_deal_id, issuer_id, original_creditor_id, issuer_pubkey,
//      created_seq, face, slices: [{holder_id, holder_pubkey, units}], cover: {[vg_id]: {[holder_id]: units}}}`.
//   2. Accepting a `current_holder_of_deal` guarantee `g` on `origin_deal_id` assigns
//      `initial_covered = min(g.terms.cap.amount, currentUnclaimedOriginUnitsHeldByCreditor)` to `(g.id, creditor)`
//      at acceptance (or on note issuance if `g` was accepted before `origin_deal_id` issued its note).
//   3. Confirmed transfers (`sender -> recipient` of `amount` on `issuer`) consume `sender`'s movable lots on `issuer`
//      in deterministic FIFO order (`created_seq` ascending, then `lot_id` lexicographically). Within each lot,
//      unclaimed covered units move FIRST (`moved = min(transfer_from_lot, sender_unclaimed_covered[g])`).
//      Units reserved by an open/failed/issuing/honored call on that lot stay frozen with the caller.
//   4. Confirmed set-offs and redemptions retire `holder`'s movable units in the same deterministic FIFO order and
//      EXTINGUISH retired covered units (`extinguished = min(retired_from_lot, holder_unclaimed_covered[g])`),
//      never refilling cover onto remaining or future units.
//   5. Strict conservation invariant after every mutation:
//      `sum_over_holders(unclaimed_covered[h]) + sum_over_claiming_calls(call.amount) <= g.terms.cap.amount`.
import {edgeEntries, edgeKey} from './journal.mjs';

const CLAIMING = new Set(['open', 'issuing', 'failed', 'honored']);
const UNHONORED_OR_ISSUING = new Set(['open', 'failed', 'issuing']);
const UNRESOLVED_TRANSFER = new Set(['outcome_unknown', 'inconsistent']);
const DEAL_RE = /^vd_[0-9a-f]{16}$/;

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const lotOrder = (a, b) => (a.created_seq - b.created_seq) || cmpStr(a.lot_id, b.lot_id);

export function isPortableGuarantee(g) {
  return g?.terms?.protocol === 'valun-guarantee/2' && g?.terms?.scope === 'current_holder_of_deal';
}

export function ensureOriginLots(s) {
  let changed = false;
  if (s.origin_lots === undefined || s.origin_lots === null) { s.origin_lots = {}; changed = true; }
  if (s.origin_lots_meta === undefined || s.origin_lots_meta === null) {
    s.origin_lots_meta = {last_seq: 0, redeemed_by_edge: {}};
    changed = true;
  } else {
    if (!Number.isSafeInteger(s.origin_lots_meta.last_seq)) { s.origin_lots_meta.last_seq = 0; changed = true; }
    if (!s.origin_lots_meta.redeemed_by_edge || typeof s.origin_lots_meta.redeemed_by_edge !== 'object') {
      s.origin_lots_meta.redeemed_by_edge = {}; changed = true;
    }
  }
  return changed;
}

function participantIdForKey(pilot, pubkey, fallbackId = null) {
  if (!pubkey) return fallbackId;
  return pilot.byPubkey?.(pubkey)?.id ?? fallbackId;
}

// Units of `lot` held by `holderId` that are reserved/held by claiming calls (open, failed, issuing, honored)
// on portable guarantees of `lot.origin_deal_id`.
export function lotClaimedUnitsForHolder(pilot, lot, holderId) {
  if (!lot?.origin_deal_id || !holderId) return 0;
  let total = 0;
  for (const g of Object.values(pilot.s.guarantees || {})) {
    if (!isPortableGuarantee(g) || g.terms.origin_deal_id !== lot.origin_deal_id) continue;
    for (const c of g.calls || []) {
      if (CLAIMING.has(c.state) && (c.holder ?? g.creditor) === holderId) total += c.amount;
    }
  }
  return total;
}

// Units frozen specifically by open/failed/issuing calls (not yet honored) on portable guarantees for `(issuerId, holderId)`.
// Note: `issuing` and `honored` are already counted in `GuaranteeBook.paidOnPair` -> `Pilot.heldForBackers`;
// `open` and `failed` are NOT in `paidOnPair`, so `portableOpenCallHold` returns only `open | failed` to avoid double-counting!
export function portableOpenCallHold(pilot, issuerId, holderId) {
  if (!issuerId || !holderId || issuerId === holderId) return 0;
  let total = 0;
  for (const g of Object.values(pilot.s.guarantees || {})) {
    if (!isPortableGuarantee(g) || g.issuer !== issuerId) continue;
    for (const c of g.calls || []) {
      if ((c.state === 'open' || c.state === 'failed') && (c.holder ?? g.creditor) === holderId) total += c.amount;
    }
  }
  return total;
}

export function portableOpenCallHoldByEdge(pilot, issuerId, holderId, ledger = null, activeNote = null) {
  const totalHold = portableOpenCallHold(pilot, issuerId, holderId), out = new Map();
  if (!(totalHold > 0)) return out;
  const A = pilot.s.participants?.[issuerId], H = pilot.s.participants?.[holderId];
  if (!A || !H) return out;
  // Allocate open-call freezes to the edges holding the underlying lots (active key edge where portable transfers/notes live).
  const isAct = (ik, rk) => A.status === 'active' && H.status === 'active' && ik === A.pubkey && rk === H.pubkey;
  const list = [];
  if (Array.isArray(ledger)) {
    for (const l of ledger) {
      if (l.issuer !== A.id || l.recipient !== H.id || !(l.outstanding > 0)) continue;
      const hb = pilot.heldForBackersOnEdge ? pilot.heldForBackersOnEdge(edgeKey(l.issuer_pubkey, l.recipient_pubkey), ledger, null) : 0;
      const avail = Math.max(0, l.outstanding - hb);
      if (avail > 0) list.push({edge: edgeKey(l.issuer_pubkey, l.recipient_pubkey), avail, act: isAct(l.issuer_pubkey, l.recipient_pubkey), ts: l.timestamp ?? 0});
    }
  } else {
    for (const ik of pilot.keysOf(A)) for (const rk of pilot.keysOf(H)) {
      const k = edgeKey(ik, rk), act = isAct(ik, rk);
      const outstanding = act && activeNote
        ? Math.max(0, Number(activeNote.amount_collected) - Number(activeNote.amount_redeemed ?? 0))
        : Math.max(0, pilot.s.edges?.[k]?.expected_total ?? 0);
      const hb = pilot.heldForBackersOnEdge ? pilot.heldForBackersOnEdge(k, null, act ? activeNote : null) : 0;
      const avail = Math.max(0, outstanding - hb);
      if (avail > 0) list.push({edge: k, avail, act, ts: act && activeNote ? Number(activeNote.timestamp ?? 0) : Number(pilot.s.edges?.[k]?.last?.timestamp ?? 0)});
    }
  }
  // Active edge first for open calls (calls are signed by active holder keys on active notes), then oldest.
  list.sort((x, y) => (y.act ? 1 : 0) - (x.act ? 1 : 0) || x.ts - y.ts || cmpStr(x.edge, y.edge));
  let left = totalHold;
  for (const e of list) {
    if (left <= 0) break;
    const h = Math.min(e.avail, left);
    if (h > 0) { out.set(e.edge, h); left -= h; }
  }
  return out;
}

export function portableOpenCallHoldOnEdge(pilot, k, ledger = null, activeNote = null) {
  const [i, r] = String(k).split('>'), A = pilot.byPubkey?.(i), H = pilot.byPubkey?.(r);
  if (!A || !H) return 0;
  const totalHold = portableOpenCallHold(pilot, A.id, H.id);
  if (!(totalHold > 0)) return 0;
  if (!(A.past_pubkeys?.length || H.past_pubkeys?.length)) return totalHold;
  return portableOpenCallHoldByEdge(pilot, A.id, H.id, ledger, activeNote).get(k) ?? 0;
}

function addSliceUnits(lot, holderId, holderPubkey, delta) {
  if (!(delta > 0)) return;
  const cur = lot.slices.find(s => s.holder_id === holderId && s.holder_pubkey === holderPubkey)
    ?? lot.slices.find(s => s.holder_id === holderId && (!s.holder_pubkey || !holderPubkey));
  if (cur) {
    cur.units += delta;
    if (!cur.holder_pubkey && holderPubkey) cur.holder_pubkey = holderPubkey;
  } else {
    lot.slices.push({holder_id: holderId, holder_pubkey: holderPubkey ?? null, units: delta});
  }
}

function cleanZeroSlices(lot) {
  lot.slices = lot.slices.filter(s => s.units > 0);
  if (lot.cover) {
    for (const [gid, holders] of Object.entries(lot.cover)) {
      for (const [hid, u] of Object.entries(holders)) if (!(u > 0)) delete holders[hid];
      if (!Object.keys(holders).length) delete lot.cover[gid];
    }
  }
}

// Eligible FIFO lots of `issuerPubkey > holderPubkey` (falling back to holderId if pubkey omitted) with movable > 0.
function eligibleHolderLots(pilot, issuerPubkey, holderId, holderPubkey = null) {
  const lots = Object.values(pilot.s.origin_lots || {})
    .filter(l => l.issuer_pubkey === issuerPubkey && l.slices.some(s => s.holder_id === holderId && (!holderPubkey || !s.holder_pubkey || s.holder_pubkey === holderPubkey) && s.units > 0))
    .sort(lotOrder);
  const out = [];
  for (const lot of lots) {
    const matching = lot.slices.filter(s => s.holder_id === holderId && (!holderPubkey || !s.holder_pubkey || s.holder_pubkey === holderPubkey) && s.units > 0);
    const totalHolderUnits = lot.slices.filter(s => s.holder_id === holderId).reduce((a, s) => a + s.units, 0);
    const reserved = lotClaimedUnitsForHolder(pilot, lot, holderId);
    const otherSliceUnits = Math.max(0, totalHolderUnits - matching.reduce((a, s) => a + s.units, 0));
    // Frozen call units stay on the holder's slices; any excess over other slices freezes matching slices.
    const frozenHere = Math.max(0, reserved - otherSliceUnits);
    let movableInLot = Math.max(0, matching.reduce((a, s) => a + s.units, 0) - frozenHere);
    if (movableInLot > 0) out.push({lot, matching, movable: movableInLot});
  }
  return out;
}

function createIssueLot(pilot, entry) {
  const ref = entry.ref;
  const isKnownDeal = typeof ref === 'string' && DEAL_RE.test(ref) && !!pilot.s.deals && Object.hasOwn(pilot.s.deals, ref);
  if (isKnownDeal && !Object.hasOwn(pilot.s.origin_lots, ref)) {
    const d = pilot.s.deals[ref];
    const issuerId = participantIdForKey(pilot, entry.issuer_pubkey, d?.payer ?? null);
    const payeeId = participantIdForKey(pilot, entry.recipient_pubkey, d?.payee ?? null);
    const lot = {
      lot_id: ref,
      origin_deal_id: ref,
      issuer_id: issuerId,
      original_creditor_id: payeeId,
      issuer_pubkey: entry.issuer_pubkey,
      created_seq: entry.seq,
      face: entry.delta,
      slices: [{holder_id: payeeId, holder_pubkey: entry.recipient_pubkey, units: entry.delta}],
      cover: {},
    };
    pilot.s.origin_lots[ref] = lot;
    activatePortableGuaranteesForDeal(pilot, ref);
    return lot;
  }
  const issuerId = participantIdForKey(pilot, entry.issuer_pubkey, null);
  const payeeId = participantIdForKey(pilot, entry.recipient_pubkey, null);
  // Coalesce consecutive non-deal issues on the same edge when no deal lot intervened on this issuer.
  const newestOnIssuer = Object.values(pilot.s.origin_lots)
    .filter(l => l.issuer_pubkey === entry.issuer_pubkey)
    .sort((a, b) => b.created_seq - a.created_seq)[0] ?? null;
  if (newestOnIssuer && newestOnIssuer.origin_deal_id === null
    && newestOnIssuer.slices.length === 1
    && newestOnIssuer.slices[0].holder_id === payeeId
    && newestOnIssuer.slices[0].holder_pubkey === entry.recipient_pubkey
    && Object.keys(newestOnIssuer.cover || {}).length === 0) {
    newestOnIssuer.face += entry.delta;
    newestOnIssuer.slices[0].units += entry.delta;
    return newestOnIssuer;
  }
  const lotId = `seq_${entry.seq}`;
  const lot = {
    lot_id: lotId,
    origin_deal_id: null,
    issuer_id: issuerId,
    original_creditor_id: payeeId,
    issuer_pubkey: entry.issuer_pubkey,
    created_seq: entry.seq,
    face: entry.delta,
    slices: [{holder_id: payeeId, holder_pubkey: entry.recipient_pubkey, units: entry.delta}],
    cover: {},
  };
  pilot.s.origin_lots[lotId] = lot;
  return lot;
}

// Consume `amount` from `fromHolderId` (`fromPubkey`) to `toHolderId` (`toPubkey`) on `issuerPubkey` in FIFO order.
// Returns `{moved_lots, moved_by_guarantee}` for transfer metadata and conservation checks.
function consumeTransferLots(pilot, {issuerPubkey, fromPubkey, toPubkey, amount, ref = null}) {
  const fromId = participantIdForKey(pilot, fromPubkey, ref ? pilot.s.transfers?.[ref]?.payer?.id ?? null : null);
  const toId = participantIdForKey(pilot, toPubkey, ref ? pilot.s.transfers?.[ref]?.payee?.id ?? null : null);
  let left = amount;
  const movedByGuarantee = new Map();
  let movingCoveredDebt = 0;
  if (!fromId || !toId || !(left > 0)) return {moving_covered_amount: 0, guarantees: []};

  const candidates = eligibleHolderLots(pilot, issuerPubkey, fromId, fromPubkey);
  for (const {lot, matching, movable} of candidates) {
    if (left <= 0) break;
    const take = Math.min(left, movable);
    if (!(take > 0)) continue;
    let deduct = take;
    for (const s of matching) {
      if (deduct <= 0) break;
      const sub = Math.min(s.units, deduct);
      s.units -= sub;
      deduct -= sub;
    }
    addSliceUnits(lot, toId, toPubkey, take);
    // Move unclaimed covered units FIRST for every portable guarantee attached to this lot.
    let lotCoveredMovedSum = 0;
    for (const [gid, holders] of Object.entries(lot.cover || {})) {
      const senderCovered = holders[fromId] ?? 0;
      if (!(senderCovered > 0)) continue;
      const movedCov = Math.min(take, senderCovered);
      holders[fromId] = senderCovered - movedCov;
      holders[toId] = (holders[toId] ?? 0) + movedCov;
      movedByGuarantee.set(gid, (movedByGuarantee.get(gid) ?? 0) + movedCov);
      lotCoveredMovedSum += movedCov;
    }
    movingCoveredDebt += Math.min(take, lotCoveredMovedSum);
    cleanZeroSlices(lot);
    left -= take;
  }
  assertPortableConservation(pilot);
  return buildPortableTransferSummary(pilot, movedByGuarantee, movingCoveredDebt);
}

// Retire `amount` from `holderId` (`holderPubkey`) on `issuerPubkey` in FIFO order (set-off or redemption).
// Retired covered units are EXTINGUISHED permanently (never refilled onto remaining or future units).
export function retireHolderLots(pilot, {issuerPubkey, holderPubkey, amount}) {
  const holderId = participantIdForKey(pilot, holderPubkey, null);
  let left = amount;
  if (!holderId || !(left > 0)) return 0;
  let retiredTotal = 0;
  const candidates = eligibleHolderLots(pilot, issuerPubkey, holderId, holderPubkey);
  for (const {lot, matching, movable} of candidates) {
    if (left <= 0) break;
    const take = Math.min(left, movable);
    if (!(take > 0)) continue;
    let deduct = take;
    for (const s of matching) {
      if (deduct <= 0) break;
      const sub = Math.min(s.units, deduct);
      s.units -= sub;
      deduct -= sub;
    }
    for (const [gid, holders] of Object.entries(lot.cover || {})) {
      const curCov = holders[holderId] ?? 0;
      if (!(curCov > 0)) continue;
      const extinguished = Math.min(take, curCov);
      holders[holderId] = curCov - extinguished;
      const g = pilot.s.guarantees?.[gid];
      if (g) {
        g.portable ??= {origin_deal_id: g.terms.origin_deal_id, seeded: true, initial_covered: 0, extinguished: 0, relinquished: {}};
        g.portable.extinguished = (g.portable.extinguished ?? 0) + extinguished;
      }
    }
    cleanZeroSlices(lot);
    left -= take;
    retiredTotal += take;
  }
  assertPortableConservation(pilot);
  return retiredTotal;
}

// Pure preview of portable backing moving on a transfer of `amount` from `(issuer -> payer)` to `payee`.
// Does NOT mutate `pilot.s`.
export function previewPortableTransfer(pilot, issuerId, payerId, amount, {ledger = null} = {}) {
  const A = pilot.s.participants?.[issuerId], B = pilot.s.participants?.[payerId];
  if (!A?.pubkey || !B?.pubkey || !pilot.s.origin_lots) return null;
  // Project any unapplied redemptions on A->B before previewing.
  const k = edgeKey(A.pubkey, B.pubkey);
  const appliedRed = pilot.s.origin_lots_meta?.redeemed_by_edge?.[k] ?? 0;
  const liveRed = Array.isArray(ledger)
    ? ledger.filter(l => l.issuer_pubkey === A.pubkey && l.recipient_pubkey === B.pubkey).reduce((s, l) => s + (Number(l.redeemed) || 0), 0)
    : appliedRed;
  let unappliedRed = Math.max(0, liveRed - appliedRed);

  // Check whether B holds ANY unclaimed portable cover on A across active guarantees.
  const activePortableOnA = Object.values(pilot.s.guarantees || {})
    .filter(g => isPortableGuarantee(g) && (pilot.guarantees ? pilot.guarantees.sweep(g).state : g.state) === 'active' && g.issuer === issuerId);
  if (!activePortableOnA.length) return null;
  const activeIds = new Set(activePortableOnA.map(g => g.id));

  const candidates = eligibleHolderLots(pilot, A.pubkey, payerId, B.pubkey);
  // Check if B holds > 0 active portable cover on A at all (after projecting unapplied redemptions).
  let totalHeldPortableOnA = 0;
  const simLots = [];
  for (const {lot, movable} of candidates) {
    const consumeRed = Math.min(unappliedRed, movable);
    unappliedRed -= consumeRed;
    const remMovable = movable - consumeRed;
    const remCov = {};
    for (const [gid, holders] of Object.entries(lot.cover || {})) {
      if (!activeIds.has(gid)) continue;
      const c0 = holders[payerId] ?? 0;
      const afterRed = Math.max(0, c0 - Math.min(consumeRed, c0));
      if (afterRed > 0) { remCov[gid] = afterRed; totalHeldPortableOnA += afterRed; }
    }
    if (remMovable > 0) simLots.push({lot, movable: remMovable, remCov});
  }
  if (!(totalHeldPortableOnA > 0)) return null;

  let left = Math.max(0, amount);
  const movedByGuarantee = new Map();
  for (const {remCov} of simLots) for (const gid of Object.keys(remCov)) if (!movedByGuarantee.has(gid)) movedByGuarantee.set(gid, 0);
  let movingCoveredDebt = 0;
  for (const {movable, remCov} of simLots) {
    if (left <= 0) break;
    const take = Math.min(left, movable);
    let lotSum = 0;
    for (const [gid, availCov] of Object.entries(remCov)) {
      const mv = Math.min(take, availCov);
      if (mv > 0) {
        movedByGuarantee.set(gid, (movedByGuarantee.get(gid) ?? 0) + mv);
        lotSum += mv;
      }
    }
    movingCoveredDebt += Math.min(take, lotSum);
    left -= take;
  }
  return buildPortableTransferSummary(pilot, movedByGuarantee, movingCoveredDebt);
}

function buildPortableTransferSummary(pilot, movedByGuarantee, movingCoveredDebt) {
  const guarantees = [];
  for (const [gid, moved] of movedByGuarantee.entries()) {
    const g = pilot.s.guarantees?.[gid];
    if (!g || !isPortableGuarantee(g)) continue;
    const st = pilot.guarantees ? pilot.guarantees.sweep(g).state : g.state;
    if (st !== 'active' && !(moved > 0)) continue;
    guarantees.push({
      guarantee_id: g.id,
      backer_id: g.backer,
      backer: pilot.s.participants?.[g.backer]?.handle ?? g.backer,
      scope: 'current_holder_of_deal',
      origin_deal_id: g.terms.origin_deal_id,
      moving_covered_amount: moved,
      expires_at: g.terms.expires_at,
    });
  }
  if (!guarantees.length) return null;
  guarantees.sort((a, b) => cmpStr(a.guarantee_id, b.guarantee_id));
  return {
    follows_transfer: true,
    moving_covered_amount: movingCoveredDebt,
    guarantees,
  };
}

// Apply newly appended journal entries (`out` from journal.mjs appendEntries) in exact seq order.
// Idempotent via `s.origin_lots_meta.last_seq`.
export function applyJournalEntriesToLots(pilot, entries) {
  if (!entries?.length) return;
  ensureOriginLots(pilot.s);
  const meta = pilot.s.origin_lots_meta;
  const flushPendingOut = () => {
    const p = meta.pending_transfer_out;
    if (!p) return;
    delete meta.pending_transfer_out;
    retireHolderLots(pilot, {issuerPubkey: p.issuer_pubkey, holderPubkey: p.from_pubkey, amount: p.amount});
  };
  const sorted = [...entries].filter(e => Number.isSafeInteger(e?.seq) && e.seq > meta.last_seq).sort((a, b) => a.seq - b.seq);
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    if (e.seq <= meta.last_seq) continue;
    if (e.kind === 'transfer_in' && meta.pending_transfer_out) {
      const p = meta.pending_transfer_out;
      if (p.ref === e.ref && p.issuer_pubkey === e.issuer_pubkey && p.amount === e.delta) {
        delete meta.pending_transfer_out;
        const summary = consumeTransferLots(pilot, {
          issuerPubkey: e.issuer_pubkey,
          fromPubkey: p.from_pubkey,
          toPubkey: e.recipient_pubkey,
          amount: e.delta,
          ref: e.ref,
        });
        const tr = e.ref ? pilot.s.transfers?.[e.ref] : null;
        if (tr && summary) tr.portable_backing_at_transfer = summary;
        meta.last_seq = e.seq;
        continue;
      }
      flushPendingOut();
    } else if (meta.pending_transfer_out) {
      flushPendingOut();
    }

    if (e.kind === 'issue' || e.kind === 'backfill') {
      createIssueLot(pilot, e);
      meta.last_seq = e.seq;
    } else if (e.kind === 'transfer_out') {
      // Paired with the immediately following `transfer_in` of the same transfer `ref` (or the next appendEntries call).
      const next = sorted[i + 1];
      if (next && next.kind === 'transfer_in' && next.ref === e.ref && next.issuer_pubkey === e.issuer_pubkey && next.delta === -e.delta) {
        const summary = consumeTransferLots(pilot, {
          issuerPubkey: e.issuer_pubkey,
          fromPubkey: e.recipient_pubkey,
          toPubkey: next.recipient_pubkey,
          amount: next.delta,
          ref: e.ref,
        });
        const tr = e.ref ? pilot.s.transfers?.[e.ref] : null;
        if (tr && summary) tr.portable_backing_at_transfer = summary;
        meta.last_seq = next.seq;
        i += 1;
      } else {
        meta.pending_transfer_out = {ref: e.ref, issuer_pubkey: e.issuer_pubkey, from_pubkey: e.recipient_pubkey, amount: -e.delta, seq: e.seq};
        meta.last_seq = e.seq;
      }
    } else if (e.kind === 'transfer_in') {
      // Unpaired standalone transfer_in creates an uncovered lot so edge reconciliation stays exact.
      createIssueLot(pilot, {...e, ref: e.ref ? `tin_${e.seq}` : null});
      meta.last_seq = e.seq;
    } else if (e.kind === 'setoff') {
      retireHolderLots(pilot, {issuerPubkey: e.issuer_pubkey, holderPubkey: e.recipient_pubkey, amount: -e.delta});
      meta.last_seq = e.seq;
    } else {
      meta.last_seq = e.seq;
    }
  }
}

// Migrate / rebuild origin lots if state has journaled deals/entries past `origin_lots_meta.last_seq`.
// Returns true iff `pilot.s` changed.
export function migrateOriginLots(pilot) {
  let changed = ensureOriginLots(pilot.s);
  const meta = pilot.s.origin_lots_meta;
  const maxSeq = pilot.s.counters?.edge_seq ?? 0;
  if (meta.last_seq >= maxSeq) return changed;

  // Collect all available entries > meta.last_seq across edges (or tail) in seq order.
  const bySeq = new Map();
  for (const k of Object.keys(pilot.s.edges || {})) {
    const [ik, rk] = k.split('>');
    const list = edgeEntries(pilot, k, {afterSeq: meta.last_seq});
    for (const e of list) if (e.seq > meta.last_seq && !bySeq.has(e.seq)) {
      bySeq.set(e.seq, {...e, issuer_pubkey: ik, recipient_pubkey: rk});
    }
  }
  for (const e of pilot.s.edge_log_tail || []) {
    if (Number.isSafeInteger(e?.seq) && e.seq > meta.last_seq && !bySeq.has(e.seq)) bySeq.set(e.seq, e);
  }
  if (bySeq.size > 0) {
    const ordered = [...bySeq.values()].sort((a, b) => a.seq - b.seq);
    applyJournalEntriesToLots(pilot, ordered);
    changed = true;
  } else if (meta.last_seq < maxSeq) {
    // If no entries exist (e.g. empty legacy fixture), align cursor only when edge_seq is 0.
    if (maxSeq === 0) { meta.last_seq = 0; }
  }
  return changed;
}

// Sync tracker redemptions (`amount_redeemed`) into FIFO lot retirement.
// Returns true iff any redemption delta was newly applied.
export function syncOriginLotRedemptions(pilot, ledger = null, {onlyIfPortable = false} = {}) {
  if (!ledger || !Array.isArray(ledger)) return false;
  if (onlyIfPortable && !Object.values(pilot.s.guarantees || {}).some(isPortableGuarantee)) return false;
  ensureOriginLots(pilot.s);
  const redMap = pilot.s.origin_lots_meta.redeemed_by_edge;
  let changed = false;
  for (const l of ledger) {
    const red = Number(l.redeemed) || 0;
    if (!(red > 0)) continue;
    const k = edgeKey(l.issuer_pubkey, l.recipient_pubkey);
    const prev = redMap[k] ?? 0;
    if (red > prev) {
      const hasLots = Object.values(pilot.s.origin_lots).some(lot => lot.issuer_pubkey === l.issuer_pubkey);
      if (!hasLots && onlyIfPortable) continue;
      retireHolderLots(pilot, {issuerPubkey: l.issuer_pubkey, holderPubkey: l.recipient_pubkey, amount: red - prev});
      redMap[k] = red;
      changed = true;
    }
  }
  return changed;
}

export function applySubmittedRedemption(pilot, issuerPubkey, recipientPubkey, newTotalRedeemed) {
  ensureOriginLots(pilot.s);
  const k = edgeKey(issuerPubkey, recipientPubkey);
  const redMap = pilot.s.origin_lots_meta.redeemed_by_edge;
  const prev = redMap[k] ?? 0;
  if (Number.isSafeInteger(newTotalRedeemed) && newTotalRedeemed > prev) {
    retireHolderLots(pilot, {issuerPubkey, holderPubkey: recipientPubkey, amount: newTotalRedeemed - prev});
    redMap[k] = newTotalRedeemed;
    return true;
  }
  return false;
}

// Seed an accepted `current_holder_of_deal` guarantee `g` on its `origin_deal_id`.
// Safe to call at `accept()` (when `origin_deal_id` may or may not have issued its note yet) and on `note_issued`.
export function seedPortableGuarantee(pilot, g, {nowIso = null} = {}) {
  if (!isPortableGuarantee(g) || !g.acceptance) return;
  ensureOriginLots(pilot.s);
  const dealId = g.terms.origin_deal_id;
  g.portable ??= {origin_deal_id: dealId, seeded: false, initial_covered: 0, extinguished: 0, relinquished: {}};
  if (g.portable.seeded) return;
  const d = pilot.s.deals?.[dealId];
  if (!d || d.status !== 'note_issued' || d.credit_note?.state !== 'recorded') return;
  let lot = pilot.s.origin_lots[dealId];
  if (!lot) {
    // Seed lot if a deal was marked note_issued before lots existed.
    const ik = d.credit_note.issuer_pubkey ?? d.agreement?.terms?.payer?.pubkey;
    const rk = d.credit_note.recipient_pubkey ?? d.agreement?.terms?.payee?.pubkey;
    const face = d.credit_note.amount ?? d.agreement?.terms?.price?.amount ?? 0;
    if (!ik || !rk || !(face > 0)) return;
    lot = {
      lot_id: dealId, origin_deal_id: dealId, issuer_id: d.payer, original_creditor_id: d.payee,
      issuer_pubkey: ik, created_seq: d.journal_seq ?? 0, face,
      slices: [{holder_id: d.payee, holder_pubkey: rk, units: face}], cover: {},
    };
    pilot.s.origin_lots[dealId] = lot;
  }
  const at = nowIso ?? new Date(pilot.now()).toISOString();
  if (g.portable.relinquished?.[g.creditor]) {
    g.portable.seeded = true;
    g.portable.initial_covered = 0;
    g.portable.seeded_at = at;
    return;
  }
  const creditorUnits = lot.slices.filter(s => s.holder_id === g.creditor).reduce((a, s) => a + s.units, 0);
  // Subtract any units of this lot already consumed by honored calls on other guarantees for this creditor.
  const honoredOnCreditor = Object.values(pilot.s.guarantees || {})
    .filter(x => isPortableGuarantee(x) && x.terms.origin_deal_id === dealId)
    .reduce((a, x) => a + (x.calls || []).filter(c => (c.state === 'honored' || c.state === 'issuing') && (c.holder ?? x.creditor) === g.creditor)
      .reduce((s, c) => s + c.amount, 0), 0);
  const availOriginUnits = Math.max(0, creditorUnits - honoredOnCreditor);
  const initial = Math.min(g.terms.cap.amount, availOriginUnits);
  if (initial > 0) {
    (lot.cover[g.id] ??= {})[g.creditor] = initial;
  }
  g.portable.seeded = true;
  g.portable.initial_covered = initial;
  g.portable.seeded_at = at;
  assertPortableConservation(pilot, g);
}

export function activatePortableGuaranteesForDeal(pilot, dealId) {
  for (const g of Object.values(pilot.s.guarantees || {})) {
    if (isPortableGuarantee(g) && g.terms.origin_deal_id === dealId && g.acceptance && (g.state === 'active' || g.state === 'expired')) {
      seedPortableGuarantee(pilot, g);
    }
  }
}

export function holderLotUnits(pilot, dealId, holderId) {
  const lot = pilot.s.origin_lots?.[dealId];
  if (!lot || !holderId) return 0;
  return lot.slices.filter(s => s.holder_id === holderId).reduce((a, s) => a + s.units, 0);
}

export function holderUnclaimedCovered(pilot, g, holderId) {
  if (!isPortableGuarantee(g) || !holderId) return 0;
  const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
  return lot?.cover?.[g.id]?.[holderId] ?? 0;
}

export function totalUnclaimedCovered(pilot, g) {
  if (!isPortableGuarantee(g)) return 0;
  const holders = pilot.s.origin_lots?.[g.terms.origin_deal_id]?.cover?.[g.id];
  if (!holders) return 0;
  return Object.values(holders).reduce((a, v) => a + v, 0);
}

export function activeCoveredHolders(pilot, g) {
  if (!isPortableGuarantee(g)) return [];
  const holders = pilot.s.origin_lots?.[g.terms.origin_deal_id]?.cover?.[g.id];
  if (!holders) return [];
  return Object.entries(holders).filter(([, u]) => u > 0).map(([id, units]) => ({id, units}));
}

export function reservePortableCall(pilot, g, holderId, amount) {
  const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
  const cur = lot?.cover?.[g.id]?.[holderId] ?? 0;
  if (!lot || cur < amount) throw new Error(`portable conservation violation: holder ${holderId} has ${cur} unclaimed covered units, cannot reserve ${amount}`);
  lot.cover[g.id][holderId] = cur - amount;
  cleanZeroSlices(lot);
}

export function restoreLapsedPortableCall(pilot, g, c) {
  if (!isPortableGuarantee(g)) return 0;
  const holderId = c.holder ?? g.creditor;
  const reserved = Number.isSafeInteger(c.reserved_units) ? c.reserved_units : c.amount;
  if (!(reserved > 0)) return 0;
  const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
  if (!lot || g.portable?.relinquished?.[holderId]) {
    if (g.portable) g.portable.extinguished = (g.portable.extinguished ?? 0) + reserved;
    return 0;
  }
  const sliceUnits = holderLotUnits(pilot, g.terms.origin_deal_id, holderId);
  const stillClaimed = lotClaimedUnitsForHolder(pilot, lot, holderId); // `c.state` is already 'lapsed', so excluded
  const curUnclaimed = lot.cover?.[g.id]?.[holderId] ?? 0;
  const maxByUnits = Math.max(0, sliceUnits - stillClaimed - curUnclaimed);
  const claimedTotal = (g.calls || []).filter(x => CLAIMING.has(x.state)).reduce((a, x) => a + x.amount, 0);
  const maxByCap = Math.max(0, g.terms.cap.amount - claimedTotal - totalUnclaimedCovered(pilot, g));
  const restored = Math.max(0, Math.min(reserved, maxByUnits, maxByCap));
  if (restored > 0) {
    (lot.cover[g.id] ??= {})[holderId] = curUnclaimed + restored;
  }
  if (reserved - restored > 0 && g.portable) {
    g.portable.extinguished = (g.portable.extinguished ?? 0) + (reserved - restored);
  }
  assertPortableConservation(pilot, g);
  return restored;
}

export function relinquishHolderCover(pilot, g, holderId, {signature, at, voidedCalls = [], voidedAmount = 0} = {}) {
  if (!isPortableGuarantee(g)) return 0;
  g.portable ??= {origin_deal_id: g.terms.origin_deal_id, seeded: false, initial_covered: 0, extinguished: 0, relinquished: {}};
  const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
  const unclaimed = lot?.cover?.[g.id]?.[holderId] ?? 0;
  if (lot?.cover?.[g.id]) {
    delete lot.cover[g.id][holderId];
    cleanZeroSlices(lot);
  }
  const totalRelinquished = unclaimed + voidedAmount;
  const prev = g.portable.relinquished?.[holderId]?.units ?? 0;
  (g.portable.relinquished ??= {})[holderId] = {
    units: prev + totalRelinquished,
    at,
    signature,
    ...(voidedCalls.length ? {calls_released: voidedCalls} : {}),
  };
  assertPortableConservation(pilot, g);
  return unclaimed;
}

// Fail-closed reconciliation check for `(g.issuer, holderId)` against `ledger`, journal index, and `s.origin_lots`.
export function reconciledLotForHolder(pilot, g, holderId, ledger) {
  if (!isPortableGuarantee(g) || !ledger || !Array.isArray(ledger)) return false;
  if (pilot.edgeIndexGap) return false;
  const A = pilot.s.participants?.[g.issuer], H = pilot.s.participants?.[holderId];
  if (!A || !H) return false;
  // Unresolved transfer (`outcome_unknown` or `inconsistent`) touching `(issuer, holder)` fails closed.
  for (const t of Object.values(pilot.s.transfers || {})) {
    if (!UNRESOLVED_TRANSFER.has(t?.state) || t.issuer?.id !== A.id) continue;
    if (t.payer?.id === H.id || t.payee?.id === H.id) return false;
  }
  const iks = pilot.keysOf(A), hks = pilot.keysOf(H);
  for (const ik of iks) {
    for (const hk of hks) {
      const k = edgeKey(ik, hk);
      if (edgeEntries(pilot, k).partial) return false;
      const row = ledger.find(l => l.issuer_pubkey === ik && l.recipient_pubkey === hk) ?? null;
      const expected = pilot.s.edges?.[k]?.expected_total ?? 0;
      const trackerTotal = row ? row.total : 0;
      if (trackerTotal !== expected) return false;
      const redeemed = row ? (Number(row.redeemed) || 0) : 0;
      const appliedRed = pilot.s.origin_lots_meta?.redeemed_by_edge?.[k] ?? 0;
      if (redeemed < appliedRed) return false;
      const expectedOutstanding = Math.max(0, expected - appliedRed);
      const lotUnitsOnEdge = Object.values(pilot.s.origin_lots || {})
        .filter(lot => lot.issuer_pubkey === ik)
        .reduce((sum, lot) => sum + lot.slices.filter(s => s.holder_id === H.id && (s.holder_pubkey === hk || (!s.holder_pubkey && hk === H.pubkey))).reduce((a, s) => a + s.units, 0), 0);
      if (lotUnitsOnEdge !== expectedOutstanding) return false;
    }
  }
  return true;
}

// Strict Conservation Invariant:
// For every `current_holder_of_deal` guarantee `g`:
//   sum_over_all_holders(unclaimed_covered[h]) + sum_over_claiming_calls(call.amount) <= g.terms.cap.amount
export function assertPortableConservation(pilot, targetG = null) {
  const gs = targetG ? [targetG] : Object.values(pilot.s.guarantees || {});
  for (const g of gs) {
    if (!isPortableGuarantee(g)) continue;
    const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
    const holders = lot?.cover?.[g.id] ?? {};
    let unclaimedSum = 0;
    for (const [hid, u] of Object.entries(holders)) {
      if (!Number.isSafeInteger(u) || u < 0) {
        throw new Error(`portable conservation invariant failed on ${g.id}: invalid covered units ${u} for ${hid}`);
      }
      const sliceU = lot ? lot.slices.filter(s => s.holder_id === hid).reduce((a, s) => a + s.units, 0) : 0;
      if (u > sliceU) {
        throw new Error(`portable conservation invariant failed on ${g.id}: holder ${hid} covered (${u}) > lot units (${sliceU})`);
      }
      unclaimedSum += u;
    }
    const claimedSum = (g.calls || []).filter(c => CLAIMING.has(c.state)).reduce((a, c) => a + c.amount, 0);
    if (unclaimedSum + claimedSum > g.terms.cap.amount) {
      throw new Error(`portable conservation invariant failed on ${g.id}: unclaimed (${unclaimedSum}) + claimed (${claimedSum}) > cap (${g.terms.cap.amount})`);
    }
    if (g.portable?.seeded && Number.isSafeInteger(g.portable.initial_covered)) {
      const ext = g.portable.extinguished ?? 0;
      const rel = Object.values(g.portable.relinquished ?? {}).reduce((a, r) => a + (r?.units ?? 0), 0);
      if (unclaimedSum + claimedSum + ext + rel > g.portable.initial_covered) {
        throw new Error(`portable conservation invariant failed on ${g.id}: total accounted (${unclaimedSum + claimedSum + ext + rel}) > initial_covered (${g.portable.initial_covered})`);
      }
    }
  }
}

export {UNHONORED_OR_ISSUING};
