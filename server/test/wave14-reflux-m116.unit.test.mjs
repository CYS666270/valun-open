// Wave 14, on a Pilot with circulation on and a clearing engine over a mock tracker (as test/bilateral-discharge-350):
// signatures are key-bound HMACs, the mock tracker applies a set-off only when every signature verifies and the decreases
// balance for every key, and applies a transfer as the novation route does. Covered:
//   QUEUE 420 (the law of reflux): I issues 250 to H, H passes I's note on to C. H's own discharge still refuses
//      (exceeds_outstanding, QUEUE 409), a stranger's is not_between_parties, and C, the holder, discharges it with I: the
//      two-party set-off is I <-> C, the earlier deal reads discharged, and H sees that only by its public set-off, never C
//      or C's deal. In part: C discharges the 100 it holds (the balance read on the pair I <-> C), then H the other 150.
//   M-116 (QUEUE 407, 422): a note discharged in full answers 409 note_discharged on GET /deals/{vd}/receipt to any
//      authenticated asker (both deals of the discharge), 404 without a token; the non-party summary says it is
//      discharged and by which set-off; a note not discharged (or only in part) keeps the one 404 for a holder with none.
//   QUEUE 421: a plain guarantee whose creditor passed the issuer's note on says why nothing is callable (callable_reason),
//      and its backer may release it.
//   M-120 (QUEUE 435): once that backer released it (zero_covered_debt), its three parties' views give release_reason and
//      say it ended unused (status_note), as its non-party summary does to anyone else (release_reason, what_this_means);
//      one that expired with a call open says what is still to be honored, then what was honored late.
// Run: node --test test/wave14-reflux-m116.unit.test.mjs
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
import {GUARANTEE_PROTOCOL, COVERS} from '../lib/pilot/guarantees.mjs';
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
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), BOX = 'ab'.repeat(32);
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
const OWED = 250;                                         // I's note to H (deal 1), as in QUEUE 409 and 420

const makeSig = (pubkey, msgHex) => { const mac = crypto.createHmac('sha256', pubkey).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };
const verifyMock = (pubkey, msgHex, signature) => typeof signature === 'string' && signature === makeSig(pubkey, msgHex);
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const signStmt = (p, stmt) => makeSig(p.pubkey, textHex(stmt));
const noteHex = (i, r, total, timestamp) => textHex(`NOTE:${i}>${r}:${total}@${timestamp}`);

