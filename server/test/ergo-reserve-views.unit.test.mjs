// Ergo testnet reserve visibility on the views valun 0.7.8 passes to its agent (QUEUE 388; lib/pilot/reserves-view.mjs),
// on the testnet network (its own process), over a stub tracker whose reserves the test sets; no tracker binary.
//   (a) a live reserve behind a note's issuer and a portable backer shows on all four surfaces (an offer naming a
//       payment issuer, the origin deal for a non-party, the guarantee, the payer check and card), with GET /reserves'
//       own figures, from one reserve read and one ledger read a view;
//   (b) a reserve whose refund was started backs nothing (refund_pending);
//   (c) a token reserve backs nothing in nanoERG;
//   (d) a reserve backs only the notes signed with its own key: rotated and revoked issuer and backer keys;
//       an unreadable tracker says "unknown", never "none";
//   (e) the released client's own agent tools pass it on, with their checks (offer, note receipt, guarantee signatures)
//       still passing: run when a valun-open checkout is there (VALUN_OPEN_DIR, or beside this repository or in the
//       home folder), with real Basis signatures; skipped otherwise (CI has none);
//   (f) circulation off, a chain off, a tracker without reserves and the pilot network keep their views.
// Run: node --test test/ergo-reserve-views.unit.test.mjs
process.env.PILOT_NETWORK = 'valun-testnet-1';
process.env.VALUN_PUBLIC_ORIGIN = 'https://valun.tech';
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {spawn, spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const core = await import('../lib/pilot/core.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, COVERS, COVERS_PORTABLE_DEAL} = await import('../lib/pilot/guarantees.mjs');
const {BasisError} = await import('../lib/basis.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [];
after(() => {
  for (const s of servers) s.close();
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-ergo-reserves-')); dirs.push(d); return d; };
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), BOX = 'ab'.repeat(32), NODE = 'http://ergo-node.test:9052';
// The testnet tracker's capabilities (circulation with anchored netting), as test/newcomer-ending.unit.test.mjs.
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};
const NOTE = 'Reported by this Valun server from the Ergo testnet tracker (/pilot/v1/reserves), not cryptographically verified offline by your client; verify box_id on an Ergo testnet node if relying on locked tERG.';
const UNAVAILABLE = {status: 'unavailable', source: 'server_read_of_tracker_reserves', note: 'tracker reserves could not be read just now (GET /pilot/v1/reserves)'};
const LEAD = 'Ergo testnet reserves (server-read via GET /pilot/v1/reserves, not verified by your client; ratio: collateral over what the notes signed with that key owe)';
const CAVEAT = 'a reserve is shared by every note its key signs, and its owner can take it back 60 days after starting a refund';
const ADDED = /ergo_reserve|backing_reserves|Ergo testnet reserves/;

// Key-bound HMAC "signatures": a wrong key or message fails to verify.
const mockSig = (pubkey, msgHex) => { const mac = crypto.createHmac('sha256', pubkey).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };
const MOCK = {
  keypair: () => ({pubkey: '02' + hex(32)}),
  sign: (p, msgHex) => mockSig(p.pubkey, msgHex),
  verify: (pubkey, msgHex, signature) => signature === mockSig(pubkey, msgHex),
  noteHex: (i, r, total, timestamp) => textHex(`NOTE:${i}>${r}:${total}@${timestamp}`),
  priorAckHex: (i, r, x, p, T) => textHex(`PA:${i}>${r}:${x}@${p}->${T}`),
};
// Basis signatures as the released clients make and check them (valun-open js/src/basis.js).
const realCrypto = vb => ({
  keypair: () => { const secret = vb.generateSecret(); return {secret, pubkey: Buffer.from(vb.publicKey(secret)).toString('hex')}; },
  sign: (p, msgHex) => Buffer.from(vb.sign(Buffer.from(msgHex, 'hex'), p.secret)).toString('hex'),
  verify: (pubkey, msgHex, signature) => vb.verifyHex(signature, Buffer.from(msgHex, 'hex'), pubkey),
  noteHex: (i, r, total, timestamp) => Buffer.from(vb.noteMessage(i, r, total, timestamp, NFT, 'erg')).toString('hex'),
  priorAckHex: (i, r, x, p, T) => Buffer.from(vb.priorAckMessage(i, r, x, p, T, NFT, 'erg')).toString('hex'),
});

// A testnet Pilot (circulation `circulation`) over a stub tracker. stub.reserves: what basis.reserves() answers
// (reservesDown, notesDown: that read fails); reads counts both reads. The chain is off until onChain().
function makeWorld({circulation = 'on', keys = MOCK, start = Date.parse('2026-11-29T12:00:05.600Z')} = {}) {
  let t = start;
  const edges = new Map(), reads = {reserves: 0, notes: 0}, stub = {reserves: [], reservesDown: false, notesDown: false};
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: 'erg', ...n}; };
  const mkNote = (total, timestamp, signature) => ({amount_collected: String(total), amount_redeemed: '0', timestamp, signature, confirmation: {status: 'confirmed'}});
  const basis = {
    nft: NFT, denomination: 'erg',
    capabilities: async () => CAPS, refresh: async () => CAPS,
    verify: async (pubkey, msgHex, signature) => keys.verify(pubkey, msgHex, signature),
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: keys.noteHex(issuer, recipient, total, timestamp)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: keys.priorAckHex(issuer, recipient, priorTotal, priorTimestamp, timestamp)}),
    proof: async () => null,
    trackerState: async () => ({confirmed_box_id: BOX, confirmed_digest: '00'.repeat(33), local_digest: '00'.repeat(33)}),
    note: async (i, r) => { const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    allNotes: async () => { reads.notes++; if (stub.notesDown) throw new BasisError('tracker down'); return [...edges].map(([k, n]) => tracked(k, n)); },
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, json: {code: 'not_found'}};
      edges.set(`${body.issuer_pubkey}>${body.recipient_pubkey}`, mkNote(body.amount, body.timestamp, body.signature));
      return {status: 200, json: {success: true}};
    },
    reserves: async () => { reads.reserves++; if (stub.reservesDown) throw new BasisError('tracker down'); return structuredClone(stub.reserves); },
  };
  const pilot = new core.Pilot({store: new core.PilotStore(tmp()), basis, now: () => t, log: () => {},
    ...(circulation === 'off' ? {} : {circulation, trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN]})});
  assert.equal(pilot.mode, circulation);

  const person = (handle, mandate = {}) => {
    const k = keys.keypair(), agentToken = 'vpa_' + hex(16), ownerToken = 'vpo_' + hex(16);
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test', about: '', services: '', pubkey: k.pubkey, status: 'active',
      created_at: iso(t), owner_token_hash: sha(ownerToken), agent_token_hash: sha(agentToken), enrollment: null,
      mandate: {...core.DEFAULT_MANDATE, max_issue_per_deal: 500e6, max_issue_outstanding: 900e6, max_accept_per_deal: 500e6, max_accept_per_issuer: 900e6,
        approve_above: 1e12, review_deliveries: false, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any',
        refuse_notes_from: [], pay_with_held_notes: 'when_asked', ...mandate},
      mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(t), last_seen_owner: null,
      client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(t)}};
    pilot.s.participants[p.id] = p;
    pilot.save();
    Object.defineProperty(p, 'secret', {value: k.secret, writable: true});
    p.tokens = {agent: agentToken, owner: ownerToken};
    return p;
  };
  const signStmt = (p, statement) => keys.sign(p, textHex(statement));
  const propose = async (payer, payee, amount, {extra = {}} = {}) => {
    t += 5000;
    const terms = {protocol: core.PROTOCOL, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: 'vd_' + hex(8), version: 1,
      prior_terms_hash: null, nonce: hex(16), proposer: payer.id, payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
      service: {title: 'word stats', description: 'Count the words.', deliverable: 'plain text'}, price: {amount, unit: 'nanoERG'},
      consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY), ...extra};
    const h = core.termsHash(terms);
    await pilot.propose(payer, {terms, terms_hash: h, signature: signStmt(payer, core.statements.propose(h))});
    return {dealId: terms.deal_id, termsHash: h};
  };
  // payer pays payee `amount` with its own note (an origin lot); the deal id.
  const issue = async (payer, payee, amount) => {
    const d = await propose(payer, payee, amount);
    await pilot.accept(payee, d.dealId, {terms_hash: d.termsHash, signature: signStmt(payee, core.statements.accept(d.termsHash))});
    const content = `the work for ${d.dealId}`, dSha = sha(content);
    await pilot.deliver(payee, d.dealId, {terms_hash: d.termsHash, title: 'done', content, sha256: dSha, signature: signStmt(payee, core.statements.deliver(d.termsHash, dSha))});
    t += 5000;
    const bound = circulation !== 'off';
    const tpl = await pilot.noteTemplate(payer, d.dealId, {bound});
    await pilot.complete(payer, d.dealId, {terms_hash: d.termsHash, deliverable_sha256: dSha, signature: signStmt(payer, core.statements.complete(d.termsHash, dSha)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: keys.sign(payer, tpl.message_hex),
        ...(bound ? {prior_total: tpl.prior_total, prior_timestamp: tpl.prior_timestamp, prior_signature: keys.sign(payer, tpl.prior_message_hex)} : {})}});
    return d.dealId;
  };
  const guarantee = async (backer, issuer, creditor, cap, more) => {
    const terms = {protocol: GUARANTEE_PROTOCOL_V2, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', guarantee_id: 'vg_' + hex(8), nonce: hex(16),
      backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey}, creditor: {id: creditor.id, pubkey: creditor.pubkey},
      cap: {amount: cap, unit: 'nanoERG'}, due_at: iso(t - 60_000), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: '', ...more};
    const h = core.termsHash(terms);
    await pilot.guarantees.offer(backer, {terms, terms_hash: h, signature: signStmt(backer, core.guaranteeStatements.offer(h))});
    await pilot.guarantees.accept(creditor, terms.guarantee_id, {terms_hash: h, signature: signStmt(creditor, core.guaranteeStatements.accept(h))});
    return pilot.s.guarantees[terms.guarantee_id];
  };
  const portable = (backer, issuer, creditor, dealId, cap) => guarantee(backer, issuer, creditor, cap,
    {scope: 'current_holder_of_deal', origin_deal_id: dealId, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'});
  // A new agent key, the old one kept as a past key (as revoke-agent and enroll leave it).
  const rotate = p => { p.past_pubkeys = [...p.past_pubkeys, {pubkey: p.pubkey}]; p.pubkey = keys.keypair().pubkey; pilot.save(); };
  const onChain = () => {
    pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, reserve_contract: 'P2Stest', explorer: 'https://testnet.ergoplatform.com', node: `${NODE}/`};
  };

  let base = null;
  const listen = async () => {
    if (base) return base;
    const routes = createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000, publicCacheMs: 0}});
    const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes: routes}));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    return (base = `http://127.0.0.1:${server.address().port}`);
  };
  // GET /pilot/v1<route> as `who` (or with no token), answered 200; reads counts that request's own tracker reads.
  const get = async (route, who = null) => {
    const url = `${await listen()}/pilot/v1${route}`;
    reads.reserves = reads.notes = 0;
    const r = await fetch(url, {headers: who ? {authorization: `Bearer ${who.tokens.agent}`} : {}});
    const body = await r.json();
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(body)}`);
    return body;
  };

  return {pilot, basis, stub, reads, person, propose, issue, guarantee, portable, rotate, onChain, listen, get, signStmt,
    setNow: v => { t = v; }, get t() { return t; }};
}

// A issued B a note of 0.03 tERG (deal D); G backs D portably for its holders (0.02); G itself owes B 0.005 under its
// own key; B offers to pay C 0.01 with A's note (payment_issuer).
async function scenario(w, {mandate = {}} = {}) {
  const [A, B, C, G] = ['a-issuer', 'b-holder', 'c-stranger', 'g-backer'].map(h => w.person(h, mandate));
  const D = await w.issue(A, B, 30_000_000);
  await w.issue(G, B, 5_000_000);
  const g = await w.portable(G, A, B, D, 20_000_000);
  const offer = (await w.propose(B, C, 10_000_000, {extra: {payment_issuer: {id: A.id, pubkey: A.pubkey}}})).dealId;
  return {A, B, C, G, D, g, offer};
}
const keyOf = p => (typeof p === 'string' ? p : p.pubkey);
const box = (owner, amount, extra = {}) => ({box_id: hex(32), owner_pubkey: keyOf(owner), collateral_amount: amount, last_updated_height: 650000,
  refund_initiation_height: null, reserve_token_id: null, ...extra});
// The summary of `owner` with live reserve boxes `boxes` and `debt` owed on that key's notes.
const locked = (owner, boxes, debt, ratio) => ({status: 'locked', has_live_reserve: true, owner_pubkey: keyOf(owner),
  collateral_nanoerg: boxes.reduce((a, b) => a + b.collateral_amount, 0), total_debt_nanoerg: debt, collateralization_ratio: ratio, refund_pending: false,
  boxes: boxes.map(b => ({box_id: b.box_id, collateral_nanoerg: b.collateral_amount, last_updated_height: 650000, refund_initiation_height: null,
    node_box_url: `${NODE}/blockchain/box/byId/${b.box_id}`})),
  reserves_url: 'https://valun.tech/pilot/v1/reserves', source: 'server_read_of_tracker_reserves', verification_note: NOTE});

test('(a) a live reserve behind the issuer and a portable backer shows on every surface an agent reads, from one read of each', async () => {
  const w = makeWorld(), {A, B, C, G, D, g, offer} = await scenario(w);
  const bound = await w.guarantee(G, A, B, 1_000_000, {protocol: GUARANTEE_PROTOCOL, covers: COVERS});     // creditor-bound
  const boxA = box(A, 50_000_000), boxG = box(G, 25_000_000);
  w.stub.reserves = [boxA, boxG, box('02' + 'ee'.repeat(32), 9_000_000_000)];                            // and someone else's
  w.onChain();
  const issuer = locked(A, [boxA], 30_000_000, 1.6666), backer = locked(G, [boxG], 5_000_000, 5);
  // The same debt and ratio as GET /reserves gives the boxes.
  const rows = (await w.get('/reserves')).reserves;
  for (const [b, s] of [[boxA, issuer], [boxG, backer]]) {
    const row = rows.find(r => r.box_id === b.box_id);
    assert.deepEqual([row.total_debt_nanoerg, row.collateralization_ratio], [s.total_debt_nanoerg, s.collateralization_ratio]);
  }

  // 1. valun_deal on the offer: payment_issuer, for both parties; one read of each, also when the payee's coverage rule
  // reads the reserves itself.
  for (const [who, coverage] of [[C, 0], [B, 0], [C, 50]]) {
    C.mandate.min_payer_coverage_pct = coverage;
    const v = await w.get(`/deals/${offer}`, who);
    assert.deepEqual(w.reads, {reserves: 1, notes: 1}, `${who.handle}, coverage ${coverage}`);
    assert.equal(v.movability.why_not, null);
    const pi = v.payment_issuer;
    assert.deepEqual(pi.ergo_reserve, issuer);
    assert.deepEqual(pi.portable_backing_reserves, [{guarantee_id: g.id, origin_deal_id: D, backer: {id: G.id, handle: 'g-backer', pubkey: G.pubkey},
      remaining_cap: 20_000_000, backer_ergo_reserve: backer}]);
    assert.equal(pi.portable_backing_reserves_note, `A portable guarantee locks no tERG itself: a call is paid with the backer's own note, which only a reserve of the key that signs it can pay; ${CAVEAT}.`);
    assert.deepEqual(pi.note_receipt.receipts.map(r => r.origin_deal_id), [D]);
  }
  delete C.mandate.min_payer_coverage_pct;
  // The note receipt (#231) is untouched.
  const receipt = await w.get(`/deals/${D}/receipt?holder=${B.id}`, C);
  assert.doesNotMatch(JSON.stringify(receipt), ADDED);
  assert.equal(receipt.backing.type, 'portable_guarantee_v2');

  // 2. valun_deal on the origin deal by a non-party: labels, each portable guarantee and the summary.
  const n = await w.get(`/deals/${D}`, C);
  assert.deepEqual(w.reads, {reserves: 1, notes: 1});
  assert.equal(n.visibility, 'non_party_summary');
  assert.deepEqual(n.issuer_ergo_reserve, issuer);
  assert.deepEqual(n.labels, {ergo_reserve: issuer});
  assert.deepEqual(n.portable_guarantees, [{guarantee_id: g.id, backer: {id: G.id, handle: 'g-backer'}, cap: 20_000_000, state: 'active',
    remaining_cap: 20_000_000, backer_ergo_reserve: backer}]);
  assert.ok(n.summary.endsWith(` ${LEAD}: issuer a-issuer: locked 50000000 nanoERG in box ${boxA.box_id} (ratio 1.6666); `
    + `backer g-backer of guarantee ${g.id}: locked 25000000 nanoERG in box ${boxG.box_id} (ratio 5); a guarantee locks no tERG itself; ${CAVEAT}.`), n.summary);

  // 3. valun_guarantees: what_this_means, for a stranger, the parties and the backer; one read of each.
  const words = `${LEAD}: backer g-backer: locked 25000000 nanoERG in box ${boxG.box_id} (ratio 5); `
    + `issuer a-issuer: locked 50000000 nanoERG in box ${boxA.box_id} (ratio 1.6666); this guarantee locks no tERG itself (a call is paid with the backer's own note); ${CAVEAT}.`;
  for (const [who, role] of [[C, null], [B, 'creditor'], [G, 'backer'], [A, 'issuer']]) {
    const v = await w.get(`/guarantees/${g.id}`, who);
    assert.deepEqual(w.reads, {reserves: 1, notes: 1}, who.handle);
    assert.equal(v.your_role, role);
    assert.deepEqual([v.backer_ergo_reserve, v.issuer_ergo_reserve], [backer, issuer]);
    assert.ok(v.what_this_means.endsWith(` ${words}`), v.what_this_means);
  }
  const creditorBound = await w.get(`/guarantees/${bound.id}`, C);
  assert.equal(creditorBound.visibility, 'non_party_summary');
  assert.match(creditorBound.what_this_means, /^This guarantee names another creditor, not you; it does not cover you if you take this note\. Ergo testnet reserves \(/);
  const list = await w.get('/guarantees', B);
  assert.deepEqual(w.reads, {reserves: 1, notes: 1}, 'one read for every guarantee listed');
  assert.deepEqual(list.map(x => [x.guarantee_id, x.backer_ergo_reserve, x.issuer_ergo_reserve]), [[bound.id, backer, issuer], [g.id, backer, issuer]]);

  // 4. valun_check_payer and the budget card. Reserves are public on chain, so a payer whose card is not published has
  // them too (the payee's own check).
  A.mandate.public_card = true;
  assert.deepEqual((await w.get(`/participants/${A.id}/card`)).ergo_reserve, issuer);
  assert.deepEqual((await w.get(`/participants/${A.id}/check?amount=1000000&payee=c-stranger`)).payer_ergo_reserve, issuer);
  const own = await w.get(`/participants/${G.id}/check?amount=1000000&payee=${C.id}`, C);
  assert.equal(own.payer_side, null);
  assert.deepEqual(own.payer_ergo_reserve, backer);

  // An offer that has ended carries nothing.
  const terms = w.pilot.deal(offer).versions[0].terms_hash;
  await w.pilot.decline(C, offer, {terms_hash: terms, signature: w.signStmt(C, core.statements.decline(terms, ''))});
  assert.doesNotMatch(JSON.stringify(await w.get(`/deals/${offer}`, C)), ADDED);
});

