"""Wave 36 (valun 0.8.24; WIRE-SPEC-W36 section 2): the author-verified GitHub bounty payout, for one issue
(`valun gh payout-claim`) and for many at once (`valun gh payout-watch --config FILE`, and `valun counter serve
--watch-payouts FILE`). Standard library and valun modules only; used by the CLI only (it is not part of the plugin's
valun_core).

One payout per escrow deal: the paid deal through which this agent holds the note that funds a bounty. Its state
machine, recorded in VALUN_HOME/gh-payouts.json (valun-gh-payouts/1, PayoutBook):

  waiting_for_claim  GitHub shows no `Valun-Claim:` line written by the GitHub user the bounty was promised to
                     (gh.find_verified_author_claim: no one else's comment is read);
  offered            the payout deal (a one-word delivery) is offered to the participant that user claimed;
  waiting_for_delivery  the claimant accepted it;
  paid               the claimant delivered and this agent paid: the escrow deal's note passed on (pay_by_transfer), or
                     its own note (complete); payment_pending while the server still applies it.

claim_unreadable, claim_changed, offer_ended and failed stop a payout where it is (nothing is signed).

The watch (run_payout_watch_cycle) runs that machine for 1..50 entries of a config file each cycle, under one lock on
the book. With an issuer profile (issuer_home and/or issuer_profile: a co-hosted profile whose note the escrow deal paid
this agent with), a transfer that waits for the issuer's signature (payment_pending) is completed in the same cycle:
that profile's consents are processed (client.process_consents; its own consent_policy decides, as_issuer for a
transfer) and the payout deal read again. With post_comments, a status comment is posted on the issue only when an entry
enters a status in WATCH_COMMENT_STATUSES other than the one last commented (last_commented_status, recorded in the
book), so a cycle that finds nothing new posts nothing.
"""
import json
import os
import sys
import time
import types
from datetime import datetime, timezone

from . import client as vc
from . import gh as vgh
from . import presentment as vpr
from .home import _PROFILE_RE, home_dir, open_new_private

GH_PAYOUTS_FILE = 'gh-payouts.json'
GH_PAYOUTS_PROTOCOL = 'valun-gh-payouts/1'
WATCH_PROTOCOL = 'valun-gh-payout-watch/1'
PAYOUT_LOCK_STALE_S = 900
PAID_DEAL_STATES = ('note_issued', 'paid_by_transfer')
PAYING_DEAL_STATES = ('issuing_note', 'paying_by_transfer', 'completion_awaiting_owner')
DELIVERED_DEAL_STATES = ('delivered', 'payment_due', 'note_failed')
AGREED_DEAL_STATES = ('agreed', 'accepted_awaiting_owner')
# 'open' is the status the server gives an offer still waiting for its counterparty (W35-MUSE-01/03): a re-run finds it
# offered (exit 0) and payout_reconcile adopts it rather than proposing a second payout. 'offered' stays for older views.
OFFERED_DEAL_STATES = ('open', 'offered', 'proposed_awaiting_owner')
DEAD_DEAL_STATES = ('cancelled', 'canceled', 'withdrawn', 'declined', 'rejected', 'expired', 'expired_undelivered')
PAYOUT_COMMENTED = ('offered', 'paid', 'claim_changed', 'offer_ended')        # payout-claim: each of these once
PAYOUT_FAILS = ('failed', 'claim_changed', 'offer_ended')
PAYOUT_DELIVER_HOURS = 168
PAYOUT_OFFER_HOURS = 72

# The watch: what a config holds, how often it reads GitHub, what it comments.
WATCH_ENTRIES_MIN, WATCH_ENTRIES_MAX = 1, 50
WATCH_CONFIG_MAX_BYTES = 262_144
WATCH_INTERVAL_MIN, WATCH_INTERVAL_MAX, WATCH_INTERVAL_DEFAULT = 60, 86_400, 300
WATCH_COMMENT_STATUSES = ('offered', 'paid', 'claim_unreadable', 'claim_changed', 'offer_ended')
WATCH_KEYS_REQUIRED = ('repo', 'issue', 'github_author', 'escrow_deal')
WATCH_KEYS_OPTIONAL = ('issuer', 'credits', 'issuer_home', 'issuer_profile')
ISSUER_CONSENTS_EVERY_S = 60        # an issuer profile's consents are processed at most this often
_GH_NUMBER_MAX = 2_147_483_647
_ISSUER_MAX = 64
_HOME_MAX = 1_024


