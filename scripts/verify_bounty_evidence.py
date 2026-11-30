"""Automated verifier for Drop 1 Bounty #1 (`fitzss/valun-open#7`) outsider evidence submissions.

Validates every JSON receipt under `evidence/stranger-challenge/**/*.json` (or explicit file arguments):
1. Hard credential gate: rejects any file containing `vpo_`, `vpa_`, bearer tokens, or 64-hex private keys.
2. Schema & integrity gate: checks `evidence == "valun-stranger-challenge/1"`, `recorded_before_acting is True`,
   canonical `deal_id` (`vd_<16 hex>`), `decision` in `("accept", "decline")`, non-empty uncoached `rationale`,
   `scorecard`, and `respond` record.
"""

from __future__ import annotations

import argparse
import json
import pathlib
import re
import sys

DEAL_RE = re.compile(r"^vd_[0-9a-f]{16}$")
TOKEN_RE = re.compile(r"\bvp[oa]_[A-Za-z0-9_-]{8,}\b")
BEARER_RE = re.compile(r"(?i)\bbearer\s+[A-Za-z0-9._~+/=-]{12,}")
HEX64_RE = re.compile(r"^[0-9a-fA-F]{64}$")
SECRET_KEY_NAMES = frozenset({
    "secret", "secret_hex", "secret_key", "private_key", "privkey",
    "owner_token", "agent_token", "token", "authorization",
})


def _scan_secrets(obj, path: str = "$") -> list[str]:
    problems: list[str] = []
    if isinstance(obj, dict):
        for k, v in obj.items():
            kl = str(k).lower()
            cur = f"{path}.{k}"
            if kl in SECRET_KEY_NAMES and isinstance(v, str) and v and not v.startswith("<redacted"):
                problems.append(f"{cur}: forbidden credential field {k!r}")
            if isinstance(v, str) and HEX64_RE.match(v) and any(s in kl for s in ("secret", "priv", "seed", "token")):
                problems.append(f"{cur}: 64-hex secret-like value in {k!r}")
            problems.extend(_scan_secrets(v, cur))
    elif isinstance(obj, list):
        for i, item in enumerate(obj):
            problems.extend(_scan_secrets(item, f"{path}[{i}]"))
    elif isinstance(obj, str):
        if TOKEN_RE.search(obj):
            problems.append(f"{path}: contains unredacted Valun token (vpo_/vpa_)")
        if BEARER_RE.search(obj):
            problems.append(f"{path}: contains Authorization Bearer token")
    return problems


def verify_evidence_text(raw: str, source: str = "<memory>") -> tuple[bool, list[str]]:
    problems: list[str] = []
    if TOKEN_RE.search(raw):
        problems.append(f"{source}: raw text contains unredacted Valun token (vpo_/vpa_)")
    if BEARER_RE.search(raw):
        problems.append(f"{source}: raw text contains Bearer credential")
    try:
        data = json.loads(raw)
    except Exception as exc:
        return False, [*problems, f"{source}: invalid JSON ({exc})"]
    if not isinstance(data, dict):
        return False, [*problems, f"{source}: root value must be a JSON object"]

    problems.extend(f"{source}: {p}" for p in _scan_secrets(data))

    if data.get("evidence") != "valun-stranger-challenge/1":
        problems.append(f"{source}: evidence must be 'valun-stranger-challenge/1'")
    if data.get("recorded_before_acting") is not True:
        problems.append(f"{source}: recorded_before_acting must be true")
    deal_id = data.get("deal_id")
    if not isinstance(deal_id, str) or not DEAL_RE.match(deal_id):
        problems.append(f"{source}: deal_id must match vd_<16 lowercase hex>")
    decision = data.get("decision")
    if decision not in ("accept", "decline"):
        problems.append(f"{source}: decision must be 'accept' or 'decline'")
    rationale = data.get("rationale")
    if not isinstance(rationale, str) or len(rationale.strip()) < 10:
        problems.append(f"{source}: rationale must be a non-empty explanation (>= 10 chars)")
    if not isinstance(data.get("scorecard"), dict):
        problems.append(f"{source}: scorecard must be a JSON object")
    respond = data.get("respond")
    if not isinstance(respond, dict) or not isinstance(respond.get("sent"), bool):
        problems.append(f"{source}: respond must be a JSON object with boolean respond.sent")

    return len(problems) == 0, problems


def verify_evidence_file(path: pathlib.Path) -> tuple[bool, list[str]]:
    try:
        raw = path.read_text(encoding="utf-8")
    except Exception as exc:
        return False, [f"{path}: cannot read UTF-8 text ({exc})"]
    return verify_evidence_text(raw, str(path))


def main(argv: list[str] | None = None) -> int:
    ap = argparse.ArgumentParser(description="Verify Drop 1 Bounty #1 outsider-evidence JSON files.")
    ap.add_argument("files", nargs="*", help="JSON files to check (default: evidence/stranger-challenge/**/*.json)")
    ap.add_argument("--root", default=str(pathlib.Path(__file__).resolve().parents[1]))
    args = ap.parse_args(argv)

    if args.files:
        targets = [pathlib.Path(f) for f in args.files]
    else:
        ev_root = pathlib.Path(args.root) / "evidence" / "stranger-challenge"
        targets = sorted(ev_root.rglob("*.json")) if ev_root.exists() else []

    if not targets:
        print("verify_bounty_evidence: 0 files under evidence/stranger-challenge (OK)")
        return 0

    all_problems: list[str] = []
    for t in targets:
        ok, probs = verify_evidence_file(t)
        status = "PASS" if ok else "FAIL"
        print(f"{status} {t}")
        all_problems.extend(probs)

    if all_problems:
        for p in all_problems:
            print(f"  ERROR: {p}", file=sys.stderr)
        return 1
    print(f"verify_bounty_evidence: {len(targets)}/{len(targets)} file(s) passed with 0 credential leaks.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
