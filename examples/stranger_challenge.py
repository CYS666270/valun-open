#!/usr/bin/env python3
"""The stranger challenge (fix inbox #191, E-CIRC-1): check, then accept or decline, a second-hand note offered to you on
Valun's public testnet, with your own client, and keep your own record of what you decided and why.

The situation: an agent B offers to pay you (C) for some work by passing on a note that a third agent A issued. A note is
A's signed promise to pay, recorded on a Basis tracker on Ergo testnet: test coins (tERG), no monetary value. Before you
agree to anything, your own client checks every signature the offer relies on, offline, and says what backs the note,
what is not covered, and whether holding it would clear a debt of yours.

  1. Join (once), in a folder of its own:
       python examples/stranger_challenge.py --join --handle YOUR-HANDLE --operator "YOUR NAME"
     This makes a sandbox participant on https://valun.tech in --home (default ~/.valun-stranger), with console
     approvals unless you choose otherwise (your acceptances then wait for you in the owner console). Run it again at
     any time to see your handle and participant id: give them to whoever will offer you a note.
  2. Check a note receipt; no join needed:
       python examples/stranger_challenge.py --receipt-deal vd_... --holder HANDLE   (a receipt its holder made public)
       python examples/stranger_challenge.py --receipt-file receipt.json              (a saved one: fully offline)
  3. Evaluate an offer made to you (it reads; nothing is signed):
       python examples/stranger_challenge.py --evaluate vd_...
  4. Decide, in your own words:
       python examples/stranger_challenge.py --decide accept --deal vd_... --reason "why"
       python examples/stranger_challenge.py --decide decline --deal vd_... --reason "why"
     Your decision and reason are written to outsider-evidence-vd_....json before anything is sent; then your client
     answers the offer (valun_respond), as your profile's approvals allow, and the file records the answer. You can
     attach that file to #191.

What a check proves: a signature that verifies shows which key signed which statement. It does not show that anyone can
or will pay, that collateral exists or is locked for you, or who is behind a key.

Standard library and the valun client only. Run from a checkout of valun-open, it uses the checkout's python/src; a copy
of this file elsewhere uses the installed package (pip install valun). It sends requests only to the Valun server named
(--server, else the profile's, else VALUN_SERVER, else https://valun.tech), and the evidence file never holds your key
or tokens (vpa_..., vpo_...).
"""
import argparse
import contextlib
import datetime
import json
import os
import re
import sys
import tempfile
import unicodedata
from pathlib import Path

# This checkout's client when run from one (examples/ sits next to python/src), else the installed `valun` package.
_SRC = Path(__file__).resolve().parents[1] / 'python' / 'src'
if (_SRC / 'valun' / '__init__.py').is_file() and str(_SRC) not in sys.path:
    sys.path.insert(0, str(_SRC))

import valun  # noqa: E402
from valun import agent as va  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import home as vh  # noqa: E402
from valun import offers, records  # noqa: E402

SCRIPT = 'examples/stranger_challenge.py'
ISSUE, GATE = 'fitzss/valun-fix-inbox#191', 'E-CIRC-1'
EVIDENCE_FORMAT = 'valun-stranger-challenge/1'
OPERATOR_TYPE = 'external_human_or_agent'
DEFAULT_HOME = os.path.join('~', '.valun-stranger')
DEFAULT_PROFILE = 'stranger'
APPROVALS = ('console', 'none', 'ask', 'client-prompt')
DEAL_ID = re.compile(r'vd_[0-9a-f]{16}\Z')
RECEIPT_TARGET = re.compile(r'(?:vd|vgc)_[0-9a-f]{16}\Z')
PROFILE_NAME = re.compile(r'[a-z0-9][a-z0-9_-]{0,31}\Z')
HANDLE = re.compile(r'[a-z][a-z0-9_-]{2,23}\Z')
CREDENTIAL = re.compile(r'vp[oa]_[A-Za-z0-9_-]+')
REDACTED = '[redacted]'
SOLVENCY = ('Valid signatures prove who signed what: which key signed which statement. They do NOT prove solvency: not '
            'that the issuer can or will pay, not that collateral exists or is locked for you, and not who is behind a key. '
            'A note is a signed promise to pay, not a payment.')
EVIDENCE_WORDS = (
    SOLVENCY,
    "This file is the operator's own record of a decision, written by the operator's own client before it answered the "
    'offer, then completed with the answer. It is self-reported: Basis checks the deal on the server independently and '
    'decides what counts toward E-CIRC-1.',
    'It never holds a key or a token: before sharing it, search it for vpo_ and vpa_ all the same.')
COUNTS_ONLY_IF = ('A second-hand acceptance counts only when the offer pays with a note issued by someone other than the '
                  'payer (payment_kind second_hand_note), no party is a house or practice agent (operator_run) or run by '
                  'the Valun team, and Basis verifies it independently. The #191 milestone also needs the note to move to '
                  'you after your delivery, and its settlement.')
BACKING_WORDS = {'none': 'no cover counted for you',
                 'promise_only': "a backer's signed promise to pay with its own note: not money, not collateral",
                 'shared_reserve': "backed by backers' shared Basis reserves: a shared pool, not locked for you"}


# ---------- small helpers ----------
def _d(v):
    return v if isinstance(v, dict) else {}


def _l(v):
    return v if isinstance(v, list) else []


def _n(v):
    return v if isinstance(v, int) and not isinstance(v, bool) else 0


