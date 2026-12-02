// Wave 34 (WIRE-SPEC-W34 section 1): a Standing Redemption Counter's public page and the SVG badges of a bill and a
// counter (lib/pilot/badges.mjs; routes in lib/http.mjs and lib/pilot/http.mjs):
//   1. svgText and renderBadge: XML-escaped, control/bidi/invisible characters stripped, <svg>/<rect>/<text> only;
//   2. renderCounterPage: Credits headline, state word, services, queue, record, the `valun present` command pinned to
//      CLIENT, the verifier's fields and the honesty note; hostile stored text escaped; no inline script or style;
//   3. GET and HEAD /counter/<handle> over real HTTP: 200 for a shown participant's counter (any case), 404 HTML for an
//      unknown, unlisted, never-an-agent or counter-less handle, the strict CSP, /site.css and /counter.css;
//   4. GET and HEAD /badge/bill/<id>.svg and /badge/counter/<handle>.svg: every stage and state, the 404 badges, the
//      badge headers on 200 and 404 alike, nothing from the path reflected;
//   5. the routes with no pilot (a desk-only server): the same 404 page and badges.
// State is written as the actions leave it (counters, bills, deals, presentments), as test/backer-view.test.mjs does.
// Run: node --test test/wave34-pages-badges.unit.test.mjs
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
const {Pilot, PilotStore, PILOT_DENOMINATION, DEFAULT_MANDATE, NETWORK} = await import('../lib/pilot/core.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {createHandler} = await import('../lib/http.mjs');
const {CLIENT} = await import('../lib/a2a.mjs');
const {HONESTY_NOTE} = await import('../lib/pilot/bills.mjs');
const {counterRead} = await import('../lib/pilot/presentment.mjs');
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
const XSS = '<script>alert(1)</script>', ATTR = '" onmouseover="alert(1)', IMG = '<img src=x onerror=alert(1)>', BIDI = 'evil\u202egnp.exe\u2066\u200b\u0007';

// ---------- what a badge may contain ----------
// Every tag of `svg`: only svg, rect and text, balanced; no attribute but the fixed ones; no style, event, link or entity
// other than the five XML escapes; one root.
const SVG_ATTRS = new Set(['xmlns', 'width', 'height', 'viewBox', 'role', 'aria-label', 'x', 'y', 'fill', 'font-family', 'font-size', 'text-anchor']);
function svgClean(svg) {
  assert.ok(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" '), 'one <svg> root in the SVG namespace');
  assert.doesNotMatch(svg, /<!|<\?|\]\]>/, 'no doctype, entity declaration, CDATA or processing instruction');
  inlineFree(svg);
  assert.doesNotMatch(tagsOf(svg), /href|<foreignObject|<image|<a[\s>]|<use\b/i, 'no link, foreign object, image or use');
  const stack = [];
  for (const m of svg.matchAll(/<(\/?)([A-Za-z][\w:-]*)((?:\s+[\w:-]+="[^"<>]*")*)\s*(\/?)>/g)) {
    const [, close, name, attrs, self] = m;
    assert.ok(['svg', 'rect', 'text'].includes(name), `element <${name}>`);
    for (const a of attrs.matchAll(/([\w:-]+)="/g)) assert.ok(SVG_ATTRS.has(a[1]), `attribute ${a[1]}`);
    if (close) assert.equal(stack.pop(), name, `</${name}> closes its element`);
    else if (!self) stack.push(name);
  }
  assert.deepEqual(stack, [], 'every element closed');
  const tagless = svg.replace(/<[^>]*>/g, '');
  assert.doesNotMatch(tagless, /[<>]/, 'no stray angle bracket in text');
  for (const e of tagless.matchAll(/&([^;\s]*);?/g)) assert.ok(['amp', 'lt', 'gt', 'quot', 'apos'].includes(e[1]), `entity &${e[1]}`);
  assert.doesNotMatch(svg, /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/, 'no control, bidi or invisible character');
}
const texts = svg => [...svg.matchAll(/<text\b[^>]*>([^<]*)<\/text>/g)].map(m => m[1]);
// No script or style element, and no style, event-handler or javascript: attribute in any tag (escaped text is text).
// The tags of a document, each attribute value blanked (an escaped value is data, not markup): what INLINE checks.
const tagsOf = s => (s.match(/<[^>]*>/g) ?? []).map(t => t.replace(/="[^"]*"/g, '=""')).join('\n');
// No script or style element, no style or event-handler attribute, and no javascript: URL.
const INLINE = /<script\b|<style\b|\sstyle\s*=|\son[a-z]+\s*=/i;
const inlineFree = (s, what = 'no inline script, style or event handler') => {
  assert.doesNotMatch(tagsOf(s), INLINE, what);
  assert.doesNotMatch(s, /=\s*"\s*javascript:/i, 'no javascript: URL');
};
const unescape = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

test('svgText and renderBadge: escaped, stripped, <svg>, <rect> and <text> only', () => {
  assert.equal(B.svgText(`a&b<c>d"e'f`), 'a&amp;b&lt;c&gt;d&quot;e&apos;f');
  assert.equal(B.svgText(BIDI), 'evilgnp.exe', 'controls, bidi overrides, isolates and zero-width characters are dropped');
  assert.equal(B.svgText('\ud800x\udc00'), 'x', 'lone surrogates are dropped');
  assert.equal(B.svgText('\ud83d\ude00'), '\ud83d\ude00', 'a paired surrogate stays');
  assert.equal([...B.svgText('x'.repeat(500))].length, 80, 'one line, at most 80 characters');
  for (const hostile of [XSS, ATTR, IMG, BIDI, ']]><!ENTITY x "y">', '<foreignObject><a href="javascript:1">x</a></foreignObject>', '&amp;&lt;']) {
    const svg = B.renderBadge(hostile, hostile, '"><script>');
    svgClean(svg);
    assert.equal(svg.includes(hostile), false, 'the raw text never appears');
    for (const t of texts(svg)) assert.equal(unescape(t), [...hostile.replace(/[\u0007\u200b\u202e\u2066]/g, '')].slice(0, 80).join(''), 'the text round-trips once unescaped');
    assert.match(svg, /<rect x="\d+" width="\d+" height="20" fill="#6b7280"\/>/, 'a color that is not #rrggbb falls back to grey');
  }
  const nf = B.notFoundBadge('bill'); svgClean(nf); assert.deepEqual(texts(nf), ['Valun Bounty (testnet)', 'Not Found']);
  const nc = B.notFoundBadge('counter'); svgClean(nc); assert.deepEqual(texts(nc), ['Redemption Counter (testnet)', 'None']);
  assert.deepEqual(B.BADGE_HEADERS, {'Content-Security-Policy': "default-src 'none'; style-src 'none'; sandbox", 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'public, max-age=30'});
  assert.equal(B.BADGE_TYPE, 'image/svg+xml; charset=utf-8');
});

// ---------- a world ----------
function world() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-wave34-')); dirs.push(dir);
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
      ...(state === 'withdrawn' ? {withdrawn_at: iso(clock.t - 60e3)} : {}), ...(state === 'replaced' ? {replaced_at: iso(clock.t - 60e3), replaced_by: 'vctr_' + hex(8)} : {})};
    (pilot.s.redemption_counters_by_id ??= {})[id] = rec; (pilot.s.redemption_counters ??= {})[A.id] = id;
    return rec;
  };
  // A deal of the presentment shape: the holder C pays the issuer A by bilateral discharge.
  const deal = (C, A, {status = 'open', discharged = 0, extra = {}} = {}) => {
    const id = 'vd_' + hex(8);
    const terms = {deal_id: id, version: 1, payer: {id: C.id, pubkey: C.pubkey}, payee: {id: A.id, pubkey: A.pubkey}, service: {title: 'job', description: 'synthetic', deliverable: 'text'},
      price: {amount: PRICE, unit: pilot.unit}, offer_expires_at: iso(clock.t + DAY), deliver_by: iso(clock.t + 2 * DAY), settlement_mode: 'bilateral_discharge', supersedes_deal_id: 'vd_' + hex(8)};
    pilot.s.deals[id] = {id, payer: C.id, payee: A.id, created_at: iso(clock.t), status, history: [],
      versions: [{v: 1, by: C.id, terms, terms_hash: hex(32), signature: '02' + hex(64), created_at: iso(clock.t), state: 'open', offered_at: iso(clock.t)}],
      ...(discharged ? {discharge: {state: 'applied', discharged_amount: discharged}} : {}), ...extra};
    return pilot.s.deals[id];
  };
  const presentment = (A, C, {state = 'open', dealOf = null} = {}) => {
    const d = dealOf ?? deal(C, A), id = 'vpr_' + hex(8);
    (pilot.s.presentments ??= {})[id] = {body: {presentment_id: id, issuer: {id: A.id, pubkey: A.pubkey}, holder: {id: C.id, pubkey: C.pubkey}, amount: PRICE, service: 'code-review'},
      deal_id: d.id, sla_due_at: iso(clock.t + DAY), state, opened_at: iso(clock.t)};
    return pilot.s.presentments[id];
  };
  const bill = (A, {state = 'open', amount = PRICE, expiresAt = clock.t + 10 * DAY, award = null} = {}) => {
    const id = 'vb_' + hex(8);
    (pilot.s.bills ??= {})[id] = {body: {protocol: 'valun-bill/1', network: NETWORK, bill_id: id, issuer: {id: A.id, pubkey: A.pubkey}, repo: 'valun-tests/example', issue_number: 7,
      title: XSS, deliverable: IMG, verify_hint: ATTR, amount, unit: pilot.unit, redeemable_summary: 'a review', counter_id: null, created_at: iso(clock.t - HOUR), expires_at: iso(expiresAt)},
      bill_hash: hex(32), signature: '02' + hex(64), state, posted_at: iso(clock.t - HOUR), ...(award ? {award} : {})};
    return pilot.s.bills[id];
  };
  return {pilot, clock, person, counter, deal, presentment, bill};
}
async function serve(pilotRoutes) {
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'), pilotRoutes}));
  await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (method, p) => { const r = await fetch(base + p, {method}); return {status: r.status, headers: r.headers, text: await r.text()}; };
}
const routesOf = pilot => createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6, publicCacheMs: 0}});
// The strict page CSP of lib/http.mjs, and a page with no inline script or style, styled by /site.css then /counter.css.
function pageClean(r) {
  assert.equal(r.headers.get('content-type'), 'text/html; charset=utf-8');
  const csp = r.headers.get('content-security-policy');
  assert.match(csp, /default-src 'self'/); assert.match(csp, /script-src 'self'/); assert.match(csp, /style-src 'self'/); assert.match(csp, /object-src 'none'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  inlineFree(r.text);
  assert.deepEqual([...r.text.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]), ['/site.css', '/counter.css']);
}
function badgeHeaders(r, status) {
  assert.equal(r.status, status);
  assert.equal(r.headers.get('content-type'), 'image/svg+xml; charset=utf-8');
  assert.equal(r.headers.get('content-security-policy'), "default-src 'none'; style-src 'none'; sandbox");
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('cache-control'), 'public, max-age=30');
}

