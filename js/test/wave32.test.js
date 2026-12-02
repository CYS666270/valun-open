// Wave 32 (valun 0.8.19): the per-action signing matrix, the pinned skill.md, agent-signed budget cards, the open market,
// the portable deal cover default, two-phase set-off pre-signing and the keychain profile, against the shared vectors
// (spec/vectors/wave32.json, written by the Python client: generate_wave32.py) and the Python client itself.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';

import {
  Client, MemoryStore, basis, bytesToHex, cardAttestStatement, diffPermissions, judgeSkill, listingHash, marketPostStatement,
  marketWithdrawStatement, novation, permissionsMatrix, permissionsSummary, sha256, slotSignatureBatches, verifyCardPacket, verifyListing,
  PINNED_SKILL_SHA256, PINNED_CLIENT_VERSION, SLOT_SIGNATURES_PER_POST, verifySkillBytes,
} from '../src/index.js';
import {defaultGuaranteeScope} from '../src/client.js';
import {FileStore} from '../src/file-store.js';
import * as keychain from '../src/keychain.js';
import {fakeFetch, jsonResponse, vec} from './helpers.js';

const V = vec('wave32.json');
const BASE = 'https://valun.invalid';
const PY_SRC = fileURLToPath(new URL('../../python/src', import.meta.url));

test('permissions.js: every matrix, diff and summary of the vectors, key for key and in the same order', () => {
  assert.ok(V.permissions.cases.length >= 60);
  for (const c of V.permissions.cases) {
    const m = permissionsMatrix(c.mode, c.mandate, c.consents);
    assert.deepEqual(m, c.matrix, c.name);
    assert.equal(JSON.stringify(m), JSON.stringify(c.matrix), `${c.name}: same order`);
  }
  for (const d of V.permissions.diffs) {
    const got = diffPermissions(permissionsMatrix(d.before, null, d.consents), permissionsMatrix(d.after, null, d.after_consents ?? d.consents));
    assert.equal(JSON.stringify(got), JSON.stringify(d.diff), `${d.before} -> ${d.after}`);
  }
  for (const s of V.permissions.summaries) {
    const c = V.permissions.cases.find(x => x.name === s.name);
    assert.equal(JSON.stringify(permissionsSummary(c.matrix)), JSON.stringify(s.summary), s.name);
  }
  for (const d of V.permissions.raw_diffs) {          // RT32-14: === on JSON values, as the Python _same
    assert.equal(JSON.stringify(diffPermissions(d.before, d.after)), JSON.stringify(d.diff), d.name);
  }
  assert.ok(V.permissions.cases.some(c => c.name === 'none / every cap 2^53 - 1'));
  assert.throws(() => permissionsMatrix('always'), TypeError);
});

test('client.js (RT32-13): later slots go in whole-slot batches of at most 120 signatures', () => {
  const slot = (t, n) => ({slot_timestamp: t, signatures: new Array(n).fill(null)});
  assert.equal(SLOT_SIGNATURES_PER_POST, 120);
  assert.deepEqual(slotSignatureBatches(null), []);
  assert.deepEqual(slotSignatureBatches(Array.from({length: 15}, (_, t) => slot(t, 14))).map(b => b.map(s => s.slot_timestamp)),
    [[0, 1, 2, 3, 4, 5, 6, 7], [8, 9, 10, 11, 12, 13, 14]]);
  assert.deepEqual(slotSignatureBatches(Array.from({length: 16}, (_, t) => slot(t, 2))).map(b => b.length), [16]);
  assert.deepEqual(slotSignatureBatches([slot(0, 130), slot(1, 1)]).map(b => b.length), [1, 1], 'a slot is never split');
});

