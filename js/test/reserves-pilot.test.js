// QUEUE 388 against the real server on valun-testnet-1: the server's own pilot code (a valun-app checkout with
// lib/pilot/rollover.mjs and lib/pilot/reserves-view.mjs; $VALUN_PILOT_DIR, else ../valun-app beside this repository or
// this worktree's folder, else server/ once it has them) with a stub tracker's reserves
// (scripts/rollover_pilot_harness.mjs). Every Ergo reserve the server shows reaches the agent through the JavaScript
// tools, as python/tests/test_rollover_pilot.py Queue388Reserves runs it through the Python ones; a rollover (#265)
// leaves the reserve's debt unchanged where an additive note raises it. The harness runs in a child process: the server
// reads its network once per process, and `npm test` runs every test file in one. Skipped without such a checkout.
import test from 'node:test';
import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {createHash} from 'node:crypto';
import readline from 'node:readline';
import {fileURLToPath} from 'node:url';
import {Client, MemoryStore, ValunAgent, basis, bytesToHex} from '../src/index.js';
import {serverDir} from '../../scripts/rollover_pilot_harness.mjs';
import {testKey} from './helpers.js';

const HARNESS = fileURLToPath(new URL('../../scripts/rollover_pilot_harness.mjs', import.meta.url));
const NEEDS = ['rollover.mjs', 'reserves-view.mjs'];
const skip = serverDir(undefined, NEEDS) && Number(process.versions.node.split('.')[0]) >= 20 ? false
  : 'needs Node 20+ and a server checkout with #265 and QUEUE 388 (set VALUN_PILOT_DIR)';
const TERG = 1_000_000_000;                                 // nanoERG
const HANDLES = ['r-issuer', 'r-holder', 'r-backer', 'r-payee'];
const keyOf = h => testKey(`test/reserves-pilot-js/${h}`);
const pubkey = secret => bytesToHex(basis.publicKey(secret));

/** The harness on valun-testnet-1 for HANDLES: {base, network, participants, setReserves, rotate, posts}. */
async function testnetPilot(t) {
  const child = spawn(process.execPath, [HARNESS, serverDir(undefined, NEEDS)], {stdio: ['pipe', 'pipe', 'pipe']});
  let errors = '';
  child.stderr.on('data', d => { errors += d; });
  const exited = new Promise(r => child.once('exit', r));
  t.after(async () => {
    child.stdin.end();                                      // the harness serves until stdin ends
    const stuck = setTimeout(() => child.kill(), 30_000);
    await exited;
    clearTimeout(stuck);
  });
  const lines = readline.createInterface({input: child.stdout})[Symbol.asyncIterator]();
  const ask = async message => {
    child.stdin.write(JSON.stringify(message) + '\n');
    const {value, done} = await lines.next();
    assert.ok(!done, `the harness ended: ${errors.slice(-3000)}`);
    return JSON.parse(value);
  };
  const started = await ask({participants: HANDLES.map(h => ({handle: h, pubkey: pubkey(keyOf(h))})), network: 'valun-testnet-1'});
  return {...started, setReserves: reserves => ask({op: 'reserves', reserves}), rotate: (handle, key) => ask({op: 'rotate', handle, pubkey: key}),
    posts: async () => (await ask({op: 'edges'})).posts};
}

/** I issued H a note of 0.03 tERG (D1); G guarantees what I owes H (cap 0.03) and backs D1 portably for its holders
 *  (0.02); G owes H 0.005 under its own key. I's key has a reserve of 0.05 tERG and G's of 0.025. */
