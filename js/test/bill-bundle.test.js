// Wave 35 (WIRE-SPEC 4.2): portable offline bill bundles (valun-bill-bundle/1). buildBillBundle and verifyBillBundle
// over spec/vectors/wave35-bill-bundle.json (generate_wave35_bill_bundle.py), which the Python client answers alike,
// verdict for verdict (python/tests/test_bill_bundle.py), and the properties no vector shows: no network is read, the
// arguments refused, the Python spellings.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  BILL_BUNDLE_PROTOCOL, ValunError, buildBillBundle, presentment, verifyBillBundle,
} from '../src/index.js';

const VECTORS = JSON.parse(fs.readFileSync(new URL('../../spec/vectors/wave35-bill-bundle.json', import.meta.url), 'utf8'));
const clone = v => structuredClone(v);
const byName = name => {
  const c = VECTORS.cases.find(x => x.name === name);
  assert.ok(c, name);
  return c;
};

test('the vectors are of valun-bill-bundle/1 and cover every verdict code', () => {
  assert.equal(BILL_BUNDLE_PROTOCOL, 'valun-bill-bundle/1');
  assert.equal(VECTORS.protocol, BILL_BUNDLE_PROTOCOL);
  const codes = new Set(VECTORS.cases.map(c => c.expect.code));
  for (const code of [null, ...Object.keys(presentment.BUNDLE_PROBLEMS)]) assert.ok(codes.has(code), `no case gives ${code}`);
  assert.ok(VECTORS.cases.length >= 50);
  assert.ok(VECTORS.builds.length >= 5);
});

test('verifyBillBundle gives every vector case its verdict, field for field (the Python verify_bill_bundle)', () => {
  for (const c of VECTORS.cases) {
    const got = verifyBillBundle(clone(c.bundle), c.expected_network, c.now_ms);
    assert.deepStrictEqual(got, c.expect, c.name);
  }
});

test('buildBillBundle builds every vector bundle, key for key (the Python build_bill_bundle)', () => {
  for (const b of VECTORS.builds) {
    const got = buildBillBundle(clone(b.bill_view), {counterView: clone(b.counter_view), receipt: clone(b.receipt)});
    assert.deepStrictEqual(got, b.expect, b.name);
    assert.deepStrictEqual(Object.keys(got), [...presentment.BILL_BUNDLE_FIELDS], b.name);
    assert.equal(JSON.stringify(got), JSON.stringify(b.expect), `${b.name}: key order`);
  }
});

test('a verified bundle reads no network and does not depend on the clock without a receipt', async () => {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('no network in an offline check'); };
  try {
    const full = byName('bill, award, counter and receipt: portable cover verified');
    const v = verifyBillBundle(clone(full.bundle), 'valun-testnet-1', full.now_ms);
    assert.equal(v.ok, true);
    assert.equal(v.offline, true);
    assert.equal(v.covered_for_you, 60_000);
    assert.equal(v.receipt.holder_is_claimant, true);
    assert.equal(v.award.deal_id, v.receipt.origin_deal_id);
    assert.ok(v.limitations.some(x => x.includes('Directory key match: not checked offline')));
    const alone = byName('a bill alone (no award, counter or receipt)');
    assert.deepStrictEqual(verifyBillBundle(clone(alone.bundle)), alone.expect);
    assert.deepStrictEqual(verifyBillBundle(clone(alone.bundle), null, 'not a clock'), alone.expect);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(calls, 0);
});

test('a bundle written to JSON and read back verifies the same', () => {
  const full = byName('bill, award, counter and receipt: portable cover verified');
  const text = JSON.stringify(full.bundle, null, 1);
  assert.deepStrictEqual(verifyBillBundle(JSON.parse(text), null, full.now_ms), full.expect);
});

test('refused arguments: expectedNetwork that is not text, a view without a bill, a receipt that is not an object', () => {
  const alone = byName('a bill alone (no award, counter or receipt)');
  assert.throws(() => verifyBillBundle(clone(alone.bundle), 7), TypeError);
  for (const view of [null, 'vb_3535353535353535', [], {}]) {
    assert.throws(() => buildBillBundle(view), e => e instanceof ValunError && e.code === 'bad_arguments');
  }
  const b = VECTORS.builds[0];
  assert.throws(() => buildBillBundle(clone(b.bill_view), {receipt: 'receipt'}), e => e instanceof ValunError && e.code === 'bad_arguments');
  assert.throws(() => buildBillBundle(clone(b.bill_view), {counterView: 'vctr_x'}), e => e instanceof ValunError && e.code === 'bad_arguments');
  assert.throws(() => buildBillBundle(clone(b.bill_view), {counterView: {counter: {}, active: true}}),
    e => e instanceof ValunError && e.code === 'bad_arguments');
});

test('the Python spellings are the same functions', () => {
  const b = VECTORS.builds[0];
  assert.deepStrictEqual(presentment.build_bill_bundle(clone(b.bill_view), {counter_view: clone(b.counter_view), receipt: clone(b.receipt)}), b.expect);
  assert.equal(presentment.verify_bill_bundle, verifyBillBundle);
});
