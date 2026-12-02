// Wave 37: discovery cross-navigation between the bill, counter, index and network pages (lib/pilot/bills.mjs,
// lib/pilot/badges.mjs, lib/pilot/discovery.mjs, public/network.html):
//   1. a bill's page links /bills ("all bounty bills") in its provenance line, between "as JSON" and "Trust model";
//   2. a counter's page links /counters ("all counters") there, before "agent page";
//   3. /bills links /counters and /network, and /counters links /bills and /network, in their provenance lines;
//   4. /network points into /bills and /counters from its intro, leaving its navigation and footer as they were;
//   5. over real HTTP, every link above answers 200, and the pages stay under the strict page CSP (no inline script or
//      style).
//   6. a bill's page links its issuer's counter page (/counter/<issuer>) when this server shows it (cold-start audit P2-1);
//   7. a bill whose counter was replaced while the issuer runs a newer active one names that one and links it, and a
//      bound note still says its issued-note terms are retained (P2-2).
// State is written as the actions leave it, as test/wave36-embeds-and-agent-counter.unit.test.mjs does.
// Run: node --test test/wave37-discovery-nav.unit.test.mjs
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
process.env.VALUN_PUBLIC_ORIGIN = 'https://valun.tech';
const {Pilot, PilotStore, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK} = await import('../lib/pilot/core.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {CLIENT} = await import('../lib/a2a.mjs');
const {renderBillPage, billView} = await import('../lib/pilot/bills.mjs');
const {counterRead} = await import('../lib/pilot/presentment.mjs');
const {renderCounterPage} = await import('../lib/pilot/badges.mjs');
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

const tagsOf = s => (s.match(/<[^>]*>/g) ?? []).map(t => t.replace(/="[^"]*"/g, '=""')).join('\n');
const INLINE = /<script\b|<style\b|\sstyle\s*=|\son[a-z]+\s*=/i;
const inlineFree = s => { assert.doesNotMatch(tagsOf(s), INLINE, 'no inline script, style or event handler'); assert.doesNotMatch(s, /=\s*"\s*javascript:/i); };
// The [text, href] of each link in the page's provenance line, in order.
const provenance = html => {
  const m = html.match(/<p class="provenance">(.*?)<\/p>/s);
  assert.ok(m, 'a provenance line');
  return [...m[1].matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map(x => [x[2], x[1]]);
};

function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave37-')); dirs.push(dir);
  const clock = {t: T0};
  const basis = {nft: '0'.repeat(64), denomination: PILOT_DENOMINATION, note: async () => null, allNotes: async () => [], capabilities: async () => CAPS, verify: async () => true};
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => clock.t, circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const person = handle => {
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test operator', about: '', services: '', pubkey: '02' + hex(32), status: 'active', created_at: iso(clock.t - DAY),
      owner_token_hash: sha(hex(16)), agent_token_hash: sha(hex(16)), enrollment: null, mandate: {...DEFAULT_MANDATE}, mandate_version: 1, past_pubkeys: [],
      last_seen_agent: iso(clock.t - HOUR), last_seen_owner: null};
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
  const bill = A => {
    const id = 'vb_' + hex(8);
    (pilot.s.bills ??= {})[id] = {body: {protocol: 'valun-bill/1', network: NETWORK, bill_id: id, issuer: {id: A.id, pubkey: A.pubkey}, repo: 'valun-tests/example', issue_number: 7,
      title: 'Fix the parser', deliverable: 'a patch', verify_hint: 'run the tests', amount: PRICE, unit: pilot.unit, redeemable_summary: 'a review', counter_id: null,
      created_at: iso(clock.t - HOUR), expires_at: iso(clock.t + 10 * DAY)}, bill_hash: hex(32), signature: '02' + hex(64), state: 'open', posted_at: iso(clock.t - HOUR)};
    return pilot.s.bills[id];
  };
  return {pilot, clock, person, counter, bill};
}
async function serve(pilot) {
  const pilotRoutes = createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6, publicCacheMs: 0}});
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes}));
  await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async p => { const r = await fetch(base + p); return {status: r.status, headers: r.headers, text: await r.text()}; };
}

test('renderBillPage: the provenance line links all bounty bills, between "as JSON" and "Trust model"', () => {
  const w = world(), A = w.person('alice-bill'), b = w.bill(A); w.pilot.save();
  const html = renderBillPage(billView(w.pilot, b, w.clock.t, {client: CLIENT}), {client: CLIENT});
  inlineFree(html);
  assert.deepEqual(provenance(html), [['as JSON', `/pilot/v1/bills/${b.body.bill_id}`], ['all bounty bills', '/bills'], ['Trust model', '/trust']]);
});

