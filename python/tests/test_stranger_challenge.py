"""examples/stranger_challenge.py (#191, E-CIRC-1), the outsider kit, offline: --help; a note receipt checked from a saved
file and read with no profile at all (spec/vectors/note-receipts.json, judged at the vectors' own time); an offer
evaluated into its scorecard and a decision recorded before valun_respond runs (queue388_world: real signatures, every
server answer served in this process); the sandbox join handed to `valun join`. No request leaves the process."""
import contextlib
import copy
import hashlib
import importlib.util
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE.parent / 'src'))
sys.path.insert(0, str(HERE))
from valun import agent as va  # noqa: E402
from valun import basis as vb  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import offers  # noqa: E402
import queue388_world as q  # noqa: E402
from queue388_world import BACKER, D2, D3, HOLDER, ISSUER, MID, PAYEE, Queue388  # noqa: E402

SCRIPT_PATH = ROOT / 'examples' / 'stranger_challenge.py'
_spec = importlib.util.spec_from_file_location('stranger_challenge', SCRIPT_PATH)
sc = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(sc)

VECTORS = json.loads((ROOT / 'spec' / 'vectors' / 'note-receipts.json').read_text(encoding='utf-8'))
SERVER = 'https://valun.invalid'
NFT = 'a1' * 32
TOKEN = 'vpa_stranger-test-only'


def key(label):
    s = (int(hashlib.sha256(label.encode()).hexdigest(), 16) % (vb.N - 1)) + 1
    secret = s.to_bytes(32, 'big')
    return {'secret': secret.hex(), 'pubkey': vb.public_key(secret).hex()}


KEYS = {n: key(f'test/stranger/{n}') for n in q.ROLES}
IDS = {PAYEE: 'vp_a1a1a1a1a1a1', HOLDER: 'vp_b0b0b0b0b0b0', ISSUER: 'vp_f0f0f0f0f0f0', BACKER: 'vp_e0e0e0e0e0e0',
       MID: 'vp_c0c0c0c0c0c0'}


def flip(sig):
    return sig[:-1] + ('1' if sig[-1] == '0' else '0')


class Served:
    """A Valun server answering from a table of routes; every request is logged, nothing leaves this process."""

    def __init__(self, routes):
        self.routes, self.log, self.posts, self.auth = routes, [], [], []

    def request(self, method, path, body=None, auth=True):
        k = f'{method} {path}'
        self.log.append(k)
        self.auth.append((k, auth))
        if method != 'GET':
            self.posts.append((k, body))
        r = self.routes.get(k)
        if r is None:
            raise vc.ValunError('not_found', f'no route {k}', 404)
        if r.get('status', 200) >= 300:
            raise vc.ValunError(r['body']['error'], r['body'].get('message', ''), r['status'])
        return json.loads(json.dumps(r['body']))


