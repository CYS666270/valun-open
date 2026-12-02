// Settlement modes of a deal (fix inbox #265, M-109; QUEUE 350, M-046; docs/PILOT-API.md "Settlement modes"). Terms may
// carry settlement_mode; absent means 'additional', as every deal before it:
//   additional           new debt: completing the deal issues a new note on top of what the payer already owes.
//   rollover             with supersedes_deal_id: new signed terms for an earlier deal of the same payer and payee, for
//                        exactly its price, while the payee still holds all of that deal's note, untouched. Completing it
//                        posts NO note: the earlier note stays the one record of the debt (its lot, and every guarantee
//                        naming it, unchanged); the earlier deal is marked superseded and this one ends rolled_over.
//                        Nothing is paid or settled.
//   bilateral_discharge  with supersedes_deal_id: work that pays off a debt. This deal's payee owes this deal's payer
//                        under the named deal (whose payer it was): it does new work, and when the payer accepts the
//                        delivery, the payer signs its note for the price as in any deal. That note and the earlier one
//                        are opposite debts of the same two, so the server opens the two-party set-off of them (both edges
//                        lowered by the price, or by what can still be cancelled), which applies only once both sign it
//                        (lib/pilot/clearing.mjs; Pilot.proposeDischarge). Applied, the named deal reads discharged (or
//                        partially_discharged), and every figure of that debt is what the tracker then shows. The payer
//                        is the named deal's payee, or (QUEUE 420, the law of reflux) any later holder of units of its
//                        note, which brings them back to their issuer at par: the set-off is then between the two of
//                        them, and the named deal's payee, no party of it, is told only what it cancelled.
//   discharge            refused (409 settlement_mode_unavailable): the tracker has no operation by which a holder alone
//                        lowers what it is owed.
// Both fail closed: a claim that moved, was set off or redeemed, is claimed or held by a guarantee, is part of an
// operation under way, or does not reconcile with the tracker is neither rolled over nor discharged.
// core.mjs imports this module and this module imports PilotError from it; neither uses the other's bindings at load
// time, only inside functions, so the import cycle is safe (as with guarantees.mjs).
import {PilotError} from './core.mjs';
import {BasisError} from '../basis.mjs';
import {bilateralPackage} from './clearing.mjs';
import {edgeKey} from './journal.mjs';
import {ensureHonorCallLot, holderLotMovable, lotClaims, previewHolderLots, reconciledPair, syncOriginLotRedemptions} from './lots.mjs';
import {statusClass} from './status.mjs';
import {amt} from './units.mjs';
// Wave 33: a presentment whose deal waits for the issuer holds its pair (presentment.mjs imports core.mjs and uses what
// it imports only inside functions, so the cycle is safe).
import {presentmentHoldsPair} from './presentment.mjs';

export const SETTLEMENT_MODES = Object.freeze(['additional', 'rollover', 'bilateral_discharge', 'discharge']);
const DEAL_RE = /^vd_[0-9a-f]{16}$/;
const DISCHARGE_TARGET_RE = /^(?:vd|vgc)_[0-9a-f]{16}$/;
const targetLabel = id => `${id.startsWith('vgc_') ? 'guarantee call' : 'deal'} ${id}`;
const UNPAID_CALL = new Set(['open', 'failed', 'issuing']);
const RETRY_MS = 60000;

export const isRollover = terms => terms?.settlement_mode === 'rollover';
export const isDischarge = terms => terms?.settlement_mode === 'bilateral_discharge';

// Wave 34 (multi-origin FIFO lot presentment): a bilateral discharge may pay off units of 2 to 8 origins of the same
// issuer at once, `supersedes_deal_ids` [{origin_id, amount}] beside `supersedes_deal_id` (= its first origin_id, so a
// reader of one target still reads the first), the amounts summing to the price. One two-party set-off of the price
// cancels them together: the payer's FIFO units of the issuer's notes are exactly those slices. A one-origin discharge
// leaves the field out, so its terms (and their hash) are as before.
export const MIN_DISCHARGE_SLICES = 2, MAX_DISCHARGE_SLICES = 8;
const SLICE_KEYS = 'amount,origin_id';
// The origins discharge terms pay off, each with its amount (one, the whole price, without supersedes_deal_ids).
export const dischargeSlices = t => (Array.isArray(t?.supersedes_deal_ids) ? t.supersedes_deal_ids
  : [{origin_id: t.supersedes_deal_id, amount: t.price.amount}]);
// Every deal or call id terms name in supersedes_deal_id or supersedes_deal_ids.
export const dischargeTargetIds = t => (Array.isArray(t?.supersedes_deal_ids) ? t.supersedes_deal_ids.map(x => x?.origin_id)
  : typeof t?.supersedes_deal_id === 'string' ? [t.supersedes_deal_id] : []);
// The amount terms t discharge of origin `id` (0 when they do not name it).
export const sliceAmountOf = (t, id) => dischargeSlices(t).filter(x => x.origin_id === id).reduce((a, x) => a + x.amount, 0);
// One slice of multi-origin terms as the one-origin terms every per-target check reads.
export function sliceTerms(t, x) {
  const {supersedes_deal_ids: _, ...rest} = t;
  return {...rest, supersedes_deal_id: x.origin_id, price: {...t.price, amount: x.amount}};
}
// The targets' label: `deal vd_…` for one, `deal vd_… and deal vd_…` (or a list) for several.
export function targetsLabel(t) {
  const ids = dischargeTargetIds(t).map(targetLabel);
  return ids.length <= 2 ? ids.join(' and ') : `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)}`;
}
// The shape of supersedes_deal_ids (400 invalid_terms): 2 to 8 {amount, origin_id}, distinct origins (vd_ or vgc_ + 16
// hex), none the deal itself, the first supersedes_deal_id, each amount a whole number of at least 1, together the price.
export function checkDischargeSlices(t) {
  const bad = m => { throw new PilotError('invalid_terms', `supersedes_deal_ids: ${m}`); };
  const xs = t.supersedes_deal_ids;
  if (!Array.isArray(xs) || xs.length < MIN_DISCHARGE_SLICES || xs.length > MAX_DISCHARGE_SLICES)
    bad(`a list of ${MIN_DISCHARGE_SLICES} to ${MAX_DISCHARGE_SLICES} {origin_id, amount} (leave it out to discharge one origin: supersedes_deal_id alone)`);
  const seen = new Set();
  let sum = 0;
  xs.forEach((x, i) => {
    if (!x || typeof x !== 'object' || Array.isArray(x) || Object.keys(x).sort().join() !== SLICE_KEYS) bad(`[${i}] must be {origin_id, amount}`);
    if (typeof x.origin_id !== 'string' || !DISCHARGE_TARGET_RE.test(x.origin_id)) bad(`[${i}].origin_id: vd_ or vgc_ + 16 hex, a deal or honored guarantee call whose note is discharged`);
    if (x.origin_id === t.deal_id) bad(`[${i}].origin_id names this deal itself`);
    if (seen.has(x.origin_id)) bad(`${x.origin_id} is named twice: each origin once, with all the units it discharges`);
    seen.add(x.origin_id);
    if (!Number.isSafeInteger(x.amount) || x.amount < 1) bad(`[${i}].amount: a whole number of at least 1`);
    sum += x.amount;
  });
  if (xs[0].origin_id !== t.supersedes_deal_id) bad(`its first origin_id must be supersedes_deal_id (${t.supersedes_deal_id})`);
  if (sum !== t.price.amount) bad(`the amounts add up to ${sum}, not price.amount (${t.price.amount})`);
}
// What a deal under these terms adds to what the payer owes, as every limit counts it: its price, or nothing for a
// rollover (the claim it names is on the tracker already, where the limits count it). A bilateral discharge counts its
// price: its note is real debt until the set-off applies.
export const addedDebt = terms => (isRollover(terms) ? 0 : terms.price.amount);

