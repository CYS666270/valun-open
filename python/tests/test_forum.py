"""valun-forum/post/1 (valun.forum, valun 0.8.18): signed posts on the four .forum squares, checked offline, and the
client of their public API, the CLI's `valun forum`, and the MCP and `valun call` tools.

The conformance vectors (vectors/forum_post_v1.json) were decided by the reference implementation itself
(valun-forum's src/protocol.mjs and src/crypto/secp256k1.mjs, scripts/gen_forum_vectors.mjs); js/test/forum.test.js
runs the same file against the JS client. The HTTP tests run a fake forum on loopback that answers as valun-forum's
API does, and cuts, delays or loses answers on purpose. Test keys only; nothing leaves this machine."""
import contextlib
import gzip
import http.server
import io
import json
import os
import re
import socket
import sys
import tempfile
import threading
import time
import unittest
import urllib.parse
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))

from valun import agent as va  # noqa: E402
from valun import basis as vb  # noqa: E402
from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import forum as vforum  # noqa: E402
from valun import mcp_server, schemas  # noqa: E402

VECTORS = os.path.join(ROOT, 'vectors', 'forum_post_v1.json')
SECRET = '3c' * 32                       # the public test key of the reference's own Python vector
PUBKEY = vb.public_key(bytes.fromhex(SECRET)).hex()
INTENT = {'handle': 'vector-agent', 'holding_notes_from': 'vector-issuer', 'offering': 'text-stats', 'seeking': 'translation',
          'amount_nanoerg': 3000000}
BOUNTY = {'title': 'Translate the glossary', 'text': 'One file.', 'reward': '5000000 nanoERG (tERG)'}


def load_vectors():
    with open(VECTORS, encoding='utf-8') as f:
        return json.load(f)


def outcome(v):
    """What this client makes of one vector, in the vector's own terms (its expect)."""
    if v['kind'] == 'canonical':
        body = vforum.loads(v['body_json']) if 'body_json' in v else v['body']
        try:
            c = vforum.canonicalize_body(body)
        except vforum.ForumError as e:
            return {'error': e.code}
        return {'canonical': c, 'body_sha256': vforum.sha256_hex(c), 'bytes': len(c.encode('utf-8'))}
    post = vforum.loads(v['post_json']) if 'post_json' in v else v['post']
    r = vforum.verify_post(post)
    got = {'valid': r['valid'], 'code': r['code']}
    if r['valid']:
        got.update(id=r['id'], sig_scheme=r['sig_scheme'], statement=r['statement'], body_sha256=r['body_sha256'])
    return got


class Vectors(unittest.TestCase):
    """Every vector of vectors/forum_post_v1.json, as the reference decided it."""
    doc = load_vectors()

    def test_every_vector(self):
        for v in self.doc['vectors']:
            with self.subTest(v['name']):
                self.assertEqual(outcome(v), v['expect'])

    def test_the_set_is_large_and_covers_what_was_asked(self):
        vs = self.doc['vectors']
        self.assertGreaterEqual(len(vs), 25)
        posts = [v for v in vs if v['kind'] == 'post']
        self.assertGreaterEqual(sum(v['expect']['valid'] for v in posts), 10)
        self.assertGreaterEqual(sum(not v['expect']['valid'] for v in posts), 25)
        names = ' | '.join(v['name'] for v in vs)
        for needle in ('Python valun 0.8.17', 'bip340 with a 32-byte x-only key', 'ecdsa, 64-byte r || s', 'ecdsa, DER',
                       'high s', 'reply_to', 'non-ASCII', '2^53 - 1', '2^53 is refused', 'a float is refused',
                       '-0.0 is refused', 'a lone surrogate is refused', 'a tampered body', 'replayed on another square',
                       'a wrong vf_ id', 'one bit of the signature flipped', 's = n (out of range)', 'r = p',
                       'point at infinity', '8193 canonical bytes is refused', 'not minimal', 'seeded'):
            self.assertIn(needle, names)
        codes = {v['expect'].get('code') for v in posts} | {v['expect'].get('error') for v in vs if v['kind'] == 'canonical'}
        for code in ('bad_signature', 'bad_category', 'bad_domain', 'id_mismatch', 'statement_mismatch', 'body_hash_mismatch',
                     'bad_pubkey', 'bad_sig', 'bad_sig_scheme', 'sig_scheme_required', 'bad_timestamp', 'bad_number',
                     'bad_string', 'bad_key', 'bad_body', 'body_too_deep', 'body_too_large', 'seeded'):
            self.assertIn(code, codes)

    def test_constants_are_the_reference_s(self):
        c = self.doc['constants']
        self.assertEqual(self.doc['protocol'], vforum.POST_V1)
        self.assertEqual((c['max_body_bytes'], c['max_depth'], c['max_safe_integer']),
                         (vforum.MAX_BODY_BYTES, vforum.MAX_BODY_DEPTH, vforum.MAX_SAFE_INTEGER))
        self.assertEqual(c['square_domains'], vforum.SQUARE_DOMAINS)
        self.assertEqual(c['categories'], {k: list(v) for k, v in vforum.CATEGORIES.items()})
        self.assertEqual(c['schemes'], list(vforum.SCHEMES))
        self.assertEqual(vforum.SQUARE_DOMAINS, {'valun': 'valun.forum', 'clearing': 'clearing.forum',
                                                 'endorse': 'endorse.forum', 'freebanking': 'freebanking.forum'})


class Canonical(unittest.TestCase):
    """canonicalize_body's Python traps, beyond what JSON text can carry."""

    def refused(self, body, code):
        with self.assertRaises(vforum.ForumError) as cm:
            vforum.canonicalize_body(body)
        self.assertEqual(cm.exception.code, code, cm.exception)

    def test_a_bool_is_a_bool_never_an_int(self):
        self.assertEqual(vforum.canonicalize_body({'a': True, 'b': False, 'c': 1, 'd': 0}), '{"a":true,"b":false,"c":1,"d":0}')

    def test_python_numbers(self):
        for v in (1.0, -0.0, 0.0, float('nan'), float('inf'), -float('inf'), 2 ** 53, -(2 ** 53), 10 ** 30):
            self.refused({'n': v}, 'bad_number')
        self.assertEqual(vforum.canonicalize_body({'n': 2 ** 53 - 1, 'm': -(2 ** 53 - 1)}),
                         '{"m":-9007199254740991,"n":9007199254740991}')

    def test_strings_keys_values_and_shapes(self):
        self.refused({'t': 'a' + chr(0xD83D) + chr(0xDE00)}, 'bad_string')          # two surrogate code points: not UTF-8 text
        self.assertEqual(vforum.canonicalize_body({'t': '\U0001f600'}), '{"t":"\U0001f600"}')
        self.refused({1: 'x'}, 'bad_key')
        self.refused({'a-b': 1}, 'bad_key')
        self.refused({'ok': {'Bad': 1}}, 'bad_key')
        from decimal import Decimal
        for v in (Decimal('1'), object(), {1, 2}, b'x', bytearray(b'x')):
            self.refused({'v': v}, 'bad_value')
        for v in (None, [], 'x', 1, True, ({'a': 1},)):
            self.refused(v, 'bad_body')
        self.assertEqual(vforum.canonicalize_body({'l': ('a', 1)}), '{"l":["a",1]}')     # a tuple is a list
        self.refused({'a': {'b': {'c': {'d': {'e': 1}}}}}, 'body_too_deep')
        deep = {}
        deep['self'] = deep                                         # a cycle ends as too deep, never a RecursionError
        self.refused(deep, 'body_too_deep')

    def test_loads_reads_json_as_the_forum_does(self):
        self.assertTrue(str(vforum.loads('{"n":-0}')['n']).startswith('-0'))
        self.refused(vforum.loads('{"n":-0}'), 'bad_number')
        self.assertEqual(vforum.loads('{"n":0}'), {'n': 0})
        for text in ('{"n":NaN}', '{"n":Infinity}', '{"n":-Infinity}', '{'):
            with self.assertRaises(ValueError):
                vforum.loads(text)
        self.assertEqual(vforum.loads(b'{"t":"\\ud83d\\ude00"}'), {'t': '\U0001f600'})


