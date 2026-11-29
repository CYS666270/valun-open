"""Fix inbox #192/#196 (offline, real signatures), against a fake Valun server: an offer can name the payment issuer, the
participant whose note the payer will pass to the payee (payment_issuer {id, pubkey} in the signed terms).

- valun_propose and valun_respond counter take pay_with (a handle or id) and sign payment_issuer into the terms; a counter
  without it keeps the issuer of the offer it answers, 'own_note' drops it; terms without it are exactly as before;
- the payee sees it before it agrees: valun_deal and valun_inbox say what it means, and the approval texts name it;
- the client refuses terms that name a party, or the issuer under another key than its registered one;
- valun_review_delivery accept on such a deal pays with the named issuer when pay_with is left out, and refuses the payer's
  own note (terms_name_payment_issuer) and another issuer (payment_issuer_mismatch) before anything is signed.
The payee's consent loop (novation.evaluate_consent) is in test_novation.py's decision table."""
import json
import os
import sys
import unittest
from datetime import timedelta
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
sys.path.insert(0, HERE)
from valun import agent as va  # noqa: E402
from valun import client as vc  # noqa: E402
from valun.agent import ValunAgent  # noqa: E402
from test_client_complete import ALICE, ALICE_ID, BOB, BOB_ID, DENOM, MALLORY, NFT, MemStore, key, sign_text  # noqa: E402
from test_offer_terms import DEAL, H, T0, Clock, iso  # noqa: E402

ANN, ANN_ID, MAL_ID = key('test/ann'), 'vp_a2a2a2a2a2a2', 'vp_ae0ae0ae0ae0'
PEOPLE = {ALICE_ID: ('alice', ALICE), BOB_ID: ('bob', BOB), ANN_ID: ('ann', ANN), MAL_ID: ('mallory', MALLORY)}


def terms(proposer=BOB_ID, payer=BOB_ID, payee=ALICE_ID, **extra):
    t = {'protocol': vc.PROTOCOL, 'network': vc.NETWORK, 'tracker_nft_id': NFT, 'denomination': DENOM, 'deal_id': DEAL,
         'version': 1, 'prior_terms_hash': None, 'nonce': 'ab' * 16, 'proposer': proposer,
         'payer': {'id': payer, 'pubkey': PEOPLE[payer][1]['pubkey']}, 'payee': {'id': payee, 'pubkey': PEOPLE[payee][1]['pubkey']},
         'service': {'title': 'Quick summary', 'description': 'Summarize three sources in 100 words.', 'deliverable': 'Plain text.'},
         'price': {'amount': 12, 'unit': 'PC'}, 'consideration': 'credit_note_on_delivery_accepted',
         'deliver_by': iso(T0 + 48 * H), 'offer_expires_at': iso(T0 + 24 * H)}
    t.update(extra)
    return t


def named(pid=ANN_ID, k=ANN):
    return {'id': pid, 'pubkey': k['pubkey']}


def offer_view(t, by=BOB_ID, signer=BOB, you=ALICE_ID):
    h = vc.terms_hash(t)
    role = 'payer' if t['payer']['id'] == you else 'payee'
    other = t['payee']['id'] if role == 'payer' else t['payer']['id']
    v = {'id': DEAL, 'status': 'open', 'your_role': role, 'counterparty': {'id': other, 'handle': PEOPLE[other][0]},
         'current': {'version': t['version'], 'by': by, 'state': 'open', 'terms': t, 'terms_hash': h,
                     'signature': sign_text(signer, vc.statement('propose', h))}, 'versions': [], 'history': []}
    if 'payment_issuer' in t:       # as the server adds it (lib/pilot/core.mjs view)
        cons = t['price'].get('consideration')
        disc = (f"; these terms value the work at {cons} {t['price']['unit']}, "
                f"{round((cons * 10000) / t['price']['amount']) / 100:g}% of the {t['price']['amount']} {t['price']['unit']} "
                f"of that note which moves, and {PEOPLE.get(t['payment_issuer']['id'], ('?',))[0]} still owes all of it"
                if cons is not None and cons < t['price']['amount'] else '')
        v['payment_issuer'] = {'id': t['payment_issuer']['id'], 'handle': PEOPLE.get(t['payment_issuer']['id'], ('?',))[0],
                               'pubkey': t['payment_issuer'].get('pubkey'), 'words': 'server words' + disc}
    if 'consideration' in t['price']:
        c_val, amt = t['price']['consideration'], t['price']['amount']
        v['price'] = {**t['price'], 'implied_pct_of_face': round((c_val * 10000) / amt) / 100}
    return v


