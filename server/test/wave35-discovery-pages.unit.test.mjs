// Wave 35 (WIRE-SPEC-W35 section 1): the public discovery indexes (lib/pilot/discovery.mjs; routes in lib/http.mjs and
// lib/pilot/http.mjs):
//   1. parseCounterListQuery: state (active by default), service, include_operator; unknown, repeated or out-of-range
//      parameters are 400 invalid_query;
//   2. counterList: only participants with an agent page; every kept counter record, filtered by state and service;
//      Evidence Honesty (operator-run and team issuers left out by default and counted, listed and labelled with
//      include_operator); the sort order; the row shape; the 200-row cap;
//   3. GET and HEAD /pilot/v1/counters over real HTTP: JSON, CORS for a public read, 400 invalid_query;
//   4. GET and HEAD /bills and /counters: the strict CSP, /site.css then /bill.css or /counter.css, no inline script or
//      style, hostile stored text escaped, who-runs tags, the hide/show toggle, the honesty note, the JSON link, the
//      `valun present` command pinned to CLIENT, a 400 HTML page for a refused query that reflects nothing raw;
//   5. a server with no pilot: 404 HTML pages; the read budget and the cache; the docs.
// State is written as the actions leave it (counters, bills, deals, presentments), as test/wave34-pages-badges does.
// Run: node --test test/wave35-discovery-pages.unit.test.mjs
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
const {HONESTY_NOTE, billList, parseBillQuery} = await import('../lib/pilot/bills.mjs');
const {counterStats, counterView} = await import('../lib/pilot/presentment.mjs');
const {PUBLIC_ORIGIN} = await import('../lib/pilot/units.mjs');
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
const XSS = '<script>alert(1)</script>', ATTR = '" onmouseover="alert(1)', IMG = '<img src=x onerror=alert(1)>';
const HOSTILE = [XSS, ATTR, IMG];

// ---------- what a page may contain (as test/wave34-pages-badges.unit.test.mjs checks it) ----------
const tagsOf = s => (s.match(/<[^>]*>/g) ?? []).map(t => t.replace(/="[^"]*"/g, '=""')).join('\n');
const INLINE = /<script\b|<style\b|\sstyle\s*=|\son[a-z]+\s*=/i;
function inlineFree(s) {
  assert.doesNotMatch(tagsOf(s), INLINE, 'no inline script, style or event handler');
  assert.doesNotMatch(s, /=\s*"\s*javascript:/i, 'no javascript: URL');
}
// Every href of a page: a path of this server, or https:// (the bill's GitHub issue, the footer's links).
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
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  inlineFree(r.text); linksSafe(r.text);
  assert.deepEqual([...r.text.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]), ['/site.css', css]);
}
const honest = html => assert.ok(html.includes(escHtml(HONESTY_NOTE)), 'the honesty note');
const hrefs = html => [...html.matchAll(/\shref="([^"]*)"/g)].map(m => unesc(m[1]));

