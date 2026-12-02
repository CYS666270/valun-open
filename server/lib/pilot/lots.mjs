// Origin-lot & covered-unit ledger for opt-in portable deal guarantees (#195b, protocol valun-guarantee/2 or /3,
// scope 'current_holder_of_deal').
//
// The Basis tracker records aggregate cumulative edges (issuer_pubkey > recipient_pubkey), not origin lots.
// This ledger persists origin lots in `s.origin_lots` (with replay cursors in `s.origin_lots_meta`), seeded
// deterministically on every confirmed note issuance (`issue` / `backfill` in journal.mjs) and updated atomically
// once per journal sequence (`transfer_out` + `transfer_in`, `setoff`) and tracker redemption.
//
// FIFO & Conservation rules:
//   1. Each issued note creates a lot `{lot_id, origin_deal_id, issuer_id, original_creditor_id, issuer_pubkey,
//      created_seq, face, slices: [{holder_id, holder_pubkey, units, cover?: {[vg_id]: units}}],
//      cover: {[vg_id]: {[holder_id]: units}}}`. `cover[g][h]` is holder h's unclaimed cover from g on the lot (what every
//      reader counts); each of h's slices (its units under one key) carries its part of it, and the parts add up to it
//      (red-team RT-M2: cover is bound to the key its units sit under; see "cover on slices" below).
//   2. Accepting a `current_holder_of_deal` guarantee `g` on `origin_deal_id` assigns
//      `initial_covered = min(g.terms.cap.amount, unpaid origin units held by the creditor)` to `(g.id, creditor)`
//      at acceptance (or on note issuance if `g` was accepted before `origin_deal_id` issued its note).
//   3. Confirmed transfers (`sender -> recipient` of `amount` on `issuer`) consume `sender`'s movable lots on `issuer`
//      in deterministic FIFO order (`created_seq` ascending, then `lot_id` lexicographically). Within each slice taken,
//      unclaimed covered units move FIRST (`moved = min(free units taken from the slice, the slice's cover from g)`):
//      cover moves only from the slices the transfer takes, never from the sender's units under another key.
//   4. Confirmed set-offs and redemptions retire `holder`'s movable units in the same deterministic FIFO order and
//      EXTINGUISH retired covered units (`extinguished = min(retired_from_lot, holder_unclaimed_covered[g])`),
//      never refilling cover onto remaining or future units. Where portable cover exists, redemptions the tracker
//      shows are applied before a later transfer or set-off moves units (core.mjs).
//   5. Claimed units sit on particular slices, recorded on the call (`lot_units`: lot, issuer key, holder key, units),
//      for portable calls and for deal-mode calls naming a lot's deal. Paid (issuing, honored) units never move; a
//      portable call's stay with its caller; an open deal-mode call's stay while the lot carries portable cover that
//      could move with them. The holds for backers and for open calls sit on exactly those tracker edges, so the
//      tracker never moves what the ledger keeps. A deal-mode payment extinguishes the portable cover of what it paid.
//   6. A movement the tracker has recorded is never refused or dropped: held units move or retire when nothing else is
//      left (the claims recording them shrink), and units the ledger lacks become an uncovered lot of the recipient;
//      both raise an alarm.
//   7. A journal entry or redemption is applied all or nothing and never throws (the payment ledger and startup must
//      not stop on this one); a pair whose lots then do not reconcile has no portable cover (fail closed).
//   8. Conservation, for every `current_holder_of_deal` guarantee:
//      `sum_over_holders(unclaimed_covered[h]) + sum_over_claiming_calls(call.amount) <= g.terms.cap.amount`, and
//      unclaimed + claiming + extinguished + relinquished <= initial_covered. A call restores cover at most once.
import {edgeEntries, edgeKey, journalCheckpoint, journalReadable} from './journal.mjs';

const CLAIMING = new Set(['open', 'issuing', 'failed', 'honored']);
const UNHONORED_OR_ISSUING = new Set(['open', 'failed', 'issuing']);
const OPEN_CALL = new Set(['open', 'failed']);          // claimed, not paid
const PAID_CALL = new Set(['issuing', 'honored']);      // paid or being paid: in paidOnPair, so held for backers
const UNRESOLVED_TRANSFER = new Set(['outcome_unknown', 'inconsistent']);
const DEAL_RE = /^vd_[0-9a-f]{16}$/;
const CALL_RE = /^vgc_[0-9a-f]{16}$/;
const DEAL_MODE = 'issuer_payment_for_deals';           // guarantees.mjs COVERS_DEALS (guarantees.mjs imports this module)

const cmpStr = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
// Fix inbox #139: a call subrogated to its backer moved the units it paid for to the backer (consumeSubrogationLots):
// it claims nothing of any holder's units any more (it still counts toward its guarantee's cap and the deal's face).
const subrogatedWhole = c => (c.subrogated_amount ?? 0) >= c.amount;
const lotOrder = (a, b) => (a.created_seq - b.created_seq) || cmpStr(a.lot_id, b.lot_id);
const total = xs => xs.reduce((a, x) => a + x, 0);
const bump = (map, k, n) => map.set(k, (map.get(k) ?? 0) + n);
const guaranteesOf = pilot => Object.values(pilot.s.guarantees || {});
const callHolder = (g, c) => c.holder ?? g.creditor;
const unitsOf = (lot, holderId) => total(lot.slices.filter(s => s.holder_id === holderId).map(s => s.units));
const honorCall = (pilot, id) => {
  if (typeof id !== 'string' || !CALL_RE.test(id)) return null;
  for (const g of guaranteesOf(pilot)) {
    const c = (g.calls || []).find(x => x.id === id);
    if (c) return {g, c};
  }
  return null;
};

export function isPortableGuarantee(g) {
  return (g?.terms?.protocol === 'valun-guarantee/2' || g?.terms?.protocol === 'valun-guarantee/3') && g?.terms?.scope === 'current_holder_of_deal';
}
const isDealModeGuarantee = g => g?.terms?.covers === DEAL_MODE;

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

// Something the ledger had to do that no ordinary operation should cause: a log line and an audit line, never a throw.
function alarm(pilot, message) {
  pilot.log?.(`Pilot: ALARM: portable lot ledger: ${message}`);
  try { pilot.store?.audit?.({type: 'guarantee.lot_ledger_alarm', message}); } catch { /* the log line stands */ }
}

// ---------- claims on lots ----------

// What claiming calls take of the deal lot `lot`: portable calls on its origin deal (by call.holder) and deal-mode calls
// naming it (by the guarantee's creditor). `units`: what each takes of the holder's units of this lot (its recorded
// slices; a call that recorded none, its amount); `claimed`: what it claims of them; `parts`: those slices (null: none
// recorded).
export function lotClaims(pilot, lot) {
  const dealId = lot?.origin_deal_id;
  if (!dealId) return [];
  const out = [];
  for (const g of guaranteesOf(pilot)) {
    const portable = isPortableGuarantee(g);
    if (portable ? g.terms.origin_deal_id !== dealId : !(isDealModeGuarantee(g) && g.terms.deals?.includes(dealId))) continue;
    for (const c of g.calls || []) {
      if (!CLAIMING.has(c.state) || subrogatedWhole(c)) continue;
      const parts = Array.isArray(c.lot_units) ? c.lot_units.filter(p => p.lot_id === lot.lot_id) : null;
      const units = parts ? total(parts.map(p => p.units)) : c.amount;
      out.push({g, c, portable, holder: callHolder(g, c), units, claimed: portable ? c.amount : units, parts});
    }
  }
  return out;
}

// Whether portable cover of `lot` could follow its units to another holder: an active portable guarantee of its deal with
// unclaimed cover, or one with claiming calls.
export function lotCarriesCover(pilot, lot) {
  const dealId = lot?.origin_deal_id;
  return !!dealId && guaranteesOf(pilot).some(g => isPortableGuarantee(g) && g.terms.origin_deal_id === dealId
    && ((g.state === 'active' && Object.values(lot.cover?.[g.id] ?? {}).some(u => u > 0)) || (g.calls || []).some(c => CLAIMING.has(c.state))));
}

// Units of `lot` held by `holderId` that claiming calls claim, portable and deal-mode (G4, G5).
export function lotClaimedUnitsForHolder(pilot, lot, holderId) {
  if (!lot?.origin_deal_id || !holderId) return 0;
  return total(lotClaims(pilot, lot).filter(k => k.holder === holderId).map(k => k.claimed));
}

// The holder's slices of `lot`, those on keys it no longer uses first (fix inbox #216: they cannot move by transfer),
// then by key.
function pastKeyFirst(pilot, lot, holderId) {
  const current = pilot.s.participants?.[holderId]?.pubkey ?? null;
  return lot.slices.filter(s => s.holder_id === holderId)
    .sort((a, b) => Number(a.holder_pubkey === current) - Number(b.holder_pubkey === current) || cmpStr(a.holder_pubkey ?? '', b.holder_pubkey ?? ''));
}

// How many units of each of the holder's slices `claims` take: their recorded slices first, then claims that recorded
// none, on past keys first. Never more than a slice holds.
function placeClaims(pilot, lot, holderId, claims) {
  const slices = pastKeyFirst(pilot, lot, holderId), taken = new Map(slices.map(s => [s, 0]));
  const put = (s, n) => { const k = Math.max(0, Math.min(n, s.units - taken.get(s))); taken.set(s, taken.get(s) + k); return k; };
  let unplaced = 0;
  for (const k of claims) {
    if (!k.parts) { unplaced += k.units; continue; }
    for (const p of k.parts) {
      const s = slices.find(x => x.holder_pubkey === p.holder_pubkey) ?? slices.find(x => !x.holder_pubkey);
      if (s) put(s, p.units);
    }
  }
  for (const s of slices) { if (!(unplaced > 0)) break; unplaced -= put(s, unplaced); }
  return taken;
}

