"""The Valun composite GitHub Action's one entry point (action.yml; WIRE-SPEC-W38 sections 0.2 and 2.1). Standard
library and the valun package only.

Every input arrives in the environment (INPUT_*, GITHUB_*), never interpolated into a shell: action.yml passes each one
through `env:` and runs `python "${GITHUB_ACTION_PATH}/scripts/gh_action_runner.py"`. INPUT_MODE picks one of:

  gate-pr         the cold pull-request gate (gh.evaluate_pr_gate) with ZERO Valun secrets and ZERO code checkout: the
                  pull request is read from $GITHUB_EVENT_PATH (or the GitHub REST API), a Valun-Presentment line is
                  checked against INPUT_PAYEE through the server's public reads, and with INPUT_POST_COMMENT 'true' one
                  sticky comment (STICKY_MARKER) is created once and edited only when its text changes. A read-only
                  token (a fork's pull request: HTTP 403) is comment_status skipped_readonly_token, never a crash.
                  A Valun-Bond deal line cannot be read without the maintainer's own profile: bond_unverified.
  audit-pr        the fork-safe pull-request audit (gh.audit_pull_request) with ZERO Valun secrets and ZERO code checkout: the
                  pull request and its unified diff are read through GitHubClient (get_pull_request +
                  get_pull_request_diff), the deterministic patch audit (hunks, secrets, sensitive paths) runs with the cold
                  pull-request gate, and with INPUT_POST_COMMENT 'true' one sticky comment (STICKY_AUDIT_MARKER) is created
                  once and edited only when its text changes. A read-only token (a fork's pull request: HTTP 403) is
                  comment_status skipped_readonly_token, never a crash. No bond is checked: without a profile no bond line
                  can be verified, so a pull request that is not from a trusted author is flagged by its gate verdict
                  (needs_bond or bond_unverified) even when its diff is clean. Exit 0 when the verdict is clean, 1 when
                  it is flagged.
  verify-bundles  every .json file INPUT_BUNDLE_GLOB matches inside realpath($GITHUB_WORKSPACE), found by os.walk
                  without following links and checked offline by presentment.verify_bundle, with every network socket
                  and name lookup blocked (install_socket_guard). A symbolic link the glob could select (a file, or a
                  folder it would descend), or a match outside the workspace (..), is unsafe_bundle_path. A file over
                  BUNDLE_MAX_BYTES (5 MiB) or nested too deep to parse is a bundle that does not verify. Exit 1 when no
                  file matches or any bundle does not verify.
  payout-watch    one cycle of payout_watch.run_payout_watch_cycle with the maintainer profile of
                  INPUT_VALUN_PROFILE_JSON (JSON, or base64 of it), in a private temporary Valun home under $RUNNER_TEMP
                  that is wiped when the cycle ends. Only the events of SECRET_MODE_EVENTS run it (schedule,
                  workflow_dispatch), and issue_comment on an issue (not a pull request) of a branch ref; every other
                  event (pull_request, pull_request_target, workflow_run, push, ...) is refused
                  (unsafe_event_for_secret_mode, exit 2) BEFORE the secret is read. The ephemeral home has no payout book, so
                  the book is rebuilt from the server's own deals first (seed_payout_book): a payout offered or paid in
                  an earlier run is never offered again.

Outputs go to $GITHUB_OUTPUT with a random `ghadelim_<32 hex>` heredoc delimiter (a value holding NUL is refused); the
step summary goes to $GITHUB_STEP_SUMMARY with every secret value replaced by ***. Exit 0 on success, 1 for a failed
gate (with fail-on-unbonded), a bundle that does not verify or a payout that failed, 2 for inputs or events it refuses.
"""
import base64
import binascii
import fnmatch
import json
import os
import re
import secrets
import shutil
import socket
import sys
import tempfile
import types
import urllib.parse

_HERE = os.path.dirname(os.path.abspath(__file__))
_SRC = os.path.join(os.path.dirname(_HERE), 'python', 'src')
if os.path.isdir(os.path.join(_SRC, 'valun')) and _SRC not in sys.path:
    sys.path.insert(0, _SRC)

from valun import client as vc            # noqa: E402
from valun import gh as vgh               # noqa: E402
from valun import harness as vharness     # noqa: E402
from valun import payout_watch as vpw     # noqa: E402
from valun import presentment as vpr      # noqa: E402

MODES = ('gate-pr', 'audit-pr', 'verify-bundles', 'payout-watch')
STICKY_MARKER = '<!-- valun-pr-gate -->'
STICKY_AUDIT_MARKER = '<!-- valun-pr-audit -->'
STICKY_AUTHORS = ('github-actions[bot]',)
STICKY_PAGES_MAX = 10                       # 1,000 comments read at most looking for the sticky one
# payout-watch (the one mode that reads a Valun secret) runs on these events only, plus issue_comment on an issue (not a
# pull request) of a branch ref (secret_event_allowed). Every other event is refused before the secret is read; the
# ones below are the pull-request-shaped events the tests name, not the whole of what is refused.
SECRET_MODE_EVENTS = ('schedule', 'workflow_dispatch')
UNSAFE_SECRET_EVENTS = ('pull_request', 'pull_request_target', 'pull_request_review', 'pull_request_review_comment',
                        'workflow_run', 'push', 'merge_group', 'repository_dispatch', 'check_suite', 'issues')
DEFAULT_SERVER = 'https://valun.tech'
DEFAULT_BUNDLE_GLOB = 'evidence/**/*.json'
DEFAULT_NETWORK = 'valun-testnet-1'
MIN_BOND_MAX = 1_000_000                    # whole Credits
EVENT_MAX_BYTES = 26_214_400                # GitHub's webhook payload limit (25 MiB)
BUNDLE_MAX_BYTES = 5_242_880                # 5 MiB: a larger file is a bundle that does not verify (too_large)
BUNDLES_MAX = 1_000
PROFILE_MAX_BYTES = 262_144
OUTPUT_NAME_RE = re.compile(r'[A-Za-z][A-Za-z0-9_-]{0,63}')
_NETWORK_RE = re.compile(r'[a-z0-9][a-z0-9-]{0,39}')
_MIN_BOND_RE = re.compile(r'0|[1-9][0-9]{0,6}')
_PR_NUMBER_RE = re.compile(r'[1-9][0-9]{0,9}')
_REDACTED = '***'


class ActionError(Exception):
    """A refusal or failure this Action reports as `code` and exits with `status` (2: refused input or event)."""

    def __init__(self, code, message, status=2):
        super().__init__(message)
        self.code, self.status = code, status


