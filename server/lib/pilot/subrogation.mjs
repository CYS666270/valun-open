// Subrogation (fix inbox #139; QUEUE 398, M-046): a backer that honored a guarantee call takes over the part of the
// issuer's note it paid for. Since #107 that part of the issuer's note to the holder (the creditor, or the portable
// holder that called) is held for backers: the holder can no longer spend, set off or redeem it. This module moves it
// to the backer as a payment by debt transfer of the issuer's own note that pays no deal: the issuer's note to the holder
// falls by the call's amount H and its note to the backer rises by H (tracker v3.2 POST /notes/transfer, the seven
// signatures of lib/pilot/novation.mjs TRANSFER_SLOTS: the holder (as payer) its prior acknowledgment and new state of
// the held edge and the new note to the backer, the issuer its two new notes, the backer (as payee) its prior
// acknowledgment and new note). The issuer's total owed does not change; the holder gives up only what is already held
// (it was paid for it with the backer's honor note); the backer gets a claim on the issuer for what it paid, a note, not
// coins, until the issuer clears it (a set-off) or the backer redeems it.
//
// The record is a transfer (s.transfers vt_..., kind 'transfer', deal_id null) with subrogation {guarantee_id, call_id,
// amount}. Released clients (valun 0.7.1 to 0.8.0) sign the issuer's role of any transfer of their own debt that leaves
// what they owe in all unchanged (novation.py _issuer: it reads no deal), so the issuer's item is listed to every client.
// A released client refuses a holder's or backer's transfer item that names no deal, so those items are listed only to a
// client that declares the consent role 'subrogation' (X-Valun-Features; valun 0.8.1 declares it with the set-off role),
// and only such clients, or server-run agents, are asked: Valun opens a subrogation only when its holder and its backer
// can sign it by themselves (subrogationBlock).
//
// While it collects signatures a subrogation holds nothing: other payments, notes and set-offs on its two edges go
// ahead, and a payment by transfer or a held note supersedes it at once (Pilot.supersedeSubrogationsOn); it is then
// opened again on a later consent poll (proposeSubrogations, at most once per SUBROGATION_RETRY_MS per call). Being
// applied, it holds its edges as every transfer does. The held part stays held until the tracker applies it; then the
// call records subrogated_amount, and GuaranteeBook.paidOnPair (held_for_backers) and the holder's tracker claim fall by
// the same amount in one step (subrogationApplied, in Pilot.transferApplied).
import crypto from 'node:crypto';
import {PilotError} from './core.mjs';
import {edgeKey} from './journal.mjs';
import {novationTimestamp} from './novation.mjs';
import {TRANSFER_MS} from './caps.mjs';
import {syncOriginLotRedemptions} from './lots.mjs';
import {NETWORK} from './units.mjs';
// valun-mandate/1 (fix inbox #54): an owner that honored a call on its mandate cover takes over the part it paid for the
// same way. mandate-pilot.mjs gives such a call as a guarantee and its call ({g, c}: g.mandate true, g.id the mandate,
// g.issuer the agent, g.backer the owner); its transfers name {mandate_id, call_id, amount}. Used only inside functions.
import {subrogationCallOf, honoredForSubrogation} from './mandate-pilot.mjs';

// A subrogation collects signatures for at most this long, and never past its T + this: the clients sign a consent
// whose T is at most 55 minutes old (CONSENT_WINDOW_MS), the tracker one at most an hour old.
export const SUBROGATION_TTL_MS = 50 * 60e3;
// Each honored call is looked at for opening at most once per this long (as a consent poll's set-offs are).
export const SUBROGATION_RETRY_MS = 30e3;
// After a party refused one, none is opened for that call for this long; after one ended failed for its own reasons
// (a mandate changed, the tracker refused it), for this long.
export const SUBROGATION_REFUSED_COOLDOWN_MS = 24 * 3600e3, SUBROGATION_FAILED_COOLDOWN_MS = 3600e3;
// What failed because something else changed meanwhile: opened again at the next poll.
const RETRY_AT_ONCE = new Set(['edge_changed', 'payment_attempt', 'held_note', 'note_in_progress', 'setoff_applying', 'setoff_locked', 'anchor_stale',
  'key_revoked', 'novation_expired', 'claim_not_held', 'redemption_in_flight']);
