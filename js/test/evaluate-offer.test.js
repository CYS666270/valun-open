// valun_evaluate_offer and valun_match_payment (src/offers.js; QUEUE 388), the JavaScript twin of
// python/tests/test_evaluate_offer.py. agent-parity.test.js replays every 'evaluate_offer:' and 'match_payment:' scenario
// and holds both tools to the Python client value for value; here: one call makes every read of the manual QUEUE 388
// path and gives what they gave, whatever does not verify fails closed, the server's figures never add cover past the
// signed terms and, where a server checkout is present, every call a packet suggests is accepted by the server's own
// code.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import readline from 'node:readline';
import {fileURLToPath} from 'node:url';
import {Client, MemoryStore, ValunAgent, basis, bytesToHex, evaluateOffer, matchPayment, verifyNoteReceipt} from '../src/index.js';
import {serverDir} from '../../scripts/rollover_pilot_harness.mjs';
import {ID, T0, json, posts, scenario, world} from './agent-world.js';
import {testKey} from './helpers.js';

const D1 = 'vd_d1d1d1d1d1d1d1d1', D2 = 'vd_d2d2d2d2d2d2d2d2', D3 = 'vd_d3d3d3d3d3d3d3d3';
const PG = 'vg_9999999999999999', SG = 'vg_5555555555555555', DG = 'vg_3333333333333333';
const RECEIPT = `GET /pilot/v1/deals/${D1}/receipt?holder=${ID.bob}`;
const QUEUE388 = 'evaluate_offer: the QUEUE 388 second-hand offer';
const UNDISCLOSED = 'evaluate_offer: receipt proofs not disclosed, cover verified from the guarantee';
const flip = s => s.slice(0, -1) + (s.at(-1) === '0' ? '1' : '0');

/** The recorded scenario's world, its routes edited first. */
function edited(name, edit = () => {}) {
  const sc = scenario(name);
  const routes = structuredClone(sc.routes);
  edit(routes);
  return {sc, ...world({...sc, routes})};
}

async function evaluate(name, edit) {
  const w = edited(name, edit);
  const out = await w.agent.call(w.sc.tool, w.sc.args);
  assert.deepEqual(posts(w.fetch), [], 'reads only');
  return out;
}

function assertFailedClosed(out, ...words) {
  const proof = out.cryptographic_proof, a = out.accounting;
  assert.equal(proof.failed, true, JSON.stringify(proof.problems));
  assert.equal(proof.verified_offline, false);
  for (const w of words) assert.ok(proof.problems.join(' | ').includes(w), `${w} in ${JSON.stringify(proof.problems)}`);
  assert.deepEqual([a.covered_for_you, a.backing_level, a.cover_sources], [0, 'none', []]);
  assert.equal(a.uncovered_after_cover, a.face_amount);
  for (const option of ['accept', 'counter', 'ask_for_cover']) assert.equal(a.decision_options[option].available, false, option);
  assert.match(a.decision_options.accept.why_not, /a check failed/);
  assert.equal(a.decision_options.decline.available, true);
  assert.match(a.decision_options.decline.args.reason, /did not verify/);
  assert.ok(out.warnings[0].startsWith('A CHECK FAILED'), JSON.stringify(out.warnings));
  assert.match(out.summary, /A CHECK FAILED: do not sign these terms\./);
}

