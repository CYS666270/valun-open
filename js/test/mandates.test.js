// M-137 (Muse, QUEUE 490): a saved mandate answer verifies. valun_mandate show (and the Python `valun mandate show`, and
// GET /pilot/v1/mandates/{id}) give {mandate: envelope, status, room, ...}; passing that answer back to valun_mandate verify
// as `envelope` used to fail ("mandate envelope must have exactly ..."). verifyMandateAnswer now verifies the envelope in
// its "mandate" field, as strictly as verifyMandateOffline, and names the answer's other fields (unsigned server claims)
// as not checked; verifyMandateOffline itself still refuses anything but an exact envelope. The same cases as the Python
// client's python/tests/test_mandates.py. Offline: no profile, no network.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {test} from 'node:test';
import {ValunAgent, records, verifyMandateAnswer, verifyMandateOffline, parseMandateEnvelope} from '../src/index.js';

const vectorText = readFileSync(new URL('../../python/tests/fixtures/mandate-v1.json', import.meta.url), 'utf8');
const vector = JSON.parse(vectorText);
const key = vector.signatures.record.server_pubkey, mid = vector.mandate_id, NOW = '2026-12-01T00:00:00.000Z';
const room = {room_left: 1500000, reserved_by_offers: 500000, cover: {available: 2000000}};
const answer = {mandate: vector, status: 'active', room};      // what valun_mandate show returns
const verify = (value, {server_pubkey = key, now = NOW} = {}) => verifyMandateAnswer(value, {server_pubkey, now});
const without = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.includes(k)));

test('M-137: a saved answer verifies its envelope and names the unchecked fields', () => {
  const bare = verifyMandateOffline(vector, {server_pubkey: key, now: NOW});
  for (const given of [answer, JSON.stringify(answer), JSON.stringify(answer, null, 1)]) {
    const out = verify(given);
    assert.equal(out.ok, true, JSON.stringify(out.checks));
    assert.deepEqual([out.status, out.in_force, out.mandate_id], ['active', true, mid]);
    assert.deepEqual(out.answer_fields_not_checked, ['room', 'status']);
    assert.deepEqual(out.what_this_means, [...bare.what_this_means, records.MANDATE_ANSWER_WORDS]);
    assert.deepEqual(without(out, ['answer_fields_not_checked', 'what_this_means']), without(bare, ['what_this_means']));
  }
});

test('M-137: an envelope is verified exactly as verifyMandateOffline does', () => {
  for (const given of [vector, JSON.stringify(vector), vectorText]) {
    assert.deepEqual(verify(given), verifyMandateOffline(given, {server_pubkey: key, now: NOW}));
  }
  for (const other of [null, '02' + '11'.repeat(32)]) assert.equal(verify(answer, {server_pubkey: other}).ok, false);
});

test('M-137: only the mandate field counts, and a bare wrapper names no fields', () => {
  assert.deepEqual(verify({mandate: vector}).answer_fields_not_checked, []);
  const out = verify({...answer, zeta: 1, calls: [], acts_for: null});
  assert.equal(out.ok, true);
  assert.deepEqual(out.answer_fields_not_checked, ['acts_for', 'calls', 'room', 'status', 'zeta']);
});

test('M-137: the strict verifier still refuses an answer', () => {
  const out = verifyMandateOffline(answer, {server_pubkey: key, now: NOW});
  assert.equal(out.ok, false);
  assert.equal('answer_fields_not_checked' in out, false);
  assert.throws(() => parseMandateEnvelope(JSON.stringify(answer)));
});

test('M-137: a tampered envelope in an answer fails', () => {
  const tampered = structuredClone(answer);
  tampered.mandate.body.caps.per_deal += 1;
  const out = verify(tampered);
  assert.equal(out.ok, false);
  assert.deepEqual(out.answer_fields_not_checked, ['room', 'status']);
  assert.deepEqual(out.checks.filter(c => !c.ok).map(c => c.name), ['mandate_id', 'grant', 'ack', 'record']);
});

