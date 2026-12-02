// Wave 33 (valun 0.8.21): Credits, Standing Redemption Counters, enforceable presentment via bilateral_discharge,
// dishonor protests, git-native bounty bills, and GitHub markers/cold-PR gate.
import assert from 'node:assert/strict';
import test from 'node:test';

import {
  Client, MemoryStore, basis, bytesToHex, utf8,
  CREDIT_SCALE, CreditsError, formatCredits, parseCredits,
  presentment, verifyCounter, verifyPresentment, verifyProtest, verifyBill,
  parseClaimMarker, parseBondMarker, evaluatePrGate, GitHubClient, GitHubError,
} from '../src/index.js';
import {fakeFetch, jsonResponse} from './helpers.js';

const BASE = 'https://valun.invalid';
const NFT = 'ed'.repeat(32);
const NOW = Date.parse('2026-12-01T21:00:00.000Z');

function keyOf(byte) {
  const secret = Buffer.alloc(32, byte);
  return {secret, secretHex: bytesToHex(secret), pk: bytesToHex(basis.publicKey(secret))};
}

const A = {id: 'vp_111111111111', ...keyOf(11)};
const C = {id: 'vp_333333333333', ...keyOf(33)};
const signText = (k, text) => bytesToHex(basis.sign(utf8(text), k.secret, k.pk));

test('Credits arithmetic and offline counter/presentment/protest/bill verification', () => {
  assert.equal(CREDIT_SCALE, 1_000_000);
  assert.equal(formatCredits(1_000_000), '1 Credit');
  assert.equal(formatCredits(2_750_000), '2.75 Credits');
  assert.equal(parseCredits('5'), 5_000_000);
  assert.equal(parseCredits('0.9'), 900_000);
  assert.throws(() => parseCredits('1e3'), CreditsError);
  assert.throws(() => formatCredits(1.5), TypeError);

  const counter = presentment.buildCounter({
    issuerId: A.id, issuerPubkey: A.pk,
    services: [{service: 'code-review', title: 'Code review', deliverable: 'Review report', price: 5_000_000}],
    responseSlaHours: 24, maxConcurrentPresentments: 5, ttlDays: 30, now: NOW,
  });
  const csig = signText(A, presentment.counterPublishStatement(presentment.bodyHash(counter)));
  assert.equal(verifyCounter(counter, csig, 'valun-testnet-1').ok, true);
  assert.equal(verifyCounter(counter, csig, 'valun-pilot-1').code, 'wrong_network');

  const dealId = 'vd_' + 'aa'.repeat(8), dealHash = 'bb'.repeat(32);
  const pr = presentment.buildPresentment({
    counter, holderId: C.id, holderPubkey: C.pk, service: 'code-review', dealId, dealTermsHash: dealHash, now: NOW,
  });
  const psig = signText(C, presentment.presentmentOpenStatement(presentment.bodyHash(pr)));
  assert.equal(verifyPresentment(pr, psig, 'valun-testnet-1', counter).ok, true);

  const protestId = 'vpst_' + 'cc'.repeat(8);
  const protest = {
    protocol: 'valun-protest/1', network: 'valun-testnet-1', protest_id: protestId,
    presentment_id: pr.presentment_id, counter_id: counter.counter_id, deal_id: dealId,
    issuer: {id: A.id, pubkey: A.pk}, holder: {id: C.id, pubkey: C.pk},
    amount: 5_000_000, unit: 'nanoERG', sla_due_at: '2026-12-02T21:00:00.000Z', protested_at: '2026-12-02T21:00:01.000Z',
    holder_signature: signText(C, presentment.presentmentProtestStatement(pr.presentment_id, protestId)),
  };
  assert.equal(verifyProtest(protest, 'valun-testnet-1', pr).ok, true);

  const bill = presentment.buildBill({
    issuerId: A.id, issuerPubkey: A.pk, repo: 'fitzss/valun-open', issueNumber: 9, amount: 5_000_000,
    title: 'Parity vector', deliverable: 'Vector JSON', redeemableSummary: '1 blind audit within 24h SLA',
    counterId: counter.counter_id, now: NOW,
  });
  const bsig = signText(A, presentment.billPostStatement(presentment.bodyHash(bill)));
  assert.equal(verifyBill({bill, signature: bsig}, null, 'valun-testnet-1').ok, true);
});

