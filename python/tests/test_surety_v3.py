"""valun-guarantee/3 (Phase 1: native funded surety) in the client and the agent tools, against test_guarantees' fake
server on the testnet's terms (offline, real signatures): what a backer signs (backing level, collateral reference, surety
fee), what is refused before anything is signed, what a creditor checks, a fee a creditor never signs unasked, and what
the tools show. Offline receipt verification of portable_guarantee_v3 is in the shared vectors (test_note_receipt)."""
import copy
import os
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
sys.path.insert(0, HERE)
import test_guarantees as tg  # noqa: E402
from valun import agent as va  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import records  # noqa: E402

V3 = 'valun-guarantee/3'
IDS = tg.IDS
REF = {'chain': 'ergo-testnet', 'box_id': 'ab' * 32, 'contract_hash': 'cd' * 32, 'verified_amount': 50_000_000,
       'verified_height': 674_000, 'encumbrance_mode': 'shared'}
OBSERVED = {'status': 'verified', 'checked_at': '2026-11-29T06:10:00.000Z', 'tip_height': 674_000, 'box_id': 'ab' * 32,
            'available_amount': None, 'exclusively_locked': 0, 'reason': 'shared_competing_claims'}


def fee(value=0, payer='alice', paid_deal_id=None):
    return {'bps_or_flat': {'type': 'bps', 'value': value}, 'payer': IDS[payer], 'paid_deal_id': paid_deal_id}


class Store(tg.MemStore):
    def __init__(self, who):
        super().__init__(who)
        self.state.update(network=vc.TESTNET, pins={'tracker_nft_id': tg.NFT, 'denomination': 'erg'})


class World(tg.World):
    """test_guarantees' server on the testnet, listing /3 and adding to /3 views what the server adds."""

    def __init__(self, supported=('valun-guarantee/1', 'valun-guarantee/2', V3)):
        super().__init__()
        self.supported = list(supported)

    def info(self):
        return {**super().info(), 'network': vc.TESTNET, 'unit': 'nanoERG', 'denomination': 'erg',
                'guarantees': {'supported_protocols': self.supported}}

    def view(self, g, who):
        out = super().view(g, who)
        t = g['terms']
        if t.get('protocol') == V3 and t.get('surety_fee', {}).get('bps_or_flat'):
            out.update(protocol=V3, scope=t['scope'], backing_level=t['backing_level'], fee_amount=vc.surety_fee_amount(t),
                       fee_payment_status='unverified',
                       collateral_observation=dict(OBSERVED) if t['backing_level'] == 'shared_reserve' else None)
        return out


def client(w, who):
    return tg.WorldClient(w, Store(who))


def agent(w, who):
    a = va.ValunAgent(store=Store(who))
    a.client = lambda require_connection=True: tg.WorldClient(w, a.store)
    return a


def offer(w, **kw):
    return client(w, 'bob').offer_guarantee(IDS['alice'], IDS['charlie'], kw.pop('cap', 30_000_000), 0, **kw)


def shared(**kw):
    return {'backing_level': 'shared_reserve', 'collateral_ref': dict(REF), **kw}


