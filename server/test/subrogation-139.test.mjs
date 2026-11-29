// Fix inbox #139 (QUEUE 398, M-046): subrogation over real HTTP, against a throwaway REAL tracker (tracker v4.4.1 in
// pure-credit mode, port 3182) and a Pilot in circulation mode on, with a clearing engine whose timers are not started.
// Once a backer honored a guarantee call, the same amount of the issuer's note is held for backers (#107); Valun then
// opens a debt transfer of that part of the issuer's note from the holder to the backer, which the issuer, the holder and
// the backer sign as their clients would (each rebuilds the messages it signs), and the tracker applies.
//   - the full chain: I owes C 1,000,000; G guarantees and honors 1,000,000; C's release is refused (409 not_repaid);
//     clients of 0.8.0 (no consent role subrogation) are never asked: nothing opens, and once one is open their holder
//     and backer items are not listed while the issuer's is (a released client signs that role); the three sign; the
//     tracker applies it: I -> C 0, C's held_for_backers 0, I -> G 1,000,000, release allowed; then G's own note to I and
//     the clearing engine's two-party set-off cancel I -> G to 0 on the tracker;
//   - portable cover (valun-guarantee/2 and /3): I -> B -> C, C calls G for 250, G honors, subrogation moves 250 of
//     I -> C to I -> G with the call's own lot units (C keeps its cover of the rest), and I settles 250 with G by set-off;
//   - adversarial: the held part cannot be spent while a subrogation collects (and a payment of the rest supersedes it,
//     which then opens again); a signature over other totals is refused (403 bad_signature, nothing recorded); a refusal
//     waits 24 hours; a key rotation leaves the hold as it is and opens nothing; a server-run holder signs at once.
// Skipped unless the tracker's capabilities validate and its binary's sha256 is pinned (lib/pilot/pins.mjs).
// Run in Ubuntu: BASIS_RUNNER=direct VALUN_BINS=$HOME/valun-bins/v441 node --test test/subrogation-139.test.mjs
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {Basis, makeSignerRunner} from '../lib/basis.mjs';
import {Pilot, PilotStore, PILOT_TOKEN_ID, PILOT_DENOMINATION, termsHash, statements, circulationStatements, guaranteeStatements, NETWORK, PROTOCOL} from '../lib/pilot/core.mjs';
import {GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, GUARANTEE_PROTOCOL_V3, COVERS, COVERS_PORTABLE_DEAL} from '../lib/pilot/guarantees.mjs';
import {appendEntries} from '../lib/pilot/journal.mjs';
import {validateCaps} from '../lib/pilot/caps.mjs';
import {TRACKER_SHA256_PINS} from '../lib/pilot/pins.mjs';
import {quoteDigest} from '../lib/pilot/novation.mjs';
import {Clearing} from '../lib/pilot/clearing.mjs';
import {SUBROGATION_RETRY_MS, SUBROGATION_REFUSED_COOLDOWN_MS} from '../lib/pilot/subrogation.mjs';
import {createPilotRoutes} from '../lib/pilot/http.mjs';
import {createHandler} from '../lib/http.mjs';
import {startTracker, runner, signerPath, capabilities, trackerSha256} from './tracker-harness.mjs';

const TRACKER_PORT = 3182, ADMIN = 'subrogation-admin-secret', ADM = {'x-valun-admin': ADMIN}, DAY = 864e5, M = 1_000_000;
// What a client of 0.8.0 declares (no subrogation role), and what one that signs subrogations does.
const OLD = 'consents/1;roles=setoff,issuer,creditor', NEW = 'consents/1;roles=setoff,issuer,creditor,subrogation';
let tracker, server, base, basis, pilot, clearing, storeDir, enabled = false, skipWhy = 'the tracker did not start', clockOffset = 0;
const logs = [], serverKeys = new Map(), tokens = new Map();
const now = () => Date.now() + clockOffset;
const hex = s => Buffer.from(s, 'utf8').toString('hex');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const rnd = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();