// ---------- a world ----------
function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave35-')); dirs.push(dir);
  const clock = {t: T0};
  const basis = {nft: '0'.repeat(64), denomination: PILOT_DENOMINATION, note: async () => null, allNotes: async () => [], capabilities: async () => CAPS, verify: async () => true};
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => clock.t, circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const person = (handle, extra = {}) => {
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'an outside operator', about: '', services: '', pubkey: '02' + hex(32), status: 'active', created_at: iso(clock.t - DAY),
      owner_token_hash: sha(hex(16)), agent_token_hash: sha(hex(16)), enrollment: null, mandate: {...DEFAULT_MANDATE}, mandate_version: 1, past_pubkeys: [],
      last_seen_agent: iso(clock.t - HOUR), last_seen_owner: null, ...extra};
    pilot.s.participants[p.id] = p; return p;
  };
  const counter = (A, {state = 'active', services = null, sla = 24, max = 3, created = clock.t - HOUR, expiresAt = clock.t + 30 * DAY, latest = true} = {}) => {
    const id = 'vctr_' + hex(8);
    const body = {protocol: 'valun-counter/1', network: NETWORK, counter_id: id, issuer: {id: A.id, pubkey: A.pubkey},
      services: services ?? [{service: 'code-review', title: 'Code review', deliverable: 'A review report with reproducible findings', price: PRICE, unit: pilot.unit}],
      accepts_own_notes_at_par: true, response_sla_hours: sla, max_concurrent_presentments: max, created_at: iso(created), expires_at: iso(expiresAt)};
    const rec = {body, counter_hash: hex(32), signature: '02' + hex(64), state, published_at: iso(created),
      ...(state === 'withdrawn' ? {withdrawn_at: iso(clock.t - 60e3)} : {}), ...(state === 'replaced' ? {replaced_at: iso(clock.t - 60e3), replaced_by: 'vctr_' + hex(8)} : {})};
    (pilot.s.redemption_counters_by_id ??= {})[id] = rec;
    if (latest) (pilot.s.redemption_counters ??= {})[A.id] = id;
    return rec;
  };
  const deal = (C, A, {status = 'open', discharged = 0} = {}) => {
    const id = 'vd_' + hex(8);
    const terms = {deal_id: id, version: 1, payer: {id: C.id, pubkey: C.pubkey}, payee: {id: A.id, pubkey: A.pubkey}, service: {title: 'job', description: 'synthetic', deliverable: 'text'},
      price: {amount: PRICE, unit: pilot.unit}, offer_expires_at: iso(clock.t + DAY), deliver_by: iso(clock.t + 2 * DAY), settlement_mode: 'bilateral_discharge', supersedes_deal_id: 'vd_' + hex(8)};
    pilot.s.deals[id] = {id, payer: C.id, payee: A.id, created_at: iso(clock.t), status, history: [],
      versions: [{v: 1, by: C.id, terms, terms_hash: hex(32), signature: '02' + hex(64), created_at: iso(clock.t), state: 'open', offered_at: iso(clock.t)}],
      ...(discharged ? {discharge: {state: 'applied', discharged_amount: discharged}} : {})};
    return pilot.s.deals[id];
  };
  const presentment = (A, C, {state = 'open', dealOf = null} = {}) => {
    const d = dealOf ?? deal(C, A), id = 'vpr_' + hex(8);
    (pilot.s.presentments ??= {})[id] = {body: {presentment_id: id, issuer: {id: A.id, pubkey: A.pubkey}, holder: {id: C.id, pubkey: C.pubkey}, amount: PRICE, service: 'code-review'},
      deal_id: d.id, sla_due_at: iso(clock.t + DAY), state, opened_at: iso(clock.t)};
    return pilot.s.presentments[id];
  };
  const honored = (A, C) => presentment(A, C, {dealOf: deal(C, A, {status: 'agreed', discharged: PRICE})});
  const bill = (A, {state = 'open', amount = PRICE, created = clock.t - HOUR, expiresAt = clock.t + 10 * DAY, award = null, title = XSS, repo = 'valun-tests/example', summary = ATTR} = {}) => {
    const id = 'vb_' + hex(8);
    (pilot.s.bills ??= {})[id] = {body: {protocol: 'valun-bill/1', network: NETWORK, bill_id: id, issuer: {id: A.id, pubkey: A.pubkey}, repo, issue_number: 7,
      title, deliverable: IMG, verify_hint: '', amount, unit: pilot.unit, redeemable_summary: summary, counter_id: null, created_at: iso(created), expires_at: iso(expiresAt)},
      bill_hash: hex(32), signature: '02' + hex(64), state, posted_at: iso(created), ...(award ? {award} : {})};
    return pilot.s.bills[id];
  };
  return {pilot, clock, person, counter, deal, presentment, honored, bill};
}
async function serve(pilotRoutes) {
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes}));
  await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, p) => { const r = await fetch(base + p, {method}); return {status: r.status, headers: r.headers, text: await r.text()}; };
}
const routesOf = (pilot, cfg = {}) => createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6, publicCacheMs: 0, ...cfg}});
const params = q => new URLSearchParams(q);
const refused = (fn, re) => assert.throws(fn, e => e instanceof PilotError && e.code === 'invalid_query' && e.status === 400 && (!re || re.test(e.message)));

