"""Fix inbox #156: the client's public default, and the configured server only.

The client's default server is the public testnet (https://valun.tech), and a join or enrollment whose server came
from nowhere else went there and named its target only afterwards (the Nov 18 local-readiness audit; CI joined the live
testnet twice). Now:
  - VALUN_REQUIRE_SERVER=1 (true, yes) refuses the default before anything is sent: no socket is opened by join,
    enroll, status, doctor, console, mcp, call, sandbox, card, backer or audit when nothing names a server;
  - a join or enroll whose server comes only from the default names it before it asks or sends anything;
  - an enrollment whose server came only from the default and that never reached it keeps nothing in the profile (no
    server, no pending enrollment), while one that may have arrived keeps its key (#131's recovery);
  - with a configured server (http://127.0.0.1:PORT, a real HTTP server here), join, enroll, doctor, status, console
    --no-open, call and mcp connect to that host and port and to no other, as the socket layer sees it;
  - neither SDK Client has a default to fall back to: one with no server sends nothing (not_configured), and an
    invalid server option is never copied into the profile (#159, as in the JavaScript client).
Offline: every socket this process opens goes through NetGuard; temporary folders, throwaway keys and tokens."""
import contextlib
import http.server
import io
import json
import os
import socket
import sys
import tempfile
import threading
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
sys.path.insert(0, HERE)
from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from test_join_enroll import CODE, OTHER, PID, FakeTestnet  # noqa: E402

DEFAULT = cli.DEFAULT_SERVER
PROXY_VARS = ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy')
NOT_REACHED = vc.ValunError('unreachable', f'cannot reach {DEFAULT}: [Errno 11001] getaddrinfo failed', None,
                            {'cause': 'not_connected', 'transport_error': 'gaierror'})


class NetGuard:
    """Every connection this process opens, as socket.getaddrinfo and socket.socket.connect see it, while it is entered:
    a (host, port) in `allowed` is connected as usual; any other is refused (as a name that does not resolve, or a
    refused connection) and recorded in `others`. `seen`: every (host, port) asked for, in order."""

    def __init__(self, allowed=()):
        self.allowed = {(h, int(p)) for h, p in allowed}
        self.seen, self.others = [], []

    @staticmethod
    def _key(host, port):
        host = host.decode('ascii', 'replace') if isinstance(host, bytes) else host
        try:
            port = int(port) if port is not None else None
        except (TypeError, ValueError):
            pass
        return host, port

    def __enter__(self):
        real_gai, real_connect, guard = socket.getaddrinfo, socket.socket.connect, self

        def getaddrinfo(host, port, *a, **kw):
            key = guard._key(host, port)
            guard.seen.append(key)
            if key not in guard.allowed:
                guard.others.append(key)
                raise socket.gaierror(socket.EAI_NONAME, f'{key} is not the configured server (refused by the test)')
            return real_gai(host, port, *a, **kw)

        def connect(sock, address):
            key = guard._key(*address[:2]) if isinstance(address, tuple) else (address, None)
            if key not in guard.allowed:
                guard.others.append(key)
                raise ConnectionRefusedError(f'{key} is not the configured server (refused by the test)')
            return real_connect(sock, address)
        self._patches = [mock.patch.object(socket, 'getaddrinfo', getaddrinfo),
                         mock.patch.object(socket.socket, 'connect', connect)]
        for p in self._patches:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in reversed(self._patches):
            p.stop()
        return False