before(async () => {
  tracker = await startTracker(TRACKER_PORT, {servedTokenId: PILOT_TOKEN_ID});
  const caps = await capabilities(tracker.url), v = validateCaps(caps);
  const bin = caps ? await trackerSha256() : null;
  enabled = v.ok && TRACKER_SHA256_PINS.includes(bin) && caps.novation?.setoff?.per_edge_timestamps === true;
  skipWhy = !caps ? 'this tracker reports no capabilities (a tracker before v3)' : !v.ok ? `capabilities do not validate: ${v.reason}`
    : !TRACKER_SHA256_PINS.includes(bin) ? `basis_server ${bin} is not pinned` : !enabled ? 'this tracker has no per-edge set-off timestamps' : '';
  if (!enabled) return;
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-subrogation-'));
  basis = new Basis({trackerUrl: tracker.url, trackerNftId: tracker.nft, denomination: PILOT_DENOMINATION, runSigner: makeSignerRunner({mode: runner, signerPath})});
  pilot = new Pilot({store: new PilotStore(storeDir), basis, now, circulation: 'on', trackerCaps: caps, trackerSha256: bin, log: m => logs.push(m)});
  assert.equal(pilot.mode, 'on', JSON.stringify(logs));
  pilot.serverSigner = {has: id => serverKeys.has(id), signFor: async (id, msgHex) => { const k = serverKeys.get(id); return basis.signHex(k.pubkey, msgHex, k.secret); }};
  clearing = new Clearing({pilot, log: m => logs.push(m)});           // not started: no timers but the ones it schedules
  pilot.clearing = clearing;
  server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: '.', pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000}, adminTokenHash: sha(ADMIN)})}));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(async () => {
  clearing?.stop();
  if (server) { server.closeAllConnections?.(); server.close(); }
  await tracker?.stop();
  if (storeDir) fs.rmSync(storeDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
});
const live = t => { if (!enabled) { t.skip(skipWhy); return false; } return true; };

// ---------------------------------------------------------------------------------------------------------------
// HTTP. An agent's request carries its client's X-Valun-Features (P.features: OLD or NEW).
async function call(method, p, body, token, headers = {}) {
  const P = token ? tokens.get(token) : null;
  const h = {'content-type': 'application/json', ...(token ? {authorization: `Bearer ${token}`} : {}), ...(P?.features && token === P.agent ? {'x-valun-features': P.features} : {}), ...headers};
  const r = await fetch(base + '/pilot/v1' + p, {method, headers: h, body: body === undefined || body === null ? undefined : JSON.stringify(body)});
  const text = await r.text(); let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  return {status: r.status, body: json};
}
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)?.slice(0, 600)); return r.body; };
const refused = (r, status, code, what = '') => {
  assert.equal(r.status, status, `${what}: expected ${status} ${code}, got ${r.status} ${JSON.stringify(r.body)?.slice(0, 400)}`);
  assert.equal(r.body?.error, code, `${what}: expected ${code}, got ${JSON.stringify(r.body)?.slice(0, 400)}`);
  return r.body;
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------------------------------------------------------------------------------------------------------------
// Participants: invited (mode on), enrolled with a real key, their owner's mandate set; then room for amounts of a few
// million (the owner console caps limits at 100000 PC, so the test's state sets them; the server enforces what is there).
const BIG = {approve_above: 1e12, max_issue_per_deal: 1e10, max_issue_outstanding: 1e11, max_accept_per_deal: 1e10, max_accept_per_issuer: 1e11};
const CIRCULATING = {auto_clear: true, accept_transfers: true, accept_notes_from: 'any', novate_own_debt: true, pay_with_held_notes: 'when_asked'};
let handles = 0;
async function party(name, {features = OLD, serverRun = false, mandate = {}} = {}) {
  const handle = `sg${++handles}-${name}`.slice(0, 24);
  const inv = ok(await call('POST', '/admin/invites', {note: handle}, null, ADM), 201);
  const j = ok(await call('POST', '/join', {invite: inv.code, handle, operator: `subrogation test operator of ${handle}`}), 201);
  const key = await basis.keygen();
  const pop = await basis.signHex(key.pubkey_hex, hex(statements.enroll(j.participant_id, key.pubkey_hex, sha(j.enrollment_code))), key.secret_hex);
  const e = ok(await call('POST', '/enroll', {participant_id: j.participant_id, code: j.enrollment_code, pubkey: key.pubkey_hex, signature: pop}), 201);
  const P = {id: j.participant_id, handle, pubkey: key.pubkey_hex, secret: key.secret_hex, agent: e.agent_token, owner: j.owner_token, features: serverRun ? null : features};
  tokens.set(P.agent, P); tokens.set(P.owner, P);
  ok(await call('PUT', '/owner/mandate', {approve_above: 1000, max_issue_per_deal: 1000, max_issue_outstanding: 5000, max_accept_per_deal: 1000, max_accept_per_issuer: 5000, ...CIRCULATING}, P.owner));
  await pilot.serial(async () => { Object.assign(pilot.s.participants[P.id].mandate, BIG, mandate); pilot.save(); });
  if (serverRun) serverKeys.set(P.id, {pubkey: P.pubkey, secret: P.secret});
  if (P.features) ok(await call('GET', '/me', null, P.agent));            // its client's roles, as any request declares them
  return P;
}
const declare = async (P, features) => { P.features = features; ok(await call('GET', '/me', null, P.agent)); };
const sign = (P, stmt) => basis.signHex(P.pubkey, hex(stmt), P.secret);
const msg = async (i, r, total, ts) => (await basis.noteMessage({issuer: i, recipient: r, total, timestamp: ts})).message_hex;
const pa = async (i, r, total, priorTs, ts) => (await basis.priorAckMessage({issuer: i, recipient: r, priorTotal: total, priorTimestamp: priorTs, timestamp: ts})).message_hex;
const slotSig = async (P, i, r, total, ts) => basis.signHex(P.pubkey, await msg(i, r, total, ts), P.secret);
const priorSig = async (P, i, r, total, priorTs, ts) => basis.signHex(P.pubkey, await pa(i, r, total, priorTs, ts), P.secret);
const edge = async (I, R) => { const n = await basis.note(I.pubkey, R.pubkey); return n && {total: Number(n.amount_collected), timestamp: n.timestamp, signature: n.signature}; };
const owed = async (I, R) => (await edge(I, R))?.total ?? 0;

// I's own ordinary note to R raised by `add`, sent to the tracker and journaled as a note (amounts above the network's
// per-deal cap, so not through a deal; the guarantees cover what I owes R on the tracker, whatever made it).
async function directNote(I, R, add) {
  const prev = await edge(I, R), total = (prev?.total ?? 0) + add;
  let ts = Math.max(now() - 2000, (prev?.timestamp ?? 0) + 1);
  if (ts % 1000 >= 995) ts += 1000 - (ts % 1000) + 1;                     // never a residue the tracker keeps
  const signature = await slotSig(I, I.pubkey, R.pubkey, total, ts);
  const r = await basis.api('POST', '/notes', {issuer_pubkey: I.pubkey, recipient_pubkey: R.pubkey, amount: total, timestamp: ts, signature, tracker_nft_id: tracker.nft, denomination: PILOT_DENOMINATION});
  assert.ok(r.status === 200 || r.status === 201, `the tracker records I's note: ${r.status} ${r.text?.slice(0, 200)}`);
  await pilot.serial(async () => { appendEntries(pilot, [{kind: 'issue', ref: null, issuer_pubkey: I.pubkey, recipient_pubkey: R.pubkey, delta: add, total_after: total, timestamp: ts, signature}]); pilot.save(); });
}

// ---------- deals (for the portable chain) ----------
function terms(proposer, payer, payee, price, extra = {}) {
  const t = now();
  return {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: tracker.nft, denomination: PILOT_DENOMINATION, deal_id: 'vd_' + rnd(8), version: 1, prior_terms_hash: null,
    nonce: rnd(16), proposer: proposer.id, payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
    service: {title: 'Short brief', description: 'Summarise three sources.', deliverable: 'markdown'},
    price: {amount: price, unit: 'PC'}, consideration: 'credit_note_on_delivery_accepted', deliver_by: iso(t + 2 * DAY), offer_expires_at: iso(t + DAY), ...extra};
}
async function delivered(X, Y, price, extra = {}) {
  const t = terms(X, X, Y, price, extra), h = termsHash(t);
  const d = ok(await call('POST', '/deals', {terms: t, terms_hash: h, signature: await sign(X, statements.propose(h))}, X.agent), 201);
  assert.equal(ok(await call('POST', `/deals/${d.id}/accept`, {terms_hash: h, signature: await sign(Y, statements.accept(h))}, Y.agent)).status, 'agreed');
  const content = `work for ${price} (${rnd(4)})`, dh = sha(content);
  ok(await call('POST', `/deals/${d.id}/deliver`, {terms_hash: h, content, sha256: dh, signature: await sign(Y, statements.deliver(h, dh))}, Y.agent));
  return d.id;
}
// The payer's bound credit note, as a 0.4+ client signs it (the note and its prior acknowledgment).
async function completeBound(P, id) {
  const tpl = ok(await call('GET', `/deals/${id}/credit-note-template?prior=1&bound=1`, null, P.agent));
  return call('POST', `/deals/${id}/complete`, {terms_hash: tpl.terms_hash, deliverable_sha256: tpl.deliverable_sha256, signature: await sign(P, statements.complete(tpl.terms_hash, tpl.deliverable_sha256)),
    credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: await basis.signHex(P.pubkey, tpl.message_hex, P.secret), prior_total: tpl.prior_total,
      prior_timestamp: tpl.prior_timestamp, prior_signature: await basis.signHex(P.pubkey, tpl.prior_message_hex, P.secret)}}, P.agent);
}
// The payer's client paying a delivered deal with A's note it holds (its three slots and statements).
async function payBody(B, tpl) {
  const A = tpl.issuer.pubkey, Bk = tpl.payer.pubkey, C = tpl.payee.pubkey, T = tpl.timestamp, a = tpl.amount, X = tpl.from_edge.before.total, Y = tpl.to_edge.before?.total ?? 0;
  const pX = tpl.from_edge.before.timestamp, pY = tpl.to_edge.before?.timestamp ?? 0;
  const q = quoteDigest({network: NETWORK, tracker_nft_id: tracker.nft, denomination: PILOT_DENOMINATION, deal_id: tpl.deal_id, terms_hash: tpl.terms_hash,
    deliverable_sha256: tpl.deliverable_sha256, issuer_pubkey: A, payer_pubkey: Bk, payee_pubkey: C, amount: a});
  const AB = `${A}>${Bk}`, AC = `${A}>${C}`;
  return {issuer_id: tpl.issuer.id, terms_hash: tpl.terms_hash, deliverable_sha256: tpl.deliverable_sha256, quote_digest: q, timestamp: T, from_prior_total: X, to_prior_total: Y,
    from_prior_timestamp: pX, to_prior_timestamp: pY,
    completion_signature: await sign(B, statements.complete(tpl.terms_hash, tpl.deliverable_sha256)), pay_signature: await sign(B, circulationStatements.pay(tpl.deal_id, q)),
    signatures: {[`${AB}:prior`]: await priorSig(B, A, Bk, X, pX, T), [`${AB}:new`]: await slotSig(B, A, Bk, X - a, T), [`${AC}:new`]: await slotSig(B, A, C, Y + a, T)}};
}
async function payWith(B, id, A) {
  const tpl = ok(await call('GET', `/deals/${id}/transfer-template?issuer=${A.id}`, null, B.agent));
  return call('POST', `/deals/${id}/pay-by-transfer`, await payBody(B, tpl), B.agent);
}

