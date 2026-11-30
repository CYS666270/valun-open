"""#272: honored guarantee-call discharge; paired with js/test/honor-discharge.test.js.

--snapshots emits live Python approval/result snapshots for the JS twin. No stored fixtures are changed.
"""
import json
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
sys.path.insert(0, HERE)
from valun import agent as va, basis as vb, client as vc, schemas  # noqa: E402
from test_rollover import (ALICE, ALICE_ID, BOB, BOB_ID, DEAL, DENOM, NFT, OLD, PROPOSE,
                           MemStore, Server, client, delivered_view, offer_view, terms, verified)  # noqa: E402

CALL = 'vgc_' + 'ab' * 8
OTHER_CALL = 'vgc_' + 'cd' * 8
MODE = 'bilateral_discharge'
SETOFF = 'vs_' + '77' * 8


def call_terms(**extra):
    return terms(rollover=False, **{'settlement_mode': MODE, 'supersedes_deal_id': CALL, **extra})


class HonorServer(Server):
    def __init__(self, deal=None):
        super().__init__(deal)
        self.routes = {}

    def request(self, method, path, body=None):
        if method == 'GET' and path == f'/pilot/v1/deals/{DEAL}/credit-note-template':
            self.requests.append((method, path, body))
            timestamp = int(vc.time.time()) * 1000 + 100
            message = vb.note_message(bytes.fromhex(ALICE['pubkey']), bytes.fromhex(BOB['pubkey']), 20,
                                      timestamp, bytes.fromhex(NFT), DENOM)
            result = {'deal_id': DEAL, 'terms_hash': self.deal['current']['terms_hash'],
                      'deliverable_sha256': self.deal['delivery']['sha256'], 'tracker_nft_id': NFT,
                      'denomination': DENOM, 'issuer_pubkey': ALICE['pubkey'], 'recipient_pubkey': BOB['pubkey'],
                      'keys_as_agreed': True, 'prior_total': 0, 'price': 20, 'total': 20,
                      'timestamp': timestamp, 'message_hex': message.hex()}
        elif method == 'POST' and path == f'/pilot/v1/deals/{DEAL}/complete':
            self.requests.append((method, path, body))
            result = dict(self.deal, status='note_issued', settlement_mode=MODE, supersedes_deal_id=CALL,
                          discharge={'original_deal_id': CALL, 'amount': 20, 'state': 'awaiting_setoff'},
                          discharge_setoff={'setoff_id': SETOFF, 'state': 'collecting'},
                          next_actions=['sign_discharge_setoff'],
                          what_happened=f'The two-party set-off {SETOFF} cancels 20 PC once both sign.',
                          credit_note={'state': 'recorded', 'amount': 20, 'tracker_status': 200,
                                       'tracker_note': {'amount_collected': 20, 'confirmation': {'status': 'confirmed'}}})
        else:
            try:
                result = super().request(method, path, body)
            except vc.ValunError as e:
                self.routes[f'{method} {path}'] = {'status': e.status or 400, 'body': {'error': e.code, 'message': str(e)}}
                raise
        self.routes[f'{method} {path}'] = {'status': 200, 'body': result}
        return result


def agent(net):
    store = MemStore()
    a = va.ValunAgent(store, process_consents=False, check_link_hosts=False)
    a.client = lambda require_connection=True: client(net, store)
    return a


def confirmation(result):
    return {k: result[k] for k in ('status', 'what_happened', 'if_agreed', 'settlement_mode',
                                  'supersedes_deal_id', 'discharge', 'discharge_setoff', 'next_actions') if k in result}


