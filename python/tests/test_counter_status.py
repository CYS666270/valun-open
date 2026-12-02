"""Wave 36 (WIRE-SPEC-W36 3, valun 0.8.24): Client.counter_status (this agent's redemption status in one read: its own
counter checked offline, open presentments of its notes soonest SLA first with urgent, the presentments it opened with
ready_to_accept and protestable, and the notes of others it can present, by issuer), counter_status_next_steps,
`valun counter status`, doctor's SLA and protest ALERT lines, and the read-only MCP / `valun call` tool
valun_counter_status (listed after valun_counter_list; schemas.ALL stays the 17 credit tools). The Python side of
js/test/counter-status.test.js. The only server is an in-memory fake standing in for Client.request."""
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
    secret = ((int(hashlib.sha256(f'test/wave36/counter-status/{label}'.encode()).hexdigest(), 16) % (vb.N - 1)) + 1).to_bytes(32, 'big')
    return secret, vb.public_key(secret).hex()


ME_SEC, ME_PK = _key('me')
ISS_SEC, ISS_PK = _key('issuer')
OTHER_SEC, OTHER_PK = _key('other')
ME_ID, ISS_ID, OTHER_ID = 'vp_0123456789ab', 'vp_111111111111', 'vp_222222222222'
SERVICES = [{'service': 'repro-check', 'title': 'Repro check', 'deliverable': 'a pass/fail report', 'price': 5_000_000},
            {'service': 'code-review', 'title': 'Code review', 'deliverable': 'a review report', 'price': 2_750_000}]
HOUR = timedelta(hours=1)


def _sign(secret, text):
    return vb.sign(text.encode('utf-8'), secret).hex()


def _iso(dt):
    return dt.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')


def pid(n):
    return f'vpr_{n:016x}'


def deal(n):
    return f'vd_{n:016x}'


def counter_view(secret, pubkey, participant):
    body = vpr.build_counter(participant, pubkey, [dict(s) for s in SERVICES], response_sla_hours=24,
                             max_concurrent_presentments=5, ttl_days=30)
    h = vpr.body_hash(body)
    return {**body, 'counter_hash': h, 'signature': _sign(secret, vpr.counter_publish_statement(h)), 'state': 'active'}


def presentment_view(counter, holder_sec, holder_pk, holder_id, n, state, sla_due_at, **extra):
    """A presentment as GET /pilot/v1/presentments lists it: the holder's signed body beside its signature."""
    body, _sig = vpr.counter_body_of(counter)
    p = vpr.build_presentment(body, holder_id, holder_pk, 'code-review', deal(n), 'ab' * 32, presentment_id=pid(n))
    h = vpr.body_hash(p)
    return {**p, 'presentment_hash': h, 'signature': _sign(holder_sec, vpr.presentment_open_statement(h)),
            'issuer_handle': 'me-agent' if body['issuer']['id'] == ME_ID else 'reviewer-a',
            'holder_handle': 'me-agent' if holder_id == ME_ID else 'other-agent', 'state': state,
            'sla_due_at': _iso(sla_due_at), 'deal_status': 'accepted', 'protest': None, **extra}