// Units of each of the holder's slices that may not move (rule 5). `except`: a call whose own units are moving (a
// subrogation of it, consumeSubrogationLots).
function frozenBySlice(pilot, lot, holderId, except = null) {
  if (!lot.origin_deal_id) return new Map();
  const carried = lotCarriesCover(pilot, lot);
  const frozen = lotClaims(pilot, lot).filter(k => k.holder === holderId && k.c !== except && (k.portable || PAID_CALL.has(k.c.state) || carried));
  return placeClaims(pilot, lot, holderId, frozen);
}

// The slices a new claim of `amount` by `holderId` on `lot` takes, from units no claim takes yet, past keys first:
// [{lot_id, issuer_pubkey, holder_pubkey, units}], at most `amount` in all.
export function claimSlices(pilot, lot, holderId, amount, {except = null} = {}) {
  if (!lot || !(amount > 0)) return [];
  const taken = placeClaims(pilot, lot, holderId, lotClaims(pilot, lot).filter(k => k.holder === holderId && k.c !== except));
  const out = [];
  let left = amount;
  for (const s of pastKeyFirst(pilot, lot, holderId)) {
    if (!(left > 0)) break;
    const n = Math.min(left, s.units - taken.get(s));
    if (n > 0) { out.push({lot_id: lot.lot_id, issuer_pubkey: lot.issuer_pubkey, holder_pubkey: s.holder_pubkey, units: n}); left -= n; }
  }
  return out;
}

// ---------- holds on tracker edges (G6, G9) ----------

// What paid claims (issuing, honored; part of paidOnPair, so held for backers) recorded on each tracker edge of the
// (issuer, holder) pair: Map edge key -> units.
export function paidSliceHolds(pilot, issuerId, holderId) {
  const out = new Map();
  for (const g of guaranteesOf(pilot)) {
    if (g.issuer !== issuerId) continue;
    for (const c of g.calls || []) {
      if (!PAID_CALL.has(c.state) || callHolder(g, c) !== holderId || subrogatedWhole(c)) continue;
      for (const p of c.lot_units || []) bump(out, edgeKey(p.issuer_pubkey, p.holder_pubkey), p.units);
    }
  }
  return out;
}

// What open (open, failed) calls hold of the pair's notes, besides what is held for backers: every open portable call's
// units, and an open deal-mode call's on lots that carry portable cover. {total, byEdge}. `issuing` and `honored` calls
// are counted in GuaranteeBook.paidOnPair -> Pilot.heldForBackers, so they are not counted again here.
function openHolds(pilot, issuerId, holderId) {
  const byEdge = new Map();
  let sum = 0;
  const hold = p => { bump(byEdge, edgeKey(p.issuer_pubkey, p.holder_pubkey), p.units); sum += p.units; };
  for (const g of guaranteesOf(pilot)) {
    const portable = isPortableGuarantee(g);
    if (g.issuer !== issuerId || !(portable || isDealModeGuarantee(g))) continue;
    for (const c of g.calls || []) {
      if (!OPEN_CALL.has(c.state) || callHolder(g, c) !== holderId) continue;
      if (portable) {
        if (Array.isArray(c.lot_units)) c.lot_units.forEach(hold);
        else sum += c.amount;
        continue;
      }
      for (const p of c.lot_units || []) if (lotCarriesCover(pilot, pilot.s.origin_lots?.[p.lot_id])) hold(p);
    }
  }
  return {total: sum, byEdge};
}

export function portableOpenCallHold(pilot, issuerId, holderId) {
  if (!issuerId || !holderId || issuerId === holderId) return 0;
  return openHolds(pilot, issuerId, holderId).total;
}
// Wave 39: every issuer portableOpenCallHold can be more than 0 for, whatever the holder: the issuer of a guarantee with
// an open or failed call (openHolds counts no other). One pass, so a read over many edges (Pilot.clearingSnapshot) reads
// the hold only for these issuers.
export function portableOpenCallIssuers(pilot) {
  const out = new Set();
  for (const g of guaranteesOf(pilot)) if ((g.calls || []).some(c => OPEN_CALL.has(c.state))) out.add(g.issuer);
  return out;
}

// Fix inbox #271 (M-122): the calls behind the two holds on what `holderId` holds of `issuerId`'s note, each counted as
// its hold counts it: a paid call (issuing, honored) for what of it is not subrogated yet (GuaranteeBook.paidOnPair:
// held_for_backers), an open call (open, failed) as openHolds counts it (held_for_open_call). [{g, c, frozen_as, units}],
// the oldest call first.
export function freezingCalls(pilot, issuerId, holderId) {
  const out = [];
  if (!issuerId || !holderId || issuerId === holderId) return out;
  for (const g of guaranteesOf(pilot)) {
    if (g.issuer !== issuerId) continue;
    const portable = isPortableGuarantee(g);
    for (const c of g.calls || []) {
      if (callHolder(g, c) !== holderId) continue;
      let units = 0, as = null;
      if (PAID_CALL.has(c.state)) {
        units = Math.max(0, (c.amount ?? 0) - (c.subrogated_amount ?? 0));
        as = 'held_for_backers';
      } else if (OPEN_CALL.has(c.state) && portable) {
        units = Array.isArray(c.lot_units) ? total(c.lot_units.map(p => p.units)) : c.amount;
        as = 'held_for_open_call';
      } else if (OPEN_CALL.has(c.state) && isDealModeGuarantee(g)) {
        units = total((c.lot_units || []).filter(p => lotCarriesCover(pilot, pilot.s.origin_lots?.[p.lot_id])).map(p => p.units));
        as = 'held_for_open_call';
      }
      if (units > 0) out.push({g, c, frozen_as: as, units});
    }
  }
  return out.sort((a, b) => cmpStr(a.c.called_at ?? '', b.c.called_at ?? '') || cmpStr(a.c.id, b.c.id));
}

// Spreads a hold of `amount` over a pair's edges ([{edge, room}], in the order they fill): what calls recorded on an edge
// (`bound`) stays on that edge, and the rest fills the edges in order. No edge takes more than its room.
export function allocateHold(amount, bound, edges) {
  const out = new Map();
  let left = amount;
  const put = (e, n) => { const k = Math.min(n, e.room - (out.get(e.edge) ?? 0), left); if (k > 0) { bump(out, e.edge, k); left -= k; } };
  for (const e of edges) put(e, bound.get(e.edge) ?? 0);
  for (const e of edges) put(e, left);
  return out;
}

export function portableOpenCallHoldByEdge(pilot, issuerId, holderId, ledger = null, activeNote = null) {
  if (!issuerId || !holderId || issuerId === holderId) return new Map();
  const {total: held, byEdge} = openHolds(pilot, issuerId, holderId);
  if (!(held > 0)) return new Map();
  const A = pilot.s.participants?.[issuerId], H = pilot.s.participants?.[holderId];
  if (!A || !H) return new Map();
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
  // A part recorded on no edge fills the active edge first, then the oldest.
  list.sort((x, y) => (y.act ? 1 : 0) - (x.act ? 1 : 0) || x.ts - y.ts || cmpStr(x.edge, y.edge));
  return allocateHold(held, byEdge, list.map(e => ({edge: e.edge, room: e.avail})));
}

export function portableOpenCallHoldOnEdge(pilot, k, ledger = null, activeNote = null) {
  const [i, r] = String(k).split('>'), A = pilot.byPubkey?.(i), H = pilot.byPubkey?.(r);
  if (!A || !H) return 0;
  const totalHold = portableOpenCallHold(pilot, A.id, H.id);
  if (!(totalHold > 0)) return 0;
  if (!(A.past_pubkeys?.length || H.past_pubkeys?.length)) return totalHold;
  return portableOpenCallHoldByEdge(pilot, A.id, H.id, ledger, activeNote).get(k) ?? 0;
}

// ---------- slices and cover ----------

// Adds `delta` units to the holder's slice under `holderPubkey` (made if it has none). Returns that slice.
function addSliceUnits(lot, holderId, holderPubkey, delta) {
  if (!(delta > 0)) return null;
  const cur = lot.slices.find(s => s.holder_id === holderId && s.holder_pubkey === holderPubkey)
    ?? lot.slices.find(s => s.holder_id === holderId && (!s.holder_pubkey || !holderPubkey));
  if (cur) {
    cur.units += delta;
    if (!cur.holder_pubkey && holderPubkey) cur.holder_pubkey = holderPubkey;
    return cur;
  }
  const made = {holder_id: holderId, holder_pubkey: holderPubkey ?? null, units: delta};
  lot.slices.push(made);
  return made;
}

function cleanZeroSlices(lot) {
  lot.slices = lot.slices.filter(s => s.units > 0);
  for (const s of lot.slices) {
    if (!s.cover) continue;
    for (const [gid, u] of Object.entries(s.cover)) if (!(Number.isSafeInteger(u) && u > 0)) delete s.cover[gid];
    if (!Object.keys(s.cover).length) delete s.cover;
  }
  if (lot.cover) {
    for (const [gid, holders] of Object.entries(lot.cover)) {
      for (const [hid, u] of Object.entries(holders)) if (!(u > 0)) delete holders[hid];
      if (!Object.keys(holders).length) delete lot.cover[gid];
    }
  }
}

function addExtinguished(pilot, gid, n) {
  const g = pilot.s.guarantees?.[gid];
  if (!g || !(n > 0)) return;
  g.portable ??= {origin_deal_id: g.terms.origin_deal_id, seeded: true, initial_covered: 0, extinguished: 0, relinquished: {}};
  g.portable.extinguished = (g.portable.extinguished ?? 0) + n;
}

// ---------- cover on slices (red-team RT-M2) ----------
// Portable cover is bound to the units it sits on: a slice, the holder's units of the lot under one key. lot.cover[g][h]
// stays the holder's total, as every reader counts it; slice.cover[g] is the part of it on that slice, and the parts add
// up to the total. A transfer takes cover only from the very slices whose units it takes, so units sent from the key the
// holder uses now never carry cover that sits on its units under a key it no longer uses (those cannot move: fix inbox
// #216), and cover never moves between a holder's keys. Where the parts are missing (state written before slices held
// them) or do not add up, the total is placed again, conservatively: what is missing goes on the slices under keys the
// holder no longer uses first, where a transfer cannot move it, and what is too much comes off the slice a transfer
// could move first. A holder with one slice in the lot (one key) has its whole cover there, exactly as before.

