// Root-Cause Cluster C2 regressions (fix inbox #215, #216, #230) over real HTTP against a real Basis tracker v4.4.1
// (port 3172):
//   - empirical tracker v4.4.1 proof: transfer and set-off novations require signatures under the exact pubkey on the edge;
//   - #215 (sev:high): active guarantees bind the backer participant across key revocation and re-enrollment (creditor can
//     call while backer has no enrolled key so the honor/default clock ticks immediately, re-enrolled backer key honors,
//     and un-enrolled backer that ignores calls accrues overdue default on its public record);
//   - #216 §2: held_for_backers applies once per (issuer, creditor) participant pair, allocated to frozen historical-key
//     edges first and spilling only any remainder onto the active-key edge, so claims, spendable_notes, payment-options
//     and live transfers agree 100%;
//   - #230 (M-088) & #216 §1, §3: transfer-template and pay-by-transfer on issuer-rotated or holder-rotated notes return
//     explicit 409 frozen_key (never false insufficient_claim "you hold less than ..."), payment-options lists one entry
//     per issuer (including holder-rotated notes), revoke-agent warns about active_guarantees / frozen notes / enroll CLI,
//     and participant/deal views surface key-rotation notices and role-specific party labels.
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {Basis, makeSignerRunner} from '../lib/basis.mjs';
import {Pilot, PilotStore, PILOT_TOKEN_ID, PILOT_DENOMINATION, termsHash, statements, guaranteeStatements, circulationStatements, NETWORK, PROTOCOL} from '../lib/pilot/core.mjs';
import {GUARANTEE_PROTOCOL, COVERS} from '../lib/pilot/guarantees.mjs';
import {validateCaps} from '../lib/pilot/caps.mjs';
import {TRACKER_SHA256_PINS} from '../lib/pilot/pins.mjs';
import {quoteDigest} from '../lib/pilot/novation.mjs';
import {createPilotRoutes} from '../lib/pilot/http.mjs';
import {createHandler} from '../lib/http.mjs';
import {startTracker, runner, signerPath, capabilities, trackerSha256} from './tracker-harness.mjs';

const TRACKER_PORT = 3172, ADMIN = 'c2-key-rotation-admin', ADM = {'x-valun-admin': ADMIN}, H = 3600e3;
let tracker, server, base, basis, pilot, storeDir, enabled = false, skipWhy = 'the tracker did not start', clockOffset = 0;
const serverKeys = new Map(), tokens = new Map();
const now = () => Date.now() + clockOffset;
const hex = s => Buffer.from(s, 'utf8').toString('hex');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const rnd = n => crypto.randomBytes(n).toString('hex');

before(async () => {
  tracker = await startTracker(TRACKER_PORT, {servedTokenId: PILOT_TOKEN_ID});
  const caps = await capabilities(tracker.url), v = validateCaps(caps);
  const bin = caps ? await trackerSha256() : null;
  enabled = v.ok && TRACKER_SHA256_PINS.includes(bin);
  skipWhy = !caps ? 'tracker reports no capabilities' : !v.ok ? `capabilities invalid: ${v.reason}` : !enabled ? `basis_server ${bin} is not pinned` : '';
  if (!enabled) return;
  storeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-c2-keyrot-'));
  basis = new Basis({trackerUrl: tracker.url, trackerNftId: tracker.nft, denomination: PILOT_DENOMINATION, runSigner: makeSignerRunner({mode: runner, signerPath})});
  pilot = new Pilot({store: new PilotStore(storeDir), basis, now, circulation: 'on', trackerCaps: caps, trackerSha256: bin, log: () => {}});
  assert.equal(pilot.mode, 'on');
  pilot.serverSigner = {has: id => serverKeys.has(id), signFor: (id, msgHex) => {
    const k = serverKeys.get(id);
    return basis.signHex(k.pubkey, msgHex, k.secret);
  }};
  server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: '.', pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000}, adminTokenHash: sha(ADMIN)})}));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  if (server) { server.closeAllConnections?.(); server.close(); }
  await tracker?.stop();
  if (storeDir) fs.rmSync(storeDir, {recursive: true, force: true, maxRetries: 5, retryDelay: 200});
});

const live = t => { if (!enabled) { t.skip(skipWhy); return false; } return true; };

async function call(method, p, body, token, headers = {}) {
  const P = token ? tokens.get(token) : null;
  const h = {'content-type': 'application/json', ...(token ? {authorization: `Bearer ${token}`} : {}), ...(P?.features && token === P.agent ? {'x-valun-features': P.features} : {}), ...headers};
  const r = await fetch(base + '/pilot/v1' + p, {method, headers: h, body: body === undefined || body === null ? undefined : JSON.stringify(body)});
  const text = await r.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* ignore */ }
  return {status: r.status, body: json};
}
const ok = (r, status = 200) => { assert.equal(r.status, status, JSON.stringify(r.body)?.slice(0, 800)); return r.body; };
const refused = (r, status, code, what = '') => {
  assert.equal(r.status, status, `${what}: expected ${status} ${code}, got ${r.status} ${JSON.stringify(r.body)?.slice(0, 500)}`);
  assert.equal(r.body?.error, code, `${what}: expected ${code}, got ${JSON.stringify(r.body)?.slice(0, 500)}`);
  return r.body;
};