class Case(unittest.TestCase):
    def setUp(self):
        env = mock.patch.dict(os.environ)          # the script sets VALUN_HOME for its process
        env.start()
        self.addCleanup(env.stop)
        for name in ('VALUN_HOME', 'VALUN_SERVER', 'VALUN_REQUIRE_SERVER'):
            os.environ.pop(name, None)
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.tmp = Path(folder.name)
        self.home = self.tmp / 'home'

    def run_main(self, argv, now_ms=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = sc.main(['--home', str(self.home), *argv], now_ms=now_ms)
        return code, out.getvalue()

    def serve(self, routes):
        server = Served(routes)
        p = mock.patch.object(vc.Client, 'request', lambda c, method, path, body=None, auth=True, token=None:
                              server.request(method, path, body, auth))
        p.start()
        self.addCleanup(p.stop)
        return server

    def joined(self, approvals='none'):
        """alice's profile in the challenge's folder, as a join leaves it."""
        folder = self.home / 'profiles'
        folder.mkdir(parents=True)
        state = {'server': SERVER, 'participant_id': IDS[PAYEE], 'pubkey': KEYS[PAYEE]['pubkey'], 'network': q.TESTNET,
                 'pins': {'tracker_nft_id': NFT, 'denomination': 'erg'}, 'secret': KEYS[PAYEE]['secret'],
                 'agent_token': TOKEN, 'approvals': approvals}
        (folder / f'{sc.DEFAULT_PROFILE}.json').write_text(json.dumps(state), encoding='utf-8')

    def offer_routes(self, edit=None):
        w = Queue388(KEYS, IDS, int(vc.time.time() * 1000), NFT)
        routes = w.payee_routes()
        routes['GET /pilot/v1/me']['body'].setdefault('participant', {}).update(id=IDS[PAYEE], handle=PAYEE)
        for action, status in (('accept', 'agreed'), ('decline', 'declined')):
            body = copy.deepcopy(routes[f'GET /pilot/v1/deals/{D2}']['body'])
            body['status'] = status
            routes[f'POST /pilot/v1/deals/{D2}/{action}'] = {'body': body}
        if edit:
            edit(w, routes)
        return routes


# ---------------------------------------------------------------------------------------------------------------------
class Help(Case):
    def test_help_names_every_mode_and_what_a_signature_proves(self):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), self.assertRaises(SystemExit) as done:
            sc.main(['--help'])
        self.assertEqual(done.exception.code, 0)
        text = out.getvalue()
        for word in ('--join', '--receipt-deal', '--receipt-file', '--evaluate', '--decide', '--reason', '--home',
                     'not solvency', 'E-CIRC-1'):
            self.assertIn(word, text)

    def test_the_file_runs_as_a_script(self):
        run = subprocess.run([sys.executable, '-I', str(SCRIPT_PATH), '--help'], capture_output=True, text=True, timeout=120,
                             env={k: v for k, v in os.environ.items() if k != 'PYTHONPATH'})
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertIn('--decide {accept,decline}', run.stdout)

    def test_a_mode_is_required_and_modes_exclude_each_other(self):
        for argv in ([], ['--evaluate', D2, '--join']):
            with contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as done:
                sc.main(argv)
            self.assertEqual(done.exception.code, 2)


