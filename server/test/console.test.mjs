// The pilot owner console (public/pilot.js) with circulating credit (server release v16), run on a minimal DOM
// (test/console-dom.mjs) against a fake pilot API. No tracker, no browser.
//   - every deal status the server knows (lib/pilot/status.mjs STATUS_CLASS) has a console label, and the three
//     circulation statuses have the texts of the task; every deal history event the server records (lib/pilot/core.mjs)
//     has a title and a short form; every approval kind the server decides has a name;
//   - with circulation on: a pay_by_transfer approval shows the transfer (never "new proposal"), the position card shows
//     Hold, Owe, Net, Cleared and Spendable, the clearing panel shows the consents read-only and their receipts, the
//     mandate form has the circulation fields and sends only what changed, and the payer's owner resolves an attempt of
//     unknown outcome from the deal view (POST /owner/deals/{vd}/attempts/{vt}/resolve);
//   - a payment by transfer is approved only with its transfer shown, and a 409 stale_payment reloads the console and
//     says why; the payee's owner sees an attempt of unknown outcome but cannot resolve it, and it is not counted as
//     waiting for them; a participant directory that cannot be read never changes a participant list of the mandate;
//   - a payment by transfer that ended without effect: the card's text follows the deal's status (payment_due, or back
//     to delivered); an approval of a kind the page does not know offers neither Approve nor Reject;
//   - the network tab: with circulation on, the Features row and the clearing figures (GET /clearing);
//   - with circulation off: none of that appears (no GET /clearing; no circulation field even when the owner view carries
//     credit_policy).
import {test} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {STATUS_CLASS} from '../lib/pilot/status.mjs';
import {termsHash} from '../lib/pilot/core.mjs';
import {withUnitNeutralNames} from '../lib/pilot/amount-names.mjs';
import {installPage, settle, text, findByText} from './console-dom.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = fs.readFileSync(path.join(root, 'public', 'pilot.js'), 'utf8');
const CORE = fs.readFileSync(path.join(root, 'lib', 'pilot', 'core.mjs'), 'utf8');

// An object literal `const NAME = {...};` of pilot.js: its own keys (a key at the start of a line, or after `{` or `,`).
function literalBlock(name) {
  const start = SRC.indexOf(`const ${name} = {`);
  assert.ok(start >= 0, `pilot.js defines ${name}`);
  let depth = 0, i = SRC.indexOf('{', start);
  for (; i < SRC.length; i++) { if (SRC[i] === '{') depth++; else if (SRC[i] === '}' && --depth === 0) break; }
  return SRC.slice(SRC.indexOf('{', start), i + 1);
}
const topKeys = block => {
  const keys = new Set(); let depth = 0, tok = '';
  for (let i = 1; i < block.length - 1; i++) {
    const ch = block[i];
    if ('{[('.includes(ch)) depth++; else if ('}])'.includes(ch)) depth--;
    if (depth === 0 && ch === ':' ) { const m = /([A-Za-z_][\w]*)\s*$/.exec(tok); if (m) keys.add(m[1]); tok = ''; }
    else if (depth === 0 && ch === ',') tok = ''; else if (depth === 0) tok += ch;
  }
  return keys;
};

test('every deal status the server knows has a console label; the circulation statuses have the task\'s texts', () => {
  const DEAL_STATUS = new Function(`return ${literalBlock('DEAL_STATUS')}`)();
  for (const s of Object.keys(STATUS_CLASS)) assert.ok(Array.isArray(DEAL_STATUS[s]) && DEAL_STATUS[s][0], `console label for status ${s}`);
  assert.equal(DEAL_STATUS.paying_by_transfer[0], 'paying by transfer (waiting for signatures)');
  assert.equal(DEAL_STATUS.paid_by_transfer[0], 'paid by transfer');
  assert.equal(DEAL_STATUS.payment_due[0], 'payment due (accepted, unpaid)');
});

test('every deal history event lib/pilot/core.mjs records has a console title and a short form, and so do the spec draft\'s transfer events', () => {
  // The event argument of every this.event(d, by, event, ...) call: each quoted name in it (a call may choose between
  // two: endTransfer's `unresolved ? 'payment_outcome_unknown' : 'payment_due'`).
  const emitted = new Set();
  for (let i = CORE.indexOf('this.event('); i >= 0; i = CORE.indexOf('this.event(', i + 1)) {
    let depth = 0, arg = 0, j = i + 'this.event('.length, third = '';
    for (; j < CORE.length; j++) {
      const ch = CORE[j];
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) { if (depth === 0) break; depth--; }
      else if (ch === ',' && depth === 0) { arg++; continue; }
      if (arg === 2) third += ch;
    }
    for (const m of third.matchAll(/'([a-z_]+)'/g)) emitted.add(m[1]);
    // `owner_${a.state}` (decideApproval): approved or rejected.
    if (/^\s*`owner_\$\{a\.state\}`\s*$/.test(third)) { emitted.add('owner_approved'); emitted.add('owner_rejected'); }
  }
  for (const e of ['payment_by_transfer', 'payment_due', 'payment_outcome_unknown', 'paid_by_transfer', 'payment_attempt_resolved', 'owner_approved', 'credit_note_recorded'])
    assert.ok(emitted.has(e), `core.mjs records ${e}`);
  const titles = topKeys(literalBlock('EVENT_TITLE')), shorts = topKeys(literalBlock('EVENT_SHORT'));
  for (const e of [...emitted, 'transfer_created', 'transfer_applied', 'transfer_failed', 'transfer_expired', 'setoff_applied']) {
    assert.ok(titles.has(e), `EVENT_TITLE has ${e}`);
    assert.ok(shorts.has(e), `EVENT_SHORT has ${e}`);
  }
});

test('every approval kind the server decides has a console name; an unknown kind is never shown as a proposal', () => {
  const kinds = JSON.parse(/const APPROVAL_KINDS = Object\.freeze\((\[[^\]]+\])\)/.exec(CORE)[1].replace(/'/g, '"'));
  assert.deepEqual(kinds, ['issue_note', 'pay_by_transfer', 'propose', 'accept', 'confirm_offer', 'guarantee_offer']);
  const kindName = new Function(`return ${/const kindName = (a => [^;]+);/.exec(SRC)[1]}`)();
  const names = Object.fromEntries(kinds.map(k => [k, kindName({kind: k, version: 1})]));
  assert.deepEqual(names, {issue_note: 'note', pay_by_transfer: 'payment by transfer', propose: 'proposal', accept: 'acceptance', confirm_offer: 'accepted offer',
    guarantee_offer: 'guarantee offer'});
  assert.equal(kindName({kind: 'propose', version: 2}), 'counter-offer');
  assert.equal(kindName({kind: 'some_future_kind', version: 1}), 'approval of kind some_future_kind');
  assert.match(SRC, /const APPROVAL_KINDS = \['issue_note', 'pay_by_transfer', 'propose', 'accept', 'confirm_offer', 'guarantee_offer'\];/, 'the console names the same kinds');
});

// ---------------------------------------------------------------------------------------------------------------
// Fixtures in the server's shapes (lib/pilot/core.mjs view, approvalView, paymentView, consentItem, transferView,
// position; lib/pilot/clearing.mjs metrics).
const K = c => `02${c.repeat(64)}`, SIG = c => c.repeat(130), H = c => c.repeat(64);
const ME = {id: 'vp_aaaaaaaaaaaa', handle: 'olivia', display_name: 'Olivia', operator: 'Olivia Ops', about: '', services: '', pubkey: K('a'), status: 'active', joined_at: '2026-11-01T00:00:00.000Z', agent_last_seen: null};
const ISS = {id: 'vp_bbbbbbbbbbbb', handle: 'sandbox-exact', display_name: 'sandbox-exact', operator: 'Valun operator', about: '', services: '', pubkey: K('b'), status: 'active', joined_at: '2026-11-01T00:00:00.000Z', agent_last_seen: null, operator_run: true};
const PAYEE = {id: 'vp_cccccccccccc', handle: 'carol', display_name: 'Carol', operator: 'Carol Ops', about: '', services: '', pubkey: K('c'), status: 'active', joined_at: '2026-11-01T00:00:00.000Z', agent_last_seen: null};
const FUTURE = '2030-01-01T00:00:00.000Z', PAST = '2026-11-08T10:00:00.000Z';
const terms = id => ({protocol: 'valun-deal/1', network: 'valun-pilot-1', tracker_nft_id: H('d'), denomination: `token:${H('e')}`, deal_id: id, version: 1, prior_terms_hash: null,
  nonce: '0'.repeat(32), proposer: ME.id, payer: {id: ME.id, pubkey: ME.pubkey}, payee: {id: PAYEE.id, pubkey: PAYEE.pubkey},
  service: {title: `Job ${id.slice(-4)}`, description: 'synthetic', deliverable: 'text'}, price: {amount: 3, unit: 'PC'}, consideration: 'credit_note_on_delivery_accepted',
  deliver_by: FUTURE, offer_expires_at: FUTURE});
const edgeState = (total, ts, c) => ({total, timestamp: ts, signature: SIG(c)});
const tEdge = (which, before, nt) => ({edge: `${ISS.pubkey}>${which === 'from' ? ME.pubkey : PAYEE.pubkey}`, issuer: {id: ISS.id, handle: ISS.handle, pubkey: ISS.pubkey},
  recipient: which === 'from' ? {id: ME.id, handle: ME.handle, pubkey: ME.pubkey} : {id: PAYEE.id, handle: PAYEE.handle, pubkey: PAYEE.pubkey},
  before, new_total: nt, change: nt - (before?.total ?? 0)});
const labels = {signed_by_parties: 's', owner_approvals: 'o', basis: 'no note for this deal is in the Basis tracker', settlement: 'not settled: circulating', work: 'w'};
// `role`: this participant's (olivia's) role in the deal; as payee, carol pays olivia.
function dealView(id, status, {payment = null, history = [], next_actions = [], circulation = true, role = 'payer'} = {}) {
  const t = terms(id), [payer, payee] = role === 'payer' ? [ME, PAYEE] : [PAYEE, ME];
  if (role === 'payee') Object.assign(t, {payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey}});
  return {id, status, overdue: false, you: ME.id, your_role: role, counterparty: PAYEE, next_actions,
    current: {version: 1, by: ME.id, state: 'agreed', terms: t, terms_hash: H('1'), signature: SIG('1'), offered_at: PAST}, pending_counter: null,
    versions: [{version: 1, by: ME.id, state: 'agreed', terms_hash: H('1'), price: t.price, signature: SIG('1'), created_at: PAST, offered_at: PAST}],
    acceptance: {version: 1, by: PAYEE.id, state: 'final', at: PAST, signature: SIG('2'), held_for: []},
    agreement: {version: 1, terms_hash: H('1'), formed_at: PAST, proposer_signature: SIG('1'), acceptor_signature: SIG('2')}, delivery_grace_ends_at: null, decline: null,
    delivery: {by: payee.id, title: 'done', content: 'the work', sha256: H('3'), bytes: 8, signature: SIG('3'), at: PAST, late: false},
    completion: {by: payer.id, signature: SIG('4'), at: PAST, deliverable_sha256: H('3')}, dispute: null, credit_note: null,
    ...(circulation ? {payment} : {}), cancellation: null, approvals: [], history, labels};
}
const VD_HELD = 'vd_1111111111111111', VD_UNKNOWN = 'vd_2222222222222222', VD_PAID = 'vd_3333333333333333', VD_DUE = 'vd_4444444444444444';
const VT_HELD = 'vt_aaaaaaaaaaaaaaaa', VT_UNKNOWN = 'vt_bbbbbbbbbbbbbbbb', VT_PAID = 'vt_cccccccccccccccc', VT_DUE = 'vt_dddddddddddddddd';
const pay = (vt, state, extra = {}) => ({method: 'transfer', state, transfer_id: vt, issuer: {id: ISS.id, handle: ISS.handle}, amount: 3, expires_at: FUTURE,
  fallback_after: null, signatures_withheld: state === 'applied' ? null : 'withheld until the Basis tracker records the transfer; then each party sees the signatures on its own edges', ...extra});
