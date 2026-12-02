"""Cross-language parity regression tests for spec/vectors/parity-findings/ and spec/vectors/wave33.json (#9, #14)."""
import json
import shutil
import subprocess
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
VEC = ROOT / 'spec' / 'vectors'
if str(VEC) not in sys.path:
    sys.path.insert(0, str(VEC))

import parity_runner  # noqa: E402


class ParityFindingsTest(unittest.TestCase):
    def test_every_parity_finding_matches_expected_verdict(self):
        files = sorted((VEC / 'parity-findings').glob('*.json'))
        self.assertGreaterEqual(len(files), 18)
        for path in files:
            for where, case in parity_runner.load_cases([str(path)]):
                got = parity_runner.run_case(case)
                if 'expect' in case:
                    self.assertEqual(got, case['expect'], where)
                if path.name.startswith('receipt-backing-'):
                    self.assertFalse(got['valid'], where)
                    chk = next(c for c in got['signature_checks'] if c['check'] == 'backing.parties_and_units')
                    self.assertFalse(chk['ok'], where)

    def test_python_and_js_verifiers_agree_across_all_vectors(self):
        node = shutil.which('node')
        if node is None:
            self.skipTest('node is not on PATH')
        proc = subprocess.run(
            [sys.executable, '-B', str(VEC / 'check_parity.py'), '--node', node],
            cwd=str(ROOT), capture_output=True, text=True, encoding='utf-8',
        )
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        last = (proc.stdout.strip().splitlines() or [''])[-1]
        self.assertRegex(last, r'^\d+ cases, 0 disagreements$')


if __name__ == '__main__':
    unittest.main()
