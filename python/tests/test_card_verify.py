"""Portable budget-card witnesses and independent tracker-box reads, entirely offline.

The proof fixtures are generated from real AVL trees.  The server and chain source
are separate fakes, so a server's own hash, total or anchor claim cannot satisfy a
check against the independently read R5.
"""
import contextlib
import copy
import hashlib
import io
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
from valun import audit, avl, card_verify, cli, client as vc  # noqa: E402

SERVER, EXPLORER, NODE = 'http://valun.invalid', 'http://explorer.invalid', 'http://node.invalid:9052'
NFT, OTHER_NFT = 'd1' * 32, 'd2' * 32
BOX, NEW_BOX, TX = 'b5' * 32, 'b6' * 32, 'e7' * 32
ME = 'vp_a1a1a1a1a1a1'
A, OLD, B, C = '02' + '11' * 32, '03' + '22' * 32, '02' + '33' * 32, '03' + '44' * 32
HEIGHT = 645189
KEY_OWNERSHIP = ('that agent_pubkeys a verified signed mandate does not name (unproved_agent_pubkeys: earlier or '
                 'unrelated keys) belong to this agent')
DOES_NOT_PROVE = ['that unlisted edges are absent', 'redemptions or outstanding balances',
                  'mandate authenticity', KEY_OWNERSHIP, 'solvency']
EXPLORER_LAG_HINT = ('if the public explorer lags /pilot/v1/chain, re-run with --node <ergo-node-url> '
                     'to read from an indexed Ergo node')


def hashed_card(card):
    """The public card hash formula, independently assembled from the named fields."""
    content = {'card': card['card'], 'network': card['network'], 'agent': card['agent']['id'],
               'mandate': card['mandate']}
    return hashlib.sha256(json.dumps(content, sort_keys=True, ensure_ascii=False,
                                     separators=(',', ':')).encode('utf-8')).hexdigest()


def packet():
    rows = [{'issuer_pubkey': A, 'recipient_pubkey': B, 'total': '12'},
            {'issuer_pubkey': B, 'recipient_pubkey': A, 'total': '7'},
            {'issuer_pubkey': OLD, 'recipient_pubkey': C, 'total': '0'}]
    tree = avl.build_tree(rows)
    edges = []
    for issuer, recipient, total in ((A, B, '12'), (B, A, '7'), (OLD, C, '0'), (A, C, None)):
        key = avl.debt_key(issuer, recipient)
        edges.append({'direction': 'owes' if issuer in (A, OLD) else 'holds',
                      'issuer_pubkey': issuer, 'recipient_pubkey': recipient, 'debt_key': key.hex(),
                      'recorded_total': total, 'live_total': '99', 'redeemed_total': '20', 'outstanding': '79',
                      'avl_proof': avl.prove_key(tree, key)})
    digest = tree['digest']
    card = {'card': 1, 'network': 'valun-testnet-1', 'unit': 'nanoERG',
            'agent': {'id': ME, 'handle': 'alice', 'display_name': 'Alice'},
            'mandate': {'version': 4, 'may_issue_credit': True, 'per_deal': 30,
                        'outstanding_cap': 40, 'objective': 'Write caf\u00e9 briefs.'},
            'room': {'outstanding': 9, 'room_left': 31},
            'backing': {'remaining': 3}, 'record': {'completed': 3},
            'anchor_proof': {'protocol': 'valun-card-proof/1', 'construction': 'basis-avl/1',
                             'proof_protocol': 'valun-avl-proof/1', 'tracker_nft_id': NFT,
                             'denomination': 'erg', 'tree': 'committed', 'tree_digest': digest,
                             'r5_hex': avl.r5_hex(digest), 'note_count': len(rows),
                             'chain_anchor': {'on_chain': True, 'confirmed_box_id': BOX,
                                              'confirmed_height': HEIGHT, 'confirmed_digest': digest,
                                              'matches_confirmed_box': True, 'live_digest': digest,
                                              'live_matches_confirmed_box': True, 'pending_tx_id': None},
                             'agent_pubkeys': [A, OLD], 'edges': edges,
                             'read_at': '2026-11-29T12:00:00.000Z',
                             'what_this_means': 'The server supplies the list of edges.'}}
    card['card_hash'] = hashed_card(card)
    return card


def hashed_commitment(card):
    """Independently assemble the public commitment formula, including its projected state."""
    commitment = card['card_commitment']
    content = {'protocol': 'valun-card-commitment/1', 'card': 1, 'network': card['network'], 'unit': card['unit'],
               'agent_id': card['agent']['id'], 'card_hash': hashed_card(card), 'mandate': card['mandate'],
               'room': commitment['room'], 'backing': commitment['backing']}
    return hashlib.sha256(json.dumps(content, sort_keys=True, ensure_ascii=False,
                                     separators=(',', ':')).encode('utf-8')).hexdigest()


def committed_packet():
    card = packet()
    card['backing'] = {'active': 1, 'total_cap': 10, 'remaining': 3, 'public': [
        {'guarantee_id': 'vg_0123456789abcdef', 'backer': {'id': 'vp_b0b0b0b0b0b0', 'handle': 'bob'},
         'cap': 10, 'remaining': 3, 'expires_at': '2026-12-31T00:00:00.000Z'},
    ]}
    card['card_commitment'] = {
        'protocol': 'valun-card-commitment/1', 'covers': ['mandate', 'room', 'backing'],
        'card_hash': hashed_card(card), 'room': {'outstanding': 9, 'room_left': 31},
        'backing': {'active': 1, 'total_cap': 10, 'remaining': 3, 'public_guarantees': [
            {'guarantee_id': 'vg_0123456789abcdef', 'backer_id': 'vp_b0b0b0b0b0b0', 'cap': 10,
             'remaining': 3, 'expires_at': '2026-12-31T00:00:00.000Z'},
        ]},
    }
    card['card_commitment']['state_hash'] = hashed_commitment(card)
    # As the server's budgetCardProof: the anchor proof names the committed state it was served with.
    card['anchor_proof']['card_state_hash'] = card['card_commitment']['state_hash']
    return card


