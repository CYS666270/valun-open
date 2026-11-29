// /verify (public/verify.html, verify.css, verify.js): the offline note-receipt checker and the clearing orrery. Served
// like the other public pages under the CSP; its words keep the voice; its script reads no network and writes text only.
// The checker is held to references it did not compute: the official Basis vectors (clients/python), OpenSSL's blake2b,
// the server's own canonical JSON and statements, receipts the server's own lib/pilot/receipts.mjs makes with points
// from OpenSSL (test/fixtures/verify-world.mjs), and the repository's Python Basis signer. The orrery keeps its rules on
// every step of every choice. The page script runs on the page's own body (test/network-dom.mjs). No tracker.
// Run: node --test test/verify-page.test.mjs
process.env.PILOT_NETWORK = 'valun-testnet-1';
delete process.env.VALUN_ENVIRONMENT;
delete process.env.VALUN_PUBLIC_ORIGIN;
import {test, before, after} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {readBody, runNetworkPage, cssRules} from './network-dom.mjs';
import * as V from '../public/verify.js';

const {createHandler} = await import('../lib/http.mjs');
const core = await import('../lib/pilot/core.mjs');
const {verifyWorld, buildSpecimen, signMessage, testKey, noteHex, TRACKER_NFT} = await import('./fixtures/verify-world.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pub = f => fs.readFileSync(path.join(root, 'public', f), 'utf8');
const html = pub('verify.html'), css = pub('verify.css'), js = pub('verify.js');
// Files only this repository holds: in the public copy (.synced-from) or the image (VALUN_APP_COPY=image) a test that
// needs one is skipped; anywhere else a missing file fails it.
const OTHER_COPY = fs.existsSync(path.join(root, '.synced-from')) || process.env.VALUN_APP_COPY === 'image';
const need = (t, file) => {
  if (fs.existsSync(path.join(root, file))) return true;
  assert.ok(OTHER_COPY, `missing ${file}`);
  t.skip(`needs ${file}, which this copy of the app does not have`);
  return false;
};
const flipAt = (hex, i) => hex.slice(0, i) + (parseInt(hex.at(i), 16) ^ 1).toString(16) + (i === -1 ? '' : hex.slice(i + 1));
const failedOf = async receipt => (await V.verifyReceipt(receipt)).failed;

let server, base;
before(async () => {
  server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: path.join(root, 'public')}));
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${server.address().port}`;
});
after(() => server?.close());

test('/verify, its stylesheet and its script are served like the other public pages, under the CSP', async () => {
  const CSP = "default-src 'self'; img-src 'self' data:; media-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'";
  for (const [route, file, type] of [['/verify', 'verify.html', 'text/html; charset=utf-8'], ['/verify/', 'verify.html', 'text/html; charset=utf-8'],
    ['/verify.css', 'verify.css', 'text/css; charset=utf-8'], ['/verify.js', 'verify.js', 'text/javascript; charset=utf-8']]) {
    const r = await fetch(base + route);
    assert.equal(r.status, 200, route);
    assert.equal(r.headers.get('content-type'), type, route);
    assert.equal(r.headers.get('content-security-policy'), CSP, route);
    assert.equal(r.headers.get('x-content-type-options'), 'nosniff', route);
    assert.equal(await r.text(), pub(file), route);
    const head = await fetch(base + route, {method: 'HEAD'});
    assert.deepEqual([head.status, Number(head.headers.get('content-length'))], [200, Buffer.byteLength(pub(file))], `HEAD ${route}`);
  }
  for (const route of ['/verify.html', '/verify/x', '/verify.json']) assert.equal((await fetch(base + route)).status, 404, route);
  // The evidence page links it.
  assert.match(pub('memory.html'), /<a href="\/verify">check a note receipt offline<\/a>/);
});

// Every element closed or void, nothing inline, ids unique, every reference to an id resolves.
test('the page: its own files only, well formed, unique ids, the shared header and footer', () => {
  const VOID = new Set(['meta', 'link', 'br', 'img', 'input', 'hr', 'source', 'wbr']);
  const open = [];
  for (const [, close, tag, , self] of html.replace(/<!--[\s\S]*?-->/g, '').matchAll(/<(\/?)([a-zA-Z][\w-]*)((?:\s+[^\s=/>]+(?:\s*=\s*"[^"]*")?)*)\s*(\/?)>/g)) {
    const name = tag.toLowerCase();
    if (close) assert.equal(open.pop(), name, `</${name}> closes the element opened last`);
    else if (!self && !VOID.has(name)) open.push(name);
  }
  assert.deepEqual(open, [], 'nothing left open');
  assert.doesNotMatch(html, /<style\b|\sstyle\s*=|\son[a-z]+\s*=|javascript:/i, 'no inline style or handler (the CSP allows none)');
  assert.deepEqual([...html.matchAll(/<script\b[^>]*>/g)].map(m => m[0]), ['<script type="module" src="/verify.js">']);
  assert.deepEqual([...html.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map(m => m[1]), ['/site.css', '/verify.css']);
  assert.doesNotMatch(html, /(?:src|href)="https?:\/\/(?!valun\.tech\/(?:verify|og\.png)"|github\.com\/fitzss\/valun-open")/, 'no outside resource');
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
  assert.equal(new Set(ids).size, ids.length, 'ids are unique');
  for (const [, id] of html.matchAll(/href="#([^"]+)"/g)) assert.ok(ids.includes(id), `#${id} links to nothing`);
  for (const [, , refs] of html.matchAll(/\s(aria-labelledby|aria-describedby|for)="([^"]+)"/g)) for (const id of refs.split(' ')) assert.ok(ids.includes(id), `${id} is referenced and missing`);
  for (const button of html.match(/<button\b[^>]*>/g)) assert.match(button, /\stype="button"/, button);
  assert.equal(html.match(/<h1\b/g).length, 1);
  for (const id of ['dissector', 'orrery']) assert.match(html, new RegExp(`<section[^>]*\\sid="${id}"`), `#${id}`);
  // The shared header and footer, as /trust has them (/verify is no navigation entry, so none is marked current).
  const trust = pub('trust.html');
  const part = (page, re) => re.exec(page)[0];
  const HEADER = /<header class="top">[\s\S]*?<\/header>/, FOOTER = /<footer class="foot">[\s\S]*?<\/footer>/;
  assert.equal(part(html, HEADER), part(trust, HEADER).replace(' aria-current="page"', ''));
  assert.equal(part(html, FOOTER), part(trust, FOOTER));
  assert.match(html, /<body>\n<a class="skip" href="#main">Skip to content<\/a>\n<header class="top">/);
  assert.match(html, /<main id="main">/);
  for (const s of ['<html lang="en">', '<link rel="canonical" href="https://valun.tech/verify">', '<meta property="og:url" content="https://valun.tech/verify">',
    '<meta property="og:image" content="https://valun.tech/og.png">', '<meta name="twitter:card" content="summary_large_image">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">', '<link rel="icon" href="/favicon.svg" type="image/svg+xml">']) assert.ok(html.includes(s), s);
  // The two columns, the four buttons, the four scenarios and the four readings, by name.
  for (const s of ['>Proven offline by cryptography</h2>', '>Not proven offline (observed reality boundary)</h2>', '>Load valid backed receipt</button>',
    '>Tamper 1 unit in face amount</button>', '>Tamper backer signature</button>', '>Verify pasted JSON</button>', '0 network calls',
    'Interactive local model · no wallet needed', '<dt>Gross obligations</dt>', '<dt>Cleared by loop (0 coins)</dt>', '<dt>Covered by G (capped)</dt>',
    '<dt>Uncovered holder exposure</dt>']) assert.ok(html.includes(s), s);
  const titles = [...html.matchAll(/<button type="button" data-scenario="([a-z]+)"[^>]*>([^<]+)<\/button>/g)].map(m => [m[1], m[2].replace('&amp;', '&')]);
  assert.deepEqual(titles, V.SCENARIOS.map(s => [s.id, s.title]));
});

