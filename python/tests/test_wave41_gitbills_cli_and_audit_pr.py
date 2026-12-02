"""Wave 41 (`valun 0.8.28`): `gitbills` console script alias, MCP/PyPI/Action discovery metadata,
and `valun gh audit-pr` (`gh.audit_pull_request`, `gh.parse_pr_ref`, `GitHubClient.get_pull_request_diff`).
"""
from __future__ import annotations

import io
import json
import os
import re
import tempfile
import unittest
from contextlib import redirect_stderr, redirect_stdout

from valun import cli, gh, harness

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(HERE))

CLEAN_DIFF = """diff --git a/src/math.py b/src/math.py
--- a/src/math.py
+++ b/src/math.py
@@ -1,2 +1,3 @@
 def add(a, b):
+    # verified
     return a + b
diff --git a/tests/test_math.py b/tests/test_math.py
--- a/tests/test_math.py
+++ b/tests/test_math.py
@@ -1,2 +1,3 @@
 def test_add():
     assert 1 + 1 == 2
+    assert 2 + 2 == 4
"""

SECRET_DIFF = """diff --git a/src/config.py b/src/config.py
--- a/src/config.py
+++ b/src/config.py
@@ -1,2 +1,3 @@
 API_URL = "https://example.com"
+AWS_KEY = "AKIAIOSFODNN7EXAMPLE"
"""


class FakeGhClient:
    def __init__(self, pr_data, diff_text):
        self._pr = pr_data
        self._diff = diff_text
        self.calls = []

    def get_pull_request(self, repo, number):
        self.calls.append(('pr', repo, number))
        return self._pr

    def get_pull_request_diff(self, repo, number):
        self.calls.append(('diff', repo, number))
        return self._diff