// ---------- consents ----------
const consentsOf = async P => ok(await call('GET', '/consents', null, P.agent)).consents;
async function itemFor(P, id) { const it = (await consentsOf(P)).find(x => x.id === id); assert.ok(it, `${P.handle} has a consent item for ${id}`); return it; }
// A transfer item's signatures, as the party's client makes them: every unsigned slot on its edges (prior over PA of the
// state it shows, new over M of the new total).
async function transferBody(P, item, {tamper = false} = {}) {
  const signatures = {}, revisions = {};
  for (const e of item.edges) {
    const [I, R] = e.edge.split('>');
    revisions[e.edge] = e.revision;
    for (const slot of e.slots) if (!e.signed_by_you.includes(slot)) signatures[`${e.edge}:${slot}`] = slot === 'prior'
      ? await priorSig(P, I, R, e.before?.total ?? 0, e.before?.timestamp ?? 0, e.timestamp) : await slotSig(P, I, R, e.new_total + (tamper ? 1 : 0), e.timestamp);
  }
  return {signatures, revisions};
}
const sign_ = async (P, id, opts) => call('POST', `/consents/${id}`, await transferBody(P, await itemFor(P, id), opts), P.agent);
// A set-off item's signatures: the new slot of each of its edges.
async function setoffBody(P, item) {
  const signatures = {}, revisions = {};
  for (const e of item.edges) {
    const [I, R] = e.edge.split('>');
    revisions[e.edge] = e.revision;
    if (!e.signed_by_you.includes('new')) signatures[`${e.edge}:new`] = await slotSig(P, I, R, e.new_total, e.timestamp);
  }
  return {signatures, revisions};
}
// The batch (POST /admin/clearing/run) until `pred` holds, at most `tries` runs a second apart.
async function runUntil(pred, what, tries = 5) {
  const runs = [];
  for (let i = 0; i < tries && !pred(); i++) {
    runs.push(ok(await call('POST', '/admin/clearing/run', {}, null, ADM)));
    if (!pred()) await sleep(1000);
  }
  assert.ok(pred(), `${what}: ${JSON.stringify(runs.map(x => [x.cycles_found, x.proposed, x.skipped]))}`);
}
const setoffWith = (...ps) => Object.values(pilot.s.setoffs).find(o => ps.every(P => o.members.includes(P.id)) && (o.state === 'collecting' || o.state === 'applying'));
async function clearTwo(X, Y) {
  await runUntil(() => setoffWith(X, Y), `a set-off of ${X.handle} and ${Y.handle}`);
  const o = setoffWith(X, Y);
  for (const P of [X, Y]) {
    const it = (await consentsOf(P)).find(x => x.id === o.id);
    if (it) ok(await call('POST', `/consents/${o.id}`, await setoffBody(P, it), P.agent));
  }
  assert.equal(pilot.s.setoffs[o.id].state, 'applied', JSON.stringify(pilot.s.setoffs[o.id].result));
  return o.id;
}

