// valun-private/1 (spec/PROTOCOL.md section 21): the JavaScript twin of python/tests/test_private_envelope.py. Every
// shared vector (spec/vectors/private-envelope.json, written by the Python reference) byte for byte; the primitives
// against Node's OpenSSL (an independent secp256k1 ECDH, HMAC and HKDF); every adversarial swap; and, when a Python
// is on PATH, envelopes made by each language opened by the other with fresh random nonces.
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import {basis, bytesToHex, hexToBytes, privateEnvelope as pe, sha256, utf8} from '../src/index.js';
import {hmacSha256} from '../src/sha256.js';

const path = rel => fileURLToPath(new URL(rel, import.meta.url));
const V = JSON.parse(fs.readFileSync(path('../../spec/vectors/private-envelope.json'), 'utf8'));
const KEYS = V.keys, TESTNET = 'valun-testnet-1', MAINNET = 'valun-mainnet-1';
const secret = n => hexToBytes(KEYS[n].secret), pub = n => KEYS[n].pubkey;
const keyOf = v => (v === null || v === undefined ? null : Object.hasOwn(KEYS, v) ? KEYS[v].pubkey : v);
const secretOf = v => (v === null || v === undefined ? null : Object.hasOwn(KEYS, v) ? KEYS[v].secret : v);
const textOf = c => (Object.hasOwn(c, 'plaintext') ? c.plaintext : c.plaintext_repeat.unit.repeat(c.plaintext_repeat.times));
const code = fn => {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof pe.PrivateEnvelopeError, `a PrivateEnvelopeError, not ${e?.name}: ${e?.message}`);
    return e.code;
  }
  return 'opened';
};

test('constants and keys are the vectors\'', () => {
  const c = V.constants;
  assert.equal(c.prefix, pe.PREFIX);
  assert.deepEqual(c.field_kinds, [...pe.FIELD_KINDS]);
  assert.equal(c.nonce_bytes, pe.NONCE_BYTES);
  assert.equal(c.tag_bytes, pe.TAG_BYTES);
  assert.equal(c.max_plaintext_bytes, pe.MAX_PLAINTEXT_BYTES);
  assert.equal(c.max_envelope_chars, pe.MAX_ENVELOPE_CHARS);
  assert.deepEqual(c.codes, [...pe.CODES]);
  assert.equal(c.enc_info_hex, bytesToHex(utf8('valun-private/1/enc\x01')));
  assert.equal(c.mac_info_hex, bytesToHex(utf8('valun-private/1/mac\x01')));
  for (const [name, k] of Object.entries(KEYS)) assert.equal(bytesToHex(basis.publicKey(k.secret)), k.pubkey, name);
});

test('every encrypt vector, byte for byte (shared point, HKDF, keystream, ciphertext, tag, envelope)', () => {
  assert.ok(V.encrypt.length >= 12);
  for (const c of V.encrypt) {
    const text = textOf(c), nonce = hexToBytes(c.nonce), s = pub(c.sender), r = pub(c.recipient);
    assert.equal(utf8(text).length, c.plaintext_utf8_bytes, c.name);
    const z = pe.sharedPoint(secret(c.sender), r);
    assert.equal(bytesToHex(z), c.shared, `${c.name}: shared`);
    assert.equal(bytesToHex(pe.sharedPoint(secret(c.recipient), s)), c.shared, `${c.name}: both parties`);
    const [prk, encKey, macKey] = pe.deriveKeys(z, s, r, nonce);
    assert.deepEqual([bytesToHex(prk), bytesToHex(encKey), bytesToHex(macKey)], [c.prk, c.enc_key, c.mac_key], `${c.name}: keys`);
    assert.deepEqual(pe.deriveKeys(z, r, s, nonce).map(bytesToHex), [c.prk, c.enc_key, c.mac_key], `${c.name}: key order`);
    assert.equal(new TextDecoder().decode(pe.associatedData(c.network, s, r, c.field_kind, c.nonce)), c.aad, `${c.name}: aad`);
    assert.equal(bytesToHex(pe.keystream(encKey, nonce, 32)), c.keystream_block_0, `${c.name}: keystream`);
    const env = pe.encrypt(text, secret(c.sender), r, c.network, c.field_kind, {nonce});
    assert.equal(bytesToHex(sha256(utf8(env))), c.envelope_sha256, `${c.name}: envelope sha256`);
    assert.equal(env.length, c.envelope_chars);
    assert.equal(env.length, pe.envelopeChars(utf8(text).length, c.network, c.field_kind));
    if (Object.hasOwn(c, 'envelope')) {
      assert.equal(env, c.envelope, `${c.name}: envelope`);
      assert.equal(env.split(':')[6], c.ciphertext);
    }
    assert.equal(env.split(':')[7], c.tag);
    assert.equal(pe.decrypt(env, secret(c.recipient), c.network, c.field_kind, s), text, `${c.name}: recipient opens it`);
    assert.equal(pe.decrypt(env, secret(c.sender), c.network, c.field_kind, r, {expectedSender: s}), text, `${c.name}: sender opens it`);
  }
});