const TEST_MANDATE = {approve_above: 1000, max_issue_per_deal: 200, max_issue_outstanding: 5000, max_accept_per_deal: 200, max_accept_per_issuer: 5000};
const CIRCULATING = {accept_transfers: true, accept_notes_from: 'any', novate_own_debt: true, pay_with_held_notes: 'when_asked', auto_clear: true};
let seq = 0;

async function party(name, {mandate = {}, serverRun = false, roles = 'setoff,issuer,creditor', displayName = null} = {}) {
  const handle = `c2-${++seq}-${name}`.slice(0, 24);
  const inv = ok(await call('POST', '/admin/invites', {note: handle}, null, ADM), 201);
  const j = ok(await call('POST', '/join', {invite: inv.code, handle, ...(displayName ? {display_name: displayName} : {}), operator: `operator of ${handle}`}), 201);
  const key = await basis.keygen();
  const pop = await basis.signHex(key.pubkey_hex, hex(statements.enroll(j.participant_id, key.pubkey_hex, sha(j.enrollment_code))), key.secret_hex);
  const e = ok(await call('POST', '/enroll', {participant_id: j.participant_id, code: j.enrollment_code, pubkey: key.pubkey_hex, signature: pop}), 201);
  const P = {id: j.participant_id, handle, display_name: displayName ?? handle, pubkey: key.pubkey_hex, secret: key.secret_hex,
    agent: e.agent_token, owner: j.owner_token, features: roles ? `consents/1;roles=${roles}` : null};
  tokens.set(P.agent, P); tokens.set(P.owner, P);
  ok(await call('PUT', '/owner/mandate', {...TEST_MANDATE, ...CIRCULATING, ...mandate}, P.owner));
  if (serverRun) serverKeys.set(P.id, {pubkey: P.pubkey, secret: P.secret});
  if (roles) ok(await call('GET', '/me', null, P.agent));
  return P;
}

async function reenroll(P, enrollmentCode) {
  const key = await basis.keygen();
  const pop = await basis.signHex(key.pubkey_hex, hex(statements.enroll(P.id, key.pubkey_hex, sha(enrollmentCode))), key.secret_hex);
  const e = ok(await call('POST', '/enroll', {participant_id: P.id, code: enrollmentCode, pubkey: key.pubkey_hex, signature: pop}), 201);
  P.pubkey = key.pubkey_hex;
  P.secret = key.secret_hex;
  P.agent = e.agent_token;
  tokens.set(P.agent, P);
  if (serverKeys.has(P.id)) serverKeys.set(P.id, {pubkey: P.pubkey, secret: P.secret});
  if (P.features) ok(await call('GET', '/me', null, P.agent));
  return e;
}

const sign = (P, stmt) => basis.signHex(P.pubkey, hex(stmt), P.secret);
const msg = async (i, r, total, ts) => (await basis.noteMessage({issuer: i, recipient: r, total, timestamp: ts})).message_hex;
const pa = async (i, r, total, priorTs, ts) => (await basis.priorAckMessage({issuer: i, recipient: r, priorTotal: total, priorTimestamp: priorTs, timestamp: ts})).message_hex;

function dealTerms(proposer, payer, payee, price, extra = {}) {
  const t = now();
  return {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: tracker.nft, denomination: PILOT_DENOMINATION, deal_id: 'vd_' + rnd(8), version: 1, prior_terms_hash: null,
    nonce: rnd(16), proposer: proposer.id, payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
    service: {title: 'Audit brief', description: 'Verify key-rotation state transitions.', deliverable: 'markdown summary'},
    price: {amount: price, unit: 'PC'}, consideration: 'credit_note_on_delivery_accepted',
    deliver_by: new Date(t + 48 * H).toISOString(), offer_expires_at: new Date(t + 24 * H).toISOString(), ...extra};
}

async function deliveredDeal(payer, payee, price, extra = {}) {
  const t = dealTerms(payer, payer, payee, price, extra), h = termsHash(t);
  const d = ok(await call('POST', '/deals', {terms: t, terms_hash: h, signature: await sign(payer, statements.propose(h))}, payer.agent), 201);
  assert.equal(ok(await call('POST', `/deals/${d.id}/accept`, {terms_hash: h, signature: await sign(payee, statements.accept(h))}, payee.agent)).status, 'agreed');
  const content = `deliverable for ${d.id} (${rnd(4)})`, dh = sha(content);
  ok(await call('POST', `/deals/${d.id}/deliver`, {terms_hash: h, content, sha256: dh, signature: await sign(payee, statements.deliver(h, dh))}, payee.agent));
  return d.id;
}

