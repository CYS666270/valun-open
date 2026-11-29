// QUEUE 350 (M-046, M-109 part 2): work that pays off a debt (settlement_mode bilateral_discharge). I owes H; I does
// work for H; H accepts it with a note to I; the server opens the two-party set-off of the two notes; once both sign, the
// tracker lowers both. On a Pilot with circulation on and a clearing engine (as server.mjs attaches one) over a mock
// tracker; signatures are key-bound HMACs, so a wrong key, statement or message fails to verify, and the mock tracker
// applies a set-off only when every signature verifies and the decreases balance for every key. Covered:
//   1. full discharge with a backer's guarantee: the offer, the acceptance, the delivery, H's note, the set-off both sign,
//      and afterwards: I owes 0, H holds 0, the earlier deal reads discharged, the guarantee reads 0 owed and callable;
//   2. partial discharge (100 of 250), then the rest;
//   3. what is refused: wrong roles, an amount above what is owed, an unrecorded or unknown target, a discharge beside a
//      pending one or a rollover, older claims first, an owner that allows no set-offs, a payment by transfer;
//   4. a claim that moves after the agreement, or after the note: nothing is posted, or the discharge ends void;
//   5. the set-off comes first and keeps its units from the clearing engine; it is opened again after an expiry, not
//      after a refusal until its cooldown ends; under Review deliveries it opens when the owner releases the note.
// Run: node --test test/bilateral-discharge-350.unit.test.mjs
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
import {GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, COVERS, COVERS_PORTABLE_DEAL} from '../lib/pilot/guarantees.mjs';
import {Clearing} from '../lib/pilot/clearing.mjs';
import {createPilotRoutes} from '../lib/pilot/http.mjs';
import {createHandler} from '../lib/http.mjs';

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
const MIN = 60e3, HOUR = 3600e3, DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), BOX = 'ab'.repeat(32);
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
const OWED = 250;                                         // the debt of QUEUE 350, and the guarantee's cap

const makeSig = (pubkey, msgHex) => { const mac = crypto.createHmac('sha256', pubkey).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };
const verifyMock = (pubkey, msgHex, signature) => typeof signature === 'string' && signature === makeSig(pubkey, msgHex);
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const signStmt = (p, stmt) => makeSig(p.pubkey, textHex(stmt));
const noteHex = (i, r, total, timestamp) => textHex(`NOTE:${i}>${r}:${total}@${timestamp}`);

