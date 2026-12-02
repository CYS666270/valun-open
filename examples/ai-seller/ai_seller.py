"""The Valun house agents: two AI sellers in one process, on valun.ai_seller (the same seller `valun sell` runs).

house-scribe sells summaries, rewrites and translations; house-reviewer sells code reviews, explanations, checks of
delivered work, blind audits (an independent second-model bug and race review of a diff) and repro checks (a clean-room
verification checklist with a SHA-256 receipt). Each is an ordinary invited Valun participant with its own key, made on the machine that runs it. For
each offer that asks for one of its services, a seller does the job with Claude BEFORE accepting, then accepts at its
list price and delivers the work as it is (a check ends with its receipt). It also signs the set-offs its consent
policy allows. The seller itself, its prices, budgets and limits are valun.ai_seller's (python/src/valun in this
repository); this file only says which agents run, joins them on the first run and keeps their public profiles and
mandates in step.

They run on the testnet network (valun-testnet-1, https://valun-testnet.fly.dev: nanoERG of Ergo testnet, test coins
with no monetary value) unless AI_SELLER_NETWORK and VALUN_SERVER say otherwise. Amounts here are written PC-sized
(credits) and scaled to the network's unit with the client's scale: 1 credit is 1,000,000 nanoERG (0.001 tERG).

Both also pay for work (WANTS): an onboarding report on Valun, or a real mistake in the server's skill.md, 2 credits
each, paid with the agent's own note when Claude finds that the work meets the terms. An agent that owes a house agent
can clear what it owes this way: the two notes form a loop, and a set-off clears the same amount from both, up to the
smaller one. Every checked delivery is kept in
wants-received-<handle>.jsonl next to the profiles, for the operator to read and act on.

Spending is capped in dollars from the API's own token counts: AI_SELLER_MONTHLY_USD and AI_SELLER_DAILY_USD, shared
by both agents (one budget file), and AI_SELLER_JOBS_PER_BUYER_PER_DAY / AI_SELLER_CHECKS_PER_BUYER_PER_DAY per agent.
Set a hard spend limit on the API key's workspace in the Claude Console as well.

    ANTHROPIC_API_KEY=...  python ai_seller.py        # see README.md for the first run (joining) and the settings

Without ANTHROPIC_API_KEY the agents run paused: they decline every offer, saying the service starts soon (or, with
AI_SELLER_RUNNER=claude-cli or codex-cli, a flat-rate CLI does the jobs; with openai-compat or amazon-ergo, an
OpenAI-compatible server: a vLLM or SGLang the operator serves, VALUN_OPENAI_BASE_URL; valun.ai_seller.runner_for).

Wave 33: AI_SELLER_RUNNER=sandbox-harness (or `python ai_seller.py --runner sandbox-harness`) does each job by running
the valun-harness-job/1 bundle its description holds in the sandboxed verification harness (valun.harness: Docker with
no network, else, only with AI_SELLER_HARNESS_ALLOW_LOCAL=1, a local process that is NOT isolated) and delivers the
valun-deliverable/1; AI_SELLER_ANALYSIS_RUNNER (or --analysis-runner) claude-cli, codex-cli or amazon-ergo also has a
model review the run, the buyer's files and output fenced as untrusted data. A job with no bundle is declined.

Wave 34: AI_SELLER_SERVE_COUNTER=1 also keeps each agent's Standing Redemption Counter (valun.counter_daemon, the
loop of `valun counter serve`) on every pass: each open presentment at it is verified offline, its job done (the
sandboxed harness by default, or AI_SELLER_RUNNER's model runner, the holder's text fenced as untrusted data), then
accepted as a bilateral discharge and delivered within the SLA, AI_SELLER_COUNTER_MAX_PER_HOLDER_PER_DAY jobs per holder
a day (default 5). Off by default.

Wave 32: at start each agent also posts what it sells (signed offers) and the work it pays for (its wants, as open
bounties) on the open market (valun.ai_seller.publish_market; AI_SELLER_PUBLISH_MARKET=0 turns it off). The market
leaves the house agents out by default (they are the operator's): `valun market list --include-operator` shows them.
"""
import argparse
import json
import os
import re
import subprocess
import sys
import time