# ---------- GitHub Actions I/O ----------
def write_outputs(path, outputs):
    """Append `outputs` ({name: text}) to the $GITHUB_OUTPUT file at `path` (nothing when path is empty), each as
    name<<DELIM / value / DELIM with DELIM `ghadelim_` and 32 random hex digits that the value does not hold. A name
    that is not a plain output name, or a value that is not text or holds NUL, is refused (ActionError bad_output)
    before anything is written."""
    lines = []
    for name, value in outputs.items():
        if not (isinstance(name, str) and OUTPUT_NAME_RE.fullmatch(name)):
            raise ActionError('bad_output', f'{name!r} is not an output name')
        if not isinstance(value, str) or '\x00' in value:
            raise ActionError('bad_output', f'the output {name} is not text without NUL')
        delim = 'ghadelim_' + secrets.token_hex(16)
        while delim in value:
            delim = 'ghadelim_' + secrets.token_hex(16)
        lines.append(f'{name}<<{delim}\n{value}\n{delim}\n')
    if path:
        with open(path, 'ab') as f:
            f.write(''.join(lines).encode('utf-8'))
    return ''.join(lines)


def redact(text, secret_values):
    """`text` with every secret value of length 4 or more (longest first) replaced by ***."""
    out = text
    for s in sorted({s for s in secret_values if isinstance(s, str) and len(s) >= 4}, key=len, reverse=True):
        out = out.replace(s, _REDACTED)
    return out


def append_summary(path, markdown, secret_values=()):
    if path:
        with open(path, 'ab') as f:
            f.write((redact(markdown, secret_values).rstrip('\n') + '\n').encode('utf-8'))


def command_text(text):
    """Text safe inside one workflow command line (::error::...): %, CR and LF escaped as the runner reads them."""
    return str(text).replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A')


def add_masks(values, out):
    """Ask the runner to mask each secret value in the logs (a value that is not one line is masked line by line)."""
    for v in values:
        if isinstance(v, str):
            for line in v.splitlines():
                if len(line.strip()) >= 4:
                    print(f'::add-mask::{line.strip()}', file=out)


def _bool_input(env, name, default):
    v = env.get(name)
    v = default if v is None or v == '' else v
    if v not in ('true', 'false'):
        raise ActionError('bad_input', f"{name.removeprefix('INPUT_').lower().replace('_', '-')} is 'true' or 'false'")
    return v == 'true'


def read_event(env):
    """The webhook payload at $GITHUB_EVENT_PATH as a dict ({} when there is none). ActionError bad_event for one that
    is there and cannot be read as a JSON object."""
    path = env.get('GITHUB_EVENT_PATH')
    if not path:
        return {}
    try:
        with open(path, 'rb') as f:
            raw = f.read(EVENT_MAX_BYTES + 1)
        if len(raw) > EVENT_MAX_BYTES:
            raise ValueError('too large')
        event = json.loads(raw.decode('utf-8'))
    except (OSError, ValueError, UnicodeDecodeError, RecursionError) as e:
        raise ActionError('bad_event', f'the event payload cannot be read ({type(e).__name__})') from None
    if not isinstance(event, dict):
        raise ActionError('bad_event', 'the event payload is not a JSON object')
    return event


def _server(env):
    s = env.get('INPUT_SERVER') or DEFAULT_SERVER
    p = urllib.parse.urlsplit(s) if isinstance(s, str) else None
    try:
        port_ok = p is not None and (p.port is None or 1 <= p.port <= 65535)
    except ValueError:
        port_ok = False
    ok = (p is not None and port_ok and not p.username and not p.password and not p.query and not p.fragment
          and p.path in ('', '/') and ((p.scheme == 'https' and p.hostname and re.fullmatch(r'[a-z0-9.-]{1,253}', p.hostname))
                                       or (p.scheme == 'http' and p.hostname in ('127.0.0.1', 'localhost'))))
    if not ok:
        raise ActionError('bad_input', 'server is an https:// URL (or http://127.0.0.1:PORT for local tests)')
    return s.rstrip('/')


def _network(env):
    n = env.get('INPUT_EXPECTED_NETWORK') or DEFAULT_NETWORK
    if not _NETWORK_RE.fullmatch(n):
        raise ActionError('bad_input', 'expected-network is a network name such as valun-testnet-1')
    return n


def _gh_client(env, gh_client):
    if gh_client is not None:
        return gh_client
    try:
        return vgh.GitHubClient(token=env.get('INPUT_GITHUB_TOKEN') or None, env=env)
    except vgh.GitHubError as e:
        raise ActionError(e.code, str(e)) from None


def _inside(root_real, path):
    try:
        return os.path.commonpath([root_real, path]) == root_real
    except ValueError:
        return False


def _workspace(env):
    ws = env.get('GITHUB_WORKSPACE')
    if not ws or not os.path.isdir(ws):
        raise ActionError('bad_input', 'GITHUB_WORKSPACE is not a folder')
    return os.path.realpath(ws)


def _safe_relative(pattern, what):
    if (not isinstance(pattern, str) or not pattern or '\x00' in pattern or pattern.startswith(('/', '\\'))
            or os.path.isabs(pattern) or os.path.splitdrive(pattern)[0] or ':' in pattern
            or any(seg == '..' for seg in re.split(r'[\\/]', pattern))):
        raise ActionError('unsafe_bundle_path' if what == 'bundle-glob' else 'unsafe_path',
                          f'{what} is a path relative to the workspace, without .. or a drive')
    return pattern


# ---------- gate-pr ----------
class _AnonStore:
    """An unsaved store with no secret: this mode reads only what the server shows anyone."""

    def __init__(self, network=None):
        self.state = {'network': network} if network else {}

    def secret(self):
        return None

    def token(self):
        return None

    def save(self):
        pass

    def save_credentials(self, *a):
        raise vc.ValunError('not_connected', 'the gate-pr mode holds no Valun secret')


DEAL_BOND_REASON = ("a Valun-Bond deal can only be read by the maintainer's own Valun client (`valun gh gate-pr`); "
                    'this Action holds no Valun secret. A Valun-Presentment line is checked here')