async function issueNoteOnDeal(payer, payee, price) {
  const id = await deliveredDeal(payer, payee, price);
  const d = ok(await call('GET', `/deals/${id}`, null, payer.agent));
  const tpl = ok(await call('GET', `/deals/${id}/credit-note-template?bound=1`, null, payer.agent));
  const m = await msg(tpl.issuer_pubkey, tpl.recipient_pubkey, tpl.total, tpl.timestamp);
  const p = await pa(tpl.issuer_pubkey, tpl.recipient_pubkey, tpl.prior_total, tpl.prior_timestamp, tpl.timestamp);
  const done = ok(await call('POST', `/deals/${id}/complete`, {
    terms_hash: d.agreement.terms_hash, deliverable_sha256: d.delivery.sha256,
    signature: await sign(payer, statements.complete(d.agreement.terms_hash, d.delivery.sha256)),
    credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: await basis.signHex(payer.pubkey, m, payer.secret),
      prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: await basis.signHex(payer.pubkey, p, payer.secret)},
  }, payer.agent));
  assert.equal(done.status, 'note_issued');
  return id;
}

async function payByTransfer(payer, dealId, issuer) {
  const tpl = ok(await call('GET', `/deals/${dealId}/transfer-template?issuer=${issuer.id}`, null, payer.agent));
  const T = tpl.timestamp, fb = tpl.from_edge.before, tb = tpl.to_edge.before;
  const fromEdge = tpl.from_edge.edge, toEdge = tpl.to_edge.edge;
  const sigs = {
    [`${fromEdge}:prior`]: await basis.signHex(payer.pubkey, await pa(tpl.issuer.pubkey, payer.pubkey, fb.total, fb.timestamp, T), payer.secret),
    [`${fromEdge}:new`]: await basis.signHex(payer.pubkey, await msg(tpl.issuer.pubkey, payer.pubkey, tpl.from_edge.new_total, T), payer.secret),
    [`${toEdge}:new`]: await basis.signHex(payer.pubkey, await msg(tpl.issuer.pubkey, tpl.payee.pubkey, tpl.to_edge.new_total, T), payer.secret),
  };
  const q = quoteDigest({network: NETWORK, tracker_nft_id: tracker.nft, denomination: PILOT_DENOMINATION, deal_id: dealId,
    terms_hash: tpl.terms_hash, deliverable_sha256: tpl.deliverable_sha256, issuer_pubkey: tpl.issuer.pubkey,
    payer_pubkey: payer.pubkey, payee_pubkey: tpl.payee.pubkey, amount: tpl.amount});
  return call('POST', `/deals/${dealId}/pay-by-transfer`, {
    issuer_id: issuer.id, timestamp: T, from_prior_total: fb.total, to_prior_total: tb ? tb.total : 0,
    from_prior_timestamp: fb.timestamp, to_prior_timestamp: tb ? tb.timestamp : 0, quote_digest: q,
    terms_hash: tpl.terms_hash, deliverable_sha256: tpl.deliverable_sha256,
    completion_signature: await sign(payer, statements.complete(tpl.terms_hash, tpl.deliverable_sha256)),
    pay_signature: await sign(payer, circulationStatements.pay(dealId, q)),
    signatures: sigs,
  }, payer.agent);
}

function gTerms(backer, issuer, creditor, cap, {dueIn = 0, window = 6 * H, honorHours = 24} = {}) {
  const t = now();
  return {protocol: GUARANTEE_PROTOCOL, network: NETWORK, tracker_nft_id: tracker.nft, denomination: PILOT_DENOMINATION,
    guarantee_id: 'vg_' + rnd(8), nonce: rnd(16),
    backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey}, creditor: {id: creditor.id, pubkey: creditor.pubkey},
    cap: {amount: cap, unit: 'PC'}, covers: COVERS,
    due_at: new Date(t + dueIn).toISOString(), expires_at: new Date(t + dueIn + window).toISOString(),
    honor_within_hours: honorHours, offer_expires_at: new Date(t + H).toISOString(), note: 'C2 guarantee backing'};
}

async function activeGuarantee(backer, issuer, creditor, cap, opts = {}) {
  const t = gTerms(backer, issuer, creditor, cap, opts), h = termsHash(t);
  const g = ok(await call('POST', '/guarantees', {terms: t, terms_hash: h, signature: await sign(backer, guaranteeStatements.offer(h))}, backer.agent), 201);
  const acc = ok(await call('POST', `/guarantees/${g.guarantee_id}/accept`, {terms_hash: h, signature: await sign(creditor, guaranteeStatements.accept(h))}, creditor.agent));
  assert.equal(acc.state, 'active');
  return acc;
}

async function honorCall(backer, gid, callId, termsHashVal) {
  const tpl = ok(await call('GET', `/guarantees/${gid}/calls/${callId}/note-template?bound=1`, null, backer.agent));
  const m = await msg(tpl.issuer_pubkey, tpl.recipient_pubkey, tpl.total, tpl.timestamp);
  const p = await pa(tpl.issuer_pubkey, tpl.recipient_pubkey, tpl.prior_total, tpl.prior_timestamp, tpl.timestamp);
  return ok(await call('POST', `/guarantees/${gid}/calls/${callId}/honor`, {
    terms_hash: termsHashVal, amount: tpl.amount,
    signature: await sign(backer, guaranteeStatements.honor(termsHashVal, callId, tpl.amount)),
    credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: await basis.signHex(backer.pubkey, m, backer.secret),
      prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: await basis.signHex(backer.pubkey, p, backer.secret)},
  }, backer.agent));
}