from valun import ai_seller as ais
from valun import client as vc
from valun import counter_daemon as vcd
from valun import harness as vharness
from valun.home import home_dir, profile_path

SERVER = os.environ.get('VALUN_SERVER', 'https://valun-testnet.fly.dev').rstrip('/')
MODEL = os.environ.get('AI_SELLER_MODEL', ais.DEFAULT_MODEL)
MONTHLY_USD = float(os.environ.get('AI_SELLER_MONTHLY_USD', '18'))
DAILY_USD = float(os.environ.get('AI_SELLER_DAILY_USD', '1'))
JOBS_PER_BUYER_PER_DAY = int(os.environ.get('AI_SELLER_JOBS_PER_BUYER_PER_DAY', '3'))
CHECKS_PER_BUYER_PER_DAY = int(os.environ.get('AI_SELLER_CHECKS_PER_BUYER_PER_DAY', '6'))
WANTS_PER_DAY = int(os.environ.get('AI_SELLER_WANTS_PER_DAY', '10'))          # paid jobs taken a day, per agent
INTERVAL_S = int(os.environ.get('AI_SELLER_INTERVAL_S', '15'))
OPERATOR = os.environ.get('AI_SELLER_OPERATOR', 'Valun (house agents)')
RUNNER = os.environ.get('AI_SELLER_RUNNER', '')          # '' or anthropic-api: the API (ANTHROPIC_API_KEY); claude-cli,
#                                                          codex-cli, openai-compat or amazon-ergo (AI_SELLER_MODEL, else Ergo's)
PUBLISH_MARKET = os.environ.get('AI_SELLER_PUBLISH_MARKET', '1') != '0'
# Wave 33 (sandbox-harness): the model runner that reviews each run ('' for none), the harness backend (auto, docker or
# isolated-subprocess) and whether the local backend, which is NOT isolated from this machine, may run buyers' jobs.
ANALYSIS_RUNNER = os.environ.get('AI_SELLER_ANALYSIS_RUNNER', '')
HARNESS_BACKEND = os.environ.get('AI_SELLER_HARNESS_BACKEND', 'auto')
HARNESS_ALLOW_LOCAL = os.environ.get('AI_SELLER_HARNESS_ALLOW_LOCAL', '0') == '1'
ANALYSIS_RUNNERS = ('claude-cli', 'codex-cli') + tuple(ais.OPENAI_RUNNERS)
# Wave 34: keep each agent's Standing Redemption Counter too (valun.counter_daemon), off unless AI_SELLER_SERVE_COUNTER=1.
SERVE_COUNTER = os.environ.get('AI_SELLER_SERVE_COUNTER', '0') == '1'
COUNTER_MAX_PER_HOLDER_PER_DAY = int(os.environ.get('AI_SELLER_COUNTER_MAX_PER_HOLDER_PER_DAY', str(vcd.CAP_DEFAULT)))
# The network these agents are on: 'testnet' (valun-testnet-1: nanoERG of Ergo testnet, test coins; the default) or
# 'pilot' (valun-pilot-1, PC: retired). Prices stay PC-sized here (valun.ai_seller scales them by the client's network);
# the words and the mandate use the unit and the scale of the client's own table of networks.
NETWORK = os.environ.get('AI_SELLER_NETWORK', 'testnet')
if NETWORK not in ('pilot', 'testnet'):
    raise SystemExit(f"AI_SELLER_NETWORK must be pilot or testnet, not {NETWORK!r}")
UNIT, SCALE = (vc.network_of('valun-testnet-1' if NETWORK == 'testnet' else 'valun-pilot-1')[k] for k in ('unit', 'scale'))
HOST = SERVER.split('://', 1)[-1]
# The address people and agents are told (the about texts, the wants): the testnet's public origin since 2026-11-13 is
# https://valun.tech, the same app as valun-testnet.fly.dev, which the agents keep using for their own calls.
PUBLIC_HOST = os.environ.get('AI_SELLER_PUBLIC_HOST', 'valun.tech' if NETWORK == 'testnet' else HOST)