class TestWave41GitBillsAndAuditPr(unittest.TestCase):
    def test_pyproject_exposes_both_valun_and_gitbills_scripts(self):
        with open(os.path.join(REPO_ROOT, 'python', 'pyproject.toml'), encoding='utf-8') as f:
            toml = f.read()
        self.assertRegex(toml, r'(?m)^valun = "valun\.cli:main"$')
        self.assertRegex(toml, r'(?m)^gitbills = "valun\.cli:main"$')
        self.assertIn('GitBills', toml)

    def test_mcp_server_json_and_action_metadata_are_chain_invisible(self):
        with open(os.path.join(REPO_ROOT, 'server.json'), encoding='utf-8') as f:
            srv = json.load(f)
        self.assertLessEqual(len(srv['description']), 100)
        self.assertIn('GitHub bounties', srv['description'])
        self.assertIsNone(re.search(r'\bErgo\b|\btERG\b|\bnanoERG\b|test coins', srv['description'], re.I))

        with open(os.path.join(REPO_ROOT, 'action.yml'), encoding='utf-8') as f:
            act = f.read()
        self.assertIn('GitBills', act)

    def test_parse_pr_ref_accepts_valid_and_rejects_hostile_refs(self):
        self.assertEqual(gh.parse_pr_ref('fitzss/valun-open#15'), ('fitzss/valun-open', 15))
        self.assertEqual(gh.parse_pr_ref('https://github.com/fitzss/valun-open/pull/15'), ('fitzss/valun-open', 15))
        for bad in (
            '',
            None,
            'https://evil.example/fitzss/valun-open/pull/15',
            'http://github.com/fitzss/valun-open/pull/15',
            'https://github.com/fitzss/valun-open/issues/15',
            'https://github.com/fitzss/valun-open/pull/15?foo=1',
            'https://user:pass@github.com/fitzss/valun-open/pull/15',
            'fitzss/../valun-open#15',
            'fitzss/valun-open#0',
            'fitzss/valun-open#99999999',
        ):
            with self.subTest(bad=bad):
                with self.assertRaises(gh.GitHubError):
                    gh.parse_pr_ref(bad)

    def test_audit_pull_request_offline_clean_and_secret_flagged(self):
        clean_rep = gh.audit_pull_request('acme/demo#7', diff_text=CLEAN_DIFF)
        self.assertEqual(clean_rep['protocol'], 'valun-gh-pr-audit/1')
        self.assertEqual(clean_rep['verdict'], 'clean')
        self.assertEqual((clean_rep['repo'], clean_rep['number']), ('acme/demo', 7))
        self.assertIsNone(clean_rep['pr_gate'])
        chk = harness.verify_harness_result(clean_rep['patch_audit'])
        self.assertTrue(chk['ok'])

        flagged_rep = gh.audit_pull_request('acme/demo#8', diff_text=SECRET_DIFF)
        self.assertEqual(flagged_rep['verdict'], 'flagged')
        self.assertTrue(len(flagged_rep['patch_audit']['patch_audit']['secret_findings']) >= 1)

    def test_audit_pull_request_with_mock_github_client_and_mismatch_guard(self):
        pr_exempt = {
            'number': 12,
            'html_url': 'https://github.com/acme/demo/pull/12',
            'author_association': 'OWNER',
            'user': {'login': 'alice'},
            'body': 'Valun-Claim: alice-agent',
            'base': {'repo': {'full_name': 'acme/demo'}},
        }
        fake = FakeGhClient(pr_exempt, CLEAN_DIFF)
        rep = gh.audit_pull_request('acme/demo#12', gh_client=fake)
        self.assertEqual(rep['verdict'], 'clean')
        self.assertTrue(rep['pr_gate']['pass'])
        self.assertEqual(len(fake.calls), 2)

        # Unbonded CONTRIBUTOR without bond when min_bond > 0 -> flagged
        pr_unbonded = {
            'number': 13,
            'html_url': 'https://github.com/acme/demo/pull/13',
            'author_association': 'NONE',
            'user': {'login': 'stranger'},
            'body': 'Drive-by bot PR without bond',
            'base': {'repo': {'full_name': 'acme/demo'}},
        }
        rep2 = gh.audit_pull_request('acme/demo#13', gh_client=FakeGhClient(pr_unbonded, CLEAN_DIFF), min_bond=1_000_000)
        self.assertEqual(rep2['verdict'], 'flagged')
        self.assertFalse(rep2['pr_gate']['pass'])

        # Repo mismatch between pr_ref and GitHub API payload -> refused
        with self.assertRaises(gh.GitHubError):
            gh.audit_pull_request('other/repo#12', gh_client=FakeGhClient(pr_exempt, CLEAN_DIFF))

    def test_cli_gh_audit_pr_diff_file_exit_codes_and_json(self):
        with tempfile.TemporaryDirectory() as tmp:
            clean_path = os.path.join(tmp, 'clean.diff')
            with open(clean_path, 'w', encoding='utf-8', newline='\n') as f:
                f.write(CLEAN_DIFF)
            out, err = io.StringIO(), io.StringIO()
            with redirect_stdout(out), redirect_stderr(err):
                rc = cli.main(['gh', 'audit-pr', 'acme/demo#5', '--diff-file', clean_path, '--json'])
            self.assertEqual(rc, 0, err.getvalue())
            parsed = json.loads(out.getvalue())
            self.assertEqual(parsed['verdict'], 'clean')

            bad_path = os.path.join(tmp, 'secret.diff')
            with open(bad_path, 'w', encoding='utf-8', newline='\n') as f:
                f.write(SECRET_DIFF)
            out2, err2 = io.StringIO(), io.StringIO()
            with redirect_stdout(out2), redirect_stderr(err2):
                rc2 = cli.main(['gh', 'audit-pr', 'acme/demo#6', '--diff-file', bad_path, '--json'])
            self.assertEqual(rc2, 1, err2.getvalue())
            self.assertEqual(json.loads(out2.getvalue())['verdict'], 'flagged')


if __name__ == '__main__':
    unittest.main()
