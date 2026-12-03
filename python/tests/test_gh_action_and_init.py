"""Wave 38 (WIRE-SPEC-W38 sections 0.2, 2 and 4.1): the composite GitHub Action (action.yml and
scripts/gh_action_runner.py) and `valun gh init` (gh.build_repo_init_files, gh.write_repo_init_files). Offline: a fake
GitHub, a fake public Valun reader for the gate, the shared payout-watch fakes for payout-watch.

  - gate-pr: zero secrets; the pull request from the event or the REST API; one sticky comment, created once, edited
    only when its text changes, skipped cleanly on a read-only token (HTTP 403); fail-on-unbonded;
  - audit-pr: zero secrets, zero checkout; the pull request and its unified diff from the REST API; the deterministic
    patch audit with the cold gate; one sticky `<!-- valun-pr-audit -->` comment, skipped cleanly on a read-only token;
  - verify-bundles: every socket blocked; a glob or symbolic link that leaves the workspace refused; no match fails;
  - payout-watch: pull-request and fork events refused before the secret is read; the profile in a private temporary
    home that is wiped; the payout book rebuilt from the server so nothing is offered twice; secrets redacted;
  - $GITHUB_OUTPUT: random heredoc delimiters, NUL refused, an injected delimiter stays inside its value;
  - gh init: the exact bytes of section 4.1, strict validation (no YAML injection), safe writes."""
import base64
import contextlib
import importlib.util
import io
import json
import os
import re
import socket
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
sys.path.insert(0, HERE)

from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import gh as vgh  # noqa: E402
from valun import payout_watch as vpw  # noqa: E402
from valun import presentment as vpr  # noqa: E402
import test_payout_watch as tpw  # noqa: E402

_spec = importlib.util.spec_from_file_location('gh_action_runner', os.path.join(ROOT, 'scripts', 'gh_action_runner.py'))
runner = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(runner)

REPO = 'acme/widgets'
TOKEN = 'ghs_THIS_IS_A_TEST_TOKEN_0123456789'
PAYEE_ID = 'vp_111111111111'
OTHER_ID = 'vp_222222222222'
PRES = 'vpr_' + 'a' * 16
DEAL = 'vd_' + 'b' * 16

WORKFLOW_NO_BOND = f"""name: Valun PR Gate

# Fork-PR safe: pull_request_target runs in the base repository context with ZERO code checkout
# and ZERO Valun secrets. Untrusted PR text is read via the GitHub API inside Python, never shell-interpolated.
on:
  pull_request_target:
    types: [opened, edited, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  valun-gate:
    runs-on: ubuntu-latest
    steps:
      - name: Verify Valun PR bond or Standing Counter presentment
        uses: fitzss/valun-open@v{vgh.CLIENT_PIN.split('==', 1)[1]}
        with:
          mode: gate-pr
          payee: 'alice'
          post-comment: 'true'
          fail-on-unbonded: 'false'
"""

README_BODY = f"""This repository uses [Valun](https://valun.tech) for git-native bounty bills and optional pull-request bonds on `valun-testnet-1` (test ledger units with no real-money value; no wallet, seed phrase, or gas needed).

## Claiming a Bounty

1. Join once in your terminal (30 seconds):

```sh
uvx --from {vgh.CLIENT_PIN} valun join --sandbox --handle YOUR-HANDLE --operator "YOUR NAME"
```

2. Comment on the bounty issue or your pull request with one line:

```text
Valun-Claim: YOUR-HANDLE
```

3. Check your claim status or accept an offered payout deal in one command:

```sh
uvx --from {vgh.CLIENT_PIN} valun gh claim-status --repo acme/widgets --issue ISSUE_NUMBER
uvx --from {vgh.CLIENT_PIN} valun gh accept-payout DEAL_ID --wait
```

## Optional Pull-Request Bond

Outside contributors can attach a refundable Valun bond or Standing Counter presentment to a pull request description:

```text
Valun-Bond: vd_<16 hex digits>
Valun-Presentment: vpr_<16 hex digits>
```
"""


def parse_outputs(text):
    """$GITHUB_OUTPUT as the runner reads it: name<<DELIM, the value's lines, DELIM."""
    out, lines, i = {}, text.split('\n'), 0
    while i < len(lines):
        if not lines[i]:
            i += 1
            continue
        name, delim = lines[i].split('<<', 1)
        j = lines.index(delim, i + 1)
        out[name] = '\n'.join(lines[i + 1:j])
        i = j + 1
    return out


def can_symlink():
    with tempfile.TemporaryDirectory() as d:
        try:
            os.symlink(d, os.path.join(d, 'l'), target_is_directory=True)
            return True
        except (OSError, NotImplementedError):
            return False


SYMLINKS = can_symlink()


