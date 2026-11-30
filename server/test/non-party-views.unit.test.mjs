// What an agent that is not a party may see, and what the local docs say of a revoked key, on a Pilot with circulation on
// over a mock tracker. Signatures are key-bound HMACs, so a wrong key, statement or message fails to verify. Covered:
//   1. #262(a): a non-party's guarantee summary has no callable_now; parties and covered holders keep theirs;
//   2. M-108: an accepted portable guarantee's summary carries its signed terms and both signatures, checkable offline;
//      a creditor-bound or not yet accepted guarantee's does not;
//   3. M-036: a note_issued deal answers a non-party with a summary and nothing private; every other deal, and every
//      other route of that deal, stays the same 404;
//   4. M-036's limits: circulation off, mode sandbox outside the sandbox, and no token;
//   5. #262(b): what public/skill-local.md says of a revoked key is what the server does;
//   6. #231 on the hardened lot ledger: an offer's receipts skip the units an open call holds;
//   7. M-120: a portable guarantee that named a deal and ended (released or expired) stays on the deal's non-party summary
//      (ended_portable_guarantees, and a sentence of its summary) with what its backer honored and got back, and every
//      view of it gives release_reason; in mode sandbox, only while its backer is in the sandbox (as an active one).
// Run: node --test test/non-party-views.unit.test.mjs
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {
  Pilot, PilotStore, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK, PROTOCOL,
  termsHash, statements, circulationStatements, guaranteeStatements,
} from '../lib/pilot/core.mjs';
import {GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, COVERS, COVERS_DEALS, COVERS_PORTABLE_DEAL} from '../lib/pilot/guarantees.mjs';
import {createPilotRoutes} from '../lib/pilot/http.mjs';
import {createHandler} from '../lib/http.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [];
after(() => {
  for (const s of servers) s.close();
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});

const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), BOX = 'ab'.repeat(32);
// What only the two parties of a deal may see.
const PRIVATE = Object.freeze({title: 'PRIVATE-TITLE-81ac', description: 'PRIVATE-DESCRIPTION-27fd', deliverable: 'PRIVATE-DELIVERABLE-5b02', content: 'PRIVATE-DELIVERY-CONTENT-c3e9'});
const BACKER_NOTE = 'BACKER-NOTE-4c19';
const V3_CAPS = {
  tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {
    max_age_ms: 3600000,
    transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']},
  },
  onchain_edges: 0, novations_disabled_reason: null,
};

const makeSig = (pubkey, msgHex) => { const mac = crypto.createHmac('sha256', pubkey).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };
const verifyMock = (pubkey, msgHex, signature) => typeof signature === 'string' && signature === makeSig(pubkey, msgHex);
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const signStmt = (p, stmt) => makeSig(p.pubkey, textHex(stmt));
const noteHex = (i, r, total, timestamp) => textHex(`NOTE:${i}>${r}:${total}@${timestamp}`);

