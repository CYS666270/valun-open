// valun-guarantee/3 native funded surety, Phase 1 (fix inbox #92, #105; lib/pilot/surety.mjs), on the testnet network
// (its own process), over a stub tracker and a stub Ergo node (pilot.chain.fetchFn) whose boxes the tests set; no
// tracker binary.
//   (1) promise_only and shared_reserve offered, accepted and read: signed terms, GET /info, the observation;
//   (2) dedicated_box and malformed, tampered or mismatched terms are refused, and nothing is made;
//   (3) a box that is spent, refunding, unconfirmed or unreadable is refused at the offer, the owner's approval and the
//       acceptance;
//   (4) an accepted guarantee keeps its promise while its observation degrades (spent, successor box, refund, mempool,
//       node outage, lag or a moving tip, rotated key), never with an amount for anyone or anything locked;
//   (5) a cap of 60 split 40 + 20 by FIFO between two holders, concurrent calls: conserved, no reserve amount for either;
//   (6) #266: non-parties and the public record learn no fee payer, deal or creditor;
//   (7) the surety fee: rounding, and 'verified' only for a completed deal paying exactly it, once;
//   (8) receipts with backing portable_guarantee_v3: whole-proof disclosure and the unsigned observation; an offeree's
//       proof as GET /guarantees/{id} shows it, with no observation (M-115, #266);
//   (9) offline verification by the clients, and refusal by older ones (run with a valun-open checkout: VALUN_OPEN_DIR).
// Run: node --test test/surety-guarantee-v3.unit.test.mjs
process.env.PILOT_NETWORK = 'valun-testnet-1';
process.env.VALUN_PUBLIC_ORIGIN = 'https://valun.tech';
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const core = await import('../lib/pilot/core.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const G = await import('../lib/pilot/guarantees.mjs');
const S = await import('../lib/pilot/surety.mjs');
const {Sandbox} = await import('../lib/pilot/sandbox.mjs');
const {noteReceipt} = await import('../lib/pilot/receipts.mjs');
const {assertPortableConservation, totalUnclaimedCovered} = await import('../lib/pilot/lots.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [];
after(() => {
  for (const s of servers) s.close();
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});
const tmp = () => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-surety-')); dirs.push(d); return d; };
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const textHex = s => Buffer.from(String(s), 'utf8').toString('hex');
const DAY = 864e5, PIN = 'cd'.repeat(32), NFT = '0'.repeat(64), NODE = 'http://ergo-node.test:9052', V3 = 'valun-guarantee/3';
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', commit: 'x', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to',
    'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'}, setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}},
  onchain_edges: 0, novations_disabled_reason: null,
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720, observation_max_age_ms: 7200000}};

// A synthetic reserve contract: a testnet pay-to-script address (prefix 0x13) of an arbitrary tree.
const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const base58 = bytes => {
  let n = BigInt('0x' + Buffer.from(bytes).toString('hex')), s = '';
  while (n > 0n) { s = B58[Number(n % 58n)] + s; n /= 58n; }
  return s;
};
const TREE = '1bf905' + 'ab12'.repeat(40);
const CONTRACT = base58(Buffer.concat([Buffer.from([0x13]), Buffer.from(TREE, 'hex'), Buffer.alloc(4, 7)]));
const CONTRACT_HASH = sha(Buffer.from(TREE, 'hex'));

// A stub Ergo node: boxes by id as {box, inclusion (null: in the mempool only), spentTx}; down: it does not answer;
// headersAhead: it lags; moves: a block arrives during that many box reads.
const answer = (body, status = 200) => ({ok: status === 200, status, json: async () => structuredClone(body)});
function stubNode() {
  const n = {height: 674_000, header: hex(32), boxes: new Map(), down: false, headersAhead: 0, moves: 0, noIndex: false, reads: 0};
  n.fetch = async url => {
    n.reads += 1;
    if (n.down) throw new TypeError('fetch failed');
    const route = new URL(url).pathname;
    if (route === '/info') return answer({fullHeight: n.height, headersHeight: n.height + n.headersAhead, maxPeerHeight: n.height, bestFullHeaderId: n.header});
    const m = /^\/(utxo\/byId|blockchain\/box\/byId|utxo\/withPool\/byId)\/([0-9a-f]{64})$/.exec(route);
    if (!m) return answer({error: 404}, 404);
    if (n.moves > 0) { n.moves -= 1; n.height += 1; n.header = hex(32); }
    const b = n.boxes.get(m[2]), confirmed = !!b && b.inclusion !== null;
    const found = m[1] === 'utxo/byId' ? confirmed && !b.spentTx : m[1] === 'utxo/withPool/byId' ? !!b && !b.spentTx : confirmed && !n.noIndex;
    if (!found) return answer({error: 404, reason: 'not-found'}, 404);
    return answer(m[1] === 'blockchain/box/byId' ? {...b.box, inclusionHeight: b.inclusion, spentTransactionId: b.spentTx} : b.box);
  };
  return n;
}

// Key-bound HMAC "signatures"; with a valun-open checkout's basis.js, real Basis keys and signatures.
const mockSig = (pubkey, msgHex) => { const mac = crypto.createHmac('sha256', pubkey).update(String(msgHex)).digest('hex'); return '02' + mac + mac; };
const MOCK = {
  keypair: () => ({pubkey: '02' + hex(32)}),
  sign: (p, msgHex) => mockSig(p.pubkey, msgHex),
  verify: (pubkey, msgHex, signature) => signature === mockSig(pubkey, msgHex),
  noteHex: (i, r, total, timestamp) => textHex(`NOTE:${i}>${r}:${total}@${timestamp}`),
  priorAckHex: (i, r, x, p, T) => textHex(`PA:${i}>${r}:${x}@${p}->${T}`),
};
const realCrypto = vb => ({
  keypair: () => { const secret = vb.generateSecret(); return {secret, pubkey: Buffer.from(vb.publicKey(secret)).toString('hex')}; },
  sign: (p, msgHex) => Buffer.from(vb.sign(Buffer.from(msgHex, 'hex'), p.secret)).toString('hex'),
  verify: (pubkey, msgHex, signature) => vb.verifyHex(signature, Buffer.from(msgHex, 'hex'), pubkey),
  noteHex: (i, r, total, timestamp) => Buffer.from(vb.noteMessage(i, r, total, timestamp, NFT, 'erg')).toString('hex'),
  priorAckHex: (i, r, x, p, T) => Buffer.from(vb.priorAckMessage(i, r, x, p, T, NFT, 'erg')).toString('hex'),
});

