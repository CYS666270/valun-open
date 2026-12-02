"""Wave 33 cross-language vectors: spec/vectors/wave33.json and the Wave 33 files of spec/vectors/parity-findings/, which
the Python client (parity_runner.py) and the JavaScript client (parity_runner.mjs) must answer alike, case by case
(check_parity.py; python/tests/test_wave33.py, test_parity_findings.py; js/test/wave33.test.js, parity-findings.test.js):

  credits       format_credits / parse_credits over whole and decimal amounts, the refused forms and the domain edges
  statements    the counter, presentment, protest and bill statements
  counter, presentment, protest, bill
                verify_counter, verify_presentment (with and without the counter), verify_protest (with and without the
                presentment) and verify_bill (a body, a bundle, a flat view) over signed bodies and their mutations:
                the network expected, the numeric domain (true is not 1, 5.0 is 5), objects compared by value, text
                rules that do not depend on a runtime's Unicode version
  markers       parse_claim_marker / parse_bond_marker over fences, comments, case, CRLF, ambiguity and the scan limit
  markdown      the bounty, award and pull-request gate comments, byte for byte (each leads with what the note is
                redeemable for and the SLA, and ends with the honesty footnote)
  gate          evaluate_pr_gate over every verdict
  parity-findings/receipt-guarantee-dual-failure.json, receipt-invalid-clock-types.json and the Wave 33 sweep's
                regressions (each file names the finding it pins)

Run from the repository root: python spec/vectors/generate_wave33.py (--check: exit 1 when a file is not what it writes).
Standard library and this repository's python/src only; signatures use a deterministic nonce (a test signer: never use
it for anything real), so the files are the same on every run.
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
sys.path.insert(0, HERE)
from valun import basis as vb  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import presentment as vpr  # noqa: E402
import parity_runner  # noqa: E402

OUT = os.path.join(HERE, 'wave33.json')
FINDINGS = os.path.join(HERE, 'parity-findings')
NOW = datetime(2026, 12, 1, 12, 0, 0, tzinfo=timezone.utc)


def secret_of(label):
    return ((int(hashlib.sha256(f'valun-open/spec/wave33/{label}'.encode()).hexdigest(), 16) % (vb.N - 1)) + 1).to_bytes(32, 'big')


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


def sign_text(text, secret):
    return det_sign(text.encode('utf-8'), secret)


class Party:
    def __init__(self, label):
        self.secret = secret_of(label)
        self.pubkey = vb.public_key(self.secret).hex()
        self.id = 'vp_' + hashlib.sha256(self.pubkey.encode()).hexdigest()[:12]
        self.handle = label

    def ref(self):
        return {'id': self.id, 'pubkey': self.pubkey}


ISSUER, HOLDER, OTHER, BACKER = Party('issuer'), Party('holder'), Party('other'), Party('backer')
HEX = lambda label, n=16: hashlib.sha256(label.encode()).hexdigest()[:n]  # noqa: E731


def case(kind, name, **args):
    return {'name': name, 'kind': kind, 'args': args}


# ---------------- credits ----------------
def credits():
    out = []
    for v in (0, 1, 999_999, 1_000_000, 5_000_000, 900_000, 2_750_000, 1_000_001, 1_000_000_000, 5_000_000.0, -1, True,
              '5', 1.5, 2 ** 53, None, [5]):
        out.append(case('credits_format', f'format {json.dumps(v)}', value=v))
    for v in ('5', '0.9', '2.50', '0.000001', '1000', '1000.000001', '0', '0.0', '-1', '-0.5', '1e3', '1E3', 'NaN',
              'Infinity', '.5', '5.', '05', ' 5', '5 ', '+5', '0.0000001', '１', '1_000', 'x' * 40, '', 5, 5.0, 1000,
              1001, 0, -3, 1.5, True, False, None, [], {}, 2 ** 53):
        out.append(case('credits_parse', f'parse {json.dumps(v)}', value=v))
    return out


# ---------------- signed bodies ----------------
def counter_body(**over):
    services = over.pop('services', None) or [
        {'service': 'repro-check', 'title': 'Repro check', 'deliverable': 'a pass/fail report with a SHA-256 receipt',
         'price': 5_000_000},
        {'service': 'diff-fuzz', 'title': 'Diff fuzz', 'deliverable': 'a sandboxed differential fuzz of one function',
         'price': 2_750_000}]
    body = vpr.build_counter(ISSUER.id, ISSUER.pubkey, services, response_sla_hours=24, max_concurrent_presentments=5,
                             ttl_days=30, network=vc.TESTNET, counter_id='vctr_' + HEX('counter'), now=NOW)
    body.update(over)
    return body


def signed_counter(body, who=ISSUER):
    return sign_text(vpr.counter_publish_statement(vpr.body_hash(body)), who.secret)


def presentment_body(counter, **over):
    body = vpr.build_presentment(counter, HOLDER.id, HOLDER.pubkey, 'repro-check', 'vd_' + HEX('deal'), HEX('terms', 64),
                                 presentment_id='vpr_' + HEX('presentment'), now=NOW)
    body.update(over)
    return body


def protest_cert(presentment, **over):
    pid = 'vpst_' + HEX('protest')
    cert = {'protocol': vpr.PROTEST_PROTOCOL, 'network': presentment['network'], 'protest_id': pid,
            'presentment_id': presentment['presentment_id'], 'counter_id': presentment['counter_id'],
            'deal_id': presentment['deal_id'], 'issuer': dict(presentment['issuer']), 'holder': dict(presentment['holder']),
            'amount': presentment['amount'], 'unit': presentment['unit'], 'sla_due_at': '2026-12-02T12:00:00.000Z',
            'protested_at': '2026-12-02T13:00:00.000Z',
            'holder_signature': sign_text(vpr.presentment_protest_statement(presentment['presentment_id'], pid), HOLDER.secret)}
    cert.update(over)
    return cert


def bill_body(**over):
    body = vpr.build_bill(ISSUER.id, ISSUER.pubkey, 'acme/widgets', 7, 5_000_000, 'Fix the flaky retry test',
                          'a pull request that makes tests/test_retry.py pass 100 runs in a row',
                          '1 sandboxed diff-fuzz audit or 1 priority PR review (<=24h SLA)',
                          verify_hint='pytest tests/test_retry.py --count 100', counter_id='vctr_' + HEX('counter'),
                          ttl_days=30, network=vc.TESTNET, bill_id='vb_' + HEX('bill'), now=NOW)
    body.update(over)
    return body


def signed_bill(body, who=ISSUER):
    return sign_text(vpr.bill_post_statement(vpr.body_hash(body)), who.secret)


def statements():
    c = 'vctr_' + HEX('counter')
    return [case('statement', f, fn=f, args=a) for f, a in (
        ('counter_publish_statement', ['ab' * 32]), ('counter_withdraw_statement', [c]),
        ('presentment_open_statement', ['cd' * 32]),
        ('presentment_protest_statement', ['vpr_' + HEX('presentment'), 'vpst_' + HEX('protest')]),
        ('bill_post_statement', ['ef' * 32]), ('bill_award_statement', ['vb_' + HEX('bill'), 'vd_' + HEX('deal'), 'abc1234']),
        ('bill_award_statement', ['vb_' + HEX('bill'), 'vd_' + HEX('deal'), None]),
        ('bill_withdraw_statement', ['vb_' + HEX('bill')]))]


def mutate(body, path, value):
    b = copy.deepcopy(body)
    *head, last = path
    t = b
    for k in head:
        t = t[k]
    if value is DELETE:
        del t[last]
    else:
        t[last] = value
    return b


DELETE = object()


def counters():
    body = counter_body()
    sig = signed_counter(body)
    out = [case('verify_counter', 'counter: signed', counter=body, signature=sig),
           case('verify_counter', 'counter: signed, testnet expected', counter=body, signature=sig, expected_network=vc.TESTNET),
           case('verify_counter', 'counter: another network expected', counter=body, signature=sig, expected_network='valun-pilot-1'),
           case('verify_counter', 'counter: no signature', counter=body, signature=None),
           case('verify_counter', 'counter: signed by another key', counter=body, signature=signed_counter(body, OTHER)),
           case('verify_counter', 'counter: not an object', counter=[body], signature=sig),
           case('body_hash', 'counter: its hash', body=body)]
    for name, path, value in (
            ('a field missing', ['expires_at'], DELETE), ('an unknown field', ['zeta'], 1),
            ('two unknown fields, UTF-16 order', [''], 1),
            ('protocol', ['protocol'], 'valun-counter/2'), ('network unknown', ['network'], 'valun-mainnet-9'),
            ('counter_id', ['counter_id'], 'vctr_XYZ'), ('issuer as a list', ['issuer'], [ISSUER.id, ISSUER.pubkey]),
            ('issuer with a third key', ['issuer', 'handle'], 'issuer'),
            ('accepts_own_notes_at_par 1 (not true)', ['accepts_own_notes_at_par'], 1),
            ('response_sla_hours true', ['response_sla_hours'], True), ('response_sla_hours 169', ['response_sla_hours'], 169),
            ('response_sla_hours 24.0 (by value)', ['response_sla_hours'], 24.0),
            ('max_concurrent_presentments 0', ['max_concurrent_presentments'], 0),
            ('price true', ['services', 0, 'price'], True), ('price 5000000.0 (by value)', ['services', 0, 'price'], 5_000_000.0),
            ('price 1.5', ['services', 0, 'price'], 1.5), ('price over the cap', ['services', 0, 'price'], vpr.PRICE_CAP + 1),
            ('unit', ['services', 1, 'unit'], 'PC'), ('a duplicate service', ['services', 1, 'service'], 'repro-check'),
            ('a bidi override in a title', ['services', 0, 'title'], 'Repro ‮check'),
            ('a line separator in a deliverable', ['services', 0, 'deliverable'], 'a b'),
            ('a noncharacter in a title', ['services', 0, 'title'], 'Repro ﷐'),
            ('a code point unassigned in Unicode 16 (U+088F), accepted by both', ['services', 0, 'title'], 'Fix ࢏ it'),
            ('a private-use character', ['services', 0, 'title'], 'Repro '),
            ('a blank title', ['services', 0, 'title'], '   '), ('a title of 121 characters', ['services', 0, 'title'], 'x' * 121),
            ('expiry before creation', ['expires_at'], '2026-11-30T12:00:00.000Z'),
            ('expiry beyond 90 days', ['expires_at'], '2027-03-02T12:00:00.000Z'),
            ('a date that does not exist', ['created_at'], '2026-02-30T12:00:00.000Z'),
            ('services empty', ['services'], []), ('an unknown service key', ['services', 0, 'extra'], 'x')):
        b = mutate(body, path, value)
        try:
            s = signed_counter(b)
        except vc.ValunError:
            s = sig
        out.append(case('verify_counter', f'counter: {name}', counter=b, signature=s))
    return out, body, sig


def presentments(counter):
    body = presentment_body(counter)
    sig = sign_text(vpr.presentment_open_statement(vpr.body_hash(body)), HOLDER.secret)
    out = [case('verify_presentment', 'presentment: signed', presentment=body, signature=sig),
           case('verify_presentment', 'presentment: at its counter', presentment=body, signature=sig, counter=counter),
           case('verify_presentment', 'presentment: signed by the issuer', presentment=body,
                signature=sign_text(vpr.presentment_open_statement(vpr.body_hash(body)), ISSUER.secret)),
           case('verify_presentment', 'presentment: another network expected', presentment=body, signature=sig,
                expected_network='valun-pilot-1')]
    for name, path, value in (('holder is the issuer', ['holder'], dict(body['issuer'])),
                              ('amount true', ['amount'], True), ('amount 5000000.0 (by value)', ['amount'], 5_000_000.0),
                              ('issuer as a list', ['issuer'], [ISSUER.id, ISSUER.pubkey]),
                              ('deal_terms_hash uppercase', ['deal_terms_hash'], 'AB' * 32),
                              ('created_at', ['created_at'], 'yesterday')):
        b = mutate(body, path, value)
        try:
            s = sign_text(vpr.presentment_open_statement(vpr.body_hash(b)), HOLDER.secret)
        except vc.ValunError:
            s = sig
        out.append(case('verify_presentment', f'presentment: {name}', presentment=b, signature=s, counter=counter))
    # Signed, but not matching the counter it names: each field the match reads.
    for name, path, value in (('another price', ['amount'], 2_750_000), ('a service the counter does not list', ['service'], 'blind-audit'),
                              ('another counter hash', ['counter_hash'], '00' * 32),
                              ('another issuer key', ['issuer', 'pubkey'], OTHER.pubkey)):
        b = mutate(body, path, value)
        s = sign_text(vpr.presentment_open_statement(vpr.body_hash(b)), HOLDER.secret)
        out.append(case('verify_presentment', f'presentment: {name}', presentment=b, signature=s, counter=counter))
    priced = mutate(counter, ['services', 0, 'price'], 5_000_000.0)    # the counter's price written 5000000.0
    out.append(case('verify_presentment', 'presentment: the counter price written 5000000.0 matches by value',
                    presentment=mutate(body, ['counter_hash'], vpr.body_hash(priced)),
                    signature=sign_text(vpr.presentment_open_statement(vpr.body_hash(mutate(body, ['counter_hash'], vpr.body_hash(priced)))), HOLDER.secret),
                    counter=priced))
    return out, body, sig


def protests(presentment):
    cert = protest_cert(presentment)
    out = [case('verify_protest', 'protest: signed', protest=cert),
           case('verify_protest', 'protest: with its presentment', protest=cert, presentment=presentment),
           case('verify_protest', 'protest: a server key beside the certificate is left alone',
                protest=dict(cert, server_note='recorded'))]
    for name, path, value in (('protested before the SLA ended', ['protested_at'], '2026-12-02T11:00:00.000Z'),
                              ('protested at the SLA end', ['protested_at'], '2026-12-02T12:00:00.000Z'),
                              ('signed by the issuer', ['holder_signature'],
                               sign_text(vpr.presentment_protest_statement(presentment['presentment_id'], cert['protest_id']), ISSUER.secret)),
                              ('amount true', ['amount'], True), ('holder is the issuer', ['holder'], dict(cert['issuer']))):
        out.append(case('verify_protest', f'protest: {name}', protest=mutate(cert, path, value)))
    for name, path, value in (('another amount', ['amount'], 2_750_000), ('another deal', ['deal_id'], 'vd_' + HEX('other-deal')),
                              ('the amount written 5000000.0 matches by value', ['amount'], 5_000_000.0)):
        out.append(case('verify_protest', f'protest vs presentment: {name}', protest=mutate(cert, path, value), presentment=presentment))
    out.append(case('verify_protest', 'protest vs presentment: another holder (an object compared by value)',
                    protest=cert, presentment=mutate(presentment, ['holder'], OTHER.ref())))
    return out


def bill_view(body, sig, **extra):
    view = {'bill': body, 'signature': sig, 'issuer_handle': ISSUER.handle,
            'counter': {'counter_id': body['counter_id'], 'active': True, 'response_sla_hours': 24,
                        'honored_presentments': 3, 'dishonored_presentments': 0},
            'portable_cover': {'guarantee_id': 'vg_' + HEX('guarantee'), 'backer': {'id': BACKER.id, 'handle': 'backer'},
                               'cap': {'amount': 5_000_000, 'unit': 'nanoERG'}, 'state': 'active'},
            'lifecycle_stage': 'open'}
    view.update(extra)
    return view


def bills():
    body = bill_body()
    sig = signed_bill(body)
    flat = dict(body, signature=sig)
    flat['id'] = flat.pop('bill_id')
    out = [case('verify_bill', 'bill: signed body', bill=body, signature=sig),
           case('verify_bill', 'bill: a {bill, signature} bundle', bill={'bill': body, 'signature': sig}),
           case('verify_bill', 'bill: a flat view, its id as id', bill=flat),
           case('verify_bill', 'bill: testnet expected', bill=body, signature=sig, expected_network=vc.TESTNET),
           case('verify_bill', 'bill: another network expected', bill=body, signature=sig, expected_network='valun-pilot-1'),
           case('verify_bill', 'bill: no signature in the view', bill={'bill': body}),
           case('verify_bill', 'bill: not an object', bill='vb_' + HEX('bill'))]
    for name, path, value in (('issue_number 7.0 (by value)', ['issue_number'], 7.0), ('issue_number true', ['issue_number'], True),
                              ('issue_number 0', ['issue_number'], 0), ('repo with a .. part', ['repo'], 'acme/..'),
                              ('repo without an owner', ['repo'], 'widgets'), ('verify_hint empty', ['verify_hint'], ''),
                              ('counter_id null', ['counter_id'], None), ('counter_id malformed', ['counter_id'], 'vctr_1'),
                              ('a code point unassigned in Unicode 16 (U+088F) in the title', ['title'], 'Fix ࢏ it'),
                              ('a zero-width space in the summary', ['redeemable_summary'], 'review​'),
                              ('amount true', ['amount'], True), ('amount 0', ['amount'], 0),
                              ('a newline in the deliverable', ['deliverable'], 'a\nb')):
        b = mutate(body, path, value)
        try:
            s = signed_bill(b)
        except vc.ValunError:
            s = sig
        out.append(case('verify_bill', f'bill: {name}', bill=b, signature=s))
    return out, body, sig


# ---------------- markers ----------------
def markers():
    pid, vd, vpr_ = HOLDER.id, 'vd_' + HEX('deal'), 'vpr_' + HEX('presentment')
    texts = {
        'one claim': f'Fixes #7\n\nValun-Claim: {HOLDER.handle}\n',
        'a participant id, any case of the key': f'VALUN-CLAIM:   {pid.upper()}  ',
        'in a fenced block only': f'```\nValun-Claim: {HOLDER.handle}\n```\n',
        'in a ~~~ fence, then outside': f'~~~~\nValun-Claim: mallory\n~~~~\nValun-Claim: {HOLDER.handle}',
        'in an HTML comment only': f'<!-- Valun-Claim: {HOLDER.handle} -->',
        'a comment over lines': f'<!--\nValun-Claim: mallory\n-->\nValun-Claim: {HOLDER.handle}',
        'two different claims': 'Valun-Claim: alice\nValun-Claim: bobby',
        'the same claim twice': 'Valun-Claim: alice\r\nValun-Claim: ALICE\r\n',
        'malformed': 'Valun-Claim: @alice!',
        'none': 'Just a fix.',
        'empty': '',
        'null': None,
        'a list': ['Valun-Claim: alice'],
        'a claim past the scan limit': 'x' * 65_536 + '\nValun-Claim: alice',
        'a claim just inside the scan limit': 'Valun-Claim: alice\n' + 'y' * 70_000,
        'an astral character before the limit': '\U0001F600' * 65_530 + '\nValun-Claim: alice',
        'a bond deal': f'Valun-Bond: {vd}',
        'a bond presentment': f'valun-presentment: {vpr_.upper()}',
        'a bond and a presentment': f'Valun-Bond: {vd}\nValun-Presentment: {vpr_}',
        'a malformed bond': 'Valun-Bond: vd_123',
        'an indented fence of 4 spaces is no fence': f'    ```\nValun-Bond: {vd}\n    ```',
        'a backtick fence with a backtick in its info': f'``` a`b\nValun-Bond: {vd}\n```',
    }
    out = []
    for name, t in texts.items():
        out.append(case('claim_marker', f'claim: {name}', text=t))
        out.append(case('bond_marker', f'bond: {name}', text=t))
    return out


# ---------------- Markdown ----------------
def markdown(body, sig):
    url = f"https://valun.tech/bill/{body['bill_id']}"
    view = bill_view(body, sig)
    seven = mutate(body, ['issue_number'], 7.0)
    awarded = bill_view(body, sig, lifecycle_stage='awarded',
                        award={'deal_id': 'vd_' + HEX('award-deal'), 'claimant_id': HOLDER.id, 'claimant_handle': HOLDER.handle,
                               'merge_sha': 'abc1234def', 'pr_url': 'https://github.com/acme/widgets/pull/12',
                               'guarantee_id': 'vg_' + HEX('guarantee'), 'awarded_at': '2026-12-03T09:30:00.000Z'})
    hostile = bill_view(mutate(body, ['title'], 'See [here](https://evil.example) <img src=x> @everyone ``x``'),
                        signed_bill(mutate(body, ['title'], 'See [here](https://evil.example) <img src=x> @everyone ``x``')),
                        issuer_handle='<b>x</b>')
    no_counter_body = mutate(body, ['counter_id'], None)
    no_counter = bill_view(no_counter_body, signed_bill(no_counter_body), counter=None, portable_cover=None)
    withdrawn = bill_view(body, sig, counter={'active': False, 'response_sla_hours': 24}, lifecycle_stage='withdrawn')
    out = [case('bounty_markdown', 'bounty: open, with counter and cover', view=view, url=url),
           case('bounty_markdown', 'bounty: issue number 7.0 reads #7', view=dict(view, bill=seven), url=url),
           case('bounty_markdown', 'bounty: a link to another bill is left out', view=view,
                url='https://valun.tech/bill/vb_' + HEX('other-bill')),
           case('bounty_markdown', 'bounty: participant text never renders', view=hostile, url=url),
           case('bounty_markdown', 'bounty: no counter, no cover', view=no_counter, url=None),
           case('bounty_markdown', 'bounty: a withdrawn counter', view=withdrawn, url=url),
           case('bounty_markdown', 'bounty: a bill that does not verify', view=dict(view, signature='02' + '00' * 64), url=url),
           case('bounty_markdown', 'bounty: a view with no bill', view={'lifecycle_stage': 'open'}, url=url),
           case('award_markdown', 'award: awarded', view=awarded, url=url),
           case('award_markdown', 'award: not awarded yet', view=view, url=url),
           case('award_markdown', 'award: a pr_url on another host is left out',
                view=dict(awarded, award=dict(awarded['award'], pr_url='https://evil.example/acme/widgets/pull/12')), url=url),
           case('award_markdown', 'award: issue number 7.0', view=dict(awarded, bill=seven), url=url)]
    return out


def gate_cases():
    vd = 'vd_' + HEX('deal')
    base = {'number': 12, 'user': {'login': 'newcomer'}, 'author_association': 'FIRST_TIME_CONTRIBUTOR',
            'base': {'repo': {'full_name': 'acme/widgets'}}, 'html_url': 'https://github.com/acme/widgets/pull/12',
            'body': f'Fixes #7\n\nValun-Claim: {HOLDER.handle}\nValun-Bond: {vd}\n'}
    pr = lambda **kw: dict(copy.deepcopy(base), **kw)  # noqa: E731
    out = [case('gate', 'gate: a member is exempt', pr=pr(author_association='MEMBER')),
           case('gate', 'gate: no bond line', pr=pr(body='Fixes #7'), min_bond=1_000_000),
           case('gate', 'gate: an unreadable bond line', pr=pr(body='Valun-Bond: vd_1')),
           case('gate', 'gate: an ambiguous bond', pr=pr(body=f'Valun-Bond: {vd}\nValun-Bond: vd_{HEX("x")}')),
           case('gate', 'gate: a bond and no check', pr=pr()),
           case('gate', 'gate: a bond the check accepts', pr=pr(), bond_check={'ok': True, 'reason': None, 'amount': 2_000_000},
                min_bond=1_000_000),
           case('gate', 'gate: a bond the check refuses', pr=pr(),
                bond_check={'ok': False, 'reason': 'the deal does not name this pull request‮', 'amount': 1}),
           case('gate', 'gate: ok 1 is not true', pr=pr(), bond_check={'ok': 1, 'reason': None, 'amount': 2_000_000}),
           case('gate', 'gate: a check that fails to run', pr=pr(), bond_check='raise'),
           case('gate', 'gate: no number', pr=pr(number=None)),
           case('gate', 'gate: number 12.0 (by value)', pr=pr(number=12.0)),
           case('gate', 'gate: number true', pr=pr(number=True)),
           case('gate', 'gate: association as a list', pr=pr(author_association=['MEMBER'])),
           case('gate', 'gate: not an object', pr=[1])]
    reports = []
    for c in out:
        r = parity_runner.run_case(c)
        reports.append(case('gate_markdown', f"gate markdown: {c['name'][6:]}", report=r))
    reports.append(case('gate_markdown', 'gate markdown: claim ok [] is not true (JSON [] is truthy in JS)',
                        report=dict(parity_runner.run_case(out[1]), claim={'ok': [], 'claim': 'alice'})))
    reports.append(case('gate_markdown', 'gate markdown: claim ok {} is not true',
                        report=dict(parity_runner.run_case(out[1]), claim={'ok': {}, 'claim': 'alice'})))
    reports.append(case('gate_markdown', 'gate markdown: an unknown verdict', report={'verdict': 'bonded!!'}))
    return out + reports


def md_codes():
    return [case('md_code', f'md_code: {n}', text=t, limit=lim) for n, t, lim in (
        ('plain', 'hello', 300), ('backticks inside', 'a ``b`` c', 300), ('leading backtick', '`x', 300),
        ('unsafe characters', 'a‮b\u0000c﷐d', 300), ('whitespace runs', ' a \t\n b ', 300),
        ('cut with an ellipsis', 'x' * 20, 10), ('astral characters counted as one', '\U0001F600' * 12, 10),
        ('not text', 5, 300), ('empty', '', 300))]


# ---------------- parity findings (one file each) ----------------
def _receipt_keys():
    """The deterministic keys of spec/vectors/generate-note-receipts.mjs (secretOf): its issuer, backer and holder."""
    def sec(label):
        return ((int(hashlib.sha256(f'valun-note-receipt/key/{label}/0'.encode()).hexdigest(), 16) % (vb.N - 1)) + 1).to_bytes(32, 'big')
    return {k: sec(k) for k in ('issuer', 'backer', 'holder')}


def dual_failure():
    """records guarantee(): backing.terms that BOTH name another tracker and denomination than the agreement's AND are
    not this network's: both problems reported (the network check is unconditional), the guarantee re-signed with the
    receipt generator's own backer and holder keys so nothing else fails."""
    nr = json.load(open(os.path.join(HERE, 'note-receipts.json'), encoding='utf-8'))
    r = copy.deepcopy(nr['receipts']['creditor_portable'])
    keys = _receipt_keys()
    t = r['backing']['terms']
    t['tracker_nft_id'] = 'not-a-tracker'
    t['denomination'] = 'usd'
    h = vc.terms_hash(t)
    r['backing']['terms_hash'] = h
    assert vb.public_key(keys['backer']).hex() == t['backer']['pubkey']
    assert vb.public_key(keys['holder']).hex() == t['creditor']['pubkey']
    r['backing']['offer_signature'] = sign_text(vc.statement('guarantee-offer', h), keys['backer'])
    r['backing']['accept_signature'] = sign_text(vc.statement('guarantee-accept', h), keys['holder'])
    return {'kind': 'receipt', 'name': 'guarantee terms that mismatch the agreement AND are not this network\'s',
            'credit': 'Wave 33 sweep (Bounty #3 follow-through, #9/#14): records guarantee() reports both problems',
            'args': {'receipt': r, 'now_ms': nr['now_ms']}}