const T = 1762600000999;
function payApproval() {
  const d = dealView(VD_HELD, 'completion_awaiting_owner', {payment: pay(VT_HELD, 'awaiting_owner'), next_actions: ['wait_for_owner_approval']});
  const who = p => ({id: p.id, handle: p.handle, pubkey: p.pubkey});
  return {id: 'va_aaaaaaaaaaaa', participant: ME.id, deal_id: VD_HELD, kind: 'pay_by_transfer', version: 1, terms_hash: H('1'), created_at: PAST, state: 'pending',
    subject: {what: 'payment_by_transfer', version: 1, terms: d.current.terms, terms_hash: H('1'), signer: ME.id, signer_pubkey: ME.pubkey,
      statement: `valun-pilot/pay/1\n${VD_HELD}\n${H('9')}`, signature: SIG('5'), signed_at: PAST, mandate_check: null,
      delivery: {by: PAYEE.id, title: 'done', content: 'the work', sha256: H('3'), bytes: 8, at: PAST, late: false},
      transfer: {id: VT_HELD, state: 'awaiting_owner', issuer: who(ISS), payer: who(ME), payee: who(PAYEE), amount: 3,
        from_edge: tEdge('from', edgeState(5, T - 7000, '6'), 2), to_edge: tEdge('to', edgeState(1, T - 9000, '7'), 4), timestamp: T, quote_digest: H('9'), expires_at: FUTURE},
      completion: {statement: `valun-pilot/complete/1\n${H('1')}\n${H('3')}`, signature: SIG('4')}},
    mandate_check: null,
    effect: {if_approved: 'The transfer is submitted once sandbox-exact and carol sign.', if_rejected: 'Nothing moves.', checks_on_approve: 'When you approve, the server first checks again.'},
    deal: d};
}
const MANDATE = {objective: '', may_issue_credit: true, may_accept_credit: true, max_issue_per_deal: 25, max_issue_outstanding: 50, max_accept_per_deal: 25, max_accept_per_issuer: 50,
  min_price_as_payee: 0, min_payer_coverage_pct: 0, counterparties: 'any', approve_above: 0, review_deliveries: true, expires_at: null};
const CIRC = {auto_clear: true, novate_own_debt: true, accept_transfers: false, accept_notes_from: [], refuse_notes_from: [], pay_with_held_notes: 'when_asked'};
function ownerView({circulation}) {
  const deals = circulation ? [payApproval().deal,
    dealView(VD_UNKNOWN, 'payment_due', {payment: pay(VT_UNKNOWN, 'outcome_unknown'), history: [{at: PAST, by: 'valun', event: 'payment_outcome_unknown', transfer_id: VT_UNKNOWN, reason: 'attempt_outcome_unknown'}]}),
    dealView(VD_PAID, 'paid_by_transfer', {payment: pay(VT_PAID, 'applied', {applied_at: PAST}), history: [{at: PAST, by: 'basis-tracker', event: 'paid_by_transfer', transfer_id: VT_PAID, amount: 3}]}),
    dealView(VD_DUE, 'payment_due', {payment: pay(VT_DUE, 'expired', {fallback_after: FUTURE}), next_actions: ['wait_for_transfer_window', 'pay_by_transfer'],
      history: [{at: PAST, by: 'valun', event: 'payment_due', transfer_id: VT_DUE, reason: 'expired', fallback_after: FUTURE}]})]
    : [dealView(VD_DUE, 'delivered', {circulation: false, next_actions: ['complete', 'dispute']})];
  const position = circulation ? {participant_id: ME.id, unit: 'PC', claims_held: 5, owes: 2, net: 3, gross: 7, cleared_by_setoff: 1, transferred_in: 0, transferred_out: 3, novated_as_issuer: 0,
    spendable_notes: [{issuer_id: ISS.id, issuer_handle: ISS.handle, issuer_pubkey: ISS.pubkey, outstanding: 5, reserved: 3, spendable: 2, issuer_consents: 'immediate'}],
    frozen_claims: 0, pending: {paying_by_transfer: 1, consents_waiting_for_you: 1, consents_waiting_for_others: 0},
    claims: [{from: ISS.handle, amount: 5, issuer_id: ISS.id, issuer_pubkey: ISS.pubkey, recipient_pubkey: ME.pubkey, operator_run: true, label: 'issued with keys the operator holds'}],
    debts: [{to: PAYEE.handle, amount: 2, recipient_id: PAYEE.id, recipient_pubkey: PAYEE.pubkey, issuer_pubkey: ME.pubkey}],
    deals: {credit_notes_issued: 0, open: 0, agreed_note_not_issued: 3, disputed: 0, declined: 0, expired_or_withdrawn: 0, paid_by_transfer: 1, payment_due: 2},
    settled: 1, settled_how: 'by set-off only; nothing is redeemed', backing: 'none', meaning: 'moved or cleared'}
    : {participant_id: ME.id, unit: 'PC', claims_held: 5, owes: 2, net: 3, claims: [{from: ISS.handle, amount: 5}], debts: [{to: PAYEE.handle, amount: 2}],
      deals: {credit_notes_issued: 0, open: 0, agreed_note_not_issued: 1, disputed: 0, declined: 0, expired_or_withdrawn: 0}, settled: 0, backing: 'none', meaning: 'outstanding'};
  return {participant: ME, mandate: {...MANDATE, ...(circulation ? CIRC : {})}, mandate_version: 3, mandate_changed_by: 'owner', mandate_changed_at: PAST,
    agent_limits: {}, agent_limits_recorded_by: {}, effective_limits: {...MANDATE}, owner_token_rotated_at: null, owner_token_rotated_by: null,
    agent: {enrolled: true, pubkey: ME.pubkey, last_seen: PAST, enrollment_pending: false, enrollment_expires_at: null, enrollment_issued_by: null, key_registered_at: PAST},
    past_keys: [], approvals: circulation ? [payApproval()] : [], deals,
    inbox: {respond: [], deliver: [], review_delivery: [], awaiting_your_owner: [], waiting_on_others: [], recent_closed: [],
      ...(circulation ? {consents_waiting_for_your_client: 1, payments_in_progress: [{deal_id: VD_HELD}]} : {})},
    position,
    ...(circulation ? {credit_policy: {...CIRC}, features: {server: ['bound_notes/1', 'circulation/1'], consent_roles: ['setoff', 'issuer'], server_run: false, consents_declared_at: PAST, consents_count_until: FUTURE}} : {})};
}
const consents = {consents: [{kind: 'setoff', id: 'vs_eeeeeeeeeeeeeeee', state: 'collecting', your_roles: ['member'], created_at: PAST, expires_at: FUTURE, network: 'valun-pilot-1',
  tracker_nft_id: H('d'), denomination: `token:${H('e')}`, edges: [{edge: `${ME.pubkey}>${PAYEE.pubkey}`, issuer: {id: ME.id, handle: ME.handle}, recipient: {id: PAYEE.id, handle: PAYEE.handle},
    your_role: 'issuer', before: edgeState(2, T - 5000, '8'), change: -1, new_total: 1, timestamp: T - 1, revision: 1, slots: ['new'], signed_by_you: []}],
  context: {amount: 1}, summary: {your_net_change_PC: 0, your_total_owed_change_PC: -1}}],
  recently_resolved: [{kind: 'transfer', id: VT_PAID, state: 'applied', at: PAST}]};
