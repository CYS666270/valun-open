"""valun-private/1 (spec/PROTOCOL.md section 21): end-to-end encrypted deal fields. The shared vectors
(spec/vectors/private-envelope.json, which the JavaScript client is held to as well), then what vectors cannot show:
fresh nonces, the tag checked before a single byte is decrypted, every adversarial swap, and that a private terms object
hashes and signs as any other."""
import copy
import hashlib
import hmac
import importlib.util
import json
import os
import random
import sys
import unittest
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
from valun import basis as vb  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import private_envelope as pe  # noqa: E402

VECTORS_PATH = os.path.join(ROOT, 'spec', 'vectors', 'private-envelope.json')
with open(VECTORS_PATH, encoding='utf-8') as _f:
    V = json.load(_f)
KEYS = V['keys']
TESTNET, MAINNET = 'valun-testnet-1', 'valun-mainnet-1'


def secret(name):
    return bytes.fromhex(KEYS[name]['secret'])


def pub(name):
    return KEYS[name]['pubkey']


def text_of(case):
    if 'plaintext' in case:
        return case['plaintext']
    return case['plaintext_repeat']['unit'] * case['plaintext_repeat']['times']


def key_of(v):
    return None if v is None else KEYS[v]['pubkey'] if v in KEYS else v


def secret_of(v):
    return None if v is None else KEYS[v]['secret'] if v in KEYS else v


def hkdf_sha256(ikm, salt, info, length):
    """RFC 5869, written out here independently of the module (checked against the RFC's test case 1 below)."""
    prk = hmac.new(salt, ikm, hashlib.sha256).digest()
    out, t, i = b'', b'', 1
    while len(out) < length:
        t = hmac.new(prk, t + info + bytes([i]), hashlib.sha256).digest()
        out += t
        i += 1
    return prk, out[:length]


