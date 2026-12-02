"""Wave 36 (WIRE-SPEC-W36 section 4) cross-language vectors: spec/vectors/wave36-counter-bundle.json, which the Python
client (presentment.build_counter_bundle / verify_counter_bundle; python/tests/test_counter_bundle.py) and the JavaScript
client (buildCounterBundle / verifyCounterBundle; js/test/counter-bundle.test.js) must answer alike, case by case:

  builds   build_counter_bundle over server views (GET /participants/{id}/counter with its stats, a {counter, signature}
           entry, a flat counter view, a withdrawn counter, a bundle rebuilt from itself) with a card and with
           certificates of dishonor given as presentment views or as certificates: the bundle it must build, key for key
  cases    verify_counter_bundle over valid bundles (a counter alone; with a clean card; with a card whose dishonor
           record counts two certificates and those certificates; with the certificates alone; with an attested card;
           a certificate under the issuer's earlier counter) and their mutations, one part at a time: the bundle's form,
           the counter's signature and network, the card packet (its hash over the dishonor record, its anchor, its
           attestation, a signed mandate with no pinned key), the card's binding to the counter's issuer (participant,
           network, key), each certificate (its holder signature, times, issuer, network), and the certificates against
           the card's dishonor record (count and ids)

Each case states by hand the ok, code and field it must reach (checked here before anything is written); its `expect`
is the whole verdict, which both clients must give exactly.

Run from the repository root: python spec/vectors/generate_wave36_counter_bundle.py (--check: exit 1 when the file is
not what it writes). Standard library and this repository's python/src only; signatures use a deterministic nonce (a
test signer: never use it for anything real), so the file is the same on every run.
"""
import copy
import hashlib
import json
import os
import sys
from datetime import datetime, timezone

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.join(ROOT, 'python', 'src'))
from valun import avl  # noqa: E402
from valun import basis as vb  # noqa: E402
from valun import card_verify  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import presentment as vpr  # noqa: E402

OUT = os.path.join(HERE, 'wave36-counter-bundle.json')
NOW = datetime(2026, 12, 2, 12, 0, 0, tzinfo=timezone.utc)
NOW_MS = int(NOW.timestamp() * 1000)
NET = vc.TESTNET
TRACKER = 'c3' * 32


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


class Party:
    def __init__(self, label, pid):
        self.secret = ((int(hashlib.sha256(f'valun-open/spec/wave36/{label}'.encode()).hexdigest(), 16) % (vb.N - 1)) + 1
                       ).to_bytes(32, 'big')
        self.pubkey = vb.public_key(self.secret).hex()
        self.id = pid

    def sign(self, text):
        return det_sign(text.encode('utf-8'), self.secret)


ISSUER = Party('issuer', 'vp_' + '36' * 6)
OLD_KEY = Party('issuer-old-key', ISSUER.id)          # the issuer's key before it rotated
HOLDER = Party('holder', 'vp_' + 'a1' * 6)
HOLDER2 = Party('holder2', 'vp_' + 'a2' * 6)
MALLORY = Party('mallory', 'vp_' + 'ee' * 6)
COUNTER_ID, OLD_COUNTER_ID = 'vctr_' + '36' * 8, 'vctr_' + '63' * 8


def counter_body(who=ISSUER, counter_id=COUNTER_ID, network=NET):
    return vpr.build_counter(who.id, who.pubkey, [
        {'service': 'code-review', 'title': 'Code review', 'deliverable': 'a written review of one pull request',
         'price': 100_000},
        {'service': 'repro-check', 'title': 'Repro check', 'deliverable': 'a pass/fail reproduction report',
         'price': 250_000}], response_sla_hours=24, max_concurrent_presentments=5, ttl_days=30, network=network,
        counter_id=counter_id, now=NOW)


def counter_entry(body=None, who=ISSUER):
    body = body or counter_body()
    return {'counter': body, 'signature': who.sign(vpr.counter_publish_statement(vpr.body_hash(body)))}


