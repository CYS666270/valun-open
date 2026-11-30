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

// Bounty #3 (Drop 1): a 3,000-mutation differential fuzz found the two clients agreeing on every check name, ok, status and
// in_force of verifyMandateOffline, and wording a failed check's detail differently ("mandate envelope must contain
// exactly: ..." against "... must have exactly ..."). Since 0.8.16 both refuse in the same order and in the same words.
// fixtures/mandate-parity-python.json (written by fixtures/generate_python_fixtures.py) holds the Python client's whole
// report on each of several hundred mutations: every field of the shared vector deleted or replaced, several edits at
// once (the first problem in the shared order is the one reported), JSON text read by each client's strict reader,
// verification times, server keys, a revoked mandate and saved answers. This client must give the same report.
const PARITY = JSON.parse(readFileSync(new URL('./fixtures/mandate-parity-python.json', import.meta.url), 'utf8'));
/** A copy of `base` with the generator's edits ({path, value} or {path, delete}) applied in order. */
function edited(base, edits) {
  const value = structuredClone(base);
  for (const edit of edits) {
    let target = value;
    for (const step of edit.path.slice(0, -1)) target = target[step];
    const last = edit.path.at(-1);
    if (edit.delete) delete target[last];
    else target[last] = structuredClone(edit.value);
  }
  return value;
}
/** The input of a case: JSON text, a saved answer object, or a base envelope with edits. */
const parityInput = c => Object.hasOwn(c, 'text') ? c.text : Object.hasOwn(c, 'answer') ? c.answer : edited(PARITY.bases[c.base], c.edits);

test('Bounty #3: each mutated mandate gets the Python client\'s report: check names, ok and details word for word', () => {
  assert.ok(PARITY.cases.length >= 700, `the corpus holds ${PARITY.cases.length} cases`);
  const details = new Set(), statuses = new Set();
  for (const c of PARITY.cases) {
    const server_pubkey = Object.hasOwn(c, 'server_pubkey') ? c.server_pubkey : PARITY.server_pubkeys[c.base ?? 'vector'];
    const now = Object.hasOwn(c, 'now') ? c.now : PARITY.now_ms;
    const out = (c.fn === 'answer' ? verifyMandateAnswer : verifyMandateOffline)(parityInput(c), {server_pubkey, now});
    assert.deepEqual(out.checks.map(x => [x.name, x.ok]), c.report.checks.map(x => [x.name, x.ok]), `${c.name}: check names and ok`);
    assert.deepEqual(out.checks.map(x => x.detail), c.report.checks.map(x => x.detail), `${c.name}: details`);
    assert.deepEqual(out, c.report, c.name);
    for (const x of c.report.checks) if (!x.ok) details.add(x.detail);
    if (c.report.ok) statuses.add(c.report.status);
  }
  assert.ok(details.size >= 60, `${details.size} distinct failed-check details`);
  assert.deepEqual([...statuses].sort(), ['active', 'expired', 'not_yet_valid', 'revoked']);
});

test('Bounty #3: the corpus reaches the refusals that used to differ, and the verdicts that used to differ', () => {
  const report = name => {
    const c = PARITY.cases.find(x => x.name === name);
    assert.ok(c, name);
    return c.report;
  };
  const failed = r => r.checks.filter(x => !x.ok).map(x => x.detail);
  assert.deepEqual(failed(report('vector: body deleted')), ['mandate envelope must contain exactly: mandate_id body signatures revocation']);
  assert.deepEqual(failed(report('vector: body.caps.per_deal = null')), ['caps.per_deal must be a positive safe integer']);
  assert.deepEqual(failed(report('vector: valid_from on February 30')), ['invalid mandate date']);
  assert.deepEqual(failed(report('vector: a lone surrogate in the network')), ['a lone surrogate']);
  assert.deepEqual(failed(report('text: a bad escape')), ['invalid JSON string']);
  assert.deepEqual(failed(report('judged at "2026-12-01T00:00:00Z"')), ['now must be a canonical date']);
  assert.deepEqual(failed(report('judged at true')), ['invalid verification time']);
  // 0.8.15: JavaScript read 1e400 as Infinity, then null (so this verified, active), and Python refused it
  assert.deepEqual([report('text: lifetime 1e400 where null is signed').ok, failed(report('text: lifetime 1e400 where null is signed'))],
    [false, ['JSON number out of range']]);
  // 0.8.15: Python turned 1e20 ms into a datetime and failed with the platform's error; any finite time is now judged
  assert.deepEqual([report('judged at 1e+20').ok, report('judged at 1e+20').status], [true, 'expired']);
  assert.deepEqual([report('judged at -1e+20').ok, report('judged at -1e+20').status], [true, 'not_yet_valid']);
});