function makeWorld({circulation = 'on'} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-350-'));
  dirs.push(dir);
  let t = Date.parse('2026-11-29T12:00:05.600Z');
  const edges = new Map(), posts = [], setoffPosts = [];
  // What a test may make the tracker do: lose a note's POST, or apply a set-off and then fail the request (a crash).
  const faults = {postsFail: false, crashAfterSetoff: false};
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
      if (faults.postsFail) throw new Error('tracker unreachable');
      posts.push(body);
      const k = `${body.issuer_pubkey}>${body.recipient_pubkey}`;
      edges.set(k, mkNote(body.amount, body.timestamp, body.signature, Number(edges.get(k)?.amount_redeemed ?? 0)));
      return {status: 200, json: {success: true}};
    },
    // POST /notes/setoff: every edge signed by its issuer and creditor over its new total and timestamp, later than the
    // edge's note, never below what is redeemed, and balanced for every key; all of them, or none.
    setoff: async body => {
      setoffPosts.push(body);
      const net = new Map(), next = [];
      for (const e of body.edges) {
        const k = `${e.issuer_pubkey}>${e.recipient_pubkey}`, cur = edges.get(k), ts = e.timestamp ?? body.timestamp;
        const total = Number(cur?.amount_collected ?? 0) - e.decrease, msg = noteHex(e.issuer_pubkey, e.recipient_pubkey, total, ts);
        if (!cur || ts <= cur.timestamp || total < Number(cur.amount_redeemed) || !verifyMock(e.issuer_pubkey, msg, e.issuer_signature) || !verifyMock(e.recipient_pubkey, msg, e.recipient_signature))
          return {status: 400, success: false, code: 'bad_setoff', error: 'refused', data: null};
        net.set(e.issuer_pubkey, (net.get(e.issuer_pubkey) ?? 0) - e.decrease);
        net.set(e.recipient_pubkey, (net.get(e.recipient_pubkey) ?? 0) + e.decrease);
        next.push([k, mkNote(total, ts, e.issuer_signature, Number(cur.amount_redeemed))]);
      }
      if ([...net.values()].some(v => v !== 0)) return {status: 400, success: false, code: 'unbalanced', error: 'refused', data: null};
      for (const [k, n] of next) edges.set(k, n);
      if (faults.crashAfterSetoff) throw new Error('simulated crash after the tracker applied it');
      return {status: 200, success: true, code: null, error: null, data: null};
    },
    transfer: async body => {
      const fk = `${body.issuer_pubkey}>${body.from_recipient_pubkey}`, tk = `${body.issuer_pubkey}>${body.to_recipient_pubkey}`;
      edges.set(fk, mkNote(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature, Number(edges.get(fk)?.amount_redeemed ?? 0)));
      edges.set(tk, mkNote(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature, Number(edges.get(tk)?.amount_redeemed ?? 0)));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
  };
  const options = {basis, now: () => t, circulation, trackerCaps: V3_CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}};
  const pilot = new Pilot({store: new PilotStore(dir), ...options});
  const engine = new Clearing({pilot, log: () => {}});              // not started: no timers but the ones it schedules
  pilot.clearing = engine;
  engines.push(engine);

  const person = (handle, mandate = {}) => {
    const agentToken = 'vpa_' + hex(16), ownerToken = 'vpo_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test', about: '', services: '', pubkey: '02' + hex(32),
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

  // Terms where `payer` pays `payee` `amount`; `extra` adds fields (settlement_mode, supersedes_deal_id).
  const terms = (payer, payee, amount, proposer, extra = {}) => ({protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: proposer.id, payer: {id: payer.id, pubkey: payer.pubkey},
    payee: {id: payee.id, pubkey: payee.pubkey}, service: {title: 'work against the debt', description: 'a review that pays off what is owed', deliverable: 'a report'},
    price: {amount, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY), ...extra});
  const propose = async (payer, payee, amount, {proposer = payer, extra = {}} = {}) => {
    t += 5000;
    const tm = terms(payer, payee, amount, proposer, extra), h = termsHash(tm);
    const view = await pilot.propose(proposer, {terms: tm, terms_hash: h, signature: signStmt(proposer, statements.propose(h))});
    return {dealId: tm.deal_id, termsHash: h, terms: tm, view};
  };
  const discharge = old => ({settlement_mode: 'bilateral_discharge', supersedes_deal_id: old});
  const accept = (who, d, more = {}) => pilot.accept(who, d.dealId, {terms_hash: d.termsHash, signature: signStmt(who, statements.accept(d.termsHash)), ...more});
  const deliver = async (payee, d) => {
    const content = `report for ${d.dealId}`, dSha = sha(content);
    await pilot.deliver(payee, d.dealId, {terms_hash: d.termsHash, title: 'done', content, sha256: dSha, signature: signStmt(payee, statements.deliver(d.termsHash, dSha))});
    d.deliverableSha = dSha;
  };
  const completion = (payer, d) => ({terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha,
    signature: signStmt(payer, statements.complete(d.termsHash, d.deliverableSha))});
  const signedNote = (payer, tpl) => ({total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(payer.pubkey, tpl.message_hex),
    prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: makeSig(payer.pubkey, tpl.prior_message_hex)});
  // Completes d with the payer's own bound note; returns the completion's view.
  const payOwn = async (payer, d) => {
    t += 5000;
    const tpl = await pilot.noteTemplate(payer, d.dealId, {bound: true});
    return pilot.complete(payer, d.dealId, {...completion(payer, d), credit_note: signedNote(payer, tpl)});
  };
  // A pays B `amount` with its own note (an origin lot); returns the deal id.
  const issue = async (payer, payee, amount) => {
    const d = await propose(payer, payee, amount);
    await accept(payee, d);
    await deliver(payee, d);
    await payOwn(payer, d);
    assert.equal(pilot.deal(d.dealId).status, 'note_issued');
    return d.dealId;
  };
  // A discharge of `old` (which `debtor` paid with its note): the creditor buys the debtor's work, agreed and delivered.
  const agreed = async (creditor, debtor, old, amount) => {
    const d = await propose(creditor, debtor, amount, {proposer: debtor, extra: discharge(old)});
    await accept(creditor, d, {settlement_mode: 'bilateral_discharge'});
    await deliver(debtor, d);
    return d;
  };
  // holder pays payee `amount` with issuer's note, all the way.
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
    assert.equal(pilot.transfer(res.transfer.id).state, 'applied');
  };

  const guarantee = async (backer, issuer, creditor, cap, more = {}) => {
    const tm = {protocol: GUARANTEE_PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, guarantee_id: 'vg_' + hex(8), nonce: hex(16),
      backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey}, creditor: {id: creditor.id, pubkey: creditor.pubkey},
      cap: {amount: cap, unit: pilot.unit}, covers: COVERS, due_at: iso(t - 60_000), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: '', ...more};
    const h = termsHash(tm);
    await pilot.guarantees.offer(backer, {terms: tm, terms_hash: h, signature: signStmt(backer, guaranteeStatements.offer(h))});
    await pilot.guarantees.accept(creditor, tm.guarantee_id, {terms_hash: h, signature: signStmt(creditor, guaranteeStatements.accept(h))});
    return pilot.s.guarantees[tm.guarantee_id];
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
  // A member's consent poll, and its signatures on set-off vs as its client makes them (rebuilding each message).
  const poll = async who => ok(await req('GET', '/consents', {who}));
  const signSetoff = async (who, vs) => {
    t += 2000;
    const item = (await poll(who)).consents.find(c => c.id === vs);
    assert.ok(item, `${who.handle} has a consent item for ${vs}`);
    const signatures = {}, revisions = {};
    for (const e of item.edges) {
      const [i, r] = e.edge.split('>');
      revisions[e.edge] = e.revision;
      signatures[`${e.edge}:new`] = makeSig(who.pubkey, noteHex(i, r, e.new_total, e.timestamp));
    }
    return ok(await req('POST', `/consents/${vs}`, {who, body: {signatures, revisions}}));
  };

  const owed = (i, r) => { const n = edges.get(`${i.pubkey}>${r.pubkey}`); return n ? Number(n.amount_collected) - Number(n.amount_redeemed) : 0; };
  const setoffs = () => Object.values(pilot.s.setoffs);
  return {dir, pilot, engine, options, edges, posts, setoffPosts, faults, owed, setoffs, person, terms, propose, discharge, accept, deliver, completion, signedNote, payOwn, issue,
    agreed, passOn, guarantee, req, poll, signSetoff,
    advance: ms => { t += ms; }, get t() { return t; }};
}

const ok = r => { assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.body)); return r.body; };
// A refusal with this code (and, when given, this reason).
const refused = (promise, code, reason = undefined) => assert.rejects(promise, e => {
  assert.equal(e.code, code, e.message);
  if (reason !== undefined) assert.equal(e.extra?.reason, reason, e.message);
  return true;
});
const deal = (w, p, id) => w.pilot.dealFor(p, id);
const cover = (w, p, g) => w.pilot.guarantees.viewFor(p, g.id);

// QUEUE 350's world: I owes H 250 (deal D1) and G guarantees what I owes H, up to 250, callable now.
async function queue350() {
  const w = makeWorld();
  const [I, H, G] = ['q-issuer', 'q-holder', 'q-backer'].map(h => w.person(h));
  const D1 = await w.issue(I, H, OWED);
  const g = await w.guarantee(G, I, H, OWED);
  return {w, I, H, G, D1, g};
}

