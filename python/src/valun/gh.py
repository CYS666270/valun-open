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
                             bond the caller's check accepted), or what is missing."""
import http.client
import json
import os
import re
import urllib.error
import urllib.parse
import urllib.request

from . import client as vc
from . import presentment as vpr

MARKER_SCAN_MAX = 65_536
CLIENT_PIN = 'valun==0.8.21'
GITHUB_API = 'https://api.github.com'
GITHUB_HOST = 'api.github.com'
GITHUB_ANSWER_MAX = 4_000_000          # bytes of a GitHub answer read at most
COMMENT_MAX = 65_536                   # GitHub's limit on a comment's body, in characters
ALLOWED_ASSOCIATIONS = ('OWNER', 'MEMBER', 'COLLABORATOR')
GATE_PROTOCOL = 'valun-pr-gate/1'
GATE_VERDICTS = ('exempt', 'bonded', 'needs_bond', 'bad_marker', 'bond_unverified', 'bond_refused', 'bad_pr')
LIFECYCLE_STAGES = ('open', 'awarded', 'transferred_second_hand', 'redeemed_at_counter')
LIFECYCLE_ENDS = ('withdrawn', 'expired')
_CLAIM_KEYS = (('valun-claim:', 'claim'),)
_BOND_KEYS = (('valun-bond:', 'deal'), ('valun-presentment:', 'presentment'))
_PIN_RE = re.compile(r'valun(?:\[[a-z,]+\])?==[0-9]+\.[0-9]+\.[0-9]+')
_BILL_URL_RE = re.compile(r'https://[a-z0-9.-]{1,253}(?::[0-9]{1,5})?/bill/(vb_[0-9a-f]{16})')
_LOGIN_RE = re.compile(r'[A-Za-z0-9][A-Za-z0-9-]{0,38}(?:\[bot\])?')
_ASSOCIATION_RE = re.compile(r'[A-Z_]{1,32}')
_STATE_RE = re.compile(r'[a-z_]{1,32}')
_TOKEN_RE = re.compile(r'[!-~]{1,512}')
_GH_NUMBER_MAX = 2_147_483_647


class GitHubError(Exception):
    """A GitHub request that did not give an answer to use: its code (bad_arguments, bad_token, no_token, redirected,
    unauthorized, forbidden, not_found, unprocessable, http_error, unreachable, too_large, bad_response) and HTTP status.
    Never holds the token."""

    def __init__(self, code, message, status=None):
        super().__init__(message)
        self.code, self.status = code, status


# ---------- markers ----------
def _ascii_lower(s):
    return ''.join(chr(ord(c) + 32) if 'A' <= c <= 'Z' else c for c in s)


def _fence_open(line):
    """(char, length) of the code fence `line` opens (up to 3 spaces, then 3 or more ` or ~), or None."""
    i = 0
    while i < len(line) and i < 3 and line[i] == ' ':
        i += 1
    if i >= len(line) or line[i] not in '`~':
        return None
    ch, j = line[i], i
    while j < len(line) and line[j] == ch:
        j += 1
    if j - i < 3 or (ch == '`' and '`' in line[j:]):
        return None
    return ch, j - i


def _fence_closes(line, fence):
    i = 0
    while i < len(line) and i < 3 and line[i] == ' ':
        i += 1
    ch, need = fence
    j = i
    while j < len(line) and line[j] == ch:
        j += 1
    return j - i >= need and line[j:].strip(' \t') == ''


def _uncommented(line, in_comment):
    """The part of `line` outside HTML comments, and whether a comment is still open at its end."""
    out, i = [], 0
    while True:
        if in_comment:
            k = line.find('-->', i)
            if k < 0:
                return ''.join(out), True
            i, in_comment = k + 3, False
        else:
            k = line.find('<!--', i)
            if k < 0:
                out.append(line[i:])
                return ''.join(out), False
            out.append(line[i:k])
            i, in_comment = k + 4, True


def _scan(text, keys):
    """[(line number, kind, value)] of every marker line in the first MARKER_SCAN_MAX characters of `text`, outside fenced
    code and HTML comments, and whether the text was longer."""
    head, truncated = text[:MARKER_SCAN_MAX], len(text) > MARKER_SCAN_MAX
    found, fence, in_comment = [], None, False
    for n, raw in enumerate(head.split('\n'), 1):
        line = raw[:-1] if raw.endswith('\r') else raw
        if fence is not None:
            if _fence_closes(line, fence):
                fence = None
            continue
        if not in_comment:
            opened = _fence_open(line)
            if opened is not None:
                fence = opened
                continue
        visible, in_comment = _uncommented(line, in_comment)
        s = visible.strip(' \t')
        for key, kind in keys:
            if len(s) >= len(key) and _ascii_lower(s[:len(key)]) == key:
                found.append((n, kind, _ascii_lower(s[len(key):].strip(' \t'))))
                break
    return found, truncated


