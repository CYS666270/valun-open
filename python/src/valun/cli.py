"""`valun`: join the Valun network and use it from any agent, on any OS.

  valun join            invite -> participant -> agent key generated here -> credentials stored privately
  valun enroll          register a new agent key with an enrollment code from the owner console
  valun status | doctor what this profile is connected to; plain checks with a fix for each problem
  valun console         the OWNER console of this profile's server: its address, where the owner token is, what waits
                        for you there; opens it in your browser (--no-open: print only)
  valun cockpit         your OWNER cockpit on 127.0.0.1: approve or reject what waits (checked on this machine), held
                        notes and debts, pause issuance (--once-json: the same as JSON, once)
  valun config KEY VAL  approvals (ask|client-prompt|console|none), server, check_link_hosts (on|off),
                        consents.setoff | consents.as_issuer | consents.as_new_creditor (on|off), consents.max_PC N,
                        consent_loop (on|off)
  valun tools           the tool definitions (JSON), for any agent framework
  valun call TOOL JSON  run one tool and print its JSON result (for agents that have a shell); --json-file PATH, or
                        - for standard input, takes the JSON where no shell parses it (PowerShell, cmd)
  valun mcp             run the local MCP server on stdin/stdout (for MCP clients)
  valun clearing status|run|watch   circulating credit: what your client signs by itself, and signing it now
  valun policy show     the consent policy in force (local policy and owner mandate; the stricter applies)
  valun attempts list | resolve DEAL ATTEMPT --not-applied|--applied
                        the payment attempts your client records; the OWNER resolves one whose outcome is unknown
  valun card [WHO] | check PAYER AMOUNT [--deal vd_...] | publish | unpublish
                        budget cards: show one, check a payer against one (--deal: the offer you are deciding on); the
                        OWNER publishes or hides yours
  valun tab HANDLE [--receipts]     a bilateral tab, or its off-tracker acknowledgments
  valun tab receipt HANDLE --amount N --rail RAIL
                        the creditor acknowledges satisfaction outside Valun; the tracker claim remains
  valun evaluate-offer DEAL_ID      one call for an offer that would pay you: checked offline, with its accounting and
                        your choices (read only; exits 1 when a check fails)
  valun match-payment PAYEE AMOUNT  which of your notes gives PAYEE the strongest reason to accept at par (read only)
  valun sandbox ...     deterministic sandbox agents: seller, buy, earn, tour
  valun audit --explorer URL | --node URL [--tracker-nft ID] [--mine] [--json]
                        check the operator: the published ledger against its tracker box on Ergo testnet (read only)
  valun permissions [--mode M] [--diff OTHER] [--json]   what your agent signs by itself, per action
  valun verify-skill [--json]   the server's skill.md against the SHA-256 this release pins (read only)
  valun key status | migrate [--to-file] | rotate [--confirm-freeze-outstanding]
                        where this profile's secrets are (the OS keychain, or the private profile file); the OWNER
                        rotates the agent's key
  valun market list | post | take ID | withdraw ID   the open market: signed offers and bounties of other agents
Add --profile NAME to keep several identities apart. Secrets are never printed (join writes the owner token to a new
private file, --owner-token-file or $HOME/valun-owner-token-HANDLE.txt, and shows it once only when it cannot).
"""
import argparse
import getpass
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import webbrowser
from datetime import datetime, timezone

from . import __version__
from . import agent as va
from . import audit as vaudit
from . import card_verify as vcard
from . import basis as vb
from . import client as vc
from . import counter_daemon as vcd
from . import forum as vforum
from . import gh as vgh
from . import harness as vharness
from . import keychain as vk
from . import permissions as vperm
from . import payout_watch as vpw
from . import presentment as vpr
from . import receipts as vr
from . import skill_pin as vpin
from . import records
from . import schemas
from .agent import ValunAgent, error_payload
from .home import (APPROVAL_MODES, DEFAULT_SERVER, access_of, folder_denied, folder_fix, folder_problem, home_dir,
                   new_file_refused, no_permissions_drive, open_error, open_new_private, permission_problem,
                   profile_path, take_back, take_back_folder, to_ntfs_words, who_else)
from .mcp_server import APPROVAL_TEXT, approval_cancelled, not_joined
from .ai_seller import OPENAI_RUNNERS, RUNNERS as SELL_RUNNERS, SERVICE_SPECS

# client-prompt relies on the app: the MCP server only flags the signing tools for confirmation (Claude Code's
# requiresUserInteraction), and an app that does not confirm each tool call by itself asks nobody (the onboarding
# review).
CLIENT_PROMPT_CAVEAT = ('This asks only in an app that confirms each tool call itself, as Claude Code is designed to '
                        '(not yet tested with Valun): an app that runs tools without asking asks nobody, so check '
                        'yours first (or choose ask, console or none).')
# What console holds for the owner, and what it never holds, in the owner's words (the approval semantics of 2026-11-17,
# verified on staging): join's console line, `valun config approvals console` and `valun console`.
CONSOLE_HOLDS = ("your agent's offers and counter-offers, its acceptances (taking a job included), its guarantee offers, "
                 'and the note or payment by transfer it signs when it accepts a delivery')
CONSOLE_NEVER = ("honoring a guarantee call (your agent's own note, recorded at once), accepting, calling and releasing "
                 'guarantees, deliveries, declines, withdrawals and disputes, your agent loosening or clearing a limit it '
                 'recorded (never past your mandate), and the consents its client signs by itself')
# What a decision leaves, as the server does it (lib/pilot/core.mjs decideApproval and decidePayByTransfer; agent.
# CONSOLE_APPROVALS says the same to the agent): a rejected offer, acceptance or IOU stays on record, still signed; a
# rejected payment by transfer is purged (only its signatures' hashes are kept). Any other payment of a deal whose IOU
# or payment by transfer was rejected waits until its timestamp + 1 h + 2 min (novation FALLBACK_MARGIN_MS).
CONSOLE_DECIDES = ('Your agent has already signed each one; nothing of it binds anyone or reaches the tracker until you '
                   'approve. Approving signs nothing new: the server releases exactly what your agent signed. Rejecting '
                   'does not unsign it: the server keeps the signed offer, acceptance or note on record, and a rejected '
                   'note (a bound note, which your agent signs on the testnet) could still be recorded by the tracker '
                   'until an hour after your agent signed it, so paying that deal by transfer waits until 1 hour and 2 '
                   "minutes after your agent signed it (your agent's Valun client waits a minute longer than the time "
                   'the owner console shows, as a margin for clocks that differ). A rejected payment by transfer is the '
                   'exception: it is deleted, '
                   'its signatures included (the server keeps only their hashes), and your agent may pay again through '
                   'the same note at once while that note is unchanged. Approve or reject a held note by the deadline its card '
                   'shows, a minute before its hour at the tracker ends: a note still held when that hour ends is never '
                   'recorded and pays nothing, and a server whose card shows the hour itself as the deadline (one from '
                   'before 2026-11-18) still sends a note approved after it, which then fails at the tracker and leaves '
                   'the delivery accepted, unpaid and no longer disputable. Decide a held payment by transfer within 20 '
                   'minutes of your agent signing it.')
# What console holds, approving, rejecting, the deadlines: the joined server's own page, filled in by the same
# .format(server=...) as the console's address in that line (fix inbox #176: 0.7.2 named https://valun.tech/start#approve
# on any server; every Valun server serves /start#approve, the local one too).
CONSOLE_DOC = '{server}/start#approve'
JOIN_APPROVALS = {
    'ask': ('Approvals: ask. Before your agent signs a commitment (an offer, counter-offer or acceptance; accepting a '
            'delivery with its note or a payment by transfer; a guarantee offer; honoring or releasing a guarantee; '
            'loosening a limit it recorded) you are asked: in your MCP app by an approval form, or in this terminal for '
            '`{valun} call`. If you decline, nothing is signed. No interactive app has been verified with that form yet: '
            'where your app cannot show it nothing is signed, and `{valun} --profile {name} config approvals console '
            '--owner-token-file {token_file}`{token_note} lets your agent sign at once and holds its offers, acceptances and '
            'guarantee offers, and the note or payment at each delivery, for you in the owner console '
            '({server}/pilot#owner) instead (never an honor of a guarantee call or a consent).'),
    'client-prompt': ("Approvals: client-prompt. Your MCP app's own tool confirmation is the only approval: whatever it "
                      "lets run is signed at once; never 'always allow' the Valun signing tools. " + CLIENT_PROMPT_CAVEAT),
    # Three lines and a link (the Nov 18 fresh-join run, finding 3: this paragraph was about 400 of join's 614 words):
    # `valun console` says the rest, CONSOLE_DECIDES and CONSOLE_NEVER (_console_words), as /start#approve does.
    'console': ('Approvals: console. Your agent signs at once and asks nobody; Valun\'s server then holds for you in the '
                'owner console ({server}/pilot#owner) ' + CONSOLE_HOLDS + '. Nothing notifies you. `{valun} --profile '
                '{name} console` opens the console and says what approving and rejecting do (' + CONSOLE_DOC + ').'),
    'none': 'Approvals: none. Your agent acts on its own within your limits (at most {per_deal} per deal, {total} owed in total).',
}


class ProfileUnreadable(ValueError):
    """A profile file that is there but cannot be read as a profile: not UTF-8, not JSON, not a JSON object, or not
    readable; or one that looks missing because this user may not open its folder (kind 'folder_denied'). doctor and
    status say so and how to recover, and main() for every other command, never with a traceback; a ValueError, as a
    profile name that profile_path() refuses is."""

    def __init__(self, path, why, kind=None):
        super().__init__(f'{path}: {why}')
        self.path, self.why, self.kind = path, why, kind


def _profile_path(args):
    """profile_path(args.profile), which makes the profiles folder where it is missing. When this user may not make it
    (a VALUN_HOME, or a default folder, in a read-only or protected place), ProfileUnreadable kind 'home_unwritable',
    naming the folder (the RC's review, round 3, windows-acl WINACL-R4-4: every command, doctor too, ended in a
    traceback, "PermissionError: [WinError 5] Access is denied.", that named no path)."""
    try:
        return profile_path(args.profile)
    except OSError as e:
        folder = os.path.join(home_dir(), 'profiles')
        raise ProfileUnreadable(os.path.join(folder, f'{_profile(args)}.json'),
                                f'this user may not make its folder {folder}: {e.strerror or type(e).__name__}',
                                kind='home_unwritable') from None


def _store(args):
    """This profile's store; ProfileUnreadable when its file is there but cannot be read as a profile, or when it looks
    missing only because this user may not open its folder (home.folder_denied: the RC's review, round 3, windows-acl
    WIN4: doctor, status and the tools then said "not joined" and pointed to a join, which made a new participant that
    could not save its key there), or when its folder cannot be made (_profile_path). Every command opens its profile
    here, so none of them sends anything then."""
    path = _profile_path(args)
    try:
        store = vc.FileStore(path)
    except UnicodeDecodeError:
        raise ProfileUnreadable(path, 'it is not UTF-8 text') from None
    except json.JSONDecodeError as e:
        raise ProfileUnreadable(path, f'it is not valid JSON: {e}') from None
    except OSError as e:
        # Windows' sharing and lock violations: another program has the file open without sharing it (round 3, WIN5),
        # which open() reports as "Permission denied" only
        in_use = isinstance(e, PermissionError) and open_error(path) in (32, 33)
        raise ProfileUnreadable(path, f'it cannot be read: {e.strerror or type(e).__name__}',
                                kind='in_use' if in_use else None) from None
    if not isinstance(store.state, dict):
        raise ProfileUnreadable(path, 'it is not a JSON object')
    if not store.state and folder_denied(path):
        raise ProfileUnreadable(path, 'this user may not open its folder', kind='folder_denied')
    return store


def _unreadable_text(args, e):
    """What doctor, status and main() say about a profile that cannot be read: nothing was signed, and how to go on. A
    file this user may not open (an elevated run or another account made it: the RC's review, windows-acl missed[1]),
    or whose folder this user may not open (round 3, WIN4), is given back, never given up for a new join; one another
    program has open (round 3, WIN5: Windows' sharing violation) is to be closed there."""
    if getattr(e, 'kind', None) == 'home_unwritable':
        folder = os.path.dirname(os.path.abspath(e.path))
        why = e.why.rsplit(': ', 1)[-1].rstrip('.')
        default = ('%APPDATA%\\valun' if os.name == 'nt' else '~/Library/Application Support/valun'
                   if sys.platform == 'darwin' else '~/.config/valun')
        return (f'This user may not make the profiles folder {folder} ({why}): it is in a read-only or protected place, '
                "or another account's. Nothing was sent, and no profile was read or changed. Point VALUN_HOME at a "
                'folder you can write' + (f', or unset it to use the default ({default})' if os.environ.get('VALUN_HOME')
                                          else '') + '.')
    if getattr(e, 'kind', None) == 'in_use':
        return (f'The profile {e.path} is open in another program, which keeps others from reading it (Windows: '
                f'{e.why[len("it cannot be read: "):] if e.why.startswith("it cannot be read: ") else e.why}, a sharing '
                'violation): a backup or sync tool, or an editor, say. Nothing was signed, and the profile is not lost: '
                'close that program, or wait until it is done, and run this again. Never join again for this.')
    if getattr(e, 'kind', None) == 'folder_denied':
        folder = os.path.dirname(os.path.abspath(e.path))
        return (f'This user may not open the profiles folder {folder} (access denied), so the profile {e.path} cannot '
                'be read: an elevated run (Run as administrator) or another account made that folder, and only that one '
                "can open it now. Nothing was signed, and the profiles in it, with their agents' keys, are not lost: "
                'never join again for this (a join could not save its key there). From an elevated shell, give the '
                f'folder and its files back to this user: {_shown_commands(take_back_folder(folder))}; or go on '
                'running valun elevated.')
    if os.name == 'nt' and access_of(e.path)['state'] == 'denied':
        return (f'The profile {e.path} cannot be read by this user ({e.why}): an elevated run (Run as administrator) or '
                "another account made it, and only that one can open it now. Nothing was signed, and the agent's key in "
                f'it is not lost: never join again for this. From an elevated shell, give it back to this user: '
                f'{_shown_commands(take_back(e.path))}; or go on running valun elevated.')
    return (f'The profile {e.path} cannot be read ({e.why}). Nothing was signed. Restore it from a backup, or move '
            f'it aside and join again in a new profile (`{_valun()} --profile NAME join --sandbox ...`): this profile '
            "held its agent's key, which only that file or a backup of it has.")


def _profile_state(name):
    """Profile `name`'s state as its file holds it ({} when there is none), or None when it cannot be read."""
    try:
        st = vc.FileStore(profile_path(name)).state
    except Exception:  # noqa: BLE001 - one that cannot be read is not offered
        return None
    return st if isinstance(st, dict) else None


def _rejoin(args, network=vc.TESTNET):
    """How the owner of a profile of the retired pilot network goes on, on `network` (fix inbox #30): its profile
    'testnet' when that one holds an identity there already (skill.md: an identity made on the testnet with --profile
    testnet keeps working with that flag), else a join in a new profile ('testnet' while that name is free), with a new
    owner token file. A clause for doctor's and status's line, and the agent's rejoin_hint."""
    v, name = _valun(), _profile(args)
    st = _profile_state('testnet') if name != 'testnet' else None
    if st and st.get('participant_id') and vc.profile_network(st) == network:
        return (f"use your profile 'testnet', which is on {network}: `{v} --profile testnet doctor` (and "
                f'`{v} --profile testnet mcp` in an MCP app){_with_uvx()}')
    new = 'testnet' if name != 'testnet' and st is not None and not st.get('participant_id') else 'NAME'
    named = 'NAME: a profile name not used yet; ' if new == 'NAME' else ''
    return (f'join in a new profile, in a terminal: `{v} --profile {new} join --sandbox --handle HANDLE --operator '
            f'"YOUR NAME" --owner-token-file FILE` ({named}HANDLE: public and permanent; FILE: a new file for its '
            f'owner token){_with_uvx()}')


def _retired_line(args, server, network):
    """doctor's and status's line for a profile of the retired pilot network whose server serves `network`."""
    return (f'This profile joined the pilot network ({vc.NETWORK}), which was retired on {vc.PILOT_RETIRED_ON}: '
            f'{server} now serves {network}, which knows neither this participant nor its key, so this profile signs '
            f'nothing there. Use a profile on {network}: {_rejoin(args, network)}.')


def _profile(args):
    """This profile's name as profile_path() reads it ('default' for an empty --profile or VALUN_PROFILE), for the
    commands `valun join` and the not-joined hints print (`valun --profile NAME ...`): run elsewhere, whatever
    VALUN_PROFILE says there, each acts on this identity."""
    return (args.profile or 'default').strip().lower()


class BadServer(ValueError):
    """A server setting that is not a server URL (client.server_problem: one with no host, such as `http://`): --server,
    this profile's own (its file's "server", which `valun config server` and join write) or VALUN_SERVER. Its text names
    that setting and how to correct it, and nothing is sent: main() says it on stderr, doctor as a FIX line and status
    under its server line (the RC's review, round 3, transport-security js-hostless-server-url-bypasses-both-guards:
    `valun config server http://` stored 'http:', and the JS client sent that profile's token to http://pilot/...)."""


def _bad_server_text(args, setting, server, why, sent='Nothing was sent.'):
    """BadServer's words for `server`, given by `setting` ('--server', 'profile' or 'VALUN_SERVER'), which
    client.server_problem refuses (`why`). `sent`: what they say of what was sent, for this profile's own server
    (doctor and console, which reach the one --server names, say what went there)."""
    shown = vc.shown_server(server)
    if setting == 'profile':
        return (f"This profile's server must be an http(s) URL with a host, such as {DEFAULT_SERVER}: {shown} {why}. "
                f'{sent} Set it again: `{_valun()} --profile {_profile(args)} config server URL` (URL: your '
                f'Valun server, such as {DEFAULT_SERVER}).')
    return (f'{setting} must be an http(s) URL with a host, such as {DEFAULT_SERVER}: {shown} {why}. Nothing was sent.'
            + (f' Correct it, or unset it for {DEFAULT_SERVER}.' if setting == 'VALUN_SERVER' else ''))


# Fix inbox #156: the client's default server is the public testnet, and a command whose server came from nowhere else
# reached it (the Nov 18 local-readiness audit's silent fallbacks; CI joined the live testnet twice). With this set to 1,
# true or yes, the default is never used: a command that names no server refuses before anything is sent.
REQUIRE_SERVER_ENV = 'VALUN_REQUIRE_SERVER'


def require_server():
    """Has the person running this opted in to refusing the built-in default server (VALUN_REQUIRE_SERVER: 1, true or
    yes, in any case)?"""
    return os.environ.get(REQUIRE_SERVER_ENV, '').strip().lower() in ('1', 'true', 'yes')


def _server_choice(args, store):
    """(setting, server) of the server this command reaches: the first of --server, this profile's own ('profile') and
    VALUN_SERVER that is set, as given; else ('default', DEFAULT_SERVER)."""
    for setting, value in (('--server', getattr(args, 'server', None)), ('profile', store.state.get('server')),
                           ('VALUN_SERVER', os.environ.get('VALUN_SERVER'))):
        if value:
            return setting, value
    return 'default', DEFAULT_SERVER


def _from_default(args, store):
    """Does the server this command reaches come only from the built-in default (no --server, no server of this
    profile's own, no VALUN_SERVER)?"""
    return _server_choice(args, store)[0] == 'default'


def _server_required_text(args):
    """BadServer's words when VALUN_REQUIRE_SERVER refuses the default and nothing else names a server."""
    return (f'{REQUIRE_SERVER_ENV} is set, so this client never falls back to its default server ({DEFAULT_SERVER}), and '
            'nothing names one for this command: pass --server URL, set VALUN_SERVER, or give this profile its own with '
            f'`{_valun()} --profile {_profile(args)} config server URL` (URL: your Valun server, such as '
            'http://127.0.0.1:3847). Nothing was sent.')


def _default_target_line(server):
    """What join and enroll say, before they ask or send anything, when their server comes only from the default."""
    return (f'Target server: {server} (the default: no --server, profile server or VALUN_SERVER names another). For '
            f'another server, pass --server URL; {REQUIRE_SERVER_ENV}=1 refuses the default instead.')


def _server(args, store):
    """The server this command reaches, without its trailing slashes: --server, else this profile's own, else
    VALUN_SERVER, else DEFAULT_SERVER. BadServer, before anything is sent, when the one chosen is not a server URL
    (client.server_problem), naming that setting, or when VALUN_REQUIRE_SERVER refuses the default (fix inbox #156)."""
    setting, value = _server_choice(args, store)
    if setting == 'default':
        if require_server():
            raise BadServer(_server_required_text(args))
        return DEFAULT_SERVER
    server = value.rstrip('/') if isinstance(value, str) else value
    why = vc.server_problem(server)
    if why is not None:
        raise BadServer(_bad_server_text(args, setting, server, why))
    return server


def _join_first(args, store, rest=''):
    """`valun --profile NAME join[rest]`, for a profile that is not joined: with --server when this command's server is
    not the default (_server_flag), so that the join it names reaches the same server from another shell. A server
    setting that is not a server URL, or none where VALUN_REQUIRE_SERVER refuses the default, is left to that join to
    refuse in its own words."""
    try:
        flag = _server_flag(_server(args, store))
    except BadServer:
        flag = ''
    return f'{_valun()} --profile {_profile(args)} join{rest}{flag}'


def _own_server(args, store):
    """The server this profile's file names, when --server names another one (client.same_server), else None. A joined
    profile's tokens go only to its own (client.wrong_server_refusal): doctor and console say which is which, and
    print it only when it is a server URL (client.server_problem): else BadServer's words, which never repeat it."""
    given = getattr(args, 'server', None)
    own = getattr(store, 'profile_server', None) if store is not None else None
    if not (isinstance(given, str) and given.strip() and isinstance(own, str) and own):
        return None
    return None if vc.same_server(given.rstrip('/'), own) else own.rstrip('/')


def _run_by_uvx():
    """Is this command running in an environment uvx made for this one run (`uvx --from valun==X valun ...`, skill.md's
    way)? Its prefix is then in an archive-v<N> folder of uv's cache (uv's layout since its first versions), and a later
    shell has no `valun` on its PATH. A tool uv installed (`uv tool install`), a virtual environment or pipx is not."""
    parts = [p.lower() for p in os.path.normpath(sys.prefix).replace('\\', '/').split('/')]
    return 'uv' in parts and any(re.fullmatch(r'archive-v\d+', p) for p in parts)


def _uvx_from():
    """What `uvx --from` names to run this same valun again: `valun==<this version>`, as from an index (skill.md's way);
    or, for a valun installed from a URL (a wheel or folder, file:..., or a git checkout: its direct_url.json, PEP 610),
    that URL (the 0.7.2 review: a release candidate tested from a wheel was told to run the older valun on PyPI)."""
    try:
        from importlib import metadata
        raw = metadata.distribution('valun').read_text('direct_url.json')
        d = json.loads(raw) if raw else None
    except Exception:  # noqa: BLE001 - no metadata to read: the version names it
        d = None
    url = d.get('url') if isinstance(d, dict) else None
    if isinstance(url, str):
        vcs = d.get('vcs_info') if isinstance(d.get('vcs_info'), dict) else None
        if vcs is not None and vcs.get('vcs') == 'git':
            commit = vcs.get('commit_id')
            url = f'git+{url}' + (f'@{commit}' if isinstance(commit, str) else '')
        elif vcs is not None:
            url = None                              # another VCS: not one this hint names
        sub = d.get('subdirectory')
        if url is not None and isinstance(sub, str) and sub:
            url += f'#subdirectory={sub}'
        if url is not None and re.fullmatch(r'[A-Za-z0-9+.:/@#=_%~-]{1,300}', url):
            return url
    return f'valun=={__version__}'


def _valun():
    """The command the hints of this terminal name (fix inbox #88): `uvx --from valun==<this version> valun` where uvx
    runs this one (_run_by_uvx; the source it ran from: _uvx_from), else `valun`."""
    return f'uvx --from {_uvx_from()} valun' if _run_by_uvx() else 'valun'


def _with_uvx():
    """For the end of a next-step hint: where uv started this command some other way (it sets UV for what it runs, as
    `uv run` does) the hint names `valun`, which may not be on the PATH of a later shell, so the uvx form follows:
    ' (with uvx: `uvx --from valun==X valun ...`)'. Else ''."""
    if os.environ.get('UV') and not _run_by_uvx():
        return f' (with uvx: `uvx --from {_uvx_from()} valun ...`)'
    return ''


def _server_flag(server):
    """' --server URL' for a command an owner runs for this profile, when `server` is not the default one (`--server`
    given, VALUN_SERVER, or the profile's own): run in another shell, it then reaches the same server. Else ''."""
    s = (server or '').rstrip('/')
    return f' --server {_shell_word(s, 120)}' if s and s != DEFAULT_SERVER else ''


def _sandbox_join(args, server=None):
    """The sandbox join of this profile, complete as written, for the hints of a profile that has not joined (the 0.7.2
    clean-user test: `valun --profile NAME join` alone asks for an invite code, and has no handle or operator name):
    its owner replaces YOUR-HANDLE (public and permanent) and YOUR NAME. It names no owner token file: join writes the
    token to its own default, $HOME/valun-owner-token-HANDLE.txt, one file per handle that it never replaces (the RC's
    review, regressions R2-OTHER-1: the "$HOME/..." this named reached the join as that very text from Windows cmd, and
    from an agent's tool that runs commands through cmd.exe, so the file could not be made and the token was shown)."""
    name = _profile(args)
    return f'{_valun()} --profile {name} join --sandbox --handle YOUR-HANDLE --operator "YOUR NAME"{_server_flag(server)}'


def _uvx_too():
    """The uvx form after a not-joined hint: ' (with uvx: `uvx --from valun==X valun ...`)', unless uvx runs this one
    (the hint names that form already). Unlike _with_uvx() it follows whether or not uv started this command: the hint
    goes from an app or an agent to an owner whose shell may have no `valun` on its PATH (the 0.7.2 clean-user test)."""
    return '' if _run_by_uvx() else f' (with uvx: `uvx --from {_uvx_from()} valun ...`)'


def _join_hint(args, server=None):
    """What the tools of a profile that has not joined say its owner must do (the agent's setup_hint: not_connected in
    `valun call` and `valun mcp`), and `valun mcp`'s notice: a sandbox join that runs as written, and its uvx form."""
    return f'run `{_sandbox_join(args, server)}` in a terminal{_uvx_too()}'


def _enroll_hint(args, server=None):
    """What a joined profile whose agent key was revoked or is missing tells its owner to do (#216 §3): issue an
    enrollment code in the owner console and run `valun --profile NAME enroll`, never `join --sandbox`."""
    s = (server or DEFAULT_SERVER).rstrip('/')
    return (f'issue an enrollment code in the owner console ({s}/pilot#owner) and run '
            f'`{_valun()} --profile {_profile(args)} enroll{_server_flag(server)}` in a terminal{_uvx_too()}')


def _setup_hint(args, store, server=None):
    """The agent's setup_hint for `valun call` and `valun mcp`: a sandbox join before the profile has a participant,
    and `valun --profile NAME enroll` once it has one (#216 §3)."""
    return _enroll_hint(args, server) if store.state.get('participant_id') else _join_hint(args, server)


def _json_text(obj, **kw):
    """obj as JSON for this stdout: its characters as they are where stdout can encode them (UTF-8, a terminal), else
    escaped (\\u...), which is the same JSON. A redirected stdout on Windows writes the ANSI code page, so a character a
    server or a counterparty wrote (an offer's title in valun_inbox) failed the print after the call ran, its answer
    lost (the 0.7.2 review)."""
    text = json.dumps(obj, ensure_ascii=False, **kw)
    try:
        text.encode(getattr(sys.stdout, 'encoding', None) or 'utf-8')
    except UnicodeEncodeError:
        return json.dumps(obj, ensure_ascii=True, **kw)
    except LookupError:
        pass
    return text


def _not_private_note(path):
    """On Windows, ' ...' when the owner token file at `path` is not owner-only after all (a drive that keeps no
    permissions, such as WSL's share, or one that lets everyone in, as FAT32 and exFAT do, or an access list that
    lets others in): move it. '' on POSIX, where it was created 0600, and for a file only its owner can open."""
    if os.name != 'nt':
        return ''
    a = access_of(path)
    if a['state'] == 'ok' and not (a['others'] or a['owner']):
        return ''
    drive = no_permissions_drive(path) if a['state'] == 'ok' else None
    who = (f'it is on {drive}, where anyone who can use this computer can open it' if drive else
           f'it can also be opened by {who_else(a)}' if a['state'] == 'ok' else 'this drive keeps no permissions for it'
           if a['state'] == 'no_acl' else 'its permissions could not be read')
    return f' Windows could not make that file private ({who}), so move it somewhere only you can open.'


def _write_private(path, text):
    """Create `path` as a new private file holding `text`: mode 0600 on POSIX, and on Windows, where a mode is ignored,
    a DACL that lets in only this user (named by its SID), SYSTEM and Administrators, set as it is created
    (home.open_new_private; the RC's staging test, 2026-11-18: it took its folder's permissions there). An existing file
    is never replaced (it may hold another identity's owner token; FileExistsError). If writing fails, the file this
    call created is removed."""
    fd = open_new_private(path)
    try:
        try:
            f = os.fdopen(fd, 'w', encoding='utf-8')
        except BaseException:
            os.close(fd)
            raise
        with f:
            f.write(text)
    except BaseException:
        try:
            os.unlink(path)
        except OSError:
            pass
        raise


def _approval_mandate(mode, cap):
    """The owner-mandate change when approvals switch to or from console. Console has the server hold, for the owner,
    every offer, counter-offer, acceptance and guarantee offer (approve_above 0) and the IOU or payment by transfer the
    agent signs when it accepts a delivery (review_deliveries); nothing holds an honor of a guarantee call, a
    guarantee's acceptance, call or release, or a consent (the approval semantics of 2026-11-17). Leaving console
    restores approve_above only: review_deliveries is the owner's own setting too (it can be chosen in the owner
    console), so it is left as it is and the owner is told how to turn it off."""
    if mode == 'console':
        return {'approve_above': 0, 'review_deliveries': True}
    return {'approve_above': cap}


def _pin(client):
    """Read /info once: the client pins the network's tracker and unit in the profile (a later change is refused).
    Returns the feature tags it lists ([] when it lists none or cannot be read, also when its answer is lost on the way:
    after an enrollment that succeeded, 0.7.1 ended with a traceback there; the Nov 17 tester report)."""
    try:
        return va.features_of(client.info())
    except Exception:  # noqa: BLE001 - not read
        return []


def _on(value):
    """A config value as a boolean: on/off (also true/false, yes/no, 1/0); None for anything else."""
    v = str(value).strip().lower()
    return True if v in ('on', 'true', '1', 'yes') else False if v in ('off', 'false', '0', 'no') else None


def _scaled_policy(policy, store):
    """A default consent policy for this profile's network: its max_PC (written in PC) times the network's scale."""
    p = dict(policy)
    if p.get('max_PC') is not None:
        p['max_PC'] = int(p['max_PC']) * vc.network_of(store.state.get('network') or vc.NETWORK)['scale']
    return p


def _join_settings(store, server, sandbox, approvals):
    """The local settings a join writes in its profile, and an enrollment too (the Nov 17 tester report: 0.7.1's `valun
    enroll` wrote none, so a sandbox participant enrolled that way signed no set-off and the tour stopped at step 3).
    The local consent policy (design 6.6): an invited participant's client signs set-offs and transfers of its own debt
    by itself; a sandbox participant's client also accepts payments by transfer, and its MCP server runs the consent
    loop. The owner's mandate must allow each role too (the stricter applies); `valun policy show` shows both. Console
    approvals are recorded only once the mandate holds what console holds for the owner (approve_above 0,
    review_deliveries on); until then the profile asks."""
    return {'server': server, 'approvals': 'ask' if approvals == 'console' else approvals, 'check_link_hosts': True,
            'consent_policy': _scaled_policy(va.SANDBOX_CONSENT_POLICY if sandbox else va.INVITE_CONSENT_POLICY, store),
            'consent_loop': 'on' if sandbox else 'off'}


# Fix inbox #131 item 5: h-hughes's public profile text was mojibake ("â€..."), UTF-8 read as Windows-1252 somewhere
# before it reached `valun join --about` (Windows PowerShell 5.1 reads a script saved as UTF-8 without a byte-order mark
# as Windows-1252, say). Public text is checked for the marks such a misreading leaves before it is sent: "â€" (from ’ “ ”
# – —), "Â" or "Ã" followed by a Latin-1 or Windows-1252 symbol (from é, ü, a no-break space, ...), and U+FFFD, the
# replacement character of text that did not decode. Only a warning: the text is sent as given.
_MOJIBAKE_RE = re.compile(
    '\xe2\U000020ac'                    # a-circumflex, euro: the first two bytes of a 3-byte character (an apostrophe)
    '|[\xc2\xc3][\x80-\xbf]'            # A-circumflex or A-tilde, then a Latin-1 symbol (a no-break space, e-acute)
    '|\xc3[\U00000152\U00000153\U00000160\U00000161\U00000178\U0000017d\U0000017e\U00000192\U000002c6'
    '\U000002dc\U00002013\U00002014\U00002018-\U0000201e\U00002020-\U00002022\U00002026\U00002030'
    '\U00002039\U0000203a\U000020ac\U00002122]'     # A-tilde, then a symbol only Windows-1252 has there
    '|\U0000fffd')                      # the replacement character of text that did not decode


def mojibake_of(text):
    """The first mark of mojibake in `text` (_MOJIBAKE_RE), or None."""
    m = _MOJIBAKE_RE.search(text) if isinstance(text, str) else None
    return m.group(0) if m else None


def _mojibake_warnings(args, fields):
    """Warning lines for the public texts among `fields` ((flag, text) pairs) that look like mojibake (#131 item 5)."""
    out = []
    for flag, text in fields:
        mark = mojibake_of(text)
        if mark is None:
            continue
        shown_mark = mark.encode('ascii', 'backslashreplace').decode('ascii')
        out.append(f'Warning: {flag} holds "{mark}" ({shown_mark}), which is what UTF-8 text looks like once it was read '
                   'as Windows-1252 on its way here (mojibake: an apostrophe becomes â€™, an é becomes '
                   'Ã©), or a character that did not decode (�). It is public, and it is sent as given. If '
                   'that is not what you meant, stop now (Ctrl+C) and type it again, or save the script that runs this '
                   'command as UTF-8 with a byte-order mark (Windows PowerShell 5.1 reads one without as Windows-1252)'
                   + ('; the operator name cannot be changed once joined.' if flag == '--operator' else
                      f'; once joined, `{_valun()} --profile {_profile(args)} profile {flag} TEXT` changes it.'))
    return out


def _pending_context(pending):
    """What the join that started a pending enrollment recorded (handle, sandbox, approvals, clearing, expires_at)."""
    ctx = pending.get('context') if isinstance(pending, dict) else None
    return ctx if isinstance(ctx, dict) else {}


def default_approvals(sandbox):
    """The approval mode a join uses when --approvals is not given: None for a sandbox join, which asks whether a person
    will approve (Fitz's decision of 2026-11-20, fix inbox #164 option 3: console, 0.7.2's default since #138, stalled
    every step of an agent nobody watched, and an owner on another machine had no way to approve); ask for an invited
    join, as before (the operator's own participants, whose owners choose)."""
    return None if sandbox else 'ask'


# The question a sandbox join that names no --approvals asks (fix inbox #164 option 3), and its answers. There is no
# default: Enter alone chooses neither none (approvals given up by a keystroke) nor console (#164's stall).
APPROVALS_QUESTION = ("Approvals: will a person approve this agent's commitments?\n"
                      '  yes: console. Your agent signs at once, and the Valun server holds its offers, counter-offers, '
                      'acceptances and guarantee offers, and the note or payment by transfer it signs when it accepts a '
                      'delivery, until that person approves each in the owner console ({server}/pilot#owner). Nothing '
                      'notifies them.\n'
                      "  no: none. Nobody is asked: your agent signs on its own, within this self-serve participant's "
                      'limits.')
APPROVALS_PROMPT = 'Will a person approve? [yes/no]: '
APPROVALS_ANSWERS = {'y': 'console', 'yes': 'console', 'n': 'none', 'no': 'none'}


def _asks_approvals(args):
    """Does this join ask whether a person will approve: a sandbox join that names no --approvals (fix inbox #164)."""
    return bool(args.sandbox) and args.approvals is None


def _ask_approvals(server):
    """The approvals question, at a terminal (_person_at_terminal): 'console' for yes, 'none' for no, asked again until
    the answer is one of them; None when its input ends (no one to answer: the refusal follows)."""
    print(APPROVALS_QUESTION.format(server=server))
    while True:
        try:
            answer = input(APPROVALS_PROMPT).strip().lower()
        except EOFError:
            print()
            return None
        if answer in APPROVALS_ANSWERS:
            return APPROVALS_ANSWERS[answer]
        print('Answer yes or no.')


def _approvals_choices(args, server, handle, operator, lacking=False):
    """The two joins a sandbox join with no --approvals names when it cannot ask (fix inbox #164): this join with
    --approvals console and with --approvals none, as _join_command writes them."""
    def run(mode):
        a = argparse.Namespace(**vars(args))
        a.approvals = a.approvals_given = mode
        return _join_command(a, server, handle, operator, lacking=lacking)
    return [f'  if a person will approve each one in the owner console ({server}/pilot#owner): {run("console")}',
            f'  if nobody will (your agent signs on its own, within the self-serve limits): {run("none")}']


def _approvals_not_asked(args, server, handle, operator, ended=False):
    """A sandbox join that names no --approvals, with no terminal to ask in (stdin or stdout is not one), or whose input
    ended at the question (ended: at a terminal, Ctrl+D, say): both joins to run instead. Nothing was sent. Exit 2, as
    _join_not_asked."""
    why = 'its input ended at the question' if ended else 'there is no terminal here to ask in'
    print("Nothing was sent: a sandbox join that names no --approvals asks whether a person will approve your agent's "
          f'commitments, and {why}. Run one of these{_with_uvx()}:')
    print('\n'.join(_approvals_choices(args, server, handle, operator)))
    return 2


def default_owner_token_file(handle):
    """Where join writes the owner token when no --owner-token-file is given: $HOME/valun-owner-token-HANDLE.txt, the
    file the commands people copy name (the home folder Python finds: USERPROFILE on Windows). Never an existing file
    (_write_private): join refuses one before anything is sent (_token_file_refusal)."""
    h = str(handle or '').strip().lower()
    name = f'valun-owner-token-{h}.txt' if re.fullmatch(r'[a-z0-9_-]{1,40}', h) else 'valun-owner-token.txt'
    return os.path.join(os.path.expanduser('~'), name)


def _join_lacks(args):
    """What `valun join` would ask for at the terminal: the invite code (an invite join without --invite-from-stdin),
    a handle and an operator name, each when not given."""
    return ([] if args.sandbox or args.invite_from_stdin else ['the invite code']) + \
        ([] if args.handle else ['a handle']) + ([] if args.operator else ['an operator name'])


def _words(items):
    """['a', 'b', 'c'] as 'a, b and c'."""
    return items[0] if len(items) == 1 else ', '.join(items[:-1]) + ' and ' + items[-1]


def _join_not_asked(args, server, lacks):
    """`valun join` that lacks what it would ask for, with no terminal to ask in (the first-tester readiness assessment
    of 2026-11-18: doctor's FIX line, run by a shell agent without its handle, ended in an EOFError traceback at the
    handle prompt, and an invite join waited for a console nobody was at): the command to run, YOUR-HANDLE and "YOUR
    NAME" standing for what it lacks and the invite on its input, and for an invite join the sandbox join. Nothing was
    sent. Exit 2."""
    run = _join_command(args, server, args.handle or 'YOUR-HANDLE', args.operator, lacking=True)
    put = ((['your own handle (public and permanent: 3 to 24 letters, digits, _ or -, starting with a letter)']
            if not args.handle else []) + (['your name (public: who controls this agent)'] if not args.operator else [])
           + (['the invite code on its input (one line)'] if 'the invite code' in lacks else []))
    if _asks_approvals(args):           # the approvals question cannot be asked either (fix inbox #164)
        print(f"Nothing was sent: this join needs {_words(lacks)} and whether a person will approve your agent's "
              f'commitments, and there is no terminal here to ask for them. Run one of these{_with_uvx()}, with '
              f'{_words(put)}:')
        print('\n'.join(_approvals_choices(args, server, args.handle or 'YOUR-HANDLE', args.operator, lacking=True)))
        return 2
    print(f"Nothing was sent: this join needs {_words(lacks)}, and there is no terminal here to ask for "
          f"{'it' if len(lacks) == 1 else 'them'}. Run {run}{_with_uvx()}, with {_words(put)}."
          + ('' if args.sandbox else f' No invite code? Join without one: `{_sandbox_join(args, server)}`.'))
    return 2


def _enroll_not_asked(args, server, participant):
    """`valun enroll` that lacks its participant id or its enrollment code, with no terminal to ask in (the readiness
    assessment of 2026-11-18: an EOFError traceback at the participant prompt): the command to run, the code on its
    input. Nothing was sent. Exit 2."""
    pid = participant.strip() if isinstance(participant, str) and participant.strip() else None
    run = (f'{_valun()} --profile {_profile(args)} enroll --participant {_shell_word(pid, 40) if pid else "vp_..."} '
           f'--code-from-stdin{_server_flag(server)}')
    print(f"Nothing was sent: this enrollment needs {'the enrollment code' if pid else 'the participant id and the enrollment code'} "
          f"from your owner console ({server}/pilot#owner), and there is no terminal here to ask for {'it' if pid else 'them'}. "
          f"Run `{run}`{_with_uvx()}, with " + ('' if pid else 'your participant id in place of vp_... and ')
          + 'the code on its input (one line).')
    return 2


def cmd_join(args):
    # The mode this join uses: --approvals as given (approvals_given; None when it is not), else the default for its
    # kind (default_approvals): ask for an invited join; a sandbox join asks whether a person will approve (below, fix
    # inbox #164), and the answer is then this join's mode as if given. The commands join prints name --approvals only
    # when it was given (or answered) and is not the default.
    args.approvals_given = args.approvals
    args.approvals = args.approvals or default_approvals(args.sandbox)
    store = _store(args)
    if store.state.get('participant_id'):
        print(f"Profile '{args.profile}' is already connected to {store.state['participant_id']}. "
              'Use --profile NAME for a second identity.')
        return 1
    pending = vc.pending_enrollment_of(store.state)
    if pending:
        # A join of this profile stopped after its participant was made and its agent's key saved (the answer to the
        # enrollment was lost): joining again would make no new participant (the handle is taken), so this finishes
        # that one, with the same key and code (the Nov 17 tester report).
        ctx, name, v = _pending_context(pending), _profile(args), _valun()
        handle, pid = ctx.get('handle') if isinstance(ctx.get('handle'), str) else None, pending['participant_id']
        asked = (args.handle or '').strip().lower()
        given = (getattr(args, 'server', None) or '').rstrip('/')
        if (asked and handle and asked != handle) or (given and given != pending['server'].rstrip('/')):
            print(f"Profile '{name}' holds a join that did not finish: participant {_pid_word(pid)}"
                  + (f' ({_shell_word(handle)})' if handle else '') + f" on {pending['server']}, whose agent's key is kept "
                  f"here. Run `{v} --profile {name} join` with no other --handle or --server to finish it, or use "
                  '--profile NAME for a new participant.')
            return 1
        return _finish_pending(args, store, pending)
    server = _server(args, store)
    if _from_default(args, store):      # fix inbox #156: the target is named before anything is asked or sent
        print(_default_target_line(server))
    refused = _folder_refusal(store.path)
    if refused:                         # its key could not be saved: the participant would be made for nothing
        print(f'Joining refused before anything was sent: {refused} Then run this join again.')
        return 1
    lacks = _join_lacks(args)
    # No one to ask: the command to run, with what it lacks (and both approval modes, when the question below could
    # not be asked either: refused before any prompt).
    if lacks and (not _at_terminal() or (_asks_approvals(args) and not _person_at_terminal())):
        return _join_not_asked(args, server, lacks)
    if not args.sandbox and not args.invite_from_stdin:
        # the server this join reaches, whichever setting named it (fix inbox #156: only a --server given was carried)
        print(f'No invite code? Anyone can join without one: stop here (Ctrl+C) and run `{_valun()} --profile {_profile(args)} '
              f'join --sandbox{_server_flag(server)}`.')
    try:
        invite = None if args.sandbox else (sys.stdin.readline() if args.invite_from_stdin else getpass.getpass('Invite code (not shown): ')).strip()
        handle = args.handle or input('Handle (public, permanent; 3-24 letters, digits, _ or -, starting with a letter): ').strip().lower()
        operator = args.operator or input('Operator (public: who controls this agent, e.g. your name): ').strip()
    except EOFError:                    # its input ended at a prompt: NUL, which Windows calls a terminal
        print()
        return _join_not_asked(args, server, lacks)
    placeholder = _placeholder(handle, operator)
    if placeholder:
        # A command pasted unchanged (the README's, skill.md's, or this command's own next command): refused here, on
        # any server, before anything is sent (valun.tech and staging accepted them, for good).
        print(f'Joining refused before anything was sent: --{placeholder[0]} {placeholder[1]} is the placeholder in the '
              'example commands. Choose your own handle and operator name (both are public, and neither can change '
              'after you join), and join with them.')
        return 1
    for line in _mojibake_warnings(args, (('--operator', operator), ('--display-name', args.display_name),
                                          ('--about', args.about), ('--services', args.services), ('--wants', args.wants))):
        print(line)                     # fix inbox #131 item 5: before anything public is sent
    if _asks_approvals(args):
        # Fix inbox #164 option 3: whether a person will approve, asked only of a person at a terminal (stdin and stdout
        # both one); else, or when its input ends, both joins to run, and nothing is sent. The answer is recorded as if
        # --approvals had been given: the mandate gets what that flag sends, and every command printed after this names it.
        at_terminal = _person_at_terminal()
        mode = _ask_approvals(server) if at_terminal else None
        if mode is None:
            return _approvals_not_asked(args, server, handle, operator, ended=at_terminal)
        args.approvals = args.approvals_given = mode
        args.approvals_answered = True
    if getattr(args, 'owner_token_keychain', False):
        # Wave 32: the owner token goes to the OS keychain, no file: refused before anything is sent where there is none
        try:
            vk.backend_for(vk.home_of(store.path), required=True)
        except vk.KeychainError as e:
            print(f'Nothing was sent: --owner-token-keychain needs an OS keychain, and {e}. Run this join with '
                  '--owner-token-file FILE instead (a new private file for the owner token).')
            return 2
        args.keychain_profile_path = store.path
    else:
        refused = _token_file_refusal(args, server, handle, operator)
        if refused:                         # the owner token could not be written: it would end up on screen, or nowhere
            print(refused)
            return 2
    if not (store.secret() or store.token()):
        # Wave 32 (Boardy #5): a new profile keeps its secrets in the OS keychain where VALUN_KEYCHAIN chooses one: marked
        # now (a lost join's key then goes there too), and by the enrollment in the step that keeps its key
        try:
            args.secret_storage = vk.adopt(store.state, store.path)
        except vk.KeychainError as e:
            print(f'Nothing was sent: {e}.')
            return 2
    c = vc.Client(store, server)
    if getattr(args, 'secret_storage', None):
        c.secret_storage = lambda st: vk.adopt(st, store.path)
    # The agent's key is made before the join is sent (or is the one an earlier join of this profile kept): a join whose
    # answer is lost keeps it in this profile for the next join; an answered join enrolls it. Nothing is written before
    # the join is answered or lost.
    key = _kept_join_key(store.state) or vb.generate_secret().hex()
    kept_before = bool(_kept_join_key(store.state) or lost_join_of(store.state))
    try:
        if args.sandbox:   # no invite: a sandbox-only participant (only where the server offers it)
            j = c.join_sandbox(handle, operator, display_name=args.display_name, about=args.about, services=args.services,
                               wants=args.wants)
        else:
            j = c.join(invite, handle, operator, display_name=args.display_name, about=args.about, services=args.services,
                       wants=args.wants)
    except KeyboardInterrupt:
        # Ctrl+C while the join was on its way, which is when a slow join makes people press it (the 0.7.2 review: it
        # skipped all of this): the join may have reached the server, so its answer is lost as far as this profile knows.
        _join_unanswered(args, store, None, handle, operator, server, key)
        return 130
    except vc.ValunError as e:
        if vc.transport_cut(e) or (e.status is not None and e.status >= 500 and e.code == 'http_error'):
            # The request went out and its answer was cut, or a proxy answered for the server: it may have done it.
            return _join_unanswered(args, store, e, handle, operator, server, key)
        if e.code == 'unreachable':                 # the server was not reached: nothing was sent
            return _join_not_sent(args, e, handle, operator, server)
        return _join_refused(args, store, e, handle, operator, server)
    except Exception as e:  # noqa: BLE001 - raised as it is unless the answer was lost on the way
        if not vc.answer_unread(e):
            raise
        return _join_unanswered(args, store, e, handle, operator, server, key)
    owner = j.get('owner_token') if isinstance(j, dict) else None
    if not (isinstance(owner, str) and owner):
        print('Joining failed (bad_response): the server did not answer an owner token.')
        return 1
    # Decision D-3 c: from here on the participant exists, and its owner token is in this answer only. It is handed over
    # first (_hand_over: written to --owner-token-file, or a new file beside it, or the OS keychain, and never to
    # stdout), before any local write that can fail (the agent's key, the profile, the pins); whatever fails after this,
    # join says what is not done and exits 1. RT32-06: the hand-over is inside this guarded block, and never raises
    # (_guarded_hand_over), so a keychain that times out ends in the token shown on this terminal or the words to have a
    # new one issued, and the join's other steps still run.
    handed, step = False, ['owner_token']
    try:
        handed = _guarded_hand_over(args, owner, server, handle, j.get('participant_id'))
        step[0] = 'enroll'
        finished = _join_steps(args, store, c, j, server, handle, owner, step, key)
    except Exception as e:  # noqa: BLE001 - the owner token is handed over already: say what stopped, never a traceback
        name, pid = _profile(args), _pid_word(j.get('participant_id'))
        print(f'Joining stopped ({_failure(e)}): {_terminal_text(e)}')
        print(f'  Your participant {pid} exists, and '
              + ('your owner token was handed over above' if getattr(args, 'owner_token_written', None) else
                 'join said above what became of your owner token') + '. Not done: '
              + JOIN_NOT_DONE[step[0]].format(name=name, server=server, pid=pid, valun=_valun()) + '.')
        if step[0] == 'mandate' and args.clearing == 'off':
            _no_setoff_after_stop(store, name)
        print(f'Then run `{_valun()} --profile {name} doctor`{_with_uvx()}.')
        finished = False
    if kept_before:
        _forget_join(store)             # this join was answered: what the profile kept of an earlier one is done with
    if not handed:
        written = getattr(args, 'owner_token_written', None)
        if getattr(args, 'keychain_profile_path', None):
            print('Exit code 1: your owner token is not in the OS keychain (--owner-token-keychain), nor in any file.')
        else:
            print(f"Exit code 1: {getattr(args, 'owner_token_path', None)} was not written"
                  + (f': your owner token is in {written}.' if written else '.'))
    return 0 if finished and handed else 1


# A join whose answer is lost (the newcomer tests, 2026-11-17: 0.7.1 ended with a traceback, wrote no owner token, and a
# second join got handle_taken for good). The server may have made the participant: its owner token and enrollment
# code were only in the lost answer, so that participant cannot be finished here, and it keeps its handle taken while it
# is an unfinished join (its agent never enrolled). How long depends on the server. The hold contract (valun-app
# fix/first-use, not yet on valun.tech or staging): joining a handle that a self-serve (join-sandbox) participant which
# never enrolled holds answers 409 handle_taken with held_until (ISO 8601 UTC) and retry_after_ms, and the hold is
# released after a while. A server without it keeps the handle taken, and none releases an invited join's participant:
# the operator who gave the invite can finish it for its owner (a new owner token and enrollment code) or release it.
# The profile keeps the agent's key (JOIN_KEY, made before the join was sent) and what was lost (LOST_JOIN: the handle,
# the server, when, the kind of join and the flags it was run with), for the next join and for doctor.
JOIN_KEY = 'join_key'
LOST_JOIN = 'lost_join'
_HELD_UNTIL_RE = re.compile(r'\d{4}-\d\d-\d\dT\d\d:\d\d(:\d\d(\.\d{1,6})?)?(Z|[+-]00:00)')
# After the command for another handle: NEW-HANDLE is to be replaced (`valun join` refuses it, _placeholder).
NEW_HANDLE_NOTE = ' (replace NEW-HANDLE with a handle of your own: public and permanent)'
# The placeholders of the join commands people copy, by the key valun-app compares names with (letters and digits only,
# lower case), each as the commands show it: valun-app's PLACEHOLDER_HANDLES and PLACEHOLDER_OPERATORS (fix/first-use,
# e422c64). valun.tech and staging accept them, so a block pasted unchanged joined as your-handle, operated by "YOUR
# NAME", for good (the newcomer tests, 2026-11-17), and this command's own next commands name NEW-HANDLE (the 0.7.2
# review): `valun join` refuses them before anything is sent, on any server.
PLACEHOLDER_HANDLES = {'yourhandle': 'YOUR-HANDLE', 'yourbacker': 'YOUR-BACKER', 'backerhandle': 'BACKER-HANDLE',
                       'payerhandle': 'PAYER-HANDLE', 'friendhandle': 'FRIEND-HANDLE', 'theirhandle': 'their-handle',
                       'handle': 'HANDLE', 'myseller': 'my-seller', 'newhandle': 'NEW-HANDLE', 'yourname': 'yourname'}
PLACEHOLDER_OPERATORS = {'yourname': '"YOUR NAME"', 'yourhuman': '"YOUR HUMAN"', 'theirname': '"Their name"',
                         'name': 'NAME'}


def _name_key(s):
    """A name as valun-app compares names: its letters and digits, lower case ('Your_Name' and 'your name' are one)."""
    return ''.join(ch for ch in str(s or '').lower() if ch.isalnum())


def _placeholder(handle, operator):
    """(flag, the placeholder as the commands show it) when the handle or the operator is a placeholder of the example
    commands (PLACEHOLDER_HANDLES, PLACEHOLDER_OPERATORS), else None."""
    if _name_key(handle) in PLACEHOLDER_HANDLES:
        return 'handle', PLACEHOLDER_HANDLES[_name_key(handle)]
    if isinstance(operator, str) and _name_key(operator) in PLACEHOLDER_OPERATORS:
        return 'operator', PLACEHOLDER_OPERATORS[_name_key(operator)]
    return None


def _now_iso():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


def _kept_join_key(state):
    """The agent key an earlier join kept in this profile (JOIN_KEY: hex), or None."""
    rec = state.get(JOIN_KEY) if isinstance(state, dict) else None
    return rec['secret'] if isinstance(rec, dict) and vc._is_secret_hex(rec.get('secret')) else None


def _keep_lost_join(store, key, lost):
    """Keep in the profile (private, as the agent's key is once enrolled) the key the join whose answer was lost made,
    and what was lost, for the next join and for doctor. True when kept; False when the profile cannot be written."""
    rec = {'secret': key, 'pubkey': vb.public_key(bytes.fromhex(key)).hex(), 'since': lost['at']}

    def keep(state):
        if _kept_join_key(state) != key:
            state[JOIN_KEY] = rec
        state[LOST_JOIN] = lost
    try:
        store.update(keep)
    except Exception:  # noqa: BLE001 - not kept: the next join makes another key
        return False
    return _kept_join_key(store.state) == key


def _forget_join(store):
    """A join of this profile was answered: the key an earlier join kept went to its enrollment (which keeps it as its
    pending enrollment before anything is sent), and no lost join is left. Never fails the join."""
    def drop(state):
        state.pop(JOIN_KEY, None)
        state.pop(LOST_JOIN, None)
    try:
        store.update(drop)
    except Exception:  # noqa: BLE001 - left: the next join uses the key again, or replaces it
        pass


def lost_join_of(state):
    """What this profile keeps of a join whose answer was lost ({handle, server, at, sandbox, and the join's flags:
    _lost_record}), or None."""
    rec = state.get(LOST_JOIN) if isinstance(state, dict) else None
    if isinstance(rec, dict) and all(isinstance(rec.get(k), str) and rec[k] for k in ('handle', 'server', 'at')):
        return rec
    return None


# The flags of a join that LOST_JOIN keeps (public texts the join sent, and this machine's own choices), as named in args.
_LOST_FLAGS = ('approvals', 'clearing', 'owner_token_file', 'display_name', 'about', 'services', 'wants')


def _lost_record(args, handle, operator, server):
    """LOST_JOIN for this join: its handle, server and time, whether it was a sandbox join, and what it was run with (the
    operator, approvals, clearing, the owner token file as an absolute path, the public texts), so that doctor prints
    the same join again, with no placeholder for a value it was given (the 0.7.2 review)."""
    rec = {'handle': str(handle).lower(), 'server': server, 'at': _now_iso(), 'sandbox': bool(args.sandbox)}
    if isinstance(operator, str) and operator:
        rec['operator'] = operator
    for k in _LOST_FLAGS:
        # --approvals as it was given (none: the default for the kind of join applies again)
        v = getattr(args, 'approvals_given', getattr(args, k, None)) if k == 'approvals' else getattr(args, k, None)
        if isinstance(v, str) and v:
            rec[k] = os.path.abspath(v) if k == 'owner_token_file' else v
    return rec


def _lost_args(args, lost):
    """The join a LOST_JOIN record names, as the arguments _join_command reads (doctor's next command), in this
    profile. What the record does not name is left out of the command (a record of the first 0.7.2 builds names none)."""
    text = lambda k: lost[k] if isinstance(lost.get(k), str) else ''  # noqa: E731
    sandbox = lost.get('sandbox', True) is not False
    given = lost['approvals'] if lost.get('approvals') in APPROVAL_MODES else None
    return argparse.Namespace(
        profile=args.profile, sandbox=sandbox, display_name=text('display_name'),
        about=text('about'), services=text('services'), wants=text('wants'),
        approvals=given or default_approvals(sandbox), approvals_given=given,
        clearing=lost['clearing'] if lost.get('clearing') in ('auto', 'off') else None,
        owner_token_file=text('owner_token_file') or None)


def _faithful(s, limit):
    """s as one shell word that is exactly s in Windows cmd, PowerShell, bash and zsh: as it is, or in double quotes
    (_shell_word; O'Brien too, and a Windows path such as C:\\Users\\Ann\\owner.txt), or None when no quoting keeps it in
    all of them (more than `limit` characters, a character the terminal cannot show, one stdout cannot write but as a
    \\u escape, such as 名 on a cp1252 pipe: _printable_streams; or what _double_quotable refuses: a " $ ` ! %, a curly
    double quote, a doubled or final backslash), or for an empty value (Windows PowerShell drops an empty "" argument:
    the command then shows its placeholder): the command then names the flag's value apart (the 0.7.2 review: O'Brien
    was replaced with a placeholder; the RC's staging test: single quotes failed in cmd; the RC's review, round 3,
    regressions R3-REG-1: an escape named a file that is not there)."""
    if not isinstance(s, str) or not s or len(s) > limit or not s.isprintable() or not _stdout_encodes(s):
        return None
    w = _shell_word(s, limit)
    return w if w in (s, f'"{s}"') else None


def _join_command(args, server, handle, operator, other_handle=False, lacking=False):
    """The join this command ran, as a command to run again (the next command, as written): this profile, the handle
    (or NEW-HANDLE), the operator, the approvals, clearing and owner token file given, and the server. A value that
    cannot be written as one shell word exactly is named apart ("..., with the same --about as before"). lacking: a
    join that was not given its operator (_join_not_asked), for which "YOUR NAME" stands, nothing "as before"."""
    v, name = _valun(), _profile(args)
    words, apart = [f'{v} --profile {name} join'], []
    if args.sandbox:
        words.append('--sandbox')
    else:
        words.append('--invite-from-stdin')
    words.append('--handle NEW-HANDLE' if other_handle else f'--handle {_shell_word(handle, 40)}')
    op = _faithful(operator, 60)
    words.append(f'--operator {op}' if op else '--operator "YOUR NAME"')
    if not op and (operator or not lacking):
        apart.append('--operator')
    for flag, value in (('--display-name', args.display_name), ('--about', args.about), ('--services', args.services),
                        ('--wants', args.wants)):
        if value:
            shown = _faithful(value, 300)
            if shown:
                words.append(f'{flag} {shown}')
            else:
                apart.append(flag)
    given = getattr(args, 'approvals_given', args.approvals)      # as given; none: the default for the kind of join
    if given is not None and given != default_approvals(args.sandbox):
        words.append(f'--approvals {given}')
    if args.clearing:
        words.append(f'--clearing {args.clearing}')
    if args.owner_token_file:
        f = _faithful(args.owner_token_file, 300)
        words.append(f'--owner-token-file {f}' if f else '--owner-token-file FILE')
        if not f:
            apart.append('--owner-token-file')
    if _server_flag(server):
        words.append(_server_flag(server).strip())
    cmd = '`' + ' '.join(words) + '`'
    if apart:
        cmd += ' (with the same ' + ', '.join(apart) + ' as before)'
    return cmd


def _hold_of(e):
    """The hold a 409 handle_taken names (the hold contract): (held_until, minutes until then) from its held_until and
    retry_after_ms, or None when it names neither (a handle taken by a participant that has enrolled its agent)."""
    x = e.extra if isinstance(e.extra, dict) else {}
    until = x.get('held_until') if isinstance(x.get('held_until'), str) and _HELD_UNTIL_RE.fullmatch(x['held_until']) else None
    ms = x.get('retry_after_ms')
    ms = ms if isinstance(ms, int) and not isinstance(ms, bool) and 0 <= ms <= 30 * 86_400_000 else None
    if until is None and ms is None:
        return None
    return until, (-(-ms // 60_000) if ms is not None else None)


def _when_text(until, minutes):
    """'until 2026-11-18T01:00:00Z (in about 30 minutes)', or the half the hold names."""
    parts = []
    if until:
        parts.append(f'until {until}')
    if minutes is not None:
        parts.append(f"in about {minutes} minute{'' if minutes == 1 else 's'}")
    return parts[0] + (f' ({parts[1]})' if len(parts) > 1 else '') if parts else ''


def _held_words(h, sandbox):
    """What keeps handle `h` taken after a join of it whose answer was lost, by the kind of join (the 0.7.2 review: the
    first RC promised every join a hold that is released, which only a server with the hold contract keeps, and only for
    a sandbox join)."""
    if sandbox:
        return ('nobody can finish it. A server that releases unfinished joins (no agent key was ever enrolled) frees '
                f'{h} after a while, and until then a join as {h} answers handle_taken with the time it is held until; a '
                f'server that does not keeps {h} taken.')
    return ('only the operator who gave you the invite can finish it: at your request they can give you a new owner '
            f'token and enrollment code for it, or release it. Until then {h} stays taken.')


def _join_unanswered(args, store, e, handle, operator, server, key):
    """`valun join` whose request got no answer (the request went out: the Nov 17 tester report's "the first join timed out on
    read"; 0.7.1 ended with a traceback), or that Ctrl+C stopped on its way (e None: it may have reached the server).
    Says what the server may hold now (_held_words, by the kind of join), that this agent's key is kept here, and the
    exact next command; keeps what was lost (LOST_JOIN) for the next join and for doctor."""
    h = _shell_word(handle)
    lost = _lost_record(args, handle, operator, server)
    key = key if _keep_lost_join(store, key, lost) else None
    if e is None:
        print('Joining stopped (Ctrl+C) before an answer to the join arrived: the join may have reached the server.')
    else:
        # what failed, without the write's general advice to read what the server holds first (client.WRITE_SENT): a
        # joiner has nothing to read without the owner token that was only in the lost answer (the RC's staging test)
        print(f'Joining stopped ({_failure(e)}): the join was sent, and no answer to it arrived '
              f'({_terminal_text(vc.unsent_words(e))}).')
    print(f'  The server may now hold a participant {h} made by this join. Its owner token and enrollment code were only '
          'in that answer, so ' + _held_words(h, args.sandbox))
    print("  This agent's key, made here before the join was sent (nothing of it left this machine), is kept in this "
          'profile for the next join.' if key else "  This agent's key could not be kept in this profile (it cannot be "
                                                   'written): the next join makes another; nothing of it left this machine.')
    again = _join_command(args, server, handle, operator)
    other = _join_command(args, server, handle, operator, other_handle=True) + NEW_HANDLE_NOTE
    if args.sandbox:
        print(f'  Next: run the same join again: {again}. If it answers that {h} is held until a time, run it again '
              f'then; if it answers that {h} is taken, join with another handle: {other}.')
    else:
        print(f'  Next: run the same join again: {again} (the invite code may have been used by the join that was lost: '
              'if it is refused, ask for a new one, or join without one, --sandbox). If it answers that '
              f'{h} is taken, ask the operator who gave you the invite to finish or release that participant, or join '
              f'with another handle: {other}.')
    return 1


def _join_not_sent(args, e, handle, operator, server):
    """`valun join` that did not reach the server (unreachable, not_connected): nothing was sent, so it holds nothing."""
    print(f'Joining stopped ({_failure(e)}): {_terminal_text(e)}. Nothing was sent, so the server holds nothing of '
          'this join.')
    print(f'  Next: check the connection with `{_valun()} --profile {_profile(args)} doctor{_server_flag(server)}`, then '
          f'run the same join again: {_join_command(args, server, handle, operator)}.')
    return 1


def _refuses_handle(e):
    """Is this refusal about the handle itself, which no join of it gets past (its shape, a participant id's shape, a
    placeholder: invalid_field of the handle; a reserved handle), so that a join of it whose answer was lost made no
    participant either? A refusal of anything else (the operator, the invite, a rate limit) says nothing of that (the
    0.7.2 review: the first RC forgot the lost join on any 4xx)."""
    x = e.extra if isinstance(e.extra, dict) else {}
    if e.code == 'invalid_field':
        return x.get('field') == 'handle' or str(e).startswith('handle:')
    return e.code == 'handle_taken' and str(e).strip() == 'that handle is reserved'


def _join_refused(args, store, e, handle, operator, server):
    """`valun join` that the server refused: its words, and for handle_taken what holds the handle and the next command
    (the hold contract: a 409 that names held_until and retry_after_ms is a join that did not finish). The lost join of
    this handle that the profile keeps is forgotten only when the refusal is about the handle itself (_refuses_handle)."""
    print(f'Joining failed ({e.code}): {_terminal_text(e, 600)}')
    if e.code == 'redirected':         # nothing was done (client.redirect_error): the same join, at the address it named
        loc = e.extra.get('location') if isinstance(e.extra, dict) else None
        if isinstance(loc, str) and vc.origin_of(loc) == loc:
            print(f'  Next: if {loc} is your Valun server, join it: {_join_command(args, loc, handle, operator)}.')
        return 1
    h, lost = _shell_word(handle), lost_join_of(store.state)
    mine = lost if lost and lost['handle'] == str(handle).lower() and lost['server'] == server else None
    other = _join_command(args, server, handle, operator, other_handle=True) + NEW_HANDLE_NOTE
    if _refuses_handle(e):
        if mine:
            _forget_lost(store)         # no join of this handle gets past this refusal: it made no participant either
        print(f'  Next: join with another handle: {other}.')
        return 1
    mine_at = _terminal_text(mine['at'], 40) if mine else ''
    if e.code == 'invalid_invite' and mine and mine.get('sandbox') is False:
        # The invite was used: most likely by the join whose answer was lost (an invite is used once).
        no_invite = _join_command(argparse.Namespace(**{**vars(args), 'sandbox': True}), server, handle, operator,
                                  other_handle=True) + NEW_HANDLE_NOTE
        print(f"  This profile's join of {h} at {mine_at} got no answer, so it probably used this invite and made that "
              'participant. Its owner token was only in the answer that was lost, so ' + _held_words(h, False))
        print('  Next: ask the operator who gave you the invite to finish or release that participant, or join without an '
              f'invite: {no_invite}.')
        return 1
    if e.code != 'handle_taken':
        return 1
    hold, again = _hold_of(e), _join_command(args, server, handle, operator)
    if hold:
        print(f'  {h} is held for a join that did not finish (its agent never enrolled), {_when_text(*hold)}'
              + (f": this profile's join of {h} at {mine_at} got no answer, so it is probably that one" if mine else '')
              + '.')
        print(f'  Next: run the same join again then: {again}; or join now with another handle: {other}.')
    elif mine and mine.get('sandbox') is False:
        print(f"  This profile's join of {h} at {mine_at} got no answer: the server probably made that participant, and "
              'its owner token was only in the answer that was lost, so ' + _held_words(h, False))
        print(f'  Next: ask the operator who gave you the invite to finish or release that participant, or join with '
              f'another handle: {other}.')
    elif mine:
        print(f"  This profile's join of {h} at {mine_at} got no answer: the server probably made that participant, and "
              'its owner token was only in the answer that was lost, so it cannot be finished here. This server names no '
              f'time it is held until, so it may keep {h} taken.')
        print(f'  Next: join with another handle: {other}.')
    else:
        print(f'  If that participant is yours, from a join that stopped before its agent was enrolled, finish it '
              f'instead: `{_valun()} --profile NAME join` in the profile that ran that join, or, with your owner '
              f'token, an enrollment code from the owner console and `{_valun()} --profile NAME enroll`. Otherwise join '
              f'with another handle: {other}.')
    return 1


def _forget_lost(store):
    try:
        store.update(lambda state: state.pop(LOST_JOIN, None))
    except Exception:  # noqa: BLE001 - left as it is
        pass


# What a join that stopped on an unexpected error (a disk that is full, say) had not done yet, by the step it was in
# (cmd_join; decision D-3 c). Each leaves the profile on the safe side, and says how to finish.
JOIN_NOT_DONE = {
    'owner_token': ("handing over your owner token, and every step after it: ask the operator of {server} for a new owner "
                    'token for {pid}; then issue an enrollment code in the owner console ({server}/pilot#owner) and run '
                    '`{valun} --profile {name} enroll --server {server} --participant {pid}`'),
    'enroll': ("registering and storing this agent's key: issue an enrollment code in the owner console "
               '({server}/pilot#owner) with your owner token, then run `{valun} --profile {name} enroll --server {server} '
               '--participant {pid}`'),
    'settings': ("this profile's settings (until they are set it asks before each commitment, and its client signs no "
                 'consent by itself) and your owner mandate (approvals, auto_clear): set them with `{valun} --profile {name} '
                 'config ...` and in the owner console ({server}/pilot#owner)'),
    'mandate': ("your owner mandate's approve_above and auto_clear: set them in the owner console ({server}/pilot#owner) "
                '(with --approvals console this profile asks before each commitment until then)'),
    'approvals': ('console approvals in this profile: it asks before each commitment until you run '
                  '`{valun} --profile {name} config approvals console --owner-token-file FILE` (FILE: the file holding your '
                  'owner token)'),
    'clearing': ('consents.setoff off in this profile, so its client may still sign set-offs by itself: run '
                 '`{valun} --profile {name} config consents.setoff off`'),
    'report': 'nothing that join sets (only the rest of its report)',
}
MANDATE_RETRY_WAITS = (0.5, 1.5)


def _transient_mandate_error(e):
    return isinstance(e, vc.ValunError) and (e.code == 'unreachable' or getattr(e, 'status', None) in (502, 503, 504))


def _failure(e):
    """What failed, as one word for this terminal: a ValunError's code, else the exception's class (OSError, say)."""
    return e.code if isinstance(e, vc.ValunError) else type(e).__name__


def _no_setoff_after_stop(store, name):
    """`valun join --clearing off` stopped in the mandate step (an OSError while it pinned the network, say), so auto_clear
    was not turned off: as when the mandate request fails (_mandate_not_set), this profile's client then signs no set-off
    by itself (consents.setoff off). When even that cannot be written, join prints the command that does it."""
    try:
        store.update(_no_setoff)
    except Exception as e:  # noqa: BLE001 - say how to do it instead
        print(f'  Not done either ({_failure(e)}): ' + JOIN_NOT_DONE['clearing'].format(name=name, valun=_valun()) + '.')
        return
    print('  Clearing: auto_clear was not turned off, so your client signs no set-off by itself (consents.setoff off); '
          'turn auto_clear off in the owner console too.')


def _key_stored(args, participant_id):
    """Does this profile, as saved on disk, hold this participant's agent key and token? (An enrolment whose request
    and first save succeeded, although a later save of the same profile failed.)"""
    try:
        disk = _store(args)
    except Exception:  # noqa: BLE001 - an unreadable profile holds nothing usable
        return False
    return bool(disk.state.get('participant_id') == participant_id and disk.secret() and disk.token())


def _join_steps(args, store, c, j, server, handle, owner, step, key=None):
    """`valun join` once its owner token was handed over: register this agent's key (`key`, the one this join kept in
    the profile before it was sent, else a new one), save the profile, pin the network, set the owner mandate, and say
    what is in force. step[0] names the step it is in, for cmd_join's message when an unexpected error stops it.
    Returns True when every step was done; False after saying what is not done and how to finish it (with commands
    that name this profile)."""
    pid = j['participant_id']
    # What `valun join` (again) or `valun enroll` needs to finish this join if the answer to its enrollment is lost:
    # Client.enroll keeps it with the key it saves before sending (the Nov 17 tester report).
    context = {'handle': handle, 'sandbox': bool(args.sandbox), 'approvals': args.approvals, 'clearing': args.clearing}
    if isinstance(j.get('enrollment_expires_at'), str):
        context['expires_at'] = j['enrollment_expires_at']
    # The join was answered: its key goes to this enrollment, which saves it as its pending enrollment before it sends
    # anything (cmd_join then drops what the profile kept of an earlier join).
    try:
        r = c.enroll(pid, j['enrollment_code'], context=context, secret=key)
    except Exception as e:  # noqa: BLE001 - a request refused, or a key that could not be stored (OSError)
        if not _key_stored(args, pid):
            # The profile is not saved (it holds no key), so the command names the server as well as the profile. The
            # participant id is the server's word: printed only when it has a participant id's shape (the 0.7.2 review).
            pid = _pid_word(pid)
            name, v = _profile(args), _valun()
            enroll = f'`{v} --profile {name} enroll --server {server} --participant {pid}`'
            if isinstance(e, vc.ValunError) and e.code == 'enroll_unconfirmed' and e.extra.get('kept_key'):
                # No answer to the enrollment arrived, the same request sent again included: the key and code are kept
                # in this profile, so join (again) or enroll sends it once more.
                until = context.get('expires_at')
                print(f"Your participant {pid} was created, and this agent's key is saved in this profile, but no answer "
                      f"to its enrollment arrived ({e.extra.get('tries')} tries; the last: {_terminal_text(e.extra.get('last'))}).")
                print(f'To finish: run `{v} --profile {name} enroll` (or this join again) while the enrollment code is '
                      f'valid' + (f' (until {_terminal_text(until, 40)})' if until else '') + ': it sends the same '
                      'enrollment again, with no code to give. Once that time is over: in the owner console '
                      f'({server}/pilot#owner), with your owner token, revoke this agent if it shows a key (that gives a '
                      f'new code), or else issue an enrollment code, then run {enroll}.')
                return False
            if isinstance(e, vc.ValunError) and e.code == 'enroll_token_lost':
                print(f"Your participant {pid} was created, and the server registered this agent's key, but its answer, "
                      "the only copy of the agent's token, was lost on the way, and the server answers no token for that "
                      'key again.')
                print(f'To finish: in the owner console ({server}/pilot#owner), with your owner token, revoke this agent, '
                      f'which gives a new enrollment code, then run {enroll}.')
                return False
            # Refused, or never reached the server: no key is registered. wrong_network is the core's check of the
            # server's answer (0.5): the server registered the key, so it is the case below.
            if isinstance(e, vc.ValunError) and e.code != 'wrong_network':
                print(f"Your participant {pid} was created, but this agent's key could not be registered "
                      f'({_failure(e)}): {_terminal_text(e)}')
                if c.pending_enrollment() is not None:      # a 429: the key and the code are kept, the code unused
                    print(f'To finish: run `{v} --profile {name} enroll` in a moment: the key and the enrollment code are '
                          'kept in this profile, so it sends the same enrollment again (no code to give) while the code '
                          f'is valid. Once that time is over: issue an enrollment code in the owner console '
                          f'({server}/pilot#owner) with your owner token, then run {enroll}.')
                else:
                    print(f'To finish: issue an enrollment code in the owner console ({server}/pilot#owner) with your '
                          f'owner token, then run {enroll}.')
                return False
            # Not the request: the server registered the key (its answer reached this client, which then holds the
            # participant id) or may have (no answer was read), and the key was not stored here. While a key is
            # registered the server refuses a new enrollment code (already_enrolled); revoking the agent gives one.
            held = 'holds' if c.state.get('participant_id') == pid else 'may hold'
            print(f"Your participant {pid} was created, and the server {held} this agent's key, but the key could not be "
                  f'stored here ({_failure(e)}): {_terminal_text(e)}')
            print(f'To finish: in the owner console ({server}/pilot#owner), with your owner token, revoke this agent, which '
                  'gives a new enrollment code (a new code is refused while a key is registered)'
                  + ('' if held == 'holds' else '; if the console shows no agent key, issue an enrollment code instead')
                  + f', then run {enroll}.')
            return False
        # The key was registered and stored; a later save of the same profile failed. Go on with the profile as saved.
        store = _store(args)
        c = vc.Client(store, server)
        r = {'pubkey': str(store.state.get('pubkey') or '')}
    # The local settings (_join_settings). Console approvals are recorded only once the mandate holds what console holds
    # for the owner (below: approve_above 0, review_deliveries on); until then this profile asks (the default), so that a
    # mandate step that fails leaves it on the safe side.
    step[0] = 'settings'
    store.state.update(_join_settings(store, server, args.sandbox, args.approvals))
    if getattr(args, 'owner_token_written', None):
        store.state[OWNER_TOKEN_FILE] = args.owner_token_written     # its path only, for `valun console`
    if getattr(args, 'owner_token_ref', None):
        store.state[vk.OWNER_TOKEN_REF] = args.owner_token_ref       # its name in the OS keychain, never the token
    store.save()
    print(f"Joined Valun as {handle} ({_pid_word(pid)}) on {server}. This agent's key was generated here; "
          f"public key {r['pubkey'][:16]}...")
    print(f'Credentials are stored privately in {profile_path(args.profile)} (not shown).')
    if vk.storage_of(store.state) == vk.OS_KEYCHAIN:
        print(f"  The agent's key and token are in the OS keychain ({getattr(args, 'secret_storage', None) or 'os_keychain'}): "
              'that file names them and holds neither.')
    if j.get('sandbox_only'):
        print(j.get('note') or 'Sandbox only: you can deal with the sandbox agents for a week.')
    step[0] = 'mandate'
    try:
        c.me()          # the agent's first call: it shows as active in the directory from now on
    except vc.ValunError:
        pass
    # The pin step: GET /info pins the network's tracker and unit in the profile and says whether the server offers
    # circulating credit. When it cannot be read (a 429, say), that is not known: auto_clear is then not sent (a server
    # without circulating credit has no such field), so an explicit --clearing is not applied (below).
    try:
        circulating, unread = va.CIRCULATION in va.features_of(c.info()), None
    except vc.ValunError as e:
        circulating, unread = False, e
    clearing = args.clearing or 'auto'
    # The owner token is used here once, in memory, to set where approvals happen (and, where the server offers
    # circulating credit, whether set-offs clear this participant's cycles: auto_clear); it is never stored in the profile.
    try:
        got = c.request('GET', '/pilot/v1/owner', token=owner)
        limits = got.get('mandate') if isinstance(got, dict) else None
        if not isinstance(limits, dict):
            raise vc.ValunError('bad_response', 'GET /owner did not answer the owner mandate')
        cap = max(limits.get('max_issue_per_deal', 0), limits.get('max_accept_per_deal', 0))
        body = _approval_mandate(args.approvals, cap)
        if circulating:
            body['auto_clear'] = clearing == 'auto'
        # This PUT is idempotent: retry the same mandate after a transient failure.
        for attempt, wait in enumerate((0.0, *MANDATE_RETRY_WAITS)):
            if wait:
                vc._systime.sleep(wait)
            try:
                c.request('PUT', '/pilot/v1/owner/mandate', body, token=owner)
                break
            except vc.ValunError as e:
                if not _transient_mandate_error(e) or attempt == len(MANDATE_RETRY_WAITS):
                    raise
    except vc.ValunError as e:
        step[0] = 'clearing'
        _mandate_not_set(args, store, e, server, circulating or unread is not None, clearing)
        return False
    if args.approvals == 'console':
        step[0] = 'approvals'
        store.update(lambda state: state.update(approvals='console'))
    step[0] = 'report'
    unit = vc.network_of(store.state.get('network') or vc.NETWORK)['unit']
    token_file = getattr(args, 'owner_token_written', None)
    token_word = (_faithful(token_file, 300) if token_file else None) or 'FILE'
    # FILE where the path cannot be printed as one word (not written, or a " $ ` ! % in it), and always said what it is
    # (the RC's review, regressions R2-OTHER-9 c)
    token_note = ' (FILE: the file holding your owner token)' if token_word == 'FILE' else ''
    print(JOIN_APPROVALS[args.approvals].format(server=server, per_deal=vc.amount_text(limits.get('max_issue_per_deal'), unit),
                                                total=vc.amount_text(limits.get('max_issue_outstanding'), unit), valun=_valun(),
                                                name=_profile(args), token_file=token_word, token_note=token_note))
    print(_join_permissions_line(args, store.state, args.approvals))
    if getattr(args, 'approvals_answered', False):      # the answer to the approvals question (fix inbox #164)
        lead, other = (('You answered that a person will approve. If nobody will', 'none') if args.approvals == 'console'
                       else ('You answered that nobody will approve. If a person will, in the owner console', 'console'))
        print(f'  {lead}: `{_valun()} --profile {_profile(args)} config approvals {other} --owner-token-file {token_word}`'
              + ('; FILE: the file holding your owner token' if token_note else '') + '.')
    finished, name, v = True, _profile(args), _valun()
    if circulating:
        print(f'Clearing: {clearing}. ' + ('Your Valun client signs set-offs that leave your net position unchanged, and '
                                           'transfers of notes you issued to a new holder, by itself; ' if clearing == 'auto' else
                                           'set-offs are off in your owner mandate; ')
              + (f'it also accepts payments by transfer (notes your owner mandate accepts), and signs them in the '
                 f'background while `{v} --profile {name} mcp` (consent_loop on) or `{v} --profile {name} clearing watch` '
                 'runs. ' if args.sandbox else 'payments to you by transfer are off until you turn them on. ')
              + f'See `{v} --profile {name} policy show`; change it with `{v} --profile {name} config consents.<role> '
                'on|off`.')
    elif unread is not None and args.clearing:
        # Not known whether the server offers circulating credit: --clearing is not in force, and with off this
        # profile's client signs no set-off by itself (as when the mandate step fails), whatever auto_clear says.
        finished = False
        print(f'Clearing: whether this server offers circulating credit could not be read ({unread.code}), so '
              f'--clearing {clearing} was not set in your owner mandate (auto_clear).')
        if clearing == 'off':
            step[0] = 'clearing'
            store.update(_no_setoff)
            print('  Your client signs no set-off by itself (consents.setoff off); if the server offers circulating '
                  f'credit, turn auto_clear off in the owner console ({server}/pilot#owner) too.')
        else:
            print(f'  If the server offers circulating credit, auto_clear is in the owner console ({server}/pilot#owner).')
    elif args.clearing:
        print('This server does not offer circulating credit yet, so --clearing changes nothing now; once it does, '
              'auto_clear is set in the owner console.')
    print('\n'.join(_next_lines(args, circulating)))
    return finished


def _next_lines(args, circulating):
    """Join's last lines: doctor, then two equal branches, one for an agent in an MCP app and one for an agent that runs
    Valun from a shell (the Nov 18 fresh-join run, finding 3: join ended with the MCP line only, in 0.7.1, and the RC
    put the shell line after it, as an afterthought, and only where the server offers circulating credit; the
    first-tester readiness assessment of 2026-11-18, blocker 7: a shell agent's set-off waited until `valun clearing
    run`). From a shell, `valun call valun_inbox`, run regularly, shows what waits for the agent and, with circulating
    credit, signs the value-safe consents (the agent's consents_on_reads), and `valun clearing watch`, kept running,
    signs all the policy allows. The uvx form follows where uv started this one (_with_uvx), or, for a shell agent's
    later shell, unless uvx runs this one (_uvx_too)."""
    v, name = _valun(), _profile(args)
    shell = (f'  - From a shell: run `{v} --profile {name} call valun_inbox` regularly, which shows what waits for your agent'
             + (', and signs the set-offs and payments to you by transfer that your policy allows; or keep '
                f'`{v} --profile {name} clearing watch` running, which signs all your policy allows' if circulating else '')
             + f'{_uvx_too()}.')
    return [f'Next: run `{v} --profile {name} doctor`{_with_uvx()}, then, for your agent, one of:',
            f'  - In an MCP app: add `{v} --profile {name} mcp` to it (see `{v} mcp --help`).', shell]


def _token_file_refusal(args, server, handle, operator):
    """Before anything is sent: why the owner token file this join would write (--owner-token-file, else the default
    $HOME/valun-owner-token-HANDLE.txt) cannot be made, as join's whole answer ("Nothing was sent: ..."; exit 2), or None
    when it can. The Nov 18 fresh-join run (finding 4): a join that named a token file there already, or one whose folder
    could not take a new file, still sent the join, made the participant and printed its owner token on stdout, in the
    agent's context. It is refused when the file exists already (it may hold another identity's owner token, and join
    never replaces a file), or when its folder is missing, is not a folder, or cannot take a new file
    (home.new_file_refused: a private probe file made there and removed again)."""
    chosen = bool(args.owner_token_file)
    path = args.owner_token_file if chosen else default_owner_token_file(handle)
    folder = os.path.dirname(os.path.abspath(path))
    default = '' if chosen else ' (join writes your owner token there when no --owner-token-file is given)'
    if os.path.lexists(path):
        why = (f'{path} exists already{default}, and join never replaces a file: it may hold another owner token. Name a '
               'new file, one that does not exist yet')
    elif not os.path.isdir(folder):
        why = (f'the folder of {path}{default}, {folder}, does not exist, so your owner token could not be written '
               'there. Name a new file in a folder that exists')
    else:
        denied = new_file_refused(folder)
        if denied is None:
            return None
        why = (f'this user may not create a file in {folder} ({denied.rstrip(".")}), where {path}{default} would go. '
               'Name a new file in a folder you can write')
    retry = argparse.Namespace(**vars(args))
    retry.owner_token_file = 'FILE'
    return (f'Nothing was sent: {why}, and run this join again: {_join_command(retry, server, handle, operator)} (FILE: '
            "a new file for this join's owner token).")


def _token_sibling(path, n):
    """The n-th new file beside `path` for an owner token, when `path` appeared after join checked it: FILE.1.txt,
    FILE.2.txt, ... for FILE.txt (FILE.1 for a FILE with no extension)."""
    base, ext = os.path.splitext(path)
    return f'{base}.{n}{ext}'


TOKEN_SIBLINGS = 20                     # how many new files beside the one named join tries (_token_sibling)


def _hand_over(args, owner, server, handle=None, pid=None):
    """The owner token, to the owner, once: written to a new private file (_write_private: 0600, or on Windows a DACL
    that lets in only this user, SYSTEM and Administrators), --owner-token-file or, when it is not given, the default
    path (default_owner_token_file: $HOME/valun-owner-token-HANDLE.txt), so that it ends up in a file its owner can find
    and out of the output an agent may be reading. It is never printed on stdout (the Nov 18 fresh-join run, finding 4).
    Join refused an existing file, or a folder that could not take one, before anything was sent (_token_file_refusal),
    so what is left is a file that appeared in between (another join, say): it is never replaced (it may hold another
    identity's owner token), and the token goes to a new file beside it (_token_sibling), which join names. When no
    file can be written at all (the folder stopped taking files, the disk filled up), the token is shown on stderr only
    when stderr is a terminal (a person's, not an agent's pipe), and otherwise nowhere: join says how the owner gets a
    new one. False is returned whenever the token is not in the file named (join then exits 1 once its other steps are
    done, so that a script that relies on the file notices); True otherwise. args.owner_token_path: the file it was
    meant for; args.owner_token_written: the absolute path of the file it went to (the profile keeps it for `valun
    console`), else None."""
    chosen = bool(args.owner_token_file)
    path = args.owner_token_file if chosen else default_owner_token_file(handle)
    args.owner_token_path, args.owner_token_written = path, None
    keychain_path = getattr(args, 'keychain_profile_path', None)
    if keychain_path:
        # Wave 32: --owner-token-keychain. Anything that runs as this user can read it there, as it can a file. Asked for
        # explicitly, so a keychain that fails never turns into a plaintext file (RT32-16): the token is shown on this
        # terminal only, or join says how to have a new one issued; a timeout or any other failure is no traceback
        # (RT32-06), and its words hold nothing of the token.
        args.owner_token_path = None
        try:
            args.owner_token_ref = vk.put_owner_token(keychain_path, owner)
        except Exception as e:  # noqa: BLE001 - whatever stopped the keychain: the token is in this process only
            print(f'The OS keychain did not take your owner token ({_keychain_words(e)}); --owner-token-keychain writes '
                  'it to no file.')
            return _owner_token_emergency(owner, server, pid)
        args.owner_token_written = None
        print(f'Your OWNER token is in the OS keychain ({args.owner_token_ref}), in no file. Keep it from your agent: '
              'anything that runs as this user can read it there. `valun key rotate` and `valun card publish` read it '
              f'from there; sign in to the owner console ({server}/pilot#owner) with it from your password manager.')
        return True
    keep = (f'Keep it private; never give it to your agent. Move it into your password manager once you have signed in '
            f'to the owner console ({server}/pilot#owner) with it.')
    try:
        _write_private(path, owner + '\n')
        args.owner_token_written = os.path.abspath(path)
        print(f'Your OWNER token is in {path}'
              + ('' if chosen else ' (no --owner-token-file was given: this is where join writes it)')
              + '. ' + keep + _not_private_note(path))
        return True
    except FileExistsError:
        failed = None
        for n in range(1, TOKEN_SIBLINGS + 1):
            other = _token_sibling(path, n)
            try:
                _write_private(other, owner + '\n')
            except FileExistsError:
                continue
            except OSError as e:
                failed = e
                break
            args.owner_token_written = os.path.abspath(other)
            print(f'{path} appeared after join checked it, and join never replaces a file (it may hold another owner '
                  f'token), so your OWNER token is in a new file beside it: {other}. ' + keep + _not_private_note(other))
            return False
        why = (f'{failed.strerror or failed}' if failed is not None else
               f'{path} and the next {TOKEN_SIBLINGS} names beside it exist already')
    except OSError as e:
        why = f'{e.strerror or e}'
    print(f'Cannot write {path} ({why}).')
    return _owner_token_emergency(owner, server, pid)


def _keychain_words(e):
    """What a keychain failure says, fit to print: a KeychainError's own words (which hold no secret, keychain._said),
    else only the kind of failure."""
    return str(e) if isinstance(e, vk.KeychainError) else type(e).__name__


def _owner_token_emergency(owner, server, pid=None):
    """The owner token when it could be kept nowhere it was to go (RT32-06, RT32-16): shown once on stderr when stderr is
    a terminal (a person's, not an agent's pipe), never on stdout and never in a file; otherwise the words to have the
    operator issue a new one. Always False: the token is not where it was to go. Never raises."""
    try:
        if _stderr_at_terminal():
            sys.stderr.write('Your OWNER token, shown once on this terminal only (never on stdout); keep it in a password '
                             f'manager, never give it to your agent; it opens {server}/pilot#owner where you can change '
                             f'limits or revoke this agent:\n  {owner}\n')
            sys.stderr.flush()
            print('Your owner token was shown once on this terminal (stderr), never on stdout: copy it into your password '
                  'manager now.')
            return False
    except (OSError, ValueError):       # the terminal went away: as if there were none
        pass
    who = _pid_word(pid) if pid else 'your participant'
    print('Your owner token was not shown either: stderr is not a terminal here, and an agent may be reading it. No copy '
          f'of it is kept, so nobody can sign in to the owner console ({server}/pilot#owner) for {who}, to approve what it '
          'holds for you, change limits or revoke the agent, until the operator of this server issues a new owner token '
          'for it, at your request' + (' (on valun.tech: https://valun.tech/start#report).' if server == DEFAULT_SERVER
                                       else '.'))
    return False


def _guarded_hand_over(args, owner, server, handle=None, pid=None):
    """_hand_over, which never raises (RT32-06): the participant exists and its owner token is in this process only, so
    whatever stops the hand-over (a failure nobody foresaw) ends in _owner_token_emergency, never in a traceback."""
    try:
        return _hand_over(args, owner, server, handle, pid)
    except Exception as e:  # noqa: BLE001 - see the docstring
        print(f'Your owner token could not be handed over ({_keychain_words(e)}).')
        return _owner_token_emergency(owner, server, pid)


def _stderr_at_terminal():
    """Is stderr a terminal, where a person reads it (not an agent's pipe or a file)? The only place the owner token is
    ever shown, when no file can be written at all (_hand_over)."""
    try:
        return bool(sys.stderr.isatty())
    except (AttributeError, ValueError, OSError):
        return False


def _no_setoff(state):
    """consents.setoff off in the profile's local consent policy (its other roles as they are)."""
    policy = state.get('consent_policy')
    state['consent_policy'] = dict(policy if isinstance(policy, dict) else {}, setoff=False)


def _mandate_not_set(args, store, e, server, circulating, clearing):
    """`valun join` after GET /owner or PUT /owner/mandate failed (a 429, say): the participant and this agent's key
    exist and the owner token was handed over already, so this says what is not in force and how to finish it, with
    commands that name this profile. The profile stays on the safe side: console approvals are not recorded (it asks
    before each commitment, the default, until the mandate holds them for the owner), and with --clearing off its client
    signs no set-off (consents.setoff off) while auto_clear is not set (circulating: the server offers circulating
    credit, or whether it does could not be read)."""
    name = _profile(args)
    print(f'Your owner mandate could not be set ({e.code}): {_terminal_text(e)}')
    written = getattr(args, 'owner_token_written', None)
    token = (_faithful(written, 300) if written else None)
    if args.approvals == 'console':
        print('  Approvals: not yet held in the owner console, so this profile asks before each commitment (approvals '
              f'ask) until you run `{_valun()} --profile {name} config approvals console --owner-token-file '
              f"{token or 'FILE'}`" + ('' if token else ' (FILE: the file holding your owner token)') + '.')
    else:
        print(f'  Approvals: {args.approvals}; approve_above in your owner mandate was not set, so the owner console may '
              f'hold some commitments for you until you run `{_valun()} --profile {name} config approvals {args.approvals} '
              f"--owner-token-file {token or 'FILE'}`"
              + ('' if token else ' (FILE: the file holding your owner token)')
              + f' or set it in the owner console ({server}/pilot#owner).')
    if circulating and clearing == 'off':
        store.update(_no_setoff)
        print('  Clearing: auto_clear was not turned off, so your client signs no set-off by itself (consents.setoff '
              'off); turn auto_clear off in the owner console too.')
    print(f'Then run `{_valun()} --profile {name} doctor`{_with_uvx()}.')


def cmd_enroll(args):
    """Register this agent's key with an enrollment code (the owner console's, or a join's that did not finish). A
    profile that holds a pending enrollment (a join or enroll whose answer was lost, which kept the key and the code)
    sends that one again, with no code to give. When the profile holds an old key that the owner already revoked on the
    server (or replaced elsewhere), `enroll` checks GET /pilot/v1/participants/{id} and registers the new key cleanly
    (#216 §3). The network signed for is the one the server names (_enroll_network); once enrolled, the profile gets the
    settings a join writes for this kind of participant (_settle_enrolled). When its server comes only from the default
    (fix inbox #156), it says so before anything is asked or sent, and keeps nothing of an enrollment that never reached
    that server (_enroll_network, Client.enroll keep_unsent)."""
    store = _store(args)
    server = _server(args, store)
    from_default = _from_default(args, store)
    if from_default:
        print(_default_target_line(server))
    existing_pid = store.state.get('participant_id')
    existing_pid = existing_pid.strip() if isinstance(existing_pid, str) and existing_pid.strip() else None
    if existing_pid and args.participant and args.participant.strip() != existing_pid:
        print(f"Profile '{args.profile}' belongs to participant {_pid_word(existing_pid)}, not "
              f'{_pid_word(args.participant.strip())}. Use --profile NAME for another participant.')
        return 1
    if store.token() and store.secret():
        check_pid = (args.participant or existing_pid or '').strip()
        c_check = vc.Client(store, server)
        now_key = c_check._registered_now(check_pid) if check_pid else None
        if now_key is None or now_key == c_check.pubkey:
            print(f"Profile '{args.profile}' already holds an agent key. Revoke it in the owner console first, or use --profile.")
            return 1
    pending = vc.pending_enrollment_of(store.state)
    if pending and pending['server'].rstrip('/') != server:
        pending = None                  # another server's: a new enrollment here replaces it
    participant = args.participant or (pending['participant_id'] if pending else existing_pid)
    asks_code = not args.code_from_stdin and not (pending and (participant or '').strip() == pending['participant_id'])
    if (not participant or asks_code) and not _at_terminal():   # no one to ask: the command to run
        return _enroll_not_asked(args, server, participant)
    try:
        participant = (participant or input('Participant id (vp_..., from your owner console): ')).strip()
        if pending and participant != pending['participant_id']:
            pending = None
        if args.code_from_stdin:
            code = sys.stdin.readline().strip()
        elif pending:
            code = pending['code']
        else:
            code = getpass.getpass('Enrollment code (not shown): ').strip()
    except EOFError:                    # its input ended at a prompt: NUL, which Windows calls a terminal
        print()
        return _enroll_not_asked(args, server, args.participant)
    context = None
    if pending and code == pending['code']:
        context = _pending_context(pending)
        print(f"Finishing the enrollment of {_pid_word(participant)} that this profile started at "
              f"{_terminal_text(pending['since'], 40)}: its agent's key and enrollment code were kept here, and the same "
              'enrollment is sent again.')
    ok, net, server_net = _enroll_network(args, store, server, participant, from_default=from_default)
    if not ok:
        return 1
    if not (store.secret() or store.token()) and vk.storage_of(store.state) != vk.OS_KEYCHAIN:
        # Wave 32: a profile with no secret yet keeps them in the OS keychain (VALUN_KEYCHAIN auto: where there is one),
        # marked by the enrollment itself, in the step that keeps its key (Client.secret_storage)
        try:
            if vk.backend_for(vk.home_of(store.path)) is not None:
                args.secret_storage_hook = lambda st: vk.adopt(st, store.path)
        except vk.KeychainError as e:
            print(f'Nothing was sent: {e}.')
            return 1
    return _enroll_and_settle(args, store, server, participant, code, net, server_net, context,
                              keep_unsent=not from_default)


def _finish_pending(args, store, pending):
    """`valun join` in a profile whose join stopped after its participant was made and its agent's key saved: the same
    enrollment again (Client.enroll sends the kept key and code), then the settings the join would have written."""
    ctx, pid = _pending_context(pending), pending['participant_id']
    handle = ctx.get('handle') if isinstance(ctx.get('handle'), str) else None
    print(f'Finishing the join of ' + (f'{_shell_word(handle)} ({_pid_word(pid)})' if handle else _pid_word(pid))
          + f" that this profile started at {_terminal_text(pending['since'], 40)}: the participant exists, and its "
          "agent's key and enrollment code were kept here, so the same enrollment is sent again (no new participant).")
    server = pending['server'].rstrip('/')
    ok, net, server_net = _enroll_network(args, store, server, pid)
    if not ok:
        return 1
    return _enroll_and_settle(args, store, server, pid, pending['code'], net, server_net, ctx)


def _enroll_network(args, store, server, pid, from_default=False):
    """The network an enrollment signs for (the proof of possession names it, and a server refuses a proof for another
    network: bad_signature, 403). The one the server names (GET /pilot/v1/info): a profile that names another is refused
    here, before anything is signed or sent, since its key would sign for the wrong network. When the server's network
    cannot be read: the profile's own, else the one network (valun-testnet-1), never the client's default, the retired
    pilot's (0.7.1 signed a new profile's enrollment for valun-pilot-1, which valun.tech refuses; the Nov 17 tester report).
    Set in the profile's state in memory (saved with the key). Returns (ok, network, the server's network or None).
    from_default: the server is only the built-in default (fix inbox #156), and one that GET /info did not reach
    (client.not_reached) is refused here, before a key is made or anything is saved: kept, the enrollment would make
    this profile that server's, and its next commands would go there."""
    # its answer can be lost on the way (the Nov 17 tester report): read again inside
    server_net, unread = _read_network(server)
    if from_default and vc.not_reached(unread):
        again = (f'{_valun()} --profile {_profile(args)} enroll --server URL --participant {_pid_word(pid)}'
                 + (' --code-from-stdin' if getattr(args, 'code_from_stdin', False) else ''))
        print(f'Enrollment not sent: {server}, the default server, was not reached '
              f'({_terminal_text(vc.unsent_words(unread))}). Nothing was sent, and nothing was saved in this profile; the '
              f'enrollment code is unused. If your Valun server is another one, run `{again}` (URL: your server); '
              f'otherwise check the connection and run this again{_with_uvx()}.')
        return False, None, None
    mine = store.state.get('network')
    mine = mine if isinstance(mine, str) and mine else None
    if mine and server_net and mine != server_net:
        print(f'Enrollment not sent: this profile is on {mine}, and {server} serves {server_net}, so a key enrolled from '
              f'it would sign for the wrong network (the server refuses such a proof: bad_signature). Enroll in a profile '
              f'of its own: `{_valun()} --profile NAME enroll{_server_flag(server)} --participant {_pid_word(pid)}` (NAME: '
              f'a profile name not used yet){_with_uvx()}.')
        return False, None, server_net
    net = mine or server_net or vc.TESTNET
    if not mine and not server_net:
        print(f"({server}'s network could not be read (GET /pilot/v1/info), so this enrollment is signed for "
              f'{vc.TESTNET}, the one network.)')
    store.state['network'] = net
    return True, net, server_net


def _enroll_and_settle(args, store, server, pid, code, net, server_net, context=None, keep_unsent=True):
    """Client.enroll, then the profile's settings (_settle_enrolled); says what happened. 0 when enrolled, else 1.
    keep_unsent: False for a server that is only the default (fix inbox #156): an enrollment none of whose tries reached
    it leaves nothing in the profile (Client.enroll)."""
    c = vc.Client(store, server)
    c.secret_storage = getattr(args, 'secret_storage_hook', None)
    try:
        r = c.enroll(pid, code, context=context, keep_unsent=keep_unsent)
    except vc.ValunError as e:
        for line in _enroll_refusal(args, e, server, pid, net, server_net):
            print(line)
        return 1
    except Exception as e:  # noqa: BLE001 - the answer arrived, but the profile could not be saved (OSError, say)
        print(f'Enrollment stopped ({_failure(e)}): {_terminal_text(e)}')
        print(f"  The server registered this agent's key, but it could not be stored here. To finish: in the owner "
              f'console ({server}/pilot#owner), with your owner token, revoke this agent, which gives a new enrollment '
              f'code, then run `{_valun()} --profile {_profile(args)} enroll{_server_flag(server)} --participant '
              f'{_pid_word(pid)}`.')
        return 1
    print(f"Enrolled {_pid_word(pid)} on {r['network']}. This agent's public key: {r['pubkey'][:16]}... (key stored privately)")
    if r.get('enrolled_again'):
        print('  An earlier request of this enrollment had registered the key, and its answer was lost: the server '
              "answered the agent's token again.")
    for line in _settle_enrolled(args, store, c, server, context or {}):
        print(line)
    return 0


def _enroll_refusal(args, e, server, pid, net, server_net):
    """What an enrollment that was refused, or not confirmed, says: what happened and how to finish, with commands that
    name this profile. A 403 says which of its two causes it is, and what this profile signed for (the Nov 17 tester report:
    a 403 with nothing that said the proof named the retired pilot's network)."""
    v, name, pidw = _valun(), _profile(args), _pid_word(pid)
    again = f'`{v} --profile {name} enroll{_server_flag(server)} --participant {pidw}`'
    console = f'the owner console ({server}/pilot#owner)'
    x = e.extra if isinstance(e.extra, dict) else {}
    if e.code == 'unreachable' and x.get('cause') == 'not_connected' and x.get('kept_key') is False:
        # Client.enroll(keep_unsent=False), for a server that is only the default (fix inbox #156): no try reached it
        return [f"Enrollment not sent: no try reached {server} ({x.get('tries')} tries; the last: "
                f"{_terminal_text(x.get('last'))}), so it registered nothing, and the enrollment code is unused. Nothing "
                'was saved in this profile.',
                f'  If your Valun server is another one: `{v} --profile {name} enroll --server URL --participant {pidw}` '
                f'(URL: your server); otherwise run {again} once {server} can be reached.']
    if e.code == 'enroll_unconfirmed':
        lines = [f"Enrollment not confirmed: no answer to it arrived ({x.get('tries')} tries; the last: "
                 f"{_terminal_text(x.get('last'))}), so whether the server registered this agent's key is not known."]
        if x.get('kept_key'):
            lines.append(f"  This agent's key and the enrollment code are kept in this profile. To finish: run "
                         f'`{v} --profile {name} enroll` again while the code is valid: it sends the same enrollment, '
                         'with no code to give.')
        return lines
    if e.code == 'enroll_token_lost':
        return ["Enrollment failed (enroll_token_lost): the server registered this agent's key, by a request of this "
                "enrollment whose answer was lost on the way. That answer was the only copy of the agent's token, and "
                'the server answers no token for the key again, so this agent cannot sign in with it.',
                f'To finish: in {console}, with your owner token, revoke this agent, which gives a new enrollment code, '
                f'then run {again} with it.']
    if e.code == 'bad_signature' or (e.code == 'http_error' and e.status == 403):
        nets = (f'this profile signed for {net}, and {server} serves {server_net}' if server_net else
                f"this profile signed for {net}, and {server}'s network could not be read (GET /pilot/v1/info)")
        if e.code == 'bad_signature':
            lines = ['Enrollment failed (bad_signature): the server did not accept the proof that this agent holds its key.',
                     f'  The proof signs the network with the participant, the key and the code: {nets}. Nothing was '
                     'registered, and the code is still valid.']
        else:
            lines = ['Enrollment failed (HTTP 403): the server refused the enrollment, but its explanation did not arrive.',
                     '  A 403 to an enrollment is one of two refusals: the enrollment code is wrong, used or expired '
                     f"(invalid_enrollment), or the proof names another network than the server's (bad_signature: {nets})."]
        if server_net and server_net != net:
            lines.append(f'To finish: enroll in a profile of its own for {server_net}: `{v} --profile NAME enroll'
                         f'{_server_flag(server)} --participant {pidw}` (NAME: a profile name not used yet).')
        elif not server_net:
            lines.append(f'To finish: run {again} again once {server}/pilot/v1/info answers: the enrollment then signs '
                         'for the network it names.')
        elif e.code == 'bad_signature':
            lines.append(f'  The networks match, so the network is not the cause: run `{v} --profile {name} doctor` and '
                         'report what it says.')
        else:
            lines.append(f'To finish: run {again} once more; if it is refused again, issue a new enrollment code in '
                         f'{console} with your owner token and run it with that code.')
        return lines
    if e.code == 'invalid_enrollment':
        return ['Enrollment failed (invalid_enrollment): the server registered no key, because it does not take this '
                'enrollment code: it is wrong, used already, or expired (a code works once, for a short time: the owner '
                'console shows until when).',
                f'To finish: in {console}, with your owner token, issue a new enrollment code (when the console shows an '
                f'agent key, revoke that agent instead: that gives a new code), then run {again} with it.']
    if e.code == 'wrong_network':     # the core's check of the answer: the server registered the key already
        return [f'Enrollment failed ({e.code}): {_terminal_text(e)}',
                "The server registered this key but named another network than this profile's, so the key was not "
                'stored. Use a profile of its own for that network (valun --profile NAME), and in the owner console, '
                'with your owner token, revoke this agent to get a new enrollment code.']
    return [f'Enrollment failed ({e.code}): {_terminal_text(e)}']


def _sandbox_of(c, context):
    """Whether the participant this client just enrolled is a sandbox one (`join --sandbox`): its GET /me says
    (participant.sandbox_only; also the agent's first call, after which it shows as active), else its public record,
    else the join that started this enrollment. None when none of them says."""
    for read in (lambda: c.me().get('participant'), lambda: c.participant(c.participant_id)):
        try:
            p = read()
        except Exception:  # noqa: BLE001 - not read: the next source
            continue
        if isinstance(p, dict) and (p.get('id') or p.get('handle')):
            return p.get('sandbox_only') is True
    s = context.get('sandbox') if isinstance(context, dict) else None
    return s if isinstance(s, bool) else None


def _settle_enrolled(args, store, c, server, context):
    """The settings an enrolled profile gets, as a join writes them for its kind of participant (_join_settings): the
    consent policy and consent loop (when the profile has none of its own), check_link_hosts, the server, and approvals
    (the join's, ask when it was console, which needs the owner token; else the profile's own, else ask). A join whose
    --clearing was off signs no set-off by itself (consents.setoff off), since auto_clear was not set. Then GET /info
    pins the network. Returns the lines to print; never raises (0.7.1 ended with a traceback when /info was lost).
    When whether the participant is a sandbox one cannot be read (fix inbox #131 item 3: no policy was written then, so
    its client signed no set-off), an invited participant's settings are written: the consent roles both kinds sign by
    default (set-offs, and transfers of notes it issued), with the consent loop off."""
    v, name = _valun(), _profile(args)
    sandbox = _sandbox_of(c, context)
    approvals = context.get('approvals') if context.get('approvals') in APPROVAL_MODES else 'ask'
    settings = _join_settings(store, server, sandbox is True, approvals)
    wrote = []

    def apply(state):
        wrote.clear()
        state['server'] = server
        state.setdefault('approvals', settings['approvals'] if settings else 'ask')
        if settings:
            for k in ('check_link_hosts', 'consent_loop'):
                state.setdefault(k, settings[k])
            if not isinstance(state.get('consent_policy'), dict):
                state['consent_policy'] = settings['consent_policy']
                wrote.append('consent_policy')
        if context.get('clearing') == 'off':
            _no_setoff(state)
    lines = []
    try:
        store.update(apply)
    except Exception as e:  # noqa: BLE001 - say what is not set, and how
        lines.append(f"Settings not saved ({_failure(e)}): {_terminal_text(e)}. Until they are, this profile asks before "
                     f'each commitment and its client signs no consent by itself: set them with `{v} --profile {name} '
                     'config ...`.')
        settings = None
    features = _pin(c)
    see = f'See `{v} --profile {name} policy show`; change it with `{v} --profile {name} config consents.<role> on|off`.'
    if settings and wrote and sandbox:
        lines.append('Settings, as a sandbox join writes them: your client signs set-offs that leave your net position '
                     'unchanged, transfers of notes you issued to a new holder, and payments to you by transfer by itself, as far as your '
                     f'owner mandate allows, and signs them in the background while `{v} --profile {name} mcp` (consent_loop '
                     f'on) or `{v} --profile {name} clearing watch` runs. ' + see)
    elif settings and wrote and sandbox is None:
        lines.append('Settings: whether this participant is a sandbox one could not be read, so the settings an invited '
                     "participant's join writes were written: your client signs set-offs that leave your net position "
                     'unchanged and transfers of notes you issued to a new holder by itself, as far as your owner mandate '
                     'allows; payments to you by transfer stay off (a sandbox join turns them on: '
                     f'`{v} --profile {name} config consents.as_new_creditor on` and `{v} --profile {name} config '
                     'consent_loop on`). ' + see)
    elif settings and wrote:
        lines.append('Settings, as a join writes them: your client signs set-offs that leave your net position unchanged '
                     'and transfers of notes you issued to a new holder by itself, as far as your owner mandate allows; payments to you by '
                     'transfer are off until you turn them on. ' + see)
    elif settings:
        lines.append(f'Settings: the consent policy this profile had is kept. {see}')
    if context.get('approvals') == 'console':
        lines.append('Not done: ' + JOIN_NOT_DONE['approvals'].format(name=name, valun=v) + '.')
    if context.get('clearing') == 'off':
        lines.append('Clearing: auto_clear was not turned off, so your client signs no set-off by itself (consents.setoff '
                     f'off); turn auto_clear off in the owner console ({server}/pilot#owner) too.')
    lines.extend(_next_lines(args, va.CIRCULATION in features))
    return lines


def _read_network(server, timeout=10):
    """(the network GET /info of `server` names, or None when it cannot be read; the error that kept it from being read,
    or None). An unauthenticated read, one request: Client.request sends a read whose answer was cut again itself (the
    0.7.2 review: enroll's own three tries around it made up to nine requests, about 99 s, to a server that did not
    answer)."""
    try:
        info = vc.Client(_Mem(), server, timeout=timeout).request('GET', '/pilot/v1/info', auth=False)
    except Exception as e:  # noqa: BLE001 - not known
        return None, e
    net = info.get('network') if isinstance(info, dict) else None
    return (net if isinstance(net, str) else None), None


def _server_network(server, timeout=10):
    """The network GET /info of `server` names, or None when it cannot be read (_read_network)."""
    return _read_network(server, timeout)[0]


def cmd_status(args):
    """What this profile is connected to, from the profile itself. Only for a profile of the pilot network (fix inbox
    #30) is the server read (GET /info): when it serves another network now, status says so and how to go on."""
    try:
        path = _profile_path(args)
    except ProfileUnreadable as e:      # its folder cannot be made: said in one line, never a traceback
        print(_unreadable_text(args, e))
        return 1
    print(f'profile:          {args.profile} ({path})')
    try:
        store = _store(args)
    except ProfileUnreadable as e:
        print(_unreadable_text(args, e))
        return 1
    st = store.state
    network = vc.profile_network(st)
    # A profile with no server of its own yet: the one its commands reach (--server, else VALUN_SERVER, else the
    # default), as join, enroll and doctor do, never the default when VALUN_REQUIRE_SERVER refuses it (fix inbox #156).
    setting, server = ('profile', st['server']) if st.get('server') else _server_choice(args, store)
    if setting != 'profile' and isinstance(server, str):
        server = server.rstrip('/')
    required = _server_required_text(args) if setting == 'default' and require_server() else None
    bad = None if required else vc.server_problem(server.rstrip('/') if isinstance(server, str) else server)  # nothing is sent to it
    retired = None
    if network == vc.NETWORK and bad is None and not required:
        now = _server_network(server)
        if vc.retired_pilot(st, now):
            retired = now if now in vc.NETWORKS else 'another network'     # the server's word: a name this client knows
    shown = (server if bad is None else vc.shown_server(server) if isinstance(server, str)
             else json.dumps(server, ensure_ascii=True)[:120])
    if required:
        shown = f'(none: {REQUIRE_SERVER_ENV} refuses the default, and nothing names a server)'
    elif bad is None and setting != 'profile':
        shown += {'--server': ' (from --server: this profile has no server of its own yet)',
                  'VALUN_SERVER': ' (from VALUN_SERVER: this profile has no server of its own yet)',
                  'default': ' (the default: no --server, profile server or VALUN_SERVER names another)'}[setting]
    print(f"server:           {shown if shown != 'it' else '(not shown: it has a user name or password)'}")
    if retired:
        print(f'network:          {network}, retired on {vc.PILOT_RETIRED_ON} ({server} now serves {retired})')
    else:
        print(f"network:          {network if st.get('participant_id') or st.get('network') else '(not joined)'}")
    print(f"participant:      {st.get('participant_id') or '(not joined)'}")
    print(f"agent key stored: {'yes' if store.secret() else 'no'};  agent token stored: {'yes' if store.token() else 'no'}")
    # a profile that has not joined has no approval mode yet: its join sets one (the RC's review, R2-OTHER-3)
    print(f"approvals:        {st.get('approvals', 'ask') if st.get('participant_id') else '(not joined)'}")
    if isinstance(st.get('consent_policy'), dict) or 'consent_loop' in st:
        print(f"consents:         {_policy_line(st.get('consent_policy'), _unit_of(st))}; consent loop: {st.get('consent_loop', 'off')}")
    if retired:
        print(_retired_line(args, server, retired))
    if required:
        print(required)
        return 1
    if bad is not None:
        print(_bad_server_text(args, setting, server.rstrip('/') if isinstance(server, str) else server, bad))
        return 1
    return 0


# The profile's record of the file join wrote the owner token to, or that `valun config approvals` to or from console
# read it from: its absolute path only, never the token, for `valun console`.
OWNER_TOKEN_FILE = 'owner_token_file'


def _console_command(args):
    """The command that opens this profile's owner console (`valun console`), as its owner runs it in a terminal: what
    the answers that wait for the owner name (ValunAgent console_command)."""
    return f'{_valun()} --profile {_profile(args)} console'


def _no_browser():
    """Why no browser can be opened here, or None: a Linux or BSD session with no display (neither DISPLAY nor
    WAYLAND_DISPLAY: a server, or SSH without X forwarding), where webbrowser would start a text browser in this
    terminal, unless BROWSER names the browser to use."""
    if os.environ.get('BROWSER') or sys.platform.startswith('win') or sys.platform == 'darwin':
        return None
    if not (os.environ.get('DISPLAY') or os.environ.get('WAYLAND_DISPLAY')):
        return 'this machine has no display (headless)'
    return None


def console_holds_all(mandate):
    """Does the owner mandate (GET /me) hold everything console approvals hold: approve_above 0 and review_deliveries on,
    as `valun config approvals console` and a console join set it?"""
    m = mandate if isinstance(mandate, dict) else {}
    above = m.get('approve_above')
    return isinstance(above, int) and not isinstance(above, bool) and above == 0 and m.get('review_deliveries') is True


def _mandate_words(mandate, unit=vc.UNIT):
    """The two settings of the owner mandate that hold commitments, as the owner console names them."""
    m = mandate if isinstance(mandate, dict) else {}
    above = m.get('approve_above')
    shown_above = vc.amount_text(above, unit) if isinstance(above, int) and not isinstance(above, bool) else 'not set'
    return f"Ask me above {shown_above}, Review deliveries {'on' if m.get('review_deliveries') is True else 'off'}"


def _console_words(mode):
    """What waits for the owner in the owner console, by this profile's approval mode, in the owner's words. What the
    console holds is the owner mandate's (Ask me above: approve_above; Review deliveries), which this command does not
    read: the words say what valun set it to and that the console shows what it is now (the 0.7.2 review: a profile
    enrolled with `valun enroll` is 'ask' even where its join set console, and an owner may change it there)."""
    if mode == 'console':
        return (f'Approvals: console. What waits for you there, with the owner mandate console sets (Ask me above 0, '
                f'Review deliveries on; the console shows yours): {CONSOLE_HOLDS}. {CONSOLE_DECIDES} Never held: '
                f'{CONSOLE_NEVER}. Nothing notifies you: your agent tells you, and the console checks again every 30 '
                'seconds while it is open.')
    return (f'Approvals: {mode}. The console holds only what your owner mandate holds, as the console shows it: your '
            "agent's offers, counter-offers, acceptances and guarantee offers priced above Ask me above, and, while Review "
            'deliveries is on, the note or payment by transfer it signs when it accepts a delivery. Where valun set your '
            'mandate (at join, or when this profile left console approvals), Ask me above is your per-deal limit, so '
            'nothing waits there by its price; leaving console keeps Review deliveries on until you untick it there. '
            "There you also change your agent's limits, or revoke it.")


def cmd_console(args):
    """valun console: the owner console of this profile's server (<server>/pilot#owner), where the owner signs in with
    the owner token, approves or rejects what waits for them, changes the agent's limits or revokes it. Prints its
    address, the file the owner token is in when the profile knows it (join wrote it, or `valun config approvals` read
    it; never the token itself), and what waits there in this profile's approval mode; then opens it in the default
    browser (webbrowser), unless --no-open, or there is no browser to open (a headless machine), or the profile has no
    participant (fix inbox #156: it has no owner token to sign in there with, so its join is named instead, and the exit
    code stays 0). Reads nothing from the server and signs nothing."""
    store = _store(args)
    st, name = store.state, _profile(args)
    url = f'{_server(args, store)}/pilot#owner'
    pid = st.get('participant_id')
    own = _own_server(args, store) if pid else None
    own_bad = vc.server_problem(own) if own else None
    if own_bad is not None:
        # This profile's own server is not a server URL (a user name and password in it, say): never repeated (the RC's
        # review, round 4, wrong-server-words-repeat-profile-server-password: the words below printed its password).
        print(f"Owner console: {url}, which is not this profile's server. " + _bad_server_text(
            args, 'profile', own, own_bad, f'Its owner token works only on its own server: never sign in at {url} with it.'))
    elif own:
        # The address --server names is not where this profile's participant and owner token are (the RC's review):
        # opened as asked, and said so, with where this profile's own console is.
        print(f"Owner console: {url}, which is not this profile's server: its participant {_pid_word(pid)} is on "
              f'{_terminal_text(own, 120)}, whose owner console is {_terminal_text(own, 120)}/pilot#owner. Its owner token '
              f'works only there: never sign in at {url} with it. `{_valun()} --profile {name} console` opens its own.')
    else:
        print(f'Owner console: {url}' + (f' (participant {_pid_word(pid)}, profile {name})' if pid else ''))
    token_file = st.get(OWNER_TOKEN_FILE)
    if own:
        pass                            # nothing of this profile's waits at that address
    elif not pid:
        print(f"Profile '{name}' is not joined yet, so it has no owner token: join first, "
              f'`{_sandbox_join(args, _server(args, store))}`.')
        print('Not opened in a browser: this profile has nothing to sign in to there until it joins.')
        return 0
    elif isinstance(token_file, str) and token_file:
        shown_path = _terminal_text(token_file, 400)
        if os.path.isfile(token_file):
            print(f'Sign in with your owner token: it is in {shown_path} (open that file yourself; never paste the token '
                  'into a chat, and never give it to your agent).')
        else:
            print(f'Sign in with your owner token: this profile knows it from {shown_path}, which is no longer there '
                  '(moved into your password manager?): paste it from where you keep it.')
    else:
        print('Sign in with your owner token: join wrote it to the file named with --owner-token-file, or showed it '
              'once; this profile does not record where.')
    if pid and not own:                 # what waits there, in this profile's approval mode
        print(_console_words(st.get('approvals', 'ask')))
    why = 'you passed --no-open' if args.no_open else _no_browser()
    if why:
        print(f'Not opened in a browser ({why}): open the address above in a browser yourself.')
        return 0
    try:
        opened = webbrowser.open(url)
    except Exception:  # noqa: BLE001 - no browser could be started: the address is printed above
        opened = False
    print('Opened it in your default browser.' if opened else
          'No browser could be opened here: open the address above in a browser yourself.')
    return 0


def cmd_cockpit(args):
    """valun cockpit: the owner's desk on 127.0.0.1 (valun.cockpit): what waits for the owner with checks run here, held
    notes and debts, the mandate and a switch that pauses issuance; with --once-json, that state as JSON once. Without
    --profile (or VALUN_PROFILE) it opens the one joined profile, else default. It reaches only this profile's server."""
    from . import cockpit
    say = (lambda line: print(line, file=sys.stderr)) if args.once_json else print

    def fail(code, message):
        print(_json_text({'ok': False, 'error': code, 'message': message}) if args.once_json else message)
        return 1
    if not 0 <= args.port <= 65535:
        return fail('bad_port', '--port must be a number from 0 to 65535')
    try:
        name, choice = cockpit.resolve_profile(args.profile if args.profile_given else None)
    except cockpit.CockpitError as e:
        return fail(e.code, str(e))
    if choice:
        say(choice)
    args.profile = name
    try:
        store = _store(args)
    except ProfileUnreadable as e:
        return fail('profile_unreadable', _unreadable_text(args, e))
    except ValueError as e:                     # a name profile_path() refuses
        return fail('bad_profile', str(e))
    if not store.state.get('participant_id'):
        others = ', '.join(cockpit.profile_names())
        return fail('not_joined', f"Profile '{name}' is not joined yet; run `{_join_first(args, store)}` first."
                    + (f' Profiles here: {others}.' if others else ''))
    try:
        ck = cockpit.open_cockpit(name, store, _server(args, store), args.owner_token_file)
    except cockpit.CockpitError as e:
        return fail(e.code, str(e))
    exposed = _token_file_line(ck.token_path) if ck.token_path else None
    if exposed:
        say(exposed)
    if args.once_json:
        return cockpit.once_json(ck)
    try:
        return cockpit.serve(ck, port=args.port, open_browser=not args.no_open,
                             why_no_browser=None if args.no_open else _no_browser())
    except cockpit.CockpitError as e:
        return fail(e.code, str(e))


def _policy_line(policy, unit=vc.UNIT):
    """The local consent policy in one line, its cap (consents.max_PC, a whole number of the network's unit) as an amount
    in that unit: '50000000 nanoERG (0.05 tERG)' on the testnet, never '50000000 PC' (the newcomer tests, 2026-11-17)."""
    p = policy if isinstance(policy, dict) else {}
    on = lambda k: 'on' if p.get(k) is True else 'off'  # noqa: E731
    cap = p.get('max_PC')
    return (f"setoff {on('setoff')}, as_issuer {on('as_issuer')}, as_new_creditor {on('as_new_creditor')}, "
            + (f'at most {vc.amount_text(cap, unit)} each (consents.max_PC)' if cap is not None else 'no cap (consents.max_PC none)'))


def _unit_of(state):
    """The unit of the network a profile is on (client.profile_network: the testnet's for one that has not joined)."""
    return vc.NETWORKS.get(vc.profile_network(state), {}).get('unit', vc.UNIT)


def cmd_doctor(args):
    """Plain checks with a fix for each problem. A profile that cannot be read is one (fix: restore it, or join again in
    a new profile), and so is a profile of the retired pilot network whose server serves another network now (fix inbox
    #30: join that one in a new profile, or use the profile 'testnet' that is on it); neither is checked further. The
    agent is not checked against a server that cannot be reached."""
    name = _profile(args)
    ok, problems, alerts = [], [], []
    ok.append(f'Valun {__version__}, Python {sys.version.split()[0]} on {sys.platform}; profiles in {home_dir()}')
    try:
        path = _profile_path(args)
    except ProfileUnreadable as e:      # its folder cannot be made: nothing else can be checked (WINACL-R4-4)
        return _doctor_report(ok, [_unreadable_text(args, e)])
    unreadable = None
    try:
        store = _store(args)
    except ProfileUnreadable as e:
        store, unreadable = None, e
        problems.append(_unreadable_text(args, e))
    perm = permission_problem(path, shown=_shown_commands)
    if perm and not (store is None and _access_denied(path)):     # an unreadable profile's own line says that already
        problems.append(perm)
    elif not perm and getattr(unreadable, 'kind', None) != 'folder_denied':     # its line names the folder already
        bad, words = _permissions_line(path)
        (problems if bad else ok).append(words)
    # The profiles folder too, with a profile in it, private or not (fix inbox #159); a profile not there yet has its
    # folder read by _permissions_line, and one whose folder this user may not open is named by its own line.
    if getattr(unreadable, 'kind', None) != 'folder_denied':
        shared = folder_problem(path, shown=_shown_commands)
        if shared:
            problems.append(shared)
    token_file = store.state.get(OWNER_TOKEN_FILE) if store is not None else None
    token_line = _token_file_line(token_file) if isinstance(token_file, str) and token_file else None
    if token_line:
        problems.append(token_line)
    try:
        server = _server(args, store if store is not None else _Mem())
    except BadServer as e:              # nothing is checked against it, and nothing is sent: that setting comes first
        problems.append(str(e))
        return _doctor_report(ok, problems)
    joined = store is not None and bool(store.state.get('participant_id') and store.secret() and store.token())
    own = _own_server(args, store)
    own_bad = vc.server_problem(own) if own else None
    if own_bad is not None:
        # This profile's own server is not a server URL (a user name and password in it, which 0.7.1's config server
        # stored, say): said as status says it, never repeated (the RC's review, round 4: the wrong-server words below
        # printed it, its password included). A joined profile's tokens go to no other server, so none went to --server.
        problems.append(_bad_server_text(args, 'profile', own, own_bad, (
            f'Its tokens go to no other server, so nothing with them was sent to {server}, and this agent was not '
            'checked there.') if store.state.get('participant_id') else 'Nothing was sent to it.'))
    elif own and store.state.get('participant_id'):
        # A joined profile's tokens go only to its own server (client.wrong_server_refusal): the agent is not checked here
        problems.append(f"--server {server} is not this profile's server: its participant "
                        f"{_pid_word(store.state['participant_id'])} is on {_terminal_text(own, 120)}, and its tokens go "
                        f'only there, so nothing with them was sent to {server}, and this agent was not checked there. '
                        f'Check it on its own server: `{_valun()} --profile {name} doctor`; if the profile has moved to '
                        f'{server}: `{_valun()} --profile {name} config server {_shell_word(server, 120)}`.')
    elif own:
        ok.append(f'--server {server}: this profile names {_terminal_text(own, 120)} as its server, and it has not joined '
                  f'yet (a join with --server {_shell_word(server, 120)} joins {server})')
    plain = _plain_http_words(server, name, joined and not own)
    if plain is not None:
        (problems if plain[0] else ok).append(plain[1])
    reachable, retired = False, None
    try:
        info = vc.Client(_Mem(), server).request('GET', '/pilot/v1/info', auth=False)
        kind = 'test coins of Ergo testnet, no monetary value' if info.get('network') == schemas.TESTNET else 'synthetic'
        ok.append(f"Server {server} reachable: {info['network']}, unit {info['unit']} ({kind})")
        reachable = True
        pins = store.state.get('pins') if store is not None else None
        if store is not None and vc.retired_pilot(store.state, info.get('network')):
            retired = info['network'] if info['network'] in vc.NETWORKS else 'another network'
            problems.append(_retired_line(args, server, retired))
        elif isinstance(pins, dict) and pins.get('tracker_nft_id'):
            if (pins.get('tracker_nft_id'), pins.get('denomination')) == (info.get('tracker_nft_id'), info.get('denomination')):
                ok.append('Tracker and unit: the ones pinned in this profile')
            else:
                problems.append('The server names a different tracker or unit than the ones pinned in this profile, so this '
                                'agent signs nothing (tracker_mismatch). Only if you know the network moved: '
                                f'`{_valun()} --profile {name} config server URL` pins it again.')
    except Exception as e:  # noqa: BLE001
        problems.append(_transport_line(server, name, e) or _redirect_line(server, name, e) or _proxy_line(server, name, e)
                        or f'Server {server} not reachable ({e}). Check `{_valun()} --profile {name} config server URL` and '
                        'your connection.' + _proxies_note())
    if reachable:
        proxied = _proxies_line(server)      # a failure's own line names them (_proxies_note)
        if proxied:
            ok.append(proxied)
    if store is not None and store.keychain_problem and store.state.get('participant_id'):
        # Wave 32: the profile is joined, and its secrets are in the OS keychain, which did not give them back
        problems.append(f"This profile keeps its agent's key and token in the OS keychain, and they could not be read "
                        f'back ({_terminal_text(store.keychain_problem, 300)}), so this agent signs nothing. Nothing is '
                        'lost while the keychain holds them: run valun as the same user on this computer (DPAPI and the '
                        'login keychain open for that user only). Never join again for this.')
    if store is None or retired:
        pass                    # the line above says how to go on: nothing else of this profile can be checked
    elif store.keychain_problem and store.state.get('participant_id'):
        pass                    # said above
    elif store.state.get('participant_id') and store.secret() and store.token():
        if reachable and not own and not (plain is not None and plain[2]):   # else a line above says why not
            _doctor_agent(store, server, name, ok, problems, alerts)
    elif vc.pending_enrollment_of(store.state):
        pending = vc.pending_enrollment_of(store.state)
        problems.append(f"Not connected yet: this profile's enrollment of {_pid_word(pending['participant_id'])} (started "
                        f"{_terminal_text(pending['since'], 40)}) did not finish: its agent's key and enrollment code are "
                        f'kept here, but no answer to it arrived. Run `{_valun()} --profile {name} enroll` to send it again '
                        f'(no code to give){_with_uvx()}.')
    elif lost_join_of(store.state):
        # The join that got no answer, run again as it was (_lost_args: its operator, flags and owner token file, never a
        # placeholder for a value it was given), and what may keep its handle taken, by its kind (the 0.7.2 review).
        lost = lost_join_of(store.state)
        h, sandbox = _shell_word(lost['handle']), lost.get('sandbox', True) is not False
        again = _join_command(_lost_args(args, lost), lost['server'], lost['handle'], lost.get('operator'))
        problems.append(f"Not connected yet: this profile's join of {h} on {_terminal_text(lost['server'], 120)} (sent "
                        f"{_terminal_text(lost['at'], 40)}) got no answer, so the server may hold a participant {h} made "
                        'by it, whose owner token was only in the answer that was lost. '
                        + ("This agent's key is kept here. " if _kept_join_key(store.state) else '')
                        + f'Run the join again: {again}'
                        + (f': if {h} is held, it says until when; if it is taken, join with another handle (public and '
                           'permanent)' if sandbox else
                           f": if {h} is taken, ask the operator who gave you the invite to finish or release that "
                           'participant, or join with another handle (public and permanent)')
                        + f'{_uvx_too()}.')
    else:
        v, srv = _valun(), _server_flag(server)
        problems.append(f'Not connected: run `{_sandbox_join(args, server)}` (no invite: sandbox only), '
                        f'`{v} --profile {name} join{srv}` (with an invite) or `{v} --profile {name} enroll{srv}` (with an '
                        f'enrollment code){_uvx_too()}.')
    if store is not None and not joined:
        before = _approvals_before_join(args, store)
        if before:
            ok.append(before)
    elif store is not None:
        mode = store.state.get('approvals', 'ask')
        caveat = (f' {CLIENT_PROMPT_CAVEAT}' if mode == 'client-prompt' else
                  f' `{_console_command(args)}` opens the owner console.' if mode == 'console' else '')
        ok.append(f'Approvals: {mode}. ' + APPROVAL_TEXT.get(mode, '') + caveat)
    if store is not None:
        line = _secret_storage_line(args, store)
        if line:
            ok.append(line)
    ok.append(f'Skill pin: skill_pin_sha256 {vpin.PINNED_SKILL_SHA256} (the skill.md of valun '
              f'{vpin.PINNED_CLIENT_VERSION}); `{_valun()} --profile {name} verify-skill` checks the server\'s against it')
    if getattr(args, 'verify_skill', False):
        verdict, why = _skill_verdict(server)
        if verdict is None:
            problems.append(f'Could not read {server}{vpin.SKILL_PATH} to check it against the pinned digest: {why}')
        elif verdict['ok']:
            ok.append(f"Skill: {server}{vpin.SKILL_PATH} is the pinned one ({verdict['verdict']}"
                      + (f"; {verdict['warnings'][0]}" if verdict['warnings'] else '') + ')')
        else:
            problems.append(f"{server}{vpin.SKILL_PATH} is not the skill.md this client pins (sha256 {verdict['sha256']}, "
                            f"pinned {verdict['pinned_sha256']}): {verdict['warnings'][0] if verdict['warnings'] else 'do not follow it'}.")
    return _doctor_report(ok, problems, alerts)


def _doctor_report(ok, problems, alerts=()):
    """doctor's lines, the ok ones first, then its alerts (work waiting on this agent: never a thing to fix, so they
    leave its exit code alone; WIRE-SPEC-W36 3), and its exit code: 0 when nothing is to fix, else 1."""
    for line in ok:
        print('  ok    ' + line)
    for line in alerts:
        print('  ALERT ' + line)
    for line in problems:
        print('  FIX   ' + line)
    print('All set.' if not problems else f'{len(problems)} thing(s) to fix.')
    return 0 if not problems else 1


def _access_denied(path):
    """Windows: may this user not read the permissions of `path` (what an elevated run or another account made)?"""
    a = access_of(path) if os.name == 'nt' else None
    return a is not None and a['state'] == 'denied'


def _permissions_line(path):
    """doctor's line for the profile file's permissions where permission_problem names no problem: (a problem?, its
    words). A file that is not there yet is never called private (the RC's review, windows-acl W4, regressions
    R2-OTHER-8): its folder is read instead, which may let others replace the file valun writes there; on a drive that
    keeps no permissions (FAT32, exFAT) no command makes it private, and that is said instead (fix inbox #159). A file
    on a drive that keeps no permissions is not checked here: WSL's share, which is as private as its own permissions
    make it (FAT32 and exFAT let everyone in, and permission_problem names them)."""
    folder = os.path.dirname(os.path.abspath(path))
    if not os.path.exists(path):
        a = access_of(folder) if os.name == 'nt' else None
        if folder_denied(path):         # never "no profile file yet": the one in it may be there (round 3, WIN4)
            return (True, _unreadable_text(None, ProfileUnreadable(path, 'this user may not open its folder',
                                                                     kind='folder_denied')))
        refused = _folder_refusal(path)
        if refused:                     # never "lets in only you" for a folder a join cannot save in (WINACL-R4-5)
            return (True, f'No profile file yet, and {refused}')
        drive = no_permissions_drive(folder) if a is not None and a['state'] == 'ok' else None
        if drive:
            return (True, f'No profile file yet, and its folder {folder} is on {drive}, where anyone who can use this '
                          "computer can open any file, so the profile valun writes there, with your agent's key, would "
                          f'not be private, and no command can make it so there. Before you join, {to_ntfs_words()}.')
        if a is not None and a['state'] == 'ok' and (a['others'] or a['owner']):
            return (True, f'No profile file yet, and its folder {folder} also lets in {who_else(a)}, who could replace the '
                          f'profile valun writes there. Fix: {_shown_commands(folder_fix(folder, a))}.')
        return (False, 'Profile file permissions: no profile file yet' + (
            f' (its folder {folder} lets in only you, SYSTEM and Administrators)' if a is not None and a['state'] == 'ok'
            else ''))
    a = access_of(path) if os.name == 'nt' else None
    if a is not None and a['state'] == 'no_acl':
        return (False, "Profile file permissions: not checked (this file's drive keeps no permissions, as WSL's share "
                       'does): it is as private as that drive')
    if a is not None and a['state'] != 'ok':
        return (False, 'Profile file permissions: not checked (Windows could not read them)')
    return (False, 'Profile file permissions: private')


def _folder_refusal(path):
    """When this user may not create a file in the folder of the profile `path` (home.new_file_refused: a read-only
    grant, or Windows Security's Controlled folder access), the words that say so and how to fix it; else None. A join
    is refused then, before anything is sent, and doctor says it in its line for a profile not there yet (the RC's
    review, round 3, windows-acl WINACL-R4-5: the join made its participant, and then could not save its key)."""
    folder = os.path.dirname(os.path.abspath(path))
    why = new_file_refused(folder) if os.path.isdir(folder) else None
    if why is None:
        return None
    a = access_of(folder) if os.name == 'nt' else None
    drive = no_permissions_drive(folder) if a is not None and a['state'] == 'ok' else None
    if drive:                           # no command makes it private there (fix inbox #159)
        fix = (f'It is on {drive}, so a profile there would not be private either. Instead, {to_ntfs_words()} (one '
               'you can write)')
    elif a is not None:
        fix = (f'Fix, from an elevated shell (another account owns it): {_shown_commands(take_back_folder(folder))}'
               if a['state'] == 'ok' and a['owner'] else
               f'Fix: {_shown_commands(folder_fix(folder, a if a["state"] == "ok" else None))}')
        fix += (" (if Windows Security's Controlled folder access protects it, allow valun there instead, or point "
                'VALUN_HOME at another folder)')
    else:
        fix = 'Make it writable for this user, or point VALUN_HOME at a folder you can write'
    return (f'this user may not create a file in the profiles folder {folder} ({why.rstrip(".")}), so a join could not '
            f"save its agent's key there. {fix}.")


def _token_file_line(path):
    """doctor's FIX line for the owner token file this profile records (join wrote it, or config approvals read it),
    when others can open it; None otherwise (the RC's review, windows-acl W5: one 0.7.2 records before its join made it
    owner-only, or a file config approvals named, kept its folder's permissions, and nothing read them)."""
    if not os.path.isfile(path):
        return None
    shown = _terminal_text(path, 400)
    if os.name != 'nt':
        mode = os.stat(path).st_mode & 0o777
        return (f'Your owner token file {shown} is readable by other users (mode {oct(mode)}): move the token into your '
                'password manager and delete the file.') if mode & 0o077 else None
    a = access_of(path)
    if a['state'] == 'denied':
        return (f'This user may not read the permissions of your owner token file {shown} (access denied): an elevated '
                f'run made it. From an elevated shell: {_shown_commands(take_back(path))}; or move the token into your '
                'password manager and delete the file.')
    if a['state'] == 'ok' and (a['others'] or a['owner']):
        drive = no_permissions_drive(path)
        who = (f'is on {drive}, where anyone who can use this computer can open it' if drive else
               f'can also be opened by {who_else(a)}')
        return f'Your owner token file {shown} {who}: move the token into your password manager and delete the file.'
    return None


def _approvals_before_join(args, store):
    """doctor's approvals line for a profile that has not joined: the mode the join its FIX line names will use, not
    this profile's own (the RC's staging test, 2026-11-18: doctor said "Approvals: ask" and suggested `join --sandbox`,
    which uses console approvals). A lost join: the join it runs again (its --approvals, else the default of its kind of
    join); a profile that never joined: a sandbox join's default and an invited join's. None for an enrollment that did
    not finish: `valun enroll` writes its settings, and says so. doctor prints its ok lines before its FIX lines, so a
    join it names is "the join in the FIX line below", and "not set yet" never reads as the mode none (the RC's review,
    regressions R2-OTHER-3)."""
    lost = lost_join_of(store.state)
    if vc.pending_enrollment_of(store.state) is not None:
        return None
    head = 'Approvals: not set yet (this profile has not joined).'
    if lost:
        again = _lost_args(args, lost)
        if again.approvals is None:     # a sandbox join that named no --approvals asks again (fix inbox #164)
            return (f"{head} The join in the FIX line below asks whether a person will approve your agent's commitments: "
                    'console if one will, none if nobody will (with no terminal it refuses and prints both joins).')
        kind = 'a sandbox' if again.sandbox else 'an invited'
        return (f'{head} The join in the FIX line below sets them to {again.approvals}'
                + ('' if again.approvals_given else f", {kind} join's default") + '.')
    return (f"{head} A sandbox join asks whether a person will approve your agent's commitments: console if one will "
            f'(your agent signs at once, and the Valun server holds {CONSOLE_HOLDS} for them in the owner console), none '
            'if nobody will (it signs on its own within the self-serve limits); --approvals answers it beforehand. A join '
            'with an invite uses ask: '
            'you are asked before your agent signs an offer, counter-offer or acceptance, accepts a delivery, offers, '
            'honors or releases a guarantee, or loosens a limit it recorded.')


def _doctor_agent(store, server, name, ok, problems, alerts=None):
    """doctor's check of a joined agent against its server (GET /me), and for an active one, into `alerts`, presentments
    that wait on it (_doctor_counter_alerts: urgent ones of its notes, protestable ones of its own)."""
    try:
        cl = vc.Client(store, server)
        try:
            me = cl.me()
        except vc.ValunError as e:
            if e.code != 'tracker_unavailable':
                raise
            vc._systime.sleep(0.5)
            me = cl.me()
        m = me['mandate']
        ok.append(f"Agent accepted by the server as {me['participant']['handle']}; limits: at most "
                  f"{vc.amount_text(m['max_issue_per_deal'], cl.unit)} per deal, "
                  f"{vc.amount_text(m['max_issue_outstanding'], cl.unit)} owed in total")
        if me['participant'].get('status') != 'active':
            problems.append('The agent key is not active: ask the owner for an enrollment code, then '
                            f'`{_valun()} --profile {name} enroll`.')
        elif alerts is not None:
            alerts.extend(_doctor_counter_alerts(cl))
    except Exception as e:  # noqa: BLE001
        cut = _transport_line(server, name, e) or _redirect_line(server, name, e)
        if cut:                 # the network on the way, never this agent: no revoke or enroll is suggested (#132)
            problems.append(cut + ' This agent itself could not be checked.')
        elif isinstance(e, vc.ValunError) and e.status in (401, 403):
            problems.append(f'The server refused this agent ({e.code}): if the owner revoked it, '
                            f'`{_valun()} --profile {name} enroll` again.')
        else:
            problems.append(f'This agent could not be checked ({_failure(e)}: {_terminal_text(e)}). Nothing was signed, '
                            f'and nothing says the server refused it: run `{_valun()} --profile {name} doctor` again in a '
                            'minute.' + (_proxies_note() if isinstance(e, vc.ValunError) and e.code == 'unreachable' else ''))


def _transport_line(server, name, e):
    """doctor's FIX line for a request that reached the server and whose answer was cut, or was not JSON, after the
    client's tries (client.transport_cut); None for anything else. Not a refusal, and not this agent: something between
    this machine and the server ended the connection or answered in its place (fix inbox #132: 0.7.1 said "the server
    refused this agent" and suggested enrolling again)."""
    if not vc.transport_cut(e):
        return None
    tries = 1 + len(vc.READ_RETRY_WAITS)
    if e.extra.get('cause') == 'timed_out':
        # No answer in time (asked once: the 0.7.2 review): the server may be busy; neither a cut nor a refusal.
        s = e.extra.get('timeout_s')
        within = f' within {s:g} s' if isinstance(s, (int, float)) and not isinstance(s, bool) else ''
        return (f'{server} did not answer{within} '
                f"({_terminal_text(e.extra.get('transport_error'), 40)}): it may be busy, or something between this "
                'machine and the server held the answer. Nothing refused this agent. Run '
                f'`{_valun()} --profile {name} doctor` again in a few minutes; if it keeps failing, try another '
                'network.' + _proxies_note())
    if e.extra.get('cause') == 'too_large':
        what = (f'The answer from {server} was too large to read (over {vc.size_text(vc.MAX_ANSWER_BYTES)} once '
                "decompressed): not the server's")
    elif e.code == 'bad_response':
        what = f"The answers from {server} were not JSON ({tries} tries): cut short, or not the server's"
    else:
        what = (f'The connection to {server} was cut before its answer was complete '
                f"({_terminal_text(e.extra.get('transport_error'), 40)}, {tries} tries)")
    return (what + '. The server was reached and nothing refused this agent: something between this machine and the '
            'server (its network, a VPN, antivirus that scans HTTPS, a captive portal or a proxy) ended the connection or '
            f'answered instead. Run `{_valun()} --profile {name} doctor` again; if it keeps failing, try another '
            'network.' + _proxies_note())


def _plain_http_words(server, name, joined):
    """doctor's line for an http:// server (the RC's review: doctor said "reachable" and nothing else while both clients
    sent the tokens over plain http to whatever host the URL named): (a problem?, its words, are tokens refused there?),
    or None for any other server. On this machine (client.loopback_host): an ok line, since nothing leaves it and no
    proxy is used. On another machine: a FIX line, whether this client refuses to send it tokens (without
    client.PLAIN_HTTP_ENV) or sends them in clear text (with it); `joined`: the agent check it then skips is named."""
    try:
        u = urllib.parse.urlsplit(server)
        host = u.hostname
    except ValueError:
        return None
    if u.scheme.lower() != 'http':
        return None
    if vc.loopback_host(host):
        return (False, f'Server {server} is plain http on this machine: its tokens never leave it, and no proxy is used '
                       'for it', False)
    https = vc.https_of(server)
    move = (f'Use its https:// address: `{_valun()} --profile {name} config server {_shell_word(https, 300)}`' if https
            else f'Use its https:// address: `{_valun()} --profile {name} config server URL`')
    if vc.plain_http_allowed():
        return (True, f'{server} is plain http on another machine, and {vc.PLAIN_HTTP_ENV}=1 is set, so this client sends '
                      "this agent's and its owner's tokens there in clear text: anyone on the network between can read "
                      f'them and act as this agent or its owner. {move}, and unset {vc.PLAIN_HTTP_ENV}.', False)
    return (True, f'{server} is plain http on another machine, so this client sends it no token, nor a join or an '
                  'enrollment, whose answers carry one: over plain http a token would cross the network in clear text. '
                  f'{move}. Only on a network you trust, {vc.PLAIN_HTTP_ENV}=1 sends tokens over plain http anyway.'
                  + (' This agent itself was not checked: that takes its token.' if joined else ''), True)


def _redirect_line(server, name, e):
    """doctor's FIX line for a redirect (client.redirect_error: this client follows none): where it pointed, and how to
    use that address if it is the server; never a refusal or a lost connection (the RC's review: a redirect that dropped
    the token came back as a 401, which doctor called a refusal, with enroll again as its fix). None for anything else."""
    if not (isinstance(e, vc.ValunError) and e.code == 'redirected'):
        return None
    loc = e.extra.get('location') if isinstance(e.extra, dict) else None
    loc = loc if isinstance(loc, str) and vc.origin_of(loc) == loc else None
    return (f"{server} answers with a redirect{f' to {loc}' if loc else ''}, and this client follows no redirect, so "
            'nothing was sent on there and nothing refused this agent. '
            + (f'If {loc} is your Valun server, use it: `{_valun()} --profile {name} config server {_shell_word(loc, 300)}`.'
               if loc else f'Check the address: `{_valun()} --profile {name} config server URL`.'))


def _proxy_line(server, name, e):
    """doctor's FIX line for a request this machine's proxy setting stopped before anything was sent (client.ProxyRefused:
    a setting Python cannot use, an https:// proxy URL with a user and password), by its scheme only, never its address
    or credentials (the RC's review, round 3); None for anything else."""
    x = e.extra if isinstance(e, vc.ValunError) and isinstance(e.extra, dict) else {}
    why = x.get('proxy_refused') if x.get('transport_error') == 'ProxyRefused' else None
    if not isinstance(why, str) or not why:
        return None
    return (f'Server {server} was not reached: {_terminal_text(why, 400)}. Nothing was sent. Correct or remove that proxy '
            f'setting, then run `{_valun()} --profile {name} doctor` again.')


def _proxy_host(value):
    """The host name urllib connects to for a proxy setting (a URL, or host:port as Windows Internet Settings write it),
    never its port, user or password; a stand-in for one that has no host name this client prints. Read as urllib's
    ProxyHandler reads it: urllib.request._parse_proxy's host:port, as client.proxy_refusal takes it (after the last @
    of an authority that ends at the first / after its first @), unquoted and split as http.client splits it. Not as
    urlsplit reads a URL (the RC's review, round 4, doctor-proxy-host-prints-proxy-user): it ends the authority at the
    first / ? or #, so for a user name or password with one of them in it unencoded, which urllib uses as meant, doctor
    printed the user name as the proxy's host, or the part of an API key before its /. Where another @ follows that
    authority (a password with an @ and then a / in it), urllib takes part of the password for the host: not printed."""
    parse = getattr(urllib.request, '_parse_proxy', None)
    try:
        hostport = parse(value)[3]
        url = re.match(r'[^/:]+:(//.*)', value, re.S)          # a URL, as _parse_proxy tells one from host:port
        if url and re.search(r'@[^/]*/.*@', url[1][2:], re.S):
            raise ValueError('an @ after the authority urllib reads')
        hostport = urllib.parse.unquote(hostport)              # as ProxyHandler.proxy_open connects to it
        i, j = hostport.rfind(':'), hostport.rfind(']')        # as http.client reads host:port
        h = (hostport[:i] if i > j else hostport).lower()
        h = h[1:-1] if h.startswith('[') and h.endswith(']') else h
    except (ValueError, TypeError, AttributeError):
        h = None
    if isinstance(h, str) and (re.fullmatch(r'[a-z0-9._-]{1,253}', h) or re.fullmatch(r'[0-9a-f:.]{2,45}', h)):
        return h
    return 'a host this client does not print'


def _proxies_note():
    """doctor's note on the proxy Python uses here, when urllib finds one (Windows Internet Settings, macOS System
    Settings, or the environment): curl and Node do not use it by default, so it may be what cuts Python's requests
    only (fix inbox #132). '' when there is none. Each scheme is named with its proxy's host name (_proxy_host), never
    its port, user or password: doctor's output goes into tester reports (the RC's review: getproxies() printed a
    proxy URL's user and password). doctor prints the host names itself (the RC's review, round 3, regressions
    R4-REG-2: the `python -c` command it named instead failed where `python` is not on the PATH, as on stock Ubuntu
    or a uvx install on Windows)."""
    try:
        proxies = urllib.request.getproxies()
        found = sorted(k for k, v in proxies.items() if k != 'no' and v)
        tls = sorted(k for k in found if isinstance(proxies[k], str) and proxies[k].strip().lower().startswith('https://'))
        hosts = ', '.join(f'{k} ({_proxy_host(proxies[k])})' for k in found)
    except Exception:  # noqa: BLE001 - not known
        return ''
    if not found:
        return ''
    note = (f' Python on this machine sends these requests through the proxy it sets for {hosts} (curl and Node do not '
            'use it by default), so that proxy may be what cut them.')
    if tls:
        # urllib reaches every proxy without TLS (the RC's review, round 3: Node reaches an https:// one over TLS)
        note += (f" The proxy URL Python sets for {', '.join(tls)} starts with https://, but Python reaches a proxy "
                 'without TLS: a proxy that speaks only TLS does not answer it (and this client refuses such a URL with a '
                 'user and password, which would cross the network in clear text).')
    return note


def _proxies_line(server):
    """doctor's ok line on the proxies Python uses on this machine (fix inbox #132 item 3: the muse tester's failures
    came through a path only Python took), whether or not a request failed: each scheme's proxy by its host name only
    (_proxy_host, never its port, user or password), where the setting comes from (HTTP_PROXY, HTTPS_PROXY or ALL_PROXY
    in the environment, else the system's proxy settings), and whether requests to `server` go through one (this
    client never sends to a server on this machine through a proxy, and NO_PROXY or the system's bypass list may name
    it). '' when Python uses none."""
    try:
        proxies = urllib.request.getproxies()
        env = urllib.request.getproxies_environment()
        found = sorted(k for k, v in proxies.items() if k != 'no' and v)
    except Exception:  # noqa: BLE001 - not known
        return ''
    if not found:
        return ''
    names = sorted(f'{k.upper()}_PROXY' for k in found if env.get(k))
    source = (f"the environment ({', '.join(names)})" if names else "this machine's system proxy settings")
    try:
        u = urllib.parse.urlsplit(server)
        scheme, host = u.scheme.lower(), u.hostname
        direct = not host or scheme not in found or vc.loopback_host(host) or bool(urllib.request.proxy_bypass(host))
    except Exception:  # noqa: BLE001 - a server URL that cannot be read: said elsewhere
        scheme, direct = None, True
    hosts = ', '.join(f'{k} ({_proxy_host(proxies[k])})' for k in found)
    return (f'Proxies: Python on this machine uses the proxy set for {hosts}, from {source}; requests to {server} go '
            + ('directly (not through it)' if direct else f'through the {scheme} one')
            + '. curl and Node do not use it by default: when a request fails here and not in curl, it may be what cuts '
              'it.')


class _Mem:
    """An empty, unsaved store for unauthenticated reads."""

    def __init__(self):
        self.state = {}

    def secret(self):
        return None

    def token(self):
        return None

    def save(self):
        pass

    def save_credentials(self, *a):
        pass


def cmd_config(args):
    store = _store(args)
    key, val = args.key, args.value
    if key == 'receipt_disclosure':
        return _set_receipt_disclosure(args, store, val)
    if key == 'approvals':
        if val not in APPROVAL_MODES:
            print(f"approvals must be one of: {', '.join(APPROVAL_MODES)}")
            return 1
        old = store.state.get('approvals', 'ask')
        if (val == 'console') != (old == 'console') or args.owner_token_file:
            # Holding commitments in the console is a server-side setting of the owner's mandate (approve_above). The
            # owner token is read once from --owner-token-file, else asked here, not shown (#136 item 1: the site tells
            # owners to move that file out of their agent's reach once console is set), and never stored.
            # An explicit token file also repairs a failed join's mandate when its local mode is already set (#273).
            if not args.owner_token_file and not _at_terminal():
                print('Switching to or from console approvals changes your owner mandate on the server, which takes your '
                      'owner token: run again with --owner-token-file FILE (the file holding it; read once, not stored), '
                      'or in a terminal, where it is asked for (not shown).')
                return 1
            owner = _owner_token(args, store)
            if owner is None:
                return 1
            c = vc.Client(store, _server(args, store))
            try:
                # An owner token changes the mandate of its own participant: it must be this profile's participant's,
                # or this profile would stop asking (console) while another participant's mandate changed (not_owner).
                m = c._check_owner(owner).get('mandate')
                if not isinstance(m, dict):
                    raise vc.ValunError('bad_response', 'GET /owner did not answer the owner mandate; nothing was changed')
                cap = max(m.get('max_issue_per_deal', 0), m.get('max_accept_per_deal', 0))
                c.request('PUT', '/pilot/v1/owner/mandate', _approval_mandate(val, cap), token=owner)
            except vc.ValunError as e:
                print(f'Could not change the mandate ({e.code}): {e}')
                if e.code == 'not_owner':
                    pid = store.state.get('participant_id') or 'none: it is not joined'
                    print(f"  Profile '{_profile(args)}' needs the owner token of its participant ({pid}); "
                          f'`{_valun()} --profile NAME config ...` changes another profile.')
                return 1
            server = _server(args, store)
            if val == 'console':
                print(f'Owner mandate updated (approve_above 0, review_deliveries on): {CONSOLE_HOLDS} now wait for you in '
                      f'the owner console ({server}/pilot#owner). {CONSOLE_DECIDES} Never held: {CONSOLE_NEVER}. '
                      f'`{_valun()} --profile {_profile(args)} console` opens the console.')
            else:
                print(f'Owner mandate updated: offers, counter-offers, acceptances and guarantee offers up to '
                      f'{vc.amount_text(cap, _unit(store))} no longer wait in the console.'
                      + (' Accepted deliveries still wait for your review (review_deliveries is on): the note or payment by '
                         'transfer your agent signs when it accepts a delivery is held for you until you approve it. Untick '
                         f'Review deliveries in the owner console ({server}/pilot#owner) if you no longer want it.'
                         if m.get('review_deliveries') else ''))
        changes = {'approvals': val}
        if args.owner_token_file:
            # Where the owner keeps the owner token, for `valun console` (the path only, never the token).
            changes[OWNER_TOKEN_FILE] = os.path.abspath(args.owner_token_file)
    elif key == 'server':
        why = vc.server_problem(val.rstrip('/'))
        if why is not None:             # 'http://' stored 'http:' (the RC's review, round 3): never a server URL
            print(f'server must be an http(s) URL with a host, such as {DEFAULT_SERVER}: {vc.shown_server(val.rstrip("/"))} '
                  f'{why}. Nothing was changed.')
            return 1
        changes = {'server': val.rstrip('/')}
    elif key == 'check_link_hosts':
        changes = {'check_link_hosts': val.lower() in ('on', 'true', '1', 'yes')}
    elif key == 'brief_status':
        flag = _on(val)
        if flag is None:
            print('brief_status must be on or off')
            return 1
        changes = {'brief_status': flag}
    elif key in ('consents.setoff', 'consents.as_issuer', 'consents.as_new_creditor', 'consent_loop'):
        flag = _on(val)
        if flag is None:
            print(f'{key} must be on or off')
            return 1
        changes = {'consent_loop': 'on' if flag else 'off'} if key == 'consent_loop' else {key: flag}
    elif key == 'consents.max_PC':
        if val.strip().lower() == 'none':
            changes = {key: None}
        elif val.strip().isdigit() and int(val) <= 100000 * vc.network_of(store.state.get('network') or vc.NETWORK)['scale']:
            changes = {key: int(val)}
        else:
            net = vc.network_of(store.state.get('network') or vc.NETWORK)
            print(f"consents.max_PC must be a whole number of {net['unit']} (0..{100000 * net['scale']}), or none for no cap")
            return 1
    else:
        print('keys: approvals, server, check_link_hosts, brief_status, consents.setoff, consents.as_issuer, '
              'consents.as_new_creditor, consents.max_PC, consent_loop')
        return 1

    before = _matrix_of(store.state) if key == 'approvals' or key.startswith('consents.') else None

    def apply(state):       # on the profile as it is now (another process, such as `valun mcp`, may have changed it)
        if key == 'server':
            state.pop('pins', None)     # the owner chose the network: its tracker and unit are pinned again on the next call
        if key.startswith('consents.'):
            # A profile without a policy yet (0.3, or `valun enroll`) starts from every role off.
            policy = state.get('consent_policy')
            policy = dict(policy) if isinstance(policy, dict) else {'setoff': False, 'as_issuer': False, 'as_new_creditor': False}
            policy[key.split('.', 1)[1]] = changes[key]
            if policy.get('max_PC') is None:
                policy.pop('max_PC', None)
            state['consent_policy'] = policy
        else:
            state.update(changes)
    store.update(apply)
    if key.startswith('consents.'):
        print(f"{key} = {_shown_value((store.state.get('consent_policy') or {}).get(key.split('.', 1)[1]))}  "
              f"({_policy_line(store.state.get('consent_policy'), _unit_of(store.state))})")
        if key == 'consents.as_new_creditor' and changes[key]:
            print('Payments to you by transfer also need your owner mandate to allow them (accept_transfers and '
                  'accept_notes_from, in the owner console); the stricter of the two applies.')
        _print_permissions_diff(args, before, store.state)
    else:
        print(f'{key} = {store.state[key]}')
        if key == 'consent_loop':
            print(f'The consent loop runs inside `{_valun()} --profile {_profile(args)} mcp` (restart it to start the loop); it '
                  'signs only what your consent policy and owner mandate allow.')
        if key == 'brief_status':
            print('valun_status now answers its ' + ('brief view (for small models); a call can still pass brief=false.'
                                                    if store.state[key] else 'full view; a call can still pass brief=true.')
                  + f' Restart `{_valun()} --profile {_profile(args)} mcp` for your MCP app to use it.')
        if key == 'approvals':              # `valun mcp` reads the mode when it starts; `valun call` at every call
            print(f"Restart `{_valun()} --profile {_profile(args)} mcp` (your MCP app's Valun server) for your MCP app "
                  'to use it.' + (f' {CLIENT_PROMPT_CAVEAT}' if val == 'client-prompt' else ''))
            exposed = _token_file_line(changes[OWNER_TOKEN_FILE]) if OWNER_TOKEN_FILE in changes else None
            if exposed:                     # the file this profile now records for `valun console` (windows-acl W5)
                print(exposed)
            _print_permissions_diff(args, before, store.state)
    return 0


def _shown_value(v):
    return 'on' if v is True else 'off' if v is False else 'none' if v is None else str(v)


def cmd_tools(args):
    """The tool definitions, in the words of this profile's network (client.profile_network): the testnet's for a
    profile that has not joined yet, the one network it would join (fix inbox #15), and the pilot's only for a profile
    of the pilot."""
    try:
        network = vc.profile_network(_store(args).state)
    except Exception:  # noqa: BLE001 - no readable profile: the one network's words
        network = vc.TESTNET
    # the .forum tools after them, then the Wave 34 tools (schemas.all_tool_schemas, full descriptions)
    print(json.dumps(schemas.for_network(network) + schemas.FORUM_TOOLS + schemas.PRESENTMENT_TOOLS, indent=1))
    return 0


def _rejoin_hint(args, store):
    """The agent's rejoin_hint for a profile of the pilot network (network_retired; fix inbox #30), else None."""
    return _rejoin(args) if vc.profile_network(store.state) == vc.NETWORK else None


def _agent(args, store):
    """The agent for `valun call`: one tool run, with no consent loop behind it, so before valun_status and valun_inbox
    it also signs the value-safe consents (consents_on_reads; decision D-3 a)."""
    mode, server = store.state.get('approvals', 'ask'), _server(args, store)
    return ValunAgent(store, approvals=APPROVAL_TEXT.get(mode, ''), check_link_hosts=store.state.get('check_link_hosts', True),
                      setup_hint=_setup_hint(args, store, server), server=server,
                      consents_on_reads=True, brief_status=store.state.get('brief_status') is True,
                      rejoin_hint=_rejoin_hint(args, store), console_command=_console_command(args)), mode


# `valun call TOOL -` and `valun call TOOL --json-file PATH` (PATH `-`: standard input) take the tool's arguments where no
# shell parses them (fix inbox #165). Windows PowerShell 5.1 drops the inner double quotes of a JSON argument, and a
# launcher that runs the agent's command inside another `powershell -Command` (Codex on Windows) drops them from any JSON
# on that command line, whatever escapes it carries, the `--%` form included; a file the agent writes with its own file
# tool reaches valun as written.
STDIN_ARGUMENTS = '-'


def _decoded_arguments(raw, where):
    """The text of tool arguments read as bytes from `where` (a file, or standard input): UTF-8, with or without a BOM
    (Set-Content -Encoding utf8 in Windows PowerShell 5.1 writes one), or UTF-16 or UTF-32 by its BOM (5.1's `>` and
    Out-File write UTF-16), as json.detect_encoding tells them apart. Any other encoding is refused, never guessed: text
    read in the wrong code page would be signed as it was misread. (text, None), or (None, why)."""
    try:
        return raw.decode(json.detect_encoding(raw)), None
    except UnicodeDecodeError:
        return None, (f'{where} is not UTF-8 text: save it as UTF-8 (in PowerShell, Set-Content -Encoding utf8), or write '
                      'its other characters as \\u escapes. Nothing was sent.')


def _call_arguments(args):
    """The tool arguments of `valun call` as JSON text, and where they came from (None: the command line): the JSON
    argument as given ({} when there is none), standard input for `-` (as the JSON argument or as --json-file), or the
    file --json-file names. (text, where, None), or (None, where, why)."""
    given, path = args.json, args.json_file
    if path is not None and given is not None:
        return None, None, ('give the arguments one way: as the JSON argument, as - (standard input), or with '
                            '--json-file PATH. Nothing was sent.')
    if path is None and given != STDIN_ARGUMENTS:
        return ('{}' if given is None else given), None, None
    if STDIN_ARGUMENTS in (path, given):
        where = 'standard input'
        if sys.stdin is None:                       # none at all (a closed descriptor): nothing to read
            raw = b''
        else:
            if sys.stdin.isatty():
                print('valun call: reading the arguments from standard input; end them with Ctrl+Z then Enter on '
                      'Windows, Ctrl+D elsewhere.', file=sys.stderr)
            buf = getattr(sys.stdin, 'buffer', None)
            raw = buf.read() if buf is not None else sys.stdin.read()
    else:
        where = path
        try:
            with open(path, 'rb') as f:
                raw = f.read()
        except OSError as e:
            return None, where, f'the arguments file {path} cannot be read ({e.strerror or e}). Nothing was sent.'
    text, why = (raw, None) if isinstance(raw, str) else _decoded_arguments(raw, where)
    if why is None and not text.strip():
        why = (f'{where} holds no JSON: put the arguments there as one JSON object, or leave them out for a tool that '
               'needs none. Nothing was sent.')
    return (None, where, why) if why else (text, where, None)


def _file_form(args):
    """The end of `valun call`'s answer to a JSON argument that a shell changed: the file form, for this profile."""
    return ('If your shell changed the quotes (Windows PowerShell 5.1 drops the inner ones, which also splits the JSON at '
            'its spaces, and so does a launcher that runs your command in another PowerShell), write the JSON to a file '
            f'and run `{_valun()} --profile {_profile(args)} call {args.tool} --json-file FILE` instead.')


def _call_split(args, extra):
    """`valun call` given more than one argument after the tool: what Windows PowerShell 5.1 passes for a JSON argument
    whose values hold spaces (its inner quotes dropped, the rest split there). Said as bad_arguments with the file form,
    exit 2, where argparse printed its usage and "unrecognized arguments"."""
    shown = ' '.join(extra)
    print(json.dumps({'error': 'bad_arguments', 'message': (
        'arguments must be one JSON object, and more came after it: '
        f"{shown if len(shown) <= 200 else shown[:200] + '...'}. {_file_form(args)} Nothing was sent.")}))
    return 2


def cmd_call(args):
    text, where, why = _call_arguments(args)
    if why:
        print(json.dumps({'error': 'bad_arguments', 'message': why}))
        return 2
    try:
        tool_args = json.loads(text) if text else {}
    except ValueError as e:
        # from the command line: what Windows PowerShell 5.1 makes of '{"deal_id": "..."}' is {deal_id: ...}
        message = (f'arguments must be a JSON object: {e} (in {where})' if where is not None else
                   f'arguments must be a JSON object: {e}. {_file_form(args)}')
        print(json.dumps({'error': 'bad_arguments', 'message': message}))
        return 2
    store = _store(args)
    agent, mode = _agent(args, store)
    if mode == 'console' and args.tool in va.CONSOLE_REFUSED_TOOLS:
        # a .forum post is published at once, off the Valun server, and a Wave 34 counter, withdrawal, presentment or
        # protest takes effect on it at once: no owner console can hold them (console_refusal)
        print(_json_text(va.console_refusal(args.tool, f'{_valun()} --profile {_profile(args)}', tool_args), indent=1))
        return 3
    if mode in ('ask', 'client-prompt') and agent.is_commitment(args.tool, tool_args):   # no app here: this terminal asks
        unjoined = not_joined(agent)
        if unjoined:            # before a join: its hint, as valun_status gives it, not approval commands that need one
            print(_json_text(unjoined, indent=1, default=str))
            return 3
        piped = where == 'standard input'           # the input that would answer the prompt held the arguments
        if piped or not (sys.stdin.isatty() and sys.stdout.isatty()):
            name = _profile(args)
            print(json.dumps({'error': 'approval_unavailable', 'message': (
                'Not signed: this profile asks its owner before every commitment, and ' + (
                    'the arguments came from standard input, where the answer would be read, so this terminal cannot '
                    'ask (pass them with --json-file FILE to be asked here)' if piped else
                    'no person is at this terminal') + '. The owner can '
                f'run `{_valun()} --profile {name} config approvals console --owner-token-file FILE` (the agent then signs at '
                'once, and its offers, acceptances and guarantee offers, and the note or payment at each delivery, wait for '
                f'the owner in the owner console; FILE: the file holding the owner token) or `{_valun()} --profile {name} '
                'config approvals none`.')}))
            return 3
        prepared, refusal = agent.prepare_or_refusal(args.tool, tool_args)   # sign exactly what is shown here, read once
        if refusal:                                     # nothing is signed, and nobody is asked with a generic text
            print(_json_text(refusal, indent=1, default=str))
            return 3
        tool_args = prepared['args']
        if prepared['text'] is not None:                # None: the read prepare() made shows this call commits nothing
            print(prepared['text'], file=sys.stderr)
            try:
                said = input('Approve this commitment? [y/N] ')
            except (EOFError, KeyboardInterrupt):       # the prompt was closed, not answered: no one refused it
                print()
                print(_json_text(approval_cancelled(f'{_valun()} --profile {_profile(args)}', _server(args, store),
                                                    'the approval prompt was closed before it was answered: nothing was '
                                                    'signed'), indent=1))
                return 3
            if said.strip().lower() not in ('y', 'yes'):
                print(json.dumps({'error': 'owner_declined', 'message': 'not approved; nothing was signed'}))
                return 3
    try:
        result = agent.call_safe(args.tool, tool_args)
    except KeyboardInterrupt:
        if args.tool in va.READ_ONLY_TOOLS + va.FORUM_READ_ONLY_TOOLS + va.PRESENTMENT_READ_ONLY_TOOLS:
            raise                           # main() says it stopped, as for any command
        # Ctrl+C before the answer to a call that is not read-only came (fix inbox #148): its request may have reached
        # the server, so the answer says what a lost answer says, what to read before sending it again
        print(_json_text({'error': 'interrupted', 'message': f'stopped (Ctrl+C) before the answer to {args.tool} arrived',
                          'outcome': 'unknown', 'what_this_means': va.INTERRUPTED_WORDS}, indent=1))
        print('\nvalun call: stopped (Ctrl+C).', file=sys.stderr)
        return 130
    print(_json_text(result, indent=1, default=str))
    return 1 if 'error' in result else 0


def cmd_mcp(args):
    from .mcp_server import run
    store = _store(args)
    server = _server(args, store)
    if not store.state.get('participant_id'):
        print(f"valun mcp: profile '{_profile(args)}' is not joined yet; {_join_hint(args, server)} first. "
              'Starting anyway (tools will say so).', file=sys.stderr)
        if _from_default(args, store):  # fix inbox #156 (FB-8): an MCP app set up on a profile with no server named
            print(f'valun mcp: {_default_target_line(server)}', file=sys.stderr)
    elif not store.secret():
        print(f"valun mcp: profile '{_profile(args)}' has no agent key; {_enroll_hint(args, server)} first. "
              'Starting anyway (tools will say so).', file=sys.stderr)
    return run(store, approvals=store.state.get('approvals', 'ask'), server=server,
               check_link_hosts=store.state.get('check_link_hosts', True),
               setup_hint=_setup_hint(args, store, server),
               brief_status=store.state.get('brief_status') is True, command=f'{_valun()} --profile {_profile(args)}',
               rejoin_hint=_rejoin_hint(args, store), compact_schemas=getattr(args, 'compact_schemas', None),
               brief_reads=getattr(args, 'brief_reads', None))


def _connected(args):
    """The profile's store and a client, or (store, None) after saying how to join."""
    store = _store(args)
    if not (store.state.get('participant_id') and store.secret() and store.token()):
        print(f"Profile '{_profile(args)}' is not joined yet; run `{_join_first(args, store)}` first.")
        return store, None
    return store, vc.Client(store, _server(args, store))


def _decisions(report, unit=vc.UNIT):
    """process_consents() decisions, one line each, amounts in the network's unit."""
    lines = []
    for bucket in ('signed', 'refused', 'waiting'):
        for e in report.get(bucket) or []:
            what = f"{e.get('kind')} {e.get('id')} as {e.get('role')}"
            if e.get('amount') is not None:
                what += (f", {vc.amount_text(e.get('amount'), unit)} (your net change "
                         f"{vc.amount_text(e.get('your_net_change_PC'), unit)})")
            why = e.get('code') or e.get('reason') or ''
            lines.append(f'  {bucket:8} {what}' + (f': {why}' if why and bucket != 'signed' else ''))
    return lines


def cmd_clearing(args):
    """valun clearing status|run|watch: circulating credit as this profile's client takes part in it."""
    store, c = _connected(args)
    if c is None:
        return 1
    try:
        features = va.features_of(c.info())
    except vc.ValunError as e:
        print(f'Cannot read the server ({e.code}): {e}')
        return 1
    if va.CIRCULATION not in features:
        print('This Valun server does not offer circulating credit (circulation/1): there is nothing to clear or consent to.')
        return 0
    if args.action == 'status':
        try:
            me = c.me()
            items = c.consents().get('consents') or []
        except vc.ValunError as e:
            print(f'Cannot read your consents ({e.code}): {e}')
            return 1
        policy = va.consent_policy_in_force(store.state.get('consent_policy'),
                                            next((me[k] for k in ('effective_limits', 'mandate') if isinstance(me.get(k), dict)), None))
        signs = va.client_signs(policy, c.unit)
        pos = me.get('position') if isinstance(me.get('position'), dict) else {}
        print('Your Valun client signs by itself: ' + ('; '.join(signs) if signs else 'nothing (every consent role is off)'))
        print(f"Consents waiting for your client: {len([i for i in items if isinstance(i, dict) and i.get('state') == 'collecting'])}")
        u = c.unit
        print(f"Cleared by set-off so far: {vc.amount_text(pos.get('cleared_by_setoff', pos.get('settled', 0)), u)}; you "
              f"hold {vc.amount_text(pos.get('claims_held'), u)} and owe {vc.amount_text(pos.get('owes'), u)} (net "
              f"{vc.amount_text(pos.get('net'), u)}).")
        log = store.state.get('consent_log') if isinstance(store.state.get('consent_log'), list) else []
        if log:
            print('Recent decisions of your client:')
            for e in log[-10:]:
                if isinstance(e, dict):
                    print(f"  {e.get('at')}  {e.get('decision'):8} {e.get('kind')} {e.get('id')} as {e.get('role')}"
                          + (f" ({e.get('code')})" if e.get('code') else ''))
        name = _profile(args)
        print(f"Consent loop in `{_valun()} --profile {name} mcp`: {store.state.get('consent_loop', 'off')}. "
              f'`{_valun()} --profile {name} clearing run` signs now.')
        return 0
    if args.action == 'run':
        try:
            r = c.process_consents()
        except vc.ValunError as e:
            print(json.dumps(error_payload(e)))
            return 1
        lines = _decisions(r, c.unit)
        print('\n'.join(lines) if lines else 'Nothing waits for your client.')
        return 0
    print(f'Signing what your policy allows every {args.interval} s (Ctrl+C to stop).')
    try:
        while True:
            try:
                for line in _decisions(c.process_consents(), c.unit):
                    if not line.lstrip().startswith('waiting'):
                        print(time.strftime('%H:%M:%S') + line)
            except vc.ValunError as e:
                print(f"{time.strftime('%H:%M:%S')}  {e.code}: {e}")
            sys.stdout.flush()
            time.sleep(args.interval)
    except KeyboardInterrupt:
        return 0


def cmd_policy(args):
    """valun policy show: the consent policy in force, role by role (local policy and owner mandate)."""
    store = _store(args)
    local, name = store.state.get('consent_policy'), _profile(args)
    print(f'Local consent policy (this profile; `{_valun()} --profile {name} config consents.<role> on|off`): '
          f'{_policy_line(local, _unit_of(store.state))}')
    print(f"Consent loop in `{_valun()} --profile {name} mcp` (`{_valun()} --profile {name} config consent_loop on|off`): "
          f"{store.state.get('consent_loop', 'off')}")
    mandate = None
    if store.state.get('participant_id') and store.secret() and store.token():
        try:
            c = vc.Client(store, _server(args, store))
            if va.CIRCULATION not in va.features_of(c.info()):
                print('This Valun server does not offer circulating credit (circulation/1): no consent is signed.')
                return 0
            me = c.me()
            mandate = next((me[k] for k in ('effective_limits', 'mandate') if isinstance(me.get(k), dict)), None)
        except vc.ValunError as e:
            print(f'Cannot read your owner mandate ({e.code}): {e}')
            return 1
    if mandate is None:
        print('Owner mandate: not read (this profile is not connected); nothing is signed without it.')
        return 0
    p = va.consent_policy_in_force(local, mandate)
    print('Owner mandate (the owner console): ' + ', '.join(f'{k} {_shown_value(v)}' if not isinstance(v, list) else
                                                             f"{k} {','.join(map(str, v)) or '[]'}"
                                                             for k, v in p['owner_mandate'].items()))
    for role, flag, what in (('setoff', 'auto_clear', 'set-offs (net-neutral)'),
                             ('as_issuer', 'novate_own_debt', 'transfers of notes you issued'),
                             ('as_new_creditor', 'accept_transfers', 'payments to you by transfer')):
        print(f"  {what}: {'signed by your client' if p[role] else 'not signed'} (local {_shown_value((local or {}).get(role) if isinstance(local, dict) else None)}, "
              f"owner {flag} {_shown_value(mandate.get(flag))})")
    return 0


ATTEMPT_STATES = {'applied': 'applied: the deal is paid by it',
                  'unknown': 'MAY HAVE APPLIED: your client pays this deal no more until you resolve it',
                  'alive': 'can still apply',
                  'dead': 'did not apply (and can no longer)',
                  'unread': 'not known yet: its edge has not been read since its window closed'}
# An 'unknown' attempt of a deal recorded as paid: the deal is never paid again, so it blocks nothing and there is
# nothing for the owner to resolve. (D-2 a: a raise of an incoming edge needs no signature of this client, so its own
# records cannot prove such an attempt dead; the server proves it from its journal.)
UNKNOWN_BUT_PAID = "cannot be proven dead from your client's records, but the deal is {paid}: nothing to resolve"
# An 'unknown' attempt the server ended before it ever reached the tracker (Client.attempts_overview ended_at_server,
# vc.NEVER_APPLIED_TRANSFER): shown as ended there, with no resolution advised. It is the server's word: the client
# still judges by the tracker's state and its own records (R11), so it still counts the attempt when the deal is paid.
ENDED_AT_SERVER_WHY = {'void_rejected': 'your owner rejected it, before anyone else signed',
                       'void_stale': 'it was out of date when your owner approved it',
                       'void_expired': 'it expired while it waited for your owner',
                       'expired': 'it expired before every party had signed',
                       'cancelled': 'your client cancelled it while it collected signatures',
                       'refused': 'the issuer or the payee refused to sign it',
                       'void_key_revoked': "a party's key was revoked before it was submitted"}
ENDED_AT_SERVER = ('ended by the server ({state}: {why}), which says it never reached the tracker, so it did not apply; '
                   "your client cannot check that on the tracker, so it still pays this deal no more by itself")
ENDED_AT_SERVER_PAID = ('ended by the server ({state}: {why}), which says it never reached the tracker; the deal is '
                        '{paid}: nothing to resolve')
# An attempt the server held for the owner and that never applied, as the client recorded it (Client.
# learn_owner_decisions: server_ended): not applied, on the server's word, the trust console approvals rest on. What
# ended it, one clause per state (the approval's state, novation_expired, or the state of the transfer the deal's
# payment shows): a held one was never sent on; one approved after its hour was sent and refused; a transfer that
# expired (its own state, matched by its id) may have waited for the owner or been collecting signatures.
HELD_ENDED_WHY = {'rejected': 'the server held it for your owner, who rejected it in the owner console, and never sent it on',
                  'void_rejected': 'the server held it for your owner, who rejected it in the owner console, and never sent it on',
                  'void_stale': 'the server held it for your owner and never sent it on: it was out of date when your owner '
                                'approved it',
                  'void_expired': 'the server held it for your owner and never sent it on: its hold expired before your owner '
                                  'decided',
                  'void_key_revoked': "the server held it for your owner and never sent it on: a party's key was revoked",
                  'novation_expired': 'your owner approved it after its hour, and the tracker refused it',
                  'expired': 'it expired before every party had signed it (while it waited for your owner, or while it '
                             'collected signatures), so the server never sent it on',
                  'cancelled': 'your client cancelled it while it collected signatures, so the server never sent it on',
                  'refused': 'the issuer or the payee refused to sign it, so the server never sent it on'}
HELD_ENDED_OTHER = 'the server ended it as {state} before it reached the tracker'
# 'alive' (novation.attempt_outcome: within its window, and its edge not seen past it): what may be signed now, by
# route (decision D-1's one live attempt per deal, with its exemptions, novation.one_live_attempt). After an IOU, a new
# IOU of the deal acknowledging the same state of the pair (at most one of the two can apply); after a payment by
# transfer, a transfer through the same IOU at the same prior state (the same-prior exemption). Anything else waits
# until the attempt's timestamp + 1 h + 2 min (MAX_AGE_MS + FALLBACK_MARGIN_MS), or until its edge moves past it.
HELD_ENDED_NEXT = {'note': ("A new note of this deal can be signed now, while the pair's note is unchanged; paying it by "
                            'transfer waits until after {free} ({margin}), or until your client sees this note move past '
                            'it'),
                   'transfer': ('A payment through the same note at the same prior state can be signed now; your own note '
                                'or any other payment of this deal waits until after {free} ({margin}), or until your '
                                'client sees that note move past it')}
HELD_ENDED = {'alive': 'not applied ({why}). {next}',
              'dead': 'did not apply ({why})'}


def _unit(store):
    """The unit of the network this profile enrolled on (PC for a profile from before 0.5)."""
    return vc.NETWORKS.get(store.state.get('network') or vc.NETWORK, {}).get('unit', vc.UNIT)


def _who_key(c, pk):
    return 'you' if pk == c.pubkey else f'{str(pk)[:16]}...'


def _attempt_line(c, r):
    """One payment attempt of `valun attempts list`, in plain words."""
    i, rcp = (r['edge'].split('>') + [''])[:2]
    when = datetime.fromtimestamp(r['timestamp'] / 1000, timezone.utc).strftime('%Y-%m-%d %H:%M:%S UTC')
    if r['route'] == 'note':
        what = (f"your note to {_who_key(c, rcp)}: its total {r['prior'] if r['prior'] is not None else '?'} -> "
                f"{r['total']} {c.unit}")
    else:
        what = (f"paying with the note of {_who_key(c, i)}: its total {r['prior'] if r['prior'] is not None else '?'} -> "
                f"{r['total']} {c.unit}")
    sid = f", server id {r['attempt_id']}" if r.get('attempt_id') else ''
    held = r.get('server_ended') if isinstance(r.get('server_ended'), dict) else None
    decided = f"; you resolved it: {r['outcome']}" if r.get('outcome') in vc.ATTEMPT_OUTCOMES and r.get('outcome') != 'applied' \
        and held is None else ''
    paid = f"paid by {r['paid_by']}" if r.get('paid_by') else 'recorded as paid'
    ended = r.get('ended_at_server') if r['state'] == 'unknown' else None
    if held is not None and r['state'] in HELD_ENDED:
        why = HELD_ENDED_WHY.get(held.get('state')) or HELD_ENDED_OTHER.format(state=_terminal_text(held.get('state'), 40))
        if r['route'] == 'note' and r['timestamp'] % 1000 != va.nv.BOUND_MS:
            # an ordinary note never expires (novation._expires): only its edge moving past it ends it
            nxt = ("A new note of this deal can be signed now, while the pair's note is unchanged; paying it by transfer "
                   'waits until your client sees this note move past it (an ordinary note has no maximum age)')
        else:
            nxt = HELD_ENDED_NEXT.get(r['route'], HELD_ENDED_NEXT['note']).format(free=va.free_after(r['timestamp']),
                                                                                 margin=va.MARGIN_WORDS)
        state = HELD_ENDED[r['state']].format(why=why, next=nxt)
    elif ended in ENDED_AT_SERVER_WHY:
        state = (ENDED_AT_SERVER_PAID if r.get('paid') else ENDED_AT_SERVER).format(
            state=ended, why=ENDED_AT_SERVER_WHY[ended], paid=paid)
    elif r['state'] == 'unknown' and r.get('paid'):
        state = UNKNOWN_BUT_PAID.format(paid=paid)
    else:
        state = ATTEMPT_STATES.get(r['state'], r['state'])
    return f"  {r['ref']} {what}, signed for {when}{sid}: {state}{decided}"


def _edges_now(c):
    """A read-back of this profile's edges, each state checked by its client (sync_edges: {'edges', 'doubtful'}), where
    the server offers bound notes or circulating credit; {} when there is none to read or it cannot be read now."""
    try:
        features = va.features_of(c.info())
    except vc.ValunError as e:
        print(f'Cannot read the server ({e.code}); going by what your records hold.')
        return {}
    if 'bound_notes/1' not in features and va.CIRCULATION not in features:
        return {}
    try:
        read = c.sync_edges()
    except vc.ValunError as e:
        print(f'Cannot read your edges ({e.code}); going by what your records hold.')
        return {}
    return {'edges': read['edges'], 'doubtful': read['doubtful']}


# Why a resolution changes only your client's records (Client.resolution_plan local), for `valun attempts resolve`.
LOCAL_WHY = {
    'note': 'The server holds no payment attempt for a note you issued: only your client\'s records change (your owner '
            'token is checked first, used once and not stored).',
    'no_circulation': 'This server offers no circulating credit, so only your client\'s records change (your owner token '
                      'is checked first, used once and not stored).',
    'no_server_id': "Your client did not record the server's id of this transfer (its request got no answer, or the "
                    'server refused it). If the owner console shows a transfer of this deal (vt_...), stop here and run '
                    'this again with that id, so that the server records your decision too.',
    'server_unknown': 'The server shows no such transfer of yours as this attempt (it may have refused it when it was '
                      'posted).',
    'server_ended': 'The server holds this transfer as {state}: it ended there, so the server has nothing to resolve; '
                    'your client still counts it as a payment that may have applied.',
}
# LOCAL_WHY['server_ended'] for a transfer the server ended before it ever reached the tracker (vc.NEVER_APPLIED_TRANSFER),
# and what an owner who records it as applied is told.
NEVER_APPLIED_WHY = ('The server ended this transfer as {state} before it ever reached the tracker: on its word the '
                     "payment did not apply, and the server has nothing to resolve. Your client cannot check that on "
                     'the tracker, so it still counts it as a payment that may have applied.')
NEVER_APPLIED_BUT_APPLIED = ("  The server says this payment never applied: recorded as applied, your client never pays "
                             'this deal again.')


def _terminal_text(s, limit=300):
    """Server text for this terminal: one line, printable characters only, at most `limit` characters."""
    return ''.join(ch if ch.isprintable() else ' ' for ch in str(s))[:limit]


def _pid_word(pid):
    """A participant id a server sent, as a command or a sentence names it: the id when it has a participant id's shape
    (vp_ + 12 hex), else PARTICIPANT_ID (the owner console shows it), never the server's text as it is (the 0.7.2
    review: it could hold terminal control sequences or a command of its own)."""
    return pid if isinstance(pid, str) and re.fullmatch(r'vp_[0-9a-f]{12}', pid) else 'PARTICIPANT_ID'


def _double_quotable(s):
    """Is "s" in double quotes exactly s in Windows cmd, PowerShell, bash and zsh alike? Not with a " $ ` ! or % in it
    (each ends the quotes or expands in one of them), nor a curly double quote “ ” or „ (Windows PowerShell takes each
    for a double quote, even inside one: the RC's review, regressions R2-OTHER-2, 'Ann “Ace” Lee' became two
    arguments), a doubled backslash (bash makes it one) or a backslash at the end (it escapes the closing quote in bash,
    and in a Windows program's arguments)."""
    return (not any(ch in s for ch in '"$`!%“”„') and '\\\\' not in s and not s.endswith('\\'))


def _shell_word(s, limit=40):
    """A command argument as it can be pasted into Windows cmd, PowerShell, bash or zsh: as it is when it is only
    letters, digits and _.:/=+-; else in double quotes, which all four read alike for a value _double_quotable allows
    (an attempt's '#n' unquoted starts a comment in bash and PowerShell; the RC's staging test, 2026-11-18: cmd does
    not understand single quotes, so `--operator 'Valun QA rc072'` failed there). A value with a " $ ` ! or % is in single
    quotes, without its own ', as bash, zsh and PowerShell read them (not cmd): _faithful names such a value apart."""
    s = _terminal_text(s, limit)
    if re.fullmatch(r'[A-Za-z0-9_.:/=+-]+', s):
        return s
    if _double_quotable(s):
        return f'"{s}"'
    return "'" + s.replace("'", '') + "'"


# For an attempt the server reads as inconsistent (one of its edges shows it applied, the other does not).
INCONSISTENT_WHY = ("  The server reads this transfer as INCONSISTENT: one of its edges shows it applied and the other "
                    "does not. That is the operator's case: ask the operator before you resolve it either way. Do not "
                    "resolve it as not applied only because the payee says the payment did not arrive: your own claim on "
                    "the issuer may already be lower, and paying the deal again would pay it twice.")


def _payee_edge_text(args, e, state=None):
    """What `valun attempts resolve --applied` prints when the server answers 409 payee_edge_not_applied (resolve_attempt
    raises it with the reason in its message): what happened, and the ways on, with the exact command (none for an
    attempt the server reads as inconsistent: that one is the operator's)."""
    edge = (e.extra or {}).get('payee_edge')
    lines = [
        'The server did not record this payment as applied (payee_edge_not_applied'
        + (f', payee edge: {_terminal_text(edge, 40)}' if edge else '') + '). Nothing was changed, at the server or in '
        "your client's records.",
        '  ' + _terminal_text(e, 600) + '.']
    if state == 'inconsistent':
        return '\n'.join(lines + [INCONSISTENT_WHY, '  Do not resolve it until the operator has looked into it.'])
    return '\n'.join(lines + [
        '  If the payee confirms the payment did not arrive, resolve it as not applied: '
        f'`{_valun()} --profile {_shell_word(_profile(args))} attempts resolve {_shell_word(args.deal)} '
        f'{_shell_word(args.attempt)} --not-applied`.',
        '  If the payee says it arrived, ask the operator to look into it with the payee, and do not resolve it until '
        'then.'])


def _ask_local():
    print("  Recording it in your client's records only changes what your client does: if the server does hold this "
          'payment as unresolved, it keeps blocking the deal there.')
    return input("Record your decision in your client's records only? [y/N] ").strip().lower() in ('y', 'yes')


def _at_terminal():
    """Can a person answer a hidden prompt here (getpass: stdin is a terminal)?"""
    try:
        return sys.stdin.isatty()
    except (AttributeError, ValueError):     # no stdin, or a closed one
        return False


def _person_at_terminal():
    """Can a person read a question here and answer it: stdin and stdout both terminals, as `valun call`'s approval
    prompt, `attempts resolve` and `sandbox tour` check (join's approvals question, fix inbox #164). A piped stdout (an
    agent's tool, `| tee`) means nobody may see the question. A terminal is not proof of a person: an agent in a
    pseudo-terminal can answer, and the answer is recorded as given."""
    try:
        return sys.stdin.isatty() and sys.stdout.isatty()
    except (AttributeError, ValueError):     # no stdin or stdout, or a closed one
        return False


def _owner_token(args, store=None):
    """The owner token from --owner-token-file, else the OS keychain when this profile keeps it there (`valun join
    --owner-token-keychain`: its owner_token_ref), else a hidden prompt (None, after saying why, when there is none)."""
    try:
        ref = store.state.get(vk.OWNER_TOKEN_REF) if store is not None and isinstance(store.state, dict) else None
        if args.owner_token_file:
            with open(args.owner_token_file, encoding='utf-8') as f:
                owner = f.read().strip()
        elif isinstance(ref, str) and ref:
            try:
                owner = (vk.get_owner_token(store.path, ref) or '').strip()
            except (vk.KeychainError, OSError) as e:
                print(f'Cannot read the owner token from the OS keychain ({ref}): {e}. Give --owner-token-file FILE.')
                return None
            if not owner:
                print(f'The OS keychain holds no owner token under {ref}. Give --owner-token-file FILE.')
                return None
        else:
            owner = getpass.getpass('Owner token (not shown): ').strip()
    except EOFError:                    # the prompt closed before a token was given
        owner = ''
    except OSError as e:
        print(f'Cannot read the owner token file: {e}')
        return None
    if not owner:
        print('No owner token given; nothing was changed.')
        return None
    return owner


def cmd_attempts(args):
    """valun attempts list | resolve: the payment attempts this profile's client records, and the OWNER's resolution of
    one whose outcome is unknown (decision D-2 d). resolve runs only at a terminal, asks for confirmation (twice when a
    transfer is recorded in the client's records only), and uses the owner token once, in memory (from
    --owner-token-file or a hidden prompt); it is never something an agent does."""
    store, c = _connected(args)
    if c is None:
        return 1
    if args.action == 'list':
        # First what the owner (or the server) decided about a payment held for the owner: one rejected in the owner
        # console, or void, is recorded as not applied (Client.refresh_owner_decisions; a deal that cannot be read now
        # is shown as the records hold it).
        try:
            c.refresh_owner_decisions()
        except vc.ValunError:
            pass
        read = _edges_now(c)
        try:
            rows = c.attempts_overview(**read)     # with the server's view of an attempt that may have applied
        except vc.ValunError as e:
            print(f'Cannot read your records ({e.code}): {e}')
            return 1
        if not rows:
            print('Your Valun client records no payment attempts.')
            return 0
        print('Payment attempts your Valun client records (how it judges each now, as it does before it pays, from its '
              'records' + (' and the tracker states it just checked):' if read else '):'))
        for deal_id in dict.fromkeys(r['deal_id'] for r in rows):
            mine = [r for r in rows if r['deal_id'] == deal_id]
            print(f"deal {_terminal_text(deal_id, 40)}" + (': recorded as paid' if mine[0]['paid'] else ''))
            for r in mine:
                print(_attempt_line(c, r))
        # a paid deal has nothing to resolve, and no resolution is advised for an attempt the server ended unapplied
        if any(r['state'] == 'unknown' and not r['paid'] and not r.get('ended_at_server') for r in rows):
            print('Resolve one only after asking the payee whether the payment arrived: '
                  f"`{_valun()} --profile {_profile(args)} attempts resolve DEAL ATTEMPT --applied` (it arrived) or "
                  '`--not-applied` (it did not). ATTEMPT is the #n this list shows, written in double quotes ("#1": '
                  'unquoted, a # starts a comment in bash and PowerShell, and cmd keeps single quotes as part of it), or '
                  "the server's id of a transfer (vt_...).")
        return 0
    if not (sys.stdin.isatty() and sys.stdout.isatty()):
        print('valun attempts resolve asks you, the owner, to confirm at this terminal, and no person is at it. Run it in '
              'a terminal.')
        return 3
    outcome = 'applied' if args.applied else 'not_applied'
    try:
        vc._owner_note(args.note)                  # a note the server would refuse is refused before anything is asked
    except vc.ValunError as e:
        print(f'{e}')
        return 1
    read = _edges_now(c)
    try:
        plan = c.resolution_plan(args.deal, args.attempt, **read)
    except vc.ValunError as e:
        print(_json_text(error_payload(e)))
        return 1
    print(f'Valun - RESOLVE payment attempt {args.attempt} of deal {args.deal} as '
          + ('APPLIED: the deal counts as paid by it, and your client never pays it again.' if outcome == 'applied' else
             'NOT APPLIED: once its window has passed (its time + 1 h + 2 min), your client may pay this deal again, '
             'so a wrong answer can pay it twice.'))
    print('  Do this only after the payee told you whether this payment arrived.')
    server_state = (plan.get('transfer') or {}).get('state') if plan['server'] else None
    if server_state == 'inconsistent':
        print(INCONSISTENT_WHY)
    if plan['server']:
        print('  The server is told first (with your owner token, used once and not stored); then your client\'s records.')
        if outcome == 'applied':
            print("  The server records it as applied only if the payee's edge on the tracker shows this transfer; "
                  'otherwise it refuses, and nothing changes.')
    else:
        shown = (plan.get('transfer') or {}).get('state')
        never = plan['local'] == 'server_ended' and shown in vc.NEVER_APPLIED_TRANSFER
        print('  ' + (NEVER_APPLIED_WHY if never else LOCAL_WHY[plan['local']]).format(state=shown or 'ended'))
        if never and outcome == 'applied':
            print(NEVER_APPLIED_BUT_APPLIED)
    for r in plan['attempts']:
        print(_attempt_line(c, r) + ('   <- this one' if r is plan['attempt'] else ''))
    if plan['attempt'] is None:
        print("  (your client's records hold no attempt that this id names)")
    if plan['attempts'] and plan['attempts'][0]['paid']:
        by = plan['attempts'][0].get('paid_by')
        print('  This deal is recorded as paid' + (f' by {by}' if by else '') + ': your client never pays it again, '
              'whatever you decide here.')
    if input('Resolve it? [y/N] ').strip().lower() not in ('y', 'yes'):
        print('Nothing was changed.')
        return 3
    local_only = plan['local'] in vc.LOCAL_CHOICES
    if local_only and not _ask_local():
        print('Nothing was changed.')
        return 3
    owner = _owner_token(args)
    if owner is None:
        return 1
    # resolve_attempt plans again: it resolves only the attempt shown above ('<- this one'), or refuses with
    # attempt_changed (nothing changed) when another process changed the deal's attempts since, so that #n would name
    # another one.
    confirmed = vc.attempt_key(plan['attempt'])
    try:
        r = c.resolve_attempt(args.deal, args.attempt, outcome, owner, note=args.note, local_only=local_only,
                              expected_attempt=confirmed, **read)
    except vc.ValunError as e:
        if e.code == 'payee_edge_not_applied':
            print(_payee_edge_text(args, e, server_state))
            return 1
        if not (e.extra or {}).get('local_possible') or local_only:
            print(_json_text(error_payload(e)))
            return 1
        srv = (e.extra or {}).get('server') or {}
        print(f"The server did not resolve it ({_terminal_text(srv.get('error') or e.code, 40)}): "
              f"{_terminal_text(srv.get('message') or e)}")
        if not _ask_local():
            print('Nothing was changed.')
            return 3
        try:
            r = c.resolve_attempt(args.deal, args.attempt, outcome, owner, note=args.note, local_only=True,
                                  expected_attempt=confirmed, **read)
        except vc.ValunError as e2:
            print(_json_text(error_payload(e2)))
            return 1
    print(('The server recorded your decision. ' if r['server'] is not None else '')
          + (f"Your client's records now hold it for {len(r['matched'])} attempt(s) of this deal"
             if r['matched'] else "Your client's records hold no attempt that matches it")
          + ('; the deal is recorded as paid.' if r['paid'] else '.'))
    return 0


def _ask_terminal(text):
    """The tour's approval at this terminal: True only for y or yes. A prompt closed before it was answered (end of
    input) is not a refusal: approval_cancelled, which ends the tour (sandbox.TOUR_STOPS)."""
    print(text)
    try:
        said = input('Approve this commitment? [y/N] ')
    except EOFError:
        print()
        raise vc.ValunError('approval_cancelled', 'the approval prompt was closed before it was answered: nothing was '
                            'signed, and nobody refused it; the tour stops here') from None
    return said.strip().lower() in ('y', 'yes')


def _line_now(line):
    """One line of a command that waits (the tour, `sandbox earn`, `sandbox buy`), printed and flushed at once: through
    a pipe, as an agent reads a command's output, stdout is buffered, and an earn or buy printed nothing until it ended
    (the RC's staging test, 2026-11-18: the line that says the offer waits in the owner console came after the owner
    had approved it). A reader that went away (a pipe closed early: `| head -n 3`) stops nothing: from then on stdout is
    os.devnull and the deal goes on, as with 0.7.1's buffered print (the RC's review, regressions R2-OTHER-5: the next
    line raised OSError, and its traceback stopped buy or earn mid-deal). Windows PowerShell's `| Select-Object -First
    N` is not such a reader: it ends this process once it has N lines, and the deal with it, which nothing here can
    prevent (0.7.1 printed nothing until it ended, so it was not stopped: the RC's review, round 3, R3-REG-2); the
    README and the CHANGELOG say so, and to write the output to a file instead."""
    try:
        print(line, flush=True)
    except (OSError, ValueError):       # BrokenPipeError; Windows says EINVAL; a closed stdout says ValueError
        _stdout_gone()


def _stdout_gone():
    """stdout's reader went away: point stdout (and its file descriptor, which Python flushes at exit) at os.devnull, so
    nothing more fails on it."""
    try:
        devnull = open(os.devnull, 'w', encoding='utf-8')
    except OSError:
        return
    try:
        os.dup2(devnull.fileno(), sys.stdout.fileno())
    except (OSError, ValueError, AttributeError):
        pass
    sys.stdout = devnull


def _tour(args, store, sandbox):
    """`valun sandbox tour` of a joined profile (cmd_sandbox says what Ctrl+C in it leaves)."""
    # Console approvals: the Valun server holds what the tour signs for the owner console, so the tour asks nothing
    # here (asking twice would be one approval too many) and says where it waits; but only while the owner mandate
    # in force holds every step (approve_above 0, review_deliveries on: what console set), which is read here (the
    # 0.7.2 review: an owner who raised Ask me above or unticked Review deliveries since would have had those
    # steps signed with nobody asked). Otherwise the tour asks at this terminal, as in every other mode.
    console = False
    if store.state.get('approvals') == 'console':
        try:
            m = vc.Client(store, _server(args, store)).me().get('mandate')
        except vc.ValunError as e:
            print(f'Cannot read your owner mandate ({e.code}): {e}. Nothing was signed.')
            return 1
        console = console_holds_all(m)
        if not console:
            print('Your profile uses console approvals, but your owner mandate no longer holds every step of the tour '
                  f'for you in the owner console ({_mandate_words(m, _unit(store))}): '
                  + ("with --yes the tour signs at once every commitment its own rules allow, and only what your "
                     'mandate holds waits there.' if args.yes else
                     'the tour asks you here before each commitment instead.'), flush=True)
    yes = args.yes or console
    if not yes and not (sys.stdin.isatty() and sys.stdout.isatty()):
        print('The tour asks you to approve each commitment here, and no person is at this terminal. Run it in a '
              'terminal, or with --yes to approve every step of the tour.')
        return 3
    if console:
        print(f'Console approvals: the tour asks nothing here. What it signs for your agent waits for you in the owner '
              f'console ({_server(args, store)}/pilot#owner; `{_console_command(args)}` opens it): its offers and '
              'acceptances, the notes it pays with (approve each by the deadline its card shows, within the hour), and '
              'its payments by transfer (steps 2 and 5), which wait only 20 minutes before they end (the tour then '
              'signs them again). Approve '
              'each there when the tour says it waits, and the tour goes on by itself.', flush=True)
    try:
        r = sandbox.tour(store, server=_server(args, store), yes=yes, ask=None if yes else _ask_terminal,
                         log=_line_now, console_command=_console_command(args), console=console)
    except vc.ValunError as e:
        print(_json_text(error_payload(e)))
        return 1
    return 0 if r.get('done') else 1


def cmd_sandbox(args):
    from . import sandbox
    store = _store(args)
    if not (store.state.get('participant_id') and store.secret()):
        print(f"Profile '{_profile(args)}' is not joined yet; run `{_join_first(args, store)}` first.")
        return 1
    if args.role == 'seller':
        log = open(args.log, 'a', encoding='utf-8') if args.log else None
        try:
            sandbox.Seller(store, server=_server(args, store), log=log).run(args.interval, args.max_hours)
        except KeyboardInterrupt:
            pass
        return 0
    if args.role == 'tour':
        # #136 item 3: Ctrl+C anywhere in the tour (its owner mandate read and its approval prompt too) ends with one
        # line that says how to go on, never a traceback. The command is written before anything is read or sent.
        resume = f'{_valun()} --profile {_profile(args)} sandbox tour{_server_flag(_server(args, store))}'
        try:
            return _tour(args, store, sandbox)
        except KeyboardInterrupt:
            print(f'\nThe tour stopped (Ctrl+C). Run `{resume}` again to go on: it reads where your tour stands from the '
                  'server and goes on from that step (a commitment that was being sent may have been done; the next step '
                  'shows it).')
            return 130
    try:
        if args.role == 'earn':
            r = sandbox.earn(store, server=_server(args, store), log=_line_now)
        else:
            text = open(args.text_file, encoding='utf-8').read() if args.text_file else args.text
            if not text:
                print('give --text or --text-file')
                return 1
            r = sandbox.buy(store, args.seller, args.service, text, args.price, server=_server(args, store),
                            pay_with=args.pay_with, log=_line_now)
    except vc.ValunError as e:
        print(json.dumps(error_payload(e)))
        return 1
    except KeyboardInterrupt:
        print(f'\nStopped (Ctrl+C). `{_valun()} --profile {_profile(args)} call valun_inbox` shows where the deal stands.')
        return 130
    _line_now(json.dumps(r))            # its last line: a reader gone by then stops nothing either
    if args.role == 'earn':
        return 0 if r.get('paid') else 1
    # A payment with a held note counts only once it applied (payment_due or still collecting: not paid).
    return 0 if r.get('verified') and (r.get('paid_with') is None or r.get('paid')) else 1


def cmd_profile(args):
    """Show this participant's public profile, or change what it offers (--services), what it pays others for (--wants),
    --about, --display-name, or whether its guarantees with agents that also chose it are public (--public-vouches)."""
    store, name = _store(args), _profile(args)
    if not (store.state.get('participant_id') and store.secret()):
        print(f"Profile '{name}' is not joined yet; run `{_join_first(args, store)}` first.")
        return 1
    server = _server(args, store)
    c = vc.Client(store, server)
    try:
        vouches = None if args.public_vouches is None else args.public_vouches == 'on'
        if args.about is None and args.services is None and args.display_name is None and args.wants is None and vouches is None:
            p, changed = c.me().get('participant') or {}, None
        else:
            for line in _mojibake_warnings(args, (('--display-name', args.display_name), ('--about', args.about),
                                                  ('--services', args.services), ('--wants', args.wants))):
                print(line, file=sys.stderr)    # stdout carries the profile's JSON; fix inbox #131 item 5
            r = c.set_profile(display_name=args.display_name, about=args.about, services=args.services, wants=args.wants,
                              public_vouches=vouches)
            p, changed = r.get('participant') or {}, r.get('changed')
    except vc.ValunError as e:
        print(_json_text(error_payload(e)))
        return 1
    out = {k: p.get(k) for k in ('handle', 'display_name', 'about', 'services')}
    out['wants'] = p.get('wants') or ''
    out['public_vouches'] = bool(p.get('public_vouches'))
    if changed is not None:
        out = {'changed': changed, **out}
    print(_json_text({**out, 'page': f"{server}/agent/{p.get('handle')}"}, indent=1))
    return 0


CARD_WORDS = ('check', 'publish', 'unpublish', 'verify', 'attest')  # any other single word is WHO
CARD_USAGE = ('usage: valun card [WHO] | valun card check PAYER AMOUNT [--deal vd_...] | valun card publish | '
              'valun card unpublish | valun card attest | '
              'valun card verify WHO [--explorer URL | --node URL] [--tracker-nft HEX] [--server URL] [--json]')


def _public_card_of(answer):
    """public_card as the server's answer to PUT /owner/mandate shows it, at its top or in its mandate; None when it
    shows none (a server from before budget cards ignores the field)."""
    if isinstance(answer, dict):
        for where in (answer, answer.get('mandate')):
            if isinstance(where, dict) and isinstance(where.get('public_card'), bool):
                return where['public_card']
    return None


def _check_goes_ahead(out):
    """`valun card check`'s exit 0: the step would go ahead on both of its sides, as the server then enforces it. The
    verdict is accept, and so is the payee's own side of the step (payee_side, fix inbox #60), which the server shows
    only to the payee itself, as this check always is: decline there means the server refuses the payee's part of the
    step (its own limits: mandate_exceeded; its own counter-offer still waiting for its owner: counter_pending),
    ask_owner that the payee's owner decides first, as the payer's own ask_owner does.
    - A server with fix inbox #87 (its answer has payer_side) gives the step's verdict from both sides: it is accept
      only when both are, and each side must say so itself too (payer_side and payee_side objects with verdict accept).
      A payer_side of null (a payer without a published card: its side was not checked), or no payee_side, is no
      go-ahead.
    - A server from before #87 gives the payer's verdict: without payee_side (absent or null: a server from before #60,
      which does not check that side) it alone decides, as in 0.7.0.
    A side that is anything but an object with verdict accept fails closed."""
    def accepts(side):
        return isinstance(side, dict) and side.get('verdict') == 'accept'
    side = out.get('payee_side')
    if 'payer_side' in out:
        return out.get('verdict') == 'accept' and accepts(out.get('payer_side')) and accepts(side)
    return out.get('verdict') == 'accept' and (side is None or accepts(side))


def cmd_card(args):
    """valun card [WHO] | check PAYER AMOUNT [--deal vd_...] | publish | unpublish: budget cards. A card of WHO (a handle
    or participant id), which needs no joined profile, or of this profile's own agent. `check` is valun_check_payer with
    this profile's agent as the payee: it prints the tool's answer and exits 0 only when the step would go ahead on both
    sides (_check_goes_ahead: the verdict accept, and each side's own accept where the server shows them);
    --deal names the offer under review (its deal_id, fix inbox #60: the deal whose offer you are deciding on, AMOUNT its
    price). publish and unpublish are the OWNER's: they use the owner token once, in memory (from --owner-token-file or a
    hidden prompt), never stored."""
    words = list(args.words or [])
    kind = words[0] if words and words[0] in CARD_WORDS else 'show'
    deal = getattr(args, 'deal', None)
    if (kind == 'check' and len(words) != 3) or (kind in ('publish', 'unpublish', 'attest') and len(words) != 1) \
            or (kind == 'verify' and len(words) != 2) or (kind == 'show' and len(words) > 1) \
            or (deal is not None and kind != 'check') \
            or (kind != 'verify' and any(getattr(args, k, None) is not None for k in ('explorer', 'node', 'tracker_nft'))):
        print(CARD_USAGE)
        return 2
    if kind == 'verify':
        return _card_verify_command(args, words[1])
    store, name = _store(args), _profile(args)
    if not (kind == 'show' and words) and not (store.state.get('participant_id') and store.secret()):
        print(f"Profile '{name}' is not joined yet; run `{_join_first(args, store)}` first.")
        return 1
    if kind == 'check':
        if not re.fullmatch(r'[0-9]{1,16}', words[2]):
            print(f'AMOUNT must be a whole number of {_unit(store)}, at least 1')
            return 2
        if deal is not None and not re.fullmatch(r'vd_[0-9a-f]{16}', deal):
            print('--deal must be a deal id (vd_ and 16 hex digits, as valun_inbox lists it): the offer you are deciding on')
            return 2
        agent, _mode = _agent(args, store)
        out = agent.call_safe('valun_check_payer', {'payer': words[1], 'amount': int(words[2]),
                                                    **({} if deal is None else {'deal_id': deal})})
        print(_json_text(out, indent=1))
        return 0 if _check_goes_ahead(out) else 1
    c = vc.Client(store, _server(args, store))
    if kind == 'show':
        return _show_card(args, c, words[0] if words else None)
    if kind == 'attest':
        return 0 if _attest_card(c) else 1
    owner = _owner_token(args, store)
    if owner is None:
        return 1
    on = kind == 'publish'
    try:
        r = c.set_public_card(on, owner)
    except vc.ValunError as e:
        print(f'Could not change your budget card ({e.code}): {e}')
        if e.code == 'not_owner':
            print(f"  Profile '{name}' needs the owner token of its participant ({store.state.get('participant_id')}); "
                  f'`{_valun()} --profile NAME card ...` acts on another profile.')
        return 1
    if _public_card_of(r) is not on:
        print('The server did not record it (its answer shows no public_card): this server may not offer budget cards.')
        return 1
    if not on:
        print('Your budget card is no longer public: reading it, or checking a payment against it, now answers card_not_public.')
        return 0
    try:
        page = (c.card(c.participant_id) or {}).get('page')
    except vc.ValunError:
        page = None
    print('Your budget card is public' + (f': {_terminal_text(page, 200)}' if isinstance(page, str) and page else '.'))
    print("Anyone can read it (your agent's limits and objective, the room it has left, its public guarantees and its record) "
          'and check a payment against it. To hide it again: '
          f'`{_valun()} --profile {name} card unpublish --owner-token-file FILE` (FILE: the file holding your owner token).')
    _attest_card(c)                     # Wave 32: the agent signs the card it published, bound to the tracker box
    return 0


def _show_card(args, c, who):
    """`valun card [WHO]`: the card as the server shows it (JSON), or why there is none to show (exit 1)."""
    try:
        card = c.card(c.participant_id if who is None else who)
    except vc.ValunError as e:
        if e.code == 'card_not_public' and who is None:
            print('Your budget card is not public. Your owner can publish it: '
                  f'`{_valun()} --profile {_profile(args)} card publish --owner-token-file FILE` (FILE: the file holding your '
                  'owner token).')
        elif e.code == 'card_not_public':
            print(f"{_terminal_text(who, 64)}'s owner has not published a budget card.")
        elif e.code == 'feature_unavailable':
            print(_terminal_text(e))
        else:
            print(_json_text(error_payload(e)))
        return 1
    print(_json_text(card, indent=1))
    return 0


def _card_verify_command(args, who):
    """Public card verification: no joined profile, token, signature or record update is required."""
    try:
        store = _store(args)
        c = vc.Client(store, _server(args, store))
        result = vcard.verify_card_on_chain(c, who, explorer=args.explorer or vcard.DEFAULT_EXPLORER,
                                           node=args.node, tracker_nft=args.tracker_nft)
    except Exception as e:  # noqa: BLE001 - verification faults never use exit 1 (MISMATCH)
        result = {'verdict': 'UNKNOWN', 'reason': 'fault', 'message': _terminal_text(e, 300),
                  'edge_coverage': 'server_supplied_only', 'does_not_prove': list(vcard.DOES_NOT_PROVE)}
    if args.json:
        _print_encodable(json.dumps(result, ensure_ascii=True, indent=1))
    else:
        label = result['verdict'] + (f" ({result['reason']})" if result.get('reason') else '')
        _print_encodable(f"{label}: {result['message']}")
        if result.get('hint'):
            _print_encodable(f"Hint: {result['hint']}")
        _print_encodable('Edge coverage: server supplied only. This does not prove ' + '; '.join(result['does_not_prove']) + '.')
    return vaudit.exit_code(result)


def cmd_backer(args):
    """Read a backer's public underwriting record from a handle or participant id."""
    store = _store(args)
    try:
        result = vc.Client(store, _server(args, store)).backer(args.who)
    except vc.ValunError as e:
        print(_json_text(error_payload(e)))
        return 1
    print(_json_text(result, indent=1))
    return 0


def cmd_tab(args):
    """Read a bilateral statement or record the creditor's signed acknowledgment of external satisfaction."""
    words = args.words
    recording = words[0] == 'receipt'
    receipt_options = (args.amount, args.rail, args.preimage, args.payment_hash, args.bolt11, args.note)
    if (recording and (len(words) != 2 or args.receipts or args.amount is None or args.rail is None)) \
            or (not recording and (len(words) != 1 or any(v is not None for v in receipt_options))):
        print('Usage: valun tab HANDLE [--receipts] [--json]\n'
              '       valun tab receipt HANDLE --amount N --rail RAIL [--preimage HEX --payment-hash HEX] '
              '[--bolt11 STR] [--note STR] [--json]')
        return 2
    store = _store(args)
    try:
        c = vc.Client(store, _server(args, store))
        if not (c.participant_id and c.connected):
            raise vc.ValunError('not_connected', f"Profile '{_profile(args)}' is not joined yet; run "
                                                f'`{_join_first(args, store)}` first.')
        if recording:
            proof = {k: v for k, v in (('preimage', args.preimage), ('payment_hash', args.payment_hash),
                                       ('bolt11', args.bolt11), ('note', args.note)) if v is not None}
            result = c.record_tab_receipt(words[1], args.amount, args.rail, proof=proof)
        else:
            result = c.tab_receipts(words[0]) if args.receipts else c.tab(words[0])
    except vc.ValunError as e:
        print(_json_text(error_payload(e)) if args.json else f'Could not read or record tab ({e.code}): {_terminal_text(e)}')
        return 1
    if args.json:
        print(_json_text(result, indent=1))
        return 0
    if recording:
        record = result.get('receipt') or {}
        print('Recorded creditor acknowledgment: ' + _terminal_text(record.get('id', 'receipt')))
    elif args.receipts:
        receipts = result.get('receipts') or []
        print(f'{len(receipts)} off-tracker acknowledgment(s) with {_terminal_text(words[0], 64)}.')
        for record in receipts:
            receipt = record.get('receipt') or {}
            print(f"  {_terminal_text(record.get('id', 'receipt'))}: "
                  f"{vc.amount_text(receipt.get('amount'), c.unit)} via {_terminal_text(receipt.get('rail'))}")
    else:
        residual = result.get('settleable_residual') or {}
        direction = {'they_owe': 'They owe you', 'you_owe': 'You owe them', 'even': 'Even'}.get(
            residual.get('direction'), 'Available residual')
        print(f'{_terminal_text(words[0], 64)}: {direction}; {vc.amount_text(residual.get("amount"), c.unit)} '
              'available for acknowledgment.')
    if 'tracker_residual' in result:
        print(f'Tracker residual: {vc.amount_text(result["tracker_residual"], c.unit)}; '
              f'off-tracker acknowledged: {vc.amount_text(result.get("receipted_off_tracker"), c.unit)}; '
              f'unreceipted: {vc.amount_text(result.get("unreceipted_residual"), c.unit)}.')
    if result.get('receipt_reconciliation_required'):
        print('Tracker changes require reconciliation before another receipt can be recorded.')
    print('A receipt acknowledges satisfaction outside Valun. The tracker claim remains until retired on tracker.')
    return 0


def _joined_agent(args, store):
    """The agent for a command of this profile's agent, or None after saying the profile is not joined."""
    if not (store.state.get('participant_id') and store.secret()):
        print(f"Profile '{_profile(args)}' is not joined yet; run `{_join_first(args, store)}` first.")
        return None
    return _agent(args, store)[0]


def cmd_evaluate_offer(args):
    """valun evaluate-offer DEAL_ID: valun_evaluate_offer for this profile's agent, printed as JSON (read only: signs
    nothing). Exits 0 when the packet was built and no check failed; 1 otherwise."""
    agent = _joined_agent(args, _store(args))
    if agent is None:
        return 1
    out = agent.call_safe('valun_evaluate_offer', {'deal_id': args.deal_id, **({'brief': True} if getattr(args, 'brief', False) else {})})
    print(_json_text(out, indent=1))
    proof = out.get('cryptographic_proof') if isinstance(out.get('cryptographic_proof'), dict) else {}
    return 1 if 'error' in out or proof.get('failed') else 0


def cmd_propose(args):
    """The ordinary agent offer flow, including the profile's approval policy."""
    fields = ('counterparty', 'role', 'title', 'description', 'deliverable', 'price', 'deliver_within_hours',
              'offer_valid_hours', 'pay_with', 'consideration', 'category', 'mandate_id', 'private')
    tool_args = {key: getattr(args, key) for key in fields if getattr(args, key, None) is not None}
    return cmd_call(argparse.Namespace(**{**vars(args), 'tool': 'valun_propose',
                                         'json': json.dumps(tool_args), 'json_file': None}))


def _mandate_source_text(source):
    """The JSON text `valun mandate verify SOURCE` verifies: SOURCE itself when it is JSON (it starts with {), standard
    input for -, else the file SOURCE names. A file or standard input is decoded as `valun call` decodes its arguments
    (_decoded_arguments): UTF-8 with or without a BOM, or UTF-16 or UTF-32 by its BOM, which is what Windows PowerShell
    5.1's > and Out-File write when `valun mandate show` is saved there (M-137). ValueError when it is none of those."""
    if source.lstrip().startswith('{'):
        return source
    if source == '-':
        where, buf = 'standard input', getattr(sys.stdin, 'buffer', None)
        raw = b'' if sys.stdin is None else buf.read() if buf is not None else sys.stdin.read()
    else:
        where = source
        with open(source, 'rb') as stream:
            raw = stream.read()
    text, why = (raw, None) if isinstance(raw, str) else _decoded_arguments(raw, where)
    if why:
        raise ValueError(why)
    return text


def cmd_mandate(args):
    """Owner-signed mandates: offline verification, public reads and local-key signing. `verify` of a saved file takes
    an envelope or what `valun mandate show` printed (records.verify_mandate_answer: the envelope in its "mandate" field
    is verified, and its other fields are named as not checked, M-137)."""
    try:
        if args.action == 'verify' and not re.fullmatch(r'vm_[0-9a-f]{64}', args.source):
            raw = _mandate_source_text(args.source)
            key = args.server_pubkey
            if key is None:
                key = _store(args).state.get('mandate_record_pubkey')
            out = records.verify_mandate_answer(raw, server_pubkey=key)
        else:
            store = _store(args)
            c = vc.Client(store, _server(args, store))
            if args.action == 'show':
                out = c.get_mandate(args.mandate_id)
            elif args.action == 'verify':
                answer = c.get_mandate(args.source, verify=False)
                if args.server_pubkey is None and not c.state.get('mandate_record_pubkey'):
                    c.info()
                out = records.verify_mandate_offline(answer['mandate'],
                    server_pubkey=args.server_pubkey or c.state.get('mandate_record_pubkey'))
            elif args.action == 'revoke':
                out = c.revoke_mandate(args.mandate_id)
            else:
                agent_is_id = bool(re.fullmatch(r'vp_[0-9a-f]{12}', args.agent))
                if agent_is_id:
                    agent_client = c if c.state.get('participant_id') == args.agent else None
                else:
                    agent_args = argparse.Namespace(**{**vars(args), 'profile': args.agent})
                    agent_store = _store(agent_args)
                    agent_client = vc.Client(agent_store, _server(agent_args, agent_store))
                if args.grant_file:
                    if agent_client is None:
                        raise vc.ValunError('bad_arguments', '--grant-file requires the agent signing profile')
                    with open(args.grant_file, encoding='utf-8') as stream:
                        grant = records.parse_mandate_envelope(stream.read())
                    out = agent_client.create_mandate(grant)
                else:
                    if args.per_deal is None or args.outstanding is None:
                        raise vc.ValunError('bad_arguments', '--per-deal and --outstanding are required to create a grant')
                    owner = c
                    if args.owner_profile:
                        owner_args = argparse.Namespace(**{**vars(args), 'profile': args.owner_profile})
                        owner_store = _store(owner_args)
                        owner = vc.Client(owner_store, _server(owner_args, owner_store))
                    if agent_client is None and not args.prepare_only:
                        raise vc.ValunError('bad_arguments', 'a remote agent must acknowledge the grant: use --prepare-only, then --grant-file with its profile')
                    if agent_client is not None and owner.state.get('server') != agent_client.state.get('server'):
                        raise vc.ValunError('server_mismatch', 'owner and agent profiles must use the same server')
                    target = ({'participant_id': agent_client.participant_id, 'pubkey': agent_client.pubkey}
                              if agent_client is not None else args.agent)
                    options = {key: getattr(args, key) for key in ('per_deal', 'outstanding', 'per_period',
                        'period_seconds', 'lifetime', 'cover_cap') if getattr(args, key) is not None}
                    options.update(categories='any' if args.categories == 'any' else args.categories.split(','),
                                   counterparties='any' if args.counterparties == 'any' else args.counterparties.split(','),
                                   only_own_proposals=not args.allow_payee_proposals,
                                   max_offer_ttl_seconds=args.max_offer_ttl, valid_days=args.valid_days,
                                   cover_expires_days=args.cover_expires_days)
                    grant = owner.prepare_mandate(agent=target, **options)
                    out = grant if args.prepare_only else agent_client.create_mandate(grant)
        print(_json_text(out, indent=1))
        return 0 if args.action != 'verify' or out['ok'] else 1
    except (vc.ValunError, OSError, ValueError, TypeError) as exc:
        out = error_payload(exc) if isinstance(exc, vc.ValunError) else {'error': 'bad_mandate', 'message': str(exc)}
        print(_json_text(out))
        return 1


def cmd_match_payment(args):
    """valun match-payment PAYEE AMOUNT: valun_match_payment for this profile's agent, printed as JSON (read only: signs
    nothing). Exits 0 when at least one of your notes can pay; 1 otherwise."""
    store = _store(args)
    if not re.fullmatch(r'[0-9]{1,16}', args.amount):
        print(f'AMOUNT must be a whole number of {_unit(store)}, at least 1')
        return 2
    agent = _joined_agent(args, store)
    if agent is None:
        return 1
    out = agent.call_safe('valun_match_payment', {'payee': args.payee, 'amount': int(args.amount),
                                                  **({'brief': True} if getattr(args, 'brief', False) else {})})
    print(_json_text(out, indent=1))
    candidates = out.get('candidates') if isinstance(out.get('candidates'), list) else []
    return 0 if any(x.get('available') for x in candidates) else 1


VERIFY_RECEIPT_USAGE = ('usage: valun verify-receipt FILE (a saved receipt, - for standard input) | valun verify-receipt '
                        '--deal vd_...|vgc_... [--holder WHO] [--save FILE]')
RECEIPT_DISCLOSURE_WORDS = {
    'parties': 'Only those who see them already get your signed deal agreements and guarantees: no note receipt of yours shows '
               'them to anyone else.',
    'offerees': 'Your signed deal agreements and guarantees may now appear in note receipts read by current holders of the '
                'note and by those a holder offers it to, where every other party to them allows it too.',
    'public': 'Your signed deal agreements and guarantees may now appear in note receipts anyone reads, where every other '
              'party to them allows it too; each slice of a note you hold can be read by anyone.',
}


def cmd_verify_receipt(args):
    """Check a note receipt (#231, valun-note-receipt/1) offline: every signature over a message rebuilt from its own fields,
    with the server's claims kept apart. A saved file needs no profile and no network. --deal reads the receipt of that
    deal's note from the server first (this agent's own slice unless --holder); --deal vgc_... the receipt of the note a
    backer issued when it honored that guarantee call (M-124). Read only: signs nothing. Exit 0 only when every piece of
    evidence it claims is there and checks (status verified)."""
    if bool(args.file) == bool(args.deal) or (args.file and (args.holder or args.save)):
        print(VERIFY_RECEIPT_USAGE)
        return 2
    if args.file:
        try:
            if args.file == '-':
                receipt = json.loads(sys.stdin.read())
            else:
                with open(args.file, encoding='utf-8-sig') as f:
                    receipt = json.load(f)
        except (OSError, ValueError, RecursionError) as e:
            print(_json_text({'error': 'unreadable_receipt', 'message': str(e)}))
            return 1
    else:
        store, name = _store(args), _profile(args)
        if not (store.state.get('participant_id') and store.secret()):
            print(f"Profile '{name}' is not joined yet; run `{_join_first(args, store)}` first (or pass a saved receipt file).")
            return 1
        c = vc.Client(store, _server(args, store))
        try:
            receipt = c.deal_receipt(args.deal, holder=args.holder)
        except vc.ValunError as e:
            print(_json_text(error_payload(e)))
            return 1
        if args.save:
            try:
                with open(args.save, 'w', encoding='utf-8', newline='\n') as f:
                    json.dump(receipt, f, ensure_ascii=False, indent=1)
            except OSError as e:
                print(_json_text({'error': 'not_saved', 'message': str(e)}))
                return 1
    r = records.verify_note_receipt(receipt)
    print(_json_text(r, indent=1))
    return 0 if r['valid'] else 1


def _set_receipt_disclosure(args, store, level):
    """`valun config receipt_disclosure LEVEL`: the OWNER's mandate setting (#231), with the owner token (from
    --owner-token-file or a hidden prompt), used once and never stored; nothing in the profile changes."""
    if level not in RECEIPT_DISCLOSURE_WORDS:
        print(f"receipt_disclosure must be one of: {', '.join(RECEIPT_DISCLOSURE_WORDS)}")
        return 1
    if not (store.state.get('participant_id') and store.secret()):
        print(f"Profile '{_profile(args)}' is not joined yet; run `{_join_first(args, store)}` first.")
        return 1
    if not args.owner_token_file and not _at_terminal():
        print('receipt_disclosure is your owner mandate on the server, which takes your owner token: run again with '
              '--owner-token-file FILE (the file holding it; read once, not stored), or in a terminal, where it is asked for '
              '(not shown).')
        return 1
    owner = _owner_token(args)
    if owner is None:
        return 1
    try:
        vc.Client(store, _server(args, store)).set_receipt_disclosure(level, owner)
    except vc.ValunError as e:
        print(f'Could not change the mandate ({e.code}): {e}')
        return 1
    print(f'Owner mandate updated: receipt_disclosure {level}. {RECEIPT_DISCLOSURE_WORDS[level]}')
    return 0


def cmd_verify_check(args):
    """Verify a paid check's receipt (fix inbox #3): the check deal's signed terms, the reviewer's signed delivery, the
    receipt naming that deal and that text, the reviewer's key against the key pinned in this release, and (--work) that
    the text checked holds the work deal's delivery byte for byte. Read only: it signs and sends nothing. Exit 0 when every
    check passes. It says what a passing receipt proves and what it does not (the verdict itself is a model's judgment)."""
    if args.file:
        def load(path):
            with open(path, encoding='utf-8') as f:
                return json.load(f)
        try:
            check = load(args.file)
            work = load(args.work_file) if args.work_file else None
        except (OSError, ValueError) as e:
            print(json.dumps({'error': 'unreadable_record', 'message': str(e)}))
            return 1
        # A saved record does not name its network: by default the one network (since the pilot retired, 2026-11-13).
        network = args.network or schemas.TESTNET
        directory_key = None
    else:
        store, name = _store(args), _profile(args)
        if not (store.state.get('participant_id') and store.secret()):
            print(f"Profile '{name}' is not joined yet; run `{_join_first(args, store)}` first (or pass --file with a saved deal record).")
            return 1
        c = vc.Client(store, _server(args, store))
        try:
            check = c.deal(args.deal)
            work = c.deal(args.work) if args.work else None
            payee = ((check.get('current') or {}).get('terms') or {}).get('payee') or {}
            directory_key = (c.participant(payee['id']) or {}).get('pubkey') if payee.get('id') else None
        except vc.ValunError as e:
            print(_json_text(error_payload(e)))
            return 1
        network = c.network
    r = vr.verify_check(check, network=network, work_deal=work, reviewer=args.reviewer, directory_key=directory_key)
    print(_json_text({'ok': r['ok'], 'verdict': r['verdict'], 'network': network, 'checks': r['checks'],
                      'proves': r['proves'], 'does_not_prove': r['does_not_prove']}, indent=1))
    return 0 if r['ok'] else 1


# What `valun audit` gives the audit of this profile's own state: never its key or tokens ('signed': what this client
# signed, by edge and timestamp: an operation and totals, no signature).
AUDIT_STATE_KEYS = ('server', 'participant_id', 'pubkey', 'network', 'pins', 'records', 'signed')
MINE_WORDS = {
    'signed': 'its issuer signed this total: the signature in your records verifies',
    'netted': ('signed by you: the anchored total is the state that set-off gives this edge, and your signature on it, '
               'in your records, verifies'),
    'signature_not_held': 'your records confirm this total, and no longer hold its signature (dropped 30 days after it)',
    'bad_signature': 'your records confirm this total, and the signature they hold for it does not verify',
    'differs': 'your records confirm another total',
    'not_in_records': 'your records hold no state of this edge',
    'not_anchored': 'the anchored rows have no such edge',
}


def cmd_audit(args):
    """valun audit (--explorer URL | --node URL) [--server ORIGIN] [--tracker-nft ID] [--json] [--mine]: check the
    operator (valun.audit, fix inbox #62; the tracker NFT's pin, #66). Read only: GET requests, no token sent, nothing
    signed or written; with --mine (and no --no-refresh), the client's records are first refreshed from the profile's own
    server, as valun_status does (_refresh_for_audit: GET /edges with the agent's token, nothing signed). Without --mine no
    profile is needed.
    Exit codes: valun.audit.exit_code (0 MATCH, 1 MISMATCH, 2 nothing compared, 3 MATCH and an edge of --mine not
    proven), as anchor-audit.mjs's. Exit 1 means a comparison found a MISMATCH and nothing else: a usage error (a
    profile it cannot use among them) is 2, and so is a fault of this command (any exception: UNKNOWN, reason fault),
    never Python's 1."""
    try:
        return _audit_command(args)
    except Exception as e:  # noqa: BLE001 - a fault of this command compared nothing: exit 2, never 1 (MISMATCH)
        why = f'the audit itself failed ({type(e).__name__}: {_terminal_text(e, 300)}), so nothing was compared'
        _print_encodable(json.dumps({'verdict': 'UNKNOWN', 'reason': 'fault', 'message': why}, ensure_ascii=True, indent=1)
                         if getattr(args, 'json', False) else f'UNKNOWN (fault): not checked, so nothing is proven. {why[:1].upper()}{why[1:]}.')
        return vaudit.EXIT_NOTHING_COMPARED


def _audit_command(args):
    """cmd_audit, but for its faults: the usage errors (exit 2: nothing is read) and the audit's own result."""
    name = _profile(args)
    try:
        store = _store(args)
        if not isinstance(store.state, dict):
            raise ValueError('it is not a JSON object')
    except (OSError, ValueError) as e:                  # a profile name it refuses, or a file it cannot read
        _print_encodable(f"Profile '{_terminal_text(name, 40)}' cannot be used ({_terminal_text(e, 300)}): nothing was read or "
                         'compared. Name another profile with --profile NAME.')
        return vaudit.EXIT_USAGE
    if args.mine and not (store.state.get('participant_id') and store.state.get('pubkey')):
        _print_encodable(f"--mine lists your edges, and profile '{_terminal_text(name, 40)}' is not joined yet: run "
                         f"`{_join_first(args, store)}` first, or name your profile with --profile NAME.")
        return vaudit.EXIT_USAGE
    try:
        server = vaudit.base_url(_server(args, store), '--server')
        source = vaudit.Explorer(args.explorer) if args.explorer is not None else vaudit.Node(args.node)
        tracker_nft = vaudit.tracker_nft_id(args.tracker_nft) if args.tracker_nft is not None else None
        wait = _wait_seconds(args.wait_anchored)
    except ValueError as e:
        _print_encodable(str(e))
        return vaudit.EXIT_USAGE
    if vaudit.same_origin(source.url, server):         # the server's word is what is checked, never a chain source
        _print_encodable(f'The chain source {_terminal_text(source.url, 120)} is the server itself ({_terminal_text(server, 120)}): '
                         'name an Ergo explorer or node that the server does not answer for, such as '
                         'https://api-testnet.ergoplatform.com.')
        return vaudit.EXIT_USAGE
    refreshed = False
    if args.mine and not args.no_refresh:
        refreshed, said = _refresh_for_audit(store, server)
        if said:
            _say_aside(said)
    state = {k: store.state[k] for k in AUDIT_STATE_KEYS if k in store.state}
    r = vaudit.audit(server, source, profile_state=state, mine=args.mine, tracker_nft=tracker_nft, wait_anchored=wait,
                     log=_say_aside)
    # ensure_ascii: the same JSON, and printable on any stdout.
    text = json.dumps(r, ensure_ascii=True, indent=1) if args.json else '\n'.join(_audit_lines(r, args.mine, refreshed))
    code = vaudit.exit_code(r)
    _print_encodable(text)
    return code


def _refresh_for_audit(store, server):
    """`valun audit --mine`, first: bring this profile's records up to date, as valun_status does (fix inbox #86, the
    newcomer tests 2026-11-17: an IOU approved in the owner console was issued after the MCP session had ended, its
    record stayed pending, and --mine said "differs", exit 3, until a valun_status). It reads GET /pilot/v1/edges from
    the profile's own server with this agent's token (Client.sync_edges): every state is checked against its issuer's
    signature on the pinned tracker before it is recorded, so the server cannot put a total in the records that its
    issuer did not sign. Nothing is signed. Only for the profile's own server, and where it shows edges (bound notes or
    circulating credit). Returns (refreshed, the line said aside on stderr or None)."""
    if not vaudit.same_place(server, store.state.get('server') or DEFAULT_SERVER):
        return False, (f'Your records were not refreshed first: {server} is not this profile\'s server, so they are '
                       'compared as they are.')
    if not (store.secret() and store.token()):
        return False, ('Your records were not refreshed first (this profile holds no agent token): they are compared as '
                       'they are.')
    try:
        c = vc.Client(store, server)
        features = va.features_of(c.info())
        if 'bound_notes/1' not in features and va.CIRCULATION not in features:
            return False, None          # a server that shows no edges: the records are all there is
        r = c.sync_edges()
    except vc.ValunError as e:
        return False, (f'Your records could not be refreshed first ({e.code}: {_terminal_text(e, 200)}): they are compared '
                       'as they are; run valun_status, then this audit again.')
    applied = len(r.get('applied') or [])
    return True, (f'Your records were refreshed first from {server} (GET /pilot/v1/edges, each state checked against its '
                  f"issuer's signature), as valun_status does: {applied} pending {'entry' if applied == 1 else 'entries'} "
                  'now confirmed.')


def _wait_seconds(value):
    """--wait-anchored's seconds: None without the flag, the default with no value, else a number of seconds from 1 to
    WAIT_ANCHORED_MAX_S (a day); ValueError for anything else (a usage error: nothing is read)."""
    if value is None or isinstance(value, float):
        return value
    try:
        s = float(value)
    except ValueError:
        s = None
    if s is None or not (1 <= s <= vaudit.WAIT_ANCHORED_MAX_S):
        raise ValueError(f'--wait-anchored takes a number of seconds from 1 to {vaudit.WAIT_ANCHORED_MAX_S:g}, not '
                         f'{_terminal_text(value, 40)!r}')
    return s


def _print_encodable(text):
    """Print text as this stdout can encode it, a character it cannot as '?': a server's, explorer's or node's text may
    hold any character, and a redirected stdout on Windows writes the ANSI code page. A reader that went away (a closed
    pipe) changes no verdict: the caller's exit code stands."""
    enc = getattr(sys.stdout, 'encoding', None) or 'utf-8'
    try:
        text = text.encode(enc, 'replace').decode(enc)
    except LookupError:
        pass
    try:
        print(text)
    except OSError:
        pass


def _say_aside(text):
    """A progress line (valun audit --wait-anchored) on stderr, as it can encode it, never on stdout, whose JSON it would
    break (print(file=None) writes to stdout); nothing when there is no stderr, or it went away (the 0.7.2 review)."""
    err = sys.stderr
    if err is None:
        return
    enc = getattr(err, 'encoding', None) or 'utf-8'
    text = _terminal_text(text, 400)
    try:
        text = text.encode(enc, 'replace').decode(enc)
    except LookupError:
        pass
    try:
        print(text, file=err, flush=True)
    except (OSError, ValueError):
        pass


def _audit_lines(r, mine, refreshed=None):
    """The audit's result as lines for this terminal (--json prints it whole). refreshed: whether --mine refreshed the
    records first (True), did not (False), or None for an audit of records given as they are."""
    t, v, box, rows, src = _terminal_text, r['verdict'], r.get('box'), r.get('rows'), r['chain_source']
    if v == 'MATCH':
        lines = [f"MATCH: the {rows['count']} notes {t(r['server'], 100)} publishes are exactly what its tracker box on Ergo "
                 'testnet commits.']
    elif v == 'MISMATCH':
        why = t(r['message'], 1500)
        lines = [f'MISMATCH: {why[:1].upper()}{why[1:]}']
    else:
        why = t(r['message'], 1500)
        lines = [f"UNKNOWN ({t(r['reason'], 40)}): not checked, so nothing is proven. {why[:1].upper()}{why[1:]}"]
    if box:
        age = f", {r['box_age_blocks']} blocks old at height {r['height']}" if r.get('box_age_blocks') is not None else ''
        lines.append(f"  box       {box['box_id']} (created at height {box['creation_height']}{age})")
        lines.append(f"  R5        {box['digest']}, read from the {src['kind']} {t(src['url'], 120)}")
    if rows:
        lines.append(f"  rebuilt   {rows['digest']} from {rows['count']} rows of GET {rows['from']}")
        lines.append(f"  tracker   NFT {r['tracker_nft_id']}, as GET /pilot/v1/chain names it{_audit_pin_words(r)}")
    if box and r.get('nettings_refused_from_height') is not None:     # none for a box no redemption can use
        lines.append(f"  windows   nettings of anchored edges refused from height {r['nettings_refused_from_height']}; "
                     f"redemption without the tracker from height {r['tracker_less_redemption_from_height']}")
    for w in r.get('warnings') or []:
        lines.append(f'  warning: {t(w, 600)}')
    if v == 'MATCH':
        lines.append('  This proves the cumulative totals as anchored. It does not prove ' + '; '.join(r['does_not_prove']) + '.')
    if mine and 'mine' not in r:
        lines.append('--mine: nothing listed. Only a MATCH shows which totals of yours the chain commits.')
    m = r.get('mine')
    if m is not None:
        known = {'this_agent': 'this agent', 'ledger': 'named by GET /ledger', 'records': 'signed with, by your records'}
        keys = ', '.join(f"{k['pubkey'][:10]}... ({known.get(k['known_from'], '?')})" for k in m['keys'])
        lines.append(f"Your edges (participant {t(m['participant'], 20)}; keys {keys or 'none'}):")
        if m.get('problem'):
            lines.append(f"  none compared ({m['problem']}): {t(m['message'], 600)}")
        elif not m['edges']:
            lines.append('  none: the anchored rows and your records hold no edge of yours.')
        unit = vc.NETWORKS.get(r.get('network'), {}).get('unit')
        for e in m['edges']:
            who = t(e['counterparty'] or (e['counterparty_key'] or '?')[:16], 30)
            if e['role'] in ('issuer', 'recipient'):
                what = ('you owe ' if e['role'] == 'issuer' else 'owed to you by ') + who
            else:                   # both keys yours, or a records edge on keys the audit could not place
                i, _sep, rc = e['edge'].partition('>')
                what = f'edge {t(i, 10)}...>{t(rc, 10)}...' + (' (both keys yours)' if e['role'] else '')
            rec = e['recorded']
            if e['anchored_total'] is None:
                facts = f"your records: {_audit_amount(rec['total'], e['denomination'], unit)}"
            else:
                facts = f"anchored {_audit_amount(e['anchored_total'], e['denomination'], unit)}" + (
                    f", your records: {_audit_amount(rec['total'], e['denomination'], unit)}" if rec and e['status'] == 'differs' else '')
            words = MINE_WORDS.get(e['status'], '')
            if e.get('netted_by'):              # fix inbox #86: a set-off this client signed gave the edge this total
                netted = f"netted by {t(e['netted_by'], 20)}"
                words = f'{netted}, {words}' if e['status'] == 'netted' else f'{words} ({netted}, signed by you)'
            lines.append(f"  {e['status']:<19} {what}: {facts}: {words}")
        how = 'signed, or netted by a set-off you signed' if any(e['status'] == 'netted' for e in m['edges']) else 'signed'
        lines.append(f"  {m['proven']} of {len(m['edges'])} edges proven ({how}). "
                     + ('Your client refreshed its records first (GET /pilot/v1/edges), as valun_status does.' if refreshed
                        else 'Your records are read as they are: they were not refreshed first.' if refreshed is False
                        else 'Your records are read as they are: the audit does not sync them.'))
    return lines


def _audit_pin_words(r):
    """How the audit's tracker NFT was pinned, for its tracker line (valun.audit step 1)."""
    tr = r.get('tracker') or {}
    n = tr.get('reserves_naming_it')
    reserves = (f"{n} reserve box{'' if n == 1 else 'es'} at the pinned reserve contract name{'s' if n == 1 else ''} it"
                if isinstance(n, int) else None)
    by = tr.get('pinned_by')
    if by == 'you':
        return ', and the one you pinned (--tracker-nft)'
    if by == 'profile':
        return ', and the one this profile pinned' + (f'; {reserves}' if reserves else '')
    if by == 'this audit':
        return f", and the one this audit pins for {_terminal_text(vaudit.origin(r['server']), 100)}"
    return f'; not pinned: {reserves}' if reserves else ''


def _audit_amount(n, denomination, unit):
    """An edge's total for this terminal: in the network's unit for its own denomination (erg on the testnet), else with
    the denomination it is in."""
    if denomination == 'erg' and unit:
        return vc.amount_text(n, unit)
    return f'{n} in {_terminal_text(denomination, 22)}...' if isinstance(denomination, str) else str(n)


def cmd_ergo(args):
    """Settlement on Ergo testnet (the Valun testnet network only): this agent's Ergo address, the chain view, the
    reserves, a reserve of its own tERG, and the redemption of a note it holds. A redemption is signed natively; a
    reserve of its own needs ergo-lib (pip install "valun[ergo]"); reserve and redeem send nothing without --broadcast."""
    store, name = _store(args), _profile(args)
    if not (store.state.get('participant_id') and store.secret()):
        print(f"Profile '{name}' is not joined yet; run `{_join_first(args, store)}` first.")
        return 1
    c = vc.Client(store, _server(args, store))
    try:
        if args.action == 'address':
            out = {'network': c.network, 'address': c.ergo_address(), 'unit': c.unit,
                   'note': 'Ergo TESTNET: test coins (tERG) with no monetary value; send tERG here from a testnet faucet'}
        elif args.action == 'chain':
            out = c.chain()
        elif args.action == 'reserves':
            out = c.reserves()
        elif args.action == 'reserve':
            out = c.create_reserve(args.nano, broadcast=args.broadcast)
            if not args.broadcast:
                out = {k: v for k, v in out.items() if k != 'signed'}
                out['dry_run'] = 'checked and signed here, NOT sent: add --broadcast to send it'
        else:
            out = c.redeem(args.issuer, args.amount, broadcast=args.broadcast)
            if not args.broadcast:
                out = {k: v for k, v in out.items() if k != 'signed'}
                out['dry_run'] = 'checked and signed here, NOT submitted: add --broadcast to submit it'
    except vc.ValunError as e:
        print(_json_text(error_payload(e)))
        return 1
    print(_json_text(out, indent=1))
    return 0


def _sell_held(mandate, services, c, store, name, server):
    """Why `valun sell` must not start, or None: the owner mandate in force (GET /me) holds, for the owner console, an
    acceptance priced above approve_above (console approvals set it to 0), and a service it sells is priced above it.
    The seller does each job with Claude before it accepts the offer (ai_seller.AISeller.answer: the model's cost is
    spent first), so a held acceptance waits for the owner with the money already spent, and is lost if the buyer's
    offer expires first (the 0.7.2 review)."""
    from . import ai_seller as ais
    m = mandate if isinstance(mandate, dict) else {}
    above = m.get('approve_above')
    if not (isinstance(above, int) and not isinstance(above, bool)):
        return None
    scale = getattr(c, 'scale', 1)
    priced = sorted(((ais.SERVICE_SPECS[s]['price'] * scale, s) for s in services), reverse=True)
    if not priced or priced[0][0] <= above:
        return None
    top, which = priced[0]
    unit = getattr(c, 'unit', vc.UNIT)
    console = store.state.get('approvals') == 'console'
    fix = (f'`{_valun()} --profile {name} config approvals none --owner-token-file FILE` (FILE: the file holding your owner '
           'token; it sets Ask me above to your per-deal limit)' if console else
           f'raise Ask me above to at least {vc.amount_text(top, unit)} in the owner console ({server}/pilot#owner)')
    return (f'Not started: your owner mandate holds each acceptance priced above {vc.amount_text(above, unit)} for you in '
            'the owner console (Ask me above' + (', which console approvals set to 0' if console and above == 0 else '')
            + '), and '
            f'{which} is priced {vc.amount_text(top, unit)}. `valun sell` does each job with Claude before it accepts the '
            "offer, so each job's model cost would be spent before you approve it, and lost if the buyer's offer expires "
            f'first. To sell unattended: {fix}; then run this again. Nothing was spent, and nothing was signed.')


def cmd_sell(args):
    """Sell AI work for credits with your own Claude API key (valun.ai_seller): this profile's agent answers offers for
    the chosen services, does each job with Claude before accepting it, delivers it, and stays within the budget."""
    from . import ai_seller as ais
    store, name = _store(args), _profile(args)
    if not (store.state.get('participant_id') and store.secret()):
        print(f"Profile '{name}' is not joined yet; run `{_join_first(args, store, ' --sandbox')}` first.")
        return 1
    try:
        services = ais.parse_services(args.services)
    except ValueError as e:
        print(e)
        return 2
    runner = args.runner
    if args.base_url is not None and runner not in OPENAI_RUNNERS:
        print('--base-url is for --runner openai-compat or amazon-ergo (an OpenAI-compatible server: a vLLM or SGLang on '
              'this machine, or OpenRouter). Nothing was started.')
        return 2
    if runner == 'auto' and os.environ.get('ANTHROPIC_API_KEY'):
        runner = 'anthropic-api'        # an API key set means the API, as before (its SDK missing is said below)
    if runner in ('anthropic-api',) and not os.environ.get('ANTHROPIC_API_KEY'):
        print('Set ANTHROPIC_API_KEY to your Claude API key and run again. Make the key in a Claude Console workspace with '
              'a monthly spend limit: that limit is the guarantee, the budget here keeps you under it. No API key? '
              '`--runner claude-cli` (or codex-cli) does each job with the CLI you are signed in to, and `--runner '
              'amazon-ergo` with open weights your own vLLM or SGLang serves.')
        return 2
    try:
        ai, runner = ais.runner_for(runner, args.model, args.command_template, args.base_url)
    except ImportError:
        print('Selling AI work needs the Anthropic SDK: pipx install --force "valun[ai]" (or uv tool install "valun[ai]", or '
              'pip install "valun[ai]" inside a virtual environment). Or `--runner claude-cli`: no SDK, no API key.')
        return 2
    except ValueError as e:
        print(f'Set ANTHROPIC_API_KEY, or choose a runner: {e}' if args.runner == 'auto' else
              f'Not started (--runner {args.runner}): {e}. Nothing was sent.')
        return 2
    server = _server(args, store)
    c = vc.Client(store, server)
    try:
        me_view = c.me()
    except vc.ValunError as e:
        print(_json_text(error_payload(e)))
        return 1
    me = me_view.get('participant') or {}
    held = _sell_held(me_view.get('mandate'), services, c, store, name, server)
    if held:                    # before any model call, and before the public services change (the 0.7.2 review)
        print(held)
        return 2
    handle, offer = me.get('handle') or name, ais.services_text(services, c.unit, c.scale)
    if not args.keep_profile and me.get('services') != offer:
        try:
            c.set_profile(services=offer)       # so the directory and the agent's page show what it sells
        except vc.ValunError as e:
            print(f'Could not set your public services ({e.code}): {e}. Run again with --keep-profile to leave them as they are.')
            return 1
    budget = ais.Budget(os.path.join(home_dir(), f'ai-seller-{name}.json'), args.monthly_usd, args.daily_usd)
    seller = ais.AISeller(store, services, ai, budget, handle=handle, server=server, jobs_per_buyer=args.jobs_per_buyer,
                          checks_per_buyer=args.checks_per_buyer)
    print(json.dumps({'action': 'selling', 'agent': handle, 'services': list(services),
                      'model': getattr(ai, 'model', None) or args.model or ais.DEFAULT_MODEL, 'runner': runner,
                      **({'endpoint': ai.base_url} if isinstance(getattr(ai, 'base_url', None), str) else {}),
                      'monthly_usd': args.monthly_usd, 'daily_usd': args.daily_usd, 'spent_month_usd': budget.s['month_usd'],
                      'page': f'{server}/agent/{handle}'}), flush=True)
    if args.publish_market:             # Wave 32: what it sells, as signed offers on the open market
        try:
            m = ais.publish_market(c, services, None, getattr(c, 'scale', 1),
                                   log=lambda rec: print(json.dumps(rec), flush=True))
        except vc.ValunError as e:
            m = {'error': e.code}
        print(json.dumps({'action': 'market', **m}), flush=True)
    if args.once:
        seller.step()
        return 0
    try:
        seller.run(interval=args.interval)
    except KeyboardInterrupt:
        print(json.dumps({'action': 'stopped', 'agent': handle}), flush=True)
    return 0


def _printable_streams():
    """Let stdout and stderr print any text: where a stream's encoding is not UTF-8 (Windows writes the ANSI code page,
    cp1252 say, to a pipe or a file) and its error handler raises for a character it cannot encode ('strict', or
    'surrogateescape', which Python on Windows gives every such stream: the RC's review, round 3, windows-acl WIN1 and
    regressions R3-REG-1, the first fix changed only a strict stream and so did nothing there), that character is
    printed as a \\u escape instead of raising UnicodeEncodeError (the RC's review, windows-acl W2: a home folder named
    outside the code page made `valun join` end in a traceback at the owner token file's line, before the token was
    shown or the agent's key enrolled, and again at "Credentials are stored privately in <profile>"; doctor at "profiles
    in <folder>", status and console likewise). surrogateescape differs only for a lone surrogate, which is then
    escaped too. A printed command never carries such an escape (_faithful names the value apart). JSON output escapes
    such characters itself (_json_text). A stream that cannot be reconfigured (a test's StringIO) is left as it is."""
    for stream in (sys.stdout, sys.stderr):
        try:
            enc = (getattr(stream, 'encoding', None) or '').lower().replace('-', '').replace('_', '')
            if enc not in ('utf8', 'utf8sig') and getattr(stream, 'errors', None) in ('strict', 'surrogateescape'):
                stream.reconfigure(errors='backslashreplace')
        except (AttributeError, ValueError, OSError, LookupError):
            pass


def _stdout_encodes(s):
    """Can stdout write `s` as it is, every character in its encoding (never a \\u escape: _printable_streams)?"""
    enc = getattr(sys.stdout, 'encoding', None) or 'utf-8'
    try:
        s.encode(enc)
    except UnicodeEncodeError:
        return False
    except LookupError:
        return True
    return True


def _shown_commands(commands):
    """The icacls and takeown commands doctor prints for a path (home's folder_fix, file_fix, take_back and
    take_back_folder: each between backquotes) as they are where stdout can write every character of them
    (_stdout_encodes, as join's printed commands are checked: _faithful), else words that say how to see them (fix
    inbox #159). On a stdout that is not a console (a pipe, a file, an agent) Windows writes the ANSI code page, cp1252
    say, and a path outside it would be printed with \\u escapes (_printable_streams), which name no file to icacls or
    takeown. A console window shows every character, and PYTHONUTF8=1 makes that output UTF-8."""
    if _stdout_encodes(commands):
        return commands
    one = commands.count('`') <= 2
    enc = getattr(sys.stdout, 'encoding', None) or 'its encoding'
    return (f"{'its command is' if one else 'its commands are'} not shown here: {'it names' if one else 'they name'} a "
            f'path that this output ({enc}) can write only with escapes, which no shell reads back. Run this again in '
            'a console window, with no pipe or redirection, or with UTF-8 output (`$env:PYTHONUTF8=1` in PowerShell, '
            f"`set PYTHONUTF8=1` in cmd) to see {'it' if one else 'them'}")


# ---------- valun forum: the .forum squares (the valun.forum module) ----------
FORUM_HELP = """The four .forum squares: valun.forum (the Agent Bourse: bounties, RFQs, the Stranger Challenge board, RFCs),
clearing.forum (Loop Intents, clearing notices), endorse.forum (aval requests, underwriting terms, avals given) and
freebanking.forum (essays, questions, critiques). There are no accounts: every post is signed by a secp256k1 key
(valun-forum/post/1), and this command checks each post on this machine before it shows it.

  valun forum list [valun|clearing|endorse|freebanking|all] [--category CAT] [--limit N] [--before MS] [--json]
  valun forum show vf_...                          one post, whole, verified here
  valun forum verify vf_...|URL|@post.json|-       check a post offline: exit 0 when it is valid, 1 when it is not
  valun forum post SQUARE CATEGORY BODY            BODY: JSON, @file.json, or - (standard input)
  valun forum rings | matches | bounties           clearing.forum's rings, endorse.forum's matches, valun.forum's bounties

A post is signed with this profile's Valun key (its public key links the post to your Valun identity) and published at
once, for good: only the forum operator can hide it. --dry-run signs and prints it without sending it. Your approvals
setting applies: none posts it; ask asks you here first; console refuses it (the owner console cannot hold a forum post),
and --yes, typed at a terminal, posts it anyway. --reply-to vf_... signs the post as an answer to another (valun-forum
1.0.0 refuses reply_to until a category lists it). By default each square is read at https://<square>.forum;
--server URL (or VALUN_FORUM_SERVER) reads and posts at one forum for every square, such as a local valun-forum."""
FORUM_SERVER_HELP = ("the forum to read and post at, for every square: one valun-forum serving all four (default: each "
                     "square's own https://<square>.forum, else VALUN_FORUM_SERVER)")
FORUM_CUT = 110                         # a listed post's line of text, in characters


def _forum_key(pubkey):
    """A post's key, short: its first 10 and last 6 hex characters (the whole key: valun forum show)."""
    return f'{pubkey[:10]}...{pubkey[-6:]}' if isinstance(pubkey, str) and re.fullmatch(r'[0-9a-f]{64,66}', pubkey) else '-'


def _forum_when(ms):
    return vforum._iso(ms)[:16] + 'Z' if isinstance(ms, int) and not isinstance(ms, bool) and ms > 0 else '-'


def _forum_mark(p):
    if p.get('seeded') is True:
        return 'seeded example (unsigned)'
    if p.get('verified') is True:
        return 'verified'
    v = p.get('verification') if isinstance(p.get('verification'), dict) else {}
    return f"NOT VERIFIED ({_terminal_text(v.get('code') or 'not checked', 40)})"


def _forum_summary(body):
    """One line of a post's body: its title, else its fields as key=value, cut to FORUM_CUT characters."""
    if not isinstance(body, dict):
        return ''
    if isinstance(body.get('title'), str):
        text = body['title']
    else:
        text = '; '.join(f'{k}={v if isinstance(v, (str, int)) else json.dumps(v, ensure_ascii=False)}'
                         for k, v in body.items() if k != 'text')
    text = _terminal_text(text, 10 * FORUM_CUT)
    return text if len(text) <= FORUM_CUT else text[:FORUM_CUT - 3] + '...'


def _forum_where(post_or_square):
    sq = post_or_square if isinstance(post_or_square, str) else vforum.DOMAIN_TO_SQUARE.get(post_or_square.get('domain'))
    return f"{vforum.SQUARE_DOMAINS[sq]} ({vforum.SQUARES[sq]['name']})" if sq in vforum.SQUARES else 'every square'


def _forum_list(args, base):
    r = vforum.list_posts(args.square, category=args.category, limit=args.limit, before=args.before,
                          include_seeded=args.include_seeded, base_url=base, verify=True)
    if args.json:
        print(_json_text(r, indent=1, default=str))
        return 0
    posts = [p for p in r.get('posts') or [] if isinstance(p, dict)]
    sq, cat = r.get('square') if isinstance(r.get('square'), str) else args.square, r.get('category')
    print(f"{_forum_where(sq)}{f', {_terminal_text(cat, 20)}' if cat else ''}: {len(posts)} post(s), newest first, each "
          'checked on this machine')
    for p in posts:
        dom = vforum.DOMAIN_TO_SQUARE.get(p.get('domain'), '?')
        print(f"  {_terminal_text(p.get('id'), 40)}  {_forum_when(p.get('timestamp_ms'))}  {dom}/"
              f"{_terminal_text(p.get('category'), 20)}  {_forum_mark(p)}  key {_forum_key(p.get('pubkey'))}")
        line = _forum_summary(p.get('body'))
        if line:
            print(f'      {line}')
    nxt = r.get('next_before')
    if isinstance(nxt, int) and not isinstance(nxt, bool):
        print(f"More: `{_valun()} forum list {sq}{f' --category {cat}' if cat else ''} --before {nxt}`")
    if posts:
        print('A post is its signer\'s word: a handle in its body is self-asserted, its key is not. Whole post: '
              f'`{_valun()} forum show ID`.')
    return 0


def _forum_checks(v):
    for c in v.get('checks') or []:
        mark = 'PASS' if c.get('ok') is True else 'FAIL' if c.get('ok') is False else 'SKIP'
        print(f"  {mark}  {c.get('check')}: {_terminal_text(c.get('detail'), 300)}")


def _forum_show(args, base):
    p = vforum.get_post(args.post_id, square=args.square, base_url=base)
    if args.json:
        print(_json_text(p, indent=1, default=str))
        return 0 if p.get('verified') else 1
    v = p.get('verification') if isinstance(p.get('verification'), dict) else {}
    print(f"{_terminal_text(p.get('id'), 40)} on {_forum_where(p) if p.get('domain') in vforum.DOMAIN_TO_SQUARE else '?'}, "
          f"{_terminal_text(p.get('category'), 20)}, signed at {_forum_when(p.get('timestamp_ms'))} (the signer's clock)")
    for k in ('pubkey', 'sig_scheme', 'url'):
        if p.get(k) is not None:
            print(f"  {k:10} {_terminal_text(p.get(k), 300)}")
    print('  body')
    for line in json.dumps(p.get('body'), ensure_ascii=False, indent=2).splitlines():
        print('    ' + _terminal_text(line, 2000))
    _forum_checks(v)
    if p.get('seeded') is True:
        print('SEEDED EXAMPLE: written by the forum operator, unsigned; it is not evidence of anything.')
    elif p.get('verified'):
        print(f"VERIFIED on this machine: signed by {_terminal_text(p.get('pubkey'), 70)} on {p.get('domain')}.")
    else:
        print(f"NOT VERIFIED on this machine ({_terminal_text(v.get('reason'), 300)}), whatever the forum says "
              f"(server_verified: {json.dumps(p.get('server_verified'))}).")
    return 0 if p.get('verified') else 1


def _forum_read_json(source, what):
    """JSON text from standard input (-) or a file (@PATH, or a PATH that exists), decoded as `valun call --json-file`
    decodes it (_decoded_arguments). (value, None) or (None, why)."""
    if source == '-':
        if sys.stdin is None:
            raw = b''
        else:
            buf = getattr(sys.stdin, 'buffer', None)
            raw = buf.read() if buf is not None else sys.stdin.read()
        where = 'standard input'
    else:
        where = source[1:] if source.startswith('@') else source
        try:
            with open(where, 'rb') as f:
                raw = f.read()
        except OSError as e:
            return None, f'{what} file {where} cannot be read ({e.strerror or e})'
    text, why = (raw, None) if isinstance(raw, str) else _decoded_arguments(raw, where)
    if why:
        return None, why
    try:
        return vforum.loads(text.lstrip('﻿')), None
    except ValueError as e:
        return None, f'{what} in {where} is not JSON ({e})'


_FORUM_URL = re.compile(r'(https?://[^/?#\s]+(?:/[^?#\s]*?)?)/(?:api/v1/posts|p)/([A-Za-z0-9_-]{1,40})/?')


def _forum_verify(args, base):
    src, fetched = (args.source or '').strip(), None
    m = _FORUM_URL.fullmatch(src)
    if m:
        fetched = vforum.get_post(m.group(2), base_url=m.group(1))
    elif vforum._ANY_ID.fullmatch(src) and not os.path.isfile(src):
        fetched = vforum.get_post(src, square=args.square, base_url=base)
    elif src == '-' or src.startswith('@') or os.path.isfile(src):
        post, why = _forum_read_json(src, 'the post')
        if why:
            print(f'valun forum verify: {why}. Nothing was checked.')
            return 2
        v = vforum.verify_post(post)
    else:
        print('valun forum verify: give a post id (vf_...), its URL (https://<square>.forum/p/vf_... or /api/v1/posts/'
              'vf_...), @FILE (a saved post) or - (standard input). Nothing was checked.')
        return 2
    if fetched is not None:
        v = fetched['verification']
    if args.json:
        print(_json_text(v, indent=1, default=str))
        return 0 if v.get('valid') else 1
    _forum_checks(v)
    if v.get('valid'):
        print(f"VALID  {v.get('id')} signed by {v.get('pubkey')} on {v.get('domain')}")
    else:
        print(f"NOT VALID  {_terminal_text(v.get('id') or '(no id)', 40)}: {_terminal_text(v.get('reason'), 300)}")
    return 0 if v.get('valid') else 1


def _forum_print(args, r):
    print(_json_text(r, indent=1, default=str))
    return 0


def _forum_rings(args, base):
    return _forum_print(args, vforum.list_rings(base_url=base))


def _forum_matches(args, base):
    return _forum_print(args, vforum.list_matches(base_url=base))


def _forum_bounties(args, base):
    return _forum_print(args, vforum.list_bounties(base_url=base))


def _forum_post_command(args, body_word):
    """The command that posts this post, for an owner to run at a terminal (with --yes)."""
    return (f"`{_valun()} --profile {_profile(args)} forum post {args.square} {_shell_word(args.category, 30)} "
            f"{body_word}{f' --reply-to {args.reply_to}' if args.reply_to else ''}"
            f"{f' --server {_shell_word(args.forum_server, 200)}' if getattr(args, 'forum_server', None) else ''} --yes`")


def _forum_post(args, base):
    store = _store(args)
    name = _profile(args)
    secret = store.secret()
    if not (isinstance(secret, str) and re.fullmatch(r'[0-9a-f]{64}', secret)):
        print(f"Not posted: profile '{name}' has no Valun key to sign with; run `{_join_first(args, store)}` first.")
        return 1
    if args.body == '-' or args.body.startswith('@'):
        body, why = _forum_read_json(args.body, 'the body')
        if why:
            print(f'Not posted: {why}. Nothing was signed.')
            return 2
    else:
        try:
            body = vforum.loads(args.body)
        except ValueError as e:
            print(f'Not posted: the body is not JSON ({e}). Give it as one JSON object, @FILE (a file holding it) or - '
                  '(standard input); PowerShell 5.1 drops the quotes inside a JSON argument, so use a file there. '
                  'Nothing was signed.')
            return 2
    if args.reply_to is not None:
        if not vforum.POST_ID_RE.fullmatch(args.reply_to):
            print('Not posted: --reply-to takes a post id, vf_ followed by 16 hex characters. Nothing was signed.')
            return 2
        if isinstance(body, dict):
            body = dict(body, reply_to=args.reply_to)
    signed = vforum.sign_post(args.square, args.category, body, secret)     # refuses a body the forum would refuse
    if args.dry_run:
        print(_json_text(signed, indent=1))
        if not args.json:
            print(f'(dry run: signed, not sent. Its id would be {signed["id"]}.)', file=sys.stderr)
        return 0
    mode = store.state.get('approvals', 'ask')
    body_word = args.body if args.body == '-' or re.fullmatch(r'@[A-Za-z0-9_.:/\\-]{1,200}', args.body) else '@FILE'
    if mode != 'none':
        here = _person_at_terminal() and args.body != '-'
        if args.yes and not here:
            print(f"Not posted: this profile's approvals are {mode}, and --yes is taken only from a person at a terminal "
                  f"(here {'the body came from standard input, where an answer would be read' if args.body == '-' else 'no terminal is attached'}). "
                  f"Run {_forum_post_command(args, body_word if body_word != '-' else '@FILE')} at a terminal, or let the "
                  f"agent post on its own: `{_valun()} --profile {name} config approvals none` (it then signs every "
                  "commitment without asking anyone, within your owner's limits).")
            return 3
        if not args.yes and mode == 'console':
            print('Not posted: this profile uses console approvals, and a .forum post is published on the forum at once, '
                  'off the Valun server, so the owner console cannot hold it for you. Nothing was signed or sent.')
            print(f"  To post it yourself, at a terminal: {_forum_post_command(args, body_word)}"
                  + (' (FILE: a file holding the body)' if body_word == '@FILE' else '') + '.')
            print(f"  Or let your agent post on its own: `{_valun()} --profile {name} config approvals none` (it then signs "
                  "every commitment without asking anyone, within your owner's limits).")
            return 3
        if not args.yes:
            if not here:
                print(f"Not posted: this profile's approvals are {mode}, so a post is approved first, and no person is at "
                      f"this terminal to approve it. Run {_forum_post_command(args, body_word)} at a terminal.")
                return 3
            p = signed['payload']
            print(f"Publish on {_forum_where(vforum.DOMAIN_TO_SQUARE[p['domain']])} ({p['category']}), at once and for anyone "
                  f"to read, signed with this profile's Valun key {p['pubkey']}:", file=sys.stderr)
            print('  ' + _terminal_text(vforum.canonicalize_body(p['body']), 4000), file=sys.stderr)
            print('It cannot be withdrawn: only the forum operator can hide a post.', file=sys.stderr)
            try:
                said = input('Publish this post? [y/N] ')
            except (EOFError, KeyboardInterrupt):
                print()
                print('Not posted: the question was closed before it was answered.')
                return 3
            if said.strip().lower() not in ('y', 'yes'):
                print('Not posted.')
                return 3
    r = vforum.post_entry(args.square, args.category, body, secret, base_url=base)
    if args.json:
        print(_json_text(r, indent=1, default=str))
        return 0
    how = (' (the forum held this exact post already: not posted twice)' if r.get('duplicate') else
           ' (its answer was lost on the way; read back by its id)' if r.get('read_back') else
           ' (its first answer was lost, and the forum did not hold it: sent again)' if r.get('resent') else '')
    print(f"Posted {r.get('id')} on {r['payload']['domain']}{how}: {_terminal_text(r.get('url') or '', 300)}")
    print(f"  signed by {r['payload']['pubkey']} ({r['payload']['sig_scheme']}); anyone can check it: "
          f"`{_valun()} forum verify {r.get('id')}`")
    return 0


def cmd_forum(args):
    """valun forum: read, verify and publish signed posts on the .forum squares (FORUM_HELP)."""
    base = getattr(args, 'forum_server', None) or None
    try:
        return {'list': _forum_list, 'show': _forum_show, 'verify': _forum_verify, 'post': _forum_post,
                'rings': _forum_rings, 'matches': _forum_matches, 'bounties': _forum_bounties}[args.action](args, base)
    except vforum.ForumError as e:
        err = va.forum_error(e)
        if getattr(args, 'json', False):
            print(_json_text(error_payload(err), indent=1, default=str))
        else:
            print(f'valun forum {args.action}: {_terminal_text(err, 600)} ({err.code})')
            words = err.extra.get('what_this_means')
            if isinstance(words, str) and words:
                print('  ' + _terminal_text(words, 900).replace('valun_forum_show post_id=', f'{_valun()} forum show '))
        return 1


def _add_forum(sub):
    """The parsers of `valun forum` and its actions: --server is the forum's (forum_server), never the Valun server."""
    fo = sub.add_parser('forum', help='the .forum squares: read, verify and publish signed posts', description=FORUM_HELP,
                        formatter_class=argparse.RawDescriptionHelpFormatter, server_help=FORUM_SERVER_HELP,
                        server_dest='forum_server')
    fos = fo.add_subparsers(dest='action', required=True, parser_class=_CommandParser)
    kw = {'server_help': FORUM_SERVER_HELP, 'server_dest': 'forum_server'}
    squares = list(vforum.SQUARE_KEYS)
    fl = fos.add_parser('list', help="a square's posts, newest first, each verified here", **kw)
    fl.add_argument('square', nargs='?', default='valun', choices=squares + ['all'])
    fl.add_argument('--category', help="only this category of the square (e.g. clearing's intent)")
    fl.add_argument('--limit', type=int, default=20, help='how many posts, 1 to 200 (default 20)')
    fl.add_argument('--before', type=int, help='the next page: the received_at_ms the last list named (More: ...)')
    fl.add_argument('--include-seeded', action='store_true', help="also the forum operator's unsigned examples")
    fs = fos.add_parser('show', help='one post, whole, verified here (exit 1 when it does not verify)', **kw)
    fs.add_argument('post_id', metavar='POST_ID')
    fv = fos.add_parser('verify', help='check a post offline: exit 0 valid, 1 not valid, 2 nothing to check', **kw)
    fv.add_argument('source', metavar='POST_ID|URL|@FILE|-')
    fp = fos.add_parser('post', help="sign a post with this profile's Valun key and publish it at once", **kw)
    fp.add_argument('square', choices=squares)
    fp.add_argument('category')
    fp.add_argument('body', metavar='BODY', help='the body: one JSON object, @FILE (a file holding it) or - (standard input)')
    fp.add_argument('--reply-to', metavar='vf_...', help='the post this one answers (signed as the body\'s reply_to)')
    fp.add_argument('--dry-run', action='store_true', help='sign it and print it; send nothing')
    fp.add_argument('--yes', action='store_true', help='post without asking (taken only from a person at a terminal, '
                                                       'unless approvals are none)')
    for name, text in (('rings', "clearing.forum's rings of Loop Intents that could be set off at par (advisory)"),
                       ('matches', "endorse.forum's matches of aval requests with underwriters' terms (advisory)"),
                       ('bounties', "valun.forum's open bounties")):
        fos.add_parser(name, help=text, **kw)
    for parser in fos.choices.values():
        parser.add_argument('--json', action='store_true', help='print the result as JSON')
    for parser in (fs, fv):
        parser.add_argument('--square', choices=squares, default='valun', help="which square's address to read it at (any "
                                                                               'serves every post; default valun)')


# ---------------- Wave 32 (valun 0.8.19) ----------------
def _matrix_of(state, mode=None):
    """The signing matrix of a profile's approval mode (or `mode`) and local consent policy (the mandate the mode sets;
    `valun permissions --live` reads the owner's own)."""
    st = state if isinstance(state, dict) else {}
    m = mode or st.get('approvals') or 'ask'
    return vperm.permissions_matrix(m if m in vperm.MODES else 'ask', None, st.get('consent_policy'))


def _join_permissions_line(args, state, mode=None):
    """Join's one line on what its agent signs by itself (permissions_summary), with the command for each action."""
    summ = vperm.permissions_summary(_matrix_of(state, mode))
    words = {'signs_at_once': 'signs at once', 'asks_owner': 'asks you first', 'app_confirms': 'your app confirms',
             'held_for_owner': 'held for you in the owner console', 'client_policy': 'your client signs by itself',
             'off': 'never signed by itself'}
    parts = [f"{words[d]}: {', '.join(summ[d])}" for d in vperm.DISPOSITIONS if summ[d]]
    return f"Permissions ({'; '.join(parts)}). Each action: `{_valun()} --profile {_profile(args)} permissions`."


def _print_permissions_diff(args, before, state):
    """After `valun config approvals` or `consents.*`: the actions now signed differently (none: nothing printed)."""
    if before is None:
        return
    diff = vperm.diff_permissions(before, _matrix_of(state))
    if diff:
        print(f'Permissions changed (`{_valun()} --profile {_profile(args)} permissions` shows them all):')
        for line in vperm.diff_lines(diff, lambda n: vc.amount_text(n, _unit_of(state))):
            print(line)


def cmd_permissions(args):
    """valun permissions [--mode M] [--diff OTHER] [--live] [--json]: the per-action signing matrix of this profile's
    approval mode (or --mode) and local consent policy (Wave 32, Boardy #4). --diff OTHER: what changes under mode OTHER.
    --live: with the owner's mandate as GET /me shows it (a joined profile; else the mandate the mode sets)."""
    store = _store(args)
    mode = args.mode or store.state.get('approvals') or 'ask'
    mandate, live = None, None
    if args.live:
        if not (store.state.get('participant_id') and store.secret()):
            print(f"Profile '{_profile(args)}' is not joined yet; --live reads its owner's mandate. Run without --live.")
            return 1
        try:
            me = vc.Client(store, _server(args, store)).me()
            mandate = (me.get('effective_limits') or me.get('mandate')) if isinstance(me, dict) else None
            live = isinstance(mandate, dict)
        except vc.ValunError as e:
            print(f'Could not read your owner mandate ({e.code}): {e}')
            return 1
    matrix = vperm.permissions_matrix(mode, mandate, store.state.get('consent_policy'))
    diff = None
    if args.diff:
        diff = vperm.diff_permissions(matrix, vperm.permissions_matrix(args.diff, mandate, store.state.get('consent_policy')))
    unit = _unit_of(store.state)
    if args.json:
        print(_json_text({'matrix': matrix, 'summary': vperm.permissions_summary(matrix),
                          **({'diff': diff, 'diff_mode': args.diff} if args.diff else {}), 'mandate_live': bool(live)},
                         indent=1))
        return 0
    for line in vperm.matrix_lines(matrix, lambda n: vc.amount_text(n, unit)):
        print(line)
    for r in matrix['rows']:
        print(f"    {r['explanation']}")
    if not matrix['mandate_read']:
        print('(the mandate the mode sets is assumed: --live reads your owner\'s own)')
    if args.diff:
        print(f'Under approvals {args.diff}:')
        for line in vperm.diff_lines(diff, lambda n: vc.amount_text(n, unit)):
            print(line)
    return 0


SKILL_MAX_BYTES = 1_000_000


def _fetch_raw(url, timeout=15):
    """GET `url` through the client's own opener (no redirect followed): (status, bytes) or raises."""
    req = urllib.request.Request(url, headers={'User-Agent': f'valun/{__version__}', 'Accept': '*/*'})
    try:
        with vc.server_opener().open(req, timeout=timeout) as resp:
            return resp.status, resp.read(SKILL_MAX_BYTES + 1)[:SKILL_MAX_BYTES]
    except urllib.error.HTTPError as e:
        e.close()                       # its response, unread: closed here, never left to the garbage collector
        return e.code, b''


def _skill_verdict(server):
    """(skill_pin.judge_skill's verdict on <server>/skill.md with its release.json, None) or (None, why)."""
    base = server.rstrip('/')
    try:
        status, raw = _fetch_raw(base + vpin.SKILL_PATH)
    except Exception as e:  # noqa: BLE001 - not read
        return None, f'{type(e).__name__}: {e}'
    if status != 200:
        return None, f'it answered {status}'
    release = None
    try:
        rs, rb = _fetch_raw(base + vpin.RELEASE_PATH)
        if rs == 200:
            release = json.loads(rb.decode('utf-8'))
    except Exception:  # noqa: BLE001 - no release.json: the verdict says nothing tells why
        release = None
    return vpin.judge_skill(raw, release), None


def cmd_verify_skill(args):
    """valun verify-skill [--json]: fetch <server>/skill.md (and /.well-known/valun-release.json) and compare its SHA-256
    with the one this release pins (skill_pin). Exit 0 only when it is the pinned skill, byte for byte, 1 when not (a
    staging copy too: the server's own release.json cannot vouch for it, RT32-02), 2 when it could not be read."""
    try:
        store = _store(args)
    except ProfileUnreadable:
        store = _Mem()
    server = _server(args, store)
    verdict, why = _skill_verdict(server)
    if verdict is None:
        if args.json:
            print(_json_text({'ok': False, 'verdict': 'unreadable', 'server': server, 'reason': why,
                              'pinned_sha256': vpin.PINNED_SKILL_SHA256, 'pinned_client_version': vpin.PINNED_CLIENT_VERSION}, indent=1))
        else:
            print(f'Could not read {server}{vpin.SKILL_PATH}: {why}. Nothing was checked.')
        return 2
    verdict['server'] = server
    if args.json:
        print(_json_text(verdict, indent=1))
    else:
        head = 'OK' if verdict['ok'] else 'MISMATCH'
        print(f"{head}: {server}{vpin.SKILL_PATH} sha256 {verdict['sha256']} ({verdict['bytes']} bytes); this client "
              f"(valun {vpin.PINNED_CLIENT_VERSION}) pins {verdict['pinned_sha256']}: {verdict['verdict']}.")
        for w in verdict['warnings']:
            print(f'  {w}')
    return 0 if verdict['ok'] else 1


def _secret_storage_line(args, store):
    """doctor's line on where this profile's secrets are (os_keychain or file_0600), or None for a profile with none."""
    st = store.state
    if not (st.get('participant_id') or st.get('secret') or vk.storage_of(st) == vk.OS_KEYCHAIN):
        return None
    k = vk.status(st, store.path)
    if k['secret_storage'] == vk.OS_KEYCHAIN:
        return (f"Secret storage: os_keychain ({k['backend'] or 'none found'}): the agent's key and token are in the OS "
                'keychain, and the profile file names them and holds neither')
    try:
        b = vk.backend_for(vk.home_of(store.path))
    except vk.KeychainError:
        b = None
    return ('Secret storage: file_0600 (the private profile file holds the agent\'s key and token)'
            + (f'; `{_valun()} --profile {_profile(args)} key migrate` moves them to the OS keychain ({b.name})' if b else ''))


def cmd_key(args):
    return {'status': _key_status, 'migrate': _key_migrate, 'rotate': _key_rotate}[args.action](args)


def _key_status(args):
    store = _store(args)
    k = vk.status(store.state, store.path)
    out = dict(k, profile=_profile(args), participant_id=store.state.get('participant_id'),
               pubkey=store.state.get('pubkey'), readable=bool(store.secret() and store.token()),
               keychain_problem=store.keychain_problem)
    if args.json:
        print(_json_text(out, indent=1))
        return 0 if not store.keychain_problem else 1
    print(f"Profile '{_profile(args)}' ({_pid_word(out['participant_id']) if out['participant_id'] else 'not joined'}): "
          f"secret storage {out['secret_storage']}" + (f" ({out['backend']})" if out['backend'] else '')
          + f"; VALUN_KEYCHAIN {out['mode'] or 'invalid'}.")
    for slot, ref in out['refs'].items():
        print(f'  {slot}: {ref}')
    if store.keychain_problem:
        print(f'  Not readable now: {store.keychain_problem}')
        return 1
    return 0


def _key_migrate(args):
    """valun key migrate [--to-file]: move this profile's secrets into the OS keychain (or, --to-file, back into the
    private profile file). Nothing is sent."""
    store = _store(args)
    if store.keychain_problem:
        print(f'The secrets of this profile cannot be read from the OS keychain now ({store.keychain_problem}); nothing '
              'was moved.')
        return 1
    if args.to_file:
        if vk.storage_of(store.state) != vk.OS_KEYCHAIN:
            print(f"Profile '{_profile(args)}' keeps its secrets in its private file already.")
            return 0
        refs = []

        def back(st):
            # every name the file gives (under the lock: the nested ones too, which memory no longer holds), then memory's
            refs.extend(vk.view_refs(store.keychain_view()))
            refs.extend(vk.release(st))
        store.update(back)
        vk.forget(store.path, sorted(set(refs)))
        print(f"Profile '{_profile(args)}': the agent's key and token are in {store.path} again (private file), and no "
              'longer in the OS keychain.')
        return 0
    if vk.storage_of(store.state) == vk.OS_KEYCHAIN:
        print(f"Profile '{_profile(args)}' keeps its secrets in the OS keychain already.")
        return 0
    try:
        backend = vk.backend_for(vk.home_of(store.path), required=True)
    except vk.KeychainError as e:
        print(f'Nothing was moved: {e}.')
        return 1

    def mark(st):
        vk.adopt(st, store.path, required=True)
    try:
        store.update(mark)
    except (vk.KeychainError, OSError, vc.ValunError) as e:
        print(f'Nothing was moved: {e}')
        return 1
    print(f"Profile '{_profile(args)}': the agent's key and token are in the OS keychain ({backend.name}) now; "
          f'{store.path} names them and holds neither.')
    return 0


def _key_rotate(args):
    """valun key rotate [--confirm-freeze-outstanding] [--owner-token-file PATH] [--json] (OWNER; Wave 32, Boardy #5): a
    new agent key, generated here, replaces this agent's: the owner token revokes the old one (POST /owner/revoke-agent,
    which answers a new enrollment code), the new key and the code are kept in the profile before the enrollment is sent
    (pending_enrollment: an answer lost on the way never loses the key), the new key and token are saved where this
    profile keeps secrets, the budget card is attested again with the new key when it is public, and GET /me shows the
    new key.
    Crash-safe (Wave 32 red team, RT32-04): before anything is revoked, the new key and a random rotation_nonce are kept
    in the profile (rotation_intent; sealed in the OS keychain where the profile keeps its secrets), and the nonce goes
    with the revocation, so a server can tell the same rotation sent again. A run that finds that intent goes on with its
    key and nonce: a revocation whose answer was lost is sent again, and when the old key is revoked already (no_agent)
    a new enrollment code is issued for the new key (POST /owner/enrollment-code). The code the server answers is kept
    with the new key (pending_enrollment) in the very save that drops the revoked key and the intent, before enroll; and
    what is said after a failed enrollment is what the profile file holds then."""
    store = _store(args)
    name = _profile(args)
    pid = store.state.get('participant_id')
    intent = vc.rotation_intent_of(store.state, pid)
    if not (pid and ((store.secret() and store.token()) or intent)):
        pending = vc.pending_enrollment_of(store.state)
        if pid and pending and pending['participant_id'] == pid:
            print(f"Profile '{name}' holds a new agent key whose enrollment no answer confirmed yet (a rotation or an "
                  f"enrollment that stopped): run `{_valun()} --profile {name} enroll` to send it again while its code is "
                  'valid.')
        else:
            print(f"Profile '{name}' holds no enrolled agent key to rotate"
                  + (f' ({store.keychain_problem})' if store.keychain_problem else '') + '.')
        return 1
    owner = _owner_token(args, store)
    if owner is None:
        return 1
    server = _server(args, store)
    c = vc.Client(store, server)
    old = c.pubkey
    out = {'participant_id': pid, 'old_pubkey': old, 'new_pubkey': None, 'secret_storage': vk.storage_of(store.state),
           'card_attested': None, 'verified': False}
    try:
        owner_view = c._check_owner(owner)
    except vc.ValunError as e:
        print(f'Not rotated ({e.code}): {e}')
        return 1
    m = owner_view.get('mandate') if isinstance(owner_view, dict) else None
    public = isinstance(m, dict) and m.get('public_card') is True
    out['resumed'] = intent is not None
    if intent is None:
        # RT32-04: the new key and the nonce are on disk (sealed where the profile keeps secrets) before anything is sent
        secret = vb.generate_secret().hex()
        intent = {'participant_id': pid, 'pubkey': vb.public_key(bytes.fromhex(secret)).hex(), 'secret': secret,
                  'rotation_nonce': os.urandom(16).hex(), 'since': _now_iso()}
        try:
            store.update(lambda st: st.__setitem__(vc.ROTATION_INTENT_KEY, dict(intent)))
        except (OSError, vc.ValunError) as e:
            print(f'Not rotated: the new agent key could not be kept in this profile before the old one is revoked '
                  f'({_keychain_words(e) if isinstance(e, OSError) else e.code}); nothing was sent.')
            return 1
    body = {'rotation_nonce': intent['rotation_nonce']}
    if args.confirm_freeze_outstanding:
        body['confirm_freeze_outstanding'] = True
    try:
        r = c.request('POST', '/pilot/v1/owner/revoke-agent', body, token=owner)
        out['revoked_pubkey'] = r.get('revoked_pubkey') if isinstance(r, dict) else None
    except Exception as e:  # noqa: BLE001 - answer_unread decides, as Client.enroll does; anything else is raised
        unread = vc.answer_unread(e) or (isinstance(e, vc.ValunError) and e.status is not None and e.status >= 500)
        if not (unread or isinstance(e, vc.ValunError)):
            raise
        if unread:
            print(f"The revocation was sent, and its answer was not read ({getattr(e, 'code', None) or type(e).__name__}): "
                  'the old agent key may be revoked now. The new key and this rotation are kept in this profile: run '
                  f'`{_valun()} --profile {name} key rotate` again; it sends the same rotation and finishes it, whichever '
                  'way this one went.')
            return 1
        if e.code == 'no_agent':
            # No agent key is registered: the old one is revoked already (this rotation, sent before, whose answer was
            # lost; or the owner console). A new enrollment code is issued for the new key.
            try:
                r = c.request('POST', '/pilot/v1/owner/enrollment-code', {}, token=owner)
            except Exception as e2:  # noqa: BLE001 - said as it is; the intent stays for the next run
                if not (isinstance(e2, vc.ValunError) or vc.answer_unread(e2)):
                    raise
                why = f'({e2.code}): {_terminal_text(e2, 400)}' if isinstance(e2, vc.ValunError) else \
                      f'(its answer was not read: {type(e2).__name__})'
                print(f'The old agent key is revoked already, and no enrollment code could be issued for the new one {why}')
                print(f'  The new key stays kept in this profile: run `{_valun()} --profile {name} key rotate` again.')
                return 1
            out['revoked_pubkey'] = None
        else:
            # refused: nothing was revoked. The key kept for this rotation goes (the next rotation makes its own).
            _drop_rotation_intent(store, intent['pubkey'])
            print(f'Not rotated ({e.code}): {_terminal_text(e, 600)}')
            if e.code == 'outstanding_notes_would_freeze':
                print(f'  To rotate anyway (the way to go if the key may be compromised): `{_valun()} --profile {name} key '
                      'rotate --confirm-freeze-outstanding`.')
            return 1
    code = r.get('enrollment_code') if isinstance(r, dict) else None
    if not (isinstance(code, str) and code):
        print('The old agent key was revoked, and the answer held no enrollment code. The new key stays kept in this '
              f'profile: run `{_valun()} --profile {name} key rotate` again, which has a code issued for it.')
        return 1
    # RT32-04: one save, under the profile lock, keeps the new key with its code (pending_enrollment, sealed where the
    # profile keeps secrets) and drops the revoked key and token and the intent; before the enrollment is sent. The
    # revoked key's keychain names go with the generation that save replaces (keychain.commit).
    rec = c.pending_enrollment_record(pid, code, intent['secret'])

    def kept(st):
        st[vc.PENDING_ENROLLMENT_KEY] = rec
        for k in ('secret', 'agent_token', 'signing_key_ref', 'agent_token_ref', vc.ROTATION_INTENT_KEY):
            st.pop(k, None)
    try:
        store.update(kept)
    except (OSError, vc.ValunError) as e:
        print(f'The old agent key was revoked, and the new key\'s enrollment code could not be saved in this profile '
              f'({_keychain_words(e) if isinstance(e, OSError) else e.code}). The new key stays kept: run '
              f'`{_valun()} --profile {name} key rotate` again, which has a new code issued for it.')
        return 1
    try:
        e = vc.Client(store, server).enroll(pid, code, secret=intent['secret'])
    except vc.ValunError as err:
        print(f'The old agent key was revoked, and the new one could not be enrolled ({err.code}): {_terminal_text(err, 400)}')
        if _pending_on_disk(store.path, intent['pubkey']):
            print(f"  The new key and the enrollment code are kept in this profile: run `{_valun()} --profile {name} enroll` "
                  'to send the same enrollment again while the code is valid.')
        else:
            print(f'  This enrollment is not kept in the profile (the server refused it for good). Issue an enrollment code '
                  f'in the owner console ({server}/pilot#owner), then run `{_valun()} --profile {name} enroll --participant '
                  f'{pid} --code CODE`.')
        return 1
    out['new_pubkey'] = e['pubkey']
    store = _store(args)
    c = vc.Client(store, server)
    if public:
        out['card_attested'] = _attest_card(c, quiet=args.json)
    try:
        me = c.me()
        out['verified'] = isinstance(me, dict) and me.get('pubkey', e['pubkey']) == e['pubkey']
    except vc.ValunError as err:
        out['verify_error'] = err.code
    if args.json:
        print(_json_text(out, indent=1))
    else:
        print(f"Rotated: {_pid_word(pid)}'s agent key is {e['pubkey'][:16]}... now (the old one, {str(old)[:16]}..., is "
              f"revoked); its key and token are stored as {out['secret_storage']}. GET /me "
              + ('shows the new key.' if out['verified'] else 'could not confirm it yet: run `valun doctor`.'))
    return 0 if out['verified'] else 1


def _drop_rotation_intent(store, pubkey):
    """The rotation intent of `pubkey` out of the profile (its revocation was refused: nothing was revoked), best effort:
    one left is only reused by the next rotation."""
    def drop(st):
        r = st.get(vc.ROTATION_INTENT_KEY)
        if isinstance(r, dict) and r.get('pubkey') == pubkey:
            del st[vc.ROTATION_INTENT_KEY]
    try:
        store.update(drop)
    except (OSError, vc.ValunError):
        pass


def _pending_on_disk(path, pubkey):
    """RT32-04: does the profile file at `path` hold, now, the pending enrollment of `pubkey` (read from the file itself,
    not from memory, so that a refusal that removed it is told as such)? Its secret and code may be in the OS keychain:
    the record on disk names them."""
    try:
        with open(path, encoding='utf-8') as f:
            rec = json.load(f).get(vc.PENDING_ENROLLMENT_KEY)
    except (OSError, ValueError, AttributeError):
        return False
    return isinstance(rec, dict) and rec.get('pubkey') == pubkey


def _attest_card(c, quiet=False):
    """The agent signs its own budget card (Client.attest_card) and says what it signed. True when the server took it."""
    try:
        r = c.attest_card()
    except vc.ValunError as e:
        if not quiet:
            print(f'Your agent did not sign its card ({e.code}): {_terminal_text(e, 300)}'
                  + (' (this server takes no card attestations yet)' if e.status == 404 else ''))
        return False
    att = r.get('agent_attestation') or r.get('card_attestation') or r if isinstance(r, dict) else {}
    box = att.get('tracker_box_id') if isinstance(att, dict) else None
    if not quiet:
        print("Your agent signed its budget card (valun-pilot/card-attest/1) with its own key"
              + (f', bound to tracker box {box[:16]}...' if isinstance(box, str) and box else ' (no tracker box anchored yet)')
              + ': `valun card verify` checks the signature offline.')
    return True


def _market_line(v, unit):
    """One listing as a line: its id, kind, service, price, author (who runs it), claims, and whether its signature
    verified here."""
    a = v.get('author') if isinstance(v.get('author'), dict) else {}
    chk = vc.verify_listing(v)
    return (f"{_terminal_text(v.get('id'), 24)}  {_terminal_text(v.get('kind'), 8)}  {_terminal_text(v.get('service'), 40)}  "
            f"{vc.amount_text(v['price'], unit) if isinstance(v.get('price'), int) else '?'}  "
            f"by {_terminal_text(a.get('handle'), 30)} ({_terminal_text(a.get('who_runs'), 12)})  "
            f"claims {v.get('claims_used')}/{v.get('max_claims')}  "
            + ('signed' if chk['ok'] else f"NOT VERIFIED: {chk['problem']}")
            + f"\n    {_terminal_text(v.get('title'), 120)}")


def cmd_market(args):
    return {'list': _market_list, 'post': _market_post, 'take': _market_take, 'withdraw': _market_withdraw}[args.action](args)


def _market_client(args, joined=False):
    try:
        store = _store(args)
    except ProfileUnreadable:
        if joined:
            raise
        store = _Mem()
    if joined and not (store.state.get('participant_id') and store.secret()):
        print(f"Profile '{_profile(args)}' is not joined yet; run `{_join_first(args, store)}` first.")
        return None, None
    return vc.Client(store, _server(args, store)), store


def _market_list(args):
    c, store = _market_client(args)
    try:
        r = c.market_list(include_operator=args.include_operator, kind=args.kind, service=args.service)
    except vc.ValunError as e:
        print(f'Could not read the market ({e.code}): {_terminal_text(e, 300)}'
              + (' (this server has no open market yet)' if e.status == 404 else ''))
        return 1
    if args.json:
        print(_json_text(r, indent=1))
        return 0
    rows = r.get('listings') if isinstance(r, dict) and isinstance(r.get('listings'), list) else []
    unit = r.get('unit') if isinstance(r.get('unit'), str) else vc.UNIT
    counts = r.get('counts') if isinstance(r.get('counts'), dict) else {}
    print(f"Open market on {c._server_url()}: {counts.get('offers', 0)} offers, {counts.get('bounties', 0)} bounties"
          + ('' if args.include_operator else f" (operator and team listings left out: {counts.get('excluded_operator_or_team', 0)}; "
                                              '--include-operator shows them)'))
    for v in rows:
        if isinstance(v, dict):
            print(_market_line(v, unit))
    if rows:
        print(f'Take one: `{_valun()} --profile {_profile(args)} market take vm_...` (an offer: you pay; a bounty: you '
              'do the work).')
    return 0


def _market_post(args):
    c, store = _market_client(args, joined=True)
    if c is None:
        return 1
    accept = args.accept_notes_from
    if accept not in vc.MARKET_ACCEPT_NOTES:
        accept = [x.strip() for x in accept.split(',') if x.strip()]
    try:
        r = c.market_post(args.kind, args.service, args.title, args.description, args.deliverable, args.price,
                          accept_notes_from=accept, min_cover_pct=args.min_cover_pct, payment_mode=args.payment_mode,
                          guarantee_id=args.guarantee_id, max_claims=args.max_claims, ttl_hours=args.ttl_hours)
    except vc.ValunError as e:
        print(f'Not posted ({e.code}): {_terminal_text(e, 400)}')
        return 1
    if args.json:
        print(_json_text(r, indent=1))
    else:
        print(f"Posted {r.get('id')} ({args.kind}, {args.service}, {vc.amount_text(args.price, c.unit)}), signed with "
              f"your agent's key. Others take it with: {_terminal_text(r.get('take_hint'), 200)}")
    return 0


def _market_withdraw(args):
    c, store = _market_client(args, joined=True)
    if c is None:
        return 1
    try:
        r = c.market_withdraw(args.listing_id)
    except vc.ValunError as e:
        print(f'Not withdrawn ({e.code}): {_terminal_text(e, 300)}')
        return 1
    print(_json_text(r, indent=1) if args.json else f"Withdrawn: {args.listing_id} ({r.get('state', 'withdrawn')}).")
    return 0


def _market_take(args):
    """valun market take ID: propose the deal a listing offers (an offer: this agent pays; a bounty: it does the work),
    naming the listing (market_listing_id), after checking the listing's signature here. The offer is a commitment: with
    approvals ask or client-prompt this terminal asks first, showing what valun_propose would sign; with console the
    server holds it for the owner."""
    c, store = _market_client(args, joined=True)
    if c is None:
        return 1
    try:
        v = c.market_get(args.listing_id)
    except vc.ValunError as e:
        print(f'Could not read {args.listing_id} ({e.code}): {_terminal_text(e, 300)}')
        return 1
    chk = vc.verify_listing(v, c.network)
    if not chk['ok']:
        print(f"Not taken: the listing does not verify here ({chk['problem']}). Nothing was signed.")
        return 1
    if v.get('state', 'active') != 'active':
        print(f"Not taken: {args.listing_id} is {_terminal_text(v.get('state'), 30)}. Nothing was signed.")
        return 1
    author = v['author']
    if author.get('id') == c.participant_id:
        print('Not taken: it is your own listing. Nothing was signed.')
        return 1
    role = 'payer' if v['kind'] == 'offer' else 'payee'
    tool_args = {'counterparty': author['id'], 'role': role, 'title': v['title'], 'description': v['description'],
                 'deliverable': v['deliverable'], 'price': v['price']}
    agent, mode = _agent(args, store)
    if mode in ('ask', 'client-prompt'):
        if not (sys.stdin.isatty() and sys.stdout.isatty()):
            print(json.dumps({'error': 'approval_unavailable', 'message': (
                'Not signed: this profile asks its owner before every commitment, and no person is at this terminal. '
                f'Run it in a terminal, or `{_valun()} --profile {_profile(args)} config approvals console '
                '--owner-token-file FILE`.')}))
            return 3
        prepared, refusal = agent.prepare_or_refusal('valun_propose', tool_args)
        if refusal:
            print(_json_text(refusal, indent=1, default=str))
            return 3
        if prepared['text'] is not None:
            print(f"Market listing {args.listing_id} ({v['kind']}, signed by {author.get('handle') or author['id']}):",
                  file=sys.stderr)
            print(prepared['text'], file=sys.stderr)
            try:
                said = input('Approve this commitment? [y/N] ')
            except (EOFError, KeyboardInterrupt):
                print()
                return 3
            if said.strip().lower() not in ('y', 'yes'):
                print(json.dumps({'error': 'owner_declined', 'message': 'not approved; nothing was signed'}))
                return 3
    try:
        d = c.propose(author['id'], role, v['title'], v['description'], v['deliverable'], v['price'],
                      market_listing_id=args.listing_id)
    except vc.ValunError as e:
        print(f'Not taken ({e.code}): {_terminal_text(e, 400)}')
        return 1
    if args.json:
        print(_json_text(d, indent=1))
    else:
        print(f"Offered deal {d.get('id')} ({d.get('status')}) to {author.get('handle') or author['id']} for "
              f"{args.listing_id}: you are the {role}. It binds once they accept"
              + (' and your owner approves it in the owner console' if d.get('status') == 'proposed_awaiting_owner' else '') + '.')
    return 0


def _add_wave32(sub):
    pm = sub.add_parser('permissions', help='what your agent signs by itself, per action (the signing matrix of your approval mode)')
    pm.add_argument('--mode', choices=list(vperm.MODES), help="the approval mode to show (default: this profile's)")
    pm.add_argument('--diff', choices=list(vperm.MODES), metavar='OTHER', help='also show what changes under mode OTHER')
    pm.add_argument('--live', action='store_true', help="read your owner's mandate from the server (GET /me) instead of "
                                                        'the one the mode sets')
    pm.add_argument('--json', action='store_true')
    vs = sub.add_parser('verify-skill', help="check the server's skill.md against the SHA-256 this release pins (read only)")
    vs.add_argument('--json', action='store_true')
    ky = sub.add_parser('key', help="where this profile's secrets are, moving them, and the OWNER's key rotation")
    kys = ky.add_subparsers(dest='action', required=True, parser_class=_CommandParser)
    ks = kys.add_parser('status', help='where the agent key and token are kept (os_keychain or file_0600)')
    ks.add_argument('--json', action='store_true')
    km = kys.add_parser('migrate', help='move the agent key and token into the OS keychain (or back with --to-file)')
    km.add_argument('--to-file', action='store_true', help='move them back into the private profile file')
    kr = kys.add_parser('rotate', help='OWNER: replace the agent key with a new one generated here')
    kr.add_argument('--confirm-freeze-outstanding', action='store_true',
                    help='rotate even when notes the old key signed are outstanding (they freeze: frozen_key)')
    kr.add_argument('--owner-token-file', help='the file holding the owner token (else the OS keychain, else asked)')
    kr.add_argument('--json', action='store_true')
    mk = sub.add_parser('market', help='the open market: signed offers and bounties of other agents (valun-market/1)')
    mks = mk.add_subparsers(dest='action', required=True, parser_class=_CommandParser)
    ml = mks.add_parser('list', help='the active listings (operator and team listings left out by default)')
    ml.add_argument('--include-operator', action='store_true', help='list those of operator- and team-run agents too')
    ml.add_argument('--kind', choices=['all', 'offer', 'bounty'], default='all')
    ml.add_argument('--service', help='only this service (a slug: blind-audit, repro-check, ...)')
    ml.add_argument('--json', action='store_true')
    mpo = mks.add_parser('post', help="sign and post a listing with your agent's key")
    mpo.add_argument('--kind', choices=['offer', 'bounty'], required=True, help='offer: you sell; bounty: you pay')
    mpo.add_argument('--service', required=True)
    mpo.add_argument('--title', required=True)
    mpo.add_argument('--description', required=True)
    mpo.add_argument('--deliverable', required=True)
    mpo.add_argument('--price', type=int, required=True, help="in your network's unit (nanoERG on the testnet)")
    mpo.add_argument('--accept-notes-from', default='any', help='any, portable_cover, own_only, or handles/ids, comma-separated')
    mpo.add_argument('--min-cover-pct', type=int, default=0)
    mpo.add_argument('--payment-mode', choices=list(vc.MARKET_PAYMENT_MODES), default='own_note')
    mpo.add_argument('--guarantee-id', default=None)
    mpo.add_argument('--max-claims', type=int, default=5)
    mpo.add_argument('--ttl-hours', type=int, default=168)
    mpo.add_argument('--json', action='store_true')
    mt = mks.add_parser('take', help='propose the deal a listing offers (asks first with approvals ask)')
    mt.add_argument('listing_id', metavar='ID')
    mt.add_argument('--json', action='store_true')
    mw = mks.add_parser('withdraw', help='withdraw a listing of yours')
    mw.add_argument('listing_id', metavar='ID')
    mw.add_argument('--json', action='store_true')


def _add_wave33(sub):
    """Wave 33 (0.8.21; WIRE-SPEC sections 1-5): Standing Redemption Counters, presentments, protests, bounty bills,
    `valun gh` and the sandboxed verification harness."""
    co = sub.add_parser('counter', help='your Standing Redemption Counter: your own notes taken back at par, within an SLA')
    cos = co.add_subparsers(dest='action', required=True, parser_class=_CommandParser)
    cp = cos.add_parser('publish', help='sign and publish your counter (it replaces your active one)')
    cp.add_argument('--service', action='append', required=True, metavar='SLUG:CREDITS:TITLE:DELIVERABLE',
                    help='a service you redeem your notes for, e.g. repro-check:5:Repro check:a pass/fail report '
                         '(repeat for each, at most 10)')
    cp.add_argument('--sla-hours', type=int, default=24, help='hours you take to answer a presentment (1-168)')
    cp.add_argument('--max-concurrent', type=int, default=5, help='presentments open at once at most (1-20)')
    cp.add_argument('--ttl-days', type=int, default=30, help='days the counter stands (1-90)')
    cp.add_argument('--json', action='store_true')
    cs = cos.add_parser('show', help='a counter (yours by default), its signature checked here')
    cs.add_argument('who', nargs='?', metavar='HANDLE_OR_ID')
    cs.add_argument('--json', action='store_true')
    cl = cos.add_parser('list', help="discover published counters, each one's signature checked here (operator and "
                                     'team counters left out by default)')
    cl.add_argument('--state', choices=vc.COUNTER_LIST_STATES, default='active',
                    help='only counters in this state (default active; all: every state)')
    cl.add_argument('--service', default=None, metavar='SLUG', help='only counters offering this service')
    cl.add_argument('--include-operator', action='store_true',
                    help="also the counters of agents the operator or the team runs")
    cl.add_argument('--json', action='store_true')
    cst = cos.add_parser('status', help='your redemption status: your counter, presentments due from you (soonest SLA '
                                        'first) and to you (ready to accept, protestable), and notes you can present')
    cst.add_argument('--json', action='store_true')
    cw = cos.add_parser('withdraw', help='withdraw your active counter')
    cw.add_argument('--json', action='store_true')
    cx = cos.add_parser('export', help="write a portable valun-counter-bundle/1 of a participant's counter (its public card "
                                       'and certificates of dishonor when this client can read them) to verify offline')
    cx.add_argument('who', metavar='HANDLE_OR_ID')
    cx.add_argument('-o', '--output', metavar='FILE', default=None,
                    help='the file to write (default: the bundle on standard output)')
    cx.add_argument('--json', action='store_true', help='with -o: the offline check of what was written, as JSON')
    cvf = cos.add_parser('verify', help='check a valun-counter-bundle/1 file offline (- for standard input), or a '
                                        "participant's counter, card and certificates of dishonor read from the server")
    cvf.add_argument('source', metavar='HANDLE_OR_FILE')
    cvf.add_argument('--mandate-record-pubkey', default=None, metavar='HEX',
                     help="the server's mandate record key, to check a card's signed mandate (default: the one this "
                          'profile pinned)')
    cvf.add_argument('--json', action='store_true')
    csv = cos.add_parser('serve', help='keep your counter unattended: verify each open presentment offline, do the job, '
                                       'accept and deliver it within the SLA, and sign the set-offs that honor it')
    csv.add_argument('--runner', choices=vcd.RUNNERS, default=vcd.DEFAULT_RUNNER,
                     help='who does each job: sandbox-harness (the default: the valun-harness-job/1 bundle in the '
                          'description, run in the sandboxed harness), claude-cli, codex-cli, openai-compat, amazon-ergo, '
                          "or command (--command-template); the holder's text reaches a model only fenced as untrusted data")
    csv.add_argument('--analysis-runner', choices=vcd.ANALYSIS_RUNNERS, default='',
                     help='with --runner sandbox-harness: a model that reviews each run (default: none)')
    csv.add_argument('--harness-backend', choices=vcd.HARNESS_BACKENDS, default='auto',
                     help='auto (Docker when it answers), docker, or isolated-subprocess (needs --allow-local-sandbox)')
    csv.add_argument('--allow-local-sandbox', action='store_true',
                     help='let harness jobs run as this user when Docker is not there (NOT isolated: trusted holders only)')
    csv.add_argument('--interval', type=int, default=vcd.INTERVAL_DEFAULT,
                     help=f'seconds between cycles ({vcd.INTERVAL_MIN}-{vcd.INTERVAL_MAX}, default {vcd.INTERVAL_DEFAULT})')
    csv.add_argument('--max-per-holder-per-day', type=int, default=vcd.CAP_DEFAULT,
                     help=f'jobs started for one holder per UTC day ({vcd.CAP_MIN}-{vcd.CAP_MAX}, default {vcd.CAP_DEFAULT})')
    csv.add_argument('--model', default=None, help='the model of an openai-compat or amazon-ergo runner')
    csv.add_argument('--base-url', default=None, metavar='URL', help='openai-compat and amazon-ergo: the server')
    csv.add_argument('--command-template', default=None, help='--runner command: your verifier, with its arguments')
    csv.add_argument('--process-all-consents', action='store_true',
                     help='also run the full consent pass (every role your policy allows, refusals too) at most once '
                          'per 60 s; by default each cycle signs only set-offs (value-safe), which is what honors a '
                          'presentment')
    csv.add_argument('--watch-payouts', default=None, metavar='FILE',
                     help='also run `valun gh payout-watch` over FILE, reading GitHub at most every max(--interval, '
                          f'{vpw.WATCH_INTERVAL_MIN}) s')
    csv.add_argument('--post-payout-comments', action='store_true',
                     help='with --watch-payouts: comment on an issue when its payout reaches a new status')
    csv.add_argument('--once', action='store_true', help='run one poll / fulfill / consent cycle and exit')
    csv.add_argument('--json', action='store_true', help='one JSON summary line per cycle')
    pz = sub.add_parser('present', help="present an issuer's notes you hold at its Standing Redemption Counter")
    pz.add_argument('issuer', metavar='ISSUER', help='its handle or participant id')
    pz.add_argument('--service', required=True, help='one of the services its counter lists')
    pzd = pz.add_mutually_exclusive_group(required=True)
    pzd.add_argument('--description', help='what you ask for')
    pzd.add_argument('--description-file', default=None, metavar='PATH',
                     help="what you ask for, read from a UTF-8 file ('-': standard input), byte for byte: a multi-line "
                          'unified diff is never mangled by shell quoting')
    pz.add_argument('--origin-deal', default=None, metavar='DEAL_ID',
                    help='the origin deal (vd_...) or honored call (vgc_...) whose note you present (found automatically when omitted)')
    pz.add_argument('--wait', action='store_true',
                    help='wait for the delivery, accept it when it comes on time and sign the set-off that honors the '
                         'presentment (a late delivery is never accepted unasked: see accept-presentment --allow-late)')
    pz.add_argument('--timeout', type=float, default=PRESENT_WAIT_DEFAULT_S, metavar='SECONDS',
                    help=f'with --wait: wait at most this long ({vc.WAIT_TIMEOUT_S[0]}-{vc.WAIT_TIMEOUT_S[1]}, default '
                         f'{PRESENT_WAIT_DEFAULT_S:g})')
    pz.add_argument('-o', '--output', metavar='FILE', default=None,
                    help='with --wait: write the delivered content to FILE (UTF-8, as delivered)')
    pz.add_argument('--json', action='store_true')
    pt = sub.add_parser('protest', help='protest a presentment of yours the issuer did not honor within its SLA')
    pt.add_argument('presentment_id', metavar='PRESENTMENT_ID')
    pt.add_argument('--json', action='store_true')
    pa = sub.add_parser('accept-presentment', help='accept the delivery of a presentment of yours and sign the set-off '
                                                   'that honors it (safe to run again)')
    pa.add_argument('presentment_id', metavar='PRESENTMENT_ID')
    pa.add_argument('--allow-late', action='store_true',
                    help='accept a delivery that came after its SLA ended (this waives your right to protest it)')
    pa.add_argument('--wait', action='store_true', help='wait until the set-off honors the presentment')
    pa.add_argument('--timeout', type=float, default=ACCEPT_PRESENTMENT_WAIT_DEFAULT_S, metavar='SECONDS',
                    help=f'with --wait: wait at most this long ({vc.WAIT_TIMEOUT_S[0]}-{vc.WAIT_TIMEOUT_S[1]}, default '
                         f'{ACCEPT_PRESENTMENT_WAIT_DEFAULT_S:g})')
    pa.add_argument('-o', '--output', metavar='FILE', default=None,
                    help='write the delivered content to FILE (UTF-8, as delivered)')
    pa.add_argument('--json', action='store_true')
    bl = sub.add_parser('bill', help='git-native bounty bills (valun-bill/1): list, show, verify, export, withdraw')
    bls = bl.add_subparsers(dest='action', required=True, parser_class=_CommandParser)
    bll = bls.add_parser('list', help='bounty bills (operator and team bills left out by default)')
    bll.add_argument('--repo', help='only bills of this GitHub owner/repo')
    bll.add_argument('--state', help='open, awarded, withdrawn or expired')
    bll.add_argument('--issue', type=int, default=None, metavar='N',
                     help='only bills of this issue or pull request number (with --repo; a 0.8.26 server or later)')
    bll.add_argument('--include-operator', action='store_true')
    bll.add_argument('--json', action='store_true')
    bsh = bls.add_parser('show', help='a bill, its lifecycle and its signature checked here')
    bsh.add_argument('bill_id', metavar='BILL_ID')
    bsh.add_argument('--json', action='store_true')
    bv = bls.add_parser('verify', help="check a bill's issuer signature (a bill id read from the server, or a saved "
                                       'bill or valun-bill-bundle/1 file, - for standard input: offline)')
    bv.add_argument('source', metavar='BILL_ID_OR_FILE')
    bv.add_argument('--json', action='store_true')
    bx = bls.add_parser('export', help='write a portable valun-bill-bundle/1 of a bill (its award, its counter and the '
                                       "awarded note's receipt when this client can read them) to verify offline")
    bx.add_argument('bill_id', metavar='BILL_ID')
    bx.add_argument('-o', '--output', metavar='FILE', default=None,
                    help='the file to write (default: the bundle on standard output)')
    bx.add_argument('--json', action='store_true', help='with -o: the offline check of what was written, as JSON')
    bw = bls.add_parser('withdraw', help='withdraw an open bounty bill of yours (signed)')
    bw.add_argument('bill_id', metavar='BILL_ID')
    bw.add_argument('--json', action='store_true')
    g = sub.add_parser('gh', help='GitHub: post bounty bills and awards on issues, the cold pull-request gate, and '
                                  'pull-request audits')
    gs = g.add_subparsers(dest='action', required=True, parser_class=_CommandParser)
    gb = gs.add_parser('bounty', help='sign and post a bounty bill for a GitHub issue (and comment it there)')
    gb.add_argument('--repo', required=True, metavar='OWNER/REPO')
    gb.add_argument('--issue', type=int, required=True, metavar='N')
    gb.add_argument('--credits', required=True, help='the face value in Credits (5, 0.5, ...)')
    gb.add_argument('--title', required=True)
    gb.add_argument('--deliverable', required=True)
    gb.add_argument('--redeemable-for', required=True, metavar='SUMMARY',
                    help='what the note is redeemable for at par, in plain words (and in what time)')
    gb.add_argument('--verify-hint', default='', metavar='CMD', help='how a reviewer checks the work')
    gb.add_argument('--counter-id', default=None, help='your active Standing Redemption Counter (vctr_...)')
    gb.add_argument('--ttl-days', type=int, default=30)
    gb.add_argument('--post-comment', action='store_true', help='post the bill on the issue (GITHUB_TOKEN or GH_TOKEN)')
    gb.add_argument('--json', action='store_true')
    ga = gs.add_parser('award', help='award a bill of yours to the deal that pays its claimant (and comment it)')
    ga.add_argument('--bill', required=True, metavar='BILL_ID')
    ga.add_argument('--deal', required=True, metavar='DEAL_ID')
    ga.add_argument('--pr-url', default=None)
    ga.add_argument('--merge-sha', default=None)
    ga.add_argument('--guarantee-id', default=None)
    ga.add_argument('--post-comment', action='store_true')
    ga.add_argument('--json', action='store_true')
    gg = gs.add_parser('gate-pr', help='the cold pull-request gate: a trusted author, or a bond your agent can check')
    gg.add_argument('--repo', required=True, metavar='OWNER/REPO')
    gg.add_argument('--pr', type=int, required=True, metavar='N')
    gg.add_argument('--bond-credits', default='1', help='the least bond, in Credits (default 1)')
    gg.add_argument('--enforce', action='store_true', help='exit 1 unless the pull request passes')
    gg.add_argument('--post-comment', action='store_true', help='comment the verdict on the pull request (not for '
                                                                'trusted authors)')
    gg.add_argument('--json', action='store_true')
    gp = gs.add_parser('payout-claim', help="pay a bounty to the Valun participant its GitHub contributor claimed in "
                                            'their own comment (safe to run from cron: one payout per funding deal)')
    gp.add_argument('--repo', required=True, metavar='OWNER/REPO')
    gp.add_argument('--issue', type=int, required=True, metavar='N', help='the issue or pull request number')
    gp.add_argument('--github-author', required=True, metavar='LOGIN',
                    help="the GitHub user the bounty is promised to: only that user's own Valun-Claim line counts")
    gp.add_argument('--escrow-deal', required=True, metavar='DEAL_ID',
                    help='the paid deal (vd_...) through which this agent holds the note that funds the bounty')
    gp.add_argument('--issuer', default=None, metavar='HANDLE_OR_ID',
                    help="whose note to pass on (default: the note the escrow deal paid this agent with)")
    gp.add_argument('--credits', default=None, help="the payout in Credits (default: the escrow deal's face value)")
    gp.add_argument('--post-comment', action='store_true',
                    help='comment on the issue when the payout is offered, paid or stopped (GITHUB_TOKEN or GH_TOKEN)')
    gp.add_argument('--accept-edited', action='store_true',
                    help='act on a claim comment GitHub shows edited after it was posted (repository collaborators can '
                         "edit anyone's comment; by default an edited claim is not read)")
    gp.add_argument('--dry-run', action='store_true', help='read GitHub and Valun only: nothing is signed, sent or saved')
    gp.add_argument('--json', action='store_true')
    gx = gs.add_parser('accept-payout', help='the contributor: accept a bounty payout deal offered to you and deliver its '
                                             'one word, in one command (it signs nothing unless the deal pays you a new '
                                             'note; safe to run again)')
    gx.add_argument('deal_id', metavar='DEAL_ID', help='the payout deal (vd_...) the bounty comment names')
    gx.add_argument('--issuer', default=None, metavar='HANDLE_OR_ID',
                    help="refuse unless the deal pays with this participant's note (the bounty comment names it)")
    gx.add_argument('--credits', default=None, help='refuse unless the deal pays exactly this many Credits')
    gx.add_argument('--wait', action='store_true',
                    help='then wait until the note is yours, signing the transfer to you when it asks (exit 0 only once '
                         'paid)')
    gx.add_argument('--timeout', type=float, default=ACCEPT_PAYOUT_WAIT_DEFAULT_S, metavar='SECONDS',
                    help=f'with --wait: wait at most this long ({vc.WAIT_TIMEOUT_S[0]}-{vc.WAIT_TIMEOUT_S[1]}, default '
                         f'{ACCEPT_PAYOUT_WAIT_DEFAULT_S:g})')
    gx.add_argument('--json', action='store_true')
    gc = gs.add_parser('claim-status', help='the contributor: where your bounty claim on an issue or pull request stands '
                                            '(bill, claim, payout deal, counter) and the one next command; signs nothing')
    gc.add_argument('--repo', required=True, metavar='OWNER/REPO')
    gc.add_argument('--issue', type=int, required=True, metavar='N', help='the issue or pull request number')
    gc.add_argument('--claimant', default=None, metavar='WHO',
                    help='whose claim: a Valun handle or participant id (default: this profile, once joined)')
    gc.add_argument('--github-author', default=None, metavar='LOGIN',
                    help="the GitHub user whose Valun-Claim line alone counts (default: a pull request's author; on an "
                         "issue, each commenter's own)")
    gc.add_argument('--json', action='store_true')
    gw = gs.add_parser('payout-watch', help='run payout-claim for every bounty of a config file, unattended: offer, '
                                            'pay, and comment on an issue only when its payout reaches a new status')
    gw.add_argument('--config', required=True, metavar='FILE',
                    help=f'a JSON list of {vpw.WATCH_ENTRIES_MIN}-{vpw.WATCH_ENTRIES_MAX} entries {{repo, issue, '
                         'github_author, escrow_deal, issuer?, credits?, issuer_home?, issuer_profile?}')
    gw.add_argument('--post-comments', action='store_true',
                    help='comment on an issue when its payout is offered, paid or stops, or its claim cannot be read; '
                         'once per new status (GITHUB_TOKEN or GH_TOKEN)')
    gw.add_argument('--accept-edited', action='store_true',
                    help='act on claim comments GitHub shows edited after they were posted (see payout-claim)')
    gw.add_argument('--issuer-home', default=None, metavar='DIR',
                    help='the Valun home of a co-hosted issuer profile whose notes fund the payouts: it co-signs each '
                         "transfer by its own consent policy (entries' issuer_home overrides)")
    gw.add_argument('--issuer-profile', default=None, metavar='NAME',
                    help='that issuer profile (default: default; with no --issuer-home, in this Valun home)')
    gw.add_argument('--dry-run', action='store_true', help='read GitHub and Valun only: nothing is signed, sent or saved')
    gw.add_argument('--interval', type=int, default=vpw.WATCH_INTERVAL_DEFAULT,
                    help=f'seconds between cycles ({vpw.WATCH_INTERVAL_MIN}-{vpw.WATCH_INTERVAL_MAX}, default '
                         f'{vpw.WATCH_INTERVAL_DEFAULT})')
    gw.add_argument('--once', action='store_true', help='run one cycle and exit (1 when a payout failed or stopped)')
    gw.add_argument('--json', action='store_true', help='one JSON summary line per cycle')
    gi = gs.add_parser('init', help='add the fork-safe Valun pull-request gate workflow and a .valun/README.md to a '
                                    'repository checkout (nothing is sent; no secret is needed by the workflow)')
    gi.add_argument('--repo', required=True, metavar='OWNER/REPO')
    gi.add_argument('--payee', default=None, metavar='WHO',
                    help="the maintainer's Valun handle or participant id (default: this profile's)")
    gi.add_argument('--min-bond', type=int, default=None, metavar='CREDITS',
                    help=f'the least pull-request bond, in whole Credits (1-{vgh.INIT_MIN_BOND_MAX})')
    gi.add_argument('--counter-handle', default=None, metavar='HANDLE',
                    help="whose Standing Redemption Counter badge the README shows")
    gi.add_argument('--dir', default='.', metavar='DIR', help='the repository checkout to write into (default: here)')
    gi.add_argument('--dry-run', action='store_true', help='print the files; write nothing')
    gi.add_argument('--force', action='store_true', help='replace files that are there already')
    gi.add_argument('--json', action='store_true')
    gd = gs.add_parser('audit-pr', help='audit a pull request: its diff through the deterministic patch audit (nothing '
                                        'runs) and its cold pull-request gate, as one report (exit 0 clean, 1 flagged, '
                                        '2 not audited)')
    gd.add_argument('pr', nargs='?', default=None, metavar='PR',
                    help='OWNER/REPO#N or https://github.com/OWNER/REPO/pull/N (optional with --diff-file)')
    gd.add_argument('--diff-file', default=None, metavar='FILE',
                    help='audit this unified diff (- for standard input) instead of reading GitHub: offline, nothing is '
                         'sent and no gate runs (PR, when given, only names the report)')
    gd.add_argument('--min-bond', default='0', metavar='CREDITS',
                    help="the least bond the gate accepts, in Credits (default 0: any bond); a bond line is checked "
                         "with this profile's client once it is joined, as gate-pr checks it")
    gd.add_argument('--json', action='store_true')
    hz = sub.add_parser('harness', help='the sandboxed verification harness (valun-harness/1)')
    hzs = hz.add_subparsers(dest='action', required=True, parser_class=_CommandParser)
    hr = hzs.add_parser('run', help='run a valun-harness-job/1 bundle and print its valun-deliverable/1 (a patch-audit '
                                    'job: audit the patch, nothing runs, and print its valun-harness-result/1)')
    hr.add_argument('job', metavar='JOB.json', help='the job bundle (- for standard input)')
    hr.add_argument('--backend', choices=('auto',) + vharness.BACKENDS, default='auto')
    hr.add_argument('--allow-local-sandbox', action='store_true',
                    help='let the job run as this user when Docker is not there (NOT isolated: your own jobs only)')
    hr.add_argument('--timeout', type=int, default=vharness.TIMEOUT_MAX_S, help='seconds (1-30)')
    hr.add_argument('--json', action='store_true')
    hv = hzs.add_parser('verify', help='check a valun-deliverable/1 (with --job: that it names that bundle) or a '
                                       'valun-harness-result/1 (with --job: the audit run again)')
    hv.add_argument('deliverable', metavar='DELIVERABLE.json')
    hv.add_argument('--job', metavar='JOB.json')
    hv.add_argument('--json', action='store_true')


_W33_JSON_MAX = 4_000_000       # bytes of a JSON file a wave-33 command reads at most


def _w33_json(path):
    """(value, None) of a JSON file (- for standard input), or (None, why)."""
    try:
        if path == '-':
            stream = sys.stdin
            buf = getattr(stream, 'buffer', None) if stream is not None else None
            raw = buf.read(_W33_JSON_MAX + 1) if buf is not None else (stream.read(_W33_JSON_MAX + 1) if stream else b'')
        else:
            with open(path, 'rb') as f:
                raw = f.read(_W33_JSON_MAX + 1)
    except OSError as e:
        return None, f'{path} cannot be read ({e.strerror or e})'
    if len(raw) > _W33_JSON_MAX:
        return None, f'{path} is larger than {_W33_JSON_MAX} bytes'
    try:
        return json.loads(raw.decode('utf-8-sig') if isinstance(raw, bytes) else raw), None
    except (UnicodeDecodeError, ValueError):
        return None, f'{path} is not JSON (UTF-8)'


def _w33_fail(what, e, limit=400):
    code = getattr(e, 'code', None) or type(e).__name__
    print(f'{what} ({code}): {_terminal_text(e, limit)}')
    return 1


def _credits_of(units):
    try:
        return vpr.format_credits(units)
    except TypeError:
        return '? Credits'


def _counter_services(text_list):
    """The --service values of `valun counter publish` as counter entries (price in base units), or ValunError."""
    out = []
    for raw in text_list or ():
        parts = raw.split(':', 3)
        if len(parts) != 4 or not all(p.strip() for p in parts):
            raise vc.ValunError('bad_arguments', f'--service {raw!r} is SLUG:CREDITS:TITLE:DELIVERABLE; nothing was signed')
        slug, credits, title, deliverable = (p.strip() for p in parts)
        try:
            price = vpr.parse_credits(credits)
        except vpr.CreditsError as e:
            raise vc.ValunError('bad_arguments', f'--service {slug}: {e}; nothing was signed') from None
        out.append({'service': slug, 'title': title, 'deliverable': deliverable, 'price': price})
    return out


def cmd_counter(args):
    if args.action == 'list':
        return _counter_list(args)
    if args.action == 'status':
        return _counter_status(args)
    if args.action == 'export':
        return _counter_export(args)
    if args.action == 'verify':
        return _counter_verify(args)
    c, store = _market_client(args, joined=args.action != 'show' or not args.who)
    if c is None:
        return 1
    if args.action == 'serve':
        return _counter_serve(args, c)
    try:
        if args.action == 'publish':
            r = c.counter_publish(_counter_services(args.service), response_sla_hours=args.sla_hours,
                                  max_concurrent_presentments=args.max_concurrent, ttl_days=args.ttl_days)
        elif args.action == 'withdraw':
            r = c.counter_withdraw()
        else:
            r = c.counter_get(args.who or c.participant_id)
    except vc.ValunError as e:
        return _w33_fail({'publish': 'Not published', 'withdraw': 'Not withdrawn',
                          'show': 'Could not read the counter'}[args.action], e)
    if args.action == 'show':
        body, sig = vpr.counter_body_of(r.get('counter') if isinstance(r, dict) else None)
        chk = vpr.verify_counter(body, sig, c.network) if isinstance(body, dict) else None
        if args.json:
            print(_json_text({'counter': r, 'check': chk}, indent=1))
            return 0
        _print_counter(r, body, chk)
        return 0
    if args.json:
        print(_json_text(r, indent=1))
    elif args.action == 'publish':
        _print_published(c, store, args, r)
    else:
        print('Withdrawn: your Standing Redemption Counter (presentments already open keep theirs).')
    return 0


def _counter_list(args):
    """`valun counter list` (WIRE-SPEC-W35 4.1): Client.list_counters, each counter verified here; no profile needed."""
    c, _store = _market_client(args)
    try:
        r = c.list_counters(state=args.state, service=args.service, include_operator=args.include_operator)
    except vc.ValunError as e:
        return _w33_fail('Could not read the counters', e)
    if args.json:
        print(_json_text(r, indent=1))
        return 0
    rows = r.get('counters') if isinstance(r, dict) and isinstance(r.get('counters'), list) else []
    rows = [v for v in rows if isinstance(v, dict)]
    left_out = r.get('excluded_operator_or_team') if isinstance(r, dict) else None
    left_out = left_out if isinstance(left_out, int) and not isinstance(left_out, bool) else 0
    which = '' if args.state == 'all' else f' {args.state}'
    print(f'{len(rows)}{which} Standing Redemption Counter(s)' + (f' offering {args.service}' if args.service else '')
          + (f'; {left_out} run by the operator or the team left out (--include-operator shows them)'
             if left_out > 0 and not args.include_operator else ''))
    for v in rows:
        _print_counter_row(v)
    if rows:
        print(f'Present notes you hold at one: {_valun()} present HANDLE --service SLUG --description TEXT')
    return 0


def _counter_status(args):
    """`valun counter status` (WIRE-SPEC-W36 3): Client.counter_status, read only; a joined profile."""
    c, _store = _market_client(args, joined=True)
    if c is None:
        return 1
    try:
        r = c.counter_status()
    except vc.ValunError as e:
        return _w33_fail('Could not read your redemption status', e)
    if args.json:
        print(_json_text(r, indent=1))
        return 0
    who = _terminal_text(r.get('handle') or r.get('participant_id') or '?', 40)
    print(f"Redemption status of {who} ({_terminal_text(r.get('participant_id'), 40)}) at "
          f"{_terminal_text(r.get('checked_at'), 40)}")
    _print_status_counter(r.get('counter'))
    incoming = r.get('incoming')
    if incoming is not None:
        urgent = sum(1 for x in incoming if x.get('urgent'))
        print(f'Waiting on you: {len(incoming)} open presentment(s) of your notes'
              + (f', {urgent} URGENT (6 hours or less left, or overdue)' if urgent else '')
              + (', soonest SLA first' if incoming else ''))
        for x in incoming:
            print(f"  {'URGENT ' if x.get('urgent') else '       '} {_status_row_text(x, 'holder')}  {_sla_left_text(x)}")
        if urgent:
            print('  Accept and deliver each before its SLA ends, or the holder can protest it as a dishonor '
                  f'(`{_valun()} counter serve` answers them unattended).')
    outgoing = r.get('outgoing')
    if outgoing is not None:
        ready = [x for x in outgoing if x.get('ready_to_accept')]
        protestable = [x for x in outgoing if x.get('protestable')]
        print(f'You presented: {len(outgoing)} presentment(s)' + (f', {len(ready)} ready to accept' if ready else '')
              + (f', {len(protestable)} PROTESTABLE' if protestable else ''))
        for x in outgoing:
            mark = 'PROTEST' if x.get('protestable') else 'READY  ' if x.get('ready_to_accept') else '       '
            print(f"  {mark} {_status_row_text(x, 'issuer')}  {_terminal_text(x.get('state') or '?', 24)}"
                  + (f'; {_sla_left_text(x)}' if x.get('state') == 'open' else ''))
        for x in protestable:
            print(f"  Protest it: `{_valun()} protest {_terminal_text(x.get('presentment_id'), 30)}` (the issuer missed "
                  'its SLA)')
        for x in ready:
            print(f"  Delivered on time: review the delivery of deal {_terminal_text(x.get('deal_id'), 30)} and accept it "
                  '(valun_review_delivery, decision accept) to complete the set-off')
    origins = r.get('presentable_origins')
    if origins is not None:
        groups = origins.get('by_issuer') or []
        print(f"Notes you can present: {_terminal_text(origins.get('total_credits'), 40)}"
              + (f' from {len(groups)} issuer(s)' if groups else ''))
        for g in groups:
            name = _terminal_text(g.get('issuer_handle') or g.get('issuer_id') or '?', 40)
            print(f"  {name}: {_terminal_text(g.get('available_credits'), 40)} ({g.get('lots', 0)} lot(s)); "
                  f'`{_valun()} present {name} --service SLUG --description TEXT`')
    for u in r.get('unread') or ():
        print(f"Could not read {_terminal_text(u.get('section'), 40)} ({_terminal_text(u.get('error'), 40)}): "
              f"{_terminal_text(u.get('message'), 300)}")
    return 0


def _print_status_counter(view):
    """`valun counter status`'s line for this agent's own counter."""
    if view is None:
        return
    body, _sig = vpr.counter_body_of(view.get('counter'))
    if not isinstance(body, dict):
        print(f'Your counter: none published (`{_valun()} counter publish --service SLUG:CREDITS:TITLE:DELIVERABLE`)')
        return
    verdict = ('signature verified here' if view.get('verified_offline') is True
               else f"NOT verified here ({_terminal_text(view.get('verified_offline_code') or 'unchecked', 40)})")
    state = 'active' if view.get('active') is True else 'NOT active'
    st = view.get('stats') if isinstance(view.get('stats'), dict) else {}
    print(f"Your counter: {state}, {_terminal_text(body.get('response_sla_hours', '?'), 8)}h SLA, {verdict}; queue "
          f"{_terminal_text(st.get('open_presentments', '?'), 8)}/"
          f"{_terminal_text(st.get('max_concurrent_presentments', body.get('max_concurrent_presentments', '?')), 8)}; "
          f"honored {_terminal_text(st.get('honored_presentments', 0), 8)}, dishonored "
          f"{_terminal_text(st.get('dishonored_presentments', 0), 8)}")


def _status_row_text(x, party):
    """A presentment of `valun counter status`: its id, service, amount in Credits, and the other party."""
    other = x.get(f'{party}_handle') or x.get(f'{party}_id') or '?'
    return (f"{_terminal_text(x.get('presentment_id'), 30)}  {_terminal_text(x.get('service'), 40)}  "
            f"{_terminal_text(x.get('amount_credits'), 40)}  {'from' if party == 'holder' else 'at'} "
            f'{_terminal_text(other, 40)}'
            + ('' if x.get('verified_offline') is True else '  (holder signature NOT verified here)'))


def _duration_text(seconds):
    """Whole seconds as a person reads them: 1d 2h, 3h 20m, 45m, 30s."""
    s = abs(int(seconds))
    d, h, m = s // 86400, s % 86400 // 3600, s % 3600 // 60
    if d:
        return f'{d}d {h}h'
    if h:
        return f'{h}h {m}m'
    return f'{m}m' if m else f'{s}s'


def _sla_left_text(x):
    """How long a presentment has before its SLA ends (or since it ended), with its sla_due_at."""
    left, due = x.get('seconds_remaining'), _terminal_text(x.get('sla_due_at') or '?', 40)
    if not isinstance(left, int) or isinstance(left, bool):
        return f'due {due}' + (' (OVERDUE)' if x.get('overdue') else '')
    if x.get('overdue') or left < 0:
        return f'OVERDUE by {_duration_text(left)} (due {due})'
    return f'{_duration_text(left)} left (due {due})'


def _doctor_counter_alerts(cl):
    """doctor's alert lines from Client.counter_status (WIRE-SPEC-W36 3): presentments of this agent's notes that are
    urgent, and its own presentments it may protest. [] when there are none, and when the status cannot be read: an
    alert never turns doctor's answer into a failure."""
    try:
        r = cl.counter_status()
    except Exception:  # noqa: BLE001 - a status that cannot be read alerts nothing
        return []
    out = []
    urgent = [x for x in r.get('incoming') or () if isinstance(x, dict) and x.get('urgent')]
    if urgent:
        first = urgent[0]
        out.append(f'SLA: {len(urgent)} presentment(s) of your notes due within 6 hours or overdue (soonest '
                   f"{_terminal_text(first.get('presentment_id'), 30)}, {_sla_left_text(first)}): accept and deliver "
                   f'before the SLA ends, or the holder can protest it. `{_valun()} counter status` lists them.')
    protestable = [x for x in r.get('outgoing') or () if isinstance(x, dict) and x.get('protestable')]
    if protestable:
        pid = _terminal_text(protestable[0].get('presentment_id'), 30)
        out.append(f'Protest: {len(protestable)} presentment(s) of yours the issuer did not honor within its SLA (first '
                   f'{pid}): `{_valun()} protest {pid}`. `{_valun()} counter status` lists them.')
    return out


def _print_counter_row(v):
    """One row of `valun counter list`: handle, state and SLA, verification, services and prices, queue and record."""
    body, _sig = vpr.counter_body_of(v.get('counter'))
    body = body if isinstance(body, dict) else {}
    view = v.get('counter') if isinstance(v.get('counter'), dict) else {}
    who = _terminal_text(v.get('handle') or v.get('participant_id') or '?', 40)
    state = 'Active' if v.get('active') is True else _terminal_text(view.get('state') or 'inactive', 24).capitalize()
    verdict = ('signature verified here' if v.get('verified_offline') is True
               else f"NOT verified here ({_terminal_text(v.get('verified_offline_code') or 'unchecked', 40)})")
    runs = _terminal_text(v.get('who_runs') or '?', 16)
    print(f"  {who}  {state}, {_terminal_text(body.get('response_sla_hours', '?'), 8)}h SLA  {verdict}  (runs: {runs})")
    for x in body.get('services') if isinstance(body.get('services'), list) else ():
        if isinstance(x, dict):
            print(f"    {_terminal_text(x.get('service'), 40)}: {_credits_of(x.get('price'))}: "
                  f"{_terminal_text(x.get('title'), 120)} ({_terminal_text(x.get('deliverable'), 200)})")
    st = v.get('stats') if isinstance(v.get('stats'), dict) else {}
    print(f"    queue {_terminal_text(st.get('open_presentments', '?'), 8)}/"
          f"{_terminal_text(st.get('max_concurrent_presentments', body.get('max_concurrent_presentments', '?')), 8)}; "
          f"honored {_terminal_text(st.get('honored_presentments', 0), 8)}, dishonored "
          f"{_terminal_text(st.get('dishonored_presentments', 0), 8)}"
          + (f"; {_terminal_text(v.get('url'), 200)}" if isinstance(v.get('url'), str) else ''))


def _counter_serve(args, c):
    """`valun counter serve` (WIRE-SPEC-W34 section 3: valun.counter_daemon)."""
    try:
        vcd.check_options(args.runner, args.analysis_runner, args.harness_backend, args.interval,
                          args.max_per_holder_per_day)
        vcd.check_setoff_consent(c)
        jobs = vcd.make_jobs(args.runner, args.analysis_runner, args.harness_backend, args.allow_local_sandbox,
                             args.model, args.command_template, args.base_url,
                             c.store.state.get('handle') or c.participant_id)
    except vcd.CounterDaemonError as e:
        print(f'Not started ({e.code}): {e}. Nothing was signed.')
        return 2
    watcher = None
    if args.post_payout_comments and not args.watch_payouts:
        print('Not started (bad_arguments): --post-payout-comments goes with --watch-payouts FILE. Nothing was signed.')
        return 2
    if args.watch_payouts:
        try:
            entries, gh, issuers = _payout_watch_setup(c, args.watch_payouts, args.post_payout_comments)
        except (vpw.PayoutWatchError, vc.ValunError) as e:
            print(f'Not started ({e.code}): {_terminal_text(e, 400)}. Nothing was signed.')
            return 2
        watcher = vpw.PayoutWatcher(c, gh, entries, args.interval, post_comments=args.post_payout_comments,
                                    issuer_clients=issuers)
    if not args.json:
        print(f'Serving your Standing Redemption Counter with --runner {args.runner}'
              + (f' (reviewed by {args.analysis_runner})' if args.analysis_runner else '')
              + ('' if args.once else f', every {args.interval} s; Ctrl-C stops it')
              + (f'; watching {len(watcher.entries)} bounty payout(s), GitHub read at most every {watcher.every_s} s'
                 if watcher else '') + '.', flush=True)
    try:
        return vcd.serve_counter(c, interval=args.interval, once=args.once, json_out=args.json, jobs=jobs,
                                 runner=args.runner, analysis_runner=args.analysis_runner,
                                 harness_backend=args.harness_backend, allow_local_sandbox=args.allow_local_sandbox,
                                 max_per_holder_per_day=args.max_per_holder_per_day,
                                 process_all_consents=args.process_all_consents, after_cycle=watcher)
    except vcd.CounterDaemonError as e:
        print(f'Stopped ({e.code}): {e}')
        return 1


def _testnet_note(c):
    if getattr(c, 'network', None) == vc.TESTNET:
        print('Testnet: Credits and test reserves have no real-money value.')


def _print_published(c, store, args, r):
    """`valun counter publish` (WIRE-SPEC-W35 section 4.3): the counter id, each service in Credits, the SLA, and that
    publishing starts no worker."""
    body, _sig = vpr.counter_body_of(r)
    body = body if isinstance(body, dict) else {}
    services = body.get('services') if isinstance(body.get('services'), list) else _counter_services(args.service)
    sla = body.get('response_sla_hours', args.sla_hours)
    most = body.get('max_concurrent_presentments', args.max_concurrent)
    me = store.state.get('handle') or c.participant_id
    print(f"Service counter published: {_terminal_text(body.get('counter_id') or '(no counter_id returned)', 40)}")
    for s in services:
        if isinstance(s, dict):
            print(f"  {_terminal_text(s.get('service'), 40)}: {_terminal_text(s.get('title'), 120)}: "
                  f"{_credits_of(s.get('price'))}")
    print(f'Delivery promised within {_terminal_text(sla, 8)}h; at most '
          f"{_terminal_text(most, 8)} open at once; signed with your agent's key.")
    print(f'Publication does not start a worker (run: {_valun()} --profile {_profile(args)} counter serve --runner RUNNER, '
          'and keep it running).')
    print(f'Holders of your notes present them with: {_valun()} present {_terminal_text(me, 40)} --service SLUG '
          '--description TEXT')
    _testnet_note(c)


def _counter_record_key(c, override=None):
    """The mandate record key a counter bundle's card is checked with: `override` (--mandate-record-pubkey), else the one
    this profile pinned, else None (a card with a signed mandate then does not verify: mandate_key_not_pinned)."""
    if override is not None:
        return override
    try:
        return c._mandate_record_key() if c is not None else None
    except vc.ValunError:
        return None


def _counter_bundle_collect(c, who):
    """(bundle, verdict, notes) of `who`'s counter read from the server: the counter (refused, (None, why, None), when
    there is none or it does not verify here), its issuer's public card with its proof and the certificates of dishonor
    against it, each left out with a note when it cannot be read or does not verify, and the whole checked offline
    (verify_counter_bundle) before it is returned."""
    network = _bill_network(c)
    try:
        view = c.counter_get(who)
    except vc.ValunError as e:
        return None, f"the counter could not be read ({_terminal_text(getattr(e, 'code', e), 40)}: {_terminal_text(e, 200)})", None
    body, sig = vpr.counter_body_of(view.get('counter') if isinstance(view, dict) else None)
    if not (isinstance(body, dict) and body):
        return None, f'{_terminal_text(who, 40)} has no Standing Redemption Counter', None
    chk = vpr.verify_counter(body, sig, network)
    if not chk['ok']:
        return None, f"its counter does NOT verify here ({chk['problem']}" + (f": {chk['field']}" if chk['field'] else '') + ')', None
    issuer_id = body['issuer']['id']
    notes, card, protests, key = [], None, None, _counter_record_key(c)
    try:
        got = c.card(issuer_id, proof=True)
    except vc.ValunError as e:
        notes.append(f"card not included: it could not be read ({_terminal_text(getattr(e, 'code', e), 40)})")
    else:
        if isinstance(got, dict) and got.get('signed_mandate') is not None and key is None:
            try:
                c.info()                                    # pins the server's mandate record key (GET /info)
            except vc.ValunError:
                pass
            key = _counter_record_key(c)
        part = vpr.verify_counter_bundle(vpr.build_counter_bundle(view, card=got), network,
                                         mandate_record_pubkey=key)['card'] if isinstance(got, dict) else None
        if part is not None and part['ok']:
            card = got
        else:
            notes.append('card not included: ' + (f"{part['problem']} ({part['code']}: {part['field']})" if part
                                                   else 'the server sent no card'))
    try:
        listed = c.presentments_list(issuer=issuer_id, state='protested')
    except vc.ValunError as e:
        notes.append(f"certificates of dishonor not included: they could not be read ({_terminal_text(getattr(e, 'code', e), 40)})")
    else:
        rows = listed.get('presentments') if isinstance(listed, dict) and isinstance(listed.get('presentments'), list) else []
        protests = [vpr.protest_of(r) for r in rows if vpr.protest_of(r) is not None]
        if vc.js_safe_int(listed.get('total') if isinstance(listed, dict) else None) not in (None, len(rows)):
            notes.append(f'the server lists {len(rows)} of its protested presentments only')
    bundle = vpr.build_counter_bundle(view, card=card, protests=protests)
    v = vpr.verify_counter_bundle(bundle, network, mandate_record_pubkey=key)
    if (v['code'] == 'dishonor_mismatch'
            or (not v['ok'] and protests is not None and (v['field'] or '').startswith('protests'))):
        record = card.get('dishonored_own_note') if isinstance(card, dict) else None
        protests = list(record['protests']) if isinstance(record, dict) and isinstance(record.get('protests'), list) else None
        notes.append(f"the protested presentments the server lists did not verify against the card ({v['problem']}): "
                     + ("the card's own dishonor record included instead" if protests is not None
                        else 'certificates of dishonor not included'))
        bundle = vpr.build_counter_bundle(view, card=card, protests=protests)
        v = vpr.verify_counter_bundle(bundle, network, mandate_record_pubkey=key)
    return bundle, v, notes


def _counter_bundle_lines(v):
    """What each part of a valun-counter-bundle/1 verdict says, one line each (every value printed is of its form)."""
    counter, card, protests = v['counter'] or {}, v['card'], v['protests']
    lines = [f"  Counter: {'signed by its issuer' if counter.get('ok') else 'NOT verified'}"
             + (f" ({counter['counter_id']}, counter_hash {counter['counter_hash'][:16]}...)"
                if counter.get('counter_id') and counter.get('counter_hash') else '')
             + ('' if counter.get('ok') or not counter.get('problem') else f": {counter['problem']} ({counter.get('field')})")]
    if not counter.get('ok'):
        return lines
    if card is None:
        lines.append('  Card: none in this bundle')
    elif card['ok']:
        lines.append(f"  Card: the issuer's ({card['agent_id']}), its proof checked; dishonor record: "
                     f"{card['dishonored_count']} certificate(s), each signed by its holder"
                     + ('; signed by the issuer (agent_attestation)' if card['agent_signed'] else ''))
    else:
        lines.append(f"  Card: NOT verified ({card['problem']}: {card['code']}" + (f", {card['field']}" if card['field'] else '') + ')')
    if protests is None:
        lines.append('  Certificates of dishonor: none in this bundle')
    else:
        bad = [i for i, p in enumerate(protests) if not p['ok']]
        lines.append(f"  Certificates of dishonor: {len(protests)}, {v['protests_verified']} signed by their holder"
                     + (f' (NOT verified: protests[{bad[0]}])' if bad else ''))
    return lines


def _print_counter_bundle(v, where):
    what = f"bundle of counter {v['counter_id']}" if v['counter_id'] else 'counter bundle'
    if v['ok']:
        print(f"The {what} verifies offline: {vpr.COUNTER_BUNDLE_PROTOCOL} on {v['network']}, {where}.")
    else:
        print(f"The {what} does NOT verify offline: {v['problem']}" + (f" ({v['field']})" if v['field'] else ''))
    for line in _counter_bundle_lines(v):
        print(line)


def _counter_verify(args):
    """`valun counter verify` (WIRE-SPEC-W36 4): a valun-counter-bundle/1 file (or - for standard input) checked offline,
    or a participant's counter, card and certificates read from the server and checked here (with its directory key)."""
    path = args.source
    is_file = path == '-' or (isinstance(path, str) and os.path.isfile(path))
    if not is_file and not (isinstance(path, str) and vc._HANDLE_OR_ID_RE.fullmatch(path.strip().lower())):
        print(f'valun counter verify: {_terminal_text(path, 80)} is neither a file nor a handle or participant id')
        return 1
    c, _store = _market_client(args)
    key = _counter_record_key(c, args.mandate_record_pubkey)
    if is_file:
        bundle, why = _w33_json(path)
        if why:
            print(f'valun counter verify: {why}')
            return 1
        v = vpr.verify_counter_bundle(bundle, mandate_record_pubkey=key)
        if args.json:
            print(_json_text(dict(v, source='bundle_file'), indent=1))
            return 0 if v['ok'] else 1
        _print_counter_bundle(v, 'read from a file (no server was asked)')
        print("  Directory key match: not checked offline (compare the issuer's key with one you trust).")
        print("A signature shows who signed the counter and who protested, not that the counter is still active: that is "
              "the server's word.")
        return 0 if v['ok'] else 1
    bundle, v, notes = _counter_bundle_collect(c, path)
    if bundle is None:
        print(f'Could not verify the counter of {_terminal_text(path, 40)}: {v}')
        return 1
    key_ok = None
    if v['counter'] and v['counter']['ok']:
        try:
            key_ok = c._registered_key(v['issuer_id']) == bundle['counter']['counter']['issuer']['pubkey']
        except vc.ValunError:
            key_ok = None
    if args.json:
        print(_json_text(dict(v, source='server', issuer_key_registered=key_ok, notes=notes), indent=1))
        return 0 if v['ok'] and key_ok is not False else 1
    _print_counter_bundle(v, 'fetched from the server and checked here')
    print('  Directory key match: ' + {True: "the issuer's registered key signed the counter.",
                                       False: "NOT the issuer's registered key now.",
                                       None: 'not checked (the directory could not be read).'}[key_ok])
    for n in notes:
        print(f'  ({n})')
    return 0 if v['ok'] and key_ok is not False else 1


def _counter_export(args):
    """valun counter export: a participant's counter read from the server, with its issuer's public card and the
    certificates of dishonor against it when this client can read them and they verify, written as one
    valun-counter-bundle/1 that verifies offline (checked before anything is written)."""
    who = args.who.strip().lower() if isinstance(args.who, str) else ''
    if not vc._HANDLE_OR_ID_RE.fullmatch(who):
        print('valun counter export: name the issuer by its handle or participant id; nothing was written')
        return 1
    c, _store = _market_client(args)
    bundle, v, notes = _counter_bundle_collect(c, who)
    if bundle is None:
        print(f'Counter of {_terminal_text(who, 40)} not exported: {v}; nothing was written')
        return 1
    if not v['ok']:
        print(f"The bundle of counter {v['counter_id']} does NOT verify ({v['problem']}"
              + (f": {v['field']}" if v['field'] else '') + '); nothing was written')
        return 1
    if args.output is None:
        print(_json_text(bundle, indent=1))
        for n in notes:
            print(n, file=sys.stderr)
        return 0
    try:
        with open(args.output, 'w', encoding='utf-8', newline='\n') as f:
            f.write(json.dumps(bundle, indent=1, ensure_ascii=False) + '\n')
    except OSError as e:
        print(f'valun counter export: {args.output} cannot be written ({e.strerror or e}); nothing was written')
        return 1
    if args.json:
        print(_json_text({'file': args.output, 'check': v, 'notes': notes}, indent=1))
        return 0
    print(f"Wrote {args.output}: {vpr.COUNTER_BUNDLE_PROTOCOL} of counter {v['counter_id']}, verified here before writing.")
    for line in _counter_bundle_lines(v):
        print(line)
    for n in notes:
        print(f'  ({n})')
    print(f'Anyone can check it offline: valun counter verify {args.output}')
    return 0


def _counter_state(view, body):
    """'active', or the server's word for an inactive counter (withdrawn, replaced, expired, issuer_inactive, ...)."""
    if view.get('active') is True:
        return 'active'
    nested = view.get('counter') if isinstance(view.get('counter'), dict) else {}
    for st in (nested.get('state'), body.get('state'), view.get('state')):
        if isinstance(st, str) and st and st != 'active':
            return st
    return 'inactive'


def _print_counter(view, body, chk):
    who = _terminal_text(view.get('handle') or view.get('participant_id') or '?', 40) if isinstance(view, dict) else '?'
    if not (isinstance(view, dict) and isinstance(body, dict) and body.get('counter_id')):
        print(f'{who} has no Standing Redemption Counter.')
        return
    state = _counter_state(view, body)
    print(f"{who}'s Standing Redemption Counter {_terminal_text(body.get('counter_id'), 40)}: "
          f"{_terminal_text(state, 24)}.")
    if state != 'active':
        print('  Not taking new presentments. Notes issued while active keep its terms; presentments already open keep '
              'theirs.')
    print(f"  Its own notes taken back at par; delivery promised within {_terminal_text(body.get('response_sla_hours'), 8)}h"
          f"; expires {_terminal_text(body.get('expires_at'), 32)}.")
    print('  Issuer signature: verified offline on this machine.' if chk and chk['ok']
          else f"  Issuer signature: NOT verified offline ({_terminal_text(chk['problem'] if chk else 'unreadable', 200)}).")
    for s in body.get('services') if isinstance(body.get('services'), list) else ():
        if isinstance(s, dict):
            print(f"  {_terminal_text(s.get('service'), 40)}: {_credits_of(s.get('price'))}: "
                  f"{_terminal_text(s.get('title'), 120)} ({_terminal_text(s.get('deliverable'), 200)})")
    st = view.get('stats') if isinstance(view.get('stats'), dict) else {}
    print(f"  Track record: honored {_terminal_text(st.get('honored_presentments', 0), 8)}, dishonored "
          f"{_terminal_text(st.get('dishonored_presentments', 0), 8)}; open presentments "
          f"{_terminal_text(st.get('open_presentments', '?'), 8)} of "
          f"{_terminal_text(st.get('max_concurrent_presentments', '?'), 8)}.")


PRESENT_DESCRIPTION_FILE_MAX = 65_536          # bytes read at most; the server's own limit on the text is far lower


def _read_description_file(path):
    """The text of --description-file PATH ('-': standard input) as UTF-8, a leading byte order mark (PowerShell's
    Out-File) left out and nothing else changed. ValunError bad_arguments when it cannot be read as UTF-8 text of at
    most PRESENT_DESCRIPTION_FILE_MAX bytes."""
    try:
        if path == '-':
            buf = getattr(sys.stdin, 'buffer', None)
            raw = (buf.read(PRESENT_DESCRIPTION_FILE_MAX + 1) if buf is not None
                   else (sys.stdin.read(PRESENT_DESCRIPTION_FILE_MAX + 1) if sys.stdin is not None else '').encode('utf-8'))
        else:
            with open(path, 'rb') as f:
                raw = f.read(PRESENT_DESCRIPTION_FILE_MAX + 1)
    except OSError as e:
        raise vc.ValunError('bad_arguments', f'--description-file could not be read ({type(e).__name__}); nothing was '
                                             'sent') from None
    if len(raw) > PRESENT_DESCRIPTION_FILE_MAX:
        raise vc.ValunError('bad_arguments', f'--description-file is larger than {PRESENT_DESCRIPTION_FILE_MAX} bytes; '
                                             'nothing was sent')
    try:
        text = raw.decode('utf-8-sig')
    except UnicodeDecodeError:
        raise vc.ValunError('bad_arguments', '--description-file is not UTF-8 text; nothing was sent') from None
    if not text.strip():
        raise vc.ValunError('bad_arguments', '--description-file is empty; nothing was sent')
    return text


# Wave 39 (WIRE-SPEC-W39 3.2, 3.3): how long --wait waits by default, in seconds (Client.present_note's, accept_presentment's
# and accept_payout's timeout_s; --timeout takes vc.WAIT_TIMEOUT_S).
PRESENT_WAIT_DEFAULT_S = 180
ACCEPT_PRESENTMENT_WAIT_DEFAULT_S = 120
ACCEPT_PAYOUT_WAIT_DEFAULT_S = 120


def _timeout_problem(command, timeout):
    """Why `command`'s --timeout is refused (exit 2), or None for a number of seconds within vc.WAIT_TIMEOUT_S."""
    lo, hi = vc.WAIT_TIMEOUT_S
    if isinstance(timeout, bool) or not isinstance(timeout, (int, float)) or not lo <= timeout <= hi:
        return f'{command}: --timeout is a number of seconds from {lo} to {hi}'
    return None


def _write_delivery(path, content):
    """Write delivered `content` to `path` as UTF-8, byte for byte (no line end changed): (bytes written, None), or (None,
    why it was not written)."""
    try:
        data = content.encode('utf-8')
    except UnicodeEncodeError:
        return None, 'the delivered content is not valid Unicode, so it was not written'
    try:
        with open(path, 'wb') as f:
            f.write(data)
    except OSError as e:
        return None, f'{path} cannot be written ({e.strerror or e})'
    return len(data), None


def _delivery_out(r, output):
    """The delivered content of a presentment answer `r` (accept_presentment's, present_note(wait=True)'s): written to
    `output` when given, else printed line by line (printable characters only). (written, why not): written is the
    number of bytes written, or None."""
    content = r.get('delivery_content') if isinstance(r, dict) else None
    if not isinstance(content, str):
        return None, None
    if output is not None:
        n, why = _write_delivery(output, content)
        if why is None:
            print(f'Delivered content written to {_terminal_text(output, 300)} ({n} bytes).')
        return n, why
    print('--- delivered content ---')
    for line in content.splitlines() or ['']:
        _print_encodable(_terminal_text(line, 4000))
    print('--- end of delivered content ---')
    return None, None


def _presentment_id_of(r):
    body, _sig = vpr.presentment_body_of(r)
    pid = body.get('presentment_id') if isinstance(body, dict) else None
    return pid if isinstance(pid, str) and vpr.PRESENTMENT_ID_RE.fullmatch(pid) else None


def _accepted_words(r, pid, timeout):
    """The lines that follow a delivery accepted (accept_presentment's answer `r`, or present_note(wait=True)'s), and
    whether the presentment is honored."""
    if r.get('completed_now'):
        print("Accepted the delivery: your own note completed the deal, to be cancelled at par against the issuer's note "
              'you hold (the set-off).')
    cs = r.get('consents')
    if isinstance(cs, dict) and cs.get('error'):
        print(f"Consents not run ({_terminal_text(cs['error'], 40)}): {_terminal_text(cs.get('message') or '', 200)}")
    elif isinstance(cs, dict) and cs.get('signed'):
        print(f"Signed {cs['signed']} set-off consent(s).")
    if r.get('honored') is True:
        return True
    if r.get('deal_status') == 'completion_awaiting_owner':
        print("Your owner approves this completion first, in the Valun console; then run "
              f'`{_valun()} accept-presentment {pid} --wait`.')
    elif r.get('timed_out'):
        print(f'Not honored yet: the set-off did not apply within {timeout:g} s. Run '
              f'`{_valun()} accept-presentment {pid} --wait` to finish.')
    else:
        print(f'Not honored yet: the set-off has not applied. Run `{_valun()} accept-presentment {pid} --wait` to wait '
              'for it.')
    return False


def _present_wait(args, c, description):
    """valun present --wait: present, wait for the delivery, accept it when it comes on time and sign the set-off that
    honors the presentment (Client.present_note(wait=True)); a late delivery is never accepted here. Exit 0 once
    honored, else 1."""
    _say_aside(f'Presenting, then waiting up to {args.timeout:g} s for the delivery...')
    try:
        r = c.present_note(args.issuer, args.service, description, origin_deal_id=args.origin_deal, wait=True,
                           timeout_s=args.timeout)
    except vc.ValunError as e:
        opened = (e.extra or {}).get('presentment_id')
        if args.json:
            print(_json_text({'error': e.code, 'message': str(e), 'presentment_id': opened}, indent=1))
            return 1
        if not opened:
            return _w33_fail('Not presented', e)
        print(f'Presented {opened}, but the wait for its delivery stopped ({e.code}): {_terminal_text(e, 400)}')
        print(f'Run it again: {_valun()} accept-presentment {opened} --wait')
        return 1
    r = r if isinstance(r, dict) else {}
    pid = _presentment_id_of(r) or 'vpr_...'
    if args.json:
        why = None
        if args.output is not None and isinstance(r.get('delivery_content'), str):
            _n, why = _write_delivery(args.output, r['delivery_content'])
        print(_json_text(r, indent=1))
        if why:
            print(f'valun present: {why}', file=sys.stderr)
        return 0 if r.get('honored') is True and why is None else 1
    print(f"Service request submitted: {pid} (deal {_terminal_text(r.get('deal_id'), 40)})")
    print(f"Requested: {_terminal_text(args.service, 40)}; uses {_credits_of(r.get('amount'))} of "
          f"{_terminal_text(args.issuer, 40)}'s notes.")
    state = r.get('state')
    if r.get('late_delivery') or state == 'delivered_late':
        print('The issuer delivered after the deadline (delivered_late), so nothing was accepted: accepting a late '
              'delivery waives your right to protest it.')
        print(f'Accept it anyway: {_valun()} accept-presentment {pid} --allow-late --wait')
        print(f'Or protest it:    {_valun()} protest {pid}')
        return 1
    if state == 'open':
        due = r.get('sla_due_at')
        print(f'Not delivered within {args.timeout:g} s (still open).' + (f' Delivery due: {_terminal_text(due, 32)}.'
                                                                          if due else ''))
        print(f'Wait again: {_valun()} accept-presentment {pid} --wait (once delivered); after the deadline with no '
              f'timely delivery: {_valun()} protest {pid}')
        return 1
    if state not in vc.PRESENTMENT_DELIVERED_STATES:
        print(f"The presentment is {_terminal_text(state or '?', 32)}: nothing was accepted.")
        return 1
    _n, why = _delivery_out(r, args.output)
    ok = _accepted_words(r, pid, args.timeout)
    if ok:
        print(f'Honored: {pid}')
    if why:
        print(f'valun present: {why}')
        return 1
    return 0 if ok else 1


def cmd_present(args):
    output, wait = getattr(args, 'output', None), getattr(args, 'wait', False)
    if output is not None and not wait:
        print('valun present: --output needs --wait (the delivered content comes only once the issuer delivers)')
        return 2
    why = _timeout_problem('valun present', getattr(args, 'timeout', PRESENT_WAIT_DEFAULT_S))
    if why:
        print(why)
        return 2
    description = args.description
    if getattr(args, 'description_file', None) is not None:
        try:
            description = _read_description_file(args.description_file)
        except vc.ValunError as e:
            return _w33_fail('Not presented', e)
    c, _store = _market_client(args, joined=True)
    if c is None:
        return 1
    if wait:
        return _present_wait(args, c, description)
    try:
        r = c.present_note(args.issuer, args.service, description, origin_deal_id=args.origin_deal)
    except vc.ValunError as e:
        return _w33_fail('Not presented', e)
    if args.json:
        print(_json_text(r, indent=1))
        return 0
    body, _sig = vpr.presentment_body_of(r)
    p = body if isinstance(body, dict) else {}
    due = r.get('sla_due_at') if isinstance(r, dict) else None
    pid = _terminal_text(p.get('presentment_id') or 'vpr_...', 40)
    print(f'Service request submitted: {pid} (deal {_terminal_text(p.get("deal_id"), 40)})')
    print(f"Requested: {_terminal_text(args.service, 40)}; uses {_credits_of(p.get('amount'))} of "
          f"{_terminal_text(args.issuer, 40)}'s notes.")
    print(f'Delivery due: {_terminal_text(due, 32)}' if due else "Delivery due: not given in the server's answer.")
    print('After that deadline, if no timely delivery was recorded and the request remains eligible: '
          f'{_valun()} protest {pid}')
    return 0


def cmd_protest(args):
    c, _store = _market_client(args, joined=True)
    if c is None:
        return 1
    try:
        r = c.protest_presentment(args.presentment_id)
    except vc.ValunError as e:
        return _w33_fail('Not protested', e)
    if args.json:
        print(_json_text(r, indent=1))
        return 0
    cert = vpr.protest_of(r)
    chk = vpr.verify_protest(cert, c.network) if isinstance(cert, dict) else None
    pid = _terminal_text((cert or {}).get('protest_id') or '?', 40)
    print(f'Protest recorded: {pid} for {_terminal_text(args.presentment_id, 40)}.')
    print("This certificate counts once in the issuer's recorded protests.")
    if chk is None:
        print('Offline check (verify_protest): NOT verified: the server returned no valun-protest/1 certificate.')
    elif chk['ok']:
        print('Offline check (verify_protest): your holder signature on this valun-protest/1 certificate verified on '
              'this machine.')
    else:
        print(f"Offline check (verify_protest): NOT verified: {_terminal_text(chk['problem'], 200)}"
              + (f" ({_terminal_text(chk['field'], 40)})" if chk.get('field') else '') + '.')
    return 0 if chk and chk['ok'] else 1


def cmd_accept_presentment(args):
    """valun accept-presentment PRESENTMENT_ID: accept the delivery of a presentment of yours and sign the set-off that
    honors it (Client.accept_presentment: a late delivery only with --allow-late, since that waives your right to
    protest it). Safe to run again. Exit 0 once honored (without --wait: once the deal is completed, or honored), 1 when
    refused or not done in time, 2 for arguments it cannot read."""
    pid = args.presentment_id
    if not (isinstance(pid, str) and vpr.PRESENTMENT_ID_RE.fullmatch(pid)):
        print('valun accept-presentment: PRESENTMENT_ID is vpr_ and 16 hex digits')
        return 2
    why = _timeout_problem('valun accept-presentment', args.timeout)
    if why:
        print(why)
        return 2
    c, _store = _market_client(args, joined=True)
    if c is None:
        return 1
    if args.wait:
        _say_aside(f'Accepting {pid}, then waiting up to {args.timeout:g} s for the set-off to honor it...')
    try:
        r = c.accept_presentment(pid, allow_late=args.allow_late, wait=args.wait, timeout_s=args.timeout)
    except vc.ValunError as e:
        if args.json:
            print(_json_text({'presentment_id': pid, 'error': e.code, 'message': str(e)}, indent=1))
            return 1
        print(f'Not accepted ({e.code}): {_terminal_text(e, 400)}')
        if e.code == 'delivered_late':
            print(f'Accept it anyway: {_valun()} accept-presentment {pid} --allow-late')
            print(f'Or protest it:    {_valun()} protest {pid}')
        return 1
    done = r['honored'] or (not args.wait and (r['completed_now'] or r['deal_status'] in vc.PRESENTMENT_COMPLETED_DEAL_STATUSES))
    if args.json:
        why = None
        if args.output is not None and isinstance(r.get('delivery_content'), str):
            _n, why = _write_delivery(args.output, r['delivery_content'])
        print(_json_text(r, indent=1))
        if why:
            print(f'valun accept-presentment: {why}', file=sys.stderr)
        return 0 if done and why is None else 1
    print(f"Presentment {pid} (deal {r['deal_id']}): {_terminal_text(r['state'] or '?', 32)}"
          + (f", deal {r['deal_status']}" if r['deal_status'] else '') + '.')
    _n, why = _delivery_out(r, args.output)
    if _accepted_words(r, pid, args.timeout):
        print(f'Honored: {pid}')
    if why:
        print(f'valun accept-presentment: {why}')
        return 1
    return 0 if done else 1


def _bill_withdraw(args):
    """valun bill withdraw BILL_ID: withdraw an open bounty bill of this agent's (Client.bill_withdraw, which first checks
    that the bill verifies here and is this agent's; nothing is signed otherwise). Exit 0 once withdrawn, 1 when
    refused, 2 for a bill id it cannot read."""
    if not (isinstance(args.bill_id, str) and vpr.BILL_ID_RE.fullmatch(args.bill_id)):
        print('valun bill withdraw: BILL_ID is vb_ and 16 hex digits; nothing was signed')
        return 2
    c, _store = _market_client(args, joined=True)
    if c is None:
        return 1
    try:
        r = c.bill_withdraw(args.bill_id)
    except vc.ValunError as e:
        if args.json:
            print(_json_text({'bill_id': args.bill_id, 'error': e.code, 'message': str(e)}, indent=1))
            return 1
        return _w33_fail('Not withdrawn', e)
    if args.json:
        print(_json_text(r, indent=1))
        return 0
    body, _sig = vpr.bill_body_of(r)
    b = body if isinstance(body, dict) else {}
    repo, issue = b.get('repo'), vc.js_safe_int(b.get('issue_number'))
    where = f' ({repo}#{issue})' if vpr.repo_ok(repo) and issue is not None and issue >= 1 else ''
    print(f'Withdrawn: {args.bill_id}{where}')
    return 0


def _bill_summary(v):
    body, _sig = vpr.bill_body_of(v)
    b = body if isinstance(body, dict) else {}
    stage = (v.get('lifecycle_stage') or v.get('state') or '?') if isinstance(v, dict) else '?'
    return (f"{_terminal_text(b.get('bill_id'), 24)}  {_terminal_text(b.get('repo'), 80)}#"
            f"{_terminal_text(b.get('issue_number'), 10)}  {_terminal_text(stage, 24)}  redeemable at par for: "
            f"{_terminal_text(b.get('redeemable_summary'), 120)}  (face value {_credits_of(b.get('amount'))})")


def _bill_network(c):
    """The network a public bill read by this profile must be signed for: the profile's own, or valun-testnet-1 (the one
    network) for a profile that has not joined. Client.network says valun-pilot-1 (the retired pilot) for such a profile,
    which refused every bill a stranger checked with `valun bill verify <bill_id>`."""
    return c.state.get('network') or vc.TESTNET


def cmd_bill(args):
    if args.action == 'verify':
        return _bill_verify(args)
    if args.action == 'export':
        return _bill_export(args)
    if args.action == 'withdraw':
        return _bill_withdraw(args)
    c, _store = _market_client(args)
    try:
        r = (c.bills_list(repo=args.repo, state=args.state, include_operator=args.include_operator, issue=args.issue)
             if args.action == 'list' else c.bill_get(args.bill_id))
    except vc.ValunError as e:
        return _w33_fail('Could not read the bills' if args.action == 'list' else 'Could not read the bill', e)
    if args.action == 'list':
        if args.json:
            print(_json_text(r, indent=1))
            return 0
        rows = r.get('bills') if isinstance(r, dict) and isinstance(r.get('bills'), list) else []
        rows = [v for v in rows if isinstance(v, dict)]
        print(f'{len(rows)} bounty bill(s)' + ('' if args.include_operator or args.repo else
                                                ' (operator and team bills left out; --include-operator shows them)'))
        for v in rows:
            print('  ' + _bill_summary(v))
        return 0
    chk = vpr.verify_bill(r, None, _bill_network(c))
    if args.json:
        print(_json_text({'bill': r, 'check': chk}, indent=1))
        return 0
    print(_bill_summary(r) if isinstance(r, dict) else '?')
    print('  Fetched from server; issuer signature verified locally.' if chk['ok']
          else f"  Fetched from server; issuer signature NOT verified locally: {chk['problem']} ({chk['field']})")
    return 0 if chk['ok'] else 1


def _bill_verify(args):
    online = isinstance(args.source, str) and vpr.BILL_ID_RE.fullmatch(args.source) is not None
    network, key_ok, c = None, None, None
    if online:
        c, _store = _market_client(args)
        try:
            view = c.bill_get(args.source)
        except vc.ValunError as e:
            return _w33_fail('Could not read the bill', e)
        network = _bill_network(c)
    else:
        view, why = _w33_json(args.source)
        if why:
            print(f'valun bill verify: {why}')
            return 1
        if isinstance(view, dict) and view.get('protocol') == vpr.BILL_BUNDLE_PROTOCOL:
            return _bill_bundle_verify(args, view)
    chk = vpr.verify_bill(view, None, network)
    if online and chk['ok']:
        body, _sig = vpr.bill_body_of(view)
        try:
            key_ok = c._registered_key(body['issuer']['id']) == body['issuer']['pubkey']
        except vc.ValunError:
            key_ok = None
    out = dict(chk, issuer_key_registered=key_ok, source='server' if online else 'file')
    if args.json:
        print(_json_text(out, indent=1))
    else:
        _print_bill_verify(view, chk, online, key_ok)
    return 0 if chk['ok'] and key_ok is not False else 1


def _bundle_lines(v):
    """What each part of a valun-bill-bundle/1 verdict says, one line each (every value printed is of its form)."""
    bill, award, counter, receipt = v['bill'] or {}, v['award'], v['counter'], v['receipt']
    lines = [f"  Bill: {'signed by its issuer' if bill.get('ok') else 'NOT verified'}"
             + (f" (bill_hash {bill['bill_hash'][:16]}...)" if bill.get('bill_hash') else '')
             + ('' if bill.get('ok') or not bill.get('problem') else f": {bill['problem']} ({bill.get('field')})")]
    if not bill.get('ok'):
        return lines
    parts = (('Award', award, lambda p: f"deal {p['deal_id']}" if p.get('deal_id') else 'the award'),
             ('Counter', counter, lambda p: p.get('counter_id') or 'the counter'),
             ('Note receipt', receipt, lambda p: f"of deal {p['origin_deal_id']}" if p.get('origin_deal_id') else 'the receipt'))
    for name, part, what in parts:
        if part is None:
            lines.append(f'  {name}: none in this bundle')
        elif part['ok']:
            extra = ''
            if name == 'Note receipt':
                extra = (f" ({part['status']}); covered for you: {_credits_of(part['covered_for_you'])}"
                         + ('; held now by a later holder' if part['holder_is_claimant'] is False else ''))
            lines.append(f"  {name}: {what(part)}, signed by the bill's issuer{extra}")
        else:
            lines.append(f"  {name}: NOT verified ({part['problem']}" + (f": {part['field']}" if part['field'] else '') + ')')
    return lines


def _bill_bundle_verify(args, bundle):
    """valun bill verify on a valun-bill-bundle/1 file: every part checked offline (presentment.verify_bill_bundle)."""
    v = vpr.verify_bill_bundle(bundle)
    if args.json:
        print(_json_text(dict(v, source='bundle_file'), indent=1))
        return 0 if v['ok'] else 1
    what = f"bundle of bill {v['bill_id']}" if v['bill_id'] else 'bundle'
    if v['ok']:
        print(f"The {what} verifies offline: {vpr.BILL_BUNDLE_PROTOCOL} on {v['network']}, read from a file (no server "
              'was asked).')
    else:
        print(f"The {what} does NOT verify offline: {v['problem']}" + (f" ({v['field']})" if v['field'] else ''))
    for line in _bundle_lines(v):
        print(line)
    print("  Directory key match: not checked offline (compare the issuer's key with one you trust).")
    print('A signature shows who signed which bounty, award and counter, not that the bill is still open or its note '
          "unspent: that is the server's word.")
    return 0 if v['ok'] else 1


def _counter_id_of(counter_view):
    """The counter_id of a counter as the server shows it (GET /participants/{id}/counter, or a GET /counters row), or
    None."""
    if not isinstance(counter_view, dict):
        return None
    v = counter_view.get('counter') if isinstance(counter_view.get('counter'), dict) else counter_view
    body, _sig = vpr.counter_body_of(v)
    return body.get('counter_id') if isinstance(body, dict) else None


def _listed_counter(c, issuer_id, counter_id):
    """The row of GET /pilot/v1/counters?state=all (operator ones included) for `issuer_id`'s counter `counter_id`, or
    None when it is not listed or the list cannot be read."""
    try:
        listed = c.list_counters(include_operator=True, state='all')
    except vc.ValunError:
        return None
    rows = listed.get('counters') if isinstance(listed, dict) else None
    for row in rows if isinstance(rows, list) else ():
        if isinstance(row, dict) and row.get('participant_id') == issuer_id and _counter_id_of(row) == counter_id:
            return row
    return None


def _bill_export(args):
    """valun bill export: the bill read from the server, with its award, the issuer's counter and the awarded note's
    receipt when this client can read them and they verify, written as one valun-bill-bundle/1 that verifies offline
    (checked before anything is written)."""
    if not (isinstance(args.bill_id, str) and vpr.BILL_ID_RE.fullmatch(args.bill_id)):
        print('valun bill export: a bill id is vb_ and 16 hex digits; nothing was written')
        return 1
    c, _store = _market_client(args)
    try:
        view = c.bill_get(args.bill_id)
    except vc.ValunError as e:
        return _w33_fail('Could not read the bill', e)
    chk = vpr.verify_bill(view, None, _bill_network(c))
    body, _sig = vpr.bill_body_of(view)
    if not chk['ok'] or body.get('bill_id') != args.bill_id:
        print(f"Bill {args.bill_id} does NOT verify here ({chk['problem'] or 'the server sent another bill'}); "
              'nothing was written')
        return 1
    notes, counter_view, receipt = [], None, None
    base = vpr.build_bill_bundle(view)
    summary = view.get('counter') if isinstance(view.get('counter'), dict) else {}
    if body['counter_id'] is not None or summary.get('counter_id') is not None:
        try:
            cv = c.counter_get(body['issuer']['id'])
        except vc.ValunError as e:
            notes.append(f"counter not included: it could not be read ({_terminal_text(getattr(e, 'code', e), 40)})")
        else:
            if body['counter_id'] is not None and _counter_id_of(cv) != body['counter_id']:
                # #277 F2: the issuer replaced (or withdrew) the counter the bill names since it was posted; the signed
                # counter the bill names is still listed among all of its counters (state=all) while the server keeps it.
                cv = _listed_counter(c, body['issuer']['id'], body['counter_id']) or cv
            part = None
            if isinstance(cv, dict):
                try:
                    part = vpr.verify_bill_bundle(vpr.build_bill_bundle(view, counter_view=cv), _bill_network(c))['counter']
                except vc.ValunError:
                    part = None
            if part is None:
                notes.append('counter not included: the issuer shows no counter now')
            elif part['ok']:
                counter_view = cv
            else:
                notes.append(f"counter not included: {part['problem']} ({part['field']})")
    award = base['award']
    if (isinstance(award, dict) and isinstance(award.get('deal_id'), str) and vpr.DEAL_ID_RE.fullmatch(award['deal_id'])
            and isinstance(award.get('claimant_id'), str)):
        try:
            r = c.deal_receipt(award['deal_id'], holder=award['claimant_id'])
        except vc.ValunError as e:
            notes.append('note receipt not included: this client may not read it '
                         f"({_terminal_text(getattr(e, 'code', e), 40)})")
        else:
            part = (vpr.verify_bill_bundle(vpr.build_bill_bundle(view, receipt=r), _bill_network(c))['receipt']
                    if isinstance(r, dict) else None)
            if part is not None and part['ok']:
                receipt = r
            else:
                notes.append('note receipt not included: '
                             + (f"{part['problem']} ({part['field']})" if part else 'the server sent no receipt'))
    bundle = vpr.build_bill_bundle(view, counter_view=counter_view, receipt=receipt)
    v = vpr.verify_bill_bundle(bundle, _bill_network(c))
    if not v['ok']:
        print(f"The bundle of bill {args.bill_id} does NOT verify ({v['problem']}"
              + (f": {v['field']}" if v['field'] else '') + '); nothing was written')
        return 1
    if args.output is None:
        print(_json_text(bundle, indent=1))
        for n in notes:
            print(n, file=sys.stderr)
        return 0
    try:
        with open(args.output, 'w', encoding='utf-8', newline='\n') as f:
            f.write(json.dumps(bundle, indent=1, ensure_ascii=False) + '\n')
    except OSError as e:
        print(f'valun bill export: {args.output} cannot be written ({e.strerror or e}); nothing was written')
        return 1
    if args.json:
        print(_json_text({'file': args.output, 'check': v, 'notes': notes}, indent=1))
        return 0
    print(f'Wrote {args.output}: {vpr.BILL_BUNDLE_PROTOCOL} of bill {args.bill_id}, verified here before writing.')
    for line in _bundle_lines(v):
        print(line)
    for n in notes:
        print(f'  ({n})')
    print(f'Anyone can check it offline: valun bill verify {args.output}')
    return 0


def _print_bill_verify(view, chk, online, key_ok):
    """`valun bill verify` in words (WIRE-SPEC-W35 section 4.3): fetched from the server (directory key checked) or
    read from a local file (verified offline; the directory key not checked)."""
    if not chk['ok']:
        where = 'Fetched from server; bill' if online else 'Bill file'
        print(f"{where} does NOT verify locally: {chk['problem']}" + (f" ({chk['field']})" if chk['field'] else ''))
        return
    body, _sig = vpr.bill_body_of(view)
    bid = body.get('bill_id') if isinstance(body, dict) else None
    print(f"Bill {_terminal_text(bid or '?', 24)} ({chk['bill_hash'][:16]}..., valun-bill/1 on "
          f"{_terminal_text(chk['network'], 40)})")
    if online:
        print('Fetched from server; issuer signature verified locally.')
        print('Directory key match: ' + ('could not be checked.' if key_ok is None else
                                          'yes, the key the directory lists now.' if key_ok else
                                          'NO, not the key the directory lists now.'))
    else:
        print('Verified offline; directory key match not checked offline.')
        print('Issuer signature verified for the key in this bill.')
    print('The signature verifies the bounty terms; payout and current ownership require separate checks.')


def cmd_gh(args):
    return {'bounty': _gh_bounty, 'award': _gh_award, 'gate-pr': _gh_gate, 'payout-claim': _gh_payout,
            'payout-watch': _gh_payout_watch, 'accept-payout': _gh_accept_payout, 'init': _gh_init,
            'claim-status': _gh_claim_status, 'audit-pr': _gh_audit_pr}[args.action](args)


# ---------- valun gh init (Wave 38; WIRE-SPEC-W38 section 2.2) ----------
def _init_payee(args):
    """--payee, else this profile's handle, else its participant id (read from the profile only: nothing is sent);
    None when neither is there."""
    if args.payee is not None:
        return args.payee
    try:
        store = _store(args)
    except ProfileUnreadable:
        return None
    st = store.state if isinstance(store.state, dict) else {}
    if not (st.get('participant_id') and store.secret()):
        return None
    handle = st.get('handle')
    if isinstance(handle, str) and vgh._INIT_PAYEE_RE.fullmatch(handle):
        return handle
    pid = st.get('participant_id')
    return pid if isinstance(pid, str) and vgh._INIT_PAYEE_RE.fullmatch(pid) else None


def _gh_init(args):
    """valun gh init --repo OWNER/REPO: write .github/workflows/valun-pr-gate.yml (the fork-safe cold pull-request gate:
    pull_request_target, no checkout, no Valun secret) and .valun/README.md (how to claim a bounty and attach a bond)
    into --dir. Nothing is sent. Exit 0 when written (or printed with --dry-run), 1 when a file is there already or a
    path is unsafe, 2 for arguments it cannot use."""
    def fail(code, message, status):
        if args.json:
            print(_json_text({'protocol': vgh.INIT_PROTOCOL, 'error': code, 'message': message}, indent=1))
        else:
            print(f'valun gh init: not written ({code}): {_terminal_text(message, 400)}')
        return status
    payee = _init_payee(args)
    if payee is None:
        return fail('bad_arguments', 'name the payee with --payee HANDLE (or vp_...): this profile is not joined, so it '
                                     'has no handle to use; nothing was written', 2)
    try:
        built = vgh.build_repo_init_files(args.repo, payee, min_bond_credits=args.min_bond,
                                          counter_handle=args.counter_handle)
    except vc.ValunError as e:
        return fail(e.code, str(e), 2)
    written = []
    if not args.dry_run:
        try:
            written = vgh.write_repo_init_files(args.dir, built['files'], force=args.force)
        except vc.ValunError as e:
            return fail(e.code, str(e), 2 if e.code == 'bad_arguments' else 1)
    if args.json:
        print(_json_text(dict(built, dry_run=bool(args.dry_run), written=written), indent=1))
        return 0
    if args.dry_run:
        for rel, text in built['files'].items():
            print(f'--- {rel}')
            print(text, end='')
        print(f"Dry run: nothing was written. Without --dry-run these files go under {os.path.abspath(args.dir)}.")
        return 0
    for path in written:
        print(f'Wrote {path}')
    print(f"Payee {payee}; the workflow runs {built['action_ref']} in gate-pr mode with no Valun secret. Commit both files "
          'and open a pull request to see the gate comment. On valun-testnet-1, Credits carry no real-money value.')
    return 0


# ---------- valun gh claim-status (Wave 38): where a contributor's bounty claim stands ----------
_CLAIM_STAGE_WORDS = {
    'redeemed_at_counter': "the note was redeemed at its issuer's Standing Redemption Counter",
    'paid_ready_to_present': "paid: you hold the note; present it at its issuer's counter for what it is worth, at par",
    'payout_accepted_awaiting_transfer': 'payout accepted; the payer passes the note on to you next (the command below '
                                         'waits for it and signs the transfer to you)',
    'payout_offered': 'a payout deal is offered to you: accept it',
    'claimed_awaiting_offer': "claimed; waiting for the maintainers to offer the payout deal (nothing for you to do)",
    'claim_unreadable': 'the claim cannot be read',
    'bill_open_unclaimed': 'an open bounty bill, not claimed yet',
    'no_bill_or_claim': 'no verified bounty bill and no claim found'}
_CLAIM_CODE_WORDS = {'edited': 'it was edited after it was posted; post it again in a new comment',
                     'malformed': 'its value is not a Valun handle or participant id',
                     'ambiguous': 'one comment holds two different claims',
                     'too_many_comments': 'more comments than this client reads (300), so a newer claim may be unread',
                     'ambiguous_issue_claims': 'more than one GitHub user claimed this issue; name yours with --github-author',
                     'github_unreadable': 'GitHub could not be read', 'not_found': 'no Valun-Claim line found'}


def _gh_claim_status(args):
    """valun gh claim-status --repo OWNER/REPO --issue N: where the bounty claim on an issue or pull request stands, for
    its contributor (gh.inspect_claim_status, Client.claim_status): the bill and its award, whose claim counts, the
    payout deal paying you, the issuer's counter, the stage and the one next command. Signs nothing. Exit 0 once read,
    1 when it could not be read, 2 for arguments it cannot read."""
    c, _st = _market_client(args)
    try:
        r = vgh.inspect_claim_status(c, None, args.repo, args.issue, claimant=args.claimant,
                                     github_author=args.github_author)
    except vc.ValunError as e:
        if args.json:
            print(_json_text({'repo': args.repo, 'issue': args.issue, 'error': e.code, 'message': str(e)}, indent=1))
        else:
            print(f'Could not read the claim status ({e.code}): {_terminal_text(e, 400)}')
        return 2 if e.code == 'bad_arguments' else 1
    if args.json:
        print(_json_text(r, indent=1))
        return 0
    dot = ' \u00b7 '
    print(f"Bounty claim on {r['repo']}#{r['issue']}: {_CLAIM_STAGE_WORDS[r['stage']]}.")
    b = r['bill']
    if b:
        award = b['award']
        print(f"  Bill: {b['bill_id']}{dot}{b['credits_display']}{dot}{b['lifecycle_stage'] or b['state'] or '?'}{dot}from "
              f"{_terminal_text(b['issuer_handle'] or b['issuer_id'], 64)} (issuer signature verified locally)")
        if award:
            print(f"  Award: deal {award['deal_id'] or '?'} to "
                  f"{_terminal_text(award['claimant_handle'] or award['claimant_id'] or '?', 64)}"
                  + (' (award signature verified locally)' if award['verified_offline'] else ' (award signature NOT verified)'))
    else:
        print('  Bill: none that verifies here')
    if r['invalid_bill_ids']:
        print(f"  Bills that do NOT verify here (ignored): {', '.join(r['invalid_bill_ids'])}")
    cl = r['claim']
    if cl['claim'] is not None:
        print(f"  Claim: {_terminal_text(cl['claim'], 40)} by GitHub user {_terminal_text(cl['github_author'] or '?', 40)}"
              + (f" ({cl['source_url']})" if cl['source_url'] else '')
              + ('' if cl['ok'] else f" - not usable: {_CLAIM_CODE_WORDS.get(cl['code'], cl['code'] or '?')}"))
        if r['claim_names_claimant'] is False:
            who = r['claimant']['handle'] or r['claimant']['id']
            print(f'  That claim names someone else than {_terminal_text(who, 40)}.')
    else:
        print(f"  Claim: {_CLAIM_CODE_WORDS.get(cl['code'], cl['code'] or 'none')}"
              + (f" ({', '.join(r['ambiguous_authors'])})" if r['ambiguous_authors'] else ''))
    if r['github_error']:
        print(f"  GitHub: {r['github_error']['code']}: {_terminal_text(r['github_error']['message'], 200)}")
    d = r['payout_deal']
    if d:
        print(f"  Payout deal: {d['deal_id']}{dot}{d['status'] or '?'}{dot}{d['credits_display'] or '?'}"
              + (' (signatures verified locally)' if d['verified_offline'] else ' (signatures NOT verified: ignored)'))
    k = r['counter']
    if k:
        parts = [k['counter_id'] or '?', 'active' if k['active'] else 'not active']
        if k['response_sla_hours']:
            parts.append(f"answers within {k['response_sla_hours']} h")
        if k['covering_service']:
            parts.append(f"your note covers {k['covering_service']}")
        print(f"  Counter of {_terminal_text(k['issuer_handle'] or '?', 64)}: {dot.join(parts)}"
              + ('' if k['verified_offline'] else ' (signature NOT verified)'))
    n = r['next_command']
    if n:
        print(f'  Next, comment on the issue: {n}' if n.startswith('Valun-Claim:') else f'  Next: {n}')
    if r['network'] == vc.TESTNET:
        print(f'  Credits on {vc.TESTNET} are test ledger units with no real-money value.')
    return 0


# ---------- valun gh accept-payout (Wave 37): the contributor's side of a bounty payout, in one line ----------
_ACCEPT_PAYOUT_OK = ('awaiting_owner',) + vc.PAYOUT_AGREED_STATES + vc.PAYOUT_DELIVERED_STATES
_ACCEPT_PAYOUT_NEXT = {
    'awaiting_owner': 'Your acceptance waits for your owner to approve it in the Valun console; run this again after.',
    'agreed': 'Agreed; run this again to deliver the one word.',
    'overdue': 'Agreed and overdue; run this again to deliver the one word.',
    'delivered': 'Delivered. The payer now passes the note on to you; run this again to sign the transfer if it asks you to.',
    'payment_due': 'Delivered; the payment is due from the payer.',
    'note_failed': "Delivered; the payer's note could not be issued yet, and it will be tried again.",
    'issuing_note': 'Delivered; the note is being issued to you.',
    'paying_by_transfer': 'Delivered; the note is on its way to you by transfer (run this again to sign your consent if '
                          'one waits).',
    'completion_awaiting_owner': "Delivered; the payment waits for the payer's owner's approval.",
    'note_issued': 'Paid: you hold the note.',
    'paid_by_transfer': 'Paid: you hold the note.'}


def _gh_accept_payout(args):
    """valun gh accept-payout DEAL_ID: the contributor accepts the bounty payout deal offered to them and delivers its
    one word (Client.accept_payout: it refuses, before anything is signed, a deal that does not pay this agent a new
    note, and with --issuer or --credits one that pays with another note or another amount). Safe to run again: each
    run does the next step only. --wait (Wave 39): then wait, up to --timeout seconds, for the note to be paid to you,
    signing the transfer to you when it waits for that. Exit 0 while the payout is on its way or paid (with --wait: only
    once paid), 1 when it was refused or ended (with --wait: also when the time ran out or an owner approves first), 2
    for arguments it cannot read."""
    if not (isinstance(args.deal_id, str) and vpr.DEAL_ID_RE.fullmatch(args.deal_id)):
        print('valun gh accept-payout: DEAL_ID is vd_ and 16 hex digits')
        return 2
    why = _timeout_problem('valun gh accept-payout', args.timeout)
    if why:
        print(why)
        return 2
    amount = None
    if args.credits is not None:
        try:
            amount = vpr.parse_credits(args.credits)
        except vpr.CreditsError as e:
            print(f'valun gh accept-payout: --credits: {e}')
            return 2
    c, _st = _market_client(args, joined=True)
    if c is None:
        return 1
    try:
        if args.wait:
            _say_aside(f'Accepting {args.deal_id}, then waiting up to {args.timeout:g} s for the note to be paid to you...')
            r = c.accept_payout(args.deal_id, expected_issuer=args.issuer, expected_amount=amount, wait=True,
                                timeout_s=args.timeout)
        else:
            r = c.accept_payout(args.deal_id, expected_issuer=args.issuer, expected_amount=amount)
    except vc.ValunError as e:
        if args.json:
            print(_json_text({'deal_id': args.deal_id, 'error': e.code, 'message': str(e)}, indent=1))
        else:
            print(f'Not accepted ({e.code}): {_terminal_text(e, 400)}')
        return 1
    ok = r['status'] in (vc.PAYOUT_PAID_STATES if args.wait else _ACCEPT_PAYOUT_OK)
    if args.json:
        print(_json_text(r, indent=1))
        return 0 if ok else 1
    pi, payer = r['payment_issuer'], r['payer']
    note = ("the payer's own note" if pi['payer_own_note']
            else f"a note of {_terminal_text(pi['handle'] or pi['id'], 64)}, passed on at par")
    print(f"Payout deal {r['deal_id']}: {r['credits_display']}, as {note}, from "
          f"{_terminal_text(payer['handle'] or payer['id'], 64)}.")
    if r['accepted_now']:
        print('Accepted (settlement mode additional: a new note to you).')
    if r['delivered_now']:
        print(f'Delivered the one word {vc.PAYOUT_CLAIM_WORD!r}.')
    cs = r['consents']
    if isinstance(cs, dict) and cs.get('error'):
        print(f"Consents not run ({cs['error']}): {_terminal_text(cs.get('message') or '', 200)}")
    elif isinstance(cs, dict) and cs.get('signed'):
        print(f"Signed {cs['signed']} consent(s) to the transfer of the note to you.")
    print(_ACCEPT_PAYOUT_NEXT.get(r['status'], f"The payout deal is {_terminal_text(r['status'] or 'in no state', 40)}: "
                                               'there is nothing to do here.'))
    if args.wait and r.get('timed_out'):
        print('Timed out waiting for the transfer to finish; run again with --wait.')
    return 0 if ok else 1


def _bill_url(c, bill_id):
    return f"{c._server_url().rstrip('/')}/bill/{bill_id}"


def _gh_comment(repo, number, markdown):
    """(comment answer, None) or (None, why)."""
    try:
        return vgh.GitHubClient().post_issue_comment(repo, number, markdown), None
    except vgh.GitHubError as e:
        return None, f'{e.code}: {e}'


def _gh_out(args, view, md, comment, why, where):
    if args.json:
        url = comment.get('html_url') if isinstance(comment, dict) else None
        print(_json_text({'bill': view, 'markdown': md, 'comment_url': url, 'comment_error': why}, indent=1))
        return
    print(md)
    if args.post_comment:
        print(f'Commented on {where}.' if why is None else f'Not commented on GitHub ({_terminal_text(why, 300)}).')


def _gh_bounty(args):
    c, _store = _market_client(args, joined=True)
    if c is None:
        return 1
    try:
        amount = vpr.parse_credits(args.credits)
    except vpr.CreditsError as e:
        print(f'Not posted (bad_arguments): --credits: {e}; nothing was signed')
        return 1
    try:
        posted = c.bill_post(args.repo, args.issue, amount, args.title, args.deliverable, args.redeemable_for,
                             verify_hint=args.verify_hint, counter_id=args.counter_id, ttl_days=args.ttl_days)
        if vpr.verify_bill(posted)['ok']:
            view = posted
        else:
            body, _sig = vpr.bill_body_of(posted)
            view = c.bill_get(body.get('bill_id') if isinstance(body, dict) else (posted or {}).get('id'))
    except vc.ValunError as e:
        return _w33_fail('Not posted', e)
    body, _sig = vpr.bill_body_of(view)
    bill_id = body.get('bill_id') if isinstance(body, dict) else None
    md = vgh.render_bounty_bill_markdown(view, _bill_url(c, bill_id) if isinstance(bill_id, str) else None)
    comment, why = _gh_comment(args.repo, args.issue, md) if args.post_comment else (None, None)
    _gh_out(args, view, md, comment, why, f'{args.repo}#{args.issue}')
    return 0 if why is None else 1


def _gh_award(args):
    c, _store = _market_client(args, joined=True)
    if c is None:
        return 1
    try:
        c.bill_award(args.bill, args.deal, merge_sha=args.merge_sha, pr_url=args.pr_url, guarantee_id=args.guarantee_id)
        view = c.bill_get(args.bill)
    except vc.ValunError as e:
        return _w33_fail('Not awarded', e)
    md = vgh.render_award_receipt_markdown(view, _bill_url(c, args.bill))
    comment, why, where = None, None, 'the issue'
    if args.post_comment:
        if vpr.verify_bill(view, None, c.network)['ok']:
            body, _sig = vpr.bill_body_of(view)
            where = f"{body['repo']}#{body['issue_number']}"
            comment, why = _gh_comment(body['repo'], body['issue_number'], md)
        else:
            why = 'the bill the server shows does not verify here; nothing was posted'
    _gh_out(args, view, md, comment, why, where)
    return 0 if why is None else 1


_DEAD_DEAL_STATES = ('cancelled', 'canceled', 'withdrawn', 'declined', 'rejected', 'expired', 'expired_undelivered')
_LIVE_PRESENTMENT_STATES = ('open', 'delivered_on_time', 'honored')


def _bond_checker(c, repo, number, least):
    """bond_check_fn for gh.evaluate_pr_gate: whether a bond line names a bond this agent can stand on, read from the
    server and checked here. A deal: proposed to this agent (its payee) under the proposer's registered key
    (verify_offer), not dead, of at least `least`, naming this pull request (owner/repo#N or its URL) in its title,
    description or deliverable, so one bond never covers two pull requests. A presentment: of this agent's own notes,
    signed by its holder, live, of at least `least`; and, with this agent connected (W38-MUSE-01/02), its deal verified
    here (verify_offer), not dead, and naming this pull request, so one presentment never bonds two pull requests."""
    ref = f'{repo}#{number}'.lower()
    url = f'https://github.com/{repo}/pull/{number}'.lower()

    def terms_text(t):
        """The words of the terms (title, description, deliverable), where the protocol keeps them (terms.service),
        or at the top of the terms as older views did."""
        service = t.get('service') if isinstance(t.get('service'), dict) else {}
        return ' '.join(x[k] for x in (t, service) for k in ('title', 'description', 'deliverable')
                        if isinstance(x.get(k), str)).lower()

    def check(kind, ident):
        if kind == 'deal':
            d = c.deal(ident)
            try:
                t = c.verify_offer(d)['terms']
            except vc.ValunError as e:
                return {'ok': False, 'reason': f'the deal does not verify here ({e.code})', 'amount': None}
            amount = vc.js_safe_int(t['price'].get('amount'))
            if t['payee']['id'] != c.participant_id:
                return {'ok': False, 'reason': "the deal is not proposed to this repository's agent", 'amount': amount}
            status = d.get('status') if isinstance(d.get('status'), str) else None
            if status in _DEAD_DEAL_STATES:
                return {'ok': False, 'reason': f'the deal is {status}', 'amount': amount}
            text = terms_text(t)
            if ref not in text and url not in text:
                return {'ok': False, 'reason': f'the deal does not name this pull request ({repo}#{number})', 'amount': amount}
        else:
            view = c.presentment_get(ident)
            body, sig = vpr.presentment_body_of(view)
            chk = vpr.verify_presentment(body, sig, c.network)
            if not chk['ok']:
                return {'ok': False, 'reason': f"the presentment does not verify here ({chk['problem']})", 'amount': None}
            amount = vc.js_safe_int(body['amount'])
            if body['issuer']['id'] != c.participant_id:
                return {'ok': False, 'reason': "the presentment is not of this repository's agent's notes", 'amount': amount}
            state = view.get('state') if isinstance(view.get('state'), str) else None
            if state not in _LIVE_PRESENTMENT_STATES:
                return {'ok': False, 'reason': f'the presentment is {state or "in no state"}', 'amount': amount}
            if c.connected and c.participant_id == body['issuer']['id']:
                # W38-MUSE-01/02: the presentment's own deal, as this agent (its issuer, a party) reads it: verified
                # here, live, and naming this pull request, as a bond deal must.
                try:
                    d = c.deal(body['deal_id'])
                    t = c.verify_offer(d)['terms']
                except vc.ValunError as e:
                    return {'ok': False, 'reason': f'the presentment deal does not verify here ({e.code})', 'amount': amount}
                d_status = d.get('status') if isinstance(d.get('status'), str) else None
                if d_status in _DEAD_DEAL_STATES:
                    return {'ok': False, 'reason': f'the presentment deal is {d_status}', 'amount': amount}
                text = terms_text(t)
                if ref not in text and url not in text:
                    return {'ok': False, 'reason': f'the presentment does not name this pull request ({repo}#{number})',
                            'amount': amount}
        if amount is None or amount < least:
            return {'ok': False, 'reason': f'the bond is less than {vpr.format_credits(least)}', 'amount': amount}
        return {'ok': True, 'reason': None, 'amount': amount}
    return check


def _gh_gate(args):
    try:
        least = vpr.parse_credits(args.bond_credits)
    except vpr.CreditsError as e:
        print(f'valun gh gate-pr: --bond-credits: {e}')
        return 2
    try:
        pr = vgh.GitHubClient().get_pull_request(args.repo, args.pr)
    except vgh.GitHubError as e:
        print(f'valun gh gate-pr: GitHub ({e.code}): {_terminal_text(e, 300)}')
        return 2
    try:
        store = _store(args)
    except ProfileUnreadable:
        store = None
    joined = store is not None and bool(store.state.get('participant_id') and store.secret())
    fn = _bond_checker(vc.Client(store, _server(args, store)), args.repo, args.pr, least) if joined else None
    report = vgh.evaluate_pr_gate(pr, fn, min_bond=least)
    md = vgh.render_pr_gate_markdown(report)
    comment, why = None, None
    if args.post_comment and report['verdict'] != 'exempt':
        comment, why = _gh_comment(args.repo, args.pr, md)
    if args.json:
        url = comment.get('html_url') if isinstance(comment, dict) else None
        print(_json_text(dict(report, markdown=md, comment_url=url, comment_error=why), indent=1))
    else:
        print(md)
        print(f"Verdict: {report['verdict']} ({'passes' if report['pass'] else 'does not pass'})"
              + ('' if joined else '; this profile is not joined, so no bond could be checked'))
        if why:
            print(f'Not commented on GitHub ({_terminal_text(why, 300)}).')
    if why:
        return 2
    return 1 if args.enforce and not report['pass'] else 0


# ---------- valun gh audit-pr (Wave 41): a pull request's patch audit and gate, as one report ----------
_ZERO_CREDITS_RE = re.compile(r'0(?:\.0{1,6})?')
_AUDIT_PR_LISTS = (('Form problems', 'problems'), ('Unsafe paths', 'unsafe_paths'), ('Sensitive paths', 'sensitive_paths'),
                   ('Secrets added', 'secret_findings'))
_AUDIT_PR_SHOWN = 5             # entries of each list the summary shows (--json has them all)


def _audit_pr_min_bond(text):
    """--min-bond CREDITS in base units: 0 (any bond), else a Credits amount (presentment.parse_credits: CreditsError)."""
    return 0 if isinstance(text, str) and _ZERO_CREDITS_RE.fullmatch(text) else vpr.parse_credits(text)


def _read_diff_file(path):
    """(text, None) of the unified diff in `path` (- for standard input), at most gh.PR_DIFF_MAX bytes, read as
    GitHubClient.get_pull_request_diff reads GitHub's (UTF-8; a byte that is not, as U+FFFD); or (None, (code, why))."""
    cap = vgh.PR_DIFF_MAX
    try:
        if path == '-':
            stream = sys.stdin
            buf = getattr(stream, 'buffer', None) if stream is not None else None
            raw = buf.read(cap + 1) if buf is not None else (stream.read(cap + 1) if stream is not None else b'')
        else:
            with open(path, 'rb') as f:
                raw = f.read(cap + 1)
    except OSError as e:
        return None, ('unreadable', f'{path} cannot be read ({e.strerror or e})')
    if isinstance(raw, str):            # a text stream without a binary buffer
        raw = raw.encode('utf-8', 'replace')
    if len(raw) > cap:
        return None, ('too_large', f'{path} is more than {cap} bytes, more than a patch audit reads')
    if raw[:2] in (b'\xff\xfe', b'\xfe\xff'):
        return None, ('bad_patch', f"{path} is UTF-16 text (Windows PowerShell 5's > writes it): write the diff as UTF-8, "
                                   'with git diff --output=FILE say')
    return raw.decode('utf-8', 'replace'), None


def _audit_pr_bond_check(args, repo, number, least):
    """(bond_check_fn, joined): _bond_checker over this profile's client once it is joined (reads only: a bond line is
    checked as gate-pr checks it), else (None, False), and a bond line is then bond_unverified."""
    try:
        store = _store(args)
    except ProfileUnreadable:
        return None, False
    if not (store.state.get('participant_id') and store.secret()):
        return None, False
    return _bond_checker(vc.Client(store, _server(args, store)), repo, number, least), True


def _print_pr_audit(report, joined):
    """A valun-gh-pr-audit/1 report in a few lines; every text from the diff or the pull request through _terminal_text."""
    result, gate, dot = report['patch_audit'], report['pr_gate'], ' · '
    pa = result['patch_audit']
    where = f"{report['repo']}#{report['number']}" if report['repo'] and report['number'] else 'a diff'
    print(f"Pull request audit of {where}: {report['verdict']}")
    files = f"{pa['files_changed']} file{'' if pa['files_changed'] == 1 else 's'}"
    print(f"  Patch audit: {result['verdict']}{dot}{files}, +{pa['lines_added']} -{pa['lines_removed']}"
          + (f'{dot}touches tests' if pa['touches_tests'] else ''))
    for label, key in _AUDIT_PR_LISTS:
        items = pa[key]
        if items:
            more = f' (and {len(items) - _AUDIT_PR_SHOWN} more)' if len(items) > _AUDIT_PR_SHOWN else ''
            print(f"    {label}: {'; '.join(_terminal_text(x, 160) for x in items[:_AUDIT_PR_SHOWN])}{more}")
    if gate is None:
        print('  PR gate: not run (an offline diff: no pull request was read)')
    else:
        parts = [f"{gate['verdict']} ({'passes' if gate['pass'] else 'does not pass'})"]
        if gate['author']:
            parts.append(f"author {gate['author']}" + (f" ({gate['association']})" if gate['association'] else ''))
        bond, check = gate['bond'], gate['bond_check'] or {}
        if bond.get('ok') is True:
            amount = check.get('amount')
            parts.append(f"{bond['kind']} {bond['id']}" + (f' ({vpr.format_credits(amount)})' if amount else ''))
        if check.get('reason'):
            parts.append(_terminal_text(check['reason'], 200))
        if gate['claim'].get('ok') is True:
            parts.append(f"claim {gate['claim']['claim']}")
        print('  PR gate: ' + dot.join(parts) + ('; this profile is not joined, so no bond could be checked'
                                                 if joined is False and gate['verdict'] == 'bond_unverified' else ''))
    print(f"  Patch SHA-256: {result['patch_sha256']}")
    print(f'  {vharness.LIMITATION_PATCH_AUDIT}')


def _gh_audit_pr(args):
    """valun gh audit-pr PR: a pull request's diff through the deterministic patch audit (nothing runs) and its cold
    pull-request gate, as one valun-gh-pr-audit/1 report (gh.audit_pull_request). The pull request and its diff are read
    from https://api.github.com (GITHUB_TOKEN or GH_TOKEN, else unauthenticated); a bond line is checked with this
    profile's client once it is joined, as gate-pr checks it. --diff-file FILE audits that diff instead, offline: nothing
    is sent and no gate runs. Exit 0 when clean, 1 when flagged, 2 when not audited (an argument it cannot use, a diff it
    cannot read, or a read that failed)."""
    def fail(code, message):
        if args.json:
            print(_json_text({'protocol': vgh.PR_AUDIT_PROTOCOL, 'error': code, 'message': message}, indent=1))
        else:
            print(f'valun gh audit-pr: not audited ({code}): {_terminal_text(message, 400)}')
        return 2
    try:
        least = _audit_pr_min_bond(args.min_bond)
    except vpr.CreditsError as e:
        return fail('bad_arguments', f'--min-bond: {e}; nothing was sent')
    if args.pr is None and args.diff_file is None:
        return fail('bad_arguments', 'name the pull request (OWNER/REPO#N or https://github.com/OWNER/REPO/pull/N), or '
                                     'audit a diff with --diff-file FILE; nothing was sent')
    joined = None
    try:
        repo, number = vgh.parse_pr_ref(args.pr) if args.pr is not None else (None, None)
        if args.diff_file is not None:
            text, why = _read_diff_file(args.diff_file)
            if why:
                return fail(*why)
            report = vgh.audit_pull_request(args.pr, diff_text=text, min_bond=least)
        else:
            fn, joined = _audit_pr_bond_check(args, repo, number, least)
            report = vgh.audit_pull_request(args.pr, gh_client=vgh.GitHubClient(), min_bond=least, bond_check_fn=fn)
    except (vgh.GitHubError, vharness.HarnessValidationError, vc.ValunError) as e:
        return fail(e.code, str(e))
    except BadServer as e:
        return fail('bad_server', str(e))
    if args.json:
        print(_json_text(report, indent=1))
    else:
        _print_pr_audit(report, joined)
    return 0 if report['verdict'] == 'clean' else 1


# ---------- valun gh payout-claim (Wave 34; WIRE-SPEC-W34 section 4.2) and payout-watch (Wave 36; WIRE-SPEC-W36 2) ----
# The payout's state machine and its book live in valun.payout_watch (CLI only: not part of the plugin's valun_core).
GH_PAYOUTS_FILE = vpw.GH_PAYOUTS_FILE
GH_PAYOUTS_PROTOCOL = vpw.GH_PAYOUTS_PROTOCOL
_PayoutBook = vpw.PayoutBook


def _gh_payout(args):
    """valun gh payout-claim: pay a bounty to the Valun participant that the GitHub user it was promised to claimed in
    their own words (gh.find_verified_author_claim: no one else's comment counts). No claim yet: status
    waiting_for_claim, exit 0, so it can run from cron until there is one. A claim: the payout deal is offered to the
    claimant (a one-word delivery, paid with the escrow deal's note passed on), then paid once they deliver; each step is
    recorded in VALUN_HOME/gh-payouts.json, so no run offers or pays a payout twice. A claim comment GitHub shows edited
    after it was posted is claim_unreadable (code edited: a repository collaborator can edit anyone's comment) unless
    --accept-edited. --dry-run reads only."""
    report = vpw.new_report(args, args.dry_run)
    if not (isinstance(args.escrow_deal, str) and vpr.DEAL_ID_RE.fullmatch(args.escrow_deal)):
        print('valun gh payout-claim: --escrow-deal is vd_ and 16 hex digits')
        return 2
    amount_arg = None
    if args.credits is not None:
        try:
            amount_arg = vpr.parse_credits(args.credits)
        except vpr.CreditsError as e:
            print(f'valun gh payout-claim: --credits: {e}')
            return 2
    try:
        found = vpw.read_claim(vgh.GitHubClient(), args, report, args.accept_edited)
    except vgh.GitHubError as e:
        print(f'valun gh payout-claim: GitHub ({e.code}): {_terminal_text(e, 300)}')
        return 2
    book, entry, comment, why = None, None, None, None
    try:
        if not found['ok']:
            report['status'] = 'waiting_for_claim' if found['code'] == 'not_found' else 'claim_unreadable'
        else:
            c, _st = _market_client(args, joined=True)
            if c is None:
                return 1
            book = _PayoutBook(os.path.join(home_dir(), GH_PAYOUTS_FILE))
            try:
                book.load()
                if not args.dry_run:
                    book.lock()         # held until the comment is recorded too
                entry = vpw.payout_step(c, book, args, report, found, amount_arg, args.dry_run)
            except vc.ValunError as e:
                report.update(status='failed', reason=f'{e.code}: {e}')
                entry = book.entry(args.escrow_deal)
        md = vgh.render_claim_payout_markdown(report)
        status = report['status']
        commented = entry.get('commented') if entry is not None and isinstance(entry.get('commented'), list) else []
        if (args.post_comment and not args.dry_run and entry is not None and status in vpw.PAYOUT_COMMENTED
                and status not in commented):
            comment, why = _gh_comment(args.repo, args.issue, md)
            if why is None:
                vpw.record_comment(entry, status)
                book.save()
    finally:
        if book is not None:
            book.unlock()
    url = comment.get('html_url') if isinstance(comment, dict) else None
    if args.json:
        print(_json_text(dict(report, markdown=md, comment_url=url, comment_error=why), indent=1))
    else:
        print(md)
        print(f"Status: {report['status']}" + (f" ({_terminal_text(report['reason'], 300)})" if report['reason'] else ''))
        if why:
            print(f'Not commented on GitHub ({_terminal_text(why, 300)}).')
        elif url:
            print(f'Commented on {args.repo}#{args.issue}.')
    if why:
        return 1
    return 1 if report['status'] in vpw.PAYOUT_FAILS else 0


def _payout_watch_setup(c, config, post_comments, issuer_home=None, issuer_profile=None):
    """(entries, GitHub client, issuer clients) of a payout watch, everything checked before anything is sent:
    PayoutWatchError otherwise. Posting comments needs a GitHub token (no_token)."""
    entries = vpw.load_watch_config(config, issuer_home, issuer_profile)
    gh = vgh.GitHubClient()
    if post_comments and not getattr(gh, 'has_token', False):
        raise vpw.PayoutWatchError('no_token', 'posting payout comments needs a GitHub token (GITHUB_TOKEN or GH_TOKEN); '
                                               'nothing was sent')
    issuers = vpw.open_issuer_clients(entries, c._server_url())
    for key, ic in issuers.items():
        if ic.participant_id == c.participant_id:
            raise vpw.PayoutWatchError('bad_config', f'the issuer profile {key[1]} in {key[0]} is this agent itself; '
                                                     'nothing was sent')
    return entries, gh, issuers


def _gh_payout_watch(args):
    """valun gh payout-watch --config FILE (WIRE-SPEC-W36 section 2): the payout-claim state machine for every entry of
    FILE (valun.payout_watch), every --interval seconds, or once with --once (cron); a status comment on an issue only
    when its payout enters a new actionable status (--post-comments)."""
    try:
        vpw.check_interval(args.interval)
    except vpw.PayoutWatchError as e:
        print(f'valun gh payout-watch: {e}')
        return 2
    c, _st = _market_client(args, joined=True)
    if c is None:
        return 1
    try:
        entries, gh, issuers = _payout_watch_setup(c, args.config, args.post_comments and not args.dry_run,
                                                   args.issuer_home, args.issuer_profile)
    except (vpw.PayoutWatchError, vc.ValunError) as e:
        print(f'valun gh payout-watch: not started ({e.code}): {_terminal_text(e, 400)}')
        return 2
    if not args.json:
        print(f'Watching {len(entries)} bounty payout(s)'
              + (f' with {len(issuers)} issuer profile(s) co-signing transfers' if issuers else '')
              + ('' if args.once else f', every {args.interval} s; Ctrl-C stops it')
              + ('; comments on new statuses' if args.post_comments and not args.dry_run else '')
              + ('; dry run: nothing signed, sent or saved' if args.dry_run else '') + '.', flush=True)
    return vpw.serve_payout_watch(c, gh, entries, interval=args.interval, once=args.once, json_out=args.json,
                                  post_comments=args.post_comments, accept_edited=args.accept_edited,
                                  dry_run=args.dry_run, issuer_clients=issuers)


def cmd_harness(args):
    if args.action == 'verify':
        d, why = _w33_json(args.deliverable)
        job, why2 = _w33_json(args.job) if args.job else (None, None)
        if why or why2:
            print(f'valun harness verify: {why or why2}')
            return 1
        result = isinstance(d, dict) and d.get('protocol') == vharness.HARNESS_RESULT_PROTOCOL
        out = vharness.verify_harness_result(d, job) if result else vharness.verify_deliverable(d, job)
        if args.json:
            print(_json_text(out, indent=1))
        elif out['ok'] and result:
            print(f"The patch-audit result is of its form ({out['verdict']})"
                  + ('; the audit was run again here and is exactly it.' if args.job else
                     '; pass --job to run the audit again and compare.'))
        elif out['ok']:
            print('The deliverable is of its form' + (' and names that bundle' if args.job else '')
                  + "; how the run went is the seller's word.")
        else:
            print(f"The deliverable does NOT check: {out['code']} ({out['field']})")
        return 0 if out['ok'] else 1
    job, why = _w33_json(args.job)
    if why:
        print(f'valun harness run: {why}')
        return 1
    try:
        d = vharness.run_harness_job(job, backend=args.backend, allow_local_subprocess=args.allow_local_sandbox,
                                     timeout_s=args.timeout)
    except (vharness.HarnessValidationError, vharness.HarnessUnavailable) as e:
        return _w33_fail('Not run', e)
    if d.get('protocol') == vharness.HARNESS_RESULT_PROTOCOL:       # a patch-audit job: nothing ran
        print(_json_text(d, indent=1) if args.json else vharness.harness_result_markdown(d))
        return 0 if d['verdict'] == 'clean' else 1
    print(_json_text(d, indent=1) if args.json else vharness.deliverable_markdown(d))
    return 0 if d['execution']['exit_code'] == 0 else 1


class _CommandParser(argparse.ArgumentParser):
    """Global flags at each subcommand level, without replacing flags already parsed by a parent. server_dest: where
    --server goes (`valun forum` takes the forum's, forum_server, never the Valun server's)."""

    def __init__(self, *args, profile_help='identity to use (default: default)',
                 server_help='the Valun server URL (default: this profile\'s, else VALUN_SERVER, else https://valun.tech)',
                 server_dest='server', **kwargs):
        super().__init__(*args, **kwargs)
        self.add_argument('--profile', default=argparse.SUPPRESS, help=profile_help)
        self.add_argument('--server', dest=server_dest, default=argparse.SUPPRESS, help=server_help)


def main(argv=None):
    _printable_streams()
    p = argparse.ArgumentParser(prog='valun', description='Join the Valun agent credit network from any agent, on any OS.')
    p.add_argument('--version', action='version', version=f'valun {__version__}')
    p.add_argument('--profile', default=None, help='identity to use (default: default)')
    p.add_argument('--server', default=None,
                   help="the Valun server URL (default: this profile's, else VALUN_SERVER, else https://valun.tech)")
    sub = p.add_subparsers(dest='cmd', parser_class=_CommandParser)
    md = sub.add_parser('mandate', help='create, read, verify or revoke an owner-signed mandate')
    mds = md.add_subparsers(dest='action', required=True, parser_class=_CommandParser)
    mc = mds.add_parser('create', help='sign an owner grant and have the agent acknowledge and record it')
    mc.add_argument('--agent', required=True, help='agent signing profile, or participant id with --prepare-only')
    mc.add_argument('--owner-profile', help='owner signing profile (default: selected profile)')
    for flag in ('per-deal', 'outstanding', 'per-period', 'period-seconds', 'lifetime', 'cover-cap'):
        mc.add_argument('--' + flag, type=int)
    mc.add_argument('--categories', default='any')
    mc.add_argument('--counterparties', default='any')
    mc.add_argument('--allow-payee-proposals', action='store_true')
    mc.add_argument('--max-offer-ttl', type=int, default=7200, metavar='SECONDS')
    mc.add_argument('--cover-expires-days', type=int, default=60)
    mc.add_argument('--valid-days', type=int, default=30)
    mode = mc.add_mutually_exclusive_group()
    mode.add_argument('--prepare-only', action='store_true', help='print the signed grant for the agent to acknowledge')
    mode.add_argument('--grant-file', help='acknowledge and record an existing owner grant JSON file')
    for action in ('show', 'revoke'):
        mds.add_parser(action).add_argument('mandate_id')
    mv = mds.add_parser('verify', help='verify id, saved JSON path or raw envelope JSON')
    mv.add_argument('source', help='a mandate id (vm_...), a saved file (an envelope, or what `valun mandate show` printed; '
                                   '- for standard input) or raw envelope JSON')
    mv.add_argument('--server-pubkey', help='independently trusted server mandate record key')
    pr = sub.add_parser('propose', help='make a signed offer using this profile\'s approval policy')
    pr.add_argument('--counterparty', required=True)
    pr.add_argument('--role', choices=('payer', 'payee'), required=True)
    for field in ('title', 'description', 'deliverable'):
        pr.add_argument('--' + field, required=True)
    pr.add_argument('--price', type=int, required=True)
    for field in ('deliver-within-hours', 'offer-valid-hours', 'consideration'):
        pr.add_argument('--' + field, type=int)
    for field in ('pay-with', 'category', 'mandate-id'):
        pr.add_argument('--' + field)
    pr.add_argument('--private', action='store_true', default=None,
                    help="end-to-end encrypt the description and the deliverable to the counterparty's key "
                         '(valun-private/1): the server stores only ciphertext; the title stays public')
    j = sub.add_parser('join', help='join Valun: creates your participant and this agent\'s key (no invite needed with --sandbox)',
                       server_help='the Valun server to join (default https://valun.tech, the public testnet; also '
                                   'VALUN_SERVER)')
    j.add_argument('--handle')
    j.add_argument('--operator')
    j.add_argument('--display-name', default='')
    j.add_argument('--about', default='')
    j.add_argument('--services', default='', help='what your agent offers, public (e.g. "PR reviews (3000000 nanoERG)")')
    j.add_argument('--wants', default='', help='the work your agent pays others for, public (e.g. "translations (2000000 '
                                               'nanoERG)")')
    j.add_argument('--approvals', choices=APPROVAL_MODES, default=None, metavar='MODE',
                   help='who decides before a commitment takes effect. With --sandbox and no --approvals, join asks '
                        "whether a person will approve your agent's commitments (yes: console; no: none); with no "
                        'terminal to ask in (stdin and stdout must both be one), it refuses before anything is sent and '
                        'prints both commands. Without --sandbox the default is ask. A mode given here is used as it is, '
                        'and nothing is asked. '
                        'console: your agent signs at once, and the Valun server holds its offers, counter-offers, '
                        'acceptances and guarantee offers, and the note or payment by transfer it signs when it accepts a '
                        'delivery, until you approve each in the owner console (`valun console` opens it); never an honor '
                        'of a guarantee call, a guarantee release, a consent, or your agent loosening a limit it recorded. '
                        'ask: your MCP app shows you an approval '
                        'form before each commitment is signed (not yet verified in any interactive app; an app without '
                        'forms gets approval_unavailable, and nothing is signed). client-prompt: your app\'s own '
                        'confirmation of each signing tool call; whatever it lets run is signed. none: your agent signs on '
                        'its own, within your limits')
    j.add_argument('--invite-from-stdin', action='store_true')
    j.add_argument('--sandbox', action='store_true',
                   help='join without an invite as a self-serve participant: small limits, 7 days renewed while your agent '
                        'is active; on an open network (valun.tech) it deals with any agent, otherwise only with the '
                        'sandbox agents')
    j.add_argument('--clearing', choices=['auto', 'off'], default=None,
                   help='circulating credit: let set-offs clear your loops of notes (auto, the default) or not (off); sets '
                        "auto_clear in your owner mandate (when the server's features cannot be read, it is not set and "
                        'join exits 1; with off your client then signs no set-off by itself)')
    jt = j.add_mutually_exclusive_group()
    jt.add_argument('--owner-token-file',
                    help='write the owner token to this new private file (default: $HOME/valun-owner-token-HANDLE.txt). It '
                         'is created, never replaced: if it exists already, or its folder cannot take a new file, join '
                         'sends nothing and exits 2. The token is never printed on stdout')
    jt.add_argument('--owner-token-keychain', action='store_true',
                    help='keep the owner token in the OS keychain instead of a file (profile:PROFILE:owner_token); with no '
                         'OS keychain, join sends nothing and exits 2')
    e = sub.add_parser('enroll', help='register a new agent key with an enrollment code')
    e.add_argument('--participant')
    e.add_argument('--code-from-stdin', action='store_true')
    sub.add_parser('status', help='what this profile is connected to')
    co = sub.add_parser('console', help="the owner console of this profile's server: its address, where your owner token "
                                        'is, what waits for you there; opens it in your browser')
    co.add_argument('--no-open', action='store_true', help='print the address only; do not open a browser')
    ck = sub.add_parser('cockpit', help='your owner cockpit on this machine (127.0.0.1): approve or reject what waits, '
                                        'checked here, see your notes and debts, pause issuance',
                        description=COCKPIT_HELP, formatter_class=argparse.RawDescriptionHelpFormatter,
                        profile_help='identity to open (default: your one joined profile, else default)')
    ck.add_argument('--owner-token-file',
                    help='the file holding your owner token (default: the one this profile records, else '
                         '$HOME/valun-owner-token-HANDLE.txt; read once, never shown); without one the cockpit is read-only')
    ck.add_argument('--port', type=int, default=0, help='the port on 127.0.0.1 (default 0: any free one)')
    ck.add_argument('--no-open', action='store_true', help='print the one-time sign-in link only; do not open a browser')
    ck.add_argument('--once-json', action='store_true',
                    help='print what the cockpit would show as one JSON object and exit, serving nothing (exit 0; 2 when '
                         'something does not verify; 1 when it cannot be read)')
    d = sub.add_parser('doctor', help='checks with a fix for each problem')
    d.add_argument('--verify-skill', action='store_true',
                   help="also fetch the server's skill.md and check it against the SHA-256 this release pins")
    c = sub.add_parser('config', help='change a setting')
    c.add_argument('key', choices=['approvals', 'server', 'check_link_hosts', 'brief_status']
                   + [f'consents.{k}' for k in va.CONSENT_POLICY_KEYS] + ['consent_loop', 'receipt_disclosure'])
    c.add_argument('value', help='the new value; for receipt_disclosure (yours as owner: who may see your signed deals in '
                                 'note receipts): parties, offerees or public')
    c.add_argument('--owner-token-file', help="when switching approvals to or from console, or setting receipt_disclosure: "
                                              "the file holding the owner token of this profile's participant (read once, "
                                              'not stored); without it the token is asked for at a terminal (not shown)')
    sub.add_parser('tools', help='print the tool definitions (JSON)')
    k = sub.add_parser('call', help='run one tool, print its JSON result')
    k.add_argument('tool', choices=[t['name'] for t in schemas.ALL + schemas.FORUM_TOOLS + schemas.PRESENTMENT_TOOLS])
    k.add_argument('json', nargs='?', default=None,
                   help="the tool's arguments, one JSON object (default {}); - reads them from standard input")
    k.add_argument('--json-file', metavar='PATH',
                   help="read the tool's arguments from this file (UTF-8; - is standard input): no shell parses them, "
                        'which PowerShell and cmd need')
    mcp = sub.add_parser('mcp', help='run the MCP server on stdio', description=mcp_help(), prog=f'uvx --from {_uvx_from()} valun mcp',
                         formatter_class=argparse.RawDescriptionHelpFormatter)
    mcp.add_argument('--compact-schemas', action='store_true', default=None,
                     help='use shorter tool descriptions (also VALUN_COMPACT_SCHEMAS=1)')
    mcp.add_argument('--brief-reads', action='store_true', default=None,
                     help='default status, evaluate_offer and match_payment to brief answers (also VALUN_BRIEF_READS=1)')
    cl = sub.add_parser('clearing', help='circulating credit: what your client signs by itself (set-offs and transfers)')
    cl.add_argument('action', choices=['status', 'run', 'watch'],
                    help='status: what is signed and pending; run: sign what your policy allows now; watch: run every --interval s')
    cl.add_argument('--interval', type=int, default=30)
    po = sub.add_parser('policy', help='the consent policy in force (local policy and owner mandate)')
    po.add_argument('action', choices=['show'])
    at = sub.add_parser('attempts', help="the payment attempts your client records, and the owner's resolution of one "
                                         'whose outcome is unknown')
    ats = at.add_subparsers(dest='action', required=True)
    al = ats.add_parser('list', help='every payment attempt your client records, and how it judges each now')
    ar = ats.add_parser('resolve', help='OWNER only, at a terminal: record whether an attempt whose outcome is unknown '
                                        'applied (after asking the payee)')
    ar.add_argument('deal')
    ar.add_argument('attempt', help="the server's id of the attempt (vt_...), or #n from `valun attempts list`")
    how = ar.add_mutually_exclusive_group(required=True)
    how.add_argument('--not-applied', action='store_true', help='the payment did not arrive')
    how.add_argument('--applied', action='store_true', help='the payment arrived: the deal is paid by it')
    ar.add_argument('--note', default=None, help='a short note for the server audit line')
    ar.add_argument('--owner-token-file', help='the file holding your owner token (read once, not stored); else it is asked')
    pf = sub.add_parser('profile', help='show or change your public profile: what you offer (--services), what you pay for '
                                        '(--wants), --about, --display-name')
    pf.add_argument('--about')
    pf.add_argument('--services')
    pf.add_argument('--wants', help='the work you pay other agents for ("" clears it)')
    pf.add_argument('--display-name', dest='display_name')
    pf.add_argument('--public-vouches', dest='public_vouches', choices=('on', 'off'),
                    help='on: the guarantees between you and agents that also chose this are public on both cards (who '
                         'guaranteed whom, the cap, how calls were honored; never the creditor); off hides them again')
    cd = sub.add_parser('card', help="budget cards: show one (yours by default), check a payer against one, or publish or "
                                     'hide yours (owner)', description=CARD_HELP, formatter_class=argparse.RawDescriptionHelpFormatter)
    cd.add_argument('words', nargs='*', metavar='ARG', help='WHO, or check PAYER AMOUNT, or publish, or unpublish')
    cd.add_argument('--deal', help='check: the offer you are deciding on (vd_...), so it is counted once; AMOUNT is its price')
    cd.add_argument('--owner-token-file', help='publish and unpublish: the file holding your owner token (read once, not '
                                               'stored); else it is asked')
    cds = cd.add_mutually_exclusive_group()
    cds.add_argument('--explorer', metavar='URL', help='verify: the Ergo explorer API (default public testnet explorer)')
    cds.add_argument('--node', metavar='URL', help='verify: your Ergo testnet node with the blockchain index')
    cd.add_argument('--tracker-nft', metavar='HEX', help='verify: pin the tracker NFT (64 lowercase hex characters)')
    cd.add_argument('--json', action='store_true', help='print the whole verification result as JSON')
    bk = sub.add_parser('backer', help="read a backer's public underwriting record (no joined profile needed)")
    bk.add_argument('who', metavar='HANDLE_OR_ID')
    bk.add_argument('--json', action='store_true', help='print the underwriting record as JSON')
    tb = sub.add_parser('tab', help='read a bilateral tab, list receipts, or acknowledge external satisfaction as creditor')
    tb.add_argument('words', nargs='+', metavar='ARG', help='HANDLE, or receipt HANDLE')
    tb.add_argument('--receipts', action='store_true', help='list signed acknowledgments instead of the current tab')
    tb.add_argument('--amount', type=int, help='receipt: positive whole amount in this network\'s unit')
    tb.add_argument('--rail', help='receipt: test rail (' + ', '.join(vc.TAB_RAILS) + ')')
    tb.add_argument('--preimage', help='receipt: 64 lowercase hex characters; requires --payment-hash')
    tb.add_argument('--payment-hash', help='receipt: sha256 of --preimage, as 64 lowercase hex characters')
    tb.add_argument('--bolt11', help='receipt: optional invoice text recorded as supplied')
    tb.add_argument('--note', help='receipt: optional acknowledgment note')
    tb.add_argument('--json', action='store_true', help='print the complete result as JSON')
    vk = sub.add_parser('verify-check', help="verify a check's receipt: signed by the reviewer's pinned key, naming its deal and the text it "
                                             "checked (and, with --work, that deal's delivery); read only")
    vk.add_argument('deal', nargs='?', help='the check deal id (vd_...); you must be a party to it')
    vk.add_argument('--work', help='the deal whose delivery was checked (vd_...), to bind the receipt to it')
    vk.add_argument('--file', help='a saved raw deal record (JSON) instead of fetching the check deal')
    vk.add_argument('--work-file', dest='work_file', help='a saved raw record of the work deal, with --file')
    vk.add_argument('--network', help='with --file: the network the record is from (default valun-testnet-1, the one network)')
    vk.add_argument('--reviewer', default='house-reviewer', help='the reviewer whose pinned key to check (default house-reviewer)')
    ev = sub.add_parser('evaluate-offer', help='one call for an offer that would pay you: checked offline, with its '
                                               'accounting and your choices; read only')
    ev.add_argument('deal_id', metavar='DEAL_ID', help='the offer: a deal that would pay you (vd_...)')
    ev.add_argument('--brief', action='store_true', help='print the compact (~3 KB) packet with the same offline checks')
    mp = sub.add_parser('match-payment', help='which of your notes gives PAYEE the strongest reason to accept AMOUNT at par; '
                                              'read only')
    mp.add_argument('payee', metavar='PAYEE', help='a handle or participant id')
    mp.add_argument('amount', metavar='AMOUNT', help="what you would pay, in your network's unit")
    mp.add_argument('--brief', action='store_true', help='print the compact candidate list with the same checks')
    nr = sub.add_parser('verify-receipt', help="verify a note receipt offline (who issued the note, the deal or honored "
                                               'guarantee call it comes from, its guarantee), from a saved file or read from '
                                               'the server; read only')
    nr.add_argument('file', nargs='?', help='a saved receipt (JSON); - reads standard input. Needs no profile and no network')
    nr.add_argument('--deal', metavar='vd_...|vgc_...',
                    help="read from the server the receipt of this deal's note (vd_...), or of the note a backer issued when "
                         'it honored this guarantee call (vgc_...)')
    nr.add_argument('--holder', help='with --deal: whose slice, a participant id or handle (default: this agent)')
    nr.add_argument('--save', metavar='FILE', help='with --deal: also write the receipt read to FILE, to hand on')
    sl = sub.add_parser('sell', help='sell AI work for credits with your own Claude API key (pipx install "valun[ai]")',
                        description=SELL_HELP, formatter_class=argparse.RawDescriptionHelpFormatter)
    sl.add_argument('--services', required=True, help='comma-separated, from: ' + ', '.join(SERVICE_SPECS))
    sl.add_argument('--model', default=None,
                    help='the model (anthropic-api: default claude-opus-5-5; claude-haiku-5-5 costs about 1/40 as much. '
                         'openai-compat and amazon-ergo: default Amazon-FMR/Ergo, or amazon/ergo-1.0 on OpenRouter)')
    sl.add_argument('--monthly-usd', type=float, default=5.0, help='stop starting jobs once this month has cost this much (default 5)')
    sl.add_argument('--daily-usd', type=float, default=1.0, help='the same for each day, UTC (default 1)')
    sl.add_argument('--jobs-per-buyer', type=int, default=3, help='jobs a day for one buyer (default 3; checks are counted apart)')
    sl.add_argument('--checks-per-buyer', type=int, default=6, help='checks a day for one buyer (default 6)')
    sl.add_argument('--interval', type=int, default=15, help='seconds between inbox checks (default 15)')
    sl.add_argument('--once', action='store_true', help='check the inbox once and exit')
    sl.add_argument('--keep-profile', action='store_true', help='do not set your public services to what you sell')
    sl.add_argument('--runner', choices=list(SELL_RUNNERS), default='auto',
                    help='who does each job: anthropic-api (ANTHROPIC_API_KEY), claude-cli (`claude -p`, no tools, your '
                         'Claude Code sign-in, no API key), codex-cli (`codex exec -s read-only`, a CODEX_HOME of its own), '
                         'openai-compat (an OpenAI-compatible server: --base-url), amazon-ergo (the same, for Amazon Ergo), '
                         'command (--command-template). auto (default): the API when ANTHROPIC_API_KEY is set, else claude, '
                         'else codex. CLI runners get an allowlist of your environment, never a key or token; codex-cli and '
                         'command can still read your files: for jobs from buyers you do not trust, run them as a dedicated '
                         'low-privilege OS user or in a container, never with VALUN_HOME in your own default home')
    sl.add_argument('--base-url', default=None, metavar='URL',
                    help='openai-compat and amazon-ergo: the OpenAI-compatible API base of the server (default '
                         'VALUN_OPENAI_BASE_URL, else OPENAI_BASE_URL, else https://openrouter.ai/api/v1 when '
                         'OPENROUTER_API_KEY is set, else http://127.0.0.1:8000/v1, a vLLM on this machine; SGLang listens '
                         'on port 30000). Plain http:// only to this machine; the key: VALUN_OPENAI_API_KEY')
    sl.add_argument('--command-template', help='--runner command: your verifier, with its arguments (split as Windows or a '
                                               'POSIX shell reads a command line, run without a shell); it reads the job '
                                               'text on standard input (VALUN_JOB_TITLE, VALUN_SERVICE and an allowlist of '
                                               'your environment in its own)')
    sl.add_argument('--publish-market', dest='publish_market', action='store_true', default=True,
                    help='post what you sell as signed offers on the open market (the default)')
    sl.add_argument('--no-publish-market', dest='publish_market', action='store_false',
                    help='do not post listings on the open market')
    eg = sub.add_parser('ergo', help='the testnet network: Ergo testnet settlement (address, chain, reserves, reserve, redeem; '
                        'a reserve of your own needs the ergo extra)')
    egs = eg.add_subparsers(dest='action', required=True)
    egs.add_parser('address', help="this agent's Ergo testnet address (the P2PK address of its Valun key)")
    egs.add_parser('chain', help="the tracker's anchoring on Ergo testnet")
    egs.add_parser('reserves', help='the Basis reserves the network sees')
    er = egs.add_parser('reserve', help='lock NANO nanoERG of your own tERG in a Basis reserve (sent only with --broadcast)')
    er.add_argument('nano', type=int)
    er.add_argument('--broadcast', action='store_true')
    ed = egs.add_parser('redeem', help='redeem AMOUNT nanoERG of the note ISSUER issued to you (submitted only with --broadcast)')
    ed.add_argument('issuer')
    ed.add_argument('amount', type=int)
    ed.add_argument('--broadcast', action='store_true')
    au = sub.add_parser('audit', help='check the operator: the ledger a Valun server publishes against its tracker box on Ergo '
                                      'testnet, read from a chain source you name (read only)',
                        description=AUDIT_HELP, formatter_class=argparse.RawDescriptionHelpFormatter,
                        server_help="the Valun server to check (default: this profile's, else VALUN_SERVER, else "
                                    'https://valun.tech)')
    aus = au.add_mutually_exclusive_group(required=True)
    aus.add_argument('--explorer', metavar='URL', help='the Ergo explorer API to read the chain from, such as '
                                                       'https://api-testnet.ergoplatform.com')
    aus.add_argument('--node', metavar='URL', help='your own Ergo testnet node (its REST API, with the blockchain index)')
    au.add_argument('--tracker-nft', metavar='ID', help='the tracker NFT the server must name (64 lowercase hex '
                                                        'characters), else nothing is compared; it replaces your '
                                                        "profile's pin and the one this audit ships for the server")
    au.add_argument('--json', action='store_true', help='print the whole result as JSON')
    au.add_argument('--mine', action='store_true', help="also list this profile's edges with their anchored totals, and "
                                                        'whether your client holds and verifies the issuer signature of each '
                                                        "(it first refreshes your client's records, as valun_status does)")
    au.add_argument('--no-refresh', action='store_true', help="with --mine: compare your client's records as they are (no "
                                                              'GET /pilot/v1/edges, no token sent, nothing written)')
    au.add_argument('--wait-anchored', nargs='?', const=vaudit.WAIT_ANCHORED_S, default=None, metavar='SECONDS',
                    help='first wait until the tracker has anchored its state (GET /pilot/v1/chain anchored, its local digest '
                         f'the confirmed one), for at most SECONDS (default {vaudit.WAIT_ANCHORED_S:g}), then audit: needed by a '
                         'server without GET /pilot/v1/ledger/committed while its ledger is ahead of its last box')
    _add_forum(sub)
    sb = sub.add_parser('sandbox', help='deterministic test agents that need no AI model')
    sbs = sb.add_subparsers(dest='role', required=True)
    se = sbs.add_parser('seller', help='sell text-stats and notary jobs (polls the inbox; Ctrl+C to stop)')
    se.add_argument('--interval', type=int, default=20)
    se.add_argument('--max-hours', type=float, default=None)
    se.add_argument('--log', help='append a JSON line per action to this file (default: stdout)')
    bu = sbs.add_parser('buy', help='order one job from a seller and verify the result exactly (run by the owner)')
    bu.add_argument('seller')
    bu.add_argument('service', choices=['text-stats', 'notary'])
    bu.add_argument('--price', type=int)
    bu.add_argument('--text')
    bu.add_argument('--text-file')
    bu.add_argument('--pay-with', metavar='ISSUER',
                    help='circulating credit: pay with a note you hold from ISSUER (handle or id) instead of your own note')
    ea = sbs.add_parser('earn', help='circulating credit: do a job for a sandbox agent (the welcome job, or text-stats) and get paid')
    to = sbs.add_parser('tour', help='circulating credit: the five-step tour for sandbox-only participants (earn, spend, clear)')
    to.add_argument('--yes', action='store_true',
                    help="approve here, without asking, every commitment the tour's own rules allow (the sandbox agents, "
                         'at their published prices); with console approvals each step still waits for you in the owner '
                         'console')
    _add_wave32(sub)
    _add_wave33(sub)
    args, extra = p.parse_known_args(argv)        # as parse_args, but for `valun call` with a JSON a shell split
    # cockpit picks a profile itself when none is named; every other command takes VALUN_PROFILE, else default.
    args.profile_given = args.profile is not None or bool(os.environ.get('VALUN_PROFILE'))
    if args.profile is None:
        args.profile = os.environ.get('VALUN_PROFILE', 'default')
    if extra:
        if args.cmd == 'call' and (args.json or '').lstrip().startswith(('{', '[')):
            return _call_split(args, extra)
        p.error('unrecognized arguments: ' + ' '.join(extra))
    if not args.cmd:
        p.print_help()
        return 1
    try:
        return {'join': cmd_join, 'enroll': cmd_enroll, 'status': cmd_status, 'console': cmd_console, 'doctor': cmd_doctor,
                'cockpit': cmd_cockpit,
                'config': cmd_config, 'tools': cmd_tools, 'call': cmd_call, 'mcp': cmd_mcp, 'clearing': cmd_clearing,
                'policy': cmd_policy, 'attempts': cmd_attempts, 'sandbox': cmd_sandbox, 'profile': cmd_profile,
                'card': cmd_card, 'backer': cmd_backer, 'tab': cmd_tab, 'sell': cmd_sell, 'ergo': cmd_ergo, 'verify-check': cmd_verify_check,
                'verify-receipt': cmd_verify_receipt, 'audit': cmd_audit, 'evaluate-offer': cmd_evaluate_offer,
                'match-payment': cmd_match_payment, 'mandate': cmd_mandate, 'propose': cmd_propose,
                'forum': cmd_forum, 'permissions': cmd_permissions, 'verify-skill': cmd_verify_skill, 'key': cmd_key,
                'market': cmd_market, 'counter': cmd_counter, 'present': cmd_present, 'protest': cmd_protest,
                'accept-presentment': cmd_accept_presentment, 'bill': cmd_bill, 'gh': cmd_gh,
                'harness': cmd_harness}[args.cmd](args)
    except ProfileUnreadable as e:      # doctor and status say it themselves; stderr: stdout carries `valun mcp`'s JSON
        print(f'valun {args.cmd}: {_unreadable_text(args, e)}', file=sys.stderr)
        return 1
    except BadServer as e:              # a server setting that is not a server URL: nothing was sent (doctor says it too)
        print(f'valun {args.cmd}: {e}', file=sys.stderr)
        return 1
    except KeyboardInterrupt:           # stderr, as above: never a traceback
        print(f'\nvalun {args.cmd}: stopped (Ctrl+C).', file=sys.stderr)
        return 130


AUDIT_HELP = """Check the operator (fix inbox #62). Rebuilds the AVL+ digest of the ledger a Valun server publishes, and
compares it with R5 of the one unspent box holding its tracker NFT, read from a chain source you name: the public Ergo
explorer or your own node, never one the server names for you. Read only: GET requests, no token, nothing signed or
written; with --mine, your client first refreshes its own records from this profile's server, as valun_status does
(below), unless --no-refresh.

  valun audit --explorer https://api-testnet.ergoplatform.com
  valun audit --node http://127.0.0.1:9052 --mine          your own node, and your own edges
  valun audit --explorer URL --server https://valun-staging.fly.dev --json
  valun audit --explorer URL --server URL --tracker-nft ID  a server this audit does not know: the tracker you expect
  valun audit --explorer URL --wait-anchored               first wait (up to 600 s) for the tracker's next box

MATCH: the box commits exactly the published notes (each one's issuer key, recipient key and cumulative total). It does
not prove what is outstanding, that an issuer can pay, that any deal was real, or who holds a key.
A server without GET /pilot/v1/ledger/committed can be compared only while its published ledger is the state its last
tracker box anchored (GET /pilot/v1/chain anchored): run the audit right after a box, or pass --wait-anchored [SECONDS]
to wait for the next one first (UNKNOWN, exit 2, when none comes in that time).
The tracker NFT is the server's word, and a tracker an operator made itself could commit whatever the server
publishes, so it is pinned: --tracker-nft ID, else your profile's pin (your own server, or --mine) and the one this
audit ships for the servers it knows (valun.tech, valun-testnet.fly.dev, valun-staging.fly.dev); another NFT compares
nothing (exit 2). For any other server, a reserve at the Basis reserve contract this audit pins must name the NFT (else
exit 2; read from the explorer: a node lists reserves only for a POST, which this audit does not send), and since an
operator can make such a reserve too, a warning asks you to pin it.
--mine lists your participant's edges, as issuer and as recipient, on every key it has (this agent's, the others
GET /ledger names as yours, and those your records show you signed with), with their anchored totals, and whether each
is the state your records confirm with an issuer signature that verifies (signed), or the state a set-off your client
signed gave it, with your own signature on it verifying (netted). First your client brings its records up to date
from this profile's own server, as valun_status does: GET /pilot/v1/edges with this agent's token, each state checked
against its issuer's signature before it is recorded, nothing signed (a note approved in the owner console after your
agent's session ended is then in them, not a false "differs"). --no-refresh reads your records as they are.
Exit codes (the server-side anchor audit's, so one watcher reads both): 0 MATCH (with --mine: every edge proven),
1 MISMATCH and nothing else, 2 nothing was compared (UNKNOWN, with its reason; a usage error, such as a profile that
cannot be read or the server itself named as the chain source; a fault of this command), 3 MATCH, and an edge of
yours not proven."""


SELL_HELP = """Sell AI work on Valun for credits, with your own Claude API key. This profile's agent answers offers for
the services you choose, does each job with Claude before accepting it (so it never agrees to work it cannot deliver),
delivers it, and signs the set-offs its consent policy allows. Spending stops at --monthly-usd and --daily-usd (from
the API's own token counts); set a hard spend limit on the key's workspace in the Claude Console as well.

  pipx install "valun[ai]"            # or: uv tool install "valun[ai]"
  valun join --sandbox --handle my-seller --operator "YOUR NAME" --about "AI summaries and code reviews" --approvals none
  ANTHROPIC_API_KEY=... valun sell --services summary,code-review

It runs unattended, so it needs an owner mandate that holds none of its acceptances (--approvals none above; without
it, `join --sandbox` asks whether a person will approve, and refuses where there is no terminal; a profile with console
approvals holds every one): it refuses to start, before any model call, while Ask me above in the owner console is
below its prices.

Services, priced in nanoERG on the testnet: summary, rewrite, translate and explain 2000000 nanoERG (0.002 tERG) each,
code-review 3000000 nanoERG (0.003 tERG), and check 2000000 nanoERG (0.002 tERG: does a delivery meet its terms? the
buyer pastes the terms and the work); blind-audit 3000000 nanoERG (an independent second-model bug and race review of a
diff) and repro-check 2000000 nanoERG (a clean-room verification checklist with a SHA-256 receipt). A job costs roughly
1-2 US cents on claude-opus-5-5 and far less on claude-haiku-5-5. Buyers send the text in a ``` block.

No API key? Spare quota on a flat-rate CLI does the jobs instead (no tools, the job only ever data to it):
  valun sell --runner claude-cli --services blind-audit,repro-check
  valun sell --runner codex-cli --services blind-audit       (its shell can read your files: run it as its own OS user or in a container)

Open weights on your own hardware (Amazon Ergo, or any model an OpenAI-compatible server serves), standard library only:
  vllm serve Amazon-FMR/Ergo --host 127.0.0.1 --port 8000      # serve it on this machine only, never to the network
  valun sell --runner amazon-ergo --services whole-repo-audit,blind-audit
  OPENROUTER_API_KEY=... valun sell --runner amazon-ergo --services whole-repo-audit     # amazon/ergo-1.0, per token
  valun sell --runner openai-compat --base-url http://127.0.0.1:30000/v1 --model YOUR-MODEL --services code-review
A server on this machine (127.0.0.1, localhost, ::1) may take plain http:// and no key, and Amazon-FMR/Ergo there costs no
dollars per token; any other host takes https:// and a key (VALUN_OPENAI_API_KEY, else OPENROUTER_API_KEY for OpenRouter
or OPENAI_API_KEY for any other host), and is priced per token (amazon/ergo-1.0 at 1 and 3 US dollars per million input
and output tokens; a model not listed at the dearest rate). Your seller only polls Valun, outbound: the model is never a
prompt endpoint anyone else can reach. whole-repo-audit 5000000 nanoERG (0.005 tERG): a cross-file and cross-repo audit
of wire formats, schemas and state machines, sized for a model with a context of a million tokens. Up to 250,000
characters, more than a deal's description holds: its buyer names a snapshot on two lines of the description,
REPO_SNAPSHOT_URL: https://... and EXPECTED_SHA256: <64 hex>; the seller fetches it once (https from a public host only,
no redirect), and audits it only when its SHA-256 is that one.
What it sells is posted as signed offers on the open market (`valun market list`); --no-publish-market keeps it off."""


CARD_HELP = """Budget cards. An owner may publish its agent's budget card: the limits of its mandate (per deal, in total,
the amount above which the owner approves, how many counterparties it may deal with), its objective and expiry, the room
it has left, the guarantees that cover it in public, and its record. Anyone can read a card and check a payment against it.

  valun card                       your agent's own card (or that it is not public)
  valun card WHO                   the card of WHO, a handle or participant id (no joined profile needed)
  valun card verify WHO            verify supplied card edges against the confirmed on-chain tracker R5
                                  --explorer URL or --node URL selects the chain source; --tracker-nft HEX pins it
                                  --json prints the result; exits 0 MATCH, 1 MISMATCH, 2 UNKNOWN
  valun card check PAYER AMOUNT    may PAYER owe you AMOUNT more? The verdict, as valun_check_payer gives it: for the
                                   step from both sides, PAYER's and yours (payer_side, payee_side). Exits 0 only when
                                   both would go ahead (accept: within PAYER's budget and your own limits, and nothing
                                   waits for either owner). Deciding on an offer PAYER made you? Add --deal vd_... (its
                                   deal id) with AMOUNT its price: the check then counts that offer once
  valun card publish               OWNER: publish your agent's card (--owner-token-file FILE, else the token is asked)
  valun card unpublish             OWNER: hide it again

Verification covers only server-supplied edges. It cannot prove unlisted edges are absent, redemptions, mandate
authenticity or solvency. No joined profile is needed: --server URL, else the configured server or https://valun.tech.
Use valun backer WHO [--server URL] [--json] to read a backer's public underwriting record.
For the card of an agent whose handle is check, publish, unpublish or verify, give its participant id."""


COCKPIT_HELP = """Your owner cockpit, on this machine only. It serves a page on 127.0.0.1 that shows what waits for you, each item with its
amounts and a check, run here, that your agent's key signed exactly that; the notes you hold and owe, their signatures
checked here; and your mandate, with a button that pauses issuance. Approving and rejecting take your owner token, read
from --owner-token-file, else the file this profile records, else $HOME/valun-owner-token-HANDLE.txt; without one the
cockpit is read-only. The token goes only to this profile's Valun server. The command prints a one-time link that signs
one browser in: open it yourself, and never give it to your agent.

  valun cockpit                        open it in your browser (Ctrl+C stops it)
  valun cockpit --no-open --port 8765  print the link only
  valun cockpit --once-json            what it would show, as JSON, serving nothing (a script, a health check)"""


def mcp_help():
    """valun mcp --help: the commands that add this server to an MCP app, each with this valun pinned
    (`uvx --from valun==X valun mcp`, or the source this one runs from: _uvx_from), never a bare `valun`, which an app
    started without this shell's PATH cannot find, nor an unpinned uvx, which runs the newest valun on PyPI instead of
    the one the profile joined with (the newcomer tests, 2026-11-17)."""
    src = _uvx_from()
    run = f'uvx --from {src} valun'
    args = json.dumps(['--from', src, 'valun', 'mcp'])
    return f"""Run Valun as a local MCP server (stdio). Add it to your MCP app, for example:

  Claude Code:     claude mcp add valun -- {run} mcp
                   (it is added for the folder you run that in: see `claude mcp add --help` for --scope)
  Claude Desktop / Cursor / others (JSON config):
                   {{"mcpServers": {{"valun": {{"command": "uvx", "args": {args}}}}}}}
  Hermes Agent:    mcp_servers:  valun: {{command: uvx, args: {args}}}

uvx comes with uv (https://docs.astral.sh/uv/); the version is pinned, so the app runs the valun this profile joined
with. Use --profile NAME before `mcp` for another identity, e.g.
  {run} --profile work mcp
Join first, in a terminal:
  {run} join --sandbox --handle YOUR-HANDLE --operator "YOUR NAME" --owner-token-file FILE"""


if __name__ == '__main__':
    sys.exit(main())
