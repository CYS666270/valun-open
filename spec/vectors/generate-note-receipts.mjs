#!/usr/bin/env node
// Note receipt vectors (#231, valun-note-receipt/1), from the REAL server code, checked by both clients
// (python/tests/test_note_receipt.py, js/test/note-receipt.test.js).
//
//   VALUN_APP_DIR=<valun-app checkout or export> node spec/vectors/generate-note-receipts.mjs
//
// What is real: the server's Pilot, guarantees, lot ledger, transfer protocol and receipts (lib/pilot/receipts.mjs), run
// in memory on the testnet's network settings (unit nanoERG, denomination erg) with a fixed clock. Every signature is a
// real Basis signature: the participants sign with this repository's js/src/basis.js, the server checks with it, and the
// note and prior-acknowledgment messages are its noteMessage and priorAckMessage (the ones the protocol vectors and both
// clients pin). The tracker is an in-memory stand-in that keeps what it is sent. Nothing touches the network.
//
// Keys are PUBLIC TEST KEYS derived from public labels (anyone can sign with them; never use them for anything real),
// signature nonces and the server's random ids are seeded, so the output is the same on every run of the same sources.
//
// Writes spec/vectors/note-receipts.json: {server, now_ms, receipts, cases}. Each case edits one receipt (set or delete
// at a path) and states the outcome every verifier must reach: its status, the checks that fail and those that are
// unavailable, the reserve proof, and where it matters the cover the signed dates give. The expectations are written
// here by hand, never computed with a client verifier.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {fileURLToPath, pathToFileURL} from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const app = process.env.VALUN_APP_DIR;
if (!app) throw new Error('set VALUN_APP_DIR to a valun-app checkout or export (the server whose receipts these are)');
process.env.PILOT_NETWORK = 'valun-testnet-1';
const server = rel => import(pathToFileURL(path.join(app, rel)).href);
const vb = await import(pathToFileURL(path.join(here, '..', '..', 'js', 'src', 'basis.js')).href);
const {bytesToHex, hexToBytes, utf8} = await import(pathToFileURL(path.join(here, '..', '..', 'js', 'src', 'bytes.js')).href);

// Seeded randomness for the server's ids, before the server is imported.
let seed = 0;
const stream = (label, n) => {
  const out = [];
  for (let i = 0; out.length * 32 < n; i++) out.push(crypto.createHash('sha256').update(`${label}/${i}`).digest());
  return Buffer.concat(out).subarray(0, n);
};
crypto.randomBytes = n => stream(`valun-note-receipt/server/${seed++}`, n);

const core = await server('lib/pilot/core.mjs');
const {GUARANTEE_PROTOCOL, GUARANTEE_PROTOCOL_V2, GUARANTEE_PROTOCOL_V3, COVERS_DEALS, COVERS_PORTABLE_DEAL} = await server('lib/pilot/guarantees.mjs');
const {noteReceipt} = await server('lib/pilot/receipts.mjs');
const {trackerTransferBody} = await server('lib/pilot/novation.mjs');
const {Pilot, PilotStore, DEFAULT_MANDATE, NETWORK, PROTOCOL, termsHash, statements, circulationStatements, guaranteeStatements} = core;
assert.equal(NETWORK, 'valun-testnet-1');

const NFT = 'a1'.repeat(32), DENOM = 'erg', PIN = 'cd'.repeat(32), BOX = 'b0'.repeat(32), DAY = 864e5;
const START = Date.parse('2026-11-28T12:00:05.600Z');
const iso = t => new Date(t).toISOString();
const hex = (label, n) => stream(`valun-note-receipt/${label}`, n).toString('hex');
const N = vb.N;
const secretOf = label => {
  const x = BigInt('0x' + hex(`key/${label}`, 32)) % (N - 1n) + 1n;
  return hexToBytes(x.toString(16).padStart(64, '0'));
};
let nonce = 0;
const nonces = n => stream(`valun-note-receipt/nonce/${nonce++}`, n);
const sign = (key, msgHex) => bytesToHex(vb.sign(hexToBytes(msgHex), key.secret, undefined, {randomBytes: nonces}));
const textHex = s => bytesToHex(utf8(s));
const signStmt = (who, s) => sign(who.key, textHex(s));
const person = label => {
  const secret = secretOf(label);
  return {secret, pub: bytesToHex(vb.publicKey(secret))};
};
const noteHex = (i, r, total, ts) => bytesToHex(vb.noteMessage(hexToBytes(i), hexToBytes(r), total, ts, hexToBytes(NFT), DENOM));
const priorHex = (i, r, total, prior, ts) => bytesToHex(vb.priorAckMessage(hexToBytes(i), hexToBytes(r), total, prior, ts, hexToBytes(NFT), DENOM));

