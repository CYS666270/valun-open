// Lookup proofs on the tracker's AVL+ tree (valun-avl-proof/1, lib/avl.mjs; fix inbox #90, phase 1), the budget card's
// anchor proof (GET /pilot/v1/participants/{vp}/card?proof=1, lib/pilot/card.mjs) and the card checker of /verify
// (public/verify.js), held to references they do not produce themselves:
//   - buildTree and insertTree keep the trees whose digests ergo_avltree_rust computed (test/fixtures/avl-random.json):
//     all 1,350 random trees, in each insert order, and the explicit rows in four denominations;
//   - proveKey and verifyKeyProof prove every key of every one of those trees against the Rust digest (and R5), and keys
//     absent below the first key, between neighbours and above the last; most leaves lie above the tree's height, so a
//     proof's height comes from the balances on its path, never from its number of steps;
//   - every tamper is refused, never thrown: one bit of the leaf's key, value or next-leaf key, of any label beside the
//     path; another balance or direction; a forged total; the digest's label or height; R5's prefix or suffix; a key
//     outside a non-membership leaf's bounds; steps dropped, added or turned around; malformed JSON of every kind;
//   - the page's verifyKeyProof gives lib/avl.mjs's answers, word for word, valid or not;
//   - the route: proof=1 or proof=true (400 otherwise), the card unchanged without it; the tree its proofs are against
//     (the confirmed box's when the live notes or the tracker's committed records rebuild its digest, else the live
//     tree), each edge's proof checked against tree_digest and r5_hex, earlier keys, other denominations, HEAD, cache;
//   - /verify checks a card the server served: N of N; a tampered total, label, mandate, debt key or R5 fails the check
//     it breaks, by name; R5 entered from a chain source; one proof alone; the page run on its own body (no read).
// Run: node --test test/avl-proof.unit.test.mjs
process.env.PILOT_NETWORK = 'valun-testnet-1';     // read once by lib/pilot/units.mjs: set before it is imported
delete process.env.VALUN_ENVIRONMENT;
delete process.env.VALUN_PUBLIC_ORIGIN;
import {test, after} from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import util from 'node:util';
import {fileURLToPath} from 'node:url';
import {AvlError, PROOF_PROTOCOL, buildTree, debtKey, digest, insertDigest, insertTree, proveKey, r5Hex, verifyKeyProof} from '../lib/avl.mjs';
import * as V from '../public/verify.js';
import {readBody, runNetworkPage} from './network-dom.mjs';

const {createHandler} = await import('../lib/http.mjs');
const {createPilotRoutes} = await import('../lib/pilot/http.mjs');
const {Pilot, PilotStore, DEFAULT_MANDATE} = await import('../lib/pilot/core.mjs');
const {CARD_PROOF_PROTOCOL, anchorProof, budgetCard, budgetCardProof, parseCardProof} = await import('../lib/pilot/card.mjs');
const {verifyWorld, buildSpecimen} = await import('./fixtures/verify-world.mjs');

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RANDOM = JSON.parse(fs.readFileSync(path.join(root, 'test', 'fixtures', 'avl-random.json'), 'utf8'));
const dirs = [], servers = [], worlds = [];
after(() => {
  for (const s of servers) s.close();
  for (const w of worlds) w.close();
  for (const d of dirs) fs.rmSync(d, {recursive: true, force: true, maxRetries: 5, retryDelay: 100});
});
const hex = b => Buffer.from(b).toString('hex');
const ZERO = '00'.repeat(32), FF = 'ff'.repeat(32);

// The fixtures' generator, as avl-random.json states it and test/avl.unit.test.mjs draws it: splitmix64 over u64.
const M64 = (1n << 64n) - 1n, P53 = 1n << 53n, P63 = 1n << 63n;
function splitmix64(seed) {
  let state = seed;
  return () => {
    state = (state + 0x9e3779b97f4a7c15n) & M64;
    let z = state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & M64;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & M64;
    return z ^ (z >> 31n);
  };
}
function drawKey(next) {
  const k = new Uint8Array(32), view = new DataView(k.buffer);
  for (let i = 0; i < 4; i++) view.setBigUint64(8 * i, next());
  return k;
}
function drawValue(next) {
  switch (Number(next() % 10n)) {
    case 0: return 0n;
    case 1: return next() % 256n;
    case 2: return next() % (1n << 32n);
    case 3: return P53 - 3n + next() % 7n;
    case 4: return P53 + next() % P53;
    case 5: return P63 - 3n + next() % 7n;
    case 6: return M64 - next() % 4n;
    case 7: return M64;
    default: return next();
  }
}
const u64 = t => { const b = new Uint8Array(8); new DataView(b.buffer).setBigUint64(0, t); return b; };
const SENTINELS = new Set([ZERO, FF]);
function caseEntries(seedHex, n, order) {
  const next = splitmix64(BigInt(`0x${seedHex}`)), out = [], seen = new Set();
  for (let i = 0; i < n; i++) {
    let key;
    if (order === 'repeats' && i > 0 && next() % 4n === 0n) key = out[Number(next() % BigInt(i))].key;
    else do key = drawKey(next); while (SENTINELS.has(hex(key)) || seen.has(hex(key)));
    seen.add(hex(key));
    out.push({key, value: u64(drawValue(next))});
  }
  if (order === 'ascending') out.sort((a, b) => Buffer.compare(a.key, b.key));
  return out;
}
// Every case's tree, its keys' last values (an Insert of a key present replaces its value) and the Rust digest, once.
const CASES = RANDOM.cases.map(c => {
  const entries = caseEntries(c.seed, c.n, c.order), last = new Map();
  for (const e of entries) last.set(hex(e.key), new DataView(e.value.buffer).getBigUint64(0).toString());
  return {...c, entries, last, tree: insertTree(entries)};
});
const keyHex = n => n.toString(16).padStart(64, '0');
// Keys no case holds: the first key above the sentinel, the last below ff..ff, and one in each gap between neighbours
// (the key above the lower one), all of them for a small tree and `perTree` seeded ones for a larger one.
function absentKeys(c, perTree, next) {
  const keys = [...c.last.keys()].sort(), out = [];
  if (!c.last.has(keyHex(1n))) out.push(['below the first key', keyHex(1n)]);
  if (!c.last.has(keyHex((1n << 256n) - 2n))) out.push(['above the last key', keyHex((1n << 256n) - 2n)]);
  const gaps = keys.slice(0, -1).map((k, i) => [k, keys[i + 1]]).filter(([a, b]) => BigInt(`0x${a}`) + 1n < BigInt(`0x${b}`));
  const chosen = gaps.length <= perTree ? gaps : Array.from({length: perTree}, () => gaps[Number(next() % BigInt(gaps.length))]);
  for (const [a] of chosen) out.push(['between neighbours', keyHex(BigInt(`0x${a}`) + 1n)]);
  return out;
}

test('buildTree and insertTree keep the trees ergo_avltree_rust digested: every random tree in every order, the explicit rows, the empty tree', () => {
  for (const c of CASES) {
    assert.equal(c.tree.digest, c.digest, `${c.order} seed ${c.seed}`);
    assert.equal(c.tree.digest, insertDigest(c.entries));
    assert.equal(c.tree.size, c.last.size, 'size: the keys in the tree, a key inserted again once');
    assert.equal(c.tree.height, parseInt(c.digest.slice(64), 16));
    assert.ok(Object.isFrozen(c.tree));
  }
  for (const rc of RANDOM.rows_cases) {
    const t = buildTree(rc.rows);
    assert.deepEqual([t.digest, t.size], [rc.debt_key_order, rc.rows.length], `${rc.rows.length} rows`);
    assert.equal(t.digest, digest(rc.rows));
    assert.equal(buildTree([...rc.rows].reverse()).digest, rc.debt_key_order, 'the rows in any order: sorted by debt key, as digest() sorts them');
  }
  assert.deepEqual([buildTree([]).digest, buildTree([]).size, buildTree([]).height], [RANDOM.empty_digest, 0, 0]);
  assert.ok(new Set(RANDOM.rows_cases.flatMap(rc => rc.rows.map(r => r.denomination))).size >= 4, 'erg and token denominations');
});