const ineligible = (t, {reason, message, extra = {}}) => new PilotError('rollover_target_ineligible',
  `deal ${t.supersedes_deal_id} cannot be rolled over: ${message}; nothing changed`, 409, {reason, supersedes_deal_id: t.supersedes_deal_id, ...extra});
const block = (reason, message, extra = {}) => ({reason, message, extra});
// A bilateral discharge's refusals: 400 for terms that name the wrong thing, 409 for a target that cannot be discharged
// as things stand.
const badTarget = (t, reason, message, extra = {}) => new PilotError('invalid_discharge_target',
  `${message}; nothing changed`, 400, {reason, supersedes_deal_id: t.supersedes_deal_id, ...extra});
const undischargeable = (t, {reason, message, extra = {}}) => new PilotError('discharge_target_ineligible',
  `${targetsLabel(t)} cannot be discharged now: ${message}; nothing changed`, 409, {reason, supersedes_deal_id: t.supersedes_deal_id, ...extra});

// The settlement fields of a deal's terms (the end of Pilot.validateTerms, the other fields already checked). For a
// rollover or a discharge also every check of the earlier deal that needs no tracker read; assertRolloverTarget and
// assertDischargeTarget do the rest.
export function validateSettlement(pilot, t, proposer) {
  const mode = Object.hasOwn(t, 'settlement_mode') ? t.settlement_mode : 'additional';
  if (!SETTLEMENT_MODES.includes(mode)) throw new PilotError('invalid_terms', `settlement_mode must be one of ${SETTLEMENT_MODES.map(m => `"${m}"`).join(', ')}`);
  if (mode === 'discharge') throw new PilotError('settlement_mode_unavailable',
    'settlement_mode "discharge" is not available: the tracker has no operation by which a holder alone lowers what it is owed, so nothing was proposed. It is never treated as "additional". To pay off a debt with work, use settlement_mode "bilateral_discharge" (a set-off that both sign)', 409, {settlement_mode: 'discharge'});
  if (Object.hasOwn(t, 'supersedes_deal_ids') && mode !== 'bilateral_discharge')
    throw new PilotError('invalid_terms', `supersedes_deal_ids names several notes a bilateral discharge pays off: it needs settlement_mode "bilateral_discharge", not "${mode}"`);
  if (mode === 'additional') {
    if (Object.hasOwn(t, 'supersedes_deal_id')) throw new PilotError('settlement_intent_conflict',
      'supersedes_deal_id says these terms replace or pay off an earlier deal, but their settlement_mode is "additional" (new debt on top of it): set settlement_mode "rollover" or "bilateral_discharge", or leave supersedes_deal_id out', 409, {settlement_mode: 'additional'});
    return;
  }
  const rolling = mode === 'rollover';
  if (Object.hasOwn(t, 'payment_issuer')) throw new PilotError('settlement_intent_conflict', rolling
    ? 'a rollover posts and passes no note, so its terms cannot name a payment_issuer'
    : 'a bilateral discharge is paid with the payer\'s own note, which the set-off cancels, so its terms cannot name a payment_issuer', 409, {settlement_mode: mode});
  if (!pilot.circulating || ![t.payer.id, t.payee.id].every(id => pilot.circulationFor(pilot.s.participants[id])))
    throw new PilotError('settlement_mode_unavailable', `settlement_mode "${mode}" needs circulating credit for both parties, which this server does not give them; nothing was proposed`, 409, {settlement_mode: mode});
  const id = t.supersedes_deal_id;
  if (typeof id !== 'string' || !(rolling ? DEAL_RE : DISCHARGE_TARGET_RE).test(id) || id === t.deal_id) throw new PilotError('invalid_terms', rolling
    ? 'a rollover names the earlier deal it replaces: supersedes_deal_id (vd_ + 16 hex)'
    : 'a bilateral discharge names the deal or honored guarantee call whose debt it pays off: supersedes_deal_id (vd_ or vgc_ + 16 hex)');
  if (!rolling) return validateDischarge(pilot, t, proposer);
  const prior = Object.hasOwn(pilot.s.deals, id) ? pilot.s.deals[id] : null;
  // One message for a deal that does not exist and one that is not between these two, so nobody learns of others' deals.
  if (!prior || prior.payer !== t.payer.id || prior.payee !== t.payee.id || !pilot.visibleTo(prior, proposer))
    throw new PilotError('invalid_terms', `supersedes_deal_id must name a deal in which ${t.payer.id} pays ${t.payee.id} (${id} is not one)`);
  const face = prior.agreement?.terms.price.amount;
  if (face !== undefined && face !== t.price.amount)
    throw new PilotError('invalid_terms', `a rollover keeps the whole principal: price.amount must be ${face}, deal ${id}'s price (a partial rollover is not available)`);
  const b = rolloverBlock(pilot, t, {excludeDealId: t.deal_id});
  if (b) throw ineligible(t, b);
}

// Whether `holderId` holds units of the target's note on its origin lot (lots.mjs).
const holdsPart = (target, holderId) => (target.lot?.slices ?? []).some(x => x.holder_id === holderId && x.units > 0);

// The debt's origin and recorded face, independent of whether a deal or a guarantee call issued it.
export function resolveDischargeTarget(pilot, id) {
  if (typeof id !== 'string' || !DISCHARGE_TARGET_RE.test(id)) return null;
  if (DEAL_RE.test(id)) {
    const deal = Object.hasOwn(pilot.s.deals, id) ? pilot.s.deals[id] : null;
    if (!deal) return null;
    const t = deal.agreement?.terms;
    return {kind: 'deal', id, deal, payer: deal.payer, payee: deal.payee, face: t?.price.amount,
      discharged: deal.discharged_amount ?? 0, unit: t?.price.unit, denomination: t?.denomination,
      noteKeys: t ? pilot.noteKeysOf(deal) : {}, lot: pilot.s.origin_lots?.[id] ?? null};
  }
  for (const g of Object.values(pilot.s.guarantees ?? {})) {
    const c = g.calls?.find(c => c.id === id);
    if (c) return {kind: 'call', id, g, c, payer: g.backer, payee: c.holder ?? g.creditor,
      face: c.amount, discharged: c.discharged_amount ?? 0, unit: g.terms.cap.unit,
      denomination: g.terms.denomination, noteKeys: c.keys ?? {}, lot: ensureHonorCallLot(pilot, id)};
  }
  return null;
}

const takesTarget = (target, take) => !!take && (target.kind === 'deal' ? take.origin_deal_id === target.id
  : take.origin_call_id === target.id || take.lot_id === target.id);

// The claim a discharge by `holderId` cancels of deal `prior`'s note (QUEUE 420): {issuer: the key that signed that note,
// recipient: the holder's key that holds its units}, its current key when units sit on it, else an earlier one (then
// dischargeBlock and dischargePlan say frozen_key). The deal's own payee holding none of it keeps the note's own pair,
// whose tracker read then says what is left there (nothing, once all of it was passed on: QUEUE 409).
export function claimKeysOf(pilot, prior, holderId) {
  const target = prior.kind ? prior : resolveDischargeTarget(pilot, prior.id);
  const n = target.noteKeys, own = holderId === target.payee, key = pilot.s.participants[holderId]?.pubkey ?? null;
  // A slice that names no key is the payee's from the note itself, or else on the holder's key (as lots.mjs reads it).
  const keys = (target.lot?.slices ?? []).filter(x => x.holder_id === holderId && x.units > 0).map(x => x.holder_pubkey ?? (own ? n.recipient : key));
  if (!keys.length) return own ? n : {issuer: n.issuer, recipient: key};
  return {issuer: n.issuer, recipient: key && keys.includes(key) ? key : keys.find(Boolean) ?? null};
}