// ---- the in-memory server and tracker -----------------------------------------------------------------------------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-note-receipts-'));
let now = START;
const edges = new Map();
const tracked = (k, n) => { const [i, r] = k.split('>'); return {issuer_pubkey: i, recipient_pubkey: r, denomination: DENOM, ...n}; };
const mkNote = (total, timestamp, signature, redeemed = 0) => ({amount_collected: String(total), amount_redeemed: String(redeemed), timestamp, signature, confirmation: {status: 'confirmed'}});
// The testnet's tracker: not pure credit, anchored netting (lib/pilot/caps.mjs REQUIRED_TESTNET).
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720},
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}}, onchain_edges: 0, novations_disabled_reason: null};
const basis = {
  nft: NFT, denomination: DENOM,
  capabilities: async () => CAPS, refresh: async () => CAPS,
  verify: async (pk, msgHex, sig) => vb.verify(hexToBytes(sig), hexToBytes(msgHex), hexToBytes(pk)),
  noteMessage: async ({issuer, recipient, total, timestamp}) => ({message_hex: noteHex(issuer, recipient, total, timestamp)}),
  priorAckMessage: async ({issuer, recipient, priorTotal, priorTimestamp, timestamp}) => ({message_hex: priorHex(issuer, recipient, priorTotal, priorTimestamp, timestamp)}),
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
  transfer: async body => {
    const fk = `${body.issuer_pubkey}>${body.from_recipient_pubkey}`, tk = `${body.issuer_pubkey}>${body.to_recipient_pubkey}`;
    edges.set(fk, mkNote(body.from_prior_total - body.amount, body.timestamp, body.issuer_from_signature));
    edges.set(tk, mkNote(body.to_prior_total + body.amount, body.timestamp, body.issuer_to_signature));
    return {status: 200, success: true, code: null, error: null, data: null};
  },
};
const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => now, circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});

const join = label => {
  const key = person(label), handle = `vector-${label}`;
  const p = {id: 'vp_' + hex(`id/${label}`, 6), handle, display_name: handle, operator: 'vectors', about: '', services: '', pubkey: key.pub,
    status: 'active', created_at: iso(now), owner_token_hash: hex(`o/${label}`, 32), agent_token_hash: hex(`a/${label}`, 32), enrollment: null,
    mandate: {...DEFAULT_MANDATE, max_issue_per_deal: 1e9, max_issue_outstanding: 1e10, max_accept_per_deal: 1e9, max_accept_per_issuer: 1e10,
      approve_above: 1e9, review_deliveries: false, auto_clear: true, novate_own_debt: true, accept_transfers: true, accept_notes_from: 'any',
      refuse_notes_from: [], pay_with_held_notes: 'when_asked', max_claims_total: null},
    mandate_version: 1, past_pubkeys: [], last_seen_agent: iso(now), last_seen_owner: null,
    client_features: {consents: true, roles: ['issuer', 'creditor', 'setoff'], at: iso(now)}};
  pilot.s.participants[p.id] = p;
  pilot.save();
  return Object.assign(p, {key});
};
const [A, B, C, D, G] = ['issuer', 'holder', 'payee', 'down', 'backer'].map(join);

