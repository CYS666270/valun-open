// The AVL+ digest a Basis tracker anchors on Ergo (fix inbox #62), recomputed from its notes: R5 of the tracker box
// commits it, so anyone who has the notes can check the box against them. Pure: no I/O, no clock and no imports, so the
// same file runs in Node, in a browser and in an auditor's script.
//
// The construction is the one tracker v4.4 builds its note tree with (TR-19, lib/pilot/pins.mjs): the crate
// ergo_avltree_rust 0.1.1 as upstream Basis vendors it (temp/vendors/ergo_avltree_rust). This file ports its insert path
// (batch_node.rs, authenticated_tree_ops.rs, batch_avl_prover.rs) and nothing else of the crate: no removal, and none of
// its proof formats. On that tree it adds lookup proofs of its own, valun-avl-proof/1 (fix inbox #90; "Lookup proofs"
// below): one leaf and the labels beside the path to it, which anyone holding the digest checks with verifyKeyProof().
//   - key: the note's debt key, blake2b256(issuer public key (33 bytes) || recipient public key (33 bytes) || the token
//     id (32 bytes) when the denomination is token:<id>, nothing for erg) (upstream basis_core DenomKey::debt_key);
//   - value: the note's total (amount_collected), a u64, as 8 big-endian bytes;
//   - tree: an empty BatchAVLProver over AVLTree::new(resolver, key length 32, value length None), then one Insert per
//     note in ascending debt-key byte order. The tracker rebuilds its live tree that way after every write, so its digest
//     depends only on the set of (key, value) pairs. The shape of an AVL+ tree, and so its digest, depends on the order
//     of the inserts: digest() sorts the notes itself and never takes the order it is given;
//   - digest: the root's label (32 bytes) || the tree's height (1 byte). The box's R5 holds it as an AvlTree constant:
//     0x64 || these 33 bytes || flags 0x03 || key length 0x20 || 0x00 (no fixed value length).
//
// The tree (an AVL+ tree, https://eprint.iacr.org/2016/994), as the crate builds it:
//   - Leaves hold (key, value, next-leaf key), in key order, each leaf's next-leaf key the key of the leaf after it. An
//     empty tree is one sentinel leaf: key 32 zero bytes, an empty value, next-leaf key 32 0xff bytes. A key equal to a
//     sentinel key, or not 32 bytes long, is refused, as the crate refuses it (return_result_of_one_operation).
//   - An internal node holds the smallest key of its right subtree, two children and its balance: the right subtree's
//     height minus the left's, -1, 0 or 1. A leaf's height is 0; the tree's height is its root's.
//   - Labels: a leaf's is blake2b256(0x00 || key || value || next-leaf key), the value's bytes as they are (the length
//     prefix of a variable-length value is only in packed nodes and proofs); an internal node's is blake2b256(0x01 ||
//     balance as one byte (-1 is 0xff) || left child's label || right child's label).
//   - Insert of key k with value v goes down from the root: at an internal node with key j, left if k < j, right if
//     k > j; if k = j, right, and from there left at every node (k is the smallest key below). At the leaf: if k was met
//     on the way down, the leaf is k's and its value becomes v (the crate's Insert replaces the value of a key already
//     present, operation.rs: "AvlTree.insert updates an existing key"); otherwise the leaf (a, value, b) with a < k < b
//     becomes an internal node with key k and balance 0 over the leaves (a, value, k) and (k, v, b), one level taller.
//     On the way back up each node takes its new child. Where the child grew on the node's taller side, the node is
//     rotated, as modify_helper rotates it: once if the child leans the same way, twice (about the grandchild on the
//     inner side) otherwise, and the subtree is as tall as before the insert. Where the child grew otherwise, the
//     node's balance moves one step towards it, and the node grew too if it was balanced.
// The crate changes nodes in place where it may and caches labels; neither changes the result (the fixtures check it
// three ways, test/fixtures/avl-random.json "checked"). Here every change makes new nodes and labels are computed once,
// at the end.
//
// Lookup proofs (valun-avl-proof/1). buildTree(rows) builds the tree digest(rows) digests and keeps it; proveKey(tree,
// key) walks it from the root as an Insert of the key would (the found rule above) and returns, as JSON:
//   {protocol: 'valun-avl-proof/1', query_key, found, total, leaf: {key, value, next}, steps: [{dir, balance, sibling}]}
//   - leaf: the leaf the walk reaches, its key, value and next-leaf key in lowercase hex (value: the total's 8 bytes, 16
//     hex characters, or '' for the sentinel leaf 00..00, the only leaf with no total);
//   - found true: the leaf is the key's own (leaf.key = query_key), and total is its value as a decimal string: a
//     membership proof. found false: leaf.key < query_key < leaf.next, so no leaf holds the key: in a tree of leaves in
//     key order, each holding the next one's key, the key would lie between these two neighbours, and total is '0'
//     (no note): a non-membership proof;
//   - steps: one per internal node on the path, from the leaf's parent up to the root (steps[0] is the lowest, the last
//     is the root). dir 'L': the path went into the node's left child, and sibling is its right child's label; 'R': the
//     right child, and sibling is the left child's label. balance: the node's (it is in its label).
// verifyKeyProof(proof, digest or R5, expected key) checks one offline and never throws: it hashes the leaf, folds the
// steps up to the root's label, and also recomputes the height: a leaf is 0, and each node on the path is one more than
// its taller child, the sibling's height being the one the node's balance gives it (never below 0). The root's label
// and height must be the digest's. (Leaves of an AVL+ tree lie at different depths, so the number of steps is not the
// height: a tree of three leaves has two at depth 2 and one at depth 1.) The path of the sentinel leaf, and of no other
// leaf, is all 'L' (it is the leftmost); that of the leaf whose next-leaf key is ff..ff, and of no other, is all 'R'.
// What a valid proof shows: the leaf is a leaf of the tree whose root label and height the digest holds (BLAKE2b-256
// is collision resistant, and leaves and internal nodes hash under prefixes 0x00 and 0x01). That this tree is well
// formed (one leaf per key, in key order) is not in one path: it is what rebuilding the digest from every row shows,
// as an auditor of R5 does (GET /ledger/committed, `valun audit`). Internal nodes' keys are not in any label, so no
// proof carries them.
//
// Refused input throws an AvlError (exported; defined here, so that this file imports nothing): code invalid_field, a
// plain-language message naming the row (or entry) and the field, and `extra` ({row}, {row, duplicate_of} or {entry}).
// A refusal says the rows cannot be digested as the tracker digests its notes, so nothing can be compared with R5: a
// caller checking data it did not take from its requester (the server's own tracker reads, an auditor's reads of the
// server and the chain) catches it and reports the check as failed, with the message, never as passed. It is not a
// PilotError, on purpose: one that a route lets through reaches lib/http.mjs as an unknown error, which is logged and
// answered 502, not as a 400 invalid_field that blames the requester and is not logged. A route that digests rows a
// client sent answers a refusal as that client's 400 itself.

