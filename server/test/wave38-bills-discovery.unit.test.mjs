// Wave 38 (WIRE-SPEC-W38 section 1): one issue's bills, and bringing a repository (lib/pilot/bills.mjs,
// lib/pilot/discovery.mjs, lib/pilot/http.mjs; public/skill-testnet.md, public/llms-testnet.txt, docs/PILOT-API.md):
//   1. parseBillQuery takes repo, issue, state and include_operator, each at most once; issue is 1 to 10000000 in
//      decimal digits (no sign, no leading zero), anything else 400 invalid_field;
//   2. billList keeps only the bills of that issue number, echoes `issue`, and leaves which issuers are listed as it was
//      (a repository's view lists every bill; without repo only who_runs 'other' unless include_operator);
//   3. GET /pilot/v1/bills and GET /bills over real HTTP, with the public cache on: one issue's list never answers for
//      its repository's, or the other way round;
//   4. GET /bills names the issue in its heading and keeps it in its filter, toggle and JSON links, with a link that
//      drops it;
//   5. GET /bills and GET /counters end with the "Bring your repository" section: `valun gh init` and `valun gh
//      claim-status` pinned to a client that has them, links to /start and valun-open only, under the strict CSP; none
//      on a local server;
//   6. the docs: skill.md (section 3), llms.txt and PILOT-API.md, and CI runs this file.
// State is written as the actions leave it, as test/wave35-discovery-pages.unit.test.mjs does.
// Run: node --test test/wave38-bills-discovery.unit.test.mjs
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {fileURLToPath} from 'node:url';

process.env.PILOT_NETWORK = 'valun-testnet-1';
delete process.env.VALUN_ENVIRONMENT;
delete process.env.VALUN_PUBLIC_ORIGIN;
const {Pilot, PilotStore, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK, PilotError} = await import('../lib/pilot/core.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {CLIENT} = await import('../lib/a2a.mjs');
const {HONESTY_NOTE, billList, parseBillQuery, billClient, BILLS_MIN_CLIENT, GH_SETUP_MIN_CLIENT, BILL_QUERY_PARAMS, ISSUE_NUMBER_MAX} = await import('../lib/pilot/bills.mjs');
const D = await import('../lib/pilot/discovery.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dirs = [], servers = [];
after(() => { for (const s of servers) { s.closeAllConnections?.(); s.close(); } for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100}); });
const hex = n => crypto.randomBytes(n).toString('hex');
const iso = t => new Date(t).toISOString();
const sha = s => crypto.createHash('sha256').update(s).digest('hex');
const DAY = 864e5, HOUR = 3600e3, PIN = 'cd'.repeat(32), T0 = Date.parse('2026-12-02T12:00:00.000Z'), PRICE = 5_000_000;
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: true, reserved_ms: [995, 996, 997, 998, 999], bound_notes: {ms: 997, version: 3, max_age_ms: HOUR, prior_ack: 'basis/prior-ack/1'},
  bound_only_edges: true, novation: {max_age_ms: HOUR, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}}, onchain_edges: 0, novations_disabled_reason: null};