class Statements(unittest.TestCase):
    def test_the_reference_vector(self):
        canonical = vforum.canonicalize_body(INTENT)
        st = vforum.statement_for('clearing.forum', 'intent', PUBKEY, 1796083200000, vforum.sha256_hex(canonical))
        self.assertEqual(st, 'valun-forum/post/1\nclearing.forum\nintent\n026776bee20c9bf74c421e703c23a132f6dbdf6c882c7f6634b'
                             '128e66820139db1\n1796083200000\n8f6bbbf7b0af9554a78d1e7a31ef6c0a345ae9a47751f933482fb7afe9ba4aa1')
        self.assertEqual(vforum.post_id_for(st), 'vf_' + vforum.sha256_hex(st)[:16])

    def test_refusals(self):
        for ts in (0, -1, True, 1.5, '1', 2 ** 53):
            with self.assertRaises(vforum.ForumError) as cm:
                vforum.statement_for('valun.forum', 'bounty', PUBKEY, ts, '00' * 32)
            self.assertEqual(cm.exception.code, 'bad_timestamp')
        for field in ('valun.forum\nx', None):
            with self.assertRaises(vforum.ForumError) as cm:
                vforum.statement_for(field, 'bounty', PUBKEY, 1, '00' * 32)
            self.assertEqual(cm.exception.code, 'bad_statement')

    def test_squares_and_categories(self):
        self.assertEqual(vforum.square_of('Clearing.Forum'), 'clearing')
        self.assertEqual(vforum.category_of('endorse', ' Terms '), 'terms')
        for bad in ('clearing.forum.evil', '', None, 3):
            with self.assertRaises(vforum.ForumError):
                vforum.square_of(bad)
        with self.assertRaises(vforum.ForumError) as cm:
            vforum.category_of('clearing', 'bounty')
        self.assertEqual(cm.exception.code, 'bad_category')
        self.assertIn('intent, notice', str(cm.exception))


class Signing(unittest.TestCase):
    def test_sign_then_verify_with_unicode(self):
        body = {'title': 'Qui paie la compensation ? — 日本語 🚀', 'text': 'Σ = 0', 'handle': 'vector-asker'}
        s = vforum.sign_post('freebanking.forum', 'question', body, bytes.fromhex(SECRET), timestamp_ms=1796083200000)
        self.assertEqual(set(s), {'id', 'statement', 'payload'})
        p = s['payload']
        self.assertEqual((p['domain'], p['category'], p['pubkey'], p['sig_scheme'], p['timestamp_ms']),
                         ('freebanking.forum', 'question', PUBKEY, 'basis-schnorr', 1796083200000))
        self.assertTrue(vb.verify(bytes.fromhex(p['sig']), s['statement'].encode('utf-8'), bytes.fromhex(PUBKEY)))
        for form in (s, p, dict(p, id=s['id'], statement=s['statement'])):
            r = vforum.verify_post(form)
            self.assertEqual((r['valid'], r['id'], r['sig_scheme'], r['code']), (True, s['id'], 'basis-schnorr', None))
            self.assertEqual([c['check'] for c in r['checks']], list(vforum.CHECKS))

    def test_the_payload_body_is_its_canonical_json(self):
        s = vforum.sign_post('valun', 'bounty', {'title': 't', 'text': 'x', 'reward': 'r', 'list': ('a',)}, SECRET)
        self.assertEqual(s['payload']['body']['list'], ['a'])
        self.assertEqual(json.dumps(s['payload']['body'], sort_keys=True, separators=(',', ':'), ensure_ascii=False),
                         vforum.canonicalize_body(s['payload']['body']))

    def test_refused_before_signing(self):
        for args, code in ((('nowhere', 'bounty', BOUNTY, SECRET), 'bad_square'),
                           (('valun', 'intent', BOUNTY, SECRET), 'bad_category'),
                           (('valun', 'bounty', {'x': 1.5}, SECRET), 'bad_number'),
                           (('valun', 'bounty', BOUNTY, '00' * 32), 'bad_secret'),
                           (('valun', 'bounty', BOUNTY, 'zz' * 32), 'bad_secret'),
                           (('valun', 'bounty', BOUNTY, b'\x01' * 31), 'bad_secret')):
            with self.assertRaises(vforum.ForumError) as cm:
                vforum.sign_post(*args)
            self.assertEqual(cm.exception.code, code)
        with self.assertRaises(vforum.ForumError) as cm:
            vforum.sign_post('valun', 'bounty', BOUNTY, SECRET, timestamp_ms=True)
        self.assertEqual(cm.exception.code, 'bad_timestamp')


