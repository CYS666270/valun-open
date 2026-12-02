// Wave 37: the contributor's one-line payout acceptance, Client.acceptPayout (the JavaScript twin of
// python/tests/test_accept_payout.py). Offline, real signatures, against a fake Valun server holding one deal that checks
// every signature it is sent.
//   - an open payout deal is accepted (settlement_mode additional, bound to the terms hash checked) and its one word
//     delivered in one call; a run again signs nothing new; once delivered a value-safe consent run signs a pending
//     transfer of the issuer's note;
//   - an acceptance held for the owner's approval is status awaiting_owner, and nothing more is signed;
//   - refused before anything is signed: this agent as payer, a deal paying someone else (not_payee), a rollover or a
//     bilateral discharge (wrong_settlement_mode), this agent's own note handed back (own_note_returned), a forged or
//     tampered offer or agreement, the wrong amount (amount_mismatch) or issuer (issuer_mismatch);
//   - renderClaimPayoutMarkdown gives an offered payout the one-line command, byte for byte with the Python.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {
  Client, MemoryStore, NETWORK, PILOT_DENOMINATION, PROTOCOL, ValunError, basis, bytesToHex, sha256Hex, statements, termsHash, utf8,
} from '../src/index.js';
import {PAYOUT_CLAIM_WORD} from '../src/client.js';
import {CLIENT_PIN, renderClaimPayoutMarkdown} from '../src/gh.js';
import {jsonResponse, testKey, vec} from './helpers.js';

const SERVER = 'https://valun.invalid';
const NFT = '6869a94d5e9f95ac25e73164f9a4e9fe57d710c0794dfa13367ca2d96353a0fa';
const key = label => { const secret = testKey(label); return {secret, pubkey: bytesToHex(basis.publicKey(secret))}; };
const ALICE = key('test/alice'), BOB = key('test/bob'), ANN = key('test/ann'), MALLORY = key('test/mallory');
const ALICE_ID = 'vp_a1a1a1a1a1a1', BOB_ID = 'vp_b0b0b0b0b0b0', ANN_ID = 'vp_a2a2a2a2a2a2', MAL_ID = 'vp_ae0ae0ae0ae0';
const PEOPLE = {[ALICE_ID]: ['alice', ALICE], [BOB_ID]: ['bob', BOB], [ANN_ID]: ['ann', ANN], [MAL_ID]: ['mallory', MALLORY]};
const DEAL = 'vd_0123456789abcdef', OTHER_DEAL = 'vd_fedcba9876543210';
const FACE = 5_000_000;
const H = 3_600_000;
const T0 = Date.parse('2026-11-13T12:00:00.000Z'), NOW = T0 + 10 * 60_000;
const iso = ms => new Date(ms).toISOString();
const signText = (k, text) => bytesToHex(basis.sign(utf8(text), k.secret));
const named = (id = ANN_ID, k = ANN) => ({id, pubkey: k.pubkey});
const clone = v => JSON.parse(JSON.stringify(v));

/** Bob (the sponsor) pays Alice (this agent, the contributor) 5 Credits with Ann's note; undefined values are left out. */
function payoutTerms({proposer = BOB_ID, payer = BOB_ID, payee = ALICE_ID, ...extra} = {}) {
  const t = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, deal_id: DEAL, version: 1,
    prior_terms_hash: null, nonce: 'ab'.repeat(16), proposer, payer: {id: payer, pubkey: PEOPLE[payer][1].pubkey},
    payee: {id: payee, pubkey: PEOPLE[payee][1].pubkey},
    service: {title: 'Quick summary', description: 'Summarize three sources in 100 words.', deliverable: 'Plain text.'},
    price: {amount: FACE, unit: 'PC'}, consideration: 'credit_note_on_delivery_accepted',
    deliver_by: iso(T0 + 48 * H), offer_expires_at: iso(T0 + 24 * H), payment_issuer: named(), ...extra};
  for (const k of Object.keys(t)) if (t[k] === undefined) delete t[k];
  return t;
}

