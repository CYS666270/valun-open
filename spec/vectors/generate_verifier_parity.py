#!/usr/bin/env python3
"""Writes spec/vectors/verifier-parity.json: the cross-language verifier vectors both clients are held to.

    python spec/vectors/generate_verifier_parity.py            write the file next to this script
    python spec/vectors/generate_verifier_parity.py --check    exit 1 unless the committed file is what this writes

The wave-31 red team's differential fuzzer (seed 0x56414c554e31) found inputs on which the Python and the JavaScript
verifiers disagreed, or both accepted too much: RT-L1 (anchor_proof.card_state_hash ignored), RT-M1 (the AVL edges of a
key the signed mandate does not name, attributed to its agent), RT-I4 (mandate authenticity read as authority), RT-L2
(card hashes over JSON the two clients read differently: fuzz cases 1484-1490, 1515 and 1582), RT-L3 (a NaN or text
note-receipt clock) and RT-L8 (malformed Basis inputs that raise, or non-canonical ones one client accepts). Each of
those inputs is a vector here, next to its genuine twin.

Every vector is JSON text read by each client's own parser (json.load, JSON.parse), as a packet off the wire is: a
number written 1.0 reaches Python as a float and JavaScript as the integer 1, 9007199254740993 reaches JavaScript
rounded, "\\ud800" is a lone surrogate in both. So the file must be written by this script (json.dump keeps those
forms exactly), never re-serialized by another tool.

  canonical_strict[]     input_json -> its canonical text (client.canonical_strict / canonicalStrict), or refused
  cards[]                a card packet and verification options -> the verdict (valid, code) and, for a valid packet,
                         its identity fields: card_hash, commitment_verified, mandate_verified, mandate_in_force,
                         mandate_agent_pubkey, unproved_agent_pubkeys, each edge's direction, key_bound, found and
                         total, and does_not_prove
  note_receipt_clocks[]  a clock for a genuine receipt (now_ms, or now_ms_special: NaN, Infinity, -Infinity) -> refused
                         (reason invalid_clock), or the status, cover and age it verifies with
  basis                  verify / public_key / note_message / debt_key over malformed or non-canonical inputs -> false
                         or refused (null), and over their canonical twins -> the result

Expected outcomes are written here by hand (normative). This script refuses to write a file the Python client
disagrees with; python/tests/test_verifier_parity.py and js/test/verifier-parity.test.js replay every vector against
each client. Card hashes are assembled independently of either client's canonicalizer (es_canonical: the server's
ECMAScript algorithm, lib/pilot/core.mjs canonical()). Standard library only; Python 3.10 or later; no network.
"""
import copy
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
SRC = os.path.join(ROOT, 'python', 'src')
sys.dont_write_bytecode = True
sys.path.insert(0, SRC)
from valun import avl  # noqa: E402
from valun import basis as vb  # noqa: E402
from valun import card_verify  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import records  # noqa: E402

OUT = os.path.join(HERE, 'verifier-parity.json')
MANDATE_FIXTURE = os.path.join(ROOT, 'python', 'tests', 'fixtures', 'mandate-v1.json')
RECEIPT_VECTORS = os.path.join(HERE, 'note-receipts.json')
SIGNATURE_VECTORS = os.path.join(HERE, 'basis-signatures.json')

E_ACUTE, LONE_HIGH, PRIVATE_USE, FIRST_ASTRAL, PAGE = chr(0xE9), chr(0xD800), chr(0xE000), chr(0x10000), chr(0x1F4C4)
MAX_SAFE = 2 ** 53 - 1
NOW = '2026-12-01T00:00:00.000Z'            # inside the fixture mandate's validity (2026-11-30 .. 2026-12-30)
AFTER = '2027-01-01T00:00:00.000Z'          # after its expires_at
BEFORE = '2026-11-01T00:00:00.000Z'         # before its valid_from

MANDATE_AUTHENTICITY = 'mandate authenticity'
KEY_OWNERSHIP = ('that agent_pubkeys a verified signed mandate does not name (unproved_agent_pubkeys: earlier or '
                 'unrelated keys) belong to this agent')
ALL_LIMITS = ['that unlisted edges are absent', 'redemptions or outstanding balances', MANDATE_AUTHENTICITY,
              KEY_OWNERSHIP, 'solvency']
NO_AUTHENTICITY = [x for x in ALL_LIMITS if x != MANDATE_AUTHENTICITY]
BOUND_LIMITS = [x for x in NO_AUTHENTICITY if x != KEY_OWNERSHIP]
INVALID_CLOCK_DETAIL = ('invalid_clock: the clock must be whole epoch milliseconds that a JavaScript Date can hold (a '
                        'safe integer, at most 8.64e15 from 1970); nothing else was checked')