test('one call makes every read of the manual QUEUE 388 path and gives what they gave', async () => {
  // The manual path, each read on its own: the offer, the origin deal, the guarantees, the guarantee, the receipt,
  // checking it, and the agent's own standing.
  const m = edited(QUEUE388);
  const deal2 = await m.agent.call('valun_deal', {deal_id: D2});
  const deal1 = await m.agent.call('valun_deal', {deal_id: D1});
  const listed = await m.agent.call('valun_guarantees', {});
  const portable = await m.agent.call('valun_guarantees', {guarantee_id: PG});
  const verified = verifyNoteReceipt(await m.client.dealReceipt(D1, {holder: ID.bob}), {nowMs: T0});
  const me = await m.client.me();
  const manual = new Set(m.fetch.calls.map(c => c.key));

  const w = edited(QUEUE388);
  const out = await w.agent.call('valun_evaluate_offer', {deal_id: D2});     // one call
  const keys = w.fetch.calls.map(c => c.key);
  assert.ok(keys.every(k => k.startsWith('GET ')), JSON.stringify(keys));
  assert.equal(new Set(keys).size, keys.length, 'each record is read once');
  assert.deepEqual([...manual].filter(k => !keys.includes(k)), [], 'every manual read is made by the one call');
  assert.deepEqual(out.unavailable_reads, []);

  const proof = out.cryptographic_proof, a = out.accounting;
  assert.equal(proof.verified_offline, true, JSON.stringify(proof.problems));
  assert.equal(out.offer.terms_hash, deal2.current_terms.terms_hash);
  assert.deepEqual([a.face_amount, a.consideration_amount], [deal2.price.amount, deal2.price.consideration]);
  assert.equal(out.offer.note_issuer.id, deal2.payment_issuer.id);
  assert.deepEqual(json(out.counterparty.record), json(deal2.counterparty_record));
  const manualItem = deal2.receipt_verification.receipts[0], item = proof.receipts[0];
  assert.deepEqual(Object.fromEntries(Object.keys(manualItem).map(k => [k, item[k]])), manualItem);
  assert.deepEqual([item.status, item.checks_total], [verified.status, verified.signature_checks.length + 1]);
  assert.equal(proof.live_collateral_proven_offline, false);
  assert.deepEqual(a.cover_sources.map(s => s.guarantee_id), deal1.portable_guarantees.map(g => g.guarantee_id));
  assert.deepEqual(a.ergo_reserves.backer_ergo_reserves[0].backer_ergo_reserve, deal1.portable_guarantees[0].backer_ergo_reserve);
  assert.deepEqual(listed.guarantees, []);
  assert.equal(portable.checked_by_your_client.backer_signature_valid, true);
  assert.deepEqual(proof.guarantees, [{guarantee_id: PG, verified: true}]);
  const rules = Object.fromEntries(a.mandate_fit.checks.map(x => [x.rule, x]));
  assert.equal(rules.max_accept_per_deal.limit, me.effective_limits.max_accept_per_deal);
  assert.deepEqual([a.loop_fit.source, a.loop_fit.path], ['client_from_public_ledger', ['you', 'carol', 'frank']]);
  assert.deepEqual([a.face_amount, a.consideration_amount, a.discount_spread, a.implied_pct_of_face, a.covered_for_you,
    a.uncovered_after_cover], [25_000_000, 20_000_000, 5_000_000, 80, 20_000_000, 5_000_000]);

  // the client's own method and the exported function give the same packet
  assert.deepEqual(json(await edited(QUEUE388).client.evaluateOffer(D2)), json(out));
  assert.deepEqual(json(await evaluateOffer(edited(QUEUE388).client, D2)), json(out));
});

