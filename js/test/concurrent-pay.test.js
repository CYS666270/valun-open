// Fix inbox #201 (offline, real signatures), the JavaScript twin of python/tests/test_agent_circulation.py
// ConcurrentPayWith, against a fake Valun server: two valun_review_delivery accepts at once, both paying with one held
// note. The server gives both transfer templates the same timestamp, so the second meets the write-ahead guard; it signs
// nothing and answers edge_busy with retry_after_seconds, and a spent note answers insufficient_claim.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  Client, MemoryStore, NETWORK, PILOT_DENOMINATION, PROTOCOL, ValunAgent, basis, bytesToHex, sha256Hex, statements,
  termsHash, utf8,
} from '../src/index.js';
import {noNoteError} from '../src/client.js';
import * as nv from '../src/novation.js';
import {jsonResponse, testKey} from './helpers.js';

const SERVER = 'https://valun.invalid';
const NFT = '6869a94d5e9f95ac25e73164f9a4e9fe57d710c0794dfa13367ca2d96353a0fa';
const key = label => { const secret = testKey(label); return {secret, pubkey: bytesToHex(basis.publicKey(secret))}; };
const PEOPLE = {
  vp_a1a1a1a1a1a1: ['alice', key('test/alice')], vp_b0b0b0b0b0b0: ['bob', key('test/bob')], vp_a2a2a2a2a2a2: ['ann', key('test/ann')],
};
const [ME, PAYEE, ISSUER] = Object.keys(PEOPLE);
const pk = id => PEOPLE[id][1].pubkey;
const DEALS = ['vd_' + '1'.repeat(16), 'vd_' + '2'.repeat(16)];
const NOW = Date.parse('2026-11-13T12:10:00.000Z');
const T = NOW - 1500 - ((NOW - 1500 - 999) % 1000);           // the latest timestamp ending in 999 ms, as the server picks
const HELD_TS = NOW - 3_600_000 - 7;
const signText = (id, text) => bytesToHex(basis.sign(utf8(text), PEOPLE[id][1].secret));
const BUSY = 'another payment from this note is being signed right now; nothing was signed for this deal; try again in a '
  + 'moment, or pay with your own note';

/** Me (alice) pays bob 2 PC: proposed by me, accepted and delivered by bob. */
function delivered(did) {
  const terms = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, deal_id: did, version: 1,
    prior_terms_hash: null, nonce: did.slice(3).repeat(2), proposer: ME, payer: {id: ME, pubkey: pk(ME)}, payee: {id: PAYEE, pubkey: pk(PAYEE)},
    service: {title: 'Job', description: 'Do the job.', deliverable: 'text'}, price: {amount: 2, unit: 'PC'},
    consideration: 'credit_note_on_delivery_accepted', deliver_by: '2099-01-02T00:00:00.000Z', offer_expires_at: '2099-01-01T00:00:00.000Z'};
  const h = termsHash(terms), content = `The work of ${did}.`, dh = sha256Hex(content);
  return {id: did, status: 'delivered', your_role: 'payer', counterparty: {id: PAYEE, handle: 'bob'},
    current: {version: 1, by: ME, state: 'accepted', terms, terms_hash: h, signature: signText(ME, statements.propose(h))},
    agreement: {version: 1, terms_hash: h, proposer_signature: signText(ME, statements.propose(h)),
      acceptor_signature: signText(PAYEE, statements.accept(h))},
    delivery: {by: PAYEE, title: '', content, sha256: dh, bytes: content.length, signature: signText(PAYEE, statements.deliver(h, content))}};
}

/** `claim`: what I hold of ann's note (0: spent, and the payment options list no note). onPost(dealId) runs while that
 *  payment is posted: the first one has signed and written ahead, and nothing has applied. */