test('every key of every Rust tree proves its last value, against the digest and against R5; most leaves lie above the tree\'s height', () => {
  let proofs = 0, shallow = 0, deepest = 0;
  for (const c of CASES) {
    const r5 = r5Hex(c.digest);
    for (const [key, total] of c.last) {
      const p = proveKey(c.tree, key);
      assert.deepEqual([p.protocol, p.query_key, p.found, p.total, p.leaf.key], [PROOF_PROTOCOL, key, true, total, key]);
      assert.equal(p.leaf.value, BigInt(total).toString(16).padStart(16, '0'));
      const v = verifyKeyProof(p, c.digest, key);
      assert.deepEqual(v, {valid: true, found: true, query_key: key, total, digest: c.digest, height: c.tree.height}, `${c.order} seed ${c.seed} key ${key}`);
      if (p.steps.length < c.tree.height) shallow++;
      assert.ok(p.steps.length <= c.tree.height);
      deepest = Math.max(deepest, p.steps.length);
      if (proofs++ % 97 === 0) assert.deepEqual(verifyKeyProof(p, r5, key), v, 'R5 gives the same answer');
    }
  }
  assert.equal(proofs, CASES.reduce((s, c) => s + c.last.size, 0));
  assert.ok(proofs > 350_000, `${proofs} proofs`);
  assert.ok(shallow > proofs / 3, `${shallow} of ${proofs} leaves lie above the height: a proof's step count is not the height`);
  assert.equal(deepest, Math.max(...CASES.map(c => c.tree.height)));
  // Zero totals and totals up to 2^64 - 1 are among them.
  const totals = new Set(CASES.flatMap(c => [...c.last.values()]));
  for (const t of ['0', M64.toString()]) assert.ok(totals.has(t), t);
});

test('keys no tree holds are proved absent: below the first key (the sentinel leaf), between neighbours, above the last (the leaf before ff..ff)', () => {
  const next = splitmix64(90n);
  const seen = {'below the first key': 0, 'between neighbours': 0, 'above the last key': 0};
  for (const c of CASES) {
    for (const [where, key] of absentKeys(c, 6, next)) {
      const p = proveKey(c.tree, key), v = verifyKeyProof(p, c.digest, key);
      assert.deepEqual([p.found, p.total], [false, '0'], `${where}, seed ${c.seed}`);
      assert.ok(p.leaf.key < key && key < p.leaf.next, 'the leaf bounds the key');
      assert.deepEqual(v, {valid: true, found: false, query_key: key, total: '0', digest: c.digest, height: c.tree.height});
      if (where === 'below the first key') assert.deepEqual([p.leaf.key, p.leaf.value, p.steps.every(s => s.dir === 'L')], [ZERO, '', true]);
      if (where === 'above the last key') assert.deepEqual([p.leaf.next, p.steps.every(s => s.dir === 'R')], [FF, true]);
      seen[where]++;
    }
  }
  for (const [where, n] of Object.entries(seen)) assert.ok(n > 1000, `${where}: ${n}`);
  // The empty tree: one sentinel leaf, no step.
  const empty = buildTree([]), p = proveKey(empty, 'ab'.repeat(32));
  assert.deepEqual(p, {protocol: PROOF_PROTOCOL, query_key: 'ab'.repeat(32), found: false, total: '0', leaf: {key: ZERO, value: '', next: FF}, steps: []});
  assert.equal(verifyKeyProof(p, RANDOM.empty_digest).valid, true);
});

// One proof's tampers, each of which must be refused: [name, proof, expected digest, expected key].
const flip = (h, i, bit = 1) => { const j = i < 0 ? h.length + i : i; return h.slice(0, j) + (parseInt(h[j], 16) ^ bit).toString(16) + h.slice(j + 1); };
function tampers(p, d) {
  const out = [], key = p.query_key, nonSentinel = p.leaf.key !== ZERO;
  const t = (name, change, {against = d, expect = key} = {}) => {
    const q = structuredClone(p), r = change(q);
    out.push([name, r === undefined ? q : r, against, expect]);
  };
  for (const i of [0, 21, 63]) {
    t(`leaf.key, a bit at ${i}`, q => { q.leaf.key = flip(q.leaf.key, i); });
    t(`leaf.next, a bit at ${i}`, q => { q.leaf.next = flip(q.leaf.next, i); });
  }
  if (nonSentinel) {
    for (let i = 0; i < 16; i++) t(`leaf.value, a bit at ${i}`, q => { q.leaf.value = flip(q.leaf.value, i); });
    // The total forged everywhere the proof writes it: only the labels can tell.
    t('leaf.value and total forged together', q => { const v = BigInt(`0x${q.leaf.value}`) ^ 1n; q.leaf.value = v.toString(16).padStart(16, '0'); if (q.found) q.total = v.toString(); });
    t('leaf.value two bytes long', q => { q.leaf.value = q.leaf.value.slice(0, 4); });
  } else t('the sentinel leaf given a value', q => { q.leaf.value = '00'; });
  p.steps.forEach((s, i) => {
    t(`steps[${i}].sibling, a bit`, q => { q.steps[i].sibling = flip(q.steps[i].sibling, -1); });
    t(`steps[${i}].sibling, the first bit`, q => { q.steps[i].sibling = flip(q.steps[i].sibling, 0, 8); });
    for (const b of [-1, 0, 1].filter(b => b !== s.balance)) t(`steps[${i}].balance ${s.balance} -> ${b}`, q => { q.steps[i].balance = b; });
    for (const b of [2, -2, '0', null, true, 0.5]) t(`steps[${i}].balance ${String(b)}`, q => { q.steps[i].balance = b; });
    t(`steps[${i}].dir turned`, q => { q.steps[i].dir = s.dir === 'L' ? 'R' : 'L'; });
    for (const dir of ['l', 'X', '', null]) t(`steps[${i}].dir ${String(dir)}`, q => { q.steps[i].dir = dir; });
    t(`steps[${i}] not an object`, q => { q.steps[i] = [s.dir, s.balance, s.sibling]; });
  });
  if (p.steps.length) {
    t('the first step dropped', q => { q.steps.shift(); });
    t('the root\'s step dropped', q => { q.steps.pop(); });
  }
  if (p.steps.length > 1) t('the steps turned around', q => { q.steps.reverse(); });
  t('a step added at the root', q => { q.steps.push({dir: 'L', balance: 0, sibling: 'ab'.repeat(32)}); });
  t('a step added below', q => { q.steps.unshift({dir: 'R', balance: 0, sibling: 'cd'.repeat(32)}); });
  t('steps not a list', q => { q.steps = {}; });
  t('256 steps', q => { q.steps = Array.from({length: 256}, () => ({dir: 'L', balance: 0, sibling: '11'.repeat(32)})); });
  t('found turned', q => { q.found = !q.found; });
  t('found as a string', q => { q.found = String(q.found); });
  t('total one more', q => { q.total = (BigInt(q.total) + 1n).toString(); });
  t('total as a number', q => { q.total = Number(q.total); });
  t('protocol', q => { q.protocol = 'valun-avl-proof/2'; });
  t('query_key, a bit (the key expected given)', q => { q.query_key = flip(q.query_key, -1); });
  if (/[a-f]/.test(key)) t('query_key in capitals', q => { q.query_key = q.query_key.toUpperCase(); }, {expect: null});
  t('query_key the sentinel', q => { q.query_key = ZERO; }, {expect: null});
  t('another key expected', q => q, {expect: flip(key, 5)});
  t('an expected key that is no key', q => q, {expect: 'not-a-key'});
  if (p.found) {
    t('the membership leaf for another key', q => { q.query_key = flip(q.query_key, -1); }, {expect: null});
  } else {
    // A non-membership leaf shows absent only the keys strictly between its key and its next-leaf key.
    t('the key moved onto the leaf\'s key', q => { q.query_key = q.leaf.key; }, {expect: null});
    t('the key moved onto the next-leaf key', q => { q.query_key = q.leaf.next; }, {expect: null});
    if (p.leaf.next !== FF) t('the key moved past the next-leaf key', q => { q.query_key = keyHex(BigInt(`0x${q.leaf.next}`) + 1n); }, {expect: null});
    if (p.leaf.key !== ZERO) t('the key moved below the leaf\'s key', q => { q.query_key = keyHex(BigInt(`0x${q.leaf.key}`) - 1n); }, {expect: null});
  }
  t('the leaf missing', q => { delete q.leaf; });
  t('leaf.key and leaf.next swapped', q => { [q.leaf.key, q.leaf.next] = [q.leaf.next, q.leaf.key]; });
  const height = parseInt(d.slice(64), 16);
  t('the digest\'s height one more', q => q, {against: d.slice(0, 64) + (height + 1).toString(16).padStart(2, '0')});
  if (height > 0) t('the digest\'s height one less', q => q, {against: d.slice(0, 64) + (height - 1).toString(16).padStart(2, '0')});
  t('the digest\'s root label, a bit', q => q, {against: flip(d, 10)});
  t('R5, its prefix', q => q, {against: `65${d}032000`});
  t('R5, its flags', q => q, {against: `64${d}072000`});
  t('R5, its key length', q => q, {against: `64${d}031f00`});
  t('R5, a fixed value length', q => q, {against: `64${d}032001`});
  t('R5 cut short', q => q, {against: `64${d}0320`});
  if (/[a-f]/.test(d)) t('the digest in capitals', q => q, {against: d.toUpperCase()});
  t('no digest', q => q, {against: null});
  return out;
}
// A spread of proofs: of each tree size class, present and absent keys, the sentinel leaf and the last leaf.
function sampleProofs() {
  const next = splitmix64(9090n), picks = [];
  const sizes = [1, 2, 3, 4, 7, 50, 600];
  for (const n of sizes) {
    const c = CASES.find(x => x.n === n && x.order === 'ascending') ?? CASES.find(x => x.n === n);
    if (!c) continue;
    const keys = [...c.last.keys()];
    for (const k of [keys[0], keys[keys.length - 1], keys[Number(next() % BigInt(keys.length))]]) picks.push([c, proveKey(c.tree, k)]);
    for (const [, k] of absentKeys(c, 2, next)) picks.push([c, proveKey(c.tree, k)]);
  }
  const r = CASES.find(x => x.order === 'repeats' && x.n > 100), rk = [...r.last.keys()];
  picks.push([r, proveKey(r.tree, rk[3])]);
  const empty = CASES.find(x => x.n === 0);
  picks.push([empty, proveKey(empty.tree, 'ab'.repeat(32))]);
  return picks;
}

