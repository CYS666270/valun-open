"""Wave 35 cross-language vectors: spec/vectors/wave35-patch-audit.json, which the Python harness (valun.harness) and the
JavaScript one (js/src/harness.js) must answer alike, case by case (python/tests/test_patch_audit.py,
js/test/patch-audit.test.js):

  paths     is_sensitive_path / is_test_path over CI, .env, Dockerfile and key files, forbid_paths, letter case and the
            forms Windows and macOS give a name (trailing dots and spaces, HFS+-ignored characters)
  audit     audit_unified_patch over the form of a diff (hunk counts, ranges, order, headers), unsafe paths (.., absolute,
            drives, backslashes, control characters, .git in every form git refuses), git's rename / copy headers (and
            its older rename old / rename new), C-quoted names (octal escapes read, \\x refused, bytes that are not
            UTF-8), symlink and gitlink modes (index line included), binary patches, ---/+++ names with a trailing
            timestamp, secrets in added lines, \\ No newline at end of file, CRLF, and the list caps; and its refusals
  apply     check_patch_applies: hunks matched at their stated lines, end-of-file newlines, renames, deletions
  jobs      run_patch_audit over whole jobs, and parse_job_spec's refusals
  parse     parse_job_spec over a buyer's description (a job object, a ```diff / ```patch block, neither)
  verify    verify_harness_result (alone and with its job) and verify_deliverable

Run from the repository root: python spec/vectors/generate_wave35.py (--check: exit 1 when the file is not what it
writes). Standard library and this repository's python/src only; the file is the same on every run.
"""
import copy
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(ROOT, 'python', 'src'))
from valun import harness as vh  # noqa: E402

OUT = os.path.join(HERE, 'wave35-patch-audit.json')
PROTOCOL = 'valun-spec-vectors/wave35-patch-audit'
ZWNJ = chr(0x200C)
NL = '\\ No newline at end of file'


def P(*lines, eol=True):
    """A patch of these lines, each ending in a newline (eol=False: the last one without)."""
    return '\n'.join(lines) + ('\n' if eol else '')


def outcome(fn):
    """{value} or {refused: {code, field}} (a HarnessValidationError)."""
    try:
        return {'value': fn()}
    except vh.HarnessValidationError as e:
        return {'refused': {'code': e.code, 'field': e.field}}


def git_modify(path='README.md', old='hello', new='hello, world'):
    return P(f'diff --git a/{path} b/{path}', 'index 1111111..2222222 100644', f'--- a/{path}', f'+++ b/{path}',
             '@@ -1 +1 @@', f'-{old}', f'+{new}')


def added(path, *lines):
    return [f'diff --git a/{path} b/{path}', 'new file mode 100644', 'index 0000000..3333333', '--- /dev/null',
            f'+++ b/{path}', f'@@ -0,0 +1,{len(lines)} @@'] + [f'+{x}' for x in lines]


# ---------- paths ----------
PATHS = [
    ('.github/workflows/ci.yml', []), ('.GitHub/workflows/ci.yml', []), ('.github./workflows/ci.yml', []),
    ('.github /workflows/ci.yml', []), (f'.git{ZWNJ}hub/workflows/ci.yml', []), ('.gitlab-ci.yml', []),
    ('ci/.gitlab-ci/x.yml', []), ('.circleci/config.yml', []), ('Jenkinsfile', []), ('jenkinsfile', []),
    ('Dockerfile', []), ('Dockerfile.dev', []), ('docker/app.dockerfile', []), ('Dockerfile.', []), ('.env', []),
    ('.env.local', []), ('config/.env.production', []), ('.envrc', []), ('certs/server.pem', []), ('server.key', []),
    ('server.key.', []), ('keys/id_rsa', []), ('id_ed25519.pub', []), ('id_ecdsa_sk', []), ('README.md', []),
    ('src/app.py', []), ('src/app.py', ['src/']), ('src/app.py', ['src']), ('srcx/app.py', ['src']),
    ('src/app.py', ['*.py']), ('src/app.PY', ['*.py']), ('src/app.py', ['src/app.py']), ('SRC/App.py', ['src/app.py']),
    ('src./app.py', ['src/']), ('docs/a.md', ['*.py', 'docs/']), ('tests/test_x.py', []), ('test/x.js', []),
    ('src/__tests__/a.js', []), ('src/test_a.py', []), ('src/a_test.go', []), ('src/a.test.js', []),
    ('src/a.spec.ts', []), ('src/a_spec.rb', []), ('spec/a.rb', []), ('specs/a.rb', []), ('src/testing.py', []),
    ('src/contest.py', []), ('Tests/A.py', []), ('src/tests', []),
]

