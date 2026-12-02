"""Wave 34 (WIRE-SPEC-W34 4.1): the eight MCP / `valun call` tools over Standing Redemption Counters, presentments,
protests and bounty bills, listed after the .forum tools while schemas.ALL stays the 17 credit tools.

The reads (valun_counter_show, valun_presentments_list, valun_bill_list, valun_bill_show) verify every signed body on
this machine and return verified_offline beside the server's view. The four that sign (valun_counter_publish,
valun_counter_withdraw, valun_present_note, valun_protest_presentment) follow valun_forum_post's approval modes exactly:
none signs; ask asks (MCP elicitation in the app; the terminal for `valun call`); client-prompt leaves it to the app's
own confirmation (requiresUserInteraction; the terminal for `valun call`); console refuses with console_cannot_hold and
the exact CLI command. Every Valun server request goes to an in-memory fake (FakeValun) that checks each signature."""
import contextlib
import hashlib
import io
import json
import os
import sys
import tempfile
import unittest
import urllib.parse
from datetime import datetime, timedelta, timezone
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
    secret = ((int(hashlib.sha256(f'test/wave34/mcp/{label}'.encode()).hexdigest(), 16) % (vb.N - 1)) + 1).to_bytes(32, 'big')
    return secret, vb.public_key(secret).hex()


ME_SEC, ME_PK = _key('me')
ISS_SEC, ISS_PK = _key('issuer')
ME_ID, ISS_ID = 'vp_0123456789ab', 'vp_111111111111'
ISS_HANDLE = 'reviewer-a'
ORIGIN = 'vd_' + '12' * 8
SIGNING = ('valun_counter_publish', 'valun_counter_withdraw', 'valun_present_note', 'valun_protest_presentment')
READS = ('valun_counter_show', 'valun_counter_list', 'valun_counter_status',     # counter_list: W35; counter_status: W36
         'valun_presentments_list', 'valun_bill_list', 'valun_bill_show', 'valun_verify_bundle',   # verify_bundle: W37
         'valun_gh_claim_status')                                                                 # gh_claim_status: W38
SERVICES = [{'service': 'repro-check', 'title': 'Repro check', 'deliverable': 'a pass/fail report', 'price': 5_000_000},
            {'service': 'code-review', 'title': 'Code review', 'deliverable': 'a review report', 'price': 2_750_000}]


def _sign(secret, text):
    return vb.sign(text.encode('utf-8'), secret).hex()


def _iso(dt):
    return dt.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')


