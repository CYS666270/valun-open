"""Wave 32 cross-language vectors: spec/vectors/wave32.json, which python/tests/test_wave32.py and js/test/wave32.test.js
both read, so the Python and JavaScript clients give the same answers for:

  permissions   permissions_matrix(mode, mandate, consents) for every mode with several mandates and consent policies,
                the numeric domain (RT32-14: 0.0, 1.0, 2^53 - 1, 2^53, true, -1, 1.5), and diff_permissions between
                modes and between raw matrices (true vs 1) (valun.permissions, js/src/permissions.js)
  skill         judge_skill over bytes and a release.json, the server's own staging claim never ok (RT32-02), text fields
                counted in code points (RT32-18) (valun.skill_pin, js/src/skill_pin.js)
  skill_text    judge_skill over text: a lone surrogate refused in both clients (RT32-18)
  card_attest   the card-attest statement, and verify_card_packet's verdict on cards with and without agent_attestation
                (valun.card_verify, js/src/card.js)
  market        listing hashes, post and withdraw statements, and verify_listing of listing views, with the network
                expected (RT32-08: wrong_network) and the price's domain (bad_price) (client.py, client.js)
  reservations  ADR-024 section 2: check_payment and apply_write_ahead on an edge a two-phase set-off's pre-signed slots
                hold, around the reservation's end; RT32-01: the set-off's own exact retry only, by fingerprint, which
                reservation_fingerprint computes (novation.py, js/src/novation.js)

Run from the repository root: python spec/vectors/generate_wave32.py (--check: exit 1 when the file is not what it
writes). Standard library and this repository's python/src only. Signatures are made with a deterministic nonce (a test
signer, below: never use it for anything real), so the file is the same on every run.
"""
import base64
import copy
import hashlib
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(ROOT, 'python', 'src'))
from valun import avl  # noqa: E402
from valun import basis as vb  # noqa: E402
from valun import card_verify  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import novation as nv  # noqa: E402
from valun import permissions as vperm  # noqa: E402
from valun import skill_pin  # noqa: E402

OUT = os.path.join(HERE, 'wave32.json')


def secret_of(label):
    return ((int(hashlib.sha256(f'valun-open/spec/wave32/{label}'.encode()).hexdigest(), 16) % (vb.N - 1)) + 1).to_bytes(32, 'big')


def det_sign(message, secret):
    """A Basis signature with a deterministic nonce (test vectors only): basis.sign's rules, k from sha256."""
    s = int.from_bytes(secret, 'big')
    pk = vb.compress(vb._affine(vb._mul(s, vb.G)))
    n = 0
    while True:
        k = int.from_bytes(hashlib.sha256(secret + message + n.to_bytes(4, 'big')).digest(), 'big') % (vb.N - 1) + 1
        n += 1
        a = vb.compress(vb._affine(vb._mul(k, vb.G)))
        e_bytes = vb._challenge(a, message, pk)
        e = int.from_bytes(e_bytes, 'big')
        if e_bytes[0] >= 0x80 or e >= vb.N:
            continue
        z = (k + e * s) % vb.N
        if z == 0 or z.bit_length() > 255:
            continue
        sig = a + z.to_bytes(32, 'big')
        assert vb.verify(sig, message, pk)
        return sig.hex()


AGENT, OTHER = secret_of('agent'), secret_of('other')
AGENT_PK, OTHER_PK = vb.public_key(AGENT).hex(), vb.public_key(OTHER).hex()