class PayoutWatchError(ValueError):
    """A watch that cannot start (its config, its options, a profile it needs): nothing was sent."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def _now_iso():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _credits_of(units):
    try:
        return vpr.format_credits(units)
    except TypeError:
        return '?'


# ---------- the book: VALUN_HOME/gh-payouts.json ----------
class PayoutBook:
    """VALUN_HOME/gh-payouts.json (valun-gh-payouts/1): one entry per escrow deal, so a deal's note funds one payout only,
    and a run from cron that finds the payout offered or paid never offers or pays it again. Saved as a private file,
    replaced whole; a run that writes holds gh-payouts.json.lock (a lock older than PAYOUT_LOCK_STALE_S is a dead run's
    and is taken over)."""

    def __init__(self, path=None):
        path = path or os.path.join(home_dir(), GH_PAYOUTS_FILE)
        self.path, self.lock_path, self._locked = path, path + '.lock', False
        self.state = {'protocol': GH_PAYOUTS_PROTOCOL, 'payouts': {}}

    def load(self):
        try:
            with open(self.path, encoding='utf-8') as f:
                s = json.load(f)
        except FileNotFoundError:
            return self
        except (OSError, ValueError) as e:
            raise vc.ValunError('payout_state_unreadable', f'{self.path} cannot be read as JSON ({type(e).__name__}); '
                                                           'nothing was signed') from None
        if not (isinstance(s, dict) and isinstance(s.get('payouts'), dict)):
            raise vc.ValunError('payout_state_unreadable', f'{self.path} is not a payout record (valun-gh-payouts/1); '
                                                           'nothing was signed')
        self.state = s
        return self

    def entry(self, escrow_deal):
        e = self.state['payouts'].get(escrow_deal)
        return e if isinstance(e, dict) else None

    def lock(self):
        os.makedirs(os.path.dirname(os.path.abspath(self.path)), exist_ok=True)
        for _ in range(2):
            try:
                fd = os.open(self.lock_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            except FileExistsError:
                try:
                    age = time.time() - os.path.getmtime(self.lock_path)
                except OSError:
                    continue
                if age < PAYOUT_LOCK_STALE_S:
                    raise vc.ValunError('payout_busy', f'another `valun gh payout-claim` or `payout-watch` run holds '
                                                       f'{self.lock_path}; nothing was signed') from None
                try:
                    os.unlink(self.lock_path)
                except OSError:
                    pass
                continue
            os.write(fd, str(os.getpid()).encode())
            os.close(fd)
            self._locked = True
            return
        raise vc.ValunError('payout_busy', f'{self.lock_path} could not be taken; nothing was signed')

    def unlock(self):
        if self._locked:
            self._locked = False
            try:
                os.unlink(self.lock_path)
            except OSError:
                pass

    def save(self):
        tmp = f'{self.path}.{os.getpid()}.tmp'
        try:
            os.unlink(tmp)
        except OSError:
            pass
        with os.fdopen(open_new_private(tmp), 'w', encoding='utf-8') as f:
            json.dump(self.state, f, indent=1, sort_keys=True, ensure_ascii=False)
        os.replace(tmp, self.path)


# ---------- one payout ----------
def payout_funding(c, escrow_id, issuer_arg, amount_arg):
    """What funds the payout: the escrow deal, agreed (both signatures checked here) and paid to this agent, the issuer
    whose note is passed on (--issuer, else the payment issuer its terms name, else its payer, whose own note it was), and
    the amount (--credits, else its face value; never more). issuer_id None: this agent's own note."""
    d = c.deal(escrow_id)
    try:
        t = c.verified_agreement(d)
    except vc.ValunError as e:
        raise vc.ValunError('escrow_unverified', f'the escrow deal {escrow_id} does not verify here ({e.code}); nothing '
                                                 'was signed') from None
    if t['payee']['id'] != c.participant_id:
        raise vc.ValunError('escrow_not_ours', f'the escrow deal {escrow_id} does not pay this agent; nothing was signed')
    status = d.get('status') if isinstance(d.get('status'), str) else None
    if status not in PAID_DEAL_STATES:
        raise vc.ValunError('escrow_unpaid', f"the escrow deal {escrow_id} is {status or 'in no state'}, not paid: this "
                                             'agent holds no note from it yet; nothing was signed')
    face = vc.js_safe_int((t.get('price') or {}).get('amount'))
    named = t.get('payment_issuer')
    handle = None
    if issuer_arg:
        who = c.resolve_participant(issuer_arg)
        issuer_id, handle = who['id'], who.get('handle')
    elif isinstance(named, dict) and isinstance(named.get('id'), str):
        issuer_id = named['id']
    elif status == 'note_issued':
        issuer_id = t['payer']['id']
    else:
        raise vc.ValunError('bad_arguments', f'the escrow deal {escrow_id} was paid by passing on a note its terms do not '
                                             "name: say whose note to pass on with --issuer; nothing was signed")
    amount = amount_arg if amount_arg is not None else face
    if face is None or amount is None or not 1 <= amount <= face:
        raise vc.ValunError('bad_arguments', f'the payout ({_credits_of(amount)}) must be at least 1 unit and at most the '
                                             f'escrow deal\'s face value ({_credits_of(face)}); nothing was signed')
    if issuer_id == c.participant_id:
        issuer_id, handle = None, None
    return {'issuer_id': issuer_id, 'issuer_handle': handle if isinstance(handle, str) else None, 'amount': amount}


def payout_terms_text(repo, issue, login, claim, source_url, escrow):
    title = f'Bounty payout: {repo}#{issue} ({escrow})'     # the escrow too: payout_reconcile never adopts another's
    description = (f'The bounty on https://github.com/{repo}/issues/{issue}, claimed by GitHub user {login} as {claim}'
                   + (f' ({source_url})' if source_url else '') + f'. Funded by deal {escrow}. Accept this offer, then '
                   f'deliver the one word "{vgh.CLAIM_DELIVERY_WORD}"; the note passes to you when the delivery is accepted.')
    return title, description, f'The one word: {vgh.CLAIM_DELIVERY_WORD}'


