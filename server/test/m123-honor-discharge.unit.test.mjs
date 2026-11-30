// M-123/M-124: honor notes settle by signed bilateral discharge and carry signed origin receipts,
// including legacy lots, offerees and later holders.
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
import {ensureHonorCallLot, previewHolderLots} from '../lib/pilot/lots.mjs';
import {receiptDisclosureOf} from '../lib/pilot/receipts.mjs';
import {appendEntries} from '../lib/pilot/journal.mjs';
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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-m123-'));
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
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff', 'subrogation'], at: iso(t)}};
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
  const guarantee = async (backer, issuer, creditor, cap, more = {}) => {
    const tm = {protocol: GUARANTEE_PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, guarantee_id: 'vg_' + hex(8), nonce: hex(16),
      backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey}, creditor: {id: creditor.id, pubkey: creditor.pubkey},
      cap: {amount: cap, unit: pilot.unit}, covers: COVERS, due_at: iso(t - 60_000), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: '', ...more};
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
    const r = await fetch(`${await listen()}${route}`, {method, headers: {...(token ? {authorization: `Bearer ${token}`, 'x-valun-features': 'consents/1;roles=setoff,issuer,creditor,subrogation'} : {}), ...(body ? {'content-type': 'application/json'} : {})},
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

async function honoredWorld({honor = true} = {}) {
  const w = makeWorld(), [I, B, C, G, D] = ['issuer', 'buyer', 'holder', 'backer', 'stranger'].map(w.person);
  const origin = await w.issue(I, B, OWED);
  const g = await w.guarantee(G, I, B, OWED, {protocol: GUARANTEE_PROTOCOL_V2, scope: 'current_holder_of_deal',
    origin_deal_id: origin, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'});
  await w.passOn(I, B, C, OWED);
  const cid = await w.callG(C, g, OWED);
  if (honor) await w.honor(G, g, cid);
  return Object.assign(w, {I, B, C, G, D, g, cid, c: g.calls.find(c => c.id === cid), origin});
}

// Check the honor's signed origin as a recipient can: its guarantee, caller, call and honor bind to the
// original note, without inventing a bilateral deal agreement for the guarantee payment.
function assertHonorReceipt(w, receipt) {
  const {g, c, C, G} = w, {honor, issuance} = receipt.origin;
  assert.equal(receipt.complete, true);
  assert.equal(receipt.origin.agreement, null);
  assert.deepEqual(receipt.server_attestation.undisclosed, []);
  assert.deepEqual(honor, {
    guarantee: {terms: g.terms, terms_hash: g.terms_hash, offer_signature: g.offer.signature, accept_signature: g.acceptance.signature},
    call_id: c.id, amount: c.amount, caller: {id: C.id, pubkey: C.pubkey},
    call_signature: c.signature, honor_signature: c.honor_signature,
  });
  const h = termsHash(honor.guarantee.terms);
  assert.equal(h, honor.guarantee.terms_hash);
  assert.equal(verifyMock(honor.guarantee.terms.backer.pubkey, textHex(guaranteeStatements.offer(h)), honor.guarantee.offer_signature), true);
  assert.equal(verifyMock(honor.guarantee.terms.creditor.pubkey, textHex(guaranteeStatements.accept(h)), honor.guarantee.accept_signature), true);
  assert.equal(verifyMock(honor.caller.pubkey, textHex(guaranteeStatements.call(h, honor.call_id, honor.amount)), honor.call_signature), true);
  assert.equal(verifyMock(G.pubkey, textHex(guaranteeStatements.honor(h, honor.call_id, honor.amount)), honor.honor_signature), true);
  assert.deepEqual(issuance, {issuer_pubkey: G.pubkey, recipient_pubkey: C.pubkey, total: Number(c.tracker_note.amount_collected),
    timestamp: c.tracker_note.timestamp, signature: c.tracker_note.signature, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION});
  assert.equal(verifyMock(issuance.issuer_pubkey, noteHex(issuance.issuer_pubkey, issuance.recipient_pubkey, issuance.total, issuance.timestamp), issuance.signature), true);
  assert.deepEqual(receipt.slice, {lot_id: c.id, origin_deal_id: null, origin_call_id: c.id, amount: OWED, unit: w.pilot.unit});
}

for (const legacy of [false, true]) test(`M-124: caller/backer honor receipts and consented offeree proofs (legacy: ${legacy})`, async () => {
  const w = await honoredWorld(), {I, B, C, G, D, g, cid} = w;
  if (legacy) {
    const lot = w.pilot.s.origin_lots[cid];
    delete w.pilot.s.origin_lots[cid];
    lot.lot_id = `seq_${lot.created_seq}`;
    delete lot.origin_call_id; delete lot.origin_guarantee_id;
    w.pilot.s.origin_lots[lot.lot_id] = lot;
    assert.equal(ensureHonorCallLot(w.pilot, cid)?.origin_call_id, cid, 'restore the pre-Wave-22 anonymous honor lot');
  }
  const route = `/deals/${cid}/receipt?holder=${C.id}`, receiptUrl = `/pilot/v1${route}`;
  for (const who of [C, G]) {
    assertHonorReceipt(w, ok(await w.req('GET', route, {who})));
    const guarantee = ok(await w.req('GET', `/guarantees/${g.id}`, {who}));
    assert.equal(guarantee.calls[0].honor_receipt_url, receiptUrl, 'both parties get the calling holder\'s receipt URL');
  }
  const issuerView = ok(await w.req('GET', `/guarantees/${g.id}`, {who: I}));
  assert.equal(Object.hasOwn(issuerView.calls[0], 'honor_receipt_url'), false, 'the portable issuer does not see the honor note signature');
  for (const who of [I, B, D, null]) {
    const r = await w.req('GET', route, {who});
    assert.deepEqual([r.status, r.body], [404, NOT_FOUND]);
  }

  const offered = await w.propose(C, D, OWED, {extra: {payment_issuer: {id: G.id, pubkey: G.pubkey}}});
  const view = ok(await w.req('GET', `/deals/${offered.dealId}`, {who: D}));
  const pointer = view.payment_issuer.note_receipt;
  assert.deepEqual([pointer.holder.id, pointer.issuer.id, pointer.offered_units, pointer.units_without_receipt], [C.id, G.id, OWED, 0]);
  assert.deepEqual(pointer.receipts, [{origin_deal_id: null, origin_call_id: cid, units: OWED, receipt_url: receiptUrl}]);
  const offeree = ok(await w.req('GET', pointer.receipts[0].receipt_url.slice('/pilot/v1'.length), {who: D}));
  assert.equal(offeree.complete, false);
  assert.deepEqual([offeree.origin.agreement, offeree.origin.honor], [null, null]);
  assert.equal(offeree.server_attestation.access, 'offeree');
  assert.deepEqual(offeree.server_attestation.undisclosed, ['origin.honor']);
  assert.deepEqual(offeree.origin.issuance, ok(await w.req('GET', route, {who: C})).origin.issuance);
  noneOf(JSON.stringify(offeree), [g.terms_hash, w.c.signature, w.c.honor_signature], 'the private honor proof is withheld');

  // C's signed offer supplies C's consent. Only the backer needs to opt in; I and B remain at parties.
  w.pilot.setMandate(G, {receipt_disclosure: 'offerees'});
  assertHonorReceipt(w, ok(await w.req('GET', route, {who: D})));
  const anonymous = await w.req('GET', route);
  assert.deepEqual([anonymous.status, anonymous.body], [404, NOT_FOUND]);
  w.pilot.setMandate(C, {receipt_disclosure: 'public'});
  const publicReceipt = ok(await w.req('GET', route));
  assert.equal(publicReceipt.complete, false, 'offerees permission does not publish the backer\'s honor proof');
  assert.equal(publicReceipt.origin.honor, null);
  w.pilot.setMandate(G, {receipt_disclosure: 'public'});
  const privateGuarantee = ok(await w.req('GET', route));
  assert.equal(privateGuarantee.complete, false, 'an anonymous reader also needs disclosure of the nested guarantee');
  assert.equal(privateGuarantee.origin.honor, null);
  assert.deepEqual(privateGuarantee.server_attestation.undisclosed, ['origin.honor']);
  assert.deepEqual(privateGuarantee.origin.issuance, offeree.origin.issuance);
  for (const who of [I, B]) w.pilot.setMandate(who, {receipt_disclosure: 'public'});
  assertHonorReceipt(w, ok(await w.req('GET', route)));
});

// M-127 (QUEUE 456; #272 scope addendum, QUEUE 463(a)/464). On the live 388 chain the backer G allowed 'offerees', and
// the caller C and the later holder D kept the default 'parties'. C's offer to D carried G's honor proof (C's signed offer
// is C's consent), but once C's transfer passed the note to D, D's own receipt and the one D's offeree E reads withheld it
// (origin.honor null, incomplete): C's consent was asked for again, though C's signed transfer of the slice gave it.
test('M-127: once C passes G\'s honor note on to D, D (holder) and D\'s offeree E need only the backer\'s offerees consent; an anonymous reader still needs every signer\'s public', async () => {
  const w = await honoredWorld(), {I, B, C, G, D, g, c, cid} = w;
  const E = w.person('next-payee');
  await w.passOn(G, C, D, OWED);
  assert.deepEqual([w.owed(G, C), w.owed(G, D)], [0, OWED]);
  const route = `/deals/${cid}/receipt?holder=${D.id}`, receiptUrl = `/pilot/v1${route}`;
  // D offers G's honor note on to E (payment_issuer G, open): E's deal view points at D's receipt of the honor lot.
  const onward = await w.propose(D, E, OWED, {extra: {payment_issuer: {id: G.id, pubkey: G.pubkey}}});
  const pointer = ok(await w.req('GET', `/deals/${onward.dealId}`, {who: E})).payment_issuer.note_receipt;
  assert.deepEqual([pointer.holder.id, pointer.issuer.id, pointer.offered_units, pointer.units_without_receipt], [D.id, G.id, OWED, 0]);
  assert.deepEqual(pointer.receipts, [{origin_deal_id: null, origin_call_id: cid, units: OWED, receipt_url: receiptUrl}]);
  const readers = [[D, 'holder'], [E, 'offeree']];

  // Everyone at the default 'parties': G's own choice still withholds its honor proof from the later holder and its offeree.
  for (const [who, access] of readers) {
    const r = ok(await w.req('GET', route, {who}));
    assert.equal(r.complete, false, `${who.handle}: incomplete`);
    assert.deepEqual([r.holder.id, r.slice.amount, r.server_attestation.access], [D.id, OWED, access], who.handle);
    assert.deepEqual([r.origin.agreement, r.origin.honor], [null, null], who.handle);
    assert.deepEqual(r.server_attestation.undisclosed, ['origin.honor'], who.handle);
    assert.equal(r.origin.issuance.issuer_pubkey, G.pubkey, `${who.handle}: the holder and an offeree always get the issuer's note (M-115)`);
    noneOf(JSON.stringify(r), [g.terms_hash, c.signature, c.honor_signature], `${who.handle}: the private honor proof is withheld`);
  }

  // G allows offerees; C (the caller, who passed the slice on), D, I and B stay at 'parties': the later holder and its
  // offeree get the whole proof, as D got it as C's offeree (the M-124 test above).
  w.pilot.setMandate(G, {receipt_disclosure: 'offerees'});
  assert.deepEqual([G, C, D, I, B].map(p => receiptDisclosureOf(w.pilot, p.id)), ['offerees', 'parties', 'parties', 'parties', 'parties']);
  for (const [who, access] of readers) {
    const r = ok(await w.req('GET', route, {who}));
    assertHonorReceipt(w, r);
    assert.deepEqual([r.holder.id, r.holder.pubkey, r.server_attestation.access], [D.id, D.pubkey, access], who.handle);
  }
  // The caller no longer holds the slice, and is no offeree of D's: D's receipt is not C's to read.
  assert.deepEqual(Object.values(await w.req('GET', route, {who: C})), [404, NOT_FOUND]);

  // An anonymous reader: D's own 'public' opens D's receipt to anyone, and the honor proof stays withheld until the caller
  // C, the backer G and the nested guarantee's issuer I and creditor B all allow 'public'.
  assert.deepEqual(Object.values(await w.req('GET', route)), [404, NOT_FOUND]);
  w.pilot.setMandate(D, {receipt_disclosure: 'public'});
  const anonymous = async () => {
    const r = ok(await w.req('GET', route));
    assert.deepEqual([r.holder.id, r.server_attestation.access], [D.id, 'public']);
    return r;
  };
  for (const [who, level] of [[null, null], [G, 'public']]) {
    if (who) w.pilot.setMandate(who, {receipt_disclosure: level});
    const r = await anonymous();
    assert.deepEqual([r.complete, r.origin.honor, r.origin.issuance], [false, null, null], `the caller C is at parties (G: ${receiptDisclosureOf(w.pilot, G.id)})`);
    assert.deepEqual(r.server_attestation.undisclosed, ['origin.honor', 'origin.issuance']);
    noneOf(JSON.stringify(r), [g.terms_hash, c.signature, c.honor_signature], 'nothing of the honor proof');
  }
  w.pilot.setMandate(C, {receipt_disclosure: 'public'});
  const nested = await anonymous();
  assert.deepEqual([nested.complete, nested.origin.honor], [false, null], 'the nested guarantee needs I\'s and B\'s public too');
  assert.deepEqual(nested.server_attestation.undisclosed, ['origin.honor']);
  assert.equal(nested.origin.issuance.issuer_pubkey, G.pubkey);
  for (const who of [I, B]) w.pilot.setMandate(who, {receipt_disclosure: 'public'});
  assertHonorReceipt(w, await anonymous());
});

async function subrogate(w) {
  const tr = Object.values(w.pilot.s.transfers).find(t => t.subrogation?.call_id === w.cid);
  assert.ok(tr, 'honor opens the subrogation of I\'s claim from C to G');
  for (const who of [w.G, w.I, w.C]) {
    const item = (await w.poll(who)).consents.find(c => c.id === tr.id);
    assert.ok(item);
    const signatures = {};
    for (const edge of item.edges) for (const slot of edge.slots) {
      if (!edge.signed_by_you.includes(slot)) {
        const key = `${edge.edge}:${slot}`;
        signatures[key] = makeSig(who.pubkey, tr.messages[key]);
      }
    }
    await w.pilot.submitConsent(who, tr.id, {signatures});
  }
  assert.equal(tr.state, 'applied');
  assert.deepEqual([w.owed(w.I, w.C), w.owed(w.I, w.G), w.c.subrogated_amount], [0, OWED, OWED]);
}

test('QUEUE 452a / 454: portable call, honor, subrogation, I -> G discharge, then C -> G honor discharge to 0/0 and structured receipts', async () => {
  const w = await honoredWorld(), {I, C, G, D, g, cid, c} = w;
  const lot = w.pilot.s.origin_lots[cid];
  assert.deepEqual([lot.lot_id, lot.origin_deal_id, lot.origin_call_id, lot.origin_guarantee_id, lot.face], [cid, null, cid, g.id, OWED]);
  assert.deepEqual(previewHolderLots(w.pilot, {issuerPubkey: G.pubkey, holderId: C.id, amount: OWED}),
    [{lot_id: cid, origin_deal_id: null, origin_call_id: cid, units: OWED}]);
  const live = ok(await w.req('GET', `/deals/${cid}/receipt?holder=${C.id}`, {who: C}));
  assert.equal(live.slice.amount, OWED);
  assert.equal(live.origin.issuance.issuer_pubkey, G.pubkey);
  assert.deepEqual((await w.req('GET', `/deals/${cid}/receipt?holder=${C.id}`, {who: D})).body, NOT_FOUND);
  await subrogate(w);
  const recourse = await w.agreed(G, I, w.origin, OWED, {proposer: G});
  await w.discharged(G, I, recourse);
  assert.deepEqual([w.owed(I, G), w.owed(G, I)], [0, 0]);

  const work = await w.agreed(C, G, cid, OWED, {proposer: C});
  const vs = await w.discharged(C, G, work);
  assert.deepEqual([w.owed(G, C), w.owed(C, G), c.settlement_state, c.discharged_amount], [0, 0, 'discharged', OWED]);
  for (const who of [C, G]) {
    const dv = ok(await w.req('GET', `/deals/${work.dealId}`, {who}));
    assert.deepEqual([dv.settlement_state, dv.discharged_amount, dv.discharged_setoff_id], ['discharged', OWED, vs], 'M-128: discharging deal surfaces top-level settlement_state');
  }
  assert.equal(c.discharged_by_deal_id, work.dealId);
  assert.deepEqual(c.discharges.map(x => [x.deal_id, x.setoff_id, x.amount]), [[work.dealId, vs, OWED]]);
  for (const who of [C, G, I, D]) {
    const r = await w.req('GET', `/deals/${cid}/receipt?holder=${C.id}`, {who});
    assert.deepEqual([r.status, r.body.error, r.body.settlement_state, r.body.discharged_amount, r.body.discharged_setoff_id,
      r.body.movable_units, r.body.guarantee_id, r.body.call_id], [409, 'note_discharged', 'discharged', OWED, vs, 0, g.id, cid]);
    noneOf(JSON.stringify(r.body), [work.dealId], 'receipt does not expose discharge agreement');
  }
  assert.deepEqual((await w.req('GET', `/deals/${cid}/receipt?holder=${C.id}`)).body, NOT_FOUND);
  C.mandate.receipt_disclosure = 'public';
  assert.equal((await w.req('GET', `/deals/${cid}/receipt?holder=${C.id}`)).status, 409);
  for (const who of [G, C, I]) {
    const cv = (await cover(w, who, g)).calls.find(x => x.call_id === cid);
    assert.deepEqual([cv.settlement_state, cv.discharged_amount, cv.discharged_setoff_id], ['discharged', OWED, vs]);
    assert.equal(cv.discharged_by_deal_id, who === I ? undefined : work.dealId);
  }
  assert.equal((await cover(w, D, g)).honor_discharged, OWED);
  for (const row of await w.pilot.reconcile()) assert.equal(row.status, 'match');
  const again = new Pilot({store: new PilotStore(w.dir), ...w.options});
  assert.equal(again.s.guarantees[g.id].calls[0].discharged_amount, OWED);
  again.dischargeApplied(again.s.setoffs[vs]);
  assert.equal(again.s.guarantees[g.id].calls[0].discharges.length, 1, 'recovery cannot double count');
});

test('already-honored anonymous legacy lot backfills idempotently, survives restart and discharges to 0/0', async () => {
  const w = await honoredWorld(), {C, G, cid, c} = w;
  const lot = w.pilot.s.origin_lots[cid];
  delete w.pilot.s.origin_lots[cid];
  lot.lot_id = `seq_${lot.created_seq}`;
  delete lot.origin_call_id; delete lot.origin_guarantee_id;
  w.pilot.s.origin_lots[lot.lot_id] = lot;
  w.pilot.save();
  const restarted = new Pilot({store: new PilotStore(w.dir), ...w.options});
  assert.equal(restarted.s.origin_lots[cid].origin_call_id, cid, 'startup migrates an already-honored call');
  const recovered = ensureHonorCallLot(w.pilot, cid);
  assert.ok(recovered);
  const snapshot = JSON.stringify(w.pilot.s.origin_lots);
  assert.equal(ensureHonorCallLot(w.pilot, cid), recovered);
  assert.equal(JSON.stringify(w.pilot.s.origin_lots), snapshot);
  for (const who of [C, G]) assertHonorReceipt(w, ok(await w.req('GET', `/deals/${cid}/receipt?holder=${C.id}`, {who})));
  const work = await w.agreed(C, G, cid, OWED, {proposer: C});
  await w.discharged(C, G, work);
  assert.deepEqual([w.owed(G, C), w.owed(C, G), c.discharged_amount], [0, 0, OWED]);
  const again = new Pilot({store: new PilotStore(w.dir), ...w.options});
  assert.equal(ensureHonorCallLot(again, cid).slices.length, 0);
});

test('subsequent holder D discharges part then the rest of G\'s honor note', async () => {
  const w = await honoredWorld(), {C, G, D, cid, c} = w;
  await w.passOn(G, C, D, OWED);
  assert.deepEqual([w.owed(G, C), w.owed(G, D)], [0, OWED]);
  const backer = await w.req('GET', `/deals/${cid}/receipt?holder=${D.id}`, {who: G});
  assert.deepEqual([backer.status, backer.body], [404, NOT_FOUND], 'the backer cannot inspect a later holder\'s private slice');
  const part = await w.agreed(D, G, cid, 100, {proposer: D});
  await w.discharged(D, G, part);
  assert.deepEqual([w.owed(G, D), w.owed(D, G), c.settlement_state, c.discharged_amount], [150, 0, 'partially_discharged', 100]);
  const receipt = ok(await w.req('GET', `/deals/${cid}/receipt?holder=${D.id}`, {who: D}));
  assert.equal(receipt.slice.amount, 150);
  await refused(w.propose(D, G, 151, {extra: w.discharge(cid)}), 'invalid_discharge_target', 'exceeds_note');
  const rest = await w.agreed(D, G, cid, 150, {proposer: G});
  await w.discharged(D, G, rest);
  assert.deepEqual([w.owed(G, D), w.owed(D, G), c.settlement_state, c.discharged_amount], [0, 0, 'discharged', OWED]);
  assert.equal(c.discharges.length, 2);
});

test('calls reject rollover, reversed roles, excess face and unknown/unrelated probes uniformly', async () => {
  const w = await honoredWorld(), {I, C, G, D, cid} = w;
  const refusal400 = (promise, code, reason) => assert.rejects(promise, e => {
    assert.equal(e.status, 400); assert.equal(e.code, code); if (reason) assert.equal(e.extra.reason, reason); return true;
  });
  await refusal400(w.propose(G, C, OWED, {extra: {settlement_mode: 'rollover', supersedes_deal_id: cid}}), 'invalid_terms');
  await refusal400(w.propose(G, C, OWED, {extra: w.discharge(cid)}), 'invalid_discharge_target', 'wrong_roles');
  await refusal400(w.propose(C, G, OWED + 1, {extra: w.discharge(cid)}), 'invalid_discharge_target', 'exceeds_note');
  for (const target of [cid, 'vgc_0000000000000000']) {
    await refusal400(w.propose(D, G, 1, {extra: w.discharge(target)}), 'invalid_discharge_target', 'not_between_parties');
    await refusal400(w.propose(D, I, 1, {extra: w.discharge(target)}), 'invalid_discharge_target', 'not_between_parties');
  }
  const unknown = await w.req('GET', `/deals/vgc_0000000000000000/receipt?holder=${C.id}`, {who: C});
  assert.deepEqual([unknown.status, unknown.body], [404, NOT_FOUND]);
});

test('open, lapsed, failed and unrecorded calls have no issued note to discharge', async () => {
  const w = await honoredWorld({honor: false}), {C, G, cid, c} = w;
  for (const state of ['open', 'lapsed', 'failed', 'honored']) {
    c.state = state;
    await refused(w.propose(C, G, 1, {extra: w.discharge(cid)}), 'invalid_discharge_target', 'not_note_issued');
  }
});

test('an unaccepted deal still refuses safely before any note keys exist', async () => {
  const w = makeWorld(), [I, C, D] = ['issuer', 'holder', 'stranger'].map(w.person);
  const offer = await w.propose(I, C, OWED);
  await refused(w.propose(C, I, 1, {extra: w.discharge(offer.dealId)}), 'invalid_discharge_target', 'not_note_issued');
  await refused(w.propose(D, I, 1, {extra: w.discharge(offer.dealId)}), 'invalid_discharge_target', 'not_between_parties');
});

for (const transferred of [false, true]) test(`coalesced legacy honors split deterministically without changing balances (transferred: ${transferred})`, async () => {
  const w = makeWorld(), [I, C, G, D] = ['issuer', 'holder', 'backer', 'later'].map(w.person);
  await w.issue(I, C, OWED);
  const g = await w.guarantee(G, I, C, OWED);
  const first = await w.callG(C, g, 100);
  await w.honor(G, g, first);
  const second = await w.callG(C, g, 150);
  await w.honor(G, g, second);
  const lots = w.pilot.s.origin_lots, a = lots[first], b = lots[second];
  // The old release coalesced the two honor issues on this edge into its first anonymous lot.
  const legacy = {...a, lot_id: `seq_${a.created_seq}`, face: OWED, slices: [{...a.slices[0], units: OWED}]};
  delete legacy.origin_call_id; delete legacy.origin_guarantee_id;
  delete lots[first]; delete lots[second]; lots[legacy.lot_id] = legacy;
  if (transferred) await w.passOn(G, C, D, 100);
  const positions = () => Object.values(lots).filter(l => l.issuer_id === G.id).flatMap(l => l.slices)
    .reduce((m, s) => { m[s.holder_id] = (m[s.holder_id] ?? 0) + s.units; return m; }, {});
  const before = positions();
  // Asking for the newer call first reconstructs both; lookup order never changes which slices belong to either.
  assert.equal(ensureHonorCallLot(w.pilot, second)?.face, 150);
  const restored = ensureHonorCallLot(w.pilot, first);
  assert.deepEqual(positions(), before);
  assert.deepEqual([restored.face, restored.slices[0].holder_id, restored.slices[0].units], [100, transferred ? D.id : C.id, 100]);
  assert.equal(ensureHonorCallLot(w.pilot, second).created_seq, b.created_seq);
  const snapshot = JSON.stringify(lots);
  ensureHonorCallLot(w.pilot, first); ensureHonorCallLot(w.pilot, second);
  assert.equal(JSON.stringify(lots), snapshot);
  const holder = transferred ? D : C;
  await w.discharged(holder, G, await w.agreed(holder, G, first, 100, {proposer: holder}));
  await w.discharged(C, G, await w.agreed(C, G, second, 150, {proposer: C}));
  assert.deepEqual([w.owed(G, C), w.owed(C, G), w.owed(G, D), w.owed(D, G)], [0, 0, 0, 0]);
  for (const row of await w.pilot.reconcile()) assert.equal(row.status, 'match');
});

test('later non-deal issues cannot coalesce into an honor lot, and unrelated anonymous units cannot backfill one', async () => {
  const w = await honoredWorld(), {G, C, cid} = w;
  const lot = w.pilot.s.origin_lots[cid];
  const [entry] = appendEntries(w.pilot, [{kind: 'issue', ref: 'other_issue', issuer_pubkey: G.pubkey,
    recipient_pubkey: C.pubkey, delta: 10, total_after: 260, timestamp: Date.now(), signature: 'test'}]);
  assert.equal(lot.face, OWED);
  assert.equal(lot.slices[0].units, OWED);
  assert.equal(w.pilot.s.origin_lots[`seq_${entry.seq}`].face, 10);
  delete w.pilot.s.origin_lots[cid];
  const before = JSON.stringify(w.pilot.s.origin_lots);
  assert.equal(ensureHonorCallLot(w.pilot, cid), null);
  assert.equal(JSON.stringify(w.pilot.s.origin_lots), before, 'cannot manufacture a call lot from unrelated units');
});

test('partial honor discharge keeps an empty holder receipt private and the remainder readable', async () => {
  const w = await honoredWorld(), {I, C, G, D, cid, g} = w;
  await w.passOn(G, C, D, OWED);
  const part = await w.agreed(D, G, cid, 100, {proposer: D});
  const vs = await w.discharged(D, G, part);
  const route = `/deals/${cid}/receipt?holder=${C.id}`;
  const mine = await w.req('GET', route, {who: C});
  assert.deepEqual([mine.status, mine.body.error, mine.body.settlement_state, mine.body.discharged_amount,
    mine.body.movable_units, mine.body.call_id, mine.body.guarantee_id], [409, 'note_discharged', 'partially_discharged', 100, 0, cid, g.id]);
  assert.equal(mine.body.discharged_setoff_id, vs);
  for (const who of [G, I, D, null]) {
    const r = await w.req('GET', route, {who});
    assert.deepEqual([r.status, r.body], [404, NOT_FOUND]);
  }
  C.mandate.receipt_disclosure = 'public';
  for (const who of [G, I, D, null]) assert.equal((await w.req('GET', route, {who})).status, 409);
  const remainder = ok(await w.req('GET', `/deals/${cid}/receipt?holder=${D.id}`, {who: D}));
  assert.deepEqual([remainder.slice.amount, remainder.server_attestation.movable_units], [150, 150]);
});

test('one portable holder cannot probe another holder\'s call with reversed roles', async () => {
  const w = makeWorld(), [I, B, C, G, D] = ['issuer', 'buyer', 'caller', 'backer', 'other-holder'].map(w.person);
  const origin = await w.issue(I, B, OWED);
  const g = await w.guarantee(G, I, B, OWED, {protocol: GUARANTEE_PROTOCOL_V2, scope: 'current_holder_of_deal',
    origin_deal_id: origin, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'});
  await w.passOn(I, B, C, 150);
  await w.passOn(I, B, D, 100);
  const cid = await w.callG(C, g, 150);
  await w.honor(G, g, cid);
  assert.equal(w.pilot.guarantees.roleOf(g, D.id), 'holder');
  assert.deepEqual((await cover(w, D, g)).calls, []);
  for (const target of [cid, 'vgc_0000000000000000'])
    await refused(w.propose(G, D, 1, {proposer: D, extra: w.discharge(target)}), 'invalid_discharge_target', 'not_between_parties');
});
