"""Wave 36 (WIRE-SPEC-W36 section 2): the unified maintainer clearinghouse loop, valun.payout_watch,
`valun gh payout-watch` and `valun counter serve --watch-payouts FILE`. Offline: a fake GitHub over several issues, a
fake Valun server client over the deals it holds, and a fake co-hosted issuer profile whose signature a 3-party note
transfer waits for.

  - the config is checked strictly before anything is read (1..50 entries, known keys only, one per escrow deal);
  - several payouts move through waiting_for_claim -> offered -> waiting_for_delivery -> paid side by side, each
    offered once and paid once, a paid one never read from GitHub again;
  - --post-comments comments only when a payout enters a new actionable status (offered, paid, claim_unreadable, and
    the stops), recorded as last_commented_status in gh-payouts.json, so repeated cycles post nothing new;
  - a transfer that waits for a co-hosted issuer profile is co-signed by that profile's consent run in the same cycle
    (a full run: the issuer role is not value-safe) and the payout found paid;
  - `valun counter serve --watch-payouts FILE --once` runs a counter cycle and a payout cycle, and the payout watch
    attached to the counter reads GitHub at most every max(interval, 60) s."""
import contextlib
import copy
import io
import json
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
from valun import counter_daemon as vcd  # noqa: E402
from valun import gh as vgh  # noqa: E402
from valun import payout_watch as vpw  # noqa: E402

ME, ALICE, BOB, CAROL = 'vp_bbbbbbbbbbbb', 'vp_aaaaaaaaaaaa', 'vp_cccccccccccc', 'vp_dddddddddddd'
SPONSOR, OTHER_ISSUER = 'vp_555555555555', 'vp_444444444444'
REPO_A, REPO_B = 'fitzss/valun-open', 'fitzss/valun-app'
E1, E2, E3 = ('vd_' + c * 16 for c in '123')
UIDS = {'alice-dev': 51001, 'bob-dev': 52002, 'carol-dev': 53003}
T0 = '2026-12-01T10:00:00Z'


def comment(repo, number, cid, login, body, uid=None, updated=T0):
    return {'id': cid, 'user': {'login': login, 'type': 'User', 'id': uid or UIDS.get(login, 77701)}, 'body': body,
            'html_url': f'https://github.com/{repo}/issues/{number}#issuecomment-{cid}', 'created_at': T0,
            'updated_at': updated}


class FakeGitHub:
    """Several issues; every read and post recorded."""
    has_token = True

    def __init__(self):
        self.threads, self.reads, self.posted, self.fail_read, self.fail_post = {}, [], [], set(), False

    def thread(self, repo, number, *comments):
        self.threads[(repo, number)] = list(comments)

    def get_issue(self, repo, number):
        self.reads.append((repo, number))
        if (repo, number) in self.fail_read:
            raise vgh.GitHubError('http_error', 'GitHub answered 502', 502)
        return {'number': number, 'user': {'login': 'fitzss', 'type': 'User'}, 'body': 'Bounty: 5 Credits.',
                'html_url': f'https://github.com/{repo}/issues/{number}'}

    def list_issue_comments(self, repo, number, page=1, per_page=100):
        return list(self.threads.get((repo, number), [])) if page == 1 else []

    def post_issue_comment(self, repo, number, body):
        if self.fail_post:
            raise vgh.GitHubError('forbidden', 'GitHub answered 403', 403)
        self.posted.append((repo, number, body))
        return {'html_url': f'https://github.com/{repo}/issues/{number}#issuecomment-{9000 + len(self.posted)}'}

    def posts_for(self, repo, number):
        return [b for r, n, b in self.posted if (r, n) == (repo, number)]


class FakeIssuer:
    """A co-hosted issuer profile (valun-auditor): a transfer of its note applies once it signs as issuer, which only a
    full consent run does (a value-safe run leaves an issuer item waiting, not_value_safe)."""

    def __init__(self, valun, pid=SPONSOR):
        self.valun, self.participant_id, self.pending, self.calls = valun, pid, [], []

    def process_consents(self, policy=None, now_ms=None, value_safe_only=False):
        self.calls.append(value_safe_only)
        if value_safe_only:
            return {'signed': [], 'refused': [],
                    'waiting': [{'id': f'vcs_{d}', 'role': 'issuer', 'code': 'not_value_safe'} for d in self.pending]}
        signed = []
        for d in self.pending:
            self.valun.deals_held[d]['status'] = 'paid_by_transfer'
            signed.append({'id': f'vcs_{d}', 'role': 'issuer'})
        self.pending = []
        return {'signed': signed, 'refused': [], 'waiting': []}


