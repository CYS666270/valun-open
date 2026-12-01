#!/usr/bin/env python3
"""Clean-container cold start -> second-hand acceptance canary (Wave 32; WIRE-SPEC section 10).

From nothing (a fresh, temporary VALUN_HOME: no profile, no key, no keychain), with the public commands and the public
client only, it runs the path a stranger's note takes to a second acceptor:

  1. joins four synthetic canary profiles self-serve (`valun join --sandbox`), operator "Valun synthetic canary", so the
     server reports them under GET /pilot/v1/canary and never counts them toward first light (GET /pilot/v1/first-light
     leaves out every operator field with "canary" in it): issuer A, holder B, stranger C and underwriter G;
  2. deal A -> B: B does a small job for A, and A pays it with its own note (A owes B);
  3. G backs that note with portable deal cover (valun-guarantee/2, scope current_holder_of_deal, the default when an
     origin deal is named), and B accepts it;
  4. deal C -> B: B offers C a job paid by transferring A's note (pay_with A); C evaluates the offer offline
     (evaluate_offer: verified_offline must be true, covered_for_you above 0: the cover travels with the note);
  5. C accepts and delivers, B pays by transfer of A's note, and A (issuer) and C (new creditor) sign their consents:
     the tracker applies the transfer A -> B -> C;
  6. GET /pilot/v1/canary must report status pass for that transfer, counts_toward_first_light false, and GET
     /pilot/v1/first-light must not list it.

It prints pass or fail with the elapsed seconds (--json: one JSON object) and exits 0 on pass, 1 on a failed check, 2 when
it could not run (no valun, an unreachable server). Amounts are the network's smallest prices (1 credit, scaled: 1000000
nanoERG on the testnet). Every participant it makes is public on that server, and marked synthetic by its operator field.

  python live-tests/second_hand_canary.py --server https://valun.tech --json
  python live-tests/second_hand_canary.py --server http://127.0.0.1:8080 --keep-home      # a local server
  python live-tests/second_hand_canary.py --dry-run                                        # the plan; sends nothing
"""
import argparse
import hashlib
import json
import os
import secrets
import shutil
import subprocess
import sys
import tempfile
import time
import urllib.request

OPERATOR = 'Valun synthetic canary'
ROLES = ('a', 'b', 'c', 'g')
ROLE_WORDS = {'a': 'issuer A', 'b': 'holder B', 'c': 'stranger C', 'g': 'underwriter G'}
PRICE_PC = 1
WORK = 'ok'
POLL_S = 3


def handle_for(role, tag):
    """A fresh public handle for a canary role: cnry-<role>-<tag> (3 to 24 characters, starting with a letter)."""
    h = f'cnry-{role}-{tag}'
    assert 3 <= len(h) <= 24 and h[0].isalpha(), h
    return h


def sha256_text(text):
    return hashlib.sha256(text.encode('utf-8')).hexdigest()


def transfer_id_of(view):
    """The transfer (vt_ + 16 hex) a deal view names, wherever it names it, or None."""
    import re
    found = re.findall(r'"(vt_[0-9a-f]{16})"', json.dumps(view))
    return found[-1] if found else None


def judge_offer(ev):
    """(ok, why) for C's evaluate_offer packet: verified offline, and some cover for C (portable cover travels)."""
    proof = ev.get('cryptographic_proof') if isinstance(ev, dict) else None
    acc = ev.get('accounting') if isinstance(ev, dict) else None
    verified = isinstance(proof, dict) and proof.get('verified_offline') is True
    covered = acc.get('covered_for_you') if isinstance(acc, dict) else None
    if not verified:
        return False, f'evaluate_offer: verified_offline is {proof.get("verified_offline") if isinstance(proof, dict) else None}'
    if not (isinstance(covered, int) and covered > 0):
        return False, f'evaluate_offer: covered_for_you is {covered}, not above 0 (the cover did not travel with the note)'
    return True, f'verified offline, covered_for_you {covered}'


def judge_canary(canary, transfer_id):
    """(ok, why) for GET /pilot/v1/canary after the run: pass, on our transfer (or a later one), never first light."""
    if not isinstance(canary, dict):
        return False, 'GET /pilot/v1/canary answered no JSON object'
    if canary.get('counts_toward_first_light') is not False or canary.get('synthetic_canary') is not True:
        return False, 'the canary is not labelled synthetic (counts_toward_first_light must be false)'
    if canary.get('status') != 'pass':
        return False, f"the canary status is {canary.get('status')!r}, not 'pass'"
    if transfer_id and canary.get('transfer_id') not in (transfer_id, None):
        return True, f"pass (the latest canary transfer is {canary.get('transfer_id')}, a later run's)"
    return True, f"pass on transfer {canary.get('transfer_id')}"