const LIVE = new Set(['collecting', 'applying']), UNRESOLVED = new Set(['outcome_unknown', 'inconsistent']);
const NOTE_CLOCK_WAIT_MS = 3000;
const iso = t => new Date(t).toISOString();
const pause = ms => new Promise(r => setTimeout(r, ms));
const edgeState = n => (n ? {total: Number(n.amount_collected), timestamp: n.timestamp, signature: n.signature} : null);
const sameState = (a, b) => (a == null ? b == null : b != null && a.total === b.total && a.timestamp === b.timestamp && a.signature === b.signature);

export const isSubrogation = t => !!t?.subrogation;
// What of call c is not subrogated yet (calls are subrogated whole: 0 or c.amount).
export const unsubrogated = c => Math.max(0, (c?.amount ?? 0) - (c?.subrogated_amount ?? 0));
export const subrogatedOf = c => c?.subrogated_amount ?? 0;

// The subrogation transfers of call `callId`, in the order they were made.
export function transfersOfCall(pilot, callId) {
  return Object.values(pilot.s.transfers || {}).filter(t => t.subrogation?.call_id === callId).sort((a, b) => a.created_at.localeCompare(b.created_at));
}
// The live (collecting or applying) subrogations on any of `edges`.
export function liveSubrogationsOn(pilot, edges) {
  const set = new Set(edges);
  return Object.values(pilot.s.transfers || {}).filter(t => t.subrogation && LIVE.has(pilot.sweepTransfer(t).state)
    && (set.has(t.from_edge.edge) || set.has(t.to_edge.edge)));
}

function partiesOf(pilot, g, c) {
  const P = pilot.s.participants;
  return {I: P[g.issuer], C: P[pilot.guarantees.callHolder(g, c)], G: P[g.backer]};
}
// The role a participant has in the subrogation of call c: issuer, holder, backer, or null.
function roleIn(pilot, g, c, id) {
  if (id === g.issuer) return 'issuer';
  if (id === g.backer) return 'backer';
  return id === pilot.guarantees.callHolder(g, c) ? 'holder' : null;
}

// Whether the client of participant p signs a subrogation by itself: the server runs it, or its client declared the
// consent role 'subrogation' (X-Valun-Features) in the last 7 days (Pilot.consentCapable).
export function subrogationCapable(pilot, p) { return !!p && pilot.consentCapable(p, 'subrogation'); }

// The holder's and the backer's owners' conditions (checked when one is opened, at every consent and before it is
// applied): set-offs allowed (auto_clear: like a set-off, it moves only what is already paid for), the mandate not ended;
// for the backer also credit allowed and the issuer not refused. Neither the backer's accept_notes_from nor its
// max_accept_per_issuer applies: its own signed guarantee and honor are why it takes this claim, and the claim costs it
// nothing (it paid the call already). The rule that stops it, or null.
export function recipientRule(pilot, q, {issuer, backer = false}) {
  const m = pilot.effectiveLimits(q);
  if (m.auto_clear !== true) return 'auto_clear';
  if (m.expires_at && Date.parse(m.expires_at) < pilot.now() && !pilot.sandboxClockOnlyExpired(q)) return 'expires_at';
  if (backer) {
    if (m.may_accept_credit === false) return 'may_accept_credit';
    if (Array.isArray(m.refuse_notes_from) && m.refuse_notes_from.includes(issuer.id)) return 'refuse_notes_from';
  }
  return null;
}

// Why Valun does not open the subrogation of honored call c of guarantee g now, from its own records only (no tracker
// read), or null: {reason, role?} (role: whose side it is on, issuer, holder or backer).
export function subrogationBlock(pilot, g, c) {
  if (!pilot.circulating) return {reason: 'circulation_off'};
  if (c.state !== 'honored' || !(unsubrogated(c) > 0)) return {reason: 'not_due'};
  const {I, C, G} = partiesOf(pilot, g, c);
  for (const [role, q] of [['issuer', I], ['holder', C], ['backer', G]]) {
    if (!q || q.status !== 'active' || !q.pubkey) return {reason: 'no_key', role};
    if (!pilot.circulationFor(q)) return {reason: 'circulation_off', role};
  }
  if (new Set([I.id, C.id, G.id]).size !== 3) return {reason: 'invalid'};
  // The backer's note paid the holder's key; the backer signs this with the key it honored with.
  if (!c.keys || c.keys.recipient !== C.pubkey) return {reason: 'key_changed', role: 'holder'};
  if (c.keys.issuer !== G.pubkey) return {reason: 'key_changed', role: 'backer'};
  try { pilot.novatingIssuerCheck(I, G); }
  catch (e) { if (e instanceof PilotError) return {reason: e.extra?.rule ?? e.code, role: 'issuer'}; throw e; }
  for (const [role, q] of [['holder', C], ['backer', G]]) {
    const rule = recipientRule(pilot, q, {issuer: I, backer: role === 'backer'});
    if (rule) return {reason: rule, role};
    if (!subrogationCapable(pilot, q)) return {reason: 'client', role};
  }
  return null;
}

