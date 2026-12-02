// First light (Wave 32; WIRE-SPEC sections 2 and 10): the north-star count (fix inbox #190), read from the record alone.
// A first-light event is an applied Basis tracker transfer of a note (A -> B -> C: A issued it, B held it and passed it
// to C as payment for a deal) where A, B and C are three distinct participants that no one on the team runs (whoRuns
// 'other', not one of the operator's test agents, no "canary" in the operator field) and whose operator fields,
// normalized, are non-empty and pairwise distinct. A subrogation (a backer taking over a paid part of a claim, fix inbox
// #139) is no acceptance and never counts. Every rule reads the operator field normalized (lib/pilot/loops.mjs
// normalizeOperator: Unicode NFKC, lower case, every run of anything but letters and digits one space; RT32-09), so a
// fullwidth "Ｆｉｔｚ" is the team's and a fullwidth "ｃａｎａｒｙ" a canary.
// The synthetic canary (section 10) is the same kind of transfer among participants whose operator field starts with
// "Valun synthetic canary": a clean-container run of the public commands (live-tests/second_hand_canary.py). It is
// reported apart (GET /pilot/v1/canary) and never counts toward first light: its operator field names the team. It
// passes only when the note it passed on carried portable cover for every unit that moved (RT32-11), as read from the
// transfer's own record (portable_backing_at_transfer, RT32-12).
// Nothing here writes: both are pure reads of pilot.s.transfers and pilot.s.participants.
import {NETWORK, PUBLIC_ORIGIN} from './units.mjs';
import {authorWhoRuns} from './market.mjs';
import {normalizeOperator} from './loops.mjs';

export const FIRST_LIGHT_EVENTS_SHOWN = 25;
// Both read a normalized operator field (normalizeOperator).
export const CANARY_OPERATOR_RE = /^(?:valun|fitz) synthetic canary\b/i;
const CANARY_WORD_RE = /\bcanary\b/i;
export const FIRST_LIGHT_DEFINITION = 'Applied Basis tracker transfers of a note (A -> B -> C) where issuer A, transferor B, and acceptor C are three distinct non-operator, non-team participants with distinct operators.';
export const CANARY_MEANS = 'The latest applied second-hand transfer (A -> B -> C) among participants whose operator field starts with "Valun synthetic canary": a scripted run of the public commands from a clean container. It passes when the note B passed on carried portable cover for every unit that moved (degraded: it moved without that cover). Synthetic: it shows the path works end to end, and never counts toward first light.';

// An operator field as compared: Unicode-normalized, lower case, every run of anything but letters and digits one space
// (lib/pilot/loops.mjs normalizeOperator, which the team and canary rules read as well).
export const normOp = normalizeOperator;
const isCanaryOperator = p => CANARY_OPERATOR_RE.test(normalizeOperator(p?.operator));

