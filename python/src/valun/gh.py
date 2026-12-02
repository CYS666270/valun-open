"""Wave 33 (valun 0.8.21; WIRE-SPEC section 4): git-native bounty bills and the cold pull-request gate, for `valun gh`.
Standard library only; js/src/gh.js is the same module (the markers and the Markdown byte for byte; spec/vectors/wave33.json
pins them).

  parse_claim_marker(text)   the one `Valun-Claim: <handle or participant id>` line of a pull request's description
  parse_bond_marker(text)    the one `Valun-Bond: vd_...` or `Valun-Presentment: vpr_...` line
      Both read at most MARKER_SCAN_MAX (65,536) characters, line by line in one pass (no regular expression runs over
      the text), and skip lines inside fenced code blocks and HTML comments: a template or a quoted example never counts.
      The key is matched without regard to ASCII case, the value must be a whole identifier, and two different values
      are refused (ambiguous) rather than guessed.
  render_bounty_bill_markdown, render_award_receipt_markdown, render_pr_gate_markdown
      Comments for an issue or pull request that lead with Credits, the Standing Redemption Counter and Portable Cover,
      end with the honesty footnote (presentment.HONESTY_FOOTNOTE), and show every text a participant wrote as an inline
      code span: no Markdown, HTML, link, image or @mention in it renders.
  GitHubClient               https://api.github.com only: no redirect is followed (so a token never goes anywhere else),
                             the token from the caller, else GITHUB_TOKEN, else GH_TOKEN.
  evaluate_pr_gate           the cold pull-request gate's verdict: exempt (the author is trusted), bonded (a bond line whose
                             bond the caller's check accepted), or what is missing.
  find_verified_author_claim (Wave 34) the Valun-Claim line that the GitHub user a bounty was promised to wrote on the
                             issue or pull request: only that login's own description or comments count, so no third
                             party's comment can front-run the contributor's claim.
  render_claim_payout_markdown  the comment of `valun gh payout-claim`: where the bounty's payout stands.
  inspect_claim_status       (Wave 38) where a contributor's bounty claim stands, bill to redemption: Client.claim_status,
                             which holds the check (with presentment.py's marker scanner and author-claim rules, moved
                             there from here so the Hermes plugin's valun_core, which never carries this module, answers
                             the same).
  audit_pull_request         (Wave 41) a pull request's diff through the deterministic patch audit (harness.run_patch_audit:
                             nothing runs) and its cold pull-request gate, as one valun-gh-pr-audit/1 report; offline when
                             the diff is given. parse_pr_ref reads OWNER/REPO#N or https://github.com/OWNER/REPO/pull/N
                             strictly; GitHubClient.get_pull_request_diff reads the diff as every request is sent."""
import http.client
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

from . import client as vc
from . import harness as vharness
from . import presentment as vpr

MARKER_SCAN_MAX = vpr.MARKER_SCAN_MAX
CLIENT_PIN = 'valun==0.8.28'
GITHUB_API = 'https://api.github.com'
GITHUB_HOST = 'api.github.com'
GITHUB_ANSWER_MAX = 4_000_000          # bytes of a GitHub answer read at most
COMMENT_MAX = 65_536                   # GitHub's limit on a comment's body, in characters
ALLOWED_ASSOCIATIONS = ('OWNER', 'MEMBER', 'COLLABORATOR')
GATE_PROTOCOL = 'valun-pr-gate/1'
GATE_VERDICTS = ('exempt', 'bonded', 'needs_bond', 'bad_marker', 'bond_unverified', 'bond_refused', 'bad_pr')
LIFECYCLE_STAGES = ('open', 'awarded', 'transferred_second_hand', 'redeemed_at_counter')
LIFECYCLE_ENDS = ('withdrawn', 'expired')
_PIN_RE = re.compile(r'valun(?:\[[a-z,]+\])?==[0-9]+\.[0-9]+\.[0-9]+')
_BILL_URL_RE = re.compile(r'https://[a-z0-9.-]{1,253}(?::[0-9]{1,5})?/bill/(vb_[0-9a-f]{16})')
_LOGIN_RE = vpr.LOGIN_RE
_ASSOCIATION_RE = re.compile(r'[A-Z_]{1,32}')
_STATE_RE = re.compile(r'[a-z_]{1,32}')
_TOKEN_RE = re.compile(r'[!-~]{1,512}')
_GH_NUMBER_MAX = 2_147_483_647
CLAIM_PAGE_SIZE = vpr.CLAIM_PAGE_SIZE  # comments read per page by find_verified_author_claim
CLAIM_PAGES_MAX = vpr.CLAIM_PAGES_MAX  # pages read at most: 300 comments
PAYOUT_PROTOCOL = 'valun-gh-payout/1'
PAYOUT_STATUSES = ('waiting_for_claim', 'claim_unreadable', 'would_offer', 'offered', 'waiting_for_delivery', 'would_pay',
                   'payment_pending', 'paid', 'claim_changed', 'offer_ended', 'failed')
CLAIM_DELIVERY_WORD = 'claimed'        # the one word a claimant delivers under a payout deal
_ITEM_URL_RE = vpr.ITEM_URL_RE
JSON_MEDIA_TYPE = 'application/vnd.github+json'
DIFF_MEDIA_TYPE = 'application/vnd.github.diff'
PR_AUDIT_PROTOCOL = 'valun-gh-pr-audit/1'
PR_AUDIT_VERDICTS = ('clean', 'flagged')
PR_NUMBER_MAX = 10_000_000             # the largest pull request number parse_pr_ref reads
PR_DIFF_MAX = vharness.PATCH_MAX_BYTES  # bytes of a pull request's diff read at most (262,144: what a patch audit reads)
_PR_REF_RE = re.compile(rf'(?P<repo>{vpr.REPO_RE.pattern})#(?P<n>[1-9][0-9]{{0,7}})')
_PR_URL_REF_RE = re.compile(rf'https://github\.com/(?P<repo>{vpr.REPO_RE.pattern})/pull/(?P<n>[1-9][0-9]{{0,7}})')


class GitHubError(Exception):
    """A GitHub request that did not give an answer to use: its code (bad_arguments, bad_token, no_token, redirected,
    unauthorized, forbidden, not_found, unprocessable, http_error, unreachable, too_large, bad_response) and HTTP status.
    Never holds the token."""

    def __init__(self, code, message, status=None):
        super().__init__(message)
        self.code, self.status = code, status


# ---------- markers (presentment.py since Wave 38: valun_core vendors it, never this module) ----------
_ascii_lower = vpr._ascii_lower
_scan, _parse = vpr._scan, vpr._parse
parse_claim_marker = vpr.parse_claim_marker
parse_bond_marker = vpr.parse_bond_marker


# ---------- Markdown ----------
def _unsafe_char(ch):
    return vpr.unsafe_char(ch)         # version-independent: never Cn (presentment's docstring)


def _cut(text, n):
    return text if len(text) <= n else text[:n - 1] + '\u2026'


def md_code(text, limit=300):
    """Text a participant wrote, as one inline code span: unsafe characters as U+FFFD, whitespace runs as one space, at
    most `limit` characters (cut with an ellipsis), fenced with more backticks than it holds in a row."""
    lim = vc.js_safe_int(limit)
    if lim is None or lim < 1:
        raise TypeError('limit is a whole number, at least 1')
    s = ' '.join(''.join('\ufffd' if _unsafe_char(ch) else ch for ch in (text if isinstance(text, str) else '')).split())
    s = _cut(s, lim) or '-'
    run = longest = 0
    for ch in s:
        run = run + 1 if ch == '`' else 0
        longest = max(longest, run)
    fence = '`' * (longest + 1)
    pad = ' ' if s[0] == '`' or s[-1] == '`' else ''
    return f'{fence}{pad}{s}{pad}{fence}'


