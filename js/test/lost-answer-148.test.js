// Fix inbox #148 (the first-tester readiness assessment of 2026-11-18), as python/tests/test_lost_answer_148.py: when the
// answer to a commitment (propose, counter, accept) was lost on the way back, the natural retry made a second commitment
// (two held offers; with approvals none, two agreed deals). The client never sends a write again; it reads back the deal
// it signed (GET /pilot/v1/deals/<deal_id>): when the server holds what was signed, that is the answer, once; otherwise
// the error says what the read found. A write a proxy answered 502, 503 or 504 itself, and a write's answer that is not
// JSON, are lost answers too. The server here is an in-process fetch with valun-app's deal rules for these routes
// (lib/pilot/core.mjs): 409 duplicate for a deal id it holds, a counter-offer or an acceptance only on an open offer of the
// other side, an owner's hold, and the deal view of a party, which sees its own offer while it waits for its owner.
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Client, MemoryStore, ValunAgent, ValunError, basis, bytesToHex, errorPayload, statements, termsHash, utf8} from '../src/index.js';
import {NOTHING_RECORDED_CODES, answerLost, holdsAcceptance, holdsOffer} from '../src/client.js';
import {TRANSPORT_WORDS, readBackWords} from '../src/agent.js';
import {jsonResponse, testKey} from './helpers.js';

const BASE = 'https://valun.invalid';
const NET = 'valun-testnet-1';
const INFO = {network: NET, unit: 'nanoERG', tracker_nft_id: 'aa'.repeat(32), denomination: 'erg', features: []};
const key = label => { const secret = testKey(`valun-open/test/148/${label}`); return {secret, pubkey: bytesToHex(basis.publicKey(secret))}; };
const S = key('s'), X = key('x');
const S_ID = 'vp_0a0a0a0a0a0a', X_ID = 'vp_0b0b0b0b0b0b';
const TOKENS = {'vpa_TEST-ONLY-148-s': S_ID, 'vpa_TEST-ONLY-148-x': X_ID};
const PEOPLE = {
  [S_ID]: {id: S_ID, handle: 'tester', pubkey: S.pubkey, status: 'active'},
  [X_ID]: {id: X_ID, handle: 'sandbox-exact', pubkey: X.pubkey, status: 'active', services: 'notary',
    agent_last_seen: '2099-01-01T00:00:00.000Z', joined_at: '2026-11-01T00:00:00.000Z'},
};
const OFFER = {counterparty: 'sandbox-exact', role: 'payer', title: 'notary job', description: 'notary for x',
  deliverable: 'The exact notary result as JSON.', price: 2000000};
const iso = () => new Date().toISOString().replace(/\.\d{3}Z$/, '.000Z');
const signed = (pid, text, sig) => { try { return basis.verifyHex(sig, utf8(text), PEOPLE[pid].pubkey) === true; } catch { return false; } };

class Refused extends Error {
  constructor(status, code, message) { super(message); this.status = status; this.code = code; }
}

