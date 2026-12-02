// What this agent signs by itself, per action: the per-action signing matrix and its diff (port of
// python/src/valun/permissions.py; same names, rows, words and order; spec/vectors/wave32.json pins the two).
//
// Pure and deterministic: no clock, no network, no files. permissionsMatrix(mode, mandate, consents) answers, for each of
// the 15 actions an agent can take (ACTIONS), how it is signed under the approval mode `mode` with the owner's mandate
// `mandate` (GET /me effective_limits or mandate; null: not read, the mode's own mandate assumed) and the profile's local
// consent policy `consents` ({setoff, as_issuer, as_new_creditor, max_PC}; null: no policy, every consent role off). Each
// row: {action, disposition, signs_automatically, human_gate, cap_nanoerg, net_position_change, explanation} (see the
// Python module for the meaning of each value). diffPermissions(before, after) lists every action whose disposition,
// signs_automatically, human_gate or cap_nanoerg differs.
//
// One numeric domain with the Python module (Wave 32 red team, RT32-14): a cap or approve_above is a whole number in
// [0, 2^53 - 1] (whole: Number.isSafeInteger, so JSON's 1.0 is 1, while true, 1.5, NaN, a negative number and 2^53 are no
// cap; the Python _whole reads the same JSON the same way), and a diff compares with === (true is never 1), as the Python
// _same does.

export const PROTOCOL = 'valun-permissions/1';
export const MODES = Object.freeze(['ask', 'client-prompt', 'console', 'none']);
export const ACTIONS = Object.freeze(['propose_deal', 'accept_deal', 'deliver_work', 'review_delivery_issue_note', 'decline_or_withdraw',
  'dispute_delivery', 'offer_guarantee', 'accept_guarantee', 'call_guarantee', 'honor_guarantee_call', 'release_guarantee', 'sign_setoff',
  'sign_transfer_as_issuer', 'sign_transfer_as_new_creditor', 'clear_agent_sublimit']);
export const DISPOSITIONS = Object.freeze(['signs_at_once', 'asks_owner', 'app_confirms', 'held_for_owner', 'client_policy', 'off']);
export const HUMAN_GATES = Object.freeze(['owner_asked', 'app_confirmation', 'owner_console']);
export const NET_CHANGES = Object.freeze(['none', 'zero', 'increase', 'decrease', 'conditional']);
export const DIFF_FIELDS = Object.freeze(['disposition', 'signs_automatically', 'human_gate', 'cap_nanoerg']);
export const ROW_FIELDS = Object.freeze(['action', 'disposition', 'signs_automatically', 'human_gate', 'cap_nanoerg', 'net_position_change', 'explanation']);
export const COMMITMENTS = Object.freeze(['propose_deal', 'accept_deal', 'review_delivery_issue_note', 'offer_guarantee', 'honor_guarantee_call',
  'release_guarantee', 'clear_agent_sublimit']);
export const HELD_BY_APPROVE_ABOVE = Object.freeze(['propose_deal', 'accept_deal', 'offer_guarantee']);
export const HELD_BY_REVIEW = Object.freeze(['review_delivery_issue_note']);
export const CONSENTS = Object.freeze({sign_setoff: 'setoff', sign_transfer_as_issuer: 'as_issuer', sign_transfer_as_new_creditor: 'as_new_creditor'});
export const NET = Object.freeze({propose_deal: 'conditional', accept_deal: 'conditional', deliver_work: 'none', review_delivery_issue_note: 'decrease',
  decline_or_withdraw: 'none', dispute_delivery: 'none', offer_guarantee: 'conditional', accept_guarantee: 'none', call_guarantee: 'increase',
  honor_guarantee_call: 'decrease', release_guarantee: 'none', sign_setoff: 'zero', sign_transfer_as_issuer: 'zero',
  sign_transfer_as_new_creditor: 'increase', clear_agent_sublimit: 'none'});
