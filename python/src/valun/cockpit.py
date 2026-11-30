"""`valun cockpit`: the owner's desk for what their agent commits to, served on this machine only (127.0.0.1).

It shows what waits for the owner, each item with its amounts and a check, run here with this machine's valun, that the
agent's key signed exactly what is shown; the notes this agent holds and owes, each signature checked here (held notes
also as note receipts, valun.verify_note_receipt); and the owner mandate, with one switch that pauses issuance.

Who can use it. A one-time link (/launch/<nonce>) signs one browser in: it sets the session secret as an HttpOnly,
SameSite=Strict cookie and hands the page a second secret (the page key) in the redirect's fragment, which a browser
never sends to a server. Cookies are not scoped to a port, so another server on 127.0.0.1 receives the cookie when the
browser visits it; it never receives the page key, and every /api request needs both. A request whose Host is not
127.0.0.1:<port> (a name rebound to this machine) gets 403, and a write also needs this origin as its Origin and
X-Valun-Cockpit: 1, which a page of another site cannot send without a preflight this server never grants.

Where secrets go. The owner token is read from its file once and kept in memory; it goes only in the Authorization
header of requests to this profile's own server, through Client.request (no redirect followed, no plain http to another
machine, no other server than the profile's). The agent key is used only to derive its public key. Every answer and
line this module writes is scrubbed of the token and the profile's secrets first, whatever the server echoes back. The
profile is only read, and no consent role is declared or withdrawn (no X-Valun-Features header).
"""
import hmac
import json
import os
import re
import secrets
import socket
import socketserver
import sys
import threading
import time
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

from . import basis as vb
from . import client as vc
from . import cockpit_page
from . import novation as nv
from . import records
from .agent import guarantee_note_scope_caveat
from .home import _PROFILE_RE, home_dir

LOOPBACK = '127.0.0.1'
STATE_PROTOCOL = 'valun-cockpit-state/1'
READ_ONLY = 'Read-only mode: pass --owner-token-file to approve/reject'
MAX_BODY = 16 * 1024
NOTE_MAX = 300                  # the server keeps at most this much of an owner's comment (decideApproval)
RECEIPT_TTL_S = 120
MAX_RECEIPTS = 40               # held-note receipts read per state (newest deals first)
DELIVERY_SHOWN = 20_000         # characters of a delivery the page shows; its hash is checked over all of it
LOOP_MAX_EDGES = 6
_APPROVAL_ID = re.compile(r'va_[0-9a-f]{12}')
_DEAL_ID = re.compile(r'vd_[0-9a-f]{16}')
_PID = re.compile(r'vp_[0-9a-f]{12}')
_HANDLE = re.compile(r'[a-z0-9_-]{1,40}')
_OWNER_TOKEN = re.compile(r'vpo_[A-Za-z0-9_-]{8,256}')
_SECRET_KEYS = ('secret', 'agent_token', 'owner_token')
_TOKEN_SHAPED = r'vp[oae]_[A-Za-z0-9_-]{20,}'   # an owner or agent token or enrollment code, even one not held here
DEAL_KINDS = ('propose', 'accept', 'confirm_offer', 'issue_note', 'pay_by_transfer')
KIND_LABELS = {'propose': "Your agent's offer", 'accept': "Your agent's acceptance", 'confirm_offer': 'Your offer, now accepted',
               'issue_note': 'Payment note for a delivery', 'pay_by_transfer': 'Payment with a note you hold',
               'guarantee_offer': 'Guarantee offer'}
MANDATE_KEYS = ('objective', 'may_issue_credit', 'may_accept_credit', 'max_issue_per_deal', 'max_issue_outstanding',
                'max_accept_per_deal', 'max_accept_per_issuer', 'approve_above', 'review_deliveries', 'counterparties',
                'accept_notes_from', 'refuse_notes_from', 'auto_clear', 'novate_own_debt', 'accept_transfers',
                'pay_with_held_notes', 'min_payer_coverage_pct', 'min_price_as_payee', 'expires_at')
_ID_LISTS = ('counterparties', 'accept_notes_from', 'refuse_notes_from')
SECURITY_HEADERS = (
    ('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self'; connect-src 'self'; "
                                "object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"),
    ('X-Content-Type-Options', 'nosniff'),
    ('X-Frame-Options', 'DENY'),
    ('Referrer-Policy', 'no-referrer'),
    ('Cross-Origin-Opener-Policy', 'same-origin'),
    ('Cross-Origin-Resource-Policy', 'same-origin'),
    ('Cache-Control', 'no-store'),
)


class CockpitError(Exception):
    def __init__(self, code, message, status=400, extra=None):
        super().__init__(message)
        self.code, self.status, self.extra = code, status, extra or {}


def _dict(v):
    return v if isinstance(v, dict) else {}


def _rows(v):
    return [x for x in v if isinstance(x, dict)] if isinstance(v, list) else []


def _nat(v):
    return v if isinstance(v, int) and not isinstance(v, bool) and v >= 0 else None


def _line(s, limit=300):
    """Server text for one terminal or message line: printable characters only."""
    return ''.join(ch if ch.isprintable() else ' ' for ch in str(s))[:limit]


# ---------------------------------------------------------------- which profile, which owner token

def profile_names():
    """The profiles there are (no folder is made)."""
    try:
        files = os.listdir(os.path.join(home_dir(), 'profiles'))
    except OSError:
        return []
    return sorted(f[:-5] for f in files if f.endswith('.json') and _PROFILE_RE.match(f[:-5]))


def _peek(name):
    """Profile `name`'s state as its file holds it, read only ({} when it cannot be read)."""
    try:
        with open(os.path.join(home_dir(), 'profiles', f'{name}.json'), encoding='utf-8') as f:
            st = json.load(f)
    except (OSError, ValueError):
        return {}
    return st if isinstance(st, dict) else {}


def resolve_profile(given=None):
    """(the profile to open, a sentence about the choice or None). `given` is what --profile or VALUN_PROFILE named;
    a handle no profile is named after picks the joined profile whose owner token file is that handle's. With none
    given: the one joined profile, else `default`; CockpitError when several are joined and none is `default`."""
    names = profile_names()
    joined = [n for n in names if _peek(n).get('participant_id')]
    if given is not None:
        name = given.strip().lower() or 'default'
        if name in names:
            return name, None
        mine = f'valun-owner-token-{name}.txt'
        by_handle = [n for n in joined if os.path.basename(str(_peek(n).get('owner_token_file') or '')).lower() == mine]
        if len(by_handle) == 1:
            return by_handle[0], f"Profile '{by_handle[0]}' is {name}'s (its owner token file is {mine})."
        return name, None
    if len(joined) == 1:
        return joined[0], None if joined[0] == 'default' else f"Using your one joined profile, '{joined[0]}'."
    if 'default' in joined:
        others = ', '.join(n for n in joined if n != 'default')
        return 'default', f"Using profile 'default' (also joined: {others}; --profile NAME picks another)."
    if not joined:
        return 'default', None
    raise CockpitError('choose_profile', f"Several profiles are joined ({', '.join(joined)}): pass --profile NAME.")


def read_owner_token(path):
    """The owner token `path` holds (one line; a UTF-8 BOM or UTF-16, as Windows shells write, allowed). CockpitError
    otherwise, never quoting the file: anything but a vpo_ token is not sent anywhere."""
    try:
        with open(path, 'rb') as f:
            raw = f.read(4097)
    except OSError as e:
        raise CockpitError('token_unreadable', f'Cannot read the owner token file {path}: {e.strerror or type(e).__name__}.') from None
    text = ''
    if len(raw) <= 4096:
        try:
            text = raw.decode('utf-16' if raw[:2] in (b'\xff\xfe', b'\xfe\xff') else 'utf-8-sig').strip()
        except UnicodeDecodeError:
            pass
    if not _OWNER_TOKEN.fullmatch(text):
        raise CockpitError('not_an_owner_token', f'{path} does not hold a Valun owner token (one line starting vpo_). '
                                                 'Nothing was sent.')
    return text


def _same_file(a, b):
    return isinstance(a, str) and os.path.normcase(os.path.realpath(a)) == os.path.normcase(os.path.realpath(b))


def find_owner_token_file(name, state, client):
    """(the file to read the owner token from, or None; why there is none), when no --owner-token-file is given: the
    file this profile records (join wrote it there, or `config approvals` read it), else
    $HOME/valun-owner-token-HANDLE.txt for this participant's handle (its public directory record, read without a
    token). A file another profile records for another participant is never read: that token is not this one's, and
    may be another server's."""
    from .cli import default_owner_token_file        # cli imports this module only when it runs the command
    recorded = state.get('owner_token_file')
    if isinstance(recorded, str) and os.path.isfile(recorded):
        return recorded, None
    pid, handle = state.get('participant_id'), None
    if isinstance(pid, str) and _PID.fullmatch(pid):
        try:
            handle = _dict(client.request('GET', f'/pilot/v1/participants/{pid}', auth=False)).get('handle')
        except vc.ValunError:
            pass
    if not (isinstance(handle, str) and _HANDLE.fullmatch(handle)):
        return None, 'no owner token file was found (this profile records none, and its handle could not be read)'
    path = default_owner_token_file(handle)
    if not os.path.isfile(path):
        return None, f'there is no {path}'
    for other in profile_names():
        if other != name:
            st = _peek(other)
            if st.get('participant_id') != pid and _same_file(st.get('owner_token_file'), path):
                return None, f"{path} is profile '{other}''s owner token file, so it was not read"
    return path, None