def source_box(card=None, box_id=BOX):
    card = packet() if card is None else card
    return {'boxId': box_id, 'transactionId': TX, 'creationHeight': HEIGHT,
            'assets': [{'tokenId': NFT, 'amount': 1, 'index': 0}],
            'additionalRegisters': {'R5': {'serializedValue': card['anchor_proof']['r5_hex']}},
            'spentTransactionId': None, 'mainChain': True}


class MemStore:
    def __init__(self, server=SERVER, pins=None):
        self.state = {'server': server}
        if pins is not None:
            self.state['pins'] = {'tracker_nft_id': pins, 'denomination': 'erg'}

    def token(self):
        return 'vpa_never-send-this-token'

    def secret(self):
        raise AssertionError('a public verification must never read a signing key')

    def save(self):
        raise AssertionError('a public verification must never write the profile')

    def save_credentials(self, *_args):
        raise AssertionError('a public verification must never save credentials')


class World:
    def __init__(self, card=None, server=SERVER, pins=None):
        self.cards = [packet() if card is None else card]
        self.card_reads = 0
        self.server, self.client_reads, self.source_reads, self.sleeps = server, [], [], []
        self.boxes = [source_box(self.cards[0])]
        self.network = 'testnet'
        self.backer = {'agent': {'id': ME}, 'backing': {'remaining': 3}}
        self.client = vc.Client(MemStore(server=server, pins=pins), server=server)

    def request(self, method, path, body=None, auth=True, token=None):
        self.client_reads.append((method, path, body, auth, token))
        if method != 'GET' or body is not None or auth or token is not None:
            raise AssertionError('only unauthenticated GET reads are allowed')
        if path == '/pilot/v1/participants':
            return [{'id': ME, 'handle': 'alice'}]
        if path == f'/pilot/v1/participants/{ME}/card?proof=1':
            value = self.cards[min(self.card_reads, len(self.cards) - 1)]
            self.card_reads += 1
            if isinstance(value, Exception):
                raise value
            return copy.deepcopy(value)
        if path == f'/pilot/v1/participants/{ME}/backer':
            return copy.deepcopy(self.backer)
        raise AssertionError(f'unexpected client read: {method} {path}')

    def get(self, url):
        self.source_reads.append(url)
        if url == f'{EXPLORER}/api/v1/boxes/unspent/byTokenId/{NFT}?offset=0&limit=10':
            return {'items': copy.deepcopy(self.boxes), 'total': len(self.boxes)}
        if url == f'{EXPLORER}/api/v1/networkState':
            return {'height': HEIGHT + 20}
        if url == f'{NODE}/info':
            return {'network': self.network, 'fullHeight': HEIGHT + 20}
        if url == f'{NODE}/blockchain/box/unspent/byTokenId/{NFT}?offset=0&limit=10':
            boxes = copy.deepcopy(self.boxes)
            for box in boxes:
                box['additionalRegisters']['R5'] = box['additionalRegisters']['R5']['serializedValue']
            return boxes
        raise AssertionError(f'unexpected source read: {url}')

    def check(self, **kwargs):
        kwargs.setdefault('explorer', EXPLORER)
        kwargs.setdefault('tracker_nft', NFT)
        with mock.patch.object(vc.Client, 'request', self.request), \
                mock.patch.object(audit, 'get_json', self.get), \
                mock.patch.object(card_verify.time, 'sleep', self.sleeps.append):
            return card_verify.verify_card_on_chain(self.client, ME, **kwargs)


