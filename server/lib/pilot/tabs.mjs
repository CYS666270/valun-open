// Bilateral statements and payee-signed acknowledgments (#94, Phase 1).
// No operation in this module writes to Basis. Its /notes/setoff needs balanced,
// signed decreases; a receipt is not a tracker novation or redemption.
import {PilotError, canonical, sha256, NETWORK} from './core.mjs';
import {edgeKey} from './journal.mjs';

export const TAB_PROTOCOL = 'valun-tab-statement/1';
export const TAB_RECEIPT_PROTOCOL = 'valun-tab-receipt/1';
export const TAB_RAILS = Object.freeze(['lightning-regtest', 'lightning-signet', 'ergo-testnet', 'testnet-ack']);
export const tabReceiptStatement = hash => `valun-pilot/tab-receipt/1\n${hash}`;
export const TAB_MEANING = 'A tab receipt is the creditor\'s signed acknowledgment of satisfaction outside Valun. '
  + 'preimage_verified proves only sha256(preimage) == payment_hash, not the rail, invoice description_hash, amount, or payment finality. '
  + 'Recording it does not change any Basis note total, redeemed amount, or tracker residual. The tracker claim remains until retired on tracker.';
export const TAB_INFO = Object.freeze({protocol: TAB_PROTOCOL, receipt_protocol: TAB_RECEIPT_PROTOCOL,
  rails: TAB_RAILS, receipt_statement: 'valun-pilot/tab-receipt/1\n${receipt_hash}', tracker_mutation: false});
const HEX = /^[0-9a-f]{64}$/;
const hex64 = v => typeof v === 'string' && HEX.test(v);
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0;
const party = p => ({id: p.id, handle: p.handle, pubkey: p.pubkey ?? null});
const obj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
function jsonValue(v, depth = 0) {
  if (depth > 64) return false;
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return true;
  if (typeof v === 'number') return Number.isFinite(v);
  if (Array.isArray(v)) return v.every(x => jsonValue(x, depth + 1));
  return obj(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v)) && Object.values(v).every(x => jsonValue(x, depth + 1));
}
const iso = t => new Date(t).toISOString();
const validTime = v => typeof v === 'string' && Number.isFinite(Date.parse(v)) && iso(Date.parse(v)) === v;
const fail = (code, message, status = 400) => { throw new PilotError(code, message, status); };
function whole(n) {
  if (!Number.isSafeInteger(n) || n < 0) fail('tab_amount_unavailable', 'tab amounts must be exact non-negative safe integers', 503);
  return n;
}
const sum = values => values.reduce((a, n) => whole(a + whole(n)), 0);
function counterparty(pilot, me, withId) {
  if (typeof withId !== 'string' || !withId.trim()) fail('invalid_field', 'with: a counterparty id or handle is required');
  const p = Object.values(pilot.s.participants).find(p => p.id === withId || p.handle === withId.trim().toLowerCase());
  if (!p) fail('not_found', 'unknown tab counterparty', 404);
  if (p.id === me.id) fail('invalid_field', 'a bilateral tab needs two different participants');
  return p;
}
const between = (r, a, b) => (r.issuer_id === a && r.creditor_id === b) || (r.issuer_id === b && r.creditor_id === a);
const receiptsBetween = (pilot, a, b) => pilot.s.tab_receipts.filter(r => between(r.receipt, a, b));
const reductions = (pilot, key) => {
  const e = pilot.s.edges[key];
  return sum([e?.setoff_PC ?? 0, e?.transferred_out_PC ?? 0]);
};
const increases = (pilot, key) => sum([pilot.s.edges[key]?.issued_PC ?? 0, pilot.s.edges[key]?.transferred_in_PC ?? 0]);

function retirement(pilot) {
  return {
    bilateral_discharge: 'QUEUE 350: agree a reverse work deal with settlement_mode="bilateral_discharge" and supersedes_deal_id naming the held original note. Accept the delivered work, issue the reverse note, then both parties sign the proposed set-off. Equal opposite unheld claims can reach zero.',
    setoff: 'Both parties sign equal decreases on existing opposite claims (or every member signs a balanced cycle). The Basis driver uses POST /notes/setoff; there is no unilateral reduction endpoint. A residual alone has no opposite claim to set off.',
    redemption: pilot.chain?.on_chain ? 'The creditor may use the existing Ergo testnet redemption flow against the issuer\'s funded testnet reserve, subject to holds and the redemption floor.' : 'Redemption requires an on-chain Ergo testnet tracker and an eligible funded reserve.',
    receipt: 'An external receipt alone triggers none of these operations. Do not invent a reverse obligation or represent an external payment as delivered work.',
  };
}