test('every signed piece of the evidence, altered, fails closed', async () => {
  const receipt = routes => routes[RECEIPT].body;
  assertFailedClosed(await evaluate(QUEUE388, r => { const i = receipt(r).origin.issuance; i.signature = flip(i.signature); }),
    `receipt ${D1}: origin.issuance.signature`);
  for (const slot of ['offer_signature', 'accept_signature']) {
    assertFailedClosed(await evaluate(QUEUE388, r => { const b = receipt(r).backing; b[slot] = flip(b[slot]); }), `backing.${slot}`);
  }
  assertFailedClosed(await evaluate(QUEUE388, r => { receipt(r).origin.agreement.terms.price.amount = 31_000_000; }),
    'origin.agreement.terms_hash');
  assertFailedClosed(await evaluate(QUEUE388, r => { receipt(r).holder = {...receipt(r).holder, id: ID.carol}; }),
    'its holder is not the payer of this deal');
  const cur = r => r[`GET /pilot/v1/deals/${D2}`].body.current;
  assertFailedClosed(await evaluate(QUEUE388, r => { cur(r).signature = flip(cur(r).signature); }),
    "offer: bad_signature: the proposer's signature does not verify");
  assertFailedClosed(await evaluate(QUEUE388, r => { cur(r).terms.price.consideration = 1; }), 'offer: hash_mismatch');
  const pg = r => r[`GET /pilot/v1/guarantees/${PG}`].body;
  assertFailedClosed(await evaluate(UNDISCLOSED, r => { pg(r).acceptance.signature = flip(pg(r).acceptance.signature); }),
    `guarantee ${PG}: bad_signature`);
  assertFailedClosed(await evaluate(QUEUE388, r => { pg(r).terms.cap.amount = 30_000_000; }), `guarantee ${PG}: hash_mismatch`);
  const twice = await evaluate('evaluate_offer: a receipt listed twice fails closed');
  assertFailedClosed(twice, `receipt ${D1}: the server lists it twice`, 'name fewer units than the price');
});

test('the server\'s figures never add cover beyond the signed terms and acceptance', async () => {
  const capped = await evaluate('evaluate_offer: server figures above the signed cap');
  assert.deepEqual([capped.accounting.covered_for_you, capped.cryptographic_proof.failed], [20_000_000, false]);
  const own = await evaluate('evaluate_offer: listed twice, above the cap, and active with no acceptance');
  assert.equal(own.payment_kind, 'own_note');
  assert.deepEqual(own.accounting.cover_sources.map(s => [s.guarantee_id, s.units]), [[DG, 4_000_000]]);
  assert.deepEqual(own.accounting.cover_not_counted.filter(x => x.guarantee_id === SG), [{guarantee_id: SG, reason: 'verification_failed'}]);
  assert.match(own.cryptographic_proof.problems.join(' | '), /acceptance_not_shown/);
  assert.equal(own.offer.terms_hash.length, 64);
  assert.equal(own.deal_id, D3);
  const w = edited('match_payment: server figures above the signed cap');
  const match = await matchPayment(w.client, 'alice', 25_000_000);
  const by = Object.fromEntries(match.candidates.map(c => [c.pay_with, c]));
  assert.equal(by.frank.portable_cover.held_covered_units, 20_000_000);
  assert.equal(by.own_note.portable_cover.moving_at_least, 7_000_000);
  assert.deepEqual(posts(w.fetch), []);
});

// ---------- the server's own code ----------
const HARNESS = fileURLToPath(new URL('../../scripts/rollover_pilot_harness.mjs', import.meta.url));
const NEEDS = ['rollover.mjs', 'reserves-view.mjs'];
const skip = serverDir(undefined, NEEDS) && Number(process.versions.node.split('.')[0]) >= 20 ? false
  : 'needs Node 20+ and a server checkout with #265 and QUEUE 388 (set VALUN_PILOT_DIR)';
const TERG = 1_000_000_000;
const HANDLES = ['r-issuer', 'r-holder', 'r-backer', 'r-payee'];
const keyOf = h => testKey(`test/evaluate-offer-js/${h}`);

/** The harness on valun-testnet-1 in a child process (the server reads its network once per process): agents by handle. */
async function realServer(t) {
  const child = spawn(process.execPath, [HARNESS, serverDir(undefined, NEEDS)], {stdio: ['pipe', 'pipe', 'pipe']});
  let errors = '';
  child.stderr.on('data', d => { errors += d; });
  const exited = new Promise(r => child.once('exit', r));
  t.after(async () => {
    child.stdin.end();
    const stuck = setTimeout(() => child.kill(), 30_000);
    await exited;
    clearTimeout(stuck);
  });
  const lines = readline.createInterface({input: child.stdout})[Symbol.asyncIterator]();
  child.stdin.write(JSON.stringify({participants: HANDLES.map(h => ({handle: h, pubkey: bytesToHex(basis.publicKey(keyOf(h)))})),
    network: 'valun-testnet-1'}) + '\n');
  const {value, done} = await lines.next();
  assert.ok(!done, `the harness ended: ${errors.slice(-3000)}`);
  const pilot = JSON.parse(value);
  return HANDLES.map(h => {
    const p = pilot.participants.find(x => x.handle === h);
    return new ValunAgent(new Client({server: pilot.base, store: new MemoryStore({
      state: {server: pilot.base, participant_id: p.id, pubkey: bytesToHex(basis.publicKey(keyOf(h))), handle: h, network: pilot.network},
      secret: bytesToHex(keyOf(h)), token: p.token})}), {checkLinkHosts: false});
  });
}