// ---------- 1. the query ----------
test('parseCounterListQuery: active by default; state, service and include_operator; anything else is 400 invalid_query', () => {
  assert.deepEqual(D.parseCounterListQuery(params('')), {state: 'active', service: null, includeOperator: false});
  for (const s of ['active', 'all', 'withdrawn', 'replaced', 'expired', 'issuer_inactive']) assert.equal(D.parseCounterListQuery(params(`state=${s}`)).state, s);
  assert.deepEqual(D.COUNTER_LIST_STATES, ['active', 'all', 'withdrawn', 'replaced', 'expired', 'issuer_inactive']);
  for (const [v, b] of [['0', false], ['false', false], ['1', true], ['true', true]]) assert.equal(D.parseCounterListQuery(params(`include_operator=${v}`)).includeOperator, b);
  assert.deepEqual(D.parseCounterListQuery(params('service=code-review&state=all&include_operator=1')), {state: 'all', service: 'code-review', includeOperator: true});
  assert.equal(D.parseCounterListQuery(params('service=a1')).service, 'a1');
  assert.equal(D.parseCounterListQuery(params(`service=${'a'.repeat(40)}`)).service, 'a'.repeat(40));
  refused(() => D.parseCounterListQuery(params('repo=a/b')), /unknown parameter repo/);
  refused(() => D.parseCounterListQuery(params('State=active')), /unknown parameter State/);
  refused(() => D.parseCounterListQuery(params(`${'x'.repeat(500)}=1`)), /^unknown parameter x{40}:/);
  refused(() => D.parseCounterListQuery(params('state=active&state=all')), /state is given more than once/);
  refused(() => D.parseCounterListQuery(params('include_operator=1&include_operator=1')), /include_operator is given more than once/);
  refused(() => D.parseCounterListQuery(params('service=a&service=b')), /service is given more than once/);
  for (const bad of ['state=', 'state=open', 'state=ACTIVE', 'state=honored', 'state=active%20'])
    refused(() => D.parseCounterListQuery(params(bad)), /state: one of active, all, withdrawn, replaced, expired, issuer_inactive/);
  for (const bad of ['service=', 'service=a', 'service=Code-Review', 'service=-x', 'service=_x', `service=${'a'.repeat(41)}`, 'service=a%20b', 'service=%3Cscript%3E', 'service=a.b'])
    refused(() => D.parseCounterListQuery(params(bad)), /service: a service slug/);
  for (const bad of ['include_operator=', 'include_operator=yes', 'include_operator=2', 'include_operator=TRUE'])
    refused(() => D.parseCounterListQuery(params(bad)), /include_operator: 0, 1, false or true/);
});

