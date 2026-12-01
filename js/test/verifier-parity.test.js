// Cross-language verifier conformance: spec/vectors/verifier-parity.json against the JavaScript client. The vectors are
// the wave-31 red team's differential-fuzz findings (RT-L1, RT-M1, RT-I4, RT-L2 cases 1482-1490, 1515 and 1582, RT-L3,
// RT-L8) and their genuine twins; python/tests/test_verifier_parity.py replays the same file against the Python client,
// so one JSON text gets one verdict, and the same identity fields, in both. JSON.parse reads the file exactly as it reads
// a packet off the wire (1.0 is 1, 9007199254740993 is rounded), which is the point.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {test} from 'node:test';
import {basis, bytesToHex, canonical, canonicalStrict, CANONICAL_STRICT_DEPTH, hexToBytes, records, ValunError,
  verifyCardPacket, verifyNoteReceipt} from '../src/index.js';
import {VECTORS_DIR, vec} from './helpers.js';

const data = vec('verifier-parity.json');
const receipts = vec('note-receipts.json');
const SPECIAL = {NaN, Infinity, '-Infinity': -Infinity};
const arg = x => (Object.hasOwn(x, 'bytes') ? hexToBytes(x.bytes) : x.value);
const options = o => ({expectedDigest: o.expected_digest ?? null, expectedTrackerNft: o.expected_tracker_nft ?? null,
  mandate_record_pubkey: o.mandate_record_pubkey ?? null, now: o.now ?? null,
  ...(Object.hasOwn(o, 'strict_identity') ? {strict_identity: o.strict_identity} : {})});
const tryHex = fn => { try { return bytesToHex(fn()); } catch { return null; } };

test('verifier-parity.json keeps the number and text forms the two parsers read differently', () => {
  // JSON.parse cannot see them; the raw text must still carry them for the Python half of the suite.
  const raw = fs.readFileSync(VECTORS_DIR + 'verifier-parity.json', 'utf8');
  for (const form of ['"card": 1.0', '"per_deal": 30.0', '"zero": -0.0', '"unsafe": 9007199254740993', '"text": "\\ud800"']) {
    assert.ok(raw.includes(form), form);
  }
});

test('canonicalStrict: the shared value domain, and canonical() sorts keys the same way', () => {
  assert.equal(CANONICAL_STRICT_DEPTH, data.meta.canonical_strict_depth);
  for (const v of data.canonical_strict) {
    const value = JSON.parse(v.input_json);
    if (v.canonical === null) assert.throws(() => canonicalStrict(value), e => e instanceof ValunError && e.code === 'bad_terms', v.name);
    else assert.equal(canonicalStrict(value), v.canonical, v.name);
  }
  const keys = {'\u{E000}': 1, '\u{10000}': 2, '\u{FF01}': 3, '\u{1F600}': 4, e: 5};
  assert.equal(canonical(keys), canonicalStrict(keys));
  assert.deepEqual(Object.keys(JSON.parse(canonical(keys))), ['e', '\u{10000}', '\u{1F600}', '\u{E000}', '\u{FF01}']);
  for (const bad of [[1, , 2], undefined, 1n, new Date(0), Object.create({inherited: 1})]) {
    assert.throws(() => canonicalStrict(bad), e => e.code === 'bad_terms');
  }
});

test('verifyCardPacket gives every card vector its verdict and identity fields', () => {
  for (const v of data.cards) {
    const result = verifyCardPacket(structuredClone(v.card), options(v.options)), want = v.expect;
    assert.equal(result.valid, want.valid, `${v.name}: ${result.reason}`);
    assert.equal(result.edge_coverage, 'server_supplied_only', v.name);
    if (!want.valid) {
      assert.equal(result.code, want.code, v.name);
      assert.deepEqual(result.does_not_prove, data.meta.does_not_prove, v.name);
      continue;
    }
    for (const [key, value] of Object.entries(want)) {
      if (key === 'edges') {
        assert.deepEqual(result.edges.map(e => ({direction: e.direction, key_bound: e.key_bound, found: e.found, total: e.total})), value, v.name);
      } else if (key !== 'valid') assert.deepEqual(result[key], value, `${v.name}: ${key}`);
    }
    assert.equal(result.edge_count, result.edges.length, v.name);
    assert.equal(Object.hasOwn(result, 'signed_mandate'), Object.hasOwn(v.card, 'signed_mandate'), v.name);
  }
});