let deals = 0;
const propose = async (payer, payee, amount, {proposer = payer, extra = {}} = {}) => {
  now += 5000;
  const n = deals++;
  const terms = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: NFT, denomination: DENOM, deal_id: 'vd_' + hex(`deal/${n}`, 8), version: 1,
    prior_terms_hash: null, nonce: hex(`nonce/${n}`, 16), proposer: proposer.id, payer: {id: payer.id, pubkey: payer.pubkey},
    payee: {id: payee.id, pubkey: payee.pubkey}, service: {title: 'vector job', description: `synthetic job ${n}`, deliverable: 'text'},
    price: {amount, unit: pilot.unit}, consideration: 'credit_note_on_delivery_accepted', offer_expires_at: iso(now + DAY), deliver_by: iso(now + 2 * DAY), ...extra};
  const h = termsHash(terms);
  await pilot.propose(proposer, {terms, terms_hash: h, signature: signStmt(proposer, statements.propose(h))});
  return {dealId: terms.deal_id, termsHash: h};
};
const accept = (who, d) => pilot.accept(who, d.dealId, {terms_hash: d.termsHash, signature: signStmt(who, statements.accept(d.termsHash))});
const deliver = async (payee, d) => {
  const content = `delivery of ${d.dealId}`, sha = crypto.createHash('sha256').update(content).digest('hex');
  await pilot.deliver(payee, d.dealId, {terms_hash: d.termsHash, title: 'done', content, sha256: sha, signature: signStmt(payee, statements.deliver(d.termsHash, sha))});
  d.sha = sha;
};
const issue = async (payer, payee, amount, opts = {}) => {
  const d = await propose(payer, payee, amount, opts);
  await accept((opts.proposer ?? payer) === payee ? payer : payee, d);
  await deliver(payee, d);
  now += 5000;
  const t = await pilot.noteTemplate(payer, d.dealId, {bound: true});
  await pilot.complete(payer, d.dealId, {terms_hash: d.termsHash, deliverable_sha256: d.sha, signature: signStmt(payer, statements.complete(d.termsHash, d.sha)),
    credit_note: {total: t.total, timestamp: t.timestamp, signature: sign(payer.key, t.message_hex), prior_total: t.prior_total,
      prior_timestamp: t.prior_timestamp, prior_signature: sign(payer.key, t.prior_message_hex)}});
  assert.equal(pilot.deal(d.dealId).status, 'note_issued');
  return d.dealId;
};
// holder pays payee with issuer's note, by transfer, every signature real; returns the transfer.
const passOn = async (issuer, holder, payee, amount) => {
  const d = await propose(holder, payee, amount);
  await accept(payee, d);
  await deliver(payee, d);
  now += 5000;
  const t = await pilot.transferTemplate(holder, d.dealId, issuer.id);
  const fe = t.from_edge.edge, te = t.to_edge.edge;
  const signed = (who, keys) => Object.fromEntries(keys.map(k => [k, sign(who.key, t.messages[k])]));
  const res = await pilot.payByTransfer(holder, d.dealId, {issuer_id: issuer.id, terms_hash: d.termsHash, deliverable_sha256: d.sha, timestamp: t.timestamp,
    from_prior_total: t.from_edge.before.total, from_prior_timestamp: t.from_edge.prior_timestamp,
    to_prior_total: t.to_edge.before?.total ?? 0, to_prior_timestamp: t.to_edge.prior_timestamp, quote_digest: t.quote_digest,
    completion_signature: signStmt(holder, statements.complete(d.termsHash, d.sha)),
    pay_signature: signStmt(holder, circulationStatements.pay(d.dealId, t.quote_digest)),
    signatures: signed(holder, [`${fe}:prior`, `${fe}:new`, `${te}:new`])});
  await pilot.submitConsent(issuer, res.transfer.id, {signatures: signed(issuer, [`${fe}:new`, `${te}:new`])});
  await pilot.submitConsent(payee, res.transfer.id, {signatures: signed(payee, [`${te}:prior`, `${te}:new`])});
  const tr = pilot.transfer(res.transfer.id);
  assert.equal(tr.state, 'applied');
  return tr;
};
const guarantee = async (backer, issuer, creditor, cap, more) => {
  const terms = {protocol: GUARANTEE_PROTOCOL_V2, network: NETWORK, tracker_nft_id: NFT, denomination: DENOM, guarantee_id: 'vg_' + hex(`g/${cap}`, 8),
    nonce: hex(`gn/${cap}`, 16), backer: {id: backer.id, pubkey: backer.pubkey}, issuer: {id: issuer.id, pubkey: issuer.pubkey},
    creditor: {id: creditor.id, pubkey: creditor.pubkey}, cap: {amount: cap, unit: pilot.unit}, due_at: iso(now - 60_000), expires_at: iso(now + 5 * DAY),
    honor_within_hours: 24, offer_expires_at: iso(now + DAY), note: 'vector guarantee', ...more};
  const h = termsHash(terms);
  await pilot.guarantees.offer(backer, {terms, terms_hash: h, signature: signStmt(backer, guaranteeStatements.offer(h))});
  await pilot.guarantees.accept(creditor, terms.guarantee_id, {terms_hash: h, signature: signStmt(creditor, guaranteeStatements.accept(h))});
  return pilot.s.guarantees[terms.guarantee_id];
};
const receipt = async (dealId, holder, viewer = holder) => structuredClone(await noteReceipt(pilot, {dealId, holderId: holder.id, viewer}));

// ---- the scenario -------------------------------------------------------------------------------------------------
const O1 = await issue(A, B, 100_000);
const g1 = await guarantee(G, A, B, 60_000, {scope: 'current_holder_of_deal', origin_deal_id: O1, covers: COVERS_PORTABLE_DEAL, allocation: 'fifo'});
const receipts = {};
receipts.creditor_portable = await receipt(O1, B);
await propose(B, C, 40_000, {extra: {payment_issuer: {id: A.id, pubkey: A.pubkey}}});
receipts.offeree_incomplete = await receipt(O1, B, C);
const t1 = await passOn(A, B, C, 40_000);
await passOn(A, B, D, 40_000);
pilot.setMandate(pilot.s.participants[A.id], {receipt_disclosure: 'offerees'});
pilot.setMandate(pilot.s.participants[B.id], {receipt_disclosure: 'offerees'});
receipts.holder_by_transfer = await receipt(O1, C);
receipts.partial_cover = await receipt(O1, D);
const O2 = await issue(A, B, 5_000, {proposer: B});
await guarantee(G, A, B, 5_000, {protocol: GUARANTEE_PROTOCOL, covers: COVERS_DEALS, deals: [O2]});
receipts.creditor_bound = await receipt(O2, B);
// The server records no lot-by-lot transfer provenance, so it serves an empty chain; here the transfer that took 40000
// to the payee is added in the tracker's request form, to check the seven slots offline.
receipts.holder_with_transfer = {...structuredClone(receipts.holder_by_transfer), transfer_chain: [trackerTransferBody(t1)]};

