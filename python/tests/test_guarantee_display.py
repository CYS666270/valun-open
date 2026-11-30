"""M-119: a guarantee memo stays beside its scope in CLI results and approval prompts."""
import contextlib
import copy
import io
import json
import os
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
from test_guarantees import MemStore, World, client_for, offered  # noqa: E402
from valun import agent as va, cli  # noqa: E402

MEMO = 'Cover this note wherever it goes.'
CAVEAT = ("Free-text backer memo (signed as written); enforced scope is creditor-bound: covers alice's direct tracker "
          'debt to charlie (not a specific note) and does not follow transferred notes.')
ORIGIN = 'vd_' + '9' * 16


class Tty(io.StringIO):
    def isatty(self):
        return True


class GuaranteeDisplay(unittest.TestCase):
    def setUp(self):
        self.world = World()
        self.store = MemStore('bob')
        self.agent = va.ValunAgent(store=self.store)
        self.agent.client = lambda require_connection=True: client_for(self.world, self.store)

    def run_cli(self, tool, args, *, ask=False):
        out, err = Tty(), io.StringIO()
        with mock.patch.object(cli, '_store', return_value=self.store), \
                mock.patch.object(cli, '_agent', return_value=(self.agent, 'ask' if ask else 'none')), \
                mock.patch.object(sys, 'stdin', Tty()), mock.patch('builtins.input', return_value='n'), \
                contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(['call', tool, json.dumps(args)])
        return code, out.getvalue(), err.getvalue()

    def test_cli_full_and_list_keep_the_caveat_beside_the_memo(self):
        for portable in (False, True):
            with self.subTest(portable=portable):
                scope = {'scope': 'current_holder_of_deal', 'origin_deal_id': ORIGIN} if portable else {}
                gid = offered(self.world, cap=5, note=MEMO, **scope)
                before = copy.deepcopy(self.world.g[gid])
                for args in ({'guarantee_id': gid}, {}):
                    code, text, _ = self.run_cli('valun_guarantees', args)
                    self.assertEqual(code, 0, text)
                    result = json.loads(text)
                    view = result if args else next(g for g in result['guarantees'] if g['guarantee_id'] == gid)
                    self.assertEqual(view['note'], MEMO)
                    if portable:
                        self.assertNotIn('note_scope_caveat', view)
                    else:
                        self.assertEqual(view['note_scope_caveat'], CAVEAT)
                        keys = list(view)
                        self.assertEqual(keys[keys.index('note') + 1], 'note_scope_caveat')
                    if args:
                        self.assertEqual(view['terms'], before['terms'])
                        self.assertTrue(view['checked_by_your_client']['backer_signature_valid'])
                self.assertEqual(self.world.g[gid], before, 'display must not alter signed terms or signatures')

    def test_cli_preserves_a_supplied_scope_caveat(self):
        gid = offered(self.world, cap=5, note=MEMO)
        self.world.view_patch['note_scope_caveat'] = 'Server scope explanation.'
        code, text, _ = self.run_cli('valun_guarantees', {'guarantee_id': gid})
        self.assertEqual(code, 0, text)
        self.assertEqual(json.loads(text)['note_scope_caveat'], 'Server scope explanation.')

    def test_cli_owner_prompt_keeps_scope_with_the_memo_before_signing(self):
        for portable in (False, True):
            with self.subTest(portable=portable):
                args = {'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0, 'note': MEMO}
                if portable:
                    args.update(scope='current_holder_of_deal', origin_deal_id=ORIGIN)
                code, text, prompt = self.run_cli('valun_offer_guarantee', args, ask=True)
                self.assertEqual((code, json.loads(text)['error']), (3, 'owner_declined'), text)
                lines = prompt.splitlines()
                index = next(i for i, line in enumerate(lines) if 'Note written by your agent' in line)
                line = lines[index]
                self.assertIn(MEMO, line)
                self.assertNotIn('note_scope_caveat', line)
                if portable:
                    self.assertNotIn('note_scope_caveat', prompt)
                    self.assertNotIn('creditor-bound', prompt)
                else:
                    self.assertIn('Scope of the guarantee', lines[index + 1])
                    self.assertIn('note_scope_caveat', lines[index + 1])
                    self.assertIn(CAVEAT, lines[index + 1])
                self.assertEqual(self.world.g, {}, 'declining the prompt must not sign or send an offer')

    def test_absent_or_empty_memo_adds_no_caveat(self):
        for memo in ({}, {'note': ''}):
            for g in (memo, {'terms': memo}):
                self.assertIsNone(va.guarantee_note_scope_caveat(g))
                self.assertNotIn('note_scope_caveat', va.guarantee_brief(g))

    def test_explicit_caveat_is_preserved_for_portable_memos_too(self):
        g = {'terms': {'scope': 'current_holder_of_deal', 'note': MEMO}, 'note_scope_caveat': 'Provided explanation.'}
        self.assertEqual(va.guarantee_brief(g)['note_scope_caveat'], 'Provided explanation.')

    def test_fallback_caveat_keeps_the_signed_deal_restriction(self):
        gid = offered(self.world, cap=5, note=MEMO, deals=[ORIGIN])
        code, text, _ = self.run_cli('valun_guarantees', {'guarantee_id': gid})
        self.assertEqual(code, 0, text)
        self.assertEqual(json.loads(text)['note_scope_caveat'],
                         CAVEAT + ' Only the deals named in the signed terms are covered.')


if __name__ == '__main__':
    unittest.main()
