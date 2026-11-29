// Fix inbox #215: active guarantees survive backer key revocation (pubkey: null) and rotation (K2 != K1),
// while unaccepted offers still require the backer's registered key. Surfaces backer_key_revoked, backer_key_rotated,
// keys_as_agreed and warning on guarantee tool outputs.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  Client, MemoryStore, NETWORK, PILOT_DENOMINATION, PROTOCOL, ValunAgent, ValunError, basis, bytesToHex, statement, termsHash, utf8,
} from '../src/index.js';
import * as nv from '../src/novation.js';
import {jsonResponse, testKey} from './helpers.js';

const SERVER = 'https://valun.invalid';
const NFT = '6869a94d5e9f95ac25e73164f9a4e9fe57d710c0794dfa13367ca2d96353a0fa';
const key = label => { const secret = testKey(label); return {secret, pubkey: bytesToHex(basis.publicKey(secret))}; };
const BOB = key('test/g-bob'), BOB2 = key('test/g-bob-k2'), ALICE = key('test/g-alice'), CHARLIE = key('test/g-charlie');
const IDS = {bob: 'vp_b0b0b0b0b0b0', alice: 'vp_a1a1a1a1a1a1', charlie: 'vp_c3c3c3c3c3c3'};
const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const textOk = (pub, text, sig) => basis.verifyHex(sig, utf8(text), pub);

function world() {
  const w = {g: {}, tracker: {}, owed: 0, keys: {bob: BOB, alice: ALICE, charlie: CHARLIE},
    statuses: {bob: 'active', alice: 'active', charlie: 'active'}, viewPatch: {}};
  const view = (g, who) => {
    const claimed = g.calls.filter(c => ['open', 'issuing', 'failed', 'honored'].includes(c.state)).reduce((s, c) => s + c.amount, 0);
    const honored = g.calls.filter(c => c.state === 'honored').reduce((s, c) => s + c.amount, 0);
    const role = ['backer', 'issuer', 'creditor'].find(r => g.terms[r].id === IDS[who]) ?? null;
    const callableNow = g.state === 'active' && !g.calls.some(c => ['open', 'failed'].includes(c.state))
      ? Math.max(0, Math.min(g.terms.cap.amount - claimed, w.owed - claimed)) : 0;
    return structuredClone({...g, your_role: role, claimed, honored, issuer_owes_creditor: w.owed,
      honor_within_hours: g.terms.honor_within_hours, callable_now: callableNow, ...w.viewPatch});
  };
  w.fetchFor = who => async (url, init = {}) => {
    const u = new URL(url), p = u.pathname, method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : null;
    if (method === 'GET' && p === '/pilot/v1/info') {
      return jsonResponse(200, {network: NETWORK, protocol: PROTOCOL, unit: 'PC', tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
        features: ['bound_notes/1', 'circulation/1', 'guarantees/1'], novation: {...nv.CONTRACT}});
    }
    if (method === 'GET' && p === '/pilot/v1/participants') {
      return jsonResponse(200, Object.keys(IDS).map(h => ({id: IDS[h], handle: h, status: w.statuses[h], pubkey: w.keys[h]?.pubkey ?? null})));
    }
    for (const h of Object.keys(IDS)) {
      if (method === 'GET' && p === `/pilot/v1/participants/${IDS[h]}`) {
        return jsonResponse(200, {id: IDS[h], handle: h, status: w.statuses[h], pubkey: w.keys[h]?.pubkey ?? null});
      }
    }
    if (method === 'POST' && p === '/pilot/v1/guarantees') {
      const {terms: t, terms_hash: h, signature} = body;
      assert.equal(termsHash(t), h);
      assert.ok(textOk(w.keys[who].pubkey, statement('guarantee-offer', h), signature));
      const g = {guarantee_id: t.guarantee_id, state: 'offered', terms: t, terms_hash: h, calls: [],
        offer: {by: IDS[who], signature}, backer: {id: t.backer.id, handle: 'bob'},
        issuer: {id: t.issuer.id, handle: 'alice'}, creditor: {id: t.creditor.id, handle: 'charlie'}};
      w.g[g.guarantee_id] = g;
      return jsonResponse(201, view(g, who));
    }
    const parts = p.split('/');
    if (parts.length >= 5 && parts[3] === 'guarantees' && w.g[parts[4]]) {
      const g = w.g[parts[4]], h = g.terms_hash, rest = parts.slice(5);
      if (method === 'GET' && rest.length === 0) return jsonResponse(200, view(g, who));
      if (method === 'POST' && rest.length === 1 && rest[0] === 'accept') {
        assert.ok(textOk(w.keys[who].pubkey, statement('guarantee-accept', h), body.signature));
        g.state = 'active';
        return jsonResponse(200, view(g, who));
      }
      if (method === 'POST' && rest.length === 1 && rest[0] === 'calls') {
        assert.ok(textOk(w.keys[who].pubkey, statement('guarantee-call', h, body.call_id, String(body.amount)), body.signature));
        g.calls.push({call_id: body.call_id, amount: body.amount, state: 'open', signature: body.signature,
          honor_by: '2099-01-01T00:00:00.000Z', overdue: false});
        return jsonResponse(201, view(g, who));
      }
      if (rest.length === 3 && rest[0] === 'calls' && ['note-template', 'honor'].includes(rest[2])) {
        const c = g.calls.find(x => x.call_id === rest[1]);
        const bKey = w.keys.bob, cKey = w.keys.charlie;
        const pair = `${bKey.pubkey}>${cKey.pubkey}`;
        const cur = w.tracker[pair] ?? null;
        if (method === 'GET') {
          const ts = (NOW - 1500) - (((NOW - 1500 - 997) % 1000 + 1000) % 1000);
          const prior = cur ? cur.total : 0;
          return jsonResponse(200, {guarantee_id: g.guarantee_id, call_id: c.call_id, terms_hash: h, amount: c.amount,
            issuer_pubkey: bKey.pubkey, recipient_pubkey: cKey.pubkey, prior_total: prior, total: prior + c.amount,
            timestamp: ts, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, message_hex: '00',
            prior_note: cur ? {...cur} : null, prior_timestamp: cur ? cur.timestamp : 0, prior_message_hex: '00'});
        }
        const n = body.credit_note;
        assert.ok(textOk(bKey.pubkey, statement('guarantee-honor', h, c.call_id, String(c.amount)), body.signature));
        assert.ok(basis.verifyHex(n.signature, nv.message(bKey.pubkey, cKey.pubkey, n.total, n.timestamp, NFT, PILOT_DENOMINATION), bKey.pubkey));
        c.state = 'honored';
        w.tracker[pair] = {total: n.total, timestamp: n.timestamp, signature: n.signature};
        return jsonResponse(200, view(g, who));
      }
    }
    return jsonResponse(404, {error: 'not_found', message: `${method} ${p}`});
  };
  return w;
}

