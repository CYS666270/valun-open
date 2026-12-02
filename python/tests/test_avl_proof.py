"""Portable AVL key proofs against the existing Rust digest fixtures and hostile JSON-shaped inputs."""
import copy
import hashlib
import json
import os
import random
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
from valun import avl  # noqa: E402

with open(os.path.join(HERE, 'fixtures', 'avl-random.json'), encoding='utf-8') as fixture_file:
    FIXTURES = json.load(fixture_file)

ZERO, MAXIMUM = '00' * 32, 'ff' * 32


def key(number):
    return number.to_bytes(32, 'big')


def entries(numbers):
    return [{'key': key(number), 'value': total.to_bytes(8, 'big')} for number, total in numbers]


def fold_unchecked(proof):
    """Independent hash folding lets a maliciously constructed commitment reach semantic validation."""
    leaf = proof['leaf']
    label = hashlib.blake2b(b'\x00' + bytes.fromhex(leaf['key'] + leaf['value'] + leaf['next']), digest_size=32).digest()
    height = 0
    for step in proof['steps']:
        sibling = bytes.fromhex(step['sibling'])
        if step['dir'] == 'L':
            left, right = label, sibling
            left_height, right_height = height, height + step['balance']
        else:
            left, right = sibling, label
            left_height, right_height = height - step['balance'], height
        label = hashlib.blake2b(bytes((1, step['balance'] & 255)) + left + right, digest_size=32).digest()
        height = 1 + max(left_height, right_height)
    return label.hex() + format(height, '02x')