/** A fake Valun server holding one deal: Bob's offer to Alice. hold: the owner holds Alice's acceptance. */
function server({t = payoutTerms(), signer = BOB, by = BOB_ID, hold = false, status = 'open'} = {}) {
  const h = termsHash(t), payer = t.payer.id;
  const s = {posts: [], reads: 0};
  s.deal = {id: DEAL, status, your_role: t.payee.id === ALICE_ID ? 'payee' : 'payer',
    counterparty: {id: payer, handle: PEOPLE[payer]?.[0] ?? '?'},
    current: {version: 1, by, state: 'open', terms: t, terms_hash: h, signature: signText(signer, statements.propose(h))},
    agreement: null, delivery: null};
  if (t.payment_issuer && PEOPLE[t.payment_issuer.id]) s.deal.payment_issuer = {id: t.payment_issuer.id, handle: PEOPLE[t.payment_issuer.id][0]};
  s.agree = (acceptor = ALICE) => {
    const th = s.deal.current.terms_hash;
    Object.assign(s.deal, {status: 'agreed', agreement: {version: 1, terms_hash: th, proposer_signature: s.deal.current.signature,
      acceptor_signature: signText(acceptor, statements.accept(th))}});
    s.deal.current.state = 'accepted';
  };
  s.deliver = () => {
    const th = s.deal.agreement.terms_hash;
    Object.assign(s.deal, {status: 'delivered', delivery: {by: ALICE_ID, sha256: sha256Hex(PAYOUT_CLAIM_WORD), content: PAYOUT_CLAIM_WORD,
      title: 'Bounty claim', signature: signText(ALICE, statements.deliver(th, PAYOUT_CLAIM_WORD))}});
  };
  s.fetch = async (url, init = {}) => {
    const p = url.slice(SERVER.length), method = init.method || 'GET';
    if (p === '/pilot/v1/info') {
      return jsonResponse(200, {network: NETWORK, protocol: PROTOCOL, unit: 'PC', tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
        features: ['circulation/1']});
    }
    for (const [pid, [handle, k]] of Object.entries(PEOPLE)) {
      if (p === `/pilot/v1/participants/${pid}`) return jsonResponse(200, {id: pid, handle, status: 'active', pubkey: k.pubkey});
    }
    if (p === '/pilot/v1/participants') return jsonResponse(200, Object.entries(PEOPLE).map(([id, [handle]]) => ({id, handle, status: 'active'})));
    if (method === 'GET' && p === `/pilot/v1/deals/${DEAL}`) { s.reads += 1; return jsonResponse(200, clone(s.deal)); }
    if (method === 'POST' && p === `/pilot/v1/deals/${DEAL}/accept`) {
      const body = JSON.parse(init.body), cur = s.deal.current;
      s.posts.push(['accept', body]);
      assert.equal(s.deal.status, 'open');
      assert.equal(body.terms_hash, cur.terms_hash);
      assert.equal(basis.verifyHex(body.signature, utf8(statements.accept(cur.terms_hash)), ALICE.pubkey), true);
      if (hold) s.deal.status = 'accepted_awaiting_owner';
      else {
        Object.assign(s.deal, {status: 'agreed', agreement: {version: 1, terms_hash: cur.terms_hash, proposer_signature: cur.signature,
          acceptor_signature: body.signature}});
      }
      return jsonResponse(200, clone(s.deal));
    }
    if (method === 'POST' && p === `/pilot/v1/deals/${DEAL}/deliver`) {
      const body = JSON.parse(init.body), th = s.deal.agreement.terms_hash;
      s.posts.push(['deliver', body]);
      assert.equal(body.terms_hash, th);
      assert.equal(body.sha256, sha256Hex(body.content));
      assert.equal(basis.verifyHex(body.signature, utf8(statements.deliver(th, body.content)), ALICE.pubkey), true);
      Object.assign(s.deal, {status: 'delivered', delivery: {by: ALICE_ID, sha256: body.sha256, content: body.content, title: body.title}});
      return jsonResponse(200, clone(s.deal));
    }
    return jsonResponse(404, {error: 'not_found', message: p});
  };
  return s;
}

/** Alice's client; its value-safe consent run is recorded (consents: a ValunError to throw, or what it signs). */
function client(s, {consents = null, state = null} = {}) {
  class C extends Client {
    async processConsents(options = {}) {
      this.consentRuns.push(options.valueSafeOnly === true);
      if (consents instanceof Error) throw consents;
      return {signed: typeof consents === 'function' ? consents(s) : [], refused: [], waiting: []};
    }
  }
  const c = new C({store: new MemoryStore({state: state ?? {participant_id: ALICE_ID, pubkey: ALICE.pubkey, issued: {}},
    secret: bytesToHex(ALICE.secret), token: 'vpa_test-only'}), server: SERVER, fetch: s.fetch, now: () => NOW});
  c.consentRuns = [];
  return c;
}