function makeWorld({keys = MOCK, start = Date.parse('2026-11-29T12:00:05.600Z')} = {}) {
  let t = start;
  const edges = new Map(), node = stubNode(), stub = {reserves: [], reservesDown: false};
  const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: 'erg', ...n}; };
  const mkNote = (total, timestamp, signature) => ({amount_collected: String(total), amount_redeemed: '0', timestamp, signature, confirmation: {status: 'confirmed'}});
  const basis = {
    nft: NFT, denomination: 'erg',
    capabilities: async () => CAPS, refresh: async () => CAPS,
    verify: async (pubkey, msgHex, signature) => keys.verify(pubkey, msgHex, signature),
    noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: keys.noteHex(issuer, recipient, total, timestamp)}),
    priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: keys.priorAckHex(issuer, recipient, priorTotal, priorTimestamp, timestamp)}),
    proof: async () => null,
    trackerState: async () => ({confirmed_box_id: 'ab'.repeat(32), confirmed_digest: '00'.repeat(33), local_digest: '00'.repeat(33)}),
    note: async (i, r) => { const n = edges.get(`${i}>${r}`); return n ? tracked(`${i}>${r}`, n) : null; },
    allNotes: async () => [...edges].map(([k, n]) => tracked(k, n)),
    api: async (method, route, body) => {
      if (method !== 'POST' || route !== '/notes') return {status: 404, json: {code: 'not_found'}};
      edges.set(`${body.issuer_pubkey}>${body.recipient_pubkey}`, mkNote(body.amount, body.timestamp, body.signature));
      return {status: 200, json: {success: true}};
    },
    transfer: async body => {
      edges.set(`${body.issuer_pubkey}>${body.from_recipient_pubkey}`, mkNote(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature));
      edges.set(`${body.issuer_pubkey}>${body.to_recipient_pubkey}`, mkNote(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature));
      return {status: 200, success: true, code: null, error: null, data: null};
    },
    reserves: async () => { if (stub.reservesDown) throw new Error('tracker down'); return structuredClone(stub.reserves); },
  };
  const pilot = new core.Pilot({store: new core.PilotStore(tmp()), basis, now: () => t, log: () => {},
    circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN]});
  // The chain, on: the node is the stub's. `offChain` for the transfers, whose anchor freshness this stub does not serve.
  pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, reserve_contract: CONTRACT, node: `${NODE}/`, fetchFn: node.fetch,
    explorer: 'https://testnet.ergoplatform.com'};
  const offChain = async fn => { pilot.chain.on_chain = false; try { return await fn(); } finally { pilot.chain.on_chain = true; } };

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
  const propose = async (payer, payee, amount, more = {}) => {
    t += 5000;
    const terms = {protocol: core.PROTOCOL, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg', deal_id: 'vd_' + hex(8), version: 1,
      prior_terms_hash: null, nonce: hex(16), proposer: payer.id, payer: {id: payer.id, pubkey: payer.pubkey}, payee: {id: payee.id, pubkey: payee.pubkey},
      service: {title: 'work', description: 'synthetic job', deliverable: 'plain text'}, price: {amount, unit: 'nanoERG'},
      consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(t + DAY), deliver_by: iso(t + 2 * DAY), ...more};
    const h = core.termsHash(terms);
    await pilot.propose(payer, {terms, terms_hash: h, signature: signStmt(payer, core.statements.propose(h))});
    return {dealId: terms.deal_id, termsHash: h};
  };
  const accept = (who, d) => pilot.accept(who, d.dealId, {terms_hash: d.termsHash, signature: signStmt(who, core.statements.accept(d.termsHash))});
  const deliver = async (payee, d) => {
    const content = `the work for ${d.dealId}`;
    d.deliverableSha = sha(content);
    await pilot.deliver(payee, d.dealId, {terms_hash: d.termsHash, title: 'done', content, sha256: d.deliverableSha, signature: signStmt(payee, core.statements.deliver(d.termsHash, d.deliverableSha))});
  };
  // payer pays payee `amount` with its own note (an origin lot); the deal id.
  const issue = (payer, payee, amount) => offChain(async () => {
    const d = await propose(payer, payee, amount);
    await accept(payee, d);
    await deliver(payee, d);
    t += 5000;
    const tpl = await pilot.noteTemplate(payer, d.dealId, {bound: true});
    await pilot.complete(payer, d.dealId, {terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha, signature: signStmt(payer, core.statements.complete(d.termsHash, d.deliverableSha)),
      credit_note: {total: tpl.total, timestamp: tpl.timestamp, signature: keys.sign(payer, tpl.message_hex), prior_total: tpl.prior_total,
        prior_timestamp: tpl.prior_timestamp, prior_signature: keys.sign(payer, tpl.prior_message_hex)}});
    return d.dealId;
  });
  // holder pays payee `amount` with issuer's note, all the way.
  const passOn = (issuer, holder, payee, amount) => offChain(async () => {
    const d = await propose(holder, payee, amount);
    await accept(payee, d);
    await deliver(payee, d);
    t += 5000;
    const tpl = await pilot.transferTemplate(holder, d.dealId, issuer.id), fe = tpl.from_edge.edge, te = tpl.to_edge.edge;
    const signed = (who, ks) => Object.fromEntries(ks.map(k => [k, keys.sign(who, tpl.messages[k])]));
    const res = await pilot.payByTransfer(holder, d.dealId, {issuer_id: issuer.id, terms_hash: d.termsHash, deliverable_sha256: d.deliverableSha,
      timestamp: tpl.timestamp, from_prior_total: tpl.from_edge.before.total, from_prior_timestamp: tpl.from_edge.prior_timestamp,
      to_prior_total: tpl.to_edge.before?.total ?? 0, to_prior_timestamp: tpl.to_edge.prior_timestamp, quote_digest: tpl.quote_digest,
      completion_signature: signStmt(holder, core.statements.complete(d.termsHash, d.deliverableSha)),
      pay_signature: signStmt(holder, core.circulationStatements.pay(d.dealId, tpl.quote_digest)),
      signatures: signed(holder, [`${fe}:prior`, `${fe}:new`, `${te}:new`])});
    await pilot.submitConsent(issuer, res.transfer.id, {signatures: signed(issuer, [`${fe}:new`, `${te}:new`])});
    await pilot.submitConsent(payee, res.transfer.id, {signatures: signed(payee, [`${te}:prior`, `${te}:new`])});
    assert.equal(pilot.transfer(res.transfer.id).state, 'applied');
  });

  // A reserve box of `owner` on the stub node, listed by the tracker unless listed: false.
  const reserveBox = (owner, value = 50_000_000, {tree = TREE, nft = NFT, r7 = '0500', assets, inclusion = node.height - 3, spentTx = null, mempool = false, listed = true} = {}) => {
    const boxId = hex(32);
    const box = {boxId, value, ergoTree: tree, assets: assets ?? [{tokenId: hex(32), amount: 1}], creationHeight: node.height - 4, transactionId: hex(32), index: 0,
      additionalRegisters: {R4: '07' + owner.pubkey, R5: '64' + '00'.repeat(33) + '032000', R6: '0e20' + nft, ...(r7 === null ? {} : {R7: r7})}};
    node.boxes.set(boxId, {box, inclusion: mempool ? null : inclusion, spentTx});
    if (listed) stub.reserves.push({box_id: boxId, owner_pubkey: owner.pubkey, collateral_amount: value, last_updated_height: inclusion, refund_initiation_height: null, reserve_token_id: null});
    return boxId;
  };
  const ref = (boxId, value = 50_000_000, more = {}) => ({chain: 'ergo-testnet', box_id: boxId, contract_hash: CONTRACT_HASH,
    verified_amount: value, verified_height: node.height, encumbrance_mode: 'shared', ...more});
  const shared = (boxId, value) => ({backing_level: 'shared_reserve', collateral_ref: ref(boxId, value)});
  const bps = (value, payer, paid_deal_id = null) => ({bps_or_flat: {type: 'bps', value}, payer: payer.id, paid_deal_id});
  const terms = (backer, issuer, creditor, cap, more = {}) => ({protocol: V3, network: core.NETWORK, tracker_nft_id: NFT, denomination: 'erg',
    guarantee_id: 'vg_' + hex(8), nonce: hex(16), backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey},
    creditor: {id: creditor.id, pubkey: creditor.pubkey}, cap: {amount: cap, unit: 'nanoERG'}, covers: G.COVERS, scope: 'creditor',
    due_at: iso(t - 60_000), expires_at: iso(t + 5 * DAY), honor_within_hours: 24, offer_expires_at: iso(t + DAY), note: '',
    backing_level: 'promise_only', collateral_ref: null, surety_fee: bps(0, issuer), ...more});
  const portableOf = dealId => ({scope: 'current_holder_of_deal', origin_deal_id: dealId, covers: G.COVERS_PORTABLE_DEAL, allocation: 'fifo'});
  const offer = async (backer, tm) => {
    const h = core.termsHash(tm);
    const view = await pilot.guarantees.offer(backer, {terms: tm, terms_hash: h, signature: signStmt(backer, core.guaranteeStatements.offer(h))});
    return {view, g: pilot.s.guarantees[tm.guarantee_id]};
  };
  const acceptG = (creditor, g) => pilot.guarantees.accept(creditor, g.id, {terms_hash: g.terms_hash, signature: signStmt(creditor, core.guaranteeStatements.accept(g.terms_hash))});
  const guarantee = async (backer, issuer, creditor, cap, more) => {
    const {g} = await offer(backer, terms(backer, issuer, creditor, cap, more));
    await acceptG(creditor, g);
    return g;
  };
  const call = (holder, g, amount) => {
    const callId = 'vgc_' + hex(8);
    return pilot.guarantees.call(holder, g.id, {call_id: callId, amount, terms_hash: g.terms_hash, signature: signStmt(holder, core.guaranteeStatements.call(g.terms_hash, callId, amount))});
  };
  const rotate = p => { p.past_pubkeys = [...p.past_pubkeys, {pubkey: p.pubkey}]; p.pubkey = keys.keypair().pubkey; pilot.save(); };

  let base = null;
  const listen = async () => {
    if (base) return base;
    const routes = createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 100000, publicCacheMs: 0}});
    const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes: routes}));
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    return (base = `http://127.0.0.1:${server.address().port}`);
  };
  const get = async (route, who = null) => {
    const r = await fetch(`${await listen()}/pilot/v1${route}`, {headers: who ? {authorization: `Bearer ${who.tokens.agent}`} : {}});
    const body = await r.json();
    assert.equal(r.status, 200, `${route}: ${JSON.stringify(body)}`);
    return body;
  };
  const page = async route => (await fetch(`${await listen()}${route}`)).text();

  return {pilot, node, stub, person, propose, accept, issue, passOn, reserveBox, ref, shared, bps, terms, portableOf, offer, acceptG, guarantee, call,
    rotate, signStmt, get, page, listen, receipt: (dealId, holder, viewer = holder) => noteReceipt(pilot, {dealId, holderId: holder.id, viewer}),
    advance: ms => { t += ms; }, get t() { return t; }};
}

