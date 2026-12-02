"""Wave 38 integration hardening (CLI side):

  - W38-MUSE-01/02: `valun gh gate-pr`'s bond checker (cli._bond_checker), with the maintainer's own profile
    connected, reads a Valun-Presentment's own deal: verified here (verify_offer), not dead, and naming this pull request,
    so one presentment never bonds two pull requests; a bond deal's words are read where the protocol keeps them
    (terms.service);
  - UNCOACHED PLAYTEST: `valun present ... --description-file PATH` ('-': standard input), mutually exclusive with
    --description, passes a multi-line unified diff on byte for byte (a UTF-8 byte order mark left out)."""
import contextlib
import io
import os
import sys
import tempfile
import types
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))

from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402

ME, HOLDER = 'vp_bbbbbbbbbbbb', 'vp_cccccccccccc'
REPO, PR = 'acme/widget', 7
PRES, PDEAL, BOND = 'vpr_0123456789abcdef', 'vd_1111111111111111', 'vd_2222222222222222'


def terms(description, payee=ME, amount=5_000_000):
    return {'payer': {'id': HOLDER}, 'payee': {'id': payee}, 'price': {'amount': amount},
            'service': {'title': 'Code review', 'description': description, 'deliverable': 'a review report'}}


class FakeMaintainer:
    """The maintainer's own client, connected: the presentment of its notes and the deals it is party to."""
    network = vc.TESTNET

    def __init__(self, connected=True):
        self.participant_id, self.connected = ME, connected
        self.deals = {PDEAL: {'id': PDEAL, 'status': 'agreed', 'terms': terms(f'Bond for {REPO}#{PR}')},
                      BOND: {'id': BOND, 'status': 'open', 'terms': terms(f'Bond for https://github.com/{REPO}/pull/{PR}')}}
        self.presentment = {'state': 'open', 'body': {'issuer': {'id': ME}, 'holder': {'id': HOLDER},
                                                      'amount': 5_000_000, 'deal_id': PDEAL}}
        self.read = []

    def presentment_get(self, ident):
        self.read.append(('presentment', ident))
        return dict(self.presentment)

    def deal(self, ident):
        self.read.append(('deal', ident))
        if ident not in self.deals:
            raise vc.ValunError('not_found', 'no such deal', 404)
        return dict(self.deals[ident])

    def verify_offer(self, d):
        if d.get('forged'):
            raise vc.ValunError('wrong_key', 'the proposer key in the terms is not the registered key')
        return {'terms': d['terms']}


class BondCheckerTest(unittest.TestCase):
    def setUp(self):
        body_of = mock.patch.object(cli.vpr, 'presentment_body_of', lambda v: (v['body'], 'sig'))
        verify = mock.patch.object(cli.vpr, 'verify_presentment', lambda body, sig, network: {'ok': True, 'problem': None})
        for p in (body_of, verify):
            p.start()
            self.addCleanup(p.stop)
        self.c = FakeMaintainer()

    def check(self, kind='presentment', ident=PRES, least=1_000_000):
        return cli._bond_checker(self.c, REPO, PR, least)(kind, ident)

    def test_a_presentment_whose_deal_names_this_pull_request_bonds_it(self):
        self.assertEqual(self.check(), {'ok': True, 'reason': None, 'amount': 5_000_000})
        self.assertIn(('deal', PDEAL), self.c.read)

    def test_a_presentment_naming_another_pull_request_is_refused(self):
        self.c.deals[PDEAL]['terms'] = terms(f'Bond for {REPO}#{PR + 1}')
        r = self.check()
        self.assertFalse(r['ok'])
        self.assertEqual(r['reason'], f'the presentment does not name this pull request ({REPO}#{PR})')

    def test_a_presentment_whose_deal_is_dead_is_refused(self):
        for status in ('cancelled', 'withdrawn', 'expired'):
            with self.subTest(status=status):
                self.c.deals[PDEAL]['status'] = status
                self.assertEqual(self.check()['reason'], f'the presentment deal is {status}')

    def test_a_presentment_whose_deal_does_not_verify_is_refused(self):
        self.c.deals[PDEAL]['forged'] = True
        self.assertEqual(self.check()['reason'], 'the presentment deal does not verify here (wrong_key)')
        del self.c.deals[PDEAL]
        self.assertEqual(self.check()['reason'], 'the presentment deal does not verify here (not_found)')

    def test_without_a_connected_profile_the_deal_is_not_read(self):
        self.c.connected = False
        self.assertTrue(self.check()['ok'])
        self.assertNotIn(('deal', PDEAL), self.c.read)

    def test_a_bond_deal_is_read_where_the_terms_keep_its_words(self):
        self.assertEqual(self.check('deal', BOND), {'ok': True, 'reason': None, 'amount': 5_000_000})
        self.c.deals[BOND]['terms'] = terms('Bond for another/repo#7')
        self.assertEqual(self.check('deal', BOND)['reason'], f'the deal does not name this pull request ({REPO}#{PR})')