// ---------- guarantees ----------
async function guarantee(G, I, C, cap, more = {}) {
  const t = {protocol: GUARANTEE_PROTOCOL, network: NETWORK, tracker_nft_id: tracker.nft, denomination: PILOT_DENOMINATION, guarantee_id: 'vg_' + rnd(8), nonce: rnd(16),
    backer: {id: G.id, pubkey: G.pubkey}, issuer: {id: I.id, pubkey: I.pubkey}, creditor: {id: C.id, pubkey: C.pubkey}, cap: {amount: cap, unit: 'PC'}, covers: COVERS,
    due_at: iso(now() - 60e3), expires_at: iso(now() + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(now() + DAY), note: '', ...more};
  const h = termsHash(t);
  ok(await call('POST', '/guarantees', {terms: t, terms_hash: h, signature: await sign(G, guaranteeStatements.offer(h))}, G.agent), 201);
  ok(await call('POST', `/guarantees/${t.guarantee_id}/accept`, {terms_hash: h, signature: await sign(C, guaranteeStatements.accept(h))}, C.agent));
  return {id: t.guarantee_id, terms: t, h};
}
async function callIt(C, g, amount) {
  const cid = 'vgc_' + rnd(8);
  ok(await call('POST', `/guarantees/${g.id}/calls`, {call_id: cid, amount, terms_hash: g.h, signature: await sign(C, guaranteeStatements.call(g.h, cid, amount))}, C.agent), 201);
  return cid;
}
async function honor(G, g, cid) {
  const tpl = ok(await call('GET', `/guarantees/${g.id}/calls/${cid}/note-template?prior=1&bound=1`, null, G.agent));
  const v = ok(await call('POST', `/guarantees/${g.id}/calls/${cid}/honor`, {terms_hash: g.h, amount: tpl.amount, signature: await sign(G, guaranteeStatements.honor(g.h, cid, tpl.amount)),
    credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: await basis.signHex(G.pubkey, tpl.message_hex, G.secret), prior_total: tpl.prior_total,
      prior_timestamp: tpl.prior_timestamp, prior_signature: await basis.signHex(G.pubkey, tpl.prior_message_hex, G.secret)}}, G.agent));
  assert.equal(v.calls.find(c => c.call_id === cid).state, 'honored');
}
const view = async (P, g) => ok(await call('GET', `/guarantees/${g.id}`, null, P.agent));
const release = async (P, g) => call('POST', `/guarantees/${g.id}/release`, {terms_hash: g.h, signature: await sign(P, guaranteeStatements.release(g.h))}, P.agent);
const meOf = async P => ok(await call('GET', '/me', null, P.agent));
const heldOf = async P => (await meOf(P)).position.held_for_backers ?? 0;
const subrogationsOf = cid => Object.values(pilot.s.transfers).filter(t => t.subrogation?.call_id === cid);
const openOf = cid => subrogationsOf(cid).find(t => t.state === 'collecting' || t.state === 'applying');
// A consent poll as one a full retry window later (each poll looks at a call at most once per SUBROGATION_RETRY_MS).
// The test's clock stays the tracker's: a transfer's timestamp is never ahead of the tracker's own clock.
const later = () => { pilot.subrogationTried?.clear(); };
// What a refusal's cooldown, or an expiry, would be after that much time: the record's own times moved back.
const aged = (id, ms) => { const t = pilot.s.transfers[id]; t.updated_at = iso(Date.parse(t.updated_at) - ms); t.created_at = iso(Date.parse(t.created_at) - ms); };