// The discharge's named deal, as far as Valun's records say (validateSettlement): a deal in which this deal's payee paid
// with its own note, recorded, in the same unit, with at least this price left to discharge, and whose note this deal's
// payer holds: as that deal's payee, or (QUEUE 420, the law of reflux) as a later holder of units of it, which it brings
// back to their issuer at par for its work. Wave 34: with supersedes_deal_ids, each origin as the one target of its
// slice (sliceTerms), then the whole as one discharge (dischargeBlock of every slice).
function validateDischarge(pilot, t, proposer) {
  if (!Object.hasOwn(t, 'supersedes_deal_ids')) return validateDischargeOne(pilot, t, proposer);
  checkDischargeSlices(t);
  for (const x of t.supersedes_deal_ids) validateDischargeOne(pilot, sliceTerms(t, x), proposer);
}
function validateDischargeOne(pilot, t, proposer) {
  const s = pilot.s, id = t.supersedes_deal_id, prior = resolveDischargeTarget(pilot, id);
  const handle = x => s.participants[x]?.handle ?? x;
  // As for a rollover, one message for a deal that does not exist and one this payer neither was paid with nor holds a
  // part of, so that nobody learns of others' deals.
  const notOne = () => badTarget(t, 'not_between_parties', `supersedes_deal_id must name a deal or honored guarantee call in which ${t.payee.id} pays ${t.payer.id} (${id} is not one)`);
  if (!prior) throw notOne();
  const book = pilot.guarantees;
  // A portable holder sees its own calls only, even though it can see the guarantee.
  const visible = prior.kind === 'deal' ? pilot.visibleTo(prior.deal, proposer) : book.visibleTo(prior.g, proposer)
    && (book.roleOf(prior.g, proposer.id) !== 'holder' || prior.payee === proposer.id);
  if (prior.payer === t.payer.id) {
    if (visible && (prior.kind === 'call' || [prior.payer, prior.payee].includes(proposer.id)))
      throw badTarget(t, 'wrong_roles', `${targetLabel(id)} has the same payer as these terms (${handle(prior.payer)}). A bilateral discharge is work done by the one who owes for the one it owes: its payee is ${prior.kind === 'deal' ? 'the payer of the deal' : 'the issuer of the note'} it names.${prior.kind === 'deal' ? ` To restate what ${handle(prior.payer)} owes without new debt, use settlement_mode "rollover"` : ''}`);
    throw notOne();
  }
  const original = t.payer.id === prior.payee && visible;
  const holder = holdsPart(prior, t.payer.id) && [t.payer.id, t.payee.id].includes(proposer.id);
  if (prior.payer !== t.payee.id || !(original || holder)) throw notOne();
  if (prior.kind === 'call' && (prior.c.state !== 'honored' || !prior.c.tracker_note))
    throw badTarget(t, 'not_note_issued', `${targetLabel(id)} is ${prior.c.state}: only an honored call whose note the tracker recorded can be discharged`);
  if (prior.kind === 'deal' && (prior.deal.status !== 'note_issued' || prior.deal.credit_note?.state !== 'recorded')) {
    const rolled = prior.deal.status === 'rolled_over' ? prior.deal.agreement.terms.supersedes_deal_id : null;
    throw badTarget(t, 'not_note_issued', rolled ? `deal ${id} is a rollover of deal ${rolled}, whose note records the debt: name deal ${rolled}`
      : `deal ${id} is ${prior.deal.status}: only a deal whose own note the tracker recorded can be discharged`);
  }
  if (prior.unit !== t.price.unit || prior.denomination !== t.denomination)
    throw badTarget(t, 'unit_mismatch', `${targetLabel(id)} is in ${prior.unit}, these terms in ${t.price.unit}`);
  const face = prior.face, done = prior.discharged;
  if (t.price.amount > face - done)
    throw badTarget(t, 'exceeds_note', `price.amount ${amt(t.price.amount)} is more than is left to discharge of ${targetLabel(id)}'s note of ${amt(face)}${done ? ` (${amt(done)} discharged already)` : ''}`, {face, discharged: done});
  const b = dischargeBlock(pilot, t, {excludeDealId: t.deal_id});
  if (b) throw undischargeable(t, b);
}

// The settlement intent an acceptance may state (`settlement_mode` in its body) against the terms' mode: 409
// settlement_intent_conflict when they differ. A rollover pays its payee nothing new, so the payee's acceptance must
// state it, and a bilateral discharge changes what both sides hold, so whoever accepts it must: a client that does not
// know these modes (it would expect a note it keeps) cannot agree to one by mistake.
export function assertSettlementIntent(terms, intent, asPayee) {
  const mode = terms.settlement_mode ?? 'additional';
  const conflict = message => { throw new PilotError('settlement_intent_conflict', `${message}; nothing was accepted`, 409, {settlement_mode: mode}); };
  if (intent !== undefined && intent !== null && intent !== mode) conflict(`your acceptance says settlement_mode ${JSON.stringify(intent)}, but these terms are "${mode}"`);
  if (asPayee && mode === 'rollover' && intent !== 'rollover') conflict(`these terms are a rollover of deal ${terms.supersedes_deal_id}: you are not paid with a new note for them (deal ${terms.supersedes_deal_id}'s note stays the record of what you are owed). To accept them, send settlement_mode "rollover" with your acceptance`);
  if (mode === 'bilateral_discharge' && intent !== mode) conflict(`these terms are a bilateral discharge of ${targetsLabel(terms)}: the note for the work is cancelled at once against what the payee owes the payer under that note (a two-party set-off), so neither side keeps it. To accept them, send settlement_mode "bilateral_discharge" with your acceptance`);
}

// Why the earlier deal t names cannot be rolled over now, from Valun's records alone (no tracker read), or null:
// {reason, message, extra}. `excludeDealId`: the rollover deal being checked, which does not count against itself.
export function rolloverBlock(pilot, t, {excludeDealId = null} = {}) {
  const s = pilot.s, id = t.supersedes_deal_id, prior = s.deals[id], price = t.price.amount;
  if (prior.superseded_by)
    return block('already_superseded', `it is already superseded by deal ${prior.superseded_by} (a claim is rolled over once)`, {superseded_by: prior.superseded_by});
  if (prior.status !== 'note_issued' || prior.credit_note?.state !== 'recorded')
    return block('no_recorded_note', `it is ${prior.status}: only a deal whose own note the tracker recorded can be rolled over`);
  // One agreement at a time: another rollover of it that is agreed (or being accepted) holds it until that one ends, and
  // so does a bilateral discharge of it until its set-off has applied or cannot any more.
  for (const d of Object.values(s.deals)) {
    if (d.id === excludeDealId || ![d.payer, d.payee].includes(prior.payer) || ![d.payer, d.payee].includes(prior.payee)) continue;
    pilot.sweep(d);
    const terms = d.agreement?.terms ?? pilot.current(d).terms;
    if (!(isDischarge(terms) ? dischargeTargetIds(terms).includes(id) : terms.supersedes_deal_id === id)) continue;
    if (isRollover(terms) && statusClass(d.status)?.committed)
      return block('rollover_pending', `another rollover of it is agreed or being accepted (deal ${d.id}); that one must end first`, {deal_id: d.id});
    if (isDischarge(terms) && dischargeOpen(d))
      return block('discharge_pending', `a bilateral discharge of it is under way (deal ${d.id}); that one must end first`, {deal_id: d.id});
  }
  const I = s.participants[prior.payer], H = s.participants[prior.payee], {issuer, recipient} = pilot.noteKeysOf(prior);
  if (I.status !== 'active' || H.status !== 'active' || I.pubkey !== issuer || H.pubkey !== recipient)
    return block('frozen_key', 'its note is between keys one of the two no longer uses (a key was rotated or revoked)');
  // The whole principal, still the original holder's, on its origin lot (lots.mjs): what was transferred, set off or
  // redeemed of it left the slice.
  const lot = s.origin_lots?.[id] ?? null;
  const held = (lot?.slices ?? []).filter(x => x.holder_id === H.id && (x.holder_pubkey ?? H.pubkey) === recipient).reduce((a, x) => a + x.units, 0);
  if (!lot || lot.issuer_pubkey !== issuer || lot.face !== price || held !== price)
    return block('claim_not_held', `${H.handle} no longer holds all ${amt(price)} of its note (it holds ${amt(held)} of it: the rest was transferred, set off or redeemed)`, {held});
  if (lotClaims(pilot, lot).length) return block('claim_called', 'a guarantee call claims units of its note');
  const book = pilot.guarantees;
  if (book?.list().some(g => g.issuer === I.id && g.calls.some(c => UNPAID_CALL.has(c.state) && book.callHolder(g, c) === H.id)))
    return block('open_call', `a guarantee call on what ${I.handle} owes ${H.handle} is open: it must be honored or lapse first`);
  const paid = pilot.heldForBackers(I.id, H.id);
  if (paid > 0) return block('held_for_backers', `backers paid ${H.handle} ${amt(paid)} of what ${I.handle} owes it, which is held for them`, {held_for_backers: paid});
  if (pilot.portableCallHold(I.id, H.id) > 0) return block('held_for_open_call', 'units of it are held for an open guarantee call');
  const k = edgeKey(issuer, recipient);
  if (pilot.transfersOnEdge(k).length) return block('transfer_in_progress', 'a payment by transfer on this note pair is under way', {retry_after_ms: RETRY_MS});
  if (pilot.setoffsOnEdge(k).length) return block('setoff_in_progress', 'a set-off on this note pair is under way', {retry_after_ms: RETRY_MS});
  if (noteBeingRecorded(pilot, issuer, recipient)) return block('note_in_progress', 'a note on this pair is being recorded', {retry_after_ms: RETRY_MS});
  return null;
}