class FakeValun:
    """The Valun client calls of the payout machine (and of a counter daemon cycle with nothing to serve)."""
    network = vc.TESTNET

    def __init__(self):
        self.participant_id, self.pubkey = ME, None
        self.store = types.SimpleNamespace(state={'handle': 'pioneer-escrow', 'consent_policy': {'setoff': True}})
        self.calls, self.deals_held, self.n, self.cosigners = [], {}, 0, {}
        self.directory = {'alice': ALICE, 'bob': BOB, 'carol': CAROL, 'valun-auditor': SPONSOR}

    def escrow(self, deal_id, issuer=SPONSOR, status='paid_by_transfer', amount=5_000_000):
        self.deals_held[deal_id] = {'id': deal_id, 'status': status,
                                    'terms': {'payer': {'id': 'vp_999999999999'}, 'payee': {'id': ME},
                                              'price': {'amount': amount}, 'payment_issuer': {'id': issuer}}}

    def _server_url(self):
        return 'https://valun.example'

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
        return copy.deepcopy(self.deals_held[deal_id])

    def verified_agreement(self, d):
        return d['terms']

    def deals(self):
        """The deals this agent is party to, as the server lists them (the escrow deals have no payout title)."""
        self.calls.append(('deals',))
        return {'deals': [copy.deepcopy(d) for d in self.deals_held.values()]}

    def propose(self, counterparty_id, role, title, description, deliverable, price, **kw):
        self.n += 1
        deal_id = f'vd_{0xabc000 + self.n:016x}'
        self.calls.append(('propose', deal_id, counterparty_id, title, price, kw.get('pay_with')))
        self.deals_held[deal_id] = {'id': deal_id, 'status': 'open',
                                    'terms': {'payer': {'id': ME}, 'payee': {'id': counterparty_id},
                                              'price': {'amount': price}, 'service': {'title': title}}}
        return copy.deepcopy(self.deals_held[deal_id])

    def pay_by_transfer(self, deal_id, issuer):
        self.calls.append(('pay_by_transfer', deal_id, issuer))
        co = self.cosigners.get(issuer)
        if co is not None:                  # a 3-party transfer: applies once the issuer signs
            self.deals_held[deal_id]['status'] = 'paying_by_transfer'
            co.pending.append(deal_id)
        else:                               # an operator-run issuer: the server signs at once
            self.deals_held[deal_id]['status'] = 'paid_by_transfer'
        return copy.deepcopy(self.deals_held[deal_id])

    def complete(self, deal_id):
        self.calls.append(('complete', deal_id))
        self.deals_held[deal_id]['status'] = 'note_issued'
        return copy.deepcopy(self.deals_held[deal_id])

    # a counter daemon cycle (counter serve) with no counter and no presentment
    def process_consents(self, policy=None, now_ms=None, value_safe_only=False):
        self.calls.append(('process_consents', value_safe_only))
        return {'signed': [], 'refused': [], 'waiting': []}

    def counter_get(self, who):
        return {}

    def presentments_list(self, issuer=None, holder=None, state=None):
        return {'presentments': []}

    def did(self, kind):
        return [c for c in self.calls if c[0] == kind]

    def payout_deal(self, escrow_n):
        """The payout deal proposed n-th (1-based)."""
        return self.did('propose')[escrow_n - 1][1]


def entry(repo, issue, author, escrow, **more):
    return dict({'repo': repo, 'issue': issue, 'github_author': author, 'escrow_deal': escrow}, **more)


class WatchBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        env = mock.patch.dict(os.environ, {'VALUN_HOME': self.tmp.name, 'GITHUB_TOKEN': 'ghp_test'})
        env.start()
        self.addCleanup(env.stop)
        self.book_path = os.path.join(self.tmp.name, vpw.GH_PAYOUTS_FILE)
        self.gh, self.valun = FakeGitHub(), FakeValun()
        for e in (E1, E2, E3):
            self.valun.escrow(e)

    def cycle(self, entries, **kw):
        kw.setdefault('book_path', self.book_path)
        return vpw.run_payout_watch_cycle(self.valun, self.gh, vpw.validate_watch_entries(entries), **kw)

    def book(self):
        if not os.path.exists(self.book_path):
            return None
        with open(self.book_path, encoding='utf-8') as f:
            return json.load(f)

    def rows(self, s):
        return {r['escrow_deal']: r for r in s['entries']}

    def write_config(self, entries, name='payouts.json'):
        path = os.path.join(self.tmp.name, name)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(entries, f)
        return path


