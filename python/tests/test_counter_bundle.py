"""Wave 36 (WIRE-SPEC-W36 4): portable offline counter bundles (valun-counter-bundle/1). build_counter_bundle and
verify_counter_bundle over spec/vectors/wave36-counter-bundle.json (generate_wave36_counter_bundle.py), which the
JavaScript client answers alike, verdict for verdict (js/test/counter-bundle.test.js); that no network is read; the card
hash over the issuer's dishonor record (card_verify); and `valun counter export` / `valun counter verify`."""
import contextlib
import copy
import io
import json
import os
import socket
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))

from valun import card_verify  # noqa: E402
from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import presentment as vpr  # noqa: E402

VECTORS_PATH = os.path.join(ROOT, 'spec', 'vectors', 'wave36-counter-bundle.json')
with open(VECTORS_PATH, encoding='utf-8') as _f:
    VECTORS = json.load(_f)
FULL = 'a card whose dishonor record counts two certificates, and those certificates'
ALONE = 'a counter alone (no card, no certificates)'


def _case(name):
    return next(c for c in VECTORS['cases'] if c['name'] == name)


class _NoNetwork:
    """Every socket refused while it is entered: an offline check must not need one."""

    def __enter__(self):
        def refuse(*a, **k):
            raise AssertionError('an offline check opened a network connection')
        self._patches = [mock.patch.object(socket, 'socket', refuse), mock.patch.object(socket, 'create_connection', refuse),
                         mock.patch.object(vc.Client, 'request', refuse)]
        for p in self._patches:
            p.start()
        return self

    def __exit__(self, *exc):
        for p in self._patches:
            p.stop()


class CounterBundleVectorsTest(unittest.TestCase):
    def test_vectors_are_what_the_generator_writes(self):
        out = subprocess.run([sys.executable, os.path.join(ROOT, 'spec', 'vectors', 'generate_wave36_counter_bundle.py'),
                              '--check'], capture_output=True, text=True, cwd=ROOT, timeout=300)
        self.assertEqual(out.returncode, 0, out.stdout + out.stderr)

    def test_every_case_gives_its_verdict(self):
        self.assertEqual(VECTORS['protocol'], vpr.COUNTER_BUNDLE_PROTOCOL)
        codes = {c['expect']['code'] for c in VECTORS['cases']}
        self.assertTrue({None, *vpr.COUNTER_BUNDLE_PROBLEMS} <= codes, {None, *vpr.COUNTER_BUNDLE_PROBLEMS} - codes)
        with _NoNetwork():
            for c in VECTORS['cases']:
                with self.subTest(c['name']):
                    got = vpr.verify_counter_bundle(copy.deepcopy(c['bundle']), c['expected_network'], c['now_ms'])
                    self.assertEqual(got, c['expect'])

    def test_every_build_gives_its_bundle_key_for_key(self):
        for b in VECTORS['builds']:
            with self.subTest(b['name']):
                got = vpr.build_counter_bundle(copy.deepcopy(b['counter_read']), card=copy.deepcopy(b['card']),
                                               protests=copy.deepcopy(b['protests']))
                self.assertEqual(got, b['expect'])
                self.assertEqual(list(got), list(vpr.COUNTER_BUNDLE_FIELDS))
                self.assertEqual(json.dumps(got), json.dumps(b['expect']))

    def test_problems_and_limits_are_the_javascript_words(self):
        with open(os.path.join(ROOT, 'js', 'src', 'presentment.js'), encoding='utf-8') as f:
            js = f.read()
        for code, words in vpr.COUNTER_BUNDLE_PROBLEMS.items():
            self.assertIn(json.dumps(words) if "'" in words else f"'{words}'", js, code)
        for line in vpr.COUNTER_BUNDLE_LIMITS:
            self.assertIn(line[:40], js)