class Receipts(Case):
    def save(self, receipt, name='receipt.json', encoding='utf-8'):
        path = self.tmp / name
        path.write_bytes(json.dumps(receipt, indent=1).encode(encoding))
        return str(path)

    def test_a_saved_receipt_is_checked_offline(self):
        with mock.patch.object(vc.Client, 'request', side_effect=AssertionError('a saved receipt reads no server')):
            for name, encoding in (('holder_with_transfer', 'utf-8'), ('creditor_portable', 'utf-16')):
                with self.subTest(name=name):
                    report = sc.records.verify_note_receipt(VECTORS['receipts'][name], now_ms=VECTORS['now_ms'])
                    total = len(report['signature_checks'])
                    code, out = self.run_main(['--receipt-file', self.save(VECTORS['receipts'][name], encoding=encoding)],
                                              now_ms=VECTORS['now_ms'])
                    self.assertEqual(code, 0, out)
                    self.assertIn(f'OFFLINE CRYPTOGRAPHIC CHECKS: {total}/{total} passed  [PASS]  status verified', out)
                    self.assertIn('They do NOT prove solvency', out)
                    self.assertIn('live collateral proven offline: no', out)
                    self.assertIn('WHAT THE SERVER SAYS (unsigned', out)
        self.assertFalse(self.home.exists(), 'a saved receipt needs no profile folder')

    def test_an_incomplete_or_tampered_receipt_exits_1(self):
        incomplete = self.save(VECTORS['receipts']['offeree_incomplete'], 'incomplete.json')
        code, out = self.run_main(['--receipt-file', incomplete], now_ms=VECTORS['now_ms'])
        self.assertEqual(code, 1)
        self.assertIn('[INCOMPLETE]  status incomplete', out)
        self.assertIn('origin.agreement', out)
        tampered = copy.deepcopy(VECTORS['receipts']['holder_with_transfer'])
        tampered['issuer']['pubkey'] = KEYS[ISSUER]['pubkey']
        code, out = self.run_main(['--receipt-file', self.save(tampered, 'tampered.json')], now_ms=VECTORS['now_ms'])
        self.assertEqual(code, 1)
        self.assertIn('[FAIL]  status invalid', out)
        self.assertNotIn('failed: none', out)

    def test_json_scorecard_counts_the_checks(self):
        receipt = VECTORS['receipts']['partial_cover']
        code, out = self.run_main(['--receipt-file', self.save(receipt), '--json'], now_ms=VECTORS['now_ms'])
        self.assertEqual(code, 0)
        card = json.loads(out)
        report = sc.records.verify_note_receipt(receipt, now_ms=VECTORS['now_ms'])
        self.assertEqual(card['offline_checks'], {'verdict': 'pass', 'passed': len(report['signature_checks']),
                                                  'total': len(report['signature_checks']), 'failed': [], 'unavailable': []})
        self.assertEqual(card['server_claims']['slice'], report['server_claims']['slice'])
        self.assertIs(card['live_collateral_proven_offline'], False)
        self.assertEqual(card['reminder'], sc.SOLVENCY)

    def test_a_public_receipt_is_read_with_no_profile_and_no_token(self):
        receipt = VECTORS['receipts']['holder_by_transfer']
        holder = receipt['holder']['id']
        deal = 'vd_' + '5a' * 8
        server = self.serve({f'GET /pilot/v1/deals/{deal}/receipt?holder={holder}': {'body': receipt}})
        saved = self.tmp / 'read.json'
        code, out = self.run_main(['--server', SERVER, '--receipt-deal', deal, '--holder', holder, '--save', str(saved)],
                                  now_ms=VECTORS['now_ms'])
        self.assertEqual(code, 0, out)
        self.assertIn('[PASS]', out)
        self.assertEqual(server.auth, [(f'GET /pilot/v1/deals/{deal}/receipt?holder={holder}', False)])
        self.assertEqual(json.loads(saved.read_text(encoding='utf-8')), receipt)
        self.assertFalse((self.home / 'profiles').exists(), 'no profile was made')

    def test_a_receipt_not_made_public_says_how_to_get_it(self):
        deal, holder = 'vd_' + '5a' * 8, 'vp_' + '12' * 6
        self.serve({})
        code, out = self.run_main(['--server', SERVER, '--receipt-deal', deal, '--holder', holder])
        self.assertEqual(code, 1)
        self.assertIn('valun verify-receipt --deal', out)
        self.assertEqual(self.run_main(['--receipt-deal', deal])[0], 2)            # no profile: --holder is needed
        self.assertEqual(self.run_main(['--receipt-deal', 'vd_short', '--holder', holder])[0], 2)