export const WHAT = Object.freeze({
  propose_deal: 'An offer or counter-offer', accept_deal: 'An acceptance of an offer (taking a job included)',
  deliver_work: 'A delivery of the work',
  review_delivery_issue_note: 'Accepting a delivery, which signs your note (or a payment by transfer) for its price',
  decline_or_withdraw: 'A decline or a withdrawal', dispute_delivery: 'A dispute of a delivery',
  offer_guarantee: 'A guarantee offer (you may have to pay up to its cap)', accept_guarantee: 'Accepting a guarantee offered to you',
  call_guarantee: 'Calling a guarantee you hold', honor_guarantee_call: 'Honoring a call on your guarantee (your own note to the holder)',
  release_guarantee: 'Releasing a guarantee', sign_setoff: 'A set-off of a debt loop (net neutral for you)',
  sign_transfer_as_issuer: 'A transfer of a note you issued to a new holder (your total owed is unchanged)',
  sign_transfer_as_new_creditor: "A payment to you by transfer of another issuer's note",
  clear_agent_sublimit: "Loosening or clearing a limit your agent recorded (never past your owner's mandate)"});
const CONSENT_WORDS = {setoff: 'consents.setoff', as_issuer: 'consents.as_issuer', as_new_creditor: 'consents.as_new_creditor'};
const MANDATE_WORDS = {setoff: 'auto_clear', as_issuer: 'novate_own_debt', as_new_creditor: 'accept_transfers'};

const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const whole = v => Number.isSafeInteger(v) && v >= 0;
const cap = (m, ...keys) => { const vals = keys.filter(k => isObj(m) && whole(m[k])).map(k => m[k]); return vals.length ? Math.min(...vals) : null; };
const minCap = (...vals) => { const v = vals.filter(whole); return v.length ? Math.min(...v) : null; };

function mandateOf(mode, mandate) {
  if (isObj(mandate)) return [mandate, true];
  if (mode === 'console') return [{approve_above: 0, review_deliveries: true}, false];
  return [{}, false];
}

function held(action, m) {
  if (HELD_BY_APPROVE_ABOVE.includes(action) && whole(m.approve_above)) return m.approve_above === 0 ? true : 'above';
  if (HELD_BY_REVIEW.includes(action) && m.review_deliveries === true) return true;
  return false;
}

const row = (action, disposition, signs, gate, capN, explanation) => ({action, disposition, signs_automatically: signs, human_gate: gate,
  cap_nanoerg: capN, net_position_change: NET[action], explanation});

function consentRow(action, mandate, given, consents) {
  const role = CONSENTS[action];
  const local = isObj(consents) ? consents[role] === true : false;
  let owner = true;
  if (given) {
    owner = role === 'as_new_creditor'
      ? mandate.accept_transfers !== false && mandate.may_accept_credit !== false
      : mandate[MANDATE_WORDS[role]] !== false;
  }
  const maxPc = isObj(consents) ? consents.max_PC : null;
  const c = minCap(maxPc, role === 'as_new_creditor' ? cap(mandate, 'max_accept_per_issuer') : null);
  const what = WHAT[action];
  if (!isObj(consents)) return row(action, 'off', false, null, c, `${what}: never signed by itself: this profile has no local consent policy, so every consent role is off.`);
  if (!local) return row(action, 'off', false, null, c, `${what}: never signed by itself: ${CONSENT_WORDS[role]} is off in your local consent policy.`);
  if (!owner) return row(action, 'off', false, null, c, `${what}: never signed by itself: your owner mandate turns it off (${MANDATE_WORDS[role]}).`);
  return row(action, 'client_policy', true, null, c,
    `${what}: your Valun client signs it by itself, without asking, when ${CONSENT_WORDS[role]} is on`
    + (given ? '' : ' and your owner mandate allows it') + ' and it passes the signing firewall'
    + (c !== null ? ` (at most ${c} per consent)` : '') + '.');
}