test('M-137: what is not an answer is not unwrapped', () => {
  for (const [name, value] of [
    ['envelope with a stray mandate key', {...vector, mandate: vector}],
    ['mandate as text', {mandate: JSON.stringify(vector), status: 'active'}],
    ['mandate null', {mandate: null, status: 'not_found'}],
    ['an answer inside an answer', {mandate: answer}],
    ['a list', [answer]]]) {
    for (const given of [value, JSON.stringify(value)]) {
      const out = verify(given);
      assert.equal(out.ok, false, name);
      assert.equal(out.status, 'invalid', name);
      if (name !== 'an answer inside an answer') assert.equal('answer_fields_not_checked' in out, false, name);
    }
  }
});

test('M-137: answer text is read as strictly as the Python client reads it', () => {
  const text = JSON.stringify(answer);
  const refused = {
    'a duplicate key of the answer': text.replace('"status":"active"', '"status":"active","status":"revoked"'),
    'a duplicate mandate': text.slice(0, -1) + ',"mandate":' + JSON.stringify(vector) + '}',
    'a duplicate key in the envelope': text.replace('"protocol":', '"protocol":"bad","protocol":'),
    'an escaped duplicate key': text.replace('"room":', '"r\\u006fom":1,"room":'),
    'NaN in an unsigned field': text.replace('"room_left":1500000', '"room_left":NaN'),
    '-Infinity in an unsigned field': text.replace('"room_left":1500000', '"room_left":-Infinity'),
    'nesting deeper than 24': text.slice(0, -1) + ',"deep":' + '['.repeat(24) + '0' + ']'.repeat(24) + '}',
    'trailing content': text + ' {}',
  };
  for (const [name, given] of Object.entries(refused)) {
    assert.notEqual(given, text, name);
    const out = verify(given);
    assert.equal(out.ok, false, name);
    assert.equal('answer_fields_not_checked' in out, false, name);
  }
  const deepest = verify(text.slice(0, -1) + ',"deep":' + '['.repeat(23) + '0' + ']'.repeat(23) + '}');   // 0 at depth 24
  assert.equal(deepest.ok, true);
  assert.deepEqual(deepest.answer_fields_not_checked, ['deep', 'room', 'status']);
});

test('M-137: valun_mandate show, its answer passed back as envelope, verifies', async () => {
  const client = {state: {server: 'https://valun.invalid', mandate_record_pubkey: key}, connected: true,
    async deal() {}, async complete() {}, async getMandate() { return structuredClone(answer); }};
  const agent = new ValunAgent(client, {processConsents: false});
  const shown = await agent.call('valun_mandate', {action: 'show', mandate_id: mid});
  assert.deepEqual(shown, answer);
  for (const text of [JSON.stringify(shown), JSON.stringify(shown, null, 1)]) {   // envelope is a string (its schema's type)
    const out = await agent.call('valun_mandate', {action: 'verify', envelope: text});
    assert.equal(out.ok, true, JSON.stringify(out.checks));
    assert.equal(out.mandate_id, mid);
    assert.deepEqual(out.answer_fields_not_checked, ['room', 'status']);
  }
  const bare = await agent.call('valun_mandate', {action: 'verify', envelope: JSON.stringify(vector)});
  assert.equal(bare.ok, true);
  assert.equal('answer_fields_not_checked' in bare, false);
  const byId = await agent.call('valun_mandate', {action: 'verify', mandate_id: mid});   // read strictly, as before
  assert.equal(byId.ok, true);
  assert.equal('answer_fields_not_checked' in byId, false);
});

test('M-137: the report words are the Python client\'s', () => {
  assert.equal(records.MANDATE_ANSWER_WORDS, 'Read from the "mandate" field of a saved mandate answer (what valun mandate show '
    + "and valun_mandate show print): the answer's other fields (answer_fields_not_checked) are the server's unsigned claims, "
    + 'not checked here.');
  assert.equal(records.verifyMandateAnswer, verifyMandateAnswer);
});