class ProofTests(unittest.TestCase):
    def valid(self, proof, digest, expected_key=None):
        before = copy.deepcopy(proof)
        result = avl.verify_key_proof(proof, digest, expected_key)
        self.assertEqual(result, {'valid': True, 'found': proof['found'], 'query_key': proof['query_key'],
                                  'total': proof['total'], 'digest': digest[2:-6] if len(digest) == 74 else digest,
                                  'height': int((digest[2:-6] if len(digest) == 74 else digest)[64:], 16)})
        self.assertEqual(proof, before, 'verification must not change its proof')
        return result

    def invalid(self, proof, digest, expected_key=None, reason=None):
        result = avl.verify_key_proof(proof, digest, expected_key)
        self.assertIs(result.get('valid'), False)
        self.assertIsInstance(result.get('reason'), str)
        self.assertTrue(result['reason'])
        if reason:
            self.assertIn(reason, result['reason'])

    def test_r5_constants_and_strict_digest_wrapper(self):
        self.assertEqual(avl.PROOF_PROTOCOL, 'valun-avl-proof/1')
        self.assertEqual((avl.R5_PREFIX, avl.R5_SUFFIX), ('64', '032000'))
        digest = FIXTURES['empty_digest']
        self.assertEqual(avl.r5_hex(digest), '64' + digest + '032000')
        self.assertEqual(len(avl.r5_hex(digest)), 74)
        for bad in (None, False, 33, bytes.fromhex(digest), '', digest.upper(), digest + '\n', digest[:-1],
                    digest + '00', ' ' + digest, avl.r5_hex(digest)):
            with self.subTest(bad=bad), self.assertRaises(avl.AvlError):
                avl.r5_hex(bad)

    def test_builders_keep_existing_fixture_digests_and_count_unique_keys(self):
        empty = avl.insert_tree([])
        self.assertEqual(set(empty), {'root', 'height', 'digest', 'size'})
        self.assertEqual((empty['height'], empty['size'], empty['digest']), (0, 0, FIXTURES['empty_digest']))
        for case in FIXTURES['entry_vectors']:
            source = [{'key': bytes.fromhex(k), 'value': bytes.fromhex(v)} for k, v in case['entries']]
            before = copy.deepcopy(source)
            tree = avl.insert_tree(source)
            self.assertEqual(tree['digest'], case['digest'])
            self.assertEqual(tree['size'], len({entry['key'] for entry in source}))
            self.assertEqual(tree['height'], int(case['digest'][64:], 16))
            self.assertEqual(source, before)
        for case in FIXTURES['rows_cases']:
            rows = copy.deepcopy(case['rows'])
            tree = avl.build_tree(tuple(reversed(rows)))
            self.assertEqual((tree['digest'], tree['size']), (case['debt_key_order'], len(rows)))
            self.assertEqual(rows, case['rows'])
        source = [{'key': bytearray(key(7)), 'value': bytearray((9).to_bytes(8, 'big'))}]
        tree = avl.insert_tree(source)
        source[0]['key'][0] = 99
        source[0]['value'][0] = 99
        self.valid(avl.prove_key(tree, key(7)), tree['digest'])

    def test_builder_refusals_keep_the_existing_error_metadata(self):
        row = FIXTURES['rows_cases'][0]['rows'][0]
        for builder in (avl.build_tree, avl.digest):
            with self.assertRaises(avl.AvlError) as error:
                builder([row, row])
            self.assertEqual(error.exception.extra, {'row': 1, 'duplicate_of': 0})
            with self.assertRaises(avl.AvlError) as error:
                builder([dict(row, total=True)])
            self.assertEqual(error.exception.extra, {'row': 0})
        for builder in (avl.insert_tree, avl.insert_digest):
            with self.assertRaises(avl.AvlError) as error:
                builder([{'key': bytes(32), 'value': b''}])
            self.assertEqual(error.exception.extra, {'entry': 0})

    def test_membership_and_every_gap_verify_against_rust_entry_vectors(self):
        for case in FIXTURES['entry_vectors']:
            source = [{'key': bytes.fromhex(k), 'value': bytes.fromhex(v)} for k, v in case['entries']]
            tree = avl.insert_tree(source)
            current = {entry['key']: entry['value'] for entry in source}
            for k, value in current.items():
                with self.subTest(order=case['order'], key=k.hex()):
                    proof = avl.prove_key(tree, k)
                    self.assertEqual(set(proof), {'protocol', 'query_key', 'found', 'total', 'leaf', 'steps'})
                    self.assertEqual(proof['leaf']['key'], k.hex())
                    self.assertIs(proof['found'], True)
                    self.assertEqual(proof['total'], str(int.from_bytes(value, 'big')))
                    self.assertEqual(fold_unchecked(proof), case['digest'], 'steps run bottom-up')
                    self.valid(proof, case['digest'], k.hex())
                    self.valid(proof, avl.r5_hex(case['digest']), k.hex())
                    self.assertEqual(avl.prove_key(tree, k.hex()), proof)
            boundaries = [0] + [int.from_bytes(k, 'big') for k in sorted(current)] + [(1 << 256) - 1]
            for low, high in zip(boundaries, boundaries[1:]):
                if high - low > 1:
                    query = key((low + high) // 2)
                    proof = avl.prove_key(tree, query)
                    self.assertIs(proof['found'], False)
                    self.assertEqual(proof['total'], '0')
                    self.assertEqual((proof['leaf']['key'], proof['leaf']['next']), (key(low).hex(), key(high).hex()))
                    self.valid(proof, case['digest'], query.hex())

    def test_sorted_row_tree_proves_zero_maximum_and_large_exact_totals(self):
        seen = set()
        for case in FIXTURES['rows_cases']:
            tree = avl.build_tree(case['rows'])
            for row in case['rows']:
                query = avl.debt_key(row['issuer_pubkey'], row['recipient_pubkey'], row['denomination'])
                proof = avl.prove_key(tree, query)
                self.assertIs(proof['found'], True)
                self.assertEqual(proof['total'], row['total'])
                self.valid(proof, case['debt_key_order'], query.hex())
                seen.add(int(row['total']))
        self.assertIn(0, seen)
        self.assertIn((1 << 64) - 1, seen)
        self.assertTrue(any(total > (1 << 53) for total in seen))

    def test_random_shapes_cover_all_balances_and_found_separator_routing(self):
        rng, balances, directions = random.Random(62), set(), set()
        for count in (1, 2, 3, 7, 32, 127):
            source = entries([(number, number * 17) for number in rng.sample(range(2, 2000, 2), count)])
            tree = avl.insert_tree(source)
            for query in [entry['key'] for entry in source] + [key(1), key(1999)]:
                proof = avl.prove_key(tree, query)
                self.valid(proof, tree['digest'], query.hex())
                balances.update(step['balance'] for step in proof['steps'])
                directions.update(step['dir'] for step in proof['steps'])
            if count > 1:
                separator = tree['root'].key
                proof = avl.prove_key(tree, separator)
                self.assertIs(proof['found'], True)
                self.assertEqual(proof['leaf']['key'], separator.hex())
                self.assertEqual(proof['steps'][-1]['dir'], 'R')
                self.assertTrue(all(step['dir'] == 'L' for step in proof['steps'][:-1]))
        self.assertEqual(balances, {-1, 0, 1})
        self.assertEqual(directions, {'L', 'R'})

    def test_empty_tree_and_boundary_keys(self):
        tree = avl.build_tree([])
        for query in (key(1), key((1 << 256) - 2), b'\x80' * 32):
            proof = avl.prove_key(tree, query)
            self.assertEqual(proof['leaf'], {'key': ZERO, 'value': '', 'next': MAXIMUM})
            self.assertEqual(proof['steps'], [])
            self.assertIs(proof['found'], False)
            self.valid(proof, FIXTURES['empty_digest'], query.hex())
        tree = avl.insert_tree(entries([(1, 0), ((1 << 256) - 2, (1 << 64) - 1)]))
        for query in (key(1), key((1 << 256) - 2), key(2)):
            self.valid(avl.prove_key(tree, query), tree['digest'])

    def test_producer_refuses_bad_query_keys_trees_and_non_tracker_values(self):
        tree = avl.build_tree([])
        for bad in (None, True, 7, '', ZERO, MAXIMUM, bytes(32), b'\xff' * 32, 'AB' * 32, 'ab' * 31,
                    'ab' * 33, 'ab' * 32 + '\n', b'\x01' * 31, [1] * 32):
            with self.subTest(bad=bad), self.assertRaises(avl.AvlError):
                avl.prove_key(tree, bad)
        for bad in (None, [], {}, {'root': {}}, {'root': None}):
            with self.assertRaises(avl.AvlError):
                avl.prove_key(bad, key(7))
        for value in (b'', b'\x01', b'\x01' * 9):
            tree = avl.insert_tree([{'key': key(7), 'value': value}])
            with self.assertRaises(avl.AvlError):
                avl.prove_key(tree, key(7))

    def test_producer_refuses_mutated_children_and_missing_node_fields(self):
        for child in ('left', 'right'):
            for replacement in (None, {}, [], False, 7, b'node', object()):
                tree = avl.insert_tree(entries([(7, 4)]))
                setattr(tree['root'], child, replacement)
                for query in (key(1), key(7)):
                    with self.subTest(child=child, replacement=replacement, query=query), self.assertRaises(avl.AvlError):
                        avl.prove_key(tree, query)
        for location, fields in (('root', ('key', 'left', 'right', 'balance', 'label')),
                                 ('left', ('key', 'value', 'next', 'label')),
                                 ('right', ('key', 'value', 'next', 'label'))):
            for field in fields:
                tree = avl.insert_tree(entries([(7, 4)]))
                node = tree['root'] if location == 'root' else getattr(tree['root'], location)
                delattr(node, field)
                with self.subTest(location=location, field=field), self.assertRaises(avl.AvlError):
                    avl.prove_key(tree, key(7))

    def test_producer_refuses_malformed_node_fields_on_path_and_siblings(self):
        fields = {'key': (None, {}, '', b'', key(7)[:-1], bytearray(key(7))),
                  'label': (False, {}, '', b'', b'\x00' * 31)}
        for location in ('root', 'left', 'right'):
            for field, values in fields.items():
                for value in values:
                    tree = avl.insert_tree(entries([(7, 4)]))
                    node = tree['root'] if location == 'root' else getattr(tree['root'], location)
                    setattr(node, field, value)
                    with self.subTest(location=location, field=field, value=value), self.assertRaises(avl.AvlError):
                        avl.prove_key(tree, key(7))
        for field, values in {'key': (bytes(32), b'\xff' * 32),
                              'balance': (None, {}, False, True, -2, 2, 0.0, '0')}.items():
            for value in values:
                tree = avl.insert_tree(entries([(7, 4)]))
                setattr(tree['root'], field, value)
                with self.subTest(field=field, value=value), self.assertRaises(avl.AvlError):
                    avl.prove_key(tree, key(7))
        for location in ('left', 'right'):
            fields = {'next': (None, {}, '', b'', key(7)[:-1], bytes(32), key(7) if location == 'right' else bytes(32)),
                      'value': (None, {}, '', False, b'\x00', b'\x00' * 9,
                                b'\x00' * 8 if location == 'left' else b'')}
            for field, values in fields.items():
                for value in values:
                    tree = avl.insert_tree(entries([(7, 4)]))
                    setattr(getattr(tree['root'], location), field, value)
                    with self.subTest(location=location, field=field, value=value), self.assertRaises(avl.AvlError):
                        avl.prove_key(tree, key(7))

    def test_producer_checks_descendants_behind_cached_sibling_labels(self):
        for field, value in (('key', None), ('next', {}), ('value', None), ('label', False)):
            tree = avl.insert_tree(entries([(number, number) for number in range(1, 16)]))
            sibling = tree['root'].right
            self.assertIsNotNone(sibling.label)
            descendant = sibling
            while not descendant.leaf:
                descendant = descendant.left
            setattr(descendant, field, value)
            with self.subTest(field=field), self.assertRaises(avl.AvlError):
                avl.prove_key(tree, key(1))
        for location, field, value in (('root', 'label', b'\x00' * 32),
                                       ('right', 'value', (5).to_bytes(8, 'big'))):
            tree = avl.insert_tree(entries([(7, 4)]))
            node = tree['root'] if location == 'root' else tree['root'].right
            setattr(node, field, value)
            with self.subTest(location=location, field=field), self.assertRaisesRegex(avl.AvlError, 'cached label'):
                avl.prove_key(tree, key(1))

    def test_producer_refuses_path_and_cached_sibling_cycles(self):
        for child, query in (('left', key(1)), ('right', key(100))):
            tree = avl.insert_tree(entries([(7, 4)]))
            setattr(tree['root'], child, tree['root'])
            with self.subTest(child=child), self.assertRaisesRegex(avl.AvlError, 'cycles'):
                avl.prove_key(tree, query)
        for link_to_root in (False, True):
            tree = avl.insert_tree(entries([(number, number) for number in range(1, 16)]))
            sibling = tree['root'].right
            sibling.left = tree['root'] if link_to_root else sibling
            with self.subTest(link_to_root=link_to_root), self.assertRaisesRegex(avl.AvlError, 'cycles'):
                avl.prove_key(tree, key(1))

    def test_producer_path_depth_boundary_including_sibling_subtrees(self):
        # A synthetic spine reaches the byte-sized depth limit without allocating an enormous balanced tree.
        root = avl._Leaf(bytes(32), b'', key(8))
        sibling = avl._Leaf(key(8), (4).to_bytes(8, 'big'), b'\xff' * 32)
        for _ in range(255):
            root = avl._Internal(key(8), root, sibling, 0)
        proof = avl.prove_key({'root': root}, key(7))
        self.assertEqual(len(proof['steps']), 255)
        self.valid(proof, fold_unchecked(proof), key(7).hex())
        self.assertIsNone(root.label, 'proof validation must not fill or change cached labels')
        root = avl._Internal(key(8), root, sibling, 0)
        for query in (key(7), key(8)):
            with self.subTest(query=query), self.assertRaisesRegex(avl.AvlError, '255'):
                avl.prove_key({'root': root}, query)

    def test_malformed_top_level_fields_and_expected_commitments_never_raise(self):
        tree = avl.insert_tree(entries([(7, 4), (12, 0), (19, 25)]))
        proof = avl.prove_key(tree, key(12))
        for bad in (None, False, 0, 1.5, '', [], (), b'proof'):
            self.invalid(bad, tree['digest'])
        fields = {'protocol': [None, '', 'valun-avl-proof/2', True, []],
                  'query_key': [None, 7, ZERO, MAXIMUM, 'AB' * 32, 'ab' * 31, 'ab' * 33, 'ab' * 32 + '\n'],
                  'found': [None, 0, 1, 'true', []], 'total': [None, 0, 4.0, True, '00', '+0', '-0', '0\n'],
                  'leaf': [None, [], '', True], 'steps': [None, (), {}, 'steps', [None], [[]]]}
        for field, values in fields.items():
            changed = copy.deepcopy(proof)
            del changed[field]
            self.invalid(changed, tree['digest'])
            for value in values:
                with self.subTest(field=field, value=value):
                    changed = copy.deepcopy(proof)
                    changed[field] = value
                    self.invalid(changed, tree['digest'])
        digest, r5 = tree['digest'], avl.r5_hex(tree['digest'])
        for bad in (None, True, 3, [], bytes.fromhex(digest), '', digest.upper(), digest + '\n', digest[:-1],
                    '0x' + digest, '65' + r5[2:], r5[:-6] + '012000', r5[:-6] + '032001', r5 + '\n'):
            self.invalid(proof, bad)
        for bad in (False, 12, key(12), ZERO, MAXIMUM, key(7).hex(), 'AB' * 32, 'ab' * 32 + '\n'):
            self.invalid(proof, digest, bad)

    def test_malformed_leaf_and_step_fields_never_raise(self):
        tree = avl.insert_tree(entries([(7, 4), (12, 0), (19, 25)]))
        proof = avl.prove_key(tree, key(12))
        fields = {'key': [None, 0, '', 'AB' * 32, 'ab' * 31, MAXIMUM, key(19).hex(), key(12).hex() + '\n'],
                  'next': [None, [], '', 'AB' * 32, 'ab' * 33, ZERO, key(12).hex()],
                  'value': [None, 0, '', '0', 'gg', 'AB' * 8, '00' * 7, '00' * 9, '00' * 8 + '\n']}
        for field, values in fields.items():
            changed = copy.deepcopy(proof)
            del changed['leaf'][field]
            self.invalid(changed, tree['digest'])
            for value in values:
                with self.subTest(field=field, value=value):
                    changed = copy.deepcopy(proof)
                    changed['leaf'][field] = value
                    self.invalid(changed, tree['digest'])
        fields = {'dir': [None, 0, '', 'l', 'left', []],
                  'balance': [None, False, True, -2, 2, -2.0, 0.5, '0', []],
                  'sibling': [None, 0, '', 'AB' * 32, 'ab' * 31, 'ab' * 33, 'ab' * 32 + '\n']}
        for field, values in fields.items():
            changed = copy.deepcopy(proof)
            del changed['steps'][0][field]
            self.invalid(changed, tree['digest'])
            for value in values:
                with self.subTest(field=field, value=value):
                    changed = copy.deepcopy(proof)
                    changed['steps'][0][field] = value
                    self.invalid(changed, tree['digest'])

    def test_a_step_balance_is_read_by_value_as_json_parse_reads_it(self):
        # Wave 33 parity sweep: JSON.parse reads 0.0 and 0 (1.0 and 1) as one number, so the JavaScript client cannot
        # refuse 0.0; this one reads it by value too, and a card packet gets one verdict from both.
        tree = avl.insert_tree(entries([(7, 4), (12, 0), (19, 25)]))
        proof = avl.prove_key(tree, key(12))
        changed = copy.deepcopy(proof)
        changed['steps'][0]['balance'] = float(proof['steps'][0]['balance'])
        self.assertIs(avl.verify_key_proof(proof, tree['digest'], key(12).hex())['valid'], True)
        self.assertIs(avl.verify_key_proof(changed, tree['digest'], key(12).hex())['valid'], True)

    def test_changes_to_path_leaf_total_found_and_query_are_rejected(self):
        tree = avl.insert_tree(entries([(7, 4), (12, 0), (19, 25), (25, (1 << 64) - 1)]))
        original = avl.prove_key(tree, key(19))
        changes = [lambda p: p.update(total='24'), lambda p: p.update(found=False),
                   lambda p: p.update(query_key=key(12).hex()),
                   lambda p: p['leaf'].update(value=(26).to_bytes(8, 'big').hex()),
                   lambda p: p['leaf'].update(next=key(26).hex()),
                   lambda p: p['steps'][0].update(sibling='aa' * 32),
                   lambda p: p['steps'][0].update(dir='L' if p['steps'][0]['dir'] == 'R' else 'R'),
                   lambda p: p['steps'].reverse(), lambda p: p['steps'].pop()]
        for change in changes:
            proof = copy.deepcopy(original)
            change(proof)
            self.invalid(proof, tree['digest'])
        self.invalid(original, tree['digest'][:64] + 'ff', reason='height')
        absent = avl.prove_key(tree, key(20))
        for query in (key(19).hex(), key(25).hex(), key(7).hex()):
            self.invalid(dict(absent, query_key=query), tree['digest'], reason='bracket')
        self.invalid(dict(absent, total='1'), tree['digest'])
        self.invalid(dict(absent, found=True), tree['digest'])

    def test_semantic_checks_reject_malformed_trees_even_when_hash_matches(self):
        tree = avl.insert_tree(entries([(7, 4)]))
        found = avl.prove_key(tree, key(7))
        absent = avl.prove_key(tree, key(1))
        changed = copy.deepcopy(absent)
        changed['leaf']['value'] = '00' * 8
        self.invalid(changed, fold_unchecked(changed), reason='sentinel')
        for direction, balance in (('L', -1), ('R', 1)):
            changed = copy.deepcopy(found)
            changed['steps'] = [{'dir': direction, 'balance': balance, 'sibling': 'ab' * 32}]
            self.invalid(changed, fold_unchecked(changed), reason='negative')
        changed = copy.deepcopy(absent)
        changed['steps'] = [{'dir': 'R', 'balance': 0, 'sibling': 'ab' * 32}]
        self.invalid(changed, fold_unchecked(changed), reason='left path')
        changed = copy.deepcopy(found)
        changed['steps'] = [{'dir': 'L', 'balance': 0, 'sibling': 'ab' * 32},
                            {'dir': 'R', 'balance': 0, 'sibling': 'cd' * 32}]
        self.invalid(changed, fold_unchecked(changed), reason='right path')
        for original in (found, absent):
            changed = copy.deepcopy(original)
            changed['steps'] = []
            self.invalid(changed, fold_unchecked(changed))

    def test_step_count_boundary_and_unexpected_python_objects(self):
        proof = avl.prove_key(avl.insert_tree(entries([(7, 4)])), key(7))
        proof['steps'] = [{'dir': 'R', 'balance': 0, 'sibling': 'ab' * 32} for _ in range(255)]
        self.valid(proof, fold_unchecked(proof))
        proof['steps'].append(dict(proof['steps'][0]))
        self.invalid(proof, 'ab' * 32 + 'ff', reason='255')

        class BrokenDict(dict):
            def get(self, *args):
                raise RuntimeError('broken mapping')

        self.invalid(BrokenDict(), FIXTURES['empty_digest'], reason='object')
        proof = avl.prove_key(avl.insert_tree(entries([(7, 4)])), key(7))
        changed = copy.deepcopy(proof)
        changed['leaf'] = BrokenDict(changed['leaf'])
        self.invalid(changed, fold_unchecked(proof), reason='object')
        changed = copy.deepcopy(proof)
        changed['steps'][0] = BrokenDict(changed['steps'][0])
        self.invalid(changed, fold_unchecked(proof), reason='object')

        class BrokenError(Exception):
            def __str__(self):
                raise RuntimeError('cannot format this error')

        class BrokenString(str):
            def __eq__(self, other):
                raise BrokenError()

        changed = copy.deepcopy(proof)
        changed['protocol'] = BrokenString(avl.PROOF_PROTOCOL)
        self.invalid(changed, fold_unchecked(proof), reason='invalid proof')


if __name__ == '__main__':
    unittest.main()