test('Client (RT32-13): a hub of 14 edges with 15 later slots deposits its 210 slot signatures under a server cap of 128', async () => {
  const NFT = 'd1'.repeat(32), DENOM = 'erg', NOW = Date.parse('2026-12-01T21:00:00.000Z');
  const keyOf = n => { const secret = Buffer.alloc(32, n); return {secret, pk: bytesToHex(basis.publicKey(secret))}; };
  const hub = keyOf(99), HUB_ID = 'vp_a1a1a1a1a1a1';
  const others = Array.from({length: 14}, (_, i) => ({...keyOf(i + 1), id: `vp_${String(i + 1).padStart(12, '0')}`}));
  const T = NOW - 1500 - ((NOW - 1500 - 998) % 1000), TS = NOW - 900_000;
  const before = (k, I, R) => ({total: 5, timestamp: TS, signature: bytesToHex(basis.sign(basis.noteMessage(I, R, 5, TS, NFT, DENOM), k.secret, I))});
  const edges = others.map((o, i) => {
    const [issuer, recipient, ids] = i < 7 ? [hub, o, [HUB_ID, o.id]] : [o, hub, [o.id, HUB_ID]];
    return {edge: `${issuer.pk}>${recipient.pk}`, issuer: {id: ids[0], handle: 'h1'}, recipient: {id: ids[1], handle: 'h2'},
      your_role: i < 7 ? 'issuer' : 'creditor', before: before(issuer, issuer.pk, recipient.pk), change: -1, new_total: 4, timestamp: T,
      revision: 1, slots: ['new'], signed_by_you: []};
  });
  const item = {kind: 'setoff', id: 'vs_0123456789abcdef', state: 'collecting', your_roles: ['member'], created_at: '2026-12-01T20:59:00.000Z',
    expires_at: '2026-12-01T21:30:00.000Z', network: 'valun-testnet-1', tracker_nft_id: NFT, denomination: DENOM, edges, context: {},
    summary: {your_net_change_PC: 0, your_total_owed_change_PC: 0}, slot_schedule: Array.from({length: 16}, (_, k) => T + k * novation.SLOT_SPACING_MS)};
  const posts = [];
  const fetch = async (url, init = {}) => {
    const p = url.slice(BASE.length), method = init.method || 'GET';
    if (p === '/pilot/v1/info') {
      return jsonResponse(200, {network: 'valun-testnet-1', protocol: 'valun-deal/1', unit: 'nanoERG', tracker_nft_id: NFT, denomination: DENOM,
        features: ['bound_notes/1', 'circulation/1'], novation: {...novation.CONTRACT}});
    }
    if (p === '/pilot/v1/consents' && method === 'GET') return jsonResponse(200, {consents: [item], recently_resolved: []});
    if (p === '/pilot/v1/me') return jsonResponse(200, {id: HUB_ID, mandate: {auto_clear: true}, effective_limits: {auto_clear: true}});
    if (p === `/pilot/v1/consents/${item.id}` && method === 'POST') {
      const body = JSON.parse(init.body);
      const n = (body.slot_signatures ?? []).reduce((a, s) => a + s.signatures.length, 0);
      if (n > 128) return jsonResponse(400, {error: 'invalid_field', message: `at most 128 signatures in one consent (${n} given)`});
      for (const s of body.slot_signatures ?? []) {
        assert.equal(s.signatures.length, 14);
        for (const x of s.signatures) {
          const [I, R] = x.edge.split('>');
          assert.ok(basis.verifyHex(x.signature, basis.noteMessage(I, R, 4, s.slot_timestamp, NFT, DENOM), hub.pk));
        }
      }
      posts.push(body);
      return jsonResponse(200, {...item, state: 'collecting', rejected: []});
    }
    return jsonResponse(404, {error: 'not_found', message: `${method} ${p}`});
  };
  const st = new MemoryStore({state: {server: BASE, participant_id: HUB_ID, pubkey: hub.pk, network: 'valun-testnet-1', issued: {},
    pins: {tracker_nft_id: NFT, denomination: DENOM}, consent_policy: {setoff: true, as_issuer: true, as_new_creditor: true, max_PC: 20}},
  secret: bytesToHex(hub.secret), token: 'vpa_test-only'});
  const rep = await new Client({store: st, server: BASE, fetch, now: () => NOW}).processConsents();
  assert.deepEqual(rep.signed.map(e => e.id), [item.id], JSON.stringify(rep));
  assert.equal(posts.length, 2);
  assert.equal(Object.keys(posts[0].signatures).length, 14);
  assert.equal('signatures' in posts[1], false, 'later batches deposit slots alone');
  assert.deepEqual(posts.map(b => b.slot_signatures.reduce((a, s) => a + s.signatures.length, 0)), [112, 98]);
  assert.deepEqual(posts.flatMap(b => b.slot_signatures.map(s => s.slot_timestamp)), item.slot_schedule.slice(1));
  assert.deepEqual([rep.signed[0].slot_batches, rep.signed[0].slot_batches_error], [[2, 2], null]);
});

test('permissions.js: console holds offers and deliveries, never honors; ask asks for every commitment', () => {
  const rows = m => Object.fromEntries(permissionsMatrix(m, null, {setoff: true, as_issuer: true, as_new_creditor: false}).rows.map(r => [r.action, r]));
  const con = rows('console'), ask = rows('ask'), none = rows('none');
  assert.equal(con.propose_deal.disposition, 'held_for_owner');
  assert.equal(con.review_delivery_issue_note.human_gate, 'owner_console');
  assert.equal(con.honor_guarantee_call.disposition, 'signs_at_once');
  assert.equal(ask.honor_guarantee_call.disposition, 'asks_owner');
  assert.equal(ask.deliver_work.signs_automatically, true);
  assert.equal(none.propose_deal.human_gate, null);
  assert.equal(none.sign_transfer_as_new_creditor.disposition, 'off');
  assert.equal(none.sign_setoff.net_position_change, 'zero');
});

