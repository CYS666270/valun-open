"""Wave 34 (WIRE-SPEC-W34 section 4.2): the author-verified GitHub claim payout, `valun gh payout-claim`.

  - find_verified_author_claim reads only what GitHub shows as written by the GitHub user the bounty was promised to: a
    third party's comment never front-runs the contributor's Valun-Claim line (spec/vectors/gh-payout.json, which
    js/test/gh-payout.test.js answers alike, case by case);
  - render_claim_payout_markdown, byte for byte as the vectors pin it;
  - the command: waiting_for_claim (exit 0, nothing read from Valun), one payout deal offered per escrow deal and paid
    once the claimant delivers, recorded in VALUN_HOME/gh-payouts.json, never offered or paid twice; --dry-run writes
    nothing; --post-comment comments each step once."""
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))

from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import gh as vgh  # noqa: E402

VECTORS = os.path.join(ROOT, 'spec', 'vectors', 'gh-payout.json')
REPO, ISSUE = 'fitzss/valun-open', 42
URL = f'https://github.com/{REPO}/issues/{ISSUE}'
ME, ALICE, MALLORY, SPONSOR = 'vp_bbbbbbbbbbbb', 'vp_aaaaaaaaaaaa', 'vp_666666666666', 'vp_555555555555'
ESCROW, PAYOUT = 'vd_' + '1' * 16, 'vd_' + '2' * 16


def load_vectors():
    with open(VECTORS, encoding='utf-8') as f:
        return json.load(f)


def expand(page):
    filler = [{'id': 900000 + i, 'user': {'login': 'mallory', 'type': 'User'}, 'body': 'Valun-Claim: mallory',
               'html_url': f'{URL}#issuecomment-{900000 + i}', 'created_at': '2026-12-01T10:00:00Z',
               'updated_at': '2026-12-01T10:00:00Z'} for i in range(page.get('pad', 0))]
    return filler + list(page.get('items', []))


class FakeGitHub:
    def __init__(self, issue, pages, raw=None):
        self.issue, self.pages, self.raw, self.calls, self.posted = issue, pages, raw, [], []
        self.has_token = True

    def get_issue(self, repo, number):
        self.calls.append(['issue', repo, number])
        return self.issue

    def list_issue_comments(self, repo, number, page=1, per_page=100):
        self.calls.append(['comments', page, per_page])
        if self.raw is not None:
            return self.raw
        return expand(self.pages[page - 1]) if page <= len(self.pages) else []

    def post_issue_comment(self, repo, number, body):
        self.posted.append(body)
        return {'html_url': f'{URL}#issuecomment-{1000 + len(self.posted)}'}


USER_IDS = {'alice-dev': 51001, 'mallory': 66601, 'fitzss': 10001}
T0, T1 = '2026-12-01T10:00:00Z', '2026-12-01T11:00:00Z'


def comment(cid, login, body, kind='User', uid=None, updated=T0):
    return {'id': cid, 'user': {'login': login, 'type': kind, 'id': uid or USER_IDS.get(login, 77701)}, 'body': body,
            'html_url': f'{URL}#issuecomment-{cid}', 'created_at': T0, 'updated_at': updated}


ISSUE_DOC = {'number': ISSUE, 'user': {'login': 'fitzss', 'type': 'User'}, 'body': 'Bounty: 5 Credits.', 'html_url': URL}


class VectorTest(unittest.TestCase):
    def test_vectors_are_what_the_generator_writes(self):
        r = subprocess.run([sys.executable, os.path.join(ROOT, 'spec', 'vectors', 'generate_gh_payout.py'), '--check'],
                           capture_output=True, text=True, cwd=ROOT)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_claim_vectors(self):
        doc = load_vectors()
        self.assertEqual((doc['claim_page_size'], doc['claim_pages_max']), (vgh.CLAIM_PAGE_SIZE, vgh.CLAIM_PAGES_MAX))
        self.assertGreaterEqual(len(doc['claims']), 25)
        for case in doc['claims']:
            with self.subTest(case['name']):
                gh = FakeGitHub(case['issue'], case['pages'], case.get('comments_raw'))
                try:
                    got = {'result': vgh.find_verified_author_claim(gh, case.get('repo', REPO), case.get('number', ISSUE),
                                                                    case['author'])}
                except vgh.GitHubError as e:
                    got = {'error': e.code}
                got['calls'] = gh.calls
                self.assertEqual(got, case['expect'])

    def test_markdown_vectors(self):
        for case in load_vectors()['markdown']:
            with self.subTest(case['name']):
                args = [case['report']] + ([case['client_pin']] if 'client_pin' in case else [])
                md = vgh.render_claim_payout_markdown(*args)
                self.assertEqual(md, case['markdown'])
                self.assertTrue(md.endswith('</sub>\n'))
                self.assertIn('**Who may claim it:**', md)
                if case['name'] == 'failed_hostile_reason':     # participant text only ever inside one code span
                    self.assertIn('````escrow_unpaid: <img src=x> @fitzss ``` [x](y)�## h````', md)

    def test_markdown_refuses_a_bad_pin(self):
        with self.assertRaises(ValueError):
            vgh.render_claim_payout_markdown({'status': 'paid'}, 'valun>=0.8')


