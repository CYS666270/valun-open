"""Wave 35 (valun 0.8.23; WIRE-SPEC-W35 section 3): the patch-audit job type of valun.harness, offline.

  Vectors        spec/vectors/wave35-patch-audit.json replayed here (js/test/patch-audit.test.js replays it against
                 js/src/harness.js), and the generator's --check
  Security       the edge cases a hostile patch uses to slip past the +++ check: git's rename / copy headers (and its
                 older rename old / rename new), C-quoted names with octal escapes, symlink and gitlink modes, binary
                 patches, .git in the forms Windows and macOS give it, ---/+++ names with a trailing timestamp
  Form           hunk counts, \\ No newline at end of file and CRLF, read as git reads them
  Jobs, CLI      run_patch_audit, verify_harness_result, run_harness_job, the sandbox-harness runner, `valun harness`
  Differential   random patches (seeded) through this client and through js/src/harness.js (node
                 spec/vectors/patch_audit_runner.mjs): every outcome the same, field for field
"""
import contextlib
import copy
import io
import json
import os
import random
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))

from valun import cli  # noqa: E402
from valun import harness as vh  # noqa: E402

VECTORS = os.path.join(ROOT, 'spec', 'vectors', 'wave35-patch-audit.json')
GENERATOR = os.path.join(ROOT, 'spec', 'vectors', 'generate_wave35.py')
JS_RUNNER = os.path.join(ROOT, 'spec', 'vectors', 'patch_audit_runner.mjs')
NL = '\\ No newline at end of file'
J, PA = vh.HARNESS_JOB_PROTOCOL, vh.JOB_PATCH_AUDIT


def P(*lines, eol=True):
    return '\n'.join(lines) + ('\n' if eol else '')


def modify(path='README.md', old='hello', new='hello, world'):
    return P(f'diff --git a/{path} b/{path}', 'index 1111111..2222222 100644', f'--- a/{path}', f'+++ b/{path}',
             '@@ -1 +1 @@', f'-{old}', f'+{new}')


def outcome(fn):
    try:
        return {'value': fn()}
    except vh.HarnessValidationError as e:
        return {'refused': {'code': e.code, 'field': e.field}}


def same(a, b):
    return json.dumps(a, sort_keys=True) == json.dumps(b, sort_keys=True)


def audit(patch, **kw):
    return vh.audit_unified_patch(patch, **kw)


class Vectors(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        with open(VECTORS, encoding='utf-8') as f:
            cls.v = json.load(f)

    def test_generator_check_passes(self):
        r = subprocess.run([sys.executable, '-I', GENERATOR, '--check'], capture_output=True, text=True, timeout=120)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)

    def test_every_section_is_there(self):
        self.assertEqual(self.v['protocol'], 'valun-spec-vectors/wave35-patch-audit')
        for k, n in (('paths', 40), ('audit', 90), ('apply', 20), ('jobs', 15), ('parse', 10), ('verify', 15),
                     ('deliverables', 8)):
            self.assertGreaterEqual(len(self.v[k]), n, k)

    def test_paths(self):
        for c in self.v['paths']:
            self.assertEqual((vh.is_sensitive_path(c['path'], c['forbid_paths']), vh.is_test_path(c['path'])),
                             (c['sensitive'], c['test']), c['path'])

    def test_audit(self):
        for c in self.v['audit']:
            o = c['options']
            got = outcome(lambda: audit(c['patch'], **o))
            self.assertTrue(same(got, c['expect']), c['name'])

    def test_apply(self):
        for c in self.v['apply']:
            self.assertTrue(same(outcome(lambda: vh.check_patch_applies(c['patch'], c['files'])), c['expect']),
                            c['name'])

    def test_jobs(self):
        for c in self.v['jobs']:
            got = outcome(lambda: vh.run_patch_audit(c['job']))
            self.assertTrue(same(got, c['expect']), c['name'])
            if 'value' in got:
                self.assertTrue(vh.verify_harness_result(got['value'], c['job'])['ok'], c['name'])

    def test_parse(self):
        for c in self.v['parse']:
            self.assertTrue(same(outcome(lambda: vh.parse_job_spec(c['text'])), c['expect']), c['name'])

    def test_verify(self):
        for c in self.v['verify']:
            self.assertEqual(vh.verify_harness_result(c['result'], c['job']), c['expect'], c['name'])
        for c in self.v['deliverables']:
            self.assertEqual(vh.verify_deliverable(c['deliverable'], c['job']), c['expect'], c['name'])


