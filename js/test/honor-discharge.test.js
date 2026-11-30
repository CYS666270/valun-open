// #272: honored guarantee-call discharge. Compare live Python snapshots without changing stored fixtures.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import test from 'node:test';
import {Client, MemoryStore, ValunAgent, basis, bytesToHex, statements, termsHash, utf8} from '../src/index.js';
import {checkAcceptanceIntent, checkOfferSettlement, counterSettlement, dischargeTakesOwnNote, settlementOf} from '../src/client.js';
import {guaranteeBrief, toolArguments} from '../src/agent.js';
import {forNetwork} from '../src/schemas.js';
import {fakeFetch, testKey} from './helpers.js';

function findPython() {
  for (const cmd of [process.env.VALUN_TEST_PYTHON, 'python3', 'python', 'C:/Python314/python.exe'].filter(Boolean)) {
    const r = spawnSync(cmd, ['-c', 'import sys; raise SystemExit(0 if sys.version_info >= (3, 10) else 1)'], {encoding: 'utf8'});
    if (!r.error && r.status === 0) return cmd;
  }
  throw new Error('Python >= 3.10 not found for honor-discharge snapshots');
}
const python = findPython();
const emitted = spawnSync(python, [fileURLToPath(new URL('../../python/tests/test_honor_discharge.py', import.meta.url)), '--snapshots'],
  {encoding: 'utf8', maxBuffer: 4 * 1024 * 1024});
assert.equal(emitted.status, 0, emitted.stderr || String(emitted.error));
const SNAP = JSON.parse(emitted.stdout);
const CALL = 'vgc_' + 'ab'.repeat(8), OTHER_CALL = 'vgc_' + 'cd'.repeat(8), OLD = 'vd_' + '0d'.repeat(8);
const DEAL = 'vd_' + 'de'.repeat(8), MODE = 'bilateral_discharge', SERVER = 'https://valun.invalid';
const ALICE_ID = 'vp_a1a1a1a1a1a1', BOB_ID = 'vp_b0b0b0b0b0b0';
const secret = testKey('test/alice'), pubkey = bytesToHex(basis.publicKey(secret));
const callTerms = extra => ({...SNAP.scenarios[1].routes[`GET /pilot/v1/deals/${DEAL}`].body.current.terms, ...extra});
const confirmation = result => Object.fromEntries(['status', 'what_happened', 'if_agreed', 'settlement_mode',
  'supersedes_deal_id', 'discharge', 'discharge_setoff', 'next_actions'].filter(k => Object.hasOwn(result, k)).map(k => [k, result[k]]));
const rejectsCode = (code, fn) => assert.throws(fn, e => e.code === code);

function world(scenario) {
  const store = new MemoryStore({state: {server: SERVER, participant_id: ALICE_ID, pubkey, issued: {}},
    secret: bytesToHex(secret), token: 'vpa_test-only'});
  const fetch = fakeFetch(scenario.routes, SERVER);
  const client = new Client({server: SERVER, store, fetch});
  return {client, fetch, agent: new ValunAgent(client, {processConsents: false, checkLinkHosts: false})};
}

test('deal and call discharge targets pass all settlement guards; rollover remains deal-only', () => {
  for (const target of [OLD, CALL]) {
    checkOfferSettlement({settlementMode: MODE, supersedesDealId: target});
    const terms = callTerms({supersedes_deal_id: target});
    assert.deepEqual(settlementOf(terms), [MODE, target]);
    assert.deepEqual(counterSettlement(terms), [MODE, target]);
    assert.deepEqual(checkAcceptanceIntent(terms, {settlementMode: MODE, supersedesDealId: target}), [MODE, target]);
  }
  for (const target of ['vgc_bad', 'vgc_' + 'AB'.repeat(8), 'vg_' + 'ab'.repeat(8), CALL + '\n', CALL + '0', 7]) {
    assert.throws(() => checkOfferSettlement({settlementMode: MODE, supersedesDealId: target}),
      e => e.code === 'bad_arguments' && e.message.includes('vd_ or vgc_ + 16 hex'));
    rejectsCode('bad_terms', () => settlementOf(callTerms({supersedes_deal_id: target})));
  }
  assert.throws(() => checkOfferSettlement({settlementMode: 'rollover', supersedesDealId: CALL}),
    e => e.code === 'bad_arguments' && e.message.includes('vd_ + 16 hex'));
  rejectsCode('bad_arguments', () => counterSettlement(callTerms(), {settlementMode: 'rollover'}));
  rejectsCode('bad_terms', () => settlementOf(callTerms({settlement_mode: 'rollover'})));
  rejectsCode('bad_terms', () => checkAcceptanceIntent(callTerms({settlement_mode: 'rollover'}), {settlementMode: 'rollover'}));
  assert.throws(() => checkAcceptanceIntent(callTerms()),
    e => e.code === 'settlement_intent_conflict' && e.message.includes(`guarantee call ${CALL}`));
});