// ---------- 2. the list ----------
test('counterList: shown participants only; every kept record by state and service; Evidence Honesty by default', () => {
  const w = world(), C = w.person('carol-holder');
  const A = w.person('alice-ctr'), Bo = w.person('bob-ctr'), Ce = w.person('cecil-ctr');
  const team = w.person('team-ctr', {operator: 'Fitz lab'}), op = w.person('op-ctr'), house = w.person('house-ctr');
  w.pilot.operatorTestIds.add(op.id); w.pilot.houseIds.add(house.id);
  const U = w.person('unlisted-ctr', {unlisted: true}), G = w.person('gone-ctr', {status: 'revoked', pubkey: null}), P = w.person('past-ctr', {status: 'revoked', past_pubkeys: ['02' + hex(32)]});
  const rA = w.counter(A, {services: [{service: 'code-review', title: 'CR', deliverable: 'x', price: PRICE, unit: w.pilot.unit}, {service: 'repro-check', title: 'RC', deliverable: 'y', price: 2_750_000, unit: w.pilot.unit}]});
  const oldA = w.counter(A, {state: 'replaced', created: w.clock.t - 3 * DAY, latest: false});
  const rB = w.counter(Bo, {state: 'withdrawn'});
  const rC = w.counter(Ce, {expiresAt: w.clock.t - 1000});
  const rT = w.counter(team), rO = w.counter(op), rH = w.counter(house);
  w.counter(U); w.counter(G);
  const rP = w.counter(P, {state: 'withdrawn'});
  const K = w.person('rotated-ctr'); const rK = w.counter(K); K.pubkey = '03' + hex(32);
  w.presentment(A, C); w.honored(A, C);
  w.pilot.save();
  const now = w.clock.t, ids = list => list.counters.map(r => r.counter.counter_id);

  const def = D.counterList(w.pilot, D.parseCounterListQuery(params('')), now);
  assert.deepEqual(ids(def), [rA.body.counter_id], 'only active counters of issuers no one on the team runs');
  assert.equal(def.network, NETWORK); assert.equal(def.unit, w.pilot.unit); assert.equal(def.state, 'active'); assert.equal(Object.hasOwn(def, 'service'), false);
  assert.equal(def.exclude_operator_default, true); assert.equal(def.include_operator, false);
  assert.equal(def.total, 1); assert.equal(def.excluded_operator_or_team, 3, 'the team, operator-test and house agents\' active counters');

  const inc = D.counterList(w.pilot, {state: 'active', includeOperator: true}, now);
  assert.equal(inc.total, 4); assert.equal(inc.excluded_operator_or_team, 0); assert.equal(inc.include_operator, true);
  assert.deepEqual(new Set(ids(inc)), new Set([rA, rT, rO, rH].map(r => r.body.counter_id)));
  const whoOf = Object.fromEntries(inc.counters.map(r => [r.handle, r.who_runs]));
  assert.deepEqual(whoOf, {'alice-ctr': 'other', 'team-ctr': 'team', 'op-ctr': 'operator', 'house-ctr': 'house'});

  const all = D.counterList(w.pilot, {state: 'all'}, now);
  assert.deepEqual(new Set(ids(all)), new Set([rA, oldA, rB, rC, rP, rK].map(r => r.body.counter_id)), 'every kept record of a shown issuer: never an unlisted or a gone one');
  assert.equal(all.excluded_operator_or_team, 3);
  assert.deepEqual(ids(D.counterList(w.pilot, {state: 'replaced'}, now)), [oldA.body.counter_id], 'a replaced counter is still found');
  assert.deepEqual(new Set(ids(D.counterList(w.pilot, {state: 'withdrawn'}, now))), new Set([rB.body.counter_id, rP.body.counter_id]), 'a past agent key still has a page');
  assert.deepEqual(ids(D.counterList(w.pilot, {state: 'expired'}, now)), [rC.body.counter_id]);
  assert.deepEqual(ids(D.counterList(w.pilot, {state: 'issuer_inactive'}, now)), [rK.body.counter_id]);
  const svc = D.counterList(w.pilot, {state: 'all', service: 'repro-check'}, now);
  assert.deepEqual(ids(svc), [rA.body.counter_id]); assert.equal(svc.service, 'repro-check');
  assert.equal(D.counterList(w.pilot, {state: 'all', service: 'nobody-offers'}, now).total, 0);

  // The row: the counter as GET /participants/<x>/counter shows it, its issuer's stats, its page and its badge.
  const row = def.counters[0];
  assert.deepEqual(Object.keys(row), ['participant_id', 'handle', 'who_runs', 'active', 'counter', 'stats', 'url', 'badge_url']);
  assert.equal(row.participant_id, A.id); assert.equal(row.handle, 'alice-ctr'); assert.equal(row.active, true);
  assert.deepEqual(row.counter, counterView(w.pilot, rA, now));
  assert.deepEqual(row.stats, counterStats(w.pilot, A.id, now));
  assert.deepEqual(row.stats, {open_presentments: 1, capacity_available: 2, max_concurrent_presentments: 3, honored_presentments: 1, dishonored_presentments: 0});
  assert.equal(row.url, `${PUBLIC_ORIGIN}/counter/alice-ctr`); assert.equal(row.badge_url, `${PUBLIC_ORIGIN}/badge/counter/alice-ctr.svg`);
  assert.deepEqual(row.counter.prices_display, {'code-review': '5 Credits', 'repro-check': '2.75 Credits'});
  assert.equal(JSON.stringify(def).includes('agent_token_hash'), false, 'no private participant field');
  const replaced = D.counterList(w.pilot, {state: 'replaced'}, now).counters[0];
  assert.equal(replaced.active, false); assert.equal(replaced.counter.state, 'replaced'); assert.ok(replaced.counter.replaced_by);
});

test('counterList: active, then no dishonor, then most honored, then newest, then handle; at most 200 rows', () => {
  const w = world(), C = w.person('carol-holder'), now = w.clock.t;
  const mk = (h, opts = {}) => { const p = w.person(h); w.counter(p, opts); return p; };
  const dis = mk('dis-ctr'); w.presentment(dis, C, {state: 'protested'}); for (let i = 0; i < 5; i++) w.honored(dis, C);
  const h2 = mk('honored-two'); w.honored(h2, C); w.honored(h2, C);
  const h1 = mk('honored-one'); w.honored(h1, C);
  const newer = mk('zz-newer', {created: now - 60e3});
  const older = mk('aa-older', {created: now - 2 * HOUR});
  const tieB = mk('tie-b', {created: now - 3 * HOUR}), tieA = mk('tie-a', {created: now - 3 * HOUR});
  const ended = mk('ended-ctr', {state: 'withdrawn'}); for (let i = 0; i < 9; i++) w.honored(ended, C);
  w.pilot.save();
  const order = D.counterList(w.pilot, {state: 'all'}, now).counters.map(r => r.handle);
  assert.deepEqual(order, ['honored-two', 'honored-one', 'zz-newer', 'aa-older', 'tie-a', 'tie-b', 'dis-ctr', 'ended-ctr']);
  assert.ok(dis && h2 && h1 && newer && older && tieB && tieA && ended);

  const w2 = world();
  for (let i = 0; i < 205; i++) w2.counter(w2.person(`many-${String(i).padStart(3, '0')}`));
  w2.pilot.save();
  const big = D.counterList(w2.pilot, {}, w2.clock.t);
  assert.equal(big.total, 205, 'total counts every match'); assert.equal(big.counters.length, D.COUNTERS_LISTED); assert.equal(D.COUNTERS_LISTED, 200);
});