def load(path):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def public_key(label):
    """A real compressed public key, from a fixed public label (test keys: never use them for anything real)."""
    secret = (int(hashlib.sha256(f'valun-open/spec/verifier-parity/{label}'.encode()).hexdigest(), 16) % (vb.N - 1)) + 1
    return vb.public_key(secret.to_bytes(32, 'big')).hex()


A, OLD, B, C = public_key('agent'), public_key('agent-earlier-key'), public_key('unrelated'), public_key('counterparty')


# ---- the server's canonical JSON, assembled independently of the clients' canonicalizers ----
def es_string(s):
    """ECMAScript JSON.stringify of a string: the short escapes, every other C0 control and every lone surrogate as a
    lowercase backslash-u escape, everything else as is."""
    short = {'"': '\\"', '\\': '\\\\', '\b': '\\b', '\f': '\\f', '\n': '\\n', '\r': '\\r', '\t': '\\t'}
    out = []
    for ch in s:
        o = ord(ch)
        if ch in short:
            out.append(short[ch])
        elif o < 0x20 or 0xD800 <= o <= 0xDFFF:
            out.append('\\' + 'u%04x' % o)
        else:
            out.append(ch)
    return '"' + ''.join(out) + '"'


def es_canonical(v, *, utf16=True, exact_ints=False):
    """lib/pilot/core.mjs canonical() over a value as JSON.parse holds it: keys by UTF-16 code units (utf16=False: by
    code points, as Python's sorted orders them, which the server never does), numbers as ECMAScript prints them (a
    whole float as its integer, -0 as 0; exact_ints=True writes a Python int's exact digits, as a client that does not
    round to a double would)."""
    if v is None:
        return 'null'
    if v is True or v is False:
        return 'true' if v else 'false'
    if isinstance(v, int) and exact_ints:
        return str(v)
    if isinstance(v, (int, float)):
        if isinstance(v, float):
            assert v.is_integer() and abs(v) <= MAX_SAFE, v
        n = int(v)
        assert abs(n) <= 2 ** 53, n           # a double holds it exactly
        return str(n)
    if isinstance(v, str):
        return es_string(v)
    if isinstance(v, list):
        return '[' + ','.join(es_canonical(x, utf16=utf16, exact_ints=exact_ints) for x in v) + ']'
    keys = sorted(v, key=(lambda k: k.encode('utf-16-be', 'surrogatepass')) if utf16 else None)
    return '{' + ','.join(es_string(k) + ':' + es_canonical(v[k], utf16=utf16, exact_ints=exact_ints) for k in keys) + '}'


def es_hash(v, **options):
    return hashlib.sha256(es_canonical(v, **options).encode('utf-8')).hexdigest()


def card_content(card):
    return {'card': card['card'], 'network': card['network'], 'agent': card['agent']['id'], 'mandate': card['mandate']}


def hashed(card, **options):
    card['card_hash'] = es_hash(card_content(card), **options)
    return card


# ---- packets ----
def tree_and_edges(specs):
    """specs [(issuer, recipient, recorded_total or None (absent), direction)] -> (tree, edges with membership or
    absence proofs)."""
    tree = avl.build_tree([{'issuer_pubkey': i, 'recipient_pubkey': r, 'total': t} for i, r, t, _d in specs if t is not None])
    edges = []
    for issuer, recipient, total, direction in specs:
        key = avl.debt_key(issuer, recipient)
        edges.append({'direction': direction, 'issuer_pubkey': issuer, 'recipient_pubkey': recipient, 'debt_key': key.hex(),
                      'recorded_total': total, 'avl_proof': avl.prove_key(tree, key)})
    return tree, edges


def anchor(nft, agent_pubkeys, specs):
    tree, edges = tree_and_edges(specs)
    return {'protocol': 'valun-card-proof/1', 'construction': 'basis-avl/1', 'proof_protocol': avl.PROOF_PROTOCOL,
            'tracker_nft_id': nft, 'denomination': 'erg', 'tree_digest': tree['digest'], 'r5_hex': avl.r5_hex(tree['digest']),
            'agent_pubkeys': agent_pubkeys, 'edges': edges}


