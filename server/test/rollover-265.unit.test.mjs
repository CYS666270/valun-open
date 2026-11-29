// #265 (M-109), reproducing Muse QUEUE 300: a "settlement" deal paid with a fresh own note doubled the debt (250 -> 500)
// and the guarantee capped at 250 showed 500 owed. On a Pilot with circulation on over a mock tracker; signatures are
// key-bound HMACs, so a wrong key, statement or message fails to verify. Covered:
//   1. additive terms (as every deal before): the preflight warns, the debt becomes 500, and the guarantee says how much
//      of it is above its cap (uncovered_owed_above_cap), to its parties only;
//   2. settlement_mode rollover with supersedes_deal_id: no note is posted, the debt stays 250, the two deals are linked,
//      and the guarantee stays within its cap, across a restart and the journal backfill;
//   3. everything fails closed: terms that conflict or name another claim, a part, a transferred, set-off, redeemed,
//      claimed, held, busy, unreconciled or frozen claim, a second rollover, an owner's delivery review, mode off, and
//      a payee that does not say it means a rollover;
//   4. the limits count a rollover as no new debt, the owner's card and the next actions say what it does.
// Run: node --test test/rollover-265.unit.test.mjs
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
import {backfillJournal} from '../lib/pilot/journal.mjs';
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
const HOUR = 3600e3, DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), BOX = 'ab'.repeat(32);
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
const UNIT_CAP = 250;                                     // the claim of QUEUE 300, and the guarantee's cap

const makeSig = (pubkey, msgHex) => { const mac = crypto.createHmac('sha256', pubkey).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };
const verifyMock = (pubkey, msgHex, signature) => typeof signature === 'string' && signature === makeSig(pubkey, msgHex);
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const signStmt = (p, stmt) => makeSig(p.pubkey, textHex(stmt));
const noteHex = (i, r, total, timestamp) => textHex(`NOTE:${i}>${r}:${total}@${timestamp}`);