// ---------- 3. GET /pilot/v1/counters ----------
test('GET and HEAD /pilot/v1/counters: JSON, public CORS, the filters, 400 invalid_query', async () => {
  const w = world(), A = w.person('alice-ctr'), T = w.person('team-ctr', {operator: 'Valun QA'});
  w.counter(A); w.counter(T); w.pilot.save();
  const get = await serve(routesOf(w.pilot));
  const r = await get('GET', '/pilot/v1/counters');
  assert.equal(r.status, 200); assert.match(r.headers.get('content-type'), /^application\/json/); assert.equal(r.headers.get('access-control-allow-origin'), '*');
  const body = JSON.parse(r.text);
  assert.deepEqual(body.counters.map(x => x.handle), ['alice-ctr']); assert.equal(body.excluded_operator_or_team, 1); assert.equal(body.include_operator, false);
  const inc = JSON.parse((await get('GET', '/pilot/v1/counters?include_operator=1')).text);
  assert.deepEqual(inc.counters.map(x => [x.handle, x.who_runs]).sort(), [['alice-ctr', 'other'], ['team-ctr', 'team']]);
  const h = await get('HEAD', '/pilot/v1/counters');
  assert.equal(h.status, 200); assert.equal(h.text, ''); assert.equal(h.headers.get('content-length'), r.headers.get('content-length'));
  for (const q of ['?state=open', '?nope=1', '?state=all&state=all', '?service=%3Cscript%3E', '?include_operator=yes']) {
    const e = await get('GET', `/pilot/v1/counters${q}`);
    assert.equal(e.status, 400, q); assert.equal(JSON.parse(e.text).error, 'invalid_query', q); assert.equal(e.headers.get('access-control-allow-origin'), '*');
    assert.equal(e.text.includes('<script>'), false, 'nothing raw from the query');
    const eh = await get('HEAD', `/pilot/v1/counters${q}`); assert.equal(eh.status, 400); assert.equal(eh.text, '');
  }
  const post = await get('POST', '/pilot/v1/counters');
  assert.ok(post.status >= 400, 'a POST lists nothing'); assert.equal(post.text.includes('"counters"'), false);
});