# ---------------------------------------------------------------- secrets never leave

def profile_secrets(state, owner_token=None):
    """Every secret this process holds: the profile's agent key and token (a pending enrollment's too) and the owner
    token."""
    found = set()

    def walk(v, key):
        if isinstance(v, dict):
            for k, x in v.items():
                walk(x, k)
        elif isinstance(v, list):
            for x in v:
                walk(x, key)
        elif isinstance(v, str) and len(v) >= 12 and key in _SECRET_KEYS:
            found.add(v)
    walk(state, None)
    code = _dict(_dict(state).get(vc.PENDING_ENROLLMENT_KEY)).get('code')
    if isinstance(code, str) and len(code) >= 12:
        found.add(code)
    if owner_token:
        found.add(owner_token)
    return found


def redact(value, hidden):
    """`value` (JSON-like) with every string in `hidden`, and anything shaped like a Valun token or enrollment code,
    replaced by [redacted], in keys and values, any case."""
    pattern = re.compile('|'.join([re.escape(s) for s in sorted(hidden, key=len, reverse=True)] + [_TOKEN_SHAPED]),
                         re.IGNORECASE)

    def walk(v):
        if isinstance(v, str):
            return pattern.sub('[redacted]', v)
        if isinstance(v, dict):
            return {walk(k): walk(x) for k, x in v.items()}
        if isinstance(v, (list, tuple)):
            return [walk(x) for x in v]
        return v
    return walk(value)


# ---------------------------------------------------------------- checks run on this machine

class _Checks(list):
    """Checks: ok True, False or None (could not run). severity 'fail' (False: does not verify) or 'warn'."""

    def add(self, name, ok, detail, severity='fail'):
        self.append({'check': name, 'ok': None if ok is None else bool(ok), 'detail': detail, 'severity': severity})

    def signed(self, name, pubkey, text, signature, detail):
        if not (isinstance(signature, str) and signature):
            self.add(name, None, f'{detail}: the server sent no signature')
        else:
            self.add(name, vc._text_signed(pubkey, text, signature), detail)


def status_of(checks):
    """invalid (something does not verify), unavailable (a required check could not run), caution, or verified."""
    if any(c['ok'] is False and c['severity'] == 'fail' for c in checks):
        return 'invalid'
    if not checks or any(c['ok'] is None and c['severity'] == 'fail' for c in checks):
        return 'unavailable'
    if any(c['ok'] is False for c in checks):
        return 'caution'
    return 'verified'


_ORDER = ('invalid', 'caution', 'incomplete', 'unavailable', 'verified')


def worst(statuses):
    found = [s for s in statuses if s in _ORDER]
    return min(found, key=_ORDER.index) if found else 'unavailable'


def _check_terms(checks, approval, subject, facts):
    t = subject['terms']
    h = vc.terms_hash(t)
    checks.add('terms_hash', h == subject.get('terms_hash') == approval.get('terms_hash'),
               'the terms shown hash (SHA-256) to the hash this approval names')
    checks.add('network', t.get('network') == facts['network'], f"the terms are for {facts['network']}")
    tr = facts.get('tracker')
    if not tr:
        checks.add('tracker', None, 'no tracker to compare with', 'warn')
    else:
        checks.add('tracker', t.get('tracker_nft_id') == tr['tracker_nft_id'] and t.get('denomination') == tr['denomination'],
                   'the terms name the tracker and unit this profile is pinned to' if tr['pinned']
                   else 'the terms name the tracker and unit the server names (not pinned on this machine yet)',
                   'fail' if tr['pinned'] else 'warn')
    return t, h


def _signed_bytes(pubkey, message, signature):
    try:
        return vb.verify(bytes.fromhex(signature), message, bytes.fromhex(pubkey)) is True
    except (ValueError, TypeError):
        return False


def _check_prior(checks, approval, note, facts, edges, nft, denomination):
    """A note adds total - prior_total, and prior_total is the server's word: proven here instead. This client records
    each bound note it signs (state['transfer_attempts']), and a bound note (timestamp ...997) carries the agent's
    signature acknowledging the pair's total before it, rebuilt here from that record or the pair's signed state."""
    issuer, recipient = note.get('issuer_pubkey'), note.get('recipient_pubkey')
    total, prior, ts = _nat(note.get('total')), _nat(note.get('prior_total')), _nat(note.get('timestamp'))
    if total is None or prior is None or ts is None:
        return
    pair = f'{issuer}>{recipient}'
    attempts = _rows(_dict(facts.get('attempts')).get(approval.get('deal_id')))
    mine = next((a for a in attempts if a.get('edge') == pair and a.get('timestamp') == ts and a.get('total') == total), None)
    if mine is not None:
        checks.add('prior_as_you_signed', mine.get('prior') == prior,
                   f"the prior total shown ({prior}) is the one your client recorded signing on ({mine.get('prior')})")
    signature = note.get('prior_signature') or _dict(mine).get('prior_signature')
    if not signature:
        if ts % 1000 == nv.BOUND_MS:
            checks.add('prior_acknowledgment', None, 'a bound note without its acknowledgment of the prior total')
        return
    edge = next((e for e in _rows(_dict(edges).get('outgoing'))
                 if e.get('issuer_pubkey') == issuer and e.get('recipient_pubkey') == recipient), None)
    states = [records.get(_dict(facts.get('records')), pair)['confirmed'], edge]
    times = [_dict(mine).get('prior_timestamp')] + [s.get('timestamp') for s in states if s and s.get('total') == prior]
    times = [p for p in times if _nat(p) is not None] + ([0] if prior == 0 else [])
    if not times:
        other = [s.get('total') for s in states if s and _nat(s.get('total')) is not None]
        if other:       # an honest server refuses such a note as stale: approving it is never right
            checks.add('prior_acknowledgment', False,
                       f"this note starts from the pair's signed total ({other[-1]} signed, {prior} shown)")
        else:
            checks.add('prior_acknowledgment', None, f'no state of this pair at {prior} to rebuild what your agent acknowledged')
        return
    ok = any(_signed_bytes(facts['my_pubkey'], nv.prior_message(issuer, recipient, prior, p, ts, nft, denomination), signature)
             for p in times)
    checks.add('prior_acknowledgment', ok, f"your agent's key acknowledged {prior} as this pair's total before this note")


def _check_held_note(checks, approval, subject, facts, t, payee, price, ledger, edges):
    """The note a held credit-note approval releases: signed by this key, adding exactly the price."""
    me_pk, n = facts['my_pubkey'], _dict(subject.get('credit_note'))
    issuer, recipient = n.get('issuer_pubkey'), n.get('recipient_pubkey')
    total, prior = _nat(n.get('total')), _nat(n.get('prior_total'))
    if not n.get('signature'):
        checks.add('note_signature', None, 'the server sent no note signature')
    else:
        checks.add('note_signature', issuer == me_pk and vc.verify_note(
            issuer, recipient, total, n.get('timestamp'), n.get('signature'), t.get('tracker_nft_id'), t.get('denomination')),
            "your agent's key signed this note, the payee's new running total")
    if price is None or total is None or prior is None:
        checks.add('note_amount', None, 'the server sent no note totals')
    else:
        checks.add('note_amount', total - prior == price and n.get('amount') == price,
                   f"the note adds exactly the price {price} (new total {total} less {prior}; amount stated {n.get('amount')})")
    if not (issuer and recipient):
        return
    _check_prior(checks, approval, n, facts, edges, t.get('tracker_nft_id'), t.get('denomination'))
    checks.add('note_recipient', recipient == payee.get('pubkey'), "the note is made out to the payee's key in the terms", 'warn')
    pair = f'{issuer}>{recipient}'
    recs = _dict(facts.get('records'))
    mine = [p for p in records.get(recs, pair)['pending']
            if isinstance(p, dict) and p.get('kind') == 'note' and p.get('ref') == approval.get('deal_id')]
    if mine:
        checks.add('your_records', any(p.get('total') == total and p.get('timestamp') == n.get('timestamp') for p in mine),
                   "this machine's client recorded signing this very note", 'warn')
    known = records.confirmed_total(recs, pair)
    if known is None:
        known = _dict(facts.get('issued')).get(pair)
    if _nat(known) is not None and prior is not None:
        checks.add('prior_in_records', known == prior,
                   f'your records last confirmed {known} owed on this pair; this note starts from {prior}', 'warn')
    if ledger is not None:
        now = next((r.get('total') for r in ledger
                    if r.get('issuer_pubkey') == issuer and r.get('recipient_pubkey') == recipient), 0)
        checks.add('prior_on_tracker', now == prior,
                   f'the tracker records {now} on this pair now (if it moved, approving is refused as stale)', 'warn')


