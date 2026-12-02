// Wave 36 (WIRE-SPEC-W36 section 1): badge embed snippets on a bill's and a counter's page, and the Standing Redemption
// Counter on the agent page (lib/pilot/bills.mjs, lib/pilot/badges.mjs, lib/pilot/agents.mjs, lib/pilot/http.mjs):
//   1. renderBillPage and renderCounterPage: an "Embed its badge" section with a live <img class="badge-preview"> of the
//      badge (a same-origin path, under the page CSP's img-src 'self') and the Markdown that embeds it, exact;
//   2. over real HTTP: the same sections, the strict page CSP, no inline script or style, and the preview's src answering
//      the badge itself;
//   3. agentCounterSummary and the agent page: a participant with a counter gets a "Standing Redemption Counter" section
//      linking /counter/<handle> (state, lowest price in Credits, honored and dishonored presentments); one without has
//      none; every value escaped; every section starts with its heading.
// State is written as the actions leave it, as test/wave34-pages-badges.unit.test.mjs does.
// Run: node --test test/wave36-embeds-and-agent-counter.unit.test.mjs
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
// The testnet as valun.tech serves it (its Fly app sets this): the snippets name the public origin.
process.env.VALUN_PUBLIC_ORIGIN = 'https://valun.tech';
const {Pilot, PilotStore, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK} = await import('../lib/pilot/core.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {CLIENT} = await import('../lib/a2a.mjs');
const {PUBLIC_ORIGIN} = await import('../lib/pilot/units.mjs');
const {renderBillPage, billView, billEmbedMarkdown, billBadgePath, BILL_LABEL} = await import('../lib/pilot/bills.mjs');
const {counterRead} = await import('../lib/pilot/presentment.mjs');
const {agentView, renderAgentPage} = await import('../lib/pilot/agents.mjs');
const B = await import('../lib/pilot/badges.mjs');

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

// The tags of a document, each attribute value blanked (an escaped value is data, not markup).
const tagsOf = s => (s.match(/<[^>]*>/g) ?? []).map(t => t.replace(/="[^"]*"/g, '=""')).join('\n');
const INLINE = /<script\b|<style\b|\sstyle\s*=|\son[a-z]+\s*=/i;
const inlineFree = s => { assert.doesNotMatch(tagsOf(s), INLINE, 'no inline script, style or event handler'); assert.doesNotMatch(s, /=\s*"\s*javascript:/i); };
const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
// The section of `html` labelled by heading id `h`.
const sectionOf = (html, h) => {
  const at = html.indexOf(`aria-labelledby="${h}"`);
  assert.ok(at >= 0, `a section labelled ${h}`);
  return html.slice(html.lastIndexOf('<section', at), html.indexOf('</section>', at) + '</section>'.length);
};
const headed = html => assert.equal((html.match(/<section\b/g) || []).length, (html.match(/<section[^>]*>\n<h2 id="[^"]+">/g) || []).length, 'every section starts with its heading');
const imgs = html => [...html.matchAll(/<img\b[^>]*>/g)].map(m => m[0]);

// ---------- a world ----------
function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave36-')); dirs.push(dir);
  const clock = {t: T0};
  const basis = {nft: '0'.repeat(64), denomination: PILOT_DENOMINATION, note: async () => null, allNotes: async () => [], capabilities: async () => CAPS, verify: async () => true};
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => clock.t, circulation: 'on', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const person = (handle, extra = {}) => {
    const p = {id: 'vp_' + hex(6), handle, display_name: handle, operator: 'test operator', about: '', services: '', pubkey: '02' + hex(32), status: 'active', created_at: iso(clock.t - DAY),
      owner_token_hash: sha(hex(16)), agent_token_hash: sha(hex(16)), enrollment: null, mandate: {...DEFAULT_MANDATE}, mandate_version: 1, past_pubkeys: [],
      last_seen_agent: iso(clock.t - HOUR), last_seen_owner: null, ...extra};
    pilot.s.participants[p.id] = p; return p;
  };
  const counter = (A, {state = 'active', services = null, sla = 24, max = 3, expiresAt = clock.t + 30 * DAY} = {}) => {
    const id = 'vctr_' + hex(8);
    const body = {protocol: 'valun-counter/1', network: NETWORK, counter_id: id, issuer: {id: A.id, pubkey: A.pubkey},
      services: services ?? [{service: 'code-review', title: 'Code review', deliverable: 'A review report with reproducible findings', price: PRICE, unit: pilot.unit}],
      accepts_own_notes_at_par: true, response_sla_hours: sla, max_concurrent_presentments: max, created_at: iso(clock.t - HOUR), expires_at: iso(expiresAt)};
    const rec = {body, counter_hash: hex(32), signature: '02' + hex(64), state, published_at: iso(clock.t - HOUR),
      ...(state === 'withdrawn' ? {withdrawn_at: iso(clock.t - 60e3)} : {})};
    (pilot.s.redemption_counters_by_id ??= {})[id] = rec; (pilot.s.redemption_counters ??= {})[A.id] = id;
    return rec;
  };
  const deal = (C, A, {status = 'open'} = {}) => {
    const id = 'vd_' + hex(8);
    const terms = {deal_id: id, version: 1, payer: {id: C.id, pubkey: C.pubkey}, payee: {id: A.id, pubkey: A.pubkey}, service: {title: 'job', description: 'synthetic', deliverable: 'text'},
      price: {amount: PRICE, unit: pilot.unit}, offer_expires_at: iso(clock.t + DAY), deliver_by: iso(clock.t + 2 * DAY), settlement_mode: 'bilateral_discharge', supersedes_deal_id: 'vd_' + hex(8)};
    pilot.s.deals[id] = {id, payer: C.id, payee: A.id, created_at: iso(clock.t), status, history: [],
      versions: [{v: 1, by: C.id, terms, terms_hash: hex(32), signature: '02' + hex(64), created_at: iso(clock.t), state: 'open', offered_at: iso(clock.t)}]};
    return pilot.s.deals[id];
  };
  const presentment = (A, C, {state = 'open'} = {}) => {
    const d = deal(C, A), id = 'vpr_' + hex(8);
    (pilot.s.presentments ??= {})[id] = {body: {presentment_id: id, issuer: {id: A.id, pubkey: A.pubkey}, holder: {id: C.id, pubkey: C.pubkey}, amount: PRICE, service: 'code-review'},
      deal_id: d.id, sla_due_at: iso(clock.t + DAY), state, opened_at: iso(clock.t)};
    return pilot.s.presentments[id];
  };
  const bill = (A, {state = 'open', amount = PRICE} = {}) => {
    const id = 'vb_' + hex(8);
    (pilot.s.bills ??= {})[id] = {body: {protocol: 'valun-bill/1', network: NETWORK, bill_id: id, issuer: {id: A.id, pubkey: A.pubkey}, repo: 'valun-tests/example', issue_number: 7,
      title: XSS, deliverable: IMG, verify_hint: ATTR, amount, unit: pilot.unit, redeemable_summary: 'a review', counter_id: null, created_at: iso(clock.t - HOUR), expires_at: iso(clock.t + 10 * DAY)},
      bill_hash: hex(32), signature: '02' + hex(64), state, posted_at: iso(clock.t - HOUR)};
    return pilot.s.bills[id];
  };
  return {pilot, clock, person, counter, presentment, bill};
}
async function serve(pilot) {
  const pilotRoutes = createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6, publicCacheMs: 0}});
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes}));
  await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async p => { const r = await fetch(base + p); return {status: r.status, headers: r.headers, text: await r.text()}; };
}
function pageClean(r, css) {
  assert.equal(r.status, 200, r.text);
  assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
  const csp = r.headers.get('content-security-policy');
  assert.match(csp, /img-src 'self' data:/); assert.match(csp, /script-src 'self'/); assert.match(csp, /style-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  inlineFree(r.text); headed(r.text);
  assert.deepEqual([...r.text.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]), ['/site.css', css]);
}