def public_bond_checker(c, payee, least, network):
    """bond_check_fn for gh.evaluate_pr_gate from the server's public reads only: a presentment of `payee`'s notes,
    signed by its holder for `network`, live, of at least `least` base units. A deal raises (it is read with a token
    only), so evaluate_pr_gate gives bond_unverified."""
    cache = {}

    def check(kind, ident):
        if kind != 'presentment':
            raise vc.ValunError('needs_profile', DEAL_BOND_REASON)
        if 'payee' not in cache:
            cache['payee'] = c.resolve_participant(payee)['id']
        view = c.presentment_get(ident)
        body, sig = vpr.presentment_body_of(view)
        chk = vpr.verify_presentment(body, sig, network)
        if not chk['ok']:
            return {'ok': False, 'reason': f"the presentment does not verify here ({chk['problem']})", 'amount': None}
        amount = vc.js_safe_int(body['amount'])
        if body['issuer']['id'] != cache['payee']:
            return {'ok': False, 'reason': f"the presentment is not of {payee}'s notes", 'amount': amount}
        state = view.get('state') if isinstance(view, dict) and isinstance(view.get('state'), str) else None
        if state not in ('open', 'delivered_on_time', 'honored'):
            return {'ok': False, 'reason': f'the presentment is {state or "in no state"}', 'amount': amount}
        if amount is None or amount < least:
            return {'ok': False, 'reason': f'the bond is less than {vpr.format_credits(least)}', 'amount': amount}
        return {'ok': True, 'reason': None, 'amount': amount}
    return check


def _pr_number(env, event):
    v = env.get('INPUT_PR_NUMBER')
    if v:
        if not _PR_NUMBER_RE.fullmatch(v):
            raise ActionError('bad_input', 'pr-number is a whole number from 1')
        return int(v)
    n = vc.js_safe_int(event.get('number'))
    issue = event.get('issue') if isinstance(event.get('issue'), dict) else {}
    if n is None and isinstance(issue.get('pull_request'), dict):
        n = vc.js_safe_int(issue.get('number'))
    if n is None or n < 1:
        raise ActionError('no_pull_request', 'this event names no pull request (run on pull_request_target, or give '
                                             'pr-number)')
    return n


def upsert_sticky_comment(gh, repo, number, markdown, create=True, marker=STICKY_MARKER):
    """One sticky comment of this Action on pull request `number`: `marker`, a line break and `markdown`. The
    first comment by STICKY_AUTHORS that starts with the marker is edited when its text differs (unchanged when it is
    the same: nothing is sent), else one is created (when `create`; skipped_exempt otherwise). Returns {comment_status,
    comment_url, comment_error}: created, updated, unchanged, skipped_exempt, skipped_readonly_token (HTTP 403: the
    read-only token of a fork's pull request), skipped_no_token, or failed. Never raises for a GitHub answer."""
    body = vgh._cut(f'{marker}\n{markdown}', vgh.COMMENT_MAX)
    res = {'comment_status': None, 'comment_url': None, 'comment_error': None}
    try:
        found = None
        for page in range(1, STICKY_PAGES_MAX + 1):
            rows = gh.list_issue_comments(repo, number, page=page, per_page=100)
            rows = rows if isinstance(rows, list) else []
            for row in rows:
                if not isinstance(row, dict):
                    continue
                user = row.get('user') if isinstance(row.get('user'), dict) else {}
                login = user.get('login') if isinstance(user.get('login'), str) else ''
                text = row.get('body') if isinstance(row.get('body'), str) else ''
                if login.lower() in STICKY_AUTHORS and text.startswith(marker):
                    found = row
                    break
            if found is not None or len(rows) < 100:
                break
        if found is not None:
            res['comment_url'] = found.get('html_url') if isinstance(found.get('html_url'), str) else None
            if found.get('body') == body:
                res['comment_status'] = 'unchanged'
                return res
            cid = vc.js_safe_int(found.get('id'))
            if cid is None or cid < 1:
                raise vgh.GitHubError('bad_response', 'GitHub listed the sticky comment without its id')
            if not getattr(gh, 'has_token', True):
                res['comment_status'] = 'skipped_no_token'
                return res
            if not vpr.repo_ok(repo):
                raise vgh.GitHubError('bad_arguments', 'repo is owner/repo')
            gh.request('PATCH', f'/repos/{repo}/issues/comments/{cid}', {'body': body})
            res['comment_status'] = 'updated'
            return res
        if not create:
            res['comment_status'] = 'skipped_exempt'
            return res
        posted = gh.post_issue_comment(repo, number, body)
        res['comment_status'] = 'created'
        res['comment_url'] = posted.get('html_url') if isinstance(posted, dict) else None
        return res
    except vgh.GitHubError as e:
        if e.status == 403 or e.code == 'forbidden':
            res['comment_status'] = 'skipped_readonly_token'
        elif e.code == 'no_token':
            res['comment_status'] = 'skipped_no_token'
        else:
            res['comment_status'] = 'failed'
            res['comment_error'] = f'{e.code}: {e}'
        return res


