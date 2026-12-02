"""Guarantees in the client and the agent tools (fix inbox #18), against a fake Valun server and tracker (offline, real
signatures): what a backer offers and signs, what a creditor checks before it accepts or calls, and how a backer honors
a call with its own bound credit note, checked and written ahead as a deal's note is (PROTOCOL.md 19). The fake server
verifies every statement and note signature the way the real one does."""
import hashlib
import json
import os
import sys
import time
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'src'))
from valun import agent as va  # noqa: E402
from valun import basis as vb  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import records  # noqa: E402

NFT = '6869a94d5e9f95ac25e73164f9a4e9fe57d710c0794dfa13367ca2d96353a0fa'
DENOM = 'token:' + hashlib.sha256(b'valun-pilot-credit/1').hexdigest()
SERVER = 'http://valun.invalid'
NOVATION = {'transfer_ms': 999, 'setoff_ms': 998, 'bound_note_ms': 997, 'reserved_ms': [995, 996, 997, 998, 999], 'max_age_ms': 3600000,
            'transfer_ttl_ms': 1200000, 'setoff_ttl_ms': 1800000, 'fallback_margin_ms': 60000, 'tracker_build': 'valun-circulating-credit/4',
            'transfer_version': 4, 'bound_note_version': 3, 'prior_ack': 'basis/prior-ack/1'}


def key(label):
    s = (int(hashlib.sha256(label.encode()).hexdigest(), 16) % (vb.N - 1)) + 1
    secret = s.to_bytes(32, 'big')
    return {'secret': secret, 'pubkey': vb.public_key(secret).hex()}


BOB, ALICE, CHARLIE, DAVE, MALLORY = key('test/g-bob'), key('test/g-alice'), key('test/g-charlie'), key('test/g-dave'), key('test/g-mallory')
IDS = {'bob': 'vp_b0b0b0b0b0b0', 'alice': 'vp_a1a1a1a1a1a1', 'charlie': 'vp_c3c3c3c3c3c3', 'dave': 'vp_d4d4d4d4d4d4'}
KEYS = {'bob': BOB, 'alice': ALICE, 'charlie': CHARLIE, 'dave': DAVE}


def sign_text(k, text):
    return vb.sign(text.encode('utf-8'), k['secret'], bytes.fromhex(k['pubkey'])).hex()


def text_ok(k_pub, text, sig):
    return vb.verify(bytes.fromhex(sig), text.encode('utf-8'), bytes.fromhex(k_pub))


class MemStore:
    def __init__(self, who):
        self.who = who
        self.state = {'server': SERVER, 'participant_id': IDS[who], 'pubkey': KEYS[who]['pubkey'], 'issued': {},
                      'pins': {'tracker_nft_id': NFT, 'denomination': DENOM}}
        self.saves = 0

    def secret(self):
        return KEYS[self.who]['secret'].hex()

    def token(self):
        return f'vpa_{self.who}'

    def save(self):
        self.saves += 1

    def save_credentials(self, *_a):
        pass


