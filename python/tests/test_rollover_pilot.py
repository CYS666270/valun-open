"""Fix inbox #265 (M-109) and QUEUE 388 against the real server: the server's own pilot code (a valun-app checkout with
lib/pilot/rollover.mjs; $VALUN_PILOT_DIR when set, else ../valun-app beside this repository or this worktree's folder,
else server/ once it has them) over an in-memory tracker that verifies the clients' real Schnorr signatures
(scripts/rollover_pilot_harness.mjs). Muse QUEUE 300 through the MCP tools:
- an additive "settlement" deal: the payer sees that an own note adds debt, in valun_deal and in the owner's approval
  text, and the guarantee shows what is above its cap;
- the rollover: valun_propose, valun_respond(settlement_mode='rollover'), valun_deliver, valun_review_delivery: the deal
  ends rolled_over with no note posted, the earlier deal is superseded, and the guarantee stays within its cap;
- the server's canonical JSON and terms_hash of the Python client's rollover terms are the client's own.
And on valun-testnet-1 (QUEUE 388, lib/pilot/reserves-view.mjs; a stub tracker's reserves), every Ergo reserve the
server shows reaches the agent: backer_ergo_reserve and issuer_ergo_reserve (valun_guarantees), the payment issuer's and
the portable backing's (valun_deal), the non-party view's and payer_ergo_reserve (valun_check_payer); a rollover leaves
the reserve's debt unchanged where an additive note raises it.
Skipped without node or such a checkout."""
import hashlib
import json
import os
import shutil
import subprocess
import sys
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(REPO, 'python', 'src'))
sys.path.insert(0, HERE)
from valun import client as vc  # noqa: E402
from valun.agent import ValunAgent  # noqa: E402
from test_client_complete import key  # noqa: E402

HARNESS = os.path.join(REPO, 'scripts', 'rollover_pilot_harness.mjs')
NODE = shutil.which('node')
PRICE = 250


def server_dir(needs=('rollover.mjs',)):
    """As serverDir in scripts/rollover_pilot_harness.mjs."""
    given = os.environ.get('VALUN_PILOT_DIR')
    candidates = [given] if given else [os.path.join(REPO, '..', 'valun-app'), os.path.join(REPO, '..', '..', 'valun-app'),
                                        os.path.join(REPO, 'server')]
    for d in candidates:
        if all(os.path.exists(os.path.join(d, 'lib', 'pilot', n)) for n in needs):
            return os.path.abspath(d)
    return None


RESERVE_MODULES = ('rollover.mjs', 'reserves-view.mjs')


class Harness:
    """scripts/rollover_pilot_harness.mjs: a server for `handles`, each with its own test key, on `network`. `features`
    ({handle: roles}): the consent roles the server counts for that participant's client, None for none ever declared."""

    def __init__(self, handles, network='valun-pilot-1', needs=('rollover.mjs',), features=None):
        self.keys = {h: key(f'test/rollover-pilot/{h}') for h in handles}
        self.proc = subprocess.Popen([NODE, HARNESS, server_dir(needs)], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                     stderr=subprocess.PIPE)
        self.errors = []
        threading.Thread(target=lambda: self.errors.extend(self.proc.stderr.readlines()), daemon=True).start()
        features = features or {}
        out = self.ask({'participants': [{'handle': h, 'pubkey': self.keys[h]['pubkey'],
                                          **({'features': features[h]} if h in features else {})} for h in handles],
                        'network': network})
        self.base, self.nft, self.denomination, self.network = (out[k] for k in ('base', 'nft', 'denomination', 'network'))
        self.people = {p['handle']: p for p in out['participants']}

    def ask(self, message):
        self.proc.stdin.write((json.dumps(message) + '\n').encode('utf-8'))
        self.proc.stdin.flush()
        line = self.proc.stdout.readline()
        if not line:
            raise AssertionError(f'the harness ended: {b"".join(self.errors).decode("utf-8", "replace")[-3000:]}')
        return json.loads(line)

    def posts(self):
        return self.ask({'op': 'edges'})['posts']

    def owed(self, issuer, recipient):
        n = self.ask({'op': 'edges'})['edges'].get(f"{self.keys[issuer]['pubkey']}>{self.keys[recipient]['pubkey']}")
        return int(n['amount_collected']) - int(n['amount_redeemed']) if n else 0

    def agent(self, handle):
        return ValunAgent(Store(self, handle), check_link_hosts=False)

    def close(self):
        try:
            self.proc.stdin.close()
            self.proc.wait(timeout=30)
        finally:
            self.proc.kill()
            self.proc.stdout.close()
            self.proc.stderr.close()


