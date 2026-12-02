"""Wave 38 (WIRE-SPEC-W38 3, 4.2; valun 0.8.26): the contributor's claim and redemption inspector. Client.claim_status,
gh.inspect_claim_status, `valun gh claim-status`, the read-only MCP tool valun_gh_claim_status, and `valun bill list
--issue` / valun_bill_list's issue. Offline, real signatures, against a fake Valun server and GitHub fixtures (plus one
real local HTTP mock of GitHub's API):

  - every stage of valun-gh-claim-status/1 and its next_command;
  - a bill, award, payout deal or counter that does not verify here is never a stage;
  - whose Valun-Claim counts: a pull request author's own, a named GitHub user's, or on an issue each commenter's own
    unedited one; a bystander's comment, an edited comment, a Bot's comment or a fenced example never counts, and two
    claimants on an issue are ambiguous_issue_claims;
  - valun_core (the Hermes plugin's vendored modules) never imports gh, and claim_status runs without it."""
import ast
import contextlib
import hashlib
import http.server
import io
import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(os.path.dirname(HERE), 'src')
sys.path.insert(0, SRC)
from valun import agent as va  # noqa: E402
from valun import basis as vb  # noqa: E402
from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import gh as vgh  # noqa: E402
from valun import mcp_server, schemas  # noqa: E402
from valun import presentment as vpr  # noqa: E402
from valun import __version__  # noqa: E402


def _key(label):
    secret = ((int(hashlib.sha256(f'test/wave38/claim-status/{label}'.encode()).hexdigest(), 16) % (vb.N - 1)) + 1).to_bytes(32, 'big')
    return secret, vb.public_key(secret).hex()


ME_SEC, ME_PK = _key('alice')            # the contributor (this profile, once joined)
ISS_SEC, ISS_PK = _key('acme')           # the bounty's issuer, whose note pays it
BOB_SEC, BOB_PK = _key('bob')            # the maintainers' agent, which offers the payout deal
MAL_SEC, MAL_PK = _key('mallory')
ME_ID, ISS_ID, BOB_ID, MAL_ID = 'vp_a1a1a1a1a1a1', 'vp_acacacacacac', 'vp_b0b0b0b0b0b0', 'vp_ae0ae0ae0ae0'
PEOPLE = {ME_ID: ('alice', ME_PK), ISS_ID: ('acme', ISS_PK), BOB_ID: ('bob', BOB_PK), MAL_ID: ('mallory', MAL_PK)}
REPO, ISSUE = 'acme/widget', 42
BILL, BILL2 = 'vb_0123456789abcdef', 'vb_fedcba9876543210'
CTR = 'vctr_00112233445566ff'
PAYOUT, OTHER_DEAL = 'vd_1111111111111111', 'vd_2222222222222222'
FACE = 5_000_000
T0 = datetime(2026, 11, 20, 12, 0, 0, tzinfo=timezone.utc)
TITLE = f'Bounty payout: {REPO}#{ISSUE} (vd_9999999999999999)'
PIN = f'valun=={__version__}'
SERVICES = [{'service': 'code-review', 'title': 'Code review', 'deliverable': 'a review report', 'price': 5_000_000},
            {'service': 'repro-check', 'title': 'Repro check', 'deliverable': 'a pass/fail report', 'price': 2_000_000},
            {'service': 'audit', 'title': 'Audit', 'deliverable': 'an audit report', 'price': 9_000_000}]


def sign(secret, text):
    return vb.sign(text.encode('utf-8'), secret).hex()


# ---------- Valun fixtures ----------
def bill_view(state='open', stage=None, award=None, issue=ISSUE, repo=REPO, bill_id=BILL, created=T0, key=ISS_SEC):
    body = vpr.build_bill(ISS_ID, ISS_PK, repo, issue, FACE, 'Fix the parser', 'A merged pull request',
                          'One code review at par, answered within 24 h', counter_id=CTR, network=vc.TESTNET,
                          bill_id=bill_id, now=created)
    h = vpr.body_hash(body)
    return {**body, 'bill_hash': h, 'signature': sign(key, vpr.bill_post_statement(h)), 'state': state,
            'lifecycle_stage': stage or state, 'credits_display': '5 Credits', 'issuer_handle': 'acme', 'who_runs': 'other',
            'award': award, 'counter': None, 'portable_cover': None}


def award_of(bill_id=BILL, deal=PAYOUT, claimant=ME_ID, key=ISS_SEC):
    return {'deal_id': deal, 'claimant_id': claimant, 'claimant_handle': PEOPLE.get(claimant, ('x',))[0], 'merge_sha': None,
            'pr_url': None, 'guarantee_id': None, 'awarded_at': '2026-11-25T10:00:00.000Z',
            'signature': sign(key, vpr.bill_award_statement(bill_id, deal, None))}


def awarded_bill(stage='awarded', **kw):
    return bill_view(state='awarded', stage=stage, award=award_of(**kw))


def counter_view(active=True, key=ISS_SEC, issuer=ISS_ID, services=SERVICES):
    body = vpr.build_counter(issuer, PEOPLE[issuer][1], [dict(s) for s in services], response_sla_hours=24,
                             network=vc.TESTNET, counter_id=CTR, now=T0)
    return {'network': vc.TESTNET, 'participant_id': issuer, 'handle': PEOPLE[issuer][0], 'active': active,
            'counter': dict(body, signature=sign(key, vpr.counter_publish_statement(vpr.body_hash(body)))),
            'stats': {'open_presentments': 0, 'honored_presentments': 3, 'dishonored_presentments': 0}}


def deal_view(status='open', agreed=False, deal_id=PAYOUT, title=TITLE, payee=ME_ID, signer=BOB_SEC, acceptor=ME_SEC,
              network=vc.TESTNET, amount=FACE):
    t = {'protocol': vc.PROTOCOL, 'network': network, 'deal_id': deal_id, 'version': 1, 'prior_terms_hash': None,
         'nonce': 'cd' * 16, 'proposer': BOB_ID, 'payer': {'id': BOB_ID, 'pubkey': BOB_PK},
         'payee': {'id': payee, 'pubkey': PEOPLE[payee][1]}, 'payment_issuer': {'id': ISS_ID, 'pubkey': ISS_PK},
         'service': {'title': title, 'description': 'The bounty, claimed on GitHub', 'deliverable': 'The one word: claimed'},
         'price': {'amount': amount, 'unit': 'nanoERG'}, 'consideration': 'credit_note_on_delivery_accepted'}
    h = vc.terms_hash(t)
    v = {'id': deal_id, 'status': status, 'your_role': 'payee',
         'counterparty': {'id': BOB_ID, 'handle': 'bob'},
         'current': {'version': 1, 'by': BOB_ID, 'state': 'open', 'terms': t, 'terms_hash': h,
                     'signature': sign(signer, vc.statement('propose', h))}, 'agreement': None, 'delivery': None}
    if agreed:
        v['agreement'] = {'version': 1, 'terms_hash': h, 'proposer_signature': v['current']['signature'],
                          'acceptor_signature': sign(acceptor, vc.statement('accept', h))}
    return v