class PacketVerification(unittest.TestCase):
    def assert_invalid(self, card, **kwargs):
        result = card_verify.verify_card_packet(card, **kwargs)
        self.assertIs(result['valid'], False, result)
        self.assertTrue(result.get('reason'), result)
        self.assertEqual(result['edge_coverage'], 'server_supplied_only')
        self.assertEqual(result['does_not_prove'], DOES_NOT_PROVE)
        return result

    def test_membership_absence_and_old_agent_key_against_independent_r5(self):
        card = packet()
        result = card_verify.verify_card_packet(card, card['anchor_proof']['r5_hex'], NFT)
        self.assertIs(result['valid'], True, result)
        self.assertEqual((result['card_hash'], result['tracker_nft_id'], result['digest'], result['edge_count']),
                         (card['card_hash'], NFT, card['anchor_proof']['tree_digest'], 4))
        self.assertEqual([edge['found'] for edge in result['edges']], [True, True, True, False])
        self.assertEqual([edge['total'] for edge in result['edges']], ['12', '7', '0', '0'])
        self.assertEqual(result['edge_coverage'], 'server_supplied_only')
        self.assertEqual(result['does_not_prove'], DOES_NOT_PROVE)
        self.assertIs(result['commitment_verified'], False)

    def test_card_version_is_exactly_the_number_one(self):
        for version in (0, 2, -1, True, False, 1.5, '1', None):
            card = packet()
            card['card'] = version
            card['card_hash'] = hashed_card(card)
            with self.subTest(version=version, type=type(version).__name__):
                self.assert_invalid(card)
        # JSON 1.0 is the number 1 to JSON.parse, so to the server and the JavaScript client: the same card, the same hash
        # (fuzz case 1484). Refusing it here alone would make one card valid in one client and invalid in the other.
        card = packet()
        card['card'] = 1.0
        self.assertIs(card_verify.verify_card_packet(card)['valid'], True)

    def test_card_state_hash_binds_the_proof_to_the_committed_state(self):
        card = committed_packet()
        self.assertIs(card_verify.verify_card_packet(card)['valid'], True)
        for value in (None, '00' * 32, card['anchor_proof']['card_state_hash'].upper(), 1, 'missing'):
            card = committed_packet()
            if value == 'missing':
                del card['anchor_proof']['card_state_hash']
            else:
                card['anchor_proof']['card_state_hash'] = value
            with self.subTest(card_state_hash=value):
                result = self.assert_invalid(card)
                self.assertEqual((result['code'], result['reason']),
                                 ('card_state_hash_mismatch', 'card_state_hash_mismatch'))
        # A proof that names a committed state beside a card that shows none was copied, or its commitment stripped.
        card = committed_packet()
        del card['card_commitment']
        result = self.assert_invalid(card)
        self.assertEqual(result['code'], 'card_state_hash_mismatch')

    def test_without_a_signed_mandate_no_agent_key_is_bound(self):
        result = card_verify.verify_card_packet(packet())
        self.assertIs(result['valid'], True, result)
        self.assertEqual((result['mandate_verified'], result['mandate_in_force'], result['mandate_agent_pubkey']),
                         (False, False, None))
        self.assertEqual(result['unproved_agent_pubkeys'], [A, OLD])
        self.assertEqual([(e['direction'], e['key_bound']) for e in result['edges']],
                         [('owes', False), ('holds', False), ('owes', False), ('owes', False)])
        self.assertIn(KEY_OWNERSHIP, result['does_not_prove'])
        strict = card_verify.verify_card_packet(packet(), strict_identity=True)
        self.assertEqual((strict['valid'], strict['code']), (False, 'unbound_agent_pubkeys'))
        for flag in (1, 'yes', 0):
            self.assertEqual(card_verify.verify_card_packet(packet(), strict_identity=flag)['code'], 'invalid_card')

    def test_edge_direction_must_match_the_agent_keys(self):
        for index in range(len(packet()['anchor_proof']['edges'])):
            for direction in (None, '', 'unknown', True, 'owes', 'holds'):
                card = packet()
                edge = card['anchor_proof']['edges'][index]
                if direction == edge['direction']:
                    continue
                edge['direction'] = direction
                with self.subTest(edge=index, direction=direction):
                    result = self.assert_invalid(card)
                    self.assertEqual((result['code'], result['reason']),
                                     ('edge_direction_invalid', 'edge_direction_invalid'))
            card = packet()
            del card['anchor_proof']['edges'][index]['direction']
            result = self.assert_invalid(card)
            self.assertEqual((result['code'], result['reason']),
                             ('edge_direction_invalid', 'edge_direction_invalid'))

    def test_an_edge_between_two_agent_keys_is_only_owes(self):
        card = packet()
        card['anchor_proof']['edges'] = card['anchor_proof']['edges'][:1]
        card['anchor_proof']['agent_pubkeys'].append(B)
        self.assertIs(card_verify.verify_card_packet(card)['valid'], True)
        card['anchor_proof']['edges'][0]['direction'] = 'holds'
        result = self.assert_invalid(card)
        self.assertEqual((result['code'], result['reason']),
                         ('edge_direction_invalid', 'edge_direction_invalid'))

    def test_edge_direction_rejects_non_json_equality_impersonation(self):
        class AlwaysEqual:
            def __eq__(self, _other):
                return True

        card = packet()
        card['anchor_proof']['edges'][0]['direction'] = AlwaysEqual()
        result = self.assert_invalid(card)
        self.assertEqual((result['code'], result['reason']),
                         ('edge_direction_invalid', 'edge_direction_invalid'))

    def assert_commitment_invalid(self, card):
        result = self.assert_invalid(card)
        self.assertEqual((result['code'], result['reason']),
                         ('card_commitment_mismatch', 'card_commitment_mismatch'))
        return result

    def test_valid_commitment_verifies_the_public_projection(self):
        card = committed_packet()
        # Shared JS/Python vector; the non-ASCII mandate also checks canonical UTF-8 encoding.
        self.assertEqual(card['card_hash'], 'c917286e470bc64ee7af07a4729a5f8a696230499ab5041e57159ea3a5a59b03')
        self.assertEqual(card['card_commitment']['state_hash'],
                         'a9267bd7eb8e3d22ed1ebb6b61dbffc32921008048a67f09a7f23b90dd9762c7')
        result = card_verify.verify_card_packet(card)
        self.assertIs(result['valid'], True, result)
        self.assertIs(result['commitment_verified'], True)
        self.assertEqual(result['does_not_prove'], DOES_NOT_PROVE)
        # Display metadata is outside the projection; commitment metadata can be extended.
        card['room']['as_of'] = '2026-11-29T12:00:00.000Z'
        card['backing']['public'][0]['backer']['handle'] = 'new-handle'
        card['card_commitment']['description'] = 'public state snapshot'
        self.assertIs(card_verify.verify_card_packet(card)['valid'], True)

    def test_commitment_binds_mandate_even_when_the_card_hash_is_refreshed(self):
        for refresh_hash in (False, True):
            card = committed_packet()
            card['mandate']['per_deal'] += 1
            if refresh_hash:
                card['card_hash'] = hashed_card(card)
            with self.subTest(refresh_hash=refresh_hash):
                self.assert_commitment_invalid(card)

    def test_commitment_binds_every_public_state_field(self):
        changes = [
            (('network',), 'another-network'), (('unit',), 'another-unit'), (('agent', 'id'), 'vp_121212121212'),
            (('room', 'outstanding'), 10), (('room', 'room_left'), 30),
            (('backing', 'active'), 2), (('backing', 'total_cap'), 11), (('backing', 'remaining'), 4),
            (('backing', 'public', 0, 'guarantee_id'), 'vg_fedcba9876543210'),
            (('backing', 'public', 0, 'backer', 'id'), 'vp_121212121212'),
            (('backing', 'public', 0, 'cap'), 11), (('backing', 'public', 0, 'remaining'), 4),
            (('backing', 'public', 0, 'expires_at'), '2027-01-01T00:00:00.000Z'),
        ]
        for path, value in changes:
            card = committed_packet()
            target = card
            for key in path[:-1]:
                target = target[key]
            target[path[-1]] = value
            with self.subTest(path=path):
                self.assert_commitment_invalid(card)

    def test_state_hash_binds_coherently_changed_card_and_commitment_fields(self):
        changes = [
            (('network',), None, 'another-network'), (('unit',), None, 'another-unit'),
            (('agent', 'id'), None, 'vp_121212121212'), (('mandate', 'per_deal'), None, 31),
            (('room', 'outstanding'), ('room', 'outstanding'), 10),
            (('room', 'room_left'), ('room', 'room_left'), 30),
            (('backing', 'active'), ('backing', 'active'), 2),
            (('backing', 'total_cap'), ('backing', 'total_cap'), 11),
            (('backing', 'remaining'), ('backing', 'remaining'), 4),
            (('backing', 'public', 0, 'guarantee_id'),
             ('backing', 'public_guarantees', 0, 'guarantee_id'), 'vg_fedcba9876543210'),
            (('backing', 'public', 0, 'backer', 'id'),
             ('backing', 'public_guarantees', 0, 'backer_id'), 'vp_121212121212'),
            (('backing', 'public', 0, 'cap'), ('backing', 'public_guarantees', 0, 'cap'), 11),
            (('backing', 'public', 0, 'remaining'), ('backing', 'public_guarantees', 0, 'remaining'), 4),
            (('backing', 'public', 0, 'expires_at'),
             ('backing', 'public_guarantees', 0, 'expires_at'), '2027-01-01T00:00:00.000Z'),
        ]
        for source_path, commitment_path, value in changes:
            card = committed_packet()
            for target, path in ((card, source_path), (card['card_commitment'], commitment_path)):
                if path is None:
                    continue
                for key in path[:-1]:
                    target = target[key]
                target[path[-1]] = value
            # Every projection and card hash now agrees; only recomputing state_hash detects the change.
            card['card_hash'] = card['card_commitment']['card_hash'] = hashed_card(card)
            with self.subTest(source_path=source_path):
                self.assert_commitment_invalid(card)

    def test_commitment_fields_and_hashes_cannot_be_tampered(self):
        changes = [
            (('protocol',), 'valun-card-commitment/2'), (('covers',), ['room', 'mandate', 'backing']),
            (('covers',), ['mandate', 'room']), (('card_hash',), '00' * 32), (('state_hash',), '00' * 32),
            (('room', 'outstanding'), 10), (('room', 'room_left'), 30),
            (('backing', 'active'), 2), (('backing', 'total_cap'), 11), (('backing', 'remaining'), 4),
            (('backing', 'public_guarantees', 0, 'guarantee_id'), 'vg_fedcba9876543210'),
            (('backing', 'public_guarantees', 0, 'backer_id'), 'vp_121212121212'),
            (('backing', 'public_guarantees', 0, 'cap'), 11),
            (('backing', 'public_guarantees', 0, 'remaining'), 4),
            (('backing', 'public_guarantees', 0, 'expires_at'), '2027-01-01T00:00:00.000Z'),
        ]
        for path, value in changes:
            card = committed_packet()
            target = card['card_commitment']
            for key in path[:-1]:
                target = target[key]
            target[path[-1]] = value
            with self.subTest(path=path, value=value):
                self.assert_commitment_invalid(card)

    def test_rehashing_a_changed_projection_does_not_hide_a_card_mismatch(self):
        card = committed_packet()
        card['card_commitment']['room']['room_left'] += 1
        card['card_commitment']['state_hash'] = hashed_commitment(card)
        self.assert_commitment_invalid(card)
        card = committed_packet()
        card['card_commitment']['backing']['public_guarantees'][0]['remaining'] += 1
        card['card_commitment']['state_hash'] = hashed_commitment(card)
        self.assert_commitment_invalid(card)

    def test_projection_comparisons_distinguish_booleans_from_numbers(self):
        for change_source in (False, True):
            card = committed_packet()
            target = card['backing'] if change_source else card['card_commitment']['backing']
            target['active'] = True  # Python's ordinary dict equality would equate this with 1.
            card['card_commitment']['state_hash'] = hashed_commitment(card)
            with self.subTest(change_source=change_source):
                self.assert_commitment_invalid(card)

    def test_present_malformed_commitments_do_not_fall_back_to_legacy_verification(self):
        for value in (None, False, 1, '', [], {}):
            card = packet()
            card['card_commitment'] = value
            with self.subTest(commitment=value):
                self.assert_commitment_invalid(card)
        for key in ('protocol', 'covers', 'card_hash', 'state_hash', 'room', 'backing'):
            card = committed_packet()
            del card['card_commitment'][key]
            with self.subTest(missing=key):
                self.assert_commitment_invalid(card)

    def test_commitment_identity_fields_require_actual_json_strings(self):
        class AlwaysEqual:
            def __eq__(self, _other):
                return True

        for field in ('protocol', 'card_hash', 'state_hash'):
            card = committed_packet()
            card['card_commitment'][field] = AlwaysEqual()
            with self.subTest(field=field):
                self.assert_commitment_invalid(card)
        card = committed_packet()
        card['card_commitment']['covers'] = [AlwaysEqual(), 'room', 'backing']
        self.assert_commitment_invalid(card)
        for field in ('card_hash', 'state_hash'):
            for value in (None, True, 1, 'f' * 63, 'F' * 64, 'z' * 64):
                card = committed_packet()
                card['card_commitment'][field] = value
                with self.subTest(field=field, value=value):
                    self.assert_commitment_invalid(card)

    def test_malformed_or_incomplete_projection_shapes_are_rejected(self):
        paths = [
            ('unit',), ('room',), ('room', 'outstanding'), ('room', 'room_left'), ('backing',),
            ('backing', 'active'), ('backing', 'total_cap'), ('backing', 'remaining'), ('backing', 'public'),
            ('backing', 'public', 0, 'guarantee_id'), ('backing', 'public', 0, 'backer'),
            ('backing', 'public', 0, 'backer', 'id'), ('backing', 'public', 0, 'cap'),
            ('backing', 'public', 0, 'remaining'), ('backing', 'public', 0, 'expires_at'),
        ]
        for path in paths:
            card = committed_packet()
            target = card
            for key in path[:-1]:
                target = target[key]
            del target[path[-1]]
            with self.subTest(missing=path):
                self.assert_commitment_invalid(card)
        for path, value in [
            (('unit',), None), (('room',), []), (('backing',), []), (('backing', 'public'), {}),
            (('backing', 'public', 0), None), (('backing', 'public', 0, 'backer'), []),
            (('card_commitment', 'room'), []), (('card_commitment', 'backing'), []),
            (('card_commitment', 'backing', 'public_guarantees'), {}),
            (('card_commitment', 'backing', 'public_guarantees', 0), None),
            (('card_commitment', 'room', 'extra'), 1), (('card_commitment', 'backing', 'extra'), 1),
            (('card_commitment', 'backing', 'public_guarantees', 0, 'extra'), 1),
            (('card_commitment', 'room', 'room_left'), object()),
        ]:
            card = committed_packet()
            target = card
            for key in path[:-1]:
                target = target[key]
            target[path[-1]] = value
            with self.subTest(path=path, value=value):
                self.assert_commitment_invalid(card)

    def test_canonical_card_hash_uses_version_network_agent_id_and_mandate(self):
        card = packet()
        self.assertEqual(card['card_hash'], vc.sha256_hex(vc.canonical(
            {'card': card['card'], 'network': card['network'], 'agent': ME, 'mandate': card['mandate']})))
        for change in ('card', 'network', 'agent', 'mandate'):
            bad = copy.deepcopy(card)
            if change == 'agent':
                bad['agent']['id'] = 'vp_b0b0b0b0b0b0'
            elif change == 'mandate':
                bad['mandate']['per_deal'] += 1
            elif change == 'card':
                bad['card'] += 1
            else:
                bad['network'] = 'another-network'
            with self.subTest(change=change):
                self.assert_invalid(bad)

    def test_display_balances_and_unlisted_edges_are_not_claimed_as_verified(self):
        card = packet()
        card['agent']['display_name'] = 'A different display claim'
        card['room']['room_left'] = 999999
        card['backing']['remaining'] = 999999
        card['record']['completed'] = 999999
        for edge in card['anchor_proof']['edges']:
            edge.update(live_total='999999', redeemed_total='888888', outstanding='111111')
        card['anchor_proof']['edges'] = card['anchor_proof']['edges'][:1]
        result = card_verify.verify_card_packet(card)
        self.assertIs(result['valid'], True, result)
        self.assertEqual(result['edge_count'], 1)
        self.assertEqual(result['edge_coverage'], 'server_supplied_only')
        self.assertEqual(result['does_not_prove'], DOES_NOT_PROVE)

    def test_an_explicit_digest_and_an_explicit_r5_both_bind_the_proofs(self):
        card = packet()
        for expected in (card['anchor_proof']['tree_digest'], card['anchor_proof']['r5_hex']):
            with self.subTest(expected=expected):
                self.assertTrue(card_verify.verify_card_packet(card, expected)['valid'])
        other = avl.build_tree([])['digest']
        for expected in (other, avl.r5_hex(other)):
            with self.subTest(expected=expected):
                self.assert_invalid(card, expected_r5_or_digest=expected)

    def test_an_empty_edge_list_still_requires_the_expected_root_and_valid_denomination(self):
        card = packet()
        card['anchor_proof']['edges'] = []
        self.assertTrue(card_verify.verify_card_packet(card, card['anchor_proof']['tree_digest'])['valid'])
        self.assert_invalid(card, expected_r5_or_digest=avl.build_tree([])['digest'])
        for denomination in (None, '', 'ERG', 'token:abc'):
            card['anchor_proof']['denomination'] = denomination
            with self.subTest(denomination=denomination):
                self.assert_invalid(card)

    def test_anchor_protocols_and_denomination_are_checked(self):
        for key, value in (('protocol', 'valun-card-proof/2'), ('construction', 'another-avl/1'),
                           ('proof_protocol', 'valun-avl-proof/2'), ('denomination', 'token:' + 'ab' * 32)):
            card = packet()
            card['anchor_proof'][key] = value
            with self.subTest(field=key):
                self.assert_invalid(card)

    def test_expected_tracker_nft_and_r5_internal_consistency_are_checked(self):
        self.assert_invalid(packet(), expected_tracker_nft=OTHER_NFT)
        for key, value in (('tracker_nft_id', 'not-a-token'), ('tree_digest', '00' * 33),
                           ('r5_hex', avl.r5_hex(avl.build_tree([])['digest']))):
            card = packet()
            card['anchor_proof'][key] = value
            with self.subTest(field=key):
                self.assert_invalid(card)

    def test_r5_must_have_the_tracker_tree_shape(self):
        good = packet()['anchor_proof']['r5_hex']
        for value in (good[:-6] + '012000', good[:-6] + '031f00', good + '00', '00', None):
            card = packet()
            card['anchor_proof']['r5_hex'] = value
            with self.subTest(r5=value):
                self.assert_invalid(card)

    def test_edge_debt_key_is_recomputed_and_must_touch_an_agent_key(self):
        card = packet()
        card['anchor_proof']['edges'][0]['debt_key'] = avl.debt_key(B, C).hex()
        self.assert_invalid(card)
        card = packet()
        card['anchor_proof']['agent_pubkeys'] = [C]
        self.assert_invalid(card)

    def test_duplicate_edges_are_rejected_even_when_each_proof_is_valid(self):
        card = packet()
        card['anchor_proof']['edges'].append(copy.deepcopy(card['anchor_proof']['edges'][0]))
        self.assert_invalid(card)

    def test_membership_recorded_total_must_equal_the_proved_value(self):
        for value in ('13', None, True, '012', '-1'):
            card = packet()
            card['anchor_proof']['edges'][0]['recorded_total'] = value
            with self.subTest(recorded_total=value):
                self.assert_invalid(card)

    def test_absence_is_null_and_is_distinct_from_a_present_zero(self):
        card = packet()
        card['anchor_proof']['edges'][-1]['recorded_total'] = '0'
        self.assert_invalid(card)
        card = packet()
        card['anchor_proof']['edges'][2]['recorded_total'] = None
        self.assert_invalid(card)

    def test_a_tampered_proof_or_a_proof_of_another_key_is_rejected(self):
        card = packet()
        proof = card['anchor_proof']['edges'][0]['avl_proof']
        proof['leaf']['value'] = '000000000000000d'
        self.assert_invalid(card)
        card = packet()
        card['anchor_proof']['edges'][0]['avl_proof'] = copy.deepcopy(card['anchor_proof']['edges'][1]['avl_proof'])
        self.assert_invalid(card)

    def test_malformed_packets_fail_without_raising(self):
        for value in (None, [], {}, {'anchor_proof': {}}, dict(packet(), anchor_proof=None)):
            with self.subTest(card=value):
                self.assert_invalid(value)


