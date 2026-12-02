"""Wave 35 (WIRE-SPEC 4.2) cross-language vectors: spec/vectors/wave35-bill-bundle.json, which the Python client
(presentment.build_bill_bundle / verify_bill_bundle; python/tests/test_bill_bundle.py) and the JavaScript client
(buildBillBundle / verifyBillBundle; js/test/bill-bundle.test.js) must answer alike, case by case:

  builds   build_bill_bundle over server views (GET /bills/{id} with and without an award, GET /participants/{id}/counter
           with a counter and without one, a {counter, signature} entry, a note receipt, a bundle rebuilt from itself):
           the bundle it must build, key for key
  cases    verify_bill_bundle over valid bundles (bill only; bill, award, counter and receipt; a withheld agreement; a
           holder by transfer; a creditor-bound note; an expired cover) and their mutations, one part at a time: the
           bundle's form, the bill, the award's form and signature, the counter's signature and its binding to the bill
           (issuer, named counter_id, network), the receipt and its binding (award present, issuer, origin deal), the
           clock and the numeric domain (an integral float is that integer, a bool is never a number)

Each case states by hand the ok, code and field it must reach (checked here before anything is written); its `expect`
is the whole verdict, which both clients must give exactly. The note receipts are those of spec/vectors/note-receipts.json
(the real server's, issued by the public test key 'issuer' of generate-note-receipts.mjs), so the bills here are signed
by that same public test key.

Run from the repository root: python spec/vectors/generate_wave35_bill_bundle.py (--check: exit 1 when the file is not
what it writes). Standard library and this repository's python/src only; signatures use a deterministic nonce (a test
signer: never use it for anything real), so the file is the same on every run.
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
from valun import basis as vb  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import presentment as vpr  # noqa: E402

OUT = os.path.join(HERE, 'wave35-bill-bundle.json')
RECEIPTS = os.path.join(HERE, 'note-receipts.json')
NOW = datetime(2026, 11, 28, 12, 0, 0, tzinfo=timezone.utc)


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
    def __init__(self, secret, pid):
        self.secret = secret
        self.pubkey = vb.public_key(secret).hex()
        self.id = pid

    def sign(self, text):
        return det_sign(text.encode('utf-8'), self.secret)


def _receipt_key(label):
    """The public test key `label` of generate-note-receipts.mjs (anyone can sign with it)."""
    h = hashlib.sha256(f'valun-note-receipt/key/{label}/0'.encode()).digest()
    return ((int.from_bytes(h, 'big') % (vb.N - 1)) + 1).to_bytes(32, 'big')


with open(RECEIPTS, encoding='utf-8') as _f:
    _FIX = json.load(_f)
RECEIPT = _FIX['receipts']
NOW_MS = _FIX['now_ms']
ISSUER = Party(_receipt_key('issuer'), RECEIPT['creditor_portable']['issuer']['id'])
assert ISSUER.pubkey == RECEIPT['creditor_portable']['issuer']['pubkey']
MALLORY = Party(((int(hashlib.sha256(b'valun-open/spec/wave35/mallory').hexdigest(), 16) % (vb.N - 1)) + 1).to_bytes(32, 'big'),
                'vp_' + 'ee' * 6)
CLAIMANT = RECEIPT['creditor_portable']['holder']['id']
DEAL = RECEIPT['creditor_portable']['slice']['origin_deal_id']
BOUND_DEAL = RECEIPT['creditor_bound']['slice']['origin_deal_id']
COUNTER_ID, COUNTER2_ID = 'vctr_' + '35' * 8, 'vctr_' + '53' * 8
BILL_ID, BILL2_ID, BILL3_ID = 'vb_' + '35' * 8, 'vb_' + '36' * 8, 'vb_' + '37' * 8


def counter_body(who=ISSUER, counter_id=COUNTER_ID):
    return vpr.build_counter(who.id, who.pubkey, [
        {'service': 'code-review', 'title': 'Code review', 'deliverable': 'a written review of one pull request',
         'price': 100_000}], response_sla_hours=24, max_concurrent_presentments=5, ttl_days=30, network=vc.TESTNET,
        counter_id=counter_id, now=NOW)


def counter_entry(body=None, who=ISSUER):
    body = body or counter_body()
    return {'counter': body, 'signature': who.sign(vpr.counter_publish_statement(vpr.body_hash(body)))}


def bill_body(who=ISSUER, bill_id=BILL_ID, counter_id=COUNTER_ID):
    return vpr.build_bill(who.id, who.pubkey, 'fitzss/valun-open', 35, 100_000, 'Portable bill bundle vectors',
                          'spec/vectors/wave35-bill-bundle.json with Python and JavaScript parity',
                          '1 code review within 24h at the counter, at par', verify_hint='node --test js/test',
                          counter_id=counter_id, network=vc.TESTNET, bill_id=bill_id, now=NOW)


def award_of(bill, deal=DEAL, who=ISSUER, merge_sha='abcdef1', claimant=CLAIMANT):
    return {'deal_id': deal, 'merge_sha': merge_sha,
            'signature': who.sign(vpr.bill_award_statement(bill['bill_id'], deal, merge_sha)),
            'claimant_id': claimant, 'pr_url': 'https://github.com/fitzss/valun-open/pull/35', 'guarantee_id': None,
            'awarded_at': '2026-11-28T12:30:00.000Z'}


def bundle(bill=None, who=ISSUER, award=None, counter=None, receipt=None, state='open'):
    bill = bill or bill_body()
    return {'protocol': vpr.BILL_BUNDLE_PROTOCOL, 'bill': bill, 'signature': who.sign(vpr.bill_post_statement(vpr.body_hash(bill))),
            'award': award, 'counter': counter, 'receipt': copy.deepcopy(receipt) if receipt is not None else None,
            'server_statement': {'state': state, 'lifecycle_stage': state, 'issuer_handle': 'vector-issuer',
                                 'claimant_handle': 'vector-holder' if award else None}}


def full(receipt='creditor_portable', **over):
    b = bill_body()
    return bundle(b, award=award_of(b), counter=counter_entry(), receipt=RECEIPT[receipt], state='awarded', **over)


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


# ---------------- verify_bill_bundle ----------------
def cases():
    out = []

    def add(name, b, ok, code=None, field=None, expected_network=None, now_ms=NOW_MS, covered=None):
        out.append({'name': name, 'bundle': b, 'expected_network': expected_network, 'now_ms': now_ms,
                    'want': {'ok': ok, 'code': code, 'field': field, 'covered_for_you': covered}})

    b0 = bill_body()
    plain = bundle(b0)
    add('a bill alone (no award, counter or receipt)', plain, True)
    add('a bill alone, the network expected', plain, True, expected_network=vc.TESTNET)
    add('bill, award, counter and receipt: portable cover verified', full(), True, covered=60_000)
    add('the origin agreement withheld (receipt incomplete, instrument verified)', full('offeree_incomplete'), True,
        covered=60_000)
    add('a later holder by transfer', full('holder_by_transfer'), True, covered=40_000)
    add('partial cover', full('partial_cover'), True, covered=20_000)
    add("the guarantee's signed expiry passed by this clock: no cover counted", full(), True, covered=0,
        now_ms=NOW_MS + 400 * 86_400_000)
    b2 = bill_body(bill_id=BILL2_ID)
    add('a creditor-bound note: no portable cover',
        bundle(b2, award=award_of(b2, deal=BOUND_DEAL), counter=counter_entry(), receipt=RECEIPT['creditor_bound'],
               state='awarded'), True, covered=0)
    b_none = bill_body(counter_id=None)
    add("a bill naming no counter, with its issuer's counter", bundle(b_none, counter=counter_entry()), True)
    add("the award's merge commit none and no claimant",
        bundle(b0, award=award_of(b0, merge_sha=None, claimant=None), receipt=RECEIPT['creditor_portable']), True,
        covered=60_000)
    add('the clock is not read without a receipt', plain, True, now_ms=True)
    add('an integral float is that integer (amount 100000.0)', edit(plain, ['bill', 'amount'], 100_000.0), True)

    # the bundle's form
    add('not an object', [plain], False, 'not_a_bundle')
    add('a plain bill view is not a bundle', {**b0, 'signature': plain['signature']}, False, 'wrong_protocol', 'protocol')
    add('another protocol', edit(plain, ['protocol'], 'valun-bill-bundle/2'), False, 'wrong_protocol', 'protocol')
    add('no protocol', edit(plain, ['protocol'], delete=True), False, 'missing_field', 'protocol')
    add('no receipt key', edit(plain, ['receipt'], delete=True), False, 'missing_field', 'receipt')
    add('an unknown field', edit(plain, ['note'], 'trust me'), False, 'unknown_field', 'note')
    add('server_statement is text', edit(plain, ['server_statement'], 'awarded'), False, 'bad_field', 'server_statement')
    add('server_statement null', edit(plain, ['server_statement'], None), True)

    # the bill
    add('the bill title changed after signing', edit(full(), ['bill', 'title'], 'Another task'), False, 'bad_bill',
        'signature')
    add('no signature', edit(plain, ['signature'], None), False, 'bad_bill', 'signature')
    add('the signature key holds the bill issuer key text', edit(plain, ['signature'], ISSUER.pubkey), False, 'bad_bill',
        'signature')
    add('another network expected', plain, False, 'bad_bill', 'bill.network', expected_network='valun-pilot-1')
    add('a bool amount is never a number', edit(plain, ['bill', 'amount'], True), False, 'bad_bill', 'bill.amount')
    add('a bidi control in the title', edit(plain, ['bill', 'title'], 'Fix ‮evil'), False, 'bad_bill', 'bill.title')
    add('a signed field the bill does not have', edit(plain, ['bill', 'signature'], plain['signature']), False,
        'bad_bill', 'bill.signature')
    add('a bill that does not verify leaves the other parts unchecked',
        edit(full(), ['bill', 'issue_number'], 36), False, 'bad_bill', 'signature')

    # the award
    f = full()
    add('the award signed by another key', edit(f, ['award', 'signature'], award_of(b0, who=MALLORY)['signature']), False,
        'bad_award', 'award.signature', covered=0)
    add('the award moved to another deal', edit(f, ['award', 'deal_id'], BOUND_DEAL), False, 'bad_award', 'award.signature', covered=0)
    add('the merge commit changed', edit(f, ['award', 'merge_sha'], 'abcdef2'), False, 'bad_award', 'award.signature', covered=0)
    add('a merge commit not of its form', edit(f, ['award', 'merge_sha'], 'ABCDEF1'), False, 'bad_award',
        'award.merge_sha', covered=0)
    add('a deal id not of its form', edit(f, ['award', 'deal_id'], 'vd_123'), False, 'bad_award', 'award.deal_id', covered=0)
    add('no awarded_at', edit(f, ['award', 'awarded_at'], delete=True), False, 'bad_award', 'award.awarded_at', covered=0)
    add('an award field nobody defined', edit(f, ['award', 'amount'], 1), False, 'bad_award', 'award.amount', covered=0)
    add('a pull request on another host', edit(f, ['award', 'pr_url'], 'https://evil.example/fitzss/valun-open/pull/35'),
        False, 'bad_award', 'award.pr_url', covered=0)
    add('a claimant id not of its form', edit(f, ['award', 'claimant_id'], 'mallory'), False, 'bad_award',
        'award.claimant_id', covered=0)
    add('a guarantee id not of its form', edit(f, ['award', 'guarantee_id'], 'vg_1'), False, 'bad_award',
        'award.guarantee_id', covered=0)
    add('awarded_at not a time', edit(f, ['award', 'awarded_at'], 'yesterday'), False, 'bad_award', 'award.awarded_at', covered=0)
    add('the award is text', edit(plain, ['award'], 'awarded'), False, 'bad_award', 'award')

    # the counter
    add('the counter signature of another body', edit(f, ['counter', 'signature'], counter_entry(counter_body(counter_id=COUNTER2_ID))['signature']),
        False, 'bad_counter', 'counter.signature', covered=0)
    add("the issuer's other counter, not the one the bill names", edit(f, ['counter'], counter_entry(counter_body(counter_id=COUNTER2_ID))),
        False, 'counter_mismatch', 'counter.counter_id', covered=0)
    add("another participant's counter", edit(f, ['counter'], counter_entry(counter_body(MALLORY), MALLORY)), False,
        'counter_mismatch', 'counter.issuer', covered=0)
    add('a counter signed for another network', edit(f, ['counter'], counter_entry(dict(counter_body(), network='valun-pilot-1'))),
        False, 'bad_counter', 'counter.network', covered=0)
    add('a counter entry without its signature', edit(f, ['counter', 'signature'], delete=True), False, 'bad_counter',
        'counter.signature', covered=0)
    add('a counter entry with another field', edit(f, ['counter', 'state'], 'active'), False, 'bad_counter',
        'counter.state', covered=0)
    add('the counter is text', edit(plain, ['counter'], 'vctr_' + '35' * 8), False, 'bad_counter', 'counter')
    add('a counter field changed', edit(f, ['counter', 'counter', 'response_sla_hours'], 1), False, 'bad_counter',
        'counter.signature', covered=0)

    # the receipt
    add('a receipt without an award', bundle(b0, receipt=RECEIPT['creditor_portable']), False, 'receipt_mismatch',
        'receipt.award', covered=0)
    add("a receipt of another deal's note", bundle(b2, award=award_of(b2), receipt=RECEIPT['creditor_bound']), False,
        'receipt_mismatch', 'receipt.slice.origin_deal_id', covered=0)
    bm = bill_body(MALLORY, bill_id=BILL3_ID, counter_id=None)
    add("a receipt of another issuer's note", bundle(bm, MALLORY, award=award_of(bm, who=MALLORY), receipt=RECEIPT['creditor_portable']),
        False, 'receipt_mismatch', 'receipt.issuer', covered=0)
    add('the slice amount changed', edit(f, ['receipt', 'slice', 'amount'], 100_001), False, 'bad_receipt',
        covered=0)
    add('the note signature changed', edit(f, ['receipt', 'origin', 'issuance', 'signature'],
                                           RECEIPT['creditor_bound']['origin']['issuance']['signature']),
        False, 'bad_receipt', 'receipt.origin.issuance.signature', covered=0)
    add('another receipt protocol', edit(f, ['receipt', 'protocol'], 'valun-note-receipt/2'), False, 'bad_receipt',
        'receipt.protocol', covered=0)
    add('a receipt that is text', edit(f, ['receipt'], 'receipt'), False, 'bad_receipt', 'receipt', covered=0)
    add('a bool is no clock', f, False, 'bad_receipt', 'receipt.clock', now_ms=True, covered=0)
    add('a fraction is no clock', f, False, 'bad_receipt', 'receipt.clock', now_ms=NOW_MS + 0.5, covered=0)
    add('an award that fails leaves its receipt unbound',
        edit(f, ['award', 'signature'], award_of(b0, who=MALLORY)['signature']), False, 'bad_award', 'award.signature',
        covered=0)
    return out


# ---------------- build_bill_bundle ----------------
def _ensure(ok, what):
    if not ok:
        raise AssertionError(what)


def builds():
    b0 = bill_body()
    sig = ISSUER.sign(vpr.bill_post_statement(vpr.body_hash(b0)))
    award = award_of(b0)
    view = {**b0, 'bill_hash': vpr.body_hash(b0), 'signature': sig, 'state': 'awarded', 'lifecycle_stage': 'transferred_second_hand',
            'lifecycle': {'awarded': True, 'transferred_second_hand': True, 'redeemed_at_counter': False},
            'credits_display': '0.1 Credits', 'issuer_handle': 'vector-issuer', 'who_runs': 'other',
            'posted_at': '2026-11-28T12:00:01.000Z', 'award': {**award, 'claimant_handle': 'vector-holder'},
            'counter': {'counter_id': COUNTER_ID, 'named_in_bill': True, 'state': 'active', 'response_sla_hours': 24},
            'portable_cover': {'active': True, 'guarantees': []}, 'github_url': 'https://github.com/fitzss/valun-open/issues/35',
            'url': f'https://valun.tech/bill/{BILL_ID}', 'verify_command': f'uvx valun bill verify {BILL_ID}'}
    entry = counter_entry()
    participant_counter = {'network': vc.TESTNET, 'participant_id': ISSUER.id, 'handle': 'vector-issuer', 'active': True,
                           'counter': {**entry['counter'], 'counter_hash': vpr.body_hash(entry['counter']),
                                       'signature': entry['signature'], 'state': 'active'},
                           'stats': {'open_presentments': 0, 'capacity_available': 5}}
    open_view = {k: v for k, v in view.items() if k != 'award'}
    open_view.update(state='open', lifecycle_stage='open', award=None, issuer_handle='Not A Handle‮')
    out = []

    def add(name, bill_view, counter_view=None, receipt=None, check=None):
        built = vpr.build_bill_bundle(bill_view, counter_view=counter_view, receipt=receipt)
        if check:
            check(built)
        out.append({'name': name, 'bill_view': bill_view, 'counter_view': counter_view, 'receipt': receipt, 'expect': built})
        return built

    def awarded(bun):
        assert vpr.verify_bill_bundle(bun, vc.TESTNET, NOW_MS)['ok'] and bun['award']['signature'] == award['signature']
        assert bun['server_statement'] == {'state': 'awarded', 'lifecycle_stage': 'transferred_second_hand',
                                           'issuer_handle': 'vector-issuer', 'claimant_handle': 'vector-holder'}

    first = add('an awarded bill view, its participant counter and the receipt', view, participant_counter,
                RECEIPT['creditor_portable'], awarded)
    add('the same bill with a {counter, signature} entry', view, entry, None,
        lambda b: _ensure(vpr.verify_bill_bundle(b, None, NOW_MS)['ok'], b))
    add('an open bill view (unsafe handle dropped), its issuer without a counter', open_view,
        {'network': vc.TESTNET, 'participant_id': ISSUER.id, 'active': False, 'counter': None, 'stats': {}}, None,
        lambda b: _ensure(b['award'] is None and b['counter'] is None and b['server_statement']['issuer_handle'] is None
                          and vpr.verify_bill_bundle(b)['ok'], b))
    add('a bundle rebuilt from itself', first, first['counter'], first['receipt'],
        lambda b: _ensure(b == first, 'not the same bundle'))
    add('a flat counter view (its fields beside its signature)', open_view, participant_counter['counter'])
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
        print('wave35-bill-bundle.json is what generate_wave35_bill_bundle.py writes' if same else
              'wave35-bill-bundle.json is not what generate_wave35_bill_bundle.py writes')
        return 0 if same else 1
    with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
        f.write(text)
    print(f'wrote {os.path.relpath(OUT, ROOT)}')
    return 0


def render():
    """The file's text, after checking every case against the ok, code, field and cover it states by hand."""
    found, all_cases = [], cases()
    for c in all_cases:
        got = vpr.verify_bill_bundle(c['bundle'], c['expected_network'], c['now_ms'])
        want = c.pop('want')
        seen = {k: got[k] for k in want if want[k] is not None or k in ('ok', 'code', 'covered_for_you')}
        want = {k: v for k, v in want.items() if k in seen}
        if seen != want:
            found.append(f"{c['name']}: want {want}, got {seen}")
        c['expect'] = got
    if found:
        raise SystemExit('the verifier does not give what these vectors state:\n  ' + '\n  '.join(found))
    doc = {'about': 'Wave 35 (WIRE-SPEC 4.2) valun-bill-bundle/1 vectors; spec/vectors/generate_wave35_bill_bundle.py '
                    'writes this file (its docstring says what each part pins).',
           'protocol': vpr.BILL_BUNDLE_PROTOCOL, 'network': vc.TESTNET, 'now_ms': NOW_MS,
           'issuer': {'id': ISSUER.id, 'pubkey': ISSUER.pubkey}, 'builds': builds(), 'cases': all_cases}
    return json.dumps(doc, indent=1, ensure_ascii=False) + '\n'


if __name__ == '__main__':
    sys.exit(main())