def _check_transfer(checks, approval, subject, facts, t, h, sha, payee, price):
    """A payment by transfer: the quote recomputed here from its parts, and signed by this key."""
    me_pk, tr = facts['my_pubkey'], _dict(subject.get('transfer'))
    if not tr or not isinstance(sha, str):
        checks.add('transfer', None, 'the server sent no transfer and delivery to check')
        return
    issuer, to = _dict(tr.get('issuer')), _dict(tr.get('payee'))
    amount = _nat(tr.get('amount'))
    checks.add('amount', amount is not None and amount == price, 'the transfer moves exactly the price')
    checks.add('payee', to.get('id') == payee.get('id'), 'it pays the payee in the terms')
    checks.add('payee_key', to.get('pubkey') == payee.get('pubkey'), "to the payee's key in the terms", 'warn')
    named = _dict(t.get('payment_issuer'))
    if named:
        checks.add('payment_issuer', issuer.get('id') == named.get('id'), 'it passes on the note of the issuer the terms name')
    checks.signed('your_completion', me_pk, vc.statement('complete', h, str(sha)), _dict(subject.get('completion')).get('signature'),
                  "your agent's key signed accepting exactly this delivery")
    digest = nv.quote_digest({'network': t.get('network'), 'tracker_nft_id': t.get('tracker_nft_id'),
                              'denomination': t.get('denomination'), 'deal_id': approval.get('deal_id'), 'terms_hash': h,
                              'deliverable_sha256': sha, 'issuer_pubkey': issuer.get('pubkey'), 'payer_pubkey': me_pk,
                              'payee_pubkey': to.get('pubkey'), 'amount': amount})
    checks.add('quote', digest == tr.get('quote_digest'),
               'the quote is exactly this deal, delivery, issuer, payee and amount (recomputed here)')
    checks.signed('your_signature', me_pk, nv.pay_statement(approval.get('deal_id'), digest), subject.get('signature'),
                  "your agent's key signed paying exactly this quote")


def _check_deal_approval(checks, kind, approval, subject, facts, ledger, edges):
    t, h = _check_terms(checks, approval, subject, facts)
    checks.add('deal', t.get('deal_id') == approval.get('deal_id'), 'the terms are of the deal this approval names')
    payer, payee = _dict(t.get('payer')), _dict(t.get('payee'))
    me, key = facts['me'], facts['my_pubkey']
    mine = payer if payer.get('id') == me else payee if payee.get('id') == me else None
    checks.add('your_key', mine is not None and mine.get('pubkey') == key, "the terms name you with this machine's agent key")
    price = _nat(_dict(t.get('price')).get('amount'))
    if kind in ('propose', 'confirm_offer'):
        checks.signed('your_signature', key, vc.statement('propose', h), subject.get('signature'), "your agent's key signed this offer")
    elif kind == 'accept':
        checks.signed('your_signature', key, vc.statement('accept', h), subject.get('signature'),
                      "your agent's key signed this acceptance")
        if subject.get('offer_signature'):
            other = payee if mine is payer else payer
            checks.signed('their_signature', other.get('pubkey'), vc.statement('propose', h), subject.get('offer_signature'),
                          "the other side's offer is signed by its key in the terms")
    else:
        delivery = _dict(subject.get('delivery'))
        content, sha = delivery.get('content'), delivery.get('sha256')
        if isinstance(content, str) and isinstance(sha, str):
            checks.add('delivery_hash', vc.sha256_hex(content) == sha,
                       'the delivery shown hashes (SHA-256) to the delivery your agent accepted')
        else:
            checks.add('delivery_hash', None, 'the delivery is not in the answer')
        checks.add('you_pay', payer.get('id') == me, 'you are the payer')
        if kind == 'issue_note':
            signed = "your agent's key signed accepting exactly this delivery"
            if isinstance(sha, str):
                checks.signed('your_signature', key, vc.statement('complete', h, sha), subject.get('signature'), signed)
            else:
                checks.add('your_signature', None, f'{signed}: no delivery to check it against')
            _check_held_note(checks, approval, subject, facts, t, payee, price, ledger, edges)
        else:
            _check_transfer(checks, approval, subject, facts, t, h, sha, payee, price)


def _check_guarantee_offer(checks, approval, subject, guarantee, facts):
    t, h = _check_terms(checks, approval, subject, facts)
    backer = _dict(t.get('backer'))
    checks.add('your_key', backer.get('id') == facts['me'] and backer.get('pubkey') == facts['my_pubkey'],
               "you are the backer, with this machine's agent key")
    checks.signed('your_signature', facts['my_pubkey'], vc.statement('guarantee-offer', h),
                  _dict(_dict(guarantee).get('offer')).get('signature'), "your agent's key signed this guarantee")
    cap = _dict(t.get('cap'))
    checks.add('cap', _nat(cap.get('amount')) is not None and cap.get('unit') == facts['unit'],
               "the cap is a whole amount in this network's unit")
    if t.get('protocol') == vc.GUARANTEE_PROTOCOL_V3:
        problems = vc.surety_problems(t, facts['network'], facts['unit'])
        checks.add('surety_terms', not problems, 'the backing level, collateral and fee are well formed'
                   + (f" ({'; '.join(problems)})" if problems else ''))


def verify_approval(approval, subject, guarantee, facts, ledger=None, edges=None):
    """{status, checks} of what a pending approval would release, checked with this machine's valun: the terms hash, this
    agent's signature over those exact terms and, for a held note or transfer, its amount."""
    checks = _Checks()
    kind = approval.get('kind')
    try:
        if not isinstance(_dict(subject).get('terms'), dict):
            checks.add('signed_terms', None, 'the server sent no signed terms to check')
        elif kind == 'guarantee_offer':
            _check_guarantee_offer(checks, approval, subject, guarantee, facts)
        elif kind in DEAL_KINDS:
            _check_deal_approval(checks, kind, approval, subject, facts, ledger, edges)
        else:
            checks.add('kind', None, f'this valun cannot check a {_line(kind, 40)} approval')
    except Exception as e:  # noqa: BLE001 - anything malformed fails the check, never the cockpit
        checks.add('readable', False, f'the signed parts can be read (reading them raised {type(e).__name__})')
    return {'status': status_of(checks), 'checks': list(checks)}


def verify_pair(edge, issuer_pk, recipient_pk, ledger_row, facts, side):
    """Checks of one pair's note state (`side` 'held': the issuer signed what I hold; 'debt': I signed what I owe)."""
    checks = _Checks()
    held = side == 'held'
    mine = recipient_pk if held else issuer_pk
    name = 'issuer_signature' if held else 'your_signature'
    if mine is not None:
        checks.add('your_key', mine == facts['my_pubkey'],
                   "the pair is on this machine's agent key" if mine == facts['my_pubkey']
                   else 'the pair is on another key of yours (rotated): frozen for transfers and set-offs', 'warn')
    tracker = facts.get('tracker')
    if not isinstance(edge, dict):
        checks.add(name, None, 'the server sent no signed state for this pair')
    elif not tracker:
        checks.add(name, None, 'no tracker to check the signature against')
    else:
        total, ts = _nat(edge.get('total')), _nat(edge.get('timestamp'))
        checks.add(name, vc.verify_note(issuer_pk, recipient_pk, total, ts, edge.get('signature'),
                                        tracker['tracker_nft_id'], tracker['denomination']),
                   f"{'the issuer' if held else 'your agent'}'s key signed this pair's total of {total}")
        if ledger_row:
            checks.add('ledger_total', ledger_row.get('total') == total, "the signed total is the public ledger's", 'warn')
        confirmed = records.get(_dict(facts.get('records')), f'{issuer_pk}>{recipient_pk}')['confirmed']
        if confirmed and _nat(confirmed.get('timestamp')) is not None and ts is not None and confirmed['timestamp'] > ts:
            checks.add('newer_in_records', False, 'your records hold a newer state of this pair than the server shows', 'warn')
    return {'status': status_of(checks), 'checks': list(checks)}