test('(b) a reserve whose refund was started backs nothing; a live box beside it counts alone', async () => {
  const w = makeWorld(), {A, C, D, offer} = await scenario(w);
  const pending = box(A, 50_000_000, {refund_initiation_height: 651000});
  w.stub.reserves = [pending];
  w.onChain();
  const r = (await w.get(`/deals/${offer}`, C)).payment_issuer.ergo_reserve;
  assert.deepEqual([r.status, r.has_live_reserve, r.collateral_nanoerg, r.total_debt_nanoerg, r.collateralization_ratio, r.refund_pending],
    ['refund_pending', false, 0, 30_000_000, null, true]);
  assert.deepEqual(r.boxes.map(b => [b.box_id, b.collateral_nanoerg, b.refund_initiation_height]), [[pending.box_id, 50_000_000, 651000]]);
  assert.match((await w.get(`/deals/${D}`, C)).summary, /: issuer a-issuer: no live tERG reserve locked \(a refund is pending, after which its owner may take it all\);/);

  const live = box(A, 1_000_000);
  w.stub.reserves = [pending, live];
  const two = (await w.get(`/deals/${offer}`, C)).payment_issuer.ergo_reserve;
  assert.deepEqual([two.status, two.collateral_nanoerg, two.collateralization_ratio, two.refund_pending], ['locked', 1_000_000, 0.0333, true]);
  assert.deepEqual(two.boxes.map(b => b.box_id), [live.box_id, pending.box_id]);
  assert.ok((await w.get(`/deals/${D}`, C)).summary.includes(`locked 1000000 nanoERG in box ${live.box_id} (ratio 0.0333), with another box of it being refunded;`));
});

