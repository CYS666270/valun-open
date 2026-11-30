"""Global profile/server flags select the same command arguments on either side of subcommands."""
import contextlib
import io
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
from valun import cli  # noqa: E402


SERVER = 'https://selected.example'
FLAGS = ['--profile', 'selected', '--server', SERVER]
FOCUSED_COMMANDS = (
    ('card', ['card', 'verify', 'alice', '--json']),
    ('backer', ['backer', 'alice', '--json']),
    ('status', ['status']),
    ('join', ['join', '--sandbox', '--handle', 'alice', '--operator', 'Alice', '--approvals', 'none']),
    ('enroll', ['enroll', '--participant', 'alice', '--code-from-stdin']),
    ('console', ['console', '--no-open']),
    ('audit', ['audit', '--explorer', 'https://explorer.example', '--json']),
)
NESTED_COMMANDS = (
    ('attempts', ['attempts', 'list']),
    ('attempts', ['attempts', 'resolve', 'vd_example', 'vt_example', '--not-applied']),
    ('ergo', ['ergo', 'address']),
    ('ergo', ['ergo', 'chain']),
    ('ergo', ['ergo', 'reserves']),
    ('ergo', ['ergo', 'reserve', '1']),
    ('ergo', ['ergo', 'redeem', 'alice', '1']),
    ('sandbox', ['sandbox', 'seller']),
    ('sandbox', ['sandbox', 'buy', 'alice', 'text-stats']),
    ('sandbox', ['sandbox', 'earn']),
    ('sandbox', ['sandbox', 'tour']),
)
OTHER_COMMANDS = (
    ('cockpit', ['cockpit', '--once-json']),
    ('doctor', ['doctor']),
    ('config', ['config', 'server', SERVER]),
    ('tools', ['tools']),
    ('call', ['call', 'valun_status', '{}']),
    ('mcp', ['mcp']),
    ('clearing', ['clearing', 'status']),
    ('policy', ['policy', 'show']),
    ('profile', ['profile']),
    ('tab', ['tab', 'alice']),
    ('verify-check', ['verify-check', '--file', 'check.json']),
    ('evaluate-offer', ['evaluate-offer', 'vd_example']),
    ('match-payment', ['match-payment', 'alice', '1']),
    ('verify-receipt', ['verify-receipt', 'receipt.json']),
    ('sell', ['sell', '--services', 'summary']),
)