function makeWorld({circulation = 'on'} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-265-'));
  dirs.push(dir);
  let t = Date.parse('2026-11-29T12:00:05.600Z');
  const edges = new Map(), posts = [];
  // What a test may make the tracker do: lose a note's POST (postsFail), or write only a transfer's to-edge (halfTransfer).
  const faults = {postsFail: false, halfTransfer: false};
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
    transfer: async body => {
      const fk = `${body.issuer_pubkey}>${body.from_recipient_pubkey}`, tk = `${body.issuer_pubkey}>${body.to_recipient_pubkey}`;
      if (!faults.halfTransfer) edges.set(fk, mkNote(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature, Number(edges.get(fk)?.amount_redeemed ?? 0)));
      edges.set(tk, mkNote(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature, Number(edges.get(tk)?.amount_redeemed ?? 0)));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
  };
  const options = {basis, now: () => t, circulation, trackerCaps: V3_CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}};
  const pilot = new Pilot({store: new PilotStore(dir), ...options});

  const person = (handle, mandate = {}) => {
    const agentToken = 'vpa_' + hex(16), ownerToken = 'vpo_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test', about: '', services: '', pubkey: '02' + hex(32),
      status: 'active', created_at: iso(t), owner_token_hash: sha(ownerToken), agent_token_hash: sha(agentToken), enrollment: null,
      mandate: {...DEFAULT_MANDATE, max_issue_per_deal: 500, max_issue_outstanding: 1000, max_accept_per_deal: 500, max_accept_per_issuer: 1000,
        approve_above: 1e9, review_deliveries: false, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any',
        refuse_notes_from: [], pay_with_held_notes: 'when_asked', ...mandate},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)}};
    pilot.s.participants[p.id] = p;
    pilot.save();
    p.tokens = {agent: agentToken, owner: ownerToken};
    return p;
  };

  // Terms where `payer` pays `payee` `amount`; `extra` adds fields (settlement_mode, supersedes_deal_id, payment_issuer).
  const terms = (payer, payee, amount, proposer, extra = {}) => ({protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null, nonce: hex(16), proposer: proposer.id, payer: {id: payer.id, pubkey: payer.pubkey},
    payee: {id: payee.id, pubkey: payee.pubkey}, service: {title: 'settlement', description: 'the debt is settled in full', deliverable: 'a statement'},
    price: {amount, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY), ...extra});
  const propose = async (payer, payee, amount, {proposer = payer, extra = {}} = {}) => {
    t += 5000;
    const tm = terms(payer, payee, amount, proposer, extra), h = termsHash(tm);
    const view = await pilot.propose(proposer, {terms: tm, terms_hash: h, signature: signStmt(proposer, statements.propose(h))});
    return {dealId: tm.deal_id, termsHash: h, terms: tm, view};
  };
  const rollover = (oldDeal, extra = {}) => ({settlement_mode: 'rollover', supersedes_deal_id: oldDeal, ...extra});
  const accept = (who, d, more = {}) => pilot.accept(who, d.dealId, {terms_hash: d.termsHash, signature: signStmt(who, statements.accept(d.termsHash)), ...more});
  const deliver = async (payee, d) => {
    const content = `statement for ${d.dealId}`, dSha = sha(content);
    await pilot.deliver(payee, d.dealId, {terms_hash: d.termsHash, title: 'done', content, sha256: dSha, signature: signStmt(payee, statements.deliver(d.termsHash, dSha))});
    d.deliverableSha = dSha;
  };
  const completion = (payer, d) => ({terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha,
    signature: signStmt(payer, statements.complete(d.termsHash, d.deliverableSha))});
  const signedNote = (payer, tpl) => ({total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(payer.pubkey, tpl.message_hex),
    prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: makeSig(payer.pubkey, tpl.prior_message_hex)});
  // Completes d with the payer's own bound note; returns the template it was signed from.
  const payOwn = async (payer, d) => {
    t += 5000;
    const tpl = await pilot.noteTemplate(payer, d.dealId, {bound: true});
    await pilot.complete(payer, d.dealId, {...completion(payer, d), credit_note: signedNote(payer, tpl)});
    return tpl;
  };
  const completeRollover = (payer, d) => { t += 5000; return pilot.complete(payer, d.dealId, completion(payer, d)); };
  // A pays B `amount` with its own note (an origin lot); returns the deal id.
  const issue = async (payer, payee, amount) => {
    const d = await propose(payer, payee, amount);
    await accept(payee, d);
    await deliver(payee, d);
    await payOwn(payer, d);
    assert.equal(pilot.deal(d.dealId).status, 'note_issued');
    return d.dealId;
  };
  // An agreed and delivered rollover of `old` between payer and payee, proposed by the payee (the holder).
  const agreedRollover = async (payer, payee, old, amount = UNIT_CAP) => {
    const d = await propose(payer, payee, amount, {proposer: payee, extra: rollover(old)});
    await accept(payer, d);
    await deliver(payee, d);
    return d;
  };
  const payStart = async (issuer, holder, d) => {
    t += 5000;
    const tpl = await pilot.transferTemplate(holder, d.dealId, issuer.id);
    const fe = tpl.from_edge.edge, te = tpl.to_edge.edge;
    const res = await pilot.payByTransfer(holder, d.dealId, {issuer_id: issuer.id, ...completion(holder, d), completion_signature: completion(holder, d).signature,
      timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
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
  // holder pays payee `amount` with issuer's note, all the way.
  const passOn = async (issuer, holder, payee, amount) => {
    const d = await propose(holder, payee, amount);
    await accept(payee, d);
    await deliver(payee, d);
    await payFinish(issuer, payee, await payStart(issuer, holder, d));
    return d.dealId;
  };

  const guaranteeTerms = (backer, issuer, creditor, cap, more) => ({protocol: GUARANTEE_PROTOCOL, network: NETWORK, tracker_nft_id: NFT,
    denomination: PILOT_DENOMINATION, guarantee_id: 'vg_' + hex(8), nonce: hex(16), backer: {id: backer.id, pubkey: backer.pubkey},
    issuer: {id: issuer.id, pubkey: issuer.pubkey}, creditor: {id: creditor.id, pubkey: creditor.pubkey}, cap: {amount: cap, unit: pilot.unit},
    covers: COVERS, due_at: iso(t - 60_000), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: '', ...more});
  const offerG = async (backer, issuer, creditor, cap, more) => {
    const tm = guaranteeTerms(backer, issuer, creditor, cap, more), h = termsHash(tm);
    await pilot.guarantees.offer(backer, {terms: tm, terms_hash: h, signature: signStmt(backer, guaranteeStatements.offer(h))});
    return pilot.s.guarantees[tm.guarantee_id];
  };
  const guarantee = async (backer, issuer, creditor, cap, more) => {
    const g = await offerG(backer, issuer, creditor, cap, more);
    await pilot.guarantees.accept(creditor, g.id, {terms_hash: g.terms_hash, signature: signStmt(creditor, guaranteeStatements.accept(g.terms_hash))});
    return pilot.s.guarantees[g.id];
  };
  const portable = (backer, issuer, creditor, dealId, cap) => guarantee(backer, issuer, creditor, cap,
    {protocol: GUARANTEE_PROTOCOL_V2, scope: 'current_holder_of_deal', origin_deal_id: dealId, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'});
  const call = async (holder, g, amount) => {
    t += 5000;
    const callId = 'vgc_' + hex(8);
    await pilot.guarantees.call(holder, g.id, {call_id: callId, amount, terms_hash: g.terms_hash, signature: signStmt(holder, guaranteeStatements.call(g.terms_hash, callId, amount))});
    return callId;
  };
  const honor = async (backer, g, callId, amount) => {
    t += 5000;
    const tpl = await pilot.guarantees.noteTemplate(backer, g.id, callId, {bound: true});
    await pilot.guarantees.honor(backer, g.id, callId, {terms_hash: g.terms_hash, amount, signature: signStmt(backer, guaranteeStatements.honor(g.terms_hash, callId, amount)),
      credit_note: signedNote(backer, tpl)});
    assert.equal(g.calls.find(c => c.id === callId).state, 'honored');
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

  const edge = (i, r) => edges.get(`${i.pubkey}>${r.pubkey}`);
  const owed = (i, r) => { const n = edge(i, r); return n ? Number(n.amount_collected) - Number(n.amount_redeemed) : 0; };
  return {dir, pilot, basis, options, edges, posts, faults, edge, owed, person, terms, propose, rollover, accept, deliver, completion, signedNote, payOwn, completeRollover,
    issue, agreedRollover, payStart, payFinish, passOn, offerG, guarantee, portable, call, honor, req,
    advance: ms => { t += ms; }, get t() { return t; }};
}

const ok = r => { assert.ok(r.status === 200 || r.status === 201, JSON.stringify(r.body)); return r.body; };
// A refusal with this code (and, for an ineligible rollover target, this reason).
const refused = (promise, code, reason = undefined) => assert.rejects(promise, e => {
  assert.equal(e.code, code, e.message);
  if (reason !== undefined) assert.equal(e.extra?.reason, reason, e.message);
  return true;
});
const view = (w, p, g) => w.pilot.guarantees.viewFor(p, g.id);
// The claim of D is still the one record: unsuperseded, nothing posted since, its tracker note as it was.
const untouched = (w, I, H, D, before) => {
  const d = w.pilot.deal(D);
  assert.deepEqual([d.status, d.settlement_state, d.superseded_by, d.credit_note.state], ['note_issued', undefined, undefined, 'recorded']);
  assert.deepEqual(w.edge(I, H), before.note, 'the tracker note is as it was');
  assert.equal(w.posts.length, before.posts, 'nothing posted');
};
const snapshot = (w, I, H) => ({note: structuredClone(w.edge(I, H)), posts: w.posts.length});

// QUEUE 300's world: I owes H 250 (deal D1) and G guarantees what I owes H, up to 250, callable now.
async function queue300(opts) {
  const w = makeWorld(opts);
  const [I, H, G, S] = ['q-issuer', 'q-holder', 'q-backer', 'q-stranger'].map(h => w.person(h));
  const D1 = await w.issue(I, H, UNIT_CAP);
  const g = await w.guarantee(G, I, H, UNIT_CAP);
  return {w, I, H, G, S, D1, g};
}

test('QUEUE 300 with additional terms: the preflight warns, the debt becomes 500, and the guarantee says 250 of it is above its cap', async () => {
  const w = makeWorld();
  const [I, H, G, S] = ['a-issuer', 'a-holder', 'a-backer', 'a-stranger'].map(h => w.person(h));

  // The first note on a pair with no debt: no warning.
  const first = await w.propose(I, H, UNIT_CAP);
  await w.accept(H, first);
  await w.deliver(H, first);
  w.advance(5000);
  const plain = ok(await w.req('GET', `/deals/${first.dealId}/payment-options`, {who: I}));
  assert.deepEqual(plain.own_note, {available: true, why_not: null}, 'nothing owed yet: the own note as before');
  const tpl1 = await w.payOwn(I, first);
  assert.equal('additive_debt_warning' in tpl1 || 'additive_debt' in tpl1, false);
  const D1 = first.dealId;
  const g = await w.guarantee(G, I, H, UNIT_CAP);
  const v0 = await view(w, H, g);
  assert.deepEqual([v0.issuer_owes_creditor, v0.uncovered_owed_above_cap, v0.cap], [250, 0, 250]);
  assert.equal(v0.status_note, undefined);
  assert.doesNotMatch(v0.what_this_means, /above-cap|above the cap/);

  // H's "settlement" demand deal (payer I, payee H), as ordinary terms, as QUEUE 300 did it.
  const s = await w.propose(I, H, UNIT_CAP, {proposer: H});
  await w.accept(I, s);
  await w.deliver(H, s);
  w.advance(5000);
  const tpl = ok(await w.req('GET', `/deals/${s.dealId}/credit-note-template?bound=1`, {who: I}));
  assert.match(tpl.additive_debt_warning, /^This creates additional debt\. It does not settle an earlier note\./);
  assert.match(tpl.additive_debt_warning, /adds \+250 PC of additional debt on top of the 250 PC you already owe a-holder: you would then owe 500 PC\./);
  assert.match(tpl.additive_debt_warning, /does NOT discharge or settle the earlier claim/);
  assert.deepEqual([tpl.prior_total, tpl.total, tpl.additive_debt], [250, 500, {outstanding: 250, adds: 250, outstanding_after: 500}]);
  const opts = ok(await w.req('GET', `/deals/${s.dealId}/payment-options`, {who: I}));
  const {warning, ...amounts} = opts.own_note;
  assert.equal(warning, tpl.additive_debt_warning);
  assert.deepEqual(amounts, {available: true, why_not: null, prior_total: 250, outstanding: 250, adds: 250, total_after: 500, outstanding_after: 500});

  await w.payOwn(I, s);
  assert.equal(w.owed(I, H), 500, 'additional terms add debt, as before');
  assert.equal(w.pilot.deal(D1).status, 'note_issued');
  assert.equal(w.pilot.deal(D1).settlement_state, undefined, 'and record nothing about the earlier note');

  for (const [who, role] of [[H, 'creditor'], [I, 'issuer'], [G, 'backer']]) {
    const v = await view(w, who, g);
    assert.equal(v.your_role, role);
    assert.deepEqual([v.issuer_owes_creditor, v.uncovered_owed_above_cap, v.cap, v.remaining_cap, v.currently_covered_debt, v.callable_now], [500, 250, 250, 250, 250, 250], role);
    assert.match(v.status_note, /issuer_owes_creditor \(500 PC\) is above this guarantee's signed cap \(250 PC\).*the 250 PC above the cap is not covered by this guarantee\./, role);
    assert.match(v.what_this_means, /the 250 PC above the cap is not covered by this guarantee\. Each above-cap figure is the amount of this displayed debt above this guarantee's signed cap: arithmetic against one cap, not total uncovered debt/, role);
    assert.equal('uncovered_owed_to_you_above_cap' in v, false, role);
  }
  const outsider = await view(w, S, g);
  assert.equal(outsider.visibility, 'non_party_summary');
  for (const k of ['issuer_owes_creditor', 'uncovered_owed_above_cap', 'status_note']) assert.equal(k in outsider, false, `${k} stays with the parties`);
  assert.doesNotMatch(outsider.what_this_means, /500/);

  // A tracker that cannot be read: unknown, never 0.
  const blind = w.pilot.guarantees.view(g, H, null);
  assert.deepEqual([blind.issuer_owes_creditor, blind.uncovered_owed_above_cap], [null, null]);
});

test('a portable cover\'s later holder gets the above-cap figure for what the issuer owes it, against issuer_owes_you', async () => {
  const w = makeWorld();
  const [I, H, C, G] = ['p-issuer', 'p-holder', 'p-second', 'p-backer'].map(h => w.person(h));
  const D1 = await w.issue(I, H, 100);
  const g = await w.portable(G, I, H, D1, 60);
  await w.passOn(I, H, C, 80);                                    // C holds 80 of I's paper; H keeps 20
  const v = await view(w, C, g);
  assert.equal(v.your_role, 'holder');
  assert.deepEqual([v.issuer_owes_you, v.uncovered_owed_to_you_above_cap], [80, 20]);
  assert.deepEqual([v.issuer_owes_creditor, v.uncovered_owed_above_cap], [20, 0]);
  assert.match(v.status_note, /issuer_owes_you \(80 PC\) is above this guarantee's signed cap \(60 PC\)/);
});

test('QUEUE 300 with a rollover: no note is posted, I keeps owing 250, the deals are linked, and the guarantee stays within its cap', async () => {
  const {w, I, H, G, D1, g} = await queue300();
  const before = snapshot(w, I, H);
  const face = w.pilot.guarantees.dealFace(D1);

  const d = await w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)});
  assert.deepEqual([d.view.settlement_mode, d.view.supersedes_deal_id, d.view.rollover.state], ['rollover', D1, 'pending']);
  const inbox = w.pilot.inbox(I).respond.find(x => x.deal_id === d.dealId);
  assert.deepEqual([inbox.settlement_mode, inbox.supersedes_deal_id], ['rollover', D1]);
  await w.accept(I, d);
  await w.deliver(H, d);
  const pending = ok(await w.req('GET', `/deals/${d.dealId}`, {who: I}));
  assert.deepEqual(pending.next_actions, ['complete', 'dispute'], 'no payment by transfer is offered');
  assert.match(pending.rollover.means, /no new note is issued, and q-issuer keeps owing 250 PC/);

  // No note can be made for it, by any route.
  for (const route of ['credit-note-template', 'credit-note-template?bound=1', `transfer-template?issuer=${G.id}`]) {
    const r = await w.req('GET', `/deals/${d.dealId}/${route}`, {who: I});
    assert.deepEqual([r.status, r.body.error], [409, 'rollover_takes_no_note'], route);
  }
  const options = ok(await w.req('GET', `/deals/${d.dealId}/payment-options`, {who: I}));
  assert.deepEqual([options.settlement_mode, options.supersedes_deal_id, options.own_note, options.held_notes],
    ['rollover', D1, {available: false, why_not: 'settlement_mode_rollover'}, []]);
  // A credit note posted with the completion is refused, nothing changes, and it is no recorded payment attempt: even a
  // complete bound note the tracker would take (its signature and prior acknowledgment both verify).
  w.advance(5000);
  const timestamp = (Math.floor((w.t - 2000) / 1000)) * 1000 + 997, priorTs = w.edge(I, H).timestamp;
  const withNote = await w.req('POST', `/deals/${d.dealId}/complete`, {who: I, body: {...w.completion(I, d),
    credit_note: {total: 500, timestamp, signature: makeSig(I.pubkey, noteHex(I.pubkey, H.pubkey, 500, timestamp)),
      prior_total: 250, prior_timestamp: priorTs, prior_signature: makeSig(I.pubkey, textHex(`PA:${I.pubkey}>${H.pubkey}:250@${priorTs}->${timestamp}`))}}});
  assert.deepEqual([withNote.status, withNote.body.error, withNote.body.supersedes_deal_id], [409, 'rollover_takes_no_note', D1]);
  assert.equal(w.pilot.deal(d.dealId).status, 'delivered');
  assert.equal(w.pilot.deal(d.dealId).refused_attempts, undefined);
  untouched(w, I, H, D1, before);

  // The completion without a note: the HTTP body every client sends, less credit_note.
  w.advance(5000);
  const done = ok(await w.req('POST', `/deals/${d.dealId}/complete`, {who: I, body: w.completion(I, d)}));
  assert.equal(w.posts.length, before.posts, 'no second note is posted');
  assert.deepEqual(w.edge(I, H), before.note, 'the tracker\'s note is unchanged');
  assert.equal(w.owed(I, H), 250, 'I owes H 250, not 500');

  // The successor: rolled over, no note of its own, linked to D1, with what the tracker showed.
  assert.deepEqual([done.status, done.settlement_mode, done.supersedes_deal_id, done.credit_note], ['rolled_over', 'rollover', D1, null]);
  assert.deepEqual([done.rollover.state, done.rollover.amount, done.rollover.supersedes_terms_hash],
    ['complete', 250, w.pilot.deal(D1).agreement.terms_hash]);
  assert.deepEqual([done.rollover.claim.origin_lot, done.rollover.claim.tracker_total, done.rollover.claim.tracker_redeemed,
    done.rollover.claim.issuer_pubkey, done.rollover.claim.recipient_pubkey], [D1, 250, 0, I.pubkey, H.pubkey]);
  assert.match(done.labels.basis, new RegExp(`no note was issued for this deal: it rolls over deal ${D1}`));
  assert.ok(done.history.some(h => h.event === 'rolled_over' && h.supersedes_deal_id === D1));
  assert.ok(done.history.some(h => h.event === 'delivery_accepted' && h.rollover === true));
  assert.deepEqual(done.next_actions, []);

  // The original: still note_issued with its recorded note and lot; superseded by the successor.
  const old = ok(await w.req('GET', `/deals/${D1}`, {who: H}));
  assert.deepEqual([old.status, old.settlement_state, old.superseded_by, old.credit_note.state, old.credit_note.amount],
    ['note_issued', 'superseded', d.dealId, 'recorded', 250]);
  assert.match(old.labels.summary, new RegExp(`Deal ${d.dealId} superseded this deal's terms`));
  assert.ok(old.history.some(h => h.event === 'superseded' && h.superseded_by === d.dealId));
  assert.equal(w.pilot.guarantees.dealFace(D1), face);
  assert.equal(w.pilot.guarantees.dealFace(d.dealId), 0);
  assert.deepEqual(w.pilot.s.origin_lots[D1].slices, [{holder_id: H.id, holder_pubkey: H.pubkey, units: 250}]);

  // The guarantee: as before, within its cap.
  for (const who of [H, I, G]) {
    const v = await view(w, who, g);
    assert.deepEqual([v.issuer_owes_creditor, v.uncovered_owed_above_cap, v.remaining_cap, v.currently_covered_debt, v.callable_now], [250, 0, 250, 250, 250], who.handle);
    assert.equal(v.status_note, undefined, who.handle);
  }

  // Nothing counts a second note: not the position, the credit history, the journal, reconciliation or a restart.
  const pos = await w.pilot.publicPosition(I);
  assert.deepEqual([pos.deals.notes_issued_as_payer, pos.deals.rolled_over, pos.owes], [1, 1, 250]);
  assert.deepEqual(pos.credit_history.notes_issued, {count: 1, PC: 250});
  assert.equal(pos.evidence.repayment.owed_ever_PC, 250);
  const k = `${I.pubkey}>${H.pubkey}`;
  assert.equal(w.pilot.s.edges[k].expected_total, 250);
  assert.equal(backfillJournal(w.pilot), 0, 'the successor is never journaled as a note');
  const again = new Pilot({store: new PilotStore(w.dir), ...w.options});
  assert.equal(again.s.edges[k].expected_total, 250);
  assert.equal(again.deal(d.dealId).journal_seq, undefined);
  assert.deepEqual([again.deal(d.dealId).status, again.deal(D1).superseded_by], ['rolled_over', d.dealId]);
  for (const row of await w.pilot.reconcile()) assert.equal(row.status, 'match', JSON.stringify(row));

  // A claim is rolled over once; the successor has no note to roll over or to guarantee.
  await refused(w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)}), 'rollover_target_ineligible', 'already_superseded');
  await refused(w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(d.dealId)}), 'rollover_target_ineligible', 'no_recorded_note');
  await assert.rejects(w.offerG(G, I, H, 10, {covers: COVERS_DEALS, deals: [d.dealId]}), new RegExp(`a rollover of deal ${D1}`));
  await assert.rejects(w.offerG(G, I, H, 10, {protocol: GUARANTEE_PROTOCOL_V2, scope: 'current_holder_of_deal', origin_deal_id: d.dealId,
    covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'}), new RegExp(`name deal ${D1}`));
  const onOld = await w.guarantee(G, I, H, 10, {covers: COVERS_DEALS, deals: [D1]});
  assert.equal((await view(w, H, onOld)).currently_covered_debt, 10, 'the superseded deal still carries its note for cover');
  await refused(w.completeRollover(I, d), 'wrong_state');

  // New work on the pair still adds debt, and still warns.
  const more = await w.propose(I, H, 10);
  await w.accept(H, more);
  await w.deliver(H, more);
  w.advance(5000);
  assert.match((await w.pilot.noteTemplate(I, more.dealId, {bound: true})).additive_debt_warning, /\+10 PC of additional debt on top of the 250 PC/);
});

test('the terms: discharge is unavailable, conflicting or unknown settlement fields are refused, and only the whole claim of the same payer and payee is named', async () => {
  const {w, I, H, S, D1} = await queue300();
  const count = () => Object.keys(w.pilot.s.deals).length;
  const before = count();
  const ask = extra => w.propose(I, H, UNIT_CAP, {proposer: H, extra});
  await assert.rejects(ask({settlement_mode: 'discharge', supersedes_deal_id: D1}), e => e.code === 'settlement_mode_unavailable' && e.status === 409);
  await assert.rejects(ask({supersedes_deal_id: D1}), e => e.code === 'settlement_intent_conflict' && e.status === 409);
  await refused(ask({settlement_mode: 'additional', supersedes_deal_id: D1}), 'settlement_intent_conflict');
  await refused(ask({settlement_mode: 'netting', supersedes_deal_id: D1}), 'invalid_terms');
  await refused(ask({settlement_mode: 'rollover'}), 'invalid_terms');
  await refused(ask({settlement_mode: 'rollover', supersedes_deal_id: 'vd_x'}), 'invalid_terms');
  await assert.rejects(w.propose(I, H, 100, {proposer: H, extra: w.rollover(D1)}), /price\.amount must be 250/);
  await refused(w.propose(I, H, 300, {proposer: H, extra: w.rollover(D1)}), 'invalid_terms');
  await refused(ask(w.rollover(D1, {payment_issuer: {id: S.id, pubkey: S.pubkey}})), 'settlement_intent_conflict');
  // Not between these two (reversed, another pair, unknown): one message, which says nothing about other people's deals.
  const X = w.person('t-other');
  const elsewhere = await w.issue(X, H, UNIT_CAP);
  const messages = [];
  for (const promise of [w.propose(H, I, UNIT_CAP, {extra: w.rollover(D1)}), w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(elsewhere)}),
    w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover('vd_' + 'f'.repeat(16))})]) {
    await assert.rejects(promise, e => { assert.equal(e.code, 'invalid_terms'); messages.push(e.message.replace(/vd_[0-9a-f]{16}/g, 'vd_')); return true; });
  }
  assert.equal(new Set(messages.slice(1)).size, 1, messages.join('\n'));
  // A deal agreed but with no note yet.
  const open = await w.propose(I, H, 40);
  await w.accept(H, open);
  await refused(w.propose(I, H, 40, {proposer: H, extra: w.rollover(open.dealId)}), 'rollover_target_ineligible', 'no_recorded_note');
  assert.equal(count(), before + 2, 'only the two setup deals were made: every refusal recorded nothing');
  // An explicit additional is every deal before it.
  const plain = await ask({settlement_mode: 'additional'});
  assert.equal(plain.view.settlement_mode, undefined);
});