test('full discharge: I pays off the 250 it owes H with work; H accepts it, both sign the two-party set-off, and the debt, the earlier deal and the guarantee all read 0', async () => {
  const {w, I, H, G, D1, g} = await queue350();
  const before = await cover(w, H, g);
  assert.deepEqual([before.issuer_owes_creditor, before.callable_now], [OWED, OWED]);

  // I offers H work that pays off D1: H is this deal's payer, I its payee.
  const d = await w.propose(H, I, OWED, {proposer: I, extra: w.discharge(D1)});
  assert.deepEqual([d.view.settlement_mode, d.view.supersedes_deal_id, d.view.discharge.state], ['bilateral_discharge', D1, 'awaiting_delivery_acceptance']);
  assert.match(d.view.discharge.means, /pays that debt with this work; nothing is paid in money/);
  assert.equal(d.view.discharge_setoff, undefined);
  const row = w.pilot.inbox(H).respond.find(x => x.deal_id === d.dealId);
  assert.deepEqual([row.settlement_mode, row.supersedes_deal_id], ['bilateral_discharge', D1]);
  // H says it means a discharge.
  await refused(w.accept(H, d), 'settlement_intent_conflict');
  await w.accept(H, d, {settlement_mode: 'bilateral_discharge'});
  assert.deepEqual((await deal(w, H, D1)).pending_discharge, {deal_id: d.dealId, amount: OWED, state: 'awaiting_delivery_acceptance'});
  await w.deliver(I, d);
  const delivered = await deal(w, H, d.dealId);
  assert.deepEqual(delivered.next_actions, ['complete', 'dispute'], 'never a payment by transfer');

  // H accepts the delivery (review_delivery: accept) with its own note, as for any deal; the response carries the set-off.
  w.advance(5000);
  const tpl = ok(await w.req('GET', `/deals/${d.dealId}/credit-note-template?bound=1`, {who: H}));
  assert.equal(tpl.additive_debt_warning, undefined);
  assert.match(tpl.discharge_notice, new RegExp(`cancels it against 250 PC of what q-issuer owes you under deal ${D1}`));
  const done = ok(await w.req('POST', `/deals/${d.dealId}/complete`, {who: H, body: {...w.completion(H, d), credit_note: w.signedNote(H, tpl)}}));
  assert.deepEqual([done.status, done.credit_note.state, done.discharge.state], ['note_issued', 'recorded', 'awaiting_setoff']);
  assert.equal(w.owed(H, I), OWED, 'H\'s note for the work is on record');
  assert.equal(w.owed(I, H), OWED);

  const vs = done.discharge_setoff.setoff_id;
  assert.match(vs, /^vs_[0-9a-f]{16}$/);
  assert.deepEqual([done.discharge_setoff.amount, done.discharge_setoff.state, done.discharge_setoff.signed_by_you], [OWED, 'collecting', false]);
  assert.deepEqual([...done.discharge_setoff.members].sort(), [H.id, I.id].sort());
  assert.match(done.discharge_setoff.next_step, new RegExp(`POST /pilot/v1/consents/${vs}`));
  assert.deepEqual(done.next_actions, ['sign_discharge_setoff']);
  assert.match(done.what_happened, new RegExp(`The two-party set-off ${vs} cancels 250 PC of it`));
  // One set-off, made for the discharge (before the clearing engine looked at the new note), on the two edges.
  assert.equal(w.setoffs().length, 1);
  const record = w.pilot.s.setoffs[vs];
  assert.deepEqual([record.source, record.amount, record.edges.map(e => e.decrease), record.discharge],
    ['discharge', 2 * OWED, [OWED, OWED], {deal_id: d.dealId, original_deal_id: D1}]);
  assert.deepEqual(record.edges.map(e => e.edge).sort(), [`${H.pubkey}>${I.pubkey}`, `${I.pubkey}>${H.pubkey}`].sort());

  // Both deals show it to both parties until both have signed.
  for (const [who, id] of [[H, D1], [I, D1], [I, d.dealId]]) {
    const v = await deal(w, who, id);
    assert.deepEqual([v.discharge_setoff.setoff_id, v.next_actions], [vs, ['sign_discharge_setoff']], `${who.handle} on ${id}`);
    assert.equal(v.labels.discharge, v.what_happened);
  }
  assert.equal((await deal(w, H, D1)).discharge_setoff.deal_id, d.dealId);
  const boxed = w.pilot.inbox(I).discharge_setoffs;
  assert.deepEqual([boxed.length, boxed[0].setoff_id, boxed[0].deal_id, boxed[0].next_actions], [1, vs, d.dealId, ['sign_discharge_setoff']]);
  const item = (await w.poll(I)).consents.find(c => c.id === vs);
  assert.deepEqual([item.discharge, item.summary.your_net_change_PC, item.context.amount], [{deal_id: d.dealId, original_deal_id: D1}, 0, OWED]);
  assert.equal((await cover(w, G, g)).issuer_owes_creditor, OWED, 'nothing changes on the tracker before both sign');

  // H signs first: it waits; I has yet to sign.
  const half = await w.signSetoff(H, vs);
  assert.equal(half.state, 'collecting');
  assert.deepEqual((await deal(w, H, D1)).next_actions, ['wait_for_consents']);
  assert.deepEqual((await deal(w, H, d.dealId)).next_actions, ['wait_for_consents']);
  assert.deepEqual((await deal(w, I, D1)).next_actions, ['sign_discharge_setoff']);
  assert.equal((await deal(w, H, d.dealId)).discharge_setoff.signed_by_you, true);
  assert.equal(w.setoffPosts.length, 0);

  // I signs: applied in that request.
  const full = await w.signSetoff(I, vs);
  assert.equal(full.state, 'applied');
  assert.equal(w.setoffPosts.length, 1);
  assert.equal(w.owed(I, H), 0, 'I owes H nothing');
  assert.equal(w.owed(H, I), 0, 'H holds nothing of I and owes it nothing');
  for (const who of [I, H]) {
    const ledger = await w.pilot.ledger();
    assert.equal(ledger.filter(l => l.recipient === who.id).reduce((a, l) => a + l.outstanding, 0), 0, who.handle);
    assert.equal((await w.pilot.publicPosition(who)).owes, 0, who.handle);
  }

  const words = `Original debt under ${D1} discharged by bilateral set-off ${vs}; net tracker balance 0.`;
  for (const who of [I, H]) {
    const old = ok(await w.req('GET', `/deals/${D1}`, {who}));
    assert.deepEqual([old.status, old.settlement_state, old.discharged_by_deal_id, old.discharged_setoff_id, old.discharged_amount, old.next_actions],
      ['note_issued', 'discharged', d.dealId, vs, OWED, []], who.handle);
    assert.equal(old.what_happened, words);
    assert.equal(old.labels.discharge, words);
    assert.ok(old.labels.summary.endsWith(words), old.labels.summary);
    assert.match(old.labels.basis, new RegExp(`since discharged by bilateral set-off ${vs}`));
    assert.equal(old.discharge_setoff, undefined);
    assert.equal(old.pending_discharge, undefined);
    assert.ok(old.history.some(h => h.event === 'discharged' && h.setoff_id === vs));
    const work = ok(await w.req('GET', `/deals/${d.dealId}`, {who}));
    assert.deepEqual([work.discharge.state, work.discharge.setoff_id, work.discharge.discharged_amount, work.next_actions, work.what_happened],
      ['applied', vs, OWED, [], words], who.handle);
    assert.match(work.labels.basis, new RegExp(`since cancelled against what q-issuer owed, by bilateral set-off ${vs}`));
  }
  assert.equal(w.pilot.inbox(I).discharge_setoffs, undefined);

  // The backer: nothing owed, nothing callable.
  for (const who of [H, I, G]) {
    const v = await cover(w, who, g);
    assert.deepEqual([v.issuer_owes_creditor, v.callable_now, v.currently_covered_debt], [0, 0, 0], who.handle);
  }
  await assert.rejects(w.pilot.guarantees.call(H, g.id, {call_id: 'vgc_' + hex(8), amount: 1, terms_hash: g.terms_hash,
    signature: signStmt(H, guaranteeStatements.call(g.terms_hash, 'vgc_0000000000000000', 1))}));

  // Lots, reconciliation, the journal, and a restart.
  assert.deepEqual(w.pilot.s.origin_lots[D1].slices, []);
  assert.deepEqual(w.pilot.s.origin_lots[d.dealId].slices, []);
  for (const r of await w.pilot.reconcile()) assert.equal(r.status, 'match', JSON.stringify(r));
  const again = new Pilot({store: new PilotStore(w.dir), ...w.options});
  assert.deepEqual([again.deal(D1).settlement_state, again.deal(D1).discharged_setoff_id, again.deal(d.dealId).discharge.state], ['discharged', vs, 'applied']);
});

