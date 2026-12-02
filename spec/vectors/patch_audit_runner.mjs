// The JavaScript half of the patch-audit differential test: reads a JSON list of cases on standard input, each
// {op: audit | apply | run | parse | verify, ...}, and writes the list of their outcomes ({value} or {refused: {code,
// field}}) as JSON on standard output. python/tests/test_patch_audit.py runs it over cases it generates and compares
// each outcome with valun.harness's; patch_audit_runner.py is the same runner over the Python client.
//
//   node spec/vectors/patch_audit_runner.mjs < cases.json
import fs from 'node:fs';
import * as h from '../../js/src/harness.js';

function answer(c) {
  try {
    switch (c.op) {
      case 'audit': return {value: h.auditUnifiedPatch(c.patch, c.options ?? {})};
      case 'apply': return {value: h.checkPatchApplies(c.patch, c.files)};
      case 'run': return {value: h.runPatchAudit(c.job)};
      case 'parse': return {value: h.parseJobSpec(c.text)};
      case 'verify': return {value: h.verifyHarnessResult(c.result, c.job ?? null)};
      default: throw new Error(`unknown op ${c.op}`);
    }
  } catch (e) {
    if (e instanceof h.HarnessValidationError) return {refused: {code: e.code, field: e.field}};
    throw e;
  }
}

const cases = JSON.parse(fs.readFileSync(0, 'utf8'));
process.stdout.write(JSON.stringify(cases.map(answer)));