// Whether a note on the pair issuer key > recipient key is written ahead and not confirmed (a deal's, or a backer's).
function noteBeingRecorded(pilot, issuer, recipient) {
  return Object.values(pilot.s.deals).some(d => {
    if (d.status !== 'issuing_note') return false;
    const n = pilot.noteKeysOf(d);
    return n.issuer === issuer && n.recipient === recipient;
  }) || !!pilot.guarantees?.issuingOn(edgeKey(issuer, recipient));
}

// The whole check, with the lock held (it applies what a tracker read shows: redemptions to the lots, repaid calls as
// lapsed): rolloverBlock, then the pair's tracker note, Valun's journal and its lots must agree exactly, and no
// redemption of it may be under way. Run at a proposal, a counter, an acceptance, an owner's approval of one, and again
// at completion. Returns {prior, issuer, recipient, note} (the tracker's note as read).
export async function assertRolloverTarget(pilot, t, {excludeDealId = null} = {}) {
  const ledger = await pilot.ledger();
  if (syncOriginLotRedemptions(pilot, ledger)) pilot.save();
  pilot.guarantees?.lapseStale(ledger);
  const b = rolloverBlock(pilot, t, {excludeDealId});
  if (b) throw ineligible(t, b);
  const prior = pilot.s.deals[t.supersedes_deal_id], {issuer, recipient} = pilot.noteKeysOf(prior), k = edgeKey(issuer, recipient);
  const n = await pilot.basis.note(issuer, recipient);
  const total = Number(n?.amount_collected ?? 0), redeemed = Number(n?.amount_redeemed ?? 0);
  if (!n || !reconciledPair(pilot, prior.payer, prior.payee, ledger) || !pilot.exactEdge(k, n) || total !== pilot.s.edges[k]?.expected_total
    || redeemed !== (pilot.s.origin_lots_meta?.redeemed_by_edge?.[k] ?? 0) || total - redeemed < t.price.amount)
    throw ineligible(t, block('not_reconciled', 'the tracker\'s note of this pair and Valun\'s records of it do not agree right now; try again in 60 s', {retry_after_ms: RETRY_MS}));
  const r = await pilot.redemptionInFlight(prior.payer, prior.payee);
  if (r) throw ineligible(t, block('redemption_in_flight', 'a redemption of this note pair is under way', {retry_after_ms: r.retry_after_ms}));
  return {prior, issuer, recipient, note: {total, redeemed, timestamp: n.timestamp, signature: n.signature}};
}

// A note, a note template or a transfer asked for a deal whose agreed terms are a rollover: 409.
export const rolloverTakesNoNote = d => new PilotError('rollover_takes_no_note',
  `the agreed terms of this deal roll over deal ${d.agreement.terms.supersedes_deal_id} (settlement_mode rollover): no note is issued or passed on for them. Accept the delivery by completing without credit_note (POST /deals/${d.id}/complete with terms_hash, deliverable_sha256 and signature); nothing was recorded or sent to the tracker`,
  409, {settlement_mode: 'rollover', supersedes_deal_id: d.agreement.terms.supersedes_deal_id});

// The preflight warning where paying with a new own note would add to what already stands between the two (#265):
// priorTotal, the pair's recorded total on the current keys; outstanding, what the payer owes the payee now (every key).
export function additiveDebtWarning({payee, price, priorTotal, outstanding}) {
  if (!(priorTotal > 0 || outstanding > 0)) return null;
  const what = outstanding > 0
    ? `Paying with a new own note adds +${amt(price)} of additional debt on top of the ${amt(outstanding)} you already owe ${payee}: you would then owe ${amt(outstanding + price)}.`
    : `Paying with a new own note adds +${amt(price)} of new debt to ${payee}, on top of the ${amt(priorTotal)} this pair's record already carries (none of it outstanding now).`;
  return `This creates additional debt. It does not settle an earlier note. ${what} It does NOT discharge or settle the earlier claim. To replace an earlier deal's terms without new debt, agree terms with settlement_mode "rollover" and supersedes_deal_id instead.`;
}

// QUEUE 395 (M-109): what a deal view adds beside terms that say settlement_mode "additional" in so many words, so that
// whoever reviews them sees it: derived, never in the signed terms (terms that leave it out read as before, and hash as
// before). {settlement_mode, replaces_earlier_note, means}, or null for any other terms.
export function additionalEffect(pilot, d, terms) {
  if (terms?.settlement_mode !== 'additional') return null;
  const lead = 'Settlement mode is additional:';
  const means = d.status === 'note_issued' ? `${lead} this deal's note was issued in addition to any existing debt (it replaced no earlier note).`
    : d.status === 'paid_by_transfer' ? `${lead} this deal was paid by passing on a note, so it issued no new note; it replaced no earlier note.`
      : statusClass(d.status)?.terminal ? `${lead} this deal ended without a note; it replaced no earlier note.`
        : terms.payment_issuer ? `${lead} this deal replaces no earlier note. It is paid by passing on ${pilot.s.participants[terms.payment_issuer.id]?.handle ?? terms.payment_issuer.id}'s note, so the payer issues no new note for it.`
          : `${lead} completing this deal issues a new note in addition to any existing debt (it does not replace an earlier note). Paid instead by passing on a note the payer holds, it issues no new note.`;
  return {settlement_mode: 'additional', replaces_earlier_note: false, means};
}

