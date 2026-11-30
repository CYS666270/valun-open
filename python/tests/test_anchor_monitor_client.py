"""Own-edge client persistence and signature checks, with real local Basis signatures and no server."""
import copy
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'src'))
from valun import basis, records
from valun.avl import digest
from valun.client import Client, SIGNATURES_KEEP_MS

NFT = 'aa' * 32
DENOM = 'erg'
SECRETS = [i.to_bytes(32, 'big') for i in (1, 2, 3)]
A, B, C = [basis.public_key(s).hex() for s in SECRETS]


def state(i, r, total, timestamp):
    msg = basis.note_message(bytes.fromhex(i), bytes.fromhex(r), total, timestamp, bytes.fromhex(NFT), DENOM)
    signature = basis.sign(msg, SECRETS[[A, B, C].index(i)], bytes.fromhex(i)).hex()
    return {'total': total, 'timestamp': timestamp, 'signature': signature}


def snapshot(height, *entries):
    rows = [{'issuer_pubkey': i, 'recipient_pubkey': r, 'total': str(total)} for i, r, total in entries]
    return {'box_id': f'{height:064x}', 'height': height, 'rows': rows, 'digest': digest(rows)}


class Store:
    def __init__(self, key=B):
        self.state = {'pubkey': key, 'participant_id': 'vp_bbbbbbbbbbbb',
                      'pins': {'tracker_nft_id': NFT, 'denomination': DENOM}, 'records': {}}
        self.saved = 0

    def save(self):
        self.saved += 1

    def secret(self):
        return SECRETS[[A, B, C].index(self.state['pubkey'])].hex()

    def token(self):
        return 'local-test'


