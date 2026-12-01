// Fix inbox #131, as the Python client's Client.enroll (0.8.18): an enrollment whose answer is lost keeps its key, and a
// profile that names no network never signs for the retired pilot.
//   item 1: a store whose state is private (FileStore) keeps the key in the profile before the request is sent
//           (pending_enrollment, the record the Python client writes); while no answer is read the same request is sent
//           again (ENROLL_TRIES); a later enroll() with the same participant and code sends that one again; the record
//           is dropped once the key is stored, or when the server's refusal shows no key of it was registered.
//   item 2: with no network in the profile, enroll() signs for the one GET /pilot/v1/info names, else valun-testnet-1.
// Test keys only; fetch is a fake, nothing leaves this machine.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {
  Client, ENROLL_TRIES, MemoryStore, NETWORK, PENDING_ENROLLMENT_KEY, basis, bytesToHex, pendingEnrollmentOf, statements, utf8,
} from '../src/index.js';
import {FileStore} from '../src/file-store.js';
import {jsonResponse, testKey} from './helpers.js';

const BASE = 'https://valun.invalid';
const TESTNET = 'valun-testnet-1';
const PID = 'vp_0a0a0a0a0a0a';
const CODE = 'vpe_TEST-ONLY-code';
const TOKEN = 'vpa_TEST-ONLY-token';
const KEY = testKey('valun-open/spec/test-key/enroll-131');
const PK = bytesToHex(basis.publicKey(KEY));
const OTHER = testKey('valun-open/spec/test-key/enroll-131-other');
const TMP = fs.mkdtempSync(path.join(fileURLToPath(new URL('.', import.meta.url)), '.tmp-enroll-'));
after(() => fs.rmSync(TMP, {recursive: true, force: true}));
let n = 0;
const file = () => path.join(TMP, `p${n++}`, 'state.json');
const cut = () => Object.assign(new TypeError('fetch failed'), {cause: Object.assign(new Error('socket hang up'), {code: 'ECONNRESET'})});

/** A fake server: `answers` (taken in order) for POST /pilot/v1/enroll, each a function of the request body returning
 *  {status, body}, or 'cut' (the connection is cut once the request was sent); `info` for GET /pilot/v1/info (null: it
 *  cannot be read); `registered` the key GET /pilot/v1/participants/{id} names. */
function server({answers = [], info = {network: TESTNET}, registered = null} = {}) {
  const calls = [];
  const f = async (url, init = {}) => {
    const key = `${init.method || 'GET'} ${url.slice(BASE.length)}`;
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({key, body});
    if (key === 'GET /pilot/v1/info') {
      if (info === null) throw cut();
      return jsonResponse(200, info);
    }
    if (key === `GET /pilot/v1/participants/${PID}`) return jsonResponse(200, {id: PID, pubkey: registered});
    if (key === 'POST /pilot/v1/enroll') {
      const a = answers.shift();
      if (a === undefined) return jsonResponse(500, {error: 'no_answer_left'});
      if (a === 'cut') throw cut();
      const r = a(body);
      return jsonResponse(r.status, r.body);
    }
    return jsonResponse(404, {error: 'not_found'});
  };
  f.calls = calls;
  f.posts = () => calls.filter(c => c.key === 'POST /pilot/v1/enroll').map(c => c.body);
  return f;
}
const enrolled = network => body => ({status: 201, body: {participant_id: body.participant_id, agent_token: TOKEN, network}});
const client = (store, f) => new Client({store, server: BASE, fetch: f, readRetryWaitsMs: [], enrollRetryMs: [0, 0],
  now: () => Date.parse('2026-12-01T00:00:00Z'), generateSecret: () => KEY.slice()});
const signedFor = (body, network) => basis.verifyHex(body.signature, utf8(statements.enroll(PID, body.pubkey, CODE, network)), body.pubkey);

test('a profile with no network signs for the network GET /pilot/v1/info names, else valun-testnet-1: never the pilot', async () => {
  for (const [info, want] of [[{network: TESTNET}, TESTNET], [{network: NETWORK}, NETWORK], [null, TESTNET], [{}, TESTNET]]) {
    const f = server({info, answers: [enrolled(want)]});
    const r = await client(new MemoryStore(), f).enroll(PID, CODE);
    assert.equal(r.network, want);
    const [body] = f.posts();
    assert.ok(signedFor(body, want), `signed for ${want}`);
    if (want !== NETWORK) assert.ok(!signedFor(body, NETWORK), 'not for the retired pilot');
  }
  // a profile whose join named its network asks nothing
  const f = server({answers: [enrolled(TESTNET)]});
  await client(new MemoryStore({state: {network: TESTNET}}), f).enroll(PID, CODE);
  assert.deepEqual(f.calls.map(c => c.key), ['POST /pilot/v1/enroll']);
});