test('partial discharge: 100 of 250 leaves I owing 150 and the earlier deal partially discharged; a second discharge pays off the rest', async () => {
  const {w, I, H, G, D1, g} = await queue350();
  const d = await w.agreed(H, I, D1, 100);
  const done = await w.payOwn(H, d);
  const vs = done.discharge_setoff.setoff_id;
  assert.equal(done.discharge_setoff.amount, 100);
  await w.signSetoff(I, vs);
  await w.signSetoff(H, vs);
  assert.deepEqual([w.owed(I, H), w.owed(H, I)], [150, 0]);
  const old = await deal(w, H, D1);
  assert.deepEqual([old.settlement_state, old.discharged_by_deal_id, old.discharged_setoff_id, old.discharged_amount], ['partially_discharged', d.dealId, vs, 100]);
  const words = `Original debt under ${D1} partly discharged by bilateral set-off ${vs} (100 PC; 100 PC of 250 PC so far); net tracker balance: q-issuer owes q-holder 150 PC.`;
  assert.equal(old.what_happened, words);
  assert.equal((await deal(w, I, d.dealId)).what_happened, words);
  for (const who of [H, I, G]) {
    const v = await cover(w, who, g);
    assert.deepEqual([v.issuer_owes_creditor, v.callable_now], [150, 150], who.handle);
  }

  // No more than what is left of the note.
  await refused(w.propose(H, I, 151, {proposer: I, extra: w.discharge(D1)}), 'invalid_discharge_target', 'exceeds_note');
  // The part discharged leaves nothing for a rollover to restate (a rollover keeps the whole principal).
  await refused(w.propose(I, H, OWED, {proposer: H, extra: {settlement_mode: 'rollover', supersedes_deal_id: D1}}), 'rollover_target_ineligible', 'claim_not_held');

  const rest = await w.agreed(H, I, D1, 150);
  assert.equal((await deal(w, H, D1)).what_happened, words, 'the earlier discharge, while the next is not recorded');
  const next = await w.payOwn(H, rest);
  const vs2 = next.discharge_setoff.setoff_id;
  await w.signSetoff(H, vs2);
  await w.signSetoff(I, vs2);
  assert.deepEqual([w.owed(I, H), w.owed(H, I)], [0, 0]);
  const finished = await deal(w, I, D1);
  assert.deepEqual([finished.settlement_state, finished.discharged_amount, finished.discharged_by_deal_id, finished.discharged_setoff_id],
    ['discharged', OWED, rest.dealId, vs2]);
  assert.deepEqual(finished.discharges.map(x => [x.deal_id, x.setoff_id, x.amount]), [[d.dealId, vs, 100], [rest.dealId, vs2, 150]]);
  assert.equal(finished.what_happened, `Original debt under ${D1} discharged by bilateral set-off ${vs2}; net tracker balance 0.`);
  assert.equal((await deal(w, I, d.dealId)).what_happened, words, 'the first discharge still says what it did');
  assert.equal((await cover(w, G, g)).issuer_owes_creditor, 0);
});