/** The deals, by valun-app's rules for propose, counter and accept (the Python test's Book). */
class Book {
  constructor() { this.hold = false; this.deals = new Map(); this.acts = []; }
  partyDeal(did, p) {
    const d = this.deals.get(did);
    if (!d || ![d.payer, d.payee].includes(p) || !(d.versions[0].by === p || d.versions[0].offered_at)) throw new Refused(404, 'not_found', `unknown deal ${did}`);
    return d;
  }
  version(by, t, h, signature) {
    return {v: t.version, by, terms: t, terms_hash: h, signature, state: this.hold ? 'awaiting_owner' : 'open', offered_at: this.hold ? null : iso()};
  }
  approval(d, p, kind) { d.approvals.push({id: `va_${'0'.repeat(10)}${String(d.approvals.length).padStart(2, '0')}`, participant: p, deal_id: d.id, kind, state: 'pending'}); }
  propose(p, body) {
    const {terms: t, terms_hash: h, signature} = body;
    if (termsHash(t) !== h) throw new Refused(400, 'hash_mismatch', 'the server computes another terms_hash');
    if (t.version !== 1 || t.prior_terms_hash !== null) throw new Refused(400, 'invalid_terms', 'a new deal starts at version 1');
    if (!signed(p, statements.propose(h), signature)) throw new Refused(403, 'bad_signature', 'the proposal does not verify');
    if (this.deals.has(t.deal_id)) throw new Refused(409, 'duplicate', 'that deal id already exists');
    const d = {id: t.deal_id, payer: t.payer.id, payee: t.payee.id, versions: [this.version(p, t, h, signature)],
      status: this.hold ? 'proposed_awaiting_owner' : 'open', pending_counter: null, acceptance: null, agreement: null, approvals: []};
    if (this.hold) this.approval(d, p, 'propose');
    this.deals.set(d.id, d);
    this.acts.push(['propose', p, d.id]);
    return [201, this.view(d, p)];
  }
  counter(p, did, body) {
    const d = this.partyDeal(did, p), cur = d.versions.at(-1);
    if (d.status !== 'open' || cur.state !== 'open') throw new Refused(409, 'not_open', `deal is ${d.status}; only an open offer can be countered`);
    if (cur.by === p) throw new Refused(409, 'own_offer', 'you cannot counter your own open offer; withdraw it instead');
    const {terms: t, terms_hash: h, signature} = body;
    if (t.deal_id !== did || t.version !== cur.v + 1 || t.prior_terms_hash !== cur.terms_hash) throw new Refused(400, 'invalid_terms', 'not a counter of the current offer');
    if (d.pending_counter) throw new Refused(409, 'counter_pending', "a counter-offer from you is already waiting for your owner's approval");
    if (termsHash(t) !== h || !signed(p, statements.propose(h), signature)) throw new Refused(403, 'bad_signature', 'the counter-offer does not verify');
    const v = this.version(p, t, h, signature);
    if (this.hold) { d.pending_counter = v; this.approval(d, p, 'propose'); } else { cur.state = 'countered'; d.versions.push(v); }
    this.acts.push(['counter', p, did]);
    return [200, this.view(d, p)];
  }
  accept(p, did, body) {
    const d = this.partyDeal(did, p), cur = d.versions.at(-1);
    if (d.status !== 'open' || cur.state !== 'open') throw new Refused(409, 'not_open', `deal is ${d.status}; nothing to accept`);
    if (cur.by === p) throw new Refused(409, 'own_offer', 'you cannot accept your own offer');
    if (body.terms_hash !== cur.terms_hash) throw new Refused(409, 'stale_terms', 'terms_hash does not match the current open version');
    if (!signed(p, statements.accept(cur.terms_hash), body.signature)) throw new Refused(403, 'bad_signature', 'the acceptance does not verify');
    d.acceptance = {version: cur.v, by: p, signature: body.signature, at: iso(), state: this.hold ? 'awaiting_owner' : 'final'};
    if (this.hold) { d.status = 'accepted_awaiting_owner'; this.approval(d, p, 'accept'); } else {
      cur.state = 'accepted'; d.status = 'agreed';
      d.agreement = {version: cur.v, terms_hash: cur.terms_hash, proposer_signature: cur.signature, acceptor_signature: body.signature, formed_at: iso()};
    }
    this.acts.push(['accept', p, did]);
    return [200, this.view(d, p)];
  }
  view(d, p) {
    const seen = v => v.by === p || !!v.offered_at;
    const shown = v => ({version: v.v, by: v.by, state: v.state, terms: v.terms, terms_hash: v.terms_hash, signature: v.signature, offered_at: v.offered_at});
    const cur = d.versions.at(-1), pc = d.pending_counter, acc = d.acceptance, other = d.payer === p ? d.payee : d.payer;
    return {id: d.id, status: d.status, you: p, your_role: d.payer === p ? 'payer' : 'payee',
      counterparty: {id: other, handle: PEOPLE[other].handle, pubkey: PEOPLE[other].pubkey},
      next_actions: d.status === 'open' ? (cur.by === p ? ['withdraw'] : ['accept', 'decline', 'counter']) : [],
      current: seen(cur) ? shown(cur) : null, pending_counter: pc && pc.by === p ? shown(pc) : null,
      versions: d.versions.filter(seen).map(v => { const {terms, ...rest} = shown(v); return rest; }),
      acceptance: acc && {...acc, signature: acc.by === p || acc.state === 'final' ? acc.signature : null},
      agreement: d.agreement, approvals: d.approvals.filter(a => a.participant === p)};
  }
  route(method, path, body, token) {
    const p = TOKENS[token], parts = path.split('?')[0].split('/').slice(3);
    if (method === 'GET' && parts.join('/') === 'info') return [200, INFO];
    if (method === 'GET' && parts.join('/') === 'participants') return [200, Object.values(PEOPLE)];
    if (method === 'GET' && parts.length === 2 && parts[0] === 'participants' && PEOPLE[parts[1]]) return [200, PEOPLE[parts[1]]];
    if (!p) throw new Refused(401, 'unauthorized', 'agent token required');
    if (method === 'POST' && parts.join('/') === 'deals') return this.propose(p, body);
    if (method === 'GET' && parts.length === 2 && parts[0] === 'deals') return [200, this.view(this.partyDeal(parts[1], p), p)];
    if (method === 'POST' && parts.length === 3 && parts[0] === 'deals' && ['counter', 'accept'].includes(parts[2])) return this[parts[2]](p, parts[1], body);
    throw new Refused(404, 'not_found', 'no such route');
  }
}