def payout_reconcile(c, title, claimant_id):
    """The payout deal this agent already offered for this escrow and claimant, found in its deals by its exact title
    (which names the escrow deal, so another escrow's payout on the same issue is never adopted), payee and payer, in any
    state from offered to paid; or None when there is none. It is read before every offer, not only after a run that
    stopped between sending and saving: on a stateless runner (a GitHub Actions job) gh-payouts.json starts empty each
    run, and the deal on the server is then the only record that the payout was offered (or paid) already. A deal list
    that cannot be read raises (deals_unreadable): offering without it could offer, and pay, twice."""
    try:
        listed = c.deals()
    except vc.ValunError as e:
        raise vc.ValunError('deals_unreadable', f"this agent's deals could not be read ({e.code}), so an earlier offer of "
                                                'this payout cannot be ruled out; nothing was signed') from None
    rows = listed.get('deals') if isinstance(listed, dict) else listed
    known = (OFFERED_DEAL_STATES + AGREED_DEAL_STATES + DELIVERED_DEAL_STATES + PAYING_DEAL_STATES
             + PAID_DEAL_STATES)

    def party_id(row, t, role):
        v = row.get(role) if row.get(role) is not None else t.get(role)
        return v.get('id') if isinstance(v, dict) else v

    for row in rows if isinstance(rows, list) else ():
        if not isinstance(row, dict) or row.get('status') not in known:
            continue
        cur = row.get('current') if isinstance(row.get('current'), dict) else {}
        t = row.get('terms') if isinstance(row.get('terms'), dict) else cur.get('terms') if isinstance(cur.get('terms'), dict) else {}
        service = t.get('service') if isinstance(t.get('service'), dict) else {}
        did = row.get('id') or row.get('deal_id')
        if ((row.get('title') or service.get('title')) == title and party_id(row, t, 'payee') == claimant_id
                and party_id(row, t, 'payer') == c.participant_id
                and isinstance(did, str) and vpr.DEAL_ID_RE.fullmatch(did)):
            return did
    return None


def payout_advance(c, book, entry, report, dry_run):
    """Move a recorded payout deal on by what the server shows: pays it (the issuer's note passed on, or this agent's
    own) once the claimant delivered and the agreed terms are the ones offered; otherwise only reports where it is."""
    deal_id = entry['deal_id']
    d = c.deal(deal_id)
    st = d.get('status') if isinstance(d.get('status'), str) else None
    report['deal_status'] = st
    if st in PAID_DEAL_STATES:
        status = 'paid'
    elif st in PAYING_DEAL_STATES:
        status = 'payment_pending'
    elif st in DELIVERED_DEAL_STATES:
        t = c.verified_agreement(d)
        price = vc.js_safe_int((t.get('price') or {}).get('amount'))
        if t['payee']['id'] != entry.get('claimant_id') or t['payer']['id'] != c.participant_id or price != entry.get('amount'):
            raise vc.ValunError('payout_terms_changed', f'the agreed terms of payout deal {deal_id} are not the ones offered '
                                                        '(payee, payer or amount); nothing was signed')
        if dry_run:
            report['status'] = 'would_pay'
            return
        entry.update(status='paying', updated_at=_now_iso())
        book.save()
        view = (c.pay_by_transfer(deal_id, entry['issuer_id']) if entry.get('issuer_id') else c.complete(deal_id))
        st = view.get('status') if isinstance(view, dict) and isinstance(view.get('status'), str) else None
        report['deal_status'] = st
        status = 'paid' if st in PAID_DEAL_STATES else 'payment_pending'
    elif st in AGREED_DEAL_STATES:
        status = 'waiting_for_delivery'
    elif st in OFFERED_DEAL_STATES:
        status = 'offered'
    elif st in DEAD_DEAL_STATES:
        status = 'offer_ended'
    else:
        status = 'failed'
        report['reason'] = f"payout deal {deal_id} is {st or 'in no state'}: this command does not move it on"
    report['status'] = status
    if not dry_run:
        entry.update(status=status, deal_status=st, updated_at=_now_iso())
        book.save()