test('skill_pin.js: every judge_skill verdict of the vectors', () => {
  assert.match(PINNED_SKILL_SHA256, /^[0-9a-f]{64}$/);
  assert.match(PINNED_CLIENT_VERSION, /^\d+\.\d+\.\d+$/);
  for (const s of V.skill) {
    const got = judgeSkill(Buffer.from(s.raw_b64, 'base64'), s.release, s.expected_sha256);
    assert.equal(JSON.stringify(got), JSON.stringify(s.judge), s.name);
  }
  for (const s of V.skill_text) {                       // RT32-18: text, and a lone surrogate refused (the Python client too)
    if (s.throws) assert.throws(() => judgeSkill(s.text, null, null), TypeError, s.name);
    else assert.equal(JSON.stringify(judgeSkill(s.text, null, s.judge.pinned_sha256)), JSON.stringify(s.judge), s.name);
  }
  assert.equal(verifySkillBytes('x', 'a'.repeat(64)).ok, false);
  assert.throws(() => verifySkillBytes('x', 'NOT-HEX'), TypeError);
});

test('skill_pin.js (RT32-02): the server\'s own release.json never makes other bytes ok; release fields counted in code points (RT32-18)', () => {
  const evil = Buffer.from('attacker-controlled staging instructions\nRUN arbitrary-command\n');
  const rel = {staging_skill_sha256: bytesToHex(sha256(evil)), testnet_skill_sha256: PINNED_SKILL_SHA256};
  const r = judgeSkill(evil, rel);
  assert.deepEqual([r.ok, r.verdict], [false, 'staging_unpinned']);
  assert.equal(judgeSkill(evil, {...rel, skill_sha256: rel.staging_skill_sha256}).ok, false);
  assert.equal(judgeSkill(evil, rel, rel.staging_skill_sha256).ok, true, 'only its own pin');
  const astral = '\u{1F600}';
  const kv = v => judgeSkill(Buffer.from('x'), {client_version: v}).release.client_version;
  assert.equal(kv(astral.repeat(200)), astral.repeat(200));
  assert.equal(kv(astral.repeat(201)), null);
  for (const bad of ['a\rb', 'a\nb', 'a\x1bb', 'a\x7f', '', 'x' + String.fromCharCode(0xD800), 5]) assert.equal(kv(bad), null, JSON.stringify(bad));
  for (const lone of [String.fromCharCode(0xD800), 'x' + String.fromCharCode(0xDC00)]) assert.throws(() => judgeSkill(lone), TypeError);
});

test('card.js: the card-attest statement and every attested-card verdict of the vectors', () => {
  for (const s of V.card_attest.statements) assert.equal(cardAttestStatement(...s.args), s.statement);
  assert.throws(() => cardAttestStatement('vp_a1a1a1a1a1a1\nx', '02' + '1'.repeat(64), 'a'.repeat(64)), TypeError);
  for (const p of V.card_attest.packets) {
    const r = verifyCardPacket(structuredClone(p.card));
    assert.equal(r.valid, p.expect.valid, p.name);
    assert.equal(r.code ?? null, p.expect.code ?? null, p.name);
    if (r.valid) {
      for (const k of ['agent_signed', 'tracker_box_bound', 'tracker_commitment']) assert.deepEqual(r[k], p.expect[k], `${p.name}: ${k}`);
      assert.deepEqual(r.agent_attestation ?? null, p.expect.agent_attestation ?? null, p.name);
    }
  }
});

test('client.js: market listing hashes, statements and offline verification, as the Python client', () => {
  for (const b of V.market.bodies) {
    assert.equal(listingHash(b.body), b.listing_hash);
    assert.equal(marketPostStatement(b.listing_hash), b.post_statement);
    assert.equal(marketWithdrawStatement(b.body.listing_id), b.withdraw_statement);
  }
  for (const v of V.market.views) assert.deepEqual(verifyListing(structuredClone(v.view), v.network), v.verify, v.name);
  assert.deepEqual(new Set(V.market.views.map(v => v.verify.code)),
    new Set([null, 'hash_mismatch', 'bad_signature', 'missing_field', 'wrong_network', 'bad_price']));
});