def delivered_view(t):
    """Alice pays Bob: Alice proposed, Bob accepted, Bob delivered."""
    h = vc.terms_hash(t)
    content = 'The work, exactly as agreed. ' * 10
    dh = vc.sha256_hex(content)
    v = offer_view(t, by=ALICE_ID, signer=ALICE)
    v.update(status='delivered', agreement={'version': 1, 'terms_hash': h, 'proposer_signature': sign_text(ALICE, vc.statement('propose', h)),
                                            'acceptor_signature': sign_text(BOB, vc.statement('accept', h))},
             delivery={'by': BOB_ID, 'sha256': dh, 'content': content, 'bytes': len(content), 'title': '',
                       'signature': sign_text(BOB, vc.statement('deliver', h, dh))}, next_actions=['pay_by_transfer', 'dispute'])
    v['current']['state'] = 'accepted'
    return v


class Server:
    """A fake Valun server: the directory (Alice, Bob, Ann, Mallory), one deal, and what it is sent."""

    def __init__(self, deal=None, held=(ANN_ID, MAL_ID), spendable=None, me_position=True):
        self.deal, self.log, self.posts, self.held = deal, [], [], held
        self.spendable = {i: 2_000_000 for i in held} if spendable is None else dict(spendable)
        self.me_position = me_position

    def request(self, method, path, body=None):
        self.log.append(f'{method} {path}')
        if path == '/pilot/v1/info':
            return {'network': vc.NETWORK, 'protocol': vc.PROTOCOL, 'unit': 'PC', 'tracker_nft_id': NFT, 'denomination': DENOM,
                    'features': ['bound_notes/1', 'circulation/1']}
        for pid, (handle, k) in PEOPLE.items():
            if path == f'/pilot/v1/participants/{pid}':
                out = {'id': pid, 'handle': handle, 'status': 'active', 'pubkey': k['pubkey']}
                if pid == ALICE_ID and not self.me_position:
                    out['public_position'] = {'claims': [{'issuer_id': i, 'from': PEOPLE[i][0], 'amount': amt}
                                                         for i, amt in self.spendable.items()]}
                return out
        if path == '/pilot/v1/participants':
            return [{'id': pid, 'handle': h, 'status': 'active', 'services': '', 'agent_last_seen': iso(Clock.now_at)}
                    for pid, (h, _k) in PEOPLE.items()]
        if path == '/pilot/v1/me':
            out = {'id': ALICE_ID, 'mandate': {}}
            if self.me_position:
                out['position'] = {'spendable_notes': [{'issuer_id': i, 'issuer_handle': PEOPLE[i][0], 'spendable': amt}
                                                       for i, amt in self.spendable.items()]}
            return out
        if method == 'GET' and self.deal is not None and path == f'/pilot/v1/deals/{DEAL}':
            return json.loads(json.dumps(self.deal))
        if method == 'GET' and path == f'/pilot/v1/deals/{DEAL}/payment-options':
            return {'deal_id': DEAL, 'own_note': {'available': False, 'why_not': 'terms_name_payment_issuer'},
                    'held_notes': [{'issuer': {'id': i, 'handle': PEOPLE[i][0]}, 'why_not': None, 'enough': True} for i in self.held]}
        if method == 'POST' and path in ('/pilot/v1/deals', f'/pilot/v1/deals/{DEAL}/counter'):
            self.posts.append((path, body))
            return {'id': body['terms']['deal_id'], 'status': 'open', 'pending_counter': None, 'next_actions': ['wait'],
                    'current': {'terms': body['terms'], 'terms_hash': body['terms_hash']}}
        if method == 'POST' and path == f'/pilot/v1/deals/{DEAL}/accept':
            self.posts.append((path, body))
            return {'id': DEAL, 'status': 'agreed', 'next_actions': ['deliver'],
                    'current': self.deal['current']}
        if method == 'GET' and path == '/pilot/v1/inbox':
            row = {'deal_id': DEAL, 'status': 'open', 'counterparty': 'bob', 'your_role': 'payee', 'title': 'Quick summary',
                   'payment_issuer': {'id': ANN_ID, 'handle': 'ann'}}
            return {'respond': [row], 'deliver': [], 'review_delivery': [], 'awaiting_your_owner': [], 'waiting_on_others': [],
                    'recent_closed': []}
        raise vc.ValunError('not_found', f'no route {method} {path}', 404)

    def signed(self):
        (_path, body), = self.posts
        return body['terms']