class SharedVectors(unittest.TestCase):
    def test_the_committed_vectors_are_what_the_generator_writes(self):
        spec = importlib.util.spec_from_file_location('gen_pe', os.path.join(ROOT, 'spec', 'vectors', 'generate_private_envelope.py'))
        gen = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(gen)
        with open(VECTORS_PATH, encoding='utf-8') as f:
            self.assertEqual(f.read(), gen.text(gen.build()), 'run python spec/vectors/generate_private_envelope.py')

    def test_constants(self):
        c = V['constants']
        self.assertEqual((c['prefix'], c['nonce_bytes'], c['tag_bytes'], c['max_plaintext_bytes']),
                         (pe.PREFIX, pe.NONCE_BYTES, pe.TAG_BYTES, pe.MAX_PLAINTEXT_BYTES))
        self.assertEqual(tuple(c['field_kinds']), pe.FIELD_KINDS)
        self.assertEqual(c['max_envelope_chars'], pe.MAX_ENVELOPE_CHARS)
        self.assertEqual(bytes.fromhex(c['enc_info_hex']), b'valun-private/1/enc\x01')
        self.assertEqual(bytes.fromhex(c['mac_info_hex']), b'valun-private/1/mac\x01')
        self.assertEqual(tuple(c['codes']), pe.CODES)
        for name, k in KEYS.items():
            self.assertEqual(vb.public_key(bytes.fromhex(k['secret'])).hex(), k['pubkey'], name)

    def test_every_encrypt_vector_byte_for_byte(self):
        self.assertGreaterEqual(len(V['encrypt']), 12)
        for c in V['encrypt']:
            with self.subTest(c['name']):
                text, nonce = text_of(c), bytes.fromhex(c['nonce'])
                s, r = pub(c['sender']), pub(c['recipient'])
                self.assertEqual(len(text.encode('utf-8')), c['plaintext_utf8_bytes'])
                z = pe.shared_point(secret(c['sender']), r)
                self.assertEqual(z.hex(), c['shared'])
                self.assertEqual(pe.shared_point(secret(c['recipient']), s), z, 'both parties derive the same point')
                prk, enc_key, mac_key = pe.derive_keys(z, s, r, nonce)
                self.assertEqual((prk.hex(), enc_key.hex(), mac_key.hex()), (c['prk'], c['enc_key'], c['mac_key']))
                self.assertEqual(pe.derive_keys(z, r, s, nonce), (prk, enc_key, mac_key), 'the key order does not matter')
                aad = pe.associated_data(c['network'], s, r, c['field_kind'], c['nonce'])
                self.assertEqual(aad.decode('utf-8'), c['aad'])
                self.assertEqual(pe.keystream(enc_key, nonce, 32).hex(), c['keystream_block_0'])
                env = pe.encrypt(text, secret(c['sender']), r, c['network'], c['field_kind'], nonce=nonce)
                self.assertEqual(hashlib.sha256(env.encode('ascii')).hexdigest(), c['envelope_sha256'])
                self.assertEqual(len(env), c['envelope_chars'])
                self.assertEqual(len(env), pe.envelope_chars(len(text.encode('utf-8')), c['network'], c['field_kind']))
                if 'envelope' in c:
                    self.assertEqual(env, c['envelope'])
                    self.assertEqual(env.split(':')[6], c['ciphertext'])
                self.assertEqual(env.split(':')[7], c['tag'])
                self.assertEqual(pe.decrypt(env, secret(c['recipient']), c['network'], c['field_kind'], s), text)
                self.assertEqual(pe.decrypt(env, secret(c['sender']), c['network'], c['field_kind'], r, expected_sender=s), text)

    def test_every_refusal_vector(self):
        self.assertGreaterEqual(len(V['refuse']), 40)
        for c in V['refuse']:
            with self.subTest(c['name']):
                with self.assertRaises(pe.PrivateEnvelopeError) as cm:
                    pe.decrypt(c['envelope'], secret_of(c['secret']), c['network'], c['field_kind'], key_of(c['peer']),
                               expected_sender=key_of(c.get('expected_sender')))
                self.assertEqual(cm.exception.code, c['code'], str(cm.exception))
                self.assertIn(cm.exception.code, pe.CODES)

    def test_every_encrypt_refusal_vector(self):
        for c in V['refuse_encrypt']:
            with self.subTest(c['name']):
                with self.assertRaises(pe.PrivateEnvelopeError) as cm:
                    pe.encrypt(text_of(c), secret_of(c['secret']), key_of(c['recipient']), c['network'], c['field_kind'],
                               **({'nonce': bytes.fromhex(c['nonce'])} if 'nonce' in c else {}))
                self.assertEqual(cm.exception.code, c['code'], str(cm.exception))

    def test_sizes(self):
        for c in V['sizes']:
            with self.subTest(c):
                self.assertEqual(pe.envelope_chars(0, c['network'], c['field_kind']), c['empty_envelope_chars'])
                n = pe.max_plaintext_bytes(c['max_chars'], c['network'], c['field_kind'])
                self.assertEqual(n, c['max_plaintext_bytes'])
                if n >= 0:
                    self.assertLessEqual(pe.envelope_chars(n, c['network'], c['field_kind']), c['max_chars'])
                    self.assertGreater(pe.envelope_chars(n + 1, c['network'], c['field_kind']), c['max_chars'])

    def test_deal_fields(self):
        for c in V['deal_fields']:
            with self.subTest(c['name']):
                before = copy.deepcopy(c['deal'])
                for who, want in c['results'].items():
                    if who == 'bob_on_mainnet':
                        got = pe.decrypt_deal_fields(c['deal'], KEYS['bob']['secret'], pub('bob'), MAINNET)
                    elif who == 'bob_without_key':
                        got = pe.decrypt_deal_fields(c['deal'], None, pub('bob'), TESTNET)
                    else:
                        got = pe.decrypt_deal_fields(c['deal'], KEYS[who]['secret'], pub(who), TESTNET)
                    self.assertEqual(json.dumps(got), json.dumps(want), who)
                view = pe.plaintext_view(c['deal'], c['results']['bob'])
                self.assertEqual(json.dumps(view), json.dumps(c['plaintext_view_for_bob']))
                self.assertEqual(c['deal'], before, 'the deal view itself is never changed')