// The `rollover` part of a deal view whose terms (`terms`, as the viewer sees them) are a rollover.
export function rolloverView(pilot, d, terms) {
  const handle = id => pilot.s.participants[id]?.handle ?? id, I = handle(d.payer), H = handle(d.payee);
  const old = terms.supersedes_deal_id, price = amt(terms.price.amount);
  const state = d.status === 'rolled_over' ? 'complete' : statusClass(d.status)?.terminal ? 'ended' : 'pending';
  const means = state === 'complete'
    ? `This deal replaced deal ${old}'s terms (rollover). No new note was issued or sent to the tracker: deal ${old}'s note of ${price} from ${I} stays the one record of that debt, counted once. This deal paid and settled nothing, and moved no external asset.`
    : state === 'pending'
      ? `If ${I} accepts the delivery, this deal replaces deal ${old}'s terms: no new note is issued, and ${I} keeps owing ${price} under deal ${old}'s note, once. Nothing is paid or settled. The acceptance is refused unless ${H} still holds all ${price} of that note, untouched.`
      : `This deal ended without replacing deal ${old}: deal ${old} is unchanged.`;
  return {supersedes_deal_id: old, amount: terms.price.amount, unit: terms.price.unit, state,
    ...(d.rollover ? {at: d.rollover.at, supersedes_terms_hash: d.rollover.supersedes_terms_hash, claim: d.rollover.claim} : {}), means};
}

// ---------- bilateral discharge (QUEUE 350): work that pays off a debt ----------
// A discharge deal still under way: agreed (or being accepted) and not yet ended, or its note recorded and its set-off
// not yet applied (d.discharge, Pilot.submitNote).
export const dischargeOpen = d => (d.discharge ? d.discharge.state === 'pending' : !!statusClass(d.status)?.committed);

// Why terms t cannot discharge the deal they name now, from Valun's records alone (no tracker read), or null:
// {reason, message, extra}. `excludeDealId`: the discharge deal being checked, which does not count against itself.
export function dischargeBlock(pilot, t, {excludeDealId = null} = {}) {
  const s = pilot.s, id = t.supersedes_deal_id, prior = resolveDischargeTarget(pilot, id);
  const I = s.participants[t.payee.id], H = s.participants[t.payer.id], {issuer, recipient} = claimKeysOf(pilot, prior, H.id);
  if (I.status !== 'active' || H.status !== 'active' || I.pubkey !== issuer || H.pubkey !== recipient)
    return block('frozen_key', 'its note is between keys one of the two no longer uses (a key was rotated or revoked)');
  // Wave 33: a presentment at a Redemption Counter between the two, whose deal still waits for the issuer, holds the pair
  // (lib/pilot/presentment.mjs): no other discharge between them is agreed meanwhile, so nothing the holder agrees
  // elsewhere keeps the issuer from accepting it.
  const presented = presentmentHoldsPair(pilot, I.id, H.id, excludeDealId);
  if (presented) return block('presentment_open', `a presentment between ${H.handle} and ${I.handle} at a Redemption Counter waits for the issuer's answer (${presented.body.presentment_id}); it must be answered or end first`,
    {presentment_id: presented.body.presentment_id});
  // One discharge between the two at a time, whichever way it runs (both use both edges), one of the deal at a time
  // whoever holds its note (QUEUE 420), and none beside a rollover of it. A deal of other parties is not named.
  for (const d of Object.values(s.deals)) {
    if (d.id === excludeDealId) continue;
    const pair = [d.payer, d.payee].includes(I.id) && [d.payer, d.payee].includes(H.id);
    if (!pair && !dischargeTargetIds(d.agreement?.terms ?? pilot.current(d).terms).includes(id)) continue;
    pilot.sweep(d);
    const terms = d.agreement?.terms ?? pilot.current(d).terms;
    if (isDischarge(terms) && dischargeOpen(d))
      return pair ? block('discharge_pending', `another bilateral discharge between ${H.handle} and ${I.handle} is under way (deal ${d.id}); that one must end first`, {deal_id: d.id})
        : block('discharge_pending', 'another bilateral discharge of it is under way; that one must end first');
    if (isRollover(terms) && terms.supersedes_deal_id === id && statusClass(d.status)?.committed)
      return block('rollover_pending', `a rollover of it is agreed or being accepted${pair ? ` (deal ${d.id})` : ''}; that one must end first`, pair ? {deal_id: d.id} : {});
  }
  const book = pilot.guarantees;
  if (book?.list().some(g => g.issuer === I.id && g.calls.some(c => UNPAID_CALL.has(c.state) && book.callHolder(g, c) === H.id)))
    return block('open_call', `a guarantee call on what ${I.handle} owes ${H.handle} is open: it must be honored or lapse first`);
  const k = edgeKey(issuer, recipient);
  if (pilot.transfersOnEdge(k).length) return block('transfer_in_progress', 'a payment by transfer on this note pair is under way', {retry_after_ms: RETRY_MS});
  if (pilot.setoffsOnEdge(k).some(o => o.state === 'applying')) return block('setoff_in_progress', 'a set-off on this note pair is being applied', {retry_after_ms: RETRY_MS});
  if (noteBeingRecorded(pilot, issuer, recipient)) return block('note_in_progress', 'a note on this pair is being recorded', {retry_after_ms: RETRY_MS});
  return null;
}

// The whole check, with the tracker read (it applies what the read shows, as assertRolloverTarget does): dischargeBlock;
// what the payee owes the payer covers the price; tracker, journal and lots agree; nothing of it is held for backers; a
// set-off of the price would cancel units of the named deal's note (set-offs take the oldest first); no redemption of it
// is under way. Run at a proposal and a counter (`proposing`: an amount above what is owed is then 400), at an
// acceptance, an owner's approval of one, the note template, completion and the release of a held note; after the
// proposal also that both owners still allow set-offs. Returns {prior, issuer, recipient} (the claim's keys).
export async function assertDischargeTarget(pilot, t, {excludeDealId = null, proposing = false} = {}) {
  const ledger = await pilot.ledger();
  if (syncOriginLotRedemptions(pilot, ledger)) pilot.save();
  pilot.guarantees?.lapseStale(ledger);
  const slices = dischargeSlices(t), multi = slices.length > 1;
  for (const x of slices) {
    const one = multi ? sliceTerms(t, x) : t, b = dischargeBlock(pilot, one, {excludeDealId});
    if (b) throw undischargeable(one, b);
  }
  const s = pilot.s, prior = resolveDischargeTarget(pilot, t.supersedes_deal_id), {issuer, recipient} = claimKeysOf(pilot, prior, t.payer.id), k = edgeKey(issuer, recipient);
  const I = s.participants[t.payee.id], H = s.participants[t.payer.id], price = t.price.amount;
  const n = await pilot.basis.note(issuer, recipient);
  const total = Number(n?.amount_collected ?? 0), redeemed = Number(n?.amount_redeemed ?? 0), owed = total - redeemed;
  if (owed < price) {
    const why = `${I.handle} owes ${H.handle} ${amt(owed)} on the tracker now, less than these terms' price, ${amt(price)}`;
    if (proposing) throw badTarget(t, 'exceeds_outstanding', why, {outstanding: owed});
    throw undischargeable(t, block('claim_not_held', why, {outstanding: owed}));
  }
  if (!n || !reconciledPair(pilot, I.id, H.id, ledger) || !pilot.exactEdge(k, n) || total !== s.edges[k]?.expected_total
    || redeemed !== (s.origin_lots_meta?.redeemed_by_edge?.[k] ?? 0))
    throw undischargeable(t, block('not_reconciled', 'the tracker\'s note of this pair and Valun\'s records of it do not agree right now; try again in 60 s', {retry_after_ms: RETRY_MS}));
  const held = pilot.heldForBackersOnEdge(k, ledger, n) + pilot.portableCallHoldOnEdge(k, ledger, n);
  if (owed - held < price)
    throw undischargeable(t, block('held_for_backers', `${amt(held)} of what ${I.handle} owes ${H.handle} is held for backers or for an open guarantee call, which leaves ${amt(Math.max(0, owed - held))} to cancel`, {held}));
  // What the payer has promised to pass on (agreed deals of its own that name this payee as payment issuer). The payee
  // never sees those deals, so the refusal names no amount.
  if (owed - held - pilot.committedNamedIssuerDeals(H.id, I.id, {excludeDealId}) < price)
    throw undischargeable(t, block('claim_promised', `not enough of what ${I.handle} owes ${H.handle} is free to cancel: part of it is promised elsewhere`));
  assertDischargeTakes(pilot, t, {prior, keys: {issuer, recipient}});
  const r = await pilot.redemptionInFlight(I.id, H.id);
  if (r) throw undischargeable(t, block('redemption_in_flight', 'a redemption of this note pair is under way', {retry_after_ms: r.retry_after_ms}));
  // The set-off's own member check, a sandbox clock that alone ran out apart (the member's next request renews it).
  const blocked = q => { const rule = pilot.clearingParticipantCheck(q, {signing: true}); return !!rule && !(rule === 'expires_at' && pilot.sandboxClockOnlyExpired(q)); };
  if (!proposing && [H, I].some(blocked))
    throw undischargeable(t, block('setoff_not_allowed', 'the set-off that completes it is not allowed by one of the two owners now (auto_clear off, or a mandate ended)'));
  return {prior, issuer, recipient};
}

