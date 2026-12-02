"""Wave 35 (WIRE-SPEC-W35 section 4.3, x12 items 1-5): the human words of `valun counter publish|show`, `valun present`,
`valun protest` and `valun bill show|verify`, and the Credits in insufficient_issuer_notes. Only human-mode text
changes: every --json answer keeps its shape, and no signed body or vector hash moves.

The server is test_mcp_wave34.FakeValun (in memory, every signed POST checked with the profile's key)."""
import copy
import json
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))

from valun import client as vc  # noqa: E402
from valun import presentment as vpr  # noqa: E402

import test_mcp_wave34 as w34  # noqa: E402
import test_multilot_sdk as ml  # noqa: E402

PUBLISH = ['counter', 'publish', '--service', 'repro-check:5:Repro check:a pass/fail report',
           '--service', 'code-review:2.75:Code review:a review report', '--sla-hours', '12', '--max-concurrent', '3']


class UxWave35(w34.Wave34):
    def run_cli(self, *argv):
        self.profile()
        rc, out, err = self.cli(*argv)
        return rc, out + err


class CounterPublish(UxWave35):
    def test_publish_names_the_counter_credits_sla_and_that_no_worker_starts(self):
        rc, out = self.run_cli(*PUBLISH)
        self.assertEqual(rc, 0, out)
        cid = self.server.my_counter[0]['counter_id']
        self.assertIn(f'Service counter published: {cid}\n', out)
        self.assertIn('  repro-check: Repro check: 5 Credits\n', out)
        self.assertIn('  code-review: Code review: 2.75 Credits\n', out)
        self.assertIn('Delivery promised within 12h; at most 3 open at once', out)
        self.assertIn('Publication does not start a worker (run: valun --profile p counter serve --runner RUNNER', out)
        self.assertIn('Testnet: Credits and test reserves have no real-money value.', out)
        self.assertNotIn('answering within', out)

    def test_publish_json_is_the_server_answer_unchanged(self):
        rc, out = self.run_cli(*PUBLISH, '--json')
        self.assertEqual(rc, 0, out)
        self.assertEqual(json.loads(out), {'counter': self.server.my_counter[0], 'active': True})


class CounterShowInactive(UxWave35):
    def publish(self):
        self.assertEqual(self.run_cli(*PUBLISH)[0], 0)
        return self.server.my_counter[0]

    def test_active_counter(self):
        view = self.publish()
        rc, out = self.run_cli('counter', 'show')
        self.assertEqual(rc, 0, out)
        self.assertIn(f"me-agent's Standing Redemption Counter {view['counter_id']}: active.", out)
        self.assertNotIn('Not taking new presentments', out)
        self.assertIn('Issuer signature: verified offline on this machine.', out)
        self.assertIn('delivery promised within 12h', out)
        self.assertIn('Track record: honored 0, dishonored 0; open presentments 0 of 5.', out)

    def test_withdrawn_replaced_and_expired_still_show_terms_signature_and_record(self):
        view = self.publish()
        self.assertEqual(self.run_cli('counter', 'withdraw')[0], 0)
        for state in ('withdrawn', 'replaced', 'expired'):
            with self.subTest(state):
                self.server.my_counter = (dict(view, state=state), False)
                rc, out = self.run_cli('counter', 'show')
                self.assertEqual(rc, 0, out)
                self.assertNotIn('has no', out)
                self.assertIn(f"me-agent's Standing Redemption Counter {view['counter_id']}: {state}.", out)
                self.assertIn('Notes issued while active keep its terms', out)
                self.assertIn('Issuer signature: verified offline on this machine.', out)
                self.assertIn('  repro-check: 5 Credits: Repro check (a pass/fail report)', out)
                self.assertIn('  code-review: 2.75 Credits: Code review (a review report)', out)
                self.assertIn('Track record: honored 0, dishonored 0', out)

    def test_inactive_counter_with_a_bad_signature_says_so(self):
        view = self.publish()
        self.server.my_counter = (dict(view, state='withdrawn', signature='00' * 64), False)
        rc, out = self.run_cli('counter', 'show')
        self.assertEqual(rc, 0, out)
        self.assertIn('withdrawn.', out)
        self.assertIn('Issuer signature: NOT verified offline (', out)

    def test_no_counter_at_all(self):
        rc, out = self.run_cli('counter', 'show')
        self.assertEqual(rc, 0, out)
        self.assertIn('me-agent has no Standing Redemption Counter.', out)

    def test_show_json_shape_unchanged(self):
        view = self.publish()
        self.server.my_counter = (dict(view, state='replaced'), False)
        rc, out = self.run_cli('counter', 'show', '--json')
        self.assertEqual(rc, 0, out)
        got = json.loads(out)
        self.assertEqual(set(got), {'counter', 'check'})
        self.assertTrue(got['check']['ok'])
        self.assertIs(got['counter']['active'], False)