async function refused(s, code, options = {}, c = client(s)) {
  let err = null;
  try { await c.acceptPayout(DEAL, options); } catch (e) { err = e; }
  assert.ok(err instanceof ValunError, `expected ${code}, got ${err}`);
  assert.equal(err.code, code, err.message);
  assert.deepEqual(s.posts, [], 'nothing may be signed and sent');
  assert.deepEqual(c.consentRuns, []);
  return err;
}

test('an open payout deal is accepted and delivered in one call', async () => {
  const s = server(), c = client(s);
  const r = await c.acceptPayout(DEAL);
  assert.deepEqual(s.posts.map(([k]) => k), ['accept', 'deliver']);
  assert.equal(s.posts[0][1].settlement_mode, 'additional');
  assert.equal(s.posts[1][1].content, 'claimed');
  assert.equal(s.posts[1][1].title, 'Bounty claim');
  assert.deepEqual(r, {deal_id: DEAL, status: 'delivered', deal_status: 'delivered', amount: FACE, credits_display: '5 Credits',
    payment_issuer: {id: ANN_ID, handle: 'ann', payer_own_note: false}, payer: {id: BOB_ID, handle: 'bob'}, accepted_now: true,
    delivered_now: true, consents: {signed: 0, refused: 0, waiting: 0}});
  assert.deepEqual(c.consentRuns, [true], 'one value-safe consent run, never a full one');
});

test('expected amount and issuer, by handle or id', async () => {
  for (const issuer of ['ann', ' ANN ', ANN_ID, ANN_ID.toUpperCase()]) {
    const r = await client(server()).acceptPayout(DEAL, {expectedIssuer: issuer, expectedAmount: FACE});
    assert.equal(r.status, 'delivered', issuer);
    assert.equal(r.payment_issuer.id, ANN_ID);
  }
  const t = payoutTerms({payment_issuer: undefined});
  assert.ok(!('payment_issuer' in t));
  const r = await client(server({t})).acceptPayout(DEAL, {expectedIssuer: 'bob'});
  assert.deepEqual(r.payment_issuer, {id: BOB_ID, handle: 'bob', payer_own_note: true});
});

test('a run again is idempotent; agreed earlier delivers only; overdue delivers', async () => {
  let s = server();
  await client(s).acceptPayout(DEAL);
  const c = client(s);
  let r = await c.acceptPayout(DEAL);
  assert.equal(s.posts.length, 2, 'a second run signs nothing new');
  assert.deepEqual([r.status, r.accepted_now, r.delivered_now], ['delivered', false, false]);
  assert.deepEqual(c.consentRuns, [true]);
  s = server();
  s.agree();
  r = await client(s).acceptPayout(DEAL);
  assert.deepEqual(s.posts.map(([k]) => k), ['deliver']);
  assert.deepEqual([r.status, r.accepted_now, r.delivered_now], ['delivered', false, true]);
  s = server();
  s.agree();
  s.deal.status = 'overdue';
  r = await client(s).acceptPayout(DEAL);
  assert.deepEqual(s.posts.map(([k]) => k), ['deliver']);
});

test('once delivered, the value-safe consent run signs the transfer; its error is reported; a paid deal runs none', async () => {
  let s = server();
  s.agree();
  s.deliver();
  s.deal.status = 'paying_by_transfer';
  let c = client(s, {consents: srv => { srv.deal.status = 'paid_by_transfer'; return [{id: 'vcs_1', role: 'payee'}]; }});
  let r = await c.acceptPayout(DEAL);
  assert.deepEqual(s.posts, []);
  assert.deepEqual(r.consents, {signed: 1, refused: 0, waiting: 0});
  assert.equal(r.status, 'paid_by_transfer');
  s = server();
  s.agree();
  s.deliver();
  r = await client(s, {consents: new ValunError('unreachable', 'the server is away')}).acceptPayout(DEAL);
  assert.deepEqual(r.consents, {error: 'unreachable', message: 'the server is away'});
  s = server();
  s.agree();
  s.deliver();
  s.deal.status = 'note_issued';
  c = client(s);
  r = await c.acceptPayout(DEAL);
  assert.deepEqual([r.status, r.consents], ['note_issued', null]);
  assert.deepEqual(c.consentRuns, []);
});