async function queue388(t) {
  const pilot = await testnetPilot(t);
  const people = Object.fromEntries(pilot.participants.map(p => [p.handle, p]));
  const [I, H, G, C] = HANDLES.map(h => new ValunAgent(new Client({server: pilot.base, store: new MemoryStore({
    state: {server: pilot.base, participant_id: people[h].id, pubkey: pubkey(keyOf(h)), handle: h, network: pilot.network},
    secret: bytesToHex(keyOf(h)), token: people[h].token})}), {checkLinkHosts: false}));
  const issue = async (payer, payee, payeeHandle, price) => {
    const d = (await payer.call('valun_propose', {counterparty: payeeHandle, role: 'payer', title: 'research', description: 'Do it.',
      deliverable: 'text', price})).deal_id;
    assert.equal((await payee.call('valun_respond', {deal_id: d, action: 'accept'})).status, 'agreed');
    await payee.call('valun_deliver', {deal_id: d, content: 'The research, done.', send_anyway: true});
    const done = await payer.call('valun_review_delivery', {deal_id: d, decision: 'accept'});
    assert.equal(done.status, 'note_issued', JSON.stringify(done));
    return d;
  };
  const D1 = await issue(I, H, 'r-holder', 3 * TERG / 100);
  await issue(G, H, 'r-holder', 5 * TERG / 1000);
  const guarantee = async extra => {
    const gid = (await G.call('valun_offer_guarantee', {issuer: 'r-issuer', creditor: 'r-holder', due_in_hours: 0, ...extra}))
      .guarantee.guarantee_id;
    await H.call('valun_respond_guarantee', {guarantee_id: gid, action: 'accept'});
    return gid;
  };
  const gid = await guarantee({cap: 3 * TERG / 100});
  const pgid = await guarantee({cap: 2 * TERG / 100, scope: 'current_holder_of_deal', origin_deal_id: D1});
  const box = (handle, amount) => ({box_id: createHash('sha256').update(`${handle}/${amount}`).digest('hex'),
    owner_pubkey: pubkey(keyOf(handle)), collateral_amount: amount, last_updated_height: 650000, refund_initiation_height: null,
    reserve_token_id: null});
  const boxes = {'r-issuer': box('r-issuer', 5 * TERG / 100), 'r-backer': box('r-backer', 25 * TERG / 1000)};
  await pilot.setReserves(Object.values(boxes));

  /** The server's summary of `handle`'s key, whole, as the agent got it. */
  const assertReserve = (got, handle, collateral, debt, ratio) => {
    assert.deepEqual([got?.status, got?.owner_pubkey, got?.collateral_nanoerg, got?.total_debt_nanoerg, got?.collateralization_ratio, got?.source],
      ['locked', pubkey(keyOf(handle)), collateral, debt, ratio, 'server_read_of_tracker_reserves'], JSON.stringify(got));
    assert.deepEqual(got.boxes.map(b => b.box_id), [boxes[handle].box_id]);
    assert.match(got.verification_note, /not cryptographically verified offline by your client/);
  };
  const backer = got => assertReserve(got, 'r-backer', 25 * TERG / 1000, 5 * TERG / 1000, 5);
  /** valun_guarantees (one, and the list) for every role: the backer's and the issuer's reserves. */
  const guaranteeReserves = async (debt, ratio) => {
    for (const agent of [I, H, G]) {
      for (const id of [gid, pgid]) {
        const view = await agent.call('valun_guarantees', {guarantee_id: id});
        assert.ok(!('problem' in view.checked_by_your_client), JSON.stringify(view.checked_by_your_client));
        const listed = (await agent.call('valun_guarantees', {})).guarantees.find(g => g.guarantee_id === id);
        for (const got of [view, listed]) {
          backer(got.backer_ergo_reserve);
          assertReserve(got.issuer_ergo_reserve, 'r-issuer', 5 * TERG / 100, debt, ratio);
        }
        assert.match(view.what_this_means, /Ergo testnet reserves \(server-read/);
      }
    }
  };
  return {pilot, I, H, G, C, D1, gid, pgid, assertReserve, backer, guaranteeReserves};
}

test('QUEUE 388: the backer\'s and issuer\'s reserves reach the agent on every view', {skip}, async t => {
  const {H, C, D1, pgid, assertReserve, backer, guaranteeReserves} = await queue388(t);
  const issuer = [5 * TERG / 100, 3 * TERG / 100, 1.6666];
  await guaranteeReserves(issuer[1], issuer[2]);
  // A stranger offered H's note of I as payment: the payment issuer's reserve and the portable backing's.
  const offer = (await H.call('valun_propose', {counterparty: 'r-payee', role: 'payer', title: 'work', description: 'Do it.',
    deliverable: 'text', price: TERG / 100, pay_with: 'r-issuer'})).deal_id;
  const pi = (await C.call('valun_deal', {deal_id: offer})).payment_issuer;
  assertReserve(pi.ergo_reserve, 'r-issuer', ...issuer);
  assert.deepEqual(pi.portable_backing_reserves.map(r => [r.guarantee_id, r.origin_deal_id]), [[pgid, D1]]);
  backer(pi.portable_backing_reserves[0].backer_ergo_reserve);
  assert.match(pi.portable_backing_reserves_note, /locks no tERG itself/);
  // The origin deal, which the stranger is no party to.
  const origin = await C.call('valun_deal', {deal_id: D1});
  assert.equal(origin.visibility, 'non_party_summary');
  assertReserve(origin.issuer_ergo_reserve, 'r-issuer', ...issuer);
  assert.deepEqual(origin.labels.ergo_reserve, origin.issuer_ergo_reserve);
  backer(origin.portable_guarantees[0].backer_ergo_reserve);
  // The payer check of I, by a payee whose card I never published.
  assertReserve((await C.call('valun_check_payer', {payer: 'r-issuer', amount: TERG / 1000})).payer_ergo_reserve, 'r-issuer', ...issuer);
});

test('QUEUE 388 and #265: a rollover leaves the reserve\'s debt, an additive note raises it, and the owner is told', {skip}, async t => {
  const {pilot, I, H, D1, guaranteeReserves} = await queue388(t);
  const D3 = (await H.call('valun_propose', {counterparty: 'r-issuer', role: 'payee', title: 'restated', description: 'New terms.',
    deliverable: 'a statement', price: 3 * TERG / 100, settlement_mode: 'rollover', supersedes_deal_id: D1})).deal_id;
  assert.equal((await I.call('valun_respond', {deal_id: D3, action: 'accept'})).status, 'agreed');
  await H.call('valun_deliver', {deal_id: D3, content: 'Restated.', send_anyway: true});
  const posts = await pilot.posts();
  const rolled = await I.call('valun_review_delivery', (await I.prepare('valun_review_delivery', {deal_id: D3, decision: 'accept'})).args);
  assert.deepEqual([rolled.status, await pilot.posts()], ['rolled_over', posts]);
  await guaranteeReserves(3 * TERG / 100, 1.6666);          // one claim, counted once: the same ratio
  // An additive deal on top: I owes 0.04 tERG on its key now, and the same reserve backs it at 1.25.
  const D4 = (await H.call('valun_propose', {counterparty: 'r-issuer', role: 'payee', title: 'more', description: 'More work.',
    deliverable: 'text', price: TERG / 100})).deal_id;
  await I.call('valun_respond', {deal_id: D4, action: 'accept'});
  await H.call('valun_deliver', {deal_id: D4, content: 'Done.', send_anyway: true});
  const asked = await I.prepare('valun_review_delivery', {deal_id: D4, decision: 'accept'});
  assert.match(asked.text, /WARNING, additional debt: you already owe r-holder 30000000 nanoERG \(0\.03 tERG\); with this new note you would owe 40000000 nanoERG \(0\.04 tERG\)\./);
  assert.equal((await I.call('valun_review_delivery', asked.args)).status, 'note_issued');
  await guaranteeReserves(4 * TERG / 100, 1.25);
});

test('QUEUE 388: a rotated backer key and unreadable reserves reach the agent as the server says them', {skip}, async t => {
  const {pilot, H, gid} = await queue388(t);
  const rotated = pubkey(testKey('test/reserves-pilot-js/r-backer-rotated'));
  await pilot.rotate('r-backer', rotated);
  const view = await H.call('valun_guarantees', {guarantee_id: gid});
  const listed = (await H.call('valun_guarantees', {})).guarantees.find(g => g.guarantee_id === gid);
  for (const got of [view, listed]) {
    assert.equal(got.backer_key_rotated, true);
    assert.equal(got.backer_ergo_reserve.status, 'locked', 'the key the terms name');
    const current = got.backer_current_key_ergo_reserve;   // what would pay an honor note: nothing locked
    assert.deepEqual([current?.owner_pubkey, current?.status], [rotated, 'none']);
  }
  await pilot.setReserves(null);
  const unknown = await H.call('valun_guarantees', {guarantee_id: gid});
  assert.deepEqual([unknown.backer_ergo_reserve.status, unknown.issuer_ergo_reserve.status], ['unavailable', 'unavailable']);
});