test('every refusal vector', () => {
  assert.ok(V.refuse.length >= 40);
  for (const c of V.refuse) {
    const got = code(() => pe.decrypt(c.envelope, secretOf(c.secret), c.network, c.field_kind, keyOf(c.peer),
      {expectedSender: keyOf(c.expected_sender)}));
    assert.equal(got, c.code, c.name);
  }
});

test('every encrypt refusal vector', () => {
  for (const c of V.refuse_encrypt) {
    const got = code(() => pe.encrypt(textOf(c), secretOf(c.secret), keyOf(c.recipient), c.network, c.field_kind,
      Object.hasOwn(c, 'nonce') ? {nonce: hexToBytes(c.nonce)} : {}));
    assert.equal(got, c.code, c.name);
  }
});

test('sizes for the server\'s field limits', () => {
  for (const c of V.sizes) {
    assert.equal(pe.envelopeChars(0, c.network, c.field_kind), c.empty_envelope_chars);
    const n = pe.maxPlaintextBytes(c.max_chars, c.network, c.field_kind);
    assert.equal(n, c.max_plaintext_bytes, JSON.stringify(c));
    if (n >= 0) {
      assert.ok(pe.envelopeChars(n, c.network, c.field_kind) <= c.max_chars);
      assert.ok(pe.envelopeChars(n + 1, c.network, c.field_kind) > c.max_chars);
    }
  }
});

test('deal fields: decryptDealFields and plaintextView give the Python results key for key, and change nothing', () => {
  for (const c of V.deal_fields) {
    const before = JSON.stringify(c.deal);
    for (const [who, want] of Object.entries(c.results)) {
      const got = who === 'bob_on_mainnet' ? pe.decryptDealFields(c.deal, KEYS.bob.secret, pub('bob'), MAINNET)
        : who === 'bob_without_key' ? pe.decryptDealFields(c.deal, null, pub('bob'), TESTNET)
          : pe.decryptDealFields(c.deal, KEYS[who].secret, pub(who), TESTNET);
      assert.equal(JSON.stringify(got), JSON.stringify(want), `${c.name}: ${who}`);
    }
    assert.equal(JSON.stringify(pe.plaintextView(c.deal, c.results.bob)), JSON.stringify(c.plaintext_view_for_bob), c.name);
    assert.equal(JSON.stringify(c.deal), before, `${c.name}: the view itself is never changed`);
  }
});