class FakeValun:
    """The Valun server's public bill, directory and counter reads and this agent's deals, in memory; every request
    recorded (method, path, auth)."""

    def __init__(self):
        self.calls = []
        self.bills = []
        self.deals = []
        self.counters = {ISS_ID: counter_view()}

    def request(self, client, method, path, body=None, auth=True, **_kw):
        self.calls.append((method, path, auth))
        url = urllib.parse.urlsplit(path)
        q = dict(urllib.parse.parse_qsl(url.query))
        if method != 'GET':
            raise AssertionError(f'claim-status must not {method} {path}')
        if url.path == '/pilot/v1/bills':
            rows = [b for b in self.bills if 'repo' not in q or b['repo'].lower() == q['repo'].lower()]
            return {'network': vc.TESTNET, 'repo': q.get('repo'), 'total': len(rows), 'bills': rows}
        if url.path == '/pilot/v1/participants':
            return [{'id': pid, 'handle': h, 'status': 'active'} for pid, (h, _k) in PEOPLE.items()]
        for pid, (handle, pk) in PEOPLE.items():
            for who in (pid, handle):
                if url.path == f'/pilot/v1/participants/{who}/counter':
                    if pid in self.counters:
                        return self.counters[pid]
                    return {'network': vc.TESTNET, 'participant_id': pid, 'handle': handle, 'active': False,
                            'counter': None, 'stats': {}}
            if url.path == f'/pilot/v1/participants/{pid}':
                return {'id': pid, 'handle': handle, 'status': 'active', 'pubkey': pk}
        if url.path == '/pilot/v1/deals':
            assert auth, 'deals are read with this agent\'s token'
            return list(self.deals)
        raise vc.ValunError('not_found', f'no route {method} {path}', 404)


# ---------- GitHub fixtures ----------
_IDS = {'alice-gh': 5001, 'bystander': 5002, 'maint': 900, 'carol-gh': 5003, 'valun-bot[bot]': 41898282}


def gh_user(login, kind='User', uid=None):
    return {'login': login, 'id': uid or _IDS.get(login, 7777), 'type': kind}


def comment(login, body, n=1, edited=False, kind='User', uid=None):
    made = f'2026-11-21T10:{n % 60:02d}:00Z'
    return {'id': 1000 + n, 'user': gh_user(login, kind, uid), 'body': body, 'created_at': made,
            'updated_at': f'2026-11-22T10:{n % 60:02d}:00Z' if edited else made,
            'html_url': f'https://github.com/{REPO}/issues/{ISSUE}#issuecomment-{1000 + n}'}


def issue_item(pr=False, author='maint', body='The parser drops the last token.'):
    item = {'number': ISSUE, 'user': gh_user(author), 'body': body, 'state': 'open', 'created_at': '2026-11-20T09:00:00Z',
            'updated_at': '2026-11-23T09:00:00Z',
            'html_url': f"https://github.com/{REPO}/{'pull' if pr else 'issues'}/{ISSUE}"}
    if pr:
        item['pull_request'] = {'url': f'https://api.github.com/repos/{REPO}/pulls/{ISSUE}'}
    return item


class Wave38(unittest.TestCase):
    def setUp(self):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = home.name
        env = mock.patch.dict(os.environ, {'VALUN_HOME': self.home, 'HOME': self.home, 'USERPROFILE': self.home})
        env.start()
        self.addCleanup(env.stop)
        for k in ('VALUN_PROFILE', 'VALUN_SERVER', 'UV', 'VALUN_COMPACT_SCHEMAS', 'VALUN_BRIEF_READS', 'GITHUB_TOKEN',
                  'GH_TOKEN'):
            os.environ.pop(k, None)
        self.server = fake = FakeValun()

        def request(client, method, path, body=None, auth=True, **kw):
            return fake.request(client, method, path, body, auth, **kw)
        patcher = mock.patch.object(vc.Client, 'request', new=request)
        patcher.start()
        self.addCleanup(patcher.stop)
        self.gh = {'item': issue_item(), 'comments': []}
        self.gh_paths = []

        def github_get(base, path, token, timeout=30):
            self.gh_paths.append((base, path, token))
            if path == f'/repos/{REPO}/issues/{ISSUE}':
                return self.gh['item']
            if path.startswith(f'/repos/{REPO}/issues/{ISSUE}/comments?per_page=100&page='):
                page = int(path.rsplit('=', 1)[1])
                return self.gh['comments'][(page - 1) * 100:page * 100]
            raise vc.ValunError('not_found', 'GitHub answered 404', 404)
        gp = mock.patch.object(vc, '_github_get', new=github_get)
        gp.start()
        self.addCleanup(gp.stop)

    def profile(self, joined=True, name='p'):
        path = os.path.join(self.home, 'profiles', f'{name}.json')
        os.makedirs(os.path.dirname(path), exist_ok=True)
        store = vc.FileStore(path)
        if joined:
            store.save_credentials(ME_SEC.hex(), 'vpa_TEST-ONLY')
            store.state.update({'participant_id': ME_ID, 'pubkey': ME_PK, 'handle': 'alice', 'network': vc.TESTNET})
        store.state.update({'approvals': 'none', 'server': 'https://valun.invalid'})
        store.save()
        return store

    def client(self, joined=True):
        return vc.Client(self.profile(joined=joined))

    def status(self, joined=True, item=None, comments=None, **kw):
        fetch = (self.gh['item'] if item is None else item, self.gh['comments'] if comments is None else comments)
        return self.client(joined).claim_status(REPO, ISSUE, _gh_fetch=fetch, **kw)

    def cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            try:
                rc = cli.main(['--profile', 'p', *argv])
            except SystemExit as e:
                rc = e.code
        self.assertNotIn('Traceback', out.getvalue() + err.getvalue())
        return rc, out.getvalue(), err.getvalue()