// ---------------------------------------------------------------------------------------------------------------------
// BLAKE2b, copied from valun-open js/src/blake2b.js (the same project's JavaScript client, commit 716d01d), unchanged
// apart from the exports and the one-shot blake2b(), left out. node:crypto has BLAKE2b only with a 64-byte digest
// (blake2b512), and BLAKE2b-256 is not a truncation of it.

// BLAKE2b (RFC 7693) in plain JavaScript: digest length 1..64 bytes set in the parameter block, optional key (0..64
// bytes). 64-bit words are held as (low, high) pairs of 32-bit integers in Uint32Arrays, as in the RFC's reference
// structure. BLAKE2b-256 here is BLAKE2b with digest length 32, which is NOT the first 32 bytes of BLAKE2b-512.

// Initialisation vector, as (low, high) 32-bit halves of the eight 64-bit words.
const IV = new Uint32Array([
  0xf3bcc908, 0x6a09e667, 0x84caa73b, 0xbb67ae85, 0xfe94f82b, 0x3c6ef372, 0x5f1d36f1, 0xa54ff53a,
  0xade682d1, 0x510e527f, 0x2b3e6c1f, 0x9b05688c, 0xfb41bd6b, 0x1f83d9ab, 0x137e2179, 0x5be0cd19,
]);

const SIGMA = [
  [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15],
  [14, 10, 4, 8, 9, 15, 13, 6, 1, 12, 0, 2, 11, 7, 5, 3],
  [11, 8, 12, 0, 5, 2, 15, 13, 10, 14, 3, 6, 7, 1, 9, 4],
  [7, 9, 3, 1, 13, 12, 11, 14, 2, 6, 5, 10, 4, 0, 15, 8],
  [9, 0, 5, 7, 2, 4, 10, 15, 14, 1, 11, 12, 6, 8, 3, 13],
  [2, 12, 6, 10, 0, 11, 8, 3, 4, 13, 7, 5, 15, 14, 1, 9],
  [12, 5, 1, 15, 14, 13, 4, 10, 0, 7, 6, 3, 9, 2, 8, 11],
  [13, 11, 7, 14, 12, 1, 3, 9, 5, 0, 15, 4, 8, 6, 2, 10],
  [6, 15, 14, 9, 11, 3, 0, 8, 12, 2, 13, 7, 1, 4, 10, 5],
  [10, 2, 8, 4, 7, 6, 1, 5, 15, 11, 9, 14, 3, 12, 13, 0],
];

// v[a] += v[b]   (64-bit, word indices are pair offsets)
function add64(v, a, b) {
  const lo = v[a] + v[b];
  v[a + 1] = v[a + 1] + v[b + 1] + (lo >= 0x100000000 ? 1 : 0);
  v[a] = lo;
}

// v[a] += (lo, hi)
function add64c(v, a, lo, hi) {
  const l = v[a] + lo;
  v[a + 1] = v[a + 1] + hi + (l >= 0x100000000 ? 1 : 0);
  v[a] = l;
}