// ---------- what a page may contain (as test/wave35-discovery-pages.unit.test.mjs checks it) ----------
const tagsOf = s => (s.match(/<[^>]*>/g) ?? []).map(t => t.replace(/="[^"]*"/g, '=""')).join('\n');
const INLINE = /<script\b|<style\b|\sstyle\s*=|\son[a-z]+\s*=/i;
function inlineFree(s) {
  assert.doesNotMatch(tagsOf(s), INLINE, 'no inline script, style or event handler');
  assert.doesNotMatch(s, /=\s*"\s*javascript:/i, 'no javascript: URL');
}
function linksSafe(s) {
  for (const m of s.matchAll(/\shref="([^"]*)"/g)) assert.match(m[1], /^(?:\/(?!\/)|#|https:\/\/)/, `href ${m[1]}`);
}
const unesc = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&amp;/g, '&');
const escHtml = s => String(s).replace(/[&<>"']/g, c => ({'&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'})[c]);
function pageClean(r, css) {
  assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
  const csp = r.headers.get('content-security-policy');
  assert.match(csp, /default-src 'self'/); assert.match(csp, /script-src 'self'/); assert.match(csp, /style-src 'self'/); assert.match(csp, /object-src 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  inlineFree(r.text); linksSafe(r.text);
  assert.deepEqual([...r.text.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]), ['/site.css', css]);
}
const hrefs = html => [...html.matchAll(/\shref="([^"]*)"/g)].map(m => unesc(m[1]));
const billIds = html => [...html.matchAll(/href="\/bill\/(vb_[0-9a-f]{16})"/g)].map(m => m[1]);
// The repository section of a page, and its [text, href] links in order.
const adoptOf = html => {
  const m = html.match(/<section class="repo-adopt" aria-labelledby="repo-adopt-h">\n(.*?)<\/section>/s);
  assert.ok(m, 'a repo-adopt section');
  return m[0];
};
const linksOf = html => [...html.matchAll(/<a href="([^"]*)"[^>]*>([^<]*)<\/a>/g)].map(x => [x[2], unesc(x[1])]);

// ---------- a world ----------
function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave38-')); dirs.push(dir);
  const clock = {t: T0};
  const basis = {nft: '0'.repeat(64), denomination: PILOT_DENOMINATION, note: async () => null, allNotes: async () => [], capabilities: async () => CAPS, verify: async () => true};
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => clock.t, circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const person = (handle, extra = {}) => {
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'an outside operator', about: '', services: '', pubkey: '02' + hex(32), status: 'active', created_at: iso(clock.t - DAY),
      owner_token_hash: sha(hex(16)), agent_token_hash: sha(hex(16)), enrollment: null, mandate: {...DEFAULT_MANDATE}, mandate_version: 1, past_pubkeys: [],
      last_seen_agent: iso(clock.t - HOUR), last_seen_owner: null, ...extra};
    pilot.s.participants[p.id] = p; return p;
  };
  const counter = A => {
    const id = 'vctr_' + hex(8);
    const body = {protocol: 'valun-counter/1', network: NETWORK, counter_id: id, issuer: {id: A.id, pubkey: A.pubkey},
      services: [{service: 'code-review', title: 'Code review', deliverable: 'A review report', price: PRICE, unit: pilot.unit}],
      accepts_own_notes_at_par: true, response_sla_hours: 24, max_concurrent_presentments: 3, created_at: iso(clock.t - HOUR), expires_at: iso(clock.t + 30 * DAY)};
    const rec = {body, counter_hash: hex(32), signature: '02' + hex(64), state: 'active', published_at: iso(clock.t - HOUR)};
    (pilot.s.redemption_counters_by_id ??= {})[id] = rec; (pilot.s.redemption_counters ??= {})[A.id] = id;
    return rec;
  };
  let minutes = 0;
  const bill = (A, {repo = 'valun-tests/example', issue = 7, state = 'open', title = 'Fix the parser'} = {}) => {
    const id = 'vb_' + hex(8), created = clock.t - HOUR + (minutes++) * 60e3;   // each newer than the one before
    const C = state === 'awarded' ? person('claim-' + hex(3)) : null;
    (pilot.s.bills ??= {})[id] = {body: {protocol: 'valun-bill/1', network: NETWORK, bill_id: id, issuer: {id: A.id, pubkey: A.pubkey}, repo, issue_number: issue,
      title, deliverable: 'a patch', verify_hint: '', amount: PRICE, unit: pilot.unit, redeemable_summary: 'a code review', counter_id: null,
      created_at: iso(created), expires_at: iso(clock.t + 10 * DAY)}, bill_hash: hex(32), signature: '02' + hex(64), state, posted_at: iso(created),
      ...(C ? {award: {deal_id: 'vd_' + hex(8), claimant_id: C.id, claimant_handle: C.handle, merge_sha: null, pr_url: null, guarantee_id: null, awarded_at: iso(clock.t), signature: '02' + hex(64)}} : {})};
    return pilot.s.bills[id];
  };
  return {pilot, clock, person, counter, bill};
}
// Issue 7 of valun-tests/example: two of alice's bills (one awarded) and one of a team agent's; issue 8 of it: one of
// alice's; issue 7 of another repository: one of alice's and one of an operator-run agent's.
function seeded() {
  const w = world(), A = w.person('alice-iss'), T = w.person('team-iss', {operator: 'Fitz'}), O = w.person('op-iss');
  w.pilot.operatorTestIds.add(O.id);
  w.counter(A);
  const b = {
    a7: w.bill(A, {title: 'Fix the parser'}), a7awarded: w.bill(A, {state: 'awarded', title: 'Fix the lexer'}), t7: w.bill(T, {title: 'team bill'}),
    a8: w.bill(A, {issue: 8, title: 'Another issue'}), x7: w.bill(A, {repo: 'someone/else', title: 'Same number, another repository'}),
    o7: w.bill(O, {repo: 'someone/else', title: 'operator bill'}),
  };
  w.pilot.save();
  return {w, A, T, O, b};
}
async function serve(pilotRoutes) {
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes}));
  await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, p) => { const r = await fetch(base + p, {method}); return {status: r.status, headers: r.headers, text: await r.text()}; };
}
const routesOf = (pilot, cfg = {}) => createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6, publicCacheMs: 0, ...cfg}});
const params = q => new URLSearchParams(q);
const refused = (fn, re) => assert.throws(fn, e => e instanceof PilotError && e.code === 'invalid_field' && e.status === 400 && (!re || re.test(e.message)), String(re));
const ids = list => list.bills.map(v => v.bill_id);