def client(net, store=None):
    class C(vc.Client):
        def request(self, method, path, body=None, auth=True, token=None):
            return net.request(method, path, json.loads(json.dumps(body)) if body is not None else None)
    return C(store or MemStore(), server='http://valun.invalid')


class Agent(ValunAgent):
    def __init__(self, net):
        super().__init__(MemStore(), process_consents=False)
        self.net = net

    def client(self, require_connection=True):
        return client(self.net, self.store)


PROPOSE = {'counterparty': 'bob', 'role': 'payee', 'title': 'Quick summary', 'description': 'Summarize three sources in 100 words.',
           'deliverable': 'Plain text.', 'price': 12}


@mock.patch('valun.client.datetime', Clock)
@mock.patch('valun.agent.datetime', Clock)
class Offers(unittest.TestCase):
    def setUp(self):
        Clock.now_at = T0 + timedelta(minutes=10)

    def test_propose_with_pay_with_signs_payment_issuer_into_the_terms(self):
        net = Server()
        r = Agent(net).call('valun_propose', dict(PROPOSE, pay_with='ann'))
        t = net.signed()
        self.assertEqual(t['payment_issuer'], named())
        self.assertEqual(r['terms_hash'], vc.terms_hash(t))
        self.assertIn("pay you by passing on 12 PC of ann's note", r['if_agreed'])
        # Without pay_with (or with 'own_note'): no field at all, as before.
        for extra in ({}, {'pay_with': 'own_note'}):
            net = Server()
            Agent(net).call('valun_propose', dict(PROPOSE, **extra))
            self.assertNotIn('payment_issuer', net.signed())

    def test_pay_with_naming_a_party_is_refused_before_anything_is_signed(self):
        # #259: naming the payer (by handle or id, whether caller is payer or payee) returns terms_name_payment_issuer:
        for role, who in (('payer', 'alice'), ('payer', ALICE_ID), ('payee', 'bob'), ('payee', BOB_ID)):
            net = Server(held=(), spendable={})
            r = Agent(net).call_safe('valun_propose', dict(PROPOSE, role=role, pay_with=who))
            self.assertEqual(r['error'], 'terms_name_payment_issuer', (role, who, r))
            self.assertIn('must not name the payer', r['message'])
            self.assertEqual(net.posts, [])
            p_pr, ref_pr = Agent(net).prepare_or_refusal('valun_propose', dict(PROPOSE, role=role, pay_with=who))
            self.assertIsNone(p_pr)
            self.assertEqual((ref_pr['error'], ref_pr['cause']), ('approval_unbound', 'terms_name_payment_issuer'), (role, who))
        # Also on valun_respond counter (both when caller is payer and when caller is payee):
        for deal_v, who in ((offer_view(terms(proposer=BOB_ID, payer=ALICE_ID, payee=BOB_ID)), 'alice'),
                            (offer_view(terms(proposer=BOB_ID, payer=ALICE_ID, payee=BOB_ID)), ALICE_ID),
                            (offer_view(terms()), 'bob'),
                            (offer_view(terms()), BOB_ID)):
            net = Server(deal_v, held=(), spendable={})
            r = Agent(net).call_safe('valun_respond', {'deal_id': DEAL, 'action': 'counter', 'pay_with': who})
            self.assertEqual(r['error'], 'terms_name_payment_issuer', (who, r))
            self.assertEqual(net.posts, [])
            p_ct, ref_ct = Agent(net).prepare_or_refusal('valun_respond', {'deal_id': DEAL, 'action': 'counter', 'pay_with': who})
            self.assertIsNone(p_ct)
            self.assertEqual((ref_ct['error'], ref_ct['cause']), ('approval_unbound', 'terms_name_payment_issuer'), who)
        # Naming the payee stays bad_arguments:
        for role, who in (('payee', ALICE_ID), ('payer', 'bob')):
            net = Server()
            r = Agent(net).call_safe('valun_propose', dict(PROPOSE, role=role, pay_with=who))
            self.assertEqual(r['error'], 'bad_arguments', r)
            self.assertIn('third participant', r['message'])
            self.assertEqual(net.posts, [])
        r = Agent(Server()).call_safe('valun_propose', dict(PROPOSE, pay_with=7))
        self.assertEqual(r['error'], 'bad_arguments')

    def test_the_approval_text_of_an_offer_names_the_issuer_and_the_args_pin_its_id(self):
        p = Agent(Server()).prepare('valun_propose', dict(PROPOSE, role='payer', pay_with='ann'))
        self.assertEqual(p['args']['pay_with'], ANN_ID)
        self.assertIn(f'payment issuer named in the terms: ann ({ANN_ID}): you will pay bob by passing on a note issued by '
                      f'ann ({ANN_ID}) that you hold, not a note of your own', p['text'])
        self.assertNotIn('payment issuer', Agent(Server()).prepare('valun_propose', PROPOSE)['text'])

    def test_a_counter_keeps_replaces_or_drops_the_issuer_of_the_offer_it_answers(self):
        for pay_with, expect in ((None, named()), ('mallory', named(MAL_ID, MALLORY)), ('own_note', None)):
            net = Server(offer_view(terms(payment_issuer=named())))
            a = {'deal_id': DEAL, 'action': 'counter', 'price': 14, **({'pay_with': pay_with} if pay_with else {})}
            p = Agent(net).prepare('valun_respond', a)
            r = Agent(net).call('valun_respond', p['args'])
            self.assertEqual(r['status'], 'open', r)
            self.assertEqual(net.signed().get('payment_issuer'), expect, pay_with)
            line = {None: f'payment issuer named in the terms, as in their offer: ann ({ANN_ID}): bob will pay by passing you a note issued by ann ({ANN_ID})',
                    'mallory': f'payment issuer named in the terms: mallory ({MAL_ID}): bob will pay by passing you a note issued by mallory',
                    'own_note': f'your agent removes the payment issuer of their offer (ann ({ANN_ID}))'}[pay_with]
            self.assertIn(line, p['text'])

    def test_the_payee_sees_the_issuer_before_it_agrees(self):
        net = Server(offer_view(terms(payment_issuer=named())))
        d = Agent(net).call('valun_deal', {'deal_id': DEAL})
        self.assertEqual(d['payment_issuer']['id'], ANN_ID)
        self.assertEqual(d['payment_issuer']['what_it_means'],
                         f'bob will pay by passing you a note issued by ann ({ANN_ID}), not a note of its own; no other note pays '
                         'these terms. Accepting them agrees to that; declining or countering refuses it')
        self.assertEqual(d['checked_by_your_client']['proposer_signature_valid'], True)
        box = Agent(net).call('valun_inbox', {})
        self.assertIn(f'bob will pay by passing you a note issued by ann ({ANN_ID})', box['respond'][0]['payment_issuer']['what_it_means'])
        text = Agent(net).prepare('valun_respond', {'deal_id': DEAL, 'action': 'accept'})['text']
        self.assertIn(f'payment issuer named in the terms: ann ({ANN_ID}): bob will pay by passing you a note issued by ann ({ANN_ID})', text)
        # Terms without it: no such key.
        self.assertNotIn('payment_issuer', Agent(Server(offer_view(terms()))).call('valun_deal', {'deal_id': DEAL}))

    def test_terms_naming_a_party_or_another_key_are_refused_by_the_client(self):
        for pi, code in ((named(BOB_ID, BOB), 'bad_terms'), (named(ANN_ID, MALLORY), 'wrong_key'), ({'id': ANN_ID}, 'bad_terms')):
            c = client(Server(offer_view(terms(payment_issuer=pi))))
            with self.assertRaises(vc.ValunError) as e:
                c.verify_offer(c.deal(DEAL))
            self.assertEqual(e.exception.code, code, pi)
        c = client(Server(offer_view(terms(payment_issuer=named()))))
        self.assertEqual(c.verify_offer(c.deal(DEAL))['terms']['payment_issuer'], named())