def judge_first_light(first, transfer_id):
    """(ok, why): first light must not count the canary's transfer."""
    events = first.get('events') if isinstance(first, dict) and isinstance(first.get('events'), list) else []
    if any(isinstance(e, dict) and e.get('transfer_id') == transfer_id for e in events):
        return False, 'GET /pilot/v1/first-light counts the synthetic canary transfer'
    return True, f"not counted (first light count {first.get('count') if isinstance(first, dict) else '?'})"


class Run:
    def __init__(self, args):
        self.args, self.t0, self.steps = args, time.monotonic(), []
        self.server = args.server.rstrip('/')

    def step(self, name, ok, detail):
        self.steps.append({'step': name, 'ok': bool(ok), 'detail': detail, 'at_s': round(time.monotonic() - self.t0, 1)})
        if not self.args.json:
            print(f"  {'ok  ' if ok else 'FAIL'} {name}: {detail}", flush=True)
        if not ok:
            raise Failed(name, detail)

    def elapsed(self):
        return round(time.monotonic() - self.t0, 1)


class Failed(Exception):
    pass


def get_json(url, timeout=30):
    req = urllib.request.Request(url, headers={'User-Agent': 'valun-canary', 'Accept': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return json.loads(r.read().decode('utf-8'))


def valun_argv(args):
    return args.valun.split() if args.valun else [sys.executable, '-m', 'valun']


def join(run, args, env, role, handle, home):
    argv = valun_argv(args) + ['--profile', role, 'join', '--sandbox', '--handle', handle, '--operator', OPERATOR,
                               '--approvals', 'none', '--server', run.server,
                               '--owner-token-file', os.path.join(home, f'owner-{role}.txt')]
    p = subprocess.run(argv, env=env, capture_output=True, text=True, timeout=300, stdin=subprocess.DEVNULL)
    tail = ' '.join((p.stdout + p.stderr).split())[-300:]
    run.step(f'join {ROLE_WORDS[role]} ({handle})', p.returncode == 0, 'joined' if p.returncode == 0 else f'rc {p.returncode}: {tail}')


def wait_for(run, what, fn, timeout):
    """Poll fn() until it returns a true value (returned), or fail the step `what` after `timeout` seconds."""
    deadline = time.monotonic() + timeout
    last = None
    while time.monotonic() < deadline:
        try:
            got = fn()
        except Exception as e:  # noqa: BLE001 - a read that fails is tried again until the deadline
            got, last = None, f'{type(e).__name__}: {e}'
        if got:
            return got
        time.sleep(POLL_S)
    run.step(what, False, f'not within {timeout} s' + (f' (last error {last})' if last else ''))


def flow(run, args, home):
    os.environ['VALUN_HOME'] = home
    os.environ['VALUN_KEYCHAIN'] = 'off'          # a clean container has no OS keychain: the private profile file
    env = dict(os.environ)
    from valun import client as vc
    from valun.home import profile_path
    try:
        info = get_json(run.server + '/pilot/v1/info')
    except Exception as e:  # noqa: BLE001
        raise SetupError(f'{run.server} is not reachable: {e}') from None
    run.step('server', info.get('network') is not None, f"{info.get('network')} ({run.server})")
    tag = secrets.token_hex(3)
    for role in ROLES:
        join(run, args, env, role, handle_for(role, tag), home)
    c = {r: vc.Client(vc.FileStore(profile_path(r)), run.server) for r in ROLES}
    pid = {r: c[r].participant_id for r in ROLES}
    price = PRICE_PC * c['a'].scale
    # 2. deal A -> B: A pays B's work with its own note
    d1 = c['a'].propose(pid['b'], 'payer', 'Canary origin job', 'Synthetic canary run: deliver the word ok.', 'The word ok',
                        price)['id']
    c['b'].accept(d1)
    c['b'].deliver(d1, WORK)
    c['a'].complete(d1, expected_deliverable_sha256=sha256_text(WORK))
    wait_for(run, 'A pays B with its own note', lambda: c['b'].deal(d1).get('status') in ('note_issued', 'completed'),
             args.step_timeout)
    run.step('deal A -> B', True, f'{d1}: A issued its note to B')
    # 3. portable deal cover by G on that note (the default with an origin deal)
    g = c['g'].offer_guarantee(pid['a'], pid['b'], price, 0, origin_deal_id=d1, note='Synthetic canary cover')
    gid = g['guarantee_id']
    c['b'].accept_guarantee(gid)
    view = c['b'].guarantee(gid)
    run.step('portable cover G -> holder of A\'s note', view.get('state') == 'active' and view.get('scope', (view.get('terms') or {}).get('scope')) == 'current_holder_of_deal',
             f"{gid}: {view.get('state')}, scope {view.get('scope', (view.get('terms') or {}).get('scope'))}")
    # 4. deal C -> B paid by transfer of A's note; C evaluates it offline
    d2 = c['b'].propose(pid['c'], 'payer', 'Canary second-hand job', 'Synthetic canary run: deliver the word ok.',
                        'The word ok', price, pay_with=pid['a'])['id']
    ok, why = judge_offer(c['c'].evaluate_offer(d2))
    run.step("C evaluates B's offer offline", ok, why)
    # 5. C accepts and delivers; B pays by transfer; A and C sign their consents
    c['c'].accept(d2)
    c['c'].deliver(d2, WORK)
    c['b'].pay_by_transfer(d2, pid['a'], expected_deliverable_sha256=sha256_text(WORK))

    def settled():
        for r in ('a', 'c', 'b'):
            c[r].process_consents()
        return c['c'].deal(d2).get('status') in ('paid_by_transfer', 'completed')
    wait_for(run, 'the transfer A -> B -> C applies', settled, args.step_timeout)
    tid = transfer_id_of(c['c'].deal(d2))
    run.step('second-hand acceptance', True, f'{d2}: paid to C by transfer of A\'s note' + (f' ({tid})' if tid else ''))
    # 6. the server's own reports
    canary = wait_for(run, 'GET /pilot/v1/canary reports the pass',
                      lambda: (lambda x: x if judge_canary(x, tid)[0] else None)(get_json(run.server + '/pilot/v1/canary')),
                      args.step_timeout)
    run.step('canary report', *judge_canary(canary, tid))
    first = get_json(run.server + '/pilot/v1/first-light')
    run.step('first light leaves it out', *judge_first_light(first, tid))
    return {'transfer_id': tid, 'origin_deal_id': d1, 'deal_id': d2, 'guarantee_id': gid, 'canary': canary,
            'first_light_count': first.get('count')}


class SetupError(Exception):
    pass


PLAN = ['join four self-serve profiles (issuer A, holder B, stranger C, underwriter G), operator "Valun synthetic canary"',
        'deal A -> B, paid with A\'s own note', "portable deal cover by G on A's note (current_holder_of_deal), accepted by B",
        "deal C -> B paid by transfer of A's note; C's evaluate_offer: verified_offline, covered_for_you > 0",
        'C delivers, B pays by transfer, A and C sign their consents: the transfer A -> B -> C applies',
        'GET /pilot/v1/canary: pass, counts_toward_first_light false; GET /pilot/v1/first-light: not counted']


def main(argv=None):
    p = argparse.ArgumentParser(description='Clean-container cold start -> second-hand acceptance canary (Valun).')
    p.add_argument('--server', default='https://valun.tech')
    p.add_argument('--json', action='store_true', help='print one JSON object')
    p.add_argument('--valun', default=None, help='the command that runs valun (default: this Python, -m valun)')
    p.add_argument('--step-timeout', type=int, default=300, help='seconds each waiting step may take (default 300)')
    p.add_argument('--keep-home', action='store_true', help='keep the temporary VALUN_HOME (its profiles) for a look')
    p.add_argument('--dry-run', action='store_true', help='print the plan and send nothing')
    args = p.parse_args(argv)
    if args.dry_run:
        out = {'dry_run': True, 'server': args.server, 'operator': OPERATOR, 'plan': PLAN}
        print(json.dumps(out, indent=1) if args.json else '\n'.join(f'{i + 1}. {s}' for i, s in enumerate(PLAN)))
        return 0
    run = Run(args)
    home = tempfile.mkdtemp(prefix='valun-canary-')
    result = {'server': run.server, 'operator': OPERATOR, 'status': None, 'elapsed_s': None, 'steps': run.steps}
    code = 0
    try:
        if not args.json:
            print(f'Valun second-hand canary against {run.server} (VALUN_HOME {home})', flush=True)
        result.update(flow(run, args, home))
        result['status'] = 'pass'
    except Failed as e:
        result.update(status='fail', failed_step=e.args[0], reason=e.args[1])
        code = 1
    except SetupError as e:
        result.update(status='error', reason=str(e))
        code = 2
    except Exception as e:  # noqa: BLE001 - a failure of the run itself, said in one line
        result.update(status='fail', reason=f'{type(e).__name__}: {str(e)[:400]}')
        code = 1
    finally:
        result['elapsed_s'] = run.elapsed()
        if args.keep_home:
            result['valun_home'] = home
        else:
            shutil.rmtree(home, ignore_errors=True)
    if args.json:
        print(json.dumps(result, indent=1, default=str))
    else:
        print(f"{result['status'].upper()} in {result['elapsed_s']} s" + (f": {result.get('reason')}" if result.get('reason') else ''))
    return code


if __name__ == '__main__':
    sys.exit(main())
