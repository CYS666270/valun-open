"""Wave 34 cross-language vectors for the author-verified GitHub claim payout (WIRE-SPEC-W34 section 4.2):
spec/vectors/gh-payout.json, which the Python client (valun.gh) and the JavaScript client (js/src/gh.js) must answer
alike, case by case (python/tests/test_gh_payout.py; js/test/gh-payout.test.js):

  claims     find_verified_author_claim / findVerifiedAuthorClaim over an issue and its comment pages as GitHub's REST
             API shows them: third-party front-running, look-alike and case-changed logins, Bot accounts, the newest
             valid claim winning, malformed and ambiguous claims, fences and HTML comments, edits (a comment's only:
             the description's updated_at never counts), the author's numeric user id (user.id, a whole number from 1,
             else null), pagination (100 a page, 3 pages at most) and the arguments refused before anything is sent
  markdown   render_claim_payout_markdown / renderClaimPayoutMarkdown, byte for byte, over every status and hostile
             fields (each leads with whose claim counts and ends with the honesty footnote; an offered payout with a
             valid deal id gives the claimant the one-line `valun gh accept-payout <deal_id>` command, Wave 37)

A page is {"pad": N, "items": [...]}: N filler comments (a third party's claim lines) and then the items, so that full
pages stay small here. Run from the repository root: python spec/vectors/generate_gh_payout.py (--check: exit 1 when
the file is not what it writes). Standard library and this repository's python/src only.
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(ROOT, 'python', 'src'))
from valun import gh as vgh  # noqa: E402

OUT = os.path.join(HERE, 'gh-payout.json')
REPO = 'fitzss/valun-open'
ISSUE = 42
ISSUE_URL = f'https://github.com/{REPO}/issues/{ISSUE}'
T0, T1 = '2026-12-01T10:00:00Z', '2026-12-01T11:00:00Z'
USER_IDS = {'alice-dev': 51001, 'Alice-Dev': 51001, 'mallory': 66601, 'fitzss': 10001, 'renovate[bot]': 29139614}
NO_ID, NULL = object(), object()     # user(uid=...): leave the id out; an id of null


def filler(i):
    """A third party's comment that tries to claim the bounty for itself (never read: not the author's)."""
    return {'id': 900000 + i, 'user': {'login': 'mallory', 'type': 'User'}, 'body': 'Valun-Claim: mallory',
            'html_url': f'{ISSUE_URL}#issuecomment-{900000 + i}', 'created_at': T0, 'updated_at': T0}


def expand(page):
    return [filler(i) for i in range(page.get('pad', 0))] + list(page.get('items', []))


def user(login, kind, uid=None):
    """A GitHub user object: its numeric id is uid, else the login's in USER_IDS; NO_ID (or a login not in USER_IDS)
    leaves the id out, NULL makes it null."""
    u = {'login': login, 'type': kind}
    uid = USER_IDS.get(login, NO_ID) if uid is None else uid
    if uid is not NO_ID:
        u['id'] = None if uid is NULL else uid
    return u


def comment(cid, login, body, kind='User', created=T0, updated=None, url=None, uid=None):
    return {'id': cid, 'user': user(login, kind, uid), 'body': body,
            'html_url': url if url is not None else f'{ISSUE_URL}#issuecomment-{cid}', 'created_at': created,
            'updated_at': updated or created}


def issue(login='fitzss', body='Fix the flaky test.\n\nBounty: 5 Credits.', kind='User', updated=T0, uid=None):
    return {'number': ISSUE, 'user': user(login, kind, uid), 'body': body, 'html_url': ISSUE_URL,
            'created_at': T0, 'updated_at': updated}


class FakeGitHub:
    """GitHub as a case shows it: the issue, the comment pages (expanded), or comments_raw for every page."""

    def __init__(self, issue_doc, pages, raw=None):
        self.issue, self.pages, self.raw, self.calls = issue_doc, pages, raw, []

    def get_issue(self, repo, number):
        self.calls.append(['issue', repo, number])
        return self.issue

    def list_issue_comments(self, repo, number, page=1, per_page=100):
        self.calls.append(['comments', page, per_page])
        if self.raw is not None:
            return self.raw
        return expand(self.pages[page - 1]) if page <= len(self.pages) else []


def run_claim(case):
    gh = FakeGitHub(case['issue'], case['pages'], case.get('comments_raw'))
    try:
        out = vgh.find_verified_author_claim(gh, case.get('repo', REPO), case.get('number', ISSUE), case['author'])
    except vgh.GitHubError as e:
        return {'error': e.code, 'calls': gh.calls}
    return {'result': out, 'calls': gh.calls}


def claim_cases():
    m = lambda cid, body='Valun-Claim: mallory': comment(cid, 'mallory', body)   # noqa: E731
    a = lambda cid, body, **kw: comment(cid, 'alice-dev', body, **kw)            # noqa: E731
    cases = [
        ('front_run_before_and_after', 'alice-dev', issue(),
         [{'items': [m(1), a(2, 'Done in #43.\n\nValun-Claim: alice'), m(3), m(4, 'Valun-Claim: vp_666666666666')]}]),
        ('only_third_party_claims', 'alice-dev', issue(), [{'items': [m(1), m(2, 'Valun-Claim: alice')]}]),
        ('third_party_quotes_author', 'alice-dev', issue(),
         [{'items': [a(1, 'Thanks!'), m(2, '@alice-dev said:\nValun-Claim: mallory')]}]),
        ('login_case_insensitive', 'Alice-Dev', issue(), [{'items': [a(1, 'valun-claim:   ALICE  ')]}]),
        ('lookalike_logins_ignored', 'alice-dev', issue(),
         [{'items': [comment(1, 'alice-dev2', 'Valun-Claim: eve'), comment(2, 'alice-de', 'Valun-Claim: eve'),
                     comment(3, 'xalice-dev', 'Valun-Claim: eve'), comment(4, 'аlice-dev', 'Valun-Claim: eve'),
                     comment(5, 'alice-dev ', 'Valun-Claim: eve')]}]),
        ('bot_with_author_login_ignored', 'alice-dev', issue(),
         [{'items': [a(1, 'Valun-Claim: alice'), comment(2, 'alice-dev', 'Valun-Claim: eve', kind='Bot')]}]),
        ('bot_author_allowed', 'renovate[bot]', issue(),
         [{'items': [comment(1, 'renovate[bot]', 'Valun-Claim: renovate-agent', kind='Bot')]}]),
        ('newest_valid_wins', 'alice-dev', issue(),
         [{'items': [a(1, 'Valun-Claim: alice-old'), m(2), a(3, 'Valun-Claim: alice', created=T1)]}]),
        ('newest_malformed_falls_back', 'alice-dev', issue(),
         [{'items': [a(1, 'Valun-Claim: alice'), a(2, 'Valun-Claim: not a handle!')]}]),
        ('ambiguous_only', 'alice-dev', issue(), [{'items': [a(1, 'Valun-Claim: alice\nValun-Claim: bob')]}]),
        ('ambiguous_then_valid_older', 'alice-dev', issue(),
         [{'items': [a(1, 'Valun-Claim: carol'), a(2, 'Valun-Claim: alice\nValun-Claim: bob')]}]),
        ('malformed_only', 'alice-dev', issue(), [{'items': [a(1, 'Valun-Claim: @alice')]}]),
        ('fenced_and_html_comment_ignored', 'alice-dev', issue(),
         [{'items': [a(1, '```\nValun-Claim: alice\n```'), a(2, '<!-- Valun-Claim: alice -->')]}]),
        ('claim_in_pr_description', 'alice-dev', issue(login='alice-dev', body='Fixes #41\n\nValun-Claim: vp_123456789abc'),
         [{'items': [m(1)]}]),
        ('description_by_someone_else_ignored', 'alice-dev', issue(login='mallory', body='Valun-Claim: mallory'), [{'items': []}]),
        ('comment_beats_description', 'alice-dev', issue(login='alice-dev', body='Valun-Claim: alice-old'),
         [{'items': [a(1, 'Valun-Claim: alice')]}]),
        ('edited_comment_flagged', 'alice-dev', issue(), [{'items': [a(1, 'Valun-Claim: alice', updated=T1)]}]),
        ('edited_older_comment_newest_clean', 'alice-dev', issue(),
         [{'items': [a(1, 'Valun-Claim: alice-old', updated=T1), a(2, 'Valun-Claim: alice', created=T1)]}]),
        ('description_updated_not_edited', 'alice-dev',
         issue(login='alice-dev', body='Fixes #41\n\nValun-Claim: alice', updated=T1), [{'items': [m(1)]}]),
        ('user_id_missing', 'alice-dev', issue(), [{'items': [a(1, 'Valun-Claim: alice', uid=NO_ID)]}]),
        ('user_id_whole_float', 'alice-dev', issue(), [{'items': [a(1, 'Valun-Claim: alice', uid=51001.0)]}]),
        ('user_id_text', 'alice-dev', issue(), [{'items': [a(1, 'Valun-Claim: alice', uid='51001')]}]),
        ('user_id_bool', 'alice-dev', issue(), [{'items': [a(1, 'Valun-Claim: alice', uid=True)]}]),
        ('user_id_fraction', 'alice-dev', issue(), [{'items': [a(1, 'Valun-Claim: alice', uid=1.5)]}]),
        ('user_id_zero', 'alice-dev', issue(), [{'items': [a(1, 'Valun-Claim: alice', uid=0)]}]),
        ('user_id_negative', 'alice-dev', issue(), [{'items': [a(1, 'Valun-Claim: alice', uid=-51001)]}]),
        ('user_id_unsafe', 'alice-dev', issue(), [{'items': [a(1, 'Valun-Claim: alice', uid=2 ** 53)]}]),
        ('user_id_null', 'alice-dev', issue(), [{'items': [a(1, 'Valun-Claim: alice', uid=NULL)]}]),
        ('foreign_html_url_dropped', 'alice-dev', issue(),
         [{'items': [a(1, 'Valun-Claim: alice', url='https://evil.example/x#issuecomment-1')]}]),
        ('malformed_items_skipped', 'alice-dev', issue(),
         [{'items': [{'user': None, 'body': 'Valun-Claim: eve'}, {'user': {'login': 7}, 'body': 'Valun-Claim: eve'},
                     {'body': 'Valun-Claim: eve'}, 'not an object', a(5, 'Valun-Claim: alice'),
                     {'user': {'login': 'alice-dev'}, 'body': ['Valun-Claim: eve']}]}]),
        ('second_page_found', 'alice-dev', issue(), [{'pad': 100}, {'pad': 3, 'items': [a(1, 'Valun-Claim: alice')]}]),
        ('third_page_short_ok', 'alice-dev', issue(), [{'pad': 100}, {'pad': 100}, {'pad': 99, 'items': []}]),
        ('three_full_pages_truncated', 'alice-dev', issue(),
         [{'pad': 99, 'items': [a(1, 'Valun-Claim: alice')]}, {'pad': 100}, {'pad': 100}, {'items': [a(2, 'Valun-Claim: bob')]}]),
        ('three_full_pages_no_claim', 'alice-dev', issue(), [{'pad': 100}, {'pad': 100}, {'pad': 100}]),
    ]
    out = [{'name': n, 'author': au, 'issue': iss, 'pages': pages} for n, au, iss, pages in cases]
    out += [
        {'name': 'bad_author_mention', 'author': '@alice-dev', 'issue': issue(), 'pages': []},
        {'name': 'bad_author_space', 'author': 'alice dev', 'issue': issue(), 'pages': []},
        {'name': 'bad_author_not_text', 'author': None, 'issue': issue(), 'pages': []},
        {'name': 'bad_repo', 'author': 'alice-dev', 'repo': 'not a repo', 'issue': issue(), 'pages': []},
        {'name': 'bad_number', 'author': 'alice-dev', 'number': 0, 'issue': issue(), 'pages': []},
        {'name': 'issue_not_object', 'author': 'alice-dev', 'issue': ['x'], 'pages': []},
        {'name': 'comments_not_list', 'author': 'alice-dev', 'issue': issue(), 'pages': [{'items': []}], 'comments_raw': {'x': 1}},
    ]
    return out


def markdown_cases():
    base = {'repo': REPO, 'issue': ISSUE, 'github_author': 'alice-dev', 'claim': 'alice', 'claim_code': None,
            'source_url': f'{ISSUE_URL}#issuecomment-2', 'edited': False, 'claimant_id': 'vp_aaaaaaaaaaaa',
            'issuer': 'sponsor', 'amount': 5_000_000, 'network': 'valun-testnet-1', 'escrow_deal': 'vd_' + '1' * 16,
            'deal_id': 'vd_' + '2' * 16, 'deal_status': None, 'new_claim': None, 'reason': None}
    cases = [(s, dict(base, status=s)) for s in vgh.PAYOUT_STATUSES]
    cases += [
        ('unreadable_ambiguous', dict(base, status='claim_unreadable', claim=None, claim_code='ambiguous')),
        ('unreadable_malformed', dict(base, status='claim_unreadable', claim=None, claim_code='malformed')),
        ('unreadable_truncated', dict(base, status='claim_unreadable', claim_code='too_many_comments')),
        ('unreadable_edited', dict(base, status='claim_unreadable', claim_code='edited', edited=True)),
        ('unreadable_edited_hostile_author', dict(base, status='claim_unreadable', claim_code='edited',
                                                  github_author='$&{login}`')),
        ('unreadable_unknown_code', dict(base, status='claim_unreadable', claim_code=['ambiguous'])),
        ('unreadable_proto_key', dict(base, status='claim_unreadable', claim_code='constructor')),
        ('paid_own_note_pilot', dict(base, status='paid', issuer=None, network='valun-pilot-1', deal_status='note_issued')),
        ('paid_participant_claim', dict(base, status='paid', claim='vp_aaaaaaaaaaaa', deal_status='paid_by_transfer')),
        ('offered_description_source', dict(base, status='offered', source_url=ISSUE_URL, edited=True)),
        ('offered_no_url', dict(base, status='offered', source_url='javascript:alert(1)')),
        ('payment_pending_state', dict(base, status='payment_pending', deal_status='completion_awaiting_owner')),
        ('payment_pending_bad_state', dict(base, status='payment_pending', deal_status='Bad State`')),
        ('offer_ended_state', dict(base, status='offer_ended', deal_status='expired')),
        ('claim_changed_new', dict(base, status='claim_changed', new_claim='mallory-two')),
        ('claim_changed_bad_new', dict(base, status='claim_changed', new_claim='@mallory')),
        ('claim_changed_user', dict(base, status='claim_changed', new_claim='alice', user_changed=True)),
        ('claim_changed_user_not_bool', dict(base, status='claim_changed', new_claim='mallory', user_changed=1)),
        ('offered_accepted_edit', dict(base, status='offered', edited=True)),
        ('failed_hostile_reason', dict(base, status='failed', reason='escrow_unpaid: <img src=x> @fitzss ``` [x](y)\n## h')),
        ('failed_no_reason', dict(base, status='failed', reason='')),
        ('unknown_status', dict(base, status='hacked')),
        ('status_not_text', dict(base, status=['paid'])),
        ('hostile_author_and_claim', dict(base, status='offered', github_author='`@x`', claim='<b>x</b>', issuer='a b',
                                          claimant_id='vp_xyz', escrow_deal='vd_1', deal_id=None)),
        ('issue_float_and_bad_amount', dict(base, status='would_offer', issue=7.0, amount=True)),
        ('issue_out_of_range', dict(base, status='would_pay', issue=0, repo='a b', amount=-5)),
        ('amount_fraction', dict(base, status='offered', amount=2_750_000)),
        ('offered_bad_deal_id', dict(base, status='offered', deal_id='vd_2222`; rm -rf /')),
        ('offered_no_deal_id', dict(base, status='offered', deal_id=None)),
        ('empty_report', {}),
        ('not_object', ['offered']),
    ]
    out = [{'name': n, 'report': r} for n, r in cases]
    out.append({'name': 'custom_pin', 'report': dict(base, status='waiting_for_claim'), 'client_pin': 'valun==0.8.22'})
    out.append({'name': 'offered_custom_pin', 'report': dict(base, status='offered'), 'client_pin': 'valun[mcp]==0.8.22'})
    return out


def build():
    claims = []
    for c in claim_cases():
        c = json.loads(json.dumps(c, ensure_ascii=True))
        c['expect'] = run_claim(c)
        claims.append(c)
    markdown = []
    for c in markdown_cases():
        c = json.loads(json.dumps(c, ensure_ascii=True))
        args = [c['report']] + ([c['client_pin']] if 'client_pin' in c else [])
        c['markdown'] = vgh.render_claim_payout_markdown(*args)
        markdown.append(c)
    doc = {'protocol': 'valun-gh-payout-vectors/1', 'source': 'spec/vectors/generate_gh_payout.py',
           'claim_page_size': vgh.CLAIM_PAGE_SIZE, 'claim_pages_max': vgh.CLAIM_PAGES_MAX, 'claims': claims,
           'markdown': markdown}
    return json.dumps(doc, indent=1, ensure_ascii=True) + '\n'


def main(argv=None):
    check = '--check' in (sys.argv[1:] if argv is None else argv)
    text = build()
    if check:
        try:
            with open(OUT, encoding='utf-8') as f:
                same = f.read() == text
        except OSError:
            same = False
        print('gh-payout.json is up to date' if same else 'gh-payout.json is NOT what generate_gh_payout.py writes')
        return 0 if same else 1
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)
    print(f'wrote {OUT}: {text.count(chr(10))} lines')
    return 0


if __name__ == '__main__':
    sys.exit(main())
