"""Wave 33 (valun 0.8.21) unit tests: Credits, Standing Redemption Counters (valun-counter/1), enforceable
presentments (valun-presentment/1) via bilateral_discharge, dishonor protests (valun-protest/1), git-native bounty
bills (valun-bill/1), GitHub integration (`valun gh`), and the sandboxed verification harness (`valun.harness`)."""
import contextlib
import hashlib
import io
import json
import os
import sys
import tempfile
import unittest
from datetime import datetime, timezone
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))

from valun import basis as vb  # noqa: E402
from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import gh as vgh  # noqa: E402
from valun import harness as vh  # noqa: E402
from valun import presentment as vpr  # noqa: E402


def _key(label):
    secret = ((int(hashlib.sha256(f'test/wave33/{label}'.encode()).hexdigest(), 16) % (vb.N - 1)) + 1).to_bytes(32, 'big')
    return secret, vb.public_key(secret).hex()


A_SEC, A_PK = _key('issuer-a')
C_SEC, C_PK = _key('holder-c')
A_ID = 'vp_111111111111'
C_ID = 'vp_333333333333'
NFT = 'ed' * 32
NOW = datetime(2026, 12, 1, 21, 0, 0, tzinfo=timezone.utc)


def _sign_text(secret, text):
    return vb.sign(text.encode('utf-8'), secret).hex()


class _MemStore:
    def __init__(self, state, secret=None, token=None):
        self.state = dict(state)
        self._secret = secret
        self._token = token

    def secret(self):
        return self._secret

    def token(self):
        return self._token

    def save(self):
        pass


def _joined_client(pid, secret, pk):
    store = _MemStore({
        'server': 'https://valun.invalid',
        'network': vc.TESTNET,
        'participant_id': pid,
        'pubkey': pk,
        'handle': 'agent-' + pid[-4:],
    }, secret=secret.hex(), token='vpa_' + 'ab' * 16)
    return vc.Client(store, server='https://valun.invalid')


class CreditsAndRecordsTest(unittest.TestCase):
    def test_credits_exact_decimal_and_refusals(self):
        self.assertEqual(vpr.CREDIT_SCALE, 1_000_000)
        self.assertEqual(vpr.format_credits(0), '0 Credits')
        self.assertEqual(vpr.format_credits(1_000_000), '1 Credit')
        self.assertEqual(vpr.format_credits(2_750_000), '2.75 Credits')
        self.assertEqual(vpr.parse_credits('5'), 5_000_000)
        self.assertEqual(vpr.parse_credits('0.9'), 900_000)
        self.assertEqual(vpr.parse_credits(5), 5_000_000)
        for bad in (True, False, -1, 0, 1.5, '1e3', '01', '1.0000000', '1000.000001', ' 5', '+5', ''):
            with self.assertRaises(vpr.CreditsError):
                vpr.parse_credits(bad)
        self.assertEqual(vpr.format_credits(1.0), '0.000001 Credits')
        for bad in (True, -1, 1.5, 2**53):
            with self.assertRaises(TypeError):
                vpr.format_credits(bad)

    def test_counter_presentment_protest_and_bill_verify_offline(self):
        counter = vpr.build_counter(
            A_ID, A_PK,
            [{'service': 'diff-fuzz', 'title': 'Diff fuzz', 'deliverable': 'valun-deliverable/1 report', 'price': 5_000_000}],
            response_sla_hours=24, max_concurrent_presentments=5, ttl_days=30, now=NOW,
        )
        csig = _sign_text(A_SEC, vpr.counter_publish_statement(vpr.body_hash(counter)))
        chk = vpr.verify_counter(counter, csig, vc.TESTNET)
        self.assertTrue(chk['ok'])
        self.assertEqual(vpr.verify_counter(counter, csig, 'valun-pilot-1')['code'], 'wrong_network')

        deal_id = 'vd_' + 'aa' * 8
        deal_hash = 'bb' * 32
        pr = vpr.build_presentment(counter, C_ID, C_PK, 'diff-fuzz', deal_id, deal_hash, now=NOW)
        psig = _sign_text(C_SEC, vpr.presentment_open_statement(vpr.body_hash(pr)))
        self.assertTrue(vpr.verify_presentment(pr, psig, vc.TESTNET, counter=counter)['ok'])

        protest = {
            'protocol': vpr.PROTEST_PROTOCOL,
            'network': vc.TESTNET,
            'protest_id': 'vpst_' + 'cc' * 8,
            'presentment_id': pr['presentment_id'],
            'counter_id': counter['counter_id'],
            'deal_id': deal_id,
            'issuer': {'id': A_ID, 'pubkey': A_PK},
            'holder': {'id': C_ID, 'pubkey': C_PK},
            'amount': 5_000_000,
            'unit': 'nanoERG',
            'sla_due_at': '2026-12-02T21:00:00.000Z',
            'protested_at': '2026-12-02T21:00:01.000Z',
            'holder_signature': _sign_text(C_SEC, vpr.presentment_protest_statement(pr['presentment_id'], 'vpst_' + 'cc' * 8)),
        }
        self.assertTrue(vpr.verify_protest(protest, vc.TESTNET, presentment=pr)['ok'])

        bill = vpr.build_bill(
            A_ID, A_PK, 'fitzss/valun-open', 9, 5_000_000,
            'Verifier parity vector', 'Reproducible vector JSON',
            '1 blind audit within 24h SLA', counter_id=counter['counter_id'], now=NOW,
        )
        bsig = _sign_text(A_SEC, vpr.bill_post_statement(vpr.body_hash(bill)))
        self.assertTrue(vpr.verify_bill({'bill': bill, 'signature': bsig}, None, vc.TESTNET)['ok'])


