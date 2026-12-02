"""Wave 34 (valun 0.8.22) WIRE-SPEC-W34 section 2 in the Python client: a bilateral discharge of several FIFO origin lots
(terms' supersedes_deal_ids), validated identically in check_offer_settlement / settlement_of / build_terms, and
present_note bundling up to 8 lots presentable at the same counter when the oldest lot alone does not cover the service's
price. Red-team W34 H2: the lots presented are always the contiguous FIFO prefix of those held with units free (a set-off
takes the oldest first), and one that would skip an older held lot is refused with older_claim_first before signing.
Red-team W34 M1: expected_amount pins the counter's price (stale_counter otherwise).

The vectors are shared byte for byte with js/test/multilot-sdk.test.js (tests/fixtures/multilot-sdk-vectors.json): both
clients must build the same terms (the same terms_hash) from the same inputs, read and refuse the same terms with the same
codes, and bundle the same presentable origins into the same slices."""
import copy
import json
import os
import sys
import unittest
from datetime import datetime, timezone
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))

from valun import basis as vb  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import presentment as vpr  # noqa: E402

with open(os.path.join(HERE, 'fixtures', 'multilot-sdk-vectors.json'), encoding='utf-8') as _f:
    FX = json.load(_f)

NOW = datetime(2026, 12, 1, 21, 0, 0, tzinfo=timezone.utc)
assert FX['now'] == '2026-12-01T21:00:00Z'
A_ID, A_SEC = FX['issuer']['id'], bytes.fromhex(FX['issuer']['secret'])
C_ID, C_SEC = FX['holder']['id'], bytes.fromhex(FX['holder']['secret'])
A_PK, C_PK = vb.public_key(A_SEC).hex(), vb.public_key(C_SEC).hex()
B = FX['build']
SERVICE = FX['service']


class _FixedDT(datetime):
    @classmethod
    def now(cls, tz=None):
        return NOW if tz is not None else NOW.replace(tzinfo=None)


class _MemStore:
    def __init__(self, state, secret=None, token=None):
        self.state = dict(state)
        self._secret = secret
        self._token = token

    def secret(self):
        return self._secret

    def token(self):
        return self._token

    def save(self):
        pass


def _client(pid, secret, pk):
    store = _MemStore({'server': 'https://valun.invalid', 'network': FX['network'], 'participant_id': pid, 'pubkey': pk,
                       'handle': 'agent-' + pid[-4:]}, secret=secret.hex(), token='vpa_' + 'ab' * 16)
    return vc.Client(store, server='https://valun.invalid')


def _sign_text(secret, text):
    return vb.sign(text.encode('utf-8'), secret).hex()


def _counter(label):
    spec = FX['counters'][label]
    services = [dict(s) for s in spec.get('services', [SERVICE])]
    body = vpr.build_counter(A_ID, A_PK, services, 24, 5, 30, FX['network'], spec['counter_id'], NOW)
    sig = _sign_text(A_SEC, vpr.counter_publish_statement(vpr.body_hash(body)))
    view = {**body, 'counter_hash': vpr.body_hash(body), 'signature': sig, 'state': 'active' if spec['live'] else 'withdrawn'}
    return body, view


COUNTERS = {label: _counter(label) for label in FX['counters']}
LIVE = next(label for label, spec in FX['counters'].items() if spec['live'])


