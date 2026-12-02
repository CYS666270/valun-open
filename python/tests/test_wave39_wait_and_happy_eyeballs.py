"""Wave 39: dual-stack Happy Eyeballs, `accept_payout(wait=True)`, `accept_presentment`, `present_note(wait=True)`,
`valun accept-presentment`, `valun present --wait -o`, and `valun bill withdraw`."""
import contextlib
import errno
import importlib.util
import io
import os
import socket
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
sys.path.insert(0, HERE)

from valun import basis as vb  # noqa: E402
from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import presentment as vpr  # noqa: E402
from test_accept_payout import Clocked, Server as PayoutServer, client as make_payout_client  # noqa: E402
from test_offer_terms import DEAL  # noqa: E402


def _load_runner():
    spec = importlib.util.spec_from_file_location('gh_action_runner', os.path.join(ROOT, 'scripts', 'gh_action_runner.py'))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


class HappyEyeballsTests(unittest.TestCase):
    def test_socket_guard_blocks_happy_eyeballs_immediately(self):
        runner = _load_runner()
        restore = runner.install_socket_guard()
        try:
            with self.assertRaises(runner.NetworkBlocked):
                vc.happy_eyeballs_connect(('valun.tech', 443), timeout=1.0)
        finally:
            restore()

    def test_single_family_delegates_to_create_connection(self):
        sentinel = object()
        with mock.patch.object(socket, 'getaddrinfo', return_value=[
            (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('127.0.0.1', 443)),
        ]), mock.patch.object(socket, 'create_connection', return_value=sentinel) as cc:
            # Note: replacing socket.create_connection also hits the custom-hook fast path.
            out = vc.happy_eyeballs_connect(('example.test', 443), timeout=5.0)
            self.assertIs(out, sentinel)
            cc.assert_called_once_with(('example.test', 443), 5.0, None)

    def test_dual_stack_races_past_stalled_ipv6_to_live_ipv4_and_closes_loser(self):
        srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
        srv.bind(('127.0.0.1', 0))
        srv.listen(2)
        port = srv.getsockname()[1]
        accepted = []

        def accept_one():
            try:
                conn, _ = srv.accept()
                accepted.append(conn)
            except OSError:
                pass

        t = threading.Thread(target=accept_one, daemon=True)
        t.start()

        real_socket = socket.socket
        real_select = vc.select.select
        closed_fakes = []

        class StalledV6Socket:
            def __init__(self):
                self._r, self._w = real_socket(socket.AF_INET, socket.SOCK_STREAM), None
                self.closed = False

            def fileno(self):
                return self._r.fileno()

            def setblocking(self, _flag):
                pass

            def settimeout(self, _t):
                pass

            def bind(self, _sa):
                pass

            def connect_ex(self, _sa):
                return errno.EINPROGRESS

            def getsockopt(self, _lvl, _opt):
                return 0

            def close(self):
                self.closed = True
                closed_fakes.append(self)
                self._r.close()

        def fake_select(rfds, wfds, xfds, timeout=None):
            real_w = [s for s in wfds if not isinstance(s, StalledV6Socket)]
            real_x = [s for s in xfds if not isinstance(s, StalledV6Socket)]
            if not real_w and not real_x:
                vc._systime.sleep(min(timeout or 0.01, 0.05))
                return [], [], []
            return real_select(rfds, real_w, real_x, timeout)

        def fake_socket(af=-1, socktype=-1, proto=-1, fileno=None):
            if af == socket.AF_INET6 and fileno is None:
                return StalledV6Socket()
            return real_socket(af, socktype, proto) if fileno is None else real_socket(af, socktype, proto, fileno)

        fake_infos = [
            (socket.AF_INET6, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('2001:db8::1', port, 0, 0)),
            (socket.AF_INET, socket.SOCK_STREAM, socket.IPPROTO_TCP, '', ('127.0.0.1', port)),
        ]
        try:
            with mock.patch.object(socket, 'getaddrinfo', return_value=fake_infos), \
                    mock.patch.object(socket, 'socket', side_effect=fake_socket), \
                    mock.patch.object(vc.select, 'select', side_effect=fake_select):
                winner = vc.happy_eyeballs_connect(('dual.example.test', port), timeout=3.0, delay=0.03)
                try:
                    self.assertEqual(winner.getpeername()[0], '127.0.0.1')
                    self.assertEqual(winner.gettimeout(), 3.0)
                    self.assertEqual(len(closed_fakes), 1)
                    self.assertTrue(closed_fakes[0].closed)
                finally:
                    winner.close()
        finally:
            srv.close()
            t.join(timeout=1.0)
            for c in accepted:
                c.close()