test('renderCounterPage: Credits headline, state, services, queue, record, command, verifier fields; hostile text escaped', () => {
  const w = world(), A = w.person('alice-ctr'), C = w.person('carol-holder');
  const rec = w.counter(A, {services: [
    {service: 'code-review', title: XSS, deliverable: IMG, price: 2_750_000, unit: w.pilot.unit},
    {service: 'repro-check', title: ATTR, deliverable: 'a & b', price: PRICE, unit: w.pilot.unit}]});
  w.presentment(A, C); w.presentment(A, C, {state: 'protested'}); w.pilot.save();
  const r = counterRead(w.pilot, A.id, w.clock.t), html = B.renderCounterPage(r, {client: CLIENT});
  inlineFree(html);
  for (const raw of [XSS, IMG, ATTR]) assert.equal(html.includes(raw), false, `raw ${raw}`);
  for (const text of ['&lt;script&gt;alert(1)&lt;/script&gt;', '&lt;img src=x onerror=alert(1)&gt;', '&quot; onmouseover=&quot;alert(1)', 'a &amp; b',
    'alice-ctr&#39;s Standing Redemption Counter', 'Active · 24h SLA', 'From 2.75 Credits', '2.75 Credits', '5 Credits', '<code>code-review</code>', '<code>repro-check</code>',
    '1 / 3 open · 2 places available', '<dd class="honored">0</dd>', '<dd class="dishonored">1</dd>',
    `uvx --from ${CLIENT} valun present alice-ctr --service code-review --description &quot;Describe your request&quot; --wait`,
    rec.body.counter_id, rec.counter_hash, A.id, A.pubkey, rec.body.expires_at, B.counterPageUrl('alice-ctr'), '/pilot/v1/participants/alice-ctr/counter', '/agent/alice-ctr'])
    assert.ok(html.includes(text), text);
  assert.ok(html.includes(HONESTY_NOTE.replace(/'/g, '&#39;')) || html.includes(HONESTY_NOTE), 'the honesty note');
  // One price: no "From". Every non-active state names its word and says outstanding notes keep their terms.
  const one = w.person('bob-ctr'); w.counter(one); w.pilot.save();
  const html1 = B.renderCounterPage(counterRead(w.pilot, one.id, w.clock.t), {client: CLIENT});
  assert.match(html1, /<p class="amount">5 Credits<\/p>/); assert.ok(html1.includes('0 / 3 open · 3 places available'));
  for (const [state, word] of [['withdrawn', 'Withdrawn'], ['replaced', 'Replaced']]) {
    const X = w.person(`x-${state}`); w.counter(X, {state}); w.pilot.save();
    const h = B.renderCounterPage(counterRead(w.pilot, X.id, w.clock.t), {client: CLIENT});
    assert.ok(h.includes(`<span class="state state-${state}">${word}</span>`), word);
    assert.ok(h.includes('closed to new notes') && h.includes('Notes issued while it was active keep its terms.'), word);
  }
  const E = w.person('x-expired'); w.counter(E, {expiresAt: w.clock.t - 1000}); w.pilot.save();
  assert.ok(B.renderCounterPage(counterRead(w.pilot, E.id, w.clock.t)).includes('<span class="state state-expired">Expired</span>'));
  const K = w.person('x-rotated'); w.counter(K); K.pubkey = '03' + hex(32); w.pilot.save();
  assert.ok(B.renderCounterPage(counterRead(w.pilot, K.id, w.clock.t)).includes('Issuer inactive'));
  const nf = B.renderCounterNotFound();
  assert.match(nf, /<h1>Counter not found<\/h1>/); assert.match(nf, /<meta name="robots" content="noindex">/); inlineFree(nf);
});

test('GET and HEAD /counter/<handle>: 200 for a shown participant\'s counter, 404 for the rest, strict CSP', async () => {
  const w = world(), A = w.person('alice-ctr'), C = w.person('carol-holder');
  const U = w.person('unlisted-ctr', {unlisted: true}), N = w.person('no-counter'), G = w.person('gone-ctr', {status: 'revoked', pubkey: null}), P = w.person('past-ctr', {status: 'revoked', past_pubkeys: ['02' + hex(32)]});
  w.counter(A, {services: [{service: 'code-review', title: XSS, deliverable: IMG, price: PRICE, unit: w.pilot.unit}]}); w.counter(U); w.counter(G); w.counter(P, {state: 'withdrawn'});
  w.presentment(A, C); w.presentment(A, C, {state: 'protested'}); w.presentment(A, C, {dealOf: w.deal(C, A, {status: 'agreed', discharged: PRICE})});
  w.pilot.save();
  const get = await serve(routesOf(w.pilot));
  for (const p of ['/counter/alice-ctr', '/counter/ALICE-CTR']) {
    const r = await get('GET', p); assert.equal(r.status, 200, r.text); pageClean(r);
    for (const raw of [XSS, IMG]) assert.equal(r.text.includes(raw), false);
    for (const text of ['alice-ctr&#39;s Standing Redemption Counter', 'Active · 24h SLA', '5 Credits', '1 / 3 open · 2 places available',
      '<dd class="honored">1</dd>', '<dd class="dishonored">1</dd>', `uvx --from ${CLIENT} valun present alice-ctr --service code-review`])
      assert.ok(r.text.includes(text), text);
    const h = await get('HEAD', p);
    assert.equal(h.status, 200); assert.equal(h.text, ''); assert.equal(h.headers.get('content-length'), r.headers.get('content-length'));
    assert.equal(h.headers.get('content-security-policy'), r.headers.get('content-security-policy'));
  }
  // A past agent key still has a page (agentPageShown), and so its counter, here withdrawn.
  const past = await get('GET', '/counter/past-ctr'); assert.equal(past.status, 200); assert.ok(past.text.includes('Withdrawn'));
  for (const p of ['/counter/unlisted-ctr', '/counter/no-counter', '/counter/gone-ctr', '/counter/nobody-here', '/counter/%3Cscript%3Ealert(1)%3C%2Fscript%3E', '/counter/a', `/counter/${A.id}`]) {
    const r = await get('GET', p); assert.equal(r.status, 404, p); pageClean(r);
    assert.match(r.text, /Counter not found/); assert.doesNotMatch(r.text, /alert\(1\)|<script/i, 'nothing from the path is reflected');
    const h = await get('HEAD', p); assert.equal(h.status, 404); assert.equal(h.text, '');
  }
  assert.ok(N && U && G);
  const css = await get('GET', '/counter.css');
  assert.equal(css.status, 200); assert.equal(css.headers.get('content-type'), 'text/css; charset=utf-8');
  assert.doesNotMatch(css.text, /url\(|@import|expression\(/i, 'the stylesheet loads nothing');
  assert.equal(css.text, fs.readFileSync(path.join(root, 'public', 'counter.css'), 'utf8'));
  assert.equal((await get('POST', '/counter/alice-ctr')).status, 404, 'a write never reaches the page');
});

test('GET and HEAD /badge/bill/<id>.svg: every stage, the 404 badge, the badge headers', async () => {
  const w = world(), A = w.person('alice-ctr'), C = w.person('carol-holder'), D = w.person('dave-third');
  const open = w.bill(A), withdrawn = w.bill(A, {state: 'withdrawn'}), expired = w.bill(A, {expiresAt: w.clock.t - 1000}), small = w.bill(A, {amount: 900_000});
  const awardOf = () => { const d = w.deal(A, C, {status: 'note_issued'}); return {deal_id: d.id, claimant_id: C.id, claimant_handle: C.handle, merge_sha: null, pr_url: null, guarantee_id: null, awarded_at: iso(w.clock.t), signature: '02' + hex(64)}; };
  const awarded = w.bill(A, {state: 'awarded', award: awardOf()});
  const second = w.bill(A, {state: 'awarded', award: awardOf()}); (w.pilot.s.origin_lots ??= {})[second.award.deal_id] = {second_hand: true, slices: [{holder_id: D.id, units: PRICE}]};
  const redeemed = w.bill(A, {state: 'awarded', award: awardOf()}); w.pilot.s.deals[redeemed.award.deal_id].discharged_amount = PRICE;
  w.pilot.save();
  const get = await serve(routesOf(w.pilot));
  for (const [b, right] of [[open, '5 Credits · Open'], [withdrawn, '5 Credits · Withdrawn'], [expired, '5 Credits · Expired'], [small, '0.9 Credits · Open'],
    [awarded, '5 Credits · Awarded'], [second, '5 Credits · Second-Hand'], [redeemed, '5 Credits · Redeemed at Counter']]) {
    const r = await get('GET', `/badge/bill/${b.body.bill_id}.svg`); badgeHeaders(r, 200); svgClean(r.text);
    assert.deepEqual(texts(r.text), ['Valun Bounty (testnet)', right]);
    assert.equal(r.text.includes('alert'), false, 'the bill\'s own text never reaches its badge');
    const h = await get('HEAD', `/badge/bill/${b.body.bill_id}.svg`); badgeHeaders(h, 200); assert.equal(h.text, '');
    assert.equal(h.headers.get('content-length'), r.headers.get('content-length'));
  }
  for (const p of ['/badge/bill/vb_0000000000000000.svg', '/badge/bill/nope.svg', '/badge/bill/%3Cscript%3E.svg', '/badge/bill/vb_%22onload%3D1.svg']) {
    const r = await get('GET', p); badgeHeaders(r, 404); svgClean(r.text);
    assert.deepEqual(texts(r.text), ['Valun Bounty (testnet)', 'Not Found']); assert.doesNotMatch(r.text, /script|onload|nope/i);
    const h = await get('HEAD', p); badgeHeaders(h, 404); assert.equal(h.text, '');
  }
  assert.equal((await get('GET', `/badge/bill/${open.body.bill_id}`)).status, 404, 'the badge path ends in .svg');
});

test('GET and HEAD /badge/counter/<handle>.svg: SLA or state, honored and dishonored, the 404 badge', async () => {
  const w = world(), A = w.person('alice-ctr'), C = w.person('carol-holder'), X = w.person('x-withdrawn'), Y = w.person('y-clean'), U = w.person('unlisted-ctr', {unlisted: true});
  w.counter(A, {sla: 12}); w.counter(X, {state: 'withdrawn'}); w.counter(Y, {sla: 48}); w.counter(U); w.person('no-counter');
  w.presentment(A, C, {state: 'protested'});
  for (let i = 0; i < 3; i++) w.presentment(A, C, {dealOf: w.deal(C, A, {status: 'agreed', discharged: PRICE})});
  w.presentment(X, C, {state: 'protested'}); w.presentment(X, C, {state: 'protested'});
  w.pilot.save();
  const get = await serve(routesOf(w.pilot));
  for (const [h, right, color] of [['alice-ctr', '12h SLA · 3 Honored · 1 Dishonor', '#b7791f'], ['ALICE-CTR', '12h SLA · 3 Honored · 1 Dishonor', '#b7791f'],
    ['x-withdrawn', 'Withdrawn · 0 Honored · 2 Dishonors', '#6b7280'], ['y-clean', '48h SLA · 0 Honored · 0 Dishonors', '#2f8f5b']]) {
    const r = await get('GET', `/badge/counter/${h}.svg`); badgeHeaders(r, 200); svgClean(r.text);
    assert.deepEqual(texts(r.text), ['Redemption Counter (testnet)', right]);
    assert.ok(r.text.includes(`fill="${color}"`), `${h}: ${color}`);
    const hd = await get('HEAD', `/badge/counter/${h}.svg`); badgeHeaders(hd, 200); assert.equal(hd.text, '');
  }
  for (const p of ['/badge/counter/unlisted-ctr.svg', '/badge/counter/no-counter.svg', '/badge/counter/nobody-here.svg', '/badge/counter/%3Cscript%3E.svg', `/badge/counter/${A.id}.svg`]) {
    const r = await get('GET', p); badgeHeaders(r, 404); svgClean(r.text);
    assert.deepEqual(texts(r.text), ['Redemption Counter (testnet)', 'None']); assert.doesNotMatch(r.text, /script|nobody|unlisted/i);
  }
});

test('the new routes on a server with no pilot: the same 404 page and badges', async () => {
  const get = await serve(null);
  const page = await get('GET', '/counter/alice-ctr'); assert.equal(page.status, 404); pageClean(page); assert.match(page.text, /Counter not found/);
  const bill = await get('GET', '/badge/bill/vb_0000000000000000.svg'); badgeHeaders(bill, 404); svgClean(bill.text); assert.deepEqual(texts(bill.text), ['Valun Bounty (testnet)', 'Not Found']);
  const ctr = await get('HEAD', '/badge/counter/alice-ctr.svg'); badgeHeaders(ctr, 404); assert.equal(ctr.text, '');
});

test('docs/PILOT-API.md names the Wave 34 routes and the badge headers', () => {
  const doc = fs.readFileSync(path.join(root, 'docs', 'PILOT-API.md'), 'utf8').replace(/\r\n/g, '\n');
  for (const s of ['## Wave 34: counter pages and SVG badges', '`GET /counter/{handle}`', '`GET /badge/bill/{id}.svg`', '`GET /badge/counter/{handle}.svg`',
    "`Content-Security-Policy: default-src 'none'; style-src 'none'; sandbox`", '`Cache-Control: public, max-age=30`', '`X-Content-Type-Options: nosniff`'])
    assert.ok(doc.includes(s), s);
});

// ---------- red-team W34 M5 and L1 ----------
test('M5: on the testnet every badge says so in its label (a README shows no honesty note)', () => {
  assert.equal(B.BILL_LABEL, 'Valun Bounty (testnet)'); assert.equal(B.COUNTER_LABEL, 'Redemption Counter (testnet)');
  assert.deepEqual(texts(B.notFoundBadge('bill'))[0], 'Valun Bounty (testnet)');
  assert.deepEqual(texts(B.notFoundBadge('counter'))[0], 'Redemption Counter (testnet)');
  const doc = fs.readFileSync(path.join(root, 'docs', 'PILOT-API.md'), 'utf8').replace(/\r\n/g, '\n');
  for (const s of ['`Valun Bounty (testnet)`', '`Redemption Counter (testnet)`']) assert.ok(doc.includes(s), s);
});

test('L1: a cached badge is served before the per-address read budget is charged; computed badges and 404s still count', async () => {
  const w = world(), A = w.person('alice-ctr'); w.counter(A); const b = w.bill(A); w.pilot.save();
  const routes = createPilotRoutes({pilot: w.pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 3, publicCacheMs: 60_000}});
  const get = await serve(routes);
  // Two computed badges take 2 of the 3 reads; every later view of them (as GitHub's camo proxy fetches a README's
  // images, from a few addresses) is a cache hit that charges nothing.
  for (let i = 0; i < 12; i++) {
    const r1 = await get('GET', `/badge/bill/${b.body.bill_id}.svg`); badgeHeaders(r1, 200);
    const r2 = await get(i % 2 ? 'HEAD' : 'GET', `/badge/counter/${i % 3 ? 'alice-ctr' : 'ALICE-CTR'}.svg`); badgeHeaders(r2, 200);
  }
  assert.equal(routes.cacheStats().computed, 2, 'each badge computed once');
  badgeHeaders(await get('GET', '/badge/bill/vb_0000000000000000.svg'), 404);
  const limited = await get('GET', '/badge/counter/nobody-here.svg');
  assert.equal(limited.status, 429, 'past the budget an uncached read is refused'); assert.match(limited.text, /rate_limited/);
  badgeHeaders(await get('GET', `/badge/bill/${b.body.bill_id}.svg`), 200);
  badgeHeaders(await get('GET', '/badge/counter/alice-ctr.svg'), 200);
  // A change moves the generation: the next view recomputes, and is charged (the budget is spent: 429).
  w.pilot.save();
  assert.equal((await get('GET', `/badge/bill/${b.body.bill_id}.svg`)).status, 429);
});
