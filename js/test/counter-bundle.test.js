// Wave 36 (WIRE-SPEC-W36 4): portable offline counter bundles (valun-counter-bundle/1). buildCounterBundle and
// verifyCounterBundle over spec/vectors/wave36-counter-bundle.json (generate_wave36_counter_bundle.py), which the Python
// client answers alike, verdict for verdict (python/tests/test_counter_bundle.py), and the properties no vector shows: no
// network is read, the arguments refused, the Python spellings, the card hash over the dishonor record.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';

import {
  COUNTER_BUNDLE_PROTOCOL, ValunError, buildCounterBundle, cardHashContent, dishonorRecordOf, presentment, verifyCardPacket,
  verifyCounterBundle,
} from '../src/index.js';

const VECTORS = JSON.parse(fs.readFileSync(new URL('../../spec/vectors/wave36-counter-bundle.json', import.meta.url), 'utf8'));
const clone = v => structuredClone(v);
const byName = name => {
  const c = VECTORS.cases.find(x => x.name === name);
  assert.ok(c, name);
  return c;
};
const FULL = 'a card whose dishonor record counts two certificates, and those certificates';
const ALONE = 'a counter alone (no card, no certificates)';

test('the vectors are of valun-counter-bundle/1 and cover every verdict code', () => {
  assert.equal(COUNTER_BUNDLE_PROTOCOL, 'valun-counter-bundle/1');
  assert.equal(VECTORS.protocol, COUNTER_BUNDLE_PROTOCOL);
  const codes = new Set(VECTORS.cases.map(c => c.expect.code));
  for (const code of [null, ...Object.keys(presentment.COUNTER_BUNDLE_PROBLEMS)]) assert.ok(codes.has(code), `no case gives ${code}`);
  assert.ok(VECTORS.cases.length >= 55);
  assert.ok(VECTORS.builds.length >= 5);
});

test('verifyCounterBundle gives every vector case its verdict, field for field (the Python verify_counter_bundle)', () => {
  for (const c of VECTORS.cases) {
    const got = verifyCounterBundle(clone(c.bundle), c.expected_network, c.now_ms);
    assert.deepStrictEqual(got, c.expect, c.name);
  }
});

test('buildCounterBundle builds every vector bundle, key for key (the Python build_counter_bundle)', () => {
  for (const b of VECTORS.builds) {
    const got = buildCounterBundle(clone(b.counter_read), {card: clone(b.card), protests: clone(b.protests)});
    assert.deepStrictEqual(got, b.expect, b.name);
    assert.deepStrictEqual(Object.keys(got), [...presentment.COUNTER_BUNDLE_FIELDS], b.name);
    assert.equal(JSON.stringify(got), JSON.stringify(b.expect), `${b.name}: key order`);
  }
});

test('a verified bundle reads no network, and reports the dishonor record it checked', () => {
  const real = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => { calls += 1; throw new Error('no network in an offline check'); };
  try {
    const full = byName(FULL);
    const v = verifyCounterBundle(clone(full.bundle), 'valun-testnet-1', full.now_ms);
    assert.equal(v.ok, true);
    assert.equal(v.offline, true);
    assert.equal(v.dishonored_count, 2);
    assert.equal(v.protests_verified, 2);
    assert.equal(v.card.dishonor_verified, 2);
    assert.equal(v.card.issuer_key_listed, true);
    assert.equal(v.issuer_id, VECTORS.issuer.id);
    assert.ok(v.limitations.some(x => x.includes('Directory key match: not checked offline')));
    const alone = byName(ALONE);
    assert.deepStrictEqual(verifyCounterBundle(clone(alone.bundle)), alone.expect);
  } finally {
    globalThis.fetch = real;
  }
  assert.equal(calls, 0);
});

test('a bundle written to JSON and read back verifies the same', () => {
  const full = byName(FULL);
  const text = JSON.stringify(full.bundle, null, 1);
  assert.deepStrictEqual(verifyCounterBundle(JSON.parse(text), null, full.now_ms), full.expect);
});

test("the card hash covers the dishonor record: erasing it is a card_hash_mismatch, as the server's cardHashOf", () => {
  const card = byName(FULL).bundle.card;
  assert.equal(verifyCardPacket(clone(card)).valid, true);
  assert.equal(dishonorRecordOf(card).count, 2);
  assert.deepStrictEqual(Object.keys(cardHashContent(card)), ['card', 'network', 'agent', 'mandate', 'dishonored_own_note']);
  const erased = clone(card);
  erased.dishonored_own_note = {count: 0, protests: []};
  assert.equal(verifyCardPacket(erased).code, 'card_hash_mismatch');
  const clean = byName('a counter with a clean card and no certificates').bundle.card;
  assert.deepStrictEqual(Object.keys(cardHashContent(clean)), ['card', 'network', 'agent', 'mandate']);
  for (const bad of [null, [], {count: 1, protests: []}, {count: '0', protests: []}, {count: 0}]) {
    assert.equal(dishonorRecordOf({...clean, dishonored_own_note: bad}), false, JSON.stringify(bad));
  }
  assert.equal(dishonorRecordOf({card: 1}), null);
  const arrayId = clone(card);
  arrayId.dishonored_own_note.protests[0].protest_id = [arrayId.dishonored_own_note.protests[0].protest_id];
  assert.equal(dishonorRecordOf(arrayId), false, 'an id is read as text only');
});

test('refused arguments: expectedNetwork that is not text, a read without a counter, a card or protests not of their form', () => {
  const alone = byName(ALONE);
  assert.throws(() => verifyCounterBundle(clone(alone.bundle), 7), TypeError);
  const refused = e => e instanceof ValunError && e.code === 'bad_arguments';
  for (const read of [null, 'vctr_3636363636363636', [], {}, {network: 'valun-testnet-1', active: false, counter: null}]) {
    assert.throws(() => buildCounterBundle(read), refused, JSON.stringify(read));
  }
  const b = VECTORS.builds[0];
  assert.throws(() => buildCounterBundle(clone(b.counter_read), {card: 'card'}), refused);
  assert.throws(() => buildCounterBundle(clone(b.counter_read), {protests: 'vpst_x'}), refused);
  assert.throws(() => buildCounterBundle(clone(b.counter_read), {protests: [{state: 'protested', protest: null}]}), refused);
});

test('the Python spellings are the same functions', () => {
  const b = VECTORS.builds[0];
  assert.deepStrictEqual(presentment.build_counter_bundle(clone(b.counter_read), {card: clone(b.card), protests: clone(b.protests)}), b.expect);
  const full = byName(FULL);
  assert.deepStrictEqual(presentment.verify_counter_bundle(clone(full.bundle), null, full.now_ms), full.expect);
  const pinned = byName('a card with a signed mandate and no pinned record key');
  const v = presentment.verify_counter_bundle(clone(pinned.bundle), null, pinned.now_ms, {mandate_record_pubkey: '02' + '11'.repeat(32)});
  assert.equal(v.card.code, 'invalid_signed_mandate', 'a pinned key is passed on to verifyCardPacket');
});