class CounterBundleApiTest(unittest.TestCase):
    def test_full_bundle_reads(self):
        c = _case(FULL)
        v = vpr.verify_counter_bundle(copy.deepcopy(c['bundle']), vc.TESTNET, c['now_ms'])
        self.assertTrue(v['ok'])
        self.assertTrue(v['offline'])
        self.assertEqual((v['dishonored_count'], v['protests_verified'], v['card']['dishonor_verified']), (2, 2, 2))
        self.assertIs(v['card']['issuer_key_listed'], True)
        self.assertEqual(v['issuer_id'], VECTORS['issuer']['id'])
        self.assertEqual(v['counter']['counter_id'], c['bundle']['counter']['counter']['counter_id'])

    def test_a_pinned_key_reaches_the_card_check(self):
        c = _case('a card with a signed mandate and no pinned record key')
        v = vpr.verify_counter_bundle(copy.deepcopy(c['bundle']), None, c['now_ms'], mandate_record_pubkey='02' + '11' * 32)
        self.assertEqual((v['code'], v['card']['code']), ('bad_card', 'invalid_signed_mandate'))

    def test_refused_arguments(self):
        with self.assertRaises(TypeError):
            vpr.verify_counter_bundle(_case(ALONE)['bundle'], 7)
        for read in (None, 'vctr_3636363636363636', [], {}, {'network': vc.TESTNET, 'active': False, 'counter': None}):
            with self.assertRaises(vc.ValunError) as e:
                vpr.build_counter_bundle(read)
            self.assertEqual(e.exception.code, 'bad_arguments')
        read = VECTORS['builds'][0]['counter_read']
        for kw in ({'card': 'card'}, {'protests': 'vpst_x'}, {'protests': [{'state': 'protested', 'protest': None}]}):
            with self.assertRaises(vc.ValunError):
                vpr.build_counter_bundle(copy.deepcopy(read), **kw)

    def test_a_bundle_survives_json(self):
        c = _case(FULL)
        text = json.dumps(c['bundle'], indent=1, ensure_ascii=False)
        self.assertEqual(vpr.verify_counter_bundle(json.loads(text), None, c['now_ms']), c['expect'])


class CardDishonorHashTest(unittest.TestCase):
    """card_hash covers dishonored_own_note when its count is positive, as the server's cardHash and cardHashOf do: a
    card with a dishonor did not verify before Wave 36 (card_hash_mismatch), and one with it erased must not now."""

    def test_the_hash_covers_a_nonempty_record_only(self):
        card = _case(FULL)['bundle']['card']
        self.assertTrue(card_verify.verify_card_packet(copy.deepcopy(card))['valid'])
        self.assertEqual(list(card_verify.card_hash_content(card)), ['card', 'network', 'agent', 'mandate', 'dishonored_own_note'])
        clean = _case('a counter with a clean card and no certificates')['bundle']['card']
        self.assertEqual(list(card_verify.card_hash_content(clean)), ['card', 'network', 'agent', 'mandate'])
        erased = dict(copy.deepcopy(card), dishonored_own_note={'count': 0, 'protests': []})
        self.assertEqual(card_verify.verify_card_packet(erased)['code'], 'card_hash_mismatch')

    def test_a_record_not_of_its_form(self):
        clean = _case('a counter with a clean card and no certificates')['bundle']['card']
        for bad in (None, [], {'count': 1, 'protests': []}, {'count': '0', 'protests': []}, {'count': 0}, {'count': True, 'protests': []}):
            with self.subTest(bad=bad):
                self.assertIs(card_verify.dishonor_record_of(dict(clean, dishonored_own_note=bad)), False)
        self.assertIsNone(card_verify.dishonor_record_of({'card': 1}))
        card = copy.deepcopy(_case(FULL)['bundle']['card'])
        card['dishonored_own_note']['protests'][0]['protest_id'] = [card['dishonored_own_note']['protests'][0]['protest_id']]
        self.assertIs(card_verify.dishonor_record_of(card), False, 'an id is read as text only')