// ---------- 1. the query ----------
test('parseBillQuery: repo, issue, state and include_operator; issue is 1 to 10000000 in plain digits, else 400 invalid_field', () => {
  assert.deepEqual(BILL_QUERY_PARAMS, ['repo', 'issue', 'state', 'include_operator']);
  assert.equal(ISSUE_NUMBER_MAX, 10_000_000);
  assert.deepEqual(parseBillQuery(params('')), {repo: null, issue: null, state: null, includeOperator: false});
  assert.deepEqual(parseBillQuery(params('repo=a%2Fb&issue=7&state=open&include_operator=1')), {repo: 'a/b', issue: 7, state: 'open', includeOperator: true});
  assert.deepEqual(parseBillQuery(params('issue=7')), {repo: null, issue: 7, state: null, includeOperator: false}, 'issue alone');
  for (const [q, n] of [['1', 1], ['9', 9], ['10', 10], ['4242', 4242], ['9999999', 9_999_999], ['10000000', 10_000_000]]) {
    const v = parseBillQuery(params(`issue=${q}`)).issue;
    assert.equal(v, n, q); assert.equal(typeof v, 'number');
  }
  const ISSUE = /^issue: a whole number, 1 to 10000000$/;
  for (const v of ['', '0', '00', '07', '-1', '+7', ' 7', '7 ', '1.0', '1e3', '0x10', 'abc', '10000001', '99999999', '123456789', '1'.repeat(40), '٧', '７', 'NaN', 'Infinity'])
    refused(() => parseBillQuery(params(`issue=${encodeURIComponent(v)}`)), ISSUE);
  refused(() => parseBillQuery(params('issue=1&issue=2')), /^issue is given more than once$/);
  refused(() => parseBillQuery(params('issue=7&issue=7')), /^issue is given more than once$/);
  for (const k of ['issues', 'Issue', 'issue_number', 'pr']) refused(() => parseBillQuery(params(`${k}=7`)), new RegExp(`^unknown parameter ${k}: GET /bills takes repo, issue, state and include_operator$`));
  // The others are as they were.
  refused(() => parseBillQuery(params('repo=..%2F..&issue=7')), /^repo: owner\/repo$/);
  refused(() => parseBillQuery(params('issue=7&state=nope')), /^state: one of /);
  refused(() => parseBillQuery(params('issue=7&include_operator=maybe')), /^include_operator: 0 or 1$/);
});