class ClientPresentmentAlignmentTest(unittest.TestCase):
    def test_join_not_shadowed_by_require_joined(self):
        store = _MemStore({'server': 'https://valun.invalid'})
        c = vc.Client(store, server='https://valun.invalid')
        joined_payload = {'network': vc.TESTNET, 'participant_id': C_ID, 'handle': 'stranger-c',
                          'enrollment_code': 'vpe_1234567890abcdef'}
        with mock.patch.object(c, 'request', return_value=joined_payload):
            out = c.join('stranger-c', 'Stranger C', 'Indep Op')
        self.assertEqual(out['participant_id'], C_ID)
        self.assertEqual(store.state['network'], vc.TESTNET)

    def test_present_note_proposes_bilateral_discharge_and_survives_withdrawn_bound_counter(self):
        c = _joined_client(C_ID, C_SEC, C_PK)
        counter = vpr.build_counter(
            A_ID, A_PK,
            [{'service': 'code-review', 'title': 'Code review', 'deliverable': 'Review report', 'price': 5_000_000}],
            response_sla_hours=24, max_concurrent_presentments=5, ttl_days=30, now=NOW,
        )
        csig = _sign_text(A_SEC, vpr.counter_publish_statement(vpr.body_hash(counter)))
        counter_view = {**counter, 'counter_hash': vpr.body_hash(counter), 'signature': csig, 'state': 'withdrawn'}
        origin_id = 'vd_' + '12' * 8
        calls = []

        def fake_request(method, path, body=None, auth=True, **kw):
            calls.append((method, path, body, auth))
            if method == 'GET' and path == f'/pilot/v1/participants/{A_ID}/counter':
                return {'network': vc.TESTNET, 'participant_id': A_ID, 'handle': 'reviewer-a', 'active': False,
                        'counter': counter_view, 'stats': {'open_presentments': 0, 'capacity_available': 0,
                                                           'max_concurrent_presentments': 5}}
            if method == 'GET' and path.startswith('/pilot/v1/me/presentable-origins'):
                return {'network': vc.TESTNET, 'unit': 'nanoERG', 'origins': [{
                    'origin_id': origin_id, 'kind': 'deal', 'issuer': {'id': A_ID, 'handle': 'reviewer-a', 'pubkey': A_PK},
                    'held': 5_000_000, 'available': 5_000_000, 'bound': True,
                    'counter_snapshot': {'counter_id': counter['counter_id'], 'counter_hash': vpr.body_hash(counter),
                                         'services': counter['services'], 'response_sla_hours': 24,
                                         'max_concurrent_presentments': 5},
                    'counter': counter_view,
                }]}
            if method == 'GET' and path == f'/pilot/v1/participants/{A_ID}':
                return {'id': A_ID, 'handle': 'reviewer-a', 'pubkey': A_PK, 'status': 'active'}
            if method == 'GET' and path == '/pilot/v1/info':
                return {'network': vc.TESTNET, 'unit': 'nanoERG', 'tracker_nft_id': NFT, 'denomination': 'erg'}
            if method == 'POST' and path == '/pilot/v1/presentments':
                return {**body['presentment'], 'signature': body['signature'], 'state': 'open',
                        'sla_due_at': '2026-12-02T21:00:00.000Z'}
            raise AssertionError(f'unexpected {method} {path}')

        with mock.patch.object(c, 'request', side_effect=fake_request):
            out = c.present_note(A_ID, 'code-review', 'Review patch #42', now=NOW)
        self.assertEqual(out['state'], 'open')
        posted = next(b for m, p, b, _a in calls if m == 'POST' and p == '/pilot/v1/presentments')
        terms = posted['deal']['terms']
        self.assertNotIn('payment_issuer', terms)
        self.assertEqual(terms['settlement_mode'], 'bilateral_discharge')
        self.assertEqual(terms['supersedes_deal_id'], origin_id)

    def test_protest_presentment_accepts_delivered_late_state(self):
        c = _joined_client(C_ID, C_SEC, C_PK)
        pr_id = 'vpr_' + '44' * 8
        pst_id = 'vpst_' + '55' * 8

        def fake_request(method, path, body=None, auth=True, **kw):
            if method == 'GET' and path == f'/pilot/v1/presentments/{pr_id}':
                return {'protocol': vpr.PRESENTMENT_PROTOCOL, 'presentment_id': pr_id,
                        'holder': {'id': C_ID, 'pubkey': C_PK}, 'state': 'delivered_late',
                        'sla_due_at': '2026-12-01T20:00:00.000Z'}
            if method == 'POST' and path == f'/pilot/v1/presentments/{pr_id}/protest':
                return {'presentment_id': pr_id, 'state': 'protested', 'protest': {'protest_id': body['protest_id']}}
            raise AssertionError(f'unexpected {method} {path}')

        with mock.patch.object(c, 'request', side_effect=fake_request):
            res = c.protest_presentment(pr_id, protest_id=pst_id, now=NOW)
        self.assertEqual(res['state'], 'protested')
        self.assertEqual(res['protest']['protest_id'], pst_id)