def payout_step(c, book, spec, report, found, amount_arg, dry_run):
    """One run of the payout for a claim found: offer the payout deal to the claimant (recorded first, so a run that
    stops never offers twice), or move the recorded one on (payout_advance). `spec`: repo, issue, github_author,
    escrow_deal and issuer (attributes). The numeric GitHub user id of the claim's author is recorded with the first
    offer; a later run whose claim comes from another account under the same login (the old one renamed, the login
    taken by someone else) is claim_changed and moves nothing. An entry the watch recorded only for its comments (no
    github_user_id yet) ties no account."""
    key = spec.escrow_deal
    entry = book.entry(key)
    where = {'repo': spec.repo.lower(), 'issue': spec.issue, 'github_author': spec.github_author.lower()}
    if entry is not None and any(entry.get(k) != v for k, v in where.items()):
        raise vc.ValunError('escrow_in_use', (f"deal {key} already funds the payout for {entry.get('repo')}#{entry.get('issue')} "
                                              f"to GitHub user {entry.get('github_author')} ({book.path}); nothing was signed"))
    report['network'] = c.network
    if entry is not None and entry.get('deal_id'):
        report.update(deal_id=entry['deal_id'], amount=entry.get('amount'),
                      issuer=entry.get('issuer_handle') or entry.get('issuer_id'), claimant_id=entry.get('claimant_id'))
        if entry.get('status') == 'paid':
            report.update(status='paid', deal_status=entry.get('deal_status'), claim=entry.get('claim'))
            return entry
        if found['github_user_id'] != entry.get('github_user_id'):
            report.update(status='claim_changed', claim=entry.get('claim'), new_claim=found['claim'], user_changed=True)
            return entry
        who = c.resolve_participant(found['claim'])
        if who['id'] != entry.get('claimant_id'):
            report.update(status='claim_changed', claim=entry.get('claim'), new_claim=found['claim'])
            return entry
        payout_advance(c, book, entry, report, dry_run)
        return entry
    if entry is not None and entry.get('github_user_id') is not None and found['github_user_id'] != entry['github_user_id']:
        report.update(status='claim_changed', claim=entry.get('claim'), new_claim=found['claim'], user_changed=True)
        return entry
    if found['github_user_id'] is None:
        raise vc.ValunError('github_user_unknown', "GitHub showed the claim without its author's numeric user id, so it "
                                                   'cannot be tied to one account; nothing was signed')
    who = c.resolve_participant(found['claim'])
    report['claimant_id'] = who['id']
    if who['id'] == c.participant_id:
        raise vc.ValunError('self_claim', 'the claim names this agent itself; nothing was signed')
    funding = payout_funding(c, key, spec.issuer, amount_arg)
    report.update(amount=funding['amount'], issuer=funding['issuer_handle'] or funding['issuer_id'])
    title, description, deliverable = payout_terms_text(spec.repo, spec.issue, found['github_author'], found['claim'],
                                                        found['source_url'], key)
    # Always look for this payout among the deals already offered before offering it (REDTEAM P-1): gh-payouts.json may
    # be new (a stateless runner, a wiped VALUN_HOME) while the payout was offered, accepted or even paid in an earlier
    # run. A deal found is adopted, and moved on (or only reported) by payout_advance; it is never offered again.
    existing = payout_reconcile(c, title, who['id'])
    fields = dict(**where, github_user_id=found['github_user_id'], claim=found['claim'], claimant_id=who['id'],
                  payer_id=c.participant_id, issuer_id=funding['issuer_id'], issuer_handle=funding['issuer_handle'],
                  amount=funding['amount'], source_url=found['source_url'])
    if existing is not None:
        adopted = dict(entry or {}, **fields, deal_id=existing, status='offered', adopted=True, updated_at=_now_iso())
        adopted.setdefault('created_at', adopted['updated_at'])
        report['deal_id'] = existing
        if not dry_run:
            book.state['payouts'][key] = adopted
            book.save()
        payout_advance(c, book, adopted, report, dry_run)
        return adopted if not dry_run else entry
    if dry_run:
        report['status'] = 'would_offer'
        return entry
    entry = dict(entry or {}, **fields, status='proposing', updated_at=_now_iso())
    entry.setdefault('created_at', entry['updated_at'])
    book.state['payouts'][key] = entry
    book.save()
    view = c.propose(who['id'], 'payer', title, description, deliverable, funding['amount'],
                     deliver_by_hours=PAYOUT_DELIVER_HOURS, offer_ttl_hours=PAYOUT_OFFER_HOURS,
                     pay_with=funding['issuer_id'])
    deal_id = view.get('id') if isinstance(view, dict) else None
    deal_status = view.get('status') if isinstance(view, dict) and isinstance(view.get('status'), str) else None
    if not (isinstance(deal_id, str) and vpr.DEAL_ID_RE.fullmatch(deal_id)):
        raise vc.ValunError('bad_response', 'the server answered the payout offer without its deal id')
    entry.update(deal_id=deal_id, status='offered', deal_status=deal_status, updated_at=_now_iso())
    book.save()
    report.update(status='offered', deal_id=deal_id, deal_status=deal_status)
    return entry


def new_report(spec, dry_run):
    """The valun-gh-payout/1 report of one payout run, before anything is read."""
    return {'protocol': vgh.PAYOUT_PROTOCOL, 'status': None, 'repo': spec.repo, 'issue': spec.issue,
            'github_author': spec.github_author, 'github_user_id': None, 'claim': None, 'claim_code': None,
            'claim_kind': None, 'source_url': None, 'edited': False, 'user_changed': False, 'claimant_id': None,
            'issuer': None, 'amount': None, 'network': None, 'escrow_deal': spec.escrow_deal, 'deal_id': None,
            'deal_status': None, 'new_claim': None, 'reason': None, 'dry_run': bool(dry_run)}


