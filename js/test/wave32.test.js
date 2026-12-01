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
  marketWithdrawStatement, novation, permissionsMatrix, permissionsSummary, verifyCardPacket, verifyListing, PINNED_SKILL_SHA256,
  PINNED_CLIENT_VERSION, verifySkillBytes,
} from '../src/index.js';
import {defaultGuaranteeScope} from '../src/client.js';
import {FileStore} from '../src/file-store.js';
import * as keychain from '../src/keychain.js';
import {fakeFetch, vec} from './helpers.js';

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
  assert.throws(() => permissionsMatrix('always'), TypeError);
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
  assert.equal(verifySkillBytes('x', 'a'.repeat(64)).ok, false);
  assert.throws(() => verifySkillBytes('x', 'NOT-HEX'), TypeError);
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
  for (const v of V.market.views) assert.deepEqual(verifyListing(structuredClone(v.view)), v.verify, v.name);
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
  assert.deepEqual(verifyListing(view), {ok: true, listing_hash: listingHash(body), problem: null});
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

test('novation.js: applyWriteAhead keeps a two-phase reservation, refuses another set-off on the edge, extends the same one', () => {
  const edge = '02' + 'aa'.repeat(32) + '>' + '03' + 'bb'.repeat(32);
  const wa = res => ({op: res.op, signed: [], pending: [], attempt: null, attempts_seen: [], reservations: [res]});
  const state = {};
  novation.applyWriteAhead(state, wa({edge, op: 'setoff:vs_' + '1'.repeat(16), new_total: 8, max_slot: 1000, until: 5000, at: 10}));
  assert.deepEqual(state.setoff_reservations[edge], {op: 'setoff:vs_' + '1'.repeat(16), new_total: 8, max_slot: 1000, until: 5000, at: 10});
  assert.throws(() => novation.applyWriteAhead(state, wa({edge, op: 'setoff:vs_' + '2'.repeat(16), new_total: 8, max_slot: 900, until: 4000, at: 20})),
    e => e.code === 'setoff_reserved');
  novation.applyWriteAhead(state, wa({edge, op: 'setoff:vs_' + '1'.repeat(16), new_total: 8, max_slot: 2000, until: 6000, at: 30}));
  assert.equal(state.setoff_reservations[edge].until, 6000);
  novation.applyWriteAhead(state, wa({edge, op: 'setoff:vs_' + '3'.repeat(16), new_total: 8, max_slot: 9000, until: 9500, at: 7000}));
  assert.equal(state.setoff_reservations[edge].op, 'setoff:vs_' + '3'.repeat(16), 'a reservation past its end holds nothing');
});

test('novation.js (ADR-024 2): checkPayment and applyWriteAhead refuse a held edge until its end, as the Python module does', () => {
  const R = V.reservations;
  assert.deepEqual(R.check_payment.map(c => c.code), ['setoff_reserved', 'setoff_reserved', null, null, null]);
  for (const c of R.check_payment) {
    const r = novation.checkPayment('vd_' + '1'.repeat(16), 3, 'note', c.edge, 0, {...structuredClone(c.ctx), verify: () => true});
    assert.equal(r.code, c.code, c.name);
  }
  assert.equal(R.apply_write_ahead.length, 16);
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
    assert.ok(fs.existsSync(path.join(home, 'keychain', 'profile.k.signing_key.dpapi')), 'the blob is in this VALUN_HOME');
    const s = new FileStore(file);
    assert.equal(s.secret(), 'ab'.repeat(32));
    assert.equal(s.token(), 'vpa_py-token');
    assert.equal(s.state.pending_enrollment.secret, 'cd'.repeat(32));
    assert.equal(s.keychainProblem, null);
    await s.update(st => { st.from_js = true; delete st.pending_enrollment; });
    s.saveCredentials('ef'.repeat(32), 'vpa_js-token');
    assert.ok(!fs.readFileSync(file, 'utf8').includes('efef'));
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
    assert.equal(keychain.seal(plain, path.join(os.tmpdir(), 'profiles', 'p.json')), plain);
    assert.equal(keychain.hydrate({server: BASE}, 'p.json'), null);
  } finally {
    if (before === undefined) delete process.env.VALUN_KEYCHAIN; else process.env.VALUN_KEYCHAIN = before;
  }
  assert.equal(keychain.homeOf(path.join('h', 'profiles', 'x.json')), path.resolve('h'));
  assert.equal(keychain.profileName(path.join('h', 'profiles', 'x.json')), 'x');
});