// Called under the pilot lock, from both the view and the write's final recheck.
async function snapshot(pilot, me, other, asOf) {
  const ledger = await pilot.ledger();
  const rows = ledger.filter(r => (r.issuer === me.id && r.recipient === other.id) || (r.issuer === other.id && r.recipient === me.id));
  for (const r of rows) { whole(r.total); whole(r.redeemed); whole(r.outstanding); }
  rows.sort((a, b) => cmp(edgeKey(a.issuer_pubkey, a.recipient_pubkey), edgeKey(b.issuer_pubkey, b.recipient_pubkey)));
  const [a, b] = [me, other].sort((a, b) => cmp(a.id, b.id));
  const gross = id => sum(rows.filter(r => r.issuer === id).map(r => r.outstanding));
  const ab = gross(a.id), ba = gross(b.id), raw = Math.abs(ab - ba);
  const issuer = ab > ba ? a : ba > ab ? b : null, creditor = issuer ? issuer.id === a.id ? b : a : null;
  const statement = {protocol: TAB_PROTOCOL, network: NETWORK, tracker_nft_id: pilot.basis.nft, denomination: pilot.basis.denomination,
    as_of: asOf, party_a: party(a), party_b: party(b), gross_a_to_b: ab, gross_b_to_a: ba,
    residual: {issuer_id: issuer?.id ?? null, issuer_pubkey: issuer?.pubkey ?? null,
      creditor_id: creditor?.id ?? null, creditor_pubkey: creditor?.pubkey ?? null, amount: raw}};
  const heldByEdge = new Map([...pilot.heldForBackersByEdge(a.id, b.id, ledger), ...pilot.heldForBackersByEdge(b.id, a.id, ledger)]);
  const saved = receiptsBetween(pilot, a.id, b.id);
  const receiptedByYou = sum(saved.filter(r => r.receipt.issuer_id === me.id).map(r => r.receipt.amount));
  const receiptedToYou = sum(saved.filter(r => r.receipt.issuer_id === other.id).map(r => r.receipt.amount));
  const receipted = issuer ? issuer.id === me.id ? receiptedByYou : receiptedToYou : 0;
  const rowMap = new Map(rows.map(r => [edgeKey(r.issuer_pubkey, r.recipient_pubkey), r]));
  // Opposite debt can overtake the unreceipted balance without reducing any
  // receipted edge. Deducting only the current raw issuer's receipts would then
  // hide a reversed claim or discard receipts entirely. Keep both directions
  // visible and require reconciliation before acknowledging another payment.
  const directionalReconciliation = receipted > raw
    || (receiptedByYou > 0 && issuer?.id !== me.id)
    || (receiptedToYou > 0 && issuer?.id !== other.id);
  // A later reduction does not establish which acknowledgment it retired. Keep
  // signed history intact, and never deduct an old receipt from newly issued debt
  // after an ambiguous reduction/reissue. Phase 1 has no receipt-retirement linkage.
  const reconciliation = directionalReconciliation || saved.some(r => r.allocations.some(x => {
    const live = rowMap.get(x.edge);
    return !live || live.total < x.total || live.redeemed !== x.redeemed || live.timestamp < x.timestamp
      || reductions(pilot, x.edge) !== x.reductions
      || (live.timestamp !== x.timestamp && (live.total <= x.total
        || increases(pilot, x.edge) - x.increases !== live.total - x.total
        || pilot.s.edges[x.edge]?.last?.timestamp !== live.timestamp));
  }));
  const receiptedByEdge = new Map();
  for (const r of saved) for (const x of r.allocations) receiptedByEdge.set(x.edge, sum([receiptedByEdge.get(x.edge) ?? 0, x.amount]));
  const held = issuer ? whole(pilot.heldForBackers(issuer.id, creditor.id)) : 0;
  const unreceipted = reconciliation && raw > 0 ? null : Math.max(0, raw - receipted);
  const capacity = issuer ? sum(rows.filter(r => r.issuer === issuer.id).map(r => Math.max(0, r.outstanding
    - (heldByEdge.get(edgeKey(r.issuer_pubkey, r.recipient_pubkey)) ?? 0) - (receiptedByEdge.get(edgeKey(r.issuer_pubkey, r.recipient_pubkey)) ?? 0)))) : 0;
  const available = reconciliation ? 0 : Math.min(capacity, Math.max(0, raw - held - receipted));
  const heldRows = rows.map(r => ({issuer: r.issuer, creditor: r.recipient, issuer_pubkey: r.issuer_pubkey, creditor_pubkey: r.recipient_pubkey,
    amount: heldByEdge.get(edgeKey(r.issuer_pubkey, r.recipient_pubkey)) ?? 0})).filter(r => r.amount > 0);
  const completed = Object.values(pilot.s.deals).filter(d => ['note_issued', 'paid_by_transfer', 'rolled_over'].includes(d.status)
    && ((d.payer === me.id && d.payee === other.id) || (d.payer === other.id && d.payee === me.id)))
    .map(d => ({id: d.id, payer_id: d.payer, payee_id: d.payee, status: d.status, amount: d.agreement?.terms.price.amount ?? 0,
      title: d.agreement?.terms.service?.title ?? null})).sort((a, b) => cmp(a.id, b.id));
  const dealDirection = payer => { const deals = completed.filter(d => d.payer_id === payer); return {count: deals.length, amount: sum(deals.map(d => d.amount)), deals}; };
  const loops = Object.values(pilot.s.setoffs).filter(o => o.state === 'applied' && o.members.includes(a.id) && o.members.includes(b.id))
    .map(o => ({id: o.id, amount: o.amount ?? sum((o.cycles ?? []).map(c => c.amount)), applied_at: o.applied_at}))
    .sort((a, b) => cmp(a.applied_at, b.applied_at) || cmp(a.id, b.id));
  const view = {me: party(me), counterparty: party(other), gross_owed_by_you: gross(me.id), gross_owed_to_you: gross(other.id),
    netted_loops: loops, deals_between: {count: completed.length, by_you: dealDirection(me.id), to_you: dealDirection(other.id)},
    held_for_backers: {owed_by_you: sum(heldRows.filter(r => r.issuer === me.id).map(r => r.amount)),
      owed_to_you: sum(heldRows.filter(r => r.issuer === other.id).map(r => r.amount)), edges: heldRows},
    settleable_residual: {direction: !issuer ? 'even' : issuer.id === me.id ? 'you_owe' : 'they_owe',
      issuer: issuer ? party(issuer) : null, creditor: creditor ? party(creditor) : null, amount: available},
    tracker_residual: raw, receipted_off_tracker: receipted, unreceipted_residual: unreceipted,
    receipts_by_direction: {owed_by_you: receiptedByYou, owed_to_you: receiptedToYou},
    receipt_reconciliation_required: reconciliation, tracker_mutated: false, meaning: TAB_MEANING,
    ...(raw > 0 ? {how_to_retire_on_tracker: retirement(pilot)} : {}), statement, statement_hash: sha256(canonical(statement))};
  return {view, rows, heldByEdge, receiptedByEdge};
}

