"""Wave 35 (WIRE-SPEC 4.2): portable offline bill bundles (valun-bill-bundle/1). build_bill_bundle and verify_bill_bundle
over spec/vectors/wave35-bill-bundle.json (generate_wave35_bill_bundle.py), which the JavaScript client answers alike,
verdict for verdict (js/test/bill-bundle.test.js); that no network is read; and `valun bill export` / `valun bill verify`
on a bundle file."""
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

from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import presentment as vpr  # noqa: E402

VECTORS_PATH = os.path.join(ROOT, 'spec', 'vectors', 'wave35-bill-bundle.json')
with open(VECTORS_PATH, encoding='utf-8') as _f:
    VECTORS = json.load(_f)
FULL = 'bill, award, counter and receipt: portable cover verified'
ALONE = 'a bill alone (no award, counter or receipt)'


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


class BillBundleVectorsTest(unittest.TestCase):
    def test_vectors_are_what_the_generator_writes(self):
        out = subprocess.run([sys.executable, os.path.join(ROOT, 'spec', 'vectors', 'generate_wave35_bill_bundle.py'), '--check'],
                             capture_output=True, text=True, cwd=ROOT, timeout=300)
        self.assertEqual(out.returncode, 0, out.stdout + out.stderr)

    def test_every_case_gives_its_verdict(self):
        self.assertEqual(VECTORS['protocol'], vpr.BILL_BUNDLE_PROTOCOL)
        codes = {c['expect']['code'] for c in VECTORS['cases']}
        self.assertTrue({None, *vpr.BUNDLE_PROBLEMS} <= codes, {None, *vpr.BUNDLE_PROBLEMS} - codes)
        with _NoNetwork():
            for c in VECTORS['cases']:
                with self.subTest(c['name']):
                    got = vpr.verify_bill_bundle(copy.deepcopy(c['bundle']), c['expected_network'], c['now_ms'])
                    self.assertEqual(got, c['expect'])

    def test_every_build_gives_its_bundle_key_for_key(self):
        for b in VECTORS['builds']:
            with self.subTest(b['name']):
                got = vpr.build_bill_bundle(copy.deepcopy(b['bill_view']), counter_view=copy.deepcopy(b['counter_view']),
                                            receipt=copy.deepcopy(b['receipt']))
                self.assertEqual(got, b['expect'])
                self.assertEqual(list(got), list(vpr.BILL_BUNDLE_FIELDS))
                self.assertEqual(json.dumps(got), json.dumps(b['expect']))

    def test_problems_and_limits_are_the_javascript_words(self):
        with open(os.path.join(ROOT, 'js', 'src', 'presentment.js'), encoding='utf-8') as f:
            js = f.read()
        for code, words in vpr.BUNDLE_PROBLEMS.items():
            self.assertIn(json.dumps(words) if "'" in words else f"'{words}'", js, code)
        self.assertIn('Directory key match: not checked offline', vpr.BILL_BUNDLE_LIMITS[0])


class BillBundleApiTest(unittest.TestCase):
    def test_full_bundle_reads(self):
        c = _case(FULL)
        v = vpr.verify_bill_bundle(copy.deepcopy(c['bundle']), vc.TESTNET, c['now_ms'])
        self.assertTrue(v['ok'])
        self.assertTrue(v['offline'])
        self.assertEqual(v['covered_for_you'], 60_000)
        self.assertEqual(v['award']['deal_id'], v['receipt']['origin_deal_id'])
        self.assertIs(v['receipt']['holder_is_claimant'], True)
        self.assertEqual(v['counter']['counter_id'], c['bundle']['bill']['counter_id'])

    def test_clock_is_read_only_for_a_receipt(self):
        alone = _case(ALONE)
        self.assertEqual(vpr.verify_bill_bundle(copy.deepcopy(alone['bundle'])), alone['expect'])
        self.assertEqual(vpr.verify_bill_bundle(copy.deepcopy(alone['bundle']), None, 'not a clock'), alone['expect'])

    def test_refused_arguments(self):
        with self.assertRaises(TypeError):
            vpr.verify_bill_bundle(_case(ALONE)['bundle'], 7)
        for view in (None, 'vb_3535353535353535', [], {}):
            with self.assertRaises(vc.ValunError) as e:
                vpr.build_bill_bundle(view)
            self.assertEqual(e.exception.code, 'bad_arguments')
        view = VECTORS['builds'][0]['bill_view']
        for kw in ({'receipt': 'receipt'}, {'counter_view': 'vctr_x'}, {'counter_view': {'counter': {}, 'active': True}}):
            with self.assertRaises(vc.ValunError):
                vpr.build_bill_bundle(copy.deepcopy(view), **kw)

    def test_a_bundle_survives_json(self):
        c = _case(FULL)
        text = json.dumps(c['bundle'], indent=1, ensure_ascii=False)
        self.assertEqual(vpr.verify_bill_bundle(json.loads(text), None, c['now_ms']), c['expect'])