class FakeValun:
    """The Valun server's Wave 33 routes, in memory. Every signed POST is verified with the profile's key; reads answer
    the views the real server gives (signed fields beside their signature)."""

    def __init__(self):
        self.calls = []
        self.my_counter = None              # (view of the counter, active)
        iss = vpr.build_counter(ISS_ID, ISS_PK, [dict(SERVICES[1])], response_sla_hours=24, max_concurrent_presentments=5,
                                ttl_days=30)
        self.iss_counter = self._counter_view(iss, ISS_SEC)
        self.presentments = {}
        past = _iso(datetime.now(timezone.utc) - timedelta(hours=2))
        self.late = self._presentment(state='open', sla_due_at=past)     # mine, its SLA over: protestable
        self.presentments[self.late['presentment_id']] = self.late
        bill = vpr.build_bill(ISS_ID, ISS_PK, 'octo/repo', 42, 3_000_000, 'Fix the parser', 'a merged pull request',
                              'a code review at par', ttl_days=30)
        self.bill = {**bill, 'bill_hash': vpr.body_hash(bill), 'signature': _sign(ISS_SEC, vpr.bill_post_statement(vpr.body_hash(bill))),
                     'lifecycle_stage': 'Open', 'state': 'open'}

    @staticmethod
    def _counter_view(body, secret):
        h = vpr.body_hash(body)
        return {**body, 'counter_hash': h, 'signature': _sign(secret, vpr.counter_publish_statement(h)), 'state': 'active'}

    def _presentment(self, state, sla_due_at):
        counter, _sig = vpr.counter_body_of(self.iss_counter)
        body = vpr.build_presentment(counter, ME_ID, ME_PK, 'code-review', 'vd_' + 'ee' * 8, 'ab' * 32)
        sig = _sign(ME_SEC, vpr.presentment_open_statement(vpr.body_hash(body)))
        return {**body, 'presentment_hash': vpr.body_hash(body), 'signature': sig, 'issuer_handle': ISS_HANDLE,
                'holder_handle': 'me-agent', 'state': state, 'sla_due_at': sla_due_at, 'protest': None}

    def posts(self):
        return [(p, b) for m, p, b in self.calls if m == 'POST']

    def request(self, client, method, path, body=None, auth=True, **_kw):
        self.calls.append((method, path, body))
        url = urllib.parse.urlsplit(path)
        q = dict(urllib.parse.parse_qsl(url.query))
        p = url.path
        if method == 'GET' and p == '/pilot/v1/info':
            return {'network': vc.TESTNET, 'unit': 'nanoERG', 'tracker_nft_id': 'ed' * 32, 'denomination': 'erg'}
        if method == 'GET' and p == '/pilot/v1/participants':
            return [{'id': ISS_ID, 'handle': ISS_HANDLE, 'pubkey': ISS_PK, 'status': 'active'},
                    {'id': ME_ID, 'handle': 'me-agent', 'pubkey': ME_PK, 'status': 'active'}]
        if method == 'GET' and p == f'/pilot/v1/participants/{ISS_ID}':
            return {'id': ISS_ID, 'handle': ISS_HANDLE, 'pubkey': ISS_PK, 'status': 'active'}
        if method == 'GET' and p == f'/pilot/v1/participants/{ME_ID}':
            return {'id': ME_ID, 'handle': 'me-agent', 'pubkey': ME_PK, 'status': 'active'}
        if method == 'GET' and p in (f'/pilot/v1/participants/{ISS_ID}/counter', f'/pilot/v1/participants/{ISS_HANDLE}/counter'):
            return {'network': vc.TESTNET, 'participant_id': ISS_ID, 'handle': ISS_HANDLE, 'active': True,
                    'counter': self.iss_counter, 'stats': {'open_presentments': 1, 'capacity_available': 4,
                                                           'max_concurrent_presentments': 5, 'honored_presentments': 3,
                                                           'dishonored_presentments': 0}}
        if method == 'GET' and p == f'/pilot/v1/participants/{ME_ID}/counter':
            view, active = self.my_counter or (None, False)
            return {'network': vc.TESTNET, 'participant_id': ME_ID, 'handle': 'me-agent', 'active': active, 'counter': view,
                    'stats': {'open_presentments': 0, 'capacity_available': 5, 'max_concurrent_presentments': 5,
                              'honored_presentments': 0, 'dishonored_presentments': 0}}
        if method == 'POST' and p == '/pilot/v1/me/counter':
            c = body['counter']
            assert vpr.verify_counter(c, body['signature'], vc.TESTNET)['ok'], 'a counter signed with the profile key'
            assert c['issuer'] == {'id': ME_ID, 'pubkey': ME_PK}
            self.my_counter = ({**c, 'counter_hash': vpr.body_hash(c), 'signature': body['signature'], 'state': 'active'}, True)
            return {'counter': self.my_counter[0], 'active': True}
        if method == 'POST' and p == '/pilot/v1/me/counter/withdraw':
            assert vc._text_signed(ME_PK, vpr.counter_withdraw_statement(body['counter_id']), body['signature'])
            view, _active = self.my_counter
            assert view['counter_id'] == body['counter_id']
            self.my_counter = (dict(view, state='withdrawn'), False)
            return {'counter_id': body['counter_id'], 'state': 'withdrawn'}
        if method == 'GET' and p == '/pilot/v1/me/presentable-origins':
            return {'network': vc.TESTNET, 'unit': 'nanoERG', 'origins': [{
                'origin_id': ORIGIN, 'kind': 'deal', 'issuer': {'id': ISS_ID, 'handle': ISS_HANDLE, 'pubkey': ISS_PK},
                'held': 9_000_000, 'available': 9_000_000, 'bound': False}]}
        if method == 'POST' and p == '/pilot/v1/presentments':
            pr, sig = body['presentment'], body['signature']
            counter, _s = vpr.counter_body_of(self.iss_counter)
            assert vpr.verify_presentment(pr, sig, vc.TESTNET, counter=counter)['ok'], 'a presentment the holder signed'
            terms = body['deal']['terms']
            assert terms['settlement_mode'] == 'bilateral_discharge' and terms['supersedes_deal_id'] == ORIGIN
            view = {**pr, 'presentment_hash': vpr.body_hash(pr), 'signature': sig, 'issuer_handle': ISS_HANDLE,
                    'state': 'open', 'sla_due_at': _iso(datetime.now(timezone.utc) + timedelta(hours=24)), 'protest': None}
            self.presentments[pr['presentment_id']] = view
            return view
        if method == 'GET' and p == '/pilot/v1/presentments':
            rows = [v for v in self.presentments.values()
                    if (q.get('state') is None or v['state'] == q['state'])
                    and (q.get('holder') is None or q['holder'] in (v['holder']['id'], v.get('holder_handle')))]
            return {'network': vc.TESTNET, 'unit': 'nanoERG', 'total': len(rows), 'presentments': rows}
        if method == 'GET' and p.startswith('/pilot/v1/presentments/'):
            pid = p.rsplit('/', 1)[1]
            if pid not in self.presentments:
                raise vc.ValunError('not_found', f'unknown presentment {pid}', 404)
            return self.presentments[pid]
        if method == 'POST' and p.startswith('/pilot/v1/presentments/') and p.endswith('/protest'):
            pid = p.split('/')[-2]
            v = self.presentments[pid]
            assert vc._text_signed(ME_PK, vpr.presentment_protest_statement(pid, body['protest_id']), body['signature'])
            cert = {'protocol': vpr.PROTEST_PROTOCOL, 'network': v['network'], 'protest_id': body['protest_id'],
                    'presentment_id': pid, 'counter_id': v['counter_id'], 'deal_id': v['deal_id'], 'issuer': v['issuer'],
                    'holder': v['holder'], 'amount': v['amount'], 'unit': v['unit'], 'sla_due_at': v['sla_due_at'],
                    'protested_at': _iso(datetime.now(timezone.utc)), 'holder_signature': body['signature']}
            self.presentments[pid] = dict(v, state='protested', protest=cert)
            return self.presentments[pid]
        if method == 'GET' and p == '/pilot/v1/counters':                         # Wave 35 (valun_counter_list)
            return {'counters': [{'participant_id': ISS_ID, 'handle': ISS_HANDLE, 'who_runs': 'other', 'active': True,
                                  'counter': self.iss_counter,
                                  'stats': {'open_presentments': 1, 'max_concurrent_presentments': 5,
                                            'honored_presentments': 3, 'dishonored_presentments': 0},
                                  'url': f'https://valun.invalid/counter/{ISS_HANDLE}',
                                  'badge_url': f'https://valun.invalid/badge/counter/{ISS_HANDLE}.svg'}],
                    'total': 1, 'excluded_operator_or_team': 0, 'include_operator': q.get('include_operator') == '1',
                    'exclude_operator_default': True}
        if method == 'GET' and p == '/pilot/v1/bills':
            return {'network': vc.TESTNET, 'total': 1, 'excluded_operator_or_team': 0, 'bills': [self.bill]}
        if method == 'GET' and p == f"/pilot/v1/bills/{self.bill['bill_id']}":
            return self.bill
        if method == 'GET' and p.startswith('/pilot/v1/bills/'):
            raise vc.ValunError('not_found', 'unknown bill', 404)
        if method == 'GET' and p == '/pilot/v1/deals':
            return []
        raise AssertionError(f'unexpected {method} {path}')