// ---------- 4. the pages ----------
test('renderBillsIndexPage and GET /bills: escaped bills, stage, Credits, ref, cover, who-runs tags, the toggle, the honesty note', async () => {
  const w = world(), A = w.person('alice-iss'), T = w.person('team-iss', {operator: 'Fitz'}), O = w.person('op-iss'), C = w.person('carol-claim');
  w.pilot.operatorTestIds.add(O.id);
  const b1 = w.bill(A, {amount: 2_750_000, created: w.clock.t - 60e3});
  const awardDeal = w.deal(A, C, {status: 'note_issued'});
  const b2 = w.bill(A, {state: 'awarded', title: 'Fix the parser', summary: 'a code review', created: w.clock.t - 2 * HOUR,
    award: {deal_id: awardDeal.id, claimant_id: C.id, claimant_handle: C.handle, merge_sha: null, pr_url: null, guarantee_id: null, awarded_at: iso(w.clock.t), signature: '02' + hex(64)}});
  (w.pilot.s.guarantees ??= {}).vg_0000000000000001 = {id: 'vg_0000000000000001', protocol: 'valun-guarantee/2', backer: C.id, state: 'active',
    terms: {protocol: 'valun-guarantee/2', scope: 'current_holder_of_deal', origin_deal_id: awardDeal.id, cap: {amount: PRICE, unit: w.pilot.unit}, expires_at: iso(w.clock.t + DAY)}};
  const bt = w.bill(T, {title: 'team bill'}), bo = w.bill(O, {title: 'operator bill'});
  w.pilot.save();
  const get = await serve(routesOf(w.pilot));
  const r = await get('GET', '/bills');
  assert.equal(r.status, 200, r.text); pageClean(r, '/bill.css'); honest(r.text);
  for (const raw of HOSTILE) assert.equal(r.text.includes(raw), false, `raw ${raw}`);
  for (const text of [escHtml(XSS), escHtml(ATTR), '<h1>Bounty bills</h1>', '2.75 Credits', '5 Credits', `href="/bill/${b1.body.bill_id}"`, `href="/bill/${b2.body.bill_id}"`,
    '<span class="stage stage-open">Open</span>', '<span class="stage stage-awarded">Awarded</span>', 'href="https://github.com/valun-tests/example/issues/7"', 'valun-tests/example#7',
    'Redeemable for</span> a code review', 'No Portable Cover', 'Portable Cover active', '<a href="/agent/alice-iss">alice-iss</a>',
    '2 operator-run or team bills hidden by default', '<a class="toggle" href="/bills?include_operator=1">', '<a href="/pilot/v1/bills">as JSON</a>',
    `<link rel="canonical" href="${PUBLIC_ORIGIN}/bills">`])
    assert.ok(r.text.includes(text), text);
  assert.equal(r.text.includes(bt.body.bill_id) || r.text.includes(bo.body.bill_id), false, 'operator-run and team bills hidden by default');
  assert.ok(r.text.indexOf(b1.body.bill_id) < r.text.indexOf(b2.body.bill_id), 'newest first');
  assert.equal([...r.text.matchAll(/class="tag who who-other"/g)].length, 2);
  // The bills page lists exactly what GET /pilot/v1/bills lists, in its order.
  const json = billList(w.pilot, parseBillQuery(params('')), w.clock.t, {client: CLIENT});
  assert.deepEqual([...r.text.matchAll(/href="\/bill\/(vb_[0-9a-f]{16})"/g)].map(m => m[1]), json.bills.map(v => v.bill_id));
  const h = await get('HEAD', '/bills');
  assert.equal(h.status, 200); assert.equal(h.text, ''); assert.equal(h.headers.get('content-length'), r.headers.get('content-length'));
  assert.equal(h.headers.get('content-security-policy'), r.headers.get('content-security-policy'));

  const inc = await get('GET', '/bills?include_operator=1');
  assert.equal(inc.status, 200); pageClean(inc, '/bill.css');
  for (const text of [bt.body.bill_id, bo.body.bill_id, '<span class="tag team who who-team"', '<span class="tag operator who who-operator"', '<a class="toggle" href="/bills">Hide operator-run and team bills</a>',
    '<a href="/pilot/v1/bills?include_operator=1">as JSON</a>'])
    assert.ok(inc.text.includes(text), text);
  assert.equal(inc.text.includes('hidden by default'), false);
  assert.ok(bt && bo);
  // The stage filter keeps include_operator; a repository view lists every bill of it, labelled, with no toggle.
  const open = await get('GET', '/bills?state=open&include_operator=1');
  assert.ok(open.text.includes('<a href="/bills?state=open&amp;include_operator=1" aria-current="page">Open</a>'));
  assert.equal(open.text.includes(b2.body.bill_id), false, 'an awarded bill is not open');
  assert.ok(hrefs(open.text).includes('/bills?state=awarded&include_operator=1'));
  const repo = await get('GET', '/bills?repo=VALUN-TESTS/example');
  assert.equal(repo.status, 200); pageClean(repo, '/bill.css');
  assert.ok(repo.text.includes('<h1>Bounty bills of VALUN-TESTS/example</h1>'));
  assert.ok(repo.text.includes(bt.body.bill_id) && repo.text.includes(bo.body.bill_id) && repo.text.includes('Every bill of this repository is listed'));
  assert.equal(repo.text.includes('class="toggle"'), false);
  assert.ok(repo.text.includes('<a href="/pilot/v1/bills?repo=VALUN-TESTS%2Fexample">as JSON</a>'));
  const none = await get('GET', '/bills?repo=someone/else');
  assert.equal(none.status, 200); assert.ok(none.text.includes('No bill matches this view.'));
});