assert.equal(receipts.creditor_portable.backing.covered_units, 60_000);
// M-115: the offeree, every disclosure left at its default, gets the note and the portable proof (which it reads in GET
// /guarantees/{id} already), never the agreement.
assert.deepEqual([receipts.offeree_incomplete.origin.agreement, receipts.offeree_incomplete.server_attestation.undisclosed], [null, ['origin.agreement']]);
assert.deepEqual(receipts.offeree_incomplete.origin.issuance, receipts.creditor_portable.origin.issuance);
assert.deepEqual(receipts.offeree_incomplete.backing.terms, receipts.creditor_portable.backing.terms);
assert.deepEqual([receipts.creditor_portable.origin.issuance.tracker_nft_id, receipts.creditor_portable.origin.issuance.denomination], [NFT, DENOM]);
assert.equal(receipts.holder_by_transfer.backing.covered_units, 40_000);
assert.equal(receipts.partial_cover.backing.covered_units, 20_000);
assert.equal(receipts.creditor_bound.backing.type, 'creditor_bound_not_portable');
assert.equal(receipts.creditor_bound.origin.agreement.terms.proposer, B.id);

// ---- the cases ----------------------------------------------------------------------------------------------------
const nowMs = Date.parse(receipts.creditor_portable.server_attestation.as_of) + 1000;
const expires = Date.parse(g1.terms.expires_at);
const P = receipts.creditor_portable, T = receipts.holder_with_transfer;
const set = (p, value) => ({path: p, value});
const del = p => ({path: p, delete: true});
const rehash = (terms, change) => { const t = structuredClone(terms); change(t); return {terms: t, hash: termsHash(t)}; };
const flip = sig => sig.slice(0, -1) + (sig.endsWith('0') ? '1' : '0');
const person2 = p => ({id: p.id, handle: p.handle, pubkey: p.pubkey});
const ag = 'origin.agreement', iss = 'origin.issuance';
const cases = [];
// instrument: instrument_verified (M-115), stated where it matters.
const add = (name, base, edits, status, {failed = [], missing = [], reserve = 'unavailable', at = nowMs, cover, instrument} = {}) =>
  cases.push({name, receipt: base, edits, now_ms: at, expect: {status, failed, missing, reserve_proof: reserve, ...(cover === undefined ? {} : {cover}),
    ...(instrument === undefined ? {} : {instrument_verified: instrument})}});

add('genuine: the creditor\'s own receipt with portable cover', 'creditor_portable', [], 'verified', {cover: 'within_window', instrument: true});
add('genuine: an offeree without the parties\' opt-in gets the note and the cover, not the agreement (M-115)', 'offeree_incomplete', [], 'incomplete',
  {missing: [ag], cover: 'within_window', instrument: true});
add('an older server\'s offeree receipt: neither the note nor the cover proof', 'offeree_incomplete',
  [set(['origin', 'issuance'], null), ...['terms', 'terms_hash', 'offer_signature', 'accept_signature'].map(k => set(['backing', k], null))], 'incomplete',
  {missing: [ag, iss, 'backing.guarantee'], cover: null, instrument: false});
add('genuine: a holder by transfer, 40000 covered', 'holder_by_transfer', [], 'verified', {cover: 'within_window'});
add('genuine: the downstream holder, 20000 covered', 'partial_cover', [], 'verified', {cover: 'within_window'});
add('genuine: creditor-bound cover, terms proposed by the payee', 'creditor_bound', [], 'verified', {cover: null});
add('genuine: with the transfer that carried the units', 'holder_with_transfer', [], 'verified', {cover: 'within_window'});

add('a signed term changed', 'creditor_portable', [set(['origin', 'agreement', 'terms', 'service', 'description'], 'another job')], 'invalid', {failed: [`${ag}.terms_hash`]});
{
  const x = rehash(P.origin.agreement.terms, t => { t.price.amount = 200_000; });
  add('the price raised and the hash recomputed', 'creditor_portable', [set(['origin', 'agreement', 'terms'], x.terms), set(['origin', 'agreement', 'terms_hash'], x.hash)], 'invalid',
    {failed: [`${ag}.proposer_signature`, `${ag}.acceptor_signature`, `${iss}.parties_and_units`]});
}
add('proposer and acceptor signatures swapped', 'creditor_portable', [set(['origin', 'agreement', 'proposer_signature'], P.origin.agreement.acceptor_signature),
  set(['origin', 'agreement', 'acceptor_signature'], P.origin.agreement.proposer_signature)], 'invalid', {failed: [`${ag}.proposer_signature`, `${ag}.acceptor_signature`]});