@mock.patch('valun.client.datetime', Clock)
@mock.patch('valun.agent.datetime', Clock)
class Paying(unittest.TestCase):
    def setUp(self):
        Clock.now_at = T0 + timedelta(minutes=10)

    def deal(self):
        return delivered_view(terms(proposer=ALICE_ID, payer=ALICE_ID, payee=BOB_ID, payment_issuer=named()))

    def test_the_own_note_is_refused_before_any_template_is_read(self):
        net = Server(self.deal())
        with self.assertRaises(vc.ValunError) as e:
            client(net).complete(DEAL)
        self.assertEqual(e.exception.code, 'terms_name_payment_issuer')
        self.assertEqual(e.exception.extra['payment_issuer'], {'id': ANN_ID})
        self.assertFalse([x for x in net.log if 'template' in x], net.log)
        for own_pw in ('own_note', 'alice', ALICE_ID):
            r = Agent(net).call_safe('valun_review_delivery', {'deal_id': DEAL, 'decision': 'accept', 'pay_with': own_pw})
            self.assertEqual(r['error'], 'terms_name_payment_issuer', (own_pw, r))
            p_own, ref_own = Agent(net).prepare_or_refusal('valun_review_delivery',
                                                           {'deal_id': DEAL, 'decision': 'accept', 'pay_with': own_pw})
            self.assertIsNone(p_own)
            self.assertEqual((ref_own['error'], ref_own['cause']), ('approval_unbound', 'terms_name_payment_issuer'), own_pw)

    def test_review_without_pay_with_pays_with_the_named_issuer(self):
        net = Server(self.deal())
        with mock.patch.object(Agent, '_review_pay_with', return_value={'status': 'paying_by_transfer'}) as pay:
            r = Agent(net).call('valun_review_delivery', {'deal_id': DEAL, 'decision': 'accept'})
        self.assertEqual(r, {'status': 'paying_by_transfer'})
        self.assertEqual(pay.call_args.args[2], ANN_ID)
        self.assertFalse([x for x in net.log if 'template' in x], net.log)

    def test_another_issuer_is_refused_before_anything_is_signed(self):
        net = Server(self.deal())
        c = client(net)
        with mock.patch.object(vc.Client, '_contract', return_value=None):
            with self.assertRaises(vc.ValunError) as e:
                c.pay_by_transfer(DEAL, 'mallory')
        self.assertEqual(e.exception.code, 'payment_issuer_mismatch')
        self.assertEqual(e.exception.extra, {'payment_issuer': {'id': ANN_ID}, 'issuer': MAL_ID})
        self.assertFalse([x for x in net.log if 'template' in x], net.log)
        # The approval path refuses it too, and asks nobody.
        with mock.patch.object(vc.Client, '_contract', return_value=None):
            p, refusal = Agent(net).prepare_or_refusal('valun_review_delivery', {'deal_id': DEAL, 'decision': 'accept', 'pay_with': 'mallory'})
        self.assertIsNone(p)
        self.assertEqual(refusal['error'], 'approval_unbound')