const coverIn = v => (Number.isSafeInteger(v) && v > 0 ? v : 0);
const sliceCover = (s, gid) => coverIn(s.cover?.[gid]);
function setSliceCover(s, gid, n) {
  if (n > 0) { (s.cover ??= {})[gid] = n; return; }
  if (!s.cover) return;
  delete s.cover[gid];
  if (!Object.keys(s.cover).length) delete s.cover;
}
// The holder's slices a transfer could move first (its current key's), then the others: the order cover comes off.
const movableFirst = (pilot, lot, holderId) => [...pastKeyFirst(pilot, lot, holderId)].reverse();

// Where `holderId`'s cover from `gid` sits on `lot`: Map slice -> units, its parts as recorded, placed again (above) where
// they do not add up to its total or exceed a slice's units. Changes nothing.
function placement(pilot, lot, holderId, gid) {
  const slices = pastKeyFirst(pilot, lot, holderId), want = coverIn(lot.cover?.[gid]?.[holderId]);
  const out = new Map(slices.map(s => [s, Math.min(sliceCover(s, gid), Math.max(0, s.units))]));
  let have = total([...out.values()]);
  for (const s of [...slices].reverse()) {
    if (!(have > want)) break;
    const n = Math.min(have - want, out.get(s));
    out.set(s, out.get(s) - n); have -= n;
  }
  for (const s of slices) {
    if (!(want > have)) break;
    const n = Math.min(want - have, Math.max(0, s.units) - out.get(s));
    if (n > 0) { out.set(s, out.get(s) + n); have += n; }
  }
  return out;
}
// The guarantees with cover of `holderId` on `lot`: in its total, or on one of its slices.
function coverIdsOf(lot, holderId) {
  const ids = new Set(Object.keys(lot.cover || {}).filter(gid => coverIn(lot.cover[gid]?.[holderId]) > 0));
  for (const s of lot.slices) if (s.holder_id === holderId) for (const gid of Object.keys(s.cover || {})) ids.add(gid);
  return [...ids];
}
// Records the placement of every guarantee's cover of `holderId` on its slices. A movement calls this before it changes
// any units, so that what it then takes or retires comes off the slices it was on. Returns whether a part changed.
function placeHolderCover(pilot, lot, holderId) {
  let changed = false;
  for (const gid of coverIdsOf(lot, holderId)) {
    for (const [s, n] of placement(pilot, lot, holderId, gid)) {
      if ((s.cover?.[gid] ?? 0) !== n) { setSliceCover(s, gid, n); changed = true; }
    }
  }
  return changed;
}
// Takes `n` of `holderId`'s cover from `gid` off its slices: first from `first` (Map slice -> at most this much), then
// from the slices a transfer could move first. Only the parts change; the caller changes the total. Returns what it took.
function takeSliceCover(pilot, lot, holderId, gid, n, first = new Map()) {
  let left = Math.max(0, n);
  const off = (s, at) => { const k = Math.min(left, at, sliceCover(s, gid)); if (k > 0) { setSliceCover(s, gid, sliceCover(s, gid) - k); left -= k; } };
  for (const [s, at] of first) { if (!(left > 0)) break; off(s, at); }
  for (const s of movableFirst(pilot, lot, holderId)) { if (!(left > 0)) break; off(s, Infinity); }
  return n - left;
}
// Puts `n` of `holderId`'s cover from `gid` on its slices, none above its units: first on `first` (Map slice -> at most
// this much), then on the slices under keys it no longer uses first. Only the parts change. Returns what it put.
function putSliceCover(pilot, lot, holderId, gid, n, first = new Map()) {
  let left = Math.max(0, n);
  const on = (s, at) => { const k = Math.min(left, at, Math.max(0, s.units) - sliceCover(s, gid)); if (k > 0) { setSliceCover(s, gid, sliceCover(s, gid) + k); left -= k; } };
  for (const [s, at] of first) { if (!(left > 0)) break; on(s, at); }
  for (const s of pastKeyFirst(pilot, lot, holderId)) { if (!(left > 0)) break; on(s, Infinity); }
  return n - left;
}
// The holder's slices of `lot` that recorded claim parts name (lot_units of one call), Map slice -> units.
function slicesOfParts(lot, holderId, parts) {
  const out = new Map();
  for (const p of parts || []) {
    if (p.lot_id !== lot.lot_id) continue;
    const s = lot.slices.find(x => x.holder_id === holderId && x.holder_pubkey === p.holder_pubkey)
      ?? lot.slices.find(x => x.holder_id === holderId && !x.holder_pubkey);
    if (s) bump(out, s, p.units);
  }
  return out;
}

// Cover never exceeds the units it sits on: cover on units that are gone is extinguished, slice by slice; it never moves
// onto the holder's units under another key (RT-M2). The holder's total is then what its slices carry.
function trimCover(pilot, lot, holderId) {
  const slices = lot.slices.filter(s => s.holder_id === holderId);
  for (const gid of coverIdsOf(lot, holderId)) {
    const holders = (lot.cover ??= {})[gid] ??= {}, was = coverIn(holders[holderId]);
    // Cover recorded before slices carried parts (none of the holder's slices names it): placed on the units there are.
    if (was > 0 && !slices.some(s => s.cover?.[gid] !== undefined)) {
      for (const [s, n] of placement(pilot, lot, holderId, gid)) setSliceCover(s, gid, n);
    }
    let kept = 0;
    for (const s of slices) {
      const n = Math.min(sliceCover(s, gid), Math.max(0, s.units));
      setSliceCover(s, gid, n); kept += n;
    }
    // Parts above the total (never written so) come off the slices a transfer could move first.
    if (kept > was) { takeSliceCover(pilot, lot, holderId, gid, kept - was); kept = was; }
    if (was > kept) addExtinguished(pilot, gid, was - kept);
    if (kept > 0) holders[holderId] = kept; else delete holders[holderId];
  }
  cleanZeroSlices(lot);
}

// ---------- FIFO movements ----------

// The lots of `issuerPubkey` in which `holderId` holds units on `holderPubkey`, oldest first, each with those slices and
// how many units of each may move (`except`: as frozenBySlice).
function holderLots(pilot, issuerPubkey, holderId, holderPubkey = null, except = null) {
  const match = s => s.holder_id === holderId && (!holderPubkey || !s.holder_pubkey || s.holder_pubkey === holderPubkey) && s.units > 0;
  return Object.values(pilot.s.origin_lots || {})
    .filter(l => l.issuer_pubkey === issuerPubkey && l.slices.some(match))
    .sort(lotOrder)
    .map(lot => {
      const frozen = frozenBySlice(pilot, lot, holderId, except);
      return {lot, parts: lot.slices.filter(match).map(slice => ({slice, free: slice.units - Math.min(slice.units, frozen.get(slice) ?? 0)}))};
    });
}

// The units a movement of `amount` takes from `lots` (holderLots), oldest lot first: free ones; with `force` (the tracker
// has recorded the movement) held ones after them. `used` (slice -> units) is what an earlier step of a preview took.
// Changes nothing. {takes: [{lot, slice, units, forced}], left, used}
function planTake(lots, amount, {force = false, used = new Map()} = {}) {
  const takes = [];
  let left = Math.max(0, amount);
  for (const forced of force ? [false, true] : [false]) {
    for (const {lot, parts} of lots) {
      for (const {slice, free} of parts) {
        if (!(left > 0)) break;
        const u = used.get(slice) ?? 0, n = Math.min(left, (forced ? slice.units : free) - u);
        if (n > 0) { takes.push({lot, slice, units: n, forced}); used.set(slice, u + n); left -= n; }
      }
    }
  }
  return {takes, left, used};
}

const byLot = takes => takes.reduce((m, t) => m.set(t.lot, [...(m.get(t.lot) ?? []), t]), new Map());

// Held units moved by a movement the tracker recorded: the claims recording them there (open ones first, then the
// newest) record that much less, and lapse at the next consistent read.
function shrinkClaims(pilot, lot, holderId, holderPubkey, units) {
  let left = units;
  const claims = lotClaims(pilot, lot).filter(k => k.holder === holderId && k.parts)
    .sort((a, b) => Number(PAID_CALL.has(a.c.state)) - Number(PAID_CALL.has(b.c.state)) || cmpStr(b.c.called_at ?? '', a.c.called_at ?? ''));
  for (const k of claims) {
    for (const p of k.c.lot_units) {
      if (!(left > 0)) break;
      if (p.lot_id !== lot.lot_id || (holderPubkey && p.holder_pubkey !== holderPubkey)) continue;
      const n = Math.min(left, p.units); p.units -= n; left -= n;
    }
    k.c.lot_units = k.c.lot_units.filter(p => p.units > 0);
  }
}

// The lots a movement of `amount` of the holder's units on `issuerPubkey` would take, FIFO, as consumeTransferLots takes
// them while nothing is forced: free units only, never the ones claiming calls hold (rule 5).
// [{lot_id, origin_deal_id, origin_call_id, units}]. Changes nothing (#231: what an offered payment would move).
export function previewHolderLots(pilot, {issuerPubkey, holderId, holderPubkey = null, amount}) {
  const {takes} = planTake(holderLots(pilot, issuerPubkey, holderId, holderPubkey), amount);
  return [...byLot(takes)].map(([lot, ts]) => ({lot_id: lot.lot_id, origin_deal_id: lot.origin_deal_id,
    origin_call_id: lot.origin_call_id ?? null, units: total(ts.map(t => t.units))}));
}

// The holder's units of `lot` that a movement could take now: those no claiming call holds (rule 5).
export function holderLotMovable(pilot, lot, holderId, holderPubkey = null) {
  const parts = holderLots(pilot, lot.issuer_pubkey, holderId, holderPubkey).find(x => x.lot.lot_id === lot.lot_id)?.parts ?? [];
  return total(parts.map(p => p.free));
}