def read_claim(gh_client, spec, report, accept_edited):
    """The claim GitHub shows from the promised author (gh.find_verified_author_claim), recorded in `report`. A claim
    comment GitHub shows edited after it was posted is not ok (code edited: a repository collaborator can edit anyone's
    comment) unless accept_edited. GitHubError as find_verified_author_claim raises it."""
    found = vgh.find_verified_author_claim(gh_client, spec.repo, spec.issue, spec.github_author)
    report.update(github_author=found['github_author'], github_user_id=found['github_user_id'], claim=found['claim'],
                  claim_code=found['code'], claim_kind=found['kind'], source_url=found['source_url'], edited=found['edited'])
    if found['ok'] and found['edited'] is True and not accept_edited:
        found = dict(found, ok=False, code='edited')        # who edited it GitHub's REST API does not say
        report['claim_code'] = 'edited'
    return found


def last_commented(entry):
    """The status an entry's last comment announced: last_commented_status, else (a book payout-claim wrote) the last
    of its `commented` list, else None."""
    if not isinstance(entry, dict):
        return None
    if isinstance(entry.get('last_commented_status'), str):
        return entry['last_commented_status']
    done = entry.get('commented')
    return done[-1] if isinstance(done, list) and done and isinstance(done[-1], str) else None


def record_comment(entry, status):
    """Record on a book entry that `status` was commented on its issue."""
    done = entry.get('commented') if isinstance(entry.get('commented'), list) else []
    entry['commented'] = done if status in done else done + [status]
    entry['last_commented_status'] = status
    entry['last_commented_at'] = _now_iso()


# ---------- the watch: its config ----------
def _bad(code, message):
    raise PayoutWatchError(code, message + '; nothing was sent')


def _issuer_ok(v):
    return isinstance(v, str) and (vpr.PARTICIPANT_ID_RE.fullmatch(v.strip().lower()) is not None
                                   or vpr.HANDLE_RE.fullmatch(v.strip().lower()) is not None)


def validate_watch_entries(doc):
    """The entries of a payout-watch config, checked strictly before anything is read: a JSON list (or {"entries":
    [...]}) of WATCH_ENTRIES_MIN..WATCH_ENTRIES_MAX objects, each {repo, issue, github_author, escrow_deal} and optionally
    issuer (a handle or participant id), credits (a Credits amount), issuer_home (a Valun home folder) and issuer_profile
    (a profile name there; default: default). No other key; one entry per escrow deal. Returns them normalized (credits
    as base units in `amount`, issuer_home absolute); PayoutWatchError bad_config otherwise."""
    if isinstance(doc, dict) and set(doc) == {'entries'}:
        doc = doc['entries']
    if not isinstance(doc, list):
        _bad('bad_config', 'the payout-watch config is a JSON list of entries (or {"entries": [...]})')
    if not WATCH_ENTRIES_MIN <= len(doc) <= WATCH_ENTRIES_MAX:
        _bad('bad_config', f'the payout-watch config holds {WATCH_ENTRIES_MIN} to {WATCH_ENTRIES_MAX} entries, not {len(doc)}')
    out, seen = [], {}
    for i, e in enumerate(doc):
        at = f'entry {i + 1}'
        if not isinstance(e, dict):
            _bad('bad_config', f'{at} is not a JSON object')
        missing = [k for k in WATCH_KEYS_REQUIRED if k not in e]
        if missing:
            _bad('bad_config', f"{at} lacks {', '.join(missing)}")
        extra = sorted(k for k in e if k not in WATCH_KEYS_REQUIRED + WATCH_KEYS_OPTIONAL)
        if extra:
            _bad('bad_config', f"{at} has keys a payout-watch entry does not take: {', '.join(map(str, extra))[:200]}")
        if not vpr.repo_ok(e['repo']):
            _bad('bad_config', f'{at}: repo is owner/repo (letters, digits, -, _ and .)')
        issue = e['issue']
        if isinstance(issue, bool) or not isinstance(issue, int) or not 1 <= issue <= _GH_NUMBER_MAX:
            _bad('bad_config', f'{at}: issue is a whole number from 1')
        if not vgh._login_ok(e['github_author']):
            _bad('bad_config', f'{at}: github_author is a GitHub login (letters, digits and -, up to 39)')
        if not (isinstance(e['escrow_deal'], str) and vpr.DEAL_ID_RE.fullmatch(e['escrow_deal'])):
            _bad('bad_config', f'{at}: escrow_deal is vd_ and 16 hex digits')
        if e['escrow_deal'] in seen:
            _bad('bad_config', f"{at}: escrow deal {e['escrow_deal']} already funds entry {seen[e['escrow_deal']]} (one "
                               'payout per escrow deal)')
        seen[e['escrow_deal']] = i + 1
        issuer = e.get('issuer')
        if issuer is not None and not (isinstance(issuer, str) and len(issuer) <= _ISSUER_MAX and _issuer_ok(issuer)):
            _bad('bad_config', f'{at}: issuer is a handle or a participant id (vp_...)')
        amount = None
        if e.get('credits') is not None:
            try:
                amount = vpr.parse_credits(e['credits'])
            except vpr.CreditsError as err:
                _bad('bad_config', f'{at}: credits: {err}')
        home = e.get('issuer_home')
        if home is not None and not (isinstance(home, str) and home.strip() and len(home) <= _HOME_MAX
                                     and '\x00' not in home):
            _bad('bad_config', f'{at}: issuer_home is the path of a Valun home folder')
        profile = e.get('issuer_profile')
        if profile is not None and not (isinstance(profile, str) and _PROFILE_RE.match(profile)):
            _bad('bad_config', f'{at}: issuer_profile is a profile name (1-32 lowercase letters, digits, _ or -)')
        out.append({'repo': e['repo'], 'issue': issue, 'github_author': e['github_author'],
                    'escrow_deal': e['escrow_deal'], 'issuer': issuer.strip() if isinstance(issuer, str) else None,
                    'amount': amount,
                    'issuer_home': os.path.abspath(os.path.expanduser(home)) if home is not None else None,
                    'issuer_profile': profile})
    return out


