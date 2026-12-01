// Fix inbox #195(b): valun-guarantee/2 opt-in current-holder guarantee cover across transfers and splits.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  Client, MemoryStore, NETWORK, PILOT_DENOMINATION, PROTOCOL, ValunAgent, ValunError, basis, bytesToHex, statement, termsHash, utf8,
} from '../src/index.js';
import {guaranteesWaiting} from '../src/agent.js';
import * as nv from '../src/novation.js';
import {jsonResponse, testKey} from './helpers.js';

const SERVER = 'https://valun.invalid';
const NFT = '6869a94d5e9f95ac25e73164f9a4e9fe57d710c0794dfa13367ca2d96353a0fa';
const ORIGIN = 'vd_' + '9'.repeat(16);
const key = label => { const secret = testKey(label); return {secret, pubkey: bytesToHex(basis.publicKey(secret))}; };
const BOB = key('test/g-bob'), ALICE = key('test/g-alice'), CHARLIE = key('test/g-charlie'), DAVE = key('test/g-dave');
const IDS = {bob: 'vp_b0b0b0b0b0b0', alice: 'vp_a1a1a1a1a1a1', charlie: 'vp_c3c3c3c3c3c3', dave: 'vp_d4d4d4d4d4d4'};
const NOW = Date.parse('2026-11-28T12:00:00.000Z');
const textOk = (pub, text, sig) => basis.verifyHex(sig, utf8(text), pub);
const signText = (k, text) => bytesToHex(basis.sign(utf8(text), k.secret, k.pubkey));

