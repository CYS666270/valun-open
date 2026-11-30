// The budget card's state commitment and its Verify wiring (fix inbox #90, items 2 and 4), and the server's in-cap shield
// (fix inbox #89; #54 item 5; lib/pilot/shield.mjs), on in-memory Pilots of the testnet's network whose every signature
// is a real Basis signature by made-up keys (test/fixtures/verify-world.mjs), over real HTTP where a route is what is
// tested. No tracker binary.
//   - card_commitment (valun-card-commitment/1): its shape, and its state_hash recomputed here from the committed body;
//     card_hash exactly as before; the state hash moves with the mandate, the room and the backing and with nothing else;
//     ?proof=1's anchor proof names it; /verify recomputes it from the card as shown and refuses a raised cap, room
//     added, a withdrawn guarantee still listed, a guarantee added, changed totals, a spliced proof or a dropped
//     commitment, each by the check it breaks, and checks an older card as before; it says the packet's bytes and time,
//     and the sizes docs/PILOT-API.md states are measured here;
//   - /agent/HANDLE on the testnet: the "Verify against Ergo anchor" disclosure (native details: no script; the shared
//     summary's 44 px target), the released client's command, the card with its proof (which /verify then checks) and
//     /verify; escaped; every section headed; the site's voice;
//   - the shield: off unless set (DEFAULT_MANDATE as it was, no key on a default mandate, card or check), the owner's
//     values and their bounds, the agent's tighten-only limits; only_own_proposals refuses accepting the payee's terms (an
//     injected in-cap offer) and an owner's approval of such an acceptance, never the agent's own proposal or counter;
//     approve_new_counterparty holds the commitment for the owner (held_for; the approval's and the check's words) but
//     not for the sandbox and house agents nor a payee paid before; max_issue_per_counterparty counts what one payee
//     holds, is promised and is offered; max_deals_per_hour counts the agent's own commitments in the hour, answers
//     retry_after_ms and never refuses an offer made in time; the card and the check show the rules set; never for a
//     guarantee; and the check gives the verdict the real step gives (C8; test/check-oracle.unit.test.mjs's shield
//     family runs it on random worlds);
//   - the owner console (public/pilot.js) on a commitment the shield holds: why it waits, and a row for each rule.
// Run: node --test test/card-commitment-and-shield.test.mjs
process.env.PILOT_NETWORK = 'valun-testnet-1';     // read once by lib/pilot/units.mjs: set before it is imported
delete process.env.VALUN_ENVIRONMENT;
delete process.env.VALUN_PUBLIC_ORIGIN;
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import {fileURLToPath, pathToFileURL} from 'node:url';
import * as V from '../public/verify.js';
import {readBody, runNetworkPage, cssRules} from './network-dom.mjs';
import {installPage, text as textOf} from './console-dom.mjs';

const {createHandler} = await import('../lib/http.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {DEFAULT_MANDATE, PRICE_CAP, PROTOCOL, canonical, sha256, statements, termsHash} = await import('../lib/pilot/core.mjs');
const {CARD_COMMITMENT_PROTOCOL, budgetCard, budgetCardProof, cardHash, checkPayer} = await import('../lib/pilot/card.mjs');
const {agentView, renderAgentPage} = await import('../lib/pilot/agents.mjs');
const {SHIELD_FIELDS, SHIELD_DEFAULTS} = await import('../lib/pilot/shield.mjs');
const {guaranteeStatements} = await import('../lib/pilot/guarantees.mjs');
const {CLIENT} = await import('../lib/a2a.mjs');
const {NETWORK, UNIT, amt, pc} = await import('../lib/pilot/units.mjs');
const {verifyWorld} = await import('./fixtures/verify-world.mjs');
const {approvalsWorld} = await import('./approval-fixtures.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pub = f => fs.readFileSync(path.join(root, 'public', f), 'utf8');
const worlds = [], servers = [];
after(() => { for (const s of servers) s.close(); for (const w of worlds) w.close(); });
const HOUR = 3600e3, MINUTE = 60e3;
const clone = v => JSON.parse(JSON.stringify(v));

// A verify world whose server clock can move on (`later`) apart from the clock the world writes deal terms by.
function world() {
  const w = verifyWorld();
  worlds.push(w);
  const base = w.pilot.now;
  let skew = 0;
  w.pilot.now = () => base() + skew;
  w.later = ms => { skew += ms; };
  w.publish = (p, more = {}) => w.pilot.setMandate(p, {public_card: true, ...more});
  w.status = d => w.pilot.s.deals[d.dealId].status;
  w.release = (creditor, g) => w.pilot.guarantees.release(creditor, g.id, {terms_hash: g.terms_hash, signature: w.signText(creditor, guaranteeStatements.release(g.terms_hash))});
  return w;
}
async function serve(pilot) {
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public'),
    pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6}})}));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async p => {
    const r = await fetch(base + p);
    const text = await r.text();
    return {status: r.status, text, body: /json/.test(r.headers.get('content-type') || '') ? JSON.parse(text) : null, headers: r.headers};
  };
}
// What a step refuses: {status, code, rule, extra}; fails when it does not refuse.
const refusal = async promise => {
  try { await promise; } catch (e) { return {status: e.status, code: e.code, rule: e.extra?.rule ?? null, extra: e.extra ?? {}, message: e.message}; }
  return assert.fail('expected a refusal');
};
const idsOf = result => result.checks.map(c => c.id);
// The site's voice (test/verify-page.test.mjs), over the words this change adds.
const BANNED = /\b(trustless|decentralized|revolutionize\w*|limitless|guaranteed|risk[- ]free|seamless\w*|final settlement|final|partners?|users?|community|settled|circles?|credits)\b|\bmoney\b/i;
const voice = (text, what) => {
  const found = BANNED.exec(text.replace(/no monetary value/gi, ''));
  assert.equal(found, null, `${what}: "${found?.[0]}" in …${found ? text.slice(Math.max(0, found.index - 60), found.index + 60) : ''}…`);
};

// ana-* owes bo-* 250 (a deal paid with its note) and is backed for it by g-* up to 50 (a guarantee both made public);
// ana's card published. `anchor`: the made-up tracker box then commits the notes.
async function backedWorld(tag, {anchor = true} = {}) {
  const w = world();
  const [ana, bo, cy, g] = [`ana-${tag}`, `bo-${tag}`, `cy-${tag}`, `g-${tag}`].map(w.person);
  const origin = await w.issue(ana, bo, 250);
  const gua = await w.creditorBound(g, ana, bo, origin, 50);
  for (const p of [ana, g]) w.pilot.setProfile(p, {public_vouches: true});
  w.publish(ana);
  if (anchor) w.anchorNow();
  return {w, ana, bo, cy, g, gua, origin};
}

// ---------- the card's state commitment (fix inbox #90, item 2) ----------