class CounterBundleCliTest(unittest.TestCase):
    def setUp(self):
        self.home = tempfile.TemporaryDirectory()
        self.env = mock.patch.dict(os.environ, {'VALUN_HOME': self.home.name, 'HOME': self.home.name,
                                                'USERPROFILE': self.home.name})
        self.env.start()

    def tearDown(self):
        self.env.stop()
        self.home.cleanup()

    def run_cli(self, argv, stdin=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            if stdin is not None:
                with mock.patch.object(sys, 'stdin', io.StringIO(stdin)):
                    rc = cli.main(argv)
            else:
                rc = cli.main(argv)
        return rc, out.getvalue(), err.getvalue()

    def write(self, name, value):
        path = os.path.join(self.home.name, name)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(value, f)
        return path

    def test_verify_a_bundle_file_offline(self):
        c = _case(FULL)
        path = self.write('counter.bundle.json', c['bundle'])
        with _NoNetwork():
            rc, out, _ = self.run_cli(['counter', 'verify', path])
        self.assertEqual(rc, 0, out)
        self.assertIn('verifies offline', out)
        self.assertIn('dishonor record: 2 certificate(s)', out)
        self.assertIn('Certificates of dishonor: 2, 2 signed by their holder', out)
        self.assertIn('Directory key match: not checked offline', out)
        with _NoNetwork():
            rc, out, _ = self.run_cli(['counter', 'verify', path, '--json'])
        v = json.loads(out)
        self.assertEqual((rc, v['ok'], v['source'], v['protocol'], v['dishonored_count']),
                         (0, True, 'bundle_file', vpr.COUNTER_BUNDLE_PROTOCOL, 2))

    def test_verify_refuses_a_tampered_bundle(self):
        bad = _case("a certificate left out of the bundle's list")['bundle']
        path = self.write('bad.json', bad)
        with _NoNetwork():
            rc, out, _ = self.run_cli(['counter', 'verify', path])
        self.assertEqual(rc, 1)
        self.assertIn('does NOT verify offline', out)
        self.assertIn('card.dishonored_own_note.count', out)
        with _NoNetwork():
            rc, out, _ = self.run_cli(['counter', 'verify', '-', '--json'], stdin=json.dumps(bad))
        self.assertEqual((rc, json.loads(out)['code']), (1, 'dishonor_mismatch'))

    def test_verify_refuses_what_is_neither_a_file_nor_a_handle(self):
        rc, out, _ = self.run_cli(['counter', 'verify', 'No Such Thing!'])
        self.assertEqual(rc, 1)
        self.assertIn('neither a file nor a handle', out)

    def _server(self, card=True, protests=True, card_error=None, listed=None, registered=None):
        built = VECTORS['builds'][0]
        read, the_card = copy.deepcopy(built['counter_read']), copy.deepcopy(built['card'])
        certs = [vpr.protest_of(p) for p in built['protests']]
        calls = []

        def counter_get(self_, who):
            calls.append(('counter', who))
            return copy.deepcopy(read)

        def card_get(self_, who, proof=False):
            calls.append(('card', who, proof))
            if card_error:
                raise vc.ValunError(card_error, 'no card for you')
            return copy.deepcopy(the_card) if card else {'not': 'a card'}

        def presentments_list(self_, issuer=None, holder=None, state=None):
            calls.append(('presentments', issuer, state))
            rows = listed if listed is not None else [{'state': 'protested', 'protest': copy.deepcopy(p)} for p in certs]
            return {'network': vc.TESTNET, 'total': len(rows), 'presentments': rows if protests else []}

        patches = [mock.patch.object(vc.Client, 'counter_get', counter_get), mock.patch.object(vc.Client, 'card', card_get),
                   mock.patch.object(vc.Client, 'presentments_list', presentments_list),
                   mock.patch.object(vc.Client, '_registered_key',
                                     return_value=registered or read['counter']['issuer']['pubkey']),
                   mock.patch.object(vc.Client, 'request', side_effect=AssertionError('unexpected request')),
                   mock.patch.object(vpr, 'verify_counter_bundle',
                                     wraps=lambda b, n=None, t=None, **k: _ORIG_VERIFY(b, n, VECTORS['now_ms'], **k))]
        return patches, calls, built

    def _run(self, argv, **server):
        patches, calls, built = self._server(**server)
        with contextlib.ExitStack() as stack:
            for p in patches:
                stack.enter_context(p)
            rc, out, err = self.run_cli(argv)
        return rc, out, err, calls, built

    def test_export_writes_a_bundle_that_verifies_anywhere(self):
        path = os.path.join(self.home.name, 'out', 'counter.bundle.json')
        os.makedirs(os.path.dirname(path))
        rc, out, _err, calls, built = self._run(['counter', 'export', 'vector-issuer', '-o', path])
        self.assertEqual(rc, 0, out)
        self.assertIn('Wrote ' + path, out)
        self.assertIn('valun counter verify ' + path, out)
        issuer = built['counter_read']['participant_id']
        self.assertEqual(calls, [('counter', 'vector-issuer'), ('card', issuer, True), ('presentments', issuer, 'protested')])
        with open(path, encoding='utf-8') as f:
            written = json.load(f)
        self.assertEqual(written, built['expect'])
        with _NoNetwork():
            v = vpr.verify_counter_bundle(written, vc.TESTNET, VECTORS['now_ms'])
        self.assertTrue(v['ok'])
        self.assertEqual(v['dishonored_count'], 2)

    def test_export_json_and_stdout(self):
        path = os.path.join(self.home.name, 'c.json')
        rc, out, _err, _calls, _built = self._run(['counter', 'export', 'vector-issuer', '-o', path, '--json'])
        report = json.loads(out)
        self.assertEqual((rc, report['file'], report['check']['ok'], report['notes']), (0, path, True, []))
        rc, out, _err, _calls, built = self._run(['counter', 'export', 'vector-issuer'])
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out), built['expect'])

    def test_export_leaves_out_what_it_may_not_read(self):
        rc, out, err, _calls, built = self._run(['counter', 'export', 'vector-issuer'], card_error='card_not_public')
        self.assertEqual(rc, 0, out + err)
        bundle = json.loads(out)
        self.assertIsNone(bundle['card'])
        self.assertEqual(len(bundle['protests']), 2)
        self.assertIn('card not included', err)
        self.assertTrue(vpr.verify_counter_bundle(bundle, None, VECTORS['now_ms'])['ok'])

    def test_export_falls_back_to_the_cards_record(self):
        # The server's list misses a certificate the card counts: the card's own record is exported instead.
        built = VECTORS['builds'][0]
        rows = [{'state': 'protested', 'protest': vpr.protest_of(built['protests'][0])}]
        rc, out, err, _calls, _built = self._run(['counter', 'export', 'vector-issuer'], listed=rows)
        self.assertEqual(rc, 0, out + err)
        bundle = json.loads(out)
        self.assertEqual(len(bundle['protests']), 2)
        self.assertIn("the card's own dishonor record included instead", err)
        self.assertTrue(vpr.verify_counter_bundle(bundle, None, VECTORS['now_ms'])['ok'])

    def test_verify_by_handle_reads_the_server_and_the_directory_key(self):
        rc, out, _err, _calls, _built = self._run(['counter', 'verify', 'vector-issuer', '--json'])
        v = json.loads(out)
        self.assertEqual((rc, v['ok'], v['source'], v['issuer_key_registered']), (0, True, 'server', True))
        rc, out, _err, _calls, _built = self._run(['counter', 'verify', 'vector-issuer'], registered='02' + '11' * 32)
        self.assertEqual(rc, 1)
        self.assertIn("NOT the issuer's registered key now", out)

    def test_export_refuses_a_bad_name(self):
        rc, out, _ = self.run_cli(['counter', 'export', 'Not A Handle!'])
        self.assertEqual(rc, 1)
        self.assertIn('nothing was written', out)


_ORIG_VERIFY = vpr.verify_counter_bundle


if __name__ == '__main__':
    unittest.main()