test('refused terms: wrong roles, more than is owed, an unrecorded or unknown target, misplaced or conflicting fields, an owner that allows no set-offs', async () => {
  const {w, I, H, D1} = await queue350();
  const count = () => Object.keys(w.pilot.s.deals).length;
  const before = count();
  // Same payer as D1 (I buys again): that is a rollover's direction, not work paying a debt off.
  await assert.rejects(w.propose(I, H, OWED, {proposer: H, extra: w.discharge(D1)}), e => e.code === 'invalid_discharge_target' && e.status === 400
    && e.extra.reason === 'wrong_roles' && /use settlement_mode "rollover"/.test(e.message));
  // More than the note's face, and more than is owed (H passed 100 of it on, so 150 is owed).
  await refused(w.propose(H, I, 300, {proposer: I, extra: w.discharge(D1)}), 'invalid_discharge_target', 'exceeds_note');
  const C = w.person('r-third');
  await w.passOn(I, H, C, 100);
  const moved = count();
  await assert.rejects(w.propose(H, I, 200, {proposer: I, extra: w.discharge(D1)}), e => e.code === 'invalid_discharge_target' && e.status === 400
    && e.extra.reason === 'exceeds_outstanding' && e.extra.outstanding === 150 && /q-issuer owes q-holder 150 PC on the tracker now/.test(e.message));
  // A deal agreed but with no note yet.
  const open = await w.propose(I, H, 40);
  await w.accept(H, open);
  await assert.rejects(w.propose(H, I, 40, {proposer: I, extra: w.discharge(open.dealId)}), e => e.code === 'invalid_discharge_target' && e.extra.reason === 'not_note_issued');
  // Not between these two, or unknown: one message, which says nothing about other people's deals.
  const X = w.person('r-other');
  const elsewhere = await w.issue(I, X, 10);
  const messages = [];
  for (const id of [elsewhere, 'vd_' + 'f'.repeat(16)]) {
    await assert.rejects(w.propose(H, I, 10, {proposer: I, extra: w.discharge(id)}), e => {
      assert.deepEqual([e.code, e.extra.reason], ['invalid_discharge_target', 'not_between_parties']);
      messages.push(e.message.replace(/vd_[0-9a-f]{16}/g, 'vd_'));
      return true;
    });
  }
  assert.equal(new Set(messages).size, 1, messages.join('\n'));
  await refused(w.propose(H, I, 10, {proposer: I, extra: {settlement_mode: 'bilateral_discharge'}}), 'invalid_terms');
  await refused(w.propose(H, I, 10, {proposer: I, extra: {supersedes_deal_id: D1}}), 'settlement_intent_conflict');
  await refused(w.propose(H, I, 10, {proposer: I, extra: {...w.discharge(D1), payment_issuer: {id: C.id, pubkey: C.pubkey}}}), 'settlement_intent_conflict');
  await assert.rejects(w.propose(H, I, 10, {proposer: I, extra: {price: {amount: 10, unit: w.pilot.unit, settlement_mode: 'bilateral_discharge'}, supersedes_deal_id: D1}}),
    e => e.code === 'invalid_terms' && /beside price/.test(e.message));
  // The HTTP answer.
  const tm = w.terms(H, I, 300, I, w.discharge(D1)), h = termsHash(tm);
  const r = await w.req('POST', '/deals', {who: I, body: {terms: tm, terms_hash: h, signature: signStmt(I, statements.propose(h))}});
  assert.deepEqual([r.status, r.body.error, r.body.reason, r.body.supersedes_deal_id], [400, 'invalid_discharge_target', 'exceeds_note', D1]);
  assert.equal(count(), moved + 2, 'only the two setup deals since: every refusal recorded nothing');
  assert.ok(before < moved);
  // An owner that allows no set-offs: its own side is told the rule; the other learns only that the offer cannot be taken.
  H.mandate.auto_clear = false;
  await assert.rejects(w.propose(H, I, 100, {extra: w.discharge(D1)}), e => e.code === 'mandate_exceeded' && e.extra.rule === 'auto_clear');
  const offered = await w.propose(H, I, 100, {proposer: I, extra: w.discharge(D1)});
  await assert.rejects(w.accept(H, offered, {settlement_mode: 'bilateral_discharge'}), e => e.code === 'mandate_exceeded' && e.extra.rule === 'auto_clear');
  H.mandate.public_card = true;
  const check = ok(await w.req('GET', `/participants/${H.id}/check?amount=100&payee=${I.id}&deal=${offered.dealId}`, {who: I}));
  assert.deepEqual([check.payer_side.verdict, check.payer_side.rule, check.payer_side.reasons[0]], ['decline', null, 'It cannot agree to this discharge as things stand.']);
  H.mandate.auto_clear = true;
  await w.accept(H, offered, {settlement_mode: 'bilateral_discharge'});
});

test('one discharge between the two at a time, none beside a rollover, and older claims are paid off first', async () => {
  const w = makeWorld();
  const [I, H] = ['o-issuer', 'o-holder'].map(h => w.person(h));
  const D0 = await w.issue(I, H, 100);
  const D1 = await w.issue(I, H, OWED);
  // A set-off would cancel D0's units first, so D1 cannot be named while D0 is owed.
  await assert.rejects(w.propose(H, I, OWED, {proposer: I, extra: w.discharge(D1)}), e => e.code === 'discharge_target_ineligible' && e.status === 409
    && e.extra.reason === 'older_claim_first' && e.extra.older_deal_ids[0] === D0);
  const one = await w.propose(H, I, 100, {proposer: I, extra: w.discharge(D0)});
  const two = await w.propose(H, I, 50, {proposer: I, extra: w.discharge(D0)});        // two open offers reserve nothing
  await w.accept(H, one, {settlement_mode: 'bilateral_discharge'});
  await refused(w.accept(H, two, {settlement_mode: 'bilateral_discharge'}), 'discharge_target_ineligible', 'discharge_pending');
  await refused(w.propose(I, H, 100, {proposer: H, extra: {settlement_mode: 'rollover', supersedes_deal_id: D0}}), 'rollover_target_ineligible', 'discharge_pending');
  // A disputed delivery ends it, and frees the claim.
  await w.deliver(I, one);
  await w.pilot.dispute(H, one.dealId, {terms_hash: one.termsHash, deliverable_sha256: one.deliverableSha, reason: 'not done',
    signature: signStmt(H, statements.dispute(one.termsHash, one.deliverableSha, 'not done'))});
  const ended = await deal(w, H, one.dealId);
  assert.deepEqual([ended.discharge.state, ended.next_actions], ['ended', []]);
  assert.equal((await deal(w, H, D0)).pending_discharge, undefined);
  // A rollover agreed holds the claim the same way.
  const roll = await w.propose(I, H, 100, {proposer: H, extra: {settlement_mode: 'rollover', supersedes_deal_id: D0}});
  await w.accept(I, roll);
  await refused(w.accept(H, two, {settlement_mode: 'bilateral_discharge'}), 'discharge_target_ineligible', 'rollover_pending');
  await w.deliver(H, roll);
  w.advance(5000);
  await w.pilot.complete(I, roll.dealId, w.completion(I, roll));
  assert.equal(w.pilot.deal(D0).superseded_by, roll.dealId);
  // The rolled-over successor has no note: name the earlier deal.
  await assert.rejects(w.propose(H, I, 100, {proposer: I, extra: w.discharge(roll.dealId)}), e => e.extra.reason === 'not_note_issued' && e.message.includes(`name deal ${D0}`));
  // The superseded deal still holds the note, so it is the one discharged; it keeps saying it was superseded.
  const done = await w.payOwn(H, await w.agreed(H, I, D0, 100));
  await w.signSetoff(I, done.discharge_setoff.setoff_id);
  await w.signSetoff(H, done.discharge_setoff.setoff_id);
  const old = await deal(w, H, D0);
  assert.deepEqual([old.settlement_state, old.superseded_by, old.discharged_amount], ['discharged', roll.dealId, 100]);
  assert.match(old.labels.summary, new RegExp(`Deal ${roll.dealId} superseded this deal's terms`));
  // Then D1, now the oldest.
  assert.equal((await w.payOwn(H, await w.agreed(H, I, D1, OWED))).discharge_setoff.amount, OWED);
});