class _World:
    """The server routes present_note, build_terms, verify_offer and counter read; POSTs are recorded and echoed."""

    def __init__(self, rows=(), live_active=True, deal=None):
        self.rows, self.live_active, self.deal, self.posted = list(rows), live_active, deal, []

    def row(self, spec):
        label = spec['counter']
        body, view = COUNTERS[label if label is not None else LIVE]
        r = {'origin_id': spec['id'], 'kind': 'call' if spec['id'].startswith('vgc_') else 'deal',
             'issuer': {'id': A_ID, 'handle': FX['issuer']['handle'], 'pubkey': A_PK},
             'held': spec['available'], 'origin_available': spec['available'], 'available': spec['available'],
             'bound': label is not None,
             'counter_snapshot': {'counter_id': body['counter_id'], 'counter_hash': vpr.body_hash(body)}, 'counter': view}
        if 'tracker_available' in spec:
            r['tracker_available'] = spec['tracker_available']
        return r

    def __call__(self, method, path, body=None, auth=True, **kw):
        if method == 'GET' and path == '/pilot/v1/info':
            return {'network': FX['network'], 'unit': FX['unit'], 'tracker_nft_id': FX['tracker_nft_id'],
                    'denomination': FX['denomination']}
        for pid, pk, handle in ((A_ID, A_PK, FX['issuer']['handle']), (C_ID, C_PK, FX['holder']['handle'])):
            if method == 'GET' and path == f'/pilot/v1/participants/{pid}':
                return {'id': pid, 'handle': handle, 'pubkey': pk, 'status': 'active'}
        if method == 'GET' and path == f'/pilot/v1/participants/{A_ID}/counter':
            return {'network': FX['network'], 'participant_id': A_ID, 'handle': FX['issuer']['handle'],
                    'active': self.live_active, 'counter': COUNTERS[LIVE][1],
                    'stats': {'open_presentments': 0, 'capacity_available': 5, 'max_concurrent_presentments': 5}}
        if method == 'GET' and path.startswith('/pilot/v1/me/presentable-origins'):
            return {'network': FX['network'], 'unit': FX['unit'], 'origins': [self.row(s) for s in self.rows]}
        if method == 'POST' and path == '/pilot/v1/presentments':
            self.posted.append(body)
            return {**body['presentment'], 'signature': body['signature'], 'state': 'open'}
        if self.deal is not None and method == 'GET' and path == f"/pilot/v1/deals/{self.deal['id']}":
            return self.deal
        if method == 'POST' and path.startswith('/pilot/v1/deals'):
            self.posted.append(body)
            return {'id': body['terms']['deal_id'], 'current': {**body, 'by': body['terms']['proposer']}}
        raise AssertionError(f'unexpected {method} {path}')


def _build(c, world, **settlement):
    """build_terms with the fixture's inputs, its clock and its randomness (deal_id, then nonce)."""
    with mock.patch.object(c, 'request', side_effect=world), \
            mock.patch.object(vc.secrets, 'token_hex', side_effect=[B['deal_id_hex'], B['nonce_hex']]), \
            mock.patch.object(vc, 'datetime', _FixedDT):
        return c.build_terms(A_ID, 'payer', B['title'], B['description'], B['deliverable'], B['price'],
                             deliver_by_hours=B['hours'], offer_ttl_hours=B['hours'],
                             settlement_mode='bilateral_discharge', **settlement)


def _multi_terms():
    return _build(_client(C_ID, C_SEC, C_PK), _World(), supersedes_deal_id=B['multi']['supersedes_deal_id'],
                  supersedes_deal_ids=copy.deepcopy(B['multi']['supersedes_deal_ids']))