const socketClosed = () => Object.assign(new TypeError('fetch failed'), {cause: {code: 'UND_ERR_SOCKET', message: 'other side closed'}});

/**
 * A server over `book`, as a fetch. faults: {'METHOD /path': [mode, ...]}, one per request (the last repeats). Modes: ok;
 * lost (the server acts, then the socket closes with no answer); proxy502 (acts, then a proxy's 502 page); dropped (the
 * socket closes before the server acts); late (closes, and the server acts at actLate()); crash502 (acts, then its own
 * 502 "internal error"); signer503 (503 signer_unavailable: nothing recorded); notjson (acts, then 201 with a page that is
 * not JSON).
 */
function serve(book) {
  const faults = {}, seen = [], later = [];
  const act = (method, path, body, token) => {
    try { return book.route(method, path, body, token); } catch (e) {
      if (e instanceof Refused) return [e.status, {error: e.code, message: e.message}];
      throw e;
    }
  };
  const fetch = async (url, init = {}) => {
    const method = init.method || 'GET', path = url.slice(BASE.length), key = `${method} ${path.split('?')[0]}`;
    const n = seen.filter(k => k === key).length;
    seen.push(key);
    const modes = faults[key] ?? ['ok'], mode = modes[Math.min(n, modes.length - 1)];
    const body = init.body ? JSON.parse(init.body) : null, token = (init.headers?.Authorization ?? '').replace(/^Bearer /, '') || null;
    if (mode === 'late') later.push([method, path, body, token]);
    if (['dropped', 'late'].includes(mode)) throw socketClosed();
    if (mode === 'signer503') return jsonResponse(503, {error: 'signer_unavailable', message: 'signature checking is temporarily unavailable; nothing was recorded; try again'});
    const [status, out] = act(method, path, body, token);
    if (mode === 'lost') throw socketClosed();
    if (mode === 'proxy502') return new Response('<html><body><h1>502 Bad Gateway</h1></body></html>', {status: 502});
    if (mode === 'crash502') return jsonResponse(502, {error: 'internal error'});
    if (mode === 'notjson') return new Response('<html>Sign in</html>', {status: 201});
    return jsonResponse(status, out);
  };
  return {fetch, faults, seen, count: k => seen.filter(x => x === k).length, actLate: () => { for (const a of later.splice(0)) act(...a); }};
}

