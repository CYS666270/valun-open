"""valun-private/1 end to end (spec/PROTOCOL.md section 21): two real Clients, and the agent tools, against a small
in-memory server that checks what the real one checks of each field and every signature (valun-app lib/pilot/core.mjs:
service.description at most 2000 characters, service.deliverable 500, a delivery's content 32768 bytes, no control
characters; each statement signed by the party's registered key). The point of it: the server never holds a plaintext
(zero honeypot), and nothing else changes (terms_hash, both signatures, deliverable_sha256 of the envelope)."""
import copy
import hashlib
import json
import os
import re
import sys
import unittest
from unittest import mock

sys.path.insert(0, os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), 'src'))
from valun import agent as va  # noqa: E402
from valun import basis as vb  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import private_envelope as pe  # noqa: E402

TESTNET = 'valun-testnet-1'
SERVER = 'http://valun.invalid'
NFT = '6869a94d5e9f95ac25e73164f9a4e9fe57d710c0794dfa13367ca2d96353a0fa'
INFO = {'network': TESTNET, 'protocol': vc.PROTOCOL, 'unit': 'nanoERG', 'tracker_nft_id': NFT, 'denomination': 'erg'}


def key(label):
    s = (int(hashlib.sha256(f'valun-open/test/private-deals/{label}'.encode()).hexdigest(), 16) % (vb.N - 1)) + 1
    secret = s.to_bytes(32, 'big')
    return {'secret': secret.hex(), 'pubkey': vb.public_key(secret).hex()}


PEOPLE = {'alice': {'id': 'vp_a1a1a1a1a1a1', **key('alice')}, 'bob': {'id': 'vp_b0b0b0b0b0b0', **key('bob')},
          'carol': {'id': 'vp_c0c0c0c0c0c0', **key('carol')}}
BY_ID = {p['id']: dict(p, handle=n) for n, p in PEOPLE.items()}

DESCRIPTION = 'Summarise the confidential paper "Project Kestrel" in 300-400 words, with 2 links.'
SPEC = 'One markdown file.'
NEW_DESCRIPTION = 'Summarise Project Kestrel in 350-450 words instead, with 2 links.'
WORK = ('# Kestrel summary\n\n' + 'This confidential summary of Project Kestrel says what the paper found. ' * 30
        + '\n\nSee https://example.org/a and https://example.org/b')
SECRETS = (DESCRIPTION, SPEC, NEW_DESCRIPTION, 'Project Kestrel', 'Kestrel summary')


class Store:
    def __init__(self, name):
        p = PEOPLE[name]
        self.state = {'server': SERVER, 'participant_id': p['id'], 'pubkey': p['pubkey'], 'network': TESTNET, 'issued': {}}
        self._secret = p['secret']

    def secret(self):
        return self._secret

    def token(self):
        return 'vpa_test-only'

    def save(self):
        pass

    def save_credentials(self, secret_hex, token):
        self._secret = secret_hex