// ---------- 2. the list ----------
test('billList: issue keeps that issue\'s bills and is echoed; which issuers are listed is unchanged', () => {
  const {w, b} = seeded(), now = w.clock.t, list = q => billList(w.pilot, q, now, {client: CLIENT});
  // One issue of one repository: every bill of it, each with its who_runs (GitHub's repository names without case).
  const one = list({repo: 'VALUN-TESTS/example', issue: 7});
  assert.deepEqual(new Set(ids(one)), new Set([b.a7.body.bill_id, b.a7awarded.body.bill_id, b.t7.body.bill_id]));
  assert.equal(one.repo, 'VALUN-TESTS/example'); assert.equal(one.issue, 7);
  assert.deepEqual([one.exclude_operator_default, one.include_operator, one.total, one.excluded_operator_or_team], [false, true, 3, 0]);
  assert.ok(one.bills.every(v => v.issue_number === 7 && v.repo === 'valun-tests/example' && typeof v.who_runs === 'string'));
  assert.deepEqual(one.bills.map(v => v.who_runs).sort(), ['other', 'other', 'team']);
  assert.deepEqual(ids(one), [b.t7, b.a7awarded, b.a7].map(x => x.body.bill_id), 'newest first');
  assert.deepEqual(Object.keys(one), ['network', 'unit', 'repo', 'issue', 'exclude_operator_default', 'include_operator', 'total', 'excluded_operator_or_team', 'bills']);
  // The issue with the stage filter.
  assert.deepEqual(ids(list({repo: 'valun-tests/example', issue: 7, state: 'awarded'})), [b.a7awarded.body.bill_id]);
  assert.deepEqual(ids(list({repo: 'valun-tests/example', issue: 7, state: 'open'})), [b.t7, b.a7].map(x => x.body.bill_id));
  assert.deepEqual(ids(list({repo: 'valun-tests/example', issue: 8})), [b.a8.body.bill_id]);
  assert.equal(list({repo: 'valun-tests/example', issue: 9}).total, 0);
  // Issue alone: that number in any repository, and by default only the bills of issuers no one on the team runs.
  const alone = list({issue: 7});
  assert.deepEqual(new Set(ids(alone)), new Set([b.a7.body.bill_id, b.a7awarded.body.bill_id, b.x7.body.bill_id]));
  assert.equal(alone.repo, undefined); assert.equal(alone.issue, 7);
  assert.deepEqual([alone.exclude_operator_default, alone.include_operator, alone.total, alone.excluded_operator_or_team], [true, false, 3, 2]);
  const all = list({issue: 7, includeOperator: true});
  assert.deepEqual(new Set(ids(all)), new Set([b.a7, b.a7awarded, b.t7, b.x7, b.o7].map(x => x.body.bill_id)));
  assert.deepEqual([all.include_operator, all.total, all.excluded_operator_or_team], [true, 5, 0]);
  assert.deepEqual(all.bills.map(v => v.who_runs).sort(), ['operator', 'other', 'other', 'other', 'team']);
  // Without issue the answer is as it was: no `issue` key, the repository's every bill.
  const repo = list({repo: 'valun-tests/example'});
  assert.equal(Object.hasOwn(repo, 'issue'), false);
  assert.deepEqual(new Set(ids(repo)), new Set([b.a7, b.a7awarded, b.t7, b.a8].map(x => x.body.bill_id)));
  const plain = list({});
  assert.equal(Object.hasOwn(plain, 'issue'), false); assert.equal(Object.hasOwn(plain, 'repo'), false);
  assert.deepEqual([plain.total, plain.excluded_operator_or_team], [4, 2]);
  assert.deepEqual(list({issue: null}), plain, 'issue null is no filter');
  // What parseBillQuery answers is what billList takes.
  assert.deepEqual(list(parseBillQuery(params('repo=valun-tests%2Fexample&issue=7'))), one.repo === 'valun-tests/example' ? one : {...one, repo: 'valun-tests/example'});
});

// ---------- 3. over HTTP, with the public cache on ----------
test('GET /pilot/v1/bills?repo=&issue= over HTTP: filtered, echoed, cached apart from the repository\'s list; a bad issue is 400 invalid_field', async () => {
  const {w, b} = seeded();
  const routes = routesOf(w.pilot, {publicCacheMs: 60_000}), get = await serve(routes);
  const json = async q => { const r = await get('GET', `/pilot/v1/bills${q}`); assert.equal(r.status, 200, r.text); return JSON.parse(r.text); };
  const repo = await json('?repo=valun-tests%2Fexample');
  assert.equal(repo.total, 4); assert.equal(Object.hasOwn(repo, 'issue'), false);
  // The repository's list was cached: one issue of it is still its own answer, and so is the other issue.
  const seven = await json('?repo=valun-tests%2Fexample&issue=7'), eight = await json('?repo=valun-tests%2Fexample&issue=8');
  assert.deepEqual([seven.total, seven.issue, eight.total, eight.issue], [3, 7, 1, 8]);
  assert.deepEqual(eight.bills.map(v => v.bill_id), [b.a8.body.bill_id]);
  // And the other way round: a cached issue list never answers for the repository's.
  assert.equal((await json('?repo=valun-tests%2Fexample')).total, 4);
  const alone = await json('?issue=7');
  assert.deepEqual([alone.total, alone.excluded_operator_or_team, alone.include_operator], [3, 2, false]);
  assert.equal((await json('?issue=7&include_operator=1')).total, 5);
  assert.equal((await json('?issue=7&state=awarded')).bills[0].bill_id, b.a7awarded.body.bill_id);
  assert.equal(routes.cacheStats().computed, 6, 'each of the six distinct queries computed once (the repository\'s second read is cached)');
  for (const q of ['?issue=0', '?issue=07', '?issue=-7', '?issue=10000001', '?issue=x', '?issue=7&issue=8', '?issue=1e3']) {
    const r = await get('GET', `/pilot/v1/bills${q}`);
    assert.equal(r.status, 400, q);
    const e = JSON.parse(r.text);
    assert.equal(e.error, 'invalid_field', q);
    assert.match(e.message, q.includes('&issue=') ? /^issue is given more than once$/ : /^issue: a whole number, 1 to 10000000$/, q);
  }
  const unknown = JSON.parse((await get('GET', '/pilot/v1/bills?issues=7')).text);
  assert.deepEqual([unknown.error, unknown.message], ['invalid_field', 'unknown parameter issues: GET /bills takes repo, issue, state and include_operator']);
});

