"""The AVL+ digest a Basis tracker anchors on Ergo (fix inbox #62), recomputed from its notes: R5 of the tracker box
commits it, so anyone who has the notes can check the box against them. Standard library only (hashlib.blake2b with
digest_size=32), and it imports nothing else from this package; no I/O and no clock.

A port of the server's lib/avl.mjs (valun-app, as reviewed at c965357): the same construction, the same digests and the
same refusals, checked against the same references (python/tests/test_avl.py).

The construction is the one tracker v4.4 builds its note tree with (TR-19): the crate ergo_avltree_rust 0.1.1 as
upstream Basis vendors it (temp/vendors/ergo_avltree_rust). This file ports its insert path (batch_node.rs,
authenticated_tree_ops.rs, batch_avl_prover.rs). The separate valun-avl-proof/1 format below proves a key's leaf and
authentication path against that same digest; it is not the crate's packed operation-proof format.
  - key: the note's debt key, blake2b256(issuer public key (33 bytes) || recipient public key (33 bytes) || the token id
    (32 bytes) when the denomination is token:<id>, nothing for erg) (upstream basis_core DenomKey::debt_key);
  - value: the note's total (amount_collected), a u64, as 8 big-endian bytes;
  - tree: an empty BatchAVLProver over AVLTree::new(resolver, key length 32, value length None), then one Insert per note
    in ascending debt-key byte order. The tracker rebuilds its live tree that way after every write, so its digest
    depends only on the set of (key, value) pairs. The shape of an AVL+ tree, and so its digest, depends on the order of
    the inserts: digest() sorts the notes itself and never takes the order it is given;
  - digest: the root's label (32 bytes) || the tree's height (1 byte). The box's R5 holds it as an AvlTree constant:
    0x64 || these 33 bytes || flags 0x03 || key length 0x20 || 0x00 (no fixed value length).

The tree (an AVL+ tree, https://eprint.iacr.org/2016/994), as the crate builds it:
  - Leaves hold (key, value, next-leaf key), in key order, each leaf's next-leaf key the key of the leaf after it. An
    empty tree is one sentinel leaf: key 32 zero bytes, an empty value, next-leaf key 32 0xff bytes. A key equal to a
    sentinel key, or not 32 bytes long, is refused, as the crate refuses it (return_result_of_one_operation).
  - An internal node holds the smallest key of its right subtree, two children and its balance: the right subtree's
    height minus the left's, -1, 0 or 1. A leaf's height is 0; the tree's height is its root's.
  - Labels: a leaf's is blake2b256(0x00 || key || value || next-leaf key), the value's bytes as they are (the length
    prefix of a variable-length value is only in packed nodes and proofs); an internal node's is blake2b256(0x01 ||
    balance as one byte (-1 is 0xff) || left child's label || right child's label).
  - Insert of key k with value v goes down from the root: at an internal node with key j, left if k < j, right if k > j;
    if k = j, right, and from there left at every node (k is the smallest key below). At the leaf: if k was met on the
    way down, the leaf is k's and its value becomes v (the crate's Insert replaces the value of a key already present,
    operation.rs: "AvlTree.insert updates an existing key"); otherwise the leaf (a, value, b) with a < k < b becomes an
    internal node with key k and balance 0 over the leaves (a, value, k) and (k, v, b), one level taller. On the way
    back up each node takes its new child. Where the child grew on the node's taller side, the node is rotated, as
    modify_helper rotates it: once if the child leans the same way, twice (about the grandchild on the inner side)
    otherwise, and the subtree is as tall as before the insert. Where the child grew otherwise, the node's balance moves
    one step towards it, and the node grew too if it was balanced.
The crate changes nodes in place where it may and caches labels; neither changes the result (the fixtures check it three
ways, avl-random.json "checked"). Here every change makes new nodes and labels are computed once, at the end. Byte
strings compare as Python bytes do: unsigned lexicographic order, then the shorter first (Rust's order of byte slices,
the crate's).

Totals, as the JavaScript reference takes them, with each JavaScript type read as the Python type JSON gives:
  - a str: decimal digits only (no sign, space, leading zero or other character), as there;
  - an int (not a bool): taken as it is, as a JavaScript BigInt is. Python's json reads an integer literal exactly, so
    an int is the digits that were written; it never rounds 2^53 + 1 to 2^53 as JSON.parse does (which is why the
    JavaScript reference refuses a Number above 2^53 - 1);
  - a float: as a JavaScript Number is: taken only when it is a safe integer (whole, |x| <= 2^53 - 1; -0.0 is 0). json
    gives a float for "5.0" or "1e3", which JSON.parse reads as the Number 5 or 1000. A float above 2^53 - 1 may already
    have been rounded, so it is refused;
  - anything else is refused (a bool too, although Python counts it as an int).
Neither language can see a rounding done before the value was made: a total above 2^53 - 1 that a JavaScript server
wrote as a JSON number (the Number its own JSON.parse of the tracker's answer made) reads here as an exact int of the
rounded value, whose digest differs from R5 with no error. A caller reading such totals (valun/audit.py, from
GET /pilot/v1/ledger) refuses them itself; the committed snapshot gives totals as decimal strings.

Refused input raises AvlError (defined here, so that this file imports nothing): code invalid_field, a plain-language
message naming the row (or entry) and the field, and `extra` ({row}, {row, duplicate_of} or {entry}). A refusal says the
rows cannot be digested as the tracker digests its notes, so nothing can be compared with R5: a caller checking data it
did not take from its requester (an auditor's reads of the server and the chain) catches it and reports the check as
failed, with the message, never as passed. It is not a ValunError, on purpose: it is never an answer from a server
about a request, and nothing that turns a ValunError into a tool's error payload should take it for one.
"""
import hashlib
import re

