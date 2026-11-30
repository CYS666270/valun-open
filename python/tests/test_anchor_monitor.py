"""Own-edge monitor rules, without a network, signature verifier, or client store.

Mirrors server/test/anchor-monitor.unit.test.mjs, including its ambiguous-timeline
and adversarial anchoring cases. An optional Node comparison checks full verdicts
against that independent implementation; the Python assertions run without Node.
"""
import copy
import json
import random
import shutil
import subprocess
import sys
import unittest
from datetime import datetime, timezone
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent / 'src'))
from valun import anchor_monitor as am
from valun.avl import digest


def key(n):
    return '02' + f'{n:02x}' * 32


ME, A, B, C, D, OTHER = map(key, (1, 2, 3, 4, 5, 9))
T0 = 1_794_657_600_000  # 2026-11-14T12:00:00.000Z
DAY = 86_400_000
TOKEN = 'token:' + 'ab' * 32


def ts(minutes, residue=0):
    return T0 + minutes * 60_000 + residue


def box(height):
    return f'{height:064x}'


def edge(issuer, recipient, denomination='erg'):
    return {'issuer_pubkey': issuer, 'recipient_pubkey': recipient, 'denomination': denomination}


def state(issuer, recipient, total, timestamp, **more):
    return {**edge(issuer, recipient), 'total': str(total), 'timestamp': timestamp,
            'signature': f'sig{timestamp}', **more}


def snap(height, entries):
    rows = [{**edge(issuer, recipient), 'total': str(total)} for issuer, recipient, total in [(OTHER, D, 777), *entries]]
    return {'box_id': box(height), 'height': height, 'digest': digest(rows), 'rows': rows}


def package(kind, package_id, entries):
    return {'kind': kind, 'id': package_id,
            'edges': [{**edge(i, r), 'before_total': str(before), 'total': str(total), 'timestamp': timestamp}
                      for i, r, before, total, timestamp in entries]}


def run(**kwargs):
    return am.monitor(keys=[ME], **{'states': [], 'consents': [], 'now_ms': ts(10_000), **kwargs})


def kinds(result):
    return [alarm['alarm'] for alarm in result['alarms']]


def causes(result):
    return [alarm.get('cause') for alarm in result['alarms']]