def snapshots():
    cases = [
        ('propose', 'valun_propose', dict(PROPOSE, counterparty='bob', role='payer', settlement_mode=MODE, supersedes=CALL), None),
        ('counter', 'valun_respond', {'deal_id': DEAL, 'action': 'counter', 'price': 15,
                                    'settlement_mode': MODE, 'supersedes': CALL}, offer_view(call_terms())),
        ('accept', 'valun_respond', {'deal_id': DEAL, 'action': 'accept', 'settlement_mode': MODE,
                                   'supersedes': CALL}, offer_view(call_terms())),
        ('review', 'valun_review_delivery', {'deal_id': DEAL, 'decision': 'accept'}, delivered_view(call_terms())),
    ]
    out = []
    for name, tool, args, deal in cases:
        net = HonorServer(deal)
        a = agent(net)
        prepared = a.prepare(tool, args)
        result = a.call(tool, args)
        out.append({'name': name, 'tool': tool, 'args': args, 'prepared': prepared,
                    'confirmation': confirmation(result), 'routes': net.routes})
    guarantee = {'guarantee_id': 'vg_' + '11' * 8, 'state': 'active',
                 'calls': [{'call_id': CALL, 'state': 'honored', 'amount': 20, 'settlement_state': 'discharged',
                            'discharged_amount': 20, 'discharged_setoff_id': SETOFF},
                           {'call_id': OTHER_CALL, 'state': 'honored', 'amount': 10, 'discharged_amount': 0}]}
    errors = []
    for reject in (lambda: vc.check_offer_settlement(MODE),
                   lambda: vc.check_offer_settlement(MODE, 'vgc_bad'),
                   lambda: vc.check_offer_settlement('rollover', CALL),
                   lambda: vc.counter_settlement(call_terms(), 'rollover'),
                   lambda: vc.settlement_of(call_terms(settlement_mode='rollover')),
                   lambda: vc.check_acceptance_intent(call_terms()),
                   lambda: vc.check_acceptance_intent(call_terms(), MODE, supersedes_deal_id=OTHER_CALL),
                   lambda: (_ for _ in ()).throw(vc.discharge_takes_own_note(CALL))):
        try:
            reject()
        except vc.ValunError as e:
            errors.append({'code': e.code, 'message': str(e)})
    return {'scenarios': out, 'errors': errors, 'guarantee': guarantee, 'brief': va.guarantee_brief(guarantee),
            'schemas': schemas.for_network(vc.NETWORK), 'compact': schemas.for_network(compact=True)}