KEY_LENGTH = 32
PROOF_PROTOCOL = 'valun-avl-proof/1'
R5_PREFIX, R5_SUFFIX = '64', '032000'
_NEGATIVE_INFINITY, _POSITIVE_INFINITY = bytes(KEY_LENGTH), b'\xff' * KEY_LENGTH
_LEAF_PREFIX, _INTERNAL_PREFIX = b'\x00', b'\x01'
_MISSING = object()                         # a field a row does not have (JavaScript's undefined)
_KEY_HEX_RE = re.compile(r'[0-9a-f]{64}')
_DIGEST_HEX_RE = re.compile(r'[0-9a-f]{66}')
_VALUE_HEX_RE = re.compile(r'(?:[0-9a-f]{2})*')


def _json_int(v):
    """v as the integer JSON.parse would read it (5.0 is 5), or None: never a bool, a fraction or a non-number."""
    if isinstance(v, bool) or not isinstance(v, (int, float)):
        return None
    if isinstance(v, float):
        return int(v) if v == v and v not in (float('inf'), float('-inf')) and v.is_integer() else None
    return v


def _blake2b256(*parts):
    """BLAKE2b with digest length 32 (unkeyed) over the concatenation of the byte strings given. BLAKE2b-256 is NOT the
    first 32 bytes of BLAKE2b-512: the digest length is part of the parameter block."""
    h = hashlib.blake2b(digest_size=32)
    for p in parts:
        h.update(p)
    return h.digest()


# ---------------------------------------------------------------------------------------------------------------------
# The tree.

class _Leaf:
    __slots__ = ('key', 'value', 'next', 'label')
    leaf = True

    def __init__(self, key, value, next_key):
        self.key, self.value, self.next, self.label = key, value, next_key, None


class _Internal:
    __slots__ = ('key', 'left', 'right', 'balance', 'label')
    leaf = False

    def __init__(self, key, left, right, balance):
        self.key, self.left, self.right, self.balance, self.label = key, left, right, balance, None


def _next_is_left(key, node, s):
    """The crate's next_direction_is_left with its `found` flag (s[0]): once the key equals a node's key on the way down,
    the search goes right there and left everywhere below, to the leftmost leaf of that right subtree (the key's leaf)."""
    if s[0]:
        return True
    if key == node.key:
        s[0] = True
        return False
    return key < node.key


def _double_rotation_balances(b):
    """The balances of the two children after a double rotation about a grandchild whose balance was b (the crate's
    double_left_rotate and double_right_rotate); the grandchild, the new root of the subtree, takes balance 0."""
    if b == 0:
        return 0, 0
    if b == -1:
        return 0, 1
    if b == 1:
        return -1, 0
    raise RuntimeError(f'AVL+ insert: invalid balance {b}')   # the crate panics: unreachable for a tree built by inserts


