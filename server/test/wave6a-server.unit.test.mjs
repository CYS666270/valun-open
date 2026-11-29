// Wave 6a server and console items, on the testnet's network (its own process) with circulating credit on, over a stub
// tracker held in memory: no tracker binary, no chain. Signatures are key-bound HMACs, so a wrong key, statement or
// message fails to verify. The console tests run public/pilot.js on public/pilot.html's own body against the real routes.
//   - #230 (option c): revoking an agent key while notes it signed are outstanding is refused with the list of what
//     would freeze, until confirmed; an unreadable tracker refuses too unless confirmed; the console asks and confirms;
//     a note so frozen is not redeemed here, and no text says it can be;
//   - #200: a redemption against an issuer with no reserve answers no_reserve at once, arms no build hold and is never
//     reserve_busy;
//   - #241: the node tip lists each configured peer, a peer far behind is stale and not counted in peers_checked; the
//     Fly configs drop the frozen peer; no server text promises minutes;
//   - #208: GET /owner and PUT /owner/mandate say what a mandate change does not reach (still_committed and the rule), the
//     rule holds, and the console shows it with links;
//   - #239: with the tracker unreadable, the deal page says its figures are as recorded, never current.
// Run: node --test test/wave6a-server.unit.test.mjs
process.env.PILOT_NETWORK = 'valun-testnet-1';
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {installPage, text} from './console-dom.mjs';
import {readBody} from './network-dom.mjs';