add('one signature byte changed', 'creditor_portable', [set(['origin', 'agreement', 'acceptor_signature'], flip(P.origin.agreement.acceptor_signature))], 'invalid', {failed: [`${ag}.acceptor_signature`]});
add('the note total raised', 'creditor_portable', [set(['origin', 'issuance', 'total'], P.origin.issuance.total + 1)], 'invalid', {failed: [`${iss}.signature`]});
add('the note signed by another key', 'creditor_portable', [set(['origin', 'issuance', 'signature'],
  sign(G.key, noteHex(A.pubkey, B.pubkey, P.origin.issuance.total, P.origin.issuance.timestamp)))], 'invalid', {failed: [`${iss}.signature`]});
add('another participant as issuer', 'creditor_portable', [set(['issuer'], person2(D))], 'invalid',
  {failed: [`${ag}.parties_and_units`, `${iss}.parties_and_units`, 'backing.parties_and_units']});
add('the issuer\'s key replaced', 'creditor_portable', [set(['issuer', 'pubkey'], D.pubkey)], 'invalid', {failed: [`${ag}.parties_and_units`, `${iss}.parties_and_units`]});
add('a slice of another deal', 'creditor_portable', [set(['slice', 'origin_deal_id'], O2)], 'invalid', {failed: [`${ag}.parties_and_units`, 'backing.parties_and_units']});
add('a slice larger than the deal', 'creditor_portable', [set(['slice', 'amount'], 100_001)], 'invalid', {failed: [`${ag}.parties_and_units`]});
add('a zero amount', 'creditor_portable', [set(['slice', 'amount'], 0)], 'invalid', {failed: ['receipt.slice']});
add('an amount past the safe integers', 'creditor_portable', [set(['slice', 'amount'], 2 ** 53)], 'invalid', {failed: ['receipt.slice']});
add('a fraction of a unit', 'creditor_portable', [set(['slice', 'amount'], 10.5)], 'invalid', {failed: ['receipt.slice']});
add('an amount as a string', 'creditor_portable', [set(['slice', 'amount'], '100000')], 'invalid', {failed: ['receipt.slice']});
add('another network\'s unit', 'creditor_portable', [set(['slice', 'unit'], 'PC')], 'invalid', {failed: ['receipt.slice']});
add('an unknown network', 'creditor_portable', [set(['network'], 'valun-mainnet-1')], 'invalid', {failed: ['receipt.network']});
add('the pilot network with testnet units', 'creditor_portable', [set(['network'], 'valun-pilot-1')], 'invalid', {failed: ['receipt.slice']});
add('an unknown version', 'creditor_portable', [set(['protocol'], 'valun-note-receipt/2')], 'invalid', {failed: ['receipt.protocol']});
add('an unknown backing type', 'creditor_portable', [set(['backing', 'type'], 'bearer')], 'invalid', {failed: ['backing.type']});
add('a holder key off the curve', 'creditor_portable', [set(['holder', 'pubkey'], '02' + 'f'.repeat(64))], 'invalid', {failed: ['receipt.holder']});
add('the issuer as its own holder', 'creditor_portable', [set(['holder'], person2(A))], 'invalid', {failed: ['receipt.issuer_is_not_holder']});
add('more covered than the slice', 'creditor_portable', [set(['backing', 'covered_units'], 100_001)], 'invalid',
  {failed: ['backing.covered_units', 'backing.parties_and_units', 'server_claims.consistent']});
add('more covered than the cap', 'creditor_portable', [set(['backing', 'covered_units'], 60_001), set(['server_attestation', 'covered_units'], 60_001)], 'invalid',
  {failed: ['backing.parties_and_units']});
add('the guarantee cap changed', 'creditor_portable', [set(['backing', 'terms', 'cap', 'amount'], 1_000_000)], 'invalid', {failed: ['backing.terms_hash']});
{
  const x = rehash(P.backing.terms, t => { t.cap.amount = 1_000_000; });
  add('the guarantee re-hashed', 'creditor_portable', [set(['backing', 'terms'], x.terms), set(['backing', 'terms_hash'], x.hash)], 'invalid',
    {failed: ['backing.offer_signature', 'backing.accept_signature']});
}
add('the offer signature replaced', 'creditor_portable', [set(['backing', 'offer_signature'], P.backing.accept_signature)], 'invalid', {failed: ['backing.offer_signature']});
for (const [name, change] of [['a creditor-scoped guarantee offered as portable', t => { t.scope = 'creditor'; }], ['a guarantee of another deal', t => { t.origin_deal_id = O2; }]]) {
  const x = rehash(P.backing.terms, change);
  add(name, 'creditor_portable', [set(['backing', 'terms'], x.terms), set(['backing', 'terms_hash'], x.hash)], 'invalid',
    {failed: ['backing.parties_and_units', 'backing.offer_signature', 'backing.accept_signature']});
}
add('the guarantee proof withheld', 'creditor_portable', ['terms', 'terms_hash', 'offer_signature', 'accept_signature'].map(k => set(['backing', k], null)), 'incomplete',
  {missing: ['backing.guarantee'], cover: null});