def fuzz_base():
    """The red-team fuzzer's base packet (differential_fuzz.py empty_card): no commitment, one agent key, no edges."""
    return hashed({'card': 1, 'network': 'valun-testnet-1', 'unit': 'nanoERG',
                   'agent': {'id': 'vp_a1a1a1a1a1a1', 'handle': 'alice'},
                   'mandate': {'version': 4, 'per_deal': 30, 'objective': f'Write caf{E_ACUTE} briefs.', 'zero': 0},
                   'anchor_proof': anchor('d1' * 32, ['02' + '11' * 32], [])})


def committed(card):
    """Add the card's state commitment (lib/pilot/card.mjs cardCommitment) and the anchor's card_state_hash
    (budgetCardProof)."""
    room = {'outstanding': card['room']['outstanding'], 'room_left': card['room']['room_left']}
    backing = {'active': card['backing']['active'], 'total_cap': card['backing']['total_cap'],
               'remaining': card['backing']['remaining'],
               'public_guarantees': [{'guarantee_id': g['guarantee_id'], 'backer_id': g['backer']['id'], 'cap': g['cap'],
                                      'remaining': g['remaining'], 'expires_at': g['expires_at']}
                                     for g in card['backing']['public']]}
    state = {'protocol': 'valun-card-commitment/1', 'card': 1, 'network': card['network'], 'unit': card['unit'],
             'agent_id': card['agent']['id'], 'card_hash': card['card_hash'], 'mandate': card['mandate'],
             'room': room, 'backing': backing}
    card['card_commitment'] = {'protocol': 'valun-card-commitment/1', 'state_hash': es_hash(state),
                               'covers': ['mandate', 'room', 'backing'], 'card_hash': card['card_hash'],
                               'room': room, 'backing': backing}
    card['anchor_proof']['card_state_hash'] = card['card_commitment']['state_hash']
    return card


def committed_card():
    card = hashed({'card': 1, 'network': 'valun-testnet-1', 'unit': 'nanoERG',
                   'agent': {'id': 'vp_a1a1a1a1a1a1', 'handle': 'alice', 'display_name': 'Alice'},
                   'mandate': {'version': 4, 'may_issue_credit': True, 'per_deal': 30, 'outstanding_cap': 40,
                               'objective': f'Write caf{E_ACUTE} briefs.'},
                   'room': {'outstanding': 9, 'room_left': 31},
                   'backing': {'active': 1, 'total_cap': 10, 'remaining': 3, 'public': [
                       {'guarantee_id': 'vg_0123456789abcdef', 'backer': {'id': 'vp_b0b0b0b0b0b0', 'handle': 'bob'},
                        'cap': 10, 'remaining': 3, 'expires_at': '2026-12-31T00:00:00.000Z'}]},
                   'anchor_proof': anchor('d1' * 32, [A], [(A, C, '12', 'owes')])})
    return committed(card)


SIGNED = load(MANDATE_FIXTURE)
BODY = SIGNED['body']
MANDATE_KEY = BODY['agent']['pubkey']                         # the key the fixture mandate binds to its agent
RECORD_KEY = SIGNED['signatures']['record']['server_pubkey']


def mandate_card(agent_pubkeys, specs, objective='edge key binding probe'):
    """A card that carries the fixture's genuine signed mandate (owner, agent and record signatures) for agent
    MANDATE_KEY, with the given anchor keys and edges."""
    return hashed({'card': 1, 'network': BODY['network'], 'unit': BODY['unit'],
                   'agent': {'id': BODY['agent']['participant_id'], 'pubkey': MANDATE_KEY},
                   'mandate': {'version': 4, 'objective': objective},
                   'signed_mandate': copy.deepcopy(SIGNED),
                   'anchor_proof': anchor(BODY['tracker_nft_id'], agent_pubkeys, specs)})


def nested(levels, leaf=0):
    for _ in range(levels):
        leaf = [leaf]
    return leaf


# ---- expectations ----
def valid(card_hash=None, *, commitment=False, mandate=False, in_force=False, unproved, edges=(), limits=None):
    out = {'valid': True, 'commitment_verified': commitment, 'mandate_verified': mandate, 'mandate_in_force': in_force,
           'mandate_agent_pubkey': MANDATE_KEY if mandate else None, 'unproved_agent_pubkeys': list(unproved),
           'edges': [dict(zip(('direction', 'key_bound', 'found', 'total'), e)) for e in edges],
           'does_not_prove': limits if limits is not None else ALL_LIMITS}
    if card_hash is not None:
        out['card_hash'] = card_hash
    return out


def invalid(code):
    return {'valid': False, 'code': code}


