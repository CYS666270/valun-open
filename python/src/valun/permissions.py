"""What this agent signs by itself, per action: the per-action signing matrix and its diff (`valun permissions`).

Pure and deterministic: no clock, no network, no files. js/src/permissions.js mirrors it (same names, rows, words and
order; spec/vectors/wave32.json pins the two). permissions_matrix(mode, mandate, consents) answers, for each of the 15
actions an agent can take (ACTIONS), how it is signed under the approval mode `mode` (home.APPROVAL_MODES) with the
owner's mandate `mandate` (GET /me effective_limits or mandate; None: not read, the mode's own mandate assumed) and the
profile's local consent policy `consents` ({setoff, as_issuer, as_new_creditor, max_PC}; None: no policy, so every
consent role is off):

  disposition          signs_at_once (the agent signs and it takes effect, nobody is asked); asks_owner (the owner is
                       asked first: an approval form, or the terminal for `valun call`; declined, nothing is signed);
                       app_confirms (the MCP app's own tool confirmation is the only approval); held_for_owner (signed at
                       once, then held by the server in the owner console until the owner approves: console, or a
                       mandate that holds it); client_policy (a consent the client signs by itself when its policy and
                       the owner's mandate allow it); off (a consent role that is off: never signed by itself)
  signs_automatically  True when no person acts before the agent's key signs it (held_for_owner included: it is signed
                       at once, and only takes effect once approved)
  human_gate           None, 'owner_asked', 'app_confirmation' or 'owner_console': the person who acts before it takes
                       effect, if any
  cap_nanoerg          the cap that bounds it, in the network's unit (nanoERG on valun-testnet-1), from the mandate or
                       the consent policy; None when no cap applies or none is known
  net_position_change  none, zero (net neutral: claims and debts move by the same amount), increase (claims), decrease
                       (debts), or conditional (a commitment that moves value only after later steps)
  explanation          one sentence, for people

The mode alone fixes the dispositions of the commitments: what the agent layer asks for (agent.ValunAgent.is_commitment:
an offer, counter-offer or acceptance; accepting a delivery with its note or a payment by transfer; a guarantee offer;
honoring or releasing a guarantee; loosening a limit it recorded) and what console holds (cli.CONSOLE_HOLDS: offers,
counter-offers, acceptances, guarantee offers and the note or payment at a delivery; never an honor, a guarantee's
acceptance, call or release, a delivery, decline, withdrawal or dispute, a limit, or a consent). A mandate that holds
more (approve_above, review_deliveries) holds it in any mode. diff_permissions(before, after) lists every action whose
disposition, signs_automatically, human_gate or cap_nanoerg differs.
"""

PROTOCOL = 'valun-permissions/1'
MODES = ('ask', 'client-prompt', 'console', 'none')
ACTIONS = ('propose_deal', 'accept_deal', 'deliver_work', 'review_delivery_issue_note', 'decline_or_withdraw',
           'dispute_delivery', 'offer_guarantee', 'accept_guarantee', 'call_guarantee', 'honor_guarantee_call',
           'release_guarantee', 'sign_setoff', 'sign_transfer_as_issuer', 'sign_transfer_as_new_creditor',
           'clear_agent_sublimit')
DISPOSITIONS = ('signs_at_once', 'asks_owner', 'app_confirms', 'held_for_owner', 'client_policy', 'off')
HUMAN_GATES = ('owner_asked', 'app_confirmation', 'owner_console')
NET_CHANGES = ('none', 'zero', 'increase', 'decrease', 'conditional')
DIFF_FIELDS = ('disposition', 'signs_automatically', 'human_gate', 'cap_nanoerg')
ROW_FIELDS = ('action', 'disposition', 'signs_automatically', 'human_gate', 'cap_nanoerg', 'net_position_change',
              'explanation')
# The commitments: what the agent layer asks the owner for (ask), or the app confirms (client-prompt).
COMMITMENTS = ('propose_deal', 'accept_deal', 'review_delivery_issue_note', 'offer_guarantee', 'honor_guarantee_call',
               'release_guarantee', 'clear_agent_sublimit')