class ConfigTest(WatchBase):
    GOOD = entry(REPO_A, 1, 'alice-dev', E1)

    def bad(self, doc):
        with self.assertRaises(vpw.PayoutWatchError) as cm:
            vpw.validate_watch_entries(doc)
        self.assertEqual(cm.exception.code, 'bad_config')
        self.assertIn('nothing was sent', str(cm.exception))
        return str(cm.exception)

    def test_a_good_config_is_normalized(self):
        got = vpw.validate_watch_entries({'entries': [dict(self.GOOD, issuer='valun-auditor', credits='2.5',
                                                           issuer_home='~/auditor-home', issuer_profile='valun-auditor')]})
        (e,) = got
        self.assertEqual((e['amount'], e['issuer'], e['issuer_profile']), (2_500_000, 'valun-auditor', 'valun-auditor'))
        self.assertTrue(os.path.isabs(e['issuer_home']))
        self.assertNotIn('~', e['issuer_home'])

    def test_bad_configs_are_refused_before_anything_is_read(self):
        self.bad({'payouts': [self.GOOD]})
        self.assertIn('1 to 50 entries, not 0', self.bad([]))
        self.assertIn('not 51', self.bad([entry(REPO_A, i + 1, 'alice-dev', f'vd_{i:016x}') for i in range(51)]))
        self.assertIn('lacks escrow_deal', self.bad([{'repo': REPO_A, 'issue': 1, 'github_author': 'alice-dev'}]))
        self.assertIn('amount', self.bad([dict(self.GOOD, amount=5)]))
        for patch in ({'repo': 'not a repo'}, {'repo': '../x'}, {'issue': True}, {'issue': 0}, {'issue': '1'},
                      {'github_author': '@alice'}, {'github_author': 'a' * 40}, {'escrow_deal': 'vd_nothex'},
                      {'issuer': 'Not A Handle!'}, {'issuer': 5}, {'credits': '0'}, {'credits': '1e3'},
                      {'credits': True}, {'issuer_home': ''}, {'issuer_home': 7}, {'issuer_profile': 'Bad Name'}):
            with self.subTest(patch=patch):
                self.bad([dict(self.GOOD, **patch)])
        self.bad(['not an object'])
        self.assertIn('one payout per escrow deal', self.bad([self.GOOD, entry(REPO_B, 2, 'bob-dev', E1)]))

    def test_the_issuer_home_flag_fills_only_entries_without_their_own(self):
        path = self.write_config([self.GOOD, entry(REPO_A, 2, 'bob-dev', E2, issuer_home='/elsewhere')])
        got = vpw.load_watch_config(path, issuer_home='/auditor', issuer_profile='valun-auditor')
        self.assertEqual((got[0]['issuer_home'], got[0]['issuer_profile']), (os.path.abspath('/auditor'), 'valun-auditor'))
        self.assertEqual((got[1]['issuer_home'], got[1]['issuer_profile']), (os.path.abspath('/elsewhere'), None))
        self.assertEqual(vpw.issuer_key(got[1]), (os.path.abspath('/elsewhere'), 'default'))

    def test_unreadable_and_oversized_files_are_refused(self):
        p = os.path.join(self.tmp.name, 'bad.json')
        with open(p, 'w', encoding='utf-8') as f:
            f.write('[{')
        with self.assertRaises(vpw.PayoutWatchError):
            vpw.load_watch_config(p)
        with open(p, 'w', encoding='utf-8') as f:
            f.write(' ' * (vpw.WATCH_CONFIG_MAX_BYTES + 1))
        with self.assertRaises(vpw.PayoutWatchError):
            vpw.load_watch_config(p)
        with self.assertRaises(vpw.PayoutWatchError):
            vpw.load_watch_config(os.path.join(self.tmp.name, 'missing.json'))

    def test_the_cli_refuses_a_bad_config_and_sends_nothing(self):
        path = self.write_config([dict(self.GOOD, escrow_deal='vd_nothex')])
        buf = io.StringIO()
        with mock.patch.object(vgh, 'GitHubClient', lambda *a, **k: self.gh), \
                mock.patch.object(cli, '_market_client', lambda args, joined=False: (self.valun, None)), \
                contextlib.redirect_stdout(buf):
            rc = cli.main(['gh', 'payout-watch', '--config', path, '--once'])
        self.assertEqual(rc, 2, buf.getvalue())
        self.assertIn('bad_config', buf.getvalue())
        self.assertEqual((self.valun.calls, self.gh.reads, self.gh.posted), ([], [], []))
        with contextlib.redirect_stdout(buf):
            self.assertEqual(cli.main(['gh', 'payout-watch', '--config', path, '--interval', '59']), 2)

    def test_posting_comments_needs_a_github_token(self):
        path = self.write_config([self.GOOD])
        self.gh.has_token = False
        buf = io.StringIO()
        with mock.patch.object(vgh, 'GitHubClient', lambda *a, **k: self.gh), \
                mock.patch.object(cli, '_market_client', lambda args, joined=False: (self.valun, None)), \
                contextlib.redirect_stdout(buf):
            rc = cli.main(['gh', 'payout-watch', '--config', path, '--once', '--post-comments'])
        self.assertEqual(rc, 2)
        self.assertIn('no_token', buf.getvalue())
        self.assertEqual(self.gh.reads, [])