class World:
    """A fake server: guarantees, the directory, a tracker of edges, and statement checks as lib/pilot/guarantees.mjs."""

    def __init__(self, features=('bound_notes/1', 'circulation/1', 'guarantees/1')):
        self.features = list(features)
        self.g = {}                     # guarantee id -> server view (with 'terms', 'offer', 'calls', ...)
        self.tracker = {}               # pair -> {total, timestamp, signature}
        self.owed = 0                   # what alice owes charlie on the tracker (the server's figure)
        self.log = []
        self.honor_answer = None        # force the honor answer: ('state', s) or ('error', status, code)
        self.template_patch = {}
        self.keys = dict(KEYS)
        self.statuses = {h: 'active' for h in IDS}
        self.view_patch = {}
        self.holder_covered = {}
        self.released_holders = set()
        self.omit_call_holder = False
        self.deals = {}

    def info(self):
        return {'network': vc.NETWORK, 'protocol': vc.PROTOCOL, 'unit': 'PC', 'tracker_nft_id': NFT, 'denomination': DENOM,
                'features': self.features, 'novation': NOVATION}

    def view(self, g, who):
        out = json.loads(json.dumps(g))
        claimed = sum(c['amount'] for c in g['calls'] if c['state'] in ('open', 'issuing', 'failed', 'honored'))
        portable = g['terms'].get('protocol') == 'valun-guarantee/2' and g['terms'].get('scope') == 'current_holder_of_deal'
        role = next((r for r in ('backer', 'issuer', 'creditor') if g['terms'][r]['id'] == IDS[who]), None)
        if role is None and portable and who in self.holder_covered:
            role = 'holder'
        if portable:
            covered = 0 if who in self.released_holders else self.holder_covered.get(who, self.owed if role == 'creditor' else 0)
            claimed_by_who = sum(c['amount'] for c in g['calls'] if c.get('by') == IDS[who] and c['state'] in ('open', 'issuing', 'failed', 'honored'))
            callable_now = (max(0, min(g['terms']['cap']['amount'] - claimed, covered - claimed_by_who))
                            if g['state'] == 'active' and role in ('creditor', 'holder')
                            and not any(c['state'] in ('open', 'failed') and c.get('by') == IDS[who] for c in g['calls']) else 0)
            out.update(scope=g['terms']['scope'], origin_deal_id=g['terms']['origin_deal_id'], follows_note_transfers=True,
                       portable_backing={'scope': 'current_holder_of_deal', 'origin_deal_id': g['terms']['origin_deal_id'], 'allocation': 'fifo'})
            if role in ('creditor', 'holder'):
                out['your_covered_units'] = covered
        else:
            callable_now = (max(0, min(g['terms']['cap']['amount'] - claimed, self.owed - claimed))
                            if g['state'] == 'active' and not any(c['state'] in ('open', 'failed') for c in g['calls']) else 0)
        out.update(your_role=role,
                   claimed=claimed, honored=sum(c['amount'] for c in g['calls'] if c['state'] == 'honored'),
                   issuer_owes_creditor=self.owed, honor_within_hours=g['terms']['honor_within_hours'],
                   callable_now=callable_now)
        out.update(self.view_patch)
        return out

    def handle(self, who, method, path, body=None):
        self.log.append(f'{method} {path}')
        if method == 'GET' and path == '/pilot/v1/info':
            return self.info()
        if method == 'GET' and path == '/pilot/v1/participants':
            return [{'id': IDS[h], 'handle': h, 'status': self.statuses[h],
                     'pubkey': self.keys[h]['pubkey'] if self.keys.get(h) else None} for h in IDS]
        for h in IDS:
            if method == 'GET' and path == f'/pilot/v1/participants/{IDS[h]}':
                return {'id': IDS[h], 'handle': h, 'status': self.statuses[h],
                        'pubkey': self.keys[h]['pubkey'] if self.keys.get(h) else None}
        for did, dv in self.deals.items():
            if method == 'GET' and path == f'/pilot/v1/deals/{did}':
                return json.loads(json.dumps(dv))
        if method == 'GET' and path == '/pilot/v1/guarantees':
            return [self.view(g, who) for g in self.g.values()
                    if IDS[who] in (g['terms'][r]['id'] for r in ('backer', 'issuer', 'creditor'))
                    or (g['terms'].get('scope') == 'current_holder_of_deal' and who in self.holder_covered)]
        if method == 'POST' and path == '/pilot/v1/guarantees':
            t, h = body['terms'], body['terms_hash']
            assert vc.terms_hash(t) == h and text_ok(self.keys[who]['pubkey'], vc.statement('guarantee-offer', h), body['signature'])
            g = {'guarantee_id': t['guarantee_id'], 'state': 'offered', 'terms': t, 'terms_hash': h, 'calls': [],
                 'offer': {'by': IDS[who], 'signature': body['signature']}, 'backer': {'id': t['backer']['id'], 'handle': 'bob'},
                 'issuer': {'id': t['issuer']['id'], 'handle': 'alice'}, 'creditor': {'id': t['creditor']['id'], 'handle': 'charlie'}}
            self.g[g['guarantee_id']] = g
            return self.view(g, who)
        parts = path.split('?')[0].split('/')
        if len(parts) >= 5 and parts[3] == 'guarantees' and parts[4] in self.g:
            g = self.g[parts[4]]
            h = g['terms_hash']
            rest = parts[5:]
            if method == 'GET' and not rest:
                return self.view(g, who)
            if method == 'POST' and rest in (['accept'], ['release'], ['withdraw']):
                kind = {'accept': 'guarantee-accept', 'release': 'guarantee-release', 'withdraw': 'guarantee-withdraw'}[rest[0]]
                if body['terms_hash'] != h or not text_ok(self.keys[who]['pubkey'], vc.statement(kind, h), body['signature']):
                    raise vc.ValunError('bad_signature', 'does not verify', 403)
                if rest == ['release'] and g['terms'].get('scope') == 'current_holder_of_deal' and IDS[who] != g['terms']['creditor']['id']:
                    self.released_holders.add(who)
                else:
                    g['state'] = {'accept': 'active', 'release': 'released', 'withdraw': 'withdrawn'}[rest[0]]
                return self.view(g, who)
            if method == 'POST' and rest == ['decline']:
                assert text_ok(self.keys[who]['pubkey'], vc.statement('guarantee-decline', h, vc.sha256_hex(body['reason'])), body['signature'])
                g['state'] = 'declined'
                return self.view(g, who)
            if method == 'POST' and rest == ['calls']:
                assert text_ok(self.keys[who]['pubkey'], vc.statement('guarantee-call', h, body['call_id'], str(body['amount'])), body['signature'])
                call_entry = {'call_id': body['call_id'], 'amount': body['amount'], 'state': 'open', 'signature': body['signature'],
                              'by': IDS[who], 'honor_by': '2099-01-01T00:00:00.000Z', 'overdue': False}
                if g['terms'].get('scope') == 'current_holder_of_deal' and not self.omit_call_holder:
                    call_entry['holder'] = {'id': IDS[who], 'handle': who}
                g['calls'].append(call_entry)
                return self.view(g, who)
            if len(rest) == 3 and rest[0] == 'calls' and rest[2] in ('note-template', 'honor'):
                c = next(x for x in g['calls'] if x['call_id'] == rest[1])
                backer_cur = self.keys['bob']
                caller_handle = next((k for k, pid in IDS.items() if pid == c.get('by')), 'charlie')
                creditor_cur = self.keys[caller_handle]
                pair = f"{backer_cur['pubkey']}>{creditor_cur['pubkey']}"
                cur = self.tracker.get(pair)
                if method == 'GET':
                    now = int(time.time() * 1000)
                    ts = (now - 1500) - (now - 1500 - 997) % 1000
                    while cur and ts <= cur['timestamp']:
                        ts += 1000
                    prior = cur['total'] if cur else 0
                    tpl = {'guarantee_id': g['guarantee_id'], 'call_id': c['call_id'], 'terms_hash': h, 'amount': c['amount'],
                           'issuer_pubkey': backer_cur['pubkey'], 'recipient_pubkey': creditor_cur['pubkey'], 'prior_total': prior, 'total': prior + c['amount'],
                           'timestamp': ts, 'tracker_nft_id': NFT, 'denomination': DENOM, 'message_hex': '00',
                           'prior_note': dict(cur) if cur else None, 'prior_timestamp': cur['timestamp'] if cur else 0, 'prior_message_hex': '00'}
                    tpl.update(self.template_patch)
                    return tpl
                if self.honor_answer and self.honor_answer[0] == 'error':
                    raise vc.ValunError(self.honor_answer[2], 'forced', self.honor_answer[1])
                n = body['credit_note']
                prior, prior_ts = (cur['total'], cur['timestamp']) if cur else (0, 0)
                assert text_ok(backer_cur['pubkey'], vc.statement('guarantee-honor', h, c['call_id'], str(c['amount'])), body['signature'])
                assert vc.verify_note(backer_cur['pubkey'], creditor_cur['pubkey'], n['total'], n['timestamp'], n['signature'], NFT, DENOM)
                pa = vb.prior_ack_message(bytes.fromhex(backer_cur['pubkey']), bytes.fromhex(creditor_cur['pubkey']), prior, prior_ts, n['timestamp'],
                                          bytes.fromhex(NFT), DENOM)
                assert vb.verify(bytes.fromhex(n['prior_signature']), pa, bytes.fromhex(backer_cur['pubkey']))
                assert n['total'] == prior + c['amount'] and n['prior_total'] == prior and n['prior_timestamp'] == prior_ts
                state = self.honor_answer[1] if self.honor_answer else 'honored'
                c['state'] = state
                if state == 'honored':
                    self.tracker[pair] = {'total': n['total'], 'timestamp': n['timestamp'], 'signature': n['signature']}
                return self.view(g, who)
        raise vc.ValunError('not_found', f'no route {method} {path}', 404)