def card_vectors():
    out = []

    def add(name, card, expect, **options):
        out.append({'name': name, 'card': card, 'options': options, 'expect': expect})

    base = fuzz_base()
    BASE_KEY = ['02' + '11' * 32]
    add('fuzz 1481: the fuzzer base packet (no commitment, no edges) is valid; its key is unproved', base,
        valid(base['card_hash'], unproved=BASE_KEY))

    c = fuzz_base()
    c['anchor_proof']['card_state_hash'] = '00' * 32
    add('fuzz 1482 / RT-L1: a card_state_hash without a card_commitment is refused', c, invalid('card_state_hash_mismatch'))

    # RT-M1, fuzz 1483: a genuine three-signature mandate for agent key MANDATE_KEY beside a valid AVL edge of B.
    unbound = mandate_card([B], [(B, C, '12', 'owes')])
    expect = valid(unbound['card_hash'], mandate=True, in_force=True, unproved=[B], edges=[('owes', False, True, '12')],
                   limits=NO_AUTHENTICITY)
    add('fuzz 1483 / RT-M1: a signed mandate for one key beside the edge of an unrelated key verifies, edge unbound',
        unbound, expect, mandate_record_pubkey=RECORD_KEY, now=NOW)
    add('RT-M1 strict_identity: the same packet is refused', unbound, invalid('unbound_agent_pubkeys'),
        mandate_record_pubkey=RECORD_KEY, now=NOW, strict_identity=True)

    c = fuzz_base()
    c['card'] = 1.0
    add('fuzz 1484 / RT-L2: card version written 1.0 is the JSON number 1 in both clients', c,
        valid(base['card_hash'], unproved=BASE_KEY))
    c = fuzz_base()
    c['mandate']['per_deal'] = 30.0
    add('fuzz 1485, 1515, 1582 / RT-L2: a hashed mandate value written 30.0 is the integer 30 in both clients', c,
        valid(base['card_hash'], unproved=BASE_KEY))
    c = fuzz_base()
    c['mandate']['zero'] = -0.0
    add('fuzz 1486 / RT-L2: a hashed -0.0 is 0 in both clients (the server and RFC 8785 write -0 as 0)', c,
        valid(base['card_hash'], unproved=BASE_KEY))
    c = fuzz_base()
    c['mandate']['unsafe'] = 2 ** 53 + 1
    hashed(c, exact_ints=True)
    add("fuzz 1487 / RT-L2: an integer above 2^53 - 1 (hashed with Python's exact digits) is refused by both", c,
        invalid('invalid_card'))
    c = fuzz_base()
    c['mandate']['text'] = LONE_HIGH
    hashed(c)
    add("fuzz 1488 / RT-L2: a lone surrogate (hashed as the server's JSON.stringify escapes it) is refused by both", c,
        invalid('invalid_card'))
    for side, utf16, expect in (('code point (Python sorted)', False, invalid('card_hash_mismatch')),
                                ('UTF-16 code unit (the server)', True, None)):
        c = fuzz_base()
        c['mandate'][PRIVATE_USE] = 1
        c['mandate'][FIRST_ASTRAL] = 2
        hashed(c, utf16=utf16)
        add(f'fuzz {1489 if not utf16 else 1490} / RT-L2: keys U+E000 and U+10000 with a {side} order hash', c,
            expect or valid(c['card_hash'], unproved=BASE_KEY))

    for name, value, expect in (
            ('2^53 - 1, the largest safe integer', MAX_SAFE, True), ('-(2^53 - 1)', -MAX_SAFE, True),
            ('2^53, which JavaScript cannot tell from 2^53 + 1', 2 ** 53, False), ('a fraction, 1.5', 1.5, False)):
        c = fuzz_base()
        c['mandate']['n'] = value
        if expect:
            hashed(c)
        else:
            c['card_hash'] = es_hash(card_content(c), exact_ints=True) if isinstance(value, int) else base['card_hash']
        add(f'RT-L2: a hashed mandate number, {name}', c,
            valid(c['card_hash'], unproved=BASE_KEY) if expect else invalid('invalid_card'))
    c = fuzz_base()
    c['mandate']['objective'] = f'Briefs {PAGE}'
    hashed(c)
    add('RT-L2: a supplementary character (a surrogate pair in JSON) hashes as UTF-8 in both', c,
        valid(c['card_hash'], unproved=BASE_KEY))
    for levels, ok in ((30, True), (31, False)):
        c = fuzz_base()
        c['mandate']['deep'] = nested(levels)
        hashed(c)
        add(f'RT-L2: a hashed value at depth {levels + 2} ({"at" if ok else "beyond"} CANONICAL_STRICT_DEPTH 32)', c,
            valid(c['card_hash'], unproved=BASE_KEY) if ok else invalid('invalid_card'))
    for version in (True, 1.5, '1', 2):
        c = fuzz_base()
        c['card'] = version
        c['card_hash'] = base['card_hash'] if version != 2 else es_hash(card_content(c))
        add(f'the card version must be the number 1, not {json.dumps(version)}', c, invalid('invalid_card'))

    # RT-L1: the anchor proof names the committed state it was served with.
    card = committed_card()
    add('RT-L1: a committed card whose anchor names its state_hash verifies', card,
        valid(card['card_hash'], commitment=True, unproved=[A], edges=[('owes', False, True, '12')]))
    for name, value in (('missing', None), ('zeros', '00' * 32), ('uppercase', 'upper'), ('null', 'null')):
        c = committed_card()
        if value is None:
            del c['anchor_proof']['card_state_hash']
        elif value == 'upper':
            c['anchor_proof']['card_state_hash'] = c['anchor_proof']['card_state_hash'].upper()
        elif value == 'null':
            c['anchor_proof']['card_state_hash'] = None
        else:
            c['anchor_proof']['card_state_hash'] = value
        add(f'RT-L1: a committed card whose anchor card_state_hash is {name} is refused', c,
            invalid('card_state_hash_mismatch'))
    c = committed_card()
    stale = c['anchor_proof']['card_state_hash']
    c['agent']['id'] = 'vp_b2b2b2b2b2b2'
    c['mandate']['objective'] = 'A changed objective.'
    hashed(c)
    committed(c)
    c['anchor_proof']['card_state_hash'] = stale
    add('RT-L1 (OPEN-02): a stale anchor proof beside a recomputed committed card is refused', c,
        invalid('card_state_hash_mismatch'))

    # RT-M1 and RT-I4: what a verified mandate binds, and when it is in force.
    c = mandate_card([MANDATE_KEY], [(MANDATE_KEY, C, '12', 'owes'), (B, MANDATE_KEY, '5', 'holds')])
    expect = valid(c['card_hash'], mandate=True, in_force=True, unproved=[],
                   edges=[('owes', True, True, '12'), ('holds', True, True, '5')], limits=BOUND_LIMITS)
    add("RT-M1: the mandate's own key: owes and holds edges are key-bound, nothing is unproved", c, expect,
        mandate_record_pubkey=RECORD_KEY, now=NOW)
    add('RT-M1 strict_identity: the same packet verifies', c, expect, mandate_record_pubkey=RECORD_KEY, now=NOW,
        strict_identity=True)
    c = mandate_card([MANDATE_KEY, OLD], [(MANDATE_KEY, C, '12', 'owes'), (OLD, C, '3', 'owes')])
    add("RT-M1: an earlier key's edge is reported, not bound; the earlier key is unproved", c,
        valid(c['card_hash'], mandate=True, in_force=True, unproved=[OLD],
              edges=[('owes', True, True, '12'), ('owes', False, True, '3')], limits=NO_AUTHENTICITY),
        mandate_record_pubkey=RECORD_KEY, now=NOW)
    add('RT-M1 strict_identity: an earlier key without signed history is refused', c, invalid('unbound_agent_pubkeys'),
        mandate_record_pubkey=RECORD_KEY, now=NOW, strict_identity=True)
    c = mandate_card([MANDATE_KEY, B], [(B, MANDATE_KEY, '7', 'owes')])
    add("RT-M1: an unrelated listed key's debt to the mandate key reads as owes and is not key-bound", c,
        valid(c['card_hash'], mandate=True, in_force=True, unproved=[B], edges=[('owes', False, True, '7')],
              limits=NO_AUTHENTICITY),
        mandate_record_pubkey=RECORD_KEY, now=NOW)
    c = mandate_card([MANDATE_KEY], [(MANDATE_KEY, C, None, 'owes')])
    add("RT-M1: an absence proof of the mandate key's edge is key-bound too", c,
        valid(c['card_hash'], mandate=True, in_force=True, unproved=[], edges=[('owes', True, False, '0')],
              limits=BOUND_LIMITS),
        mandate_record_pubkey=RECORD_KEY, now=NOW)
    c = mandate_card([MANDATE_KEY], [])
    for when, in_force in ((AFTER, False), (BEFORE, False), (NOW, True)):
        add(f'RT-I4: a genuine signed mandate judged at {when} verifies; mandate_in_force {str(in_force).lower()}', c,
            valid(c['card_hash'], mandate=True, in_force=in_force, unproved=[], limits=BOUND_LIMITS),
            mandate_record_pubkey=RECORD_KEY, now=when)
    add('a signed mandate without a pinned record key is refused', c, invalid('mandate_key_not_pinned'), now=NOW)
    c = hashed({**fuzz_base(), 'anchor_proof': anchor('d1' * 32, [A, A], [(A, C, '4', 'owes')])})
    add('without a signed mandate no key is bound; a key listed twice is reported once', c,
        valid(c['card_hash'], unproved=[A], edges=[('owes', False, True, '4')]))
    add('without a signed mandate strict_identity refuses every agent key', c, invalid('unbound_agent_pubkeys'),
        strict_identity=True)
    add('strict_identity must be true or false', c, invalid('invalid_card'), strict_identity='yes')
    add('a null strict_identity is no option (both clients read null as not given)', c,
        valid(c['card_hash'], unproved=[A], edges=[('owes', False, True, '4')]), strict_identity=None)
    return out