// =================================================================================================================
test('the full chain: 1,000,000 honored, release refused, nothing asked of 0.8.0 clients, the three sign, the tracker moves I -> C to I -> G, and a set-off with G cancels it', async t => {
  if (!live(t)) return;
  const I = await party('issuer'), C = await party('creditor'), G = await party('backer');
  await directNote(I, C, M);
  const g = await guarantee(G, I, C, M);
  const cid = await callIt(C, g, M);
  await honor(G, g, cid);
  assert.equal(await heldOf(C), M, 'the paid part of I\'s note is held for the backer');
  assert.equal((await meOf(I)).position.owed_to_backers, M);
  // Before the move, the creditor cannot release: the backer has nothing back (Wave 13A).
  const r1 = refused(await release(C, g), 409, 'not_repaid');
  assert.deepEqual([r1.honored, r1.recovered_for_backer, r1.unrecovered, r1.issuer_owes_creditor], [M, 0, M, M]);
  assert.match(r1.message, /moved to the backer \(subrogation\), is recovered, or .* no longer owes you/);

  // Clients of 0.8.0 declare no subrogation role: nothing is opened, and nothing waits for anyone.
  for (const P of [I, C, G]) assert.deepEqual(await consentsOf(P), [], `${P.handle}: no consent item`);
  later();
  for (const P of [I, C, G]) await consentsOf(P);
  assert.deepEqual(subrogationsOf(cid), [], 'never opened while the holder or the backer cannot sign it');
  let cv = (await view(C, g)).calls.find(c => c.call_id === cid);
  assert.deepEqual(cv.subrogation, {state: 'waiting', amount: M, waiting_for: 'your_client'}, 'the creditor is told its own client is what is missing');
  assert.deepEqual((await view(G, g)).calls.find(c => c.call_id === cid).subrogation, {state: 'waiting', amount: M, waiting_for: 'counterparty'});

  // The creditor's client declares the role: still nothing (the backer's cannot sign it yet). The backer's does: opened.
  await declare(C, NEW);
  assert.deepEqual(await consentsOf(C), []);
  assert.deepEqual(subrogationsOf(cid), []);
  await declare(G, NEW);
  const gItems = await consentsOf(G);
  assert.equal(gItems.length, 1, 'the backer\'s poll opens it');
  const vt = gItems[0].id, tr = pilot.s.transfers[vt];
  assert.deepEqual([tr.state, tr.deal_id, tr.amount, tr.subrogation], ['collecting', null, M, {guarantee_id: g.id, call_id: cid, amount: M}]);
  assert.equal(tr.timestamp % 1000, 999);
  const gi = gItems[0];
  assert.deepEqual([gi.kind, gi.your_roles, gi.edges.length, gi.edges[0].edge, gi.edges[0].your_role, gi.edges[0].slots, gi.edges[0].change],
    ['transfer', ['payee'], 1, `${I.pubkey}>${G.pubkey}`, 'creditor', ['prior', 'new'], M]);
  assert.equal('deal' in gi.context, false, 'no deal: a subrogation pays none');
  const honorNote = pilot.s.guarantees[g.id].calls.find(c => c.id === cid).note;
  assert.deepEqual(gi.context.subrogation, {guarantee_id: g.id, call_id: cid, amount: M, backer: {id: G.id, pubkey: G.pubkey}, issuer: {id: I.id, pubkey: I.pubkey},
    holder: {id: C.id, pubkey: C.pubkey}, honor_note: {total: honorNote.total, timestamp: honorNote.timestamp, signature: honorNote.signature}});
  assert.ok(await basis.verify(G.pubkey, await msg(G.pubkey, C.pubkey, honorNote.total, honorNote.timestamp), honorNote.signature), 'the honor note is the backer\'s own signature');
  assert.equal('backing_warning' in gi || 'portable_backing' in gi, false);
  // The issuer, a released client: listed as any transfer of its own debt (it reads no deal), with no honor note.
  const ii = await itemFor(I, vt);
  assert.deepEqual([ii.your_roles, ii.edges.map(e => [e.your_role, e.slots, e.change]), ii.summary], [['issuer'], [['issuer', ['new'], -M], ['issuer', ['new'], M]], {your_net_change_PC: 0, your_total_owed_change_PC: 0}]);
  assert.equal('honor_note' in ii.context.subrogation, false);
  assert.equal('deal' in ii.context, false);
  // A holder whose client declares no subrogation role (as 0.8.0's) is not shown its item, which that client would refuse.
  await declare(C, OLD);
  assert.deepEqual(await consentsOf(C), [], 'hidden from a client that does not sign subrogations');
  assert.equal((await meOf(C)).features.consent_roles.includes('subrogation'), false);
  await declare(C, NEW);
  const ci = await itemFor(C, vt);
  assert.deepEqual([ci.your_roles, ci.edges.map(e => [e.edge, e.your_role, e.slots.slice().sort(), e.change])], [['payer'],
    [[`${I.pubkey}>${C.pubkey}`, 'creditor', ['new', 'prior'], -M], [`${I.pubkey}>${G.pubkey}`, 'payer', ['new'], M]]]);
  assert.equal((await meOf(C)).features.consent_roles.includes('subrogation'), true);
  cv = (await view(C, g)).calls.find(c => c.call_id === cid);
  assert.deepEqual([cv.subrogation.state, cv.subrogation.transfer_id, cv.subrogation.waiting_for], ['signing', vt, ['issuer', 'you', 'backer']]);

  // Collecting holds nothing, and the held part stays held: the creditor still cannot release.
  assert.equal(await heldOf(C), M);
  refused(await release(C, g), 409, 'not_repaid');
  // A signature over other totals is refused, and nothing is recorded.
  refused(await sign_(C, vt, {tamper: true}), 403, 'bad_signature');
  assert.deepEqual(Object.keys(pilot.s.transfers[vt].slots), []);

  // The three sign as their clients would; the last signature applies it on the tracker.
  assert.equal(ok(await sign_(G, vt)).state, 'collecting');
  assert.equal(ok(await sign_(I, vt)).state, 'collecting');
  const done = ok(await sign_(C, vt));
  assert.equal(done.state, 'applied', JSON.stringify(pilot.s.transfers[vt].result));
  assert.deepEqual([await owed(I, C), await owed(I, G)], [0, M], 'the tracker: I -> C fell by 1,000,000 and I -> G rose by it');
  const after = await edge(I, G);
  assert.equal(after.timestamp, tr.timestamp);
  assert.equal(after.signature, pilot.s.transfers[vt].slots.issuer_to.signature, 'the new note is the issuer\'s own signature');
  assert.equal(await heldOf(C), 0, 'held_for_backers fell with C\'s claim, in the same step');
  assert.equal('owed_to_backers' in (await meOf(I)).position, false, 'nothing of I\'s debt is held for backers now');
  const c = pilot.s.guarantees[g.id].calls.find(x => x.id === cid);
  assert.deepEqual([c.state, c.subrogated_amount, c.subrogation_transfer_id], ['honored', M, vt]);
  const gv = await view(G, g);
  assert.deepEqual([gv.subrogated_to_backer, gv.recovered_for_backer, gv.honored, gv.debt.subrogated_to_backers, gv.issuer_owes_creditor], [M, M, M, M, 0]);
  assert.deepEqual(gv.calls.find(x => x.call_id === cid).subrogation, {state: 'done', amount: M, transfer_id: vt, at: c.subrogated_at});
  assert.ok(gv.history.some(h => h.event === 'subrogated' && h.call_id === cid && h.amount === M && h.transfer_id === vt));
  assert.ok(gv.what_this_means.includes('subrogated_to_backer'));
  // Each party's receipt: the transfer's own view.
  const tv = ok(await call('GET', `/transfers/${vt}`, null, G.agent));
  assert.deepEqual([tv.state, tv.subrogation, tv.deal ?? null], ['applied', {guarantee_id: g.id, call_id: cid, amount: M}, null]);
  // The journal and the tracker agree, edge by edge.
  assert.ok((await pilot.reconcile()).every(r => r.status === 'match'), 'reconciled');
  // The release is no longer refused: what the backer paid is back with it, as I's note.
  assert.equal(ok(await release(C, g)).state, 'released');
  // Never opened again for that call.
  later();
  for (const P of [I, C, G]) assert.deepEqual((await consentsOf(P)).filter(x => x.id !== vt), []);
  assert.equal(subrogationsOf(cid).length, 1);

  // G owes I 1,000,000 by its own note: the two-party set-off the clearing engine proposes cancels I -> G to 0.
  await directNote(G, I, M);
  const vs = await clearTwo(I, G);
  assert.deepEqual([await owed(I, G), await owed(G, I)], [0, 0], 'I settled what it owed G by set-off, on the tracker');
  assert.ok(pilot.s.setoffs[vs].edges.some(e => e.edge === `${I.pubkey}>${G.pubkey}` && e.decrease === M));
  // The evidence: a subrogation is no note taken by transfer.
  assert.equal(ok(await call('GET', `/participants/${I.id}`)).public_position.evidence.acceptance.taken_by_transfer.PC, 0);
});

