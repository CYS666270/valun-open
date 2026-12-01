"""Cross-language verifier conformance: spec/vectors/verifier-parity.json against the Python client.

The vectors are the wave-31 red team's differential-fuzz findings (RT-L1, RT-M1, RT-I4, RT-L2 cases 1482-1490, 1515
and 1582, RT-L3, RT-L8) and their genuine twins. js/test/verifier-parity.test.js replays the same file against the
JavaScript client, so one JSON text gets one verdict, and the same identity fields, in both.
"""
import copy
import importlib.util
import json
import math
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
from valun import basis as vb  # noqa: E402
from valun import card_verify  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import records  # noqa: E402

VECTORS = os.path.join(ROOT, 'spec', 'vectors')
with open(os.path.join(VECTORS, 'verifier-parity.json'), encoding='utf-8') as _f:
    DATA = json.load(_f)
with open(os.path.join(VECTORS, 'note-receipts.json'), encoding='utf-8') as _f:
    RECEIPTS = json.load(_f)
SPECIAL = {'NaN': float('nan'), 'Infinity': float('inf'), '-Infinity': -float('inf')}


def card_named(prefix):
    return next(v for v in DATA['cards'] if v['name'].startswith(prefix))


def verify(vector):
    o = vector['options']
    return card_verify.verify_card_packet(copy.deepcopy(vector['card']), o.get('expected_digest'),
                                          o.get('expected_tracker_nft'), o.get('mandate_record_pubkey'),
                                          now=o.get('now'), strict_identity=o.get('strict_identity', False))


def arg(x):
    return bytes.fromhex(x['bytes']) if 'bytes' in x else x['value']