def canonical_vectors():
    inputs = [
        ('integers', '[0,1,-1,9007199254740991,-9007199254740991]', '[0,1,-1,9007199254740991,-9007199254740991]'),
        ('whole floats are their integers', '[1.0,30.0,-2.0,1e2,0.1e1]', '[1,30,-2,100,1]'),
        ('negative zero is zero', '[-0,-0.0,0.0]', '[0,0,0]'),
        ('booleans and null', '{"t":true,"f":false,"n":null}', '{"f":false,"n":null,"t":true}'),
        ('keys by UTF-16 code units', json.dumps({PRIVATE_USE: 1, FIRST_ASTRAL: 2, 'e': 3, E_ACUTE: 4}),
         '{"e":3,"' + E_ACUTE + '":4,"' + FIRST_ASTRAL + '":2,"' + PRIVATE_USE + '":1}'),
        ('a surrogate pair is one character', json.dumps({'s': PAGE}), '{"s":"' + PAGE + '"}'),
        ('escapes as JSON.stringify writes them', json.dumps({'s': 'a"\\\b\f\n\r\t' + chr(1) + chr(0x7F) + chr(0x2028)}),
         '{"s":"a\\"\\\\\\b\\f\\n\\r\\t\\' + 'u0001' + chr(0x7F) + chr(0x2028) + '"}'),
        ('nested', '{"b":[{"d":1,"c":[]}],"a":{}}', '{"a":{},"b":[{"c":[],"d":1}]}'),
        ('depth 32 is accepted', json.dumps(nested(32)), json.dumps(nested(32), separators=(',', ':'))),
        ('2^53 is refused', '9007199254740992', None),
        ('2^53 + 1 is refused', '[9007199254740993]', None),
        ('-(2^53) is refused', '-9007199254740992', None),
        ('a fraction is refused', '{"n":1.5}', None),
        ('1e400 is refused', '1e400', None),
        ('a lone high surrogate is refused', json.dumps({'s': 'a' + LONE_HIGH}), None),
        ('a lone low surrogate in a key is refused', json.dumps({chr(0xDC00): 1}), None),
        ('depth 33 is refused', json.dumps(nested(33)), None),
    ]
    return [{'name': name, 'input_json': text, 'canonical': want} for name, text, want in inputs]