function world() {
  const book = new Book(), srv = serve(book);
  const client = (who = S_ID) => {
    const k = who === S_ID ? S : X;
    const token = Object.keys(TOKENS).find(t => TOKENS[t] === who);
    const store = new MemoryStore({state: {server: BASE, participant_id: who, network: NET, pubkey: k.pubkey, issued: {}}, secret: bytesToHex(k.secret), token});
    return new Client({store, server: BASE, fetch: srv.fetch, readRetryWaitsMs: [0, 0]});
  };
  const propose = (c = client()) => c.propose({counterpartyId: X_ID, role: 'payer', title: 'notary job', description: 'notary for x',
    deliverable: 'The exact notary result as JSON.', price: 2000000, deliverByHours: 48});
  const xOffers = async () => (await client(X_ID).propose({counterpartyId: S_ID, role: 'payee', title: 'notary job',
    description: 'notary for x', deliverable: 'The exact notary result as JSON.', price: 2000000, deliverByHours: 48})).id;
  const mine = kind => book.acts.filter(a => a[0] === kind && a[1] === S_ID);
  return {book, srv, client, propose, xOffers, mine};
}

test('#148: a lost answer to a proposal is read back, never sent again, and the offer is made once', async () => {
  const w = world();
  w.srv.faults['POST /pilot/v1/deals'] = ['lost'];
  const r = await w.propose();
  assert.equal(r.status, 'open');
  assert.deepEqual(r.read_back, {deal_id: r.id, kind: 'propose', found: true, error: 'unreachable', cause: 'connection_cut'});
  assert.deepEqual([...w.book.deals.keys()], [r.id], 'one commitment');
  assert.equal(w.srv.count('POST /pilot/v1/deals'), 1, 'a write is never sent again');
  assert.equal(w.srv.count(`GET /pilot/v1/deals/${r.id}`), 1);
  // a proxy's own 502 after the server acted; a held proposal; the server's own 502 after it acted: each read back
  for (const [mode, hold, status, error, cause] of [['proxy502', false, 'open', 'http_error', 'proxy_answered'],
    ['lost', true, 'proposed_awaiting_owner', 'unreachable', 'connection_cut'], ['crash502', false, 'open', 'internal error', null],
    ['notjson', false, 'open', 'bad_response', 'not_json']]) {
    w.book.hold = hold;
    w.srv.faults['POST /pilot/v1/deals'] = [mode];
    const before = w.book.deals.size;
    const x = await w.propose();
    assert.deepEqual([x.status, x.read_back.found, x.read_back.error, x.read_back.cause], [status, true, error, cause], mode);
    assert.equal(w.book.deals.size, before + 1, mode);
  }
});

test('#148: a proposal that never reached the server is named, its outcome still unknown, with what to read first', async () => {
  const w = world();
  w.srv.faults['POST /pilot/v1/deals'] = ['dropped'];
  const e = await w.propose().then(() => assert.fail('no answer'), x => x);
  assert.ok(e instanceof ValunError);
  const did = e.extra.read_back.deal_id;
  assert.match(did, /^vd_[0-9a-f]{16}$/);
  assert.deepEqual([e.code, e.status, e.extra.cause, e.extra.outcome], ['unreachable', undefined, 'connection_cut', 'unknown']);
  assert.deepEqual(e.extra.read_back, {deal_id: did, kind: 'propose', found: false});
  assert.ok(e.message.endsWith(`. Read right after, the server did not hold it (deal ${did}): it may not have arrived, or the server `
    + 'may still be working on it'), e.message);
  assert.equal(w.book.deals.size, 0);
  const p = errorPayload(e);
  assert.deepEqual(p.read_back, e.extra.read_back);
  assert.equal(p.what_this_means, `${TRANSPORT_WORDS['connection_cut|unknown']} Your Valun client read deal ${did} right after, and `
    + `the server did not hold your signed offer then: it may not have arrived, or the server may still be working on it. Read `
    + `valun_deal ${did} before you send it again (a new offer gets a new deal id: if both reach the server, withdraw one).`);
  // still working on it when read back: not found then, and then it arrives, once
  w.srv.faults['POST /pilot/v1/deals'] = ['late'];
  const late = await w.propose().then(() => assert.fail('no answer'), x => x);
  assert.equal(late.extra.read_back.found, false);
  w.srv.actLate();
  assert.equal((await w.client().deal(late.extra.read_back.deal_id)).status, 'open');
  assert.equal(w.book.deals.size, 1);
});