def protest(n, holder=HOLDER, issuer=ISSUER, counter_id=COUNTER_ID, network=NET, late=True, signer=None):
    """The n-th certificate of dishonor (the server's shape, lib/pilot/presentment.mjs), signed by its holder."""
    pid, xid = f'vpr_{n:016x}', f'vpst_{n:016x}'
    cert = {'protocol': vpr.PROTEST_PROTOCOL, 'network': network, 'protest_id': xid, 'presentment_id': pid,
            'counter_id': counter_id, 'deal_id': f'vd_{n:016x}', 'issuer': {'id': issuer.id, 'pubkey': issuer.pubkey},
            'holder': {'id': holder.id, 'pubkey': holder.pubkey}, 'amount': 100_000, 'unit': 'nanoERG',
            'sla_due_at': '2026-11-20T12:00:00.000Z',
            'protested_at': '2026-11-21T09:30:00.000Z' if late else '2026-11-19T09:30:00.000Z'}
    cert['holder_signature'] = (signer or holder).sign(vpr.presentment_protest_statement(pid, xid))
    return cert


P1, P2, P3 = protest(1), protest(2, HOLDER2), protest(3)
P_OLD = protest(4, issuer=OLD_KEY, counter_id=OLD_COUNTER_ID)   # under the issuer's earlier counter and key


def card(who=ISSUER, keys=None, dishonors=None, network=NET, attest=False, record=True, agent_pubkey=None):
    """A public budget card packet with its proof (GET /participants/{id}/card?proof=1): no edges, the issuer's keys;
    dishonored_own_note sorted as the server sorts it; card_hash over it (card_verify.card_hash_content)."""
    certs = sorted(copy.deepcopy(dishonors or []), key=lambda p: (p['protest_id'], p['presentment_id']))
    tree = avl.build_tree([])
    c = {'card': 1, 'network': network, 'unit': 'nanoERG',
         'agent': {'id': who.id, 'handle': 'vector-issuer', 'display_name': 'Vector issuer', 'operator': None},
         'mandate': {'version': 1, 'per_deal': 1_000_000, 'objective': 'Code reviews at par.'},
         'honored_presentments': 3, 'dishonored_presentments': len(certs)}
    if agent_pubkey is not None:
        c['agent']['pubkey'] = agent_pubkey
    if record:
        c['dishonored_own_note'] = {'count': len(certs), 'protests': certs}
    c['card_hash'] = vc.sha256_hex(vc.canonical_strict(card_verify.card_hash_content(c)))
    c['anchor_proof'] = {'protocol': 'valun-card-proof/1', 'construction': 'basis-avl/1', 'proof_protocol': avl.PROOF_PROTOCOL,
                         'tracker_nft_id': TRACKER, 'denomination': 'erg', 'tree_digest': tree['digest'],
                         'r5_hex': avl.r5_hex(tree['digest']),
                         'agent_pubkeys': keys if keys is not None else [who.pubkey, OLD_KEY.pubkey], 'edges': []}
    if attest:
        text = card_verify.card_attest_statement(who.id, who.pubkey, c['card_hash'])
        c['agent_attestation'] = {'pubkey': who.pubkey, 'card_hash': c['card_hash'], 'tracker_box_id': None,
                                  'tracker_digest': None, 'signed_at': '2026-12-02T11:00:00.000Z', 'signature': who.sign(text)}
    return c


def rehash(c):
    """c with card_hash recomputed over its content as it is (a record not of its form hashed as the server would)."""
    c = copy.deepcopy(c)
    content = {'card': c['card'], 'network': c['network'], 'agent': c['agent']['id'], 'mandate': c['mandate']}
    if c.get('dishonored_own_note', {}).get('count', 0) > 0:
        content['dishonored_own_note'] = c['dishonored_own_note']
    c['card_hash'] = vc.sha256_hex(vc.canonical_strict(content))
    return c