class WorldClient(vc.Client):
    def __init__(self, world, store):
        super().__init__(store, server=SERVER)
        self.world = world

    def request(self, method, path, body=None, auth=True, token=None):
        return self.world.handle(self.store.who, method, path, json.loads(json.dumps(body)) if body is not None else None)


def client(w, who):
    return WorldClient(w, MemStore(who))


def offered(w, **kw):
    """bob offers a guarantee of alice's debt to charlie; returns its id."""
    r = client(w, 'bob').offer_guarantee(IDS['alice'], IDS['charlie'], kw.pop('cap', 5), kw.pop('due_in_hours', 0), **kw)
    return r['guarantee_id']


class Offer(unittest.TestCase):
    def test_terms_name_the_three_registered_keys_and_are_signed(self):
        w = World()
        gid = offered(w, callable_for_hours=1, offer_valid_hours=24, note='for alice')
        g = w.g[gid]
        t = g['terms']
        self.assertEqual(t['protocol'], 'valun-guarantee/1')
        self.assertEqual((t['backer']['pubkey'], t['issuer']['pubkey'], t['creditor']['pubkey']), (BOB['pubkey'], ALICE['pubkey'], CHARLIE['pubkey']))
        self.assertEqual((t['cap'], t['covers'], t['honor_within_hours'], t['note']), ({'amount': 5, 'unit': 'PC'}, 'issuer_debt_to_creditor', 24, 'for alice'))
        self.assertEqual(t['offer_expires_at'], t['expires_at'], 'the offer never stays open past the expiry')
        self.assertRegex(gid, r'^vg_[0-9a-f]{16}$')

    def test_bad_arguments_and_a_server_without_guarantees_sign_nothing(self):
        w = World()
        c = client(w, 'bob')
        for kw in ({'cap': 0}, {'due_in_hours': -1}, {'callable_for_hours': 0}, {'honor_within_hours': 200}):
            args = dict({'cap': 5, 'due_in_hours': 0}, **kw)
            with self.assertRaises(vc.ValunError) as e:
                c.offer_guarantee(IDS['alice'], IDS['charlie'], args.pop('cap'), args.pop('due_in_hours'), **args)
            self.assertEqual(e.exception.code, 'bad_arguments', kw)
        with self.assertRaises(vc.ValunError) as e:
            c.offer_guarantee(IDS['charlie'], IDS['charlie'], 5, 0)
        self.assertEqual(e.exception.code, 'bad_arguments')
        w.features = ['bound_notes/1', 'circulation/1']
        with self.assertRaises(vc.ValunError) as e:
            client(w, 'bob').offer_guarantee(IDS['alice'], IDS['charlie'], 5, 0)
        self.assertEqual(e.exception.code, 'feature_unavailable')
        self.assertEqual(w.g, {})


class DealMode(unittest.TestCase):
    """Fix inbox #29: a guarantee that names the deals it backs (covers issuer_payment_for_deals)."""
    DEALS = ['vd_' + '1' * 16, 'vd_' + '2' * 16]

    def test_the_terms_name_the_deals_and_the_creditor_accepts_them(self):
        w = World()
        gid = offered(w, deals=list(self.DEALS))
        t = w.g[gid]['terms']
        self.assertEqual((t['covers'], t['deals']), ('issuer_payment_for_deals', self.DEALS))
        self.assertEqual(client(w, 'charlie').accept_guarantee(gid)['state'], 'active')

    def test_bad_deal_lists_sign_nothing(self):
        w = World()
        c = client(w, 'bob')
        for deals in ([], ['vd_123'], [self.DEALS[0], self.DEALS[0]], ['vd_' + '1' * 16] * 11, 'vd_' + '1' * 16, [7]):
            with self.assertRaises(vc.ValunError) as e:
                c.offer_guarantee(IDS['alice'], IDS['charlie'], 5, 0, deals=deals)
            self.assertEqual(e.exception.code, 'bad_arguments', deals)
        self.assertEqual(w.g, {})

    def test_the_creditor_refuses_deals_in_the_floating_mode_and_a_deal_mode_without_them(self):
        for tamper in (lambda g: _rehash(g, deals=['vd_' + '3' * 16]),
                       lambda g: (_rehash(g, covers='issuer_payment_for_deals'))):
            w = World()
            gid = offered(w)
            tamper(w.g[gid])
            with self.assertRaises(vc.ValunError) as e:
                client(w, 'charlie').accept_guarantee(gid)
            self.assertEqual(e.exception.code, 'bad_terms')
            self.assertEqual(w.g[gid]['state'], 'offered')


class CreditorChecks(unittest.TestCase):
    def test_accept_checks_the_terms_and_the_backers_signature_first(self):
        for tamper, code in ((lambda g: g['terms'].update(cap={'amount': 50, 'unit': 'PC'}), 'hash_mismatch'),
                             (lambda g: g['offer'].update(signature=sign_text(MALLORY, vc.statement('guarantee-offer', g['terms_hash']))), 'bad_signature'),
                             (lambda g: _rehash(g, network='valun-testnet-1'), 'wrong_network'),
                             (lambda g: _rehash(g, covers='anything'), 'bad_terms'),
                             (lambda g: _rehash(g, creditor={'id': IDS['alice'], 'pubkey': ALICE['pubkey']}), 'not_a_party')):
            w = World()
            gid = offered(w)
            tamper(w.g[gid])
            with self.assertRaises(vc.ValunError) as e:
                client(w, 'charlie').accept_guarantee(gid)
            self.assertEqual(e.exception.code, code)
            self.assertEqual(w.g[gid]['state'], 'offered', code)
        w = World()
        gid = offered(w)
        with self.assertRaises(vc.ValunError) as e:
            client(w, 'charlie').accept_guarantee(gid, expected_terms_hash='ab' * 32)
        self.assertEqual(e.exception.code, 'stale_terms')
        self.assertEqual(client(w, 'charlie').accept_guarantee(gid)['state'], 'active')

    def test_call_claims_what_is_callable_and_nothing_when_nothing_is(self):
        w = World()
        gid = offered(w, cap=5)
        client(w, 'charlie').accept_guarantee(gid)
        with self.assertRaises(vc.ValunError) as e:
            client(w, 'charlie').call_guarantee(gid)
        self.assertEqual(e.exception.code, 'nothing_callable')
        w.owed = 7
        r = client(w, 'charlie').call_guarantee(gid)
        self.assertEqual([(c['amount'], c['state']) for c in r['calls']], [(5, 'open')], 'the cap, though alice owes 7')
        with self.assertRaises(vc.ValunError) as e:
            client(w, 'bob').call_guarantee(gid)
        self.assertEqual(e.exception.code, 'not_a_party')