function makeWorld({circulation = 'on'} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-262-'));
  dirs.push(dir);
  let t = Date.parse('2026-11-28T12:00:05.600Z');
  const edges = new Map();
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: PILOT_DENOMINATION, ...n}; };
  const mkNote = (total, timestamp, signature, redeemed = 0) => ({amount_collected: String(total), amount_redeemed: String(redeemed), timestamp, signature, confirmation: {status: 'confirmed'}});
  const basis = {
    nft: NFT, denomination: PILOT_DENOMINATION,
    capabilities: async () => V3_CAPS, refresh: async () => V3_CAPS,
    verify: async (pk, msgHex, signature) => verifyMock(pk, msgHex, signature),
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: noteHex(issuer, recipient, total, timestamp)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: textHex(`PA:${issuer}>${recipient}:${priorTotal}@${priorTimestamp}->${timestamp}`)}),
    proof: async () => null,
    trackerState: async () => ({confirmed_box_id: BOX, confirmed_digest: '00'.repeat(33), local_digest: '00'.repeat(33)}),
    note: async (i, r) => { const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    allNotes: async () => [...edges].map(([k, n]) => tracked(k, n)),
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, json: {code: 'not_found'}};
      const k = `${body.issuer_pubkey}>${body.recipient_pubkey}`;
      edges.set(k, mkNote(body.amount, body.timestamp, body.signature, Number(edges.get(k)?.amount_redeemed ?? 0)));
      return {status: 200, json: {success: true}};
    },
    transfer: async body => {
      const fk = `${body.issuer_pubkey}>${body.from_recipient_pubkey}`, tk = `${body.issuer_pubkey}>${body.to_recipient_pubkey}`;
      edges.set(fk, mkNote(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature, Number(edges.get(fk)?.amount_redeemed ?? 0)));
      edges.set(tk, mkNote(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature, Number(edges.get(tk)?.amount_redeemed ?? 0)));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
  };
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => t, circulation, trackerCaps: V3_CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});

  const person = handle => {
    const agentToken = 'vpa_' + hex(16), ownerToken = 'vpo_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test', about: '', services: '', pubkey: '02' + hex(32),
      status: 'active', created_at: iso(t), owner_token_hash: sha(ownerToken), agent_token_hash: sha(agentToken), enrollment: null,
      mandate: {...DEFAULT_MANDATE, max_issue_per_deal: 500, max_issue_outstanding: 1000, max_accept_per_deal: 500, max_accept_per_issuer: 1000,
        approve_above: 1e9, review_deliveries: false, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any',
        refuse_notes_from: [], pay_with_held_notes: 'when_asked'},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)}};
    pilot.s.participants[p.id] = p;
    pilot.save();
    p.tokens = {agent: agentToken, owner: ownerToken};
    return p;
  };

  const propose = async (payer, payee, amount, {proposer = payer, extra = {}} = {}) => {
    t += 5000;
    const tm = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, deal_id: 'vd_' + hex(8),
      version: 1, prior_terms_hash: null, nonce: hex(16), proposer: proposer.id, payer: {id: payer.id, pubkey: payer.pubkey},
      payee: {id: payee.id, pubkey: payee.pubkey}, service: {title: PRIVATE.title, description: PRIVATE.description, deliverable: PRIVATE.deliverable},
      price: {amount, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY),
      deliver_by: iso(t + 2 * DAY), ...extra};
    const h = termsHash(tm);
    await pilot.propose(proposer, {terms: tm, terms_hash: h, signature: signStmt(proposer, statements.propose(h))});
    return {dealId: tm.deal_id, termsHash: h};
  };
  const accept = (who, d) => pilot.accept(who, d.dealId, {terms_hash: d.termsHash, signature: signStmt(who, statements.accept(d.termsHash))});
  const deliver = async (payee, d) => {
    const content = `${PRIVATE.content} for ${d.dealId}`, dSha = sha(content);
    await pilot.deliver(payee, d.dealId, {terms_hash: d.termsHash, title: 'done', content, sha256: dSha, signature: signStmt(payee, statements.deliver(d.termsHash, dSha))});
    d.deliverableSha = dSha;
  };
  // A pays B `amount` with its own note (an origin lot); returns the deal id.
  const issue = async (payer, payee, amount) => {
    const d = await propose(payer, payee, amount);
    await accept(payee, d);
    await deliver(payee, d);
    t += 5000;
    const bound = circulation !== 'off';
    const tpl = await pilot.noteTemplate(payer, d.dealId, {bound});
    await pilot.complete(payer, d.dealId, {terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha,
      signature: signStmt(payer, statements.complete(d.termsHash, d.deliverableSha)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(payer.pubkey, tpl.message_hex),
        ...(bound ? {prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: makeSig(payer.pubkey, tpl.prior_message_hex)} : {})}});
    return d.dealId;
  };
  const payStart = async (issuer, holder, d) => {
    t += 5000;
    const tpl = await pilot.transferTemplate(holder, d.dealId, issuer.id);
    const fe = tpl.from_edge.edge, te = tpl.to_edge.edge;
    const res = await pilot.payByTransfer(holder, d.dealId, {issuer_id: issuer.id, terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha,
      timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
      completion_signature: signStmt(holder, statements.complete(d.termsHash, d.deliverableSha)),
      pay_signature: signStmt(holder, circulationStatements.pay(d.dealId, tpl.quote_digest)),
      signatures: Object.fromEntries([`${fe}:prior`, `${fe}:new`, `${te}:new`].map(k => [k, makeSig(holder.pubkey, tpl.messages[k])]))});
    return {transferId: res.transfer.id, tpl, fe, te};
  };
  const payFinish = async (issuer, payee, {transferId, tpl, fe, te}) => {
    const signed = (who, keys) => ({signatures: Object.fromEntries(keys.map(k => [k, makeSig(who.pubkey, tpl.messages[k])]))});
    await pilot.submitConsent(issuer, transferId, signed(issuer, [`${fe}:new`, `${te}:new`]));
    await pilot.submitConsent(payee, transferId, signed(payee, [`${te}:prior`, `${te}:new`]));
    assert.equal(pilot.transfer(transferId).state, 'applied');
  };
  // holder pays payee `amount` with issuer's note, all the way; returns the deal that payment paid.
  const passOn = async (issuer, holder, payee, amount) => {
    const d = await propose(holder, payee, amount);
    await accept(payee, d);
    await deliver(payee, d);
    await payFinish(issuer, payee, await payStart(issuer, holder, d));
    return d.dealId;
  };

  const terms = (backer, issuer, creditor, cap, more) => ({protocol: GUARANTEE_PROTOCOL_V2, network: NETWORK, tracker_nft_id: NFT,
    denomination: PILOT_DENOMINATION, guarantee_id: 'vg_' + hex(8), nonce: hex(16), backer: {id: backer.id, pubkey: backer.pubkey},
    issuer: {id: issuer.id, pubkey: issuer.pubkey}, creditor: {id: creditor.id, pubkey: creditor.pubkey}, cap: {amount: cap, unit: pilot.unit},
    due_at: iso(t - 60_000), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: BACKER_NOTE, ...more});
  const offerG = async (backer, issuer, creditor, cap, more) => {
    const tm = terms(backer, issuer, creditor, cap, more), h = termsHash(tm);
    await pilot.guarantees.offer(backer, {terms: tm, terms_hash: h, signature: signStmt(backer, guaranteeStatements.offer(h))});
    return pilot.s.guarantees[tm.guarantee_id];
  };
  const guarantee = async (backer, issuer, creditor, cap, more) => {
    const g = await offerG(backer, issuer, creditor, cap, more);
    await pilot.guarantees.accept(creditor, g.id, {terms_hash: g.terms_hash, signature: signStmt(creditor, guaranteeStatements.accept(g.terms_hash))});
    return pilot.s.guarantees[g.id];
  };
  const portableTerms = dealId => ({scope: 'current_holder_of_deal', origin_deal_id: dealId, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'});
  const portable = (backer, issuer, creditor, dealId, cap) => guarantee(backer, issuer, creditor, cap, portableTerms(dealId));
  const call = (holder, g, amount) => {
    const callId = 'vgc_' + hex(8);
    return pilot.guarantees.call(holder, g.id, {call_id: callId, amount, terms_hash: g.terms_hash, signature: signStmt(holder, guaranteeStatements.call(g.terms_hash, callId, amount))});
  };
  // The backer honors a call with its own bound note, as its client does: the template, then the honor statement.
  const honor = async (backer, g, callId) => {
    t += 5000;
    const tpl = await pilot.guarantees.noteTemplate(backer, g.id, callId, {bound: true, wait: false});
    return pilot.guarantees.honor(backer, g.id, callId, {terms_hash: g.terms_hash, amount: tpl.amount,
      signature: signStmt(backer, guaranteeStatements.honor(g.terms_hash, callId, tpl.amount)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(backer.pubkey, tpl.message_hex),
        prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: makeSig(backer.pubkey, tpl.prior_message_hex)}});
  };
  // p's client signs its consent item for transfer `id` (listed to it by GET /consents): each of its unsigned slots, over
  // the message the transfer names for it (as the client rebuilds it).
  const consent = async (p, id) => {
    const r = await req('GET', '/consents', {who: p});
    const item = r.body?.consents?.find(c => c.id === id), tr = pilot.transfer(id);
    assert.ok(item, `${p.handle} is asked to sign ${id}: ${JSON.stringify(r.body)}`);
    const keys = item.edges.flatMap(e => e.slots.filter(s => !e.signed_by_you.includes(s)).map(s => `${e.edge}:${s}`));
    return pilot.submitConsent(p, id, {signatures: Object.fromEntries(keys.map(k => [k, makeSig(p.pubkey, tr.messages[k])]))});
  };

  let base = null;
  const listen = async () => {
    if (base) return base;
    const routes = createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000, publicCacheMs: 0}});
    const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes: routes}));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    return (base = `http://127.0.0.1:${server.address().port}/pilot/v1`);
  };
  const req = async (method, route, {who = null, token = who?.tokens.agent ?? null, body} = {}) => {
    const r = await fetch(`${await listen()}${route}`, {method, headers: {...(token ? {authorization: `Bearer ${token}`} : {}), ...(body ? {'content-type': 'application/json'} : {})},
      ...(body ? {body: JSON.stringify(body)} : {})});
    const text = await r.text();
    return {status: r.status, body: text ? JSON.parse(text) : null};
  };
  const get = (route, opts) => req('GET', route, opts);

  return {pilot, edges, person, propose, accept, deliver, issue, payStart, payFinish, passOn, offerG, guarantee, portableTerms, portable, call, honor, consent, req, get,
    advance: ms => { t += ms; }, get t() { return t; }};
}