const transferViewPaid = {id: VT_PAID, kind: 'transfer', state: 'applied', your_roles: ['payer'], attempt: 1, regenerated_from: null, regenerated_as: null, created_at: PAST, expires_at: FUTURE,
  updated_at: PAST, timestamp: T, amount: 3, issuer: {id: ISS.id, handle: ISS.handle}, payer: {id: ME.id, handle: ME.handle}, payee: {id: PAYEE.id, handle: PAYEE.handle},
  edges: [tEdge('from', edgeState(5, T - 7000, '6'), 2), tEdge('to', edgeState(1, T - 9000, '7'), 4)], deal: {deal_id: VD_PAID, terms_hash: H('1'), price: 3, quote_digest: H('9')},
  result: {code: 'applied', at: PAST, tracker_status: 200}, fallback_after: null,
  signatures: {issuer_from: SIG('a'), from_recipient_prior: SIG('b'), from_recipient: SIG('c'), from_recipient_to: SIG('d')}, tracker_after: {from: edgeState(2, T, 'a')}};
const info = circulation => ({network: 'valun-pilot-1', protocol: 'valun-deal/1', unit: 'PC', denomination: `token:${H('e')}`, tracker_nft_id: H('d'), tracker_on_chain: false, experimental: true,
  description: 'Valun pilot network', statements: {propose: 'h => `valun-pilot/propose/1\\n${h}`'}, participants: 3,
  ...(circulation ? {features: ['bound_notes/1', 'circulation/1'], novation: {transfer_ms: 999, setoff_ms: 998, bound_note_ms: 997, reserved_ms: [995, 996, 997, 998, 999], max_age_ms: 3600000,
    transfer_ttl_ms: 1200000, setoff_ttl_ms: 1800000, fallback_margin_ms: 60000}, circulation_statements: {pay: '(dealId, quoteDigest) => `valun-pilot/pay/1\\n${dealId}\\n${quoteDigest}`'}} : {})});
// GET /clearing as the server answers it: each amount by its unit-neutral name and its deprecated _PC alias (fix inbox #32).
const clearing = withUnitNeutralNames({as_of: PAST, unit: 'PC', tier: 'pure_credit', engine: {enabled: true, interval_ms: 600000, limits: {}, last_run: {at: PAST, reason: 'interval', eligible_edges: 3, excluded: {}}},
  graph_now: {participants_with_positions: 3, edges: 3, gross_PC: 7, net_floor_PC: 3, clearable_mtcs_PC: 2, clearable_within_limits_PC: 2, bound_gap: 1},
  totals: {setoffs_applied: 1, cleared_PC: 2, edges_closed: 1, transfers_applied: 1, transferred_PC: 3}, last_7_days: {issued_PC: 9, cleared_PC: 2, liquidity_saving_pct: 22.2, capacity_restored_PC: 2},
  proposals: {collecting: 1, applied: 1, stale: 0, expired: 0, refused: 0, failed: 0, completion_rate_pct: 100, median_ms_to_apply: 900}, cycles_by_length: {2: 1}, sandbox: {dormant_PC: 0}});

// One page with circulation on or off; `extra(method, path, body)` answers first. `change(owner)` adjusts the owner view
// first; routes.owner is that view (GET /owner and GET /deals/{vd} answer from it, as it is at each call).
function serve({circulation, extra = () => undefined, change = null}) {
  const owner = ownerView({circulation});
  change?.(owner);
  const routes = (method, p, body) => extra(method, p, body) ?? (
    method === 'GET' && p === '/info' ? {status: 200, body: info(circulation)}
      : method === 'GET' && p === '/participants' ? {status: 200, body: [ME, ISS, PAYEE]}
      : method === 'GET' && p === '/ledger' ? {status: 200, body: {unit: 'PC', notes: [], reconciliation: []}}
      : method === 'GET' && p === '/clearing' && circulation ? {status: 200, body: clearing}
      : method === 'GET' && p === '/owner' ? {status: 200, body: owner}
      : method === 'GET' && p === '/consents' && circulation ? {status: 200, body: consents}
      : method === 'GET' && p.startsWith('/deals/') ? {status: 200, body: owner.deals.find(d => d.id === p.slice(7))}
      : method === 'GET' && p === `/transfers/${VT_PAID}` && circulation ? {status: 200, body: transferViewPaid}
      : undefined);
  routes.owner = owner;
  return routes;
}
let instance = 0;
async function openConsole(routes, {hash = '#owner'} = {}) {
  const page = installPage({routes, token: 'vpo_test-owner-token', hash});
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = () => ({unref() {}});
  try { await import(`${pathToFileURL(path.join(root, 'public', 'pilot.js')).href}?instance=${++instance}`); }
  finally { globalThis.setInterval = realInterval; }
  await settle();
  return page;
}