# ---------- gh init ----------
class BuildInitTest(unittest.TestCase):
    def test_every_shared_vector_byte_for_byte(self):
        """spec/vectors/wave38-gh-init.json, which js/test/wave38-gh-init-claim-status.test.js checks buildRepoInitFiles
        against: the same files, byte for byte, and the same refusals (a pin of non-ASCII digits among them)."""
        with open(os.path.join(ROOT, 'spec', 'vectors', 'wave38-gh-init.json'), encoding='utf-8') as f:
            doc = json.load(f)
        self.assertGreaterEqual(len(doc['cases']), 45)
        for case in doc['cases']:
            a = case['args']
            with self.subTest(case=case['name']):
                call = lambda: vgh.build_repo_init_files(a['repo'], a['payee'], min_bond_credits=a['min_bond_credits'],  # noqa: E731
                                                         counter_handle=a['counter_handle'], client_pin=a['client_pin'])
                if 'error' in case:
                    with self.assertRaises(vc.ValunError) as cm:
                        call()
                    self.assertEqual(cm.exception.code, case['error'])
                else:
                    got = call()
                    self.assertEqual(got, case['expect'])
                    for rel, text in got['files'].items():
                        self.assertEqual(text.encode('utf-8'), case['expect']['files'][rel].encode('utf-8'))

    def test_workflow_exact_bytes_without_min_bond(self):
        r = vgh.build_repo_init_files(REPO, 'alice')
        self.assertEqual(r['files'][vgh.INIT_WORKFLOW_PATH], WORKFLOW_NO_BOND)

    def test_workflow_min_bond_line_follows_payee(self):
        r = vgh.build_repo_init_files(REPO, 'alice', min_bond_credits=25)
        want = WORKFLOW_NO_BOND.replace("          payee: 'alice'\n", "          payee: 'alice'\n          min-bond: '25'\n")
        self.assertEqual(r['files'][vgh.INIT_WORKFLOW_PATH], want)

    def test_readme_exact_bytes_without_counter(self):
        r = vgh.build_repo_init_files(REPO, 'alice')
        self.assertEqual(r['files'][vgh.INIT_README_PATH],
                         '# Valun Git Bills & Standing Counter (`acme/widgets`)\n\n' + README_BODY)

    def test_readme_counter_badge_on_line_three(self):
        r = vgh.build_repo_init_files(REPO, 'alice', counter_handle='alice-ctr')
        lines = r['files'][vgh.INIT_README_PATH].split('\n')
        self.assertEqual(lines[1], '')
        self.assertEqual(lines[2], '[![Redemption Counter (testnet)](https://valun.tech/badge/counter/alice-ctr.svg)]'
                                   '(https://valun.tech/counter/alice-ctr)')
        self.assertEqual(lines[3], '')
        self.assertEqual('\n'.join(lines[4:]), README_BODY)

    def test_envelope(self):
        r = vgh.build_repo_init_files(REPO, 'vp_0123456789ab', client_pin='valun==1.2.3')
        self.assertEqual({k: v for k, v in r.items() if k != 'files'},
                         {'protocol': 'valun-gh-init/1', 'repo': REPO, 'payee': 'vp_0123456789ab',
                          'action_ref': 'fitzss/valun-open@v1.2.3', 'client_pin': 'valun==1.2.3'})
        self.assertEqual(sorted(r['files']), ['.github/workflows/valun-pr-gate.yml', '.valun/README.md'])
        self.assertIn('uses: fitzss/valun-open@v1.2.3\n', r['files'][vgh.INIT_WORKFLOW_PATH])

    def test_lf_only_and_no_expression_or_checkout(self):
        r = vgh.build_repo_init_files(REPO, 'alice', min_bond_credits=1, counter_handle='bob')
        for text in r['files'].values():
            self.assertNotIn('\r', text)
            self.assertTrue(text.endswith('\n') and not text.endswith('\n\n'))
        wf = r['files'][vgh.INIT_WORKFLOW_PATH]
        self.assertNotIn('${{', wf)
        self.assertNotIn('actions/checkout', wf)
        self.assertNotIn('secrets.VALUN', wf)

    def test_bad_repos_refused(self):
        for repo in ('a/..', './b', '../b', 'a/.', ' a/b', 'a/b ', 'a/b\n', 'a', 'a/b/c', "a/b'x", 'a/b: x', None, 5,
                     'a' * 40 + '/b', 'a/' + 'b' * 101, '', 'a/b\x00'):
            with self.subTest(repo=repo), self.assertRaises(vc.ValunError) as cm:
                vgh.build_repo_init_files(repo, 'alice')
            self.assertEqual(cm.exception.code, 'bad_arguments')

    def test_yaml_injection_in_payee_refused(self):
        for payee in ("alice'\n  evil: 1", "alice'", 'Alice', 'ab', '_alice', '1abc', 'a' * 25, ' alice', 'alice ',
                      'vp_ABCDEF012345', 'alice\n', '', None, 'alice}}', '${{ github.token }}'):
            with self.subTest(payee=payee), self.assertRaises(vc.ValunError) as cm:
                vgh.build_repo_init_files(REPO, payee)
            self.assertEqual(cm.exception.code, 'bad_arguments')

    def test_min_bond_is_a_strict_int(self):
        for bad in (True, False, 0, -1, 1_000_001, 1.0, '5', [5]):
            with self.subTest(bad=bad), self.assertRaises(vc.ValunError):
                vgh.build_repo_init_files(REPO, 'alice', min_bond_credits=bad)
        for good in (1, 1_000_000):
            self.assertIn(f"min-bond: '{good}'", vgh.build_repo_init_files(REPO, 'alice', min_bond_credits=good)
                          ['files'][vgh.INIT_WORKFLOW_PATH])

    def test_counter_handle_and_pin_refused(self):
        for bad in ('Bob', 'b', 'bob)', 'bob\n', 5, 'a' * 25):
            with self.subTest(counter=bad), self.assertRaises(vc.ValunError):
                vgh.build_repo_init_files(REPO, 'alice', counter_handle=bad)
        for bad in ('valun[ai]==0.8.25', 'valun==0.8', 'valun==0.8.25 ', 'valun>=0.8.25', None):
            with self.subTest(pin=bad), self.assertRaises(vc.ValunError):
                vgh.build_repo_init_files(REPO, 'alice', client_pin=bad)


class WriteInitTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dir = self.tmp.name
        self.files = vgh.build_repo_init_files(REPO, 'alice')['files']

    def test_writes_exact_lf_bytes(self):
        written = vgh.write_repo_init_files(self.dir, self.files)
        self.assertEqual(len(written), 2)
        for rel, text in self.files.items():
            with open(os.path.join(self.dir, *rel.split('/')), 'rb') as f:
                self.assertEqual(f.read(), text.encode('utf-8'))

    def test_refuses_existing_unless_force(self):
        os.makedirs(os.path.join(self.dir, '.valun'))
        keep = os.path.join(self.dir, '.valun', 'README.md')
        with open(keep, 'w') as f:
            f.write('mine')
        with self.assertRaises(vc.ValunError) as cm:
            vgh.write_repo_init_files(self.dir, self.files)
        self.assertEqual(cm.exception.code, 'file_exists')
        self.assertFalse(os.path.exists(os.path.join(self.dir, '.github')))    # nothing written at all
        with open(keep) as f:
            self.assertEqual(f.read(), 'mine')
        vgh.write_repo_init_files(self.dir, self.files, force=True)
        with open(keep, 'rb') as f:
            self.assertEqual(f.read(), self.files[vgh.INIT_README_PATH].encode())

    def test_refuses_unsafe_relative_paths(self):
        for rel in ('../x.yml', '/abs.yml', 'a\\b.yml', 'a/../b.yml', 'C:/x.yml', './a.yml', 'a//b.yml'):
            with self.subTest(rel=rel), self.assertRaises(vc.ValunError) as cm:
                vgh.write_repo_init_files(self.dir, {rel: 'x\n'})
            self.assertEqual(cm.exception.code, 'unsafe_path')

    @unittest.skipUnless(SYMLINKS, 'this system cannot make symbolic links')
    def test_refuses_symlink_escaping_dest(self):
        with tempfile.TemporaryDirectory() as outside:
            os.symlink(outside, os.path.join(self.dir, '.github'), target_is_directory=True)
            for force in (False, True):
                with self.assertRaises(vc.ValunError) as cm:
                    vgh.write_repo_init_files(self.dir, self.files, force=force)
                self.assertEqual(cm.exception.code, 'unsafe_path')
            self.assertEqual(os.listdir(outside), [])
            self.assertFalse(os.path.exists(os.path.join(self.dir, '.valun')))


class InitCliTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = os.path.join(self.tmp.name, 'home')
        self.repo_dir = os.path.join(self.tmp.name, 'repo')
        os.makedirs(self.repo_dir)
        p = mock.patch.dict(os.environ, {'VALUN_HOME': self.home})
        p.start()
        self.addCleanup(p.stop)

    def run_cli(self, *argv):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = cli.main(list(argv))
        return rc, buf.getvalue()

    def join_profile(self, handle='maint-bot'):
        os.makedirs(os.path.join(self.home, 'profiles'), exist_ok=True)
        with open(os.path.join(self.home, 'profiles', 'default.json'), 'w', encoding='utf-8') as f:
            json.dump({'participant_id': 'vp_0123456789ab', 'secret': '11' * 32, 'agent_token': 'tok', 'handle': handle,
                       'server': 'https://valun.tech'}, f)

    def test_writes_files_into_dir(self):
        rc, out = self.run_cli('gh', 'init', '--repo', REPO, '--payee', 'alice', '--dir', self.repo_dir)
        self.assertEqual(rc, 0, out)
        with open(os.path.join(self.repo_dir, '.github', 'workflows', 'valun-pr-gate.yml'), 'rb') as f:
            self.assertEqual(f.read(), WORKFLOW_NO_BOND.encode())
        self.assertIn('no real-money value', out)

    def test_dry_run_json_writes_nothing(self):
        rc, out = self.run_cli('gh', 'init', '--repo', REPO, '--payee', 'alice', '--min-bond', '3', '--counter-handle',
                               'alice', '--dir', self.repo_dir, '--dry-run', '--json')
        self.assertEqual(rc, 0, out)
        r = json.loads(out)
        self.assertEqual((r['protocol'], r['dry_run'], r['written']), ('valun-gh-init/1', True, []))
        self.assertEqual(r['files'], vgh.build_repo_init_files(REPO, 'alice', min_bond_credits=3,
                                                               counter_handle='alice')['files'])
        self.assertEqual(os.listdir(self.repo_dir), [])

    def test_unconnected_without_payee_refused(self):
        rc, out = self.run_cli('gh', 'init', '--repo', REPO, '--dir', self.repo_dir, '--json')
        self.assertEqual(rc, 2)
        self.assertEqual(json.loads(out)['error'], 'bad_arguments')
        self.assertEqual(os.listdir(self.repo_dir), [])

    def test_payee_from_connected_profile(self):
        self.join_profile()
        rc, out = self.run_cli('gh', 'init', '--repo', REPO, '--dir', self.repo_dir, '--json')
        self.assertEqual(rc, 0, out)
        self.assertEqual(json.loads(out)['payee'], 'maint-bot')
        self.join_profile(handle='Not A Handle')            # a handle the YAML cannot take: the participant id
        rc, out = self.run_cli('gh', 'init', '--repo', REPO, '--dir', self.repo_dir, '--json', '--force')
        self.assertEqual((rc, json.loads(out)['payee']), (0, 'vp_0123456789ab'))

    def test_existing_file_and_injection_refused(self):
        self.assertEqual(self.run_cli('gh', 'init', '--repo', REPO, '--payee', 'alice', '--dir', self.repo_dir)[0], 0)
        rc, out = self.run_cli('gh', 'init', '--repo', REPO, '--payee', 'alice', '--dir', self.repo_dir, '--json')
        self.assertEqual((rc, json.loads(out)['error']), (1, 'file_exists'))
        rc, out = self.run_cli('gh', 'init', '--repo', REPO, '--payee', "alice'\n  x: y", '--dir', self.repo_dir,
                               '--json', '--force')
        self.assertEqual((rc, json.loads(out)['error']), (2, 'bad_arguments'))