const people = (w, ...names) => names.map(n => w.person(n));
// Every observation in `x`: a shared reserve never shows an amount available to anyone, or anything locked.
function noAmounts(x, where = 'response') {
  if (!x || typeof x !== 'object') return;
  for (const [k, v] of Object.entries(x)) {
    if (k === 'available_amount' || k === 'exclusively_locked') assert.ok(v === null || v === 0, `${where}: ${k} is ${v}`);
    noAmounts(v, `${where}.${k}`);
  }
}
const observed = (o, status, available, locked, reason) => {
  assert.deepEqual([o.status, o.available_amount, o.exclusively_locked, o.reason], [status, available, locked, reason], JSON.stringify(o));
};
const refused = (promise, code, status, more) => assert.rejects(promise, e => {
  assert.equal(e.code, code, e.message);
  assert.equal(e.status, status, e.message);
  more?.(e);
  return true;
});

test('(1) promise_only and shared_reserve: signed, accepted, read with a fresh observation; GET /info advertises /3', async () => {
  const w = makeWorld(), [A, B, B2] = people(w, 'issuer-a', 'creditor-b', 'backer-g');
  const info = (await w.get('/info')).guarantees;
  assert.equal(info.protocol, 'valun-guarantee/1');
  assert.deepEqual(info.supported_protocols, ['valun-guarantee/1', 'valun-guarantee/2', V3]);
  assert.deepEqual(info.supported_backing_levels, ['promise_only', 'shared_reserve']);
  assert.deepEqual(info.collateral, {chain: 'ergo-testnet', contract_hash: CONTRACT_HASH, encumbrance_mode: 'shared'});

  // promise_only names no collateral and reads no box.
  w.node.reads = 0;
  const p = await w.guarantee(B2, A, B, 10_000_000);
  assert.equal(w.node.reads, 0);
  const pv = await w.get(`/guarantees/${p.id}`, B);
  assert.deepEqual([pv.protocol, pv.scope, pv.backing_level, pv.collateral_observation, pv.fee_amount, pv.fee_payment_status],
    [V3, 'creditor', 'promise_only', null, 0, 'unverified']);
  assert.match(pv.what_this_means, /Backing level promise_only: the terms name no collateral\./);

  // shared_reserve: the box is read at the offer, the acceptance and each view.
  const boxId = w.reserveBox(B2, 50_000_000);
  const tm = w.terms(B2, A, B, 30_000_000, {...w.shared(boxId), surety_fee: w.bps(50, A)});
  const {view, g} = await w.offer(B2, tm);
  observed(view.collateral_observation, 'verified', null, 0, 'shared_competing_claims');
  assert.equal(g.terms_hash, core.termsHash(tm), 'the whole terms object is hashed');
  assert.equal(g.terms_hash, sha(core.canonical(tm)));
  w.node.height += 7;                                    // a later tip: the signed height was the offer's
  const accepted = await w.acceptG(B, g);
  observed(accepted.collateral_observation, 'verified', null, 0, 'shared_competing_claims');
  const v = await w.get(`/guarantees/${g.id}`, B);
  assert.deepEqual(v.collateral_observation, {status: 'verified', checked_at: iso(w.t), tip_height: w.node.height, box_id: boxId,
    available_amount: null, exclusively_locked: 0, reason: 'shared_competing_claims'});
  assert.deepEqual([v.backing_level, v.fee_amount, v.state], ['shared_reserve', 150_000, 'active']);
  assert.match(v.what_this_means, new RegExp(`reserve box ${boxId} of the backer's key\\. It is not locked for this guarantee`));
  assert.match(v.what_this_means, /this guarantee locks no tERG itself/, 'the reserve view stays');
  assert.equal((await w.get('/guarantees', B)).find(x => x.guarantee_id === g.id).collateral_observation, undefined, 'a list keeps no observation');
  assert.equal(w.pilot.guarantees.inboxOf(B).active.find(x => x.guarantee_id === g.id).backing_level, 'shared_reserve');
  noAmounts(v);

  // The published reserve contract's hash (docs and skill: the testnet's ErgoTree, sha256 760b84...).
  const toml = path.join(root, 'fly.testnet.toml');
  if (fs.existsSync(toml)) {
    const address = /BASIS_RESERVE_CONTRACT_TESTNET = "([^"]+)"/.exec(fs.readFileSync(toml, 'utf8'))[1];
    assert.equal(S.reserveContract({chain: {reserve_contract: address}}).hash, '760b84d23538708f9997f5598f02bdc7e3b90d4d52f47d5ab3744aa71cdae4f6');
  }
});