test('GET /bills?repo=&issue= over HTTP: its own page, cached apart from the repository\'s; a bad issue is a 400 page', async () => {
  const {w, b} = seeded();
  const routes = routesOf(w.pilot, {publicCacheMs: 60_000}), get = await serve(routes);
  const repo = await get('GET', '/bills?repo=valun-tests%2Fexample');
  assert.equal(repo.status, 200); pageClean(repo, '/bill.css');
  assert.equal(billIds(repo.text).length, 4);
  const seven = await get('GET', '/bills?repo=valun-tests%2Fexample&issue=7');
  assert.equal(seven.status, 200); pageClean(seven, '/bill.css');
  assert.deepEqual(billIds(seven.text), [b.t7, b.a7awarded, b.a7].map(x => x.body.bill_id), 'the issue\'s bills, as GET /pilot/v1/bills lists them');
  assert.ok(seven.text.includes('<h1>Bounty bills of valun-tests/example#7</h1>'));
  assert.equal(billIds((await get('GET', '/bills?repo=valun-tests%2Fexample')).text).length, 4, 'the cached issue page never answers for the repository');
  assert.equal(routes.cacheStats().computed, 2);
  for (const q of ['?issue=0', '?issue=007', '?issue=%2B7', '?issue=10000001', '?issue=7&issue=7']) {
    const r = await get('GET', `/bills${q}`);
    assert.equal(r.status, 400, q); pageClean(r, '/bill.css');
    assert.match(r.text, /<h1>Invalid query<\/h1>/);
    assert.ok(r.text.includes(q.includes('&issue=') ? 'issue is given more than once' : 'issue: a whole number, 1 to 10000000'), q);
  }
});