function makeAgent(w, who, keyOverride = null) {
  const k = keyOverride ?? w.keys[who];
  const store = new MemoryStore({state: {server: SERVER, participant_id: IDS[who], pubkey: k.pubkey, issued: {},
    pins: {tracker_nft_id: NFT, denomination: PILOT_DENOMINATION}}, secret: bytesToHex(k.secret), token: `vpa_${who}`});
  const c = new Client({store, server: SERVER, fetch: w.fetchFor(who), now: () => NOW});
  return {client: c, agent: new ValunAgent(c, {now: () => NOW, processConsents: false})};
}

test('fix inbox #215: active guarantee survives backer key revoke (pubkey: null) and backer key rotation (K2 != K1)', async () => {
  // 1. Unaccepted offer still requires backer's active registered key:
  const w0 = world();
  const gid0 = (await makeAgent(w0, 'bob').client.offerGuarantee({issuerId: IDS.alice, creditorId: IDS.charlie, cap: 5, dueInHours: 0})).guarantee_id;
  w0.keys.bob = null; w0.statuses.bob = 'awaiting_agent';
  await assert.rejects(makeAgent(w0, 'charlie').client.acceptGuarantee(gid0), e => e instanceof ValunError && e.code === 'counterparty_inactive');
  w0.keys.bob = BOB2; w0.statuses.bob = 'active';
  await assert.rejects(makeAgent(w0, 'charlie').client.acceptGuarantee(gid0), e => e instanceof ValunError && e.code === 'wrong_key');

  // 2. Accepted guarantee, backer revokes key: creditor can inspect and call!
  const w = world();
  const {agent: bob1} = makeAgent(w, 'bob');
  const {agent: charlie} = makeAgent(w, 'charlie');
  const gid = (await bob1.call('valun_offer_guarantee', {issuer: 'alice', creditor: 'charlie', cap: 5, due_in_hours: 0})).guarantee.guarantee_id;
  await charlie.call('valun_respond_guarantee', {guarantee_id: gid, action: 'accept'});
  w.owed = 4;
  w.keys.bob = null; w.statuses.bob = 'awaiting_agent';
  w.viewPatch = {backer_key_revoked: true, keys_as_agreed: false, warning: 'backer revoked its agent key'};

  const one = await charlie.call('valun_guarantees', {guarantee_id: gid});
  assert.equal(one.checked_by_your_client.backer_signature_valid, true);
  assert.equal(one.backer_key_revoked, true);
  assert.equal(one.keys_as_agreed, false);
  assert.equal(one.warning, 'backer revoked its agent key');

  const called = await charlie.call('valun_call_guarantee', {guarantee_id: gid});
  assert.deepEqual(called.guarantee.calls.map(c => c.amount), [4]);
  assert.equal(called.backer_key_revoked, true);
  assert.equal(called.warning, 'backer revoked its agent key');

  // 3. Backer re-enrolls new key K2 != K1: backer honors under K2 and creditor can keep calling!
  w.keys.bob = BOB2; w.statuses.bob = 'active';
  w.viewPatch = {backer_key_rotated: true, keys_as_agreed: false, warning: 'backer rotated its agent key'};
  const {agent: bob2} = makeAgent(w, 'bob', BOB2);
  const p = await bob2.prepare('valun_respond_guarantee', {guarantee_id: gid, action: 'honor'});
  assert.match(p.text, /ISSUE A NOTE of 4 PC to charlie/);
  const honored = await bob2.call('valun_respond_guarantee', p.args);
  assert.deepEqual(honored.guarantee.calls.map(c => c.state), ['honored']);
  assert.equal(honored.backer_key_rotated, true);
  assert.equal(honored.keys_as_agreed, false);
  assert.equal(honored.warning, 'backer rotated its agent key');
  assert.ok(`${BOB2.pubkey}>${CHARLIE.pubkey}` in w.tracker);

  w.owed = 6;
  const called2 = await charlie.call('valun_call_guarantee', {guarantee_id: gid});
  assert.deepEqual(called2.guarantee.calls.map(c => c.amount), [4, 1]);
});