test('(c) a token reserve backs nothing in nanoERG, nor does a box with no whole amount in it', async () => {
  const w = makeWorld(), {A, G, C, D, g, offer} = await scenario(w);
  const token = box(A, 999_000_000, {reserve_token_id: 'cd'.repeat(32)});
  w.stub.reserves = [token, box(G, 0), box(G, 1.5), box(G, -3)];
  w.onChain();
  const pi = (await w.get(`/deals/${offer}`, C)).payment_issuer;
  for (const r of [pi.ergo_reserve, pi.portable_backing_reserves[0].backer_ergo_reserve]) {
    assert.deepEqual([r.status, r.has_live_reserve, r.collateral_nanoerg, r.collateralization_ratio, r.refund_pending, r.boxes], ['none', false, 0, null, false, []]);
  }
  assert.match((await w.get(`/guarantees/${g.id}`, C)).what_this_means, /: backer g-backer: no live tERG reserve locked; issuer a-issuer: no live tERG reserve locked;/);

  const erg = box(A, 30_000_000);
  w.stub.reserves = [token, erg];
  assert.deepEqual((await w.get(`/deals/${D}`, C)).issuer_ergo_reserve, locked(A, [erg], 30_000_000, 1));
});

test('(d) a reserve backs only the notes its own key signed: rotated and revoked keys, and an unreadable tracker says unknown', async () => {
  const w = makeWorld(), {A, B, C, G, D, g, offer} = await scenario(w);
  const oldA = A.pubkey, oldG = G.pubkey;
  w.rotate(A);
  w.rotate(G);
  await w.issue(A, B, 7_000_000);                                        // signed with A's new key
  const boxA = box(oldA, 50_000_000), boxG = box(oldG, 25_000_000);
  w.stub.reserves = [boxA, boxG];
  w.onChain();
  A.mandate.public_card = true;

  // The origin note was signed with A's old key: its reserve backs that key's notes only.
  const n = await w.get(`/deals/${D}`, C);
  assert.deepEqual(n.issuer_ergo_reserve, locked(oldA, [boxA], 30_000_000, 1.6666));
  assert.match(n.summary, /issuer a-issuer \(the key that signed this note, no longer its current key\): locked 50000000 nanoERG/);
  const [row] = n.portable_guarantees;
  assert.deepEqual([row.backer_ergo_reserve.owner_pubkey, row.backer_ergo_reserve.status, row.backer_key_rotated], [oldG, 'locked', true]);
  assert.deepEqual([row.backer_current_key_ergo_reserve.owner_pubkey, row.backer_current_key_ergo_reserve.status], [G.pubkey, 'none']);
  // G's honor note would be signed with its new key, which the old key's reserve cannot pay.
  const v = await w.get(`/guarantees/${g.id}`, C);
  assert.deepEqual([v.backer_key_rotated, v.backer_ergo_reserve.owner_pubkey, v.backer_current_key_ergo_reserve.status], [true, oldG, 'none']);
  assert.ok(v.what_this_means.includes(`backer g-backer (its current key, which would sign an honor note): no live tERG reserve locked, and (the key in the guarantee's terms, rotated since): locked 25000000 nanoERG in box ${boxG.box_id} (ratio 5); issuer a-issuer (the key in the guarantee's terms, no longer its current key): locked`), v.what_this_means);
  // The card is of the current key: its notes only, and no reserve under it.
  const card = (await w.get(`/participants/${A.id}/card`)).ergo_reserve;
  assert.deepEqual([card.owner_pubkey, card.status, card.total_debt_nanoerg], [A.pubkey, 'none', 7_000_000]);
  const boxNew = box(A, 14_000_000);
  w.stub.reserves = [boxA, boxG, boxNew];
  assert.deepEqual((await w.get(`/participants/${A.id}/card`)).ergo_reserve, locked(A, [boxNew], 7_000_000, 2));

  // Revoked with no new key: an honor note waits for one.
  G.pubkey = null;
  const r = await w.get(`/guarantees/${g.id}`, C);
  assert.deepEqual([r.backer_key_revoked, 'backer_current_key_ergo_reserve' in r, r.backer_ergo_reserve.status], [true, false, 'locked']);
  assert.match(r.what_this_means, /backer g-backer \(no active key now, so an honor note waits for a new one; the key in the guarantee's terms\): locked/);

  // The tracker's reserves unreadable: unknown, never "none".
  const x = makeWorld(), s = await scenario(x);
  x.stub.reservesDown = true;
  x.onChain();
  s.A.mandate.public_card = true;
  const pi = (await x.get(`/deals/${s.offer}`, s.C)).payment_issuer;
  assert.deepEqual([pi.ergo_reserve, pi.portable_backing_reserves[0].backer_ergo_reserve], [UNAVAILABLE, UNAVAILABLE]);
  const m = await x.get(`/deals/${s.D}`, s.C), y = await x.get(`/guarantees/${s.g.id}`, s.C);
  assert.deepEqual([m.issuer_ergo_reserve, y.backer_ergo_reserve, y.issuer_ergo_reserve], [UNAVAILABLE, UNAVAILABLE, UNAVAILABLE]);
  for (const words of [m.summary, y.what_this_means]) {
    assert.match(words, /unknown \(the tracker's reserves could not be read just now\)/);
    assert.doesNotMatch(words, /no live tERG reserve/);
  }
  assert.deepEqual((await x.get(`/participants/${s.A.id}/card`)).ergo_reserve, UNAVAILABLE);
  // A reserve read that hangs is unknown too, after the view's own deadline, not the tracker client's 30 s.
  x.pilot.reserveReadMs = 50;
  const hung = x.basis.reserves;
  x.basis.reserves = () => new Promise(() => {});
  assert.deepEqual((await x.get(`/deals/${s.offer}`, s.C)).payment_issuer.ergo_reserve, UNAVAILABLE);
  assert.deepEqual((await x.get(`/guarantees/${s.g.id}`, s.C)).backer_ergo_reserve, UNAVAILABLE);
  x.basis.reserves = hung;
  // The tracker's notes unreadable: the reserve, with what it owes unknown.
  x.stub.reservesDown = false;
  x.stub.notesDown = true;
  x.stub.reserves = [box(s.A, 50_000_000)];
  const z = (await x.get(`/deals/${s.offer}`, s.C)).payment_issuer.ergo_reserve;
  assert.deepEqual([z.status, z.collateral_nanoerg, z.total_debt_nanoerg, z.collateralization_ratio], ['locked', 50_000_000, null, null]);
  assert.match((await x.get(`/deals/${s.D}`, s.C)).summary, /\(ratio unknown: the notes could not be read\)/);
});

// A view's shared reserve read (reserveScope) is the view's alone: what it hands to listeners and timers (a sweep that
// notifies the sandbox's poke, say) reads the reserves afresh, never the view's list however long ago it was read.
test('(a) work a view hands to a listener does not keep the view\'s reserve read', async () => {
  const w = makeWorld();
  w.onChain();
  const later = new Promise(resolve => w.pilot.changeListeners.add(() => setTimeout(() => resolve(w.pilot.reserveScope.getStore()), 0)));
  await w.pilot.reserveScope.run({list: Promise.resolve([])}, async () => w.pilot.notifyChange({event: 'probe'}));
  assert.equal(await later, undefined);
});

// ---------- (e) the released client ----------
const openDir = [process.env.VALUN_OPEN_DIR, path.join(root, '..'), path.join(root, '..', 'valun-open'), path.join(os.homedir(), 'valun-open')]
  .filter(Boolean).find(d => fs.existsSync(path.join(d, 'js', 'src', 'basis.js')) && fs.existsSync(path.join(d, 'python', 'src', 'valun', 'agent.py')));
const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const noClient = !openDir ? 'no valun-open checkout (set VALUN_OPEN_DIR)' : spawnSync(python, ['-c', '1']).status !== 0 ? `no ${python}` : false;

// test/fixtures/stock-client-reserve-views.py: the client's agent tools, isolated (-I), writing no bytecode into the
// checkout (-B), reaching loopback only.
function runStockClient(config) {
  return new Promise((resolve, reject) => {
    const p = spawn(python, ['-I', '-B', path.join(root, 'test', 'fixtures', 'stock-client-reserve-views.py')],
      {env: {...process.env, VALUN_HOME: tmp(), VALUN_SERVER: config.server, NO_PROXY: '127.0.0.1,localhost'}, stdio: ['pipe', 'pipe', 'pipe']});
    let out = '', err = '';
    p.stdout.on('data', d => { out += d; });
    p.stderr.on('data', d => { err += d; });
    const timer = setTimeout(() => p.kill(), 90_000);
    p.on('error', reject);
    p.on('close', code => {
      clearTimeout(timer);
      try { assert.equal(code, 0, err); resolve(JSON.parse(out)); } catch (e) { reject(e); }
    });
    p.stdin.end(JSON.stringify(config));
  });
}

test('(e) the released valun client passes the reserves to its agent, and its own checks still pass', {skip: noClient}, async t => {
  const vb = await import(pathToFileURL(path.join(openDir, 'js', 'src', 'basis.js')).href);
  const w = makeWorld({keys: realCrypto(vb), start: Date.now() - 600_000});
  const {A, B, C, G, D, g, offer} = await scenario(w, {mandate: {receipt_disclosure: 'public'}});
  const boxA = box(A, 50_000_000), boxG = box(G, 25_000_000);
  w.stub.reserves = [boxA, boxG];
  A.mandate.public_card = true;
  w.setNow(Date.now());
  w.onChain();
  const out = await runStockClient({src: path.join(openDir, 'python', 'src'), server: await w.listen(), network: core.NETWORK,
    participant_id: C.id, agent_token: C.tokens.agent, secret: Buffer.from(C.secret).toString('hex'),
    calls: [['valun_deal', {deal_id: offer}], ['valun_deal', {deal_id: D}], ['valun_guarantees', {guarantee_id: g.id}],
      ['valun_check_payer', {payer: 'a-issuer', amount: 1_000_000}], ['valun_check_payer', {payer: 'b-holder', amount: 10_000_000, deal_id: offer}]]});
  t.diagnostic(`valun ${out.version} from ${openDir}`);
  for (const r of out.results) assert.equal(r.raised, undefined, JSON.stringify(r));
  const [offered, origin, guarantee, checkIssuer, checkPayer] = out.results;
  const issuer = locked(A, [boxA], 30_000_000, 1.6666), backer = locked(G, [boxG], 5_000_000, 5);

  assert.deepEqual(offered.payment_issuer.ergo_reserve, issuer);
  assert.deepEqual(offered.payment_issuer.portable_backing_reserves.map(x => x.backer_ergo_reserve), [backer]);
  assert.deepEqual(offered.checked_by_your_client, {terms_hash_recomputed: w.pilot.deal(offer).versions[0].terms_hash, proposer_signature_valid: true});
  // #231: the client verifies the receipt offline as before, and says nothing of unverified reserve evidence.
  assert.deepEqual(offered.receipt_verification.receipts.map(r => [r.origin_deal_id, r.status, r.matches_this_offer, r.problems, r.unavailable]),
    [[D, 'verified', true, [], []]]);
  assert.ok(!offered.receipt_verification.limitations.some(x => /funded/.test(x)), JSON.stringify(offered.receipt_verification.limitations));

  assert.equal(origin.visibility, 'non_party_summary');
  assert.ok(origin.summary.includes(`issuer a-issuer: locked 50000000 nanoERG in box ${boxA.box_id} (ratio 1.6666)`), origin.summary);
  assert.deepEqual(origin.labels, {ergo_reserve: issuer});
  assert.deepEqual(origin.portable_guarantees.map(x => [x.guarantee_id, x.backer_ergo_reserve]), [[g.id, backer]]);

  assert.ok(guarantee.what_this_means.includes(`${LEAD}: backer g-backer: locked 25000000 nanoERG in box ${boxG.box_id} (ratio 5)`), guarantee.what_this_means);
  assert.deepEqual(guarantee.checked_by_your_client, {terms_hash_recomputed: g.terms_hash, backer_signature_valid: true, creditor_acceptance_signature_valid: true});

  assert.deepEqual(checkIssuer.payer_ergo_reserve, issuer);
  assert.match(checkIssuer.summary, /^(Accept|Ask|Decline|Unknown)/);
  assert.equal(checkPayer.deal_id, offer);
  assert.deepEqual([checkPayer.payer_ergo_reserve.status, checkPayer.payer_ergo_reserve.owner_pubkey], ['none', B.pubkey]);
});

// ---------- (f) unchanged elsewhere ----------
test('(f) circulation off, the chain off or a tracker without reserves: the views carry nothing new and read no reserves', async () => {
  // Circulating credit off (no guarantee and no payment issuer exist): the card and the check.
  const off = makeWorld({circulation: 'off'});
  const [A, B, C] = ['f-issuer', 'f-holder', 'f-payee'].map(h => off.person(h));
  const D = await off.issue(A, B, 3_000_000);
  A.mandate.public_card = true;
  off.stub.reserves = [box(A, 50_000_000)];
  off.onChain();
  for (const [route, who] of [[`/participants/${A.id}/card`], [`/participants/${A.id}/check?amount=1000000&payee=${C.id}`], [`/participants/${A.id}/check?amount=1000000&payee=${C.id}`, C]]) {
    assert.doesNotMatch(JSON.stringify(await off.get(route, who)), ADDED, route);
    assert.equal(off.reads.reserves, 0, route);
  }
  // A party's view of an issued note says what it said: the reserve words of labels.summary come with circulation on.
  assert.doesNotMatch(JSON.stringify(await off.get(`/deals/${D}`, B)), ADDED);

  for (const [what, prepare] of [['the chain off', w => { w.pilot.chain = {name: 'ergo-testnet', on_chain: false}; }],
    ['a tracker client without reserves', w => { w.onChain(); delete w.basis.reserves; }]]) {
    const w = makeWorld(), s = await scenario(w);
    w.stub.reserves = [box(s.A, 50_000_000), box(s.G, 25_000_000)];
    prepare(w);
    s.A.mandate.public_card = true;
    for (const [route, who] of [[`/deals/${s.offer}`, s.C], [`/deals/${s.D}`, s.C], [`/guarantees/${s.g.id}`, s.C], [`/guarantees/${s.g.id}`, s.B], ['/guarantees', s.B],
      [`/participants/${s.A.id}/card`], [`/participants/${s.A.id}/check?amount=1000000&payee=${s.C.id}`, s.C]]) {
      const body = await w.get(route, who);
      assert.doesNotMatch(JSON.stringify(body), ADDED, `${what}: ${route}`);
      assert.equal(w.reads.reserves, 0, `${what}: ${route}`);
      if (route === `/deals/${s.D}`) assert.equal('labels' in body, false, what);
    }
  }
});

test('(f) the pilot network has no reserves to show, whatever a server says of a chain', () => {
  const script = `
    import assert from 'node:assert/strict';
    const view = await import(${JSON.stringify(pathToFileURL(path.join(root, 'lib', 'pilot', 'reserves-view.mjs')).href)});
    const pilot = {chain: {on_chain: true}, circulating: true, basis: {reserves: async () => { throw new Error('read'); }}, ledger: async () => { throw new Error('read'); }};
    assert.equal(view.reservesShown(pilot), false);
    assert.equal(await view.readReserveList(pilot), undefined);
    assert.equal(await view.reserveRead(pilot), null);
    assert.equal(await view.keyReserveNow(pilot, '02' + 'a'.repeat(64)), null);
  `;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], {env: {...process.env, PILOT_NETWORK: 'valun-pilot-1'}, encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr);
});