test('renderCounterPage: the provenance line links all counters, before "agent page"', () => {
  const w = world(), A = w.person('alice-ctr'); w.counter(A); w.pilot.save();
  const html = renderCounterPage(counterRead(w.pilot, A.id, w.clock.t), {client: CLIENT});
  inlineFree(html);
  assert.deepEqual(provenance(html), [['as JSON', '/pilot/v1/participants/alice-ctr/counter'], ['all counters', '/counters'], ['agent page', '/agent/alice-ctr'], ['Trust model', '/trust']]);
});

test('the index pages: /bills links /counters and /network; /counters links /bills and /network (also when empty)', () => {
  const empty = {total: 0, include_operator: false, excluded_operator_or_team: 0};
  const bills = D.renderBillsIndexPage({...empty, bills: []}), counters = D.renderCountersIndexPage({...empty, counters: []});
  inlineFree(bills); inlineFree(counters);
  assert.deepEqual(provenance(bills), [['as JSON', '/pilot/v1/bills'], ['Redemption Counters', '/counters'], ['Live network', '/network'], ['Trust model', '/trust']]);
  assert.deepEqual(provenance(counters), [['as JSON', '/pilot/v1/counters'], ['Bounty bills', '/bills'], ['Live network', '/network'], ['Trust model', '/trust']]);
});