def _pin(client_pin):
    if not (isinstance(client_pin, str) and _PIN_RE.fullmatch(client_pin)):
        raise ValueError('client_pin is a pinned requirement such as valun==0.8.21')
    return client_pin


def _nat(v):
    n = vc.js_safe_int(v)
    return n if n is not None and n >= 0 else None


def _plural(n, word):
    return f'{n} {word}' if n == 1 else f'{n} {word}s'


def _d(v):
    return v if isinstance(v, dict) else {}


def _who(handle, pid):
    if isinstance(handle, str) and vpr.HANDLE_RE.fullmatch(handle):
        return handle
    return pid if isinstance(pid, str) and vpr.PARTICIPANT_ID_RE.fullmatch(pid) else None


def _day(iso):
    return iso[:10] if vpr._iso_ms(iso) is not None else None


def _counter_line(body, view):
    """The Standing Redemption Counter line of a bill view: the server's summary of the counter the bill names."""
    c = _d(view.get('counter'))
    if body['counter_id'] is None:
        return 'none: this bill names no Standing Redemption Counter'
    parts = [md_code(body['counter_id'])]
    if c.get('active') is False:
        parts.append('withdrawn or expired')
    sla = _nat(c.get('response_sla_hours'))
    if sla is not None and sla > 0:
        parts.append(f'answers within {sla} h')
    honored, dishonored = _nat(c.get('honored_presentments')), _nat(c.get('dishonored_presentments'))
    if honored is not None:
        parts.append(f'{honored} honored')
    if dishonored is not None:
        parts.append(_plural(dishonored, 'dishonor'))
    return ' \u00b7 '.join(parts)


def _cover_line(view):
    """The Portable Cover line of a bill view: the server's summary of the guarantee that moves with the awarded note."""
    p = view.get('portable_cover')
    if not (isinstance(p, dict) and isinstance(p.get('guarantee_id'), str) and vpr.GUARANTEE_ID_RE.fullmatch(p['guarantee_id'])):
        return 'none yet'
    parts = [md_code(p['guarantee_id'])]
    backer = _d(p.get('backer'))
    who = _who(backer['handle'] if 'handle' in backer else p.get('backer_handle'),
               backer['id'] if 'id' in backer else p.get('backer_id'))
    if who:
        parts.append(f'backed by {md_code(who)}')
    cap = _nat(_d(p.get('cap')).get('amount') if isinstance(p.get('cap'), dict) else p.get('cap'))
    if cap:
        parts.append(f'up to {vpr.format_credits(cap)}')
    state = p.get('state')
    if isinstance(state, str) and _STATE_RE.fullmatch(state):
        parts.append(state.replace('_', ' '))
    return ' \u00b7 '.join(parts)


def _lifecycle_line(view):
    stage = view.get('lifecycle_stage')
    if stage in LIFECYCLE_ENDS:
        return stage
    if stage not in LIFECYCLE_STAGES:
        return None
    names = ('Open', 'Awarded', 'Second-hand transfer', 'Redeemed at the counter')
    return ' \u2192 '.join(f'**{name}**' if s == stage else name for s, name in zip(LIFECYCLE_STAGES, names))


def _bill_link(bill_url, bill_id):
    m = _BILL_URL_RE.fullmatch(bill_url) if isinstance(bill_url, str) else None
    return f'[View the signed bill]({bill_url})' if m and m.group(1) == bill_id else None


def _footer(lines):
    return '\n'.join(lines + ['', '---', f'<sub>{vpr.HONESTY_FOOTNOTE}</sub>', ''])


def _unverified(view, chk):
    return _footer(['## Bounty bill: not verified', '',
                    f"This bill did not verify here ({chk['problem'] or 'unreadable'}"
                    + (f": {md_code(chk['field'], 80)}" if chk.get('field') else '') + '). Do not rely on it.'])


def _issue_ref(body):
    # By value (Wave 33 parity sweep): a signed 7.0 is the issue 7, as JSON.parse reads it, never '#7.0'.
    return md_code(f"{body['repo']}#{vc.js_safe_int(body['issue_number'])}")


def _sla_line(body, view):
    """What the issuer promises about redeeming the note, in time: the Standing Redemption Counter's SLA as the server
    summarises it, or that none is promised."""
    if body['counter_id'] is None:
        return 'no Standing Redemption Counter is named, so no response time is promised; redemption is by agreement'
    c = _d(view.get('counter'))
    if c.get('active') is False:
        return "the issuer's Standing Redemption Counter is withdrawn or expired: no response time is promised now"
    sla = _nat(c.get('response_sla_hours'))
    if sla is not None and sla > 0:
        return f'the issuer answers a presentment at its Standing Redemption Counter within {sla} h'
    return "the issuer's Standing Redemption Counter states its response time"


def _face_value(body):
    """The bill's Credits, said as what they are: a face value, never money."""
    credits = vpr.format_credits(body['amount'])
    if body['network'] == vc.TESTNET:
        return f'{credits} (test ledger units on {vc.TESTNET}: no real-money value)'
    return credits


def _lead_lines(body, view):
    """The lines every bill comment leads with: what the note is redeemable for, at par, and in what time."""
    return [f"**Redeemable at par for:** {md_code(body['redeemable_summary'], 280)}",
            f'**Service level:** {_sla_line(body, view)}']


def _bill_lines(body, view):
    lines = []
    if body['verify_hint']:
        lines.append(f"**How to check it:** {md_code(body['verify_hint'], 300)}")
    lines += [f'**Face value:** {_face_value(body)}',
              f'**Standing Redemption Counter:** {_counter_line(body, view)}',
              f'**Portable Cover:** {_cover_line(view)}']
    stage = _lifecycle_line(view)
    if stage:
        lines.append(f'**Lifecycle:** {stage}')
    return lines


def render_bounty_bill_markdown(bill_view, bill_url, client_pin=CLIENT_PIN):
    """The comment that puts a bounty bill on its issue. It leads with the concrete thing the note is redeemable for, at
    par, and the issuer's response time (never with Credits as if they were money); then the task and deliverable, the
    face value, the Standing Redemption Counter and Portable Cover, how to claim it, the offline check and the honesty
    footnote. A bill that does not verify (verify_bill) gets a warning instead of its terms."""
    pin = _pin(client_pin)
    view = _d(bill_view)
    chk = vpr.verify_bill(view)
    if not chk['ok']:
        return _unverified(view, chk)
    body, _sig = vpr.bill_body_of(view)
    issuer = body['issuer']
    who = _who(view.get('issuer_handle'), issuer['id'])
    lines = [f'## Bounty bill for {_issue_ref(body)}', '']
    lines += _lead_lines(body, view)
    lines += [f"**Task:** {md_code(body['title'], 140)}",
              f"**Deliverable:** {md_code(body['deliverable'], 500)}"]
    lines += _bill_lines(body, view)
    lines += [f"**Expires:** {_day(body['expires_at'])} (UTC)", '',
              f'To claim it, open a pull request for {_issue_ref(body)} and put this line in its description:', '',
              '```', 'Valun-Claim: <your Valun handle or participant id>', '```', '',
              'Check this bill yourself, offline:', '', '```', f"uvx --from {pin} valun bill verify {body['bill_id']}", '```', '']
    link = _bill_link(bill_url, body['bill_id'])
    tail = [f"bill {md_code(body['bill_id'])}", f'posted by {md_code(who)}']
    lines.append(' · '.join(([link] if link else []) + tail))
    return _footer(lines)


