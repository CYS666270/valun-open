// valun-guarantee/3 (Phase 1: native funded surety; the Python core's test_surety_v3.py) against a fake testnet server:
// what a backer signs (backing level, collateral reference, surety fee), what is refused before anything is signed, what
// a creditor checks, a fee a creditor never signs unasked, and what the tools show. Offline receipt verification of
// portable_guarantee_v3 is in the shared vectors (note-receipt.test.js).
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  Client, GUARANTEE_BACKING_LEVELS, GUARANTEE_PROTOCOL_V3, MemoryStore, NOTE_RECEIPT_BACKING, PROTOCOL, ValunAgent, ValunError, basis,
  bytesToHex, statement, suretyFeeAmount, suretyProblems, termsHash, utf8, verifyNoteReceipt,
} from '../src/index.js';
import {guaranteeBrief, guaranteesWaiting} from '../src/agent.js';
import * as nv from '../src/novation.js';
import {jsonResponse, testKey} from './helpers.js';

const SERVER = 'https://valun.invalid';
const TESTNET = 'valun-testnet-1';
const NFT = '6869a94d5e9f95ac25e73164f9a4e9fe57d710c0794dfa13367ca2d96353a0fa';
const key = label => { const secret = testKey(label); return {secret, pubkey: bytesToHex(basis.publicKey(secret))}; };
const KEYS = {bob: key('test/g-bob'), alice: key('test/g-alice'), charlie: key('test/g-charlie'), dave: key('test/g-dave')};
const IDS = {bob: 'vp_b0b0b0b0b0b0', alice: 'vp_a1a1a1a1a1a1', charlie: 'vp_c3c3c3c3c3c3', dave: 'vp_d4d4d4d4d4d4'};
const NOW = Date.parse('2026-11-29T06:00:00.000Z');
const textOk = (pub, text, sig) => basis.verifyHex(sig, utf8(text), pub);
const signText = (k, text) => bytesToHex(basis.sign(utf8(text), k.secret, k.pubkey));
const REF = Object.freeze({chain: 'ergo-testnet', box_id: 'ab'.repeat(32), contract_hash: 'cd'.repeat(32), verified_amount: 50_000_000,
  verified_height: 674_000, encumbrance_mode: 'shared'});
const OBSERVED = {status: 'verified', checked_at: '2026-11-29T06:10:00.000Z', tip_height: 674_000, box_id: 'ab'.repeat(32),
  available_amount: null, exclusively_locked: 0, reason: 'shared_competing_claims'};
const fee = (value = 0, payer = 'alice', paidDealId = null) => ({bps_or_flat: {type: 'bps', value}, payer: IDS[payer], paid_deal_id: paidDealId});
const shared = (more = {}) => ({backingLevel: 'shared_reserve', collateralRef: {...REF}, ...more});

function world({supported = ['valun-guarantee/1', 'valun-guarantee/2', GUARANTEE_PROTOCOL_V3]} = {}) {
  const w = {g: {}, log: []};
  const view = (g, who) => {
    const role = ['backer', 'issuer', 'creditor'].find(r => g.terms[r].id === IDS[who]) ?? null;
    const t = g.terms;
    return structuredClone({...g, your_role: role, unit: 'nanoERG', cap: t.cap.amount, claimed: 0, honored: 0, callable_now: 0,
      honor_within_hours: t.honor_within_hours,
      ...(t.protocol === GUARANTEE_PROTOCOL_V3 && t.surety_fee?.bps_or_flat ? {protocol: t.protocol, scope: t.scope, backing_level: t.backing_level,
        fee_amount: suretyFeeAmount(t), fee_payment_status: 'unverified',
        collateral_observation: t.backing_level === 'shared_reserve' ? OBSERVED : null} : {})});
  };
  w.view = view;
  w.fetchFor = who => async (url, init = {}) => {
    const p = new URL(url).pathname, method = init.method || 'GET', body = init.body ? JSON.parse(init.body) : null;
    w.log.push(`${method} ${p}`);
    if (p === '/pilot/v1/info') {
      return jsonResponse(200, {network: TESTNET, protocol: PROTOCOL, unit: 'nanoERG', tracker_nft_id: NFT, denomination: 'erg',
        features: ['bound_notes/1', 'circulation/1', 'guarantees/1'], novation: {...nv.CONTRACT}, guarantees: {supported_protocols: supported}});
    }
    const people = Object.keys(IDS).map(h => ({id: IDS[h], handle: h, status: 'active', pubkey: KEYS[h].pubkey}));
    if (p === '/pilot/v1/participants') return jsonResponse(200, people);
    const one = people.find(x => p === `/pilot/v1/participants/${x.id}`);
    if (one) return jsonResponse(200, one);
    if (method === 'POST' && p === '/pilot/v1/guarantees') {
      const {terms: t, terms_hash: h, signature} = body;
      assert.equal(termsHash(t), h);
      assert.ok(textOk(KEYS[who].pubkey, statement('guarantee-offer', h), signature));
      w.g[t.guarantee_id] = {guarantee_id: t.guarantee_id, state: 'offered', terms: t, terms_hash: h, calls: [], offer: {by: IDS[who], signature},
        backer: {id: t.backer.id, handle: 'bob'}, issuer: {id: t.issuer.id, handle: 'alice'}, creditor: {id: t.creditor.id, handle: 'charlie'}};
      return jsonResponse(201, view(w.g[t.guarantee_id], who));
    }
    const parts = p.split('/'), g = w.g[parts[4]];
    if (g && method === 'GET' && parts.length === 5) return jsonResponse(200, view(g, who));
    if (g && method === 'POST' && parts[5] === 'accept') {
      assert.ok(textOk(KEYS[who].pubkey, statement('guarantee-accept', g.terms_hash), body.signature));
      g.state = 'active';
      return jsonResponse(200, view(g, who));
    }
    return jsonResponse(404, {error: 'not_found', message: `${method} ${p}`});
  };
  return w;
}