// After a refusal (24 h) or a failure of its own (1 h), none is opened for the call: {reason, by?, code?, until}, or null.
function cooling(pilot, c) {
  const now = pilot.now();
  for (const t of transfersOfCall(pilot, c.id).reverse()) {
    const at = Date.parse(t.updated_at);
    if (t.state === 'refused' && now - at < SUBROGATION_REFUSED_COOLDOWN_MS) return {reason: 'refused', by: t.result?.by ?? null, until: iso(at + SUBROGATION_REFUSED_COOLDOWN_MS)};
    if (t.state === 'failed' && !RETRY_AT_ONCE.has(t.result?.code) && now - at < SUBROGATION_FAILED_COOLDOWN_MS) return {reason: 'failed', code: t.result?.code ?? null, until: iso(at + SUBROGATION_FAILED_COOLDOWN_MS)};
  }
  return null;
}

// The latest timestamp any recorded transfer has on one of `edges` (0: none): a new subrogation is later still, so that
// no client is asked to sign two operations at the same edge and timestamp (rule R4).
function lastTransferTimestamp(pilot, edges) {
  const set = new Set(edges);
  let t = 0;
  for (const x of Object.values(pilot.s.transfers || {})) {
    if ((set.has(x.from_edge?.edge) || set.has(x.to_edge?.edge)) && Number.isSafeInteger(x.timestamp) && x.timestamp > t) t = x.timestamp;
  }
  return t;
}

// The tracker's note of edge k, and whether it reconciles exactly with Valun's journal (its expected total and its
// last state); an absent note reconciles when the journal expects nothing on k.
function reconciled(pilot, k, note) {
  const e = pilot.s.edges?.[k];
  if (!note) return !(e?.expected_total > 0);
  return !!e && e.expected_total === Number(note.amount_collected) && pilot.exactEdge(k, note);
}