class Construction(unittest.TestCase):
    def test_hkdf_reference_is_rfc5869(self):
        # RFC 5869 A.1 (test case 1), to show the independent HKDF used below is the RFC's
        prk, okm = hkdf_sha256(bytes.fromhex('0b' * 22), bytes.fromhex('000102030405060708090a0b0c'),
                               bytes.fromhex('f0f1f2f3f4f5f6f7f8f9'), 42)
        self.assertEqual(prk.hex(), '077709362c2e32df0ddc3f0dc47bba6390b6c73bb50f9c3122ec844ad7c2b3e5')
        self.assertEqual(okm.hex(), '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865')

    def test_the_keys_are_hkdf_sha256_with_the_nonce_as_salt(self):
        nonce = bytes(range(24))
        z = pe.shared_point(secret('alice'), pub('bob'))
        lo, hi = sorted((pub('alice'), pub('bob')))
        ikm = z + b'\x00' + lo.encode() + b'\x00' + hi.encode()
        prk, enc_key, mac_key = pe.derive_keys(z, pub('alice'), pub('bob'), nonce)
        self.assertEqual((prk, enc_key), hkdf_sha256(ikm, nonce, b'valun-private/1/enc', 32))
        self.assertEqual((prk, mac_key), hkdf_sha256(ikm, nonce, b'valun-private/1/mac', 32))
        self.assertNotEqual(enc_key, mac_key)

    def test_the_shared_point_is_ecdh(self):
        a, b = int.from_bytes(secret('alice'), 'big'), int.from_bytes(secret('bob'), 'big')
        want = vb.compress(vb._affine(vb._mul(a * b % vb.N, vb.G)))      # (ab)G, from the generator itself
        self.assertEqual(pe.shared_point(secret('alice'), pub('bob')), want)
        self.assertEqual(vb.ecdh(secret('bob'), bytes.fromhex(pub('alice'))), want)

    def test_ecdh_refuses_bad_scalars_and_points(self):
        for s in (b'\x00' * 32, vb.N.to_bytes(32, 'big'), (vb.N + 1).to_bytes(32, 'big'), b'\x01' * 31, 'ab' * 32):
            with self.assertRaises(vb.SignatureError):
                vb.ecdh(s, bytes.fromhex(pub('bob')))
        self.assertEqual(len(vb.ecdh((vb.N - 1).to_bytes(32, 'big'), bytes.fromhex(pub('bob')))), 33)
        for p in (b'\x04' + bytes(32), b'\x02' + b'\xff' * 32, b'\x02' + bytes(31), b''):
            with self.assertRaises(vb.SignatureError):
                vb.ecdh(secret('alice'), p)

    def test_a_fresh_nonce_every_time(self):
        envs = {pe.encrypt('same text', secret('alice'), pub('bob'), TESTNET, 'description') for _ in range(20)}
        self.assertEqual(len(envs), 20)
        self.assertEqual(len({e.split(':')[5] for e in envs}), 20)
        for e in envs:
            self.assertEqual(pe.decrypt(e, secret('bob'), TESTNET, 'description', pub('alice')), 'same text')

    def test_random_roundtrips_both_ways(self):
        rng = random.Random(20261130)
        alphabet = 'abc XYZ 019\n\t"\\:é漢字😀\u202e\ufeff\x00'
        for i in range(60):
            text = ''.join(rng.choice(alphabet) for _ in range(rng.randrange(0, 300)))
            kind = pe.FIELD_KINDS[i % 3]
            a, b = ('alice', 'bob') if i % 2 else ('bob', 'alice')
            env = pe.encrypt(text, secret(a), pub(b), TESTNET, kind)
            self.assertTrue(pe.is_private_envelope(env))
            self.assertEqual(pe.decrypt(env, secret(b), TESTNET, kind, pub(a)), text)
            self.assertEqual(pe.decrypt(env, secret(a), TESTNET, kind, pub(b), expected_sender=pub(a)), text)
            self.assertEqual(pe.decrypt(env, KEYS[b]['secret'].upper(), TESTNET, kind, pub(a).upper()), text)

    def test_the_tag_is_checked_in_constant_time_before_any_byte_is_decrypted(self):
        env = pe.encrypt('the spec', secret('alice'), pub('bob'), TESTNET, 'description')
        parts = env.split(':')
        ct = bytearray(pe.parse(env)['ciphertext'])
        ct[0] ^= 0x80
        tampered = ':'.join(parts[:6] + [pe._b64url(bytes(ct)), parts[7]])
        calls, compared = [], []
        real_keystream, real_compare = pe.keystream, hmac.compare_digest

        def spy_keystream(*args):
            calls.append(args)
            return real_keystream(*args)

        def spy_compare(x, y):
            compared.append((x, y))
            return real_compare(x, y)
        with mock.patch.object(pe, 'keystream', spy_keystream), mock.patch.object(pe.hmac, 'compare_digest', spy_compare):
            with self.assertRaises(pe.PrivateEnvelopeError) as cm:
                pe.decrypt(tampered, secret('bob'), TESTNET, 'description', pub('alice'))
            self.assertEqual(cm.exception.code, 'bad_tag')
            self.assertEqual(calls, [], 'no keystream (no decryption) for an envelope that fails its tag')
            self.assertEqual(len(compared), 1, 'the tag is compared with hmac.compare_digest')
            self.assertEqual(pe.decrypt(env, secret('bob'), TESTNET, 'description', pub('alice')), 'the spec')
            self.assertEqual(len(calls), 1)

    def test_header_expectations_are_checked_before_any_ecdh(self):
        env = pe.encrypt('x', secret('alice'), pub('bob'), TESTNET, 'description')
        with mock.patch.object(pe.vb, 'ecdh', side_effect=AssertionError('no ECDH for a header refusal')):
            for kw, code in ((dict(network=MAINNET), 'wrong_network'), (dict(field_kind='deliverable'), 'wrong_field_kind')):
                args = {'network': TESTNET, 'field_kind': 'description', **kw}
                with self.assertRaises(pe.PrivateEnvelopeError) as cm:
                    pe.decrypt(env, secret('bob'), args['network'], args['field_kind'], pub('alice'))
                self.assertEqual(cm.exception.code, code)

    def test_every_single_character_change_is_refused(self):
        env = pe.encrypt('Deliver one PDF.', secret('alice'), pub('bob'), TESTNET, 'deliverable_spec', nonce=bytes(24))
        start = len(pe.PREFIX)
        for i in range(start, len(env)):
            if env[i] == ':':
                continue
            for ch in '0a_Z':
                if ch == env[i]:
                    continue
                bad = env[:i] + ch + env[i + 1:]
                with self.subTest(i=i, ch=ch):
                    with self.assertRaises(pe.PrivateEnvelopeError):
                        pe.decrypt(bad, secret('bob'), TESTNET, 'deliverable_spec', pub('alice'))

    def test_errors_never_carry_secrets_or_plaintext(self):
        env = pe.encrypt('TOP-SECRET-SPEC', secret('alice'), pub('bob'), TESTNET, 'description')
        for args in ((env, secret('carol'), TESTNET, 'description', pub('alice')),
                     (env[:-1] + ('0' if env[-1] != '0' else '1'), secret('bob'), TESTNET, 'description', pub('alice')),
                     (env, secret('bob'), MAINNET, 'description', pub('alice'))):
            with self.assertRaises(pe.PrivateEnvelopeError) as cm:
                pe.decrypt(*args)
            msg = str(cm.exception)
            for s in ('TOP-SECRET-SPEC', KEYS['alice']['secret'], KEYS['bob']['secret'], KEYS['carol']['secret']):
                self.assertNotIn(s, msg)