class LocalValun:
    """A Valun server on this machine (http://127.0.0.1:PORT): FakeTestnet's join, enroll and read rules over real
    HTTP/1.0, every request logged as 'METHOD /path'."""

    def __init__(self):
        self.net, self.log, self.lock = FakeTestnet(), [], threading.Lock()
        outer = self

        class Handler(http.server.BaseHTTPRequestHandler):
            def route(self, method):
                n = int(self.headers.get('Content-Length') or 0)
                body = json.loads(self.rfile.read(n).decode('utf-8')) if n else None
                auth = self.headers.get('Authorization') or ''
                path = self.path.split('?', 1)[0]
                with outer.lock:
                    outer.log.append(f'{method} {path}')
                    out = outer.net.answer(method, path, body, auth[7:] if auth.startswith('Bearer ') else None)
                    if path == '/pilot/v1/me' and isinstance(out, dict):     # the whole mandate, as the server answers it
                        out['mandate'] = dict({'max_issue_outstanding': 40_000_000}, **out.get('mandate', {}))
                if isinstance(out, vc.ValunError):
                    status, payload = out.status or 400, {'error': out.code, 'message': str(out), **dict(out.extra or {})}
                else:
                    status, payload = 200, out
                data = json.dumps(payload).encode('utf-8')
                self.send_response(status)
                self.send_header('Content-Type', 'application/json; charset=utf-8')
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)

            def do_GET(self):
                self.route('GET')

            def do_POST(self):
                self.route('POST')

            def do_PUT(self):
                self.route('PUT')

            def log_message(self, *a):
                pass

        self.httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), Handler)
        self.httpd.daemon_threads = True
        self.port = self.httpd.server_address[1]
        self.url = f'http://127.0.0.1:{self.port}'
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class Base(unittest.TestCase):
    require = None              # VALUN_REQUIRE_SERVER for the test (None: unset)

    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = home.name
        env = mock.patch.dict(os.environ, {'VALUN_HOME': self.home, 'HOME': self.home, 'USERPROFILE': self.home})
        env.start()
        self.addCleanup(env.stop)
        for k in ('VALUN_PROFILE', 'VALUN_SERVER', 'UV', 'VALUN_ALLOW_PLAIN_HTTP', cli.REQUIRE_SERVER_ENV) + PROXY_VARS:
            os.environ.pop(k, None)
        if self.require is not None:
            os.environ[cli.REQUIRE_SERVER_ENV] = self.require
        for p in (mock.patch.object(vc, 'ENROLL_RETRY_S', (0, 0)), mock.patch.object(vc, 'READ_RETRY_WAITS', (0, 0)),
                  # Windows' system proxy (the registry) is not this test's: the client's own proxy handling is tested
                  # in test_transport
                  mock.patch.object(cli.urllib.request, 'getproxies', lambda: {}),
                  mock.patch.object(vc.urllib.request, 'getproxies', lambda: {})):
            p.start()
            self.addCleanup(p.stop)
        self.opened = []
        browser = mock.patch.object(cli.webbrowser, 'open', lambda url: self.opened.append(url) or True)
        browser.start()
        self.addCleanup(browser.stop)

    def path(self, name):
        return os.path.join(self.home, 'profiles', f'{name}.json')

    def disk(self, name):
        with open(self.path(name), encoding='utf-8') as f:
            return json.load(f)

    def write(self, name, state):
        os.makedirs(os.path.dirname(self.path(name)), exist_ok=True)
        with open(self.path(name), 'w', encoding='utf-8') as f:
            json.dump(state, f)

    def run_cli(self, *argv, stdin='', guard=None):
        """cli.main(argv) as given, its stdin `stdin` (one that is no terminal): (rc, stdout, stderr). Every socket goes
        through `guard` (a NetGuard that allows nothing when none is given)."""
        out, err = io.StringIO(), io.StringIO()
        with contextlib.ExitStack() as stack:
            stack.enter_context(guard if guard is not None else NetGuard())
            stack.enter_context(contextlib.redirect_stdout(out))
            stack.enter_context(contextlib.redirect_stderr(err))
            stack.enter_context(mock.patch.object(sys, 'stdin', io.StringIO(stdin)))
            rc = cli.main(list(argv))
        self.assertNotIn('Traceback', out.getvalue() + err.getvalue())
        return rc, out.getvalue(), err.getvalue()