function world() {
  const w = {
    g: {}, tracker: {}, deals: {}, owed: 0,
    keys: {bob: BOB, alice: ALICE, charlie: CHARLIE, dave: DAVE},
    statuses: {bob: 'active', alice: 'active', charlie: 'active', dave: 'active'},
    holderCovered: {}, releasedHolders: new Set(), omitCallHolder: false, templatePatch: {},
  };
  const view = (g, who) => {
    const claimed = g.calls.filter(c => ['open', 'issuing', 'failed', 'honored'].includes(c.state)).reduce((s, c) => s + c.amount, 0);
    const honored = g.calls.filter(c => c.state === 'honored').reduce((s, c) => s + c.amount, 0);
    const portable = g.terms.protocol === 'valun-guarantee/2' && g.terms.scope === 'current_holder_of_deal';
    let role = ['backer', 'issuer', 'creditor'].find(r => g.terms[r].id === IDS[who]) ?? null;
    if (role === null && portable && Object.hasOwn(w.holderCovered, who)) role = 'holder';
    let callableNow;
    const extra = {};
    if (portable) {
      const covered = w.releasedHolders.has(who) ? 0 : (w.holderCovered[who] ?? (role === 'creditor' ? w.owed : 0));
      const claimedByWho = g.calls.filter(c => c.by === IDS[who] && ['open', 'issuing', 'failed', 'honored'].includes(c.state))
        .reduce((s, c) => s + c.amount, 0);
      callableNow = g.state === 'active' && ['creditor', 'holder'].includes(role)
        && !g.calls.some(c => ['open', 'failed'].includes(c.state) && c.by === IDS[who])
        ? Math.max(0, Math.min(g.terms.cap.amount - claimed, covered - claimedByWho)) : 0;
      Object.assign(extra, {
        scope: g.terms.scope, origin_deal_id: g.terms.origin_deal_id, follows_note_transfers: true,
        portable_backing: {scope: 'current_holder_of_deal', origin_deal_id: g.terms.origin_deal_id, allocation: 'fifo'},
      });
      if (['creditor', 'holder'].includes(role)) extra.your_covered_units = covered;
    } else {
      callableNow = g.state === 'active' && !g.calls.some(c => ['open', 'failed'].includes(c.state))
        ? Math.max(0, Math.min(g.terms.cap.amount - claimed, w.owed - claimed)) : 0;
    }
    return structuredClone({...g, your_role: role, claimed, honored, issuer_owes_creditor: w.owed,
      honor_within_hours: g.terms.honor_within_hours, callable_now: callableNow, ...extra});
  };
  w.view = view;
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
    for (const [did, dv] of Object.entries(w.deals)) {
      if (method === 'GET' && p === `/pilot/v1/deals/${did}`) return jsonResponse(200, structuredClone(dv));
    }
    if (method === 'GET' && p === '/pilot/v1/guarantees') {
      return jsonResponse(200, Object.values(w.g).filter(g => ['backer', 'issuer', 'creditor'].some(r => g.terms[r].id === IDS[who])
        || (g.terms.scope === 'current_holder_of_deal' && Object.hasOwn(w.holderCovered, who))).map(g => view(g, who)));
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
      if (method === 'POST' && rest.length === 1 && ['accept', 'release'].includes(rest[0])) {
        const kind = rest[0] === 'accept' ? 'guarantee-accept' : 'guarantee-release';
        assert.ok(textOk(w.keys[who].pubkey, statement(kind, h), body.signature));
        if (rest[0] === 'release' && g.terms.scope === 'current_holder_of_deal' && IDS[who] !== g.terms.creditor.id) {
          w.releasedHolders.add(who);
        } else {
          g.state = rest[0] === 'accept' ? 'active' : 'released';
        }
        return jsonResponse(200, view(g, who));
      }
      if (method === 'POST' && rest.length === 1 && rest[0] === 'calls') {
        assert.ok(textOk(w.keys[who].pubkey, statement('guarantee-call', h, body.call_id, String(body.amount)), body.signature));
        const entry = {call_id: body.call_id, amount: body.amount, state: 'open', signature: body.signature, by: IDS[who],
          honor_by: '2099-01-01T00:00:00.000Z', overdue: false};
        if (g.terms.scope === 'current_holder_of_deal' && !w.omitCallHolder) entry.holder = {id: IDS[who], handle: who};
        g.calls.push(entry);
        return jsonResponse(201, view(g, who));
      }
      if (rest.length === 3 && rest[0] === 'calls' && ['note-template', 'honor'].includes(rest[2])) {
        const c = g.calls.find(x => x.call_id === rest[1]);
        const bKey = w.keys.bob;
        const callerHandle = Object.keys(IDS).find(k => IDS[k] === c.by) ?? 'charlie';
        const rKey = w.keys[callerHandle];
        const pair = `${bKey.pubkey}>${rKey.pubkey}`;
        const cur = w.tracker[pair] ?? null;
        if (method === 'GET') {
          let ts = (NOW - 1500) - (((NOW - 1500 - 997) % 1000 + 1000) % 1000);
          while (cur && ts <= cur.timestamp) ts += 1000;
          const prior = cur ? cur.total : 0;
          return jsonResponse(200, {guarantee_id: g.guarantee_id, call_id: c.call_id, terms_hash: h, amount: c.amount,
            issuer_pubkey: bKey.pubkey, recipient_pubkey: rKey.pubkey, prior_total: prior, total: prior + c.amount,
            timestamp: ts, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, message_hex: '00',
            prior_note: cur ? {...cur} : null, prior_timestamp: cur ? cur.timestamp : 0, prior_message_hex: '00',
            ...w.templatePatch});
        }
        const n = body.credit_note;
        assert.ok(textOk(bKey.pubkey, statement('guarantee-honor', h, c.call_id, String(c.amount)), body.signature));
        assert.ok(basis.verifyHex(n.signature, nv.message(bKey.pubkey, rKey.pubkey, n.total, n.timestamp, NFT, PILOT_DENOMINATION), bKey.pubkey));
        c.state = 'honored';
        w.tracker[pair] = {total: n.total, timestamp: n.timestamp, signature: n.signature};
        return jsonResponse(200, view(g, who));
      }
    }
    return jsonResponse(404, {error: 'not_found', message: `${method} ${p}`});
  };
  return w;
}

function makeAgent(w, who) {
  const k = w.keys[who];
  const store = new MemoryStore({state: {server: SERVER, participant_id: IDS[who], pubkey: k.pubkey, issued: {},
    pins: {tracker_nft_id: NFT, denomination: PILOT_DENOMINATION}}, secret: bytesToHex(k.secret), token: `vpa_${who}`});
  const c = new Client({store, server: SERVER, fetch: w.fetchFor(who), now: () => NOW});
  return {client: c, agent: new ValunAgent(c, {now: () => NOW, processConsents: false})};
}