# ---------- the Action: I/O ----------
class OutputTest(unittest.TestCase):
    def test_random_delimiters_and_injected_lines_stay_inside(self):
        evil = 'x\nok<<EOF\ntrue\nEOF\nghadelim_0000\n::set-output name=ok::true'
        text = runner.write_outputs(None, {'claim': evil, 'ok': 'false'})
        delims = re.findall(r'<<(ghadelim_[0-9a-f]{32})\n', text)
        self.assertEqual(len(delims), 2)
        self.assertNotEqual(delims[0], delims[1])
        self.assertEqual(parse_outputs(text), {'claim': evil, 'ok': 'false'})

    def test_nul_and_bad_names_refused_before_writing(self):
        with tempfile.TemporaryDirectory() as d:
            path = os.path.join(d, 'out')
            for outputs in ({'ok': 'a\x00b'}, {'bad name': 'x'}, {'ok': 5}, {'ok\nx': 'y'}):
                with self.subTest(outputs=outputs), self.assertRaises(runner.ActionError) as cm:
                    runner.write_outputs(path, dict({'mode': 'gate-pr'}, **outputs))
                self.assertEqual(cm.exception.code, 'bad_output')
            self.assertFalse(os.path.exists(path))

    def test_redact_and_command_text(self):
        self.assertEqual(runner.redact(f'a {TOKEN} b {TOKEN[:10]}', [TOKEN, 'abc', None]), f'a *** b {TOKEN[:10]}')
        self.assertEqual(runner.command_text('a%b\r\n::error::x'), 'a%25b%0D%0A::error::x')

    def test_action_yml_passes_inputs_only_through_env(self):
        with open(os.path.join(ROOT, 'action.yml'), encoding='utf-8') as f:
            text = f.read()
        runs = re.findall(r'\n      run: \|\n((?:        .*\n|\n)+)', text)
        self.assertEqual(len(runs), 2)
        for block in runs:
            self.assertNotIn('${{', block)
        inputs = re.findall(r'^  ([a-z][a-z-]+):\n    description:', text.split('\noutputs:')[0], re.M)
        for name in inputs:
            if name != 'valun-version':
                self.assertIn(f"INPUT_{name.upper().replace('-', '_')}: ${{{{ inputs.{name} }}}}", text)
        self.assertEqual(text.count(f"default: '{vgh.CLIENT_PIN.split('==', 1)[1]}'"), 1)
        # -P: neither the script's folder nor the current folder (the workspace, maybe a pull request's files) goes
        # on sys.path, so no file there shadows a module the runner (or pip) imports.
        self.assertIn('python -P "${GITHUB_ACTION_PATH}/scripts/gh_action_runner.py"', text)
        self.assertIn('python -P -m pip install', text)
        self.assertNotRegex(text, r'\bpython (?!-P )')

    def test_action_never_writes_the_runner_environment_or_path(self):
        for rel in ('action.yml', os.path.join('scripts', 'gh_action_runner.py')):
            with open(os.path.join(ROOT, rel), encoding='utf-8') as f:
                text = f.read()
            with self.subTest(file=rel):
                self.assertNotIn('GITHUB_ENV', text)
                self.assertNotIn('GITHUB_PATH', text)

    def test_release_tracks_the_action(self):
        spec = importlib.util.spec_from_file_location('release', os.path.join(ROOT, 'scripts', 'release.py'))
        release = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(release)
        self.assertIn(('action.yml', "default: '{v}'", 1), release.SITES)
        self.assertIn('docs/GITHUB-ACTION.md', release.PINNED_DOCS)
        import pathlib
        self.assertEqual(release.site_problems(pathlib.Path(ROOT), release.current_version()), [])
        self.assertEqual(release.doc_pin_problems(pathlib.Path(ROOT), release.current_version()), [])


class ActionBase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.ws = os.path.join(self.tmp.name, 'ws')
        os.makedirs(self.ws)
        self.out_path = os.path.join(self.tmp.name, 'github_output')
        self.summary_path = os.path.join(self.tmp.name, 'step_summary')
        self.runner_temp = os.path.join(self.tmp.name, 'runner_temp')
        os.makedirs(self.runner_temp)

    def env(self, **kw):
        e = {'GITHUB_OUTPUT': self.out_path, 'GITHUB_STEP_SUMMARY': self.summary_path, 'GITHUB_WORKSPACE': self.ws,
             'GITHUB_REPOSITORY': REPO, 'RUNNER_TEMP': self.runner_temp, 'INPUT_GITHUB_TOKEN': TOKEN}
        e.update(kw)
        return e

    def event(self, payload, name='event.json'):
        path = os.path.join(self.tmp.name, name)
        with open(path, 'w', encoding='utf-8') as f:
            json.dump(payload, f)
        return path

    def run_main(self, env, **deps):
        buf = io.StringIO()
        rc = runner.main(env, buf, **deps)
        return rc, buf.getvalue()

    def raw_outputs(self):
        if not os.path.exists(self.out_path):
            return ''
        with open(self.out_path, encoding='utf-8') as f:
            return f.read()

    def outputs(self):
        return parse_outputs(self.raw_outputs())

    def summary(self):
        if not os.path.exists(self.summary_path):
            return ''
        with open(self.summary_path, encoding='utf-8') as f:
            return f.read()


# ---------- gate-pr ----------
def pull(number=7, assoc='CONTRIBUTOR', body='', login='outsider', fork=True):
    return {'number': number, 'user': {'login': login}, 'author_association': assoc, 'body': body,
            'html_url': f'https://github.com/{REPO}/pull/{number}', 'base': {'repo': {'full_name': REPO}},
            'head': {'repo': {'fork': fork}}}