function make(w, who) {
  const k = KEYS[who];
  const store = new MemoryStore({state: {server: SERVER, participant_id: IDS[who], pubkey: k.pubkey, network: TESTNET, issued: {},
    pins: {tracker_nft_id: NFT, denomination: 'erg'}}, secret: bytesToHex(k.secret), token: `vpa_${who}`});
  const client = new Client({store, server: SERVER, fetch: w.fetchFor(who), now: () => NOW});
  return {client, agent: new ValunAgent(client, {now: () => NOW, processConsents: false})};
}

const offer = (w, more = {}) => make(w, 'bob').client.offerGuarantee({issuerId: IDS.alice, creditorId: IDS.charlie, cap: 30_000_000,
  dueInHours: 0, ...more});
const code = async (promise) => promise.then(() => 'resolved', e => { if (!(e instanceof ValunError)) throw e; return e.code; });

test('the /3 terms sign the backing level, collateral reference and fee; without them the terms are as before', async () => {
  const w = world();
  const gid = (await offer(w, shared({suretyFee: fee(50)}))).guarantee_id;
  const t = w.g[gid].terms;
  assert.deepEqual([t.protocol, t.scope, t.covers], [GUARANTEE_PROTOCOL_V3, 'creditor', 'issuer_debt_to_creditor']);
  assert.deepEqual([t.backing_level, t.collateral_ref, t.surety_fee], ['shared_reserve', REF, fee(50)]);
  assert.equal(suretyFeeAmount(t), 150_000);
  assert.equal(suretyFeeAmount({cap: {amount: 1_000_001}, surety_fee: fee(50)}), 5001);
  assert.equal(suretyFeeAmount({cap: {amount: Number.MAX_SAFE_INTEGER}, surety_fee: fee(10000)}), Number.MAX_SAFE_INTEGER);
  assert.deepEqual(suretyProblems(t, TESTNET, 'nanoERG'), []);
  // snake_case aliases, both scopes, and no fee given.
  const p = w.g[(await offer(w, {backing_level: 'promise_only', scope: 'current_holder_of_deal', originDealId: 'vd_' + '6a'.repeat(8)})).guarantee_id].terms;
  assert.deepEqual([p.protocol, p.scope, p.allocation, p.collateral_ref, p.surety_fee], [GUARANTEE_PROTOCOL_V3, 'current_holder_of_deal', 'fifo', null, fee(0)]);
  const v1 = w.g[(await offer(w)).guarantee_id].terms;
  assert.equal(v1.protocol, 'valun-guarantee/1');
  for (const k of ['scope', 'backing_level', 'collateral_ref', 'surety_fee']) assert.equal(k in v1, false, k);
  assert.deepEqual([...GUARANTEE_BACKING_LEVELS], ['promise_only', 'shared_reserve']);
});

test('malformed /3 fields and a server without /3 sign nothing', async () => {
  const w = world();
  for (const more of [{backingLevel: 'dedicated_box', collateralRef: {...REF, encumbrance_mode: 'exclusive'}}, {collateralRef: {...REF}},
    {suretyFee: fee()}, {backingLevel: 'promise_only', collateralRef: {...REF}}, {backingLevel: 'shared_reserve'},
    shared({collateralRef: {...REF, chain: 'ergo-mainnet'}}), shared({collateralRef: {...REF, extra: 1}}),
    shared({collateralRef: {...REF, box_id: 'AB'.repeat(32)}}), shared({collateralRef: {...REF, verified_height: 0}}),
    shared({suretyFee: fee(10001)}), shared({suretyFee: {...fee(), extra: 1}}), shared({suretyFee: {...fee(), payer: 'alice'}}),
    shared({suretyFee: {bps_or_flat: {type: 'flat', amount: 1, unit: 'PC'}, payer: IDS.alice, paid_deal_id: null}})]) {
    assert.equal(await code(offer(w, more)), 'bad_arguments', JSON.stringify(more));
  }
  assert.equal(await code(offer(world({supported: ['valun-guarantee/1', 'valun-guarantee/2']}), shared())), 'feature_unavailable');
  assert.deepEqual(w.g, {});
});