def run_gate_pr(env, out, *, gh_client=None, valun_client=None):
    payee = env.get('INPUT_PAYEE') or ''
    if not (vpr.HANDLE_RE.fullmatch(payee) or vpr.PARTICIPANT_ID_RE.fullmatch(payee)):
        raise ActionError('bad_input', 'payee is the maintainer\'s Valun handle or participant id (vp_...)')
    mb = env.get('INPUT_MIN_BOND') or '0'
    if not _MIN_BOND_RE.fullmatch(mb) or int(mb) > MIN_BOND_MAX:
        raise ActionError('bad_input', f'min-bond is a whole number of Credits from 0 to {MIN_BOND_MAX}')
    least = int(mb) * vpr.CREDIT_SCALE
    post = _bool_input(env, 'INPUT_POST_COMMENT', 'false')
    enforce = _bool_input(env, 'INPUT_FAIL_ON_UNBONDED', 'true')
    network = _network(env)
    server = _server(env)
    event = read_event(env)
    gh = _gh_client(env, gh_client)
    repo = env.get('GITHUB_REPOSITORY') or ''
    if isinstance(event.get('pull_request'), dict):
        pr = event['pull_request']
        number = vc.js_safe_int(pr.get('number'))
    else:
        number = _pr_number(env, event)
        if not vpr.repo_ok(repo):
            raise ActionError('bad_input', 'GITHUB_REPOSITORY is not owner/repo')
        try:
            pr = gh.get_pull_request(repo, number)
        except vgh.GitHubError as e:
            raise ActionError(f'github_{e.code}', f'the pull request could not be read: {e}') from None
    c = valun_client if valun_client is not None else vc.Client(_AnonStore(network), server)
    report = vgh.evaluate_pr_gate(pr, public_bond_checker(c, payee, least, network), min_bond=least or None)
    if report['bond']['ok'] and report['bond']['kind'] == 'deal' and report['verdict'] == 'bond_unverified':
        report['bond_check'] = {'ok': False, 'reason': DEAL_BOND_REASON, 'amount': None}
    md = vgh.render_pr_gate_markdown(report)
    target_repo = repo if vpr.repo_ok(repo) else report['repo']
    comment = {'comment_status': 'disabled', 'comment_url': None, 'comment_error': None}
    if post:
        if target_repo is None or report['number'] is None:
            comment['comment_status'] = 'failed'
            comment['comment_error'] = 'no repository or pull request number to comment on'
        else:
            comment = upsert_sticky_comment(gh, target_repo, report['number'], md, create=report['verdict'] != 'exempt')
    summary = dict(report, payee=payee, **comment)
    bond_id = report['bond'].get('id') if report['bond'].get('ok') else None
    claim = report['claim'].get('claim') if report['claim'].get('ok') is True else None
    outputs = {'ok': 'true' if report['pass'] else 'false', 'mode': 'gate-pr', 'verdict': report['verdict'],
               'bond-id': bond_id or '', 'claim': claim or '', 'verified-count': '',
               'summary-json': json.dumps(summary, sort_keys=True, ensure_ascii=True)}
    secret_values = [env.get('INPUT_GITHUB_TOKEN'), env.get('GITHUB_TOKEN')]
    write_outputs(env.get('GITHUB_OUTPUT'), outputs)
    append_summary(env.get('GITHUB_STEP_SUMMARY'), md + f"\n\n_Valun Action gate-pr: verdict `{report['verdict']}`; "
                   f"comment {comment['comment_status']}._\n", secret_values)
    print(f"valun gate-pr: verdict {report['verdict']} ({'passes' if report['pass'] else 'does not pass'}); comment "
          f"{comment['comment_status']}", file=out)
    if comment['comment_error']:
        print(f"::warning::{command_text('valun gate-pr: comment ' + redact(comment['comment_error'], secret_values))}",
              file=out)
    return 1 if enforce and report['verdict'] not in ('exempt', 'bonded') else 0


# ---------- audit-pr ----------
_AUDIT_PR_LISTS = (('Form problems', 'problems'), ('Unsafe paths', 'unsafe_paths'),
                   ('Sensitive paths', 'sensitive_paths'), ('Secrets added', 'secret_findings'))
_AUDIT_PR_SHOWN = 5             # entries of each list the summary shows (summary-json has them all)


def render_pr_audit_markdown(report):
    """The sticky comment / step summary for an audit-pr report: the patch audit's verdict and findings, then the cold
    gate's verdict, in plain words. Every text from the diff or the pull request goes through md_code, so no
    pull-request text can become markdown; the findings name a pattern, never the secret itself."""
    r = report if isinstance(report, dict) else {}
    result = r.get('patch_audit') if isinstance(r.get('patch_audit'), dict) else {}
    pa = result.get('patch_audit') if isinstance(result.get('patch_audit'), dict) else {}
    gate = r.get('pr_gate') if isinstance(r.get('pr_gate'), dict) else None
    verdict = r.get('verdict') if r.get('verdict') in vgh.PR_AUDIT_VERDICTS else 'flagged'
    where = f"{r['repo']}#{r['number']}" if isinstance(r.get('repo'), str) and isinstance(r.get('number'), int) \
        else 'this pull request'
    files = pa.get('files_changed') if isinstance(pa.get('files_changed'), int) else 0
    added = pa.get('lines_added') if isinstance(pa.get('lines_added'), int) else 0
    removed = pa.get('lines_removed') if isinstance(pa.get('lines_removed'), int) else 0
    lines = [f'## Valun PR audit: {verdict}', '',
             f"Pull request {vgh.md_code(where, 120)}: {vgh.md_code(result.get('verdict'), 20)} patch audit, "
             f"{files} file{'s' if files != 1 else ''}, +{added} -{removed}"
             + ('; touches tests' if pa.get('touches_tests') is True else '') + '.']
    for label, key in _AUDIT_PR_LISTS:
        items = pa.get(key) if isinstance(pa.get(key), list) else []
        items = [x for x in items if isinstance(x, str)]
        if items:
            more = f' (and {len(items) - _AUDIT_PR_SHOWN} more)' if len(items) > _AUDIT_PR_SHOWN else ''
            lines.append(f'- {label}: ' + '; '.join(vgh.md_code(x, 160) for x in items[:_AUDIT_PR_SHOWN]) + more)
    if gate is None:
        lines += ['', 'PR gate: not run (no pull request was read).']
    else:
        gverdict = gate.get('verdict') if isinstance(gate.get('verdict'), str) else 'bad_pr'
        parts = [f"{gverdict} ({'passes' if gate.get('pass') is True else 'does not pass'})"]
        if isinstance(gate.get('author'), str) and gate['author']:
            parts.append(f"author {vgh.md_code(gate['author'], 40)}"
                         + (f" ({vgh.md_code(gate['association'], 20)})" if isinstance(gate.get('association'), str)
                            and gate['association'] else ''))
        bond = gate.get('bond') if isinstance(gate.get('bond'), dict) else {}
        check = gate.get('bond_check') if isinstance(gate.get('bond_check'), dict) else {}
        if bond.get('ok') is True and isinstance(bond.get('id'), str):
            amount = check.get('amount') if isinstance(check.get('amount'), int) else None
            parts.append(f"{bond.get('kind')} {vgh.md_code(bond['id'], 40)}"
                         + (f' ({vpr.format_credits(amount)})' if amount else ''))
        if isinstance(check.get('reason'), str) and check['reason']:
            parts.append(vgh.md_code(check['reason'], 200))
        claim = gate.get('claim') if isinstance(gate.get('claim'), dict) else {}
        if claim.get('ok') is True and isinstance(claim.get('claim'), str):
            parts.append(f"claim {vgh.md_code(claim['claim'], 40)}")
        lines += ['', 'PR gate: ' + ' · '.join(parts) + '.']
        if gverdict in ('needs_bond', 'bond_unverified'):
            lines.append('No bond could be checked here: this Action holds no Valun secret.')
    sha = result.get('patch_sha256')
    if isinstance(sha, str) and sha:
        lines += ['', f'Patch SHA-256: {vgh.md_code(sha, 80)}.']
    for lim in result.get('limitations') if isinstance(result.get('limitations'), list) else []:
        if isinstance(lim, str) and lim:
            lines.append(f'_{lim}_')
    return '\n'.join(lines) + '\n'


