"""The Python half of the patch-audit differential test: reads a JSON list of cases on standard input, each
{op: audit | apply | run | parse | verify, ...}, and writes the list of their outcomes ({value} or {refused: {code,
field}}) as JSON (ASCII) on standard output. js/test/patch-audit.test.js runs it over cases it generates and compares
each outcome with js/src/harness.js's; patch_audit_runner.mjs is the same runner over the JavaScript client.

  python -I spec/vectors/patch_audit_runner.py < cases.json
"""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(HERE, '..', '..', 'python', 'src'))
from valun import harness as vh  # noqa: E402


def answer(case):
    op = case['op']
    try:
        if op == 'audit':
            o = case.get('options') or {}
            return {'value': vh.audit_unified_patch(case['patch'], forbid_paths=o.get('forbid_paths', ()),
                                                    require_tests=o.get('require_tests', False))}
        if op == 'apply':
            return {'value': vh.check_patch_applies(case['patch'], case['files'])}
        if op == 'run':
            return {'value': vh.run_patch_audit(case['job'])}
        if op == 'parse':
            return {'value': vh.parse_job_spec(case['text'])}
        if op == 'verify':
            return {'value': vh.verify_harness_result(case['result'], case.get('job'))}
    except vh.HarnessValidationError as e:
        return {'refused': {'code': e.code, 'field': e.field}}
    raise ValueError(f'unknown op {op!r}')


def main():
    cases = json.loads(sys.stdin.buffer.read().decode('utf-8'))
    sys.stdout.buffer.write(json.dumps([answer(c) for c in cases], ensure_ascii=True).encode('ascii'))
    return 0


if __name__ == '__main__':
    sys.exit(main())
