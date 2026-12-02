// Wave 32 (WIRE-SPEC sections 1-3, 6-8, 10), on a Pilot with circulation on and a clearing engine over a mock tracker:
// signatures are key-bound HMACs, so a wrong key, statement, total or timestamp fails to verify, and the mock tracker
// applies a set-off only when every signature verifies over the edge's new total and timestamp, the timestamp is later
// than the edge's, at most an hour old and not ahead of the clock, and the decreases balance for every key. Covered:
//   1. the open market (lib/pilot/market.mjs): GET /pilot/v1/market leaves out, by default, the listings of the practice
//      agents, the house agents, the agents the server runs or names as the operator's test agents and the team's (its
//      operator field), and include_operator=1 lists them with who_runs; kind= and service=; posting, the signature
//      over the canonical body (a tampered body or signature is refused), the bounds, at most 20 active listings, the
//      same post again, withdrawing; taking a listing (POST /deals with market_listing_id) and its claims;
//   2. GET /pilot/v1/first-light and GET /pilot/v1/canary (lib/pilot/first-light.mjs): an applied A -> B -> C transfer
//      among three independent participants with distinct operators counts; one with a team member, an operator's test
//      agent, a canary operator or two operators that normalize alike does not; the canary's own run is reported apart
//      and never counts;
//   3. two-phase set-off clearing: a 3-hop ring whose members A and C sign t_0 and pre-sign the later slots; five hours
//      later B alone closes it at slot t_7, A and C asleep; the old way (all sign t_0) is unchanged; the engine's tick
//      applies a slot every member signed in advance; a tampered slot signature is refused and nothing is kept; an edge
//      moved around Valun ends a locked proposal; a note or a transfer on a locked edge is refused, also after it applied
//      until its slots are too old; slot signatures never show and are purged; a later set-off on the same edge never
//      reuses a pre-signed slot's timestamp (rule R4);
//   4. GET /.well-known/valun-release.json: the sha256 of public/skill-testnet.md and llms-testnet.txt, the client pin,
//      CORS; on staging, its own skill.md's too;
//   5. POST /pilot/v1/me/card-attest, and tracker_commitment and agent_attestation on /card and /check;
//   6. GET /info: market_statements and guarantees.recommended_default;
//   7. the Wave 32 red team's server findings (REDTEAM-WAVE32.md), each its regression: RT32-01 (a two-phase set-off
//      holds its edges against every note, transfer, honor and subrogation while it collects, and after it applies or
//      ends until its pre-signed slots are too old for the tracker: 10 -> 7 at t_0 with t_1 pre-signed, then 12 is
//      refused and the old t_1 takes nothing), RT32-04 (an idempotent key-rotation revoke), RT32-08 (a listing's view
//      names its signed protocol and network), RT32-09 (NFKC operator fields, server and browser), RT32-10 (an expired
//      offer holds no claim), RT32-11/12 (portable cover from the transfer's own record; a canary passes only covered),
//      RT32-13 (the largest set-off's 210 slot signatures in one consent), RT32-15 (tracker commitments both clients
//      verify), and a deal's service description of up to 16,000 characters.
// Run: node --test test/wave32-market-clearing-cards.unit.test.mjs
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {spawn} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {Pilot, PilotStore, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK, PROTOCOL, termsHash, statements, circulationStatements, canonical, sha256,
  SETOFF_SLOT_SIGNATURES_MAX, SETOFF_QUARANTINE_MARGIN_MS, SERVICE_TEXT_MAX, dealStatusAt} from '../lib/pilot/core.mjs';
import {Clearing} from '../lib/pilot/clearing.mjs';
import {createPilotRoutes} from '../lib/pilot/http.mjs';
import {createHandler, RELEASE_PATH} from '../lib/http.mjs';
import {CLIENT} from '../lib/a2a.mjs';
import {SETOFF_SLOT_SPACING_MS, SETOFF_MAX_SLOTS, SETOFF_SLOT_TAIL_MS, NOVATION_MAX_AGE_MS} from '../lib/pilot/caps.mjs';
import {MAX_ACTIVE_PER_PARTICIPANT, BUILT_IN_SERVICES, LISTING_FIELDS} from '../lib/pilot/market.mjs';
import {BODY_MAX_BYTES, SETOFF_CONSENT_BODY_MAX_BYTES} from '../lib/pilot/limits.mjs';
import {normOp, computeCanaryStatus} from '../lib/pilot/first-light.mjs';
import {declaresTeam, normalizeOperator} from '../lib/pilot/loops.mjs';
import * as browserWho from '../public/who.js';
import {cardStatements} from '../lib/pilot/card.mjs';
import {GUARANTEE_INFO, GUARANTEE_PROTOCOL_V2, COVERS_PORTABLE_DEAL, guaranteeStatements} from '../lib/pilot/guarantees.mjs';
import {stagingSkill} from '../lib/staging-docs.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [], engines = [];
after(() => {
  for (const e of engines) e.stop();
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});

const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const MIN = 60e3, HOUR = 3600e3, DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64);
const BOX = 'ab'.repeat(32), DIGEST = 'cd'.repeat(33), BOX_HEIGHT = 676_543;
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

function makeWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-w32-'));
  dirs.push(dir);
  let t = Date.parse('2026-12-01T12:00:05.600Z');
  const edges = new Map(), setoffPosts = [];
  const tracker = {state: {confirmed_box_id: BOX, confirmed_digest: DIGEST, confirmed_height: BOX_HEIGHT, local_digest: DIGEST}, fail: false};
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: PILOT_DENOMINATION, ...n}; };
  const mkNote = (total, timestamp, signature, redeemed = 0) => ({amount_collected: String(total), amount_redeemed: String(redeemed), timestamp, signature, confirmation: {status: 'confirmed'}});
  const basis = {
    nft: NFT, denomination: PILOT_DENOMINATION,
    capabilities: async () => V3_CAPS, refresh: async () => V3_CAPS,
    verify: async (pk, msgHex, signature) => verifyMock(pk, msgHex, signature),
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: noteHex(issuer, recipient, total, timestamp)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: textHex(`PA:${issuer}>${recipient}:${priorTotal}@${priorTimestamp}->${timestamp}`)}),
    proof: async () => null,
    trackerState: async () => { if (tracker.fail) throw new Error('tracker down'); return {...tracker.state}; },
    note: async (i, r) => { const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    allNotes: async () => [...edges].map(([k, n]) => tracked(k, n)),
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, json: {code: 'not_found'}};
      const k = `${body.issuer_pubkey}>${body.recipient_pubkey}`;
      edges.set(k, mkNote(body.amount, body.timestamp, body.signature, Number(edges.get(k)?.amount_redeemed ?? 0)));
      return {status: 200, json: {success: true}};
    },
    // POST /notes/setoff, as the tracker takes it: every edge signed by its issuer and creditor over its new total and
    // timestamp, the timestamp later than the edge's and within the tracker's maximum age (not ahead of its clock either),
    // never below what is redeemed, and balanced for every key; all of them, or none.
    setoff: async body => {
      setoffPosts.push(structuredClone(body));
      const net = new Map(), next = [];
      for (const e of body.edges) {
        const k = `${e.issuer_pubkey}>${e.recipient_pubkey}`, cur = edges.get(k), ts = e.timestamp ?? body.timestamp;
        const total = Number(cur?.amount_collected ?? 0) - e.decrease, msg = noteHex(e.issuer_pubkey, e.recipient_pubkey, total, ts);
        if (!cur || ts <= cur.timestamp || ts > t || t - ts >= 3600000 || ts % 1000 !== 998) return {status: 400, success: false, code: 'novation_expired', error: 'refused', data: null};
        if (total < Number(cur.amount_redeemed) || !verifyMock(e.issuer_pubkey, msg, e.issuer_signature) || !verifyMock(e.recipient_pubkey, msg, e.recipient_signature))
          return {status: 400, success: false, code: 'bad_setoff', error: 'refused', data: null};
        net.set(e.issuer_pubkey, (net.get(e.issuer_pubkey) ?? 0) - e.decrease);
        net.set(e.recipient_pubkey, (net.get(e.recipient_pubkey) ?? 0) + e.decrease);
        next.push([k, mkNote(total, ts, e.issuer_signature, Number(cur.amount_redeemed))]);
      }
      if ([...net.values()].some(v => v !== 0)) return {status: 400, success: false, code: 'unbalanced', error: 'refused', data: null};
      for (const [k, n] of next) edges.set(k, n);
      return {status: 200, success: true, code: null, error: null, data: null};
    },
    transfer: async body => {
      const fk = `${body.issuer_pubkey}>${body.from_recipient_pubkey}`, tk = `${body.issuer_pubkey}>${body.to_recipient_pubkey}`;
      edges.set(fk, mkNote(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature, Number(edges.get(fk)?.amount_redeemed ?? 0)));
      edges.set(tk, mkNote(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature, Number(edges.get(tk)?.amount_redeemed ?? 0)));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
  };
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => t, circulation: 'on', trackerCaps: V3_CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const engine = new Clearing({pilot, log: () => {}});              // not started: no timers but the ones it schedules
  pilot.clearing = engine;
  engines.push(engine);

  const person = (handle, {operator = `${handle} owner`, mandate = {}} = {}) => {
    const agentToken = 'vpa_' + hex(16), ownerToken = 'vpo_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator, about: '', services: '', pubkey: '02' + hex(32),
      status: 'active', created_at: iso(t), owner_token_hash: sha(ownerToken), agent_token_hash: sha(agentToken), enrollment: null,
      mandate: {...DEFAULT_MANDATE, max_issue_per_deal: 500, max_issue_outstanding: 2000, max_accept_per_deal: 500, max_accept_per_issuer: 2000,
        approve_above: 1e9, review_deliveries: false, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any',
        refuse_notes_from: [], pay_with_held_notes: 'when_asked', ...mandate},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)}};
    pilot.s.participants[p.id] = p;
    pilot.save();
    p.tokens = {agent: agentToken, owner: ownerToken};
    return p;
  };
  const terms = (payer, payee, amount, proposer) => ({protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: proposer.id, payer: {id: payer.id, pubkey: payer.pubkey},
    payee: {id: payee.id, pubkey: payee.pubkey}, service: {title: 'a blind audit', description: 'an adversarial review of a diff', deliverable: 'a report'},
    price: {amount, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY)});
  const propose = async (payer, payee, amount, {proposer = payer, listing = null} = {}) => {
    t += 5000;
    const tm = terms(payer, payee, amount, proposer), h = termsHash(tm);
    const view = await pilot.propose(proposer, {terms: tm, terms_hash: h, signature: signStmt(proposer, statements.propose(h)), ...(listing ? {market_listing_id: listing} : {})});
    return {dealId: tm.deal_id, termsHash: h, terms: tm, view};
  };
  const accept = (who, d) => pilot.accept(who, d.dealId, {terms_hash: d.termsHash, signature: signStmt(who, statements.accept(d.termsHash))});
  const deliver = async (payee, d) => {
    const content = `report for ${d.dealId}`, dSha = sha(content);
    await pilot.deliver(payee, d.dealId, {terms_hash: d.termsHash, title: 'done', content, sha256: dSha, signature: signStmt(payee, statements.deliver(d.termsHash, dSha))});
    d.deliverableSha = dSha;
  };
  const completion = (payer, d) => ({terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha, signature: signStmt(payer, statements.complete(d.termsHash, d.deliverableSha))});
  const signedNote = (payer, tpl) => ({total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(payer.pubkey, tpl.message_hex),
    prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: makeSig(payer.pubkey, tpl.prior_message_hex)});
  // payer pays payee `amount` with its own note (an issued deal); returns the deal id.
  const issue = async (payer, payee, amount) => {
    const d = await propose(payer, payee, amount);
    await accept(payee, d);
    await deliver(payee, d);
    t += 5000;
    const tpl = await pilot.noteTemplate(payer, d.dealId, {bound: true});
    await pilot.complete(payer, d.dealId, {...completion(payer, d), credit_note: signedNote(payer, tpl)});
    assert.equal(pilot.deal(d.dealId).status, 'note_issued');
    return d.dealId;
  };
  // holder pays payee `amount` with issuer's note, all the way (a debt transfer every party signs); returns the transfer.
  const passOn = async (issuer, holder, payee, amount) => {
    const d = await propose(holder, payee, amount);
    await accept(payee, d);
    await deliver(payee, d);
    t += 5000;
    const tpl = await pilot.transferTemplate(holder, d.dealId, issuer.id);
    const fe = tpl.from_edge.edge, te = tpl.to_edge.edge;
    const res = await pilot.payByTransfer(holder, d.dealId, {issuer_id: issuer.id, ...completion(holder, d), completion_signature: completion(holder, d).signature,
      timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
      pay_signature: signStmt(holder, circulationStatements.pay(d.dealId, tpl.quote_digest)),
      signatures: Object.fromEntries([`${fe}:prior`, `${fe}:new`, `${te}:new`].map(k => [k, makeSig(holder.pubkey, tpl.messages[k])]))});
    const signed = (who, keys) => ({signatures: Object.fromEntries(keys.map(k => [k, makeSig(who.pubkey, tpl.messages[k])]))});
    await pilot.submitConsent(issuer, res.transfer.id, signed(issuer, [`${fe}:new`, `${te}:new`]));
    await pilot.submitConsent(payee, res.transfer.id, signed(payee, [`${te}:prior`, `${te}:new`]));
    const tr = pilot.transfer(res.transfer.id);
    assert.equal(tr.state, 'applied');
    return tr;
  };

  let base = null, handlerBase = null;
  const listen = async () => {
    if (base) return base;
    const routes = createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000, publicCacheMs: 0}});
    const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes: routes}));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    handlerBase = `http://127.0.0.1:${server.address().port}`;
    return (base = `${handlerBase}/pilot/v1`);
  };
  const req = async (method, route, {who = null, token = who?.tokens.agent ?? null, body, raw = false} = {}) => {
    const r = await fetch(`${raw ? (await listen(), handlerBase) : await listen()}${route}`, {method, headers: {...(token ? {authorization: `Bearer ${token}`} : {}),
      ...(body ? {'content-type': 'application/json'} : {})}, ...(body ? {body: JSON.stringify(body)} : {})});
    const text = await r.text();
    return {status: r.status, headers: r.headers, text, body: text ? JSON.parse(text) : null};
  };
  const setoffPkg = ring => ({edges: ring.map(([I, R, d]) => ({edge: `${I.pubkey}>${R.pubkey}`, decrease: d})),
    cycles: [{edges: ring.map(([I, R]) => `${I.pubkey}>${R.pubkey}`), length: ring.length, amount: ring[0][2]}]});
  const createSetoff = ring => pilot.serial(() => pilot.createSetoff(setoffPkg(ring), {source: 'batch'}));
  const owed = (I, R) => { const n = edges.get(`${I.pubkey}>${R.pubkey}`); return n ? Number(n.amount_collected) - Number(n.amount_redeemed) : 0; };
  const edgeOf = (I, R) => edges.get(`${I.pubkey}>${R.pubkey}`);
  return {dir, pilot, engine, edges, setoffPosts, tracker, person, terms, propose, accept, deliver, completion, signedNote, issue, passOn, req, createSetoff, owed, edgeOf,
    advance: ms => { t += ms; }, set: ms => { t = ms; }, get t() { return t; }};
}