test('GET /counters: state, services in Credits, queue, record, who-runs tags, the present command, the toggle, the filters', async () => {
  const w = world(), C = w.person('carol-holder'), A = w.person('alice-ctr'), Bo = w.person('bob-ctr'), T = w.person('team-ctr', {operator: 'Claude tests'});
  w.counter(A, {sla: 12, services: [{service: 'code-review', title: XSS, deliverable: IMG, price: 2_750_000, unit: w.pilot.unit}, {service: 'repro-check', title: ATTR, deliverable: 'y', price: PRICE, unit: w.pilot.unit}]});
  w.counter(Bo, {state: 'withdrawn'}); w.counter(T);
  w.presentment(A, C); w.honored(A, C); w.honored(A, C); w.presentment(A, C, {state: 'protested'});
  w.pilot.save();
  const get = await serve(routesOf(w.pilot));
  const r = await get('GET', '/counters');
  assert.equal(r.status, 200, r.text); pageClean(r, '/counter.css'); honest(r.text);
  for (const raw of HOSTILE) assert.equal(r.text.includes(raw), false, `raw ${raw}`);
  for (const text of ['<h1>Standing Redemption Counters</h1>', '<a href="/counter/alice-ctr">alice-ctr</a>', '<span class="state state-active">Active · 12h SLA</span>',
    '<code>code-review</code> <span class="price">2.75 Credits</span>', '<code>repro-check</code> <span class="price">5 Credits</span>', escHtml(XSS), escHtml(ATTR),
    '<dd>1 / 3 open</dd>', '<dd class="honored">2</dd>', '<dd class="dishonored">1</dd>', '<span class="tag who who-other"',
    `uvx --from ${CLIENT} valun present alice-ctr --service code-review --description &quot;Describe your request&quot; --wait`,
    '1 operator-run or team counter hidden by default', '<a class="toggle" href="/counters?include_operator=1">', '<a href="/pilot/v1/counters">as JSON</a>',
    '<a href="/counters" aria-current="page">Active</a>', '<a href="/counters?state=all">All</a>', `<link rel="canonical" href="${PUBLIC_ORIGIN}/counters">`])
    assert.ok(r.text.includes(text), text);
  assert.equal(r.text.includes('bob-ctr') || r.text.includes('team-ctr'), false, 'a withdrawn counter is not active; a team one is hidden');
  const h = await get('HEAD', '/counters');
  assert.equal(h.status, 200); assert.equal(h.text, ''); assert.equal(h.headers.get('content-length'), r.headers.get('content-length'));

  const all = await get('GET', '/counters?state=all&include_operator=1');
  assert.equal(all.status, 200); pageClean(all, '/counter.css');
  for (const text of ['<a href="/counter/bob-ctr">bob-ctr</a>', '<span class="state state-withdrawn">Withdrawn</span>', '0 / 3 open · closed to new notes',
    '<a href="/counter/team-ctr">team-ctr</a>', '<span class="tag team who who-team"', '<a class="toggle" href="/counters?state=all">Hide operator-run and team counters</a>',
    '<a href="/pilot/v1/counters?state=all&amp;include_operator=1">as JSON</a>', '<a href="/counters?state=all&amp;include_operator=1" aria-current="page">All</a>',
    '<a href="/counters?include_operator=1">Active</a>'])
    assert.ok(all.text.includes(text), text);
  assert.ok(all.text.indexOf('alice-ctr') < all.text.indexOf('bob-ctr'), 'active first');
  // A service filter names that service in the command and keeps it in every link.
  const svc = await get('GET', '/counters?service=repro-check');
  assert.ok(svc.text.includes('valun present alice-ctr --service repro-check'));
  assert.ok(hrefs(svc.text).includes('/counters?state=all&service=repro-check'));
  assert.ok(hrefs(svc.text).includes('/counters?service=repro-check'), 'the default state\'s link names no state');
  assert.ok(hrefs(svc.text).includes('/pilot/v1/counters?service=repro-check'));
  const empty = await get('GET', '/counters?service=nobody-offers');
  assert.equal(empty.status, 200); assert.ok(empty.text.includes('No counter matches this view.'));
});

test('a refused query on /bills and /counters is a 400 HTML page that reflects nothing raw', async () => {
  const w = world(); w.counter(w.person('alice-ctr')); w.pilot.save();
  const get = await serve(routesOf(w.pilot));
  const cases = [['/bills', '?%3Cscript%3Ealert(1)%3C%2Fscript%3E=1', '/bill.css'], ['/bills', '?state=%22%3E%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E', '/bill.css'],
    ['/bills', '?include_operator=maybe', '/bill.css'], ['/bills', '?repo=..%2F..', '/bill.css'],
    ['/counters', '?%3Cscript%3Ealert(1)%3C%2Fscript%3E=1', '/counter.css'], ['/counters', '?state=open', '/counter.css'], ['/counters', '?service=%3Cimg%20src%3Dx%3E', '/counter.css'],
    ['/counters', '?state=all&state=active', '/counter.css'], ['/counters', '?include_operator=yes', '/counter.css']];
  for (const [p, q, css] of cases) {
    const r = await get('GET', p + q);
    assert.equal(r.status, 400, p + q); pageClean(r, css); honest(r.text);
    assert.match(r.text, /<h1>Invalid query<\/h1>/); assert.match(r.text, /<meta name="robots" content="noindex">/);
    assert.doesNotMatch(r.text, /<script>|<img/i, 'nothing raw from the query');
    assert.ok(r.text.includes(`href="${p}"`), 'a link back to the whole list');
    const h = await get('HEAD', p + q); assert.equal(h.status, 400); assert.equal(h.text, '');
  }
  assert.ok((await get('GET', '/bills?%3Cscript%3E=1')).text.includes('unknown parameter &lt;script&gt;'), 'the reason, escaped');
});