def run_audit_pr(env, out, *, gh_client=None):
    post = _bool_input(env, 'INPUT_POST_COMMENT', 'false')
    event = read_event(env)
    repo = env.get('GITHUB_REPOSITORY') or ''
    if not vpr.repo_ok(repo):
        base = event.get('pull_request') if isinstance(event.get('pull_request'), dict) else {}
        base = base.get('base') if isinstance(base.get('base'), dict) else {}
        base = base.get('repo') if isinstance(base.get('repo'), dict) else {}
        repo = base.get('full_name') if isinstance(base.get('full_name'), str) else ''
    if not vpr.repo_ok(repo):
        raise ActionError('bad_input', 'GITHUB_REPOSITORY is not owner/repo')
    if isinstance(event.get('pull_request'), dict):
        number = vc.js_safe_int(event['pull_request'].get('number'))
        if number is None or number < 1:
            raise ActionError('no_pull_request', 'this event names no pull request (run on pull_request_target, or '
                                                 'give pr-number)')
    else:
        number = _pr_number(env, event)
    gh = _gh_client(env, gh_client)
    try:
        pr = gh.get_pull_request(repo, number)
    except vgh.GitHubError as e:
        raise ActionError(f'github_{e.code}', f'the pull request could not be read: {e}') from None
    try:
        diff = gh.get_pull_request_diff(repo, number)
    except vgh.GitHubError as e:
        raise ActionError(f'github_{e.code}', f'the pull request diff could not be read: {e}') from None
    try:
        report = vgh.audit_pull_request(f'{repo}#{number}', diff_text=diff, pr_data=pr)
    except vharness.HarnessValidationError as e:
        raise ActionError(e.code, str(e)) from None
    md = render_pr_audit_markdown(report)
    comment = {'comment_status': 'disabled', 'comment_url': None, 'comment_error': None}
    if post:
        if report['repo'] is None or report['number'] is None:
            comment['comment_status'] = 'failed'
            comment['comment_error'] = 'no repository or pull request number to comment on'
        else:
            comment = upsert_sticky_comment(gh, report['repo'], report['number'], md, marker=STICKY_AUDIT_MARKER)
    summary = dict(report, **comment)
    gate = report['pr_gate'] if isinstance(report['pr_gate'], dict) else {}
    bond = gate.get('bond') if isinstance(gate.get('bond'), dict) else {}
    claim = gate.get('claim') if isinstance(gate.get('claim'), dict) else {}
    bond_id = bond.get('id') if bond.get('ok') is True else None
    claim_v = claim.get('claim') if claim.get('ok') is True else None
    secret_values = [env.get('INPUT_GITHUB_TOKEN'), env.get('GITHUB_TOKEN')]
    summary_text = redact(json.dumps(summary, sort_keys=True, ensure_ascii=True), secret_values)
    outputs = {'ok': 'true' if report['verdict'] == 'clean' else 'false', 'mode': 'audit-pr',
               'verdict': report['verdict'], 'bond-id': bond_id or '', 'claim': claim_v or '', 'verified-count': '',
               'summary-json': summary_text}
    write_outputs(env.get('GITHUB_OUTPUT'), outputs)
    append_summary(env.get('GITHUB_STEP_SUMMARY'), md + f"\n\n_Valun Action audit-pr: verdict `{report['verdict']}`; "
                   f"comment {comment['comment_status']}._\n", secret_values)
    print(f"valun audit-pr: verdict {report['verdict']}; comment {comment['comment_status']}", file=out)
    if comment['comment_error']:
        print(f"::warning::{command_text('valun audit-pr: comment ' + redact(comment['comment_error'], secret_values))}",
              file=out)
    return 0 if report['verdict'] == 'clean' else 1


# ---------- verify-bundles ----------
class NetworkBlocked(OSError):
    pass


def install_socket_guard():
    """Block every network socket and name lookup in this process (socket.socket, create_connection, getaddrinfo,
    gethostbyname, gethostbyname_ex, gethostbyaddr, socketpair: NetworkBlocked). Returns a function that puts them
    back."""
    names = ('socket', 'create_connection', 'getaddrinfo', 'gethostbyname', 'gethostbyname_ex', 'gethostbyaddr',
             'socketpair')
    saved = {k: getattr(socket, k) for k in names if hasattr(socket, k)}

    def blocked(*_a, **_k):
        raise NetworkBlocked('network_blocked: verify-bundles reads no network')

    class _Blocked(saved['socket']):
        def __init__(self, *_a, **_k):
            raise NetworkBlocked('network_blocked: verify-bundles reads no network')

    for k in saved:
        setattr(socket, k, _Blocked if k == 'socket' else blocked)

    def restore():
        for k, v in saved.items():
            setattr(socket, k, v)
    return restore


_GLOB_MAGIC_RE = re.compile(r'[*?\[]')


def _glob_segments(pattern):
    return [s for s in re.split(r'[\\/]', pattern) if s not in ('', '.')]


def _glob_match(segs, pats, partial=False):
    """Whether the path segments `segs` match the glob segments `pats` the way glob.glob(recursive=True) does ('**' is
    any number of folders; '*', '?' and [...] stay inside one name; neither selects a name starting with '.' unless
    the pattern's own segment does). partial: whether `segs` (a folder) could lead to a match below it."""
    memo = {}

    def m(i, j):
        key = (i, j)
        if key not in memo:
            if j == len(pats):
                r = i == len(segs)
            elif i == len(segs):
                r = partial or all(p == '**' for p in pats[j:])
            elif pats[j] == '**':
                r = m(i, j + 1) or (not segs[i].startswith('.') and m(i + 1, j))
            else:
                p, s = pats[j], segs[i]
                r = ((not s.startswith('.') or p.startswith('.')) and fnmatch.fnmatchcase(s, p) and m(i + 1, j + 1))
            memo[key] = r
        return memo[key]
    return m(0, 0)


def _is_link(path):
    return os.path.islink(path) or bool(getattr(os.path, 'isjunction', lambda _p: False)(path))


