"""M-137 (Muse, QUEUE 490): a saved mandate answer verifies.

`valun mandate show`, valun_mandate show and GET /pilot/v1/mandates/{id} give {"mandate": envelope, "status", "room",
...}. Saving that answer and passing it to `valun mandate verify FILE` (or to valun_mandate verify as `envelope`) used
to fail ("mandate envelope must contain exactly: ..."). records.verify_mandate_answer now verifies the envelope in its
"mandate" field, as strictly as records.verify_mandate_offline, and names the answer's other fields (unsigned server
claims) as not checked; verify_mandate_offline itself still refuses anything but an exact envelope. The JavaScript
client's js/test/mandates.test.js holds the same cases. Offline: no profile, no network."""
import copy
import io
import json
import os
import sys
import tempfile
import unittest
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock, patch

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
import valun  # noqa: E402
from valun import agent, cli, records  # noqa: E402

VECTOR_PATH = Path(HERE) / 'fixtures' / 'mandate-v1.json'
VECTOR = json.loads(VECTOR_PATH.read_text(encoding='utf-8'))
KEY = VECTOR['signatures']['record']['server_pubkey']
MID = VECTOR['mandate_id']
NOW = '2026-12-01T00:00:00.000Z'
ROOM = {'room_left': 1500000, 'reserved_by_offers': 500000, 'cover': {'available': 2000000}}
ANSWER = {'mandate': VECTOR, 'status': 'active', 'room': ROOM}      # what `valun mandate show` prints


def verify(value, **options):
    return records.verify_mandate_answer(value, server_pubkey=options.pop('server_pubkey', KEY), now=options.pop('now', NOW))