function mix(v, m, a, b, c, d, x, y) {
  add64(v, a, b);
  add64c(v, a, m[x], m[x + 1]);
  // v[d] = (v[d] ^ v[a]) >>> 32
  let lo = v[d] ^ v[a], hi = v[d + 1] ^ v[a + 1];
  v[d] = hi; v[d + 1] = lo;
  add64(v, c, d);
  // v[b] = (v[b] ^ v[c]) >>> 24
  lo = v[b] ^ v[c]; hi = v[b + 1] ^ v[c + 1];
  v[b] = (lo >>> 24) | (hi << 8); v[b + 1] = (hi >>> 24) | (lo << 8);
  add64(v, a, b);
  add64c(v, a, m[y], m[y + 1]);
  // v[d] = (v[d] ^ v[a]) >>> 16
  lo = v[d] ^ v[a]; hi = v[d + 1] ^ v[a + 1];
  v[d] = (lo >>> 16) | (hi << 16); v[d + 1] = (hi >>> 16) | (lo << 16);
  add64(v, c, d);
  // v[b] = (v[b] ^ v[c]) >>> 63  (= rotate left by 1)
  lo = v[b] ^ v[c]; hi = v[b + 1] ^ v[c + 1];
  v[b] = (hi >>> 31) | (lo << 1); v[b + 1] = (lo >>> 31) | (hi << 1);
}

function compress(ctx, last) {
  const {h, v, m, b} = ctx;
  for (let i = 0; i < 16; i++) { v[i] = h[i]; v[i + 16] = IV[i]; }
  // t is a byte counter < 2^53 (the 128-bit counter's high 64 bits stay 0)
  v[24] ^= ctx.t >>> 0;
  v[25] ^= Math.floor(ctx.t / 0x100000000);
  if (last) { v[28] = ~v[28]; v[29] = ~v[29]; }
  for (let i = 0; i < 32; i++) m[i] = b[4 * i] | (b[4 * i + 1] << 8) | (b[4 * i + 2] << 16) | (b[4 * i + 3] << 24);
  for (let r = 0; r < 12; r++) {
    const s = SIGMA[r % 10];
    mix(v, m, 0, 8, 16, 24, s[0] * 2, s[1] * 2);
    mix(v, m, 2, 10, 18, 26, s[2] * 2, s[3] * 2);
    mix(v, m, 4, 12, 20, 28, s[4] * 2, s[5] * 2);
    mix(v, m, 6, 14, 22, 30, s[6] * 2, s[7] * 2);
    mix(v, m, 0, 10, 20, 30, s[8] * 2, s[9] * 2);
    mix(v, m, 2, 12, 22, 24, s[10] * 2, s[11] * 2);
    mix(v, m, 4, 14, 16, 26, s[12] * 2, s[13] * 2);
    mix(v, m, 6, 8, 18, 28, s[14] * 2, s[15] * 2);
  }
  for (let i = 0; i < 16; i++) h[i] ^= v[i] ^ v[i + 16];
}

/** Incremental BLAKE2b. `outLen` 1..64, optional `key` (Uint8Array, 0..64 bytes). */
class Blake2b {
  constructor(outLen = 64, key = undefined) {
    const keyLen = key ? key.length : 0;
    if (!Number.isInteger(outLen) || outLen < 1 || outLen > 64) throw new RangeError('BLAKE2b digest length must be 1..64');
    if (keyLen > 64) throw new RangeError('BLAKE2b key must be at most 64 bytes');
    this.outLen = outLen;
    this.h = new Uint32Array(IV);
    this.h[0] ^= 0x01010000 ^ (keyLen << 8) ^ outLen;   // parameter block: digest length, key length, fanout 1, depth 1
    this.v = new Uint32Array(32);
    this.m = new Uint32Array(32);
    this.b = new Uint8Array(128);
    this.c = 0;
    this.t = 0;
    this.done = false;
    if (keyLen > 0) {
      this.update(key);
      this.c = 128;   // the key block is always a full (zero-padded) block
    }
  }

  update(data) {
    if (this.done) throw new Error('BLAKE2b: update after digest');
    for (let i = 0; i < data.length; i++) {
      if (this.c === 128) {
        this.t += 128;
        compress(this, false);
        this.c = 0;
      }
      this.b[this.c++] = data[i];
    }
    return this;
  }

  digest() {
    if (this.done) throw new Error('BLAKE2b: digest called twice');
    this.done = true;
    this.t += this.c;
    this.b.fill(0, this.c);
    compress(this, true);
    const out = new Uint8Array(this.outLen);
    for (let i = 0; i < this.outLen; i++) out[i] = this.h[i >> 2] >>> (8 * (i & 3));
    return out;
  }
}

/** BLAKE2b-256 (digest length 32, unkeyed) over the concatenation of the byte arrays given. */
function blake2b256(...parts) {
  const h = new Blake2b(32);
  for (const p of parts) h.update(p);
  return h.digest();
}

// ---------------------------------------------------------------------------------------------------------------------
// The tree.

const KEY_LENGTH = 32;
const NEGATIVE_INFINITY = new Uint8Array(KEY_LENGTH), POSITIVE_INFINITY = new Uint8Array(KEY_LENGTH).fill(0xff);
const LEAF_PREFIX = Uint8Array.of(0), INTERNAL_PREFIX = Uint8Array.of(1);

const leaf = (key, value, next) => ({leaf: true, key, value, next, label: null});
const internal = (key, left, right, balance) => ({leaf: false, key, left, right, balance, label: null});

