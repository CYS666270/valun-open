"""The released valun client's agent tools against a local test server (test/ergo-reserve-views.unit.test.mjs).

Reads one JSON object on stdin:
  {src: the client's python/src, server: a loopback URL, network, participant_id, agent_token, secret,
   calls: [[tool, arguments], ...]}
and prints {version, results: [each tool's answer, or {raised: [type, message]}]}.

Run as `python -I this_file`. Only loopback host names resolve here, so no request can leave this machine (a client
without a server set would otherwise use its default, the live network), and the profile lives in memory only.
"""
import json
import socket
import sys

LOOPBACK = ('127.0.0.1', 'localhost', '::1')
_getaddrinfo = socket.getaddrinfo


def loopback_only(host, *args, **kwargs):
    if host not in LOOPBACK:
        raise OSError(f'this probe reaches loopback only, not {host!r}')
    return _getaddrinfo(host, *args, **kwargs)


socket.getaddrinfo = loopback_only

cfg = json.load(sys.stdin)
if not cfg['server'].startswith('http://127.0.0.1:'):
    raise SystemExit('the probe talks to a loopback test server only')
sys.path.insert(0, cfg['src'])

import valun  # noqa: E402
from valun.agent import ValunAgent  # noqa: E402


class MemoryStore:
    def __init__(self, c):
        self.state = {k: c[k] for k in ('server', 'network', 'participant_id', 'agent_token', 'secret')}

    def secret(self):
        return self.state.get('secret')

    def token(self):
        return self.state.get('agent_token')

    def save(self):
        pass

    def save_credentials(self, secret_hex, token):
        self.state['secret'], self.state['agent_token'] = secret_hex, token


agent = ValunAgent(MemoryStore(cfg), server=cfg['server'], check_link_hosts=False, process_consents=False,
                   declare_roles=False)
results = []
for tool, arguments in cfg['calls']:
    try:
        results.append(agent.call(tool, arguments))
    except Exception as e:  # noqa: BLE001 - reported to the test, which fails on it
        results.append({'raised': [type(e).__name__, str(e)]})
sys.stdout.write(json.dumps({'version': valun.__version__, 'results': results}))