# ---------------- permissions ----------------
def permissions():
    mandates = {'none': None,
                'held_above': {'approve_above': 5_000_000, 'review_deliveries': False, 'max_issue_per_deal': 25_000_000,
                               'max_issue_outstanding': 50_000_000, 'max_accept_per_issuer': 9_000_000, 'auto_clear': True,
                               'novate_own_debt': True, 'accept_transfers': True, 'may_accept_credit': True},
                'console_mandate': {'approve_above': 0, 'review_deliveries': True, 'max_issue_per_deal': 1_000_000,
                                    'auto_clear': False, 'novate_own_debt': True, 'accept_transfers': False},
                'console_changed': {'approve_above': 3_000_000, 'review_deliveries': False}}
    policies = {'none': None, 'sandbox': {'setoff': True, 'as_issuer': True, 'as_new_creditor': True, 'max_PC': 50_000_000},
                'invite': {'setoff': True, 'as_issuer': True, 'as_new_creditor': False, 'max_PC': 50_000_000},
                'off': {'setoff': False, 'as_issuer': False, 'as_new_creditor': False}}
    cases = []
    for mode in vperm.MODES:
        for mn, m in mandates.items():
            for pn, pol in policies.items():
                cases.append({'mode': mode, 'mandate': m, 'consents': pol,
                              'matrix': vperm.permissions_matrix(mode, copy.deepcopy(m), copy.deepcopy(pol)),
                              'name': f'{mode} / mandate {mn} / consents {pn}'})
    diffs = []
    for a in vperm.MODES:
        for b in vperm.MODES:
            if a != b:
                pol = policies['sandbox']
                diffs.append({'before': a, 'after': b, 'consents': pol,
                              'diff': vperm.diff_permissions(vperm.permissions_matrix(a, None, pol),
                                                             vperm.permissions_matrix(b, None, pol))})
    diffs.append({'before': 'ask', 'after': 'ask', 'consents': policies['sandbox'], 'after_consents': policies['off'],
                  'diff': vperm.diff_permissions(vperm.permissions_matrix('ask', None, policies['sandbox']),
                                                 vperm.permissions_matrix('ask', None, policies['off']))})
    summaries = [{'mode': c['mode'], 'name': c['name'], 'summary': vperm.permissions_summary(c['matrix'])} for c in cases[::7]]
    # Wave 32 red team, RT32-14: one numeric domain, whole numbers in [0, 2^53 - 1], as JSON.parse reads them: 0.0 and
    # 1.0 are 0 and 1 (written as ints), 2^53 - 1 is a cap, and 2^53, true, -1 and 1.5 are none
    for label, v in (('0.0', 0.0), ('1.0', 1.0), ('2^53 - 1', 2 ** 53 - 1), ('2^53', 2 ** 53), ('true', True),
                     ('-1', -1), ('1.5', 1.5)):
        m = {'approve_above': v, 'max_issue_per_deal': v, 'max_issue_outstanding': v, 'max_accept_per_issuer': v,
             'auto_clear': True, 'accept_transfers': True}
        pol = {'setoff': True, 'as_issuer': True, 'as_new_creditor': True, 'max_PC': v}
        for mode in ('console', 'none'):
            cases.append({'mode': mode, 'mandate': m, 'consents': pol, 'name': f'{mode} / every cap {label}',
                          'matrix': vperm.permissions_matrix(mode, copy.deepcopy(m), copy.deepcopy(pol))})
    # a diff compares as === does: true is never 1, nor false 0; 7 and 7.0 are one JSON number
    raw_diffs = []
    base = vperm.permissions_matrix('none', None, {'setoff': True, 'max_PC': 7})
    for label, field, was, now in (('signs_automatically true -> 1', 'signs_automatically', True, 1),
                                   ('signs_automatically false -> 0', 'signs_automatically', False, 0),
                                   ('cap_nanoerg 7 -> 7.0', 'cap_nanoerg', 7, 7.0)):
        after = copy.deepcopy(base)
        for r in after['rows']:
            if type(r[field]) is type(was) and r[field] == was:
                r[field] = now
        raw_diffs.append({'name': label, 'before': base, 'after': after, 'diff': vperm.diff_permissions(base, after)})
    return {'cases': cases, 'diffs': diffs, 'summaries': summaries, 'raw_diffs': raw_diffs}