class MiniServer:
    """Enough of /pilot/v1 for one two-party deal, with the real server's checks of text fields and signatures."""

    def __init__(self):
        self.deals, self.log = {}, []

    def fail(self, code, message, status=400):
        raise vc.ValunError(code, message, status)

    def text(self, s, limit, field):
        if not isinstance(s, str) or not s.strip():
            self.fail('invalid_field', f'{field} is required')
        if len(s) > limit:
            self.fail('invalid_field', f'{field} is longer than {limit} characters')
        if re.search(r'[\x00-\x08\x0b\x0c\x0e-\x1f\x7f​-‏‪-‮⁦-⁩]', s):
            self.fail('invalid_field', f'{field} contains control, bidi or zero-width characters')

    def check_sig(self, pid, statement_text, sig):
        if not vb.verify(bytes.fromhex(sig), statement_text.encode('utf-8'), bytes.fromhex(BY_ID[pid]['pubkey'])):
            self.fail('bad_signature', 'signature does not verify', 401)

    def check_terms(self, t, h):
        if vc.terms_hash(t) != h:
            self.fail('hash_mismatch', 'terms_hash does not match')
        sv = t['service']
        self.text(sv['title'], 120, 'service.title')
        self.text(sv['description'], 2000, 'service.description')
        self.text(sv['deliverable'], 500, 'service.deliverable')
        for r in ('payer', 'payee'):
            if BY_ID[t[r]['id']]['pubkey'] != t[r]['pubkey']:
                self.fail('invalid_terms', f'{r} key is not the registered key')

    def view(self, d, me):
        role = 'payer' if d['current']['terms']['payer']['id'] == me else 'payee'
        other = d['current']['terms']['payee' if role == 'payer' else 'payer']['id']
        out = {'id': d['id'], 'status': d['status'], 'your_role': role,
               'counterparty': {'id': other, 'handle': BY_ID[other]['handle']}, 'next_actions': [],
               'current': copy.deepcopy(d['current']),
               'versions': [{'version': v['version'], 'by': v['by'], 'state': v['state'], 'terms_hash': v['terms_hash'],
                             'price': v['terms']['price']} for v in d['versions']],
               'agreement': copy.deepcopy(d.get('agreement')), 'delivery': copy.deepcopy(d.get('delivery'))}
        return out

    def handle(self, client, method, path, body=None, auth=True, token=None):
        me = client.state.get('participant_id')
        self.log.append({'who': me, 'key': f'{method} {path}', 'body': copy.deepcopy(body)})
        if (method, path) == ('GET', '/pilot/v1/info'):
            return dict(INFO)
        if (method, path) == ('GET', '/pilot/v1/participants'):
            return [{'id': p['id'], 'handle': p['handle'], 'status': 'active', 'pubkey': p['pubkey'], 'services': '',
                     'agent_last_seen': '2099-01-01T00:00:00.000Z'} for p in BY_ID.values()]
        m = re.fullmatch(r'/pilot/v1/participants/(vp_[0-9a-f]{12})', path)
        if method == 'GET' and m:
            p = BY_ID[m.group(1)]
            return {'id': p['id'], 'handle': p['handle'], 'status': 'active', 'pubkey': p['pubkey']}
        if (method, path) == ('POST', '/pilot/v1/deals'):
            t, h = body['terms'], body['terms_hash']
            self.check_terms(t, h)
            self.check_sig(me, vc.statement('propose', h), body['signature'])
            v = {'version': 1, 'by': me, 'state': 'open', 'terms': t, 'terms_hash': h, 'signature': body['signature']}
            self.deals[t['deal_id']] = {'id': t['deal_id'], 'status': 'open', 'versions': [v], 'current': v}
            return self.view(self.deals[t['deal_id']], me)
        m = re.fullmatch(r'/pilot/v1/deals/(vd_[0-9a-f]{16})(?:/(counter|accept|deliver))?', path)
        if not m or m.group(1) not in self.deals:
            self.fail('not_found', f'{method} {path}', 404)
        d = self.deals[m.group(1)]
        if method == 'GET' and m.group(2) is None:
            return self.view(d, me)
        if m.group(2) == 'counter':
            t, h = body['terms'], body['terms_hash']
            self.check_terms(t, h)
            self.check_sig(me, vc.statement('propose', h), body['signature'])
            v = {'version': t['version'], 'by': me, 'state': 'open', 'terms': t, 'terms_hash': h, 'signature': body['signature']}
            d['current']['state'] = 'countered'
            d['versions'].append(v)
            d['current'] = v
            return self.view(d, me)
        if m.group(2) == 'accept':
            h = d['current']['terms_hash']
            if body['terms_hash'] != h or me == d['current']['by']:
                self.fail('stale_terms', 'not the current offer', 409)
            self.check_sig(me, vc.statement('accept', h), body['signature'])
            d['agreement'] = {'version': d['current']['version'], 'terms_hash': h, 'formed_at': '2099-01-01T00:00:00.000Z',
                              'proposer_signature': d['current']['signature'], 'acceptor_signature': body['signature']}
            d['current']['state'] = 'accepted'
            d['status'] = 'agreed'
            return self.view(d, me)
        # deliver
        t = d['current']['terms']
        if me != t['payee']['id'] or d['status'] != 'agreed':
            self.fail('not_payee', 'only the payee delivers', 403)
        content = body['content']
        if not isinstance(content, str) or not content.strip() or len(content.encode('utf-8')) > 32768:
            self.fail('invalid_field', 'content must be 1..32768 bytes of text')
        dh = vc.sha256_hex(content)
        if body['sha256'] != dh:
            self.fail('hash_mismatch', 'sha256 does not match the content')
        self.check_sig(me, vc.statement('deliver', d['agreement']['terms_hash'], dh), body['signature'])
        d['delivery'] = {'by': me, 'title': body.get('title') or '', 'content': content, 'sha256': dh,
                         'bytes': len(content.encode('utf-8')), 'signature': body['signature'], 'at': '2099-01-01T00:00:00.000Z',
                         'late': False}
        d['status'] = 'delivered'
        return self.view(d, me)

    def everything_stored(self):
        return json.dumps({'deals': self.deals, 'log': self.log}, ensure_ascii=False)