// Unsigned lexicographic order of byte strings, then the shorter first (Rust's order of byte slices, the crate's).
function compareBytes(a, b) {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

// The crate's next_direction_is_left with its `found` flag: once the key equals a node's key on the way down, the
// search goes right there and left everywhere below, to the leftmost leaf of that right subtree (the key's leaf).
function nextIsLeft(key, node, s) {
  if (s.found) return true;
  const c = compareBytes(key, node.key);
  if (c === 0) { s.found = true; return false; }
  return c < 0;
}

// The balances of the two children after a double rotation about a grandchild whose balance was b (the crate's
// double_left_rotate and double_right_rotate); the grandchild, the new root of the subtree, takes balance 0.
function doubleRotationBalances(b) {
  if (b === 0) return [0, 0];
  if (b === -1) return [0, 1];
  if (b === 1) return [-1, 0];
  throw new Error(`AVL+ insert: invalid balance ${b}`);   // the crate panics: unreachable for a tree built by inserts
}

// One Insert of (key, value) into the subtree at node: the crate's modify_helper for Operation::Insert. Returns the
// subtree's new root and whether it grew taller. s.found is the crate's prover flag (key_matches_leaf reads and clears it);
// s.added is set when the Insert adds a leaf (the key was not in the tree).
function insertAt(node, key, value, s) {
  if (node.leaf) {
    const found = s.found;
    s.found = false;
    if (found) return [leaf(node.key, value, node.next), false];        // the key's own leaf: its value is replaced
    // add_node: node.key < key < node.next
    s.added = true;
    return [internal(key, leaf(node.key, node.value, key), leaf(key, value, node.next), 0), true];
  }
  if (nextIsLeft(key, node, s)) {
    const [left, grew] = insertAt(node.left, key, value, s);
    if (grew && node.balance < 0) {                                       // the left side was taller and grew: rotate
      if (left.balance < 0) return [internal(left.key, left.left, internal(node.key, left.right, node.right, 0), 0), false];
      const g = left.right, [lb, rb] = doubleRotationBalances(g.balance);   // double right rotation about g
      return [internal(g.key, internal(left.key, left.left, g.left, lb), internal(node.key, g.right, node.right, rb), 0), false];
    }
    return [internal(node.key, left, node.right, grew ? node.balance - 1 : node.balance), grew && node.balance === 0];
  }
  const [right, grew] = insertAt(node.right, key, value, s);
  if (grew && node.balance > 0) {                                         // the right side was taller and grew: rotate
    if (right.balance > 0) return [internal(right.key, internal(node.key, node.left, right.left, 0), right.right, 0), false];
    const g = right.left, [lb, rb] = doubleRotationBalances(g.balance);     // double left rotation about g
    return [internal(g.key, internal(node.key, node.left, g.left, lb), internal(right.key, g.right, right.right, rb), 0), false];
  }
  return [internal(node.key, node.left, right, grew ? node.balance + 1 : node.balance), grew && node.balance === 0];
}

function label(n) {
  if (n.label === null) {
    n.label = n.leaf ? blake2b256(LEAF_PREFIX, n.key, n.value, n.next)
      : blake2b256(INTERNAL_PREFIX, Uint8Array.of(n.balance & 0xff), label(n.left), label(n.right));
  }
  return n.label;
}

// Lowercase hex, both ways, by table (a proof check converts every label on its path). hexBytes takes only what a
// caller has checked to be lowercase hex of even length.
const HEX_PAIRS = Array.from({length: 256}, (_, b) => b.toString(16).padStart(2, '0'));
const HEX_DIGIT = new Uint8Array(128);
for (let i = 0; i < 16; i++) HEX_DIGIT['0123456789abcdef'.charCodeAt(i)] = i;
function toHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += HEX_PAIRS[bytes[i]];
  return s;
}
function hexBytes(hex) {
  const out = new Uint8Array(hex.length >>> 1);
  for (let i = 0, j = 0; i < out.length; i++, j += 2) out[i] = (HEX_DIGIT[hex.charCodeAt(j)] << 4) | HEX_DIGIT[hex.charCodeAt(j + 1)];
  return out;
}

/** Input digest(), debtKey() or insertDigest() refuses (the module comment says how a caller answers one). */
export class AvlError extends Error {
  constructor(message, extra = {}) { super(message); this.name = 'AvlError'; this.code = 'invalid_field'; this.extra = extra; }
}