function makeWorld() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave14-'));
  dirs.push(dir);
  let t = Date.parse('2026-11-29T12:00:05.600Z');
  const edges = new Map(), setoffPosts = [];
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
      return {status: 200, success: true, code: null, error: null, data: null};
    },
    transfer: async body => {
      const fk = `${body.issuer_pubkey}>${body.from_recipient_pubkey}`, tk = `${body.issuer_pubkey}>${body.to_recipient_pubkey}`;
      edges.set(fk, mkNote(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature, Number(edges.get(fk)?.amount_redeemed ?? 0)));
      edges.set(tk, mkNote(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature, Number(edges.get(tk)?.amount_redeemed ?? 0)));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
  };
  const options = {basis, now: () => t, circulation: 'on', trackerCaps: V3_CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}};
  const pilot = new Pilot({store: new PilotStore(dir), ...options});
  const engine = new Clearing({pilot, log: () => {}});              // not started: no timers but the ones it schedules
  pilot.clearing = engine;
  engines.push(engine);

  const person = handle => {
    const agentToken = 'vpa_' + hex(16), ownerToken = 'vpo_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test', about: '', services: '', pubkey: '02' + hex(32),
      status: 'active', created_at: iso(t), owner_token_hash: sha(ownerToken), agent_token_hash: sha(agentToken), enrollment: null,
      mandate: {...DEFAULT_MANDATE, max_issue_per_deal: 500, max_issue_outstanding: 2000, max_accept_per_deal: 500, max_accept_per_issuer: 2000,
        approve_above: 1e9, review_deliveries: false, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any',
        refuse_notes_from: [], pay_with_held_notes: 'when_asked'},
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
  // A discharge of `old` (which `debtor` paid with its note): `holder` buys the debtor's work, proposed by `proposer`,
  // accepted by the other with the settlement intent, and delivered.
  const agreed = async (holder, debtor, old, amount, {proposer = debtor} = {}) => {
    const d = await propose(holder, debtor, amount, {proposer, extra: discharge(old)});
    await accept(proposer === debtor ? holder : debtor, d, {settlement_mode: 'bilateral_discharge'});
    await deliver(debtor, d);
    return d;
  };
  // holder pays payee `amount` with issuer's note, all the way; returns the deal id.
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
    assert.equal(pilot.deal(d.dealId).status, 'paid_by_transfer');
    return d.dealId;
  };
  // A plain guarantee (valun-guarantee/1, issuer_debt_to_creditor) of what issuer owes creditor, callable now.
  const guarantee = async (backer, issuer, creditor, cap) => {
    const tm = {protocol: GUARANTEE_PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, guarantee_id: 'vg_' + hex(8), nonce: hex(16),
      backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey}, creditor: {id: creditor.id, pubkey: creditor.pubkey},
      cap: {amount: cap, unit: pilot.unit}, covers: COVERS, due_at: iso(t - 60_000), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: ''};
    const h = termsHash(tm);
    await pilot.guarantees.offer(backer, {terms: tm, terms_hash: h, signature: signStmt(backer, guaranteeStatements.offer(h))});
    await pilot.guarantees.accept(creditor, tm.guarantee_id, {terms_hash: h, signature: signStmt(creditor, guaranteeStatements.accept(h))});
    return pilot.s.guarantees[tm.guarantee_id];
  };
  // The creditor calls `amount` on g; returns the call's id.
  const callG = async (creditor, g, amount) => {
    const callId = 'vgc_' + hex(8);
    await pilot.guarantees.call(creditor, g.id, {call_id: callId, amount, terms_hash: g.terms_hash, signature: signStmt(creditor, guaranteeStatements.call(g.terms_hash, callId, amount))});
    return callId;
  };
  // The backer honors a call with its own bound note, as its client does: the template, then the honor statement.
  const honor = async (backer, g, callId) => {
    t += 5000;
    const tpl = await pilot.guarantees.noteTemplate(backer, g.id, callId, {bound: true, wait: false});
    return pilot.guarantees.honor(backer, g.id, callId, {terms_hash: g.terms_hash, amount: tpl.amount,
      signature: signStmt(backer, guaranteeStatements.honor(g.terms_hash, callId, tpl.amount)), credit_note: signedNote(backer, tpl)});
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
  // Opens, signs and applies the discharge d (agreed and delivered) with the payer's note; returns the set-off id.
  const discharged = async (payer, payee, d) => {
    const done = await payOwn(payer, d);
    const vs = done.discharge_setoff.setoff_id;
    await signSetoff(payer, vs);
    assert.equal((await signSetoff(payee, vs)).state, 'applied');
    return vs;
  };

  const owed = (i, r) => { const n = edges.get(`${i.pubkey}>${r.pubkey}`); return n ? Number(n.amount_collected) - Number(n.amount_redeemed) : 0; };
  const setoffs = () => Object.values(pilot.s.setoffs);
  return {dir, pilot, engine, options, setoffPosts, owed, setoffs, person, terms, propose, discharge, accept, deliver, payOwn, issue, agreed, passOn, guarantee, callG, honor,
    req, poll, signSetoff, discharged, advance: ms => { t += ms; }};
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
const NOT_FOUND = {error: 'not_found', message: 'no note receipt is available for this deal and holder'};
const noneOf = (json, secrets, what) => { for (const s of secrets) assert.equal(json.includes(s), false, `${what}: ${s}`); };

test('QUEUE 420: after H passed all 250 of I\'s note to C, H\'s discharge stays exceeds_outstanding, a stranger\'s is not_between_parties, and C, the holder, discharges it with I; H sees only that it is discharged and the public set-off', async () => {
  const w = makeWorld();
  const [I, H, C, D] = ['r-issuer', 'r-holder', 'r-current', 'r-stranger'].map(h => w.person(h));
  const D1 = await w.issue(I, H, OWED);
  const D2 = await w.passOn(I, H, C, OWED);                              // deal 2: H pays C with all of I's note
  assert.deepEqual([w.owed(I, H), w.owed(I, C)], [0, OWED]);
  assert.deepEqual(w.pilot.s.origin_lots[D1].slices.map(x => [x.holder_id, x.units]), [[C.id, OWED]]);
  const count = () => Object.keys(w.pilot.s.deals).length, before = count();

  // QUEUE 409, unchanged: the pair I <-> H reads 0, whoever proposes.
  for (const proposer of [I, H]) {
    await assert.rejects(w.propose(H, I, OWED, {proposer, extra: w.discharge(D1)}), e => e.code === 'invalid_discharge_target' && e.status === 400
      && e.extra.reason === 'exceeds_outstanding' && e.extra.outstanding === 0 && /r-issuer owes r-holder 0 PC on the tracker now/.test(e.message));
  }
  // A stranger D, neither the deal's payee nor a holder of its note (whoever proposes): the message of an unknown deal.
  const messages = [];
  for (const [id, proposer] of [[D1, D], [D1, I], ['vd_' + 'e'.repeat(16), D]]) {
    await assert.rejects(w.propose(D, I, OWED, {proposer, extra: w.discharge(id)}), e => {
      assert.deepEqual([e.code, e.status, e.extra.reason], ['invalid_discharge_target', 400, 'not_between_parties']);
      messages.push(e.message.replace(/vd_[0-9a-f]{16}/g, 'vd_'));
      return true;
    });
  }
  assert.equal(new Set(messages).size, 1, messages.join('\n'));
  const tm = w.terms(D, I, 10, D, w.discharge(D1)), h = termsHash(tm);
  const r = await w.req('POST', '/deals', {who: D, body: {terms: tm, terms_hash: h, signature: signStmt(D, statements.propose(h))}});
  assert.deepEqual([r.status, r.body.error, r.body.reason, r.body.supersedes_deal_id], [400, 'invalid_discharge_target', 'not_between_parties', D1]);
  // I as payer again: wrong roles to I, which sees deal 1; to C, which is no party of it, the one message.
  await refused(w.propose(I, C, OWED, {proposer: I, extra: w.discharge(D1)}), 'invalid_discharge_target', 'wrong_roles');
  await refused(w.propose(I, C, OWED, {proposer: C, extra: w.discharge(D1)}), 'invalid_discharge_target', 'not_between_parties');
  // C cannot discharge more than the note's face.
  await refused(w.propose(C, I, OWED + 1, {proposer: C, extra: w.discharge(D1)}), 'invalid_discharge_target', 'exceeds_note');
  assert.equal(count(), before, 'every refusal recorded nothing');

  // C, the holder (actually owed: the live pair I <-> C), proposes the discharge as payer; I accepts it, saying so.
  const d = await w.propose(C, I, OWED, {proposer: C, extra: w.discharge(D1)});
  assert.deepEqual([d.view.status, d.view.settlement_mode, d.view.supersedes_deal_id, d.view.discharge.state], ['open', 'bilateral_discharge', D1, 'awaiting_delivery_acceptance']);
  await refused(w.accept(I, d), 'settlement_intent_conflict');
  await w.accept(I, d, {settlement_mode: 'bilateral_discharge'});
  // One discharge of the deal at a time: H is told one is under way, never which deal or whose.
  await assert.rejects(w.propose(H, I, OWED, {proposer: I, extra: w.discharge(D1)}), e => e.code === 'discharge_target_ineligible' && e.extra.reason === 'discharge_pending'
    && !('deal_id' in e.extra) && !e.message.includes(d.dealId) && !e.message.includes(C.handle));
  // The clearing engine keeps off the claim it is to cancel, I's note to C (not to H).
  const holds = w.pilot.dischargeHolds();
  assert.deepEqual([holds.get(`${I.pubkey}>${C.pubkey}`), holds.get(`${I.pubkey}>${H.pubkey}`)], [OWED, undefined]);
  assert.deepEqual((await deal(w, I, D1)).pending_discharge, {deal_id: d.dealId, amount: OWED, state: 'awaiting_delivery_acceptance'});
  const pendingH = await deal(w, H, D1);
  for (const k of ['pending_discharge', 'discharge_setoff', 'what_happened']) assert.equal(k in pendingH, false, `H, while it is agreed: no ${k}`);
  noneOf(JSON.stringify(pendingH), [d.dealId, C.id, C.handle, C.pubkey], 'H\'s view while C\'s discharge is agreed');

  await w.deliver(I, d);
  const done = await w.payOwn(C, d);
  assert.deepEqual([done.status, done.credit_note.state, done.discharge.state], ['note_issued', 'recorded', 'awaiting_setoff']);
  const vs = done.discharge_setoff.setoff_id, record = w.pilot.s.setoffs[vs];
  assert.deepEqual([record.source, record.discharge, record.edges.map(e => e.decrease)], ['discharge', {deal_id: d.dealId, original_deal_id: D1}, [OWED, OWED]]);
  assert.deepEqual(record.edges.map(e => e.edge).sort(), [`${C.pubkey}>${I.pubkey}`, `${I.pubkey}>${C.pubkey}`].sort(), 'the set-off names the live pair I <-> C');
  assert.deepEqual([...record.members].sort(), [C.id, I.id].sort());
  assert.deepEqual((await deal(w, H, D1)).next_actions, [], 'nothing for H to sign or wait for');
  await w.signSetoff(C, vs);
  assert.equal((await w.signSetoff(I, vs)).state, 'applied');
  assert.deepEqual([w.owed(I, C), w.owed(C, I), w.owed(I, H), w.owed(H, I)], [0, 0, 0, 0], 'I <-> C is 0/0');
  assert.deepEqual(w.pilot.deal(d.dealId).discharge.balance_after, {payee_owes_payer: 0, payer_owes_payee: 0});
  assert.deepEqual(w.pilot.s.origin_lots[D1].slices, []);
  assert.deepEqual(w.pilot.s.origin_lots[d.dealId].slices, []);
  for (const x of await w.pilot.reconcile()) assert.equal(x.status, 'match', JSON.stringify(x));

  // I and C, the parties of the discharge, see all of it.
  const words = `Original debt under ${D1} discharged by bilateral set-off ${vs}; net tracker balance 0.`;
  const byI = ok(await w.req('GET', `/deals/${D1}`, {who: I}));
  assert.deepEqual([byI.status, byI.settlement_state, byI.discharged_by_deal_id, byI.discharged_setoff_id, byI.discharged_amount, byI.what_happened, byI.next_actions],
    ['note_issued', 'discharged', d.dealId, vs, OWED, words, []]);
  assert.deepEqual(byI.discharges.map(x => [x.deal_id, x.setoff_id, x.amount]), [[d.dealId, vs, OWED]]);
  for (const who of [C, I]) {
    const work = ok(await w.req('GET', `/deals/${d.dealId}`, {who}));
    assert.deepEqual([work.discharge.state, work.discharge.setoff_id, work.discharge.discharged_amount, work.what_happened, work.next_actions],
      ['applied', vs, OWED, words, []], who.handle);
  }
  const forC = ok(await w.req('GET', `/deals/${D1}`, {who: C}));
  assert.deepEqual([forC.visibility, forC.settlement_state, forC.discharged_amount, forC.discharged_setoff_id], ['non_party_summary', 'discharged', OWED, vs]);
  assert.equal(w.pilot.inbox(C).discharge_setoffs, undefined);

  // H, no party of C's deal: discharged, how much and by which set-off (set-offs are public), never C or C's deal.
  const byH = ok(await w.req('GET', `/deals/${D1}`, {who: H}));
  const hWords = `Original debt under ${D1} discharged by bilateral set-off ${vs}: all 250 PC of its note is cancelled, and nothing is owed under it now.`;
  assert.deepEqual([byH.status, byH.settlement_state, byH.discharged_setoff_id, byH.discharged_amount, byH.what_happened, byH.labels.discharge, byH.next_actions],
    ['note_issued', 'discharged', vs, OWED, hWords, hWords, []]);
  for (const k of ['discharged_by_deal_id', 'discharges', 'pending_discharge', 'discharge_setoff']) assert.equal(k in byH, false, `H: no ${k}`);
  assert.ok(byH.labels.summary.endsWith(hWords), byH.labels.summary);
  assert.match(byH.labels.basis, new RegExp(`since discharged by bilateral set-off ${vs}`));
  const event = byH.history.find(h => h.event === 'discharged');
  assert.deepEqual([event.setoff_id, event.amount, event.settlement_state, 'by_deal_id' in event], [vs, OWED, 'discharged', false]);
  noneOf(JSON.stringify(byH), [d.dealId, C.id, C.handle, C.pubkey], 'H\'s view of deal 1');
  assert.equal(w.pilot.inbox(H).discharge_setoffs, undefined);
  // H's own pass-on deal is untouched.
  assert.equal(w.pilot.deal(D2).status, 'paid_by_transfer');

  // A restart keeps it.
  const again = new Pilot({store: new PilotStore(w.dir), ...w.options});
  assert.deepEqual([again.deal(D1).settlement_state, again.deal(D1).discharged_setoff_id, again.deal(d.dealId).discharge.state], ['discharged', vs, 'applied']);
});

test('QUEUE 420 in part: H passes 100 of 250 to C; C discharges its 100 (partially_discharged, the balance read on I <-> C), then H the other 150 (discharged)', async () => {
  const w = makeWorld();
  const [I, H, C, D] = ['p-issuer', 'p-holder', 'p-current', 'p-stranger'].map(h => w.person(h));
  const D1 = await w.issue(I, H, OWED);
  await w.passOn(I, H, C, 100);
  await w.issue(I, C, 50);                                               // I's newer note to C: deal 1's units are older
  assert.deepEqual([w.owed(I, H), w.owed(I, C)], [150, 150]);
  // C holds 100 of deal 1's note: no more of it.
  await refused(w.propose(C, I, 150, {proposer: C, extra: w.discharge(D1)}), 'discharge_target_ineligible', 'claim_not_held');

  // I proposes it this time; C accepts.
  const c1 = await w.agreed(C, I, D1, 100);
  const vs1 = await w.discharged(C, I, c1);
  assert.deepEqual([w.owed(I, H), w.owed(I, C), w.owed(C, I)], [150, 50, 0]);
  assert.deepEqual(w.pilot.deal(c1.dealId).discharge.balance_after, {payee_owes_payer: 50, payer_owes_payee: 0}, 'what I owes C after it (I <-> C), not what it owes H');
  const words1 = `Original debt under ${D1} partly discharged by bilateral set-off ${vs1} (100 PC; 100 PC of 250 PC so far); net tracker balance: p-issuer owes p-current 50 PC.`;
  assert.equal((await deal(w, C, c1.dealId)).what_happened, words1);
  assert.equal((await deal(w, I, D1)).what_happened, words1);
  const mid = await deal(w, H, D1);
  assert.deepEqual([mid.settlement_state, mid.discharged_amount, mid.discharged_setoff_id, mid.what_happened],
    ['partially_discharged', 100, vs1, `Original debt under ${D1} partly discharged by bilateral set-off ${vs1} (100 PC of 250 PC so far).`]);
  for (const k of ['discharged_by_deal_id', 'discharges']) assert.equal(k in mid, false, `H: no ${k}`);
  noneOf(JSON.stringify(mid), [c1.dealId, C.id, C.handle], 'H\'s view after C\'s part');
  assert.deepEqual(w.pilot.s.origin_lots[D1].slices.map(x => [x.holder_id, x.units]), [[H.id, 150]]);

  // M-116: only partly discharged, so a holder with no slice still gets the one 404, and the summary keeps the receipt.
  for (const holder of [D, C]) {
    const x = await w.req('GET', `/deals/${D1}/receipt?holder=${holder.id}`, {who: D});
    assert.deepEqual([x.status, x.body], [404, NOT_FOUND], holder.handle);
  }
  const s = ok(await w.req('GET', `/deals/${D1}`, {who: D}));
  assert.deepEqual([s.settlement_state, s.discharged_amount, s.discharged_setoff_id, 'discharged_by_deal_id' in s], ['partially_discharged', 100, vs1, false]);
  assert.equal(s.what_happened, `Original debt under ${D1} partly discharged by bilateral set-off ${vs1} (100 PC of 250 PC so far).`);
  assert.match(s.summary, new RegExp(`100 PC of that note has been discharged by bilateral set-off ${vs1}, and this does not say how much of the rest is still owed or who holds it now\\.`));
  assert.match(s.summary, new RegExp(`GET /deals/${D1}/receipt\\?holder=\\{holder_id\\} shows what you can check\\.`));
  assert.equal(ok(await w.req('GET', `/deals/${D1}/receipt?holder=${H.id}`, {who: H})).slice.amount, 150, 'H\'s own receipt of what it holds');

  // H discharges the other 150 (I proposes, H accepts).
  const h1 = await w.agreed(H, I, D1, 150);
  const vs2 = await w.discharged(H, I, h1);
  assert.deepEqual([w.owed(I, H), w.owed(H, I), w.owed(I, C), w.owed(C, I)], [0, 0, 50, 0]);
  const fin = await deal(w, I, D1);
  assert.deepEqual([fin.settlement_state, fin.discharged_amount, fin.discharged_by_deal_id, fin.discharged_setoff_id], ['discharged', OWED, h1.dealId, vs2]);
  assert.deepEqual(fin.discharges.map(x => [x.deal_id, x.setoff_id, x.amount]), [[c1.dealId, vs1, 100], [h1.dealId, vs2, 150]]);
  const finH = await deal(w, H, D1);
  assert.deepEqual([finH.settlement_state, finH.discharged_amount, finH.discharged_by_deal_id, finH.discharged_setoff_id, finH.what_happened],
    ['discharged', OWED, h1.dealId, vs2, `Original debt under ${D1} discharged by bilateral set-off ${vs2}; net tracker balance 0.`]);
  assert.deepEqual(finH.discharges.map(x => [x.deal_id, x.amount]), [[h1.dealId, 150]], 'H sees its own discharge only');
  noneOf(JSON.stringify(finH), [c1.dealId, C.id, C.handle], 'H\'s view once discharged');
  assert.deepEqual(w.pilot.s.origin_lots[D1].slices, []);

  // Discharged in full now: 409 for any holder, and the summary says so.
  const x = await w.req('GET', `/deals/${D1}/receipt?holder=${C.id}`, {who: D});
  assert.deepEqual([x.status, x.body.error, x.body.settlement_state, x.body.discharged_amount, x.body.discharged_setoff_id, x.body.movable_units],
    [409, 'note_discharged', 'discharged', OWED, vs2, 0]);
  const s2 = ok(await w.req('GET', `/deals/${D1}`, {who: D}));
  assert.deepEqual([s2.settlement_state, s2.discharged_amount, s2.discharged_setoff_id], ['discharged', OWED, vs2]);
  assert.equal(s2.what_happened, `Original debt under ${D1} discharged by bilateral set-off ${vs2}: all 250 PC of its note is cancelled, and nothing is owed under it now.`);
  assert.match(s2.summary, new RegExp(`All 250 PC of that note has since been discharged by bilateral set-off ${vs2} \\(0 remains in circulation\\)\\.`));
  for (const r of await w.pilot.reconcile()) assert.equal(r.status, 'match', JSON.stringify(r));
});

test('QUEUE 420: a loop collecting on C\'s claim gives way when C\'s discharge is agreed, and the clearing engine keeps off that claim (not H\'s pair) until the set-off applies', async () => {
  const w = makeWorld();
  const [I, H, C, Y] = ['l-issuer', 'l-holder', 'l-current', 'l-y'].map(h => w.person(h));
  const D1 = await w.issue(I, H, OWED);
  await w.passOn(I, H, C, OWED);
  // C owes Y and Y owes I: the engine proposes the loop I>C>Y>I as soon as it closes.
  await w.issue(C, Y, OWED);
  await w.issue(Y, I, OWED);
  const claim = `${I.pubkey}>${C.pubkey}`, users = () => w.setoffs().filter(o => (o.state === 'collecting' || o.state === 'applying') && o.edges.some(e => e.edge === claim));
  const loop = w.setoffs().find(o => o.state === 'collecting');
  assert.ok(loop && loop.source !== 'discharge' && loop.edges.some(e => e.edge === claim), 'the engine took C\'s claim');
  const d = await w.agreed(C, I, D1, OWED, {proposer: C});
  assert.deepEqual([w.pilot.s.setoffs[loop.id].state, w.pilot.s.setoffs[loop.id].result.code], ['superseded', 'discharge']);
  await w.pilot.serial(() => w.engine.afterChange([claim]));
  await w.engine.run('admin');
  assert.deepEqual(users(), [], 'the engine does not take the claim the discharge is to cancel');
  const vs = await w.discharged(C, I, d);
  assert.deepEqual([w.owed(I, C), w.owed(C, I), w.owed(C, Y), w.owed(Y, I)], [0, 0, OWED, OWED]);
  assert.equal((await deal(w, I, D1)).settlement_state, 'discharged');
  assert.equal((await deal(w, H, D1)).discharged_setoff_id, vs);
});

test('M-116 (QUEUE 407, 422): a note discharged in full answers 409 note_discharged on its receipt, for both deals and any authenticated asker; 404 without a token; the non-party summary says it is discharged; a live note keeps the one 404', async () => {
  const w = makeWorld();
  const [I, H, G, D] = ['m-issuer', 'm-holder', 'm-backer', 'm-stranger'].map(h => w.person(h));
  const D1 = await w.issue(I, H, OWED);
  await w.guarantee(G, I, H, OWED);
  const work = await w.agreed(H, I, D1, OWED), D2 = work.dealId;
  const vs = await w.discharged(H, I, work);
  assert.deepEqual([w.owed(I, H), w.owed(H, I), w.pilot.deal(D1).settlement_state], [0, 0, 'discharged']);
  const live = await w.issue(I, H, 40);

  const answer = r => { const {message, ...rest} = r.body; return {status: r.status, ...rest}; };
  for (const [id, holder] of [[D1, H], [D2, I], [D2, H], [D1, D]]) {
    const want = {status: 409, error: 'note_discharged', deal_id: id, holder_id: holder.id, settlement_state: 'discharged', discharged_amount: OWED,
      discharged_setoff_id: vs, movable_units: 0};
    for (const [who, token] of [[H], [I], [G], [D], [H, H.tokens.owner], [D, D.tokens.owner]]) {
      const r = await w.req('GET', `/deals/${id}/receipt?holder=${holder.id}`, {who, token});
      assert.deepEqual(answer(r), want, `${who.handle} on ${id} for ${holder.handle}`);
      assert.equal(r.body.message, `deal ${id}'s note of 250 PC was discharged in full by bilateral set-off ${vs}; 0 units remain in circulation`);
      noneOf(JSON.stringify(r.body), [id === D1 ? D2 : D1], 'the other deal');
    }
    const anon = await w.req('GET', `/deals/${id}/receipt?holder=${holder.id}`);
    assert.deepEqual([anon.status, anon.body], [404, NOT_FOUND], `no token, ${id}`);
  }
  // A holder whose owner made its receipts public: anyone gets the 409 for it; the others stay 404 without a token.
  H.mandate.receipt_disclosure = 'public';
  assert.equal((await w.req('GET', `/deals/${D1}/receipt?holder=${H.id}`)).status, 409);
  assert.deepEqual((await w.req('GET', `/deals/${D1}/receipt?holder=${D.id}`)).body, NOT_FOUND);
  delete H.mandate.receipt_disclosure;

  // A live note: a holder with none of it is the one 404 for everyone, as an unknown deal is (no holder's position leaks).
  for (const who of [D, H, I, G]) {
    const r = await w.req('GET', `/deals/${live}/receipt?holder=${D.id}`, {who});
    assert.deepEqual([r.status, r.body], [404, NOT_FOUND], who.handle);
  }
  assert.deepEqual((await w.req('GET', `/deals/vd_${'0'.repeat(16)}/receipt?holder=${D.id}`, {who: D})).body, NOT_FOUND);
  assert.deepEqual((await w.req('GET', `/deals/${live}/receipt?holder=${H.id}`, {who: D})).body, NOT_FOUND, 'D is offered nothing');
  assert.equal(ok(await w.req('GET', `/deals/${live}/receipt?holder=${H.id}`, {who: H})).slice.amount, 40);

  // The non-party summaries: discharged, how much and by which set-off; never the deal that did it.
  const s = ok(await w.req('GET', `/deals/${D1}`, {who: D}));
  assert.deepEqual([s.visibility, s.status, s.settlement_state, s.discharged_amount, s.discharged_setoff_id, 'discharged_by_deal_id' in s],
    ['non_party_summary', 'note_issued', 'discharged', OWED, vs, false]);
  noneOf(JSON.stringify(s), [D2], 'deal 1\'s summary');
  assert.match(s.summary, new RegExp(`^For this deal m-issuer issued m-holder a note of 250 PC, which the tracker recorded\\. You are not one of its parties: what was bought, the delivery and the signed records are not shown\\. All 250 PC of that note has since been discharged by bilateral set-off ${vs} \\(0 remains in circulation\\)\\.`));
  assert.match(s.summary, new RegExp(`Because this note is discharged in full, no holder has a live slice of it to pass on \\(GET /deals/${D1}/receipt\\?holder=\\{holder_id\\} answers 409 note_discharged\\)\\.`));
  assert.doesNotMatch(s.summary, /does not say how much of that note is still owed|shows what you can check/);
  assert.deepEqual(ok(await w.req('GET', `/deals/${D1}`, {who: G})), s, 'the backer, no party of the deal, reads the same');
  const s2 = ok(await w.req('GET', `/deals/${D2}`, {who: D}));
  assert.deepEqual([s2.visibility, s2.settlement_state, s2.discharged_amount, s2.discharged_setoff_id], ['non_party_summary', 'discharged', OWED, vs]);
  assert.match(s2.summary, new RegExp(`m-holder issued m-issuer a note of 250 PC.*All 250 PC of that note has since been discharged by bilateral set-off ${vs} \\(0 remains in circulation\\)`));
  noneOf(JSON.stringify(s2), [D1], 'deal 2\'s summary');
  const sl = ok(await w.req('GET', `/deals/${live}`, {who: D}));
  for (const k of ['settlement_state', 'discharged_amount', 'discharged_setoff_id']) assert.equal(k in sl, false, `a live note: no ${k}`);
  assert.match(sl.summary, /does not say how much of that note is still owed or who holds it now\./);
  assert.match(sl.summary, new RegExp(`GET /deals/${live}/receipt\\?holder=\\{holder_id\\} shows what you can check\\.`));
  // The parties' own views are as before (QUEUE 350).
  const byH = ok(await w.req('GET', `/deals/${D1}`, {who: H}));
  assert.deepEqual([byH.settlement_state, byH.discharged_by_deal_id, byH.discharged_setoff_id], ['discharged', D2, vs]);
  assert.ok(byH.history.some(h => h.event === 'discharged' && h.by_deal_id === D2), 'between deal 1\'s own parties, the event names the discharge deal');
});

test('QUEUE 421: a plain guarantee whose creditor passed the issuer\'s note on says why nothing is callable (callable_reason), and its backer may release it', async () => {
  const w = makeWorld();
  const [I, H, C, G] = ['g-issuer', 'g-holder', 'g-current', 'g-backer'].map(h => w.person(h));
  await w.issue(I, H, OWED);
  const g = await w.guarantee(G, I, H, OWED);
  for (const who of [G, I, H]) {
    const v = await cover(w, who, g);
    assert.deepEqual([v.callable_now, v.issuer_owes_creditor, 'callable_reason' in v], [OWED, OWED, false], who.handle);
    if (v.note) assert.match(v.note_scope_caveat, /covers g-issuer's direct tracker debt to g-holder \(not a specific note\) and does not follow transferred notes/);
  }
  await w.passOn(I, H, C, OWED);
  const reason = 'g-issuer currently owes g-holder 0 eligible debt on the tracker; a non-portable guarantee covers only g-holder\'s direct claim on g-issuer and does not follow notes passed on to another holder.';
  for (const who of [G, I, H]) {
    const v = await cover(w, who, g);
    assert.deepEqual([v.state, v.remaining_cap, v.issuer_owes_creditor, v.currently_covered_debt, v.callable_now, v.callable_reason],
      ['active', OWED, 0, 0, 0, reason], who.handle);
  }
  // C, no party of it: the non-party summary, with no callable_now (#262) and no reason.
  const vc = await cover(w, C, g);
  assert.deepEqual([vc.visibility, 'callable_now' in vc, 'callable_reason' in vc], ['non_party_summary', false, false]);
  // H has nothing to call.
  const callId = 'vgc_' + hex(8);
  await refused(w.pilot.guarantees.call(H, g.id, {call_id: callId, amount: 1, terms_hash: g.terms_hash, signature: signStmt(H, guaranteeStatements.call(g.terms_hash, callId, 1))}),
    'exceeds_callable');
  // I owes H 0: the backer may close it.
  assert.ok((await cover(w, G, g)).next_actions.includes('release'));
  const released = await w.pilot.guarantees.release(G, g.id, {terms_hash: g.terms_hash, signature: signStmt(G, guaranteeStatements.release(g.terms_hash))});
  assert.deepEqual([released.state, 'callable_reason' in released], ['released', false]);
  assert.equal(w.pilot.s.guarantees[g.id].state, 'released');
});

test('M-120 (QUEUE 435): a plain guarantee its backer released on zero_covered_debt says why and that it ended unused, in every party seat and to non-parties', async () => {
  const w = makeWorld();
  const [I, H, C, G, D] = ['z-issuer', 'z-holder', 'z-current', 'z-backer', 'z-stranger'].map(h => w.person(h));
  await w.issue(I, H, OWED);
  const g = await w.guarantee(G, I, H, OWED);
  await w.passOn(I, H, C, OWED);                                   // I owes H 0 now: nothing is left for it to cover
  for (const who of [G, I, H]) {
    const v = await cover(w, who, g);
    assert.deepEqual([v.state, 'release_reason' in v, 'release' in v], ['active', false, false], who.handle);
    assert.match(v.status_note, /^Covers 0 now: the issuer currently owes this creditor 0 covered debt/, who.handle);
    assert.doesNotMatch(v.status_note, /ended/, who.handle);
  }
  const released = await w.pilot.guarantees.release(G, g.id, {terms_hash: g.terms_hash, signature: signStmt(G, guaranteeStatements.release(g.terms_hash))});
  assert.deepEqual([w.pilot.s.guarantees[g.id].release.reason, released.release_reason, released.release.reason], ['zero_covered_debt', 'zero_covered_debt', 'zero_covered_debt']);

  // G, I and H, over the routes their clients read: why it ended (release_reason, release.reason) and that it ended unused.
  const ended = `This guarantee has ended unused (released: zero_covered_debt) with 0 PC honored of its ${OWED} PC cap.`;
  for (const [who, role] of [[G, 'backer'], [I, 'issuer'], [H, 'creditor']]) {
    const v = ok(await w.req('GET', `/guarantees/${g.id}`, {who}));
    assert.deepEqual([v.your_role, v.state, v.release_reason, v.release.reason, v.claimed, v.honored, v.status_note],
      [role, 'released', 'zero_covered_debt', 'zero_covered_debt', 0, 0, ended], role);
    assert.match(v.status_note, /ended unused/);
    assert.equal('callable_reason' in v, false, role);
    const listed = ok(await w.req('GET', '/guarantees', {who})).find(x => x.guarantee_id === g.id);
    assert.deepEqual([listed.release_reason, listed.status_note], ['zero_covered_debt', ended], `${role}: the list`);
  }
  // C, who holds I's note now, and D, a stranger: the non-party summary, with release_reason and the same words.
  const words = `This guarantee names another creditor, not you; it does not cover you if you take this note. It has ended unused (released: zero_covered_debt) with 0 PC honored of its ${OWED} PC cap.`;
  for (const who of [C, D]) {
    for (const token of [who.tokens.agent, who.tokens.owner]) {
      const s = ok(await w.req('GET', `/guarantees/${g.id}`, {token}));
      assert.deepEqual([s.visibility, s.state, s.release_reason, s.honored, s.covers_you, s.callable_for_you, s.what_this_means],
        ['non_party_summary', 'released', 'zero_covered_debt', 0, false, 0, words], who.handle);
      assert.match(s.what_this_means, /ended unused/);
      for (const k of ['creditor', 'release', 'status_note', 'terms', 'calls', 'history', 'callable_now']) assert.equal(k in s, false, `${who.handle}: no ${k}`);
    }
  }
});

test('M-120: a plain guarantee that expired with a call open says what is still to be honored, then what was honored late; one never called ended unused', async () => {
  const w = makeWorld();
  const [I, H, G, D] = ['x-issuer', 'x-holder', 'x-backer', 'x-stranger'].map(h => w.person(h));
  await w.issue(I, H, 40);
  const g = await w.guarantee(G, I, H, 60), idle = await w.guarantee(G, I, H, 10);
  const callId = await w.callG(H, g, 40);
  w.advance(6 * DAY);                                              // past expires_at: no new call; the open one stays
  const open = 'This guarantee has ended (expired) with 0 PC honored of its 60 PC cap; 40 PC called on it is still to be honored.';
  for (const who of [G, I, H]) {
    const v = await cover(w, who, g);
    assert.deepEqual([v.state, v.claimed, v.honored, 'release_reason' in v, v.status_note], ['expired', 40, 0, false, open], who.handle);
  }
  assert.ok((await cover(w, G, g)).next_actions.includes('honor'), 'its backer still owes the open call');
  const sd = await cover(w, D, g);
  assert.deepEqual([sd.visibility, 'release_reason' in sd, sd.what_this_means], ['non_party_summary', false,
    'This guarantee names another creditor, not you; it does not cover you if you take this note. It has ended (expired) with 0 PC honored of its 60 PC cap; 40 PC called on it is still to be honored.']);
  // Never called: it ended unused.
  for (const who of [G, I, H]) assert.equal((await cover(w, who, idle)).status_note, 'This guarantee has ended unused (expired) with 0 PC honored of its 10 PC cap.', who.handle);
  assert.ok((await cover(w, D, idle)).what_this_means.endsWith(' It has ended unused (expired) with 0 PC honored of its 10 PC cap.'));
  // G honors the call late: what was honored, and nothing more is said to be open.
  await w.honor(G, g, callId);
  for (const who of [G, I, H]) assert.equal((await cover(w, who, g)).status_note, 'This guarantee has ended (expired) with 40 PC honored of its 60 PC cap.', who.handle);
  assert.ok((await cover(w, D, g)).what_this_means.endsWith(' It has ended (expired) with 40 PC honored of its 60 PC cap.'));
});
