import importlib.util
import json
import pathlib
import tempfile
import unittest

ROOT = pathlib.Path(__file__).resolve().parents[2]
SPEC = importlib.util.spec_from_file_location("verify_bounty_evidence", ROOT / "scripts" / "verify_bounty_evidence.py")
VBE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(VBE)


def sample_receipt(**overrides):
    base = {
        "evidence": "valun-stranger-challenge/1",
        "recorded_before_acting": True,
        "deal_id": "vd_85f68ed11f0dd3b6",
        "decision": "accept",
        "rationale": "Verified 20/20 offline signatures and active portable current-holder cover for full 3,000,000 nanoERG.",
        "scorecard": {"offline_checks": {"passed": 20, "total": 20}},
        "respond": {"sent": True, "result": {"status": "agreed"}},
    }
    base.update(overrides)
    return base


class VerifyBountyEvidenceTests(unittest.TestCase):
    def test_valid_accept_and_decline_pass(self):
        for dec in ("accept", "decline"):
            ok, probs = VBE.verify_evidence_text(json.dumps(sample_receipt(decision=dec)))
            self.assertTrue(ok, probs)
            self.assertEqual(probs, [])

    def test_leaked_tokens_and_secrets_fail_closed(self):
        for bad in (
            sample_receipt(rationale="Accidentally pasted vpo_1234567890abcdef token here"),
            sample_receipt(rationale="Agent token vpa_abcdef1234567890 leaked"),
            sample_receipt(respond={"sent": True, "headers": "Bearer secretTokenValue12345"}),
            sample_receipt(owner_token="my-raw-owner-secret"),
            sample_receipt(secret_key="ab" * 32),
        ):
            ok, probs = VBE.verify_evidence_text(json.dumps(bad))
            self.assertFalse(ok)
            self.assertTrue(probs)

    def test_schema_violations_rejected(self):
        for bad in (
            sample_receipt(evidence="wrong/1"),
            sample_receipt(recorded_before_acting=False),
            sample_receipt(deal_id="vd_short"),
            sample_receipt(decision="maybe"),
            sample_receipt(rationale="too short"),
            sample_receipt(scorecard=None),
            sample_receipt(respond={"sent": "yes"}),
        ):
            ok, probs = VBE.verify_evidence_text(json.dumps(bad))
            self.assertFalse(ok)
            self.assertTrue(probs)

    def test_cli_directory_scan(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = pathlib.Path(tmp)
            ev_dir = root / "evidence" / "stranger-challenge" / "alice"
            ev_dir.mkdir(parents=True)
            f = ev_dir / "outsider-evidence-vd_85f68ed11f0dd3b6.json"
            f.write_text(json.dumps(sample_receipt()), encoding="utf-8")
            self.assertEqual(VBE.main(["--root", str(root)]), 0)
            f.write_text(json.dumps(sample_receipt(rationale="leak vpo_abcdef0123456789")), encoding="utf-8")
            self.assertEqual(VBE.main(["--root", str(root)]), 1)


if __name__ == "__main__":
    unittest.main()
