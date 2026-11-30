"""A mandated payer's three signatures, offer binding and unsigned owner-cover room."""
import copy
import json
from pathlib import Path
import unittest

from test_evaluate_offer import BACKER, Case, D3, HOLDER, IDS, MID, flip, records, world


class SignedMandateOffer(Case):
    def evidence(self, edit=None, room=None, edit_body=None):
        w = world()
        body = json.loads((Path(__file__).parent / 'fixtures' / 'mandate-v1.json').read_text())['body']
        body.update(tracker_nft_id=w.nft, valid_from=w.iso(-3_600_000), expires_at=w.iso(30 * 86_400_000),
                    owner={'participant_id': IDS[BACKER], 'pubkey': w.pk(BACKER)},
                    agent={'participant_id': IDS[HOLDER], 'pubkey': w.pk(HOLDER)})
        body['scope']['categories'] = ['research']
        body['caps'].update(per_deal=30_000_000, outstanding=60_000_000, per_period=120_000_000)
        body['backing']['owner_cover'].update(cap_total=20_000_000, expires_at=w.iso(60 * 86_400_000))
        if edit_body:
            edit_body(body, w)
        agent = next(name for name, pid in IDS.items() if pid == body['agent']['participant_id'])
        at = w.iso(-1_800_000)
        statements = records.mandate_statements(body, recorded_at=at)
        envelope = {'mandate_id': records.mandate_id_of(body), 'body': body,
                    'signatures': {'grant': w.sig(BACKER, statements['grant']), 'ack': w.sig(agent, statements['ack']),
                                   'record': {'recorded_at': at, 'server_pubkey': w.pk(MID),
                                              'signature': w.sig(MID, statements['record'])}}, 'revocation': None}
        if edit:
            edit(envelope)
        routes = w.payee_routes()
        info = routes['GET /pilot/v1/info']['body']
        info['mandate_record_pubkey'] = w.pk(MID)
        terms = copy.deepcopy(routes[f'GET /pilot/v1/deals/{D3}']['body']['current']['terms'])
        terms['mandate'] = {'mandate_id': envelope['mandate_id'], 'category': 'research'}
        routes[f'GET /pilot/v1/deals/{D3}']['body'] = w.offer_view(D3, terms, HOLDER)
        routes[f'GET /pilot/v1/mandates/{envelope["mandate_id"]}'] = {
            'body': {'mandate': envelope, 'status': 'active', 'room': {} if room is None else {'cover': room}}}
        return w, routes

    def packet(self, routes, brief=False):
        server = self.serve(routes)
        out = self.agent().call('valun_evaluate_offer', {'deal_id': D3, 'brief': brief})
        self.assertEqual(server.posts, [])
        return out

    def test_all_three_signatures_and_bound_available_cover_survive_brief(self):
        _, routes = self.evidence(room={'available': 80_000_000})
        for brief in (False, True):
            out = self.packet(routes, brief)
            m = out['counterparty']['signed_mandate']
            self.assertIs(m['verified_for_offer'], True, m)
            self.assertTrue(all(m['binding_checks'].values()))
            signatures = {c['name']: c['ok'] for c in m['verification']['checks']}
            self.assertTrue(all(signatures[k] for k in ('grant', 'ack', 'record', 'server_key')))
            self.assertIs(m['owner_cover']['bound_to_offer'], True)
            self.assertEqual(m['owner_cover']['available'], 20_000_000)
            self.assertEqual(m['owner_cover']['available_source'], 'unsigned_server_room')
            self.assertEqual(m['owner_cover']['covered_for_you'], 0)
            self.assertEqual(out['accounting']['covered_for_you'], 0)
            self.assertEqual('envelope' in m, not brief)

    def test_absent_live_room_does_not_turn_signed_cap_into_available_cover(self):
        _, routes = self.evidence()
        cover = self.packet(routes)['counterparty']['signed_mandate']['owner_cover']
        self.assertEqual(cover['cap_total'], 20_000_000)
        self.assertIsNone(cover['available'])
        self.assertIsNone(cover['available_source'])

    def test_each_signature_failure_fails_closed_in_full_and_brief(self):
        for kind in ('grant', 'ack', 'record'):
            def corrupt(e):
                if kind == 'record':
                    e['signatures']['record']['signature'] = flip(e['signatures']['record']['signature'])
                else:
                    e['signatures'][kind] = flip(e['signatures'][kind])
            _, routes = self.evidence(corrupt, {'available': 10_000_000})
            for brief in (False, True):
                with self.subTest(kind=kind, brief=brief):
                    out = self.packet(routes, brief)
                    m = out['counterparty']['signed_mandate']
                    self.assertIs(m['verified_for_offer'], False)
                    self.assertIs(out['cryptographic_proof']['failed'], True)
                    self.assertIs(out['accounting']['decision_options']['accept']['available'], False)
                    self.assertIsNone(m['owner_cover']['available'])

    def test_offer_category_and_pinned_key_are_checked(self):
        for field in ('category', 'server_key'):
            w, routes = self.evidence()
            if field == 'category':
                terms = routes[f'GET /pilot/v1/deals/{D3}']['body']['current']['terms']
                terms['mandate']['category'] = 'unapproved'
                routes[f'GET /pilot/v1/deals/{D3}']['body'] = w.offer_view(D3, terms, HOLDER)
            else:
                routes['GET /pilot/v1/info']['body']['mandate_record_pubkey'] = w.pk(BACKER)
            out = self.packet(routes)
            self.assertIs(out['counterparty']['signed_mandate']['verified_for_offer'], False)
            self.assertIs(out['cryptographic_proof']['failed'], True)

    def test_valid_signatures_do_not_make_foreign_or_expired_mandates_usable(self):
        edits = [lambda body, w: body.update(agent={'participant_id': IDS[MID], 'pubkey': w.pk(MID)}),
                 lambda body, w: body.update(valid_from=w.iso(-7_200_000), expires_at=w.iso(-3_600_000))]
        for edit in edits:
            _, routes = self.evidence(edit_body=edit, room={'available': 10_000_000})
            out = self.packet(routes, True)
            m = out['counterparty']['signed_mandate']
            self.assertIs(m['verification']['ok'], True)
            self.assertIs(m['verified_for_offer'], False)
            self.assertIsNone(m['owner_cover']['available'])
            self.assertIs(out['accounting']['decision_options']['accept']['available'], False)


if __name__ == '__main__':
    unittest.main()