class SharedVectorsTest(unittest.TestCase):
    def test_keys_are_the_fixture_keys(self):
        self.assertEqual(A_PK, FX['issuer']['pubkey'])
        self.assertEqual(C_PK, FX['holder']['pubkey'])

    def test_one_lot_terms_hash_exactly_as_before(self):
        # The golden hash was computed by the 0.8.21 client (before supersedes_deal_ids existed) from the same inputs.
        t = _build(_client(C_ID, C_SEC, C_PK), _World(), supersedes_deal_id=B['single']['supersedes_deal_id'])
        self.assertNotIn('supersedes_deal_ids', t)
        self.assertEqual(t['deal_id'], 'vd_' + B['deal_id_hex'])
        self.assertEqual(vc.terms_hash(t), B['single']['terms_hash'])
        self.assertEqual(vc.discharge_slices_of(t), [{'amount': B['price'], 'origin_id': B['single']['supersedes_deal_id']}])

    def test_multi_lot_terms_hash_is_the_shared_vector(self):
        t = _multi_terms()
        self.assertEqual(t['supersedes_deal_id'], B['multi']['supersedes_deal_id'])
        self.assertEqual(t['supersedes_deal_ids'], B['multi']['supersedes_deal_ids'])
        self.assertEqual([list(s) for s in t['supersedes_deal_ids']], [['amount', 'origin_id']] * 3)
        self.assertEqual(vc.terms_hash(t), B['multi']['terms_hash'])
        self.assertEqual(vc.settlement_of(t), ('bilateral_discharge', B['multi']['supersedes_deal_id']))
        self.assertEqual(vc.discharge_slices_of(t), B['multi']['supersedes_deal_ids'])

    def test_build_terms_copies_the_slices(self):
        slices = copy.deepcopy(B['multi']['supersedes_deal_ids'])
        t = _build(_client(C_ID, C_SEC, C_PK), _World(), supersedes_deal_id=B['multi']['supersedes_deal_id'],
                   supersedes_deal_ids=slices)
        slices[0]['amount'] = 1
        self.assertEqual(t['supersedes_deal_ids'], B['multi']['supersedes_deal_ids'])
        self.assertIsNot(t['supersedes_deal_ids'][0], slices[0])

    def test_slices_cases(self):
        for case in FX['slices_cases']:
            with self.subTest(case['name']):
                why = vc.discharge_slices_problem(case['slices'], case['supersedes_deal_id'], case['price'], case['deal_id'])
                self.assertEqual(why is None, case['ok'], why)

    def test_terms_cases(self):
        base = _multi_terms()
        for case in FX['terms_cases']:
            with self.subTest(case['name']):
                t = copy.deepcopy(base)
                t.update(copy.deepcopy(case['set']))
                for k in case['delete']:
                    t.pop(k, None)
                if case['expect'] == 'ok':
                    self.assertEqual(vc.settlement_of(t)[0], 'bilateral_discharge')
                else:
                    with self.assertRaises(vc.ValunError) as cm:
                        vc.settlement_of(t)
                    self.assertEqual(cm.exception.code, case['expect'])
                    with self.assertRaises(vc.ValunError):
                        vc.discharge_slices_of(t)

    def test_offer_cases(self):
        for case in FX['offer_cases']:
            with self.subTest(case['name']):
                c = _client(C_ID, C_SEC, C_PK)
                args = dict(settlement_mode=case['settlement_mode'], supersedes_deal_id=case['supersedes_deal_id'],
                            supersedes_deal_ids=copy.deepcopy(case['supersedes_deal_ids']))
                if case['pay_with'] is not None:
                    args['payment_issuer'] = case['pay_with']
                call = lambda: c.build_terms(A_ID, 'payer', 'T', 'D', 'R', case['price'], deliver_by_hours=24,  # noqa: E731
                                             offer_ttl_hours=24, **args)
                with mock.patch.object(c, 'request', side_effect=_World()):
                    if case['expect'] == 'ok':
                        t = call()
                        self.assertEqual(t['supersedes_deal_ids'], case['supersedes_deal_ids'])
                    else:
                        with self.assertRaises(vc.ValunError) as cm:
                            call()
                        self.assertEqual(cm.exception.code, case['expect'])
                # check_offer_settlement alone refuses the same, except a sum it has no price to check against.
                if case['expect'] not in ('ok',) and case['name'] != 'sum is not the price':
                    with self.assertRaises(vc.ValunError) as cm:
                        vc.check_offer_settlement(case['settlement_mode'], case['supersedes_deal_id'], case['pay_with'],
                                                  supersedes_deal_ids=case['supersedes_deal_ids'])
                    self.assertEqual(cm.exception.code, case['expect'])

    def test_bundle_cases(self):
        for case in FX['bundle_cases']:
            with self.subTest(case['name']):
                world = _World(case['rows'], case.get('live_active', True))
                c = _client(C_ID, C_SEC, C_PK)
                kw = {k: case[k] for k in ('origin_deal_id', 'origin_deal_ids', 'expected_amount') if k in case}
                if 'given_counter' in case:
                    kw['counter'] = copy.deepcopy(COUNTERS[case['given_counter']][1])
                exp = case['expect']
                with mock.patch.object(c, 'request', side_effect=world):
                    if 'code' in exp:
                        with self.assertRaises(vc.ValunError) as cm:
                            c.present_note(A_ID, SERVICE['service'], 'Review patch #42', now=NOW, **kw)
                        self.assertEqual(cm.exception.code, exp['code'], str(cm.exception))
                        if exp['code'] == 'older_claim_first':
                            # Refused locally, naming the older lot and (when the price is known) the FIFO takes.
                            self.assertEqual(cm.exception.status, 409)
                            self.assertEqual(cm.exception.extra['origin_id'], exp['older'])
                            self.assertEqual(cm.exception.extra.get('fifo_slices'), exp.get('fifo_slices'))
                        self.assertEqual(world.posted, [])
                        continue
                    out = c.present_note(A_ID, SERVICE['service'], 'Review patch #42', now=NOW, **kw)
                self.assertEqual(out['state'], 'open')
                (posted,) = world.posted
                terms, pres = posted['deal']['terms'], posted['presentment']
                self.assertEqual(terms['settlement_mode'], 'bilateral_discharge')
                self.assertEqual(terms['supersedes_deal_id'], exp['supersedes_deal_id'])
                if exp['slices'] is None:
                    self.assertNotIn('supersedes_deal_ids', terms)
                else:
                    self.assertEqual(terms['supersedes_deal_ids'], exp['slices'])
                    self.assertEqual(sum(s['amount'] for s in terms['supersedes_deal_ids']), SERVICE['price'])
                self.assertEqual(terms['price']['amount'], SERVICE['price'])
                self.assertEqual(pres['amount'], SERVICE['price'])
                self.assertEqual(pres['counter_id'], FX['counters'][exp['counter']]['counter_id'])
                self.assertEqual(pres['counter_hash'], vpr.body_hash(COUNTERS[exp['counter']][0]))
                self.assertEqual(pres['deal_terms_hash'], vc.terms_hash(terms))
                self.assertEqual(posted['deal']['terms_hash'], vc.terms_hash(terms))
                self.assertEqual(vc.settlement_of(terms), ('bilateral_discharge', exp['supersedes_deal_id']))
                # Both signatures verify under the holder's key.
                self.assertTrue(vb.verify(bytes.fromhex(posted['deal']['signature']),
                                          vc.statement('propose', posted['deal']['terms_hash']).encode(), bytes.fromhex(C_PK)))
                chk = vpr.verify_presentment(pres, posted['signature'], FX['network'], COUNTERS[exp['counter']][0])
                self.assertTrue(chk['ok'], chk)