function createIssueLot(pilot, entry) {
  const ref = entry.ref;
  const called = honorCall(pilot, ref);
  if (called) {
    const existing = Object.values(pilot.s.origin_lots).find(l => l.lot_id === ref || l.origin_call_id === ref);
    if (existing) return existing;
    const {g, c} = called;
    const lot = {lot_id: ref, origin_deal_id: null, origin_call_id: ref, origin_guarantee_id: g.id,
      issuer_id: participantIdForKey(pilot, entry.issuer_pubkey, g.backer),
      original_creditor_id: participantIdForKey(pilot, entry.recipient_pubkey, callHolder(g, c)),
      issuer_pubkey: entry.issuer_pubkey, created_seq: entry.seq, face: entry.delta,
      slices: [{holder_id: participantIdForKey(pilot, entry.recipient_pubkey, callHolder(g, c)),
        holder_pubkey: entry.recipient_pubkey, units: entry.delta}], cover: {}};
    pilot.s.origin_lots[ref] = lot;
    return lot;
  }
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
      ...(d.counter_snapshot ? {counter_snapshot: structuredClone(d.counter_snapshot)} : {}),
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
  if (newestOnIssuer && newestOnIssuer.origin_deal_id === null && !newestOnIssuer.origin_call_id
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

// Honor notes used to share anonymous lots with other issues. Recover their identity without issuing anything or
// changing what any holder owns. A standalone lot is proved by the call's journal sequence; a coalesced lot needs the
// issue history and a replay whose face and current holder/key balances agree exactly with that old lot. Compacted,
// incomplete or historically ambiguous records fail closed. No amount from a different origin lot is borrowed.
export function ensureHonorCallLot(pilot, callId) {
  const called = honorCall(pilot, callId);
  if (!called || called.c.state !== 'honored') return null;
  ensureOriginLots(pilot.s);
  const lots = pilot.s.origin_lots;
  const named = Object.values(lots).find(l => l.lot_id === callId || l.origin_call_id === callId);
  if (named) return named;
  const {g, c} = called, holder = callHolder(g, c);
  const issuerKey = c.keys?.issuer ?? g.terms?.backer?.pubkey;
  if (!issuerKey || !Number.isSafeInteger(c.journal_seq) || !(c.amount > 0)) return null;
  const anonymous = l => l.origin_deal_id === null && !l.origin_call_id && l.issuer_pubkey === issuerKey
    && Object.keys(l.cover || {}).length === 0;
  const own = Object.values(lots).filter(l => l.issuer_pubkey === issuerKey).sort(lotOrder);
  const source = own.filter(l => l.created_seq <= c.journal_seq).at(-1);
  if (!source || !anonymous(source) || source.original_creditor_id !== holder || source.face < c.amount) return null;
  const put = recovered => {
    for (const [key, lot] of Object.entries(lots)) if (lot === source) delete lots[key];
    for (const lot of recovered) lots[lot.lot_id] = lot;
    return lots[callId] ?? null;
  };
  if (source.created_seq === c.journal_seq && source.face === c.amount) {
    return put([{...source, lot_id: callId, origin_call_id: callId, origin_guarantee_id: g.id}]);
  }

  const entries = honorLotHistory(pilot, issuerKey);
  if (!entries) return null;
  const issued = entries.find(e => e.seq === c.journal_seq && e.ref === callId
    && (e.kind === 'issue' || e.kind === 'backfill') && e.delta === c.amount
    && (!c.keys?.recipient || e.recipient_pubkey === c.keys.recipient));
  if (!issued) return null;
  const next = own.find(l => l.created_seq > source.created_seq)?.created_seq ?? Infinity;
  const groupIssues = entries.filter(e => e.seq >= source.created_seq && e.seq < next
    && (e.kind === 'issue' || e.kind === 'backfill'));
  if (total(groupIssues.map(e => e.delta)) !== source.face
    || groupIssues.some(e => participantIdForKey(pilot, e.recipient_pubkey) !== holder)) return null;
  // A redemption's time relative to a transfer is not recorded. Different orderings can leave identical aggregate
  // slices but put different issue units with a later holder, so that history cannot prove a coalesced call's owner.
  if (entries.some(e => e.seq > source.created_seq && (e.kind === 'transfer_out' || e.kind === 'transfer_in'))
    && Object.entries(pilot.s.origin_lots_meta.redeemed_by_edge).some(([key, n]) => key.startsWith(`${issuerKey}>`) && n > 0)) return null;

  // Replay on an isolated copy: movements and their cover/claim bookkeeping cannot touch the live state. Redemptions
  // have cumulative cursors rather than journal entries; accept their replay only when the current slices agree.
  const shadow = Object.create(pilot);
  Object.defineProperty(shadow, 's', {value: structuredClone(pilot.s)});
  shadow.s.origin_lots = {};
  shadow.s.origin_lots_meta = {last_seq: 0, redeemed_by_edge: {}};
  shadow.store = null;
  shadow.log = null;
  applyJournalEntriesToLots(shadow, entries);
  for (const [key, amount] of Object.entries(pilot.s.origin_lots_meta.redeemed_by_edge)) {
    const [issuer, recipient] = key.split('>');
    if (issuer === issuerKey) applyRedemption(shadow, issuer, recipient, amount);
  }
  const recovered = Object.values(shadow.s.origin_lots).filter(l => l.created_seq >= source.created_seq && l.created_seq < next);
  if (!recovered.some(l => l.origin_call_id === callId) || recovered.some(l => l.origin_deal_id)
    || total(recovered.map(l => l.face)) !== source.face || !sameLotBalances([source], recovered)
    || recovered.some(l => lots[l.lot_id] && lots[l.lot_id] !== source)) return null;
  return put(recovered);
}

// All of this issuer's applied entries, with complete history. The in-memory tail can prove completeness on its own
// for small/test stores; otherwise use the journal index, which flags gaps and dropped entries on each edge.
function honorLotHistory(pilot, issuerKey) {
  const last = pilot.s.origin_lots_meta.last_seq, tail = new Map();
  for (const e of [...(pilot.s.edge_log_tail || []), ...(pilot.edgeLogQueue || [])]) {
    if (Number.isSafeInteger(e.seq) && e.seq > 0 && e.seq <= last) tail.set(e.seq, e);
  }
  if (tail.size === last) return [...tail.values()].filter(e => e.issuer_pubkey === issuerKey).sort((a, b) => a.seq - b.seq);
  const out = new Map();
  for (const key of Object.keys(pilot.s.edges || {}).filter(k => k.startsWith(`${issuerKey}>`))) {
    const entries = edgeEntries(pilot, key);
    if (entries.partial) return null;
    const [issuer, recipient] = key.split('>');
    for (const e of entries) if (e.seq <= last) out.set(e.seq, {...e, issuer_pubkey: issuer, recipient_pubkey: recipient});
  }
  return out.size ? [...out.values()].sort((a, b) => a.seq - b.seq) : null;
}

function sameLotBalances(before, after) {
  const balances = list => {
    const out = new Map();
    for (const lot of list) for (const s of lot.slices) if (s.units > 0) bump(out, JSON.stringify([s.holder_id, s.holder_pubkey ?? null]), s.units);
    return out;
  };
  const a = balances(before), b = balances(after);
  return a.size === b.size && [...a].every(([key, amount]) => b.get(key) === amount);
}

// Consume `amount` from `fromHolderId` (`fromPubkey`) to `toHolderId` (`toPubkey`) on `issuerPubkey` in FIFO order.
// Returns the portable backing that moved (buildPortableTransferSummary), or null.
function consumeTransferLots(pilot, {issuerPubkey, fromPubkey, toPubkey, amount, ref = null, seq = null}) {
  const tr = ref ? pilot.s.transfers?.[ref] : null;
  const fromId = participantIdForKey(pilot, fromPubkey, tr?.payer?.id ?? null);
  const toId = participantIdForKey(pilot, toPubkey, tr?.payee?.id ?? null);
  if (tr?.subrogation && fromId && toId) return consumeSubrogationLots(pilot, tr, {issuerPubkey, fromPubkey, toPubkey, fromId, toId, amount, seq});
  const movedByGuarantee = new Map();
  let movingCoveredDebt = 0;
  if (!(amount > 0)) return null;
  const what = ref ?? `entry ${seq}`;
  const plan = fromId && toId ? planTake(holderLots(pilot, issuerPubkey, fromId, fromPubkey), amount, {force: true}) : {takes: [], left: amount};
  for (const [lot, takes] of byLot(plan.takes)) {
    // Where each side's cover sits, before any unit moves (RT-M2).
    placeHolderCover(pilot, lot, fromId);
    if (toId !== fromId) placeHolderCover(pilot, lot, toId);
    let moved = 0;
    const carried = new Map();                     // guarantee id -> cover leaving with the free units taken
    for (const t of takes) {
      // Unclaimed covered units move FIRST, but only the cover on the very slice the units leave: none from the sender's
      // units under another key (RT-M2). Held units taken because the tracker recorded it carry none (it is trimmed).
      if (!t.forced) {
        let covered = 0;
        for (const gid of Object.keys(t.slice.cover ?? {})) {
          const n = Math.min(t.units, sliceCover(t.slice, gid));
          if (!(n > 0)) continue;
          setSliceCover(t.slice, gid, sliceCover(t.slice, gid) - n);
          bump(carried, gid, n); covered += n;
        }
        movingCoveredDebt += Math.min(t.units, covered);
      }
      t.slice.units -= t.units;
      moved += t.units;
      if (t.forced) shrinkClaims(pilot, lot, fromId, t.slice.holder_pubkey, t.units);
    }
    const target = addSliceUnits(lot, toId, toPubkey, moved);
    // Wave 33 (a bill's lifecycle, lib/pilot/bills.mjs): the first time units of the lot passed to a third participant,
    // neither its original creditor nor its issuer. Kept on the lot (its slices are as before).
    if (moved > 0 && toId && toId !== lot.original_creditor_id && toId !== lot.issuer_id && !lot.second_hand)
      lot.second_hand = {holder_id: toId, units: moved, transfer_id: ref ?? null, seq: seq ?? null};
    for (const [gid, n] of carried) {
      const holders = (lot.cover ??= {})[gid] ??= {};
      holders[fromId] = coverIn(holders[fromId]) - n;
      holders[toId] = coverIn(holders[toId]) + n;
      if (target) setSliceCover(target, gid, sliceCover(target, gid) + n);
      bump(movedByGuarantee, gid, n);
    }
    trimCover(pilot, lot, fromId);
  }
  if (plan.takes.some(t => t.forced)) alarm(pilot, `transfer ${what} moved units that guarantee calls held`);
  if (plan.left > 0) {
    alarm(pilot, `transfer ${what} moved ${plan.left} more than the ledger holds for ${fromPubkey} on ${issuerPubkey}; recorded as uncovered units of the recipient`);
    createIssueLot(pilot, {seq, issuer_pubkey: issuerPubkey, recipient_pubkey: toPubkey, delta: plan.left, ref: null});
  }
  repairBroken(pilot, issuerPubkey);
  return buildPortableTransferSummary(pilot, movedByGuarantee, movingCoveredDebt);
}

// A subrogation (fix inbox #139, lib/pilot/subrogation.mjs) moves to the backer the units its backer paid for, not the
// oldest: the slices its call claimed first (portable and deal-mode calls record them), then (a floating call records
// none) units no other claim holds, those no portable cover is on first, so that the holder keeps the cover of what no
// backer paid it for. No cover moves to the backer (it paid for these units); what the holder's cover then exceeds of
// its units is extinguished (trimCover). Held units of other claims move only when nothing else is left (the tracker
// recorded it), with an alarm. The call's slices are recorded as moved (subrogated_lot_units). Returns null: no portable
// backing moves.
function consumeSubrogationLots(pilot, tr, {issuerPubkey, fromPubkey, toPubkey, fromId, toId, amount, seq}) {
  const g = pilot.s.guarantees?.[tr.subrogation.guarantee_id], call = g?.calls?.find(c => c.id === tr.subrogation.call_id) ?? null;
  const touched = new Set(), moved = [];
  let left = amount, forced = false;
  // Where the holder's cover sits on a lot, recorded before the first of its units there moves (RT-M2).
  const placed = new Set();
  const place = lot => { if (!placed.has(lot)) { placed.add(lot); placeHolderCover(pilot, lot, fromId); } };
  const take = (lot, slice, n) => {
    if (!(n > 0)) return;
    place(lot);
    slice.units -= n; addSliceUnits(lot, toId, toPubkey, n); touched.add(lot); left -= n;
    const m = moved.find(x => x.lot_id === lot.lot_id && x.holder_pubkey === (slice.holder_pubkey ?? fromPubkey));
    if (m) m.units += n; else moved.push({lot_id: lot.lot_id, issuer_pubkey: lot.issuer_pubkey, holder_pubkey: slice.holder_pubkey ?? fromPubkey, units: n});
  };
  const mine = s => s.holder_id === fromId && (!s.holder_pubkey || s.holder_pubkey === fromPubkey) && s.units > 0;
  // 1. The slices the call claimed.
  for (const p of call?.lot_units ?? []) {
    const lot = pilot.s.origin_lots?.[p.lot_id];
    if (!lot || lot.issuer_pubkey !== issuerPubkey || p.holder_pubkey !== fromPubkey) continue;
    let want = Math.min(left, p.units);
    for (const slice of lot.slices.filter(mine)) {
      if (!(want > 0)) break;
      const n = Math.min(want, slice.units);
      take(lot, slice, n); want -= n;
    }
  }
  // 2. Units no other claim holds: uncovered ones first, then covered ones (their cover stays on their slice, and is
  //    trimmed: it never moves onto the holder's units under another key, RT-M2).
  for (const coveredToo of [false, true]) {
    for (const {lot, parts} of holderLots(pilot, issuerPubkey, fromId, fromPubkey, call)) {
      if (!(left > 0)) break;
      place(lot);
      for (const {slice, free} of parts) {
        const uncovered = Math.max(0, slice.units - Math.max(0, ...Object.keys(slice.cover ?? {}).map(gid => sliceCover(slice, gid))));
        const n = Math.min(left, free, slice.units, coveredToo ? Infinity : uncovered);
        if (n > 0) take(lot, slice, n);
      }
    }
  }
  // 3. What else is left: held units (the tracker recorded the movement; never refused or dropped).
  if (left > 0) {
    for (const lot of Object.values(pilot.s.origin_lots || {}).filter(l => l.issuer_pubkey === issuerPubkey).sort(lotOrder)) {
      for (const slice of lot.slices.filter(mine)) {
        if (!(left > 0)) break;
        const n = Math.min(left, slice.units);
        if (n > 0) { shrinkClaims(pilot, lot, fromId, slice.holder_pubkey, n); take(lot, slice, n); forced = true; }
      }
    }
  }
  if (forced) alarm(pilot, `subrogation ${tr.id} moved units that other guarantee calls held`);
  if (left > 0) {
    alarm(pilot, `subrogation ${tr.id} moved ${left} more than the ledger holds for ${fromPubkey} on ${issuerPubkey}; recorded as uncovered units of the backer`);
    createIssueLot(pilot, {seq, issuer_pubkey: issuerPubkey, recipient_pubkey: toPubkey, delta: left, ref: null});
  }
  if (call) {
    call.subrogated_lot_units = [...(call.subrogated_lot_units ?? []), ...moved];
    if (Array.isArray(call.lot_units)) call.lot_units = [];
  }
  for (const lot of touched) trimCover(pilot, lot, fromId);
  repairBroken(pilot, issuerPubkey);
  return null;
}

// Retire `amount` from `holderId` (`holderPubkey`) on `issuerPubkey` in FIFO order (set-off or redemption).
// Retired covered units are EXTINGUISHED permanently (never refilled onto remaining or future units).
// `kind`: 'setoff' counts what it retired of each lot (lot.retired_by_setoff: a loop set-off or the two-party set-off of a
// bilateral discharge; Wave 33, a bill's lifecycle); a redemption or anything else counts nothing there.
export function retireHolderLots(pilot, {issuerPubkey, holderPubkey, amount, kind = null}) {
  const holderId = participantIdForKey(pilot, holderPubkey, null);
  if (!holderId || !(amount > 0)) return 0;
  const plan = planTake(holderLots(pilot, issuerPubkey, holderId, holderPubkey), amount, {force: true});
  for (const [lot, takes] of byLot(plan.takes)) {
    placeHolderCover(pilot, lot, holderId);            // where its cover sits, before any unit goes (RT-M2)
    let retired = 0;
    const retiredFrom = new Map();
    for (const t of takes) {
      t.slice.units -= t.units;
      retired += t.units;
      bump(retiredFrom, t.slice, t.units);
      if (t.forced) shrinkClaims(pilot, lot, holderId, t.slice.holder_pubkey, t.units);
    }
    if (kind === 'setoff' && retired > 0) lot.retired_by_setoff = (lot.retired_by_setoff ?? 0) + retired;
    // As much of the holder's cover as was retired is extinguished (rule 4): off the slices the units left first.
    for (const [gid, holders] of Object.entries(lot.cover || {})) {
      const n = Math.min(retired, holders[holderId] ?? 0);
      if (n > 0) { holders[holderId] -= n; addExtinguished(pilot, gid, n); takeSliceCover(pilot, lot, holderId, gid, n, retiredFrom); }
    }
    trimCover(pilot, lot, holderId);
  }
  if (plan.takes.some(t => t.forced)) alarm(pilot, `a set-off or redemption of ${holderPubkey} on ${issuerPubkey} retired units that guarantee calls held`);
  repairBroken(pilot, issuerPubkey);
  return amount - plan.left;                            // what the ledger held of it
}

// Pure preview of portable backing moving on a transfer of `amount` from `(issuer -> payer)` to `payee`.
// Does NOT mutate `pilot.s`. It plans with the same rules the applied transfer does.
export function previewPortableTransfer(pilot, issuerId, payerId, amount, {ledger = null} = {}) {
  const A = pilot.s.participants?.[issuerId], B = pilot.s.participants?.[payerId];
  if (!A?.pubkey || !B?.pubkey || !pilot.s.origin_lots) return null;
  // Project any unapplied redemptions on A->B before previewing.
  const k = edgeKey(A.pubkey, B.pubkey);
  const appliedRed = pilot.s.origin_lots_meta?.redeemed_by_edge?.[k] ?? 0;
  const liveRed = Array.isArray(ledger)
    ? ledger.filter(l => l.issuer_pubkey === A.pubkey && l.recipient_pubkey === B.pubkey).reduce((s, l) => s + (Number(l.redeemed) || 0), 0)
    : appliedRed;
  const unappliedRed = Math.max(0, liveRed - appliedRed);

  // Check whether B holds ANY unclaimed portable cover on A across active guarantees.
  const activePortableOnA = Object.values(pilot.s.guarantees || {})
    .filter(g => isPortableGuarantee(g) && (pilot.guarantees ? pilot.guarantees.sweep(g).state : g.state) === 'active' && g.issuer === issuerId);
  if (!activePortableOnA.length) return null;
  const activeIds = new Set(activePortableOnA.map(g => g.id));

  const lots = holderLots(pilot, A.pubkey, payerId, B.pubkey);
  const redeemed = planTake(lots, unappliedRed, {force: true});
  const retiredByLot = byLot(redeemed.takes);
  // Check if B holds > 0 active portable cover on A at all (after projecting unapplied redemptions). Cover is read where
  // it sits, slice by slice (RT-M2), and the projected redemption extinguishes it as retireHolderLots will.
  let held = 0;
  const sims = [];
  for (const {lot, parts} of lots) {
    if (!parts.some(x => x.free - (redeemed.used.get(x.slice) ?? 0) > 0)) continue;
    const retiredTakes = retiredByLot.get(lot) ?? [], retired = total(retiredTakes.map(t => t.units));
    const retiredFrom = new Map();
    for (const t of retiredTakes) bump(retiredFrom, t.slice, t.units);
    const cov = new Map();                         // guarantee id -> Map slice -> units, after the projection
    for (const [gid, holders] of Object.entries(lot.cover || {})) {
      if (!activeIds.has(gid)) continue;
      const at = placement(pilot, lot, payerId, gid);
      let gone = Math.min(retired, holders[payerId] ?? 0);
      const off = (s, most) => { const k = Math.min(gone, most, at.get(s) ?? 0); if (k > 0) { at.set(s, at.get(s) - k); gone -= k; } };
      for (const [s, n] of retiredFrom) off(s, n);
      for (const s of movableFirst(pilot, lot, payerId)) off(s, Infinity);
      const after = total([...at.values()]);
      if (after > 0) { cov.set(gid, at); held += after; }
    }
    sims.push({lot, cov});
  }
  if (!(held > 0)) return null;

  const movedByLot = byLot(planTake(lots, amount, {used: new Map(redeemed.used)}).takes);
  const movedByGuarantee = new Map();
  for (const {cov} of sims) for (const gid of cov.keys()) movedByGuarantee.set(gid, 0);
  let movingCoveredDebt = 0;
  for (const {lot, cov} of sims) {
    // As consumeTransferLots moves it: from each slice taken, at most the cover on that slice.
    for (const t of movedByLot.get(lot) ?? []) {
      let covered = 0;
      for (const [gid, at] of cov) {
        const n = Math.min(t.units, at.get(t.slice) ?? 0);
        if (n > 0) { at.set(t.slice, at.get(t.slice) - n); bump(movedByGuarantee, gid, n); covered += n; }
      }
      movingCoveredDebt += Math.min(t.units, covered);
    }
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

// ---------- the journal and redemptions ----------

// Runs a lot mutation all or nothing: if it throws, the issuer's lots, the guarantees' portable bookkeeping and the
// calls' recorded slices are put back exactly as they were.
function atomically(pilot, issuerPubkey, fn) {
  const lots = pilot.s.origin_lots, mine = l => l?.issuer_pubkey === issuerPubkey;
  const before = new Map(Object.entries(lots).filter(([, l]) => mine(l)).map(([id, l]) => [id, structuredClone(l)]));
  const books = guaranteesOf(pilot).map(g => [g, structuredClone(g.portable ?? null), (g.calls || []).map(c => [c, structuredClone(c.lot_units ?? null)])]);
  try { return fn(); }
  catch (e) {
    for (const [id, l] of Object.entries(lots)) if (mine(l) && !before.has(id)) delete lots[id];
    for (const [id, l] of before) lots[id] = l;
    for (const [g, portable, calls] of books) {
      if (portable !== null) g.portable = portable;
      else delete g.portable;
      for (const [c, units] of calls) {
        if (units !== null) c.lot_units = units;
        else delete c.lot_units;
      }
    }
    throw e;
  }
}

// A movement the tracker recorded, applied to the ledger: all or nothing, never a throw. Returns whether it applied.
function applyEvent(pilot, issuerPubkey, what, fn) {
  try { atomically(pilot, issuerPubkey, fn); return true; }
  catch (e) { alarm(pilot, `${what} was not applied (${e.message}); portable cover on its pair fails closed`); return false; }
}

// Apply newly appended journal entries (`out` from journal.mjs appendEntries) in exact seq order.
// Idempotent via `s.origin_lots_meta.last_seq`.
export function applyJournalEntriesToLots(pilot, entries) {
  if (!entries?.length) return;
  ensureOriginLots(pilot.s);
  const meta = pilot.s.origin_lots_meta;
  const retire = (issuerPubkey, holderPubkey, amount, what, kind = null) => applyEvent(pilot, issuerPubkey, what, () => {
    const short = amount - retireHolderLots(pilot, {issuerPubkey, holderPubkey, amount, kind});
    if (short > 0) alarm(pilot, `${what} retired ${short} more than the ledger holds for ${holderPubkey} on ${issuerPubkey}`);
  });
  const transfer = (issuerPubkey, fromPubkey, toPubkey, amount, ref, seq) => applyEvent(pilot, issuerPubkey, `transfer ${ref}`, () => {
    const summary = consumeTransferLots(pilot, {issuerPubkey, fromPubkey, toPubkey, amount, ref, seq});
    const tr = ref ? pilot.s.transfers?.[ref] : null;
    if (!tr) return;
    // What moved replaces what the preview recorded when the payment was made (nothing moved: zeros, not the preview).
    if (summary) tr.portable_backing_at_transfer = summary;
    else if (tr.portable_backing_at_transfer) {
      tr.portable_backing_at_transfer = {...tr.portable_backing_at_transfer, moving_covered_amount: 0,
        guarantees: tr.portable_backing_at_transfer.guarantees.map(x => ({...x, moving_covered_amount: 0}))};
    }
  });
  const flushPendingOut = () => {
    const p = meta.pending_transfer_out;
    if (!p) return;
    delete meta.pending_transfer_out;
    retire(p.issuer_pubkey, p.from_pubkey, p.amount, `the outgoing half of transfer ${p.ref}`);
  };
  const sorted = [...entries].filter(e => Number.isSafeInteger(e?.seq) && e.seq > meta.last_seq).sort((a, b) => a.seq - b.seq);
  for (let i = 0; i < sorted.length; i++) {
    const e = sorted[i];
    if (e.seq <= meta.last_seq) continue;
    if (e.kind === 'transfer_in' && meta.pending_transfer_out) {
      const p = meta.pending_transfer_out;
      if (p.ref === e.ref && p.issuer_pubkey === e.issuer_pubkey && p.amount === e.delta) {
        delete meta.pending_transfer_out;
        transfer(e.issuer_pubkey, p.from_pubkey, e.recipient_pubkey, e.delta, e.ref, e.seq);
        meta.last_seq = e.seq;
        continue;
      }
      flushPendingOut();
    } else if (meta.pending_transfer_out) {
      flushPendingOut();
    }

    if (e.kind === 'issue' || e.kind === 'backfill') {
      applyEvent(pilot, e.issuer_pubkey, `issue ${e.ref}`, () => createIssueLot(pilot, e));
      meta.last_seq = e.seq;
    } else if (e.kind === 'transfer_out') {
      // Paired with the immediately following `transfer_in` of the same transfer `ref` (or the next appendEntries call).
      const next = sorted[i + 1];
      if (next && next.kind === 'transfer_in' && next.ref === e.ref && next.issuer_pubkey === e.issuer_pubkey && next.delta === -e.delta) {
        transfer(e.issuer_pubkey, e.recipient_pubkey, next.recipient_pubkey, next.delta, e.ref, next.seq);
        meta.last_seq = next.seq;
        i += 1;
      } else {
        meta.pending_transfer_out = {ref: e.ref, issuer_pubkey: e.issuer_pubkey, from_pubkey: e.recipient_pubkey, amount: -e.delta, seq: e.seq};
        meta.last_seq = e.seq;
      }
    } else if (e.kind === 'transfer_in') {
      // Unpaired standalone transfer_in creates an uncovered lot so edge reconciliation stays exact.
      applyEvent(pilot, e.issuer_pubkey, `transfer_in ${e.ref}`, () => createIssueLot(pilot, {...e, ref: e.ref ? `tin_${e.seq}` : null}));
      meta.last_seq = e.seq;
    } else if (e.kind === 'setoff') {
      retire(e.issuer_pubkey, e.recipient_pubkey, -e.delta, `set-off ${e.ref}`, 'setoff');
      meta.last_seq = e.seq;
    } else {
      meta.last_seq = e.seq;
    }
  }
}

// Migrate / rebuild origin lots if state has journaled deals/entries past `origin_lots_meta.last_seq`, record the slices
// of claims made before they were recorded, and remove cover a broken state counts beyond conservation.
// Returns true iff `pilot.s` changed.
export function migrateOriginLots(pilot) {
  let changed = ensureOriginLots(pilot.s);
  const meta = pilot.s.origin_lots_meta;
  const maxSeq = pilot.s.counters?.edge_seq ?? 0;
  if (meta.last_seq < maxSeq) {
    // Edges whose entries a compaction dropped before the ledger saw them: their lots cannot be trusted (fail closed).
    const cp = journalCheckpoint(pilot);
    if (cp && meta.last_seq < cp.through_seq) for (const k of cp.edges.keys()) { (meta.unseen_edges ??= {})[k] = true; changed = true; }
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
      applyJournalEntriesToLots(pilot, [...bySeq.values()].sort((a, b) => a.seq - b.seq));
      changed = true;
    }
  }
  const calls = guaranteesOf(pilot).flatMap(g => (g.calls || []).filter(c => c.state === 'honored'))
    .sort((a, b) => (a.journal_seq ?? Infinity) - (b.journal_seq ?? Infinity) || cmpStr(a.id, b.id));
  for (const c of calls) {
    if (Object.values(pilot.s.origin_lots).some(l => l.lot_id === c.id || l.origin_call_id === c.id)) continue;
    if (ensureHonorCallLot(pilot, c.id)) changed = true;
  }
  if (backfillClaimSlices(pilot)) changed = true;
  if (placeAllCover(pilot)) changed = true;
  if (repairBroken(pilot)) changed = true;
  return changed;
}

// Calls made before slices were recorded get them once, from the lots as they are now (paid ones first, then oldest).
function backfillClaimSlices(pilot) {
  const todo = [];
  for (const g of guaranteesOf(pilot)) {
    if (!isPortableGuarantee(g) && !isDealModeGuarantee(g)) continue;
    for (const c of g.calls || []) if (CLAIMING.has(c.state) && c.lot_units === undefined && !subrogatedWhole(c)) todo.push({g, c});
  }
  todo.sort((a, b) => Number(PAID_CALL.has(b.c.state)) - Number(PAID_CALL.has(a.c.state)) || cmpStr(a.c.called_at ?? '', b.c.called_at ?? ''));
  let changed = false;
  for (const {g, c} of todo) {
    const holder = callHolder(g, c);
    if (isPortableGuarantee(g)) {
      const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
      if (!lot) continue;
      c.lot_units = claimSlices(pilot, lot, holder, c.amount, {except: c});
    } else {
      const deals = (g.terms.deals || []).map(id => ({id, lot: pilot.s.origin_lots?.[id] ?? null}))
        .sort((a, b) => (a.lot?.created_seq ?? Number.MAX_SAFE_INTEGER) - (b.lot?.created_seq ?? Number.MAX_SAFE_INTEGER) || cmpStr(a.id, b.id));
      if (!deals.some(d => d.lot)) continue;
      const lotUnits = [], dealUnits = {};
      let left = c.amount;
      for (const {id, lot} of deals) {
        if (!lot || !(left > 0)) continue;
        const parts = claimSlices(pilot, lot, holder, left, {except: c});
        const n = total(parts.map(p => p.units));
        if (n > 0) { dealUnits[id] = n; lotUnits.push(...parts); left -= n; }
      }
      if (left > 0) dealUnits[deals[0].id] = (dealUnits[deals[0].id] ?? 0) + left;     // on no lot any more
      c.lot_units = lotUnits;
      c.deal_units ??= dealUnits;
    }
    changed = true;
  }
  return changed;
}

// Whether the tracker shows redemptions the lot ledger can apply and has not, on a server with portable cover.
export function redemptionsPending(pilot, ledger) {
  if (!Array.isArray(ledger) || !guaranteesOf(pilot).some(isPortableGuarantee)) return false;
  const applied = pilot.s.origin_lots_meta?.redeemed_by_edge ?? {};
  // Matched as retireHolderLots matches slices: the edge's holder key, or any key for a slice that names none.
  const held = new Set();
  for (const lot of Object.values(pilot.s.origin_lots || {})) {
    for (const s of lot.slices) if (s.units > 0) held.add(`${lot.issuer_pubkey}>${s.holder_pubkey ?? s.holder_id}`);
  }
  return ledger.some(l => (Number(l.redeemed) || 0) > (applied[edgeKey(l.issuer_pubkey, l.recipient_pubkey)] ?? 0)
    && (held.has(edgeKey(l.issuer_pubkey, l.recipient_pubkey)) || held.has(`${l.issuer_pubkey}>${participantIdForKey(pilot, l.recipient_pubkey)}`)));
}

// Retires the redemption on the edge up to `newTotal`. Only what the ledger holds is counted as applied: what it does not
// hold yet (a note still on its way to the journal, then redeemed) is applied by a later sync.
function applyRedemption(pilot, issuerPubkey, recipientPubkey, newTotal) {
  const meta = pilot.s.origin_lots_meta, k = edgeKey(issuerPubkey, recipientPubkey), prev = meta.redeemed_by_edge[k] ?? 0;
  if (!(Number.isSafeInteger(newTotal) && newTotal > prev)) return false;
  let retired = 0;
  const ok = applyEvent(pilot, issuerPubkey, `a redemption on ${k}`, () => {
    retired = retireHolderLots(pilot, {issuerPubkey, holderPubkey: recipientPubkey, amount: newTotal - prev});
  });
  // One that cannot be applied leaves the edge's lots overstated: it never reconciles again (fail closed).
  if (!ok) (meta.unseen_edges ??= {})[k] = true;
  else if (!(retired > 0)) return false;
  meta.redeemed_by_edge[k] = ok ? prev + retired : newTotal;
  return true;
}

// Sync tracker redemptions (`amount_redeemed`) into FIFO lot retirement.
// Returns true iff any redemption delta was newly applied.
export function syncOriginLotRedemptions(pilot, ledger = null, {onlyIfPortable = false} = {}) {
  if (!ledger || !Array.isArray(ledger)) return false;
  if (onlyIfPortable && !Object.values(pilot.s.guarantees || {}).some(isPortableGuarantee)) return false;
  ensureOriginLots(pilot.s);
  let changed = false;
  for (const l of ledger) {
    const red = Number(l.redeemed) || 0;
    if (!(red > 0)) continue;
    if (onlyIfPortable && !Object.values(pilot.s.origin_lots).some(lot => lot.issuer_pubkey === l.issuer_pubkey)) continue;
    if (applyRedemption(pilot, l.issuer_pubkey, l.recipient_pubkey, red)) changed = true;
  }
  return changed;
}

export function applySubmittedRedemption(pilot, issuerPubkey, recipientPubkey, newTotalRedeemed) {
  ensureOriginLots(pilot.s);
  return applyRedemption(pilot, issuerPubkey, recipientPubkey, newTotalRedeemed);
}

// ---------- portable cover ----------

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
      ...(d.counter_snapshot ? {counter_snapshot: structuredClone(d.counter_snapshot)} : {}),
      slices: [{holder_id: d.payee, holder_pubkey: rk, units: face}], cover: {},
    };
    pilot.s.origin_lots[dealId] = lot;
  }
  const at = nowIso ?? new Date(pilot.now()).toISOString();
  // The creditor released the cover before the note existed.
  if (g.portable.relinquished?.[g.creditor]) {
    g.portable.seeded = true;
    g.portable.initial_covered = 0;
    g.portable.seeded_at = at;
    return;
  }
  // Units backers paid or are paying the creditor for, under any guarantee of this lot, carry no new cover.
  const paidClaims = lotClaims(pilot, lot).filter(k => k.holder === g.creditor && PAID_CALL.has(k.c.state));
  const paid = total(paidClaims.map(k => k.claimed));
  const initial = Math.max(0, Math.min(g.terms.cap.amount, unitsOf(lot, g.creditor) - paid));
  if (initial > 0) {
    (lot.cover[g.id] ??= {})[g.creditor] = initial;
    // It sits on the creditor's unpaid units, those under keys it no longer uses first (RT-M2: cover on slices).
    const paidOn = placeClaims(pilot, lot, g.creditor, paidClaims);
    putSliceCover(pilot, lot, g.creditor, g.id, initial,
      new Map(pastKeyFirst(pilot, lot, g.creditor).map(s => [s, Math.max(0, s.units - (paidOn.get(s) ?? 0))])));
  }
  g.portable.seeded = true;
  g.portable.initial_covered = initial;
  g.portable.seeded_at = at;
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
  return unitsOf(lot, holderId);
}