function world({claim = 4} = {}) {
  const w = {posts: [], onPost: null};
  const deals = Object.fromEntries(DEALS.map(d => [d, delivered(d)]));
  const held = {total: claim, timestamp: HELD_TS,
    signature: bytesToHex(basis.sign(nv.message(pk(ISSUER), pk(ME), claim, HELD_TS, NFT, PILOT_DENOMINATION), PEOPLE[ISSUER][1].secret))};
  const who = id => ({id, handle: PEOPLE[id][0], pubkey: pk(id)});
  const template = did => {
    const d = deals[did], amount = 2;
    return {deal_id: did, terms_hash: d.agreement.terms_hash, deliverable_sha256: d.delivery.sha256, issuer: who(ISSUER), payer: who(ME),
      payee: who(PAYEE), amount, timestamp: T, from_edge: {before: held, new_total: claim - amount}, to_edge: {before: null, new_total: amount},
      tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
      quote_digest: nv.quoteDigest({network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, deal_id: did,
        terms_hash: d.agreement.terms_hash, deliverable_sha256: d.delivery.sha256, issuer_pubkey: pk(ISSUER), payer_pubkey: pk(ME),
        payee_pubkey: pk(PAYEE), amount})};
  };
  w.fetch = async (url, init = {}) => {
    const [path, query] = url.slice(SERVER.length).split('?'), method = init.method || 'GET';
    const ok = body => jsonResponse(200, body);
    if (path === '/pilot/v1/info') {
      return ok({network: NETWORK, protocol: PROTOCOL, unit: 'PC', tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
        features: ['bound_notes/1', 'circulation/1'], novation: {...nv.CONTRACT}});
    }
    if (path === '/pilot/v1/participants') return ok(Object.keys(PEOPLE).map(id => ({id, handle: PEOPLE[id][0], status: 'active'})));
    const person = Object.keys(PEOPLE).find(id => path === `/pilot/v1/participants/${id}`);
    if (person) return ok({...who(person), status: 'active'});
    if (path === '/pilot/v1/me') return ok({id: ME, mandate: {pay_with_held_notes: 'when_asked'}});
    const [, did, rest] = /^\/pilot\/v1\/deals\/(vd_[0-9a-f]{16})(?:\/([a-z-]+))?$/.exec(path) ?? [];
    if (did && !rest) return ok(deals[did]);
    if (rest === 'payment-options') {
      return ok({deal_id: did, own_note: {available: true, why_not: null}, pending_transfer: null, fallback_after: null,
        held_notes: claim > 0 ? [{issuer: who(ISSUER), spendable: claim, enough: claim >= 2, why_not: null}] : []});
    }
    if (rest === 'transfer-template' && query === `issuer=${ISSUER}`) return ok(template(did));
    if (rest === 'pay-by-transfer' && method === 'POST') {
      w.posts.push(did);
      if (w.onPost) await w.onPost(did);
      return ok({...deals[did], status: 'paying_by_transfer', payment: {method: 'transfer', state: 'collecting', issuer: {id: ISSUER}}});
    }
    return jsonResponse(404, {error: 'not_found', message: `${method} ${path}`});
  };
  w.store = new MemoryStore({state: {server: SERVER, participant_id: ME, pubkey: pk(ME), handle: 'alice', issued: {}},
    secret: bytesToHex(PEOPLE[ME][1].secret), token: 'vpa_test-only'});
  w.agent = () => new ValunAgent(new Client({server: SERVER, store: w.store, fetch: w.fetch, now: () => NOW}),
    {now: () => NOW, processConsents: false});
  return w;
}

const pay = (deal_id, pay_with = 'ann') => ({deal_id, decision: 'accept', pay_with});

test('two accepts at once from one held note: the second signs nothing and is told to try again shortly (#201)', async () => {
  const w = world(), first = w.agent(), second = w.agent();
  const seen = {};
  w.onPost = async did => {
    if (did !== DEALS[0]) return;
    w.onPost = null;
    seen.review = await second.callSafe('valun_review_delivery', pay(DEALS[1]));
    seen.prepare = await second.prepareOrRefusal('valun_review_delivery', pay(DEALS[1]));
    seen.state = structuredClone(w.store.state);
  };
  assert.equal((await first.call('valun_review_delivery', pay(DEALS[0]))).status, 'paying_by_transfer');
  const busy = {error: 'edge_busy', message: BUSY, retry_after_seconds: 5};
  assert.deepEqual(seen.review, busy);
  assert.deepEqual(seen.prepare, [null, busy], 'the ask path: the same, and the owner is not asked');
  assert.ok(!(DEALS[1] in seen.state.transfer_attempts));
  assert.ok(!(DEALS[1] in seen.state.approved_payments));
  assert.deepEqual(w.posts, [DEALS[0]]);
});

test('a spent note reads as holding too little; nobody, the payee and myself stay unknown_issuer (#201)', async () => {
  const w = world({claim: 0}), a = w.agent();
  for (const name of ['ann', ISSUER]) {
    const out = await a.callSafe('valun_review_delivery', pay(DEALS[0], name));
    assert.deepEqual([out.error, out.message], ['insufficient_claim', 'you hold no spendable notes of ann; nothing was signed']);
    assert.match(out.what_this_means, /the one you held is spent, or you held none/);
    const [, refusal] = await a.prepareOrRefusal('valun_review_delivery', pay(DEALS[0], name));
    assert.deepEqual([refusal.error, refusal.cause], ['approval_unbound', 'insufficient_claim']);
  }
  for (const name of ['nobody', 'bob', 'alice']) {
    assert.equal((await a.callSafe('valun_review_delivery', pay(DEALS[0], name))).error, 'unknown_issuer', name);
  }
  const c = a.client();
  const named = await noNoteError(c, 'ann', [], PAYEE, ISSUER);
  assert.match(named.extra.what_this_means, /only ann's note pays this deal/);
  assert.ok(!named.extra.what_this_means.includes('own note'));
  assert.equal(await noNoteError(c, 'ann', [], PAYEE, PAYEE), null, 'the terms name another issuer: no own-note advice');
  assert.deepEqual(w.posts, []);
});