class Evaluate(Case):
    def test_the_scorecard_of_a_second_hand_offer(self):
        self.joined()
        server = self.serve(self.offer_routes())
        code, out = self.run_main(['--evaluate', D2])
        self.assertEqual(code, 0, out)
        self.assertEqual(server.posts, [], 'reads only')
        for line in ('OFFLINE CRYPTOGRAPHIC CHECKS: 23/23 passed  [PASS]',
                     'offer signatures ......... 1/1',
                     'note receipts ............ 21/21',
                     'guarantee signatures ..... 1/1',
                     'signed mandate ........... none attached',
                     'They do NOT prove solvency',
                     "ISSUER POSITION  frank (vp_f0f0f0f0f0f0)  (the server's unsigned public record of the note issuer)",
                     'owes 30000000 nanoERG (0.03 tERG); holds claims of 8000000 nanoERG (0.008 tERG)',
                     "backing_level ............ promise_only (a backer's signed promise to pay with its own note",
                     'covered_for_you .......... 20000000 nanoERG (0.02 tERG)',
                     'uncovered ................ 5000000 nanoERG (0.005 tERG) of the face',
                     'closes_loop .............. yes: 3 notes (you -> carol -> frank)',
                     'clears_your_debt ......... up to 8000000 nanoERG (0.008 tERG)',
                     'net_exposure_after_loop .. 17000000 nanoERG (0.017 tERG)',
                     f'--decide accept --deal {D2}'):
            self.assertIn(line, out)

    def test_json_holds_the_full_scorecard_and_the_brief_view(self):
        self.joined()
        routes = self.offer_routes()
        self.serve(routes)
        code, out = self.run_main(['--evaluate', D2, '--json'])
        self.assertEqual(code, 0)
        got = json.loads(out)
        card, brief = got['scorecard'], got['brief']
        checks = card['offline_checks']
        self.assertEqual((checks['passed'], checks['total'], checks['verdict']), (23, 23, 'pass'))
        self.assertEqual([sum(x) for x in zip(*checks['by_kind'].values())], [23, 23])
        self.assertIs(brief['brief'], True)
        self.assertEqual((brief['cryptographic_proof']['checks_passed'], brief['cryptographic_proof']['checks_total']), (23, 23))
        self.assertEqual(brief['accounting']['covered_for_you'], card['backing']['covered_for_you'])
        # The brief view projected from the full packet is the one valun_evaluate_offer gives with brief=true.
        agent, _ = sc._agent(vc.FileStore(str(self.home / 'profiles' / f'{sc.DEFAULT_PROFILE}.json')), SERVER)
        tool_brief = agent.call('valun_evaluate_offer', {'deal_id': D2, 'brief': True})
        self.assertEqual(json.loads(json.dumps(tool_brief)), brief)
        self.assertEqual(offers.brief_evaluation(agent.call('valun_evaluate_offer', {'deal_id': D2})), tool_brief)
        self.assertEqual(card['loop']['net_exposure_after_loop'], 17_000_000)
        self.assertEqual(card['decision_options']['accept']['args']['expected_terms_hash'], card['terms_hash'])
        self.assertNotIn(TOKEN, out)
        self.assertNotIn(KEYS[PAYEE]['secret'], out)

    def test_a_failed_check_says_fail_and_exits_1(self):
        def edit(w, routes):
            cur = routes[f'GET /pilot/v1/deals/{D2}']['body']['current']
            cur['signature'] = flip(cur['signature'])
        self.joined()
        self.serve(self.offer_routes(edit))
        code, out = self.run_main(['--evaluate', D2])
        self.assertEqual(code, 1)
        self.assertIn('[FAIL]', out)
        self.assertIn('offer signatures ......... 0/1', out)
        self.assertIn('accept:  not available', out)

    def test_an_own_note_offer_is_named_as_not_second_hand(self):
        self.joined()
        self.serve(self.offer_routes())
        code, out = self.run_main(['--evaluate', D3])
        self.assertIn("this offer pays with the payer's own note, not a second-hand note", out)

    def test_without_a_joined_profile_it_says_how_to_join(self):
        code, out = self.run_main(['--evaluate', D2])
        self.assertEqual(code, 1)
        self.assertIn('--join --handle YOUR-HANDLE', out)
        self.assertEqual(self.run_main(['--evaluate', 'vd_nope'])[0], 2)