def bundle(counter=None, card_=None, protests=None, state='active'):
    return {'protocol': vpr.COUNTER_BUNDLE_PROTOCOL, 'counter': counter or counter_entry(), 'card': card_,
            'protests': copy.deepcopy(protests) if protests is not None else None,
            'server_statement': {'handle': 'vector-issuer', 'state': state, 'open_presentments': 1,
                                 'honored_presentments': 3, 'dishonored_presentments': len(protests or [])}}


def edit(b, path, value=None, delete=False):
    """b with the value at path (keys and indexes) set, or deleted."""
    b = copy.deepcopy(b)
    at = b
    for k in path[:-1]:
        at = at[k]
    if delete:
        del at[path[-1]]
    else:
        at[path[-1]] = value
    return b


# ---------------- verify_counter_bundle ----------------
def cases():
    out = []

    def add(name, b, ok, code=None, field=None, expected_network=None, now_ms=NOW_MS, card_code=None, dishonored=None):
        out.append({'name': name, 'bundle': b, 'expected_network': expected_network, 'now_ms': now_ms,
                    'want': {'ok': ok, 'code': code, 'field': field, 'card_code': card_code, 'dishonored_count': dishonored}})

    dishonored = card(dishonors=[P1, P2])
    full = bundle(card_=dishonored, protests=[P2, P1])
    alone = bundle()
    add('a counter alone (no card, no certificates)', alone, True)
    add('a counter alone, the network expected', alone, True, expected_network=NET)
    add('a counter with a clean card and no certificates', bundle(card_=card(), protests=[]), True, dishonored=0)
    add("a card whose dishonor record counts two certificates, and those certificates", full, True, dishonored=2)
    add("a dishonored card alone: its record's certificates verified", bundle(card_=dishonored), True, dishonored=2)
    add('the certificates alone (no card)', bundle(protests=[P1, P2, P3]), True, dishonored=3)
    add('a card the issuer signed (agent_attestation)', bundle(card_=card(dishonors=[P1], attest=True), protests=[P1]), True,
        dishonored=1)
    add('a card with no dishonor record, and no certificates', bundle(card_=card(record=False), protests=[]), True,
        dishonored=0)
    add("a certificate under the issuer's earlier counter and key", bundle(card_=card(dishonors=[P_OLD]), protests=[P_OLD]),
        True, dishonored=1)
    add('a card naming its agent key, the issuer\'s', bundle(card_=card(agent_pubkey=ISSUER.pubkey)), True, dishonored=0)
    add('an integral float is that integer (price 100000.0)', edit(alone, ['counter', 'counter', 'services', 0, 'price'],
                                                                    100_000.0), True)
    add('server_statement null', edit(alone, ['server_statement'], None), True)
    add('the clock is not read without a signed mandate', full, True, now_ms='not a clock', dishonored=2)

    # the bundle's form
    add('not an object', [alone], False, 'not_a_bundle')
    add('a plain counter view is not a bundle', {**counter_body(), 'signature': alone['counter']['signature']}, False,
        'wrong_protocol', 'protocol')
    add('another protocol', edit(alone, ['protocol'], 'valun-bill-bundle/1'), False, 'wrong_protocol', 'protocol')
    add('no protocol', edit(alone, ['protocol'], delete=True), False, 'missing_field', 'protocol')
    add('no card key', edit(alone, ['card'], delete=True), False, 'missing_field', 'card')
    add('no protests key', edit(alone, ['protests'], delete=True), False, 'missing_field', 'protests')
    add('an unknown field', edit(alone, ['note'], 'trust me'), False, 'unknown_field', 'note')
    add('server_statement is text', edit(alone, ['server_statement'], 'active'), False, 'bad_field', 'server_statement')
    add('protests is an object', edit(alone, ['protests'], {'0': P1}), False, 'bad_field', 'protests')
    add('one presentment protested twice', edit(full, ['protests'], [P1, {**P1, 'protest_id': 'vpst_' + 'ff' * 8}]), False,
        'bad_field', 'protests[1].presentment_id')
    add('one certificate twice', edit(full, ['protests'], [P1, P1]), False, 'bad_field', 'protests[1].protest_id')

    # the counter
    add('no counter', edit(alone, ['counter'], None), False, 'bad_counter', 'counter')
    add('the counter is text', edit(alone, ['counter'], COUNTER_ID), False, 'bad_counter', 'counter')
    add('a counter field changed after signing', edit(full, ['counter', 'counter', 'response_sla_hours'], 1), False,
        'bad_counter', 'counter.signature')
    add('a counter signed by another key', edit(alone, ['counter', 'signature'], counter_entry(who=MALLORY)['signature']),
        False, 'bad_counter', 'counter.signature')
    add('no counter signature', edit(alone, ['counter', 'signature'], delete=True), False, 'bad_counter', 'counter.signature')
    add('a counter entry with another field', edit(alone, ['counter', 'state'], 'active'), False, 'bad_counter',
        'counter.state')
    add('another network expected', alone, False, 'bad_counter', 'counter.network', expected_network='valun-pilot-1')
    add('a bool price is never a number', edit(alone, ['counter', 'counter', 'services', 0, 'price'], True), False,
        'bad_counter', 'counter.services[0].price')
    add('a counter that does not verify leaves its card and certificates unchecked',
        edit(full, ['counter', 'counter', 'counter_id'], OLD_COUNTER_ID), False, 'bad_counter', 'counter.signature')

    # the card packet
    add('the card mandate changed (card_hash no longer its hash)', edit(full, ['card', 'mandate', 'per_deal'], 2_000_000),
        False, 'bad_card', 'card', card_code='card_hash_mismatch')
    erased = edit(dishonored, ['dishonored_own_note'], {'count': 0, 'protests': []})
    add('the dishonor record erased, its card_hash kept', bundle(card_=erased), False, 'bad_card', 'card',
        card_code='card_hash_mismatch')
    add('the dishonor record removed, its card_hash kept', bundle(card_=edit(dishonored, ['dishonored_own_note'], delete=True)),
        False, 'bad_card', 'card', card_code='card_hash_mismatch')
    add('a dishonor count that is not its certificates', bundle(card_=edit(dishonored, ['dishonored_own_note', 'count'], 3)),
        False, 'bad_card', 'card', card_code='invalid_card')
    add('a dishonor record of another agent', bundle(card_=rehash(edit(dishonored, ['dishonored_own_note', 'protests', 0, 'issuer', 'id'], MALLORY.id))),
        False, 'bad_card', 'card', card_code='invalid_card')
    add('a dishonor record that is null', bundle(card_=edit(card(), ['dishonored_own_note'], None)), False, 'bad_card', 'card',
        card_code='invalid_card')
    add('a dishonor count that is a bool', bundle(card_=edit(card(), ['dishonored_own_note', 'count'], False)), False,
        'bad_card', 'card', card_code='invalid_card')
    add('a card that is text', edit(alone, ['card'], 'card'), False, 'bad_card', 'card', card_code='invalid_card')
    add('a card without its proof', bundle(card_=edit(card(), ['anchor_proof'], delete=True)), False, 'bad_card', 'card',
        card_code='invalid_anchor')
    add('a card with a signed mandate and no pinned record key', bundle(card_=edit(card(), ['signed_mandate'], {'body': {}})),
        False, 'bad_card', 'card', card_code='mandate_key_not_pinned')
    add('an attestation of another card', bundle(card_=edit(card(attest=True), ['agent_attestation', 'card_hash'], '00' * 32)),
        False, 'bad_card', 'card', card_code='invalid_agent_attestation')

    # the card's binding to the counter's issuer
    add("another participant's card", bundle(card_=card(MALLORY, keys=[ISSUER.pubkey])), False, 'card_mismatch',
        'card.agent.id', card_code='card_mismatch')
    add('a card of another network', bundle(card_=card(network='valun-pilot-1')), False, 'card_mismatch', 'card.network',
        card_code='card_mismatch')
    add("a card naming another agent key", bundle(card_=card(agent_pubkey=MALLORY.pubkey)), False, 'card_mismatch',
        'card.agent.pubkey', card_code='card_mismatch')
    add("a card whose keys are not the counter's", bundle(card_=card(keys=[OLD_KEY.pubkey])), False, 'card_mismatch',
        'card.anchor_proof.agent_pubkeys', card_code='card_mismatch')
    forged = rehash(edit(dishonored, ['dishonored_own_note', 'protests', 0, 'holder_signature'], P3['holder_signature']))
    add("a certificate in the card's record its holder did not sign", bundle(card_=forged), False, 'bad_protest',
        'card.dishonored_own_note.protests[0].holder_signature', card_code='bad_protest')
    early = card(dishonors=[protest(5, late=False)])
    add("a certificate in the card's record protested before its SLA ended", bundle(card_=early), False, 'bad_protest',
        'card.dishonored_own_note.protests[0].protested_at', card_code='bad_protest')

    # the certificates
    add('a certificate its holder did not sign', edit(full, ['protests', 0, 'holder_signature'], P3['holder_signature']),
        False, 'bad_protest', 'protests[0].holder_signature')
    add('a certificate signed by its issuer, not its holder', bundle(protests=[protest(6, signer=ISSUER)]), False,
        'bad_protest', 'protests[0].holder_signature')
    add('a certificate protested before its SLA ended', bundle(protests=[protest(7, late=False)]), False, 'bad_protest',
        'protests[0].protested_at')
    add('a certificate that is text', edit(alone, ['protests'], ['vpst_0000000000000001']), False, 'bad_protest', 'protests[0]')
    add('a certificate of another protocol', bundle(protests=[{**P1, 'protocol': 'valun-protest/2'}]), False, 'bad_protest',
        'protests[0].protocol')
    add("a certificate against another issuer", bundle(protests=[P1, protest(8, issuer=MALLORY)]), False, 'protest_mismatch',
        'protests[1].issuer')
    add('a certificate of another network', bundle(protests=[protest(9, network='valun-pilot-1')]), False, 'protest_mismatch',
        'protests[0].network')

    # the certificates against the card's dishonor record
    add("a certificate left out of the bundle's list", edit(full, ['protests'], [P1]), False, 'dishonor_mismatch',
        'card.dishonored_own_note.count', dishonored=2)
    add('no certificates beside a dishonored card', edit(full, ['protests'], []), False, 'dishonor_mismatch',
        'card.dishonored_own_note.count', dishonored=2)
    add("a certificate the card's record does not count", edit(full, ['protests'], [P1, P2, P3]), False, 'dishonor_mismatch',
        'card.dishonored_own_note.count', dishonored=2)
    add("another certificate in place of one the card counts", edit(full, ['protests'], [P1, P3]), False, 'dishonor_mismatch',
        'protests', dishonored=2)
    return out