test('the stylesheet: no text under 0.75rem, targets of 44px, motion off when asked', () => {
  const rules = cssRules(css);
  for (const {selector, decls} of rules) for (const key of ['font-size', 'font']) {
    for (const [, size] of String(decls[key] ?? '').matchAll(/(\d*\.?\d+)rem/g)) assert.ok(Number(size) >= 0.75, `${selector} ${key}: ${size}rem`);
  }
  assert.doesNotMatch(css, /url\(|@import|expression\(/, 'nothing loaded from anywhere');
  const one = selector => rules.find(r => r.selector === selector && !r.media)?.decls ?? {};
  assert.equal(one('.vf-box-id')['min-height'], '44px');
  assert.equal(one('.vf-choice label')['min-height'], '44px');
  assert.ok(parseInt(one('.vf-scenarios button')['min-height'], 10) >= 44);
  const reduced = rules.filter(r => r.media === '(prefers-reduced-motion: reduce)').map(r => r.selector);
  for (const r of rules.filter(r => !r.media && r.decls.animation)) assert.ok(reduced.includes(r.selector), `${r.selector} animates with motion reduced`);
});

// The brief's words, over every word the page holds (and every word its script writes: the page test below).
const BANNED = /\b(trustless|decentralized|revolutionize\w*|limitless|guaranteed|risk[- ]free|seamless\w*|final settlement|final|partners?|users?|community|settled|circles?|credits)\b|\bmoney\b/i;
const voice = (text, what) => {
  const found = BANNED.exec(text.replace(/no monetary value/gi, ''));
  assert.equal(found, null, `${what}: "${found?.[0]}" in …${found ? text.slice(Math.max(0, found.index - 60), found.index + 60) : ''}…`);
};
test('the voice: no hype or custody words on the page, and nothing private in what this page adds', t => {
  // Text and the attributes people read, not tag names (an SVG <circle> is a shape).
  voice(html.replace(/<(?:"[^"]*"|[^>"])*>/g, ' '), 'verify.html');
  for (const [, value] of html.matchAll(/\s(?:content|aria-label|alt|title|placeholder)="([^"]*)"/g)) voice(value, 'verify.html attribute');
  // The private words, as the public copy's sync holds them (scripts/ops/sync-open.py, never published).
  if (!need(t, 'scripts/ops/sync-open.py')) return;
  const sync = fs.readFileSync(path.join(root, 'scripts', 'ops', 'sync-open.py'), 'utf8');
  const words = [...(/^LEAKS = \[([\s\S]*?)\]$/m.exec(sync)[1]).matchAll(/'((?:\\.|[^'])*)'/g)].map(m => m[1].replace(/\\\\/g, '\\'));
  const patterns = [.../^ADDED_LEAKS = \[([\s\S]*?)^\]$/m.exec(sync)[1].matchAll(/r'((?:\\.|[^'])*)'\)/g)].map(m => new RegExp(m[1], 'i'));
  assert.ok(words.length >= 8 && patterns.length >= 8, `${words.length} words, ${patterns.length} patterns`);
  for (const f of ['public/verify.html', 'public/verify.css', 'public/verify.js', 'scripts/build-verify-specimen.mjs', 'test/fixtures/verify-world.mjs', 'test/verify-page.test.mjs']) {
    if (!fs.existsSync(path.join(root, f))) continue;
    const text = fs.readFileSync(path.join(root, f), 'utf8');
    for (const w of words) assert.equal(text.includes(w), false, `${f}: a private word (#${words.indexOf(w)})`);
    for (const p of patterns) assert.doesNotMatch(text, p, f);
    assert.doesNotMatch(text, /\r/, `${f}: LF line endings`);
  }
});