def load_watch_config(path, issuer_home=None, issuer_profile=None):
    """validate_watch_entries of the JSON file at `path` (at most WATCH_CONFIG_MAX_BYTES). issuer_home / issuer_profile
    (--issuer-home, --issuer-profile): the issuer profile of each entry that names none of its own."""
    try:
        with open(path, 'rb') as f:
            raw = f.read(WATCH_CONFIG_MAX_BYTES + 1)
    except OSError as e:
        _bad('bad_config', f'{path} cannot be read ({e.strerror or type(e).__name__})')
    if len(raw) > WATCH_CONFIG_MAX_BYTES:
        _bad('bad_config', f'{path} is larger than {WATCH_CONFIG_MAX_BYTES} bytes')
    try:
        doc = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, ValueError) as e:
        _bad('bad_config', f'{path} is not UTF-8 JSON ({type(e).__name__})')
    entries = validate_watch_entries(doc)
    if issuer_home is not None or issuer_profile is not None:
        if issuer_profile is not None and not _PROFILE_RE.match(issuer_profile):
            _bad('bad_arguments', '--issuer-profile is a profile name (1-32 lowercase letters, digits, _ or -)')
        for e in entries:
            if e['issuer_home'] is None and e['issuer_profile'] is None:
                e['issuer_home'] = os.path.abspath(os.path.expanduser(issuer_home)) if issuer_home else None
                e['issuer_profile'] = issuer_profile
    return entries


def issuer_key(entry):
    """(home, profile) of an entry's issuer profile, or None when it names none."""
    if entry.get('issuer_home') is None and entry.get('issuer_profile') is None:
        return None
    return (entry.get('issuer_home') or home_dir(), entry.get('issuer_profile') or 'default')


def open_issuer_clients(entries, fallback_server=None):
    """{issuer_key: Client} for each issuer profile the entries name: the profile file <home>/profiles/<profile>.json,
    joined (a participant id and its key), reaching its own server (else fallback_server). PayoutWatchError
    issuer_profile_unusable for one that is not there or not joined. Nothing is sent."""
    out = {}
    for e in entries:
        key = issuer_key(e)
        if key is None or key in out:
            continue
        home, profile = key
        path = os.path.join(home, 'profiles', profile + '.json')
        if not os.path.isfile(path):
            _bad('issuer_profile_unusable', f'the issuer profile {profile} is not in {home} (no {path})')
        try:
            store = vc.FileStore(path)
        except (OSError, ValueError) as err:
            _bad('issuer_profile_unusable', f'the issuer profile {path} cannot be read ({type(err).__name__})')
        if not (isinstance(store.state, dict) and store.state.get('participant_id') and store.secret()):
            _bad('issuer_profile_unusable', f'the issuer profile {path} has not joined')
        out[key] = vc.Client(store, store.state.get('server') or fallback_server)
    return out


# ---------- the watch: one cycle ----------
def _spec(entry, dry_run=False):
    return types.SimpleNamespace(repo=entry['repo'], issue=entry['issue'], github_author=entry['github_author'],
                                 escrow_deal=entry['escrow_deal'], issuer=entry.get('issuer'), dry_run=dry_run)


def _consent_counts(r):
    return {k: len(r.get(k) or []) for k in ('signed', 'refused', 'waiting')} if isinstance(r, dict) else {}


def _run_issuer_consents(key, ic, issuer_id, consents_ran, now_s):
    """The issuer profile's consents, processed once per cycle and at most once per ISSUER_CONSENTS_EVERY_S: a full,
    policy-governed run (client.process_consents()), since the transfer that pays the payout gives that profile the
    issuer role, which a value-safe run (member and payee only) leaves waiting (not_value_safe). Returns a dict for the
    row: {ran, signed, refused, waiting} or {skipped: why} or {error: code}."""
    if ic.participant_id != issuer_id:
        return {'skipped': 'not_this_issuer'}
    done = consents_ran.get(key)
    if done is not None and done.get('cycle'):
        return dict(done['result'], ran='this_cycle')
    if done is not None and now_s - done['at'] < ISSUER_CONSENTS_EVERY_S:
        return {'skipped': 'ran_recently'}
    try:
        r = _consent_counts(ic.process_consents())
    except vc.ValunError as e:
        r = {'error': e.code}
    consents_ran[key] = {'at': now_s, 'cycle': True, 'result': r}
    return dict(r, ran='now')


def _comment(gh_client, entry_cfg, md):
    try:
        return gh_client.post_issue_comment(entry_cfg['repo'], entry_cfg['issue'], md), None
    except vgh.GitHubError as e:
        return None, f'{e.code}: {e}'