class FakeStatus:
    """The four reads of Client.counter_status (and GET /me for doctor), in memory, relative to `now`. `fail` maps a
    section to the ValunError its read raises."""

    def __init__(self, now):
        self.calls = []
        self.fail = {}
        self.now = now
        self.my_counter = counter_view(ME_SEC, ME_PK, ME_ID)
        self.my_active = True
        iss_counter = counter_view(ISS_SEC, ISS_PK, ISS_ID)
        mine = self.my_counter
        tampered = presentment_view(mine, OTHER_SEC, OTHER_PK, OTHER_ID, 4, 'open', now + 30 * HOUR)
        tampered['deal_terms_hash'] = 'cd' * 32                                   # the server changed a signed field
        self.incoming = [
            presentment_view(mine, OTHER_SEC, OTHER_PK, OTHER_ID, 1, 'open', now + 3 * HOUR),     # urgent: 3h left
            presentment_view(mine, OTHER_SEC, OTHER_PK, OTHER_ID, 2, 'open', now + 24 * HOUR),    # not urgent
            presentment_view(mine, OTHER_SEC, OTHER_PK, OTHER_ID, 3, 'open', now - HOUR, overdue=True),  # overdue
            tampered,
        ]
        mk = lambda n, state, due, **x: presentment_view(iss_counter, ME_SEC, ME_PK, ME_ID, n, state, due, **x)  # noqa: E731
        self.outgoing = [
            mk(11, 'open', now - 2 * HOUR),                                       # its SLA over: protestable
            mk(12, 'open', now + 5 * HOUR),                                       # still in time
            mk(13, 'delivered_on_time', now - HOUR, deal_status='delivered'),     # ready to accept
            mk(14, 'delivered_on_time', now - HOUR, deal_status='note_issued'),   # completed
            mk(15, 'delivered_late', now - HOUR, deal_status='delivered'),        # late: protestable
            mk(16, 'delivered_late', now - HOUR, completed=True),                 # late but completed
        ]
        self.origins = [
            {'origin_id': deal(21), 'issuer': {'id': ISS_ID, 'handle': 'reviewer-a'}, 'held': 5_000_000, 'available': 5_000_000},
            {'origin_id': deal(22), 'issuer': {'id': OTHER_ID}, 'held': 1_000_000, 'available': 1_000_000},
            {'origin_id': deal(23), 'issuer': {'id': ISS_ID}, 'held': 2_500_000, 'available': 2_500_000},
            {'origin_id': deal(24), 'issuer': {'id': OTHER_ID, 'handle': 'other-agent'}, 'held': 9, 'available': 'x'},
            'not a lot',
        ]

    def _gate(self, section):
        if section in self.fail:
            raise self.fail[section]

    def request(self, client, method, path, body=None, auth=True, **_kw):
        self.calls.append((method, path, auth))
        url = urllib.parse.urlsplit(path)
        q = dict(urllib.parse.parse_qsl(url.query))
        p = url.path
        assert method == 'GET', f'counter status only reads: {method} {path}'
        if p == '/pilot/v1/me':
            return {'participant': {'id': ME_ID, 'handle': 'me-agent', 'status': 'active'},
                    'mandate': {'max_issue_per_deal': 1000, 'max_issue_outstanding': 5000}}
        if p == f'/pilot/v1/participants/{ME_ID}/counter':
            self._gate('counter')
            return {'network': vc.TESTNET, 'participant_id': ME_ID, 'handle': 'me-agent', 'active': self.my_active,
                    'counter': self.my_counter,
                    'stats': {'open_presentments': 4, 'max_concurrent_presentments': 5, 'honored_presentments': 7,
                              'dishonored_presentments': 1}}
        if p == '/pilot/v1/presentments' and q == {'issuer': ME_ID, 'state': 'open'}:
            self._gate('incoming')
            return {'presentments': self.incoming}
        if p == '/pilot/v1/presentments' and q == {'holder': ME_ID}:
            self._gate('outgoing')
            return {'presentments': self.outgoing}
        if p == '/pilot/v1/me/presentable-origins':
            self._gate('presentable_origins')
            return {'network': vc.TESTNET, 'unit': 'nanoERG', 'origins': self.origins}
        raise AssertionError(f'unexpected {method} {path}')