test('#148: when the read-back fails too, the error says so and names the deal to read', async () => {
  const w = world();
  w.srv.faults['POST /pilot/v1/deals'] = ['lost'];
  const c = w.client(), real = c.deal.bind(c);
  c.deal = async did => { w.srv.faults[`GET /pilot/v1/deals/${did}`] = ['dropped']; return real(did); };
  const e = await w.propose(c).then(() => assert.fail('no answer'), x => x);
  const did = e.extra.read_back.deal_id;
  assert.deepEqual(e.extra.read_back, {deal_id: did, kind: 'propose', found: null, read_error: 'unreachable'});
  assert.equal(w.srv.count(`GET /pilot/v1/deals/${did}`), 3, 'a read is sent again while its answer is cut');
  assert.ok(e.message.endsWith(`. Deal ${did} could not be read right after either (unreachable)`), e.message);
  assert.equal(errorPayload(e).what_this_means, `${TRANSPORT_WORDS['connection_cut|unknown']} Your Valun client could not read `
    + `deal ${did} right after either. Read valun_deal ${did} before you send it again.`);
  assert.equal(w.book.deals.size, 1, 'the server did act: the words never said it did not');
});

test('#148: a lost counter-offer and a lost acceptance are read back, held or not', async () => {
  const w = world();
  for (const hold of [false, true]) {
    w.book.hold = false;
    const did = await w.xOffers();
    w.book.hold = hold;
    w.srv.faults[`POST /pilot/v1/deals/${did}/counter`] = ['lost', 'ok'];
    const r = await w.client().counter(did, {price: 1500000});
    assert.deepEqual([r.status, r.read_back], ['open', {deal_id: did, kind: 'counter', found: true, error: 'unreachable', cause: 'connection_cut'}]);
    const mineV = hold ? r.pending_counter : r.current;
    assert.deepEqual([mineV.by, mineV.version, mineV.terms.price.amount], [S_ID, 2, 1500000]);
    // the natural retry is refused by the server: one counter-offer of S on this offer
    await assert.rejects(w.client().counter(did, {price: 1500000}), x => ['counter_pending', 'own_offer'].includes(x.code));
  }
  assert.equal(w.mine('counter').length, 2);
  for (const [hold, status] of [[false, 'agreed'], [true, 'accepted_awaiting_owner']]) {
    w.book.hold = false;
    const did = await w.xOffers();
    w.book.hold = hold;
    w.srv.faults[`POST /pilot/v1/deals/${did}/accept`] = ['proxy502'];
    const r = await w.client().accept(did);
    assert.deepEqual([r.status, r.read_back.found, r.read_back.kind, r.acceptance.by], [status, true, 'accept', S_ID]);
    assert.equal(w.srv.count(`POST /pilot/v1/deals/${did}/accept`), 1);
  }
  // an acceptance that never arrived is not taken for one: the offer is still open, with no acceptance of S's signature
  w.book.hold = false;
  const did = await w.xOffers();
  w.srv.faults[`POST /pilot/v1/deals/${did}/accept`] = ['dropped'];
  const e = await w.client().accept(did).then(() => assert.fail('no answer'), x => x);
  assert.deepEqual(e.extra.read_back, {deal_id: did, kind: 'accept', found: false});
  assert.equal(w.book.deals.get(did).status, 'open');
});

