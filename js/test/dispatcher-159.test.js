// Fix inbox #159 for the JavaScript client: the dispatchers an application sets up for Node's fetch, and what
// js/README.md says of them and of FileStore on Windows. An Agent made with interceptors its undici runs (undici 5 and
// 6, Node 18 to 22) or with a factory of its own, and an EnvHttpProxyAgent whose direct Agent is made so, are not
// Node's own Agent: over plain http a token goes to this machine through them only with VALUN_ALLOW_PLAIN_HTTP=1. An
// EnvHttpProxyAgent made with a noProxy of its own reads that instead of NO_PROXY, so it is asked which of its agents
// it would use, and put back as it was. A dispatcher an application wraps is read for its certificate settings where
// they can be read (a wrapper's own fields, a composed Agent); what cannot be (a Pool's, a RetryAgent's) is said in the
// README. Each case runs in a Node process of its own, with undici's classes taken from the dispatchers Node itself
// made, against a real origin, proxy and TLS listener here that record what reaches them. Test data only.
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import {after, test} from 'node:test';
import util from 'node:util';

const execFileP = util.promisify(execFile);
const INDEX = JSON.stringify(new URL('../src/index.js', import.meta.url).href);
const README = fs.readFileSync(new URL('../README.md', import.meta.url), 'utf8');
const words = text => text.replace(/\s+/g, ' ');

// As client.test.js's GLOBAL_SLOT: the slot this Node's fetch reads, and setGlobal(d), as undici's setGlobalDispatcher
// sets d (undici 8, Node 26: d in .2 and a Dispatcher1Wrapper of it in .1; undici 5 to 7 read .1). field(o, n): undici's
// own field n of o (a symbol it describes so).
const PRELUDE = `const {Client, MemoryStore} = await import(${INDEX});
    const undici8 = Number.parseInt(process.versions.undici ?? '0', 10) >= 8;
    const sym = Symbol.for(undici8 ? 'undici.globalDispatcher.2' : 'undici.globalDispatcher.1');
    const setGlobal = d => {
      globalThis[sym] = d;
      const legacy = Symbol.for('undici.globalDispatcher.1');
      if (undici8 && globalThis[legacy]) globalThis[legacy] = new globalThis[legacy].constructor(d);
    };
    const field = (o, n) => {
      if (o === null || typeof o !== 'object') return undefined;
      const k = Object.getOwnPropertySymbols(o).find(s => s.description === n);
      return k && o[k];
    };
    const client = server => new Client({server, readRetryWaitsMs: [], timeoutMs: 5000,
      store: new MemoryStore({state: {}, token: 'vpa_TEST-ONLY'})});
    const ask = async (c, out) => {
      try { out.ok = await c.me(); } catch (e) { Object.assign(out, {code: e.code, via: e.extra?.via ?? null, message: e.message}); }
      return out;
    };`;

const seen = [];
const origin = http.createServer((req, res) => { seen.push(`origin ${req.url} ${req.headers.authorization ?? '-'}`); res.end('{"ok":1}'); });
const proxy = net.createServer(s => s.once('data', d => { seen.push(`proxy ${d.toString('latin1').split('\r\n')[0]}`); s.end('HTTP/1.1 403 Forbidden\r\n\r\n'); }));
const tlsPort = net.createServer(s => { seen.push('tls listener'); s.destroy(); });
await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve));
await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve));
await new Promise(resolve => tlsPort.listen(0, '127.0.0.1', resolve));
after(() => { origin.close(); proxy.close(); tlsPort.close(); });
const PORT = origin.address().port, SERVER = `http://127.0.0.1:${PORT}`, P = `http://127.0.0.1:${proxy.address().port}`;
const HTTPS = `https://127.0.0.1:${tlsPort.address().port}`;
const ME = 'origin /pilot/v1/me Bearer vpa_TEST-ONLY';
const proxiedTo = path => new RegExp(`^proxy (CONNECT 127\\.0\\.0\\.1:${PORT} |GET http://127\\.0\\.0\\.1:${PORT}${path} )`);
const BASE = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(https?_proxy|no_proxy|node_use_env_proxy|node_options|valun_allow_plain_http|node_tls_reject_unauthorized|node_extra_ca_certs)$/i.test(k)));