class VerifierParity(unittest.TestCase):
    def test_the_committed_vectors_are_what_the_generator_writes(self):
        spec = importlib.util.spec_from_file_location('gen_vp', os.path.join(VECTORS, 'generate_verifier_parity.py'))
        gen = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(gen)
        with open(os.path.join(VECTORS, 'verifier-parity.json'), encoding='utf-8') as f:
            self.assertEqual(f.read(), gen.render(gen.build()), 'run python spec/vectors/generate_verifier_parity.py')

    def test_the_file_keeps_the_forms_the_two_parsers_read_differently(self):
        # Re-serializing the file with another tool would turn 1.0 into 1 and silently drop the very cases tested here.
        self.assertIs(type(card_named('fuzz 1484')['card']['card']), float)
        self.assertIs(type(card_named('fuzz 1485')['card']['mandate']['per_deal']), float)
        zero = card_named('fuzz 1486')['card']['mandate']['zero']
        self.assertEqual((type(zero), math.copysign(1, zero)), (float, -1.0))
        self.assertEqual(card_named('fuzz 1487')['card']['mandate']['unsafe'], 2 ** 53 + 1)
        self.assertEqual(card_named('fuzz 1488')['card']['mandate']['text'], chr(0xD800))
        self.assertEqual(sorted(card_named('fuzz 1490')['card']['mandate'])[-2:], [chr(0xE000), chr(0x10000)])

    def test_canonical_strict(self):
        self.assertEqual(DATA['meta']['canonical_strict_depth'], vc.CANONICAL_STRICT_DEPTH)
        for v in DATA['canonical_strict']:
            with self.subTest(v['name']):
                value = json.loads(v['input_json'])
                if v['canonical'] is None:
                    with self.assertRaises(vc.ValunError) as e:
                        vc.canonical_strict(value)
                    self.assertEqual(e.exception.code, 'bad_terms')
                else:
                    self.assertEqual(vc.canonical_strict(value), v['canonical'])

    def test_canonical_sorts_keys_as_the_server_does(self):
        # client.canonical (terms hashes) and canonical_strict share the server's UTF-16 code unit key order.
        value = {chr(0xE000): 1, chr(0x10000): 2, chr(0xFF01): 3, chr(0x1F600): 4, 'e': 5}
        self.assertEqual(vc.canonical(value), vc.canonical_strict(value))
        self.assertEqual([k for k in json.loads(vc.canonical(value))],
                         ['e', chr(0x10000), chr(0x1F600), chr(0xE000), chr(0xFF01)])
        with self.assertRaises(vc.ValunError):
            vc.canonical({1: 'a key that is not text'})

    def test_cards(self):
        limits = DATA['meta']['does_not_prove']
        self.assertEqual(list(card_verify.DOES_NOT_PROVE), limits)
        for v in DATA['cards']:
            with self.subTest(v['name']):
                result, want = verify(v), v['expect']
                self.assertIs(result['valid'], want['valid'], result)
                self.assertEqual(result['edge_coverage'], 'server_supplied_only')
                if not want['valid']:
                    self.assertEqual(result['code'], want['code'], result)
                    self.assertEqual(result['does_not_prove'], limits)
                    continue
                for key, value in want.items():
                    if key == 'edges':
                        self.assertEqual([{f: e[f] for f in ('direction', 'key_bound', 'found', 'total')}
                                          for e in result['edges']], value)
                    elif key != 'valid':
                        self.assertEqual(result[key], value, key)
                self.assertEqual(result['edge_count'], len(result['edges']))
                self.assertEqual('signed_mandate' in result, 'signed_mandate' in v['card'])

    def test_note_receipt_clocks(self):
        base = RECEIPTS['receipts'][DATA['note_receipt_clocks']['receipt']]
        detail = DATA['meta']['invalid_clock_detail']
        self.assertEqual(detail, records.INVALID_CLOCK_DETAIL)
        for v in DATA['note_receipt_clocks']['cases']:
            with self.subTest(v['name']):
                value = v['now_ms'] if 'now_ms' in v else SPECIAL[v['now_ms_special']]
                result, want = records.verify_note_receipt(copy.deepcopy(base), now_ms=value), v['expect']
                if want['invalid_clock']:
                    self.assertEqual(result, {
                        'valid': False, 'status': 'invalid', 'instrument_verified': False,
                        'signature_checks': [{'check': 'clock', 'ok': False, 'detail': detail}],
                        'errors': [f'clock: {detail}'], 'server_claims': None, 'reserve_proof': 'unavailable',
                        'live_collateral_proven_offline': False, 'limitations': list(records.NOTE_RECEIPT_LIMITS),
                        'reason': 'invalid_clock'})
                    continue
                self.assertNotIn('reason', result)
                claims = result['server_claims']
                self.assertEqual({'invalid_clock': False, 'valid': result['valid'], 'status': result['status'],
                                  'cover_by_signed_dates': claims['cover_by_signed_dates'],
                                  'age_seconds': claims['age_seconds'], 'stale': claims['stale']}, want)
        # None is this computer's clock, never refused.
        self.assertNotIn('reason', records.verify_note_receipt(copy.deepcopy(base)))

    def test_basis_inputs(self):
        b = DATA['basis']
        for x in b['verify']:
            with self.subTest(verify=x['name']):
                self.assertIs(vb.verify(arg(x['signature']), arg(x['message']), arg(x['pubkey'])), x['valid'])
        for x in b['public_key']:
            with self.subTest(public_key=x['name']):
                if x['pubkey'] is None:
                    with self.assertRaises((vb.SignatureError, TypeError)):
                        vb.public_key(arg(x['secret']))
                else:
                    self.assertEqual(vb.public_key(arg(x['secret'])).hex(), x['pubkey'])
        for x in b['note_message']:
            with self.subTest(note_message=x['name']):
                args = (bytes.fromhex(x['issuer']), bytes.fromhex(x['recipient']), x['total'], x['timestamp'],
                        bytes.fromhex(x['tracker_nft_id']))
                if x['message'] is None:
                    with self.assertRaises(vb.SignatureError):
                        vb.note_message(*args)
                    with self.assertRaises(vb.SignatureError):
                        vb.prior_ack_message(args[0], args[1], x['total'], 0, x['timestamp'], args[4])
                else:
                    self.assertEqual(vb.note_message(*args).hex(), x['message'])
        for x in b['debt_key']:
            with self.subTest(debt_key=x['name']):
                if x['debt_key'] is None:
                    with self.assertRaises(vb.SignatureError):
                        vb.debt_key(arg(x['issuer']), arg(x['recipient']), x['denomination'])
                else:
                    self.assertEqual(vb.debt_key(arg(x['issuer']), arg(x['recipient']), x['denomination']).hex(),
                                     x['debt_key'])

    def test_basis_verify_never_raises(self):
        good = next(x for x in DATA['basis']['verify'] if x['valid'])
        sig, msg, pk = (arg(good[k]) for k in ('signature', 'message', 'pubkey'))
        self.assertIs(vb.verify(bytearray(sig), memoryview(msg), bytearray(pk)), True)
        for bad in (None, 0, 1.5, 'text', [], {}, object(), b'', sig[:33], sig + b'\x00'):
            for args in ((bad, msg, pk), (sig, bad, pk), (sig, msg, bad)):
                with self.subTest(args=repr(bad)[:20]):
                    self.assertIs(vb.verify(*args), False)
        self.assertIs(vb.ergo_verify_dlog(None, None, None), False)
        self.assertIs(vb.ergo_verify_dlog(b'\x00' * 56, 'text', pk), False)


if __name__ == '__main__':
    unittest.main()
