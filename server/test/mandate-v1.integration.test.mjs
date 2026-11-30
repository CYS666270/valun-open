// valun-mandate/1 wired into the server (fix inbox #54, Wave 26: lib/pilot/mandate-pilot.mjs, core.mjs, http.mjs,
// card.mjs) and M-133 (fix inbox #275, QUEUE 476: a circulated note backed again). A Pilot over a stand-in tracker in
// this process (no tracker binary), whose every signature is a real Basis Schnorr signature by made-up keys
// (test/fixtures/verify-world.mjs testKey and signMessage), checked by public/verify.js's Schnorr code, so that the
// envelopes the server records verify offline (verifyMandateOffline) against the record key GET /info names.
//   1. The HTTP flow: GET /info (mandate_record_pubkey, mandates/1), POST /pilot/v1/mandates, the public GET
//      /pilot/v1/mandates/{id}, /participants/{id} (acts_for, active_mandate_id), the card and its check (public once a
//      mandate is recorded; the check refuses what the book refuses), /me (signed_mandate, mandate_room), the record
//      key's file, and an envelope that verifies offline, and stops verifying once a byte of it changes.
//   2. E30 and E31: a payer that leaves terms.mandate out, or names another mandate, is refused; caps.per_period
//      refuses with retry_after_ms and lets the commitment in once the window rolls; an injected in-cap offer is refused
//      by scope.only_own_proposals (with and without terms.mandate) and by scope.categories; an unanswered offer holds
//      room (reserved_by_offers) only until its short expiry, and a longer one is refused; the owner's signed revocation
//      withdraws the agent's open offers on the server and refuses its next step.
//   3. The owner cover across creditors: bound at acceptance up to cap_total (min_cover all or nothing), called by the
//      creditor (#19: a guarantee of the same debt can then call nothing more, and the cover nothing more than the
//      guarantees left), honored over HTTP with the owner's note on the tracker (held for the owner on the creditor's
//      note until the subrogation of fix inbox #139, signed by the three, moves it to the owner), and the whole book the
//      same after a restart.
//   4. M-133: I's note circulates B -> C -> G; a fresh backer H backs it naming its current holder G; the cover is 250,
//      not exhausted, shown to stranger F before it accepts G's payment with the note, and follows the note to F.
// Run: node --test test/mandate-v1.integration.test.mjs
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {Pilot, PilotStore, PilotError, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK, PROTOCOL, termsHash, statements, circulationStatements, guaranteeStatements} from '../lib/pilot/core.mjs';
import {GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, COVERS, COVERS_PORTABLE_DEAL} from '../lib/pilot/guarantees.mjs';
import {holderLotUnits, holderUnclaimedCovered, previewPortableTransfer} from '../lib/pilot/lots.mjs';
import {noteReceipt} from '../lib/pilot/receipts.mjs';
import * as M from '../lib/pilot/mandates.mjs';
import {RECORD_KEY_FILE, recordMandate} from '../lib/pilot/mandate-pilot.mjs';
import {createPilotRoutes} from '../lib/pilot/http.mjs';
import {createHandler} from '../lib/http.mjs';
import {testKey, signMessage} from './fixtures/verify-world.mjs';
import * as V from '../public/verify.js';
const {schnorrVerify} = V;

const S = M.mandateStatements;
const DAY = 864e5, HOUR = 3600e3, PIN = 'cd'.repeat(32), NFT = 'ef'.repeat(32);
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'],
    prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null};
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const textHex = s => Buffer.from(s, 'utf8').toString('hex');
const dirs = [], servers = [];
after(() => {
  for (const s of servers) { s.closeAllConnections?.(); s.close(); }
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});

async function refused(promise, code, rule) {
  let err = null;
  try { await promise; } catch (e) { err = e; }
  assert.ok(err, `expected ${code}${rule ? ` (${rule})` : ''}, but it went through`);
  assert.ok(err instanceof PilotError, `expected a refusal, not a fault: ${err?.stack}`);
  assert.equal(err.code, code, err.message);
  if (rule !== undefined) assert.equal(err.extra?.rule, rule, err.message);
  return err;
}