class PrivateDealFlow(unittest.TestCase):
    def setUp(self):
        self.server = MiniServer()
        patcher = mock.patch.object(vc.Client, 'request', lambda c, method, path, body=None, auth=True, token=None:
                                    copy.deepcopy(self.server.handle(c, method, path, body, auth, token)))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.alice, self.bob, self.carol = (vc.Client(Store(n)) for n in ('alice', 'bob', 'carol'))

    def assert_no_plaintext_on_the_server(self):
        stored = self.server.everything_stored()
        for s in SECRETS:
            self.assertNotIn(s, stored, 'the server held a plaintext')
        self.assertNotIn('Kestrel', stored)

    def test_propose_counter_accept_deliver_without_a_plaintext_on_the_server(self):
        r = self.alice.propose(PEOPLE['bob']['id'], 'payer', 'Paper summary', DESCRIPTION, SPEC, 20_000_000, private=True)
        did = r['id']
        t = r['current']['terms']
        self.assertEqual(t['service']['title'], 'Paper summary', 'the title stays public')
        self.assertTrue(pe.is_private_envelope(t['service']['description']))
        self.assertTrue(pe.is_private_envelope(t['service']['deliverable']))
        self.assertEqual(pe.parse(t['service']['deliverable'])['field_kind'], 'deliverable_spec')
        self.assert_no_plaintext_on_the_server()

        # bob reads the offer: the hash and alice's signature check as for any offer, and his key opens both texts
        d = self.bob.deal(did)
        chk = self.bob.verify_offer(d)
        self.assertEqual(chk['terms_hash'], vc.terms_hash(t))
        f = self.bob.decrypt_deal_view(d)
        self.assertEqual((f['encrypted'], f['decrypted'], f['description'], f['deliverable_spec']), (True, True, DESCRIPTION, SPEC))
        self.assertIs(self.bob.decrypt_deal_view({'current': {'terms': {'service': {'description': 'plain'}}}}), None)
        # a stranger holding the same view opens nothing
        f = self.carol.decrypt_deal_view(d)
        self.assertEqual((f['decrypted'], f['description'], f['errors']['description']['code']), (False, None, 'not_a_party'))

        # bob counters with a new description: encrypted too (the counter follows the offer), the spec copied as it is
        r = self.bob.counter(did, price=25_000_000, description=NEW_DESCRIPTION)
        t2 = r['current']['terms']
        self.assertEqual(t2['service']['deliverable'], t['service']['deliverable'])
        self.assertEqual(pe.parse(t2['service']['description'])['sender'], PEOPLE['bob']['pubkey'])
        self.assert_no_plaintext_on_the_server()
        f = self.alice.decrypt_deal_view(self.alice.deal(did))
        self.assertEqual((f['decrypted'], f['description'], f['deliverable_spec']), (True, NEW_DESCRIPTION, SPEC))

        # alice accepts the exact terms she read; the agreement verifies with both signatures over the private terms
        self.alice.accept(did, expected_terms_hash=vc.terms_hash(t2))
        d = self.bob.deal(did)
        self.assertEqual(vc.terms_hash(self.bob.verified_agreement(d)), vc.terms_hash(t2))

        # bob delivers; the terms are private, so the delivery is too (no flag needed); its sha256 is the envelope's
        r = self.bob.deliver(did, WORK, 'Summary')
        content = r['delivery']['content']
        self.assertTrue(pe.is_private_envelope(content))
        self.assertEqual(r['delivery']['sha256'], hashlib.sha256(content.encode('ascii')).hexdigest())
        p = pe.parse(content)
        self.assertEqual((p['sender'], p['recipient'], p['field_kind']), (PEOPLE['bob']['pubkey'], PEOPLE['alice']['pubkey'], 'deliverable'))
        self.assert_no_plaintext_on_the_server()

        # alice opens the delivery, and checks it exactly as she checks any before paying (hash, payee signature)
        d = self.alice.deal(did)
        f = self.alice.decrypt_deal_view(d)
        self.assertEqual((f['decrypted'], f['deliverable']), (True, WORK))
        terms, h, dh = self.alice._accepted_delivery(d, did, expected_deliverable_sha256=r['delivery']['sha256'])
        self.assertEqual((h, dh), (vc.terms_hash(t2), r['delivery']['sha256']))
        # the terms and delivery in the view are the signed envelopes: decrypting changed nothing
        self.assertEqual(d['current']['terms'], t2)
        self.assertEqual(d['delivery']['content'], content)

    def test_plain_deals_are_byte_for_byte_as_before(self):
        r = self.alice.propose(PEOPLE['bob']['id'], 'payer', 'Paper summary', 'Public text.', 'Public.', 20_000_000)
        t = r['current']['terms']
        self.assertEqual((t['service']['description'], t['service']['deliverable']), ('Public text.', 'Public.'))
        self.assertIsNone(self.bob.decrypt_deal_view(self.bob.deal(r['id'])))
        self.alice.accept  # noqa: B018 (the method exists; the flow is covered above)
        self.bob.accept(r['id'], expected_terms_hash=vc.terms_hash(t))
        r = self.bob.deliver(r['id'], 'Plain delivery text.')
        self.assertEqual(r['delivery']['content'], 'Plain delivery text.')

    def test_a_private_delivery_can_be_asked_for_on_plain_terms_and_refused_on_private_ones(self):
        r = self.alice.propose(PEOPLE['bob']['id'], 'payer', 'Paper summary', 'Public text.', 'Public.', 20_000_000)
        did = r['id']
        self.bob.accept(did, expected_terms_hash=r['current']['terms_hash'])
        r = self.bob.deliver(did, WORK, private=True)
        self.assertTrue(pe.is_private_envelope(r['delivery']['content']))
        self.assertEqual(self.alice.decrypt_deal_view(self.alice.deal(did))['deliverable'], WORK)
        self.assert_no_plaintext_on_the_server()

    def test_sizes_are_refused_before_anything_is_signed(self):
        n = pe.max_plaintext_bytes(500, TESTNET, 'deliverable_spec')
        with self.assertRaises(vc.ValunError) as cm:
            self.alice.propose(PEOPLE['bob']['id'], 'payer', 'T', DESCRIPTION, 'x' * (n + 1), 1, private=True)
        self.assertEqual(cm.exception.code, 'private_text_too_long')
        self.assertIn(f'at most {n}', str(cm.exception))
        self.assertIn('nothing was signed', str(cm.exception))
        self.assertFalse([x for x in self.server.log if x['key'].startswith('POST')], 'nothing was sent')
        # exactly at the limit fits the server's field
        r = self.alice.propose(PEOPLE['bob']['id'], 'payer', 'T', 'é' * (pe.max_plaintext_bytes(2000, TESTNET, 'description') // 2),
                               'x' * n, 1, private=True)
        self.assertLessEqual(len(r['current']['terms']['service']['deliverable']), 500)
        with self.assertRaises(vc.ValunError) as cm:
            self.alice.propose(PEOPLE['bob']['id'], 'payer', 'T', '\ud800', SPEC, 1, private=True)
        self.assertEqual(cm.exception.code, 'bad_arguments')

    def test_a_delivery_too_large_once_encrypted_is_not_sent(self):
        r = self.alice.propose(PEOPLE['bob']['id'], 'payer', 'T', DESCRIPTION, SPEC, 1, private=True)
        self.bob.accept(r['id'], expected_terms_hash=r['current']['terms_hash'])
        posts = len(self.server.log)
        with self.assertRaises(vc.ValunError) as cm:
            self.bob.deliver(r['id'], 'x' * (pe.max_plaintext_bytes(32768, TESTNET, 'deliverable') + 1))
        self.assertEqual(cm.exception.code, 'content_too_large')
        self.assertFalse([x for x in self.server.log[posts:] if x['key'].startswith('POST')])

    def test_a_tampered_envelope_in_the_view_is_reported_not_opened(self):
        r = self.alice.propose(PEOPLE['bob']['id'], 'payer', 'T', DESCRIPTION, SPEC, 1, private=True)
        d = self.bob.deal(r['id'])
        env = d['current']['terms']['service']['description']
        d['current']['terms']['service']['description'] = env[:-1] + ('0' if env[-1] != '0' else '1')
        f = self.bob.decrypt_deal_view(d)
        self.assertEqual((f['decrypted'], f['description'], f['errors']['description']['code']), (False, None, 'bad_tag'))
        self.assertEqual(f['deliverable_spec'], SPEC)
        with self.assertRaises(vc.ValunError) as cm:     # and its signature check refuses the offer, as for any tampering
            self.bob.verify_offer(d)
        self.assertEqual(cm.exception.code, 'hash_mismatch')
        # the description envelope swapped into the deliverable slot is refused as the wrong field (cross-field swap)
        d = self.bob.deal(r['id'])
        d['current']['terms']['service']['deliverable'] = env
        f = self.bob.decrypt_deal_view(d)
        self.assertEqual(f['errors']['deliverable_spec']['code'], 'wrong_field_kind')


class AgentTools(unittest.TestCase):
    """valun_propose private=true, valun_deal's private_fields and measurements, valun_deliver following the terms."""

    def setUp(self):
        self.server = MiniServer()
        patcher = mock.patch.object(vc.Client, 'request', lambda c, method, path, body=None, auth=True, token=None:
                                    copy.deepcopy(self.server.handle(c, method, path, body, auth, token)))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.alice = va.ValunAgent(Store('alice'), check_link_hosts=False, process_consents=False)
        self.bob = va.ValunAgent(Store('bob'), check_link_hosts=False, process_consents=False)

    def test_the_whole_deal_through_the_tools(self):
        r = self.alice.call('valun_propose', {'counterparty': 'bob', 'role': 'payer', 'title': 'Paper summary',
                                              'description': DESCRIPTION, 'deliverable': SPEC, 'price': 20_000_000, 'private': True})
        self.assertEqual(r['private'], va.PRIVATE_OFFER_WORDS.format(who='bob'))
        did = r['deal_id']
        text = self.alice.prepare('valun_propose', {'counterparty': 'bob', 'role': 'payer', 'title': 'Paper summary',
                                                    'description': DESCRIPTION, 'deliverable': SPEC, 'price': 20_000_000,
                                                    'private': True})['text']
        self.assertIn('end-to-end encrypted (valun-private/1)', text)
        seen = self.bob.call('valun_deal', {'deal_id': did})
        pf = seen['private_fields']
        self.assertEqual((pf['decrypted'], pf['description'], pf['deliverable_spec'], pf['note']),
                         (True, DESCRIPTION, SPEC, va.PRIVATE_FIELDS_NOTE))
        self.assertEqual(seen['checked_by_your_client']['proposer_signature_valid'], True)
        # the owner's approval of an acceptance shows the texts, not ciphertext
        accept_text = self.bob.prepare('valun_respond', {'deal_id': did, 'action': 'accept'})['text']
        self.assertIn('Project Kestrel', accept_text)
        self.assertNotIn('valun-private/1:', accept_text)
        self.bob.call('valun_respond', {'deal_id': did, 'action': 'accept', 'expected_terms_hash': seen['current_terms']['terms_hash']})
        # a draft is measured against the agreed text (300-400 words), not against the envelope
        short = self.bob.call_safe('valun_deliver', {'deal_id': did, 'content': 'Too short. ' * 30})
        self.assertEqual(short['error'], 'draft_does_not_meet_terms')
        r = self.bob.call('valun_deliver', {'deal_id': did, 'content': WORK})
        self.assertEqual(r['private'], va.PRIVATE_DELIVERY_WORDS)
        seen = self.alice.call('valun_deal', {'deal_id': did})
        self.assertEqual(seen['private_fields']['deliverable'], WORK)
        self.assertTrue(pe.is_private_envelope(seen['delivery']['content']), 'the delivery shown is the signed envelope')
        measured = seen['delivery']['measured_by_your_client']
        self.assertEqual(len(measured['links']), 2, 'measured on the opened text')
        review = self.alice.prepare('valun_review_delivery', {'deal_id': did, 'decision': 'accept'})
        self.assertIn('recomputed from the encrypted delivery', review['text'])
        self.assertEqual(review['args']['expected_deliverable_sha256'], seen['delivery']['sha256'])
        stored = self.server.everything_stored()
        for s in SECRETS:
            self.assertNotIn(s, stored)

    def test_private_must_be_a_boolean(self):
        r = self.alice.call_safe('valun_propose', {'counterparty': 'bob', 'role': 'payer', 'title': 'T', 'description': 'D',
                                                   'deliverable': 'X', 'price': 1, 'private': 'yes'})
        self.assertEqual(r['error'], 'bad_arguments')
        self.assertIn('private must be true or false', r['message'])
        self.assertFalse([x for x in self.server.log if x['key'].startswith('POST')])


if __name__ == '__main__':
    unittest.main()