def check_receipt(receipt, deal_id, holder, facts):
    """valun.verify_note_receipt (every signature and terms hash, no network) on `receipt`, and that it is the one asked
    for: this deal's note, this holder (this machine's key when the holder is this agent), this network and tracker."""
    v = records.verify_note_receipt(receipt)
    r = _dict(receipt)
    sl, h = _dict(r.get('slice')), _dict(r.get('holder'))
    terms = _dict(_dict(_dict(r.get('origin')).get('agreement')).get('terms'))
    tracker = facts.get('tracker')
    problems = []
    if sl.get('origin_deal_id') != deal_id:
        problems.append('it is the receipt of another deal')
    if h.get('id') != holder:
        problems.append('it names another holder')
    if r.get('network') != facts['network']:
        problems.append('it is of another network')
    if terms and tracker and tracker['pinned'] and (terms.get('tracker_nft_id') != tracker['tracker_nft_id']
                                                    or terms.get('denomination') != tracker['denomination']):
        problems.append('its terms name another tracker than this profile is pinned to')
    status = 'invalid' if problems else v['status']
    cautions = []
    if holder == facts['me'] and h.get('pubkey') != facts['my_pubkey']:
        cautions.append('it names a key of yours this machine does not hold')
        status = worst([status, 'caution'])
    claims = _dict(v.get('server_claims'))
    checked = v.get('signature_checks') or []
    failed = [c['check'] for c in checked if c['ok'] is False]
    missing = [c['check'] for c in checked if c['ok'] is None]
    origin_agreement_private = (status == 'incomplete' and missing == ['origin.agreement'] and not failed
                                and v.get('instrument_verified') is True
                                and any(c['check'] == 'origin.issuance.signature' and c['ok'] is True for c in checked))
    return {'origin_deal_id': deal_id, 'status': status, 'amount': _nat(sl.get('amount')),
            'checks_passed': sum(c['ok'] is True for c in checked),
            'failed': failed, 'missing': missing,
            **({'origin_agreement_private': True} if origin_agreement_private else {}),
            'errors': [_line(x) for x in [*v.get('errors', []), *problems, *cautions]][:10],
            'covered_units': claims.get('covered_units'), 'backing_type': claims.get('backing_type'),
            'reserve_proof': v.get('reserve_proof'), 'limitations': [_line(x, 600) for x in v.get('limitations', [])][:8]}


# ---------------------------------------------------------------- what the owner weighs

def coverage(payer, payee, deal_id, face, guarantees):
    """(covered, uncovered, backing level, basis) of `face` owed by `payer` to `payee` under deal `deal_id`, from the
    active guarantees the server lists. A floating guarantee's room is what its existing debt has not already used."""
    if guarantees is None or face is None:
        return None, None, None, 'guarantees could not be read' if guarantees is None else 'no amount'
    covered, levels = 0, set()
    for g in guarantees:
        if g.get('state') != 'active' or _dict(g.get('issuer')).get('id') != payer:
            continue
        portable = g.get('scope') == 'current_holder_of_deal'
        if portable:
            if g.get('origin_deal_id') != deal_id:
                continue
        elif _dict(g.get('creditor')).get('id') != payee:
            continue
        room = _nat(g.get('remaining_cap')) or 0
        deals = g.get('deals')
        if isinstance(deals, list):
            if deal_id not in deals:
                continue
        elif not portable:
            owed = _nat(g.get('issuer_owes_creditor'))
            room = 0 if owed is None else max(0, room - owed)
        if room > 0:
            covered += room
            levels.add(_dict(g.get('terms')).get('backing_level') or 'promise_only')
    covered = min(face, covered)
    level = 'shared_reserve' if 'shared_reserve' in levels else 'promise_only' if levels else 'none'
    basis = 'active guarantees this server lists: promises, not locked funds' if levels else 'no active guarantee of this debt'
    return covered, face - covered, level, basis


def loop_fit(debtor, creditor, amount, ledger, names):
    """Whether `debtor` owing `creditor` `amount` more closes a loop of notes the ledger already holds (creditor owes ...
    owes debtor), and how much of it a set-off of that loop could net. An estimate from the public ledger."""
    if ledger is None or not (debtor and creditor) or amount is None:
        return {'state': 'unknown', 'detail': 'The public ledger could not be read'}
    owes = {}
    for r in ledger:
        a, b, n = r.get('issuer'), r.get('recipient'), _nat(r.get('outstanding'))
        if a and b and n:
            owes.setdefault(a, {})
            owes[a][b] = owes[a].get(b, 0) + n
    prev, frontier = {creditor: None}, [creditor]
    for _ in range(LOOP_MAX_EDGES):
        reached = []
        for u in frontier:
            for v, _n in sorted(owes.get(u, {}).items(), key=lambda kv: -kv[1]):
                if v not in prev:
                    prev[v] = u
                    reached.append(v)
        frontier = reached
        if debtor in prev or not frontier:
            break
    if debtor == creditor or debtor not in prev:
        return {'state': 'none', 'detail': 'closes no loop on the ledger now'}
    path = [debtor]
    while prev[path[-1]] is not None:
        path.append(prev[path[-1]])
    path.reverse()                                          # creditor ... debtor
    smallest = min(owes[path[i]][path[i + 1]] for i in range(len(path) - 1))
    return {'state': 'closes', 'members': len(path), 'clearable': min(amount, smallest),
            'path': [names.get(x, x) for x in [debtor, *path]],
            'detail': "An estimate from the public ledger: a set-off also needs every member's consent."}


def approval_accounting(approval, subject, guarantee, guarantees, ledger, facts, names):
    """face, discount, covered, uncovered, settlement_mode, backing_level and loop_fit of a pending approval."""
    kind = approval.get('kind')
    terms = _dict(_dict(subject).get('terms'))
    if kind == 'guarantee_offer':
        cap = _nat(_dict(terms.get('cap')).get('amount'))
        if cap is None:
            cap = _nat(_dict(approval.get('price')).get('amount'))
        level = terms.get('backing_level') or 'promise_only'
        named = _nat(_dict(terms.get('collateral_ref')).get('verified_amount')) or 0
        covered = None if cap is None else min(cap, named) if level == 'shared_reserve' else 0
        return {'face': cap, 'consideration': None, 'discount': 0, 'covered': covered,
                'uncovered': None if cap is None else cap - covered,
                'coverage_basis': 'the reserve box the signed terms name (not locked for this guarantee)' if level == 'shared_reserve'
                else 'a promise only: no collateral is named',
                'settlement_mode': 'guarantee', 'backing_level': level,
                'loop_fit': {'state': 'n/a', 'detail': 'A guarantee is a promise to pay if called, not a note'},
                'debt_now': _nat(_dict(guarantee).get('issuer_owes_creditor'))}
    price, transfer = _dict(terms.get('price')), _dict(_dict(subject).get('transfer'))
    face = _nat(transfer.get('amount')) if kind == 'pay_by_transfer' else None
    if face is None:
        face = _nat(price.get('amount'))
    if face is None:
        face = _nat(_dict(approval.get('price')).get('amount'))
    consideration = _nat(price.get('consideration'))
    mode = terms.get('settlement_mode')
    if mode not in ('rollover', 'bilateral_discharge'):
        mode = 'transfer' if kind == 'pay_by_transfer' or terms.get('payment_issuer') else 'note'
    payer, payee = _dict(terms.get('payer')).get('id'), _dict(terms.get('payee')).get('id')
    issuer = _dict(transfer.get('issuer')).get('id') or _dict(terms.get('payment_issuer')).get('id')
    if mode == 'transfer':
        covered = uncovered = level = None
        basis = "cover of a passed-on note travels with its lots: see the note receipts below, where there are any"
    else:
        covered, uncovered, level, basis = coverage(payer, payee, terms.get('deal_id'), face, guarantees)
    if mode == 'rollover':
        loop = {'state': 'n/a', 'detail': 'A rollover adds no debt'}
    elif mode == 'bilateral_discharge':
        loop = {'state': 'closes', 'members': 2, 'clearable': face,
                'path': [names.get(payer, payer), names.get(payee, payee), names.get(payer, payer)],
                'detail': f"Work for debt: a two-party set-off against what is owed under {terms.get('supersedes_deal_id')}."}
    else:
        loop = loop_fit(issuer if mode == 'transfer' else payer, payee, face, ledger, names)
    return {'face': face, 'consideration': consideration,
            'discount': face - consideration if face is not None and consideration is not None else 0,
            'covered': covered, 'uncovered': uncovered, 'coverage_basis': basis, 'settlement_mode': mode,
            'backing_level': level, 'loop_fit': loop}


def _subject_from_deal(approval, deal):
    """The signed parts of a waiting item as the agent's own deal view shows them (read-only mode, whose inbox only
    names the item). None when the view does not show them (a payment by transfer's signatures are not shown)."""
    kind, h = approval.get('kind'), approval.get('terms_hash')
    if not isinstance(deal, dict) or kind == 'pay_by_transfer':
        return None
    version = next((v for v in (deal.get('pending_counter'), deal.get('current'))
                    if isinstance(v, dict) and v.get('terms_hash') == h), None)
    if version is None:
        return None
    out = {'terms': version.get('terms'), 'terms_hash': version.get('terms_hash'), 'signature': version.get('signature')}
    if kind == 'accept':
        out['signature'], out['offer_signature'] = _dict(deal.get('acceptance')).get('signature'), version.get('signature')
    if kind == 'issue_note':
        n = _dict(deal.get('credit_note'))
        note = _dict(n.get('note'))
        out['delivery'] = deal.get('delivery')
        out['signature'] = _dict(n.get('completion') or deal.get('completion')).get('signature')
        out['credit_note'] = {**{k: n.get(k) for k in ('issuer_pubkey', 'recipient_pubkey', 'amount', 'prior_total')},
                              **{k: note.get(k) for k in ('total', 'timestamp', 'signature', 'prior_signature')}}
    return out