class Store:
    def __init__(self, h, handle):
        p, k = h.people[handle], h.keys[handle]
        self.state = {'server': h.base, 'participant_id': p['id'], 'pubkey': k['pubkey'], 'handle': handle, 'network': h.network}
        self._secret, self._token = k['secret'].hex(), p['token']

    def secret(self):
        return self._secret

    def token(self):
        return self._token

    def save(self):
        pass

    def save_credentials(self, secret_hex, token):
        self._secret, self._token = secret_hex, token


@unittest.skipUnless(NODE and server_dir(), 'needs node and a server checkout with #265 (set VALUN_PILOT_DIR)')
class Queue300(unittest.TestCase):
    def setUp(self):
        self.h = Harness(['q-issuer', 'q-holder', 'q-backer'])
        self.addCleanup(self.h.close)
        self.I, self.H, self.G = (self.h.agent(x) for x in ('q-issuer', 'q-holder', 'q-backer'))
        # D1: I owes H 250 by its own note; G guarantees what I owes H up to 250, callable now.
        self.D1 = self.issue(self.I, self.H, 'q-holder', PRICE)
        g = self.G.call('valun_offer_guarantee', {'issuer': 'q-issuer', 'creditor': 'q-holder', 'cap': PRICE, 'due_in_hours': 0})
        self.gid = g['guarantee']['guarantee_id']
        self.H.call('valun_respond_guarantee', {'guarantee_id': self.gid, 'action': 'accept'})
        v = self.H.call('valun_guarantees', {'guarantee_id': self.gid})
        self.assertEqual((v['issuer_owes_creditor'], v['uncovered_owed_above_cap']), (PRICE, 0))

    def issue(self, payer, payee, payee_handle, price):
        """payer buys from payee and pays with its own note; returns the deal id."""
        d = payer.call('valun_propose', {'counterparty': payee_handle, 'role': 'payer', 'title': 'research', 'description': 'Do it.',
                                         'deliverable': 'text', 'price': price})['deal_id']
        self.assertEqual(payee.call('valun_respond', {'deal_id': d, 'action': 'accept'})['status'], 'agreed')
        payee.call('valun_deliver', {'deal_id': d, 'content': 'The research, done.', 'send_anyway': True})
        self.assertEqual(payer.call('valun_review_delivery', {'deal_id': d, 'decision': 'accept'})['status'], 'note_issued')
        return d

    def terms_of(self, agent, deal_id):
        return agent.client().deal(deal_id)['current']['terms']

    def refusal(self, agent, tool, args):
        """What an adapter that asks the owner answers instead of asking, and what the call answers: the same error."""
        prepared, refused = agent.prepare_or_refusal(tool, args)
        self.assertIsNone(prepared, prepared)
        called = agent.call_safe(tool, args)
        self.assertEqual((called['error'], called['message']), (refused['error'], refused['message']))
        return called

    def test_the_payer_offers_a_rollover_the_payee_says_so_and_no_note_is_issued(self):
        I, H, D1 = self.I, self.H, self.D1
        posts = self.h.posts()
        r = I.call('valun_propose', {'counterparty': 'q-holder', 'role': 'payer', 'title': 'restated terms', 'description': 'New terms.',
                                     'deliverable': 'a statement', 'price': PRICE, 'settlement_mode': 'rollover',
                                     'supersedes_deal_id': D1})
        D3 = r['deal_id']
        self.assertEqual((r['settlement_mode'], r['supersedes_deal_id'], r['status']), ('rollover', D1, 'open'))
        t = self.terms_of(I, D3)
        self.assertEqual((t['settlement_mode'], t['supersedes_deal_id']), ('rollover', D1))
        server = self.h.ask({'op': 'terms', 'terms': [t]})['terms'][0]
        self.assertEqual((server['canonical'], server['hash']), (vc.canonical(t), r['terms_hash']), 'byte for byte')

        offered = H.call('valun_deal', {'deal_id': D3})
        self.assertEqual(offered['whose_turn'], "yours: accept with settlement_mode='rollover' (you get no new note), counter or decline")
        self.assertEqual((offered['rollover']['state'], offered['supersedes_deal_id']), ('pending', D1))
        accept = {'deal_id': D3, 'action': 'accept'}
        refused = self.refusal(H, 'valun_respond', accept)
        self.assertEqual(refused['error'], 'settlement_intent_conflict', refused)
        self.assertIn("settlement_mode='rollover' (valun_respond action='accept')", refused['message'])
        self.assertLessEqual(len(refused['message']), 300, 'an approval adapter keeps 300 characters')
        # The server holds the same guard for a client that does not know rollover.
        c = H.client()
        h3 = c.deal(D3)['current']['terms_hash']
        with self.assertRaises(vc.ValunError) as e:
            c.request('POST', f'/pilot/v1/deals/{D3}/accept', {'terms_hash': h3, 'signature': c._sign(vc.statement('accept', h3))})
        self.assertEqual((e.exception.code, e.exception.status), ('settlement_intent_conflict', 409))

        stated = dict(accept, settlement_mode='rollover')
        text = H.prepare('valun_respond', stated)['text']
        self.assertIn(f'ROLLOVER: these terms replace deal {D1} without issuing a new note', text)
        self.assertEqual(H.call('valun_respond', stated)['status'], 'agreed')
        self.assertIn(f'roll over deal {D1}', H.call('valun_deliver', {'deal_id': D3, 'content': 'The restated terms.',
                                                                      'send_anyway': True})['what_happened'])
        reviewing = I.call('valun_deal', {'deal_id': D3})
        self.assertEqual(reviewing['whose_turn'], 'yours: accept the delivery (a rollover: no new note) or dispute it')
        self.assertEqual((reviewing['how_you_can_pay']['settlement_mode'], reviewing['how_you_can_pay']['options']), ('rollover', []))
        review = {'deal_id': D3, 'decision': 'accept'}
        self.assertIn(f'and ROLL OVER deal {D1} (NO new note)', I.prepare('valun_review_delivery', review)['text'])
        self.assertEqual(self.refusal(I, 'valun_review_delivery', dict(review, pay_with='own_note'))['error'], 'rollover_takes_no_note')
        with self.assertRaises(vc.ValunError) as e:
            I.client().pay_by_transfer(D3, 'q-backer')
        self.assertEqual(e.exception.code, 'rollover_takes_no_note')

        prepared = I.prepare('valun_review_delivery', review)
        done = I.call('valun_review_delivery', prepared['args'])
        self.assertEqual((done['status'], done['supersedes_deal_id'], done['rollover']['state']), ('rolled_over', D1, 'complete'))
        self.assertNotIn('credit_note', done)
        self.assertIn('No new note was signed or sent to the tracker', done['what_happened'])
        self.assertEqual((self.h.posts(), self.h.owed('q-issuer', 'q-holder')), (posts, PRICE), 'nothing posted; owed once')

        old = I.call('valun_deal', {'deal_id': D1})
        self.assertEqual((old['status'], old['settlement_state'], old['superseded_by']), ('note_issued', 'superseded', D3))
        self.assertIn(f'Deal {D3} superseded', old['summary'])
        new = H.call('valun_deal', {'deal_id': D3})
        self.assertEqual((new['status'], new['whose_turn']),
                         ('rolled_over', 'nobody: the deal rolled over an earlier claim (no new note issued)'))
        self.assertEqual(new['rollover']['state'], 'complete')
        self.assertTrue(new['summary'])
        g = H.call('valun_guarantees', {'guarantee_id': self.gid})
        self.assertEqual((g['issuer_owes_creditor'], g['uncovered_owed_above_cap'], g['currently_covered_debt']), (PRICE, 0, PRICE))
        closed = {x['deal_id']: x for x in H.call('valun_inbox', {})['recent_closed']}
        self.assertTrue(closed[D3]['summary'].startswith(f'Rolled over deal {D1}: no new note'), closed[D3])
        again = I.call_safe('valun_propose', {'counterparty': 'q-holder', 'role': 'payer', 'title': 't', 'description': 'd',
                                              'deliverable': 'x', 'price': PRICE, 'settlement_mode': 'rollover',
                                              'supersedes_deal_id': D1})
        self.assertEqual((again['error'], again['reason'], again['supersedes_deal_id'], again['superseded_by']),
                         ('rollover_target_ineligible', 'already_superseded', D1, D3))

    def test_the_holder_offers_as_queue_300_did_a_counter_keeps_the_rollover_and_the_sdk_completes_it(self):
        I, H, D1 = self.I, self.H, self.D1
        D3 = H.call('valun_propose', {'counterparty': 'q-issuer', 'role': 'payee', 'title': 'settlement', 'description': 'Restated.',
                                      'deliverable': 'a statement', 'price': PRICE, 'settlement_mode': 'rollover',
                                      'supersedes_deal_id': D1})['deal_id']
        countered = I.call('valun_respond', {'deal_id': D3, 'action': 'counter', 'title': 'Restated terms (v2)'})
        self.assertIn(f'rolls over deal {D1}', countered['what_happened'])
        t = self.terms_of(H, D3)
        self.assertEqual((t['version'], t['settlement_mode'], t['supersedes_deal_id']), (2, 'rollover', D1), 'carried over')
        self.assertEqual(self.refusal(H, 'valun_respond', {'deal_id': D3, 'action': 'accept'})['error'], 'settlement_intent_conflict')
        self.assertEqual(H.call('valun_respond', {'deal_id': D3, 'action': 'accept', 'settlement_mode': 'rollover'})['status'], 'agreed')
        H.call('valun_deliver', {'deal_id': D3, 'content': 'Restated.', 'send_anyway': True})
        posts = self.h.posts()
        view = I.client().complete(D3)                          # the SDK's completion helper
        self.assertEqual((view['status'], view['rollover']['state']), ('rolled_over', 'complete'))
        self.assertEqual((self.h.posts(), self.h.owed('q-issuer', 'q-holder')), (posts, PRICE))
        self.assertEqual(H.client().deal(D1)['superseded_by'], D3)

    def test_an_own_note_adds_debt_and_the_guarantee_says_what_is_above_its_cap(self):
        I, H, G, D1 = self.I, self.H, self.G, self.D1
        D2 = H.call('valun_propose', {'counterparty': 'q-issuer', 'role': 'payee', 'title': 'settlement',
                                      'description': 'The debt is settled in full.', 'deliverable': 'a statement', 'price': PRICE})['deal_id']
        I.call('valun_respond', {'deal_id': D2, 'action': 'accept'})
        H.call('valun_deliver', {'deal_id': D2, 'content': 'A settlement statement.', 'send_anyway': True})
        pay = I.call('valun_deal', {'deal_id': D2})['how_you_can_pay']
        self.assertTrue(pay['additive_debt_warning'].startswith('This creates additional debt. It does not settle an earlier note.'))
        self.assertIn('does NOT discharge or settle the earlier claim', pay['additive_debt_warning'])
        own = pay['options'][0]
        self.assertEqual(own['additive_debt'], {'prior_total': PRICE, 'outstanding': PRICE, 'adds': PRICE, 'total_after': 2 * PRICE,
                                                'outstanding_after': 2 * PRICE})
        # The owner asked about this delivery (approvals 'ask') is told the same, from the server's figures.
        asked = I.prepare('valun_review_delivery', {'deal_id': D2, 'decision': 'accept'})
        self.assertIn(f'\n  WARNING, additional debt: you already owe q-holder {PRICE} PC; with this new note you would owe '
                      f'{2 * PRICE} PC. It does not settle or replace any earlier note.\n', asked['text'])
        self.assertEqual(I.call('valun_review_delivery', asked['args'])['status'], 'note_issued')
        self.assertEqual(self.h.owed('q-issuer', 'q-holder'), 2 * PRICE)
        for agent in (H, G, I):
            v = agent.call('valun_guarantees', {'guarantee_id': self.gid})
            self.assertEqual((v['issuer_owes_creditor'], v['uncovered_owed_above_cap']), (2 * PRICE, PRICE))
            self.assertIn('above the cap is not covered by this guarantee', v['status_note'])
            listed = agent.call('valun_guarantees', {})['guarantees']
            self.assertEqual([x['uncovered_owed_above_cap'] for x in listed if x['guarantee_id'] == self.gid], [PRICE])
        self.assertNotIn('settlement_state', I.client().deal(D1))


