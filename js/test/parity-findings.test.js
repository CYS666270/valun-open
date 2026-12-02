import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath, pathToFileURL} from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const RUNNER = path.join(ROOT, 'spec', 'vectors', 'parity_runner.mjs');
const {FINDINGS, loadCases, runCase} = await import(pathToFileURL(RUNNER).href);

test('Bounty #3 and Wave 33 parity-findings vectors (#9, #14) match expected verdicts in JS', async () => {
  const files = fs.readdirSync(FINDINGS).filter(f => f.endsWith('.json')).sort();
  assert.ok(files.length >= 18);
  const cases = loadCases();
  assert.ok(cases.length >= 250);
  for (const [where, c] of cases) {
    const out = await runCase(c);
    if (Object.hasOwn(c, 'expect')) {
      assert.deepEqual(out, c.expect, where);
    }
    if (where.startsWith('receipt-backing-')) {
      assert.equal(out.valid, false, where);
      assert.equal(out.status, 'invalid', where);
      const chk = out.signature_checks.find(x => x.check === 'backing.parties_and_units');
      assert.ok(chk, where);
      assert.equal(chk.ok, false, where);
    }
  }
});