def _from_inbox(item):
    return {'id': item.get('approval_id'), 'state': 'pending',
            **{k: item.get(k) for k in ('kind', 'deal_id', 'guarantee_id', 'version', 'terms_hash', 'title', 'price', 'counterparty')}}


def _names(participant, deals, ledger, guarantees):
    names = {}

    def add(pid, handle):
        if isinstance(pid, str) and isinstance(handle, str) and handle:
            names.setdefault(pid, handle)
    add(participant.get('id'), participant.get('handle'))
    for d in deals:
        add(_dict(d.get('counterparty')).get('id'), _dict(d.get('counterparty')).get('handle'))
    for r in ledger or []:
        add(r.get('issuer'), r.get('issuer_handle'))
        add(r.get('recipient'), r.get('recipient_handle'))
    for g in guarantees or []:
        for role in ('backer', 'issuer', 'creditor'):
            add(_dict(g.get(role)).get('id'), _dict(g.get(role)).get('handle'))
    return names


def _own_pubkey(state):
    secret = state.get('secret')
    if isinstance(secret, str):
        try:
            return vb.public_key(bytes.fromhex(secret)).hex()
        except (ValueError, vb.SignatureError):
            pass
    return state.get('pubkey')


# ---------------------------------------------------------------- one owner's cockpit

class _QuietClient(vc.Client):
    """This profile's client for the cockpit: it never declares or withdraws consent roles (no X-Valun-Features header:
    the agent's own client says which it signs), and never writes the profile."""

    def features_header(self):
        return None

    def _update(self, fn):
        return None


