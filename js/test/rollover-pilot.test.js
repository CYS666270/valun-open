// Fix inbox #265 (M-109) against the real server: the server's own pilot code (a valun-app checkout with
// lib/pilot/rollover.mjs; $VALUN_PILOT_DIR, else ../valun-app beside this repository or this worktree's folder, else
// server/ once it has #265) over an in-memory tracker that verifies the clients' real Schnorr signatures
// (scripts/rollover_pilot_harness.mjs). Muse QUEUE 300 through the JavaScript agent tools, as
// python/tests/test_rollover_pilot.py runs it through the Python ones (reserves-pilot.test.js: the Ergo reserve views,
// on valun-testnet-1). Skipped without such a checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import {Client, MemoryStore, ValunAgent, ValunError, basis, bytesToHex, statements} from '../src/index.js';
import {serverDir, startPilot} from '../../scripts/rollover_pilot_harness.mjs';
import {testKey} from './helpers.js';

const PRICE = 250;
const skip = serverDir() && Number(process.versions.node.split('.')[0]) >= 20 ? false
  : 'needs Node 20+ and a server checkout with #265 (set VALUN_PILOT_DIR)';

/** A server for I (issuer), H (holder) and G (backer), each with its own key, and D1: I owes H 250, guaranteed by G. */
async function queue300(t) {
  const handles = ['js-issuer', 'js-holder', 'js-backer'];
  const keys = Object.fromEntries(handles.map(h => [h, testKey(`test/rollover-pilot-js/${h}`)]));
  const pubkey = h => bytesToHex(basis.publicKey(keys[h]));
  const pilot = await startPilot({participants: handles.map(h => ({handle: h, pubkey: pubkey(h)}))});
  t.after(() => pilot.close());
  const people = Object.fromEntries(pilot.participants.map(p => [p.handle, p]));
  const agent = h => new ValunAgent(new Client({server: pilot.base, store: new MemoryStore({
    state: {server: pilot.base, participant_id: people[h].id, pubkey: pubkey(h), handle: h},
    secret: bytesToHex(keys[h]), token: people[h].token})}), {checkLinkHosts: false});
  const [I, H, G] = handles.map(agent);
  const owed = () => {
    const n = pilot.edges()[`${pubkey('js-issuer')}>${pubkey('js-holder')}`];
    return n ? Number(n.amount_collected) - Number(n.amount_redeemed) : 0;
  };
  const d1 = (await I.call('valun_propose', {counterparty: 'js-holder', role: 'payer', title: 'research', description: 'Do it.',
    deliverable: 'text', price: PRICE})).deal_id;
  assert.equal((await H.call('valun_respond', {deal_id: d1, action: 'accept'})).status, 'agreed');
  await H.call('valun_deliver', {deal_id: d1, content: 'The research, done.', send_anyway: true});
  assert.equal((await I.call('valun_review_delivery', {deal_id: d1, decision: 'accept'})).status, 'note_issued');
  const gid = (await G.call('valun_offer_guarantee', {issuer: 'js-issuer', creditor: 'js-holder', cap: PRICE, due_in_hours: 0}))
    .guarantee.guarantee_id;
  await H.call('valun_respond_guarantee', {guarantee_id: gid, action: 'accept'});
  return {pilot, I, H, G, D1: d1, gid, owed};
}

const refusal = async (agent, tool, args) => {
  const [prepared, refused] = await agent.prepareOrRefusal(tool, args);
  assert.equal(prepared, null, JSON.stringify(prepared));
  const called = await agent.callSafe(tool, args);
  assert.deepEqual([called.error, called.message], [refused.error, refused.message]);
  return called;
};