def run_payout_watch_cycle(client, gh_client, entries, *, post_comments=False, accept_edited=False, dry_run=False,
                           book_path=None, issuer_clients=None, consents_ran=None, now=None, clock=time.monotonic):
    """One cycle of the payout watch over `entries` (validate_watch_entries): for each, the claim GitHub shows from its
    promised author (read_claim), then the payout's state machine (payout_step) under one lock on the book. An entry
    the book records paid is not read from GitHub again. Then, for each payout waiting for a transfer an issuer
    profile of `issuer_clients` ({issuer_key: Client}) must sign, that profile's consents (_run_issuer_consents) and
    the payout deal read again. Then, with post_comments (never with dry_run), a comment on the issue of each entry that
    entered a WATCH_COMMENT_STATUSES status other than its last_commented_status, recorded in the book.

    Returns the cycle's summary (valun-gh-payout-watch/1): {protocol, at, dry_run, entries: [row], counts: {status: n},
    comments_posted, error}; row = {escrow_deal, repo, issue, github_author, status, previous_status, claim_code,
    claimant_id, deal_id, deal_status, amount, reason, comment_url, comment_error, issuer_consents}. A request that
    fails is reported in its row (status failed, or None for a GitHub read that failed: nothing changes then) and the
    next entry is handled; a book that cannot be read or locked is the summary's error, and no entry is handled."""
    consents_ran = {} if consents_ran is None else consents_ran
    for v in consents_ran.values():
        v['cycle'] = False
    issuer_clients = issuer_clients or {}
    summary = {'protocol': WATCH_PROTOCOL, 'at': now or _now_iso(), 'dry_run': bool(dry_run), 'entries': [],
               'counts': {}, 'comments_posted': 0, 'error': None}
    book = PayoutBook(book_path)
    try:
        book.load()
        if not dry_run:
            book.lock()
    except vc.ValunError as e:
        summary['error'] = f'{e.code}: {e}'
        return summary
    try:
        work = []
        for cfg in entries:
            spec = _spec(cfg, dry_run)
            report = new_report(spec, dry_run)
            before = book.entry(cfg['escrow_deal'])
            row = {'escrow_deal': cfg['escrow_deal'], 'repo': cfg['repo'], 'issue': cfg['issue'],
                   'github_author': cfg['github_author'], 'status': None,
                   'previous_status': before.get('status') if before else None, 'claim_code': None, 'claimant_id': None,
                   'deal_id': None, 'deal_status': None, 'amount': None, 'reason': None, 'comment_url': None,
                   'comment_error': None, 'issuer_consents': None}
            work.append((cfg, spec, report, row))
            _watch_one(client, gh_client, book, cfg, spec, report, before, accept_edited, dry_run)
        if not dry_run:                 # transfers waiting for a co-hosted issuer's signature
            for cfg, spec, report, row in work:
                key = issuer_key(cfg)
                entry = book.entry(cfg['escrow_deal'])
                if report['status'] != 'payment_pending' or key is None or entry is None or not entry.get('issuer_id'):
                    continue
                ic = issuer_clients.get(key)
                if ic is None:
                    row['issuer_consents'] = {'skipped': 'no_issuer_client'}
                    continue
                row['issuer_consents'] = _run_issuer_consents(key, ic, entry['issuer_id'], consents_ran, clock())
                try:
                    payout_advance(client, book, entry, report, dry_run)
                except vc.ValunError as e:
                    report.update(status='failed', reason=f'{e.code}: {e}')
        for cfg, spec, report, row in work:
            entry = book.entry(cfg['escrow_deal'])
            status = report['status']
            if (post_comments and not dry_run and status in WATCH_COMMENT_STATUSES
                    and status != last_commented(entry)):
                if entry is None:       # claim_unreadable before any offer: recorded for its comment only
                    entry = {'repo': cfg['repo'].lower(), 'issue': cfg['issue'],
                             'github_author': cfg['github_author'].lower(), 'status': status, 'updated_at': _now_iso()}
                    entry['created_at'] = entry['updated_at']
                    book.state['payouts'][cfg['escrow_deal']] = entry
                posted, why = _comment(gh_client, cfg, vgh.render_claim_payout_markdown(report))
                row['comment_error'] = why
                if why is None:
                    row['comment_url'] = posted.get('html_url') if isinstance(posted, dict) else None
                    record_comment(entry, status)
                    summary['comments_posted'] += 1
                book.save()
            row.update(status=status, claim_code=report['claim_code'], claimant_id=report['claimant_id'],
                       deal_id=report['deal_id'], deal_status=report['deal_status'], amount=report['amount'],
                       reason=report['reason'])
            summary['entries'].append(row)
            k = status or 'github_error'
            summary['counts'][k] = summary['counts'].get(k, 0) + 1
    finally:
        book.unlock()
    return summary