class Cockpit:
    def __init__(self, profile, store, server, owner_token=None, timeout=20):
        self.profile, self.store, self.server = profile, store, server.rstrip('/')
        self.client = _QuietClient(store, self.server, timeout=timeout, declare_roles=False)
        self.participant_id = store.state.get('participant_id')
        self.owner_token, self.token_path, self.read_only_reason = None, None, None
        self._hidden = profile_secrets(store.state)
        self._lock = threading.Lock()               # one decision or mandate change at a time
        self._cache_lock = threading.Lock()
        self._receipts = {}
        self._before_pause = None
        self.set_owner(owner_token)

    def set_owner(self, token, path=None, why=None):
        self.owner_token, self.token_path, self.read_only_reason = token, path, None if token else why
        if token:
            self._hidden = self._hidden | {token}

    @property
    def mode(self):
        return 'owner' if self.owner_token else 'read_only'

    def scrub(self, value):
        return redact(value, self._hidden)

    # ---------- reads ----------
    def _snapshot(self):
        """The profile as its file holds it now (the agent may have signed since the cockpit started)."""
        path = getattr(self.store, 'path', None)
        if path:
            try:
                st = vc.FileStore(path).state
                if isinstance(st, dict) and st.get('participant_id') == self.participant_id:
                    with self._cache_lock:
                        self._hidden = self._hidden | profile_secrets(st)
                    return st
            except Exception:  # noqa: BLE001 - being written just now: the state read at start stands
                pass
        return self.store.state

    def _required(self, path):
        try:
            out = self.client.request('GET', path, token=self.owner_token)
        except vc.ValunError as e:
            if self.owner_token and e.status in (401, 403):
                raise CockpitError('not_owner', "the server refused the owner token (rotated, or another participant's): start "
                                                'the cockpit again with the current --owner-token-file', 403) from None
            raise CockpitError(e.code, _line(e), e.status or 502) from None
        if not isinstance(out, dict):
            raise CockpitError('bad_response', f'the server answered {path} with no object', 502)
        return out

    def _read(self, path, warnings, what, missing=None, auth=True):
        try:
            return self.client.request('GET', path, auth=auth, token=self.owner_token if auth else None)
        except vc.ValunError as e:
            if e.status == 404 and missing is not None:
                return missing
            warnings.append(f'Could not read {what} ({e.code}): {_line(e)}')
            return None

    def _owner_view(self):
        view = self._required('/pilot/v1/owner')
        if _dict(view.get('participant')).get('id') != self.participant_id:
            raise CockpitError('not_owner', "the owner token is another participant's, not this profile's: nothing was "
                                            'shown or changed', 403)
        return view

    def _facts(self, snap, warnings):
        network = vc.profile_network(snap)
        pins = _dict(snap.get('pins'))
        if pins.get('tracker_nft_id'):
            tracker = {'tracker_nft_id': pins.get('tracker_nft_id'), 'denomination': pins.get('denomination'), 'pinned': True}
        else:
            info = _dict(self._read('/pilot/v1/info', warnings, 'the server info', auth=False))
            tracker = None
            if info.get('tracker_nft_id'):
                tracker = {'tracker_nft_id': info.get('tracker_nft_id'), 'denomination': info.get('denomination'), 'pinned': False}
                if info.get('network') != network:
                    warnings.append(f"The server is on network {_line(info.get('network'), 60)}, not this profile's {network}.")
        return {'me': self.participant_id, 'my_pubkey': _own_pubkey(snap), 'network': network,
                'unit': _dict(vc.NETWORKS.get(network)).get('unit', 'units'), 'tracker': tracker,
                'records': snap.get('records'), 'issued': snap.get('issued'), 'attempts': snap.get('transfer_attempts')}

    def _receipt(self, deal_id, holder, facts):
        if not (isinstance(deal_id, str) and _DEAL_ID.fullmatch(deal_id) and isinstance(holder, str) and _PID.fullmatch(holder)):
            return {'origin_deal_id': None, 'status': 'unavailable', 'detail': 'the server named no receipt'}
        key, now = (deal_id, holder), time.monotonic()
        with self._cache_lock:
            hit = self._receipts.get(key)
        if hit and now - hit[0] < RECEIPT_TTL_S:
            return hit[1]
        try:
            receipt = self.client.request('GET', f'/pilot/v1/deals/{deal_id}/receipt?holder={holder}', token=self.owner_token)
        except vc.ValunError as e:
            out = {'origin_deal_id': deal_id, 'status': 'unavailable',
                   'detail': 'no receipt for this holder: the units moved on or were cleared' if e.status == 404
                   else f'not read ({e.code})'}
        else:
            out = check_receipt(receipt, deal_id, holder, facts)
        with self._cache_lock:
            self._receipts[key] = (now, out)
        return out

    def _card(self, a, deals, guarantees, ledger, edges, facts, names):
        kind = a.get('kind')
        deal = a.get('deal') if isinstance(a.get('deal'), dict) else deals.get(a.get('deal_id'))
        subject = a.get('subject') if isinstance(a.get('subject'), dict) else None
        g = None
        if kind == 'guarantee_offer':
            g = a.get('guarantee') if isinstance(a.get('guarantee'), dict) else next(
                (x for x in guarantees or [] if x.get('guarantee_id') == a.get('guarantee_id')), None)
            if subject is None and g:
                subject = {'terms': g.get('terms'), 'terms_hash': g.get('terms_hash')}
        elif subject is None:
            subject = _subject_from_deal(a, deal)
        terms = _dict(_dict(subject).get('terms'))
        verification = verify_approval(a, subject, g, facts, ledger, edges)
        accounting = approval_accounting(a, subject, g, guarantees, ledger, facts, names)
        offered = []
        if kind == 'guarantee_offer':
            who = {r: _dict(_dict(g).get(r)).get('handle') or names.get(_dict(terms.get(r)).get('id'), 'unknown')
                   for r in ('issuer', 'creditor')}
            role, counterparty = 'backer', who['creditor']
            title = f"Guarantee of what {who['issuer']} owes {who['creditor']}"
            if not terms and a.get('title'):
                counterparty, title = a.get('counterparty'), a.get('title')
        else:
            role = ('payer' if _dict(terms.get('payer')).get('id') == facts['me']
                    else 'payee' if _dict(terms.get('payee')).get('id') == facts['me'] else None)
            other = _dict(terms.get('payee' if role == 'payer' else 'payer')).get('id')
            counterparty = _dict(_dict(deal).get('counterparty')).get('handle') or names.get(other) or a.get('counterparty')
            title = _dict(terms.get('service')).get('title') or a.get('title')
            # Paid with a note of the payer's (a pay_with offer): the payer's offered lots, each receipt checked here.
            pointer = _dict(_dict(_dict(deal).get('payment_issuer')).get('note_receipt')
                            or _dict(_dict(deal).get('payment')).get('note_receipt'))
            holder = _dict(pointer.get('holder')).get('id')
            if role == 'payee' and holder:
                offered = [self._receipt(x.get('origin_deal_id'), holder, facts) for x in _rows(pointer.get('receipts'))[:5]]
                for r in offered:
                    if r['status'] == 'invalid':
                        verification['checks'].append({'check': 'offered_note_receipt', 'ok': False, 'severity': 'fail',
                                                       'detail': f"the receipt of the note you would be paid with "
                                                                 f"({r['origin_deal_id']}) verifies"})
                        verification['status'] = 'invalid'
        label = KIND_LABELS.get(kind, 'Waiting item')
        if kind == 'propose' and (_nat(a.get('version')) or 1) > 1:
            label = "Your agent's counter-offer"
        decide_by = a.get('decide_by')
        if not decide_by and kind in ('propose', 'accept', 'confirm_offer', 'guarantee_offer'):
            decide_by = terms.get('offer_expires_at')
        if kind == 'guarantee_offer':
            offer = {k: terms.get(k) for k in ('note', 'due_at', 'expires_at', 'honor_within_hours', 'offer_expires_at')}
            caveat = guarantee_note_scope_caveat({**_dict(g), 'terms': terms})
            if caveat:
                offer['note_scope_caveat'] = caveat
        else:
            offer = {k: _dict(terms.get('service')).get(k) for k in ('description', 'deliverable')}
            offer.update({k: terms.get(k) for k in ('deliver_by', 'offer_expires_at')})
        delivery = _dict(_dict(subject).get('delivery'))
        content = delivery.get('content')
        if isinstance(content, str):
            delivery = {'title': delivery.get('title'), 'content': content[:DELIVERY_SHOWN],
                        'truncated': len(content) > DELIVERY_SHOWN, 'sha256': delivery.get('sha256'), 'late': delivery.get('late')}
        else:
            delivery = None
        effect = _dict(a.get('effect'))
        return {
            'id': a.get('id'), 'kind': kind, 'label': label, 'title': title, 'counterparty': counterparty, 'role': role,
            'deal_id': a.get('deal_id'), 'guarantee_id': a.get('guarantee_id'), 'version': a.get('version'),
            'terms_hash': a.get('terms_hash'), 'decide_by': decide_by, 'accounting': accounting, 'verification': verification,
            'offered_receipts': offered, 'offer': offer, 'delivery': delivery,
            'effect': {k: effect.get(k) for k in ('held_now', 'if_approved', 'if_rejected', 'deadline', 'checks_on_approve')
                       if isinstance(effect.get(k), str)},
            'mandate_check': a.get('mandate_check') or _dict(subject).get('mandate_check'),
        }

    def _notes(self, position, edges, ledger, deals, facts, names):
        rows = {(r.get('issuer_pubkey'), r.get('recipient_pubkey')): r for r in ledger or []}
        incoming = {(e.get('issuer_pubkey'), e.get('recipient_pubkey')): e for e in _rows(_dict(edges).get('incoming'))}
        outgoing = {(e.get('issuer_pubkey'), e.get('recipient_pubkey')): e for e in _rows(_dict(edges).get('outgoing'))}
        held, receipts_left = [], MAX_RECEIPTS
        for c in _rows(position.get('claims')):
            amount, for_backers = _nat(c.get('amount')), _nat(c.get('held_for_backers'))
            if not amount and not for_backers:
                continue
            issuer, ik, rk = c.get('issuer_id'), c.get('issuer_pubkey'), c.get('recipient_pubkey')
            row = rows.get((ik, rk))
            pair = verify_pair(incoming.get((ik, rk)), ik, rk, row, facts, 'held')
            receipts = []
            for d in deals:                     # the server lists the newest first
                note = _dict(d.get('credit_note'))
                if not (d.get('your_role') == 'payee' and _dict(d.get('counterparty')).get('id') == issuer
                        and note.get('state') == 'recorded' and note.get('issuer_pubkey') == ik):
                    continue
                if receipts_left <= 0:
                    break
                receipts_left -= 1
                title = _dict(_dict(_dict(d.get('current')).get('terms')).get('service')).get('title')
                receipts.append({**self._receipt(d.get('id'), facts['me'], facts), 'title': title})
            held.append({'from': c.get('from') or names.get(issuer), 'issuer_id': issuer, 'amount': amount,
                         'held_for_backers': for_backers or 0, 'frozen': bool(c.get('frozen')),
                         'confirmation': _dict(row).get('confirmation'), 'verification': pair, 'receipts': receipts,
                         'status': worst([pair['status']] + [r['status'] for r in receipts if r['status'] != 'unavailable'])})
        debts = []
        for c in _rows(position.get('debts')):
            amount = _nat(c.get('amount'))
            if not amount:
                continue
            ik, rk = c.get('issuer_pubkey'), c.get('recipient_pubkey')
            row = rows.get((ik, rk))
            pair = verify_pair(outgoing.get((ik, rk)), ik, rk, row, facts, 'debt')
            debts.append({'to': c.get('to') or names.get(c.get('recipient_id')), 'recipient_id': c.get('recipient_id'),
                          'amount': amount, 'confirmation': _dict(row).get('confirmation'), 'verification': pair,
                          'status': pair['status']})
        return {'held': held, 'debts': debts}

    # ---------- the state the page and --once-json show ----------
    def state(self):
        warnings = []
        snap = self._snapshot()
        facts = self._facts(snap, warnings)
        still, effective, agent_limits, registered, last_seen = None, None, {}, None, None
        if self.owner_token:
            view = self._owner_view()
            me = self._read('/pilot/v1/me', warnings, 'your position')
            participant, mandate = view['participant'], _dict(view.get('mandate'))
            effective, agent_limits = view.get('effective_limits'), _dict(view.get('agent_limits'))
            position, deals = _dict(view.get('position')), _rows(view.get('deals'))
            pending = [a for a in _rows(view.get('approvals')) if a.get('state') == 'pending']
            still = view.get('still_committed')
            registered, last_seen = _dict(view.get('agent')).get('pubkey'), _dict(view.get('agent')).get('last_seen')
        else:
            me = self._required('/pilot/v1/me')
            participant, mandate = _dict(me.get('participant')), _dict(me.get('mandate'))
            effective, agent_limits = me.get('effective_limits'), _dict(me.get('agent_limits'))
            position = _dict(me.get('position'))
            deals = _rows(self._read('/pilot/v1/deals', warnings, 'your deals'))
            inbox = _dict(self._read('/pilot/v1/inbox', warnings, 'your inbox'))
            pending = [_from_inbox(x) for x in _rows(inbox.get('awaiting_your_owner'))]
            registered, last_seen = participant.get('pubkey'), participant.get('agent_last_seen')
        guarantees = self._read('/pilot/v1/guarantees', warnings, 'guarantees', missing=[])
        guarantees = None if guarantees is None else _rows(guarantees)
        ledger_view = self._read('/pilot/v1/ledger', warnings, 'the public ledger', auth=False)
        ledger = _rows(ledger_view.get('notes')) if isinstance(ledger_view, dict) else None
        edges = self._read('/pilot/v1/edges', warnings, 'your signed note states', missing={})
        names = _names(participant, deals, ledger, guarantees)
        if registered and facts['my_pubkey'] and registered != facts['my_pubkey']:
            warnings.append("The server lists another agent key for you than this machine holds: checks here use this "
                            "machine's key, so what another key signed does not verify.")
        by_id = {d.get('id'): d for d in deals}
        cards = [self._card(a, by_id, guarantees, ledger, edges, facts, names) for a in pending]
        notes = self._notes(position, edges, ledger, deals, facts, names)
        limits = _dict(effective) or mandate
        room = _dict(_dict(me).get('room'))
        still = _dict(still)
        used = _nat(room.get('outstanding'))
        if used is None:
            used = sum(_nat(v) or 0 for v in (position.get('owes'), still.get('agreed_unpaid_total'),
                                              still.get('active_guarantees_remaining_total')))
        statuses = ([c['verification']['status'] for c in cards] + [n['status'] for n in notes['held'] + notes['debts']]
                    + [r['status'] for n in notes['held'] for r in n['receipts']])
        return self.scrub({
            'protocol': STATE_PROTOCOL,
            'generated_at': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
            'mode': self.mode,
            'notice': None if self.owner_token else READ_ONLY,
            'read_only_reason': self.read_only_reason,
            'profile': self.profile, 'server': self.server, 'network': facts['network'], 'unit': facts['unit'],
            'participant': {k: participant.get(k) for k in ('id', 'handle', 'display_name')},
            'agent': {'pubkey': facts['my_pubkey'], 'registered_pubkey': registered,
                      'key_matches': bool(registered) and registered == facts['my_pubkey'], 'last_seen': last_seen},
            'tracker': facts['tracker'],
            'approvals': cards,
            'notes': notes,
            'mandate': {k: ([names.get(x, x) for x in v] if k in _ID_LISTS and isinstance(v, list) else v)
                        for k, v in mandate.items() if k in MANDATE_KEYS},
            'effective_limits': {k: limits.get(k) for k in ('max_issue_per_deal', 'max_issue_outstanding', 'max_accept_per_deal',
                                                           'max_accept_per_issuer')},
            'agent_limits': {k: v for k, v in agent_limits.items() if k in MANDATE_KEYS},
            'capacity': {'used': used, 'cap': _nat(limits.get('max_issue_outstanding')), 'owed': _nat(position.get('owes')),
                         'agreed_unpaid': _nat(still.get('agreed_unpaid_total')),
                         'guarantee_caps': _nat(still.get('active_guarantees_remaining_total'))},
            'still_committed_rule': still.get('rule'),
            'pause': {'issuance_paused': mandate.get('may_issue_credit') is False,
                      'reviews_deliveries': mandate.get('review_deliveries') is True},
            'warnings': warnings,
            'health': {'pending': len(cards), 'invalid': statuses.count('invalid'), 'caution': statuses.count('caution'),
                       'unavailable': statuses.count('unavailable'), 'ok': 'invalid' not in statuses},
        })

    # ---------- writes (owner token only) ----------
    def _need_owner(self):
        if not self.owner_token:
            raise CockpitError('read_only', READ_ONLY, 403)

    def _write(self, method, path, body):
        try:
            return self.client.request(method, path, body, token=self.owner_token)
        except vc.ValunError as e:
            raise CockpitError(e.code, _line(e, 1000), e.status or 502) from None

    def decide(self, approval_id, decision, note='', seen=None):
        """POST /owner/approvals/{id} with the owner token, after reading the approval again: still pending, still the one
        shown (`seen`: its terms hash) and, to approve, not failing any check here."""
        self._need_owner()
        if decision not in ('approve', 'reject'):
            raise CockpitError('invalid_field', 'decision must be approve or reject')
        if not isinstance(approval_id, str) or not _APPROVAL_ID.fullmatch(approval_id):
            raise CockpitError('invalid_field', 'not an approval id')
        if not isinstance(note, str) or len(note) > NOTE_MAX:
            raise CockpitError('invalid_field', f'note must be text of at most {NOTE_MAX} characters')
        with self._lock:
            view = self._owner_view()
            a = next((x for x in _rows(view.get('approvals')) if x.get('id') == approval_id), None)
            if a is None:
                raise CockpitError('not_found', 'no such approval', 404)
            if a.get('state') != 'pending':
                raise CockpitError('not_pending', f"the approval is {_line(a.get('state'), 60)} now", 409)
            if seen is not None and seen != a.get('terms_hash'):
                raise CockpitError('changed', 'this approval is not the one you were shown: reload and look again', 409)
            if decision == 'approve':
                warnings = []
                facts = self._facts(self._snapshot(), warnings)
                ledger_view = self._read('/pilot/v1/ledger', warnings, 'the public ledger', auth=False)
                ledger = _rows(ledger_view.get('notes')) if isinstance(ledger_view, dict) else None
                edges = self._read('/pilot/v1/edges', warnings, 'your signed note states', missing={})
                card = self._card(a, {d.get('id'): d for d in _rows(view.get('deals'))}, None, ledger, edges, facts, {})
                if card['verification']['status'] == 'invalid':
                    failed = [c['detail'] for c in card['verification']['checks'] if c['ok'] is False and c['severity'] == 'fail']
                    raise CockpitError('verification_failed', 'Not approved: this machine could not confirm that '
                                       + '; nor that '.join(failed) + '. You can still reject it.', 409)
            answer = self._write('POST', f'/pilot/v1/owner/approvals/{approval_id}', {'decision': decision, 'note': note.strip()})
            with self._cache_lock:
                self._receipts.clear()
        return {'ok': True, 'id': approval_id, 'decision': decision, 'kind': a.get('kind'), 'deal_id': a.get('deal_id'),
                'state': _dict(_dict(answer).get('approval')).get('state')}

    def set_pause(self, action):
        """Pause issuance (may_issue_credit off, review_deliveries on: notes for deals already agreed wait for the owner
        too), or resume it (review_deliveries back to what it was before a pause made here)."""
        self._need_owner()
        if action not in ('pause', 'resume'):
            raise CockpitError('invalid_field', 'action must be pause or resume')
        with self._lock:
            mandate = _dict(self._owner_view().get('mandate'))
            if action == 'pause':
                if not (mandate.get('may_issue_credit') is False and mandate.get('review_deliveries') is True):
                    self._before_pause = {'review_deliveries': mandate.get('review_deliveries')}
                body = {'may_issue_credit': False, 'review_deliveries': True}
            else:
                body = {'may_issue_credit': True}
                if _dict(self._before_pause).get('review_deliveries') is False:
                    body['review_deliveries'] = False
            answer = _dict(self._write('PUT', '/pilot/v1/owner/mandate', body))
            if action == 'resume':
                self._before_pause = None
        now = _dict(answer.get('mandate'))
        return {'ok': True, 'action': action, 'mandate_version': answer.get('mandate_version'),
                'may_issue_credit': now.get('may_issue_credit'), 'review_deliveries': now.get('review_deliveries')}