test('the embed snippets: exact Markdown on the public origin, testnet labels, same-origin badge paths', () => {
  assert.equal(PUBLIC_ORIGIN, 'https://valun.tech');
  assert.equal(BILL_LABEL, 'Valun Bounty (testnet)'); assert.equal(B.BILL_LABEL, BILL_LABEL, 'badges.mjs re-exports the one label');
  assert.equal(B.COUNTER_LABEL, 'Redemption Counter (testnet)');
  assert.equal(billBadgePath('vb_0123456789abcdef'), '/badge/bill/vb_0123456789abcdef.svg');
  assert.equal(billEmbedMarkdown('vb_0123456789abcdef'),
    '[![Valun Bounty (testnet)](https://valun.tech/badge/bill/vb_0123456789abcdef.svg)](https://valun.tech/bill/vb_0123456789abcdef)');
  assert.equal(B.counterBadgePath('alice-ctr'), '/badge/counter/alice-ctr.svg');
  assert.equal(B.counterEmbedMarkdown('alice-ctr'),
    '[![Redemption Counter (testnet)](https://valun.tech/badge/counter/alice-ctr.svg)](https://valun.tech/counter/alice-ctr)');
  // The badges keep their labels.
  assert.match(B.notFoundBadge('bill'), />Valun Bounty \(testnet\)</); assert.match(B.notFoundBadge('counter'), />Redemption Counter \(testnet\)</);
});