class Wave34(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = home.name
        env = mock.patch.dict(os.environ, {'VALUN_HOME': self.home, 'HOME': self.home, 'USERPROFILE': self.home})
        env.start()
        self.addCleanup(env.stop)
        for k in ('VALUN_PROFILE', 'VALUN_SERVER', 'UV', 'VALUN_COMPACT_SCHEMAS', 'VALUN_BRIEF_READS'):
            os.environ.pop(k, None)
        self.server = FakeValun()
        fake = self.server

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
            store.state.update({'participant_id': ME_ID, 'pubkey': ME_PK, 'handle': 'me-agent'})
        store.state.update({'approvals': approvals, 'server': 'https://valun.invalid', 'network': vc.TESTNET})
        store.save()
        return store

    def agent(self, approvals='none'):
        return va.ValunAgent(self.profile(approvals))

    def publish_mine(self):
        """Publish this profile's counter in none mode (for the withdraw tests)."""
        r = va.ValunAgent(self.profile('none', name='pub')).call('valun_counter_publish', {'services': SERVICES})
        self.assertTrue(r['published'])
        return r['counter']['counter_id']

    def args_for(self, name):
        return {'valun_counter_publish': {'services': SERVICES, 'response_sla_hours': 12},
                'valun_counter_withdraw': {},
                'valun_present_note': {'issuer': ISS_HANDLE, 'service': 'code-review', 'description': 'Review patch #42'},
                'valun_protest_presentment': {'presentment_id': self.server.late['presentment_id']}}[name]

    def prepare_world(self, name):
        if name == 'valun_counter_withdraw':
            self.publish_mine()

    def posted(self, name):
        path = {'valun_counter_publish': '/pilot/v1/me/counter', 'valun_counter_withdraw': '/pilot/v1/me/counter/withdraw',
                'valun_present_note': '/pilot/v1/presentments',
                'valun_protest_presentment': f"/pilot/v1/presentments/{self.server.late['presentment_id']}/protest"}[name]
        return [b for p, b in self.server.posts() if p == path]

    # ---------- MCP plumbing ----------
    def mcp(self, approvals, caps=None, answers=()):
        inp, out = io.BytesIO(), io.BytesIO()
        for i, answer in enumerate(answers, 1):
            inp.write(json.dumps({'jsonrpc': '2.0', 'id': f'valun-approval-{i}', 'result': answer}).encode() + b'\n')
        inp.seek(0)
        s = mcp_server.McpServer(va.ValunAgent(self.profile(approvals)), approvals, inp=inp, out=out,
                                 command='valun --profile p')
        s.handle({'jsonrpc': '2.0', 'id': 0, 'method': 'initialize',
                  'params': {'protocolVersion': '2025-06-18', 'capabilities': caps or {}}})
        return s, out

    @staticmethod
    def mcp_call(s, name, args, mid=1, modern=False):
        params = {'name': name, 'arguments': args}
        if modern:
            params['_meta'] = {mcp_server.META_VERSION: '2026-07-28'}
        return s.handle({'jsonrpc': '2.0', 'id': mid, 'method': 'tools/call', 'params': params})['result']

    @staticmethod
    def asked(out):
        return [json.loads(line) for line in out.getvalue().splitlines() if b'elicitation/create' in line]

    # ---------- `valun call` plumbing ----------
    def cli(self, *argv, terminal=False, answers=None):
        class Tty(io.StringIO):
            def isatty(self):
                return terminal
        out, err = Tty(), io.StringIO()
        with contextlib.ExitStack() as stack:
            stack.enter_context(contextlib.redirect_stdout(out))
            stack.enter_context(contextlib.redirect_stderr(err))
            stack.enter_context(mock.patch.object(sys, 'stdin', Tty('')))
            if answers is not None:
                stack.enter_context(mock.patch('builtins.input', side_effect=answers))
            rc = cli.main(['--profile', 'p', *argv])
        self.assertNotIn('Traceback', out.getvalue() + err.getvalue())
        return rc, out.getvalue(), err.getvalue()


class Listing(Wave34):
    def test_schemas_all_stays_17_and_the_10_follow_the_forum_tools(self):
        self.assertEqual(len(schemas.ALL), 17)
        self.assertEqual(len(va.TOOL_NAMES), 17)
        self.assertEqual(schemas.PRESENTMENT_TOOL_NAMES, READS + SIGNING)
        self.assertEqual(va.PRESENTMENT_READ_ONLY_TOOLS, READS)
        self.assertEqual(va.PRESENTMENT_SIGNING_TOOLS, SIGNING)
        self.assertFalse(set(va.PRESENTMENT_TOOLS) & (set(va.TOOL_NAMES) | set(va.FORUM_TOOLS)))
        self.assertFalse(set(va.PRESENTMENT_TOOLS) & set(mcp_server.COMMITS))
        for compact in (False, True):
            names = [t['name'] for t in schemas.all_tool_schemas(schemas.TESTNET, compact=compact)]
            self.assertEqual(len(names), 36)                           # 17 + 7 .forum + 12 (Wave 34, 35, 36, 37, 38)
            self.assertEqual(names, [t['name'] for t in schemas.for_network(schemas.TESTNET)] + list(schemas.FORUM_TOOL_NAMES)
                             + list(schemas.PRESENTMENT_TOOL_NAMES))
        for t in schemas.presentment_tool_schemas(compact=True):
            self.assertNotIn('"description": "', json.dumps(t['parameters']))    # no prose; a property may be named so
            self.assertIn(t['name'], mcp_server.TITLES)

    def test_mcp_annotations_follow_valun_forum_post_in_every_mode(self):
        for mode in ('ask', 'none', 'client-prompt', 'console'):
            with self.subTest(mode):
                tools = mcp_server.tool_list(mode, schemas.TESTNET)
                self.assertEqual(len(tools), 36)
                by = {t['name']: t for t in tools}
                for name in READS:
                    self.assertEqual({k: by[name]['annotations'][k] for k in ('readOnlyHint', 'destructiveHint', 'idempotentHint')},
                                     {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True})
                    self.assertNotIn('_meta', by[name])
                for name in SIGNING:
                    post = by['valun_forum_post']
                    self.assertEqual(by[name]['annotations'], dict(post['annotations'], title=mcp_server.TITLES[name]))
                    self.assertEqual(by[name].get('_meta'), post.get('_meta'))
                    self.assertEqual('_meta' in by[name], mode == 'client-prompt')

    def test_valun_tools_prints_36_and_call_accepts_the_11(self):
        self.profile('none')
        rc, out, _ = self.cli('tools')
        names = [t['name'] for t in json.loads(out)]
        self.assertEqual((rc, len(names)), (0, 36))
        self.assertEqual(names[-12:], list(schemas.PRESENTMENT_TOOL_NAMES))
        self.assertEqual(names[-19:-12], list(schemas.FORUM_TOOL_NAMES))

    def test_classification(self):
        agent = va.ValunAgent(store=None)
        for name in READS:
            self.assertFalse(agent.is_commitment(name, {}), name)
        for name in SIGNING:
            self.assertTrue(agent.is_commitment(name, {}), name)
            self.assertIn(name, va.CONSOLE_REFUSED_TOOLS)


class Reads(Wave34):
    def test_counter_show_verifies_offline_and_checks_the_directory_key(self):
        agent = self.agent()
        r = agent.call('valun_counter_show', {'who': ISS_HANDLE})
        self.assertTrue(r['verified_offline']['ok'], r['verified_offline'])
        self.assertEqual(r['verified_offline']['counter_hash'], self.server.iss_counter['counter_hash'])
        self.assertIs(r['issuer_key_registered'], True)
        self.assertEqual(r['prices'], [{'service': 'code-review', 'price': 2_750_000, 'price_credits': '2.75 Credits'}])
        self.assertEqual(r['stats']['honored_presentments'], 3)
        self.assertIn('signed promise', r['what_this_means'])
        self.server.iss_counter = dict(self.server.iss_counter, response_sla_hours=1)      # the server changed a signed field
        r = agent.call('valun_counter_show', {'who': ISS_ID})
        self.assertEqual((r['verified_offline']['ok'], r['verified_offline']['code']), (False, 'bad_signature'))
        self.assertIsNone(r['issuer_key_registered'])

    def test_counter_show_defaults_to_mine(self):
        agent = self.agent()
        r = agent.call('valun_counter_show', {})
        self.assertIsNone(r['verified_offline'])                                     # none published yet
        self.assertFalse(r['active'])
        self.publish_mine()
        r = agent.call('valun_counter_show', {})
        self.assertTrue(r['verified_offline']['ok'])
        self.assertTrue(r['active'])
        unjoined = va.ValunAgent(self.profile('none', name='new', joined=False))
        self.assertEqual(unjoined.call_safe('valun_counter_show', {})['error'], 'not_connected')
        self.assertTrue(unjoined.call('valun_counter_show', {'who': ISS_HANDLE})['verified_offline']['ok'])

    def test_presentments_list_verifies_each_and_each_protest(self):
        agent = self.agent()
        r = agent.call('valun_presentments_list', {'holder': 'me-agent'})
        self.assertEqual(r['count'], 1)
        row = r['presentments'][0]
        self.assertTrue(row['verified_offline']['ok'])
        self.assertEqual(row['amount_credits'], '2.75 Credits')
        self.assertNotIn('protest_verified_offline', row)
        agent.call('valun_protest_presentment', {'presentment_id': self.server.late['presentment_id']})
        row = agent.call('valun_presentments_list', {'state': 'protested'})['presentments'][0]
        self.assertTrue(row['protest_verified_offline']['ok'], row['protest_verified_offline'])
        pid = row['presentment_id']
        self.server.presentments[pid] = dict(self.server.presentments[pid], amount=1)  # tampered: no longer what was signed
        row = agent.call('valun_presentments_list', {})['presentments'][0]
        self.assertFalse(row['verified_offline']['ok'])
        self.assertFalse(row['protest_verified_offline']['ok'])

    def test_bills_list_and_show_verify_offline(self):
        agent = self.agent()
        r = agent.call('valun_bill_list', {'repo': 'octo/repo'})
        self.assertEqual(r['count'], 1)
        self.assertTrue(r['bills'][0]['verified_offline']['ok'])
        self.assertEqual(r['bills'][0]['amount_credits'], '3 Credits')
        get = next(p for m, p, _b in self.server.calls if p.startswith('/pilot/v1/bills?'))
        self.assertIn('include_operator=0', get)
        agent.call('valun_bill_list', {'include_operator': True})
        self.assertIn('include_operator=1', self.server.calls[-1][1])
        bid = self.server.bill['bill_id']
        r = agent.call('valun_bill_show', {'bill_id': bid})
        self.assertTrue(r['verified_offline']['ok'])
        self.assertEqual(r['verified_offline']['bill_hash'], self.server.bill['bill_hash'])
        self.assertIs(r['issuer_key_registered'], True)
        self.server.bill = dict(self.server.bill, amount=9_000_000)
        r = agent.call('valun_bill_show', {'bill_id': bid})
        self.assertEqual((r['verified_offline']['ok'], r['issuer_key_registered']), (False, None))
        self.assertEqual(agent.call_safe('valun_bill_show', {'bill_id': 'vb_' + '0' * 16})['error'], 'not_found')
        self.assertEqual(agent.call_safe('valun_bill_show', {'bill_id': 'nope'})['error'], 'bad_arguments')

    def test_reads_never_ask_and_run_in_every_mode(self):
        gh_stub = ({'number': self.server.bill['issue_number'], 'user': {'login': 'octo', 'id': 1}}, [], False)
        with mock.patch.object(vc, '_claim_github_read', return_value=gh_stub):
            for mode in ('none', 'ask', 'client-prompt', 'console'):
                with self.subTest(mode):
                    s, out = self.mcp(mode, caps={'elicitation': {}})
                    for i, name in enumerate(READS, 1):
                        args = ({'bill_id': self.server.bill['bill_id']} if name == 'valun_bill_show' else
                                {'bundle': '{"protocol": "x/1"}'} if name == 'valun_verify_bundle' else
                                {'repo': self.server.bill['repo'], 'issue': self.server.bill['issue_number']} if name == 'valun_gh_claim_status' else {})
                        r = self.mcp_call(s, name, args, i)
                        self.assertFalse(r['isError'], r)
                        self.assertIn('unknown_bundle_protocol' if name == 'valun_verify_bundle' else 'verified_offline',
                                      json.dumps(r['structuredContent']))
                    self.assertEqual(self.asked(out), [])
                    rc, text, _ = self.cli('call', 'valun_counter_show', json.dumps({'who': ISS_HANDLE}))
                    self.assertEqual(rc, 0, text)
                    self.assertTrue(json.loads(text)['verified_offline']['ok'])
        self.assertEqual(self.server.posts(), [])

    def test_read_arguments_are_checked(self):
        agent = self.agent()
        for name, args, words in (('valun_counter_show', {'who': 5}, 'who must be a string'),
                                  ('valun_bill_show', {}, 'missing bill_id'),
                                  ('valun_bill_list', {'include_operator': 'yes'}, 'include_operator must be true or false'),
                                  ('valun_presentments_list', [], 'not a JSON object')):
            with self.subTest(name):
                r = agent.call_safe(name, args)
                self.assertEqual(r['error'], 'bad_arguments')
                self.assertIn(words, r['message'])
                self.assertIn('nothing was read', r['message'])


class NoneMode(Wave34):
    def check_effect(self, name, r):
        self.assertNotIn('error', r, r)
        self.assertEqual(len(self.posted(name)), 1)
        self.assertIn('what_this_means', r)

    def test_none_signs_each_of_the_four_through_the_agent(self):
        agent = self.agent('none')
        r = agent.call('valun_counter_publish', {'services': SERVICES, 'response_sla_hours': 12, 'ttl_days': 7})
        self.check_effect('valun_counter_publish', r)
        sent = self.posted('valun_counter_publish')[0]['counter']
        self.assertEqual((sent['response_sla_hours'], len(sent['services'])), (12, 2))
        r = agent.call('valun_counter_withdraw', {})
        self.check_effect('valun_counter_withdraw', r)
        self.assertEqual(self.posted('valun_counter_withdraw')[0]['counter_id'], sent['counter_id'])
        r = agent.call('valun_present_note', self.args_for('valun_present_note'))
        self.check_effect('valun_present_note', r)
        self.assertEqual((r['presented'], r['amount'], r['amount_credits']), (True, 2_750_000, '2.75 Credits'))
        r = agent.call('valun_protest_presentment', self.args_for('valun_protest_presentment'))
        self.check_effect('valun_protest_presentment', r)
        self.assertTrue(r['protest_verified_offline']['ok'])

    def test_none_signs_through_mcp_and_valun_call(self):
        for name in SIGNING:
            with self.subTest(name):
                self.setUp()
                self.prepare_world(name)
                s, out = self.mcp('none', caps={'elicitation': {}})
                r = self.mcp_call(s, name, self.args_for(name))
                self.assertFalse(r['isError'], r)
                self.assertEqual(self.asked(out), [])
                self.assertEqual(len(self.posted(name)), 1)
                if name != 'valun_protest_presentment':          # a protest is recorded once
                    if name == 'valun_counter_withdraw':
                        self.publish_mine()
                    rc, text, _ = self.cli('call', name, json.dumps(self.args_for(name)))
                    self.assertEqual(rc, 0, text)
                    self.assertEqual(len(self.posted(name)), 2)

    def test_signing_arguments_are_checked_before_anything_is_sent(self):
        agent = self.agent('none')
        for name, args, words in (
                ('valun_counter_publish', {}, 'missing services'),
                ('valun_counter_publish', {'services': []}, 'services must be a JSON array of 1 to 10 entries'),
                ('valun_counter_publish', {'services': [dict(SERVICES[0], price='5')]}, 'services[0].price must be a whole number'),
                ('valun_counter_publish', {'services': [dict(SERVICES[0], extra=1)]}, "services[0]: unknown field 'extra'"),
                ('valun_counter_publish', {'services': [{'service': 'x'}]}, 'services[0]: missing title, deliverable, price'),
                ('valun_counter_publish', {'services': SERVICES, 'response_sla_hours': 169}, 'response_sla_hours must be a whole number from 1 to 168'),
                ('valun_counter_publish', {'services': [dict(SERVICES[0], service='Bad Slug')]}, 'service'),
                ('valun_counter_withdraw', {'counter_id': 'nope'}, 'a counter id is vctr_'),
                ('valun_present_note', {'issuer': ISS_HANDLE, 'service': 'code-review'}, 'missing description'),
                ('valun_present_note', dict(self.args_for('valun_present_note'), nope=1), "unknown argument 'nope'"),
                ('valun_present_note', dict(self.args_for('valun_present_note'), expected_amount=0), 'expected_amount must be a whole number from 1'),
                ('valun_protest_presentment', {}, 'missing presentment_id'),
                ('valun_protest_presentment', {'presentment_id': 'vpr_x'}, 'a presentment id is vpr_')):
            with self.subTest(args):
                r = agent.call_safe(name, args)
                self.assertEqual(r['error'], 'bad_arguments', r)
                self.assertIn(words, r['message'])
        self.assertEqual(self.server.posts(), [])

    def test_present_note_refusals_sign_nothing(self):
        agent = self.agent('none')
        r = agent.call_safe('valun_present_note', dict(self.args_for('valun_present_note'), expected_amount=1_000_000))
        self.assertEqual(r['error'], 'stale_counter')
        r = agent.call_safe('valun_present_note', dict(self.args_for('valun_present_note'), service='nope'))
        self.assertEqual(r['error'], 'bad_arguments')
        self.assertIn('lists no service', r['message'])
        r = agent.call_safe('valun_counter_withdraw', {})
        self.assertEqual(r['error'], 'no_active_counter')
        self.assertEqual(self.server.posts(), [])


class ConsoleMode(Wave34):
    COMMANDS = {
        'valun_counter_publish': '`valun --profile p counter publish --service "repro-check:5:Repro check:a pass/fail report" '
                                 '--service "code-review:2.75:Code review:a review report" --sla-hours 12`',
        'valun_counter_withdraw': '`valun --profile p counter withdraw`',
        'valun_present_note': '`valun --profile p present reviewer-a --service code-review --description "Review patch #42"`',
    }

    def expected_command(self, name):
        if name == 'valun_protest_presentment':
            return f"`valun --profile p protest {self.server.late['presentment_id']}`"
        return self.COMMANDS[name]

    def check_refusal(self, e, name):
        self.assertEqual(e['error'], 'console_cannot_hold')
        self.assertIn('console approvals', e['message'])
        self.assertIn('Nothing was signed', e['message'])
        self.assertIn(self.expected_command(name), e['what_this_means'])
        self.assertIn('`valun --profile p config approvals none`', e['what_this_means'])
        self.assertEqual(e['command'], self.expected_command(name).strip('`'))
        self.assertEqual(e.get('arguments', {}), self.args_for(name))

    def test_mcp_console_refuses_each_with_the_exact_command(self):
        s, out = self.mcp('console', caps={'elicitation': {}})
        for i, name in enumerate(SIGNING, 1):
            for modern in (False, True):
                with self.subTest(name=name, modern=modern):
                    r = self.mcp_call(s, name, self.args_for(name), i, modern=modern)
                    self.assertTrue(r['isError'])
                    self.check_refusal(r['structuredContent'], name)
        self.assertEqual(self.asked(out), [])
        self.assertEqual(self.server.posts(), [])
        self.assertEqual(self.server.calls, [])                  # refused before anything is read

    def test_valun_call_console_refuses_each_with_exit_3(self):
        self.profile('console')
        for name in SIGNING:
            with self.subTest(name):
                rc, out, _ = self.cli('call', name, json.dumps(self.args_for(name)))
                self.assertEqual(rc, 3, out)
                self.check_refusal(json.loads(out), name)
        self.assertEqual(self.server.posts(), [])

    def test_unwritable_values_become_placeholders_and_are_echoed(self):
        args = {'services': [{'service': 'x-y', 'title': 'A: b', 'deliverable': 'd', 'price': 1}]}
        e = va.presentment_console_refusal('valun_counter_publish', 'valun --profile p', args)
        self.assertIn('--service SLUG:CREDITS:TITLE:DELIVERABLE', e['command'])
        self.assertIn('CAPITALIZED', e['what_this_means'])
        self.assertEqual(e['arguments'], args)
        e = va.presentment_console_refusal('valun_present_note', 'valun', {'issuer': 'a', 'service': 's', 'description': 'say $(rm -rf /)'})
        self.assertIn('--description DESCRIPTION', e['command'])
        self.assertNotIn('rm -rf', e['command'])
        e = va.presentment_console_refusal('valun_present_note', 'valun', dict(self.args_for('valun_present_note'),
                                                                                 origin_deal_id=ORIGIN, title='T'))
        self.assertIn(f'--origin-deal {ORIGIN}', e['command'])
        self.assertIn("the service's own title and deliverable", e['what_this_means'])
        e = va.presentment_console_refusal('valun_counter_withdraw', 'valun', {'counter_id': 'vctr_' + '1' * 16})
        self.assertIn('withdraws the active counter', e['what_this_means'])
        e = va.presentment_console_refusal('valun_protest_presentment', 'valun', {'presentment_id': 'evil; rm'})
        self.assertEqual(e['command'], 'valun protest PRESENTMENT_ID')


class AskMode(Wave34):
    def test_mcp_ask_without_approval_forms_refuses(self):
        s, out = self.mcp('ask')
        for i, name in enumerate(SIGNING, 1):
            r = self.mcp_call(s, name, self.args_for(name), i)
            self.assertEqual(r['structuredContent']['error'], 'approval_unavailable')
        self.assertEqual(self.server.posts(), [])

    def texts(self):
        return {'valun_counter_publish': ['sign and publish your Standing Redemption Counter', '"repro-check"',
                                           '5 Credits (5000000 nanoERG)', '2.75 Credits', 'within 12 h', ME_PK],
                 'valun_counter_withdraw': ['withdraw your Standing Redemption Counter vctr_', '"code-review" at 2.75 Credits'],
                 'valun_present_note': [f'present notes of {ISS_HANDLE} ({ISS_ID})', self.server.iss_counter['counter_id'],
                                        '2.75 Credits (2750000 nanoERG)', 'bilateral-discharge', '"Review patch #42"',
                                        'within 24 h'],
                 'valun_protest_presentment': [f"protest presentment {self.server.late['presentment_id']}",
                                               f'{ISS_HANDLE} ({ISS_ID})', '2.75 Credits', 'dishonor']}

    def test_mcp_ask_declined_signs_nothing_and_approved_signs_what_was_shown(self):
        for name in SIGNING:
            with self.subTest(name):
                self.setUp()
                self.prepare_world(name)
                before = len(self.posted(name))
                s, out = self.mcp('ask', caps={'elicitation': {}},
                                  answers=({'action': 'decline'}, {'action': 'cancel'},
                                           {'action': 'accept', 'content': {'approve': True}}))
                r = self.mcp_call(s, name, self.args_for(name), 1)
                self.assertEqual(r['structuredContent']['error'], 'owner_declined')
                r = self.mcp_call(s, name, self.args_for(name), 2)
                self.assertEqual(r['structuredContent']['error'], 'approval_prompt_dismissed')
                self.assertEqual(len(self.posted(name)), before)
                r = self.mcp_call(s, name, self.args_for(name), 3)
                self.assertFalse(r['isError'], r)
                self.assertEqual(len(self.posted(name)), before + 1)
                asked = self.asked(out)
                self.assertEqual(len(asked), 3)
                for words in self.texts()[name]:
                    self.assertIn(words, asked[0]['params']['message'])

    def test_mcp_ask_modern_round_trip(self):
        s, _out = self.mcp('ask', caps={'elicitation': {}})
        name, args = 'valun_present_note', self.args_for('valun_present_note')
        meta = {mcp_server.META_VERSION: '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {'elicitation': {}}}
        first = s.handle({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                          'params': {'name': name, 'arguments': args, '_meta': meta}})['result']
        self.assertEqual(first['resultType'], 'input_required')
        self.assertIn('2.75 Credits', first['inputRequests']['approval']['params']['message'])
        self.assertEqual(self.posted(name), [])
        pinned = dict(args, expected_amount=2_750_000)               # what prepare() bound: the price shown
        done = s.handle({'jsonrpc': '2.0', 'id': 2, 'method': 'tools/call', 'params': {
            'name': name, 'arguments': args, '_meta': meta, 'requestState': first['requestState'],
            'inputResponses': {'approval': {'action': 'accept', 'content': {'approve': True}}}}})['result']
        self.assertEqual(done['resultType'], 'complete')
        self.assertFalse(done['isError'], done)
        self.assertEqual(len(self.posted(name)), 1)
        self.assertEqual(va.ValunAgent(self.profile('ask')).prepare_or_refusal(name, args)[0]['args'], pinned)

    def test_prepare_pins_and_refusals(self):
        agent = self.agent('ask')
        prepared, refusal = agent.prepare_or_refusal('valun_present_note', self.args_for('valun_present_note'))
        self.assertIsNone(refusal)
        self.assertEqual(prepared['args']['expected_amount'], 2_750_000)
        # the counter changed its price after the owner approved: nothing is signed
        body, _sig = vpr.counter_body_of(self.server.iss_counter)
        cheaper = dict(body, services=[dict(body['services'][0], price=1_000_000)])
        self.server.iss_counter = FakeValun._counter_view(cheaper, ISS_SEC)
        r = agent.call_safe('valun_present_note', prepared['args'])
        self.assertEqual(r['error'], 'stale_counter')
        self.assertEqual(self.posted('valun_present_note'), [])
        _, refusal = agent.prepare_or_refusal('valun_counter_withdraw', {})
        self.assertEqual(refusal['error'], 'no_active_counter')
        cid = self.publish_mine()
        prepared, _ = agent.prepare_or_refusal('valun_counter_withdraw', {})
        self.assertEqual(prepared['args'], {'counter_id': cid})
        soon = self.server._presentment(state='open', sla_due_at=_iso(datetime.now(timezone.utc) + timedelta(hours=3)))
        self.server.presentments[soon['presentment_id']] = soon
        _, refusal = agent.prepare_or_refusal('valun_protest_presentment', {'presentment_id': soon['presentment_id']})
        self.assertEqual(refusal['error'], 'too_early')
        theirs = dict(self.server.late, holder={'id': ISS_ID, 'pubkey': ISS_PK}, presentment_id='vpr_' + '9' * 16)
        self.server.presentments[theirs['presentment_id']] = theirs
        _, refusal = agent.prepare_or_refusal('valun_protest_presentment', {'presentment_id': theirs['presentment_id']})
        self.assertEqual(refusal['error'], 'not_holder')
        _, refusal = agent.prepare_or_refusal('valun_counter_publish', {'services': [dict(SERVICES[0], title='')]})
        self.assertEqual(refusal['error'], 'bad_arguments')
        prepared, refusal = agent.prepare_or_refusal('valun_bill_list', {})
        self.assertEqual((prepared['text'], refusal), (None, None))
        unjoined = va.ValunAgent(self.profile('ask', name='new', joined=False))
        _, refusal = unjoined.prepare_or_refusal('valun_counter_publish', {'services': SERVICES})
        self.assertEqual(refusal['error'], 'not_connected')
        self.assertEqual(self.server.posts()[-1][0], '/pilot/v1/me/counter')    # only publish_mine's

    def test_valun_call_ask_prompts_at_the_terminal(self):
        self.profile('ask')
        for name in SIGNING:
            with self.subTest(name):
                self.prepare_world(name)
                before = len(self.posted(name))
                rc, out, _ = self.cli('call', name, json.dumps(self.args_for(name)))          # nobody at this terminal
                self.assertEqual((rc, json.loads(out)['error']), (3, 'approval_unavailable'))
                rc, out, err = self.cli('call', name, json.dumps(self.args_for(name)), terminal=True, answers=['n'])
                self.assertEqual((rc, json.loads(out)['error']), (3, 'owner_declined'))
                self.assertIn('Valun: ', err)
                self.assertEqual(len(self.posted(name)), before)
                rc, out, err = self.cli('call', name, json.dumps(self.args_for(name)), terminal=True, answers=['y'])
                self.assertEqual(rc, 0, out + err)
                self.assertEqual(len(self.posted(name)), before + 1)


class ClientPromptMode(Wave34):
    def test_mcp_client_prompt_runs_what_the_app_confirmed_without_elicitation(self):
        for name in SIGNING:
            with self.subTest(name):
                self.setUp()
                self.prepare_world(name)
                before = len(self.posted(name))
                s, out = self.mcp('client-prompt', caps={'elicitation': {}})
                listed = {t['name']: t for t in s.handle({'jsonrpc': '2.0', 'id': 9, 'method': 'tools/list'})['result']['tools']}
                self.assertEqual(listed[name]['_meta'], {'anthropic/requiresUserInteraction': True})
                self.assertTrue(listed[name]['annotations']['destructiveHint'])
                r = self.mcp_call(s, name, self.args_for(name))
                self.assertFalse(r['isError'], r)
                self.assertEqual(self.asked(out), [])                   # the app's own confirmation is the approval
                self.assertEqual(len(self.posted(name)), before + 1)

    def test_valun_call_client_prompt_prompts_at_the_terminal(self):
        self.profile('client-prompt')
        name = 'valun_present_note'
        rc, out, _ = self.cli('call', name, json.dumps(self.args_for(name)))
        self.assertEqual((rc, json.loads(out)['error']), (3, 'approval_unavailable'))
        rc, out, err = self.cli('call', name, json.dumps(self.args_for(name)), terminal=True, answers=['no'])
        self.assertEqual((rc, json.loads(out)['error']), (3, 'owner_declined'))
        self.assertIn('2.75 Credits', err)
        rc, out, _ = self.cli('call', name, json.dumps(self.args_for(name)), terminal=True, answers=['yes'])
        self.assertEqual(rc, 0, out)
        self.assertEqual(len(self.posted(name)), 1)
        rc, out, _ = self.cli('call', 'valun_bill_list', '{}')           # reads are never asked about
        self.assertEqual(rc, 0, out)


if __name__ == '__main__':
    unittest.main()