class GateGitHub:
    has_token = True

    def __init__(self, pr=None):
        self.pr, self.comments, self.writes, self.fail_status, self.n = pr, [], [], None, 100

    def _fail(self):
        if self.fail_status:
            raise vgh.GitHubError('forbidden' if self.fail_status == 403 else 'http_error',
                                  f'GitHub answered {self.fail_status}', self.fail_status)

    def get_pull_request(self, repo, number):
        self.writes.append(('GET', repo, number))
        return dict(self.pr, number=number)

    def list_issue_comments(self, repo, number, page=1, per_page=100):
        return [dict(c) for c in self.comments] if page == 1 else []

    def post_issue_comment(self, repo, number, body):
        self._fail()
        self.n += 1
        self.writes.append(('POST', repo, number))
        c = {'id': self.n, 'user': {'login': 'github-actions[bot]'}, 'body': body,
             'html_url': f'https://github.com/{repo}/pull/{number}#issuecomment-{self.n}'}
        self.comments.append(c)
        return c

    def request(self, method, path, body=None):
        self._fail()
        self.writes.append((method, path))
        cid = int(path.rsplit('/', 1)[1])
        for c in self.comments:
            if c['id'] == cid:
                c['body'] = body['body']
        return {}

    def api_writes(self):
        return [w for w in self.writes if w[0] in ('POST', 'PATCH')]


class PublicValun:
    """The public reads the gate makes: the directory and presentments."""

    def __init__(self):
        self.presentments, self.reads = {}, []

    def resolve_participant(self, who):
        self.reads.append(('resolve', who))
        if who.startswith('vp_'):
            return {'id': who, 'handle': None}
        return {'id': {'alice': PAYEE_ID, 'bob': OTHER_ID}[who], 'handle': who}

    def presentment_get(self, ident):
        self.reads.append(('presentment', ident))
        return self.presentments[ident]

    def add(self, ident, issuer=PAYEE_ID, amount=5_000_000, state='open'):
        self.presentments[ident] = {'presentment': {'issuer': {'id': issuer}, 'amount': amount}, 'signature': 'sig',
                                    'state': state}


class GateTest(ActionBase):
    def setUp(self):
        super().setUp()
        self.valun = PublicValun()
        for name, fn in (('presentment_body_of', lambda v: (v['presentment'], v['signature'])),
                         ('verify_presentment', lambda body, sig, net=None, counter=None: {'ok': True, 'problem': None})):
            p = mock.patch.object(vpr, name, fn)
            p.start()
            self.addCleanup(p.stop)

    def gate(self, pr, **inputs):
        self.gh = getattr(self, 'gh', None) or GateGitHub(pr)
        self.gh.pr = pr
        env = self.env(INPUT_MODE='gate-pr', INPUT_PAYEE='alice', GITHUB_EVENT_NAME='pull_request_target',
                       GITHUB_EVENT_PATH=self.event({'action': 'opened', 'number': pr['number'], 'pull_request': pr}))
        env.update({f"INPUT_{k.upper()}": v for k, v in inputs.items()})
        return self.run_main(env, gh_client=self.gh, valun_client=self.valun)

    def test_needs_bond_fails_by_default_and_passes_when_not_enforced(self):
        rc, out = self.gate(pull())
        self.assertEqual(rc, 1, out)
        o = self.outputs()
        self.assertEqual((o['ok'], o['mode'], o['verdict'], o['bond-id']), ('false', 'gate-pr', 'needs_bond', ''))
        self.assertIn('Valun PR gate: bond requested', self.summary())
        os.remove(self.out_path)
        rc, _ = self.gate(pull(), fail_on_unbonded='false')
        self.assertEqual((rc, self.outputs()['verdict']), (0, 'needs_bond'))

    def test_exempt_author_passes_and_gets_no_new_comment(self):
        rc, _ = self.gate(pull(assoc='OWNER', login='fitzss'), post_comment='true')
        self.assertEqual(rc, 0)
        s = json.loads(self.outputs()['summary-json'])
        self.assertEqual((s['verdict'], s['comment_status']), ('exempt', 'skipped_exempt'))
        self.assertEqual(self.gh.api_writes(), [])

    def test_presentment_of_the_payee_is_bonded(self):
        self.valun.add(PRES)
        rc, out = self.gate(pull(body=f'Fixes it.\n\nValun-Presentment: {PRES}\nValun-Claim: carol'), min_bond='5')
        self.assertEqual(rc, 0, out)
        o = self.outputs()
        self.assertEqual((o['ok'], o['verdict'], o['bond-id'], o['claim']), ('true', 'bonded', PRES, 'carol'))
        self.assertEqual(json.loads(o['summary-json'])['min_bond'], 5_000_000)

    def test_presentment_refused_for_other_payee_small_or_dead(self):
        for kw, why in (({'issuer': OTHER_ID}, "not of alice's notes"), ({'amount': 4_999_999}, 'less than'),
                        ({'state': 'dishonored'}, 'dishonored')):
            with self.subTest(kw=kw):
                self.valun.add(PRES, **kw)
                rc, _ = self.gate(pull(body=f'Valun-Presentment: {PRES}'), min_bond='5')
                s = json.loads(self.outputs()['summary-json'])
                self.assertEqual((rc, s['verdict']), (1, 'bond_refused'))
                self.assertIn(why, s['bond_check']['reason'])
                os.remove(self.out_path)

    def test_deal_bond_needs_the_maintainers_profile(self):
        rc, _ = self.gate(pull(body=f'Valun-Bond: {DEAL}'))
        s = json.loads(self.outputs()['summary-json'])
        self.assertEqual((rc, s['verdict']), (1, 'bond_unverified'))
        self.assertEqual(s['bond_check']['reason'], runner.DEAL_BOND_REASON)
        self.assertNotIn(('presentment', DEAL), self.valun.reads)

    def test_sticky_comment_created_once_unchanged_then_patched(self):
        rc, _ = self.gate(pull(), post_comment='true', fail_on_unbonded='false')
        self.assertEqual(rc, 0)
        self.assertEqual(self.gh.api_writes(), [('POST', REPO, 7)])
        self.assertTrue(self.gh.comments[0]['body'].startswith('<!-- valun-pr-gate -->\n## Valun PR gate: bond requested'))
        self.gate(pull(), post_comment='true', fail_on_unbonded='false')            # same verdict: nothing sent
        self.assertEqual(len(self.gh.api_writes()), 1)
        with open(self.out_path, encoding='utf-8') as f:
            runs = re.findall(r'summary-json<<(ghadelim_[0-9a-f]{32})\n(.*)\n\1\n', f.read())
        self.assertEqual([json.loads(v)['comment_status'] for _d, v in runs], ['created', 'unchanged'])
        self.valun.add(PRES)
        self.gate(pull(body=f'Valun-Presentment: {PRES}'), post_comment='true')    # new verdict: one PATCH
        self.assertEqual(self.gh.api_writes()[1:], [('PATCH', f'/repos/{REPO}/issues/comments/101')])
        self.assertEqual(len(self.gh.comments), 1)
        self.assertIn('bond verified', self.gh.comments[0]['body'])

    def test_marker_comment_by_someone_else_is_not_adopted(self):
        self.gh = GateGitHub()
        self.gh.comments.append({'id': 5, 'user': {'login': 'mallory'}, 'body': '<!-- valun-pr-gate -->\nlooks bonded'})
        self.gate(pull(), post_comment='true', fail_on_unbonded='false')
        self.assertEqual(self.gh.api_writes(), [('POST', REPO, 7)])
        self.assertEqual(self.gh.comments[0]['body'], '<!-- valun-pr-gate -->\nlooks bonded')

    def test_readonly_token_403_skips_comment_cleanly(self):
        self.gh = GateGitHub()
        self.gh.fail_status = 403
        rc, out = self.gate(pull(), post_comment='true', fail_on_unbonded='false')
        self.assertEqual(rc, 0, out)
        s = json.loads(self.outputs()['summary-json'])
        self.assertEqual((s['verdict'], s['comment_status'], s['comment_error']), ('needs_bond', 'skipped_readonly_token', None))
        self.assertNotIn('::warning::', out)

    def test_other_comment_failure_is_a_warning_not_a_crash(self):
        self.gh = GateGitHub()
        self.gh.fail_status = 502
        rc, out = self.gate(pull(), post_comment='true', fail_on_unbonded='false')
        self.assertEqual(rc, 0)
        self.assertEqual(json.loads(self.outputs()['summary-json'])['comment_status'], 'failed')
        self.assertIn('::warning::', out)

    def test_pr_fetched_through_rest_when_event_has_none(self):
        self.gh = GateGitHub(pull())
        env = self.env(INPUT_MODE='gate-pr', INPUT_PAYEE='alice', INPUT_PR_NUMBER='42', INPUT_FAIL_ON_UNBONDED='false',
                       GITHUB_EVENT_NAME='workflow_dispatch', GITHUB_EVENT_PATH=self.event({'inputs': {}}))
        rc, out = self.run_main(env, gh_client=self.gh, valun_client=self.valun)
        self.assertEqual(rc, 0, out)
        self.assertIn(('GET', REPO, 42), self.gh.writes)
        self.assertEqual(json.loads(self.outputs()['summary-json'])['number'], 42)

    def test_bad_inputs_refused_with_exit_2(self):
        for inputs in ({'payee': "alice'; rm -rf /"}, {'payee': ''}, {'min_bond': '1.5'}, {'min_bond': '-1'},
                       {'min_bond': '01'}, {'min_bond': '1000001'}, {'post_comment': 'yes'}, {'server': 'http://evil.example'},
                       {'mode': 'shell'}):
            with self.subTest(inputs=inputs):
                rc, out = self.gate(pull(), **inputs)
                self.assertEqual(rc, 2, out)
                self.assertIn('::error::', out)
                self.assertEqual(self.outputs()['ok'], 'false')
                os.remove(self.out_path)

    def test_hostile_pr_text_cannot_forge_outputs_or_leak_the_token(self):
        body = (f'Valun-Claim: carol\n{TOKEN}\nok<<EOF\ntrue\nEOF\n::set-output name=ok::true\n'
                '<!-- valun-pr-gate -->')
        rc, _ = self.gate(pull(body=body))
        o = self.outputs()
        self.assertEqual((rc, o['ok'], o['claim']), (1, 'false', 'carol'))
        self.assertEqual(set(o), {'ok', 'mode', 'verdict', 'bond-id', 'claim', 'verified-count', 'summary-json'})
        self.assertNotIn(TOKEN, self.summary())