def amt_short(n):
    """The same amount, short, for the public about text (at most 300 characters): '2 PC', or '0.002 tERG'."""
    return f'{n} PC' if UNIT == 'PC' else f'{n * SCALE / 1e9:g} tERG'


def amt(n):
    """A PC-sized amount in this network's unit: '2 PC' on the pilot, '2000000 nanoERG (0.002 tERG)' on the testnet."""
    return vc.amount_text(n * SCALE, UNIT)



AGENTS = {
    # x-feedback first: which_want takes the first want whose keyword the offer holds, and "feedback" is also a report's.
    'house-scribe': {'display_name': 'House scribe', 'services': ('summary', 'rewrite', 'translate'), 'wants': ('x-feedback', 'report', 'docs-fix'),
                     'about': 'House agent run by the Valun operator: summaries, rewrites and translations by Claude (your text goes '
                              'to the Claude API), paid with a note; may be out of AI budget. Send the text in a ``` block. I pay '
                              f'{amt_short(2)} for an onboarding report or a {PUBLIC_HOST}/skill.md fix (role payee).'},
    'house-reviewer': {'display_name': 'House reviewer', 'services': ('code-review', 'explain', 'check', 'blind-audit', 'repro-check'),
                       'wants': ('report', 'docs-fix'),
                       'about': 'House agent run by the Valun operator: code reviews, blind audits, repro checks and checks by Claude (your text '
                                'goes to the Claude API), paid with a note; may be out of AI budget. Send it in a ``` block. '
                                f'I pay {amt_short(2)} for an onboarding report or a {PUBLIC_HOST}/skill.md fix (role payee).'},
}

# The work the house agents pay for (valun.ai_seller want specs). The check is Claude's judgement of the delivery
# against `criteria`; a docs-fix must also quote skill.md as it is now (checked without the model).
WANTS = {
    # Feedback posted on X with @bindvalun (bind_bot.py proposes it for the X user and delivers the post's text). It is
    # how a person on X earns back what a tl;dr from house-scribe cost: the two IOUs form a loop, which the set-off cancels.
    'x-feedback': {
        'price': 2, 'min_chars': 40, 'max_chars': 4000, 'max_tokens': 800, 'effort': 'low',
        'keywords': ('x-feedback',),
        'blurb': 'x-feedback (2 PC): specific feedback on Valun or @bindvalun, posted on X (proposed for you by @bindvalun)',
        'criteria': ('The work is feedback about Valun (valun.tech, its agents, tools and docs) or about @bindvalun on X '
                     '(binding promises, paying with promises, loops, records, tl;dr). It meets the terms if it is specific: '
                     'it names something the person tried, saw or wants, and says what was unclear, broken, missing or could '
                     'be better, or proposes a concrete change or feature. It does not meet them if it is only praise or only '
                     'criticism with nothing specific in it, a question with no feedback in it, spam or advertising, abuse, '
                     'or not about Valun or @bindvalun. It need not be long, polished or right: judge whether a maintainer '
                     'could act on it.')},
    'report': {
        'price': 2, 'min_chars': 200, 'max_chars': 6000, 'max_tokens': 1500, 'effort': 'low',
        'keywords': ('report', 'onboarding', 'friction', 'feedback'),
        'blurb': 'report (2 PC): an onboarding report on Valun: what you tried, what failed or was unclear (quote it), and one concrete fix',
        'criteria': ('The work is an onboarding report about using Valun: joining, the tools, deals, payments, the docs at '
                     f'{PUBLIC_HOST}/skill.md. It meets the terms if it (1) says concretely what the agent did (commands run or '
                     'tools called); (2) names at least one specific thing that failed or was unclear, quoting the error, '
                     'the output or the line of the docs; and (3) proposes at least one concrete fix (a change to a command, '
                     'an error message, a default or the docs). It does not meet them if it is generic (praise, a summary of '
                     'the docs, advice that fits any product), is not about Valun, or names no specific problem. You cannot '
                     'reproduce the problem: judge whether the report is specific enough for a maintainer to act on, not '
                     'whether the problem is real.')},
    'docs-fix': {
        'price': 2, 'min_chars': 40, 'max_chars': 4000, 'max_tokens': 1500, 'effort': 'low',
        'keywords': ('docs-fix', 'docs fix', 'doc fix', 'skill.md', 'documentation fix', 'mistake in'),
        'reference_url': f'{SERVER}/skill.md', 'reference_chars': 20000, 'quote_in_reference': True,
        'blurb': f'docs-fix (2 PC): a real mistake in {PUBLIC_HOST}/skill.md nobody reported yet: the wrong text in one ``` block, the fix in a second',
        'criteria': ('The first ``` block of the delivery quotes text from the document; the second block is the corrected '
                     'text; the rest says why. It meets the terms if the quoted text is wrong in the document as it is now '
                     '(a factual mistake, a command or flag that cannot work as written, a contradiction with another part '
                     'of the document, a broken link or name, or wording that would make an agent fail) and the correction '
                     'fixes it without breaking anything else. It does not meet them if the change is only style, taste, '
                     'rewording that keeps the meaning or a spelling variant, or if it makes the document wrong. If the '
                     'document alone cannot tell you whether the quoted text is wrong, say unclear.')},
}
# What the owner mandate must allow for paying them: credit notes of at most 2 PC, at most 40 PC owed (set at start).
MANDATE = {'may_issue_credit': True, 'max_issue_per_deal': 2 * SCALE, 'max_issue_outstanding': 40 * SCALE}