test('a creditor checks the signed /3 fields, and never signs a fee on itself unasked', async () => {
  const w = world();
  const gid = (await offer(w, shared({suretyFee: fee(100, 'charlie')}))).guarantee_id;
  const charlie = make(w, 'charlie');
  const view = w.view(w.g[gid], 'charlie');
  assert.equal((await charlie.client.verifyGuarantee(view, 'creditor')).role, 'creditor');
  const tampered = structuredClone(view);
  tampered.terms.collateral_ref.box_id = 'ee'.repeat(32);
  assert.equal(await code(charlie.client.verifyGuarantee(tampered)), 'hash_mismatch');
  for (const patch of [{backing_level: 'dedicated_box'}, {collateral_ref: null}, {surety_fee: {}}, {protocol: 'valun-guarantee/2'}]) {
    const g = structuredClone(view);
    Object.assign(g.terms, patch);
    g.terms_hash = termsHash(g.terms);
    g.offer.signature = signText(KEYS.bob, statement('guarantee-offer', g.terms_hash));
    assert.equal(await code(charlie.client.verifyGuarantee(g)), 'bad_terms', JSON.stringify(patch));
  }
  await assert.rejects(charlie.client.acceptGuarantee(gid), e => e.code === 'fee_commitment' && e.message.includes('300000 nanoERG'));
  const r = await charlie.agent.callSafe('valun_respond_guarantee', {guarantee_id: gid, action: 'accept'});
  assert.equal(r.error, 'fee_commitment');
  assert.equal(w.g[gid].state, 'offered');
  assert.equal(w.log.some(c => c.endsWith('/accept')), false, 'nothing was sent');
  assert.equal((await charlie.client.acceptGuarantee(gid, {acceptFee: true})).state, 'active');
});

test('the approval shows what is signed; the briefs never claim a lock; /1 and /2 read as promise_only', async () => {
  const w = world();
  const args = {issuer: 'alice', creditor: 'charlie', cap: 30_000_000, due_in_hours: 0, backing_level: 'shared_reserve', collateral_ref: {...REF},
    surety_fee: fee(50)};
  const p = await make(w, 'bob').agent.prepare('valun_offer_guarantee', args);
  assert.ok(p.text.includes(`backing level shared_reserve: names reserve box ${REF.box_id} (50000000 nanoERG`), p.text);
  assert.ok(p.text.includes('at height 674000). It is NOT locked for this guarantee'), p.text);
  assert.ok(p.text.includes('(50 bps of the cap), signed as payable to you by alice; Valun collects nothing'), p.text);
  const out = await make(w, 'bob').agent.call('valun_offer_guarantee', p.args);
  const brief = out.guarantee;
  assert.deepEqual([brief.backing_level, brief.collateral_ref, brief.surety_fee, brief.fee_payment_status], ['shared_reserve', REF, fee(50), 'unverified']);
  assert.deepEqual([brief.collateral_observation.available_amount, brief.collateral_observation.exclusively_locked], [null, 0]);
  const one = await make(w, 'charlie').agent.call('valun_guarantees', {guarantee_id: brief.guarantee_id});
  assert.equal(one.checked_by_your_client.live_collateral_proven_offline, false);
  for (const [k, v] of [['backing_level', 'dedicated_box'], ['collateral_ref', 'ab'.repeat(32)], ['surety_fee', 5]]) {
    const r = await make(w, 'bob').agent.callSafe('valun_offer_guarantee', {...args, [k]: v});
    assert.equal(r.error, 'bad_arguments', `${k}: ${r.message}`);
    assert.ok(r.message.includes(k), r.message);
  }

  const gid = (await offer(w)).guarantee_id;
  const view = w.view(w.g[gid], 'charlie');
  assert.equal(guaranteeBrief(view).backing_level, 'promise_only');
  assert.equal('backing_level' in guaranteeBrief({...view, terms: undefined}), false);
  const waiting = guaranteesWaiting({to_answer: [{guarantee_id: gid, backing_level: 'shared_reserve'}, {guarantee_id: gid}]});
  assert.deepEqual(waiting.to_answer.map(x => x.backing_level ?? null), ['shared_reserve', null]);
});

test('receipts know portable_guarantee_v3, and no offline result claims live collateral', () => {
  assert.ok(NOTE_RECEIPT_BACKING.includes('portable_guarantee_v3'));
  assert.equal(verifyNoteReceipt({}).live_collateral_proven_offline, false);
});