class RequireServer(Base):
    """VALUN_REQUIRE_SERVER=1: nothing names a server, so every command refuses the default before any socket."""
    require = '1'
    REFUSAL = (f'{cli.REQUIRE_SERVER_ENV} is set, so this client never falls back to its default server ({DEFAULT}), '
               'and nothing names one for this command: pass --server URL, set VALUN_SERVER, or give this profile its own '
               'with `valun --profile p config server URL` (URL: your Valun server, such as http://127.0.0.1:3847). Nothing '
               'was sent.')

    def refused(self, *argv, stdin='', rc=1, where='err'):
        guard = NetGuard()
        got, out, err = self.run_cli('--profile', 'p', *argv, stdin=stdin, guard=guard)
        self.assertEqual(got, rc, (argv, out, err))
        self.assertIn(self.REFUSAL, {'err': err, 'out': out}[where], argv)
        self.assertEqual(guard.seen, [], f'{argv}: no socket before the refusal')
        self.assertNotIn(DEFAULT, out.replace(f'default server ({DEFAULT})', ''), argv)
        return out, err

    def test_join_and_enroll_refuse_before_any_socket_and_write_nothing(self):
        self.refused('join', '--sandbox', '--handle', 'local-one', '--operator', 'Ann', '--approvals', 'none')
        self.refused('enroll', '--participant', PID, '--code-from-stdin', stdin=CODE + '\n')
        self.assertFalse(os.path.exists(self.path('p')), 'no profile was written')
        self.assertEqual([f for f in os.listdir(self.home) if f.startswith('valun-owner-token')], [], 'no owner token file')

    def test_every_command_that_would_reach_the_default_refuses(self):
        for argv in (('console',), ('console', '--no-open'), ('mcp',), ('call', 'valun_status'), ('card', 'sandbox-exact'),
                     ('backer', 'sandbox-exact')):
            self.refused(*argv)
        self.assertEqual(self.opened, [], 'no browser was opened')
        out, _err = self.refused('status', where='out')
        self.assertIn(f'server:           (none: {cli.REQUIRE_SERVER_ENV} refuses the default, and nothing names a server)', out)
        out, _err = self.refused('doctor', where='out')
        self.assertIn(f'  FIX   {self.REFUSAL}', out)
        # audit names the server too, and compares nothing (exit 2, as for any usage error)
        out, _err = self.refused('audit', '--explorer', 'https://api-testnet.ergoplatform.com', rc=2, where='out')

    def test_a_profile_that_is_not_joined_names_its_join_without_reaching_anything(self):
        guard = NetGuard()
        rc, out, _err = self.run_cli('--profile', 'p', 'sandbox', 'tour', '--yes', guard=guard)
        self.assertEqual((rc, guard.seen), (1, []))
        self.assertIn("Profile 'p' is not joined yet; run `valun --profile p join` first.", out)

    def test_any_named_server_satisfies_it(self):
        named = 'https://valun.example'
        for argv, env, state in ((('--server', named), {}, None), ((), {'VALUN_SERVER': named}, None),
                                 ((), {}, {'server': named})):
            if state is not None:
                self.write('p', state)
            with mock.patch.dict(os.environ, env):
                rc, out, err = self.run_cli('--profile', 'p', 'console', '--no-open', *argv)
            self.assertEqual(rc, 0, out + err)
            self.assertIn(f'Owner console: {named}/pilot#owner', out)
            self.assertNotIn(cli.REQUIRE_SERVER_ENV, out + err)

    def test_which_values_opt_in(self):
        for value, required in (('1', True), ('true', True), ('TRUE', True), ('yes', True), (' Yes ', True), ('', False),
                                ('0', False), ('no', False), ('false', False), ('off', False), ('2', False)):
            with mock.patch.dict(os.environ, {cli.REQUIRE_SERVER_ENV: value}):
                self.assertEqual(cli.require_server(), required, repr(value))
                rc, out, err = self.run_cli('--profile', 'p', 'console', '--no-open')
            self.assertEqual(rc, 1 if required else 0, (value, out, err))
            self.assertEqual(f'Owner console: {DEFAULT}/pilot#owner' in out, not required, value)

    def test_the_sdk_clients_have_no_default_to_refuse(self):
        # Neither Client reads VALUN_SERVER or falls back to the default: with no server, nothing is sent at all.
        for env in ({}, {'VALUN_SERVER': DEFAULT}, {cli.REQUIRE_SERVER_ENV: ''}):
            with mock.patch.dict(os.environ, env), NetGuard() as guard:
                for call in (lambda c: c.info(), lambda c: c.me(), lambda c: c.join_sandbox('h-one', 'Ann'),
                             lambda c: c.enroll(PID, CODE)):
                    c = vc.Client(vc.FileStore(self.path('sdk')))
                    with self.assertRaises(vc.ValunError) as e:
                        call(c)
                    self.assertEqual(e.exception.code, 'not_configured')
            self.assertEqual(guard.seen, [], env)
        self.assertFalse(os.path.exists(self.path('sdk')))