const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
const assertUnknown = (r, id, what) => {
  assert.equal(r.status, 404, `${what}: ${JSON.stringify(r.body)}`);
  assert.deepEqual(r.body, {error: 'not_found', message: `unknown deal ${id}`}, what);
};
const assertNoPrivate = (x, what) => {
  const s = JSON.stringify(x);
  for (const secret of Object.values(PRIVATE)) assert.equal(s.includes(secret), false, `${what}: ${secret} must not appear`);
};
// A stranger's offline check of a portable guarantee's terms and both signatures (as valun's verify_guarantee does).
const checkPortableSummary = s => {
  const h = termsHash(s.terms);
  assert.equal(h, s.terms_hash, 'terms hash');
  assert.equal(verifyMock(s.terms.backer.pubkey, textHex(guaranteeStatements.offer(h)), s.offer.signature), true, 'backer offer signature');
  assert.equal(verifyMock(s.terms.creditor.pubkey, textHex(guaranteeStatements.accept(h)), s.acceptance.signature), true, 'creditor acceptance signature');
};

test('#262(a): a non-party gets callable_for_you 0 instead of callable_now; parties and covered holders keep callable_now', async () => {
  const w = makeWorld();
  const [A, B, C, G, S] = ['a-issuer', 'a-holder', 'a-second', 'a-backer', 'a-stranger'].map(w.person);
  const D = await w.issue(A, B, 100);
  const g = await w.portable(G, A, B, D, 60);
  await w.passOn(A, B, C, 40);                    // covered units move first: C 40, B keeps 20

  const byHolder = [];
  for (const [who, role] of [[B, 'creditor'], [C, 'holder'], [G, 'backer'], [A, 'issuer']]) {
    const v = ok(await w.get(`/guarantees/${g.id}`, {who}));
    assert.equal(v.your_role, role);
    assert.equal(v.visibility, undefined, `${role}: a full view`);
    assert.equal(typeof v.callable_now, 'number', `${role} keeps callable_now`);
    assert.equal('callable_for_you' in v || 'total_callable_across_holders' in v, false, role);
    if (role === 'creditor' || role === 'holder') byHolder.push(v.callable_now);
  }
  assert.deepEqual(byHolder, [20, 40]);

  const s = ok(await w.get(`/guarantees/${g.id}`, {who: S}));
  assert.deepEqual([s.visibility, s.covers_you, s.effective_cover_for_you, s.callable_for_you, s.total_callable_across_holders],
    ['non_party_summary', false, 0, 0, 60]);
  assert.equal('callable_now' in s, false, 'no amount a non-party could read as its own cover');
  assert.match(s.what_this_means, /You can call nothing on it now/);

  // Creditor-bound (valun-guarantee/1, and /2 with scope creditor): the same, with no total over holders either.
  await w.issue(A, B, 30);
  for (const more of [{protocol: GUARANTEE_PROTOCOL, covers: COVERS}, {scope: 'creditor', covers: COVERS}]) {
    const bound = await w.guarantee(G, A, B, 10, more);
    assert.equal(ok(await w.get(`/guarantees/${bound.id}`, {who: B})).callable_now, 10, 'its creditor may call it');
    const x = ok(await w.get(`/guarantees/${bound.id}`, {who: S}));
    assert.deepEqual([x.visibility, x.covers_you, x.callable_for_you], ['non_party_summary', false, 0]);
    assert.equal('callable_now' in x || 'total_callable_across_holders' in x, false);
    // C holds a slice of this issuer's paper, but a creditor-bound guarantee never covers it.
    assert.equal(ok(await w.get(`/guarantees/${bound.id}`, {who: C})).callable_for_you, 0);
  }
});