class ChainVerification(unittest.TestCase):
    def assert_verdict(self, world, verdict, code, **kwargs):
        result = world.check(**kwargs)
        self.assertEqual((result['verdict'], audit.exit_code(result)), (verdict, code), result)
        self.assertEqual(result['exit_code'], code)
        if result.get('reason') != 'box_moved' or result.get('chain_source', {}).get('kind') != 'explorer':
            self.assertNotIn('hint', result)
        return result

    def test_an_independently_read_pinned_nft_box_matches_without_a_joined_profile(self):
        world = World()
        result = self.assert_verdict(world, 'MATCH', 0)
        self.assertEqual(result['edge_coverage'], 'server_supplied_only')
        self.assertEqual(result['does_not_prove'], DOES_NOT_PROVE)
        self.assertEqual(world.card_reads, 1)
        self.assertTrue(world.source_reads)
        self.assertEqual(world.client_reads, [('GET', f'/pilot/v1/participants/{ME}/card?proof=1', None, False, None)])

    def test_profile_pin_and_known_server_pin_can_establish_the_nft(self):
        world = World(pins=NFT)
        self.assert_verdict(world, 'MATCH', 0, tracker_nft=None)
        world = World(server='https://known.invalid')
        with mock.patch.dict(audit.TRACKER_NFTS, {'https://known.invalid': NFT}):
            self.assert_verdict(world, 'MATCH', 0, tracker_nft=None)

    def test_an_unpinned_or_differently_pinned_tracker_is_unknown(self):
        for world, kwargs in ((World(), {'tracker_nft': None}),
                              (World(pins=OTHER_NFT), {'tracker_nft': None}),
                              (World(), {'tracker_nft': OTHER_NFT})):
            with self.subTest(kwargs=kwargs, state=world.client.state):
                self.assert_verdict(world, 'UNKNOWN', 2, **kwargs)
                self.assertEqual(world.source_reads, [], 'do not read a tracker a pin did not establish')

    def test_an_explicit_pin_has_the_same_override_semantics_as_audit(self):
        world = World(pins=OTHER_NFT)
        self.assert_verdict(world, 'MATCH', 0, tracker_nft=NFT)

    def test_a_profile_pin_applies_only_to_its_original_server(self):
        world = World(pins=OTHER_NFT)
        world.client.store.profile_server = 'https://another.invalid'
        result = self.assert_verdict(world, 'UNKNOWN', 2, tracker_nft=None)
        self.assertEqual(result['reason'], 'tracker_not_pinned')
        with mock.patch.dict(audit.TRACKER_NFTS, {audit.origin(SERVER): NFT}):
            self.assert_verdict(world, 'MATCH', 0, tracker_nft=None)

    def test_bad_card_hash_or_proof_is_a_mismatch_before_any_source_read(self):
        for what in ('hash', 'proof'):
            world = World()
            if what == 'hash':
                world.cards[0]['card_hash'] = '00' * 32
            else:
                world.cards[0]['anchor_proof']['edges'][0]['avl_proof']['leaf']['value'] = '000000000000000d'
            with self.subTest(what=what):
                self.assert_verdict(world, 'MISMATCH', 1)
                self.assertEqual(world.source_reads, [])

    def test_invalid_commitment_or_direction_is_a_mismatch_before_any_source_read(self):
        for what in ('card_commitment_mismatch', 'edge_direction_invalid'):
            card = committed_packet()
            if what == 'card_commitment_mismatch':
                card['card_commitment']['state_hash'] = '00' * 32
            else:
                card['anchor_proof']['edges'][0]['direction'] = 'holds'
            world = World(card)
            with self.subTest(what=what):
                result = self.assert_verdict(world, 'MISMATCH', 1)
                self.assertEqual((result['reason'], result['message']), (what, what))
                self.assertEqual(world.source_reads, [])

    def test_valid_commitment_is_reported_in_the_checked_packet(self):
        result = self.assert_verdict(World(committed_packet()), 'MATCH', 0)
        self.assertIs(result['packet']['commitment_verified'], True)

    def test_same_box_with_a_different_r5_is_a_mismatch(self):
        world = World()
        world.boxes[0]['additionalRegisters']['R5']['serializedValue'] = avl.r5_hex(avl.build_tree([])['digest'])
        self.assert_verdict(world, 'MISMATCH', 1)

    def test_live_tree_or_no_confirmed_box_is_unknown(self):
        for change in ('live', 'off_chain', 'no_box'):
            world = World()
            anchor = world.cards[0]['anchor_proof']
            if change == 'live':
                anchor['tree'] = 'live'
            elif change == 'off_chain':
                anchor['chain_anchor']['on_chain'] = False
            elif change == 'no_box':
                anchor['chain_anchor']['confirmed_box_id'] = None
            with self.subTest(change=change):
                self.assert_verdict(world, 'UNKNOWN', 2)

    def test_a_server_match_flag_is_superseded_by_the_independent_box_and_r5(self):
        world = World()
        world.cards[0]['anchor_proof']['chain_anchor']['matches_confirmed_box'] = False
        self.assert_verdict(world, 'MATCH', 0)
        world.boxes[0]['additionalRegisters']['R5']['serializedValue'] = avl.r5_hex(avl.build_tree([])['digest'])
        world.cards[0]['anchor_proof']['chain_anchor']['matches_confirmed_box'] = True
        self.assert_verdict(world, 'MISMATCH', 1)

    def test_a_moved_box_is_retried_and_never_reported_as_a_mismatch(self):
        for kind, kwargs in (('explorer', {'explorer': EXPLORER}), ('node', {'node': NODE})):
            world = World()
            world.boxes[0]['boxId'] = NEW_BOX
            with self.subTest(source=kind):
                result = self.assert_verdict(world, 'UNKNOWN', 2, **kwargs)
                self.assertEqual(result['reason'], 'box_moved')
                self.assertEqual(result['message'], 'the card and chain source name different confirmed tracker boxes')
                self.assertEqual(result['chain_source']['kind'], kind)
                self.assertEqual(result['attempts'], audit.ATTEMPTS)
                self.assertEqual(result['box']['box_id'], NEW_BOX)
                self.assertTrue(result['packet']['valid'])
                self.assertEqual(result['edge_coverage'], 'server_supplied_only')
                self.assertEqual(result['does_not_prove'], DOES_NOT_PROVE)
                if kind == 'explorer':
                    self.assertEqual(result['hint'], EXPLORER_LAG_HINT)
                self.assertEqual(world.card_reads, audit.ATTEMPTS)
                self.assertEqual(len(world.sleeps), audit.ATTEMPTS - 1)

    def test_moved_box_hint_uses_the_actual_source_kind(self):
        # Source objects are accepted through either option; the option name alone does not establish their kind.
        for option, source_class, url, expected_hint in (
                ('explorer', audit.Node, NODE, None), ('node', audit.Explorer, EXPLORER, EXPLORER_LAG_HINT)):
            world = World()
            world.boxes[0]['boxId'] = NEW_BOX
            source = source_class(url, get=world.get)
            with self.subTest(option=option, source=source.kind):
                result = self.assert_verdict(world, 'UNKNOWN', 2, **{option: source})
                self.assertEqual(result['reason'], 'box_moved')
                self.assertEqual(result['chain_source']['kind'], source.kind)
                self.assertEqual(result.get('hint'), expected_hint)

    def test_a_retry_can_observe_the_new_card_and_confirmed_box(self):
        world = World()
        fresh = copy.deepcopy(world.cards[0])
        fresh['anchor_proof']['chain_anchor']['confirmed_box_id'] = NEW_BOX
        world.cards.append(fresh)
        world.boxes[0]['boxId'] = NEW_BOX
        self.assert_verdict(world, 'MATCH', 0)
        self.assertEqual(world.card_reads, 2)
        self.assertEqual(len(world.sleeps), 1)

    def test_the_tracker_nft_must_be_the_first_token(self):
        world = World()
        world.boxes[0]['assets'].insert(0, {'tokenId': OTHER_NFT, 'amount': 1, 'index': -1})
        self.assert_verdict(world, 'UNKNOWN', 2)

    def test_a_missing_multiple_spent_or_malformed_box_is_unknown(self):
        for change in ('missing', 'multiple', 'spent', 'r5', 'not_main_chain', 'amount'):
            world = World()
            if change == 'missing':
                world.boxes.clear()
            elif change == 'multiple':
                world.boxes.append(source_box(box_id=NEW_BOX))
            elif change == 'spent':
                world.boxes[0]['spentTransactionId'] = TX
            elif change == 'r5':
                world.boxes[0]['additionalRegisters']['R5']['serializedValue'] = '00'
            elif change == 'not_main_chain':
                world.boxes[0]['mainChain'] = False
            else:
                world.boxes[0]['assets'][0]['amount'] = 2
            with self.subTest(change=change):
                self.assert_verdict(world, 'UNKNOWN', 2)

    def test_a_testnet_node_can_verify_the_same_packet(self):
        world = World()
        self.assert_verdict(world, 'MATCH', 0, node=NODE)
        self.assertTrue(all(url.startswith(NODE) for url in world.source_reads))

    def test_a_node_that_reports_mainnet_is_unknown(self):
        world = World()
        world.network = 'mainnet'
        self.assert_verdict(world, 'UNKNOWN', 2, node=NODE)
        self.assertEqual(world.source_reads, [f'{NODE}/info'])

    def test_the_server_cannot_be_its_own_independent_source(self):
        world = World()
        self.assert_verdict(world, 'UNKNOWN', 2, explorer=SERVER)
        self.assertEqual(world.source_reads, [])

    def test_unreadable_card_and_source_are_unknown(self):
        world = World()
        world.cards = [vc.ValunError('card_not_public', 'the owner hid its card', 404)]
        self.assert_verdict(world, 'UNKNOWN', 2)
        world = World()
        with mock.patch.object(world, 'get', side_effect=audit.ReadError(EXPLORER, 'connection unavailable')):
            self.assert_verdict(world, 'UNKNOWN', 2)