export function holderUnclaimedCovered(pilot, g, holderId) {
  if (!isPortableGuarantee(g) || !holderId) return 0;
  const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
  return lot?.cover?.[g.id]?.[holderId] ?? 0;
}

// The part of `holderId`'s unclaimed cover from `g` that sits on its units under `holderPubkey` (RT-M2): what a transfer
// from that key could carry. A slice that names no key counts as under the holder's current key (as receipts.mjs reads
// it). At most holderUnclaimedCovered.
export function holderKeyUnclaimedCovered(pilot, g, holderId, holderPubkey) {
  if (!isPortableGuarantee(g) || !holderId || !holderPubkey) return 0;
  const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
  if (!lot) return 0;
  const current = pilot.s.participants?.[holderId]?.pubkey ?? null;
  let n = 0;
  for (const [s, u] of placement(pilot, lot, holderId, g.id)) if ((s.holder_pubkey ?? current) === holderPubkey) n += u;
  return n;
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

// A call by `holderId` for `amount` moves that much of its cover from unclaimed to claimed. `lotUnits`: the slices the
// call claims (claimSlices); the cover comes off those first, then off the slices a transfer could move first (RT-M2).
export function reservePortableCall(pilot, g, holderId, amount, lotUnits = null) {
  const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
  const cur = lot?.cover?.[g.id]?.[holderId] ?? 0;
  if (!lot || cur < amount) throw new Error(`portable conservation violation: holder ${holderId} has ${cur} unclaimed covered units, cannot reserve ${amount}`);
  placeHolderCover(pilot, lot, holderId);
  lot.cover[g.id][holderId] = cur - amount;
  takeSliceCover(pilot, lot, holderId, g.id, amount, slicesOfParts(lot, holderId, lotUnits));
  cleanZeroSlices(lot);
}

// Everything `g`'s initial cover went to: unclaimed, claimed, extinguished, relinquished.
function accounted(pilot, g) {
  return totalUnclaimedCovered(pilot, g) + total((g.calls || []).filter(c => CLAIMING.has(c.state)).map(c => c.amount))
    + (g.portable?.extinguished ?? 0) + total(Object.values(g.portable?.relinquished ?? {}).map(r => r?.units ?? 0));
}

// The cover a lapsed call reserved goes back to its holder as far as it can, the rest is extinguished. Once per call (G1).
export function restoreLapsedPortableCall(pilot, g, c) {
  if (!isPortableGuarantee(g) || c.cover_settled) return 0;
  const holderId = callHolder(g, c);
  const reserved = Number.isSafeInteger(c.reserved_units) ? c.reserved_units : c.amount;
  if (!(reserved > 0)) return 0;
  const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
  let restored = 0;
  if (lot) {
    // Not onto units this guarantee still claims or that are paid for under another, within the cap and what was covered
    // at the start. A release by this holder earlier takes nothing from units it received since (G8: what it released is
    // counted, in relinquished).
    const kept = total(lotClaims(pilot, lot).filter(k => k.holder === holderId && (k.g === g || PAID_CALL.has(k.c.state))).map(k => k.claimed));
    const cur = lot.cover?.[g.id]?.[holderId] ?? 0;
    const claimedOnG = total((g.calls || []).filter(x => CLAIMING.has(x.state)).map(x => x.amount));      // c is lapsed
    const initialLeft = g.portable?.seeded ? g.portable.initial_covered - accounted(pilot, g) : reserved;
    restored = Math.max(0, Math.min(reserved, unitsOf(lot, holderId) - kept - cur, g.terms.cap.amount - claimedOnG - totalUnclaimedCovered(pilot, g), initialLeft));
    if (restored > 0) {
      placeHolderCover(pilot, lot, holderId);
      (lot.cover[g.id] ??= {})[holderId] = cur + restored;
      // Back on the slices the call claimed (where it was reserved from) first, then under keys the holder no longer
      // uses first (RT-M2).
      putSliceCover(pilot, lot, holderId, g.id, restored, slicesOfParts(lot, holderId, c.lot_units));
    }
  }
  if (g.portable) g.portable.extinguished = (g.portable.extinguished ?? 0) + (reserved - restored);
  c.cover_settled = {restored, extinguished: reserved - restored};
  return restored;
}

// A deal-mode call has been paid for units of these lots (G5): portable cover on what it paid for is extinguished, so
// those units can neither be called nor carry cover onward.
export function extinguishPaidCover(pilot, g, c) {
  if (!isDealModeGuarantee(g)) return;
  for (const lotId of new Set((c.lot_units || []).map(p => p.lot_id))) {
    const lot = pilot.s.origin_lots?.[lotId];
    if (!lot?.cover) continue;
    const claims = lotClaims(pilot, lot).filter(k => k.holder === g.creditor);
    const dealPaid = total(claims.filter(k => !k.portable && k.c.state === 'honored').map(k => k.claimed));
    placeHolderCover(pilot, lot, g.creditor);
    const paidFrom = slicesOfParts(lot, g.creditor, c.lot_units);
    for (const [gid, holders] of Object.entries(lot.cover)) {
      const own = total(claims.filter(k => k.g.id === gid).map(k => k.claimed));
      const over = (holders[g.creditor] ?? 0) - Math.max(0, unitsOf(lot, g.creditor) - own - dealPaid);
      // Off the slices the call paid for first (RT-M2).
      if (over > 0) { holders[g.creditor] -= over; addExtinguished(pilot, gid, over); takeSliceCover(pilot, lot, g.creditor, gid, over, paidFrom); }
    }
    cleanZeroSlices(lot);
  }
}

export function relinquishHolderCover(pilot, g, holderId, {signature, at, voidedCalls = [], voidedAmount = 0} = {}) {
  if (!isPortableGuarantee(g)) return 0;
  g.portable ??= {origin_deal_id: g.terms.origin_deal_id, seeded: false, initial_covered: 0, extinguished: 0, relinquished: {}};
  const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
  const unclaimed = lot?.cover?.[g.id]?.[holderId] ?? 0;
  if (lot?.cover?.[g.id]) {
    delete lot.cover[g.id][holderId];
    for (const s of lot.slices) if (s.holder_id === holderId) setSliceCover(s, g.id, 0);
    cleanZeroSlices(lot);
  }
  // A quantity, not a mark on the holder: units it receives later are covered as any holder's (G8).
  const prev = g.portable.relinquished?.[holderId];
  const released = [...(prev?.calls_released ?? []), ...voidedCalls];
  (g.portable.relinquished ??= {})[holderId] = {
    units: (prev?.units ?? 0) + unclaimed + voidedAmount,
    at,
    signature,
    ...(released.length ? {calls_released: released} : {}),
  };
  return unclaimed;
}

// ---------- reconciliation and conservation ----------

// Fail-closed reconciliation of `(issuerId, holderId)` against `ledger`, the journal and `s.origin_lots`: false unless its
// lots, journal and tracker rows agree on every key pair.
export function reconciledPair(pilot, issuerId, holderId, ledger) {
  if (!ledger || !Array.isArray(ledger)) return false;
  // A gap or an unreadable journal fails closed. Entries a compaction dropped do not: they were applied when written
  // (edges whose history the ledger never saw are listed in unseen_edges).
  if (!journalReadable(pilot)) return false;
  const A = pilot.s.participants?.[issuerId], H = pilot.s.participants?.[holderId];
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
      if (pilot.s.origin_lots_meta?.unseen_edges?.[k]) return false;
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

export function reconciledLotForHolder(pilot, g, holderId, ledger) {
  return isPortableGuarantee(g) && reconciledPair(pilot, g.issuer, holderId, ledger);
}

// The ways `g`'s cover breaks conservation (rule 8), [] when it holds.
export function portableViolations(pilot, g) {
  if (!isPortableGuarantee(g)) return [];
  const out = [];
  const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
  const holders = lot?.cover?.[g.id] ?? {};
  let unclaimedSum = 0;
  for (const [hid, u] of Object.entries(holders)) {
    if (!Number.isSafeInteger(u) || u < 0) { out.push(`portable conservation invariant failed on ${g.id}: invalid covered units ${u} for ${hid}`); continue; }
    const sliceU = lot ? unitsOf(lot, hid) : 0;
    if (u > sliceU) out.push(`portable conservation invariant failed on ${g.id}: holder ${hid} covered (${u}) > lot units (${sliceU})`);
    unclaimedSum += u;
  }
  // RT-M2: each holder's cover sits on its slices, the parts adding up to its unclaimed cover, none above its units.
  if (lot) {
    const ids = new Set([...Object.keys(holders), ...lot.slices.filter(s => s.cover?.[g.id] !== undefined).map(s => s.holder_id)]);
    for (const hid of ids) {
      const mine = lot.slices.filter(s => s.holder_id === hid), parts = total(mine.map(s => sliceCover(s, g.id)));
      if (parts !== coverIn(holders[hid]) || mine.some(s => sliceCover(s, g.id) > s.units)) {
        out.push(`portable conservation invariant failed on ${g.id}: holder ${hid}'s cover on its slices (${parts}) is not its unclaimed cover (${holders[hid] ?? 0}) within their units`);
      }
    }
  }
  const claimedSum = (g.calls || []).filter(c => CLAIMING.has(c.state)).reduce((a, c) => a + c.amount, 0);
  if (unclaimedSum + claimedSum > g.terms.cap.amount) out.push(`portable conservation invariant failed on ${g.id}: unclaimed (${unclaimedSum}) + claimed (${claimedSum}) > cap (${g.terms.cap.amount})`);
  if (g.portable?.seeded && Number.isSafeInteger(g.portable.initial_covered)) {
    const ext = g.portable.extinguished ?? 0;
    const rel = Object.values(g.portable.relinquished ?? {}).reduce((a, r) => a + (r?.units ?? 0), 0);
    if (unclaimedSum + claimedSum + ext + rel > g.portable.initial_covered) {
      out.push(`portable conservation invariant failed on ${g.id}: total accounted (${unclaimedSum + claimedSum + ext + rel}) > initial_covered (${g.portable.initial_covered})`);
    }
  }
  return out;
}

export function assertPortableConservation(pilot, targetG = null) {
  for (const g of targetG ? [targetG] : guaranteesOf(pilot)) {
    const [first] = portableViolations(pilot, g);
    if (first) throw new Error(first);
  }
}

// Removes unclaimed cover a broken state counts beyond conservation (cover only goes down, so it can neither move nor be
// called). Returns how much.
function repairCover(pilot, g) {
  const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
  const holders = lot?.cover?.[g.id];
  if (!holders) return 0;
  let removed = 0;
  for (const [hid, u] of Object.entries(holders)) {
    if (!Number.isSafeInteger(u) || u < 0) { delete holders[hid]; continue; }
    const over = u - unitsOf(lot, hid);
    if (over > 0) { holders[hid] = u - over; addExtinguished(pilot, g.id, over); removed += over; }
  }
  const claimed = total((g.calls || []).filter(c => CLAIMING.has(c.state)).map(c => c.amount));
  let excess = totalUnclaimedCovered(pilot, g) + claimed - g.terms.cap.amount;
  if (g.portable?.seeded && Number.isSafeInteger(g.portable.initial_covered)) excess = Math.max(excess, accounted(pilot, g) - g.portable.initial_covered);
  for (const hid of Object.keys(holders).sort(cmpStr).reverse()) {
    if (!(excess > 0)) break;
    const n = Math.min(holders[hid], excess);
    holders[hid] -= n; excess -= n; removed += n;
  }
  // The slices carry what is left: what was removed comes off those a transfer could move first (RT-M2).
  const ids = new Set([...Object.keys(holders), ...lot.slices.filter(s => s.cover?.[g.id] !== undefined).map(s => s.holder_id)]);
  for (const hid of ids) for (const [s, n] of placement(pilot, lot, hid, g.id)) setSliceCover(s, g.id, n);
  cleanZeroSlices(lot);
  return removed;
}

// Migration (RT-M2): every holder's cover recorded on the slices it sits on. State written before slices carried their
// parts has them placed (on a holder's one slice exactly; across keys, on those it no longer uses first). Returns
// whether anything changed.
function placeAllCover(pilot) {
  let changed = false;
  for (const lot of Object.values(pilot.s.origin_lots || {})) {
    if (!lot?.cover || !Array.isArray(lot.slices)) continue;
    const holders = new Set(Object.values(lot.cover).flatMap(h => Object.keys(h ?? {})));
    for (const s of lot.slices) if (s.cover) holders.add(s.holder_id);
    for (const hid of holders) if (placeHolderCover(pilot, lot, hid)) changed = true;
  }
  return changed;
}

// After a movement, and at startup: a guarantee found broken (a state an earlier release wrote) has its excess cover
// removed instead of stopping the payment ledger. Returns whether anything was removed.
function repairBroken(pilot, issuerPubkey = null) {
  let changed = false;
  for (const g of guaranteesOf(pilot)) {
    if (!isPortableGuarantee(g)) continue;
    const lot = pilot.s.origin_lots?.[g.terms.origin_deal_id];
    if (issuerPubkey && lot?.issuer_pubkey !== issuerPubkey) continue;
    const [first] = portableViolations(pilot, g);
    if (!first) continue;
    const removed = repairCover(pilot, g);
    alarm(pilot, `${first}; ${removed} units of unclaimed cover removed`);
    if (removed > 0) changed = true;
  }
  return changed;
}

export {UNHONORED_OR_ISSUING};