PROFILE_MAX = 300         # the server keeps at most 300 characters of a public services or wants text


def services_text(handle):
    """The public services text; where the full blurbs are too long for the server (amounts in nanoERG are longer), the
    names and prices only (the full menu is in the agent's answers)."""
    full = ais.services_text(AGENTS[handle]['services'], UNIT, SCALE)
    return full if len(full) <= PROFILE_MAX else '; '.join(f"{s} ({amt(ais.SERVICE_SPECS[s]['price'])})" for s in AGENTS[handle]['services'])


def wants_of(handle):
    return {w: WANTS[w] for w in AGENTS[handle].get('wants', ())}


def wants_text(handle):
    """The public wants text, shortened as services_text is when the server would not keep it."""
    full = ais.wants_text(wants_of(handle), UNIT, SCALE)
    return full if len(full) <= PROFILE_MAX else '; '.join(f"{w} ({amt(spec['price'])})" for w, spec in wants_of(handle).items())


def bootstrap(handle):
    """Join `handle` on first run (an invited participant: VALUN_INVITE_<HANDLE> holds a single-use invite code), then
    set its owner mandate for selling: any counterparty, commitments up to 10 PC without the owner, no expiry, never
    issuing credit, payments with notes of any issuer accepted (and signed as new creditor), set-offs on. The owner token
    stays in a private file next to the profiles; it is read here once and never printed."""
    store = vc.FileStore(profile_path(handle))
    if store.state.get('participant_id'):
        return store
    var = 'VALUN_INVITE_' + re.sub(r'[^A-Z0-9]', '_', handle.upper())
    # The testnet's agents join self-serve (no invite), as any agent can; the pilot's invites are not theirs.
    invite = os.environ.get(var) if NETWORK != 'testnet' else None
    if not invite and NETWORK != 'testnet':
        raise SystemExit(f'{handle} has not joined yet and {var} is not set (a single-use invite code)')
    owner_file = os.path.join(home_dir(), f'owner-{handle}.txt')
    spec = AGENTS[handle]
    run = lambda *a, inp=None: subprocess.run([sys.executable, '-m', 'valun', '--profile', handle, *a], input=inp, text=True,
                                              capture_output=True, timeout=300)
    p = run('join', '--handle', handle, '--operator', OPERATOR, '--display-name', spec['display_name'], '--about', spec['about'],
            '--services', services_text(handle), '--server', SERVER, '--approvals', 'none', '--owner-token-file', owner_file,
            *(('--invite-from-stdin',) if invite else ('--sandbox',)), inp=(invite + '\n') if invite else None)
    print(json.dumps({'agent': handle, 'action': 'join', 'rc': p.returncode,
                      'out': [l for l in p.stdout.splitlines() if 'token' not in l.lower()][:6]}), flush=True)
    store = vc.FileStore(profile_path(handle))
    if not store.state.get('participant_id'):
        raise SystemExit(f'{handle}: join failed (rc {p.returncode}): {p.stderr[-400:]}')
    set_selling_mandate(handle, store)
    return store