test('a payee never agrees to a rollover unawares: its acceptance must say settlement_mode "rollover", and a stated intent must match the terms', async () => {
  const {w, I, H, D1} = await queue300();
  // I (the payer) proposes; H, the payee, would do new work for no new note.
  const d = await w.propose(I, H, UNIT_CAP, {extra: w.rollover(D1)});
  const old = await w.req('POST', `/deals/${d.dealId}/accept`, {who: H, body: {terms_hash: d.termsHash, signature: signStmt(H, statements.accept(d.termsHash))}});
  assert.deepEqual([old.status, old.body.error, old.body.settlement_mode], [409, 'settlement_intent_conflict', 'rollover'], 'a client that does not know rollover');
  assert.match(old.body.message, /you are not paid with a new note .* send settlement_mode "rollover" with your acceptance/);
  await refused(w.accept(H, d, {settlement_mode: 'additional'}), 'settlement_intent_conflict');
  assert.equal(w.pilot.deal(d.dealId).status, 'open');
  const agreed = ok(await w.req('POST', `/deals/${d.dealId}/accept`, {who: H, body: {terms_hash: d.termsHash, settlement_mode: 'rollover',
    signature: signStmt(H, statements.accept(d.termsHash))}}));
  assert.equal(agreed.status, 'agreed');
  await w.deliver(H, d);
  assert.equal((await w.completeRollover(I, d)).status, 'rolled_over');
  // Ordinary terms are accepted as before, with or without saying "additional"; saying "rollover" of them is a conflict.
  const plain = await w.propose(I, H, 5);
  await refused(w.accept(H, plain, {settlement_mode: 'rollover'}), 'settlement_intent_conflict');
  await w.accept(H, plain, {settlement_mode: 'additional'});
});

