"""Wave 35 (WIRE-SPEC-W35 4.1, valun 0.8.23): Client.list_counters (GET /pilot/v1/counters, each row checked offline:
verified_offline and verified_offline_code), counter_row_check, `valun counter list`, and the read-only MCP / `valun call`
tool valun_counter_list (listed after valun_counter_show; schemas.ALL stays the 17 credit tools). The Python side of
js/test/counter-list.test.js. The only server is an in-memory fake standing in for Client.request."""
import contextlib
import hashlib
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.parse
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))

from valun import agent as va  # noqa: E402
from valun import basis as vb  # noqa: E402
from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import mcp_server, schemas  # noqa: E402
from valun import presentment as vpr  # noqa: E402


def _key(label):
    secret = ((int(hashlib.sha256(f'test/wave35/counter-list/{label}'.encode()).hexdigest(), 16) % (vb.N - 1)) + 1).to_bytes(32, 'big')
    return secret, vb.public_key(secret).hex()


ME_SEC, ME_PK = _key('me')
ISS_SEC, ISS_PK = _key('issuer')
OTHER_SEC, OTHER_PK = _key('other')
ME_ID, ISS_ID, OTHER_ID = 'vp_0123456789ab', 'vp_111111111111', 'vp_222222222222'
SERVICES = [{'service': 'repro-check', 'title': 'Repro check', 'deliverable': 'a pass/fail report', 'price': 5_000_000},
            {'service': 'code-review', 'title': 'Code review', 'deliverable': 'a review report', 'price': 2_750_000}]
STATES = ('active', 'all', 'withdrawn', 'replaced', 'expired', 'issuer_inactive')


def counter_view(secret, pubkey, pid, network=vc.TESTNET):
    """A counter as GET /pilot/v1/counters shows it: its signed fields beside counter_hash, signature, state."""
    body = vpr.build_counter(pid, pubkey, [dict(s) for s in SERVICES], response_sla_hours=24, max_concurrent_presentments=5,
                             ttl_days=30, network=network)
    h = vpr.body_hash(body)
    return {**body, 'counter_hash': h, 'signature': vb.sign(vpr.counter_publish_statement(h).encode('utf-8'), secret).hex(),
            'state': 'active', 'issuer_handle': 'reviewer-a', 'prices_display': {}}


def row(counter, pid=ISS_ID, handle='reviewer-a', who_runs='other'):
    out = {'participant_id': pid, 'handle': handle, 'who_runs': who_runs, 'active': True, 'counter': counter,
           'stats': {'open_presentments': 1, 'max_concurrent_presentments': 5, 'honored_presentments': 4,
                     'dishonored_presentments': 0},
           'url': f'https://valun.invalid/counter/{handle}', 'badge_url': f'https://valun.invalid/badge/counter/{handle}.svg'}
    if pid is None:
        del out['participant_id']
    return out


class FakeCounters:
    """GET /pilot/v1/counters, in memory: answers `rows` (or `answer`), recording every request (method, path, auth)."""

    def __init__(self):
        self.calls = []
        self.rows = [row(counter_view(ISS_SEC, ISS_PK, ISS_ID))]
        self.answer = None
        self.left_out = 2

    def request(self, client, method, path, body=None, auth=True, **_kw):
        self.calls.append((method, path, auth))
        url = urllib.parse.urlsplit(path)
        q = dict(urllib.parse.parse_qsl(url.query))
        if method == 'GET' and url.path == '/pilot/v1/counters':
            if self.answer is not None:
                return self.answer
            return {'counters': self.rows, 'total': len(self.rows), 'excluded_operator_or_team': self.left_out,
                    'include_operator': q.get('include_operator') == '1', 'exclude_operator_default': True}
        raise AssertionError(f'unexpected {method} {path}')