// The FIFO check of discharge terms t, the one rule a set-off of its price follows (it takes the payer's oldest free units
// of the issuer's notes first, lots.mjs previewHolderLots): one origin, then the price must be all from it (else 409
// claim_not_held, or older_claim_first with fifo_slices, what the set-off would take); several, then assertSliceTakes.
// Run by assertDischargeTarget (a proposal, an acceptance, a completion) and by presentmentOpen before the presentment's
// deal is proposed, so a presentment that a set-off could never honor is never opened (red-team W34 H2). `prior` and
// `keys` default to t's first target and the payer's claim keys on it.
export function assertDischargeTakes(pilot, t, {prior = resolveDischargeTarget(pilot, t.supersedes_deal_id), keys = null} = {}) {
  const s = pilot.s, I = s.participants[t.payee.id], H = s.participants[t.payer.id], price = t.price.amount, slices = dischargeSlices(t);
  if (!prior || !I || !H) throw badTarget(t, 'not_found', `${targetsLabel(t)} is not a deal or guarantee call this server knows`);
  const {issuer, recipient} = keys ?? claimKeysOf(pilot, prior, H.id);
  const takes = previewHolderLots(pilot, {issuerPubkey: issuer, holderId: H.id, holderPubkey: recipient, amount: price});
  if (slices.length > 1) return assertSliceTakes(pilot, t, slices, takes, {I, H, recipient});
  if (takes.length === 1 && takesTarget(prior, takes[0]) && takes[0].units === price) return;
  const lot = prior.lot, movable = lot ? holderLotMovable(pilot, lot, H.id, recipient) : 0;
  if (movable < price) throw undischargeable(t, block('claim_not_held',
    `${H.handle} holds ${amt(movable)} of ${targetLabel(prior.id)}'s note that a set-off could cancel (the rest was transferred, set off or redeemed, or a guarantee call holds it)`, {held: movable}));
  const older = takes.filter(x => !takesTarget(prior, x));
  const named = older.map(x => x.origin_deal_id).filter(id => id && s.deals[id]?.payer === I.id && s.deals[id]?.payee === H.id);
  const fifo = takes.map(take => ({origin_id: take.origin_call_id ?? take.origin_deal_id ?? take.lot_id, amount: take.units}));
  throw undischargeable(t, block('older_claim_first',
    `a set-off cancels the oldest notes first, and ${H.handle} also holds ${I.handle}'s notes from before ${targetLabel(prior.id)}'s${named.length ? ` (deal ${named.join(', ')})` : ''}: discharge those first, or name them too (supersedes_deal_ids)`,
    {fifo_slices: fifo, ...(named.length ? {older_deal_ids: named} : {})}));
}

// Wave 34: the set-off of a multi-origin discharge's price takes the payer's oldest units of the issuer's notes first
// (lots.mjs), so those units must be exactly its slices: every origin with at least its amount movable (else 409
// claim_not_held naming that origin), and the FIFO takes of the price, origin by origin, its amounts (else 409
// older_claim_first: an older lot outside the list, or amounts that do not follow the lots' order, with fifo_slices,
// what the set-off would take).
function assertSliceTakes(pilot, t, slices, takes, {I, H, recipient}) {
  const s = pilot.s, targets = slices.map(x => resolveDischargeTarget(pilot, x.origin_id));
  slices.forEach((x, i) => {
    const lot = targets[i]?.lot, movable = lot ? holderLotMovable(pilot, lot, H.id, recipient) : 0;
    if (movable < x.amount) throw undischargeable(sliceTerms(t, x), block('claim_not_held',
      `${H.handle} holds ${amt(movable)} of ${targetLabel(x.origin_id)}'s note that a set-off could cancel, less than its slice of ${amt(x.amount)} (the rest was transferred, set off or redeemed, or a guarantee call holds it)`, {held: movable, origin_id: x.origin_id}));
  });
  const slot = take => targets.findIndex(tg => takesTarget(tg, take));
  if (takes.length === slices.length && takes.every(take => { const i = slot(take); return i >= 0 && take.units === slices[i].amount; })) return;
  const fifo = takes.map(take => ({origin_id: take.origin_call_id ?? take.origin_deal_id ?? take.lot_id, amount: take.units}));
  const older = takes.filter(take => slot(take) < 0);
  const named = older.map(x => x.origin_deal_id).filter(id => id && s.deals[id]?.payer === I.id && s.deals[id]?.payee === H.id);
  throw undischargeable(t, block('older_claim_first', older.length
    ? `a set-off cancels the oldest notes first, and ${H.handle} also holds ${I.handle}'s notes older than those named${named.length ? ` (deal ${named.join(', ')})` : ''}: name them too, or discharge those first`
    : `a set-off cancels the oldest notes first: of the ${amt(t.price.amount)} it would cancel ${fifo.map(x => `${amt(x.amount)} of ${targetLabel(x.origin_id)}`).join(', ')}; name those amounts`,
  {fifo_slices: fifo, ...(named.length ? {older_deal_ids: named} : {})}));
}

// A payment by transfer asked for a deal whose agreed terms are a bilateral discharge: 409.
export const dischargeTakesOwnNote = d => new PilotError('discharge_takes_own_note',
  `the agreed terms of this deal discharge ${targetsLabel(d.agreement.terms)} (settlement_mode bilateral_discharge): they are paid only with your own note, which the two-party set-off cancels against what the payee owes you, so no note you hold pays them; nothing was recorded or sent to the tracker`,
  409, {settlement_mode: 'bilateral_discharge', supersedes_deal_id: d.agreement.terms.supersedes_deal_id});

// What the payer is told before it signs the note of a discharge deal (in place of the additive-debt warning).
export function dischargeNotice(pilot, d) {
  const t = d.agreement.terms, I = pilot.s.participants[d.payee].handle, price = amt(t.price.amount);
  return `This note pays ${I} for work under a bilateral discharge of ${targetsLabel(t)}. Once the tracker records it, you owe ${I} ${price} until both of you sign the two-party set-off Valun then opens, which cancels it against ${price} of what ${I} owes you under ${targetsLabel(t)}. If either of you does not sign it, both debts stand.`;
}