class Decide(Case):
    def evidence(self):
        return json.loads((self.tmp / f'outsider-evidence-{D2}.json').read_text(encoding='utf-8'))

    def decide(self, decision, reason='My own reason.', extra=()):
        return self.run_main(['--decide', decision, '--deal', D2, '--reason', reason, '--out-dir', str(self.tmp), *extra])

    def test_accept_records_the_decision_before_acting_then_the_answer(self):
        self.joined()
        server = self.serve(self.offer_routes())
        original = va.ValunAgent.call_safe
        seen = []

        def call_safe(agent, name, args=None):
            if name == 'valun_respond':
                before = self.evidence()                 # what the file said when the answer was about to be sent
                seen.append(before)
                self.assertEqual((before['decision'], before['rationale']), ('accept', 'Covered and it closes my loop.'))
                self.assertIs(before['respond']['sent'], True)
                self.assertIsNone(before['respond']['result'])
            return original(agent, name, args)
        with mock.patch.object(va.ValunAgent, 'call_safe', call_safe):
            code, out = self.decide('accept', 'Covered and it closes my loop.')
        self.assertEqual(code, 0, out)
        self.assertEqual(len(seen), 1)
        self.assertEqual([k for k, _ in server.posts], [f'POST /pilot/v1/deals/{D2}/accept'])
        e = self.evidence()
        self.assertEqual(e['operator_type'], 'external_human_or_agent')
        self.assertEqual((e['evidence'], e['for']), (sc.EVIDENCE_FORMAT, {'issue': sc.ISSUE, 'gate': 'E-CIRC-1'}))
        self.assertEqual((e['deal_id'], e['decision'], e['rationale']), (D2, 'accept', 'Covered and it closes my loop.'))
        self.assertIs(e['recorded_before_acting'], True)
        self.assertRegex(e['decided_at'], r'^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$')
        self.assertEqual((e['offline_checks']['passed'], e['offline_checks']['total'], e['offline_checks']['verdict']),
                         (23, 23, 'pass'))
        self.assertEqual(e['operator'], {'handle': PAYEE, 'participant_id': IDS[PAYEE], 'approvals': 'none'})
        self.assertEqual(e['evaluation']['payment_kind'], 'second_hand_note')
        self.assertIs(e['for_issue_191']['second_hand_note_offer'], True)
        self.assertEqual(e['for_issue_191']['operator_run_parties'], [])
        self.assertEqual(e['respond']['args']['expected_terms_hash'], e['evaluation']['terms_hash'])
        self.assertEqual(e['respond']['result']['status'], 'agreed')
        self.assertIs(e['evaluation_brief']['brief'], True)
        self.assertIn('Agreed. Do the work now', out)
        text = json.dumps(e)
        self.assertNotIn(TOKEN, text)
        self.assertNotIn(KEYS[PAYEE]['secret'], text)

    def test_decline_sends_the_reason(self):
        self.joined()
        server = self.serve(self.offer_routes())
        code, out = self.decide('decline', 'The note is only partly covered.')
        self.assertEqual(code, 0, out)
        self.assertEqual(server.posts[0][0], f'POST /pilot/v1/deals/{D2}/decline')
        self.assertEqual(server.posts[0][1]['reason'], 'The note is only partly covered.')
        e = self.evidence()
        self.assertEqual((e['decision'], e['respond']['result']['status']), ('decline', 'declined'))

    def test_json_prints_the_evidence_as_written(self):
        self.joined()
        self.serve(self.offer_routes())
        code, out = self.decide('decline', 'Not for me.', extra=('--json',))
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(out), self.evidence())          # only the JSON on standard output

    def test_a_failed_check_is_never_accepted(self):
        def edit(w, routes):
            cur = routes[f'GET /pilot/v1/deals/{D2}']['body']['current']
            cur['signature'] = flip(cur['signature'])
        self.joined()
        server = self.serve(self.offer_routes(edit))
        code, out = self.decide('accept')
        self.assertEqual(code, 1)
        self.assertEqual(server.posts, [])
        e = self.evidence()
        self.assertIs(e['respond']['sent'], False)
        self.assertIn('not available', e['respond']['why_not'])
        self.assertEqual(e['offline_checks']['verdict'], 'fail')

    def test_an_ask_profile_with_no_person_at_the_terminal_signs_nothing(self):
        self.joined(approvals='ask')
        server = self.serve(self.offer_routes())
        with mock.patch.object(sys, 'stdin', io.StringIO('y\n')):          # not a terminal: never read
            code, out = self.decide('accept')
        self.assertEqual(code, 3)
        self.assertEqual(server.posts, [])
        e = self.evidence()
        self.assertEqual((e['respond']['sent'], e['respond']['error']), (False, 'approval_unavailable'))

    def test_an_ask_profile_signs_the_exact_terms_shown_only_on_yes(self):
        self.joined(approvals='ask')
        server = self.serve(self.offer_routes())
        for answer, code, posts in (('n', 3, 0), ('yes', 0, 1)):
            with self.subTest(answer=answer), mock.patch.object(sc, '_at_terminal', return_value=True), \
                    mock.patch('builtins.input', return_value=answer) as asked:
                got, out = self.decide('accept')
                self.assertEqual(got, code, out)
                asked.assert_called_once_with('Approve this commitment? [y/N] ')
                self.assertEqual(len(server.posts), posts)
        e = self.evidence()
        self.assertEqual(e['respond']['args']['expected_terms_hash'], e['evaluation']['terms_hash'])
        self.assertEqual(e['respond']['result']['status'], 'agreed')
        self.assertEqual([x['respond']['error'] for x in e['earlier_attempts']], ['owner_declined'])

    def test_a_second_decision_keeps_the_first(self):
        self.joined()
        self.serve(self.offer_routes())
        self.decide('decline', 'First answer.')
        self.decide('decline', 'Second answer.')
        e = self.evidence()
        self.assertEqual(e['rationale'], 'Second answer.')
        self.assertEqual([x['rationale'] for x in e['earlier_attempts']], ['First answer.'])

    def test_usage_errors_send_nothing(self):
        self.joined()
        server = self.serve(self.offer_routes())
        self.assertEqual(self.run_main(['--decide', 'accept', '--reason', 'x'])[0], 2)
        self.assertEqual(self.run_main(['--decide', 'accept', '--deal', D2, '--reason', '  '])[0], 2)
        self.assertEqual(server.log, [])

    def test_scrub_redacts_credentials_and_exact_secrets(self):
        clean, n = sc.scrub({'a': 'token vpo_abc-123 and vpa_x', 'vpa_key': ['secret-hex-value'], 'n': 3},
                            secrets=('secret-hex-value',))
        self.assertEqual(clean, {'a': 'token [redacted] and [redacted]', '[redacted]': ['[redacted]'], 'n': 3})
        self.assertEqual(n, 4)


