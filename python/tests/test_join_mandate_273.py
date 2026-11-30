"""#273: bounded retries for join's idempotent mandate PUT and doctor's tracker check."""
import contextlib
import json
import os
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
sys.path.insert(0, HERE)
from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
import test_agent_circulation as circulation  # noqa: E402
import test_cli_tour as tour  # noqa: E402
import test_transport as transport  # noqa: E402


class JoinMandateRetry(tour.Cli):
    PUT = 'PUT /pilot/v1/owner/mandate'
    BODY = {'approve_above': 5, 'auto_clear': True}

    def setUp(self):
        super().setUp()
        route = self.world.route

        def apply_mandate(method, path, query, body, token):
            answer = route(method, path, query, body, token)
            if (method, path) == ('PUT', '/pilot/v1/owner/mandate'):
                self.world.mandate.update(body)
                answer['mandate'] = dict(self.world.mandate)
            return answer

        self.world.route = apply_mandate

    def run_join_with_failures(self, name, error, failures, approvals='none', token_name=None):
        """Use the existing world through Client.request, including HTTP error decoding."""
        self.world.log.clear()
        self.world.puts.clear()
        self.world.mandate['approve_above'] = 0
        self.world.fail[self.PUT] = [vc.ValunError(*error) for _ in range(failures)]
        self.token_file = os.path.join(self.home.name, token_name or name + '-owner.txt')
        with contextlib.ExitStack() as stack:
            for patch in circulation.wired(self.world, []):
                stack.enter_context(patch)
            sleep = stack.enter_context(mock.patch.object(vc._systime, 'sleep'))
            rc, out = self.main(['--profile', name, 'join', '--sandbox', '--handle', 'stranger', '--operator', 'Ann',
                                 '--approvals', approvals, '--server', circulation.SERVER,
                                 '--owner-token-file', self.token_file])
        bodies = [body for method, path, body in self.world.log if f'{method} {path}' == self.PUT]
        return rc, out, bodies, sleep.call_args_list

    def test_each_transient_put_failure_succeeds_after_one_or_two_retries(self):
        errors = [('http_error', 'HTTP 502', 502), ('tracker_unavailable', 'try again in a minute', 503),
                  ('http_error', 'HTTP 504', 504), ('unreachable', 'connection lost', None)]
        for error in errors:
            for failures in (1, 2):
                with self.subTest(error=error[0], status=error[2], failures=failures):
                    name = f'retry-{error[2] or "unreachable"}-{failures}'
                    rc, out, bodies, sleeps = self.run_join_with_failures(name, error, failures)
                    self.assertEqual(rc, 0, out)
                    self.assertEqual(bodies, [self.BODY] * (failures + 1), 'each PUT sends the same mandate')
                    self.assertEqual(sleeps, [mock.call(0.5), mock.call(1.5)][:failures])
                    self.assertEqual(self.world.puts, [self.BODY], 'the final PUT applies the requested mandate')
                    self.assertEqual(self.world.mandate['approve_above'], 5)
                    self.assertEqual(self.world.requests().count('GET /pilot/v1/owner'), 1)
                    self.assertIn('Approvals: none. Your agent acts on its own within your limits', out)
                    self.assertIn('Clearing: auto.', out)
                    self.assertNotIn('Your owner mandate could not be set', out)

    def test_persistent_502_stops_after_three_puts_and_its_printed_recovery_command_works(self):
        for mode, token_name in (('none', None), ('ask', None), ('ask', 'ask-$owner.txt')):
            with self.subTest(approvals=mode, token_name=token_name):
                name = f'persistent-502-{mode}' + ('-placeholder' if token_name else '')
                rc, out, bodies, sleeps = self.run_join_with_failures(
                    name, ('http_error', 'HTTP 502', 502), 5, approvals=mode, token_name=token_name)
                self.assertEqual(rc, 1, out)
                self.assertEqual(bodies, [self.BODY] * 3)
                self.assertEqual(sleeps, [mock.call(0.5), mock.call(1.5)])
                self.assertEqual(self.world.puts, [])
                self.assertEqual(self.world.mandate['approve_above'], 0)
                self.assertEqual(len(self.world.fail[self.PUT]), 2, 'no fourth attempt')
                self.assertIn('Your owner mandate could not be set (http_error): HTTP 502', out)
                shown = cli._faithful(self.token_file, 300) or 'FILE'
                self.assertIn(f'`valun --profile {name} config approvals {mode} --owner-token-file {shown}`', out)
                if token_name:
                    self.assertIn('(FILE: the file holding your owner token)', out)
                with open(self.token_file, encoding='utf-8') as f:
                    self.assertEqual(f.read(), 'vpo_test-only\n', 'the owner can recover using the saved token')
                self.assertNotIn('vpo_test-only', out)
                # Cli.printed uses shlex to parse the exact command, replacing only a FILE placeholder.
                recovery = self.printed(out, 'until you run')
                self.assertEqual(recovery, ['--profile', name, 'config', 'approvals', mode,
                                             '--owner-token-file', self.token_file])
                self.world.fail.clear()
                self.world.log.clear()
                rc, recovered = self.main(recovery)
                self.assertEqual(rc, 0, recovered)
                self.assertEqual(self.world.requests(), ['GET /pilot/v1/owner', self.PUT])
                self.assertEqual(self.world.puts, [{'approve_above': 5}])
                self.assertEqual(self.world.mandate['approve_above'], 5)
                self.assertIn('Owner mandate updated:', recovered)
                with open(os.path.join(self.home.name, 'profiles', name + '.json'), encoding='utf-8') as f:
                    state = json.load(f)
                self.assertEqual(state['approvals'], mode)
                self.assertEqual(state['owner_token_file'], os.path.abspath(self.token_file))
                self.assertNotIn('vpo_test-only', json.dumps(state))

    def test_same_mode_without_a_token_file_remains_a_local_setting(self):
        for mode in ('none', 'ask'):
            with self.subTest(approvals=mode):
                name = 'local-' + mode
                self.other_profile(name, approvals=mode)
                self.world.log.clear()
                rc, out = self.main(['--profile', name, 'config', 'approvals', mode])
                self.assertEqual(rc, 0, out)
                self.assertEqual(self.world.requests(), [])
                self.assertNotIn('Owner mandate updated', out)

    def test_same_mode_with_another_participants_owner_token_fails_without_changing_it(self):
        rc, out, _bodies, _sleeps = self.run_join_with_failures('token-source', ('http_error', 'HTTP 502', 502), 0)
        self.assertEqual(rc, 0, out)
        for mode in ('none', 'ask'):
            with self.subTest(approvals=mode):
                name = 'wrong-owner-' + mode
                path, before = self.other_profile(name, approvals=mode, owner_token_file='keep-this-path.txt')
                self.world.log.clear()
                self.world.puts.clear()
                rc, out = self.main(['--profile', name, 'config', 'approvals', mode,
                                     '--owner-token-file', self.token_file])
                self.assertEqual(rc, 1, out)
                self.assertIn('Could not change the mandate (not_owner): ', out)
                self.assertEqual(self.world.requests(), ['GET /pilot/v1/owner'])
                self.assertEqual(self.world.puts, [])
                self.unchanged(path, before)

    def test_429_and_other_non_transient_errors_are_never_retried(self):
        for status in (400, 401, 403, 404, 409, 422, 429, 500):
            with self.subTest(status=status):
                code = 'rate_limited' if status == 429 else 'request_failed'
                rc, out, bodies, sleeps = self.run_join_with_failures(
                    f'no-retry-{status}', (code, 'request refused', status), 5)
                self.assertEqual(rc, 1, out)
                self.assertEqual(bodies, [self.BODY])
                self.assertEqual(sleeps, [])
                self.assertEqual(self.world.puts, [])
                self.assertEqual(len(self.world.fail[self.PUT]), 4)
                self.assertIn(f'Your owner mandate could not be set ({code})', out)