def open_cockpit(name, store, server, token_file=None, timeout=20):
    """The cockpit of profile `name`. With --owner-token-file, that token or a CockpitError; else the token file this
    profile has (find_owner_token_file), and read-only mode (with why) where there is none or it is refused. An owner
    token is checked once here (GET /owner names this participant) when the server can be reached; every read checks
    it again."""
    state = store.state
    if not state.get('participant_id'):
        raise CockpitError('not_joined', f"profile '{name}' is not joined yet: run `valun --profile {name} join` first.")
    ck = Cockpit(name, store, server, timeout=timeout)
    path, why = (token_file, None) if token_file else find_owner_token_file(name, state, ck.client)
    token = None
    if path:
        try:
            token = read_owner_token(path)
            ck.set_owner(token)                     # hidden from every message from here on
            try:
                ck.client._check_owner(token)
            except vc.ValunError as e:
                if e.code == 'not_owner':
                    raise CockpitError('not_owner', f"{path} is not the owner token of this profile's participant "
                                                    "(rotated, or another participant's).") from None
                if e.code in vc.NOT_SENT_CODES:
                    raise CockpitError(e.code, _line(e, 600)) from None
        except CockpitError as e:
            if token_file:
                raise
            token, why = None, str(e)
    ck.set_owner(token, path if token else None, why)
    if not token and not (state.get('agent_token') and state.get('secret')):
        raise CockpitError('not_joined', f"profile '{name}' holds no agent token to read with: pass --owner-token-file.")
    return ck


def once_json(ck, out=None):
    """--once-json: the state as one JSON object. Exit 0; 2 when something does not verify; 1 when it cannot be read."""
    try:
        payload = {'ok': True, **ck.state()}
        code = 2 if payload['health']['invalid'] else 0
    except CockpitError as e:
        payload, code = {'ok': False, 'error': e.code, 'message': str(e)}, 1
    except Exception as e:  # noqa: BLE001 - an answer of an unexpected shape: still one JSON object, never a traceback
        payload, code = {'ok': False, 'error': 'bad_response', 'message': f'{type(e).__name__} while reading the server'}, 1
    print(json.dumps(ck.scrub(payload), indent=1, ensure_ascii=True), file=out or sys.stdout)
    return code


# ---------------------------------------------------------------- the loopback server

class CockpitServer(ThreadingHTTPServer):
    """Bound to 127.0.0.1 only, with this launch's three secrets: the session cookie, the page key and the one-time
    sign-in nonce."""
    daemon_threads = True
    allow_reuse_address = os.name != 'nt'           # on Windows SO_REUSEADDR lets another process take the port

    def __init__(self, cockpit, port=0, say=None):
        self.cockpit = cockpit
        self.say = say or (lambda line: None)
        self.session = secrets.token_urlsafe(32)
        self.page_key = secrets.token_urlsafe(32)
        self._nonce = secrets.token_urlsafe(32)
        self._used_nonce = None
        self._boot = threading.Lock()
        super().__init__((LOOPBACK, port), _Handler)

    def server_bind(self):
        if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
            self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
        socketserver.TCPServer.server_bind(self)    # not HTTPServer's, which looks the address's name up
        self.server_name, self.server_port = LOOPBACK, self.server_address[1]

    @property
    def host_header(self):
        return f'{LOOPBACK}:{self.server_port}'

    @property
    def origin(self):
        return f'http://{self.host_header}'

    @property
    def cookie_name(self):
        return f'valun_cockpit_{self.server_port}'

    def launch_url(self):
        return None if self._nonce is None else f'{self.origin}/launch/{self._nonce}'

    def sign_in(self, nonce):
        """'ok' once for this launch's nonce; 'used' for it again; 'unknown' for anything else."""
        given = nonce.encode('utf-8', 'replace')
        with self._boot:
            if self._nonce is not None and hmac.compare_digest(given, self._nonce.encode()):
                self._used_nonce, self._nonce = self._nonce, None
                return 'ok'
            if self._used_nonce is not None and hmac.compare_digest(given, self._used_nonce.encode()):
                return 'used'
            return 'unknown'

    def handle_error(self, request, client_address):
        kind = sys.exc_info()[0]
        if kind and not issubclass(kind, (ConnectionError, TimeoutError)):
            print(f'valun cockpit: a request failed ({kind.__name__})', file=sys.stderr)