def render_award_receipt_markdown(bill_view, bill_url, client_pin=CLIENT_PIN):
    """The comment that records a bounty's award on its issue: to whom, what the note it got is redeemable for at par and
    in what time, then for which deal, pull request and merge commit, its face value, the counter, cover and lifecycle
    lines and the offline check."""
    pin = _pin(client_pin)
    view = _d(bill_view)
    chk = vpr.verify_bill(view)
    if not chk['ok']:
        return _unverified(view, chk)
    body, _sig = vpr.bill_body_of(view)
    credits = vpr.format_credits(body['amount'])
    award = _d(view.get('award'))
    deal_id = award.get('deal_id') if isinstance(award.get('deal_id'), str) and vpr.DEAL_ID_RE.fullmatch(award['deal_id']) else None
    claimant = _who(award.get('claimant_handle'), award.get('claimant_id'))
    if deal_id is None or claimant is None:
        lines = [f'## Bounty bill for {_issue_ref(body)}: not awarded yet', '']
        lines += _lead_lines(body, view)
        lines += ['', f"Bill {md_code(body['bill_id'])} has no award this client can read yet.", '']
    else:
        day = _day(award.get('awarded_at'))
        lines = [f'## Bounty awarded to {md_code(claimant)}', '']
        lines += _lead_lines(body, view)
        lines += ['', f"Bill {md_code(body['bill_id'])} for {_issue_ref(body)} was awarded"
                  + (f' on {day} (UTC)' if day else '')
                  + f': {md_code(claimant)} holds a signed note (face value {credits}, deal {md_code(deal_id)}) that its '
                    'holder presents for the above, at par.', '']
        pr_url = award.get('pr_url')
        if vpr.pr_url_ok(pr_url):
            m = vpr.PR_URL_RE.fullmatch(pr_url)
            lines.append(f'**Pull request:** [{m.group(1)}/{m.group(2)}#{m.group(4)}]({pr_url})')
        sha = award.get('merge_sha')
        if isinstance(sha, str) and vpr.MERGE_SHA_RE.fullmatch(sha):
            lines.append(f'**Merge commit:** {md_code(sha)}')
    lines += _bill_lines(body, view)
    lines += ['', 'Check it yourself, offline:', '', '```', f"uvx --from {pin} valun bill verify {body['bill_id']}", '```', '']
    link = _bill_link(bill_url, body['bill_id'])
    if link:
        lines.append(link)
    return _footer(lines)


_GATE_HEADS = {'exempt': 'no bond needed', 'bonded': 'bond verified', 'needs_bond': 'bond requested',
               'bad_marker': 'bond line not readable', 'bond_unverified': 'bond not checked',
               'bond_refused': 'bond not accepted', 'bad_pr': 'not a pull request this gate can read'}


def render_pr_gate_markdown(verdict_report, client_pin=CLIENT_PIN):
    """The comment that gives the cold pull-request gate's verdict (evaluate_pr_gate) in plain words: why no bond is
    needed, which bond was verified, or exactly what to add to the description."""
    pin = _pin(client_pin)
    r = _d(verdict_report)
    verdict = r.get('verdict') if r.get('verdict') in GATE_VERDICTS else 'bad_pr'
    author = r.get('author') if isinstance(r.get('author'), str) and _LOGIN_RE.fullmatch(r['author']) else None
    assoc = r.get('association') if isinstance(r.get('association'), str) and _ASSOCIATION_RE.fullmatch(r['association']) else None
    least = _nat(r.get('min_bond'))
    bond_words = f'a refundable bond of at least {vpr.format_credits(least)}' if least else 'a refundable bond'
    lines = [f'## Valun PR gate: {_GATE_HEADS[verdict]}', '']
    bond, check, claim = _d(r.get('bond')), _d(r.get('bond_check')), _d(r.get('claim'))
    if verdict == 'exempt':
        lines.append(f"GitHub lists {md_code(author or 'the author')} as {md_code(assoc or 'trusted')} on this repository, so "
                     'no bond is asked.')
    elif verdict == 'bonded':
        amount = _nat(check.get('amount'))
        what = 'Deal' if bond.get('kind') == 'deal' else 'Presentment'
        lines.append(f"{what} {md_code(bond.get('id') or '-')} backs this pull request"
                     + (f' with {vpr.format_credits(amount)}' if amount else '')
                     + ", checked by the maintainers' own Valun client.")
    elif verdict == 'bad_pr':
        lines.append('This gate could not read the pull request it was given; nothing was checked.')
    else:
        if verdict == 'needs_bond':
            lines.append(f'This pull request is from an outside or first-time contributor. To keep review time for real '
                         f'work, this repository asks for {bond_words}: a promise of Credits that is never collected when '
                         'the pull request is made in good faith.')
        elif verdict == 'bad_marker':
            why = ('more than one different bond line' if bond.get('code') == 'ambiguous'
                   else 'a bond line whose value is not a deal id (vd_ and 16 hex digits) or a presentment id (vpr_ and '
                        '16 hex digits)')
            lines.append(f'The description has {why}.')
        elif verdict == 'bond_unverified':
            reason = check.get('reason')
            lines.append('The bond line was found, but the bond could not be checked yet'
                         + (f': {md_code(reason, 300)}' if isinstance(reason, str) and reason else '') + '.')
        else:
            reason = check.get('reason')
            lines.append('The bond was not accepted' + (f': {md_code(reason, 300)}' if isinstance(reason, str) and reason else '')
                         + '.')
        lines += ['', 'Add one of these lines to the description:', '', '```',
                  'Valun-Bond: vd_<16 hex digits>          (a deal you proposed to the maintainers\' agent for this pull request)',
                  'Valun-Presentment: vpr_<16 hex digits>  (their notes you presented at their Standing Redemption Counter)',
                  '```', '', 'New to Valun? Join in one command, no wallet needed:', '', '```',
                  f'uvx --from {pin} valun join --sandbox --handle YOUR-HANDLE --operator "YOUR NAME"', '```']
    if claim.get('ok') is True and isinstance(claim.get('claim'), str):     # `is True`: JSON [] or {} is truthy in JS
        lines += ['', f"Bounty claim: {md_code(claim['claim'], 40)}."]
    return _footer(lines)


# ---------- the GitHub REST API ----------
def resolve_token(token=None, env=None):
    """The GitHub token to send: `token`, else GITHUB_TOKEN, else GH_TOKEN (blank ones skipped), or None. GitHubError
    bad_token for one with a character no token holds (a space or a line break)."""
    e = os.environ if env is None else env
    for v in (token, e.get('GITHUB_TOKEN'), e.get('GH_TOKEN')):
        if isinstance(v, str) and v.strip():
            t = v.strip()
            if not _TOKEN_RE.fullmatch(t):
                raise GitHubError('bad_token', 'the GitHub token holds a character no token holds; nothing was sent')
            return t
    return None


