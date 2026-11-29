// Settlement modes of a deal (fix inbox #265, M-109; docs/PILOT-API.md "Settlement modes"). Terms may carry
// settlement_mode; absent means 'additional', as every deal before it:
//   additional  new debt: completing the deal issues a new note on top of what the payer already owes.
//   rollover    with supersedes_deal_id: new signed terms for an earlier deal of the same payer and payee, for exactly
//               its price, while the payee still holds all of that deal's note, untouched. Completing it posts NO note:
//               the earlier note stays the one record of the debt (its lot, and every guarantee naming it, unchanged);
//               the earlier deal is marked superseded and this one ends rolled_over. Nothing is paid or settled.
//   discharge   refused (409 settlement_mode_unavailable): the tracker has no operation by which a holder alone lowers
//               what it is owed.
// It fails closed: a claim that moved, was set off or redeemed (in whole or in part), is claimed or held by a guarantee,
// is part of an operation under way, or does not reconcile with the tracker is not rolled over.
// core.mjs imports this module and this module imports PilotError from it; neither uses the other's bindings at load
// time, only inside functions, so the import cycle is safe (as with guarantees.mjs).
import {PilotError} from './core.mjs';
import {edgeKey} from './journal.mjs';
import {lotClaims, reconciledPair, syncOriginLotRedemptions} from './lots.mjs';
import {statusClass} from './status.mjs';
import {amt} from './units.mjs';

export const SETTLEMENT_MODES = Object.freeze(['additional', 'rollover', 'discharge']);
const DEAL_RE = /^vd_[0-9a-f]{16}$/;
const UNPAID_CALL = new Set(['open', 'failed', 'issuing']);
const RETRY_MS = 60000;

export const isRollover = terms => terms?.settlement_mode === 'rollover';
// What a deal under these terms adds to what the payer owes, as every limit counts it: its price, or nothing for a
// rollover (the claim it names is on the tracker already, where the limits count it).
export const addedDebt = terms => (isRollover(terms) ? 0 : terms.price.amount);

const ineligible = (t, {reason, message, extra = {}}) => new PilotError('rollover_target_ineligible',
  `deal ${t.supersedes_deal_id} cannot be rolled over: ${message}; nothing changed`, 409, {reason, supersedes_deal_id: t.supersedes_deal_id, ...extra});
const block = (reason, message, extra = {}) => ({reason, message, extra});

// The settlement fields of a deal's terms (the end of Pilot.validateTerms, the other fields already checked). For a
// rollover also every check of the earlier deal that needs no tracker read; assertRolloverTarget does the rest.
export function validateSettlement(pilot, t, proposer) {
  const mode = Object.hasOwn(t, 'settlement_mode') ? t.settlement_mode : 'additional';
  if (!SETTLEMENT_MODES.includes(mode)) throw new PilotError('invalid_terms', `settlement_mode must be one of ${SETTLEMENT_MODES.map(m => `"${m}"`).join(', ')}`);
  if (mode === 'discharge') throw new PilotError('settlement_mode_unavailable',
    'settlement_mode "discharge" is not available: the tracker has no operation by which a holder alone lowers what it is owed, so nothing was proposed. It is never treated as "additional"', 409, {settlement_mode: 'discharge'});
  if (mode === 'additional') {
    if (Object.hasOwn(t, 'supersedes_deal_id')) throw new PilotError('settlement_intent_conflict',
      'supersedes_deal_id says these terms replace an earlier deal, but their settlement_mode is "additional" (new debt on top of it): set settlement_mode "rollover", or leave supersedes_deal_id out', 409, {settlement_mode: 'additional'});
    return;
  }
  if (Object.hasOwn(t, 'payment_issuer')) throw new PilotError('settlement_intent_conflict',
    'a rollover posts and passes no note, so its terms cannot name a payment_issuer', 409, {settlement_mode: 'rollover'});
  if (!pilot.circulating || ![t.payer.id, t.payee.id].every(id => pilot.circulationFor(pilot.s.participants[id])))
    throw new PilotError('settlement_mode_unavailable', 'settlement_mode "rollover" needs circulating credit for both parties, which this server does not give them; nothing was proposed', 409, {settlement_mode: 'rollover'});
  const id = t.supersedes_deal_id;
  if (typeof id !== 'string' || !DEAL_RE.test(id) || id === t.deal_id) throw new PilotError('invalid_terms', 'a rollover names the earlier deal it replaces: supersedes_deal_id (vd_ + 16 hex)');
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

// The settlement intent an acceptance may state (`settlement_mode` in its body) against the terms' mode: 409
// settlement_intent_conflict when they differ. A rollover pays its payee nothing new, so the payee's acceptance must
// state it: a client that does not know rollover (it would expect a note for the work) cannot agree to one by mistake.
export function assertSettlementIntent(terms, intent, asPayee) {
  const mode = terms.settlement_mode ?? 'additional';
  const conflict = message => { throw new PilotError('settlement_intent_conflict', `${message}; nothing was accepted`, 409, {settlement_mode: mode}); };
  if (intent !== undefined && intent !== null && intent !== mode) conflict(`your acceptance says settlement_mode ${JSON.stringify(intent)}, but these terms are "${mode}"`);
  if (asPayee && mode === 'rollover' && intent !== 'rollover') conflict(`these terms are a rollover of deal ${terms.supersedes_deal_id}: you are not paid with a new note for them (deal ${terms.supersedes_deal_id}'s note stays the record of what you are owed). To accept them, send settlement_mode "rollover" with your acceptance`);
}

// Why the earlier deal t names cannot be rolled over now, from Valun's records alone (no tracker read), or null:
// {reason, message, extra}. `excludeDealId`: the rollover deal being checked, which does not count against itself.
export function rolloverBlock(pilot, t, {excludeDealId = null} = {}) {
  const s = pilot.s, id = t.supersedes_deal_id, prior = s.deals[id], price = t.price.amount;
  if (prior.settlement_state === 'superseded')
    return block('already_superseded', `it is already superseded by deal ${prior.superseded_by} (a claim is rolled over once)`, {superseded_by: prior.superseded_by});
  if (prior.status !== 'note_issued' || prior.credit_note?.state !== 'recorded')
    return block('no_recorded_note', `it is ${prior.status}: only a deal whose own note the tracker recorded can be rolled over`);
  // One agreement at a time: another rollover of it that is agreed (or being accepted) holds it until that one ends.
  for (const d of Object.values(s.deals)) {
    if (d.id === excludeDealId || d.payer !== prior.payer || d.payee !== prior.payee) continue;
    pilot.sweep(d);
    const terms = d.agreement?.terms ?? pilot.current(d).terms;
    if (isRollover(terms) && terms.supersedes_deal_id === id && statusClass(d.status)?.committed)
      return block('rollover_pending', `another rollover of it is agreed or being accepted (deal ${d.id}); that one must end first`, {deal_id: d.id});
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
  const recording = Object.values(s.deals).some(d => {
    if (d.status !== 'issuing_note') return false;
    const n = pilot.noteKeysOf(d);
    return n.issuer === issuer && n.recipient === recipient;
  });
  if (recording || book?.issuingOn(k)) return block('note_in_progress', 'a note on this pair is being recorded', {retry_after_ms: RETRY_MS});
  return null;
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