export function tabStatement(pilot, me, withId) {
  return pilot.serial(async () => (await snapshot(pilot, me, counterparty(pilot, me, withId), iso(pilot.now()))).view);
}
export function tabReceipts(pilot, me, withId) {
  const other = counterparty(pilot, me, withId);
  return {me: party(me), counterparty: party(other), receipts: structuredClone(receiptsBetween(pilot, me.id, other.id)), meaning: TAB_MEANING};
}

export function recordTabReceipt(pilot, me, body) {
  // Copy before awaiting: direct callers cannot mutate the signed payload midway.
  body = structuredClone(body);
  return pilot.serial(async () => {
    pilot.assertTrackerWritable();
    const {statement, receipt: r, signature} = body ?? {};
    if (!obj(r)) fail('invalid_field', 'receipt: valun-tab-receipt/1 object required');
    if (r.rail === 'bitcoin-mainnet' || r.rail === 'lightning-mainnet') fail('mainnet_rail_disabled', 'mainnet tab receipts are disabled');
    const fields = ['protocol', 'statement_hash', 'issuer_id', 'creditor_id', 'amount', 'rail', 'proof', 'timestamp'];
    if (Object.keys(r).length !== fields.length || fields.some(k => !Object.hasOwn(r, k)) || r.protocol !== TAB_RECEIPT_PROTOCOL
      || !hex64(r.statement_hash) || !TAB_RAILS.includes(r.rail) || !obj(r.proof) || !jsonValue(r.proof)
      || !Number.isSafeInteger(r.amount) || r.amount < 1 || !validTime(r.timestamp) || Date.parse(r.timestamp) > pilot.now())
      fail('invalid_field', 'receipt requires its exact protocol, hash, party ids, positive integer amount, allowed test rail, proof object and UTC timestamp');
    if (me.id !== r.issuer_id && me.id !== r.creditor_id) fail('forbidden', 'only the issuer or creditor may submit this receipt', 403);
    const issuer = pilot.participant(r.issuer_id), creditor = pilot.participant(r.creditor_id);
    if (issuer.id === creditor.id) fail('invalid_field', 'receipt parties must differ');
    if (creditor.status !== 'active' || !creditor.pubkey) fail('key_changed', 'the creditor needs a current enrolled key', 409);
    if (!obj(statement) || !jsonValue(statement) || !validTime(statement.as_of) || Date.parse(statement.as_of) > Date.parse(r.timestamp)
      || sha256(canonical(statement)) !== r.statement_hash) fail('invalid_statement', 'include the exact canonical statement whose hash the creditor signed');
    const receiptHash = sha256(canonical(r));
    const paymentHash = r.proof.payment_hash;
    if (pilot.s.tab_receipts.some(x => x.receipt_hash === receiptHash)) fail('receipt_replayed', 'this receipt is already recorded', 409);
    let preimageVerified = false;
    if (Object.hasOwn(r.proof, 'payment_hash') || Object.hasOwn(r.proof, 'preimage')) {
      if (!hex64(paymentHash) || !hex64(r.proof.preimage)) fail('invalid_proof', 'payment_hash and preimage must both be 64 lowercase hex characters');
      if (sha256(Buffer.from(r.proof.preimage, 'hex')) !== paymentHash) fail('invalid_preimage', 'sha256(preimage) does not match payment_hash');
      preimageVerified = true;
      if (pilot.s.tab_receipts.some(x => x.receipt.proof.payment_hash === paymentHash)) fail('payment_replayed', 'this payment hash is already recorded', 409);
    }
    const creditorKey = creditor.pubkey;
    await pilot.verifySig(creditor, tabReceiptStatement(receiptHash), signature, 'tab receipt');
    if (creditor.pubkey !== creditorKey || creditor.status !== 'active') fail('key_changed', 'the creditor key changed while verifying', 409);
    const other = counterparty(pilot, me, me.id === issuer.id ? creditor.id : issuer.id);
    const state = await snapshot(pilot, me, other, statement.as_of), v = state.view;
    if (canonical(v.statement) !== canonical(statement)) fail('stale_statement', 'the tab or enrolled keys changed; fetch a new statement', 409);
    if (v.receipt_reconciliation_required) fail('receipt_reconciliation_required', 'tracker changes need reconciliation with earlier receipts before recording another', 409);
    if (v.statement.residual.issuer_id !== issuer.id || v.statement.residual.creditor_id !== creditor.id)
      fail('wrong_creditor', 'only the creditor of the tracker residual can acknowledge it', 403);
    if (r.amount > v.settleable_residual.amount) fail('exceeds_settleable_residual', 'amount exceeds the unheld, unreceipted residual');
    let left = r.amount;
    const allocations = [];
    for (const row of state.rows.filter(x => x.issuer === issuer.id)) {
      const edge = edgeKey(row.issuer_pubkey, row.recipient_pubkey);
      const amount = Math.min(left, Math.max(0, row.outstanding - (state.heldByEdge.get(edge) ?? 0) - (state.receiptedByEdge.get(edge) ?? 0)));
      if (amount > 0) allocations.push({edge, amount, total: row.total, redeemed: row.redeemed, timestamp: row.timestamp,
        reductions: reductions(pilot, edge), increases: increases(pilot, edge)});
      left -= amount;
      if (!left) break;
    }
    const record = {id: `vtr_${receiptHash}`, receipt: r, receipt_hash: receiptHash, statement, signature,
      creditor_pubkey: creditorKey, preimage_verified: preimageVerified, recorded_at: iso(pilot.now()), submitted_by: me.id, allocations};
    pilot.s.tab_receipts.push(record);
    try { pilot.save(); } catch (e) { pilot.s.tab_receipts.pop(); throw e; }
    return {receipt: structuredClone(record), tracker_mutated: false, meaning: TAB_MEANING, tracker_residual: v.tracker_residual,
      receipted_off_tracker: v.receipted_off_tracker + r.amount, unreceipted_residual: v.unreceipted_residual - r.amount,
      how_to_retire_on_tracker: v.how_to_retire_on_tracker};
  });
}