class Security(unittest.TestCase):
    def flagged(self, patch, **kw):
        a = audit(patch, **kw)
        self.assertFalse(a['clean'], a)
        return a

    def test_rename_onto_a_ci_workflow_is_sensitive_without_any_hunk(self):
        for spelling in (('rename from ', 'rename to '), ('rename old ', 'rename new '), ('copy from ', 'copy to ')):
            a = self.flagged(P('diff --git a/README.md b/README.md', 'similarity index 100%',
                               f'{spelling[0]}README.md', f'{spelling[1]}.github/workflows/ci.yml'))
            self.assertEqual(a['sensitive_paths'], ['.github/workflows/ci.yml'], spelling)
            self.assertTrue(a['hunk_integrity_ok'])
            self.assertEqual(a['paths'], ['.github/workflows/ci.yml'])

    def test_rename_target_is_checked_even_when_the_plus_header_is_innocent(self):
        a = self.flagged(P('diff --git a/README.md b/README.md', 'rename from README.md', 'rename to .github/x.yml',
                           '--- a/README.md', '+++ b/README.md', '@@ -1 +1 @@', '-a', '+b'))
        self.assertIn('.github/x.yml', a['sensitive_paths'])

    def test_rename_or_copy_out_of_the_repository_or_into_dot_git_is_unsafe(self):
        for to in ('../../outside', '/etc/cron.d/x', 'C:/x', '.git/config', '.GIT./hooks/x', 'a\\b',
                   '"\\056git/hooks/post-merge"', '"a/\\056\\056/x"'):
            for word in ('rename to ', 'rename new ', 'copy to '):
                a = self.flagged(P('diff --git a/x b/x', f'{word.replace("to", "from").replace("new", "old")}x',
                                   f'{word}{to}'))
                self.assertTrue(a['unsafe_paths'], (word, to))

    def test_rename_lines_after_a_hunk_are_not_headers(self):
        a = audit(modify() + P('rename from README.md', 'rename to .github/workflows/ci.yml'))
        self.assertTrue(a['clean'], a)            # git apply reads them as junk between file blocks, as here

    def test_symlink_and_gitlink_modes_are_refused_wherever_git_writes_them(self):
        cases = {
            'new file mode 120000': P('diff --git a/l b/l', 'new file mode 120000', '--- /dev/null', '+++ b/l',
                                      '@@ -0,0 +1 @@', '+../../etc/passwd', NL),
            'new mode 120000': P('diff --git a/l b/l', 'old mode 100644', 'new mode 120000'),
            'old mode 120000': P('diff --git a/l b/l', 'old mode 120000', 'new mode 100644'),
            'index ..120000': P('diff --git a/l b/l', 'index 1111111..2222222 120000', '--- a/l', '+++ b/l',
                                '@@ -1 +1 @@', '-x', NL, '+/etc/shadow', NL),
            'deleted file mode 120000': P('diff --git a/l b/l', 'deleted file mode 120000', '--- a/l', '+++ /dev/null',
                                          '@@ -1 +0,0 @@', '-x', NL),
            'new file mode 160000': P('diff --git a/m b/m', 'new file mode 160000', '--- /dev/null', '+++ b/m',
                                      '@@ -0,0 +1 @@', '+Subproject commit ' + '6' * 40),
        }
        for name, patch in cases.items():
            a = self.flagged(patch)
            self.assertFalse(a['hunk_integrity_ok'], name)
            code = 'gitlink_mode' if '160000' in name else 'symlink_mode'
            self.assertTrue(any(p.startswith(code + ' at line') for p in a['problems']), (name, a['problems']))
            self.assertTrue(a['unsafe_paths'], name)
            r = vh.run_patch_audit({'protocol': J, 'job_type': PA, 'patch': patch})
            self.assertEqual(r['verdict'], 'flagged', name)

    def test_modes_that_are_not_a_regular_file_are_refused(self):
        for mode in ('040000', '100666x', '10644', '', '100644 '):
            a = self.flagged(P('diff --git a/x b/x', 'old mode 100644', f'new mode {mode}'))
            self.assertIn('bad_file_mode at line 3', a['problems'], mode)
        for ok in ('100644', '100755', '100664'):
            self.assertTrue(audit(P('diff --git a/x b/x', 'old mode 100644', f'new mode {ok}'))['clean'], ok)
        self.assertTrue(audit(P('diff --git a/x b/x', 'index 1111111..2222222', '--- a/x', '+++ b/x', '@@ -1 +1 @@',
                                '-a', '+b'))['clean'])

    def test_binary_patches_are_refused(self):
        for patch in (P('diff --git a/x.png b/x.png', 'new file mode 100644', 'index 0000000..1111111', 'GIT binary patch',
                        'literal 5', 'McmZ?wbhEGu', ''),
                      P('diff --git a/x.png b/x.png', 'index 1111111..2222222 100644',
                        'Binary files a/x.png and b/x.png differ'),
                      modify() + P('GIT binary patch', 'literal 5', 'McmZ?wbhEGu'),
                      (modify() + P('GIT binary patch', 'literal 5')).replace('\n', '\r\n')):
            a = self.flagged(patch)
            self.assertTrue(any(p.startswith('binary_patch at line') for p in a['problems']), a['problems'])
            self.assertEqual(vh.check_patch_applies(patch, {'x.png': ''})['apply_problems'], ['malformed_patch'])

    def test_quoted_names_are_unescaped_before_they_are_checked(self):
        a = self.flagged(P('diff --git "a/\\056github/workflows/ci.yml" "b/\\056github/workflows/ci.yml"',
                           '--- "a/\\056github/workflows/ci.yml"', '+++ "b/\\056github/workflows/ci.yml"',
                           '@@ -1 +1 @@', '-a', '+b'))
        self.assertEqual(a['sensitive_paths'], ['.github/workflows/ci.yml'])
        self.assertEqual(a['paths'], ['.github/workflows/ci.yml'])
        a = self.flagged(P('--- "a/\\056git/config"', '+++ "b/\\056git/config"', '@@ -1 +1 @@', '-a', '+b'))
        self.assertEqual(a['unsafe_paths'], ['a/.git/config', 'b/.git/config'])
        a = self.flagged(P('--- "a/\\056\\056\\057x"', '+++ "b/\\056\\056\\057x"', '@@ -1 +1 @@', '-a', '+b'))
        self.assertEqual(a['unsafe_paths'], ['a/../x', 'b/../x'])
        self.assertTrue(audit(P('--- "a/caf\\303\\251"', '+++ "b/caf\\303\\251"', '@@ -1 +1 @@', '-a', '+b'))['clean'])

    def test_quoting_git_does_not_write_is_refused(self):
        for name in ('"b/\\x2egithub/ci.yml"', '"b/\\u002egithub"', '"b/\\8"', '"b/x', '"b/\\377"', '"b/\\400"',
                     '"b/\\0"'):
            a = self.flagged(P('--- a/x', f'+++ {name}', '@@ -1 +1 @@', '-a', '+b'))
            self.assertIn('bad_quoted_path at line 2', a['problems'], name)
            self.assertIn(name, a['unsafe_paths'], name)

    def test_escaped_control_characters_are_unsafe(self):
        for esc in ('\\000', '\\t', '\\n', '\\r', '\\033', '\\177', '\\a'):
            a = self.flagged(P(f'--- "a/x{esc}y"', f'+++ "b/x{esc}y"', '@@ -1 +1 @@', '-a', '+b'))
            self.assertEqual(len(a['unsafe_paths']), 2, esc)

    def test_dot_git_in_every_form_git_refuses(self):
        for seg in ('.git', '.GIT', '.Git', '.git.', '.git..', '.git ', '.git. ', 'git~1', 'GIT~1',
                    '.g' + chr(0x200C) + 'it', '.git' + chr(0xFEFF), chr(0x200E) + '.git', '...', ' ', '. .'):
            a = self.flagged(modify(f'{seg}/config'))
            self.assertTrue(a['unsafe_paths'], repr(seg))
        for fine in ('.gitignore', '.gitattributes', '.github2', 'git', 'gitx', '.git~1', 'git~2'):
            self.assertFalse(audit(modify(f'{fine}/x'))['unsafe_paths'], fine)

    def test_trailing_timestamps_do_not_hide_a_sensitive_name(self):
        for stamp in (' 2026-12-02 12:00:00.000000000 +0000', ' Mon Dec  2 12:00:00 2026', ' 2026-12-02', '\t2026-12-02'):
            a = self.flagged(P(f'--- a/certs/key.pem{stamp}', f'+++ b/certs/key.pem{stamp}', '@@ -1 +1 @@', '-a', '+b'))
            self.assertIn('certs/key.pem', a['sensitive_paths'], stamp)
        a = self.flagged(P('--- a/x 2026', '+++ ../../x 2026', '@@ -1 +1 @@', '-a', '+b'))
        self.assertIn('../../x', a['unsafe_paths'])
        a = audit(P('--- /dev/null 2026-12-02 12:00:00', '+++ b/new.txt 2026-12-02 12:00:00', '@@ -0,0 +1 @@', '+a'))
        self.assertTrue(a['clean'], a)            # git's is_dev_null
        self.assertTrue(audit(P('diff --git "a/my key.pem.txt" "b/my key.pem.txt"', '--- "a/my key.pem.txt"',
                                '+++ "b/my key.pem.txt"', '@@ -1 +1 @@', '-a', '+b'))['clean'])

    def test_only_the_last_eight_spaces_are_cut(self):
        name = 'b/' + ' '.join('abcdefghij') + '/.env'
        self.assertEqual(vh._stamp_cuts(name)[0], name[:name.index(' c')])
        self.assertEqual(len(vh._stamp_cuts(name)), 8)
        self.assertEqual(vh._stamp_cuts('x'), [])

    def test_sensitive_paths_survive_windows_and_macos_spellings(self):
        for p in ('.github./w.yml', '.GITHUB /w.yml', '.git' + chr(0x200D) + 'hub/w.yml', 'Dockerfile.', 'a.pem ',
                  '.env.', 'ID_RSA'):
            self.assertTrue(vh.is_sensitive_path(p), repr(p))
        self.assertTrue(vh.is_sensitive_path('src./x.py', ['src/']))
        self.assertFalse(vh.is_sensitive_path('.envrc'))
        self.assertFalse(vh.is_sensitive_path('docs/github.md'))

    def test_blank_line_inside_hunk_is_a_context_line(self):
        # git apply reads a blank line inside a hunk as a context line whose leading space an editor stripped;
        # auditPrDiff (server/lib/pilot/gitbills-audit.mjs) used to flag it malformed_hunk_line (Drop 3 #1).
        a = audit(P('--- a/x', '+++ b/x', '@@ -1,3 +1,3 @@', ' context', '', '-old', '+new'))
        self.assertTrue(a['clean'], a)
        self.assertEqual((a['lines_added'], a['lines_removed']), (1, 1))

    def test_hunk_lines_past_the_count_cannot_smuggle_a_header(self):
        a = self.flagged(P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+b', '+++ b/.github/workflows/ci.yml',
                           '@@ -0,0 +1 @@', '+on: push'))
        self.assertIn('hunk_count_mismatch at line 6', a['problems'])

    def test_secrets_are_named_never_quoted(self):
        token = 'ghp_' + 'Q' * 36
        a = self.flagged(P('--- a/x', '+++ b/x', '@@ -1 +1,2 @@', ' a', f'+t = "{token}"'))
        self.assertEqual(a['secret_findings'], ['x:2: github-token'])
        self.assertNotIn(token, json.dumps(a))