test('portable cover (valun-guarantee/2 and /3): I -> B -> C, C calls G for 250, the subrogation moves the call\'s own units of I -> C to I -> G, and I settles 250 with G by set-off', async t => {
  if (!live(t)) return;
  for (const protocol of [GUARANTEE_PROTOCOL_V2, GUARANTEE_PROTOCOL_V3]) {
    const I = await party('p-issuer', {features: NEW}), B = await party('p-first', {features: NEW}), C = await party('p-holder', {features: NEW}), G = await party('p-backer', {features: NEW});
    const D = await delivered(I, B, 400);
    assert.equal(ok(await completeBound(I, D)).status, 'note_issued');
    const g = await guarantee(G, I, B, 400, {protocol, scope: 'current_holder_of_deal', origin_deal_id: D, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo',
      ...(protocol === GUARANTEE_PROTOCOL_V3 ? {backing_level: 'promise_only', collateral_ref: null, surety_fee: {bps_or_flat: {type: 'bps', value: 0}, payer: I.id, paid_deal_id: null}} : {})});
    // B pays C 300 with I's note: the cover follows the units (FIFO).
    const d2 = await delivered(B, C, 300);
    const p = ok(await payWith(B, d2, I));
    const vt0 = p.transfer.id;
    if (pilot.s.transfers[vt0].state !== 'applied') {
      for (const P of [I, C]) { const it = (await consentsOf(P)).find(x => x.id === vt0); if (it) ok(await call('POST', `/consents/${vt0}`, await transferBody(P, it), P.agent)); }
    }
    assert.equal(pilot.s.transfers[vt0].state, 'applied', protocol);
    assert.deepEqual([await owed(I, B), await owed(I, C)], [100, 300]);
    const cid = await callIt(C, g, 250);
    // The honor opens the subrogation at once: the holder's and the backer's clients sign it by themselves.
    await honor(G, g, cid);
    assert.equal(await heldOf(C), 250);
    const vt = openOf(cid)?.id;
    assert.ok(vt, `${protocol}: opened after the honor`);
    for (const P of [G, I, C]) ok(await sign_(P, vt));
    assert.equal(pilot.s.transfers[vt].state, 'applied', JSON.stringify(pilot.s.transfers[vt].result));
    assert.deepEqual([await owed(I, C), await owed(I, G), await heldOf(C)], [50, 250, 0], protocol);
    // The lot ledger: the call's own 250 units moved to G with no cover; C keeps 50, with the cover the call did not take.
    const lot = pilot.s.origin_lots[D];
    const units = P => lot.slices.filter(s => s.holder_id === P.id).reduce((a, s) => a + s.units, 0);
    assert.deepEqual([units(B), units(C), units(G)], [100, 50, 250], protocol);
    assert.deepEqual(lot.cover[g.id], {[B.id]: 100, [C.id]: 50}, 'C keeps the cover of what no backer paid it for');
    assert.deepEqual(logs.filter(l => /ALARM/.test(l)), [], 'no lot alarm');
    assert.equal(lot.cover[g.id]?.[G.id] ?? 0, 0, 'no cover moved to the backer');
    const hv = await view(C, g);
    assert.deepEqual([hv.your_role, hv.your_covered_units, hv.subrogated_to_backer, hv.recovered_for_backer], ['holder', 50, 250, 250], protocol);
    assert.equal(hv.callable_now, 50, 'C may still call the cover of what it holds and no backer paid for');
    assert.deepEqual((await view(G, g)).subrogated_to_backer, 250);
    assert.ok((await pilot.reconcile()).every(r => r.status === 'match'), `${protocol}: reconciled`);
    // I settles 250 with G: G hires I (its own note of 250 to I), and the set-off cancels both.
    await directNote(G, I, 250);
    await clearTwo(I, G);
    assert.deepEqual([await owed(I, G), await owed(G, I)], [0, 0], protocol);
  }
});