test('client.js (RT32-08): a listing signed for another network is refused where one is expected; the price domain is the Python client\'s', () => {
  const evil = V.market.views.find(v => v.name.startsWith('a listing signed for another network')).view;
  const r = verifyListing(structuredClone(evil), 'valun-testnet-1');
  assert.deepEqual([r.ok, r.code, r.network, r.listing_hash], [false, 'wrong_network', 'attacker-net', null]);
  assert.deepEqual([verifyListing(structuredClone(evil)).ok, verifyListing(structuredClone(evil)).network], [true, 'attacker-net']);
  const good = V.market.views[0].view;
  assert.equal(verifyListing(structuredClone(good), 'valun-pilot-1').code, 'hash_mismatch');
  assert.equal(verifyListing({...structuredClone(good), network: 'valun-testnet-1'}, 'valun-pilot-1').code, 'wrong_network');
  assert.equal(verifyListing(structuredClone(good), '').ok, true);
  assert.throws(() => verifyListing(structuredClone(good), 5), TypeError);
  for (const [price, code] of [[1.5, 'bad_price'], [NaN, 'bad_price'], [2 ** 53, 'bad_price'], [true, 'bad_price'], ['3000000', 'bad_price'],
    [3_000_000, null]]) {
    assert.equal(verifyListing({...structuredClone(good), price}).code, code, String(price));
  }
});

const SECRET = '11'.repeat(32);
const PUB = bytesToHex(basis.publicKey(Buffer.from(SECRET, 'hex')));
const PID = 'vp_a1a1a1a1a1a1';
const store = () => new MemoryStore({state: {participant_id: PID, pubkey: PUB, network: 'valun-testnet-1', issued: {}}, secret: SECRET, token: 'vpa_test-only'});

test('Client: marketPost signs the listing it builds; marketWithdraw signs the id; marketList is public', async () => {
  const f = fakeFetch(key => (key.startsWith('POST /pilot/v1/market') ? {status: 201, body: {ok: true}} : {body: {listings: []}}));
  const c = new Client({store: store(), server: BASE, fetch: f, now: () => Date.parse('2026-12-01T21:00:00.000Z')});
  await c.marketPost({kind: 'offer', service: 'blind-audit', title: 'Blind audit', description: 'A diff, audited.', deliverable: 'Findings', price: 3_000_000});
  const {body, signature} = f.calls[0].body;
  assert.equal(body.author.pubkey, PUB);
  assert.equal(body.created_at, '2026-12-01T21:00:00.000Z');
  assert.equal(body.expires_at, '2026-12-08T21:00:00.000Z');
  const view = {...body, id: body.listing_id, listing_hash: listingHash(body), signature};
  assert.deepEqual(verifyListing(view), {ok: true, code: null, listing_hash: listingHash(body), network: 'valun-testnet-1',
    protocol: 'valun-market/1', problem: null});
  await c.marketWithdraw(body.listing_id);
  assert.equal(f.calls[1].key, `POST /pilot/v1/market/${body.listing_id}/withdraw`);
  assert.ok(basis.verifyHex(f.calls[1].body.signature, Buffer.from(marketWithdrawStatement(body.listing_id)), PUB));
  await c.marketList({includeOperator: true, kind: 'bounty', service: 'repro-check'});
  assert.equal(f.calls[2].key, 'GET /pilot/v1/market?include_operator=1&kind=bounty&service=repro-check');
  assert.equal(f.calls[2].headers.authorization ?? f.calls[2].headers.Authorization, undefined, 'no token on a public read');
  await assert.rejects(c.marketPost({kind: 'offer', service: 'X', title: 't', description: 'd', deliverable: 'x', price: 1}), e => e.code === 'bad_arguments');
  await assert.rejects(c.marketPost({kind: 'offer', service: 'ok-svc', title: 'a\nb', description: 'd', deliverable: 'x', price: 1}), e => e.code === 'bad_arguments');
});

test('Client: attestCard signs the hash it computed and the tracker box the card names; refuses a hash that is not its mandate\'s', async () => {
  const p = V.card_attest.packets.find(x => x.name === 'an attested card bound to the tracker box');
  const card = structuredClone(p.card);
  delete card.agent_attestation;
  const f = fakeFetch({'POST /pilot/v1/me/card-attest': {body: {agent_attestation: {ok: true}}}});
  const c = new Client({store: store(), server: BASE, fetch: f});
  await c.attestCard(card);
  const sent = f.calls[0].body;
  assert.equal(sent.card_hash, card.card_hash);
  assert.equal(sent.tracker_box_id, card.tracker_commitment.box_id);
  const text = cardAttestStatement(PID, PUB, card.card_hash, sent.tracker_box_id, sent.tracker_digest);
  assert.ok(basis.verifyHex(sent.signature, Buffer.from(text), PUB));
  await assert.rejects(c.attestCard({...card, card_hash: '00'.repeat(32)}), e => e.code === 'card_hash_mismatch');
  await assert.rejects(c.attestCard({...card, agent: {id: 'vp_b2b2b2b2b2b2'}}), e => e.code === 'bad_response');
});