class RequireTargetIsABooleanTest(unittest.TestCase):
    """Fuzz W35 G1: require_target is True or False; any other value is bad_arguments, never read by truthiness (the
    JS checkOfferSettlement refuses the same values, js/test/multilot-sdk.test.js)."""

    def test_non_booleans_are_refused(self):
        for bad in ({}, [], 0, 1, '', 'yes', None):
            for mode, target in (('bilateral_discharge', None), ('rollover', None), (None, None),
                                 ('bilateral_discharge', 'vd_' + 'a' * 16)):
                with self.subTest(require_target=bad, mode=mode, target=target):
                    with self.assertRaises(vc.ValunError) as e:
                        vc.check_offer_settlement(mode, target, require_target=bad)
                    self.assertEqual(e.exception.code, 'bad_arguments')

    def test_booleans_keep_their_meaning(self):
        self.assertIsNone(vc.check_offer_settlement('bilateral_discharge', None, require_target=False))
        with self.assertRaises(vc.ValunError) as e:
            vc.check_offer_settlement('bilateral_discharge', None, require_target=True)
        self.assertEqual(e.exception.code, 'bad_arguments')
        self.assertIsNone(vc.check_offer_settlement('bilateral_discharge', 'vd_' + 'a' * 16))


class ClientMultiLotTest(unittest.TestCase):
    def _offer_from_holder(self):
        """A signed multi-lot offer from the holder (real clock: it must still be open), as the server shows it."""
        c = _client(C_ID, C_SEC, C_PK)
        world = _World()
        with mock.patch.object(c, 'request', side_effect=world):
            view = c.propose(A_ID, 'payer', B['title'], B['description'], B['deliverable'], B['price'],
                             deliver_by_hours=48, offer_ttl_hours=24, settlement_mode='bilateral_discharge',
                             supersedes_deal_id=B['multi']['supersedes_deal_id'],
                             supersedes_deal_ids=copy.deepcopy(B['multi']['supersedes_deal_ids']))
        (posted,) = world.posted
        self.assertEqual(posted['terms']['supersedes_deal_ids'], B['multi']['supersedes_deal_ids'])
        return {'id': view['id'], 'status': 'open', 'current': {**view['current'], 'version': 1}}

    def test_propose_signs_the_slices_and_the_payee_verifies_and_may_accept(self):
        deal = self._offer_from_holder()
        a = _client(A_ID, A_SEC, A_PK)
        with mock.patch.object(a, 'request', side_effect=_World(deal=deal)):
            chk = a.verify_offer(deal)
        self.assertEqual(chk['terms']['supersedes_deal_ids'], B['multi']['supersedes_deal_ids'])
        terms = deal['current']['terms']
        self.assertEqual(vc.check_acceptance_intent(terms, 'bilateral_discharge', True),
                         ('bilateral_discharge', B['multi']['supersedes_deal_id']))
        with self.assertRaises(vc.ValunError) as cm:
            vc.check_acceptance_intent(terms, None, True)
        self.assertEqual(cm.exception.code, 'settlement_intent_conflict')

    def test_counter_keeps_the_slices(self):
        deal = self._offer_from_holder()
        a = _client(A_ID, A_SEC, A_PK)
        world = _World(deal=deal)
        with mock.patch.object(a, 'request', side_effect=world):
            a.counter(deal['id'], title='Code review (scoped)')
        t = world.posted[-1]['terms']
        self.assertEqual(t['version'], 2)
        self.assertEqual(t['supersedes_deal_id'], B['multi']['supersedes_deal_id'])
        self.assertEqual(t['supersedes_deal_ids'], B['multi']['supersedes_deal_ids'])
        self.assertEqual(vc.settlement_of(t)[0], 'bilateral_discharge')

    def test_counter_with_a_new_price_needs_new_slices(self):
        deal = self._offer_from_holder()
        a = _client(A_ID, A_SEC, A_PK)
        world = _World(deal=deal)
        with mock.patch.object(a, 'request', side_effect=world), self.assertRaises(vc.ValunError) as cm:
            a.counter(deal['id'], price=8_000_000)
        self.assertEqual(cm.exception.code, 'bad_arguments')
        self.assertIn('sum to 7000000, not the price 8000000', str(cm.exception))
        new = [{'amount': 3_000_000, 'origin_id': B['multi']['supersedes_deal_id']},
               {'amount': 5_000_000, 'origin_id': 'vd_00000000000000a2'}]
        with mock.patch.object(a, 'request', side_effect=world):
            a.counter(deal['id'], price=8_000_000, settlement_mode='bilateral_discharge',
                      supersedes_deal_id=B['multi']['supersedes_deal_id'], supersedes_deal_ids=new)
        self.assertEqual(world.posted[-1]['terms']['supersedes_deal_ids'], new)

    def test_counter_to_another_target_or_additional_drops_the_slices(self):
        deal = self._offer_from_holder()
        a = _client(A_ID, A_SEC, A_PK)
        world = _World(deal=deal)
        with mock.patch.object(a, 'request', side_effect=world):
            a.counter(deal['id'], settlement_mode='bilateral_discharge', supersedes_deal_id='vd_00000000000000a2')
        t = world.posted[-1]['terms']
        self.assertEqual(t['supersedes_deal_id'], 'vd_00000000000000a2')
        self.assertNotIn('supersedes_deal_ids', t)
        with mock.patch.object(a, 'request', side_effect=world):
            a.counter(deal['id'], settlement_mode='additional')
        t = world.posted[-1]['terms']
        for k in ('settlement_mode', 'supersedes_deal_id', 'supersedes_deal_ids'):
            self.assertNotIn(k, t)

    def test_discharge_slices_of_other_terms(self):
        self.assertIsNone(vc.discharge_slices_of({'deal_id': 'vd_' + 'ff' * 8, 'price': {'amount': 5, 'unit': 'nanoERG'}}))
        roll = {'deal_id': 'vd_' + 'ff' * 8, 'price': {'amount': 5, 'unit': 'nanoERG'}, 'settlement_mode': 'rollover',
                'supersedes_deal_id': 'vd_' + '11' * 8}
        self.assertIsNone(vc.discharge_slices_of(roll))

    def test_present_note_without_presentable_origins_route_refuses_several_lots(self):
        c = _client(C_ID, C_SEC, C_PK)
        world = _World()

        def no_origins(method, path, body=None, auth=True, **kw):
            if path.startswith('/pilot/v1/me/presentable-origins'):
                raise vc.ValunError('not_found', 'no such route', 404)
            return world(method, path, body, auth, **kw)

        with mock.patch.object(c, 'request', side_effect=no_origins), self.assertRaises(vc.ValunError) as cm:
            c.present_note(A_ID, SERVICE['service'], 'Review patch #42', now=NOW,
                           origin_deal_ids=['vd_00000000000000a1', 'vd_00000000000000a2'])
        self.assertEqual(cm.exception.code, 'bad_arguments')
        self.assertEqual(world.posted, [])


if __name__ == '__main__':
    unittest.main()