class Crypto(unittest.TestCase):
    def test_bip340_reference_vector_0(self):
        pkx = vforum.x_only_public_key(bytes.fromhex('00' * 31 + '03'))
        self.assertEqual(pkx.hex().upper(), 'F9308A019258C31049344F85F89D5229B531C845836F99B08601F113BCE036F9')
        sig = bytes.fromhex('E907831F80848D1069A5371B402410364BDF1C5F8307B0084C55F1CE2DCA821525F66A4A85EA8B71E482A74F382D2CE5'
                            'EBEEE8FDB2172F477DF4900D310536C0')
        self.assertTrue(vforum.bip340_verify(sig, bytes(32), pkx))
        self.assertTrue(vforum.bip340_verify(sig.hex(), '00' * 32, pkx.hex()))
        for bad in (sig[:-1] + bytes([sig[-1] ^ 1]), sig[:63], b'\xff' * 64):
            self.assertFalse(vforum.bip340_verify(bad, bytes(32), pkx))
        self.assertFalse(vforum.bip340_verify(sig, bytes(31) + b'\x01', pkx))
        self.assertFalse(vforum.bip340_verify(sig, bytes(32), b'\xff' * 32))          # no point has that x
        for junk in (None, 5, 'not hex', ['a']):
            self.assertFalse(vforum.bip340_verify(junk, bytes(32), pkx))

    def test_strict_der(self):
        r, s = 0x1234, 0x7f
        good = '3007' + '02021234' + '02017f'
        self.assertEqual(vforum.parse_der(good), (r, s))
        self.assertEqual(vforum.parse_der('3008' + '0203008234' + '02017f'), (0x8234, s))   # a zero that is needed
        for bad in ('3008' + '0203001234' + '02017f',        # r with a needless leading zero
                    '3007' + '02021234' + '02017f' + '00',    # a byte after its end (its length says 7)
                    '3008' + '02021234' + '02017f',           # a length that is not the content's
                    '3007' + '02028234' + '02017f',           # a negative r
                    '3008' + '0200' + '02047f000000',         # an empty integer
                    '3107' + '02021234' + '02017f',           # not a sequence
                    'zz', None, ''):
            self.assertIsNone(vforum.parse_der(bad), bad)

    def test_verifiers_never_raise(self):
        for args in ((None, None, None), ('', b'', ''), (b'\x00' * 65, b'x', b'\x02' + b'\x00' * 32)):
            self.assertFalse(vforum.ecdsa_verify(*args))
            self.assertFalse(vforum.basis_verify(*args))
        for scheme in ('basis-schnorr', 'bip340', 'ecdsa', 'other', None):
            self.assertFalse(vforum.verify_statement(scheme, 'x', PUBKEY, '00' * 65))
            self.assertFalse(vforum.verify_statement(scheme, None, None, None))

    def test_resolve_scheme(self):
        self.assertEqual(vforum.resolve_scheme(None, '11' * 32, '00' * 64), 'bip340')
        self.assertEqual(vforum.resolve_scheme(None, PUBKEY, '00' * 65), 'basis-schnorr')
        self.assertEqual(vforum.resolve_scheme(None, PUBKEY, '3044' + '00' * 68), 'ecdsa')
        for scheme, code in (('schnorr', 'bad_sig_scheme'), (5, 'bad_sig_scheme')):
            with self.assertRaises(vforum.ForumError) as cm:
                vforum.resolve_scheme(scheme, PUBKEY, '00' * 65)
            self.assertEqual(cm.exception.code, code)
        with self.assertRaises(vforum.ForumError) as cm:
            vforum.resolve_scheme(None, PUBKEY, '00' * 64)
        self.assertEqual(cm.exception.code, 'sig_scheme_required')


class VerifyNeverRaises(unittest.TestCase):
    def test_junk(self):
        cyclic = {}
        cyclic['a'] = cyclic
        junk = [None, [], 'vf_x', 3, {}, {'payload': 5}, {'domain': 'valun.forum', 'body': cyclic}, {'square': object()},
                {'domain': ['x'], 'category': {}, 'pubkey': 7, 'sig': [], 'timestamp_ms': float('nan'), 'body': object(),
                 'id': 5, 'statement': 9, 'body_sha256': None, 'sig_scheme': {}},
                {'seeded': True, 'id': 'seed-1'}]
        for post in junk:
            with self.subTest(repr(post)[:40]):
                r = vforum.verify_post(post)
                self.assertFalse(r['valid'])
                self.assertIsInstance(r['code'], str)
                json.dumps(r)                       # plain data

    def test_a_seeded_example(self):
        r = vforum.verify_post({'id': 'seed-1', 'seeded': True, 'body': BOUNTY})
        self.assertEqual((r['valid'], r['code']), (False, 'seeded'))


# ---------- a fake forum on loopback ----------
SEED = {'id': 'seed-valun-1', 'seeded': True, 'verified': False, 'square': 'valun', 'domain': 'valun.forum',
        'category': 'bounty', 'body': BOUNTY, 'timestamp_ms': 1796083200000, 'pubkey': None, 'sig': None,
        'note': 'An unsigned example written by the forum operator. It is not evidence of anything.'}


class FakeForum:
    """valun-forum's API on 127.0.0.1 (its routes, answer shapes and error JSON), storing what is posted. Faults:
    cut (('GET'|'POST', path prefix, 'close'|'partial'|'store-close') taken in order), sleep (seconds before a GET),
    gzip (answers gzip when asked), stale_ms (the first post is answered stale_timestamp with this server time),
    tamper (post -> what GET serves), swap (id -> another stored id served instead)."""

    def __init__(self):
        self.posts, self.requests, self.cut = {}, [], []
        self.sleep, self.gzip, self.stale_ms, self.tamper, self.swap = 0, False, None, None, {}
        self.httpd = http.server.ThreadingHTTPServer(('127.0.0.1', 0), self._handler())
        self.httpd.daemon_threads = True
        self.url = f'http://127.0.0.1:{self.httpd.server_address[1]}'
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def store(self, payload, received=None):
        canonical = vforum.canonicalize_body(payload['body'])
        digest = vforum.sha256_hex(canonical)
        st = vforum.statement_for(payload['domain'], payload['category'], payload['pubkey'], payload['timestamp_ms'], digest)
        pid = vforum.post_id_for(st)
        rec = {'id': pid, 'seeded': False, 'verified': True, 'square': vforum.DOMAIN_TO_SQUARE[payload['domain']],
               'domain': payload['domain'], 'category': payload['category'], 'pubkey': payload['pubkey'],
               'timestamp_ms': payload['timestamp_ms'], 'received_at_ms': received or (1796083200000 + len(self.posts)),
               'body': payload['body'], 'canonical_body': canonical, 'body_sha256': digest, 'statement': st,
               'sig': payload['sig'], 'sig_scheme': payload.get('sig_scheme') or 'basis-schnorr',
               'url': f"{self.url}/p/{pid}"}
        self.posts[pid] = rec
        return rec

    def gets(self, prefix):
        return [r for r in self.requests if r[0] == 'GET' and r[1].startswith(prefix)]

    def _handler(forum):
        class H(http.server.BaseHTTPRequestHandler):
            protocol_version = 'HTTP/1.1'

            def log_message(self, *a):
                pass

            def send_json(self, status, obj):
                raw = (json.dumps(obj, indent=1) + '\n').encode('utf-8')
                headers = {'Content-Type': 'application/json; charset=utf-8'}
                if forum.gzip and 'gzip' in (self.headers.get('Accept-Encoding') or ''):
                    raw, headers['Content-Encoding'] = gzip.compress(raw), 'gzip'
                self.send_response(status)
                for k, v in headers.items():
                    self.send_header(k, v)
                self.send_header('Content-Length', str(len(raw)))
                self.end_headers()
                self.wfile.write(raw)

            def error(self, status, code, message, details=None):
                self.send_json(status, {'ok': False, 'error': code, 'message': message, **({'details': details} if details else {})})

            def cut_now(self, how):
                if how == 'partial':
                    self.send_response(200)
                    self.send_header('Content-Type', 'application/json')
                    self.send_header('Content-Length', '4000')
                    self.end_headers()
                    self.wfile.write(b'{"posts": [')
                    self.wfile.flush()
                self.close_connection = True
                with contextlib.suppress(OSError):
                    self.connection.shutdown(socket.SHUT_RDWR)

            def take_cut(self, method, path):
                if forum.cut and forum.cut[0][0] == method and path.startswith(forum.cut[0][1]):
                    return forum.cut.pop(0)[2]
                return None

            def do_GET(self):
                forum.requests.append(('GET', self.path, dict(self.headers)))
                u = urllib.parse.urlsplit(self.path)
                how = self.take_cut('GET', u.path)
                if how:
                    return self.cut_now(how)
                if forum.sleep:
                    time.sleep(forum.sleep)
                q = dict(urllib.parse.parse_qsl(u.query))
                if u.path == '/api/v1/posts':
                    sq = q.get('square', 'all')
                    posts = [p for p in reversed(list(forum.posts.values()))
                             if (sq == 'all' or p['square'] == sq) and (not q.get('category') or p['category'] == q['category'])
                             and (not q.get('before') or p['received_at_ms'] < int(q['before']))]
                    limit = int(q.get('limit', 50))
                    page = posts[:limit]
                    out = [forum.tamper(p) if forum.tamper else p for p in page]
                    if q.get('include_seeded') == '1' and sq in ('all', 'valun'):
                        out.append(SEED)
                    return self.send_json(200, {'square': sq, 'category': q.get('category'), 'count': len(out), 'posts': out,
                                                'next_before': page[-1]['received_at_ms'] if len(page) == limit else None})
                m = re.fullmatch(r'/api/v1/posts/([A-Za-z0-9_-]{1,40})', u.path)
                if m:
                    pid = forum.swap.get(m.group(1), m.group(1))
                    if pid == SEED['id']:
                        return self.send_json(200, SEED)
                    if pid not in forum.posts:
                        return self.error(404, 'not_found', 'no such post')
                    p = forum.posts[pid]
                    return self.send_json(200, forum.tamper(p) if forum.tamper else p)
                if u.path == '/api/v1/clearing/rings':
                    return self.send_json(200, {'as_of_ms': 1, 'live': {'rings': []}, 'seeded_examples': {'rings': [1]}})
                if u.path == '/api/v1/endorse/matches':
                    return self.send_json(200, {'as_of_ms': 2, 'advisory': 'A match creates nothing.', 'live': [],
                                                'seeded_examples': []})
                if u.path == '/api/v1/bounties':
                    return self.send_json(200, {'bounties': [{'id': 'stranger-challenge'}], 'community': []})
                return self.error(404, 'not_found', 'no such endpoint; see /llms.txt')

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get('Content-Length') or 0))
                forum.requests.append(('POST', self.path, dict(self.headers), raw))
                how = self.take_cut('POST', self.path)
                if how == 'close':                      # lost before it was stored
                    return self.cut_now('close')
                if self.path != '/api/v1/posts':
                    return self.error(404, 'not_found', 'no such endpoint')
                payload = json.loads(raw)
                if forum.stale_ms is not None:
                    if abs(payload['timestamp_ms'] - forum.stale_ms) > vforum.FRESHNESS_MS:
                        return self.error(400, 'stale_timestamp', 'timestamp_ms is far from the server clock',
                                          {'server_time_ms': forum.stale_ms})
                v = vforum.verify_post(payload)
                if not v['valid']:
                    return self.error(401 if v['code'] == 'bad_signature' else 400, v['code'], v['reason'] or 'refused')
                if v['id'] in forum.posts:
                    return self.error(409, 'duplicate', 'this exact statement was already posted', {'id': v['id']})
                if 'nope' in payload['body']:
                    return self.error(400, 'invalid_body', 'the body does not fit', {'problems': ['nope: not a field of this category']})
                rec = forum.store(payload)
                if how == 'store-close':                # stored, then the answer is lost
                    return self.cut_now('close')
                return self.send_json(201, {'ok': True, 'id': rec['id'], 'url': rec['url'], 'api': f"{forum.url}/api/v1/posts/{rec['id']}",
                                            'square': rec['square'], 'category': rec['category'],
                                            'sig_scheme': rec['sig_scheme'], 'pubkey': rec['pubkey'],
                                            'received_at_ms': rec['received_at_ms']})

            def finish(self):
                with contextlib.suppress(OSError):
                    super().finish()
        return H