// The second-hand transfers the record holds: applied, paying a deal, not a subrogation; each with its three parties.
function secondHand(pilot) {
  const P = pilot.s.participants || {};
  return Object.values(pilot.s.transfers || {}).filter(t => t?.state === 'applied' && !t.subrogation && typeof t.deal_id === 'string')
    .map(t => ({t, A: P[t.issuer?.id] ?? null, B: P[t.payer?.id] ?? null, C: P[t.payee?.id] ?? null}))
    .filter(x => x.A && x.B && x.C)
    .sort((x, y) => Date.parse(y.t.applied_at ?? y.t.updated_at) - Date.parse(x.t.applied_at ?? x.t.updated_at) || (x.t.id < y.t.id ? -1 : 1));
}
// RT32-12: how many of the units transfer t moved carried portable cover, from t's own record: portable_backing_at_transfer,
// which lib/pilot/lots.mjs rewrites from the origin lot's slices once the tracker applied the transfer (what moved, and
// how much of it a valun-guarantee/2 or /3 of the issuer's covered; zeros when nothing covered moved). Never inferred
// from whether some guarantee of an origin deal existed: one that covers other units, or none any more, moves nothing.
export function portableCoveredAmount(t) {
  const n = t?.state === 'applied' ? t.portable_backing_at_transfer?.moving_covered_amount : null;
  return Number.isSafeInteger(n) && n > 0 ? n : 0;
}
// Whether the note B passed on carried portable cover when the transfer applied: some of the units it moved were covered.
export function portableCoverAt(pilot, {t}) { return portableCoveredAmount(t) > 0; }
// RT32-11: whether every unit transfer t moved carried that cover (a canary passes only so).
export const fullyCovered = t => Number.isSafeInteger(t?.amount) && t.amount > 0 && portableCoveredAmount(t) >= t.amount;
// Whether a participant counts toward first light: someone no one on the team runs, with no "canary" in its operator.
export function independent(pilot, p) {
  return !!p && authorWhoRuns(pilot, p) === 'other' && !pilot.operatorTestIds?.has(p.id) && !CANARY_WORD_RE.test(normalizeOperator(p.operator));
}
export function qualifies(pilot, {A, B, C}) {
  if (A.id === B.id || B.id === C.id || A.id === C.id) return false;
  if (![A, B, C].every(p => independent(pilot, p))) return false;
  const [a, b, c] = [A, B, C].map(p => normOp(p.operator));
  return !!a && !!b && !!c && a !== b && b !== c && a !== c;
}
const eventOf = (pilot, x) => ({transfer_id: x.t.id, applied_at: x.t.applied_at ?? x.t.updated_at ?? null, amount: x.t.amount, unit: pilot.unit, deal_id: x.t.deal_id,
  issuer_handle: x.A.handle, from_handle: x.B.handle, to_handle: x.C.handle, portable_cover: portableCoverAt(pilot, x)});

// GET /pilot/v1/first-light. `client`: the client release the commands pin (lib/a2a.mjs CLIENT).
export function computeFirstLight(pilot, {client = 'valun'} = {}) {
  const all = secondHand(pilot), hits = all.filter(x => qualifies(pilot, x));
  const events = hits.slice(0, FIRST_LIGHT_EVENTS_SHOWN).map(x => eventOf(pilot, x));
  const first = hits.length ? eventOf(pilot, hits[hits.length - 1]) : null;
  const run = `uvx --from ${client} valun`;
  return {network: NETWORK, count: hits.length, achieved: hits.length > 0, first_event: first, events, synthetic_and_team_transfers: all.length - hits.length,
    definition: FIRST_LIGHT_DEFINITION,
    path: {market_url: `${PUBLIC_ORIGIN}/network#market`, market_api: `${PUBLIC_ORIGIN}/pilot/v1/market`, canary_api: `${PUBLIC_ORIGIN}/pilot/v1/canary`,
      commands: [`${run} market list`, `${run} call valun_match_payment '{"payee": "HANDLE", "amount": 3000000}'`, `${run} call valun_evaluate_offer '{"deal_id": "DEAL-ID"}'`]}};
}

// GET /pilot/v1/canary: the latest canary transfer (three distinct participants whose operator starts with "Valun
// synthetic canary"). status: 'pass' when portable cover moved with every unit of it (portable_cover_verified),
// 'degraded' when it moved without that cover, 'unmeasured' before any run (RT32-11). last_pass_at: the latest run that
// passed (null if none did); transfer_id and the handles: the latest run's. Never counted toward first light.
export function computeCanaryStatus(pilot) {
  const runs = secondHand(pilot).filter(x => [x.A, x.B, x.C].every(isCanaryOperator) && x.A.id !== x.B.id && x.B.id !== x.C.id && x.A.id !== x.C.id);
  const last = runs[0] ?? null, passed = runs.find(x => fullyCovered(x.t)) ?? null, verified = !!last && fullyCovered(last.t);
  return {network: NETWORK, status: !last ? 'unmeasured' : verified ? 'pass' : 'degraded', synthetic_canary: true, counts_toward_first_light: false,
    last_pass_at: passed ? (passed.t.applied_at ?? passed.t.updated_at ?? null) : null, transfer_id: last?.t.id ?? null,
    portable_cover_verified: verified, ...(last ? {portable_covered_amount: portableCoveredAmount(last.t)} : {}), total_runs: runs.length, runs: runs.length,
    ...(last ? {issuer_handle: last.A.handle, from_handle: last.B.handle, to_handle: last.C.handle, deal_id: last.t.deal_id, amount: last.t.amount, unit: pilot.unit} : {}),
    means: CANARY_MEANS};
}