// Opens the subrogation of honored call c of guarantee g, with the lock held; never calls serial(). Everything is
// checked first and a check that fails records nothing ({skipped: reason}); a live one whose two edges are still as it
// found them stays ({skipped: 'open', transfer}), one whose edges moved is ended (failed, edge_changed) and made again.
// The server-run parties sign at once (Pilot.serverSignatures); with every slot signed it is applied in this call.
// `wait`: wait once for a timestamp ending in 999 ms (at most NOTE_CLOCK_WAIT_MS). Returns {transfer} or {skipped}.
export async function proposeSubrogation(pilot, g, c, {wait = true} = {}) {
  if (pilot.writeRefusal()) return {skipped: 'tracker_downgraded'};
  const block = subrogationBlock(pilot, g, c);
  if (block) return {skipped: block.reason, role: block.role ?? null};
  const mine = transfersOfCall(pilot, c.id).map(t => pilot.sweepTransfer(t));
  if (mine.some(t => t.state === 'applying' || UNRESOLVED.has(t.state))) return {skipped: 'busy'};
  const cool = cooling(pilot, c);
  if (cool) return {skipped: cool.reason};
  const {I, C, G} = partiesOf(pilot, g, c), H = unsubrogated(c);
  const fromEdge = edgeKey(I.pubkey, C.pubkey), toEdge = edgeKey(I.pubkey, G.pubkey);
  const open = mine.find(t => t.state === 'collecting') ?? null;
  // One subrogation at a time on an edge: the first to apply would leave the other stale.
  if (liveSubrogationsOn(pilot, [fromEdge, toEdge]).some(t => t !== open)) return {skipped: 'busy'};
  const blocked = pilot.subrogationPaymentBlock([fromEdge, toEdge]);
  if (blocked) return {skipped: blocked};
  const fresh = await pilot.checkNovationFreshness();
  if (!fresh.fresh) return {skipped: 'anchor_stale'};
  const ledger = await pilot.ledger();
  if (syncOriginLotRedemptions(pilot, ledger, {onlyIfPortable: true})) pilot.save();
  const [fromNote, toNote] = await Promise.all([pilot.basis.note(I.pubkey, C.pubkey), pilot.basis.note(I.pubkey, G.pubkey)]);
  const from = edgeState(fromNote), to = edgeState(toNote);
  if (!from || !reconciled(pilot, fromEdge, fromNote) || !reconciled(pilot, toEdge, toNote)) return {skipped: 'not_reconciled'};
  // The call's amount must be held on the holder's current edge, and that edge must cover everything held on it.
  const outstanding = from.total - Number(fromNote.amount_redeemed ?? 0);
  const held = pilot.heldForBackersOnEdge(fromEdge, ledger, fromNote), frozen = pilot.portableCallHoldOnEdge(fromEdge, ledger, fromNote);
  if (held < H || outstanding < held + frozen) return {skipped: 'claim_not_held'};
  if (await pilot.redemptionInFlight(I.id, C.id)) return {skipped: 'redemption_in_flight'};
  if (open) {
    if (sameState(from, open.from_edge.before) && sameState(to, open.to_edge.before) && pilot.transferKeysCurrent(open)) return {skipped: 'open', transfer: open};
    pilot.endTransfer(open, 'failed', 'edge_changed');
  }
  const after = Math.max(from.timestamp, to?.timestamp ?? 0, pilot.liveSetoffTimestamp(fromEdge), pilot.liveSetoffTimestamp(toEdge), lastTransferTimestamp(pilot, [fromEdge, toEdge]));
  const r = novationTimestamp({now: pilot.now(), residue: TRANSFER_MS, after});
  if (r.timestamp === undefined) {
    if (wait && r.ahead_ms <= NOTE_CLOCK_WAIT_MS) { await pause(r.ahead_ms + 5); return proposeSubrogation(pilot, g, c, {wait: false}); }
    return {skipped: 'timestamp_ahead', retry_after_ms: r.ahead_ms};
  }
  const now = pilot.now(), T = r.timestamp;
  const t = {id: 'vt_' + crypto.randomBytes(8).toString('hex'), kind: 'transfer', deal_id: null, state: 'collecting', attempt: mine.length + 1, regenerated_from: null,
    created_at: iso(now), expires_at: iso(Math.min(now + SUBROGATION_TTL_MS, T + SUBROGATION_TTL_MS)), updated_at: iso(now),
    network: NETWORK, tracker_nft_id: pilot.basis.nft, denomination: pilot.basis.denomination, timestamp: T, amount: H, quote_digest: null,
    subrogation: g.mandate ? {mandate_id: g.id, call_id: c.id, amount: H} : {guarantee_id: g.id, call_id: c.id, amount: H},
    issuer: {id: I.id, pubkey: I.pubkey}, payer: {id: C.id, pubkey: C.pubkey}, payee: {id: G.id, pubkey: G.pubkey},
    from_edge: {edge: fromEdge, before: from, new_total: from.total - H, revision: 1},
    to_edge: {edge: toEdge, before: to, new_total: (to?.total ?? 0) + H, revision: 1},
    slots: {}, messages: {}, completion_signature: null, pay_signature: null, approval_id: null, result: null, fallback_after: null, history: []};
  t.messages = await pilot.messagesFor(t);
  let signed;
  try { signed = await pilot.serverSignatures(t, ['payer', 'issuer', 'payee']); }
  catch (e) { if (e instanceof PilotError && e.status === 503) return {skipped: 'signer_unavailable'}; throw e; }
  Object.assign(t.slots, signed);
  (pilot.s.transfers ??= {})[t.id] = t;
  pilot.transferEvent(t, 'created', {state: t.state, subrogation: true});
  pilot.save(); pilot.transferAudit(t, 'transfer.created', {subrogation: t.subrogation});
  if (pilot.transferComplete(t)) await pilot.applyTransfer(t);
  return {transfer: t};
}