test('a claim that moved, wholly or in part, is not rolled over: before the offer, while a transfer is under way, or after the agreement', async () => {
  {
    const {w, I, H, D1} = await queue300();
    const C = w.person('m-third');
    await w.passOn(I, H, C, 100);
    await refused(w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)}), 'rollover_target_ineligible', 'claim_not_held');
    await refused(w.propose(I, C, UNIT_CAP, {proposer: C, extra: w.rollover(D1)}), 'invalid_terms');   // not the original holder
  }
  {
    const {w, I, H, D1} = await queue300();
    const C = w.person('m-fourth');
    const pay = await w.propose(H, C, 100);
    await w.accept(C, pay);
    await w.deliver(C, pay);
    const live = await w.payStart(I, H, pay);                     // collecting: it can still apply
    await refused(w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)}), 'rollover_target_ineligible', 'transfer_in_progress');
    await w.payFinish(I, C, live);
    await refused(w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)}), 'rollover_target_ineligible', 'claim_not_held');
  }
  const {w, I, H, G, D1, g} = await queue300();
  const C = w.person('m-late');
  const d = await w.agreedRollover(I, H, D1);
  await w.passOn(I, H, C, 50);                                    // H moves part of it after agreeing
  const before = snapshot(w, I, H);
  await refused(w.completeRollover(I, d), 'rollover_target_ineligible', 'claim_not_held');
  untouched(w, I, H, D1, before);
  assert.equal(w.pilot.deal(d.dealId).status, 'delivered');
  assert.equal(w.pilot.deal(d.dealId).completion, undefined);
  assert.equal((await view(w, G, g)).issuer_owes_creditor, 200);
});

