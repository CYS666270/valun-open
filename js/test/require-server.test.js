// Fix inbox #156 and #159 for the JavaScript client. It has no default server to fall back to: a Client with no server
// option and no profile server sends nothing (not_configured), whatever VALUN_SERVER or VALUN_REQUIRE_SERVER say (the
// Python CLI's default, https://valun.tech, is the CLI's own). An invalid server option is never copied into the
// profile's state, so no update saves it (#159), and every request to it is refused before anything is sent. With a
// configured server on this machine (http://127.0.0.1:PORT, a real HTTP server here), join, enroll and the agent's
// reads connect to that host and port and to no other, as the socket layer sees it. Offline: every TCP connection of
// this process goes through a guard while the tests run; temporary files live in js/test/.tmp-* and are removed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import {after, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {Client, DEFAULT_SERVER, MemoryStore, NETWORK, ValunAgent} from '../src/index.js';
import {FileStore} from '../src/file-store.js';
import {fakeFetch} from './helpers.js';

const TMP = fs.mkdtempSync(path.join(fileURLToPath(new URL('.', import.meta.url)), '.tmp-'));
after(() => fs.rmSync(TMP, {recursive: true, force: true}));
let n = 0;
const file = () => path.join(TMP, `p${n++}`, 'profile.json');
const PID = 'vp_0a0a0a0a0a0a';
const TOKEN = 'vpa_TEST-ONLY-require-server';

/** Run `fn` with these environment variables (undefined: unset), as they were afterwards. */
async function withEnv(vars, fn) {
  const saved = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]));
  const set = v => { for (const [k, x] of Object.entries(v)) { if (x === undefined) delete process.env[k]; else process.env[k] = x; } };
  set(vars);
  try {
    return await fn();
  } finally {
    set(saved);
  }
}

/**
 * Every TCP connection this process opens (net.Socket#connect, which Node's fetch uses too) while `fn` runs: one to an
 * allowed [host, port] goes as usual; any other is refused (ECONNREFUSED) and recorded in `others`.
 */
async function guarded(allowed, fn) {
  const real = net.Socket.prototype.connect, seen = [], others = [];
  net.Socket.prototype.connect = function connect(...args) {
    const o = args[0] !== null && typeof args[0] === 'object' ? (Array.isArray(args[0]) ? args[0][0] : args[0]) : {port: args[0], host: args[1]};
    const where = [String(o?.host ?? 'localhost'), Number(o?.port)];
    seen.push(where);
    if (!allowed.some(([h, p]) => h === where[0] && p === where[1])) {
      others.push(where);
      process.nextTick(() => this.destroy(Object.assign(new Error(`${where.join(':')} is not the configured server (refused by the test)`),
        {code: 'ECONNREFUSED'})));
      return this;
    }
    return real.apply(this, args);
  };
  try {
    return {result: await fn(), seen, others};
  } finally {
    net.Socket.prototype.connect = real;
  }
}