test('#148: the server\'s refusal, signer_unavailable and a request never sent are not read back', async () => {
  const w = world();
  const did = await w.xOffers();
  const c = w.client();
  await c.accept(did);
  await assert.rejects(c.accept(did), x => x.code === 'not_open' && x.status === 409 && !('read_back' in x.extra));
  assert.equal(w.srv.count(`GET /pilot/v1/deals/${did}`), 2, "only each accept's own read of the offer before it signs");
  w.srv.faults['POST /pilot/v1/deals'] = ['signer503'];
  const before = w.srv.seen.length;
  await assert.rejects(w.propose(), x => x.code === 'signer_unavailable' && x.status === 503 && !('read_back' in x.extra));
  assert.deepEqual(w.srv.seen.slice(before).filter(k => k.startsWith('GET /pilot/v1/deals/')), [], 'nothing read back');
  assert.deepEqual(NOTHING_RECORDED_CODES, ['signer_unavailable']);
  const refusedFetch = async () => { throw new TypeError('fetch failed'); };
  const st = new MemoryStore({state: {server: BASE, participant_id: S_ID, network: NET, pubkey: S.pubkey, issued: {}}, secret: bytesToHex(S.secret), token: 'vpa_TEST-ONLY-148-s'});
  const nc = new Client({store: st, server: BASE, fetch: refusedFetch});
  nc.buildTerms = async () => ({deal_id: 'vd_' + '0'.repeat(16)});
  await assert.rejects(nc.propose({counterpartyId: X_ID, role: 'payer', title: 't', description: 'd', deliverable: 'x', price: 5}),
    x => x.code === 'unreachable' && !('read_back' in x.extra) && !('outcome' in x.extra));
});

test('#148: answerLost, holdsOffer and holdsAcceptance, as in Python', () => {
  const E = (code, status, extra) => new ValunError(code, 'm', status, extra);
  assert.equal(answerLost(E('unreachable', undefined, {cause: 'connection_cut', outcome: 'unknown'})), true);
  assert.equal(answerLost(E('http_error', 502, {cause: 'proxy_answered', outcome: 'unknown'})), true);
  assert.equal(answerLost(E('internal error', 502, {})), true);
  assert.equal(answerLost(E('signer_unavailable', 503, {})), false);
  assert.equal(answerLost(E('unreachable', undefined, {})), false, 'not reached: nothing was sent');
  assert.equal(answerLost(E('duplicate', 409, {})), false);
  assert.equal(answerLost(new Error('x')), false);
  assert.equal(holdsOffer({versions: [{terms_hash: 'h1'}]}, 'h1'), true);
  assert.equal(holdsOffer({versions: [], pending_counter: {terms_hash: 'h2'}}, 'h2'), true);
  assert.equal(holdsOffer({versions: [{terms_hash: 'h1'}], current: {terms_hash: 'h1'}}, 'h3'), false);
  assert.equal(holdsOffer(null, 'h1'), false);
  assert.equal(holdsAcceptance({acceptance: {by: S_ID, signature: 'sig'}}, S_ID, 'sig'), true);
  assert.equal(holdsAcceptance({acceptance: {by: X_ID, signature: 'sig'}}, S_ID, 'sig'), false);
  assert.equal(holdsAcceptance({acceptance: null, agreement: {acceptor_signature: 'sig'}}, S_ID, 'sig'), true);
  assert.equal(holdsAcceptance({acceptance: {by: S_ID, signature: null}}, S_ID, 'sig'), false);
});