class MonitorClientTests(unittest.TestCase):
    def setUp(self):
        self.store = Store()
        self.client = Client(self.store)
        self.pair = records.pair_key(A, B)

    def confirm(self, i, r, total, timestamp):
        records.confirm(self.store.state['records'], records.pair_key(i, r), state(i, r, total, timestamp))

    def test_retains_anchored_signature_after_prune_and_detects_first_snapshot_loss(self):
        self.confirm(A, B, 10, 1000)
        first = snapshot(1, (A, B, 10))
        self.assertTrue(self.client.monitor_anchors([first], now_ms=1001)['ok'])
        conf = self.store.state['records'][self.pair]['confirmed']
        self.assertEqual(conf['anchored'], {'box_id': first['box_id'], 'height': 1})
        result = Client._prune(self.store.state, SIGNATURES_KEEP_MS + 100_000, {})
        self.assertEqual(result['signatures'], 0)
        self.assertIn('signature', conf)
        self.assertTrue(self.client.monitor_anchors([first], now_ms=SIGNATURES_KEEP_MS + 100_000)['ok'])
        verdict = self.client.monitor_anchors([snapshot(2)], now_ms=SIGNATURES_KEEP_MS + 100_000)
        self.assertIn('decrease_without_your_consent', [x['alarm'] for x in verdict['alarms']])

    def test_archives_baseline_and_refresh_preserves_anchor_metadata(self):
        self.confirm(A, B, 10, 1000)
        first = snapshot(1, (A, B, 10))
        self.client.monitor_anchors([first], now_ms=1000)
        self.confirm(A, B, 10, 1000)
        self.assertIn('anchored', self.store.state['records'][self.pair]['confirmed'])
        self.confirm(A, B, 15, 2000)
        rec = self.store.state['records'][self.pair]
        self.assertEqual(rec['history'][0]['anchored']['height'], 1)
        Client._prune(self.store.state, SIGNATURES_KEEP_MS + 100_000, {})
        self.assertIn('signature', rec['history'][0])
        self.assertIn('signature', rec['confirmed'])
        verdict = self.client.monitor_anchors([snapshot(2, (A, B, 5))], now_ms=3000)
        self.assertIn('decrease_without_your_consent', [x['alarm'] for x in verdict['alarms']])

    def test_only_unanchored_historical_signatures_expire(self):
        self.confirm(A, B, 5, 500)
        self.confirm(A, B, 10, 1000)
        result = Client._prune(self.store.state, SIGNATURES_KEEP_MS + 100_000, {})
        rec = self.store.state['records'][self.pair]
        self.assertEqual(result['signatures'], 1)
        self.assertNotIn('signature', rec['history'][0])
        self.assertIn('signature', rec['confirmed'])

    def test_rejects_forged_incoming_and_outgoing_states_and_missing_pins(self):
        for issuer, recipient, mine in ((A, B, B), (B, A, B)):
            with self.subTest(issuer=issuer):
                self.store.state['pubkey'] = mine
                pair = records.pair_key(issuer, recipient)
                self.store.state['records'] = {pair: {'confirmed': {'total': 10, 'timestamp': 1000, 'signature': 'aa'}}}
                verdict = self.client.monitor_anchors([snapshot(1, (issuer, recipient, 10))], now_ms=1000)
                self.assertFalse(verdict['ok'])
                self.assertIn('bad_signature', [x.get('cause') for x in verdict['alarms']])
                self.assertNotIn('anchored', self.store.state['records'][pair]['confirmed'])
        self.store.state.pop('pins')
        verdict = self.client.monitor_anchors([snapshot(1)], now_ms=1000)
        self.assertFalse(verdict['ok'])
        self.assertIn('no_pinned_tracker', [x.get('cause') for x in verdict['alarms']])

    def test_rotated_key_edges_are_checked(self):
        self.store.state['pubkey'] = C
        self.store.state['past_pubkeys'] = [{'pubkey': B}]
        self.confirm(A, B, 10, 1000)
        self.assertTrue(self.client.monitor_anchors([snapshot(1, (A, B, 10))], now_ms=1000)['ok'])

    def test_incoming_pending_without_signed_package_is_unknown(self):
        records.add_pending(self.store.state['records'], self.pair, 5, 2000, 'setoff', 'legacy', 'in')
        verdict = self.client.monitor_anchors([snapshot(1)], now_ms=2000)
        self.assertFalse(verdict['ok'])
        self.assertIn('consent_unreadable', [x.get('cause') for x in verdict['alarms']])

    def test_outgoing_pending_without_signature_is_unknown(self):
        pair = records.pair_key(B, A)
        records.add_pending(self.store.state['records'], pair, 5, 2000, 'note', 'legacy', 'out')
        verdict = self.client.monitor_anchors([snapshot(1, (B, A, 5))], now_ms=2000)
        self.assertFalse(verdict['ok'])
        self.assertIn('signature_missing', [x.get('cause') for x in verdict['alarms']])

    def test_anchored_pending_state_survives_promotion_supersession_and_pruning(self):
        pair = records.pair_key(B, A)
        for next_timestamp in (1997, 2997):
            with self.subTest(next_timestamp=next_timestamp):
                self.store.state['records'] = {}
                pending = records.add_pending(self.store.state['records'], pair, 5, 1997, 'note', 'deal', 'out')
                pending['signature'] = state(B, A, 5, 1997)['signature']
                self.assertTrue(self.client.monitor_anchors([snapshot(1, (B, A, 5))], now_ms=2000)['ok'])
                rec = self.store.state['records'][pair]
                self.assertEqual(rec['pending'][0]['anchored']['height'], 1)
                Client._prune(self.store.state, SIGNATURES_KEEP_MS + 100_000,
                              {pair: state(B, A, 0, 1000)})
                self.assertEqual(len(rec['pending']), 1, 'an anchored pending state cannot expire as unused')
                total = 5 if next_timestamp == 1997 else 10
                records.confirm(self.store.state['records'], pair, state(B, A, total, next_timestamp))
                rec = self.store.state['records'][pair]
                retained = rec['confirmed'] if next_timestamp == 1997 else rec['history'][0]
                self.assertEqual(retained['anchored']['height'], 1)
                Client._prune(self.store.state, SIGNATURES_KEEP_MS + 100_000, {})
                self.assertIn('signature', retained)

    def test_partial_pins_and_unreadable_key_history_cannot_pass(self):
        for pins in ({'tracker_nft_id': NFT}, {'tracker_nft_id': NFT, 'denomination': []}):
            self.store.state['pins'] = pins
            verdict = self.client.monitor_anchors([snapshot(1)], now_ms=1000)
            self.assertFalse(verdict['ok'])
            self.assertIn('no_pinned_tracker', [x.get('cause') for x in verdict['alarms']])
        self.store.state['pins'] = {'tracker_nft_id': NFT, 'denomination': DENOM}
        for past in (None, {}, [None], [{}], [4]):
            self.store.state['past_pubkeys'] = past
            verdict = self.client.monitor_anchors([snapshot(1)], now_ms=1000)
            self.assertFalse(verdict['ok'])
            self.assertIn('record_unreadable', [x.get('cause') for x in verdict['alarms']])

    def test_signed_setoff_package_is_retained_and_verified_after_prune(self):
        self.confirm(A, B, 10, 1000)
        self.confirm(B, C, 10, 1000)
        self.client.monitor_anchors([snapshot(1, (A, B, 10), (B, C, 10))], now_ms=1000)
        edges = [(A, B), (B, C)]
        item = {'id': 'setoff-test', 'kind': 'setoff', 'tracker_nft_id': NFT, 'denomination': DENOM,
                'edges': [{'edge': records.pair_key(i, r), 'before': state(i, r, 10, 1000),
                           'new_total': 5, 'timestamp': 2000} for i, r in edges]}
        slots = [[records.pair_key(i, r) + ':new', i, r, 5, 2000] for i, r in edges]
        sigs = {slot[0]: basis.sign(basis.note_message(bytes.fromhex(slot[1]), bytes.fromhex(slot[2]), 5, 2000,
                                                    bytes.fromhex(NFT), DENOM), SECRETS[1], bytes.fromhex(B)).hex()
                for slot in slots}
        self.client._update(lambda s: self.client._keep_anchor_consent(s, item, sigs, slots))
        for i, r in edges:
            self.confirm(i, r, 5, 2000)
        Client._prune(self.store.state, SIGNATURES_KEEP_MS + 100_000, {})
        both = snapshot(2, (A, B, 5), (B, C, 5))
        verdict = self.client.monitor_anchors([both], now_ms=SIGNATURES_KEEP_MS + 100_000)
        self.assertTrue(verdict['ok'], verdict)
        package = self.store.state['anchor_consents']['setoff-test']
        original = copy.deepcopy(package)
        package['edges'][0]['before_total'] = 100
        verdict = self.client.monitor_anchors([both], now_ms=3000)
        self.assertIn('consent_unreadable', [x.get('cause') for x in verdict['alarms']])
        self.store.state['anchor_consents']['setoff-test'] = original
        package = self.store.state['anchor_consents']['setoff-test']
        package['signatures'][slots[0][0]] = 'aa'
        verdict = self.client.monitor_anchors([both], now_ms=3000)
        self.assertFalse(verdict['ok'])
        self.assertIn('consent_unreadable', [x.get('cause') for x in verdict['alarms']])

    def test_repeated_total_retains_earliest_possible_state(self):
        self.confirm(B, A, 10, 1000)
        self.confirm(B, A, 5, 2000)
        self.confirm(B, A, 10, 3000)
        self.assertTrue(self.client.monitor_anchors([snapshot(1, (B, A, 10))], now_ms=3000)['ok'])
        rec = self.store.state['records'][records.pair_key(B, A)]
        self.assertIn('anchored', rec['history'][0])
        self.assertNotIn('anchored', rec['confirmed'])
        verdict = self.client.monitor_anchors([snapshot(2, (B, A, 5))], now_ms=3000)
        self.assertFalse(verdict['alarms'], verdict)

    def test_bad_snapshot_never_marks_records_anchored(self):
        self.confirm(A, B, 10, 1000)
        bad = snapshot(1, (A, B, 10))
        bad['digest'] = '00' * 33
        self.assertFalse(self.client.monitor_anchors([bad], now_ms=1000)['ok'])
        self.assertNotIn('anchored', self.store.state['records'][self.pair]['confirmed'])

    def test_malformed_retained_anchor_is_an_unknown_alarm(self):
        self.confirm(A, B, 10, 1000)
        self.store.state['records'][self.pair]['confirmed']['anchored'] = {'height': 'bad'}
        verdict = self.client.monitor_anchors([snapshot(1, (A, B, 10))], now_ms=1000)
        self.assertFalse(verdict['ok'])
        self.assertIn('record_unreadable', [x.get('cause') for x in verdict['alarms']])

    def test_direct_transfer_package_maps_to_server_id_and_expires(self):
        quote = 'a' * 64
        package_id = f'quote:{quote}:2000'
        package = {'kind': 'transfer', 'id': package_id, 'edges': [
            {'issuer_pubkey': A, 'recipient_pubkey': B, 'before_total': 10, 'total': 7, 'timestamp': 2000},
            {'issuer_pubkey': A, 'recipient_pubkey': C, 'before_total': 0, 'total': 3, 'timestamp': 2000}]}
        self.store.state['anchor_consents'] = {package_id: package}
        attempt = {'route': 'transfer', 'deal_id': 'deal', 'edge': self.pair, 'total': 7,
                   'timestamp': 2000, 'quote_digest': quote}
        self.store.state['transfer_attempts'] = {'deal': [copy.deepcopy(attempt)]}
        Client._note_attempt_id(self.store.state, attempt, 'transfer-id')
        self.assertNotIn(package_id, self.store.state['anchor_consents'])
        self.assertEqual(self.store.state['anchor_consents']['transfer-id']['id'], 'transfer-id')
        self.client._anchor_consents_resolved({'recently_resolved': [{'id': 'transfer-id', 'state': 'expired'}]})
        self.assertFalse(self.store.state['anchor_consents'])
        self.store.state['anchor_consents'] = {'transfer-id': package}
        Client._forget_transfers(self.store.state, 'deal')
        self.assertFalse(self.store.state['anchor_consents'])


if __name__ == '__main__':
    unittest.main()