// =====================================================================================================================
// 1. Empirical tracker v4.4.1 proof: why revoked-key edges are frozen_key for novations
// =====================================================================================================================
test('v441 tracker enforces exact edge pubkeys on transfer (invalid_signature) and setoff (invalid_setoff)', async t => {
  if (!live(t)) return;
  const K1 = await basis.keygen(), K2 = await basis.keygen(), B = await basis.keygen(), C = await basis.keygen();
  const baseTs = now() - 20_000;
  await basis.issueNote({issuer: K1.pubkey_hex, recipient: B.pubkey_hex, total: 50, secretHex: K1.secret_hex, timestamp: baseTs});
  const n1 = await basis.note(K1.pubkey_hex, B.pubkey_hex);
  assert.equal(Number(n1.amount_collected), 50);

  // Signing issuer_from / issuer_to with rotated key K2 for an edge created under K1 is rejected by v441 with 400 invalid_signature.
  const tsTr = n1.timestamp + (999 - (n1.timestamp % 1000)) + 1000;
  const rTr = await basis.transfer({
    issuer_pubkey: K1.pubkey_hex, from_recipient_pubkey: B.pubkey_hex, to_recipient_pubkey: C.pubkey_hex,
    denomination: PILOT_DENOMINATION, amount: 30, timestamp: tsTr,
    issuer_from_signature: await basis.signHex(K2.pubkey_hex, await msg(K1.pubkey_hex, B.pubkey_hex, 20, tsTr), K2.secret_hex),
    issuer_to_signature: await basis.signHex(K2.pubkey_hex, await msg(K1.pubkey_hex, C.pubkey_hex, 30, tsTr), K2.secret_hex),
    from_recipient_prior_signature: await basis.signHex(B.pubkey_hex, await pa(K1.pubkey_hex, B.pubkey_hex, 50, n1.timestamp, tsTr), B.secret_hex),
    from_recipient_signature: await basis.signHex(B.pubkey_hex, await msg(K1.pubkey_hex, B.pubkey_hex, 20, tsTr), B.secret_hex),
    from_recipient_to_signature: await basis.signHex(B.pubkey_hex, await msg(K1.pubkey_hex, C.pubkey_hex, 30, tsTr), B.secret_hex),
    to_recipient_prior_signature: await basis.signHex(C.pubkey_hex, await pa(K1.pubkey_hex, C.pubkey_hex, 0, 0, tsTr), C.secret_hex),
    to_recipient_signature: await basis.signHex(C.pubkey_hex, await msg(K1.pubkey_hex, C.pubkey_hex, 30, tsTr), C.secret_hex),
    from_prior_total: 50, to_prior_total: 0, from_prior_timestamp: n1.timestamp, to_prior_timestamp: 0,
  });
  assert.equal(rTr.status, 400);
  assert.equal(rTr.code, 'invalid_signature');

  // Set-off across K1->B and B->K2 is rejected by v441 with 400 invalid_setoff (flow conservation is per pubkey).
  await basis.issueNote({issuer: B.pubkey_hex, recipient: K2.pubkey_hex, total: 50, secretHex: B.secret_hex, timestamp: tsTr + 101});
  const tsSetoff = tsTr + 999; // ends in 998
  const rSo = await basis.setoff({
    denomination: PILOT_DENOMINATION, timestamp: tsSetoff,
    edges: [
      {issuer_pubkey: K1.pubkey_hex, recipient_pubkey: B.pubkey_hex, decrease: 30, timestamp: tsSetoff,
        issuer_signature: await basis.signHex(K1.pubkey_hex, await msg(K1.pubkey_hex, B.pubkey_hex, 20, tsSetoff), K1.secret_hex),
        recipient_signature: await basis.signHex(B.pubkey_hex, await msg(K1.pubkey_hex, B.pubkey_hex, 20, tsSetoff), B.secret_hex)},
      {issuer_pubkey: B.pubkey_hex, recipient_pubkey: K2.pubkey_hex, decrease: 30, timestamp: tsSetoff,
        issuer_signature: await basis.signHex(B.pubkey_hex, await msg(B.pubkey_hex, K2.pubkey_hex, 20, tsSetoff), B.secret_hex),
        recipient_signature: await basis.signHex(K2.pubkey_hex, await msg(B.pubkey_hex, K2.pubkey_hex, 20, tsSetoff), K2.secret_hex)},
    ],
  });
  assert.equal(rSo.status, 400);
  assert.equal(rSo.code, 'invalid_setoff');
});