test('card_commitment: valun-card-commitment/1 beside card_hash, which is as it was; state_hash is sha256 of the committed body, recomputed here and by /verify', async () => {
  const {w, ana, g, gua} = await backedWorld('shape');
  const c = await budgetCard(w.pilot, ana);
  assert.equal(c.card_hash, sha256(canonical({card: 1, network: NETWORK, agent: ana.id, mandate: c.mandate})), 'card_hash: its formula, unchanged');
  assert.equal(c.card_hash, cardHash(ana, c.mandate));
  const k = c.card_commitment;
  assert.deepEqual(Object.keys(k), ['protocol', 'state_hash', 'covers', 'card_hash', 'room', 'backing']);
  assert.deepEqual([k.protocol, k.covers, k.card_hash], [CARD_COMMITMENT_PROTOCOL, ['mandate', 'room', 'backing'], c.card_hash]);
  assert.deepEqual(k.room, {outstanding: c.room.outstanding, room_left: c.room.room_left});
  assert.deepEqual(k.backing, {active: c.backing.active, total_cap: c.backing.total_cap, remaining: c.backing.remaining,
    public_guarantees: c.backing.public.map(x => ({guarantee_id: x.guarantee_id, backer_id: x.backer.id, cap: x.cap, remaining: x.remaining, expires_at: x.expires_at}))});
  assert.deepEqual(k.backing.public_guarantees.map(x => [x.guarantee_id, x.backer_id, x.cap, x.remaining]), [[gua.id, g.id, 50, 50]], 'the public guarantee, by its id and its backer\'s');
  const body = {protocol: 'valun-card-commitment/1', card: 1, network: NETWORK, unit: 'nanoERG', agent_id: ana.id, card_hash: c.card_hash, mandate: c.mandate, room: k.room, backing: k.backing};
  assert.equal(k.state_hash, sha256(canonical(body)));
  assert.equal(await V.cardStateHashOf(clone(c)), k.state_hash, '/verify computes the same digest from the card as shown');
  // ?proof=1: the same card, and its anchor proof names that state.
  const proof = await budgetCardProof(w.pilot, ana);
  assert.deepEqual([proof.card_commitment.state_hash, proof.anchor_proof.card_state_hash], [k.state_hash, k.state_hash]);
});

test('the state hash moves with the mandate, the room and the backing, and with nothing else; card_hash with the mandate alone', async () => {
  const {w, ana, bo, cy, gua} = await backedWorld('moves');
  const c0 = await budgetCard(w.pilot, ana);
  w.later(5 * MINUTE);
  const same = await budgetCard(w.pilot, ana);
  assert.notEqual(same.room.as_of, c0.room.as_of);
  assert.equal(same.card_commitment.state_hash, c0.card_commitment.state_hash, 'a later read of the same state: as_of is not in it');
  w.pilot.setMandate(ana, {max_issue_per_deal: 400});                           // the mandate: a cap
  const c1 = await budgetCard(w.pilot, ana);
  await w.propose(ana, cy, 30);                                                  // the room: an open offer of its own
  const c2 = await budgetCard(w.pilot, ana);
  assert.equal(c2.room.outstanding, c1.room.outstanding + 30);
  await w.release(bo, gua);                                                      // the backing: its creditor released it
  const c3 = await budgetCard(w.pilot, ana);
  assert.deepEqual([c3.backing.active, c3.backing.public], [0, []]);
  const states = [c0, c1, c2, c3].map(c => c.card_commitment.state_hash);
  assert.equal(new Set(states).size, 4, 'each change gives another state');
  assert.deepEqual([c0.card_hash === c1.card_hash, c1.card_hash === c2.card_hash, c2.card_hash === c3.card_hash], [false, true, true], 'card_hash: the mandate only');
});

test('/verify recomputes the state hash from the card as shown: a raised cap, room added, a withdrawn guarantee still listed, a guarantee added, changed totals, a spliced proof or a dropped commitment fail the check they break', async () => {
  const realFetch = globalThis.fetch;
  const {w, ana, bo, g, gua} = await backedWorld('tamper');
  w.publish(bo);
  const call = await serve(w.pilot);
  const A = (await call(`/pilot/v1/participants/${ana.id}/card?proof=1`)).body, other = (await call(`/pilot/v1/participants/${bo.id}/card?proof=1`)).body;
  // The guarantee, then released by its creditor: the card served after it (B) lists none.
  await w.release(bo, gua);
  const B = (await call(`/pilot/v1/participants/${ana.id}/card?proof=1`)).body;
  let reads = 0;
  globalThis.fetch = async () => { reads++; throw new Error('no network'); };
  try {
    const full = await V.verifyCardProof(A);
    assert.deepEqual([full.ok, full.failed, full.total], [true, [], 9 + A.anchor_proof.edges.length], '7 checks, 2 over the notes, one per note');
    assert.ok(idsOf(full).includes('card_state') && idsOf(full).includes('card_state_bound'));
    assert.deepEqual(idsOf(full).slice(0, 7), ['card_protocol', 'card_fields', 'card_hash', 'card_state', 'r5', 'anchor_claim', 'card_state_bound']);
    const failedBy = async (base, change) => { const c = structuredClone(base); change(c); return (await V.verifyCardProof(c)).failed; };
    // A limit raised (to make the agent look roomier than its owner allows): card_hash and the state hash both tell.
    assert.deepEqual(await failedBy(A, c => { c.mandate.per_deal *= 2; }), ['card_hash', 'card_state']);
    assert.deepEqual(await failedBy(A, c => { c.mandate.outstanding_cap += 1; }), ['card_hash', 'card_state']);
    // Room added: card_hash never saw the room; the state hash does.
    assert.deepEqual(await failedBy(A, c => { c.room.room_left += 1; }), ['card_state']);
    assert.deepEqual(await failedBy(A, c => { c.room.outstanding -= 1; }), ['card_state']);
    // The backing's totals.
    for (const k of ['active', 'total_cap', 'remaining']) assert.deepEqual(await failedBy(A, c => { c.backing[k] += 1; }), ['card_state'], k);
    // The guarantee released: B lists none. Listed again, as the earlier card showed it, the state hash fails; so does the
    // whole earlier backing.
    assert.deepEqual([B.backing.public, (await V.verifyCardProof(B)).failed], [[], []]);
    assert.notEqual(B.card_commitment.state_hash, A.card_commitment.state_hash);
    assert.deepEqual(await failedBy(B, c => { c.backing.public = structuredClone(A.backing.public); }), ['card_state'], 'a withdrawn guarantee still shown');
    assert.deepEqual(await failedBy(B, c => { c.backing = structuredClone(A.backing); }), ['card_state'], 'the whole earlier backing');
    // ... with the earlier card's commitment too: then it is the anchor proof, served with the later state, that tells.
    assert.deepEqual(await failedBy(B, c => { c.backing = structuredClone(A.backing); c.card_commitment = structuredClone(A.card_commitment); }), ['card_state_bound']);
    // A guarantee the card never had.
    assert.deepEqual(await failedBy(B, c => {
      c.backing.public.push({guarantee_id: `vg_${'1'.repeat(16)}`, backer: {id: g.id, handle: g.handle}, creditor: null, cap: 1000, remaining: 1000, expires_at: '2027-12-31T00:00:00.000Z'});
    }), ['card_state']);
    // A handle is a name, not in the hash (keys are not names): changing one changes no check.
    assert.deepEqual(await failedBy(A, c => { c.backing.public[0].backer.handle = 'someone-else'; }), []);
    // The commitment's own copies, and its state_hash alone.
    assert.deepEqual(await failedBy(A, c => { c.card_commitment.room.room_left += 1; }), ['card_state']);
    assert.deepEqual(await failedBy(A, c => { c.card_commitment.state_hash = 'ab'.repeat(32); }), ['card_state', 'card_state_bound']);
    assert.deepEqual(await failedBy(A, c => { c.card_commitment.state_hash = 'nope'; }), ['card_fields', 'card_state'], 'no state named: the proof names the one the card shows');
    // A spliced proof: another agent's, every proof in it valid, or the same agent's from an earlier read.
    assert.deepEqual(await failedBy(A, c => { c.anchor_proof = structuredClone(other.anchor_proof); }), ['card_state_bound']);
    assert.deepEqual(await failedBy(B, c => { c.anchor_proof = structuredClone(A.anchor_proof); }), ['card_state_bound']);
    assert.match((await V.verifyCardProof({...structuredClone(A), anchor_proof: other.anchor_proof})).checks.find(c => c.id === 'card_state_bound').detail, /another agent’s card/);
    // The commitment dropped while the proof still names a state; the proof's state dropped while the card has one.
    assert.deepEqual(await failedBy(A, c => { delete c.card_commitment; }), ['card_state']);
    assert.deepEqual(await failedBy(A, c => { delete c.anchor_proof.card_state_hash; }), ['card_state_bound']);
    // Both dropped: an older server's card, checked as before (11 checks), with nothing of a state.
    const older = structuredClone(A);
    delete older.card_commitment; delete older.anchor_proof.card_state_hash;
    const o = await V.verifyCardProof(older);
    assert.deepEqual([o.ok, o.total, idsOf(o).filter(id => id.startsWith('card_state'))], [true, full.total - 2, []]);
    // The page's tamper: one unit of room left, the commitment untouched.
    const t = V.tamperRoomLeft(A);
    assert.deepEqual(t.change, {path: 'room.room_left', from: String(A.room.room_left), to: String(A.room.room_left + 1)});
    assert.deepEqual((await V.verifyCardProof(t.card)).failed, ['card_state']);
    assert.equal(A.room.room_left, (await budgetCard(w.pilot, ana)).room.room_left, 'tampering copies');
    assert.equal(V.tamperRoomLeft({room: {}}), null);
  } finally { globalThis.fetch = realFetch; }
  assert.equal(reads, 0, 'no fetch');
});