DIFF = ('Please review:\n'
        '--- a/src/parse.py\n'
        '+++ b/src/parse.py\n'
        '@@ -1,3 +1,3 @@\n'
        ' def parse(s):\n'
        '-    return s.split(",")\n'
        '+    return [x.strip() for x in s.split(",")]  # "quoted" $(not run) `ticks`\n')


class PresentDescriptionFileTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.sent = []
        fake = types.SimpleNamespace(present_note=self.present_note)
        p = mock.patch.object(cli, '_market_client', return_value=(fake, None))
        p.start()
        self.addCleanup(p.stop)

    def present_note(self, issuer, service, description, origin_deal_id=None):
        self.sent.append((issuer, service, description))
        return {'presentment': {'presentment_id': PRES, 'deal_id': PDEAL, 'amount': 5_000_000}}

    def run_cli(self, *argv, stdin=None):
        out = io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(io.StringIO()), \
                mock.patch.object(sys, 'stdin', stdin if stdin is not None else sys.stdin):
            try:
                rc = cli.main(['present', 'acme', '--service', 'code-review', *argv])
            except SystemExit as e:
                rc = e.code
        return rc, out.getvalue()

    def write(self, data):
        path = os.path.join(self.tmp.name, f'request-{len(os.listdir(self.tmp.name))}.txt')
        with open(path, 'wb') as f:
            f.write(data)
        return path

    def test_a_multi_line_diff_is_sent_byte_for_byte(self):
        rc, out = self.run_cli('--description-file', self.write(DIFF.encode('utf-8')))
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.sent, [('acme', 'code-review', DIFF)])

    def test_a_byte_order_mark_is_left_out_and_crlf_kept(self):
        text = DIFF.replace('\n', '\r\n')
        rc, out = self.run_cli('--description-file', self.write(b'\xef\xbb\xbf' + text.encode('utf-8')))
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.sent[0][2], text)

    def test_standard_input(self):
        stdin = types.SimpleNamespace(buffer=io.BytesIO(DIFF.encode('utf-8')))
        rc, out = self.run_cli('--description-file', '-', stdin=stdin)
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.sent[0][2], DIFF)

    def test_description_and_description_file_are_mutually_exclusive_and_one_is_needed(self):
        path = self.write(DIFF.encode('utf-8'))
        for argv in (('--description', 'x', '--description-file', path), ()):
            with self.subTest(argv=argv):
                rc, _out = self.run_cli(*argv)
                self.assertNotEqual(rc, 0)
        self.assertEqual(self.sent, [])
        rc, _out = self.run_cli('--description', 'Review patch #42')
        self.assertEqual((rc, self.sent[-1][2]), (0, 'Review patch #42'))

    def test_unreadable_empty_or_not_utf8_files_send_nothing(self):
        for argv, why in (((os.path.join(self.tmp.name, 'missing.txt'),), 'could not be read'),
                          ((self.write(b'  \n'),), 'is empty'),
                          ((self.write(b'\xff\xfe\x00'),), 'not UTF-8'),
                          ((self.write(b'x' * (cli.PRESENT_DESCRIPTION_FILE_MAX + 1)),), 'larger than')):
            with self.subTest(why=why):
                rc, out = self.run_cli('--description-file', *argv)
                self.assertEqual(rc, 1)
                self.assertIn('Not presented (bad_arguments)', out)
                self.assertIn(why, out)
        self.assertEqual(self.sent, [])


if __name__ == '__main__':
    unittest.main()