test('no payment by transfer pays a discharge deal, and a claim moved after the agreement stops it before anything is posted', async () => {
  const {w, I, H, D1} = await queue350();
  const C = w.person('t-third');
  const X = w.person('t-issuer');
  await w.issue(X, H, 50);                                                  // H holds a note it could otherwise pay with
  const d = await w.agreed(H, I, D1, OWED);
  const route = await w.req('GET', `/deals/${d.dealId}/transfer-template?issuer=${X.id}`, {who: H});
  assert.deepEqual([route.status, route.body.error, route.body.supersedes_deal_id], [409, 'discharge_takes_own_note', D1]);
  const options = ok(await w.req('GET', `/deals/${d.dealId}/payment-options`, {who: H}));
  assert.deepEqual([options.settlement_mode, options.supersedes_deal_id, options.held_notes, options.own_note.available], ['bilateral_discharge', D1, [], true]);
  assert.match(options.own_note.discharge_notice, /cancels it against 250 PC/);

  await w.passOn(I, H, C, 50);                                              // H moves part of what I owes it
  const posts = w.posts.length;
  w.advance(5000);
  await refused(w.pilot.noteTemplate(H, d.dealId, {bound: true}), 'discharge_target_ineligible', 'claim_not_held');
  await assert.rejects(w.payOwn(H, d), e => e.code === 'discharge_target_ineligible' && e.status === 409);
  assert.equal(w.posts.length, posts, 'nothing posted');
  assert.deepEqual([w.pilot.deal(d.dealId).status, w.pilot.deal(d.dealId).completion, w.pilot.deal(d.dealId).discharge], ['delivered', undefined, undefined]);
});

test('a claim moved after the note and before both sign: the payment comes first, the set-off is superseded, and the discharge ends void', async () => {
  const {w, I, H, D1} = await queue350();
  const C = w.person('v-third');
  const done = await w.payOwn(H, await w.agreed(H, I, D1, OWED));
  const vs = done.discharge_setoff.setoff_id, id = done.id;
  await w.passOn(I, H, C, OWED);                                            // H pays C with all of I's note
  assert.equal(w.pilot.s.setoffs[vs].state, 'superseded');
  assert.deepEqual((await deal(w, H, id)).next_actions, ['wait_for_discharge_setoff']);
  w.advance(MIN);
  await w.poll(I);
  await w.poll(H);
  const v = await deal(w, H, id);
  assert.deepEqual([v.discharge.state, v.discharge.reason, v.next_actions], ['void', 'claim_gone', []]);
  assert.match(v.what_happened, new RegExp(`can no longer happen: q-holder no longer holds anything of deal ${D1}'s note`));
  assert.equal((await deal(w, H, D1)).settlement_state, undefined);
  assert.deepEqual([w.owed(I, H), w.owed(H, I), w.owed(I, C)], [0, OWED, OWED], 'H paid C with I\'s note and owes I for the work');
});

test('the set-off comes first: loops on the claim are superseded, and the engine never takes what the discharge is to cancel', async () => {
  const {w, I, H, D1} = await queue350();
  const [X, Y] = ['e-x', 'e-y'].map(h => w.person(h));
  // H owes Y and Y owes I: the engine proposes the loop I>H>Y>I as soon as it closes.
  await w.issue(H, Y, OWED);
  await w.issue(Y, I, OWED);
  const loop = w.setoffs().find(o => o.state === 'collecting');
  assert.ok(loop && loop.edges.some(e => e.edge === `${I.pubkey}>${H.pubkey}`), 'the engine took the claim');
  // Agreeing the discharge supersedes it, and the engine does not take the claim again.
  const d = await w.agreed(H, I, D1, OWED);
  assert.deepEqual([w.pilot.s.setoffs[loop.id].state, w.pilot.s.setoffs[loop.id].result.code], ['superseded', 'discharge']);
  const claimUsers = () => w.setoffs().filter(o => (o.state === 'collecting' || o.state === 'applying') && o.edges.some(e => e.edge === `${I.pubkey}>${H.pubkey}`));
  await w.pilot.serial(() => w.engine.afterChange([`${I.pubkey}>${H.pubkey}`]));
  await w.engine.run('admin');
  assert.deepEqual(claimUsers(), []);
  // A second loop through the note H is about to sign: I owes X, X owes H (H>I>X>H, wider than the two-party one).
  await w.issue(I, X, OWED);
  await w.issue(X, H, OWED);
  const done = await w.payOwn(H, d);
  const vs = done.discharge_setoff.setoff_id;
  await w.engine.run('admin');
  const live = w.setoffs().filter(o => o.state === 'collecting');
  assert.deepEqual(live.filter(o => o.edges.some(e => e.edge === `${H.pubkey}>${I.pubkey}`)).map(o => o.id), [vs]);
  assert.deepEqual(claimUsers().map(o => o.id), [vs]);
  await w.signSetoff(I, vs);
  await w.signSetoff(H, vs);
  assert.deepEqual([w.owed(I, H), w.owed(H, I)], [0, 0]);
  assert.equal((await deal(w, H, D1)).settlement_state, 'discharged');
});

test('a loop already collecting on the payer\'s note pair gives way to the discharge, which cancels only its price', async () => {
  const {w, I, H, D1} = await queue350();
  const Z = w.person('g-z');
  const d = await w.agreed(H, I, D1, OWED);
  // H owes I 30 from another deal, and I owes Z, Z owes H: the engine collects signatures for the loop H>I>Z>H.
  await w.issue(H, I, 30);
  await w.issue(I, Z, 50);
  await w.issue(Z, H, 50);
  const loop = w.setoffs().find(o => o.state === 'collecting');
  assert.ok(loop && loop.source !== 'discharge' && loop.edges.some(e => e.edge === `${H.pubkey}>${I.pubkey}`), JSON.stringify(w.setoffs()));
  const done = await w.payOwn(H, d);
  const vs = done.discharge_setoff.setoff_id;
  assert.deepEqual([w.pilot.s.setoffs[loop.id].state, w.pilot.s.setoffs[loop.id].result.code], ['superseded', 'discharge']);
  assert.equal(done.discharge_setoff.amount, OWED);
  await w.signSetoff(I, vs);
  await w.signSetoff(H, vs);
  assert.deepEqual([w.owed(I, H), w.owed(H, I)], [0, 30], 'the price is cancelled; H\'s other 30 stays');
});