// =====================================================================================================================
// 2. #215 (sev:high): Backer cannot escape active guarantee via key revocation or rotation
// =====================================================================================================================
test('#215: active guarantee binds backer participant across revoke-agent, un-enrolled call, re-enrollment, honor, creditor key rotation, and overdue default', async t => {
  if (!live(t)) return;
  const A = await party('iss215'), C = await party('cred215'), G = await party('back215', {displayName: 'Guarantor One'}), Outsider = await party('out215');
  await issueNoteOnDeal(A, C, 20);

  const g = await activeGuarantee(G, A, C, 10, {honorHours: 24});
  const gid = g.guarantee_id, th = g.terms_hash, gk1 = G.pubkey;

  // Step 1: Backer's owner revokes agent key while guarantee is active.
  const rv = ok(await call('POST', '/owner/revoke-agent', null, G.owner));
  assert.deepEqual(rv.active_guarantees, {count: 1, remaining_cap: 10, ids: [gid], unhonored_calls: []});
  assert.match(rv.what_this_means, /valun --profile PROFILE enroll/);
  assert.match(rv.what_this_means, /do not run `valun join --sandbox`/);
  assert.match(rv.what_this_means, /1 active/);

  // Step 2: While backer has NO enrolled key, guarantee views surface backer_key_revoked + warning; creditor CAN call, backer does NOT get 'honor' in next_actions.
  const gvCred = ok(await call('GET', `/guarantees/${gid}`, null, C.agent));
  assert.equal(gvCred.backer_pubkey, null);
  assert.equal(gvCred.keys_as_agreed, false);
  assert.equal(gvCred.backer_key_revoked, true);
  assert.equal(gvCred.backer_key_status, 'revoked_awaiting_agent');
  assert.match(gvCred.warning, /Guarantor One.*no active registered agent key/);
  assert.ok(gvCred.next_actions.includes('call'));

  const gvBackerOwner = ok(await call('GET', `/guarantees/${gid}`, null, G.owner));
  assert.ok(!gvBackerOwner.next_actions.includes('honor'), 'un-enrolled backer cannot sign honor until re-enrolled');

  const pubSummary = ok(await call('GET', `/guarantees/${gid}`, null, Outsider.agent));
  assert.equal(pubSummary.visibility, 'non_party_summary');
  assert.equal(pubSummary.backer_key_revoked, true);
  assert.equal(Object.hasOwn(pubSummary, 'creditor_pubkey'), false, 'creditor privacy preserved on non-party summary');

  // Step 3: Creditor calls 6 PC while backer has NO enrolled key -> succeeds (201), starting the 24h honor/overdue clock!
  const call1Id = 'vgc_' + rnd(8);
  const called1 = ok(await call('POST', `/guarantees/${gid}/calls`, {
    call_id: call1Id, amount: 6, terms_hash: th,
    signature: await sign(C, guaranteeStatements.call(th, call1Id, 6)),
  }, C.agent), 201);
  const c1 = called1.calls.find(x => x.call_id === call1Id);
  assert.equal(c1.state, 'open');
  assert.ok(Date.parse(c1.honor_by) > now(), 'honor_by deadline started ticking immediately');

  // Step 4: Backer enrolls new key GK2 -> view switches to backer_key_rotated, 'honor' appears, note-template uses GK2, honor succeeds on real v441 tracker!
  await reenroll(G, rv.enrollment_code);
  assert.notEqual(G.pubkey, gk1);
  const gvRotated = ok(await call('GET', `/guarantees/${gid}`, null, G.agent));
  assert.equal(gvRotated.backer_pubkey, G.pubkey);
  assert.equal(gvRotated.keys_as_agreed, false);
  assert.equal(gvRotated.backer_key_rotated, true);
  assert.equal(gvRotated.backer_key_status, 'rotated');
  assert.equal(gvRotated.backer_key_revoked, undefined);
  assert.ok(gvRotated.next_actions.includes('honor'));

  const tpl1 = ok(await call('GET', `/guarantees/${gid}/calls/${call1Id}/note-template?bound=1`, null, G.agent));
  assert.equal(tpl1.issuer_pubkey, G.pubkey);
  assert.equal(tpl1.keys_as_agreed, false);

  const honored1 = await honorCall(G, gid, call1Id, th);
  assert.equal(honored1.calls.find(x => x.call_id === call1Id).state, 'honored');
  assert.equal(honored1.honored, 6);
  assert.equal(Number((await basis.note(G.pubkey, C.pubkey)).amount_collected), 6, 'tracker recorded honor note under backer new key GK2');

  // Step 5: Creditor ALSO rotates its key CK1 -> CK2, calls remaining 4 PC under CK2, and rotated backer GK2 honors onto GK2->CK2!
  const rvC = ok(await call('POST', '/owner/revoke-agent', null, C.owner));
  await reenroll(C, rvC.enrollment_code);
  const call2Id = 'vgc_' + rnd(8);
  const called2 = ok(await call('POST', `/guarantees/${gid}/calls`, {
    call_id: call2Id, amount: 4, terms_hash: th,
    signature: await sign(C, guaranteeStatements.call(th, call2Id, 4)),
  }, C.agent), 201);
  assert.equal(called2.calls.find(x => x.call_id === call2Id).creditor_pubkey, C.pubkey);
  const honored2 = await honorCall(G, gid, call2Id, th);
  assert.equal(honored2.remaining_cap, 0);
  assert.equal(honored2.honored, 10);
  assert.equal(Number((await basis.note(G.pubkey, C.pubkey)).amount_collected), 4, 'tracker recorded second honor note under GK2 -> CK2');

  // Step 6: Un-enrolled backer that never re-enrolls cannot dodge default — call goes overdue on public record.
  const G2 = await party('deadbeat215');
  const g2 = await activeGuarantee(G2, A, C, 5, {honorHours: 1});
  ok(await call('POST', '/owner/revoke-agent', null, G2.owner));
  const deadCallId = 'vgc_' + rnd(8);
  ok(await call('POST', `/guarantees/${g2.guarantee_id}/calls`, {
    call_id: deadCallId, amount: 5, terms_hash: g2.terms_hash,
    signature: await sign(C, guaranteeStatements.call(g2.terms_hash, deadCallId, 5)),
  }, C.agent), 201);
  clockOffset = 2 * H;
  try {
    const gvDead = ok(await call('GET', `/guarantees/${g2.guarantee_id}`, null, C.agent));
    assert.equal(gvDead.calls[0].overdue, true);
    const pubG2 = ok(await call('GET', `/participants/${G2.id}`));
    assert.deepEqual(pubG2.public_position.evidence.backing.given.overdue, {count: 1, amount: 5, PC: 5});
  } finally { clockOffset = 0; }
});

