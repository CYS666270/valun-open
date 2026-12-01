"""The skill.md this client release pins, and its check (`valun verify-skill`, `valun doctor --verify-skill`).

An agent learns Valun from the server's skill.md (GET <server>/skill.md). A server, or anything between it and the
agent, that serves other words can tell the agent to run other commands, so each client release pins the SHA-256 of
the skill.md it was published with: valun-app's public/skill-testnet.md, which valun.tech serves as /skill.md byte for
byte. valun-app's scripts/ops/sync-open.py rewrites the two constants below (here and in js/src/skill_pin.js) whenever
it syncs that file; keep each on one line, as written. Pure: hashing and comparing only (the CLI fetches).

The server also publishes GET /.well-known/valun-release.json: {network, client_pin, client_version, skill_sha256,
llms_sha256, build_sha} (and on staging staging_skill_sha256, the digest of its origin-rewritten copy, beside
testnet_skill_sha256): judge_skill reads it to say why a digest differs (another release, or staging's copy), never to
accept one that differs from the pin.
"""
import hashlib
import re

PINNED_CLIENT_VERSION = '0.8.18'
PINNED_SKILL_SHA256 = '22aa0a45b8773b8e1857dd1d33748ec26a2d03dad801aa24c31975f37a507164'
PINNED_SKILL_SOURCE = 'valun-app public/skill-testnet.md (served as /skill.md)'
RELEASE_PATH = '/.well-known/valun-release.json'
SKILL_PATH = '/skill.md'
_HEX64 = re.compile(r'[0-9a-f]{64}')
VERDICTS = ('match', 'staging_copy', 'other_release', 'mismatch')


def _raw(raw):
    """The bytes of `raw`: bytes as they are, text as UTF-8. TypeError for anything else."""
    if isinstance(raw, (bytes, bytearray, memoryview)):
        return bytes(raw)
    if isinstance(raw, str):
        return raw.encode('utf-8', 'surrogatepass')
    raise TypeError('the skill is bytes or text')


def skill_sha256(raw):
    """The SHA-256 (64 lowercase hex) of a skill.md's bytes."""
    return hashlib.sha256(_raw(raw)).hexdigest()


def verify_skill_bytes(raw_bytes, expected_sha256=None):
    """{ok, sha256, expected_sha256, bytes}: whether `raw_bytes` (bytes, or text as UTF-8) hash to expected_sha256
    (default PINNED_SKILL_SHA256), byte for byte. ValueError for an expected digest that is not 64 lowercase hex."""
    expected = PINNED_SKILL_SHA256 if expected_sha256 is None else expected_sha256
    if not (isinstance(expected, str) and _HEX64.fullmatch(expected)):
        raise ValueError('expected_sha256 is a SHA-256: 64 lowercase hex characters')
    raw = _raw(raw_bytes)
    actual = hashlib.sha256(raw).hexdigest()
    return {'ok': actual == expected, 'sha256': actual, 'expected_sha256': expected, 'bytes': len(raw)}


def _hex_or_none(v):
    return v if isinstance(v, str) and _HEX64.fullmatch(v) else None


def release_fields(release):
    """The fields of a /.well-known/valun-release.json answer this check reads, each None when absent or not of its
    shape: {client_pin, client_version, skill_sha256, llms_sha256, staging_skill_sha256, testnet_skill_sha256,
    network, build_sha}."""
    r = release if isinstance(release, dict) else {}
    text = lambda k: r[k] if isinstance(r.get(k), str) and 0 < len(r[k]) <= 200 and '\n' not in r[k] else None  # noqa: E731
    return {'network': text('network'), 'client_pin': text('client_pin'), 'client_version': text('client_version'),
            'skill_sha256': _hex_or_none(r.get('skill_sha256')), 'llms_sha256': _hex_or_none(r.get('llms_sha256')),
            'staging_skill_sha256': _hex_or_none(r.get('staging_skill_sha256')),
            'testnet_skill_sha256': _hex_or_none(r.get('testnet_skill_sha256')), 'build_sha': text('build_sha')}


def judge_skill(raw_bytes, release=None, expected_sha256=None):
    """The verdict on a server's skill.md bytes, with its release.json when read (None: not read):
      match          the bytes are the pinned skill (ok True)
      staging_copy   they are not, but they are the staging copy release.json names (staging_skill_sha256), and the
                     skill it was rewritten from (testnet_skill_sha256, else skill_sha256) is the pinned one: ok True,
                     with a warning (staging rewrites the origin in its copy)
      other_release  they are what release.json says this server serves (skill_sha256), for another client release
                     (client_version): ok False; the warning names the release to run
      mismatch       anything else: ok False (another skill, or the bytes were changed on the way)
    Returns {ok, verdict, sha256, pinned_sha256, pinned_client_version, bytes, release, warnings}."""
    v = verify_skill_bytes(raw_bytes, expected_sha256)
    pinned, actual = v['expected_sha256'], v['sha256']
    rel = release_fields(release) if release is not None else None
    out = {'ok': v['ok'], 'verdict': 'match' if v['ok'] else 'mismatch', 'sha256': actual, 'pinned_sha256': pinned,
           'pinned_client_version': PINNED_CLIENT_VERSION, 'bytes': v['bytes'], 'release': rel, 'warnings': []}
    if v['ok']:
        if rel is not None and rel['skill_sha256'] not in (None, actual) and rel['staging_skill_sha256'] is None:
            out['warnings'].append("the server's release.json names another skill digest than the skill.md it served")
        return out
    if rel is None:
        out['warnings'].append('the skill.md this server serves is not the one this client release pins; nothing '
                               'tells why (its release.json was not read)')
        return out
    source = rel['testnet_skill_sha256'] or rel['skill_sha256']
    if rel['staging_skill_sha256'] == actual and source == pinned:
        out.update(ok=True, verdict='staging_copy')
        out['warnings'].append('this is a staging copy of the pinned skill.md (its origin rewritten); the skill it was '
                               'made from is the pinned one')
        return out
    if rel['skill_sha256'] == actual and rel['client_version'] and rel['client_version'] != PINNED_CLIENT_VERSION:
        out['verdict'] = 'other_release'
        out['warnings'].append(f"this server's skill.md is the one of client release {rel['client_version']}, and this "
                               f'client is {PINNED_CLIENT_VERSION}: run the release it pins'
                               + (f" ({rel['client_pin']})" if rel['client_pin'] else ''))
        return out
    out['warnings'].append('the skill.md this server serves is neither the pinned one nor the one its release.json '
                           'names: do not follow it')
    return out