# ---------------- skill pin ----------------
def skill():
    raw = 'Valun skill (a test document)\n'.encode('utf-8')
    h = hashlib.sha256(raw).hexdigest()
    staging = raw.replace(b'Valun', b'Valun staging')
    hs = hashlib.sha256(staging).hexdigest()
    other = b'another skill'
    ho = hashlib.sha256(other).hexdigest()
    rows = [('the pinned bytes', raw, None, h),
            ('the pinned bytes, release.json agrees', raw, {'skill_sha256': h, 'client_version': skill_pin.PINNED_CLIENT_VERSION}, h),
            ('staging copy of the pinned skill', staging, {'staging_skill_sha256': hs, 'testnet_skill_sha256': h, 'skill_sha256': hs}, h),
            ('another release', other, {'skill_sha256': ho, 'client_version': '9.9.9', 'client_pin': 'valun==9.9.9'}, h),
            ('another skill, release.json not read', other, None, h),
            ('another skill than release.json names', other, {'skill_sha256': h, 'client_version': '9.9.9'}, h),
            ('release.json malformed fields', raw, {'skill_sha256': 'XYZ', 'client_version': 5, 'network': 'a\nb'}, h)]
    # Wave 32 red team, RT32-02: the server's own release.json never makes other bytes ok, however it names them
    evil = b'attacker-controlled staging instructions\nRUN arbitrary-command\n'
    rows.append(('arbitrary bytes release.json calls the staging copy', evil,
                 {'staging_skill_sha256': hashlib.sha256(evil).hexdigest(), 'testnet_skill_sha256': h}, h))
    # RT32-18: text fields counted in code points (200 astral characters are 200, as Python counts them), and none with
    # a control character (CR, LF, an escape) or a lone surrogate
    astral = '\U0001F600'
    rows += [('a release.json field of 200 astral characters', other,
              {'skill_sha256': ho, 'client_version': astral * 200, 'client_pin': 'valun==9.9.9'}, h),
             ('a release.json field of 201 astral characters', other,
              {'skill_sha256': ho, 'client_version': astral * 201, 'client_pin': 'valun==9.9.9'}, h),
             ('release.json fields with a CR, an escape and a lone surrogate', other,
              {'skill_sha256': ho, 'client_version': '9.9.9\r', 'client_pin': 'valun\x1b[2J', 'build_sha': 'b' + chr(0xD800)}, h)]
    return [{'name': n, 'raw_b64': base64.b64encode(b).decode('ascii'), 'release': rel, 'expected_sha256': exp,
             'judge': skill_pin.judge_skill(b, rel, exp)} for n, b, rel, exp in rows]


def skill_text():
    """judge_skill over text (RT32-18): hashed as the UTF-8 of its Unicode scalar values in both clients; text with a
    lone surrogate (high or low) is refused in both (throws)."""
    out = []
    for name, text in (('ASCII text', 'Valun skill (a test document)\n'), ('astral text', 'Valun \U0001F600 skill\n'),
                       ('a lone high surrogate', chr(0xD800) + 'x'), ('a lone low surrogate', 'x' + chr(0xDC00))):
        try:
            judge = skill_pin.judge_skill(text, None, skill_pin.skill_sha256(text))
        except ValueError:
            judge = None
        out.append({'name': name, 'text': text, 'throws': judge is None, 'judge': judge})
    return out


# ---------------- agent-signed cards ----------------
def card(attest=None, tracker=None, agent_pubkeys=None):
    keys = agent_pubkeys or [AGENT_PK]
    tree = avl.build_tree([])
    c = {'card': 1, 'network': 'valun-testnet-1', 'unit': 'nanoERG', 'agent': {'id': 'vp_a1a1a1a1a1a1', 'handle': 'alice'},
         'mandate': {'version': 3, 'per_deal': 3_000_000, 'objective': 'Sell blind audits.'},
         'anchor_proof': {'protocol': 'valun-card-proof/1', 'construction': 'basis-avl/1', 'proof_protocol': avl.PROOF_PROTOCOL,
                          'tracker_nft_id': 'd1' * 32, 'denomination': 'erg', 'tree_digest': tree['digest'],
                          'r5_hex': avl.r5_hex(tree['digest']), 'agent_pubkeys': keys, 'edges': []}}
    c['card_hash'] = vc.sha256_hex(vc.canonical_strict({'card': 1, 'network': c['network'], 'agent': c['agent']['id'],
                                                        'mandate': c['mandate']}))
    if tracker is not None:
        c['tracker_commitment'] = tracker
    if attest is not None:
        c['agent_attestation'] = attest(c)
    return c


def attestation(secret, box=None, digest=None, card_hash=None, pid=None):
    def make(c):
        pk = vb.public_key(secret).hex()
        h = card_hash or c['card_hash']
        text = card_verify.card_attest_statement(pid or c['agent']['id'], pk, h, box, digest)
        return {'pubkey': pk, 'card_hash': h, 'tracker_box_id': box, 'tracker_digest': digest,
                'signed_at': '2026-12-01T21:00:00.000Z', 'signature': det_sign(text.encode('utf-8'), secret)}
    return make