// An empty tree after one Insert per entry, in the order given: {root, height, size}, size the number of keys in it (a
// key inserted again counts once), no label computed yet. insertDigest() and insertTree() take it; the checks (and their
// messages) are insertDigest's.
function grow(entries) {
  if (!Array.isArray(entries)) throw new AvlError('entries must be an array of {key, value} byte arrays');
  let root = leaf(NEGATIVE_INFINITY, new Uint8Array(0), POSITIVE_INFINITY), height = 0, size = 0;
  entries.forEach((e, i) => {
    const extra = {entry: i};
    if (e === null || typeof e !== 'object') throw new AvlError(`entries[${i}] must be {key, value}`, extra);
    const {key, value} = e;
    if (!(key instanceof Uint8Array) || key.length !== KEY_LENGTH) throw new AvlError(`entries[${i}].key must be ${KEY_LENGTH} bytes (a Uint8Array)`, extra);
    if (compareBytes(key, NEGATIVE_INFINITY) <= 0 || compareBytes(key, POSITIVE_INFINITY) >= 0) {
      throw new AvlError(`entries[${i}].key must lie strictly between the sentinel keys 00..00 and ff..ff`, extra);
    }
    if (!(value instanceof Uint8Array)) throw new AvlError(`entries[${i}].value must be bytes (a Uint8Array)`, extra);
    const s = {found: false, added: false}, [next, grew] = insertAt(root, key, value, s);
    root = next;
    if (grew) height++;
    if (s.added) size++;
  });
  if (height > 255) throw new Error('AVL+ tree height above 255');   // the crate asserts it; it needs some 2^177 leaves
  return {root, height, size};
}
// root label || height, 66 lowercase hex characters (it labels every node of the tree, once).
const digestOf = ({root, height}) => toHex(label(root)) + HEX_PAIRS[height];

/**
 * The digest of an empty tree after one Insert per entry, in the order given: the lower level digest() builds on.
 * entries: [{key, value}], key 32 bytes (a Uint8Array) strictly between the sentinel keys 00..00 and ff..ff, value a
 * Uint8Array of any length (hashed as it is). An Insert of a key already in the tree replaces its value (the crate's
 * insert-or-update; digest() never relies on it). Returns 66 lowercase hex characters: root label || height.
 */
export function insertDigest(entries) {
  return digestOf(grow(entries));
}

/**
 * The tree insertDigest(entries) digests, kept for proveKey(): {root, height, digest, size}, size the number of keys in
 * it (a key inserted again counts once). The same checks as insertDigest. proveKey() proves trees of note totals: it
 * refuses a leaf whose value is not 8 bytes.
 */
export function insertTree(entries) {
  const t = grow(entries);
  return Object.freeze({root: t.root, height: t.height, digest: digestOf(t), size: t.size});
}

// ---------------------------------------------------------------------------------------------------------------------
// Notes.

const PUBKEY_RE = /^0[23][0-9a-f]{64}$/;               // a compressed public key, as lib/pilot/core.mjs KEY_RE
const DENOMINATION_RE = /^(erg|token:[0-9a-f]{64})$/;  // as lib/basis.mjs checks the pilot denomination
const DECIMAL_RE = /^(0|[1-9][0-9]{0,19})$/;           // digits only: no sign, space or leading zero; 2^64 has 20
const U64_END = 1n << 64n;

function noteKey(issuer, recipient, denomination, where, extra) {
  for (const [field, v] of [['issuer_pubkey', issuer], ['recipient_pubkey', recipient]]) {
    if (typeof v !== 'string' || !PUBKEY_RE.test(v)) {
      throw new AvlError(`${where}${field} must be a 33-byte compressed public key: 66 lowercase hex characters starting 02 or 03`, extra);
    }
  }
  if (typeof denomination !== 'string' || !DENOMINATION_RE.test(denomination)) {
    throw new AvlError(`${where}denomination must be erg or token:<the token id, 64 lowercase hex characters>`, extra);
  }
  const parts = [hexBytes(issuer), hexBytes(recipient)];
  if (denomination !== 'erg') parts.push(hexBytes(denomination.slice('token:'.length)));
  return blake2b256(...parts);
}

// A total as the tracker stores it, a u64, as its 8 big-endian bytes. It may be a decimal string (digits only), a BigInt
// or a Number that is a safe integer, and must be in [0, 2^64). A larger Number is refused: JSON.parse reads an integer
// above 2^53 - 1 as the nearest double (9007199254740993 as 9007199254740992), so such a Number may not be the total the
// tracker wrote. A string or a BigInt is taken as it is: it cannot show a rounding done before it was made, and
// String() or BigInt() of a rounded Number is a total the tracker never held, whose digest differs from R5 with no error.
// So a total above 2^53 - 1 must be the digits the tracker wrote, never a Number made into a string or a BigInt
// (lib/basis.mjs allNotes({exact: true}) reads them so).
function totalBytes(total, where, extra) {
  let t;
  if (typeof total === 'bigint') t = total;
  else if (typeof total === 'string' && DECIMAL_RE.test(total)) t = BigInt(total);
  else if (Number.isSafeInteger(total)) t = BigInt(total);
  else throw new AvlError(`${where} must be a whole number: a decimal string of digits, a BigInt or a safe integer (a Number above 2^53 - 1 may already have been rounded: pass the digits the tracker wrote, as a string)`, extra);
  if (t < 0n || t >= U64_END) throw new AvlError(`${where} must be from 0 to 2^64 - 1 (a tracker total is a u64)`, extra);
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, t);
  return out;
}

/**
 * A note's debt key, the key of its leaf: blake2b256(issuer || recipient || token id when the denomination is
 * token:<id>). issuerHex, recipientHex: 33-byte compressed public keys as lowercase hex; denomination 'erg' or
 * 'token:<64 lowercase hex>'. Returns 32 bytes (a Uint8Array).
 */