def iso(ms):
    return datetime.fromtimestamp(ms / 1000, timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def setoff_records():
    s = ts(3, 998)
    states = [state(ME, B, 10, ts(1)), state(ME, B, 6, s), state(C, ME, 4, ts(1)), state(C, ME, 0, s)]
    consents = [package('setoff', 'vs_1', [(ME, B, 10, 6, s), (C, ME, 4, 0, s)])]
    return states, consents


class MonitorTests(unittest.TestCase):
    def test_documented_exports_and_dictionary_call(self):
        self.assertEqual(tuple(am.ALARMS), ('decrease_without_your_consent', 'partial_setoff', 'partial_transfer',
                                          'reverted_to_superseded_state', 'above_your_signed_state', 'unknown'))
        self.assertEqual(tuple(am.WARNINGS), ('not_yet_anchored',))
        self.assertEqual((am.ANCHOR_GRACE_MS, am.DEFAULT_CHECK_INTERVAL_S, am.MAX_TIMESTAMP_MS),
                         (180_000, 300, 8_640_000_000_000_000))
        args = {'keys': [ME], 'states': [state(A, ME, 3_000_000, ts(1))],
                'snapshots': [snap(100, [(A, ME, 3_000_000)])]}
        result = am.monitor(args)
        self.assertEqual(result, am.monitor(**args))
        self.assertTrue(result['ok'])
        self.assertEqual((result['alarms'], result['warnings']), ([], []))
        self.assertEqual(result['edges'], [{'edge': edge(A, ME), 'roles': ['creditor'], 'anchored_total': '3000000',
                                           'latest_state': {'total': '3000000', 'timestamp': ts(1), 'signature': f'sig{ts(1)}'},
                                           'status': 'anchored'}])

    def test_complete_setoff_and_transfer_for_each_participant(self):
        states, consents = setoff_records()
        result = run(states=states, consents=consents,
                     snapshots=[snap(100, [(ME, B, 10), (C, ME, 4)]), snap(200, [(ME, B, 6), (C, ME, 0)])])
        self.assertEqual((result['ok'], result['alarms'], result['warnings']), (True, [], []))
        x = ts(7, 999)
        transfer = [package('transfer', 'vt', [(A, ME, 10, 7, x), (A, C, 0, 3, x)])]
        snapshots = [snap(100, [(A, ME, 10)]), snap(200, [(A, ME, 7), (A, C, 3)])]
        for participant, states in [(ME, [state(A, ME, 10, ts(1)), state(A, ME, 7, x)]),
                                    (A, [state(A, ME, 10, ts(1)), state(A, ME, 7, x), state(A, C, 3, x)]),
                                    (C, [state(A, C, 3, x)])]:
            with self.subTest(participant=participant):
                result = am.monitor(keys=[participant], states=states, consents=transfer if participant != C else [],
                                    snapshots=snapshots, now_ms=ts(10))
                self.assertEqual((result['ok'], result['alarms'], result['warnings']), (True, [], []))

    def test_lag_due_boundary_and_daily_cap(self):
        states = [state(A, ME, 3, ts(1), anchored={'box_id': box(100), 'height': 100}), state(A, ME, 5, ts(20))]
        snapshots = [snap(150, [(A, ME, 3)])]
        due = ts(20) + 300_000 + am.ANCHOR_GRACE_MS
        for now, overdue in [(ts(21), False), (due, False), (due + 1, True), (None, None), ('late', None), (True, None)]:
            result = run(states=states, snapshots=snapshots, now_ms=now)
            warning = result['warnings'][0]
            self.assertTrue(result['ok'])
            self.assertEqual(result['edges'][0]['status'], 'not_yet_anchored')
            self.assertEqual((warning['warning'], warning['edge'], warning['roles'], warning['box_id'], warning['height'],
                              warning['anchored_total'], warning['latest_state']['total'], warning['expected_by'], warning['overdue']),
                             ('not_yet_anchored', edge(A, ME), ['creditor'], box(150), 150, '3', '5', iso(due), overdue))
        reset = '2026-11-15T00:00:00.000Z'
        anchoring = {'daily_cap': {'limit': 50, 'signed_today': 50, 'resets_at': reset}}
        result = run(states=states, snapshots=snapshots, anchoring=anchoring, now_ms=due + 1)
        self.assertFalse(result['warnings'][0]['overdue'])
        self.assertEqual(result['warnings'][0]['expected_by'], '2026-11-15T00:08:00.000Z')
        self.assertIn('after the daily cap', result['warnings'][0]['message'])
        anchoring['daily_cap']['signed_today'] = 49
        self.assertEqual(run(states=states, snapshots=snapshots, anchoring=anchoring)['warnings'][0]['expected_by'], iso(due))

    def test_signed_decrease_lag_and_fresh_absence(self):
        states, consents = setoff_records()
        lag = run(states=states, consents=consents, snapshots=[snap(100, [(ME, B, 10), (C, ME, 4)])])
        self.assertTrue(lag['ok'])
        self.assertEqual(lag['alarms'], [])
        self.assertEqual([(w['anchored_total'], w['latest_state']['total'], w['overdue']) for w in lag['warnings']],
                         [('10', '6', True), ('4', '0', True)])
        self.assertTrue(all('until then the chain commits the higher total' in w['message'] for w in lag['warnings']))
        fresh = run(states=[state(B, ME, 1, ts(30))], snapshots=[snap(150, [])], now_ms=ts(31))
        self.assertEqual((fresh['ok'], fresh['warnings'][0]['anchored_total'], fresh['warnings'][0]['overdue']), (True, None, False))

    def test_retained_state_makes_lowered_or_dropped_first_anchor_decisive(self):
        old = T0 - 40 * DAY
        retained = state(A, ME, 3_000_000, old, anchored={'box_id': box(100), 'height': 100})
        for total in [2_000_000, None]:
            result = run(states=[retained], snapshots=[snap(500, [] if total is None else [(A, ME, total)])])
            self.assertFalse(result['ok'])
            self.assertEqual(kinds(result), ['decrease_without_your_consent'])
            alarm = result['alarms'][0]
            self.assertEqual((alarm['role'], alarm['edge'], alarm['box_id'], alarm['height'], alarm['anchored_total'], alarm['your_state']),
                             ('creditor', edge(A, ME), box(500), 500, None if total is None else str(total),
                              {'total': '3000000', 'timestamp': old, 'signature': f'sig{old}'}))
            self.assertEqual(result['edges'][0]['status'], 'alarm')
            self.assertEqual(result['warnings'], [])
        bare = run(states=[state(A, ME, 3, ts(1))], snapshots=[snap(500, [])])
        self.assertEqual((bare['ok'], kinds(bare), bare['warnings'][0]['overdue']), (True, [], True))
        later = run(states=[state(A, ME, 3, ts(1), anchored={'box_id': box(900), 'height': 900})], snapshots=[snap(500, [])])
        self.assertEqual(kinds(later), [])

    def test_decrease_reversion_buried_and_alarm_deduplication(self):
        scenarios = [
            ([state(A, ME, 3, ts(1))], [snap(100, [(A, ME, 3)]), snap(200, [(A, ME, 2)]),
                                       snap(300, [(A, ME, 2)]), snap(400, [(A, ME, 2)])], 200, '3', None),
            ([state(A, ME, 6, ts(1)), state(A, ME, 10, ts(2))],
             [snap(100, [(A, ME, 6)]), snap(200, [(A, ME, 10)]), snap(300, [(A, ME, 6)])], 300, '10', None),
            ([state(A, ME, 10, ts(1)), state(A, ME, 6, ts(2)), state(A, ME, 9, ts(3))],
             [snap(100, [(A, ME, 10)]), snap(200, [(A, ME, 9)])], 200, '10', '6'),
        ]
        for states, snapshots, height, before, decreased in scenarios:
            result = run(states=states, snapshots=snapshots)
            self.assertEqual(kinds(result), ['decrease_without_your_consent'])
            alarm = result['alarms'][0]
            self.assertEqual((alarm['height'], alarm['your_state']['total']), (height, before))
            self.assertEqual(alarm.get('decreased_to', {}).get('total'), decreased)

    def test_lowest_consented_state_and_unknown_between(self):
        s = ts(2, 998)
        states = [state(A, ME, 10, ts(1)), state(A, ME, 6, s), state(ME, B, 4, ts(1)), state(ME, B, 0, s)]
        consents = [package('setoff', 'vs', [(A, ME, 10, 6, s), (ME, B, 4, 0, s)])]
        for total, alarm, cause in [(8, 'unknown', 'state_not_held'), (5, 'decrease_without_your_consent', None)]:
            result = run(states=states, consents=consents,
                         snapshots=[snap(100, [(A, ME, 10), (ME, B, 4)]), snap(200, [(A, ME, total), (ME, B, 0)])])
            self.assertEqual(kinds(result), [alarm])
            self.assertEqual(causes(result), [cause])
            if total == 5:
                self.assertEqual(result['alarms'][0]['your_state']['total'], '6')
                self.assertIn('the lowest you hold since your state 10', result['alarms'][0]['message'])

    def test_partial_setoff_and_bad_net(self):
        s = ts(5, 998)
        states = [state(C, ME, 10, ts(1)), state(ME, B, 8, ts(1)), state(C, ME, 6, s), state(ME, B, 4, s)]
        consents = [package('setoff', 'vs', [(C, ME, 10, 6, s), (ME, B, 8, 4, s), (B, C, 5, 1, s)])]
        result = run(states=states, consents=consents,
                     snapshots=[snap(100, [(C, ME, 10), (ME, B, 8)]), snap(200, [(C, ME, 6), (ME, B, 8)]),
                                snap(300, [(C, ME, 6), (ME, B, 4)])])
        self.assertEqual(kinds(result), ['partial_setoff'])
        alarm = result['alarms'][0]
        self.assertEqual((alarm['consent_id'], alarm['height'], alarm['role']), ('vs', 200, 'member'))
        self.assertEqual(alarm['lowered'], [{**edge(C, ME), 'before_total': '10', 'total': '6', 'anchored_total': '6'}])
        self.assertEqual(alarm['not_lowered'], [{**edge(ME, B), 'before_total': '8', 'total': '4', 'anchored_total': '8'}])
        self.assertEqual([e['status'] for e in result['edges']], ['alarm', 'alarm'])
        favourable = run(states=states, consents=consents, snapshots=[snap(200, [(C, ME, 10), (ME, B, 4)])])
        self.assertEqual(kinds(favourable), [])
        skew = run(states=states, consents=[package('setoff', 'bad', [(C, ME, 10, 6, s), (ME, B, 8, 5, s)])],
                   snapshots=[snap(100, [(C, ME, 10), (ME, B, 8)]), snap(200, [(C, ME, 6), (ME, B, 4)])])
        self.assertIn('consent_unreadable', causes(skew))
        self.assertIn('decrease_without_your_consent', kinds(skew))

    def test_partial_transfer_old_creditor_issuer_and_unconfirmed(self):
        x = ts(7, 999)
        for before, anchored, alarm, cause in [(0, None, 'partial_transfer', None),
                                               (5, 5, 'unknown', 'transfer_unconfirmed'),
                                               (0, 0, 'unknown', 'transfer_unconfirmed')]:
            rows = [(A, ME, 7)] + ([] if anchored is None else [(A, C, anchored)])
            result = run(states=[state(A, ME, 10, ts(1)), state(A, ME, 7, x)],
                         consents=[package('transfer', 'vt', [(A, ME, 10, 7, x), (A, C, before, before + 3, x)])],
                         snapshots=[snap(100, [(A, ME, 10)]), snap(200, rows)])
            self.assertEqual((kinds(result), causes(result)), ([alarm], [cause]))
            self.assertEqual(result['alarms'][0]['role'], 'old_creditor')
            self.assertEqual(result['alarms'][0]['raised_edge']['anchored_total'], None if anchored is None else str(anchored))
        result = run(states=[state(ME, B, 10, ts(1)), state(ME, B, 7, x), state(ME, C, 3, x)],
                     consents=[package('transfer', 'vt', [(ME, B, 10, 7, x), (ME, C, 0, 3, x)])],
                     snapshots=[snap(100, [(ME, B, 10)]), snap(200, [(ME, B, 10), (ME, C, 3)])])
        self.assertEqual(kinds(result), ['partial_transfer'])
        self.assertEqual(result['alarms'][0]['role'], 'issuer')
        self.assertIn('so you owe 3 twice on chain', result['alarms'][0]['message'])

    def test_reverted_issuer_and_favourable_creditor(self):
        states, consents = setoff_records()
        snapshots = [snap(100, [(ME, B, 10), (C, ME, 4)]), snap(200, [(ME, B, 6), (C, ME, 0)]),
                     snap(300, [(ME, B, 10), (C, ME, 0)])]
        result = run(states=states, consents=consents, snapshots=snapshots)
        self.assertEqual(kinds(result), ['reverted_to_superseded_state'])
        alarm = result['alarms'][0]
        self.assertEqual((alarm['height'], alarm['role'], alarm['anchored_total'], alarm['your_state']['total'],
                          alarm['superseded_state']['total']), (300, 'issuer', '10', '6', '10'))
        self.assertEqual(kinds(run(states=[*states, state(ME, B, 10, ts(4))], consents=consents, snapshots=snapshots)), [])
        kept = copy.deepcopy(states)
        kept[1]['anchored'] = {'box_id': box(200), 'height': 200}
        self.assertEqual(kinds(run(states=kept, consents=consents, snapshots=snapshots[-1:])), ['reverted_to_superseded_state'])
        creditor = am.monitor(keys=[B], states=[state(ME, B, 10, ts(1)), state(ME, B, 6, ts(3, 998))],
                              consents=[package('transfer', 'vt', [(ME, B, 10, 6, ts(3, 998)), (ME, D, 0, 4, ts(3, 998))])],
                              snapshots=[snap(100, [(ME, B, 10)]), snap(200, [(ME, B, 6), (ME, D, 4)]),
                                         snap(300, [(ME, B, 10), (ME, D, 4)])], now_ms=ts(100))
        self.assertEqual(kinds(creditor), [])
        self.assertEqual(creditor['edges'][0]['status'], 'differs_in_your_favour')

    def test_above_signed_state_and_all_participant_keys(self):
        result = run(states=[state(ME, B, 10, ts(1))], snapshots=[snap(100, [(ME, B, 10)]), snap(200, [(ME, B, 12)])])
        self.assertEqual(kinds(result), ['above_your_signed_state'])
        self.assertEqual(result['alarms'][0]['your_state']['total'], '10')
        forged = run(snapshots=[snap(100, [(ME, D, 5)])])
        self.assertEqual(kinds(forged), ['above_your_signed_state'])
        self.assertIsNone(forged['alarms'][0]['your_state'])
        self.assertIn('you signed nothing on it', forged['alarms'][0]['message'])
        earlier = key(7)
        self.assertEqual(kinds(am.monitor(keys=[ME, earlier], snapshots=[snap(100, [(earlier, D, 1)])])), ['above_your_signed_state'])
        self.assertEqual(kinds(run(snapshots=[snap(100, [(earlier, D, 1)])])), [])

    def test_snapshot_verification_conflicts_duplicates_and_order(self):
        bad = snap(100, [(A, ME, 3)])
        bad['rows'][1]['total'] = '2'
        result = run(states=[state(A, ME, 3, ts(1))], snapshots=[bad])
        self.assertEqual(causes(result), ['snapshot_unverified', 'no_snapshot'])
        self.assertEqual(result['snapshots'], {'given': 1, 'verified': 0, 'latest': None})
        self.assertEqual(result['edges'][0]['status'], 'unchecked')
        duplicate_row = snap(100, [(A, ME, 3)])
        duplicate_row['rows'].append(copy.deepcopy(duplicate_row['rows'][1]))
        self.assertEqual(causes(run(snapshots=[duplicate_row])), ['snapshot_unverified', 'no_snapshot'])
        two = snap(100, [(A, ME, 3)])
        three = {**snap(100, [(A, ME, 2)]), 'box_id': box(101)}
        result = run(states=[state(A, ME, 3, ts(1))], snapshots=[two, three, snap(200, [(A, ME, 3)])])
        self.assertEqual(causes(result), ['snapshot_conflict', 'snapshot_conflict'])
        self.assertEqual(result['snapshots'], {'given': 3, 'verified': 1, 'latest': {'box_id': box(200), 'height': 200}})
        same_box = {**snap(200, [(A, ME, 3)]), 'box_id': box(100)}
        self.assertEqual(causes(run(snapshots=[two, same_box])), ['snapshot_conflict', 'snapshot_conflict', 'no_snapshot'])
        result = run(states=[state(A, ME, 3, ts(1)), state(A, ME, 5, ts(2))],
                     snapshots=[snap(200, [(A, ME, 5)]), two, copy.deepcopy(two)])
        self.assertEqual((result['alarms'], result['snapshots']['verified'], result['edges'][0]['status']), ([], 2, 'anchored'))

    def test_committed_rows_and_denominations(self):
        snapshot = snap(100, [(A, ME, 3)])
        served = copy.deepcopy(snapshot)
        for row in served['rows']:
            row['committed_total'] = row.pop('total')
            row['debt_key'] = 'ignored'
        result = run(states=[state(A, ME, 3, ts(1))], snapshots=[served])
        self.assertTrue(result['ok'])
        served['rows'][0]['total'] = served['rows'][0]['committed_total']
        self.assertEqual(causes(run(snapshots=[served])), ['snapshot_unreadable', 'no_snapshot'])
        rows = [{**edge(A, ME, TOKEN), 'total': '4'}, {**edge(A, ME), 'total': '3'}]
        token_snap = {'box_id': box(100), 'height': 100, 'digest': digest(rows), 'rows': rows}
        result = run(states=[state(A, ME, 4, ts(1), denomination=TOKEN), state(A, ME, 3, ts(2))], snapshots=[token_snap])
        self.assertTrue(result['ok'])
        self.assertEqual(len(result['edges']), 2)
        no_denomination = copy.deepcopy(snapshot)
        for row in no_denomination['rows']:
            row.pop('denomination')
        s = state(A, ME, 3, ts(1))
        s.pop('denomination')
        self.assertTrue(run(states=[s], snapshots=[no_denomination])['ok'])

    def test_missing_signatures_records_states_and_snapshots(self):
        pruned = run(states=[state(A, ME, 3, ts(1), signature=None)], snapshots=[snap(100, [(A, ME, 3)])])
        self.assertEqual(causes(pruned), ['signature_missing'])
        self.assertFalse(pruned['ok'])
        self.assertEqual(causes(run(snapshots=[])), ['no_snapshot'])
        self.assertEqual(causes(run(snapshots=[{'box_id': 'x'}])), ['snapshot_unreadable', 'no_snapshot'])
        self.assertEqual(causes(run(states=[state(A, ME, '03', ts(1))], snapshots=[snap(100, [(A, ME, 3)])])),
                         ['record_unreadable', 'state_not_held'])
        twin = run(states=[state(A, ME, 3, ts(1)), state(A, ME, 4, ts(1))], snapshots=[snap(100, [(A, ME, 3)])])
        self.assertEqual(causes(twin), ['record_conflict', 'state_not_held'])
        self.assertEqual(causes(run(states=[state(A, ME, 3, ts(1))], snapshots=[snap(100, [(A, ME, 5)])])), ['state_not_held'])
        self.assertEqual(causes(run(states=[state(ME, B, 3, ts(1)), state(ME, B, 9, ts(2))],
                                    snapshots=[snap(100, [(ME, B, 3)]), snap(200, [(ME, B, 5)])])), ['state_not_signed'])
        self.assertEqual(causes(am.monitor(keys=[], snapshots=[snap(100, [])])), ['keys_missing'])
        self.assertFalse(am.monitor()['ok'])
        self.assertEqual(causes(am.monitor(keys=[ME, 'bad'], snapshots=[snap(100, [])])), ['record_unreadable'])

    def test_duplicate_records_merge_signature_and_latest_anchor(self):
        records = [state(A, ME, 3, ts(1), signature=None), state(A, ME, 3, ts(1), signature='kept',
                   anchored={'box_id': box(100), 'height': 100}), state(A, ME, 3, ts(1), signature=None,
                   anchored={'box_id': box(50), 'height': 50})]
        result = run(states=records, snapshots=[snap(200, [(A, ME, 3)])])
        self.assertTrue(result['ok'])
        self.assertEqual(result['edges'][0]['latest_state']['signature'], 'kept')
        self.assertEqual(kinds(run(states=records, snapshots=[snap(200, [])])), ['decrease_without_your_consent'])

    def test_malformed_retained_anchor_metadata_is_unknown(self):
        for mark in [False, 0, 'bad', [], {}, {'box_id': box(100)}, {'height': 100},
                     {'box_id': 'bad', 'height': 100}, {'box_id': box(100), 'height': -1},
                     {'box_id': box(100), 'height': True}, {'box_id': box(100), 'height': '100'},
                     {'box_id': box(100), 'height': 1.5}, {'box_id': box(100), 'height': 1 << 53}]:
            with self.subTest(mark=mark):
                result = run(states=[state(A, ME, 3, ts(1), anchored=mark)], snapshots=[snap(100, [(A, ME, 3)])])
                self.assertFalse(result['ok'])
                self.assertIn('record_unreadable', causes(result))
        self.assertTrue(run(states=[state(A, ME, 3, ts(1), anchored=None)], snapshots=[snap(100, [(A, ME, 3)])])['ok'])

    def test_equal_totals_do_not_decide_ambiguous_packages(self):
        x = ts(6, 999)
        mine = [state(ME, B, 7, ts(1)), state(ME, B, 10, ts(3)), state(ME, B, 7, x), state(ME, C, 3, x)]
        vt = [package('transfer', 'vt_eq', [(ME, B, 10, 7, x), (ME, C, 0, 3, x)])]
        snapshots = [snap(100, [(ME, B, 7)]), snap(200, [(ME, B, 7), (ME, C, 3)])]
        for keys, states in [([ME], mine), ([B], mine[:3])]:
            result = am.monitor(keys=keys, states=states, consents=vt, snapshots=snapshots, now_ms=ts(10_000))
            self.assertEqual((result['ok'], result['alarms'], result['warnings']), (True, [], []))
        s = ts(6, 998)
        result = run(states=[state(ME, B, 5, ts(1)), state(ME, B, 8, ts(3)), state(ME, B, 5, s),
                             state(C, ME, 10, ts(1)), state(C, ME, 7, s)],
                     consents=[package('setoff', 'vs_eq', [(ME, B, 8, 5, s), (C, ME, 10, 7, s)])],
                     snapshots=[snap(100, [(ME, B, 5), (C, ME, 10)]), snap(200, [(ME, B, 5), (C, ME, 7)])])
        self.assertEqual((result['ok'], result['alarms'], result['warnings']), (True, [], []))

    def test_superseded_states_can_break_packages(self):
        s = ts(2, 998)
        result = run(states=[state(A, ME, 10, ts(1)), state(A, ME, 6, s), state(A, ME, 12, ts(3)),
                             state(ME, B, 4, ts(1)), state(ME, B, 0, s)],
                     consents=[package('setoff', 'vs', [(A, ME, 10, 6, s), (ME, B, 4, 0, s)])],
                     snapshots=[snap(100, [(A, ME, 10), (ME, B, 4)]), snap(200, [(A, ME, 6), (ME, B, 0)]),
                                snap(300, [(A, ME, 10), (ME, B, 0)])])
        self.assertEqual((kinds(result), causes(result)), (['unknown'], ['superseded_state']))
        self.assertEqual((result['alarms'][0]['your_state']['total'], result['alarms'][0]['superseded_state']['total']), ('12', '10'))
        x = ts(2, 999)
        result = run(states=[state(ME, B, 8, ts(0)), state(ME, B, 10, ts(1)), state(ME, B, 7, x), state(ME, C, 3, x)],
                     consents=[package('transfer', 'vt', [(ME, B, 10, 7, x), (ME, C, 0, 3, x)])],
                     snapshots=[snap(100, [(ME, B, 8)]), snap(200, [(ME, B, 10)]), snap(300, [(ME, B, 8), (ME, C, 3)])])
        self.assertEqual(kinds(result), ['reverted_to_superseded_state', 'partial_transfer'])
        self.assertIn('so you owe 1 more than you signed for', result['alarms'][1]['message'])
        t3 = ts(3, 998)
        result = run(states=[state(ME, B, 6, ts(1)), state(ME, B, 10, ts(2)), state(ME, B, 4, t3),
                             state(C, ME, 6, ts(1)), state(C, ME, 0, t3)],
                     consents=[package('setoff', 'vs3', [(C, ME, 6, 0, t3), (ME, B, 10, 4, t3)])],
                     snapshots=[snap(100, [(ME, B, 6), (C, ME, 6)]), snap(200, [(ME, B, 10), (C, ME, 6)]),
                                snap(300, [(ME, B, 6), (C, ME, 0)])])
        self.assertEqual(kinds(result), ['reverted_to_superseded_state', 'partial_setoff'])

    def test_consent_before_total_cannot_erase_intervening_note(self):
        s = ts(2, 998)
        result = run(states=[state(A, ME, 10, ts(1)), state(A, ME, 100, ts(1, 500)), state(A, ME, 6, s),
                             state(ME, B, 8, ts(1)), state(ME, B, 4, s)],
                     consents=[package('setoff', 'vs_b', [(A, ME, 10, 6, s), (ME, B, 8, 4, s)])],
                     snapshots=[snap(100, [(A, ME, 10), (ME, B, 8)]), snap(200, [(A, ME, 6), (ME, B, 4)])])
        self.assertEqual(kinds(result), ['decrease_without_your_consent'])
        alarm = result['alarms'][0]
        self.assertEqual((alarm['your_state']['total'], alarm['decreased_to']['total'], alarm['consents']),
                         ('100', '6', [{'consent_id': 'vs_b', 'before_total': '10'}]))
        self.assertIn('so 90 more was taken', alarm['message'])
        honest = run(states=[state(A, ME, 10, ts(1)), state(A, ME, 8, s), state(ME, B, 8, ts(1)), state(ME, B, 4, s)],
                     consents=[package('setoff', 'vs_h', [(A, ME, 12, 8, s), (ME, B, 8, 4, s)])],
                     snapshots=[snap(100, [(A, ME, 10), (ME, B, 8)]), snap(200, [(A, ME, 8), (ME, B, 4)])])
        self.assertTrue(honest['ok'])

    def test_whole_package_stops_reading_after_complete_anchor(self):
        states, consents = setoff_records()
        result = run(states=states, consents=consents,
                     snapshots=[snap(100, [(ME, B, 10), (C, ME, 4)]), snap(200, [(ME, B, 6), (C, ME, 0)]),
                                snap(300, [(ME, B, 10), (C, ME, 0)])])
        self.assertEqual(kinds(result), ['reverted_to_superseded_state'])
        self.assertNotIn('partial_setoff', kinds(result))

    def test_operator_data_cannot_delay_overdue_unboundedly(self):
        states = [state(A, ME, 3, ts(1), anchored={'box_id': box(100), 'height': 100}), state(B, ME, 5, ts(20))]
        snapshots, due = [snap(200, [])], ts(20) + 300_000 + am.ANCHOR_GRACE_MS
        for anchoring in [None, [], 'bad', {'check_interval_seconds': 300}, {'check_interval_seconds': 3e8},
                          {'check_interval_seconds': 1e13}, {'check_interval_seconds': -5}, {'check_interval_seconds': 'x'},
                          {'check_interval_seconds': True}, {'check_interval_seconds': float('nan')},
                          {'check_interval_seconds': float('inf')}]:
            result = run(states=states, snapshots=snapshots, anchoring=anchoring, now_ms=due + 1)
            self.assertEqual(kinds(result), ['decrease_without_your_consent'])
            self.assertEqual((result['warnings'][0]['overdue'], result['warnings'][0]['expected_by']), (True, iso(due)))
        shorter = run(states=states, snapshots=snapshots, anchoring={'check_interval_seconds': 60},
                      now_ms=ts(20) + 60_000 + am.ANCHOR_GRACE_MS + 1)
        self.assertTrue(shorter['warnings'][0]['overdue'])
        for reset, expected in [('+275760-09-13T00:00:00.000Z', due + DAY), ('soon', due), (None, due)]:
            capped = {'check_interval_seconds': 300, 'daily_cap': {'limit': 50, 'signed_today': 50, 'resets_at': reset}}
            warning = run(states=states, snapshots=snapshots, anchoring=capped, now_ms=due + DAY + 1)['warnings'][0]
            self.assertEqual((warning['overdue'], warning['expected_by']), (True, iso(expected)))

    def test_javascript_timestamp_range_and_extended_years(self):
        end = run(states=[state(B, ME, 5, am.MAX_TIMESTAMP_MS)], snapshots=[snap(200, [])], now_ms=ts(1))
        self.assertEqual((end['warnings'][0]['expected_by'], end['warnings'][0]['overdue']), (None, False))
        self.assertIn("expected by a time past JavaScript's Date range", end['warnings'][0]['message'])
        almost = run(states=[state(B, ME, 5, am.MAX_TIMESTAMP_MS - 480_000)], snapshots=[snap(200, [])])
        self.assertEqual(almost['warnings'][0]['expected_by'], '+275760-09-13T00:00:00.000Z')
        for timestamp in [-1, 9_000_000_000_000_000, 1.5, True, '123', None, float('inf')]:
            self.assertIn('record_unreadable', causes(run(states=[state(A, ME, 3, timestamp)], snapshots=[snap(100, [])])))
        self.assertEqual(causes(run(consents=[package('setoff', 'vs_t', [(A, ME, 3, 1, 9e15), (ME, B, 2, 0, 9e15)])],
                                   snapshots=[snap(100, [])])), ['consent_unreadable'])

    def test_amounts_follow_avl_and_distinguish_zero_from_absence(self):
        for total in [0, 1, (1 << 64) - 1, '0', '18446744073709551615', 3.0]:
            s = state(A, ME, total, ts(1))
            s['total'] = total
            snapshot = snap(100, [(A, ME, 0)])
            snapshot['rows'][1]['total'] = total
            snapshot['digest'] = digest(snapshot['rows'])
            self.assertTrue(run(states=[s], snapshots=[snapshot])['ok'])
        for total in [-1, 1 << 64, '03', '+1', ' 1', '1\n', True, 1.5, float('inf'), float('nan'), float(1 << 53), None, {}, []]:
            s = state(A, ME, 3, ts(1))
            s['total'] = total
            result = run(states=[s], snapshots=[snap(100, [])])
            self.assertIn('record_unreadable', causes(result))
        present = run(states=[state(A, ME, 0, ts(1))], snapshots=[snap(100, [(A, ME, 0)])])
        absent = run(states=[state(A, ME, 0, ts(1))], snapshots=[snap(100, [])])
        self.assertEqual(present['edges'][0]['anchored_total'], '0')
        self.assertIsNone(absent['edges'][0]['anchored_total'])
        self.assertEqual(absent['warnings'][0]['latest_state']['total'], '0')

    def test_unreadable_caller_json_never_throws_or_passes(self):
        invalid = [None, False, 1, 1.5, 'bad', [], {}, {'issuer_pubkey': A}]
        for item in invalid:
            with self.subTest(item=item):
                for field in ['states', 'consents', 'snapshots']:
                    args = {'keys': [ME], 'snapshots': [snap(100, [])], field: [item]}
                    result = am.monitor(**args)
                    self.assertFalse(result['ok'])
                    self.assertIn('unknown', kinds(result))
        for field in ['states', 'consents', 'snapshots']:
            for value in [None, 'bad', {}, False, 1]:
                args = {'keys': [ME], 'snapshots': [snap(100, [])], field: value}
                self.assertFalse(am.monitor(**args)['ok'])
        for value in [None, False, [], 'bad', 3]:
            self.assertFalse(am.monitor(value)['ok'])
        for height in [True, -1, 0.5, 1 << 53, '100']:
            snapshot = snap(100, [])
            snapshot['height'] = height
            self.assertEqual(causes(run(snapshots=[snapshot])), ['snapshot_unreadable', 'no_snapshot'])
        for value in [None, [], {}, 7]:
            result = am.monitor(keys=[ME, value], snapshots=[snap(100, [])])
            self.assertFalse(result['ok'])

    def test_unreadable_packages_do_not_partially_add_timeline_states(self):
        x = ts(7, 999)
        bad_packages = [
            {'kind': 'gift', 'id': 'x', 'edges': []},
            package('setoff', 'raise', [(A, ME, 3, 4, x), (ME, B, 3, 4, x)]),
            package('setoff', 'missing', [(A, ME, 3, 1, x)]),
            package('setoff', 'unrelated', [(A, B, 3, 1, x), (B, A, 3, 1, x)]),
            package('transfer', 'raise', [(A, ME, 10, 12, x), (A, C, 0, 3, x)]),
            package('transfer', 'unequal', [(A, ME, 10, 7, x), (A, C, 0, 4, x)]),
            package('transfer', 'issuers', [(A, ME, 10, 7, x), (B, C, 0, 3, x)]),
            {'kind': 'transfer', 'id': 'bad_second', 'edges': [
                {**edge(A, ME), 'before_total': '10', 'total': '7', 'timestamp': x}, None]},
        ]
        for consent in bad_packages:
            result = run(states=[state(A, ME, 10, ts(1))], consents=[consent], snapshots=[snap(100, [(A, ME, 10)])])
            self.assertEqual(causes(result), ['consent_unreadable'])
            self.assertEqual(result['edges'][0]['latest_state']['total'], '10')
        mismatch = package('transfer', 'denoms', [(A, ME, 10, 7, x), (A, C, 0, 3, x)])
        mismatch['edges'][1]['denomination'] = TOKEN
        self.assertEqual(causes(run(consents=[mismatch], snapshots=[snap(100, [])])), ['consent_unreadable'])

    def test_malformed_nested_fields_never_throw(self):
        values = [None, True, False, -1, 0, 1.5, 1 << 100, '', 'bad', [], [None], {}, {'height': []}]
        base_state = state(A, ME, 10, ts(1))
        for field in ['issuer_pubkey', 'recipient_pubkey', 'denomination', 'total', 'timestamp', 'signature', 'anchored']:
            for value in values:
                with self.subTest(record='state', field=field, value=value):
                    result = run(states=[{**base_state, field: value}], snapshots=[snap(100, [])])
                    self.assertIsInstance(result['ok'], bool)
                    if field in ('issuer_pubkey', 'recipient_pubkey', 'total', 'timestamp') and value not in (0,):
                        self.assertFalse(result['ok'])
        for field in ['box_id', 'height']:
            for value in values:
                run(states=[{**base_state, 'anchored': {'box_id': box(100), 'height': 100, field: value}}],
                    snapshots=[snap(100, [])])
        base_consent = package('transfer', 'vt', [(A, ME, 10, 7, ts(2)), (A, C, 0, 3, ts(2))])
        for field in ['kind', 'id', 'edges']:
            for value in values:
                with self.subTest(record='consent', field=field, value=value):
                    run(states=[base_state], consents=[{**base_consent, field: value}], snapshots=[snap(100, [(A, ME, 7)])])
        for field in ['issuer_pubkey', 'recipient_pubkey', 'denomination', 'before_total', 'total', 'timestamp']:
            for value in values:
                with self.subTest(record='consent edge', field=field, value=value):
                    consent = copy.deepcopy(base_consent)
                    consent['edges'][0][field] = value
                    run(states=[base_state], consents=[consent], snapshots=[snap(100, [(A, ME, 7)])])
        for field in ['issuer_pubkey', 'recipient_pubkey', 'denomination', 'total', 'committed_total']:
            for value in values:
                with self.subTest(record='snapshot row', field=field, value=value):
                    snapshot = snap(100, [(A, ME, 10)])
                    snapshot['rows'][1][field] = value
                    run(states=[base_state], snapshots=[snapshot])
        for field in ['check_interval_seconds', 'daily_cap']:
            for value in values:
                run(states=[base_state], snapshots=[snap(100, [])], anchoring={field: value})
        for field in ['signed_today', 'limit', 'resets_at']:
            for value in values:
                run(states=[base_state], snapshots=[snap(100, [])],
                    anchoring={'daily_cap': {'signed_today': 1, 'limit': 1, 'resets_at': '2026-11-15T00:00:00.000Z', field: value}})

    def test_random_json_records_never_throw(self):
        rng = random.Random(388)

        def data(depth=0):
            leaves = [None, True, False, -1, 0, 3, 9_000_000_000_000_000, 1.5, '', 'bad', ME, 'erg']
            if depth > 2 or rng.random() < .6:
                return rng.choice(leaves)
            if rng.random() < .5:
                return [data(depth + 1) for _ in range(rng.randrange(4))]
            names = ['issuer_pubkey', 'recipient_pubkey', 'denomination', 'total', 'timestamp', 'signature',
                     'anchored', 'box_id', 'height', 'digest', 'rows', 'kind', 'id', 'edges', 'before_total']
            return {name: data(depth + 1) for name in rng.sample(names, rng.randrange(5))}

        for _ in range(500):
            args = {'keys': [ME], 'snapshots': [snap(100, [])],
                    'states': [data()], 'consents': [data()], 'anchoring': data(), 'now_ms': data()}
            self.assertFalse(am.monitor(args)['ok'])

    def test_monitor_does_not_mutate_inputs(self):
        states, consents = setoff_records()
        args = {'keys': [ME], 'states': states, 'consents': consents,
                'snapshots': [snap(200, [(ME, B, 6), (C, ME, 0)]), snap(100, [(ME, B, 10), (C, ME, 4)])],
                'anchoring': {'daily_cap': {'limit': 50, 'signed_today': 50, 'resets_at': '2026-11-15T00:00:00.000Z'}}}
        before = copy.deepcopy(args)
        am.monitor(args)
        self.assertEqual(args, before)


@unittest.skipUnless(shutil.which('node'), 'Node is optional: pure Python monitor tests still run')
class ServerParityTests(unittest.TestCase):
    def test_full_verdict_parity_with_server(self):
        cases = []
        # Independent random edge timelines, snapshots, retained anchors, and both roles.
        rng = random.Random(62)
        for i in range(120):
            issuer, recipient = (ME, B) if i % 2 else (A, ME)
            totals = [rng.randrange(0, 20) for _ in range(rng.randrange(1, 6))]
            records = [state(issuer, recipient, total, ts(j + 1)) for j, total in enumerate(totals)]
            if i % 5 == 0:
                records[rng.randrange(len(records))]['anchored'] = {'box_id': box(100), 'height': 100}
            if i % 7 == 0:
                records[-1]['signature'] = None
            snapshots = [snap(100 * (j + 1), [] if rng.random() < .15 else [(issuer, recipient, rng.randrange(0, 20))])
                         for j in range(rng.randrange(1, 5))]
            rng.shuffle(snapshots)
            cases.append({'keys': [ME], 'states': records, 'snapshots': snapshots, 'now_ms': ts(20)})
        states, consents = setoff_records()
        for outgoing in [None, 0, 4, 6, 8, 10, 12]:
            for incoming in [None, 0, 2, 4, 6]:
                rows = ([] if outgoing is None else [(ME, B, outgoing)]) + ([] if incoming is None else [(C, ME, incoming)])
                cases.append({'keys': [ME], 'states': states, 'consents': consents,
                              'snapshots': [snap(100, [(ME, B, 10), (C, ME, 4)]), snap(200, rows)], 'now_ms': ts(100)})
        x = ts(7, 999)
        for participant in [ME, A, C]:
            records = [state(A, ME, 10, ts(1)), state(A, ME, 7, x), state(A, C, 3, x)]
            for low in [None, 6, 7, 8, 10]:
                for high in [None, 0, 2, 3, 5]:
                    rows = ([] if low is None else [(A, ME, low)]) + ([] if high is None else [(A, C, high)])
                    cases.append({'keys': [participant], 'states': records,
                                  'consents': [package('transfer', 'vt', [(A, ME, 10, 7, x), (A, C, 0, 3, x)])],
                                  'snapshots': [snap(100, [(A, ME, 10)]), snap(200, rows)], 'now_ms': ts(100)})
        for timestamp in [0, ts(20), am.MAX_TIMESTAMP_MS, am.MAX_TIMESTAMP_MS - 480_000]:
            for anchoring in [None, {'check_interval_seconds': 60.25}, {'check_interval_seconds': 'bad'},
                              {'daily_cap': {'limit': 1, 'signed_today': 1, 'resets_at': '+275760-09-13T00:00:00.000Z'}}]:
                cases.append({'keys': [ME], 'states': [state(A, ME, 5, timestamp)], 'snapshots': [snap(100, [])],
                              'anchoring': anchoring, 'now_ms': ts(100)})
        module = HERE.parents[1] / 'server' / 'lib' / 'anchor-monitor.mjs'
        script = "import fs from 'node:fs'; import {monitor} from " + json.dumps(module.as_uri()) + ";" \
                 + "const cases = JSON.parse(fs.readFileSync(0, 'utf8')); process.stdout.write(JSON.stringify(cases.map(c => monitor(c))));"
        completed = subprocess.run([shutil.which('node'), '--input-type=module', '-e', script], input=json.dumps(cases),
                                   text=True, capture_output=True, timeout=30, check=True)
        expected = json.loads(completed.stdout)
        self.assertEqual(len(expected), len(cases))
        for i, (case, verdict) in enumerate(zip(cases, expected)):
            with self.subTest(case=i):
                self.assertEqual(am.monitor(case), verdict)


if __name__ == '__main__':
    unittest.main()
