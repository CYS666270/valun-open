// The in-cap shield (fix inbox #89; #54 item 5): four rules an owner may add to its agent's mandate, each off unless set,
// that the server enforces on the payer's side of a deal (Pilot.checkMandate, role payer, at a deal's steps only: never
// for a guarantee). They hold where the caps do not: an offer inside every cap that the agent's model was talked into
// (a prompt-injected "pay me") is refused or held by the server, not by the model. Where the agent commits to pay: its
// proposal or counter-offer, its acceptance, and each owner's decision that checks its side again; the budget card's
// check runs the same rules at the same step (lib/pilot/card.mjs, C8: test/check-oracle.unit.test.mjs).
//   only_own_proposals          true: the agent commits as payer only to terms it proposed itself. Terms the payee
//                               proposed (its offer, or its counter-offer) cannot be accepted, and an acceptance of them
//                               waiting for an owner cannot take effect (403 mandate_exceeded rule only_own_proposals).
//                               The agent may still propose, or counter with terms of its own.
//   max_issue_per_counterparty  null (off), or 0..PRICE_CAP: the most it may owe one payee: its notes that payee holds
//                               on the tracker, its agreed deals with that payee not paid yet and its own open offers to
//                               it, with this deal (rule max_issue_per_counterparty). A rollover adds nothing to it.
//   approve_new_counterparty    true: a commitment to pay a payee it has not paid yet (no deal of the two, this agent
//                               paying, that ended note_issued or paid_by_transfer) waits for its owner, as a price
//                               above approve_above does (needsOwner; the approval names new_counterparty in held_for).
//                               This server's sandbox agents and house agents (by id, never by handle) are pre-trusted.
//   max_deals_per_hour          null (off), or 1..1000: at most this many deals it commits to as payer (proposes,
//                               counters or accepts) in any hour (rule max_deals_per_hour, with retry_after_ms).
// A mandate that does not hold one of them has its default, so an owner who sets none sees every answer as before
// (v15's keys in mode off included: DEFAULT_MANDATE is unchanged, and migrate() adds none of them); setting a default
// removes the key, as public_card false does. The agent may record a stricter value (PUT /limits, Pilot.setAgentLimits):
// turn one on, or set or lower a cap; only the owner can loosen one. The budget card shows the rules that are set.
// Pure: no I/O, and no import of core.mjs (which imports this module); `pilot` is the caller's Pilot.

export const SHIELD_FIELDS = Object.freeze(['only_own_proposals', 'max_issue_per_counterparty', 'approve_new_counterparty', 'max_deals_per_hour']);
export const SHIELD_DEFAULTS = Object.freeze({only_own_proposals: false, max_issue_per_counterparty: null, approve_new_counterparty: false, max_deals_per_hour: null});
// The agent limit kind of each (lib/pilot/policy.mjs): on_only, only ever turned on; ncap, a cap an agent sets or lowers.
export const SHIELD_KINDS = Object.freeze({only_own_proposals: 'on_only', max_issue_per_counterparty: 'ncap', approve_new_counterparty: 'on_only', max_deals_per_hour: 'ncap'});
export const MAX_DEALS_PER_HOUR = 1000;
export const DEALS_WINDOW_MS = 3600e3;
// The deal statuses that say the payer paid the payee (lib/pilot/status.mjs): its note was issued, or it paid by
// passing on a note it held. There is no "settled" status: a note is paid only once redeemed or cleared, which the deal
// does not record.
export const PAID_STATUSES = Object.freeze(['note_issued', 'paid_by_transfer']);

export const isShieldField = k => Object.hasOwn(SHIELD_DEFAULTS, k);
// Field k of `limits` (a mandate, agent limits or Pilot.effectiveLimits): its default when absent.
export const shieldValue = (limits, k) => (limits?.[k] === undefined ? SHIELD_DEFAULTS[k] : limits[k]);
// The rules `limits` sets, with their values (none at its default): what a budget card shows ({} when none is set).
export const activeShield = limits => Object.fromEntries(SHIELD_FIELDS.filter(k => limits?.[k] !== undefined && limits[k] !== SHIELD_DEFAULTS[k]).map(k => [k, limits[k]]));