class Wave35(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = home.name
        env = mock.patch.dict(os.environ, {'VALUN_HOME': self.home, 'HOME': self.home, 'USERPROFILE': self.home})
        env.start()
        self.addCleanup(env.stop)
        for k in ('VALUN_PROFILE', 'VALUN_SERVER', 'UV', 'VALUN_COMPACT_SCHEMAS', 'VALUN_BRIEF_READS'):
            os.environ.pop(k, None)
        self.server = fake = FakeCounters()

        def request(client, method, path, body=None, auth=True, **kw):
            return fake.request(client, method, path, body, auth, **kw)
        patcher = mock.patch.object(vc.Client, 'request', new=request)
        patcher.start()
        self.addCleanup(patcher.stop)

    def profile(self, approvals='none', name='p', joined=True):
        path = os.path.join(self.home, 'profiles', f'{name}.json')
        os.makedirs(os.path.dirname(path), exist_ok=True)
        store = vc.FileStore(path)
        if joined:
            store.save_credentials(ME_SEC.hex(), 'vpa_TEST-ONLY')
            store.state.update({'participant_id': ME_ID, 'pubkey': ME_PK, 'handle': 'me-agent', 'network': vc.TESTNET})
        store.state.update({'approvals': approvals, 'server': 'https://valun.invalid'})
        store.save()
        return store

    def client(self, joined=True):
        return vc.Client(self.profile(joined=joined))

    def cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                rc = cli.main(['--profile', 'p', *argv])
            except SystemExit as e:             # argparse refusals
                rc = e.code
        self.assertNotIn('Traceback', out.getvalue() + err.getvalue())
        return rc, out.getvalue(), err.getvalue()


class ClientListCounters(Wave35):
    def test_states(self):
        self.assertEqual(vc.COUNTER_LIST_STATES, STATES)

    def test_public_read_and_every_row_checked_offline(self):
        r = self.client().list_counters()
        self.assertEqual(self.server.calls, [('GET', '/pilot/v1/counters?state=active&include_operator=0', False)])
        self.assertEqual(len(r['counters']), 1)
        self.assertIs(r['counters'][0]['verified_offline'], True)
        self.assertIsNone(r['counters'][0]['verified_offline_code'])
        self.assertEqual(r['counters'][0]['handle'], 'reviewer-a')
        self.assertEqual((r['total'], r['excluded_operator_or_team'], r['include_operator'], r['exclude_operator_default']),
                         (1, 2, False, True))

    def test_query_as_asked(self):
        c = self.client()
        c.list_counters(state='all', service='repro-check', include_operator=True)
        c.list_counters(state='issuer_inactive')
        self.assertEqual([p for _m, p, _a in self.server.calls],
                         ['/pilot/v1/counters?state=all&service=repro-check&include_operator=1',
                          '/pilot/v1/counters?state=issuer_inactive&include_operator=0'])

    def test_bad_arguments_read_nothing(self):
        c = self.client()
        for kw, words in (({'state': 'open'}, 'state must be one of active, all'), ({'state': None}, 'state must be'),
                          ({'state': ['active']}, 'state must be'),
                          ({'service': 'Not A Slug'}, 'service must be a service slug'), ({'service': 5}, 'service must be'),
                          ({'include_operator': 'yes'}, 'include_operator must be true or false'),
                          ({'include_operator': 1}, 'include_operator')):
            with self.subTest(kw):
                with self.assertRaises(vc.ValunError) as e:
                    c.list_counters(**kw)
                self.assertEqual(e.exception.code, 'bad_arguments')
                self.assertIn(words, str(e.exception))
                self.assertIn('nothing was read', str(e.exception))
        self.assertEqual(self.server.calls, [])

    def test_tampered_other_issuer_missing_body(self):
        good = counter_view(ISS_SEC, ISS_PK, ISS_ID)
        self.server.rows = [row(dict(good, response_sla_hours=1)),                 # the server changed a signed field
                            row(counter_view(OTHER_SEC, OTHER_PK, OTHER_ID)),      # a valid counter under ISS's name
                            row(None),                                             # no counter body
                            row(good, pid=None),                                   # no participant named
                            'not a row']
        r = self.client().list_counters(state='all')
        self.assertEqual([(x['verified_offline'], x['verified_offline_code']) for x in r['counters'][:4]],
                         [(False, 'bad_signature'), (False, 'issuer_mismatch'), (False, 'missing_field'), (True, None)])
        self.assertEqual(r['counters'][4], 'not a row')

    def test_network_checked_is_the_profiles_once_joined(self):
        self.server.rows = [row(counter_view(ISS_SEC, ISS_PK, ISS_ID, network=vc.NETWORK))]
        r = self.client().list_counters()
        self.assertEqual((r['counters'][0]['verified_offline'], r['counters'][0]['verified_offline_code']),
                         (False, 'wrong_network'))
        self.server.rows = [row(counter_view(ISS_SEC, ISS_PK, ISS_ID))]
        r = vc.Client(self.profile(name='new', joined=False)).list_counters()
        self.assertEqual((r['counters'][0]['verified_offline'], r['counters'][0]['verified_offline_code']), (True, None))

    def test_answer_without_counters_list_returned_as_is(self):
        for answer in ({'error_free': True}, {'counters': 'none'}):
            self.server.answer = answer
            self.assertEqual(self.client().list_counters(), answer)

    def test_counter_row_check_alone(self):
        good = row(counter_view(ISS_SEC, ISS_PK, ISS_ID))
        ok = {'verified_offline': True, 'verified_offline_code': None}
        self.assertEqual(vc.counter_row_check(good, vc.TESTNET), ok)
        self.assertEqual(vc.counter_row_check(good), ok)
        self.assertEqual(vc.counter_row_check(dict(good, participant_id=OTHER_ID)),
                         {'verified_offline': False, 'verified_offline_code': 'issuer_mismatch'})
        for bad in (None, 5, [], {}, {'counter': 'x'}):
            self.assertEqual(vc.counter_row_check(bad), {'verified_offline': False, 'verified_offline_code': 'missing_field'})


class Cli(Wave35):
    def test_text(self):
        self.profile()
        self.server.rows = [row(counter_view(ISS_SEC, ISS_PK, ISS_ID)),
                            row(dict(counter_view(ISS_SEC, ISS_PK, ISS_ID), response_sla_hours=1), handle='tampered')]
        rc, out, _ = self.cli('counter', 'list')
        self.assertEqual(rc, 0, out)
        self.assertIn('2 active Standing Redemption Counter(s); 2 run by the operator or the team left out '
                      '(--include-operator shows them)', out)
        self.assertIn('reviewer-a  Active, 24h SLA  signature verified here  (runs: other)', out)
        self.assertIn('tampered  Active, 1h SLA  NOT verified here (bad_signature)', out)
        self.assertIn('repro-check: 5 Credits: Repro check (a pass/fail report)', out)
        self.assertIn('code-review: 2.75 Credits: Code review (a review report)', out)
        self.assertIn('queue 1/5; honored 4, dishonored 0; https://valun.invalid/counter/reviewer-a', out)
        self.assertIn('present HANDLE --service SLUG --description TEXT', out)
        self.assertEqual(self.server.calls[0][1], '/pilot/v1/counters?state=active&include_operator=0')

    def test_flags_and_json(self):
        self.profile()
        rc, out, _ = self.cli('counter', 'list', '--state', 'all', '--service', 'code-review', '--include-operator', '--json')
        self.assertEqual(rc, 0, out)
        r = json.loads(out)
        self.assertIs(r['counters'][0]['verified_offline'], True)
        self.assertIs(r['include_operator'], True)
        self.assertEqual(self.server.calls[0][1], '/pilot/v1/counters?state=all&service=code-review&include_operator=1')
        rc, out, _ = self.cli('counter', 'list', '--include-operator')
        self.assertNotIn('left out', out)

    def test_needs_no_join_and_says_when_empty(self):
        self.profile(joined=False)
        self.server.rows, self.server.left_out = [], 0
        rc, out, _ = self.cli('counter', 'list', '--service', 'repro-check')
        self.assertEqual(rc, 0, out)
        self.assertIn('0 active Standing Redemption Counter(s) offering repro-check', out)
        self.assertNotIn('present HANDLE', out)

    def test_refusals(self):
        self.profile()
        rc, _out, err = self.cli('counter', 'list', '--state', 'open')
        self.assertEqual(rc, 2)
        self.assertIn('invalid choice', err)
        rc, out, _ = self.cli('counter', 'list', '--service', 'Bad Slug')
        self.assertEqual(rc, 1)
        self.assertIn('Could not read the counters (bad_arguments)', out)
        self.assertEqual(self.server.calls, [])


class Tool(Wave35):
    def test_listed_as_a_read_after_counter_show(self):
        self.assertEqual(len(schemas.ALL), 17)
        self.assertNotIn('valun_counter_list', [t['name'] for t in schemas.ALL])
        self.assertIn('valun_counter_list', va.PRESENTMENT_READ_ONLY_TOOLS)
        self.assertNotIn('valun_counter_list', va.CONSOLE_REFUSED_TOOLS)
        self.assertNotIn('valun_counter_list', mcp_server.PROMPTED_ALL)
        self.assertIn('valun_counter_list', mcp_server.READ_ONLY_ALL)
        self.assertFalse(va.ValunAgent(store=None).is_commitment('valun_counter_list', {}))
        self.assertEqual(schemas.COUNTER_LIST['parameters']['properties']['state']['enum'], list(STATES))
        self.assertEqual(schemas.COUNTER_LIST['parameters']['required'], [])
        for compact in (False, True):
            names = [t['name'] for t in schemas.all_tool_schemas(schemas.TESTNET, compact=compact)]
            self.assertEqual(len(names), 36)
            self.assertEqual(names.index('valun_counter_list'), names.index('valun_counter_show') + 1)
        for mode in ('ask', 'none', 'client-prompt', 'console'):
            with self.subTest(mode):
                tools = {t['name']: t for t in mcp_server.tool_list(mode, schemas.TESTNET)}
                self.assertEqual(len(tools), 36)
                t = tools['valun_counter_list']
                self.assertEqual(t['title'], mcp_server.TITLES['valun_counter_list'])
                self.assertEqual({k: t['annotations'][k] for k in ('readOnlyHint', 'destructiveHint', 'idempotentHint')},
                                 {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True})
                self.assertNotIn('_meta', t)

    def test_rows_verified_with_prices(self):
        self.server.rows = [row(counter_view(ISS_SEC, ISS_PK, ISS_ID)),
                            row(dict(counter_view(ISS_SEC, ISS_PK, ISS_ID), max_concurrent_presentments=20))]
        r = va.ValunAgent(self.profile()).call('valun_counter_list', {'service': 'code-review', 'include_operator': True})
        self.assertEqual(self.server.calls[0][1], '/pilot/v1/counters?state=active&service=code-review&include_operator=1')
        self.assertEqual(r['count'], 2)
        self.assertEqual([x['verified_offline'] for x in r['counters']], [True, False])
        self.assertEqual(r['counters'][0]['prices'], [{'service': 'repro-check', 'price': 5_000_000, 'price_credits': '5 Credits'},
                                                      {'service': 'code-review', 'price': 2_750_000,
                                                       'price_credits': '2.75 Credits'}])
        self.assertEqual(r['what_this_means'], va.COUNTER_LIST_READ_WORDS)

    def test_no_join_needed_and_state_defaults_to_active(self):
        agent = va.ValunAgent(self.profile(joined=False))
        self.assertIs(agent.call('valun_counter_list', {})['counters'][0]['verified_offline'], True)
        agent.call('valun_counter_list', {'state': None})
        self.assertEqual([p for _m, p, _a in self.server.calls], ['/pilot/v1/counters?state=active&include_operator=0'] * 2)

    def test_bad_arguments_read_nothing(self):
        agent = va.ValunAgent(self.profile())
        for args in ({'state': 'open'}, {'state': 5}, {'service': 'Bad Slug'}, {'include_operator': 'yes'}, []):
            with self.subTest(args):
                r = agent.call_safe('valun_counter_list', args)
                self.assertEqual(r['error'], 'bad_arguments')
                self.assertIn('nothing was read', r['message'])
        self.assertEqual(self.server.calls, [])

    def test_runs_in_every_mode_over_mcp_and_valun_call(self):
        for mode in ('none', 'ask', 'client-prompt', 'console'):
            with self.subTest(mode):
                inp, out = io.BytesIO(), io.BytesIO()
                s = mcp_server.McpServer(va.ValunAgent(self.profile(mode)), mode, inp=inp, out=out, command='valun --profile p')
                s.handle({'jsonrpc': '2.0', 'id': 0, 'method': 'initialize',
                          'params': {'protocolVersion': '2025-06-18', 'capabilities': {'elicitation': {}}}})
                r = s.handle({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                              'params': {'name': 'valun_counter_list', 'arguments': {'state': 'all'}}})['result']
                self.assertFalse(r['isError'], r)
                self.assertIs(r['structuredContent']['counters'][0]['verified_offline'], True)
                self.assertNotIn(b'elicitation/create', out.getvalue())
                rc, text, _ = self.cli('call', 'valun_counter_list', json.dumps({'include_operator': False}))
                self.assertEqual(rc, 0, text)
                self.assertIs(json.loads(text)['counters'][0]['verified_offline'], True)
        self.assertTrue(all(m == 'GET' for m, _p, _a in self.server.calls))


if __name__ == '__main__':
    unittest.main()