def clock_types():
    """Never None among the clocks: None is no clock given, so both clients read the wall clock, and the answer (the
    statement's age) changes from one minute to the next and cannot be recorded."""
    nr = json.load(open(os.path.join(HERE, 'note-receipts.json'), encoding='utf-8'))
    return {'kind': 'receipt_clocks', 'name': 'now_ms / nowMs of every type that is no clock',
            'credit': 'Bounty #3 parity findings: invalid clock types, reported by @veriton-dev',
            'args': {'receipt': nr['receipts']['creditor_portable'],
                     'clocks': [True, [1], {'a': 1}, 'not-a-date', '2026-11-29T12:00:00Z', False, 1.5, nr['now_ms'],
                                float(nr['now_ms'])]}}


def sweep():
    """The Wave 33 verifier sweep's regressions (python/tests/test_parity_findings.py lists the findings)."""
    vp = json.load(open(os.path.join(HERE, 'verifier-parity.json'), encoding='utf-8'))
    nr = json.load(open(os.path.join(HERE, 'note-receipts.json'), encoding='utf-8'))
    w32 = json.load(open(os.path.join(HERE, 'wave32.json'), encoding='utf-8'))
    base = next(c for c in vp['cards'] if c['name'].startswith("RT-M1: the mandate's own key"))
    out = {}

    def card(name, title, mut, options=None):
        c, o = copy.deepcopy(base['card']), copy.deepcopy(base['options'] if options is None else options)
        mut(c, o)
        out[name] = {'kind': 'card', 'name': title, 'credit': 'Wave 33 verifier sweep', 'args': {'card': c, 'options': o}}

    card('card-step-balance-float', 'an AVL step balance written 0.0 is 0 (by value) in both',
         lambda c, o: c['anchor_proof']['edges'][0]['avl_proof']['steps'][0].__setitem__(
             'balance', float(c['anchor_proof']['edges'][0]['avl_proof']['steps'][0]['balance'])))

    def badsig(c, o):
        s = c['signed_mandate']['signatures']['grant']
        c['signed_mandate']['signatures']['grant'] = s[:-1] + ('0' if s[-1] != '0' else '1')
    card('card-signed-mandate-bad-signature', 'a signed mandate that fails: invalid_signed_mandate in both', badsig)
    card('card-signed-mandate-unit', "a card unit other than the signed mandate's: signed_mandate_mismatch in both",
         lambda c, o: c.__setitem__('unit', 'zzz'))
    card('card-version-2-unpinned', 'card version 2 with a signed mandate and no pinned key: invalid_card first',
         lambda c, o: c.__setitem__('card', 2), options={})

    def edge_order(c, o):
        e = c['anchor_proof']['edges'][0]
        e['direction'] = 'holds' if e['direction'] == 'owes' else 'owes'
        e['debt_key'] = '00' * 32
    card('card-edge-key-before-direction', 'a wrong debt key and direction: invalid_edge (the key first) in both', edge_order)

    def anchor_order(c, o):
        c['anchor_proof']['denomination'] = 'bad'
        o['expectedTrackerNft'] = 'ff' * 32
    card('card-tracker-before-denomination', 'a bad denomination and another expected tracker: tracker_mismatch in both',
         anchor_order)
    att = next(p for p in w32['card_attest']['packets'] if p['name'] == 'an attested card, unanchored')
    c = copy.deepcopy(att['card'])
    c['agent_attestation']['signed_at'] = '\U0001F600' * 21        # unsigned: 21 code points, 42 UTF-16 units
    out['card-signed-at-code-points'] = {
        'kind': 'card', 'name': 'agent_attestation.signed_at counted in code points (21 astral characters: kept)',
        'credit': 'Wave 33 verifier sweep', 'args': {'card': c, 'options': {}}}
    out['mandate-answer-field-order'] = {
        'kind': 'mandate_answer', 'name': 'answer_fields_not_checked in code point order', 'credit': 'Wave 33 verifier sweep',
        'args': {'text': json.dumps({'mandate': {}, '': 1, '\U0001F600': 1}, ensure_ascii=False)}}
    out['contract-version-float'] = {
        'kind': 'contract', 'name': 'transfer_version 4.0 is 4 (by value) in both', 'credit': 'Wave 33 verifier sweep',
        'args': {'info': {'tracker_build': 'valun-circulating-credit/4', 'transfer_version': 4.0, 'bound_note_version': 3,
                          'prior_ack': 'basis/prior-ack/1'}}}
    r = copy.deepcopy(nr['receipts']['creditor_portable'])
    r['origin']['agreement']['terms']['tracker_nft_id'] = 1
    if isinstance(r['origin'].get('issuance'), dict):
        r['origin']['issuance']['tracker_nft_id'] = 1.0
    out['receipt-issuance-tracker-float'] = {
        'kind': 'receipt', 'name': 'the issuance tracker 1.0 and the agreement tracker 1 are one JSON number',
        'credit': 'Wave 33 verifier sweep', 'args': {'receipt': r, 'now_ms': nr['now_ms']}}
    out['envelope-length-utf16'] = {
        'kind': 'envelope_parse', 'name': 'an envelope over the cap in UTF-16 units, not in code points',
        'credit': 'Wave 33 verifier sweep',
        'args': {'envelope': 'valun-private/1:' + '\U0001F600' * 40_000}}
    return out