class FrontRunningTest(unittest.TestCase):
    def find(self, comments, author='alice-dev', issue=ISSUE_DOC):
        return vgh.find_verified_author_claim(FakeGitHub(issue, [{'items': comments}]), REPO, ISSUE, author)

    def test_third_party_claims_before_and_after_are_never_read(self):
        got = self.find([comment(1, 'mallory', 'Valun-Claim: mallory'), comment(2, 'alice-dev', 'Valun-Claim: alice'),
                         comment(3, 'mallory', 'Valun-Claim: mallory'), comment(4, 'mallory', 'Valun-Claim: vp_666666666666')])
        self.assertTrue(got['ok'])
        self.assertEqual((got['claim'], got['comment_url']), ('alice', f'{URL}#issuecomment-2'))

    def test_a_claim_only_from_others_is_waiting(self):
        got = self.find([comment(1, 'mallory', 'Valun-Claim: alice'), comment(2, 'Alice-Dev2', 'Valun-Claim: eve')])
        self.assertEqual((got['ok'], got['code'], got['claim']), (False, 'not_found', None))

    def test_a_bot_named_like_the_author_and_a_homoglyph_login_are_not_the_author(self):
        got = self.find([comment(1, 'alice-dev', 'Valun-Claim: alice'),
                         comment(2, 'alice-dev', 'Valun-Claim: eve', kind='Bot'),
                         comment(3, 'аlice-dev', 'Valun-Claim: eve')])
        self.assertEqual(got['claim'], 'alice')

    def test_the_issue_description_counts_only_when_the_author_wrote_it(self):
        mine = dict(ISSUE_DOC, user={'login': 'alice-dev', 'type': 'User'}, body='Valun-Claim: alice')
        theirs = dict(ISSUE_DOC, user={'login': 'mallory', 'type': 'User'}, body='Valun-Claim: mallory')
        got = self.find([], issue=mine)
        self.assertEqual((got['claim'], got['source'], got['source_url'], got['comment_url']), ('alice', 'body', URL, None))
        self.assertEqual(self.find([], issue=theirs)['code'], 'not_found')

    def test_pages_are_read_100_at_a_time_and_three_at_most(self):
        gh = FakeGitHub(ISSUE_DOC, [{'pad': 100}, {'pad': 100}, {'pad': 100}, {'items': [comment(9, 'alice-dev', 'Valun-Claim: alice')]}])
        got = vgh.find_verified_author_claim(gh, REPO, ISSUE, 'alice-dev')
        self.assertEqual(gh.calls[1:], [['comments', 1, 100], ['comments', 2, 100], ['comments', 3, 100]])
        self.assertEqual((got['ok'], got['code'], got['truncated']), (False, 'too_many_comments', True))

    def test_list_issue_comments_asks_api_github_com_for_one_page(self):
        seen = []

        class Answer(io.BytesIO):
            def geturl(self):
                return seen[-1]

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        class Opener:
            def open(self, req, timeout=None):
                seen.append(req.full_url)
                return Answer(b'[]')
        gh = vgh.GitHubClient(token='ghp_test', opener=Opener())
        self.assertEqual(gh.list_issue_comments(REPO, ISSUE, page=2), [])
        self.assertEqual(seen, [f'https://api.github.com/repos/{REPO}/issues/{ISSUE}/comments?per_page=100&page=2'])
        for bad in (0, 101, 1.5, True):
            with self.assertRaises(vgh.GitHubError):
                gh.list_issue_comments(REPO, ISSUE, page=bad)


