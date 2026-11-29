"""Fix inbox #139 (QUEUE 398, M-046), backer subrogation, against the real server: the server's own pilot code (a
valun-app checkout with lib/pilot/subrogation.mjs: $VALUN_PILOT_DIR when set, else ../valun-app beside this repository
or this worktree's folder) over the in-memory tracker of scripts/rollover_pilot_harness.mjs, which verifies every
signature of a note and all seven of a transfer, on valun-testnet-1 (nanoERG). Every profile has the consent policy
`valun join` writes (agent.INVITE_CONSENT_POLICY, its max_PC in nanoERG), so this client declares the consent role
subrogation with set-offs (X-Valun-Features).
- The chain: I owes C 1,000,000 nanoERG by its own note; G guarantees it; C calls and G honors with its own note. The
  server opens the subrogation at once; G's and C's consent runs (this version) and I's (valun 0.8.0, the v0.8.0 tag of
  this repository, run as a child process) sign it, and the tracker moves the 1,000,000 of I's note from C to G: I->C
  falls to 0, I->G rises to 1,000,000, what I owes in all does not change. C's held_for_backers is gone, G's view says
  subrogated_to_backer and recovered_for_backer, C may release, and after sync_edges each party's records prove every
  edge it has on the tracker (audit.mine_report on the tracker's rows: valun audit --mine with no chain to read).
- A valun 0.8.0 holder: it declares no subrogation, so the server opens none, lists it nothing to sign or refuse, and
  its consent run refuses nothing; once its client is this version, its next consent poll opens it, and it is signed.
Skipped without node, such a checkout, or (for the 0.8.0 client) git and the v0.8.0 tag."""
import io
import json
import os
import shutil
import subprocess
import sys
import tarfile
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(REPO, 'python', 'src'))
sys.path.insert(0, HERE)
from valun import audit  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import novation as nv  # noqa: E402
from valun.agent import INVITE_CONSENT_POLICY  # noqa: E402
from test_rollover_pilot import NODE, Harness, server_dir  # noqa: E402

NEEDS = ('rollover.mjs', 'reserves-view.mjs', 'subrogation.mjs')
TESTNET = 'valun-testnet-1'
H = 1_000_000                                   # nanoERG: what I owes C, what G guarantees and honors
POLICY = dict(INVITE_CONSENT_POLICY, max_PC=INVITE_CONSENT_POLICY['max_PC'] * vc.network_of(TESTNET)['scale'])
GIT = shutil.which('git')

# A released client (valun 0.8.0) run as a child process: one consent run of the profile it is given on stdin
# ({src, server, state, secret, token}); it answers {version, report, state}.
OLD_RUN = r'''
import json, sys
req = json.loads(sys.stdin.read())
sys.path.insert(0, req['src'])
from valun import __version__, client as vc
class Store:
    def __init__(self):
        self.state = req['state']
    def secret(self):
        return req['secret']
    def token(self):
        return req['token']
    def save(self):
        pass
    def save_credentials(self, secret_hex, token):
        pass
store = Store()
report = vc.Client(store, server=req['server']).process_consents()
print(json.dumps({'version': __version__, 'report': report, 'state': store.state}))
'''


def released_client(tag='v0.8.0'):
    """The python/src of this repository at `tag`, extracted to a temporary folder (None without git or the tag)."""
    if not GIT:
        return None
    r = subprocess.run([GIT, '-C', REPO, 'archive', '--format=tar', tag, 'python/src/valun'], capture_output=True)
    if r.returncode != 0:
        return None
    root = tempfile.mkdtemp(prefix='valun-080-')
    with tarfile.open(fileobj=io.BytesIO(r.stdout)) as t:
        t.extractall(root, filter='data')
    return root


