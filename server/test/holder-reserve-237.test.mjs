// Fix inbox #237: the deal page (public/pilot.html and pilot.js, /pilot#owner/deal/<id>) and the holder's note summary
// (labels.summary, Pilot.issuedSummary) on the Valun TESTNET network, fed with #238's tracker answers for holder D's claim
// on issuer A (test/fixtures/holder-reserve-238.json; FIXTURE: Basis's verified run-20261125-162157, recorded, not a live
// tracker), over the real routes of a real Pilot (test/holder-reserve-world.mjs), the page run on its own body
// (test/console-dom.mjs). A holder gets three answers, kept apart: what it is owed, what it could collect now through the
// issuer's shared reserve (at a block height, or unknown with the reason), and what is set aside for it alone (0).
//   - Three consecutive renders of D's deal show 16,000,000 nanoERG owed each time: 0 collectable at block 2277, then
//     unknown because the tracker could not reach its node (and no height, the last one included), then 0 at block 2278.
//   - A tracker that sends no confirmation.reserve (an older tracker, such as the testnet's v4.4.1), and a tracker that
//     cannot be read, show unknown too.
//   - The page's headline badges, its summary, its note card and the server's note summary say the same in every render,
//     and none says redeemable or gives the note's collectable_amount (16,000,000) as collectable.
process.env.PILOT_NETWORK = 'valun-testnet-1';
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {installPage, text} from './console-dom.mjs';
import {readBody} from './network-dom.mjs';

const {holderReserveWorld, FIXTURE, root} = await import('./holder-reserve-world.mjs');
const core = await import('../lib/pilot/core.mjs'), {reserveView} = core;

const worlds = [], nodeFetch = globalThis.fetch;
after(() => { for (const w of worlds) w.close(); globalThis.fetch = nodeFetch; });

// public/pilot.js on public/pilot.html's own body, its reads sent to `base` (as test/console-testnet.test.mjs openPage).
let instance = 0, previous = null;
async function openPage({base, token, hash}) {
  await previous?.quiet();
  const page = installPage({routes: () => undefined, token, hash, body: readBody(fs.readFileSync(path.join(root, 'public', 'pilot.html'), 'utf8'))});
  let reading = 0;
  page.quiet = async () => { for (let calm = 0; calm < 5; await new Promise(r => setTimeout(r, 10))) calm = reading ? 0 : calm + 1; };
  globalThis.fetch = async (u, o = {}) => {
    reading++;
    try { const r = await nodeFetch(new URL(u, base), o), body = await r.text(); return {ok: r.ok, status: r.status, text: async () => body}; } finally { reading--; }
  };
  const realInterval = globalThis.setInterval;
  globalThis.setInterval = () => ({unref() {}});
  try { await import(`${pathToFileURL(path.join(root, 'public', 'pilot.js')).href}?holder237=${++instance}`); } finally { globalThis.setInterval = realInterval; }
  previous = page;
  return page;
}
async function until(cond, what, ms = 8000) {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise(r => setTimeout(r, 10))) if (cond()) return;
  assert.fail(`timed out waiting for ${what}`);
}
const num = s => Number(String(s).replace(/,/g, ''));