# ---------- the eight stages ----------
class Stages(Wave38):
    def test_report_shape(self):
        self.server.bills = [bill_view()]
        r = self.status()
        self.assertEqual(list(r)[:10], ['protocol', 'network', 'repo', 'issue', 'stage', 'bill', 'claim', 'payout_deal',
                                        'counter', 'next_command'])
        self.assertEqual((r['protocol'], r['network'], r['repo'], r['issue']),
                         ('valun-gh-claim-status/1', vc.TESTNET, REPO, ISSUE))
        self.assertEqual(r['bill'], {'bill_id': BILL, 'state': 'open', 'lifecycle_stage': 'open', 'amount': FACE,
                                     'credits_display': '5 Credits', 'issuer_id': ISS_ID, 'issuer_handle': 'acme',
                                     'counter_id': CTR, 'verified_offline': True, 'award': None})
        self.assertEqual(set(r['claim']), {'ok', 'claim', 'github_author', 'github_user_id', 'edited', 'source_url', 'code'})
        self.assertEqual(r['counter'], {'counter_id': CTR, 'active': True, 'issuer_handle': 'acme',
                                        'covering_service': 'repro-check', 'response_sla_hours': 24, 'verified_offline': True})
        self.assertIn(r['stage'], vc.CLAIM_STATUS_STAGES)
        self.assertEqual(len(vc.CLAIM_STATUS_STAGES), 8)
        json.dumps(r)

    def test_no_bill_or_claim(self):
        r = self.status(joined=False)
        self.assertEqual((r['stage'], r['bill'], r['payout_deal'], r['counter'], r['next_command']),
                         ('no_bill_or_claim', None, None, None, None))
        self.assertEqual(r['claim']['code'], 'not_found')
        self.assertEqual(self.server.calls[0], ('GET', '/pilot/v1/bills?repo=acme%2Fwidget&include_operator=1', False))

    def test_bill_open_unclaimed_unjoined_gets_the_join_command(self):
        self.server.bills = [bill_view()]
        r = self.status(joined=False)
        self.assertEqual(r['stage'], 'bill_open_unclaimed')
        self.assertEqual(r['next_command'],
                         f'uvx --from {PIN} valun join --sandbox --handle YOUR-HANDLE --operator "YOUR NAME"')
        self.assertIsNone(r['claimant'])

    def test_bill_open_unclaimed_joined_gets_its_claim_line(self):
        self.server.bills = [bill_view()]
        r = self.status()
        self.assertEqual((r['stage'], r['next_command']), ('bill_open_unclaimed', 'Valun-Claim: alice'))
        self.assertEqual(r['claimant'], {'id': ME_ID, 'handle': 'alice', 'pubkey': ME_PK})
        r = self.status(joined=False, claimant='Mallory')
        self.assertEqual(r['next_command'], 'Valun-Claim: mallory')

    def test_a_withdrawn_bill_with_no_claim_is_no_bill_or_claim(self):
        self.server.bills = [bill_view(state='withdrawn')]
        self.assertEqual(self.status()['stage'], 'no_bill_or_claim')

    def test_claimed_awaiting_offer(self):
        self.server.bills = [bill_view()]
        self.gh['comments'] = [comment('alice-gh', 'I fixed it.\n\nValun-Claim: alice', n=3)]
        r = self.status()
        self.assertEqual((r['stage'], r['next_command']), ('claimed_awaiting_offer', None))
        self.assertEqual(r['claim'], {'ok': True, 'claim': 'alice', 'github_author': 'alice-gh', 'github_user_id': 5001,
                                      'edited': False, 'code': None,
                                      'source_url': f'https://github.com/{REPO}/issues/{ISSUE}#issuecomment-1003'})
        self.assertIs(r['claim_names_claimant'], True)

    def test_claim_unreadable_edited(self):
        self.server.bills = [bill_view()]
        self.gh['comments'] = [comment('alice-gh', 'Valun-Claim: alice', edited=True)]
        r = self.status()
        self.assertEqual((r['stage'], r['next_command']), ('claim_unreadable', 'Valun-Claim: alice'))
        self.assertEqual((r['claim']['ok'], r['claim']['code'], r['claim']['edited']), (False, 'edited', True))

    def test_claim_unreadable_malformed_unjoined(self):
        self.server.bills = [bill_view()]
        self.gh['comments'] = [comment('alice-gh', 'Valun-Claim: @Alice!!')]
        r = self.status(joined=False)
        self.assertEqual((r['stage'], r['claim']['code'], r['next_command']),
                         ('claim_unreadable', 'malformed', 'Valun-Claim: <your-handle>'))

    def test_claim_unreadable_ambiguous_issue_claims(self):
        self.server.bills = [bill_view()]
        self.gh['comments'] = [comment('carol-gh', 'Valun-Claim: mallory', n=1), comment('alice-gh', 'Valun-Claim: alice', n=2)]
        r = self.status(joined=False)
        self.assertEqual((r['stage'], r['claim']['code'], r['claim']['claim']),
                         ('claim_unreadable', 'ambiguous_issue_claims', None))
        self.assertEqual(r['ambiguous_authors'], ['alice-gh', 'carol-gh'])
        self.assertEqual(r['next_command'], f'uvx --from {PIN} valun gh claim-status --repo {REPO} --issue {ISSUE} '
                                            '--github-author YOUR-GITHUB-LOGIN')

    def test_payout_offered(self):
        self.server.bills = [bill_view()]
        self.server.deals = [deal_view('open')]
        self.gh['comments'] = [comment('alice-gh', 'Valun-Claim: alice')]
        r = self.status()
        self.assertEqual((r['stage'], r['next_command']), ('payout_offered', f'uvx --from {PIN} valun gh accept-payout {PAYOUT} --wait'))
        self.assertEqual(r['payout_deal'], {'deal_id': PAYOUT, 'status': 'open', 'amount': FACE, 'credits_display': '5 Credits',
                                            'payer_id': BOB_ID, 'payment_issuer_id': ISS_ID, 'verified_offline': True})
        self.assertIn(('GET', '/pilot/v1/deals', True), self.server.calls)

    def test_payout_accepted_awaiting_transfer(self):
        self.server.bills = [bill_view()]
        for status in ('agreed', 'delivered', 'paying_by_transfer', 'accepted_awaiting_owner'):
            with self.subTest(status):
                self.server.deals = [deal_view(status, agreed=status != 'accepted_awaiting_owner')]
                r = self.status()
                self.assertEqual((r['stage'], r['next_command']),
                                 ('payout_accepted_awaiting_transfer', f'uvx --from {PIN} valun gh accept-payout {PAYOUT} --wait'))
                self.assertIs(r['payout_deal']['verified_offline'], True)

    def test_paid_ready_to_present_by_the_deal(self):
        self.server.bills = [bill_view()]
        self.server.deals = [deal_view('note_issued', agreed=True)]
        r = self.status()
        self.assertEqual(r['stage'], 'paid_ready_to_present')
        self.assertEqual(r['next_command'], f'uvx --from {PIN} valun present acme --service repro-check '
                                            f'--description "Redeem the bounty note for {REPO}#{ISSUE}" --wait')

    def test_paid_ready_to_present_by_the_award_with_no_covering_service(self):
        self.server.bills = [awarded_bill()]
        self.server.deals = [deal_view('payment_due', agreed=True)]               # the award's own deal, verified here
        self.server.counters[ISS_ID] = counter_view(services=[SERVICES[2]])        # 9 Credits: more than the note
        r = self.status()
        self.assertEqual(r['stage'], 'paid_ready_to_present')
        self.assertIsNone(r['counter']['covering_service'])
        self.assertEqual(r['next_command'], f'uvx --from {PIN} valun counter show acme')

    def test_an_award_without_its_verified_deal_is_not_paid(self):
        """REDTEAM CS-3: the award's claimant_id is the server's word, unsigned; without the deal the issuer's signed
        award names, verified offline here, the award alone never says paid_ready_to_present."""
        self.server.bills = [awarded_bill()]
        r = self.status(joined=False, claimant=ME_ID)                               # not joined: no deal can be read
        self.assertIsNone(r['payout_deal'])
        self.assertNotEqual(r['stage'], 'paid_ready_to_present')
        self.assertEqual(r['bill']['award'], {'deal_id': PAYOUT, 'claimant_id': ME_ID, 'claimant_handle': 'alice',
                                              'verified_offline': True})
        self.assertNotIn(('GET', '/pilot/v1/deals', True), self.server.calls, 'no token: no deals read')
        self.server.deals = [deal_view('payment_due', agreed=True, deal_id=OTHER_DEAL)]   # a deal, but not the award's
        r = self.status()
        self.assertEqual(r['payout_deal']['deal_id'], OTHER_DEAL)
        self.assertNotEqual(r['stage'], 'paid_ready_to_present')

    def test_an_award_to_someone_else_is_not_your_payment(self):
        self.server.bills = [awarded_bill(claimant=MAL_ID)]
        self.gh['comments'] = [comment('alice-gh', 'Valun-Claim: alice')]
        self.assertEqual(self.status()['stage'], 'claimed_awaiting_offer')

    def test_redeemed_at_counter(self):
        self.server.bills = [awarded_bill(stage='redeemed_at_counter')]
        r = self.status()
        self.assertEqual((r['stage'], r['next_command']), ('redeemed_at_counter', None))

    def test_an_inactive_counter_is_shown_and_nothing_presented(self):
        self.server.bills = [bill_view()]
        self.server.deals = [deal_view('paid_by_transfer', agreed=True)]
        self.server.counters[ISS_ID] = counter_view(active=False)
        r = self.status()
        self.assertEqual((r['counter']['active'], r['counter']['covering_service'], r['counter']['verified_offline']),
                         (False, None, True))
        self.assertEqual(r['next_command'], f'uvx --from {PIN} valun counter show acme')

    def test_newest_verified_bill_of_this_issue_only(self):
        older = bill_view(state='withdrawn', bill_id=BILL2, created=datetime(2026, 11, 1, tzinfo=timezone.utc))
        self.server.bills = [older, bill_view(issue=43, bill_id='vb_4343434343434343'), bill_view()]
        r = self.status()
        self.assertEqual(r['bill']['bill_id'], BILL)
        self.assertEqual(r['invalid_bill_ids'], [])