class DefaultTargetNamed(Base):
    """A join or enroll whose server comes only from the default says so before it asks or sends anything."""
    LINE = (f'Target server: {DEFAULT} (the default: no --server, profile server or VALUN_SERVER names another). For '
            f'another server, pass --server URL; {cli.REQUIRE_SERVER_ENV}=1 refuses the default instead.')

    def watched(self, *argv, stdin='', answers=None):
        """cli.main with every request refused as not reached, and what stdout held when the first one was made."""
        out, before, sent = io.StringIO(), [], []

        def request(client, method, path, body=None, auth=True, token=None):
            if not before:
                before.append(out.getvalue())
            sent.append((client._server_url(), f'{method} {path}'))
            if answers and f'{method} {path}' in answers:
                return answers[f'{method} {path}']
            raise vc.ValunError('unreachable', f'cannot reach {client._server_url()}: offline here', None,
                                {'cause': 'not_connected', 'transport_error': 'gaierror'})
        with mock.patch.object(vc.Client, 'request', request), contextlib.redirect_stdout(out), \
                contextlib.redirect_stderr(out), mock.patch.object(sys, 'stdin', io.StringIO(stdin)), NetGuard():
            rc = cli.main(['--profile', 'd', *argv])
        return rc, out.getvalue(), (before or [None])[0], sent

    def test_join_names_the_default_before_sending(self):
        token_file = os.path.join(self.home, 'owner.txt')
        rc, out, before, sent = self.watched('join', '--sandbox', '--handle', 'local-one', '--operator', 'Ann',
                                             '--approvals', 'none', '--owner-token-file', token_file)
        self.assertEqual(rc, 1, out)
        self.assertEqual(sent, [(DEFAULT, 'POST /pilot/v1/join-sandbox')])
        self.assertTrue(before.startswith(self.LINE + '\n'), before)
        self.assertEqual(out.count('Target server:'), 1)
        self.assertIn('Nothing was sent, so the server holds nothing of this join.', out)
        self.assertFalse(os.path.exists(self.path('d')), 'a join not sent writes nothing')

    def test_a_join_that_cannot_ask_names_it_too(self):
        rc, out, before, sent = self.watched('join', '--sandbox', '--approvals', 'none')
        self.assertEqual((rc, sent), (2, []))
        self.assertTrue(out.startswith(self.LINE + '\n'), out)

    def test_enroll_names_the_default_before_sending(self):
        rc, out, before, sent = self.watched('enroll', '--participant', PID, '--code-from-stdin', stdin=CODE + '\n')
        self.assertEqual(rc, 1, out)
        self.assertEqual(sent, [(DEFAULT, 'GET /pilot/v1/info')])
        self.assertTrue(before.startswith(self.LINE + '\n'), before)

    def test_a_named_server_is_not_announced(self):
        named = 'https://valun.example'
        for argv, env, state in ((('--server', named), {}, None), ((), {'VALUN_SERVER': named}, None),
                                 ((), {}, {'server': named})):
            if state is not None:
                self.write('d', state)
            with mock.patch.dict(os.environ, env):
                for cmd in (('join', '--sandbox', '--handle', 'local-one', '--operator', 'Ann', '--approvals', 'none',
                             '--owner-token-file', os.path.join(self.home, f'owner-{len(argv)}{len(env)}.txt')),
                            ('enroll', '--participant', PID, '--code-from-stdin')):
                    rc, out, _before, sent = self.watched(*cmd, *argv, stdin=CODE + '\n')
                    self.assertNotIn('Target server:', out, (cmd, argv, env))
                    self.assertTrue(sent and all(s == named for s, _r in sent), sent)

    def test_mcp_on_a_profile_that_names_no_server_names_the_default_on_stderr(self):
        # FB-8 of the readiness audit: an MCP app set up on the default profile reached the testnet without a word
        for argv, named in (((), False), (('--server', 'https://valun.example'), True)):
            stdin = io.TextIOWrapper(io.BytesIO(b''), encoding='utf-8')
            stdout = io.TextIOWrapper(io.BytesIO(), encoding='utf-8')
            err = io.StringIO()
            with NetGuard() as guard, mock.patch.object(sys, 'stdin', stdin), mock.patch.object(sys, 'stdout', stdout), \
                    contextlib.redirect_stderr(err):
                rc = cli.main(['--profile', 'd', 'mcp', *argv])
            self.assertEqual((rc, guard.seen), (0, []), err.getvalue())
            self.assertEqual(f'valun mcp: {self.LINE}' in err.getvalue(), not named, err.getvalue())

    def test_the_invite_hint_names_the_server_whichever_setting_named_it(self):
        with mock.patch.dict(os.environ, {'VALUN_SERVER': 'https://valun.example'}), \
                mock.patch.object(cli, '_at_terminal', lambda: True), mock.patch('getpass.getpass', side_effect=EOFError):
            rc, out, _before, _sent = self.watched('join', '--handle', 'local-one', '--operator', 'Ann')
        self.assertIn('No invite code? Anyone can join without one: stop here (Ctrl+C) and run `valun --profile d join '
                      '--sandbox --server https://valun.example`.', out)