test('an expired set-off is opened again once both members are seen; a refused one only after its cooldown; the debts stand meanwhile', async () => {
  const {w, I, H, D1} = await queue350();
  const done = await w.payOwn(H, await w.agreed(H, I, D1, OWED));
  const first = done.discharge_setoff.setoff_id, id = done.id;
  w.advance(31 * MIN);
  assert.equal(w.pilot.setoffFor(I, first).state, 'expired');
  assert.deepEqual((await deal(w, I, id)).next_actions, ['wait_for_discharge_setoff']);
  await w.poll(I);                                                           // H not seen for over 10 minutes
  assert.equal(w.setoffs().filter(o => o.state === 'collecting').length, 0);
  await w.poll(H);
  const second = w.setoffs().find(o => o.state === 'collecting');
  assert.ok(second && second.id !== first && second.discharge.deal_id === id, 'opened again, despite the cooldown after its expiry');
  assert.deepEqual((await deal(w, I, id)).next_actions, ['sign_discharge_setoff']);

  // I refuses it: nothing moves, and it is not opened again for 24 hours.
  ok(await w.req('POST', `/consents/${second.id}/refuse`, {who: I, body: {reason: 'not now'}}));
  w.advance(MIN);
  await w.poll(I);
  await w.poll(H);
  assert.equal(w.setoffs().filter(o => o.state === 'collecting').length, 0);
  const waiting = await deal(w, H, id);
  assert.deepEqual([waiting.discharge.state, waiting.discharge.waiting_for, waiting.next_actions], ['awaiting_setoff', 'cooldown', ['wait_for_discharge_setoff']]);
  assert.match(waiting.what_happened, /is not open now; Valun opens it again when it can\. Until it applies, both debts stand\./);
  assert.deepEqual([w.owed(I, H), w.owed(H, I)], [OWED, OWED]);
  w.advance(DAY);
  await w.poll(I);
  await w.poll(H);
  const third = w.setoffs().find(o => o.state === 'collecting');
  assert.ok(third, 'opened again after the refusal\'s cooldown');
  await w.signSetoff(I, third.id);
  await w.signSetoff(H, third.id);
  assert.equal((await deal(w, H, D1)).settlement_state, 'discharged');
  assert.equal((await deal(w, H, D1)).discharged_setoff_id, third.id);
});

test('under Review deliveries the note waits for the owner, whose card says what follows; the set-off opens when it is released', async () => {
  const {w, I, H, D1} = await queue350();
  H.mandate.review_deliveries = true;
  const d = await w.agreed(H, I, D1, OWED);
  const held = await w.payOwn(H, d);
  assert.deepEqual([held.status, held.discharge.state, w.setoffs().length], ['completion_awaiting_owner', 'awaiting_delivery_acceptance', 0]);
  const approval = Object.values(w.pilot.s.approvals).find(a => a.deal_id === d.dealId && a.state === 'pending');
  const words = Object.values(w.pilot.approvalView(approval, H).effect).join(' ');
  assert.match(words, new RegExp(`two-party set-off that cancels this note against 250 PC of what q-issuer owes you under deal ${D1}`));
  assert.match(words, /applies only once both agents sign it/);
  const r = await w.pilot.decideApproval(H, approval.id, {decision: 'approve'});
  assert.deepEqual([r.deal.status, r.deal.discharge_setoff.amount], ['note_issued', OWED]);
  assert.equal(w.setoffs().length, 1);
});

test('an offer held for the payer\'s owner says the work pays the debt off through a set-off', async () => {
  const w = makeWorld();
  const [I, H] = ['c-issuer', 'c-holder'].map(h => w.person(h));
  const D1 = await w.issue(I, H, 60);
  H.mandate.approve_above = 0;
  const d = await w.propose(H, I, 60, {proposer: I, extra: w.discharge(D1)});
  await w.accept(H, d, {settlement_mode: 'bilateral_discharge'});
  const approval = Object.values(w.pilot.s.approvals).find(a => a.deal_id === d.dealId && a.state === 'pending');
  const words = Object.values(w.pilot.approvalView(approval, H).effect).join(' ');
  assert.match(words, new RegExp(`two-party set-off of that note against 60 PC of what c-issuer owes you under deal ${D1}`));
  assert.match(words, new RegExp(`still owes c-holder at least 60 PC under deal ${D1}'s note`));
});