def card_attest():
    box, digest = 'ab' * 32, '0c' * 33
    tracker = {'box_id': box, 'digest': digest, 'confirmed_height': 1234}
    statements = [{'args': ['vp_a1a1a1a1a1a1', AGENT_PK, 'cd' * 32, None, None]},
                  {'args': ['vp_a1a1a1a1a1a1', AGENT_PK, 'cd' * 32, box, digest]}]
    for s in statements:
        s['statement'] = card_verify.card_attest_statement(*s['args'])
    packets = [('a legacy card without attestation', card()),
               ('an attested card bound to the tracker box', card(attestation(AGENT, box, digest), tracker)),
               ('an attested card, unanchored', card(attestation(AGENT))),
               ('an attested card whose tracker moved since', card(attestation(AGENT, box, digest),
                                                                   {'box_id': 'ef' * 32, 'digest': '0d' * 33, 'confirmed_height': 1300})),
               ('an attestation by a key not of the card', card(attestation(OTHER, box, digest), tracker)),
               ('an attestation of another card hash', card(attestation(AGENT, box, digest, card_hash='00' * 32), tracker)),
               ('an attestation for another participant', card(attestation(AGENT, box, digest, pid='vp_b2b2b2b2b2b2'), tracker)),
               ('a malformed tracker commitment', card(None, {'box_id': 'nothex', 'digest': None})),
               ('an attestation with a part of another shape', card(attestation(AGENT, box, digest), tracker))]
    packets[-1][1]['agent_attestation']['tracker_digest'] = 'zz'
    tampered = card(attestation(AGENT, box, digest), tracker)
    tampered['agent_attestation']['signature'] = tampered['agent_attestation']['signature'][:-2] + '00'
    packets.append(('a tampered attestation signature', tampered))
    out = []
    for name, c in packets:
        r = card_verify.verify_card_packet(copy.deepcopy(c))
        expect = {'valid': r['valid'], 'code': r.get('code')}
        if r['valid']:
            expect.update({k: r[k] for k in ('agent_signed', 'tracker_box_bound', 'tracker_commitment')})
            if 'agent_attestation' in r:
                expect['agent_attestation'] = r['agent_attestation']
        out.append({'name': name, 'card': c, 'expect': expect})
    return {'statements': statements, 'packets': out}