// A world: a Pilot of the pilot network (PC) with circulating credit on, over a stand-in tracker that records notes and
// transfers as the tracker does and checks nothing itself (the Pilot checks every signature with real Schnorr), a clock,
// and people with made-up keys and tokens. restart() makes a new Pilot over the same store, as a server restart does.
function world({start = Date.parse('2026-11-30T12:00:05.600Z')} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-mandate-int-'));
  dirs.push(dir);
  let t = start;
  const edges = new Map(), keys = new Map();
  const row = (total, timestamp, signature, redeemed = 0) => ({amount_collected: String(total), amount_redeemed: String(redeemed), timestamp, signature, confirmation: {status: 'confirmed'}});
  const tracked = (k, n) => { const [issuer_pubkey, recipient_pubkey] = k.split('>'); return {issuer_pubkey, recipient_pubkey, denomination: PILOT_DENOMINATION, ...n}; };
  const basis = {
    nft: NFT, denomination: PILOT_DENOMINATION,
    capabilities: async () => CAPS, refresh: async () => CAPS,
    verify: async (pubkey, message, signature) => schnorrVerify(Buffer.from(pubkey, 'hex'), Buffer.from(message, 'hex'), Buffer.from(signature, 'hex')).ok,
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: sha(`note|${issuer}|${recipient}|${total}|${timestamp}|${NFT}`)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: sha(`prior-ack|${issuer}|${recipient}|${priorTotal}|${priorTimestamp}|${timestamp}|${NFT}`)}),
    proof: async () => null,
    reserves: async () => [],
    trackerState: async () => ({confirmed_box_id: null, confirmed_digest: null, local_digest: '00'.repeat(33)}),
    note: async (i, r) => { const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    allNotes: async () => [...edges].map(([k, n]) => tracked(k, n)),
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, json: {code: 'not_found'}};
      const k = `${body.issuer_pubkey}>${body.recipient_pubkey}`, prev = edges.get(k);
      edges.set(k, row(body.amount, body.timestamp, body.signature, Number(prev?.amount_redeemed ?? 0)));
      return {status: 200, json: {success: true}};
    },
    transfer: async body => {
      const fk = `${body.issuer_pubkey}>${body.from_recipient_pubkey}`, tk = `${body.issuer_pubkey}>${body.to_recipient_pubkey}`;
      edges.set(fk, row(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature, Number(edges.get(fk)?.amount_redeemed ?? 0)));
      edges.set(tk, row(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature, Number(edges.get(tk)?.amount_redeemed ?? 0)));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
  };
  const make = () => new Pilot({store: new PilotStore(dir), basis, now: () => t, circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}, mandateEnv: {}});
  let pilot = make();
  const P = id => pilot.s.participants[id];
  const signHex = (p, messageHex) => signMessage(Buffer.from(messageHex, 'hex'), keys.get(p.id));
  const signText = (p, statement) => signHex(p, textHex(statement));

  const person = (handle, over = {}) => {
    const key = testKey(`mandate-int/${handle}`), id = `vp_${sha(`mandate-int/participant/${handle}`).slice(0, 12)}`;
    const agentToken = `vpa_${hex(16)}`, ownerToken = `vpo_${hex(16)}`;
    pilot.s.participants[id] = {id, handle, display_name: handle, operator: 'test', about: '', services: '', pubkey: key.pubkey, status: 'active', created_at: iso(t),
      owner_token_hash: sha(ownerToken), agent_token_hash: sha(agentToken), enrollment: null,
      mandate: {...DEFAULT_MANDATE, max_issue_per_deal: 900, max_issue_outstanding: 9000, max_accept_per_deal: 900, max_accept_per_issuer: 9000, approve_above: 1e9,
        review_deliveries: false, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [], pay_with_held_notes: 'when_asked', ...over},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff', 'subrogation'], at: iso(t)}};
    keys.set(id, key);
    pilot.save();
    return {id, handle, pubkey: key.pubkey, agentToken, ownerToken};
  };

  // Deals, as the clients make them (every signature by the acting participant's key).
  const terms = (payer, payee, amount, {proposer = payer, mandate, ttl = HOUR, deliverIn = DAY, extra = {}} = {}) => ({protocol: PROTOCOL, network: NETWORK,
    tracker_nft_id: NFT, denomination: PILOT_DENOMINATION, deal_id: `vd_${hex(8)}`, version: 1, prior_terms_hash: null, nonce: hex(16), proposer: proposer.id,
    payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey}, service: {title: 'work', description: 'a made-up job', deliverable: 'text'},
    price: {amount, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + ttl), deliver_by: iso(t + Math.max(ttl, deliverIn)),
    ...(mandate === undefined ? {} : {mandate}), ...extra});
  const propose = async tm => {
    const h = termsHash(tm), who = P(tm.proposer);
    const view = await pilot.propose(who, {terms: tm, terms_hash: h, signature: signText(who, statements.propose(h))});
    return {dealId: tm.deal_id, termsHash: h, terms: tm, view};
  };
  const accept = (who, d, more = {}) => pilot.accept(P(who.id), d.dealId, {terms_hash: d.termsHash, signature: signText(who, statements.accept(d.termsHash)), ...more});
  const deliver = async (payee, d) => {
    const content = `a made-up delivery for ${d.dealId}`, digest = sha(content);
    await pilot.deliver(P(payee.id), d.dealId, {terms_hash: d.termsHash, title: 'done', content, sha256: digest, signature: signText(payee, statements.deliver(d.termsHash, digest))});
    d.deliverableSha = digest;
  };
  const complete = async (payer, d) => {
    t += 5000;
    const tpl = await pilot.noteTemplate(P(payer.id), d.dealId, {bound: true});
    return pilot.complete(P(payer.id), d.dealId, {terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha, signature: signText(payer, statements.complete(d.termsHash, d.deliverableSha)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: signHex(payer, tpl.message_hex), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp,
        prior_signature: signHex(payer, tpl.prior_message_hex)}});
  };
  // The payer pays with its own note: the deal's note, an origin lot.
  const issue = async (payer, payee, amount, opts = {}) => {
    t += 5000;
    const d = await propose(terms(payer, payee, amount, opts));
    await accept(opts.proposer?.id === payee.id ? payer : payee, d);
    await deliver(payee, d);
    await complete(payer, d);
    return d.dealId;
  };
  // The holder pays payee `amount` with `issuer`'s note (a payment by debt transfer), every consent signed.
  const passOn = async (issuer, holder, payee, amount, {before = null, named = false} = {}) => {
    t += 5000;
    const d = await propose(terms(holder, payee, amount, named ? {extra: {payment_issuer: {id: issuer.id, pubkey: issuer.pubkey}}} : {}));
    if (before) await before(d);
    await accept(payee, d);
    await deliver(payee, d);
    t += 5000;
    const tpl = await pilot.transferTemplate(P(holder.id), d.dealId, issuer.id);
    const from = tpl.from_edge.edge, to = tpl.to_edge.edge;
    const signed = (who, slots) => Object.fromEntries(slots.map(k => [k, signHex(who, tpl.messages[k])]));
    const res = await pilot.payByTransfer(P(holder.id), d.dealId, {issuer_id: issuer.id, terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha,
      timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
      completion_signature: signText(holder, statements.complete(d.termsHash, d.deliverableSha)),
      pay_signature: signText(holder, circulationStatements.pay(d.dealId, tpl.quote_digest)),
      signatures: signed(holder, [`${from}:prior`, `${from}:new`, `${to}:new`])});
    await pilot.submitConsent(P(issuer.id), res.transfer.id, {signatures: signed(issuer, [`${from}:new`, `${to}:new`])});
    await pilot.submitConsent(P(payee.id), res.transfer.id, {signatures: signed(payee, [`${to}:prior`, `${to}:new`])});
    assert.equal(pilot.transfer(res.transfer.id).state, 'applied', 'the transfer applied');
    return d.dealId;
  };
  const guaranteeTerms = (backer, issuer, creditor, cap, more = {}) => ({protocol: GUARANTEE_PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: PILOT_DENOMINATION,
    guarantee_id: `vg_${hex(8)}`, nonce: hex(16), backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey},
    creditor: {id: creditor.id, pubkey: creditor.pubkey}, cap: {amount: cap, unit: pilot.unit}, covers: COVERS, due_at: iso(t - 60_000), expires_at: iso(t + 30 * DAY),
    honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: '', ...more});
  const guarantee = async (backer, creditor, tm) => {
    const h = termsHash(tm);
    await pilot.guarantees.offer(P(backer.id), {terms: tm, terms_hash: h, signature: signText(backer, guaranteeStatements.offer(h))});
    await pilot.guarantees.accept(P(creditor.id), tm.guarantee_id, {terms_hash: h, signature: signText(creditor, guaranteeStatements.accept(h))});
    return pilot.s.guarantees[tm.guarantee_id];
  };

  // Mandates, as an owner's and its agent's clients make them.
  const mandateBody = (owner, agent, over = {}) => M.buildMandateBody({network: NETWORK, tracker_nft_id: NFT, unit: pilot.unit,
    owner: {participant_id: owner.id, pubkey: owner.pubkey}, agent: {participant_id: agent.id, pubkey: agent.pubkey},
    caps: {per_deal: 400, outstanding: 1000, ...over.caps}, scope: {categories: ['research', 'summaries'], ...over.scope}, backing: over.backing ?? null,
    valid_from: iso(t - HOUR), expires_at: iso(t + 30 * DAY)});
  const envelope = (owner, agent, body) => { const h = M.mandateHash(body); return M.envelopeFor(body, {grant: signText(owner, S.grant(h)), ack: signText(agent, S.ack(h))}); };
  const revocation = (owner, id) => ({revoked_at: iso(t), signature: signText(owner, S.revoke(id.slice(3), iso(t)))});

  // HTTP, over the Pilot as it is now (a restart needs a new server).
  const serve = async () => {
    const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: 'public',
      pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6}})}));
    await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
    const base = `http://127.0.0.1:${server.address().port}`;
    return async (method, p, {token, body} = {}) => {
      const r = await fetch(base + p, {method, headers: {...(token ? {authorization: `Bearer ${token}`} : {}), ...(body ? {'content-type': 'application/json'} : {})},
        body: body === undefined ? undefined : JSON.stringify(body)});
      const text = await r.text();
      return {status: r.status, body: /json/.test(r.headers.get('content-type') || '') ? JSON.parse(text) : text};
    };
  };
  return {
    get pilot() { return pilot; }, get t() { return t; }, advance: ms => { t += ms; }, restart: () => { pilot = make(); return pilot; },
    dir, edges, P, person, signHex, signText, terms, propose, accept, deliver, complete, issue, passOn, guaranteeTerms, guarantee, mandateBody, envelope, revocation, serve,
  };
}

