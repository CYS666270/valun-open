"""Check a participant's own signed edge records against independently read anchors.

Pure Python port of ``server/lib/anchor-monitor.mjs``. This performs no I/O, reads no
clock, and verifies no signatures: ``states`` must already have been verified by the
caller. Snapshot rows are checked against their chain digest with :mod:`valun.avl`.
Missing evidence is an ``unknown`` alarm; an unanchored state is only a warning.

``monitor(keys=..., snapshots=..., states=..., consents=..., now_ms=..., anchoring=...)``
also accepts these arguments in one dictionary. Totals follow ``valun.avl``: exact
Python integers represent JavaScript BigInts; floats must be safe integers. Returned
totals are decimal strings, and an absent row is distinct from a present zero total.
The server module documents the timeline, package, and visibility rules in detail.
"""

import math
import re
from datetime import datetime, timezone

from .avl import AvlError, digest

ALARMS = (
    'decrease_without_your_consent', 'partial_setoff', 'partial_transfer',
    'reverted_to_superseded_state', 'above_your_signed_state', 'unknown',
)
WARNINGS = ('not_yet_anchored',)
ANCHOR_GRACE_MS = 180_000
DEFAULT_CHECK_INTERVAL_S = 300
MAX_TIMESTAMP_MS = 8_640_000_000_000_000
__all__ = ['ALARMS', 'WARNINGS', 'ANCHOR_GRACE_MS', 'DEFAULT_CHECK_INTERVAL_S',
           'MAX_TIMESTAMP_MS', 'monitor']

_DAY_MS = 86_400_000
_MAX_SAFE_INTEGER = (1 << 53) - 1
_PUBKEY = re.compile(r'0[23][0-9a-f]{64}')
_DENOMINATION = re.compile(r'(?:erg|token:[0-9a-f]{64})')
_HEX64 = re.compile(r'[0-9a-f]{64}')
_HEX66 = re.compile(r'[0-9a-f]{66}')
_DIGITS = re.compile(r'(?:0|[1-9][0-9]{0,19})')
_MISSING = object()


def _matches(pattern, value):
    return isinstance(value, str) and pattern.fullmatch(value) is not None


def _field(obj, name, default=None):
    return obj.get(name, default) if isinstance(obj, dict) else default


def _finite(value):
    return (isinstance(value, (int, float)) and not isinstance(value, bool)
            and (not isinstance(value, float) or math.isfinite(value)))


def _safe_integer(value):
    return (_finite(value) and abs(value) <= _MAX_SAFE_INTEGER
            and (not isinstance(value, float) or value.is_integer()))


def _amount(value):
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        total = value
    elif isinstance(value, str) and _DIGITS.fullmatch(value):
        total = int(value)
    elif isinstance(value, float) and _safe_integer(value):
        total = int(value)
    else:
        return None
    return total if 0 <= total < (1 << 64) else None


def _timestamp(value):
    return _safe_integer(value) and 0 <= value <= MAX_TIMESTAMP_MS


def _text(value):
    """JavaScript's spelling in explanatory messages (not amount validation)."""
    if value is None:
        return 'null'
    if value is _MISSING:
        return 'undefined'
    if value is True:
        return 'true'
    if value is False:
        return 'false'
    if isinstance(value, dict):
        return '[object Object]'
    if isinstance(value, list):
        return ','.join('' if item is None else _text(item) for item in value)
    if isinstance(value, float) and math.isfinite(value) and value.is_integer():
        return str(int(value))
    return str(value)


def _edge_id(issuer, recipient, denomination):
    return f'{issuer}>{recipient}>{denomination}'


def _edge_of(edge_id):
    issuer, recipient, denomination = edge_id.split('>')
    return {'issuer_pubkey': issuer, 'recipient_pubkey': recipient, 'denomination': denomination}


def _edge_keys(obj, where):
    issuer, recipient = _field(obj, 'issuer_pubkey'), _field(obj, 'recipient_pubkey')
    denomination = _field(obj, 'denomination')
    denomination = 'erg' if denomination is None else denomination
    if not (_matches(_PUBKEY, issuer) and _matches(_PUBKEY, recipient)
            and _matches(_DENOMINATION, denomination)):
        raise ValueError(f'{where}: issuer_pubkey and recipient_pubkey must be compressed public keys '
                         'and denomination erg or token:<id>')
    return _edge_id(issuer, recipient, denomination)