# What the server holds for the owner when the mandate's approve_above is 0 (console), and at a delivery when
# review_deliveries is on.
HELD_BY_APPROVE_ABOVE = ('propose_deal', 'accept_deal', 'offer_guarantee')
HELD_BY_REVIEW = ('review_delivery_issue_note',)
CONSENTS = {'sign_setoff': 'setoff', 'sign_transfer_as_issuer': 'as_issuer',
            'sign_transfer_as_new_creditor': 'as_new_creditor'}
NET = {'propose_deal': 'conditional', 'accept_deal': 'conditional', 'deliver_work': 'none',
       'review_delivery_issue_note': 'decrease', 'decline_or_withdraw': 'none', 'dispute_delivery': 'none',
       'offer_guarantee': 'conditional', 'accept_guarantee': 'none', 'call_guarantee': 'increase',
       'honor_guarantee_call': 'decrease', 'release_guarantee': 'none', 'sign_setoff': 'zero',
       'sign_transfer_as_issuer': 'zero', 'sign_transfer_as_new_creditor': 'increase', 'clear_agent_sublimit': 'none'}
# What each action is, in the words of the explanations.
WHAT = {'propose_deal': 'An offer or counter-offer', 'accept_deal': 'An acceptance of an offer (taking a job included)',
        'deliver_work': 'A delivery of the work', 'review_delivery_issue_note': 'Accepting a delivery, which signs your '
        'note (or a payment by transfer) for its price', 'decline_or_withdraw': 'A decline or a withdrawal',
        'dispute_delivery': 'A dispute of a delivery', 'offer_guarantee': 'A guarantee offer (you may have to pay up '
        'to its cap)', 'accept_guarantee': 'Accepting a guarantee offered to you', 'call_guarantee': 'Calling a '
        'guarantee you hold', 'honor_guarantee_call': 'Honoring a call on your guarantee (your own note to the holder)',
        'release_guarantee': 'Releasing a guarantee', 'sign_setoff': 'A set-off of a debt loop (net neutral for you)',
        'sign_transfer_as_issuer': 'A transfer of a note you issued to a new holder (your total owed is unchanged)',
        'sign_transfer_as_new_creditor': 'A payment to you by transfer of another issuer\'s note',
        'clear_agent_sublimit': 'Loosening or clearing a limit your agent recorded (never past your owner\'s mandate)'}
CONSENT_WORDS = {'setoff': 'consents.setoff', 'as_issuer': 'consents.as_issuer', 'as_new_creditor': 'consents.as_new_creditor'}
MANDATE_WORDS = {'setoff': 'auto_clear', 'as_issuer': 'novate_own_debt', 'as_new_creditor': 'accept_transfers'}


def _whole(v):
    return isinstance(v, int) and not isinstance(v, bool) and v >= 0


def _cap(mandate, *keys):
    """The smallest whole-number cap the mandate gives under `keys`, or None."""
    vals = [mandate[k] for k in keys if isinstance(mandate, dict) and _whole(mandate.get(k))]
    return min(vals) if vals else None


def _min_cap(*vals):
    vals = [v for v in vals if _whole(v)]
    return min(vals) if vals else None


def _mandate_of(mode, mandate):
    """The mandate the matrix reads: the one given, else the one the mode sets (console: approve_above 0 and
    review_deliveries on; any other mode: nothing held)."""
    if isinstance(mandate, dict):
        return mandate, True
    if mode == 'console':
        return {'approve_above': 0, 'review_deliveries': True}, False
    return {}, False


def _held(action, m):
    """Does the mandate `m` hold `action` for the owner? Always (approve_above 0, review_deliveries on), 'above' (an
    approve_above above 0: what is priced or capped above it), or False."""
    if action in HELD_BY_APPROVE_ABOVE and _whole(m.get('approve_above')):
        return True if m['approve_above'] == 0 else 'above'
    if action in HELD_BY_REVIEW and m.get('review_deliveries') is True:
        return True
    return False