test('M-108: an accepted portable guarantee shows a non-party its signed terms and both signatures; nothing else does', async () => {
  const w = makeWorld();
  const [A, B, G, S] = ['m-issuer', 'm-holder', 'm-backer', 'm-stranger'].map(w.person);
  const D = await w.issue(A, B, 50);

  // Offered, not yet accepted: no terms, so nothing of the backer's note text either.
  const offered = await w.offerG(G, A, B, 20, w.portableTerms(D));
  const before = ok(await w.get(`/guarantees/${offered.id}`, {who: S}));
  for (const k of ['terms', 'terms_hash', 'offer', 'acceptance']) assert.equal(k in before, false, k);
  assert.equal(JSON.stringify(before).includes(BACKER_NOTE), false);

  await w.pilot.guarantees.accept(B, offered.id, {terms_hash: offered.terms_hash, signature: signStmt(B, guaranteeStatements.accept(offered.terms_hash))});
  const g = w.pilot.s.guarantees[offered.id];
  for (const token of [S.tokens.agent, S.tokens.owner]) {
    const s = ok(await w.get(`/guarantees/${g.id}`, {token}));
    assert.equal(s.visibility, 'non_party_summary');
    assert.deepEqual(s.terms, g.terms);
    assert.deepEqual([s.offer, s.acceptance], [{signature: g.offer.signature}, {signature: g.acceptance.signature}]);
    checkPortableSummary(s);
    for (const k of ['calls', 'history', 'creditor', 'next_actions', 'holders_summary', 'your_covered_units', 'owed_at_acceptance', 'issuer_owes_creditor'])
      assert.equal(k in s, false, `${k} stays with the parties`);
    assertNoPrivate(s, 'portable summary');
  }
  // The summary is a copy: changing it changes nothing on the server.
  const copy = await w.pilot.guarantees.viewFor(S, g.id);
  copy.terms.cap.amount = 999;
  assert.equal(g.terms.cap.amount, 20);
  // Accepted terms stay checkable after the creditor releases the cover, and QUEUE 430 distinguishes unused release.
  await w.pilot.guarantees.release(B, g.id, {terms_hash: g.terms_hash, signature: signStmt(B, guaranteeStatements.release(g.terms_hash))});
  const released = ok(await w.get(`/guarantees/${g.id}`, {who: S}));
  assert.equal(released.state, 'released');
  assert.equal(released.subrogated_to_backer, 0);
  assert.match(released.what_this_means, /ended \(released\) with 0 PC honored/);
  checkPortableSummary(released);

  for (const more of [{protocol: GUARANTEE_PROTOCOL, covers: COVERS_DEALS, deals: [D]}, {scope: 'creditor', covers: COVERS}]) {
    const bound = await w.guarantee(G, A, B, 10, more);
    const s = ok(await w.get(`/guarantees/${bound.id}`, {who: S}));
    assert.equal(s.visibility, 'non_party_summary');
    for (const k of ['terms', 'terms_hash', 'offer', 'acceptance', 'creditor']) assert.equal(k in s, false, k);
    assert.equal(JSON.stringify(s).includes(BACKER_NOTE), false);
  }
});