def find_bundles(workspace_real, pattern):
    """[(relative path, real path)] of the .json regular files `pattern` matches under workspace_real, sorted, found by
    os.walk(followlinks=False). ActionError unsafe_bundle_path for a pattern that leaves the workspace, and for a
    symbolic link (or junction) the pattern could select: a file it matches, or a folder it would descend into."""
    _safe_relative(pattern, 'bundle-glob')
    pats = _glob_segments(pattern)
    if not pats:
        raise ActionError('unsafe_bundle_path', 'bundle-glob names no file')
    k = 0
    while k < len(pats) - 1 and not _GLOB_MAGIC_RE.search(pats[k]) and pats[k] != '**':
        k += 1
    base = workspace_real
    for seg in pats[:k]:                         # the literal folders the walk starts below: none may be a link
        base = os.path.join(base, seg)
        if _is_link(base):
            raise ActionError('unsafe_bundle_path', f"{'/'.join(pats[:k])} passes through a symbolic link; nothing was "
                                                    'verified')
    if not os.path.isdir(base):
        return []
    found = []
    for dirpath, dirnames, filenames in os.walk(base, followlinks=False):
        rel_dir = os.path.relpath(dirpath, workspace_real)
        dir_segs = [] if rel_dir == os.curdir else rel_dir.split(os.sep)
        keep = []
        for d in sorted(dirnames):
            if not _glob_match(dir_segs + [d], pats, partial=True):
                continue
            if _is_link(os.path.join(dirpath, d)):
                raise ActionError('unsafe_bundle_path', f"{'/'.join(dir_segs + [d])} is a symbolic link; nothing was "
                                                        'verified')
            keep.append(d)
        dirnames[:] = keep
        for name in filenames:
            segs = dir_segs + [name]
            if not _glob_match(segs, pats):
                continue
            rel, full = '/'.join(segs), os.path.join(dirpath, name)
            if _is_link(full):
                raise ActionError('unsafe_bundle_path', f'{rel} is a symbolic link; nothing was verified')
            if not name.lower().endswith('.json') or not os.path.isfile(full):
                continue
            real = os.path.realpath(full)
            if not _inside(workspace_real, real):
                raise ActionError('unsafe_bundle_path', f'{rel} resolves outside the workspace; nothing was verified')
            found.append((rel, real))
            if len(found) > BUNDLES_MAX:
                raise ActionError('too_many_bundles', f'bundle-glob matches more than {BUNDLES_MAX} files', 1)
    return sorted(found)


def _invalid(code, problem=None):
    return {'ok': False, 'code': code, 'protocol': None, 'network': None, 'problem': problem}


def verify_one(real, network):
    try:
        if os.lstat(real).st_size > BUNDLE_MAX_BYTES:
            return _invalid('too_large')
        fd = os.open(real, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0))
        with os.fdopen(fd, 'rb') as f:
            raw = f.read(BUNDLE_MAX_BYTES + 1)
        if len(raw) > BUNDLE_MAX_BYTES:
            return _invalid('too_large')
        doc = json.loads(raw.decode('utf-8'))
    except RecursionError:
        return _invalid('invalid_bundle', 'RecursionError')
    except (OSError, ValueError, UnicodeDecodeError) as e:
        return _invalid('unreadable_json', type(e).__name__)
    try:
        r = vpr.verify_bundle(doc, expected_network=network)
    except RecursionError:
        return _invalid('invalid_bundle', 'RecursionError')
    except Exception as e:  # noqa: BLE001 - one bundle that breaks the verifier fails, the next is still checked
        return {'ok': False, 'code': 'verifier_error', 'protocol': None, 'network': None, 'problem': type(e).__name__}
    return {'ok': r.get('ok') is True, 'code': r.get('code'), 'protocol': r.get('protocol'), 'network': r.get('network'),
            'problem': r.get('problem')}


def run_verify_bundles(env, out):
    restore = install_socket_guard()
    try:
        ws = _workspace(env)
        network = _network(env)
        pattern = env.get('INPUT_BUNDLE_GLOB') or DEFAULT_BUNDLE_GLOB
        files = find_bundles(ws, pattern)
        rows = [dict(verify_one(real, network), file=rel) for rel, real in files]
    finally:
        restore()
    n_ok = sum(1 for r in rows if r['ok'])
    ok = bool(rows) and n_ok == len(rows)
    lines = ['## Valun Action: verify-bundles', '',
             f'{n_ok} of {len(rows)} bundle(s) matching {vgh.md_code(pattern, 200)} verified offline for '
             f'{vgh.md_code(network, 40)} (no network was read).', '']
    if rows:
        lines += ['| file | protocol | result |', '| --- | --- | --- |']
        for r in rows:
            lines.append(f"| {vgh.md_code(r['file'], 200)} | {vgh.md_code(r['protocol'] or '-', 60)} | "
                         + ('verified' if r['ok'] else f"**not verified** ({vgh.md_code(r['code'] or 'unknown', 60)})")
                         + ' |')
    else:
        lines.append('No file matched: nothing was verified.')
    summary = {'protocol': 'valun-action-verify-bundles/1', 'ok': ok, 'network': network, 'pattern': pattern,
               'verified_count': n_ok, 'bundles': rows}
    write_outputs(env.get('GITHUB_OUTPUT'), {'ok': 'true' if ok else 'false', 'mode': 'verify-bundles',
                                             'verified-count': str(n_ok),
                                             'summary-json': json.dumps(summary, sort_keys=True, ensure_ascii=True)})
    append_summary(env.get('GITHUB_STEP_SUMMARY'), '\n'.join(lines) + '\n')
    print(f'valun verify-bundles: {n_ok} of {len(rows)} bundle(s) verified', file=out)
    if not rows:
        print(command_text('::error::valun verify-bundles: no bundle matched bundle-glob'), file=out)
    return 0 if ok else 1


# ---------- payout-watch ----------
def refuse_unsafe_secret_event(env):
    """ActionError unsafe_event_for_secret_mode (exit 2) unless the event is on the allowlist: schedule or
    workflow_dispatch, or issue_comment on an issue that is not a pull request, on a branch ref (refs/heads/...). Every
    other event (pull_request, pull_request_target, workflow_run, push, ...) is refused. Run before any secret is
    read; an issue_comment whose payload cannot be read is refused too."""
    name = env.get('GITHUB_EVENT_NAME') or ''
    if name in SECRET_MODE_EVENTS:
        return
    if name == 'issue_comment':
        try:
            event = read_event(env)
        except ActionError:
            raise ActionError('unsafe_event_for_secret_mode', 'the event payload cannot be read, so it cannot be shown '
                                                              'safe for the secret') from None
        issue = event.get('issue')
        if not isinstance(issue, dict) or 'pull_request' in issue:
            raise ActionError('unsafe_event_for_secret_mode', 'payout-watch never runs for a comment on a pull request '
                                                              '(a fork could reach the secret); only on an issue')
        if not (env.get('GITHUB_REF') or '').startswith('refs/heads/'):
            raise ActionError('unsafe_event_for_secret_mode', 'payout-watch runs on issue_comment only for a branch ref '
                                                              '(refs/heads/...)')
        return
    raise ActionError('unsafe_event_for_secret_mode', f"payout-watch never runs on {name or 'unnamed'} events (only "
                                                      'schedule, workflow_dispatch and issue_comment on an issue): a '
                                                      'fork could reach the secret')