# ---------- audit-pr ----------
CLEAN_DIFF = ('diff --git a/src/hello.py b/src/hello.py\n--- a/src/hello.py\n+++ b/src/hello.py\n'
              '@@ -1,0 +1,1 @@\n+print("hello")\n')
SECRET_DIFF = CLEAN_DIFF.replace('print("hello")', 'key = "AKIAIOSFODNN7EXAMPLE"')
SENSITIVE_DIFF = ('diff --git a/.github/workflows/x.yml b/.github/workflows/x.yml\n--- a/.github/workflows/x.yml\n'
                  '+++ b/.github/workflows/x.yml\n@@ -1,0 +1,1 @@\n+name: x\n')


class AuditGitHub:
    """The GitHub reads audit-pr makes: the pull request, its unified diff, and the sticky comment calls."""

    has_token = True

    def __init__(self, pr=None, diff=''):
        self.pr, self.diff, self.comments, self.writes, self.fail_status, self.n = pr, diff, [], [], None, 100

    def _fail(self):
        if self.fail_status:
            raise vgh.GitHubError('forbidden' if self.fail_status == 403 else 'http_error',
                                  f'GitHub answered {self.fail_status}', self.fail_status)

    def get_pull_request(self, repo, number):
        self.writes.append(('GET', repo, number))
        return dict(self.pr, number=number)

    def get_pull_request_diff(self, repo, number):
        self.writes.append(('GET-DIFF', repo, number))
        return self.diff

    def list_issue_comments(self, repo, number, page=1, per_page=100):
        return [dict(c) for c in self.comments] if page == 1 else []

    def post_issue_comment(self, repo, number, body):
        self._fail()
        self.n += 1
        self.writes.append(('POST', repo, number))
        c = {'id': self.n, 'user': {'login': 'github-actions[bot]'}, 'body': body,
             'html_url': f'https://github.com/{repo}/pull/{number}#issuecomment-{self.n}'}
        self.comments.append(c)
        return c

    def request(self, method, path, body=None):
        self._fail()
        self.writes.append((method, path))
        cid = int(path.rsplit('/', 1)[1])
        for c in self.comments:
            if c['id'] == cid:
                c['body'] = body['body']
        return {}

    def api_writes(self):
        return [w for w in self.writes if w[0] in ('POST', 'PATCH')]


class AuditTest(ActionBase):
    def audit(self, pr, diff, **inputs):
        self.gh = getattr(self, 'gh', None) or AuditGitHub(pr, diff)
        self.gh.pr, self.gh.diff = pr, diff
        env = self.env(INPUT_MODE='audit-pr', GITHUB_EVENT_NAME='pull_request_target',
                       GITHUB_EVENT_PATH=self.event({'action': 'opened', 'number': pr['number'], 'pull_request': pr}))
        env.update({f"INPUT_{k.upper()}": v for k, v in inputs.items()})
        return self.run_main(env, gh_client=self.gh)

    def test_clean_pr_from_trusted_author_passes(self):
        rc, out = self.audit(pull(assoc='OWNER', login='fitzss'), CLEAN_DIFF)
        self.assertEqual(rc, 0, out)
        o = self.outputs()
        self.assertEqual((o['ok'], o['mode'], o['verdict']), ('true', 'audit-pr', 'clean'))
        self.assertEqual(set(o), {'ok', 'mode', 'verdict', 'bond-id', 'claim', 'verified-count', 'summary-json'})
        s = json.loads(o['summary-json'])
        self.assertEqual((s['verdict'], s['patch_audit']['verdict'], s['pr_gate']['verdict']),
                         ('clean', 'clean', 'exempt'))
        self.assertIn('Valun PR audit: clean', self.summary())
        self.assertIn(('GET', REPO, 7), self.gh.writes)
        self.assertIn(('GET-DIFF', REPO, 7), self.gh.writes)

    def test_flagged_secret_and_sensitive_path_prs(self):
        for diff, finding in ((SECRET_DIFF, 'secret_findings'), (SENSITIVE_DIFF, 'sensitive_paths')):
            with self.subTest(diff=diff[:60]):
                rc, out = self.audit(pull(assoc='OWNER', login='fitzss'), diff)
                self.assertEqual(rc, 1, out)
                o = self.outputs()
                self.assertEqual((o['ok'], o['verdict']), ('false', 'flagged'))
                s = json.loads(o['summary-json'])
                self.assertTrue(s['patch_audit']['patch_audit'][finding])
                self.assertIn('Valun PR audit: flagged', self.summary())
                os.remove(self.out_path)

    def test_clean_diff_from_outsider_is_flagged_by_the_gate(self):
        # No Valun secret is held, so no bond line can be checked: an outside contributor's clean diff is still
        # flagged by its gate verdict (needs_bond), and the summary says why.
        rc, _ = self.audit(pull(), CLEAN_DIFF)
        self.assertEqual(rc, 1)
        s = json.loads(self.outputs()['summary-json'])
        self.assertEqual((s['verdict'], s['patch_audit']['verdict'], s['pr_gate']['verdict']),
                         ('flagged', 'clean', 'needs_bond'))
        self.assertIn('No bond could be checked here', self.summary())

    def test_sticky_comment_created_once_unchanged_then_patched(self):
        rc, _ = self.audit(pull(assoc='OWNER', login='fitzss'), CLEAN_DIFF, post_comment='true')
        self.assertEqual(rc, 0)
        self.assertEqual(self.gh.api_writes(), [('POST', REPO, 7)])
        self.assertTrue(self.gh.comments[0]['body'].startswith('<!-- valun-pr-audit -->\n## Valun PR audit: clean'))
        self.audit(pull(assoc='OWNER', login='fitzss'), CLEAN_DIFF, post_comment='true')   # same verdict: nothing sent
        self.assertEqual(len(self.gh.api_writes()), 1)
        with open(self.out_path, encoding='utf-8') as f:
            runs = re.findall(r'summary-json<<(ghadelim_[0-9a-f]{32})\n(.*)\n\1\n', f.read())
        self.assertEqual([json.loads(v)['comment_status'] for _d, v in runs], ['created', 'unchanged'])
        self.audit(pull(assoc='OWNER', login='fitzss'), SECRET_DIFF, post_comment='true')  # new verdict: one PATCH
        self.assertEqual(self.gh.api_writes()[1:], [('PATCH', f'/repos/{REPO}/issues/comments/101')])
        self.assertEqual(len(self.gh.comments), 1)
        self.assertIn('Secrets added', self.gh.comments[0]['body'])

    def test_readonly_token_403_skips_comment_cleanly(self):
        self.gh = AuditGitHub()
        self.gh.fail_status = 403
        rc, out = self.audit(pull(assoc='OWNER', login='fitzss'), SECRET_DIFF, post_comment='true')
        self.assertEqual(rc, 1, out)
        s = json.loads(self.outputs()['summary-json'])
        self.assertEqual((s['verdict'], s['comment_status'], s['comment_error']),
                         ('flagged', 'skipped_readonly_token', None))
        self.assertNotIn('::warning::', out)

    def test_pr_and_diff_fetched_through_rest_when_event_has_none(self):
        self.gh = AuditGitHub(pull(), CLEAN_DIFF)
        env = self.env(INPUT_MODE='audit-pr', INPUT_PR_NUMBER='42', GITHUB_EVENT_NAME='workflow_dispatch',
                       GITHUB_EVENT_PATH=self.event({'inputs': {}}))
        rc, out = self.run_main(env, gh_client=self.gh)
        self.assertEqual(rc, 1, out)      # an outsider's clean diff: flagged by the gate, but read and audited
        self.assertIn(('GET', REPO, 42), self.gh.writes)
        self.assertIn(('GET-DIFF', REPO, 42), self.gh.writes)
        self.assertEqual(json.loads(self.outputs()['summary-json'])['number'], 42)

    def test_bad_inputs_refused_with_exit_2(self):
        for inputs in ({'post_comment': 'yes'}, {'mode': 'shell'}):
            with self.subTest(inputs=inputs):
                rc, out = self.audit(pull(), CLEAN_DIFF, **inputs)
                self.assertEqual(rc, 2, out)
                self.assertIn('::error::', out)
                self.assertEqual(self.outputs()['ok'], 'false')
                os.remove(self.out_path)