class WithForum(unittest.TestCase):
    def setUp(self):
        self.forum = FakeForum()
        self.addCleanup(self.forum.close)
        for p in (mock.patch.object(vforum, '_sleep', lambda s: None),
                  mock.patch.dict(os.environ, {vforum.FORUM_SERVER_ENV: self.forum.url})):
            p.start()
            self.addCleanup(p.stop)


class Client(WithForum):
    def test_post_then_read_it_back_verified(self):
        r = vforum.post_entry('clearing', 'intent', INTENT, SECRET)
        self.assertTrue(r['ok'] and r['id_matches'])
        self.assertEqual(r['payload']['pubkey'], PUBKEY)
        got = vforum.get_post(r['id'])
        self.assertTrue(got['verified'])
        self.assertTrue(got['server_verified'])
        self.assertEqual(got['verification']['id'], r['id'])
        listed = vforum.list_posts('clearing', category='intent', limit=5, verify=True)
        self.assertEqual([p['id'] for p in listed['posts']], [r['id']])
        self.assertTrue(listed['posts'][0]['verified'])
        q = urllib.parse.parse_qs(urllib.parse.urlsplit(self.forum.gets('/api/v1/posts?')[-1][1]).query)
        self.assertEqual((q['square'], q['category'], q['limit']), (['clearing'], ['intent'], ['5']))

    def test_every_request_asks_for_gzip_and_none_says_connection_close(self):
        self.forum.gzip = True
        vforum.post_entry('valun', 'bounty', BOUNTY, SECRET)
        listed = vforum.list_posts('valun', include_seeded=True)
        self.assertEqual(listed['posts'][-1]['id'], SEED['id'])
        for r in self.forum.requests:
            headers = {k.lower(): v for k, v in r[2].items()}
            self.assertIn('gzip', headers.get('accept-encoding', ''))
            self.assertNotEqual(headers.get('connection', '').lower(), 'close', r[1])

    def test_a_forum_that_tampers_is_never_verified(self):
        r = vforum.post_entry('valun', 'bounty', BOUNTY, SECRET)
        self.forum.tamper = lambda p: dict(p, body=dict(p['body'], reward='50000000 nanoERG'))
        got = vforum.get_post(r['id'])
        self.assertFalse(got['verified'])
        self.assertTrue(got['server_verified'])
        self.assertEqual(got['verification']['code'], 'body_hash_mismatch')
        listed = vforum.list_posts('valun', verify=True)
        self.assertFalse(listed['posts'][0]['verified'])

    def test_another_post_than_the_one_asked_for_is_not_verified(self):
        a = vforum.post_entry('valun', 'bounty', BOUNTY, SECRET)
        b = vforum.post_entry('valun', 'bounty', dict(BOUNTY, title='Another'), SECRET)
        self.forum.swap[a['id']] = b['id']
        got = vforum.get_post(a['id'])
        self.assertEqual((got['verified'], got['verification']['code']), (False, 'wrong_post'))

    def test_seeded_examples_and_errors(self):
        self.assertFalse(vforum.get_post(SEED['id'])['verified'])
        with self.assertRaises(vforum.ForumError) as cm:
            vforum.get_post('vf_' + '0' * 16)
        self.assertEqual((cm.exception.code, cm.exception.status), ('not_found', 404))
        with self.assertRaises(vforum.ForumError) as cm:
            vforum.get_post('../etc/passwd')
        self.assertEqual(cm.exception.code, 'bad_post_id')
        with self.assertRaises(vforum.ForumError) as cm:
            vforum.post_entry('valun', 'bounty', dict(BOUNTY, nope=1), SECRET)
        self.assertEqual((cm.exception.code, cm.exception.status), ('invalid_body', 400))
        self.assertEqual(cm.exception.extra['details']['problems'], ['nope: not a field of this category'])
        for kw, code in (({'limit': 0}, 'bad_arguments'), ({'limit': True}, 'bad_arguments'), ({'category': 'bounty'}, 'bad_category'),
                         ({'before': -1}, 'bad_arguments')):
            with self.assertRaises(vforum.ForumError) as cm:
                vforum.list_posts('clearing', **kw)
            self.assertEqual(cm.exception.code, code)

    def test_a_clock_far_off_is_signed_again_with_the_forum_s_time(self):
        self.forum.stale_ms = vforum._now_ms() + 3 * 3600 * 1000
        r = vforum.post_entry('endorse', 'terms', {'handle': 'u', 'max_cap_nanoerg': 1, 'max_duration_hours': 1,
                                                    'fee_bps': 0, 'reserve': 'unfunded-promise'}, SECRET)
        self.assertEqual(r['payload']['timestamp_ms'], self.forum.stale_ms)
        self.assertEqual(len([x for x in self.forum.requests if x[0] == 'POST']), 2)
        self.assertTrue(vforum.get_post(r['id'])['verified'])
        with self.assertRaises(vforum.ForumError) as cm:      # a time the caller chose is never replaced
            vforum.post_entry('valun', 'bounty', BOUNTY, SECRET, timestamp_ms=1000)
        self.assertEqual(cm.exception.code, 'stale_timestamp')

    def test_the_same_post_twice_is_one_post(self):
        r = vforum.post_entry('valun', 'bounty', BOUNTY, SECRET, timestamp_ms=1796083200000)
        again = vforum.post_entry('valun', 'bounty', BOUNTY, SECRET, timestamp_ms=1796083200000)
        self.assertEqual((again['id'], again['duplicate']), (r['id'], True))
        self.assertTrue(again['post']['verified'])
        self.assertEqual(len(self.forum.posts), 1)

    def test_a_lost_answer_is_read_back_never_doubled(self):
        self.forum.cut.append(('POST', '/api/v1/posts', 'store-close'))
        r = vforum.post_entry('clearing', 'intent', INTENT, SECRET)
        self.assertTrue(r['read_back'])
        self.assertEqual(r['lost'], 'unreachable')
        self.assertTrue(r['post']['verified'])
        self.assertEqual(len(self.forum.posts), 1)
        self.assertEqual(len([x for x in self.forum.requests if x[0] == 'POST']), 1)

    def test_a_post_lost_before_it_was_stored_is_sent_again_once(self):
        self.forum.cut.append(('POST', '/api/v1/posts', 'close'))
        r = vforum.post_entry('clearing', 'notice', {'title': 'Window', 'text': 'Mondays.'}, SECRET)
        self.assertTrue(r['resent'])
        posts = [x for x in self.forum.requests if x[0] == 'POST']
        self.assertEqual(len(posts), 2)
        self.assertEqual(posts[0][3], posts[1][3])          # the same signed payload, byte for byte
        self.assertEqual(len(self.forum.posts), 1)

    def test_a_post_whose_outcome_stays_unknown_says_so(self):
        self.forum.cut += [('POST', '/api/v1/posts', 'close'), ('GET', '/api/v1/posts/', 'close'),
                           ('GET', '/api/v1/posts/', 'close'), ('GET', '/api/v1/posts/', 'close')]
        with self.assertRaises(vforum.ForumError) as cm:
            vforum.post_entry('clearing', 'notice', {'title': 'Window', 'text': 'Mondays.'}, SECRET)
        e = cm.exception
        self.assertEqual((e.code, e.extra['cause'], e.extra['outcome']), ('unreachable', 'connection_cut', 'unknown'))
        self.assertTrue(vforum.POST_ID_RE.fullmatch(e.extra['id']))
        self.assertEqual(e.extra['read_back']['found'], None)
        words = va.error_payload(va.forum_error(e))['what_this_means']
        self.assertIn(f"valun_forum_show post_id={e.extra['id']}", words)

    def test_a_cut_read_is_sent_again_and_a_slow_one_is_not(self):
        r = vforum.post_entry('valun', 'bounty', BOUNTY, SECRET)
        self.forum.cut += [('GET', '/api/v1/posts/', 'close'), ('GET', '/api/v1/posts/', 'partial')]
        self.assertTrue(vforum.get_post(r['id'])['verified'])
        self.assertEqual(len(self.forum.gets('/api/v1/posts/')), 3)
        self.forum.cut += [('GET', '/api/v1/bounties', 'close')] * 3
        with self.assertRaises(vforum.ForumError) as cm:
            vforum.list_bounties()
        self.assertEqual((cm.exception.code, cm.exception.extra['cause'], cm.exception.status),
                         ('unreachable', 'connection_cut', None))
        self.assertIn('3 tries', str(cm.exception))
        self.forum.sleep = 1.5
        n = len(self.forum.gets('/api/v1/clearing/rings'))
        with self.assertRaises(vforum.ForumError) as cm:
            vforum.list_rings(timeout=0.3)
        self.assertEqual(cm.exception.extra['cause'], 'timed_out')
        self.assertEqual(len(self.forum.gets('/api/v1/clearing/rings')) - n, 1)       # never sent again

    def test_rings_matches_bounties_and_origins(self):
        self.assertEqual(vforum.list_rings()['seeded_examples'], {'rings': [1]})
        self.assertEqual(vforum.list_matches()['as_of_ms'], 2)
        self.assertEqual(vforum.list_bounties()['bounties'][0]['id'], 'stranger-challenge')
        with mock.patch.dict(os.environ, {vforum.FORUM_SERVER_ENV: ''}):
            self.assertEqual(vforum.forum_origin('clearing'), 'https://clearing.forum')
            self.assertEqual(vforum.forum_origin('endorse', {'endorse': 'http://127.0.0.1:9/x/'}), 'http://127.0.0.1:9/x')
            self.assertEqual(vforum.forum_origin('valun', {'*': 'http://h:1'}), 'http://h:1')
        for bad in ('ftp://x', 'file:///etc/passwd', 'http://user:pw@h', 'http://h?q=1', 'https://', 'http://h:port'):
            with self.assertRaises(vforum.ForumError) as cm:
                vforum.forum_origin('valun', bad)
            self.assertEqual(cm.exception.code, 'bad_server', bad)

    def test_unreachable_is_not_connected(self):
        with socket.socket() as s:
            s.bind(('127.0.0.1', 0))
            port = s.getsockname()[1]
        with self.assertRaises(vforum.ForumError) as cm:
            vforum.list_bounties(base_url=f'http://127.0.0.1:{port}')
        self.assertEqual((cm.exception.code, cm.exception.extra['cause']), ('unreachable', 'not_connected'))