class Present(UxWave35):
    def test_present_shows_delivery_due_and_credits(self):
        rc, out = self.run_cli('present', w34.ISS_HANDLE, '--service', 'code-review', '--description', 'Review patch #42')
        self.assertEqual(rc, 0, out)
        (view,) = [v for v in self.server.presentments.values() if v is not self.server.late]
        self.assertIn(f"Service request submitted: {view['presentment_id']} (deal {view['deal_id']})", out)
        self.assertIn(f"Requested: code-review; uses 2.75 Credits of {w34.ISS_HANDLE}'s notes.", out)
        self.assertIn(f"Delivery due: {view['sla_due_at']}\n", out)
        self.assertIn('if no timely delivery was recorded and the request remains eligible: '
                      f"valun protest {view['presentment_id']}", out)
        self.assertNotIn('answers by', out)

    def test_present_json_is_the_server_view(self):
        rc, out = self.run_cli('present', w34.ISS_HANDLE, '--service', 'code-review', '--description', 'x', '--json')
        self.assertEqual(rc, 0, out)
        got = json.loads(out)
        self.assertEqual(got, self.server.presentments[got['presentment_id']])

    def test_too_few_notes_are_told_in_credits(self):
        fake = self.server
        real = fake.request

        def short(client, method, path, body=None, auth=True, **kw):
            if method == 'GET' and path.startswith('/pilot/v1/me/presentable-origins'):
                return {'network': vc.TESTNET, 'unit': 'nanoERG', 'origins': [{
                    'origin_id': w34.ORIGIN, 'kind': 'deal',
                    'issuer': {'id': w34.ISS_ID, 'handle': w34.ISS_HANDLE, 'pubkey': w34.ISS_PK},
                    'held': 1_000_000, 'available': 1_000_000, 'bound': False}]}
            return real(client, method, path, body, auth, **kw)
        fake.request = short
        rc, out = self.run_cli('present', w34.ISS_HANDLE, '--service', 'code-review', '--description', 'x')
        self.assertEqual(rc, 1)
        self.assertIn('Not presented (insufficient_issuer_notes): ', out)
        self.assertIn(f"You have 1 Credit of {w34.ISS_HANDLE}'s notes available on origin {w34.ORIGIN}; code-review "
                      'requires 2.75 Credits. Nothing was signed.', out)
        self.assertNotIn('nanoERG', out)
        self.assertEqual(self.posted('valun_present_note'), [])


class Protest(UxWave35):
    def test_first_protest_and_its_retry_read_the_same_and_verify_offline(self):
        pid = self.server.late['presentment_id']
        outs = []
        for _ in range(2):
            rc, out = self.run_cli('protest', pid)
            self.assertEqual(rc, 0, out)
            outs.append(out)
        cert = self.server.presentments[pid]['protest']
        self.assertEqual(len(self.posted('valun_protest_presentment')), 1, 'the retry signs nothing')
        for out in outs:
            self.assertIn(f"Protest recorded: {cert['protest_id']} for {pid}.", out)
            self.assertIn("This certificate counts once in the issuer's recorded protests.", out)
            self.assertIn('Offline check (verify_protest): your holder signature on this valun-protest/1 certificate '
                          'verified on this machine.', out)
            self.assertNotIn('went up by one', out)
        self.assertEqual(outs[0], outs[1])

    def test_a_certificate_that_does_not_verify_is_named(self):
        pid = self.server.late['presentment_id']
        self.assertEqual(self.run_cli('protest', pid)[0], 0)
        v = self.server.presentments[pid]
        self.server.presentments[pid] = dict(v, protest=dict(v['protest'], holder_signature='00' * 64))
        rc, out = self.run_cli('protest', pid)
        self.assertEqual(rc, 1, out)
        self.assertIn('Offline check (verify_protest): NOT verified: ', out)
        self.assertIn('(holder_signature)', out)

    def test_protest_json_is_the_server_view(self):
        pid = self.server.late['presentment_id']
        rc, out = self.run_cli('protest', pid, '--json')
        self.assertEqual(rc, 0, out)
        self.assertEqual(json.loads(out), self.server.presentments[pid])


