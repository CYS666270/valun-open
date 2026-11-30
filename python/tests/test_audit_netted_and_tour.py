"""Signed netting audit evidence (#136) and the cleared quickstart loop (#159), offline."""
import copy
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
sys.path.insert(0, HERE)
from valun import agent, audit, basis, records  # noqa: E402
import test_audit as ta  # noqa: E402
import test_agent_circulation as tc  # noqa: E402


class NettedAudit(unittest.TestCase):
    def setUp(self):
        self.state = ta.profile_state(records={})
        self.recs = self.state['records']
        self.ab = records.pair_key(ta.ALICE, ta.BOB)
        self.ac = records.pair_key(ta.ALICE, ta.CAROL)
        self.sid = 'vs_' + '12' * 8
        self.tid = 'vt_' + '34' * 8

    def confirm(self, issuer, recipient, total, timestamp, **extra):
        # Journal kinds are normalized away by records.sync_edge, as in Client.sync_edges.
        row = dict(ta.signed(issuer, recipient, total, timestamp), issuer_pubkey=issuer,
                   recipient_pubkey=recipient, **extra)
        records.sync_edge(self.recs, row)

    def pending(self, issuer, recipient, total, timestamp, kind='setoff', ref=None, signer=None, anchored=False):
        pair = records.pair_key(issuer, recipient)
        signer = signer or ta.ALICE
        entry = records.add_pending(self.recs, pair, total, timestamp, kind,
                                    ref or (self.tid if kind == 'transfer' else self.sid),
                                    'out' if signer == issuer else 'in')
        msg = basis.note_message(bytes.fromhex(issuer), bytes.fromhex(recipient), total, timestamp,
                                 bytes.fromhex(ta.NFT), 'erg')
        entry['signature'] = basis.sign(msg, ta.SECRETS[signer], bytes.fromhex(signer)).hex()
        if anchored:
            entry['anchored'] = {'box_id': ta.BOX_ID, 'height': ta.HEIGHT - 1}
        return entry

    def run_audit(self, *edges):
        world = ta.World()
        world.anchored = [ta.note(i, r, total) for i, r, total in edges]
        world.published = copy.deepcopy(world.anchored)
        world.boxes = [world.box()]
        before = copy.deepcopy(self.state)
        result = world.audit(profile_state=self.state, mine=True)
        self.assertEqual(self.state, before, 'audit never mutates local evidence')
        self.assertEqual(result['verdict'], 'MATCH', result)
        return result, {e['edge']: e for e in result['mine']['edges']}

    def test_latest_journal_setoff_and_transfer_states_are_signed(self):
        for kind, before, after in (('setoff', 10, 0), ('transfer_out', 10, 6), ('transfer_in', 2, 6)):
            for issuer, recipient in ((ta.ALICE, ta.BOB), (ta.BOB, ta.ALICE)):
                with self.subTest(kind=kind, issuer=issuer):
                    self.recs.clear()
                    self.confirm(issuer, recipient, before, 1000)
                    self.confirm(issuer, recipient, after, 2998 if kind == 'setoff' else 2999, kind=kind)
                    result, edges = self.run_audit((issuer, recipient, after))
                    edge = edges[records.pair_key(issuer, recipient)]
                    self.assertEqual((edge['status'], edge['signature_verified'], audit.exit_code(result)),
                                     ('signed', True, audit.EXIT_MATCH))

    def test_old_higher_signature_is_stale_after_confirmed_netting(self):
        for issuer, recipient in ((ta.ALICE, ta.BOB), (ta.BOB, ta.ALICE)):
            with self.subTest(issuer=issuer):
                self.recs.clear()
                self.confirm(issuer, recipient, 10, 1000)
                self.confirm(issuer, recipient, 6, 2999, kind='transfer_out')
                result, edges = self.run_audit((issuer, recipient, 10))
                edge = edges[records.pair_key(issuer, recipient)]
                self.assertEqual((edge['status'], edge['reason'], audit.exit_code(result)),
                                 ('differs', 'stale_before_netting', audit.EXIT_NOT_PROVEN))
                self.assertEqual(edge['latest_applied_state'], {'total': 6, 'timestamp': 2999})

    def test_legitimate_new_note_may_restore_an_old_total(self):
        self.confirm(ta.ALICE, ta.BOB, 10, 1000)
        self.confirm(ta.ALICE, ta.BOB, 6, 2999)
        self.confirm(ta.ALICE, ta.BOB, 10, 3997)
        result, edges = self.run_audit((ta.ALICE, ta.BOB, 10))
        self.assertEqual((edges[self.ab]['status'], audit.exit_code(result)), ('signed', 0))
        self.assertNotIn('reason', edges[self.ab])

    def test_newer_retained_history_supersedes_an_old_confirmed_field(self):
        self.confirm(ta.ALICE, ta.BOB, 10, 1000)
        low = ta.signed(ta.ALICE, ta.BOB, 6, 2998)
        self.recs[self.ab]['history'] = [low]
        result, edges = self.run_audit((ta.ALICE, ta.BOB, 6))
        self.assertEqual((edges[self.ab]['status'], audit.exit_code(result)), ('signed', 0))
        result, edges = self.run_audit((ta.ALICE, ta.BOB, 10))
        self.assertEqual((edges[self.ab]['status'], edges[self.ab]['reason'], audit.exit_code(result)),
                         ('differs', 'stale_before_netting', 3))
        self.assertEqual(edges[self.ab]['recorded']['total'], 6)
        self.assertIn('your records: 6 nanoERG', '\n'.join(ta.cli._audit_lines(result, True)))
        low['signature'] = '00' * 64
        result, edges = self.run_audit((ta.ALICE, ta.BOB, 10))
        self.assertEqual((edges[self.ab]['status'], audit.exit_code(result)), ('signed', 0))

    def test_anchored_pending_netting_revokes_an_old_matching_signature(self):
        self.confirm(ta.ALICE, ta.BOB, 10, 1000)
        low = self.pending(ta.ALICE, ta.BOB, 6, 2998, anchored=True)
        result, edges = self.run_audit((ta.ALICE, ta.BOB, 10))
        self.assertEqual((edges[self.ab]['status'], edges[self.ab]['reason'], audit.exit_code(result)),
                         ('differs', 'stale_before_netting', 3))
        self.assertEqual(edges[self.ab]['recorded']['total'], 6)
        self.assertIn('your records: 6 nanoERG', '\n'.join(ta.cli._audit_lines(result, True)))
        for change in ({'signature': '00' * 64}, {'anchored': {'box_id': 'bad', 'height': 1}}, {'anchored': None}):
            original = copy.deepcopy(low)
            low.update(change)
            result, edges = self.run_audit((ta.ALICE, ta.BOB, 10))
            self.assertEqual((edges[self.ab]['status'], audit.exit_code(result)), ('signed', 0), change)
            low.clear()
            low.update(original)

    def test_unapplied_pending_netting_does_not_revoke_old_note(self):
        self.confirm(ta.ALICE, ta.BOB, 10, 1000)
        self.pending(ta.ALICE, ta.BOB, 6, 2998)
        result, edges = self.run_audit((ta.ALICE, ta.BOB, 10))
        self.assertEqual((edges[self.ab]['status'], audit.exit_code(result)), ('signed', 0))

    def test_retained_anchored_pending_state_proves_the_current_total(self):
        self.confirm(ta.ALICE, ta.BOB, 10, 1000)
        self.pending(ta.ALICE, ta.BOB, 6, 2999, kind='transfer', anchored=True)
        result, edges = self.run_audit((ta.ALICE, ta.BOB, 6))
        self.assertEqual((edges[self.ab]['status'], audit.exit_code(result)), ('signed', 0))

    def test_creditor_transfer_consent_alone_is_not_an_issuer_signature(self):
        self.confirm(ta.BOB, ta.ALICE, 10, 1000)
        self.pending(ta.BOB, ta.ALICE, 6, 2999, kind='transfer')
        result, edges = self.run_audit((ta.BOB, ta.ALICE, 6))
        edge = edges[records.pair_key(ta.BOB, ta.ALICE)]
        self.assertEqual((edge['status'], audit.exit_code(result)), ('differs', 3))

    def test_pending_issuer_transfer_proves_both_changed_edges(self):
        self.confirm(ta.ALICE, ta.BOB, 10, 1000)
        self.confirm(ta.ALICE, ta.CAROL, 2, 1000)
        self.pending(ta.ALICE, ta.BOB, 6, 2999, kind='transfer')
        self.pending(ta.ALICE, ta.CAROL, 6, 2999, kind='transfer')
        result, edges = self.run_audit((ta.ALICE, ta.BOB, 6), (ta.ALICE, ta.CAROL, 6))
        self.assertEqual(audit.exit_code(result), 0)
        for edge in edges.values():
            self.assertEqual((edge['status'], edge['signature_verified'], edge['novation_by']),
                             ('signed', True, self.tid))
        result, edges = self.run_audit((ta.ALICE, ta.BOB, 6), (ta.ALICE, ta.CAROL, 2))
        self.assertEqual((edges[self.ab]['status'], edges[self.ac]['status'], audit.exit_code(result)),
                         ('differs', 'signed', 3), 'partial transfer does not prove the lowered edge')

    def test_invalid_transfer_signatures_never_prove_a_state(self):
        self.confirm(ta.ALICE, ta.BOB, 10, 1000)
        self.confirm(ta.ALICE, ta.CAROL, 2, 1000)
        p = self.pending(ta.ALICE, ta.BOB, 6, 2999, kind='transfer')
        self.pending(ta.ALICE, ta.CAROL, 6, 2999, kind='transfer')
        for signer, nft, denom in ((ta.BOB, ta.NFT, 'erg'), (ta.ALICE, ta.OTHER_TRACKER, 'erg'),
                                    (ta.ALICE, ta.NFT, ta.TOKEN)):
            with self.subTest(signer=signer, nft=nft, denomination=denom):
                msg = basis.note_message(bytes.fromhex(ta.ALICE), bytes.fromhex(ta.BOB), 6, 2999,
                                         bytes.fromhex(nft), denom)
                p['signature'] = basis.sign(msg, ta.SECRETS[signer], bytes.fromhex(signer)).hex()
                result, edges = self.run_audit((ta.ALICE, ta.BOB, 6), (ta.ALICE, ta.CAROL, 6))
                self.assertEqual((edges[self.ab]['status'], audit.exit_code(result)), ('differs', 3))

    def test_newest_applied_pending_state_wins_regardless_of_list_order(self):
        self.confirm(ta.ALICE, ta.BOB, 12, 1000)
        self.confirm(ta.CAROL, ta.ALICE, 12, 1000)
        self.pending(ta.ALICE, ta.BOB, 10, 1998)
        self.pending(ta.CAROL, ta.ALICE, 10, 1998)
        self.pending(ta.ALICE, ta.BOB, 6, 2998, ref='vs_' + '56' * 8, anchored=True)
        for reverse in (False, True):
            if reverse:
                self.recs[self.ab]['pending'].reverse()
            result, edges = self.run_audit((ta.ALICE, ta.BOB, 10), (ta.CAROL, ta.ALICE, 10))
            self.assertEqual((edges[self.ab]['status'], edges[self.ab]['reason'], audit.exit_code(result)),
                             ('differs', 'stale_before_netting', 3))
            self.assertNotIn('netted_by', edges[self.ab])

    def test_setoff_later_sibling_state_must_have_a_valid_issuer_signature(self):
        self.confirm(ta.ALICE, ta.BOB, 10, 1000)
        self.confirm(ta.CAROL, ta.ALICE, 10, 1000)
        self.pending(ta.ALICE, ta.BOB, 0, 1998)
        self.pending(ta.CAROL, ta.ALICE, 0, 1998)
        sibling = records.pair_key(ta.CAROL, ta.ALICE)
        # Keep the R4 member record when sync drops the pending entry.
        self.state['signed'] = {sibling: {'1998': {'op': 'setoff:' + self.sid, 'slots': {sibling + ':new': 0}}}}
        self.confirm(ta.CAROL, ta.ALICE, 5, 2997)
        result, edges = self.run_audit((ta.ALICE, ta.BOB, 0), (ta.CAROL, ta.ALICE, 5))
        self.assertEqual((edges[self.ab]['status'], audit.exit_code(result)), ('netted', 0))
        rec = self.recs[sibling]
        current = rec['confirmed']
        rec['confirmed'], rec['history'] = rec['history'][0], [current]
        result, edges = self.run_audit((ta.ALICE, ta.BOB, 0), (ta.CAROL, ta.ALICE, 5))
        self.assertEqual((edges[self.ab]['status'], audit.exit_code(result)), ('netted', 0),
                         'a restored sibling uses its newest verified confirmed history too')
        rec['confirmed'], rec['history'] = current, []
        self.recs[sibling]['confirmed']['signature'] = '00' * 64
        result, edges = self.run_audit((ta.ALICE, ta.BOB, 0), (ta.CAROL, ta.ALICE, 5))
        self.assertEqual((edges[self.ab]['status'], audit.exit_code(result)), ('differs', 3))


