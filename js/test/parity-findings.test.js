import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {verifyNoteReceipt} from '../src/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DIR = path.join(ROOT, 'spec', 'vectors', 'parity-findings');

test('Bounty #3 parity-findings vectors (#9, #14) reject invalid backing tracker terms cleanly', () => {
  const files = fs.readdirSync(DIR).filter(f => f.endsWith('.json')).sort();
  assert.ok(files.length >= 2);
  for (const name of files) {
    const c = JSON.parse(fs.readFileSync(path.join(DIR, name), 'utf8'));
    const out = verifyNoteReceipt(c.args.receipt, {nowMs: c.args.now_ms});
    assert.equal(out.valid, false, name);
    assert.equal(out.status, 'invalid', name);
    const chk = out.signature_checks.find(x => x.check === 'backing.parties_and_units');
    assert.ok(chk, name);
    assert.equal(chk.ok, false, name);
  }
});
