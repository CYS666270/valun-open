import assert from 'node:assert/strict';
import {test} from 'node:test';
import {avl, blake2b256, bytesToHex, hexToBytes} from '../src/index.js';
import {PARITY} from './agent-world.js';

const key = n => n.toString(16).padStart(64, '0');
const value = n => hexToBytes(BigInt(n).toString(16).padStart(16, '0'));
const entry = n => ({key: hexToBytes(key(n)), value: value(n)});
const {insertTree, buildTree, proveKey, verifyKeyProof, r5Hex} = avl;

function folded(proof) {
  const l = proof.leaf;
  let label = blake2b256(Uint8Array.of(0), hexToBytes(l.key), hexToBytes(l.value), hexToBytes(l.next)), height = 0;
  for (const s of proof.steps) {
    const left = s.dir === 'L', sibling = hexToBytes(s.sibling);
    const hl = left ? height : height - s.balance, hr = left ? height + s.balance : height;
    height = 1 + Math.max(hl, hr);
    label = blake2b256(Uint8Array.of(1, s.balance & 255), left ? label : sibling, left ? sibling : label);
  }
  return bytesToHex(label) + height.toString(16).padStart(2, '0');
}

test('AVL proof constants and strict R5 encoding', () => {
  assert.equal(avl.PROOF_PROTOCOL, 'valun-avl-proof/1');
  assert.equal(avl.R5_PREFIX, '64');
  assert.equal(avl.R5_SUFFIX, '032000');
  const d = avl.digest([]);
  assert.equal(r5Hex(d), `64${d}032000`);
  for (const bad of [null, 4, d.toUpperCase(), d + '00', d.slice(2), ' ' + d, d + '\n']) assert.throws(() => r5Hex(bad), avl.AvlError);
});

test('buildTree preserves note validation, sorting, exact totals and digest', () => {
  const rows = [1, 2, 3, 4, 5].map(n => ({issuer_pubkey: `02${key(n)}`, recipient_pubkey: `03${key(9)}`, total: String(n)}));
  rows[2].total = '18446744073709551615';
  const tree = buildTree(rows);
  assert.equal(tree.digest, avl.digest([...rows].reverse()));
  assert.equal(tree.height, parseInt(tree.digest.slice(64), 16));
  assert.equal(tree.size, rows.length);
  for (const row of rows) {
    const q = avl.debtKey(row.issuer_pubkey, row.recipient_pubkey);
    const p = proveKey(tree, q), result = verifyKeyProof(p, r5Hex(tree.digest), bytesToHex(q));
    assert.deepEqual(result, {valid: true, found: true, query_key: bytesToHex(q), total: row.total, digest: tree.digest, height: tree.height});
  }
  assert.throws(() => buildTree([rows[0], rows[0]]), avl.AvlError);
  assert.throws(() => buildTree([{...rows[0], total: 2 ** 53}]), avl.AvlError);
  for (const bad of [{...rows[0], issuer_pubkey: rows[0].issuer_pubkey + '\n'},
    {...rows[0], recipient_pubkey: rows[0].recipient_pubkey + '\n'}, {...rows[0], denomination: 'erg\n'},
    {...rows[0], denomination: 'token:' + 'ab'.repeat(32) + '\n'}, {...rows[0], total: '5\n'}]) {
    assert.throws(() => buildTree([bad]), avl.AvlError);
    assert.throws(() => avl.digest([bad]), avl.AvlError);
  }
  assert.throws(() => avl.debtKey(rows[0].issuer_pubkey, rows[0].recipient_pubkey, 'erg\n'), avl.AvlError);
});

test('empty, singleton and many-leaf proofs check membership and every nonmembership interval', () => {
  for (const count of [0, 1, 2, 3, 8, 31, 128]) {
    const entries = Array.from({length: count}, (_, n) => entry((n + 1) * 2));
    const tree = insertTree(entries);
    assert.equal(tree.digest, avl.insertDigest(entries));
    assert.equal(tree.size, count);
    for (let n = 1; n <= count * 2 + 1; n++) {
      const p = proveKey(tree, key(n)), result = verifyKeyProof(p, tree.digest, key(n));
      assert.equal(result.valid, true, `${count} leaves, key ${n}: ${result.reason}`);
      assert.equal(p.found, n % 2 === 0 && n <= count * 2);
      assert.equal(p.total, p.found ? String(n) : '0');
      assert.equal(folded(p), tree.digest, 'steps run from leaf to root');
    }
    assert.equal(verifyKeyProof(proveKey(tree, key(1000)), tree.digest).valid, true);
  }
});

test('insertTree replacement counts distinct keys and copies caller byte arrays', () => {
  const a = entry(3), tree = insertTree([a, {...a, value: value(9)}]);
  assert.equal(tree.size, 1);
  assert.equal(proveKey(tree, key(3)).total, '9');
  a.key.fill(0);
  assert.equal(verifyKeyProof(proveKey(tree, key(3)), tree.digest).valid, true);
  const empty = buildTree([]);
  empty.root.key.fill(7);
  assert.equal(buildTree([]).digest, avl.digest([]), 'returned sentinel buffers are isolated');
});

test('proof producer refuses malformed, uppercase and sentinel query keys and non-u64 note values', () => {
  const tree = insertTree([entry(2)]);
  for (const q of [null, [], key(2).slice(2), key(0), 'ff'.repeat(32), 'ab'.repeat(32).toUpperCase(), new Uint8Array(31), Array(32).fill(1), key(2) + '\n']) {
    assert.throws(() => proveKey(tree, q), avl.AvlError);
  }
  assert.throws(() => proveKey(insertTree([{key: hexToBytes(key(2)), value: new Uint8Array(0)}]), key(2)), avl.AvlError);
  assert.throws(() => proveKey({}, key(2)), avl.AvlError);
});