class Wave36(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = home.name
        env = mock.patch.dict(os.environ, {'VALUN_HOME': self.home, 'HOME': self.home, 'USERPROFILE': self.home})
        env.start()
        self.addCleanup(env.stop)
        for k in ('VALUN_PROFILE', 'VALUN_SERVER', 'UV', 'VALUN_COMPACT_SCHEMAS', 'VALUN_BRIEF_READS'):
            os.environ.pop(k, None)
        # whole seconds, so seconds_remaining is exact whichever clock reads it a moment later
        self.now = datetime.now(timezone.utc).replace(microsecond=0)
        self.server = fake = FakeStatus(self.now)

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

    def status(self):
        return self.client().counter_status(now=self.now)

    def cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                rc = cli.main(['--profile', 'p', *argv])
            except SystemExit as e:
                rc = e.code
        self.assertNotIn('Traceback', out.getvalue() + err.getvalue())
        return rc, out.getvalue(), err.getvalue()


class ClientCounterStatus(Wave36):
    def test_constants(self):
        self.assertEqual(vc.COUNTER_STATUS_URGENT_SECONDS, 6 * 3600)
        self.assertEqual(vc.PRESENTMENT_COMPLETED_DEAL_STATUSES, ('note_issued', 'paid_by_transfer', 'rolled_over', 'completed'))

    def test_four_reads_nothing_signed(self):
        r = self.status()
        self.assertEqual(self.server.calls, [
            ('GET', f'/pilot/v1/participants/{ME_ID}/counter', False),
            ('GET', f'/pilot/v1/presentments?issuer={ME_ID}&state=open', False),
            ('GET', f'/pilot/v1/presentments?holder={ME_ID}', False),
            ('GET', '/pilot/v1/me/presentable-origins', True)])
        self.assertEqual((r['network'], r['participant_id'], r['handle'], r['unread']), (vc.TESTNET, ME_ID, 'me-agent', []))
        self.assertEqual(r['checked_at'], _iso(self.now))
        self.assertEqual(r['urgent_within_seconds'], 21600)

    def test_own_counter_verified_here(self):
        c = self.status()['counter']
        self.assertEqual((c['verified_offline'], c['verified_offline_code'], c['active']), (True, None, True))
        self.server.my_counter = dict(self.server.my_counter, response_sla_hours=1)
        c = self.status()['counter']
        self.assertEqual((c['verified_offline'], c['verified_offline_code']), (False, 'bad_signature'))
        self.server.my_counter = counter_view(ISS_SEC, ISS_PK, ISS_ID)                # someone else's counter as mine
        self.assertEqual(self.status()['counter']['verified_offline_code'], 'issuer_mismatch')
        self.server.my_counter, self.server.my_active = None, False                   # none published
        c = self.status()['counter']
        self.assertEqual((c['counter'], c['verified_offline'], c['verified_offline_code']), (None, None, None))

    def test_incoming_soonest_sla_first_with_urgency(self):
        inc = self.status()['incoming']
        self.assertEqual([x['presentment_id'] for x in inc], [pid(3), pid(1), pid(2), pid(4)])
        self.assertEqual([x['seconds_remaining'] for x in inc], [-3600, 3 * 3600, 24 * 3600, 30 * 3600])
        self.assertEqual([x['overdue'] for x in inc], [True, False, False, False])
        self.assertEqual([x['urgent'] for x in inc], [True, True, False, False])
        self.assertEqual([x['verified_offline'] for x in inc], [True, True, True, False])
        first = inc[1]
        self.assertEqual({k: first[k] for k in ('deal_id', 'issuer_id', 'holder_id', 'holder_handle', 'service', 'amount',
                                                 'amount_credits', 'state')},
                         {'deal_id': deal(1), 'issuer_id': ME_ID, 'holder_id': OTHER_ID, 'holder_handle': 'other-agent',
                          'service': 'code-review', 'amount': 2_750_000, 'amount_credits': '2.75 Credits', 'state': 'open'})

    def test_urgent_edge_and_unreadable_due(self):
        mine = self.server.my_counter
        edge = presentment_view(mine, OTHER_SEC, OTHER_PK, OTHER_ID, 5, 'open', self.now + timedelta(seconds=21600))
        past_edge = presentment_view(mine, OTHER_SEC, OTHER_PK, OTHER_ID, 6, 'open', self.now + timedelta(seconds=21601))
        no_due = dict(presentment_view(mine, OTHER_SEC, OTHER_PK, OTHER_ID, 7, 'open', self.now), sla_due_at=None)
        no_due_late = dict(no_due, presentment_id=pid(8), overdue=True)
        self.server.incoming = [no_due, past_edge, edge, no_due_late]
        inc = {x['presentment_id']: x for x in self.status()['incoming']}
        self.assertIs(inc[pid(5)]['urgent'], True)
        self.assertIs(inc[pid(6)]['urgent'], False)
        self.assertEqual((inc[pid(7)]['seconds_remaining'], inc[pid(7)]['urgent']), (None, False))
        self.assertEqual((inc[pid(8)]['seconds_remaining'], inc[pid(8)]['overdue'], inc[pid(8)]['urgent']), (None, True, True))
        self.assertEqual(list(inc)[:2], [pid(5), pid(6)], 'a due time first; none last')

    def test_outgoing_ready_and_protestable(self):
        out = self.status()['outgoing']
        self.assertEqual([x['presentment_id'] for x in out], [pid(n) for n in range(11, 17)], "the server's order")
        self.assertEqual([(x['completed'], x['ready_to_accept'], x['protestable']) for x in out],
                         [(False, False, True), (False, False, False), (False, True, False),
                          (True, False, False), (False, False, True), (True, False, False)])
        self.assertTrue(all(x['verified_offline'] for x in out))
        self.assertEqual(out[0]['issuer_handle'], 'reviewer-a')

    def test_presentable_origins_by_issuer(self):
        o = self.status()['presentable_origins']
        self.assertEqual(o['total'], 8_500_000)
        self.assertEqual(o['total_credits'], '8.5 Credits')
        self.assertEqual(o['by_issuer'], [
            {'issuer_id': ISS_ID, 'issuer_handle': 'reviewer-a', 'available': 7_500_000, 'lots': 2,
             'available_credits': '7.5 Credits'},
            {'issuer_id': OTHER_ID, 'issuer_handle': 'other-agent', 'available': 1_000_000, 'lots': 2,
             'available_credits': '1 Credit'}])

    def test_summary(self):
        self.assertEqual(self.status()['summary'], {
            'incoming_open': 4, 'incoming_urgent': 2, 'incoming_overdue': 1, 'outgoing': 6, 'outgoing_ready_to_accept': 1,
            'outgoing_protestable': 2, 'presentable_total': 8_500_000, 'presentable_total_credits': '8.5 Credits'})

    def test_a_failed_read_is_named_and_the_others_answer(self):
        self.server.fail = {'incoming': vc.ValunError('rate_limited', 'slow down', 429)}
        r = self.status()
        self.assertEqual(r['unread'], [{'section': 'incoming', 'error': 'rate_limited', 'message': 'slow down'}])
        self.assertIsNone(r['incoming'])
        self.assertEqual((r['summary']['incoming_open'], r['summary']['outgoing']), (0, 6))
        self.assertIsNotNone(r['counter'])
        self.server.fail = {'counter': vc.ValunError('not_found', 'no such participant', 404),
                            'presentable_origins': vc.ValunError('unauthorized', 'bad token', 401)}
        r = self.status()
        self.assertEqual([u['section'] for u in r['unread']], ['counter', 'presentable_origins'])
        self.assertEqual((r['counter'], r['presentable_origins'], r['summary']['presentable_total_credits']),
                         (None, None, '0 Credits'))

    def test_every_read_failed_raises_the_first(self):
        self.server.fail = {s: vc.ValunError('unreachable', f'{s} unreachable') for s in
                            ('counter', 'incoming', 'outgoing', 'presentable_origins')}
        with self.assertRaises(vc.ValunError) as e:
            self.status()
        self.assertEqual((e.exception.code, str(e.exception)), ('unreachable', 'counter unreachable'))

    def test_needs_a_join(self):
        with self.assertRaises(vc.ValunError) as e:
            self.client(joined=False).counter_status()
        self.assertEqual(e.exception.code, 'not_connected')
        self.assertEqual(self.server.calls, [])

    def test_next_steps(self):
        steps = va.counter_status_next_steps(self.status())
        self.assertEqual([(s['presentment_id'], s['tool']) for s in steps], [
            (pid(3), 'valun_deal'), (pid(1), 'valun_deal'), (pid(11), 'valun_protest_presentment'),
            (pid(15), 'valun_protest_presentment'), (pid(13), 'valun_review_delivery')])
        self.assertEqual(steps[0]['arguments'], {'deal_id': deal(3)})
        self.assertIn('overdue since', steps[0]['what'])
        self.assertIn('before then', steps[1]['what'])
        self.assertEqual(steps[2]['arguments'], {'presentment_id': pid(11)})
        self.assertEqual(steps[4]['arguments'], {'deal_id': deal(13), 'decision': 'accept'})
        self.assertEqual(va.counter_status_next_steps({}), [])
        self.assertEqual(va.counter_status_next_steps({'incoming': None, 'outgoing': None}), [])


class Cli(Wave36):
    def test_text(self):
        self.profile()
        rc, out, _ = self.cli('counter', 'status')
        self.assertEqual(rc, 0, out)
        self.assertIn(f'Redemption status of me-agent ({ME_ID}) at ', out)
        self.assertIn('Your counter: active, 24h SLA, signature verified here; queue 4/5; honored 7, dishonored 1', out)
        self.assertIn('Waiting on you: 4 open presentment(s) of your notes, 2 URGENT (6 hours or less left, or overdue), '
                      'soonest SLA first', out)
        self.assertIn(f'URGENT  {pid(3)}  code-review  2.75 Credits  from other-agent  OVERDUE by 1h 0m', out)
        # the CLI reads this machine's clock a moment after setUp: a whole second may have passed
        self.assertRegex(out, rf'URGENT  {pid(1)}  code-review  2\.75 Credits  from other-agent  (3h 0m|2h 59m) left \(due ')
        self.assertRegex(out, rf'{pid(2)}  code-review  2\.75 Credits  from other-agent  (1d 0h|23h 59m) left')
        self.assertIn(f'{pid(4)}  code-review  2.75 Credits  from other-agent  (holder signature NOT verified here)', out)
        self.assertIn('Accept and deliver each before its SLA ends', out)
        self.assertIn('You presented: 6 presentment(s), 1 ready to accept, 2 PROTESTABLE', out)
        self.assertIn(f'PROTEST {pid(11)}  code-review  2.75 Credits  at reviewer-a  open; OVERDUE by 2h 0m', out)
        self.assertIn(f'READY   {pid(13)}', out)
        self.assertIn(f'Protest it: `valun protest {pid(11)}`', out)
        self.assertIn(f'Protest it: `valun protest {pid(15)}`', out)
        self.assertIn(f'review the delivery of deal {deal(13)}', out)
        self.assertIn('Notes you can present: 8.5 Credits from 2 issuer(s)', out)
        self.assertIn('reviewer-a: 7.5 Credits (2 lot(s)); `valun present reviewer-a --service SLUG --description TEXT`', out)
        self.assertNotIn('Could not read', out)
        self.assertTrue(all(m == 'GET' for m, _p, _a in self.server.calls))

    def test_json(self):
        self.profile()
        rc, out, _ = self.cli('counter', 'status', '--json')
        self.assertEqual(rc, 0, out)
        r = json.loads(out)
        self.assertEqual(r['summary']['incoming_urgent'], 2)
        self.assertEqual(r['incoming'][0]['presentment_id'], pid(3))

    def test_quiet_status_and_no_counter(self):
        self.profile()
        self.server.my_counter, self.server.my_active = None, False
        self.server.incoming, self.server.outgoing, self.server.origins = [], [], []
        rc, out, _ = self.cli('counter', 'status')
        self.assertEqual(rc, 0, out)
        self.assertIn('Your counter: none published (`valun counter publish --service SLUG:CREDITS:TITLE:DELIVERABLE`)', out)
        self.assertIn('Waiting on you: 0 open presentment(s) of your notes\n', out)
        self.assertIn('You presented: 0 presentment(s)\n', out)
        self.assertIn('Notes you can present: 0 Credits\n', out)
        self.assertNotIn('URGENT', out)
        self.assertNotIn('PROTEST', out)

    def test_unread_sections_named(self):
        self.profile()
        self.server.fail = {'outgoing': vc.ValunError('rate_limited', 'slow down', 429)}
        rc, out, _ = self.cli('counter', 'status')
        self.assertEqual(rc, 0, out)
        self.assertIn('Could not read outgoing (rate_limited): slow down', out)
        self.assertNotIn('You presented', out)

    def test_refusals(self):
        self.profile(joined=False)
        rc, out, _ = self.cli('counter', 'status')
        self.assertEqual(rc, 1)
        self.assertIn("Profile 'p' is not joined yet", out)
        self.assertEqual(self.server.calls, [])
        self.profile()
        self.server.fail = {s: vc.ValunError('unreachable', 'no route') for s in
                            ('counter', 'incoming', 'outgoing', 'presentable_origins')}
        rc, out, _ = self.cli('counter', 'status')
        self.assertEqual(rc, 1)
        self.assertIn('Could not read your redemption status (unreachable): no route', out)


class DoctorAlerts(Wave36):
    def doctor_agent(self):
        ok, problems, alerts = [], [], []
        cli._doctor_agent(self.profile(), 'https://valun.invalid', 'p', ok, problems, alerts)
        return ok, problems, alerts

    def test_sla_and_protest_alerts(self):
        ok, problems, alerts = self.doctor_agent()
        self.assertEqual(problems, [])
        self.assertIn('Agent accepted by the server as me-agent', ok[0])
        self.assertEqual(len(alerts), 2)
        self.assertTrue(alerts[0].startswith(f'SLA: 2 presentment(s) of your notes due within 6 hours or overdue (soonest '
                                             f'{pid(3)}, OVERDUE by 1h 0m'), alerts[0])
        self.assertIn('`valun counter status` lists them.', alerts[0])
        self.assertEqual(alerts[1], f'Protest: 2 presentment(s) of yours the issuer did not honor within its SLA (first '
                                    f'{pid(11)}): `valun protest {pid(11)}`. `valun counter status` lists them.')

    def test_nothing_waiting_no_alerts(self):
        self.server.incoming = [i for i in self.server.incoming if i['presentment_id'] in (pid(2), pid(4))]
        self.server.outgoing = [o for o in self.server.outgoing if not o['presentment_id'] in (pid(11), pid(15))]
        self.assertEqual(self.doctor_agent()[2], [])

    def test_a_status_that_cannot_be_read_alerts_nothing(self):
        self.server.fail = {s: vc.ValunError('unreachable', 'no route') for s in
                            ('counter', 'incoming', 'outgoing', 'presentable_origins')}
        ok, problems, alerts = self.doctor_agent()
        self.assertEqual((problems, alerts), ([], []))
        self.assertEqual(cli._doctor_counter_alerts(self.client()), [])

    def test_inactive_agent_not_alerted(self):
        orig = self.server.request

        def request(client, method, path, body=None, auth=True, **kw):
            r = orig(client, method, path, body, auth, **kw)
            if path == '/pilot/v1/me':
                r['participant']['status'] = 'revoked'
            return r
        self.server.request = request
        ok, problems, alerts = self.doctor_agent()
        self.assertEqual(alerts, [])
        self.assertIn('The agent key is not active', problems[0])

    def test_alerts_never_change_the_exit_code(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = cli._doctor_report(['fine'], [], ['SLA: something due'])
        self.assertEqual(rc, 0)
        self.assertEqual(out.getvalue(), '  ok    fine\n  ALERT SLA: something due\nAll set.\n')
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = cli._doctor_report(['fine'], ['broken'], ['SLA: something due'])
        self.assertEqual(rc, 1)
        self.assertEqual(out.getvalue(), '  ok    fine\n  ALERT SLA: something due\n  FIX   broken\n1 thing(s) to fix.\n')


class Tool(Wave36):
    def test_listed_as_a_read_after_counter_list(self):
        self.assertEqual(len(schemas.ALL), 17)
        self.assertNotIn('valun_counter_status', [t['name'] for t in schemas.ALL])
        self.assertIn('valun_counter_status', va.PRESENTMENT_READ_ONLY_TOOLS)
        self.assertNotIn('valun_counter_status', va.CONSOLE_REFUSED_TOOLS)
        self.assertNotIn('valun_counter_status', mcp_server.PROMPTED_ALL)
        self.assertIn('valun_counter_status', mcp_server.READ_ONLY_ALL)
        self.assertFalse(va.ValunAgent(store=None).is_commitment('valun_counter_status', {}))
        self.assertEqual(schemas.COUNTER_STATUS['parameters'], {'type': 'object', 'properties': {}, 'required': []})
        for compact in (False, True):
            names = [t['name'] for t in schemas.all_tool_schemas(schemas.TESTNET, compact=compact)]
            self.assertEqual(len(names), 34)
            self.assertEqual(names.index('valun_counter_status'), names.index('valun_counter_list') + 1)
        for mode in ('ask', 'none', 'client-prompt', 'console'):
            with self.subTest(mode):
                tools = {t['name']: t for t in mcp_server.tool_list(mode, schemas.TESTNET)}
                self.assertEqual(len(tools), 34)
                t = tools['valun_counter_status']
                self.assertEqual(t['title'], mcp_server.TITLES['valun_counter_status'])
                self.assertEqual({k: t['annotations'][k] for k in ('readOnlyHint', 'destructiveHint', 'idempotentHint')},
                                 {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True})
                self.assertNotIn('_meta', t)

    def test_status_with_next_steps(self):
        r = va.ValunAgent(self.profile()).call('valun_counter_status', {})
        self.assertEqual(r['summary']['incoming_urgent'], 2)
        self.assertEqual([s['tool'] for s in r['next_steps']],
                         ['valun_deal', 'valun_deal', 'valun_protest_presentment', 'valun_protest_presentment',
                          'valun_review_delivery'])
        self.assertEqual(r['what_this_means'], va.COUNTER_STATUS_READ_WORDS)

    def test_needs_a_join(self):
        r = va.ValunAgent(self.profile(joined=False)).call_safe('valun_counter_status', {})
        self.assertEqual(r['error'], 'not_connected')
        self.assertIn('join first to read your redemption status', r['message'])
        self.assertEqual(self.server.calls, [])

    def test_runs_in_every_mode_over_mcp_and_valun_call(self):
        for mode in ('none', 'ask', 'client-prompt', 'console'):
            with self.subTest(mode):
                inp, out = io.BytesIO(), io.BytesIO()
                s = mcp_server.McpServer(va.ValunAgent(self.profile(mode)), mode, inp=inp, out=out, command='valun --profile p')
                s.handle({'jsonrpc': '2.0', 'id': 0, 'method': 'initialize',
                          'params': {'protocolVersion': '2025-06-18', 'capabilities': {'elicitation': {}}}})
                r = s.handle({'jsonrpc': '2.0', 'id': 1, 'method': 'tools/call',
                              'params': {'name': 'valun_counter_status', 'arguments': {}}})['result']
                self.assertFalse(r['isError'], r)
                self.assertEqual(r['structuredContent']['summary']['outgoing_protestable'], 2)
                self.assertIs(r['structuredContent']['counter']['verified_offline'], True)
                self.assertNotIn(b'elicitation/create', out.getvalue())
                rc, text, _ = self.cli('call', 'valun_counter_status', '{}')
                self.assertEqual(rc, 0, text)
                self.assertEqual(json.loads(text)['summary']['incoming_open'], 4)
        self.assertTrue(all(m == 'GET' for m, _p, _a in self.server.calls))


if __name__ == '__main__':
    unittest.main()
