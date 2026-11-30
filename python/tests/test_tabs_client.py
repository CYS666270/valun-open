"""Bilateral tab hashes, current-creditor signatures and CLI, with no network or tracker mutation."""
import contextlib
import copy
import hashlib
import io
import json
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
from valun import basis as vb, cli, client as vc  # noqa: E402

ME, BOB = 'vp_a1a1a1a1a1a1', 'vp_b0b0b0b0b0b0'
SECRET = bytes.fromhex('11' * 32)
PUBKEY = vb.public_key(SECRET).hex()
BOB_KEY = vb.public_key(bytes.fromhex('22' * 32)).hex()
NFT = 'ab' * 32
STAMP = '2026-01-02T12:00:01.000Z'


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False,
                                     separators=(',', ':')).encode()).hexdigest()


def tab_view():
    statement = {'protocol': 'valun-tab-statement/1', 'network': vc.TESTNET, 'tracker_nft_id': NFT,
                 'denomination': 'erg', 'as_of': '2026-01-02T12:00:00.000Z',
                 'party_a': {'id': ME, 'handle': 'alice', 'pubkey': PUBKEY},
                 'party_b': {'id': BOB, 'handle': 'bob', 'pubkey': BOB_KEY},
                 'gross_a_to_b': 10, 'gross_b_to_a': 40,
                 'residual': {'issuer_id': BOB, 'issuer_pubkey': BOB_KEY, 'creditor_id': ME,
                              'creditor_pubkey': PUBKEY, 'amount': 30}}
    return {'statement': statement, 'statement_hash': digest(statement),
            'settleable_residual': {'direction': 'they_owe', 'amount': 30},
            'tracker_residual': 30, 'receipted_off_tracker': 0, 'unreceipted_residual': 30,
            'receipt_reconciliation_required': False, 'tracker_mutated': False}


class Store:
    def __init__(self):
        self.state = {'server': 'https://valun.invalid', 'participant_id': ME, 'pubkey': PUBKEY,
                      'network': vc.TESTNET, 'pins': {'tracker_nft_id': NFT, 'denomination': 'erg'}}

    def token(self):
        return 'vpa_local-test-token'

    def secret(self):
        return SECRET.hex()

    def save(self):
        raise AssertionError('a tab or receipt must not change local tracker records')