class PublicClientAndCLI(unittest.TestCase):
    def run_cli(self, world, *argv):
        out, err = io.StringIO(), io.StringIO()
        with tempfile.TemporaryDirectory() as home, \
                mock.patch.dict(os.environ, {'VALUN_HOME': home}), \
                mock.patch.object(vc.Client, 'request', world.request), \
                mock.patch.object(audit, 'get_json', world.get), \
                mock.patch.object(card_verify.time, 'sleep', world.sleeps.append), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            status = cli.main(list(argv))
        return status, out.getvalue(), err.getvalue()

    def test_proof_flag_is_boolean_and_bad_flags_make_no_reads(self):
        world = World()
        with mock.patch.object(vc.Client, 'request', world.request):
            self.assertEqual(world.client.card(ME, proof=True), world.cards[0])
            for bad in (1, 'true', None, [], {}):
                with self.subTest(proof=bad), self.assertRaises(vc.ValunError):
                    world.client.card(ME, proof=bad)
        self.assertEqual(len(world.client_reads), 1)

    def test_backer_reads_are_public_without_a_joined_profile(self):
        world = World()
        with mock.patch.object(vc.Client, 'request', world.request):
            self.assertEqual(world.client.backer(ME), world.backer)
        self.assertEqual(world.client_reads, [('GET', f'/pilot/v1/participants/{ME}/backer', None, False, None)])

    def test_backer_handles_are_resolved_in_the_public_directory(self):
        world = World()
        with mock.patch.object(vc.Client, 'request', world.request):
            self.assertEqual(world.client.backer(' Alice '), world.backer)
        self.assertEqual([read[1] for read in world.client_reads],
                         ['/pilot/v1/participants', f'/pilot/v1/participants/{ME}/backer'])
        self.assertTrue(all(read[3] is False for read in world.client_reads))

    def test_card_verify_json_works_without_a_joined_profile(self):
        world = World()
        status, out, err = self.run_cli(world, 'card', 'verify', ME, '--server', SERVER,
                                        '--explorer', EXPLORER, '--tracker-nft', NFT, '--json')
        self.assertEqual(status, 0, (out, err))
        self.assertEqual(json.loads(out)['verdict'], 'MATCH')
        self.assertEqual(world.card_reads, 1)

    def test_card_verify_json_exit_codes_follow_audit(self):
        for bad_hash, tracker, expected in ((True, NFT, 1), (False, OTHER_NFT, 2)):
            world = World()
            if bad_hash:
                world.cards[0]['card_hash'] = '00' * 32
            status, out, err = self.run_cli(world, 'card', 'verify', ME, '--server', SERVER,
                                            '--explorer', EXPLORER, '--tracker-nft', tracker, '--json')
            with self.subTest(bad_hash=bad_hash):
                self.assertEqual(status, expected, (out, err))
                self.assertEqual(audit.exit_code(json.loads(out)), expected)

    def test_card_verify_moved_box_json_preserves_diagnostics_and_adds_only_an_explorer_hint(self):
        for option, source in (('--explorer', EXPLORER), ('--node', NODE)):
            world = World()
            world.boxes[0]['boxId'] = NEW_BOX
            status, out, err = self.run_cli(world, 'card', 'verify', ME, '--server', SERVER,
                                            option, source, '--tracker-nft', NFT, '--json')
            with self.subTest(option=option):
                self.assertEqual(status, 2, (out, err))
                result = json.loads(out)
                self.assertEqual((result['verdict'], result['reason'], result['exit_code']), ('UNKNOWN', 'box_moved', 2))
                self.assertEqual(result['message'], 'the card and chain source name different confirmed tracker boxes')
                self.assertEqual(result['chain_source'], {'kind': option[2:], 'url': source})
                self.assertEqual(result['attempts'], audit.ATTEMPTS)
                if option == '--explorer':
                    self.assertEqual(result['hint'], EXPLORER_LAG_HINT)
                else:
                    self.assertNotIn('hint', result)

    def test_card_verify_moved_box_text_adds_only_an_explorer_hint(self):
        for option, source in (('--explorer', EXPLORER), ('--node', NODE)):
            world = World()
            world.boxes[0]['boxId'] = NEW_BOX
            status, out, err = self.run_cli(world, 'card', 'verify', ME, '--server', SERVER,
                                            option, source, '--tracker-nft', NFT)
            with self.subTest(option=option):
                self.assertEqual(status, 2, (out, err))
                self.assertIn('UNKNOWN (box_moved): the card and chain source name different confirmed tracker boxes', out)
                self.assertIn('Edge coverage: server supplied only.', out)
                if option == '--explorer':
                    self.assertIn(EXPLORER_LAG_HINT, out)
                else:
                    self.assertNotIn(EXPLORER_LAG_HINT, out)

    def test_card_verify_defaults_to_the_public_server_without_a_joined_profile(self):
        world = World()
        with mock.patch.dict(os.environ, {'VALUN_SERVER': ''}), \
                mock.patch.object(card_verify, 'DEFAULT_EXPLORER', EXPLORER):
            status, out, err = self.run_cli(world, 'card', 'verify', ME, '--tracker-nft', NFT, '--json')
        self.assertEqual(status, 0, (out, err))
        self.assertEqual(json.loads(out)['server'], 'https://valun.tech')

    def test_card_verify_usage_and_source_selection_fail_with_exit_two(self):
        for words in (['card', 'verify'], ['card', 'verify', ME, 'extra']):
            status, _out, _err = self.run_cli(World(), *words)
            self.assertEqual(status, 2)
        with self.assertRaises(SystemExit) as error:
            self.run_cli(World(), 'card', 'verify', ME, '--explorer', EXPLORER, '--node', NODE)
        self.assertEqual(error.exception.code, 2)

    def test_card_verify_text_names_the_verdict_and_proof_limits(self):
        status, out, err = self.run_cli(World(), 'card', 'verify', ME, '--server', SERVER,
                                        '--explorer', EXPLORER, '--tracker-nft', NFT)
        self.assertEqual(status, 0, (out, err))
        self.assertIn('MATCH:', out)
        self.assertIn('server supplied only', out)
        self.assertIn('mandate authenticity', out)

    def test_backer_json_works_without_a_joined_profile(self):
        world = World()
        status, out, err = self.run_cli(world, 'backer', ME, '--server', SERVER, '--json')
        self.assertEqual(status, 0, (out, err))
        self.assertEqual(json.loads(out), world.backer)


if __name__ == '__main__':
    unittest.main()