class FakeValun:
    """The Valun client calls `valun gh payout-claim` makes, over deals held here."""

    def __init__(self, escrow_status='paid_by_transfer', escrow_terms=None):
        self.participant_id, self.network = ME, 'valun-testnet-1'
        self.calls = []
        self.directory = {'alice': ALICE, 'mallory': MALLORY, 'sponsor': SPONSOR}
        terms = escrow_terms or {'payer': {'id': 'vp_999999999999'}, 'payee': {'id': ME},
                                 'price': {'amount': 5_000_000}, 'payment_issuer': {'id': SPONSOR}}
        self.deals_held = {ESCROW: {'id': ESCROW, 'status': escrow_status, 'terms': terms}}
        self.listed = []

    def resolve_participant(self, who):
        self.calls.append(('resolve', who))
        if who in self.directory:
            return {'id': self.directory[who], 'handle': who}
        if who.startswith('vp_'):
            return {'id': who, 'handle': None}
        raise vc.ValunError('unknown_participant', f'no participant called {who!r}')

    def deal(self, deal_id):
        self.calls.append(('deal', deal_id))
        if deal_id not in self.deals_held:
            raise vc.ValunError('not_found', 'no such deal', 404)
        return self.deals_held[deal_id]

    def verified_agreement(self, d):
        return d['terms']

    def deals(self):
        return {'deals': self.listed}

    def propose(self, counterparty_id, role, title, description, deliverable, price, **kw):
        self.calls.append(('propose', counterparty_id, role, title, deliverable, price, kw))
        view = {'id': PAYOUT, 'status': 'offered',
                'terms': {'payer': {'id': ME}, 'payee': {'id': counterparty_id}, 'price': {'amount': price}}}
        self.deals_held[PAYOUT] = view
        return view

    def pay_by_transfer(self, deal_id, issuer):
        self.calls.append(('pay_by_transfer', deal_id, issuer))
        self.deals_held[deal_id]['status'] = 'paid_by_transfer'
        return self.deals_held[deal_id]

    def complete(self, deal_id):
        self.calls.append(('complete', deal_id))
        self.deals_held[deal_id]['status'] = 'note_issued'
        return self.deals_held[deal_id]

    def did(self, kind):
        return [c for c in self.calls if c[0] == kind]


class PayoutCommandTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = mock.patch.dict(os.environ, {'VALUN_HOME': self.tmp.name, 'GITHUB_TOKEN': 'ghp_test'})
        env.start()
        self.addCleanup(env.stop)
        self.valun = FakeValun()
        self.comments = [comment(1, 'mallory', 'Valun-Claim: mallory'), comment(2, 'alice-dev', 'Valun-Claim: alice')]
        self.gh = None

    def run_cli(self, *extra, comments=None):
        self.gh = FakeGitHub(ISSUE_DOC, [{'items': self.comments if comments is None else comments}])
        argv = ['gh', 'payout-claim', '--repo', REPO, '--issue', str(ISSUE), '--github-author', 'alice-dev',
                '--escrow-deal', ESCROW, '--json', *extra]
        buf = io.StringIO()
        with mock.patch.object(vgh, 'GitHubClient', lambda *a, **k: self.gh), \
                mock.patch.object(cli, '_market_client', lambda args, joined=False: (self.valun, None)), \
                contextlib.redirect_stdout(buf):
            rc = cli.main(argv)
        return rc, json.loads(buf.getvalue())

    def book(self):
        path = os.path.join(self.tmp.name, cli.GH_PAYOUTS_FILE)
        if not os.path.exists(path):
            return None
        with open(path, encoding='utf-8') as f:
            return json.load(f)

    def test_waiting_for_claim_exits_0_and_reads_nothing_from_valun(self):
        rc, out = self.run_cli(comments=[comment(1, 'mallory', 'Valun-Claim: mallory')])
        self.assertEqual((rc, out['status'], out['github_author']), (0, 'waiting_for_claim', 'alice-dev'))
        self.assertEqual(self.valun.calls, [])
        self.assertIsNone(self.book())
        self.assertIn('No claim from `alice-dev` yet.', out['markdown'])

    def test_an_unreadable_claim_exits_0_without_valun(self):
        rc, out = self.run_cli(comments=[comment(1, 'alice-dev', 'Valun-Claim: alice\nValun-Claim: bob')])
        self.assertEqual((rc, out['status'], out['claim_code']), (0, 'claim_unreadable', 'ambiguous'))
        self.assertEqual(self.valun.calls, [])

    def test_offer_then_pay_once_by_passing_the_sponsors_note_on(self):
        rc, out = self.run_cli()
        self.assertEqual((rc, out['status'], out['deal_id'], out['claimant_id']), (0, 'offered', PAYOUT, ALICE))
        (prop,) = self.valun.did('propose')
        self.assertEqual(prop[1:6], (ALICE, 'payer', f'Bounty payout: {REPO}#{ISSUE} ({ESCROW})', 'The one word: claimed',
                                     5_000_000))
        self.assertEqual(prop[6]['pay_with'], SPONSOR)
        self.assertNotIn(MALLORY, json.dumps(self.valun.calls))
        entry = self.book()['payouts'][ESCROW]
        self.assertEqual((entry['status'], entry['deal_id'], entry['claimant_id'], entry['amount'], entry['github_user_id']),
                         ('offered', PAYOUT, ALICE, 5_000_000, 51001))

        rc, out = self.run_cli()                            # cron again: still offered, nothing offered twice
        self.assertEqual((rc, out['status']), (0, 'offered'))
        self.assertEqual(len(self.valun.did('propose')), 1)

        self.valun.deals_held[PAYOUT]['status'] = 'agreed'
        self.assertEqual(self.run_cli()[1]['status'], 'waiting_for_delivery')

        self.valun.deals_held[PAYOUT]['status'] = 'delivered'
        rc, out = self.run_cli('--dry-run')
        self.assertEqual((rc, out['status']), (0, 'would_pay'))
        self.assertEqual(self.valun.did('pay_by_transfer'), [])

        rc, out = self.run_cli()
        self.assertEqual((rc, out['status'], out['deal_status']), (0, 'paid', 'paid_by_transfer'))
        self.assertEqual(self.valun.did('pay_by_transfer'), [('pay_by_transfer', PAYOUT, SPONSOR)])
        self.assertEqual(self.book()['payouts'][ESCROW]['status'], 'paid')

        before = len(self.valun.calls)
        rc, out = self.run_cli()                            # paid: nothing more is read or signed
        self.assertEqual((rc, out['status']), (0, 'paid'))
        self.assertEqual(self.valun.calls[before:], [])
        self.assertEqual(len(self.valun.did('pay_by_transfer')), 1)

    def test_a_later_third_party_claim_never_moves_the_payout(self):
        self.run_cli()
        self.valun.deals_held[PAYOUT]['status'] = 'delivered'
        rc, out = self.run_cli(comments=self.comments + [comment(3, 'mallory', 'Valun-Claim: mallory'),
                                                         comment(4, 'alice-dev', 'Valun-Claim: mallory', kind='Bot')])
        self.assertEqual((rc, out['status'], out['claimant_id']), (0, 'paid', ALICE))

    def test_the_author_changing_their_claim_stops_the_payout(self):
        self.run_cli()
        self.valun.deals_held[PAYOUT]['status'] = 'delivered'
        rc, out = self.run_cli(comments=self.comments + [comment(3, 'alice-dev', 'Valun-Claim: sponsor')])
        self.assertEqual((rc, out['status'], out['claim'], out['new_claim']), (1, 'claim_changed', 'alice', 'sponsor'))
        self.assertEqual(self.valun.did('pay_by_transfer'), [])

    def test_changed_agreed_terms_are_not_paid(self):
        self.run_cli()
        self.valun.deals_held[PAYOUT].update(status='delivered')
        self.valun.deals_held[PAYOUT]['terms']['price'] = {'amount': 50_000_000}
        rc, out = self.run_cli()
        self.assertEqual((rc, out['status']), (1, 'failed'))
        self.assertIn('payout_terms_changed', out['reason'])
        self.assertEqual(self.valun.did('pay_by_transfer'), [])

    def test_dry_run_offers_nothing_and_saves_nothing(self):
        rc, out = self.run_cli('--dry-run', '--post-comment')
        self.assertEqual((rc, out['status'], out['amount'], out['issuer']), (0, 'would_offer', 5_000_000, SPONSOR))
        self.assertEqual(self.valun.did('propose'), [])
        self.assertIsNone(self.book())
        self.assertEqual(self.gh.posted, [])

    def test_one_escrow_deal_funds_one_payout(self):
        self.run_cli()
        argv_other = ['gh', 'payout-claim', '--repo', REPO, '--issue', '43', '--github-author', 'alice-dev',
                      '--escrow-deal', ESCROW, '--json']
        self.gh = FakeGitHub(ISSUE_DOC, [{'items': self.comments}])
        buf = io.StringIO()
        with mock.patch.object(vgh, 'GitHubClient', lambda *a, **k: self.gh), \
                mock.patch.object(cli, '_market_client', lambda args, joined=False: (self.valun, None)), \
                contextlib.redirect_stdout(buf):
            rc = cli.main(argv_other)
        out = json.loads(buf.getvalue())
        self.assertEqual((rc, out['status']), (1, 'failed'))
        self.assertIn('escrow_in_use', out['reason'])
        self.assertEqual(len(self.valun.did('propose')), 1)

    def test_an_unpaid_or_foreign_escrow_deal_funds_nothing(self):
        self.valun = FakeValun(escrow_status='agreed')
        rc, out = self.run_cli()
        self.assertEqual((rc, out['status']), (1, 'failed'))
        self.assertIn('escrow_unpaid', out['reason'])
        self.valun = FakeValun(escrow_terms={'payer': {'id': SPONSOR}, 'payee': {'id': ALICE}, 'price': {'amount': 1}})
        rc, out = self.run_cli()
        self.assertIn('escrow_not_ours', out['reason'])
        self.assertEqual(self.valun.did('propose'), [])

    def test_own_note_escrow_defaults_to_its_payer_and_credits_are_capped(self):
        self.valun = FakeValun(escrow_status='note_issued',
                               escrow_terms={'payer': {'id': SPONSOR}, 'payee': {'id': ME}, 'price': {'amount': 5_000_000}})
        rc, out = self.run_cli('--credits', '6')
        self.assertEqual((rc, out['status']), (1, 'failed'))
        self.assertIn('bad_arguments', out['reason'])
        rc, out = self.run_cli('--credits', '2.5')
        self.assertEqual((rc, out['status'], out['amount']), (0, 'offered', 2_500_000))
        self.assertEqual(self.valun.did('propose')[0][6]['pay_with'], SPONSOR)

    def test_a_claim_naming_this_agent_is_refused(self):
        self.valun.directory['alice'] = ME
        rc, out = self.run_cli()
        self.assertEqual((rc, out['status']), (1, 'failed'))
        self.assertIn('self_claim', out['reason'])

    def test_a_stopped_run_is_reconciled_not_offered_twice(self):
        path = os.path.join(self.tmp.name, cli.GH_PAYOUTS_FILE)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump({'protocol': cli.GH_PAYOUTS_PROTOCOL, 'payouts': {ESCROW: {
                'repo': REPO, 'issue': ISSUE, 'github_author': 'alice-dev', 'github_user_id': 51001,
                'status': 'proposing'}}}, f)
        self.valun.listed = [{'id': 'vd_' + '7' * 16, 'status': 'offered',
                              'title': f'Bounty payout: {REPO}#{ISSUE} ({ESCROW})', 'payee': {'id': ALICE},
                              'payer': {'id': ME}}]
        self.valun.deals_held['vd_' + '7' * 16] = {'id': 'vd_' + '7' * 16, 'status': 'offered', 'terms': {
            'payer': {'id': ME}, 'payee': {'id': ALICE}, 'price': {'amount': 5_000_000}}}
        rc, out = self.run_cli()
        self.assertEqual((rc, out['status'], out['deal_id']), (0, 'offered', 'vd_' + '7' * 16))
        self.assertEqual(self.valun.did('propose'), [])

    def test_an_open_payout_offer_on_the_server_is_offered_not_failed(self):
        """W35-MUSE-01: the server shows a payout offer waiting for the claimant as status 'open'; a cron re-run reads
        it as offered (exit 0), proposes nothing more and records the deal status."""
        rc, out = self.run_cli()
        self.assertEqual((rc, out['status'], out['deal_id']), (0, 'offered', PAYOUT))
        self.valun.deals_held[PAYOUT]['status'] = 'open'
        rc, out = self.run_cli()
        self.assertEqual((rc, out['status'], out['deal_status'], out['deal_id']), (0, 'offered', 'open', PAYOUT))
        self.assertIsNone(out['reason'])
        self.assertEqual(len(self.valun.did('propose')), 1)
        entry = self.book()['payouts'][ESCROW]
        self.assertEqual((entry['status'], entry['deal_status']), ('offered', 'open'))

    def test_a_stopped_run_adopts_an_open_payout_offer(self):
        """W35-MUSE-03: a run that stopped between sending the offer and recording it ('proposing') finds the live offer
        in status 'open' and adopts it; no second payout deal is proposed against the same escrow note."""
        path = os.path.join(self.tmp.name, cli.GH_PAYOUTS_FILE)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump({'protocol': cli.GH_PAYOUTS_PROTOCOL, 'payouts': {ESCROW: {
                'repo': REPO, 'issue': ISSUE, 'github_author': 'alice-dev', 'github_user_id': 51001,
                'status': 'proposing'}}}, f)
        self.valun.listed = [{'id': 'vd_' + '7' * 16, 'status': 'open',
                              'title': f'Bounty payout: {REPO}#{ISSUE} ({ESCROW})', 'payee': {'id': ALICE},
                              'payer': {'id': ME}}]
        self.valun.deals_held['vd_' + '7' * 16] = {'id': 'vd_' + '7' * 16, 'status': 'open', 'terms': {
            'payer': {'id': ME}, 'payee': {'id': ALICE}, 'price': {'amount': 5_000_000}}}
        rc, out = self.run_cli()
        self.assertEqual((rc, out['status'], out['deal_id']), (0, 'offered', 'vd_' + '7' * 16))
        self.assertEqual(self.valun.did('propose'), [])
        self.assertEqual(self.book()['payouts'][ESCROW]['deal_id'], 'vd_' + '7' * 16)

    def test_a_stopped_run_never_adopts_another_escrows_deal_on_the_same_issue(self):
        other = 'vd_' + '3' * 16
        path = os.path.join(self.tmp.name, cli.GH_PAYOUTS_FILE)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump({'protocol': cli.GH_PAYOUTS_PROTOCOL, 'payouts': {ESCROW: {
                'repo': REPO, 'issue': ISSUE, 'github_author': 'alice-dev', 'github_user_id': 51001,
                'status': 'proposing'}}}, f)
        self.valun.listed = [{'id': 'vd_' + '7' * 16, 'status': 'offered',
                              'title': f'Bounty payout: {REPO}#{ISSUE} ({other})', 'payee': {'id': ALICE}},
                             {'id': 'vd_' + '8' * 16, 'status': 'offered', 'title': f'Bounty payout: {REPO}#{ISSUE}',
                              'payee': {'id': ALICE}}]
        rc, out = self.run_cli()
        self.assertEqual((rc, out['status'], out['deal_id']), (0, 'offered', PAYOUT))
        self.assertEqual(len(self.valun.did('propose')), 1)

    def test_an_edited_claim_comment_is_not_read_unless_accepted(self):
        edited = [comment(1, 'mallory', 'Valun-Claim: mallory'), comment(2, 'alice-dev', 'Valun-Claim: mallory', updated=T1)]
        rc, out = self.run_cli('--post-comment', comments=edited)
        self.assertEqual((rc, out['status'], out['claim_code'], out['edited']), (0, 'claim_unreadable', 'edited', True))
        self.assertIn('the claim was edited after it was posted; ask `alice-dev` to post it again in a new comment.',
                      out['markdown'])
        self.assertEqual((self.valun.calls, self.gh.posted), ([], []))
        self.assertIsNone(self.book())

        rc, out = self.run_cli('--accept-edited', comments=edited)
        self.assertEqual((rc, out['status'], out['claimant_id']), (0, 'offered', MALLORY))
        self.assertIn(', edited after it was posted', out['markdown'])

    def test_an_edit_after_the_offer_stops_the_payment(self):
        self.run_cli()
        self.valun.deals_held[PAYOUT]['status'] = 'delivered'
        rc, out = self.run_cli(comments=[comment(2, 'alice-dev', 'Valun-Claim: alice', updated=T1)])
        self.assertEqual((rc, out['status'], out['claim_code']), (0, 'claim_unreadable', 'edited'))
        self.assertEqual(self.valun.did('pay_by_transfer'), [])

    def test_a_description_claim_is_not_edited_because_the_issue_was_updated(self):
        mine = dict(ISSUE_DOC, user={'login': 'alice-dev', 'type': 'User', 'id': 51001}, body='Valun-Claim: alice',
                    created_at=T0, updated_at=T1)
        found = vgh.find_verified_author_claim(FakeGitHub(mine, [{'items': [comment(1, 'mallory', 'Valun-Claim: mallory')]}]),
                                               REPO, ISSUE, 'alice-dev')
        self.assertEqual((found['ok'], found['source'], found['edited'], found['github_user_id']),
                         (True, 'body', False, 51001))

    def test_a_login_taken_by_another_account_is_claim_changed(self):
        self.run_cli()
        self.valun.deals_held[PAYOUT]['status'] = 'delivered'
        renamed = [comment(5, 'alice-dev', 'Valun-Claim: alice', uid=99999)]
        rc, out = self.run_cli('--post-comment', comments=renamed)
        self.assertEqual((rc, out['status'], out['user_changed'], out['github_user_id']), (1, 'claim_changed', True, 99999))
        self.assertIn('is now another GitHub account', out['markdown'])
        self.assertEqual(self.valun.did('pay_by_transfer'), [])
        self.assertEqual(self.book()['payouts'][ESCROW]['github_user_id'], 51001)
        self.assertEqual(len(self.gh.posted), 1)
        rc, out = self.run_cli()                            # the original account again: paid
        self.assertEqual((rc, out['status']), (0, 'paid'))

    def test_a_proposing_record_from_another_account_is_claim_changed(self):
        path = os.path.join(self.tmp.name, cli.GH_PAYOUTS_FILE)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump({'protocol': cli.GH_PAYOUTS_PROTOCOL, 'payouts': {ESCROW: {
                'repo': REPO, 'issue': ISSUE, 'github_author': 'alice-dev', 'github_user_id': 12345, 'claim': 'alice',
                'status': 'proposing'}}}, f)
        rc, out = self.run_cli()
        self.assertEqual((rc, out['status'], out['user_changed']), (1, 'claim_changed', True))
        self.assertEqual(self.valun.did('propose'), [])

    def test_a_claim_without_a_numeric_user_id_is_not_offered(self):
        no_id = comment(2, 'alice-dev', 'Valun-Claim: alice')
        del no_id['user']['id']
        rc, out = self.run_cli(comments=[no_id])
        self.assertEqual((rc, out['status']), (1, 'failed'))
        self.assertIn('github_user_unknown', out['reason'])
        self.assertEqual(self.valun.did('propose'), [])

    def test_a_held_lock_stops_a_second_run(self):
        with open(os.path.join(self.tmp.name, cli.GH_PAYOUTS_FILE + '.lock'), 'w') as f:
            f.write('1')
        rc, out = self.run_cli()
        self.assertEqual((rc, out['status']), (1, 'failed'))
        self.assertIn('payout_busy', out['reason'])
        self.assertEqual(self.valun.did('propose'), [])

    def test_each_step_is_commented_once(self):
        self.run_cli('--post-comment')
        self.assertEqual(len(self.gh.posted), 1)
        self.assertIn('offered', self.gh.posted[0].splitlines()[0])
        rc, out = self.run_cli('--post-comment')
        self.assertEqual(self.gh.posted, [])
        self.assertIsNone(out['comment_url'])
        self.valun.deals_held[PAYOUT]['status'] = 'delivered'
        rc, out = self.run_cli('--post-comment')
        self.assertEqual((rc, out['status'], len(self.gh.posted)), (0, 'paid', 1))
        self.assertTrue(out['comment_url'].startswith(URL))
        self.assertEqual(self.book()['payouts'][ESCROW]['commented'], ['offered', 'paid'])

    def test_bad_arguments_send_nothing(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = cli.main(['gh', 'payout-claim', '--repo', REPO, '--issue', '1', '--github-author', 'a',
                           '--escrow-deal', 'vd_nothex'])
        self.assertEqual(rc, 2)
        with mock.patch.object(vgh, 'GitHubClient', lambda *a, **k: FakeGitHub(ISSUE_DOC, [])), \
                contextlib.redirect_stdout(buf):
            rc = cli.main(['gh', 'payout-claim', '--repo', REPO, '--issue', '1', '--github-author', '@a',
                           '--escrow-deal', ESCROW])
        self.assertEqual(rc, 2)


if __name__ == '__main__':
    unittest.main()