class ProgressionTest(WatchBase):
    """Three payouts on two repositories, each moving at its own pace."""

    def setUp(self):
        super().setUp()
        self.entries = [entry(REPO_A, 11, 'alice-dev', E1), entry(REPO_A, 12, 'bob-dev', E2),
                        entry(REPO_B, 7, 'carol-dev', E3, credits='2')]
        self.gh.thread(REPO_A, 11, comment(REPO_A, 11, 1, 'mallory', 'Valun-Claim: mallory'),
                       comment(REPO_A, 11, 2, 'alice-dev', 'Valun-Claim: alice'))
        self.gh.thread(REPO_A, 12, comment(REPO_A, 12, 3, 'mallory', 'Valun-Claim: bob'))
        self.gh.thread(REPO_B, 7, comment(REPO_B, 7, 4, 'carol-dev', 'Valun-Claim: carol\nValun-Claim: dave'))

    def test_each_payout_moves_through_its_states_once(self):
        s = self.cycle(self.entries)
        rows = self.rows(s)
        self.assertEqual((rows[E1]['status'], rows[E2]['status'], rows[E3]['status']),
                         ('offered', 'waiting_for_claim', 'claim_unreadable'))
        self.assertEqual(rows[E3]['claim_code'], 'ambiguous')
        self.assertEqual(s['counts'], {'offered': 1, 'waiting_for_claim': 1, 'claim_unreadable': 1})
        self.assertEqual(vpw.cycle_exit_code(s), 0)
        d1 = self.valun.payout_deal(1)
        self.assertEqual(self.valun.did('propose')[0][2:], (ALICE, f'Bounty payout: {REPO_A}#11 ({E1})', 5_000_000, SPONSOR))

        s = self.cycle(self.entries)                    # nothing changed: nothing offered again
        self.assertEqual(self.rows(s)[E1]['status'], 'offered')
        self.assertEqual(len(self.valun.did('propose')), 1)

        self.valun.deals_held[d1]['status'] = 'agreed'  # alice accepted; bob claims; carol fixes her claim
        self.gh.thread(REPO_A, 12, comment(REPO_A, 12, 3, 'mallory', 'Valun-Claim: bob'),
                       comment(REPO_A, 12, 5, 'bob-dev', 'Valun-Claim: bob'))
        self.gh.thread(REPO_B, 7, comment(REPO_B, 7, 6, 'carol-dev', 'Valun-Claim: carol'))
        rows = self.rows(self.cycle(self.entries))
        self.assertEqual((rows[E1]['status'], rows[E2]['status'], rows[E3]['status']),
                         ('waiting_for_delivery', 'offered', 'offered'))
        self.assertEqual(rows[E3]['amount'], 2_000_000)
        self.assertEqual(rows[E2]['previous_status'], None)
        d2, d3 = self.valun.payout_deal(2), self.valun.payout_deal(3)

        for d in (d1, d2, d3):
            self.valun.deals_held[d]['status'] = 'delivered'
        rows = self.rows(self.cycle(self.entries))
        self.assertEqual({r['status'] for r in rows.values()}, {'paid'})
        self.assertEqual(sorted(c[1] for c in self.valun.did('pay_by_transfer')), sorted([d1, d2, d3]))
        book = self.book()['payouts']
        self.assertEqual({k: v['status'] for k, v in book.items()}, {E1: 'paid', E2: 'paid', E3: 'paid'})
        self.assertEqual((book[E1]['claimant_id'], book[E2]['claimant_id'], book[E3]['claimant_id']), (ALICE, BOB, CAROL))

        reads, calls = len(self.gh.reads), len(self.valun.calls)
        s = self.cycle(self.entries)                    # paid: neither GitHub nor Valun is read again
        self.assertEqual({r['status'] for r in s['entries']}, {'paid'})
        self.assertEqual((len(self.gh.reads), len(self.valun.calls)), (reads, calls))
        self.assertEqual(len(self.valun.did('pay_by_transfer')), 3)
        self.assertEqual(len(self.valun.did('propose')), 3)

    def test_one_failing_entry_never_stops_the_others(self):
        self.valun.escrow(E1, status='agreed')          # the escrow deal is not paid yet
        self.gh.fail_read.add((REPO_B, 7))
        s = self.cycle(self.entries)
        rows = self.rows(s)
        self.assertEqual(rows[E1]['status'], 'failed')
        self.assertIn('escrow_unpaid', rows[E1]['reason'])
        self.assertEqual(rows[E2]['status'], 'waiting_for_claim')
        self.assertIsNone(rows[E3]['status'])
        self.assertIn('github http_error', rows[E3]['reason'])
        self.assertEqual(s['counts'], {'failed': 1, 'waiting_for_claim': 1, 'github_error': 1})
        self.assertEqual(vpw.cycle_exit_code(s), 1)

    def test_dry_run_signs_sends_and_saves_nothing(self):
        s = self.cycle(self.entries, dry_run=True, post_comments=True)
        self.assertEqual(self.rows(s)[E1]['status'], 'would_offer')
        self.assertEqual((self.valun.did('propose'), self.gh.posted, self.book()), ([], [], None))
        self.assertFalse(os.path.exists(self.book_path + '.lock'))

    def test_a_held_lock_stops_the_cycle_before_any_entry(self):
        with open(self.book_path + '.lock', 'w') as f:
            f.write('1')
        s = self.cycle(self.entries)
        self.assertIn('payout_busy', s['error'])
        self.assertEqual((s['entries'], self.gh.reads, self.valun.calls), ([], [], []))
        self.assertEqual(vpw.cycle_exit_code(s), 1)
        self.assertIn('cycle not run', vpw.summary_line(s))

    def test_the_lock_is_released_after_each_cycle(self):
        self.cycle(self.entries)
        self.assertFalse(os.path.exists(self.book_path + '.lock'))


class StatelessRunnerTest(WatchBase):
    """REDTEAM P-1: on a stateless GitHub Actions runner gh-payouts.json starts empty every run. The payout deal on the
    server is then the only record of an earlier offer, so each cycle adopts it instead of offering (or paying) again."""

    def setUp(self):
        super().setUp()
        self.entries = [entry(REPO_A, 11, 'alice-dev', E1)]
        self.gh.thread(REPO_A, 11, comment(REPO_A, 11, 2, 'alice-dev', 'Valun-Claim: alice'))

    def wipe(self):
        os.remove(self.book_path)

    def test_two_cycles_with_a_wiped_book_never_double_propose_or_double_pay(self):
        self.assertEqual(self.rows(self.cycle(self.entries))[E1]['status'], 'offered')
        d1 = self.valun.payout_deal(1)

        self.wipe()                                     # a fresh runner: the offer is adopted, not made again
        rows = self.rows(self.cycle(self.entries))
        self.assertEqual((rows[E1]['status'], rows[E1]['deal_id']), ('offered', d1))
        self.assertEqual(len(self.valun.did('propose')), 1)
        self.assertEqual(self.book()['payouts'][E1]['deal_id'], d1)

        self.valun.deals_held[d1]['status'] = 'delivered'
        self.wipe()                                     # delivered: adopted and paid once
        rows = self.rows(self.cycle(self.entries))
        self.assertEqual((rows[E1]['status'], rows[E1]['deal_id']), ('paid', d1))
        self.assertEqual([c[1] for c in self.valun.did('pay_by_transfer')], [d1])

        for _ in range(2):                              # paid: two more fresh runners neither offer nor pay
            self.wipe()
            rows = self.rows(self.cycle(self.entries))
            self.assertEqual((rows[E1]['status'], rows[E1]['deal_id']), ('paid', d1))
        self.assertEqual(len(self.valun.did('propose')), 1)
        self.assertEqual(len(self.valun.did('pay_by_transfer')), 1)
        self.assertEqual(self.book()['payouts'][E1]['status'], 'paid')

    def test_a_wiped_book_with_a_paid_deal_is_never_paid_again(self):
        self.cycle(self.entries)
        d1 = self.valun.payout_deal(1)
        self.valun.deals_held[d1]['status'] = 'paid_by_transfer'
        for _ in range(2):
            self.wipe()
            self.assertEqual(self.rows(self.cycle(self.entries))[E1]['status'], 'paid')
        self.assertEqual((len(self.valun.did('propose')), self.valun.did('pay_by_transfer')), (1, []))

    def test_another_payers_or_payees_deal_with_the_same_title_is_not_adopted(self):
        title = f'Bounty payout: {REPO_A}#11 ({E1})'
        for i, (payer, payee) in enumerate(((ALICE, ALICE), (ME, BOB))):
            did = f'vd_{0xfee000 + i:016x}'
            self.valun.deals_held[did] = {'id': did, 'status': 'paid_by_transfer',
                                          'terms': {'payer': {'id': payer}, 'payee': {'id': payee},
                                                    'price': {'amount': 5_000_000}, 'service': {'title': title}}}
        self.assertEqual(self.rows(self.cycle(self.entries))[E1]['status'], 'offered')
        self.assertEqual(len(self.valun.did('propose')), 1)

    def test_a_dry_run_on_a_wiped_book_reports_the_adopted_deal_and_saves_nothing(self):
        self.cycle(self.entries)
        d1 = self.valun.payout_deal(1)
        self.wipe()
        rows = self.rows(self.cycle(self.entries, dry_run=True))
        self.assertEqual((rows[E1]['status'], rows[E1]['deal_id']), ('offered', d1))
        self.assertIsNone(self.book())
        self.assertEqual(len(self.valun.did('propose')), 1)

    def test_an_unreadable_deal_list_offers_nothing(self):
        def broken():
            raise vc.ValunError('http_error', 'the server answered 502', 502)
        self.valun.deals = broken
        rows = self.rows(self.cycle(self.entries))
        self.assertEqual(rows[E1]['status'], 'failed')
        self.assertIn('deals_unreadable', rows[E1]['reason'])
        self.assertEqual(self.valun.did('propose'), [])