class QuickstartTour(tc.Base):
    def test_quickstart_cleared_loop_stays_done_in_full_and_brief_status(self):
        self.world.welcome = False
        t = tc.now_ms() - 20_000
        for issuer, recipient in ((tc.X_ID, tc.S_ID), (tc.S_ID, tc.X_ID)):
            self.world.set_edge(issuer, recipient, 3, t)
            self.world.set_edge(issuer, recipient, 0, t + 1000, 'setoff', 'vs_' + '12' * 8)
        for brief in (False, True, False):
            plan = self.agent.call('valun_status', {'brief': brief})['sandbox_next_steps']
            self.assertEqual((plan['tour_step'], plan['next_calls']), ('done', []))
            self.assertNotIn('retry_after_seconds', plan)
            if not brief:
                self.assertIn('quickstart loop is complete', plan['goal'])
                self.assertNotIn('Earn:', plan['goal'])
            self.assertIn('quickstart loop is complete', plan['then'])
        self.assertEqual(self.store.state[agent.TOUR_DONE_KEY], tc.S_ID)

    def test_empty_newcomer_and_five_step_tour_are_unchanged(self):
        for state, expected in (((0, 0, 0, 0, 0), 1), ((3, 0, 0, 0, 0), 2),
                                ((1, 0, 0, 1, 0), 3), ((0, 0, 1, 1, 1), 4),
                                ((0, 2, 0, 1, 1), 5), ((0, 0, 0, 1, 3), 'done'),
                                ((0, 0, 0, 0, 3), 'done'), ((0, 1, 0, 0, 3), 1)):
            with self.subTest(state=state):
                self.assertEqual(agent.tour_step_from(*state, 2), expected)


if __name__ == '__main__':
    unittest.main()