test('every tamper is refused with a reason, never thrown: one bit anywhere, another balance or direction, forged totals, the digest\'s height, R5, keys outside the bounds', () => {
  let refused = 0;
  const reasons = new Set();
  for (const [c, p] of sampleProofs()) {
    assert.equal(verifyKeyProof(p, c.digest, p.query_key).valid, true, 'the proof before any tamper');
    for (const [name, q, against, expect] of tampers(p, c.digest)) {
      assert.ok(!util.isDeepStrictEqual(q, p) || against !== c.digest || (expect !== p.query_key && expect !== null), `${name} changes the proof, the digest or the key expected`);
      const v = verifyKeyProof(q, against, expect);
      assert.equal(v.valid, false, `${name} (seed ${c.seed}, ${p.found ? 'present' : 'absent'} key): ${JSON.stringify(v)}`);
      assert.deepEqual(Object.keys(v), ['valid', 'reason']);
      assert.ok(typeof v.reason === 'string' && v.reason.length > 10, name);
      reasons.add(v.reason.replace(/\d+/g, 'N'));
      refused++;
    }
  }
  assert.ok(refused > 1500, `${refused} tampers`);
  // Each rule of the check refuses some tamper (digits read as N).
  for (const rule of [/root label it gives is not the digest's/, /give the root height N, and the digest says N/, /gives the sibling a height below N/,
    /a path that goes left at every node leads to the sentinel leaf/, /a path that goes right at every node leads to the last leaf/,
    /the sentinel leaf is the leftmost, but the path goes right/, /next-leaf key is ff\.\.ff is the rightmost, but the path goes left/,
    /found is false, but query_key does not lie between leaf\.key and leaf\.next/, /found is true, but the leaf holds another key/, /total says "N", the leaf holds N/,
    /leaf\.value is not a total/, /the sentinel leaf \(key N\.\.N\) holds an empty value/, /leaf\.key is not below leaf\.next/, /query_key is a sentinel key/,
    /the proof is for another key/, /RN must be an AvlTree of this construction/, /the digest to check against must be/, /steps\[N\]\.balance is not -N, N or N/,
    /steps\[N\]\.dir is not L or R/, /steps is longer than any path/]) {
    assert.ok([...reasons].some(r => rule.test(r)), `no tamper met ${rule}`);
  }
  // A digest-only tamper leaves the label check to catch it; a height-only one, the height check.
  const [c, p] = sampleProofs().find(([x, q]) => x.n === 600 && q.found);
  const h = c.tree.height;
  assert.match(verifyKeyProof(p, c.digest.slice(0, 64) + (h + 1).toString(16).padStart(2, '0')).reason, new RegExp(`give the root height ${h}, and the digest says ${h + 1}`));
  assert.match(verifyKeyProof(p, flip(c.digest, 0)).reason, /root label it gives is not the digest's/);
});

test('verifyKeyProof never throws, whatever it is given: hostile objects, BigInts, cycles, getters that throw', () => {
  const [c, p] = sampleProofs()[0];
  const cyclic = structuredClone(p); cyclic.self = cyclic; cyclic.steps.push(cyclic);
  const hostile = new Proxy({}, {get: () => { throw new Error('a trap'); }});
  const getter = {protocol: PROOF_PROTOCOL, get query_key() { throw new Error('a getter'); }};
  const throwsOddly = new Proxy({}, {get: () => { throw {get message() { throw new Error('again'); }}; }});   // eslint-disable-line no-throw-literal
  for (const [name, x] of [['null', null], ['undefined', undefined], ['a string', JSON.stringify(p)], ['a number', 5], ['an array', [p]], ['a cycle', cyclic],
    ['a proxy that throws', hostile], ['a getter that throws', getter], ['a throw whose message throws', throwsOddly], ['a BigInt total', {...p, total: 5n}],
    ['a symbol protocol', {...p, protocol: Symbol('x')}], ['steps of BigInts', {...p, steps: p.steps.map(s => ({...s, balance: BigInt(s.balance)}))}]]) {
    let v;
    assert.doesNotThrow(() => { v = verifyKeyProof(x, c.digest); }, name);
    assert.equal(v.valid, false, name);
    assert.equal(typeof v.reason, 'string', name);
  }
  for (const d of [undefined, null, 5, {}, ['a'], 'x'.repeat(66), Symbol('d')]) assert.equal(verifyKeyProof(p, d).valid, false, String(typeof d));
  assert.equal(verifyKeyProof(p).valid, false, 'no digest given');
});

test('proveKey and r5Hex refuse what is not a debt key or not a digest (AvlError); buildTree refuses what digest() refuses, with its words', () => {
  const t = buildTree(RANDOM.rows_cases[1].rows);
  for (const bad of [ZERO, FF, new Uint8Array(32), new Uint8Array(32).fill(0xff), 'AB'.repeat(32), 'ab'.repeat(31), 'ab'.repeat(33), new Uint8Array(31), 5, null, undefined]) {
    assert.throws(() => proveKey(t, bad), e => e instanceof AvlError && e.code === 'invalid_field', String(bad));
  }
  for (const tree of [null, {}, {root: null}, 'tree', []]) assert.throws(() => proveKey(tree, 'ab'.repeat(32)), AvlError);
  assert.deepEqual(proveKey(t, Buffer.from('ab'.repeat(32), 'hex')), proveKey(t, 'ab'.repeat(32)), 'bytes or hex: one proof');
  const odd = insertTree([{key: new Uint8Array(32).fill(7), value: new Uint8Array(3)}]);
  assert.throws(() => proveKey(odd, new Uint8Array(32).fill(7)), e => e instanceof AvlError && /8 bytes/.test(e.message), 'a leaf that holds no u64 total');
  assert.throws(() => proveKey(odd, new Uint8Array(32).fill(9)), AvlError, 'nor bounds one');
  for (const d of ['ab'.repeat(32), 'AB'.repeat(33), 5, null]) assert.throws(() => r5Hex(d), AvlError);
  assert.equal(r5Hex(RANDOM.empty_digest), `64${RANDOM.empty_digest}032000`);
  const rows = RANDOM.rows_cases[2].rows;
  for (const bad of [[...rows, rows[0]], [{...rows[0], total: 2 ** 53}], [{...rows[0], issuer_pubkey: '02'}], 'rows', [null]]) {
    let mine = null, theirs = null;
    try { buildTree(bad); } catch (e) { mine = e; }
    try { digest(bad); } catch (e) { theirs = e; }
    assert.ok(mine instanceof AvlError && theirs instanceof AvlError);
    assert.deepEqual([mine.message, mine.extra], [theirs.message, theirs.extra]);
  }
});

test('proveKey refuses malformed traversal nodes and siblings with AvlError', () => {
  const entry = {key: new Uint8Array(32).fill(0x77), value: u64(1n)}, query = '66'.repeat(32);
  const malformed = [
    ['empty root', t => ({...t, root: {}})],
    ['array root', t => ({...t, root: []})],
    ['missing leaf flag', t => { delete t.root.leaf; }],
    ['non-boolean leaf flag', t => { t.root.leaf = 'false'; }],
    ['missing node key', t => { delete t.root.key; }],
    ['short node key', t => { t.root.key = new Uint8Array(31); }],
    ['non-byte node key', t => { t.root.key = '77'.repeat(32); }],
    ['invalid balance', t => { t.root.balance = 2; }],
    ['non-number balance', t => { t.root.balance = '0'; }],
    ['null path child', t => { t.root.left = null; }],
    ['missing path child', t => { delete t.root.left; }],
    ['null sibling', t => { t.root.right = null; }],
    ['empty sibling', t => { t.root.right = {}; }],
    ['missing sibling label', t => { delete t.root.right.label; }],
    ['uncached sibling label', t => { t.root.right.label = null; }],
    ['short sibling label', t => { t.root.right.label = new Uint8Array(31); }],
    ['non-byte sibling label', t => { t.root.right.label = 'ab'.repeat(32); }],
    ['missing leaf key', t => { delete t.root.left.key; }],
    ['missing leaf next', t => { delete t.root.left.next; }],
    ['short leaf next', t => { t.root.left.next = new Uint8Array(31); }],
    ['missing leaf value', t => { delete t.root.left.value; }],
    ['non-byte leaf value', t => { t.root.left.value = []; }],
    ['leaf outside query bounds', t => { t.root.left.next = new Uint8Array(32).fill(0x55); }],
  ];
  for (const [name, change] of malformed) {
    const tree = insertTree([entry]), changed = change(tree);
    assert.throws(() => proveKey(changed ?? tree, query), e => e instanceof AvlError && e.code === 'invalid_field', name);
  }
});

test('proveKey bounds traversal to 255 steps and refuses cyclic paths with AvlError', () => {
  const entry = {key: new Uint8Array(32).fill(0x77), value: u64(1n)}, query = '66'.repeat(32);
  const deep = insertTree([entry]);
  let root = deep.root.left;
  for (let i = 0; i < 256; i++) root = {...deep.root, left: root};
  assert.throws(() => proveKey({...deep, root}, query), e => e instanceof AvlError && /255/.test(e.message));
  for (const side of ['left', 'right']) {
    const tree = insertTree([entry]);
    tree.root[side] = tree.root;
    assert.throws(() => proveKey(tree, side === 'left' ? query : '88'.repeat(32)), AvlError, `${side} cycle`);
  }
});

test('the page\'s verifyKeyProof (public/verify.js) gives lib/avl.mjs\'s answer to every proof and tamper, word for word', () => {
  let compared = 0;
  for (const [c, p] of sampleProofs()) {
    assert.deepEqual(V.verifyKeyProof(p, c.digest, p.query_key), verifyKeyProof(p, c.digest, p.query_key));
    assert.deepEqual(V.verifyKeyProof(p, r5Hex(c.digest)), verifyKeyProof(p, r5Hex(c.digest)));
    for (const [name, q, against, expect] of tampers(p, c.digest)) {
      assert.deepEqual(V.verifyKeyProof(q, against, expect), verifyKeyProof(q, against, expect), name);
      compared++;
    }
  }
  assert.ok(compared > 1500);
  // And the debt keys: the page's are the server's (the Rust crates', avl-random.json).
  for (const d of RANDOM.debt_keys) assert.equal(V.debtKeyHex(d.issuer_pubkey, d.recipient_pubkey, d.denomination), d.debt_key);
  assert.equal(V.debtKeyHex('02', RANDOM.debt_keys[0].recipient_pubkey, 'erg'), null);
  assert.equal(V.r5Of(RANDOM.empty_digest), r5Hex(RANDOM.empty_digest));
});

// ---------- the route ----------

const NFT = 'ce'.repeat(32), BOX = 'b0'.repeat(32), PIN = 'cd'.repeat(32), TOKEN = `token:${'7a'.repeat(32)}`, HOUR = 3600e3;
const CAPS = {tracker: 'basis', build: 'valun-circulating-credit/4', pure_credit: false, reserved_ms: [995, 996, 997, 998, 999],
  anchored_netting: {version: 1, authorization_floor: true, fresh_blocks: 1440, keepalive_blocks: 720},
  bound_notes: {ms: 997, version: 3, max_age_ms: 3600000, prior_ack: 'basis/prior-ack/1'}, bound_only_edges: true,
  novation: {max_age_ms: 3600000, transfer: {ms: 999, version: 4, signatures: ['issuer_from', 'issuer_to', 'from_recipient_prior', 'from_recipient', 'from_recipient_to', 'to_recipient_prior', 'to_recipient'], prior_ack: 'basis/prior-ack/1'},
    setoff: {ms: 998, version: 3, max_edges: 64, per_edge_timestamps: true, signatures_per_edge: ['issuer', 'recipient']}}, onchain_edges: 0, novations_disabled_reason: null};
const pubkey = () => `0${2 + (crypto.randomBytes(1)[0] & 1)}${crypto.randomBytes(32).toString('hex')}`;

// A Pilot over a stand-in tracker whose notes and state a test sets: note(I, R, total, {denomination, redeemed,
// committed}) writes I's note to R as GET /notes gives it (committed: its confirmed_total_debt, absent when not given);
// state(s) is GET /tracker/state. person() adds an active participant whose owner published its card.
function stubWorld({publicCacheMs} = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'valun-avl-proof-')); dirs.push(dir);
  const notes = new Map(), clock = {t: Date.parse('2026-11-29T15:00:00.000Z')};
  let st = null, ts = 1_000_000;
  const basis = {nft: NFT, denomination: 'erg', capabilities: async () => CAPS, verify: async () => true, note: async (i, r) => notes.get(`${i}>${r}|erg`) ?? null,
    allNotes: async () => [...notes.values()].map(n => structuredClone(n)), trackerState: async () => st};
  const pilot = new Pilot({store: new PilotStore(dir), basis, now: () => clock.t, circulation: 'off', trackerCaps: CAPS, trackerSha256: PIN, trackerPins: [PIN], log: () => {}});
  const person = (handle, {pastKeys = [], card = true} = {}) => {
    const p = {id: `vp_${crypto.randomBytes(6).toString('hex')}`, handle, display_name: handle, operator: 'test operator', about: '', services: '', pubkey: pubkey(), status: 'active',
      created_at: new Date(clock.t).toISOString(), owner_token_hash: 'aa'.repeat(32), agent_token_hash: 'bb'.repeat(32), enrollment: null,
      mandate: {...DEFAULT_MANDATE, max_issue_per_deal: 500, max_issue_outstanding: 4000, approve_above: 1000, expires_at: new Date(clock.t + 7 * 864e5).toISOString(), public_card: card},
      mandate_version: 1, past_pubkeys: pastKeys.map(k => ({pubkey: k, registered_at: null, revoked_at: null})), last_seen_agent: null, last_seen_owner: null};
    pilot.s.participants[p.id] = p;
    return p;
  };
  const note = (I, R, total, {denomination = 'erg', redeemed = '0', committed} = {}) => {
    const issuer = typeof I === 'string' ? I : I.pubkey, recipient = typeof R === 'string' ? R : R.pubkey;
    notes.set(`${issuer}>${recipient}|${denomination}`, {issuer_pubkey: issuer, recipient_pubkey: recipient, amount_collected: String(total), amount_redeemed: String(redeemed),
      timestamp: (ts += 1000), signature: `02${'11'.repeat(64)}`, denomination,
      ...(committed === undefined ? {} : {confirmation: {status: committed === String(total) ? 'confirmed' : 'local_only', confirmed_total_debt: committed}})});
  };
  const rows = (pick = n => n.amount_collected) => [...notes.values()].filter(n => pick(n) !== null && pick(n) !== undefined)
    .map(n => ({issuer_pubkey: n.issuer_pubkey, recipient_pubkey: n.recipient_pubkey, denomination: n.denomination, total: pick(n)}));
  return {pilot, notes, clock, person, note, rows, state: s => { st = s; }, publicCacheMs};
}
async function serve(pilot, cfg = {}) {
  const server = http.createServer(createHandler({service: {}, mcp: {}, cfg: {}, publicDir: 'public',
    pilotRoutes: createPilotRoutes({pilot, cfg: {pilotRateLimitPerMinute: 1e6, pilotReadLimitPerMinute: 1e6, ...cfg}})}));
  await new Promise(r => server.listen(0, '127.0.0.1', r)); servers.push(server);
  const base = `http://127.0.0.1:${server.address().port}`;
  return async (p, {method = 'GET'} = {}) => {
    const r = await fetch(base + p, {method});
    const text = await r.text();
    return {status: r.status, text, body: text && /json/.test(r.headers.get('content-type') || '') ? JSON.parse(text) : null, headers: r.headers};
  };
}
// Each edge: its debt key is the note's, its proof verifies against tree_digest and r5_hex for that key, and its
// recorded_total is what the proof shows.
function checkEdges(a) {
  for (const e of a.edges) {
    assert.equal(e.debt_key, hex(debtKey(e.issuer_pubkey, e.recipient_pubkey, a.denomination)));
    for (const against of [a.tree_digest, a.r5_hex]) {
      const v = verifyKeyProof(e.avl_proof, against, e.debt_key);
      assert.equal(v.valid, true, JSON.stringify(v));
      assert.equal(v.found ? v.total : null, e.recorded_total);
    }
  }
}

