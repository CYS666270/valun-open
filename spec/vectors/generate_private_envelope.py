#!/usr/bin/env python3
"""Writes spec/vectors/private-envelope.json: the valun-private/1 vectors both clients are held to, byte for byte.

    python spec/vectors/generate_private_envelope.py            write the file next to this script
    python spec/vectors/generate_private_envelope.py --check    exit 1 unless the committed file is what this writes

valun-private/1 is client-side only (the server never sees a key or a plaintext), so unlike the other vectors here these
come from the Python reference, python/src/valun/private_envelope.py, with public test keys: each key's secret is
sha256("valun-open/spec/private-envelope/<name>") mod (n - 1) + 1, and every nonce is fixed. Output is deterministic.
python/tests/test_private_envelope.py checks that this script reproduces the committed file and that the Python
module meets every vector; js/test/private-envelope.test.js checks the JavaScript module against the same file (and
the shared points and HKDF outputs against Node's OpenSSL: an independent implementation).

  encrypt[]      plaintext (or plaintext_repeat {unit, times}), keys, nonce -> every intermediate value (Z, prk,
                 enc_key, mac_key, aad, the first keystream block, ciphertext, tag) and the envelope (or, for the
                 largest, its sha256); decrypting it, as either party, gives the plaintext back
  refuse[]       an envelope (or a named mutation of one) opened with given expectations -> the refusal code
  refuse_encrypt[]  encrypt arguments -> the refusal code
  sizes[]        envelope_chars / max_plaintext_bytes for the server's field limits
  deal_fields[]  a deal view opened by each party (and a stranger) -> decrypt_deal_fields' whole result
Standard library only; Python 3.10 or later; no network.
"""
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.abspath(os.path.join(HERE, '..', '..', 'python', 'src'))
sys.dont_write_bytecode = True
sys.path.insert(0, SRC)
from valun import basis as vb  # noqa: E402
from valun import private_envelope as pe  # noqa: E402

OUT = os.path.join(HERE, 'private-envelope.json')
TESTNET, PILOT, MAINNET = 'valun-testnet-1', 'valun-pilot-1', 'valun-mainnet-1'


def key(name):
    s = (int(hashlib.sha256(f'valun-open/spec/private-envelope/{name}'.encode()).hexdigest(), 16) % (vb.N - 1)) + 1
    secret = s.to_bytes(32, 'big')
    return {'secret': secret.hex(), 'pubkey': vb.public_key(secret).hex()}


KEYS = {n: key(n) for n in ('alice', 'bob', 'carol')}
SK = {n: bytes.fromhex(k['secret']) for n, k in KEYS.items()}
PK = {n: k['pubkey'] for n, k in KEYS.items()}