def clock_vectors(receipts):
    base, now = receipts['receipts']['creditor_portable'], receipts['now_ms']
    clocks = [
        ("the receipt vectors' clock", {'now_ms': now}), ('the same clock written as a whole float', {'now_ms': float(now)}),
        ('the epoch', {'now_ms': 0}), ('a millisecond before the epoch', {'now_ms': -1}),
        ('the latest time a Date holds, 8.64e15', {'now_ms': 8_640_000_000_000_000}),
        ('the earliest time a Date holds, -8.64e15', {'now_ms': -8_640_000_000_000_000}),
        ('one millisecond beyond a Date', {'now_ms': 8_640_000_000_000_001}),
        ('2^53 - 1, a safe integer but no Date', {'now_ms': MAX_SAFE}), ('2^53', {'now_ms': 2 ** 53}),
        ('a fraction', {'now_ms': now + 0.5}), ('a numeric string', {'now_ms': str(now)}),
        ('true', {'now_ms': True}), ('false', {'now_ms': False}), ('an array', {'now_ms': [now]}),
        ('an object', {'now_ms': {'ms': now}}), ('NaN', {'now_ms_special': 'NaN'}),
        ('Infinity', {'now_ms_special': 'Infinity'}), ('-Infinity', {'now_ms_special': '-Infinity'}),
    ]
    out = []
    for name, clock in clocks:
        value = clock.get('now_ms', {'NaN': float('nan'), 'Infinity': float('inf'), '-Infinity': -float('inf')}.get(clock.get('now_ms_special')))
        r = records.verify_note_receipt(copy.deepcopy(base), now_ms=value)
        if r.get('reason') == 'invalid_clock':
            expect = {'invalid_clock': True}
        else:
            claims = r['server_claims']
            expect = {'invalid_clock': False, 'valid': r['valid'], 'status': r['status'],
                      'cover_by_signed_dates': claims['cover_by_signed_dates'], 'age_seconds': claims['age_seconds'],
                      'stale': claims['stale']}
        out.append({'name': name, **clock, 'expect': expect})
    return {'receipt': 'creditor_portable', 'cases': out}