// An agent with a recorded mandate: its owner (a participant of its own), the agent, and the envelope the server recorded.
// Recorded as POST /pilot/v1/mandates records it (lib/pilot/mandate-pilot.mjs recordMandate), by the agent's owner token.
const record = async (w, owner, agent, over = {}) => (await recordMandate(w.pilot, {p: w.P(agent.id), role: 'owner'}, w.envelope(owner, agent, w.mandateBody(owner, agent, over)))).mandate;
async function mandated(w, over = {}) {
  const owner = w.person('owner'), agent = w.person('agent');
  const env = await record(w, owner, agent, over);
  return {owner, agent, env, id: env.mandate_id};
}
const room = (w, id) => w.pilot.mandates.room(id);

// ================================================================================================= 1. the HTTP flow
test('HTTP: /info names the record key; POST and the public GET of a mandate; acts_for; the card and its check; /me; the envelope verifies offline', async () => {
  const w = world(), call = await w.serve();
  const owner = w.person('owner'), agent = w.person('agent'), c1 = w.person('creditor-one'), stranger = w.person('stranger');
  const info = (await call('GET', '/pilot/v1/info')).body;
  assert.match(info.mandate_record_pubkey, /^0[23][0-9a-f]{64}$/);
  assert.ok(info.features.includes('mandates/1'), JSON.stringify(info.features));
  assert.equal(info.mandates.protocol, 'valun-mandate/1');
  assert.equal(info.mandates.record_pubkey, info.mandate_record_pubkey);
  assert.match(info.mandates.statements.grant, /valun-pilot\/mandate-grant\/1/);
  // The record key lives beside the state, never in it.
  const keyFile = path.join(w.dir, RECORD_KEY_FILE), saved = JSON.parse(fs.readFileSync(keyFile, 'utf8'));
  assert.equal(saved.pubkey, info.mandate_record_pubkey);
  if (process.platform !== 'win32') assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  w.pilot.save();
  assert.ok(!fs.readFileSync(path.join(w.dir, 'pilot-state.json'), 'utf8').includes(saved.secret), 'the secret is not in pilot-state.json');

  const body = w.mandateBody(owner, agent), env = w.envelope(owner, agent, body);
  // Only the owner's or the agent's participant records it.
  let r = await call('POST', '/pilot/v1/mandates', {token: stranger.agentToken, body: env});
  assert.deepEqual([r.status, r.body.error], [403, 'not_party']);
  // A signature by another key is refused, nothing recorded.
  r = await call('POST', '/pilot/v1/mandates', {token: agent.agentToken, body: {...env, signatures: {...env.signatures, grant: w.signText(stranger, S.grant(M.mandateHash(body)))}}});
  assert.deepEqual([r.status, r.body.error], [403, 'bad_signature']);
  // The agent's owner token (vpo_) records it.
  r = await call('POST', '/pilot/v1/mandates', {token: agent.ownerToken, body: env});
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const id = r.body.mandate.mandate_id;
  assert.equal(id, M.mandateIdOf(body));
  assert.equal(r.body.status, 'active');
  assert.deepEqual([r.body.room.outstanding.limit, r.body.room.outstanding.room_left, r.body.room.outstanding.reserved_by_offers], [1000, 1000, []]);
  assert.equal((await call('POST', '/pilot/v1/mandates', {token: owner.agentToken, body: env})).status, 409, 'recorded once');

  // Public: no token.
  const pub = (await call('GET', `/pilot/v1/mandates/${id}`)).body;
  assert.deepEqual([pub.status, pub.acts_for, pub.current, pub.mandate_record_pubkey], ['active', owner.id, true, info.mandate_record_pubkey]);
  assert.equal((await call('GET', `/pilot/v1/mandates/vm_${'0'.repeat(64)}`)).status, 404);
  // Offline, from public keys alone and the pinned record key; any change to the body fails it.
  const now = Date.parse(pub.room.as_of);
  const off = M.verifyMandateOffline(pub.mandate, {serverPubkey: info.mandate_record_pubkey, now});
  assert.equal(off.ok, true, JSON.stringify(off.checks));
  assert.deepEqual([off.status, off.in_force, off.mandate_id], ['in_force', true, id]);
  assert.deepEqual(off.checks.map(c => c.check), ['body', 'mandate_id', 'grant', 'ack', 'record']);
  const tampered = structuredClone(pub.mandate);
  tampered.body.caps.outstanding += 1;
  assert.equal(M.verifyMandateOffline(tampered, {serverPubkey: info.mandate_record_pubkey}).ok, false);
  assert.equal(M.verifyMandateOffline(pub.mandate, {serverPubkey: w.pilot.mandates.serverKey.pubkey.replace(/^0[23]/, m => (m === '02' ? '03' : '02'))}).ok, false, 'only the pinned key');
  // /verify checks the same in a browser (public/verify.js): the answer as pasted, its statements byte for byte.
  for (const k of ['grant', 'ack']) assert.equal(V.MANDATE_STATEMENTS[k]('ab'.repeat(32)), S[k]('ab'.repeat(32)));
  for (const k of ['record', 'revoke']) assert.equal(V.MANDATE_STATEMENTS[k]('ab'.repeat(32), '2026-11-30T12:00:00.000Z'), S[k]('ab'.repeat(32), '2026-11-30T12:00:00.000Z'));
  assert.equal(V.proofKind(pub), 'mandate');
  const page = await V.verifyCardProof(JSON.stringify(pub));
  assert.deepEqual([page.kind, page.ok, page.mandate.status, page.mandate.mandate_id, page.mandate.server_pubkey], ['mandate', true, 'in_force', id, info.mandate_record_pubkey], JSON.stringify(page.checks));
  const broken = await V.verifyMandateEnvelope(tampered);
  assert.equal(broken.ok, false);
  assert.ok(['mandate_id', 'grant', 'ack', 'record'].every(c => broken.failed.includes(c)), broken.failed.join());
  assert.deepEqual(V.mandateSaidOf(page.mandate)[0], ['Status', 'in_force: offline, from these signatures alone']);
  // A record signature by the server key verifies with basis_core's rule (public/verify.js), as the book checked it.
  const rec = pub.mandate.signatures.record;
  assert.equal(schnorrVerify(Buffer.from(rec.server_pubkey, 'hex'), Buffer.from(S.record(id.slice(3), rec.recorded_at), 'utf8'), Buffer.from(rec.signature, 'hex')).ok, true);

  // The participant's public record names whom it acts for.
  const rec1 = (await call('GET', `/pilot/v1/participants/${agent.id}`)).body;
  assert.deepEqual([rec1.acts_for, rec1.active_mandate_id], [owner.id, id]);
  const rec2 = (await call('GET', `/pilot/v1/participants/${c1.id}`)).body;
  assert.deepEqual([rec2.acts_for, rec2.active_mandate_id], [null, null]);

  // The card is public with a mandate (its owner never set public_card), and carries it.
  assert.notEqual(w.P(agent.id).mandate.public_card, true, 'its owner never published the card');
  const card = (await call('GET', `/pilot/v1/participants/${agent.id}/card`)).body;
  assert.equal(card.signed_mandate.mandate_id, id);
  assert.equal(card.mandate_status, 'active');
  assert.equal(card.mandate_room.outstanding.room_left, 1000);
  assert.equal(M.verifyMandateOffline(card.signed_mandate, {serverPubkey: info.mandate_record_pubkey}).ok, true, 'the card\'s copy verifies as it is');
  assert.equal((await call('GET', `/pilot/v1/participants/${c1.id}/card`)).status, 404, 'no mandate, no published card: still private');
  // The check refuses what the mandate refuses: price, category, who proposes.
  const check = async q => (await call('GET', `/pilot/v1/participants/${agent.id}/check?payee=${c1.id}&${q}`)).body;
  let c = await check('amount=300&category=research');
  assert.deepEqual([c.verdict, c.mandate_id, c.mandate_status], ['accept', id, 'active'], JSON.stringify(c.reasons));
  c = await check('amount=500&category=research');
  assert.deepEqual([c.verdict, c.rule], ['decline', 'caps.per_deal']);
  c = await check('amount=300&category=travel');
  assert.deepEqual([c.verdict, c.rule], ['decline', 'scope.categories']);
  c = await check('amount=300&category=research&path=payee_proposes');
  assert.deepEqual([c.verdict, c.rule], ['decline', 'scope.only_own_proposals']);
  assert.equal((await call('GET', `/pilot/v1/participants/${agent.id}/check?payee=${c1.id}&amount=300&category=Not%20one`)).status, 400);

  // /me: the signed mandate and its room.
  const me = (await call('GET', '/pilot/v1/me', {token: agent.agentToken})).body;
  assert.equal(me.signed_mandate.mandate_id, id);
  assert.equal(me.mandate_status, 'active');
  assert.equal(M.verifyMandateOffline(me.signed_mandate, {serverPubkey: info.mandate_record_pubkey}).ok, true, '/me\'s copy verifies as it is');
  assert.deepEqual([me.mandate_room.status, me.mandate_room.outstanding.room_left, me.mandate_room.per_period, me.mandate_room.lifetime, me.mandate_room.cover], ['active', 1000, null, null, null]);
  assert.deepEqual(Object.keys(me).slice(-2), ['credit_policy', 'features'], 'the circulation keys stay last');
  assert.ok(me.features.server.includes('mandates/1'));
  const other = (await call('GET', '/pilot/v1/me', {token: c1.agentToken})).body;
  assert.deepEqual([other.signed_mandate, other.mandate_status, other.mandate_room], [null, null, null]);
});