def decode_profile(raw):
    """The maintainer profile (a dict) from INPUT_VALUN_PROFILE_JSON: a JSON object, or base64 of one. ActionError
    bad_profile otherwise (the message never holds the value)."""
    if not isinstance(raw, str) or not raw.strip():
        raise ActionError('bad_profile', 'valun-profile-json is empty: pass the profile with secrets.VALUN_PROFILE_JSON')
    text = raw.strip()
    if len(text) > PROFILE_MAX_BYTES * 2:
        raise ActionError('bad_profile', 'valun-profile-json is too large')
    if not text.startswith('{'):
        try:
            text = base64.b64decode(''.join(text.split()), validate=True).decode('utf-8')
        except (binascii.Error, ValueError, UnicodeDecodeError):
            raise ActionError('bad_profile', 'valun-profile-json is neither a JSON object nor base64 of one') from None
    try:
        doc = json.loads(text)
    except ValueError:
        raise ActionError('bad_profile', 'valun-profile-json is neither a JSON object nor base64 of one') from None
    if not isinstance(doc, dict):
        raise ActionError('bad_profile', 'valun-profile-json is not a JSON object')
    if doc.get('secret_storage') == 'os_keychain':
        raise ActionError('bad_profile', "the profile keeps its key in an OS keychain, which a runner cannot read: "
                                         'export a file profile')
    if not (isinstance(doc.get('participant_id'), str) and isinstance(doc.get('secret'), str) and doc['secret']):
        raise ActionError('bad_profile', 'the profile is not a joined Valun profile (participant_id and its key)')
    return doc


def _profile_secrets(doc):
    """The profile's own secret values (its key, its tokens): not masked by the runner when the profile came base64."""
    vals = []
    for k, v in doc.items():
        if isinstance(v, str) and any(w in k.lower() for w in ('secret', 'token', 'key', 'seed', 'password')):
            if k.lower() not in ('pubkey', 'public_key'):
                vals.append(v)
    return [v for v in vals if isinstance(v, str)]


def _deal_rows(c):
    listed = c.deals()
    rows = listed.get('deals') if isinstance(listed, dict) else listed
    if not isinstance(rows, list):
        raise vc.ValunError('bad_response', 'the server listed no deals')
    return [r for r in rows if isinstance(r, dict)]


def _row_terms(row):
    cur = row.get('current') if isinstance(row.get('current'), dict) else {}
    t = row.get('terms') if isinstance(row.get('terms'), dict) else cur.get('terms') if isinstance(cur.get('terms'), dict) else {}
    return t


def _party_id(row, t, key):
    v = row.get(key) if row.get(key) is not None else t.get(key)
    return v.get('id') if isinstance(v, dict) else v if isinstance(v, str) else None


_SEED_ORDER = vpw.PAID_DEAL_STATES + vpw.PAYING_DEAL_STATES + vpw.DELIVERED_DEAL_STATES + vpw.AGREED_DEAL_STATES \
    + vpw.OFFERED_DEAL_STATES + vpw.DEAD_DEAL_STATES


def seed_payout_book(c, gh, entries, book_path, accept_edited=False):
    """Rebuild, in the fresh book at book_path, each entry's payout deal that an earlier run of this Action offered
    (the server's deals of this agent: the one payout_watch.payout_terms_text titles for its repo, issue and escrow
    deal, paid by this agent). A paid one is recorded paid (GitHub is not read again); another is recorded with its
    deal, claimant, amount and the note it passes on, so the cycle moves it on and never offers a second payout.
    Returns {escrow_deal: why} of entries whose earlier deal could not be rebuilt: the caller leaves them out of the
    cycle. A deal list the server does not give raises (ValunError): then no entry is safe to run."""
    rows = _deal_rows(c)
    book = vpw.PayoutBook(book_path)
    skipped = {}
    for cfg in entries:
        title = vpw.payout_terms_text(cfg['repo'], cfg['issue'], cfg['github_author'], '', None, cfg['escrow_deal'])[0]
        mine = []
        for row in rows:
            t = _row_terms(row)
            service = t.get('service') if isinstance(t.get('service'), dict) else {}
            did = row.get('id') or row.get('deal_id')
            if ((row.get('title') or service.get('title') or t.get('title')) == title
                    and _party_id(row, t, 'payer') == c.participant_id
                    and isinstance(did, str) and vpr.DEAL_ID_RE.fullmatch(did) and row.get('status') in _SEED_ORDER):
                mine.append((_SEED_ORDER.index(row['status']), did, row, t))
        if not mine:
            continue
        _rank, did, row, t = min(mine, key=lambda m: m[0])
        st = row['status']
        where = {'repo': cfg['repo'].lower(), 'issue': cfg['issue'], 'github_author': cfg['github_author'].lower()}
        entry = dict(where, deal_id=did, deal_status=st, claimant_id=_party_id(row, t, 'payee'), payer_id=c.participant_id,
                     created_at=vpw._now_iso(), updated_at=vpw._now_iso(), seeded_from_server=True)
        if st in vpw.PAID_DEAL_STATES:
            entry['status'] = 'paid'
        else:
            try:
                funding = vpw.payout_funding(c, cfg['escrow_deal'], cfg.get('issuer'), cfg.get('amount'))
            except vc.ValunError as e:
                skipped[cfg['escrow_deal']] = f'its payout deal {did} could not be rebuilt ({e.code})'
                continue
            price = vc.js_safe_int((t.get('price') or {}).get('amount')) if isinstance(t.get('price'), dict) else None
            spec = types.SimpleNamespace(repo=cfg['repo'], issue=cfg['issue'], github_author=cfg['github_author'],
                                         escrow_deal=cfg['escrow_deal'], issuer=cfg.get('issuer'))
            try:
                found = vpw.read_claim(gh, spec, vpw.new_report(spec, True), accept_edited)
            except vgh.GitHubError as e:
                skipped[cfg['escrow_deal']] = f'its claim could not be read again (github {e.code})'
                continue
            entry.update(status='offered', issuer_id=funding['issuer_id'], issuer_handle=funding['issuer_handle'],
                         amount=price if price is not None else funding['amount'],
                         github_user_id=found['github_user_id'] if found['ok'] else None,
                         claim=found['claim'] if found['ok'] else None)
        book.state['payouts'][cfg['escrow_deal']] = entry
    book.save()
    return skipped