def _parse(text, keys, valid):
    """The one marker of `keys` in `text`: (code, (kind, value) or None, line, truncated)."""
    if text is None:
        text = ''
    if not isinstance(text, str):
        return 'not_text', None, None, False
    found, truncated = _scan(text, keys)
    good, bad_line = {}, None
    for n, kind, value in found:
        if valid(kind, value):
            good.setdefault((kind, value), n)
        elif bad_line is None:
            bad_line = n
    if len(good) > 1:
        return 'ambiguous', None, None, truncated
    if good:
        (pair, n), = good.items()
        return None, pair, n, truncated
    return ('malformed', None, bad_line, truncated) if bad_line is not None else ('not_found', None, None, truncated)


def parse_claim_marker(text):
    """The bounty claim of a pull request's description: {ok, code, claim, kind, line, truncated}. claim: a Valun handle
    or participant id (lower-cased), kind 'handle' or 'participant_id'. code: None, not_found, malformed (a Valun-Claim
    line whose value is no handle or id), ambiguous (two different claims), not_text. None reads as empty text."""
    def valid(_kind, v):
        return vpr.PARTICIPANT_ID_RE.fullmatch(v) is not None or vpr.HANDLE_RE.fullmatch(v) is not None
    code, pair, line, truncated = _parse(text, _CLAIM_KEYS, valid)
    claim = pair[1] if pair else None
    kind = None if claim is None else 'participant_id' if vpr.PARTICIPANT_ID_RE.fullmatch(claim) else 'handle'
    return {'ok': code is None, 'code': code, 'claim': claim, 'kind': kind, 'line': line, 'truncated': truncated}


def parse_bond_marker(text):
    """The bond line of a pull request's description: {ok, code, kind, id, line, truncated}. kind 'deal' (Valun-Bond:
    vd_ and 16 hex) or 'presentment' (Valun-Presentment: vpr_ and 16 hex). code: None, not_found, malformed, ambiguous
    (two different bonds), not_text."""
    def valid(kind, v):
        return (vpr.DEAL_ID_RE if kind == 'deal' else vpr.PRESENTMENT_ID_RE).fullmatch(v) is not None
    code, pair, line, truncated = _parse(text, _BOND_KEYS, valid)
    return {'ok': code is None, 'code': code, 'kind': pair[0] if pair else None, 'id': pair[1] if pair else None,
            'line': line, 'truncated': truncated}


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
    (tests); by default one that follows no redirect."""

    def __init__(self, token=None, env=None, opener=None, timeout=30):
        self._token = resolve_token(token, env)
        self._opener = opener or urllib.request.build_opener(_NoRedirect())
        self.timeout = timeout

    @property
    def has_token(self):
        return self._token is not None

    def request(self, method, path, body=None):
        if not (isinstance(path, str) and path.startswith('/repos/') and not any(seg in ('.', '..') for seg in path.split('/'))):
            raise GitHubError('bad_arguments', 'a GitHub API path starts /repos/; nothing was sent')
        url = GITHUB_API + path
        parts = urllib.parse.urlsplit(url)
        if parts.scheme != 'https' or parts.hostname != GITHUB_HOST or parts.port is not None or parts.username:
            raise GitHubError('bad_arguments', 'requests go to https://api.github.com only; nothing was sent')
        from . import __version__
        headers = {'Accept': 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28',
                   'User-Agent': f'valun-gh/{__version__}'}
        data = None
        if body is not None:
            data = json.dumps(body, ensure_ascii=False).encode('utf-8')
            headers['Content-Type'] = 'application/json'
        req = urllib.request.Request(url, data=data, method=method, headers=headers)
        if self._token:
            req.add_unredirected_header('Authorization', f'Bearer {self._token}')
        try:
            with self._opener.open(req, timeout=self.timeout) as r:
                raw = r.read(GITHUB_ANSWER_MAX + 1)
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
        if len(raw) > GITHUB_ANSWER_MAX:
            raise GitHubError('too_large', f'GitHub answered with more than {GITHUB_ANSWER_MAX} bytes')
        try:
            return json.loads(raw.decode('utf-8'))
        except ValueError:
            raise GitHubError('bad_response', 'GitHub answered with something that is not JSON') from None

    def get_pull_request(self, repo, number):
        """GET /repos/{owner}/{repo}/pulls/{number}."""
        return self.request('GET', _repo_path(repo, number, 'pulls/'))

    def get_issue(self, repo, number):
        """GET /repos/{owner}/{repo}/issues/{number}."""
        return self.request('GET', _repo_path(repo, number, 'issues/'))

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