// ================================================================================================= 2. E30 / E31
test('the payer cannot leave its mandate out of its terms, nor name another; caps.per_period refuses with retry_after_ms and lets it in once the window rolls', async () => {
  const w = world();
  const {agent, id} = await mandated(w, {caps: {per_deal: 400, outstanding: 1000, per_period: 800, period_seconds: 3600}});
  const c1 = w.person('creditor-one'), c2 = w.person('creditor-two'), c3 = w.person('creditor-three');
  const named = {mandate_id: id, category: 'research'};
  // Leaving terms.mandate out, or naming another mandate, is refused: nothing recorded.
  let e = await refused(w.propose(w.terms(agent, c1, 100)), 'mandate_exceeded', 'terms.mandate');
  assert.equal(e.extra.mandate_id, id);
  assert.match(e.message, /must name it/);
  e = await refused(w.propose(w.terms(agent, c1, 100, {mandate: {mandate_id: `vm_${'ab'.repeat(32)}`, category: 'research'}})), 'mandate_exceeded', 'terms.mandate');
  assert.equal(e.extra.named, `vm_${'ab'.repeat(32)}`);
  assert.equal(Object.keys(w.pilot.s.deals).length, 0, 'nothing was recorded');
  // Terms naming a mandate hash with it; terms without it hash as before (a legacy deal between two unmandated agents).
  const legacy = await w.propose(w.terms(c1, c2, 50));
  assert.equal(legacy.termsHash, termsHash(legacy.terms));
  assert.ok(!Object.hasOwn(legacy.terms, 'mandate'));
  assert.equal(legacy.view.mandate, undefined, 'a deal under no mandate shows none');

  // Two agreed commitments fill the period (800 in the hour).
  const d1 = await w.propose(w.terms(agent, c1, 400, {mandate: named}));
  assert.deepEqual([d1.view.mandate.mandate_id, d1.view.mandate.state, d1.view.mandate.holds_room], [id, 'offered', true]);
  await w.accept(c1, d1);
  w.advance(1000);
  const d2 = await w.propose(w.terms(agent, c2, 400, {mandate: named}));
  await w.accept(c2, d2);
  w.advance(1000);
  e = await refused(w.propose(w.terms(agent, c3, 100, {mandate: named})), 'mandate_exceeded', 'caps.per_period');
  assert.equal(e.extra.used_in_period, 800);
  assert.equal(e.extra.retry_after_ms, HOUR - 2000, 'when the first commitment leaves the window');
  w.advance(e.extra.retry_after_ms - 1);
  await refused(w.propose(w.terms(agent, c3, 100, {mandate: named})), 'mandate_exceeded', 'caps.per_period');
  w.advance(1);
  const d3 = await w.propose(w.terms(agent, c3, 100, {mandate: named}));
  assert.equal(d3.view.mandate.state, 'offered');
  const r = await room(w, id);
  assert.deepEqual([r.per_period.used, r.outstanding.used, r.outstanding.room_left], [500, 900, 100]);
});