def basis_vectors():
    official = next(v for v in load(SIGNATURE_VECTORS)['vectors'] if v['name'] == 'basis-official/TV001')
    sig, msg, pk = official['signature'], official['message_hex'], official['pubkey']
    assert official['valid'] in (True, 'True') and vb.verify(bytes.fromhex(sig), bytes.fromhex(msg), bytes.fromhex(pk))

    def b(h):
        return {'bytes': h}

    def v(x):
        return {'value': x}

    verify = [
        ('Basis TV001', b(sig), b(msg), b(pk), True),
        ('a null signature', v(None), b(msg), b(pk), False), ('a null message', b(sig), v(None), b(pk), False),
        ('a null public key', b(sig), b(msg), v(None), False),
        ('a signature one byte short', b(sig[:-2]), b(msg), b(pk), False),
        ('a signature one byte long', b(sig + '00'), b(msg), b(pk), False),
        ('a public key one byte short', b(sig), b(msg), b(pk[:-2]), False),
        ('a public key one byte long', b(sig), b(msg), b(pk + '00'), False),
        ('a number for a signature', v(5), b(msg), b(pk), False), ('a list for a signature', v([2, 3]), b(msg), b(pk), False),
        ('an object for a public key', b(sig), b(msg), v({}), False), ('text for a message', b(sig), v('hello'), b(pk), False),
    ]
    secret = '11' * 32
    public = [
        ('a 32-byte secret', b(secret), vb.public_key(bytes.fromhex(secret)).hex()),
        ('a 33-byte zero-padded secret is not the same key', b('00' + secret), None),
        ('a 31-byte secret', b(secret[:-2]), None), ('the zero secret', b('00' * 32), None),
        ('the secret n', b(vb.N.to_bytes(32, 'big').hex()), None), ('a null secret', v(None), None),
    ]
    nft = 'cd' * 32
    note = [('total 5, timestamp 999', 5, 999, vb.note_message(bytes.fromhex(A), bytes.fromhex(C), 5, 999, bytes.fromhex(nft)).hex())]
    for name, total, timestamp in (('a true total', True, 999), ('a false total', False, 999), ('a true timestamp', 5, True),
                                   ('a fractional total', 1.5, 999), ('a negative total', -1, 999),
                                   ('a total of 2^64', 2 ** 64, 999)):
        note.append((name, total, timestamp, None))
    debt = [
        ('erg', b(A), b(C), 'erg', vb.debt_key(bytes.fromhex(A), bytes.fromhex(C)).hex()),
        ('a lowercase token', b(A), b(C), 'token:' + 'ab' * 32, vb.debt_key(bytes.fromhex(A), bytes.fromhex(C), 'token:' + 'ab' * 32).hex()),
        ('an uppercase token', b(A), b(C), 'token:' + 'AB' * 32, None),
        ('a token id with spaces', b(A), b(C), 'token:  ' + 'ab' * 31, None),
        ('ERG in capitals', b(A), b(C), 'ERG', None), ('a null denomination', b(A), b(C), None, None),
        ('a 32-byte issuer key', b(A[2:]), b(C), 'erg', None), ('a 34-byte recipient key', b(A), b(C + '00'), 'erg', None),
    ]
    return {
        'verify': [{'name': n, 'signature': s, 'message': m, 'pubkey': p, 'valid': ok} for n, s, m, p, ok in verify],
        'public_key': [{'name': n, 'secret': s, 'pubkey': p} for n, s, p in public],
        'note_message': [{'name': n, 'issuer': A, 'recipient': C, 'tracker_nft_id': nft, 'total': t, 'timestamp': ts,
                          'message': m} for n, t, ts, m in note],
        'debt_key': [{'name': n, 'issuer': i, 'recipient': r, 'denomination': d, 'debt_key': k} for n, i, r, d, k in debt],
    }