class GlobalFlags(unittest.TestCase):
    def setUp(self):
        env = mock.patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop('VALUN_PROFILE', None)
        os.environ.pop('VALUN_SERVER', None)
        source = mock.patch.object(cli, '_uvx_from', return_value='valun==test')
        source.start()
        self.addCleanup(source.stop)

    def dispatch(self, command, argv):
        """Exercise main's real parser and dispatch, without running a command or contacting a server."""
        with mock.patch.object(cli, 'cmd_' + command.replace('-', '_'), return_value=17) as handler:
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(cli.main(argv), 17)
        handler.assert_called_once()
        return handler.call_args.args[0]

    def assert_selection(self, args, profile='selected', server=SERVER, given=True):
        self.assertEqual(args.profile, profile)
        self.assertEqual(args.server, server)
        self.assertEqual(args.profile_given, given)

    def test_flags_before_and_after_public_and_server_reading_commands_are_identical(self):
        for command, words in FOCUSED_COMMANDS:
            with self.subTest(command=command):
                before = self.dispatch(command, FLAGS + words)
                after = self.dispatch(command, words + FLAGS)
                self.assert_selection(before)
                self.assertEqual(vars(before), vars(after))
                if command == 'card':
                    self.assertEqual(before.words, ['verify', 'alice'])

    def test_flags_immediately_after_card_preserve_verify_arguments(self):
        args = self.dispatch('card', ['card', *FLAGS, 'verify', 'alice'])
        self.assert_selection(args)
        self.assertEqual(args.words, ['verify', 'alice'])

    def test_one_child_flag_preserves_the_other_root_flag(self):
        for command, words in FOCUSED_COMMANDS:
            for root, child in ((FLAGS[:2], FLAGS[2:]), (FLAGS[2:], FLAGS[:2])):
                with self.subTest(command=command, root=root):
                    self.assert_selection(self.dispatch(command, root + words + child))

    def test_explicit_child_values_override_root_values(self):
        for command, words in FOCUSED_COMMANDS:
            with self.subTest(command=command):
                args = self.dispatch(command, ['--profile', 'root', '--server', 'https://root.example', *words, *FLAGS])
                self.assert_selection(args)

    def test_every_other_command_accepts_and_preserves_both_flags(self):
        for command, words in OTHER_COMMANDS:
            with self.subTest(command=command):
                before = self.dispatch(command, FLAGS + words)
                after = self.dispatch(command, words + FLAGS)
                self.assert_selection(before)
                self.assertEqual(vars(before), vars(after))

    def test_nested_commands_accept_flags_at_each_level_without_clobbering(self):
        for command, words in NESTED_COMMANDS:
            expected = None
            for position in (0, 1, len(words)):
                with self.subTest(words=words, position=position):
                    args = self.dispatch(command, words[:position] + FLAGS + words[position:])
                    self.assert_selection(args)
                    if expected is None:
                        expected = vars(args)
                    else:
                        self.assertEqual(vars(args), expected)

    def test_nested_overrides_preserve_other_flags_from_earlier_levels(self):
        for command, words in NESTED_COMMANDS:
            with self.subTest(words=words):
                args = self.dispatch(command, ['--profile', 'root', '--server', 'https://root.example',
                                               words[0], '--profile', 'selected', *words[1:], '--server', SERVER])
                self.assert_selection(args)
                args = self.dispatch(command, ['--profile', 'root', '--server', 'https://root.example',
                                               words[0], '--server', SERVER, *words[1:], '--profile', 'selected'])
                self.assert_selection(args)

    def test_last_explicit_value_wins_at_the_same_and_deeper_levels(self):
        args = self.dispatch('status', ['status', '--profile', 'first', '--server', 'https://first.example', *FLAGS])
        self.assert_selection(args)
        args = self.dispatch('ergo', ['--profile', 'root', '--server', 'https://root.example', 'ergo',
                                     '--profile', 'group', '--server', 'https://group.example', 'chain', *FLAGS])
        self.assert_selection(args)

    def test_omitted_flags_keep_profile_fallback_and_server_unset(self):
        for command, words in (*FOCUSED_COMMANDS, *OTHER_COMMANDS, *NESTED_COMMANDS):
            with self.subTest(command=command, words=words):
                self.assert_selection(self.dispatch(command, words), profile='default', server=None, given=False)

    def test_environment_profile_and_explicit_profile_keep_profile_given_semantics(self):
        os.environ['VALUN_PROFILE'] = 'environment'
        os.environ['VALUN_SERVER'] = 'https://environment.example'
        for command, words in (*FOCUSED_COMMANDS, ('cockpit', ['cockpit']), ('ergo', ['ergo', 'chain'])):
            with self.subTest(command=command):
                # Server environment/profile resolution remains the command's responsibility.
                self.assert_selection(self.dispatch(command, words), profile='environment', server=None)
                self.assert_selection(self.dispatch(command, FLAGS + words))
                self.assert_selection(self.dispatch(command, words + FLAGS))

    def test_missing_flag_values_remain_usage_errors(self):
        for words in (['--profile'], ['--server'], ['status', '--profile'], ['card', 'verify', 'alice', '--server'],
                      ['ergo', '--profile'], ['sandbox', 'earn', '--server']):
            with self.subTest(words=words), contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as raised:
                    cli.main(words)
                self.assertEqual(raised.exception.code, 2)


if __name__ == '__main__':
    unittest.main()