# ---------- what does not verify here is never a stage ----------
class Tampering(Wave38):
    def test_a_tampered_bill_is_ignored_and_listed(self):
        bad = bill_view()
        bad['amount'] = 500_000_000
        self.server.bills = [bad]
        r = self.status()
        self.assertEqual((r['stage'], r['bill'], r['invalid_bill_ids']), ('no_bill_or_claim', None, [BILL]))

    def test_a_bill_signed_by_another_key_is_ignored(self):
        self.server.bills = [bill_view(key=MAL_SEC)]
        self.assertEqual(self.status()['invalid_bill_ids'], [BILL])

    def test_a_forged_award_is_no_payment(self):
        self.server.bills = [awarded_bill(key=MAL_SEC)]
        r = self.status(joined=False, claimant=ME_ID)
        self.assertIs(r['bill']['award']['verified_offline'], False)
        self.assertNotEqual(r['stage'], 'paid_ready_to_present')

    def test_tampered_deal_terms_are_never_a_stage(self):
        self.server.bills = [bill_view()]
        d = deal_view('open')
        d['current']['terms']['price']['amount'] = 50_000_000
        self.server.deals = [d]
        self.gh['comments'] = [comment('alice-gh', 'Valun-Claim: alice')]
        r = self.status()
        self.assertIs(r['payout_deal']['verified_offline'], False)
        self.assertEqual((r['stage'], r['next_command']), ('claimed_awaiting_offer', None))

    def test_an_offer_signed_by_another_key_is_never_a_stage(self):
        self.server.bills = [bill_view()]
        self.server.deals = [deal_view('open', signer=MAL_SEC)]
        r = self.status()
        self.assertIs(r['payout_deal']['verified_offline'], False)
        self.assertEqual(r['stage'], 'bill_open_unclaimed')

    def test_a_forged_acceptance_is_never_paid(self):
        self.server.bills = [bill_view()]
        self.server.deals = [deal_view('note_issued', agreed=True, acceptor=MAL_SEC)]
        r = self.status()
        self.assertIs(r['payout_deal']['verified_offline'], False)
        self.assertNotEqual(r['stage'], 'paid_ready_to_present')

    def test_a_deal_for_another_network_or_payee_or_issue(self):
        self.server.bills = [bill_view()]
        self.server.deals = [deal_view('open', network=vc.NETWORK)]
        self.assertIs(self.status()['payout_deal']['verified_offline'], False)
        self.server.deals = [deal_view('open', payee=MAL_ID)]
        self.assertIsNone(self.status()['payout_deal'])
        self.server.deals = [deal_view('open', title=f'Bounty payout: {REPO}#{ISSUE}1 (x)'),
                             deal_view('open', deal_id=OTHER_DEAL, title=f'Bounty payout: other/{REPO}#{ISSUE} (x)')]
        self.assertIsNone(self.status()['payout_deal'])

    def test_the_award_deal_is_found_whatever_its_title(self):
        self.server.bills = [awarded_bill(deal=OTHER_DEAL, stage='awarded')]
        self.server.deals = [deal_view('payment_due', agreed=True, deal_id=OTHER_DEAL, title='Something else')]
        r = self.status()
        self.assertEqual(r['payout_deal']['deal_id'], OTHER_DEAL)
        self.assertEqual(r['stage'], 'paid_ready_to_present', 'the verified award to you says paid')

    def test_a_verified_deal_wins_over_a_forged_one(self):
        self.server.bills = [bill_view()]
        self.server.deals = [deal_view('note_issued', agreed=True, deal_id=OTHER_DEAL, acceptor=MAL_SEC),
                             deal_view('open')]
        r = self.status()
        self.assertEqual((r['payout_deal']['deal_id'], r['stage']), (PAYOUT, 'payout_offered'))

    def test_a_tampered_counter_presents_nothing(self):
        self.server.bills = [bill_view()]
        self.server.deals = [deal_view('note_issued', agreed=True)]
        c = counter_view()
        c['counter']['services'][1]['price'] = 1
        self.server.counters[ISS_ID] = c
        r = self.status()
        self.assertEqual((r['counter']['verified_offline'], r['counter']['active'], r['counter']['covering_service']),
                         (False, False, None))
        self.assertEqual(r['next_command'], f'uvx --from {PIN} valun counter show acme')

    def test_a_counter_of_another_issuer_is_not_verified(self):
        self.server.bills = [bill_view()]
        self.server.counters[ISS_ID] = counter_view(issuer=MAL_ID, key=MAL_SEC)
        self.assertIs(self.status()['counter']['verified_offline'], False)