class AcceptPayoutWaitTests(Clocked):
    def test_accept_payout_wait_polls_to_paid_by_transfer(self):
        srv = PayoutServer()
        c = make_payout_client(srv)
        steps = []

        def fake_sleep(dt):
            steps.append(dt)
            if len(steps) == 1:
                srv.deal['status'] = 'paying_by_transfer'
            elif len(steps) == 2:
                srv.deal['status'] = 'paid_by_transfer'

        out = c.accept_payout(DEAL, wait=True, timeout_s=30, poll_s=2, _sleep=fake_sleep)
        self.assertEqual(out['status'], 'paid_by_transfer')
        self.assertTrue(out['waited'])
        self.assertFalse(out['timed_out'])
        self.assertEqual(len(steps), 2)

    def test_accept_payout_wait_timeout_reports_timed_out(self):
        srv = PayoutServer()
        c = make_payout_client(srv)
        sleeps = []
        out = c.accept_payout(DEAL, wait=True, timeout_s=5, poll_s=2, _sleep=sleeps.append)
        self.assertEqual(out['status'], 'delivered')
        self.assertTrue(out['waited'])
        self.assertTrue(out['timed_out'])
        self.assertAlmostEqual(sum(sleeps), 5.0)

    def test_accept_payout_wait_stops_immediately_on_awaiting_owner(self):
        srv = PayoutServer(hold=True)
        c = make_payout_client(srv)
        sleeps = []
        out = c.accept_payout(DEAL, wait=True, timeout_s=30, poll_s=2, _sleep=sleeps.append)
        self.assertEqual(out['status'], 'awaiting_owner')
        self.assertTrue(out['waited'])
        self.assertFalse(out['timed_out'])
        self.assertEqual(sleeps, [])


def _make_joined_profile(tmpdir, name, pid, handle):
    sec = vb.generate_secret()
    pk = vb.public_key(sec).hex()
    path = os.path.join(tmpdir, f'{name}.json')
    st = vc.FileStore(path)
    st.state.update({
        'server': 'https://valun.example',
        'network': vc.TESTNET,
        'participant_id': pid,
        'handle': handle,
        'pubkey': pk,
        'consent_policy': {'setoff': True, 'as_issuer': True, 'as_new_creditor': True, 'max_PC': 50_000_000},
    })
    st.save_credentials(sec.hex(), f'tok_{name}')
    return path, sec, pk


class PresentmentWaitAndCliTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.holder_path, self.h_sec, self.h_pk = _make_joined_profile(self.tmp.name, 'holder', 'vp_111111111111', 'alice-dev')
        self.issuer_path, self.i_sec, self.i_pk = _make_joined_profile(self.tmp.name, 'issuer', 'vp_222222222222', 'bob-maint')
        self.now = datetime(2026, 12, 2, 18, 0, tzinfo=timezone.utc)
        self.cbody = vpr.build_counter(
            'vp_222222222222', self.i_pk,
            [{'service': 'patch-audit', 'title': 'Patch audit', 'deliverable': 'Signed audit markdown', 'price': 3_000_000}],
            response_sla_hours=24, max_concurrent_presentments=4, ttl_days=30, network=vc.TESTNET, now=self.now,
            counter_id='vctr_aaaaaaaaaaaaaaaa',
        )
        self.csig = vb.sign(vpr.counter_publish_statement(vpr.body_hash(self.cbody)).encode('utf-8'),
                            self.i_sec, bytes.fromhex(self.i_pk)).hex()
        self.origin_id = 'vd_0000000000000001'
        self.deal_id = 'vd_0000000000000002'
        self.pid = 'vpr_0000000000000003'
        terms = {
            'protocol': vc.PROTOCOL,
            'deal_id': self.deal_id,
            'network': vc.TESTNET,
            'tracker_nft_id': 'a' * 64,
            'denomination': 'erg',
            'payer': {'id': 'vp_111111111111', 'pubkey': self.h_pk},
            'payee': {'id': 'vp_222222222222', 'pubkey': self.i_pk},
            'service': {'title': 'Patch audit', 'description': 'Audit main.py', 'deliverable_spec': 'Signed audit markdown'},
            'price': {'amount': 3_000_000, 'unit': 'nanoERG'},
            'offer_expires_at': '2026-12-03T18:30:00Z',
            'deliver_by': '2026-12-03T18:30:00Z',
            'settlement_mode': 'bilateral_discharge',
            'supersedes_deal_id': self.origin_id,
            'prior_terms_hash': None,
        }
        th = vc.terms_hash(terms)
        pbody = vpr.build_presentment(self.cbody, 'vp_111111111111', self.h_pk, 'patch-audit', self.deal_id, th,
                                      presentment_id=self.pid, now=self.now)
        psig = vb.sign(vpr.presentment_open_statement(vpr.body_hash(pbody)).encode('utf-8'),
                       self.h_sec, bytes.fromhex(self.h_pk)).hex()
        content = '### Audit Verdict\nNo critical issues found.'
        dh = vc.sha256_hex(content)
        self.content = content
        self.pview = dict(pbody, signature=psig, state='delivered_on_time', sla_due_at='2026-12-03T18:00:00Z')
        self.dview = {
            'id': self.deal_id,
            'status': 'delivered',
            'current': {'version': 1, 'by': 'vp_111111111111', 'state': 'accepted', 'terms': terms, 'terms_hash': th,
                        'signature': vb.sign(vc.statement('propose', th).encode('utf-8'), self.h_sec, bytes.fromhex(self.h_pk)).hex()},
            'agreement': {
                'version': 1,
                'terms_hash': th,
                'proposer_signature': vb.sign(vc.statement('propose', th).encode('utf-8'), self.h_sec, bytes.fromhex(self.h_pk)).hex(),
                'acceptor_signature': vb.sign(vc.statement('accept', th).encode('utf-8'), self.i_sec, bytes.fromhex(self.i_pk)).hex(),
            },
            'delivery': {
                'by': 'vp_222222222222',
                'sha256': dh,
                'content': content,
                'title': 'Audit report',
                'signature': vb.sign(vc.statement('deliver', th, dh).encode('utf-8'), self.i_sec, bytes.fromhex(self.i_pk)).hex(),
            },
        }

    def tearDown(self):
        self.tmp.cleanup()

    def test_accept_presentment_guards_and_honored_flow(self):
        c = vc.Client(self.holder_path)
        # 1. Refuses delivered_late unless allow_late=True
        late = dict(self.pview, state='delivered_late')
        with mock.patch.object(c, 'presentment_get', return_value=late):
            with self.assertRaises(vc.ValunError) as ctx:
                c.accept_presentment(self.pid)
            self.assertEqual(ctx.exception.code, 'delivered_late')

        # 2. Completes delivered_on_time and polls until honored
        states = [dict(self.pview, state='delivered_on_time'),
                  dict(self.pview, state='delivered_on_time'),
                  dict(self.pview, state='honored')]

        def get_p(_pid):
            return states.pop(0) if len(states) > 1 else states[0]

        completed_deal = dict(self.dview, status='note_issued')
        with mock.patch.object(c, 'presentment_get', side_effect=get_p), \
                mock.patch.object(c, 'deal', return_value=self.dview), \
                mock.patch.object(c, 'complete', return_value=completed_deal) as comp, \
                mock.patch.object(c, 'process_consents', return_value={'signed': [{'id': 'vso_1'}], 'refused': [], 'waiting': []}), \
                mock.patch.object(c, '_registered_key', return_value=self.i_pk):
            out = c.accept_presentment(self.pid, wait=True, timeout_s=15, poll_s=1, _sleep=lambda _s: None)
            comp.assert_called_once_with(self.deal_id)
            self.assertTrue(out['completed_now'])
            self.assertTrue(out['honored'])
            self.assertFalse(out['timed_out'])
            self.assertEqual(out['delivery_content'], self.content)

    def test_present_cli_output_requires_wait_and_bill_withdraw(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = cli.main(['present', 'bob-maint', '--service', 'patch-audit', '--description', 'hi', '-o', 'out.md'])
        self.assertEqual(rc, 2)
        self.assertIn('--output needs --wait', buf.getvalue())

        buf2 = io.StringIO()
        with contextlib.redirect_stdout(buf2):
            rc2 = cli.main(['bill', 'withdraw', 'not-a-bill-id'])
        self.assertEqual(rc2, 2)


if __name__ == '__main__':
    unittest.main()