@unittest.skipUnless(NODE and server_dir(NEEDS), 'needs node and a server checkout with fix inbox #139 (set VALUN_PILOT_DIR)')
class Subrogation139(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.old = released_client()
        cls.old_src = os.path.join(cls.old, 'python', 'src') if cls.old else None

    @classmethod
    def tearDownClass(cls):
        if cls.old:
            shutil.rmtree(cls.old, ignore_errors=True)

    def setUp(self):
        self.h = Harness(['s-issuer', 's-holder', 's-backer'], network=TESTNET, needs=NEEDS)
        self.addCleanup(self.h.close)
        self.I, self.C, self.G = (self.h.agent(x) for x in ('s-issuer', 's-holder', 's-backer'))
        for a in (self.I, self.C, self.G):
            a.store.state['consent_policy'] = dict(POLICY)

    # ----- helpers -----
    def key(self, handle):
        return self.h.keys[handle]['pubkey']

    def edge(self, issuer, recipient):
        n = self.h.ask({'op': 'edges'})['edges'].get(f'{self.key(issuer)}>{self.key(recipient)}')
        return int(n['amount_collected']) if n else None

    def issue(self, payer, payee, payee_handle, price):
        d = payer.call('valun_propose', {'counterparty': payee_handle, 'role': 'payer', 'title': 'research', 'description': 'Do it.',
                                         'deliverable': 'text', 'price': price})['deal_id']
        self.assertEqual(payee.call('valun_respond', {'deal_id': d, 'action': 'accept'})['status'], 'agreed')
        payee.call('valun_deliver', {'deal_id': d, 'content': 'The research, done.', 'send_anyway': True})
        self.assertEqual(payer.call('valun_review_delivery', {'deal_id': d, 'decision': 'accept'})['status'], 'note_issued')
        return d

    def guarantee_honored(self):
        """I owes C H by its own note; G guarantees it (cap H, due now); C calls, G honors. The guarantee id."""
        self.issue(self.I, self.C, 's-holder', H)
        g = self.G.call('valun_offer_guarantee', {'issuer': 's-issuer', 'creditor': 's-holder', 'cap': H, 'due_in_hours': 0})
        gid = g['guarantee']['guarantee_id']
        self.C.call('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'accept'})
        self.C.call('valun_call_guarantee', {'guarantee_id': gid})
        self.G.call('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'honor'})
        self.assertEqual(self.edge('s-backer', 's-holder'), H, "G's honor note")
        return gid

    def items(self, agent):
        return agent.client().consents()['consents']

    def run_old(self, agent):
        """One consent run of `agent`'s profile by valun 0.8.0; its records written back."""
        if not self.old_src:
            self.skipTest('needs git and the v0.8.0 tag of this repository')
        st = agent.store
        r = subprocess.run([sys.executable, '-I', '-B', '-c', OLD_RUN], capture_output=True, check=True,
                           input=json.dumps({'src': self.old_src, 'server': self.h.base, 'state': st.state,
                                             'secret': st.secret(), 'token': st.token()}).encode('utf-8'))
        out = json.loads(r.stdout)
        self.assertEqual(out['version'], '0.8.0')
        st.state.clear()
        st.state.update(out['state'])
        return out['report']

    def proven(self, agent):
        """valun audit --mine of `agent`'s profile after sync_edges, on the tracker's rows as the anchored ones."""
        c = agent.client()
        c.sync_edges()
        rows = [{'issuer_pubkey': k.split('>')[0], 'recipient_pubkey': k.split('>')[1], 'denomination': 'erg',
                 'total': n['amount_collected']} for k, n in self.h.ask({'op': 'edges'})['edges'].items()]
        notes = c.request('GET', '/pilot/v1/ledger', auth=False).get('notes') or []
        return audit.mine_report(c.state, rows, notes)

    # ----- the tests -----
    def test_the_chain_moves_the_honored_part_of_the_issuers_note_to_the_backer(self):
        I, C, G = self.I, self.C, self.G
        gid = self.guarantee_honored()
        cid = G.client().guarantee(gid)['calls'][0]['call_id']
        before = self.h.ask({'op': 'edges'})['transfers']
        self.assertEqual(C.client().me()['position'].get('held_for_backers'), H)
        self.assertEqual(I.client().request('GET', '/pilot/v1/status')['position'], {'owed_to_backers': H})
        # Opened at the honor: the backer's and the holder's clients declared the role (this version).
        backer, = self.items(G)
        holder, = self.items(C)
        issuer, = self.items(I)
        self.assertEqual({backer['id'], holder['id']}, {issuer['id']})
        self.assertEqual((backer['your_roles'], holder['your_roles'], issuer['your_roles']), (['payee'], ['payer'], ['issuer']))
        self.assertEqual((holder['context']['subrogation']['call_id'], holder['context']['amount'], 'deal' in holder['context']),
                         (cid, H, False))
        for agent, role in ((G, 'payee'), (C, 'payer')):
            r = agent.client().process_consents()
            signed, = r['signed']
            self.assertEqual((signed['role'], signed['amount'], signed['subrogation'], signed['state']),
                             (role, H, {'guarantee_id': gid, 'call_id': cid}, 'collecting'), r)
            rec = agent.client().state['subrogations'][cid]
            self.assertEqual((rec['guarantee_id'], rec['role'], rec['amount'], len(rec['attempts'])), (gid, role, H, 1))
        self.assertEqual(self.h.ask({'op': 'edges'})['transfers'], before, 'nothing applies before the issuer signs')
        # The issuer signs with the released client, as any transfer of its own debt.
        report = self.run_old(I)
        signed, = report['signed']
        self.assertEqual((signed['role'], signed['state'], signed['your_total_owed_change_PC']), ('issuer', 'applied', 0), report)
        self.assertEqual((report['refused'], report['waiting']), ([], []))
        self.assertEqual(self.h.ask({'op': 'edges'})['transfers'], before + 1)
        self.assertEqual((self.edge('s-issuer', 's-holder'), self.edge('s-issuer', 's-backer')), (0, H))
        # What each side sees now.
        gv = G.call('valun_guarantees', {'guarantee_id': gid})
        self.assertEqual((gv['subrogated_to_backer'], gv['recovered_for_backer'], gv['calls'][0]['subrogated_amount'],
                          gv['calls'][0]['subrogation']['state']), (H, H, H, 'done'))
        self.assertEqual(gv['checked_by_your_client'].get('problem'), None)
        self.assertIn('subrogation', gv['what_this_means'])
        cv = C.call('valun_guarantees', {'guarantee_id': gid})
        self.assertIn('release', cv['next_actions'])
        self.assertNotIn('held_for_backers', C.client().me()['position'])
        self.assertEqual(I.client().request('GET', '/pilot/v1/status')['position'], {'owed_to_backers': 0})
        self.assertEqual(C.call('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'release'})['guarantee']['state'], 'released')
        # Nothing more to sign, and the holder's and the backer's records say the call is subrogated.
        for agent in (C, G):
            r = agent.client().process_consents()
            self.assertEqual((r['signed'], r['refused'], r['waiting']), ([], [], []))
            self.assertEqual(agent.client().state['subrogations'][cid]['outcome'], 'applied')
        # valun audit --mine: every edge of each party is proven by its records.
        for agent in (I, C, G):
            m = self.proven(agent)
            self.assertTrue(m['all_proven'], m)
            self.assertTrue(m['edges'])

    def test_a_released_holder_is_asked_nothing_until_its_client_signs_subrogations(self):
        I, C, G = self.I, self.C, self.G
        C.declare_roles = False                       # C's requests declare nothing: the server keeps 0.8.0's roles for it
        gid = self.guarantee_honored()
        self.assertEqual([self.items(x) for x in (G, I)], [[], []], 'nothing is opened while the holder cannot sign it')
        report = self.run_old(C)                      # its header: setoff and issuer, no subrogation
        self.assertEqual((report['signed'], report['refused'], report['waiting']), ([], [], []))
        self.assertEqual([self.items(x) for x in (G, I)], [[], []])
        view = C.call('valun_guarantees', {'guarantee_id': gid})
        self.assertEqual(view['calls'][0]['subrogation']['state'], 'waiting')
        self.assertEqual(view['calls'][0]['subrogation'].get('waiting_for'), 'your_client')
        # C runs this version: its consent poll opens the subrogation, and its run signs it at once.
        C.declare_roles = True
        r = C.client().process_consents()
        signed, = r['signed']
        self.assertEqual((signed['role'], signed['amount']), ('payer', H))
        self.assertEqual(G.client().process_consents()['signed'][0]['role'], 'payee')
        done = I.client().process_consents()['signed'][0]
        self.assertEqual((done['role'], done['state']), ('issuer', 'applied'))
        self.assertEqual((self.edge('s-issuer', 's-holder'), self.edge('s-issuer', 's-backer')), (0, H))


if __name__ == '__main__':
    unittest.main()