def _rehash(g, **changes):
    g['terms'].update(changes)
    g['terms_hash'] = vc.terms_hash(g['terms'])
    g['offer']['signature'] = sign_text(BOB, vc.statement('guarantee-offer', g['terms_hash']))


def called(w, cap=5, owed=7, amount=None):
    gid = offered(w, cap=cap)
    client(w, 'charlie').accept_guarantee(gid)
    w.owed = owed
    client(w, 'charlie').call_guarantee(gid, amount)
    return gid


class Honor(unittest.TestCase):
    PAIR = f"{BOB['pubkey']}>{CHARLIE['pubkey']}"

    def test_a_bound_note_for_exactly_the_call_is_written_ahead_then_confirmed(self):
        w = World()
        gid = called(w)
        s = MemStore('bob')
        r = WorldClient(w, s).honor_guarantee(gid)
        self.assertEqual([c['state'] for c in r['calls']], ['honored'])
        edge = w.tracker[self.PAIR]
        self.assertEqual((edge['total'], edge['timestamp'] % 1000), (5, 997))
        rec = records.get(s.state['records'], self.PAIR)
        self.assertEqual(rec['confirmed'], edge)
        self.assertEqual(rec['pending'], [])
        cid = r['calls'][0]['call_id']
        self.assertEqual(s.state['guarantee_honors'][gid], {'cap': 5, 'calls': {cid: {'amount': 5, 'state': 'honored', 'total': 5, 'timestamp': edge['timestamp']}}})
        signed = s.state['signed'][self.PAIR][str(edge['timestamp'])]
        self.assertEqual(signed['op'], 'guarantee_note:' + cid)
        self.assertEqual(signed['prior_state'], {'total': 0, 'timestamp': 0})
        with self.assertRaises(vc.ValunError) as e:
            WorldClient(w, s).honor_guarantee(gid, cid)
        self.assertEqual(e.exception.code, 'already_honored')

    def test_refusals_before_anything_is_signed(self):
        cases = [
            ('a call the creditor did not sign', lambda w, gid, s: w.g[gid]['calls'][0].update(signature=sign_text(MALLORY, 'x')), 'bad_signature'),
            ('a template for another amount', lambda w, gid, s: w.template_patch.update(amount=6, total=6), 'bad_template'),
            ('a template for another key', lambda w, gid, s: w.template_patch.update(recipient_pubkey=MALLORY['pubkey']), 'bad_template'),
            ('an ordinary timestamp', lambda w, gid, s: w.template_patch.update(timestamp=int(time.time() * 1000) // 1000 * 1000 - 2000), 'bad_template'),
            ('a prior note that is not mine', lambda w, gid, s: _foreign_prior(w), 'ledger_mismatch'),
            ('a cap my own records say is spent', lambda w, gid, s: s.state.update(guarantee_honors={gid: {'cap': 5, 'calls': {'vgc_' + '1' * 16: {'amount': 1, 'state': 'honored'}}}}), 'exceeds_cap'),
        ]
        for name, prepare, code in cases:
            w = World()
            gid = called(w)
            s = MemStore('bob')
            prepare(w, gid, s)
            before, edge = json.dumps(s.state.get('signed')), json.dumps(w.tracker.get(self.PAIR))
            with self.assertRaises(vc.ValunError) as e:
                WorldClient(w, s).honor_guarantee(gid)
            self.assertEqual(e.exception.code, code, name)
            self.assertEqual(json.dumps(s.state.get('signed')), before, f'{name}: nothing recorded as signed')
            self.assertEqual(json.dumps(w.tracker.get(self.PAIR)), edge, f'{name}: the edge did not move')

    def test_refused_is_forgotten_no_answer_stays_pending_and_a_note_that_may_have_applied_is_never_followed(self):
        w = World()
        gid = called(w)
        s = MemStore('bob')
        w.honor_answer = ('error', 409, 'stale_note')
        with self.assertRaises(vc.ValunError):
            WorldClient(w, s).honor_guarantee(gid)
        self.assertEqual(records.get(s.state['records'], self.PAIR)['pending'], [])
        self.assertEqual([c['state'] for c in s.state['guarantee_honors'][gid]['calls'].values()], ['failed'])
        w.honor_answer = ('error', None, 'unreachable')
        with self.assertRaises(vc.ValunError):
            WorldClient(w, s).honor_guarantee(gid)
        pending = records.get(s.state['records'], self.PAIR)['pending']
        self.assertEqual([(p['kind'], p['total']) for p in pending], [('guarantee_note', 5)])
        # The edge reached that note's total meanwhile (it may be the note): never another for the same call.
        w.tracker[self.PAIR] = {'total': 5, 'timestamp': pending[0]['timestamp'] - 1, 'signature': vb.sign(
            vb.note_message(bytes.fromhex(BOB['pubkey']), bytes.fromhex(CHARLIE['pubkey']), 5, pending[0]['timestamp'] - 1, bytes.fromhex(NFT), DENOM),
            BOB['secret'], bytes.fromhex(BOB['pubkey'])).hex()}
        w.honor_answer = None
        with self.assertRaises(vc.ValunError) as e:
            WorldClient(w, s).honor_guarantee(gid)
        self.assertEqual(e.exception.code, 'honor_pending')


def _foreign_prior(w):
    ts = int(time.time() * 1000) - 60000
    w.tracker[f"{BOB['pubkey']}>{CHARLIE['pubkey']}"] = {'total': 1, 'timestamp': ts, 'signature': sign_text(MALLORY, 'not a note')}


class Tools(unittest.TestCase):
    def agent(self, w, who):
        a = va.ValunAgent(store=MemStore(who))
        a.client = lambda require_connection=True: client_for(w, a.store)
        return a

    def test_classification_and_approval_texts(self):
        a = va.ValunAgent(store=None)
        self.assertFalse(a.is_commitment('valun_guarantees', {}))
        self.assertFalse(a.is_commitment('valun_call_guarantee', {'guarantee_id': 'vg_' + '0' * 16}))
        for action, commits in (('accept', False), ('decline', False), ('withdraw', False), ('release', True), ('honor', True), ('Accept', True)):
            self.assertEqual(a.is_commitment('valun_respond_guarantee', {'guarantee_id': 'vg_' + '0' * 16, 'action': action}), commits, action)
        self.assertTrue(a.is_commitment('valun_offer_guarantee', {}))
        w = World()
        p = self.agent(w, 'bob').prepare('valun_offer_guarantee', {'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 48})
        self.assertEqual((p['args']['issuer'], p['args']['creditor']), (IDS['alice'], IDS['charlie']), 'pinned to the participants shown')
        self.assertIn('sign a GUARANTEE of what alice', p['text'])
        self.assertIn('up to 5 PC in all', p['text'])
        gid = called(w)
        p = self.agent(w, 'bob').prepare('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'honor'})
        self.assertEqual(p['args']['expected_terms_hash'], w.g[gid]['terms_hash'])
        self.assertEqual(p['args']['call_id'], w.g[gid]['calls'][0]['call_id'])
        self.assertIn('ISSUE A NOTE of 5 PC to charlie', p['text'])
        p = self.agent(w, 'charlie').prepare('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'release'})
        self.assertIn('RELEASE guarantee', p['text'])
        self.assertIn('1 unhonored call(s) end too', p['text'])
        self.assertIsNone(self.agent(w, 'charlie').prepare('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'accept'})['text'])

    def test_the_tools_end_to_end(self):
        w = World()
        out = self.agent(w, 'bob').call('valun_offer_guarantee', {'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0})
        gid = out['guarantee']['guarantee_id']
        self.assertIn('charlie can accept or decline it', out['what_happens_next'])
        self.assertEqual(self.agent(w, 'charlie').call('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'accept'})['guarantee']['state'], 'active')
        w.owed = 3
        r = self.agent(w, 'charlie').call('valun_call_guarantee', {'guarantee_id': gid})
        self.assertEqual([c['amount'] for c in r['guarantee']['calls']], [3])
        listed = self.agent(w, 'bob').call('valun_guarantees', {})
        self.assertEqual([(g['guarantee_id'], g['your_role'], g['callable_now']) for g in listed['guarantees']], [(gid, 'backer', 0)])
        one = self.agent(w, 'bob').call('valun_guarantees', {'guarantee_id': gid})
        self.assertEqual(one['checked_by_your_client']['backer_signature_valid'], True)
        h = self.agent(w, 'bob').call('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'honor'})
        self.assertEqual([c['state'] for c in h['guarantee']['calls']], ['honored'])
        with self.assertRaises(vc.ValunError) as e:
            self.agent(w, 'bob').call('valun_respond_guarantee', {'guarantee_id': 'vg_x', 'action': 'honor'})
        self.assertEqual(e.exception.code, 'bad_arguments')

    def test_status_lists_what_waits(self):
        self.assertIsNone(va.guarantees_waiting(None))
        self.assertIsNone(va.guarantees_waiting({'to_answer': [], 'to_honor': [], 'active': [{'your_role': 'creditor', 'due': False}]}))
        w = va.guarantees_waiting({'to_answer': [{'guarantee_id': 'vg_1', 'backer': 'bob', 'issuer': 'alice', 'cap': 5, 'due_at': 'd', 'expires_at': 'e', 'x': 1}],
                                   'to_honor': [], 'active': [{'guarantee_id': 'vg_2', 'your_role': 'creditor', 'due': True, 'call_open': False}]})
        self.assertEqual([x['guarantee_id'] for x in w['to_answer']], ['vg_1'])
        self.assertEqual([x['guarantee_id'] for x in w['due']], ['vg_2'])
        self.assertNotIn('x', w['to_answer'][0])
        self.assertIn('valun_call_guarantee', w['how'])
        self.assertEqual(va.brief_status({'guarantees_waiting': w})['guarantees_waiting'], w)

    def test_active_guarantee_survives_backer_revoke_and_key_rotation_215(self):
        """Fix inbox #215: an unaccepted offer still requires the backer's active registered key, while an already
        accepted guarantee remains callable when the backer revokes its key (pubkey: None) and callable + honorable
        under K2 when the backer re-enrolls a new key K2 != K1."""
        bob_k2 = key('test/g-bob-k2')
        # 1. Offered (unaccepted) guarantee: accepting fails if backer revoked or rotated.
        w_unacc = World()
        gid_unacc = offered(w_unacc, cap=5)
        w_unacc.keys['bob'], w_unacc.statuses['bob'] = None, 'awaiting_agent'
        with self.assertRaises(vc.ValunError) as e:
            client(w_unacc, 'charlie').accept_guarantee(gid_unacc)
        self.assertEqual(e.exception.code, 'counterparty_inactive')
        w_unacc.keys['bob'], w_unacc.statuses['bob'] = bob_k2, 'active'
        with self.assertRaises(vc.ValunError) as e:
            client(w_unacc, 'charlie').accept_guarantee(gid_unacc)
        self.assertEqual(e.exception.code, 'wrong_key')

        # 2. Active (accepted) guarantee, backer revokes key (pubkey: None, awaiting_agent): creditor can inspect & call!
        w = World()
        gid = offered(w, cap=5)
        self.agent(w, 'charlie').call('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'accept'})
        w.owed = 4
        w.keys['bob'], w.statuses['bob'] = None, 'awaiting_agent'
        w.view_patch = {'backer_key_revoked': True, 'keys_as_agreed': False, 'warning': 'backer revoked its agent key'}
        one = self.agent(w, 'charlie').call('valun_guarantees', {'guarantee_id': gid})
        self.assertEqual(one['checked_by_your_client']['backer_signature_valid'], True)
        self.assertEqual((one['backer_key_revoked'], one['keys_as_agreed'], one['warning']),
                         (True, False, 'backer revoked its agent key'))
        called_res = self.agent(w, 'charlie').call('valun_call_guarantee', {'guarantee_id': gid})
        self.assertEqual([c['amount'] for c in called_res['guarantee']['calls']], [4])
        self.assertEqual(called_res['backer_key_revoked'], True)
        self.assertEqual(called_res['warning'], 'backer revoked its agent key')

        # 3. Backer re-enrolls new key K2 != K1: creditor can still call, and backer honors under K2!
        w.keys['bob'], w.statuses['bob'] = bob_k2, 'active'
        w.view_patch = {'backer_key_rotated': True, 'keys_as_agreed': False, 'warning': 'backer rotated its agent key'}
        bob2_store = MemStore('bob')
        bob2_store.state['pubkey'] = bob_k2['pubkey']
        bob2_store.secret = lambda: bob_k2['secret'].hex()
        bob2_agent = va.ValunAgent(store=bob2_store)
        bob2_agent.client = lambda require_connection=True: client_for(w, bob2_agent.store)

        p = bob2_agent.prepare('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'honor'})
        self.assertIn('ISSUE A NOTE of 4 PC to charlie', p['text'])
        honored = bob2_agent.call('valun_respond_guarantee', p['args'])
        self.assertEqual([c['state'] for c in honored['guarantee']['calls']], ['honored'])
        self.assertEqual(honored['backer_key_rotated'], True)
        self.assertEqual(honored['keys_as_agreed'], False)
        self.assertEqual(honored['warning'], 'backer rotated its agent key')
        self.assertIn(f"{bob_k2['pubkey']}>{CHARLIE['pubkey']}", w.tracker)
        # Subsequent call after rotation also works for creditor:
        w.owed = 6
        called2 = self.agent(w, 'charlie').call('valun_call_guarantee', {'guarantee_id': gid})
        self.assertEqual([c['amount'] for c in called2['guarantee']['calls']], [4, 1])


def client_for(w, store):
    return WorldClient(w, store)


class PortableBacking195b(unittest.TestCase):
    """Fix inbox #195(b): valun-guarantee/2 opt-in current-holder guarantee cover across transfers and splits."""
    ORIGIN = 'vd_' + '9' * 16

    def agent(self, w, who):
        a = va.ValunAgent(store=MemStore(who))
        a.client = lambda require_connection=True: client_for(w, a.store)
        return a

    def test_build_and_verify_v2_portable_terms_and_v1_stays_default(self):
        w = World()
        # 1. Default (scope omitted or scope='creditor') stays valun-guarantee/1 unchanged.
        gid_v1 = offered(w, cap=5)
        self.assertEqual(w.g[gid_v1]['terms']['protocol'], 'valun-guarantee/1')
        self.assertNotIn('scope', w.g[gid_v1]['terms'])
        gid_v1_cred = offered(w, cap=5, scope='creditor')
        self.assertEqual(w.g[gid_v1_cred]['terms']['protocol'], 'valun-guarantee/1')
        self.assertNotIn('scope', w.g[gid_v1_cred]['terms'])

        # 2. Explicit protocol='valun-guarantee/2' with scope='creditor' from server verifies cleanly.
        _rehash(w.g[gid_v1_cred], protocol='valun-guarantee/2', scope='creditor')
        chk_cred_v2 = client(w, 'charlie').verify_guarantee(w.view(w.g[gid_v1_cred], 'charlie'), 'creditor')
        self.assertEqual(chk_cred_v2['terms']['protocol'], 'valun-guarantee/2')
        self.assertEqual(chk_cred_v2['role'], 'creditor')

        # 3. Building & offering valun-guarantee/2 portable current-holder cover + approval summary text.
        bob_agent = self.agent(w, 'bob')
        prep = bob_agent.prepare('valun_offer_guarantee', {
            'issuer': 'alice', 'creditor': 'charlie', 'cap': 10, 'due_in_hours': 0,
            'scope': 'current_holder_of_deal', 'origin_deal_id': self.ORIGIN, 'note': 'portable cover',
        })
        self.assertIn(f'portable current-holder cover on origin deal {self.ORIGIN} (FIFO across transfers, single conserved cap)', prep['text'])
        out = bob_agent.call('valun_offer_guarantee', prep['args'])
        gid = out['guarantee']['guarantee_id']
        t = w.g[gid]['terms']
        self.assertEqual(t['protocol'], 'valun-guarantee/2')
        self.assertEqual(t['scope'], 'current_holder_of_deal')
        self.assertEqual(t['origin_deal_id'], self.ORIGIN)
        self.assertEqual(t['covers'], 'issuer_payment_for_deal')
        self.assertEqual(t['allocation'], 'fifo')
        self.assertNotIn('deals', t)
        self.assertEqual(out['scope'], 'current_holder_of_deal')
        self.assertEqual(out['origin_deal_id'], self.ORIGIN)
        self.assertTrue(out['follows_note_transfers'])

        acc = self.agent(w, 'charlie').call('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'accept'})
        self.assertEqual(acc['guarantee']['state'], 'active')
        self.assertIn(f'portable current-holder cover on origin deal {self.ORIGIN} (FIFO across transfers, single conserved cap)',
                      acc['what_happened'])

    def test_refuses_invalid_scope_origin_deal_combinations_and_tampered_terms(self):
        w = World()
        bob_agent = self.agent(w, 'bob')
        bad_calls = [
            {'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0, 'scope': 'current_holder_of_deal'},
            {'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0, 'scope': 'creditor', 'origin_deal_id': self.ORIGIN},
            {'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0, 'scope': 'current_holder_of_deal',
             'origin_deal_id': self.ORIGIN, 'deals': ['vd_' + '1' * 16]},
            {'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0, 'scope': 'current_holder_of_deal',
             'origin_deal_id': 'bad_deal_id'},
            {'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0, 'scope': 'everyone'},
            {'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0, 'unexpected_extra': 1},
        ]
        for args in bad_calls:
            with self.assertRaises(vc.ValunError) as e:
                bob_agent.call('valun_offer_guarantee', args)
            self.assertEqual(e.exception.code, 'bad_arguments', args)
        self.assertEqual(w.g, {}, 'nothing signed on invalid arguments')
        # Wave 32 (Boardy #8): origin_deal_id without scope is no longer refused: it is portable deal cover, the default
        made = bob_agent.call('valun_offer_guarantee', {'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0,
                                                        'origin_deal_id': self.ORIGIN})
        t = w.g[made['guarantee']['guarantee_id']]['terms']
        self.assertEqual((t['protocol'], t['covers'], t['scope'], t['origin_deal_id'], t['allocation']),
                         ('valun-guarantee/2', 'issuer_payment_for_deal', 'current_holder_of_deal', self.ORIGIN, 'fifo'))

        # Tampered terms refused before signing:
        for tamper, expected_code in (
            (lambda g: g['terms'].update(origin_deal_id='vd_' + '8' * 16), 'hash_mismatch'),
            (lambda g: g['terms'].update(scope='creditor'), 'hash_mismatch'),
            (lambda g: _rehash(g, origin_deal_id='not_a_deal'), 'bad_terms'),
            (lambda g: _rehash(g, covers='issuer_debt_to_creditor'), 'bad_terms'),
            (lambda g: _rehash(g, allocation='lifo'), 'bad_terms'),
            (lambda g: _rehash(g, deals=['vd_' + '1' * 16]), 'bad_terms'),
            (lambda g: _rehash(g, protocol='valun-guarantee/1'), 'bad_terms'),
        ):
            wt = World()
            gid = offered(wt, cap=5, scope='current_holder_of_deal', origin_deal_id=self.ORIGIN)
            tamper(wt.g[gid])
            with self.assertRaises(vc.ValunError) as e:
                client(wt, 'charlie').accept_guarantee(gid)
            self.assertEqual(e.exception.code, expected_code)

    def test_downstream_holder_calls_and_releases_and_backer_honors_to_holder_pubkey(self):
        w = World()
        bob_agent = self.agent(w, 'bob')
        charlie_agent = self.agent(w, 'charlie')
        dave_agent = self.agent(w, 'dave')

        gid = bob_agent.call('valun_offer_guarantee', {
            'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0,
            'scope': 'current_holder_of_deal', 'origin_deal_id': self.ORIGIN,
        })['guarantee']['guarantee_id']
        charlie_agent.call('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'accept'})

        # Alice issued 5 PC on ORIGIN to Charlie, and Charlie transferred 3 PC to Dave (FIFO: Dave has 3 covered, Charlie 2).
        w.owed = 2
        w.holder_covered = {'dave': 3, 'charlie': 2}
        w.deals[self.ORIGIN] = {
            'id': self.ORIGIN, 'status': 'note_issued', 'your_role': 'payee',
            'counterparty': {'id': IDS['alice'], 'handle': 'alice'},
            'current': None, 'versions': [], 'history': [],
            'scope': 'current_holder_of_deal', 'origin_deal_id': self.ORIGIN,
            'your_covered_units': 2, 'follows_note_transfers': True,
            'portable_backing': {'guarantee_id': gid, 'scope': 'current_holder_of_deal', 'allocation': 'fifo'},
        }

        # Deal view passes through portable backing fields.
        dv = charlie_agent.call('valun_deal', {'deal_id': self.ORIGIN})
        self.assertEqual((dv['scope'], dv['origin_deal_id'], dv['your_covered_units'], dv['follows_note_transfers']),
                         ('current_holder_of_deal', self.ORIGIN, 2, True))
        self.assertEqual(dv['portable_backing']['guarantee_id'], gid)

        # guarantees_waiting includes due guarantees where your_role == 'holder'.
        gw = va.guarantees_waiting({'to_answer': [], 'to_honor': [], 'active': [
            {'guarantee_id': gid, 'backer': 'bob', 'issuer': 'alice', 'cap': 5, 'expires_at': 'e', 'your_role': 'holder', 'due': True, 'call_open': False},
        ]})
        self.assertEqual([x['guarantee_id'] for x in gw['due']], [gid])

        # Downstream holder Dave (dave.id != terms.creditor.id) inspects and calls its 3 covered units!
        dave_view = dave_agent.call('valun_guarantees', {'guarantee_id': gid})
        self.assertEqual(dave_view['your_role'], 'holder')
        self.assertEqual(dave_view['your_covered_units'], 3)
        self.assertEqual(dave_view['checked_by_your_client']['backer_signature_valid'], True)

        called_dave = dave_agent.call('valun_call_guarantee', {'guarantee_id': gid})
        self.assertEqual([c['amount'] for c in called_dave['guarantee']['calls']], [3])
        self.assertEqual(called_dave['your_covered_units'], 3)
        cid_dave = called_dave['guarantee']['calls'][0]['call_id']

        # Backer Bob refuses a template that tries to pay Charlie instead of Dave!
        w.template_patch = {'recipient_pubkey': CHARLIE['pubkey']}
        with self.assertRaises(vc.ValunError) as e:
            bob_agent.call('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'honor', 'call_id': cid_dave})
        self.assertEqual(e.exception.code, 'bad_template')
        w.template_patch = {}

        # Backer Bob prepares & honors Dave's call: note-template recipient_pubkey == DAVE.pubkey != terms.creditor.pubkey!
        prep_honor = bob_agent.prepare('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'honor'})
        self.assertIn('ISSUE A NOTE of 3 PC to dave', prep_honor['text'])
        self.assertIn(f'portable current-holder cover on origin deal {self.ORIGIN}', prep_honor['text'])
        honored_dave = bob_agent.call('valun_respond_guarantee', prep_honor['args'])
        self.assertEqual(honored_dave['guarantee']['calls'][0]['state'], 'honored')
        self.assertIn('your note to dave for 3 PC', honored_dave['what_happened'])
        dave_pair = f"{BOB['pubkey']}>{DAVE['pubkey']}"
        self.assertIn(dave_pair, w.tracker)
        self.assertEqual(w.tracker[dave_pair]['total'], 3)
        self.assertNotIn(f"{BOB['pubkey']}>{CHARLIE['pubkey']}", w.tracker)

        # Also test directory fallback when server omits `holder` metadata on a downstream holder's second call,
        # AND test single conserved cap enforcement across holders!
        w.holder_covered = {'dave': 5, 'charlie': 2}
        w.omit_call_holder = True
        called_dave_2 = dave_agent.call('valun_call_guarantee', {'guarantee_id': gid, 'amount': 2})
        cid_dave_2 = called_dave_2['guarantee']['calls'][1]['call_id']
        honored_dave_2 = bob_agent.call('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'honor', 'call_id': cid_dave_2})
        self.assertEqual(honored_dave_2['guarantee']['honored'], 5)
        self.assertEqual(w.tracker[dave_pair]['total'], 5)

        # Single conserved cap (5 PC) is now exhausted in Bob's local guarantee_honors record: any over-cap call is refused locally!
        w.g[gid]['calls'].append({
            'call_id': 'vgc_' + 'e' * 16, 'amount': 1, 'state': 'open', 'by': IDS['charlie'],
            'signature': sign_text(CHARLIE, vc.statement('guarantee-call', w.g[gid]['terms_hash'], 'vgc_' + 'e' * 16, '1')),
            'honor_by': '2099-01-01T00:00:00.000Z', 'overdue': False,
        })
        with self.assertRaises(vc.ValunError) as e:
            bob_agent.call('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'honor', 'call_id': 'vgc_' + 'e' * 16})
        self.assertEqual(e.exception.code, 'exceeds_cap')

        # Downstream holder release relinquishes only Dave's cover without ending the guarantee for Charlie!
        w2 = World()
        gid2 = self.agent(w2, 'bob').call('valun_offer_guarantee', {
            'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0,
            'scope': 'current_holder_of_deal', 'origin_deal_id': self.ORIGIN,
        })['guarantee']['guarantee_id']
        self.agent(w2, 'charlie').call('valun_respond_guarantee', {'guarantee_id': gid2, 'action': 'accept'})
        w2.holder_covered = {'dave': 3, 'charlie': 2}
        dave2 = self.agent(w2, 'dave')
        prep_rel = dave2.prepare('valun_respond_guarantee', {'guarantee_id': gid2, 'action': 'release'})
        self.assertIn('relinquish only your own covered units', prep_rel['text'])
        rel = dave2.call('valun_respond_guarantee', prep_rel['args'])
        self.assertEqual(rel['your_covered_units'], 0)
        self.assertEqual(rel['guarantee']['state'], 'active')
        self.assertIn("other holders' cover is unaffected", rel['what_happened'])

    def test_non_party_observer_portable_and_creditor_bound_summaries_and_deal_summary(self):
        """M-108 + M-036 addendum + #262(a): stranger Dave inspecting before accepting."""
        w = World()
        gid = self.agent(w, 'bob').call('valun_offer_guarantee', {
            'issuer': 'alice', 'creditor': 'charlie', 'cap': 5, 'due_in_hours': 0,
            'scope': 'current_holder_of_deal', 'origin_deal_id': self.ORIGIN,
        })['guarantee']['guarantee_id']
        self.agent(w, 'charlie').call('valun_respond_guarantee', {'guarantee_id': gid, 'action': 'accept'})

        # 1. Portable valun-guarantee/2 non_party_summary includes terms + signatures so stranger Dave verifies offline!
        acc_sig = sign_text(CHARLIE, vc.statement('guarantee-accept', w.g[gid]['terms_hash']))
        w.view_patch = {'visibility': 'non_party_summary', 'your_role': 'none', 'covers_you': False,
                        'your_covered_units': 0, 'callable_for_you': 0, 'acceptance': {'signature': acc_sig}}
        dave = self.agent(w, 'dave')
        g_portable = dave.call('valun_guarantees', {'guarantee_id': gid})
        self.assertEqual(g_portable['visibility'], 'non_party_summary')
        self.assertEqual(g_portable['covers_you'], False)
        self.assertEqual(g_portable['checked_by_your_client']['backer_signature_valid'], True)
        self.assertEqual(g_portable['checked_by_your_client']['creditor_acceptance_signature_valid'], True)
        # Stranger observer still cannot call or release!
        with self.assertRaises(vc.ValunError) as err:
            dave.call('valun_call_guarantee', {'guarantee_id': gid})
        self.assertEqual(err.exception.code, 'not_a_party')

        # 2. Creditor-bound valun-guarantee/1 non_party_summary (no terms) reports non_party_summary instead of bad_response!
        w.view_patch = {'visibility': 'non_party_summary', 'your_role': 'none', 'covers_you': False, 'follows_note_transfers': False, 'terms': None}
        g_bound = dave.call('valun_guarantees', {'guarantee_id': gid})
        self.assertEqual(g_bound['checked_by_your_client']['verified'], False)
        self.assertEqual(g_bound['checked_by_your_client']['reason'], 'non_party_summary')
        self.assertEqual(g_bound['checked_by_your_client']['follows_note_transfers'], False)

        # 3. Non-party summary on note_issued origin deal (M-036 addendum) passes cleanly through valun_deal without KeyError.
        w.deals[self.ORIGIN] = {
            'id': self.ORIGIN, 'visibility': 'non_party_summary', 'exists': True, 'status': 'note_issued',
            'your_role': 'none', 'summary': 'Origin deal note recorded on tracker.',
            'payer': {'id': IDS['alice'], 'handle': 'alice'}, 'payee': {'id': IDS['charlie'], 'handle': 'charlie'},
            'price': {'amount': 5, 'unit': 'PC'}, 'credit_note': {'state': 'recorded', 'amount': 5, 'confirmation': 'confirmed'},
            'portable_guarantees': [{'guarantee_id': gid, 'cap': 5, 'state': 'active'}],
        }
        d_summary = dave.call('valun_deal', {'deal_id': self.ORIGIN})
        self.assertEqual(d_summary['visibility'], 'non_party_summary')
        self.assertEqual(d_summary['exists'], True)
        self.assertEqual(d_summary['status'], 'note_issued')
        self.assertEqual(d_summary['portable_guarantees'][0]['guarantee_id'], gid)

    def test_ended_portable_guarantee_reasons_survive_party_and_non_party_tools_m120(self):
        w = World()
        gid = offered(w, cap=5, scope='current_holder_of_deal', origin_deal_id=self.ORIGIN)
        client(w, 'charlie').accept_guarantee(gid)
        w.g[gid]['state'] = 'released'
        # Dave previously held this note; the ended guarantee now shows him its non-party summary.
        w.holder_covered = {'dave': 0}
        reasons = {'release_reason': 'scope_exhausted',
                   'status_note': 'This guarantee has ended because its covered origin note was fully discharged.'}
        for who, role, visibility in (('bob', 'backer', None), ('charlie', 'creditor', None),
                                      ('dave', 'none', 'non_party_summary')):
            with self.subTest(who=who):
                w.view_patch = {**reasons, 'your_role': role}
                if visibility:
                    w.view_patch['visibility'] = visibility
                agent = self.agent(w, who)
                full = agent.call('valun_guarantees', {'guarantee_id': gid})
                brief, = agent.call('valun_guarantees', {})['guarantees']
                for view in (full, brief):
                    self.assertEqual(view['state'], 'released')
                    self.assertEqual(view['your_role'], role)
                    for field, value in reasons.items():
                        self.assertEqual(view[field], value)
                    if visibility:
                        self.assertEqual(view['visibility'], visibility)
                self.assertTrue(full['checked_by_your_client']['backer_signature_valid'])
                self.assertIn('terms', full)
                self.assertNotIn('terms', brief)

    def test_non_party_deal_preserves_ended_portable_guarantees_m120(self):
        w = World()
        ended = [{'guarantee_id': 'vg_' + 'e' * 16, 'state': 'released', 'cap': 5,
                  'release_reason': 'scope_exhausted',
                  'status_note': 'This guarantee has ended because its covered origin note was fully discharged.'}]
        w.deals[self.ORIGIN] = {
            'id': self.ORIGIN, 'visibility': 'non_party_summary', 'exists': True, 'status': 'note_issued',
            'your_role': 'none', 'summary': 'The origin note was fully discharged; its portable backing has ended.',
            'settlement_state': 'discharged', 'portable_guarantees': [], 'ended_portable_guarantees': ended,
        }
        view = self.agent(w, 'dave').call('valun_deal', {'deal_id': self.ORIGIN})
        self.assertEqual(view['visibility'], 'non_party_summary')
        self.assertEqual(view['summary'], w.deals[self.ORIGIN]['summary'])
        self.assertEqual(view['portable_guarantees'], [])
        self.assertEqual(view['ended_portable_guarantees'], ended)


if __name__ == '__main__':
    unittest.main()