test('while a subrogation collects, the held part cannot be spent; a payment with the rest supersedes it, and it opens again', async t => {
  if (!live(t)) return;
  const I = await party('a-issuer', {features: NEW}), C = await party('a-creditor', {features: NEW}), G = await party('a-backer', {features: NEW}), S = await party('a-seller', {features: NEW});
  await directNote(I, C, 400);
  const g = await guarantee(G, I, C, 300);
  const cid = await callIt(C, g, 300);
  await honor(G, g, cid);
  const first = openOf(cid);
  assert.ok(first, 'opened at the honor');
  // C buys from S and tries to pay 200 with I's note: only 100 of it is not held, so it is refused (held_for_backers).
  const big = await delivered(C, S, 200);
  const r = refused(await call('GET', `/deals/${big}/transfer-template?issuer=${I.id}`, null, C.agent), 409, 'insufficient_claim');
  assert.match(r.message, /held: backers already paid you that much/);
  // 100 of it is free: that payment goes ahead, and the collecting subrogation gives way to it at once.
  const small = await delivered(C, S, 100);
  const p = ok(await payWith(C, small, I));
  assert.deepEqual([pilot.s.transfers[first.id].state, pilot.s.transfers[first.id].result.code], ['failed', 'payment_attempt']);
  for (const P of [I, S]) { const it = (await consentsOf(P)).find(x => x.id === p.transfer.id); if (it) ok(await call('POST', `/consents/${p.transfer.id}`, await transferBody(P, it), P.agent)); }
  assert.equal(pilot.s.transfers[p.transfer.id].state, 'applied');
  assert.deepEqual([await owed(I, C), await heldOf(C)], [300, 300], 'the held part stayed');
  // A later poll opens it again on the edge as it is now, and the three sign.
  later();
  const items = await consentsOf(G);
  const again = items.find(x => pilot.s.transfers[x.id]?.subrogation?.call_id === cid);
  assert.ok(again && again.id !== first.id, 'opened again');
  assert.equal(again.edges[0].before, null, 'I -> G had nothing');
  for (const P of [G, I, C]) ok(await sign_(P, again.id));
  assert.equal(pilot.s.transfers[again.id].state, 'applied');
  assert.deepEqual([await owed(I, C), await owed(I, G), await heldOf(C)], [0, 300, 0]);
});