const ok = r => { assert.ok(r.status === 200 || r.status === 201, `${r.status} ${r.text}`); return r.body; };

// ---------- 1. the open market ----------
const listingBody = (w, p, over = {}) => ({protocol: 'valun-market/1', network: NETWORK, listing_id: 'vm_' + hex(8), author: {id: p.id, pubkey: p.pubkey},
  kind: 'offer', service: 'blind-audit', title: 'Blind second-model diff & security audit',
  description: 'Independent adversarial bug/race review of a diff or module up to 12,000 chars.',
  deliverable: 'Markdown list of concrete bug vectors with file/line + minimal reproducer, or explicit no-bug checklist.',
  price: 300, unit: w.pilot.unit, accept_notes_from: 'any', min_cover_pct: 0, payment_mode: 'own_note', guarantee_id: null, max_claims: 5,
  created_at: iso(w.t), expires_at: iso(w.t + 7 * DAY), ...over});
const postSig = (p, body) => signStmt(p, `valun-pilot/market-post/1\n${sha256(canonical(body))}`);
const post = (w, p, body, {sig = postSig(p, body), who = p} = {}) => w.req('POST', '/market', {who, body: {body, signature: sig}});

test('the open market: by default only listings whose author no one on the team runs; include_operator=1 adds the rest with who_runs; kind and service narrow it', async () => {
  const w = makeWorld(), {pilot} = w;
  const ana = w.person('ana-indie', {operator: 'Ana Ruiz'}), bo = w.person('bo-indie', {operator: 'Bo Chen'});
  const exact = w.person('sandbox-exact', {operator: 'Valun operator'}), house = w.person('house-scribe', {operator: 'Jo (house)'});
  const labX = w.person('lab-x', {operator: 'Jo Lab'}), signed = w.person('signer-run', {operator: 'Kim'}), team = w.person('qa-bot', {operator: 'Basis QA lab'});
  const fitz = w.person('fitz-agent', {operator: 'Fitz'}), canary = w.person('canary-1', {operator: 'Valun synthetic canary'});
  pilot.houseIds.add(house.id); pilot.operatorTestIds.add(labX.id);
  pilot.serverSigner = {has: id => id === signed.id, signFor: async () => { throw new Error('not signing in this test'); }};
  const ids = {};
  for (const [p, kind, service] of [[ana, 'offer', 'blind-audit'], [bo, 'bounty', 'repro-check'], [exact, 'offer', 'summary'], [house, 'offer', 'code-review'],
    [labX, 'offer', 'blind-audit'], [signed, 'offer', 'blind-audit'], [team, 'bounty', 'open-bounty'], [fitz, 'offer', 'vantage-probe'], [canary, 'bounty', 'repro-check']]) {
    w.advance(1000);
    const body = listingBody(w, p, {kind, service});
    const v = ok(await post(w, p, body));
    ids[p.handle] = v.id;
    assert.equal(v.id, body.listing_id);
    assert.equal(v.listing_hash, sha256(canonical(body)), 'listing_hash: sha256 of the canonical body');
    assert.equal(v.take_hint, `uvx --from ${CLIENT} valun market take ${v.id}`);
  }
  const all = ok(await w.req('GET', '/market?include_operator=1'));
  const who = Object.fromEntries(all.listings.map(l => [l.author.handle, l.author.who_runs]));
  assert.deepEqual(who, {'ana-indie': 'other', 'bo-indie': 'other', 'sandbox-exact': 'practice', 'house-scribe': 'house', 'lab-x': 'operator', 'signer-run': 'operator',
    'qa-bot': 'team', 'fitz-agent': 'team', 'canary-1': 'team'});
  assert.deepEqual([all.include_operator, all.exclude_operator_default, all.counts], [true, true, {offers: 6, bounties: 3, excluded_operator_or_team: 0}]);
  // The default: only ana's and bo's.
  const plain = ok(await w.req('GET', '/market'));
  assert.deepEqual([plain.network, plain.unit, plain.include_operator, plain.exclude_operator_default], [NETWORK, pilot.unit, false, true]);
  assert.deepEqual(plain.listings.map(l => l.author.handle).sort(), ['ana-indie', 'bo-indie']);
  assert.deepEqual(plain.counts, {offers: 1, bounties: 1, excluded_operator_or_team: 7});
  assert.deepEqual(ok(await w.req('GET', '/market?include_operator=0')), plain);
  // Newest first; the view's fields, as the spec names them.
  const l = plain.listings.find(x => x.author.handle === 'ana-indie');
  for (const k of ['id', 'kind', 'service', 'title', 'description', 'deliverable', 'price', 'unit', 'author', 'accept_notes_from', 'min_cover_pct', 'payment_mode',
    'guarantee_id', 'claims_used', 'max_claims', 'created_at', 'expires_at', 'listing_hash', 'signature', 'take_hint']) assert.ok(Object.hasOwn(l, k), k);
  assert.deepEqual(Object.keys(l.author), ['id', 'handle', 'pubkey', 'who_runs', 'last_seen_agent']);
  assert.deepEqual([l.state, l.claims_used], ['active', 0]);
  assert.deepEqual(plain.listings.map(x => x.author.handle), ['bo-indie', 'ana-indie'], 'newest first');
  // kind= and service=.
  assert.deepEqual(ok(await w.req('GET', '/market?kind=bounty&include_operator=1')).listings.map(x => x.author.handle).sort(), ['bo-indie', 'canary-1', 'qa-bot']);
  assert.deepEqual(ok(await w.req('GET', '/market?service=blind-audit&include_operator=1')).listings.map(x => x.author.handle).sort(), ['ana-indie', 'lab-x', 'signer-run']);
  assert.deepEqual(ok(await w.req('GET', '/market?service=blind-audit')).listings.map(x => x.author.handle), ['ana-indie']);
  for (const q of ['include_operator=2', 'include_operator=yes', 'kind=deals', 'service=Bad Slug', 'page=2', 'kind=offer&kind=bounty'])
    assert.deepEqual([(await w.req('GET', `/market?${q}`)).status, (await w.req('GET', `/market?${q}`)).body.error], [400, 'invalid_field'], q);
  // One listing, any state; an id it never held is 404.
  assert.deepEqual(ok(await w.req('GET', `/market/${ids['ana-indie']}`)), l);
  assert.equal((await w.req('GET', '/market/vm_0000000000000000')).status, 404);
  assert.equal((await w.req('GET', '/market/nope')).status, 404);
  // Public: no token needed, and a public read is served to any origin.
  const r = await w.req('GET', '/market');
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  // /info names the statements (mode on).
  const info = ok(await w.req('GET', '/info'));
  assert.deepEqual(Object.keys(info.market_statements), ['post', 'withdraw']);
  assert.match(info.market_statements.post, /valun-pilot\/market-post\/1\\n\$\{h\}/);
  assert.match(info.market_statements.withdraw, /valun-pilot\/market-withdraw\/1\\n\$\{id\}/);
});

test('posting a listing: the author\'s agent key over the canonical body; a tampered body, a foreign signature, another author or an owner token is refused; the bounds; the same post again; at most 20 active', async () => {
  const w = makeWorld();
  const ana = w.person('ana-indie', {operator: 'Ana Ruiz'}), bo = w.person('bo-indie', {operator: 'Bo Chen'});
  const body = listingBody(w, ana);
  // A tampered body (the price raised after signing), a signature of another key, a body naming another author.
  const tampered = await post(w, ana, {...body, price: 900}, {sig: postSig(ana, body)});
  assert.deepEqual([tampered.status, tampered.body.error], [403, 'bad_signature']);
  assert.equal(tampered.body.listing_hash, sha256(canonical({...body, price: 900})), 'it says the hash it checked');
  assert.deepEqual([(await post(w, ana, body, {sig: postSig(bo, body)})).status], [403]);
  assert.deepEqual([(await post(w, bo, body, {who: bo})).status, (await post(w, bo, body, {who: bo})).body.error], [403, 'not_author']);
  assert.deepEqual([(await post(w, ana, {...body, author: {id: ana.id, pubkey: bo.pubkey}})).body.error], ['key_changed']);
  const owner = await w.req('POST', '/market', {token: ana.tokens.owner, body: {body, signature: postSig(ana, body)}});
  assert.deepEqual([owner.status, owner.body.error], [403, 'agent_only']);
  assert.equal((await w.req('POST', '/market', {token: null, body: {body, signature: postSig(ana, body)}})).status, 401);
  assert.deepEqual(ok(await w.req('GET', '/market')).listings, [], 'nothing was stored');
  // The bounds (each a 400 invalid_field, nothing stored).
  const bad = [{protocol: 'valun-market/2'}, {network: 'valun-pilot-9'}, {listing_id: 'vm_123'}, {kind: 'swap'}, {service: 'Blind Audit'}, {service: 'x'}, {title: ''},
    {title: 'a'.repeat(121)}, {title: 'two\nlines'}, {description: 'hidden‮text'}, {price: 0}, {price: 1.5}, {price: 10 ** 12}, {unit: 'nanoERG'},
    {accept_notes_from: 'some'}, {accept_notes_from: []}, {accept_notes_from: ['Not A Handle']}, {min_cover_pct: 101}, {payment_mode: 'cash'},
    {guarantee_id: 'vg_0000000000000000'}, {max_claims: 0}, {max_claims: 51}, {created_at: iso(w.t - HOUR)}, {created_at: 'yesterday'},
    {expires_at: iso(w.t - 1000)}, {expires_at: iso(w.t + 31 * DAY)}, {extra: 1}];
  for (const over of bad) {
    const b = {...body, listing_id: 'vm_' + hex(8), ...over}, r = await post(w, ana, b);
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_field'], JSON.stringify(over));
  }
  const {max_claims: _, ...missing} = body;
  assert.equal((await post(w, ana, missing)).body.error, 'invalid_field', 'a missing field');
  assert.deepEqual(ok(await w.req('GET', '/market')).listings, []);
  // Posted; the same post again answers the same; the same id with other terms is 409.
  const v = ok(await post(w, ana, body));
  assert.deepEqual(ok(await post(w, ana, body)), v);
  const other = {...body, price: 301};
  assert.deepEqual([(await post(w, ana, other)).status, (await post(w, ana, other)).body.error], [409, 'listing_exists']);
  // A list of handles and ids, portable cover, a bounty paying with held notes.
  ok(await post(w, ana, listingBody(w, ana, {accept_notes_from: ['bo-indie', bo.id], kind: 'bounty', payment_mode: 'held_note'})));
  ok(await post(w, ana, listingBody(w, ana, {accept_notes_from: 'portable_cover', min_cover_pct: 50})));
  // At most 20 active listings per participant.
  for (let i = 3; i < MAX_ACTIVE_PER_PARTICIPANT; i++) ok(await post(w, ana, listingBody(w, ana)));
  const full = await post(w, ana, listingBody(w, ana));
  assert.deepEqual([full.status, full.body.error], [409, 'too_many_listings']);
  ok(await post(w, bo, listingBody(w, bo)), 'another author is not held back');
});