export function debtKey(issuerHex, recipientHex, denomination = 'erg') {
  return noteKey(issuerHex, recipientHex, denomination, '', {});
}

/**
 * The digest a tracker anchors for these notes: rows [{issuer_pubkey, recipient_pubkey, denomination?, total}],
 * denomination 'erg' when absent, total a decimal string, a BigInt or a safe integer in [0, 2^64). A total is taken as
 * given, so it must be exact: above 2^53 - 1, the digits the tracker wrote, never String() or BigInt() of a Number that
 * JSON.parse may have rounded (totalBytes). The rows are sorted by debt key here, whatever order they come in; two rows
 * with one debt key (one issuer, recipient and denomination) are refused, as are malformed public keys, denominations
 * and totals (AvlError). Other fields of a row are ignored. Returns 66 lowercase hex characters, the 33 bytes R5 of the
 * tracker box commits.
 */
export function digest(rows) {
  return insertDigest(rowEntries(rows));
}

// The rows as entries {key, value, row}, checked (AvlError) and in ascending debt-key order: digest() and buildTree().
function rowEntries(rows) {
  if (!Array.isArray(rows)) throw new AvlError('rows must be an array of notes {issuer_pubkey, recipient_pubkey, denomination, total}');
  const entries = rows.map((r, row) => {
    const where = `rows[${row}].`, extra = {row};
    if (r === null || typeof r !== 'object') throw new AvlError(`rows[${row}] must be a note {issuer_pubkey, recipient_pubkey, denomination, total}`, extra);
    const denomination = r.denomination === undefined ? 'erg' : r.denomination;
    return {key: noteKey(r.issuer_pubkey, r.recipient_pubkey, denomination, where, extra), value: totalBytes(r.total, `${where}total`, extra), row};
  });
  entries.sort((a, b) => compareBytes(a.key, b.key) || a.row - b.row);
  for (let i = 1; i < entries.length; i++) {
    if (compareBytes(entries[i - 1].key, entries[i].key) === 0) {
      const first = entries[i - 1].row, again = entries[i].row;
      throw new AvlError(`rows[${again}] has the debt key of rows[${first}]: a tracker holds one note per issuer, recipient and denomination`, {row: again, duplicate_of: first});
    }
  }
  return entries;
}

// ---------------------------------------------------------------------------------------------------------------------
// Lookup proofs (valun-avl-proof/1; the module comment says what one is and what it shows).

export const PROOF_PROTOCOL = 'valun-avl-proof/1';
const HEX64_RE = /^[0-9a-f]{64}$/, BYTES_HEX_RE = /^(?:[0-9a-f]{2})*$/;
const NEGATIVE_HEX = '00'.repeat(KEY_LENGTH), POSITIVE_HEX = 'ff'.repeat(KEY_LENGTH);
// R5 of a tracker box as an AvlTree constant: type 0x64, the digest, flags 0x03 (insert and update), key length 0x20
// (32), no fixed value length (0x00).
const R5_PREFIX = '64', R5_SUFFIX = '032000';

/** R5 of a tracker box that commits `digestHex` (66 lowercase hex characters): 74 lowercase hex characters. */
export function r5Hex(digestHex) {
  if (typeof digestHex !== 'string' || !/^[0-9a-f]{66}$/.test(digestHex)) throw new AvlError('the digest must be 66 lowercase hex characters: the root label (32 bytes) and the height (1 byte)');
  return R5_PREFIX + digestHex + R5_SUFFIX;
}

/**
 * The tree digest(rows) digests, kept for proveKey(): the same rows, checks and order (AvlError for what digest()
 * refuses). Returns {root, height, digest, size}: digest is digest(rows), size the number of rows (notes).
 */
export function buildTree(rows) {
  return insertTree(rowEntries(rows));
}

// A total as a leaf holds it (8 bytes, big-endian), as a decimal string.
function totalOf(value) {
  let t = 0n;
  for (let i = 0; i < value.length; i++) t = (t << 8n) | BigInt(value[i]);
  return t.toString();
}

// insertTree() labels every node before returning. Check the path and its siblings without recursively relabelling
// caller-mutated nodes: malformed children and cycles must be refused, not cause a native error or an unbounded walk.
function proofNode(node) {
  if (!plain(node) || typeof node.leaf !== 'boolean') throw new AvlError('the tree contains a node without a boolean leaf flag');
  if (!(node.key instanceof Uint8Array) || node.key.length !== KEY_LENGTH) throw new AvlError('the tree contains a node whose key is not 32 bytes');
  if (!(node.label instanceof Uint8Array) || node.label.length !== KEY_LENGTH) throw new AvlError('the tree contains a node whose label is not 32 bytes');
  if (node.leaf) {
    if (!(node.next instanceof Uint8Array) || node.next.length !== KEY_LENGTH) throw new AvlError('the tree contains a leaf whose next key is not 32 bytes');
    if (!(node.value instanceof Uint8Array)) throw new AvlError('the tree contains a leaf whose value is not bytes (a Uint8Array)');
  } else {
    if (node.balance !== -1 && node.balance !== 0 && node.balance !== 1) throw new AvlError('the tree contains a node whose balance is not -1, 0 or 1');
    if (!plain(node.left) || !plain(node.right)) throw new AvlError('the tree contains a node without two children');
  }
}