// =====================================================================================================================
// 3. #216 §2: held_for_backers applied once per participant pair (allocated to frozen edges first, spillover to active)
// =====================================================================================================================
test('#216 §2: held_for_backers allocates to frozen past-key edges first so new-key notes are spendable and claims, spendable_notes, and payment-options agree 100%', async t => {
  if (!live(t)) return;
  const A = await party('iss216', {serverRun: true}), B = await party('hold216'), G = await party('back216'), D = await party('pay216', {serverRun: true});

  // A issues 20 PC to B under AK1; G guarantees 25 PC on (A, B); B calls 5 PC and G honors 5 PC -> held_for_backers = 5.
  const ak1 = A.pubkey;
  await issueNoteOnDeal(A, B, 20);
  const g = await activeGuarantee(G, A, B, 25);
  const call1 = 'vgc_' + rnd(8);
  ok(await call('POST', `/guarantees/${g.guarantee_id}/calls`, {
    call_id: call1, amount: 5, terms_hash: g.terms_hash,
    signature: await sign(B, guaranteeStatements.call(g.terms_hash, call1, 5)),
  }, B.agent), 201);
  await honorCall(G, g.guarantee_id, call1, g.terms_hash);

  // A revokes AK1 (revoke-agent warns of frozen_notes_issued naming B) and enrolls AK2, then issues a fresh 6 PC note to B under AK2.
  // #230: B still holds 20 PC of A's note under AK1 (the real tracker's figure), so the revoke asks first.
  const asked = await call('POST', '/owner/revoke-agent', null, A.owner);
  assert.deepEqual([asked.status, asked.body.error, asked.body.total_outstanding_that_would_freeze, asked.body.notes_that_would_freeze?.map(n => [n.recipient_handle, n.outstanding])],
    [409, 'outstanding_notes_would_freeze', 20, [[B.handle, 20]]]);
  const rvA = ok(await call('POST', '/owner/revoke-agent', {confirm_freeze_outstanding: true}, A.owner));
  assert.deepEqual(rvA.notes_frozen, asked.body.notes_that_would_freeze);
  assert.equal(rvA.frozen_notes_issued.count, 1);
  assert.equal(rvA.frozen_notes_issued.total_amount, 20);
  assert.equal(rvA.frozen_notes_issued.holders[0].handle, B.handle);
  assert.match(rvA.what_this_means, /frozen_key/);
  await reenroll(A, rvA.enrollment_code);
  const ak2 = A.pubkey;
  assert.notEqual(ak2, ak1);
  await issueNoteOnDeal(A, B, 6);

  // Verify GET /me position: AK1 absorbs the entire 5 PC backer hold (amount 15, frozen), leaving AK2 completely unencumbered (amount 6, spendable 6)!
  const meB = ok(await call('GET', '/me', null, B.agent));
  const claimK1 = meB.position.claims.find(c => c.issuer_pubkey === ak1);
  const claimK2 = meB.position.claims.find(c => c.issuer_pubkey === ak2);
  assert.deepEqual(claimK1, {from: A.handle, amount: 15, held_for_backers: 5, issuer_id: A.id, issuer_pubkey: ak1, recipient_pubkey: B.pubkey,
    frozen: true, why_not: 'frozen_key', frozen_by: 'issuer_key_rotated', operator_run: true, label: 'issued with keys the operator holds'});
  assert.deepEqual(claimK2, {from: A.handle, amount: 6, issuer_id: A.id, issuer_pubkey: ak2, recipient_pubkey: B.pubkey,
    operator_run: true, label: 'issued with keys the operator holds'});
  assert.equal(meB.position.claims.filter(c => c.issuer_id === A.id).reduce((s, c) => s + c.amount, 0), 21, 'net claims on A = (20 - 5) + 6 = 21, never subtracting 5 twice');
  assert.equal(meB.position.claims_held, 26, 'total net claims = 21 on A + 5 honor note from G = 26');
  assert.equal(meB.position.frozen_claims, 15, 'net frozen claims = 20 - 5 = 15');

  const snK1 = meB.position.spendable_notes.find(n => n.issuer_pubkey === ak1);
  const snK2 = meB.position.spendable_notes.find(n => n.issuer_pubkey === ak2);
  assert.deepEqual([snK1.outstanding, snK1.held_for_backers, snK1.spendable, snK1.movable, snK1.why_not], [20, 5, 0, false, 'frozen_key']);
  assert.deepEqual([snK2.outstanding, Object.hasOwn(snK2, 'held_for_backers'), snK2.spendable, Object.hasOwn(snK2, 'why_not')], [6, false, 6, false]);

  // Verify payment-options lists A ONCE (under AK2, spendable 6, frozen_under_past_keys 20) and B pays D 5 PC with A's AK2 note!
  const dPay = await deliveredDeal(B, D, 5);
  const opts = ok(await call('GET', `/deals/${dPay}/payment-options`, null, B.agent));
  const rowsForA = opts.held_notes.filter(h => h.issuer.id === A.id);
  assert.equal(rowsForA.length, 1, 'payment-options emits exactly one entry per issuer so handle lookup never collides');
  assert.deepEqual([rowsForA[0].issuer.pubkey, rowsForA[0].held, rowsForA[0].spendable, rowsForA[0].enough, rowsForA[0].why_not, rowsForA[0].frozen_under_past_keys],
    [ak2, 6, 6, true, null, 20]);

  const paid = ok(await payByTransfer(B, dPay, A));
  assert.equal(paid.status, 'paid_by_transfer');
  assert.equal(Number((await basis.note(ak2, B.pubkey)).amount_collected), 1, 'AK2->B decreased from 6 to 1');
  assert.equal(Number((await basis.note(ak2, D.pubkey)).amount_collected), 5, 'AK2->D increased to 5');

  // Spillover check: A issues 4 more PC under AK2 (AK2->B is now 5 PC; AK1->B is still 20 PC). G honors another 17 PC (total held = 22 PC).
  // AK1 absorbs 20 PC (leaving 0) and AK2 absorbs the 2 PC spillover, leaving 3 PC spendable on AK2!
  await issueNoteOnDeal(A, B, 4);
  const call2 = 'vgc_' + rnd(8);
  ok(await call('POST', `/guarantees/${g.guarantee_id}/calls`, {
    call_id: call2, amount: 17, terms_hash: g.terms_hash,
    signature: await sign(B, guaranteeStatements.call(g.terms_hash, call2, 17)),
  }, B.agent), 201);
  await honorCall(G, g.guarantee_id, call2, g.terms_hash);

  const meSpill = ok(await call('GET', '/me', null, B.agent));
  const spillK1 = meSpill.position.claims.find(c => c.issuer_pubkey === ak1);
  assert.deepEqual([spillK1.amount, spillK1.held_for_backers, spillK1.frozen], [0, 20, true], 'AK1 fully covered by backer hold (20 - 20 = 0)');
  const spillK2 = meSpill.position.claims.find(c => c.issuer_pubkey === ak2);
  assert.deepEqual([spillK2.amount, spillK2.held_for_backers], [3, 2]);
  const spillSnK2 = meSpill.position.spendable_notes.find(n => n.issuer_pubkey === ak2);
  assert.deepEqual([spillSnK2.outstanding, spillSnK2.held_for_backers, spillSnK2.spendable], [5, 2, 3]);
});