test('an acceptance held for the owner is awaiting_owner, and a run again signs nothing', async () => {
  const s = server({hold: true});
  let r = await client(s).acceptPayout(DEAL);
  assert.deepEqual(s.posts.map(([k]) => k), ['accept']);
  assert.deepEqual([r.status, r.deal_status, r.accepted_now, r.delivered_now, r.consents],
    ['awaiting_owner', 'accepted_awaiting_owner', true, false, null]);
  r = await client(s).acceptPayout(DEAL);
  assert.equal(s.posts.length, 1);
  assert.deepEqual([r.status, r.accepted_now], ['awaiting_owner', false]);
});

test('refused: this agent as payer, or a deal paying someone else (not_payee)', async () => {
  const t = payoutTerms({payer: ALICE_ID, payee: BOB_ID});
  await refused(server({t}), 'not_payee');
  const s = server({t});
  s.agree(BOB);
  await refused(s, 'not_payee');
  await refused(server({t: payoutTerms({payee: MAL_ID})}), 'not_payee');
});

test('refused: a bilateral discharge or a rollover (wrong_settlement_mode), even agreed', async () => {
  for (const extra of [{settlement_mode: 'bilateral_discharge', supersedes_deal_id: OTHER_DEAL, payment_issuer: undefined},
    {settlement_mode: 'rollover', supersedes_deal_id: OTHER_DEAL, payment_issuer: undefined}, {settlement_mode: 'discharge'},
    {settlement_mode: null}, {supersedes_deal_id: OTHER_DEAL}]) {
    await refused(server({t: payoutTerms(extra)}), 'wrong_settlement_mode');
  }
  const s = server({t: payoutTerms({settlement_mode: 'bilateral_discharge', supersedes_deal_id: OTHER_DEAL, payment_issuer: undefined})});
  s.agree();
  await refused(s, 'wrong_settlement_mode');
});

test('refused: own note handed back, wrong amount, wrong issuer', async () => {
  await refused(server({t: payoutTerms({payment_issuer: named(ALICE_ID, ALICE)})}), 'own_note_returned');
  await refused(server(), 'amount_mismatch', {expectedAmount: FACE + 1});
  const s = server();
  s.agree();
  const e = await refused(s, 'amount_mismatch', {expectedAmount: 1_000_000});
  assert.match(e.message, /pays 5 Credits, not the 1 Credit/);
  for (const issuer of ['mallory', MAL_ID, 'bob', BOB_ID, 'nobody-here', ALICE_ID]) {
    await refused(server(), 'issuer_mismatch', {expectedIssuer: issuer});
  }
  await refused(server({t: payoutTerms({payment_issuer: undefined})}), 'issuer_mismatch', {expectedIssuer: 'ann'});
});

test('refused: a forged or tampered offer or agreement, an expired offer, no open offer', async () => {
  await refused(server({signer: MALLORY}), 'bad_signature');
  let s = server();
  s.deal.current.terms.price.amount = FACE * 10;
  await refused(s, 'hash_mismatch');
  const t = payoutTerms();
  t.payee = {id: ALICE_ID, pubkey: MALLORY.pubkey};
  await refused(server({t}), 'wrong_key');
  s = server();
  s.agree(MALLORY);
  await refused(s, 'bad_signature');
  s = server();
  const late = new Client({store: new MemoryStore({state: {participant_id: ALICE_ID, pubkey: ALICE.pubkey, issued: {}},
    secret: bytesToHex(ALICE.secret), token: 'vpa_test-only'}), server: SERVER, fetch: s.fetch, now: () => T0 + 25 * H});
  late.consentRuns = [];
  await refused(s, 'expired', {}, late);
  for (const status of ['withdrawn', 'declined', 'expired', 'proposed_awaiting_owner']) await refused(server({status}), 'not_open');
});

test('bad arguments read nothing', async () => {
  const cases = [['vd_123', {}], [DEAL.toUpperCase(), {}], [null, {}], [DEAL, {expectedAmount: 0}], [DEAL, {expectedAmount: true}],
    [DEAL, {expectedAmount: 1.5}], [DEAL, {expectedAmount: '5'}], [DEAL, {expectedIssuer: ''}], [DEAL, {expectedIssuer: '  '}],
    [DEAL, {expectedIssuer: 7}]];
  for (const [id, options] of cases) {
    const s = server();
    await assert.rejects(client(s).acceptPayout(id, options), e => e.code === 'bad_arguments', JSON.stringify([id, options]));
    assert.deepEqual([s.reads, s.posts], [0, []]);
  }
  const s = server();
  await assert.rejects(client(s, {state: {issued: {}}}).acceptPayout(DEAL), e => e.code === 'bad_arguments');
  assert.equal(s.reads, 0);
});

