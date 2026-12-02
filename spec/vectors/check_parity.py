"""The cross-language verifier parity gate (Wave 33): every case of spec/vectors/wave33.json and
spec/vectors/parity-findings/*.json through the Python client (parity_runner.py) and the JavaScript client
(parity_runner.mjs, with node), answer by answer. Exit 0 with '<n> cases, 0 disagreements' when the two clients give the
same answer to every case and every answer is the one a case records (`expect`); exit 1 naming each case that differs.

    python spec/vectors/check_parity.py [--node NODE] [FILE...]

scripts/release.py check runs it, and CI (the fixtures job) does too, so a release never ships two clients that
disagree on a verdict. Standard library only."""
import argparse
import json
import os
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
import parity_runner  # noqa: E402


def js_answers(node, paths):
    r = subprocess.run([node, os.path.join(HERE, 'parity_runner.mjs'), *paths], capture_output=True, text=True,
                       encoding='utf-8', cwd=parity_runner.ROOT)
    if r.returncode != 0:
        raise SystemExit(f'the JavaScript runner failed ({r.returncode}): {r.stderr.strip()[:2000]}')
    return json.loads(r.stdout)


def disagreements(node='node', paths=None):
    """[(where, what, python answer, javascript answer)] and the number of cases."""
    cases = parity_runner.load_cases(paths)
    py = [parity_runner.run_case(c) for _w, c in cases]
    js = js_answers(node, paths or [])
    if len(js) != len(py):
        raise SystemExit(f'the JavaScript runner answered {len(js)} cases, the Python one {len(py)}')
    out = []
    for (where, case), a, b in zip(cases, py, js):
        if a != b:
            out.append((where, 'python and javascript differ', a, b))
        elif 'expect' in case and case['expect'] != a:
            out.append((where, 'both differ from the recorded expect', a, case['expect']))
    return out, len(cases)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--node', default='node')
    ap.add_argument('files', nargs='*')
    a = ap.parse_args(argv)
    bad, n = disagreements(a.node, a.files or None)
    for where, what, x, y in bad:
        print(f'DISAGREE {where}: {what}\n  {json.dumps(x, ensure_ascii=True)[:1500]}\n  {json.dumps(y, ensure_ascii=True)[:1500]}')
    print(f'{n} cases, {len(bad)} disagreements')
    return 1 if bad else 0


if __name__ == '__main__':
    sys.exit(main())