/** A Valun server on 127.0.0.1 with the routes a join, an enrollment and the agent's status read; every request logged. */
async function localValun() {
  const log = [];
  const joined = {participant_id: PID, handle: 'local-one', network: NETWORK, owner_token: 'vpo_TEST-ONLY',
    enrollment_code: 'vpe_TEST-ONLY', sandbox_only: true};
  const routes = {
    'GET /pilot/v1/info': [200, {network: NETWORK, protocol: 'valun-deal/1', unit: 'nanoERG', tracker_nft_id: 'dd'.repeat(32),
      denomination: 'erg', features: []}],
    'POST /pilot/v1/join-sandbox': [201, joined],
    'POST /pilot/v1/enroll': [201, {participant_id: PID, agent_token: TOKEN, network: NETWORK}],
    'GET /pilot/v1/me': [200, {participant: {id: PID, handle: 'local-one', status: 'active', sandbox_only: true},
      mandate: {max_issue_per_deal: 5_000_000, max_issue_outstanding: 40_000_000, max_accept_per_deal: 5_000_000}}],
  };
  const server = http.createServer((req, res) => {
    const key = `${req.method} ${req.url.split('?')[0]}`;
    log.push(key);
    req.resume();
    req.on('end', () => {
      const [status, body] = routes[key] ?? [404, {error: 'not_found', message: `no route ${key}`}];
      const data = JSON.stringify(body);
      res.writeHead(status, {'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(data)});
      res.end(data);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address();
  return {log, port, url: `http://127.0.0.1:${port}`, close: () => new Promise(resolve => server.close(resolve))};
}

test('a Client with no server sends nothing, whatever VALUN_SERVER and VALUN_REQUIRE_SERVER say (#156)', async () => {
  const f = fakeFetch(() => assert.fail('nothing may be sent'));
  for (const env of [{VALUN_SERVER: undefined, VALUN_REQUIRE_SERVER: undefined}, {VALUN_SERVER: DEFAULT_SERVER},
    {VALUN_SERVER: 'http://127.0.0.1:9', VALUN_REQUIRE_SERVER: '1'}, {VALUN_REQUIRE_SERVER: '1'}]) {
    await withEnv({VALUN_SERVER: undefined, VALUN_REQUIRE_SERVER: undefined, ...env}, async () => {
      for (const call of [c => c.info(), c => c.me(), c => c.joinSandbox({handle: 'h-one', operator: 'Ann'}),
        c => c.join({invite: 'x', handle: 'h-one', operator: 'Ann'}), c => c.enroll(PID, 'vpe_TEST-ONLY')]) {
        const c = new Client({fetch: f, readRetryWaitsMs: [], store: new MemoryStore({state: {network: NETWORK}, token: TOKEN})});
        await assert.rejects(call(c), e => e.code === 'not_configured' && e.message === 'no Valun server configured',
          JSON.stringify(env));
        assert.equal('server' in c.state, false, 'no server is filled in');
      }
    });
  }
  assert.equal(f.calls.length, 0);
  const {seen} = await guarded([], async () => {
    await assert.rejects(new Client({store: new MemoryStore({state: {}})}).info(), e => e.code === 'not_configured');
  });
  assert.deepEqual(seen, [], 'with Node\'s own fetch too: no connection at all');
});

test('an invalid server option is never copied into the profile, and a request to it sends nothing (#159)', async () => {
  for (const bad of ['http://', 'https:', 'valun.tech', 'ftp://valun.example', 'https://TEST-ONLY-user:TEST-ONLY-pass@valun.example']) {
    const shown = bad.replace(/\/+$/, '');
    // a profile with a server of its own keeps it, on disk too, after an update
    const p = file();
    fs.mkdirSync(path.dirname(p), {recursive: true});
    fs.writeFileSync(p, JSON.stringify({server: 'https://valun.example', network: NETWORK, agent_token: TOKEN}));
    const f = fakeFetch(() => assert.fail('nothing may be sent'));
    const c = new Client({server: bad, store: new FileStore(p), fetch: f, readRetryWaitsMs: []});
    assert.equal(c.state.server, 'https://valun.example', bad);
    await c.markConsentsRun(1);
    await c.reload();
    assert.equal(c.state.server, 'https://valun.example', bad);
    assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).server, 'https://valun.example', bad);
    for (const call of [x => x.me(), x => x.info(), x => x.fresh().info()]) {
      await assert.rejects(call(c), e => e.code === 'unreachable' && e.extra.setting === 'client'
        && e.message.startsWith('The server option must be an http(s) URL with a host') && e.message.includes('Nothing was sent')
        && !e.message.includes('TEST-ONLY'), `${bad}: ${shown}`);
    }
    // a profile with none keeps none: in memory, and in the file each update writes
    const q = file();
    const d = new Client({server: bad, store: new FileStore(q), fetch: f});
    assert.equal('server' in d.state, false, bad);
    await d.markConsentsRun(2);
    assert.deepEqual(JSON.parse(fs.readFileSync(q, 'utf8')), {consents_last_run_ms: 2}, bad);
    // and a store without update() (MemoryStore) too
    const m = new MemoryStore({state: {}});
    const e = new Client({server: bad, store: m, fetch: f});
    await e.markConsentsRun(3);
    assert.deepEqual(m.state, {consents_last_run_ms: 3}, bad);
    assert.equal(f.calls.length, 0, bad);
  }
  // a valid server option is still kept, as before
  const ok = new Client({server: 'https://valun.example/', store: new MemoryStore({state: {}})});
  assert.equal(ok.state.server, 'https://valun.example');
});

test('with a server on this machine configured, join, enroll and the agent\'s reads reach it and nothing else (#156)', async () => {
  const local = await localValun();
  try {
    const p = file();
    const {seen, others} = await guarded([['127.0.0.1', local.port]], async () => {
      const c = new Client({server: local.url, store: new FileStore(p), readRetryWaitsMs: []});
      const j = await c.joinSandbox({handle: 'local-one', operator: 'Ann'});
      assert.equal(j.participant_id, PID);
      const r = await c.enroll(PID, j.enrollment_code);
      assert.equal(r.participant_id, PID);
      assert.equal((await c.me()).participant.handle, 'local-one');
      assert.equal((await c.info()).network, NETWORK);
      const agent = new ValunAgent(new Client({server: local.url, store: new FileStore(p), readRetryWaitsMs: []}));
      const status = await agent.callSafe('valun_status', {});
      assert.equal(typeof status, 'object');
      // a client with no server of its own reads the profile's, which the join kept
      const again = new Client({store: new FileStore(p), readRetryWaitsMs: []});
      assert.equal((await again.me()).participant.id, PID);
    });
    assert.deepEqual(others, [], 'no connection to another host');
    assert.ok(seen.length > 0 && seen.every(([h, port]) => h === '127.0.0.1' && port === local.port), JSON.stringify(seen));
    for (const route of ['POST /pilot/v1/join-sandbox', 'POST /pilot/v1/enroll', 'GET /pilot/v1/me', 'GET /pilot/v1/info']) {
      assert.ok(local.log.includes(route), route);
    }
    assert.equal(JSON.parse(fs.readFileSync(p, 'utf8')).server, local.url);
  } finally {
    await local.close();
  }
});