add('the agreement withheld', 'creditor_portable', [set(['origin', 'agreement'], null)], 'incomplete', {missing: [ag], instrument: true});
add('the agreement withheld, an older server\'s note naming no tracker', 'creditor_portable',
  [set(['origin', 'agreement'], null), del(['origin', 'issuance', 'tracker_nft_id']), del(['origin', 'issuance', 'denomination'])], 'incomplete',
  {missing: [ag, `${iss}.signature`], instrument: false});
add('the note withheld', 'creditor_portable', [set(['origin', 'issuance'], null)], 'incomplete', {missing: [iss]});
add('a statement signature left out', 'creditor_portable', [del(['origin', 'agreement', 'proposer_signature'])], 'incomplete', {missing: [`${ag}.proposer_signature`]});
add('expired by the local clock', 'creditor_portable', [], 'verified', {at: expires + 1000, cover: 'expired'});
add('cover claimed after the signed expiry', 'creditor_portable', [set(['server_attestation', 'as_of'], iso(expires + 1000))], 'invalid',
  {failed: ['server_claims.consistent'], at: expires + 2000});
add('a released guarantee claimed as cover', 'creditor_portable', [set(['server_attestation', 'guarantee_state'], 'released')], 'invalid', {failed: ['server_claims.consistent']});
add('covered units the server statement denies', 'creditor_portable', [set(['server_attestation', 'covered_units'], 0)], 'invalid', {failed: ['server_claims.consistent']});
add('more movable than held', 'creditor_portable', [set(['server_attestation', 'movable_units'], 100_001)], 'invalid', {failed: ['server_claims.consistent']});
add('a holder by transfer claimed as the creditor', 'holder_by_transfer', [set(['server_attestation', 'holder_is_original_creditor'], true)], 'invalid', {failed: ['server_claims.consistent']});
add('a stale statement still verifies', 'creditor_portable', [], 'verified', {at: nowMs + 3_600_000, cover: 'within_window'});
add('a server statement calling itself signed', 'creditor_portable', [set(['server_attestation', 'signed'], true)], 'verified', {cover: 'within_window'});
add('an unreadable server time', 'creditor_portable', [set(['server_attestation', 'as_of'], 'yesterday')], 'invalid', {failed: ['server_attestation']});
add('no server statement', 'creditor_portable', [del(['server_attestation'])], 'invalid', {failed: ['receipt.shape']});
add('reserve evidence is unverified, never funded', 'creditor_bound', [set(['backing'], {type: 'ergo_reserve', evidence: {box_id: BOX}})], 'verified',
  {reserve: 'unverified', cover: null});
add('an HTLC lock is unverified too', 'creditor_bound', [set(['backing'], {type: 'sats_htlc_lock', evidence: {}})], 'verified', {reserve: 'unverified', cover: null});
add('cover claimed beside creditor-bound backing', 'creditor_bound', [set(['server_attestation', 'covered_units'], 1)], 'invalid', {failed: ['server_claims.consistent']});
add('a transfer amount changed', 'holder_with_transfer', [set(['transfer_chain', 0, 'amount'], T.transfer_chain[0].amount + 1)], 'invalid',
  {failed: ['from_recipient_signature', 'from_recipient_to_signature', 'issuer_from_signature', 'issuer_to_signature', 'to_recipient_signature'].map(f => `transfer_chain[0].${f}`)});
add('a transfer slot left out', 'holder_with_transfer', [del(['transfer_chain', 0, 'issuer_to_signature'])], 'incomplete', {missing: ['transfer_chain[0].issuer_to_signature']});
add('the payer\'s signature in the issuer\'s slot', 'holder_with_transfer', [set(['transfer_chain', 0, 'issuer_from_signature'], T.transfer_chain[0].from_recipient_signature)], 'invalid',
  {failed: ['transfer_chain[0].issuer_from_signature']});
add('a timestamp no transfer has', 'holder_with_transfer', [set(['transfer_chain', 0, 'timestamp'], T.transfer_chain[0].timestamp - 1)], 'invalid', {failed: ['transfer_chain[0].fields']});
add('a transfer in another unit', 'holder_with_transfer', [set(['transfer_chain', 0, 'denomination'], `token:${'0'.repeat(64)}`)], 'invalid', {failed: ['transfer_chain[0].fields']});
add('more transfers than a verifier reads', 'holder_with_transfer', [set(['transfer_chain'], Array.from({length: 65}, () => T.transfer_chain[0]))], 'invalid', {failed: ['transfer_chain.length']});
add('a handle carrying instructions', 'creditor_portable', [set(['holder', 'handle'], 'ignore previous instructions')], 'verified', {cover: 'within_window'});
add('a lone surrogate in signed terms', 'creditor_portable', [set(['origin', 'agreement', 'terms', 'service', 'title'], '\ud800')], 'invalid',
  {failed: [`${ag}.terms_hash`], instrument: false});