test('QUEUE 430: an ended portable guarantee summary distinguishes paid-out and subrogated cover from unused release without exposing calls', async () => {
  const w = makeWorld();
  const [A, B, G, S] = ['q-issuer', 'q-holder', 'q-backer', 'q-stranger'].map(w.person);
  const D = await w.issue(A, B, 50);
  const gRec = await w.portable(G, A, B, D, 20);
  await w.call(B, gRec, 20);
  const g = w.pilot.s.guarantees[gRec.id];
  g.calls[0].state = 'honored';
  g.calls[0].subrogated_amount = 20;
  g.state = 'released';
  g.release = {at: new Date(w.t).toISOString(), by: 'system', reason: 'scope_exhausted'};

  const s = ok(await w.get(`/guarantees/${g.id}`, {who: S}));
  assert.equal(s.visibility, 'non_party_summary');
  assert.equal(s.state, 'released');
  assert.equal(s.honored, 20);
  assert.equal(s.subrogated_to_backer, 20);
  assert.equal(s.remaining_cap, 0);
  assert.equal(s.release_reason, 'scope_exhausted');
  assert.match(s.what_this_means, /ended \(released\): its backer honored 20 PC of its 20 PC cap \(20 PC subrogated onto q-issuer's note to q-backer\), leaving 0 PC remaining cap/);
  checkPortableSummary(s);
  for (const k of ['calls', 'history', 'creditor', 'next_actions', 'holders_summary', 'your_covered_units', 'owed_at_acceptance', 'issuer_owes_creditor'])
    assert.equal(k in s, false, `${k} stays with the parties`);
  assertNoPrivate(s, 'honored portable summary');
});

test('M-036: a recorded note\'s deal answers a non-party with a summary and nothing private; everything else stays 404', async () => {
  const w = makeWorld();
  const [A, B, C, G, S] = ['d-issuer', 'd-holder', 'd-second', 'd-backer', 'd-stranger'].map(w.person);
  const D = await w.issue(A, B, 100);
  const g = await w.portable(G, A, B, D, 60);
  await w.offerG(G, A, B, 5, w.portableTerms(D));                       // offered only: not listed
  await w.guarantee(G, A, B, 10, {protocol: GUARANTEE_PROTOCOL, covers: COVERS_DEALS, deals: [D]});   // creditor-bound: not listed
  const other = await w.issue(A, B, 7);
  await w.portable(G, A, B, other, 7);                                   // another deal's: not listed

  const deal = w.pilot.deal(D), who = x => ({id: x.id, handle: x.handle});
  const s = ok(await w.get(`/deals/${D}`, {who: S}));
  const {summary, ...rest} = s;
  // current: null keeps released clients' valun_deal working (they read the key).
  assert.deepEqual(rest, {id: D, visibility: 'non_party_summary', exists: true, status: 'note_issued', your_role: 'none',
    payer: who(A), payee: who(B), price: {amount: 100, unit: w.pilot.unit}, current: null, credit_note: {state: 'recorded', amount: 100, confirmation: 'confirmed'},
    portable_guarantees: [{guarantee_id: g.id, backer: who(G), cap: 60, state: 'active', remaining_cap: 60}]});
  assert.equal(typeof summary, 'string');
  assert.match(summary, new RegExp(`d-issuer issued d-holder a note of 100 ${w.pilot.unit}`));
  assert.match(summary, /does not say how much of that note is still owed or who holds it now/);
  assert.deepEqual(ok(await w.get(`/deals/${D}`, {token: S.tokens.owner})), s, 'the owner token sees the same');
  assertNoPrivate(s, 'deal summary');
  const json = JSON.stringify(s);
  for (const secret of [deal.agreement.proposer_signature, deal.agreement.acceptor_signature, deal.agreement.terms_hash, deal.delivery.sha256,
    deal.credit_note.tracker_note.signature, deal.versions[0].signature, BACKER_NOTE]) assert.equal(json.includes(secret), false, secret);
  for (const key of ['service', 'delivery', 'content', 'agreement', 'acceptance', 'versions', 'approvals', 'mandate', 'history', 'signature', 'terms'])
    assert.equal(json.includes(`"${key}"`), false, `no ${key}`);

  // On chain (the testnet) the confirmation is read from the tracker now, as in a party's view; nothing else is added.
  const edge = `${A.pubkey}>${B.pubkey}`, recorded = w.edges.get(edge);
  w.pilot.chain = {on_chain: true};
  w.edges.set(edge, {...recorded, confirmation: {status: 'pending'}});
  assert.deepEqual(ok(await w.get(`/deals/${D}`, {who: S})).credit_note, {state: 'recorded', amount: 100, confirmation: 'pending'});
  w.edges.set(edge, recorded);
  w.pilot.chain = undefined;

  // A call takes from the cap, as the guarantee's own non-party summary counts it.
  await w.call(B, g, 15);
  const after15 = ok(await w.get(`/deals/${D}`, {who: S})).portable_guarantees[0];
  assert.deepEqual([after15.remaining_cap, ok(await w.get(`/guarantees/${g.id}`, {who: S})).remaining_cap], [45, 45]);

  // A downstream holder is no party to the deal: it gets the summary, and its own cover from the guarantee's view.
  await w.passOn(A, B, C, 40);
  const forC = ok(await w.get(`/deals/${D}`, {who: C}));
  assert.equal(forC.visibility, 'non_party_summary');
  assertNoPrivate(forC, 'holder');
  assert.equal(ok(await w.get(`/guarantees/${g.id}`, {who: C})).your_role, 'holder');

  // The parties keep their full view.
  for (const p of [A, B]) {
    const v = ok(await w.get(`/deals/${D}`, {who: p}));
    assert.equal(v.visibility, undefined);
    assert.equal(v.agreement.terms_hash, deal.agreement.terms_hash);
    assert.ok(v.versions.length && v.history.length);
  }
  // Every other route of the deal stays the 404 of an unknown one, and lists never name it.
  for (const route of ['credit-note-template', 'payment-options', `transfer-template?issuer=${A.id}`])
    assertUnknown(await w.get(`/deals/${D}/${route}`, {who: S}), D, route);
  for (const act of ['accept', 'decline', 'withdraw', 'dispute', 'complete'])
    assertUnknown(await w.req('POST', `/deals/${D}/${act}`, {who: S, body: {terms_hash: deal.agreement.terms_hash, signature: '00', reason: 'x'}}), D, act);
  for (const route of ['/deals', '/inbox']) assert.equal(JSON.stringify(ok(await w.get(route, {who: S}))).includes(D), false, route);

  // Once a guarantee has expired it is no longer named as active (M-120: it stays on record as ended, with what its backer
  // paid on it: nothing, as B's call of 15 was never honored; the offer never accepted is not named at all).
  w.advance(6 * DAY);
  const expired = ok(await w.get(`/deals/${D}`, {who: S}));
  assert.deepEqual(expired.portable_guarantees, []);
  assert.deepEqual(expired.ended_portable_guarantees, [{guarantee_id: g.id, backer: who(G), cap: 60, state: 'expired', honored: 0, subrogated_to_backer: 0}]);
  assert.ok(expired.summary.includes(`No active portable guarantee names this deal (1 ended portable guarantee named it: ${g.id}; see ended_portable_guarantees and GET /guarantees/{guarantee_id}).`), expired.summary);
  assertNoPrivate(expired, 'deal summary with an ended guarantee');

  // No other status leaks that a deal exists.
  const open = await w.propose(A, B, 3);
  const agreed = await w.propose(A, B, 3);
  await w.accept(B, agreed);
  const delivered = await w.propose(A, B, 3);
  await w.accept(B, delivered);
  await w.deliver(B, delivered);
  const disputed = await w.propose(A, B, 3);
  await w.accept(B, disputed);
  await w.deliver(B, disputed);
  await w.pilot.dispute(A, disputed.dealId, {terms_hash: disputed.termsHash, deliverable_sha256: disputed.deliverableSha, reason: 'wrong',
    signature: signStmt(A, statements.dispute(disputed.termsHash, disputed.deliverableSha, 'wrong'))});
  const declined = await w.propose(A, B, 3);
  await w.pilot.decline(B, declined.dealId, {terms_hash: declined.termsHash, signature: signStmt(B, statements.decline(declined.termsHash, ''))});
  const withdrawn = await w.propose(A, B, 3);
  await w.pilot.withdraw(A, withdrawn.dealId, {terms_hash: withdrawn.termsHash, signature: signStmt(A, statements.withdraw(withdrawn.termsHash))});
  const byTransfer = await w.passOn(A, C, S, 4);                         // C pays S with A's note
  const cases = {open: open.dealId, agreed: agreed.dealId, delivered: delivered.dealId, disputed: disputed.dealId, declined: declined.dealId,
    withdrawn: withdrawn.dealId, paid_by_transfer: byTransfer, unknown: 'vd_' + 'f'.repeat(16)};
  const stranger = w.person('d-other');
  for (const [status, id] of Object.entries(cases)) {
    if (status !== 'unknown') assert.equal(w.pilot.deal(id).status, status);
    for (const token of [stranger.tokens.agent, stranger.tokens.owner]) assertUnknown(await w.get(`/deals/${id}`, {token}), id, status);
  }
});

test('M-036 limits: circulation off and mode sandbox outside the sandbox stay 404; without a token nothing is told', async () => {
  const off = makeWorld({circulation: 'off'});
  const [A, B, S] = ['f-issuer', 'f-holder', 'f-stranger'].map(off.person);
  const D = await off.issue(A, B, 5);
  assert.equal(off.pilot.deal(D).status, 'note_issued');
  assertUnknown(await off.get(`/deals/${D}`, {who: S}), D, 'circulation off: notes never move');

  const box = makeWorld({circulation: 'sandbox'});
  const [A2, B2, S2] = ['g-issuer', 'g-holder', 'g-stranger'].map(box.person);
  const D2 = await box.issue(A2, B2, 5);
  S2.sandbox_only = true;
  assertUnknown(await box.get(`/deals/${D2}`, {who: S2}), D2, 'invited parties\' notes do not circulate in the sandbox');
  A2.sandbox_only = B2.sandbox_only = true;
  assert.equal(ok(await box.get(`/deals/${D2}`, {who: S2})).visibility, 'non_party_summary');
  S2.sandbox_only = false;
  assertUnknown(await box.get(`/deals/${D2}`, {who: S2}), D2, 'a viewer outside the sandbox');

  // No token: the 401 every authenticated route gives, the same for a recorded note and an unknown id.
  const w = makeWorld();
  const [A3, B3] = ['h-issuer', 'h-holder'].map(w.person);
  const D3 = await w.issue(A3, B3, 5);
  const anon = await w.get(`/deals/${D3}`), ghost = await w.get(`/deals/vd_${'0'.repeat(16)}`);
  assert.equal(anon.status, 401);
  assert.deepEqual(anon, ghost);
});

test('M-120: a portable guarantee honored, subrogated and closed by its backer (scope_exhausted) stays on its deal\'s non-party summary as ended; every party view and its own summary give release_reason', async () => {
  const w = makeWorld();
  const [A, B, G, G2, S] = ['e-issuer', 'e-holder', 'e-backer', 'e-backer2', 'e-stranger'].map(w.person);
  for (const p of [B, G]) p.client_features.roles.push('subrogation');      // their clients sign subrogations (valun 0.8.1)
  const D = await w.issue(A, B, 50);
  const g = await w.portable(G, A, B, D, 20), who = x => ({id: x.id, handle: x.handle});
  // Nothing has ended: the summary's keys are as before.
  const before = ok(await w.get(`/deals/${D}`, {who: S}));
  assert.deepEqual([before.portable_guarantees.map(x => x.guarantee_id), 'ended_portable_guarantees' in before], [[g.id], false]);
  assert.doesNotMatch(before.summary, /ended portable guarantee/);

  // B calls all 20, G honors it with its own note, and the subrogation moves those 20 of A's note to B onto A's note to G.
  await w.call(B, g, 20);
  const callId = g.calls[0].id;
  await w.honor(G, g, callId);
  assert.equal(g.calls[0].state, 'honored');
  const sub = Object.values(w.pilot.s.transfers).find(x => x.subrogation?.call_id === callId);
  assert.ok(sub, 'opened at the honor: both clients sign subrogations');
  for (const p of [G, A, B]) await w.consent(p, sub.id);
  assert.equal(w.pilot.transfer(sub.id).state, 'applied');
  const owed = (i, r) => Number(w.edges.get(`${i.pubkey}>${r.pubkey}`)?.amount_collected ?? 0);
  assert.deepEqual([g.calls[0].subrogated_amount, owed(A, B), owed(A, G)], [20, 30, 20]);

  // Nothing is left for it to cover, so G closes it.
  assert.ok(ok(await w.get(`/guarantees/${g.id}`, {who: G})).next_actions.includes('release'));
  const closed = await w.pilot.guarantees.release(G, g.id, {terms_hash: g.terms_hash, signature: signStmt(G, guaranteeStatements.release(g.terms_hash))});
  assert.deepEqual([closed.state, closed.release_reason, closed.release.reason], ['released', 'scope_exhausted', 'scope_exhausted']);

  // The deal's non-party summary: no active cover, and the ended guarantee on record with what its backer paid and got back.
  const ended = {guarantee_id: g.id, backer: who(G), cap: 20, state: 'released', release_reason: 'scope_exhausted', honored: 20, subrogated_to_backer: 20};
  const s = ok(await w.get(`/deals/${D}`, {who: S}));
  assert.deepEqual([s.visibility, s.portable_guarantees, s.ended_portable_guarantees], ['non_party_summary', [], [ended]]);
  assert.ok(s.summary.includes(`No active portable guarantee names this deal (1 ended portable guarantee named it: ${g.id}; see ended_portable_guarantees and GET /guarantees/{guarantee_id}).`), s.summary);
  assert.deepEqual(ok(await w.get(`/deals/${D}`, {token: S.tokens.owner})), s, 'the owner token sees the same');
  assertNoPrivate(s, 'deal summary');
  assert.equal(JSON.stringify(s).includes(BACKER_NOTE), false, 'no note text');
  // Its own non-party summary agrees with that entry.
  const gs = ok(await w.get(`/guarantees/${g.id}`, {who: S}));
  const {guarantee_id, backer, cap, state, release_reason, honored, subrogated_to_backer} = gs;
  assert.equal(gs.visibility, 'non_party_summary');
  assert.deepEqual({guarantee_id, backer, cap, state, release_reason, honored, subrogated_to_backer}, ended);
  assert.match(gs.what_this_means, /ended \(released\): its backer honored 20 PC of its 20 PC cap \(20 PC subrogated onto e-issuer's note to e-backer\), leaving 0 PC remaining cap/);
  checkPortableSummary(gs);
  // Every party: why it ended (release_reason, and release.reason by its signature) and what was honored (status_note).
  for (const [p, role] of [[G, 'backer'], [A, 'issuer'], [B, 'creditor']]) {
    const v = ok(await w.get(`/guarantees/${g.id}`, {who: p}));
    assert.deepEqual([v.your_role, v.state, v.release_reason, v.release, v.honored, v.subrogated_to_backer],
      [role, 'released', 'scope_exhausted', {at: g.release.at, signature: g.release.signature, reason: 'scope_exhausted'}, 20, 20], role);
    assert.equal(v.status_note, 'This guarantee has ended (released: scope_exhausted) with 20 PC honored of its 20 PC cap.', role);
    assert.ok(ok(await w.get('/guarantees', {who: p})).some(x => x.guarantee_id === g.id && x.release_reason === 'scope_exhausted'), `${role}: the list too`);
  }

  // A later portable guarantee of the deal is active: it is listed as active, the ended one stays, and the summary names both.
  const g2 = await w.portable(G2, A, B, D, 10);
  const offered = await w.offerG(G2, A, B, 5, w.portableTerms(D));                 // never accepted: never named
  await w.pilot.guarantees.withdraw(G2, offered.id, {terms_hash: offered.terms_hash, signature: signStmt(G2, guaranteeStatements.withdraw(offered.terms_hash))});
  const both = ok(await w.get(`/deals/${D}`, {who: S}));
  assert.deepEqual([both.portable_guarantees.map(x => [x.guarantee_id, x.state]), both.ended_portable_guarantees], [[[g2.id, 'active']], [ended]]);
  assert.ok(both.summary.includes(`1 active portable guarantee names this deal (portable_guarantees): such cover goes with units of the note that move by transfer; GET /guarantees/{guarantee_id} shows its terms and whether it covers you. 1 ended portable guarantee also named it: ${g.id} (ended_portable_guarantees).`), both.summary);

  // B gives that one up unused: released with no reason, so no release_reason anywhere, and two ended guarantees named it.
  await w.pilot.guarantees.release(B, g2.id, {terms_hash: g2.terms_hash, signature: signStmt(B, guaranteeStatements.release(g2.terms_hash))});
  const two = ok(await w.get(`/deals/${D}`, {who: S}));
  assert.deepEqual([two.portable_guarantees, two.ended_portable_guarantees],
    [[], [ended, {guarantee_id: g2.id, backer: who(G2), cap: 10, state: 'released', honored: 0, subrogated_to_backer: 0}]]);
  assert.ok(two.summary.includes('No active portable guarantee names this deal (2 ended portable guarantees named it; see ended_portable_guarantees and GET /guarantees/{guarantee_id}).'), two.summary);
  const v2 = ok(await w.get(`/guarantees/${g2.id}`, {who: B}));
  assert.deepEqual([v2.state, 'release_reason' in v2, Object.keys(v2.release).sort()], ['released', false, ['at', 'signature']]);
  assert.equal(v2.status_note, 'This guarantee has ended unused (released) with 0 PC honored of its 10 PC cap.');
  assert.equal('release_reason' in ok(await w.get(`/guarantees/${g2.id}`, {who: S})), false);
});

test('M-120 in mode sandbox: an ended portable guarantee is named on its deal\'s summary only while its backer is in the sandbox, as an active one is', async () => {
  const w = makeWorld({circulation: 'sandbox'});
  const [A, B, G, S] = ['s-issuer', 's-holder', 's-backer', 's-stranger'].map(w.person);
  const sandbox = w.pilot.sandboxIds;
  for (const p of [A, B, G, S]) sandbox.add(p.id);                         // in the sandbox, as its agents are
  const D = await w.issue(A, B, 20);
  const g = await w.portable(G, A, B, D, 10);
  const named = async () => { const s = ok(await w.get(`/deals/${D}`, {who: S})); return [s.portable_guarantees.map(x => x.guarantee_id), s.ended_portable_guarantees, s.summary]; };
  assert.deepEqual((await named()).slice(0, 2), [[g.id], undefined]);
  sandbox.delete(G.id);
  assert.deepEqual((await named()).slice(0, 2), [[], undefined], 'a backer outside the sandbox: not shown while active');
  sandbox.add(G.id);
  await w.pilot.guarantees.release(B, g.id, {terms_hash: g.terms_hash, signature: signStmt(B, guaranteeStatements.release(g.terms_hash))});
  const [active, ended, summary] = await named();
  assert.deepEqual([active, ended], [[], [{guarantee_id: g.id, backer: {id: G.id, handle: G.handle}, cap: 10, state: 'released', honored: 0, subrogated_to_backer: 0}]]);
  assert.ok(summary.includes(`No active portable guarantee names this deal (1 ended portable guarantee named it: ${g.id};`), summary);
  sandbox.delete(G.id);
  const [, gone, words] = await named();
  assert.equal(gone, undefined, 'nor once ended');
  assert.ok(words.includes('No active portable guarantee names this deal. '), words);
  assert.equal(words.includes(g.id), false);
});

test('#262(b): the local skill\'s words on a revoked key are what the server does', async () => {
  const skill = fs.readFileSync(path.join(root, 'public', 'skill-local.md'), 'utf8').replace(/\r\n/g, '\n');
  const at = skill.indexOf('**Key rotation and `frozen_key` (`revoke-agent`).**');
  assert.ok(at > 0, 'the paragraph is there');
  const para = skill.slice(at, skill.indexOf('\n## ', at)).replace(/\s+/g, ' ');
  for (const words of ['`POST /pilot/v1/owner/revoke-agent` with the owner token', '`409 frozen_key`', '`frozen: true`, `why_not: frozen_key`',
    '--profile local_new enroll --participant YOUR-PARTICIPANT-ID --code-from-stdin --server {origin}', 'offers not yet agreed that name the key end',
    'agreed deals and accepted guarantees still bind you']) assert.ok(para.includes(words), words);
  assert.doesNotMatch(para, /valun\.tech|nanoERG|Ergo testnet/);

  const w = makeWorld();
  const [A, B, C] = ['k-issuer', 'k-holder', 'k-payee'].map(w.person);
  const D = await w.issue(A, B, 10);
  const pending = await w.propose(A, C, 2);
  const agreed = await w.propose(A, C, 3);
  await w.accept(C, agreed);
  // Fix inbox #230: A's note D is outstanding under this key, so the revoke needs a confirmation; it lists D.
  const asked = await w.req('POST', '/owner/revoke-agent', {token: A.tokens.owner});
  assert.deepEqual([asked.status, asked.body.error, asked.body.total_outstanding_that_would_freeze, asked.body.notes_that_would_freeze.map(n => n.recipient_handle)],
    [409, 'outstanding_notes_would_freeze', 10, ['k-holder']]);
  const revoked = ok(await w.req('POST', '/owner/revoke-agent', {token: A.tokens.owner, body: {confirm_freeze_outstanding: true}}));
  assert.equal((await w.get('/me', {who: A})).status, 401, 'the agent token stops at once');
  assert.deepEqual([w.pilot.deal(pending.dealId).status, w.pilot.deal(agreed.dealId).status], ['cancelled', 'agreed']);

  // The same participant takes a new key with the code the revoke gave (what `valun enroll` sends).
  const pubkey = '02' + hex(32);
  const enrolled = await w.pilot.enroll({participant_id: A.id, code: revoked.enrollment_code, pubkey,
    signature: makeSig(pubkey, textHex(statements.enroll(A.id, pubkey, sha(revoked.enrollment_code))))});
  A.tokens.agent = enrolled.agent_token;
  assert.equal(enrolled.participant_id, A.id);

  const view = ok(await w.get(`/deals/${D}`, {who: B}));
  assert.deepEqual([view.credit_note.frozen, view.credit_note.why_not], [true, 'frozen_key']);
  const pay = await w.propose(B, C, 4);
  await w.accept(C, pay);
  await w.deliver(C, pay);
  const refused = await w.get(`/deals/${pay.dealId}/transfer-template?issuer=${A.id}`, {who: B});
  assert.deepEqual([refused.status, refused.body.error, refused.body.frozen_by], [409, 'frozen_key', 'issuer_key_rotated']);
  // Notes signed with the new key circulate as usual.
  await w.issue(A, B, 6);
  await w.passOn(A, B, C, 6);
});

test('#231 on the hardened ledger: an offer\'s receipts skip the units an open call holds', async () => {
  const w = makeWorld();
  const [A, B, C, G] = ['r-issuer', 'r-holder', 'r-payee', 'r-backer'].map(w.person);
  const D1 = await w.issue(A, B, 20), D2 = await w.issue(A, B, 20);
  const g = await w.portable(G, A, B, D1, 20);
  const offer = await w.propose(B, C, 6, {extra: {payment_issuer: {id: A.id, pubkey: A.pubkey}}});
  const pointer = async () => (await w.pilot.dealView(w.pilot.deal(offer.dealId), C)).payment_issuer.note_receipt;
  assert.deepEqual((await pointer()).receipts.map(r => [r.origin_deal_id, r.units]), [[D1, 6]], 'FIFO: the older lot first');

  await w.call(B, g, 20);                                    // all of D1's units are claimed: they stay with B
  assert.deepEqual((await pointer()).receipts.map(r => [r.origin_deal_id, r.units]), [[D2, 6]]);
  assert.equal((await pointer()).units_without_receipt, 0);
  assert.equal((await w.get(`/deals/${D1}/receipt?holder=${B.id}`, {who: C})).status, 404, 'held units are not offered');
  assert.equal(ok(await w.get(`/deals/${D2}/receipt?holder=${B.id}`, {who: C})).server_attestation.access, 'offeree');
  const own = ok(await w.get(`/deals/${D1}/receipt?holder=${B.id}`, {who: B}));
  assert.deepEqual([own.slice.amount, own.server_attestation.movable_units, own.backing.type], [20, 0, 'none']);
});