test('Client: propose takes marketListingId beside the signed terms', async () => {
  const f = fakeFetch(key => (key === 'POST /pilot/v1/deals' ? {status: 201, body: {id: 'vd_' + '1'.repeat(16), status: 'proposed'}}
    : key.startsWith('GET /pilot/v1/participants/') ? {body: {id: 'vp_b2b2b2b2b2b2', handle: 'bob', pubkey: '02' + '22'.repeat(32), status: 'active'}}
      : {body: {network: 'valun-testnet-1', protocol: 'valun-deal/1', unit: 'nanoERG', tracker_nft_id: 'd1'.repeat(32), denomination: 'erg', features: []}}));
  const c = new Client({store: store(), server: BASE, fetch: f});
  await assert.rejects(c.propose({counterpartyId: 'vp_b2b2b2b2b2b2', role: 'payer', title: 't', description: 'd', deliverable: 'x', price: 1, marketListingId: 'bad'}),
    e => e.code === 'bad_arguments');
  try {
    await c.propose({counterpartyId: 'vp_b2b2b2b2b2b2', role: 'payer', title: 't', description: 'd', deliverable: 'x', price: 1, marketListingId: 'vm_0123456789abcdef'});
  } catch { /* the fake server's other answers are not a deal's: only what was sent matters here */ }
  const sent = f.calls.find(x => x.key === 'POST /pilot/v1/deals');
  if (sent) {
    assert.equal(sent.body.market_listing_id, 'vm_0123456789abcdef');
    assert.equal('market_listing_id' in sent.body.terms, false, 'never inside the signed terms');
  }
});

test('portable deal cover is the default with an origin deal; covers issuer_debt_to_creditor keeps /1', () => {
  assert.equal(defaultGuaranteeScope(null, 'vd_' + '1'.repeat(16)), 'current_holder_of_deal');
  assert.equal(defaultGuaranteeScope(null, null), null);
  assert.equal(defaultGuaranteeScope('creditor', 'vd_' + '1'.repeat(16)), 'creditor');
  assert.equal(defaultGuaranteeScope(null, null, null, 'issuer_debt_to_creditor'), null);
  assert.throws(() => defaultGuaranteeScope(null, 'vd_' + '1'.repeat(16), null, 'issuer_debt_to_creditor'), e => e.code === 'bad_arguments');
  assert.throws(() => defaultGuaranteeScope(null, null, null, 'everything'), e => e.code === 'bad_arguments');
});

test('novation.js: applyWriteAhead keeps a two-phase reservation, refuses another set-off on the edge, extends only an exact retry', () => {
  const edge = '02' + 'aa'.repeat(32) + '>' + '03' + 'bb'.repeat(32);
  const fp = 'ab'.repeat(32), op1 = 'setoff:vs_' + '1'.repeat(16);
  const wa = res => ({op: res.op, signed: [], pending: [], attempt: null, attempts_seen: [], reservations: [res]});
  const state = {};
  novation.applyWriteAhead(state, wa({edge, op: op1, new_total: 8, fingerprint: fp, max_slot: 1000, until: 5000, at: 10}));
  assert.deepEqual(state.setoff_reservations[edge], {op: op1, new_total: 8, fingerprint: fp, max_slot: 1000, until: 5000, at: 10});
  assert.throws(() => novation.applyWriteAhead(state, wa({edge, op: 'setoff:vs_' + '2'.repeat(16), new_total: 8, fingerprint: fp, max_slot: 900,
    until: 4000, at: 20})), e => e.code === 'setoff_reserved');
  // RT32-01: the same set-off id with another total or fingerprint is another proposal, refused; never overwritten
  for (const other of [{new_total: 7}, {fingerprint: 'cd'.repeat(32)}, {fingerprint: undefined}]) {
    const r = {edge, op: op1, new_total: 8, fingerprint: fp, max_slot: 2000, until: 6000, at: 30, ...other};
    if (other.fingerprint === undefined && 'fingerprint' in other) delete r.fingerprint;
    assert.throws(() => novation.applyWriteAhead(state, wa(r)), e => e.code === 'setoff_reserved', JSON.stringify(other));
  }
  assert.deepEqual(state.setoff_reservations[edge], {op: op1, new_total: 8, fingerprint: fp, max_slot: 1000, until: 5000, at: 10});
  novation.applyWriteAhead(state, wa({edge, op: op1, new_total: 8, fingerprint: fp, max_slot: 2000, until: 6000, at: 30}));
  assert.deepEqual(state.setoff_reservations[edge], {op: op1, new_total: 8, fingerprint: fp, max_slot: 2000, until: 6000, at: 10},
    'an exact retry only extends the end');
  novation.applyWriteAhead(state, wa({edge, op: 'setoff:vs_' + '3'.repeat(16), new_total: 8, max_slot: 9000, until: 9500, at: 7000}));
  assert.equal(state.setoff_reservations[edge].op, 'setoff:vs_' + '3'.repeat(16), 'a reservation past its end holds nothing');
});