const whole = (v, lo, hi) => Number.isSafeInteger(v) && v >= lo && v <= hi;
// What is wrong with value v of field k, or null when it is in its form. `priceCap`: the network's PRICE_CAP. An owner's
// null is no limit; for an agent's (`agent`), null is no value but a clear, which the caller handles first.
export function shieldProblem(k, v, priceCap, {agent = false} = {}) {
  const none = agent ? '' : 'null (no limit) or ', clear = agent ? ' (or null to clear it)' : '';
  if (SHIELD_KINDS[k] === 'on_only') return typeof v === 'boolean' ? null : `${k} must be true or false${clear}`;
  if (k === 'max_deals_per_hour') return (v === null && !agent) || whole(v, 1, MAX_DEALS_PER_HOUR) ? null : `${k} must be ${none}a whole number 1..${MAX_DEALS_PER_HOUR}${clear}`;
  if (k === 'max_issue_per_counterparty') return (v === null && !agent) || whole(v, 0, priceCap) ? null : `${k} must be ${none}a whole number 0..${priceCap}${clear}`;
  return `${k} is not a shield field`;
}

// Whether payee q is pre-trusted for approve_new_counterparty: one of this server's sandbox agents or house agents, or
// a participant whose keys the server signs with (the operator runs it). By id only: anyone can choose a handle.
export const preTrusted = (pilot, q) => !!q && (!!pilot.sandboxIds?.has(q.id) || !!pilot.houseIds?.has(q.id) || !!pilot.serverRun?.(q));
// How many deals payer paid payee (PAID_STATUSES).
export const paidBefore = (pilot, payerId, payeeId) => Object.values(pilot.s.deals).filter(d => d.payer === payerId && d.payee === payeeId && PAID_STATUSES.includes(d.status)).length;
// Whether approve_new_counterparty holds a commitment of p's to pay payee q now, by `limits` (Pilot.effectiveLimits(p)).
export const newPayeeHolds = (pilot, p, q, limits) => shieldValue(limits, 'approve_new_counterparty') === true && !preTrusted(pilot, q) && paidBefore(pilot, p.id, q?.id) === 0;

// When p committed as payer within the hour before `now`: for each deal p pays (`excludeDealId` left out: the deal being
// committed to, counted by the caller), the latest of its own versions (proposals and counter-offers, one waiting for
// its owner or superseded included) and its own acceptances (one rejected by an owner included) that lies in the window,
// oldest first. A deal counts once, however many times p committed to it.
export function payerCommitments(pilot, p, {excludeDealId = null, now = pilot.now()} = {}) {
  const since = now - DEALS_WINDOW_MS, out = [];
  for (const d of Object.values(pilot.s.deals)) {
    if (d.payer !== p.id || d.id === excludeDealId) continue;
    const versions = [...(d.versions || []), ...(d.pending_counter ? [d.pending_counter] : []), ...(d.superseded_counters || [])].filter(v => v?.by === p.id).map(v => v.created_at);
    const accepted = [d.acceptance, ...(d.rejected_acceptances || [])].filter(a => a?.by === p.id).map(a => a.at);
    const times = [...versions, ...accepted].map(t => Date.parse(t)).filter(t => Number.isFinite(t) && t > since);
    if (times.length) out.push(Math.max(...times));
  }
  return out.sort((a, b) => a - b);
}
// How long until p may commit again under max_deals_per_hour `max`, from payerCommitments' `times`: until enough of the
// deals counted leave the window that one more fits (0 when it fits now).
export function velocityWait(times, max, now) {
  const over = times.length - max + 1;
  return over <= 0 ? 0 : Math.max(1, times[over - 1] + DEALS_WINDOW_MS - now);
}