test('renderBillPage: an embed section with a live badge preview and the Markdown to copy; hostile bill text stays escaped', () => {
  const w = world(), A = w.person('alice-bill'), b = w.bill(A); w.pilot.save();
  const id = b.body.bill_id, html = renderBillPage(billView(w.pilot, b, w.clock.t, {client: CLIENT}), {client: CLIENT});
  inlineFree(html); headed(html);
  for (const raw of [XSS, IMG, ATTR]) assert.equal(html.includes(raw), false, `raw ${raw}`);
  const s = sectionOf(html, 'embed-h');
  assert.match(s, /^<section class="embed" aria-labelledby="embed-h">\n<h2 id="embed-h">Embed its badge<\/h2>/);
  assert.deepEqual(imgs(html), [`<img class="badge-preview" src="/badge/bill/${id}.svg" alt="Valun Bounty status badge" height="20">`], 'one image: the preview');
  assert.ok(s.includes(`<pre class="bill-cmd"><code>[![Valun Bounty (testnet)](https://valun.tech/badge/bill/${id}.svg)](https://valun.tech/bill/${id})</code></pre>`));
  // After the commands, before the honesty note.
  assert.ok(html.indexOf('id="verify-h"') < html.indexOf('id="embed-h"') && html.indexOf('id="embed-h"') < html.indexOf('class="honesty"'));
  // A withdrawn bill still has its badge (it reads Withdrawn).
  const gone = w.bill(A, {state: 'withdrawn'}); w.pilot.save();
  assert.ok(renderBillPage(billView(w.pilot, gone, w.clock.t, {client: CLIENT}), {client: CLIENT}).includes(`src="/badge/bill/${gone.body.bill_id}.svg"`));
});

test('renderCounterPage: an embed section with a live badge preview and the Markdown to copy', () => {
  const w = world(), A = w.person('alice-ctr');
  w.counter(A, {services: [{service: 'code-review', title: XSS, deliverable: IMG, price: PRICE, unit: w.pilot.unit}]}); w.pilot.save();
  const html = B.renderCounterPage(counterRead(w.pilot, A.id, w.clock.t), {client: CLIENT});
  inlineFree(html); headed(html);
  for (const raw of [XSS, IMG]) assert.equal(html.includes(raw), false, `raw ${raw}`);
  const s = sectionOf(html, 'embed-h');
  assert.match(s, /^<section class="embed" aria-labelledby="embed-h">\n<h2 id="embed-h">Embed its badge<\/h2>/);
  assert.deepEqual(imgs(html), ['<img class="badge-preview" src="/badge/counter/alice-ctr.svg" alt="Redemption Counter status badge" height="20">']);
  assert.ok(s.includes('<pre class="counter-cmd"><code>[![Redemption Counter (testnet)](https://valun.tech/badge/counter/alice-ctr.svg)](https://valun.tech/counter/alice-ctr)</code></pre>'));
  assert.ok(html.indexOf('id="present-h"') < html.indexOf('id="embed-h"') && html.indexOf('id="embed-h"') < html.indexOf('id="verify-h"'));
});