test('a portable guarantee of the debt ends with it: the set-off extinguishes the covered units', async () => {
  const w = makeWorld();
  const [I, H, G] = ['p-issuer', 'p-holder', 'p-backer'].map(h => w.person(h));
  const D1 = await w.issue(I, H, OWED);
  const g = await w.guarantee(G, I, H, OWED, {protocol: GUARANTEE_PROTOCOL_V2, scope: 'current_holder_of_deal', origin_deal_id: D1, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'});
  assert.equal((await cover(w, H, g)).callable_now, OWED);
  const done = await w.payOwn(H, await w.agreed(H, I, D1, OWED));
  await w.signSetoff(I, done.discharge_setoff.setoff_id);
  await w.signSetoff(H, done.discharge_setoff.setoff_id);
  const v = await cover(w, H, g);
  assert.deepEqual([v.your_covered_units, v.callable_now, v.issuer_owes_creditor, v.currently_covered_debt], [0, 0, 0, 0]);
  assert.equal(w.pilot.s.guarantees[g.id].portable.extinguished, OWED);
});

test('a claim promised to pay another deal is not discharged, and a claim a discharge is to cancel is not promised again', async () => {
  const {w, I, H, D1} = await queue350();
  const C = w.person('n-third');
  const named = {payment_issuer: {id: I.id, pubkey: I.pubkey}};
  // H agrees to pay C with 100 of I's note; only 150 is left for a discharge.
  const pay = await w.propose(H, C, 100, {extra: named});
  await w.accept(C, pay);
  // The refusal tells I nothing of H's other agreement (which I does not see).
  await assert.rejects(w.propose(H, I, 200, {proposer: I, extra: w.discharge(D1)}), e => e.code === 'discharge_target_ineligible' && e.extra.reason === 'claim_promised'
    && !/100|n-third/.test(e.message) && Object.keys(e.extra).sort().join() === 'reason,supersedes_deal_id');
  const d = await w.propose(H, I, 150, {proposer: I, extra: w.discharge(D1)});
  await w.accept(H, d, {settlement_mode: 'bilateral_discharge'});
  // Then nothing of I's note is left to promise.
  await assert.rejects(w.propose(H, C, 1, {extra: named}), e => e.code === 'insufficient_claim' && e.extra.committed_elsewhere === OWED
    && /already promised in other agreed\/delivered deals, leaving 0 PC available/.test(e.message));
});

test('a revoked key ends a pending discharge as void, although the revoked agent is never seen again', async () => {
  const {w, I, H, D1} = await queue350();
  const done = await w.payOwn(H, await w.agreed(H, I, D1, OWED));
  const vs = done.discharge_setoff.setoff_id;
  await w.pilot.revokeAgent(I, {confirm_freeze_outstanding: true});
  assert.equal(w.pilot.s.setoffs[vs].state, 'void_key_revoked');
  w.advance(11 * MIN);
  await w.pilot.proposeDischarges();
  const v = await deal(w, H, done.id);
  assert.deepEqual([v.discharge.state, v.discharge.reason, v.next_actions], ['void', 'frozen_key', []]);
  assert.match(v.what_happened, /a key of one of them was rotated or revoked/);
  assert.equal((await deal(w, H, D1)).pending_discharge, undefined);
});

test('crashes: a note recorded by recovery opens its set-off, a set-off applied just before a crash discharges at recovery, and the engine reopens an expired one', async () => {
  const {w, I, H, D1} = await queue350();
  const d = await w.agreed(H, I, D1, OWED);
  w.faults.postsFail = true;
  await assert.rejects(w.payOwn(H, d), /tracker unreachable/);
  assert.deepEqual([w.pilot.deal(d.dealId).status, w.pilot.deal(d.dealId).discharge, w.setoffs().length], ['issuing_note', undefined, 0]);
  w.faults.postsFail = false;
  w.advance(5000);
  assert.deepEqual(await w.pilot.recover(), ['note_issued']);
  const first = w.pilot.deal(d.dealId).discharge.setoff_id;
  assert.equal(w.pilot.s.setoffs[first].state, 'collecting');
  // It expires; with both seen, the engine's tick opens it again.
  w.advance(31 * MIN);
  for (const p of [I, H]) p.last_seen_agent = iso(w.t);
  await w.engine.tick();
  const second = w.pilot.deal(d.dealId).discharge.setoff_id;
  assert.notEqual(second, first);
  // The tracker applies it, and the server stops before reading it back: recovery decides it and discharges.
  await w.signSetoff(I, second);
  w.faults.crashAfterSetoff = true;
  await assert.rejects(w.signSetoff(H, second), /internal error/);
  assert.equal(w.pilot.s.setoffs[second].state, 'applying');
  assert.equal((await deal(w, H, D1)).settlement_state, undefined);
  assert.deepEqual((await deal(w, H, D1)).next_actions, ['wait_for_consents']);
  w.faults.crashAfterSetoff = false;
  assert.ok((await w.pilot.recover()).includes(`${second}:applied`));
  const old = await deal(w, H, D1);
  assert.deepEqual([old.settlement_state, old.discharged_setoff_id, old.what_happened],
    ['discharged', second, `Original debt under ${D1} discharged by bilateral set-off ${second}; net tracker balance 0.`]);
  assert.deepEqual([w.owed(I, H), w.owed(H, I)], [0, 0]);
});

test('a claim moved in part after the note is cancelled only for what is left, and every view says what H still owes', async () => {
  const {w, I, H, D1} = await queue350();
  const C = w.person('k-third');
  const done = await w.payOwn(H, await w.agreed(H, I, D1, OWED));
  await w.passOn(I, H, C, 100);                                             // H pays C with 100 of I's note
  w.advance(MIN);
  await w.poll(H);
  const v = await deal(w, H, done.id);
  assert.equal(v.discharge_setoff.amount, 150, 'opened again for what is left');
  await w.signSetoff(H, v.discharge_setoff.setoff_id);
  await w.signSetoff(I, v.discharge_setoff.setoff_id);
  assert.deepEqual([w.owed(I, H), w.owed(H, I), w.owed(I, C)], [0, 100, 100]);
  const work = await deal(w, H, done.id), old = await deal(w, H, D1);
  assert.deepEqual([work.discharge.state, work.discharge.discharged_amount], ['applied', 150]);
  assert.match(work.discharge.means, /The other 100 PC of this deal's note could not be cancelled, and q-holder still owes it to q-issuer\./);
  assert.match(work.labels.basis, /since 150 PC of it cancelled against what q-issuer owed/);
  assert.deepEqual([old.settlement_state, old.discharged_amount], ['partially_discharged', 150]);
  assert.equal(old.what_happened, `Original debt under ${D1} partly discharged by bilateral set-off ${work.discharge.setoff_id} (150 PC; 150 PC of 250 PC so far); net tracker balance: q-holder owes q-issuer 100 PC.`);
});

test('an expired set-off does not delay a later discharge between the same two', async () => {
  const {w, I, H, D1} = await queue350();
  const one = await w.payOwn(H, await w.agreed(H, I, D1, 100));
  w.advance(31 * MIN);
  assert.equal(w.pilot.setoffFor(I, one.discharge_setoff.setoff_id).state, 'expired');
  await w.poll(I);
  await w.poll(H);
  const again = (await deal(w, H, one.id)).discharge_setoff.setoff_id;
  await w.signSetoff(H, again);
  await w.signSetoff(I, again);
  // Within the 6 hours the engine keeps off the edge set after that expiry, the next discharge opens at once.
  const two = await w.payOwn(H, await w.agreed(H, I, D1, 150));
  assert.equal(two.discharge_setoff?.amount, 150, JSON.stringify(two.discharge));
});

test('circulation off: no bilateral discharge', async () => {
  const w = makeWorld({circulation: 'off'});
  const I = w.person('f-issuer'), H = w.person('f-holder');
  const first = await w.propose(I, H, 20);
  await w.accept(H, first);
  await w.deliver(H, first);
  w.advance(5000);
  const tpl = await w.pilot.noteTemplate(I, first.dealId);
  await w.pilot.complete(I, first.dealId, {...w.completion(I, first), credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(I.pubkey, tpl.message_hex)}});
  await refused(w.propose(H, I, 20, {proposer: I, extra: w.discharge(first.dealId)}), 'settlement_mode_unavailable');
});