test('independent implementations: Node\'s OpenSSL agrees on HMAC-SHA256, HKDF-SHA256 and the secp256k1 shared point', () => {
  // RFC 4231 test cases 1, 2 and 6 (a key longer than the block)
  assert.equal(bytesToHex(hmacSha256(hexToBytes('0b'.repeat(20)), utf8('Hi There'))),
    'b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7');
  assert.equal(bytesToHex(hmacSha256(utf8('Jefe'), utf8('what do ya want for nothing?'))),
    '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843');
  assert.equal(bytesToHex(hmacSha256(hexToBytes('aa'.repeat(131)), utf8('Test Using Larger Than Block-Size Key - Hash Key First'))),
    '60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54');
  for (let i = 0; i < 200; i++) {
    const key = crypto.randomBytes(i % 3 === 0 ? 100 : 1 + (i % 64)), a = crypto.randomBytes(i * 7 % 300), b = crypto.randomBytes(i % 50);
    const want = crypto.createHmac('sha256', key).update(a).update(b).digest('hex');
    assert.equal(bytesToHex(hmacSha256(new Uint8Array(key), new Uint8Array(a), new Uint8Array(b))), want);
  }
  for (const c of V.encrypt) {
    // ECDH: OpenSSL computes x(secret · peer); the vectors' Z is that x with its parity byte
    const ecdh = crypto.createECDH('secp256k1');
    ecdh.setPrivateKey(Buffer.from(KEYS[c.sender].secret, 'hex'));
    assert.equal(ecdh.computeSecret(Buffer.from(pub(c.recipient), 'hex')).toString('hex'), c.shared.slice(2), `${c.name}: x(Z)`);
    // HKDF: OpenSSL's HKDF(salt = nonce, ikm = Z || 0 || lo || 0 || hi, info = label, 32) is enc_key and mac_key
    const [lo, hi] = [pub(c.sender), pub(c.recipient)].sort();
    const ikm = Buffer.concat([Buffer.from(c.shared, 'hex'), Buffer.from([0]), Buffer.from(lo), Buffer.from([0]), Buffer.from(hi)]);
    const salt = Buffer.from(c.nonce, 'hex');
    assert.equal(Buffer.from(crypto.hkdfSync('sha256', ikm, salt, 'valun-private/1/enc', 32)).toString('hex'), c.enc_key, `${c.name}: enc`);
    assert.equal(Buffer.from(crypto.hkdfSync('sha256', ikm, salt, 'valun-private/1/mac', 32)).toString('hex'), c.mac_key, `${c.name}: mac`);
  }
  // and the shared point of random key pairs: ours (both directions) against OpenSSL
  for (let i = 0; i < 12; i++) {
    const a = basis.generateSecret(), b = basis.generateSecret();
    const z = pe.sharedPoint(a, basis.publicKey(b));
    assert.deepEqual(pe.sharedPoint(b, basis.publicKey(a)), z);
    const ecdh = crypto.createECDH('secp256k1');
    ecdh.setPrivateKey(Buffer.from(a));
    assert.equal(ecdh.computeSecret(Buffer.from(basis.publicKey(b))).toString('hex'), bytesToHex(z.subarray(1)));
  }
});

test('the tag is checked before any byte is decrypted: a bad tag over non-UTF-8 bytes is bad_tag, not bad_plaintext', () => {
  const v = V.refuse.find(c => c.code === 'bad_plaintext');
  assert.equal(code(() => pe.decrypt(v.envelope, KEYS.bob.secret, TESTNET, 'description', pub('alice'))), 'bad_plaintext');
  const parts = v.envelope.split(':');
  parts[7] = parts[7].slice(0, -1) + (parts[7].endsWith('0') ? '1' : '0');
  assert.equal(code(() => pe.decrypt(parts.join(':'), KEYS.bob.secret, TESTNET, 'description', pub('alice'))), 'bad_tag');
});

test('every single-character change of an envelope is refused', () => {
  const env = pe.encrypt('Deliver one PDF.', secret('alice'), pub('bob'), TESTNET, 'deliverable_spec', {nonce: new Uint8Array(24)});
  for (let i = pe.PREFIX.length; i < env.length; i++) {
    if (env[i] === ':') continue;
    for (const ch of '0a_Z') {
      if (ch === env[i]) continue;
      const bad = env.slice(0, i) + ch + env.slice(i + 1);
      assert.notEqual(code(() => pe.decrypt(bad, secret('bob'), TESTNET, 'deliverable_spec', pub('alice'))), 'opened', `${i} ${ch}`);
    }
  }
});