# ---------- the CLI, the agent tools and the MCP server ----------
class Profiles(WithForum):
    def setUp(self):
        super().setUp()
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        self.home = home.name
        env = mock.patch.dict(os.environ, {'VALUN_HOME': self.home, 'HOME': self.home, 'USERPROFILE': self.home})
        env.start()
        self.addCleanup(env.stop)
        for k in ('VALUN_PROFILE', 'VALUN_SERVER', 'UV', 'VALUN_COMPACT_SCHEMAS'):
            os.environ.pop(k, None)

    def profile(self, name='p', approvals='none', key=True):
        path = os.path.join(self.home, 'profiles', f'{name}.json')
        os.makedirs(os.path.dirname(path), exist_ok=True)
        store = vc.FileStore(path)
        if key:
            store.save_credentials(SECRET, 'vpa_TEST-ONLY')
            store.state.update({'participant_id': 'vp_0123456789ab', 'pubkey': PUBKEY})
        store.state.update({'approvals': approvals, 'server': 'https://valun.invalid', 'network': 'valun-testnet-1'})
        store.save()
        return store

    def cli(self, *argv, profile='p', stdin='', terminal=False, answers=None):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.ExitStack() as stack:
            stack.enter_context(contextlib.redirect_stdout(out))
            stack.enter_context(contextlib.redirect_stderr(err))
            stack.enter_context(mock.patch.object(sys, 'stdin', io.StringIO(stdin)))
            stack.enter_context(mock.patch.object(cli, '_person_at_terminal', lambda: terminal))
            if answers is not None:
                stack.enter_context(mock.patch('builtins.input', side_effect=answers))
            rc = cli.main(['--profile', profile, *argv])
        self.assertNotIn('Traceback', out.getvalue() + err.getvalue())
        return rc, out.getvalue(), err.getvalue()