test('an injected in-cap offer is refused by the server: scope.only_own_proposals (with and without terms.mandate), scope.categories; incoming offers hold no room', async () => {
  const w = world();
  const {owner, agent, id} = await mandated(w);
  const mallory = w.person('mallory'), c1 = w.person('creditor-one');
  const before = (await room(w, id)).outstanding;
  // The payee proposes to the agent, in every cap, naming the mandate: recorded, and it holds none of the agent's room.
  const signedInj = await w.propose(w.terms(agent, mallory, 300, {proposer: mallory, mandate: {mandate_id: id, category: 'research'}}));
  const bare = await w.propose(w.terms(agent, mallory, 300, {proposer: mallory}));
  assert.deepEqual((await room(w, id)).outstanding, before, 'incoming offers reserve nothing (E31)');
  // A payee's terms that name another mandate are refused at once.
  await refused(w.propose(w.terms(agent, mallory, 300, {proposer: mallory, mandate: {mandate_id: `vm_${'cd'.repeat(32)}`, category: null}})), 'invalid_terms');
  // The agent's acceptance is refused by the server, whatever its model would do: the shield's rule for terms in scope,
  // and the scope itself for terms that name no category (the payee left terms.mandate out).
  let e = await refused(w.accept(agent, signedInj), 'mandate_exceeded', 'scope.only_own_proposals');
  assert.deepEqual([e.extra.mandate_id, e.extra.proposed_by], [id, mallory.id]);
  await refused(w.accept(agent, bare), 'mandate_exceeded', 'scope.categories');
  assert.equal(w.pilot.s.deals[bare.dealId].status, 'open', 'nothing was agreed');
  // Its own in-cap offer outside its categories is refused too; inside them, allowed.
  await refused(w.propose(w.terms(agent, c1, 300, {mandate: {mandate_id: id, category: 'travel'}})), 'mandate_exceeded', 'scope.categories');
  await refused(w.propose(w.terms(agent, c1, 300, {mandate: {mandate_id: id, category: null}})), 'mandate_exceeded', 'scope.categories');
  const ok = await w.propose(w.terms(agent, c1, 300, {mandate: {mandate_id: id, category: 'summaries'}}));
  assert.equal(ok.view.mandate.category, 'summaries');
  // A new mandate with any category, the shield still on: replacing the mandate withdrew the offer made under the old
  // one; the payee's terms that named the old mandate can no longer be accepted, and those that named none are read
  // under the new one, where the shield refuses them.
  const any = await record(w, owner, agent, {scope: {categories: 'any'}});
  assert.deepEqual([w.pilot.s.deals[ok.dealId].status, w.pilot.s.deals[ok.dealId].ended_reason], ['withdrawn', 'mandate_superseded']);
  await refused(w.accept(agent, signedInj), 'mandate_exceeded', 'superseded');
  e = await refused(w.accept(agent, bare), 'mandate_exceeded', 'scope.only_own_proposals');
  assert.equal(e.extra.mandate_id, any.mandate_id);
  // With the shield off in a newer mandate, the agent may accept the payee's terms, read under that mandate.
  const open = await record(w, owner, agent, {scope: {categories: 'any', only_own_proposals: false}});
  const agreed = await w.accept(agent, bare);
  assert.deepEqual([agreed.status, agreed.mandate.mandate_id, agreed.mandate.state], ['agreed', open.mandate_id, 'agreed']);
  assert.equal((await room(w, open.mandate_id)).outstanding.used, 300);
});