class Form(unittest.TestCase):
    def test_no_newline_markers(self):
        a = audit(P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', NL, '+b', NL))
        self.assertTrue(a['clean'])
        self.assertEqual((a['lines_added'], a['lines_removed']), (1, 1))
        a = audit(P('--- a/x', '+++ b/x', '@@ -1 +1 @@', NL, '-a', '+b'))
        self.assertIn('hunk_count_mismatch at line 3', a['problems'])

    def test_end_of_file_newlines_apply_exactly(self):
        add_nl = P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', NL, '+a')
        self.assertTrue(vh.check_patch_applies(add_nl, {'x': 'a'})['applies_cleanly'])
        self.assertFalse(vh.check_patch_applies(add_nl, {'x': 'a\n'})['applies_cleanly'])
        drop_nl = P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+a', NL)
        self.assertTrue(vh.check_patch_applies(drop_nl, {'x': 'a\n'})['applies_cleanly'])
        self.assertFalse(vh.check_patch_applies(drop_nl, {'x': 'a'})['applies_cleanly'])
        self.assertEqual(vh._apply_hunks('a\n', vh._parse_patch(drop_nl)[0][0]['hunks']), ('a', None))
        self.assertEqual(vh._apply_hunks('a', vh._parse_patch(add_nl)[0][0]['hunks']), ('a\n', None))

    def test_crlf(self):
        crlf = modify().replace('\n', '\r\n')
        a = audit(crlf)
        self.assertTrue(a['clean'], a)
        self.assertEqual(a['paths'], ['README.md'])            # the CR is not part of a name
        self.assertTrue(vh.check_patch_applies(crlf, {'README.md': 'hello\r\n'})['applies_cleanly'])
        self.assertFalse(vh.check_patch_applies(crlf, {'README.md': 'hello\n'})['applies_cleanly'])
        marker = P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', NL, '+b', NL).replace('\n', '\r\n')
        self.assertTrue(audit(marker)['clean'])

    def test_size_limits(self):
        self.assertIn('no_file_diffs at line 1', audit('x' * vh.PATCH_MAX_BYTES)['problems'])
        for big in ('x' * (vh.PATCH_MAX_BYTES + 1), chr(0xE9) * (vh.PATCH_MAX_BYTES // 2 + 1)):
            with self.assertRaises(vh.HarnessValidationError) as e:
                audit(big)
            self.assertEqual(e.exception.code, 'too_large')

    def test_lists_are_capped_and_counts_are_whole(self):
        a = audit(''.join(modify(f'.github/w{i:03d}.yml') for i in range(150)))
        self.assertEqual(a['files_changed'], 150)
        self.assertEqual(len(a['paths']), vh.AUDIT_LIST_MAX)
        self.assertEqual(len(a['sensitive_paths']), vh.AUDIT_LIST_MAX)
        self.assertEqual(a['lines_added'], 150)


class Jobs(unittest.TestCase):
    JOB = {'protocol': J, 'job_type': PA, 'patch': modify(), 'files': {'README.md': 'hello\n'}}

    def test_result_is_pure_and_verifiable(self):
        r = vh.run_patch_audit(self.JOB)
        self.assertEqual(r, vh.run_patch_audit(copy.deepcopy(self.JOB)))
        self.assertEqual(r['verdict'], 'clean')
        self.assertEqual(r['patch_sha256'], vh.vc.sha256_hex(self.JOB['patch']))
        self.assertEqual(vh.verify_harness_result(r, self.JOB)['ok'], True)
        self.assertIn(vh.LIMITATION_APPLY, r['limitations'])

    def test_a_laundered_result_is_caught_only_with_the_job(self):
        job = {'protocol': J, 'job_type': PA, 'patch': P('diff --git a/x b/x', 'old mode 100644', 'new mode 120000')}
        r = vh.run_patch_audit(job)
        self.assertEqual(r['verdict'], 'flagged')
        r['patch_audit'].update(problems=[], hunk_integrity_ok=True, unsafe_paths=[], clean=True)
        r['verdict'] = 'clean'
        self.assertTrue(vh.verify_harness_result(r)['ok'])
        v = vh.verify_harness_result(r, job)
        self.assertEqual((v['ok'], v['code'], v['field']), (False, 'audit_mismatch', 'patch_audit.clean'))

    def test_run_harness_job_audits_without_any_backend(self):
        boom = mock.Mock(side_effect=AssertionError('no backend for a patch audit'))
        r = vh.run_harness_job(self.JOB, backend='docker', runner=boom, popen=boom)
        self.assertEqual(r['protocol'], vh.HARNESS_RESULT_PROTOCOL)
        boom.assert_not_called()

    def test_sandbox_harness_runner_answers_a_diff_block_without_the_analysis_runner(self):
        analysis = mock.Mock()
        runner = vh.SandboxHarnessRunner(analysis=analysis, run_job=mock.Mock(side_effect=AssertionError('ran')))
        out = runner.run('system', 'Please audit:\n```diff\n' + modify() + '```\n', {})
        self.assertIn(vh.HARNESS_RESULT_PROTOCOL + ' (patch-audit, clean', out['content'])
        analysis.run.assert_not_called()
        block = json.loads(out['content'].split('```json\n', 1)[1].rsplit('\n```', 1)[0])
        self.assertTrue(vh.verify_harness_result(block, 'Please audit:\n```diff\n' + modify() + '```\n')['ok'])
        self.assertEqual(runner.run('s', 'no job here', {})['category'], 'no_harness_job')
        self.assertEqual(runner.run('s', '```diff\n```\n', {})['category'], 'bad_harness_job')

    def test_markdown_names_the_verdict(self):
        r = vh.run_patch_audit({'protocol': J, 'job_type': PA, 'patch': modify(), 'files': {'README.md': 'x\n'}})
        md = vh.harness_result_markdown(r)
        self.assertTrue(md.startswith('valun-harness-result/1 (patch-audit, flagged, 1 file(s), +1 -1, does NOT apply'))


class Cli(unittest.TestCase):
    def run_cli(self, *argv):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf):
            rc = cli.main(list(argv))
        return rc, buf.getvalue()

    def test_harness_run_and_verify_a_patch_audit_job(self):
        clean = {'protocol': J, 'job_type': PA, 'patch': modify()}
        flagged = {'protocol': J, 'job_type': PA, 'patch': modify('.github/workflows/ci.yml')}
        with tempfile.TemporaryDirectory() as td:
            for job, want_rc, verdict in ((clean, 0, 'clean'), (flagged, 1, 'flagged')):
                jpath, rpath = os.path.join(td, 'job.json'), os.path.join(td, 'result.json')
                with open(jpath, 'w', encoding='utf-8') as f:
                    json.dump(job, f)
                rc, out = self.run_cli('harness', 'run', jpath, '--json')
                self.assertEqual(rc, want_rc, out)
                result = json.loads(out)
                self.assertEqual(result['verdict'], verdict)
                with open(rpath, 'w', encoding='utf-8') as f:
                    f.write(out)
                rc, out = self.run_cli('harness', 'verify', rpath, '--job', jpath, '--json')
                self.assertEqual((rc, json.loads(out)['ok']), (0, True))
                rc, out = self.run_cli('harness', 'verify', rpath, '--job', jpath)
                self.assertIn('the audit was run again here and is exactly it', out)
                result['patch_audit']['sensitive_paths'] = []
                result['patch_audit']['clean'], result['verdict'] = True, 'clean'
                with open(rpath, 'w', encoding='utf-8') as f:
                    json.dump(result, f)
                rc, out = self.run_cli('harness', 'verify', rpath, '--job', jpath, '--json')
                self.assertEqual(rc, 1 if job is flagged else 0, out)
            rc, out = self.run_cli('harness', 'run', jpath)
            self.assertIn('valun-harness-result/1 (patch-audit, flagged', out)


# ---------- differential: this client against js/src/harness.js ----------
CORPUS_LINES = [
    'diff --git a/x b/x', 'diff --git a/README.md b/.github/workflows/ci.yml', '--- a/x', '+++ b/x', '--- /dev/null',
    '+++ /dev/null', '+++ "b/\\056github/ci.yml"', '+++ "b/\\x2e"', '@@ -1 +1 @@', '@@ -0,0 +1,2 @@', '@@ -1,2 +1 @@',
    '@@ -3,0 +4 @@', '@@ -1', '+a', '-a', ' a', '', NL, 'rename from x', 'rename to .github/x.yml',
    'rename old x', 'rename new ../y', 'copy from x', 'copy to "\\056git/config"', 'new file mode 120000',
    'new file mode 100644', 'deleted file mode 100644', 'old mode 100644', 'new mode 160000', 'new mode 100755',
    'index 1111111..2222222 120000', 'index 1111111..2222222', 'similarity index 100%', 'GIT binary patch',
    'literal 0', 'Binary files a/x and b/x differ', '-- ', '+ghp_' + 'A' * 36, '+AKIA' + 'B' * 16,
    '+++ b/key.pem 2026-12-02 12:00:00', '--- a/.git./x', '+++ b/Dockerfile', '+++ b/tests/test_x.py',
    '+caf' + chr(0xE9) + chr(0x1F600), 'Subject: hello', '+++ b/' + chr(0x200C) + '.git/x',
]
MUTATION_CHARS = [' ', '\t', '\r', '"', '\\', '/', '.', '-', '+', '@', 'a', '0', '7', chr(0xE9), chr(0x1F600), '\n']


def random_patch(rng, seeds):
    lines = rng.choice(seeds).split('\n')
    for _ in range(rng.randint(0, 6)):
        k = rng.randrange(len(lines) + 1)
        op = rng.randrange(6)
        if op == 0 and lines:
            del lines[min(k, len(lines) - 1)]
        elif op == 1 and lines:
            lines.insert(k, lines[min(k, len(lines) - 1)])
        elif op in (2, 3):
            lines.insert(k, rng.choice(CORPUS_LINES))
        elif op == 4 and lines:
            i = min(k, len(lines) - 1)
            s = lines[i]
            at = rng.randrange(len(s) + 1)
            lines[i] = s[:at] + rng.choice(MUTATION_CHARS) + s[at + 1:]
        elif lines:
            i = min(k, len(lines) - 2)
            if i >= 0:
                lines[i], lines[i + 1] = lines[i + 1], lines[i]
    text = '\n'.join(lines)
    if rng.random() < 0.15:
        text = text.replace('\n', '\r\n')
    return text or 'x'


@unittest.skipUnless(shutil.which('node'), 'node is not on PATH')
class Differential(unittest.TestCase):
    def test_random_patches_agree_with_javascript(self):
        with open(VECTORS, encoding='utf-8') as f:
            v = json.load(f)
        seeds = [c['patch'] for c in v['audit'] if isinstance(c['patch'], str) and c['patch']]
        files_pool = [c['files'] for c in v['apply']]
        rng = random.Random(35)
        cases = []
        for n in range(600):
            patch = random_patch(rng, seeds)
            kind = n % 5
            if kind == 0:
                opts = rng.choice([{}, {'require_tests': True}, {'forbid_paths': ['x', '*.md', 'src/']}])
                cases.append({'op': 'audit', 'patch': patch, 'options': opts})
            elif kind == 1:
                cases.append({'op': 'apply', 'patch': patch, 'files': rng.choice(files_pool)})
            elif kind == 2:
                job = {'protocol': J, 'job_type': PA, 'patch': patch}
                if rng.random() < 0.5:
                    job['files'] = rng.choice(files_pool)
                cases.append({'op': 'run', 'job': job})
            elif kind == 3:
                fence = rng.choice(['```diff', '````patch', '``` diff ', '```'])
                cases.append({'op': 'parse', 'text': f'Audit please.\n{fence}\n{patch}\n```\n'})
            else:
                job = {'protocol': J, 'job_type': PA, 'patch': patch}
                try:
                    r = vh.run_patch_audit(job)
                except vh.HarnessValidationError:
                    continue
                if rng.random() < 0.5:
                    r['patch_audit']['unsafe_paths'] = []
                    r['patch_audit']['clean'] = r['patch_audit']['hunk_integrity_ok']
                cases.append({'op': 'verify', 'result': r, 'job': job})
        ours = [json.loads(json.dumps(self._ours(c))) for c in cases]
        proc = subprocess.run(['node', JS_RUNNER], input=json.dumps(cases, ensure_ascii=True).encode('ascii'),
                              capture_output=True, timeout=300)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode('utf-8', 'replace'))
        theirs = json.loads(proc.stdout.decode('utf-8'))
        self.assertEqual(len(theirs), len(cases))
        flagged = 0
        for c, a, b in zip(cases, ours, theirs):
            self.assertTrue(same(a, b), f'{c!r}\npython: {a!r}\njavascript: {b!r}')
            flagged += 'value' in a and a['value'].get('clean') is False
        self.assertGreater(flagged, 50)          # the generator reaches the interesting paths

    @staticmethod
    def _ours(c):
        op = c['op']
        if op == 'audit':
            return outcome(lambda: audit(c['patch'], **c['options']))
        if op == 'apply':
            return outcome(lambda: vh.check_patch_applies(c['patch'], c['files']))
        if op == 'run':
            return outcome(lambda: vh.run_patch_audit(c['job']))
        if op == 'parse':
            return outcome(lambda: vh.parse_job_spec(c['text']))
        return {'value': vh.verify_harness_result(c['result'], c['job'])}


def _w36_job_text(depth, smuggle=False):
    """A patch-audit job whose text nests `depth` deep (the object and depth - 1 arrays under x); smuggle: the arrays
    under a first `files` key that a second, empty `files` then replaces in the decoded value."""
    key = 'files' if smuggle else 'x'
    head = json.dumps({'protocol': J, 'job_type': PA, 'patch': modify('.github/workflows/ci.yml', new='run: x')})[:-1]
    tail = ',"files":{}}' if smuggle else '}'
    return head + f',"{key}":' + '[' * (depth - 1) + ']' * (depth - 1) + tail


BENIGN_JOB = {'protocol': J, 'job_type': PA, 'patch': modify()}


def wave36_cases():
    """The Wave 36 100k-fuzz root causes (A..E), each as a runner case and the outcome both clients must give (None:
    a value, compared with JavaScript's by the differential test)."""
    pa = modify()
    entry = {'protocol': J, 'service': 'repro-check', 'entry': 'a.py', 'files': [{'path': 'a.py', 'content': 'x'}]}
    result = vh.run_patch_audit(BENIGN_JOB)
    lone_paths = copy.deepcopy(result)
    lone_paths['patch_audit']['paths'] = ['\ud800']
    lone_lim = copy.deepcopy(result)
    lone_lim['limitations'] = ['\udfff']
    ref = lambda code, field: {'refused': {'code': code, 'field': field}}  # noqa: E731
    mismatch = lambda field: {'value': {'ok': False, 'code': 'audit_mismatch', 'field': field,  # noqa: E731
                                        'job_sha256': result['job_sha256'], 'verdict': 'clean'}}
    return [
        # A: an option given as null is checked, never read as left out
        ({'op': 'audit', 'patch': pa, 'options': {'forbid_paths': None}}, ref('bad_forbid_paths', 'forbid_paths')),
        ({'op': 'audit', 'patch': pa, 'options': {'require_tests': None}}, ref('bad_require_tests', 'require_tests')),
        ({'op': 'audit', 'patch': pa, 'options': {'require_tests': 'yes'}}, ref('bad_require_tests', 'require_tests')),
        ({'op': 'audit', 'patch': pa, 'options': {'forbid_paths': 'x'}}, ref('bad_forbid_paths', 'forbid_paths')),
        # B: files an object of text, checked before the patch is read
        ({'op': 'apply', 'patch': pa, 'files': None}, ref('bad_files', 'files')),
        ({'op': 'apply', 'patch': pa, 'files': ['README.md']}, ref('bad_files', 'files')),
        ({'op': 'apply', 'patch': pa, 'files': 'hello\n'}, ref('bad_files', 'files')),
        ({'op': 'apply', 'patch': pa, 'files': {'README.md': 5}}, ref('bad_content', 'README.md')),
        ({'op': 'apply', 'patch': pa, 'files': {'b': 1.5, 'a': {}}}, ref('bad_content', 'a')),
        ({'op': 'apply', 'patch': 'not a diff\n', 'files': {'README.md': None}}, ref('bad_content', 'README.md')),
        ({'op': 'apply', 'patch': pa, 'files': {}}, None),
        # C: a job's text nests at most JOB_JSON_DEPTH_MAX deep, whatever either parser could read
        ({'op': 'parse', 'text': _w36_job_text(32)}, ref('unknown_field', 'x')),
        ({'op': 'parse', 'text': _w36_job_text(33)}, ref('no_job', None)),
        ({'op': 'parse', 'text': _w36_job_text(30000) + '\n'}, ref('no_job', None)),
        ({'op': 'parse', 'text': _w36_job_text(40, True) + '\n' + json.dumps(BENIGN_JOB) + '\n'},
         {'value': vh.parse_job_spec(BENIGN_JOB)}),
        ({'op': 'parse', 'text': _w36_job_text(30000, True) + '\n' + json.dumps(BENIGN_JOB) + '\n'},
         {'value': vh.parse_job_spec(BENIGN_JOB)}),
        # D: a character Unicode 17 assigned (U+0C5C, U+1FA54) is refused as unassigned in Unicode 16 by both
        ({'op': 'parse', 'text': json.dumps({**entry, 'question': 'q ౜'})}, ref('bad_question', 'question')),
        ({'op': 'parse', 'text': json.dumps({**entry, 'question': '\U0001fa54'})}, ref('bad_question', 'question')),
        ({'op': 'parse', 'text': json.dumps({**entry, 'question': 'café \U0001f600?'})}, None),
        # E: a lone surrogate in a result is a mismatch, never an exception
        ({'op': 'verify', 'result': lone_paths, 'job': BENIGN_JOB}, mismatch('patch_audit.paths')),
        ({'op': 'verify', 'result': lone_lim, 'job': BENIGN_JOB}, mismatch('limitations')),
    ]


class Wave36Parity(unittest.TestCase):
    """The five root causes of the Wave 36 100k differential fuzz, closed in both clients."""

    def test_cases(self):
        for case, want in wave36_cases():
            got = Differential._ours(case)
            if want is not None:
                self.assertEqual(got, want, case['op'])
            else:
                self.assertIn('value', got, case)

    def test_unsafe_table_is_unicode_16(self):
        import unicodedata
        if unicodedata.unidata_version != vh.UNSAFE_RANGES_UNICODE:
            self.skipTest(f'unicodedata is {unicodedata.unidata_version}')
        ign = ((0x034F, 0x034F), (0x115F, 0x1160), (0x17B4, 0x17B5), (0x180B, 0x180F), (0x3164, 0x3164),
               (0xFE00, 0xFE0F), (0xFFA0, 0xFFA0), (0xE0100, 0xE01EF))
        for cp in range(0x110000):
            want = cp not in (9, 10, 13) and (unicodedata.category(chr(cp)) in ('Cc', 'Cf', 'Cs', 'Co', 'Cn')
                                              or any(lo <= cp <= hi for lo, hi in ign))
            if vh._unsafe_text(chr(cp)) != want:
                self.fail(f'U+{cp:04X}')

    def test_js_holds_the_same_table(self):
        import re
        with open(os.path.join(ROOT, 'js', 'src', 'harness.js'), encoding='utf-8') as f:
            src = f.read()
        body = re.search(r'\nconst UNSAFE_RANGES = \(\n(.*?)\);\n', src, re.S).group(1)
        self.assertEqual(''.join(re.findall(r"'([^']*)'", body)), vh._UNSAFE_RANGES)
        self.assertIn(f"UNSAFE_RANGES_UNICODE = '{vh.UNSAFE_RANGES_UNICODE}'", src)

    @unittest.skipUnless(shutil.which('node'), 'node is not on PATH')
    def test_javascript_agrees(self):
        cases = [c for c, _w in wave36_cases()]
        proc = subprocess.run(['node', JS_RUNNER], input=json.dumps(cases, ensure_ascii=True).encode('ascii'),
                              capture_output=True, timeout=300)
        self.assertEqual(proc.returncode, 0, proc.stderr.decode('utf-8', 'replace'))
        theirs = json.loads(proc.stdout.decode('utf-8'))
        for c, b in zip(cases, theirs):
            a = json.loads(json.dumps(Differential._ours(c)))
            self.assertTrue(same(a, b), f'{c["op"]}\npython: {a!r}\njavascript: {b!r}')


if __name__ == '__main__':
    unittest.main()