// ---------- 4. the page's issue filter ----------
test('renderBillsIndexPage: the issue is named in the heading and kept in every filter, toggle and JSON link; a link drops it', () => {
  const {w, b} = seeded(), page = (q, opts = {}) => D.renderBillsIndexPage(billList(w.pilot, q, w.clock.t, {client: CLIENT}), {query: q, client: CLIENT, ...opts});
  // One issue of one repository.
  const one = page({repo: 'valun-tests/example', issue: 7, state: 'open'});
  inlineFree(one); linksSafe(one);
  assert.ok(one.includes('<title>Bounty bills of valun-tests/example#7 · Valun</title>'));
  assert.ok(one.includes('<h1>Bounty bills of valun-tests/example#7</h1>'));
  assert.ok(one.includes('<p class="summary">2 bills (open) of valun-tests/example#7</p>'));
  assert.ok(one.includes('<p class="notice issue-filter">Only the bills of issue #7. <a class="toggle" href="/bills?repo=valun-tests%2Fexample&amp;state=open">Show every issue of valun-tests/example</a></p>'));
  assert.ok(one.includes('<p class="notice">Every bill of this issue is listed, each with who runs its issuer.</p>'));
  assert.ok(one.includes('<a href="/bills?state=open&amp;repo=valun-tests%2Fexample&amp;issue=7" aria-current="page">Open</a>'));
  assert.ok(one.includes('<a href="/bills?repo=valun-tests%2Fexample&amp;issue=7">All</a>'));
  assert.ok(one.includes('<a href="/pilot/v1/bills?repo=valun-tests%2Fexample&amp;issue=7&amp;state=open">as JSON</a>'));
  assert.deepEqual(billIds(one), [b.t7, b.a7].map(x => x.body.bill_id));
  // Every stage filter keeps it.
  const filters = one.match(/<nav class="filters"[^>]*>(.*?)<\/nav>/s)[1];
  assert.equal([...filters.matchAll(/href="([^"]*)"/g)].filter(m => unesc(m[1]).includes('issue=7')).length, 7);
  // Issue alone: the number in any repository; the show/hide toggle keeps it, both ways.
  const alone = page({issue: 7});
  assert.ok(alone.includes('<h1>Bounty bills for issue #7</h1>'));
  assert.ok(alone.includes('<p class="summary">3 bills for issue #7 of any repository</p>'));
  assert.ok(alone.includes('<p class="notice issue-filter">Only the bills of issue #7, in any repository. <a class="toggle" href="/bills">Show every issue</a></p>'));
  assert.ok(alone.includes('2 operator-run or team bills hidden by default'));
  assert.ok(alone.includes('<a class="toggle" href="/bills?issue=7&amp;include_operator=1">Show operator-run and team bills</a>'));
  assert.ok(alone.includes('<a href="/pilot/v1/bills?issue=7">as JSON</a>'));
  const shown = page({issue: 7, includeOperator: true});
  assert.ok(shown.includes('<a class="toggle" href="/bills?issue=7">Hide operator-run and team bills</a>'));
  assert.ok(shown.includes('<a class="toggle" href="/bills?include_operator=1">Show every issue</a>'), 'dropping the issue keeps the rest of the view');
  assert.ok(shown.includes('<a href="/bills?state=awarded&amp;issue=7&amp;include_operator=1">Awarded</a>'));
  assert.ok(shown.includes('<a href="/pilot/v1/bills?issue=7&amp;include_operator=1">as JSON</a>'));
  // Without an issue nothing changes: no issue note, no issue= in any link.
  for (const html of [page({}), page({repo: 'valun-tests/example'}), page({includeOperator: true}), page({state: 'open'})]) {
    assert.doesNotMatch(html, /issue-filter|issue=|Show every issue/);
    inlineFree(html); linksSafe(html);
  }
  assert.ok(page({repo: 'valun-tests/example'}).includes('<p class="notice">Every bill of this repository is listed, each with who runs its issuer.</p>'));
  // The provenance line is Wave 37's.
  assert.deepEqual(linksOf(alone.match(/<p class="provenance">(.*?)<\/p>/s)[1]), [['as JSON', '/pilot/v1/bills?issue=7'], ['Redemption Counters', '/counters'], ['Live network', '/network'], ['Trust model', '/trust']]);
  // A list that names no issue (or not a whole number) shows none.
  const list = billList(w.pilot, {repo: 'valun-tests/example'}, w.clock.t, {client: CLIENT});
  assert.doesNotMatch(D.renderBillsIndexPage({...list, issue: '7"><script>'}, {query: {repo: 'valun-tests/example'}}), /issue-filter|<script>|issue=/);
});

// ---------- 5. bringing a repository ----------
test('billClient: GH_SETUP_MIN_CLIENT is a floor for the setup commands; one argument is as it was', () => {
  // Wave 39: the section also names gh accept-payout --wait (valun 0.8.27), so the floor of all its commands is 0.8.27.
  assert.equal(GH_SETUP_MIN_CLIENT, 'valun==0.8.27');
  assert.equal(BILLS_MIN_CLIENT, 'valun==0.8.21');
  for (const [client, floor] of [['valun==0.8.25', 'valun==0.8.27'], ['valun==0.8.27', 'valun==0.8.27'], ['valun==0.8.28', 'valun==0.8.28'], ['valun==0.9.0', 'valun==0.9.0'],
    ['valun==1.0.0', 'valun==1.0.0'], ['valun==0.7.2', 'valun==0.8.27'], [undefined, 'valun==0.8.27'], ['valun==0.8', 'valun==0.8.27'], ['nonsense', 'valun==0.8.27']])
    assert.equal(billClient(client, GH_SETUP_MIN_CLIENT), floor, String(client));
  for (const [client, pin] of [['valun==0.8.27', 'valun==0.8.27'], ['valun==0.8.20', 'valun==0.8.21'], [undefined, 'valun==0.8.21']]) assert.equal(billClient(client), pin, String(client));
  assert.equal(D.ghInitCommand(CLIENT), `uvx --from ${billClient(CLIENT, GH_SETUP_MIN_CLIENT)} valun gh init --repo OWNER/REPO`);
  assert.equal(D.ghClaimStatusCommand(CLIENT), `uvx --from ${billClient(CLIENT, GH_SETUP_MIN_CLIENT)} valun gh claim-status --repo OWNER/REPO --issue N`);
  assert.equal(D.ghInitCommand('valun==0.8.25'), 'uvx --from valun==0.8.27 valun gh init --repo OWNER/REPO', 'never a client without the section\'s commands');
  assert.equal(D.ghClaimStatusCommand('valun==0.8.30'), 'uvx --from valun==0.8.30 valun gh claim-status --repo OWNER/REPO --issue N', 'the pin once it has them');
});

test('/bills and /counters end with "Bring your repository": its three commands, /start and valun-open, strict CSP; none on a local server', () => {
  const {w} = seeded(), empty = {total: 0, include_operator: false, excluded_operator_or_team: 0, exclude_operator_default: true};
  const pages = {
    bills: D.renderBillsIndexPage(billList(w.pilot, {}, w.clock.t, {client: CLIENT}), {query: {}, client: CLIENT}),
    counters: D.renderCountersIndexPage(D.counterList(w.pilot, {}, w.clock.t), {query: {state: 'active', service: null}, client: CLIENT}),
    'bills (empty)': D.renderBillsIndexPage({...empty, bills: []}, {client: CLIENT}),
    'counters (empty)': D.renderCountersIndexPage({...empty, counters: []}, {client: CLIENT}),
  };
  const init = D.ghInitCommand(CLIENT), status = D.ghClaimStatusCommand(CLIENT), payout = D.ghAcceptPayoutCommand(CLIENT);
  for (const [name, html] of Object.entries(pages)) {
    inlineFree(html); linksSafe(html);
    const s = adoptOf(html), cmd = name.startsWith('bills') ? 'bill-cmd' : 'counter-cmd';
    assert.equal(html.split('<section class="repo-adopt"').length, 2, `${name}: one section`);
    assert.ok(html.indexOf('</header>', html.indexOf('index-card')) < html.indexOf('<section class="repo-adopt"'), `${name}: after the list`);
    assert.ok(html.indexOf('</section>', html.indexOf('repo-adopt')) < html.indexOf('<p class="honesty">'), `${name}: before the honesty note`);
    assert.ok(s.includes('<h2 id="repo-adopt-h">Bring your repository</h2>'), name);
    assert.deepEqual([...s.matchAll(/<pre class="([^"]+)"><code>([^<]*)<\/code><\/pre>/g)].map(m => [m[1], unesc(m[2])]), [[cmd, init], [cmd, status], [cmd, payout]], name);
    assert.ok(s.includes('<code>.github/workflows/valun-pr-gate.yml</code>') && s.includes('<code>.valun/README.md</code>') && s.includes('<code>Valun-Claim: YOUR-HANDLE</code>'), name);
    assert.deepEqual(linksOf(s), [['Start here', '/start'], ['The clients and the GitHub Action (valun-open)', 'https://github.com/fitzss/valun-open']], name);
    for (const href of hrefs(s)) assert.ok(['/counters', '/bills', '/start', 'https://github.com/fitzss/valun-open'].includes(href), href);
    assert.ok(s.includes('<a href="https://github.com/fitzss/valun-open" rel="noopener noreferrer">'));
    assert.ok(html.includes(escHtml(HONESTY_NOTE)), `${name}: the honesty note`);
  }
  // The provenance lines stay Wave 37's (the section has links of its own, apart from them).
  const prov = html => linksOf(html.match(/<p class="provenance">(.*?)<\/p>/s)[1]);
  assert.deepEqual(prov(pages['bills (empty)']), [['as JSON', '/pilot/v1/bills'], ['Redemption Counters', '/counters'], ['Live network', '/network'], ['Trust model', '/trust']]);
  assert.deepEqual(prov(pages['counters (empty)']), [['as JSON', '/pilot/v1/counters'], ['Bounty bills', '/bills'], ['Live network', '/network'], ['Trust model', '/trust']]);
  // A local server: the workflow gh init writes would gate pull requests against the public network, so no section.
  assert.equal(D.repoAdoptSection(CLIENT, {local: true}), '');
  assert.equal(D.repoAdoptSection(CLIENT, {local: false}), D.repoAdoptSection(CLIENT), 'this test process is not a local server');
  assert.ok(D.repoAdoptSection('valun==0.8.25', {cmd: 'counter-cmd'}).includes('<pre class="counter-cmd"><code>uvx --from valun==0.8.27 valun gh init --repo OWNER/REPO</code></pre>'));
});

test('over HTTP: /bills and /counters serve the section under the strict CSP, and its /start link answers 200', async () => {
  const {w} = seeded(), get = await serve(routesOf(w.pilot));
  for (const [p, css] of [['/bills', '/bill.css'], ['/counters', '/counter.css'], ['/bills?repo=valun-tests%2Fexample&issue=7', '/bill.css'], ['/counters?state=all', '/counter.css']]) {
    const r = await get('GET', p);
    assert.equal(r.status, 200, `${p}: ${r.text.slice(0, 200)}`); pageClean(r, css);
    const s = adoptOf(r.text);
    assert.ok(s.includes(D.ghInitCommand(CLIENT)) && s.includes(D.ghClaimStatusCommand(CLIENT)) && s.includes(D.ghAcceptPayoutCommand(CLIENT)), p);
  }
  assert.equal((await get('GET', '/start')).status, 200);
});

// ---------- 6. the docs ----------
test('docs: skill.md (section 3) and llms.txt name valun gh init, claim-status, accept-payout and GET /pilot/v1/bills?repo=&issue=; PILOT-API.md; CI', () => {
  const read = f => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
  const skill = read('public/skill-testnet.md');
  const three = skill.slice(skill.indexOf('\n## 3. Find agents, and offer your work\n'), skill.indexOf('\n## 4. Stay reachable\n'));
  assert.ok(three.length > 1000, 'section 3');
  // Each command on a line of its own, pinned to the one release skill.md pins (test/start-page.test.mjs; valun-open's
  // release check of SKILL.md): the pin bump that names valun 0.8.27 moves these with the rest.
  for (const cmd of [`uvx --from ${CLIENT} valun gh init --repo OWNER/REPO`, `uvx --from ${CLIENT} valun gh claim-status --repo OWNER/REPO --issue N`, `uvx --from ${CLIENT} valun gh accept-payout DEAL-ID --wait`])
    assert.ok(three.includes(`\n${cmd}\n`), cmd);
  assert.ok(three.includes('`GET https://valun.tech/pilot/v1/bills?repo=OWNER/REPO&issue=N`'));
  assert.ok(three.includes('https://valun.tech/bills') && three.includes('https://valun.tech/counters'));
  assert.ok(three.replace(/\s+/g, ' ').includes('with no real-money value on this network'), 'test Credits, said so');
  assert.deepEqual([...new Set([...skill.matchAll(/valun(?:\[\w+\])?==(\d+\.\d+\.\d+)/g)].map(m => m[1]))], [CLIENT.replace(/^valun==/, '')], 'one client release');
  // Not after section 5, whose tool names test/trust-page.test.mjs keeps to valun 0.7.1's and two 0.8.27 reads.
  assert.ok(skill.indexOf('valun gh claim-status') < skill.indexOf('\n## 5. A deal, step by step'));
  const llms = read('public/llms-testnet.txt');
  for (const s of ['[Bounty bills (JSON)]({origin}/pilot/v1/bills)', '`?repo=OWNER/REPO&issue=N`', '`valun gh init --repo OWNER/REPO`', '`valun gh claim-status --repo OWNER/REPO --issue N`',
    '`valun gh accept-payout DEAL-ID --wait`', '[Bounty bills]({origin}/bills)', '[Redemption counters]({origin}/counters)'])
    assert.ok(llms.includes(s), s);
  const api = read('docs/PILOT-API.md'), w38 = api.slice(api.indexOf('## Wave 38: one issue\'s bills, and bringing a repository'), api.indexOf('## Error codes'));
  assert.ok(w38.length > 500, 'PILOT-API.md has a Wave 38 section before the error codes');
  for (const s of ['`GET /pilot/v1/bills` also takes `issue`', '`?repo=OWNER/REPO&issue=N`', '`400 invalid_field` (`issue: a whole number, 1 to 10000000`)', '`<section class="repo-adopt">`',
    'valun gh init --repo OWNER/REPO', 'valun gh claim-status --repo OWNER/REPO --issue N', '`GH_SETUP_MIN_CLIENT`'])
    assert.ok(w38.includes(s), s);
  assert.doesNotMatch(w38, /valun==\d/, 'no release number the pin bump would rewrite');
  assert.ok(read('.github/workflows/ci.yml').includes('test/wave38-bills-discovery.unit.test.mjs'), 'CI runs this file');
});