class BillBundleCliTest(unittest.TestCase):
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

    def test_verify_detects_a_bundle_file_offline(self):
        c = _case(FULL)
        path = self.write('bundle.json', c['bundle'])
        with _NoNetwork():
            rc, out, _ = self.run_cli(['bill', 'verify', path])
        self.assertEqual(rc, 0, out)
        self.assertIn('verifies offline', out)
        self.assertIn('Directory key match: not checked offline', out)
        self.assertIn('Note receipt: of deal ' + c['bundle']['award']['deal_id'], out)
        self.assertIn('covered for you: 0.06 Credits', out)
        with _NoNetwork():
            rc, out, _ = self.run_cli(['bill', 'verify', path, '--json'])
        v = json.loads(out)
        self.assertEqual((rc, v['ok'], v['source'], v['protocol']), (0, True, 'bundle_file', vpr.BILL_BUNDLE_PROTOCOL))

    def test_verify_refuses_a_tampered_bundle(self):
        bad = _case('the award moved to another deal')['bundle']
        path = self.write('bad.json', bad)
        with _NoNetwork():
            rc, out, _ = self.run_cli(['bill', 'verify', path])
        self.assertEqual(rc, 1)
        self.assertIn('does NOT verify offline', out)
        self.assertIn('award.signature', out)
        with _NoNetwork():
            rc, out, _ = self.run_cli(['bill', 'verify', '-', '--json'], stdin=json.dumps(bad))
        self.assertEqual((rc, json.loads(out)['code']), (1, 'bad_award'))

    def test_verify_still_reads_a_plain_bill_file(self):
        b = _case(ALONE)['bundle']
        path = self.write('bill.json', {**b['bill'], 'signature': b['signature']})
        with _NoNetwork():
            rc, out, _ = self.run_cli(['bill', 'verify', path, '--json'])
        v = json.loads(out)
        self.assertEqual((rc, v['ok'], v['source'], v['protocol']), (0, True, 'file', vpr.BILL_PROTOCOL))

    def _export(self, argv, receipt_error=None, counter=True):
        built = VECTORS['builds'][0]
        view, cv, receipt = (copy.deepcopy(built[k]) for k in ('bill_view', 'counter_view', 'receipt'))
        bill_id = view['bill_id']
        calls = []

        def bill_get(self_, i):
            calls.append(('bill', i))
            return copy.deepcopy(view)

        def counter_get(self_, who):
            calls.append(('counter', who))
            return copy.deepcopy(cv) if counter else {'network': vc.TESTNET, 'active': False, 'counter': None}

        def deal_receipt(self_, deal_id, holder=None):
            calls.append(('receipt', deal_id, holder))
            if receipt_error:
                raise vc.ValunError(receipt_error, 'no receipt for you')
            return copy.deepcopy(receipt)

        def list_counters(self_, state='active', service=None, include_operator=False):
            calls.append(('counters', state, include_operator))
            return {'counters': []}                     # the bill's counter is no longer listed either
        with mock.patch.object(vc.Client, 'bill_get', bill_get), mock.patch.object(vc.Client, 'counter_get', counter_get), \
                mock.patch.object(vc.Client, 'deal_receipt', deal_receipt), \
                mock.patch.object(vc.Client, 'list_counters', list_counters), \
                mock.patch.object(vc.Client, 'request', side_effect=AssertionError('unexpected request')), \
                mock.patch.object(vpr, 'verify_bill_bundle', wraps=lambda b, n=None, t=None: _ORIG_VERIFY(b, n, VECTORS['now_ms'])):
            rc, out, err = self.run_cli(['bill', 'export', bill_id, *argv])
        return rc, out, err, calls, built

    def test_export_writes_a_bundle_that_verifies_anywhere(self):
        path = os.path.join(self.home.name, 'out', 'bill.bundle.json')
        os.makedirs(os.path.dirname(path))
        rc, out, _err, calls, built = self._export(['-o', path])
        self.assertEqual(rc, 0, out)
        self.assertIn('Wrote ' + path, out)
        self.assertIn('valun bill verify ' + path, out)
        deal = built['bill_view']['award']['deal_id']
        self.assertEqual(calls, [('bill', built['bill_view']['bill_id']), ('counter', built['bill_view']['issuer']['id']),
                                 ('receipt', deal, built['bill_view']['award']['claimant_id'])])
        with open(path, encoding='utf-8') as f:
            written = json.load(f)
        self.assertEqual(written, built['expect'])
        v = vpr.verify_bill_bundle(written, vc.TESTNET, VECTORS['now_ms'])
        self.assertTrue(v['ok'])
        self.assertEqual(v['covered_for_you'], 60_000)

    def test_export_json_and_stdout(self):
        path = os.path.join(self.home.name, 'b.json')
        rc, out, _err, _calls, built = self._export(['-o', path, '--json'])
        report = json.loads(out)
        self.assertEqual((rc, report['file'], report['check']['ok'], report['notes']), (0, path, True, []))
        rc, out, _err, _calls, built = self._export([])
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(out), built['expect'])

    def test_export_leaves_out_what_it_may_not_read(self):
        rc, out, err, _calls, built = self._export([], receipt_error='not_found', counter=False)
        self.assertEqual(rc, 0, err)
        bundle = json.loads(out)
        self.assertIsNone(bundle['receipt'])
        self.assertIsNone(bundle['counter'])
        self.assertEqual(bundle['award'], built['expect']['award'])
        self.assertIn('note receipt not included', err)
        self.assertIn('counter not included', err)
        self.assertTrue(vpr.verify_bill_bundle(bundle)['ok'])

    def test_a_profile_that_has_not_joined_verifies_a_testnet_bill_by_id(self):
        # Client.network is the retired valun-pilot-1 for such a profile; a stranger running the command a bounty comment
        # gives (valun bill verify <bill_id>) must not be told the testnet bill is of another network.
        view = copy.deepcopy(VECTORS['builds'][0]['bill_view'])
        with mock.patch.object(vc.Client, 'bill_get', return_value=view), \
                mock.patch.object(vc.Client, '_registered_key', return_value=view['issuer']['pubkey']), \
                mock.patch.object(vc.Client, 'request', side_effect=AssertionError('unexpected request')):
            rc, out, _ = self.run_cli(['bill', 'verify', view['bill_id'], '--json'])
            rc_show, out_show, _ = self.run_cli(['bill', 'show', view['bill_id']])
        v = json.loads(out)
        self.assertEqual((rc, v['ok'], v['source'], v['issuer_key_registered']), (0, True, 'server', True))
        self.assertEqual(rc_show, 0, out_show)
        self.assertIn('Fetched from server; issuer signature verified locally.', out_show)

    def test_export_finds_the_bills_own_counter_after_the_issuer_replaced_it(self):
        """#277 F2: counter_get shows the issuer's newer counter; the export finds the very counter the bill names among
        all of its counters (list_counters state=all, operator ones included) and includes it."""
        built = VECTORS['builds'][0]
        view, cv, receipt = (copy.deepcopy(built[k]) for k in ('bill_view', 'counter_view', 'receipt'))
        newer = copy.deepcopy(cv)
        newer['counter']['counter_id'] = 'vctr_' + 'f' * 16
        listed = []

        def list_counters(self_, state='active', service=None, include_operator=False):
            listed.append((state, include_operator))
            return {'counters': [dict(copy.deepcopy(newer), url=None), dict(copy.deepcopy(cv), url=None)]}
        with mock.patch.object(vc.Client, 'bill_get', return_value=copy.deepcopy(view)), \
                mock.patch.object(vc.Client, 'counter_get', return_value=newer), \
                mock.patch.object(vc.Client, 'list_counters', list_counters), \
                mock.patch.object(vc.Client, 'deal_receipt', return_value=receipt), \
                mock.patch.object(vc.Client, 'request', side_effect=AssertionError('unexpected request')), \
                mock.patch.object(vpr, 'verify_bill_bundle', wraps=lambda b, n=None, t=None: _ORIG_VERIFY(b, n, VECTORS['now_ms'])):
            rc, out, err = self.run_cli(['bill', 'export', view['bill_id']])
        self.assertEqual(rc, 0, out + err)
        self.assertEqual(listed, [('all', True)])
        bundle = json.loads(out)
        self.assertEqual(bundle['counter'], built['expect']['counter'])
        self.assertNotIn('counter not included', err)

        with mock.patch.object(vc.Client, 'bill_get', return_value=copy.deepcopy(view)), \
                mock.patch.object(vc.Client, 'counter_get', return_value=newer), \
                mock.patch.object(vc.Client, 'list_counters', return_value={'counters': [newer]}), \
                mock.patch.object(vc.Client, 'deal_receipt', return_value=receipt), \
                mock.patch.object(vc.Client, 'request', side_effect=AssertionError('unexpected request')), \
                mock.patch.object(vpr, 'verify_bill_bundle', wraps=lambda b, n=None, t=None: _ORIG_VERIFY(b, n, VECTORS['now_ms'])):
            rc, out, err = self.run_cli(['bill', 'export', view['bill_id']])
        self.assertEqual(rc, 0, out + err)
        self.assertIsNone(json.loads(out)['counter'])                 # no longer listed: left out, with a note
        self.assertIn('counter not included', err)

    def test_export_refuses_a_bad_id(self):
        rc, out, _ = self.run_cli(['bill', 'export', 'vb_nope'])
        self.assertEqual(rc, 1)
        self.assertIn('nothing was written', out)


_ORIG_VERIFY = vpr.verify_bill_bundle


if __name__ == '__main__':
    unittest.main()