test('a claim redeemed in part, or one the tracker and Valun do not agree on, or with a redemption under way, is not rolled over', async () => {
  {
    const {w, I, H, D1} = await queue300();
    w.edges.set(`${I.pubkey}>${H.pubkey}`, {...w.edge(I, H), amount_redeemed: '50'});
    await refused(w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)}), 'rollover_target_ineligible', 'claim_not_held');
  }
  for (const tamper of [n => ({...n, amount_collected: '300'}), n => ({...n, signature: '02' + '1'.repeat(128)})]) {
    const {w, I, H, D1} = await queue300();
    const d = await w.agreedRollover(I, H, D1);
    w.edges.set(`${I.pubkey}>${H.pubkey}`, tamper(w.edge(I, H)));          // the tracker moved without Valun
    const before = snapshot(w, I, H);
    await assert.rejects(w.completeRollover(I, d), e => e.code === 'rollover_target_ineligible' && e.extra.reason === 'not_reconciled' && e.extra.retry_after_ms === 60000);
    untouched(w, I, H, D1, before);
  }
  const {w, I, H, D1} = await queue300();
  const d = await w.agreedRollover(I, H, D1);
  w.pilot.noteRedemptionBuild({tx_id: 'tx1', issuer_id: I.id, creditor_id: H.id, tracker_box_id: BOX});
  await refused(w.completeRollover(I, d), 'rollover_target_ineligible', 'redemption_in_flight');
  w.pilot.endRedemptionBuild('tx1');
  assert.equal((await w.completeRollover(I, d)).status, 'rolled_over');
});