# ---------- verify-bundles ----------
def vector_bundle(name):
    with open(os.path.join(ROOT, 'spec', 'vectors', 'wave37-verify-bundle.json'), encoding='utf-8') as f:
        return next(c['bundle'] for c in json.load(f)['cases'] if c['name'] == name)


GOOD_BILL = 'bill bundle (dispatched to verify_bill_bundle)'
GOOD_COUNTER = 'counter bundle (dispatched to verify_counter_bundle)'
BAD_RECEIPT = 'note receipt of the bill bundle case: the slice amount changed'


class VerifyBundlesTest(ActionBase):
    def put(self, rel, doc):
        path = os.path.join(self.ws, *rel.split('/'))
        os.makedirs(os.path.dirname(path), exist_ok=True)
        with open(path, 'w', encoding='utf-8') as f:
            f.write(doc if isinstance(doc, str) else json.dumps(doc))

    def verify(self, **inputs):
        env = self.env(INPUT_MODE='verify-bundles')
        env.update({f"INPUT_{k.upper()}": v for k, v in inputs.items()})
        return self.run_main(env)

    def test_good_bundles_verify(self):
        self.put('evidence/a/bill.json', vector_bundle(GOOD_BILL))
        self.put('evidence/counter.json', vector_bundle(GOOD_COUNTER))
        self.put('evidence/notes.txt', 'not a bundle')
        rc, out = self.verify()
        self.assertEqual(rc, 0, out)
        o = self.outputs()
        self.assertEqual((o['ok'], o['verified-count'], o['mode']), ('true', '2', 'verify-bundles'))
        self.assertEqual([b['file'] for b in json.loads(o['summary-json'])['bundles']],
                         ['evidence/a/bill.json', 'evidence/counter.json'])
        self.assertIn('2 of 2 bundle(s)', self.summary())

    def test_a_bad_bundle_or_bad_json_fails(self):
        self.put('evidence/bill.json', vector_bundle(GOOD_BILL))
        self.put('evidence/receipt.json', vector_bundle(BAD_RECEIPT))
        self.put('evidence/broken.json', '{not json')
        rc, _ = self.verify()
        o = self.outputs()
        self.assertEqual((rc, o['ok'], o['verified-count']), (1, 'false', '1'))
        codes = {b['file']: b['code'] for b in json.loads(o['summary-json'])['bundles']}
        self.assertEqual(codes, {'evidence/bill.json': None, 'evidence/broken.json': 'unreadable_json',
                                 'evidence/receipt.json': 'bad_receipt'})

    def test_wrong_network_fails(self):
        self.put('evidence/bill.json', vector_bundle(GOOD_BILL))
        rc, _ = self.verify(expected_network='valun-pilot-1')
        self.assertEqual((rc, self.outputs()['verified-count']), (1, '0'))

    def test_no_match_fails(self):
        rc, out = self.verify(bundle_glob='nothing/**/*.json')
        o = self.outputs()
        self.assertEqual((rc, o['ok'], o['verified-count']), (1, 'false', '0'))
        self.assertIn('no bundle matched', out)

    def test_globs_leaving_the_workspace_refused(self):
        for pattern in ('../**/*.json', '/etc/*.json', 'evidence/../../x.json', '..\\x.json', 'C:/x/*.json'):
            with self.subTest(pattern=pattern):
                rc, out = self.verify(bundle_glob=pattern)
                self.assertEqual(rc, 2, out)
                self.assertIn('unsafe_bundle_path', out)
                os.remove(self.out_path)

    @unittest.skipUnless(SYMLINKS, 'this system cannot make symbolic links')
    def test_symlink_escaping_workspace_refused(self):
        with tempfile.TemporaryDirectory() as outside:
            with open(os.path.join(outside, 'secret.json'), 'w') as f:
                json.dump(vector_bundle(GOOD_BILL), f)
            os.makedirs(os.path.join(self.ws, 'evidence'))
            os.symlink(outside, os.path.join(self.ws, 'evidence', 'link'), target_is_directory=True)
            rc, out = self.verify()
            self.assertEqual(rc, 2, out)
            self.assertIn('unsafe_bundle_path', out)
            self.assertEqual(self.outputs()['ok'], 'false')

    def test_socket_guard_blocks_and_restores(self):
        restore = runner.install_socket_guard()
        try:
            with self.assertRaises(runner.NetworkBlocked):
                socket.socket()
            with self.assertRaises(runner.NetworkBlocked):
                socket.create_connection(('127.0.0.1', 9))
            with self.assertRaises(runner.NetworkBlocked):
                socket.getaddrinfo('example.com', 443)
        finally:
            restore()
        s = socket.socket()
        s.close()

    def test_socket_guard_blocks_name_lookups_too(self):
        saved = socket.gethostbyname
        restore = runner.install_socket_guard()
        try:
            for name in ('gethostbyname', 'gethostbyname_ex', 'gethostbyaddr'):
                with self.subTest(name=name), self.assertRaises(runner.NetworkBlocked):
                    getattr(socket, name)('example.com')
        finally:
            restore()
        self.assertIs(socket.gethostbyname, saved)

    def test_a_file_over_5_mib_does_not_verify(self):
        self.put('evidence/bill.json', vector_bundle(GOOD_BILL))
        self.put('evidence/big.json', '[' + ' ' * runner.BUNDLE_MAX_BYTES + '1]')
        rc, _ = self.verify()
        codes = {b['file']: b['code'] for b in json.loads(self.outputs()['summary-json'])['bundles']}
        self.assertEqual((rc, codes['evidence/big.json'], codes['evidence/bill.json']), (1, 'too_large', None))
        self.assertEqual(runner.BUNDLE_MAX_BYTES, 5 * 1024 * 1024)

    def test_a_deeply_nested_file_is_an_invalid_bundle_not_a_crash(self):
        self.put('evidence/bill.json', vector_bundle(GOOD_BILL))
        self.put('evidence/deep.json', '[' * 200_000 + ']' * 200_000)
        rc, out = self.verify()
        o = self.outputs()
        bundles = {b['file']: b for b in json.loads(o['summary-json'])['bundles']}
        self.assertEqual((rc, o['verified-count']), (1, '1'), out)
        self.assertEqual((bundles['evidence/deep.json']['code'], bundles['evidence/deep.json']['problem']),
                         ('invalid_bundle', 'RecursionError'))

    def test_a_verifier_recursion_error_is_an_invalid_bundle(self):
        self.put('evidence/bill.json', vector_bundle(GOOD_BILL))

        def deep(*_a, **_k):
            raise RecursionError('maximum recursion depth exceeded')
        with mock.patch.object(vpr, 'verify_bundle', deep):
            rc, _ = self.verify()
        b = json.loads(self.outputs()['summary-json'])['bundles'][0]
        self.assertEqual((rc, b['code']), (1, 'invalid_bundle'))

    def test_glob_matches_like_glob_without_hidden_folders(self):
        self.put('evidence/a/b/bill.json', vector_bundle(GOOD_BILL))
        self.put('evidence/.hidden/bill.json', vector_bundle(GOOD_BILL))
        self.put('evidence/.dot.json', vector_bundle(GOOD_BILL))
        self.put('other/bill.json', vector_bundle(GOOD_BILL))
        ws = os.path.realpath(self.ws)
        self.assertEqual([r for r, _ in runner.find_bundles(ws, 'evidence/**/*.json')], ['evidence/a/b/bill.json'])
        self.assertEqual([r for r, _ in runner.find_bundles(ws, '**/bill.json')],
                         ['evidence/a/b/bill.json', 'other/bill.json'])
        self.assertEqual([r for r, _ in runner.find_bundles(ws, 'other/bill.json')], ['other/bill.json'])
        self.assertEqual([r for r, _ in runner.find_bundles(ws, 'evidence/.hidden/*.json')],
                         ['evidence/.hidden/bill.json'])

    @unittest.skipUnless(SYMLINKS, 'this system cannot make symbolic links')
    def test_a_symlinked_file_inside_the_workspace_is_refused(self):
        self.put('evidence/real/bill.json', vector_bundle(GOOD_BILL))
        os.symlink(os.path.join(self.ws, 'evidence', 'real', 'bill.json'), os.path.join(self.ws, 'evidence', 'link.json'))
        rc, out = self.verify()
        self.assertEqual(rc, 2, out)
        self.assertIn('unsafe_bundle_path', out)

    @unittest.skipUnless(SYMLINKS, 'this system cannot make symbolic links')
    def test_a_symlinked_folder_on_the_glob_prefix_is_refused(self):
        with tempfile.TemporaryDirectory() as outside:
            with open(os.path.join(outside, 'secret.json'), 'w') as f:
                json.dump(vector_bundle(GOOD_BILL), f)
            os.symlink(outside, os.path.join(self.ws, 'evidence'), target_is_directory=True)
            rc, out = self.verify()
            self.assertEqual(rc, 2, out)
            self.assertIn('unsafe_bundle_path', out)

    def test_verification_runs_with_network_blocked(self):
        self.put('evidence/bill.json', vector_bundle(GOOD_BILL))
        seen = []

        def nosy(bundle, expected_network=None, now_ms=None, **kw):
            try:
                socket.create_connection(('valun.tech', 443), timeout=1)
                seen.append('connected')
            except runner.NetworkBlocked:
                seen.append('blocked')
            return {'ok': True, 'code': None, 'protocol': 'valun-bill-bundle/1', 'network': 'valun-testnet-1'}
        with mock.patch.object(vpr, 'verify_bundle', nosy):
            rc, _ = self.verify()
        self.assertEqual((rc, seen), (0, ['blocked']))
        socket.socket().close()                         # put back after the run