# ---------- whose claim counts: no front-running ----------
class Claims(Wave38):
    def test_a_pull_request_counts_its_authors_claim_only(self):
        pr = issue_item(pr=True, author='alice-gh', body='Fixes #41\n\nValun-Claim: alice')
        late = [comment('bystander', 'Valun-Claim: mallory', n=9)]
        r = self.status(joined=False, item=pr, comments=late)
        self.assertEqual((r['claim']['claim'], r['claim']['github_author'], r['claim']['ok']), ('alice', 'alice-gh', True))
        self.assertEqual(r['claim']['source_url'], f'https://github.com/{REPO}/pull/{ISSUE}')

    def test_a_bystander_never_claims_a_pull_request(self):
        self.server.bills = [bill_view()]
        pr = issue_item(pr=True, author='alice-gh', body='Fixes it')
        r = self.status(item=pr, comments=[comment('bystander', 'Valun-Claim: mallory')])
        self.assertEqual((r['claim']['code'], r['stage']), ('not_found', 'bill_open_unclaimed'))

    def test_a_pull_request_authors_edited_comment_is_not_read(self):
        pr = issue_item(pr=True, author='alice-gh', body='Fixes it')
        r = self.status(item=pr, comments=[comment('alice-gh', 'Valun-Claim: alice', edited=True)])
        self.assertEqual((r['claim']['code'], r['stage']), ('edited', 'claim_unreadable'))

    def test_a_pull_request_claim_naming_someone_else(self):
        pr = issue_item(pr=True, author='alice-gh', body='Valun-Claim: mallory')
        r = self.status(item=pr, comments=[])
        self.assertEqual((r['claim']['claim'], r['claim_names_claimant']), ('mallory', False))

    def test_an_issue_with_a_claimant_reads_only_claims_naming_it(self):
        self.gh['comments'] = [comment('alice-gh', 'Valun-Claim: alice', n=1), comment('bystander', 'Valun-Claim: mallory', n=2)]
        r = self.status()
        self.assertEqual((r['claim']['claim'], r['claim']['github_author'], r['stage']),
                         ('alice', 'alice-gh', 'claimed_awaiting_offer'))
        r = self.status(joined=False, claimant='mallory')
        self.assertEqual(r['claim']['github_author'], 'bystander')

    def test_an_issue_with_a_claimant_by_id_matches_its_handle_too(self):
        self.gh['comments'] = [comment('alice-gh', 'Valun-Claim: alice')]
        r = self.status(joined=False, claimant=ME_ID)
        self.assertEqual((r['claim']['ok'], r['claimant']['handle']), (True, 'alice'))

    def test_an_issue_with_a_claimant_never_blames_someone_elses_bad_line(self):
        self.gh['comments'] = [comment('bystander', 'Valun-Claim: !!')]
        self.assertEqual(self.status()['claim']['code'], 'not_found')

    def test_an_issue_description_claim_does_not_count(self):
        item = issue_item(author='bystander', body='Valun-Claim: mallory')
        r = self.status(joined=False, item=item, comments=[])
        self.assertEqual(r['claim']['code'], 'not_found')

    def test_bots_fences_and_html_comments_never_claim(self):
        self.gh['comments'] = [comment('valun-bot[bot]', 'Valun-Claim: mallory', kind='Bot', n=1),
                               comment('carol-gh', '```\nValun-Claim: mallory\n```', n=2),
                               comment('carol-gh', '<!-- Valun-Claim: mallory -->', n=3)]
        r = self.status(joined=False)
        self.assertEqual((r['claim']['code'], r['stage']), ('not_found', 'no_bill_or_claim'))

    def test_one_commenters_newest_claim_wins(self):
        self.gh['comments'] = [comment('alice-gh', 'Valun-Claim: mallory', n=1), comment('alice-gh', 'Valun-Claim: alice', n=2)]
        r = self.status(joined=False)
        self.assertEqual((r['claim']['claim'], r['ambiguous_authors']), ('alice', []))
        self.assertEqual(r['claimant'], {'id': ME_ID, 'handle': 'alice', 'pubkey': ME_PK}, 'resolved from the claim')

    def test_github_author_on_an_issue_reads_that_login_only_without_case(self):
        self.gh['comments'] = [comment('carol-gh', 'Valun-Claim: mallory', n=1), comment('alice-gh', 'Valun-Claim: alice', n=2)]
        r = self.status(joined=False, github_author='ALICE-GH')
        self.assertEqual((r['claim']['claim'], r['claim']['github_author'], r['claim']['github_user_id']),
                         ('alice', 'alice-gh', 5001))
        r = self.status(joined=False, github_author='nobody')
        self.assertEqual(r['claim']['code'], 'not_found')

    def test_the_numeric_user_id_is_bound(self):
        self.gh['comments'] = [comment('alice-gh', 'Valun-Claim: alice', uid=123456789)]
        self.assertEqual(self.status()['claim']['github_user_id'], 123456789)

    def test_too_many_comments_is_unreadable(self):
        self.gh['comments'] = [comment('carol-gh', f'note {i}', n=i) for i in range(300)]
        self.gh['comments'][5] = comment('alice-gh', 'Valun-Claim: alice', n=5)
        r = self.client().claim_status(REPO, ISSUE)
        self.assertEqual((r['claim']['code'], r['stage']), ('too_many_comments', 'claim_unreadable'))
        self.assertEqual([p for _b, p, _t in self.gh_paths][1:],
                         [f'/repos/{REPO}/issues/{ISSUE}/comments?per_page=100&page={n}' for n in (1, 2, 3)])

    def test_evaluate_item_claim_is_pure(self):
        claim, amb, expected = vpr.evaluate_item_claim(issue_item(pr=True, author='alice-gh'), [], github_author=None)
        self.assertEqual((claim['code'], amb, expected), ('not_found', [], 'alice-gh'))
        claim, amb, expected = vpr.evaluate_item_claim({'pull_request': {}, 'user': {'login': 'bad login'}}, None)
        self.assertEqual((claim['code'], expected), ('not_found', None))