class _Handler(BaseHTTPRequestHandler):
    timeout = 30

    def version_string(self):
        return 'valun-cockpit'

    def log_message(self, format, *args):       # request lines carry the sign-in nonce: nothing is logged
        pass

    def send_error(self, code, message=None, explain=None):
        self._send(code, f'{code}\n'.encode(), 'text/plain; charset=utf-8')

    def _send(self, status, body, content_type, headers=()):
        self.close_connection = True
        self.send_response(status)
        for k, v in (('Content-Type', content_type), ('Content-Length', str(len(body))), ('Connection', 'close'),
                     *SECURITY_HEADERS, *headers):
            self.send_header(k, v)
        self.end_headers()
        if self.command != 'HEAD':
            self.wfile.write(body)

    def _json(self, status, payload):
        body = json.dumps(self.server.cockpit.scrub(payload), ensure_ascii=True).encode()
        self._send(status, body, 'application/json; charset=utf-8')

    def _refuse(self, status, code, message):
        if self.path.startswith('/api/'):
            return self._json(status, {'error': code, 'message': message})
        self._send(status, cockpit_page.refusal(message), 'text/html; charset=utf-8')

    def do_GET(self):
        self._handle('GET')

    def do_POST(self):
        self._handle('POST')

    def do_HEAD(self):
        self._handle('HEAD')

    def do_OPTIONS(self):
        self._handle('OPTIONS')

    def do_PUT(self):
        self._handle('PUT')

    def do_DELETE(self):
        self._handle('DELETE')

    def do_PATCH(self):
        self._handle('PATCH')

    def _body(self):
        if self.headers.get('Transfer-Encoding'):
            raise CockpitError('length_required', 'send a Content-Length', 411)
        length = self.headers.get('Content-Length') or '0'
        if not re.fullmatch(r'[0-9]{1,7}', length):
            raise CockpitError('bad_length', 'not a Content-Length', 400)
        if int(length) > MAX_BODY:
            raise CockpitError('too_large', f'a request body is at most {MAX_BODY} bytes', 413)
        return self.rfile.read(int(length))

    def _signed_in(self):
        name, want = self.server.cookie_name, self.server.session.encode()
        for header in self.headers.get_all('Cookie') or []:
            for part in header.split(';'):
                k, _, v = part.strip().partition('=')
                if k == name and hmac.compare_digest(v.encode('utf-8', 'replace'), want):
                    return True
        return False

    def _has_page_key(self):
        given = (self.headers.get('X-Valun-Cockpit-Key') or '').encode('utf-8', 'replace')
        return hmac.compare_digest(given, self.server.page_key.encode())

    def _handle(self, method):
        try:
            body = self._body() if method == 'POST' else b''        # read before any refusal, so it arrives whole
            hosts = self.headers.get_all('Host') or []
            if len(hosts) != 1 or hosts[0].strip() != self.server.host_header:
                return self._refuse(403, 'host_not_allowed', f'This cockpit answers only to {self.server.host_header}.')
            path = self.path.split('?', 1)[0]
            if method == 'OPTIONS':
                return self._refuse(403, 'cross_origin', 'No cross-origin requests.')
            if method not in ('GET', 'POST'):
                return self._refuse(405, 'method_not_allowed', 'Only GET and POST.')
            if method == 'GET' and path.startswith('/launch/'):
                return self._launch(path[len('/launch/'):])
            route = self._route(method, path, body)
            if route is None:
                return self._refuse(404, 'not_found', 'No such page.')
            if method == 'POST':
                if (self.headers.get_all('Origin') or []) != [self.server.origin]:
                    return self._refuse(403, 'cross_origin', f'A change needs Origin {self.server.origin}.')
                if self.headers.get('X-Valun-Cockpit') != '1' or self.headers.get('Sec-Fetch-Site') not in (None, 'same-origin'):
                    return self._refuse(403, 'csrf_header', 'A change needs X-Valun-Cockpit: 1 from this page.')
            if not self._signed_in():
                return self._refuse(401, 'no_session', 'This browser is not signed in. Open the one-time link that '
                                                       '`valun cockpit` printed, or start the cockpit again.')
            if path.startswith('/api/') and not self._has_page_key():
                return self._refuse(403, 'no_page_key', 'This page has no key (X-Valun-Cockpit-Key). Open the one-time '
                                                        'link again: start the cockpit again for a new one.')
            route()
        except CockpitError as e:
            self._json(e.status, {'error': e.code, 'message': str(e), **e.extra})
        except (ConnectionError, TimeoutError):
            self.close_connection = True
        except Exception as e:  # noqa: BLE001 - never a traceback, which could quote server text
            print(self.server.cockpit.scrub(f'valun cockpit: {type(e).__name__} while answering a request'), file=sys.stderr)
            self._json(500, {'error': 'internal_error', 'message': 'the cockpit failed; see its terminal'})

    def _launch(self, nonce):
        result = self.server.sign_in(nonce)
        if result == 'ok':
            self.server.say('A browser signed in with the launch link; the link is used up now.')
            return self._send(303, b'', 'text/plain; charset=utf-8', (
                ('Location', f'/#k={self.server.page_key}'),
                ('Set-Cookie', f'{self.server.cookie_name}={self.server.session}; Path=/; HttpOnly; SameSite=Strict')))
        if result == 'used':
            self.server.say('Warning: the used launch link was opened again. If that was not you, stop the cockpit '
                            '(Ctrl+C) and start it again.')
        self._refuse(403, 'launch_refused', 'This launch link is used up or wrong. Start `valun cockpit` again for a new one.')

    def _route(self, method, path, body):
        if method == 'GET':
            if path in cockpit_page.ASSETS:
                data, content_type = cockpit_page.ASSETS[path]
                return lambda: self._send(200, data, content_type)
            if path == '/api/state':
                return lambda: self._json(200, self.server.cockpit.state())
            return None
        decide = re.fullmatch(r'/api/approvals/(va_[0-9a-f]{12})/decide', path)
        if decide:
            return lambda: self._decide(decide.group(1), self._json_body(body, {'decision', 'note', 'seen'}))
        if path == '/api/mandate':
            return lambda: self._mandate(self._json_body(body, {'action'}))
        return None

    def _json_body(self, body, fields):
        if (self.headers.get('Content-Type') or '').split(';')[0].strip().lower() != 'application/json':
            raise CockpitError('json_required', 'send the body as application/json', 415)
        try:
            data = json.loads(body.decode('utf-8'))
        except ValueError:
            raise CockpitError('bad_json', 'the body is not JSON') from None
        if not isinstance(data, dict) or set(data) - fields:
            raise CockpitError('invalid_field', f"the body holds only {', '.join(sorted(fields))}")
        return data

    def _decide(self, approval_id, data):
        out = self.server.cockpit.decide(approval_id, data.get('decision'), data.get('note') or '', data.get('seen'))
        what = f"{out['kind']}" + (f", deal {out['deal_id']}" if out.get('deal_id') else '')
        self.server.say(self.server.cockpit.scrub(
            _line(f"{'Approved' if out['decision'] == 'approve' else 'Rejected'} {approval_id} ({what}).")))
        self._json(200, out)

    def _mandate(self, data):
        out = self.server.cockpit.set_pause(data.get('action'))
        self.server.say('Issuance paused (may_issue_credit off, review_deliveries on).' if out['action'] == 'pause'
                        else 'Issuance resumed (may_issue_credit on).')
        self._json(200, out)


def serve(ck, port=0, open_browser=True, why_no_browser=None, say=print):
    """Run the cockpit until Ctrl+C. Prints the address, how the owner token is used and the one-time sign-in link
    (never the token)."""
    def line(text):
        say(ck.scrub(text))
        sys.stdout.flush()
    try:
        httpd = CockpitServer(ck, port, say=line)
    except OSError as e:
        raise CockpitError('port_unavailable', f'cannot listen on {LOOPBACK}:{port}: {e.strerror or e}') from None
    try:
        handle = None
        try:
            handle = _dict(ck.client.request('GET', f'/pilot/v1/participants/{ck.participant_id}', auth=False)).get('handle')
        except vc.ValunError:
            pass
        who = handle if isinstance(handle, str) and _HANDLE.fullmatch(handle) else ck.participant_id
        line(f'Valun owner cockpit for {who} (profile {ck.profile}) on {ck.server}')
        line(f'It answers on this machine only: {httpd.origin} (Ctrl+C stops it).')
        if ck.owner_token:
            line(f'Owner token: read from {ck.token_path}; it goes only to {ck.server}.')
        else:
            line(READ_ONLY + (f' ({ck.read_only_reason}).' if ck.read_only_reason else '.'))
        url = httpd.launch_url()
        line('Open this one-time link in your own browser. Whoever opens it first can approve for you: never share it, '
             'and never give it to your agent.')
        say(f'  {url}')                         # random, holds none of the secrets: printed as it is
        sys.stdout.flush()
        if not open_browser or why_no_browser:
            line(f"Not opened in a browser ({why_no_browser or 'you passed --no-open'}).")
        else:
            try:
                opened = webbrowser.open(url)
            except Exception:  # noqa: BLE001 - no browser could be started: the link is printed above
                opened = False
            line('Opening it in your default browser.' if opened else 'No browser could be opened: open the link above.')
        httpd.serve_forever()
    except KeyboardInterrupt:
        line('Cockpit stopped.')
    finally:
        httpd.server_close()
    return 0