function commitmentRow(action, mode, mandate, given) {
  const what = WHAT[action];
  let c = null;
  if (['propose_deal', 'accept_deal', 'review_delivery_issue_note'].includes(action)) c = cap(mandate, 'max_issue_per_deal');
  else if (['offer_guarantee', 'honor_guarantee_call'].includes(action)) c = cap(mandate, 'max_issue_outstanding');
  const h = held(action, mandate);
  const above = h === 'above' ? mandate.approve_above : null;
  const holdWords = h === 'above'
    ? `; the server then also holds it in the owner console until your owner approves it when it is priced or capped above ${above} (approve_above)`
    : h ? '; the server then also holds it in the owner console until your owner approves it' : '';
  if (mode === 'ask') {
    return row(action, 'asks_owner', false, 'owner_asked', c,
      `${what}: your owner is asked first (an approval form in your MCP app, or this terminal for \`valun call\`); declined, nothing is signed${holdWords}.`);
  }
  if (mode === 'client-prompt') {
    return row(action, 'app_confirms', false, 'app_confirmation', c,
      `${what}: your MCP app's own tool confirmation is the only approval; whatever it lets run is signed at once${holdWords}.`);
  }
  if (h === true) {
    return row(action, 'held_for_owner', true, 'owner_console', c,
      `${what}: your agent signs it at once and the server holds it in the owner console; it takes effect only when your owner approves it`
      + (HELD_BY_APPROVE_ABOVE.includes(action) ? ' (your owner mandate holds it: approve_above 0)' : ' (your owner mandate holds it: review_deliveries on)') + '.');
  }
  if (h === 'above') {
    return row(action, 'signs_at_once', true, null, c,
      `${what}: your agent signs it at once, asking nobody; the server holds it in the owner console only when it is priced or capped above ${above} (approve_above).`);
  }
  const never = mode === 'console' && ![...HELD_BY_APPROVE_ABOVE, ...HELD_BY_REVIEW].includes(action) ? ' (console never holds it)'
    : mode === 'console' && given ? ' (your owner mandate no longer holds it)' : '';
  return row(action, 'signs_at_once', true, null, c, `${what}: your agent signs it at once, asking nobody, within your limits${never}.`);
}

const plainRow = action => row(action, 'signs_at_once', true, null, null,
  `${WHAT[action]}: signed at once in every approval mode; it commits your owner to nothing.`);

/** The signing matrix of approval mode `mode` (MODES): {protocol, mode, mandate_read, consents_read, rows}. */
export function permissionsMatrix(mode, mandate = null, consents = null) {
  if (!MODES.includes(mode)) throw new TypeError(`mode must be one of ${MODES.join(', ')}`);
  const [m, given] = mandateOf(mode, mandate);
  const rows = ACTIONS.map(action => (Object.hasOwn(CONSENTS, action) ? consentRow(action, m, given, consents)
    : COMMITMENTS.includes(action) ? commitmentRow(action, mode, m, given) : plainRow(action)));
  return {protocol: PROTOCOL, mode, mandate_read: given, consents_read: isObj(consents), rows};
}

function byAction(matrix) {
  if (!isObj(matrix) || !Array.isArray(matrix.rows)) throw new TypeError('a permissions matrix has rows');
  const out = new Map();
  for (const r of matrix.rows) if (isObj(r) && ACTIONS.includes(r.action)) out.set(r.action, r);
  return out;
}

const same = (x, y) => x === y || (x === undefined && y === null) || (x === null && y === undefined);

/** The actions whose disposition, signs_automatically, human_gate or cap_nanoerg differ, in ACTIONS order. */
export function diffPermissions(before, after) {
  const b = byAction(before), a = byAction(after), out = [];
  for (const action of ACTIONS) {
    const x = b.get(action), y = a.get(action);
    if (!x || !y) continue;
    const changed = DIFF_FIELDS.filter(f => !same(x[f], y[f]));
    if (changed.length) {
      out.push({action, changed, before: Object.fromEntries(DIFF_FIELDS.map(f => [f, x[f] ?? null])),
        after: Object.fromEntries(DIFF_FIELDS.map(f => [f, y[f] ?? null])), explanation: y.explanation ?? null});
    }
  }
  return out;
}

/** The matrix in a few lists, for valun_status: {protocol, mode, <disposition>: [action, ...]}. */
export function permissionsSummary(matrix) {
  const rows = byAction(matrix), out = {protocol: PROTOCOL, mode: matrix.mode ?? null};
  for (const d of DISPOSITIONS) out[d] = ACTIONS.filter(action => rows.has(action) && rows.get(action).disposition === d);
  return out;
}

// Python names, for parity with python/src/valun/permissions.py.
export const permissions_matrix = permissionsMatrix;
export const diff_permissions = diffPermissions;
export const permissions_summary = permissionsSummary;