// The honored calls to look at for opening (those of participant p, or all), oldest first, each at most once per
// SUBROGATION_RETRY_MS (a call whose own records already stop it costs nothing), then opened under the lock. Never
// throws. Returns the ids of the transfers opened.
export async function proposeSubrogations(pilot, p = null) {
  try {
    if (!pilot.circulating || !pilot.guarantees) return [];
    const now = pilot.now(), tried = (pilot.subrogationTried ??= new Map()), due = [];
    for (const {g, c} of pilot.mandates ? honoredForSubrogation(pilot) : []) {
      if (p && roleIn(pilot, g, c, p.id) === null) continue;
      if (now - (tried.get(c.id) ?? -Infinity) < SUBROGATION_RETRY_MS) continue;
      if (subrogationBlock(pilot, g, c)) continue;
      due.push({g, c});
    }
    for (const g of pilot.guarantees.list()) {
      if (p && p.id !== g.issuer && p.id !== g.backer && !g.calls.some(c => pilot.guarantees.callHolder(g, c) === p.id)) continue;
      for (const c of g.calls) {
        if (c.state !== 'honored' || !(unsubrogated(c) > 0)) continue;
        if (p && roleIn(pilot, g, c, p.id) === null) continue;
        if (now - (tried.get(c.id) ?? -Infinity) < SUBROGATION_RETRY_MS) continue;
        if (subrogationBlock(pilot, g, c)) continue;
        due.push({g, c});
      }
    }
    if (!due.length) return [];
    due.sort((a, b) => (a.c.honored_at ?? '').localeCompare(b.c.honored_at ?? '') || a.c.id.localeCompare(b.c.id));
    return await pilot.serial(async () => {
      const out = [];
      for (const {g, c} of due) {
        tried.set(c.id, now);
        const r = await proposeSubrogation(pilot, g, c);
        if (r.transfer && !r.skipped) out.push(r.transfer.id);
      }
      return out;
    });
  } catch (e) { pilot.log?.(`Pilot: could not open a subrogation: ${e?.message ?? e}`); return []; }
}

// After an honor is recorded (lock held): opened at once when it can be (waiting at most NOTE_CLOCK_WAIT_MS for a
// timestamp, as a consent poll does). Never throws.
export async function proposeAfterHonor(pilot, g, c) {
  try { if (pilot.circulating) await proposeSubrogation(pilot, g, c); }
  catch (e) { pilot.log?.(`Pilot: could not open the subrogation of call ${c.id}: ${e?.message ?? e}`); }
}

// The call a subrogation transfer moves, while it is still to be moved as the transfer moves it: {g, c} or null.
export function dueCall(pilot, t) {
  if (t.subrogation?.mandate_id) {
    const x = subrogationCallOf(pilot, t.subrogation.call_id);
    return x && x.g.id === t.subrogation.mandate_id && x.c.state === 'honored' && unsubrogated(x.c) === t.amount && x.c.holder === t.payer.id && x.g.backer === t.payee.id
      && x.g.issuer === t.issuer.id ? x : null;
  }
  const g = pilot.s.guarantees?.[t.subrogation?.guarantee_id], c = g?.calls.find(x => x.id === t.subrogation.call_id);
  return c && c.state === 'honored' && unsubrogated(c) === t.amount && pilot.guarantees.callHolder(g, c) === t.payer.id && g.backer === t.payee.id
    && g.issuer === t.issuer.id ? {g, c} : null;
}

// The owners' conditions again, for one role of subrogation t (Pilot.roleCheck: at every consent and before apply);
// throws 403 payment_not_accepted with the rule.
export function subrogationRoleCheck(pilot, t, role) {
  const P = pilot.s.participants, I = P[t.issuer.id], C = P[t.payer.id], G = P[t.payee.id];
  if (role === 'issuer') return pilot.novatingIssuerCheck(I, G, {pubkey: t.issuer.pubkey});
  const q = role === 'payee' ? G : C;
  const rule = recipientRule(pilot, q, {issuer: I, backer: role === 'payee'});
  if (rule) pilot.refusePayment(role, rule, `${q.handle}'s owner does not allow this subrogation now (${rule})`);
}

// Why subrogation t can no longer be applied as it is (with the lock held, right before it is sent), or null: its call
// was subrogated meanwhile, a payment, a held note or a note being recorded is on its edges, or the call's amount is no
// longer held on its from-edge. Reads the tracker (a BasisError is the caller's: left applying).
export async function subrogationApplyBlock(pilot, t) {
  if (!dueCall(pilot, t)) return 'already_subrogated';
  const blocked = pilot.subrogationPaymentBlock([t.from_edge.edge, t.to_edge.edge], {exceptTransfer: t.id});
  if (blocked) return blocked;
  const held = await pilot.heldForBackersOnEdgeAsync(t.from_edge.edge), frozen = await pilot.portableCallHoldOnEdgeAsync(t.from_edge.edge);
  const n = await pilot.basis.note(t.issuer.pubkey, t.payer.pubkey);
  const outstanding = Number(n?.amount_collected ?? 0) - Number(n?.amount_redeemed ?? 0);
  if (held < t.amount || outstanding < held + frozen) return 'claim_not_held';
  if (await pilot.redemptionInFlight(t.issuer.id, t.payer.id)) return 'redemption_in_flight';
  return null;
}