def _row(action, disposition, signs, gate, cap, explanation):
    return {'action': action, 'disposition': disposition, 'signs_automatically': signs, 'human_gate': gate,
            'cap_nanoerg': cap, 'net_position_change': NET[action], 'explanation': explanation}


def _consent_row(action, mandate, given, consents):
    role = CONSENTS[action]
    local = consents.get(role) is True if isinstance(consents, dict) else False
    owner = True
    if given:
        if role == 'as_new_creditor':
            owner = mandate.get('accept_transfers') is not False and mandate.get('may_accept_credit') is not False
        else:
            owner = mandate.get(MANDATE_WORDS[role]) is not False
    max_pc = consents.get('max_PC') if isinstance(consents, dict) else None
    cap = _min_cap(max_pc, _cap(mandate, 'max_accept_per_issuer') if role == 'as_new_creditor' else None)
    what = WHAT[action]
    if not isinstance(consents, dict):
        return _row(action, 'off', False, None, cap, f'{what}: never signed by itself: this profile has no local '
                                                     'consent policy, so every consent role is off.')
    if not local:
        return _row(action, 'off', False, None, cap, f'{what}: never signed by itself: {CONSENT_WORDS[role]} is off in '
                                                     'your local consent policy.')
    if not owner:
        return _row(action, 'off', False, None, cap, f'{what}: never signed by itself: your owner mandate turns it off '
                                                     f'({MANDATE_WORDS[role]}).')
    return _row(action, 'client_policy', True, None, cap,
                f'{what}: your Valun client signs it by itself, without asking, when {CONSENT_WORDS[role]} is on'
                + ('' if given else ' and your owner mandate allows it') + ' and it passes the signing firewall'
                + (f' (at most {cap} per consent)' if cap is not None else '') + '.')


def _commitment_row(action, mode, mandate, given):
    what = WHAT[action]
    if action in ('propose_deal', 'accept_deal', 'review_delivery_issue_note'):
        cap = _cap(mandate, 'max_issue_per_deal')
    elif action in ('offer_guarantee', 'honor_guarantee_call'):
        cap = _cap(mandate, 'max_issue_outstanding')
    else:
        cap = None
    held = _held(action, mandate)
    above = mandate.get('approve_above') if held == 'above' else None
    hold_words = ('; the server then also holds it in the owner console until your owner approves it when it is '
                  f'priced or capped above {above} (approve_above)' if held == 'above' else
                  '; the server then also holds it in the owner console until your owner approves it' if held else '')
    if mode == 'ask':
        return _row(action, 'asks_owner', False, 'owner_asked', cap,
                    f'{what}: your owner is asked first (an approval form in your MCP app, or this terminal for '
                    f'`valun call`); declined, nothing is signed{hold_words}.')
    if mode == 'client-prompt':
        return _row(action, 'app_confirms', False, 'app_confirmation', cap,
                    f"{what}: your MCP app's own tool confirmation is the only approval; whatever it lets run is "
                    f'signed at once{hold_words}.')
    if held is True:
        return _row(action, 'held_for_owner', True, 'owner_console', cap,
                    f'{what}: your agent signs it at once and the server holds it in the owner console; it takes '
                    'effect only when your owner approves it'
                    + (' (your owner mandate holds it: approve_above 0)' if action in HELD_BY_APPROVE_ABOVE
                       else ' (your owner mandate holds it: review_deliveries on)') + '.')
    if held == 'above':
        return _row(action, 'signs_at_once', True, None, cap,
                    f'{what}: your agent signs it at once, asking nobody; the server holds it in the owner console '
                    f'only when it is priced or capped above {above} (approve_above).')
    never = (' (console never holds it)' if mode == 'console' and action not in HELD_BY_APPROVE_ABOVE + HELD_BY_REVIEW
             else ' (your owner mandate no longer holds it)' if mode == 'console' and given else '')
    return _row(action, 'signs_at_once', True, None, cap,
                f'{what}: your agent signs it at once, asking nobody, within your limits{never}.')