test('over HTTP: /bill/<id> and /counter/<handle> carry the embed under the strict CSP; each preview src answers its badge', async () => {
  const w = world(), A = w.person('alice-ctr'), C = w.person('carol-holder');
  w.counter(A); w.presentment(A, C, {state: 'protested'});
  const b = w.bill(A); w.pilot.save();
  const get = await serve(w.pilot);
  const bill = await get(`/bill/${b.body.bill_id}`); pageClean(bill, '/bill.css');
  const ctr = await get('/counter/ALICE-CTR'); pageClean(ctr, '/counter.css');
  assert.ok(ctr.text.includes('/badge/counter/alice-ctr.svg'), 'the handle as the record has it, lowercase');
  for (const [page, kind, label] of [[bill, 'bill', 'Valun Bounty (testnet)'], [ctr, 'counter', 'Redemption Counter (testnet)']]) {
    const s = sectionOf(page.text, 'embed-h'), src = /<img class="badge-preview" src="([^"]+)"/.exec(s)?.[1];
    assert.match(src, new RegExp(`^/badge/${kind}/[a-z0-9_-]+\\.svg$`), 'a same-origin path');
    const badge = await get(src);
    assert.equal(badge.status, 200); assert.equal(badge.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
    assert.ok(badge.text.includes(`>${label}<`), label);
    const md = /<code>(\[!\[[^\]]+\]\([^)]+\)\]\([^)]+\))<\/code>/.exec(s)?.[1];
    assert.ok(md?.includes(`(https://valun.tech${src})`), 'the snippet embeds the same badge on the public origin');
  }
  assert.ok((await get('/badge/counter/alice-ctr.svg')).text.includes('24h SLA · 0 Honored · 1 Dishonor<'), 'the previewed badge reads the record');
  const css = await get('/bill.css'); assert.match(css.text, /\.badge-preview \{/);
  assert.match((await get('/counter.css')).text, /\.counter \.badge-preview \{/);
});

test('agentCounterSummary: null without a counter; state, lowest price in Credits, honored and dishonored', () => {
  const w = world(), A = w.person('alice-ctr'), N = w.person('no-counter'), C = w.person('carol-holder');
  w.counter(A, {sla: 48, services: [{service: 'code-review', title: 'Review', deliverable: 'a report', price: PRICE, unit: w.pilot.unit},
    {service: 'repro-check', title: 'Repro', deliverable: 'a repro', price: 2_750_000, unit: w.pilot.unit}]});
  w.presentment(A, C, {state: 'protested'}); w.pilot.save();
  assert.equal(B.agentCounterSummary(counterRead(w.pilot, N.id, w.clock.t)), null);
  assert.equal(B.agentCounterSummary(null), null);
  assert.deepEqual(B.agentCounterSummary(counterRead(w.pilot, A.id, w.clock.t)), {url: '/counter/alice-ctr', state: 'active', state_word: 'Active · 48h SLA', active: true,
    response_sla_hours: 48, services: 2, lowest_price_display: '2.75 Credits', from: true, honored_presentments: 0, dishonored_presentments: 1});
  const X = w.person('x-withdrawn'); w.counter(X, {state: 'withdrawn'}); w.pilot.save();
  const s = B.agentCounterSummary(counterRead(w.pilot, X.id, w.clock.t));
  assert.equal(s.state_word, 'Withdrawn'); assert.equal(s.active, false); assert.equal(s.from, false); assert.equal(s.lowest_price_display, '5 Credits');
});