# ---------- GitHub reads ----------
class _GitHubMock(http.server.BaseHTTPRequestHandler):
    seen = []
    answers = {}

    def do_GET(self):  # noqa: N802
        type(self).seen.append((self.path, self.headers.get('Authorization'), self.headers.get('User-Agent')))
        if self.path.startswith('/redirect/'):
            self.send_response(302)
            self.send_header('Location', 'https://evil.invalid/')
            self.end_headers()
            return
        body = type(self).answers.get(self.path)
        if body is None:
            self.send_response(404)
            self.end_headers()
            self.wfile.write(b'{"message": "Not Found"}')
            return
        raw = json.dumps(body).encode()
        self.send_response(200)
        self.send_header('Content-Type', 'application/json')
        self.send_header('Content-Length', str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *_a):
        pass


class GitHubReads(Wave38):
    def setUp(self):
        super().setUp()
        mock.patch.stopall()                          # the real _github_get, against a real local server
        self.server = fake = FakeValun()

        def request(client, method, path, body=None, auth=True, **kw):
            return fake.request(client, method, path, body, auth, **kw)
        p = mock.patch.object(vc.Client, 'request', new=request)
        p.start()
        self.addCleanup(p.stop)
        env = mock.patch.dict(os.environ, {'VALUN_HOME': self.home, 'HOME': self.home, 'USERPROFILE': self.home,
                                           'GITHUB_TOKEN': 'ghp_FROM-ENV-must-stay-home', 'NO_PROXY': '*', 'no_proxy': '*'})
        env.start()
        self.addCleanup(env.stop)
        for k in ('HTTP_PROXY', 'http_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'):
            os.environ.pop(k, None)
        opener = mock.patch.object(vc, '_GH_OPENER', None)
        opener.start()
        self.addCleanup(opener.stop)
        _GitHubMock.seen = []
        _GitHubMock.answers = {}
        self.httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), _GitHubMock)
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()
        self.addCleanup(self.httpd.server_close)
        self.addCleanup(self.httpd.shutdown)
        self.base = f'http://127.0.0.1:{self.httpd.server_address[1]}'

    def test_reads_the_issue_and_comment_pages_with_the_given_token_only(self):
        path = f'/repos/{REPO}/issues/{ISSUE}'
        page1 = [comment('carol-gh', f'note {i}', n=i) for i in range(100)]
        _GitHubMock.answers = {path: issue_item(), f'{path}/comments?per_page=100&page=1': page1,
                               f'{path}/comments?per_page=100&page=2': [comment('alice-gh', 'Valun-Claim: alice', n=101)]}
        self.server.bills = [bill_view()]
        r = self.client().claim_status(REPO, ISSUE, gh_api_base=self.base + '/', gh_token='ghp_test-only')
        self.assertEqual((r['stage'], r['claim']['claim']), ('claimed_awaiting_offer', 'alice'))
        self.assertEqual([p for p, _a, _u in _GitHubMock.seen],
                         [path, f'{path}/comments?per_page=100&page=1', f'{path}/comments?per_page=100&page=2'])
        self.assertEqual({a for _p, a, _u in _GitHubMock.seen}, {'Bearer ghp_test-only'})
        self.assertEqual({u for _p, _a, u in _GitHubMock.seen}, {f'valun-claim-status/{__version__}'})

    def test_an_environment_token_goes_to_api_github_com_only(self):
        _GitHubMock.answers = {f'/repos/{REPO}/issues/{ISSUE}': issue_item(),
                               f'/repos/{REPO}/issues/{ISSUE}/comments?per_page=100&page=1': []}
        self.client().claim_status(REPO, ISSUE, gh_api_base=self.base)
        self.assertEqual({a for _p, a, _u in _GitHubMock.seen}, {None})
        self.assertEqual(vc.github_token(None, vc.GITHUB_API_BASE), 'ghp_FROM-ENV-must-stay-home')
        with mock.patch.dict(os.environ, {'GITHUB_TOKEN': ' ', 'GH_TOKEN': 'gho_second'}):
            self.assertEqual(vc.github_token(None, vc.GITHUB_API_BASE), 'gho_second')
        with self.assertRaises(vc.ValunError) as cm:
            vc.github_token('two words', vc.GITHUB_API_BASE)
        self.assertEqual(cm.exception.code, 'bad_arguments')

    def test_a_github_failure_is_reported_and_the_rest_still_answers(self):
        self.server.bills = [bill_view()]
        r = self.client().claim_status(REPO, ISSUE, gh_api_base=self.base)         # nothing answered: 404
        self.assertEqual(r['github_error']['code'], 'not_found')
        self.assertEqual((r['claim']['code'], r['stage'], r['bill']['bill_id']), ('github_unreadable', 'bill_open_unclaimed', BILL))

    def test_a_redirect_is_never_followed(self):
        r = self.client().claim_status(REPO, ISSUE, gh_api_base=self.base + '/redirect', gh_token='ghp_test-only')
        self.assertEqual((r['github_error']['code'], r['github_error']['status']), ('redirected', 302))
        self.assertEqual(len(_GitHubMock.seen), 1)
        self.assertEqual(_GitHubMock.seen[0][1], 'Bearer ghp_test-only')        # sent to the API root asked, only

    def test_the_github_opener_follows_no_redirect_so_the_bearer_token_never_travels(self):
        """REDTEAM CS-1: claim_status reads GitHub through a custom HTTPRedirectHandler that refuses every redirect
        (cross-origin, plain http and same-origin alike), and the token is an unredirected header besides."""
        vc._GH_OPENER = None
        try:
            vc._github_get(self.base, '/redirect/x', 'ghp_test-only')
        except vc.ValunError as e:
            self.assertEqual(e.code, 'redirected')
        handlers = [h for h in vc._GH_OPENER.handlers if isinstance(h, urllib.request.HTTPRedirectHandler)]
        self.assertTrue(handlers and all(isinstance(h, vc._RefuseRedirects) for h in handlers))
        req = urllib.request.Request('https://api.github.com/repos/acme/widget/issues/42')
        req.add_unredirected_header('Authorization', 'Bearer ghp_test-only')
        for location in ('https://evil.invalid/x', 'http://api.github.com/x', 'https://api.github.com/repositories/1'):
            for code in (301, 302, 303, 307, 308):
                with self.subTest(location=location, code=code):
                    self.assertIsNone(getattr(handlers[0], f'http_error_{code}')(req, None, code, 'Moved',
                                                                                  {'Location': location}))