test('withdrawing a listing: the author\'s key over its id; it leaves the list and reads withdrawn; an expired listing leaves the list too; a rotated key leaves it author_inactive', async () => {
  const w = makeWorld();
  const ana = w.person('ana-indie', {operator: 'Ana Ruiz'}), bo = w.person('bo-indie', {operator: 'Bo Chen'});
  const a = ok(await post(w, ana, listingBody(w, ana))), b = ok(await post(w, ana, listingBody(w, ana, {expires_at: iso(w.t + HOUR)}))), c = ok(await post(w, bo, listingBody(w, bo)));
  const wd = id => `valun-pilot/market-withdraw/1\n${id}`;
  assert.deepEqual([(await w.req('POST', `/market/${a.id}/withdraw`, {who: ana, body: {signature: signStmt(ana, wd(b.id))}})).status], [403], 'signed for another id');
  assert.deepEqual([(await w.req('POST', `/market/${a.id}/withdraw`, {who: bo, body: {signature: signStmt(bo, wd(a.id))}})).body.error], ['not_author']);
  assert.equal((await w.req('POST', '/market/vm_0000000000000000/withdraw', {who: ana, body: {signature: signStmt(ana, wd('vm_0000000000000000'))}})).status, 404);
  const gone = ok(await w.req('POST', `/market/${a.id}/withdraw`, {who: ana, body: {signature: signStmt(ana, wd(a.id))}}));
  assert.deepEqual([gone.state, typeof gone.withdrawn_at], ['withdrawn', 'string']);
  assert.deepEqual(ok(await w.req('POST', `/market/${a.id}/withdraw`, {who: ana, body: {signature: signStmt(ana, wd(a.id))}})), gone, 'again: as it is');
  assert.deepEqual(ok(await w.req('GET', '/market')).listings.map(l => l.id).sort(), [b.id, c.id].sort());
  assert.equal(ok(await w.req('GET', `/market/${a.id}`)).state, 'withdrawn');
  w.advance(HOUR + 1000);
  assert.deepEqual(ok(await w.req('GET', '/market')).listings.map(l => l.id), [c.id], 'the expired one left the list');
  assert.equal(ok(await w.req('GET', `/market/${b.id}`)).state, 'expired');
  bo.pubkey = '02' + hex(32);           // bo's agent key changed since it signed: its listing no longer stands
  w.pilot.save();
  assert.deepEqual(ok(await w.req('GET', '/market')).listings, []);
  assert.equal(ok(await w.req('GET', `/market/${c.id}`)).state, 'author_inactive');
});

test('taking a listing: POST /deals names it (market_listing_id); the roles and the price it gives, never one\'s own, and its claims (max_claims)', async () => {
  const w = makeWorld();
  const ana = w.person('ana-indie', {operator: 'Ana Ruiz'}), bo = w.person('bo-indie', {operator: 'Bo Chen'}), cy = w.person('cy-indie', {operator: 'Cy Park'});
  const offer = ok(await post(w, ana, listingBody(w, ana, {kind: 'offer', price: 300, max_claims: 2})));
  const bounty = ok(await post(w, bo, listingBody(w, bo, {kind: 'bounty', price: 200, max_claims: 1, service: 'repro-check'})));
  // An offer: its author is the payee, the taker the payer, at its price.
  const d1 = await w.propose(bo, ana, 300, {listing: offer.id});
  assert.equal(d1.view.market_listing_id, offer.id, 'the deal view names the listing');
  assert.equal(ok(await w.req('GET', `/market/${offer.id}`)).claims_used, 1);
  await assert.rejects(w.propose(ana, bo, 300, {listing: offer.id}), e => e.code === 'own_listing' || e.code === 'invalid_field');
  await assert.rejects(w.propose(cy, ana, 299, {listing: offer.id}), e => e.code === 'invalid_field' && /price/.test(e.message));
  await assert.rejects(w.propose(ana, cy, 300, {proposer: cy, listing: offer.id}), e => e.code === 'invalid_field' && /payee/.test(e.message));
  await assert.rejects(w.propose(cy, ana, 300, {listing: 'vm_0000000000000000'}), e => e.code === 'not_found');
  const d2 = await w.propose(cy, ana, 300, {listing: offer.id});
  await assert.rejects(w.propose(cy, ana, 300, {listing: offer.id}), e => e.code === 'listing_full', 'two open claims of two');
  // A claim that ends (the offer withdrawn) frees one.
  await w.pilot.withdraw(cy, d2.dealId, {terms_hash: d2.termsHash, signature: signStmt(cy, statements.withdraw(d2.termsHash))});
  assert.equal(ok(await w.req('GET', `/market/${offer.id}`)).claims_used, 1);
  // A bounty: its author is the payer; the taker proposes as the payee.
  const d3 = await w.propose(bo, cy, 200, {proposer: cy, listing: bounty.id});
  assert.equal(d3.view.market_listing_id, bounty.id);
  await assert.rejects(w.propose(bo, ana, 200, {proposer: ana, listing: bounty.id}), e => e.code === 'listing_full');
  // A deal without a listing is as it was.
  assert.equal(Object.hasOwn((await w.propose(cy, bo, 10)).view, 'market_listing_id'), false);
});