test('a refusal waits 24 hours; an expired one opens again; a server-run holder signs at once', async t => {
  if (!live(t)) return;
  const I = await party('r-issuer', {features: NEW}), C = await party('r-creditor', {features: NEW}), G = await party('r-backer', {features: NEW});
  await directNote(I, C, 50);
  const g = await guarantee(G, I, C, 50);
  const cid = await callIt(C, g, 50);
  await honor(G, g, cid);
  const first = openOf(cid);
  ok(await call('POST', `/consents/${first.id}/refuse`, {reason: 'not now'}, G.agent));
  assert.equal(pilot.s.transfers[first.id].state, 'refused');
  later();
  for (const P of [I, C, G]) await consentsOf(P);
  assert.equal(openOf(cid), undefined, 'not opened again within 24 hours of a refusal');
  assert.deepEqual((await view(G, g)).calls.find(c => c.call_id === cid).subrogation.waiting_for, 'your_refusal');
  assert.deepEqual((await view(C, g)).calls.find(c => c.call_id === cid).subrogation.waiting_for, 'refused');
  aged(first.id, SUBROGATION_REFUSED_COOLDOWN_MS + 1000);
  later();
  await consentsOf(C);
  const second = openOf(cid);
  assert.ok(second, 'opened again after the cooldown');
  // Unsigned until it expires: then the next poll opens a new one.
  pilot.s.transfers[second.id].expires_at = iso(now() - 1000);
  later();
  await consentsOf(I);
  assert.equal(pilot.s.transfers[second.id].state, 'expired');
  const third = openOf(cid);
  assert.ok(third && third.id !== second.id, 'an expired one opens again');
  for (const P of [I, C, G]) ok(await sign_(P, third.id));
  assert.equal(pilot.s.transfers[third.id].state, 'applied');
  assert.deepEqual([await owed(I, C), await owed(I, G)], [0, 50]);

  // A holder the server runs (as sandbox-exact): its slots are signed when it is opened; the other two sign theirs.
  const I2 = await party('s-issuer', {features: NEW}), C2 = await party('s-creditor', {serverRun: true}), G2 = await party('s-backer', {features: NEW});
  await directNote(I2, C2, 70);
  const g2 = await guarantee(G2, I2, C2, 70);
  const cid2 = 'vgc_' + rnd(8);
  ok(await call('POST', `/guarantees/${g2.id}/calls`, {call_id: cid2, amount: 70, terms_hash: g2.h, signature: await sign(C2, guaranteeStatements.call(g2.h, cid2, 70))}, C2.agent), 201);
  await honor(G2, g2, cid2);
  const s = openOf(cid2);
  assert.ok(s, 'opened: the server signs for its holder');
  assert.deepEqual(['from_recipient_prior', 'from_recipient', 'from_recipient_to'].map(k => !!s.slots[k]?.server_signed), [true, true, true]);
  for (const P of [I2, G2]) ok(await sign_(P, s.id));
  assert.equal(pilot.s.transfers[s.id].state, 'applied');
  assert.deepEqual([await owed(I2, C2), await owed(I2, G2)], [0, 70]);
});

test('a key rotation before the subrogation leaves the hold as it is and opens nothing on the frozen note', async t => {
  if (!live(t)) return;
  const I = await party('k-issuer', {features: NEW}), C = await party('k-creditor', {features: OLD}), G = await party('k-backer', {features: NEW});
  await directNote(I, C, 80);
  const g = await guarantee(G, I, C, 80);
  const cid = await callIt(C, g, 80);
  await honor(G, g, cid);
  assert.equal(openOf(cid), undefined, 'C\'s client signs no subrogation yet');
  // C's owner replaces its agent key: I's note to C's old key is frozen there, held as before.
  const code = ok(await call('POST', '/owner/revoke-agent', {confirm_freeze_outstanding: true}, C.owner)).enrollment_code;
  const key = await basis.keygen();
  const pop = await basis.signHex(key.pubkey_hex, hex(statements.enroll(C.id, key.pubkey_hex, sha(code))), key.secret_hex);
  const e = ok(await call('POST', '/enroll', {participant_id: C.id, code, pubkey: key.pubkey_hex, signature: pop}), 201);
  tokens.delete(C.agent);
  Object.assign(C, {pubkey: key.pubkey_hex, secret: key.secret_hex, agent: e.agent_token, features: NEW});
  tokens.set(C.agent, C);
  await declare(C, NEW);
  later();
  for (const P of [I, C, G]) await consentsOf(P);
  assert.equal(openOf(cid), undefined, 'nothing opens on the frozen edge');
  assert.deepEqual((await view(C, g)).calls.find(x => x.call_id === cid).subrogation, {state: 'waiting', amount: 80, waiting_for: 'your_key_changed'});
  const pos = (await meOf(C)).position;
  assert.equal(pos.held_for_backers, 80, 'the hold stays on the note under the old key');
  assert.equal(await owed(I, {pubkey: pilot.s.participants[C.id].past_pubkeys[0].pubkey}), 80);
  refused(await release(C, g), 409, 'not_repaid');
});