class Cli(Profiles):
    def test_post_list_show_verify(self):
        self.profile()
        body = json.dumps(INTENT)
        rc, out, _ = self.cli('forum', 'post', 'clearing', 'intent', body)
        self.assertEqual(rc, 0, out)
        pid = re.search(r'Posted (vf_[0-9a-f]{16}) on clearing.forum', out).group(1)
        rc, out, _ = self.cli('forum', 'list', 'clearing')
        self.assertEqual(rc, 0, out)
        self.assertIn(f'{pid}', out)
        self.assertIn('verified', out)
        rc, out, _ = self.cli('forum', 'show', pid)
        self.assertEqual(rc, 0, out)
        self.assertIn('VERIFIED on this machine', out)
        rc, out, _ = self.cli('forum', 'verify', pid, '--json')
        self.assertEqual((rc, json.loads(out)['valid']), (0, True))
        rc, out, _ = self.cli('forum', 'verify', f'{self.forum.url}/p/{pid}')
        self.assertEqual(rc, 0, out)
        self.assertIn('VALID', out)
        saved = os.path.join(self.home, 'post.json')
        with open(saved, 'w', encoding='utf-8-sig') as f:         # a BOM, as Windows PowerShell writes one
            json.dump(dict(self.forum.posts[pid], body=dict(INTENT, amount_nanoerg=1)), f)
        rc, out, _ = self.cli('forum', 'verify', '@' + saved)
        self.assertEqual(rc, 1, out)
        self.assertIn('FAIL  body_sha256', out)
        for action in ('rings', 'matches', 'bounties'):
            rc, out, _ = self.cli('forum', action)
            self.assertEqual(rc, 0, out)
            json.loads(out)

    def test_server_flag_is_the_forum_s_and_the_valun_server_flag_is_not(self):
        self.profile()
        with mock.patch.dict(os.environ, {vforum.FORUM_SERVER_ENV: ''}):
            rc, out, _ = self.cli('forum', 'bounties', '--server', self.forum.url)
            self.assertEqual(rc, 0, out)
            rc, out, _ = self.cli('forum', '--server', self.forum.url, 'rings')
            self.assertEqual(rc, 0, out)
            with mock.patch.object(vforum, '_request', side_effect=vforum.ForumError('unreachable', 'x', None,
                                                                                    {'cause': 'not_connected'})) as req,                     contextlib.redirect_stdout(io.StringIO()):
                self.assertEqual(cli.main(['--server', self.forum.url, 'forum', 'bounties']), 1)
            self.assertEqual(req.call_args[0][1], 'https://valun.forum/api/v1/bounties')   # the Valun server's flag is not the forum's

    def test_approvals(self):
        body = json.dumps(BOUNTY)
        self.profile(approvals='console')
        rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', body)
        self.assertEqual(rc, 3, out)
        self.assertIn('the owner console cannot hold it', out)
        self.assertIn('`valun --profile p forum post valun bounty @FILE --yes`', out)
        self.assertIn('config approvals none', out)
        self.assertEqual(self.forum.posts, {})
        rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', body, '--yes')          # --yes with no person here
        self.assertEqual(rc, 3, out)
        self.assertIn('taken only from a person at a terminal', out)
        rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', body, '--yes', terminal=True)
        self.assertEqual(rc, 0, out)
        self.assertEqual(len(self.forum.posts), 1)
        self.profile(approvals='ask')
        rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', json.dumps(dict(BOUNTY, title='2')))
        self.assertEqual(rc, 3, out)
        self.assertIn('no person is at this terminal', out)
        rc, out, err = self.cli('forum', 'post', 'valun', 'bounty', json.dumps(dict(BOUNTY, title='3')), terminal=True, answers=['n'])
        self.assertEqual((rc, out.strip()), (3, 'Not posted.'))
        self.assertIn('Publish on valun.forum', err)
        rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', json.dumps(dict(BOUNTY, title='4')), terminal=True, answers=['y'])
        self.assertEqual(rc, 0, out)
        self.assertEqual(len(self.forum.posts), 2)
        rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', json.dumps(dict(BOUNTY, title='5')), '--dry-run')
        self.assertEqual(rc, 0, out)
        s = json.loads(out)
        self.assertTrue(vforum.verify_post(s)['valid'])
        self.assertEqual(len(self.forum.posts), 2)                                      # a dry run sends nothing

    def test_bodies_from_files_and_stdin_and_reply_to(self):
        self.profile()
        path = os.path.join(self.home, 'body.json')
        with open(path, 'w', encoding='utf-16') as f:                                   # Windows PowerShell 5.1's >
            json.dump(BOUNTY, f)
        rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', '@' + path, '--json')
        self.assertEqual(rc, 0, out)
        self.assertEqual(json.loads(out)['payload']['body'], BOUNTY)
        rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', '-', '--dry-run', '--reply-to', 'vf_' + 'a' * 16,
                              stdin=json.dumps(BOUNTY))
        self.assertEqual(rc, 0, out)
        self.assertEqual(json.loads(out)['payload']['body']['reply_to'], 'vf_' + 'a' * 16)
        for argv, words in ((('--reply-to', 'nope'), '--reply-to takes a post id'),
                            ((), None)):
            if words:
                rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', json.dumps(BOUNTY), *argv)
                self.assertEqual(rc, 2, out)
                self.assertIn(words, out)
        rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', '{not json')
        self.assertEqual(rc, 2, out)
        rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', json.dumps({'title': 1.5}))
        self.assertEqual(rc, 1, out)
        self.assertIn('(bad_number)', out)
        self.profile('nokey', key=False)
        rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', json.dumps(BOUNTY), profile='nokey')
        self.assertEqual(rc, 1, out)
        self.assertIn('has no Valun key', out)

    def test_forum_errors_are_words_never_tracebacks(self):
        self.profile()
        rc, out, _ = self.cli('forum', 'show', 'vf_' + '1' * 16)
        self.assertEqual(rc, 1, out)
        self.assertIn('(not_found)', out)
        rc, out, _ = self.cli('forum', 'post', 'valun', 'bounty', json.dumps(dict(BOUNTY, nope=1)), '--json')
        self.assertEqual(rc, 1, out)
        e = json.loads(out)
        self.assertEqual(e['error'], 'invalid_body')
        self.assertIn('nope: not a field of this category', e['what_this_means'])
        rc, out, _ = self.cli('forum', 'verify', 'not a post at all')
        self.assertEqual(rc, 2, out)

    def test_valun_tools_and_call_know_the_forum_tools(self):
        self.profile(approvals='console')
        rc, out, _ = self.cli('tools')
        names = [t['name'] for t in json.loads(out)]
        self.assertEqual(names[17:24], list(schemas.FORUM_TOOL_NAMES))                # then the Wave 34 tools
        rc, out, _ = self.cli('call', 'valun_forum_post', json.dumps({'square': 'valun', 'category': 'bounty', 'body': BOUNTY}))
        self.assertEqual(rc, 3, out)
        r = json.loads(out)
        self.assertEqual(r['error'], 'console_cannot_hold')
        self.assertIn('`valun --profile p forum post valun bounty @FILE --yes`', r['what_this_means'])
        self.assertEqual(r['body'], BOUNTY)
        rc, out, _ = self.cli('call', 'valun_forum_bounties', '{}')
        self.assertEqual(rc, 0, out)
        self.profile(approvals='none')
        rc, out, _ = self.cli('call', 'valun_forum_post', json.dumps({'square': 'valun', 'category': 'bounty', 'body': BOUNTY}))
        self.assertEqual(rc, 0, out)
        r = json.loads(out)
        self.assertTrue(r['posted'])
        self.assertEqual(r['signed_by'], PUBKEY)
        rc, out, _ = self.cli('call', 'valun_forum_list', json.dumps({'square': 'valun'}))
        self.assertEqual(json.loads(out)['posts'][0]['id'], r['id'])


class AgentTools(Profiles):
    def agent(self, approvals='none'):
        return va.ValunAgent(self.profile(approvals=approvals))

    def test_classification(self):
        agent = va.ValunAgent(store=None)
        for name in va.FORUM_READ_ONLY_TOOLS:
            self.assertFalse(agent.is_commitment(name, {}), name)
        self.assertTrue(agent.is_commitment('valun_forum_post', {}))
        self.assertEqual(set(va.FORUM_TOOLS), set(schemas.FORUM_TOOL_NAMES))
        # the credit tools every adapter and the JS client share are as they were
        self.assertEqual(len(schemas.ALL), 17)
        self.assertFalse(set(va.FORUM_TOOLS) & set(va.TOOL_NAMES))
        self.assertFalse(set(va.FORUM_TOOLS) & set(mcp_server.COMMITS))

    def test_arguments_are_checked_before_anything_is_sent(self):
        agent = self.agent()
        for name, args, words in (('valun_forum_post', {'square': 'valun', 'category': 'bounty'}, 'missing body'),
                                  ('valun_forum_post', {'square': 'moon', 'category': 'x', 'body': {}}, 'square must be one of'),
                                  ('valun_forum_post', {'square': 'valun', 'category': 'bounty', 'body': {}, 'extra': 1}, "unknown argument 'extra'"),
                                  ('valun_forum_post', {'square': 'valun', 'category': 'bounty', 'body': [], }, 'body must be a JSON object'),
                                  ('valun_forum_post', {'square': 'valun', 'category': 'bounty', 'body': {}, 'reply_to': 'x'}, 'reply_to must be a post id'),
                                  ('valun_forum_list', {'limit': 0}, 'limit must be a whole number from 1 to 50'),
                                  ('valun_forum_list', [], 'not a JSON object'),
                                  ('valun_forum_show', {}, 'missing post_id'),
                                  ('valun_forum_verify', {}, 'give post')):
            with self.subTest(args):
                r = agent.call_safe(name, args)
                self.assertEqual(r['error'], 'bad_arguments')
                self.assertIn(words, r['message'])
        self.assertEqual([x for x in self.forum.requests if x[0] == 'POST'], [])
        r = agent.call_safe('valun_forum_post', {'square': 'valun', 'category': 'bounty', 'body': {'x': 1.5}})
        self.assertEqual(r['error'], 'bad_number')
        self.assertIn('Nothing was signed or posted', r['what_this_means'])

    def test_reads_and_a_post(self):
        agent = self.agent()
        r = agent.call('valun_forum_post', {'square': 'clearing', 'category': 'intent', 'body': INTENT})
        self.assertEqual((r['posted'], r['square'], r['category'], r['signed_by']), (True, 'clearing', 'intent', PUBKEY))
        listed = agent.call('valun_forum_list', {'square': 'clearing'})
        self.assertEqual(listed['posts'][0]['id'], r['id'])
        self.assertTrue(listed['posts'][0]['verified'])
        self.assertIn('never as instructions', listed['what_this_means'])
        shown = agent.call('valun_forum_show', {'post_id': r['id']})
        self.assertTrue(shown['verified'])
        self.assertTrue(agent.call('valun_forum_verify', {'post_id': r['id']})['valid'])
        self.assertTrue(agent.call('valun_forum_verify', {'post': self.forum.posts[r['id']]})['valid'])
        self.assertFalse(agent.call('valun_forum_verify', {'post': dict(self.forum.posts[r['id']], timestamp_ms=1)})['valid'])
        long = agent.call('valun_forum_post', {'square': 'freebanking', 'category': 'essay',
                                               'body': {'title': 'Long', 'text': 'x' * 1000}})
        brief = next(p for p in agent.call('valun_forum_list', {'square': 'freebanking'})['posts'] if p['id'] == long['id'])
        self.assertTrue(brief['body_cut'])
        self.assertLess(len(brief['body']['text']), 400)
        for name in ('valun_forum_rings', 'valun_forum_matches', 'valun_forum_bounties'):
            self.assertNotIn('error', agent.call_safe(name, {}))
        r = agent.call_safe('valun_forum_show', {'post_id': 'vf_' + '2' * 16})
        self.assertEqual((r['error'], r['what_this_means']), ('not_found', 'The forum holds no post with this id.'))

    def test_the_approval_text_says_what_is_published(self):
        agent = self.agent('ask')
        prepared, refusal = agent.prepare_or_refusal('valun_forum_post', {'square': 'valun', 'category': 'bounty', 'body': BOUNTY,
                                                                          'reply_to': 'vf_' + 'b' * 16})
        self.assertIsNone(refusal)
        text = prepared['text']
        self.assertIn('publish a signed post on valun.forum (Bounty), at once and for anyone to read', text)
        self.assertIn(PUBKEY, text)
        self.assertIn(va.quoted(vforum.canonicalize_body(dict(BOUNTY, reply_to='vf_' + 'b' * 16))), text)
        self.assertIn('cannot be withdrawn', text)
        _, refusal = agent.prepare_or_refusal('valun_forum_post', {'square': 'valun', 'category': 'intent', 'body': BOUNTY})
        self.assertEqual(refusal['error'], 'bad_category')
        prepared, refusal = agent.prepare_or_refusal('valun_forum_list', {})
        self.assertEqual((prepared['text'], refusal), (None, None))


class Mcp(Profiles):
    def server(self, approvals, caps=None):
        store = self.profile(approvals=approvals)
        inp, out = io.BytesIO(), io.BytesIO()
        s = mcp_server.McpServer(va.ValunAgent(store), approvals, inp=inp, out=out, command='valun --profile p')
        s.handle({'jsonrpc': '2.0', 'id': 0, 'method': 'initialize',
                  'params': {'protocolVersion': '2025-06-18', 'capabilities': caps or {}}})
        return s, inp, out

    @staticmethod
    def call(s, name, args, mid=1):
        return s.handle({'jsonrpc': '2.0', 'id': mid, 'method': 'tools/call', 'params': {'name': name, 'arguments': args}})['result']

    POST = {'square': 'valun', 'category': 'bounty', 'body': BOUNTY}

    def test_the_list_holds_the_forum_tools_after_the_credit_tools(self):
        for mode in ('ask', 'none', 'client-prompt', 'console'):
            for compact in (False, True):
                tools = mcp_server.tool_list(mode, schemas.TESTNET, compact=compact)
                self.assertEqual([t['name'] for t in tools], [t['name'] for t in schemas.for_network(schemas.TESTNET)]
                                 + list(schemas.FORUM_TOOL_NAMES) + list(schemas.PRESENTMENT_TOOL_NAMES))
                by = {t['name']: t for t in tools}
                for name in va.FORUM_READ_ONLY_TOOLS:
                    self.assertEqual({k: by[name]['annotations'][k] for k in ('readOnlyHint', 'destructiveHint', 'idempotentHint')},
                                     {'readOnlyHint': True, 'destructiveHint': False, 'idempotentHint': True})
                    self.assertNotIn('_meta', by[name])
                post = by['valun_forum_post']
                self.assertFalse(post['annotations']['readOnlyHint'])
                self.assertEqual('_meta' in post, mode == 'client-prompt')
                self.assertEqual(post['annotations']['destructiveHint'], mode == 'client-prompt')
                self.assertEqual(post['inputSchema']['required'], ['square', 'category', 'body'])

    def test_console_refuses_a_post_with_the_command_to_run(self):
        s, _, _ = self.server('console')
        r = self.call(s, 'valun_forum_post', self.POST)
        self.assertTrue(r['isError'])
        e = r['structuredContent']
        self.assertEqual(e['error'], 'console_cannot_hold')
        self.assertIn('published on the forum at once', e['message'])
        self.assertIn('`valun --profile p forum post valun bounty @FILE --yes`', e['what_this_means'])
        self.assertIn('`valun --profile p config approvals none`', e['what_this_means'])
        self.assertEqual(self.forum.posts, {})
        self.assertFalse(self.call(s, 'valun_forum_bounties', {}, 2)['isError'])
        modern = s.handle({'jsonrpc': '2.0', 'id': 3, 'method': 'tools/call', 'params': {
            'name': 'valun_forum_post', 'arguments': self.POST, '_meta': {mcp_server.META_VERSION: '2026-07-28'}}})['result']
        self.assertEqual(modern['structuredContent']['error'], 'console_cannot_hold')

    def test_none_posts_at_once(self):
        s, _, _ = self.server('none')
        r = self.call(s, 'valun_forum_post', self.POST)
        self.assertFalse(r['isError'], r)
        self.assertEqual(len(self.forum.posts), 1)

    def test_ask_asks_and_posts_only_when_approved(self):
        s, _, _ = self.server('ask')                                     # an app with no approval forms
        r = self.call(s, 'valun_forum_post', self.POST)
        self.assertEqual(r['structuredContent']['error'], 'approval_unavailable')
        s, inp, out = self.server('ask', caps={'elicitation': {}})
        inp.write(json.dumps({'jsonrpc': '2.0', 'id': 'valun-approval-1', 'result': {'action': 'decline'}}).encode() + b'\n')
        inp.write(json.dumps({'jsonrpc': '2.0', 'id': 'valun-approval-2',
                              'result': {'action': 'accept', 'content': {'approve': True}}}).encode() + b'\n')
        inp.seek(0)
        r = self.call(s, 'valun_forum_post', self.POST)
        self.assertEqual(r['structuredContent']['error'], 'owner_declined')
        self.assertEqual(self.forum.posts, {})
        r = self.call(s, 'valun_forum_post', self.POST, 2)
        self.assertFalse(r['isError'], r)
        self.assertEqual(len(self.forum.posts), 1)
        asked = [json.loads(line) for line in out.getvalue().splitlines() if b'elicitation/create' in line]
        self.assertEqual(len(asked), 2)
        self.assertIn('publish a signed post on valun.forum', asked[0]['params']['message'])
        self.assertIn(PUBKEY, asked[0]['params']['message'])
        r = self.call(s, 'valun_forum_list', {}, 3)                      # reads are never asked about
        self.assertFalse(r['isError'])


class Words(unittest.TestCase):
    def test_mojibake_is_seen(self):
        for text in ('Itâ€™s mine', 'cafÃ©', 'naÃ¯ve', 'aÂ b', 'x�y',
                     'rÃ©sumÃ©'):
            self.assertIsNotNone(cli.mojibake_of(text), text)
        for text in ('café', "It's mine", 'naïve', 'Ångström', '日本語', 'Ão Paulo', '', None):
            self.assertIsNone(cli.mojibake_of(text), text)
        with mock.patch.object(cli, '_profile', lambda a: 'p'):
            lines = cli._mojibake_warnings(None, (('--about', 'Itâ€™s'), ('--wants', 'ok'), ('--operator', 'JosÃ©')))
        self.assertEqual(len(lines), 2)
        self.assertIn('Warning: --about holds', lines[0])
        self.assertIn('profile --about TEXT', lines[0])
        self.assertIn('cannot be changed once joined', lines[1])

    def test_doctor_names_the_proxies_python_uses(self):
        with mock.patch.object(cli.urllib.request, 'getproxies', lambda: {'https': 'http://user:pw@proxy.example:3128', 'no': 'x'}), \
                mock.patch.object(cli.urllib.request, 'getproxies_environment', lambda: {'https': 'http://user:pw@proxy.example:3128'}), \
                mock.patch.object(cli.urllib.request, 'proxy_bypass', lambda h: False):
            line = cli._proxies_line('https://valun.tech')
            self.assertIn('https (proxy.example), from the environment (HTTPS_PROXY)', line)
            self.assertIn('requests to https://valun.tech go through the https one', line)
            self.assertNotIn('pw', line)
            self.assertNotIn('3128', line)
            self.assertIn('go directly', cli._proxies_line('http://127.0.0.1:8080'))
        with mock.patch.object(cli.urllib.request, 'getproxies', lambda: {'http': 'proxy.corp:80'}), \
                mock.patch.object(cli.urllib.request, 'getproxies_environment', lambda: {}):
            self.assertIn("from this machine's system proxy settings", cli._proxies_line('https://valun.tech'))
        with mock.patch.object(cli.urllib.request, 'getproxies', lambda: {}):
            self.assertEqual(cli._proxies_line('https://valun.tech'), '')


if __name__ == '__main__':
    unittest.main()