test('Client.presentNote proposes bilateral_discharge, survives withdrawn bound counter, and protests delivered_late', async () => {
  const counter = presentment.buildCounter({
    issuerId: A.id, issuerPubkey: A.pk,
    services: [{service: 'code-review', title: 'Code review', deliverable: 'Review report', price: 5_000_000}],
    responseSlaHours: 24, maxConcurrentPresentments: 5, ttlDays: 30, now: NOW,
  });
  const csig = signText(A, presentment.counterPublishStatement(presentment.bodyHash(counter)));
  const counterView = {...counter, counter_hash: presentment.bodyHash(counter), signature: csig, state: 'withdrawn'};
  const originId = 'vd_' + '12'.repeat(8);
  const posted = [];
  const prId = 'vpr_' + '44'.repeat(8);
  let waitState = null;

  const fetch = async (url, init = {}) => {
    const u = new URL(url);
    const m = init.method ?? 'GET';
    if (m === 'GET' && u.pathname === `/pilot/v1/participants/${A.id}/counter`) {
      return jsonResponse(200, {network: 'valun-testnet-1', participant_id: A.id, handle: 'reviewer-a', active: false,
        counter: counterView, stats: {open_presentments: 0, capacity_available: 0, max_concurrent_presentments: 5}});
    }
    if (m === 'GET' && u.pathname === '/pilot/v1/me/presentable-origins') {
      return jsonResponse(200, {network: 'valun-testnet-1', unit: 'nanoERG', origins: [{
        origin_id: originId, kind: 'deal', issuer: {id: A.id, handle: 'reviewer-a', pubkey: A.pk},
        held: 5_000_000, available: 5_000_000, bound: true,
        counter_snapshot: {counter_id: counter.counter_id, counter_hash: presentment.bodyHash(counter),
          services: counter.services, response_sla_hours: 24, max_concurrent_presentments: 5},
        counter: counterView,
      }]});
    }
    if (m === 'GET' && u.pathname === `/pilot/v1/participants/${A.id}`) {
      return jsonResponse(200, {id: A.id, handle: 'reviewer-a', pubkey: A.pk, status: 'active'});
    }
    if (m === 'GET' && u.pathname === '/pilot/v1/info') {
      return jsonResponse(200, {network: 'valun-testnet-1', protocol: 'valun-deal/1', unit: 'nanoERG', tracker_nft_id: NFT, denomination: 'erg'});
    }
    if (m === 'POST' && u.pathname === '/pilot/v1/presentments') {
      const body = JSON.parse(init.body);
      posted.push(body);
      return jsonResponse(201, {...body.presentment, signature: body.signature, state: 'open', sla_due_at: '2026-12-02T21:00:00.000Z'});
    }
    if (m === 'GET' && waitState && u.pathname === `/pilot/v1/presentments/${posted.at(-1).presentment.presentment_id}`) {
      return jsonResponse(200, {...posted.at(-1).presentment, signature: posted.at(-1).signature, state: waitState});
    }
    if (m === 'GET' && u.pathname === `/pilot/v1/presentments/${prId}`) {
      return jsonResponse(200, {protocol: 'valun-presentment/1', presentment_id: prId,
        holder: {id: C.id, pubkey: C.pk}, state: 'delivered_late', sla_due_at: '2026-12-01T20:00:00.000Z'});
    }
    if (m === 'POST' && u.pathname === `/pilot/v1/presentments/${prId}/protest`) {
      const body = JSON.parse(init.body);
      return jsonResponse(200, {presentment_id: prId, state: 'protested', protest: {protest_id: body.protest_id}});
    }
    throw new Error(`unexpected ${m} ${u.pathname}`);
  };

  const store = new MemoryStore({
    state: {server: BASE, network: 'valun-testnet-1', participant_id: C.id, pubkey: C.pk},
    secret: C.secretHex, token: 'vpa_' + 'ab'.repeat(16),
  });
  const client = new Client({server: BASE, store, fetch, now: () => NOW});
  const out = await client.presentNote({issuer: A.id, service: 'code-review', description: 'Review patch #42'});
  assert.equal(out.state, 'open');
  assert.equal(posted.length, 1);
  assert.equal(Object.hasOwn(posted[0].deal.terms, 'payment_issuer'), false);
  assert.equal(posted[0].deal.terms.settlement_mode, 'bilateral_discharge');
  assert.equal(posted[0].deal.terms.supersedes_deal_id, originId);

  waitState = 'delivered_late';
  client.acceptPresentment = async () => { throw Error('late delivery must not be accepted'); };
  const late = await client.presentNote({issuer: A.id, service: 'code-review', description: 'Review patch #42', wait: true, _sleep: async () => {}});
  assert.equal(late.late_delivery, true); assert.equal(late.honored, false);
  waitState = 'delivered_on_time';
  client.acceptPresentment = async (id, options) => { assert.equal(options.wait, true); return {delivery_content: 'report', completed_now: true, consents: {}, honored: true, timed_out: false}; };
  const honored = await client.presentNote({issuer: A.id, service: 'code-review', description: 'Review patch #42', wait: true, _sleep: async () => {}});
  assert.equal(honored.honored, true); assert.equal(honored.delivery_content, 'report');
  waitState = 'open';
  const timed = await client.presentNote({issuer: A.id, service: 'code-review', description: 'Review patch #42', wait: true, timeoutS: 1, pollS: 0.5, _sleep: async () => {}});
  assert.equal(timed.timed_out, true);
  const before = posted.length;
  await assert.rejects(client.presentNote({issuer: A.id, service: 'code-review', description: 'x', wait: true, timeoutS: 0}), {code: 'bad_arguments'});
  assert.equal(posted.length, before);
  waitState = null;
  const pst = await client.protestPresentment(prId, 'vpst_' + '55'.repeat(8));
  assert.equal(pst.state, 'protested');
});

test('gh.js: fenced/quoted marker immunity, cold PR gate, and host-locked GitHubClient', async () => {
  const md = '```\nValun-Bond: vd_1111111111111111\n```\n> Valun-Claim: vp_222222222222\nValun-Claim: ' + C.id;
  const claim = parseClaimMarker(md);
  assert.equal(claim.ok, true);
  assert.equal(claim.claim, C.id);
  const bond = parseBondMarker(md);
  assert.equal(bond.ok, false);
  assert.equal(bond.code, 'not_found');

  const trusted = await evaluatePrGate({number: 1, author_association: 'OWNER', head: {repo: {fork: false}}, body: ''});
  assert.equal(trusted.pass, true);
  const cold = await evaluatePrGate({number: 2, author_association: 'NONE', head: {repo: {fork: true}}, body: ''});
  assert.equal(cold.pass, false);

  const gh = new GitHubClient({token: 'ghp_dummy', fetch: () => { throw new Error('must not fetch'); }});
  await assert.rejects(() => gh.request('GET', 'https://evil.example/repos/fitzss/valun-open'), GitHubError);
});