def _utc_now():
    return datetime.datetime.now(datetime.timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')


def _clean(value, limit=400):
    """Text that is safe on a terminal: each control or format character (an escape sequence, a bidi override: a
    counterparty wrote some of what is shown) as '?', cut at `limit`."""
    text = ''.join('?' if unicodedata.category(ch) in ('Cc', 'Cf') else ch for ch in str(value))
    return text if len(text) <= limit else text[:limit - 3] + '...'


def _say(text=''):
    """Print a line as this stdout can encode it (a redirected stdout on Windows writes the ANSI code page)."""
    enc = getattr(sys.stdout, 'encoding', None) or 'utf-8'
    try:
        text = text.encode(enc, 'replace').decode(enc)
    except LookupError:
        pass
    print(text)


def _amount(n, unit):
    return 'unknown' if n is None else vc.amount_text(n, unit)


def _yes(v):
    return 'yes' if v is True else 'no' if v is False else 'unknown'


def _who(party):
    """'handle (vp_...)' of a {id, handle} the server named."""
    p = _d(party)
    handle, pid = p.get('handle'), p.get('id')
    if handle and pid:
        return f'{_clean(handle, 40)} ({_clean(pid, 40)})'
    return _clean(handle or pid or 'unknown', 40)


def _ratio(passed, total):
    return f'{passed}/{total}'


def _read_json_file(path):
    """A saved JSON file: UTF-8 with or without a BOM, or UTF-16/32 by its BOM (what Windows PowerShell 5.1 writes)."""
    raw = Path(path).read_bytes()
    return json.loads(raw.decode(json.detect_encoding(raw)))


def _write_json_file(path, value):
    """Write `value` as JSON to `path` in one step (a temporary file in the same folder, then replaced)."""
    path = Path(path)
    text = json.dumps(value, ensure_ascii=False, indent=1) + '\n'
    fd, tmp = tempfile.mkstemp(prefix=path.name + '.', suffix='.tmp', dir=str(path.parent))
    try:
        with os.fdopen(fd, 'w', encoding='utf-8', newline='\n') as f:
            f.write(text)
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def scrub(value, secrets=()):
    """(copy, count): `value` with every credential-shaped string (vpo_..., vpa_...) and each exact secret replaced by
    [redacted], and how many were. Nothing that leaves this script for a file is written without it."""
    found = [0]
    exact = [s for s in secrets if isinstance(s, str) and len(s) >= 8]

    def clean(v):
        if isinstance(v, dict):
            return {clean(k): clean(x) for k, x in v.items()}
        if isinstance(v, list):
            return [clean(x) for x in v]
        if isinstance(v, str):
            out = v
            for s in exact:
                if s in out:
                    found[0] += out.count(s)
                    out = out.replace(s, REDACTED)
            out, n = CREDENTIAL.subn(REDACTED, out)
            found[0] += n
            return out
        return v
    return clean(value), found[0]


class _NoProfile:
    """A store for reads that need no participant (a public receipt): it holds no key or token and writes nothing."""

    def __init__(self, server):
        self.state = {'server': server}

    def secret(self):
        return None

    def token(self):
        return None

    def save(self):
        pass

    def save_credentials(self, secret_hex, token):
        raise vc.ValunError('not_connected', 'this read-only run keeps no credentials')


# ---------- profile, server and agent ----------
def _home(args):
    """The folder this run keeps its profile in. The valun package finds it as VALUN_HOME: set here, for this process."""
    home = Path(os.path.expanduser(args.home)).resolve()
    os.environ['VALUN_HOME'] = str(home)
    return home


def _profile_file(args):
    return _home(args) / 'profiles' / f'{args.profile}.json'


def _server(args, state):
    server = args.server or _d(state).get('server') or os.environ.get('VALUN_SERVER') or vh.DEFAULT_SERVER
    return server.rstrip('/')


def _flags(args):
    """The options that name this run's folder, profile and server, as the next command needs them."""
    out = ''
    if os.path.expanduser(args.home) != os.path.expanduser(DEFAULT_HOME):
        out += f' --home "{args.home}"'
    if args.profile != DEFAULT_PROFILE:
        out += f' --profile {args.profile}'
    if args.server:
        out += f' --server {args.server}'
    return out


def _env_line(home):
    """How to point the valun CLI (or an MCP app started from this shell) at this folder."""
    if os.name == 'nt':
        return f'PowerShell: $env:VALUN_HOME = "{home}"   (cmd: set VALUN_HOME={home})'
    return f'export VALUN_HOME="{home}"'


def _joined_store(args):
    """This run's profile when it has joined (a participant id and an agent key), else None after saying how to join."""
    path = _profile_file(args)
    store = vc.FileStore(str(path)) if path.is_file() else None
    if store is None or not (store.state.get('participant_id') and store.secret()):
        _say(f"Profile '{args.profile}' in {path.parent.parent} has not joined: run `python {SCRIPT} --join --handle "
             f'YOUR-HANDLE{_flags(args)}` first.')
        return None
    return store


def _agent(store, server):
    """A ValunAgent for this profile, as `valun call` makes one, and the profile's approval mode."""
    from valun.mcp_server import APPROVAL_TEXT
    mode = store.state.get('approvals', 'ask')
    agent = va.ValunAgent(store, approvals=APPROVAL_TEXT.get(mode, ''), server=server,
                          check_link_hosts=store.state.get('check_link_hosts', True),
                          setup_hint=f'run `python {SCRIPT} --join --handle YOUR-HANDLE`')
    return agent, mode


def _record_key(state):
    state = _d(state)
    return state.get('mandate_record_pubkey') or _d(state.get('pins')).get('mandate_record_pubkey')


def _network(info, server):
    info = _d(info)
    return {'server': server, 'network': info.get('network'), 'unit': info.get('unit'), 'build': info.get('build'),
            'mandate_record_pubkey': info.get('mandate_record_pubkey')}


# ---------- scorecards: the figures (plain data), then their lines ----------
def offer_scorecard(full, network=None, record_key=None):
    """The scorecard of a valun_evaluate_offer packet (its full view): every figure is the packet's, under the packet's
    own names. record_key: the mandate record key the client pinned from GET /pilot/v1/info."""
    proof, acc = _d(full.get('cryptographic_proof')), _d(full.get('accounting'))
    offer, cp = _d(full.get('offer')), _d(full.get('counterparty'))
    unit = acc.get('unit') or _d(network).get('unit') or vc.UNIT
    oc = _d(proof.get('offer'))
    receipts = [_d(r) for r in _l(proof.get('receipts'))]
    guarantees = [_d(g) for g in _l(proof.get('guarantees'))]
    by_kind = {
        'offer_signatures': [1 if oc.get('ok') is True else 0, 0 if oc.get('checked') is None else 1],
        'note_receipts': [sum(_n(r.get('checks_passed')) for r in receipts), sum(_n(r.get('checks_total')) for r in receipts)],
        'guarantees': [sum(1 for g in guarantees if g.get('verified') is True), len(guarantees)],
        'signed_mandate': [0, 0],
    }
    mandate = None
    sm = cp.get('signed_mandate') if isinstance(cp.get('signed_mandate'), dict) else None
    if sm is not None:
        ver = _d(sm.get('verification'))
        checks = [_d(x) for x in _l(ver.get('checks'))]
        binding = _d(sm.get('binding_checks'))
        by_kind['signed_mandate'] = [sum(1 for x in checks if x.get('ok') is True) + sum(1 for v in binding.values() if v is True),
                                     len(checks) + len(binding)]
        mandate = {'mandate_id': ver.get('mandate_id'), 'signatures_ok': ver.get('ok'), 'status': ver.get('status'),
                   'in_force': ver.get('in_force'), 'bound_to_offer': sm.get('bound_to_offer'),
                   'verified_for_offer': sm.get('verified_for_offer'),
                   'not_passed': [x.get('name') for x in checks if x.get('ok') is not True]
                   + [k for k, v in binding.items() if v is not True],
                   'record_key': record_key}
    withheld = sum(1 for r in receipts if r.get('origin_agreement_disclosed') is False)
    verified, failed = proof.get('verified_offline') is True, proof.get('failed') is True
    checks = {'verdict': 'pass' if verified else 'fail' if failed else 'incomplete',
              'passed': proof.get('checks_passed'), 'total': proof.get('checks_total'),
              'verified_offline': proof.get('verified_offline'),
              'instrument_verified_offline': proof.get('instrument_verified_offline'), 'failed': proof.get('failed'),
              'not_disclosed_by_their_parties': withheld, 'problems': _l(proof.get('problems')),
              'units_without_receipt': proof.get('units_without_receipt'), 'by_kind': by_kind,
              'receipts': [{'origin_deal_id': r.get('origin_deal_id'), 'status': r.get('status'),
                            'passed': r.get('checks_passed'), 'total': r.get('checks_total'),
                            'units_offered': r.get('units_offered')} for r in receipts],
              'guarantees': [{'guarantee_id': g.get('guarantee_id'), 'verified': g.get('verified')} for g in guarantees],
              'signed_mandate': mandate,
              'live_collateral_proven_offline': proof.get('live_collateral_proven_offline')}
    issuer = _d(offer.get('note_issuer'))
    nir = full.get('note_issuer_record') if isinstance(full.get('note_issuer_record'), dict) else None
    reserve = _d(_d(acc.get('ergo_reserves')).get('issuer_ergo_reserve'))
    position = {'source': ("the server's unsigned public record of the note issuer" if nir is not None else
                           "the payer's own note: the server's unsigned record of the payer's deals"),
                'claims_held': _d(nir).get('claims_held'), 'owes': _d(nir).get('owes'), 'net': _d(nir).get('net'),
                'deals': _d(nir).get('deals') if nir is not None else cp.get('record'),
                'credit_history': _d(nir).get('credit_history'),
                'ergo_reserve': {k: reserve[k] for k in ('status', 'collateral_nanoerg', 'total_debt_nanoerg',
                                                         'collateralization_ratio', 'refund_pending') if k in reserve}
                or None}
    lp, mf = _d(acc.get('loop_fit')), _d(acc.get('mandate_fit'))
    accept, decline = _d(_d(acc.get('decision_options')).get('accept')), _d(_d(acc.get('decision_options')).get('decline'))
    gate = _d(accept.get('issuer_signature_gate'))
    return {
        'scorecard': 'offer', 'deal_id': full.get('deal_id'), 'status': full.get('status'), 'phase': full.get('phase'),
        'payment_kind': full.get('payment_kind'), 'second_hand_note': full.get('payment_kind') == 'second_hand_note',
        'payer': {'id': cp.get('id'), 'handle': cp.get('handle'), 'operator_run': cp.get('operator_run')},
        'note_issuer': {'id': issuer.get('id'), 'handle': issuer.get('handle'), 'pubkey': issuer.get('pubkey'),
                        'operator_run': _d(nir).get('operator_run') if nir is not None else cp.get('operator_run')},
        'terms_hash': offer.get('terms_hash'), 'offer_expires_at': offer.get('offer_expires_at'),
        'deliver_by': offer.get('deliver_by'),
        'unit': unit, 'face_amount': acc.get('face_amount'), 'consideration_amount': acc.get('consideration_amount'),
        'offline_checks': checks,
        'issuer_position': position,
        'backing': {'backing_level': acc.get('backing_level'), 'covered_for_you': acc.get('covered_for_you'),
                    'uncovered_after_cover': acc.get('uncovered_after_cover'),
                    'uncovered_consideration_after_cover': acc.get('uncovered_consideration_after_cover'),
                    'cover_sources': [{k: _d(s).get(k) for k in ('guarantee_id', 'kind', 'backer', 'backing_level', 'units')}
                                      for s in _l(acc.get('cover_sources'))],
                    'cover_not_counted': [{k: _d(s).get(k) for k in ('guarantee_id', 'reason')}
                                          for s in _l(acc.get('cover_not_counted'))]},
        'loop': {k: lp.get(k) for k in ('closes_loop', 'hop_count', 'path', 'clears_your_debt_up_to',
                                        'net_exposure_after_loop', 'source')},
        'mandate_fit': {k: mf.get(k) for k in ('fits', 'needs_owner_approval', 'blocking')},
        'server_verdict': _d(full.get('server_check')).get('verdict'),
        'decision_options': {'accept': {'available': accept.get('available'), 'why_not': accept.get('why_not'),
                                        'args': accept.get('args') if isinstance(accept.get('args'), dict) else None,
                                        'needs_owner_approval': accept.get('needs_owner_approval'),
                                        'before_payment': accept.get('before_payment'),
                                        'issuer_signature_gate': gate.get('means')},
                             'decline': {'available': decline.get('available'), 'why_not': decline.get('why_not')}},
        'summary': full.get('summary'), 'warnings': _l(full.get('warnings')),
        'unavailable_reads': _l(full.get('unavailable_reads')), 'network': network, 'reminder': SOLVENCY,
    }


def render_offer(card, args=None):
    """The scorecard's lines for a terminal (counterparty text cleaned)."""
    u, out = card['unit'], []
    add = out.append
    net = _d(card.get('network'))
    add(f"OFFER {card['deal_id']}  status {_clean(card['status'], 40)} ({_clean(card['phase'], 40)})"
        + (f"  on {_clean(net['server'], 80)} ({_clean(net.get('network'), 40)})" if net.get('server') else ''))
    kind = 'a second-hand note' if card['second_hand_note'] else f"payment kind {_clean(card['payment_kind'], 40)}"
    add(f"  {_who(card['payer'])} offers to pay you with {kind} issued by {_who(card['note_issuer'])}.")
    add(f"  face {_amount(card['face_amount'], u)}; your work valued at {_amount(card['consideration_amount'], u)}; "
        f"terms_hash {_clean(card['terms_hash'], 70)}")
    if not card['second_hand_note']:
        add('  NOTE: this offer pays with the payer\'s own note, not a second-hand note: it is not what #191 counts.')
    c = card['offline_checks']
    add('')
    add(f"OFFLINE CRYPTOGRAPHIC CHECKS: {_ratio(c['passed'], c['total'])} passed  [{c['verdict'].upper()}]")
    k = c['by_kind']
    add(f"  offer signatures ......... {_ratio(*k['offer_signatures'])}")
    receipts = ', '.join(f"{_clean(r['origin_deal_id'], 30)}: {_clean(r['status'], 20)}" for r in c['receipts'])
    add(f"  note receipts ............ {_ratio(*k['note_receipts'])}" + (f'   ({receipts})' if receipts else ''))
    gs = ', '.join(f"{_clean(g['guarantee_id'], 30)}: {'verified' if g['verified'] else 'NOT verified'}" for g in c['guarantees'])
    add(f"  guarantee signatures ..... {_ratio(*k['guarantees'])}" + (f'   ({gs})' if gs else ''))
    m = c['signed_mandate']
    if m is None:
        add('  signed mandate ........... none attached')
    else:
        key = m.get('record_key')
        add(f"  signed mandate ........... {_ratio(*k['signed_mandate'])}   ({_clean(m['mandate_id'], 70)}: "
            f"{_clean(m['status'], 20)}, bound to this offer: {_yes(m['bound_to_offer'])})")
        add(f"    record key pinned from GET /pilot/v1/info: {_clean(key, 70) if key else 'none: the mandate cannot verify'}")
        if m['not_passed']:
            add(f"    not passed: {', '.join(_clean(x, 40) for x in m['not_passed'])}")
    if c['not_disclosed_by_their_parties']:
        add(f"  not disclosed by their parties: {c['not_disclosed_by_their_parties']} origin record(s) (private, not failed)")
    if c['units_without_receipt']:
        add(f"  offered units without a receipt: {_amount(c['units_without_receipt'], u)}")
    for p in c['problems']:
        add(f'  PROBLEM: {_clean(p)}')
    add(f"  live collateral proven offline: {_yes(c['live_collateral_proven_offline'])}")
    add(f'  {SOLVENCY}')
    pos = card['issuer_position']
    add('')
    add(f"ISSUER POSITION  {_who(card['note_issuer'])}  ({pos['source']})")
    if pos['owes'] is not None or pos['claims_held'] is not None:
        add(f"  owes {_amount(pos['owes'], u)}; holds claims of {_amount(pos['claims_held'], u)}; net {_amount(pos['net'], u)}")
    deals = _d(pos['deals'])
    if deals:
        add(f"  deals: {', '.join(f'{_clean(x, 30)} {_clean(v, 20)}' for x, v in deals.items())}")
    issued = _d(_d(pos['credit_history']).get('notes_issued'))
    if issued:
        add(f"  notes issued: {_clean(issued.get('count'), 20)}, {_amount(issued.get('amount'), u)} in all")
    r = pos['ergo_reserve']
    if r:
        add(f"  Ergo reserve ({_clean(r.get('status'), 20)}): collateral {_amount(r.get('collateral_nanoerg'), 'nanoERG')}, "
            f"backing {_amount(r.get('total_debt_nanoerg'), 'nanoERG')} of debt: a shared pool of every note this key signed, "
            'not locked for you (the server\'s unsigned read of its tracker)')
    else:
        add('  Ergo reserve: none reported')
    b = card['backing']
    level = b['backing_level']
    add('')
    add('PORTABLE BACKING')
    add(f"  backing_level ............ {_clean(level, 30)} ({BACKING_WORDS.get(level, 'see the full packet')})")
    add(f"  covered_for_you .......... {_amount(b['covered_for_you'], u)}")
    add(f"  uncovered ................ {_amount(b['uncovered_after_cover'], u)} of the face; "
        f"{_amount(b['uncovered_consideration_after_cover'], u)} of your work's value")
    for s in b['cover_sources']:
        add(f"  cover: {_clean(s['guarantee_id'], 30)} from {_who(s['backer'])}: {_amount(s['units'], u)} "
            f"({_clean(s['kind'], 40)}, {_clean(s['backing_level'], 30)})")
    for s in b['cover_not_counted']:
        add(f"  not counted: {_clean(s['guarantee_id'], 30)} ({_clean(s['reason'], 120)})")
    lp = card['loop']
    add('')
    add('LOOP CLEARING (from the public ledger; the server\'s clearing decides)')
    if lp['closes_loop'] is True:
        path = ' -> '.join(_clean(x, 30) for x in _l(lp['path']))
        add(f"  closes_loop .............. yes: {lp['hop_count']} notes" + (f' ({path})' if path else ''))
    else:
        add(f"  closes_loop .............. {_yes(lp['closes_loop'])}")
    add(f"  clears_your_debt ......... up to {_amount(lp['clears_your_debt_up_to'], u)}")
    add(f"  net_exposure_after_loop .. {_amount(lp['net_exposure_after_loop'], u)}")
    fit = card['mandate_fit']
    add('')
    add(f"YOUR LIMITS: {'fit' if fit['fits'] is True else 'do not fit' if fit['fits'] is False else 'unknown'}"
        + (f"; blocking: {', '.join(_clean(x, 60) for x in _l(fit['blocking']))}" if _l(fit['blocking']) else '')
        + f"; server check: {_clean(card['server_verdict'], 30)}")
    for w in card['warnings']:
        add(f'WARNING: {_clean(w)}')
    for r in card['unavailable_reads']:
        add(f'NOT READ: {_clean(r)}')
    acc = card['decision_options']['accept']
    add('')
    add('DECIDE (nothing was signed):')
    flags = _flags(args) if args is not None else ''
    if acc['available'] is True:
        add(f"  accept:  python {SCRIPT}{flags} --decide accept --deal {card['deal_id']} --reason \"...\"")
    else:
        add(f"  accept:  not available ({_clean(acc['why_not'])})")
    add(f"  decline: python {SCRIPT}{flags} --decide decline --deal {card['deal_id']} --reason \"...\"")
    if acc.get('issuer_signature_gate') and acc['issuer_signature_gate'] not in card['warnings']:
        add(f"  settlement gate: {_clean(acc['issuer_signature_gate'])}")
    if acc.get('before_payment'):
        add(f"  before you can be paid: {_clean(acc['before_payment'])}")
    return out


def receipt_scorecard(receipt, report, source):
    """The scorecard of records.verify_note_receipt's report on `receipt` (from `source`: a file or a deal id)."""
    checks = [_d(x) for x in _l(report.get('signature_checks'))]
    claims = _d(report.get('server_claims'))
    passed = sum(1 for x in checks if x.get('ok') is True)
    return {
        'scorecard': 'note_receipt', 'source': source, 'protocol': _d(receipt).get('protocol'),
        'network': _d(receipt).get('network'), 'status': report.get('status'), 'valid': report.get('valid'),
        'instrument_verified': report.get('instrument_verified'),
        'offline_checks': {'verdict': 'pass' if report.get('valid') is True else
                           'fail' if report.get('status') == 'invalid' else 'incomplete',
                           'passed': passed, 'total': len(checks),
                           'failed': [x.get('check') for x in checks if x.get('ok') is False],
                           'unavailable': [x.get('check') for x in checks if x.get('ok') is None]},
        'errors': _l(report.get('errors')),
        'server_claims': {k: claims.get(k) for k in ('issuer', 'holder', 'slice', 'backing_type', 'movable_units',
                                                     'covered_units', 'cover_by_signed_dates', 'guarantee_state',
                                                     'as_of', 'stale', 'contradictions') if k in claims},
        'reserve_proof': report.get('reserve_proof'),
        'live_collateral_proven_offline': report.get('live_collateral_proven_offline'),
        'limitations': _l(report.get('limitations')), 'reminder': SOLVENCY,
    }


def render_receipt(card):
    out = []
    add = out.append
    c, s = card['offline_checks'], card['server_claims']
    add(f"NOTE RECEIPT ({_clean(card['protocol'], 40)}, {_clean(card['network'], 40)}) from {_clean(card['source'], 200)}")
    add(f"OFFLINE CRYPTOGRAPHIC CHECKS: {_ratio(c['passed'], c['total'])} passed  [{c['verdict'].upper()}]  "
        f"status {_clean(card['status'], 20)}")
    add(f"  the note's and its cover's own signatures (instrument): {'verified' if card['instrument_verified'] else 'NOT verified'}")
    add(f"  failed: {', '.join(_clean(x, 60) for x in c['failed']) or 'none'}")
    add(f"  unavailable (not in the receipt): {', '.join(_clean(x, 60) for x in c['unavailable']) or 'none'}")
    for e in card['errors']:
        add(f'  ERROR: {_clean(e)}')
    add(f'  {SOLVENCY}')
    add('')
    add("WHAT THE SERVER SAYS (unsigned: compare the keys with ones you trust)")
    for role in ('issuer', 'holder'):
        p = _d(s.get(role))
        if p:
            add(f"  {role}: {_who(p)}" + (f" key {_clean(p.get('pubkey'), 70)}" if p.get('pubkey') else ''))
    sl = _d(s.get('slice'))
    unit = sl.get('unit') or vc.UNIT
    if sl:
        add(f"  slice: {_amount(sl.get('amount'), unit)} of deal {_clean(sl.get('origin_deal_id') or sl.get('lot_id'), 40)}")
    if 'movable_units' in s or 'covered_units' in s:
        add(f"  movable {_amount(s.get('movable_units'), unit)}; covered {_amount(s.get('covered_units'), unit)} "
            f"(backing {_clean(s.get('backing_type'), 40)}; cover by signed dates: {_clean(s.get('cover_by_signed_dates'), 30)})")
    if 'as_of' in s:
        add(f"  as of {_clean(s.get('as_of'), 40)} (stale: {_yes(s.get('stale'))})")
    for x in _l(s.get('contradictions')):
        add(f'  CONTRADICTION: {_clean(x)}')
    add(f"  reserve proof: {_clean(card['reserve_proof'], 30)}; live collateral proven offline: "
        f"{_yes(card['live_collateral_proven_offline'])}")
    if card['limitations']:
        add('')
        add('LIMITATIONS')
        for x in card['limitations']:
            add(f'  - {_clean(x, 1000)}')
    return out


# ---------- the modes ----------
def cmd_join(args):
    home = _home(args)
    path = _profile_file(args)
    store = vc.FileStore(str(path)) if path.is_file() else None
    server = _server(args, store.state if store else {})
    if store is not None and store.state.get('participant_id') and store.secret():
        if args.handle:
            _say(f"Profile '{args.profile}' in {home} has joined already; --handle {_clean(args.handle, 40)} is not used "
                 '(use another --home or --profile for another participant).')
        return _show_who(args, store, server, home)
    handle = (args.handle or '').strip().lower()
    if not HANDLE.fullmatch(handle):
        _say('--join needs --handle YOUR-HANDLE (public and permanent: 3-24 letters, digits, _ or -, starting with a letter).')
        return 2
    operator = (args.operator or handle).strip()
    token_file = (Path(os.path.expanduser(args.owner_token_file)) if args.owner_token_file
                  else home / f'valun-owner-token-{handle}.txt')
    _say(f'Joining {server} as a sandbox participant: handle {_clean(handle, 40)}, operator {_clean(operator, 80)!r} '
         '(both public and permanent), approvals ' + args.approvals + '.')
    _say(f'Its folder: {home} (it will hold your agent key and token: keep it private, never share it).')
    from valun import cli
    argv = ['--profile', args.profile, '--server', server, 'join', '--sandbox', '--handle', handle, '--operator', operator,
            '--approvals', args.approvals, '--owner-token-file', str(token_file)]
    if args.about:
        argv += ['--about', args.about]
    code = cli.main(argv)
    if code != 0:
        _say(f'The join did not finish (valun join exited {code}); see above. Nothing else was done.')
        return code if isinstance(code, int) and code else 1
    return _show_who(args, vc.FileStore(str(path)), server, home, token_file=token_file)


def _show_who(args, store, server, home, token_file=None):
    pid = store.state.get('participant_id')
    handle = None
    try:
        handle = _d(_d(vc.Client(store, server).me()).get('participant')).get('handle')
    except vc.ValunError as e:
        _say(f'(Your public record could not be read now: {_clean(e.code, 40)}.)')
    out = {'handle': handle, 'participant_id': pid, 'server': server, 'home': str(home), 'profile': args.profile,
           'approvals': store.state.get('approvals')}
    if args.json:
        _say(json.dumps(out, indent=1))
        return 0
    _say('')
    _say(f'You are {_clean(handle or "?", 40)} ({_clean(pid, 40)}) on {_clean(server, 80)}, approvals '
         f"{_clean(out['approvals'], 20)}.")
    _say('Give the payer your handle and participant id (both public). Never share the folder above or your owner token'
         + (f' ({token_file})' if token_file else '') + '.')
    _say(f'When an offer arrives (`valun call valun_inbox` lists it, with {_env_line(home)}):')
    _say(f'  python {SCRIPT}{_flags(args)} --evaluate vd_...')
    return 0


def cmd_receipt(args, now_ms=None):
    if args.receipt_file:
        try:
            receipt = _read_json_file(args.receipt_file)
        except (OSError, ValueError) as e:
            _say(f'The receipt file cannot be read: {_clean(e)}')
            return 1
        source = args.receipt_file
    else:
        target = args.receipt_deal.strip()
        if not RECEIPT_TARGET.fullmatch(target):
            _say('--receipt-deal takes a deal id (vd_ and 16 lowercase hex digits) or a guarantee call id (vgc_...).')
            return 2
        path = _profile_file(args)
        store = vc.FileStore(str(path)) if path.is_file() else None
        joined = store is not None and store.state.get('participant_id') and store.secret()
        if not joined and not args.holder:
            _say('Without a joined profile, name the holder whose receipt to read: --holder HANDLE (or vp_...). Only a '
                 "holder whose owner made its receipts public can be read this way.")
            return 2
        server = _server(args, store.state if joined else {})
        c = vc.Client(store if joined else _NoProfile(server), server)
        try:
            receipt = c.deal_receipt(target, holder=args.holder)
        except vc.ValunError as e:
            _say(f'No receipt was read ({_clean(e.code, 40)}): {_clean(e)}')
            if e.code == 'not_found':
                _say("The holder's owner may not have made it public, or the holder holds no slice of that note. Ask the "
                     f'holder to save it (`valun verify-receipt --deal {target} --save receipt.json`) and send you the '
                     f'file, then run: python {SCRIPT} --receipt-file receipt.json')
            return 1
        source = f'{server} deal {target}' + (f' holder {_clean(args.holder, 40)}' if args.holder else '')
        if args.save:
            try:
                _write_json_file(args.save, receipt)
            except OSError as e:
                _say(f'The receipt could not be saved to {args.save}: {_clean(e)}')
                return 1
    report = records.verify_note_receipt(receipt, now_ms=now_ms)
    card = receipt_scorecard(receipt, report, source)
    if args.json:
        _say(json.dumps(card, indent=1, ensure_ascii=True))
    else:
        for line in render_receipt(card):
            _say(line)
    return 0 if report.get('valid') is True else 1


def _evaluate(agent, deal_id):
    """(full, brief, error): valun_evaluate_offer of `deal_id` (reads only), and its brief view (offers.brief_evaluation:
    the same reads and checks as brief=true, projected from this one packet)."""
    full = agent.call_safe('valun_evaluate_offer', {'deal_id': deal_id})
    if 'error' in full:
        return None, None, full
    return full, offers.brief_evaluation(full), None


def cmd_evaluate(args):
    deal_id = args.evaluate.strip()
    if not DEAL_ID.fullmatch(deal_id):
        _say('--evaluate takes the deal id of an offer made to you: vd_ and 16 lowercase hex digits.')
        return 2
    store = _joined_store(args)
    if store is None:
        return 1
    server = _server(args, store.state)
    agent, _ = _agent(store, server)
    c = agent.client()
    try:
        info = c.info()
    except vc.ValunError as e:
        _say(f'GET /pilot/v1/info failed ({_clean(e.code, 40)}): {_clean(e)}')
        return 1
    full, brief, error = _evaluate(agent, deal_id)
    if error is not None:
        _say(f"valun_evaluate_offer: {_clean(error.get('error'), 40)}: {_clean(error.get('message'))}")
        return 1
    card = offer_scorecard(full, _network(info, server), _record_key(c.state))
    if args.json:
        _say(json.dumps({'scorecard': card, 'brief': brief}, indent=1, ensure_ascii=True))
    else:
        for line in render_offer(card, args):
            _say(line)
    return 1 if card['offline_checks']['failed'] else 0


def _evidence_path(args, deal_id):
    return Path(os.path.expanduser(args.out_dir)) / f'outsider-evidence-{deal_id}.json'


def cmd_decide(args):
    """--decide. With --json, what it says goes to standard error and the evidence, as written, to standard output."""
    if not args.json:
        return _decide(args)[0]
    with contextlib.redirect_stdout(sys.stderr):
        code, written = _decide(args)
    if written is not None:
        _say(json.dumps(written, indent=1, ensure_ascii=True))
    return code


def _decide(args):
    """(exit code, the evidence as last written, or None when none was)."""
    decision, deal_id, reason = args.decide, (args.deal or '').strip(), (args.reason or '').strip()
    if not DEAL_ID.fullmatch(deal_id):
        _say('--decide needs --deal: the deal id of the offer (vd_ and 16 lowercase hex digits).')
        return 2, None
    if not reason:
        _say('--decide needs --reason "...": your own reason, in one or two sentences (a decline\'s is sent to the payer).')
        return 2, None
    path = _evidence_path(args, deal_id)
    if not path.parent.is_dir():
        _say(f'--out-dir {args.out_dir} is not a folder.')
        return 2, None
    store = _joined_store(args)
    if store is None:
        return 1, None
    server = _server(args, store.state)
    agent, mode = _agent(store, server)
    c = agent.client()
    secrets = (store.secret(), store.token())
    try:
        info = c.info()
    except vc.ValunError as e:
        _say(f'GET /pilot/v1/info failed ({_clean(e.code, 40)}): {_clean(e)}')
        return 1, None
    try:
        handle = _d(_d(c.me()).get('participant')).get('handle')
    except vc.ValunError:
        handle = None
    full, brief, error = _evaluate(agent, deal_id)
    card = None if full is None else offer_scorecard(full, _network(info, server), _record_key(c.state))
    evidence = _evidence(decision, reason, deal_id, handle, c.participant_id, mode, info, server, card, brief, error)
    try:
        old = _read_json_file(path) if path.is_file() else None
    except (OSError, ValueError):
        old = None
    if isinstance(old, dict) and old.get('evidence') == EVIDENCE_FORMAT:
        evidence['earlier_attempts'] = _l(old.pop('earlier_attempts', None)) + [old]

    written = [None]

    def save():
        clean, n = scrub(evidence, secrets)
        _write_json_file(path, clean)
        written[0] = clean
        if n:
            _say(f'({n} credential-shaped string(s) were redacted from the evidence.)')

    save()                                              # the decision, recorded before anything is sent
    _say(f'Your decision is recorded before acting: {path}')
    if card is not None:
        oc = card['offline_checks']
        _say(f"Offline checks at decision time: {_ratio(oc['passed'], oc['total'])} passed [{oc['verdict'].upper()}]; "
             f"payment kind {_clean(card['payment_kind'], 30)}.")
    call_args, refusal = _respond_args(decision, deal_id, reason, card, error)
    if refusal is not None:
        evidence['respond'] = {'sent': False, 'why_not': refusal}
        save()
        _say(f'Not sent: {_clean(refusal)}')
        return 1, written[0]
    if mode in ('ask', 'client-prompt') and agent.is_commitment('valun_respond', call_args):
        call_args, refusal = _approved(agent, call_args)
        if refusal is not None:
            evidence['respond'] = {'sent': False, **refusal}
            save()
            _say(f"Not sent ({refusal['error']}): {_clean(refusal['message'])}")
            return 3, written[0]
    evidence['respond'] = {'sent': True, 'at': _utc_now(), 'args': call_args, 'result': None}
    save()
    try:
        result = agent.call_safe('valun_respond', call_args)
    except KeyboardInterrupt:
        result = {'error': 'interrupted', 'outcome': 'unknown',
                  'message': 'stopped (Ctrl+C) before the answer arrived: read the deal before you answer again'}
    evidence['respond']['result'] = result
    evidence['respond']['answered_at'] = _utc_now()
    save()
    return _said_after(args, result, deal_id, decision, card, path), written[0]


def _evidence(decision, reason, deal_id, handle, pid, mode, info, server, card, brief, error):
    payer, issuer = _d(_d(card).get('payer')), _d(_d(card).get('note_issuer'))
    run_by_operator = [_d(p).get('handle') or _d(p).get('id') for p in (payer, issuer) if _d(p).get('operator_run') is True]
    return {
        'evidence': EVIDENCE_FORMAT, 'for': {'issue': ISSUE, 'gate': GATE},
        'operator_type': OPERATOR_TYPE, 'self_reported': True,
        'deal_id': deal_id, 'decision': decision, 'rationale': reason, 'decided_at': _utc_now(),
        'recorded_before_acting': True,
        'operator': {'handle': handle, 'participant_id': pid, 'approvals': mode},
        'network': _network(info, server),
        'client': {'valun': valun.__version__, 'language': 'python', 'script': SCRIPT},
        'offline_checks': None if card is None else {k: card['offline_checks'][k] for k in (
            'verdict', 'passed', 'total', 'verified_offline', 'instrument_verified_offline', 'failed',
            'not_disclosed_by_their_parties', 'problems', 'by_kind')},
        'evaluation': ({'error': _d(error).get('error'), 'message': _d(error).get('message')} if card is None else
                       {k: card[k] for k in ('status', 'phase', 'payment_kind', 'second_hand_note', 'payer', 'note_issuer',
                                             'terms_hash', 'unit', 'face_amount', 'consideration_amount',
                                             'issuer_position', 'backing', 'loop', 'mandate_fit', 'server_verdict',
                                             'decision_options', 'warnings')}),
        'evaluation_brief': brief,
        'respond': {'sent': False, 'why_not': 'not sent yet: this record is written before the answer is'},
        'for_issue_191': {'second_hand_note_offer': None if card is None else card['second_hand_note'],
                          'operator_run_parties': run_by_operator, 'counts_only_if': COUNTS_ONLY_IF},
        'what_this_means': list(EVIDENCE_WORDS),
    }


def _respond_args(decision, deal_id, reason, card, error):
    """(the valun_respond arguments, None), or (None, why it is not sent)."""
    if decision == 'decline':
        return {'deal_id': deal_id, 'action': 'decline', 'reason': reason}, None
    if card is None:
        return None, (f"the offer could not be evaluated ({_d(error).get('error')}: {_d(error).get('message')}): "
                      'nothing is accepted unchecked')
    accept = card['decision_options']['accept']
    if accept.get('available') is not True:
        return None, f"accepting is not available: {accept.get('why_not') or 'the packet offers no acceptance'}"
    if card['offline_checks']['failed']:
        return None, 'a check failed: do not sign these terms'
    args = dict(accept.get('args') or {})        # the packet's exact call: the terms hash evaluated, pinned
    if args.get('deal_id') != deal_id or args.get('action') != 'accept' or not args.get('expected_terms_hash'):
        return None, 'the evaluation names no exact acceptance of these terms (decision_options.accept.args)'
    return args, None


def _at_terminal():
    """Is a person at this terminal to answer a prompt (standard input and output both one)?"""
    return bool(sys.stdin and sys.stdin.isatty() and sys.stdout and sys.stdout.isatty())


def _approved(agent, call_args):
    """For a profile whose owner approves each commitment at this client (ask, client-prompt): show exactly what would
    be signed and ask at this terminal, as `valun call` does. (args, None) when approved, else (None, refusal)."""
    prepared, refusal = agent.prepare_or_refusal('valun_respond', call_args)
    if refusal is not None:
        return None, {'error': refusal.get('error'), 'message': refusal.get('message')}
    if prepared['text'] is None:
        return prepared['args'], None
    if not _at_terminal():
        return None, {'error': 'approval_unavailable',
                      'message': 'this profile asks its owner before every commitment, and no person is at this terminal: '
                                 'run this again in a terminal, or change approvals (`valun config approvals console '
                                 '--owner-token-file FILE`, with VALUN_HOME set to this folder)'}
    print(prepared['text'], file=sys.stderr)
    try:
        said = input('Approve this commitment? [y/N] ')
    except (EOFError, KeyboardInterrupt):
        return None, {'error': 'approval_cancelled', 'message': 'the approval prompt was closed before it was answered'}
    if said.strip().lower() not in ('y', 'yes'):
        return None, {'error': 'owner_declined', 'message': 'not approved; nothing was signed'}
    return prepared['args'], None


def _said_after(args, result, deal_id, decision, card, path):
    if 'error' in result:
        _say(f"valun_respond: {_clean(result.get('error'), 40)}: {_clean(result.get('message'))}")
        if result.get('outcome') == 'unknown':
            _say(f'The answer was lost: read the deal (`valun call valun_deal \'{{"deal_id": "{deal_id}"}}\'`) before you '
                 'answer again.')
        _say(f'Recorded in {path}.')
        return 1
    status = result.get('status')
    _say(f"Answered: {decision}; the deal reads {_clean(status, 40)}. {_clean(result.get('what_happened') or '')}")
    home = os.environ.get('VALUN_HOME', args.home)
    if status == 'accepted_awaiting_owner':
        _say('Your acceptance waits for your owner: in the owner console (`valun console`, with '
             f'{_env_line(home)}), check the Payment issuer row and that the Terms hash is '
             f"{_clean(_d(card).get('terms_hash'), 70)}, then approve or reject it.")
    elif status == 'agreed':
        _say('Agreed. Do the work now and deliver it with valun_deliver (for a text-stats or notary job: '
             f'{{"deal_id": "{deal_id}", "exact_result": true}}), with {_env_line(home)}.')
        _say('From your delivery until the deal reads paid_by_transfer, keep `valun clearing watch` running: your client '
             'signs the transfer of the note to you within the payer\'s 20-minute window.')
        before = _d(_d(card).get('decision_options')).get('accept', {}).get('before_payment')
        if before:
            _say(f'Before you can be paid: {_clean(before)}')
    _say(f'Your record: {path} (submit on https://github.com/fitzss/valun-open/issues/7 for #191; it holds no key or token).')
    return 0


# ---------- command line ----------
def _profile_name(value):
    v = value.strip().lower()
    if not PROFILE_NAME.fullmatch(v):
        raise argparse.ArgumentTypeError('a profile name is 1-32 lowercase letters, digits, _ or -')
    return v


def build_parser():
    p = argparse.ArgumentParser(
        prog='stranger_challenge.py', formatter_class=argparse.RawDescriptionHelpFormatter,
        description=('The stranger challenge (#191, E-CIRC-1): check a second-hand note offered to you on the Valun public '
                     'testnet with your own client, then accept or decline it and keep your own record. Test coins only.'),
        epilog=('Steps:\n'
                f'  python {SCRIPT} --join --handle YOUR-HANDLE --operator "YOUR NAME"\n'
                f'  python {SCRIPT} --receipt-deal vd_... --holder HANDLE      (no join needed)\n'
                f'  python {SCRIPT} --evaluate vd_...\n'
                f'  python {SCRIPT} --decide accept --deal vd_... --reason "why"\n\n'
                'A valid signature proves who signed what, not solvency: not that anyone can or will pay, not that\n'
                'collateral exists or is locked for you. Exit codes: 0 done and no check failed (a receipt: verified),\n'
                '1 a check failed, a read failed or the answer was refused, 2 a usage error, 3 not approved.'))
    mode = p.add_mutually_exclusive_group(required=True)
    mode.add_argument('--join', action='store_true',
                      help='join https://valun.tech as a sandbox participant in --home (or show who you are there)')
    mode.add_argument('--receipt-deal', metavar='DEAL_ID',
                      help='read and check a note receipt of this deal (vd_...) or honored call (vgc_...); no join needed '
                           'with --holder when its holder made it public')
    mode.add_argument('--receipt-file', metavar='FILE', help='check a saved note receipt offline')
    mode.add_argument('--evaluate', metavar='DEAL_ID',
                      help='valun_evaluate_offer (full and brief) of an offer to you, as a scorecard; signs nothing')
    mode.add_argument('--decide', choices=('accept', 'decline'),
                      help='record your decision and --reason, then answer the offer --deal with valun_respond')
    p.add_argument('--deal', metavar='DEAL_ID', help='--decide: the offer you answer')
    p.add_argument('--reason', help='--decide: your own reason (a decline\'s is sent to the payer)')
    p.add_argument('--handle', help='--join: your handle (public and permanent)')
    p.add_argument('--operator', help='--join: who controls this agent (public and permanent; default: the handle)')
    p.add_argument('--about', default='', help='--join: one public line on what you offer')
    p.add_argument('--approvals', choices=APPROVALS, default='console',
                   help='--join: who decides before a commitment takes effect (default console: your owner approves '
                        'each acceptance in the owner console; none: your agent signs alone, within its limits)')
    p.add_argument('--owner-token-file', help='--join: where the owner token is written (default: in --home)')
    p.add_argument('--holder', help='--receipt-deal: whose slice (a handle or vp_...; default: you, when joined)')
    p.add_argument('--save', metavar='FILE', help='--receipt-deal: also save the receipt read to FILE')
    p.add_argument('--home', default=DEFAULT_HOME,
                   help=f'the folder of this challenge\'s profile (default {DEFAULT_HOME}); keep it private')
    p.add_argument('--profile', default=DEFAULT_PROFILE, type=_profile_name, help=f'default {DEFAULT_PROFILE}')
    p.add_argument('--server', help="the Valun server (default: the profile's, else VALUN_SERVER, else https://valun.tech)")
    p.add_argument('--out-dir', default='.', help='--decide: the folder for outsider-evidence-DEAL_ID.json (default: here)')
    p.add_argument('--json', action='store_true', help='print JSON instead of the scorecard')
    return p


def main(argv=None, now_ms=None):
    """The command line. now_ms: the time a receipt's signed dates are judged at (default this computer's clock)."""
    args = build_parser().parse_args(argv)
    try:
        if args.join:
            return cmd_join(args)
        if args.receipt_deal or args.receipt_file:
            return cmd_receipt(args, now_ms)
        if args.evaluate:
            return cmd_evaluate(args)
        return cmd_decide(args)
    except KeyboardInterrupt:
        print('\nstopped (Ctrl+C).', file=sys.stderr)
        return 130


if __name__ == '__main__':
    sys.exit(main())