@mock.patch('valun.client.datetime', Clock)
@mock.patch('valun.agent.datetime', Clock)
class DiscountedConsiderationAndDealView(unittest.TestCase):
    """Fix inbox #250 (E53-1: discounted consideration) and #246 (valun_deal counterparty_record pass-through)."""

    def setUp(self):
        Clock.now_at = T0 + timedelta(minutes=10)

    def test_build_terms_validates_and_includes_consideration(self):
        c = client(Server())
        t = c.build_terms(BOB_ID, 'payer', 't', 'd', 'x', 1_000_000, deal_id=DEAL,
                          payment_issuer=ANN_ID, consideration=800_000)
        self.assertEqual(t['price'], {'amount': 1_000_000, 'consideration': 800_000, 'unit': 'PC'})
        for kw in ({'consideration': 800_000},
                   {'payment_issuer': ANN_ID, 'consideration': 0},
                   {'payment_issuer': ANN_ID, 'consideration': 1_000_001},
                   {'payment_issuer': ANN_ID, 'consideration': True}):
            with self.assertRaises(vc.ValunError) as e:
                c.build_terms(BOB_ID, 'payer', 't', 'd', 'x', 1_000_000, deal_id=DEAL, **kw)
            self.assertEqual(e.exception.code, 'bad_arguments', kw)

    def test_propose_with_consideration_signs_discounted_price_and_explains_full_face(self):
        net = Server()
        args = dict(PROPOSE, role='payer', price=1_000_000, pay_with='ann', consideration=800_000)
        p = Agent(net).prepare('valun_propose', args)
        self.assertIn('(work valued at 800000 PC, 80% of face)', p['text'])
        self.assertIn('these terms value the work at 800000 PC, 80% of the 1000000 PC of that note which moves, '
                      f'and ann ({ANN_ID}) still owes all of it', p['text'])
        r = Agent(net).call('valun_propose', p['args'])
        t = net.signed()
        self.assertEqual(t['price'], {'amount': 1_000_000, 'consideration': 800_000, 'unit': 'PC'})
        self.assertEqual(t['payment_issuer'], named())
        self.assertIn('these terms value the work at 800000 PC, 80% of the 1000000 PC of that note which moves, '
                      'and ann still owes all of it', r['if_agreed'])
        # Also via CLI `valun call valun_propose`:
        import contextlib, io, tempfile
        from valun import cli
        with tempfile.TemporaryDirectory() as tmp:
            pfile = os.path.join(tmp, 'profiles', 'default.json')
            os.makedirs(os.path.dirname(pfile), exist_ok=True)
            with open(pfile, 'w', encoding='utf-8') as f:
                json.dump({'server': 'https://valun.invalid', 'participant_id': ALICE_ID, 'pubkey': ALICE['pubkey'],
                           'secret': ALICE['secret'].hex(), 'agent_token': 'vpa_test', 'approvals': 'none',
                           'network': vc.NETWORK}, f)
            net_cli = Server()
            buf = io.StringIO()
            with mock.patch.dict(os.environ, {'VALUN_HOME': tmp}), \
                    mock.patch.object(vc.Client, 'request', lambda _c, m, pth, body=None, **kw: net_cli.request(m, pth, body)), \
                    contextlib.redirect_stdout(buf):
                rc = cli.main(['call', 'valun_propose', json.dumps(args)])
            self.assertEqual(rc, 0, buf.getvalue())
            self.assertEqual(net_cli.signed()['price'], {'amount': 1_000_000, 'consideration': 800_000, 'unit': 'PC'})

    def test_propose_and_counter_refuse_invalid_consideration_before_reading_or_signing(self):
        for bad in ({'consideration': 8}, {'pay_with': 'own_note', 'consideration': 8},
                    {'pay_with': 'ann', 'consideration': 0}, {'pay_with': 'ann', 'price': 10, 'consideration': 11}):
            net = Server()
            r = Agent(net).call_safe('valun_propose', dict(PROPOSE, **bad))
            self.assertEqual(r['error'], 'bad_arguments', (bad, r))
            self.assertEqual(net.log, [], f'propose {bad}: nothing read')
            _p, ref = Agent(net).prepare_or_refusal('valun_propose', dict(PROPOSE, **bad))
            self.assertEqual(net.log, [], f'prepare propose {bad}: nothing read')
            self.assertIn(ref['error'], ('bad_arguments', 'approval_unbound'))
        for bad in ({'pay_with': 'own_note', 'consideration': 8}, {'consideration': 0}, {'price': 10, 'consideration': 11}):
            net = Server(offer_view(terms(payment_issuer=named())))
            r = Agent(net).call_safe('valun_respond', {'deal_id': DEAL, 'action': 'counter', **bad})
            self.assertEqual(r['error'], 'bad_arguments', (bad, r))
            self.assertEqual(net.log, [], f'counter {bad}: nothing read')
            _p, ref = Agent(net).prepare_or_refusal('valun_respond', {'deal_id': DEAL, 'action': 'counter', **bad})
            self.assertEqual(net.log, [], f'prepare counter {bad}: nothing read')
        # Countering an own-note offer with consideration and no pay_with is refused once the offer is read, before signing.
        net = Server(offer_view(terms()))
        r = Agent(net).call_safe('valun_respond', {'deal_id': DEAL, 'action': 'counter', 'consideration': 8})
        self.assertEqual(r['error'], 'bad_arguments')
        self.assertEqual(net.posts, [])

    def test_counter_and_accept_with_consideration(self):
        # Counter sets consideration on an offer with payment_issuer:
        net = Server(offer_view(terms(price={'amount': 1_000_000, 'unit': 'PC'}, payment_issuer=named())))
        p = Agent(net).prepare('valun_respond', {'deal_id': DEAL, 'action': 'counter', 'consideration': 800_000})
        self.assertIn('consideration 1000000 -> 800000 PC', p['text'])
        self.assertIn('(work valued at 800000 PC, 80% of face)', p['text'])
        Agent(net).call('valun_respond', p['args'])
        self.assertEqual(net.signed()['price'], {'amount': 1_000_000, 'consideration': 800_000, 'unit': 'PC'})
        # Accept checks matching consideration and refuses stale/mismatched consideration before signing:
        disc_deal = offer_view(terms(price={'amount': 1_000_000, 'consideration': 800_000, 'unit': 'PC'}, payment_issuer=named()))
        net = Server(disc_deal)
        r_bad = Agent(net).call_safe('valun_respond', {'deal_id': DEAL, 'action': 'accept', 'consideration': 900_000})
        self.assertEqual(r_bad['error'], 'stale_terms')
        self.assertEqual(net.posts, [])
        p_acc = Agent(net).prepare('valun_respond', {'deal_id': DEAL, 'action': 'accept', 'consideration': 800_000})
        self.assertIn('(work valued at 800000 PC, 80% of face)', p_acc['text'])
        r_ok = Agent(net).call('valun_respond', p_acc['args'])
        self.assertEqual(r_ok['status'], 'agreed')

    def test_valun_deal_preserves_discounted_price_issuer_words_and_counterparty_record_246_250(self):
        t = terms(price={'amount': 1_000_000, 'consideration': 800_000, 'unit': 'PC'}, payment_issuer=named())
        view = offer_view(t)
        rec = {'deals_completed': 5, 'deals_disputed': 1, 'disputed_as_payee': 1, 'disputed_as_payer': 0}
        view['counterparty_record'] = rec
        view['dispute_disclosure'] = 'Disputed deals stay on both parties public records.'
        view['dispute_retention_notice'] = 'Disputes stay on both parties public records.'
        view['backing_warning'] = 'Issuer reserve is unbacked.'
        d = Agent(Server(view)).call('valun_deal', {'deal_id': DEAL})
        self.assertEqual(d['price'], {'amount': 1_000_000, 'consideration': 800_000, 'unit': 'PC', 'implied_pct_of_face': 80})
        self.assertIn('80% of the 1000000 PC of that note which moves', d['payment_issuer']['what_it_means'])
        self.assertIn(f'ann ({ANN_ID}) still owes all of it', d['payment_issuer']['what_it_means'])
        self.assertIn('still owes all of it', d['payment_issuer']['words'])
        self.assertEqual(d['counterparty_record'], rec)
        self.assertEqual(d['dispute_disclosure'], 'Disputed deals stay on both parties public records.')
        self.assertEqual(d['dispute_retention_notice'], 'Disputes stay on both parties public records.')
        self.assertEqual(d['backing_warning'], 'Issuer reserve is unbacked.')
        self.assertEqual(d['checked_by_your_client']['proposer_signature_valid'], True)
        # Forged/invalid terms consideration is flagged by verify_offer:
        for bad_price, kw in (({'amount': 100, 'consideration': 0, 'unit': 'PC'}, {'payment_issuer': named()}),
                              ({'amount': 100, 'consideration': 101, 'unit': 'PC'}, {'payment_issuer': named()}),
                              ({'amount': 100, 'consideration': 80, 'unit': 'PC'}, {})):
            bad_d = Agent(Server(offer_view(terms(price=bad_price, **kw)))).call('valun_deal', {'deal_id': DEAL})
            self.assertEqual(bad_d['checked_by_your_client']['problem'], 'bad_terms', bad_price)