class DoctorTrackerRetry(transport.Base):
    """Use Doctor's real loopback fault server without inheriting its unrelated tests."""

    def setUp(self):
        super().setUp()
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        env = mock.patch.dict(os.environ, {'VALUN_HOME': home.name, 'HOME': home.name, 'USERPROFILE': home.name})
        env.start()
        self.addCleanup(env.stop)
        for key in ('VALUN_PROFILE', 'VALUN_SERVER', 'UV'):
            os.environ.pop(key, None)
        os.makedirs(os.path.join(home.name, 'profiles'))
        path = os.path.join(home.name, 'profiles', 'default.json')
        with open(path, 'w', encoding='utf-8') as f:
            json.dump({'server': self.fs.base, 'participant_id': 'vp_0a0a0a0a0a0a', 'network': 'valun-testnet-1',
                       'secret': transport.SECRET, 'agent_token': transport.TOKEN, 'approvals': 'console'}, f)
        if os.name != 'nt':
            os.chmod(path, 0o600)

    def doctor(self):
        with mock.patch.object(vc._systime, 'sleep') as sleep:
            rc, out = transport.Doctor.doctor(self)
        return rc, out, sleep.call_args_list

    def test_a_transient_tracker_unavailable_retries_once_then_reports_all_set(self):
        self.cut('GET /pilot/v1/me', 'busy503', 'ok')
        rc, out, sleeps = self.doctor()
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.fs.count('GET /pilot/v1/me'), 2)
        self.assertEqual(sleeps, [mock.call(0.5)])
        self.assertIn('ok    Agent accepted by the server as tester', out)
        self.assertTrue(out.endswith('All set.\n'), out)
        self.assertNotIn('FIX', out)

    def test_a_persistent_tracker_unavailable_retries_once_and_keeps_the_existing_fix(self):
        self.cut('GET /pilot/v1/me', 'busy503')
        rc, out, sleeps = self.doctor()
        self.assertEqual(rc, 1, out)
        self.assertEqual(self.fs.count('GET /pilot/v1/me'), 2)
        self.assertEqual(sleeps, [mock.call(0.5)])
        self.assertEqual([line for line in out.splitlines() if line.startswith('  FIX   ')], [
            '  FIX   This agent could not be checked (tracker_unavailable: try again in a minute). Nothing was signed, '
            'and nothing says the server refused it: run `valun --profile default doctor` again in a minute.'])
        self.assertTrue(out.endswith('1 thing(s) to fix.\n'), out)
        self.assertNotIn('enroll', out)

    def test_other_me_errors_do_not_gain_a_doctor_retry(self):
        for status, code in ((429, 'rate_limited'), (503, 'other_unavailable')):
            with self.subTest(status=status, code=code):
                self.fs.counts.clear()
                self.fs.answer = lambda method, path: ((200, transport.INFO) if path == '/pilot/v1/info' else
                                                       (status, {'error': code, 'message': 'try later'}))
                rc, out, sleeps = self.doctor()
                self.assertEqual(rc, 1, out)
                self.assertEqual(self.fs.count('GET /pilot/v1/me'), 1)
                self.assertEqual(sleeps, [])


if __name__ == '__main__':
    unittest.main()