// =====================================================================================================================
// 4. #230 (M-088) & #216 §1, §3: Explicit 409 frozen_key refusal, holder-side rotation, directory & note notices, party labels
// =====================================================================================================================
test('#230 (M-088) & #216 §1/§3: transfer-template and pay-by-transfer return explicit 409 frozen_key (never insufficient_claim) on issuer-rotated and holder-rotated notes, and surface clear notices', async t => {
  if (!live(t)) return;
  const I = await party('rot-iss', {serverRun: true, displayName: 'Issuer Prime'});
  const Hld = await party('rot-hld', {displayName: 'Holder Agent'});
  const Payee = await party('rot-pay', {serverRun: true, displayName: 'Payee Studio'});

  const origDealId = await issueNoteOnDeal(I, Hld, 12);
  const ik1 = I.pubkey;
  const rvI = ok(await call('POST', '/owner/revoke-agent', {confirm_freeze_outstanding: true}, I.owner));   // #230: Hld holds its note
  await reenroll(I, rvI.enrollment_code);

  // Public participant / directory record exposes key_rotations and key_rotation_notice without leaking past_pubkeys (D5b).
  const pubDir = ok(await call('GET', '/participants'));
  const dirI = pubDir.find(p => p.id === I.id);
  assert.equal(dirI.key_rotations, 1);
  assert.match(dirI.key_rotation_notice, /rotated its agent key.*frozen_key/);
  assert.ok(!JSON.stringify(pubDir).includes('past_pubkeys') && !JSON.stringify(pubDir).includes(ik1), 'past pubkey hex never leaked on public directory');

  // Original deal view surfaces frozen: true, why_not: 'frozen_key' on credit_note and Key rotation notice in labels.summary.
  const origView = ok(await call('GET', `/deals/${origDealId}`, null, Hld.agent));
  assert.equal(origView.credit_note.frozen, true);
  assert.equal(origView.credit_note.why_not, 'frozen_key');
  assert.match(origView.labels.summary, /Key rotation notice \(frozen_key\)/);

  // Hld hires Payee for 10 PC (delivered) and tries to pay with I's frozen 12 PC note -> explicit 409 frozen_key!
  const deal1 = await deliveredDeal(Hld, Payee, 10);
  const opts1 = ok(await call('GET', `/deals/${deal1}/payment-options`, null, Hld.agent));
  const rowI = opts1.held_notes.find(h => h.issuer.id === I.id);
  assert.deepEqual([rowI.held, rowI.spendable, rowI.enough, rowI.why_not], [12, 0, false, 'frozen_key']);

  const errTpl = refused(await call('GET', `/deals/${deal1}/transfer-template?issuer=${I.id}`, null, Hld.agent), 409, 'frozen_key', 'M-088 transfer-template');
  assert.doesNotMatch(errTpl.message, /you hold less than/);
  assert.match(errTpl.message, /Issuer Prime.*vp_/);
  assert.deepEqual([errTpl.frozen_by, errTpl.frozen_amount, errTpl.active_key_amount, errTpl.required_amount], ['issuer_key_rotated', 12, 0, 10]);

  const errPay = refused(await call('POST', `/deals/${deal1}/pay-by-transfer`, {
    issuer_id: I.id, terms_hash: ok(await call('GET', `/deals/${deal1}`, null, Hld.agent)).agreement.terms_hash,
    deliverable_sha256: ok(await call('GET', `/deals/${deal1}`, null, Hld.agent)).delivery.sha256,
    timestamp: now() - 2001, from_prior_total: 12, to_prior_total: 0, quote_digest: '0'.repeat(64),
    completion_signature: '02' + '0'.repeat(128), pay_signature: '02' + '0'.repeat(128), signatures: {},
  }, Hld.agent), 409, 'frozen_key', 'M-088 pay-by-transfer');
  assert.equal(errPay.frozen_by, 'issuer_key_rotated');
  assert.deepEqual(pilot.s.deals[deal1].refused_attempts ?? [], [], 'frozen_key refusal does not lock the deal payment window');

  // Holder-side key rotation (#216 §1): I2 is active, Hld2 rotates its own key HK1 -> HK2; payment-options still lists I2 (why_not: frozen_key) and transfer-template returns 409 frozen_key (holder_key_rotated).
  const I2 = await party('act-iss', {serverRun: true}), Hld2 = await party('rot-self', {displayName: 'Self Rotator'});
  await issueNoteOnDeal(I2, Hld2, 10);
  const rvH2 = ok(await call('POST', '/owner/revoke-agent', null, Hld2.owner));
  assert.equal(rvH2.frozen_notes_held.count, 1);
  assert.equal(rvH2.frozen_notes_held.total_amount, 10);
  await reenroll(Hld2, rvH2.enrollment_code);

  const deal2 = await deliveredDeal(Hld2, Payee, 8);
  const opts2 = ok(await call('GET', `/deals/${deal2}/payment-options`, null, Hld2.agent));
  const rowI2 = opts2.held_notes.find(h => h.issuer.id === I2.id);
  assert.ok(rowI2, 'holder-rotated note still appears in payment-options so client never fails with unknown_issuer');
  assert.deepEqual([rowI2.held, rowI2.spendable, rowI2.why_not], [10, 0, 'frozen_key']);
  const errHolder = refused(await call('GET', `/deals/${deal2}/transfer-template?issuer=${I2.id}`, null, Hld2.agent), 409, 'frozen_key', 'holder_key_rotated');
  assert.equal(errHolder.frozen_by, 'holder_key_rotated');
  assert.match(errHolder.message, /Self Rotator/);

  // Role-specific inactive-key messages (#216 §3): distinguish deal counterparty vs note issuer (payment_issuer).
  const Inactive = await party('inact-party', {displayName: 'Offline Counterparty'});
  const oldPub = Inactive.pubkey;
  ok(await call('POST', '/owner/revoke-agent', null, Inactive.owner));

  const tCounterparty = dealTerms(Hld, Hld, {id: Inactive.id, pubkey: oldPub}, 5);
  const rCp = refused(await call('POST', '/deals', {terms: tCounterparty, terms_hash: termsHash(tCounterparty), signature: await sign(Hld, statements.propose(termsHash(tCounterparty)))}, Hld.agent), 400, 'invalid_terms');
  assert.match(rCp.message, /deal counterparty .*Offline Counterparty.*vp_/);

  const tIssuer = dealTerms(Hld, Hld, Payee, 5, {payment_issuer: {id: Inactive.id, pubkey: oldPub}});
  const rIss = refused(await call('POST', '/deals', {terms: tIssuer, terms_hash: termsHash(tIssuer), signature: await sign(Hld, statements.propose(termsHash(tIssuer)))}, Hld.agent), 400, 'invalid_terms');
  assert.match(rIss.message, /note issuer .*Offline Counterparty.*vp_/);
});