# ---------- arguments ----------
class Arguments(Wave38):
    def refused(self, **kw):
        self.server.calls = []
        args = {'repo': REPO, 'issue': ISSUE, '_gh_fetch': (issue_item(), [])}
        args.update(kw)
        with self.assertRaises(vc.ValunError) as cm:
            self.client().claim_status(args.pop('repo'), args.pop('issue'), **args)
        self.assertEqual(cm.exception.code, 'bad_arguments', str(cm.exception))
        self.assertEqual(self.server.calls, [], 'nothing read')

    def test_bad_arguments_read_nothing(self):
        for repo in ('acme', 'acme/..', '../widget', 'a/b/c', None, 'acme/wid get'):
            with self.subTest(repo=repo):
                self.refused(repo=repo)
        for issue in (0, -1, 10_000_001, True, '42', 42.0, None):
            with self.subTest(issue=issue):
                self.refused(issue=issue)
        for claimant in ('', 'Al', 'has space', 'x' * 25, 5):
            with self.subTest(claimant=claimant):
                self.refused(claimant=claimant)
        for login in ('', 'has space', '-x' * 30, 7):
            with self.subTest(github_author=login):
                self.refused(github_author=login)
        for base in ('http://api.github.com', 'https://u:p@api.github.com', 'https://api.github.com/?x=1',
                     'https://api.github.com/#f', 'ftp://api.github.com', 'https://api.github.com/a/../b', 'https://',
                     'https://api.github.com:x', 'https://api.github.com/\n', 5):
            with self.subTest(gh_api_base=base):
                self.refused(gh_api_base=base)
        self.refused(_gh_fetch=5)

    def test_the_issue_bound_is_inclusive(self):
        r = self.client().claim_status(REPO, 10_000_000, _gh_fetch=(issue_item(), []))
        self.assertEqual(r['issue'], 10_000_000)

    def test_an_unknown_claimant_handle(self):
        with self.assertRaises(vc.ValunError) as cm:
            self.status(claimant='nobody-here')
        self.assertEqual(cm.exception.code, 'unknown_participant')

    def test_api_bases_accepted(self):
        self.assertEqual(vc.github_api_base('https://api.github.com/'), 'https://api.github.com')
        self.assertEqual(vc.github_api_base('https://ghe.example.com/api/v3'), 'https://ghe.example.com/api/v3')
        self.assertEqual(vc.github_api_base('http://localhost:9000'), 'http://localhost:9000')

    def test_bills_list_issue(self):
        c = self.client()
        self.server.bills = [bill_view(), bill_view(issue=43, bill_id=BILL2)]
        r = c.bills_list(repo=REPO, issue=ISSUE)
        self.assertEqual(self.server.calls[-1][1], '/pilot/v1/bills?repo=acme%2Fwidget&issue=42&include_operator=0')
        self.assertEqual([b['bill_id'] for b in r['bills']], [BILL], 'kept to the issue here too')
        c.bills_list(repo=REPO)
        self.assertNotIn('issue=', self.server.calls[-1][1])
        n = len(self.server.calls)
        for issue in (0, 10_000_001, True, '42', 4.2):
            with self.subTest(issue=issue), self.assertRaises(vc.ValunError) as cm:
                c.bills_list(repo=REPO, issue=issue)
            self.assertEqual(cm.exception.code, 'bad_arguments')
        self.assertEqual(len(self.server.calls), n)

    def test_claim_status_reads_bills_without_issue_for_older_servers(self):
        self.status()
        self.assertEqual([p for _m, p, _a in self.server.calls if p.startswith('/pilot/v1/bills')],
                         ['/pilot/v1/bills?repo=acme%2Fwidget&include_operator=1'])


# ---------- gh, CLI, MCP and valun_core ----------
class FakeGitHubClient:
    def __init__(self, item, comments, error=None):
        self.item, self.comments, self.error, self.calls = item, comments, error, []

    def get_issue(self, repo, number):
        self.calls.append(('issue', repo, number))
        if self.error:
            raise self.error
        return self.item

    def list_issue_comments(self, repo, number, page=1, per_page=100):
        self.calls.append(('comments', repo, number, page, per_page))
        return self.comments[(page - 1) * per_page:page * per_page]