test('an unanswered offer holds room only until its short expiry; a longer one is refused; the owner\'s revocation withdraws the agent\'s offers and refuses its next step', async () => {
  const w = world(), call = await w.serve();
  const {owner, agent, id} = await mandated(w, {scope: {max_offer_ttl_seconds: 3600}});
  const c1 = w.person('creditor-one'), c2 = w.person('creditor-two');
  const named = {mandate_id: id, category: 'research'};
  const e = await refused(w.propose(w.terms(agent, c1, 300, {mandate: named, ttl: HOUR + 1000})), 'mandate_exceeded', 'scope.max_offer_ttl_seconds');
  assert.equal(e.extra.max_offer_ttl_seconds, 3600);
  const silent = await w.propose(w.terms(agent, c1, 300, {mandate: named, ttl: HOUR}));
  let r = await room(w, id);
  assert.deepEqual(r.outstanding.reserved_by_offers.map(x => [x.deal_id, x.amount]), [[silent.dealId, 300]]);
  assert.equal(r.outstanding.room_left, 700);
  const me = (await call('GET', '/pilot/v1/me', {token: agent.agentToken})).body;
  assert.deepEqual(me.mandate_room.outstanding.reserved_by_offers.map(x => x.deal_id), [silent.dealId]);
  w.advance(HOUR);
  assert.equal((await room(w, id)).outstanding.room_left, 700, 'held through its last moment');
  w.advance(1);
  r = await room(w, id);
  assert.deepEqual([r.outstanding.room_left, r.outstanding.reserved_by_offers], [1000, []], 'and free a moment after');

  // Revocation: signed by the owner's key, sent by either party; open offers are withdrawn on the server too.
  const a = await w.propose(w.terms(agent, c1, 200, {mandate: named}));
  const b = await w.propose(w.terms(agent, c2, 200, {mandate: named}));
  const stranger = w.person('stranger');
  assert.equal((await call('POST', `/pilot/v1/mandates/${id}/revoke`, {token: stranger.agentToken, body: w.revocation(owner, id)})).status, 404);
  const forged = await call('POST', `/pilot/v1/mandates/${id}/revoke`, {token: agent.agentToken, body: w.revocation(agent, id)});
  assert.deepEqual([forged.status, forged.body.error], [403, 'bad_signature'], 'only the key that granted it revokes it');
  const rv = await call('POST', `/pilot/v1/mandates/${id}/revoke`, {token: owner.agentToken, body: w.revocation(owner, id)});
  assert.equal(rv.status, 200, JSON.stringify(rv.body));
  assert.equal(rv.body.status, 'revoked');
  assert.deepEqual(rv.body.withdrawn_offers.sort(), [a.dealId, b.dealId].sort());
  for (const d of [a, b]) {
    const x = w.pilot.s.deals[d.dealId];
    assert.deepEqual([x.status, x.ended_reason], ['withdrawn', 'mandate_revoked']);
  }
  await refused(w.accept(c1, a), 'not_open');
  await refused(w.propose(w.terms(agent, c2, 100, {mandate: named})), 'mandate_exceeded', 'revoked');
  const pub = (await call('GET', `/pilot/v1/mandates/${id}`)).body;
  assert.equal(pub.status, 'revoked');
  assert.equal(M.verifyMandateOffline(pub.mandate, {serverPubkey: w.pilot.mandates.serverKey.pubkey}).status, 'revoked');
  assert.deepEqual((({acts_for, active_mandate_id}) => [acts_for, active_mandate_id])((await call('GET', `/pilot/v1/participants/${agent.id}`)).body), [null, null]);
});

