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

// Wave 36: the five root causes of the 100k differential fuzz (python/tests/test_patch_audit.py Wave36Parity holds the
// same cases and runs them through both clients).
const J = h.HARNESS_JOB_PROTOCOL, PA = h.JOB_PATCH_AUDIT;
const modify = (path = 'README.md', neu = 'hello, world') => [`diff --git a/${path} b/${path}`, 'index 1111111..2222222 100644',
  `--- a/${path}`, `+++ b/${path}`, '@@ -1 +1 @@', '-hello', `+${neu}`, ''].join('\n');
const BENIGN = {protocol: J, job_type: PA, patch: modify()};
const ref = (code, field) => ({refused: {code, field}});
function jobText(depth, smuggle = false) {
  const head = JSON.stringify({protocol: J, job_type: PA, patch: modify('.github/workflows/ci.yml', 'run: x')}).slice(0, -1);
  return `${head},"${smuggle ? 'files' : 'x'}":${'['.repeat(depth - 1)}${']'.repeat(depth - 1)}${smuggle ? ',"files":{}}' : '}'}`;
}

test('wave 36 A: an audit option given as null is checked, never read as left out', () => {
  const pa = modify();
  assert.deepEqual(outcome(() => h.auditUnifiedPatch(pa, {forbid_paths: null})), ref('bad_forbid_paths', 'forbid_paths'));
  assert.deepEqual(outcome(() => h.auditUnifiedPatch(pa, {require_tests: null})), ref('bad_require_tests', 'require_tests'));
  assert.deepEqual(outcome(() => h.auditUnifiedPatch(pa, {forbidPaths: null})), ref('bad_forbid_paths', 'forbid_paths'));
  assert.deepEqual(outcome(() => h.auditUnifiedPatch(pa, {requireTests: 'yes'})), ref('bad_require_tests', 'require_tests'));
  assert.equal(h.auditUnifiedPatch(pa, {forbid_paths: undefined, require_tests: undefined}).clean, true);
});

test('wave 36 B: checkPatchApplies takes an object of text, checked before the patch is read', () => {
  const pa = modify();
  for (const files of [null, undefined, ['README.md'], 'hello\n', 5]) {
    assert.deepEqual(outcome(() => h.checkPatchApplies(pa, files)), ref('bad_files', 'files'), String(files));
  }
  assert.deepEqual(outcome(() => h.checkPatchApplies(pa, {'README.md': 5})), ref('bad_content', 'README.md'));
  assert.deepEqual(outcome(() => h.checkPatchApplies(pa, {b: 1.5, a: {}})), ref('bad_content', 'a'));
  assert.deepEqual(outcome(() => h.checkPatchApplies('not a diff\n', {'README.md': null})), ref('bad_content', 'README.md'));
  assert.deepEqual(h.checkPatchApplies(pa, {}), {applies_cleanly: false, apply_problems: ['missing_file: README.md']});
});

test('wave 36 C: a job text nesting deeper than JOB_JSON_DEPTH_MAX is not a job, whatever JSON.parse could read', () => {
  assert.equal(h.JOB_JSON_DEPTH_MAX, 32);
  assert.deepEqual(outcome(() => h.parseJobSpec(jobText(32))), ref('unknown_field', 'x'));
  assert.deepEqual(outcome(() => h.parseJobSpec(jobText(33))), ref('no_job', null));
  assert.deepEqual(outcome(() => h.parseJobSpec(`${jobText(30000)}\n`)), ref('no_job', null));
  for (const depth of [40, 30000]) {      // the deep first `files` a second one replaces: still counted in the text
    assert.deepEqual(h.parseJobSpec(`${jobText(depth, true)}\n${JSON.stringify(BENIGN)}\n`), h.parseJobSpec(BENIGN));
  }
});

test('wave 36 D: unsafe text is pinned to Unicode 16.0, not to the runtime\'s tables', () => {
  assert.equal(h.UNSAFE_RANGES_UNICODE, '16.0.0');
  const entry = q => ({protocol: J, service: 'repro-check', entry: 'a.py', files: [{path: 'a.py', content: 'x'}], question: q});
  for (const q of ['q ౜', '\u{1fa54}', 'a​b', '\ud800', '\u{e0001}']) {   // U+0C5C, U+1FA54: Unicode 17
    assert.deepEqual(outcome(() => h.validateHarnessJob(entry(q))), ref('bad_question', 'question'), q);
  }
  assert.equal(h.validateHarnessJob(entry('café \u{1f600}?\ttab\r\n')).question, 'café \u{1f600}?\ttab\r\n');
});

test('wave 36 E: a lone surrogate in a result is an audit_mismatch, never an exception', () => {
  const r = h.runPatchAudit(BENIGN);
  const want = field => ({ok: false, code: 'audit_mismatch', field, job_sha256: r.job_sha256, verdict: 'clean'});
  const paths = structuredClone(r);
  paths.patch_audit.paths = ['\ud800'];
  assert.deepEqual(h.verifyHarnessResult(paths, BENIGN), want('patch_audit.paths'));
  const lim = structuredClone(r);
  lim.limitations = ['\udfff'];
  assert.deepEqual(h.verifyHarnessResult(lim, BENIGN), want('limitations'));
});