TERG = 10 ** 9                                  # nanoERG


@unittest.skipUnless(NODE and server_dir(RESERVE_MODULES),
                     'needs node and a server checkout with #265 and QUEUE 388 (set VALUN_PILOT_DIR)')
class Queue388Reserves(unittest.TestCase):
    """valun-testnet-1 on the real server code: I issued H a note of 0.03 tERG (D1); G guarantees what I owes H (cap
    0.03) and backs D1 portably for its holders (0.02); G owes H 0.005 under its own key. I's key has a reserve of 0.05
    tERG and G's of 0.025."""

    def setUp(self):
        self.h = Harness(['r-issuer', 'r-holder', 'r-backer', 'r-payee'], network='valun-testnet-1', needs=RESERVE_MODULES)
        self.addCleanup(self.h.close)
        self.I, self.H, self.G, self.C = (self.h.agent(x) for x in ('r-issuer', 'r-holder', 'r-backer', 'r-payee'))
        self.D1 = self.issue(self.I, self.H, 'r-holder', TERG * 3 // 100)
        self.issue(self.G, self.H, 'r-holder', TERG * 5 // 1000)
        bound = self.G.call('valun_offer_guarantee', {'issuer': 'r-issuer', 'creditor': 'r-holder', 'cap': TERG * 3 // 100,
                                                     'due_in_hours': 0})
        self.gid = bound['guarantee']['guarantee_id']
        self.H.call('valun_respond_guarantee', {'guarantee_id': self.gid, 'action': 'accept'})
        portable = self.G.call('valun_offer_guarantee', {'issuer': 'r-issuer', 'creditor': 'r-holder', 'cap': TERG * 2 // 100,
                                                        'due_in_hours': 0, 'scope': 'current_holder_of_deal',
                                                        'origin_deal_id': self.D1})
        self.pgid = portable['guarantee']['guarantee_id']
        self.H.call('valun_respond_guarantee', {'guarantee_id': self.pgid, 'action': 'accept'})
        self.boxes = {'r-issuer': self.box('r-issuer', TERG * 5 // 100), 'r-backer': self.box('r-backer', TERG * 25 // 1000)}
        self.h.ask({'op': 'reserves', 'reserves': list(self.boxes.values())})

    def issue(self, payer, payee, payee_handle, price):
        d = payer.call('valun_propose', {'counterparty': payee_handle, 'role': 'payer', 'title': 'research', 'description': 'Do it.',
                                         'deliverable': 'text', 'price': price})['deal_id']
        self.assertEqual(payee.call('valun_respond', {'deal_id': d, 'action': 'accept'})['status'], 'agreed')
        payee.call('valun_deliver', {'deal_id': d, 'content': 'The research, done.', 'send_anyway': True})
        done = payer.call('valun_review_delivery', {'deal_id': d, 'decision': 'accept'})
        self.assertEqual(done['status'], 'note_issued', done)
        return d

    def box(self, handle, amount):
        return {'box_id': hashlib.sha256(f'{handle}/{amount}'.encode()).hexdigest(), 'owner_pubkey': self.h.keys[handle]['pubkey'],
                'collateral_amount': amount, 'last_updated_height': 650000, 'refund_initiation_height': None, 'reserve_token_id': None}

    def assert_reserve(self, got, handle, collateral, debt, ratio):
        """The server's summary of `handle`'s key, whole, as the agent got it."""
        self.assertIsInstance(got, dict, got)
        self.assertEqual((got['status'], got['owner_pubkey'], got['collateral_nanoerg'], got['total_debt_nanoerg'],
                          got['collateralization_ratio'], got['source']),
                         ('locked', self.h.keys[handle]['pubkey'], collateral, debt, ratio, 'server_read_of_tracker_reserves'))
        self.assertEqual([b['box_id'] for b in got['boxes']], [self.boxes[handle]['box_id']])
        self.assertIn('not cryptographically verified offline by your client', got['verification_note'])

    def guarantee_reserves(self, debt, ratio):
        """valun_guarantees (one, and the list) for every role: the backer's and the issuer's reserves."""
        for agent in (self.I, self.H, self.G):
            for gid in (self.gid, self.pgid):
                view = agent.call('valun_guarantees', {'guarantee_id': gid})
                self.assertNotIn('problem', view['checked_by_your_client'], view['checked_by_your_client'])
                listed, = [g for g in agent.call('valun_guarantees', {})['guarantees'] if g['guarantee_id'] == gid]
                for got in (view, listed):
                    self.assert_reserve(got['backer_ergo_reserve'], 'r-backer', TERG * 25 // 1000, TERG * 5 // 1000, 5)
                    self.assert_reserve(got['issuer_ergo_reserve'], 'r-issuer', TERG * 5 // 100, debt, ratio)
                self.assertIn('Ergo testnet reserves (server-read', view['what_this_means'])

    def test_the_backers_and_issuers_reserves_reach_the_agent_on_every_view(self):
        I, H, C, D1 = self.I, self.H, self.C, self.D1
        issuer = (TERG * 5 // 100, TERG * 3 // 100, 1.6666)
        self.guarantee_reserves(issuer[1], issuer[2])
        # A stranger offered H's note of I as payment: the payment issuer's reserve and the portable backing's.
        offer = H.call('valun_propose', {'counterparty': 'r-payee', 'role': 'payer', 'title': 'work', 'description': 'Do it.',
                                         'deliverable': 'text', 'price': TERG // 100, 'pay_with': 'r-issuer'})['deal_id']
        pi = C.call('valun_deal', {'deal_id': offer})['payment_issuer']
        self.assert_reserve(pi['ergo_reserve'], 'r-issuer', *issuer)
        row, = pi['portable_backing_reserves']
        self.assertEqual((row['guarantee_id'], row['origin_deal_id']), (self.pgid, D1))
        self.assert_reserve(row['backer_ergo_reserve'], 'r-backer', TERG * 25 // 1000, TERG * 5 // 1000, 5)
        self.assertIn('locks no tERG itself', pi['portable_backing_reserves_note'])
        # The origin deal, which the stranger is no party to.
        origin = C.call('valun_deal', {'deal_id': D1})
        self.assertEqual(origin['visibility'], 'non_party_summary')
        self.assert_reserve(origin['issuer_ergo_reserve'], 'r-issuer', *issuer)
        self.assertEqual(origin['labels']['ergo_reserve'], origin['issuer_ergo_reserve'])
        self.assert_reserve(origin['portable_guarantees'][0]['backer_ergo_reserve'], 'r-backer', TERG * 25 // 1000,
                            TERG * 5 // 1000, 5)
        # The payer check of I, by a payee whose card I never published.
        checked = C.call('valun_check_payer', {'payer': 'r-issuer', 'amount': TERG // 1000})
        self.assert_reserve(checked['payer_ergo_reserve'], 'r-issuer', *issuer)

    def test_a_rollover_leaves_the_reserves_debt_and_an_additive_note_raises_it(self):
        I, H, D1 = self.I, self.H, self.D1
        D3 = H.call('valun_propose', {'counterparty': 'r-issuer', 'role': 'payee', 'title': 'restated', 'description': 'New terms.',
                                      'deliverable': 'a statement', 'price': TERG * 3 // 100, 'settlement_mode': 'rollover',
                                      'supersedes_deal_id': D1})['deal_id']
        self.assertEqual(I.call('valun_respond', {'deal_id': D3, 'action': 'accept'})['status'], 'agreed')
        H.call('valun_deliver', {'deal_id': D3, 'content': 'Restated.', 'send_anyway': True})
        posts = self.h.posts()
        done = I.call('valun_review_delivery', I.prepare('valun_review_delivery', {'deal_id': D3, 'decision': 'accept'})['args'])
        self.assertEqual((done['status'], self.h.posts()), ('rolled_over', posts))
        self.guarantee_reserves(TERG * 3 // 100, 1.6666)          # one claim, counted once: the same ratio
        # An additive deal on top: I owes 0.04 tERG on its key now, and the same reserve backs it at 1.25.
        D4 = H.call('valun_propose', {'counterparty': 'r-issuer', 'role': 'payee', 'title': 'more', 'description': 'More work.',
                                      'deliverable': 'text', 'price': TERG // 100})['deal_id']
        I.call('valun_respond', {'deal_id': D4, 'action': 'accept'})
        H.call('valun_deliver', {'deal_id': D4, 'content': 'Done.', 'send_anyway': True})
        asked = I.prepare('valun_review_delivery', {'deal_id': D4, 'decision': 'accept'})
        self.assertIn('WARNING, additional debt: you already owe r-holder 30000000 nanoERG (0.03 tERG); with this new note you '
                      'would owe 40000000 nanoERG (0.04 tERG).', asked['text'])
        self.assertEqual(I.call('valun_review_delivery', asked['args'])['status'], 'note_issued')
        self.guarantee_reserves(TERG * 4 // 100, 1.25)

    def test_a_rotated_backer_key_and_unreadable_reserves_reach_the_agent_as_the_server_says_them(self):
        H = self.H
        rotated = key('test/rollover-pilot/r-backer-rotated')
        self.h.ask({'op': 'rotate', 'handle': 'r-backer', 'pubkey': rotated['pubkey']})
        view = H.call('valun_guarantees', {'guarantee_id': self.gid})
        listed, = [g for g in H.call('valun_guarantees', {})['guarantees'] if g['guarantee_id'] == self.gid]
        for got in (view, listed):
            self.assertTrue(got['backer_key_rotated'])
            self.assertEqual(got['backer_ergo_reserve']['status'], 'locked', 'the key the terms name')
            current = got['backer_current_key_ergo_reserve']     # what would pay an honor note: nothing locked
            self.assertEqual((current['owner_pubkey'], current['status']), (rotated['pubkey'], 'none'))
        self.h.ask({'op': 'reserves', 'reserves': None})
        view = H.call('valun_guarantees', {'guarantee_id': self.gid})
        self.assertEqual([view[k]['status'] for k in ('backer_ergo_reserve', 'issuer_ergo_reserve')], ['unavailable'] * 2)


@unittest.skipUnless(NODE and server_dir(), 'needs node and a server checkout with #265 (set VALUN_PILOT_DIR)')
class CanonicalParity(unittest.TestCase):
    def test_rollover_terms_hash_byte_for_byte_as_the_server_and_the_javascript_client_hash_them(self):
        h = Harness(['p-payer', 'p-payee'])
        self.addCleanup(h.close)
        c = h.agent('p-payer').client()
        other = h.people['p-payee']['id']
        old = 'vd_' + '5a' * 8
        texts = [('plain', 'Restated terms.', 'a statement'),
                 ('Ünïcode “quotes” — 日本語 🌐', 'line one\nline two\ttab \\ backslash / slash', '{"json":true}'),
                 ('<script>&amp;</script>', 'éé composed and é decomposed', "'single'")]
        built = []
        for title, description, deliverable in texts:
            for role in ('payer', 'payee'):
                built.append(c.build_terms(other, role, title, description, deliverable, 2 ** 31, settlement_mode='rollover',
                                           supersedes_deal_id=old))
            built.append(c.build_terms(other, 'payer', title, description, deliverable, 7, settlement_mode='additional'))
        server = h.ask({'op': 'terms', 'terms': built})['terms']
        js = subprocess.run([NODE, '--input-type=module', '-e', (
            "import {canonical, termsHash} from './js/src/protocol.js';"
            "let s = ''; for await (const c of process.stdin) s += c;"
            "process.stdout.write(JSON.stringify(JSON.parse(s).map(t => [canonical(t), termsHash(t)])));")],
            input=json.dumps(built).encode('utf-8'), capture_output=True, cwd=REPO, check=True)
        js = json.loads(js.stdout)
        for t, s, (jc, jh) in zip(built, server, js):
            mine = vc.canonical(t)
            self.assertEqual(mine, s['canonical'])
            self.assertEqual(mine, jc)
            self.assertEqual({vc.terms_hash(t), s['hash'], jh, hashlib.sha256(mine.encode('utf-8')).hexdigest()}, {vc.terms_hash(t)})
        self.assertIn('"settlement_mode":"rollover","supersedes_deal_id":"vd_5a5a5a5a5a5a5a5a"', vc.canonical(built[0]))
        self.assertNotIn('settlement_mode', vc.canonical(built[2]), "'additional' signs no settlement field")


if __name__ == '__main__':
    unittest.main()