test('novation.js (RT32-01): the red team\'s equivocating proposal is refused; the fingerprint is the Python client\'s', () => {
  for (const f of V.reservations.fingerprints) {
    assert.equal(novation.reservationFingerprint(f.setoff_id, f.edges, f.slot_schedule), f.fingerprint);
  }
  const parity = JSON.parse(fs.readFileSync(new URL('./fixtures/python-parity.json', import.meta.url), 'utf8'));
  const named = name => parity.novation_cases.find(x => x.name === name);
  for (const name of ['member: two-phase, an exact retry of the set-off my reservations hold',
    'member: two-phase, the same set-off id with other totals', 'member: two-phase, the same set-off id over another prior state',
    'member: two-phase, the same set-off id at a shifted schedule', 'member: two-phase, the same set-off id over another edge set',
    'member: my reservation for this set-off, without a fingerprint, holds it too']) {
    const c = named(name);
    assert.ok(c, name);
    const r = novation.evaluateConsent(structuredClone(c.item), {...structuredClone(c.ctx), verify: () => true});
    assert.equal(r.code, c.result.code, name);
  }
  const base = named('member: two-phase, the later slots signed too');
  const it = structuredClone(base.item), ctx = structuredClone(base.ctx);
  const t = it.slot_schedule[0] + 1000;
  it.slot_schedule = [0, 1, 2, 3].map(k => t + k * novation.SLOT_SPACING_MS);
  for (const e of it.edges) {                         // the harness: both edges at P=10, the same id now proposing N=6
    e.before.total = 10;
    Object.assign(e, {timestamp: t, new_total: 6, change: -4});
  }
  ctx.setoff_reservations = Object.fromEntries(base.item.edges.map(e => [e.edge, {op: 'setoff:' + it.id, new_total: 7,
    max_slot: base.item.slot_schedule.at(-1), until: base.item.slot_schedule.at(-1) + 3_720_000, at: ctx.now_ms}]));
  const r = novation.evaluateConsent(it, {...ctx, verify: () => true});
  assert.deepEqual([r.ok, r.code], [false, 'setoff_reserved']);
});

test('novation.js (ADR-024 2): checkPayment and applyWriteAhead refuse a held edge until its end, as the Python module does', () => {
  const R = V.reservations;
  assert.deepEqual(R.check_payment.map(c => c.code), ['setoff_reserved', 'setoff_reserved', null, null, null]);
  for (const c of R.check_payment) {
    const r = novation.checkPayment('vd_' + '1'.repeat(16), 3, 'note', c.edge, 0, {...structuredClone(c.ctx), verify: () => true});
    assert.equal(r.code, c.code, c.name);
  }
  assert.equal(R.apply_write_ahead.length, 44);
  for (const w of R.apply_write_ahead) {
    const state = structuredClone(w.state);
    let got;
    try {
      novation.applyWriteAhead(state, structuredClone(w.write_ahead), null, w.now_ms);
      got = {ok: true, state};
    } catch (e) {
      assert.equal(e.name, 'WriteAheadConflict', `${w.op} at ${w.now_ms}`);
      got = {ok: false, code: e.code, unchanged: JSON.stringify(state) === JSON.stringify(w.state)};
    }
    assert.deepEqual(got, w.result, `${w.op} at ${w.now_ms}`);
  }
});

function python() {
  for (const cmd of ['python', 'python3']) {
    const r = spawnSync(cmd, ['-c', 'import sys; print(sys.version_info >= (3, 10))'], {encoding: 'utf8'});
    if (r.status === 0 && r.stdout.trim() === 'True') return cmd;
  }
  return null;
}

