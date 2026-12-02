// Wave 35 (valun 0.8.23; WIRE-SPEC-W35 section 3.2): js/src/harness.js against spec/vectors/wave35-patch-audit.json.
// Python valun.harness is the reference (python/tests/test_patch_audit.py replays the same file): every case here must
// give its expect exactly, field for field.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';

import * as h from '../src/harness.js';
import {harness} from '../src/index.js';

const V = JSON.parse(readFileSync(new URL('../../spec/vectors/wave35-patch-audit.json', import.meta.url), 'utf8'));

function outcome(fn) {
  try {
    return {value: fn()};
  } catch (e) {
    if (e instanceof h.HarnessValidationError) return {refused: {code: e.code, field: e.field}};
    throw e;
  }
}

test('the vector file has every section', () => {
  assert.equal(V.protocol, 'valun-spec-vectors/wave35-patch-audit');
  for (const [k, n] of [['paths', 40], ['audit', 90], ['apply', 20], ['jobs', 15], ['parse', 10], ['verify', 15],
    ['deliverables', 8]]) {
    assert.ok(V[k].length >= n, `${k}: ${V[k].length} < ${n}`);
  }
});

test('the index exports the harness module', () => {
  assert.equal(harness.runPatchAudit, h.runPatchAudit);
  assert.equal(harness.HARNESS_RESULT_PROTOCOL, 'valun-harness-result/1');
});

test('paths: isSensitivePath and isTestPath', () => {
  for (const c of V.paths) {
    assert.deepEqual([h.isSensitivePath(c.path, c.forbid_paths), h.isTestPath(c.path)], [c.sensitive, c.test], c.path);
  }
});

test('audit: auditUnifiedPatch', () => {
  for (const c of V.audit) assert.deepEqual(outcome(() => h.auditUnifiedPatch(c.patch, c.options)), c.expect, c.name);
});

test('audit: camelCase options give the snake_case answer', () => {
  for (const c of V.audit) {
    const o = {};
    if ('forbid_paths' in c.options) o.forbidPaths = c.options.forbid_paths;
    if ('require_tests' in c.options) o.requireTests = c.options.require_tests;
    assert.deepEqual(outcome(() => h.auditUnifiedPatch(c.patch, o)), c.expect, c.name);
  }
});

test('apply: checkPatchApplies', () => {
  for (const c of V.apply) assert.deepEqual(outcome(() => h.checkPatchApplies(c.patch, c.files)), c.expect, c.name);
});

test('jobs: runPatchAudit, and its result verifies against its job', () => {
  for (const c of V.jobs) {
    const got = outcome(() => h.runPatchAudit(c.job));
    assert.deepEqual(got, c.expect, c.name);
    if ('value' in got) assert.equal(h.verifyHarnessResult(got.value, c.job).ok, true, c.name);
  }
});

test('jobs: the same job, the same result', () => {
  for (const c of V.jobs) {
    if (!('value' in c.expect)) continue;
    assert.deepEqual(h.runPatchAudit(structuredClone(c.job)), h.runPatchAudit(structuredClone(c.job)), c.name);
  }
});

test('parse: parseJobSpec', () => {
  for (const c of V.parse) assert.deepEqual(outcome(() => h.parseJobSpec(c.text)), c.expect, c.name);
});

test('verify: verifyHarnessResult', () => {
  for (const c of V.verify) assert.deepEqual(h.verifyHarnessResult(c.result, c.job), c.expect, c.name);
});

test('verify: verifyDeliverable', () => {
  for (const c of V.deliverables) assert.deepEqual(h.verifyDeliverable(c.deliverable, c.job), c.expect, c.name);
});

test('verify: a tampered result is refused', () => {
  const c = V.jobs.find(j => 'value' in j.expect && j.expect.value.verdict === 'clean');
  assert.ok(c, 'a clean job vector');
  const r = structuredClone(c.expect.value);
  r.verdict = 'flagged';
  assert.equal(h.verifyHarnessResult(r, c.job).ok, false);
});