test('GET /card?proof=1 (or proof=true): the card as it was, and anchor_proof; any other proof= is 400 invalid_field; without proof= nothing changes', async () => {
  const w = stubWorld(), {pilot, person, note} = w;
  const amy = person('amy-proof'), bob = person('bob-proof'), cy = person('cy-proof'), shy = person('shy-proof', {card: false});
  note(amy, bob, 1500); note(cy, amy, 250); note(bob, cy, 70);
  const call = await serve(pilot);
  const plain = await call(`/pilot/v1/participants/${amy.id}/card`);
  assert.equal(plain.status, 200);
  assert.deepEqual(Object.keys(plain.body), ['card', 'network', 'unit', 'agent', 'mandate', 'room', 'backing', 'record', 'card_hash', 'card_commitment', 'check', 'page', 'tracker_commitment']);
  assert.deepEqual(plain.body, JSON.parse(JSON.stringify(await budgetCard(pilot, amy))), 'without proof= the card is budgetCard\'s, as before');
  assert.equal((await call(`/pilot/v1/participants/${amy.id}/card?other=1`)).status, 200, 'other parameters are ignored, as before');
  for (const q of ['proof=1', 'proof=true']) {
    const r = await call(`/pilot/v1/participants/${amy.id}/card?${q}`);
    assert.equal(r.status, 200, q);
    const {anchor_proof: a, ...card} = r.body;
    assert.deepEqual({...card, room: {...card.room, as_of: null}}, {...plain.body, room: {...plain.body.room, as_of: null}}, `${q}: the card's own fields, unchanged`);
    assert.deepEqual(Object.keys(a), ['protocol', 'construction', 'proof_protocol', 'tracker_nft_id', 'denomination', 'tree', 'tree_digest', 'r5_hex', 'note_count',
      'chain_anchor', 'agent_pubkeys', 'edges', 'read_at', 'what_this_means', 'card_state_hash']);
    assert.equal(a.card_state_hash, card.card_commitment.state_hash, `${q}: the anchor proof names the card's state`);
    assert.deepEqual([a.protocol, a.construction, a.proof_protocol, a.tracker_nft_id, a.denomination], [CARD_PROOF_PROTOCOL, 'basis-avl/1', PROOF_PROTOCOL, NFT, 'erg']);
    assert.equal(r.text.includes(bob.handle) || r.text.includes(bob.id), false, 'keys only: no counterparty is named');
  }
  for (const q of ['proof=0', 'proof=', 'proof=yes', 'proof=TRUE', 'proof=1&proof=1', 'proof=1&proof=true', 'proof=2']) {
    const r = await call(`/pilot/v1/participants/${amy.id}/card?${q}`);
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_field'], q);
    assert.match(r.body.message, /proof must be 1 or true/);
  }
  assert.equal((await call(`/pilot/v1/participants/${shy.id}/card?proof=1`)).body.error, 'card_not_public', 'an unpublished card first');
  assert.equal((await call(`/pilot/v1/participants/${shy.id}/card?proof=2`)).body.error, 'card_not_public');
  assert.equal((await call('/pilot/v1/participants/vp_000000000000/card?proof=1')).status, 404);
  const head = await call(`/pilot/v1/participants/${amy.id}/card?proof=1`, {method: 'HEAD'});
  assert.deepEqual([head.status, head.text], [200, '']);
  assert.ok(Number(head.headers.get('content-length')) > 1000);
  // parseCardProof alone.
  assert.equal(parseCardProof(new URLSearchParams('')), false);
  assert.equal(parseCardProof(new URLSearchParams('proof=true')), true);
  assert.throws(() => parseCardProof(new URLSearchParams('proof=on')), e => e.code === 'invalid_field' && e.status === 400);
});