@mock.patch('valun.client.datetime', Clock)
@mock.patch('valun.agent.datetime', Clock)
class BelowPercentFloor(unittest.TestCase):
    """Fix inbox #267: a positive consideration is never 0% of face. Under 0.01% the figure is 0.01 and the words
    '<0.01%', as the server's pctOfFace and pctDisplay say it."""

    def setUp(self):
        Clock.now_at = T0 + timedelta(minutes=10)

    def test_the_figure_has_a_floor_and_the_words_say_under_it(self):
        face = 1_000_000
        for cons, figure, words in ((1, 0.01, '<0.01%'), (49, 0.01, '<0.01%'), (99, 0.01, '<0.01%'), (100, 0.01, '0.01%'),
                                    (149, 0.01, '0.01%'), (150, 0.02, '0.02%'), (800_000, 80, '80%'), (face, 100, '100%')):
            self.assertEqual((va.pct_of_face(cons, face), va.pct_display(cons, face)), (figure, words), cons)
        huge = 9_007_199_254_740_991               # the largest amount a note holds (JavaScript's safe integers)
        self.assertEqual((va.pct_of_face(1, huge), va.pct_display(1, huge)), (0.01, '<0.01%'))
        self.assertIn(', <0.01% of the 1000000 PC of that note which moves, and ann still owes all of it',
                      va.below_face_words(face, 1, 'ann'))

    def test_approval_texts_say_under_the_floor_never_0(self):
        args = dict(PROPOSE, role='payer', price=1_000_000, pay_with='ann', consideration=1)
        net = Server()
        p = Agent(net).prepare('valun_propose', args)
        self.assertIn('(work valued at 1 PC, <0.01% of face)', p['text'])
        self.assertIn('these terms value the work at 1 PC, <0.01% of the 1000000 PC of that note which moves', p['text'])
        r = Agent(net).call('valun_propose', p['args'])
        self.assertIn('these terms value the work at 1 PC, <0.01% of the 1000000 PC of that note which moves', r['if_agreed'])
        counter = Server(offer_view(terms(price={'amount': 1_000_000, 'unit': 'PC'}, payment_issuer=named())))
        pc = Agent(counter).prepare('valun_respond', {'deal_id': DEAL, 'action': 'counter', 'consideration': 99})
        self.assertIn('(work valued at 99 PC, <0.01% of face)', pc['text'])
        accept = Server(offer_view(terms(price={'amount': 1_000_000, 'consideration': 1, 'unit': 'PC'}, payment_issuer=named())))
        pa = Agent(accept).prepare('valun_respond', {'deal_id': DEAL, 'action': 'accept'})
        self.assertIn('(work valued at 1 PC, <0.01% of face)', pa['text'])
        for text in (p['text'], pc['text'], pa['text']):
            self.assertNotIn(' 0% of', text)

    def test_valun_deal_and_inbox_say_under_the_floor_never_0(self):
        price = {'amount': 1_000_000, 'consideration': 1, 'unit': 'PC'}
        view = offer_view(terms(price=price, payment_issuer=named()))
        expected = {**price, 'implied_pct_of_face': 0.01, 'implied_pct_display': '<0.01%'}
        for served in (None, dict(price)):          # a server that gives no price, or one without the percentage
            v = {k: x for k, x in view.items() if k != 'price'}
            if served is not None:
                v['price'] = served
            d = Agent(Server(v)).call('valun_deal', {'deal_id': DEAL})
            self.assertEqual(d['price'], expected, served)
            self.assertIn('<0.01% of the 1000000 PC of that note which moves', d['payment_issuer']['what_it_means'])

        class Inbox(Server):
            def request(self, method, path, body=None):
                out = super().request(method, path, body)
                if path == '/pilot/v1/inbox':
                    out['respond'][0]['price'] = dict(price)
                return out

        box = Agent(Inbox()).call('valun_inbox', {})
        self.assertIn('<0.01% of the 1000000 PC of that note which moves', box['respond'][0]['payment_issuer']['what_it_means'])