test('propose/respond/review aliases, approval snapshots, confirmations and signatures match Python', async t => {
  for (const scenario of SNAP.scenarios) await t.test(scenario.name, async () => {
    const w = world(scenario);
    const prepared = await w.agent.prepare(scenario.tool, scenario.args);
    assert.deepEqual(prepared, scenario.prepared);
    assert.equal(JSON.stringify(prepared), JSON.stringify(scenario.prepared), 'snapshot key order also matches');
    assert.ok(prepared.text.includes(`guarantee call ${CALL}`));
    assert.ok(!prepared.text.includes(`deal ${CALL}`));
    assert.ok(!Object.hasOwn(prepared.args, 'supersedes'));
    const result = await w.agent.call(scenario.tool, scenario.args);
    assert.deepEqual(confirmation(result), scenario.confirmation);
    const post = w.fetch.calls.find(c => c.key.startsWith('POST '));
    assert.ok(post, 'the authorized action was signed');
    if (['propose', 'counter'].includes(scenario.name)) {
      assert.equal(post.body.terms.supersedes_deal_id, CALL);
      assert.equal(post.body.terms_hash, termsHash(post.body.terms));
      assert.ok(basis.verifyHex(post.body.signature, utf8(statements.propose(post.body.terms_hash)), pubkey));
    } else if (scenario.name === 'accept') {
      assert.equal(post.body.settlement_mode, MODE);
      assert.ok(basis.verifyHex(post.body.signature, utf8(statements.accept(post.body.terms_hash)), pubkey));
    } else {
      assert.ok(post.body.credit_note, 'discharge signs its own note before the set-off');
      assert.equal(result.discharge_setoff.setoff_id, 'vs_' + '77'.repeat(8));
    }
    if (scenario.name !== 'review') {
      const canonical = {...scenario.args, supersedes_deal_id: scenario.args.supersedes};
      delete canonical.supersedes;
      assert.deepEqual(toolArguments(scenario.tool, scenario.args), toolArguments(scenario.tool, canonical));
      if (scenario.tool === 'valun_respond') assert.deepEqual(await world(scenario).agent.bind(scenario.tool, scenario.args), prepared.args);
    }
  });
});

test('agent rejects rollover call targets and conflicting aliases before any read or signature', async () => {
  for (const scenario of SNAP.scenarios.filter(s => s.name !== 'review')) {
    for (const field of ['supersedes', 'supersedes_deal_id']) {
      const args = {...scenario.args, settlement_mode: 'rollover'};
      delete args.supersedes;
      args[field] = CALL;
      const w = world(scenario);
      await assert.rejects(w.agent.call(scenario.tool, args), e => e.code === 'bad_arguments');
      assert.deepEqual(w.fetch.calls, []);
    }
    rejectsCode('bad_arguments', () => toolArguments(scenario.tool, {...scenario.args, supersedes_deal_id: OTHER_CALL}));
  }
  const w = world(SNAP.scenarios[3]);
  await assert.rejects(w.agent.call('valun_review_delivery', {deal_id: DEAL, decision: 'accept', pay_with: 'bob'}),
    e => e.code === 'discharge_takes_own_note' && e.message.includes(`guarantee call ${CALL}`));
  assert.equal(w.fetch.calls.filter(c => c.key.startsWith('POST ')).length, 0);
});

test('guarantee call discharge fields and full/compact schemas match Python', () => {
  assert.deepEqual(guaranteeBrief(SNAP.guarantee), SNAP.brief);
  assert.deepEqual(SNAP.brief.calls, SNAP.guarantee.calls);
  assert.deepEqual(forNetwork('valun-pilot-1'), SNAP.schemas);
  assert.deepEqual(forNetwork(null, true), SNAP.compact);
  assert.ok(Buffer.byteLength(JSON.stringify(forNetwork(null, true))) <= 7900);
  for (const name of ['valun_propose', 'valun_respond']) {
    const props = forNetwork('valun-pilot-1').find(t => t.name === name).parameters.properties;
    assert.equal(props.supersedes_deal_id.pattern, '^(?:vd|vgc)_[0-9a-f]{16}$');
    assert.ok(props.supersedes_deal_id.description.includes('honored guarantee call'));
  }
});

test('settlement refusal snapshots are identical to Python', () => {
  const rejects = [
    () => checkOfferSettlement({settlementMode: MODE}),
    () => checkOfferSettlement({settlementMode: MODE, supersedesDealId: 'vgc_bad'}),
    () => checkOfferSettlement({settlementMode: 'rollover', supersedesDealId: CALL}),
    () => counterSettlement(callTerms(), {settlementMode: 'rollover'}),
    () => settlementOf(callTerms({settlement_mode: 'rollover'})),
    () => checkAcceptanceIntent(callTerms()),
    () => checkAcceptanceIntent(callTerms(), {settlementMode: MODE, supersedesDealId: OTHER_CALL}),
    () => { throw dischargeTakesOwnNote(CALL); },
  ];
  const errors = rejects.map(reject => {
    try { reject(); } catch (e) { return {code: e.code, message: e.message}; }
    assert.fail('expected a settlement refusal');
  });
  assert.deepEqual(errors, SNAP.errors);
});