const edgeStateOf = n => ({total: Number(n.amount_collected), timestamp: n.timestamp, signature: n.signature});
// What the set-off of discharge deal d (its note recorded, d.discharge pending) can be now, with the lock held:
// {pkg, amount} (a package for Pilot.createSetoff: both edges between the two lowered by `amount`, at most the price and
// only what of the named deal's note a set-off would cancel first), {wait: {reason, member?, rule?}} (not now: tried
// again) or {void: reason} (it can no longer happen).
export async function dischargePlan(pilot, d) {
  const s = pilot.s, x = d.discharge, prior = resolveDischargeTarget(pilot, x.original_deal_id), H = s.participants[d.payer], I = s.participants[d.payee];
  const claim = claimKeysOf(pilot, prior, H.id), mine = pilot.noteKeysOf(d);          // payee > payer, and payer > payee
  if (H.status !== 'active' || I.status !== 'active' || claim.issuer !== I.pubkey || claim.recipient !== H.pubkey
    || mine.issuer !== H.pubkey || mine.recipient !== I.pubkey) return {void: 'frozen_key'};
  for (const q of [H, I]) { const rule = pilot.clearingParticipantCheck(q); if (rule) return {wait: {reason: 'member_check', member: q.id, rule}}; }
  let ledger, owedNote, myNote;
  try {
    ledger = await pilot.ledger();
    if (syncOriginLotRedemptions(pilot, ledger)) pilot.save();
    [owedNote, myNote] = await Promise.all([pilot.basis.note(claim.issuer, claim.recipient), pilot.basis.note(mine.issuer, mine.recipient)]);
  } catch (e) { if (e instanceof BasisError) return {wait: {reason: 'tracker_unavailable'}}; throw e; }
  const out = n => (n ? Number(n.amount_collected) - Number(n.amount_redeemed ?? 0) : 0);
  if (out(myNote) < 1) return {void: 'note_gone'};
  // Wave 34: every origin the discharge names (one without x.slices), all of the same issuer to the same holder.
  const slices = x.slices ?? [{origin_id: x.original_deal_id, amount: x.amount}];
  const targets = slices.map(y => (y.origin_id === prior.id ? prior : resolveDischargeTarget(pilot, y.origin_id)));
  const heldOf = lot => (lot?.slices ?? []).filter(y => y.holder_id === H.id && (y.holder_pubkey ?? claim.recipient) === claim.recipient).reduce((a, y) => a + y.units, 0);
  const held = targets.reduce((a, tg) => a + heldOf(tg?.lot), 0);
  if (held < 1 || out(owedNote) < 1) return {void: 'claim_gone'};
  // What a set-off cancels first of the holder's units, as far as it is the named origins, each at most its slice.
  let fifo = 0;
  for (const take of previewHolderLots(pilot, {issuerPubkey: claim.issuer, holderId: H.id, holderPubkey: claim.recipient, amount: x.amount})) {
    const i = targets.findIndex(tg => tg && takesTarget(tg, take));
    if (i < 0) break;
    fifo += Math.min(take.units, slices[i].amount);
    if (take.units > slices[i].amount) break;
  }
  if (fifo < 1) return {wait: {reason: targets.some(tg => tg?.lot && holderLotMovable(pilot, tg.lot, H.id, claim.recipient) > 0) ? 'older_claim_first' : 'held'}};
  const room = (keys, n) => { const k = edgeKey(keys.issuer, keys.recipient); return out(n) - pilot.heldForBackersOnEdge(k, ledger, n) - pilot.portableCallHoldOnEdge(k, ledger, n); };
  const amount = Math.min(x.amount, fifo, room(claim, owedNote), room(mine, myNote));
  if (amount < 1) return {wait: {reason: 'held'}};
  return {amount, pkg: bilateralPackage(mine.issuer, mine.recipient, amount, [edgeStateOf(myNote), edgeStateOf(owedNote)])};
}

// The live set-off of discharge deal d as party p sees it, or null.
export function dischargeSetoffView(pilot, d, p) {
  const o = pilot.dischargeSetoff(d);
  if (!o || (o.state !== 'collecting' && o.state !== 'applying')) return null;
  const handle = id => pilot.s.participants[id]?.handle ?? id, mine = pilot.setoffUnsigned(o, p).length > 0;
  const others = o.members.filter(id => id !== p.id && pilot.setoffUnsigned(o, pilot.s.participants[id]).length).map(handle);
  const next = o.state === 'applying' ? 'Both have signed: the tracker is applying it; nothing to do but wait.'
    : mine ? `Sign it: read GET /pilot/v1/consents, sign the "new" slot of both your edges of ${o.id}, and send them to POST /pilot/v1/consents/${o.id} (a client whose owner allows set-offs does this by itself). It expires at ${o.expires_at}.`
      : `${pilot.serverRun(p) ? 'Valun signs your part when it applies' : 'You have signed it'}. It applies once ${others.join(' and ') || 'the other member'} signs too; it expires at ${o.expires_at}.`;
  return {setoff_id: o.id, state: o.state, amount: o.edges[0].decrease, unit: pilot.unit, members: [...o.members], signed_by_you: !mine, expires_at: o.expires_at, next_step: next};
}

const VOID_WORDS = {
  frozen_key: () => 'a key of one of them was rotated or revoked',
  claim_gone: (H, I, old) => `${H} no longer holds anything of ${targetLabel(old)}'s note from ${I} (transferred, redeemed or set off)`,
  note_gone: (H, I) => `nothing of ${H}'s note for the work is owed to ${I} any more (transferred, redeemed or set off)`,
};
// One sentence about what happened to the discharge of deal d (null until its note is recorded).
export function dischargeWords(pilot, d) {
  const x = d.discharge;
  if (!x) return null;
  const handle = id => pilot.s.participants[id]?.handle ?? id, H = handle(d.payer), I = handle(d.payee), old = x.original_deal_id;
  // Wave 34: a multi-origin discharge names every origin it pays off.
  const label = x.slices ? targetsLabel(d.agreement.terms) : targetLabel(old), olds = x.slices ? x.slices.map(y => y.origin_id).join(', ') : old;
  if (x.state === 'applied') {
    const face = x.slices ? x.slices.reduce((n, y) => n + (resolveDischargeTarget(pilot, y.origin_id)?.face ?? 0), 0) : resolveDischargeTarget(pilot, old).face, {payee_owes_payer: a, payer_owes_payee: b} = x.balance_after, net = a - b;
    const balance = net === 0 ? 'net tracker balance 0' : `net tracker balance: ${net > 0 ? I : H} owes ${net > 0 ? H : I} ${amt(Math.abs(net))}`;
    return x.full ? `Original debt under ${olds} discharged by bilateral set-off ${x.setoff_id}; ${balance}.`
      : `Original debt under ${olds} partly discharged by bilateral set-off ${x.setoff_id} (${amt(x.discharged_amount)}; ${amt(x.total_after)} of ${amt(face)} so far); ${balance}.`;
  }
  if (x.state === 'void') return `The discharge of ${label} by deal ${d.id} can no longer happen: ${(VOID_WORDS[x.void_reason] ?? (() => x.void_reason))(H, I, old)}. No set-off of it applies: what the tracker shows between ${H} and ${I} stands.`;
  const o = pilot.dischargeSetoff(d);
  const what = `${H} accepted ${I}'s delivery on deal ${d.id} and signed a note of ${amt(x.amount)} to ${I}, which the tracker recorded.`;
  return o && (o.state === 'collecting' || o.state === 'applying')
    ? `${what} The two-party set-off ${o.id} cancels ${amt(o.edges[0].decrease)} of it against as much of what ${I} owes ${H} under ${label} once both sign it; until it applies, both debts stand.`
    : `${what} The set-off that cancels it against what ${I} owes ${H} under ${label} is not open now; Valun opens it again when it can. Until it applies, both debts stand.`;
}