class HonorDischarge(unittest.TestCase):
    def refuses(self, code, fn, *args, **kwargs):
        with self.assertRaises(vc.ValunError) as caught:
            fn(*args, **kwargs)
        self.assertEqual(caught.exception.code, code)
        return str(caught.exception)

    def test_target_validation_and_inherited_counter(self):
        for target in (OLD, CALL):
            vc.check_offer_settlement(MODE, target)
            t = call_terms(supersedes_deal_id=target)
            self.assertEqual(vc.settlement_of(t), (MODE, target))
            self.assertEqual(vc.counter_settlement(t), (MODE, target))
            self.assertEqual(vc.check_acceptance_intent(t, MODE, supersedes_deal_id=target), (MODE, target))
        for target in ('vgc_bad', 'vgc_' + 'AB' * 8, 'vg_' + 'ab' * 8, CALL + '\n', CALL + '0', 7):
            message = self.refuses('bad_arguments', vc.check_offer_settlement, MODE, target)
            self.assertIn('vd_ or vgc_ + 16 hex', message)
            self.refuses('bad_terms', vc.settlement_of, call_terms(supersedes_deal_id=target))
        message = self.refuses('bad_arguments', vc.check_offer_settlement, 'rollover', CALL)
        self.assertIn('vd_ + 16 hex', message)
        self.refuses('bad_arguments', vc.counter_settlement, call_terms(), 'rollover')
        self.refuses('bad_terms', vc.settlement_of, call_terms(settlement_mode='rollover'))
        self.refuses('bad_terms', vc.check_acceptance_intent, call_terms(settlement_mode='rollover'), 'rollover')
        message = self.refuses('settlement_intent_conflict', vc.check_acceptance_intent, call_terms())
        self.assertIn('guarantee call ' + CALL, message)
        self.assertLessEqual(len(message), 300)

    def test_propose_counter_accept_sign_the_call_target(self):
        net = HonorServer()
        client(net).propose(BOB_ID, 'payer', **PROPOSE, settlement_mode=MODE, supersedes_deal_id=CALL)
        body = net.posts()[0][1]
        self.assertEqual(body['terms']['supersedes_deal_id'], CALL)
        self.assertTrue(verified(vc.statement('propose', body['terms_hash']), body['signature']))
        net = HonorServer(offer_view(call_terms()))
        client(net).counter(DEAL, price=15)
        body = net.posts()[0][1]
        self.assertEqual(body['terms']['supersedes_deal_id'], CALL)
        self.assertTrue(verified(vc.statement('propose', body['terms_hash']), body['signature']))
        for payer, payee in ((ALICE_ID, BOB_ID), (BOB_ID, ALICE_ID)):
            net = HonorServer(offer_view(call_terms(payer=payer, payee=payee)))
            client(net).accept(DEAL, settlement_mode=MODE)
            body = net.posts()[0][1]
            self.assertEqual(body['settlement_mode'], MODE)
            self.assertTrue(verified(vc.statement('accept', body['terms_hash']), body['signature']))

    def test_agent_aliases_approvals_review_and_brief(self):
        snap = snapshots()
        for scenario in snap['scenarios']:
            self.assertIn('guarantee call ' + CALL, scenario['prepared']['text'])
            self.assertNotIn('deal ' + CALL, scenario['prepared']['text'])
            self.assertNotIn('supersedes', scenario['prepared']['args'])
            if scenario['name'] != 'review':
                self.assertIn('guarantee call ' + CALL, json.dumps(scenario['confirmation']))
                canonical = dict(scenario['args'])
                canonical['supersedes_deal_id'] = canonical.pop('supersedes')
                self.assertEqual(va.tool_arguments(scenario['tool'], canonical), va.tool_arguments(scenario['tool'], scenario['args']))
                if scenario['tool'] == 'valun_respond':
                    net = HonorServer(scenario['routes'][f'GET /pilot/v1/deals/{DEAL}']['body'])
                    self.assertEqual(agent(net).bind(scenario['tool'], scenario['args']), scenario['prepared']['args'])
        self.assertEqual(snap['scenarios'][-1]['confirmation']['discharge_setoff']['setoff_id'], SETOFF)
        self.assertEqual(snap['brief']['calls'], snap['guarantee']['calls'])
        self.assertLessEqual(len(json.dumps(snap['compact'], separators=(',', ':')).encode()), 7900)

    def test_agent_rollover_and_conflicting_alias_rejected_before_read(self):
        for tool, base in (('valun_propose', dict(PROPOSE, counterparty='bob', role='payer')),
                           ('valun_respond', {'deal_id': DEAL, 'action': 'counter'}),
                           ('valun_respond', {'deal_id': DEAL, 'action': 'accept'})):
            for field in ('supersedes', 'supersedes_deal_id'):
                net = HonorServer()
                self.refuses('bad_arguments', agent(net).call, tool, dict(base, settlement_mode='rollover', **{field: CALL}))
                self.assertEqual(net.requests, [])
            self.refuses('bad_arguments', va.tool_arguments, tool,
                         dict(base, settlement_mode=MODE, supersedes=CALL, supersedes_deal_id=OTHER_CALL))
        net = HonorServer(delivered_view(call_terms()))
        self.assertIn('guarantee call ' + CALL, self.refuses('discharge_takes_own_note', agent(net).call,
                      'valun_review_delivery', {'deal_id': DEAL, 'decision': 'accept', 'pay_with': 'bob'}))
        self.assertEqual(net.posts(), [])


if __name__ == '__main__':
    if '--snapshots' in sys.argv:
        print(json.dumps(snapshots(), separators=(',', ':')))
    else:
        unittest.main()