def _str(total):
    return None if total is None else str(total)


def _value(total):
    return 0 if total is None else total


def _state_out(state):
    if state is None or state['total'] is None:
        return None
    return {'total': str(state['total']), 'timestamp': state['timestamp'], 'signature': state['signature']}


def _civil(days):
    """Proleptic Gregorian civil date, including the JavaScript extended-year range."""
    z = days + 719468
    era = z // 146097
    doe = z - era * 146097
    yoe = (doe - doe // 1460 + doe // 36524 - doe // 146096) // 365
    year = yoe + era * 400
    doy = doe - (365 * yoe + yoe // 4 - yoe // 100)
    mp = (5 * doy + 2) // 153
    day = doy - (153 * mp + 2) // 5 + 1
    month = mp + (3 if mp < 10 else -9)
    return year + (month <= 2), month, day


def _days(year, month, day):
    year -= month <= 2
    era = year // 400
    yoe = year - era * 400
    mp = month + (-3 if month > 2 else 9)
    doy = (153 * mp + 2) // 5 + day - 1
    return era * 146097 + yoe * 365 + yoe // 4 - yoe // 100 + doy - 719468


def _iso(ms):
    if not _finite(ms) or abs(ms) > MAX_TIMESTAMP_MS:
        return None
    days, rest = divmod(int(ms), _DAY_MS)
    year, month, day = _civil(days)
    hours, rest = divmod(rest, 3_600_000)
    minutes, rest = divmod(rest, 60_000)
    seconds, millis = divmod(rest, 1000)
    y = f'{year:04d}' if 0 <= year <= 9999 else f'{year:+07d}'
    return f'{y}-{month:02d}-{day:02d}T{hours:02d}:{minutes:02d}:{seconds:02d}.{millis:03d}Z'


def _parse_time(value):
    if not isinstance(value, str):
        return None
    # Handle the extended years that datetime cannot represent, including Date's last day.
    match = re.fullmatch(r'([+-]\d{6}|\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})'
                         r'(?:\.(\d{1,3}))?Z', value)
    if match:
        year, month, day, hour, minute, second = map(int, match.groups()[:6])
        millis = int((match.group(7) or '').ljust(3, '0'))
        if not (1 <= month <= 12 and 1 <= day <= 31 and 0 <= hour <= 23
                and 0 <= minute <= 59 and 0 <= second <= 59):
            return None
        days = _days(year, month, day)
        if _civil(days) != (year, month, day):
            return None
        ms = days * _DAY_MS + hour * 3_600_000 + minute * 60_000 + second * 1000 + millis
        return ms if abs(ms) <= MAX_TIMESTAMP_MS else None
    try:
        parsed = datetime.fromisoformat(value.replace('Z', '+00:00'))
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        ms = int(parsed.timestamp() * 1000)
        return ms if abs(ms) <= MAX_TIMESTAMP_MS else None
    except (ValueError, OverflowError, OSError):
        return None


def monitor(options=_MISSING, **kwargs):
    """Return ``{ok, alarms, warnings, edges, snapshots}`` for your own edges.

    ``keys`` includes every current or earlier participant key. ``snapshots`` holds
    ``{box_id, height, digest, rows}`` read from independent chain evidence; ``states``
    holds issuer-verified records and retained ``anchored`` marks. ``consents`` holds
    the full set-off/transfer packages the participant signed. ``now_ms`` and operator
    ``anchoring`` information only affect lag warnings. No supplied JSON data throws.
    """
    alarms, warnings, alarmed = [], [], set()
    unreadable_options = options is not _MISSING and not isinstance(options, dict)
    args = dict(options) if isinstance(options, dict) else {}
    args.update(kwargs)
    keys, snapshots = args.get('keys'), args.get('snapshots')
    states, consents = args.get('states', []), args.get('consents', [])
    now_ms, anchoring = args.get('now_ms'), args.get('anchoring')

    def unknown(cause, message, **extra):
        if extra.get('edge'):
            e = extra['edge']
            alarmed.add(_edge_id(e['issuer_pubkey'], e['recipient_pubkey'], e['denomination']))
        alarms.append({'alarm': 'unknown', 'cause': cause, 'message': message, **extra})

    def result(verified, latest, edges):
        return {'ok': not alarms and verified > 0, 'alarms': alarms, 'warnings': warnings, 'edges': edges,
                'snapshots': {'given': len(snapshots) if isinstance(snapshots, list) else 0,
                              'verified': verified, 'latest': latest}}

    mine = {key for key in keys if _matches(_PUBKEY, key)} if isinstance(keys, list) else set()
    if not mine:
        unknown('keys_missing', 'no public key of yours was given: there are no edges to check')
        return result(0, None, [])
    if unreadable_options:
        unknown('record_unreadable', 'monitor arguments must be an object: the supplied record cannot be read')
    if any(not _matches(_PUBKEY, key) for key in keys):
        unknown('record_unreadable', 'some of the keys given are not compressed public keys: edges of theirs are not checked')
    if not isinstance(states, list):
        unknown('record_unreadable', 'states must be an array: the supplied records cannot be read')
        states = []
    if not isinstance(consents, list):
        unknown('consent_unreadable', 'consents must be an array: the supplied consents cannot be read')
        consents = []
    for state in states:
        mark = _field(state, 'anchored', _MISSING)
        if mark is not _MISSING and mark is not None and not (
                isinstance(mark, dict) and _matches(_HEX64, mark.get('box_id'))
                and _safe_integer(mark.get('height')) and mark['height'] >= 0):
            unknown('record_unreadable', 'a retained anchored state has unreadable box or height metadata')

    # Only use snapshots whose rows give the supplied digest and that contradict none of the others.
    snaps = []
    if snapshots is not None and not isinstance(snapshots, list):
        unknown('snapshot_unreadable', 'snapshots must be an array: the supplied snapshots cannot be read')
    for i, snapshot in enumerate(snapshots if isinstance(snapshots, list) else []):
        box_id = _field(snapshot, 'box_id')
        height, committed = _field(snapshot, 'height'), _field(snapshot, 'digest')
        rows = _field(snapshot, 'rows')
        where = f'snapshot {i}' + (f' (box {box_id})' if _matches(_HEX64, box_id) else '')
        if not (isinstance(snapshot, dict) and _matches(_HEX64, box_id) and _safe_integer(height)
                and height >= 0 and _matches(_HEX66, committed) and isinstance(rows, list)):
            unknown('snapshot_unreadable', f'{where} is not {{box_id, height, digest, rows}}: it is not used')
            continue
        height = int(height)
        extra = {'box_id': box_id, 'height': height}
        if any(isinstance(row, dict) and 'total' in row and 'committed_total' in row for row in rows):
            unknown('snapshot_unreadable', f'{where}: a row has both total and committed_total: it is not used', **extra)
            continue
        rows = [{**row, 'total': row.get('committed_total')} if isinstance(row, dict) and 'total' not in row
                else row for row in rows]
        try:
            actual = digest(rows)
        except AvlError as exc:
            unknown('snapshot_unverified', f'{where}: its rows cannot be digested ({exc}), so they cannot be its box\'s tree: it is not used', **extra)
            continue
        if actual != committed:
            unknown('snapshot_unverified', f'{where}: its rows give digest {actual}, not {committed}, the R5 digest given for it: it is not used', **extra)
            continue
        totals = {_edge_id(row['issuer_pubkey'], row['recipient_pubkey'], row.get('denomination') or 'erg'):
                  _amount(row['total']) for row in rows}
        snaps.append({'box_id': box_id, 'height': height, 'digest': committed, 'totals': totals})
    by_height, by_box = {}, {}
    for i, snap in enumerate(snaps):
        by_height.setdefault(snap['height'], []).append(i)
        by_box.setdefault(snap['box_id'], []).append(i)
    conflicted = {}  # insertion order matches the server's Set of snapshot objects
    for group in [*by_height.values(), *by_box.values()]:
        first = snaps[group[0]]
        if any(any(snaps[i][name] != first[name] for name in ('box_id', 'height', 'digest')) for i in group):
            conflicted.update(dict.fromkeys(group))
    for i in conflicted:
        snap = snaps[i]
        unknown('snapshot_conflict', f'the snapshot of box {snap["box_id"]} at height {snap["height"]} contradicts another one given (one box per height, one height per box): neither is used',
                box_id=snap['box_id'], height=snap['height'])
    seen, chain = set(), []
    for i, snap in enumerate(snaps):
        if i not in conflicted and snap['box_id'] not in seen:
            seen.add(snap['box_id'])
            chain.append(snap)
    chain.sort(key=lambda snap: snap['height'])
    latest = {'box_id': chain[-1]['box_id'], 'height': chain[-1]['height']} if chain else None
    if not chain:
        unknown('no_snapshot', 'no anchored snapshot could be checked against your records: nothing is shown to be anchored')

    timelines = {}

    def entry_of(edge_id, total, timestamp):
        timeline = timelines.setdefault(edge_id, [])
        for entry in timeline:
            if entry['timestamp'] == timestamp and entry['total'] == total:
                return entry
        entry = {'total': total, 'timestamp': int(timestamp), 'signature': None, 'anchored': None,
                 'consents': [], 'conflict': False}
        timeline.append(entry)
        return entry

    def party(edge_id):
        edge = _edge_of(edge_id)
        return edge['issuer_pubkey'] in mine or edge['recipient_pubkey'] in mine

    for i, state in enumerate(states):
        try:
            edge_id = _edge_keys(state, f'state {i}')
        except ValueError as exc:
            unknown('record_unreadable', f'{exc}: the state is not used')
            continue
        if not party(edge_id):
            continue
        total, timestamp = _amount(_field(state, 'total')), _field(state, 'timestamp')
        if total is None or not _timestamp(timestamp):
            unknown('record_unreadable', f'state {i} of {edge_id}: its total or timestamp is not a whole number (a timestamp within JavaScript\'s Date range): the state is not used', edge=_edge_of(edge_id))
            continue
        entry = entry_of(edge_id, total, timestamp)
        signature, anchored = state.get('signature'), state.get('anchored')
        if isinstance(signature, str) and signature:
            entry['signature'] = signature
        mark_height = _field(anchored, 'height')
        if (_matches(_HEX64, _field(anchored, 'box_id')) and _safe_integer(mark_height) and mark_height >= 0
                and (entry['anchored'] is None or mark_height > entry['anchored']['height'])):
            entry['anchored'] = {'box_id': anchored['box_id'], 'height': int(mark_height)}

    packages = []
    for i, consent in enumerate(consents):
        consent_id = _field(consent, 'id')
        where = f'consent {consent_id if isinstance(consent_id, str) else i}'
        package_edges, kind = _field(consent, 'edges'), _field(consent, 'kind')
        if not (isinstance(consent, dict) and kind in ('setoff', 'transfer')
                and isinstance(package_edges, list) and package_edges):
            unknown('consent_unreadable', f'{where} is not {{kind: setoff or transfer, id, edges}}: it is not used')
            continue
        edges, invalid = [], False
        for j, item in enumerate(package_edges):
            try:
                edge_id = _edge_keys(item, f'{where} edge {j}')
            except ValueError as exc:
                unknown('consent_unreadable', f'{exc}: the consent is not used')
                invalid = True
                break
            before, total, timestamp = _amount(item.get('before_total')), _amount(item.get('total')), item.get('timestamp')
            if before is None or total is None or not _timestamp(timestamp):
                unknown('consent_unreadable', f'{where} edge {j}: before_total, total and timestamp must be whole numbers (a timestamp within JavaScript\'s Date range): the consent is not used')
                invalid = True
                break
            edges.append({'id': edge_id, 'before': before, 'total': total, 'timestamp': int(timestamp)})
        if invalid:
            continue
        ins = [x for x in edges if _edge_of(x['id'])['recipient_pubkey'] in mine]
        outs = [x for x in edges if _edge_of(x['id'])['issuer_pubkey'] in mine]
        if not ins and not outs:
            unknown('consent_unreadable', f'{where} changes none of your edges: it is not used')
            continue
        if kind == 'setoff':
            if any(x['total'] > x['before'] for x in edges):
                unknown('consent_unreadable', f'{where}: a set-off only lowers edges, and this one raises one: it is not used')
                continue
            fall_in = sum(x['before'] - x['total'] for x in ins)
            fall_out = sum(x['before'] - x['total'] for x in outs)
            if fall_in != fall_out:
                unknown('consent_unreadable', f'{where}: your incoming edges fall by {fall_in} and your outgoing ones by {fall_out}, so it is not the net-neutral set-off you would have signed: it is not used')
                continue
            if ins and not outs:
                unknown('consent_unreadable', f'{where} lowers an incoming edge of yours and none of your outgoing ones (are all your keys given?): it is not used')
                continue
        else:
            low = next((x for x in edges if x['total'] < x['before']), None)
            high = next((x for x in edges if x['total'] > x['before']), None)
            valid = (len(edges) == 2 and low and high and low['id'] != high['id']
                     and _edge_of(low['id'])['issuer_pubkey'] == _edge_of(high['id'])['issuer_pubkey']
                     and _edge_of(low['id'])['denomination'] == _edge_of(high['id'])['denomination']
                     and low['before'] - low['total'] == high['total'] - high['before'])
            if not valid:
                unknown('consent_unreadable', f'{where}: a debt transfer lowers one edge of an issuer and raises another of the same issuer by the same amount, and this one does not: it is not used')
                continue
        consent_id = where if consent_id is None else consent_id
        for item in edges:
            if party(item['id']):
                entry_of(item['id'], item['total'], item['timestamp'])['consents'].append(
                    {'id': consent_id, 'before': item['before']})
        packages.append({'kind': kind, 'id': consent_id, 'edges': edges})

    for edge_id, timeline in list(timelines.items()):
        timeline.sort(key=lambda entry: entry['timestamp'])
        for i in range(1, len(timeline)):
            if timeline[i]['timestamp'] == timeline[i - 1]['timestamp']:
                timeline[i]['conflict'] = timeline[i - 1]['conflict'] = True
                unknown('record_conflict', f'{edge_id}: two states at timestamp {timeline[i]["timestamp"]} with totals {timeline[i - 1]["total"]} and {timeline[i]["total"]} (an edge\'s timestamps strictly increase): neither is used', edge=_edge_of(edge_id))
        timelines[edge_id] = [entry for entry in timeline if not entry['conflict']]
    for snap in chain:
        for edge_id in snap['totals']:
            if party(edge_id):
                timelines.setdefault(edge_id, [])

    matched = {}
    for edge_id, timeline in timelines.items():
        edge = _edge_of(edge_id)
        roles = (['creditor'] if edge['recipient_pubkey'] in mine else []) + (['issuer'] if edge['issuer_pubkey'] in mine else [])
        v = [{'total': None, 'timestamp': -1, 'signature': None, 'anchored': None, 'consents': []}, *timeline]
        n = len(v) - 1
        seeds = sorted((entry['anchored']['height'], i) for i, entry in enumerate(v) if entry['anchored'] is not None)
        raised, reads = set(), []
        pos, si = 0, 0

        def unconsented(j):
            return (_value(v[j]['total']) < _value(v[j - 1]['total'])
                    and not any(c['before'] >= _value(v[j - 1]['total']) for c in v[j]['consents']))

        def describe(i):
            return ('no note (as before its first note)' if v[i]['total'] is None
                    else f'your state {v[i]["total"]} of timestamp {v[i]["timestamp"]}')

        def raise_alarm(alarm, snap, **extra):
            dedupe = (alarm, extra.get('role'), extra.get('cause', ''),
                      extra.get('anchored_total') if extra.get('anchored_total') is not None else 'none',
                      _field(extra.get('decreased_to'), 'timestamp', ''))
            if dedupe in raised:
                return
            raised.add(dedupe)
            alarmed.add(edge_id)
            alarms.append({'alarm': alarm, 'edge': edge, 'box_id': snap['box_id'], 'height': snap['height'], **extra})

        for snap in chain:
            while si < len(seeds) and seeds[si][0] <= snap['height']:
                pos = max(pos, seeds[si][1])
                si += 1
            a = snap['totals'].get(edge_id)
            hits = [i for i in range(pos, n + 1) if v[i]['total'] == a]
            back = next((i for i in range(pos - 1, -1, -1) if v[i]['total'] == a), -1) if not hits else -1

            def lowest(creditor):
                lo = pos
                for i in range(pos + 1, n + 1):
                    if creditor and unconsented(i):
                        break
                    if _value(v[i]['total']) <= _value(v[lo]['total']):
                        lo = i
                return lo

            shown = 'no note' if a is None else str(a)
            if 'creditor' in roles:
                if hits:
                    for j in range(pos + 1, hits[0] + 1):
                        if not unconsented(j):
                            continue
                        cs = v[j]['consents']
                        from_total = max((c['before'] for c in cs), default=0)
                        extra = {'consents': [{'consent_id': c['id'], 'before_total': str(c['before'])} for c in cs]} if cs else {}
                        message = (f'the box of height {snap["height"]} commits {shown} on {edge_id}, reached through a decrease from {v[j - 1]["total"]} to {v[j]["total"]} (timestamp {v[j]["timestamp"]}): the set-off or transfer you signed for that state lowers it from {from_total}, not from {v[j - 1]["total"]}, so {_value(v[j - 1]["total"]) - from_total} more was taken than you agreed to' if cs else
                                   f'the box of height {snap["height"]} commits {shown} on {edge_id}, reached through a decrease from {v[j - 1]["total"]} to {v[j]["total"]} (timestamp {v[j]["timestamp"]}) that no set-off or transfer of yours lowered it by')
                        raise_alarm('decrease_without_your_consent', snap, role='creditor', anchored_total=_str(a),
                                    your_state=_state_out(v[j - 1]), decreased_to=_state_out(v[j]), message=message, **extra)
                    if a is not None and not any(v[i]['signature'] for i in hits):
                        raise_alarm('unknown', snap, cause='signature_missing', role='creditor', anchored_total=_str(a),
                                    message=f'the box of height {snap["height"]} commits {shown} on {edge_id}, your state of timestamp {v[hits[0]]["timestamp"]}, but you hold no issuer signature for it (pruned, or not synced yet): nothing proves it')
                else:
                    lo = lowest(True)
                    if (_value(v[lo]['total']) > 0 if a is None else a < _value(v[lo]['total'])):
                        suffix = '' if lo == pos else f', the lowest you hold since {describe(pos)}, which a box committed before'
                        raise_alarm('decrease_without_your_consent', snap, role='creditor', anchored_total=_str(a), your_state=_state_out(v[lo]),
                                    message=f'the box of height {snap["height"]} commits {shown} on {edge_id}, below your state {_text(v[lo]["total"])} of timestamp {v[lo]["timestamp"]}{suffix}, and no set-off or transfer of yours lowers it there')
                    elif back >= 0 and _value(a) < _value(v[n]['total']):
                        raise_alarm('unknown', snap, cause='superseded_state', role='creditor', anchored_total=_str(a), your_state=_state_out(v[n]), superseded_state=_state_out(v[back]),
                                    message=f'the box of height {snap["height"]} commits {shown} on {edge_id}, {describe(back)}, which {describe(pos)} superseded, and a box committed that before; it is below your latest state {_text(v[n]["total"])} (timestamp {v[n]["timestamp"]}): a note you have not synced, or a revert to a superseded state: sync your edges and check again')
                    elif back < 0 and a is not None:
                        raise_alarm('unknown', snap, cause='state_not_held', role='creditor', anchored_total=_str(a),
                                    message=f'the box of height {snap["height"]} commits {shown} on {edge_id}, which is no state you hold (a note you have not synced, or a total its issuer never signed): sync your edges and check again')
            if 'issuer' in roles and not hits:
                lo = lowest(False)
                if back >= 0 and _value(a) > _value(v[lo]['total']):
                    suffix = '' if lo == pos else f', above your state {_text(v[lo]["total"])} (timestamp {v[lo]["timestamp"]}), the lowest you may still owe on it'
                    raise_alarm('reverted_to_superseded_state', snap, role='issuer', anchored_total=_str(a), your_state=_state_out(v[pos]), superseded_state=_state_out(v[back]), latest_state=_state_out(v[n]),
                                message=f'the box of height {snap["height"]} commits {shown} on {edge_id} again, your state of timestamp {v[back]["timestamp"]}, after your later state {_text(v[pos]["total"])} (timestamp {v[pos]["timestamp"]}) was anchored, with no new note: your earlier signature can redeem it again{suffix}')
                elif back < 0 and a is not None and a > _value(v[n]['total']):
                    suffix = f' {_text(v[n]["total"])} (timestamp {v[n]["timestamp"]})' if n > 0 else ' (you signed nothing on it)'
                    raise_alarm('above_your_signed_state', snap, role='issuer', anchored_total=_str(a), your_state=_state_out(v[n]),
                                message=f'the box of height {snap["height"]} commits {shown} on {edge_id}, a total you never signed, above your latest signed state{suffix}')
                elif back < 0 and a is not None:
                    raise_alarm('unknown', snap, cause='state_not_signed', role='issuer', anchored_total=_str(a),
                                message=f'the box of height {snap["height"]} commits {shown} on {edge_id}, which is no state you signed (your records may be incomplete, or nobody signed that total)')
            reads.append({'a': a, 'pos': pos, 'hits': [hits[0], hits[-1]] if hits else None})
            if hits:
                pos = hits[0]
        matched[edge_id] = {'e': edge, 'roles': roles, 'v': v, 'm': reads}

    def at(k, edge_id):
        return chain[k]['totals'].get(edge_id)

    def applied(item, k):
        read = matched.get(item['id'])
        idx = next((i for i, entry in enumerate(read['v']) if entry['total'] == item['total']
                    and entry['timestamp'] == item['timestamp']), -1) if read else -1
        if idx < 1:
            return None
        a, pos = read['m'][k]['a'], read['m'][k]['pos']
        if pos >= idx:
            return True
        after = any(i >= idx and entry['total'] == a for i, entry in enumerate(read['v']))
        before = any(pos <= i < idx and entry['total'] == a for i, entry in enumerate(read['v']))
        return None if after and before else after

    def side(item, k):
        return {**_edge_of(item['id']), 'before_total': str(item['before']), 'total': str(item['total']),
                'anchored_total': _str(at(k, item['id']))}

    def shown_at(k, edge_id):
        return 'no note' if at(k, edge_id) is None else str(at(k, edge_id))

    for package in packages:
        edges, package_id = package['edges'], package['id']
        if package['kind'] == 'setoff':
            ins = [x for x in edges if _edge_of(x['id'])['recipient_pubkey'] in mine]
            outs = [x for x in edges if _edge_of(x['id'])['issuer_pubkey'] in mine]
            for k, snap in enumerate(chain):
                lowered = [x for x in ins if applied(x, k) is True]
                if not lowered:
                    continue
                not_lowered = [x for x in outs if applied(x, k) is False and _value(at(k, x['id'])) > x['total']]
                if not not_lowered:
                    if all(applied(x, k) is True for x in outs):
                        break
                    continue
                alarmed.update(x['id'] for x in [*lowered, *not_lowered])
                incoming = ', '.join(x['id'] for x in lowered)
                outgoing = ', '.join(f'{x["id"]} not (it holds {shown_at(k, x["id"])}, where the set-off leaves {x["total"]})' for x in not_lowered)
                alarms.append({'alarm': 'partial_setoff', 'role': 'member', 'consent_id': package_id,
                               'box_id': snap['box_id'], 'height': snap['height'],
                               'lowered': [side(x, k) for x in lowered], 'not_lowered': [side(x, k) for x in not_lowered],
                               'message': f'set-off {_text(package_id)} is anchored in part at height {snap["height"]}: your incoming {incoming} lowered, your outgoing {outgoing}'})
                break
            continue
        low = next(x for x in edges if x['total'] < x['before'])
        high = next(x for x in edges if x['total'] > x['before'])
        if _edge_of(low['id'])['issuer_pubkey'] in mine:
            for k, snap in enumerate(chain):
                if applied(high, k) is not True:
                    continue
                if applied(low, k) is True:
                    break
                if applied(low, k) is not False or _value(at(k, low['id'])) <= low['total']:
                    continue
                alarmed.update([low['id'], high['id']])
                owed = (f'{high["total"] - high["before"]} twice' if at(k, low['id']) == low['before']
                        else f'{_value(at(k, low["id"])) - low["total"]} more than you signed for')
                alarms.append({'alarm': 'partial_transfer', 'role': 'issuer', 'consent_id': package_id,
                               'box_id': snap['box_id'], 'height': snap['height'], 'lowered_edge': side(low, k), 'raised_edge': side(high, k),
                               'message': f'transfer {_text(package_id)} is anchored in part at height {snap["height"]}: {high["id"]} raised but {low["id"]} not lowered (it holds {shown_at(k, low["id"])}, where the transfer leaves {low["total"]}), so you owe {owed} on chain'})
                break
        elif _edge_of(low['id'])['recipient_pubkey'] in mine:
            found = None
            for k, snap in enumerate(chain):
                if applied(low, k) is not True:
                    continue
                value = at(k, high['id'])
                if high['id'] in matched:
                    high_applied = applied(high, k)
                    kind = ('partial' if high_applied is False and _value(value) < high['total']
                            else 'undecided' if high_applied is None else None)
                else:
                    kind = 'partial' if value is None else 'unconfirmed' if value == high['before'] else None
                if kind == 'partial':
                    found = kind, k
                    break
                if kind == 'unconfirmed' and found is None:
                    found = kind, k
                elif kind is None:
                    break
            if found is None:
                continue
            kind, k = found
            snap = chain[k]
            alarmed.add(low['id'])
            base = {'role': 'old_creditor', 'consent_id': package_id, 'box_id': snap['box_id'], 'height': snap['height'],
                    'lowered_edge': side(low, k), 'raised_edge': side(high, k)}
            if kind == 'partial':
                shown = 'has no note there' if at(k, high['id']) is None else f'still at {at(k, high["id"])}'
                alarms.append({'alarm': 'partial_transfer', **base,
                               'message': f'transfer {_text(package_id)} is anchored in part at height {snap["height"]}: your {low["id"]} lowered, but {high["id"]} {shown}: your payment is not on chain'})
            else:
                alarms.append({'alarm': 'unknown', 'cause': 'transfer_unconfirmed', **base,
                               'message': f'transfer {_text(package_id)}: the box of height {snap["height"]} lowers your {low["id"]} and holds {high["id"]} at {high["before"]}, the total the transfer raised it from: either the transfer is anchored in part (your payment is not on chain) or a set-off of its payee\'s lowered that edge again, which you cannot see'})

    edges = []
    given = _field(anchoring, 'check_interval_seconds')
    interval = (min(given, DEFAULT_CHECK_INTERVAL_S) if _finite(given) and given >= 0 else DEFAULT_CHECK_INTERVAL_S) * 1000
    cap = _field(anchoring, 'daily_cap')
    signed, limit = _field(cap, 'signed_today'), _field(cap, 'limit')
    cap_reset = _parse_time(_field(cap, 'resets_at')) if _finite(signed) and _finite(limit) and signed >= limit else None
    for edge_id, read in matched.items():
        edge, roles, v, reads = read['e'], read['roles'], read['v'], read['m']
        n, newest = len(v) - 1, reads[-1] if chain else None
        current = newest is not None and v[n]['total'] == newest['a']
        status = ('alarm' if edge_id in alarmed else 'unchecked' if newest is None else 'anchored' if current
                  else 'not_yet_anchored' if newest['hits'] is not None else 'differs_in_your_favour')
        edges.append({'edge': edge, 'roles': roles, 'anchored_total': _str(newest['a']) if newest else None,
                      'latest_state': _state_out(v[n]), 'status': status})
        if newest is None or current or n == 0 or edge_id in alarmed:
            continue
        reset = min(cap_reset, v[n]['timestamp'] + _DAY_MS) if cap_reset is not None else None
        expected = max(v[n]['timestamp'], reset if reset is not None else 0) + interval + ANCHOR_GRACE_MS
        by = _iso(expected)
        held, lower = newest['a'], _value(v[n]['total']) < _value(newest['a'])
        reset_suffix = ', after the daily cap of tracker boxes resets' if reset is not None and reset > v[n]['timestamp'] else ''
        lower_suffix = '; until then the chain commits the higher total' if lower else ''
        expected_text = by if by is not None else "a time past JavaScript's Date range"
        warnings.append({'warning': 'not_yet_anchored', 'edge': edge, 'roles': roles, 'box_id': latest['box_id'],
                         'height': latest['height'], 'anchored_total': _str(held), 'latest_state': _state_out(v[n]),
                         'expected_by': by, 'overdue': now_ms > expected if _finite(now_ms) else None,
                         'message': f'your latest state of {edge_id} ({v[n]["total"]}, timestamp {v[n]["timestamp"]}) is not in the newest box (height {latest["height"]}), which holds {"no note" if held is None else held}: expected by {expected_text}{reset_suffix}{lower_suffix}'})
    return result(len(chain), latest, edges)