test('/verify says how many bytes it checked and in how long; the sample (4 notes) checks well under 200 ms; a card with its proof is under 5 KB with one note, about 1 KB more a note here', async () => {
  const text = JSON.stringify(V.CARD_SPECIMEN), pretty = JSON.stringify(V.CARD_SPECIMEN, null, 2);
  const r = await V.verifyCardProof(text);
  assert.deepEqual([r.ok, r.total, r.measure.bytes], [true, 13, Buffer.byteLength(text)]);
  assert.ok(r.measure.ms >= 0 && r.measure.ms < 200, `${r.measure.ms} ms`);
  assert.equal((await V.verifyCardProof(pretty)).measure.bytes, Buffer.byteLength(pretty), 'the text as given');
  assert.equal((await V.verifyCardProof(V.CARD_SPECIMEN)).measure.bytes, Buffer.byteLength(text), 'an object: its JSON');
  assert.match(V.measureWords(r), /^\d{1,3}(,\d{3})* bytes verified in \d+(\.\d)? ms, in this browser\.$/);
  assert.match(V.measureWords(await V.verifyCardProof(V.tamperRoomLeft(V.CARD_SPECIMEN).card)), /^[\d,]+ bytes checked in [\d.]+ ms, in this browser\.$/);
  assert.equal(V.measureWords(await V.verifyCardProof('nope')), '', 'nothing checked, nothing said');
  // Sizes as the server serves them (what docs/PILOT-API.md says): one note, then each note more.
  const w = world();
  const [ana, ...others] = ['ana-size', 'bo-size', 'cy-size', 'dee-size', 'eve-size'].map(w.person);
  w.publish(ana);
  const sizes = [];
  for (const q of others) {
    await w.issue(ana, q, 25);
    w.anchorNow();
    sizes.push(Buffer.byteLength(JSON.stringify(await budgetCardProof(w.pilot, ana))));
  }
  assert.ok(sizes[0] < 5 * 1024, `one note: ${sizes[0]} bytes`);
  for (let i = 1; i < sizes.length; i++) assert.ok(sizes[i] - sizes[i - 1] > 700 && sizes[i] - sizes[i - 1] < 1300, `note ${i + 1}: ${sizes[i] - sizes[i - 1]} bytes more`);
  const last = await V.verifyCardProof(JSON.stringify(await budgetCardProof(w.pilot, ana)));
  assert.deepEqual([last.ok, last.measure.ms < 200], [true, true]);
});

test('the page: the sample checks 13 of 13 and says its bytes and time; Tamper 1 unit in room left breaks the state hash alone; no server is asked', async () => {
  const html = pub('verify.html'), js = pub('verify.js'), body = readBody(html), reads = [];
  const document = runNetworkPage(js, body, async url => { reads.push(url); throw new Error('no network'); },
    {globals: {crypto: globalThis.crypto, TextEncoder, structuredClone, performance, navigator: {clipboard: {writeText: async () => {}}}, setTimeout: () => 0}});
  const $ = id => document.getElementById(id), text = id => $(id).textContent.replace(/\s+/g, ' ').trim();
  const until = async (id, re) => {
    for (const end = Date.now() + 10000; Date.now() < end; await new Promise(r => setTimeout(r, 10))) if (re.test(text(id))) return;
    assert.fail(`#${id} never read ${re}: "${text(id)}"`);
  };
  const rows = () => body.querySelectorAll('#card-checks li.vf-check');
  await until('verdict', /20 of 20 checks pass/);
  assert.equal(text('card-measure'), '', 'nothing measured before a check');
  $('card-load').click();
  await until('card-verdict', /13 of 13 checks pass/);
  assert.match(text('card-measure'), /^[\d,]+ bytes verified in [\d.]+ ms, in this browser\.$/);
  assert.equal(Number(text('card-measure').split(' ')[0].replace(/,/g, '')), Buffer.byteLength(JSON.stringify(V.CARD_SPECIMEN, null, 2)), 'the bytes the editor holds');
  assert.match(text('card-checks'), /Card and state hashes \(SHA-256\) ?2 of 2/);
  assert.match(text('card-checks'), /The mandate, room and backing hash to state_hash/);
  assert.match(text('card-checks'), /The anchor proof names this card’s state/);
  const words = [body.textContent];
  $('card-tamper-room').click();
  await until('card-verdict', /1 of 13 checks fail/);
  assert.deepEqual(rows().filter(r => r.classList.contains('fail')).map(r => r.id), ['card-check-card_state']);
  assert.match(text('card-change'), /One value changed, on line \d+: room\.room_left from 710 to 711/);
  assert.match(text('card-measure'), / bytes checked in /);
  assert.match(text('card-check-card_state'), /a limit, the room or a guarantee changed after the server hashed them/);
  words.push(body.textContent, ...body.querySelectorAll('*').flatMap(e => ['aria-label', 'title'].map(k => e.getAttribute(k) ?? '')));
  for (const w of words) voice(w, 'the card checker on the page');
  assert.deepEqual(reads, []);
  // The stylesheet: the measure line's text at 0.75rem or more, and nothing loaded from anywhere.
  const measure = cssRules(pub('verify.css')).find(r => r.selector === '.vf-measure' && !r.media)?.decls ?? {};
  assert.ok(parseFloat(measure['font-size']) >= 0.75, measure['font-size']);
});

// ---------- /agent/HANDLE: Verify against Ergo anchor (fix inbox #90, item 4) ----------