test('no box named: the proofs are against the live tree, every note of every denomination; edges are the agent\'s notes in the network\'s denomination, under each of its keys', async () => {
  const w = stubWorld(), {pilot, person, note, rows} = w;
  const old = pubkey(), amy = person('amy-keys', {pastKeys: [old]}), bob = person('bob-keys'), cy = person('cy-keys');
  note(amy, bob, 1500, {redeemed: '200'}); note(cy, amy, 250); note(old, cy, 90, {redeemed: '120'}); note(bob, old, 40);
  note(bob, cy, 70); note(amy, cy, 5, {denomination: TOKEN});     // not the agent's (bob, cy), and another denomination
  const a = await anchorProof(pilot, amy);
  assert.deepEqual([a.tree, a.tree_digest, a.note_count], ['live', digest(rows()), 6], 'the tree: all six notes, both denominations');
  assert.equal(a.r5_hex, r5Hex(a.tree_digest));
  assert.deepEqual(a.chain_anchor, {on_chain: false, confirmed_box_id: null, confirmed_height: null, confirmed_digest: null, matches_confirmed_box: null,
    live_digest: a.tree_digest, live_matches_confirmed_box: null, pending_tx_id: null});
  assert.deepEqual(a.agent_pubkeys, [amy.pubkey, old]);
  assert.match(a.what_this_means, /anchors nothing on a chain/);
  const owes = a.edges.filter(e => e.direction === 'owes'), holds = a.edges.filter(e => e.direction === 'holds');
  assert.deepEqual(owes.map(e => [e.issuer_pubkey, e.recipient_pubkey]).sort(), [[amy.pubkey, bob.pubkey], [old, cy.pubkey]].sort());
  assert.deepEqual(holds.map(e => [e.issuer_pubkey, e.recipient_pubkey]).sort(), [[bob.pubkey, old], [cy.pubkey, amy.pubkey]].sort());
  assert.deepEqual(a.edges.map(e => e.direction), ['owes', 'owes', 'holds', 'holds'], 'what it owes first');
  for (const group of [owes, holds]) assert.deepEqual(group.map(e => e.debt_key), group.map(e => e.debt_key).sort(), 'then by debt key');
  const toBob = a.edges.find(e => e.recipient_pubkey === bob.pubkey), toCy = a.edges.find(e => e.issuer_pubkey === old);
  assert.deepEqual([toBob.recorded_total, toBob.live_total, toBob.redeemed_total, toBob.outstanding], ['1500', '1500', '200', '1300']);
  assert.deepEqual([toCy.recorded_total, toCy.redeemed_total, toCy.outstanding], ['90', '120', '0'], 'outstanding never below 0');
  checkEdges(a);
  assert.ok(a.edges.every(e => e.avl_proof.found));
  // Totals above 2^53 stay exact: the tracker's digits, read with exact amounts.
  note(amy, bob, '18446744073709551615');
  const big = await anchorProof(pilot, amy);
  assert.equal(big.edges.find(e => e.recipient_pubkey === bob.pubkey).recorded_total, '18446744073709551615');
  checkEdges(big);
});