test('/network points into /bills and /counters from its intro; its navigation and footer are unchanged', () => {
  const html = fs.readFileSync(path.join(root, 'public', 'network.html'), 'utf8');
  for (const m of html.matchAll(/<script\b[^>]*>([^]*?)<\/script>/g)) { assert.match(m[0], /\ssrc="\/network\.js"/); assert.equal(m[1].trim(), '', 'no inline script'); }
  inlineFree(html.replace(/<script\b[^>]*>\s*<\/script>/g, ''));
  const intro = html.slice(html.indexOf('<section class="intro"'), html.indexOf('</section>', html.indexOf('<section class="intro"')));
  const discover = intro.match(/<p class="small discover">(.*?)<\/p>/s);
  assert.ok(discover, 'a discovery pointer in the intro');
  assert.deepEqual([...discover[1].matchAll(/<a href="([^"]*)">([^<]*)<\/a>/g)].map(x => [x[2], x[1]]), [['Bounty bills', '/bills'], ['Redemption counters', '/counters']]);
  assert.equal((html.match(/href="\/bills"/g) ?? []).length, 1, 'one link to /bills');
  assert.equal((html.match(/href="\/counters"/g) ?? []).length, 1, 'one link to /counters');
  const nav = html.match(/<nav aria-label="Main">.*?<\/nav>/s)[0], foot = html.match(/<footer class="foot">.*?<\/footer>/s)[0];
  assert.doesNotMatch(nav + foot, /\/bills|\/counters/, 'the shared navigation and footer stay the shared ones');
  assert.match(fs.readFileSync(path.join(root, 'public', 'network.css'), 'utf8'), /\.intro \.discover \{/, 'its spacing is in network.css, not inline');
});

test('over HTTP: every page in the loop answers under the strict CSP, and every cross-link answers 200', async () => {
  const w = world(), A = w.person('alice-ctr'); w.counter(A); const b = w.bill(A); w.pilot.save();
  const get = await serve(w.pilot);
  const pages = {bill: `/bill/${b.body.bill_id}`, counter: '/counter/alice-ctr', bills: '/bills', counters: '/counters', network: '/network'};
  const links = {bill: ['/bills'], counter: ['/counters'], bills: ['/counters', '/network'], counters: ['/bills', '/network'], network: ['/bills', '/counters']};
  for (const [name, route] of Object.entries(pages)) {
    const r = await get(route);
    assert.equal(r.status, 200, `${route}: ${r.text.slice(0, 200)}`);
    assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8', route);
    const csp = r.headers.get('content-security-policy');
    assert.match(csp, /script-src 'self'/, route); assert.match(csp, /style-src 'self'/, route); assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/, route);
    if (name !== 'network') inlineFree(r.text);
    for (const href of links[name]) {
      assert.ok(r.text.includes(`<a href="${href}">`), `${route} links ${href}`);
      assert.equal((await get(href)).status, 200, `${route} -> ${href}`);
    }
  }
  // The live index pages list the seeded bill and counter, so the loop is walkable both ways.
  assert.ok((await get('/bills')).text.includes(`href="${pages.bill}"`), '/bills lists the bill');
  assert.ok((await get('/counters')).text.includes(`href="${pages.counter}"`), '/counters lists the counter');
});

// Cold-start audit P2-1 and P2-2: a bill's page links its issuer's counter page, and a note bound to a replaced counter
// says so and points at the issuer's current, active one.
const counterLinks = html => [...html.matchAll(/<a href="(\/counter\/[^"]*)">([^<]*)<\/a>/g)].map(x => [x[2], x[1]]);
const replace = (w, A, old) => { old.state = 'replaced'; return w.counter(A); };
const awardBound = (w, A, b, snapRec) => {
  const deal = 'd_' + hex(8), C = w.person('carol-holder');
  b.state = 'awarded';
  b.award = {deal_id: deal, claimant_id: C.id, claimant_handle: C.handle, merge_sha: 'ab'.repeat(20), pr_url: null, guarantee_id: null, awarded_at: iso(w.clock.t), signature: '02' + hex(64)};
  const r = snapRec.body;
  (w.pilot.s.origin_lots ??= {})[deal] = {counter_snapshot: {counter_id: r.counter_id, counter_hash: snapRec.counter_hash, services: r.services.map(x => ({...x})),
    response_sla_hours: r.response_sla_hours, max_concurrent_presentments: r.max_concurrent_presentments}};
};

test('renderBillPage (P2-1): the issuer\'s counter is linked to /counter/<issuer>, only when that page is shown', () => {
  const w = world(), A = w.person('alice-ctr'); w.counter(A); const b = w.bill(A); w.pilot.save();
  const v = billView(w.pilot, b, w.clock.t, {client: CLIENT});
  const html = renderBillPage(v, {pages: new Set(['alice-ctr']), client: CLIENT});
  inlineFree(html);
  assert.deepEqual(counterLinks(html), [["alice-ctr's counter", '/counter/alice-ctr'], ['Standing Redemption Counter', '/counter/alice-ctr']]);
  assert.equal(v.counter.current_counter_id, undefined, 'an active counter is the current one');
  assert.doesNotMatch(html, /replaced by/);
  assert.deepEqual(counterLinks(renderBillPage(v, {pages: new Set(), client: CLIENT})), [], 'no link to a page this server does not show');
  // No counter published: nothing to link.
  const w2 = world(), B = w2.person('bob-none'), b2 = w2.bill(B); w2.pilot.save();
  assert.deepEqual(counterLinks(renderBillPage(billView(w2.pilot, b2, w2.clock.t, {client: CLIENT}), {pages: new Set(['bob-none']), client: CLIENT})), []);
});

test('renderBillPage (P2-2): a note bound to a replaced counter keeps its terms and links the issuer\'s current, active one', () => {
  const w = world(), A = w.person('alice-ctr'), old = w.counter(A), b = w.bill(A);
  awardBound(w, A, b, old);
  const cur = replace(w, A, old); w.pilot.save();
  const v = billView(w.pilot, b, w.clock.t, {client: CLIENT});
  assert.equal(v.counter.counter_id, old.body.counter_id, 'the bill still names the counter the note was bound to');
  assert.equal(v.counter.state, 'replaced');
  assert.equal(v.counter.current_counter_id, cur.body.counter_id);
  const html = renderBillPage(v, {pages: new Set(['alice-ctr', 'carol-holder']), client: CLIENT});
  inlineFree(html);
  const badge = html.match(/<li class="badge counter">(.*?)<\/li>/s)[1];
  for (const text of ['issued-note terms retained', 'closed to new notes', `replaced by <code>${cur.body.counter_id}</code> (active)`, '<a href="/counter/alice-ctr">open the current counter</a>'])
    assert.ok(badge.includes(text), text);
  // Without a newer active counter (the replacement withdrawn), there is no "replaced by" pointer.
  cur.state = 'withdrawn'; w.pilot.save();
  const v2 = billView(w.pilot, b, w.clock.t, {client: CLIENT});
  assert.equal(v2.counter.current_counter_id, undefined);
  assert.doesNotMatch(renderBillPage(v2, {pages: new Set(['alice-ctr']), client: CLIENT}), /replaced by/);
});

test('renderBillPage (P2-2): an open bill naming a replaced counter points at the current one, unlinked when its page is not shown', () => {
  const w = world(), A = w.person('alice-ctr'), old = w.counter(A), b = w.bill(A);
  b.body.counter_id = old.body.counter_id;
  const cur = replace(w, A, old); w.pilot.save();
  const v = billView(w.pilot, b, w.clock.t, {client: CLIENT});
  const html = renderBillPage(v, {pages: new Set(['alice-ctr']), client: CLIENT});
  const badge = html.match(/<li class="badge counter none">(.*?)<\/li>/s)[1];
  assert.ok(badge.includes(`not active (replaced) · 0 dishonors · replaced by <code>${cur.body.counter_id}</code> (active) · <a href="/counter/alice-ctr">open the current counter</a>`), badge);
  const bare = renderBillPage(v, {client: CLIENT});
  assert.ok(bare.includes(`replaced by <code>${cur.body.counter_id}</code> (active)</span>`));
  assert.deepEqual(counterLinks(bare), []);
});

test('over HTTP (P2-1): a bill\'s page links its issuer\'s counter, and that link answers 200', async () => {
  const w = world(), A = w.person('alice-ctr'); w.counter(A); const b = w.bill(A); w.pilot.save();
  const get = await serve(w.pilot);
  const r = await get(`/bill/${b.body.bill_id}`);
  assert.equal(r.status, 200);
  assert.ok(r.text.includes('<a href="/counter/alice-ctr">'), 'links the counter page');
  assert.equal((await get('/counter/alice-ctr')).status, 200);
});