test('circulation on: approvals, unresolved attempts, position, clearing panel and mandate form in the owner console', async () => {
  let put = null;
  const page = await openConsole(serve({circulation: true, extra: (m, p, b) => {
    if (m === 'PUT' && p === '/owner/mandate') { put = b; return {status: 200, body: {mandate: {}, mandate_version: 4, changed_by: 'owner', changed: true}}; }
  }}));
  const con = page.doc.querySelector('#owner-console'), all = text(con);
  // The pay_by_transfer approval: its own label and the transfer, never "new proposal".
  const appr = con.querySelector('article.appr[data-kind=pay_by_transfer]');
  assert.ok(appr, 'the pending pay_by_transfer approval is shown');
  assert.match(text(appr), /payment by transfer: delivery accepted, paid with sandbox-exact's note/);
  assert.doesNotMatch(text(appr), /new proposal/);
  assert.match(text(appr), /you pay with sandbox-exact's note/);
  assert.match(text(appr), new RegExp(VT_HELD));
  assert.match(text(appr), /valun-pilot\/pay\/1/, 'the pay statement the agent signed');
  assert.match(text(appr), /valun-pilot\/complete\/1/, 'and the completion it signed with it');
  assert.match(text(appr), /sandbox-exact → olivia/, 'the payer\'s edge');
  assert.match(text(appr), /sandbox-exact → carol/, 'the payee\'s edge');
  assert.ok(!findByText(appr, 'Mandate check').length, 'no credit-note mandate check for a payment by transfer');
  // The attempt of unknown outcome, listed for the owner, with a link to its deal.
  const unresolved = con.querySelector('#unresolved-card');
  assert.ok(unresolved, 'payment attempts only the owner can resolve');
  assert.ok(unresolved.querySelector(`a[href=#owner/deal/${VD_UNKNOWN}]`));
  assert.equal(page.doc.querySelector('#pending-badge').textContent, '2 pending', 'one approval and one attempt to resolve');
  // Position: Hold, Owe, Net, Cleared and Spendable.
  for (const s of ['Hold', 'Owe', 'Net', 'Cleared', 'Spendable']) assert.ok(findByText(con, s).some(e => e.className === 'l' && e.textContent === s), `position stat ${s}`);
  assert.match(all, /Spendable2 PC/);
  assert.match(all, /issued with keys the operator holds/);
  assert.match(all, /payment due \(accepted, unpaid\)2/);
  // What set-offs cleared, never "settled"; the pilot redeems nothing, so no redemption row.
  const position = con.querySelectorAll('.card').find(c => /^Position/.test(text(c.querySelector('h2'))));
  assert.match(text(position), /Cleared by set-off1 PC of the notes you issued cleared in loops, and as much of the notes you hold(?! \()/);
  assert.doesNotMatch(text(position), /settled|Redeemed on Ergo testnet/i);
  assert.match(text(position), /These are outstanding notes, as the tracker records them: one running total per pair\. A payment by transfer can move a claim to another holder, and a set-off lowers every note in a loop by the same amount\. Nothing is redeemed: the pilot has no reserve\./);
  // Clearing panel: consents read-only, receipts.
  const clr = con.querySelector('#clearing-card');
  assert.ok(clr, 'the clearing panel');
  assert.match(text(clr), /you can read them here, not sign them/);
  assert.match(text(clr), /Set-off vs_eeeeeeeeeeeeeeee/);
  assert.match(text(clr), /to sign \(new\)/);
  assert.ok(!clr.querySelectorAll('button').some(b => /^(Sign|Refuse)/.test(b.textContent)), 'nothing to sign or refuse here');
  const show = clr.querySelectorAll('button').find(b => b.textContent === 'Show');
  show.click(); await settle();
  assert.match(text(clr), /Your receipt: the signatures on your edges/);
  assert.ok(page.calls.some(c => c.path === `/transfers/${VT_PAID}` && c.auth === 'Bearer vpo_test-owner-token'));
  // Deals: the circulation statuses.
  assert.match(text(con.querySelector('#deals-card')), /delivery accepted – payment by transfer awaiting owner approval/);
  assert.match(text(con.querySelector('#deals-card')), /paid by transfer/);
  // The consents were read with the owner token, and the info once.
  assert.ok(page.calls.some(c => c.path === '/consents' && c.auth === 'Bearer vpo_test-owner-token'));
  // Mandate form: the circulation fields, and only changed fields are sent.
  const form = con.querySelector('#mandate-form');
  for (const n of ['c_auto_clear', 'c_novate_own_debt', 'c_accept_transfers', 'c_accept_operator_issuers', 'c_pay_with_held_notes', 'c_max_claims_total', 'c_max_issuer_net_debt'])
    assert.ok(form.querySelector(`[name=${n}]`), `mandate field ${n}`);
  assert.ok(form.querySelector('[name=anf_mode]') && form.querySelector('[name=rnf]'), 'accept_notes_from and refuse_notes_from');
  // A set-off lowers every debt in the loop by the smallest one, once every member signs; nothing is cancelled "at once"
  // (lib/pilot/clearing.mjs, SETOFF_TTL_MS). Coverage counts what stands behind the payer, not its claims at face value
  // (lib/pilot/grounding.mjs); the pilot has no reserve.
  assert.match(text(form), /Your agent's client may sign set-offs by itself: once every member of a loop of notes signs, every note in it falls by the same amount, at most the smallest in the loop, and nobody's net position changes\./);
  assert.doesNotMatch(text(con), /at once, and nobody|cancels a cycle|cycle of debts? (is )?cancelled/);
  assert.match(text(form), /Your agent may accept a note only from a payer whose own claims and guarantees of what it owes you cover at least this percentage of everything it would owe, this deal included\. A claim or a guarantee counts only as far as an issuer you list under Accept notes from stands behind it; a payer you list there counts as covered\. It is still the payer's own promise/);
  assert.doesNotMatch(text(form), /On the testnet a new self-serve agent/, "the testnet's default is not the pilot's");
  form.querySelector('[name=c_accept_transfers]').click();
  form.querySelector(`[name=anf][value=${ISS.id}]`).click();
  form.querySelector('[name=c_max_claims_total]').value = '30';
  form.dispatch('submit');
  await settle();
  assert.ok(put, 'the mandate was saved');
  assert.equal(put.accept_transfers, true);
  assert.deepEqual(put.accept_notes_from, [ISS.id]);
  assert.equal(put.max_claims_total, 30);
  for (const k of ['auto_clear', 'novate_own_debt', 'refuse_notes_from', 'pay_with_held_notes', 'max_issuer_net_debt', 'accept_operator_issuers']) assert.ok(!(k in put), `${k} unchanged, not sent`);
});

test('circulation on: the deal view shows the payment by transfer, and the payer\'s owner resolves an attempt of unknown outcome', async () => {
  let resolved = null;
  const routes = serve({circulation: true, extra: (m, p, b) => {
    if (m === 'POST' && p === `/owner/deals/${VD_UNKNOWN}/attempts/${VT_UNKNOWN}/resolve`) {
      resolved = b;
      return {status: 200, body: {resolution: {attempt_id: VT_UNKNOWN, outcome: b.outcome, previous_state: 'outcome_unknown', at: PAST, note: b.note},
        attempt: {id: VT_UNKNOWN, kind: 'transfer', timestamp: T}, deal: dealView(VD_UNKNOWN, 'payment_due'), transfer: {...transferViewPaid, id: VT_UNKNOWN, state: 'resolved_not_applied', fallback_after: FUTURE}}};
    }
  }});
  const page = await openConsole(routes, {hash: `#owner/deal/${VD_UNKNOWN}`});
  const view = page.doc.querySelector('#deal-view');
  assert.match(text(view), /payment due \(accepted, unpaid\)/);
  assert.match(text(view), /cannot be told from the tracker/);
  const card = view.querySelector('#transfer-card'), box = view.querySelector('#resolve-box');
  assert.ok(card && box, 'the payment card and the resolve action');
  assert.match(text(card), /outcome unknown/);
  const go = box.querySelectorAll('button').find(b => b.textContent === 'Resolve');
  assert.equal(go.disabled, true, 'nothing chosen yet');
  box.querySelector('input[value=not_applied]').click();
  assert.equal(go.disabled, true, 'not confirmed with the payee yet');
  box.querySelectorAll('input[type=checkbox]')[0].click();
  assert.equal(go.disabled, false);
  box.querySelector('.resolve-note').value = 'carol says no';
  go.click(); await settle();
  assert.deepEqual(resolved, {outcome: 'not_applied', note: 'carol says no'});
  assert.ok(page.calls.some(c => c.method === 'POST' && c.auth === 'Bearer vpo_test-owner-token' && c.path.endsWith('/resolve')));
  assert.match(text(page.doc.querySelector('#deal-view')), /Resolved as not applied/);
  // A paid deal: its summary and the history event.
  page.store.set('valun-pilot-owner-token', 'vpo_test-owner-token');
  globalThis.location.hash = `#owner/deal/${VD_PAID}`; page.hashchange(); await settle();
  const paid = text(page.doc.querySelector('#deal-view'));
  assert.match(paid, /Paid by transfer, not settled: sandbox-exact now owes carol/);
  assert.match(paid, /Paid by transfer: the Basis tracker applied it/);
  assert.ok(!page.doc.querySelector('#resolve-box'), 'nothing to resolve on a paid deal');
});

test('circulation off: no circulation panel, field, card or label in the owner console', async () => {
  const page = await openConsole(serve({circulation: false}));
  const con = page.doc.querySelector('#owner-console'), all = text(con);
  assert.ok(con.querySelector('#mandate-form'), 'the console rendered');
  for (const sel of ['#clearing-card', '#unresolved-card', '[name=c_auto_clear]', '[name=anf_mode]', '#transfer-card']) assert.equal(con.querySelector(sel), null, `no ${sel}`);
  assert.ok(!page.calls.some(c => c.path === '/consents' || c.path === '/clearing'), 'no circulation route is read');
  assert.match(all, /Claims held/);
  assert.doesNotMatch(all, /Spendable|Cleared|payment by transfer/i);
  assert.match(all, /When your agent accepts a delivery, the credit note it signs waits for your approval before it goes to the tracker\./, 'the v15 text');
});

// ---------------------------------------------------------------------------------------------------------------
// Approve is on only when the terms shown hash to the terms hash being approved (checked in the page): these fixtures
// carry the real hash of their terms.
const realHash = o => { for (const a of o.approvals) a.terms_hash = termsHash(a.subject.terms); };
const button = (root, label) => root.querySelectorAll('button').find(b => b.textContent === label);

test('circulation on: approving a payment by transfer that went stale (409 stale_payment) reloads the console and says why', async () => {
  const STALE = "sandbox-exact's note to you or to carol changed on the tracker (its total, timestamp or signature) since your agent signed this payment";
  const routes = serve({circulation: true, change: realHash, extra: (m, p, b) => {
    if (m === 'POST' && p === '/owner/approvals/va_aaaaaaaaaaaa') {
      // The server voids the approval and the transfer, and answers why.
      Object.assign(routes.owner.approvals[0], {state: 'void_stale', decided_at: PAST});
      return {status: 409, body: {error: 'stale_payment', message: STALE, reason: 'edge_changed', transfer_id: VT_HELD, deal_status: 'delivered'}};
    }
  }});
  const page = await openConsole(routes);
  const approve = button(page.doc.querySelector('article.appr[data-kind=pay_by_transfer]'), 'Approve');
  assert.equal(approve.disabled, false, 'the terms hash checks out and the transfer is shown');
  const from = page.calls.length;
  approve.click(); await settle();
  const calls = page.calls.slice(from), post = calls.findIndex(c => c.method === 'POST' && c.path === '/owner/approvals/va_aaaaaaaaaaaa');
  assert.ok(post >= 0, 'the decision was sent');
  assert.deepEqual(calls[post].body, {decision: 'approve', note: ''});
  assert.ok(calls.slice(post + 1).some(c => c.method === 'GET' && c.path === '/owner'), 'then the console reloads the owner view');
  const flash = page.doc.querySelector('#approvals .flash');
  assert.ok(flash, 'a message above the approvals');
  // The server's words, then, as after a rejection (the payment is void: the review of PR #9, code 2-1), that nothing
  // tells the agent and what valun 0.7.1 does then (pilot.js payTrap; test/console-cards.test.mjs has its whole text).
  assert.ok(text(flash).startsWith(`Your decision on va_aaaaaaaaaaaa was not applied: ${STALE} (HTTP 409, stale_payment). Your agent isn't told: tell it. valun 0.7.1 keeps counting that payment as one that may still apply. It usually pays this deal again through ${ISS.handle}'s note at once while that note is unchanged;`), text(flash));
  assert.ok(text(flash).endsWith(" The console below shows the server's current state."), text(flash));
  assert.deepEqual(flash.querySelectorAll('code').map(text), [`valun attempts resolve ${VD_HELD} '#n' --not-applied`, 'valun attempts list']);
  assert.equal(page.doc.querySelector('article.appr[data-kind=pay_by_transfer]'), null, 'the void approval is no longer shown as pending');
  assert.match(text(page.doc.querySelector('#owner-console')), /Decided and void approvals \(1\)/);
});

test('circulation on: a payment by transfer whose transfer the server did not return cannot be approved, only rejected', async () => {
  const page = await openConsole(serve({circulation: true, change: o => { realHash(o); delete o.approvals[0].subject.transfer; }}));
  const appr = page.doc.querySelector('article.appr[data-kind=pay_by_transfer]');
  assert.equal(button(appr, 'Approve').disabled, true, 'Approve stays off');
  assert.equal(button(appr, 'Reject').disabled, false, 'Reject stays available');
  const gate = appr.querySelector('.gate-msg');
  assert.equal(gate.hidden, false);
  assert.equal(text(gate), 'Approve is off: this page cannot show the transfer you would be approving.');
  assert.match(text(appr), /The server did not return the transfer\./);
  assert.match(text(appr), /payment by transfer: delivery accepted, paid with another participant's note/);
  assert.doesNotMatch(text(appr), /new proposal/);
  // The same approval with its transfer: Approve is on.
  const ok = await openConsole(serve({circulation: true, change: realHash}));
  assert.equal(button(ok.doc.querySelector('article.appr[data-kind=pay_by_transfer]'), 'Approve').disabled, false);
});

test('circulation on: the payee\'s owner sees an attempt of unknown outcome but cannot resolve it, and it is not counted as waiting for them', async () => {
  const VD_IN = 'vd_5555555555555555', VT_IN = 'vt_eeeeeeeeeeeeeeee';
  const routes = serve({circulation: true, change: o => {
    o.deals.push(dealView(VD_IN, 'payment_due', {role: 'payee', payment: pay(VT_IN, 'inconsistent'),
      history: [{at: PAST, by: 'valun', event: 'payment_outcome_unknown', transfer_id: VT_IN, reason: 'inconsistent'}]}));
  }});
  const page = await openConsole(routes);
  // As payer of VD_UNKNOWN this owner resolves; as payee of VD_IN carol's owner does.
  assert.equal(page.doc.querySelector('#pending-badge').textContent, '2 pending', 'one approval and the one attempt this owner resolves');
  const card = page.doc.querySelector('#unresolved-card');
  assert.ok(card.querySelector(`a[href=#owner/deal/${VD_UNKNOWN}]`));
  assert.equal(card.querySelector(`a[href=#owner/deal/${VD_IN}]`), null, 'not the deal where this participant is paid');
  assert.match(text(card), /Payment attempts only you can resolve 1/);
  page.store.set('valun-pilot-owner-token', 'vpo_test-owner-token');
  globalThis.location.hash = `#owner/deal/${VD_IN}`; page.hashchange(); await settle();
  const view = page.doc.querySelector('#deal-view');
  assert.ok(view.querySelector('#transfer-card'), 'the payment by transfer is shown');
  assert.match(text(view.querySelector('#transfer-card')), /No other payment of this deal starts until the payer's owner resolves it/);
  assert.equal(view.querySelector('#resolve-box'), null, 'no resolve action for the payee\'s owner');
  assert.match(text(view), /Waiting for the payer's owner to resolve the earlier payment attempt\./);
});

test('circulation on: a participant directory that cannot be read never changes a participant list of the mandate', async () => {
  let put = null;
  const routes = serve({circulation: true, change: o => {
    Object.assign(o.mandate, {counterparties: [PAYEE.id, ISS.id], accept_notes_from: [ISS.id], refuse_notes_from: [PAYEE.id]});
    Object.assign(o.credit_policy, {accept_notes_from: [ISS.id], refuse_notes_from: [PAYEE.id]});
  }, extra: (m, p, b) => {
    if (m === 'GET' && p === '/participants') return {status: 503, body: {error: 'unavailable', message: 'the directory cannot be read just now'}};
    if (m === 'PUT' && p === '/owner/mandate') { put = b; return {status: 200, body: {mandate: {}, mandate_version: 4, changed_by: 'owner', changed: true}}; }
  }});
  const page = await openConsole(routes);
  assert.ok(page.calls.some(c => c.path === '/participants'), 'the directory was asked for');
  let form = page.doc.querySelector('#mandate-form');
  for (const [name, id] of [['cp', PAYEE.id], ['cp', ISS.id], ['anf', ISS.id], ['rnf', PAYEE.id]])
    assert.equal(form.querySelector(`[name=${name}][value=${id}]`)?.checked, true, `${name}: ${id} is shown, ticked, without the directory`);
  assert.match(text(form), /not in the participant directory just now/);
  // An unrelated change: every list is kept as it is.
  form.querySelector('[name=approve_above]').value = '7';
  form.dispatch('submit'); await settle();
  assert.ok(put, 'saved');
  assert.equal(put.approve_above, 7);
  assert.deepEqual(put.counterparties, [PAYEE.id, ISS.id], 'counterparties as they were');
  for (const k of ['accept_notes_from', 'refuse_notes_from']) assert.ok(!(k in put), `${k} unchanged, not sent`);
  // Unticking a participant is the owner's own change: sent.
  put = null; form = page.doc.querySelector('#mandate-form');
  form.querySelector(`[name=rnf][value=${PAYEE.id}]`).click();
  form.dispatch('submit'); await settle();
  assert.deepEqual(put.refuse_notes_from, [], 'the refusal the owner removed');
  assert.ok(!('accept_notes_from' in put));
  assert.deepEqual(put.counterparties, [PAYEE.id, ISS.id]);
  // With no list and no directory, the form says why there is nothing to tick.
  const empty = await openConsole(serve({circulation: true, extra: (m, p) => (m === 'GET' && p === '/participants' ? {status: 503, body: {error: 'unavailable', message: 'x'}} : undefined)}));
  assert.match(text(empty.doc.querySelector('#mandate-form')), /The participant directory could not be read just now: refresh to choose participants here\./);
});

// ---------------------------------------------------------------------------------------------------------------
// Fix round 3 (FX3-SV).
test('circulation on: a payment by transfer that ended without effect: the card says what that means by the deal\'s status (payment_due: the delivery stays accepted; delivered, after the payer\'s owner rejected it or it went stale, expired or lost a key while waiting for that owner: back to delivered, not accepted, still disputable; any other status: nothing more)', async () => {
  const STAYS = 'It ended without effect: nothing moved. The delivery stays accepted, so the payment is due again (in any way, the same note included, after the time below).';
  const BACK = 'It ended without effect: nothing moved. The deal is back to delivered: the delivery is not accepted yet. The payer\'s agent may accept it again (paying in any way, the same note included, after the time below) or dispute it.';
  const cases = [['5', 'delivered', 'void_rejected', BACK], ['6', 'delivered', 'void_stale', BACK], ['7', 'delivered', 'expired', BACK], ['8', 'delivered', 'void_key_revoked', BACK],
    ['9', 'note_issued', 'expired', 'It ended without effect: nothing moved.']];
  const extraDeals = o => {
    for (const [c, status, state] of cases) {
      const d = dealView(`vd_${c.repeat(16)}`, status, {payment: pay(`vt_${c.repeat(16)}`, state, {fallback_after: FUTURE}), next_actions: status === 'delivered' ? ['complete', 'dispute'] : []});
      if (status === 'delivered') d.completion = null;          // a completion held for the owner and undone (releaseAcceptance)
      o.deals.push(d);
    }
  };
  for (const [c, status, state, want] of [...cases, ['4', 'payment_due', 'expired', STAYS]]) {
    const page = await openConsole(serve({circulation: true, change: extraDeals}), {hash: `#owner/deal/vd_${c.repeat(16)}`});
    const view = page.doc.querySelector('#deal-view'), card = view.querySelector('#transfer-card');
    assert.ok(card, `${status}/${state}: the payment card`);
    const p = card.querySelectorAll('p')[0];
    assert.equal(text(p), want, `${status}, transfer ${state}`);
    if (status === 'delivered') {
      assert.doesNotMatch(text(card), /stays accepted/, `${state}: never "the delivery stays accepted" on a delivered deal`);
      assert.match(text(view), /delivered/i, `${state}: the deal is shown as delivered`);
    }
  }
});

test('the network tab: with circulation off it reads no GET /clearing and shows no Features row or clearing figures; with circulation on it shows the features and the clearing figures (GET /clearing, read once)', async () => {
  const off = await openConsole(serve({circulation: false}), {hash: '#network'});
  const infoOff = text(off.doc.querySelector('#info'));
  assert.match(infoOff, /Network\s*valun-pilot-1/, 'mode off: the network facts are shown');
  assert.ok(off.calls.some(c => c.method === 'GET' && c.path === '/info'), '/info was read');
  assert.ok(!off.calls.some(c => c.path === '/clearing'), 'mode off: no GET /clearing');
  assert.doesNotMatch(infoOff, /Features|circulation\/1|Clearing:|Notes outstanding now/, 'mode off: no features, no clearing figures');
  const on = await openConsole(serve({circulation: true}), {hash: '#network'});
  assert.equal(on.calls.filter(c => c.method === 'GET' && c.path === '/clearing').length, 1, 'mode on: GET /clearing once');
  const infoOn = text(on.doc.querySelector('#info'));
  assert.match(infoOn, /Features\s*bound_notes\/1, circulation\/1\s*Circulating credit is on: a payer may pay with a note it holds \(a payment by transfer\)/);
  assert.match(infoOn, /Clearing: what set-offs and transfers did/);
  assert.match(infoOn, /Notes outstanding now\s*7 PC gross over 3 notes; net floor 3 PC \(what no clearing can remove\)/);
  assert.match(infoOn, /Clearable now\s*2 PC in theory; 2 PC within the engine's limits/);
  assert.match(infoOn, /Applied so far\s*1 set-offs clearing 2 PC \(summed over every edge they decreased; 1 notes closed\); 1 transfers moving 3 PC/);
  assert.match(infoOn, /Last 7 days\s*9 PC issued, 2 PC cleared \(22\.2%\)/);
  assert.match(infoOn, /Set-off proposals\s*1 collecting; last 7 days: 1 applied, 0 superseded, 0 expired, 0 refused, 0 failed/);
  assert.match(infoOn, /Engine\s*running/);
});

test('the clearing figures are read by their unit-neutral names, not the deprecated _PC aliases beside them (fix inbox #72)', async () => {
  // The aliases carry another value here, so the figures show which name the page read.
  const odd = JSON.parse(JSON.stringify(clearing), (k, v) => (k.endsWith('_PC') && typeof v === 'number' ? 4242 : v));
  const page = await openConsole(serve({circulation: true, extra: (m, p) => (m === 'GET' && p === '/clearing' ? {status: 200, body: odd} : undefined)}), {hash: '#network'});
  const figures = text(page.doc.querySelector('#info'));
  assert.match(figures, /Notes outstanding now\s*7 PC gross over 3 notes; net floor 3 PC/);
  assert.match(figures, /Applied so far\s*1 set-offs clearing 2 PC .*1 transfers moving 3 PC/);
  assert.match(figures, /Last 7 days\s*9 PC issued, 2 PC cleared/);
  assert.doesNotMatch(figures, /4,?242/);
  assert.deepEqual(SRC.match(/\.\w+_PC\b/g), null, 'pilot.js reads no _PC name itself (amountOf falls back to one only where the server serves nothing else)');
});

test('an approval of a kind this page does not know offers neither Approve nor Reject (the server decides none: 409 unknown_approval_kind), and says why, even with its terms shown and their hash checked', async () => {
  const page = await openConsole(serve({circulation: true, change: o => { realHash(o); o.approvals[0].kind = 'some_future_kind'; }}));
  const appr = page.doc.querySelector('article.appr[data-kind=some_future_kind]');
  assert.ok(appr, 'shown');
  assert.match(text(appr), /approval of kind some_future_kind, which this page does not know/);
  assert.doesNotMatch(text(appr), /new proposal/);
  assert.equal(button(appr, 'Approve').disabled, true, 'no Approve');
  assert.equal(button(appr, 'Reject').disabled, true, 'no Reject');
  const gate = appr.querySelector('.gate-msg');
  assert.equal(gate.hidden, false);
  assert.equal(text(gate), 'This page does not know this kind of approval, and the server decides only the kinds it knows: nothing can be decided here.');
  // The same approval as the kind the server sent it as: Approve is on (only the kind gates it here).
  const known = await openConsole(serve({circulation: true, change: realHash}));
  assert.equal(button(known.doc.querySelector('article.appr[data-kind=pay_by_transfer]'), 'Approve').disabled, false);
});

test('circulation off (/info lists no circulation/1): the mandate form shows no circulation field, even when the owner view carries credit_policy and the mandate has the circulation fields', async () => {
  const page = await openConsole(serve({circulation: false, change: o => { Object.assign(o.mandate, CIRC); o.credit_policy = {...CIRC}; }}));
  const con = page.doc.querySelector('#owner-console'), form = con.querySelector('#mandate-form');
  assert.ok(form, 'the mandate form rendered');
  for (const sel of ['[name=c_auto_clear]', '[name=anf_mode]', '[name=max_claims_total]', '[name=max_issuer_net_debt]']) assert.equal(form.querySelector(sel), null, `no ${sel}`);
  assert.match(text(form), /When your agent accepts a delivery, the credit note it signs waits for your approval before it goes to the tracker\./, 'the v15 text');
  // With circulation/1 listed the same view has them.
  const on = await openConsole(serve({circulation: true}));
  assert.ok(on.doc.querySelector('#mandate-form [name=c_auto_clear]'), 'mode on: the circulation fields');
});

test('#265: a rollover\'s approval card and deal pages say no note is issued and nothing is added, in the server\'s numbers and the page\'s own', async () => {
  const VD_NEW = 'vd_5555555555555555', VD_OLD = 'vd_6666666666666666', VD_DONE = 'vd_7777777777777777';
  const rolloverTerms = id => ({...terms(id), settlement_mode: 'rollover', supersedes_deal_id: VD_OLD});
  const t = rolloverTerms(VD_NEW), h = termsHash(t);
  const d = dealView(VD_NEW, 'proposed_awaiting_owner');
  Object.assign(d.current, {terms: t, terms_hash: h, state: 'awaiting_owner', offered_at: null});
  Object.assign(d, {agreement: null, acceptance: null, delivery: null, completion: null});
  const check = {checks: [{rule: 'max_issue_outstanding', owed_on_tracker: 3, committed: 0, reserved: 0, this_deal: 0, rollover: true, limit: 2}], mandate_version: 3};
  const approval = {id: 'va_bbbbbbbbbbbb', participant: ME.id, deal_id: VD_NEW, kind: 'propose', version: 1, terms_hash: h, created_at: PAST, state: 'pending',
    subject: {what: 'new_proposal', version: 1, terms: t, terms_hash: h, signer: ME.id, signer_pubkey: ME.pubkey, statement: `valun-pilot/propose/1\n${h}`, signature: SIG('5'), signed_at: PAST,
      mandate_check: check, countered: null},
    mandate_check: check, effect: {held_now: 'held', if_approved: 'approved', if_rejected: 'rejected', deadline: 'by then', checks_on_approve: 'checks'}, deal: d};
  const old = dealView(VD_OLD, 'note_issued');
  Object.assign(old, {settlement_state: 'superseded', superseded_by: VD_DONE, history: [{at: PAST, by: 'valun', event: 'superseded', superseded_by: VD_DONE, amount: 3}]});
  const done = dealView(VD_DONE, 'rolled_over', {history: [{at: PAST, by: ME.id, event: 'delivery_accepted', sha256: H('3'), rollover: true},
    {at: PAST, by: 'valun', event: 'rolled_over', supersedes_deal_id: VD_OLD, amount: 3}]});
  done.current.terms = rolloverTerms(VD_DONE);
  const page = await openConsole(serve({circulation: true, change: o => { o.approvals = [approval]; o.deals.push(d, old, done); }}));
  const card = page.doc.querySelector('article.appr[data-kind=propose]'), words = text(card);
  assert.match(words, /a rollover of deal vd_6666666666666666 at 3 PC: no new note, and your agent keeps owing carol that amount once/);
  assert.match(words, /Payer \(issues no note here; keeps owing the earlier deal's note\)/);
  assert.match(words, /max_issue_outstanding \(a rollover adds no debt, so it refuses nothing\)/);
  assert.equal(card.querySelector('ul.checks li').getAttribute('class'), 'good', 'over the limit, and still not refused');
  // The page's own computation below the server's numbers says the same, never that a note is issued or debt added.
  assert.match(words, /no note is issued in this deal; may_issue_credit is on/);
  assert.match(words, /max_issue_outstanding 50 PC: unchanged by this deal/);
  assert.doesNotMatch(words, /your agent's own note once|issues the note, owes it|a note from the payer when it accepts|you issue the note|PC with this deal/);
  assert.match(text(page.doc.querySelector('#approvals')), /A rollover is the exception: it adds no debt/);
  for (const [id, wants] of [[VD_OLD, [/Its terms were superseded by deal vd_7777777777777777/, /Superseded by deal vd_7777777777777777 \(a rollover\)/]],
    [VD_DONE, [/Rolled over: this deal replaced deal vd_6666666666666666's terms/, /a rollover signs no note/, /you issue no new note; you keep owing the earlier deal/, /rolled over: replaced an earlier deal, no new note/]]]) {
    globalThis.location.hash = `#owner/deal/${id}`; page.hashchange(); await settle();
    const shown = text(page.doc.querySelector('#deal-view'));
    for (const w of wants) assert.match(shown, w);
    assert.doesNotMatch(shown, /the payer signed the note/);
  }
});

test('a guarantee offer held for the owner (fix inbox #18, approval kind guarantee_offer, no deal) shows its exact terms; Approve is on only while they hash to the terms hash; approving says it is offered', async () => {
  const t = {protocol: 'valun-guarantee/1', network: 'valun-pilot-1', tracker_nft_id: H('d'), denomination: `token:${H('e')}`, guarantee_id: 'vg_aaaaaaaaaaaaaaaa', nonce: H('1').slice(0, 32),
    backer: {id: ME.id, pubkey: ME.pubkey}, issuer: {id: PAYEE.id, pubkey: PAYEE.pubkey}, creditor: {id: ISS.id, pubkey: ISS.pubkey}, cap: {amount: 5, unit: 'PC'},
    covers: 'issuer_debt_to_creditor', due_at: FUTURE, expires_at: FUTURE, honor_within_hours: 24, offer_expires_at: FUTURE, note: 'backs carol for sandbox-exact'};
  const ga = h => ({id: 'va_bbbbbbbbbbbb', participant: ME.id, deal_id: null, guarantee_id: t.guarantee_id, kind: 'guarantee_offer', version: 1, terms_hash: h, created_at: PAST, state: 'pending',
    subject: {terms: t, terms_hash: h, mandate_check: {checks: [], mandate_version: 3}, issuer: PAYEE.id, creditor: ISS.id}, mandate_check: {checks: [], mandate_version: 3},
    effect: 'approving offers sandbox-exact this guarantee', deal: null,
    guarantee: {guarantee_id: t.guarantee_id, state: 'awaiting_owner', covers: 'What the issuer owes the creditor on the tracker when the creditor calls', offer: {signature: SIG('c')},
      creditor: {id: ISS.id, handle: ISS.handle}, offer_expires_at: FUTURE}});
  let posted = null;
  const routes = serve({circulation: true, change: o => { o.approvals = [ga(termsHash(t))]; }, extra: (m, p, b) => {
    if (m === 'POST' && p === '/owner/approvals/va_bbbbbbbbbbbb') { posted = b; Object.assign(routes.owner.approvals[0], {state: 'approved'}); return {status: 200, body: {approval: {...routes.owner.approvals[0]}, guarantee: {...routes.owner.approvals[0].guarantee, state: 'offered'}}}; }
  }});
  const page = await openConsole(routes);
  const appr = page.doc.querySelector('article.appr[data-kind=guarantee_offer]');
  assert.ok(appr, 'the pending guarantee approval is shown, with no deal');
  assert.match(text(appr), /guarantee offer/);
  assert.match(text(appr), /Guarantee what carol owes sandbox-exact/);
  assert.match(text(appr), /up to 5 PC/);
  assert.match(text(appr), /backs carol for sandbox-exact/);
  assert.match(text(appr), /valun-pilot\/guarantee-offer\/1/, 'the statement the agent signed');
  assert.doesNotMatch(text(appr), /new proposal/);
  assert.equal(button(appr, 'Approve').disabled, false);
  button(appr, 'Approve').click();
  await settle();
  assert.deepEqual(posted, {decision: 'approve', note: ''});
  assert.match(text(page.doc.querySelector('#owner-console')), /Guarantee vg_aaaaaaaaaaaaaaaa is offered to sandbox-exact/);
  // After an approval the agent learns of it only when it next checks.
  assert.match(text(page.doc.querySelector('#approvals .flash')), /^Approved \(va_bbbbbbbbbbbb\)\. Guarantee vg_aaaaaaaaaaaaaaaa is offered to sandbox-exact, who can accept or decline it until .*\. Tell your agent: it carries on when it next checks\.$/);
  // Terms that do not hash to the terms hash: Approve stays off.
  const bad = await openConsole(serve({circulation: true, change: o => { o.approvals = [ga(H('7'))]; }}));
  assert.equal(button(bad.doc.querySelector('article.appr[data-kind=guarantee_offer]'), 'Approve').disabled, true);
});

// ---------------------------------------------------------------------------------------------------------------
// Fix inbox #72: the same views on the testnet (GET /info: unit nanoERG, its tracker on Ergo testnet). Every amount is in
// nanoERG with its tERG, and what becomes of a credit note is the testnet's: it stays outstanding until its creditor
// redeems it on Ergo testnet. Nothing says PC, pilot, "no chain" or "nothing is redeemed". (The page's own text, and
// the console on a real testnet server: test/console-testnet.test.mjs.)
const TESTNET_INFO = {network: 'valun-testnet-1', protocol: 'valun-deal/1', unit: 'nanoERG', denomination: 'erg', tracker_nft_id: H('d'), tracker_on_chain: true, experimental: true,
  chain: {name: 'ergo-testnet', on_chain: true, tracker_nft_id: H('d'), explorer: 'https://testnet.ergoplatform.com'}, description: 'Valun testnet network: amounts are nanoERG on Ergo TESTNET.',
  statements: info(true).statements, participants: 3, features: ['bound_notes/1', 'circulation/1', 'guarantees/1'], novation: info(true).novation,
  circulation_statements: info(true).circulation_statements};
// A fixture of the pilot's as the testnet serves it: every unit nanoERG, every network valun-testnet-1.
const asTestnet = v => (Array.isArray(v) ? v.map(asTestnet) : v && typeof v === 'object'
  ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'unit' && x === 'PC' ? 'nanoERG' : k === 'network' && x === 'valun-pilot-1' ? 'valun-testnet-1' : asTestnet(x)])) : v);
// A deal whose credit note (carol's, to this participant) the tracker recorded, as the testnet's server serves it
// (lib/pilot/core.mjs submitNote and liveNote); `redeemed`: its creditor redeemed all of it on Ergo testnet.
function issuedDeal(id, {redeemed = false} = {}) {
  const d = dealView(id, 'note_issued', {role: 'payee'});
  d.credit_note = {state: 'recorded', amount: 3, prior_total: 0, issuer_pubkey: PAYEE.pubkey, recipient_pubkey: ME.pubkey, outstanding: !redeemed, settled: redeemed,
    ...(redeemed ? {settled_how: "redeemed on Ergo testnet against the issuer's reserve", redeemed: 3} : {}), tracker_status: 200, recorded_at: PAST, confirmation: 'confirmed',
    note: {total: 3, timestamp: T, signature: SIG('8'), message_hex: 'ab'.repeat(80)}, verified_by_valun: true, pair_changes_since: [],
    tracker_note: {amount_collected: 3, amount_redeemed: redeemed ? 3 : 0, timestamp: T, signature: SIG('8'), confirmation: 'confirmed'},
    proof: {key: H('a'), value: 'x', proof: 'ab'.repeat(40), tracker_state_digest: H('b')}};
  d.history = [{at: PAST, by: 'basis-tracker', event: 'credit_note_recorded', amount: 3, cumulative_total: 3, confirmation: 'confirmed'}];
  return d;
}

test('the testnet (fix inbox #72): every amount in nanoERG with its tERG; a credit note stays outstanding until its creditor redeems it on Ergo testnet; nothing says PC, pilot, no chain or "nothing is redeemed"', async () => {
  const VD_ISSUED = 'vd_6666666666666666', VD_REDEEMED = 'vd_7777777777777777';
  const pilotRoutes = serve({circulation: true, change: o => {
    const issued = issuedDeal(VD_ISSUED);
    delete issued.labels.settlement;           // the page's own words, when the server gives none
    o.deals.push(issued, issuedDeal(VD_REDEEMED, {redeemed: true}));
    // The testnet server's own words and fields (lib/pilot/core.mjs position): settled sums set-offs and redemptions.
    Object.assign(o.position, {settled: 4, settled_how: 'by set-off and by redemption on Ergo testnet', redeemed_claims: 2, redeemed_debts: 1,
      meaning: 'claims and debts are outstanding obligations ... settled counts both: cleared_by_setoff, redeemed_claims and redeemed_debts.'});
  }});
  const routes = (m, p, b) => (m === 'GET' && p === '/info' ? {status: 200, body: TESTNET_INFO} : (r => r && {...r, body: asTestnet(r.body)})(pilotRoutes(m, p, b)));
  const BAD = /\bPC\b|\bpilot\b|no blockchain|no chain|any chain|no reserve|not redeemable|local_only|simulated|nothing is redeemed/i;
  // What the page says (its text, its tooltips and its title), sentence by sentence, without the protocol's own
  // statement names (valun-pilot/propose/1, ...) and the API's paths.
  const said = page => [text(page.doc.body), ...page.doc.body.all('*').map(e => e.getAttribute('title')).filter(Boolean), page.doc.title].join('\n')
    .replace(/valun-pilot\/[a-z-]+\/\d/g, '').replace(/\/pilot\/v1\b/g, '').split(/\n|(?<=[.:;])\s+/);
  const page = await openConsole(routes);
  const con = page.doc.querySelector('#owner-console');
  assert.equal(page.doc.title, '(2) Valun owner console');
  assert.match(text(con), /Spendable2 nanoERG \(0\.000000002 tERG\)of the notes you hold, now/);
  assert.match(text(con), /Cleared1 nanoERG \(0\.000000001 tERG\)by set-off(?!;)/);
  // Cleared by set-off and redeemed on Ergo testnet as two rows, never one "settled" sum, and the page's own words for
  // what the figures are, not the server's notes on its fields.
  const position = con.querySelectorAll('.card').find(c => /^Position/.test(text(c.querySelector('h2'))));
  assert.match(text(position), /Cleared by set-off1 nanoERG \(0\.000000001 tERG\) of the notes you issued cleared in loops, and as much of the notes you hold \(each set-off is committed by the next tracker box on Ergo testnet, and is not final\)/);
  assert.equal(position.querySelectorAll('a').find(a => text(a) === 'not final')?.getAttribute('href'), '/trust#netting');
  assert.match(text(position), /Redeemed on Ergo testnet2 nanoERG \(0\.000000002 tERG\) of the notes you hold, which you redeemed; 1 nanoERG \(0\.000000001 tERG\) of the notes you issued, redeemed from your reserve/);
  assert.match(text(position), /These are outstanding notes, as the tracker records them: one running total per pair\. A payment by transfer can move a claim to another holder, and a set-off lowers every note in a loop by the same amount\. A claim is paid only when its holder redeems it on Ergo testnet against a tERG reserve locked under the key that signed it, if one was posted\./);
  assert.doesNotMatch(text(position), /settled/i, 'no "settled" in the position card');
  // The testnet's default acceptance, where the console shows "Accept notes from".
  assert.match(text(con.querySelector('#mandate-form')), /Whose notes you may be paid with by transfer\. Your counterparties list does not imply it: ticking none accepts no transfer\. On the testnet a new self-serve agent accepts any issuer's notes as payment by transfer, up to 0\.04 tERG per issuer\. Its client signs that acceptance by itself in every approval mode, and the issuer's client signs the issuer's consent the same way\. You can narrow whose notes your agent accepts here, with “only those ticked here”\./);
  assert.match(text(con.querySelector('#clearing-card')), /What you owe changes by-1 nanoERG \(-0\.000000001 tERG\)/, "a consent's summary (only its _PC name is served there)");
  assert.match(text(con.querySelector('#mandate-form')), /Largest note per deal \(as payer\), nanoERG/);
  assert.deepEqual(said(page).filter(l => BAD.test(l)), [], 'the owner console');
  const views = {};
  for (const id of [VD_ISSUED, VD_REDEEMED, VD_PAID, VD_DUE, VD_UNKNOWN, VD_HELD]) {
    page.store.set('valun-pilot-owner-token', 'vpo_test-owner-token');
    globalThis.location.hash = `#owner/deal/${id}`; page.hashchange(); await settle();
    views[id] = text(page.doc.querySelector('#deal-view'));
    assert.ok(page.doc.querySelector('#history-card'), `${id}: the deal view`);
    assert.deepEqual(said(page).filter(l => BAD.test(l)), [], `${id}: nothing says PC or pilot`);
  }
  const issued = views[VD_ISSUED];
  assert.match(issued, /Note issued, not settled: carol owes olivia \(you\) 3 nanoERG \(0\.000000003 tERG\) under this deal\. The payer-signed note is held by the network's Basis tracker, which anchors its state on Ergo testnet\. It is a promise to pay that stays outstanding: its holder can redeem it on Ergo testnet against a tERG reserve locked under the key that signed it, if one was posted\./);
  assert.match(issued, /Not settled until redeemed: issuing a note creates a promise to pay that stays outstanding\./);
  assert.match(issued, /Settledno: not redeemed yet/);
  assert.match(issued, /The tracker anchors its state on Ergo testnet: GET \/pilot\/v1\/chain shows the digest its tracker box commits now\./);
  assert.match(issued, /Nothing further happens to this deal: the note stays outstanding until its holder redeems it on Ergo testnet \(against a tERG reserve locked under the key that signed it, if one was posted\)\. With circulating credit the claim can also move to another holder or be cleared by set-off\./);
  const redeemed = views[VD_REDEEMED];
  assert.match(redeemed, /Note issued and settled: carol owed olivia \(you\) 3 nanoERG \(0\.000000003 tERG\) under this deal, redeemed on Ergo testnet against the issuer's reserve\./);
  assert.match(redeemed, /Settledyes: redeemed on Ergo testnet against the issuer's reserve/);
  assert.match(redeemed, /Nothing further happens to this deal: its note is settled\./);
  assert.match(views[VD_PAID], /Paid by transfer, not settled: sandbox-exact now owes carol 3 nanoERG \(0\.000000003 tERG\) that it owed olivia \(you\) before; olivia \(you\) issued no note for this deal\. It stays outstanding; it may later move again or be cleared by set-off, and its holder can redeem it on Ergo testnet/);
  assert.match(views[VD_PAID], /the note stays outstanding with its new holder, who can redeem it on Ergo testnet against a tERG reserve locked under the key that signed it, if one was posted\./);
});

// The review's finding on min_payer_coverage_pct: the server counts the payer's reserve, its claims at what stands
// behind them (an IOU with nothing behind it counts 0) and the guarantees of its debt to you, and a payer the owner
// lists under accept_notes_from is covered (lib/pilot/core.mjs checkMandate, lib/pilot/grounding.mjs). The approval's
// check says so, with the server's figures, not "the payer's claims on the tracker cover".
test('an acceptance waiting for its owner: the payer coverage check says what the server counted (reserve, claims at what stands behind them, guarantees), not the claims at face value', async () => {
  const VD = 'vd_8888888888888888', VA = 'va_cccccccccccc';
  const withAcceptance = (o, check) => {
    const d = dealView(VD, 'open', {role: 'payee'});               // carol offers olivia a job: carol would owe her
    Object.assign(d.current, {by: PAYEE.id});
    o.deals.push(d);
    o.mandate.min_payer_coverage_pct = 50;
    const th = termsHash(d.current.terms);
    o.approvals = [{id: VA, participant: ME.id, deal_id: VD, kind: 'accept', version: 1, terms_hash: th, created_at: PAST, state: 'pending',
      subject: {terms: d.current.terms, terms_hash: th, offered_by: PAYEE.id, offer_signature: SIG('1'), signer_pubkey: ME.pubkey, statement: `valun-pilot/accept/1\n${th}`, signature: SIG('2')},
      mandate_check: {mandate_version: 3, checks: [check]}, effect: {if_approved: 'The deal is agreed.', if_rejected: 'Nothing is agreed.'}, deal: d}];
  };
  const base = {rule: 'min_payer_coverage_pct', payer_claims_on_tracker: 5, payer_owes_on_tracker: 4, payer_committed: 0, this_deal: 3, limit: 50};
  const page = await openConsole(serve({circulation: true, change: o => withAcceptance(o, {...base, payer_claims_grounded: 2, payer_reserve: 1, backing_for_you: 1, coverage_pct: 57})}));
  const appr = page.doc.querySelector(`article.appr[data-approval=${VA}]`);
  assert.ok(appr, 'the acceptance waiting for its owner');
  assert.match(text(appr), /min_payer_coverage_pct: the payer's reserve \(1 PC\), claims on the tracker \(5 PC, of which 2 PC count\) and guarantees of what it owes you \(1 PC still callable\) cover 57% of what it would owe \(on the tracker 4 PC \+ agreed 0 PC \+ this deal 3 PC\); your minimum is 50%/);
  assert.match(text(appr), /min_payer_coverage_pct 50%: the server checks that what stands behind carol \(its reserve, its claims as far as what stands behind them, and the guarantees of what it owes you\) covers at least that share of what it would owe/);
  assert.doesNotMatch(text(appr), /the payer's claims on the tracker \d+ PC cover/);
  // A payer the owner trusts is covered; its claims counted in full show no "of which".
  const trusted = await openConsole(serve({circulation: true, change: o => withAcceptance(o, {...base, payer_claims_grounded: 5, payer_trusted_by_owner: true, coverage_pct: 125})}));
  assert.match(text(trusted.doc.querySelector(`article.appr[data-approval=${VA}]`)),
    /min_payer_coverage_pct: the payer's claims on the tracker \(5 PC\) cover 125% of what it would owe \(on the tracker 4 PC \+ agreed 0 PC \+ this deal 3 PC\); you list it under Accept notes from, so it counts as covered; your minimum is 50%/);
  // What backers already paid counts too (guarantees.mjs backingFor: cover = paid + still callable, at most the debt): the
  // line names both parts, and the guarantees' part once nothing more can be called (the redesign, round 2).
  const paid = await openConsole(serve({circulation: true, change: o => withAcceptance(o, {...base, backing_for_you: 1, already_paid_by_backers: 2, coverage_pct: 114})}));
  assert.match(text(paid.doc.querySelector(`article.appr[data-approval=${VA}]`)),
    /min_payer_coverage_pct: the payer's claims on the tracker \(5 PC\) and guarantees of what it owes you \(1 PC still callable, 2 PC already paid by backers\) cover 114% of what it would owe/);
  const spent = await openConsole(serve({circulation: true, change: o => withAcceptance(o, {...base, backing_for_you: 0, already_paid_by_backers: 2, coverage_pct: 100})}));
  assert.match(text(spent.doc.querySelector(`article.appr[data-approval=${VA}]`)),
    /min_payer_coverage_pct: the payer's claims on the tracker \(5 PC\) and guarantees of what it owes you \(2 PC already paid by backers\) cover 100% of what it would owe/);
});