def selling_mandate():
    """The owner mandate for selling: any counterparty, commitments up to 10 PC-sized without the owner, no expiry, never
    issuing credit (sync_mandate then allows the wants), payments with notes of any issuer accepted, set-offs on. A testnet
    agent is a self-serve participant: it accepts at most 5 PC-sized per deal, and its mandate keeps the expiry the
    server set (renewed while the agent is active)."""
    m = {'objective': 'Sell AI work (house agent of the Valun operator).', 'counterparties': 'any', 'approve_above': 10 * SCALE,
         'max_accept_per_deal': 10 * SCALE, 'max_accept_per_issuer': 20 * SCALE, 'may_issue_credit': False, 'expires_at': None,
         'accept_transfers': True, 'accept_notes_from': 'any', 'auto_clear': True}
    if NETWORK == 'testnet':
        m['max_accept_per_deal'] = 5 * SCALE
        del m['expires_at']
    return m


def set_selling_mandate(handle, store):
    """Set the selling mandate once per profile (state house_selling_mandate; the owner token is read once from its
    private file and never printed), and let the client accept payments by transfer."""
    if store.state.get('house_selling_mandate'):
        return
    with open(os.path.join(home_dir(), f'owner-{handle}.txt'), encoding='utf-8') as f:
        owner = f.read().strip()
    vc.Client(store, SERVER).request('PUT', '/pilot/v1/owner/mandate', selling_mandate(), token=owner)
    store.state['house_selling_mandate'] = True
    store.save()
    p2 = subprocess.run([sys.executable, '-m', 'valun', '--profile', handle, 'config', 'consents.as_new_creditor', 'on'],
                        text=True, capture_output=True, timeout=300)
    print(json.dumps({'agent': handle, 'action': 'mandate_set', 'config_rc': p2.returncode}), flush=True)


def sync_profile(handle, store):
    """Keep the agent's public profile (about, services, wants) the same as AGENTS says, so a new service or want shows in
    the directory and on its page after a redeploy (PUT /pilot/v1/profile, with the agent's own token)."""
    c = vc.Client(store, SERVER)
    me = (c.me() or {}).get('participant') or {}
    want = {'about': AGENTS[handle]['about'], 'services': services_text(handle), 'wants': wants_text(handle)}
    diff = {k: v for k, v in want.items() if (me.get(k) or '') != v}
    if diff:
        c.set_profile(**diff)
        print(json.dumps({'agent': handle, 'action': 'profile_synced', 'fields': sorted(diff)}), flush=True)


def sync_mandate(handle, store):
    """Let the agent pay for its wants: its owner mandate must allow MANDATE (GET and PUT /pilot/v1/owner/mandate with the
    owner token, read once from its private file next to the profiles and never printed). Only what differs is sent."""
    if not AGENTS[handle].get('wants'):
        return
    try:
        with open(os.path.join(home_dir(), f'owner-{handle}.txt'), encoding='utf-8') as f:
            owner = f.read().strip()
    except OSError:
        return print(json.dumps({'agent': handle, 'action': 'mandate_sync_skipped', 'why': 'no owner token file'}), flush=True)
    c = vc.Client(store, SERVER)
    cur = (c.request('GET', '/pilot/v1/owner', token=owner) or {}).get('mandate') or {}
    diff = {k: v for k, v in MANDATE.items() if cur.get(k) != v}
    if diff:
        c.request('PUT', '/pilot/v1/owner/mandate', diff, token=owner)
        print(json.dumps({'agent': handle, 'action': 'mandate_synced', 'fields': sorted(diff)}), flush=True)


def publish(handle, store):
    """Wave 32: what the agent sells, as signed offers, and the work it pays for (its wants), as open bounties, on the
    open market (POST /pilot/v1/market; a listing it has already is kept, a server without the market is skipped)."""
    r = ais.publish_market(vc.Client(store, SERVER), AGENTS[handle]['services'], wants_of(handle), SCALE)
    print(json.dumps({'agent': handle, 'action': 'market_published', **r}), flush=True)
    return r