class Join(Case):
    def test_join_hands_a_sandbox_join_to_valun_in_its_own_folder_then_says_who_you_are(self):
        calls = []

        def fake_main(argv):
            calls.append((argv, os.environ.get('VALUN_HOME')))
            folder = self.home / 'profiles'
            folder.mkdir(parents=True, exist_ok=True)
            (folder / f'{sc.DEFAULT_PROFILE}.json').write_text(json.dumps({
                'server': SERVER, 'participant_id': IDS[PAYEE], 'secret': KEYS[PAYEE]['secret'], 'agent_token': TOKEN,
                'approvals': 'console'}), encoding='utf-8')
            return 0
        server = self.serve({'GET /pilot/v1/me': {'body': {'participant': {'id': IDS[PAYEE], 'handle': 'cee-outsider'}}}})
        with mock.patch('valun.cli.main', side_effect=fake_main):
            code, out = self.run_main(['--server', SERVER, '--join', '--handle', 'Cee-Outsider'])
            self.assertEqual(code, 0, out)
            self.assertEqual(len(calls), 1)
            argv, home = calls[0]
            self.assertEqual(home, str(self.home.resolve()))
            token_file = str(self.home.resolve() / 'valun-owner-token-cee-outsider.txt')
            self.assertEqual(argv, ['--profile', sc.DEFAULT_PROFILE, '--server', SERVER, 'join', '--sandbox', '--handle',
                                    'cee-outsider', '--operator', 'cee-outsider', '--approvals', 'console',
                                    '--owner-token-file', token_file])
            self.assertIn(f'You are cee-outsider ({IDS[PAYEE]}) on {SERVER}, approvals console.', out)
            self.assertNotIn(TOKEN, out)
            # Again: the folder's profile has joined, so it only says who you are.
            code, out = self.run_main(['--join', '--json'])
            self.assertEqual(code, 0)
            self.assertEqual(len(calls), 1)
            self.assertEqual(json.loads(out)['participant_id'], IDS[PAYEE])
        self.assertEqual(server.log, ['GET /pilot/v1/me', 'GET /pilot/v1/me'])

    def test_join_needs_a_handle_and_stops_when_valun_join_fails(self):
        with mock.patch('valun.cli.main', side_effect=AssertionError('not reached')):
            for handle in ([], ['--handle', '../evil'], ['--handle', 'ab'], ['--handle', '1abc']):
                self.assertEqual(self.run_main(['--join', *handle])[0], 2, handle)
        self.assertFalse(self.home.exists(), 'nothing was made for a handle that cannot join')
        with mock.patch('valun.cli.main', return_value=2):
            code, out = self.run_main(['--join', '--handle', 'cee', '--operator', 'Cee Example', '--approvals', 'none'])
        self.assertEqual(code, 2)
        self.assertIn('The join did not finish', out)


if __name__ == '__main__':
    unittest.main()