test('every authenticated field, the query, path order and height are checked', () => {
  const tree = insertTree([2, 4, 6, 8, 10, 12, 14, 16].map(entry)), proof = proveKey(tree, key(8));
  const mutations = [
    p => { p.protocol = 'valun-avl-proof/2'; }, p => { p.query_key = key(9); }, p => { p.query_key = p.query_key.toUpperCase().replace('8', 'A'); },
    p => { p.found = false; }, p => { p.found = 1; }, p => { p.total = '9'; }, p => { p.total = 8; },
    p => { p.total = '08'; }, p => { p.total = '18446744073709551616'; }, p => { p.leaf.key = key(7); },
    p => { p.leaf.value = '0000000000000009'; }, p => { p.leaf.value = '000000000000000A'; },
    p => { p.leaf.next = p.leaf.key; }, p => { p.steps[0].sibling = key(42); },
    p => { p.steps[0].dir = p.steps[0].dir === 'L' ? 'R' : 'L'; }, p => { p.steps.reverse(); },
    p => { p.steps[0].balance = true; }, p => { p.steps[0].balance = 2; }, p => { p.steps[0].balance = '0'; },
    p => { p.steps[0].dir = 'left'; }, p => { p.steps[0].sibling = 'AB'.repeat(32); },
    p => { p.steps = Array(256).fill(p.steps[0]); }, p => { p.steps = null; },
    p => { p.leaf = []; }, p => { p.steps[0] = new Date(); },
    p => { p.query_key += '\n'; }, p => { p.leaf.key += '\n'; }, p => { p.leaf.next += '\n'; },
    p => { p.leaf.value += '\n'; }, p => { p.total += '\n'; }, p => { p.steps[0].sibling += '\n'; },
  ];
  for (const mutate of mutations) {
    const p = structuredClone(proof); mutate(p);
    assert.equal(verifyKeyProof(p, tree.digest).valid, false, mutate.toString());
  }
  for (const delta of [-1, 1]) {
    const wrong = tree.digest.slice(0, 64) + (tree.height + delta).toString(16).padStart(2, '0');
    assert.equal(verifyKeyProof(proof, wrong).valid, false, `height ${delta}`);
  }
  assert.equal(verifyKeyProof(proof, tree.digest, key(9)).valid, false);
  assert.equal(verifyKeyProof(proof, tree.digest, hexToBytes(key(8))).valid, false);
  for (const expected of [null, 42, tree.digest.toUpperCase(), '65' + tree.digest + '032000', '64' + tree.digest + '012000', r5Hex(tree.digest) + '00', tree.digest + '\n', r5Hex(tree.digest) + '\n']) {
    assert.equal(verifyKeyProof(proof, expected).valid, false);
  }
});

test('Python proof vectors match JS tree shape, leaf-to-root wire proofs and verifier results exactly', () => {
  assert.ok(Array.isArray(PARITY.avl.proofs) && PARITY.avl.proofs.length > 0, 'the parity generator includes AVL proof vectors');
  for (const vector of PARITY.avl.proofs) {
    const entries = vector.entries.map(({key: k, value: v}) => ({key: hexToBytes(k), value: hexToBytes(v)}));
    const tree = insertTree(entries);
    assert.deepEqual({digest: tree.digest, height: tree.height, size: tree.size}, {digest: vector.digest, height: vector.height, size: vector.size});
    assert.equal(r5Hex(tree.digest), vector.r5_hex);
    vector.proofs.forEach((proof, index) => {
      assert.deepEqual(proveKey(tree, proof.query_key), proof);
      assert.deepEqual(verifyKeyProof(proof, vector.r5_hex), vector.verified[index]);
    });
  }
});

test('nonmembership totals and intervals, impossible child heights and sentinel boundary forgeries are refused', () => {
  const tree = insertTree([entry(20)]);
  const left = proveKey(tree, key(10)), right = proveKey(tree, key(30));
  for (const mutate of [p => { p.total = '1'; }, p => { p.query_key = key(20); }, p => { p.query_key = key(0); }, p => { p.leaf.value = '0000000000000000'; }]) {
    const p = structuredClone(left); mutate(p);
    assert.equal(verifyKeyProof(p, tree.digest).valid, false);
  }
  const falseBoundary = structuredClone(right);
  falseBoundary.leaf.next = 'fe'.repeat(32);
  assert.equal(verifyKeyProof(falseBoundary, folded(falseBoundary)).valid, false, 'rightmost path must end at positive infinity');
  const falseLeft = structuredClone(left);
  falseLeft.leaf.key = key(1); falseLeft.leaf.value = '0000000000000000';
  assert.equal(verifyKeyProof(falseLeft, folded(falseLeft)).valid, false, 'leftmost path must start at negative infinity');
  for (const p of [structuredClone(left), structuredClone(right)]) {
    p.steps[0].balance = p.steps[0].dir === 'L' ? -1 : 1;
    assert.equal(verifyKeyProof(p, folded(p)).valid, false, 'a leaf cannot have a sibling of height -1');
  }
  const sentinelValue = proveKey(buildTree([]), key(1));
  sentinelValue.leaf.value = '0000000000000000';
  assert.equal(verifyKeyProof(sentinelValue, folded(sentinelValue)).valid, false);
});

test('verifyKeyProof never throws for untrusted shapes or throwing accessors', () => {
  const expected = avl.digest([]), hostile = new Proxy({}, {get() { throw new Error('hostile'); }});
  for (const p of [null, undefined, true, 1n, [], new Date(), Object.create({protocol: avl.PROOF_PROTOCOL}), hostile]) {
    assert.doesNotThrow(() => assert.equal(verifyKeyProof(p, expected).valid, false));
  }
});