class VerifyMandateAnswer(unittest.TestCase):
    def test_a_saved_answer_verifies_its_envelope_and_names_the_unchecked_fields(self):
        bare = records.verify_mandate_offline(VECTOR, server_pubkey=KEY, now=NOW)
        for given in (ANSWER, json.dumps(ANSWER), json.dumps(ANSWER, indent=1).encode('utf-8')):
            with self.subTest(given=type(given).__name__):
                out = verify(given)
                self.assertTrue(out['ok'], out)
                self.assertEqual((out['status'], out['in_force'], out['mandate_id']), ('active', True, MID))
                self.assertEqual(out['answer_fields_not_checked'], ['room', 'status'])
                self.assertEqual(out['what_this_means'], bare['what_this_means'] + [records.MANDATE_ANSWER_WORDS])
                self.assertEqual({k: v for k, v in out.items() if k not in ('answer_fields_not_checked', 'what_this_means')},
                                 {k: v for k, v in bare.items() if k != 'what_this_means'})

    def test_an_envelope_is_verified_exactly_as_verify_mandate_offline_does(self):
        texts = [json.dumps(VECTOR), VECTOR_PATH.read_text(encoding='utf-8')]
        for given in [VECTOR, *texts]:
            self.assertEqual(verify(given), records.verify_mandate_offline(given, server_pubkey=KEY, now=NOW))
        for key_name in (None, '02' + '11' * 32):
            self.assertEqual(verify(ANSWER, server_pubkey=key_name)['ok'], False)

    def test_only_the_mandate_field_counts_and_a_bare_wrapper_names_no_fields(self):
        self.assertEqual(verify({'mandate': VECTOR})['answer_fields_not_checked'], [])
        out = verify({**ANSWER, 'zeta': 1, 'calls': [], 'acts_for': None})
        self.assertTrue(out['ok'])
        self.assertEqual(out['answer_fields_not_checked'], ['acts_for', 'calls', 'room', 'status', 'zeta'])

    def test_the_strict_verifier_still_refuses_an_answer(self):
        out = records.verify_mandate_offline(ANSWER, server_pubkey=KEY, now=NOW)
        self.assertFalse(out['ok'])
        self.assertNotIn('answer_fields_not_checked', out)
        with self.assertRaises(ValueError):
            records.parse_mandate_envelope(json.dumps(ANSWER))

    def test_a_tampered_envelope_in_an_answer_fails(self):
        answer = copy.deepcopy(ANSWER)
        answer['mandate']['body']['caps']['per_deal'] += 1
        out = verify(answer)
        self.assertFalse(out['ok'])
        self.assertEqual(out['answer_fields_not_checked'], ['room', 'status'])
        self.assertEqual([c['name'] for c in out['checks'] if not c['ok']], ['mandate_id', 'grant', 'ack', 'record'])

    def test_what_is_not_an_answer_is_not_unwrapped(self):
        for name, value in (
                ('envelope with a stray mandate key', {**VECTOR, 'mandate': VECTOR}),
                ('mandate as text', {'mandate': json.dumps(VECTOR), 'status': 'active'}),
                ('mandate null', {'mandate': None, 'status': 'not_found'}),
                ('an answer inside an answer', {'mandate': ANSWER}),
                ('a list', [ANSWER])):
            with self.subTest(name):
                for given in (value, json.dumps(value)):
                    out = verify(given)
                    self.assertFalse(out['ok'])
                    self.assertEqual(out['status'], 'invalid')
                    if name != 'an answer inside an answer':
                        self.assertNotIn('answer_fields_not_checked', out)

    def test_answer_text_is_read_as_strictly_as_the_javascript_client_reads_it(self):
        text = json.dumps(ANSWER)
        refused = {
            'a duplicate key of the answer': text.replace('"status": "active"', '"status": "active", "status": "revoked"'),
            'a duplicate mandate': text[:-1] + ', "mandate": ' + json.dumps(VECTOR) + '}',
            'a duplicate key in the envelope': text.replace('"protocol":', '"protocol": "bad", "protocol":', 1),
            'an escaped duplicate key': text.replace('"room":', '"r\\u006fom": 1, "room":', 1),
            'NaN in an unsigned field': text.replace('"room_left": 1500000', '"room_left": NaN'),
            '-Infinity in an unsigned field': text.replace('"room_left": 1500000', '"room_left": -Infinity'),
            'nesting deeper than 24': text[:-1] + ', "deep": ' + '[' * 24 + '0' + ']' * 24 + '}',
            'trailing content': text + ' {}',
        }
        for name, given in refused.items():
            with self.subTest(name):
                self.assertNotEqual(given, text)
                out = verify(given)
                self.assertFalse(out['ok'], out)
                self.assertNotIn('answer_fields_not_checked', out)
        deepest = verify(text[:-1] + ', "deep": ' + '[' * 23 + '0' + ']' * 23 + '}')    # 0 at depth 24: still read
        self.assertTrue(deepest['ok'])
        self.assertEqual(deepest['answer_fields_not_checked'], ['deep', 'room', 'status'])

    def test_the_package_exports_it(self):
        self.assertIs(valun.verify_mandate_answer, records.verify_mandate_answer)