class CommentDedupTest(ProgressionTest):
    def test_comments_only_on_new_actionable_statuses(self):
        s = self.cycle(self.entries, post_comments=True)
        self.assertEqual(s['comments_posted'], 2)       # alice offered; carol's claim unreadable; nothing for bob
        self.assertIn('offered', self.gh.posts_for(REPO_A, 11)[0].splitlines()[0])
        self.assertIn('cannot be used', self.gh.posts_for(REPO_B, 7)[0])
        self.assertEqual(self.gh.posts_for(REPO_A, 12), [])
        book = self.book()['payouts']
        self.assertEqual((book[E1]['last_commented_status'], book[E3]['last_commented_status']),
                         ('offered', 'claim_unreadable'))
        self.assertNotIn('deal_id', book[E3])           # recorded for its comment only: nothing offered
        self.assertTrue(self.rows(s)[E1]['comment_url'].startswith(f'https://github.com/{REPO_A}/issues/11'))

        for _ in range(3):                              # unchanged cycles: no comment at all
            s = self.cycle(self.entries, post_comments=True)
            self.assertEqual(s['comments_posted'], 0)
        self.assertEqual(len(self.gh.posted), 2)

        d1 = self.valun.payout_deal(1)
        self.valun.deals_held[d1]['status'] = 'agreed'  # waiting_for_delivery is not commented
        self.assertEqual(self.cycle(self.entries, post_comments=True)['comments_posted'], 0)

        self.gh.thread(REPO_B, 7, comment(REPO_B, 7, 6, 'carol-dev', 'Valun-Claim: carol'))
        s = self.cycle(self.entries, post_comments=True)    # carol's claim now reads: offered (a new status)
        self.assertEqual(self.rows(s)[E3]['status'], 'offered')
        self.assertEqual(len(self.gh.posts_for(REPO_B, 7)), 2)
        self.assertEqual(self.book()['payouts'][E3]['claimant_id'], CAROL)
        self.assertEqual(self.book()['payouts'][E3]['last_commented_status'], 'offered')

        self.valun.deals_held[d1]['status'] = 'delivered'
        s = self.cycle(self.entries, post_comments=True)
        self.assertEqual((self.rows(s)[E1]['status'], s['comments_posted']), ('paid', 1))
        self.assertIn('paid', self.gh.posts_for(REPO_A, 11)[-1].splitlines()[0])
        for _ in range(2):
            self.assertEqual(self.cycle(self.entries, post_comments=True)['comments_posted'], 0)
        self.assertEqual(len(self.gh.posts_for(REPO_A, 11)), 2)
        self.assertEqual(self.book()['payouts'][E1]['commented'], ['offered', 'paid'])

    def test_a_comment_github_refused_is_posted_on_a_later_cycle(self):
        self.gh.fail_post = True
        s = self.cycle(self.entries, post_comments=True)
        self.assertEqual(s['comments_posted'], 0)
        self.assertIn('forbidden', self.rows(s)[E1]['comment_error'])
        self.assertEqual(vpw.cycle_exit_code(s), 1)
        self.assertNotIn('last_commented_status', self.book()['payouts'][E1])
        self.gh.fail_post = False
        s = self.cycle(self.entries, post_comments=True)
        self.assertEqual(s['comments_posted'], 2)
        self.assertEqual(self.cycle(self.entries, post_comments=True)['comments_posted'], 0)

    def test_a_book_payout_claim_commented_is_not_commented_again(self):
        self.cycle(self.entries)                        # offered, without comments
        book = self.book()
        book['payouts'][E1]['commented'] = ['offered']  # as `valun gh payout-claim --post-comment` records it
        with open(self.book_path, 'w', encoding='utf-8') as f:
            json.dump(book, f)
        s = self.cycle(self.entries, post_comments=True)
        self.assertEqual(self.gh.posts_for(REPO_A, 11), [])
        self.assertEqual(s['comments_posted'], 1)       # carol's unreadable claim only

    def test_payout_claim_records_last_commented_status_too(self):
        self.gh.thread(REPO_A, 11, comment(REPO_A, 11, 2, 'alice-dev', 'Valun-Claim: alice'))
        buf = io.StringIO()
        with mock.patch.object(vgh, 'GitHubClient', lambda *a, **k: self.gh), \
                mock.patch.object(cli, '_market_client', lambda args, joined=False: (self.valun, None)), \
                contextlib.redirect_stdout(buf):
            rc = cli.main(['gh', 'payout-claim', '--repo', REPO_A, '--issue', '11', '--github-author', 'alice-dev',
                           '--escrow-deal', E1, '--post-comment', '--json'])
        self.assertEqual(rc, 0, buf.getvalue())
        self.assertEqual(self.book()['payouts'][E1]['last_commented_status'], 'offered')
        self.cycle(self.entries[:1], post_comments=True)
        self.assertEqual(len(self.gh.posts_for(REPO_A, 11)), 1)