test('the tree a card proves against: the confirmed box\'s when the live notes or the tracker\'s committed records rebuild its digest, else the live tree; never a match that is not a digest equality', async () => {
  const w = stubWorld(), {pilot, person, note, rows, state} = w;
  const amy = person('amy-anchor'), bob = person('bob-anchor'), cy = person('cy-anchor');
  note(amy, bob, 1500, {committed: '1500'}); note(cy, amy, 250, {committed: '250'}); note(bob, cy, 70, {committed: '70'});
  // Anchored: the box commits the live notes.
  state({confirmed_box_id: BOX, confirmed_height: 650001, confirmed_digest: digest(rows()), local_digest: digest(rows()), pending_tx_id: null});
  let a = await anchorProof(pilot, amy);
  assert.deepEqual([a.tree, a.chain_anchor.matches_confirmed_box, a.chain_anchor.live_matches_confirmed_box, a.chain_anchor.confirmed_box_id, a.chain_anchor.confirmed_height],
    ['committed', true, true, BOX, 650001]);
  assert.equal(a.tree_digest, a.chain_anchor.confirmed_digest);
  assert.doesNotMatch(a.what_this_means, /changed since that box/);
  checkEdges(a);
  // Writes since the box: a total raised and a new note. The committed records still rebuild the box's digest.
  const boxDigest = digest(rows());
  note(amy, bob, 1800, {committed: '1500'});
  const dee = person('dee-anchor');
  note(amy, dee, 40, {committed: null});
  state({confirmed_box_id: BOX, confirmed_height: 650001, confirmed_digest: boxDigest, local_digest: digest(rows()), pending_tx_id: 'ad'.repeat(32)});
  a = await anchorProof(pilot, amy);
  assert.deepEqual([a.tree, a.tree_digest, a.note_count, a.chain_anchor.matches_confirmed_box, a.chain_anchor.live_matches_confirmed_box, a.chain_anchor.pending_tx_id],
    ['committed', boxDigest, 3, true, false, 'ad'.repeat(32)]);
  assert.equal(a.chain_anchor.live_digest, digest(rows()));
  assert.match(a.what_this_means, /changed since that box/);
  const toBob = a.edges.find(e => e.recipient_pubkey === bob.pubkey), toDee = a.edges.find(e => e.recipient_pubkey === dee.pubkey);
  assert.deepEqual([toBob.recorded_total, toBob.live_total], ['1500', '1800'], 'the total the box commits, and the live one beside it');
  assert.deepEqual([toDee.recorded_total, toDee.live_total, toDee.avl_proof.found], [null, '40', false], 'a note no box commits yet: shown absent from the box\'s tree');
  checkEdges(a);
  // The tracker's records rebuild nothing the box commits (tracker v4.4's races): the live tree, and no match.
  note(cy, amy, 250, {committed: '999'});
  a = await anchorProof(pilot, amy);
  assert.deepEqual([a.tree, a.tree_digest, a.chain_anchor.matches_confirmed_box, a.chain_anchor.confirmed_digest], ['live', digest(rows()), false, boxDigest]);
  assert.match(a.what_this_means, /No confirmed tracker box commits this tree/);
  checkEdges(a);
  // Records the tracker does not give (no confirmed_total_debt): the live tree.
  for (const n of w.notes.values()) delete n.confirmation;
  a = await anchorProof(pilot, amy);
  assert.deepEqual([a.tree, a.chain_anchor.matches_confirmed_box], ['live', false]);
  // A tracker state that cannot be read: the live tree, nothing said of a box.
  w.pilot.basis.trackerState = async () => { throw new Error('the tracker is down'); };
  a = await anchorProof(pilot, amy);
  assert.deepEqual([a.tree, a.chain_anchor.confirmed_digest, a.chain_anchor.matches_confirmed_box], ['live', null, null]);
});

test('the card and its proof are cached apart: proof=1 right after the card still carries its anchor proof', async () => {
  const w = stubWorld(), {pilot, person, note} = w;
  const amy = person('amy-cache'), bob = person('bob-cache');
  note(amy, bob, 5);
  const call = await serve(pilot, {publicCacheMs: 60_000});
  assert.equal(Object.hasOwn((await call(`/pilot/v1/participants/${amy.id}/card`)).body, 'anchor_proof'), false);
  assert.equal((await call(`/pilot/v1/participants/${amy.id}/card?proof=1`)).body.anchor_proof.protocol, CARD_PROOF_PROTOCOL);
  assert.equal(Object.hasOwn((await call(`/pilot/v1/participants/${amy.id}/card`)).body, 'anchor_proof'), false);
});

// ---------- /verify ----------

// A world with real signatures (test/fixtures/verify-world.mjs), served over HTTP: ana-studio owes bo-relay and cy-maker,
// holds g-underwriter's note; the box confirms; then a note to dee-press no box commits yet.
async function servedCard() {
  const w = verifyWorld(); worlds.push(w);
  const [ana, bo, cy, g, dee] = ['ana-served', 'bo-served', 'cy-served', 'g-served', 'dee-served'].map(w.person);
  await w.issue(ana, bo, 300); await w.issue(ana, cy, 120); await w.issue(g, ana, 60); await w.issue(cy, dee, 75);
  w.anchorNow();
  await w.issue(ana, dee, 40);
  w.pilot.setMandate(ana, {public_card: true});
  const call = await serve(w.pilot);
  const r = await call(`/pilot/v1/participants/${ana.id}/card?proof=1`);
  assert.equal(r.status, 200);
  return {w, ana, card: r.body, text: r.text};
}
const idsOf = result => result.checks.map(c => c.id);