/** `script` in a Node process of its own with `args` and these environment variables: its last line, as JSON. */
async function run(script, args, env = {}) {
  seen.length = 0;
  const {stdout} = await execFileP(process.execPath, ['--no-warnings', '--input-type=module', '-e', script, ...args],
    {env: {...BASE, ...env}, timeout: 30_000});
  await new Promise(resolve => setTimeout(resolve, 50));
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

test('an EnvHttpProxyAgent made with a noProxy of its own is asked which agent it uses: NO_PROXY naming the server does not send the token through its proxy, and the agent works as before', async () => {
  // Node makes its own EnvHttpProxyAgent with NODE_USE_ENV_PROXY=1 (Node 22 and later): the script takes its class
  // there. The application's own agent reads only the noProxy it was made with; the client read NO_PROXY.
  const script = `${PRELUDE}
    const [server, mode, noProxy] = process.argv.slice(1);
    const own = [2, 1].map(n => globalThis[Symbol.for('undici.globalDispatcher.' + n)]).find(d => d?.constructor?.name === 'EnvHttpProxyAgent');
    if (!own) { console.log(JSON.stringify({skipped: true})); process.exit(0); }
    let agent = own;
    if (mode === 'app') {
      agent = new own.constructor({httpProxy: process.env.LAB_PROXY, noProxy});
      setGlobal(agent);
    } else if (mode === 'app-factory') {        // its direct Agent made with a factory of its own
      const Pool = field(field(own, 'no proxy agent'), 'factory')('http://x.invalid', {}).constructor;
      agent = new own.constructor({httpProxy: process.env.LAB_PROXY, noProxy, factory: (o, opts) => new Pool(o, opts)});
      setGlobal(agent);
    }
    const out = await ask(client(server), {});
    // put back as it was: neither agent keeps a dispatch of its own, and a request through it goes where it went
    out.restored = ['no proxy agent', 'http proxy agent'].every(n => !Object.hasOwn(field(agent, n), 'dispatch'));
    try { out.after = (await fetch(server + '/after')).status; } catch (e) { out.after = 'error'; }
    console.log(JSON.stringify(out));`;
  const env = {NODE_USE_ENV_PROXY: '1', HTTP_PROXY: P, LAB_PROXY: P};
  let r = await run(script, [SERVER, 'node'], {...env, NO_PROXY: '127.0.0.1'});
  if (r.skipped) return;                        // Node 18 and 20 make no EnvHttpProxyAgent
  // Node's own agent, NO_PROXY naming the server: direct, as before
  assert.deepEqual([r.ok, r.restored, r.after, seen], [{ok: 1}, true, 200, [ME, 'origin /after -']], JSON.stringify(r));
  // the application's agent, whose noProxy does not name it: refused, though NO_PROXY names it (the request made after
  // it goes through the agent's proxy, which refuses it: a 403, or a tunnel that fails)
  r = await run(script, [SERVER, 'app', 'example.invalid'], {...env, NO_PROXY: '127.0.0.1'});
  assert.deepEqual([r.code, r.via, r.restored], ['plain_http', 'dispatcher', true], JSON.stringify(r));
  assert.ok([403, 'error'].includes(r.after), JSON.stringify(r));
  assert.match(r.message, new RegExp(`^${SERVER.replace(/\./g, '\\.')} is plain http on this machine, but this process's fetch dispatcher \\(EnvHttpProxyAgent, whose own noProxy does not name 127\\.0\\.0\\.1, set with setGlobalDispatcher\\) may send it through a proxy`));
  assert.match(r.message, /Nothing was sent\. Name it in that agent's own noProxy \(127\.0\.0\.1\), give this client a fetch that reaches it directly \(options\.fetch\)/);
  assert.equal(seen.length, 1, JSON.stringify(seen));
  assert.match(seen[0], proxiedTo('/after'), 'only the request made after it, through that proxy: the token went nowhere');
  // opted in: through that agent's proxy, which shows the agent proxies indeed
  r = await run(script, [SERVER, 'app', 'example.invalid'], {...env, NO_PROXY: '127.0.0.1', VALUN_ALLOW_PLAIN_HTTP: '1'});
  assert.match(seen[0] ?? '', proxiedTo('/pilot/v1/me'), JSON.stringify(seen));
  // the application's agent whose noProxy names the server, NO_PROXY too: direct
  r = await run(script, [SERVER, 'app', '127.0.0.1'], {...env, NO_PROXY: '127.0.0.1'});
  assert.deepEqual([r.ok, r.restored, r.after, seen], [{ok: 1}, true, 200, [ME, 'origin /after -']], JSON.stringify(r));
  // NO_PROXY not naming it is read first, as before: refused, with how to name it there
  r = await run(script, [SERVER, 'app', '127.0.0.1'], env);
  assert.deepEqual([r.code, r.via], ['plain_http', 'proxy'], JSON.stringify(r));
  assert.match(r.message, /Name it in NO_PROXY as its URL does \(127\.0\.0\.1\)/);
  // its direct Agent made with a factory of its own: refused, nothing sent
  r = await run(script, [SERVER, 'app-factory', '127.0.0.1'], {...env, NO_PROXY: '127.0.0.1'});
  assert.deepEqual([r.code, r.via], ['plain_http', 'dispatcher'], JSON.stringify(r));
  assert.match(r.message, /this process's fetch dispatcher \(EnvHttpProxyAgent with a factory of its own, set with setGlobalDispatcher\)/);
  assert.ok(!seen.includes(ME), JSON.stringify(seen));
});

test('an Agent made with a factory of its own, or with interceptors its undici runs, is not judged as Node\'s own Agent: over plain http a token goes to this machine through it only with VALUN_ALLOW_PLAIN_HTTP=1', async () => {
  // undici 5 and 6 (Node 18 to 22) run an Agent's interceptors option on each request, for its pools and clients too;
  // undici 7 and 8 keep it but never run it, so there such an Agent is Node's own Agent still, and sends directly.
  const script = `${PRELUDE}
    const [server, mode] = process.argv.slice(1);
    try { await fetch('data:,x'); } catch {}           // Node makes its own Agent
    const own = globalThis[sym];
    if (own?.constructor?.name !== 'Agent') { console.log(JSON.stringify({skipped: true})); process.exit(0); }
    const Agent = own.constructor, Pool = field(own, 'factory')('http://x.invalid', {}).constructor;
    const hops = [];
    const interceptor = dispatch => (opts, handler) => { hops.push('interceptor'); return dispatch(opts, handler); };
    if (mode === 'factory') setGlobal(new Agent({factory: (o, opts) => { hops.push('factory'); return new Pool(o, opts); }}));
    else if (mode === 'interceptors') setGlobal(new Agent({interceptors: {Agent: [interceptor]}}));
    else if (mode === 'client-interceptors') setGlobal(new Agent({interceptors: {Client: [interceptor]}}));
    const runs = Array.isArray(field(globalThis[sym], 'dispatch interceptors'));
    console.log(JSON.stringify(await ask(client(server), {hops, runs, undici: process.versions.undici})));`;
  let r = await run(script, [SERVER, 'plain']);
  assert.deepEqual([r.ok, r.hops, seen], [{ok: 1}, [], [ME]], `Node's own Agent: direct, as before: ${JSON.stringify(r)}`);
  r = await run(script, [SERVER, 'factory']);
  assert.deepEqual([r.code, r.via, r.hops, seen], ['plain_http', 'dispatcher', [], []], JSON.stringify(r));
  assert.match(r.message, /this process's fetch dispatcher \(Agent with a factory of its own, set with setGlobalDispatcher\) may send it through a proxy/);
  r = await run(script, [SERVER, 'factory'], {VALUN_ALLOW_PLAIN_HTTP: '1'});
  assert.deepEqual([r.ok, r.hops, seen], [{ok: 1}, ['factory'], [ME]], `opted in: through its factory's pool: ${JSON.stringify(r)}`);
  for (const mode of ['interceptors', 'client-interceptors']) {
    r = await run(script, [SERVER, mode]);
    if (r.runs) {                               // undici 5 or 6: they run, so they may send it anywhere
      assert.deepEqual([r.code, r.via, r.hops, seen], ['plain_http', 'dispatcher', [], []], `${mode}: ${JSON.stringify(r)}`);
      assert.match(r.message, /\(Agent with interceptors, set with setGlobalDispatcher\)/);
    } else {                                    // undici 7 or 8: never run, so the Agent sends directly
      assert.deepEqual([r.ok, r.hops, seen], [{ok: 1}, [], [ME]], `${mode} on undici ${r.undici}: ${JSON.stringify(r)}`);
    }
  }
});

test('a dispatcher an application wraps is read for its certificate settings where it can be: no token goes over https through a wrapper of an Agent that checks no certificate, nor a composed one', async () => {
  const script = `${PRELUDE}
    const [server, mode] = process.argv.slice(1);
    try { await fetch('data:,x'); } catch {}           // Node makes its own Agent
    const own = globalThis[sym];
    if (own?.constructor?.name !== 'Agent') { console.log(JSON.stringify({skipped: true})); process.exit(0); }
    const Agent = own.constructor, Pool = field(own, 'factory')('http://x.invalid', {}).constructor;
    const off = {connect: {rejectUnauthorized: false}};
    class Wrapper {                             // an application's: it logs, and hands each request on to its dispatcher
      constructor(inner, as) { this[as] = inner; this.as = as; }
      dispatch(opts, handler) { return this[this.as].dispatch(opts, handler); }
      close() { return this[this.as].close(); }
      destroy() { return this[this.as].destroy(); }
    }
    class RetryAgent {                          // undici's own keeps its agent in a private field: it cannot be read
      #agent;
      constructor(agent) { this.#agent = agent; }
      dispatch(opts, handler) { return this.#agent.dispatch(opts, handler); }
      close() { return this.#agent.close(); }
      destroy() { return this.#agent.destroy(); }
    }
    let made = mode;
    if (mode === 'wrap-checking') setGlobal(new Wrapper(new Agent(), 'dispatcher'));
    else if (mode.startsWith('wrap-')) setGlobal(new Wrapper(new Agent(off), mode.slice(5)));
    else if (mode === 'nested') setGlobal(new Wrapper(new Wrapper(new Agent({tls: {rejectUnauthorized: false}}), 'agent'), 'dispatcher'));
    else if (mode === 'compose' && typeof Agent.prototype.compose === 'function') {      // undici 6 and later
      setGlobal(new Agent(off).compose(dispatch => (opts, handler) => dispatch(opts, handler)));
    } else if (mode === 'pool') setGlobal(new Pool(server, off));
    else if (mode === 'retry') setGlobal(new RetryAgent(new Agent(off)));
    else made = null;
    console.log(JSON.stringify(await ask(client(server), {made, name: globalThis[sym]?.constructor?.name})));`;
  const refused = (r, name) => {
    assert.deepEqual([r.code, r.via, seen], ['tls_unverified', 'dispatcher', []], JSON.stringify(r));
    assert.match(r.message, new RegExp(`this process's fetch dispatcher \\(${name}\\) does not check a server's certificate \\(rejectUnauthorized: false\\)`));
  };
  const sent = (r, what) => {                   // sent as asked: the handshake reaches the listener, which closes it
    assert.deepEqual([r.code, r.via], ['unreachable', null], `${what}: ${JSON.stringify(r)}`);
    assert.ok(seen.includes('tls listener'), what);
  };
  let r = await run(script, [HTTPS, 'plain']);
  if (r.skipped) return;
  sent(r, 'Node\'s own Agent, which checks certificates');
  for (const as of ['dispatcher', 'agent', '_dispatcher', '_agent']) refused(await run(script, [HTTPS, `wrap-${as}`]), 'Wrapper');
  refused(await run(script, [HTTPS, 'nested']), 'Wrapper');
  sent(await run(script, [HTTPS, 'wrap-checking']), 'a wrapper of an Agent that checks certificates');
  r = await run(script, [HTTPS, 'compose']);    // undici 7 and 8: a Proxy that reads as the Agent; 6: ComposedDispatcher
  if (r.made === null) sent(r, 'undici 5 has no compose(): Node\'s own Agent');
  else if (r.name === 'Agent') refused(r, 'Agent');
  else sent(r, `${r.name}: its dispatcher is in a private field`);
  // What cannot be read is sent as asked, as js/README.md says: a Pool's settings are kept inside its connect function,
  // a RetryAgent's agent in a private field
  sent(await run(script, [HTTPS, 'pool']), 'a Pool');
  sent(await run(script, [HTTPS, 'retry']), 'a RetryAgent');
  assert.match(words(README), /not a `Pool`, a `Client` or a `BalancedPool`/);
  assert.match(words(README), /a `RetryAgent`/);
});

test('js/README.md: FileStore\'s files are owner-only on POSIX only; on Windows they take their folder\'s permissions; dispatchers and fetch wrappers this client cannot see into are named', () => {
  const text = words(README);
  assert.match(text, /On POSIX \(Linux and macOS\) each write goes to a fresh temporary file opened with `O_EXCL` and mode `0600`/);
  assert.match(text, /a new folder is created `0700`/);
  assert.match(text, /On Windows Node ignores a file's mode, so `FileStore`'s files, the profile with the agent's key and token among them, and the folders it makes take the permissions of the folder they are in/);
  assert.match(text, /the Python client and CLI make each profile owner-only there \(on NTFS\)/);
  assert.match(text, /`valun doctor` names whoever else the folder lets in/);
  assert.doesNotMatch(text, /FileStore` \(Node\) reads and writes the Python client's file layout\. Each write goes to a fresh temporary file opened with `O_EXCL` and mode `0600`, which is then renamed over the state file\. A new folder is created `0700`\. On load/,
    'no longer said for every OS');
  // dispatchers
  assert.match(text, /an `Agent` made with interceptors that its undici runs \(undici 5 and 6, Node 18 to 22; undici 7 and 8 keep that option but never run it\) or with a factory of its own/);
  assert.match(text, /An `EnvHttpProxyAgent` made with a `noProxy` of its own reads that instead of `NO_PROXY`/);
  assert.match(text, /A `fetch` wrapper that sends through an `Agent` of its own, kept out of sight, cannot be inspected by this client/);
});