class GitHubAndHarnessTest(unittest.TestCase):
    def test_gh_markers_gate_and_host_lock(self):
        body = '```markdown\nValun-Claim: vp_aaaaaaaaaaaa\n```\n> Valun-Claim: vp_bbbbbbbbbbbb\nValun-Claim: ' + C_ID
        parsed = vgh.parse_claim_marker(body)
        self.assertTrue(parsed['ok'])
        self.assertEqual(parsed['claim'], C_ID)
        pr_trusted = {'number': 15, 'author_association': 'MEMBER', 'head': {'repo': {'fork': False}}, 'body': ''}
        self.assertTrue(vgh.evaluate_pr_gate(pr_trusted)['pass'])
        pr_cold = {'number': 16, 'author_association': 'NONE', 'head': {'repo': {'fork': True}}, 'body': 'Fix typo'}
        self.assertFalse(vgh.evaluate_pr_gate(pr_cold)['pass'])
        gh = vgh.GitHubClient(token='ghp_dummy')
        with self.assertRaises(vgh.GitHubError):
            gh.request('GET', 'https://evil.example/repos/fitzss/valun-open')

    def test_sandbox_harness_isolates_env_and_validates_paths(self):
        for bad_path in ('../escape.py', 'C:/abs.py', '/etc/passwd', 'CON.py', 'sub/NUL.txt', 'trail./x.py'):
            with self.assertRaises(vh.HarnessValidationError):
                vh.validate_harness_job({
                    'protocol': vh.HARNESS_JOB_PROTOCOL, 'service': 'repro-check',
                    'entry': bad_path, 'files': [{'path': bad_path, 'content': 'print(1)\n'}],
                })
        job = {
            'protocol': vh.HARNESS_JOB_PROTOCOL,
            'service': 'repro-check',
            'entry': 'check.py',
            'files': [{'path': 'check.py', 'content': (
                'import json, os\n'
                'leaked = [k for k in os.environ if k.startswith(("VALUN_", "GITHUB_", "OPENAI_"))]\n'
                'assert not leaked, leaked\n'
                'print("VALUN-FINDING: " + json.dumps({"severity": "info", "summary": "clean isolated env"}))\n'
            )}],
        }
        with mock.patch.dict(os.environ, {'VALUN_SECRET_TEST': 'do-not-leak', 'GITHUB_TOKEN': 'ghp_secret'}):
            deliverable = vh.run_harness_job(job, backend='isolated-subprocess', allow_local_subprocess=True,
                                             timeout_s=10, python=sys.executable)
        self.assertEqual(deliverable['execution']['exit_code'], 0)
        self.assertTrue(vh.verify_deliverable(deliverable, job)['ok'])
        self.assertTrue(any(f['summary'] == 'clean isolated env' for f in deliverable['findings']))

    def test_cli_harness_run_and_verify(self):
        job = {
            'protocol': vh.HARNESS_JOB_PROTOCOL,
            'service': 'diff-fuzz',
            'entry': 'ok.py',
            'files': [{'path': 'ok.py', 'content': 'print("ok")\n'}],
        }
        with tempfile.TemporaryDirectory() as td:
            jpath = os.path.join(td, 'job.json')
            dpath = os.path.join(td, 'deliv.json')
            with open(jpath, 'w', encoding='utf-8') as f:
                json.dump(job, f)
            buf = io.StringIO()
            with contextlib.redirect_stdout(buf):
                rc = cli.main(['harness', 'run', jpath, '--backend', 'isolated-subprocess', '--allow-local-sandbox', '--json'])
            self.assertEqual(rc, 0)
            with open(dpath, 'w', encoding='utf-8') as f:
                f.write(buf.getvalue())
            buf2 = io.StringIO()
            with contextlib.redirect_stdout(buf2):
                rc2 = cli.main(['harness', 'verify', dpath, '--job', jpath, '--json'])
            self.assertEqual(rc2, 0)
            self.assertTrue(json.loads(buf2.getvalue())['ok'])


if __name__ == '__main__':
    unittest.main()