test('/verify checks a card the server served: every hash, debt key and proof; a tampered total, label, mandate, debt key or R5 fails the check it breaks', async () => {
  const realFetch = globalThis.fetch, {card, text} = await servedCard();
  let reads = 0;
  globalThis.fetch = async () => { reads++; throw new Error('no network'); };
  try {
    const a = card.anchor_proof;
    assert.deepEqual([a.tree, a.chain_anchor.matches_confirmed_box, a.chain_anchor.live_matches_confirmed_box, a.edges.length], ['committed', true, false, 4]);
    const full = await V.verifyCardProof(text);
    assert.deepEqual([full.ok, full.kind, full.passed, full.total, full.failed], [true, 'card', 13, 13, []]);
    assert.deepEqual(idsOf(full), ['card_protocol', 'card_fields', 'card_hash', 'card_state', 'r5', 'anchor_claim', 'card_state_bound', 'debt_keys', 'edge_sides', 'edge-0', 'edge-1', 'edge-2', 'edge-3']);
    assert.deepEqual([...new Set(full.checks.map(c => c.group))], V.CARD_GROUPS.map(g => g.id));
    const absent = full.checks.find(c => /Not in this tree/.test(c.detail));
    assert.ok(absent && /Owes 40 to/.test(absent.title), 'the note after the box: proved absent from it, its live total the server\'s word');
    assert.equal(V.anchorOf(full).state, 'committed');
    assert.equal(V.anchorOf(full).ahead, 1);
    assert.equal(V.anchorOf(full).r5, a.r5_hex);

    const failedBy = async (change, opts) => { const c = structuredClone(card); change(c); return (await V.verifyCardProof(c, opts)).failed; };
    const held = a.edges.findIndex(e => e.recorded_total === '300');
    const forged = V.tamperNoteTotal(card);
    assert.equal(forged.change.from, '300');
    assert.deepEqual((await V.verifyCardProof(forged.card)).failed, [`edge-${held}`], 'a total forged everywhere: only its labels tell');
    assert.match((await V.verifyCardProof(forged.card)).checks.find(c => c.id === `edge-${held}`).detail, /root label it gives is not the digest's/);
    const relabel = V.tamperProofLabel(card);
    assert.deepEqual((await V.verifyCardProof(relabel.card)).failed, [`edge-${Number(/edges\[(\d+)\]/.exec(relabel.change.path)[1])}`]);
    assert.deepEqual(await failedBy(c => { c.anchor_proof.edges[held].recorded_total = '301'; }), [`edge-${held}`], 'the total on the card alone');
    assert.deepEqual(await failedBy(c => { c.mandate.per_deal += 1; }), ['card_hash', 'card_state']);
    assert.deepEqual(await failedBy(c => { c.anchor_proof.edges[0].debt_key = 'ab'.repeat(32); }), ['debt_keys'], 'the stated key alone: its proof is still for the note\'s own key');
    // The note's keys changed (and its stated key with them): its proof, for the note it was, no longer proves this one.
    assert.deepEqual(await failedBy(c => { c.anchor_proof.edges[0].recipient_pubkey = c.anchor_proof.edges[1].recipient_pubkey; }), ['debt_keys', 'edge-0']);
    assert.deepEqual(await failedBy(c => {
      const [e0, e1] = c.anchor_proof.edges;
      e0.recipient_pubkey = e1.recipient_pubkey; e0.debt_key = e1.debt_key; e0.avl_proof = structuredClone(e1.avl_proof); e0.recorded_total = e1.recorded_total;
    }), ['edge_sides'], 'another note\'s key and proof in its place: listed twice');
    assert.deepEqual(await failedBy(c => {
      const e0 = c.anchor_proof.edges[0], e1 = c.anchor_proof.edges[1];
      e0.debt_key = e1.debt_key; e0.avl_proof = structuredClone(e1.avl_proof); e0.recorded_total = e1.recorded_total; c.anchor_proof.edges.splice(1, 1);
    }), ['debt_keys', 'edge-0'], 'another note\'s proof under this note\'s keys: refused on its own row');
    assert.deepEqual(await failedBy(c => { c.anchor_proof.r5_hex = `65${c.anchor_proof.r5_hex.slice(2)}`; }), ['r5']);
    assert.deepEqual(await failedBy(c => { c.anchor_proof.tree_digest = flip(c.anchor_proof.tree_digest, 3); }), ['r5', 'anchor_claim', 'edge-0', 'edge-1', 'edge-2', 'edge-3']);
    assert.deepEqual(await failedBy(c => { c.anchor_proof.chain_anchor.matches_confirmed_box = false; }), ['anchor_claim']);
    assert.deepEqual(await failedBy(c => { c.anchor_proof.edges[0].direction = c.anchor_proof.edges[0].direction === 'owes' ? 'holds' : 'owes'; }), ['edge_sides']);
    assert.deepEqual(await failedBy(c => { c.anchor_proof.edges.push(structuredClone(c.anchor_proof.edges[0])); }), ['edge_sides']);
    assert.deepEqual(await failedBy(c => { c.anchor_proof.protocol = 'valun-card-proof/2'; }), ['card_protocol']);
    assert.deepEqual(await failedBy(c => { c.anchor_proof.agent_pubkeys = []; }), ['edge_sides']);
    assert.deepEqual(await failedBy(c => { c.anchor_proof.agent_pubkeys = ['02']; }), ['card_fields', 'edge_sides']);

    // R5 a reader read on its own chain source: what the proofs are checked against, then.
    const right = await V.verifyCardProof(card, {anchor: ` 0x${a.r5_hex.toUpperCase()} `});
    assert.deepEqual([right.ok, right.total, right.checks.find(c => c.id === 'chain_r5').status], [true, full.total + 1, 'pass']);
    const other = await V.verifyCardProof(card, {anchor: r5Hex(a.chain_anchor.live_digest)});
    assert.deepEqual(other.failed, ['chain_r5', 'edge-0', 'edge-1', 'edge-2', 'edge-3'], 'the live tree\'s R5 is not the tree these proofs are for');
    assert.match((await V.verifyCardProof(card, {anchor: '64abc'})).error, /R5 entered cannot be checked against/);
    // One proof alone needs a digest; with one it is checked.
    const one = a.edges[held].avl_proof;
    assert.match((await V.verifyCardProof(JSON.stringify(one))).error, /names no digest of its own/);
    assert.deepEqual([(await V.verifyCardProof(one, {anchor: a.r5_hex})).ok, (await V.verifyCardProof(one, {anchor: a.chain_anchor.live_digest})).ok], [true, false]);
    // What it refuses to read.
    for (const [input, re] of [['{"card": 1, "card": 2}', /appears twice/], ['[1]', /one JSON object/], ['nope', /not readable JSON/], [JSON.stringify(V.SPECIMEN), /note receipt/],
      [JSON.stringify({...card, anchor_proof: undefined}), /read it with \?proof=1/], [JSON.stringify({hello: 1}), /neither a budget card/]]) {
      assert.match((await V.verifyCardProof(input)).error, re, input.slice(0, 40));
    }
  } finally { globalThis.fetch = realFetch; }
  assert.equal(reads, 0, 'no fetch');
});

test('a card whose tree no confirmed box commits yet is checked as pending the next anchor; one with no note has nothing to check', async () => {
  const w = stubWorld(), {pilot, person, note, rows, state} = w;
  const amy = person('amy-pending'), bob = person('bob-pending'), lone = person('lone-pending');
  note(amy, bob, 10, {committed: '10'});
  state({confirmed_box_id: BOX, confirmed_height: 650002, confirmed_digest: digest(rows()), local_digest: digest(rows()), pending_tx_id: null});
  note(amy, bob, 12, {committed: '13'});          // the records rebuild nothing the box commits: the live tree
  const card = JSON.parse(JSON.stringify(await budgetCardProof(pilot, amy))), a = card.anchor_proof;
  assert.equal(a.tree, 'live');
  const r = await V.verifyCardProof(card);
  assert.equal(r.ok, true, JSON.stringify(r.checks.filter(c => c.status !== 'pass')));
  assert.equal(V.anchorOf(r).state, 'pending');
  assert.match(r.checks.find(c => c.id === 'anchor_claim').detail, /no confirmed tracker box commits this tree yet/);
  const empty = JSON.parse(JSON.stringify(await budgetCardProof(pilot, lone)));
  const e = await V.verifyCardProof(empty);
  assert.deepEqual([e.ok, e.failed, e.checks.find(c => c.id === 'edges').status], [false, ['edges'], 'missing']);
});

test('the specimen card is the server\'s own (scripts/build-verify-specimen.mjs) and checks 13 of 13, its note after the box shown absent', async () => {
  const s = await buildSpecimen();
  assert.deepEqual(JSON.parse(JSON.stringify(s.card)), V.CARD_SPECIMEN, 'public/verify.js holds what the server makes (node scripts/build-verify-specimen.mjs)');
  assert.equal(Object.hasOwn(V.CARD_SPECIMEN, 'check') || Object.hasOwn(V.CARD_SPECIMEN, 'page'), false, 'its two links are left out');
  const r = await V.verifyCardProof(V.CARD_SPECIMEN);
  assert.deepEqual([r.ok, r.passed, r.total], [true, 13, 13]);
  assert.equal(V.CARD_SPECIMEN.anchor_proof.edges.filter(e => !e.avl_proof.found).length, 1);
  assert.equal(V.anchorOf(r).specimen, true);
});

// The brief's words (test/verify-page.test.mjs), over everything the card checker writes on the page.
const BANNED = /\b(trustless|decentralized|revolutionize\w*|limitless|guaranteed|risk[- ]free|seamless\w*|final settlement|final|partners?|users?|community|settled|circles?|credits)\b|\bmoney\b/i;
const voice = (text, what) => {
  const found = BANNED.exec(text.replace(/no monetary value/gi, ''));
  assert.equal(found, null, `${what}: "${found?.[0]}" in …${found ? text.slice(Math.max(0, found.index - 60), found.index + 60) : ''}…`);
};

test('the page: the card checker loads the sample, shows each tamper in red, takes R5 and a card pasted in the receipt box, and asks nothing of any server', async () => {
  const html = fs.readFileSync(path.join(root, 'public', 'verify.html'), 'utf8'), js = fs.readFileSync(path.join(root, 'public', 'verify.js'), 'utf8');
  const body = readBody(html), reads = [];
  const document = runNetworkPage(js, body, async url => { reads.push(url); throw new Error('no network'); },
    {globals: {crypto: globalThis.crypto, TextEncoder, structuredClone, navigator: {clipboard: {writeText: async () => {}}}, setTimeout: () => 0}});
  const $ = id => document.getElementById(id);
  const text = id => $(id).textContent.replace(/\s+/g, ' ').trim();
  const until = async (id, re) => {
    for (const end = Date.now() + 10000; Date.now() < end; await new Promise(r => setTimeout(r, 10))) if (re.test(text(id))) return;
    assert.fail(`#${id} never read ${re}: "${text(id)}"`);
  };
  const rows = () => body.querySelectorAll('#card-checks li.vf-check');
  await until('verdict', /20 of 20 checks pass/);
  assert.equal(rows().length, 0, 'nothing is checked in the card section until asked');
  assert.equal($('card-anchor').hidden, true);

  $('card-load').click();
  await until('card-verdict', /13 of 13 checks pass/);
  assert.equal(rows().length, 13);
  assert.ok(rows().every(r => r.classList.contains('pass')));
  assert.equal($('card-anchor').hidden, false);
  assert.match(text('card-anchor-state'), /✓ Anchored The server says confirmed tracker box b17304e8…cb83 commits this tree\. 1 note pending the next anchor/);
  assert.equal(text('card-r5-hex'), V.CARD_SPECIMEN.anchor_proof.r5_hex);
  assert.equal(text('card-box-cmd'), `curl -s http://127.0.0.1:9052/utxo/byId/${V.CARD_SPECIMEN.anchor_proof.chain_anchor.confirmed_box_id}`);
  assert.match(text('card-box-say'), /made-up box id/);
  assert.match(text('card-said'), /Agent ?ana-studio \(vp_[0-9a-f]{12}\)/);
  assert.match(text('card-checks'), /Owes 250 to cy-maker/);
  assert.match(text('card-checks'), /Holds 60 from g-underwriter/);
  assert.match(text('card-checks'), /Owes 40 to dee-press.*Not in this tree/);
  const words = [body.textContent];

  $('card-tamper-total').click();
  await until('card-verdict', /1 of 13 checks fail/);
  assert.match(text('card-change'), /One value changed, on line \d+: anchor_proof\.edges\[\d\]: its total, its proof’s total and leaf value from 250 to 251/);
  assert.deepEqual(rows().filter(r => r.classList.contains('fail')).map(r => r.id), ['card-check-edge-2']);
  assert.deepEqual(body.querySelectorAll('#card-verdict-failed a').map(a => a.getAttribute('href')), ['#card-check-edge-2']);
  words.push(body.textContent);
  $('card-tamper-proof').click();
  await until('card-verdict', /1 of 13 checks fail/);
  assert.match(text('card-change'), /steps\[0\]\.sibling/);
  assert.match($('card-json').value, /"recorded_total": "250"/, 'each tamper starts from the card loaded, one change only');

  // R5 entered: each proof is checked against it.
  $('card-load').click();
  await until('card-verdict', /13 of 13/);
  $('card-r5').value = V.CARD_SPECIMEN.anchor_proof.r5_hex;
  $('card-r5').dispatch('input');
  await until('card-verdict', /14 of 14 checks pass/);
  assert.match(text('card-verdict-failed'), /against the R5 you entered/);
  $('card-r5').value = `64${'ab'.repeat(33)}032000`;
  $('card-r5').dispatch('input');
  await until('card-verdict', /5 of 14 checks fail/);
  $('card-r5').value = '64ab';
  $('card-r5').dispatch('input');
  assert.match(text('card-r5-say'), /74 hex characters/);
  $('card-r5').value = '';
  $('card-r5').dispatch('input');
  await until('card-verdict', /13 of 13 checks pass/);
  words.push(body.textContent);

  // A card pasted in the receipt box is checked in the card section; the receipt's checks stay as they were.
  const {card} = await servedCard();
  $('receipt-json').value = JSON.stringify(card);
  $('verify-pasted').click();
  await until('card-verdict', /13 of 13 checks pass/);
  assert.match(text('change'), /budget card or an AVL\+ proof, not a note receipt/);
  assert.match(text('verdict'), /20 of 20 checks pass/);
  assert.equal($('card-json').value, JSON.stringify(card));
  // Pasted straight in, with a key's proof broken.
  const broken = structuredClone(card);
  broken.anchor_proof.edges[1].avl_proof.steps[0].balance = 2;
  $('card-json').value = JSON.stringify(broken);
  $('card-verify').click();
  await until('card-verdict', /1 of 13 checks fail/);
  assert.match(text('card-check-edge-1'), /steps\[0\]\.balance is not -1, 0 or 1/);
  $('card-json').value = '{"anchor_proof": {}, "anchor_proof": {}}';
  $('card-verify').click();
  await until('card-verdict', /not a card the page can check/);
  words.push(body.textContent, ...body.querySelectorAll('*').flatMap(e => ['aria-label', 'title'].map(k => e.getAttribute(k) ?? '')));
  for (const w of words) voice(w, 'the card checker on the page');
  assert.match(text('net-count'), /made 0 network requests/);
  assert.deepEqual(reads, []);
});