def _insert_at(node, key, value, s):
    """One Insert of (key, value) into the subtree at node: the crate's modify_helper for Operation::Insert. Returns the
    subtree's new root and whether it grew taller. s[0] is the crate's prover flag (key_matches_leaf reads and clears it)."""
    if node.leaf:
        found = s[0]
        s[0] = False
        if found:
            return _Leaf(node.key, value, node.next), False             # the key's own leaf: its value is replaced
        # add_node: node.key < key < node.next
        return _Internal(key, _Leaf(node.key, node.value, key), _Leaf(key, value, node.next), 0), True
    if _next_is_left(key, node, s):
        left, grew = _insert_at(node.left, key, value, s)
        if grew and node.balance < 0:                                   # the left side was taller and grew: rotate
            if left.balance < 0:
                return _Internal(left.key, left.left, _Internal(node.key, left.right, node.right, 0), 0), False
            g = left.right                                              # double right rotation about g
            lb, rb = _double_rotation_balances(g.balance)
            return _Internal(g.key, _Internal(left.key, left.left, g.left, lb), _Internal(node.key, g.right, node.right, rb), 0), False
        return _Internal(node.key, left, node.right, node.balance - 1 if grew else node.balance), grew and node.balance == 0
    right, grew = _insert_at(node.right, key, value, s)
    if grew and node.balance > 0:                                       # the right side was taller and grew: rotate
        if right.balance > 0:
            return _Internal(right.key, _Internal(node.key, node.left, right.left, 0), right.right, 0), False
        g = right.left                                                  # double left rotation about g
        lb, rb = _double_rotation_balances(g.balance)
        return _Internal(g.key, _Internal(node.key, node.left, g.left, lb), _Internal(right.key, g.right, right.right, rb), 0), False
    return _Internal(node.key, node.left, right, node.balance + 1 if grew else node.balance), grew and node.balance == 0


def _label(n):
    if n.label is None:
        n.label = (_blake2b256(_LEAF_PREFIX, n.key, n.value, n.next) if n.leaf
                   else _blake2b256(_INTERNAL_PREFIX, bytes((n.balance & 0xff,)), _label(n.left), _label(n.right)))
    return n.label


class AvlError(Exception):
    """Input an AVL builder or proof producer refuses (the module docstring says how a caller answers one)."""

    def __init__(self, message, extra=None):
        super().__init__(message)
        self.code = 'invalid_field'
        self.extra = dict(extra) if extra else {}


def _is_object(v):
    """A JSON object or array: what JavaScript's typeof calls an object (null aside). An array has none of a row's or an
    entry's fields, so it is refused at its first field, as there."""
    return isinstance(v, (dict, list))


def _field(o, name, default=_MISSING):
    return o.get(name, default) if isinstance(o, dict) else default


def _is_bytes(v):
    return isinstance(v, (bytes, bytearray))


def insert_tree(entries):
    """Build an empty tree with one Insert per entry, in the order given: the lower level build_tree() builds on.
    entries: [{'key': ..., 'value': ...}], key 32 bytes (bytes or bytearray) strictly between the sentinel keys 00..00
    and ff..ff, value bytes of any length (hashed as they are). An Insert of a key already in the tree replaces its value
    (the crate's insert-or-update; build_tree() never relies on it). Returns a dict with root (an opaque node object),
    height, digest (66 lowercase hex characters: root label || height) and size (distinct inserted keys)."""
    if not isinstance(entries, (list, tuple)):
        raise AvlError('entries must be an array of {key, value} byte arrays')
    root, height, keys = _Leaf(_NEGATIVE_INFINITY, b'', _POSITIVE_INFINITY), 0, set()
    for i, e in enumerate(entries):
        extra = {'entry': i}
        if not _is_object(e):
            raise AvlError(f'entries[{i}] must be {{key, value}}', extra)
        key, value = _field(e, 'key'), _field(e, 'value')
        if not _is_bytes(key) or len(key) != KEY_LENGTH:
            raise AvlError(f'entries[{i}].key must be {KEY_LENGTH} bytes (bytes)', extra)
        key = bytes(key)
        if key <= _NEGATIVE_INFINITY or key >= _POSITIVE_INFINITY:
            raise AvlError(f'entries[{i}].key must lie strictly between the sentinel keys 00..00 and ff..ff', extra)
        if not _is_bytes(value):
            raise AvlError(f'entries[{i}].value must be bytes', extra)
        root, grew = _insert_at(root, key, bytes(value), [False])
        keys.add(key)
        if grew:
            height += 1
    if height > 255:
        raise RuntimeError('AVL+ tree height above 255')      # the crate asserts it; it needs some 2^177 leaves
    return {'root': root, 'height': height, 'digest': _label(root).hex() + format(height, '02x'), 'size': len(keys)}


