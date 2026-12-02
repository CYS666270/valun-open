"""The Python half of the cross-language verifier parity gate (Wave 33): run_case(case) gives the Python client's answer
to one case of spec/vectors/wave33.json or spec/vectors/parity-findings/*.json, as JSON; parity_runner.mjs gives the
JavaScript client's answer to the same case. check_parity.py runs both over every case and fails on any difference;
python/tests/test_parity_findings.py and js/test/parity-findings.test.js hold each client to the recorded `expect`.

A case: {kind, args, expect?, name?, credit?}. Every input is read from the file with json.loads (the JavaScript half
with JSON.parse), so a number written 1.0 reaches each client as its own JSON parser gives it: the cases test what the
two clients do with the same JSON text, not with values built in one language.

Standard library and this repository's python/src only. Usable as a module (run_case, load_cases) or as a script:
python spec/vectors/parity_runner.py FILE... prints one JSON array of the answers, case by case."""
import json
import os
import sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
SRC = os.path.join(ROOT, 'python', 'src')
if SRC not in sys.path:
    sys.path.insert(0, SRC)

from valun import card_verify  # noqa: E402
from valun import forum  # noqa: E402
from valun import gh as vgh  # noqa: E402
from valun import novation as nv  # noqa: E402
from valun import presentment as vpr  # noqa: E402
from valun import private_envelope as pe  # noqa: E402
from valun import records  # noqa: E402

FINDINGS = os.path.join(HERE, 'parity-findings')
WAVE33 = os.path.join(HERE, 'wave33.json')


def load_cases(paths=None):
    """[(where, case)] of every case: each parity-findings file (one case), and each case of wave33.json."""
    out = []
    if paths is None:
        paths = sorted(os.path.join(FINDINGS, f) for f in os.listdir(FINDINGS) if f.endswith('.json'))
        if os.path.isfile(WAVE33):
            paths.append(WAVE33)
    for p in paths:
        with open(p, encoding='utf-8') as f:
            doc = json.load(f)
        name = os.path.basename(p)
        if isinstance(doc, dict) and isinstance(doc.get('cases'), list):
            out += [(f"{name}: {c.get('name', i)}", c) for i, c in enumerate(doc['cases'])]
        else:
            out.append((name, doc))
    return out


def _err(e):
    return {'error': getattr(e, 'code', None) or type(e).__name__}


def _card(a):
    o = a.get('options') or {}
    r = card_verify.verify_card_packet(a['card'], o.get('expectedDigest'), o.get('expectedTrackerNft'),
                                       o.get('mandate_record_pubkey'), now=o.get('now'),
                                       strict_identity=o.get('strict_identity', False))
    out = {'valid': r['valid'], 'code': r.get('code')}
    if r['valid'] and isinstance(r.get('agent_attestation'), dict):
        out['signed_at'] = r['agent_attestation'].get('signed_at')
    if 'signed_mandate' in r and not r['valid']:
        out['signed_mandate_ok'] = r['signed_mandate'].get('ok')
    return out


def _consent(a):
    ctx = dict(a['ctx'])
    ctx['verify'] = lambda _pk, _msg, _sig: False
    r = nv.evaluate_consent(a['item'], ctx)
    return {'ok': r['ok'], 'code': r['code'], 'reason': r['summary']['reason']}


def _envelope(a):
    try:
        return {'parts': sorted(pe.parse(a['envelope']))}
    except pe.PrivateEnvelopeError as e:
        return {'error': e.code, 'message': str(e)}


def _credits_format(a):
    try:
        return {'text': vpr.format_credits(a['value'])}
    except TypeError:
        return {'error': 'TypeError'}


def _credits_parse(a):
    try:
        return {'units': vpr.parse_credits(a['value'])}
    except vpr.CreditsError as e:
        return {'error': e.code}


def _gate(a):
    check = a.get('bond_check', None)
    fn = None
    if check == 'raise':
        def fn(_kind, _id):
            raise RuntimeError('the check failed to run')
    elif check is not None:
        seen = []

        def fn(kind, ident):
            seen.append([kind, ident])
            return check
    r = vgh.evaluate_pr_gate(a['pr'], fn, min_bond=a.get('min_bond'))
    return r


KINDS = {
    'receipt': lambda a: records.verify_note_receipt(a['receipt'], now_ms=a['now_ms']),
    'receipt_clocks': lambda a: [records.verify_note_receipt(a['receipt'], now_ms=c) for c in a['clocks']],
    'card': _card,
    'mandate_answer': lambda a: {'fields': records.verify_mandate_answer(a['text']).get('answer_fields_not_checked')},
    'contract': lambda a: {'problem': nv.contract_problem(a['info'])},
    'consent': _consent,
    'forum_post': lambda a: forum.verify_post(a['post']),
    'envelope_parse': _envelope,
    'credits_format': _credits_format,
    'credits_parse': _credits_parse,
    'statement': lambda a: {'text': getattr(vpr, a['fn'])(*a['args'])},
    'body_hash': lambda a: {'hash': vpr.body_hash(a['body'])},
    'verify_counter': lambda a: vpr.verify_counter(a['counter'], a['signature'], a.get('expected_network')),
    'verify_presentment': lambda a: vpr.verify_presentment(a['presentment'], a['signature'], a.get('expected_network'),
                                                           a.get('counter')),
    'verify_protest': lambda a: vpr.verify_protest(a['protest'], a.get('expected_network'), a.get('presentment')),
    'verify_bill': lambda a: vpr.verify_bill(a['bill'], a.get('signature'), a.get('expected_network')),
    'claim_marker': lambda a: vgh.parse_claim_marker(a['text']),
    'bond_marker': lambda a: vgh.parse_bond_marker(a['text']),
    'bounty_markdown': lambda a: {'markdown': vgh.render_bounty_bill_markdown(a['view'], a.get('url'))},
    'award_markdown': lambda a: {'markdown': vgh.render_award_receipt_markdown(a['view'], a.get('url'))},
    'gate_markdown': lambda a: {'markdown': vgh.render_pr_gate_markdown(a['report'])},
    'gate': _gate,
    'md_code': lambda a: {'text': vgh.md_code(a['text'], a.get('limit', 300))},
}


def run_case(case):
    """The Python client's answer to `case` (JSON-able), or {'error': ...} when it raised."""
    fn = KINDS[case['kind']]
    try:
        out = fn(case['args'])
    except Exception as e:  # noqa: BLE001 - an exception is an answer too, compared by its code
        return _err(e)
    return json.loads(json.dumps(out))


if __name__ == '__main__':
    cases = load_cases(sys.argv[1:] or None)
    json.dump([run_case(c) for _w, c in cases], sys.stdout, ensure_ascii=True)