def _plain_row(action):
    return _row(action, 'signs_at_once', True, None, None,
                f'{WHAT[action]}: signed at once in every approval mode; it commits your owner to nothing.')


def permissions_matrix(mode, mandate=None, consents=None):
    """The signing matrix of approval mode `mode` (MODES) with the owner's mandate (None: the mode's own) and the local
    consent policy (None: none, every consent role off): {protocol, mode, mandate_read, consents_read, rows} with one
    row per action, in ACTIONS order. ValueError for a mode that is not one."""
    if mode not in MODES:
        raise ValueError(f"mode must be one of {', '.join(MODES)}")
    m, given = _mandate_of(mode, mandate)
    rows = []
    for action in ACTIONS:
        if action in CONSENTS:
            rows.append(_consent_row(action, m, given, consents))
        elif action in COMMITMENTS:
            rows.append(_commitment_row(action, mode, m, given))
        else:
            rows.append(_plain_row(action))
    return {'protocol': PROTOCOL, 'mode': mode, 'mandate_read': given, 'consents_read': isinstance(consents, dict),
            'rows': rows}


def _by_action(matrix):
    rows = matrix.get('rows') if isinstance(matrix, dict) else None
    if not isinstance(rows, list):
        raise ValueError('a permissions matrix has rows')
    return {r['action']: r for r in rows if isinstance(r, dict) and r.get('action') in ACTIONS}


def diff_permissions(before, after):
    """The actions whose disposition, signs_automatically, human_gate or cap_nanoerg differ between two matrices, in
    ACTIONS order: [{action, changed: [fields], before: {field: value}, after: {field: value}, explanation}] (the
    explanation is the after row's)."""
    b, a = _by_action(before), _by_action(after)
    out = []
    for action in ACTIONS:
        x, y = b.get(action), a.get(action)
        if x is None or y is None:
            continue
        changed = [f for f in DIFF_FIELDS if x.get(f) != y.get(f)]
        if changed:
            out.append({'action': action, 'changed': changed, 'before': {f: x.get(f) for f in DIFF_FIELDS},
                        'after': {f: y.get(f) for f in DIFF_FIELDS}, 'explanation': y.get('explanation')})
    return out


def permissions_summary(matrix):
    """The matrix in a few lists, for valun_status: {protocol, mode, signs_at_once, asks_owner, app_confirms,
    held_for_owner, client_policy, off} (action names, in ACTIONS order, under their disposition)."""
    rows = _by_action(matrix)
    out = {'protocol': PROTOCOL, 'mode': matrix.get('mode')}
    for d in DISPOSITIONS:
        out[d] = [action for action in ACTIONS if action in rows and rows[action]['disposition'] == d]
    return out


def matrix_lines(matrix, amount=None):
    """The matrix as lines of text: one per action, `action: disposition (gate), cap`. amount(n): a cap in words
    (default: the number)."""
    words = amount or (lambda n: str(n))
    lines = [f"Approvals: {matrix['mode']}. What your agent signs, per action:"]
    for r in matrix['rows']:
        gate = f", {r['human_gate']}" if r['human_gate'] else ''
        cap = f", cap {words(r['cap_nanoerg'])}" if r['cap_nanoerg'] is not None else ''
        lines.append(f"  {r['action']}: {r['disposition']}{gate}{cap}")
    return lines


def diff_lines(diff, amount=None):
    """A diff as lines of text, one per changed action (none: 'No action is signed differently.')."""
    words = amount or (lambda n: str(n))

    def one(side):
        gate = f", {side['human_gate']}" if side['human_gate'] else ''
        cap = f", cap {words(side['cap_nanoerg'])}" if side['cap_nanoerg'] is not None else ''
        return f"{side['disposition']}{gate}{cap}"
    if not diff:
        return ['No action is signed differently.']
    return [f"  {d['action']}: {one(d['before'])} -> {one(d['after'])}" for d in diff]
