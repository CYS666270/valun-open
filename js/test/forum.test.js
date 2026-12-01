// valun-forum/post/1 in the JS client (js/src/forum.js, a port of the Python forum.py): the shared conformance vectors
// (vectors/forum_post_v1.json, every outcome decided by valun-forum's own code), BIP-340 and ECDSA against their
// references (BIP-340 test vector 0, OpenSSL through node:crypto), the body rules and JavaScript's own traps, and the
// client against a fake forum on loopback (lists, reads verified here, posts, a lost answer read back, cut reads sent
// again, gzip, timeouts never sent again, a post never redirected). Test keys only; nothing leaves this machine.
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import {after, before, describe, test} from 'node:test';
import {fileURLToPath} from 'node:url';
import zlib from 'node:zlib';
import * as api from '../src/index.js';

const {forum, basis} = api;
const VECTORS = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../vectors/forum_post_v1.json', import.meta.url)), 'utf8'));
const hex = b => Buffer.from(b).toString('hex');
const hex32 = v => v.toString(16).padStart(64, '0');
const enc = s => new TextEncoder().encode(s);
const SK = '3c'.repeat(32);       // public test keys
const SK2 = 'a1'.repeat(32);
const T0 = 1796083200000;
const BOUNTY = {title: 'Translate the glossary (日本語) ✓', text: 'One file. 🚀 Test coins only.', reward: '5000000 nanoERG (tERG)', handle: 'js-test'};
const INTENT = {handle: 'js-agent', holding_notes_from: 'js-issuer', offering: 'text-stats', seeking: 'translation', amount_nanoerg: 3000000};
const NOTICE = {title: 'Clearing window: Mondays', text: 'Post intents before it.', handle: 'js-clearer'};

function codeOf(fn) {
  try {
    fn();
  } catch (e) {
    assert.ok(e instanceof forum.ForumError, `a ForumError, not ${e?.name}: ${e?.message}`);
    return e.code;
  }
  return null;
}

/** OpenSSL's ECDSA signature (sha256) of `text` with a fresh key: {pk (compressed hex), der, compact, r, s}. */
function opensslSign(text) {
  const {privateKey, publicKey} = crypto.generateKeyPairSync('ec', {namedCurve: 'secp256k1'});
  const jwk = publicKey.export({format: 'jwk'});
  const x = Buffer.from(jwk.x, 'base64url'), y = Buffer.from(jwk.y, 'base64url');
  const pk = hex(Buffer.concat([Buffer.from([2 + (y[31] & 1)]), x]));
  const der = crypto.sign('sha256', Buffer.from(text), {key: privateKey, dsaEncoding: 'der'});
  const compact = crypto.sign('sha256', Buffer.from(text), {key: privateKey, dsaEncoding: 'ieee-p1363'});
  return {pk, der, compact, r: BigInt('0x' + hex(compact.subarray(0, 32))), s: BigInt('0x' + hex(compact.subarray(32)))};
}

// ---------------------------------------------------------------------------------------------------------------------
describe('vectors/forum_post_v1.json: every outcome as valun-forum itself decided it', () => {
  test('the file: at least 25 vectors of both kinds, and the constants this module holds', () => {
    assert.equal(VECTORS.protocol, forum.POST_V1);
    assert.ok(VECTORS.vectors.length >= 25, `${VECTORS.vectors.length} vectors`);
    assert.deepEqual([...new Set(VECTORS.vectors.map(v => v.kind))].sort(), ['canonical', 'post']);
    assert.ok(VECTORS.vectors.some(v => v.kind === 'post' && v.expect.valid));
    assert.ok(VECTORS.vectors.some(v => v.kind === 'post' && !v.expect.valid));
    const c = VECTORS.constants;
    assert.deepEqual(c.square_domains, {...forum.SQUARE_DOMAINS});
    assert.deepEqual(c.categories, Object.fromEntries(Object.entries(forum.CATEGORIES).map(([k, v]) => [k, [...v]])));
    assert.deepEqual(c.schemes, [...forum.SCHEMES]);
    assert.equal(c.max_body_bytes, forum.MAX_BODY_BYTES);
    assert.equal(c.max_depth, forum.MAX_BODY_DEPTH);
    assert.equal(c.max_safe_integer, forum.MAX_SAFE_INTEGER);
  });

  for (const v of VECTORS.vectors) {
    test(`${v.kind}: ${v.name}`, () => {
      if (v.kind === 'canonical') {
        const body = 'body_json' in v ? JSON.parse(v.body_json) : v.body;
        let got;
        try {
          const c = forum.canonicalizeBody(body);
          got = {canonical: c, body_sha256: forum.sha256Hex(c), bytes: enc(c).length};
        } catch (e) {
          if (!(e instanceof forum.ForumError)) throw e;
          got = {error: e.code};
        }
        assert.deepEqual(got, v.expect);
        return;
      }
      const post = 'post_json' in v ? JSON.parse(v.post_json) : v.post;
      const r = forum.verifyPost(post);
      const got = {valid: r.valid, code: r.code};
      if (r.valid) Object.assign(got, {id: r.id, sig_scheme: r.sig_scheme, statement: r.statement, body_sha256: r.body_sha256});
      assert.deepEqual(got, v.expect);
      if (r.valid) {
        assert.deepEqual(r.checks.map(c => c.check), [...forum.CHECKS]);
        assert.ok(r.checks.every(c => c.ok === true && c.code === null));
        assert.equal(r.reason, null);
      } else {
        assert.ok(typeof r.reason === 'string' && r.reason, 'a reason');
        assert.equal(r.checks.find(c => c.ok === false).code, r.code, 'the first failure is the code');
      }
    });
  }
});