def forum_cases():
    """Forum posts: a timestamp and a body number written as integral floats, read by value in both; a long bad key."""
    from valun import forum
    secret = secret_of('forum')
    signed = forum.sign_post('valun.forum', 'rfc', {'title': 'hello', 'm': 1}, secret, timestamp_ms=1_764_000_000_000)
    post = signed['payload']
    # sign_post draws a random nonce: re-signed over its statement with the deterministic one, so the files are the same
    # on every run (--check).
    post['sig'] = sign_text(signed['statement'], secret)
    out = {}
    p1 = copy.deepcopy(post)
    p1['timestamp_ms'] = 1_764_000_000_000.0
    out['forum-timestamp-float'] = {'kind': 'forum_post', 'name': 'timestamp_ms written 1764000000000.0 (by value)',
                                    'credit': 'Wave 33 verifier sweep', 'args': {'post': p1}}
    p2 = copy.deepcopy(post)
    p2['body']['m'] = 1.0
    out['forum-body-number-float'] = {'kind': 'forum_post', 'name': 'a body number written 1.0 (by value)',
                                      'credit': 'Wave 33 verifier sweep', 'args': {'post': p2}}
    p3 = copy.deepcopy(post)
    p3['body']['K' * 80 + 'é'] = 1
    out['forum-bad-key-words'] = {'kind': 'forum_post', 'name': "a long bad key named as the reference's short(k, 60)",
                                  'credit': 'Wave 33 verifier sweep', 'args': {'post': p3}}
    return out