function rehash(g, patch) {
  Object.assign(g.terms, patch);
  g.terms_hash = termsHash(g.terms);
  g.offer.signature = signText(BOB, statement('guarantee-offer', g.terms_hash));
}

test('#195(b): build & verify valun-guarantee/2 portable cover while keeping v1 unchanged by default', async () => {
  const w = world();
  const {client: bobClient, agent: bob} = makeAgent(w, 'bob');
  const {client: charlieClient, agent: charlie} = makeAgent(w, 'charlie');

  // Default (omitted scope, or scope='creditor') stays valun-guarantee/1 unchanged.
  const v1 = await bobClient.offerGuarantee({issuerId: IDS.alice, creditorId: IDS.charlie, cap: 5, dueInHours: 0});
  assert.equal(w.g[v1.guarantee_id].terms.protocol, 'valun-guarantee/1');
  assert.equal('scope' in w.g[v1.guarantee_id].terms, false);

  const v1Cred = await bobClient.offerGuarantee({issuerId: IDS.alice, creditorId: IDS.charlie, cap: 5, dueInHours: 0, scope: 'creditor'});
  assert.equal(w.g[v1Cred.guarantee_id].terms.protocol, 'valun-guarantee/1');
  rehash(w.g[v1Cred.guarantee_id], {protocol: 'valun-guarantee/2', scope: 'creditor'});
  const chkCredV2 = await charlieClient.verifyGuarantee(w.view(w.g[v1Cred.guarantee_id], 'charlie'), 'creditor');
  assert.equal(chkCredV2.terms.protocol, 'valun-guarantee/2');
  assert.equal(chkCredV2.role, 'creditor');

  // Build & offer valun-guarantee/2 portable cover + check approval text.
  const prep = await bob.prepare('valun_offer_guarantee', {
    issuer: 'alice', creditor: 'charlie', cap: 10, due_in_hours: 0,
    scope: 'current_holder_of_deal', origin_deal_id: ORIGIN, note: 'portable cover',
  });
  assert.ok(prep.text.includes(`portable current-holder cover on origin deal ${ORIGIN} (FIFO across transfers, single conserved cap)`));
  const out = await bob.call('valun_offer_guarantee', prep.args);
  const gid = out.guarantee.guarantee_id;
  const t = w.g[gid].terms;
  assert.equal(t.protocol, 'valun-guarantee/2');
  assert.equal(t.scope, 'current_holder_of_deal');
  assert.equal(t.origin_deal_id, ORIGIN);
  assert.equal(t.covers, 'issuer_payment_for_deal');
  assert.equal(t.allocation, 'fifo');
  assert.equal('deals' in t, false);
  assert.equal(out.scope, 'current_holder_of_deal');
  assert.equal(out.origin_deal_id, ORIGIN);
  assert.equal(out.follows_note_transfers, true);

  const acc = await charlie.call('valun_respond_guarantee', {guarantee_id: gid, action: 'accept'});
  assert.equal(acc.guarantee.state, 'active');
  assert.ok(acc.what_happened.includes(`portable current-holder cover on origin deal ${ORIGIN} (FIFO across transfers, single conserved cap)`));
});