# ---------- payout-watch ----------
class RecordingEnv(dict):
    def __init__(self, *a, **k):
        super().__init__(*a, **k)
        self.read = []

    def get(self, key, default=None):
        self.read.append(key)
        return super().get(key, default)

    def __getitem__(self, key):
        self.read.append(key)
        return super().__getitem__(key)


PROFILE = {'participant_id': tpw.ME, 'secret': 'c0ffee' * 10 + 'abcd', 'agent_token': 'vat_SUPER_SECRET_AGENT_TOKEN_42',
           'server': 'https://valun.tech', 'handle': 'pioneer-escrow', 'network': 'valun-testnet-1'}


class PayoutWatchActionTest(ActionBase):
    def setUp(self):
        super().setUp()
        self.gh, self.valun = tpw.FakeGitHub(), tpw.FakeValun()
        self.valun.escrow(tpw.E1)
        self.gh.thread(REPO, 11, tpw.comment(REPO, 11, 2, 'alice-dev', 'Valun-Claim: alice'))
        os.makedirs(os.path.join(self.ws, '.valun'))
        with open(os.path.join(self.ws, '.valun', 'payout-watch.json'), 'w', encoding='utf-8') as f:
            json.dump([tpw.entry(REPO, 11, 'alice-dev', tpw.E1)], f)
        self.homes = []

    def factory(self, path, server):
        with open(path, encoding='utf-8') as f:
            self.homes.append((path, json.load(f), server, os.environ.get('VALUN_HOME'),
                               os.stat(os.path.dirname(os.path.dirname(path))).st_mode & 0o777))
        return self.valun

    def watch(self, profile=None, env_cls=dict, **kw):
        env = env_cls(self.env(INPUT_MODE='payout-watch', INPUT_WATCH_CONFIG='.valun/payout-watch.json',
                               INPUT_VALUN_PROFILE_JSON=json.dumps(PROFILE) if profile is None else profile,
                               GITHUB_EVENT_NAME='schedule', GITHUB_EVENT_PATH=self.event({'schedule': '*/30 * * * *'})))
        env.update(kw)
        rc, out = self.run_main(env, gh_client=self.gh, client_factory=self.factory)
        return rc, out, env

    def test_pull_request_events_refused_before_the_secret_is_read(self):
        for name in runner.UNSAFE_SECRET_EVENTS:
            with self.subTest(event=name):
                rc, out, env = self.watch(env_cls=RecordingEnv, GITHUB_EVENT_NAME=name)
                self.assertEqual(rc, 2)
                self.assertIn('unsafe_event_for_secret_mode', out)
                self.assertNotIn('INPUT_VALUN_PROFILE_JSON', env.read)
                self.assertEqual((self.homes, self.valun.calls), ([], []))
                os.remove(self.out_path)

    def test_only_allowlisted_events_reach_the_secret(self):
        issue = self.event({'issue': {'number': 11}, 'comment': {'body': 'Valun-Claim: alice'}}, 'issue.json')
        on_pr = self.event({'issue': {'number': 11, 'pull_request': {'url': 'x'}}}, 'pr-comment.json')
        refused = [dict(GITHUB_EVENT_NAME=name) for name in ('pull_request_target', 'workflow_run', 'push', 'issues',
                                                             'merge_group', '', 'check_run')]
        refused += [dict(GITHUB_EVENT_NAME='issue_comment', GITHUB_EVENT_PATH=on_pr, GITHUB_REF='refs/heads/main'),
                    dict(GITHUB_EVENT_NAME='issue_comment', GITHUB_EVENT_PATH=issue, GITHUB_REF='refs/pull/3/merge'),
                    dict(GITHUB_EVENT_NAME='issue_comment', GITHUB_EVENT_PATH=issue, GITHUB_REF='refs/tags/v1'),
                    dict(GITHUB_EVENT_NAME='issue_comment', GITHUB_EVENT_PATH=issue),
                    dict(GITHUB_EVENT_NAME='issue_comment', GITHUB_EVENT_PATH=self.event({'issue': 'x'}, 'bad.json'),
                         GITHUB_REF='refs/heads/main')]
        for kw in refused:
            with self.subTest(**kw):
                rc, out, env = self.watch(env_cls=RecordingEnv, **kw)
                self.assertEqual(rc, 2)
                self.assertIn('unsafe_event_for_secret_mode', out)
                self.assertNotIn('INPUT_VALUN_PROFILE_JSON', env.read)
                self.assertEqual((self.homes, self.valun.calls), ([], []))
                os.remove(self.out_path)
        for kw in (dict(GITHUB_EVENT_NAME='schedule'), dict(GITHUB_EVENT_NAME='workflow_dispatch'),
                   dict(GITHUB_EVENT_NAME='issue_comment', GITHUB_EVENT_PATH=issue, GITHUB_REF='refs/heads/main')):
            with self.subTest(**kw):
                rc, out, env = self.watch(env_cls=RecordingEnv, **kw)
                self.assertEqual(rc, 0, out)
                self.assertIn('INPUT_VALUN_PROFILE_JSON', env.read)

    def test_fork_pull_request_payload_refused(self):
        path = self.event({'pull_request': {'head': {'repo': {'fork': True}}}}, 'fork.json')
        rc, out, env = self.watch(env_cls=RecordingEnv, GITHUB_EVENT_NAME='pull_request_target', GITHUB_EVENT_PATH=path)
        self.assertEqual(rc, 2)
        self.assertIn('unsafe_event_for_secret_mode', out)
        self.assertNotIn('INPUT_VALUN_PROFILE_JSON', env.read)

    def test_runs_a_cycle_in_a_private_wiped_home(self):
        before = os.environ.get('VALUN_HOME')
        rc, out, _env = self.watch(INPUT_POST_COMMENT='true')
        self.assertEqual(rc, 0, out)
        (path, doc, server, home_env, mode), = self.homes
        self.assertEqual((doc, server), (PROFILE, 'https://valun.tech'))
        home = os.path.dirname(os.path.dirname(path))
        self.assertEqual(os.path.dirname(home), self.runner_temp)
        self.assertEqual(home_env, home)
        if os.name != 'nt':
            self.assertEqual(mode, 0o700)
        self.assertFalse(os.path.exists(home))
        self.assertEqual(os.environ.get('VALUN_HOME'), before)
        o = self.outputs()
        s = json.loads(o['summary-json'])
        self.assertEqual((o['ok'], o['mode'], [r['status'] for r in s['entries']]), ('true', 'payout-watch', ['offered']))
        self.assertEqual(len(self.gh.posted), 1)
        self.assertIn('no real-money value', self.summary())

    def test_base64_profile_and_masks(self):
        rc, out, _ = self.watch(profile=base64.b64encode(json.dumps(PROFILE).encode()).decode())
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.homes[0][1], PROFILE)
        self.assertIn(f"::add-mask::{PROFILE['secret']}", out)
        self.assertIn(f"::add-mask::{PROFILE['agent_token']}", out)

    def test_bad_or_keychain_profile_refused_without_echo(self):
        for raw in ('not json at all!', '[1, 2]', json.dumps({'participant_id': tpw.ME}),
                    json.dumps(dict(PROFILE, secret_storage='os_keychain'))):
            with self.subTest(raw=raw[:20]):
                rc, out, _ = self.watch(profile=raw)
                self.assertEqual(rc, 2)
                self.assertIn('bad_profile', out)
                self.assertNotIn(raw, out + self.summary() + self.raw_outputs())
                os.remove(self.out_path)
        self.assertEqual(self.homes, [])
        self.assertEqual(os.listdir(self.runner_temp), [])

    def test_watch_config_outside_workspace_refused(self):
        for rel in ('../payout-watch.json', '/etc/passwd', ''):
            with self.subTest(rel=rel):
                rc, out, _ = self.watch(INPUT_WATCH_CONFIG=rel)
                self.assertEqual(rc, 2, out)
                os.remove(self.out_path)
        self.assertEqual(self.homes, [])

    def test_secrets_redacted_from_summary_and_outputs(self):
        secret = PROFILE['agent_token']

        def leaky_deal(deal_id):
            raise vc.ValunError('boom', f'server said {secret} and {TOKEN}')
        self.valun.deal = leaky_deal
        rc, out, _ = self.watch()
        self.assertEqual(rc, 1)
        raw_out = self.raw_outputs()
        logged = '\n'.join(line for line in out.splitlines() if not line.startswith('::add-mask::'))
        for text in (raw_out, self.summary(), logged):
            self.assertNotIn(secret, text)
            self.assertNotIn(TOKEN, text)
        self.assertIn('***', parse_outputs(raw_out)['summary-json'])

    def server_deal(self, status):
        """A payout deal an earlier run (whose home is gone) offered for E1."""
        did = 'vd_' + 'e' * 16
        title = vpw.payout_terms_text(REPO, 11, 'alice-dev', 'alice', None, tpw.E1)[0]
        self.valun.deals_held[did] = {'id': did, 'status': status, 'title': title,
                                      'terms': {'payer': {'id': tpw.ME}, 'payee': {'id': tpw.ALICE},
                                                'price': {'amount': 5_000_000}}}
        self.valun.deals = lambda: {'deals': [dict(v) for v in self.valun.deals_held.values()]}
        return did

    def test_earlier_offer_is_never_offered_again_and_is_paid(self):
        did = self.server_deal('delivered')
        rc, out, _ = self.watch()
        self.assertEqual(rc, 0, out)
        self.assertEqual(self.valun.did('propose'), [])
        self.assertEqual(self.valun.did('pay_by_transfer'), [('pay_by_transfer', did, tpw.SPONSOR)])
        self.assertEqual([r['status'] for r in json.loads(self.outputs()['summary-json'])['entries']], ['paid'])

    def test_earlier_paid_payout_reports_paid_without_reading_github(self):
        self.server_deal('paid_by_transfer')
        rc, out, _ = self.watch()
        self.assertEqual(rc, 0, out)
        self.assertEqual((self.valun.did('propose'), self.gh.reads), ([], []))
        self.assertEqual([r['status'] for r in json.loads(self.outputs()['summary-json'])['entries']], ['paid'])

    def test_deal_list_unreadable_stops_before_any_offer(self):
        def down():
            raise vc.ValunError('unreachable', 'the server could not be reached')
        self.valun.deals = down
        rc, out, _ = self.watch()
        self.assertEqual(rc, 1)
        self.assertIn('unreachable', out)
        self.assertEqual(self.valun.did('propose'), [])
        self.assertEqual(os.listdir(self.runner_temp), [])


if __name__ == '__main__':
    unittest.main()