test('nor while a payment of it has an unresolved outcome, a set-off of it is collecting, or a note on the pair is still being recorded', async () => {
  {
    // A payment with H's claim on I whose tracker read-back shows only half of it: H's edge reads unchanged.
    const {w, I, H, D1} = await queue300();
    const C = w.person('u-third');
    const d = await w.agreedRollover(I, H, D1);
    const pay = await w.propose(H, C, 50);
    await w.accept(C, pay);
    await w.deliver(C, pay);
    const live = await w.payStart(I, H, pay);
    w.faults.halfTransfer = true;
    await w.payFinish(I, C, live).catch(() => null);
    assert.ok(['inconsistent', 'outcome_unknown'].includes(w.pilot.transfer(live.transferId).state), w.pilot.transfer(live.transferId).state);
    const before = snapshot(w, I, H);
    await refused(w.completeRollover(I, d), 'rollover_target_ineligible', 'not_reconciled');
    untouched(w, I, H, D1, before);
  }
  {
    const {w, I, H, D1} = await queue300();
    const d = await w.agreedRollover(I, H, D1);
    w.pilot.s.setoffs.vs_0000000000000001 = {id: 'vs_0000000000000001', kind: 'setoff', state: 'collecting', expires_at: iso(w.t + HOUR), members: [I.id, H.id],
      edges: [{edge: `${I.pubkey}>${H.pubkey}`, decrease: 10, issuer: {id: I.id, pubkey: I.pubkey}, recipient: {id: H.id, pubkey: H.pubkey}, slots: {}}], history: []};
    await refused(w.completeRollover(I, d), 'rollover_target_ineligible', 'setoff_in_progress');
    delete w.pilot.s.setoffs.vs_0000000000000001;
    assert.equal((await w.completeRollover(I, d)).status, 'rolled_over');
  }
  const {w, I, H, D1} = await queue300();
  const d = await w.agreedRollover(I, H, D1);
  const more = await w.propose(I, H, 10);
  await w.accept(H, more);
  await w.deliver(H, more);
  w.faults.postsFail = true;
  await assert.rejects(w.payOwn(I, more), /tracker unreachable/);
  assert.equal(w.pilot.deal(more.dealId).status, 'issuing_note', 'written ahead, not confirmed');
  await refused(w.completeRollover(I, d), 'rollover_target_ineligible', 'note_in_progress');
});