test('(2) dedicated_box and malformed, tampered or mismatched terms are refused, and nothing is made', async () => {
  const w = makeWorld(), [A, B, Gk, X] = people(w, 'issuer-a', 'creditor-b', 'backer-g', 'other-x');
  const boxId = w.reserveBox(Gk);
  const offerWith = more => w.offer(Gk, w.terms(Gk, A, B, 30_000_000, {...w.shared(boxId), ...more}));
  const nothing = () => assert.equal(Object.keys(w.pilot.s.guarantees || {}).length, 0);

  await refused(offerWith({backing_level: 'dedicated_box', collateral_ref: w.ref(boxId, 50_000_000, {encumbrance_mode: 'exclusive'})}), 'unsupported_backing_level', 400,
    e => assert.deepEqual(e.extra.supported_backing_levels, ['promise_only', 'shared_reserve']));
  await refused(offerWith({backing_level: 'bonded'}), 'invalid_terms', 400);
  for (const [what, more] of [
    ['collateral under promise_only', {backing_level: 'promise_only'}],
    ['no collateral under shared_reserve', {collateral_ref: null}],
    ['another chain', {collateral_ref: w.ref(boxId, 50_000_000, {chain: 'ergo-mainnet'})}],
    ['another contract', {collateral_ref: w.ref(boxId, 50_000_000, {contract_hash: 'ee'.repeat(32)})}],
    ['an unknown field', {collateral_ref: {...w.ref(boxId), extra: 1}}],
    ['a missing field', {collateral_ref: (({verified_height: _, ...r}) => r)(w.ref(boxId))}],
    ['upper-case box id', {collateral_ref: w.ref(boxId.toUpperCase())}],
    ['a negative amount', {collateral_ref: w.ref(boxId, -1)}],
    ['height 0', {collateral_ref: w.ref(boxId, 50_000_000, {verified_height: 0})}],
    ['exclusive encumbrance', {collateral_ref: w.ref(boxId, 50_000_000, {encumbrance_mode: 'exclusive'})}],
    ['a box nobody has', {collateral_ref: w.ref(hex(32))}],
    ['another amount', {collateral_ref: w.ref(boxId, 49_999_999)}],
  ]) await refused(offerWith(more), 'invalid_collateral', 400).catch(e => { throw new Error(`${what}: ${e.message}`); });
  // The signed height must be the tip of the check: the refusal names it.
  await refused(offerWith({collateral_ref: w.ref(boxId, 50_000_000, {verified_height: w.node.height - 1})}), 'invalid_collateral', 400,
    e => assert.equal(e.extra.tip_height, w.node.height));
  for (const [what, box, reason] of [
    ['owner', w.reserveBox(X), 'owner_mismatch'],
    ['contract', w.reserveBox(Gk, 50_000_000, {tree: 'deadbeef'}), 'not_the_reserve_contract'],
    ['tracker', w.reserveBox(Gk, 50_000_000, {nft: '1'.repeat(64)}), 'tracker_mismatch'],
    ['token reserve', w.reserveBox(Gk, 50_000_000, {assets: [{tokenId: hex(32), amount: 1}, {tokenId: hex(32), amount: 500}]}), 'not_an_erg_reserve'],
    ['bad refund register', w.reserveBox(Gk, 50_000_000, {r7: '0402'}), 'bad_registers'],
  ]) await refused(offerWith(w.shared(box)), 'invalid_collateral', 400, e => assert.equal(e.extra.reason, reason, what));

  for (const fee of [null, {}, {...w.bps(5, A), extra: 1}, w.bps(10001, A), w.bps(-1, A), w.bps(1.5, A),
    {bps_or_flat: {type: 'bps', value: 1, unit: 'nanoERG'}, payer: A.id, paid_deal_id: null},
    {bps_or_flat: {type: 'flat', amount: 1, unit: 'PC'}, payer: A.id, paid_deal_id: null},
    {bps_or_flat: {type: 'flat', amount: -1, unit: 'nanoERG'}, payer: A.id, paid_deal_id: null},
    {bps_or_flat: {type: 'percent', value: 1}, payer: A.id, paid_deal_id: null},
    w.bps(5, {id: 'vp_000000000000'}), w.bps(5, A, 'vd_1'), (({paid_deal_id: _, ...f}) => f)(w.bps(5, A))]) {
    await refused(offerWith({surety_fee: fee}), 'invalid_terms', 400);
  }
  for (const k of ['backing_level', 'collateral_ref', 'surety_fee']) {
    const tm = w.terms(Gk, A, B, 30_000_000, w.shared(boxId));
    delete tm[k];
    await refused(w.offer(Gk, tm), 'invalid_terms', 400);
  }
  // /1 and /2 never take the /3 fields.
  for (const protocol of ['valun-guarantee/1', 'valun-guarantee/2']) {
    const tm = {...w.terms(Gk, A, B, 30_000_000), protocol};
    if (protocol === 'valun-guarantee/1') delete tm.scope;
    await refused(w.offer(Gk, tm), 'invalid_terms', 400);
  }

  // Signed terms cannot be changed: the hash is of the whole object, and the signature is over the hash.
  const good = w.terms(Gk, A, B, 30_000_000, w.shared(boxId)), h = core.termsHash(good);
  const sig = w.signStmt(Gk, core.guaranteeStatements.offer(h));
  const tampered = structuredClone(good);
  tampered.collateral_ref.box_id = w.reserveBox(Gk);
  await refused(w.pilot.guarantees.offer(Gk, {terms: tampered, terms_hash: h, signature: sig}), 'hash_mismatch', 400);
  await refused(w.pilot.guarantees.offer(Gk, {terms: tampered, terms_hash: core.termsHash(tampered), signature: sig}), 'bad_signature', 403);
  nothing();
  assert.equal(Object.values(w.pilot.s.approvals).length, 0);
});

test('(3) spent, refunding, unconfirmed or unreadable collateral: refused at the offer, the owner approval and the acceptance', async () => {
  const w = makeWorld(), [A, B] = people(w, 'issuer-a', 'creditor-b');
  const Gk = w.person('backer-g', {approve_above: 0});
  const offerOn = box => w.offer(Gk, w.terms(Gk, A, B, 30_000_000, w.shared(box)));

  const spent = w.reserveBox(Gk, 50_000_000, {spentTx: hex(32)});
  await refused(offerOn(spent), 'collateral_unavailable', 409, e => assert.equal(e.extra.reason, 'box_spent'));
  await refused(offerOn(w.reserveBox(Gk, 50_000_000, {r7: '0580a80a'})), 'collateral_unavailable', 409, e => assert.equal(e.extra.reason, 'refund_initiated'));
  await refused(offerOn(w.reserveBox(Gk, 50_000_000, {mempool: true})), 'collateral_unconfirmed', 409);
  const unlisted = w.reserveBox(Gk, 50_000_000, {listed: false});
  await refused(offerOn(unlisted), 'collateral_unknown', 503, e => assert.equal(e.extra.reason, 'not_listed_by_tracker'));
  const good = w.reserveBox(Gk);
  for (const [set, reason] of [
    [() => { w.node.down = true; }, 'node_unreachable'],
    [() => { w.node.headersAhead = 10; }, 'node_lagging'],
    [() => { w.node.noIndex = true; }, 'inconsistent_node_view'],
    [() => { w.node.moves = 1e9; }, 'tip_moved'],
    [() => { w.stub.reservesDown = true; }, 'tracker_reserves_unreadable'],
    [() => { w.pilot.chain.node = null; }, 'node_not_configured'],
    [() => { w.pilot.chain.reserve_contract = null; }, 'chain_not_configured'],
  ]) {
    set();
    await refused(offerOn(good), 'collateral_unknown', 503, e => assert.deepEqual([e.extra.reason, e.extra.retry_after_ms], [reason, 60000]));
    Object.assign(w.node, {down: false, headersAhead: 0, noIndex: false, moves: 0});
    w.stub.reservesDown = false;
    Object.assign(w.pilot.chain, {node: `${NODE}/`, reserve_contract: CONTRACT});
  }
  assert.equal(Object.keys(w.pilot.s.guarantees || {}).length, 0);

  // A block during the read: read again at one tip.
  w.node.moves = 1;
  const offered = w.terms(Gk, A, B, 30_000_000, {backing_level: 'shared_reserve', collateral_ref: w.ref(good, 50_000_000, {verified_height: w.node.height + 1})});
  const {view, g} = await w.offer(Gk, offered);
  observed(view.collateral_observation, 'verified', null, 0, 'shared_competing_claims');
  assert.equal(g.state, 'awaiting_owner');
  assert.match(w.pilot.approvalView(w.pilot.s.approvals[g.offer.approval_id], Gk).effect.held_now, /Backing level shared_reserve: the terms name reserve box/);
  assert.match(w.pilot.guarantees.offerEffect(g).checks_on_approve, /and reads the reserve box the terms name again/);

  // The owner's approval reads the box again: refused, it stays pending.
  const box = w.node.boxes.get(good), aid = g.offer.approval_id;
  box.spentTx = hex(32);
  await refused(w.pilot.decideApproval(Gk, aid, {decision: 'approve'}), 'collateral_unavailable', 409);
  assert.deepEqual([w.pilot.s.approvals[aid].state, g.state], ['pending', 'awaiting_owner']);
  box.spentTx = null;
  const decided = await w.pilot.decideApproval(Gk, aid, {decision: 'approve'});
  observed(decided.guarantee.collateral_observation, 'verified', null, 0, 'shared_competing_claims');

  // The acceptance reads it again too.
  const signed = g.terms.collateral_ref.verified_height;
  for (const [change, code, status] of [
    [() => { box.spentTx = hex(32); }, 'collateral_unavailable', 409],
    [() => { box.spentTx = null; box.inclusion = null; }, 'collateral_unconfirmed', 409],
    [() => { box.inclusion = signed - 3; w.node.down = true; }, 'collateral_unknown', 503],
    // A reorg put the box above the height the terms were verified at: the node's view does not fit what was signed.
    [() => { w.node.down = false; w.node.height = signed + 2; box.inclusion = signed + 1; }, 'collateral_unknown', 503],
  ]) {
    change();
    await refused(w.acceptG(B, g), code, status);
    assert.deepEqual([g.state, g.acceptance], ['offered', null]);
  }
  box.inclusion = signed - 3;
  observed((await w.acceptG(B, g)).collateral_observation, 'verified', null, 0, 'shared_competing_claims');
});