class TabsClient(unittest.TestCase):
    def setUp(self):
        self.store = Store()
        self.c = vc.Client(self.store)
        self.view = tab_view()
        self.calls = []
        self.c.request = mock.Mock(side_effect=self.request)

    def request(self, method, path, body=None, **kwargs):
        self.calls.append((method, path, copy.deepcopy(body), kwargs))
        if method == 'GET' and path.startswith('/pilot/v1/tabs?'):
            return copy.deepcopy(self.view)
        if method == 'GET' and path.startswith('/pilot/v1/tabs/receipts?'):
            return {'receipts': []}
        if (method, path) == ('POST', '/pilot/v1/tabs/receipts'):
            receipt_hash = digest(body['receipt'])
            return {'receipt': {'id': 'vtr_' + receipt_hash, **copy.deepcopy(body), 'receipt_hash': receipt_hash},
                    'tracker_mutated': False, 'tracker_residual': 30,
                    'receipted_off_tracker': body['receipt']['amount'],
                    'unreceipted_residual': 30 - body['receipt']['amount']}
        raise AssertionError(f'unexpected request: {method} {path}')

    def error(self, code, fn):
        with self.assertRaises(vc.ValunError) as caught:
            fn()
        self.assertEqual(caught.exception.code, code)
        self.assertFalse(any(m == 'POST' for m, *_ in self.calls))

    def record(self, **kwargs):
        return self.c.record_tab_receipt('bob', 12, 'testnet-ack', timestamp=STAMP, **kwargs)

    def test_tab_and_receipts_are_authenticated_reads_with_encoded_counterparty(self):
        with mock.patch.object(self.c, '_sign', side_effect=AssertionError('read signed')):
            self.assertEqual(self.c.tab(' bob '), self.view)
            self.assertEqual(self.c.tab_receipts('bob & friends'), {'receipts': []})
        self.assertEqual([(m, p) for m, p, *_ in self.calls],
                         [('GET', '/pilot/v1/tabs?with=bob'),
                          ('GET', '/pilot/v1/tabs/receipts?with=bob+%26+friends')])
        self.assertTrue(all(not k or k.get('auth', True) for *_, k in self.calls))

    def test_tab_rejects_changed_or_absent_statement_hash(self):
        for change in ('wrong', 'missing', 'tampered'):
            with self.subTest(change=change):
                self.view = tab_view()
                if change == 'wrong':
                    self.view['statement_hash'] = '00' * 32
                elif change == 'missing':
                    del self.view['statement_hash']
                else:
                    self.view['statement']['gross_b_to_a'] += 1
                self.error('invalid_statement', lambda: self.c.tab('bob'))

    def test_receipt_binds_exact_statement_and_all_receipt_fields_with_real_basis_signature(self):
        before = copy.deepcopy(self.store.state)
        proof = {'note': 'Satisfied outside Valun: caf\u00e9 work'}
        result = self.record(proof=proof)
        self.assertFalse(result['tracker_mutated'])
        self.assertEqual(self.store.state, before)
        self.assertEqual(len(self.calls), 2)
        method, path, body, _ = self.calls[-1]
        self.assertEqual((method, path), ('POST', '/pilot/v1/tabs/receipts'))
        expected = {'protocol': 'valun-tab-receipt/1', 'statement_hash': self.view['statement_hash'],
                    'issuer_id': BOB, 'creditor_id': ME, 'amount': 12, 'rail': 'testnet-ack',
                    'proof': proof, 'timestamp': STAMP}
        self.assertEqual(body['statement'], self.view['statement'])
        self.assertEqual(body['receipt'], expected)
        signed = ('valun-pilot/tab-receipt/1\n' + digest(expected)).encode()
        self.assertTrue(vb.verify(bytes.fromhex(body['signature']), signed, bytes.fromhex(PUBKEY)))
        self.assertNotIn(SECRET.hex(), json.dumps(body))
        changed = copy.deepcopy(expected)
        changed['amount'] += 1
        self.assertFalse(vb.verify(bytes.fromhex(body['signature']),
                                  ('valun-pilot/tab-receipt/1\n' + digest(changed)).encode(), bytes.fromhex(PUBKEY)))

    def test_supplied_raw_or_wrapped_statement_needs_no_get_and_is_not_mutated(self):
        for value in (self.view, self.view['statement']):
            with self.subTest(wrapped='statement' in value):
                self.calls.clear()
                before = copy.deepcopy(value)
                self.record(statement=value)
                self.assertEqual(value, before)
                self.assertEqual(len(self.calls), 1)
                self.assertEqual(self.calls[0][0], 'POST')

    def test_mainnet_is_refused_before_any_request_or_signature(self):
        for rail in ('bitcoin-mainnet', 'lightning-mainnet'):
            with self.subTest(rail=rail), mock.patch.object(self.c, '_sign') as sign:
                self.error('mainnet_rail_disabled', lambda: self.c.record_tab_receipt('bob', 12, rail))
                sign.assert_not_called()
                self.assertEqual(self.calls, [])

    def test_preimage_is_checked_before_request_or_signature(self):
        preimage = '12' * 32
        payment_hash = hashlib.sha256(bytes.fromhex(preimage)).hexdigest()
        self.record(proof={'preimage': preimage, 'payment_hash': payment_hash, 'bolt11': 'lntbs-test'})
        self.assertEqual(self.calls[-1][2]['receipt']['proof']['payment_hash'], payment_hash)
        for proof, code in (({'preimage': preimage}, 'invalid_proof'),
                            ({'payment_hash': payment_hash}, 'invalid_proof'),
                            ({'preimage': 'AB' * 32, 'payment_hash': payment_hash}, 'invalid_proof'),
                            ({'preimage': '13' * 32, 'payment_hash': payment_hash}, 'invalid_preimage')):
            with self.subTest(proof=proof), mock.patch.object(self.c, '_sign') as sign:
                self.calls.clear()
                self.error(code, lambda: self.record(proof=proof))
                sign.assert_not_called()
                self.assertEqual(self.calls, [])

    def test_only_current_residual_creditor_can_acknowledge(self):
        for change in ('direction', 'creditor', 'key', 'counterparty'):
            with self.subTest(change=change), mock.patch.object(self.c, '_sign') as sign:
                view = tab_view()
                if change == 'direction':
                    view['settleable_residual']['direction'] = 'you_owe'
                    code = 'wrong_creditor'
                elif change == 'creditor':
                    view['statement']['residual']['creditor_id'] = BOB
                    code = 'wrong_creditor'
                elif change == 'key':
                    view['statement']['residual']['creditor_pubkey'] = BOB_KEY
                    code = 'key_changed'
                else:
                    view['statement']['party_b']['handle'] = 'carol'
                    code = 'invalid_statement'
                view['statement_hash'] = digest(view['statement'])
                self.calls.clear()
                self.error(code, lambda: self.record(statement=view))
                sign.assert_not_called()

    def test_bad_supplied_hash_and_tracker_or_network_mismatch_never_sign(self):
        for field, value, code in (('statement_hash', '00' * 32, 'invalid_statement'),
                                   ('network', vc.NETWORK, 'wrong_network'),
                                   ('tracker_nft_id', 'cd' * 32, 'tracker_mismatch'),
                                   ('denomination', 'another-unit', 'tracker_mismatch')):
            with self.subTest(field=field), mock.patch.object(self.c, '_sign') as sign:
                view = tab_view()
                if field == 'statement_hash':
                    view[field] = value
                else:
                    view['statement'][field] = value
                    view['statement_hash'] = digest(view['statement'])
                self.error(code, lambda: self.record(statement=view))
                sign.assert_not_called()

    def test_bad_amount_rail_proof_and_timestamp_are_refused(self):
        for amount in (0, -1, 1.5, True, '12', 2 ** 53):
            self.error('bad_arguments', lambda: self.c.record_tab_receipt('bob', amount, 'testnet-ack'))
        self.error('bad_arguments', lambda: self.c.record_tab_receipt('bob', 1, 'arbitrary-rail'))
        self.error('invalid_proof', lambda: self.record(proof=[]))
        self.error('invalid_proof', lambda: self.record(proof={'nested': object()}))
        for timestamp in ('2026-01-02T11:59:59.000Z', '2026-01-02T12:00:01Z',
                          '2026-01-02T12:00:01.000+00:00', '2099-01-01T00:00:00.000Z'):
            self.error('invalid_statement', lambda: self.c.record_tab_receipt('bob', 1, 'testnet-ack',
                                                                           statement=self.view, timestamp=timestamp))

    def test_default_timestamp_has_canonical_utc_milliseconds(self):
        with mock.patch.object(vc.time, 'time', return_value=1767355201.123):
            self.c.record_tab_receipt('bob', 1, 'testnet-ack')
        self.assertEqual(self.calls[-1][2]['receipt']['timestamp'], '2026-01-02T12:00:01.123Z')
        self.assertRegex(self.calls[-1][2]['receipt']['timestamp'],
                         r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$')

    def test_receipt_capacity_and_reconciliation_are_checked_before_signing(self):
        for change, code in (('available', 'exceeds_settleable_residual'),
                             ('raw', 'exceeds_settleable_residual'),
                             ('reconciliation', 'receipt_reconciliation_required'),
                             ('as_of', 'invalid_statement')):
            with self.subTest(change=change), mock.patch.object(self.c, '_sign') as sign:
                value = tab_view()
                if change == 'available':
                    value['settleable_residual']['amount'] = 11
                elif change == 'raw':
                    value = value['statement']
                    value['residual']['amount'] = 11
                elif change == 'reconciliation':
                    value['receipt_reconciliation_required'] = True
                else:
                    value['statement']['as_of'] = '2026-01-02T12:00:00Z'
                    value['statement_hash'] = digest(value['statement'])
                self.error(code, lambda: self.record(statement=value))
                sign.assert_not_called()

    def test_server_failure_is_propagated(self):
        self.c.request.side_effect = vc.ValunError('stale_statement', 'fetch a fresh tab', 409)
        self.error('stale_statement', lambda: self.c.tab('bob'))


class TabsCLI(unittest.TestCase):
    def run_cli(self, words):
        stream = io.StringIO()
        with contextlib.redirect_stdout(stream), mock.patch.object(cli, '_store', return_value=Store()), \
                mock.patch.object(cli.vc, 'Client') as cls:
            c = cls.return_value
            c.connected, c.participant_id, c.unit = True, ME, 'nanoERG'
            c.tab.return_value = tab_view()
            c.tab_receipts.return_value = {'receipts': []}
            c.record_tab_receipt.return_value = {'receipt': {'id': 'vtr_test'}, 'tracker_mutated': False}
            code = cli.main(words)
        return code, stream.getvalue(), c

    def test_tab_json_and_receipts_route_to_the_client(self):
        code, output, c = self.run_cli(['tab', 'bob', '--json'])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(output), tab_view())
        c.tab.assert_called_once_with('bob')
        code, output, c = self.run_cli(['tab', 'bob', '--receipts', '--json'])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(output), {'receipts': []})
        c.tab_receipts.assert_called_once_with('bob')

    def test_receipt_passes_exact_proof_options(self):
        preimage, payment_hash = '12' * 32, '34' * 32
        code, output, c = self.run_cli(['tab', 'receipt', 'bob', '--amount', '12', '--rail', 'lightning-signet',
                                       '--preimage', preimage, '--payment-hash', payment_hash,
                                       '--bolt11', 'lntbs-test', '--note', 'Received', '--json'])
        self.assertEqual(code, 0)
        self.assertFalse(json.loads(output)['tracker_mutated'])
        c.record_tab_receipt.assert_called_once_with('bob', 12, 'lightning-signet',
                                                    proof={'preimage': preimage, 'payment_hash': payment_hash,
                                                           'bolt11': 'lntbs-test', 'note': 'Received'})

    def test_plain_output_explains_tracker_claim_and_invalid_usage_does_not_call(self):
        code, output, _ = self.run_cli(['tab', 'bob'])
        self.assertEqual(code, 0)
        self.assertIn('They owe you', output)
        self.assertIn('tracker claim remains', output)
        for words in (['tab', 'receipt', 'bob', '--amount', '12'], ['tab', 'bob', '--rail', 'testnet-ack'],
                      ['tab', 'receipt', 'bob', '--amount', '12', '--rail', 'testnet-ack', '--receipts']):
            with self.subTest(words=words):
                code, output, c = self.run_cli(words)
                self.assertEqual(code, 2)
                self.assertIn('Usage:', output)
                c.tab.assert_not_called()
                c.record_tab_receipt.assert_not_called()


if __name__ == '__main__':
    unittest.main()