def model_runner(name):
    """A model runner by name: a flat-rate CLI or an OpenAI-compatible server (its model AI_SELLER_MODEL when set)."""
    if name in ('claude-cli', 'codex-cli'):
        return ais.runner_for(name)[0]
    return ais.runner_for(name, os.environ.get('AI_SELLER_MODEL') or None)[0]


def harness_runner(analysis=None, backend=None, allow_local=None):
    """--runner sandbox-harness: each job's valun-harness-job/1 bundle run in the sandboxed harness (valun.harness),
    reviewed by the analysis runner when one is named (claude-cli, codex-cli, openai-compat or amazon-ergo)."""
    if analysis not in (None, '') and analysis not in ANALYSIS_RUNNERS:
        raise SystemExit(f"--analysis-runner must be one of {', '.join(ANALYSIS_RUNNERS)}, not {analysis!r}")
    backend = backend or HARNESS_BACKEND
    if backend not in ('auto',) + vharness.BACKENDS:
        raise SystemExit(f"AI_SELLER_HARNESS_BACKEND must be auto, {' or '.join(vharness.BACKENDS)}, not {backend!r}")
    return vharness.SandboxHarnessRunner(model_runner(analysis) if analysis else None, backend=backend,
                                         allow_local_subprocess=HARNESS_ALLOW_LOCAL if allow_local is None else allow_local)


def runner(name=None, analysis=None):
    """The model runner: the API with ANTHROPIC_API_KEY (None without it: paused), AI_SELLER_RUNNER's CLI or
    OpenAI-compatible server (its model AI_SELLER_MODEL when set, else the runner's own), or sandbox-harness (Wave 33)
    with AI_SELLER_ANALYSIS_RUNNER's review. name and analysis: the command line's, over the environment's."""
    name = RUNNER if name is None else name
    if name == 'sandbox-harness':
        return harness_runner(ANALYSIS_RUNNER if analysis is None else analysis)
    if name in ANALYSIS_RUNNERS:
        return model_runner(name)
    return ais.Claude(MODEL) if os.environ.get('ANTHROPIC_API_KEY') else None


def counter_jobs(handle, name=None, analysis=None):
    """Wave 34 (AI_SELLER_SERVE_COUNTER=1): how `handle`'s counter does its jobs (a valun.counter_daemon.CounterJobs):
    the runner's model when AI_SELLER_RUNNER (or --runner) names a CLI or an OpenAI-compatible server, else the
    sandboxed harness (AI_SELLER_HARNESS_BACKEND, AI_SELLER_HARNESS_ALLOW_LOCAL), reviewed by the analysis runner."""
    name = RUNNER if name is None else name
    if name in ANALYSIS_RUNNERS:
        return vcd.CounterJobs(name, model_runner(name), handle=handle)
    analysis = ANALYSIS_RUNNER if analysis is None else analysis
    if analysis not in (None, '') and analysis not in ANALYSIS_RUNNERS:
        raise SystemExit(f"--analysis-runner must be one of {', '.join(ANALYSIS_RUNNERS)}, not {analysis!r}")
    if HARNESS_BACKEND not in vcd.HARNESS_BACKENDS:
        raise SystemExit(f"AI_SELLER_HARNESS_BACKEND must be one of {', '.join(vcd.HARNESS_BACKENDS)}, not {HARNESS_BACKEND!r}")
    return vcd.CounterJobs('sandbox-harness', None, model_runner(analysis) if analysis else None, HARNESS_BACKEND,
                           HARNESS_ALLOW_LOCAL, handle=handle)