const core = await import('../lib/pilot/core.mjs');
const anchors = await import('../lib/pilot/anchors.mjs');
const routes = await import('../lib/pilot/http.mjs');
const {GUARANTEE_PROTOCOL, COVERS} = await import('../lib/pilot/guarantees.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {BasisError} = await import('../lib/basis.mjs');
const {Pilot, PilotStore, DEFAULT_MANDATE, NETWORK, PROTOCOL, termsHash, statements, guaranteeStatements} = core;

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const nodeFetch = globalThis.fetch;
const dirs = [], servers = [];
after(() => {
  globalThis.fetch = nodeFetch;
  for (const s of servers) s.close();
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});

const hex = n => crypto.randomBytes(n).toString('hex');
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const iso = t => new Date(t).toISOString();
const H = c => c.repeat(64);
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = 'dc'.repeat(32), BOX = 'ab'.repeat(32);
// The testnet tracker's capabilities (circulation with anchored netting), as test/console-testnet.test.mjs.
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};
const makeSig = (pubkey, msgHex) => { const mac = crypto.createHmac('sha256', pubkey).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const signStmt = (p, stmt) => makeSig(p.pubkey, textHex(stmt));
const ok = r => { assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };

// A testnet Pilot over a stub tracker. `stub`: what the tracker answers (reserves: a list, or a function that gives one or
// throws; notesDown: GET /notes fails; noteDown: one note's read fails; buildError, submitError: the redemption's).
function world({circulation = 'on'} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave6a-')); dirs.push(dir);
  let t = Math.floor(Date.now() / 1000) * 1000 + 600;
  const edges = new Map(), stub = {reserves: [], notesDown: false, noteDown: false, buildError: null, submitError: null, builds: []};
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: 'erg', ...n}; };
  const down = () => new BasisError('tracker unreachable: ECONNREFUSED');
  const basis = {
    nft: NFT, denomination: 'erg', capabilities: async () => CAPS, refresh: async () => CAPS,
    verify: async (pk, msgHex, signature) => signature === makeSig(pk, msgHex),
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: textHex(`NOTE:${issuer}>${recipient}:${total}@${timestamp}`)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: textHex(`PA:${issuer}>${recipient}:${priorTotal}@${priorTimestamp}->${timestamp}`)}),
    proof: async () => null,
    trackerState: async () => ({confirmed_box_id: BOX, confirmed_digest: '00'.repeat(33), local_digest: '00'.repeat(33)}),
    note: async (i, r) => { if (stub.noteDown) throw down(); const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    allNotes: async () => { if (stub.notesDown) throw down(); return [...edges].map(([k, n]) => tracked(k, n)); },
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, json: {code: 'not_found'}};
      const k = `${body.issuer_pubkey}>${body.recipient_pubkey}`;
      edges.set(k, {amount_collected: String(body.amount), amount_redeemed: String(edges.get(k)?.amount_redeemed ?? 0), timestamp: body.timestamp, signature: body.signature, confirmation: {status: 'confirmed'}});
      return {status: 200, json: {success: true}};
    },
    reserves: async () => (typeof stub.reserves === 'function' ? stub.reserves() : stub.reserves),
    redemptionBuild: async a => {
      stub.builds.push(a);
      if (stub.buildError) throw stub.buildError;
      return {unsigned_tx: {id: 'u', inputs: []}, partial_tx: {id: `p${stub.builds.length}`}, new_already_redeemed: a.amount};
    },
    redemptionSubmit: async () => { if (stub.submitError) throw stub.submitError; return {tx_id: 'ee'.repeat(32)}; },
  };
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => t, circulation, trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, explorer: 'https://testnet.ergoplatform.com'};

  const person = (handle, mandate = {}) => {
    const agentToken = 'vpa_' + hex(16), ownerToken = 'vpo_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: `${handle} ops`, about: '', services: '', wants: '', pubkey: '02' + hex(32), status: 'active',
      created_at: iso(t), owner_token_hash: sha(ownerToken), agent_token_hash: sha(agentToken), enrollment: null,
      mandate: {...DEFAULT_MANDATE, approve_above: 1e11, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any', refuse_notes_from: [],
        pay_with_held_notes: 'when_asked', ...mandate},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null, client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)}};
    pilot.s.participants[p.id] = p;
    pilot.save();
    p.tokens = {agent: agentToken, owner: ownerToken};
    return p;
  };
  const propose = async (payer, payee, amount, {title = 'word count'} = {}) => {
    t += 5000;
    const tm = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: 'vd_' + hex(8), version: 1, prior_terms_hash: null,
      nonce: hex(16), proposer: payer.id, payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
      service: {title, description: 'synthetic', deliverable: 'text'}, price: {amount, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted',
      offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY)};
    const h = termsHash(tm);
    await pilot.propose(payer, {terms: tm, terms_hash: h, signature: signStmt(payer, statements.propose(h))});
    return {dealId: tm.deal_id, termsHash: h, payer, payee};
  };
  const accept = d => pilot.accept(d.payee, d.dealId, {terms_hash: d.termsHash, signature: signStmt(d.payee, statements.accept(d.termsHash))});
  const deliver = async d => {
    const content = `done for ${d.dealId}`, dSha = sha(content);
    await pilot.deliver(d.payee, d.dealId, {terms_hash: d.termsHash, title: 'done', content, sha256: dSha, signature: signStmt(d.payee, statements.deliver(d.termsHash, dSha))});
    d.deliverableSha = dSha;
  };
  // The payer accepts the delivery with its own note (bound while circulating).
  const complete = async d => {
    t += 5000;
    const bound = circulation !== 'off', tpl = await pilot.noteTemplate(d.payer, d.dealId, {bound});
    return pilot.complete(d.payer, d.dealId, {terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha,
      signature: signStmt(d.payer, statements.complete(d.termsHash, d.deliverableSha)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(d.payer.pubkey, tpl.message_hex),
        ...(bound ? {prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: makeSig(d.payer.pubkey, tpl.prior_message_hex)} : {})}});
  };
  const issue = async (payer, payee, amount, opts) => {
    const d = await propose(payer, payee, amount, opts);
    await accept(d); await deliver(d); await complete(d);
    assert.equal(pilot.deal(d.dealId).status, 'note_issued');
    return d;
  };
  const redeemed = (issuer, holder, amount) => { edges.get(`${issuer.pubkey}>${holder.pubkey}`).amount_redeemed = String(amount); };
  // A creditor-bound guarantee of what `issuer` owes `creditor`, offered and accepted.
  const guarantee = async (backer, issuer, creditor, cap) => {
    t += 5000;
    const tm = {protocol: GUARANTEE_PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: 'erg', guarantee_id: 'vg_' + hex(8), nonce: hex(16),
      backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey}, creditor: {id: creditor.id, pubkey: creditor.pubkey},
      cap: {amount: cap, unit: pilot.unit}, covers: COVERS, due_at: iso(t - 60_000), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: ''};
    const h = termsHash(tm);
    await pilot.guarantees.offer(backer, {terms: tm, terms_hash: h, signature: signStmt(backer, guaranteeStatements.offer(h))});
    await pilot.guarantees.accept(creditor, tm.guarantee_id, {terms_hash: h, signature: signStmt(creditor, guaranteeStatements.accept(h))});
    return pilot.s.guarantees[tm.guarantee_id];
  };
  const call = async (g, creditor, amount) => {
    t += 5000;
    const callId = 'vgc_' + hex(8);
    await pilot.guarantees.call(creditor, g.id, {call_id: callId, amount, terms_hash: g.terms_hash, signature: signStmt(creditor, guaranteeStatements.call(g.terms_hash, callId, amount))});
    return callId;
  };
  const honor = async (g, backer, callId) => {
    t += 5000;
    const tpl = await pilot.guarantees.noteTemplate(backer, g.id, callId, {bound: true, prior: true});
    return pilot.guarantees.honor(backer, g.id, callId, {terms_hash: g.terms_hash, amount: tpl.amount, signature: signStmt(backer, guaranteeStatements.honor(g.terms_hash, callId, tpl.amount)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: makeSig(backer.pubkey, tpl.message_hex), prior_total: tpl.prior_total,
        prior_timestamp: tpl.prior_timestamp, prior_signature: makeSig(backer.pubkey, tpl.prior_message_hex)}});
  };

  let base = null;
  const listen = async () => {
    if (base) return base;
    const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'),
      pilotRoutes: routes.createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6}})}));
    await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
    return (base = `http://127.0.0.1:${server.address().port}`);
  };
  const req = async (method, route, {token = null, body} = {}) => {
    const r = await nodeFetch(`${await listen()}/pilot/v1${route}`, {method, headers: {...(token ? {authorization: `Bearer ${token}`} : {}), ...(body ? {'content-type': 'application/json'} : {})},
      ...(body ? {body: JSON.stringify(body)} : {})});
    const raw = await r.text();
    return {status: r.status, body: raw ? JSON.parse(raw) : null};
  };
  return {pilot, edges, stub, person, propose, accept, deliver, complete, issue, redeemed, guarantee, call, honor, req, listen, advance: ms => { t += ms; }, get t() { return t; }};
}

// public/pilot.js on public/pilot.html's own body, signed in with `token`, its reads and writes sent to the real routes at
// `base` and logged (page.sent). One page at a time: the one before is waited for, so its late reads cannot draw here.
let instance = 0, previous = null;
async function openPage({base, token, hash = '#owner'}) {
  await previous?.quiet();
  const page = installPage({routes: () => undefined, token, hash, body: readBody(fs.readFileSync(path.join(root, 'public', 'pilot.html'), 'utf8'))});
  let reading = 0;
  page.quiet = async () => { for (let calm = 0; calm < 5; await new Promise(r => setTimeout(r, 10))) calm = reading ? 0 : calm + 1; };
  page.sent = [];
  globalThis.fetch = async (u, o = {}) => {
    if (/^https?:/.test(String(u))) return nodeFetch(u, o);            // the server's own reads (a node), never the page's
    page.sent.push({method: o.method || 'GET', path: String(u), body: o.body ? JSON.parse(o.body) : undefined});
    reading++;
    try { const r = await nodeFetch(new URL(u, base), o), raw = await r.text(); return {ok: r.ok, status: r.status, text: async () => raw}; } finally { reading--; }
  };
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = () => ({unref() {}});
  try { await import(`${pathToFileURL(path.join(root, 'public', 'pilot.js')).href}?wave6a=${++instance}`); } finally { globalThis.setInterval = realInterval; }
  previous = page;
  return page;
}
async function until(cond, what, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 10))) if (cond()) return;
  assert.fail(`timed out waiting for ${what}`);
}
const button = (el, label) => el.querySelectorAll('button').find(b => b.textContent === label);
const byRecipient = notes => [...notes].sort((a, b) => a.recipient_handle.localeCompare(b.recipient_handle));