def insert_digest(entries):
    """The digest after one Insert per entry, in order. See insert_tree() for input validation and update semantics."""
    return insert_tree(entries)['digest']


def r5_hex(digest_hex):
    """Wrap a strict 33-byte digest in the tracker's serialized R5 AvlTree constant (74 lowercase hex characters)."""
    if not isinstance(digest_hex, str) or not _DIGEST_HEX_RE.fullmatch(digest_hex):
        raise AvlError('digest must be 66 lowercase hex characters')
    return R5_PREFIX + digest_hex + R5_SUFFIX


def _query_key(key):
    if isinstance(key, str) and _KEY_HEX_RE.fullmatch(key):
        key = bytes.fromhex(key)
    elif _is_bytes(key) and len(key) == KEY_LENGTH:
        key = bytes(key)
    else:
        raise AvlError('key must be 32 bytes or 64 lowercase hex characters')
    if not _NEGATIVE_INFINITY < key < _POSITIVE_INFINITY:
        raise AvlError('key must lie strictly between the sentinel keys 00..00 and ff..ff')
    return key


def _proof_labels(root):
    """Validate the mutable node graph before using labels, including descendants behind cached siblings."""
    labels, heights, active = {}, {}, set()
    pending = [(root, 0, False)]
    while pending:
        node, depth, expanded = pending.pop()
        if type(node) not in (_Leaf, _Internal):
            raise AvlError('proof tree nodes must be AVL leaves or internal nodes')
        if depth > 255:
            raise AvlError('proof tree paths must contain at most 255 steps')
        identity = id(node)
        if expanded:
            active.remove(identity)
            if type(node) is _Leaf:
                label, height = _blake2b256(_LEAF_PREFIX, node.key, node.value, node.next), 0
            else:
                label = _blake2b256(_INTERNAL_PREFIX, bytes((node.balance & 0xff,)),
                                    labels[id(node.left)], labels[id(node.right)])
                height = 1 + max(heights[id(node.left)], heights[id(node.right)])
            if depth + height > 255:
                raise AvlError('proof tree paths must contain at most 255 steps')
            if node.label is not None and node.label != label:
                raise AvlError('proof tree cached label does not match its node')
            labels[identity], heights[identity] = label, height
            continue
        if identity in active:
            raise AvlError('proof tree must not contain cycles')
        if identity in labels:
            if depth + heights[identity] > 255:
                raise AvlError('proof tree paths must contain at most 255 steps')
            continue
        node_key, cached = getattr(node, 'key', None), getattr(node, 'label', _MISSING)
        if type(node_key) is not bytes or len(node_key) != KEY_LENGTH:
            raise AvlError('proof tree node key must be 32 bytes')
        if cached is not None and (type(cached) is not bytes or len(cached) != KEY_LENGTH):
            raise AvlError('proof tree cached label must be 32 bytes or None')
        if type(node) is _Leaf:
            value, next_key = getattr(node, 'value', None), getattr(node, 'next', None)
            if type(next_key) is not bytes or len(next_key) != KEY_LENGTH or node_key >= next_key:
                raise AvlError('proof tree leaf next key must be 32 bytes greater than its key')
            if type(value) is not bytes or len(value) != (0 if node_key == _NEGATIVE_INFINITY else 8):
                raise AvlError('proof leaf value must be an eight-byte tracker total (empty for the sentinel)')
        else:
            balance = getattr(node, 'balance', None)
            if not _NEGATIVE_INFINITY < node_key < _POSITIVE_INFINITY:
                raise AvlError('proof tree internal key must exclude the sentinel keys')
            if type(balance) is not int or balance not in (-1, 0, 1):
                raise AvlError('proof tree balance must be an integer from -1 to 1')
            if any(type(getattr(node, field, None)) not in (_Leaf, _Internal) for field in ('left', 'right')):
                raise AvlError('proof tree children must be AVL leaves or internal nodes')
        active.add(identity)
        pending.append((node, depth, True))
        if type(node) is _Internal:
            pending.extend(((node.right, depth + 1, False), (node.left, depth + 1, False)))
    return labels