# ---------------- write ----------------
def dumps(doc):
    return json.dumps(doc, indent=1, ensure_ascii=True) + '\n'


def build():
    cs, counter, _csig = counters()
    ps, presentment, _psig = presentments(counter)
    bs, bill, bsig = bills()
    cases = (credits() + statements() + cs + ps + protests(presentment) + bs + markers() + markdown(bill, bsig)
             + gate_cases() + md_codes())
    for c in cases:
        # Read back as the clients read the file (json.loads, JSON.parse): a 5.0 reaches the runner as the file gives it.
        c['expect'] = parity_runner.run_case(json.loads(json.dumps(c, ensure_ascii=True)))
    wave33 = {'about': 'Wave 33 (valun 0.8.21) cross-language vectors: spec/vectors/generate_wave33.py writes this file '
                       'from the Python client; parity_runner.py and parity_runner.mjs run each case; check_parity.py '
                       'fails on any difference.', 'now': NOW.isoformat().replace('+00:00', 'Z'),
              'parties': {k: {'id': p.id, 'pubkey': p.pubkey, 'handle': p.handle}
                          for k, p in (('issuer', ISSUER), ('holder', HOLDER), ('other', OTHER), ('backer', BACKER))},
              'cases': cases}
    files = {'wave33.json': dumps(wave33)}
    finds = {'receipt-guarantee-dual-failure': dual_failure(), 'receipt-invalid-clock-types': clock_types()}
    finds.update(sweep())
    finds.update(forum_cases())
    for name, doc in finds.items():
        # Read back as the clients read the file (json.loads, JSON.parse), so a 1.0 reaches the runner as a file gives it.
        doc['expect'] = parity_runner.run_case(json.loads(dumps(doc)))
        doc['generated_by'] = 'spec/vectors/generate_wave33.py'
        files[os.path.join('parity-findings', f'{name}.json')] = dumps(doc)
    return files


def main(argv=None):
    check = '--check' in (sys.argv[1:] if argv is None else argv)
    files = build()
    bad = []
    for rel, text in files.items():
        path = os.path.join(HERE, rel)
        if check:
            try:
                with open(path, encoding='utf-8', newline='') as f:
                    if f.read() != text:
                        bad.append(rel)
            except OSError:
                bad.append(rel)
        else:
            with open(path, 'w', encoding='utf-8', newline='\n') as f:
                f.write(text)
    if check:
        if bad:
            print('not what generate_wave33.py writes: ' + ', '.join(bad))
            return 1
        print(f'{len(files)} files are what generate_wave33.py writes')
        return 0
    print(f"wrote {', '.join(sorted(files))}")
    return 0


if __name__ == '__main__':
    sys.exit(main())