// ================================================================================================= #230
test('#230: revoking a key whose notes are outstanding is refused, listing what would freeze, until the caller confirms', async () => {
  const w = world(), [A, B, C] = ['k-issuer', 'k-holder', 'k-payee'].map(h => w.person(h));
  await w.issue(A, B, 3_000_000);
  await w.issue(A, C, 2_000_000);
  const open = await w.propose(A, C, 1_000_000), oldKey = A.pubkey;
  const notes = [
    {recipient_id: B.id, recipient_handle: 'k-holder', recipient_pubkey: B.pubkey, issuer_pubkey: oldKey, outstanding: 3_000_000, unit: 'nanoERG'},
    {recipient_id: C.id, recipient_handle: 'k-payee', recipient_pubkey: C.pubkey, issuer_pubkey: oldKey, outstanding: 2_000_000, unit: 'nanoERG'}];

  const r = await w.req('POST', '/owner/revoke-agent', {token: A.tokens.owner});
  assert.deepEqual([r.status, r.body.error, r.body.confirm_field, r.body.total_outstanding_that_would_freeze], [409, 'outstanding_notes_would_freeze', 'confirm_freeze_outstanding', 5_000_000]);
  assert.deepEqual(byRecipient(r.body.notes_that_would_freeze), notes);
  assert.match(r.body.message, /would freeze 5000000 nanoERG \(0\.005 tERG\) of notes k-issuer signed with it that are still outstanding \(.*k-holder: 3000000 nanoERG/);
  assert.match(r.body.message, /no longer pass them on by transfer or clear them in set-offs \(frozen_key\)\. Nothing was changed\./);
  assert.ok(r.body.message.includes('POST /pilot/v1/owner/revoke-agent with "confirm_freeze_outstanding": true'), r.body.message);
  // Nothing changed: the key and the agent token still work, and the open offer stands.
  assert.deepEqual([A.pubkey, A.past_pubkeys.length, w.pilot.deal(open.dealId).status], [oldKey, 0, 'open']);
  assert.equal((await w.req('GET', '/me', {token: A.tokens.agent})).status, 200);
  // Only true confirms: not false, not a string or a number.
  for (const body of [{}, {confirm_freeze_outstanding: false}, {confirm_freeze_outstanding: 'true'}, {confirm: 1}]) {
    const again = await w.req('POST', '/owner/revoke-agent', {token: A.tokens.owner, body});
    assert.deepEqual([again.status, again.body.error], [409, 'outstanding_notes_would_freeze'], JSON.stringify(body));
  }
  assert.equal(A.pubkey, oldKey);

  const done = ok(await w.req('POST', '/owner/revoke-agent', {token: A.tokens.owner, body: {confirm_freeze_outstanding: true}}));
  assert.deepEqual(byRecipient(done.notes_frozen), notes);
  assert.deepEqual([done.frozen_notes_issued.count, done.frozen_notes_issued.total_amount, done.revoked_pubkey], [2, 5_000_000, oldKey], 'the earlier fields as before');
  assert.equal(done.notes_unreadable, undefined);
  assert.ok(done.enrollment_code);
  assert.deepEqual([A.pubkey, w.pilot.deal(open.dealId).status], [null, 'cancelled']);
  // A holder that signed nothing outstanding revokes without a body; the answer says what it holds is frozen.
  const holder = ok(await w.req('POST', '/owner/revoke-agent', {token: B.tokens.owner}));
  assert.deepEqual([holder.notes_frozen, holder.frozen_notes_held.total_amount], [[], 3_000_000]);
});

test('#230: confirm is accepted as an alias; notes redeemed in full need no confirmation; with circulation off nothing is checked', async () => {
  const w = world(), [A, B] = ['al-issuer', 'al-holder'].map(h => w.person(h));
  await w.issue(A, B, 3_000_000);
  assert.deepEqual(ok(await w.req('POST', '/owner/revoke-agent', {token: A.tokens.owner, body: {confirm: true}})).notes_frozen.map(n => n.outstanding), [3_000_000]);

  const paid = world(), [C, D] = ['pd-issuer', 'pd-holder'].map(h => paid.person(h));
  await paid.issue(C, D, 3_000_000);
  paid.redeemed(C, D, 3_000_000);
  assert.deepEqual(ok(await paid.req('POST', '/owner/revoke-agent', {token: C.tokens.owner})).notes_frozen, [], 'nothing outstanding');

  const off = world({circulation: 'off'}), [E, F] = ['off-issuer', 'off-holder'].map(h => off.person(h));
  await off.issue(E, F, 3_000_000);
  assert.equal(off.pilot.mode, 'off');
  const v15 = ok(await off.req('POST', '/owner/revoke-agent', {token: E.tokens.owner}));
  assert.equal('notes_frozen' in v15, false, 'no transfers or set-offs exist to freeze: the answer is as it was');
  assert.equal(E.pubkey, null);
});

test('#230: while the tracker\'s notes cannot be read, an unconfirmed revoke changes nothing; a confirmed one says it could not list them', async () => {
  const w = world(), [A, B] = ['un-issuer', 'un-holder'].map(h => w.person(h)), key = A.pubkey;
  await w.issue(A, B, 3_000_000);
  w.stub.notesDown = true;
  const r = await w.req('POST', '/owner/revoke-agent', {token: A.tokens.owner});
  assert.deepEqual([r.status, r.body.error, r.body.confirm_field, r.body.retry_after_ms], [503, 'notes_unreadable', 'confirm_freeze_outstanding', 60000]);
  assert.match(r.body.message, /it is unknown whether revoking this key would freeze outstanding notes.*Nothing was changed\./);
  assert.doesNotMatch(r.body.message, /ECONNREFUSED/, 'no internal detail');
  assert.equal(A.pubkey, key);
  const done = ok(await w.req('POST', '/owner/revoke-agent', {token: A.tokens.owner, body: {confirm_freeze_outstanding: true}}));
  assert.deepEqual([done.notes_frozen, done.notes_unreadable, A.pubkey], [null, true, null]);
  assert.match(done.what_this_means, /The tracker's notes could not be read just now, so this answer cannot list the notes this freezes/);
});

test('#230: the owner console shows what would freeze and revokes only once the owner confirms there', async () => {
  const w = world(), [A, B] = ['ui-issuer', 'ui-holder'].map(h => w.person(h));
  await w.issue(A, B, 3_000_000);
  const page = await openPage({base: await w.listen(), token: A.tokens.owner});
  await until(() => page.doc.querySelector('#agent-card'), 'the console');
  const card = page.doc.querySelector('#agent-card');
  button(card, 'Revoke agent…').click();
  assert.match(text(card), /While notes your agent issued are outstanding, the server first lists them and revokes only once you confirm\./);
  button(card, 'Yes, revoke the agent').click();
  await until(() => /Nothing was revoked\./.test(text(card)), 'the refusal');
  assert.match(text(card), /Revoking would freeze 3,000,000 nanoERG \(0\.003 tERG\) of notes your agent's key signed that are still owed/);
  assert.match(text(card), /ui-holder: 3,000,000 nanoERG \(0\.003 tERG\)/);
  assert.equal(A.pubkey !== null, true);
  button(card, 'Revoke anyway and freeze these notes').click();
  await until(() => A.pubkey === null && page.doc.querySelector('#one-time-code'), 'the confirmed revoke and its enrollment code');
  assert.deepEqual(page.sent.filter(c => c.path.endsWith('/owner/revoke-agent')).map(c => c.body), [undefined, {confirm_freeze_outstanding: true}]);
});

test('#230: a note frozen by a revoke is not redeemed here, even against a reserve under the old key, and no text says it can be', async () => {
  const w = world(), [A, B] = ['fz-issuer', 'fz-holder'].map(h => w.person(h)), old = A.pubkey;
  const d = await w.issue(A, B, 3_000_000);
  w.stub.reserves = [{owner_pubkey: old, collateral_amount: 50_000_000}];
  const page = await openPage({base: await w.listen(), token: A.tokens.owner});
  await until(() => page.doc.querySelector('#agent-card'), 'the console');
  assert.match(text(page.doc.querySelector('#agent-card')), /and Valun builds no redemption of them, even against a reserve under this key\./);
  assert.doesNotMatch(text(page.doc.querySelector('#agent-card')), /can still be redeemed/);
  const rv = ok(await w.req('POST', '/owner/revoke-agent', {token: A.tokens.owner, body: {confirm_freeze_outstanding: true}}));
  const key = '02' + hex(32);
  await w.pilot.enroll({participant_id: A.id, code: rv.enrollment_code, pubkey: key, signature: makeSig(key, textHex(statements.enroll(A.id, key, sha(rv.enrollment_code))))});
  // What the server says: the redemption route takes the current keys only, so the old note is not found there.
  const r = await w.req('POST', '/redemption/build', {token: B.tokens.agent, body: {issuer: A.id, amount: 1_000_000}});
  assert.deepEqual([r.status, r.body.error, w.stub.builds.length], [409, 'no_note', 0]);
  const summary = ok(await w.req('GET', `/deals/${d.dealId}`, {token: B.tokens.agent})).labels.summary;
  assert.match(summary, /Key rotation notice \(frozen_key\).*Valun builds no redemption of it either, even against a reserve under the old key: it redeems only notes between the two parties' current keys\. It stays fz-issuer's promise to pay, not a payment; a guarantee of the debt can still cover it\./);
  assert.doesNotMatch(summary, /can still redeem/);
});

// ================================================================================================= #200
const NO_UNSPENT = () => Object.assign(new BasisError('tracker POST /redemption/build: no unspent reserve with >= 2000000 units collateral and a reserve tree matching the tracker (digest c7b95c6c)', {code: 'tracker_refused'}));
const build = (w, holder, issuer, amount = 2_000_000) => w.req('POST', '/redemption/build', {token: holder.tokens.agent, body: {issuer: issuer.handle, amount}});

test('#200: a redemption against an issuer with no reserve is answered no_reserve at once, never reserve_busy, and holds nothing', async () => {
  const w = world(), [A, B, C] = ['nr-issuer', 'nr-holder', 'nr-other'].map(h => w.person(h));
  await w.issue(A, B, 3_000_000);
  w.stub.buildError = NO_UNSPENT();               // what the tracker says for an issuer with no reserve
  // No reserve at all, only another key's, only a token reserve of the key (it backs no note of this network).
  for (const reserves of [[], [{owner_pubkey: B.pubkey, collateral_amount: 50_000_000}], [{owner_pubkey: A.pubkey, collateral_amount: 5_000_000, reserve_token_id: H('a')}]]) {
    w.stub.reserves = reserves;
    for (let i = 0; i < 3; i++) {
      const r = await build(w, B, A);
      assert.deepEqual([r.status, r.body.error, r.body.message, r.body.issuer], [409, 'no_reserve', 'nr-issuer has no reserve on this network: there is nothing to redeem against', A.id]);
      assert.equal(r.body.retry_after_ms, undefined, 'nothing to retry');
    }
  }
  assert.equal(w.stub.builds.length, 0, 'the tracker was never asked to build');
  assert.deepEqual([(await build(w, C, A)).body.error], ['no_note'], 'a holder of no note is told that, as before');
  // No hold was armed: once the issuer has a reserve, the very next build goes to the tracker.
  w.stub.reserves = [{owner_pubkey: A.pubkey, collateral_amount: 50_000_000}];
  w.stub.buildError = null;
  assert.equal((await build(w, B, A)).status, 200);
});

test('#200: a reserve being refunded is still one; a reserve listed whose box the tracker cannot spend is busy, never "being built"', async () => {
  const w = world(), [A, B] = ['rf-issuer', 'rf-holder'].map(h => w.person(h));
  await w.issue(A, B, 3_000_000);
  w.stub.reserves = [{owner_pubkey: A.pubkey, collateral_amount: 50_000_000, refund_initiation_height: 670000}];
  assert.equal((await build(w, B, A)).status, 200, 'a pending refund: the reserve can still be redeemed');
  w.stub.buildError = NO_UNSPENT();
  const r = await build(w, B, A);
  assert.deepEqual([r.status, r.body.error, r.body.retry_after_ms], [409, 'reserve_busy', 60000]);
  assert.match(r.body.message, /^the tracker found no reserve box of rf-issuer's that it can spend for this redemption right now/);
  assert.doesNotMatch(r.body.message, /being built/);
});

test('#200: reserves unread then read as none: no_reserve; just after a redemption spent it, busy until the tracker can list the new box', async () => {
  const w = world(), [A, B] = ['sp-issuer', 'sp-holder'].map(h => w.person(h));
  await w.issue(A, B, 3_000_000);
  // The first read of the reserves fails (nothing is said of them), the tracker refuses the build, the second read lists none.
  let reads = 0;
  w.stub.reserves = () => { if (reads++ === 0) throw new BasisError('tracker unreachable: ECONNRESET'); return []; };
  w.stub.buildError = NO_UNSPENT();
  assert.deepEqual([(await build(w, B, A)).body.error, reads], ['no_reserve', 2]);
  // A redemption that spent A's reserve: while its box may not be listed yet, never no_reserve.
  w.stub.reserves = [{owner_pubkey: A.pubkey, collateral_amount: 50_000_000}];
  w.stub.buildError = null;
  const built = ok(await build(w, B, A, 1_000_000));
  ok(await w.req('POST', '/redemption/submit', {token: B.tokens.agent, body: {signed_tx: {id: built.partial_tx.id}, unsigned_tx: {}}}));
  w.stub.reserves = [];
  w.stub.buildError = NO_UNSPENT();
  const real = Date.now;
  try {
    let r = await build(w, B, A, 1_000_000);
    assert.deepEqual([r.body.error, r.body.spending_tx], ['reserve_busy', 'ee'.repeat(32)], 'the spend\'s own hold');
    Date.now = () => real() + routes.RESERVE_SPEND_HOLD_MS + 1000;
    r = await build(w, B, A, 1_000_000);
    assert.deepEqual([r.body.error, r.body.spending_tx], ['reserve_busy', 'ee'.repeat(32)], 'the spend less than 30 minutes ago');
    Date.now = () => real() + 31 * 60e3;
    assert.equal((await build(w, B, A, 1_000_000)).body.error, 'no_reserve');
  } finally { Date.now = real; }
});

test('#200: a reserve under an earlier key is said, never "no reserve on this network"', async () => {
  const w = world(), [A, B] = ['ek-issuer', 'ek-holder'].map(h => w.person(h)), earlier = '03' + hex(32);
  await w.issue(A, B, 3_000_000);
  A.past_pubkeys = [{pubkey: earlier, registered_at: null, revoked_at: iso(w.t)}];
  w.stub.reserves = [{owner_pubkey: earlier, collateral_amount: 50_000_000}];
  const r = await build(w, B, A);
  assert.deepEqual([r.status, r.body.error], [409, 'no_reserve']);
  assert.equal(r.body.message, 'ek-issuer has no reserve under its current key on this network: there is nothing to redeem against with that key (it has a reserve under an earlier key, which this server builds no redemption against)');
});

// ================================================================================================= #241
// GET /info of each node by its base URL; one not listed does not answer.
const nodes = infos => async url => {
  const u = new URL(url), base = `${u.protocol}//${u.host}`;
  if (u.pathname !== '/info') return {ok: false, json: async () => ({})};
  if (!(base in infos)) throw new TypeError('fetch failed');
  return {ok: true, json: async () => infos[base]};
};

test('#241: the node tip lists each peer\'s height; a peer 6 or more blocks behind the network is stale and not counted', async () => {
  const peers = ['fresh', 'edge', 'dead', 'down', 'booting'].map(n => `http://${n}.p241.invalid`);
  const tip = await anchors.nodeTip('http://primary.p241.invalid', {peerUrls: peers.join(','), fetchFn: nodes({
    'http://primary.p241.invalid': {fullHeight: 672670, headersHeight: 672671, maxPeerHeight: 672672, bestFullHeaderId: H('a')},
    'http://fresh.p241.invalid': {fullHeight: 672667, headersHeight: 672668},
    'http://edge.p241.invalid': {fullHeight: 672666, headersHeight: 672666},
    // The frozen peer of Nov 27: thousands of blocks behind, though its own peers show where the network is.
    'http://dead.p241.invalid': {fullHeight: 666326, headersHeight: 666327, maxPeerHeight: 672672},
    'http://booting.p241.invalid': {headersHeight: 100},
  })});
  assert.deepEqual(tip.peers, [
    {url: peers[0], height: 672667, headers_height: 672668, lag_blocks: 5, stale: false},
    {url: peers[1], height: 672666, headers_height: 672666, lag_blocks: 6, stale: true},
    {url: peers[2], height: 666326, headers_height: 666327, lag_blocks: 6346, stale: true},
    {url: peers[3], height: null, headers_height: null, lag_blocks: null, stale: null, unreachable: true},
    {url: peers[4], height: null, headers_height: 100, lag_blocks: null, stale: null},
  ]);
  assert.deepEqual([tip.network_height, tip.lag_blocks, tip.lagging, tip.peers_checked, tip.peers_stale], [672672, 2, false, 1, 2]);
  const shown = anchors.nodeTipStatus(tip, tip.seen_ms);
  assert.deepEqual([shown.peers_checked, shown.peers_stale, shown.peers], [1, 2, tip.peers]);
  // Only stale peers left: peers_checked 0 is said, not left out.
  const alone = await anchors.nodeTip('http://primary2.p241.invalid', {peerUrls: 'http://dead2.p241.invalid', fetchFn: nodes({
    'http://primary2.p241.invalid': {fullHeight: 672670}, 'http://dead2.p241.invalid': {fullHeight: 666326}})});
  assert.deepEqual([anchors.nodeTipStatus(alone).peers_checked, anchors.nodeTipStatus(alone).peers_stale, alone.lagging], [0, 1, false]);
  // No peers configured: no peer fields, as before.
  const none = await anchors.nodeTip('http://primary3.p241.invalid', {peerUrls: '', fetchFn: nodes({'http://primary3.p241.invalid': {fullHeight: 672670}})});
  for (const k of ['peers', 'peers_checked', 'peers_stale']) assert.equal(k in anchors.nodeTipStatus(none), false, k);
});

test('#241: GET /chain serves the per-peer comparison', async () => {
  const serve = height => new Promise(resolve => {
    const s = http.createServer((q, r) => (q.url === '/info' ? r.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({fullHeight: height})) : r.writeHead(404).end()));
    s.listen(0, '127.0.0.1', () => { servers.push(s); resolve(`http://127.0.0.1:${s.address().port}`); });
  });
  const [node, fresh, frozen] = await Promise.all([serve(672670), serve(672671), serve(666326)]);
  const w = world();
  w.pilot.chain = {...w.pilot.chain, node, peer_urls: `${fresh},${frozen}`};
  w.pilot.basis.trackerState = async () => ({local_digest: 'd', confirmed_digest: 'd', confirmed_box_id: BOX, confirmed_height: 672600, pending_tx_id: null});
  const tip = ok(await w.req('GET', '/chain')).anchoring.node_tip;
  assert.deepEqual([tip.peers_checked, tip.peers_stale, tip.peers.map(p => [p.url, p.height, p.stale])], [1, 1, [[fresh, 672671, false], [frozen, 666326, true]]]);
});

test('#241: the Fly configs drop the frozen peer, and no server text promises minutes', async () => {
  for (const file of ['fly.staging.toml', 'fly.testnet.toml']) {
    const toml = fs.readFileSync(path.join(root, file), 'utf8');
    assert.match(toml, /^\s*ERGO_PEER_URLS = "http:\/\/128\.253\.41\.110:9052"\r?$/m, file);
    assert.doesNotMatch(toml, /213\.239\.193\.208/, file);
  }
  assert.equal(anchors.BLOCK_WAIT, 'at a time that depends on Ergo testnet blocks, as anchoring.state and node_tip on GET /pilot/v1/chain show');
  // Every string of the server's pilot modules (comment lines apart).
  for (const f of fs.readdirSync(path.join(root, 'lib', 'pilot')).filter(x => x.endsWith('.mjs'))) {
    const code = fs.readFileSync(path.join(root, 'lib', 'pilot', f), 'utf8').split('\n').filter(l => !/^\s*\/\//.test(l)).join('\n');
    assert.doesNotMatch(code, /usually within|within minutes|up to about 30|5 to 15 minutes|within 15 minutes/, f);
  }
  // A broadcast the node refused as a double spend says where the chain's state shows, not how long it takes.
  const w = world(), [A, B] = ['bm-issuer', 'bm-holder'].map(h => w.person(h));
  await w.issue(A, B, 3_000_000);
  w.stub.reserves = [{owner_pubkey: A.pubkey, collateral_amount: 50_000_000}];
  const built = ok(await build(w, B, A));
  w.stub.submitError = new BasisError('tracker POST /redemption/submit: broadcast failed: Double spending attempt', {code: 'tracker_refused'});
  const r = await w.req('POST', '/redemption/submit', {token: B.tokens.agent, body: {signed_tx: {id: built.partial_tx.id}, unsigned_tx: {}}});
  assert.deepEqual([r.body.error, r.body.cause], ['reserve_busy', 'box_moved']);
  assert.match(r.body.message, /Build the redemption again once the tracker follows the new box \(when that is depends on Ergo testnet blocks: GET \/pilot\/v1\/chain shows anchoring\.state and node_tip\)/);
  assert.doesNotMatch(r.body.message, /minutes/);
});

// ================================================================================================= #208
const RULE = 'Changes apply to new offers and to offers not yet accepted. Agreed deals and active guarantees still complete under the limits they were agreed under.';
// payer owes payee 3,000,000 already (a note), an agreed deal (2,000,000) and a delivered one (1,000,000) are not paid,
// an open offer is not agreed, and backer guarantees payer's debt to payee up to 4,000,000.
async function committedWorld() {
  const w = world(), [P, Q, G] = ['sc-payer', 'sc-payee', 'sc-backer'].map(h => w.person(h));
  const issued = await w.issue(P, Q, 3_000_000);
  const agreed = await w.propose(P, Q, 2_000_000, {title: 'agreed job'});
  await w.accept(agreed);
  const delivered = await w.propose(P, Q, 1_000_000, {title: 'delivered job'});
  await w.accept(delivered); await w.deliver(delivered);
  const open = await w.propose(P, Q, 500_000, {title: 'open offer'});
  const g = await w.guarantee(G, P, Q, 4_000_000);
  return {w, P, Q, G, issued, agreed, delivered, open, g};
}

test('#208: GET /owner and the mandate save give still_committed and the rule, and the rule holds: agreed deals and active guarantees complete', async () => {
  const {w, P, Q, G, agreed, delivered, g} = await committedWorld();
  assert.equal(core.STILL_COMMITTED_RULE, RULE);
  const payer = ok(await w.req('GET', '/owner', {token: P.tokens.owner})).still_committed;
  assert.deepEqual(payer, {
    agreed_unpaid_deals: [{deal_id: agreed.dealId, payee: 'sc-payee', amount: 2_000_000, status: 'agreed'}, {deal_id: delivered.dealId, payee: 'sc-payee', amount: 1_000_000, status: 'delivered'}],
    agreed_unpaid_total: 3_000_000, active_guarantees: [], active_guarantees_remaining_total: 0, rule: RULE});
  const backer = ok(await w.req('GET', '/owner', {token: G.tokens.owner})).still_committed;
  assert.deepEqual(backer, {agreed_unpaid_deals: [], agreed_unpaid_total: 0,
    active_guarantees: [{guarantee_id: g.id, issuer: 'sc-payer', creditor: 'sc-payee', remaining_cap: 4_000_000}], active_guarantees_remaining_total: 4_000_000, rule: RULE});

  // The owner turns credit off and lets the mandate end: the save says what is still committed, and it completes.
  const saved = ok(await w.req('PUT', '/owner/mandate', {token: P.tokens.owner, body: {may_issue_credit: false, max_issue_per_deal: 0, expires_at: iso(w.t - 1000)}}));
  assert.deepEqual([saved.changed, saved.mandate_version, saved.still_committed], [true, 2, payer]);
  const same = ok(await w.req('PUT', '/owner/mandate', {token: P.tokens.owner, body: {}}));
  assert.deepEqual([same.changed, same.still_committed], [false, payer], 'also when nothing changed');
  await w.complete(delivered);
  assert.equal(w.pilot.deal(delivered.dealId).status, 'note_issued');
  assert.deepEqual(w.pilot.stillCommitted(P).agreed_unpaid_deals.map(d => d.deal_id), [agreed.dealId]);
  await assert.rejects(w.propose(P, Q, 100), e => e.code === 'mandate_exceeded');        // the new limits stop new offers

  ok(await w.req('PUT', '/owner/mandate', {token: G.tokens.owner, body: {may_issue_credit: false}}));
  const callId = await w.call(g, Q, 1_000_000);
  assert.equal(w.pilot.stillCommitted(G).active_guarantees_remaining_total, 4_000_000, 'an open call is still to be honored');
  await w.honor(g, G, callId);
  assert.equal(w.pilot.s.guarantees[g.id].calls[0].state, 'honored');
  assert.equal(w.pilot.stillCommitted(G).active_guarantees_remaining_total, 3_000_000);
});

test('#208: an ended deal, a rollover (no note) and an expired guarantee drop out; its unhonored call is still listed', async () => {
  const {w, P, Q, G, agreed, delivered, g} = await committedWorld();
  // A rollover successor issues no note: it is not what the agent can still issue.
  w.pilot.deal(delivered.dealId).agreement.terms = {...w.pilot.deal(delivered.dealId).agreement.terms, settlement_mode: 'rollover', supersedes_deal_id: 'vd_' + hex(8)};
  assert.deepEqual(w.pilot.stillCommitted(P).agreed_unpaid_deals.map(d => d.deal_id), [agreed.dealId]);
  const callId = await w.call(g, Q, 1_000_000);
  // Past deliver_by and its grace (the agreed deal ends undelivered) and past the guarantee's expiry.
  w.advance(10 * DAY);
  assert.deepEqual(w.pilot.stillCommitted(P).agreed_unpaid_deals, []);
  const backer = w.pilot.stillCommitted(G);
  assert.deepEqual([backer.active_guarantees, backer.active_guarantees_remaining_total], [[], 0]);
  assert.deepEqual(backer.unhonored_calls.map(c => [c.guarantee_id, c.call_id, c.amount]), [[g.id, callId, 1_000_000]]);
  assert.equal('unhonored_calls' in w.pilot.stillCommitted(P), false);
});

test('#208: the console says the rule beside the mandate form, lists what is still committed with links, and says it on save', async () => {
  const src = fs.readFileSync(path.join(root, 'public', 'pilot.js'), 'utf8');
  assert.equal(/const MANDATE_RULE = '([^']+)';/.exec(src)?.[1], core.STILL_COMMITTED_RULE, 'the console says the server\'s rule');
  const {w, P, G, agreed, delivered, g} = await committedWorld();
  const base = await w.listen();
  const page = await openPage({base, token: P.tokens.owner});
  await until(() => page.doc.querySelector('#still-committed a'), 'the mandate card with what is committed');
  const card = page.doc.querySelector('#mandate-card');
  assert.ok(text(card.querySelector('#mandate-rule')).startsWith(RULE), 'the rule');
  assert.match(text(card.querySelector('#mandate-rule')), /Review deliveries \(your agent's note, or its payment by transfer, then waits for you\)/);
  const box = card.querySelector('#still-committed');
  assert.match(text(box), /Agreed deals not yet paid: 3,000,000 nanoERG \(0\.003 tERG\) that your agent can still pay/);
  assert.match(text(box), /agreed job · sc-payee · 2,000,000 nanoERG \(0\.002 tERG\) · agreed – awaiting delivery/);
  assert.match(text(box), /delivered job · sc-payee · 1,000,000 nanoERG \(0\.001 tERG\) · delivered – awaiting the payer/);
  assert.deepEqual(box.querySelectorAll('a').map(a => a.getAttribute('href')),
    [`#owner/deal/${agreed.dealId}`, '/agent/sc-payee', `#owner/deal/${delivered.dealId}`, '/agent/sc-payee']);
  const form = card.querySelector('#mandate-form');
  form.querySelector('[name=may_issue_credit]').click();
  form.dispatch('submit');
  await until(() => /^Saved: mandate version 2\./.test(text(page.doc.querySelector('#mandate-msg'))), 'the save');
  assert.match(text(page.doc.querySelector('#mandate-msg')),
    /Still committed under the limits they were agreed under \(listed above the form\): 3,000,000 nanoERG \(0\.003 tERG\) of agreed deals not yet paid\./);

  // The backer's console: the guarantee, with its links and its details on request.
  const backer = await openPage({base, token: G.tokens.owner});
  await until(() => backer.doc.querySelector('#still-committed button'), 'the backer\'s guarantee');
  const bbox = backer.doc.querySelector('#still-committed');
  assert.match(text(bbox), /Active guarantees: creditors can still call for up to 4,000,000 nanoERG \(0\.004 tERG\), which your agent honors with its own notes\./);
  assert.match(text(bbox), /For sc-payer's debt to sc-payee · up to 4,000,000 nanoERG \(0\.004 tERG\)/);
  assert.deepEqual(bbox.querySelectorAll('a').map(a => a.getAttribute('href')), ['/agent/sc-payer', '/agent/sc-payee']);
  button(bbox, 'Show the guarantee').click();
  await until(() => /State/.test(text(bbox)) && /Callable now/.test(text(bbox)), 'the guarantee\'s details');
  assert.ok(backer.sent.some(c => c.path === `/pilot/v1/guarantees/${g.id}`));

  // Nothing committed: no box, the rule all the same.
  const quiet = world(), solo = quiet.person('sc-solo');
  const other = await openPage({base: await quiet.listen(), token: solo.tokens.owner});
  await until(() => other.doc.querySelector('#mandate-rule'), 'a console with nothing committed');
  assert.equal(text(other.doc.querySelector('#still-committed')), '');
  assert.ok(text(other.doc.querySelector('#mandate-rule')).startsWith(RULE));

  // Circulation off: the owner answers stay v15's (no still_committed); the console still says the rule.
  const off = world({circulation: 'off'}), [X, Y] = ['off-payer', 'off-payee'].map(h => off.person(h));
  await off.accept(await off.propose(X, Y, 2_000_000));
  assert.equal('still_committed' in ok(await off.req('GET', '/owner', {token: X.tokens.owner})), false);
  assert.equal('still_committed' in ok(await off.req('PUT', '/owner/mandate', {token: X.tokens.owner, body: {objective: 'x'}})), false);
  const offPage = await openPage({base: await off.listen(), token: X.tokens.owner});
  await until(() => offPage.doc.querySelector('#mandate-rule'), 'the console with circulation off');
  assert.ok(text(offPage.doc.querySelector('#mandate-rule')).startsWith(RULE));
  assert.doesNotMatch(text(offPage.doc.querySelector('#mandate-card')), /payment by transfer/i);
});

// ================================================================================================= #239
const AS_RECORDED = 'as recorded when the note was issued (live tracker state could not be read just now)';

test('#239: a recorded note says whether it was read live (credit_note.live_read)', async () => {
  const w = world(), [A, B] = ['lv-issuer', 'lv-holder'].map(h => w.person(h));
  const d = await w.issue(A, B, 3_000_000);
  const view = async () => ok(await w.req('GET', `/deals/${d.dealId}`, {token: B.tokens.owner}));
  let v = await view();
  assert.deepEqual([v.credit_note.live_read, v.credit_note.pair_now.outstanding], [true, 3_000_000]);
  w.stub.noteDown = true;
  v = await view();
  assert.deepEqual([v.credit_note.live_read, v.credit_note.pair_now], [false, undefined]);
  assert.equal('live_read' in w.pilot.deal(d.dealId).credit_note, false, 'the record itself is unchanged');
  // Off chain (a network whose tracker has no chain) nothing is read live, and nothing is said of it.
  w.pilot.chain = null;
  assert.equal('live_read' in (await view()).credit_note, false);
});

test('#239: with the tracker unreadable the deal page says the figures are as recorded, never as current; readable, as before', async () => {
  const w = world(), [A, B] = ['pg-issuer', 'pg-holder'].map(h => w.person(h));
  const d = await w.issue(A, B, 20_000_000);
  w.redeemed(A, B, 14_000_000);
  const base = await w.listen();
  const open = async () => {
    const page = await openPage({base, token: B.tokens.owner, hash: `#owner/deal/${d.dealId}`});
    await until(() => page.doc.querySelector('#payment-card'), 'the deal page');
    return {page, view: text(page.doc.querySelector('#deal-view')), card: text(page.doc.querySelector('#payment-card'))};
  };
  let {view, card} = await open();                                       // control: read live
  assert.match(view, /Note issued, partly redeemed: pg-issuer still owes pg-holder \(you\) 6,000,000 nanoERG/);
  assert.match(card, /Tracker holds now/);
  assert.doesNotMatch(view, /as recorded when the note was issued/);

  w.stub.noteDown = true;
  w.stub.notesDown = true;                                              // the whole tracker, as in an outage
  ({view, card} = await open());
  // GET /owner needs the tracker too, so the page may know the viewer only by its participant id.
  assert.match(view, /Note issued: pg-issuer issued (pg-holder|vp_[0-9a-f]{12}) \(you\) a note of 20,000,000 nanoERG \(0\.02 tERG\) under this deal\./);
  assert.ok(view.includes(`under this deal. What this page shows of it is ${AS_RECORDED}: how much of it is still owed now`), view.slice(0, 600));
  assert.ok(card.includes(`Outstandingyes: the payer owed 20,000,000 nanoERG (0.02 tERG) then, ${AS_RECORDED}`), card);
  assert.ok(card.includes(`Settledno, ${AS_RECORDED}`), card);
  assert.ok(card.includes(`Tracker holds20,000,000 nanoERG (0.02 tERG) in total, 0 nanoERG (0 tERG) redeemed, ${AS_RECORDED}`), card);
  assert.ok(card.includes(`Confirmationconfirmed, ${AS_RECORDED}`), card);
  assert.ok(card.includes(`The figures below are ${AS_RECORDED}.`), card);
  assert.match(view, /note issued \(live state not read just now\)/, 'the status chip');
  assert.match(view, /Whether its note is still outstanding could not be read from the tracker just now\./);
  assert.ok(view.includes(`${AS_RECORDED[0].toUpperCase()}${AS_RECORDED.slice(1)}: note issued`), 'the label of how to read it');
  for (const said of [/still owes|owes pg-holder \(you\) 20,000,000 nanoERG \(0\.02 tERG\) under/, /the payer owes this amount/, /Tracker holds now/, /stays outstanding until/, /note issued \(outstanding\)/,
    /running total for this key pair is now/]) assert.doesNotMatch(view, said);
});