def prove_key(tree, key):
    """Produce a valun-avl-proof/1 membership or absence proof for a tracker debt key. Steps run leaf to root.

    tree is a result of build_tree() or insert_tree(); tracker values must be u64s (eight bytes). A present zero total
    has found=True, while an absent key has found=False and total='0'. The caller supplies the trusted digest to the
    verifier separately; a proof does not establish which tracker or chain state committed it.
    Nodes are mutable, so proving validates the full graph and recomputes labels in linear time, without changing
    caches. Malformed nodes, stale labels, cycles and paths longer than 255 steps raise AvlError.
    """
    key = _query_key(key)
    if type(tree) is not dict or type(tree.get('root')) not in (_Leaf, _Internal):
        raise AvlError('tree must be a result of build_tree() or insert_tree()')
    labels = _proof_labels(tree['root'])
    node, state, steps = tree['root'], [False], []
    while type(node) is _Internal:
        left = _next_is_left(key, node, state)
        steps.append({'dir': 'L' if left else 'R', 'balance': node.balance,
                      'sibling': labels[id(node.right if left else node.left)].hex()})
        node = node.left if left else node.right
    return {'protocol': PROOF_PROTOCOL, 'query_key': key.hex(), 'found': state[0],
            'total': str(int.from_bytes(node.value, 'big')) if state[0] else '0',
            'leaf': {'key': node.key.hex(), 'value': node.value.hex(), 'next': node.next.hex()},
            'steps': list(reversed(steps))}


def verify_key_proof(proof, expected, expected_key=None):
    """Check a key proof against a trusted digest or serialized R5, optionally binding it to the requested key.

    Returns {'valid': False, 'reason': ...} for every invalid input, without raising. Success includes found,
    query_key, the exact decimal total, digest, and height. This checks the local proof format and commitment;
    obtaining a trusted tracker R5 and deciding its chain status remain the caller's responsibility.
    """
    try:
        return _verify_key_proof(proof, expected, expected_key)
    except Exception as error:
        try:
            reason = str(error) or 'invalid proof'
        except Exception:
            reason = 'invalid proof'
        return {'valid': False, 'reason': reason}