// What a consent item of subrogation t says about it (context.subrogation): the guarantee, the call and the amount, the
// three parties with the keys this transfer names, and, for the holder and the backer, the backer's honor note (its
// state as the backer signed it) for their clients to verify offline with the guarantee they read (GET /guarantees/{id}).
export function subrogationContext(pilot, t, role) {
  if (t.subrogation.mandate_id) {
    const x = subrogationCallOf(pilot, t.subrogation.call_id), n = x?.c.note;
    return {mandate_id: t.subrogation.mandate_id, call_id: t.subrogation.call_id, amount: t.amount,
      backer: {id: t.payee.id, pubkey: t.payee.pubkey}, issuer: {id: t.issuer.id, pubkey: t.issuer.pubkey}, holder: {id: t.payer.id, pubkey: t.payer.pubkey},
      ...(role !== 'issuer' && n ? {honor_note: {total: n.total, timestamp: n.timestamp, signature: n.signature}} : {})};
  }
  const g = pilot.s.guarantees?.[t.subrogation.guarantee_id], c = g?.calls.find(x => x.id === t.subrogation.call_id);
  const n = c?.note;
  return {guarantee_id: t.subrogation.guarantee_id, call_id: t.subrogation.call_id, amount: t.amount,
    backer: {id: t.payee.id, pubkey: t.payee.pubkey}, issuer: {id: t.issuer.id, pubkey: t.issuer.pubkey}, holder: {id: t.payer.id, pubkey: t.payer.pubkey},
    ...(role !== 'issuer' && n ? {honor_note: {total: n.total, timestamp: n.timestamp, signature: n.signature}} : {})};
}

// The tracker applied subrogation t (Pilot.transferApplied, which saves): its call records what moved to the backer.
// The journal entries the caller wrote moved the call's lot units (lots.mjs consumeSubrogationLots) before this.
export function subrogationApplied(pilot, t) {
  if (t.subrogation.mandate_id) {
    if (!pilot.mandates?.syncSubrogated(t.subrogation.call_id, t.amount, {transferId: t.id, at: t.applied_at ?? null}))
      pilot.log?.(`Pilot: ALARM: subrogation ${t.id} applied, but its mandate call ${t.subrogation.call_id} is not on record as honored`);
    pilot.store.audit({type: 'mandate.subrogated', mandate: t.subrogation.mandate_id, call: t.subrogation.call_id, transfer: t.id, amount: t.amount});
    return;
  }
  const g = pilot.s.guarantees?.[t.subrogation.guarantee_id], c = g?.calls.find(x => x.id === t.subrogation.call_id);
  if (!c) { pilot.log?.(`Pilot: ALARM: subrogation ${t.id} applied, but its guarantee call ${t.subrogation.call_id} is not on record`); return; }
  c.subrogated_amount = subrogatedOf(c) + t.amount;
  c.subrogation_transfer_id = t.id;
  c.subrogated_at = t.applied_at;
  const portable = pilot.guarantees.isPortable(g);
  pilot.guarantees.event(g, 'basis-tracker', 'subrogated', {call_id: c.id, amount: t.amount, transfer_id: t.id, ...(portable ? {holder: t.payer.id} : {})});
  pilot.store.audit({type: 'guarantee.subrogated', guarantee: g.id, call: c.id, transfer: t.id, amount: t.amount});
}