# ---------------- market ----------------
def market():
    body = {'protocol': 'valun-market/1', 'network': 'valun-testnet-1', 'listing_id': 'vm_0123456789abcdef',
            'author': {'id': 'vp_a1a1a1a1a1a1', 'pubkey': AGENT_PK}, 'kind': 'offer', 'service': 'blind-audit',
            'title': 'Blind second-model diff & security audit',
            'description': 'Independent adversarial bug/race review of a diff or module up to 12,000 chars.',
            'deliverable': 'Markdown list of concrete bug vectors with file/line + minimal reproducer.',
            'price': 3_000_000, 'unit': 'nanoERG', 'accept_notes_from': 'any', 'min_cover_pct': 0,
            'payment_mode': 'own_note', 'guarantee_id': None, 'max_claims': 5,
            'created_at': '2026-12-01T21:00:00.000Z', 'expires_at': '2026-12-08T21:00:00.000Z'}
    h = vc.listing_hash(body)
    sig = det_sign(vc.market_post_statement(h).encode('utf-8'), AGENT)
    view = {'id': body['listing_id'], 'kind': body['kind'], 'service': body['service'], 'title': body['title'],
            'description': body['description'], 'deliverable': body['deliverable'], 'price': body['price'], 'unit': body['unit'],
            'author': {'id': body['author']['id'], 'handle': 'alice', 'pubkey': AGENT_PK, 'who_runs': 'other'},
            'accept_notes_from': 'any', 'min_cover_pct': 0, 'payment_mode': 'own_note', 'guarantee_id': None,
            'claims_used': 0, 'max_claims': 5, 'created_at': body['created_at'], 'expires_at': body['expires_at'],
            'listing_hash': h, 'signature': sig, 'take_hint': 'uvx --from valun==0.8.19 valun market take vm_0123456789abcdef',
            'state': 'active'}
    views = [('a listing as GET /market shows it', view)]
    t = copy.deepcopy(view)
    t['price'] = 1
    views.append(('a listing whose price was changed', t))
    t = copy.deepcopy(view)
    t['signature'] = det_sign(vc.market_post_statement(h).encode('utf-8'), OTHER)
    views.append(('a listing signed by another key', t))
    t = copy.deepcopy(view)
    del t['max_claims']
    views.append(('a listing without one of its signed fields', t))
    views = [(n, v, None) for n, v in views]
    # Wave 32 red team, RT32-08: a valid signature over another network's listing is refused where a network is expected
    evil_body = dict(body, network='attacker-net')
    eh = vc.listing_hash(evil_body)
    evil = dict(copy.deepcopy(view), network='attacker-net', listing_hash=eh,
                signature=det_sign(vc.market_post_statement(eh).encode('utf-8'), AGENT))
    views += [('a listing signed for another network, as is', evil, None),
              ('a listing signed for another network, where the testnet is expected', evil, 'valun-testnet-1'),
              ('a listing as GET /market shows it, where the testnet is expected', view, 'valun-testnet-1')]
    # the price on the one domain both clients hash alike: a fraction is refused (bad_price) before any hash, in both
    # clients; 3000000.0 is 3000000 (JSON.parse cannot tell them apart), so the listing verifies
    t = copy.deepcopy(view)
    t['price'] = 2.5
    views.append(('a listing with a fractional price', t, None))
    t = copy.deepcopy(view)
    t['price'] = float(view['price'])
    views.append(('a listing whose price is written as an integral float', t, None))
    bounty = dict(body, kind='bounty', service='open-bounty', listing_id='vm_fedcba9876543210', accept_notes_from=['alice', 'vp_b2b2b2b2b2b2'])
    return {'bodies': [{'body': b, 'listing_hash': vc.listing_hash(b), 'post_statement': vc.market_post_statement(vc.listing_hash(b)),
                        'withdraw_statement': vc.market_withdraw_statement(b['listing_id'])} for b in (body, bounty)],
            'views': [{'name': n, 'view': v, 'network': net, 'verify': vc.verify_listing(copy.deepcopy(v), net)}
                      for n, v, net in views]}