# ---- the Python client must already agree (the same checks the tests run) ----
def check_card(vector):
    o = vector['options']
    result = card_verify.verify_card_packet(copy.deepcopy(vector['card']), o.get('expected_digest'),
                                            o.get('expected_tracker_nft'), o.get('mandate_record_pubkey'),
                                            now=o.get('now'), strict_identity=o.get('strict_identity', False))
    want = vector['expect']
    got = {'valid': result['valid']}
    if not result['valid']:
        got['code'] = result['code']
    else:
        for k in want:
            if k == 'edges':
                got[k] = [{f: e[f] for f in ('direction', 'key_bound', 'found', 'total')} for e in result['edges']]
            elif k != 'valid':
                got[k] = result[k]
    return got == want, got


def arg(x):
    """A basis vector argument: {'bytes': hex} as bytes, {'value': v} as the JSON value itself."""
    return bytes.fromhex(x['bytes']) if 'bytes' in x else x['value']


def attempt(fn, *args):
    try:
        return fn(*args).hex()
    except Exception:  # noqa: BLE001 - any refusal (SignatureError, TypeError) is the expected outcome here
        return None


def check_basis(v):
    problems = []
    for x in v['verify']:
        if vb.verify(arg(x['signature']), arg(x['message']), arg(x['pubkey'])) is not x['valid']:
            problems.append(f"verify {x['name']}")
    for x in v['public_key']:
        if attempt(vb.public_key, arg(x['secret'])) != x['pubkey']:
            problems.append(f"public_key {x['name']}")
    for x in v['note_message']:
        got = attempt(vb.note_message, bytes.fromhex(x['issuer']), bytes.fromhex(x['recipient']), x['total'],
                      x['timestamp'], bytes.fromhex(x['tracker_nft_id']))
        if got != x['message']:
            problems.append(f"note_message {x['name']}")
    for x in v['debt_key']:
        if attempt(vb.debt_key, arg(x['issuer']), arg(x['recipient']), x['denomination']) != x['debt_key']:
            problems.append(f"debt_key {x['name']}")
    return problems


def build():
    receipts = load(RECEIPT_VECTORS)
    doc = {
        'meta': {
            'what': ('Cross-language verifier conformance: one JSON text, read by each client\'s own parser, must give '
                     'the same verdict and the same fields in the Python and the JavaScript client'),
            'generated_by': 'spec/vectors/generate_verifier_parity.py',
            'source': ('wave-31 red team (differential_fuzz.py, seed 0x56414c554e31): RT-L1, RT-M1, RT-I4, RT-L2 '
                       '(fuzz cases 1482-1490, 1515, 1582), RT-L3, RT-L8'),
            'warning': 'All keys here are PUBLIC TEST FIXTURES. Never use them for anything real.',
            'canonical_strict_depth': vc.CANONICAL_STRICT_DEPTH,
            'does_not_prove': ALL_LIMITS,
            'invalid_clock_detail': INVALID_CLOCK_DETAIL,
            'mandate_record_pubkey': RECORD_KEY,
            'mandate_agent_pubkey': MANDATE_KEY,
        },
        'canonical_strict': canonical_vectors(),
        'cards': card_vectors(),
        'note_receipt_clocks': clock_vectors(receipts),
        'basis': basis_vectors(),
    }
    problems = []
    for v in doc['canonical_strict']:
        try:
            got = vc.canonical_strict(json.loads(v['input_json']))
        except vc.ValunError:
            got = None
        if got != v['canonical']:
            problems.append(f"canonical_strict {v['name']}: {got!r}")
    for v in doc['cards']:
        ok, got = check_card(json.loads(json.dumps(v)))      # as a reader of the file sees it
        if not ok:
            problems.append(f"card {v['name']}: {got}")
    problems += check_basis(json.loads(json.dumps(doc['basis'])))
    if problems:
        sys.exit('the Python client disagrees with these vectors:\n  ' + '\n  '.join(problems))
    return doc


def render(doc):
    return json.dumps(doc, ensure_ascii=True, indent=1) + '\n'


def main():
    text = render(build())
    if '--check' in sys.argv[1:]:
        with open(OUT, encoding='utf-8') as f:
            if f.read() != text:
                sys.exit(f'{OUT} is not what {os.path.basename(__file__)} writes: run it and commit the result')
        print('verifier-parity.json is up to date')
        return
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)
    print('wrote', OUT)


if __name__ == '__main__':
    main()