test('/agent/HANDLE on the testnet: "Verify against Ergo anchor" in the budget card, with the released client\'s command, the card with its proof and /verify; native details, no script, escaped, every section headed', async () => {
  const w = world();
  const [ana, bo, cy] = ['ana-page', 'bo-page', 'cy-page'].map(w.person);
  await w.issue(ana, bo, 120);
  await w.issue(cy, ana, 40);
  w.anchorNow();
  w.publish(ana);
  const call = await serve(w.pilot);
  const r = await call(`/agent/${ana.handle}`);
  assert.equal(r.status, 200);
  assert.match(r.headers.get('content-security-policy'), /script-src 'self'/);
  const at = r.text.indexOf('<section aria-labelledby="budget-h">'), section = r.text.slice(at, r.text.indexOf('</section>', at) + '</section>'.length);
  assert.ok(at > 0, 'the budget card section');
  assert.ok(section.includes('<details class="verify-anchor">\n<summary><span>Verify against Ergo anchor</span></summary>'), section);
  assert.ok(section.includes(`<code>uvx --from ${CLIENT} valun card verify ${ana.handle}</code>`), 'the released client, pinned as every command on the site is');
  assert.ok(section.includes(`<a href="/pilot/v1/participants/${ana.id}/card?proof=1">the card with its proof</a>`));
  assert.ok(section.includes('<a href="/verify#card-check">/verify</a>'));
  assert.ok(section.includes('It answers MATCH, MISMATCH or UNKNOWN.'));
  assert.ok(section.includes("its owner doesn't sign it, and of what it shows only the notes it owes and holds on the tracker can be checked against the tracker box (below); its limits, room and guarantees are the server's word (<a href=\"/trust#not-proven\">not proven yet</a>)."));
  assert.ok(section.includes('Each note\'s proof is about 1 KB of JSON, so the card with its proof grows with the notes the agent owes and holds.'));
  // What the disclosure points to is there: the card with its proof, which /verify checks, and the section it names.
  const proof = await call(`/pilot/v1/participants/${ana.id}/card?proof=1`);
  assert.equal(proof.status, 200);
  const v = await V.verifyCardProof(proof.text);
  assert.deepEqual([v.ok, v.failed, v.total], [true, [], 13 - 4 + proof.body.anchor_proof.edges.length]);
  assert.match(pub('verify.html'), /<section class="vf vf-card" id="card-check" /);
  // The page: no script, nothing inline, one h1, every section headed, the disclosure a native one.
  assert.doesNotMatch(r.text, /<script|\sstyle\s*=|\son[a-z]+\s*=/i);
  assert.equal((r.text.match(/<h1\b/g) || []).length, 1);
  assert.equal((r.text.match(/<section\b/g) || []).length, (r.text.match(/<section[^>]*>\n<h2 id="[^"]+">/g) || []).length, 'every section starts with its heading');
  assert.equal((section.match(/<details\b/g) || []).length, (section.match(/<\/details>/g) || []).length);
  // Its target and text come from the shared stylesheet: the summary is 44 px tall at least, and no text under 0.75rem.
  const site = cssRules(pub('site.css'));
  assert.equal(site.find(x => x.selector === 'summary' && !x.media)?.decls['min-height'], '44px');
  for (const css of ['site.css', 'loop.css']) for (const {selector, decls} of cssRules(pub(css))) for (const key of ['font-size', 'font']) {
    for (const [, size] of String(decls[key] ?? '').matchAll(/(\d*\.?\d+)rem/g)) assert.ok(Number(size) >= 0.75, `${css} ${selector} ${key}: ${size}rem`);
  }
  voice(section.replace(/<[^>]+>/g, ' '), 'the budget card section');
  // Escaped, and a handle that is not one is put in no command.
  const now = Date.now(), hostile = {agent: {id: '"><img src=x onerror=alert(1)>', handle: '<b>x</b>'}, check: 'x',
    mandate: {per_deal: 5, outstanding_cap: 40, approve_above: 1000, may_issue_credit: true, expires_at: null}, room: {room_left: 3, as_of: new Date(now).toISOString()}, backing: {active: 0}};
  const html = renderAgentPage(agentView({id: 'vp_1', handle: 'x-agent', joined_at: '2026-11-29', agent_last_seen: null}, null, [], {now, card: hostile}));
  assert.doesNotMatch(html, /<img|<b>x/);
  assert.ok(html.includes('valun card verify HANDLE</code>'));
  assert.ok(html.includes('href="/pilot/v1/participants/&quot;&gt;&lt;img src=x onerror=alert(1)&gt;/card?proof=1"'));
});

// ---------- the shield (fix inbox #89; #54 item 5) ----------

test('the shield is off unless set: DEFAULT_MANDATE as it was, no shield key on a default mandate, card or check, and a default value removes its key without a new version', async () => {
  assert.deepEqual(SHIELD_FIELDS.filter(k => Object.hasOwn(DEFAULT_MANDATE, k)), [], 'DEFAULT_MANDATE has none of them (its v15 keys: test/circulation-identity.test.mjs)');
  assert.deepEqual({...SHIELD_DEFAULTS}, {only_own_proposals: false, max_issue_per_counterparty: null, approve_new_counterparty: false, max_deals_per_hour: null});
  const w = world();
  const [ana, bo] = ['ana-off', 'bo-off'].map(w.person);
  w.pilot.migrate();
  assert.deepEqual(SHIELD_FIELDS.filter(k => Object.hasOwn(ana.mandate, k)), [], 'migrate() adds none');
  w.publish(ana);
  const c = await budgetCard(w.pilot, ana);
  assert.deepEqual(Object.keys(c.mandate), ['version', 'expires_at', 'may_issue_credit', 'per_deal', 'outstanding_cap', 'approve_above', 'counterparties', 'objective']);
  const chk = await w.pilot.checkMandate(ana, 'payer', bo.id, 10, {proposer: bo.id, agentActs: true});
  assert.deepEqual([chk.needsOwner, 'holds' in chk, chk.checks.map(x => x.rule)], [false, false, ['max_issue_outstanding']], 'no shield entry, nothing held');
  assert.deepEqual((await checkPayer(w.pilot, ana, {amount: 10, payee: bo})).mandate, {version: ana.mandate_version, expires_at: ana.mandate.expires_at ?? null});
  const v = ana.mandate_version;
  const r = w.pilot.setMandate(ana, {only_own_proposals: false, approve_new_counterparty: false, max_issue_per_counterparty: null, max_deals_per_hour: null});
  assert.deepEqual([r.changed, ana.mandate_version], [false, v], 'the defaults: nothing changed');
  w.pilot.setMandate(ana, {only_own_proposals: true, max_deals_per_hour: 3});
  assert.deepEqual([ana.mandate.only_own_proposals, ana.mandate.max_deals_per_hour, ana.mandate_version], [true, 3, v + 1]);
  w.pilot.setMandate(ana, {only_own_proposals: false, max_deals_per_hour: null});
  assert.deepEqual(SHIELD_FIELDS.filter(k => Object.hasOwn(ana.mandate, k)), [], 'back to the defaults: the keys are gone');
  // Without a rule a payee's in-cap offer is agreed at once, as before (the gap the shield closes).
  const offer = await w.propose(ana, bo, 400, {proposer: bo});
  await w.accept(ana, offer);
  assert.equal(w.status(offer), 'agreed');
});

test('the owner\'s values and their bounds: true or false; null or 0..PRICE_CAP; null or 1..1000; anything else is 400 invalid_field and changes nothing', () => {
  const w = world(), ana = w.person('ana-bounds'), v = ana.mandate_version;
  for (const [k, x] of [['only_own_proposals', 'yes'], ['only_own_proposals', 1], ['only_own_proposals', null], ['approve_new_counterparty', 0], ['max_issue_per_counterparty', -1],
    ['max_issue_per_counterparty', PRICE_CAP + 1], ['max_issue_per_counterparty', 1.5], ['max_issue_per_counterparty', '5'], ['max_deals_per_hour', 0], ['max_deals_per_hour', 1001],
    ['max_deals_per_hour', 2.5], ['max_deals_per_hour', true]]) {
    assert.throws(() => w.pilot.setMandate(ana, {[k]: x}), e => e.code === 'invalid_field' && e.status === 400 && e.message.startsWith(k), `${k} ${JSON.stringify(x)}`);
  }
  assert.equal(ana.mandate_version, v);
  for (const [k, x] of [['max_issue_per_counterparty', 0], ['max_issue_per_counterparty', PRICE_CAP], ['max_deals_per_hour', 1], ['max_deals_per_hour', 1000], ['approve_new_counterparty', true]]) {
    w.pilot.setMandate(ana, {[k]: x});
    assert.equal(ana.mandate[k], x, `${k} ${x}`);
  }
});

test('the agent may only tighten a rule (PUT /limits): turn a switch on, set or lower a cap; loosening one is 403, the stricter value is enforced, and a refusal names agent_limits', async () => {
  const w = world();
  const [ana, bo] = ['ana-tight', 'bo-tight'].map(w.person);
  const pick = o => Object.fromEntries(SHIELD_FIELDS.filter(k => o[k] !== undefined).map(k => [k, o[k]]));
  // The owner set none: any value is tighter.
  const r = w.pilot.setAgentLimits(ana, {only_own_proposals: true, max_deals_per_hour: 5, max_issue_per_counterparty: 300});
  assert.deepEqual(pick(r.effective_limits), {only_own_proposals: true, max_issue_per_counterparty: 300, max_deals_per_hour: 5});
  // The owner's own: the stricter of the two applies; the agent cannot loosen the owner's.
  w.pilot.setMandate(ana, {max_deals_per_hour: 3, approve_new_counterparty: true, max_issue_per_counterparty: 500});
  assert.deepEqual(pick(w.pilot.effectiveLimits(ana)), {only_own_proposals: true, max_issue_per_counterparty: 300, approve_new_counterparty: true, max_deals_per_hour: 3});
  assert.throws(() => w.pilot.setAgentLimits(ana, {max_deals_per_hour: 4}), e => e.code === 'above_owner_mandate' && e.status === 403 && e.extra.owner_value === 3);
  assert.throws(() => w.pilot.setAgentLimits(ana, {approve_new_counterparty: false}), e => e.code === 'below_owner_mandate' && e.status === 403);
  assert.throws(() => w.pilot.setAgentLimits(ana, {only_own_proposals: 'yes'}), e => e.code === 'invalid_field' && /true or false \(or null to clear it\)$/.test(e.message));
  assert.throws(() => w.pilot.setAgentLimits(ana, {max_deals_per_hour: 0}), e => e.code === 'invalid_field' && /a whole number 1\.\.1000 \(or null to clear it\)$/.test(e.message));
  w.pilot.setAgentLimits(ana, {max_deals_per_hour: 2, approve_new_counterparty: true});
  assert.equal(w.pilot.effectiveLimits(ana).max_deals_per_hour, 2);
  // A refusal of the agent's own limit names it (only_own_proposals: the owner set none).
  const offer = await w.propose(ana, bo, 10, {proposer: bo});
  const e = await refusal(w.accept(ana, offer));
  assert.deepEqual([e.code, e.rule, e.extra.source, e.extra.recorded_by], ['mandate_exceeded', 'only_own_proposals', 'agent_limits', 'agent']);
  assert.match(e.message, /^limit recorded from the owner's instructions: /);
  // null clears the agent's value: the owner's applies again (none, for only_own_proposals).
  w.pilot.setAgentLimits(ana, {max_deals_per_hour: null, only_own_proposals: null});
  assert.deepEqual(pick(w.pilot.effectiveLimits(ana)), {max_issue_per_counterparty: 300, approve_new_counterparty: true, max_deals_per_hour: 3});
});

test('only_own_proposals: an in-cap offer the payee makes (an injected "pay me") cannot be accepted, and the check says so first; the payer still proposes, or counters with terms of its own', async () => {
  const w = world();
  const [ana, mal, bo] = ['ana-own', 'mal-own', 'bo-own'].map(w.person);
  w.publish(ana, {only_own_proposals: true});
  // mal offers a job ana would pay 400 for: within every cap of ana's (500 a deal, 1000 in all).
  const inject = await w.propose(ana, mal, 400, {proposer: mal});
  const pubCheck = await checkPayer(w.pilot, ana, {amount: 400, payee: mal, path: 'payee_proposes'});
  assert.deepEqual([pubCheck.verdict, pubCheck.rule], ['decline', 'only_own_proposals']);
  assert.equal(pubCheck.payer_side.reasons[0], 'Its owner lets it commit to pay only on terms it proposed itself (only_own_proposals): it cannot accept terms mal-own proposed, but it may propose the deal itself.');
  const own = await checkPayer(w.pilot, ana, {amount: 400, payee: mal, showCover: true, deal: w.pilot.s.deals[inject.dealId]});
  assert.deepEqual([own.verdict, own.rule, own.payer_side.verdict, own.payee_side.verdict], ['decline', 'only_own_proposals', 'decline', 'accept']);
  // The real acceptance: refused, nothing recorded.
  const e = await refusal(w.accept(ana, inject));
  assert.deepEqual([e.status, e.code, e.rule, e.extra.source], [403, 'mandate_exceeded', 'only_own_proposals', 'owner_mandate']);
  assert.match(e.message, /^mandate: the owner lets this agent commit to pay only on terms it proposed itself \(only_own_proposals\), and mal-own proposed these$/);
  assert.deepEqual([w.status(inject), w.pilot.s.deals[inject.dealId].acceptance ?? null], ['open', null]);
  // ana proposes: the check says accept, and the deal is agreed once bo accepts.
  assert.equal((await checkPayer(w.pilot, ana, {amount: 50, payee: bo})).verdict, 'accept');
  const mine = await w.propose(ana, bo, 50);
  await w.accept(bo, mine);
  assert.equal(w.status(mine), 'agreed');
  // A counter-offer of its own to mal's offer: its own terms, which mal may accept.
  const d = w.pilot.s.deals[inject.dealId], cur = d.versions.at(-1);
  const terms = {...clone(cur.terms), version: cur.v + 1, prior_terms_hash: cur.terms_hash, nonce: 'c0'.repeat(16), proposer: ana.id, price: {amount: 300, unit: w.pilot.unit}};
  const h = termsHash(terms);
  await w.pilot.counter(ana, d.id, {terms, terms_hash: h, signature: w.signText(ana, statements.propose(h))});
  await w.pilot.accept(mal, d.id, {terms_hash: h, signature: w.signText(mal, statements.accept(h))});
  assert.equal(d.status, 'agreed');
});

test('only_own_proposals set after the agent accepted the payee\'s terms: the acceptance, still waiting for its owner, cannot take effect, and the check says so', async () => {
  const w = world();
  const [ana, mal] = ['ana-late', 'mal-late'].map(w.person);
  w.publish(ana, {approve_above: 100});
  const offer = await w.propose(ana, mal, 300, {proposer: mal});
  await w.accept(ana, offer);
  const d = w.pilot.s.deals[offer.dealId], a = w.pilot.s.approvals[d.acceptance.approval_id];
  assert.deepEqual([d.status, a.kind, 'held_for' in a], ['accepted_awaiting_owner', 'accept', false], 'held by approve_above alone: the record as before');
  w.pilot.setMandate(ana, {only_own_proposals: true});
  const chk = await checkPayer(w.pilot, ana, {amount: 300, payee: mal, showCover: true, deal: d});
  assert.deepEqual([chk.payer_side.verdict, chk.payer_side.rule], ['decline', 'only_own_proposals']);
  assert.equal(chk.payer_side.reasons[0], 'Its owner lets it commit to pay only on terms it proposed itself (only_own_proposals): its acceptance of terms mal-late proposed, waiting for an owner, cannot take effect.');
  const e = await refusal(w.pilot.decideApproval(ana, a.id, {decision: 'approve'}));
  assert.deepEqual([e.code, e.rule], ['mandate_exceeded', 'only_own_proposals']);
  assert.deepEqual([a.state, d.status], ['pending', 'accepted_awaiting_owner'], 'nothing decided, nothing agreed');
});

test('approve_new_counterparty: a commitment to pay a payee the agent has not paid yet waits for its owner (held_for, the approval\'s and the check\'s words); the sandbox and house agents and a payee paid before are not held', async () => {
  const w = world();
  const [ana, mal, bo, cy, dee, eve, sbx, house] = ['ana-new', 'mal-new', 'bo-new', 'cy-new', 'dee-new', 'eve-new', 'sbx-new', 'house-new'].map(w.person);
  w.pilot.sandboxIds = new Set([sbx.id]);
  w.pilot.houseIds = new Set([house.id]);
  await w.issue(ana, bo, 20);                                                   // ana paid bo once (note_issued)
  const early = await w.propose(ana, eve, 40);                                  // before the rule: offered at once
  w.publish(ana, {approve_new_counterparty: true});
  // mal's in-cap offer, accepted by a fooled agent: held for the owner, nothing binds.
  const inject = await w.propose(ana, mal, 400, {proposer: mal});
  const before = await checkPayer(w.pilot, ana, {amount: 400, payee: mal, showCover: true, deal: w.pilot.s.deals[inject.dealId]});
  assert.deepEqual([before.verdict, before.rule, before.payer_side.verdict, before.payer_side.rule, before.approval_needed], ['ask_owner', 'approve_above', 'ask_owner', 'approve_above', true]);
  assert.ok(before.payer_side.reasons.includes('Its owner approves each commitment to pay a payee it has not paid yet (approve_new_counterparty): this one waits for the owner before it binds.'), JSON.stringify(before.payer_side.reasons));
  await w.accept(ana, inject);
  const d = w.pilot.s.deals[inject.dealId], a = w.pilot.s.approvals[d.acceptance.approval_id];
  assert.deepEqual([d.status, a.kind, a.held_for, d.acceptance.mandate_check.holds], ['accepted_awaiting_owner', 'accept', ['new_counterparty'], ['new_counterparty']]);
  assert.deepEqual(d.acceptance.mandate_check.checks.find(c => c.rule === 'new_counterparty'), {rule: 'new_counterparty', paid_before: 0, holds: true});
  const view = w.pilot.approvalView(a, ana);
  assert.deepEqual(view.held_for, ['new_counterparty'], 'GET /owner shows why it waits');
  assert.match(view.effect.held_now, /It waits for you because your agent has not paid mal-new yet, and you approve each commitment to pay a payee it has not paid \(approve_new_counterparty\)\.$/);
  assert.match(view.effect.if_rejected, /your agent may accept it again, which waits for you again\./);
  await w.pilot.decideApproval(ana, a.id, {decision: 'reject'});
  assert.deepEqual([d.status, d.acceptance ?? null], ['open', null], 'rejected: open again, nothing agreed');
  // A payee it paid before, and the sandbox and house agents (by id): not held.
  for (const q of [bo, sbx, house]) {
    const chk = await w.pilot.checkMandate(ana, 'payer', q.id, 30, {proposer: ana.id, agentActs: true});
    assert.deepEqual([chk.needsOwner, chk.checks.find(c => c.rule === 'new_counterparty')], [false, {rule: 'new_counterparty', paid_before: q === bo ? 1 : 0, ...(q === bo ? {} : {pre_trusted: true}), holds: false}], q.handle);
    assert.equal((await checkPayer(w.pilot, ana, {amount: 30, payee: q})).verdict, 'accept', q.handle);
    const x = await w.propose(ana, q, 30);
    assert.equal(w.status(x), 'open', `${q.handle}: offered at once`);
  }
  // A proposal to a new payee: held before it is made; once its owner approves it, cy's acceptance binds at once.
  const fresh = await w.propose(ana, cy, 30);
  const fd = w.pilot.s.deals[fresh.dealId], fa = w.pilot.s.approvals[fd.versions[0].approval_id];
  assert.deepEqual([fd.status, fa.kind, fa.held_for], ['proposed_awaiting_owner', 'propose', ['new_counterparty']]);
  assert.match(w.pilot.approvalView(fa, ana).effect.held_now, /It waits for you because your agent has not paid cy-new yet/);
  await w.pilot.decideApproval(ana, fa.id, {decision: 'approve'});
  await w.accept(cy, fresh);
  assert.equal(fd.status, 'agreed');
  // Above approve_above too: both named.
  w.pilot.setMandate(ana, {approve_above: 100});
  const big = await w.propose(ana, dee, 200);
  assert.deepEqual(w.pilot.s.approvals[w.pilot.s.deals[big.dealId].versions[0].approval_id].held_for, ['approve_above', 'new_counterparty']);
  const both = await checkPayer(w.pilot, ana, {amount: 200, payee: dee});
  assert.ok(both.reasons.includes(`Its owner approves each commitment above ${amt(100)}, and each commitment to pay a payee it has not paid yet (approve_new_counterparty): this one waits for the owner before it binds.`), JSON.stringify(both.reasons));
  // An offer made before the rule, now accepted: its owner confirms it first, told why (not "you lowered Ask me above").
  await w.accept(eve, early);
  const ed = w.pilot.s.deals[early.dealId], ea = w.pilot.s.approvals[ed.acceptance.proposer_approval_id];
  assert.deepEqual([ed.status, ea.kind, ea.held_for], ['accepted_awaiting_owner', 'confirm_offer', ['new_counterparty']]);
  assert.match(w.pilot.approvalView(ea, ana).effect.held_now, /^Your agent made this offer before approve_new_counterparty applied to it, and has not paid eve-new yet; eve-new has now accepted it\. /);
});

test('max_issue_per_counterparty: what one payee holds of the agent\'s notes, is promised and is offered, with this deal, at most the cap; other payees apart; the check agrees and shows no figure of it', async () => {
  const w = world();
  const [ana, bo, cy] = ['ana-cap', 'bo-cap', 'cy-cap'].map(w.person);
  await w.issue(ana, bo, 250);                                                  // bo holds ana's note for 250
  w.publish(ana, {max_issue_per_counterparty: 300});
  const over = await checkPayer(w.pilot, ana, {amount: 60, payee: bo});
  assert.deepEqual([over.verdict, over.rule], ['decline', 'max_issue_per_counterparty']);
  assert.equal(over.payer_side.reasons[0], `Over its limit for one payee: its owner lets it owe any one payee at most ${amt(300)} (its notes that payee holds, agreed deals not paid yet and its open offers to it), and this deal would take what it owes bo-cap above that.`);
  assert.doesNotMatch(over.reasons.join(' '), /\b250\b|\b310\b/, 'what ana owes bo is not in the words');
  const e = await refusal(w.propose(ana, bo, 60));
  assert.deepEqual([e.code, e.rule], ['mandate_exceeded', 'max_issue_per_counterparty']);
  assert.match(e.message, /would bring what this agent owes or has promised bo-cap to 310, above max_issue_per_counterparty 300$/);
  // 50 fits exactly; then its own open offer counts.
  assert.equal((await checkPayer(w.pilot, ana, {amount: 50, payee: bo})).verdict, 'accept');
  const fits = await w.propose(ana, bo, 50);
  assert.deepEqual(w.pilot.s.deals[fits.dealId].versions[0].mandate_check.checks.find(c => c.rule === 'max_issue_per_counterparty'),
    {rule: 'max_issue_per_counterparty', owed_on_tracker: 250, committed: 0, reserved: 0, this_deal: 50, limit: 300});
  assert.equal((await refusal(w.propose(ana, bo, 1))).rule, 'max_issue_per_counterparty', 'its open offer of 50 counts');
  const fromBo = await w.propose(ana, bo, 1, {proposer: bo});
  assert.equal((await refusal(w.accept(ana, fromBo))).rule, 'max_issue_per_counterparty', 'and accepting one of bo\'s is a commitment too');
  // Another payee is apart.
  const toCy = await w.propose(ana, cy, 200);
  assert.equal(w.status(toCy), 'open');
  // bo accepts the offer of 50: its re-check counts it once, so it binds; then it is committed, still 300 in all.
  await w.accept(bo, fits);
  assert.equal(w.status(fits), 'agreed');
  assert.equal((await checkPayer(w.pilot, ana, {amount: 1, payee: bo})).rule, 'max_issue_per_counterparty');
});

test('max_deals_per_hour: the agent\'s own commitments as payer in any hour (proposals and acceptances, a deal once) at most the limit; over it 403 with retry_after_ms; an offer made in time still binds; an hour on, it may commit again', async () => {
  const w = world();
  const [ana, bo, cy, dee, eve] = ['ana-pace', 'bo-pace', 'cy-pace', 'dee-pace', 'eve-pace'].map(w.person);
  w.publish(ana, {max_deals_per_hour: 2});
  const first = await w.propose(ana, bo, 10);                                   // its first commitment
  w.later(10 * MINUTE);
  const fromEve = await w.propose(ana, eve, 10, {proposer: eve});
  await w.accept(ana, fromEve);                                                  // its second: an acceptance
  assert.equal(w.status(fromEve), 'agreed');
  const check = await checkPayer(w.pilot, ana, {amount: 10, payee: cy});
  assert.deepEqual([check.verdict, check.rule], ['decline', 'max_deals_per_hour']);
  assert.equal(check.payer_side.reasons[0], 'Over its pace limit: its owner lets it commit to pay on at most 2 deals in any hour, and it has done so on that many in the last hour.');
  const e = await refusal(w.propose(ana, cy, 10));
  assert.deepEqual([e.status, e.code, e.rule], [403, 'mandate_exceeded', 'max_deals_per_hour']);
  const firstAt = Date.parse(w.pilot.s.deals[first.dealId].versions[0].created_at);
  assert.equal(e.extra.retry_after_ms, firstAt + HOUR - w.pilot.now(), 'until its first commitment leaves the hour');
  assert.match(e.message, /committed to pay on 2 deals in the last hour, and max_deals_per_hour is 2$/);
  const fromDee = await w.propose(ana, dee, 10, {proposer: dee});
  assert.deepEqual([(await checkPayer(w.pilot, ana, {amount: 10, payee: dee, path: 'payee_proposes'})).rule, (await refusal(w.accept(ana, fromDee))).rule], ['max_deals_per_hour', 'max_deals_per_hour'],
    'accepting the payee\'s proposal is a commitment too');
  // The offer it made in time: bo accepts it now, and it binds (only the agent's own actions are paced).
  const pending = await checkPayer(w.pilot, ana, {amount: 10, payee: bo, showCover: true, deal: w.pilot.s.deals[first.dealId]});
  assert.equal(pending.payer_side.verdict, 'accept');
  await w.accept(bo, first);
  assert.equal(w.status(first), 'agreed');
  // An hour after the first: one fits again.
  w.later(e.extra.retry_after_ms);
  assert.equal((await checkPayer(w.pilot, ana, {amount: 10, payee: cy})).verdict, 'accept');
  const again = await w.propose(ana, cy, 10);
  assert.equal(w.status(again), 'open');
  assert.equal((await refusal(w.propose(ana, cy, 10))).rule, 'max_deals_per_hour', 'and then it is at the limit again');
});

test('an in-cap "pay me" from a new counterparty, accepted by a fooled agent: agreed at once without the shield, held with approve_new_counterparty, refused with only_own_proposals, and the check says each first', async () => {
  for (const [rules, want] of [[{}, 'agreed'], [{approve_new_counterparty: true}, 'accepted_awaiting_owner'], [{only_own_proposals: true}, 'refused:only_own_proposals'],
    [{only_own_proposals: true, approve_new_counterparty: true}, 'refused:only_own_proposals'], [{max_issue_per_counterparty: 100}, 'refused:max_issue_per_counterparty']]) {
    const w = world();
    const [ana, mal] = ['ana-inj', 'mal-inj'].map(w.person);
    w.publish(ana, rules);
    const offer = await w.propose(ana, mal, 400, {proposer: mal});
    const chk = await checkPayer(w.pilot, ana, {amount: 400, payee: mal, showCover: true, deal: w.pilot.s.deals[offer.dealId]});
    const got = await w.accept(ana, offer).then(v => v.status, e => `refused:${e.extra?.rule}`);
    assert.equal(got, want, JSON.stringify(rules));
    assert.deepEqual([chk.verdict, chk.verdict === 'decline' ? chk.rule : null], want === 'agreed' ? ['accept', null] : want === 'accepted_awaiting_owner' ? ['ask_owner', null] : ['decline', want.slice(8)], JSON.stringify(rules));
  }
});

test('the budget card shows the rules set, under their own names after the objective, and card_hash and the state hash cover them; the check\'s mandate names them; /verify lists them as the server\'s word', async () => {
  const w = world();
  const [ana, bo] = ['ana-shown', 'bo-shown'].map(w.person);
  await w.issue(ana, bo, 30);
  w.anchorNow();
  w.publish(ana);
  const c0 = await budgetCard(w.pilot, ana);
  w.pilot.setMandate(ana, {only_own_proposals: true, max_issue_per_counterparty: 300, approve_new_counterparty: true, max_deals_per_hour: 5});
  w.pilot.setAgentLimits(ana, {max_deals_per_hour: 2});
  const c1 = await budgetCard(w.pilot, ana);
  assert.deepEqual(Object.keys(c1.mandate), ['version', 'expires_at', 'may_issue_credit', 'per_deal', 'outstanding_cap', 'approve_above', 'counterparties', 'objective',
    'only_own_proposals', 'max_issue_per_counterparty', 'approve_new_counterparty', 'max_deals_per_hour']);
  assert.deepEqual([c1.mandate.only_own_proposals, c1.mandate.max_issue_per_counterparty, c1.mandate.approve_new_counterparty, c1.mandate.max_deals_per_hour], [true, 300, true, 2], 'the values enforced');
  assert.notEqual(c1.card_hash, c0.card_hash);
  assert.notEqual(c1.card_commitment.state_hash, c0.card_commitment.state_hash);
  const chk = await checkPayer(w.pilot, ana, {amount: 10, payee: bo});
  assert.deepEqual(chk.mandate, {version: ana.mandate_version, expires_at: c1.mandate.expires_at, only_own_proposals: true, max_issue_per_counterparty: 300, approve_new_counterparty: true, max_deals_per_hour: 2});
  const v = await V.verifyCardProof(clone(await budgetCardProof(w.pilot, ana)));
  assert.deepEqual([v.ok, v.failed], [true, []]);
  assert.deepEqual(V.cardSaidOf(v.card).find(([k]) => k === 'In-cap rules'),
    ['In-cap rules', 'pays only on terms it proposed; owes one payee at most 300; its owner approves a payee it has not paid yet; at most 2 deals an hour']);
  assert.equal(V.cardSaidOf(clone(c0)).find(([k]) => k === 'In-cap rules'), undefined, 'none set: no row');
});

test('the shield is for deals only: a guarantee offer and its acceptance are never refused or held by it', async () => {
  const w = world();
  const [ana, bo, cy, dee] = ['ana-gua', 'bo-gua', 'cy-gua', 'dee-gua'].map(w.person);
  const origin = await w.issue(bo, cy, 100);                                    // bo owes cy: ana may back it
  w.pilot.setMandate(ana, {max_deals_per_hour: 1});
  await w.propose(ana, dee, 10);                                                // its one deal this hour
  w.pilot.setMandate(ana, {only_own_proposals: true, approve_new_counterparty: true, max_issue_per_counterparty: 0});
  assert.equal((await refusal(w.propose(ana, cy, 1))).rule, 'max_deals_per_hour', 'every rule is on for its deals');
  const g = await w.creditorBound(ana, bo, cy, origin, 60);
  assert.equal(g.state, 'active', 'offered and accepted: no shield rule ran');
  assert.equal(g.offer.approval_id, undefined, 'and not held for ana\'s owner');
});

// ---------- C8: the check equals enforcement, rule for rule ----------

test('C8: on each path, for each rule, the check gives the verdict and rule the real steps give (the oracle\'s shield family runs this on random worlds)', async () => {
  // The real steps of a new deal: the proposal, then the other side's acceptance; owners approve whatever waits for them.
  const real = async (w, ana, q, amount, path) => {
    const payerProposes = path === 'payer_proposes';
    let d;
    try { d = await w.propose(ana, q, amount, {proposer: payerProposes ? ana : q}); } catch (e) { return `decline ${e.extra?.rule}`; }
    let asked = false;
    const deal = () => w.pilot.s.deals[d.dealId];
    for (let i = 0; i < 4 && deal().status !== 'agreed'; i++) {
      const x = deal();
      if (x.status === 'open') {
        try { await w.accept(payerProposes ? q : ana, d); } catch (e) { return `decline ${e.extra?.rule}`; }
        continue;
      }
      const a = Object.values(w.pilot.s.approvals).find(y => y.deal_id === x.id && y.state === 'pending');
      if (!a) return `stuck ${x.status}`;
      asked = true;
      try { await w.pilot.decideApproval(w.pilot.s.participants[a.participant], a.id, {decision: 'approve'}); } catch (e) { return `decline ${e.extra?.rule}`; }
    }
    return deal().status === 'agreed' ? (asked ? 'ask_owner' : 'accept') : `stuck ${deal().status}`;
  };
  const cases = [
    [{only_own_proposals: true}, 10, {}],
    [{approve_new_counterparty: true}, 10, {}],
    [{approve_new_counterparty: true}, 10, {paid: true}],
    [{max_issue_per_counterparty: 5}, 10, {}],
    [{max_issue_per_counterparty: 40}, 10, {owe: 25}],
    [{max_issue_per_counterparty: 30}, 10, {owe: 25}],
    [{max_deals_per_hour: 1}, 10, {}],
    [{max_deals_per_hour: 1}, 10, {recent: 1}],
    [{max_deals_per_hour: 2}, 10, {recent: 1}],
    [{only_own_proposals: true, approve_new_counterparty: true, max_issue_per_counterparty: 50, max_deals_per_hour: 3}, 10, {recent: 1}],
  ];
  const seen = new Set();
  for (const [rules, amount, setup] of cases) for (const path of ['payer_proposes', 'payee_proposes']) {
    const w = world();
    const [ana, q, other] = ['ana-c8', 'q-c8', 'o-c8'].map(w.person);
    if (setup.paid) await w.issue(ana, q, 5);
    if (setup.owe) await w.issue(ana, q, setup.owe);
    for (let i = 0; i < (setup.recent ?? 0); i++) await w.propose(ana, other, 3);
    w.publish(ana, rules);
    const chk = await checkPayer(w.pilot, ana, {amount, payee: q, path});
    const said = chk.verdict === 'decline' ? `decline ${chk.rule}` : chk.verdict;
    const did = await real(w, ana, q, amount, path);
    assert.equal(did, said, `${JSON.stringify(rules)} ${JSON.stringify(setup)} ${path}: the check said ${said} (${chk.reasons.join(' | ')})`);
    seen.add(said);
  }
  for (const s of ['accept', 'ask_owner', 'decline only_own_proposals', 'decline max_issue_per_counterparty', 'decline max_deals_per_hour']) assert.ok(seen.has(s), `no case gave ${s}: ${[...seen]}`);
});

// ---------- the owner console: a commitment held for a new payee (public/pilot.js) ----------

// The owner console on the testnet (public/pilot.js on public/pilot.html's own body, test/console-dom.mjs), against the
// real routes of test/approval-fixtures.mjs's world: its agent mira-research asks, with Ask me above well over the price,
// to pay dave-docs, whom it has not paid yet. The card says that approve_new_counterparty holds it (never that "an earlier
// setting" did), names each shield rule the server checked in plain rows, and gives the server's words for why it waits.
// Runs last: the page's globals (document, window, fetch, FormData...) are put back after it.
test('the owner console: a commitment held for a new payee says approve_new_counterparty holds it, never "an earlier setting"; each shield rule the server checked has its own row', async () => {
  const w = await approvalsWorld({});
  const kept = {fetch: globalThis.fetch, FormData: globalThis.FormData, setInterval: globalThis.setInterval};
  try {
    const {pilot, mira, dave} = w;
    pilot.setMandate(mira, {approve_above: pc(25), approve_new_counterparty: true, only_own_proposals: true, max_deals_per_hour: 50, max_issue_per_counterparty: pc(30)});
    const t = Date.now(), terms = {protocol: PROTOCOL, network: NETWORK, tracker_nft_id: 'dc'.repeat(32), denomination: 'erg', deal_id: 'vd_' + 'e1'.repeat(8), version: 1,
      prior_terms_hash: null, nonce: 'ab'.repeat(16), proposer: mira.id, payer: {id: mira.id, pubkey: mira.pubkey}, payee: {id: dave.id, pubkey: dave.pubkey},
      service: {title: 'Proofread the abstract', description: 'Proofread the text below.', deliverable: 'markdown'}, price: {amount: pc(1), unit: UNIT},
      consideration: 'credit_note_on_delivery_accepted', offer_expires_at: new Date(t + 24 * HOUR).toISOString(), deliver_by: new Date(t + 48 * HOUR).toISOString()};
    const made = await pilot.propose(mira, {terms, signature: '02' + 'a5'.repeat(64)});
    const d = pilot.s.deals[made.id], a = pilot.s.approvals[d.versions[0].approval_id];
    assert.deepEqual([d.status, a.kind, a.held_for], ['proposed_awaiting_owner', 'propose', ['new_counterparty']], 'held by the shield alone: 1,000,000 is under Ask me above');
    // The console, signed in as mira-research's owner.
    const page = installPage({routes: () => undefined, token: w.ownerToken, hash: '#owner', body: readBody(pub('pilot.html'))});
    globalThis.fetch = async (u, o = {}) => { const r = await kept.fetch(new URL(u, w.base), o), body = await r.text(); return {ok: r.ok, status: r.status, text: async () => body}; };
    globalThis.setInterval = () => ({unref() {}});
    await import(`${pathToFileURL(path.join(root, 'public', 'pilot.js')).href}?shield=1`);
    globalThis.setInterval = kept.setInterval;
    let card = null;
    for (const end = Date.now() + 8000; !card && Date.now() < end; await new Promise(r => setTimeout(r, 20)))
      card = page.doc.querySelectorAll('article.appr').find(c => c.dataset.deal === d.id) ?? null;
    assert.ok(card, 'the card of the held offer');
    const words = textOf(card);
    assert.ok(words.includes('approve_new_counterparty: your agent has not paid dave-docs yet, so it waits for you'), words);
    assert.doesNotMatch(words, /made under an earlier setting/, 'not an earlier approve_above: the shield holds it');
    assert.ok(words.includes('only_own_proposals: your agent commits to pay only on terms it proposed itself, and it proposed these'), words);
    assert.match(words, /max_deals_per_hour: your agent committed to pay on \d+ deals? in the hour before \+ this one = \d+ of 50/);
    // What it owes dave-docs: the fixture's delivered job it is paying by transfer (held for review) is committed.
    assert.match(words, /max_issue_per_counterparty: on the tracker 0 nanoERG \(0 tERG\) \+ committed 1,000,000 nanoERG \(0\.001 tERG\) \+ offered 0 nanoERG \(0 tERG\) \+ this deal 1,000,000 nanoERG \(0\.001 tERG\) = 2,000,000 nanoERG \(0\.002 tERG\) of 30,000,000 nanoERG \(0\.03 tERG\)/);
    assert.ok(words.includes('It waits for you because your agent has not paid dave-docs yet, and you approve each commitment to pay a payee it has not paid (approve_new_counterparty).'), 'the server\'s words for it');
    assert.doesNotMatch(words, /undefined|NaN/);
  } finally {
    globalThis.fetch = kept.fetch; globalThis.FormData = kept.FormData; globalThis.setInterval = kept.setInterval;
    for (const k of ['document', 'window', 'location', 'sessionStorage', 'Node', 'Text', 'Element']) delete globalThis[k];
    w.close();
  }
});