class IssuerHomeTest(WatchBase):
    """pioneer-escrow holds valun-auditor's note through the escrow deal; valun-auditor's profile is co-hosted."""

    def setUp(self):
        super().setUp()
        self.issuer = FakeIssuer(self.valun)
        self.valun.cosigners[SPONSOR] = self.issuer
        self.gh.thread(REPO_A, 21, comment(REPO_A, 21, 1, 'alice-dev', 'Valun-Claim: alice'))
        self.home = os.path.join(self.tmp.name, 'auditor-home')
        self.entries = [entry(REPO_A, 21, 'alice-dev', E1, issuer_home=self.home, issuer_profile='valun-auditor')]
        self.key = (os.path.abspath(self.home), 'valun-auditor')

    def offer_and_deliver(self, **kw):
        self.cycle(self.entries, **kw)
        deal = self.valun.payout_deal(1)
        self.valun.deals_held[deal]['status'] = 'delivered'
        return deal

    def test_the_issuer_profile_co_signs_the_transfer_in_the_same_cycle(self):
        deal = self.offer_and_deliver(issuer_clients={self.key: self.issuer})
        self.assertEqual(self.issuer.calls, [])         # nothing to co-sign while only offered
        s = self.cycle(self.entries, issuer_clients={self.key: self.issuer}, post_comments=True)
        (row,) = s['entries']
        self.assertEqual((row['status'], row['deal_status']), ('paid', 'paid_by_transfer'))
        self.assertEqual(row['issuer_consents'], {'signed': 1, 'refused': 0, 'waiting': 0, 'ran': 'now'})
        self.assertEqual(self.issuer.calls, [False])    # a full run: an issuer item is not value-safe
        self.assertEqual(self.valun.did('pay_by_transfer'), [('pay_by_transfer', deal, SPONSOR)])
        self.assertEqual(self.book()['payouts'][E1]['status'], 'paid')
        self.assertIn('paid', self.gh.posted[-1][2].splitlines()[0])
        self.assertEqual(self.book()['payouts'][E1]['last_commented_status'], 'paid')

    def test_a_value_safe_run_alone_would_leave_the_transfer_waiting(self):
        self.offer_and_deliver()
        self.cycle(self.entries)                        # no issuer client: the transfer waits
        r = self.issuer.process_consents(value_safe_only=True)
        self.assertEqual([w['code'] for w in r['waiting']], ['not_value_safe'])

    def test_without_the_issuer_client_the_payout_waits_then_completes(self):
        deal = self.offer_and_deliver()
        s = self.cycle(self.entries)
        (row,) = s['entries']
        self.assertEqual((row['status'], row['issuer_consents']), ('payment_pending', {'skipped': 'no_issuer_client'}))
        self.assertEqual(vpw.cycle_exit_code(s), 0)
        s = self.cycle(self.entries, issuer_clients={self.key: self.issuer})
        self.assertEqual(s['entries'][0]['status'], 'paid')
        self.assertEqual(len(self.valun.did('pay_by_transfer')), 1)  # paid once: the second cycle only read it
        self.assertEqual(self.valun.deals_held[deal]['status'], 'paid_by_transfer')

    def test_an_issuer_profile_of_another_participant_is_not_run(self):
        self.offer_and_deliver()
        other = FakeIssuer(self.valun, pid=OTHER_ISSUER)
        (row,) = self.cycle(self.entries, issuer_clients={self.key: other})['entries']
        self.assertEqual((row['status'], row['issuer_consents']), ('payment_pending', {'skipped': 'not_this_issuer'}))
        self.assertEqual(other.calls, [])

    def test_the_issuer_consents_run_once_per_cycle_and_at_most_every_60_s(self):
        self.valun.escrow(E2)
        self.gh.thread(REPO_A, 22, comment(REPO_A, 22, 2, 'bob-dev', 'Valun-Claim: bob'))
        entries = self.entries + [entry(REPO_A, 22, 'bob-dev', E2, issuer_home=self.home, issuer_profile='valun-auditor')]
        held = {'signs': False}
        real = self.issuer.process_consents

        def stubborn(policy=None, now_ms=None, value_safe_only=False):     # the issuer is slow to sign
            if held['signs']:
                return real(policy, now_ms, value_safe_only)
            self.issuer.calls.append(value_safe_only)
            return {'signed': [], 'refused': [], 'waiting': [{'id': 'x'}]}
        self.issuer.process_consents = stubborn
        clock = [1000.0]
        ran = {}
        kw = dict(issuer_clients={self.key: self.issuer}, consents_ran=ran, clock=lambda: clock[0])
        self.cycle(entries, **kw)
        for n in (1, 2):
            self.valun.deals_held[self.valun.payout_deal(n)]['status'] = 'delivered'
        s = self.cycle(entries, **kw)
        self.assertEqual([r['status'] for r in s['entries']], ['payment_pending', 'payment_pending'])
        self.assertEqual([r['issuer_consents'].get('ran') for r in s['entries']], ['now', 'this_cycle'])
        self.assertEqual(len(self.issuer.calls), 1)
        clock[0] += 30
        s = self.cycle(entries, **kw)
        self.assertEqual(s['entries'][0]['issuer_consents'], {'skipped': 'ran_recently'})
        self.assertEqual(len(self.issuer.calls), 1)
        clock[0] += 30
        held['signs'] = True
        s = self.cycle(entries, **kw)
        self.assertEqual([r['status'] for r in s['entries']], ['paid', 'paid'])
        self.assertEqual(len(self.issuer.calls), 2)

    def test_open_issuer_clients_reads_a_joined_co_hosted_profile(self):
        folder = os.path.join(self.home, 'profiles')
        os.makedirs(folder)
        with open(os.path.join(folder, 'valun-auditor.json'), 'w', encoding='utf-8') as f:
            json.dump({'participant_id': SPONSOR, 'secret': '11' * 32, 'agent_token': 'tok',
                       'server': 'https://valun.example'}, f)
        entries = vpw.validate_watch_entries(self.entries)
        clients = vpw.open_issuer_clients(entries, 'https://fallback.example')
        self.assertEqual(list(clients), [self.key])
        self.assertEqual(clients[self.key].participant_id, SPONSOR)

    def test_open_issuer_clients_refuses_a_missing_or_unjoined_profile(self):
        entries = vpw.validate_watch_entries(self.entries)
        with self.assertRaises(vpw.PayoutWatchError) as cm:
            vpw.open_issuer_clients(entries)
        self.assertEqual(cm.exception.code, 'issuer_profile_unusable')
        folder = os.path.join(self.home, 'profiles')
        os.makedirs(folder)
        with open(os.path.join(folder, 'valun-auditor.json'), 'w', encoding='utf-8') as f:
            json.dump({'server': 'https://valun.example'}, f)
        with self.assertRaises(vpw.PayoutWatchError) as cm:
            vpw.open_issuer_clients(entries)
        self.assertIn('has not joined', str(cm.exception))