// The `discharge` part of a view (for p) of a deal whose terms (`terms`, as p sees them) are a bilateral discharge.
function dischargeView(pilot, d, p, terms) {
  const handle = id => pilot.s.participants[id]?.handle ?? id, H = handle(d.payer), I = handle(d.payee);
  const old = terms.supersedes_deal_id, price = amt(terms.price.amount), x = d.discharge ?? null, label = targetsLabel(terms);
  const state = x ? (x.state === 'pending' ? 'awaiting_setoff' : x.state) : statusClass(d.status)?.terminal ? 'ended' : 'awaiting_delivery_acceptance';
  const means = {
    awaiting_delivery_acceptance: () => `If ${H} accepts the delivery, it signs a note to ${I} for ${price}, and Valun opens a two-party set-off that cancels it against ${price} of what ${I} owes ${H} under ${label}, once both sign it. ${I} pays that debt with this work; nothing is paid in money.`,
    awaiting_setoff: () => `${H} accepted the delivery, and its note of ${price} to ${I} is recorded. A two-party set-off that both sign cancels it against what ${I} owes ${H} under ${label}; until it applies, both debts stand.`,
    applied: () => `The work paid off ${amt(x.discharged_amount)} of what ${I} owed ${H} under ${label}: the set-off cancelled it against ${H}'s note for this deal. Nothing was paid in money.${x.discharged_amount < terms.price.amount
      ? ` The other ${amt(terms.price.amount - x.discharged_amount)} of this deal's note could not be cancelled, and ${H} still owes it to ${I}.` : ''}`,
    void: () => `This discharge can no longer happen: no set-off of it applies, and what the tracker shows between ${H} and ${I} stands.`,
    ended: () => `This deal ended without discharging anything: ${label} is unchanged by it.`,
  }[state]();
  // Why no set-off is open, without naming the other side's settings.
  const w = state === 'awaiting_setoff' && x.waiting && !pilot.dischargeSetoffLive(d) ? x.waiting : null;
  const waiting = w && (w.member === p.id ? `your_${w.rule}` : w.member ? 'counterparty' : w.reason);
  return {original_deal_id: old, ...(terms.supersedes_deal_ids ? {slices: structuredClone(terms.supersedes_deal_ids)} : {}), amount: terms.price.amount, unit: terms.price.unit, state,
    ...(x?.state === 'applied' ? {setoff_id: x.setoff_id, discharged_amount: x.discharged_amount, applied_at: x.applied_at, ...(x.slices_applied ? {slices_applied: structuredClone(x.slices_applied)} : {})} : {}),
    ...(x?.state === 'void' ? {reason: x.void_reason} : {}),
    ...(waiting ? {waiting_for: waiting} : {}), means};
}

// The discharge deals of original deal d that p may see: its own (QUEUE 420: a later holder's discharge of the note is
// that holder's deal with the issuer, which the deal's payee is no party of).
const dischargesOf = (pilot, d, p) => (d.discharge_deals ?? []).map(id => pilot.s.deals[id])
  .filter(x => x && (x.payer === p.id || x.payee === p.id) && pilot.visibleTo(x, p));

// M-116 (QUEUE 407, 422): what bilateral discharges cancelled of deal d's own note, or null: on a deal one named, all of
// them together (d.discharged_amount); on a discharge deal, what its own set-off cancelled of its note.
// {settlement_state: discharged (all of it) | partially_discharged, discharged_amount, discharged_setoff_id}. Set-offs are
// public; the deal that did it is not named.
export function noteDischarge(d) {
  if (d.discharged_amount > 0) return {settlement_state: d.settlement_state ?? null, discharged_amount: d.discharged_amount, discharged_setoff_id: d.discharged_setoff_id ?? null};
  const x = d.discharge;
  if (x?.state !== 'applied' || !(x.discharged_amount > 0)) return null;
  return {settlement_state: x.discharged_amount >= d.agreement.terms.price.amount ? 'discharged' : 'partially_discharged', discharged_amount: x.discharged_amount, discharged_setoff_id: x.setoff_id ?? null};
}

// What a deal view of p adds for bilateral discharges: on a discharge deal (`shownTerms`: its terms as p sees them)
// settlement_mode, supersedes_deal_id, discharge, discharge_setoff (while one is live) and what_happened (once its note
// is recorded); on a deal that one names, discharged_by_deal_id, discharged_setoff_id, discharged_amount and discharges
// (once a set-off applied; with settlement_state, Pilot.view), pending_discharge and discharge_setoff (while one is
// under way) and what_happened. Nothing on every other deal. Of a discharge p is no party of (a later holder's, QUEUE
// 420), only what it cancelled and its set-off, which is public: never that holder or its deal.
export function dischargeFields(pilot, d, p, shownTerms) {
  const out = {};
  if (isDischarge(shownTerms)) {
    Object.assign(out, {settlement_mode: 'bilateral_discharge', supersedes_deal_id: shownTerms.supersedes_deal_id, discharge: dischargeView(pilot, d, p, shownTerms)});
    const own = noteDischarge(d);
    if (own) Object.assign(out, own);
    const setoff = dischargeSetoffView(pilot, d, p), words = dischargeWords(pilot, d);
    if (setoff) out.discharge_setoff = setoff;
    if (words) out.what_happened = words;
  }
  const list = dischargesOf(pilot, d, p), ids = new Set(list.map(x => x.id));
  // The latest set-off that applied was of a discharge p does not see.
  const elsewhere = d.discharged_amount > 0 && !ids.has(d.discharged_by_deal_id);
  if (!list.length && !elsewhere) return out;
  if (d.discharged_amount) Object.assign(out, {...(elsewhere ? {} : {discharged_by_deal_id: d.discharged_by_deal_id}), discharged_setoff_id: d.discharged_setoff_id,
    discharged_amount: d.discharged_amount, ...(list.length ? {discharges: (d.discharges ?? []).filter(x => ids.has(x.deal_id))} : {})});
  const open = list.find(x => dischargeOpen(x));
  if (open) {
    out.pending_discharge = {deal_id: open.id, amount: sliceAmountOf(open.agreement.terms, d.id), state: open.discharge ? 'awaiting_setoff' : 'awaiting_delivery_acceptance'};
    const setoff = dischargeSetoffView(pilot, open, p);
    if (setoff) out.discharge_setoff = {...setoff, deal_id: open.id};
  }
  const said = open?.discharge ? open : elsewhere ? null : list.filter(x => x.discharge && x.discharge.state !== 'pending')
    .sort((a, b) => Date.parse(a.discharge.ended_at) - Date.parse(b.discharge.ended_at)).at(-1);
  if (said) out.what_happened = dischargeWords(pilot, said);
  else if (elsewhere) out.what_happened = dischargedElsewhereWords(pilot, d);
  return out;
}

// What the deal a discharge named says of it to a party that is no party of the discharge whose set-off applied last
// (QUEUE 420: a later holder's): the deal, how much of its note is cancelled, and that set-off.
export function dischargedElsewhereWords(pilot, d) {
  const face = d.agreement.terms.price.amount;
  return d.settlement_state === 'discharged'
    ? `Original debt under ${d.id} discharged by bilateral set-off ${d.discharged_setoff_id}: all ${amt(face)} of its note is cancelled, and nothing is owed under it now.`
    : `Original debt under ${d.id} partly discharged by bilateral set-off ${d.discharged_setoff_id} (${amt(d.discharged_amount)} of ${amt(face)} so far).`;
}

// next_actions a deal view adds for p while a discharge's set-off is pending, on the discharge deal and the one it
// names: sign it, wait for the other signature (or the tracker), or wait for Valun to open it.
export function dischargeActions(pilot, d, p) {
  const out = new Set();
  for (const x of [d, ...dischargesOf(pilot, d, p)]) {
    if (x.discharge?.state !== 'pending') continue;
    const o = pilot.dischargeSetoff(x);
    if (o?.state === 'collecting' && pilot.setoffUnsigned(o, p).length) out.add('sign_discharge_setoff');
    else out.add(o?.state === 'collecting' || o?.state === 'applying' ? 'wait_for_consents' : 'wait_for_discharge_setoff');
  }
  return [...out];
}