/**
 * A valun-avl-proof/1 proof that the tree holds the key, or that it does not. tree: what buildTree() or insertTree()
 * returned; key: the debt key, 32 bytes (a Uint8Array) or 64 lowercase hex characters, strictly between the sentinel
 * keys (AvlError otherwise). Returns the proof as a JSON-ready object (the module comment gives its fields).
 */
export function proveKey(tree, keyBytesOrHex) {
  if (tree === null || typeof tree !== 'object' || tree.root === null || typeof tree.root !== 'object') throw new AvlError('tree must be what buildTree() or insertTree() returned');
  let key;
  if (keyBytesOrHex instanceof Uint8Array && keyBytesOrHex.length === KEY_LENGTH) key = keyBytesOrHex;
  else if (typeof keyBytesOrHex === 'string' && HEX64_RE.test(keyBytesOrHex)) key = hexBytes(keyBytesOrHex);
  else throw new AvlError(`the key must be a debt key: ${KEY_LENGTH} bytes (a Uint8Array) or 64 lowercase hex characters`);
  if (compareBytes(key, NEGATIVE_INFINITY) <= 0 || compareBytes(key, POSITIVE_INFINITY) >= 0) {
    throw new AvlError('the key must lie strictly between the sentinel keys 00..00 and ff..ff: no note has a sentinel key');
  }
  const down = [], s = {found: false};
  let node = tree.root;
  for (;;) {
    proofNode(node);
    if (node.leaf) break;
    if (down.length >= 255) throw new AvlError('the tree path is longer than 255 steps: the tree is too deep or cyclic');
    const left = nextIsLeft(key, node, s);
    const sibling = left ? node.right : node.left;
    proofNode(sibling);
    down.push({dir: left ? 'L' : 'R', balance: node.balance, sibling: toHex(sibling.label)});
    node = left ? node.left : node.right;
  }
  // In a tree an Insert builds, the walk ends at the key's own leaf when it met the key on the way down, and otherwise
  // at the leaf whose key and next-leaf key bound it.
  const found = s.found, at = compareBytes(node.key, key);
  if (found ? at !== 0 : !(at < 0 && compareBytes(key, node.next) < 0)) {
    throw new AvlError('AVL+ proof: the walk for the key did not end at its leaf or at the leaf that bounds it: not a tree an Insert builds');
  }
  const sentinel = compareBytes(node.key, NEGATIVE_INFINITY) === 0;
  if (sentinel ? node.value.length !== 0 : node.value.length !== 8) {
    throw new AvlError(`the tree holds a leaf whose value is ${node.value.length} bytes: valun-avl-proof/1 proves trees of note totals, each 8 bytes`);
  }
  return {protocol: PROOF_PROTOCOL, query_key: toHex(key), found, total: found ? totalOf(node.value) : '0',
    leaf: {key: toHex(node.key), value: toHex(node.value), next: toHex(node.next)}, steps: down.reverse()};
}

// The digest a proof is checked against: a digest (66 hex characters) or R5 of the box (74, the AvlTree constant).
function anchorOf(x) {
  if (typeof x === 'string' && /^[0-9a-f]{66}$/.test(x)) return {digest: x};
  if (typeof x === 'string' && /^[0-9a-f]{74}$/.test(x)) {
    if (!x.startsWith(R5_PREFIX) || !x.endsWith(R5_SUFFIX)) {
      return {reason: `R5 must be an AvlTree of this construction: ${R5_PREFIX}, the 33-byte digest, then ${R5_SUFFIX} (flags insert and update, key length 32, no fixed value length)`};
    }
    return {digest: x.slice(R5_PREFIX.length, R5_PREFIX.length + 66)};
  }
  return {reason: 'the digest to check against must be 66 lowercase hex characters (the root label and the height) or R5 of the tracker box, 74 (64, the digest, 032000)'};
}
const shown = v => { let s; try { s = JSON.stringify(v); } catch { s = undefined; } s ??= String(typeof v); return s.length > 40 ? `${s.slice(0, 37)}...` : s; };
const plain = v => v !== null && typeof v === 'object' && !Array.isArray(v);

/**
 * Checks a valun-avl-proof/1 proof offline against a digest the caller trusts: expected, the digest (66 lowercase hex
 * characters, root label || height) or R5 of the tracker box (74: 64 || digest || 032000); expectedKey, when given (64
 * lowercase hex characters), the debt key the proof must be for. Never throws: {valid: false, reason} for anything
 * malformed, tampered or not matching; {valid: true, found, query_key, total, digest, height} otherwise, total the
 * key's total as a decimal string ('0' when found is false: the tree holds no note with that key).
 */
export function verifyKeyProof(proof, expected, expectedKey = null) {
  try {
    return checkKeyProof(proof, expected, expectedKey);
  } catch (e) {
    let why = 'an unreadable value';
    try { why = String(e?.message ?? e); } catch { /* kept */ }
    return {valid: false, reason: `the proof could not be read: ${why}`};
  }
}