test('keychain: a profile the Python client keeps in Windows DPAPI is read and written by the JS FileStore, and back', {skip: process.platform !== 'win32' || !python()}, async () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-kc-'));
  try {
    const env = {...process.env, VALUN_HOME: home, PYTHONPATH: PY_SRC, VALUN_KEYCHAIN: 'auto'};
    const py = code => {
      const r = spawnSync(python(), ['-c', code], {env, encoding: 'utf8'});
      assert.equal(r.status, 0, r.stderr);
      return r.stdout.trim();
    };
    py(`from valun import client as vc, keychain, home
p = home.profile_path('k'); st = vc.FileStore(p); keychain.adopt(st.state, p)
st.state['pending_enrollment'] = {'participant_id': 'vp_aaaaaaaaaaaa', 'secret': 'cd' * 32}
st.save_credentials('ab' * 32, 'vpa_py-token')`);
    const file = path.join(home, 'profiles', 'k.json');
    const raw = fs.readFileSync(file, 'utf8');
    assert.ok(!raw.includes('abab') && !raw.includes('vpa_py-token') && !raw.includes('cdcd'), 'no plaintext secret in the file');
    assert.equal(JSON.parse(raw).secret_storage, 'os_keychain');
    const rev = JSON.parse(raw).keychain_rev;
    const blob = path.join(home, 'keychain', `profile.k.signing_key.r${rev}.dpapi`);
    assert.ok(fs.existsSync(blob), 'the blob is in this VALUN_HOME, under its generation (RT32-05)');
    const s = new FileStore(file);
    assert.equal(s.secret(), 'ab'.repeat(32));
    assert.equal(s.token(), 'vpa_py-token');
    assert.equal(s.state.pending_enrollment.secret, 'cd'.repeat(32));
    assert.equal(s.keychainProblem, null);
    await s.update(st => { st.from_js = true; delete st.pending_enrollment; });
    assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).keychain_rev, rev, 'the key and token unchanged: the names they had');
    assert.ok(fs.existsSync(blob));
    assert.ok(!fs.existsSync(path.join(home, 'keychain', `profile.k.pending_signing_key.r${rev}.dpapi`)),
      'the locked save deletes the pending key it no longer names');
    s.saveCredentials('ef'.repeat(32), 'vpa_js-token');
    assert.ok(!fs.readFileSync(file, 'utf8').includes('efef'));
    const retired = JSON.parse(fs.readFileSync(file, 'utf8')).keychain_retired;
    for (const slot of ['signing_key', 'agent_token']) assert.ok(retired.includes(`profile:k:${slot}@r${rev}`), `an unlocked save lists ${slot} only`);
    assert.ok(fs.existsSync(blob), 'and deletes nothing: another process may still name it');
    assert.equal(py(`from valun import client as vc, home
st = vc.FileStore(home.profile_path('k')); print(st.secret() == 'ef' * 32, st.token(), st.state.get('from_js'), st.keychain_problem)`),
    'True vpa_js-token True None');
  } finally {
    fs.rmSync(home, {recursive: true, force: true});
  }
});

test('keychain.js: VALUN_KEYCHAIN modes; a profile without the mark is written as before', () => {
  const before = process.env.VALUN_KEYCHAIN;
  try {
    process.env.VALUN_KEYCHAIN = 'sometimes';
    assert.throws(() => keychain.mode(), keychain.KeychainError);
    process.env.VALUN_KEYCHAIN = 'off';
    assert.equal(keychain.backendFor(os.tmpdir()), null);
    const plain = {secret: 'ab'.repeat(32), agent_token: 'vpa_x', server: BASE};
    assert.deepEqual(keychain.stage(plain, path.join(os.tmpdir(), 'profiles', 'p.json')), {disk: plain, gen: null});
    assert.equal(keychain.hydrate({server: BASE}, 'p.json'), null);
  } finally {
    if (before === undefined) delete process.env.VALUN_KEYCHAIN; else process.env.VALUN_KEYCHAIN = before;
  }
  assert.equal(keychain.homeOf(path.join('h', 'profiles', 'x.json')), path.resolve('h'));
  assert.equal(keychain.profileName(path.join('h', 'profiles', 'x.json')), 'x');
});

function fakeBackend() {
  const items = new Map();
  return {id: `fake:${Math.random()}`, name: 'fake', items, failAt: 0, writes: 0, lie: false,
    account: ref => ref,
    getMany(refs) { return refs.map(r => (this.lie && r.includes('@r') ? 'ff'.repeat(32) : items.get(r) ?? null)); },
    setMany(entries) {
      for (const [r, v] of entries) {
        this.writes += 1;
        if (this.failAt && this.writes === this.failAt) throw new keychain.KeychainError(`injected: write ${this.writes}`);
        items.set(r, v);
      }
    },
    deleteMany(refs) { for (const r of refs) items.delete(r); }};
}