// ================================================================================================= 3. the owner cover
test('owner cover: bound across creditors up to cap_total, called, #19 with a guarantee of the same debt, honored over HTTP with the owner\'s note, and the same after a restart', async () => {
  const w = world();
  let call = await w.serve();
  const {owner, agent, id} = await mandated(w, {caps: {per_deal: 400, outstanding: 2000}, backing: {owner_cover: {cap_total: 600, call_after_hours: 0, expires_at: iso(w.t + 60 * DAY)}}});
  const c1 = w.person('creditor-one'), c2 = w.person('creditor-two'), c3 = w.person('creditor-three'), backer = w.person('backer');
  const named = {mandate_id: id, category: 'research'};
  // Creditor one binds 400 of the 600.
  const d1 = await w.propose(w.terms(agent, c1, 400, {mandate: named}));
  const a1 = await w.accept(c1, d1, {min_cover: 400});
  assert.deepEqual([a1.status, a1.mandate_binding.amount, a1.mandate_binding.state], ['agreed', 400, 'live']);
  // Creditor two needs 400 too: only 200 is left, so nothing is agreed; without a minimum it binds the 200 left.
  const d2 = await w.propose(w.terms(agent, c2, 400, {mandate: named}));
  const e = await refused(w.accept(c2, d2, {min_cover: 400}), 'mandate_exceeded', 'backing.owner_cover');
  assert.deepEqual([e.extra.cover_left, e.extra.cap_total], [200, 600]);
  assert.equal(w.pilot.s.deals[d2.dealId].status, 'open', 'nothing was agreed');
  const a2 = await w.accept(c2, d2);
  assert.equal(a2.mandate_binding.amount, 200);
  // A third creditor finds nothing left.
  const d3 = await w.propose(w.terms(agent, c3, 100, {mandate: named}));
  assert.equal((await w.accept(c3, d3)).mandate_binding, undefined);
  let r = await room(w, id);
  assert.deepEqual([r.cover.bound, r.cover.left, r.cover.honored], [600, 0, 0]);
  // The owner's own outstanding counts what it may still have to pay (as a backer's guarantee caps count).
  const ownerExposure = w.pilot.issueExposure(w.P(owner.id), await w.pilot.ledger());
  assert.equal(ownerExposure.e.owner_cover, 600);

  // The agent pays creditor one with its own note; a backer also guarantees the agent's debt to creditor one.
  await w.deliver(c1, d1);
  await w.complete(agent, d1);
  assert.equal(w.pilot.mandates.deals.get(d1.dealId).state, 'note_issued');
  const g = await w.guarantee(backer, c1, w.guaranteeTerms(backer, w.P(agent.id), c1, 300));
  w.advance(2 * DAY);                       // past deliver_by + call_after_hours (0)
  // The guarantee claims 300 of the 400 owed first: the cover may then claim 100 at most (#19: one debt).
  const gCall = `vgc_${hex(8)}`;
  await w.pilot.guarantees.call(w.P(c1.id), g.id, {call_id: gCall, amount: 300, terms_hash: g.terms_hash, signature: w.signText(c1, guaranteeStatements.call(g.terms_hash, gCall, 300))});
  const callBody = (amount, callId = `vmc_${hex(8)}`, by = c1) => ({deal_id: d1.dealId, call_id: callId, amount, signature: w.signText(by, S.call(id.slice(3), d1.dealId, callId, amount))});
  let res = await call('POST', `/pilot/v1/mandates/${id}/calls`, {token: c1.agentToken, body: callBody(400)});
  assert.deepEqual([res.status, res.body.error, res.body.callable], [409, 'exceeds_callable', 100], JSON.stringify(res.body));
  assert.equal((await call('POST', `/pilot/v1/mandates/${id}/calls`, {token: c2.agentToken, body: callBody(100, undefined, c2)})).status, 403, 'only the creditor the cover is bound to');
  res = await call('POST', `/pilot/v1/mandates/${id}/calls`, {token: c1.agentToken, body: callBody(100)});
  assert.equal(res.status, 201, JSON.stringify(res.body));
  const callId = res.body.call.call_id;
  assert.deepEqual([res.body.call.state, res.body.room.cover.open_claims], ['open', 100]);
  // Every claim on the debt is now 400: the guarantee can call nothing more, in the other order too.
  const ledger = await w.pilot.ledger();
  assert.equal(w.pilot.guarantees.debtClaimedBetween(agent.id, c1.id), 400);
  assert.equal(w.pilot.guarantees.callable(g, w.pilot.guarantees.owed(g, ledger), null, ledger), 0);

  // The owner honors with its own note (its agent's key), over HTTP.
  assert.equal((await call('GET', `/pilot/v1/mandates/${id}/calls/${callId}/note-template?bound=1`, {token: c1.agentToken})).status, 403, 'only the owner');
  w.advance(5000);
  const tpl = (await call('GET', `/pilot/v1/mandates/${id}/calls/${callId}/note-template?bound=1`, {token: owner.agentToken})).body;
  assert.deepEqual([tpl.amount, tpl.issuer_pubkey, tpl.recipient_pubkey, tpl.prior_total, tpl.total], [100, owner.pubkey, c1.pubkey, 0, 100], JSON.stringify(tpl));
  const honorBody = {amount: 100, signature: w.signText(owner, S.honor(id.slice(3), callId, 100)),
    credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: w.signHex(owner, tpl.message_hex), prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp,
      prior_signature: w.signHex(owner, tpl.prior_message_hex)}};
  const badHonor = await call('POST', `/pilot/v1/mandates/${id}/calls/${callId}/honor`, {token: owner.agentToken, body: {...honorBody, signature: w.signText(c1, S.honor(id.slice(3), callId, 100))}});
  assert.deepEqual([badHonor.status, badHonor.body.error], [403, 'bad_signature']);
  res = await call('POST', `/pilot/v1/mandates/${id}/calls/${callId}/honor`, {token: owner.agentToken, body: honorBody});
  assert.equal(res.status, 200, JSON.stringify(res.body));
  assert.deepEqual([res.body.call.state, res.body.honor.state, res.body.room.cover.honored], ['honored', 'recorded', 100]);
  assert.equal(Number(w.edges.get(`${owner.pubkey}>${c1.pubkey}`).amount_collected), 100, 'the owner\'s note is on the tracker');
  assert.equal(w.pilot.heldForBackers(agent.id, c1.id), 100, 'held for the owner on the creditor\'s note');
  assert.deepEqual(w.pilot.mandates.deals.get(d1.dealId).debt, {to_creditor: 300, to_owner: 100});
  assert.equal(w.pilot.guarantees.debtClaimedBetween(agent.id, c1.id), 400, 'the honored part still claims the debt until it moves');
  assert.equal((await call('POST', `/pilot/v1/mandates/${id}/calls/${callId}/honor`, {token: owner.agentToken, body: honorBody})).status, 409, 'once');

  // Subrogation (fix inbox #139): the honor opened the transfer of the paid part of the creditor's note to the owner;
  // the three sign it (each its own slots, as their clients do from GET /consents) and the tracker applies it.
  assert.equal(res.body.subrogation.state, 'signing', JSON.stringify(res.body.subrogation));
  const tr = w.pilot.s.transfers[res.body.subrogation.transfer_id];
  assert.deepEqual([tr.subrogation, tr.issuer.id, tr.payer.id, tr.payee.id], [{mandate_id: id, call_id: callId, amount: 100}, agent.id, c1.id, owner.id]);
  for (const who of [agent, c1, owner]) {
    const item = w.pilot.consentsFor(w.P(who.id)).consents.find(x => x.id === tr.id);
    assert.ok(item, `${who.handle} is asked to sign`);
    assert.equal(item.context.subrogation.mandate_id, id);
    const signatures = {};
    for (const e of item.edges) for (const slot of e.slots) if (!e.signed_by_you.includes(slot)) signatures[`${e.edge}:${slot}`] = w.signHex(who, tr.messages[`${e.edge}:${slot}`]);
    await w.pilot.submitConsent(w.P(who.id), tr.id, {signatures});
  }
  assert.equal(w.pilot.transfer(tr.id).state, 'applied');
  assert.equal(Number(w.edges.get(`${agent.pubkey}>${c1.pubkey}`).amount_collected), 300, 'the creditor\'s note fell by what the owner paid');
  assert.equal(Number(w.edges.get(`${agent.pubkey}>${owner.pubkey}`).amount_collected), 100, 'and the agent owes it to its owner now');
  assert.equal(w.pilot.mandates.calls.get(callId).subrogated_amount, 100);
  assert.equal(w.pilot.heldForBackers(agent.id, c1.id), 0, 'nothing is held any more: it moved');
  assert.equal(w.pilot.guarantees.debtClaimedBetween(agent.id, c1.id), 300, 'the guarantee\'s 300 alone claims the 300 left');
  const ownerView = (await call('GET', `/pilot/v1/mandates/${id}`)).body;
  assert.deepEqual(w.pilot.mandates.deals.get(d1.dealId).debt, {to_creditor: 300, to_owner: 100}, 'the book follows the tracker');
  assert.equal(ownerView.room.cover.honored, 100);

  // A restart reads the same book back.
  const saved = w.pilot.mandates.toJSON(), roomBefore = await room(w, id);
  w.restart();
  call = await w.serve();
  assert.deepEqual(w.pilot.mandates.toJSON(), saved);
  assert.deepEqual(await room(w, id), roomBefore);
  assert.equal(w.pilot.mandates.serverKey.pubkey, (await call('GET', '/pilot/v1/info')).body.mandate_record_pubkey, 'the same record key');
  const pub = (await call('GET', `/pilot/v1/mandates/${id}`)).body;
  assert.deepEqual([pub.status, pub.room.cover.honored, pub.room.cover.bound], ['active', 100, 500]);
  assert.equal(M.verifyMandateOffline(pub.mandate, {serverPubkey: pub.mandate_record_pubkey}).ok, true);
  assert.equal(w.pilot.heldForBackers(agent.id, c1.id), 0);
  assert.equal(w.pilot.mandates.calls.get(callId).subrogation_transfer_id, tr.id);
});