test('a fresh nonce every time, random texts both ways, keys in either case, and the caller\'s buffers left intact', () => {
  const envs = new Set(Array.from({length: 20}, () => pe.encrypt('same text', secret('alice'), pub('bob'), TESTNET, 'description')));
  assert.equal(envs.size, 20);
  for (const e of envs) assert.equal(pe.decrypt(e, secret('bob'), TESTNET, 'description', pub('alice')), 'same text');
  const alphabet = [...'abc XYZ 019\n\t"\\:é漢字😀\u202e\ufeff\x00'];
  for (let i = 0; i < 60; i++) {
    const n = crypto.randomInt(0, 300);
    const text = Array.from({length: n}, () => alphabet[crypto.randomInt(0, alphabet.length)]).join('');
    const kind = pe.FIELD_KINDS[i % 3];
    const [a, b] = i % 2 ? ['alice', 'bob'] : ['bob', 'alice'];
    const env = pe.encrypt(text, secret(a), pub(b), TESTNET, kind);
    assert.ok(pe.isPrivateEnvelope(env));
    assert.equal(pe.decrypt(env, secret(b), TESTNET, kind, pub(a)), text);
    assert.equal(pe.decrypt(env, secret(a), TESTNET, kind, pub(b), {expectedSender: pub(a)}), text);
    assert.equal(pe.decrypt(env, KEYS[b].secret.toUpperCase(), TESTNET, kind, pub(a).toUpperCase()), text);
  }
  const mine = secret('alice'), copy = Uint8Array.from(mine);
  pe.encrypt('x', mine, pub('bob'), TESTNET, 'description');
  assert.deepEqual(mine, copy, 'the secret given is not zeroed (the module zeroes only its own copy)');
  assert.equal(code(() => pe.encrypt('\ud800 lone', secret('alice'), pub('bob'), TESTNET, 'description')), 'bad_plaintext');
});

test('an envelope is ASCII text the server and canonical JSON carry as it is', () => {
  const env = pe.encrypt('Ünïcödé "quoted"\n\u202e', secret('alice'), pub('bob'), TESTNET, 'description');
  assert.ok(/^[\x21-\x7e]+$/.test(env), 'printable ASCII only: no control, bidi or invisible character');
  assert.equal(JSON.stringify(env), `"${env}"`);
});

function python() {
  for (const exe of ['python', 'python3', 'py']) {
    const r = spawnSync(exe, ['-c', 'import sys; print(sys.version_info >= (3, 10))'], {encoding: 'utf8'});
    if (r.status === 0 && r.stdout.trim() === 'True') return exe;
  }
  return null;
}

test('live cross-language: Python opens envelopes JavaScript made, and JavaScript opens Python\'s (fresh nonces)', t => {
  const exe = python();
  if (exe === null) {
    t.skip('no Python 3.10+ on PATH');
    return;
  }
  const texts = ['A brief, ünïcödé ✓ 契約', '', 'x'.repeat(5000), '\ufeffBOM', 'line\nbreak\t"q"\\'];
  const fromJs = texts.map((text, i) => ({text, kind: pe.FIELD_KINDS[i % 3],
    envelope: pe.encrypt(text, secret('alice'), pub('bob'), TESTNET, pe.FIELD_KINDS[i % 3])}));
  const script = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(path('../../python/src'))})`,
    'from valun import private_envelope as pe',
    'job = json.loads(sys.stdin.buffer.read().decode("utf-8"))',   // bytes: -I ignores PYTHONIOENCODING (Windows: cp1252)
    'opened = [pe.decrypt(x["envelope"], job["bob"], "valun-testnet-1", x["kind"], job["alice_pub"]) for x in job["from_js"]]',
    'made = [pe.encrypt(x["text"], job["bob"], job["alice_pub"], "valun-testnet-1", x["kind"]) for x in job["from_js"]]',
    'sys.stdout.write(json.dumps({"opened": opened, "made": made}))',
  ].join('\n');
  const r = spawnSync(exe, ['-I', '-c', script], {encoding: 'utf8',
    input: JSON.stringify({bob: KEYS.bob.secret, alice_pub: pub('alice'), from_js: fromJs})});
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.deepEqual(out.opened, texts, 'Python opened every JavaScript envelope');
  out.made.forEach((env, i) => {
    assert.equal(pe.decrypt(env, secret('alice'), TESTNET, fromJs[i].kind, pub('bob'), {expectedSender: pub('bob')}), texts[i]);
    assert.notEqual(env, fromJs[i].envelope);
  });
});