test('a claim a guarantee call claims, or backers paid, is not rolled over', async () => {
  {
    // A floating call: open, then honored (held for the backer).
    const {w, I, H, G, D1, g} = await queue300();
    const d = await w.agreedRollover(I, H, D1);
    const callId = await w.call(H, g, 100);
    await refused(w.completeRollover(I, d), 'rollover_target_ineligible', 'open_call');
    await w.honor(G, g, callId, 100);
    await refused(w.completeRollover(I, d), 'rollover_target_ineligible', 'held_for_backers');
    assert.equal(w.pilot.deal(D1).settlement_state, undefined);
    assert.equal(w.owed(I, H), 250);
  }
  {
    // A portable call claims units of the deal itself.
    const w = makeWorld();
    const [I, H, G] = ['c-issuer', 'c-holder', 'c-backer'].map(h => w.person(h));
    const D1 = await w.issue(I, H, UNIT_CAP);
    const p = await w.portable(G, I, H, D1, 100);
    await w.call(H, p, 40);
    await refused(w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)}), 'rollover_target_ineligible', 'claim_called');
  }
  // A deal-scoped guarantee with no call does not stand in the way, and keeps covering the superseded deal.
  const w = makeWorld();
  const [I, H, G] = ['s-issuer', 's-holder', 's-backer'].map(h => w.person(h));
  const D1 = await w.issue(I, H, UNIT_CAP);
  const scoped = await w.guarantee(G, I, H, 200, {covers: COVERS_DEALS, deals: [D1]});
  const portable = await w.portable(G, I, H, D1, 150);
  await w.completeRollover(I, await w.agreedRollover(I, H, D1));
  const v = await view(w, H, scoped);
  assert.deepEqual([v.deals, v.currently_covered_debt, v.issuer_owes_creditor, v.uncovered_owed_above_cap], [[D1], 200, 250, 50]);
  const pv = await view(w, H, portable);
  assert.deepEqual([pv.origin_deal_id, pv.your_covered_units, pv.expires_at], [D1, 150, portable.terms.expires_at], 'its scope and expiry are as signed');
});

test('a rotated key freezes the claim, and one rollover of a deal is agreed at a time', async () => {
  {
    const {w, I, H, D1} = await queue300();
    H.past_pubkeys = [{pubkey: H.pubkey}];
    H.pubkey = '02' + hex(32);
    await refused(w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)}), 'rollover_target_ineligible', 'frozen_key');
  }
  const {w, I, H, D1} = await queue300();
  const one = await w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)});
  const two = await w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)});   // two open offers reserve nothing
  await w.accept(I, one);
  await refused(w.accept(I, two), 'rollover_target_ineligible', 'rollover_pending');
  await refused(w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)}), 'rollover_target_ineligible', 'rollover_pending');
  await w.deliver(H, one);
  await w.pilot.dispute(I, one.dealId, {terms_hash: one.termsHash, deliverable_sha256: one.deliverableSha, reason: 'not agreed',
    signature: signStmt(I, statements.dispute(one.termsHash, one.deliverableSha, 'not agreed'))});
  assert.equal((await w.pilot.dealFor(I, one.dealId)).rollover.state, 'ended');
  await w.accept(I, two);
  await w.deliver(H, two);
  assert.equal((await w.completeRollover(I, two)).status, 'rolled_over');
  assert.equal(w.pilot.deal(D1).superseded_by, two.dealId);
});

test('an expired, undelivered rollover leaves the claim as it was and frees it', async () => {
  const {w, I, H, D1} = await queue300();
  const d = await w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)});
  await w.accept(I, d);
  w.advance(10 * DAY);                                            // past deliver_by and its grace period
  assert.equal(w.pilot.sweep(w.pilot.deal(d.dealId)).status, 'expired_undelivered');
  assert.equal(w.pilot.deal(D1).settlement_state, undefined);
  const next = await w.agreedRollover(I, H, D1);
  assert.equal((await w.completeRollover(I, next)).status, 'rolled_over');
});