# ---------------- build_counter_bundle ----------------
def _ensure(ok, what):
    if not ok:
        raise AssertionError(what)


def _view(cert, state='protested'):
    """A presentment view (GET /presentments) that carries the certificate."""
    return {'presentment_id': cert['presentment_id'], 'state': state, 'issuer_handle': 'vector-issuer', 'protest': cert}


def builds():
    entry = counter_entry()
    read = {'network': NET, 'participant_id': ISSUER.id, 'handle': 'vector-issuer', 'active': True,
            'counter': {**entry['counter'], 'counter_hash': vpr.body_hash(entry['counter']), 'signature': entry['signature'],
                        'state': 'active', 'issuer_handle': 'vector-issuer',
                        'prices_display': {'code-review': '0.1 Credits', 'repro-check': '0.25 Credits'},
                        'published_at': '2026-12-02T12:00:01.000Z'},
            'stats': {'open_presentments': 1, 'capacity_available': 4, 'max_concurrent_presentments': 5,
                      'honored_presentments': 3, 'dishonored_presentments': 2}}
    withdrawn = copy.deepcopy(read)
    withdrawn.update(active=False, handle='Not A Handle‮')
    withdrawn['counter'].update(state='withdrawn', withdrawn_at='2026-12-02T13:00:00.000Z')
    withdrawn['stats'].update(open_presentments=-1, honored_presentments=1.0, dishonored_presentments=True)
    dishonored = card(dishonors=[P1, P2])
    out = []

    def add(name, counter_read, card_=None, protests=None, check=None):
        built = vpr.build_counter_bundle(counter_read, card=card_, protests=protests)
        if check:
            check(built)
        out.append({'name': name, 'counter_read': counter_read, 'card': card_, 'protests': protests, 'expect': built})
        return built

    def verifies(b, dishonors=None):
        v = vpr.verify_counter_bundle(b, NET, NOW_MS)
        _ensure(v['ok'] and v['dishonored_count'] == dishonors, v)

    first = add('a participant counter read, its card and its protested presentment views', read, dishonored,
                [_view(P2), _view(P1)], lambda b: (verifies(b, 2), _ensure(b['server_statement'] == {
                    'handle': 'vector-issuer', 'state': 'active', 'open_presentments': 1, 'honored_presentments': 3,
                    'dishonored_presentments': 2}, b['server_statement'])))
    add('the same counter as a {counter, signature} entry, certificates given as they are', entry, None, [P1, P2],
        lambda b: (verifies(b, 2), _ensure(b['server_statement']['handle'] is None, b)))
    add('a flat counter view (its fields beside its signature)', read['counter'], None, None,
        lambda b: (verifies(b), _ensure(b['server_statement']['state'] == 'active', b)))
    add('a withdrawn counter: an unsafe handle and counts not of their form dropped', withdrawn, card(), [],
        lambda b: (verifies(b, 0), _ensure(b['server_statement'] == {
            'handle': None, 'state': 'withdrawn', 'open_presentments': None, 'honored_presentments': 1,
            'dishonored_presentments': None}, b['server_statement'])))
    add('a bundle rebuilt from itself', first, first['card'], first['protests'],
        lambda b: _ensure(b == first, 'not the same bundle'))
    return out