class CliTest(WatchBase):
    def setUp(self):
        super().setUp()
        self.gh.thread(REPO_A, 11, comment(REPO_A, 11, 2, 'alice-dev', 'Valun-Claim: alice'))
        self.gh.thread(REPO_A, 12)
        self.config = self.write_config([entry(REPO_A, 11, 'alice-dev', E1), entry(REPO_A, 12, 'bob-dev', E2)])

    def run_cli(self, *argv, issuers=None):
        buf = io.StringIO()
        patches = [mock.patch.object(vgh, 'GitHubClient', lambda *a, **k: self.gh),
                   mock.patch.object(cli, '_market_client', lambda args, joined=False: (self.valun, self.valun.store))]
        if issuers is not None:
            patches.append(mock.patch.object(vpw, 'open_issuer_clients', lambda entries, server=None: issuers))
        with contextlib.ExitStack() as stack:
            for p in patches:
                stack.enter_context(p)
            stack.enter_context(contextlib.redirect_stdout(buf))
            rc = cli.main(list(argv))
        return rc, buf.getvalue()

    def test_payout_watch_once_json(self):
        rc, out = self.run_cli('gh', 'payout-watch', '--config', self.config, '--once', '--json', '--post-comments')
        self.assertEqual(rc, 0, out)
        (line,) = out.strip().splitlines()
        s = json.loads(line)
        self.assertEqual(s['protocol'], vpw.WATCH_PROTOCOL)
        self.assertEqual([r['status'] for r in s['entries']], ['offered', 'waiting_for_claim'])
        self.assertEqual(s['comments_posted'], 1)
        rc, out = self.run_cli('gh', 'payout-watch', '--config', self.config, '--once', '--json', '--post-comments')
        self.assertEqual((rc, json.loads(out)['comments_posted']), (0, 0))
        self.assertEqual(len(self.valun.did('propose')), 1)

    def test_payout_watch_words_and_a_failed_entry_exits_1(self):
        self.valun.escrow(E1, status='agreed')
        rc, out = self.run_cli('gh', 'payout-watch', '--config', self.config, '--once')
        self.assertEqual(rc, 1, out)
        self.assertIn('Watching 2 bounty payout(s).', out)
        self.assertIn('payout watch: 2 payout(s): 1 failed, 1 waiting_for_claim; 0 comment(s) posted', out)

    def test_payout_watch_loops_every_interval(self):
        slept = []
        with mock.patch.object(vpw.time, 'sleep', side_effect=lambda s: (slept.append(s), None)[1] if len(slept) < 2
                               else (_ for _ in ()).throw(KeyboardInterrupt)):
            rc, out = self.run_cli('gh', 'payout-watch', '--config', self.config, '--interval', '90')
        self.assertEqual(rc, 0)
        self.assertEqual(slept, [90, 90])
        self.assertEqual(out.count('payout watch:'), 3)

    def test_payout_watch_help_lists_its_options(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), self.assertRaises(SystemExit):
            cli.main(['gh', 'payout-watch', '--help'])
        for flag in ('--config', '--post-comments', '--accept-edited', '--dry-run', '--interval', '--once', '--json',
                     '--issuer-home', '--issuer-profile'):
            self.assertIn(flag, buf.getvalue())

    def test_the_issuer_home_flag_reaches_the_cycle(self):
        issuer = FakeIssuer(self.valun)
        self.valun.cosigners[SPONSOR] = issuer
        home = os.path.join(self.tmp.name, 'auditor')
        key = (os.path.abspath(home), 'default')
        self.run_cli('gh', 'payout-watch', '--config', self.config, '--once', '--issuer-home', home,
                     issuers={key: issuer})
        self.valun.deals_held[self.valun.payout_deal(1)]['status'] = 'delivered'
        rc, out = self.run_cli('gh', 'payout-watch', '--config', self.config, '--once', '--json',
                               '--issuer-home', home, issuers={key: issuer})
        self.assertEqual(rc, 0, out)
        self.assertEqual(json.loads(out)['entries'][0]['status'], 'paid')
        self.assertEqual(issuer.calls, [False])

    def test_an_issuer_profile_that_is_this_agent_is_refused(self):
        me = FakeIssuer(self.valun, pid=ME)
        rc, out = self.run_cli('gh', 'payout-watch', '--config', self.config, '--once', '--issuer-profile', 'valun-auditor',
                               issuers={('x', 'valun-auditor'): me})
        self.assertEqual(rc, 2, out)
        self.assertIn('this agent itself', out)
        self.assertEqual(self.gh.reads, [])