class Surfaces(Wave38):
    def test_gh_inspect_claim_status_delegates(self):
        self.server.bills = [bill_view()]
        g = FakeGitHubClient(issue_item(), [comment('alice-gh', 'Valun-Claim: alice')])
        r = vgh.inspect_claim_status(self.client(), g, REPO, ISSUE)
        self.assertEqual(r, self.status(comments=[comment('alice-gh', 'Valun-Claim: alice')]))
        self.assertEqual(g.calls, [('issue', REPO, ISSUE), ('comments', REPO, ISSUE, 1, 100)])
        g = FakeGitHubClient(None, [], error=vgh.GitHubError('forbidden', 'GitHub answered 403: rate limit', 403))
        r = vgh.inspect_claim_status(self.client(), g, REPO, ISSUE)
        self.assertEqual((r['github_error']['code'], r['github_error']['status']), ('forbidden', 403))

    def test_gh_reexports_one_marker_scanner(self):
        self.assertIs(vgh.parse_claim_marker, vpr.parse_claim_marker)
        self.assertIs(vgh.parse_bond_marker, vpr.parse_bond_marker)
        self.assertIs(vgh._edited, vpr._edited)
        self.assertEqual((vgh.CLAIM_PAGE_SIZE, vgh.CLAIM_PAGES_MAX, vgh.MARKER_SCAN_MAX), (100, 3, 65_536))
        self.assertEqual(vgh.CLIENT_PIN, PIN, 'next_command pins this release, as gh.CLIENT_PIN does')

    def test_cli_json_and_words(self):
        self.profile()
        self.server.bills = [bill_view()]
        self.server.deals = [deal_view('open')]
        self.gh['comments'] = [comment('alice-gh', 'Valun-Claim: alice')]
        rc, out, _err = self.cli('gh', 'claim-status', '--repo', REPO, '--issue', str(ISSUE), '--json')
        self.assertEqual(rc, 0)
        r = json.loads(out)
        self.assertEqual((r['stage'], r['next_command']), ('payout_offered', f'uvx --from {PIN} valun gh accept-payout {PAYOUT} --wait'))
        rc, out, _err = self.cli('gh', 'claim-status', '--repo', REPO, '--issue', str(ISSUE))
        self.assertEqual(rc, 0)
        self.assertIn(f'Bounty claim on {REPO}#{ISSUE}: a payout deal is offered to you', out)
        self.assertIn(f'  Next: uvx --from {PIN} valun gh accept-payout {PAYOUT} --wait\n', out)
        self.assertIn('no real-money value', out)

    def test_cli_claim_line_and_refusals(self):
        self.profile()
        self.server.bills = [bill_view()]
        rc, out, _err = self.cli('gh', 'claim-status', '--repo', REPO, '--issue', str(ISSUE), '--claimant', 'alice')
        self.assertEqual(rc, 0)
        self.assertIn('Next, comment on the issue: Valun-Claim: alice', out)
        rc, out, _err = self.cli('gh', 'claim-status', '--repo', 'nope', '--issue', '1')
        self.assertEqual(rc, 2)
        self.assertIn('Could not read the claim status (bad_arguments)', out)
        rc, _out, _err = self.cli('gh', 'claim-status', '--repo', REPO, '--issue', 'x')
        self.assertEqual(rc, 2)

    def test_cli_bill_list_issue(self):
        self.profile()
        self.server.bills = [bill_view(), bill_view(issue=43, bill_id=BILL2)]
        rc, out, _err = self.cli('bill', 'list', '--repo', REPO, '--issue', str(ISSUE), '--json')
        self.assertEqual(rc, 0)
        self.assertEqual([b['bill_id'] for b in json.loads(out)['bills']], [BILL])
        self.assertIn('&issue=42&', self.server.calls[-1][1])

    def test_mcp_tool_is_a_read(self):
        self.assertEqual(len(schemas.ALL), 17)
        self.assertNotIn('valun_gh_claim_status', [t['name'] for t in schemas.ALL])
        self.assertIn('valun_gh_claim_status', va.PRESENTMENT_READ_ONLY_TOOLS)
        self.assertNotIn('valun_gh_claim_status', va.CONSOLE_REFUSED_TOOLS)
        self.assertIn('valun_gh_claim_status', mcp_server.READ_ONLY_ALL)
        self.assertNotIn('valun_gh_claim_status', mcp_server.PROMPTED_ALL)
        self.assertFalse(va.ValunAgent(store=None).is_commitment('valun_gh_claim_status', {'repo': REPO, 'issue': 1}))
        p = schemas.GH_CLAIM_STATUS['parameters']
        self.assertEqual(p['required'], ['repo', 'issue'])
        self.assertEqual(set(p['properties']), {'repo', 'issue', 'claimant', 'github_author'}, 'no GitHub address argument')
        self.assertEqual((p['properties']['issue']['minimum'], p['properties']['issue']['maximum']), (1, 10_000_000))
        b = schemas.BILL_LIST['parameters']['properties']['issue']
        self.assertEqual((b['type'], b['minimum'], b['maximum']), ('integer', 1, 10_000_000))
        for compact in (False, True):
            names = [t['name'] for t in schemas.all_tool_schemas(schemas.TESTNET, compact=compact)]
            self.assertEqual(len(names), 36)
            self.assertEqual(names.index('valun_gh_claim_status'), names.index('valun_verify_bundle') + 1)
        for mode in ('ask', 'none', 'client-prompt', 'console'):
            with self.subTest(mode):
                tools = {t['name']: t for t in mcp_server.tool_list(mode, schemas.TESTNET)}
                self.assertEqual(len(tools), 36)
                t = tools['valun_gh_claim_status']
                self.assertEqual(t['title'], 'Valun: where a GitHub bounty claim stands')
                self.assertIs(t['annotations']['readOnlyHint'], True)

    def test_mcp_tool_call(self):
        self.server.bills = [bill_view()]
        self.gh['comments'] = [comment('alice-gh', 'Valun-Claim: alice')]
        r = va.ValunAgent(self.profile()).call('valun_gh_claim_status', {'repo': REPO, 'issue': ISSUE})
        self.assertEqual((r['stage'], r['claim']['claim']), ('claimed_awaiting_offer', 'alice'))
        self.assertEqual(r['what_this_means'], va.GH_CLAIM_STATUS_READ_WORDS)
        self.assertEqual({b for b, _p, _t in self.gh_paths}, {'https://api.github.com'})
        r = va.ValunAgent(self.profile(joined=False)).call('valun_gh_claim_status',
                                                            {'repo': REPO, 'issue': ISSUE, 'github_author': 'alice-gh'})
        self.assertEqual(r['claim']['github_author'], 'alice-gh')

    def test_mcp_bad_arguments_read_nothing(self):
        agent = va.ValunAgent(self.profile())
        for args in ({'repo': REPO}, {'issue': 1}, {'repo': REPO, 'issue': 0}, {'repo': REPO, 'issue': 10_000_001},
                     {'repo': REPO, 'issue': True}, {'repo': REPO, 'issue': '42'}, {'repo': 5, 'issue': 1},
                     {'repo': 'nope', 'issue': 1}, {'repo': REPO, 'issue': 1, 'claimant': 7}, []):
            with self.subTest(args):
                r = agent.call_safe('valun_gh_claim_status', args)
                self.assertEqual(r['error'], 'bad_arguments')
        self.assertEqual(self.server.calls, [])
        self.assertEqual(self.gh_paths, [])

    def test_mcp_bill_list_issue(self):
        self.server.bills = [bill_view(), bill_view(issue=43, bill_id=BILL2)]
        agent = va.ValunAgent(self.profile())
        r = agent.call('valun_bill_list', {'repo': REPO, 'issue': ISSUE})
        self.assertEqual([b['bill_id'] for b in r['bills']], [BILL])
        self.assertIs(r['bills'][0]['verified_offline']['ok'], True)
        self.assertEqual(agent.call_safe('valun_bill_list', {'repo': REPO, 'issue': 0})['error'], 'bad_arguments')


VENDORED = ('agent', 'basis', 'client', 'ergo', 'fences', 'forum', 'home', 'keychain', 'measure', 'novation', 'offers',
            'permissions', 'presentment', 'private_envelope', 'records', 'sandbox', 'schemas', 'skill_pin')


class ValunCore(Wave38):
    def test_no_vendored_module_imports_gh(self):
        for name in VENDORED:
            with self.subTest(name), open(os.path.join(SRC, 'valun', f'{name}.py'), encoding='utf-8') as f:
                tree = ast.parse(f.read())
            for node in ast.walk(tree):
                if isinstance(node, ast.ImportFrom):
                    mods = [node.module or ''] + [f"{node.module or ''}.{a.name}" for a in node.names]
                    self.assertFalse(any(m.split('.')[-1] in ('gh', 'payout_watch', 'cli') for m in mods),
                                     f'{name}.py imports {mods}')
                elif isinstance(node, ast.Import):
                    for a in node.names:
                        self.assertNotIn(a.name.split('.')[-1], ('gh', 'payout_watch'), f'{name}.py imports {a.name}')

    def test_claim_status_runs_without_the_gh_module(self):
        self.server.bills = [bill_view()]
        self.server.deals = [deal_view('open')]
        self.gh['comments'] = [comment('alice-gh', 'Valun-Claim: alice')]
        with mock.patch.dict(sys.modules, {'valun.gh': None, 'valun.payout_watch': None}):
            r = self.client().claim_status(REPO, ISSUE)
            r2 = va.ValunAgent(self.profile()).call('valun_gh_claim_status', {'repo': REPO, 'issue': ISSUE})
        self.assertEqual(r['stage'], 'payout_offered')
        self.assertEqual(r2['stage'], 'payout_offered')


if __name__ == '__main__':
    unittest.main()