function checkKeyProof(proof, expected, expectedKey) {
  const no = reason => ({valid: false, reason});
  const anchor = anchorOf(expected);
  if (anchor.reason) return no(anchor.reason);
  const d = anchor.digest, rootLabel = d.slice(0, 64), height = parseInt(d.slice(64), 16);
  if (!plain(proof)) return no('the proof is not a JSON object');
  if (proof.protocol !== PROOF_PROTOCOL) return no(`the proof names protocol ${shown(proof.protocol)}, not ${PROOF_PROTOCOL}`);
  const q = proof.query_key;
  if (typeof q !== 'string' || !HEX64_RE.test(q)) return no('query_key is not a debt key (64 lowercase hex characters)');
  if (q === NEGATIVE_HEX || q === POSITIVE_HEX) return no('query_key is a sentinel key, which no note has');
  if (expectedKey !== null && expectedKey !== undefined) {
    if (typeof expectedKey !== 'string' || !HEX64_RE.test(expectedKey)) return no('the key expected is not a debt key (64 lowercase hex characters)');
    if (q !== expectedKey) return no('the proof is for another key: query_key is not the debt key expected');
  }
  if (typeof proof.found !== 'boolean') return no('found is not true or false');
  const lf = proof.leaf;
  if (!plain(lf)) return no('the proof has no leaf {key, value, next}');
  if (typeof lf.key !== 'string' || !HEX64_RE.test(lf.key)) return no('leaf.key is not 64 lowercase hex characters');
  if (typeof lf.next !== 'string' || !HEX64_RE.test(lf.next)) return no('leaf.next is not 64 lowercase hex characters');
  if (typeof lf.value !== 'string' || !BYTES_HEX_RE.test(lf.value)) return no('leaf.value is not bytes in lowercase hex');
  if (!(lf.key < lf.next)) return no('leaf.key is not below leaf.next, as in every leaf of the tree');
  const sentinel = lf.key === NEGATIVE_HEX;
  if (sentinel && lf.value !== '') return no('the sentinel leaf (key 00..00) holds an empty value');
  if (!sentinel && lf.value.length !== 16) return no('leaf.value is not a total: 8 bytes, 16 hex characters');
  if (typeof proof.total !== 'string') return no('total is not a decimal string');
  let total;
  if (proof.found) {
    if (lf.key !== q) return no('found is true, but the leaf holds another key than query_key');
    total = totalOf(hexBytes(lf.value));
    if (proof.total !== total) return no(`total says ${shown(proof.total)}, the leaf holds ${total}`);
  } else {
    if (!(lf.key < q && q < lf.next)) return no('found is false, but query_key does not lie between leaf.key and leaf.next, so this leaf does not show it absent');
    if (proof.total !== '0') return no('found is false, but total is not 0');
    total = '0';
  }
  const steps = proof.steps;
  if (!Array.isArray(steps)) return no('steps is not a list');
  if (steps.length > 255) return no('steps is longer than any path of a tree of height 255 or less');
  let lbl = blake2b256(LEAF_PREFIX, hexBytes(lf.key), hexBytes(lf.value), hexBytes(lf.next)), h = 0, allLeft = true, allRight = true;
  for (let i = 0; i < steps.length; i++) {
    const st = steps[i];
    if (!plain(st)) return no(`steps[${i}] is not an object {dir, balance, sibling}`);
    if (st.dir !== 'L' && st.dir !== 'R') return no(`steps[${i}].dir is not L or R`);
    if (st.balance !== -1 && st.balance !== 0 && st.balance !== 1) return no(`steps[${i}].balance is not -1, 0 or 1`);
    if (typeof st.sibling !== 'string' || !HEX64_RE.test(st.sibling)) return no(`steps[${i}].sibling is not a label (64 lowercase hex characters)`);
    const left = st.dir === 'L', sibling = hexBytes(st.sibling);
    // The node's balance is the right subtree's height minus the left's: with the side the path came from at height h,
    // it gives the sibling's height, which a subtree cannot have below 0 (a leaf).
    const hLeft = left ? h : h - st.balance, hRight = left ? h + st.balance : h;
    if (hLeft < 0 || hRight < 0) return no(`steps[${i}].balance gives the sibling a height below 0, which no subtree has`);
    h = 1 + Math.max(hLeft, hRight);
    lbl = blake2b256(INTERNAL_PREFIX, Uint8Array.of(st.balance & 0xff), left ? lbl : sibling, left ? sibling : lbl);
    if (left) allRight = false; else allLeft = false;
  }
  if (allLeft !== sentinel) return no(sentinel ? 'the sentinel leaf is the leftmost, but the path goes right' : 'a path that goes left at every node leads to the sentinel leaf (key 00..00), not this one');
  if (allRight !== (lf.next === POSITIVE_HEX)) {
    return no(allRight ? 'a path that goes right at every node leads to the last leaf, whose next-leaf key is ff..ff, not this one' : 'the leaf whose next-leaf key is ff..ff is the rightmost, but the path goes left');
  }
  if (toHex(lbl) !== rootLabel) return no('the path does not lead to the digest: the root label it gives is not the digest\'s');
  if (h !== height) return no(`the balances on the path give the root height ${h}, and the digest says ${height}`);
  return {valid: true, found: proof.found, query_key: q, total, digest: d, height};
}