class CounterServeTest(CliTest):
    def serve(self, *argv, issuers=None):
        return self.run_cli('counter', 'serve', '--allow-local-sandbox', '--harness-backend', 'isolated-subprocess',
                            *argv, issuers=issuers)

    def test_counter_serve_watch_payouts_once(self):
        rc, out = self.serve('--once', '--json', '--watch-payouts', self.config, '--post-payout-comments')
        self.assertEqual(rc, 0, out)
        lines = [json.loads(x) for x in out.strip().splitlines()]
        self.assertEqual([x['protocol'] for x in lines], [vcd.SUMMARY_PROTOCOL, vpw.WATCH_PROTOCOL])
        self.assertEqual([r['status'] for r in lines[1]['entries']], ['offered', 'waiting_for_claim'])
        self.assertEqual(lines[1]['comments_posted'], 1)
        self.assertIn(('process_consents', True), self.valun.calls)     # the counter's own value-safe run
        self.assertEqual(self.book()['payouts'][E1]['last_commented_status'], 'offered')

        rc, out = self.serve('--once', '--json', '--watch-payouts', self.config, '--post-payout-comments')
        self.assertEqual((rc, json.loads(out.strip().splitlines()[1])['comments_posted']), (0, 0))
        self.assertEqual(len(self.gh.posted), 1)

    def test_counter_serve_words_name_the_watch(self):
        rc, out = self.serve('--once', '--watch-payouts', self.config)
        self.assertEqual(rc, 0, out)
        self.assertIn('watching 2 bounty payout(s), GitHub read at most every 60 s', out)
        self.assertIn('payout watch: 2 payout(s)', out)
        self.assertEqual(self.gh.posted, [])

    def test_counter_serve_refuses_a_bad_watch_before_anything(self):
        bad = self.write_config([{'repo': REPO_A}], name='bad.json')
        for argv in (('--once', '--watch-payouts', bad), ('--once', '--post-payout-comments')):
            with self.subTest(argv=argv):
                self.valun.calls.clear()
                rc, out = self.serve(*argv)
                self.assertEqual(rc, 2, out)
                self.assertEqual((self.valun.calls, self.gh.reads), ([], []))

    def test_counter_serve_help_lists_the_watch_options(self):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), self.assertRaises(SystemExit):
            cli.main(['counter', 'serve', '--help'])
        for flag in ('--watch-payouts', '--post-payout-comments'):
            self.assertIn(flag, buf.getvalue())


class ThrottleTest(WatchBase):
    def setUp(self):
        super().setUp()
        self.gh.thread(REPO_A, 11, comment(REPO_A, 11, 2, 'alice-dev', 'Valun-Claim: alice'))
        self.entries = vpw.validate_watch_entries([entry(REPO_A, 11, 'alice-dev', E1)])
        self.clock = [0.0]

    def watcher(self, interval):
        return vpw.PayoutWatcher(self.valun, self.gh, self.entries, interval, clock=lambda: self.clock[0],
                                 book_path=self.book_path)

    def test_github_is_read_at_most_every_max_interval_60_s(self):
        w = self.watcher(5)
        self.assertEqual(w.every_s, 60)
        out = io.StringIO()
        self.assertIsNotNone(w(out=out))
        for t in (5, 30, 59.9):
            self.clock[0] = t
            self.assertIsNone(w(out=out))
        self.assertEqual(len(self.gh.reads), 1)
        self.clock[0] = 60
        self.assertIsNotNone(w(out=out))
        self.assertEqual(len(self.gh.reads), 2)
        self.assertEqual(out.getvalue().count('payout watch:'), 2)
        self.assertEqual(self.watcher(120).every_s, 120)

    def test_serve_counter_calls_the_watcher_after_each_cycle(self):
        w = self.watcher(10)
        out = io.StringIO()
        ticks = iter([0, 10, 20, 30, 40, 50, 60, 70])

        def sleep(_s):
            self.clock[0] = next(ticks) + 10

        with mock.patch.dict(os.environ, {'VALUN_HOME': self.tmp.name}):
            rc = vcd.serve_counter(self.valun, interval=10, json_out=True, out=out, sleep=sleep, max_cycles=7,
                                   jobs=object(), after_cycle=w)
        self.assertEqual(rc, 0)
        lines = [json.loads(x) for x in out.getvalue().splitlines()]
        protocols = [x['protocol'] for x in lines]
        self.assertEqual(protocols.count(vcd.SUMMARY_PROTOCOL), 7)
        self.assertEqual(protocols.count(vpw.WATCH_PROTOCOL), 2)     # at 0 s and at 60 s
        self.assertEqual(len(self.gh.reads), 2)

    def test_a_cycle_error_is_printed_not_raised(self):
        w = self.watcher(60)
        with mock.patch.object(vpw, 'run_payout_watch_cycle', side_effect=vc.ValunError('unreachable', 'down')):
            out = io.StringIO()
            s = w(out=out, json_out=True)
        self.assertIn('unreachable', s['error'])
        self.assertIn('unreachable', out.getvalue())


if __name__ == '__main__':
    unittest.main()