def main(argv=None):
    check = '--check' in (sys.argv[1:] if argv is None else argv)
    text = render()
    if check:
        try:
            with open(OUT, encoding='utf-8', newline='') as f:
                same = f.read() == text
        except OSError:
            same = False
        print('wave36-counter-bundle.json is what generate_wave36_counter_bundle.py writes' if same else
              'wave36-counter-bundle.json is not what generate_wave36_counter_bundle.py writes')
        return 0 if same else 1
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)
    print(f'wrote {os.path.relpath(OUT, ROOT)}')
    return 0


def render():
    """The file's text, after checking every case against the ok, code, field, card code and count it states by hand."""
    found, all_cases = [], cases()
    for c in all_cases:
        got = vpr.verify_counter_bundle(c['bundle'], c['expected_network'], c['now_ms'])
        want = c.pop('want')
        seen = {'ok': got['ok'], 'code': got['code'], 'field': got['field'],
                'card_code': got['card']['code'] if got['card'] else None, 'dishonored_count': got['dishonored_count']}
        if want['dishonored_count'] is None and want['ok'] and c['bundle']['card'] is None and c['bundle']['protests'] is None:
            want['dishonored_count'] = None
        elif want['dishonored_count'] is None:
            seen.pop('dishonored_count')
            want.pop('dishonored_count')
        if seen != want:
            found.append(f"{c['name']}: want {want}, got {seen}")
        c['expect'] = got
    if found:
        raise SystemExit('the verifier does not give what these vectors state:\n  ' + '\n  '.join(found))
    doc = {'about': 'Wave 36 (WIRE-SPEC-W36 section 4) valun-counter-bundle/1 vectors; '
                    'spec/vectors/generate_wave36_counter_bundle.py writes this file (its docstring says what each part pins).',
           'protocol': vpr.COUNTER_BUNDLE_PROTOCOL, 'network': NET, 'now_ms': NOW_MS,
           'issuer': {'id': ISSUER.id, 'pubkey': ISSUER.pubkey}, 'builds': builds(), 'cases': all_cases}
    return json.dumps(doc, indent=1, ensure_ascii=False) + '\n'


if __name__ == '__main__':
    sys.exit(main())