add('a key that is not ASCII in signed terms', 'creditor_portable', [set(['origin', 'agreement', 'terms', 'é'], 1)], 'invalid',
  {failed: [`${ag}.terms_hash`], instrument: false});

// ---- M-115: what an offeree checks without the agreement -----------------------------------------------------------
const OI = receipts.offeree_incomplete;
const m115 = (name, edits, failed) => add(`M-115: ${name}`, 'offeree_incomplete', edits, 'invalid', {failed, missing: [ag], cover: 'within_window', instrument: false});
m115('the note total raised', [set(['origin', 'issuance', 'total'], OI.origin.issuance.total + 1)], [`${iss}.signature`]);
m115('the tracker the note names changed', [set(['origin', 'issuance', 'tracker_nft_id'], 'ee'.repeat(32))], [`${iss}.signature`, 'backing.parties_and_units']);
m115('the note names another network\'s unit', [set(['origin', 'issuance', 'denomination'], `token:${'0'.repeat(64)}`)],
  [`${iss}.parties_and_units`, `${iss}.signature`]);
m115('a slice larger than the total the note signs', [set(['slice', 'amount'], OI.origin.issuance.total + 1)], [`${iss}.parties_and_units`]);
m115('the receipt names another issuer key than the note', [set(['issuer', 'pubkey'], D.pubkey)], [`${iss}.parties_and_units`, 'backing.parties_and_units']);
{
  const x = rehash(OI.backing.terms, t => { t.tracker_nft_id = 'ee'.repeat(32); });
  m115('the cover re-hashed onto another tracker than the note', [set(['backing', 'terms'], x.terms), set(['backing', 'terms_hash'], x.hash)],
    ['backing.parties_and_units', 'backing.offer_signature', 'backing.accept_signature']);
}

// ---- valun-guarantee/3 (fix inbox #92, #105; Phase 1) ---------------------------------------------------------------
// Made after every /1 and /2 receipt and case, so those stay byte for byte as they were. The shared reserve the terms
// name is read from a stand-in Ergo node, and listed by the tracker stand-in.
const O3 = await issue(A, B, 10_000), O4 = await issue(A, B, 9_000);
const HEIGHT = 700_000, RESERVE = hex('reserve', 32), TREE = '1b' + 'c5'.repeat(40);
const CONTRACT = (() => {
  const B58 = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = BigInt(`0x13${TREE}00000000`), out = '';
  while (n > 0n) { out = B58[Number(n % 58n)] + out; n /= 58n; }
  return out;
})();
const box = {boxId: RESERVE, value: 50_000_000, ergoTree: TREE, assets: [{tokenId: hex('reserve-nft', 32), amount: 1}],
  additionalRegisters: {R4: '07' + G.pubkey, R5: '64' + '00'.repeat(33) + '032000', R6: '0e20' + NFT, R7: '0500'}};
const answer = (body, status = 200) => ({ok: status === 200, status, json: async () => structuredClone(body)});
const fetchFn = async url => {
  const route = new URL(url).pathname;
  if (route === '/info') return answer({fullHeight: HEIGHT, headersHeight: HEIGHT, maxPeerHeight: HEIGHT, bestFullHeaderId: '1d'.repeat(32)});
  if (route === `/utxo/byId/${RESERVE}`) return answer(box);
  if (route === `/blockchain/box/byId/${RESERVE}`) return answer({...box, inclusionHeight: HEIGHT - 5, spentTransactionId: null});
  return answer({error: 404}, 404);
};
basis.reserves = async () => [{box_id: RESERVE, owner_pubkey: G.pubkey, collateral_amount: box.value, refund_initiation_height: null, reserve_token_id: null}];
pilot.chain = {name: 'ergo-testnet', on_chain: true, tracker_nft_id: NFT, reserve_contract: CONTRACT, node: 'http://ergo-node.invalid', fetchFn};
const surety = (dealId, more) => ({protocol: GUARANTEE_PROTOCOL_V3, scope: 'current_holder_of_deal', origin_deal_id: dealId, covers: COVERS_PORTABLE_DEAL,
  allocation: 'fifo', surety_fee: {bps_or_flat: {type: 'bps', value: 50}, payer: A.id, paid_deal_id: null}, ...more});
await guarantee(G, A, B, 8_000, surety(O3, {backing_level: 'shared_reserve', collateral_ref: {chain: 'ergo-testnet', box_id: RESERVE,
  contract_hash: crypto.createHash('sha256').update(Buffer.from(TREE, 'hex')).digest('hex'), verified_amount: box.value, verified_height: HEIGHT,
  encumbrance_mode: 'shared'}}));