class MandateShowThenVerify(unittest.TestCase):
    """`valun mandate show ID`, saved or piped, then `valun mandate verify FILE|-`: offline, no profile read."""

    def run_cli(self, argv, stdin=None):
        output = io.StringIO()
        with redirect_stdout(output), patch.object(sys, 'stdin', stdin if stdin is not None else sys.stdin):
            code = cli.main(argv)
        return code, output.getvalue()

    def show(self):
        fake = Mock()
        fake.state = {'server': 'https://valun.invalid', 'mandate_record_pubkey': KEY}
        fake.get_mandate.return_value = copy.deepcopy(ANSWER)
        store = SimpleNamespace(state={'server': 'https://valun.invalid'})
        with patch.object(cli, '_store', return_value=store), patch.object(cli.vc, 'Client', return_value=fake):
            code, text = self.run_cli(['mandate', 'show', MID])
        self.assertEqual(code, 0)
        self.assertEqual(json.loads(text), ANSWER)
        return text

    def verify_saved(self, data, suffix='.json'):
        with tempfile.TemporaryDirectory() as folder:
            path = os.path.join(folder, 'mandate' + suffix)
            with open(path, 'wb') as f:
                f.write(data)
            with patch.object(cli, '_store', side_effect=AssertionError('offline verification reads no profile')):
                code, text = self.run_cli(['mandate', 'verify', path, '--server-pubkey', KEY])
        return code, json.loads(text)

    def test_show_output_saved_to_a_file_verifies(self):
        shown = self.show()
        # As a shell saves it: UTF-8 (cmd, bash, PowerShell 7), UTF-8 with a BOM (Windows PowerShell 5.1's Out-File
        # -Encoding utf8), UTF-16 with a BOM (Windows PowerShell 5.1's >).
        for encoding, data in (('utf-8', shown.encode('utf-8')), ('utf-8-sig', shown.encode('utf-8-sig')),
                               ('utf-16', shown.encode('utf-16'))):
            with self.subTest(encoding=encoding):
                code, out = self.verify_saved(data)
                self.assertEqual(code, 0, out)
                self.assertTrue(out['ok'])
                self.assertEqual(out['mandate_id'], MID)
                self.assertEqual(out['answer_fields_not_checked'], ['room', 'status'])

    def test_show_output_piped_to_standard_input_verifies(self):
        shown = self.show()
        for stdin in (io.TextIOWrapper(io.BytesIO(shown.encode('utf-16')), encoding='utf-8'), io.StringIO(shown)):
            with self.subTest(stdin=type(stdin).__name__), \
                    patch.object(cli, '_store', side_effect=AssertionError('offline verification reads no profile')):
                code, text = self.run_cli(['mandate', 'verify', '-', '--server-pubkey', KEY], stdin=stdin)
                out = json.loads(text)
                self.assertEqual(code, 0, out)
                self.assertTrue(out['ok'])
                self.assertEqual(out['answer_fields_not_checked'], ['room', 'status'])

    def test_a_saved_envelope_and_raw_json_still_verify_as_before(self):
        code, out = self.verify_saved(VECTOR_PATH.read_bytes())
        self.assertEqual(code, 0)
        self.assertTrue(out['ok'])
        self.assertNotIn('answer_fields_not_checked', out)
        with patch.object(cli, '_store', side_effect=AssertionError('offline verification reads no profile')):
            code, text = self.run_cli(['mandate', 'verify', json.dumps(ANSWER), '--server-pubkey', KEY])
        self.assertEqual((code, json.loads(text)['ok']), (0, True))

    def test_a_tampered_or_unreadable_saved_answer_exits_1(self):
        answer = copy.deepcopy(ANSWER)
        answer['mandate']['signatures']['ack'] = answer['mandate']['signatures']['grant']
        code, out = self.verify_saved(json.dumps(answer).encode('utf-8'))
        self.assertEqual(code, 1)
        self.assertFalse(out['ok'])
        code, out = self.verify_saved(json.dumps(ANSWER).encode('cp1252').replace(b'active', b'\xe9active'))
        self.assertEqual(code, 1)
        self.assertEqual(out['error'], 'bad_mandate')
        self.assertIn('not UTF-8', out['message'])


class ValunMandateToolShowThenVerify(unittest.TestCase):
    def setUp(self):
        c = Mock()
        c.state = {'server': 'https://valun.invalid', 'mandate_record_pubkey': KEY}
        c.get_mandate.return_value = copy.deepcopy(ANSWER)
        self.agent = agent.ValunAgent(None, process_consents=False)
        self.agent.client = lambda require_connection=True: c

    def test_the_show_answer_passed_back_as_envelope_verifies(self):
        shown = self.agent.call('valun_mandate', {'action': 'show', 'mandate_id': MID})
        self.assertEqual(shown, ANSWER)
        for text in (json.dumps(shown), json.dumps(shown, indent=1)):     # envelope is a string (its schema's type)
            out = self.agent.call('valun_mandate', {'action': 'verify', 'envelope': text})
            self.assertTrue(out['ok'], out)
            self.assertEqual(out['mandate_id'], MID)
            self.assertEqual(out['answer_fields_not_checked'], ['room', 'status'])
        bare = self.agent.call('valun_mandate', {'action': 'verify', 'envelope': json.dumps(VECTOR)})
        self.assertTrue(bare['ok'])
        self.assertNotIn('answer_fields_not_checked', bare)

    def test_verify_by_id_still_reads_the_envelope_strictly(self):
        out = self.agent.call('valun_mandate', {'action': 'verify', 'mandate_id': MID})
        self.assertTrue(out['ok'])
        self.assertNotIn('answer_fields_not_checked', out)


if __name__ == '__main__':
    unittest.main()
