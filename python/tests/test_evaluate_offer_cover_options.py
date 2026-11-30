"""M-134: exact pair and portable guarantee calls survive full and brief evaluation."""
import unittest

from test_evaluate_offer import Case, D1, D2, D3, HOLDER, IDS, world


class CoverOptions(Case):
    def packet(self, routes, brief=False, deal_id=D2):
        server = self.serve(routes)
        out = self.agent().call('valun_evaluate_offer', {'deal_id': deal_id, 'brief': brief})
        self.assertEqual(server.posts, [])
        return out['accounting']['decision_options']['ask_for_cover']

    def test_second_hand_pair_and_portable_choices_in_both_views(self):
        for brief in (False, True):
            with self.subTest(brief=brief):
                ask = self.packet(world().payee_routes(), brief)
                self.assertEqual(ask['args'], {'issuer': 'frank', 'creditor': 'alice', 'cap': 5_000_000,
                                               'scope': 'creditor', 'due_in_hours': 72, 'callable_for_hours': 168})
                self.assertEqual(ask['portable_args'], {**ask['args'], 'creditor': 'bob',
                                                       'scope': 'current_holder_of_deal', 'origin_deal_id': D1})
                self.assertIn('pair guarantee naming you as creditor', ask['means'])
                self.assertIn('current holder', ask['means'])
                self.assertIn('follows the note to you', ask['means'])
                self.assertIn('pair guarantee naming me as creditor', ask['or_decline']['args']['reason'])
                self.assertIn('follows the note to me', ask['or_decline']['args']['reason'])

    def test_pointer_can_supply_origin_when_receipt_is_unavailable(self):
        routes = world().payee_routes()
        routes[f'GET /pilot/v1/deals/{D1}/receipt?holder={IDS[HOLDER]}'] = {
            'status': 404, 'body': {'error': 'not_found', 'message': 'not disclosed'}}
        ask = self.packet(routes, True)
        self.assertEqual(ask['portable_args']['origin_deal_id'], D1)
        self.assertEqual(ask['portable_args']['creditor'], 'bob')

    def test_unknown_or_malformed_origin_has_no_portable_call(self):
        for pointer in (None, {'receipts': [{'origin_deal_id': 'untrusted text', 'units': 25_000_000}]}):
            routes = world().payee_routes()
            routes[f'GET /pilot/v1/deals/{D2}']['body']['payment_issuer']['note_receipt'] = pointer
            ask = self.packet(routes)
            self.assertEqual(ask['args']['scope'], 'creditor')
            self.assertNotIn('portable_args', ask)

    def test_own_note_names_the_payee_as_creditor(self):
        for brief in (False, True):
            ask = self.packet(world().payee_routes(), brief, D3)
            self.assertEqual((ask['args']['issuer'], ask['args']['creditor'], ask['args']['scope']),
                             ('bob', 'alice', 'creditor'))
            self.assertNotIn('origin_deal_id', ask['args'])
            self.assertNotIn('portable_args', ask)


if __name__ == '__main__':
    unittest.main()