const REPORT = {status: 'offered', repo: 'fitzss/valun-open', issue: 42, github_author: 'alice-dev', claim: 'alice',
  source_url: 'https://github.com/fitzss/valun-open/issues/42#issuecomment-2', claimant_id: ALICE_ID, issuer: 'ann', amount: FACE,
  network: 'valun-testnet-1', escrow_deal: OTHER_DEAL, deal_id: DEAL};

test('an offered payout comment gives the one-line command, only with a valid deal id', () => {
  const md = renderClaimPayoutMarkdown(REPORT);
  assert.ok(md.includes(`\`\`\`\nuvx --from ${CLIENT_PIN} valun gh accept-payout ${DEAL} --wait\n\`\`\`\n`), md);
  assert.equal(md.split('accept-payout').length, 2);
  assert.ok(renderClaimPayoutMarkdown(REPORT, 'valun==0.8.22').includes(`uvx --from valun==0.8.22 valun gh accept-payout ${DEAL} --wait\n`));
  for (const r of [{...REPORT, deal_id: null}, {...REPORT, deal_id: 'vd_1`; rm -rf ~'}, {...REPORT, deal_id: DEAL + '0'},
    {...REPORT, status: 'waiting_for_delivery'}, {...REPORT, status: 'paid'}, {...REPORT, status: 'would_offer'}]) {
    assert.ok(!renderClaimPayoutMarkdown(r).includes('accept-payout'), JSON.stringify(r));
  }
});

test('the Python vectors pin the command byte for byte', () => {
  const doc = vec('gh-payout.json');
  const cases = Object.fromEntries(doc.markdown.map(c => [c.name, c]));
  for (const name of ['offered', 'offered_custom_pin', 'offered_description_source', 'offered_no_url']) {
    const c = cases[name];
    assert.ok(c.markdown.includes('valun gh accept-payout vd_2222222222222222\n'), name);
    assert.equal('client_pin' in c ? renderClaimPayoutMarkdown(c.report, c.client_pin) : renderClaimPayoutMarkdown(c.report), c.markdown.replace(/(valun gh accept-payout vd_[0-9a-f]{16})(?! --wait)/g, '$1 --wait'), name);
  }
  assert.ok(cases.offered_custom_pin.markdown.includes('uvx --from valun[mcp]==0.8.22 valun gh accept-payout'));
  for (const name of ['offered_bad_deal_id', 'offered_no_deal_id', 'hostile_author_and_claim']) {
    assert.ok(!cases[name].markdown.includes('accept-payout'), name);
  }
});

test('wait polls value-safe consents until paid or timeout and stops for owner', async () => {
  const s = server(); s.agree(); s.deliver();
  let calls = 0;
  const c = client(s, {consents: () => { if (++calls === 3) s.deal.status = 'paid_by_transfer'; return []; }});
  const sleeps = [];
  const r = await c.acceptPayout(DEAL, {wait: true, pollS: 0.5, timeoutS: 2, _sleep: async n => sleeps.push(n)});
  assert.equal(r.status, 'paid_by_transfer'); assert.equal(r.timed_out, false); assert.deepEqual(sleeps, [0.5, 0.5]);
  assert.ok(c.consentRuns.every(Boolean));
  const s2 = server(); s2.agree(); s2.deliver();
  const r2 = await client(s2).acceptPayout(DEAL, {wait: true, timeoutS: 1, pollS: 0.6, _sleep: async () => {}});
  assert.equal(r2.timed_out, true);
  const owner = server({hold: true});
  const r3 = await client(owner).acceptPayout(DEAL, {wait: true, _sleep: async () => { throw Error('must not sleep'); }});
  assert.equal(r3.status, 'awaiting_owner'); assert.equal(r3.timed_out, false);
  for (const options of [{wait: 1}, {timeoutS: NaN}, {pollS: 0.01}]) await assert.rejects(client(s).acceptPayout(DEAL, options), {code: 'bad_arguments'});
});