test('renderAgentPage: the counter section, escaped, linked to /counter/<handle>; absent without a counter', () => {
  const pub = {id: 'vp_000000000001', handle: 'alice-ctr', display_name: '<b>x</b>', operator: 'op', about: '', services: 'reviews', kind: 'sandbox_agent', joined_at: '2026-11-01'};
  const summary = {url: '/counter/evil"', state: 'active', state_word: `Active · 24h SLA${XSS}`, active: true, response_sla_hours: 24, services: 1,
    lowest_price_display: `5 Credits${IMG}`, from: false, honored_presentments: 3, dishonored_presentments: 1};
  const html = renderAgentPage(agentView(pub, null, [], {now: T0, counter: summary}));
  inlineFree(html); headed(html);
  for (const raw of [XSS, IMG]) assert.equal(html.includes(raw), false, `raw ${raw}`);
  const s = sectionOf(html, 'counter-h');
  assert.match(s, /^<section class="counter-summary" aria-labelledby="counter-h">\n<h2 id="counter-h">Standing Redemption Counter<\/h2>/);
  assert.ok(s.includes('<a href="/counter/alice-ctr">Its counter</a>'), 'the link is built from the handle, not from the summary');
  for (const [dt, dd] of [['State', esc(`Active · 24h SLA${XSS}`)], ['Price', esc(`5 Credits${IMG}`)], ['Honored', '3 presentments'], ['Dishonored', '1 presentment']])
    assert.ok(s.includes(`<div><dt>${dt}</dt><dd>${dd}</dd></div>`), dt);
  assert.ok(s.includes('for 1 service.'));
  // A closed counter says so; differing prices read "From".
  const closed = renderAgentPage(agentView(pub, null, [], {now: T0, counter: {...summary, state: 'withdrawn', state_word: 'Withdrawn', active: false, from: true, services: 2, lowest_price_display: '2.75 Credits'}}));
  const cs = sectionOf(closed, 'counter-h');
  assert.ok(cs.includes('for 2 services (closed to new notes; notes issued while it was active keep its terms).'));
  assert.ok(cs.includes('<div><dt>State</dt><dd>Withdrawn</dd></div>') && cs.includes('<div><dt>Price</dt><dd>From 2.75 Credits</dd></div>'));
  // No counter: no section, no link.
  const none = renderAgentPage(agentView(pub, null, [], {now: T0}));
  assert.doesNotMatch(none, /counter-h|\/counter\//);
  // A handle that is not one (never on a page, but the view refuses to link it).
  assert.equal(agentView({...pub, handle: 'Bad/Handle'}, null, [], {now: T0, counter: summary}).counter, null);
});

test('over HTTP: /agent/<handle> links its counter when it published one, and only then', async () => {
  const w = world(), A = w.person('alice-ctr', {services: 'code review (5 Credits)'}), N = w.person('no-counter'), C = w.person('carol-holder');
  w.counter(A, {services: [{service: 'code-review', title: XSS, deliverable: IMG, price: PRICE, unit: w.pilot.unit}]});
  w.presentment(A, C, {state: 'protested'}); w.pilot.save();
  const get = await serve(w.pilot);
  const r = await get('/agent/alice-ctr'); pageClean(r, '/loop.css');
  for (const raw of [XSS, IMG]) assert.equal(r.text.includes(raw), false);
  const s = sectionOf(r.text, 'counter-h');
  assert.ok(s.includes('<a href="/counter/alice-ctr">Its counter</a>'));
  for (const [dt, dd] of [['State', 'Active · 24h SLA'], ['Price', '5 Credits'], ['Honored', '0 presentments'], ['Dishonored', '1 presentment']])
    assert.ok(s.includes(`<div><dt>${dt}</dt><dd>${dd}</dd></div>`), dt);
  assert.equal((await get('/counter/alice-ctr')).status, 200, 'the link answers');
  const n = await get(`/agent/${N.handle}`); pageClean(n, '/loop.css');
  assert.doesNotMatch(n.text, /counter-h|href="\/counter\//, 'no counter, no section');
});
