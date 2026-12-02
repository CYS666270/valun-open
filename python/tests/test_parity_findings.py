"""Cross-language parity regression tests for spec/vectors/parity-findings/ (#9, #14)."""
import json
import subprocess
import unittest
from pathlib import Path

from valun import records

ROOT = Path(__file__).resolve().parents[2]
FINDINGS = ROOT / 'spec' / 'vectors' / 'parity-findings'


class ParityFindingsTest(unittest.TestCase):
    def test_receipt_parity_findings_agree_word_for_word_with_js(self):
        cases = sorted(FINDINGS.glob('*.json'))
        self.assertGreaterEqual(len(cases), 2)
        js_entry = (ROOT / 'js' / 'src' / 'index.js').as_uri()
        for path in cases:
            case = json.loads(path.read_text(encoding='utf-8'))
            self.assertEqual(case['kind'], 'receipt')
            py_out = json.loads(json.dumps(
                records.verify_note_receipt(case['args']['receipt'], now_ms=case['args']['now_ms'])
            ))
            script = (
                f"import fs from 'node:fs';"
                f"import {{verifyNoteReceipt}} from {json.dumps(js_entry)};"
                f"const c = JSON.parse(fs.readFileSync({json.dumps(str(path))}, 'utf8'));"
                f"process.stdout.write(JSON.stringify(verifyNoteReceipt(c.args.receipt, {{nowMs: c.args.now_ms}})));"
            )
            js_out = json.loads(subprocess.run(
                ['node', '--input-type=module', '-e', script],
                capture_output=True, text=True, check=True,
            ).stdout)
            self.assertEqual(py_out, js_out, path.name)
            self.assertFalse(py_out['valid'], path.name)
            backing_chk = next(c for c in py_out['signature_checks'] if c['check'] == 'backing.parties_and_units')
            self.assertFalse(backing_chk['ok'], path.name)


if __name__ == '__main__':
    unittest.main()