test('a lost answer keeps the key in a FileStore profile, the same request is sent again, and a later enroll() finishes it', async () => {
  const p = file();
  const f = server({answers: ['cut', 'cut', 'cut']});
  await assert.rejects(client(new FileStore(p), f).enroll(PID, CODE), e => e.code === 'enroll_unconfirmed'
    && e.extra.kept_key === true && e.extra.tries === ENROLL_TRIES && e.extra.pubkey === PK && e.extra.signed_for === TESTNET);
  const posts = f.posts();
  assert.equal(posts.length, ENROLL_TRIES);
  assert.ok(posts.every(b => JSON.stringify(b) === JSON.stringify(posts[0])), 'the same request, its proof included');
  const disk = JSON.parse(fs.readFileSync(p, 'utf8'));
  const kept = disk[PENDING_ENROLLMENT_KEY];
  assert.deepEqual({...kept, since: 'x'}, {participant_id: PID, network: TESTNET, server: BASE, pubkey: PK, secret: bytesToHex(KEY),
    code: CODE, since: 'x'});
  assert.equal(pendingEnrollmentOf(disk), kept);
  assert.equal(disk.secret, undefined, 'no agent key is stored as enrolled before an answer');
  // later, on the same file, with a generator that would make another key: the kept one is sent again
  const f2 = server({answers: [body => ({status: 201, body: {participant_id: PID, agent_token: TOKEN, network: TESTNET,
    enrolled_again: body.pubkey === PK}})]});
  const c2 = new Client({store: new FileStore(p), server: BASE, fetch: f2, enrollRetryMs: [0, 0], generateSecret: () => OTHER.slice()});
  const r = await c2.enroll(PID, CODE);
  assert.deepEqual(r, {participant_id: PID, pubkey: PK, network: TESTNET, tries: 1, resumed_since: kept.since, enrolled_again: true});
  assert.equal(f2.posts()[0].pubkey, PK);
  const done = JSON.parse(fs.readFileSync(p, 'utf8'));
  assert.equal(done[PENDING_ENROLLMENT_KEY], undefined);
  assert.equal(done.secret, bytesToHex(KEY));
  assert.equal(done.agent_token, TOKEN);
  assert.equal(c2.connected, true);
});

test('an answer lost, then a refused code with this key registered, is enroll_token_lost; with none, the refusal', async () => {
  const refused = () => ({status: 403, body: {error: 'invalid_enrollment', message: 'the code is used'}});
  const p = file();
  await assert.rejects(client(new FileStore(p), server({answers: ['cut', refused], registered: PK})).enroll(PID, CODE),
    e => e.code === 'enroll_token_lost' && e.status === 403 && e.extra.server_said === 'invalid_enrollment' && e.extra.tries === 2);
  assert.equal(JSON.parse(fs.readFileSync(p, 'utf8'))[PENDING_ENROLLMENT_KEY], undefined, 'this key cannot sign in: not kept');
  const q = file();
  await assert.rejects(client(new FileStore(q), server({answers: ['cut', refused], registered: null})).enroll(PID, CODE),
    e => e.code === 'invalid_enrollment' && e.extra.signed_for === TESTNET);
  assert.equal(JSON.parse(fs.readFileSync(q, 'utf8'))[PENDING_ENROLLMENT_KEY], undefined, 'no key of it registered: dropped');
  // a refusal that is the first answer (nothing was lost) drops the record too, and asks no directory
  const r = file();
  const f = server({answers: [refused]});
  await assert.rejects(client(new FileStore(r), f).enroll(PID, CODE), e => e.code === 'invalid_enrollment');
  assert.equal(JSON.parse(fs.readFileSync(r, 'utf8'))[PENDING_ENROLLMENT_KEY], undefined);
  assert.ok(!f.calls.some(c => c.key.startsWith('GET /pilot/v1/participants/')));
});

test('a store whose state is not private keeps no key before the answer, and says so', async () => {
  const store = new MemoryStore();
  await assert.rejects(client(store, server({answers: ['cut', 'cut', 'cut']})).enroll(PID, CODE),
    e => e.code === 'enroll_unconfirmed' && e.extra.kept_key === false && /the key is lost/.test(e.message));
  assert.equal(store.state[PENDING_ENROLLMENT_KEY], undefined);
  assert.equal(store.secret(), null);
});

test('refused before anything is kept or sent: no server, or one that is not a server URL', async () => {
  const f = server();
  await assert.rejects(new Client({store: new FileStore(file()), fetch: f}).enroll(PID, CODE), e => e.code === 'not_configured');
  const p = file();
  await assert.rejects(new Client({store: new FileStore(p), server: 'https://', fetch: f}).enroll(PID, CODE),
    e => e.code === 'unreachable' && e.extra.cause === 'not_connected');
  assert.equal(fs.existsSync(p), false, 'nothing was written');
  assert.equal(f.calls.length, 0);
});

test('pendingEnrollmentOf: only a record whose secret is the key of its pubkey', () => {
  const rec = {participant_id: PID, network: TESTNET, server: BASE, pubkey: PK, secret: bytesToHex(KEY), code: CODE, since: 's'};
  assert.equal(pendingEnrollmentOf({[PENDING_ENROLLMENT_KEY]: rec}), rec);
  for (const bad of [{...rec, secret: bytesToHex(OTHER)}, {...rec, participant_id: 'vp_x'}, {...rec, code: ''}, null, 'x']) {
    assert.equal(pendingEnrollmentOf({[PENDING_ENROLLMENT_KEY]: bad}), null);
  }
  assert.equal(pendingEnrollmentOf(null), null);
});