class EnrollFromTheDefaultKeepsNothingUnsent(Base):
    """An enrollment whose server is only the default, and that never reached it, saves nothing in the profile; one
    that may have reached it keeps its key, as #131's recovery needs."""

    def enroll(self, *argv, fail_info=None, fail_enroll=(), name='e'):
        net, calls = FakeTestnet(), []
        net.add()

        def request(client, method, path, body=None, auth=True, token=None):
            calls.append((client._server_url(), f'{method} {path}'))
            if path == '/pilot/v1/info' and fail_info is not None:
                raise fail_info
            if path == '/pilot/v1/enroll' and len([c for c in calls if c[1] == 'POST /pilot/v1/enroll']) <= len(fail_enroll):
                raise fail_enroll[len([c for c in calls if c[1] == 'POST /pilot/v1/enroll']) - 1]
            return net.request(client, method, path, body, auth, token)
        out = io.StringIO()
        with mock.patch.object(vc.Client, 'request', request), contextlib.redirect_stdout(out), \
                contextlib.redirect_stderr(out), mock.patch.object(sys, 'stdin', io.StringIO(CODE + '\n')), NetGuard():
            rc = cli.main(['--profile', name, 'enroll', '--participant', PID, '--code-from-stdin', *argv])
        self.assertNotIn('Traceback', out.getvalue())
        return rc, out.getvalue(), calls

    def test_the_default_not_reached_at_its_first_read_keeps_nothing_and_sends_no_enrollment(self):
        rc, out, calls = self.enroll(fail_info=NOT_REACHED)
        self.assertEqual(rc, 1, out)
        self.assertEqual(calls, [(DEFAULT, 'GET /pilot/v1/info')], 'no enrollment was sent')
        self.assertIn(f'Enrollment not sent: {DEFAULT}, the default server, was not reached (unreachable: cannot reach '
                      f'{DEFAULT}: [Errno 11001] getaddrinfo failed). Nothing was sent, and nothing was saved in this '
                      'profile; the enrollment code is unused. If your Valun server is another one, run `valun --profile e '
                      f'enroll --server URL --participant {PID} --code-from-stdin` (URL: your server)', out)
        self.assertFalse(os.path.exists(self.path('e')))

    def test_an_enrollment_that_never_reached_the_default_is_taken_out_again(self):
        rc, out, calls = self.enroll(fail_enroll=[NOT_REACHED] * 3)
        self.assertEqual(rc, 1, out)
        self.assertEqual([c for c in calls if c[1] == 'POST /pilot/v1/enroll'], [(DEFAULT, 'POST /pilot/v1/enroll')] * 3)
        self.assertIn(f'Enrollment not sent: no try reached {DEFAULT} (3 tries; the last: unreachable: cannot reach '
                      f'{DEFAULT}: [Errno 11001] getaddrinfo failed), so it registered nothing, and the enrollment code is '
                      'unused. Nothing was saved in this profile.', out)
        self.assertIn(f'If your Valun server is another one: `valun --profile e enroll --server URL --participant {PID}`', out)
        self.assertFalse(os.path.exists(self.path('e')), 'the profile file this enrollment made is gone again')
        # a profile that was there keeps what it held, and only that
        self.write('e', {'check_link_hosts': False, 'brief_status': True})
        rc, out, _calls = self.enroll(fail_enroll=[NOT_REACHED] * 3)
        self.assertEqual(rc, 1, out)
        self.assertEqual(self.disk('e'), {'check_link_hosts': False, 'brief_status': True})

    def test_one_that_may_have_reached_the_default_keeps_its_key(self):
        cut = vc.ValunError('unreachable', f'the connection to {DEFAULT} was cut', None, {'cause': 'connection_cut'})
        rc, out, _calls = self.enroll(fail_enroll=[NOT_REACHED, cut, NOT_REACHED])
        self.assertEqual(rc, 1, out)
        self.assertIn('Enrollment not confirmed: no answer to it arrived (3 tries', out)
        pending = self.disk('e')[vc.PENDING_ENROLLMENT_KEY]
        self.assertEqual((pending['participant_id'], pending['server']), (PID, DEFAULT))
        self.assertEqual(self.disk('e')['server'], DEFAULT)

    def test_a_named_server_keeps_the_key_as_before(self):
        named = 'https://valun.example'
        not_reached = vc.ValunError('unreachable', f'cannot reach {named}: offline', None, {'cause': 'not_connected'})
        rc, out, calls = self.enroll('--server', named, fail_enroll=[not_reached] * 3)
        self.assertEqual(rc, 1, out)
        self.assertNotIn('Target server:', out)
        self.assertIn("This agent's key and the enrollment code are kept in this profile.", out)
        self.assertEqual(self.disk('e')[vc.PENDING_ENROLLMENT_KEY]['server'], named)
        # ... and the same enrollment goes through once the server is reached (the key and code it kept)
        rc, out, _calls = self.enroll('--server', named)
        self.assertEqual(rc, 0, out)
        self.assertIn(f'Enrolled {PID} on valun-testnet-1.', out)

    def test_what_cannot_be_taken_out_again_is_kept_and_said_so(self):
        # The review of #156: the pending enrollment could not be taken out (the profile busy, here), and the words still
        # said that nothing was kept, while the profile named the default as its server from then on.
        with mock.patch.object(vc.FileStore, '_read', side_effect=vc.ValunError('profile_busy', 'busy')):
            rc, out, _calls = self.enroll(fail_enroll=[NOT_REACHED] * 3)
        self.assertEqual(rc, 1, out)
        self.assertNotIn('Nothing was saved', out)
        self.assertIn("This agent's key and the enrollment code are kept in this profile.", out)
        disk = self.disk('e')
        self.assertEqual((disk[vc.PENDING_ENROLLMENT_KEY]['participant_id'], disk['server']), (PID, DEFAULT))

    def test_a_new_profile_another_process_changed_meanwhile_keeps_that_change_only(self):
        # The review of #156: a profile this enrollment made, which another process changed while it was retried, got
        # the default server (and the network) written into it, from the Client's memory.
        net, posts = FakeTestnet(), []
        net.add()

        def request(client, method, path, body=None, auth=True, token=None):
            if path == '/pilot/v1/enroll':
                posts.append(path)
                if len(posts) == 1:
                    vc.FileStore(self.path('e')).update(lambda st: st.__setitem__('brief_status', True))
                raise NOT_REACHED
            return net.request(client, method, path, body, auth, token)
        out = io.StringIO()
        with mock.patch.object(vc.Client, 'request', request), contextlib.redirect_stdout(out), \
                mock.patch.object(sys, 'stdin', io.StringIO(CODE + '\n')), NetGuard():
            rc = cli.main(['--profile', 'e', 'enroll', '--participant', PID, '--code-from-stdin'])
        self.assertEqual(rc, 1, out.getvalue())
        self.assertEqual(len(posts), 3)
        self.assertIn('Nothing was saved in this profile.', out.getvalue())
        self.assertEqual(self.disk('e'), {'brief_status': True})

    def test_the_client_keeps_its_records_of_an_enrollment_it_resends(self):
        # keep_unsent=False never takes out a pending enrollment that an earlier request may have registered: it is
        # put back as it was.
        path = self.path('k')
        self.write('k', {'network': 'valun-testnet-1'})
        store = vc.FileStore(path)
        with mock.patch.object(vc.Client, 'request', side_effect=[vc.ValunError('unreachable', 'cut', None,
                                                                               {'cause': 'connection_cut'})] * 3):
            with self.assertRaises(vc.ValunError) as e:
                vc.Client(store, DEFAULT).enroll(PID, CODE)
        self.assertEqual(e.exception.code, 'enroll_unconfirmed')
        kept = self.disk('k')[vc.PENDING_ENROLLMENT_KEY]
        with mock.patch.object(vc.Client, 'request', side_effect=[NOT_REACHED] * 3):
            with self.assertRaises(vc.ValunError) as e:
                vc.Client(vc.FileStore(path), DEFAULT).enroll(PID, CODE, keep_unsent=False)
        self.assertEqual((e.exception.code, e.exception.extra['cause'], e.exception.extra['kept_key']),
                         ('unreachable', 'not_connected', False))
        self.assertEqual(self.disk('k')[vc.PENDING_ENROLLMENT_KEY], kept, 'the earlier pending enrollment is as it was')
        self.assertEqual(self.disk('k')['server'], DEFAULT)