// Each surface's answer: owed (a number, or undefined where the surface does not say it) and collect ('0@2277',
// 'unknown:node_unreachable', 'up to N@h'), so the four can be compared.
function chipAnswer(chips) {
  const c = chips.find(t => t.startsWith('collectable now:'));
  if (!c) return {collect: null};
  let m;
  if ((m = /^collectable now: 0 nanoERG \(block (\d+)\)$/.exec(c))) return {collect: `0@${m[1]}`};
  if (c === 'collectable now: unknown') return {collect: 'unknown'};
  if ((m = /^collectable now: up to ([\d,]+) nanoERG, if first$/.exec(c))) return {collect: `up to ${num(m[1])}`};
  return {collect: `unparsed: ${c}`};
}
function pageCollect(s, lead) {
  let m;
  if ((m = new RegExp(`${lead}(?:0 nanoERG \\(0 tERG\\)), checked at block height (\\d+)`).exec(s))) return `0@${m[1]}`;
  if ((m = new RegExp(`${lead}unknown(?:, because |: )[^\\[]*\\[([a-z_]+)\\]`).exec(s))) return `unknown:${m[1]}`;
  if ((m = new RegExp(`${lead}up to ([\\d,]+) nanoERG`).exec(s))) return `up to ${num(m[1])}`;
  return null;
}
function summaryAnswer(s) {   // the page's summary (the header's who-owes line)
  const owed = /still owes holder-d \(you\) ([\d,]+) nanoERG/.exec(s);
  return {owed: owed && num(owed[1]), collect: pageCollect(s, "Collectable now through issuer-a's shared reserve: ")};
}
function cardAnswer(s) {      // the note card's three rows
  const owed = /Owed to you([\d,]+) nanoERG \([\d.]+ tERG\): what issuer-a still owes you on this key pair/.exec(s);
  let collect = pageCollect(s, 'Collectable now');
  if (collect === null) { const m = /Collectable now0 nanoERG \(0 tERG\) through issuer-a's shared reserve, checked at block height (\d+)\./.exec(s); collect = m && `0@${m[1]}`; }
  return {owed: owed && num(owed[1]), collect, setAside: /Set aside for you alone0 nanoERG \(0 tERG\)\. A Basis reserve belongs to its issuer: nothing in it is set aside for any one holder\./.test(s)};
}
function labelsAnswer(s) {    // the server's note summary (labels.summary)
  const owed = /What issuer-a owes you on the pair's row \(from issuer-a to holder-d\) is now (\d+) nanoERG/.exec(s);
  let m, collect = null;
  if ((m = /What you could collect now through issuer-a's reserve: 0 nanoERG \(0 tERG\), checked at block height (\d+);/.exec(s))) collect = `0@${m[1]}`;
  else if ((m = /What you could collect now through issuer-a's reserve is unknown: [^(]*\(([a-z_]+)\)\./.exec(s))) collect = `unknown:${m[1]}`;
  else if (/this network's tracker does not report how much of it you could collect now/.test(s)) collect = 'unknown:not_reported';
  else if (/What you could collect now is unknown: the tracker could not be read just now\./.test(s)) collect = 'unknown:tracker_unreadable';
  return {owed: owed && Number(owed[1]), collect};
}

// What one render of the deal page and the server's summary say, for the deal's payee (holder-d).
async function render(w, page) {
  const $ = s => page.doc.querySelector(s);
  globalThis.location.hash = '#owner'; page.hashchange();
  await until(() => !$('#owner-console').hidden || !$('#owner-login').hidden, 'the owner console');
  globalThis.location.hash = `#owner/deal/${w.deal}`; page.hashchange();
  await until(() => $('#payment-card') && $('#deal-view .who-owes'), 'the deal view');
  await page.quiet();
  const chips = $('#deal-view .dtitle').querySelectorAll('.status').map(text);
  const {labels} = await w.view(w.holder);
  return {chips, summary: text($('#deal-view .who-owes')), card: text($('#payment-card')), view: text($('#deal-view')), labels: labels.summary, basis: labels.basis};
}

test("#238's fixture is Basis's verified screens: every number the three screens print is the tracker answer the page is fed", () => {
  assert.equal(FIXTURE.reads.length, 3);
  for (const r of FIXTURE.reads) {
    const s = r.screen.join('\n'), n = r.note, res = n.confirmation.reserve;
    assert.match(s, new RegExp(`Issuer: ${n.issuer_pubkey}\n  Recipient: ${n.recipient_pubkey}\n  Amount: ${n.amount_collected} nanoERG\n  Redeemed: ${n.amount_redeemed} nanoERG\n  Outstanding: 16000000 nanoERG\n  Created: ${n.timestamp}`), `read ${r.read}`);
    assert.match(s, /1\. Owed to you: the issuer still owes you 16,000,000 nanoERG\./);
    assert.equal(n.confirmation.owned_amount, 16_000_000);
    assert.match(s, /3\. Set aside for you alone: 0 nanoERG\. Nothing in this reserve is reserved for any one holder\./);
    assert.deepEqual([res.dedicated_amount, res.shared], [0, true]);
    if (r.read === 2) {
      assert.match(s, /2\. Collectable now: UNKNOWN\. The issuer's reserve could not be verified: the tracker could not reach its Ergo node \[node_unreachable\]\./);
      assert.ok(s.includes(`     Detail: ${res.unverified_detail}`));
      assert.deepEqual([res.available_amount, res.observed_height, res.verified, res.unverified_reason], [null, null, false, 'node_unreachable']);
    } else {
      const h = r.read === 1 ? 2277 : 2278;
      assert.match(s, new RegExp(`2\\. Collectable now: 0 nanoERG through the issuer's shared reserve, checked at block height ${h}\\. The reserve can pay nothing more\\.`));
      assert.match(s, new RegExp(`The reserve \\(box ${res.reserve_box_id}\\) holds 1,000,000 nanoERG; 1,000,000 nanoERG of it always stays in the box\\.`));
      assert.deepEqual([res.available_amount, res.observed_height, res.limited_by, res.reserve_value, res.remainder_kept, res.verified], [0, h, 'reserve', 1_000_000, 1_000_000, true]);
    }
  }
  assert.equal('reserve' in FIXTURE.older_tracker.note.confirmation, false, 'the older tracker sends no confirmation.reserve');
});

test('reserveView keeps the three answers apart and never says more than the tracker verified', () => {
  const r = FIXTURE.reads[0].note.confirmation;
  const v = reserveView(r, 16_000_000);
  assert.deepEqual([v.reported, v.verified, v.available_amount, v.observed_height, v.limited_by, v.dedicated_amount, v.shared], [true, true, 0, 2277, 'reserve', 0, true]);
  assert.equal('unverified_detail' in v, false, "the tracker's detail (its internal addresses) stays on the server");
  const unknown = reserve => reserveView({...r, reserve: {...r.reserve, ...reserve}}, 16_000_000);
  for (const [what, reserve, reason] of [
    ['the node unreachable', {available_amount: null, observed_height: null, verified: false, unverified_reason: 'node_unreachable'}, 'node_unreachable'],
    ['an amount the tracker did not verify', {available_amount: 5, verified: false, unverified_reason: null}, 'not_verified'],
    ['more than is owed', {available_amount: 16_000_001}, 'above_what_is_owed'],
    ['a verified amount with no height', {observed_height: null}, 'no_height'],
    ['not a whole number', {available_amount: 1.5}, 'not_verified'],
    ['a negative amount', {available_amount: -1}, 'not_verified'],
  ]) {
    const u = unknown(reserve);
    assert.deepEqual([u.available_amount, u.observed_height, u.verified, u.unverified_reason], [null, null, false, reason], what);
    assert.equal(u.reserve_box_id, null, `${what}: no box shown beside an unknown`);
  }
  // A 0 the note itself sets is known, with no height (Basis's #238 nit: nothing is owed, so the reserve was not checked).
  const claim = reserveView({...r, reserve: {...r.reserve, available_amount: 0, limited_by: 'claim', observed_height: null, verified: false}}, 0);
  assert.deepEqual([claim.available_amount, claim.observed_height, claim.unverified_reason], [0, null, null]);
  // An older tracker (no confirmation.reserve), a bare status string, and no confirmation: unknown, not reported.
  for (const c of [FIXTURE.older_tracker.note.confirmation, 'confirmed', null, {status: 'confirmed', reserve: null}]) {
    const o = reserveView(c, 16_000_000);
    assert.deepEqual([o.reported, o.available_amount, o.observed_height, o.unverified_reason, o.dedicated_amount], [false, null, null, 'not_reported', 0]);
  }
  // The summary's sentence for what limits a known answer, as the tracker's own client words it.
  const say = (reserve, extra = {}, owed = 16_000_000) => core.Pilot.prototype.collectSentence.call({}, {pair_now: {outstanding: owed,
    reserve: reserveView({...r, ...extra, reserve: {...r.reserve, ...reserve}}, owed)}}, {mine: false, payer: 'carl', payee: 'dana'});
  assert.equal(say({limited_by: 'no_reserve', reserve_box_id: null, reserve_value: null}),
    "What you could collect now through carl's reserve: 0 nanoERG (0 tERG), checked at block height 2277; the issuer has no reserve this tracker knows of.",
    'no reserve: no sentence about sharing one');
  assert.match(say({available_amount: 0, limited_by: 'claim', observed_height: 2277}, {collect_blocked_by: 'current_total_not_committed'}),
    /: 0 nanoERG \(0 tERG\), checked at block height 2277; the claim is not collectable on chain yet \(current_total_not_committed\): it becomes collectable after the next tracker box\. Every holder/);
  assert.match(say({available_amount: 9_000_000, limited_by: 'claim', observed_height: 2280}, {}, 9_000_000),
    /: up to 9000000 nanoERG \(0\.009 tERG\), checked at block height 2280, if your redemption confirms before any other holder's; that is all that is owed\./);
  // The note's own figures never stand in for it: collectable_amount and redeemable_amount are 16,000,000 here.
  assert.deepEqual([r.collectable_amount, r.redeemable, r.redeemable_amount], [16_000_000, true, 16_000_000]);
  assert.equal(reserveView({...r, reserve: undefined}, 16_000_000).available_amount, null);
});

test("D's deal page, rendered three times in a row on #238's answers: 16,000,000 owed each time; 0 collectable at block 2277, then unknown (no height), then 0 at block 2278; headline, summary, card and note summary agree", async () => {
  const w = await holderReserveWorld(); worlds.push(w);
  const page = await openPage({base: w.base, token: w.tokens['holder-d'], hash: '#owner'});
  const expected = {read1: '0@2277', read2: 'unknown:node_unreachable', read3: '0@2278'};
  const seen = [];
  for (const [name, collect] of Object.entries(expected)) {
    w.use(name);
    const r = await render(w, page);
    seen.push(r);
    const chip = chipAnswer(r.chips), sum = summaryAnswer(r.summary), card = cardAnswer(r.card), lab = labelsAnswer(r.labels);
    assert.ok(r.chips.includes('note issued (partly redeemed, the rest outstanding)'), `${name}: the status badge: ${r.chips}`);
    assert.deepEqual({chip: chip.collect, summary: sum, card, labels: lab}, {
      chip: collect.startsWith('unknown') ? 'unknown' : collect,
      summary: {owed: 16_000_000, collect}, card: {owed: 16_000_000, collect, setAside: true}, labels: {owed: 16_000_000, collect},
    }, `${name}: the headline badge, the summary, the note card and the note summary agree`);
    assert.match(r.summary, /^Note issued, partly redeemed: issuer-a still owes holder-d \(you\) 16,000,000 nanoERG \(0\.016 tERG\) of the 30,000,000 nanoERG \(0\.03 tERG\) under this deal; 14,000,000 nanoERG \(0\.014 tERG\) of it was redeemed on Ergo testnet\. The rest is outstanding: /);
    assert.match(r.card, /Tracker holds now30,000,000 nanoERG \(0\.03 tERG\) in total for this key pair, 14,000,000 nanoERG \(0\.014 tERG\) redeemed, 16,000,000 nanoERG \(0\.016 tERG\) outstanding/);
    // The "How to read this deal" card's tracker line (labels.basis) says what is left too, not the price as still owed.
    assert.match(r.basis, /; issuer-a still owes holder-d 16000000 nanoERG \(0\.016 tERG\) of this deal's 30000000 nanoERG \(0\.03 tERG\), 14000000 nanoERG \(0\.014 tERG\) of it redeemed on Ergo testnet$/, `${name}: labels.basis`);
    assert.ok(r.view.includes(r.basis), `${name}: the page shows labels.basis as the server gives it`);
    // Nothing overstated: no "redeemable", and the note's collectable_amount (16,000,000) is never given as collectable.
    for (const s of [r.view, r.labels, r.basis]) {
      assert.doesNotMatch(s, /redeemable/i, `${name}: nothing says redeemable`);
      assert.doesNotMatch(s, /owes holder-d(?: \(you\))? 30,?000,?000/, `${name}: nothing says the whole price is still owed`);
      assert.doesNotMatch(s, /collect[a-z ]*(?::| through[^.]*:)? (?:up to )?16,000,000|collect[a-z ]*(?::| through[^.]*:)? (?:up to )?16000000/i, `${name}: 16,000,000 is owed, not collectable`);
      assert.doesNotMatch(s, /whole reserve|reserved for you|backed for you/i);
    }
    assert.match(r.card, /Every holder of issuer-a's notes draws on this same reserve: a redemption of theirs that confirms first lowers this amount\./);
    assert.match(r.card, /tERG are test coins with no monetary value\.State/, `${name}: the settlement label ends with one full stop`);
  }
  // No stale height: the unknown render names no block height at all, and the last render only its own.
  for (const s of [seen[1].view, seen[1].labels]) assert.doesNotMatch(s, /block height|\(block|2277|2278/, 'the unknown render shows no height, not even the last one');
  assert.match(seen[1].card, /Collectable nowunknown: The tracker could not reach its Ergo node \[node_unreachable\]\. What issuer-a owes you \(above\) is unchanged; only what the reserve can pay now is unknown\./);
  assert.match(seen[1].summary, /Collectable now through issuer-a's shared reserve: unknown, because the tracker could not reach its Ergo node \[node_unreachable\]\.$/);
  for (const s of [seen[2].view, seen[2].labels]) assert.doesNotMatch(s, /2277/, 'the third render shows its own height only');
  assert.match(seen[0].card, /Collectable now0 nanoERG \(0 tERG\) through issuer-a's shared reserve, checked at block height 2277\. The reserve can pay nothing more\.The reserve \(box 577df6f1b16a2ca6ee8595aa4f739fc60f1096e5ee2a63f9d9949f19df773f33\) holds 1,000,000 nanoERG \(0\.001 tERG\); 1,000,000 nanoERG \(0\.001 tERG\) of it always stays in the box\./);
  assert.match(seen[0].summary, /Collectable now through issuer-a's shared reserve: 0 nanoERG \(0 tERG\), checked at block height 2277: the reserve can pay nothing more\.$/);
});

test('a tracker that sends no confirmation.reserve (an older tracker), and one that cannot be read, show what is collectable now as unknown, never 0 and never the claim', async () => {
  const w = await holderReserveWorld(); worlds.push(w);
  const page = await openPage({base: w.base, token: w.tokens['holder-d'], hash: '#owner'});
  w.use('older');
  let r = await render(w, page);
  assert.deepEqual({chip: chipAnswer(r.chips).collect, summary: summaryAnswer(r.summary), card: cardAnswer(r.card), labels: labelsAnswer(r.labels)}, {
    chip: 'unknown', summary: {owed: 16_000_000, collect: 'unknown:not_reported'}, card: {owed: 16_000_000, collect: 'unknown:not_reported', setAside: true},
    labels: {owed: 16_000_000, collect: 'unknown:not_reported'}});
  assert.match(r.card, /Collectable nowunknown: This network's tracker does not report what the issuer's reserve can pay a holder \[not_reported\]\.Every holder/);
  assert.match(r.labels, /issuer-a has one now, holding 1000000 nanoERG \(0\.001 tERG\) \(GET [^)]*\/pilot\/v1\/reserves\); every holder of issuer-a's notes draws on it, and this network's tracker does not report how much of it you could collect now\./);
  for (const s of [r.view, r.labels]) { assert.doesNotMatch(s, /block height|redeemable/i); assert.doesNotMatch(s, /collect[a-z ]*: 0 nanoERG/); }
  w.use('unreadable');
  r = await render(w, page);
  assert.deepEqual({chip: chipAnswer(r.chips).collect, summary: summaryAnswer(r.summary).collect, card: cardAnswer(r.card).collect, labels: labelsAnswer(r.labels).collect},
    {chip: 'unknown', summary: 'unknown:tracker_unreadable', card: 'unknown:tracker_unreadable', labels: 'unknown:tracker_unreadable'});
  assert.doesNotMatch(r.view, /block height|2277|2278/);
});

// #237's first acceptance case (our run's read of that step, not one of Basis's screens: see the fixture's
// d_before_collecting): the note allows all 30,000,000 (collectable_amount, redeemable_amount), the reserve pays 14,000,000.
test("#237's first case: D owed 30,000,000 after B collected 20,000,000: up to 14,000,000 through issuer-a's shared reserve, checked at block height 2725, if first; never the note's 30,000,000 as collectable", async () => {
  const w = await holderReserveWorld(); worlds.push(w);
  const page = await openPage({base: w.base, token: w.tokens['holder-d'], hash: '#owner'});
  w.use('before');
  const r = await render(w, page);
  assert.deepEqual(chipAnswer(r.chips).collect, 'up to 14000000');
  assert.ok(r.chips.includes('collectable now: up to 14,000,000 nanoERG, if first'), String(r.chips));
  assert.match(r.summary, /^Note issued, not settled: issuer-a owes holder-d \(you\) 30,000,000 nanoERG \(0\.03 tERG\) under this deal\./);
  assert.match(r.summary, /Collectable now through issuer-a's shared reserve: up to 14,000,000 nanoERG \(0\.014 tERG\), checked at block height 2725, if your redemption confirms before any other holder's; the reserve can pay no more\.$/);
  assert.match(r.card, /Owed to you30,000,000 nanoERG \(0\.03 tERG\): what issuer-a still owes you on this key pair, as the tracker holds it now/);
  assert.match(r.card, /Collectable nowup to 14,000,000 nanoERG \(0\.014 tERG\) through issuer-a's shared reserve, checked at block height 2725, if your redemption confirms before any other holder's\. The reserve can pay no more\.The reserve \(box b81d7836753d65de34cb5979ba44b6ad46c02cf2c7a3b0ffd9f7b662308e986f\) holds 15,000,000 nanoERG \(0\.015 tERG\); 1,000,000 nanoERG \(0\.001 tERG\) of it always stays in the box\.Every holder of issuer-a's notes draws on this same reserve: a redemption of theirs that confirms first lowers this amount\./);
  assert.match(r.card, /Set aside for you alone0 nanoERG \(0 tERG\)\./);
  assert.match(r.labels, /What you could collect now through issuer-a's reserve: up to 14000000 nanoERG \(0\.014 tERG\), checked at block height 2725, if your redemption confirms before any other holder's; the reserve can pay no more \(it holds 15000000 nanoERG \(0\.015 tERG\), and 1000000 nanoERG \(0\.001 tERG\) of it always stays in the box\)\. Every holder of issuer-a's notes draws on that same reserve: a redemption of theirs that confirms first lowers this amount, and nothing in it is set aside for you alone\.$/);
  for (const s of [r.view, r.labels]) {
    assert.doesNotMatch(s, /redeemable/i);
    assert.doesNotMatch(s, /collect[a-z ]*(?::| through[^.]*:)? (?:up to )?30,?000,?000/i, "the note's collectable_amount is not what the reserve pays");
  }
});

test("the payer's view of the same deal says the same three answers about its holder: owed to holder-d, collectable through your shared reserve, set aside for holder-d alone", async () => {
  const w = await holderReserveWorld(); worlds.push(w);
  const page = await openPage({base: w.base, token: w.tokens['issuer-a'], hash: '#owner'});
  w.use('read1');
  const $ = s => page.doc.querySelector(s);
  globalThis.location.hash = `#owner/deal/${w.deal}`; page.hashchange();
  await until(() => $('#payment-card') && $('#deal-view .who-owes'), 'the deal view');
  await page.quiet();
  const chips = $('#deal-view .dtitle').querySelectorAll('.status').map(text), card = text($('#payment-card')), sum = text($('#deal-view .who-owes'));
  assert.equal(chipAnswer(chips).collect, '0@2277');
  assert.match(card, /Owed to holder-d16,000,000 nanoERG \(0\.016 tERG\): what you still owe holder-d on this key pair, as the tracker holds it now/);
  assert.match(card, /Collectable now0 nanoERG \(0 tERG\) through your shared reserve, checked at block height 2277\. The reserve can pay nothing more\./);
  assert.match(card, /Set aside for holder-d alone0 nanoERG \(0 tERG\)\./);
  assert.match(card, /Every holder of your notes draws on this same reserve/);
  assert.match(sum, /Collectable now through your shared reserve: 0 nanoERG \(0 tERG\), checked at block height 2277: the reserve can pay nothing more\.$/);
  const labels = (await w.view(w.issuer)).labels.summary;
  assert.match(labels, /What holder-d could collect now through your reserve: 0 nanoERG \(0 tERG\), checked at block height 2277; the reserve can pay nothing more/);
  assert.match(labels, /nothing in it is set aside for holder-d alone\.$/);
});