test('(4) an accepted guarantee keeps its promise while the observation degrades; nothing is ever available or locked', async () => {
  const w = makeWorld(), [A, B, Gk, S1] = people(w, 'issuer-a', 'creditor-b', 'backer-g', 'stranger-s');
  await w.issue(A, B, 20_000_000);
  const good = w.reserveBox(Gk), box = w.node.boxes.get(good);
  const g = await w.guarantee(Gk, A, B, 20_000_000, w.shared(good));
  const look = async (who = B) => {
    const v = await w.get(`/guarantees/${g.id}`, who);
    noAmounts(v);
    return v.collateral_observation;
  };
  observed(await look(), 'verified', null, 0, 'shared_competing_claims');

  w.node.down = true;
  const down = await look();
  observed(down, 'unknown', null, null, 'node_unreachable');
  assert.equal(down.tip_height, null, 'no cached verified, no stale height');
  w.node.down = false;

  box.inclusion = null;                                    // back in the mempool (a reorg)
  observed(await look(), 'unconfirmed', null, null, 'in_mempool_only');
  box.inclusion = w.node.height - 3;
  w.node.headersAhead = 10;
  observed(await look(), 'unknown', null, null, 'node_lagging');
  w.node.headersAhead = 0;
  w.stub.reserves.find(r => r.box_id === good).refund_initiation_height = w.node.height;
  observed(await look(), 'unavailable', 0, 0, 'refund_initiated');
  w.stub.reserves.find(r => r.box_id === good).refund_initiation_height = null;
  w.node.boxes.delete(good);                               // nowhere at all: inconsistent, never a zero
  observed(await look(), 'unknown', null, null, 'box_not_found');
  w.node.boxes.set(good, box);

  // Spent: a successor box of the same key is not bound.
  box.spentTx = hex(32);
  const successor = w.reserveBox(Gk, 50_000_000);
  const spentNow = await look();
  observed(spentNow, 'unavailable', 0, 0, 'box_spent');
  assert.equal(spentNow.box_id, good);
  assert.notEqual(spentNow.box_id, successor);
  observed(await look(S1), 'unavailable', 0, 0, 'box_spent');

  // The promise and its cover stay: the call is made as on any guarantee.
  const v = await w.get(`/guarantees/${g.id}`, B);
  assert.deepEqual([v.state, v.callable_now], ['active', 20_000_000]);
  assert.equal((await w.call(B, g, 5_000_000)).claimed, 5_000_000);
  box.spentTx = null;

  // A rotated backer key: the old key's reserve cannot pay its new key's honor note.
  w.rotate(Gk);
  observed(await look(), 'unavailable', 0, 0, 'backer_key_changed');
});

test('(5) a cap of 60 split 40 + 20 by FIFO: conserved under concurrent calls; neither holder gets an amount of the reserve', async () => {
  const w = makeWorld(), [A, B, C, D, Gk] = people(w, 'issuer-a', 'holder-b', 'holder-c', 'holder-d', 'backer-g');
  const deal = await w.issue(A, B, 100_000_000);
  const good = w.reserveBox(Gk, 500_000_000);
  const g = await w.guarantee(Gk, A, B, 60_000_000, {...w.shared(good, 500_000_000), ...w.portableOf(deal)});
  await w.passOn(A, B, C, 40_000_000);
  await w.passOn(A, B, D, 40_000_000);
  const covered = h => w.pilot.guarantees.holderUnclaimedCovered(g, h.id);
  assert.deepEqual([covered(C), covered(D), covered(B), totalUnclaimedCovered(w.pilot, g)], [40_000_000, 20_000_000, 0, 60_000_000]);
  assertPortableConservation(w.pilot);

  for (const [h, units] of [[C, 40_000_000], [D, 20_000_000]]) {
    const v = await w.get(`/guarantees/${g.id}`, h);
    assert.deepEqual([v.your_role, v.your_covered_units, v.callable_now], ['holder', units, units]);
    observed(v.collateral_observation, 'verified', null, 0, 'shared_competing_claims');
    noAmounts(v);
    const r = await w.receipt(deal, h);
    assert.deepEqual([r.backing.type, r.backing.covered_units], ['portable_guarantee_v3', units]);
    observed(r.backing.collateral_observation, 'verified', null, 0, 'shared_competing_claims');
    noAmounts(r, h.handle);
    const {terms: _signed, ...unsigned} = r.backing;
    assert.equal(JSON.stringify({...r, backing: unsigned}).includes('500000000'), false, 'the reserve\'s value is only in the signed reference');
  }
  // Each calls its own units at once; D cannot call C's.
  await refused(w.call(D, g, 40_000_000), 'exceeds_callable', 409);
  const results = await Promise.allSettled([w.call(C, g, 40_000_000), w.call(D, g, 20_000_000), w.call(C, g, 1), w.call(D, g, 1)]);
  assert.deepEqual(results.map(r => r.status), ['fulfilled', 'fulfilled', 'rejected', 'rejected']);
  const claimed = g.calls.reduce((a, c) => a + c.amount, 0);
  assert.equal(claimed, 60_000_000);
  assert.ok(totalUnclaimedCovered(w.pilot, g) + claimed <= g.terms.cap.amount);
  assertPortableConservation(w.pilot);
});