class Offer(unittest.TestCase):
    def test_the_terms_sign_the_backing_collateral_and_fee(self):
        w = World()
        gid = offer(w, **shared(surety_fee=fee(50)))['guarantee_id']
        t = w.g[gid]['terms']               # the fake server checked the statement over this terms hash
        self.assertEqual((t['protocol'], t['scope'], t['covers']), (V3, 'creditor', 'issuer_debt_to_creditor'))
        self.assertEqual((t['backing_level'], t['collateral_ref'], t['surety_fee']), ('shared_reserve', REF, fee(50)))
        self.assertEqual(vc.surety_fee_amount(t), 150_000)
        self.assertEqual(vc.surety_fee_amount({'cap': {'amount': 1_000_001}, 'surety_fee': fee(50)}), 5001)
        # Without a fee given, none is signed; both scopes.
        gid = offer(w, backing_level='promise_only', scope='current_holder_of_deal', origin_deal_id='vd_' + '6a' * 8)['guarantee_id']
        t = w.g[gid]['terms']
        self.assertEqual((t['protocol'], t['scope'], t['allocation'], t['collateral_ref'], t['surety_fee']),
                         (V3, 'current_holder_of_deal', 'fifo', None, fee(0)))
        # Without any /3 argument the terms are as before.
        gid = offer(w)['guarantee_id']
        self.assertEqual(w.g[gid]['terms']['protocol'], 'valun-guarantee/1')
        self.assertFalse({'scope', 'backing_level', 'collateral_ref', 'surety_fee'} & set(w.g[gid]['terms']))

    def test_refused_before_anything_is_signed(self):
        w = World()
        for kw in ({'backing_level': 'dedicated_box', 'collateral_ref': {**REF, 'encumbrance_mode': 'exclusive'}},
                   {'collateral_ref': dict(REF)}, {'surety_fee': fee()}, {'backing_level': 'promise_only', 'collateral_ref': dict(REF)},
                   {'backing_level': 'shared_reserve'}, shared(collateral_ref={**REF, 'chain': 'ergo-mainnet'}),
                   shared(collateral_ref={**REF, 'extra': 1}), shared(collateral_ref={**REF, 'box_id': 'AB' * 32}),
                   shared(collateral_ref={**REF, 'verified_amount': -1}), shared(collateral_ref={**REF, 'verified_height': 0}),
                   shared(surety_fee=fee(10001)), shared(surety_fee={**fee(), 'extra': 1}),
                   shared(surety_fee={'bps_or_flat': {'type': 'flat', 'amount': 1, 'unit': 'PC'}, 'payer': IDS['alice'], 'paid_deal_id': None}),
                   shared(surety_fee={**fee(), 'payer': 'alice'}), shared(surety_fee={**fee(), 'paid_deal_id': 'vd_1'})):
            with self.subTest(kw=kw), self.assertRaises(vc.ValunError) as e:
                offer(w, **kw)
            self.assertEqual(e.exception.code, 'bad_arguments', kw)
        with self.assertRaises(vc.ValunError) as e:
            offer(World(supported=('valun-guarantee/1', 'valun-guarantee/2')), **shared())
        self.assertEqual(e.exception.code, 'feature_unavailable')
        with self.assertRaises(vc.ValunError) as e:          # the pilot network has no reserves
            tg.client(tg.World(), 'bob').offer_guarantee(IDS['alice'], IDS['charlie'], 5, 0, **shared())
        self.assertEqual(e.exception.code, 'bad_arguments')
        self.assertEqual(w.g, {})