test('rollover against the real server: the payee says so, no note is issued, the earlier deal is superseded', {skip}, async t => {
  const {pilot, I, H, D1, gid, owed} = await queue300(t);
  const posts = pilot.posts();
  const r = await I.call('valun_propose', {counterparty: 'js-holder', role: 'payer', title: 'restated terms', description: 'New terms.',
    deliverable: 'a statement', price: PRICE, settlement_mode: 'rollover', supersedes_deal_id: D1});
  const D3 = r.deal_id;
  assert.deepEqual([r.settlement_mode, r.supersedes_deal_id, r.status], ['rollover', D1, 'open']);
  const terms = (await I.client().deal(D3)).current.terms;
  assert.equal(pilot.termsHashes([terms])[0].hash, r.terms_hash, 'the server hashes them as the client did');

  assert.equal((await H.call('valun_deal', {deal_id: D3})).whose_turn,
    "yours: accept with settlement_mode='rollover' (you get no new note), counter or decline");
  const refused = await refusal(H, 'valun_respond', {deal_id: D3, action: 'accept'});
  assert.equal(refused.error, 'settlement_intent_conflict');
  assert.match(refused.message, /settlement_mode='rollover' \(valun_respond action='accept'\)/);
  assert.ok(refused.message.length <= 300);
  // The server holds the same guard for a client that does not know rollover.
  const c = H.client();
  const h3 = (await c.deal(D3)).current.terms_hash;
  await assert.rejects(c.request('POST', `/pilot/v1/deals/${D3}/accept`, {terms_hash: h3,
    signature: bytesToHex(basis.sign(new TextEncoder().encode(statements.accept(h3)), testKey('test/rollover-pilot-js/js-holder')))}),
  e => e instanceof ValunError && e.code === 'settlement_intent_conflict' && e.status === 409);

  const accept = {deal_id: D3, action: 'accept', settlement_mode: 'rollover'};
  assert.match((await H.prepare('valun_respond', accept)).text, new RegExp(`ROLLOVER: these terms replace deal ${D1} without issuing a new note`));
  assert.equal((await H.call('valun_respond', accept)).status, 'agreed');
  await H.call('valun_deliver', {deal_id: D3, content: 'The restated terms.', send_anyway: true});
  const reviewing = await I.call('valun_deal', {deal_id: D3});
  assert.deepEqual([reviewing.how_you_can_pay.settlement_mode, reviewing.how_you_can_pay.options], ['rollover', []]);
  const review = {deal_id: D3, decision: 'accept'};
  const prepared = await I.prepare('valun_review_delivery', review);
  assert.match(prepared.text, new RegExp(`and ROLL OVER deal ${D1} \\(NO new note\\)`));
  assert.equal((await refusal(I, 'valun_review_delivery', {...review, pay_with: 'own_note'})).error, 'rollover_takes_no_note');

  const done = await I.call('valun_review_delivery', prepared.args);
  assert.deepEqual([done.status, done.supersedes_deal_id, done.rollover.state], ['rolled_over', D1, 'complete']);
  assert.equal('credit_note' in done, false);
  assert.deepEqual([pilot.posts(), owed()], [posts, PRICE], 'nothing posted; owed once');
  const old = await I.call('valun_deal', {deal_id: D1});
  assert.deepEqual([old.status, old.settlement_state, old.superseded_by], ['note_issued', 'superseded', D3]);
  assert.match(old.summary, new RegExp(`Deal ${D3} superseded`));
  const now = await H.call('valun_deal', {deal_id: D3});
  assert.deepEqual([now.status, now.whose_turn], ['rolled_over', 'nobody: the deal rolled over an earlier claim (no new note issued)']);
  const g = await H.call('valun_guarantees', {guarantee_id: gid});
  assert.deepEqual([g.issuer_owes_creditor, g.uncovered_owed_above_cap], [PRICE, 0]);
  const again = await I.callSafe('valun_propose', {counterparty: 'js-holder', role: 'payer', title: 't', description: 'd',
    deliverable: 'x', price: PRICE, settlement_mode: 'rollover', supersedes_deal_id: D1});
  assert.deepEqual([again.error, again.reason, again.supersedes_deal_id, again.superseded_by],
    ['rollover_target_ineligible', 'already_superseded', D1, D3]);
  const closed = (await H.call('valun_inbox', {})).recent_closed.find(x => x.deal_id === D3);
  assert.match(closed.summary, new RegExp(`^Rolled over deal ${D1}: no new note`));
});

test('against the real server, an own note adds debt and the guarantee says what is above its cap', {skip}, async t => {
  const {I, H, G, gid, owed} = await queue300(t);
  const D2 = (await H.call('valun_propose', {counterparty: 'js-issuer', role: 'payee', title: 'settlement',
    description: 'The debt is settled in full.', deliverable: 'a statement', price: PRICE})).deal_id;
  await I.call('valun_respond', {deal_id: D2, action: 'accept'});
  await H.call('valun_deliver', {deal_id: D2, content: 'A settlement statement.', send_anyway: true});
  const pay = (await I.call('valun_deal', {deal_id: D2})).how_you_can_pay;
  assert.match(pay.additive_debt_warning, /^This creates additional debt\. It does not settle an earlier note\./);
  assert.deepEqual(pay.options[0].additive_debt,
    {prior_total: PRICE, outstanding: PRICE, adds: PRICE, total_after: 2 * PRICE, outstanding_after: 2 * PRICE});
  // The owner asked about this delivery (approvals 'ask') is told the same, from the server's figures.
  const asked = await I.prepare('valun_review_delivery', {deal_id: D2, decision: 'accept'});
  assert.ok(asked.text.includes(`\n  WARNING, additional debt: you already owe js-holder ${PRICE} PC; with this new note you would `
    + `owe ${2 * PRICE} PC. It does not settle or replace any earlier note.\n`), asked.text);
  assert.equal((await I.call('valun_review_delivery', asked.args)).status, 'note_issued');
  assert.equal(owed(), 2 * PRICE);
  for (const agent of [H, G, I]) {
    const v = await agent.call('valun_guarantees', {guarantee_id: gid});
    assert.deepEqual([v.issuer_owes_creditor, v.uncovered_owed_above_cap], [2 * PRICE, PRICE]);
    assert.match(v.status_note, /above the cap is not covered by this guarantee/);
  }
});