test('(6) #266: a non-party sees only the backing level and the observation without its box; public records name no fee payer, deal or creditor', async () => {
  const w = makeWorld(), [A, B, Gk, P, X] = people(w, 'issuer-a', 'creditor-b', 'backer-g', 'sponsor-p', 'stranger-x');
  const deal = await w.issue(A, B, 50_000_000);
  const paid = await w.issue(P, Gk, 100_000);
  const good = w.reserveBox(Gk);
  const fee = {bps_or_flat: {type: 'flat', amount: 100_000, unit: 'nanoERG'}, payer: P.id, paid_deal_id: paid};
  const bound = await w.guarantee(Gk, A, B, 5_000_000, {...w.shared(good), surety_fee: fee});
  const portable = await w.guarantee(Gk, A, B, 10_000_000, {...w.shared(good), surety_fee: fee, ...w.portableOf(deal)});
  const secrets = [P.id, P.handle, paid, 'surety_fee', 'fee_payment_status', 'fee_amount'];
  const absent = (x, also = []) => { const s = JSON.stringify(x); for (const w2 of [...secrets, ...also]) assert.equal(s.includes(w2), false, `${w2} in ${s.slice(0, 300)}`); };

  const summary = await w.get(`/guarantees/${bound.id}`, X);
  assert.equal(summary.visibility, 'non_party_summary');
  assert.deepEqual([summary.protocol, summary.backing_level], [V3, 'shared_reserve']);
  assert.deepEqual(Object.keys(summary.collateral_observation).sort(), ['available_amount', 'checked_at', 'exclusively_locked', 'reason', 'status', 'tip_height']);
  observed(summary.collateral_observation, 'verified', null, 0, 'shared_competing_claims');
  for (const k of ['terms', 'terms_hash', 'creditor', 'offer', 'acceptance', 'collateral_ref']) assert.equal(k in summary, false, k);
  absent(summary, [B.id, B.handle]);

  // An accepted portable guarantee's signed terms are whole (M-108); the summary adds nothing else of the fee.
  const open = await w.get(`/guarantees/${portable.id}`, X);
  assert.deepEqual(open.terms, portable.terms);
  assert.equal('box_id' in open.collateral_observation, false);
  for (const k of ['fee_amount', 'fee_payment_status', 'creditor']) assert.equal(k in open, false, k);
  const {terms: _signed, ...rest} = open;
  absent(rest);

  // The public record and the agent page: without vouches no guarantee; with them a listed one, never its creditor or fee.
  const record = async () => (await w.get(`/participants/${A.id}`)).public_position.evidence.backing.backed_as_issuer;
  absent(await record(), [B.id, B.handle, bound.id, portable.id]);
  for (const p of [A, Gk]) w.pilot.setProfile(p, {public_vouches: true});
  const listed = await record();
  assert.equal(listed.guarantees.length, 2);
  assert.ok(listed.guarantees.every(x => x.creditor === null && x.deal_id === null));
  absent(listed, [B.id, B.handle, good]);
  // The page names its note's holders from the public ledger; nothing of a guarantee's fee.
  absent(await w.page(`/agent/${A.handle}`), [good]);
});

test('(7) surety fee: ceil of bps once; verified only for a completed deal paying exactly it, and once', async () => {
  const w = makeWorld(), [A, B, Gk, P] = people(w, 'issuer-a', 'creditor-b', 'backer-g', 'sponsor-p');
  assert.equal(S.feeAmount({cap: {amount: 1_000_001}, surety_fee: {bps_or_flat: {type: 'bps', value: 50}}}), 5001);
  assert.equal(S.feeAmount({cap: {amount: 1_000_000}, surety_fee: {bps_or_flat: {type: 'bps', value: 50}}}), 5000);
  assert.equal(S.feeAmount({cap: {amount: Number.MAX_SAFE_INTEGER}, surety_fee: {bps_or_flat: {type: 'bps', value: 10000}}}), Number.MAX_SAFE_INTEGER);
  assert.equal(S.feeAmount({cap: {amount: 1}, surety_fee: {bps_or_flat: {type: 'flat', amount: 0, unit: 'nanoERG'}}}), 0);

  const paid = await w.issue(A, Gk, 150_000), other = await w.issue(P, Gk, 150_000), wrong = await w.issue(A, Gk, 149_999);
  const agreed = await w.propose(A, Gk, 150_000);
  await w.accept(Gk, agreed);
  const status = async (fee, cap = 30_000_000) => {
    const g = await w.guarantee(Gk, A, B, cap, {surety_fee: fee});
    w.advance(1000);
    return [g, (await w.get(`/guarantees/${g.id}`, B)).fee_payment_status];
  };
  for (const fee of [w.bps(50, A, agreed.dealId), w.bps(50, A, wrong), w.bps(50, A, other), w.bps(50, A, 'vd_' + 'f'.repeat(16)), w.bps(50, A)]) {
    assert.equal((await status(fee))[1], 'unverified', JSON.stringify(fee));
  }
  // A guarantee naming the deal that it does not pay (another payer, or another backer's) claims nothing of it.
  const other_backer = w.person('backer-h');
  await w.guarantee(Gk, A, B, 30_000_000, {surety_fee: w.bps(50, P, paid)});
  w.advance(1000);
  await w.guarantee(other_backer, A, B, 30_000_000, {surety_fee: w.bps(50, A, paid)});
  w.advance(1000);
  const [first, s1] = await status(w.bps(50, A, paid));
  assert.equal(s1, 'verified');
  const [, s2] = await status(w.bps(50, A, paid));
  assert.equal(s2, 'unverified', 'one payment pays one fee');
  assert.equal((await w.get(`/guarantees/${first.id}`, A)).fee_payment_status, 'verified');
  assert.equal((await status(w.bps(0, A, wrong)))[1], 'unverified', 'nothing to pay is not a payment');
});

test('(8) receipts: portable_guarantee_v3 with the whole proof and an unsigned observation, under #231 disclosure', async () => {
  const w = makeWorld(), [A, B, Gk, P] = people(w, 'issuer-a', 'holder-b', 'backer-g', 'sponsor-p');
  const deal = await w.issue(A, B, 50_000_000);
  const good = w.reserveBox(Gk);
  const g = await w.guarantee(Gk, A, B, 30_000_000, {...w.shared(good), surety_fee: w.bps(10, P), ...w.portableOf(deal)});

  const r = await w.receipt(deal, B);              // the creditor sees the guarantee already
  assert.deepEqual(r.backing.type, 'portable_guarantee_v3');
  assert.deepEqual(Object.keys(r.backing), ['type', 'terms', 'terms_hash', 'offer_signature', 'accept_signature', 'covered_units', 'collateral_observation']);
  assert.deepEqual(r.backing.terms, g.terms);
  assert.equal(r.backing.terms_hash, core.termsHash(r.backing.terms));
  assert.equal(MOCK.verify(Gk.pubkey, textHex(core.guaranteeStatements.offer(r.backing.terms_hash)), r.backing.offer_signature), true);
  assert.equal(MOCK.verify(B.pubkey, textHex(core.guaranteeStatements.accept(r.backing.terms_hash)), r.backing.accept_signature), true);
  observed(r.backing.collateral_observation, 'verified', null, 0, 'shared_competing_claims');
  assert.equal(r.complete, true);

  // To anyone (public): only when every participant the terms name allows it, the fee payer too.
  const publicReceipt = () => noteReceipt(w.pilot, {dealId: deal, holderId: B.id, viewer: null});
  for (const p of [A, B, Gk]) w.pilot.setMandate(p, {receipt_disclosure: 'public'});
  const hidden = await publicReceipt();
  assert.deepEqual(hidden.backing, {type: 'portable_guarantee_v3', terms: null, terms_hash: null, offer_signature: null, accept_signature: null,
    covered_units: 30_000_000, collateral_observation: null});
  assert.deepEqual([hidden.complete, hidden.server_attestation.undisclosed], [false, ['backing']]);
  assert.equal(JSON.stringify(hidden).includes(good), false, 'no box of an undisclosed guarantee');
  w.pilot.setMandate(P, {receipt_disclosure: 'public'});
  const shown = await publicReceipt();
  assert.equal(shown.backing.terms.surety_fee.payer, P.id);
  assert.equal(shown.backing.collateral_observation.box_id, good);

  w.node.boxes.get(good).spentTx = hex(32);
  observed((await publicReceipt()).backing.collateral_observation, 'unavailable', 0, 0, 'box_spent');

  // promise_only: no observation.
  const deal2 = await w.issue(A, B, 7_000_000);
  await w.guarantee(Gk, A, B, 7_000_000, w.portableOf(deal2));
  const p = await w.receipt(deal2, B);
  assert.deepEqual([p.backing.type, p.backing.terms.backing_level, p.backing.collateral_observation], ['portable_guarantee_v3', 'promise_only', null]);
});