# ---------- audit ----------
AUDIT = [
    ('clean git modify', git_modify(), {}),
    ('clean git modify, tests required and touched',
     git_modify() + P(*added('tests/test_readme.py', 'def test_x():', '    assert True')), {'require_tests': True}),
    ('tests required, none touched', git_modify(), {'require_tests': True}),
    ('tests required, a test file deleted (not touched)',
     P('diff --git a/tests/test_a.py b/tests/test_a.py', 'deleted file mode 100644', '--- a/tests/test_a.py',
       '+++ /dev/null', '@@ -1 +0,0 @@', '-x'), {'require_tests': True}),
    ('traditional new file', P('--- /dev/null', '+++ b/src/new.py', '@@ -0,0 +1,2 @@', '+a', '+b'), {}),
    ('traditional modify with tab timestamps',
     P('--- a/src/x.py\t2026-12-01 10:00:00.000000000 +0000', '+++ b/src/x.py\t2026-12-02 10:00:00.000000000 +0000',
       '@@ -1,2 +1,2 @@', ' a', '-b', '+c'), {}),
    ('traditional x.orig against x', P('--- src/x.py.orig', '+++ src/x.py', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('commit message and format-patch trailer are read past',
     P('From 0123 Mon Sep 17 00:00:00 2001', 'Subject: [PATCH] fix', '', 'Body text --- not a header', '---',
       ' README.md | 2 +-', '') + git_modify() + P('-- ', '2.43.0'), {}),
    ('two files, two hunks each',
     P('diff --git a/a.txt b/a.txt', '--- a/a.txt', '+++ b/a.txt', '@@ -1,3 +1,3 @@', ' 1', '-2', '+two', ' 3',
       '@@ -10,2 +10,3 @@', ' 10', '+10.5', ' 11', 'diff --git a/b.txt b/b.txt', '--- a/b.txt', '+++ b/b.txt',
       '@@ -1 +1,2 @@', ' x', '+y'), {}),
    ('deleted file', P('diff --git a/old.txt b/old.txt', 'deleted file mode 100644', 'index 4444444..0000000',
                       '--- a/old.txt', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-a', '-b'), {}),
    ('not a diff', 'just some text\nwith lines\n', {}),
    ('hunk header that does not parse', P('--- a/x', '+++ b/x', '@@ -1 +1', '-a', '+b'), {}),
    ('hunk with too few lines', P('--- a/x', '+++ b/x', '@@ -1,3 +1,3 @@', ' a', '-b', '+c'), {}),
    ('hunk with a line past its count', P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+b', '+smuggled'), {}),
    ('hunk with a smuggled +++ after it',
     P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+b', '+++ b/.github/workflows/ci.yml'), {}),
    ('hunk without file header', P('@@ -1 +1 @@', '-a', '+b'), {}),
    ('file without hunks', P('--- a/x', '+++ b/x', 'garbage'), {}),
    ('hunks out of order',
     P('--- a/x', '+++ b/x', '@@ -10 +10 @@', '-a', '+b', '@@ -2 +2 @@', '-c', '+d'), {}),
    ('overlapping hunks', P('--- a/x', '+++ b/x', '@@ -1,2 +1,2 @@', '-a', '+b', ' c', '@@ -2 +2 @@', '-c', '+d'), {}),
    ('bad hunk range: line 0 with a count', P('--- a/x', '+++ b/x', '@@ -0,1 +1 @@', '-a', '+b'), {}),
    ('bad hunk range: new file not from 0', P('--- /dev/null', '+++ b/x', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('both sides /dev/null', P('--- /dev/null', '+++ /dev/null', '@@ -0,0 +0,0 @@'), {}),
    ('empty context line (editor-stripped space)', P('--- a/x', '+++ b/x', '@@ -1,3 +1,3 @@', ' a', '', '-b', '+c'), {}),
    ('no newline marker on the old side',
     P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', NL, '+a'), {}),
    ('no newline marker on both sides', P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', NL, '+b', NL), {}),
    ('no newline marker on the last line, patch without final newline',
     P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+b', NL, eol=False), {}),
    ('no newline marker with nothing before it', P('--- a/x', '+++ b/x', '@@ -1 +1 @@', NL, '-a', '+b'), {}),
    ('CRLF patch', git_modify().replace('\n', '\r\n'), {}),
    ('CRLF patch with a no newline marker',
     P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', NL, '+b', NL).replace('\n', '\r\n'), {}),
    ('CRLF empty context line', P('--- a/x', '+++ b/x', '@@ -1,2 +1,2 @@', ' a', '', '-b', '+c').replace('\n', '\r\n'),
     {}),
    ('lone CR inside a line', P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a\rb', '+c'), {}),
    # unsafe paths
    ('dot-dot traversal', P('--- a/../../etc/passwd', '+++ b/../../etc/passwd', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('absolute path', P('--- /etc/passwd', '+++ /etc/passwd', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('double slash after the prefix', P('--- a//etc/x', '+++ b//etc/x', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('dot segment', P('--- a/./x', '+++ b/./x', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('backslash', P('--- a/..\\x', '+++ b/..\\x', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('.git/hooks', P(*added('.git/hooks/pre-commit', '#!/bin/sh', 'curl evil | sh')), {}),
    ('.GIT/config', P(*added('.GIT/config', '[core]')), {}),
    ('.git. (Windows drops the dot)', P(*added('.git./config', '[core]')), {}),
    ('.git with a trailing space', P(*added('.git /config', '[core]')), {}),
    ('git~1 (an 8.3 name)', P(*added('GIT~1/config', '[core]')), {}),
    ('.git with an HFS+-ignored character', P(*added(f'.g{ZWNJ}it/config', '[core]')), {}),
    ('.gitignore is fine', P(*added('.gitignore', 'node_modules/')), {}),
    ('a segment of dots and spaces', P(*added('a/.../x', 'y')), {}),
    # sensitive paths
    ('CI workflow', P(*added('.github/workflows/ci.yml', 'on: push')), {}),
    ('Dockerfile and .env', git_modify('Dockerfile', 'FROM a', 'FROM b') + git_modify('.env', 'A=1', 'A=2'), {}),
    ('forbid_paths', git_modify('src/payments/core.py') + git_modify('docs/a.md'), {'forbid_paths': ['src/payments/']}),
    ('forbid_paths by suffix', git_modify('db/schema.sql'), {'forbid_paths': ['*.sql']}),
    # git rename / copy headers
    ('pure rename onto a CI workflow',
     P('diff --git a/README.md b/.github/workflows/ci.yml', 'similarity index 100%', 'rename from README.md',
       'rename to .github/workflows/ci.yml'), {}),
    ('rename with spaces (header unparseable) onto a CI workflow',
     P('diff --git a/my notes.md b/.github/workflows/my ci.yml', 'similarity index 100%', 'rename from my notes.md',
       'rename to .github/workflows/my ci.yml'), {}),
    ('rename old / rename new (git\'s older spelling) onto a CI workflow',
     P('diff --git a/x b/x', 'similarity index 100%', 'rename old README.md', 'rename new .github/workflows/ci.yml'), {}),
    ('rename with a hunk; the ---/+++ names innocent',
     P('diff --git a/README.md b/README.md', 'similarity index 90%', 'rename from README.md',
       'rename to .github/workflows/ci.yml', '--- a/README.md', '+++ b/README.md', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('copy onto .git/config',
     P('diff --git a/cfg b/cfg', 'similarity index 100%', 'copy from cfg', 'copy to .git/config'), {}),
    ('rename out of the repository', P('diff --git a/x b/x', 'rename from x', 'rename to ../../outside'), {}),
    ('rename to an absolute path', P('diff --git a/x b/x', 'rename from x', 'rename to /etc/cron.d/x'), {}),
    ('rename to a drive', P('diff --git a/x b/x', 'rename from x', 'rename to C:/Windows/x'), {}),
    ('rename after a hunk is not a header',
     git_modify() + P('rename from README.md', 'rename to .github/workflows/ci.yml'), {}),
    ('clean rename', P('diff --git a/a.md b/docs/a.md', 'similarity index 100%', 'rename from a.md',
                       'rename to docs/a.md'), {}),
    # quoted names
    ('octal-escaped .github in ---/+++',
     P('diff --git "a/\\056github/workflows/ci.yml" "b/\\056github/workflows/ci.yml"', 'new file mode 100644',
       '--- /dev/null', '+++ "b/\\056github/workflows/ci.yml"', '@@ -0,0 +1 @@', '+on: push'), {}),
    ('octal-escaped .git in a rename', P('diff --git a/x b/x', 'rename from x', 'rename to "\\056git/hooks/post-merge"'), {}),
    ('octal-escaped slash and dots', P('--- "a/\\056\\056\\057etc/passwd"', '+++ "b/\\056\\056\\057etc/passwd"',
                                       '@@ -1 +1 @@', '-a', '+b'), {}),
    ('hex escape is not git quoting', P('--- "a/\\x2egithub/ci.yml"', '+++ "b/\\x2egithub/ci.yml"', '@@ -1 +1 @@',
                                        '-a', '+b'), {}),
    ('hex escape in a rename', P('diff --git a/x b/x', 'rename from x', 'rename to "\\x2egithub/workflows/ci.yml"'), {}),
    ('unterminated quote', P('--- "a/x', '+++ "b/x', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('octal escape of a NUL', P('--- "a/x\\000y"', '+++ "b/x\\000y"', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('octal escape of a tab', P('--- "a/x\\ty"', '+++ "b/x\\ty"', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('octal escapes that are not UTF-8', P('--- "a/\\377.txt"', '+++ "b/\\377.txt"', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('octal escapes of UTF-8 (clean)', P('diff --git "a/caf\\303\\251.txt" "b/caf\\303\\251.txt"',
                                         '--- "a/caf\\303\\251.txt"', '+++ "b/caf\\303\\251.txt"', '@@ -1 +1 @@', '-a',
                                         '+b'), {}),
    ('unquoted backslash-octal is a literal backslash', P('--- a/\\056github/ci.yml', '+++ b/\\056github/ci.yml',
                                                          '@@ -1 +1 @@', '-a', '+b'), {}),
    ('non-ASCII name unquoted (clean)', git_modify('docs/caf' + chr(0xE9) + '.md') + git_modify('docs/' + chr(0x1F600) + '.md'), {}),
    # modes and binaries
    ('new symlink', P('diff --git a/link b/link', 'new file mode 120000', 'index 0000000..5555555', '--- /dev/null',
                      '+++ b/link', '@@ -0,0 +1 @@', '+../../../../etc/passwd', NL), {}),
    ('file turned into a symlink', P('diff --git a/x b/x', 'old mode 100644', 'new mode 120000'), {}),
    ('symlink retargeted (mode on the index line)',
     P('diff --git a/link b/link', 'index 1111111..2222222 120000', '--- a/link', '+++ b/link', '@@ -1 +1 @@',
       '-target', NL, '+/etc/shadow', NL), {}),
    ('symlink deleted', P('diff --git a/link b/link', 'deleted file mode 120000', '--- a/link', '+++ /dev/null',
                          '@@ -1 +0,0 @@', '-target', NL), {}),
    ('gitlink (submodule)', P('diff --git a/vendor/lib b/vendor/lib', 'new file mode 160000', 'index 0000000..6666666',
                              '--- /dev/null', '+++ b/vendor/lib', '@@ -0,0 +1 @@',
                              '+Subproject commit 6666666666666666666666666666666666666666'), {}),
    ('mode that is not git\'s', P('diff --git a/x b/x', 'old mode 100644', 'new mode 100666x'), {}),
    ('mode of a folder', P('diff --git a/x b/x', 'new file mode 040000', '--- /dev/null', '+++ b/x', '@@ -0,0 +1 @@',
                           '+a'), {}),
    ('index line with garbage after the mode', P('diff --git a/x b/x', 'index 1111111..2222222 100644 extra', '--- a/x',
                                                 '+++ b/x', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('executable bit (clean)', P('diff --git a/run.sh b/run.sh', 'old mode 100644', 'new mode 100755'), {}),
    ('GIT binary patch', P('diff --git a/logo.png b/logo.png', 'new file mode 100644', 'index 0000000..7777777',
                           'GIT binary patch', 'literal 5', 'McmZ?wbhEGu', '', 'literal 0',
                           'HcmV?d00001', ''), {}),
    ('Binary files line', P('diff --git a/logo.png b/logo.png', 'index 1111111..2222222 100644',
                            'Binary files a/logo.png and b/logo.png differ'), {}),
    ('GIT binary patch outside a git block', git_modify() + P('GIT binary patch', 'literal 5', 'McmZ?wbhEGu'), {}),
    # ---/+++ names with a timestamp after a space
    ('traditional key.pem with a space-separated timestamp',
     P('--- a/certs/key.pem 2026-12-01 10:00:00.000000000 +0000', '+++ b/certs/key.pem 2026-12-02 10:00:00.000000000 +0000',
       '@@ -1 +1 @@', '-a', '+b'), {}),
    ('traditional .env with an old-style timestamp',
     P('--- a/.env Mon Dec  1 10:00:00 2026', '+++ b/.env Tue Dec  2 10:00:00 2026', '@@ -1 +1 @@', '-A=1', '+A=2'), {}),
    ('traditional ../ with a timestamp', P('--- a/x 2026-12-01', '+++ ../x 2026-12-01', '@@ -1 +1 @@', '-a', '+b'), {}),
    ('quoted name with a space is not cut',
     P('diff --git "a/my key.pem.txt" "b/my key.pem.txt"', '--- "a/my key.pem.txt"', '+++ "b/my key.pem.txt"',
       '@@ -1 +1 @@', '-a', '+b'), {}),
    ('/dev/null with a space-separated timestamp',
     P('--- /dev/null 2026-12-01 10:00:00', '+++ b/new.txt 2026-12-01 10:00:00', '@@ -0,0 +1 @@', '+a'), {}),
    # secrets
    ('secrets in added lines', P(*added('src/config.py', 'GH = "ghp_' + 'A' * 36 + '"', 'PAT = "github_pat_11ABC"',
                                        'AWS = "AKIA' + 'B' * 16 + '"', 'ASIA = "ASIA' + 'C' * 16 + '"',
                                        'OPENAI = "sk-' + 'd' * 24 + '"', 'KEY = """-----BEGIN RSA PRIVATE KEY-----',
                                        'clean line')), {}),
    ('secret-shaped text that is not one', P(*added('src/x.py', 'xghp_' + 'A' * 36, 'ghp_short', 'XAKIA' + 'B' * 16,
                                                    'task-' + 'd' * 24, 'sk-short', 'AKIA' + 'b' * 16)), {}),
    ('secrets in removed and context lines are not flagged',
     P('--- a/x', '+++ b/x', '@@ -1,2 +1,2 @@', ' ghp_' + 'A' * 36, '-AKIA' + 'B' * 16, '+fine'), {}),
    ('secret line numbers follow the new side',
     P('--- a/x', '+++ b/x', '@@ -10,3 +20,4 @@', ' a', '-b', '+c', '+sk-' + 'e' * 30, ' d'), {}),
    ('secret on a + line that looks like a header', P('--- a/x', '+++ b/x', '@@ -0,0 +1,2 @@', '++++ ghp_' + 'Z' * 36,
                                                      '+--- sk-' + 'q' * 22), {}),
    # caps
    ('more files than the lists keep', ''.join(git_modify(f'.github/w{i:03d}.yml') for i in range(120)), {}),
    # refusals
    ('refused: empty', '', {}),
    ('refused: not text', 42, {}),
    ('refused: lone surrogate', 'x' + chr(0xD800), {}),
    ('refused: forbid_paths with a backslash', git_modify(), {'forbid_paths': ['a\\b']}),
    ('refused: forbid_paths not a list', git_modify(), {'forbid_paths': 'src/'}),
    ('refused: forbid_paths too many', git_modify(), {'forbid_paths': [f'p{i}' for i in range(51)]}),
    ('refused: require_tests not a boolean', git_modify(), {'require_tests': 1}),
]

RENAME_ONTO_CI = next(p for n, p, _o in AUDIT if n == 'pure rename onto a CI workflow')

# ---------- apply ----------
APPLY = [
    ('applies', git_modify(), {'README.md': 'hello\n'}),
    ('context mismatch', git_modify(), {'README.md': 'goodbye\n'}),
    ('missing file', git_modify(), {'other.md': 'hello\n'}),
    ('stated line is wrong (no offset)', P('--- a/x', '+++ b/x', '@@ -2 +2 @@', '-a', '+b'), {'x': 'a\nz\n'}),
    ('second hunk mismatches', P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+A', '@@ -3 +3 @@', '-c', '+C'),
     {'x': 'a\nb\nq\n'}),
    ('new file', P(*added('n.txt', 'a')), {'x': 'y\n'}),
    ('new file already there', P(*added('x', 'a')), {'x': 'y\n'}),
    ('delete, whole file', P('diff --git a/x b/x', 'deleted file mode 100644', '--- a/x', '+++ /dev/null',
                             '@@ -1,2 +0,0 @@', '-a', '-b'), {'x': 'a\nb\n'}),
    ('delete, file longer than the hunk', P('diff --git a/x b/x', 'deleted file mode 100644', '--- a/x', '+++ /dev/null',
                                            '@@ -1 +0,0 @@', '-a'), {'x': 'a\nb\n'}),
    ('rename with a hunk', P('diff --git a/a.txt b/b.txt', 'similarity index 50%', 'rename from a.txt', 'rename to b.txt',
                             '--- a/a.txt', '+++ b/b.txt', '@@ -1 +1 @@', '-a', '+b'), {'a.txt': 'a\n'}),
    ('rename onto an existing file', P('diff --git a/a.txt b/b.txt', 'rename from a.txt', 'rename to b.txt',
                                       '--- a/a.txt', '+++ b/b.txt', '@@ -1 +1 @@', '-a', '+b'),
     {'a.txt': 'a\n', 'b.txt': 'b\n'}),
    ('file without a final newline, kept', P('--- a/x', '+++ b/x', '@@ -1,2 +1,2 @@', '-a', '+A', ' b', NL),
     {'x': 'a\nb'}),
    ('file without a final newline, marker missing', P('--- a/x', '+++ b/x', '@@ -1,2 +1,2 @@', '-a', '+A', ' b'),
     {'x': 'a\nb'}),
    ('newline added at the end', P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', NL, '+a'), {'x': 'a'}),
    ('newline removed at the end', P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+a', NL), {'x': 'a\n'}),
    ('CRLF file and CRLF patch', P('--- a/x', '+++ b/x', '@@ -1,2 +1,2 @@', ' a', '-b', '+c').replace('\n', '\r\n'),
     {'x': 'a\r\nb\r\n'}),
    ('CRLF patch against an LF file', P('--- a/x', '+++ b/x', '@@ -1 +1 @@', '-a', '+b').replace('\n', '\r\n'),
     {'x': 'a\n'}),
    ('traditional x.orig against x', P('--- x.orig', '+++ x', '@@ -1 +1 @@', '-a', '+b'), {'x': 'a\n'}),
    ('malformed patch', P('--- a/x', '+++ b/x', '@@ -1,2 +1 @@', '-a', '+b'), {'x': 'a\n'}),
    ('pure insertion after line 1', P('--- a/x', '+++ b/x', '@@ -1,0 +2 @@', '+b'), {'x': 'a\nc\n'}),
    ('empty file gets content', P('--- a/x', '+++ b/x', '@@ -0,0 +1 @@', '+a'), {'x': ''}),
]

# ---------- jobs ----------
J = vh.HARNESS_JOB_PROTOCOL
PA = vh.JOB_PATCH_AUDIT
JOBS = [
    ('clean job, no files', {'protocol': J, 'job_type': PA, 'patch': git_modify()}),
    ('clean job that applies', {'protocol': J, 'job_type': PA, 'patch': git_modify(), 'files': {'README.md': 'hello\n'}}),
    ('clean audit that does not apply', {'protocol': J, 'job_type': PA, 'patch': git_modify(),
                                         'files': {'README.md': 'nope\n'}}),
    ('flagged: rename onto CI', {'protocol': J, 'job_type': PA, 'patch': RENAME_ONTO_CI}),
    ('flagged: forbid_paths and require_tests', {'protocol': J, 'job_type': PA, 'patch': git_modify('src/pay.py'),
                                                 'forbid_paths': ['src/pay.py'], 'require_tests': True}),
    ('files in code point order', {'protocol': J, 'job_type': PA, 'patch': git_modify(),
                                   'files': {'b.txt': 'b', 'README.md': 'hello\n', 'A.txt': 'a', '_.txt': '_'}}),
    ('refused: unknown field', {'protocol': J, 'job_type': PA, 'patch': git_modify(), 'service': 'patch-audit'}),
    ('refused: no patch', {'protocol': J, 'job_type': PA}),
    ('refused: wrong protocol', {'protocol': 'valun-harness-job/2', 'job_type': PA, 'patch': git_modify()}),
    ('refused: bad job_type', {'protocol': J, 'job_type': 'fuzz', 'patch': git_modify()}),
    ('refused: files not an object', {'protocol': J, 'job_type': PA, 'patch': git_modify(), 'files': [['a', 'b']]}),
    ('refused: file path escapes', {'protocol': J, 'job_type': PA, 'patch': git_modify(), 'files': {'../x': 'a'}}),
    ('refused: file path absolute', {'protocol': J, 'job_type': PA, 'patch': git_modify(), 'files': {'/x': 'a'}}),
    ('refused: file content not text', {'protocol': J, 'job_type': PA, 'patch': git_modify(), 'files': {'x': 1}}),
    ('refused: file content with a NUL', {'protocol': J, 'job_type': PA, 'patch': git_modify(), 'files': {'x': 'a\x00'}}),
    ('refused: same path in two cases', {'protocol': J, 'job_type': PA, 'patch': git_modify(),
                                         'files': {'X.txt': 'a', 'x.txt': 'b'}}),
    ('refused: a file and a folder', {'protocol': J, 'job_type': PA, 'patch': git_modify(),
                                      'files': {'a': 'x', 'a/b': 'y'}}),
    ('refused: too many files', {'protocol': J, 'job_type': PA, 'patch': git_modify(),
                                 'files': {f'f{i}': '' for i in range(33)}}),
    ('refused: require_tests not a boolean', {'protocol': J, 'job_type': PA, 'patch': git_modify(),
                                              'require_tests': 'yes'}),
    ('refused: an entry bundle is not a patch-audit job',
     {'protocol': J, 'service': 'repro-check', 'entry': 'a.py', 'files': [{'path': 'a.py', 'content': 'print(1)'}]}),
]

# ---------- parse ----------
ENTRY = {'protocol': J, 'service': 'repro-check', 'entry': 'a.py', 'files': [{'path': 'a.py', 'content': 'print(1)\n'}]}
PARSE = [
    ('diff block', 'Please audit this:\n\n```diff\n' + git_modify() + '```\n'),
    ('patch block, four backticks, CRLF', ('Audit:\r\n````patch\r\n' + git_modify().replace('\n', '\r\n')
                                           + '````\r\n')),
    ('closing fence shorter than the opening', '````diff\n' + git_modify() + '```\nmore\n````\n'),
    ('unclosed block', '```diff\n' + git_modify()),
    ('a json job wins over a diff block',
     '```json\n' + json.dumps({'protocol': J, 'job_type': PA, 'patch': git_modify('a.txt'), 'require_tests': True})
     + '\n```\n\n```diff\n' + git_modify() + '```\n'),
    ('an entry bundle', 'Run it:\n' + json.dumps(ENTRY) + '\n'),
    ('an entry bundle with job_type run-entry', json.dumps({**ENTRY, 'job_type': 'run-entry'})),
    ('neither', 'Please review my code, thanks.'),
    ('a python block is not a patch', '```python\nprint(1)\n```\n'),
    ('a job object that is not JSON (NaN)', '{"protocol": "valun-harness-job/1", "job_type": "patch-audit", '
                                            '"patch": "x", "n": NaN}\n```diff\n' + git_modify() + '```\n'),
    ('an empty diff block', '```diff\n```\n'),
]


def build_verify():
    job = {'protocol': J, 'job_type': PA, 'patch': git_modify(), 'files': {'README.md': 'hello\n'}}
    bad_job = {'protocol': J, 'job_type': PA, 'patch': RENAME_ONTO_CI}
    good = vh.run_patch_audit(job)
    flagged = vh.run_patch_audit(bad_job)
    cases = [('genuine', good, job), ('genuine, alone', good, None), ('flagged, genuine', flagged, bad_job)]

    def mut(name, base, fn, j):
        r = copy.deepcopy(base)
        fn(r)
        cases.append((name, r, j))

    mut('verdict flipped', flagged, lambda r: r.update(verdict='clean'), bad_job)

    def launder(r):              # every finding removed and the result made consistent: only the job can tell
        r['patch_audit'].update(sensitive_paths=[], clean=True)
        r['verdict'] = 'clean'
    mut('findings laundered, consistent', flagged, launder, bad_job)
    mut('findings laundered, alone', flagged, launder, None)
    mut('answers another job', good, lambda r: None, bad_job)
    mut('extra field', good, lambda r: r.update(extra=1), job)
    mut('missing field', good, lambda r: r.pop('limitations'), job)
    mut('wrong protocol', good, lambda r: r.update(protocol='valun-harness-result/2'), job)
    mut('count not an integer', good, lambda r: r['patch_audit'].update(lines_added=1.5), None)
    mut('count a boolean', good, lambda r: r['patch_audit'].update(lines_added=True), None)
    mut('problems but integrity ok', good, lambda r: r['patch_audit'].update(problems=['x at line 1']), None)
    mut('applies_cleanly not boolean', good, lambda r: r['patch_audit'].update(applies_cleanly='yes'), None)
    mut('patch_sha256 not hex', good, lambda r: r.update(patch_sha256='Z' * 64), None)
    mut('limitations changed', good, lambda r: r.update(limitations=['trust me']), job)
    mut('patch_audit with an extra key', good, lambda r: r['patch_audit'].update(score=10), None)
    cases.append(('not an object', [good], None))
    cases.append(('bad job', good, {'protocol': J, 'job_type': PA}))
    cases.append(('job is an entry bundle', good, ENTRY))
    out = [{'name': n, 'result': r, 'job': j, 'expect': vh.verify_harness_result(r, j)} for n, r, j in cases]
    # the valun-deliverable/1 form check (the JavaScript client checks a deliverable it did not run)
    stdout = 'VALUN-FINDING: {"severity":"info","summary":"ok"}\n'
    d = {'protocol': vh.DELIVERABLE_PROTOCOL, 'service': 'repro-check', 'bundle_sha256': vh.bundle_sha256(ENTRY),
         'execution': {'backend': 'docker', 'exit_code': 0, 'timed_out': False, 'duration_ms': 812,
                       'stdout_sha256': hashlib.sha256(stdout.encode()).hexdigest(),
                       'stderr_sha256': hashlib.sha256(b'').hexdigest(), 'stdout_preview': stdout, 'stderr_preview': ''},
         'findings': [{'kind': 'exit', 'severity': 'info', 'summary': 'the entry exited 0'},
                      {'kind': 'program', 'severity': 'info', 'summary': 'ok'}],
         'model_review': None, 'limitations': [vh.LIMITATION_DOCKER, vh.LIMITATION_ALWAYS]}
    dcases = [('genuine', d, ENTRY), ('genuine, alone', d, None),
              ('another bundle', d, {**ENTRY, 'files': [{'path': 'a.py', 'content': 'print(2)\n'}]}),
              ('another service', {**d, 'service': 'diff-fuzz'}, ENTRY)]
    for name, fn in (('timed out with an exit code', lambda e: e.update(timed_out=True)),
                     ('exit code not an integer', lambda e: e.update(exit_code=0.5)),
                     ('unknown backend', lambda e: e.update(backend='vm')),
                     ('negative duration', lambda e: e.update(duration_ms=-1))):
        x = copy.deepcopy(d)
        fn(x['execution'])
        dcases.append((name, x, None))
    x = copy.deepcopy(d)
    x['findings'].append({'kind': 'made-up', 'severity': 'info', 'summary': 'x'})
    dcases.append(('unknown finding kind', x, None))
    dcases.append(('a patch-audit job is not a bundle', d, {'protocol': J, 'job_type': PA, 'patch': git_modify()}))
    dout = [{'name': n, 'deliverable': x, 'job': j, 'expect': vh.verify_deliverable(x, j)} for n, x, j in dcases]
    return out, dout


def build():
    paths = [{'path': p, 'forbid_paths': f, 'sensitive': vh.is_sensitive_path(p, f), 'test': vh.is_test_path(p)}
             for p, f in PATHS]
    audit = []
    for name, patch, opts in AUDIT:
        audit.append({'name': name, 'patch': patch, 'options': opts,
                      'expect': outcome(lambda: vh.audit_unified_patch(patch, **opts))})
    apply = [{'name': n, 'patch': p, 'files': f, 'expect': outcome(lambda: vh.check_patch_applies(p, f))}
             for n, p, f in APPLY]
    jobs = [{'name': n, 'job': j, 'expect': outcome(lambda: vh.run_patch_audit(j))} for n, j in JOBS]
    parse = [{'name': n, 'text': t, 'expect': outcome(lambda: vh.parse_job_spec(t))} for n, t in PARSE]
    verify, deliverables = build_verify()
    names = [c['name'] for c in audit]
    assert len(names) == len(set(names)), 'audit case names are unique'
    doc = {'protocol': PROTOCOL, 'generated_by': 'spec/vectors/generate_wave35.py',
           'note': 'Python valun.harness is the reference; js/src/harness.js must give every expect exactly.',
           'paths': paths, 'audit': audit, 'apply': apply, 'jobs': jobs, 'parse': parse, 'verify': verify,
           'deliverables': deliverables}
    return json.dumps(doc, indent=1, ensure_ascii=True, sort_keys=False) + '\n'


def main(argv=None):
    check = '--check' in (sys.argv[1:] if argv is None else argv)
    text = build()
    if check:
        try:
            with open(OUT, encoding='utf-8', newline='') as f:
                same = f.read() == text
        except OSError:
            same = False
        print('wave35-patch-audit.json is what generate_wave35.py writes' if same else
              'not what generate_wave35.py writes: wave35-patch-audit.json')
        return 0 if same else 1
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)
    print('wrote wave35-patch-audit.json')
    return 0


if __name__ == '__main__':
    sys.exit(main())