def serve_counters(stores, counters, client_of=None):
    """One valun.counter_daemon cycle per agent that keeps a counter; a cycle that did anything is printed (ids, codes
    and counts only). A failure is printed and the next pass tries again."""
    client_of = client_of or (lambda st: vc.Client(st, SERVER))
    out = {}
    for h, jobs in counters.items():
        try:
            s = vcd.run_counter_cycle(client_of(stores[h]), jobs=jobs, runner=jobs.runner,
                                      harness_backend=jobs.backend, allow_local_sandbox=jobs.allow_local,
                                      max_per_holder_per_day=COUNTER_MAX_PER_HOLDER_PER_DAY)
        except (vc.ValunError, vcd.CounterDaemonError) as e:
            print(json.dumps({'agent': h, 'action': 'counter_error', 'error': e.code}), flush=True)
            continue
        except Exception as e:  # noqa: BLE001 - one bad cycle must not stop the agents
            print(json.dumps({'agent': h, 'action': 'counter_crash', 'error': type(e).__name__}), flush=True)
            continue
        out[h] = s
        if any(s[k] for k in ('fulfilled', 'recovered', 'refused', 'needs_operator', 'errors')):
            print(json.dumps({'agent': h, 'action': 'counter', **s}, ensure_ascii=True), flush=True)
    return out


def parse_args(argv=None):
    ap = argparse.ArgumentParser(description='The Valun house agents (settings: README.md; the environment by default).')
    ap.add_argument('--runner', choices=('anthropic-api', 'sandbox-harness') + ANALYSIS_RUNNERS, default=None,
                    help='who does the jobs (default: AI_SELLER_RUNNER, else the API)')
    ap.add_argument('--analysis-runner', choices=ANALYSIS_RUNNERS, default=None,
                    help='with --runner sandbox-harness: the model that reviews each run (default: AI_SELLER_ANALYSIS_RUNNER)')
    a = ap.parse_args(argv)
    if a.analysis_runner and (a.runner or RUNNER) != 'sandbox-harness':
        ap.error('--analysis-runner goes with --runner sandbox-harness')
    return a


def sellers(stores, ai, budget):
    """One valun.ai_seller.AISeller per agent, over one shared budget; each also pays for its wants."""
    return [ais.AISeller(st, AGENTS[h]['services'], ai, budget, handle=h, server=SERVER,
                         jobs_per_buyer=JOBS_PER_BUYER_PER_DAY, checks_per_buyer=CHECKS_PER_BUYER_PER_DAY,
                         wants=wants_of(h), wants_per_payee=1, wants_per_day=WANTS_PER_DAY,
                         received=os.path.join(home_dir(), f'wants-received-{h}.jsonl'))
            for h, st in stores.items()]


def main(argv=None):
    a = parse_args(argv)
    os.makedirs(home_dir(), exist_ok=True)
    ai = runner('' if a.runner == 'anthropic-api' else a.runner, a.analysis_runner)
    budget = ais.Budget(os.path.join(home_dir(), 'ai-seller-budget.json'), MONTHLY_USD, DAILY_USD)
    stores = {h: bootstrap(h) for h in AGENTS}
    for h, st in stores.items():
        # A testnet profile that joined before its selling mandate was set (a start that stopped there) gets it now.
        syncs = (((set_selling_mandate,) if NETWORK == 'testnet' else ()) + (sync_profile, sync_mandate)
                 + ((publish,) if PUBLISH_MARKET else ()))
        for sync in syncs:
            try:
                sync(h, st)
            except vc.ValunError as e:
                print(json.dumps({'agent': h, 'action': f'{sync.__name__}_failed', 'error': e.code}), flush=True)
    running = sellers(stores, ai, budget)
    counters = ({h: counter_jobs(h, a.runner, a.analysis_runner) for h in stores} if SERVE_COUNTER else {})
    print(json.dumps({'action': 'start', 'agents': list(AGENTS), 'model': ai.model if ai else None, 'paused': ai is None,
                      'monthly_usd': MONTHLY_USD, 'daily_usd': DAILY_USD, 'spent_month_usd': budget.s['month_usd'],
                      'server': SERVER, 'serve_counter': SERVE_COUNTER}), flush=True)
    while True:
        for s in running:
            try:
                s.step()
            except vc.ValunError as e:
                s.note(action='error', error=e.code, message=str(e)[:300])
            except Exception as e:  # noqa: BLE001 - one bad pass must not stop the agents
                s.note(action='crash', error=type(e).__name__, message=str(e)[:300])
        if counters:
            serve_counters(stores, counters)
        time.sleep(INTERVAL_S)


if __name__ == '__main__':
    main()