test('verifyCardPacket takes strictIdentity and strict_identity alike, and only booleans', () => {
  const v = data.cards.find(x => x.name.startsWith('fuzz 1483'));
  const base = {mandate_record_pubkey: v.options.mandate_record_pubkey, now: v.options.now};
  assert.equal(verifyCardPacket(structuredClone(v.card), base).valid, true);
  for (const flag of [{strictIdentity: true}, {strict_identity: true}]) {
    assert.equal(verifyCardPacket(structuredClone(v.card), {...base, ...flag}).code, 'unbound_agent_pubkeys');
  }
  for (const bad of [1, 'true', null]) {
    const r = verifyCardPacket(structuredClone(v.card), {...base, strictIdentity: bad});
    // null is no option at all (?? reads it as absent), as Python's default; anything else that is not a boolean is refused.
    assert.equal(r.valid, bad === null, String(bad));
  }
});

test('verifyNoteReceipt refuses every clock that is not whole Date milliseconds, as the Python client does', () => {
  const base = receipts.receipts[data.note_receipt_clocks.receipt], detail = data.meta.invalid_clock_detail;
  assert.equal(records.INVALID_CLOCK_DETAIL, detail);
  for (const v of data.note_receipt_clocks.cases) {
    const value = Object.hasOwn(v, 'now_ms') ? v.now_ms : SPECIAL[v.now_ms_special];
    const result = verifyNoteReceipt(structuredClone(base), {nowMs: value}), want = v.expect;
    if (want.invalid_clock) {
      assert.deepEqual(result, {valid: false, status: 'invalid', instrument_verified: false,
        signature_checks: [{check: 'clock', ok: false, detail}], errors: [`clock: ${detail}`], server_claims: null,
        reserve_proof: 'unavailable', live_collateral_proven_offline: false, limitations: [...records.NOTE_RECEIPT_LIMITS],
        reason: 'invalid_clock'}, v.name);
      continue;
    }
    assert.equal(Object.hasOwn(result, 'reason'), false, v.name);
    const c = result.server_claims;
    assert.deepEqual({invalid_clock: false, valid: result.valid, status: result.status, cover_by_signed_dates: c.cover_by_signed_dates,
      age_seconds: c.age_seconds, stale: c.stale}, want, v.name);
  }
  for (const nowMs of [null, undefined]) assert.equal(Object.hasOwn(verifyNoteReceipt(structuredClone(base), {nowMs}), 'reason'), false);
  assert.equal(Object.hasOwn(verifyNoteReceipt(structuredClone(base)), 'reason'), false);
});

test('basis inputs: malformed is false or refused, canonical twins give the same bytes as Python', () => {
  const b = data.basis;
  for (const x of b.verify) assert.equal(basis.verify(arg(x.signature), arg(x.message), arg(x.pubkey)), x.valid, x.name);
  for (const x of b.public_key) assert.equal(tryHex(() => basis.publicKey(arg(x.secret))), x.pubkey, x.name);
  for (const x of b.note_message) {
    const [i, r, nft] = [x.issuer, x.recipient, x.tracker_nft_id].map(hexToBytes);
    assert.equal(tryHex(() => basis.noteMessage(i, r, x.total, x.timestamp, nft)), x.message, x.name);
    if (x.message === null) assert.equal(tryHex(() => basis.priorAckMessage(i, r, x.total, 0, x.timestamp, nft)), null, x.name);
  }
  for (const x of b.debt_key) assert.equal(tryHex(() => basis.debtKey(arg(x.issuer), arg(x.recipient), x.denomination)), x.debt_key, x.name);
});