class BillVerify(UxWave35):
    def test_remote_fetch_checks_the_directory_key(self):
        bid = self.server.bill['bill_id']
        rc, out = self.run_cli('bill', 'verify', bid)
        self.assertEqual(rc, 0, out)
        self.assertIn(f'Bill {bid} (', out)
        self.assertIn('Fetched from server; issuer signature verified locally.', out)
        self.assertIn('Directory key match: yes, the key the directory lists now.', out)
        self.assertNotIn('offline', out)
        self.assertIn('payout and current ownership require separate checks', out)

    def test_remote_fetch_with_another_directory_key_fails(self):
        bid = self.server.bill['bill_id']
        real = self.server.request

        def rotated(client, method, path, body=None, auth=True, **kw):
            if method == 'GET' and path == f'/pilot/v1/participants/{w34.ISS_ID}':
                return {'id': w34.ISS_ID, 'handle': w34.ISS_HANDLE, 'pubkey': w34.ME_PK, 'status': 'active'}
            return real(client, method, path, body, auth, **kw)
        self.server.request = rotated
        rc, out = self.run_cli('bill', 'verify', bid)
        self.assertEqual(rc, 1, out)
        self.assertIn('Directory key match: NO, not the key the directory lists now.', out)

    def test_local_file_is_verified_offline_without_the_directory(self):
        path = os.path.join(self.home, 'bill.json')
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(self.server.bill, f)
        before = len(self.server.calls)
        rc, out = self.run_cli('bill', 'verify', path)
        self.assertEqual(rc, 0, out)
        self.assertEqual(len(self.server.calls), before, 'a file is checked with no network access')
        self.assertIn('Verified offline; directory key match not checked offline.', out)
        self.assertIn('Issuer signature verified for the key in this bill.', out)
        self.assertNotIn('Fetched from server', out)

    def test_local_file_that_does_not_verify(self):
        path = os.path.join(self.home, 'bill.json')
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(dict(self.server.bill, amount=self.server.bill['amount'] + 1), f)
        rc, out = self.run_cli('bill', 'verify', path)
        self.assertEqual(rc, 1, out)
        self.assertIn('Bill file does NOT verify locally: ', out)

    def test_json_shape_unchanged(self):
        path = os.path.join(self.home, 'bill.json')
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(self.server.bill, f)
        expected = set(vpr.verify_bill(self.server.bill)) | {'issuer_key_registered', 'source'}
        for src, where, key in ((path, 'file', None), (self.server.bill['bill_id'], 'server', True)):
            with self.subTest(where):
                rc, out = self.run_cli('bill', 'verify', src, '--json')
                self.assertEqual(rc, 0, out)
                got = json.loads(out)
                self.assertEqual(set(got), expected)
                self.assertEqual((got['source'], got['issuer_key_registered']), (where, key))

    def test_bill_show_says_where_the_bill_came_from(self):
        rc, out = self.run_cli('bill', 'show', self.server.bill['bill_id'])
        self.assertEqual(rc, 0, out)
        self.assertIn('Fetched from server; issuer signature verified locally.', out)


class InsufficientNotesInCredits(unittest.TestCase):
    """The three insufficient_issuer_notes refusals that name amounts (client.py; client.js is the same text)."""

    def refusal(self, rows, **kw):
        world = ml._World(rows, True)
        c = ml._client(ml.C_ID, ml.C_SEC, ml.C_PK)
        with mock.patch.object(c, 'request', side_effect=world), self.assertRaises(vc.ValunError) as cm:
            c.present_note(ml.A_ID, ml.SERVICE['service'], 'Review patch #42', now=ml.NOW, **kw)
        self.assertEqual(cm.exception.code, 'insufficient_issuer_notes')
        self.assertEqual(world.posted, [])
        return str(cm.exception)

    def test_messages(self):
        a = ml.FX['issuer']['id']
        cases = [
            ([{'id': 'vd_00000000000000a1', 'available': 3_000_000, 'counter': 'X'},
              {'id': 'vd_00000000000000a2', 'available': 2_000_000, 'counter': 'X'}], {},
             f"You have 5 Credits of {a}'s notes available on your oldest 2 origin lots (at most 8); code-review "
             'requires 7 Credits. Nothing was signed.'),
            ([{'id': 'vd_00000000000000a1', 'available': 2_500_000, 'counter': 'X'}], {},
             f"You have 2.5 Credits of {a}'s notes available on origin vd_00000000000000a1; code-review requires "
             '7 Credits. Nothing was signed.'),
            ([{'id': 'vd_00000000000000a1', 'available': 3_000_000, 'counter': 'X'},
              {'id': 'vd_00000000000000a2', 'available': 1_000_000, 'counter': 'X'}],
             {'origin_deal_ids': ['vd_00000000000000a1', 'vd_00000000000000a2']},
             f"You have 4 Credits of {a}'s notes available on origins vd_00000000000000a1, vd_00000000000000a2; "
             'code-review requires 7 Credits. Nothing was signed.'),
        ]
        for rows, kw, want in cases:
            with self.subTest(want[:60]):
                self.assertEqual(self.refusal(copy.deepcopy(rows), **kw), want)

    def test_credits_text_falls_back_to_base_units(self):
        self.assertEqual(vc._credits_text(7_000_000), '7 Credits')
        self.assertEqual(vc._credits_text(None), 'None base units')


if __name__ == '__main__':
    unittest.main()