def off_curve_x():
    """The smallest x >= 1 with no point on secp256k1 (x^3 + 7 is not a square mod p)."""
    x = 1
    while pow((x ** 3 + 7) % vb.P, (vb.P - 1) // 2, vb.P) == 1:
        x += 1
    return '%064x' % x


OFF_CURVE = off_curve_x()


def nonce(label):
    return hashlib.sha256(f'valun-open/spec/private-envelope/nonce/{label}'.encode()).digest()[:pe.NONCE_BYTES]


def text_of(case):
    if 'plaintext' in case:
        return case['plaintext']
    r = case['plaintext_repeat']
    return r['unit'] * r['times']


ENCRYPT = [
    {'name': 'ascii description, alice to bob', 'sender': 'alice', 'recipient': 'bob', 'network': TESTNET,
     'field_kind': 'description', 'plaintext': 'Write a 400-word brief on Ergo testnet reserves, with 3 sources.'},
    {'name': 'unicode deliverable spec, bob to alice', 'sender': 'bob', 'recipient': 'alice', 'network': TESTNET,
     'field_kind': 'deliverable_spec', 'plaintext': 'Résumé — 契約書 📄: «markdown», ≤ 500 mots ✓'},
    {'name': 'empty text', 'sender': 'alice', 'recipient': 'bob', 'network': TESTNET, 'field_kind': 'description',
     'plaintext': ''},
    {'name': 'one byte', 'sender': 'alice', 'recipient': 'bob', 'network': TESTNET, 'field_kind': 'description',
     'plaintext': 'x'},
    {'name': '31 bytes', 'sender': 'bob', 'recipient': 'alice', 'network': TESTNET, 'field_kind': 'deliverable',
     'plaintext': 'a' * 31},
    {'name': 'one keystream block exactly (32 bytes)', 'sender': 'bob', 'recipient': 'alice', 'network': TESTNET,
     'field_kind': 'deliverable', 'plaintext': 'b' * 32},
    {'name': '33 bytes', 'sender': 'bob', 'recipient': 'alice', 'network': TESTNET, 'field_kind': 'deliverable',
     'plaintext': 'c' * 33},
    {'name': 'a leading byte order mark is kept', 'sender': 'alice', 'recipient': 'bob', 'network': TESTNET,
     'field_kind': 'description', 'plaintext': '﻿BOM first, then text'},
    {'name': 'control characters, quotes, colons and newlines', 'sender': 'alice', 'recipient': 'bob', 'network': TESTNET,
     'field_kind': 'description', 'plaintext': 'line 1\nline 2\r\n\ttab "quote" \\ back: colon:\u0000nul‮bidi'},
    {'name': 'pilot network', 'sender': 'alice', 'recipient': 'bob', 'network': PILOT, 'field_kind': 'deliverable_spec',
     'plaintext': 'One markdown file.'},
    {'name': 'a 6000-byte delivery', 'sender': 'bob', 'recipient': 'alice', 'network': TESTNET, 'field_kind': 'deliverable',
     'plaintext_repeat': {'unit': 'Delivered paragraph, ünïcödé ✓. ', 'times': 160}},
    {'name': 'the largest text (65536 bytes)', 'sender': 'alice', 'recipient': 'bob', 'network': TESTNET,
     'field_kind': 'deliverable', 'plaintext_repeat': {'unit': 'é', 'times': 32768}, 'digest_only': True},
]


def encrypt_vector(case):
    text = text_of(case)
    n = nonce(case['name'])
    sender, recipient = PK[case['sender']], PK[case['recipient']]
    z = pe.shared_point(SK[case['sender']], recipient)
    prk, enc_key, mac_key = pe.derive_keys(z, sender, recipient, n)
    aad = pe.associated_data(case['network'], sender, recipient, case['field_kind'], n.hex())
    envelope = pe.encrypt(text, SK[case['sender']], recipient, case['network'], case['field_kind'], nonce=n)
    p = pe.parse(envelope)
    assert pe.decrypt(envelope, SK[case['recipient']], case['network'], case['field_kind'], sender) == text
    assert pe.decrypt(envelope, SK[case['sender']], case['network'], case['field_kind'], recipient,
                      expected_sender=sender) == text
    assert z == pe.shared_point(SK[case['recipient']], sender)
    out = {k: v for k, v in case.items() if k != 'digest_only'}
    out.update(nonce=n.hex(), plaintext_utf8_bytes=len(text.encode('utf-8')), shared=z.hex(), prk=prk.hex(),
               enc_key=enc_key.hex(), mac_key=mac_key.hex(), aad=aad.decode('utf-8'),
               keystream_block_0=pe.keystream(enc_key, n, 32).hex(), tag=p['tag'], envelope_chars=len(envelope),
               envelope_sha256=hashlib.sha256(envelope.encode('ascii')).hexdigest())
    if not case.get('digest_only'):
        out.update(ciphertext=pe._b64url(p['ciphertext']), envelope=envelope)
    return out


def mutate(envelope, how):
    parts = envelope.split(':')
    p = dict(zip(('protocol', 'network', 'sender', 'recipient', 'field_kind', 'nonce', 'ciphertext', 'tag'), parts))
    if how == 'flip_ciphertext_bit':
        data = bytearray(pe.parse(envelope)['ciphertext'])
        data[len(data) // 2] ^= 0x01
        p['ciphertext'] = pe._b64url(bytes(data))
    elif how == 'flip_tag_bit':
        p['tag'] = ('%064x' % (int(p['tag'], 16) ^ 1))
    elif how == 'other_nonce':
        p['nonce'] = nonce('another nonce').hex()
    elif how == 'swap_sender_recipient':
        p['sender'], p['recipient'] = p['recipient'], p['sender']
    elif how.startswith('field_kind='):
        p['field_kind'] = how.split('=', 1)[1]
    elif how.startswith('network='):
        p['network'] = how.split('=', 1)[1]
    elif how == 'drop_last_ciphertext_byte':
        p['ciphertext'] = pe._b64url(pe.parse(envelope)['ciphertext'][:-1])
    elif how == 'append_ciphertext_byte':
        p['ciphertext'] = pe._b64url(pe.parse(envelope)['ciphertext'] + b'\x00')
    elif how == 'uppercase_tag':
        p['tag'] = p['tag'].upper()
    elif how == 'uppercase_sender':
        p['sender'] = p['sender'].upper()
    elif how == 'pad_ciphertext':
        p['ciphertext'] += '='
    elif how == 'standard_base64_alphabet':
        p['ciphertext'] = p['ciphertext'].replace('-', '+').replace('_', '/')
    elif how == 'noncanonical_base64':
        c = p['ciphertext']
        alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
        p['ciphertext'] = c[:-1] + alphabet[alphabet.index(c[-1]) | 1]
    elif how == 'short_nonce':
        p['nonce'] = p['nonce'][:-2]
    elif how == 'sender_is_recipient':
        p['sender'] = p['recipient']
    elif how == 'extra_part':
        return envelope + ':00'
    elif how == 'missing_part':
        return ':'.join(parts[:-1])
    elif how == 'other_protocol':
        return 'valun-private/2:' + envelope[len(pe.PREFIX):]
    else:
        raise ValueError(how)
    return ':'.join(p[k] for k in ('protocol', 'network', 'sender', 'recipient', 'field_kind', 'nonce', 'ciphertext', 'tag'))


def raw_envelope(data, sender, recipient, network, field_kind, n):
    """An envelope of raw bytes (not necessarily UTF-8), built from the module's own parts: only for vectors."""
    _prk, enc_key, mac_key = pe.derive_keys(pe.shared_point(SK[sender], PK[recipient]), PK[sender], PK[recipient], n)
    ct = bytes(a ^ b for a, b in zip(data, pe.keystream(enc_key, n, len(data))))
    tag = pe.compute_tag(mac_key, pe.associated_data(network, PK[sender], PK[recipient], field_kind, n.hex()), ct)
    return ':'.join((pe.PROTOCOL, network, PK[sender], PK[recipient], field_kind, n.hex(), pe._b64url(ct), tag.hex()))


def refusals(base):
    """Cases against the first vector (alice to bob, a description on the testnet), opened by bob unless stated."""
    ab = dict(secret='bob', network=TESTNET, field_kind='description', peer='alice')
    cases = []

    def add(name, envelope=None, mutation=None, code=None, **over):
        c = {'name': name, **ab, **over}
        if mutation is not None:
            c['mutation'] = mutation
        c['envelope'] = envelope if envelope is not None else (mutate(base, mutation) if mutation else base)
        c['code'] = code
        cases.append(c)

    add('a flipped ciphertext bit fails the tag before anything is decrypted', mutation='flip_ciphertext_bit', code='bad_tag')
    add('a flipped tag bit', mutation='flip_tag_bit', code='bad_tag')
    add('another nonce', mutation='other_nonce', code='bad_tag')
    add('sender and recipient swapped in the header', mutation='swap_sender_recipient', code='bad_tag')
    add('a ciphertext one byte short', mutation='drop_last_ciphertext_byte', code='bad_tag')
    add('a ciphertext one byte longer', mutation='append_ciphertext_byte', code='bad_tag')
    add('cross-field swap: a description opened as the deliverable spec', field_kind='deliverable_spec', code='wrong_field_kind')
    add('cross-field swap: a description opened as a delivery', field_kind='deliverable', code='wrong_field_kind')
    add('cross-field swap with the header rewritten to match', mutation='field_kind=deliverable_spec',
        field_kind='deliverable_spec', code='bad_tag')
    add('cross-network: a testnet envelope opened for mainnet', network=MAINNET, code='wrong_network')
    add('cross-network with the header rewritten to match', mutation='network=' + MAINNET, network=MAINNET, code='bad_tag')
    add('a stranger (carol) cannot open alice-bob', secret='carol', peer='alice', code='not_a_party')
    add('a stranger (carol) naming bob as the peer', secret='carol', peer='bob', code='not_a_party')
    add('bob expecting carol as the peer', peer='carol', code='wrong_peer')
    add('bob expecting himself as the sender', expected_sender='bob', code='wrong_sender')
    add('the expected sender is neither party', expected_sender='carol', code='bad_arguments')
    add('the peer is the opener itself', peer='bob', code='bad_key')
    forged = pe.encrypt('Pay carol instead.', SK['carol'], PK['bob'], TESTNET, 'description', nonce=nonce('forged'))
    add('carol encrypts to bob and rewrites the header to name alice as the sender',
        envelope=forged.replace(PK['carol'], PK['alice']), code='bad_tag')
    add('carol encrypts to bob as herself: bob, expecting alice, refuses it', envelope=forged, code='wrong_peer')
    add('a valid tag over bytes that are not UTF-8',
        envelope=raw_envelope(b'ok \xff\xfe \xed\xa0\x80', 'alice', 'bob', TESTNET, 'description', nonce('not utf-8')),
        code='bad_plaintext')
    for m in ('uppercase_tag', 'uppercase_sender', 'pad_ciphertext', 'standard_base64_alphabet', 'noncanonical_base64',
              'short_nonce', 'sender_is_recipient', 'extra_part', 'missing_part', 'other_protocol'):
        add(f'malformed: {m}', mutation=m, code='bad_envelope')
    add('malformed: not an envelope at all', envelope='Write a 400-word brief.', code='bad_envelope')
    add('malformed: an unknown field kind', envelope=base.replace(':description:', ':terms:'), code='bad_envelope')
    add('arguments: an unknown field kind', field_kind='terms', code='bad_arguments')
    add('arguments: a network that is not one', network='Valun Testnet', code='bad_arguments')
    add('arguments: no secret key', secret=None, code='no_key')
    add('arguments: a secret key of the wrong length', secret='00' * 31, code='bad_key')
    add('arguments: the secret key 0', secret='00' * 32, code='bad_key')
    add('arguments: the secret key n', secret='%064x' % vb.N, code='bad_key')
    add('arguments: a peer key not on the curve', peer='02' + OFF_CURVE, code='bad_key')
    add('arguments: a peer key with x >= p', peer='02' + 'ff' * 32, code='bad_key')
    add('arguments: an uncompressed-prefix peer key', peer='04' + PK['alice'][2:], code='bad_key')
    for c in cases:
        check_refusal(c)
    return cases


def secret_of(c):
    s = c['secret']
    return None if s is None else KEYS[s]['secret'] if s in KEYS else s


def key_of(v):
    return None if v is None else PK[v] if v in PK else v


def check_refusal(c):
    try:
        pe.decrypt(c['envelope'], secret_of(c), c['network'], c['field_kind'], key_of(c['peer']),
                   expected_sender=key_of(c.get('expected_sender')))
    except pe.PrivateEnvelopeError as e:
        assert e.code == c['code'], (c['name'], e.code, str(e))
        return
    raise AssertionError(f"{c['name']}: opened")


def encrypt_refusals():
    good = dict(plaintext='hello', secret='alice', recipient='bob', network=TESTNET, field_kind='description')
    cases = [
        dict(good, name='the recipient is the sender', recipient='alice', code='bad_key'),
        dict(good, name='a recipient key not on the curve', recipient='03' + OFF_CURVE, code='bad_key'),
        dict(good, name='no secret key', secret=None, code='no_key'),
        dict(good, name='the secret key n', secret='%064x' % vb.N, code='bad_key'),
        dict(good, name='an unknown field kind', field_kind='title', code='bad_arguments'),
        dict(good, name='a network with a colon', network='valun:testnet', code='bad_arguments'),
        dict(good, name='a network with a newline', network='valun-testnet-1\nx', code='bad_arguments'),
        dict(good, name='a text one byte over the limit', plaintext_repeat={'unit': 'a', 'times': pe.MAX_PLAINTEXT_BYTES + 1},
             code='too_large'),
        dict(good, name='not text', plaintext=None, code='bad_plaintext'),
        dict(good, name='a nonce of 23 bytes', nonce='00' * 23, code='bad_arguments'),
    ]
    for c in cases:
        if 'plaintext_repeat' in c:
            c.pop('plaintext')
        try:
            pe.encrypt(text_of(c) if 'plaintext_repeat' in c else c['plaintext'], secret_of(c), key_of(c['recipient']),
                       c['network'], c['field_kind'], nonce=bytes.fromhex(c['nonce']) if 'nonce' in c else nonce(c['name']))
        except pe.PrivateEnvelopeError as e:
            assert e.code == c['code'], (c['name'], e.code, str(e))
            continue
        raise AssertionError(f"{c['name']}: encrypted")
    return cases


def sizes():
    out = []
    for network in (TESTNET, PILOT):
        for field_kind, limit in (('description', 2000), ('deliverable_spec', 500), ('deliverable', 32768)):
            out.append({'network': network, 'field_kind': field_kind, 'max_chars': limit,
                        'empty_envelope_chars': pe.envelope_chars(0, network, field_kind),
                        'max_plaintext_bytes': pe.max_plaintext_bytes(limit, network, field_kind)})
    out.append({'network': TESTNET, 'field_kind': 'description', 'max_chars': 100,
                'empty_envelope_chars': pe.envelope_chars(0, TESTNET, 'description'),
                'max_plaintext_bytes': pe.max_plaintext_bytes(100, TESTNET, 'description')})
    return out


def deal_fields():
    desc = pe.encrypt('Summarise the attached paper in 300-400 words.', SK['alice'], PK['bob'], TESTNET, 'description',
                      nonce=nonce('deal/description'))
    spec = pe.encrypt('One markdown file.', SK['alice'], PK['bob'], TESTNET, 'deliverable_spec', nonce=nonce('deal/spec'))
    work = pe.encrypt('The summary: ' + 'words ' * 50, SK['bob'], PK['alice'], TESTNET, 'deliverable', nonce=nonce('deal/work'))
    by_alice = pe.encrypt('Pretending to deliver.', SK['alice'], PK['bob'], TESTNET, 'deliverable', nonce=nonce('deal/fake'))

    def view(description, deliverable, content=None):
        d = {'id': 'vd_0123456789abcdef', 'status': 'delivered' if content else 'open',
             'current': {'version': 1, 'by': 'vp_a1a1a1a1a1a1', 'terms_hash': '00' * 32, 'terms': {
                 'network': TESTNET, 'payer': {'id': 'vp_a1a1a1a1a1a1', 'pubkey': PK['alice']},
                 'payee': {'id': 'vp_b0b0b0b0b0b0', 'pubkey': PK['bob']},
                 'service': {'title': 'Paper summary', 'description': description, 'deliverable': deliverable}}}}
        if content is not None:
            d['delivery'] = {'title': 'Summary', 'content': content}
        return d

    views = [
        ('private terms and delivery', view(desc, spec, work)),
        ('private description only', view(desc, 'One markdown file.')),
        ('nothing private', view('Plain text.', 'Plain.')),
        ('a delivery sent by the payer is refused', view(desc, spec, by_alice)),
        ('a description envelope where the spec should be', view(desc, desc)),
    ]
    out = []
    for name, d in views:
        results = {}
        for who in ('alice', 'bob', 'carol'):
            results[who] = pe.decrypt_deal_fields(d, KEYS[who]['secret'], PK[who], TESTNET)
        results['bob_on_mainnet'] = pe.decrypt_deal_fields(d, KEYS['bob']['secret'], PK['bob'], MAINNET)
        results['bob_without_key'] = pe.decrypt_deal_fields(d, None, PK['bob'], TESTNET)
        out.append({'name': name, 'deal': d, 'results': results,
                    'plaintext_view_for_bob': pe.plaintext_view(d, results['bob'])})
    return out


def build():
    enc = [encrypt_vector(c) for c in ENCRYPT]
    return {
        'protocol': pe.PROTOCOL,
        'about': ('valun-private/1 vectors (spec/PROTOCOL.md section 21), written by '
                  'spec/vectors/generate_private_envelope.py from python/src/valun/private_envelope.py. Public test keys: '
                  'never use them for anything else.'),
        'constants': {'prefix': pe.PREFIX, 'field_kinds': list(pe.FIELD_KINDS), 'nonce_bytes': pe.NONCE_BYTES,
                      'tag_bytes': pe.TAG_BYTES, 'max_plaintext_bytes': pe.MAX_PLAINTEXT_BYTES,
                      'max_envelope_chars': pe.MAX_ENVELOPE_CHARS, 'enc_info_hex': pe.ENC_INFO.hex(),
                      'mac_info_hex': pe.MAC_INFO.hex(), 'codes': list(pe.CODES)},
        'keys': {n: {'label': f'valun-open/spec/private-envelope/{n}', **k} for n, k in KEYS.items()},
        'encrypt': enc,
        'refuse': refusals(enc[0]['envelope']),
        'refuse_encrypt': encrypt_refusals(),
        'sizes': sizes(),
        'deal_fields': deal_fields(),
    }


def text(data):
    return json.dumps(data, ensure_ascii=False, indent=1) + '\n'


def main(argv):
    out = text(build())
    if '--check' in argv:
        with open(OUT, encoding='utf-8') as f:
            same = f.read() == out
        print('private-envelope.json is up to date' if same else 'private-envelope.json differs: run this script')
        return 0 if same else 1
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write(out)
    print('wrote', os.path.relpath(OUT))
    return 0


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