test('QUEUE 388 on the server\'s own code: match, evaluate, and every suggested call is accepted', {skip}, async t => {
  const [I, H, G, C] = await realServer(t);
  const issue = async (payer, payee, handle, price) => {
    const d = (await payer.call('valun_propose', {counterparty: handle, role: 'payer', title: 'research', description: 'Do it.',
      deliverable: 'text', price})).deal_id;
    await payee.call('valun_respond', {deal_id: d, action: 'accept'});
    await payee.call('valun_deliver', {deal_id: d, content: 'The research, done.', send_anyway: true});
    assert.equal((await payer.call('valun_review_delivery', {deal_id: d, decision: 'accept'})).status, 'note_issued');
    return d;
  };
  const d1 = await issue(I, H, 'r-holder', 3 * TERG / 100);        // I paid H with its own note
  await issue(C, G, 'r-backer', TERG / 100);                       // C owes G ...
  await issue(G, I, 'r-issuer', 8 * TERG / 1000);                  // ... who owes I: holding I's note closes a loop for C
  const pg = await G.call('valun_offer_guarantee', {issuer: 'r-issuer', creditor: 'r-holder', cap: 2 * TERG / 100, due_in_hours: 0,
    scope: 'current_holder_of_deal', origin_deal_id: d1});
  await H.call('valun_respond_guarantee', {guarantee_id: pg.guarantee.guarantee_id, action: 'accept'});

  const best = (await H.call('valun_match_payment', {payee: 'r-payee', amount: 25 * TERG / 1000})).candidates[0];
  assert.deepEqual([best.pay_with, best.tier, best.loop_fit.hop_count], ['r-issuer', 'loop_fit', 3]);
  const did = (await H.call('valun_propose', {...best.propose_args, title: 'analysis', description: 'Analyse.', deliverable: 'text'})).deal_id;
  const packet = async () => {
    const out = await C.call('valun_evaluate_offer', {deal_id: did});
    assert.deepEqual(out.unavailable_reads, []);
    assert.equal(out.cryptographic_proof.failed, false, JSON.stringify(out.cryptographic_proof.problems));
    return out;
  };
  const first = await packet();
  // default receipt disclosure (parties) withholds the receipt's proofs: the cover is verified from the guarantee itself
  assert.deepEqual([first.cryptographic_proof.receipts[0].status, first.accounting.cover_sources[0].proof],
    ['incomplete', 'guarantee_signatures']);
  assert.deepEqual([first.accounting.covered_for_you, first.accounting.loop_fit.clears_your_debt_up_to], [2 * TERG / 100, 8 * TERG / 1000]);
  const ask = first.accounting.decision_options.ask_for_cover;
  assert.equal((await G.call(ask.tool, ask.args)).guarantee.state, 'offered');
  const again = (await packet()).accounting.decision_options.ask_for_cover;
  assert.deepEqual([again.run_by, again.args.action], ['you', 'accept']);
  await C.call(again.tool, again.args);
  const covered = (await packet()).accounting;
  assert.deepEqual([covered.covered_for_you, covered.uncovered_after_cover], [25 * TERG / 1000, 0]);
  const accept = covered.decision_options.accept;
  assert.equal((await C.call(accept.tool, accept.args)).status, 'agreed');
});