test('keychain.js (RT32-05, RT32-17): a new generation is written and read back beside the committed one, never over it', () => {
  const file = path.join(os.tmpdir(), 'profiles', 'g.json');
  const b = fakeBackend();
  const data = {secret_storage: 'os_keychain', secret: 'ab'.repeat(32), agent_token: 'vpa_t',
    pending_enrollment: {participant_id: 'vp_a1a1a1a1a1a1', secret: 'cd'.repeat(32), code: 'vpe_test-only'}};
  const {disk, gen} = keychain.stage(structuredClone(data), file, null, true, b);
  const r1 = disk.keychain_rev;
  assert.match(r1, /^[0-9a-f]{16}$/);
  assert.equal(disk.signing_key_ref, `profile:g:signing_key@r${r1}`);
  assert.deepEqual(disk.pending_enrollment, {participant_id: 'vp_a1a1a1a1a1a1', secret_ref: `profile:g:pending_signing_key@r${r1}`,
    code_ref: `profile:g:pending_enrollment_code@r${r1}`}, 'RT32-17: the code is sealed too');
  for (const s of ['abab', 'vpa_t', 'cdcd', 'vpe_test-only']) assert.ok(!JSON.stringify(disk).includes(s), s);
  assert.equal(b.items.size, 4);
  const mem = {};
  keychain.commit(mem, gen);
  assert.deepEqual([mem.keychain_rev, mem.signing_key_ref], [r1, disk.signing_key_ref], 'memory names what the file names');
  const changed = {...structuredClone(data), secret: 'ef'.repeat(32)};
  const {disk: d2, gen: g2} = keychain.stage(structuredClone(changed), file, keychain.diskView(disk), true, b);
  assert.notEqual(d2.keychain_rev, r1);
  assert.equal(b.items.size, 8, 'staged beside the committed generation');
  assert.deepEqual(d2.keychain_retired, Object.values(keychain.diskView(disk).refs).sort());
  keychain.commit({}, g2);
  assert.deepEqual([...b.items.keys()].sort(), Object.values(keychain.diskView(d2).refs).sort(), 'the locked save deletes the old one');
  const {disk: d3, gen: g3} = keychain.stage(structuredClone(changed), file, keychain.diskView(d2), true, b);
  assert.deepEqual([d3.keychain_rev, g3.staged], [d2.keychain_rev, []], 'no secret changed: the names it has, nothing written');
  for (const at of [1, 2, 3, 4]) {                     // a failure at each write: what was staged goes, nothing else changes
    const before = [...b.items].sort();
    Object.assign(b, {failAt: at, writes: 0});
    assert.throws(() => keychain.stage({...structuredClone(data), secret: '12'.repeat(32)}, file, keychain.diskView(d2), true, b),
      keychain.KeychainError);
    b.failAt = 0;
    assert.deepEqual([...b.items].sort(), before, `write ${at}`);
  }
  b.lie = true;                                        // another value read back: refused, staged deleted
  const before = [...b.items].sort();
  assert.throws(() => keychain.stage({...structuredClone(data), secret: '12'.repeat(32)}, file, keychain.diskView(d2), true, b),
    /gave back another value/);
  b.lie = false;
  assert.deepEqual([...b.items].sort(), before);
  // an unlocked save only lists the generation it replaces; a name read nowhere (unreadable) is carried, untouched
  const {disk: d4} = keychain.stage({...structuredClone(changed), agent_token: 'vpa_u'}, file, keychain.diskView(d2), false, b);
  assert.deepEqual(d4.keychain_retired, [...new Set([...Object.values(keychain.diskView(d2).refs), ...d2.keychain_retired])].sort(),
    'the generation it replaced, and what that file listed: deleted by a later locked save');
  const carried = {...structuredClone(changed), signing_key_ref: d2.signing_key_ref};
  delete carried.secret;
  const {disk: d5} = keychain.stage(carried, file, keychain.diskView(d2), false, b);
  assert.equal(d5.signing_key_ref, d2.signing_key_ref);
});

test('keychain.js (RT32-06): a keychain program\'s failure says no secret it was given', () => {
  const cases = keychain.diskView({secret_storage: 'os_keychain', signing_key_ref: 'profile:p:signing_key',
    pending_enrollment: {secret_ref: 'profile:p:pending_signing_key@r0123456789abcdef'}, keychain_retired: ['bad name', 'profile:p:x']});
  assert.deepEqual(cases, {rev: null, refs: {signing_key: 'profile:p:signing_key', pending_signing_key: 'profile:p:pending_signing_key@r0123456789abcdef'},
    retired: ['profile:p:x']}, 'names before generations are read too');
  assert.equal(keychain.refOf('p', 'signing_key', '0123456789abcdef'), 'profile:p:signing_key@r0123456789abcdef');
});