// ================================================================================================= 4. M-133
test('M-133: a circulated note is backed again by naming its current holder; the cover (250) is shown to a stranger before it accepts, and follows the note to it', async () => {
  const w = world();
  const I = w.person('issuer-i'), B = w.person('holder-b'), C = w.person('holder-c'), G = w.person('holder-g'), H = w.person('backer-h'), F = w.person('stranger-f');
  for (const p of [I, B, C, G, H, F]) w.pilot.setMandate(w.P(p.id), {receipt_disclosure: 'offerees'});
  const deal1 = await w.issue(I, B, 250);
  await w.passOn(I, B, C, 250);
  await w.passOn(I, C, G, 250);
  assert.deepEqual([B, C, G].map(x => holderLotUnits(w.pilot, deal1, x.id)), [0, 0, 250]);
  const portable = (creditor, cap) => w.guaranteeTerms(H, I, creditor, cap, {protocol: GUARANTEE_PROTOCOL_V2, scope: 'current_holder_of_deal', origin_deal_id: deal1,
    covers: COVERS_PORTABLE_DEAL, allocation: 'fifo', expires_at: iso(w.t + 20 * DAY)});
  // Naming someone who holds none of the note is still refused, with words that say who may be named.
  const h0 = termsHash(portable(F, 250));
  const e = await refused(w.pilot.guarantees.offer(w.P(H.id), {terms: portable(F, 250), terms_hash: h0, signature: w.signText(H, guaranteeStatements.offer(h0))}), 'invalid_terms');
  assert.match(e.message, /payee \(vp_[0-9a-f]{12}\), or a participant who holds unpaid units of its recorded note now/);
  // Naming the current holder G works, and covers its 250 now.
  const g = await w.guarantee(H, G, portable(G, 250));
  const ledger = await w.pilot.ledger();
  const view = await w.pilot.guarantees.viewFor(w.P(G.id), g.id);
  assert.equal(g.state, 'active');
  assert.equal(holderUnclaimedCovered(w.pilot, g, G.id), 250);
  assert.equal(w.pilot.guarantees.currentlyCoveredDebt(g, ledger), 250);
  assert.equal(w.pilot.guarantees.dealScopeExhausted(g, ledger), false);
  assert.equal(view.scope_exhausted ?? false, false, JSON.stringify(view).slice(0, 400));
  // Naming B (deal1's payee, who holds nothing now) is still allowed, and covers nothing: exhausted, as before.
  const gB = await w.guarantee(H, B, portable(B, 100));
  assert.equal(holderUnclaimedCovered(w.pilot, gB, B.id), 0);
  assert.equal(w.pilot.guarantees.dealScopeExhausted(gB, ledger), true);

  // G offers I's note to stranger F: before F accepts, the cover that would move with it, and the receipt F reads.
  let seen = null;
  await w.passOn(I, G, F, 250, {named: true, before: async () => {
    const preview = previewPortableTransfer(w.pilot, I.id, G.id, 250, {ledger: await w.pilot.ledger()});
    const receipt = await noteReceipt(w.pilot, {dealId: deal1, holderId: G.id, viewer: w.P(F.id)});
    seen = {preview, receipt};
  }});
  assert.ok(JSON.stringify(seen.preview).includes(g.id), JSON.stringify(seen.preview));
  const backing = seen.receipt.backing ?? seen.receipt.receipt?.backing ?? null;
  const covered = JSON.stringify(seen.receipt).match(/"covered_units":(\d+)/);
  assert.ok(covered && Number(covered[1]) === 250, `F reads 250 covered units on G's slice: ${JSON.stringify(seen.receipt).slice(0, 600)}`);
  assert.ok(backing === null || JSON.stringify(backing).includes(g.id) || JSON.stringify(seen.receipt).includes(g.id));
  // The transfer moved the note and its cover to F.
  assert.deepEqual([G, F].map(x => holderLotUnits(w.pilot, deal1, x.id)), [0, 250]);
  assert.deepEqual([G, F].map(x => holderUnclaimedCovered(w.pilot, g, x.id)), [0, 250]);
  const after = await w.pilot.ledger();
  assert.equal(w.pilot.guarantees.currentlyCoveredDebt(g, after), 250);
  assert.equal(w.pilot.guarantees.holderCurrentlyCoveredDebt(g, F.id, after), 250);
  assert.equal(w.pilot.guarantees.roleOf(g, F.id), 'holder');
});