test('a rollover adds nothing to any limit; the owner card says what it does; an owner reviewing deliveries blocks it', async () => {
  const {w, I, H, D1} = await queue300();
  I.mandate.max_issue_outstanding = 250;                          // I is at its limit
  H.mandate.max_accept_per_issuer = 250;
  await refused(w.propose(I, H, 1), 'mandate_exceeded');
  const d = await w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)});
  await w.accept(I, d);
  const ledger = await w.pilot.ledger();
  assert.deepEqual([w.pilot.exposure(I, ledger, {asRole: 'payer'}).committed, w.pilot.claimsHeld(H, ledger).committed], [0, 0]);
  const checks = w.pilot.deal(d.dealId).acceptance.mandate_check.checks;
  assert.deepEqual(checks.find(c => c.rule === 'max_issue_outstanding'), {rule: 'max_issue_outstanding', owed_on_tracker: 250, committed: 0, reserved: 0,
    this_deal: 0, rollover: true, limit: 250});
  assert.deepEqual(d.view.next_actions, ['withdraw', 'wait_for_counterparty']);

  // The owner turns Review deliveries on after the agreement: completion is refused, and the view offers only a dispute.
  await w.deliver(H, d);
  I.mandate.review_deliveries = true;
  await assert.rejects(w.completeRollover(I, d), e => e.code === 'mandate_exceeded' && e.extra.rule === 'review_deliveries');
  assert.deepEqual((await w.pilot.dealFor(I, d.dealId)).next_actions, ['dispute']);
  assert.equal(w.pilot.deal(D1).settlement_state, undefined);
  I.mandate.review_deliveries = false;
  assert.equal((await w.completeRollover(I, d)).status, 'rolled_over');

  // At the offer or the acceptance, the payer's review refuses it (the other side learns only that it cannot).
  const D2 = await w.issue(H, I, 5);                              // the other direction, so a second claim exists
  H.mandate.review_deliveries = true;
  await assert.rejects(w.propose(H, I, 5, {extra: w.rollover(D2)}), e => e.code === 'mandate_exceeded' && e.extra.rule === 'review_deliveries');
  const offered = await w.propose(H, I, 5, {proposer: I, extra: w.rollover(D2)});
  await refused(w.accept(H, offered), 'mandate_exceeded');
  // The payee's budget check of the offer: decline, with neither the rule nor the private setting named.
  H.mandate.public_card = true;
  const check = ok(await w.req('GET', `/participants/${H.id}/check?amount=5&payee=${I.id}&deal=${offered.dealId}`, {who: I}));
  assert.deepEqual([check.payer_side.verdict, check.payer_side.rule], ['decline', null], JSON.stringify(check));
  assert.equal(check.payer_side.reasons[0], 'It cannot agree to this rollover as things stand.');
  assert.doesNotMatch(JSON.stringify(check), /review/i);
  H.mandate.review_deliveries = false;
  const open = ok(await w.req('GET', `/participants/${H.id}/check?amount=5&payee=${I.id}&deal=${offered.dealId}`, {who: I}));
  assert.equal(open.payer_side.verdict, 'accept', JSON.stringify(open));
  assert.match(open.payer_side.reasons.join(' '), /is a rollover, which adds no debt/);
});

test('a rollover held for its owner says no note is signed, and the approval checks the claim again', async () => {
  const w = makeWorld();
  const I = w.person('o-issuer'), H = w.person('o-holder');
  const D1 = await w.issue(I, H, UNIT_CAP);
  I.mandate.approve_above = 0;
  const d = await w.propose(I, H, UNIT_CAP, {proposer: H, extra: w.rollover(D1)});
  const r = await w.accept(I, d);
  assert.equal(r.status, 'accepted_awaiting_owner');
  const approval = Object.values(w.pilot.s.approvals).find(a => a.deal_id === d.dealId && a.state === 'pending');
  const card = w.pilot.approvalView(approval, I);
  const words = Object.values(card.effect).join(' ');
  assert.match(words, new RegExp(`these terms replace deal ${D1}'s \\(a rollover\\): no note is signed or sent to the tracker`));
  assert.match(words, /a rollover adds no debt/);
  assert.match(words, /Nothing of it ever reaches the tracker/);
  assert.doesNotMatch(words, /signs a note|counts against your agent's limits/);
  // The claim moves while it waits: the owner's approval is refused, and it stays pending.
  const C = w.person('o-third');
  await w.passOn(I, H, C, 10);
  await refused(w.pilot.decideApproval(I, approval.id, {decision: 'approve'}), 'rollover_target_ineligible', 'claim_not_held');
  assert.equal(w.pilot.s.approvals[approval.id].state, 'pending');
});

test('circulation off: no rollover, and the note template keeps v15\'s fields whatever is owed', async () => {
  const w = makeWorld({circulation: 'off'});
  const I = w.person('f-issuer'), H = w.person('f-holder');
  const first = await w.propose(I, H, 20);
  await w.accept(H, first);
  await w.deliver(H, first);
  w.advance(5000);
  const tpl = await w.pilot.noteTemplate(I, first.dealId);
  await w.pilot.complete(I, first.dealId, {...w.completion(I, first), credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(I.pubkey, tpl.message_hex)}});
  assert.equal(w.pilot.deal(first.dealId).status, 'note_issued');
  await refused(w.propose(I, H, 20, {proposer: H, extra: w.rollover(first.dealId)}), 'settlement_mode_unavailable');
  const next = await w.propose(I, H, 20);
  await w.accept(H, next);
  await w.deliver(H, next);
  w.advance(5000);
  assert.equal('additive_debt_warning' in await w.pilot.noteTemplate(I, next.dealId), false);
});