def _verify_key_proof(proof, expected, expected_key):
    def require(condition, reason):
        if not condition:
            raise AvlError(reason)

    require(isinstance(expected, str), 'expected must be a digest or serialized R5')
    if len(expected) == 74 and expected.startswith(R5_PREFIX) and expected.endswith(R5_SUFFIX):
        expected = expected[len(R5_PREFIX):-len(R5_SUFFIX)]
    require(_DIGEST_HEX_RE.fullmatch(expected), 'expected must be 66 lowercase hex characters or a tracker R5')
    require(type(proof) is dict, 'proof must be an object')
    require(isinstance(proof.get('protocol'), str) and proof['protocol'] == PROOF_PROTOCOL, 'unsupported proof protocol')
    query = proof.get('query_key')
    require(isinstance(query, str) and _KEY_HEX_RE.fullmatch(query), 'query_key must be 64 lowercase hex characters')
    key = bytes.fromhex(query)
    require(_NEGATIVE_INFINITY < key < _POSITIVE_INFINITY, 'query_key must exclude the sentinel keys')
    if expected_key is not None:
        require(isinstance(expected_key, str) and _KEY_HEX_RE.fullmatch(expected_key),
                'expected_key must be 64 lowercase hex characters')
        require(expected_key == query, 'query_key does not match expected_key')
    found, total, leaf = proof.get('found'), proof.get('total'), proof.get('leaf')
    require(type(found) is bool, 'found must be a boolean')
    require(isinstance(total, str), 'total must be a decimal string')
    require(type(leaf) is dict, 'leaf must be an object')
    for field in ('key', 'next'):
        require(isinstance(leaf.get(field), str) and _KEY_HEX_RE.fullmatch(leaf[field]),
                f'leaf.{field} must be 64 lowercase hex characters')
    require(isinstance(leaf.get('value'), str) and _VALUE_HEX_RE.fullmatch(leaf['value']),
            'leaf.value must be even-length lowercase hex')
    leaf_key, value, next_key = bytes.fromhex(leaf['key']), bytes.fromhex(leaf['value']), bytes.fromhex(leaf['next'])
    require(leaf_key < next_key, 'leaf.key must be less than leaf.next')
    require((leaf_key == _NEGATIVE_INFINITY and len(value) == 0) or
            (leaf_key != _NEGATIVE_INFINITY and len(value) == 8),
            'leaf.value must be an eight-byte total (empty for the sentinel)')
    if found:
        require(leaf_key == key, 'found proof leaf does not match query_key')
        require(total == str(int.from_bytes(value, 'big')), 'total does not match leaf.value')
    else:
        require(leaf_key < key < next_key, 'absence proof does not bracket query_key')
        require(total == '0', 'absent total must be 0')
    steps = proof.get('steps')
    require(isinstance(steps, list) and len(steps) <= 255, 'steps must be an array of at most 255 steps')
    label, height, all_left, all_right = _blake2b256(_LEAF_PREFIX, leaf_key, value, next_key), 0, True, True
    for step in steps:
        require(type(step) is dict, 'each step must be an object')
        direction, balance, sibling = step.get('dir'), step.get('balance'), step.get('sibling')
        require(isinstance(direction, str) and direction in ('L', 'R'), 'step.dir must be L or R')
        # By value, as JSON.parse reads it (Wave 33 parity sweep): 0.0 is 0 in the JavaScript client; never a bool.
        balance = _json_int(balance)
        require(balance in (-1, 0, 1), 'step.balance must be an integer from -1 to 1')
        require(isinstance(sibling, str) and _KEY_HEX_RE.fullmatch(sibling), 'step.sibling must be 64 lowercase hex characters')
        sibling = bytes.fromhex(sibling)
        if direction == 'L':
            left_height, right_height = height, height + balance
            left_label, right_label = label, sibling
            all_right = False
        else:
            left_height, right_height = height - balance, height
            left_label, right_label = sibling, label
            all_left = False
        require(left_height >= 0 and right_height >= 0, 'step balance implies a negative subtree height')
        height = 1 + max(left_height, right_height)
        label = _blake2b256(_INTERNAL_PREFIX, bytes((balance & 0xff,)), left_label, right_label)
    require(all_left == (leaf_key == _NEGATIVE_INFINITY), 'sentinel leaf must have an entirely left path')
    require(all_right == (next_key == _POSITIVE_INFINITY), 'final leaf must have an entirely right path')
    require(label.hex() == expected[:64], 'proof root does not match expected digest')
    require(height == int(expected[64:], 16), 'proof height does not match expected digest')
    return {'valid': True, 'found': found, 'query_key': query, 'total': total, 'digest': expected, 'height': height}


# ---------------------------------------------------------------------------------------------------------------------
# Notes.

_PUBKEY_RE = re.compile(r'0[23][0-9a-f]{64}')                  # a compressed public key, as lib/pilot/core.mjs KEY_RE
_DENOMINATION_RE = re.compile(r'(?:erg|token:[0-9a-f]{64})')   # as lib/basis.mjs checks the pilot denomination
_DECIMAL_RE = re.compile(r'(?:0|[1-9][0-9]{0,19})')            # digits only: no sign, space or leading zero; 2^64 has 20
MAX_SAFE_INTEGER = 2 ** 53 - 1                                 # JavaScript's Number.MAX_SAFE_INTEGER
U64_END = 1 << 64
# Every pattern is used with fullmatch: `$` would also match before a final newline.