class ProtocolFit(unittest.TestCase):
    """The envelope travels inside valun-deal/1 terms and deliveries unchanged: ASCII, JSON-safe, hashable, signable."""

    def test_an_envelope_is_plain_ascii_text_the_server_accepts(self):
        env = pe.encrypt('Ünïcödé "quoted"\n\u202e', secret('alice'), pub('bob'), TESTNET, 'description')
        self.assertTrue(env.isascii())
        self.assertEqual(json.dumps(env), f'"{env}"', 'nothing to escape in JSON')
        self.assertFalse(any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in env), 'no control character for the server to refuse')
        self.assertEqual(env, env.strip())

    def test_private_terms_hash_and_sign_like_any_other(self):
        desc = pe.encrypt('Summarise the paper.', secret('alice'), pub('bob'), TESTNET, 'description')
        spec = pe.encrypt('300 words.', secret('alice'), pub('bob'), TESTNET, 'deliverable_spec')
        terms = {'protocol': 'valun-deal/1', 'network': TESTNET, 'deal_id': 'vd_0123456789abcdef', 'version': 1,
                 'payer': {'id': 'vp_a1a1a1a1a1a1', 'pubkey': pub('alice')}, 'payee': {'id': 'vp_b0b0b0b0b0b0', 'pubkey': pub('bob')},
                 'service': {'title': 'Summary', 'description': desc, 'deliverable': spec}}
        h = vc.terms_hash(terms)
        self.assertEqual(h, hashlib.sha256(vc.canonical(terms).encode('utf-8')).hexdigest())
        self.assertIn(desc, vc.canonical(terms), 'canonical JSON carries the envelope verbatim')
        self.assertTrue(pe.terms_are_private(terms))
        self.assertFalse(pe.terms_are_private({'service': {'description': 'plain', 'deliverable': 'plain'}}))
        sig = vb.sign(vc.statement('propose', h).encode(), secret('alice'))
        self.assertTrue(vb.verify(sig, vc.statement('propose', h).encode(), bytes.fromhex(pub('alice'))))
        # the delivery's hash is the hash of the envelope string exactly as sent
        work = pe.encrypt('The work.', secret('bob'), pub('alice'), TESTNET, 'deliverable')
        self.assertEqual(vc.sha256_hex(work), hashlib.sha256(work.encode('ascii')).hexdigest())

    def test_fits_the_server_field_limits(self):
        for kind, limit in (('description', 2000), ('deliverable_spec', 500), ('deliverable', 32768)):
            n = pe.max_plaintext_bytes(limit, TESTNET, kind)
            env = pe.encrypt('x' * n, secret('alice'), pub('bob'), TESTNET, kind)
            self.assertLessEqual(len(env), limit)
            env = pe.encrypt('x' * (n + 1), secret('alice'), pub('bob'), TESTNET, kind)
            self.assertGreater(len(env), limit)


if __name__ == '__main__':
    unittest.main()