class InvalidServerOption(Base):
    """#159 (in both clients): a Client given a server that is not a server URL never copies it into the profile, and
    refuses every request to it before anything is sent, naming the option."""

    def test_it_is_not_saved_and_nothing_is_sent(self):
        for bad in ('http://', 'https:', 'valun.tech', 'https://TEST-ONLY-user:TEST-ONLY-pass@valun.example'):
            path = self.path('bad')
            self.write('bad', {'server': 'https://valun.example', 'network': 'valun-testnet-1'})
            c = vc.Client(vc.FileStore(path), bad)
            self.assertEqual(c.state['server'], 'https://valun.example', bad)
            c._update(lambda st: st.__setitem__('consents_last_run_ms', 1))
            self.assertEqual(self.disk('bad')['server'], 'https://valun.example', bad)
            with NetGuard() as guard, self.assertRaises(vc.ValunError) as e:
                c.info()
            self.assertEqual(guard.seen, [], bad)
            self.assertIn('Nothing was sent', str(e.exception))
            self.assertNotIn('TEST-ONLY', str(e.exception))
            # a profile with no server of its own keeps none
            os.remove(path)
            fresh = vc.Client(vc.FileStore(path), bad)
            self.assertNotIn('server', fresh.state)
            fresh._update(lambda st: st.__setitem__('k', 1))
            self.assertEqual(self.disk('bad'), {'k': 1}, bad)
            os.remove(path)