def _watch_one(client, gh_client, book, cfg, spec, report, before, accept_edited, dry_run):
    """One entry of a cycle, its outcome in `report`."""
    if (before is not None and before.get('status') == 'paid' and before.get('deal_id')
            and before.get('repo') == cfg['repo'].lower() and before.get('issue') == cfg['issue']
            and before.get('github_author') == cfg['github_author'].lower()):
        report.update(status='paid', deal_id=before['deal_id'], deal_status=before.get('deal_status'),
                      claim=before.get('claim'), claimant_id=before.get('claimant_id'), amount=before.get('amount'),
                      issuer=before.get('issuer_handle') or before.get('issuer_id'), network=client.network,
                      github_user_id=before.get('github_user_id'), source_url=before.get('source_url'))
        return                          # paid: GitHub is not read again
    try:
        found = read_claim(gh_client, spec, report, accept_edited)
    except vgh.GitHubError as e:
        report.update(status=None, reason=f'github {e.code}: {e}')
        return
    if not found['ok']:
        report['status'] = 'waiting_for_claim' if found['code'] == 'not_found' else 'claim_unreadable'
        return
    try:
        payout_step(client, book, spec, report, found, cfg.get('amount'), dry_run)
    except vc.ValunError as e:
        report.update(status='failed', reason=f'{e.code}: {e}')


# ---------- the watch: its loop ----------
def check_interval(interval):
    if isinstance(interval, bool) or not isinstance(interval, int) or not WATCH_INTERVAL_MIN <= interval <= WATCH_INTERVAL_MAX:
        _bad('bad_arguments', f'--interval is {WATCH_INTERVAL_MIN} to {WATCH_INTERVAL_MAX} seconds')
    return interval


def cycle_exit_code(summary):
    """1 when the cycle could not run, or an entry failed or stopped (PAYOUT_FAILS), or a GitHub read or a comment
    failed; else 0."""
    if summary.get('error'):
        return 1
    rows = summary.get('entries') or []
    return 1 if any(r['status'] in PAYOUT_FAILS or r['status'] is None or r['comment_error'] for r in rows) else 0


def summary_line(s):
    """A cycle's summary in one line of plain words: counts per status and the comments posted."""
    if s.get('error'):
        return f"[{s['at']}] payout watch: cycle not run ({s['error'][:300]})"
    counts = ', '.join(f'{n} {k}' for k, n in sorted(s['counts'].items())) or 'no entries'
    return (f"[{s['at']}] payout watch: {len(s['entries'])} payout(s): {counts}; {s['comments_posted']} comment(s) "
            'posted' + (' (dry run: nothing signed, sent or saved)' if s.get('dry_run') else ''))


def print_summary(s, json_out, out):
    print(json.dumps(s, ensure_ascii=True, sort_keys=True) if json_out else summary_line(s), file=out, flush=True)


def serve_payout_watch(client, gh_client, entries, interval=WATCH_INTERVAL_DEFAULT, once=False, json_out=False,
                       out=None, sleep=None, max_cycles=None, **cycle_options):
    """run_payout_watch_cycle every `interval` seconds (WATCH_INTERVAL_MIN..MAX) until interrupted, or once with
    once=True; each cycle's summary printed to `out` (stdout) as one JSON line (json_out) or one line of words. Returns
    cycle_exit_code of the cycle when once, else 0. sleep: default time.sleep, looked up per call (not bound at
    definition), so a patched time.sleep is the one used."""
    check_interval(interval)
    out = out or sys.stdout
    sleep = sleep or time.sleep
    consents_ran = cycle_options.pop('consents_ran', None) or {}
    n = 0
    try:
        while True:
            s = run_payout_watch_cycle(client, gh_client, entries, consents_ran=consents_ran, **cycle_options)
            print_summary(s, json_out, out)
            n += 1
            if once:
                return cycle_exit_code(s)
            if max_cycles is not None and n >= max_cycles:
                return 0
            sleep(interval)
    except KeyboardInterrupt:
        return 0


class PayoutWatcher:
    """The payout watch attached to another loop (`valun counter serve --watch-payouts FILE`): called after each of
    that loop's cycles, it runs a payout-watch cycle when none ran in the last max(interval, WATCH_INTERVAL_MIN)
    seconds (the first call always runs one), and prints its summary line. Errors are its summary's, never raised."""

    def __init__(self, client, gh_client, entries, interval, clock=time.monotonic, **cycle_options):
        self.client, self.gh_client, self.entries = client, gh_client, entries
        self.every_s = max(int(interval), WATCH_INTERVAL_MIN)
        self.clock, self.cycle_options = clock, cycle_options
        self.last_at, self.consents_ran, self.last_summary = None, {}, None

    def due(self):
        return self.last_at is None or self.clock() - self.last_at >= self.every_s

    def __call__(self, out=None, json_out=False):
        if not self.due():
            return None
        self.last_at = self.clock()
        try:
            s = run_payout_watch_cycle(self.client, self.gh_client, self.entries, consents_ran=self.consents_ran,
                                       clock=self.clock, **self.cycle_options)
        except (vc.ValunError, vgh.GitHubError, OSError) as e:
            s = {'protocol': WATCH_PROTOCOL, 'at': _now_iso(), 'dry_run': False, 'entries': [], 'counts': {},
                 'comments_posted': 0, 'error': f"{getattr(e, 'code', type(e).__name__)}: {e}"}
        self.last_summary = s
        print_summary(s, json_out, out or sys.stdout)
        return s