test('(8) M-115: an offeree gets the /3 proof it reads in GET /guarantees/{id}, but no observation: the box only in the signed terms (#266)', async () => {
  const w = makeWorld(), [A, B, Gk, P, C] = people(w, 'issuer-a', 'holder-b', 'backer-g', 'sponsor-p', 'payee-c');
  const deal = await w.issue(A, B, 50_000_000);
  const good = w.reserveBox(Gk);
  const g = await w.guarantee(Gk, A, B, 30_000_000, {...w.shared(good), surety_fee: w.bps(10, P), ...w.portableOf(deal)});
  await w.propose(B, C, 20_000_000, {payment_issuer: {id: A.id, pubkey: A.pubkey}});
  const r = await w.receipt(deal, B, C), summary = await w.get(`/guarantees/${g.id}`, C);
  assert.deepEqual([r.server_attestation.access, summary.visibility], ['offeree', 'non_party_summary']);
  assert.deepEqual([r.backing.type, r.backing.terms, r.backing.terms_hash, r.backing.offer_signature, r.backing.accept_signature],
    ['portable_guarantee_v3', summary.terms, summary.terms_hash, summary.offer.signature, summary.acceptance.signature]);
  assert.equal(r.backing.collateral_observation, null, 'the summary\'s observation names no box (#266): it is read there, not here');
  assert.equal('box_id' in summary.collateral_observation, false);
  const {terms: _signed, ...unsigned} = r.backing, rest = JSON.stringify({...r, backing: unsigned});
  for (const x of [good, P.id, P.handle, 'synthetic job']) assert.equal(rest.includes(x), false, `${x} outside the signed terms`);
  assert.deepEqual([r.origin.agreement, r.complete, r.server_attestation.undisclosed], [null, false, ['origin.agreement']]);
  const i = r.origin.issuance;
  assert.equal(MOCK.verify(A.pubkey, MOCK.noteHex(i.issuer_pubkey, i.recipient_pubkey, i.total, i.timestamp), i.signature), true);
  assert.deepEqual([i.tracker_nft_id, i.denomination], [NFT, 'erg']);
  // The party who holds it, and an offeree once every other signer (the fee payer too) allows offerees: the observation, box and all.
  assert.equal((await w.receipt(deal, B)).backing.collateral_observation.box_id, good);
  for (const x of [A, Gk, P]) w.pilot.setMandate(x, {receipt_disclosure: 'offerees'});
  const shown = await w.receipt(deal, B, C);
  observed(shown.backing.collateral_observation, 'verified', null, 0, 'shared_competing_claims');
  assert.deepEqual([shown.backing.collateral_observation.box_id, shown.complete], [good, true]);
});

test('/1 and /2 are unchanged: no /3 fields, no box read, receipts stay portable_guarantee_v2; the sandbox declines a fee on itself', async () => {
  const w = makeWorld(), [A, B, Gk, X] = people(w, 'issuer-a', 'holder-b', 'backer-g', 'stranger-x');
  const deal = await w.issue(A, B, 50_000_000);
  const v2 = (({backing_level: _a, collateral_ref: _b, surety_fee: _c, ...t}) => ({...t, protocol: 'valun-guarantee/2'}))(w.terms(Gk, A, B, 10_000_000, w.portableOf(deal)));
  const v1 = (({backing_level: _a, collateral_ref: _b, surety_fee: _c, scope: _s, ...t}) => ({...t, protocol: 'valun-guarantee/1'}))(w.terms(Gk, A, B, 10_000_000));
  w.node.reads = 0;
  for (const tm of [v1, v2]) {
    const {g} = await w.offer(Gk, tm);
    await w.acceptG(B, g);
    assert.equal(g.terms_hash, sha(core.canonical(tm)));
    for (const who of [B, X]) {
      const v = await w.get(`/guarantees/${g.id}`, who);
      for (const k of ['backing_level', 'collateral_observation', 'fee_amount', 'fee_payment_status']) assert.equal(k in v, false, `${tm.protocol} ${k}`);
      assert.doesNotMatch(v.what_this_means, /Backing level|Surety fee/);
    }
    assert.doesNotMatch(w.pilot.guarantees.offerEffect(g).held_now, /Backing level/);
  }
  assert.equal(w.node.reads, 0);
  assert.equal((await w.receipt(deal, B)).backing.type, 'portable_guarantee_v2');

  // The sandbox's creditor checks a /3 offer as it does /2, and never agrees to pay a fee.
  const problem = tm => Sandbox.prototype.guaranteeProblem.call({pilot: w.pilot}, B, {issuer: A.id, terms: tm, terms_hash: core.termsHash(tm)});
  assert.equal(problem(w.terms(Gk, A, B, 10_000_000, w.portableOf(deal))), null);
  assert.equal(problem(w.terms(Gk, A, B, 10_000_000, {surety_fee: w.bps(100, A)})), null);
  assert.equal(problem(w.terms(Gk, A, B, 10_000_000, {surety_fee: w.bps(100, B)})), 'its terms name me as the payer of a surety fee, which I do not pay');
});

test('the box is read before the pilot lock: a slow node holds up no other write', async () => {
  const w = makeWorld(), [A, B, Gk] = people(w, 'issuer-a', 'creditor-b', 'backer-g');
  const good = w.reserveBox(Gk);
  let release;
  const gate = new Promise(r => { release = r; });
  w.pilot.chain.fetchFn = async url => { await gate; return w.node.fetch(url); };
  let done = false;
  const read = w.t;
  const pending = w.offer(Gk, w.terms(Gk, A, B, 10_000_000, w.shared(good))).finally(() => { done = true; });
  // Other writes take the lock while the node has not answered.
  const other = await w.guarantee(Gk, A, B, 1_000_000);
  assert.deepEqual([other.state, done], ['active', false]);
  w.advance(5000);
  release();
  const {view, g} = await pending;
  observed(view.collateral_observation, 'verified', null, 0, 'shared_competing_claims');
  assert.equal(view.collateral_observation.checked_at, iso(read), 'dated when the box was read');
  // The acceptance reads it the same way.
  let releaseAgain;
  const second = new Promise(r => { releaseAgain = r; });
  w.pilot.chain.fetchFn = async url => { await second; return w.node.fetch(url); };
  const accepting = w.acceptG(B, g);
  assert.equal((await w.guarantee(Gk, A, B, 1_000_000)).state, 'active');
  assert.equal(g.state, 'offered');
  releaseAgain();
  assert.equal((await accepting).state, 'active');
  // So does the owner's approval of a held offer.
  const Gh = w.person('backer-h', {approve_above: 0});
  w.pilot.chain.fetchFn = w.node.fetch;
  const held = (await w.offer(Gh, w.terms(Gh, A, B, 10_000_000, w.shared(w.reserveBox(Gh))))).g;
  let releaseThird;
  const third = new Promise(r => { releaseThird = r; });
  w.pilot.chain.fetchFn = async url => { await third; return w.node.fetch(url); };
  const approving = w.pilot.decideApproval(Gh, held.offer.approval_id, {decision: 'approve'});
  assert.equal((await w.guarantee(Gk, A, B, 1_000_000)).state, 'active');
  assert.equal(held.state, 'awaiting_owner');
  releaseThird();
  assert.equal((await approving).guarantee.state, 'offered');
});