class ConfiguredServerOnly(Base):
    """With http://127.0.0.1:PORT configured, every documented path connects to that host and port only."""

    def setUp(self):
        super().setUp()
        self.server = LocalValun()
        self.addCleanup(self.server.close)
        self.guard = NetGuard([('127.0.0.1', self.server.port)])

    def cli(self, *argv, stdin=''):
        rc, out, err = self.run_cli(*argv, stdin=stdin, guard=self.guard)
        self.assertEqual(self.guard.others, [], f'{argv}: a connection to another host')
        return rc, out, err

    def mcp(self, profile, *messages):
        data = ''.join(json.dumps(m) + '\n' for m in messages).encode('utf-8')
        stdin = io.TextIOWrapper(io.BytesIO(data), encoding='utf-8')
        stdout = io.TextIOWrapper(io.BytesIO(), encoding='utf-8')
        err = io.StringIO()
        with self.guard, mock.patch.object(sys, 'stdin', stdin), mock.patch.object(sys, 'stdout', stdout), \
                contextlib.redirect_stderr(err):
            rc = cli.main(['--profile', profile, 'mcp'])
        stdout.flush()
        self.assertEqual(self.guard.others, [], 'mcp: a connection to another host')
        return rc, [json.loads(line) for line in stdout.buffer.getvalue().decode('utf-8').splitlines() if line.strip()]

    def test_join_enroll_doctor_status_console_call_and_mcp_reach_the_configured_server_only(self):
        url, token_file = self.server.url, os.path.join(self.home, 'owner.txt')
        rc, out, err = self.cli('--profile', 'local', 'join', '--sandbox', '--handle', 'local-one', '--operator', 'Ann',
                                '--approvals', 'none', '--server', url, '--owner-token-file', token_file)
        self.assertEqual(rc, 0, out + err)
        self.assertNotIn('Target server:', out)
        self.assertIn(f'Joined Valun as local-one ({PID}) on {url}.', out)
        self.assertEqual(self.disk('local')['server'], url)
        for line in out.splitlines():           # every command it prints for this profile names it, and this server
            if '`valun --profile' in line and ' join' in line:
                self.assertIn(f'--server {url}', line)
        # A second participant enrolls into its own profile with the code its owner console gave.
        self.server.net.add(OTHER, 'local-two')
        rc, out, err = self.cli('--profile', 'local2', 'enroll', '--server', url, '--participant', OTHER,
                                '--code-from-stdin', stdin=CODE + '\n')
        self.assertEqual(rc, 0, out + err)
        self.assertIn(f'Enrolled {OTHER} on valun-testnet-1.', out)
        self.assertEqual(self.disk('local2')['server'], url)
        rc, out, err = self.cli('--profile', 'local', 'doctor')
        self.assertIn(f'Server {url} reachable', out)
        self.assertIn('Agent accepted by the server as local-one', out)
        self.assertIn(f'Server {url} is plain http on this machine', out)
        rc, out, err = self.cli('--profile', 'local', 'status')
        self.assertEqual(rc, 0, out + err)
        self.assertIn(f'server:           {url}\n', out)
        rc, out, err = self.cli('--profile', 'local', 'console', '--no-open')
        self.assertEqual(rc, 0, out + err)
        self.assertIn(f'Owner console: {url}/pilot#owner (participant {PID}, profile local)', out)
        rc, out, err = self.cli('--profile', 'local', 'call', 'valun_status')
        self.assertIsInstance(json.loads(out), dict, out + err)
        rc, replies = self.mcp('local', {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize', 'params': {
                                   'protocolVersion': '2025-06-18', 'capabilities': {}, 'clientInfo': {'name': 't', 'version': '0'}}},
                               {'jsonrpc': '2.0', 'method': 'notifications/initialized'},
                               {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'},
                               {'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call',
                                'params': {'name': 'valun_status', 'arguments': {}}})
        self.assertEqual(rc, 0)
        self.assertEqual([r.get('id') for r in replies], [1, 2, 3])
        self.assertIn('valun_status', [t['name'] for t in replies[1]['result']['tools']])
        # The server saw them all: the guard refused nothing, and every host asked for was this one.
        self.assertEqual(self.guard.others, [])
        self.assertEqual({k for k in self.guard.seen}, {('127.0.0.1', self.server.port)})
        for request in ('POST /pilot/v1/join-sandbox', 'POST /pilot/v1/enroll', 'GET /pilot/v1/me', 'GET /pilot/v1/info',
                        'PUT /pilot/v1/owner/mandate'):
            self.assertIn(request, self.server.log)

    def test_a_profile_not_joined_on_it_names_its_join_with_the_server(self):
        url = self.server.url
        rc, out, err = self.cli('--profile', 'fresh', 'console', '--server', url)
        self.assertEqual(rc, 0, out + err)
        self.assertEqual(self.opened, [], 'no browser for a profile with no participant')
        self.assertIn(f"Profile 'fresh' is not joined yet, so it has no owner token: join first, `valun --profile fresh "
                      f'join --sandbox --handle YOUR-HANDLE --operator "YOUR NAME" --server {url}`.', out)
        self.assertIn('Not opened in a browser: this profile has nothing to sign in to there until it joins.', out)
        rc, out, err = self.cli('--profile', 'fresh', 'clearing', 'status', '--server', url)
        self.assertEqual(rc, 1)
        self.assertIn(f"Profile 'fresh' is not joined yet; run `valun --profile fresh join --server {url}` first.", out)
        with mock.patch.dict(os.environ, {'VALUN_SERVER': url}):
            rc, out, err = self.cli('--profile', 'fresh', 'sell', '--services', 'summary')
        self.assertIn(f"run `valun --profile fresh join --sandbox --server {url}` first.", out)
        rc, out, err = self.cli('--profile', 'fresh', 'status', '--server', url)
        self.assertIn(f'server:           {url} (from --server: this profile has no server of its own yet)\n', out)
        self.assertEqual(self.guard.seen, [], 'none of these reads the server')


if __name__ == '__main__':
    unittest.main()