test('#195(b): refuses invalid scope/origin_deal_id/deals combinations and tampered terms before signing', async () => {
  const w = world();
  const {agent: bob} = makeAgent(w, 'bob');
  const badCalls = [
    {issuer: 'alice', creditor: 'charlie', cap: 5, due_in_hours: 0, scope: 'current_holder_of_deal'},
    {issuer: 'alice', creditor: 'charlie', cap: 5, due_in_hours: 0, scope: 'creditor', origin_deal_id: ORIGIN},
    {issuer: 'alice', creditor: 'charlie', cap: 5, due_in_hours: 0, scope: 'current_holder_of_deal', origin_deal_id: ORIGIN, deals: ['vd_' + '1'.repeat(16)]},
    {issuer: 'alice', creditor: 'charlie', cap: 5, due_in_hours: 0, scope: 'current_holder_of_deal', origin_deal_id: 'not_vd'},
    {issuer: 'alice', creditor: 'charlie', cap: 5, due_in_hours: 0, scope: 'everyone'},
    {issuer: 'alice', creditor: 'charlie', cap: 5, due_in_hours: 0, unknown_extra: 1},
  ];
  for (const args of badCalls) {
    await assert.rejects(bob.call('valun_offer_guarantee', args), e => e instanceof ValunError && e.code === 'bad_arguments');
  }
  assert.deepEqual(w.g, {});
  // Wave 32 (Boardy #8): origin_deal_id without scope is no longer refused: it is portable deal cover, the default
  const made = await bob.call('valun_offer_guarantee', {issuer: 'alice', creditor: 'charlie', cap: 5, due_in_hours: 0, origin_deal_id: ORIGIN});
  const terms = w.g[made.guarantee.guarantee_id].terms;
  assert.deepEqual([terms.protocol, terms.covers, terms.scope, terms.origin_deal_id, terms.allocation],
    ['valun-guarantee/2', 'issuer_payment_for_deal', 'current_holder_of_deal', ORIGIN, 'fifo']);

  for (const [tamper, code] of [
    [g => { g.terms.origin_deal_id = 'vd_' + '8'.repeat(16); }, 'hash_mismatch'],
    [g => { g.terms.scope = 'creditor'; }, 'hash_mismatch'],
    [g => rehash(g, {origin_deal_id: 'bad'}), 'bad_terms'],
    [g => rehash(g, {covers: 'issuer_debt_to_creditor'}), 'bad_terms'],
    [g => rehash(g, {allocation: 'lifo'}), 'bad_terms'],
    [g => rehash(g, {deals: ['vd_' + '1'.repeat(16)]}), 'bad_terms'],
    [g => rehash(g, {protocol: 'valun-guarantee/1'}), 'bad_terms'],
  ]) {
    const wt = world();
    const {client: b} = makeAgent(wt, 'bob');
    const {client: c} = makeAgent(wt, 'charlie');
    const gid = (await b.offerGuarantee({issuerId: IDS.alice, creditorId: IDS.charlie, cap: 5, dueInHours: 0,
      scope: 'current_holder_of_deal', originDealId: ORIGIN})).guarantee_id;
    tamper(wt.g[gid]);
    await assert.rejects(c.acceptGuarantee(gid), e => e instanceof ValunError && e.code === code);
  }
});