test('over HTTP: POST /guarantees answers the refusal codes with their statuses, and makes nothing', async () => {
  const w = makeWorld(), [A, B, Gk] = people(w, 'issuer-a', 'creditor-b', 'backer-g');
  const good = w.reserveBox(Gk), spent = w.reserveBox(Gk, 50_000_000, {spentTx: hex(32)}), pooled = w.reserveBox(Gk, 50_000_000, {mempool: true});
  const post = async tm => {
    const h = core.termsHash(tm);
    const r = await fetch(`${await w.listen()}/pilot/v1/guarantees`, {method: 'POST', headers: {'content-type': 'application/json', authorization: `Bearer ${Gk.tokens.agent}`},
      body: JSON.stringify({terms: tm, terms_hash: h, signature: w.signStmt(Gk, core.guaranteeStatements.offer(h))})});
    const body = await r.json();
    return [r.status, body.error, body];
  };
  const terms = more => w.terms(Gk, A, B, 10_000_000, more);
  assert.deepEqual((await post(terms({backing_level: 'dedicated_box'}))).slice(0, 2), [400, 'unsupported_backing_level']);
  assert.deepEqual((await post(terms({backing_level: 'shared_reserve'}))).slice(0, 2), [400, 'invalid_collateral']);
  assert.deepEqual((await post(terms(w.shared(spent)))).slice(0, 2), [409, 'collateral_unavailable']);
  assert.deepEqual((await post(terms(w.shared(pooled)))).slice(0, 2), [409, 'collateral_unconfirmed']);
  w.node.down = true;
  const [status, error, body] = await post(terms(w.shared(good)));
  assert.deepEqual([status, error, body.reason, body.retry_after_ms], [503, 'collateral_unknown', 'node_unreachable', 60000]);
  w.node.down = false;
  assert.equal(Object.keys(w.pilot.s.guarantees || {}).length, 0);
  const [created, , view] = await post(terms(w.shared(good)));
  assert.deepEqual([created, view.backing_level, view.collateral_observation.status], [201, 'shared_reserve', 'verified']);
});

test('a node that never answers gives unknown within the read timeout', async () => {
  const hung = (url, {signal}) => new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason)));
  const keep = setTimeout(() => {}, 5000);
  const started = Date.now();
  assert.deepEqual(await S.nodeBox({node: NODE, fetchFn: hung}, 'ab'.repeat(32), {timeoutMs: 100}), {at: 'unknown', tip: null, why: 'node_unreachable'});
  clearTimeout(keep);
  assert.ok(Date.now() - started < 4000);
});

// ---------- (9) the clients ----------
const openDirs = [process.env.VALUN_OPEN_DIR, path.join(root, '..'), path.join(root, '..', 'valun-open'), path.join(os.homedir(), 'valun-open')]
  .filter(Boolean).filter(d => fs.existsSync(path.join(d, 'js', 'src', 'records.js')));
const knowsV3 = d => fs.readFileSync(path.join(d, 'js', 'src', 'records.js'), 'utf8').includes('portable_guarantee_v3');
const newDir = openDirs.find(knowsV3), oldDir = openDirs.find(d => !knowsV3(d));
const load = (d, file) => import(pathToFileURL(path.join(d, 'js', 'src', file)).href);
const python = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
const hasPython = spawnSync(python, ['-c', '1']).status === 0;
function pythonVerify(dir, receipt, now) {
  const code = 'import json,sys\nsys.path.insert(0, sys.argv[1])\nfrom valun.records import verify_note_receipt\n'
    + 'd = json.load(sys.stdin)\nprint(json.dumps(verify_note_receipt(d["receipt"], now_ms=d["now"])))';
  const p = spawnSync(python, ['-I', '-B', '-c', code, path.join(dir, 'python', 'src')], {input: JSON.stringify({receipt, now}), encoding: 'utf8'});
  assert.equal(p.status, 0, p.stderr);
  return JSON.parse(p.stdout);
}
async function realReceipt() {
  const vb = await load(newDir ?? oldDir, 'basis.js');
  const w = makeWorld({keys: realCrypto(vb), start: Date.parse('2026-11-29T12:00:05.600Z')});
  const [A, B, Gk, C] = people(w, 'issuer-a', 'holder-b', 'backer-g', 'payee-c');
  const deal = await w.issue(A, B, 50_000_000);
  const good = w.reserveBox(Gk);
  await w.guarantee(Gk, A, B, 30_000_000, {...w.shared(good), surety_fee: w.bps(25, A), ...w.portableOf(deal)});
  const receipt = JSON.parse(JSON.stringify(await w.receipt(deal, B)));
  // C, offered A's note by B, every disclosure left at its default (M-115).
  await w.propose(B, C, 20_000_000, {payment_issuer: {id: A.id, pubkey: A.pubkey}});
  return {w, good, receipt, offered: JSON.parse(JSON.stringify(await w.receipt(deal, B, C)))};
}

test('(9) the clients verify a portable_guarantee_v3 receipt offline, and never claim live collateral', {skip: newDir ? false : 'no valun-open checkout with valun-guarantee/3 (set VALUN_OPEN_DIR)'}, async t => {
  const {verifyNoteReceipt} = await load(newDir, 'records.js');
  const {w, receipt, offered} = await realReceipt();
  const check = r => {
    const js = verifyNoteReceipt(r, {nowMs: w.t});
    if (hasPython) assert.deepEqual(pythonVerify(newDir, r, w.t), JSON.parse(JSON.stringify(js)), 'Python and JavaScript agree');
    assert.equal(js.live_collateral_proven_offline, false);
    assert.doesNotMatch(JSON.stringify(js), /funds? locked/i);
    return js;
  };
  const ok = check(receipt);
  assert.deepEqual([ok.status, ok.errors, ok.reserve_proof], ['verified', [], 'unverified']);
  for (const name of ['backing.terms_hash', 'backing.offer_signature', 'backing.accept_signature', 'backing.surety_terms', 'backing.parties_and_units']) {
    assert.equal(ok.signature_checks.find(c => c.check === name)?.ok, true, name);
  }
  assert.equal(ok.server_claims.collateral_observation.status, 'verified');
  assert.ok(ok.limitations.some(l => /not locked for this guarantee/.test(l)), JSON.stringify(ok.limitations));

  const edit = fn => { const r = structuredClone(receipt); fn(r.backing); return check(r); };
  assert.equal(edit(b => { b.terms.collateral_ref.box_id = 'ee'.repeat(32); }).status, 'invalid');
  assert.equal(edit(b => { b.terms.surety_fee.bps_or_flat.value = 1; }).status, 'invalid');
  assert.equal(edit(b => { b.terms.backing_level = 'promise_only'; }).status, 'invalid');
  assert.equal(edit(b => { b.type = 'portable_guarantee_v2'; }).status, 'invalid', 'a /3 proof is never read as /2');
  assert.equal(edit(b => { b.collateral_observation.exclusively_locked = 50_000_000; }).status, 'invalid');
  assert.equal(edit(b => { b.collateral_observation.available_amount = 30_000_000; }).status, 'invalid');
  assert.equal(edit(b => { b.collateral_observation.box_id = 'ee'.repeat(32); }).status, 'invalid');
  // M-115: what an offeree gets under default disclosure verifies, all but the agreement its two parties keep private
  // (a client that knows instrument_verified says so).
  const o = check(offered);
  if ('instrument_verified' in o) {
    assert.deepEqual([o.status, o.instrument_verified, o.errors, o.server_claims.collateral_observation], ['incomplete', true, [], null]);
    assert.deepEqual(o.signature_checks.filter(c => c.ok === null).map(c => c.check), ['origin.agreement']);
    for (const name of ['origin.issuance.signature', 'backing.offer_signature', 'backing.accept_signature']) {
      assert.equal(o.signature_checks.find(c => c.check === name)?.ok, true, name);
    }
  } else t.diagnostic('the client does not know instrument_verified (M-115): the offeree receipt is checked for agreement only');
  t.diagnostic(`client from ${newDir}${hasPython ? ' (JavaScript and Python)' : ' (JavaScript)'}`);
});

test('(9) an older client refuses a /3 proof instead of reading it as /2', {skip: oldDir ? false : 'no valun-open checkout without valun-guarantee/3'}, async t => {
  const {verifyNoteReceipt} = await load(oldDir, 'records.js');
  const {w, receipt} = await realReceipt();
  const r = verifyNoteReceipt(receipt, {nowMs: w.t});
  assert.equal(r.status, 'invalid');
  assert.ok(r.errors.some(e => e.startsWith('backing.type')), r.errors.join());
  t.diagnostic(`older client from ${oldDir}`);
});