// How the subrogation of honored call c stands, for its guarantee's view (GuaranteeBook.callView), as `viewerId` may see
// it: {state: 'done', amount, transfer_id, at} | {state: 'signing' | 'applying', amount, transfer_id, expires_at,
// waiting_for: ['you' | 'issuer' | 'holder' | 'backer', ...]} | {state: 'waiting', amount, waiting_for?} |
// {state: 'unresolved', amount}. waiting_for names whose signature is missing; while none is open, why not, without the
// other parties' settings: 'your_<rule>' when it is the viewer's own, else 'counterparty' (or what holds it: refused,
// failed, ...). null for a call that is not honored, or with circulating credit off before anything moved.
export function subrogationView(pilot, g, c, viewerId) {
  if (c.state !== 'honored') return null;
  const done = subrogatedOf(c);
  if (done > 0 && unsubrogated(c) === 0) return {state: 'done', amount: done, transfer_id: c.subrogation_transfer_id ?? null, at: c.subrogated_at ?? null};
  if (!pilot.circulating) return null;
  const amount = unsubrogated(c), me = roleIn(pilot, g, c, viewerId), ts = transfersOfCall(pilot, c.id);
  const live = ts.find(t => LIVE.has(pilot.sweepTransfer(t).state));
  if (live) {
    const waiting = [['issuer', 'issuer'], ['payer', 'holder'], ['payee', 'backer']]
      .filter(([r]) => pilot.slotsOf(live, r).some(s => !live.slots[s.name]?.signature)).map(([, w]) => (w === me ? 'you' : w));
    return {state: live.state === 'applying' ? 'applying' : 'signing', amount, transfer_id: live.id, expires_at: live.expires_at, waiting_for: waiting};
  }
  if (ts.some(t => UNRESOLVED.has(t.state))) return {state: 'unresolved', amount};
  const cool = cooling(pilot, c);
  if (cool) return {state: 'waiting', amount, waiting_for: cool.reason === 'refused' ? (cool.by === roleOfSlot(me) ? 'your_refusal' : 'refused') : 'failed', until: cool.until};
  const b = subrogationBlock(pilot, g, c);
  return {state: 'waiting', amount, ...(b ? {waiting_for: b.role ? (b.role === me ? `your_${b.reason}` : 'counterparty') : b.reason} : {})};
}
const roleOfSlot = me => (me === 'holder' ? 'payer' : me === 'backer' ? 'payee' : me);

// QUEUE 428 (M-117): plain-English guidance beside call.subrogation when it is not yet done, naming the 0.8.1 role
// declaration or consent pass that unblocks it without altering call.subrogation's own keys.
export function subrogationNote(v) {
  if (!v || v.state === 'done') return null;
  if (v.state === 'applying') return `Subrogation transfer ${v.transfer_id} has all signatures and is being applied on the tracker.`;
  if (v.state === 'signing') return v.waiting_for?.includes('you')
    ? `Subrogation transfer ${v.transfer_id} is open until ${v.expires_at} and waiting for your signature: run a consent pass (valun clearing run, valun_status/valun_inbox with set-off consents on, or valun consents for the issuer role) or sign GET /pilot/v1/consents.`
    : `Subrogation transfer ${v.transfer_id} is open until ${v.expires_at}; your slots are signed, waiting for ${(v.waiting_for ?? []).join(' and ') || 'counterparty'}.`;
  if (v.state === 'unresolved') return 'An earlier subrogation transfer ended with an unresolved tracker state; wait for reconciliation before another opens.';
  const w = v.waiting_for;
  if (w === 'your_client') return 'Your client has not declared the subrogation consent role yet (X-Valun-Features: consents/1;roles=...subrogation). Read or run consents with valun 0.8.1 or later and set-off consents enabled (e.g. valun_status, valun_inbox, or valun clearing run) so Valun can open the subrogation transfer.';
  if (w === 'counterparty') return 'Waiting for the other parties to allow and declare subrogation on valun 0.8.1 or later (holder and backer need set-off consents enabled and a 0.8.1+ read declaring subrogation; the issuer needs novate_own_debt / issuer consents enabled) before Valun opens the subrogation transfer.';
  if (w === 'your_auto_clear') return 'Your owner settings have auto_clear off; enable set-off consents (auto_clear) so Valun can open the subrogation transfer.';
  if (w === 'your_novate_own_debt') return 'Your owner settings have novate_own_debt off; enable issuer transfer consents (novate_own_debt) so Valun can open the subrogation transfer.';
  if (w === 'your_key_changed') return 'Your agent key changed after this call was honored, so the held claim sits under an earlier key and cannot be subrogated automatically.';
  if (w === 'your_refusal' || w === 'refused') return `A party refused an earlier subrogation transfer; Valun waits until ${v.until} before opening another.`;
  if (w === 'failed') return `An earlier subrogation transfer failed; Valun waits until ${v.until} before opening another.`;
  return `Subrogation is waiting${w ? ` (${w})` : ''}; run a consent pass on valun 0.8.1 or later once ready.`;
}