test('#195(b): downstream holder calls and releases, and backer honors to holder pubkey under conserved cap', async () => {
  const w = world();
  const {agent: bob} = makeAgent(w, 'bob');
  const {agent: charlie} = makeAgent(w, 'charlie');
  const {agent: dave} = makeAgent(w, 'dave');

  const gid = (await bob.call('valun_offer_guarantee', {
    issuer: 'alice', creditor: 'charlie', cap: 5, due_in_hours: 0,
    scope: 'current_holder_of_deal', origin_deal_id: ORIGIN,
  })).guarantee.guarantee_id;
  await charlie.call('valun_respond_guarantee', {guarantee_id: gid, action: 'accept'});

  w.owed = 2;
  w.holderCovered = {dave: 3, charlie: 2};
  w.deals[ORIGIN] = {
    id: ORIGIN, status: 'note_issued', your_role: 'payee',
    counterparty: {id: IDS.alice, handle: 'alice'},
    current: null, versions: [], history: [],
    scope: 'current_holder_of_deal', origin_deal_id: ORIGIN,
    your_covered_units: 2, follows_note_transfers: true,
    portable_backing: {guarantee_id: gid, scope: 'current_holder_of_deal', allocation: 'fifo'},
  };

  const dv = await charlie.call('valun_deal', {deal_id: ORIGIN});
  assert.equal(dv.scope, 'current_holder_of_deal');
  assert.equal(dv.origin_deal_id, ORIGIN);
  assert.equal(dv.your_covered_units, 2);
  assert.equal(dv.follows_note_transfers, true);
  assert.equal(dv.portable_backing.guarantee_id, gid);

  const gw = guaranteesWaiting({to_answer: [], to_honor: [], active: [
    {guarantee_id: gid, backer: 'bob', issuer: 'alice', cap: 5, expires_at: 'e', your_role: 'holder', due: true, call_open: false},
  ]});
  assert.deepEqual(gw.due.map(x => x.guarantee_id), [gid]);

  const daveView = await dave.call('valun_guarantees', {guarantee_id: gid});
  assert.equal(daveView.your_role, 'holder');
  assert.equal(daveView.your_covered_units, 3);
  assert.equal(daveView.checked_by_your_client.backer_signature_valid, true);

  const calledDave = await dave.call('valun_call_guarantee', {guarantee_id: gid});
  assert.deepEqual(calledDave.guarantee.calls.map(c => c.amount), [3]);
  assert.equal(calledDave.your_covered_units, 3);
  const cid1 = calledDave.guarantee.calls[0].call_id;

  // Backer refuses a template whose recipient_pubkey is terms.creditor.pubkey instead of dave.pubkey!
  w.templatePatch = {recipient_pubkey: CHARLIE.pubkey};
  await assert.rejects(bob.call('valun_respond_guarantee', {guarantee_id: gid, action: 'honor', call_id: cid1}),
    e => e instanceof ValunError && e.code === 'bad_template');
  w.templatePatch = {};

  // Backer honors dave's call -> note written to bob>dave, not bob>charlie!
  const prepHonor = await bob.prepare('valun_respond_guarantee', {guarantee_id: gid, action: 'honor'});
  assert.match(prepHonor.text, /ISSUE A NOTE of 3 PC to dave/);
  assert.ok(prepHonor.text.includes(`portable current-holder cover on origin deal ${ORIGIN}`));
  const honored1 = await bob.call('valun_respond_guarantee', prepHonor.args);
  assert.equal(honored1.guarantee.calls[0].state, 'honored');
  assert.match(honored1.what_happened, /your note to dave for 3 PC/);
  const davePair = `${BOB.pubkey}>${DAVE.pubkey}`;
  assert.equal(w.tracker[davePair].total, 3);
  assert.equal(`${BOB.pubkey}>${CHARLIE.pubkey}` in w.tracker, false);

  // Directory fallback when holder object is omitted on call + conserved cap check:
  w.holderCovered = {dave: 5, charlie: 2};
  w.omitCallHolder = true;
  const calledDave2 = await dave.call('valun_call_guarantee', {guarantee_id: gid, amount: 2});
  const cid2 = calledDave2.guarantee.calls[1].call_id;
  const honored2 = await bob.call('valun_respond_guarantee', {guarantee_id: gid, action: 'honor', call_id: cid2});
  assert.equal(honored2.guarantee.honored, 5);
  assert.equal(w.tracker[davePair].total, 5);

  w.g[gid].calls.push({
    call_id: 'vgc_' + 'e'.repeat(16), amount: 1, state: 'open', by: IDS.charlie,
    signature: signText(CHARLIE, statement('guarantee-call', w.g[gid].terms_hash, 'vgc_' + 'e'.repeat(16), '1')),
    honor_by: '2099-01-01T00:00:00.000Z', overdue: false,
  });
  await assert.rejects(bob.call('valun_respond_guarantee', {guarantee_id: gid, action: 'honor', call_id: 'vgc_' + 'e'.repeat(16)}),
    e => e instanceof ValunError && e.code === 'exceeds_cap');

  // Downstream holder release relinquishes only dave's cover while guarantee stays active for charlie:
  const w2 = world();
  const {agent: bob2} = makeAgent(w2, 'bob');
  const {agent: charlie2} = makeAgent(w2, 'charlie');
  const {agent: dave2} = makeAgent(w2, 'dave');
  const gid2 = (await bob2.call('valun_offer_guarantee', {
    issuer: 'alice', creditor: 'charlie', cap: 5, due_in_hours: 0,
    scope: 'current_holder_of_deal', origin_deal_id: ORIGIN,
  })).guarantee.guarantee_id;
  await charlie2.call('valun_respond_guarantee', {guarantee_id: gid2, action: 'accept'});
  w2.holderCovered = {dave: 3, charlie: 2};
  const prepRel = await dave2.prepare('valun_respond_guarantee', {guarantee_id: gid2, action: 'release'});
  assert.match(prepRel.text, /relinquish only your own covered units/);
  const rel = await dave2.call('valun_respond_guarantee', prepRel.args);
  assert.equal(rel.your_covered_units, 0);
  assert.equal(rel.guarantee.state, 'active');
  assert.match(rel.what_happened, /other holders' cover is unaffected/);
});