def _note_key(issuer, recipient, denomination, where, extra):
    for field, v in (('issuer_pubkey', issuer), ('recipient_pubkey', recipient)):
        if not isinstance(v, str) or not _PUBKEY_RE.fullmatch(v):
            raise AvlError(f'{where}{field} must be a 33-byte compressed public key: 66 lowercase hex characters starting 02 or 03', extra)
    if not isinstance(denomination, str) or not _DENOMINATION_RE.fullmatch(denomination):
        raise AvlError(f'{where}denomination must be erg or token:<the token id, 64 lowercase hex characters>', extra)
    parts = [bytes.fromhex(issuer), bytes.fromhex(recipient)]
    if denomination != 'erg':
        parts.append(bytes.fromhex(denomination[len('token:'):]))
    return _blake2b256(*parts)


def _total_bytes(total, where, extra):
    """A total as the tracker stores it, a u64, as its 8 big-endian bytes (the module docstring says which values are
    taken and why)."""
    t = None
    if isinstance(total, bool):
        pass
    elif isinstance(total, int):
        t = total
    elif isinstance(total, str) and _DECIMAL_RE.fullmatch(total):
        t = int(total)
    elif isinstance(total, float) and total.is_integer() and abs(total) <= MAX_SAFE_INTEGER:
        t = int(total)
    if t is None:
        raise AvlError(f'{where} must be a whole number: a decimal string of digits, an int, or a float that is a safe integer '
                       '(a float above 2^53 - 1 may already have been rounded: pass the digits the tracker wrote, as a '
                       'string)', extra)
    if not 0 <= t < U64_END:
        raise AvlError(f'{where} must be from 0 to 2^64 - 1 (a tracker total is a u64)', extra)
    return t.to_bytes(8, 'big')


def debt_key(issuer_hex, recipient_hex, denomination='erg'):
    """A note's debt key, the key of its leaf: blake2b256(issuer || recipient || token id when the denomination is
    token:<id>). issuer_hex, recipient_hex: 33-byte compressed public keys as lowercase hex; denomination 'erg' or
    'token:<64 lowercase hex>'. Returns 32 bytes."""
    return _note_key(issuer_hex, recipient_hex, denomination, '', {})


def build_tree(rows):
    """Build the tree a tracker anchors for these notes: rows [{issuer_pubkey, recipient_pubkey, denomination?, total}],
    denomination 'erg' when absent, total a decimal string, an int or a float that is a safe integer, in [0, 2^64). A
    total is taken as given, so it must be exact: the digits the tracker wrote (the module docstring). The rows are
    sorted by debt key here, whatever order they come in; two rows with one debt key (one issuer, recipient and
    denomination) are refused, as are malformed public keys, denominations and totals (AvlError). Other fields of a row
    are ignored, and the rows are not changed. Returns a dict with root, height, digest and size, as insert_tree()."""
    if not isinstance(rows, (list, tuple)):
        raise AvlError('rows must be an array of notes {issuer_pubkey, recipient_pubkey, denomination, total}')
    entries = []
    for row, r in enumerate(rows):
        where, extra = f'rows[{row}].', {'row': row}
        if not _is_object(r):
            raise AvlError(f'rows[{row}] must be a note {{issuer_pubkey, recipient_pubkey, denomination, total}}', extra)
        denomination = _field(r, 'denomination', 'erg')           # absent: erg; present, it must be one (null is not)
        entries.append({'key': _note_key(_field(r, 'issuer_pubkey'), _field(r, 'recipient_pubkey'), denomination, where, extra),
                        'value': _total_bytes(_field(r, 'total'), f'{where}total', extra), 'row': row})
    entries.sort(key=lambda e: (e['key'], e['row']))
    for i in range(1, len(entries)):
        if entries[i - 1]['key'] == entries[i]['key']:
            first, again = entries[i - 1]['row'], entries[i]['row']
            raise AvlError(f'rows[{again}] has the debt key of rows[{first}]: a tracker holds one note per issuer, recipient '
                           'and denomination', {'row': again, 'duplicate_of': first})
    return insert_tree(entries)


def digest(rows):
    """The 66-character digest a tracker anchors for notes. See build_tree() for validation and debt-key sorting."""
    return build_tree(rows)['digest']