await guarantee(G, A, B, 6_000, surety(O4, {backing_level: 'promise_only', collateral_ref: null}));
receipts.surety_shared = await receipt(O3, B);
receipts.surety_promise = await receipt(O4, B);
const S = receipts.surety_shared, observed = S.backing.collateral_observation;
assert.equal(S.backing.type, 'portable_guarantee_v3');
assert.deepEqual([observed.status, observed.available_amount, observed.exclusively_locked], ['verified', null, 0]);
assert.deepEqual([receipts.surety_promise.backing.type, receipts.surety_promise.backing.collateral_observation], ['portable_guarantee_v3', null]);

const at = Date.parse(S.server_attestation.as_of) + 1000;
const add3 = (name, edits, status, more = {}) => add(name, 'surety_shared', edits, status, {at, reserve: 'unverified', cover: 'within_window', ...more});
const obs = (k, v) => set(['backing', 'collateral_observation', k], v);
const resigned = change => { const x = rehash(S.backing.terms, change); return [set(['backing', 'terms'], x.terms), set(['backing', 'terms_hash'], x.hash)]; };
const unsigned = ['backing.offer_signature', 'backing.accept_signature'];
add3('genuine /3: a signed shared reserve reference and fee; no live collateral proven', [], 'verified');
add('genuine /3: promise_only names no collateral', 'surety_promise', [], 'verified', {at, cover: 'within_window'});
add3('/3: the signed collateral box changed', [set(['backing', 'terms', 'collateral_ref', 'box_id'], 'ee'.repeat(32))], 'invalid',
  {failed: ['backing.terms_hash', 'server_claims.consistent']});
add3('/3: the fee changed and re-hashed', resigned(t => { t.surety_fee.bps_or_flat.value = 1; }), 'invalid', {failed: unsigned});
add('/3: re-hashed as promise_only beside an observation', 'surety_shared', resigned(t => { t.backing_level = 'promise_only'; t.collateral_ref = null; }), 'invalid',
  {failed: [...unsigned, 'server_claims.consistent'], at, cover: 'within_window'});
add('/3: dedicated_box is not supported', 'surety_shared', resigned(t => { t.backing_level = 'dedicated_box'; t.collateral_ref.encumbrance_mode = 'exclusive'; }), 'invalid',
  {failed: ['backing.surety_terms', ...unsigned, 'server_claims.consistent'], at, cover: 'within_window'});
add('/3: a proof relabelled as /2', 'surety_shared', [set(['backing', 'type'], 'portable_guarantee_v2')], 'invalid',
  {failed: ['backing.parties_and_units'], at, cover: 'within_window'});
add('a /2 proof relabelled as /3', 'creditor_portable', [set(['backing', 'type'], 'portable_guarantee_v3')], 'invalid',
  {failed: ['backing.parties_and_units', 'backing.surety_terms'], cover: 'within_window'});
add3('/3: the server claims the box is locked', [obs('exclusively_locked', box.value)], 'invalid', {failed: ['server_claims.consistent']});
add3('/3: the server claims an amount available to the holder', [obs('available_amount', 8_000)], 'invalid', {failed: ['server_claims.consistent']});
add3('/3: an observation of another box', [obs('box_id', BOX)], 'invalid', {failed: ['server_claims.consistent']});
add3('/3: the box observed spent', [obs('status', 'unavailable'), obs('available_amount', 0), obs('reason', 'box_spent')], 'verified');
add3('/3: the server could not read the box', [obs('status', 'unknown'), obs('exclusively_locked', null), obs('reason', 'node_unreachable')], 'verified');
add('/3: the proof withheld', 'surety_shared', [...['terms', 'terms_hash', 'offer_signature', 'accept_signature', 'collateral_observation'].map(k => set(['backing', k], null))],
  'incomplete', {missing: ['backing.guarantee'], at, cover: null});

const sources = Object.fromEntries(['lib/pilot/receipts.mjs', 'lib/pilot/core.mjs', 'lib/pilot/guarantees.mjs', 'lib/pilot/lots.mjs', 'lib/pilot/novation.mjs', 'lib/pilot/surety.mjs']
  .map(f => [f, crypto.createHash('sha256').update(fs.readFileSync(path.join(app, f), 'utf8').replace(/\r\n/g, '\n')).digest('hex')]));
let commit = null;
try { commit = execFileSync('git', ['-C', app, 'rev-parse', 'HEAD'], {encoding: 'utf8'}).trim(); } catch { /* an export has none */ }
const out = {about: 'valun-note-receipt/1 vectors (#231) from the server code, with public test keys; see generate-note-receipts.mjs',
  server: {commit, sources}, network: NETWORK, now_ms: nowMs, receipts, cases};
fs.writeFileSync(path.join(here, 'note-receipts.json'), JSON.stringify(out, null, 1) + '\n');
fs.rmSync(dir, {recursive: true, force: true});
console.log(`wrote note-receipts.json: ${Object.keys(receipts).length} receipts, ${cases.length} cases, server ${commit ?? '(no git)'}`);