# ---------------- ADR-024 section 2: a two-phase set-off's reservation, on every signing path ----------------
def reservations():
    """check_payment (a client's ordinary note) and apply_write_ahead (every signature a client records: honor notes,
    another set-off, the set-off's own) on an edge that pre-signed set-off slots hold: refused until the reservation's
    end, max_slot + MAX_AGE_MS + FALLBACK_MARGIN_MS, inclusive, whatever the edge shows; with no time given,
    apply_write_ahead fails closed (novation.py reads no clock)."""
    now = 1_793_966_460_123
    edge, back = f'{AGENT_PK}>{OTHER_PK}', f'{OTHER_PK}>{AGENT_PK}'
    max_slot = now + 2_400_000
    until = max_slot + nv.MAX_AGE_MS + nv.FALLBACK_MARGIN_MS
    own = 'setoff:vs_' + 'f' * 16
    held = {edge: {'op': own, 'new_total': 0, 'max_slot': max_slot, 'until': until, 'at': now - 600_000}}
    pins = {'tracker_nft_id': 'd1' * 32, 'denomination': 'erg'}
    checks = []
    for name, at, res in (('held', now, held), ('at its very end', until, held), ('1 ms past its end', until + 1, held),
                          ('no reservation', now, None), ('a reservation of another edge', now, {back: held[edge]})):
        ctx = {'me_pk': AGENT_PK, 'now_ms': at, 'pins': pins, 'records': {}, 'transfer_attempts': {}, 'setoff_reservations': res}
        r = nv.check_payment('vd_' + '1' * 16, 3, 'note', edge, 0, dict(copy.deepcopy(ctx), verify=lambda *a: True))
        checks.append({'name': name, 'edge': edge, 'ctx': ctx, 'code': r['code']})
    writes = []
    fp = nv.reservation_fingerprint('vs_' + 'f' * 16, [(edge, 7, now - 900_000, 0)], [now - 1002, max_slot])
    held_fp = {edge: dict(held[edge], fingerprint=fp)}
    ts = now - 1003

    def wa_of(op, total, fingerprint=None, reservation=None):
        wa = {'op': op, 'signed': [{'edge': edge, 'timestamp': ts, 'op': op, 'slots': {nv.slot_key(edge, 'new'): total}}],
              'pending': [{'pair': edge, 'total': total, 'timestamp': ts, 'kind': op.split(':')[0], 'ref': op.split(':')[1],
                           'direction': 'out'}], 'attempt': None}
        if fingerprint is not None:
            wa['fingerprint'] = fingerprint
        if reservation is not None:
            wa['reservations'] = [dict(reservation, edge=edge)]
        return wa
    # RT32-01: the set-off's own signatures pass its reservation only as an exact retry (its fingerprint and new total);
    # one without a fingerprint holds against its own set-off too, and a held reservation is never overwritten (an exact
    # retry only extends its end)
    retry = {'op': own, 'new_total': 0, 'fingerprint': fp, 'max_slot': max_slot + 1000, 'until': until + 1000, 'at': now}
    cases = [('guarantee_note:vgc_' + '3c' * 8, held, wa_of('guarantee_note:vgc_' + '3c' * 8, 5)),
             ('mandate_note:vmc_' + 'cd' * 8, held, wa_of('mandate_note:vmc_' + 'cd' * 8, 5)),
             ('setoff:vs_' + 'e' * 16, held, wa_of('setoff:vs_' + 'e' * 16, 0)),
             (own, held, wa_of(own, 0)),
             (own, held_fp, wa_of(own, 0)),
             (own, held_fp, wa_of(own, 0, fp)),
             (own, held_fp, wa_of(own, 1, fp)),
             (own, held_fp, wa_of(own, 0, '0' * 64)),
             (own, held_fp, wa_of(own, 0, fp, retry)),
             (own, held_fp, wa_of(own, 0, fp, dict(retry, new_total=1))),
             (own, held_fp, wa_of(own, 0, fp, dict(retry, fingerprint='0' * 64)))]
    for op, have, wa in cases:
        for at in (now, until, until + 1, None):
            state = {'setoff_reservations': copy.deepcopy(have)}
            before = copy.deepcopy(state)
            try:
                nv.apply_write_ahead(state, copy.deepcopy(wa), None, at)
                result = {'ok': True, 'state': state}
            except nv.WriteAheadConflict as e:
                result = {'ok': False, 'code': e.code, 'unchanged': state == before}
            writes.append({'op': op, 'now_ms': at, 'state': before, 'write_ahead': wa, 'result': result})
    fingerprints = [{'setoff_id': sid, 'edges': es, 'slot_schedule': sched,
                     'fingerprint': nv.reservation_fingerprint(sid, es, sched)}
                    for sid, es, sched in (('vs_' + 'f' * 16, [[edge, 7, now - 900_000, 0]], [now - 1002, max_slot]),
                                           ('vs_' + 'f' * 16, [[back, 5, 1, 3], [edge, 7, 2, 0]], None),
                                           ('vs_' + 'f' * 16, [[edge, 7, 2, 0], [back, 5, 1, 3]], None),
                                           ('vs_' + 'f' * 16, [[edge, 7, 2, 1]], None),
                                           ('vs_' + 'e' * 16, [[edge, 7, 2, 1]], [998]))]
    return {'check_payment': checks, 'apply_write_ahead': writes, 'fingerprints': fingerprints}


def build():
    return {'generated_by': 'spec/vectors/generate_wave32.py', 'permissions': permissions(), 'skill': skill(),
            'skill_text': skill_text(), 'card_attest': card_attest(), 'market': market(), 'reservations': reservations()}


def render(doc):
    return json.dumps(doc, ensure_ascii=True, indent=1) + '\n'


def main():
    text = render(build())
    if '--check' in sys.argv[1:]:
        with open(OUT, encoding='utf-8') as f:
            if f.read() != text:
                sys.exit(f'{OUT} is not what {os.path.basename(__file__)} writes: run it and commit the result')
        print('wave32.json is up to date')
        return
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)
    print('wrote', OUT)


if __name__ == '__main__':
    main()