class _NoRedirect(urllib.request.HTTPRedirectHandler):
    """Follows no redirect: urllib raises the 3xx answer as an HTTPError."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        return None


def github_opener():
    """The opener a GitHubClient sends through unless it is given one: urllib's default handlers (this machine's proxy
    settings; an HTTP error raised as HTTPError), with https connected as the Valun client connects (WIRE-SPEC-W39 3.1:
    client._ServerHTTPSHandler, dual-stack Happy Eyeballs, client.tls_context(), so the certificate is always verified)
    and no redirect followed (_NoRedirect: a 3xx is raised as it is, never sent on)."""
    return urllib.request.build_opener(vc._ServerHTTPSHandler(context=vc.tls_context()), _NoRedirect())


def _repo_path(repo, number, tail=''):
    if not vpr.repo_ok(repo):
        raise GitHubError('bad_arguments', 'repo is owner/repo (letters, digits, -, _ and .); nothing was sent')
    n = vc.js_safe_int(number)
    if n is None or not 1 <= n <= _GH_NUMBER_MAX:
        raise GitHubError('bad_arguments', 'an issue or pull request number is a whole number from 1; nothing was sent')
    return f'/repos/{repo}/{tail}{n}'


class GitHubClient:
    """The GitHub REST API at https://api.github.com and nowhere else. No redirect is followed: a moved or renamed
    repository is GitHubError('redirected'), so the token is never sent to another place. opener: a urllib opener
    (tests); by default github_opener(), which follows no redirect and races IPv6 and IPv4 (Happy Eyeballs)."""

    def __init__(self, token=None, env=None, opener=None, timeout=30):
        self._token = resolve_token(token, env)
        self._opener = opener if opener is not None else github_opener()
        self.timeout = timeout

    @property
    def has_token(self):
        return self._token is not None

    def _send(self, method, path, accept, body=None, limit=GITHUB_ANSWER_MAX):
        """The answer to one request to https://api.github.com{path}, as bytes (at most limit + 1 of them read). Every
        request of this client is sent here, so each is held to the same rules: a /repos/ path with no . or ..
        segment, https://api.github.com and nowhere else, the token as an unredirected header, self._opener
        (github_opener: Happy Eyeballs, tls_context(), no redirect followed), and an answer from api.github.com itself."""
        if not (isinstance(path, str) and path.startswith('/repos/') and not any(seg in ('.', '..') for seg in path.split('/'))):
            raise GitHubError('bad_arguments', 'a GitHub API path starts /repos/; nothing was sent')
        url = GITHUB_API + path
        parts = urllib.parse.urlsplit(url)
        if parts.scheme != 'https' or parts.hostname != GITHUB_HOST or parts.port is not None or parts.username:
            raise GitHubError('bad_arguments', 'requests go to https://api.github.com only; nothing was sent')
        from . import __version__
        headers = {'Accept': accept, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': f'valun-gh/{__version__}'}
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode('utf-8')
            headers['Content-Type'] = 'application/json'
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        if self._token:
            req.add_unredirected_header('Authorization', f'Bearer {self._token}')
        try:
            with self._opener.open(req, timeout=self.timeout) as r:
                raw = r.read(limit + 1)
                final = r.geturl()
        except urllib.error.HTTPError as e:
            status = e.code
            try:
                said = json.loads(e.read(65_536).decode('utf-8', 'replace')).get('message')
            except Exception:  # noqa: BLE001 - an error answer that is not JSON
                said = None
            finally:
                e.close()
            if 300 <= status < 400:
                raise GitHubError('redirected', f'GitHub answered {status}, a redirect (a moved or renamed repository?); it '
                                                'was not followed, and the token went nowhere else', status) from None
            code = {401: 'unauthorized', 403: 'forbidden', 404: 'not_found', 422: 'unprocessable'}.get(status, 'http_error')
            text = _cut(' '.join(said.split()), 200) if isinstance(said, str) else 'no message'
            raise GitHubError(code, f'GitHub answered {status}: {text}', status) from None
        except (urllib.error.URLError, OSError, http.client.HTTPException) as e:
            raise GitHubError('unreachable', f'GitHub could not be reached ({type(e).__name__})') from None
        if urllib.parse.urlsplit(final).hostname != GITHUB_HOST:
            raise GitHubError('redirected', 'the answer came from another host than api.github.com; it was not used')
        return raw

    def request(self, method, path, body=None):
        raw = self._send(method, path, JSON_MEDIA_TYPE, body)
        if len(raw) > GITHUB_ANSWER_MAX:
            raise GitHubError('too_large', f'GitHub answered with more than {GITHUB_ANSWER_MAX} bytes')
        try:
            return json.loads(raw.decode('utf-8'))
        except ValueError:
            raise GitHubError('bad_response', 'GitHub answered with something that is not JSON') from None

    def get_pull_request(self, repo, number):
        """GET /repos/{owner}/{repo}/pulls/{number}."""
        return self.request('GET', _repo_path(repo, number, 'pulls/'))

    def get_pull_request_diff(self, repo, number, max_bytes=PR_DIFF_MAX):
        """GET /repos/{owner}/{repo}/pulls/{number} as a unified diff (Accept: application/vnd.github.diff): its text, read
        as UTF-8 (a byte that is not UTF-8 is read as U+FFFD). Sent as every request of this client is (_send): to
        https://api.github.com only, no redirect followed, so the token goes nowhere else. GitHubError too_large for a
        diff of more than max_bytes bytes (a whole number from 1 to GITHUB_ANSWER_MAX; by default PR_DIFF_MAX, the most a
        patch audit reads) or one GitHub does not make (HTTP 406: too many files or lines), and bad_arguments, nothing
        sent, for a repo, number or max_bytes it cannot use."""
        path = _repo_path(repo, number, 'pulls/')
        cap = vc.js_safe_int(max_bytes)
        if cap is None or not 1 <= cap <= GITHUB_ANSWER_MAX:
            raise GitHubError('bad_arguments', f'max_bytes is a whole number from 1 to {GITHUB_ANSWER_MAX}; nothing was sent')
        try:
            raw = self._send('GET', path, DIFF_MEDIA_TYPE, limit=cap)
        except GitHubError as e:
            if e.status == 406:
                raise GitHubError('too_large', f'{e} (GitHub makes no diff of a pull request this large)', 406) from None
            raise
        if len(raw) > cap:
            raise GitHubError('too_large', f'the diff is more than {cap} bytes; the rest was not read')
        return raw.decode('utf-8', 'replace')

    def get_issue(self, repo, number):
        """GET /repos/{owner}/{repo}/issues/{number}."""
        return self.request('GET', _repo_path(repo, number, 'issues/'))

    def list_issue_comments(self, repo, number, page=1, per_page=CLAIM_PAGE_SIZE):
        """GET /repos/{owner}/{repo}/issues/{number}/comments?per_page=&page= (a pull request's comments too): one page,
        oldest first, as GitHub lists them."""
        p, pp = vc.js_safe_int(page), vc.js_safe_int(per_page)
        if p is None or not 1 <= p <= 100 or pp is None or not 1 <= pp <= 100:
            raise GitHubError('bad_arguments', 'page and per_page are whole numbers from 1 to 100; nothing was sent')
        return self.request('GET', _repo_path(repo, number, 'issues/') + f'/comments?per_page={pp}&page={p}')

    def post_issue_comment(self, repo, number, body):
        """POST /repos/{owner}/{repo}/issues/{number}/comments (a pull request's comments too): `body`, cut to
        COMMENT_MAX characters. GitHubError no_token without a token (nothing is sent)."""
        path = _repo_path(repo, number, 'issues/') + '/comments'
        if not isinstance(body, str) or not body.strip():
            raise GitHubError('bad_arguments', 'a comment is text; nothing was sent')
        if not self._token:
            raise GitHubError('no_token', 'posting a comment needs a GitHub token (GITHUB_TOKEN or GH_TOKEN); nothing was sent')
        return self.request('POST', path, {'body': _cut(body, COMMENT_MAX)})


def get_pull_request(repo, number, token=None):
    return GitHubClient(token).get_pull_request(repo, number)


def get_issue(repo, number, token=None):
    return GitHubClient(token).get_issue(repo, number)


def post_issue_comment(repo, number, body, token=None):
    return GitHubClient(token).post_issue_comment(repo, number, body)


# ---------- the cold pull-request gate ----------
def _text_of(v, n):
    if not isinstance(v, str):
        return None
    s = ' '.join(''.join('\ufffd' if _unsafe_char(ch) else ch for ch in v).split())
    return _cut(s, n) or None


def evaluate_pr_gate(pr_data, bond_check_fn=None, allowed_associations=ALLOWED_ASSOCIATIONS, min_bond=None):
    """The cold pull-request gate's verdict on a pull request as GitHub's API shows it (get_pull_request): a report
    {protocol, verdict, pass, repo, number, author, association, url, min_bond, claim, bond, bond_check}. verdict:
      exempt           the author's association is one of allowed_associations (pass)
      bonded           its description's bond line names a bond bond_check_fn(kind, id) accepted (pass)
      needs_bond       no bond line;  bad_marker  an unreadable or ambiguous one
      bond_unverified  a bond line, and no bond_check_fn (or the check failed to run)
      bond_refused     bond_check_fn said no;  bad_pr  not a pull request this gate can read
    bond_check_fn(kind, id) returns {ok, reason, amount}: kind 'deal' or 'presentment'. min_bond (base units) is only
    reported (for the comment); the check applies it."""
    pr = _d(pr_data)
    number = vc.js_safe_int(pr.get('number'))
    number = number if number is not None and 1 <= number <= _GH_NUMBER_MAX else None
    login = _d(pr.get('user')).get('login')
    login = login if isinstance(login, str) and _LOGIN_RE.fullmatch(login) else None
    assoc = pr.get('author_association')
    assoc = assoc if isinstance(assoc, str) and _ASSOCIATION_RE.fullmatch(assoc) else None
    full = _d(_d(pr.get('base')).get('repo')).get('full_name')
    url = pr.get('html_url')
    body = pr.get('body')
    report = {'protocol': GATE_PROTOCOL, 'verdict': None, 'pass': False, 'repo': full if vpr.repo_ok(full) else None,
              'number': number, 'author': login, 'association': assoc, 'url': url if vpr.pr_url_ok(url) else None,
              'min_bond': _nat(min_bond), 'claim': parse_claim_marker(body if isinstance(body, str) else None),
              'bond': parse_bond_marker(body if isinstance(body, str) else None), 'bond_check': None}
    bond = report['bond']
    if number is None:
        verdict = 'bad_pr'
    elif assoc is not None and assoc in tuple(allowed_associations or ()):
        verdict = 'exempt'
    elif bond['code'] == 'not_found':
        verdict = 'needs_bond'
    elif not bond['ok']:
        verdict = 'bad_marker'
    elif bond_check_fn is None:
        verdict = 'bond_unverified'
    else:
        try:
            got = _d(bond_check_fn(bond['kind'], bond['id']))
        except Exception:  # noqa: BLE001 - a check that fails to run accepts nothing
            report['bond_check'] = {'ok': False, 'reason': 'the bond could not be checked', 'amount': None}
            verdict = 'bond_unverified'
        else:
            ok = got.get('ok') is True
            report['bond_check'] = {'ok': ok, 'reason': _text_of(got.get('reason'), 300), 'amount': _nat(got.get('amount'))}
            verdict = 'bonded' if ok else 'bond_refused'
    report['verdict'] = verdict
    report['pass'] = verdict in ('exempt', 'bonded')
    return report


# ---------- the author-verified claim payout (Wave 34; WIRE-SPEC-W34 section 4.2) ----------
_login_ok = vpr.login_ok
_written_by, _github_user_id, _item_url, _edited = vpr._written_by, vpr._github_user_id, vpr._item_url, vpr._edited


def find_verified_author_claim(gh_client, repo, number, github_author):
    """The `Valun-Claim:` line that the GitHub user `github_author` wrote on issue or pull request `number` of `repo`:
    its description (GET /repos/{repo}/issues/{number}) and its comments (GET .../comments, per_page 100, at most
    CLAIM_PAGES_MAX pages), read through gh_client (GitHubClient, or anything with get_issue and list_issue_comments).

    Only what GitHub shows as written by `github_author` is read: the item's user.login equal to it without regard to
    ASCII case, and not an account of type 'Bot' unless `github_author` itself ends [bot]. A claim line in anyone else's
    comment never counts, so no third party can front-run the contributor's reply with a handle of their own. Of the
    author's items (the description first, then the comments oldest first), the newest that holds one valid claim wins
    (parse_claim_marker); one that holds two different claims, or only a malformed one, is passed over for an older
    valid one.

    Returns {ok, code, claim, kind, github_author, github_user_id, source, source_url, comment_url, edited, items_read,
    truncated}.
    code: None (found), not_found (the author wrote no claim line), malformed (only claim lines whose value is no handle
    or participant id), ambiguous (an item with two different claims, and no valid one), too_many_comments (the last
    page read was full, so a newer claim may be unread: claim then holds the newest one read, if any, and ok is False).
    source: 'body' or 'comment'; source_url: that item's github.com URL (comment_url too when it is a comment);
    github_user_id: the numeric id of the account that wrote it (user.id), or None; edited: the claim is a comment that
    GitHub shows changed after it was made (its REST API does not say by whom; repository collaborators can edit anyone's
    comment). Always False for the description, whose updated_at moves with any new comment or label. GitHubError for a request that
    failed, and bad_arguments (nothing sent) for a github_author that is not a GitHub login."""
    if not _login_ok(github_author):
        raise GitHubError('bad_arguments', 'github_author is a GitHub login (letters, digits and -, up to 39); nothing was sent')
    _repo_path(repo, number)
    issue = gh_client.get_issue(repo, number)
    if not isinstance(issue, dict):
        raise GitHubError('bad_response', 'GitHub answered the issue with something that is not an object')
    comments, truncated = read_issue_comments(gh_client, repo, number)
    return vpr.author_claim([('body', issue)] + [('comment', row) for row in comments], github_author, truncated)


def read_issue_comments(gh_client, repo, number):
    """(comments oldest first, truncated) of issue or pull request `number`: at most CLAIM_PAGES_MAX pages of
    CLAIM_PAGE_SIZE; truncated when the last page read was full, so a newer comment may be unread."""
    comments, truncated = [], False
    for page in range(1, CLAIM_PAGES_MAX + 1):
        rows = gh_client.list_issue_comments(repo, number, page=page, per_page=CLAIM_PAGE_SIZE)
        if not isinstance(rows, list):
            raise GitHubError('bad_response', "GitHub answered an issue's comments with something that is not a list")
        comments += [row for row in rows if isinstance(row, dict)]
        if len(rows) < CLAIM_PAGE_SIZE:
            break
        truncated = page == CLAIM_PAGES_MAX
    return comments, truncated


_GH_READ_PATH_RE = re.compile(r'/repos/([A-Za-z0-9_.-]{1,39}/[A-Za-z0-9_.-]{1,100})/issues/([1-9][0-9]{0,9})'
                              r'(?:/comments\?per_page=([1-9][0-9]{0,2})&page=([1-9][0-9]{0,2}))?')


def _gh_client_fetch(gh_client):
    """The GitHub reads of Client.claim_status (a path -> its JSON answer), made through gh_client (GitHubClient, or
    anything with get_issue and list_issue_comments); a GitHubError as the ValunError of the same code and status."""
    def fetch(path):
        m = _GH_READ_PATH_RE.fullmatch(path)
        if m is None:
            raise vc.ValunError('bad_arguments', 'claim-status reads an issue and its comments only; nothing was sent')
        repo, number = m.group(1), int(m.group(2))
        try:
            if m.group(3) is None:
                return gh_client.get_issue(repo, number)
            return gh_client.list_issue_comments(repo, number, page=int(m.group(4)), per_page=int(m.group(3)))
        except GitHubError as e:
            raise vc.ValunError(e.code, str(e), e.status) from None
    return fetch


def inspect_claim_status(client, gh_client, repo, issue, *, claimant=None, github_author=None, gh_token=None):
    """Where the bounty claim on GitHub issue or pull request repo#issue stands (`valun gh claim-status`): the
    valun-gh-claim-status/1 report of client.claim_status (vc.Client.claim_status, which holds the whole check so that
    valun_core, which never carries this module, answers the same). gh_client: None to read https://api.github.com
    (gh_token, else GITHUB_TOKEN, else GH_TOKEN, else unauthenticated), or a GitHubClient (or anything with get_issue
    and list_issue_comments) to read through. js/src/gh.js inspectClaimStatus is the same."""
    fetch = None if gh_client is None else _gh_client_fetch(gh_client)
    return client.claim_status(repo, issue, claimant=claimant, github_author=github_author, gh_token=gh_token,
                               _gh_fetch=fetch)


_PAYOUT_HEADS = {'waiting_for_claim': 'waiting for the claim', 'claim_unreadable': 'claim not readable',
                 'would_offer': 'ready to offer (dry run)', 'offered': 'offered',
                 'waiting_for_delivery': 'accepted, waiting for the one-word delivery', 'would_pay': 'ready to pay (dry run)',
                 'payment_pending': 'payment on its way', 'paid': 'paid', 'claim_changed': 'the claim changed',
                 'offer_ended': 'offer ended unpaid', 'failed': 'not done'}
_CLAIM_WHY = {'ambiguous': 'more than one different Valun-Claim line in one comment',
              'edited': 'the claim was edited after it was posted; ask {login} to post it again in a new comment',
              'malformed': 'a Valun-Claim line whose value is not a Valun handle or participant id',
              'too_many_comments': f'more comments than this client reads ({CLAIM_PAGE_SIZE * CLAIM_PAGES_MAX}), so a newer '
                                   'claim may be unread'}


def _deal_id(v):
    return v if isinstance(v, str) and vpr.DEAL_ID_RE.fullmatch(v) else None


def render_claim_payout_markdown(report, client_pin=CLIENT_PIN):
    """The comment that tells an issue or pull request where its bounty payout stands (`valun gh payout-claim`): whose
    claim counts (only the GitHub user it was promised to), the claim read and where, the note that pays it (face value,
    whose note, the deal that funds it and the payout deal) and the next step, in plain words; every text from GitHub or
    a participant as an inline code span. report: {status, repo, issue, github_author, claim, claim_code, source_url,
    edited, claimant_id, issuer, amount, network, escrow_deal, deal_id, deal_status, new_claim, user_changed, reason}
    (user_changed: the login now belongs to another GitHub account than the one whose claim was offered the deal). js/src/gh.js
    renders it byte for byte (spec/vectors/gh-payout.json)."""
    pin = _pin(client_pin)
    r = _d(report)
    status = r.get('status') if r.get('status') in PAYOUT_STATUSES else 'failed'
    repo = r.get('repo') if vpr.repo_ok(r.get('repo')) else None
    issue = vc.js_safe_int(r.get('issue'))
    issue = issue if issue is not None and 1 <= issue <= _GH_NUMBER_MAX else None
    where = md_code(f'{repo}#{issue}') if repo and issue else 'this issue'
    login = md_code(r['github_author']) if _login_ok(r.get('github_author')) else None
    user, login = (f'GitHub user {login}', login) if login else ('The promised contributor', 'the promised contributor')
    claim = _who(r.get('claim'), r.get('claim'))
    claimant = md_code(claim) if claim else 'the claimant'
    pid = r.get('claimant_id') if isinstance(r.get('claimant_id'), str) and vpr.PARTICIPANT_ID_RE.fullmatch(r['claimant_id']) else None
    issuer = _who(r.get('issuer'), r.get('issuer'))
    amount = _nat(r.get('amount'))
    escrow, deal = _deal_id(r.get('escrow_deal')), _deal_id(r.get('deal_id'))
    lines = [f'## Valun bounty payout for {where}: {_PAYOUT_HEADS[status]}', '',
             f'**Who may claim it:** {user} only. A `Valun-Claim:` line counts only in the description or a '
             f"comment that {login} wrote; one in anyone else's comment is never read."]
    claim_how = ['', 'To be paid, comment here with exactly one line:', '', '```',
                 'Valun-Claim: <your Valun handle or participant id>', '```', '', 'New to Valun? Join in one command, no '
                 'wallet needed:', '', '```', f'uvx --from {pin} valun join --sandbox --handle YOUR-HANDLE --operator "YOUR NAME"',
                 '```']
    if status == 'waiting_for_claim':
        return _footer(lines + ['', f'No claim from {login} yet.'] + claim_how)
    if status == 'claim_unreadable':
        code = r.get('claim_code') if isinstance(r.get('claim_code'), str) else None
        why = _CLAIM_WHY.get(code, 'no claim line this client can read').replace('{login}', login)
        return _footer(lines + ['', f'The claim from {login} cannot be used: {why}.'] + claim_how)
    url = _item_url(r.get('source_url'))
    said = (f'[their comment]({url})' if url and '#issuecomment-' in url else f'[the description]({url})' if url
            else 'their own words')
    lines.append(f'**Claim:** {claimant}' + (f' (participant {md_code(pid)})' if pid and pid != claim else '')
                 + f', in {said} by {login}' + (', edited after it was posted' if r.get('edited') is True else ''))
    if amount:
        face = vpr.format_credits(amount) + (f' (test ledger units on {vc.TESTNET}: no real-money value)'
                                             if r.get('network') == vc.TESTNET else '')
        note = f'a note of {md_code(issuer)}, passed on at par' if issuer else "the payer's own note"
        lines.append(f'**Payout:** face value {face}, as {note}')
    if escrow:
        lines.append(f'**Funded by:** deal {md_code(escrow)}')
    if deal:
        lines.append(f'**Payout deal:** {md_code(deal)}')
    word = md_code(CLAIM_DELIVERY_WORD)
    state = r.get('deal_status')
    state = md_code(state) if isinstance(state, str) and _STATE_RE.fullmatch(state) else None
    lines.append('')
    if status == 'would_offer':
        lines.append(f'Dry run: nothing was signed or sent. Run without --dry-run to offer {claimant} the payout deal.')
    elif status == 'offered':
        lines.append(f'Next, {claimant} accepts the payout deal and delivers the one word {word}; the note then passes '
                     'to them.')
        if deal:
            lines += ['', 'Accept and deliver in one command (it signs nothing unless the deal pays you a new note):', '',
                      '```', f'uvx --from {pin} valun gh accept-payout {deal} --wait', '```']
    elif status == 'waiting_for_delivery':
        lines.append(f'{claimant} accepted the payout deal; the note passes to them once they deliver the one word {word}.')
    elif status == 'would_pay':
        lines.append(f'Dry run: {claimant} delivered, and nothing was signed. Run without --dry-run to pass the note on.')
    elif status == 'payment_pending':
        lines.append('The payment is signed and on its way' + (f' (deal status {state})' if state else '') + '.')
    elif status == 'paid':
        lines.append(f'{claimant} now holds the note: its holder presents it to its issuer for what it is worth, at par.')
    elif status == 'claim_changed' and r.get('user_changed') is True:
        lines.append(f'{login} is now another GitHub account (its numeric user id changed) than the one whose claim the '
                     'payout deal was offered on: nothing was paid. Withdraw that deal to offer the payout again.')
    elif status == 'claim_changed':
        new = _who(r.get('new_claim'), r.get('new_claim'))
        lines.append(f"{login}'s newest claim names {md_code(new) if new else 'someone else'}, not {claimant}, to whom the "
                     'payout deal was offered: nothing was paid. Withdraw that deal to offer the payout again.')
    elif status == 'offer_ended':
        lines.append('The payout deal ended without a payment' + (f' (deal status {state})' if state else '')
                     + ': nothing was paid.')
    else:
        reason = r.get('reason')
        lines.append('The payout could not go on' + (f': {md_code(reason, 300)}' if isinstance(reason, str) and reason
                                                     else '') + '.')
    return _footer(lines)


# ---------- valun gh init (Wave 38; WIRE-SPEC-W38 sections 2.2 and 4.1) ----------
INIT_PROTOCOL = 'valun-gh-init/1'
INIT_WORKFLOW_PATH = '.github/workflows/valun-pr-gate.yml'
INIT_README_PATH = '.valun/README.md'
INIT_MIN_BOND_MAX = 1_000_000
_INIT_REPO_RE = re.compile(r'[A-Za-z0-9_.-]{1,39}/[A-Za-z0-9_.-]{1,100}')
_INIT_PAYEE_RE = re.compile(r'(?:vp_[0-9a-f]{12}|[a-z][a-z0-9_-]{2,23})')
_INIT_HANDLE_RE = re.compile(r'[a-z][a-z0-9_-]{2,23}')
_INIT_PIN_RE = re.compile(r'valun==([0-9]+\.[0-9]+\.[0-9]+)')     # ASCII digits only (\d takes any Unicode digit)


def _init_refuse(message):
    raise vc.ValunError('bad_arguments', message + '; nothing was written')


def build_repo_init_files(repo, payee, *, min_bond_credits=None, counter_handle=None, client_pin=CLIENT_PIN):
    """The files `valun gh init` adds to a repository (valun-gh-init/1): the fork-safe pull-request gate workflow
    (pull_request_target, no checkout, no Valun secret) and .valun/README.md, byte for byte as js/src/gh.js
    buildRepoInitFiles makes them (WIRE-SPEC-W38 section 4.1). Pure: reads nothing, writes nothing. ValunError
    bad_arguments for a repo, payee, min_bond_credits, counter_handle or client_pin that is not exactly what it should
    be (nothing is trimmed: no text from outside reaches the YAML unchecked)."""
    if not (isinstance(repo, str) and _INIT_REPO_RE.fullmatch(repo)) or any(s in ('.', '..') for s in repo.split('/')):
        _init_refuse('repo is OWNER/REPO (letters, digits, -, _ and .; neither part . or ..)')
    if not (isinstance(payee, str) and _INIT_PAYEE_RE.fullmatch(payee)):
        _init_refuse('payee is a Valun handle (3-24 lowercase letters, digits, _ or -, starting with a letter) or a '
                     'participant id (vp_ and 12 hex digits)')
    if min_bond_credits is not None and (isinstance(min_bond_credits, bool) or not isinstance(min_bond_credits, int)
                                         or not 1 <= min_bond_credits <= INIT_MIN_BOND_MAX):
        _init_refuse(f'min_bond_credits is a whole number of Credits from 1 to {INIT_MIN_BOND_MAX}')
    if counter_handle is not None and not (isinstance(counter_handle, str) and _INIT_HANDLE_RE.fullmatch(counter_handle)):
        _init_refuse('counter_handle is a Valun handle (3-24 lowercase letters, digits, _ or -, starting with a letter)')
    m = _INIT_PIN_RE.fullmatch(client_pin) if isinstance(client_pin, str) else None
    if m is None:
        _init_refuse('client_pin is valun==X.Y.Z')
    action_ref = f'fitzss/valun-open@v{m.group(1)}'
    wf = ['name: Valun PR Gate',
          '',
          '# Fork-PR safe: pull_request_target runs in the base repository context with ZERO code checkout',
          '# and ZERO Valun secrets. Untrusted PR text is read via the GitHub API inside Python, never shell-interpolated.',
          'on:',
          '  pull_request_target:',
          '    types: [opened, edited, synchronize, reopened]',
          '',
          'permissions:',
          '  contents: read',
          '  pull-requests: write',
          '',
          'jobs:',
          '  valun-gate:',
          '    runs-on: ubuntu-latest',
          '    steps:',
          '      - name: Verify Valun PR bond or Standing Counter presentment',
          f'        uses: {action_ref}',
          '        with:',
          '          mode: gate-pr',
          f"          payee: '{payee}'"]
    if min_bond_credits is not None:
        wf.append(f"          min-bond: '{min_bond_credits}'")
    wf += ["          post-comment: 'true'",
           "          fail-on-unbonded: 'false'"]
    md = [f'# Valun Git Bills & Standing Counter (`{repo}`)', '']
    if counter_handle is not None:
        md += [f'[![Redemption Counter (testnet)](https://valun.tech/badge/counter/{counter_handle}.svg)]'
               f'(https://valun.tech/counter/{counter_handle})', '']
    md += ['This repository uses [Valun](https://valun.tech) for git-native bounty bills and optional pull-request bonds '
           'on `valun-testnet-1` (test ledger units with no real-money value; no wallet, seed phrase, or gas needed).',
           '',
           '## Claiming a Bounty',
           '',
           '1. Join once in your terminal (30 seconds):',
           '',
           '```sh',
           f'uvx --from {client_pin} valun join --sandbox --handle YOUR-HANDLE --operator "YOUR NAME"',
           '```',
           '',
           '2. Comment on the bounty issue or your pull request with one line:',
           '',
           '```text',
           'Valun-Claim: YOUR-HANDLE',
           '```',
           '',
           '3. Check your claim status or accept an offered payout deal in one command:',
           '',
           '```sh',
           f'uvx --from {client_pin} valun gh claim-status --repo {repo} --issue ISSUE_NUMBER',
           f'uvx --from {client_pin} valun gh accept-payout DEAL_ID --wait',
           '```',
           '',
           '## Optional Pull-Request Bond',
           '',
           'Outside contributors can attach a refundable Valun bond or Standing Counter presentment to a pull request '
           'description:',
           '',
           '```text',
           'Valun-Bond: vd_<16 hex digits>',
           'Valun-Presentment: vpr_<16 hex digits>',
           '```']
    return {'protocol': INIT_PROTOCOL, 'repo': repo, 'payee': payee, 'action_ref': action_ref, 'client_pin': client_pin,
            'files': {INIT_WORKFLOW_PATH: '\n'.join(wf) + '\n', INIT_README_PATH: '\n'.join(md) + '\n'}}


def _inside(root_real, path):
    try:
        return os.path.commonpath([root_real, path]) == root_real
    except ValueError:                  # another drive (Windows)
        return False


def _init_target(root_real, rel):
    """The absolute path a relative file of build_repo_init_files goes to under root_real; ValunError unsafe_path for a
    name that is not a plain relative path, one that is (or passes through) a symbolic link, or one that resolves
    outside root_real."""
    if (not isinstance(rel, str) or not rel or '\\' in rel or '\x00' in rel or rel.startswith('/') or ':' in rel
            or any(seg in ('', '.', '..') for seg in rel.split('/'))):
        raise vc.ValunError('unsafe_path', f'{rel!r} is not a plain relative path; nothing was written')
    target = os.path.join(root_real, *rel.split('/'))
    walk = root_real
    for seg in rel.split('/'):
        walk = os.path.join(walk, seg)
        if os.path.islink(walk):
            raise vc.ValunError('unsafe_path', f'{rel} passes through a symbolic link ({walk}); nothing was written')
    if not _inside(root_real, os.path.realpath(target)):
        raise vc.ValunError('unsafe_path', f'{rel} resolves outside {root_real}; nothing was written')
    return target


def write_repo_init_files(dest_dir, files_dict, *, force=False):
    """Write the files of build_repo_init_files (its `files`: {relative path: text}) under dest_dir, as UTF-8 with LF
    line ends, and return the absolute paths written. Every path is checked before any is written: ValunError
    unsafe_path for one that is not a plain relative path, passes through a symbolic link, or resolves outside
    realpath(dest_dir); file_exists for one already there, unless force (a link is refused even then)."""
    if not isinstance(dest_dir, (str, os.PathLike)) or not os.path.isdir(dest_dir):
        raise vc.ValunError('bad_arguments', f'{dest_dir!r} is not a folder; nothing was written')
    if not isinstance(files_dict, dict) or not files_dict:
        raise vc.ValunError('bad_arguments', 'no files to write; nothing was written')
    root_real = os.path.realpath(dest_dir)
    plan = []
    for rel in sorted(files_dict):
        text = files_dict[rel]
        if not isinstance(text, str):
            raise vc.ValunError('bad_arguments', f'{rel!r}: the file text is not text; nothing was written')
        target = _init_target(root_real, rel)
        if os.path.lexists(target):
            if not force:
                raise vc.ValunError('file_exists', f'{rel} is there already (--force replaces it); nothing was written')
            if not os.path.isfile(target):
                raise vc.ValunError('unsafe_path', f'{rel} is there and is not a file; nothing was written')
        plan.append((target, text))
    written = []
    for target, text in plan:
        os.makedirs(os.path.dirname(target), exist_ok=True)
        if not _inside(root_real, os.path.realpath(os.path.dirname(target))):
            raise vc.ValunError('unsafe_path', f'{target} resolves outside {root_real}; it was not written')
        with open(target, 'wb') as f:
            f.write(text.encode('utf-8'))
        written.append(target)
    return written


# ---------- valun gh audit-pr (Wave 41): a pull request's patch audit and gate, as one report ----------
def parse_pr_ref(pr_ref):
    """(repo, number) of a pull request named OWNER/REPO#N or https://github.com/OWNER/REPO/pull/N, exactly: no other
    scheme, host, port, user, path, query or fragment, and no space; OWNER/REPO as presentment.REPO_RE (neither part . or
    ..), N from 1 to PR_NUMBER_MAX in ASCII digits without a leading zero. GitHubError bad_arguments otherwise, nothing
    sent. Only the two parts are kept: a request goes to https://api.github.com, never to a URL given here."""
    m = None
    if isinstance(pr_ref, str):
        m = _PR_REF_RE.fullmatch(pr_ref) or _PR_URL_REF_RE.fullmatch(pr_ref)
    if m is not None and vpr.repo_ok(m.group('repo')) and int(m.group('n')) <= PR_NUMBER_MAX:
        return m.group('repo'), int(m.group('n'))
    raise GitHubError('bad_arguments', 'a pull request is OWNER/REPO#N or https://github.com/OWNER/REPO/pull/N (N from 1 to '
                                       f'{PR_NUMBER_MAX:,}); nothing was sent')


def _other_pr(pr, repo, number):
    """Why `pr` (a pull request as GitHub's API shows it) is not repo#number, by the number and base repository it
    states (the repository in any ASCII case); None when it states nothing else."""
    if not isinstance(pr, dict):
        return None
    n = vc.js_safe_int(pr.get('number'))
    if n is not None and n != number:
        return f'the pull request is #{n}, not {repo}#{number}'
    full = _d(_d(pr.get('base')).get('repo')).get('full_name')
    if vpr.repo_ok(full) and _ascii_lower(full) != _ascii_lower(repo):
        return f'the pull request is of {full}, not {repo}'
    return None


def audit_pull_request(pr_ref=None, *, diff_text=None, pr_data=None, gh_client=None, min_bond=0, bond_check_fn=None):
    """A pull request audited (`valun gh audit-pr`): its diff through the deterministic patch audit (harness.run_patch_audit
    of a patch-audit job holding the diff alone: nothing runs) and, given the pull request as GitHub's API shows it, its
    cold pull-request gate (evaluate_pr_gate). The valun-gh-pr-audit/1 report:
      {protocol, verdict, repo, number, patch_audit, pr_gate}
    verdict 'clean' when patch_audit's verdict is 'clean' and pr_gate is None or passes, else 'flagged'. patch_audit is the
    valun-harness-result/1 (harness.verify_harness_result derives it again from the diff), pr_gate evaluate_pr_gate's
    report or None; repo and number as the pull request names them (pr_gate), else as pr_ref does, else None. The same
    inputs always give the same report.

    pr_ref: OWNER/REPO#N or https://github.com/OWNER/REPO/pull/N (parse_pr_ref), or None.
    diff_text given: offline, nothing is sent and gh_client is not used; the gate runs on pr_data when it is given.
    diff_text None: pr_ref is needed; the pull request (unless pr_data is given) and its diff
      (get_pull_request_diff: at most PR_DIFF_MAX bytes) are read through gh_client: a GitHubClient (anything with
      get_pull_request and get_pull_request_diff), or None for GitHubClient() (GITHUB_TOKEN, else GH_TOKEN).
    min_bond: the least bond in base units (a whole number from 0), which the gate reports; bond_check_fn(kind, id): the
      gate's bond check, which applies it (without one, a bond line is bond_unverified, which does not pass).
    GitHubError: bad_arguments, before anything is sent, for an argument it cannot use or pr_data of another pull request
    than pr_ref; bad_response when GitHub answers with another one; or a GitHub read that failed.
    harness.HarnessValidationError for a diff the patch audit does not read (bad_patch: empty or not text; too_large)."""
    repo, number = parse_pr_ref(pr_ref) if pr_ref is not None else (None, None)
    least = _nat(min_bond)
    if least is None:
        raise GitHubError('bad_arguments', 'min_bond is a whole number of base units, from 0; nothing was sent')
    if bond_check_fn is not None and not callable(bond_check_fn):
        raise GitHubError('bad_arguments', 'bond_check_fn is a function (kind, id) -> {ok, reason, amount}; nothing was sent')
    why = _other_pr(pr_data, repo, number) if repo is not None else None
    if why:
        raise GitHubError('bad_arguments', why + '; nothing was sent')
    if diff_text is None:
        if repo is None:
            raise GitHubError('bad_arguments', 'name the pull request (OWNER/REPO#N or its URL), or give its diff; nothing '
                                               'was sent')
        gh = gh_client if gh_client is not None else GitHubClient()
        if pr_data is None:
            pr_data = gh.get_pull_request(repo, number)
            why = (_other_pr(pr_data, repo, number) if isinstance(pr_data, dict)
                   else 'GitHub answered the pull request with something that is not an object')
            if why:
                raise GitHubError('bad_response', why + '; its diff was not read')
        diff_text = gh.get_pull_request_diff(repo, number)
    result = vharness.run_patch_audit({'protocol': vharness.HARNESS_JOB_PROTOCOL, 'job_type': vharness.JOB_PATCH_AUDIT,
                                       'patch': diff_text})
    gate = None if pr_data is None else evaluate_pr_gate(pr_data, bond_check_fn, min_bond=least)
    if gate is not None:                # as GitHub names it, when it does (_other_pr: the same, in any ASCII case)
        repo, number = gate['repo'] or repo, gate['number'] or number
    clean = result['verdict'] == 'clean' and (gate is None or gate['pass'] is True)
    return {'protocol': PR_AUDIT_PROTOCOL, 'verdict': PR_AUDIT_VERDICTS[0] if clean else PR_AUDIT_VERDICTS[1],
            'repo': repo, 'number': number, 'patch_audit': result, 'pr_gate': gate}