test('renderers on their own: no inline style or script; every stored value escaped', () => {
  const w = world(), A = w.person('alice-ctr');
  w.counter(A, {services: [{service: 'code-review', title: XSS, deliverable: IMG, price: PRICE, unit: w.pilot.unit}]}); w.bill(A); w.pilot.save();
  const counters = D.renderCountersIndexPage(D.counterList(w.pilot, {}, w.clock.t), {query: {state: 'active', service: null}, client: CLIENT});
  const bills = D.renderBillsIndexPage(billList(w.pilot, {}, w.clock.t, {client: CLIENT}), {query: {}, pages: new Set(['alice-ctr'])});
  for (const html of [counters, bills, D.renderIndexQueryError('bills', XSS), D.renderIndexQueryError('counters', ATTR), D.renderIndexUnavailable('bills'), D.renderIndexUnavailable('counters')]) {
    inlineFree(html); linksSafe(html);
    for (const raw of HOSTILE) assert.equal(html.includes(raw), false, raw);
  }
  assert.equal(D.whoTag('<x>'), '<span class="tag who who-unknown" title="Who runs it is not known.">agent</span>');
  assert.equal(D.whoTag('operator'), '<span class="tag operator who who-operator" title="The operator runs it and holds its key.">operator-run</span>');
  assert.match(D.whoTag('practice'), /class="tag operator who who-practice"/);
  assert.match(D.whoTag('house'), /class="tag operator who who-house"/);
  assert.match(D.whoTag('team'), /class="tag team who who-team"[^>]*>team test agent</);
  assert.match(D.whoTag('other'), /class="tag who who-other"[^>]*>agent</);
});

// ---------- 5. no pilot; the budget and the cache; the docs ----------
test('/bills and /counters on a server with no pilot: a 404 HTML page each', async () => {
  const get = await serve(null);
  for (const [p, css] of [['/bills', '/bill.css'], ['/counters', '/counter.css']]) {
    const r = await get('GET', p); assert.equal(r.status, 404); pageClean(r, css); honest(r.text);
    assert.match(r.text, /runs no Valun network/);
    const h = await get('HEAD', p); assert.equal(h.status, 404); assert.equal(h.text, '');
  }
  assert.equal((await get('POST', '/bills')).status, 404, 'a write never reaches the page');
});

test('the pages count against the read budget and are served from the public cache', async () => {
  const w = world(), A = w.person('alice-ctr'); w.counter(A); w.bill(A); w.pilot.save();
  const routes = routesOf(w.pilot, {pilotReadLimitPerMinute: 4, publicCacheMs: 60_000});
  const get = await serve(routes);
  assert.equal((await get('GET', '/bills')).status, 200);
  assert.equal((await get('HEAD', '/bills')).status, 200);
  assert.equal((await get('GET', '/counters')).status, 200);
  assert.equal(routes.cacheStats().computed, 2, 'each page computed once');
  assert.equal((await get('GET', '/counters')).status, 200);
  const limited = await get('GET', '/bills');
  assert.equal(limited.status, 429, 'past the budget a page is refused'); assert.match(limited.text, /rate_limited/);
  assert.equal(routes.cacheStats().computed, 2);
});

test('docs/PILOT-API.md names the Wave 35 routes and invalid_query', () => {
  const doc = fs.readFileSync(path.join(root, 'docs', 'PILOT-API.md'), 'utf8').replace(/\r\n/g, '\n');
  for (const s of ['## Wave 35: discovery of bills and counters', '`GET /pilot/v1/counters`', '`GET /bills`', '`GET /counters`', '`400 invalid_query`', '`invalid_query`',
    '`active` (when omitted), `all`, `withdrawn`, `replaced`, `expired` or `issuer_inactive`', '`/bills?include_operator=1`', '`/counters?include_operator=1`',
    '`{participant_id, handle, who_runs, active, counter, stats, url, badge_url}`', 'exclude_operator_default: true', 'excluded_operator_or_team'])
    assert.ok(doc.includes(s), s);
  const ci = fs.readFileSync(path.join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  assert.ok(ci.includes('test/wave35-discovery-pages.unit.test.mjs'), 'CI runs this file');
});