class Creditor(unittest.TestCase):
    def test_it_checks_the_signed_v3_fields_and_refuses_them_on_older_protocols(self):
        w = World()
        gid = offer(w, **shared(surety_fee=fee(50)))['guarantee_id']
        view = client(w, 'charlie').guarantee(gid)
        self.assertEqual(client(w, 'charlie').verify_guarantee(view, 'creditor')['role'], 'creditor')
        tampered = copy.deepcopy(view)
        tampered['terms']['collateral_ref']['box_id'] = 'ee' * 32
        with self.assertRaises(vc.ValunError) as e:
            client(w, 'charlie').verify_guarantee(tampered)
        self.assertEqual(e.exception.code, 'hash_mismatch')
        for change in ({'backing_level': 'dedicated_box'}, {'collateral_ref': None}, {'surety_fee': {}}, {'protocol': 'valun-guarantee/2'}):
            g = w.g[gid]
            saved = copy.deepcopy(g)
            tg._rehash(g, **change)
            with self.subTest(change=change), self.assertRaises(vc.ValunError) as e:
                client(w, 'charlie').accept_guarantee(gid)
            self.assertEqual(e.exception.code, 'bad_terms', change)
            w.g[gid] = saved
        self.assertEqual(client(w, 'charlie').accept_guarantee(gid)['state'], 'active')

    def test_a_fee_on_the_creditor_is_never_signed_unasked(self):
        w = World()
        gid = offer(w, **shared(surety_fee=fee(100, 'charlie')))['guarantee_id']
        with self.assertRaises(vc.ValunError) as e:
            client(w, 'charlie').accept_guarantee(gid)
        self.assertEqual(e.exception.code, 'fee_commitment')
        self.assertIn('300000 nanoERG', str(e.exception))
        r = agent(w, 'charlie').call_safe('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'accept'})
        self.assertEqual(r['error'], 'fee_commitment')
        self.assertEqual(w.g[gid]['state'], 'offered')
        self.assertFalse([c for c in w.log if c.endswith('/accept')], 'nothing was sent')
        self.assertEqual(client(w, 'charlie').accept_guarantee(gid, accept_fee=True)['state'], 'active')
        # A zero fee on the creditor commits nothing.
        gid = offer(w, **shared(surety_fee=fee(0, 'charlie')))['guarantee_id']
        self.assertEqual(client(w, 'charlie').accept_guarantee(gid)['state'], 'active')


class Tools(unittest.TestCase):
    def test_the_approval_shows_what_is_signed_and_the_briefs_never_claim_a_lock(self):
        w = World()
        args = {'issuer': 'alice', 'creditor': 'charlie', 'cap': 30_000_000, 'due_in_hours': 0, **shared(surety_fee=fee(50))}
        p = agent(w, 'bob').prepare('valun_offer_guarantee', args)
        self.assertIn(f"backing level shared_reserve: names reserve box {REF['box_id']} (50000000 nanoERG", p['text'])
        self.assertIn('at height 674000). It is NOT locked for this guarantee', p['text'])
        self.assertIn('surety fee 150000 nanoERG', p['text'])
        self.assertIn('(50 bps of the cap), signed as payable to you by alice; Valun collects nothing', p['text'])
        out = agent(w, 'bob').call('valun_offer_guarantee', p['args'])
        brief = out['guarantee']
        self.assertEqual((brief['backing_level'], brief['collateral_ref'], brief['surety_fee'], brief['fee_payment_status']),
                         ('shared_reserve', REF, fee(50), 'unverified'))
        self.assertEqual((brief['collateral_observation']['available_amount'], brief['collateral_observation']['exclusively_locked']), (None, 0))
        one = agent(w, 'charlie').call('valun_guarantees', {'guarantee_id': brief['guarantee_id']})
        self.assertEqual(one['checked_by_your_client']['backer_signature_valid'], True)
        self.assertIs(one['checked_by_your_client']['live_collateral_proven_offline'], False)
        promise = agent(w, 'bob').prepare('valun_offer_guarantee', {**args, 'backing_level': 'promise_only', 'collateral_ref': None,
                                                                    'surety_fee': None})
        self.assertIn('backing level promise_only: no collateral is named', promise['text'])
        self.assertIn('surety fee 0 nanoERG (0 tERG) (0 bps of the cap)', promise['text'])
        plain = agent(w, 'bob').prepare('valun_offer_guarantee', {'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0})
        self.assertNotIn('valun-guarantee/3', plain['text'])

    def test_malformed_arguments_are_refused_before_anything_is_read(self):
        w = World()
        base = {'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0}
        for k, v in (('backing_level', 'dedicated_box'), ('collateral_ref', 'ab' * 32), ('surety_fee', 5)):
            r = agent(w, 'bob').call_safe('valun_offer_guarantee', {**base, k: v})
            self.assertEqual(r['error'], 'bad_arguments', (k, v, r))
            self.assertIn(k, r['message'])
        self.assertEqual(w.log, [])
        r = agent(w, 'bob').call_safe('valun_offer_guarantee', {**base, 'backing_level': 'shared_reserve'})
        self.assertEqual(r['error'], 'bad_arguments', r)
        self.assertEqual(w.g, {})

    def test_older_guarantees_are_promise_only(self):
        w = World()
        gid = offer(w)['guarantee_id']
        view = client(w, 'charlie').guarantee(gid)
        brief = va.guarantee_brief({k: v for k, v in view.items() if k != 'terms'})
        self.assertNotIn('backing_level', brief, 'without terms nothing is said')
        brief = va.guarantee_brief(view)
        self.assertEqual(brief['backing_level'], 'promise_only')
        self.assertNotIn('collateral_ref', brief)
        waiting = va.guarantees_waiting({'to_answer': [{'guarantee_id': gid, 'backing_level': 'shared_reserve'}, {'guarantee_id': gid}]})
        self.assertEqual([x.get('backing_level') for x in waiting['to_answer']], ['shared_reserve', None])


class Portable(unittest.TestCase):
    def test_a_v3_portable_guarantee_is_checked_as_one(self):
        w = World()
        gid = offer(w, **shared(scope='current_holder_of_deal', origin_deal_id='vd_' + '6a' * 8))['guarantee_id']
        client(w, 'charlie').accept_guarantee(gid)
        view = client(w, 'dave').guarantee(gid)
        self.assertEqual(client(w, 'dave').verify_guarantee(view)['role'], 'observer')
        self.assertEqual(va._call_holder_label({'holder': {'handle': 'dave'}}, w.g[gid]['terms']), 'dave')

    def test_records_know_the_v3_kind(self):
        self.assertIn('portable_guarantee_v3', records.NOTE_RECEIPT_BACKING)
        self.assertIs(records.verify_note_receipt({})['live_collateral_proven_offline'], False)


if __name__ == '__main__':
    unittest.main()