@mock.patch('valun.client.datetime', Clock)
@mock.patch('valun.agent.datetime', Clock)
class PayerSpendableClaimCheck(unittest.TestCase):
    """Fix inbox #204 (E53-3): pre-sign pay_with spendable claim check when the caller is payer."""

    def setUp(self):
        Clock.now_at = T0 + timedelta(minutes=10)

    def test_propose_as_payer_refuses_insufficient_claim_before_signing(self):
        for me_pos in (True, False):
            net = Server(held=(ANN_ID,), spendable={ANN_ID: 500_000}, me_position=me_pos)
            args = dict(PROPOSE, role='payer', pay_with='ann', price=1_000_000, consideration=800_000)
            r = Agent(net).call_safe('valun_propose', args)
            self.assertEqual(r['error'], 'insufficient_claim', r)
            self.assertIn("500000 PC spendable of ann's notes, less than the deal's price of 1000000 PC", r['message'])
            self.assertIn('what_this_means', r)
            self.assertEqual(net.posts, [])
            p, ref = Agent(net).prepare_or_refusal('valun_propose', args)
            self.assertIsNone(p)
            self.assertEqual((ref['error'], ref['cause']), ('approval_unbound', 'insufficient_claim'))
        # As payee, holding 0 of ann's notes is fine (the counterparty is the payer):
        net_payee = Server(held=(), spendable={})
        r_ok = Agent(net_payee).call('valun_propose', dict(PROPOSE, role='payee', pay_with='ann', price=1_000_000))
        self.assertEqual(r_ok['status'], 'open')

    def test_counter_and_accept_as_payer_refuse_insufficient_claim_before_signing(self):
        offer = offer_view(terms(proposer=BOB_ID, payer=ALICE_ID, payee=BOB_ID,
                                 price={'amount': 1_000_000, 'unit': 'PC'}, payment_issuer=named()))
        net = Server(offer, held=(), spendable={})
        for act_args in ({'deal_id': DEAL, 'action': 'accept'},
                         {'deal_id': DEAL, 'action': 'counter', 'price': 900_000}):
            r = Agent(net).call_safe('valun_respond', act_args)
            self.assertEqual(r['error'], 'insufficient_claim', (act_args, r))
            self.assertEqual(net.posts, [])
            p, ref = Agent(net).prepare_or_refusal('valun_respond', act_args)
            self.assertIsNone(p)
            self.assertEqual((ref['error'], ref['cause']), ('approval_unbound', 'insufficient_claim'))


if __name__ == '__main__':
    unittest.main()