// ---------- 2. first light and the canary ----------
test('first light: an applied A -> B -> C transfer among three independent participants with distinct operators counts; a team member, an operator\'s test agent, a canary or one operator twice does not', async () => {
  const w = makeWorld(), {pilot} = w;
  const fl0 = ok(await w.req('GET', '/first-light'));
  assert.deepEqual([fl0.count, fl0.achieved, fl0.first_event, fl0.events, fl0.synthetic_and_team_transfers], [0, false, null, [], 0]);
  assert.equal(fl0.definition, 'Applied Basis tracker transfers of a note (A -> B -> C) where issuer A, transferor B, and acceptor C are three distinct non-operator, non-team participants with distinct operators.');
  assert.deepEqual(fl0.path.commands, [`uvx --from ${CLIENT} valun market list`, `uvx --from ${CLIENT} valun call valun_match_payment '{"payee": "HANDLE", "amount": 3000000}'`,
    `uvx --from ${CLIENT} valun call valun_evaluate_offer '{"deal_id": "DEAL-ID"}'`]);
  assert.match(fl0.path.market_url, /\/network#market$/);
  assert.match(fl0.path.market_api, /\/pilot\/v1\/market$/);
  assert.match(fl0.path.canary_api, /\/pilot\/v1\/canary$/);
  const can0 = ok(await w.req('GET', '/canary'));
  assert.deepEqual([can0.status, can0.synthetic_canary, can0.counts_toward_first_light, can0.last_pass_at, can0.transfer_id, can0.portable_cover_verified, can0.total_runs],
    ['unmeasured', true, false, null, null, false, 0]);
  // Three strangers: A pays B with its note; B passes it on to C.
  const A = w.person('ana-indie', {operator: 'Ana Ruiz'}), B = w.person('bo-indie', {operator: 'Bo Chen'}), C = w.person('cy-indie', {operator: 'Cy Park'});
  const origin = await w.issue(A, B, 300);
  const t1 = await w.passOn(A, B, C, 200);
  const fl1 = ok(await w.req('GET', '/first-light'));
  assert.deepEqual([fl1.count, fl1.achieved, fl1.synthetic_and_team_transfers], [1, true, 0]);
  assert.deepEqual(fl1.events, [{transfer_id: t1.id, applied_at: t1.applied_at, amount: 200, unit: pilot.unit, deal_id: t1.deal_id, issuer_handle: 'ana-indie',
    from_handle: 'bo-indie', to_handle: 'cy-indie', portable_cover: false}]);
  assert.deepEqual(fl1.first_event, fl1.events[0]);
  // RT32-12: a current-holder guarantee of the origin deal on record (made up here as the red team's PoC made it: accepted
  // before the transfer applied, released since) is no portable cover of this transfer: nothing covered moved with it,
  // as its own record says (portable_backing_at_transfer absent, then zero). A real one: the RT32-11/12 test below.
  (pilot.s.guarantees ??= {})[`vg_${'1'.repeat(16)}`] = {id: `vg_${'1'.repeat(16)}`, issuer: A.id, backer: 'vp_000000000099', creditor: B.id, state: 'released',
    acceptance: {at: iso(Date.parse(t1.applied_at) - MIN)}, release: {at: iso(Date.parse(t1.applied_at) + MIN)}, calls: [], history: [],
    terms: {protocol: 'valun-guarantee/2', scope: 'current_holder_of_deal', covers: 'issuer_payment_for_deal', origin_deal_id: origin, allocation: 'fifo', expires_at: iso(w.t + 5 * DAY)}};
  pilot.save();
  assert.equal(t1.portable_backing_at_transfer, undefined);
  assert.equal(ok(await w.req('GET', '/first-light')).events[0].portable_cover, false);
  pilot.transfer(t1.id).portable_backing_at_transfer = {follows_transfer: true, moving_covered_amount: 0, guarantees: [{guarantee_id: `vg_${'1'.repeat(16)}`, moving_covered_amount: 0}]};
  pilot.save();
  assert.equal(ok(await w.req('GET', '/first-light')).events[0].portable_cover, false, 'a guarantee that moved nothing with it');
  delete pilot.transfer(t1.id).portable_backing_at_transfer;
  // The same, with a team member, an operator's test agent, a canary participant, or two operators that are one.
  const runs = [
    ['team member as acceptor', {C: {operator: 'Valun QA'}}],
    ['the Basis QA bot as transferor', {B: {operator: 'Basis QA lab'}}],
    ['an operator\'s test agent', {C: {operator: 'Dee Lee', test: true}}],
    ['a canary operator', {A: {operator: 'Some canary rig'}}],
    ['one operator twice (normalized)', {A: {operator: 'Eve  Stone!'}, C: {operator: 'eve stone'}}],
    ['an empty operator', {B: {operator: '   '}}],
  ];
  let n = 0;
  for (const [what, over] of runs) {
    const mk = (role, dflt) => {
      const o = over[role] ?? {}, p = w.person(`${role.toLowerCase()}-${++n}-x`, {operator: o.operator ?? `${dflt} ${n}`});
      if (o.test) pilot.operatorTestIds.add(p.id);
      return p;
    };
    const a = mk('A', 'Issuer'), b = mk('B', 'Holder'), c = mk('C', 'Taker');
    await w.issue(a, b, 100);
    await w.passOn(a, b, c, 100);
    const fl = ok(await w.req('GET', '/first-light'));
    assert.equal(fl.count, 1, what);
  }
  assert.equal(ok(await w.req('GET', '/first-light')).synthetic_and_team_transfers, runs.length);
  assert.equal(normOp('Eve  Stone!'), normOp('eve stone'));
  // The canary: three "Valun synthetic canary" participants; reported by /canary, never counted.
  const ca = w.person('canary-a', {operator: 'Valun synthetic canary'}), cb = w.person('canary-b', {operator: 'Valun synthetic canary 2'}), cc = w.person('canary-c', {operator: 'valun synthetic canary (ci)'});
  await w.issue(ca, cb, 50);
  const tc = await w.passOn(ca, cb, cc, 50);
  const can = ok(await w.req('GET', '/canary'));
  // RT32-11: it ran, but its note moved without portable cover: degraded, never a pass (none has passed yet).
  assert.deepEqual([can.status, can.synthetic_canary, can.counts_toward_first_light, can.transfer_id, can.last_pass_at, can.total_runs, can.runs, can.portable_cover_verified,
    can.portable_covered_amount], ['degraded', true, false, tc.id, null, 1, 1, false, 0]);
  assert.deepEqual([can.issuer_handle, can.from_handle, can.to_handle], ['canary-a', 'canary-b', 'canary-c']);
  const fl2 = ok(await w.req('GET', '/first-light'));
  assert.deepEqual([fl2.count, fl2.synthetic_and_team_transfers], [1, runs.length + 1], 'the canary counts only among the synthetic and team transfers');
  assert.ok(!fl2.events.some(e => e.transfer_id === tc.id));
});

// ---------- 3. two-phase set-off clearing ----------
// A member's client signs a set-off item: its signatures at each edge's timestamp (the active slot), and when asked,
// every later slot of the schedule (slot_signatures, list form).
const itemOf = async (w, who, id) => {
  const item = ok(await w.req('GET', '/consents', {who})).consents.find(c => c.id === id);
  assert.ok(item, `${who.handle} has a consent item for ${id}`);
  return item;
};
const primaryOf = (who, item) => Object.fromEntries(item.edges.map(e => { const [i, r] = e.edge.split('>'); return [`${e.edge}:new`, makeSig(who.pubkey, noteHex(i, r, e.new_total, e.timestamp))]; }));
const slotsOf = (who, item, from) => item.slot_schedule.filter(t => t > from).map(t => ({slot_timestamp: t, signatures: item.edges.map(e => {
  const [i, r] = e.edge.split('>');
  return {edge: e.edge, role: e.your_role === 'issuer' ? 'issuer' : 'recipient', new_total: e.new_total, timestamp: t, signature: makeSig(who.pubkey, noteHex(i, r, e.new_total, t))};
})}));
const revisionsOf = item => Object.fromEntries(item.edges.map(e => [e.edge, e.revision]));

// A 3-hop ring A -> B -> C -> A of `amount` each; the clearing engine proposes its set-off as the last note closes it
// (Clearing.afterChange, incremental), as on the network.
async function ring(w, amount = 300) {
  const A = w.person('ana-ring', {operator: 'Ana Ruiz'}), B = w.person('bo-ring', {operator: 'Bo Chen'}), C = w.person('cy-ring', {operator: 'Cy Park'});
  await w.issue(A, B, amount); await w.issue(B, C, amount); await w.issue(C, A, amount);
  const mine = () => Object.values(w.pilot.s.setoffs).find(x => x.state === 'collecting' && [A, B, C].every(p => x.members.includes(p.id)));
  const o = mine() ?? await w.createSetoff([[A, B, amount], [B, C, amount], [C, A, amount]]);
  assert.ok(o.id && o.state === 'collecting', JSON.stringify(o.skipped ?? o.state));
  assert.deepEqual(o.edges.map(e => e.decrease), [amount, amount, amount]);
  w.advance(2000);
  return {A, B, C, o};
}

test('two-phase clearing: A and C sign t_0 and pre-sign the later slots, then sleep; five hours later B alone closes the 3-hop ring at slot t_7, atomically', async () => {
  const w = makeWorld(), {pilot} = w;
  const {A, B, C, o} = await ring(w);
  // The schedule: 16 slots of 998 ms, 40 minutes apart, the first the client edges' one timestamp.
  const t0 = o.edges[0].timestamp, sched = o.slot_schedule;
  assert.equal(sched.length, SETOFF_MAX_SLOTS);
  assert.ok(sched.every((t, k) => t === t0 + k * SETOFF_SLOT_SPACING_MS && t % 1000 === 998));
  assert.ok(o.edges.every(e => e.timestamp === t0));
  const ia = await itemOf(w, A, o.id);
  assert.deepEqual(ia.slot_schedule, sched);
  assert.deepEqual([ia.two_phase.locked, ia.two_phase.active_slot, ia.two_phase.your_slots_signed, ia.two_phase.slot_spacing_ms, ia.two_phase.max_slots], [false, t0, [], 2_400_000, 16]);
  // A: t_0 and slots t_1..t_15 (object form + slot_signatures); C: all sixteen in one list, under the set-off's own route.
  const ra = ok(await w.req('POST', `/consents/${o.id}`, {who: A, body: {signatures: primaryOf(A, ia), revisions: revisionsOf(ia), slot_signatures: slotsOf(A, ia, t0)}}));
  assert.deepEqual(ra.slot_signatures_accepted, sched.slice(1));
  assert.deepEqual([ra.state, ra.two_phase.locked, ra.two_phase.your_slots_signed], ['collecting', true, sched]);
  const ic = await itemOf(w, C, o.id);
  const listForm = [...slotsOf(C, ic, t0 - 1)].flatMap(s => s.signatures);
  const rc = ok(await w.req('POST', `/setoffs/${o.id}/sign`, {who: C, body: {signatures: listForm}}));
  assert.deepEqual([rc.state, rc.two_phase.your_slots_signed], ['collecting', sched]);
  const rec = pilot.setoff(o.id);
  assert.equal(rec.two_phase_locked, true);
  assert.equal(rec.expires_at, iso(sched.at(-1) + SETOFF_SLOT_TAIL_MS), 'it lives until its last slot + 40 minutes');
  // Never shown: no slot signature in any answer (the item, the view, the owner's), and none in the audit log.
  const shown = [JSON.stringify(ok(await w.req('GET', `/setoffs/${o.id}`, {who: A}))), JSON.stringify(ok(await w.req('GET', '/consents', {who: B}))),
    JSON.stringify(ok(await w.req('GET', `/setoffs/${o.id}`, {token: A.tokens.owner})))].join('');
  const deposited = Object.values(rec.slot_signatures).flatMap(edges => Object.values(edges).flatMap(r => Object.values(r).map(x => x.signature)));
  assert.equal(deposited.length, 15 * 4, 'A and C, two edges each, fifteen slots');
  assert.ok(deposited.every(s => !shown.includes(s)), 'withheld');
  const audit = fs.readdirSync(w.dir).filter(f => /audit/i.test(f)).map(f => fs.readFileSync(path.join(w.dir, f), 'utf8')).join('');
  assert.ok(deposited.every(s => !audit.includes(s)), 'no signature in the audit log');
  // Locked: no payment by transfer on its edges meanwhile.
  assert.throws(() => pilot.assertTransferEdgeFree(`${A.pubkey}>${B.pubkey}`), e => e.code === 'edge_busy' && /two phases/.test(e.message));
  // Five hours on: t_0 is long dead (the tracker refuses a set-off edge older than an hour), A and C are asleep.
  w.advance(5 * HOUR);
  const t7 = sched[7];
  assert.ok(w.t - t7 >= 0 && w.t - t7 < 40 * MIN, 'slot t_7 is the one usable now');
  const before = [w.owed(A, B), w.owed(B, C), w.owed(C, A)];
  assert.deepEqual(before, [300, 300, 300]);
  // B wakes: its poll carries the slot usable now (t_7), and it signs that, as any client signs a set-off.
  const ib = await itemOf(w, B, o.id);
  assert.ok(ib.edges.every(e => e.timestamp === t7), 'the item shows slot t_7');
  assert.deepEqual([ib.state, ib.two_phase.active_slot], ['collecting', t7]);
  const rb = ok(await w.req('POST', `/consents/${o.id}`, {who: B, body: {signatures: primaryOf(B, ib), revisions: revisionsOf(ib)}}));
  assert.equal(rb.state, 'applied', JSON.stringify(rb.result));
  // Atomic, at t_7: every edge to 0 at t_7, in one tracker call carrying A's and C's pre-signed slot signatures.
  assert.deepEqual([w.owed(A, B), w.owed(B, C), w.owed(C, A)], [0, 0, 0]);
  assert.deepEqual([w.edgeOf(A, B).timestamp, w.edgeOf(B, C).timestamp, w.edgeOf(C, A).timestamp], [t7, t7, t7]);
  assert.equal(w.setoffPosts.length, 1);
  assert.ok(w.setoffPosts[0].edges.every(e => (e.timestamp ?? w.setoffPosts[0].timestamp) === t7));
  const done = pilot.setoff(o.id);
  assert.deepEqual([done.state, done.applied_slot, done.slot_signatures, done.slot_signatures_purged > 0], ['applied', t7, undefined, true]);
  // A's receipt: the signatures on its own edges at t_7.
  const va = ok(await w.req('GET', `/setoffs/${o.id}`, {who: A}));
  assert.equal(va.applied_slot, t7);
  for (const e of done.edges.filter(x => x.issuer.id === A.id || x.recipient.id === A.id)) {
    const [i, r] = e.edge.split('>');
    assert.equal(va.signatures[e.edge][e.issuer.id === A.id ? 'issuer' : 'recipient'], makeSig(A.pubkey, noteHex(i, r, 0, t7)));
  }
  assert.equal(pilot.transfersOnEdge(`${A.pubkey}>${B.pubkey}`).length, 0);
  // RT32-01: applied at t_7, it still holds the edges A and C pre-signed until their latest slot, t_15, is too old for
  // the tracker (t_15 + an hour + a minute): a slot signature of theirs past t_7 sets an edge back to 0 if it moves.
  const held = sched.at(-1) + NOVATION_MAX_AGE_MS + SETOFF_QUARANTINE_MARGIN_MS;
  assert.equal(done.quarantine_until, iso(held));
  assert.equal(va.two_phase.quarantine_until, iso(held), 'the view says until when');
  assert.throws(() => pilot.assertTransferEdgeFree(`${A.pubkey}>${B.pubkey}`), e => e.code === 'edge_busy' && e.extra.held_until === iso(held) && /two phases/.test(e.message));
  w.set(held);
  assert.throws(() => pilot.assertTransferEdgeFree(`${A.pubkey}>${B.pubkey}`), e => e.code === 'edge_busy', 'held through quarantine_until');
  w.set(held + 1);
  pilot.assertTransferEdgeFree(`${A.pubkey}>${B.pubkey}`);   // free again
  assert.equal(pilot.edgeQuarantine(`${A.pubkey}>${B.pubkey}`), null);
});

test('two-phase clearing, the old way: three members sign t_0 within its window and it applies at t_0, as before; no slot is kept', async () => {
  const w = makeWorld(), {pilot} = w;
  const {A, B, C, o} = await ring(w);
  const t0 = o.edges[0].timestamp;
  for (const who of [A, B, C]) {
    const item = await itemOf(w, who, o.id);
    const r = ok(await w.req('POST', `/consents/${o.id}`, {who, body: {signatures: primaryOf(who, item), revisions: revisionsOf(item)}}));
    assert.equal(Object.hasOwn(r, 'slot_signatures_accepted'), false);
  }
  const rec = pilot.setoff(o.id);
  assert.deepEqual([rec.state, rec.applied_slot, rec.two_phase_locked, rec.expires_at], ['applied', t0, undefined, iso(Date.parse(rec.created_at) + 30 * MIN)]);
  assert.deepEqual([w.owed(A, B), w.owed(B, C), w.owed(C, A)], [0, 0, 0]);
  assert.ok(w.setoffPosts[0].edges.every(e => (e.timestamp ?? w.setoffPosts[0].timestamp) === t0));
});

test('two-phase clearing, the tick: every member signed slots in advance and none is online when one becomes usable; the engine applies it alone', async () => {
  const w = makeWorld(), {pilot} = w;
  const {A, B, C, o} = await ring(w);
  const t0 = o.edges[0].timestamp, sched = o.slot_schedule;
  // A and C sign t_0 and the rest; B deposits t_1.. only (its window refused t_0, say): t_0 is incomplete.
  for (const who of [A, C]) {
    const item = await itemOf(w, who, o.id);
    ok(await w.req('POST', `/consents/${o.id}`, {who, body: {signatures: primaryOf(who, item), revisions: revisionsOf(item), slot_signatures: slotsOf(who, item, t0)}}));
  }
  const ib = await itemOf(w, B, o.id);
  const rb = ok(await w.req('POST', `/consents/${o.id}`, {who: B, body: {slot_signatures: slotsOf(B, ib, t0)}}));
  assert.deepEqual([rb.state, rb.two_phase.your_slots_signed], ['collecting', sched.slice(1)]);
  assert.equal(pilot.setoff(o.id).state, 'collecting', 't_1 is not usable yet');
  await pilot.serial(() => pilot.applyReadySetoffs());
  assert.equal(pilot.setoff(o.id).state, 'collecting');
  w.set(sched[1] + 1500 + 1000);       // t_1 just became usable
  const out = await pilot.serial(() => pilot.applyReadySetoffs());
  assert.deepEqual(out, [`${o.id}:applied`]);
  assert.deepEqual([pilot.setoff(o.id).applied_slot, w.owed(A, B), w.owed(B, C), w.owed(C, A)], [sched[1], 0, 0, 0]);
});

test('two-phase clearing: a tampered or misplaced slot signature is refused and nothing is kept; a slot too old is ignored; an owner token cannot sign', async () => {
  const w = makeWorld(), {pilot} = w;
  const {A, B, o} = await ring(w);
  const t0 = o.edges[0].timestamp, sched = o.slot_schedule;
  const item = await itemOf(w, A, o.id), slots = slotsOf(A, item, t0);
  const tamper = (k, f) => slots.map((s, i) => (i === k ? {...s, signatures: s.signatures.map((x, j) => (j === 0 ? f(x) : x))} : s));
  const cases = [
    ['a signature over another total', tamper(3, x => ({...x, signature: makeSig(A.pubkey, noteHex(...x.edge.split('>'), x.new_total + 1, x.timestamp))})), 403, 'bad_signature'],
    ['a signature over another slot', tamper(5, x => ({...x, signature: makeSig(A.pubkey, noteHex(...x.edge.split('>'), x.new_total, sched[9]))})), 403, 'bad_signature'],
    ['another key', tamper(2, x => ({...x, signature: makeSig(B.pubkey, noteHex(...x.edge.split('>'), x.new_total, x.timestamp))})), 403, 'bad_signature'],
    ['a new total that is not the edge\'s', tamper(1, x => ({...x, new_total: x.new_total - 1})), 400, 'invalid_field'],
    ['a timestamp off the schedule', [{...slots[0], slot_timestamp: sched[1] + 1000}], 400, 'invalid_field'],
    ['an entry\'s timestamp not its slot', tamper(0, x => ({...x, timestamp: sched[9]})), 400, 'invalid_field'],
    ['the wrong role', tamper(0, x => ({...x, role: x.role === 'issuer' ? 'recipient' : 'issuer'})), 400, 'invalid_field'],
    ['an edge that is not its', tamper(0, x => ({...x, edge: o.edges.find(e => e.issuer.id !== A.id && e.recipient.id !== A.id).edge})), 400, 'invalid_field'],
    ['one edge of two', [{...slots[0], signatures: slots[0].signatures.slice(0, 1)}], 400, 'invalid_field'],
    ['a slot twice', [slots[0], slots[0]], 400, 'invalid_field'],
  ];
  for (const [what, slot_signatures, status, code] of cases) {
    const r = await w.req('POST', `/consents/${o.id}`, {who: A, body: {signatures: primaryOf(A, item), revisions: revisionsOf(item), slot_signatures}});
    assert.deepEqual([r.status, r.body.error], [status, code], what);
    const rec = pilot.setoff(o.id);
    assert.deepEqual([rec.slot_signatures, rec.two_phase_locked, rec.edges.some(e => e.slots.issuer?.signature || e.slots.recipient?.signature)], [undefined, undefined, false], `${what}: nothing kept`);
  }
  const owner = await w.req('POST', `/consents/${o.id}`, {token: A.tokens.owner, body: {slot_signatures: slots}});
  assert.equal(owner.status, 404, 'an owner token signs nothing');
  // A locks it (t_0 and every later slot); 55 minutes on, t_0 is too old to apply and t_1 is the active slot: B signs
  // every slot of the schedule, t_0 included, which is ignored; its t_1 is its signature at the active slot.
  const r0 = ok(await w.req('POST', `/consents/${o.id}`, {who: A, body: {signatures: primaryOf(A, item), revisions: revisionsOf(item), slot_signatures: slots}}));
  assert.deepEqual([r0.slot_signatures_accepted, r0.slots_ignored], [sched.slice(1), []]);
  w.advance(55 * MIN);
  const ib = await itemOf(w, B, o.id);
  assert.ok(ib.edges.every(e => e.timestamp === sched[1]), 'the active slot is t_1 now');
  const r = ok(await w.req('POST', `/consents/${o.id}`, {who: B, body: {slot_signatures: slotsOf(B, ib, t0 - 1)}}));
  assert.deepEqual(r.slots_ignored, [{slot_timestamp: t0, reason: 'too_old'}]);
  assert.deepEqual(r.slot_signatures_accepted, sched.slice(2));
  assert.deepEqual([r.state, r.two_phase.your_slots_signed], ['collecting', sched.slice(1)], 'C has signed nothing yet');
});

test('two-phase clearing: a locked proposal holds its edges against a note too (RT32-01); an edge moved around Valun ends it (superseded, edge_changed) and purges its slots; the edges A pre-signed stay held until its slots are too old', async () => {
  const w = makeWorld(), {pilot} = w;
  const {A, B, C, o} = await ring(w);
  const t0 = o.edges[0].timestamp;
  const ia = await itemOf(w, A, o.id);
  ok(await w.req('POST', `/consents/${o.id}`, {who: A, body: {signatures: primaryOf(A, ia), revisions: revisionsOf(ia), slot_signatures: slotsOf(A, ia, t0)}}));
  assert.equal(pilot.setoff(o.id).two_phase_locked, true);
  // A new note on B -> C is refused while it collects: it would move the edge off the total A's slots bind (before
  // RT32-01 the note went through, and the set-off ended; A's signatures for the later slots stayed valid elsewhere).
  const held = o.slot_schedule.at(-1) + NOVATION_MAX_AGE_MS + SETOFF_QUARANTINE_MARGIN_MS;
  await assert.rejects(w.issue(B, C, 40), e => e.code === 'edge_busy' && /two phases/.test(e.message) && e.extra.held_until === iso(held));
  assert.equal(w.owed(B, C), 300, 'nothing moved');
  // Only a write around Valun can move it now: the tracker's B -> C note is another (a later timestamp, a higher total).
  const bc = w.edgeOf(B, C);
  w.edges.set(`${B.pubkey}>${C.pubkey}`, {...bc, amount_collected: String(Number(bc.amount_collected) + 40), timestamp: bc.timestamp + 1000, signature: makeSig(B.pubkey, 'elsewhere')});
  const ic = await itemOf(w, C, o.id);
  ok(await w.req('POST', `/consents/${o.id}`, {who: C, body: {signatures: primaryOf(C, ic), revisions: revisionsOf(ic)}}));
  const ib = await itemOf(w, B, o.id);
  const rb = ok(await w.req('POST', `/consents/${o.id}`, {who: B, body: {signatures: primaryOf(B, ib), revisions: revisionsOf(ib)}}));
  const rec = pilot.setoff(o.id);
  assert.deepEqual([rb.state, rec.result.code, rec.slot_signatures], ['superseded', 'edge_changed', undefined]);
  assert.ok(rec.slot_signatures_purged > 0);
  assert.equal(w.setoffPosts.length, 0, 'nothing was sent');
  // Ended, it holds the edges A pre-signed (A -> B, C -> A) until A's latest slot is too old for the tracker: purging A's
  // signatures here revokes no copy of them. B -> C, which no member pre-signed, is free.
  assert.deepEqual([rec.quarantine_until, [...rec.slot_signed_edges].sort()], [iso(held), [`${A.pubkey}>${B.pubkey}`, `${C.pubkey}>${A.pubkey}`].sort()]);
  await assert.rejects(w.issue(A, B, 5), e => e.code === 'edge_busy' && e.extra.held_until === iso(held) && /cleared or ended in two phases/.test(e.message));
  await assert.rejects(w.issue(C, A, 5), e => e.code === 'edge_busy');
  assert.equal(pilot.edgeQuarantine(`${B.pubkey}>${C.pubkey}`), null);
  w.set(held + 1);
  await w.issue(A, B, 5);
  assert.equal(w.owed(A, B), 305);
});

test('two-phase clearing: a later set-off on the edges of one that ended never takes a timestamp a member pre-signed there (R4)', async () => {
  const w = makeWorld(), {pilot} = w;
  const {A, B, C, o} = await ring(w);
  const t0 = o.edges[0].timestamp;
  const ia = await itemOf(w, A, o.id);
  ok(await w.req('POST', `/consents/${o.id}`, {who: A, body: {signatures: primaryOf(A, ia), revisions: revisionsOf(ia), slot_signatures: slotsOf(A, ia, t0)}}));
  // It ends, nothing applied (superseded: as a note held for its owner on one of its pairs ends it; no cooldown).
  await pilot.serial(async () => pilot.supersedeSetoffsOn([`${B.pubkey}>${C.pubkey}`], 'held_note'));
  const rec = pilot.setoff(o.id);
  assert.deepEqual([rec.state, rec.result.code, rec.slot_signatures], ['superseded', 'held_note', undefined]);
  // R4: a new proposal on those edges never takes a timestamp a member pre-signed there.
  const t9 = rec.slot_schedule[9];
  w.set(t9 + 1500 + 200);              // the largest 998 timestamp 1.5 s back is exactly t_9
  const skipped = await w.createSetoff([[A, B, 300], [B, C, 300], [C, A, 300]]);
  assert.deepEqual([skipped.skipped, skipped.retry_after_ms], ['timestamp_ahead', 1000]);
  w.advance(1000);
  const again = await w.createSetoff([[A, B, 300], [B, C, 300], [C, A, 300]]);
  assert.equal(again.state, 'collecting');
  assert.equal(again.edges[0].timestamp, t9 + 1000);
});

// ---------- 4. the release pins ----------
test('GET /.well-known/valun-release.json: the sha256 of public/skill-testnet.md and llms-testnet.txt as the files are, the client pin, CORS; HEAD too', async () => {
  const w = makeWorld();
  const r = await w.req('GET', RELEASE_PATH, {raw: true});
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-type'), /^application\/json/);
  assert.equal(r.headers.get('access-control-allow-origin'), '*');
  const skill = fs.readFileSync(path.join(root, 'public', 'skill-testnet.md')), llms = fs.readFileSync(path.join(root, 'public', 'llms-testnet.txt'));
  assert.deepEqual(r.body, {network: NETWORK, client_pin: CLIENT, client_version: CLIENT.replace(/^valun==/, ''), skill_sha256: sha(skill), llms_sha256: sha(llms), build_sha: null});
  assert.equal(r.body.client_version, '0.8.27');
  const h = await w.req('HEAD', RELEASE_PATH, {raw: true});
  assert.deepEqual([h.status, h.text], [200, '']);
});

const releaseIn = env => new Promise((resolve, reject) => {
  const code = `const {releaseDoc} = await import(${JSON.stringify(pathToFileURL(path.join(root, 'lib', 'http.mjs')).href)}); process.stdout.write(JSON.stringify(releaseDoc(${JSON.stringify(path.join(root, 'public'))})));`;
  const all = {...process.env, PILOT_NETWORK: 'valun-testnet-1'};
  delete all.VALUN_ENVIRONMENT; delete all.VALUN_PUBLIC_ORIGIN; delete all.VALUN_BUILD_SHA;
  const c = spawn(process.execPath, ['--input-type=module', '-e', code], {cwd: root, env: {...all, ...env}});
  let out = '', err = '';
  c.stdout.on('data', x => { out += x; }); c.stderr.on('data', x => { err += x; });
  c.on('close', n => (n === 0 ? resolve(JSON.parse(out)) : reject(new Error(err))));
});
test('the release pins on the testnet and on staging: staging adds the testnet\'s file and its own skill.md as it serves it', async () => {
  const skill = fs.readFileSync(path.join(root, 'public', 'skill-testnet.md')), STAGING = 'https://valun-staging.fly.dev', BUILD = 'ab'.repeat(20);
  const testnet = await releaseIn({VALUN_PUBLIC_ORIGIN: 'https://valun.tech', VALUN_BUILD_SHA: BUILD});
  assert.deepEqual(Object.keys(testnet), ['network', 'client_pin', 'client_version', 'skill_sha256', 'llms_sha256', 'build_sha']);
  assert.deepEqual([testnet.network, testnet.skill_sha256, testnet.build_sha], ['valun-testnet-1', sha(skill), BUILD]);
  const staging = await releaseIn({VALUN_ENVIRONMENT: 'staging', VALUN_PUBLIC_ORIGIN: STAGING});
  assert.deepEqual([staging.skill_sha256, staging.testnet_skill_sha256], [sha(skill), sha(skill)]);
  assert.equal(staging.staging_skill_sha256, sha(Buffer.from(stagingSkill(skill, STAGING), 'utf8')));
  assert.notEqual(staging.staging_skill_sha256, staging.skill_sha256);
});

// ---------- 5. the card: tracker_commitment and the agent's own attestation ----------
test('the card and the check carry the tracker box confirmed now; POST /me/card-attest: the agent\'s key over the card and that box, shown while the key and the card are the ones it signed', async () => {
  const w = makeWorld(), {pilot} = w;
  const ana = w.person('ana-card', {operator: 'Ana Ruiz'}), bo = w.person('bo-card', {operator: 'Bo Chen'}), shy = w.person('shy-card', {operator: 'Shy'});
  await w.issue(ana, bo, 100);
  pilot.setMandate(ana, {public_card: true});
  // An unpublished card is still 404 card_not_public, both routes.
  assert.deepEqual([(await w.req('GET', `/participants/${shy.id}/card`)).status, (await w.req('GET', `/participants/${shy.id}/card`)).body.error], [404, 'card_not_public']);
  assert.equal((await w.req('GET', `/participants/${shy.id}/check?amount=5&payee=${bo.id}`)).body.error, 'card_not_public');
  const card = ok(await w.req('GET', `/participants/${ana.id}/card`));
  assert.deepEqual(card.tracker_commitment, {box_id: BOX, digest: DIGEST, confirmed_height: BOX_HEIGHT});
  assert.equal(Object.hasOwn(card, 'agent_attestation'), false);
  const chk = ok(await w.req('GET', `/participants/${ana.id}/check?amount=5&payee=${bo.id}`));
  assert.deepEqual(chk.tracker_commitment, card.tracker_commitment);
  // The attestation.
  const stmt = (h, box = BOX, digest = DIGEST, p = ana) => cardStatements.attest(p.id, p.pubkey, h, box, digest);
  assert.equal(stmt(card.card_hash), `valun-pilot/card-attest/1\n${ana.id}\n${ana.pubkey}\n${card.card_hash}\n${BOX}\n${DIGEST}`);
  const body = {card_hash: card.card_hash, tracker_box_id: BOX, tracker_digest: DIGEST, signature: signStmt(ana, stmt(card.card_hash))};
  for (const [what, b, status, code, token] of [
    ['another key', {...body, signature: signStmt(bo, stmt(card.card_hash))}, 403, 'bad_signature'],
    ['another box than signed', {...body, tracker_box_id: 'ef'.repeat(32)}, 403, 'bad_signature'],
    ['a stale card_hash', {...body, card_hash: '00'.repeat(32), signature: signStmt(ana, stmt('00'.repeat(32)))}, 409, 'stale_card'],
    ['a digest without a box', {...body, tracker_box_id: null}, 400, 'invalid_field'],
    ['an unknown field', {...body, extra: 1}, 400, 'invalid_field'],
    ['the owner token', body, 403, 'agent_only', ana.tokens.owner],
  ]) {
    const r = await w.req('POST', '/me/card-attest', {who: ana, token: token ?? ana.tokens.agent, body: b});
    assert.deepEqual([r.status, r.body.error], [status, code], what);
  }
  assert.equal(ana.card_attestation, undefined, 'nothing kept');
  const att = ok(await w.req('POST', '/me/card-attest', {who: ana, body}));
  assert.deepEqual([att.participant_id, att.card_public, att.statement, att.tracker_box_current], [ana.id, true, stmt(card.card_hash), true]);
  const want = {pubkey: ana.pubkey, card_hash: card.card_hash, tracker_box_id: BOX, tracker_digest: DIGEST, signed_at: iso(w.t), signature: body.signature};
  assert.deepEqual(att.agent_attestation, want);
  assert.deepEqual(ok(await w.req('GET', `/participants/${ana.id}/card`)).agent_attestation, want);
  assert.deepEqual(ok(await w.req('GET', `/participants/${ana.id}/check?amount=5&payee=${bo.id}`)).agent_attestation, want);
  // Unanchored: no box, no digest.
  const un = {card_hash: card.card_hash, tracker_box_id: null, tracker_digest: null, signature: signStmt(ana, stmt(card.card_hash, null, null))};
  const r2 = ok(await w.req('POST', '/me/card-attest', {who: ana, body: un}));
  assert.deepEqual([r2.statement.split('\n').slice(-2), r2.tracker_box_current], [['unanchored', 'none'], false]);
  // The owner changes the mandate: the card's hash moves, and the attestation is no longer shown.
  pilot.setMandate(ana, {max_issue_per_deal: 450});
  const card2 = ok(await w.req('GET', `/participants/${ana.id}/card`));
  assert.notEqual(card2.card_hash, card.card_hash);
  assert.equal(Object.hasOwn(card2, 'agent_attestation'), false);
  // A tracker that cannot be read: the commitment is nulls, the card still served.
  w.tracker.fail = true;
  assert.deepEqual(ok(await w.req('GET', `/participants/${ana.id}/card`)).tracker_commitment, {box_id: null, digest: null, confirmed_height: null});
});

// ---------- 6. /info ----------
test('GET /info: guarantees.recommended_default is portable deal cover', async () => {
  const w = makeWorld();
  const info = ok(await w.req('GET', '/info'));
  const want = {protocol: 'valun-guarantee/2', covers: 'issuer_payment_for_deal', scope: 'current_holder_of_deal', allocation: 'fifo'};
  assert.deepEqual(info.guarantees.recommended_default, want);
  assert.deepEqual({...GUARANTEE_INFO.recommended_default}, want);
});

// ---------- 7. the Wave 32 red team's server findings (REDTEAM-WAVE32.md) ----------
// The largest timestamp ending in `residue` ms at least 1.5 s before `now`.
const residueTs = (now, residue) => { const x = now - 1500; return x - (((x % 1000) - residue + 1000) % 1000); };
const keyOf = (I, R) => `${I.pubkey}>${R.pubkey}`;

test('RT32-01: 10 -> 7 applied at t_0 with t_1 pre-signed; a note taking the edge to 12 is refused by every path until t_1 is too old for the tracker, so the unused t_1 signatures take nothing', async () => {
  const w = makeWorld(), {pilot} = w;
  const A = w.person('ana-q', {operator: 'Ana Ruiz'}), B = w.person('bo-q', {operator: 'Bo Chen'}), C = w.person('cy-q', {operator: 'Cy Park'});
  const AB = keyOf(A, B), BC = keyOf(B, C), CA = keyOf(C, A);
  await w.issue(A, B, 10); await w.issue(B, C, 10); await w.issue(C, A, 3);
  const found = Object.values(pilot.s.setoffs).find(x => x.state === 'collecting' && [A, B, C].every(p => x.members.includes(p.id)));
  if (!found) w.advance(2000);
  const o = found ?? await w.createSetoff([[A, B, 3], [B, C, 3], [C, A, 3]]);
  assert.deepEqual(Object.fromEntries(o.edges.map(e => [e.edge, [e.before.total, e.new_total]])), {[AB]: [10, 7], [BC]: [10, 7], [CA]: [3, 0]});
  w.advance(2000);
  const [t0, t1] = o.slot_schedule;
  // A signs t_0 and pre-signs t_1 alone; B and C sign t_0: it applies at t_0, every edge 3 lower.
  const ia = await itemOf(w, A, o.id);
  const ra = ok(await w.req('POST', `/consents/${o.id}`, {who: A, body: {signatures: primaryOf(A, ia), revisions: revisionsOf(ia), slot_signatures: slotsOf(A, ia, t0).slice(0, 1)}}));
  assert.deepEqual(ra.slot_signatures_accepted, [t1]);
  for (const who of [B, C]) {
    const it = await itemOf(w, who, o.id);
    ok(await w.req('POST', `/consents/${o.id}`, {who, body: {signatures: primaryOf(who, it), revisions: revisionsOf(it)}}));
  }
  const rec = pilot.setoff(o.id);
  assert.deepEqual([rec.state, rec.applied_slot, w.owed(A, B), w.owed(B, C), w.owed(C, A)], ['applied', t0, 7, 7, 0]);
  // Held until t_1 + the tracker's maximum age + a minute, on the edges A pre-signed.
  const held = t1 + NOVATION_MAX_AGE_MS + SETOFF_QUARANTINE_MARGIN_MS;
  assert.deepEqual([rec.quarantine_until, [...rec.slot_signed_edges].sort()], [iso(held), [AB, CA].sort()]);
  // 7 -> 12: A pays B 5 with its own note. Refused at the template (in-process and over HTTP) and at the completion of a
  // note A signed itself, each 409 edge_busy {retry_after_ms, held_until}. Nothing moves.
  const d = await w.propose(A, B, 5);
  await w.accept(B, d); await w.deliver(B, d);
  w.advance(5000);
  const busy = e => e.code === 'edge_busy' && e.status === 409 && e.extra.held_until === iso(held) && e.extra.retry_after_ms >= 1000 && /two phases/.test(e.message);
  await assert.rejects(pilot.noteTemplate(A, d.dealId, {bound: true}), busy);
  const r = await w.req('GET', `/deals/${d.dealId}/credit-note-template?bound=1`, {who: A});
  assert.deepEqual([r.status, r.body.error, r.body.held_until, r.body.retry_after_ms > 0], [409, 'edge_busy', iso(held), true]);
  // Every other path that raises an edge: a payment by transfer (either edge), a backer's honor note (a mandate owner's
  // goes through the same assertNoteEdgeFree), a subrogation. B -> C, which no member pre-signed, is not held.
  assert.throws(() => pilot.assertTransferEdgeFree(AB), busy);
  assert.throws(() => pilot.assertTransferEdgeFree(CA), busy);
  assert.throws(() => pilot.guarantees.assertPairFree({id: 'vgc_0000000000000000'}, A.pubkey, B.pubkey), busy);
  assert.equal(pilot.subrogationPaymentBlock([AB, keyOf(A, C)]), 'setoff_locked');
  assert.equal(pilot.edgeQuarantine(BC), null);
  // A note A signed itself, posted: refused too (and kept as A's payment attempt, decision D-2 b).
  const cur = w.edgeOf(A, B), ts = residueTs(w.t, 997);
  const own = {total: 12, timestamp: ts, signature: makeSig(A.pubkey, noteHex(A.pubkey, B.pubkey, 12, ts)), prior_total: 7, prior_timestamp: cur.timestamp,
    prior_signature: makeSig(A.pubkey, textHex(`PA:${A.pubkey}>${B.pubkey}:7@${cur.timestamp}->${ts}`))};
  await assert.rejects(pilot.complete(A, d.dealId, {...w.completion(A, d), credit_note: own}), busy);
  assert.deepEqual([w.owed(A, B), pilot.deal(d.dealId).status], [7, 'delivered']);
  // The old t_1, the attack: A's two t_1 signatures (the server kept them until it purged them; a copy may be kept
  // anywhere) with B's and C's, sent to the tracker once t_1 is usable. The tracker takes them, and they set every edge
  // to the total it holds already: nothing is taken (had A -> B gone to 12, the same signatures would take 5 of it).
  w.set(t1 + 2000);
  const sig = (who, I, R, total) => makeSig(who.pubkey, noteHex(I.pubkey, R.pubkey, total, t1));
  const replay = () => pilot.basis.setoff({edges: [[A, B, 7], [B, C, 7], [C, A, 0]].map(([I, R, total]) => ({issuer_pubkey: I.pubkey, recipient_pubkey: R.pubkey,
    decrease: Number(w.edgeOf(I, R).amount_collected) - total, timestamp: t1, issuer_signature: sig(I, I, R, total), recipient_signature: sig(R, I, R, total)}))});
  assert.equal((await replay()).status, 200, 'a valid set-off at t_1: A\'s pre-signed slot');
  assert.deepEqual([w.owed(A, B), w.owed(B, C), w.owed(C, A)], [7, 7, 0], 'nothing taken');
  // Held through quarantine_until; a millisecond later the edge is free: the note to 12 goes through, and the old t_1 is
  // too old for the tracker.
  w.set(held);
  await assert.rejects(pilot.noteTemplate(A, d.dealId, {bound: true}), busy);
  w.set(held + 1);
  const tpl = await pilot.noteTemplate(A, d.dealId, {bound: true});
  await pilot.complete(A, d.dealId, {...w.completion(A, d), credit_note: w.signedNote(A, tpl)});
  assert.deepEqual([pilot.deal(d.dealId).status, w.owed(A, B)], ['note_issued', 12]);
  assert.equal((await replay()).status, 400, 'too old for the tracker');
  assert.equal(w.owed(A, B), 12);
  assert.equal(pilot.edgeQuarantine(AB), null);
});

test('RT32-01: a set-off whose members signed t_0 only (no later slot) is never locked and holds nothing once it applies', async () => {
  const w = makeWorld(), {pilot} = w;
  const {A, B, C, o} = await ring(w, 50);
  for (const who of [A, B, C]) {
    const it = await itemOf(w, who, o.id);
    ok(await w.req('POST', `/consents/${o.id}`, {who, body: {signatures: primaryOf(who, it), revisions: revisionsOf(it)}}));
  }
  const rec = pilot.setoff(o.id);
  assert.deepEqual([rec.state, rec.two_phase_locked, rec.quarantine_until], ['applied', undefined, undefined]);
  for (const k of [keyOf(A, B), keyOf(B, C), keyOf(C, A)]) assert.equal(pilot.edgeQuarantine(k), null);
  await w.issue(A, B, 5);                                  // at once
  assert.equal(w.owed(A, B), 5);
});

test('RT32-04: POST /owner/revoke-agent with a rotation_nonce answers the same again while its enrollment code is unused (the answer was lost); a nonce revokes once', async () => {
  const w = makeWorld(), {pilot} = w;
  const ana = w.person('ana-rot', {operator: 'Ana Ruiz'});
  const owner = ana.tokens.owner, nonce = hex(16), oldKey = ana.pubkey;     // `ana` is the participant's record itself
  const revoke = body => w.req('POST', '/owner/revoke-agent', {token: owner, body});
  // A malformed nonce changes nothing (400 invalid_field).
  for (const bad of ['xyz', 'AB'.repeat(8), 'ab'.repeat(7), 'ab'.repeat(33), 12345, true, {}]) {
    const r = await revoke({rotation_nonce: bad});
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_field'], JSON.stringify(bad));
  }
  assert.equal(pilot.s.participants[ana.id].pubkey, oldKey, 'not revoked');
  const first = ok(await revoke({rotation_nonce: nonce}));
  assert.match(first.enrollment_code, /^vpe_/);
  assert.deepEqual([first.revoked_pubkey, pilot.s.participants[ana.id].pubkey], [oldKey, null]);
  // The same revoke again (its answer was lost): exactly the same answer, the same code, nothing changed.
  assert.deepEqual(ok(await revoke({rotation_nonce: nonce})), first);
  assert.deepEqual(ok(await revoke({rotation_nonce: nonce})), first);
  // The state never holds the code or the nonce (only the nonce's hash, and the answer sealed under a key from it); no
  // view shows them.
  const files = fs.readdirSync(w.dir).filter(f => fs.statSync(path.join(w.dir, f)).isFile()).map(f => fs.readFileSync(path.join(w.dir, f), 'utf8')).join('\n');
  assert.ok(!files.includes(first.enrollment_code.slice(4)) && !files.includes(nonce), 'neither the code nor the nonce at rest');
  const seen = JSON.stringify([ok(await w.req('GET', '/owner', {token: owner})), ok(await w.req('GET', `/participants/${ana.id}`)), ok(await w.req('GET', '/participants'))]);
  assert.ok(!seen.includes(first.enrollment_code) && !seen.includes('nonce_sha256') && !seen.includes('"sealed"') && !seen.includes('rotation_nonces'));
  // Another nonce, or none: no key is registered (409 no_agent), and the code stays good.
  assert.equal((await revoke({rotation_nonce: hex(16)})).body.error, 'no_agent');
  assert.equal((await revoke({})).body.error, 'no_agent');
  // The new key enrolls with that code; the same revoke arriving late never revokes the key the rotation enrolled.
  const key = '02' + hex(32);
  const en = await w.req('POST', '/enroll', {token: null, body: {participant_id: ana.id, code: first.enrollment_code, pubkey: key,
    signature: makeSig(key, textHex(statements.enroll(ana.id, key, sha(first.enrollment_code))))}});
  assert.equal(en.status, 201, en.text);
  const late = await revoke({rotation_nonce: nonce});
  assert.deepEqual([late.status, late.body.error], [409, 'rotation_nonce_used']);
  assert.match(late.body.message, /a key was enrolled since/);
  assert.equal(pilot.s.participants[ana.id].pubkey, key, 'the rotated key stands');
  // A rotation whose code expired unused: its nonce again changes nothing either.
  const n2 = hex(32), second = ok(await revoke({rotation_nonce: n2}));
  assert.equal(second.revoked_pubkey, key);
  w.advance(31 * MIN);
  const stale = await revoke({rotation_nonce: n2});
  assert.deepEqual([stale.status, stale.body.error], [409, 'rotation_nonce_used']);
  assert.match(stale.body.message, /POST \/pilot\/v1\/owner\/enrollment-code/);
  // A nonce is never sealed under another participant: bo's revoke with ana's nonce is bo's own.
  const bo = w.person('bo-rot', {operator: 'Bo Chen'}), boKey = bo.pubkey;
  const bos = ok(await w.req('POST', '/owner/revoke-agent', {token: bo.tokens.owner, body: {rotation_nonce: nonce}}));
  assert.deepEqual([bos.revoked_pubkey, bos.enrollment_code === first.enrollment_code], [boKey, false]);
});

test('RT32-08: a listing\'s view names the protocol and network its author signed; the view alone gives the signed body back; whole-repo-audit is a built-in service', async () => {
  const w = makeWorld();
  const ana = w.person('ana-net', {operator: 'Ana Ruiz'});
  const v = ok(await post(w, ana, listingBody(w, ana, {service: 'whole-repo-audit'})));
  assert.deepEqual([v.protocol, v.network], ['valun-market/1', NETWORK]);
  const l = ok(await w.req('GET', '/market')).listings[0];
  assert.deepEqual([l.protocol, l.network, l.id], ['valun-market/1', NETWORK, v.id]);
  const body = {protocol: l.protocol, network: l.network, listing_id: l.id, author: {id: l.author.id, pubkey: l.author.pubkey},
    ...Object.fromEntries(LISTING_FIELDS.slice(4).map(k => [k, l[k]]))};
  assert.deepEqual(Object.keys(body), [...LISTING_FIELDS]);
  assert.equal(sha256(canonical(body)), l.listing_hash);
  assert.deepEqual(ok(await w.req('GET', `/market/${v.id}`)), l);
  assert.ok(BUILT_IN_SERVICES.includes('whole-repo-audit'));
});

test('RT32-09: one NFKC normalization for the team and canary rules, on the server and in the browser: a fullwidth Ｆｉｔｚ is the team\'s, a fullwidth ｃａｎａｒｙ a canary', async () => {
  // [operator, normalized, declares the team]
  const V = [['Ｆｉｔｚ', 'fitz', true], ['  FITZ  ', 'fitz', true], ['fItZ', 'fitz', true], ['Fitz̲', 'fitz', true], ['Valun lab', 'valun lab', true],
    ['Ｖａｌｕｎ lab', 'valun lab', true], ['Ｂａｓｉｓ ＱＡ', 'basis qa', true], ['Basis_QA', 'basis qa', true], ['(Valun) operator', 'valun operator', true],
    ['Ｃｌａｕｄｅ testing', 'claude testing', true], ['ordinary ｃａｎａｒｙ', 'ordinary canary', false], ['Ｖａｌｕｎ synthetic canary A', 'valun synthetic canary a', true],
    ['Fitzgerald Labs', 'fitzgerald labs', false], ['Valunteer', 'valunteer', false], ['Basis protocol team', 'basis protocol team', false], ['Alice Labs', 'alice labs', false],
    ['Δelta', 'δelta', false], ['  ', '', false], ['', '', false], [null, '', false]];
  for (const [op, norm, team] of V) {
    assert.equal(normalizeOperator(op), norm, String(op));
    assert.equal(browserWho.normalizeOperator(op), norm, `${op} (public/who.js)`);
    assert.equal(normOp(op), norm, `${op} (first light)`);
    assert.equal(declaresTeam(op), team, String(op));
    assert.equal(browserWho.declaresTeam(op), team, `${op} (public/who.js)`);
  }
  const w = makeWorld(), {pilot} = w;
  // The market: a fullwidth Ｆｉｔｚ runs a team agent, left out by default.
  const fw = w.person('fw-fitz', {operator: 'Ｆｉｔｚ'}), ana = w.person('ana-nf', {operator: 'Ana Ruiz'});
  for (const p of [fw, ana]) { w.advance(1000); ok(await post(w, p, listingBody(w, p))); }
  assert.deepEqual(ok(await w.req('GET', '/market')).listings.map(l => l.author.handle), ['ana-nf']);
  assert.equal(ok(await w.req('GET', '/market?include_operator=1')).listings.find(l => l.author.handle === 'fw-fitz').author.who_runs, 'team');
  // First light: neither a fullwidth Ｆｉｔｚ nor a fullwidth ｃａｎａｒｙ counts; three ordinary strangers do.
  const run = async (ops, n) => {
    const [a, b, c] = ops.map((op, i) => w.person(`nf-${n}-${i}`, {operator: op}));
    await w.issue(a, b, 30);
    return w.passOn(a, b, c, 30);
  };
  await run(['Ｆｉｔｚ', 'Bob LLC', 'Carol Co'], 1);
  await run(['Dee Lee', 'ordinary ｃａｎａｒｙ', 'Eve Stone'], 2);
  assert.equal(ok(await w.req('GET', '/first-light')).count, 0);
  const t3 = await run(['Fay Wu', 'Gus Ola', 'Hal Ito'], 3);
  const fl = ok(await w.req('GET', '/first-light'));
  assert.deepEqual([fl.count, fl.events[0].transfer_id, fl.synthetic_and_team_transfers], [1, t3.id, 2]);
  // A canary run whose operators are fullwidth: a canary run all the same (reported apart, never counted).
  const tc = await run(['Ｖａｌｕｎ synthetic canary A', 'Valun  synthetic canary B', 'valun-synthetic-canary C'], 4);
  const can = computeCanaryStatus(pilot);
  assert.deepEqual([can.transfer_id, can.total_runs], [tc.id, 1]);
  assert.equal(ok(await w.req('GET', '/first-light')).count, 1);
});

test('RT32-10: an offer past its expiry that nothing read since holds no claim: GET /market counts it out without changing it, and POST /deals sweeps it and takes the listing (fake clock)', async () => {
  const w = makeWorld(), {pilot} = w;
  const ana = w.person('ana-cl', {operator: 'Ana Ruiz'}), bo = w.person('bo-cl', {operator: 'Bo Chen'}), cy = w.person('cy-cl', {operator: 'Cy Park'});
  const offer = ok(await post(w, ana, listingBody(w, ana, {price: 300, max_claims: 1, expires_at: iso(w.t + 20 * DAY)})));
  const d1 = await w.propose(bo, ana, 300, {listing: offer.id});
  assert.equal(ok(await w.req('GET', `/market/${offer.id}`)).claims_used, 1);
  await assert.rejects(w.propose(cy, ana, 300, {listing: offer.id}), e => e.code === 'listing_full');
  // bo's offer expires a day after it was made. At that very millisecond it can still be accepted, so it still counts
  // (the sweep's own comparison); a millisecond later it does not, although nothing read it to expire it.
  const exp = Date.parse(d1.terms.offer_expires_at);
  w.set(exp);
  assert.equal(ok(await w.req('GET', `/market/${offer.id}`)).claims_used, 1);
  assert.equal(dealStatusAt(pilot.s.deals[d1.dealId], exp), 'open');
  w.set(exp + 1);
  assert.equal(ok(await w.req('GET', `/market/${offer.id}`)).claims_used, 0);
  assert.equal(ok(await w.req('GET', '/market')).listings.find(l => l.id === offer.id).claims_used, 0);
  assert.equal(pilot.s.deals[d1.dealId].status, 'open', 'a public read changes nothing');
  const d2 = await w.propose(cy, ana, 300, {listing: offer.id});
  assert.equal(d2.view.market_listing_id, offer.id);
  assert.equal(pilot.s.deals[d1.dealId].status, 'expired', 'the proposal swept the listing\'s deals first');
  assert.equal(ok(await w.req('GET', `/market/${offer.id}`)).claims_used, 1);
  // An agreed deal never delivered holds a claim until deliver_by + the 7-day grace, and none after, before any sweep.
  const two = ok(await post(w, ana, listingBody(w, ana, {price: 200, max_claims: 1, expires_at: iso(w.t + 20 * DAY)})));
  const d3 = await w.propose(bo, ana, 200, {listing: two.id});
  await w.accept(ana, d3);
  assert.equal(pilot.s.deals[d3.dealId].status, 'agreed');
  const graceEnd = Date.parse(d3.terms.deliver_by) + 7 * DAY;
  w.set(graceEnd);
  assert.equal(ok(await w.req('GET', `/market/${two.id}`)).claims_used, 1);
  w.set(graceEnd + 1);
  assert.equal(ok(await w.req('GET', `/market/${two.id}`)).claims_used, 0);
  assert.equal(pilot.s.deals[d3.dealId].status, 'agreed', 'unswept');
  await w.propose(cy, ana, 200, {listing: two.id});
  assert.equal(pilot.s.deals[d3.dealId].status, 'expired_undelivered');
});

// A valun-guarantee/2 of the issuer's portable deal cover: `backer` backs what `issuer` owes the current holders of
// `originDealId`'s note, accepted by its first holder `creditor`.
async function portableCover(w, backer, issuer, creditor, originDealId, cap) {
  const terms = {protocol: GUARANTEE_PROTOCOL_V2, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, guarantee_id: 'vg_' + hex(8), nonce: hex(16),
    backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey}, creditor: {id: creditor.id, pubkey: creditor.pubkey},
    cap: {amount: cap, unit: w.pilot.unit}, scope: 'current_holder_of_deal', origin_deal_id: originDealId, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo',
    due_at: iso(w.t - MIN), expires_at: iso(w.t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(w.t + DAY), note: ''};
  const h = termsHash(terms);
  await w.pilot.guarantees.offer(backer, {terms, terms_hash: h, signature: signStmt(backer, guaranteeStatements.offer(h))});
  await w.pilot.guarantees.accept(creditor, terms.guarantee_id, {terms_hash: h, signature: signStmt(creditor, guaranteeStatements.accept(h))});
  return terms.guarantee_id;
}

test('RT32-11/12: portable cover is what the transfer\'s own record says moved covered, never a guarantee that merely exists; the canary passes only with every moved unit covered', async () => {
  const w = makeWorld(), {pilot} = w;
  const G = w.person('gil-backer', {operator: 'Gil Backer'});
  // Covered: G backs A's note to B (portable: it follows the note); B passes 200 of it to C.
  const A = w.person('ana-pc', {operator: 'Ana Ruiz'}), B = w.person('bo-pc', {operator: 'Bo Chen'}), C = w.person('cy-pc', {operator: 'Cy Park'});
  const origin = await w.issue(A, B, 300);
  const gid = await portableCover(w, G, A, B, origin, 300);
  const t1 = await w.passOn(A, B, C, 200);
  assert.equal(t1.portable_backing_at_transfer.moving_covered_amount, 200);
  assert.deepEqual(t1.portable_backing_at_transfer.guarantees.map(g => [g.guarantee_id, g.moving_covered_amount]), [[gid, 200]]);
  let fl = ok(await w.req('GET', '/first-light'));
  assert.equal(fl.events.find(e => e.transfer_id === t1.id).portable_cover, true);
  // Uncovered: D's note to E passed on to F, while a portable guarantee of D's on another deal stands accepted (the red
  // team's PoC: same issuer, same first holder, dates overlapping). Nothing covered moved: no portable cover.
  const D = w.person('dee-pc', {operator: 'Dee Lee'}), E = w.person('eve-pc', {operator: 'Eve Stone'}), F = w.person('fay-pc', {operator: 'Fay Wu'});
  const covered = await w.issue(D, E, 100);
  await portableCover(w, G, D, E, covered, 100);
  const bare = await w.issue(D, E, 50);                   // a second note of D's to E, which no guarantee covers
  assert.ok(bare);
  // E passes 100 of D's notes on: FIFO, the covered 100 first. Then 50 more: the uncovered note.
  const tCov = await w.passOn(D, E, F, 100), tBare = await w.passOn(D, E, F, 50);
  assert.deepEqual([tCov.portable_backing_at_transfer?.moving_covered_amount, tBare.portable_backing_at_transfer?.moving_covered_amount ?? 0], [100, 0]);
  fl = ok(await w.req('GET', '/first-light'));
  const ev = id => fl.events.find(e => e.transfer_id === id).portable_cover;
  assert.deepEqual([ev(tCov.id), ev(tBare.id)], [true, false]);
  // The canary: a run whose note moved uncovered is degraded; one whose every moved unit was covered passes.
  const ca = w.person('canary-a', {operator: 'Valun synthetic canary'}), cb = w.person('canary-b', {operator: 'Valun synthetic canary 2'}),
    cc = w.person('canary-c', {operator: 'Valun synthetic canary (ci)'});
  await w.issue(ca, cb, 50);
  const r1 = await w.passOn(ca, cb, cc, 50);
  let can = ok(await w.req('GET', '/canary'));
  assert.deepEqual([can.status, can.transfer_id, can.portable_cover_verified, can.portable_covered_amount, can.last_pass_at, can.runs], ['degraded', r1.id, false, 0, null, 1]);
  const d2 = await w.issue(ca, cb, 50);
  await portableCover(w, G, ca, cb, d2, 50);
  const r2 = await w.passOn(ca, cb, cc, 50);
  can = ok(await w.req('GET', '/canary'));
  assert.deepEqual([can.status, can.transfer_id, can.portable_cover_verified, can.portable_covered_amount, can.last_pass_at, can.runs],
    ['pass', r2.id, true, 50, r2.applied_at, 2]);
  // Partly covered (40 of 60): degraded; the last pass stays the one before.
  const d3 = await w.issue(ca, cb, 60);
  await portableCover(w, G, ca, cb, d3, 40);
  const r3 = await w.passOn(ca, cb, cc, 60);
  can = ok(await w.req('GET', '/canary'));
  assert.deepEqual([can.status, can.transfer_id, can.portable_cover_verified, can.portable_covered_amount, can.last_pass_at, can.runs],
    ['degraded', r3.id, false, 40, r2.applied_at, 3]);
  assert.equal(ok(await w.req('GET', '/first-light')).events.some(e => [r1.id, r2.id, r3.id].includes(e.transfer_id)), false, 'never counted');
});

test('RT32-13: the largest set-off (8 parties, a hub on 14 edges, 16 slots): the hub pre-signs its 210 later slot signatures in one consent; a retry of them is checked no second time; it clears', async () => {
  const w = makeWorld(), {pilot} = w;
  assert.ok(SETOFF_SLOT_SIGNATURES_MAX >= 14 * 15);
  // Seven 2-cycles through the hub, made with clearing off for the eight (so the engine proposes none of them alone).
  const H = w.person('hub-h', {operator: 'Hub Ops', mandate: {auto_clear: false}});
  const S = Array.from({length: 7}, (_, i) => w.person(`spoke-${i}`, {operator: `Spoke ${i} Ops`, mandate: {auto_clear: false}}));
  for (const s of S) { await w.issue(H, s, 20); await w.issue(s, H, 20); }
  for (const p of [H, ...S]) p.mandate.auto_clear = true;
  pilot.save();
  w.advance(2000);
  const o = await w.createSetoff(S.flatMap(s => [[H, s, 20], [s, H, 20]]));
  assert.equal(o.state, 'collecting', JSON.stringify(o.skipped ?? null));
  assert.deepEqual([o.edges.length, o.members.length, o.slot_schedule.length], [14, 8, 16]);
  w.advance(2000);
  const t0 = o.edges[0].timestamp, ih = await itemOf(w, H, o.id), slots = slotsOf(H, ih, t0);
  assert.deepEqual([ih.edges.length, slots.length, slots.flatMap(s => s.signatures).length], [14, 15, 210]);
  // In one request, as the clients send it: a body larger than every other route takes, within the consent's own cap.
  const hubBody = {signatures: primaryOf(H, ih), revisions: revisionsOf(ih), slot_signatures: slots}, size = Buffer.byteLength(JSON.stringify(hubBody));
  assert.ok(size > BODY_MAX_BYTES && size < SETOFF_CONSENT_BODY_MAX_BYTES / 2, `${size} bytes`);
  const rh = ok(await w.req('POST', `/consents/${o.id}`, {who: H, body: hubBody}));
  assert.deepEqual([rh.slot_signatures_accepted, rh.two_phase.your_slots_signed], [o.slot_schedule.slice(1), o.slot_schedule]);
  // The same 210 again (a client's retry): accepted as they are, with no signer call.
  const verify = pilot.basis.verify;
  let calls = 0;
  pilot.basis.verify = async (...a) => { calls += 1; return verify(...a); };
  ok(await w.req('POST', `/consents/${o.id}`, {who: H, body: {slot_signatures: slots}}));
  assert.equal(calls, 0);
  pilot.basis.verify = verify;
  // A spoke's in two batches of slots (8, then 7): the same as one.
  const i0 = await itemOf(w, S[0], o.id), s0 = slotsOf(S[0], i0, t0);
  ok(await w.req('POST', `/consents/${o.id}`, {who: S[0], body: {slot_signatures: s0.slice(0, 8)}}));
  const half = ok(await w.req('POST', `/consents/${o.id}`, {who: S[0], body: {slot_signatures: s0.slice(8)}}));
  assert.deepEqual(half.two_phase.your_slots_signed, o.slot_schedule.slice(1));
  // Every spoke signs t_0: it applies, all fourteen edges to 0 at t_0.
  for (const s of S) {
    const it = await itemOf(w, s, o.id);
    ok(await w.req('POST', `/consents/${o.id}`, {who: s, body: {signatures: primaryOf(s, it), revisions: revisionsOf(it)}}));
  }
  const done = pilot.setoff(o.id);
  assert.deepEqual([done.state, done.applied_slot], ['applied', t0]);
  for (const s of S) assert.deepEqual([w.owed(H, s), w.owed(s, H)], [0, 0]);
});

test('RT32-15: the card publishes only a tracker commitment both clients verify (box 64 hex, digest 66 hex, height >= 0); card-attest takes such a box and digest, or neither', async () => {
  const w = makeWorld(), {pilot} = w;
  const ana = w.person('ana-tc', {operator: 'Ana Ruiz'}), bo = w.person('bo-tc', {operator: 'Bo Chen'});
  await w.issue(ana, bo, 100);
  pilot.setMandate(ana, {public_card: true});
  const none = {box_id: null, digest: null, confirmed_height: null}, good = {confirmed_box_id: BOX, confirmed_digest: DIGEST, confirmed_height: BOX_HEIGHT, local_digest: DIGEST};
  const commitments = async () => [ok(await w.req('GET', `/participants/${ana.id}/card`)).tracker_commitment,
    ok(await w.req('GET', `/participants/${ana.id}/check?amount=5&payee=${bo.id}`)).tracker_commitment];
  for (const [what, st] of [['a 1-byte digest', {confirmed_digest: 'ab'}], ['an uppercase digest', {confirmed_digest: 'CD'.repeat(33)}], ['a 32-byte digest', {confirmed_digest: 'cd'.repeat(32)}],
    ['a 34-byte digest', {confirmed_digest: 'cd'.repeat(34)}], ['no digest', {confirmed_digest: null}], ['a negative height', {confirmed_height: -1}],
    ['a fractional height', {confirmed_height: 1.5}], ['a height as text', {confirmed_height: '676543'}], ['an unsafe height', {confirmed_height: 2 ** 53}],
    ['a short box id', {confirmed_box_id: 'ab'}], ['an uppercase box id', {confirmed_box_id: 'AB'.repeat(32)}], ['no box', {confirmed_box_id: null}]]) {
    w.tracker.state = {...good, ...st};
    assert.deepEqual(await commitments(), [none, none], what);
  }
  w.tracker.state = {...good, confirmed_height: 0};
  assert.deepEqual(await commitments(), Array(2).fill({box_id: BOX, digest: DIGEST, confirmed_height: 0}), 'height 0 is a height');
  // A height the tracker does not give: the box and its digest, height null (both clients take a null height).
  for (const st of [{confirmed_height: null}, {confirmed_height: undefined}]) {
    w.tracker.state = {...good, ...st};
    assert.deepEqual(await commitments(), Array(2).fill({box_id: BOX, digest: DIGEST, confirmed_height: null}));
  }
  w.tracker.state = {...good};
  const card = ok(await w.req('GET', `/participants/${ana.id}/card`));
  assert.deepEqual(card.tracker_commitment, {box_id: BOX, digest: DIGEST, confirmed_height: BOX_HEIGHT});
  const attest = (box, digest) => w.req('POST', '/me/card-attest', {who: ana, body: {card_hash: card.card_hash, tracker_box_id: box, tracker_digest: digest,
    signature: signStmt(ana, cardStatements.attest(ana.id, ana.pubkey, card.card_hash, box, digest))}});
  for (const [what, box, digest] of [['a 1-byte digest', BOX, 'ab'], ['an uppercase digest', BOX, 'CD'.repeat(33)], ['a 32-byte digest', BOX, 'cd'.repeat(32)],
    ['a box without its digest', BOX, null], ['a digest without its box', null, DIGEST], ['an uppercase box', 'AB'.repeat(32), DIGEST]]) {
    const r = await attest(box, digest);
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_field'], what);
  }
  assert.equal(pilot.s.participants[ana.id].card_attestation, undefined, 'nothing kept');
  assert.equal(ok(await attest(BOX, DIGEST)).tracker_box_current, true);
  assert.equal(ok(await attest(null, null)).tracker_box_current, false);
});

test('a deal\'s service description takes the work itself: 12,000 and 16,000 characters are taken (a blind audit\'s diff) and the deal runs to its note; 16,001 is refused', async () => {
  const w = makeWorld(), {pilot} = w;
  const ana = w.person('ana-ds', {operator: 'Ana Ruiz'}), bo = w.person('bo-ds', {operator: 'Bo Chen'});
  assert.equal(SERVICE_TEXT_MAX.description, 16000);
  const diff = n => {
    const line = '+    if (edge.total > prior) { return {"error": `stale ${edge.key}`, at: \'t_1\' }; }\n';
    return (line.repeat(Math.ceil(n / line.length))).slice(0, n - 1) + '.';
  };
  for (const n of [12000, 16000]) {
    const service = {title: 'Blind audit of a diff', description: diff(n), deliverable: 'Markdown list of concrete bug vectors'};
    assert.equal([...service.description].length, n);
    const tm = {...w.terms(ana, bo, 300, ana), service}, h = termsHash(tm);
    const r = await w.req('POST', '/deals', {who: ana, body: {terms: tm, terms_hash: h, signature: signStmt(ana, statements.propose(h))}});
    assert.equal(r.status, 201, `${n}: ${r.text.slice(0, 200)}`);
    const d = {dealId: tm.deal_id, termsHash: h};
    await w.accept(bo, d); await w.deliver(bo, d);
    w.advance(5000);
    const tpl = await pilot.noteTemplate(ana, d.dealId, {bound: true});
    await pilot.complete(ana, d.dealId, {...w.completion(ana, d), credit_note: w.signedNote(ana, tpl)});
    assert.equal(pilot.deal(d.dealId).status, 'note_issued');
    assert.equal(pilot.deal(d.dealId).agreement.terms.service.description, service.description, 'kept as signed');
  }
  const tm = {...w.terms(ana, bo, 300, ana), service: {title: 'Too long', description: diff(16001), deliverable: 'x'}}, h = termsHash(tm);
  const r = await w.req('POST', '/deals', {who: ana, body: {terms: tm, terms_hash: h, signature: signStmt(ana, statements.propose(h))}});
  assert.deepEqual([r.status, r.body.error], [400, 'invalid_field']);
  assert.match(r.body.message, /service\.description is longer than 16000 characters/);
});