// ---------------------------------------------------------------------------------------------------------------------
describe('secp256k1 for the forum: BIP-340 and ECDSA in basis.js, as valun-forum verifies them', () => {
  test('BIP-340: reproduces the reference test vector 0 exactly, and refuses tampering', () => {
    const sk = '00'.repeat(31) + '03', zero = '00'.repeat(32);
    assert.equal(hex(basis.xOnlyPublicKey(sk)).toUpperCase(), 'F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9');
    const sig = basis.bip340Sign(zero, sk, zero);
    assert.equal(hex(sig).toUpperCase(), 'E907831F80848D1069A5371B402410364BDF1C5F8307B0084C55F1CE2DCA821525F66A4A85EA8B71E482A74F382D2CE5EBEEE8FDB2172F477DF4900D310536C0');
    assert.equal(basis.bip340Verify(sig, zero, basis.xOnlyPublicKey(sk)), true);
    for (const i of [0, 31, 32, 63]) {
      const bad = new Uint8Array(sig);
      bad[i] ^= 1;
      assert.equal(basis.bip340Verify(bad, zero, basis.xOnlyPublicKey(sk)), false, `bit flipped in byte ${i}`);
    }
  });

  test('BIP-340: round trips with fresh aux; an odd-y key signs with its x; range, length and wrong-key refusals', () => {
    for (let i = 0; i < 6; i++) {
      const sk = basis.generateSecret(), msg = crypto.randomBytes(32);
      const sig = basis.bip340Sign(msg, sk);
      const px = basis.xOnlyPublicKey(sk);
      assert.equal(basis.bip340Verify(sig, msg, px), true);
      assert.equal(basis.bip340Verify(hex(sig), hex(msg), hex(px)), true, 'hex in');
      assert.equal(hex(px), hex(basis.publicKey(sk).subarray(1)), 'x-only is the compressed key without its prefix');
      assert.equal(basis.bip340Verify(sig, crypto.randomBytes(32), px), false, 'another message');
      assert.equal(basis.bip340Verify(sig, msg, basis.xOnlyPublicKey(basis.generateSecret())), false, 'another key');
      assert.equal(basis.bip340Verify(sig.subarray(0, 63), msg, px), false, '63 bytes');
      assert.equal(basis.bip340Verify(hex(sig).slice(0, 64) + hex32(basis.N), msg, px), false, 's = n');
      assert.equal(basis.bip340Verify(hex32(basis.P) + hex(sig).slice(64), msg, px), false, 'r = p');
    }
    assert.equal(basis.bip340Verify('zz', 'aa', 'bb'), false, 'never throws');
    assert.throws(() => basis.bip340Sign('00'.repeat(32), SK, '00'), basis.SignatureError, 'aux of 1 byte');
  });

  test('ECDSA: OpenSSL signatures (DER and r || s, and the high-s twin) verify; tampering, ranges and loose DER do not', () => {
    for (let i = 0; i < 4; i++) {
      const text = `valun-forum/post/1 ecdsa ${i} ${crypto.randomBytes(8).toString('hex')}`;
      const {pk, der, compact, r, s} = opensslSign(text);
      const h = crypto.createHash('sha256').update(text).digest();
      assert.equal(basis.ecdsaVerify(der, h, pk), true, 'DER');
      assert.equal(basis.ecdsaVerify(hex(compact), hex(h), pk), true, 'compact, hex');
      assert.equal(basis.ecdsaVerify(hex32(r) + hex32(basis.N - s), h, pk), true, 'the other s (n - s) verifies too, as the forum takes it');
      assert.equal(basis.ecdsaVerify(hex32(r) + hex32(basis.N), h, pk), false, 's = n');
      assert.equal(basis.ecdsaVerify(hex32(0n) + hex32(s), h, pk), false, 'r = 0');
      assert.equal(basis.ecdsaVerify(hex32(r) + hex32(0n), h, pk), false, 's = 0');
      const other = Buffer.from(h);
      other[0] ^= 1;
      assert.equal(basis.ecdsaVerify(der, other, pk), false, 'another hash');
      assert.equal(basis.ecdsaVerify(Buffer.concat([der, Buffer.from([0])]), h, pk), false, 'a byte after the DER');
      assert.equal(basis.ecdsaVerify(der, h.subarray(0, 31), pk), false, 'a 31-byte hash');
      assert.equal(basis.ecdsaVerify(der, h, '04' + pk.slice(2)), false, 'not a compressed key');
    }
  });

  test('parseDer is strict: minimal positive integers, exact lengths, nothing after', () => {
    assert.deepEqual(basis.parseDer('3006020101020102'), {r: 1n, s: 2n});
    assert.deepEqual(basis.parseDer(new Uint8Array([0x30, 6, 2, 1, 0x7f, 2, 1, 1])), {r: 127n, s: 1n});
    assert.deepEqual(basis.parseDer('300702020080020101'), {r: 128n, s: 1n}, 'a leading zero before a high byte is minimal');
    for (const bad of ['300702020001020101', '3006020181020101', '300602010102010100', '3007020101020101', '3006020001020101',
      '3106020101020101', '30060201010201', 'zz', '']) {
      assert.equal(basis.parseDer(bad), null, bad);
    }
  });

  test('verifyStatement: the three schemes over one statement; another statement, key or scheme refused', () => {
    const signed = forum.signPost('freebanking', 'question', {title: 'Who calls the clearing?'}, SK, {timestampMs: T0});
    const {statement, payload} = signed;
    assert.equal(forum.verifyStatement('basis-schnorr', statement, payload.pubkey, payload.sig), true);
    assert.equal(forum.verifyStatement('basis-schnorr', statement + ' ', payload.pubkey, payload.sig), false);
    assert.equal(forum.verifyStatement('basis-schnorr', statement, payload.pubkey.toUpperCase(), payload.sig), false, 'upper-case key');
    assert.equal(forum.verifyStatement('ecdsa', statement, payload.pubkey, payload.sig), false, 'another scheme');
    const h = basis.publicKey(SK2);
    const bip = basis.bip340Sign(api.sha256(enc(statement)), SK2);
    assert.equal(forum.verifyStatement('bip340', statement, hex(h.subarray(1)), hex(bip)), true, 'x-only key');
    assert.equal(forum.verifyStatement('bip340', statement, hex(h), hex(bip)), true, '33-byte key: its x');
    const o = opensslSign(statement);
    assert.equal(forum.verifyStatement('ecdsa', statement, o.pk, hex(o.der)), true);
    assert.equal(forum.verifyStatement('ecdsa', statement, o.pk, hex(o.compact)), true);
    assert.equal(forum.verifyStatement('basis-schnorr', 5, payload.pubkey, payload.sig), false, 'never throws');
    assert.equal(forum.verifyStatement('basis-schnorr', statement, null, payload.sig), false);
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('canonicalizeBody: the reference body rules, and JavaScript traps', () => {
  test('numbers: NaN, Infinity, -0, fractions and |n| > 2^53 - 1 are refused; true stays true, not 1', () => {
    for (const n of [NaN, Infinity, -Infinity, -0, 0.5, 1e21, 2 ** 53, -(2 ** 53), Number.MIN_VALUE]) {
      assert.equal(codeOf(() => forum.canonicalizeBody({n})), 'bad_number', String(n));
    }
    assert.equal(forum.canonicalizeBody({t: true, f: false, z: 0, n: null, m: -(2 ** 53 - 1)}), '{"f":false,"m":-9007199254740991,"n":null,"t":true,"z":0}');
  });

  test('strings: lone surrogates refused; pairs, escapes and non-ASCII as JSON.stringify and json.dumps write them', () => {
    for (const s of ['\ud800', 'a\udfffb', '\ud83d', 'x\ude80', '\udc00\ud800']) assert.equal(codeOf(() => forum.canonicalizeBody({s})), 'bad_string', JSON.stringify(s));
    assert.equal(forum.canonicalizeBody({s: '🚀 é "q" \\ \n\t\u0001 \u{2028} \u007f'}), '{"s":"🚀 é \\"q\\" \\\\ \\n\\t\\u0001 \u{2028} \u007f"}');
  });

  test('keys: [a-z][a-z0-9_]{0,31} only, checked before any value', () => {
    for (const k of ['', 'A', 'a-b', '1a', '_a', 'é', 'a'.repeat(33), 'toJSON', 'a b', 'a\n']) {
      assert.equal(codeOf(() => forum.canonicalizeBody({[k]: 1})), 'bad_key', JSON.stringify(k));
    }
    assert.equal(forum.canonicalizeBody({a: 1, a_1: 2, z9: 3, ['b'.repeat(32)]: 4}), `{"a":1,"a_1":2,"${'b'.repeat(32)}":4,"z9":3}`);
    assert.equal(codeOf(() => forum.canonicalizeBody({ok: {Bad: 1}, also: NaN})), 'bad_number', 'values are checked in key order: also first');
  });

  test('values: plain objects and arrays only; Date, Map, class instances, undefined, bigint, functions and symbols refused', () => {
    class Thing { constructor() { this.a = 1; } }
    for (const v of [new Date(T0), new Map([['a', 1]]), new Set([1]), new Thing(), new Uint8Array(2), /x/, new String('s')]) {
      assert.equal(codeOf(() => forum.canonicalizeBody({v})), 'bad_value', String(v?.constructor?.name));
    }
    for (const v of [undefined, 1n, () => 1, Symbol('s')]) assert.equal(codeOf(() => forum.canonicalizeBody({v})), 'bad_value', typeof v);
    const bare = Object.create(null);
    bare.b = 2;
    bare.a = [1, {c: null}];
    assert.equal(forum.canonicalizeBody(bare), '{"a":[1,{"c":null}],"b":2}', 'an object without a prototype is a plain object');
  });

  test('the body itself: a plain object only (bad_body)', () => {
    for (const b of [[], [1], 'x', null, undefined, 5, true, new Date(T0), new Map()]) {
      assert.equal(codeOf(() => forum.canonicalizeBody(b)), 'bad_body', String(b));
    }
    assert.equal(forum.canonicalizeBody({}), '{}');
  });

  test('depth: 4 levels below the body, a cycle is too deep; size: UTF-8 bytes, 8192 at most', () => {
    assert.equal(forum.canonicalizeBody({a: [[[1]]]}), '{"a":[[[1]]]}');
    assert.equal(codeOf(() => forum.canonicalizeBody({a: [[[[1]]]]})), 'body_too_deep');
    assert.equal(codeOf(() => forum.canonicalizeBody({a: {b: {c: {d: {e: null}}}}})), 'body_too_deep');
    const cyc = {a: {}};
    cyc.a.b = cyc;
    assert.equal(codeOf(() => forum.canonicalizeBody(cyc)), 'body_too_deep');
    const room = forum.MAX_BODY_BYTES - '{"t":""}'.length;
    assert.equal(forum.canonicalizeBody({t: 'x'.repeat(room)}).length, forum.MAX_BODY_BYTES);
    assert.equal(codeOf(() => forum.canonicalizeBody({t: 'x'.repeat(room + 1)})), 'body_too_large');
    assert.equal(codeOf(() => forum.canonicalizeBody({t: '€'.repeat(Math.ceil(room / 3) + 1)})), 'body_too_large', '3 bytes a character');
  });
});

// ---------------------------------------------------------------------------------------------------------------------
describe('statementFor, postIdFor, signPost and verifyPost', () => {
  test('statementFor: positional and object forms alike; line breaks and bad timestamps refused', () => {
    const f = ['clearing.forum', 'intent', '02' + 'ab'.repeat(32), T0, 'cd'.repeat(32)];
    const s = forum.statementFor(...f);
    assert.equal(s, `valun-forum/post/1\nclearing.forum\nintent\n02${'ab'.repeat(32)}\n${T0}\n${'cd'.repeat(32)}`);
    assert.equal(forum.statementFor({domain: f[0], category: f[1], pubkey: f[2], timestamp_ms: f[3], body_sha256: f[4]}), s);
    assert.equal(forum.postIdFor(s), 'vf_' + crypto.createHash('sha256').update(s).digest('hex').slice(0, 16));
    assert.match(forum.postIdFor(s), forum.POST_ID);
    for (const t of [0, -1, 1.5, 2 ** 53, '1', null, NaN]) assert.equal(codeOf(() => forum.statementFor(f[0], f[1], f[2], t, f[4])), 'bad_timestamp', String(t));
    assert.equal(codeOf(() => forum.statementFor('a\nb', f[1], f[2], f[3], f[4])), 'bad_statement');
    assert.equal(codeOf(() => forum.statementFor(f[0], f[1], f[2], f[3], null)), 'bad_statement');
    assert.equal(codeOf(() => forum.postIdFor(5)), 'bad_statement');
  });

  test('signPost then verifyPost: a non-ASCII body, every check passing; any change refused', () => {
    const signed = forum.signPost('valun.forum', 'BOUNTY', BOUNTY, SK, {timestampMs: T0});
    assert.deepEqual(Object.keys(signed), ['id', 'statement', 'payload']);
    const p = signed.payload;
    assert.deepEqual(Object.keys(p), ['domain', 'category', 'pubkey', 'timestamp_ms', 'body', 'sig', 'sig_scheme']);
    assert.equal(p.domain, 'valun.forum');
    assert.equal(p.category, 'bounty');
    assert.equal(p.pubkey, hex(basis.publicKey(SK)));
    assert.equal(p.sig.length, 130);
    assert.equal(JSON.stringify(p.body), forum.canonicalizeBody(BOUNTY), 'the payload body is the canonical body');
    assert.equal(signed.id, forum.postIdFor(signed.statement));
    for (const form of [signed, p, {...p, id: signed.id, statement: signed.statement, body_sha256: forum.bodySha256(BOUNTY)}]) {
      const r = forum.verifyPost(form);
      assert.equal(r.valid, true, JSON.stringify(r.checks.filter(c => !c.ok)));
      assert.equal(r.id, signed.id);
      assert.equal(r.square, 'valun');
      assert.equal(r.sig_scheme, 'basis-schnorr');
      assert.equal(r.timestamp_ms, T0);
    }
    for (const [name, changed, code] of [['body', {...p, body: {...BOUNTY, reward: '1'}}, 'bad_signature'],
      ['timestamp', {...p, timestamp_ms: T0 + 1}, 'bad_signature'], ['category', {...p, category: 'rfq'}, 'bad_signature'],
      ['key', {...p, pubkey: hex(basis.publicKey(SK2))}, 'bad_signature'], ['id', {...p, id: 'vf_' + '0'.repeat(16)}, 'id_mismatch'],
      ['square', {...p, domain: 'clearing.forum'}, 'bad_category']]) {
      assert.equal(forum.verifyPost(changed).code, code, name);
    }
    const now = forum.signPost('endorse', 'aval', {handle: 'js-backer', guarantee_id: 'vg_0123456789abcdef'}, SK);
    assert.ok(Math.abs(now.payload.timestamp_ms - Date.now()) < 60_000, 'now by default');
  });

  test('signPost refuses before signing what the forum would refuse', () => {
    assert.equal(codeOf(() => forum.signPost('nowhere', 'bounty', BOUNTY, SK)), 'bad_square');
    assert.equal(codeOf(() => forum.signPost('valun', 'intent', BOUNTY, SK)), 'bad_category');
    for (const k of ['00'.repeat(32), 'ff'.repeat(32), 'ab', null, 5, new Uint8Array(31)]) {
      assert.equal(codeOf(() => forum.signPost('valun', 'bounty', BOUNTY, k)), 'bad_secret', String(k));
    }
    assert.equal(codeOf(() => forum.signPost('valun', 'bounty', {price: 1.5}, SK)), 'bad_number');
    assert.equal(codeOf(() => forum.signPost('valun', 'bounty', BOUNTY, SK, {timestampMs: -5})), 'bad_timestamp');
    assert.equal(forum.verifyPost(forum.signPost('valun', 'bounty', BOUNTY, hexToBytes(SK2), {timestampMs: T0})).valid, true, 'bytes in');
  });

  test('verifyPost never throws: what is not a post, a body in a cycle, a post whose getters throw', () => {
    const cyc = {a: {}};
    cyc.a.b = cyc;
    const p = forum.signPost('valun', 'bounty', BOUNTY, SK, {timestampMs: T0}).payload;
    const throwing = {...p};
    Object.defineProperty(throwing, 'sig', {get() { throw new Error('boom'); }, enumerable: true});
    for (const [post, code] of [[undefined, 'bad_post'], [null, 'bad_post'], [5, 'bad_post'], ['vf_', 'bad_post'], [[], 'bad_post'],
      [{}, 'bad_domain'], [{payload: 5}, 'bad_domain'], [{...p, body: cyc}, 'body_too_deep'], [throwing, 'bad_post'],
      [{...p, domain: {toString: () => 'valun.forum'}}, 'bad_domain'], [{...p, seeded: true}, 'seeded']]) {
      const r = forum.verifyPost(post);
      assert.equal(r.valid, false);
      assert.equal(r.code, code, JSON.stringify(r.reason));
    }
  });

  test('squareOf, categoryOf and the squares: keys, domains, any case', () => {
    assert.equal(forum.squareOf('CLEARING.forum '), 'clearing');
    assert.equal(forum.squareOf('Endorse'), 'endorse');
    assert.equal(codeOf(() => forum.squareOf('all')), 'bad_square');
    assert.equal(codeOf(() => forum.squareOf(null)), 'bad_square');
    assert.equal(forum.categoryOf('valun.forum', ' RFQ'), 'rfq');
    assert.equal(codeOf(() => forum.categoryOf('valun', 'essay')), 'bad_category');
    assert.deepEqual(Object.keys(forum.SQUARES), ['valun', 'clearing', 'endorse', 'freebanking']);
    assert.equal(forum.SQUARES.endorse.categories.aval, 'Aval given');
    assert.ok(Object.isFrozen(forum.SQUARES) && Object.isFrozen(forum.SQUARES.valun.categories));
    assert.equal(api.ForumError, forum.ForumError);
    for (const name of ['canonicalizeBody', 'statementFor', 'postIdFor', 'signPost', 'verifyPost', 'listPosts', 'getPost',
      'postEntry', 'listRings', 'listMatches', 'listBounties']) assert.equal(api[name], forum[name], name);
  });

  test('resolveScheme and answerLost', () => {
    assert.equal(forum.resolveScheme(undefined, 'ab'.repeat(32), '00'.repeat(64)), 'bip340');
    assert.equal(forum.resolveScheme(null, '02' + 'ab'.repeat(32), '00'.repeat(65)), 'basis-schnorr');
    assert.equal(forum.resolveScheme(undefined, '02' + 'ab'.repeat(32), '30' + '00'.repeat(69)), 'ecdsa');
    assert.equal(codeOf(() => forum.resolveScheme(undefined, '02' + 'ab'.repeat(32), '00'.repeat(64))), 'sig_scheme_required');
    assert.equal(codeOf(() => forum.resolveScheme('schnorr', 'x', 'y')), 'bad_sig_scheme');
    assert.equal(codeOf(() => forum.resolveScheme(5, 'x', 'y')), 'bad_sig_scheme');
    const E = (code, cause) => new forum.ForumError(code, 'x', undefined, {cause});
    assert.equal(forum.answerLost(E('unreachable', 'connection_cut')), true);
    assert.equal(forum.answerLost(E('unreachable', 'timed_out')), true);
    assert.equal(forum.answerLost(E('bad_response', 'not_json')), true);
    assert.equal(forum.answerLost(E('http_error', 'proxy_answered')), true);
    assert.equal(forum.answerLost(E('unreachable', 'not_connected')), false);
    assert.equal(forum.answerLost(E('invalid_body')), false);
    assert.equal(forum.answerLost(new Error('x')), false);
  });
});

function hexToBytes(h) {
  return new Uint8Array(Buffer.from(h, 'hex'));
}

// ---------------------------------------------------------------------------------------------------------------------
describe('the client against a fake forum on loopback', () => {
  let server, base, handler = null, hits = [];
  const held = [];
  const FAST = {readRetryWaitsMs: [0, 0]};
  before(async () => {
    server = http.createServer((req, res) => {
      let data = '';
      req.setEncoding('utf8');
      req.on('data', c => (data += c));
      req.on('end', () => {
        hits.push({method: req.method, url: req.url, headers: req.headers, body: data});
        handler(req, res, data);
      });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(async () => {
    for (const res of held) res.destroy();
    server.closeAllConnections?.();
    await new Promise(resolve => server.close(resolve));
  });
  const reset = h => {
    hits = [];
    handler = h;
  };
  const send = (res, status, obj, headers = {}) => {
    res.writeHead(status, {'content-type': 'application/json; charset=utf-8', ...headers});
    res.end(typeof obj === 'string' ? obj : JSON.stringify(obj, null, 1) + '\n');
  };
  const cut = req => req.socket.destroy();
  /** A post as valun-forum serves it (publicPost). */
  const served = payload => {
    const canonical_body = forum.canonicalizeBody(payload.body), body_sha256 = forum.sha256Hex(canonical_body);
    const statement = forum.statementFor(payload.domain, payload.category, payload.pubkey, payload.timestamp_ms, body_sha256);
    const id = forum.postIdFor(statement);
    return {id, seeded: false, verified: true, square: forum.DOMAIN_TO_SQUARE[payload.domain], domain: payload.domain,
      category: payload.category, pubkey: payload.pubkey, timestamp_ms: payload.timestamp_ms, received_at_ms: payload.timestamp_ms + 7,
      body: payload.body, canonical_body, body_sha256, statement, sig: payload.sig, sig_scheme: payload.sig_scheme, url: `${base}/p/${id}`};
  };
  /** The forum's 201 to a stored post, and the store itself. */
  const store = new Map();
  const accept = (res, payload) => {
    const s = served(payload);
    store.set(s.id, s);
    send(res, 201, {ok: true, id: s.id, url: s.url, api: `${base}/api/v1/posts/${s.id}`, square: s.square, category: s.category,
      sig_scheme: s.sig_scheme, pubkey: s.pubkey, received_at_ms: s.received_at_ms});
  };
  const readBack = (req, res) => {
    const id = decodeURIComponent(req.url.split('/').pop());
    if (store.has(id)) send(res, 200, store.get(id));
    else send(res, 404, {ok: false, error: 'not_found', message: 'no such post'});
  };

  test('listPosts: the query the forum reads, its answer, and verify: true replacing the forum\'s verified', async () => {
    const good = served(forum.signPost('clearing', 'intent', INTENT, SK, {timestampMs: T0}).payload);
    const forged = {...served(forum.signPost('clearing', 'notice', NOTICE, SK, {timestampMs: T0}).payload), body: {...NOTICE, title: 'changed'}};
    reset((req, res) => send(res, 200, {square: 'clearing', category: 'intent', count: 2, posts: [good, forged], next_before: null}));
    const plain = await forum.listPosts('clearing', {category: 'intent', limit: 5, before: T0, includeSeeded: true, baseUrl: base});
    assert.equal(hits[0].url, `/api/v1/posts?square=clearing&limit=5&category=intent&before=${T0}&include_seeded=1`);
    assert.match(hits[0].headers.accept, /application\/json/);
    assert.equal(plain.posts[1].verified, true, 'as the forum said it');
    const checked = await forum.listPosts('clearing.forum', {category: 'Intent', limit: 5, baseUrl: base, verify: true});
    assert.equal(checked.posts[0].verified, true);
    assert.equal(checked.posts[1].verified, false);
    assert.equal(checked.posts[1].server_verified, true);
    assert.equal(checked.posts[1].verification.code, 'body_hash_mismatch');
    reset((req, res) => send(res, 200, {square: 'all', category: null, count: 0, posts: [], next_before: null}));
    await forum.listPosts('all', {baseUrl: base});
    assert.equal(hits[0].url, '/api/v1/posts?square=all&limit=20');
  });

  test('listPosts refuses bad arguments before anything is sent', async () => {
    reset(() => assert.fail('nothing is sent'));
    for (const [opts, code] of [[{limit: 0}, 'bad_arguments'], [{limit: 201}, 'bad_arguments'], [{limit: 1.5}, 'bad_arguments'],
      [{limit: '5'}, 'bad_arguments'], [{category: 'essay'}, 'bad_category'], [{before: -1}, 'bad_arguments'],
      [{before: 1e16}, 'bad_arguments']]) {
      await assert.rejects(forum.listPosts('valun', {...opts, baseUrl: base}), e => e instanceof forum.ForumError && e.code === code, JSON.stringify(opts));
    }
    await assert.rejects(forum.listPosts('nowhere', {baseUrl: base}), {code: 'bad_square'});
    await assert.rejects(forum.listPosts('valun', {baseUrl: 'ftp://x'}), {code: 'bad_server'});
    assert.equal(hits.length, 0);
  });

  test('getPost: verified here; a post other than the one asked for, or a seeded example, is not', async () => {
    const s = served(forum.signPost('endorse', 'request', {handle: 'js-newcomer', requested_cap_nanoerg: 2000000, duration_hours: 72,
      evidence: ['vd_0123456789abcdef']}, SK, {timestampMs: T0}).payload);
    store.set(s.id, s);
    reset(readBack);
    const got = await forum.getPost(` ${s.id} `, {baseUrl: base});
    assert.equal(hits[0].url, `/api/v1/posts/${s.id}`);
    assert.equal(got.verified, true);
    assert.equal(got.server_verified, true);
    assert.equal(got.verification.valid, true);
    assert.equal(got.statement, s.statement);
    await assert.rejects(forum.getPost('vf_' + '1'.repeat(16), {baseUrl: base}), e => e.code === 'not_found' && e.status === 404);
    reset((req, res) => send(res, 200, s));
    const other = await forum.getPost('vf_' + '2'.repeat(16), {baseUrl: base});
    assert.equal(other.verified, false);
    assert.equal(other.verification.code, 'wrong_post');
    reset((req, res) => send(res, 200, {id: 'seed-valun-1', seeded: true, verified: false, domain: 'valun.forum', body: BOUNTY}));
    const seed = await forum.getPost('seed-valun-1', {baseUrl: base});
    assert.equal(seed.verified, false);
    assert.equal(seed.verification.code, 'seeded');
    reset(() => assert.fail('nothing is sent'));
    for (const id of ['../x', 'vf_' + 'a'.repeat(40), '', 5]) await assert.rejects(forum.getPost(id, {baseUrl: base}), {code: 'bad_post_id'});
  });

  test('postEntry: the signed payload as JSON, the forum\'s 201 with the statement, payload and id_matches', async () => {
    reset((req, res, body) => accept(res, JSON.parse(body)));
    const r = await forum.postEntry('valun', 'bounty', BOUNTY, SK, {baseUrl: base});
    assert.equal(hits.length, 1);
    assert.equal(hits[0].method, 'POST');
    assert.equal(hits[0].url, '/api/v1/posts');
    assert.match(hits[0].headers['content-type'], /^application\/json/);
    const sent = JSON.parse(hits[0].body);
    assert.deepEqual(sent, r.payload);
    assert.equal(forum.verifyPost(sent).valid, true);
    assert.equal(r.ok, true);
    assert.equal(r.id_matches, true);
    assert.equal(r.id, forum.postIdFor(r.statement));
    assert.equal(r.square, 'valun');
    assert.equal(r.read_back, undefined);
  });

  test('postEntry: stale_timestamp is signed again once, with the forum\'s clock', async () => {
    const serverTime = Date.now() + 3_600_000;
    reset((req, res, body) => {
      const p = JSON.parse(body);
      if (p.timestamp_ms !== serverTime) {
        return send(res, 400, {ok: false, error: 'stale_timestamp', message: 'timestamp_ms is 3600 s from the server clock',
          details: {server_time_ms: serverTime}});
      }
      return accept(res, p);
    });
    const r = await forum.postEntry('freebanking', 'question', {title: 'Late clock?'}, SK, {baseUrl: base});
    assert.equal(hits.length, 2);
    assert.equal(r.payload.timestamp_ms, serverTime);
    assert.equal(r.ok, true);
    reset((req, res) => send(res, 400, {ok: false, error: 'stale_timestamp', message: 'stale', details: {server_time_ms: serverTime}}));
    await assert.rejects(forum.postEntry('freebanking', 'question', {title: 'Late clock?'}, SK, {baseUrl: base, timestampMs: T0}),
      e => e.code === 'stale_timestamp' && e.status === 400 && e.extra.details.server_time_ms === serverTime);
    assert.equal(hits.length, 1, 'a timestamp the caller gave is never replaced');
  });

  test('postEntry: 409 duplicate reads the post back; the forum\'s refusals come through with their details', async () => {
    const signed = forum.signPost('clearing', 'intent', INTENT, SK, {timestampMs: T0});
    store.set(signed.id, served(signed.payload));
    reset((req, res) => (req.method === 'POST' ? send(res, 409, {ok: false, error: 'duplicate', message: 'already posted',
      details: {id: signed.id}}) : readBack(req, res)));
    const r = await forum.postEntry('clearing', 'intent', INTENT, SK, {baseUrl: base, timestampMs: T0});
    assert.equal(r.duplicate, true);
    assert.equal(r.post.verified, true);
    assert.deepEqual(hits.map(h => h.method), ['POST', 'GET']);
    reset((req, res) => send(res, 400, {ok: false, error: 'invalid_body', message: 'the body does not fit valun.forum / bounty',
      details: {problems: ['reply_to: not a field of this category']}}));
    await assert.rejects(forum.postEntry('valun', 'bounty', {...BOUNTY, reply_to: signed.id}, SK, {baseUrl: base}),
      e => e.code === 'invalid_body' && e.status === 400 && e.extra.details.problems[0].startsWith('reply_to'));
    assert.equal(hits.length, 1, 'a refusal is never sent again');
  });

  test('postEntry: an answer cut after the forum stored the post is read back, not sent again', async () => {
    reset((req, res, body) => {
      if (req.method === 'POST') {
        const s = served(JSON.parse(body));
        store.set(s.id, s);
        return cut(req);
      }
      return readBack(req, res);
    });
    const r = await forum.postEntry('valun', 'rfq', {title: 'Quote me a translation', text: 'Japanese, 2 pages.'}, SK, {baseUrl: base, ...FAST});
    assert.deepEqual(hits.map(h => h.method), ['POST', 'GET']);
    assert.equal(r.read_back, true);
    assert.equal(r.lost, 'unreachable');
    assert.equal(r.post.verified, true);
    assert.equal(r.id, forum.postIdFor(r.statement));
  });

  test('postEntry: a post the forum does not hold after a lost answer is sent once more, the same payload', async () => {
    let posts = 0;
    reset((req, res, body) => {
      if (req.method === 'GET') return readBack(req, res);
      posts++;
      if (posts === 1) return send(res, 502, '<html>Bad gateway</html>', {'content-type': 'text/html'});
      return accept(res, JSON.parse(body));
    });
    const r = await forum.postEntry('clearing', 'notice', NOTICE, SK, {baseUrl: base, ...FAST});
    assert.deepEqual(hits.map(h => h.method), ['POST', 'GET', 'POST']);
    assert.equal(hits[0].body, hits[2].body, 'the same signed payload');
    assert.equal(r.resent, true);
    assert.equal(r.lost, 'http_error');
    assert.equal(r.ok, true);
    reset(req => cut(req));
    await assert.rejects(forum.postEntry('clearing', 'notice', {...NOTICE, title: 'Unreachable'}, SK, {baseUrl: base, ...FAST}),
      e => e.code === 'unreachable' && e.extra.outcome === 'unknown' && e.extra.read_back?.found === null && POST_ID_OK(e.extra.id));
  });

  test('reads: a cut answer is sent again (three tries), then named connection_cut; a proxy\'s 502 too; not JSON too', async () => {
    let n = 0;
    reset((req, res) => (++n === 1 ? cut(req) : send(res, 200, {bounties: [], community: []})));
    assert.deepEqual(await forum.listBounties({baseUrl: base, ...FAST}), {bounties: [], community: []});
    assert.equal(hits.length, 2);
    reset(req => cut(req));
    await assert.rejects(forum.listRings({baseUrl: base, ...FAST}), e => e.code === 'unreachable' && e.extra.cause === 'connection_cut'
      && e.extra.outcome === undefined && /3 tries/.test(e.message));
    assert.equal(hits.length, 3);
    n = 0;
    reset((req, res) => (++n < 3 ? send(res, 503, 'upstream busy', {'content-type': 'text/plain'}) : send(res, 200, {live: []})));
    assert.deepEqual(await forum.listMatches({baseUrl: base, ...FAST}), {live: []});
    assert.equal(hits.length, 3);
    reset((req, res) => send(res, 200, '<html>captive portal</html>', {'content-type': 'text/html'}));
    await assert.rejects(forum.listMatches({baseUrl: base, ...FAST}), e => e.code === 'bad_response' && e.extra.cause === 'not_json');
    assert.equal(hits.length, 3);
    reset((req, res) => send(res, 503, {ok: false, error: 'forum_full', message: 'full'}));
    await assert.rejects(forum.listMatches({baseUrl: base, ...FAST}), e => e.code === 'forum_full' && e.status === 503);
    assert.equal(hits.length, 1, "the forum's own 503 is its answer");
  });

  test('reads: gzip answers are asked for and decoded', async () => {
    const big = {as_of_ms: T0, live: Array.from({length: 200}, (_, i) => ({ring: i, members: ['a', 'b', 'c']}))};
    reset((req, res) => {
      const gz = zlib.gzipSync(Buffer.from(JSON.stringify(big)));
      res.writeHead(200, {'content-type': 'application/json', 'content-encoding': 'gzip', 'content-length': gz.length});
      res.end(gz);
    });
    assert.deepEqual(await forum.listRings({baseUrl: base}), big);
    assert.match(String(hits[0].headers['accept-encoding']), /gzip/);
    assert.equal(hits[0].url, '/api/v1/clearing/rings');
  });

  test('a request whose answer does not come in time is never sent again: timed_out', async () => {
    reset((req, res) => held.push(res));
    await assert.rejects(forum.listBounties({baseUrl: base, timeoutMs: 150, ...FAST}),
      e => e.code === 'unreachable' && e.extra.cause === 'timed_out' && e.extra.outcome === undefined);
    assert.equal(hits.length, 1);
    await assert.rejects(forum.postEntry('valun', 'bounty', BOUNTY, SK, {baseUrl: base, timeoutMs: 150, ...FAST}),
      e => e.code === 'unreachable' && e.extra.outcome === 'unknown');
  });

  test('a post never follows a redirect; a forum that cannot be reached is not_connected', async () => {
    reset((req, res) => {
      if (req.url === '/elsewhere') return send(res, 200, {ok: true});
      res.writeHead(302, {location: `${base}/elsewhere`});
      return res.end();
    });
    await assert.rejects(forum.postEntry('valun', 'bounty', BOUNTY, SK, {baseUrl: base}), e => e.code === 'redirected' && e.status === 302);
    assert.deepEqual(hits.map(h => h.url), ['/api/v1/posts']);
    const closed = http.createServer();
    await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
    const port = closed.address().port;
    await new Promise(resolve => closed.close(resolve));
    await assert.rejects(forum.listBounties({baseUrl: `http://127.0.0.1:${port}`, ...FAST}),
      e => e.code === 'unreachable' && e.extra.cause === 'not_connected');
  });

  test('forumOrigin: each square\'s domain, one URL, a map with *, VALUN_FORUM_SERVER; bad URLs refused', async () => {
    assert.equal(forum.forumOrigin('clearing'), 'https://clearing.forum');
    assert.equal(forum.forumOrigin(), 'https://valun.forum');
    assert.equal(forum.forumOrigin('all'), 'https://valun.forum');
    assert.equal(forum.forumOrigin('endorse', 'http://127.0.0.1:8080/'), 'http://127.0.0.1:8080');
    assert.equal(forum.forumOrigin('endorse', {endorse: 'http://e.test', '*': 'http://all.test'}), 'http://e.test');
    assert.equal(forum.forumOrigin('valun', {endorse: 'http://e.test', '*': 'http://all.test/prefix/'}), 'http://all.test/prefix');
    assert.equal(forum.forumOrigin('valun', {endorse: 'http://e.test'}), 'https://valun.forum');
    for (const bad of ['ftp://x', 'http://', 'valun.forum', 'http://h?x=1', 'http://u:p@h', 'http://h#f', 'http://h:99999']) {
      assert.equal(codeOf(() => forum.forumOrigin('valun', bad)), 'bad_server', bad);
    }
    const before = process.env.VALUN_FORUM_SERVER;
    process.env.VALUN_FORUM_SERVER = base;
    try {
      assert.equal(forum.forumOrigin('freebanking'), base);
      reset((req, res) => send(res, 200, {bounties: []}));
      await forum.listBounties();
      assert.equal(hits[0].url, '/api/v1/bounties');
    } finally {
      if (before === undefined) delete process.env.VALUN_FORUM_SERVER;
      else process.env.VALUN_FORUM_SERVER = before;
    }
  });
});

function POST_ID_OK(id) {
  return typeof id === 'string' && forum.POST_ID.test(id);
}