def run_payout_watch(env, out, *, client_factory=None, gh_client=None):
    refuse_unsafe_secret_event(env)                     # before the secret is read
    post = _bool_input(env, 'INPUT_POST_COMMENT', 'false')
    server = _server(env)
    ws = _workspace(env)
    rel = env.get('INPUT_WATCH_CONFIG') or ''
    _safe_relative(rel, 'watch-config')
    config = os.path.realpath(os.path.join(ws, rel))
    if not _inside(ws, config) or not os.path.isfile(config):
        raise ActionError('unsafe_path', 'watch-config is a file inside the workspace')
    try:
        entries = vpw.load_watch_config(config)
    except vpw.PayoutWatchError as e:
        raise ActionError(e.code, str(e)) from None
    raw = env.get('INPUT_VALUN_PROFILE_JSON')
    doc = decode_profile(raw)
    derived = _profile_secrets(doc)
    add_masks(derived, out)     # the raw input and the token are a workflow's secrets: the runner masks them already
    secret_values = [v for v in [raw, raw.strip()] + derived + [env.get('INPUT_GITHUB_TOKEN'), env.get('GITHUB_TOKEN')]
                     if isinstance(v, str) and v]
    runner_temp = env.get('RUNNER_TEMP') or None
    home = tempfile.mkdtemp(prefix='valun-home-', dir=runner_temp)
    saved_home = os.environ.get('VALUN_HOME')
    try:
        os.chmod(home, 0o700)
        prof_dir = os.path.join(home, 'profiles')
        os.makedirs(prof_dir, mode=0o700)
        path = os.path.join(prof_dir, 'default.json')
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            json.dump(doc, f)
        os.environ['VALUN_HOME'] = home
        gh = _gh_client(env, gh_client)
        if post and not getattr(gh, 'has_token', False):
            raise ActionError('no_token', 'post-comment needs github-token')
        c = client_factory(path, server) if client_factory else vc.Client(vc.FileStore(path), server)
        book_path = os.path.join(home, vpw.GH_PAYOUTS_FILE)
        try:
            issuers = vpw.open_issuer_clients(entries, server)
            skipped = seed_payout_book(c, gh, entries, book_path)
        except (vpw.PayoutWatchError, vc.ValunError) as e:
            raise ActionError(getattr(e, 'code', 'failed'), f'not started: {e}', 1) from None
        run = [e for e in entries if e['escrow_deal'] not in skipped]
        summary = vpw.run_payout_watch_cycle(c, gh, run, post_comments=post, book_path=book_path, issuer_clients=issuers)
        for escrow, why in sorted(skipped.items()):
            cfg = next(e for e in entries if e['escrow_deal'] == escrow)
            summary['entries'].append({'escrow_deal': escrow, 'repo': cfg['repo'], 'issue': cfg['issue'],
                                       'github_author': cfg['github_author'], 'status': 'failed', 'previous_status': None,
                                       'claim_code': None, 'claimant_id': None, 'deal_id': None, 'deal_status': None,
                                       'amount': None, 'reason': why, 'comment_url': None, 'comment_error': None,
                                       'issuer_consents': None})
            summary['counts']['failed'] = summary['counts'].get('failed', 0) + 1
        code = vpw.cycle_exit_code(summary)
    finally:
        if saved_home is None:
            os.environ.pop('VALUN_HOME', None)
        else:
            os.environ['VALUN_HOME'] = saved_home
        shutil.rmtree(home, ignore_errors=True)
    text = redact(json.dumps(summary, sort_keys=True, ensure_ascii=True), secret_values)
    lines = ['## Valun Action: payout-watch', '', redact(vpw.summary_line(summary), secret_values), '']
    rows = summary.get('entries') or []
    if rows:
        lines += ['| issue | GitHub user | status | deal |', '| --- | --- | --- | --- |']
        for r in rows:
            lines.append(f"| {vgh.md_code(r['repo'] + '#' + str(r['issue']), 120)} | {vgh.md_code(r['github_author'], 40)} | "
                         f"{vgh.md_code(r['status'] or 'github_error', 40)} | {vgh.md_code(r['deal_id'] or '-', 24)} |")
    lines += ['', 'On valun-testnet-1, Credits carry no real-money value.']
    write_outputs(env.get('GITHUB_OUTPUT'), {'ok': 'true' if code == 0 else 'false', 'mode': 'payout-watch',
                                             'summary-json': text})
    append_summary(env.get('GITHUB_STEP_SUMMARY'), '\n'.join(lines) + '\n', secret_values)
    print(redact(vpw.summary_line(summary), secret_values), file=out)
    return code


# ---------- entry point ----------
def main(env=None, out=None, **deps):
    env = os.environ if env is None else env
    out = out or sys.stdout
    mode = env.get('INPUT_MODE') or 'gate-pr'
    secret_values = [env.get('INPUT_GITHUB_TOKEN'), env.get('GITHUB_TOKEN')]
    try:
        if mode not in MODES:
            raise ActionError('bad_input', f"mode is one of {', '.join(MODES)}")
        if mode == 'gate-pr':
            return run_gate_pr(env, out, **{k: v for k, v in deps.items() if k in ('gh_client', 'valun_client')})
        if mode == 'audit-pr':
            return run_audit_pr(env, out, **{k: v for k, v in deps.items() if k in ('gh_client',)})
        if mode == 'verify-bundles':
            return run_verify_bundles(env, out)
        return run_payout_watch(env, out, **{k: v for k, v in deps.items() if k in ('gh_client', 'client_factory')})
    except ActionError as e:
        shown_mode = mode if mode in MODES else 'unknown'
        message = redact(f'{e.code}: {e}', [v for v in secret_values if v])
        print(f'::error::{command_text(f"valun {shown_mode}: {message}")}', file=out)
        try:
            write_outputs(env.get('GITHUB_OUTPUT'), {'ok': 'false', 'mode': shown_mode,
                                                     'summary-json': json.dumps({'error': e.code, 'message': message},
                                                                                sort_keys=True, ensure_ascii=True)})
            append_summary(env.get('GITHUB_STEP_SUMMARY'), f'## Valun Action: {shown_mode}\n\nRefused '
                                                           f'({vgh.md_code(e.code, 60)}): {vgh.md_code(message, 600)}\n')
        except (ActionError, OSError):
            pass
        return e.status


if __name__ == '__main__':
    sys.exit(main())