test('#148: a write a proxy answered 502 itself, or answered with a page that is not JSON, has an unknown outcome', async () => {
  const w = world();
  w.srv.faults['POST /pilot/v1/deals'] = ['proxy502'];
  const e = await w.client().request('POST', '/pilot/v1/deals', {terms: {}}).then(() => assert.fail('no answer'), x => x);
  assert.deepEqual([e.code, e.status, e.extra], ['http_error', 502, {cause: 'proxy_answered', outcome: 'unknown'}]);
  assert.equal(e.message, `HTTP 502 from a proxy or gateway between this machine and ${BASE}, not the Valun server's own answer. `
    + 'The request was sent, so the server may have done it: read what it holds before sending it again');
  assert.equal(errorPayload(e).what_this_means, TRANSPORT_WORDS['proxy_answered|unknown']);
  assert.equal(w.srv.count('POST /pilot/v1/deals'), 1);
  // a read is still asked again, and said as before
  w.srv.faults['GET /pilot/v1/info'] = ['proxy502'];
  await assert.rejects(w.client().request('GET', '/pilot/v1/info', undefined, {auth: false}),
    x => x.code === 'http_error' && x.status === 502 && x.message === 'HTTP 502' && Object.keys(x.extra).length === 0);
  assert.equal(w.srv.count('GET /pilot/v1/info'), 3);
  // a write's answer that is not JSON: as the Python client says it (no status of its own; http_status, outcome unknown)
  w.srv.faults['POST /pilot/v1/deals'] = ['notjson'];
  const nj = await w.client().request('POST', '/pilot/v1/deals', {terms: {}}).then(() => assert.fail('no answer'), x => x);
  assert.deepEqual([nj.code, nj.status, nj.extra], ['bad_response', undefined, {cause: 'not_json', http_status: 201, outcome: 'unknown'}]);
  assert.match(nj.message, /\(HTTP 201\)\. The request was sent, so the server may have done it/);
  assert.equal(errorPayload(nj).what_this_means, TRANSPORT_WORDS['not_json|unknown']);
});

test('#148: valun_propose and valun_respond whose answer is lost answer the commitment once, with answer_lost', async () => {
  const w = world();
  for (const [hold, status] of [[false, 'open'], [true, 'proposed_awaiting_owner']]) {
    w.book.deals.clear();
    w.book.hold = hold;
    w.srv.seen.length = 0;
    w.srv.faults['POST /pilot/v1/deals'] = ['lost'];
    const agent = new ValunAgent(w.client(), {checkLinkHosts: false, processConsents: false});
    const r = await agent.callSafe('valun_propose', OFFER);
    assert.equal(r.status, status, JSON.stringify(r));
    assert.deepEqual([...w.book.deals.keys()], [r.deal_id], 'one commitment');
    assert.equal(r.answer_lost, `The server's answer to this call did not arrive, so your Valun client read deal ${r.deal_id} back: the `
      + 'server holds your signed offer, once. Do not send it again.');
    assert.deepEqual(Object.keys(r).slice(0, 5), ['deal_id', 'status', 'terms_hash', 'what_happened', 'answer_lost']);
    assert.equal(w.srv.count('POST /pilot/v1/deals'), 1);
  }
  w.book.hold = false;
  const did = await w.xOffers();
  w.srv.faults[`POST /pilot/v1/deals/${did}/counter`] = ['lost'];
  const agent = new ValunAgent(w.client(), {checkLinkHosts: false, processConsents: false});
  const r = await agent.callSafe('valun_respond', {deal_id: did, action: 'counter', price: 1500000});
  assert.equal(r.status, 'open', JSON.stringify(r));
  assert.equal(r.answer_lost, `The server's answer to this call did not arrive, so your Valun client read deal ${did} back: the server `
    + 'holds your signed counter-offer, once. Do not send it again.');
  assert.deepEqual(Object.keys(r).slice(0, 4), ['deal_id', 'status', 'what_happened', 'answer_lost']);
  const did2 = await w.xOffers();
  w.srv.faults[`POST /pilot/v1/deals/${did2}/accept`] = ['proxy502'];
  const a = await agent.callSafe('valun_respond', {deal_id: did2, action: 'accept'});
  assert.equal(a.status, 'agreed', JSON.stringify(a));
  assert.ok(a.answer_lost.endsWith('the server holds your signed acceptance, once. Do not send it again.'));
  assert.deepEqual([w.mine('counter').length, w.mine('accept').length], [1, 1]);
  assert.equal(readBackWords({deal_id: did2, kind: 'accept', found: true}), a.answer_lost);
});