test('the script: no read of the network or storage, no markup from strings, no other module', () => {
  assert.doesNotMatch(js, /\bfetch\s*\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|importScripts|\bimport\s*\(|innerHTML|outerHTML|insertAdjacentHTML|document\.write|\beval\s*\(|new Function|localStorage|sessionStorage|indexedDB|document\.cookie/);
  assert.doesNotMatch(js, /^\s*import\s/m, 'one module, nothing imported');
  const urls = [...js.matchAll(/https?:\/\/[^\s'"`)]+/g)].map(m => m[0]);
  assert.deepEqual([...new Set(urls)].filter(u => !u.startsWith('http://127.0.0.1:9052/')), ['http://www.w3.org/2000/svg'], 'only the SVG namespace and the local node');
});

// A signature of `message` built with z = sign·(k + e·s) mod n, retried until z passes `fits`. With sign -1, z·G is the
// negation of a + e·X: the same x-coordinate, the other point.
function crafted(message, key, {sign = 1n, fits = z => !(z >> 255n)} = {}) {
  const n = V.SECP256K1.n, s = BigInt(`0x${key.secret.toString('hex')}`), bytes32 = x => Buffer.from(x.toString(16).padStart(64, '0'), 'hex');
  for (let k = 2n; ; k++) {
    const ecdh = crypto.createECDH('secp256k1');
    ecdh.setPrivateKey(bytes32(k));
    const a = ecdh.getPublicKey(null, 'compressed');
    const eBytes = V.blake2b(Buffer.concat([a, message, Buffer.from(key.pubkey, 'hex')]));
    if (eBytes[0] & 0x80) continue;
    const z = (n + sign * ((k + BigInt(`0x${V.toHex(eBytes)}`) * s) % n)) % n;
    if (z !== 0n && fits(z)) return Buffer.concat([a, bytes32(z)]);
  }
}
test('the Schnorr check refuses what only half matches: the negated point, and a z Basis refuses', () => {
  const key = testKey('crafted'), message = Buffer.from('valun-pilot/accept/1\nx'), pk = Buffer.from(key.pubkey, 'hex');
  assert.equal(V.schnorrVerify(pk, message, crafted(message, key)).ok, true);
  const negated = crafted(message, key, {sign: -1n});
  assert.equal(V.schnorrVerify(pk, message, negated).ok, false, 'z·G = -(a + e·X)');
  const high = crafted(message, key, {fits: z => !!(z >> 255n)});
  assert.deepEqual([V.schnorrVerify(pk, message, high).ok, V.schnorrVerify(pk, message, high).why], [false, 'z is out of range']);
});

test('BLAKE2b agrees with published vectors and OpenSSL; the Schnorr check agrees with the official Basis vectors', t => {
  assert.equal(V.toHex(V.blake2b(new Uint8Array(0))), '0e5751c026e543b2e8ab2eb06099daa1d1e5df47778f7787faab45cdf12fe3a8');
  assert.equal(V.toHex(V.blake2b(V.utf8('abc'))), 'bddd813c634239723171ef3fee98579b94964e3bb1cb3e427262c8c068d52319');
  for (const n of [0, 1, 63, 64, 65, 127, 128, 129, 200, 255, 256, 257, 383, 384, 385, 512, 1000]) {
    const data = crypto.randomBytes(n);
    assert.equal(V.toHex(V.blake2b(data, 64)), crypto.createHash('blake2b512').update(data).digest('hex'), `blake2b-512 of ${n} bytes`);
  }
  // Points: OpenSSL's k·G is the page's k·G.
  for (let i = 0; i < 6; i++) {
    const ecdh = crypto.createECDH('secp256k1');
    ecdh.generateKeys();
    const k = BigInt(`0x${ecdh.getPrivateKey('hex')}`), [x, y] = V.multiply(k, V.SECP256K1.g);
    assert.equal(ecdh.getPublicKey('hex', 'uncompressed'), `04${x.toString(16).padStart(64, '0')}${y.toString(16).padStart(64, '0')}`);
    assert.deepEqual(V.decompress(V.fromHex(ecdh.getPublicKey('hex', 'compressed'))), [x, y]);
  }
  assert.equal(V.decompress(V.fromHex(`02${'f'.repeat(64)}`)), null, 'x past the field');
  if (!need(t, 'clients/python/test_valun_basis.py')) return;
  const py = fs.readFileSync(path.join(root, 'clients', 'python', 'test_valun_basis.py'), 'utf8');
  const named = Object.fromEntries([...py.matchAll(/^([A-Z][A-Z0-9]*) = bytes\.fromhex\('([0-9a-f]+)'\)$/gm)].map(m => [m[1], m[2]]));
  assert.ok(named.ALICE && named.TRACKER && named.M1, Object.keys(named).join());
  const vectors = [...py.matchAll(/\('(TV\d+)', (\w+), [^,]+, [^,]+, (?:(M1)|bytes\.fromhex\('([0-9a-f]+)'\)), (?:('00' \* 65)|'([0-9a-f]+)'), (True|False)\)/g)];
  assert.equal(vectors.length, 11, 'TV001 to TV011');
  for (const [, name, issuer, m1, message, zero, signature, valid] of vectors) {
    const got = V.schnorrVerify(V.fromHex(named[issuer]), V.fromHex(m1 ? named.M1 : message), V.fromHex(zero ? '00'.repeat(65) : signature));
    assert.equal(got.ok, valid === 'True', `${name}: ${got.why}`);
  }
});

test('canonical JSON, terms hashes, the signed statements and the note message are the server\'s, byte for byte', async () => {
  const odd = {z: 1, a: [true, null, 'é "\\', {b: -0, c: 1e21, '10': 2, '2': 3}], '': {}, 'Ü': '\n'};
  assert.equal(V.canonical(odd), core.canonical(odd));
  assert.equal(await V.termsHash(odd), core.termsHash(odd));
  const h = 'ab'.repeat(32);
  assert.equal(V.STATEMENTS.propose(h), core.statements.propose(h));
  assert.equal(V.STATEMENTS.accept(h), core.statements.accept(h));
  assert.equal(V.STATEMENTS.guaranteeOffer(h), core.guaranteeStatements.offer(h));
  assert.equal(V.STATEMENTS.guaranteeAccept(h), core.guaranteeStatements.accept(h));
  const [i, r] = [testKey('a').pubkey, testKey('b').pubkey];
  const message = V.noteMessage({issuer: i, recipient: r, total: 250, timestamp: 1795953613997, nft: TRACKER_NFT, denomination: 'erg'});
  assert.equal(V.toHex(message.bytes), noteHex(i, r, 250, 1795953613997));
  assert.equal(message.bytes.length, 80);
  assert.throws(() => V.noteMessage({issuer: i, recipient: r, total: 1, timestamp: 1, nft: TRACKER_NFT, denomination: 'btc'}), /unknown denomination/);
});

test('receipts the server makes verify offline with no read: the specimen 20/20, and every other shape', async () => {
  const realFetch = globalThis.fetch;
  let reads = 0;
  globalThis.fetch = async () => { reads++; throw new Error('no network'); };
  const w = verifyWorld();
  try {
    const specimen = await buildSpecimen();
    assert.deepEqual(JSON.parse(JSON.stringify(specimen.receipt)), V.SPECIMEN, 'public/verify.js holds what the server makes (node scripts/build-verify-specimen.mjs)');
    assert.deepEqual(specimen.names, V.SPECIMEN_NAMES);
    const full = await V.verifyReceipt(JSON.stringify(specimen.receipt, null, 2));
    assert.deepEqual([full.ok, full.passed, full.total, full.failed, full.backing], [true, 20, 20, [], 'portable_guarantee_v2']);
    assert.deepEqual([...new Set(full.checks.map(c => c.group))], V.GROUPS.map(g => g.id));
    assert.deepEqual(full.checks.filter(c => c.kind === 'sig').map(c => c.id), ['proposer_signature', 'acceptor_signature', 'issuance_signature', 'backer_signature', 'creditor_signature']);
    assert.equal(specimen.receipt.origin.agreement.terms.price.amount, 250);
    assert.deepEqual([specimen.receipt.backing.terms.scope, specimen.receipt.backing.terms.cap.amount, specimen.receipt.issuer.handle, specimen.receipt.holder.handle],
      ['current_holder_of_deal', 250, 'ana-studio', 'cy-maker']);

    // A note with no cover; its payee proposed the deal (so the payee is the proposer and the payer accepted).
    const [P, Q] = ['u-issuer', 'u-holder'].map(w.person);
    const plain = await w.issue(P, Q, 40, {proposer: Q});
    const unbacked = await w.receipt(plain, Q);
    assert.equal(unbacked.origin.agreement.terms.proposer, Q.id);
    const u = await V.verifyReceipt(unbacked);
    assert.deepEqual([u.ok, u.total, u.backing], [true, 15, 'none']);
    // A guarantee that stays with its creditor: named by kind, nothing of it to check.
    const [E, F, H] = ['b-issuer', 'b-holder', 'b-backer'].map(w.person);
    const bound = await w.issue(E, F, 25);
    await w.creditorBound(H, E, F, bound, 10);
    const cb = await V.verifyReceipt(await w.receipt(bound, F));
    assert.deepEqual([cb.ok, cb.total, cb.backing], [true, 15, 'creditor_bound_not_portable']);
    // 100 face, cover 60, 40 to C then 40 to D: 40 + 20 covered, each receipt verifying.
    const [A, B, C, D, G] = ['s-issuer', 's-holder', 's-first', 's-second', 's-backer'].map(w.person);
    const split = await w.issue(A, B, 100);
    await w.portable(G, A, B, split, 60);
    w.optIn('offerees', A, B, G);
    await w.passOn(A, B, C, 40);
    await w.passOn(A, B, D, 40);
    const [rc, rd] = [await w.receipt(split, C), await w.receipt(split, D)];
    assert.deepEqual([rc.backing.covered_units, rd.backing.covered_units], [40, 20]);
    for (const [r, holder] of [[rc, C], [rd, D]]) {
      const v = await V.verifyReceipt(r);
      assert.deepEqual([v.ok, v.total, v.failed], [true, 20, []], holder.handle);
      // Names here come from unsigned handles, and the checks say so.
      assert.equal(V.partyOf(r, r.origin.agreement.terms.payer).from, 'handle');
      assert.match(v.checks.find(c => c.id === 'proposer_signature').detail, /^Signed by the key this receipt calls s-issuer, /);
    }
    // M-115: a stranger offered a note, every default kept: the note (over the tracker and denomination it names) and the
    // cover check; every check that needs the deal's terms is missing, and the whole is never a pass.
    const [M, N, O, K] = ['m-issuer', 'm-holder', 'm-payee', 'm-backer'].map(w.person);
    const lent = await w.issue(M, N, 30);
    await w.portable(K, M, N, lent, 20);
    await w.propose(N, O, 25, {extra: {payment_issuer: {id: M.id, pubkey: M.pubkey}}});
    const offered = await w.receipt(lent, N, O);
    assert.deepEqual([offered.origin.agreement, offered.server_attestation.undisclosed], [null, ['origin.agreement']]);
    const statusOf = async (r, ids) => { const v = await V.verifyReceipt(r); return [v.ok, ids.map(id => v.checks.find(c => c.id === id).status)]; };
    const checked = ['network', 'keys', 'issuer_key', 'issuance_signature', 'cover_hash', 'cover_scope', 'backer_signature', 'creditor_signature', 'cover_cap'];
    const needsDeal = ['complete', 'terms_hash', 'proposer_signature', 'acceptor_signature', 'issuance_total', 'first_holder', 'lot', 'slice_amount'];
    assert.deepEqual(await statusOf(offered, [...checked, ...needsDeal]), [false, [...checked.map(() => 'pass'), ...needsDeal.map(() => 'missing')]]);
    assert.match((await V.verifyReceipt(offered)).checks.find(c => c.id === 'issuance_signature').detail, /over the tracker and denomination the note names/);
    const forged = structuredClone(offered);
    forged.origin.issuance.total += 1;
    assert.deepEqual(await statusOf(forged, ['issuance_signature']), [false, ['fail']]);
    const moved = structuredClone(offered);
    moved.origin.issuance.tracker_nft_id = 'ee'.repeat(32);
    assert.deepEqual(await statusOf(moved, ['issuance_signature', 'network']), [false, ['fail', 'fail']]);
    const stolen = structuredClone(offered);
    stolen.issuer.pubkey = N.pubkey;
    assert.deepEqual(await statusOf(stolen, ['issuer_key']), [false, ['fail']]);
    // An older server's note names no tracker: without the deal's terms it cannot be checked, never passed.
    const older = structuredClone(offered);
    delete older.origin.issuance.tracker_nft_id;
    delete older.origin.issuance.denomination;
    assert.deepEqual(await statusOf(older, ['issuance_signature', 'fields']), [false, ['missing', 'pass']]);
    // Anyone reading a public slice whose parties have not opted in: incomplete, never a pass.
    w.optIn('parties', A, B, G);
    w.optIn('public', C);
    const partial = await w.receipt(split, C, null);
    assert.equal(partial.complete, false);
    const p = await V.verifyReceipt(partial);
    assert.equal(p.ok, false);
    assert.ok(p.checks.filter(c => c.status === 'missing').map(c => c.id).includes('complete'));
    assert.ok(p.checks.filter(c => c.status === 'missing').length >= 5, JSON.stringify(p.failed));
    assert.equal(reads, 0, 'no fetch');
  } finally {
    w.close();
    globalThis.fetch = realFetch;
  }
});

test('each tamper fails closed and names the check it broke', async () => {
  const base = () => structuredClone(V.SPECIMEN);
  const face = V.tamperFaceAmount(V.SPECIMEN);
  assert.deepEqual(face.change, {path: 'origin.agreement.terms.price.amount', from: '250', to: '251'});
  assert.deepEqual(await failedOf(face.receipt), ['terms_hash', 'proposer_signature', 'acceptor_signature', 'issuance_total']);
  assert.match((await V.verifyReceipt(face.receipt)).checks.find(c => c.id === 'proposer_signature').detail, /genuine for the stated digest, not for these terms/);
  const sig = V.tamperBackerSignature(V.SPECIMEN);
  assert.notEqual(sig.receipt.backing.offer_signature, V.SPECIMEN.backing.offer_signature);
  assert.deepEqual(await failedOf(sig.receipt), ['backer_signature']);
  assert.match((await V.verifyReceipt(sig.receipt)).checks.find(c => c.id === 'backer_signature').detail, /z·G does not equal a \+ e·X/);
  assert.equal(V.SPECIMEN.origin.agreement.terms.price.amount, 250, 'tampering copies; the specimen is unchanged');

  const cases = [
    [r => { r.origin.agreement.terms_hash = flipAt(r.origin.agreement.terms_hash, 10); }, ['terms_hash']],
    [r => { r.backing.terms_hash = flipAt(r.backing.terms_hash, 0); }, ['cover_hash']],
    [r => { r.origin.agreement.proposer_signature = flipAt(r.origin.agreement.proposer_signature, -1); }, ['proposer_signature']],
    [r => { r.origin.agreement.acceptor_signature = flipAt(r.origin.agreement.acceptor_signature, 5); }, ['acceptor_signature']],
    [r => { r.origin.issuance.signature = flipAt(r.origin.issuance.signature, -1); }, ['issuance_signature']],
    [r => { r.backing.accept_signature = flipAt(r.backing.accept_signature, 100); }, ['creditor_signature']],
    [r => { r.origin.issuance.total += 1; }, ['issuance_signature']],
    [r => { r.origin.issuance.timestamp += 1; }, ['issuance_signature']],
    [r => { r.backing.terms.cap.amount = 1000; }, ['cover_hash', 'backer_signature', 'creditor_signature']],
    [r => { r.backing.covered_units = 251; }, ['cover_cap']],
    [r => { r.slice.amount = 251; }, ['slice_amount']],
    [r => { r.slice.lot_id = `vd_${'0'.repeat(16)}`; }, ['lot']],
    [r => { r.issuer.pubkey = r.holder.pubkey; }, ['issuer_key']],
    [r => { r.transfer_chain = [{}]; }, ['hops']],
    [r => { r.network = 'valun-pilot-1'; }, ['network']],
    [r => { r.protocol = 'valun-note-receipt/2'; }, ['protocol']],
    [r => { r.complete = false; }, ['complete']],
    [r => { delete r.server_attestation; }, ['fields']],
    [r => { r.holder.pubkey = `05${'1'.repeat(64)}`; }, ['fields', 'keys']],
  ];
  for (const [change, want] of cases) {
    const r = base();
    change(r);
    const got = await failedOf(r);
    for (const id of want) assert.ok(got.includes(id), `${change}: ${id} should fail, failed ${got}`);
    assert.equal((await V.verifyReceipt(r)).ok, false, String(change));
  }
  const unknown = base();
  unknown.backing = {type: 'ergo_reserve', box: 'x'};
  assert.deepEqual(await failedOf(unknown), ['cover_type'], 'a backing this page cannot check never passes');
  // What is unsigned changes nothing (the page says so): the attestation, the handles, and leaving the cover out.
  const said = base();
  Object.assign(said.server_attestation, {covered_units: 9999, movable_units: 0, as_of: 'never'});
  said.holder.handle = 'someone-else';
  assert.deepEqual(await failedOf(said), []);
  const stripped = base();
  stripped.backing = {type: 'none'};
  assert.deepEqual([(await V.verifyReceipt(stripped)).ok, (await V.verifyReceipt(stripped)).total], [true, 15]);

  for (const [text, why] of [['{"protocol":"a","protocol":"b"}', /appears twice/], ['{"a":{"b":1,"b":2}}', /"b" appears twice/], ['[1]', /one JSON object/],
    ['{', /not readable JSON/], [`{"x":"${'a'.repeat(V.MAX_RECEIPT_CHARS)}"}`, /longer than any note receipt/]]) {
    const v = await V.verifyReceipt(text);
    assert.equal(v.ok, false);
    assert.match(v.error, why);
  }
  assert.equal(V.duplicateKey('{"a":"{\\"b\\":1,\\"b\\":2}","b":[{"c":1},{"c":2}]}'), null, 'braces inside strings and repeats across objects are fine');
  for (const junk of [{}, {origin: null}, {origin: {agreement: {terms: 'x'}}}, {backing: {type: 'portable_guarantee_v2', terms: {}}}]) {
    assert.equal((await V.verifyReceipt(junk)).ok, false, JSON.stringify(junk));
  }
});

// A forger who holds keys can sign anything: the checks that are not signatures must still refuse what the protocol never
// makes. Re-signs a changed specimen correctly with the made-up keys of the parties it names.
const keyOf = new Map(['ana-studio', 'bo-relay', 'cy-maker', 'g-underwriter'].map(n => [testKey(n).pubkey, testKey(n)]));
function resigned(change) {
  const r = structuredClone(V.SPECIMEN);
  change(r);
  const sign = (pubkey, message) => signMessage(message, keyOf.get(pubkey));
  const t = r.origin.agreement.terms, h = core.termsHash(t), g = r.backing.terms, gh = core.termsHash(g);
  const [proposer, acceptor] = t.proposer === t.payer.id ? [t.payer, t.payee] : [t.payee, t.payer];
  r.origin.agreement.terms_hash = h;
  r.origin.agreement.proposer_signature = sign(proposer.pubkey, Buffer.from(core.statements.propose(h)));
  r.origin.agreement.acceptor_signature = sign(acceptor.pubkey, Buffer.from(core.statements.accept(h)));
  const i = r.origin.issuance;
  i.signature = sign(i.issuer_pubkey, Buffer.from(noteHex(i.issuer_pubkey, i.recipient_pubkey, i.total, i.timestamp), 'hex'));
  r.backing.terms_hash = gh;
  r.backing.offer_signature = sign(g.backer.pubkey, Buffer.from(core.guaranteeStatements.offer(gh)));
  r.backing.accept_signature = sign(g.creditor.pubkey, Buffer.from(core.guaranteeStatements.accept(gh)));
  return r;
}
test('correctly signed but impossible receipts are refused: self-backing, self-payment, a deal that never had a note', async () => {
  assert.deepEqual(await failedOf(resigned(() => {})), [], 're-signing the specimen as it is verifies');
  const ana = testKey('ana-studio').pubkey, bo = testKey('bo-relay').pubkey;
  assert.deepEqual(await failedOf(resigned(r => { r.backing.terms.backer.pubkey = ana; })), ['cover_scope'], 'the issuer backing itself under another id');
  assert.deepEqual(await failedOf(resigned(r => { r.backing.terms.backer.pubkey = bo; })), ['cover_scope'], 'the creditor backing its own cover');
  const selfPaid = await failedOf(resigned(r => {
    r.origin.agreement.terms.payee = {...r.origin.agreement.terms.payer};
    r.origin.issuance.recipient_pubkey = ana;
  }));
  assert.ok(selfPaid.includes('first_holder'), String(selfPaid));
  assert.deepEqual(await failedOf(resigned(r => { r.origin.agreement.terms.payment_issuer = {id: r.holder.id, pubkey: r.holder.pubkey}; })), ['lot']);
  assert.deepEqual(await failedOf(resigned(r => { r.origin.agreement.terms.settlement_mode = 'rollover'; })), ['lot']);
  assert.deepEqual(await failedOf(resigned(r => { r.origin.agreement.terms.deal_id = `vd_${'1'.repeat(16)}`; })), ['lot'], 'another deal\'s terms over this slice');
});

test('the chain drawing and the box command say only what was checked', async () => {
  const result = await V.verifyReceipt(V.SPECIMEN);
  const chain = V.chainOf(result, Date.parse('2026-12-01T00:00:00Z'));
  assert.deepEqual([chain.issuer.name, chain.first.name, chain.holder.name, chain.cover.backer.name, chain.holderIsFirst, chain.noteBroken],
    ['ana-studio', 'bo-relay', 'cy-maker', 'g-underwriter', false, false]);
  assert.deepEqual([chain.issuer.from, chain.cover.cap, chain.cover.units, chain.cover.broken, chain.cover.expired], ['list', 250, 250, false, false]);
  assert.equal(V.chainOf(result, Date.parse(V.SPECIMEN.backing.terms.expires_at) + 1).cover.expired, true, 'an expired cover is said to be');
  assert.equal(V.chainOf(await V.verifyReceipt(V.tamperFaceAmount(V.SPECIMEN).receipt)).noteBroken, true);
  assert.equal(V.chainOf(await V.verifyReceipt(V.tamperBackerSignature(V.SPECIMEN).receipt)).cover.broken, true);
  const box = V.boundaryOf(V.SPECIMEN).trackerBox;
  assert.match(box, /^[0-9a-f]{64}$/);
  assert.equal(V.boxCommand(box), `curl -s http://127.0.0.1:9052/utxo/byId/${box}`);
  for (const bad of ['', 'BOX', `${box}; rm -rf ~`, `$(curl evil)`, box.toUpperCase(), null]) assert.equal(V.boxCommand(bad), 'curl -s http://127.0.0.1:9052/utxo/byId/BOX_ID', String(bad));
  assert.equal(V.boundaryOf({server_attestation: {tracker_state: 'ergo-box:$(reboot)'}}).trackerBox, null);
});

test('the repository\'s Python Basis signer accepts the specimen\'s five signatures and builds the same note message', t => {
  if (!need(t, 'clients/python/valun_basis.py')) return;
  const python = ['python', 'python3'].find(p => spawnSync(p, ['-I', '-c', 'print(1)'], {encoding: 'utf8'}).stdout?.trim() === '1');
  if (!python) { t.skip('no python on this machine'); return; }
  const r = V.SPECIMEN, a = r.origin.agreement, i = r.origin.issuance, g = r.backing.terms, t0 = a.terms;
  const text = s => Buffer.from(s, 'utf8').toString('hex');
  const message = noteHex(i.issuer_pubkey, i.recipient_pubkey, i.total, i.timestamp);
  const signatures = [
    [t0.payer.pubkey, text(core.statements.propose(a.terms_hash)), a.proposer_signature],
    [t0.payee.pubkey, text(core.statements.accept(a.terms_hash)), a.acceptor_signature],
    [i.issuer_pubkey, message, i.signature],
    [g.backer.pubkey, text(core.guaranteeStatements.offer(r.backing.terms_hash)), r.backing.offer_signature],
    [g.creditor.pubkey, text(core.guaranteeStatements.accept(r.backing.terms_hash)), r.backing.accept_signature],
  ];
  const code = ['import json, sys', 'sys.path.insert(0, sys.argv[1])', 'import valun_basis as vb', 'd = json.load(sys.stdin)', 'h = bytes.fromhex',
    "ok = [vb.verify(h(s), h(m), h(k)) for k, m, s in d['signatures']]", "n = d['note']",
    "msg = vb.note_message(h(n['i']), h(n['r']), n['total'], n['ts'], h(n['nft']), 'erg').hex()",
    "tok = vb.note_message(h(n['i']), h(n['r']), n['total'], n['ts'], h(n['nft']), 'token:' + 'ab' * 32).hex()",
    "print(json.dumps({'ok': ok, 'note': msg, 'token': tok}))"].join('\n');
  const note = {i: i.issuer_pubkey, r: i.recipient_pubkey, total: i.total, ts: i.timestamp, nft: t0.tracker_nft_id};
  const out = spawnSync(python, ['-I', '-c', code, path.join(root, 'clients', 'python')], {input: JSON.stringify({signatures, note}), encoding: 'utf8'});
  assert.equal(out.status, 0, out.stderr);
  const got = JSON.parse(out.stdout);
  assert.deepEqual(got.ok, [true, true, true, true, true]);
  assert.equal(got.note, message);
  const token = V.noteMessage({issuer: note.i, recipient: note.r, total: note.total, timestamp: note.ts, nft: note.nft, denomination: `token:${'ab'.repeat(32)}`});
  assert.equal(V.toHex(token.bytes), got.token, 'the token debt key too');
});

test('scripts/build-verify-specimen.mjs says the specimen is current', t => {
  if (!need(t, 'scripts/build-verify-specimen.mjs')) return;
  const r = spawnSync(process.execPath, [path.join(root, 'scripts', 'build-verify-specimen.mjs'), '--check'], {cwd: root, encoding: 'utf8'});
  assert.equal(r.status, 0, r.stderr || r.stdout);
});

// ---------- the orrery ----------

const every = V.SCENARIOS.flatMap(s => s.choice.options.map(([choice]) => [s.id, choice]));
test('the orrery keeps its rules on every step of every choice: cover never passes its cap, no coin moves, same every time', () => {
  assert.equal(every.length, 9);
  for (const [id, choice] of every) {
    const {total} = V.playScenario(id, choice, 0);
    for (let n = 0; n <= total; n++) {
      const {state} = V.playScenario(id, choice, n);
      assert.deepEqual(V.playScenario(id, choice, n).state, state, `${id}/${choice}/${n} is the same every time`);
      for (const note of Object.values(state.notes)) {
        for (const k of ['face', 'covered', 'held']) assert.ok(Number.isInteger(note[k]) && note[k] >= 0, `${id}/${choice}/${n} ${k}`);
        assert.ok(note.covered + note.held <= note.face, `${id}/${choice}/${n} ${note.issuer}>${note.holder}`);
      }
      const m = V.metrics(state), cap = state.cover?.cap ?? 0;
      const coverOf = holder => state.notes[`ana>${holder}`]?.covered ?? 0;
      assert.ok(coverOf('cy') + coverOf('dee') + coverOf('bo') + (state.cover?.honored ?? 0) <= cap, `${id}/${choice}/${n}: cover_c + cover_d <= cap`);
      assert.ok(m.covered <= cap);
      assert.equal(m.coins, 0);
      assert.equal(Object.values(V.netPositions(state)).reduce((a, v) => a + v, 0), 0, 'every unit owed is someone\'s');
    }
    assert.deepEqual(V.playScenario(id, choice, total + 5).state, V.playScenario(id, choice, Infinity).state);
  }
});

test('cover divides 40 + 20 = 60, whoever Bo pays first, and is never 60 twice', () => {
  for (const [choice, want] of [['cy', {cy: [80, 40], dee: [40, 20]}], ['dee', {cy: [80, 20], dee: [40, 40]}]]) {
    const {state} = V.playScenario('cover', choice, Infinity);
    const of = h => [state.notes[`ana>${h}`].face, state.notes[`ana>${h}`].covered];
    assert.deepEqual({cy: of('cy'), dee: of('dee')}, want, choice);
    const m = V.metrics(state);
    assert.deepEqual([m.covered, m.cap, m.uncovered, m.gross], [60, 60, 60, 120]);
  }
  // The rule as the server's lot ledger applies it: covered units move first.
  const s = {notes: {}, offers: [], cover: null, cleared: 0, coins: 0, stalled: [], loop: null, log: []};
  V.issueNote(s, 'ana', 'bo', 100);
  V.coverNote(s, 'g', 'ana', 'bo', 60);
  assert.equal(V.passNote(s, 'ana', 'bo', 'cy', 40), 40);
  assert.equal(V.passNote(s, 'ana', 'bo', 'dee', 40), 20);
  assert.equal(V.passNote(s, 'ana', 'bo', 'cy', 20), 0);
  assert.throws(() => V.passNote(s, 'ana', 'bo', 'cy', 1), /does not hold/);
});

test('the loop set-off takes the smallest link from all four at once, and every net position stays as it was', () => {
  const before = V.playScenario('loop', 'signs', 0).state, after = V.playScenario('loop', 'signs', 1).state;
  assert.deepEqual(V.netPositions(after), V.netPositions(before));
  assert.deepEqual(V.netPositions(before), {ana: 30, bo: 20, cy: 20, dee: -70, eli: 0, g: 0});
  assert.deepEqual([V.metrics(before).gross, V.metrics(after).gross, V.metrics(after).cleared], [450, 130, 320]);
  assert.deepEqual(['ana>bo', 'bo>cy', 'cy>dee', 'dee>ana'].map(k => before.notes[k].face - after.notes[k].face), [80, 80, 80, 80]);
  assert.equal(after.notes['cy>dee'].face, 0);
  const declined = V.playScenario('loop', 'declines', 1).state;
  assert.deepEqual(declined.notes, before.notes, 'all or nothing');
  assert.equal(V.metrics(declined).cleared, 0);
  // Any loop of any amounts.
  let x = 7;
  const next = () => 1 + (x = (x * 48271) % 2147483647) % 500;
  for (let k = 0; k < 200; k++) {
    const s = {notes: {}, offers: [], cover: null, cleared: 0, coins: 0, stalled: [], loop: null, log: []};
    const amounts = V.LOOP.map(() => next());
    V.LOOP.forEach((id, i) => V.issueNote(s, id, V.LOOP[(i + 1) % 4], amounts[i]));
    if (k % 3 === 0) V.issueNote(s, 'eli', 'ana', next());
    const positions = V.netPositions(s), smallest = Math.min(...amounts);
    assert.equal(V.setOff(s, V.LOOP), smallest);
    assert.deepEqual(V.netPositions(s), positions);
    assert.equal(s.cleared, 4 * smallest);
    assert.equal(V.setOff(s, V.LOOP), 0, 'the loop is broken once its smallest link is gone');
  }
});

test('the wildcat stays at the edge: refused or below face, and the backer stops at its cap when the issuer stalls', () => {
  const on = V.playScenario('wildcat', 'on', Infinity).state, off = V.playScenario('wildcat', 'off', Infinity).state;
  assert.deepEqual(on.offers.map(o => [o.from, o.to, o.status]), [['eli', 'cy', 'refused'], ['eli', 'bo', 'refused']]);
  assert.deepEqual([on.notes['eli>dee'].face, on.notes['eli>dee'].value, on.notes['eli>bo'].face], [100, 80, 0]);
  for (const [state, uncovered] of [[on, {ana: 60, eli: 100}], [off, {ana: 60}]]) {
    assert.deepEqual(state.stalled, ['ana']);
    assert.equal(state.cover.honored, 60, 'G\'s loss is its cap');
    assert.deepEqual([state.notes['g>cy'].face, state.notes['g>dee'].face], [40, 20]);
    assert.deepEqual([state.notes['ana>cy'].held, state.notes['ana>dee'].held], [40, 20], 'what G paid is held, not owed twice');
    assert.deepEqual(V.metrics(state).uncoveredBy, uncovered);
    assert.equal(V.metrics(state).covered, 60);
  }
  assert.deepEqual(V.callCover(off), [], 'a second call finds nothing left to cover');
  assert.equal(V.decide(V.RULES.bo, {issuer: 'eli', amount: 100}).answer, 'accept');
  assert.equal(V.decide(V.RULES.bo, {issuer: 'eli', amount: 1, holding: 100}).answer, 'refuse');
  assert.equal(V.decide(V.RULES.cy, {issuer: 'eli', amount: 1}).answer, 'refuse');
  assert.deepEqual([V.decide(V.RULES.dee, {issuer: 'eli', amount: 100}).answer, V.decide(V.RULES.dee, {issuer: 'eli', amount: 100}).value], ['discount', 80]);
  // Second-hand pass: at face, below face, or not at all.
  for (const [choice, cy, value] of [['par', 120, null], ['discount', 120, 96], ['refuse', 0, null]]) {
    const {state} = V.playScenario('pass', choice, Infinity);
    assert.equal(state.notes['ana>cy']?.face ?? 0, cy, choice);
    assert.equal(state.notes['ana>cy']?.value ?? null, value, choice);
    assert.equal(state.notes['ana>bo'].face, 120 - cy, choice);
  }
});

// ---------- the page ----------

// public/verify.js on the page's own body, as a browser starts it (no layout); fetch records and refuses.
function openPage() {
  const body = readBody(html), reads = [];
  const document = runNetworkPage(js, body, async url => { reads.push(url); throw new Error('no network'); },
    {globals: {crypto: globalThis.crypto, TextEncoder, structuredClone, navigator: {clipboard: {writeText: async () => {}}}, setTimeout: () => 0}});
  const $ = id => document.getElementById(id);
  const text = id => $(id).textContent.replace(/\s+/g, ' ').trim();
  const words = [];
  const until = async (id, re) => {
    for (const end = Date.now() + 10000; Date.now() < end; await new Promise(r => setTimeout(r, 10))) {
      if (re.test(text(id))) { words.push(body.textContent, ...body.all('*').flatMap(e => ['aria-label', 'title'].map(a => e.getAttribute(a) ?? ''))); return; }
    }
    assert.fail(`#${id} never read ${re}: "${text(id)}"`);
  };
  return {body, document, $, text, until, reads, words};
}

test('the page: checks the specimen on load, shows each tamper in red, and asks nothing of any server', async () => {
  const p = openPage();
  await p.until('verdict', /20 of 20 checks pass/);
  const rows = () => p.body.querySelectorAll('li.vf-check');
  assert.equal(rows().length, 20);
  assert.ok(rows().every(r => r.classList.contains('pass')));
  assert.match(p.text('verdict-failed'), /holds for the keys this receipt names/);
  assert.equal(p.$('receipt-json').value, JSON.stringify(V.SPECIMEN, null, 2));
  assert.equal(p.body.querySelectorAll('.vf-node').length, 3);
  assert.equal(p.$('box-id').value, V.boundaryOf(V.SPECIMEN).trackerBox);
  assert.match(p.text('box-say'), /made-up box id: no chain has it/);
  assert.match(p.text('net-count'), /made 0 network requests/);

  p.$('tamper-face').click();
  await p.until('verdict', /4 of 20 checks fail/);
  assert.deepEqual(rows().filter(r => r.classList.contains('fail')).map(r => r.id), ['check-terms_hash', 'check-proposer_signature', 'check-acceptor_signature', 'check-issuance_total']);
  assert.match(p.$('receipt-json').value, /"amount": 251,/);
  assert.match(p.text('change'), /One value changed, on line \d+: origin\.agreement\.terms\.price\.amount from 250 to 251/);
  assert.deepEqual(p.body.querySelectorAll('#verdict-failed a').map(a => a.getAttribute('href')), ['#check-terms_hash', '#check-proposer_signature', '#check-acceptor_signature', '#check-issuance_total']);
  assert.ok(p.body.querySelectorAll('dd.differs').length >= 1, 'the computed digest that differs is marked');

  p.$('tamper-sig').click();          // from the valid receipt again, one change only
  await p.until('verdict', /1 of 20 checks fail/);
  assert.match(p.$('receipt-json').value, /"amount": 250,/);
  assert.deepEqual(rows().filter(r => r.classList.contains('fail')).map(r => r.id), ['check-backer_signature']);

  p.$('load-valid').click();
  await p.until('verdict', /20 of 20 checks pass/);
  p.$('receipt-json').value = '{"protocol": "a", "protocol": "b"}';
  p.$('verify-pasted').click();
  await p.until('verdict', /not a receipt/);
  assert.match(p.text('verdict-failed'), /appears twice/);
  const other = structuredClone(V.SPECIMEN);
  other.backing = {type: 'none'};
  p.$('receipt-json').value = JSON.stringify(other);
  p.$('verify-pasted').click();
  await p.until('verdict', /15 of 15 checks pass/);
  assert.match(p.text('checks'), /No portable cover claimed/);
  p.$('tamper-sig').click();
  assert.match(p.text('change'), /no backer signature to change/);

  p.$('box-id').value = 'not a box; rm -rf ~';
  p.$('box-id').dispatch('input');
  assert.equal(p.text('box-cmd'), 'curl -s http://127.0.0.1:9052/utxo/byId/BOX_ID');

  // A properly signed cover whose window closed: every check passes, and the page says the cover is over.
  p.$('receipt-json').value = JSON.stringify(resigned(r => { r.backing.terms.expires_at = '2026-01-01T00:00:00.000Z'; }));
  p.$('verify-pasted').click();
  await p.until('verdict-failed', /The cover it carries has expired, by this device’s clock/);
  assert.match(p.text('chain'), /Signed cover of up to 250 expired 2026-01-01/);
  assert.doesNotMatch(p.text('chain'), /✓ g-underwriter covers/);

  // Keys the page does not know: names come from the receipt's unsigned handles, and are drawn and said as such.
  const w = verifyWorld();
  try {
    const [A, B] = ['ana-studio-2', 'bo-relay-2'].map(w.person);
    const D = await w.issue(A, B, 30);
    p.$('receipt-json').value = JSON.stringify(await w.receipt(D, B));
    p.$('verify-pasted').click();
    await p.until('verdict', /15 of 15/);
    assert.equal(p.body.querySelectorAll('.vf-node.claimed').length, 2, 'issuer and holder');
    assert.match(p.text('chain'), /ana-studio-2 ?issuer \(unsigned handle\)/);
    assert.match(p.text('check-proposer_signature'), /Signed by the key this receipt calls ana-studio-2/);
  } finally { w.close(); }
  for (const word of p.words) voice(word, 'the page\'s script, the checker');
  assert.deepEqual(p.reads, []);
});

test('the page: the four scenarios, step by step, with their readings and books', async () => {
  const p = openPage();
  await p.until('verdict', /20 of 20/);
  const tab = id => p.body.querySelector(`[data-scenario="${id}"]`);
  const readings = () => ['t-gross', 't-cleared', 't-covered', 't-uncovered'].map(id => Number(p.text(id)));
  const run = () => p.$('run-all').click();
  const seen = () => p.words.push(p.body.textContent);

  assert.deepEqual(readings(), [0, 0, 0, 0]);
  assert.equal(p.text('step'), 'Ana pays Bo with a 120 note');
  p.$('step').click(); p.$('step').click();
  assert.deepEqual([p.text('step'), p.text('progress')], ['Cy decides', 'Step 2 of 3']);
  seen();
  p.$('step').click();
  assert.equal(p.text('step'), 'Start this scenario again');
  p.$('step').click();
  assert.equal(p.text('progress'), 'Step 0 of 3');
  for (const choice of ['discount', 'refuse']) {
    p.body.querySelectorAll('#choice input').find(i => i.value === choice).click();
    run(); seen();
  }

  tab('cover').click(); run(); seen();
  assert.deepEqual(readings(), [120, 0, 60, 60]);
  assert.equal(tab('cover').getAttribute('aria-pressed'), 'true');
  assert.equal(tab('pass').getAttribute('aria-pressed'), 'false');
  assert.equal(p.body.querySelectorAll('#ledger-rows tr').length, 2);

  tab('loop').click();
  assert.deepEqual(readings(), [450, 0, 0, 450]);
  assert.equal(p.$('positions').hidden, false);
  p.$('step').click(); seen();
  assert.deepEqual(readings(), [130, 320, 0, 130]);
  const positions = p.body.querySelectorAll('#positions-rows tr').map(tr => tr.querySelectorAll('td').map(td => td.textContent));
  assert.equal(positions.length, 4);
  for (const [agent, before, after_] of positions) assert.equal(after_, before, agent);
  assert.ok(p.body.querySelectorAll('#sky path.cleared').length === 4, 'the rainbow is for the loop that cleared');

  tab('wildcat').click(); run(); seen();
  assert.deepEqual(readings(), [280, 0, 60, 160]);
  assert.equal(p.text('t-uncovered-sub'), 'Ana 60, Eli 100');
  p.body.querySelectorAll('#choice input').find(i => i.value === 'off').click();
  run(); seen();
  assert.deepEqual(readings(), [180, 0, 60, 60]);
  assert.equal(p.$('positions').hidden, true);
  p.$('reset').click();
  assert.equal(p.text('progress'), 'Step 0 of 2');

  for (const word of p.words) voice(word, 'the page\'s script, the orrery');
  // Every marker the drawing uses is filled by the stylesheet (an unfilled one draws black on black).
  tab('wildcat').click();
  p.body.querySelectorAll('#choice input').find(i => i.value === 'on').click();
  run();
  const filled = cssRules(css).filter(r => r.decls.fill).map(r => r.selector);
  const markers = p.body.querySelectorAll('#sky marker');
  assert.ok(markers.length >= 5);
  for (const marker of markers) for (const shape of marker.children) assert.ok(filled.includes(`.${shape.className}`), `${marker.id}: .${shape.className} has no fill`);
  assert.deepEqual(p.reads, []);
});
