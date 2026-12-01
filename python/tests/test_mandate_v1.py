"""Owner-signed mandate protocol, real Basis signatures and an offline mock HTTP server."""
import copy
import hashlib
import json
from pathlib import Path
import re
import time
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

from valun import basis as vb, client as vc, records, card_verify, avl, novation as nv


FIXTURE = json.loads((Path(__file__).parent / 'fixtures' / 'mandate-v1.json').read_text())
PIN = FIXTURE['signatures']['record']['server_pubkey']
NOW = '2026-12-01T00:00:00.000Z'
NFT = FIXTURE['body']['tracker_nft_id']
DEAL = 'vd_' + 'ab' * 8
CALL = 'vmc_' + 'cd' * 8


def key(number):
    secret = number.to_bytes(32, 'big')
    return secret, vb.public_key(secret).hex()


KEYS = {name: key(i) for i, name in enumerate(('owner', 'agent', 'creditor', 'server', 'attacker'), 1)}
IDS = {name: 'vp_' + str(i) * 12 for i, name in enumerate(('owner', 'agent', 'creditor'), 1)}


def sign(name, text):
    secret, pubkey = KEYS[name]
    return vb.sign(text.encode('utf-8'), secret, bytes.fromhex(pubkey)).hex()


class Store:
    def __init__(self, who):
        self.who = who
        self.state = {'participant_id': IDS[who], 'pubkey': KEYS[who][1], 'network': 'valun-testnet-1',
                      'server': 'http://valun.invalid', 'issued': {}}
        self.saves = 0

    def secret(self):
        return KEYS[self.who][0].hex()

    def token(self):
        return 'token'

    def save(self):
        self.saves += 1


class World:
    def __init__(self):
        self.envelope = None
        self.calls = []
        self.requests = []
        self.record_key = KEYS['server'][1]
        self.features = []
        self.bad_record = False
        self.bound_required = False
        self.template_patch = {}
        self.call_evidence = 'view'
        self.clients = {}
        for who in IDS:
            c = vc.Client(Store(who))
            c.request = lambda method, path, body=None, who=who, **kwargs: self.handle(who, method, path, body)
            self.clients[who] = c

    def view(self):
        return copy.deepcopy({'mandate': self.envelope, 'status': 'active', 'room': {'outstanding': 0},
                              **({'calls': self.calls} if self.call_evidence == 'view' else {})})

    def handle(self, who, method, path, body):
        self.requests.append((who, method, path, copy.deepcopy(body)))
        if path == '/pilot/v1/info':
            return {'network': 'valun-testnet-1', 'unit': 'nanoERG', 'tracker_nft_id': NFT, 'denomination': 'erg',
                    'mandate_record_pubkey': self.record_key, 'features': self.features, 'novation': dict(nv.CONTRACT)}
        if path == '/pilot/v1/me':
            return {'signed_mandate': copy.deepcopy(self.envelope) if who == 'agent' else None}
        if path.startswith('/pilot/v1/participants/'):
            name = next(name for name, pid in IDS.items() if path.endswith(pid))
            return {'id': IDS[name], 'pubkey': KEYS[name][1], 'status': 'active'}
        if path == '/pilot/v1/mandates' and method == 'POST':
            at = datetime.now(timezone.utc).isoformat(timespec='milliseconds').replace('+00:00', 'Z')
            h = records.mandate_hash(body['body'])
            for kind, role in (('grant', 'owner'), ('ack', 'agent')):
                assert vc._text_signed(KEYS[role][1], records.mandate_statements(h)[kind], body['signatures'][kind])
            self.envelope = {**copy.deepcopy(body), 'revocation': None}
            self.envelope['signatures']['record'] = {'recorded_at': at, 'server_pubkey': KEYS['server'][1],
                'signature': sign('attacker' if self.bad_record else 'server', records.mandate_statements(h, recorded_at=at)['record'])}
            return self.view()
        if path.startswith('/pilot/v1/mandates/'):
            if path.endswith('/revoke'):
                assert vc._text_signed(KEYS['owner'][1], records.mandate_statements(self.envelope['body'], revoked_at=body['revoked_at'])['revoke'], body['signature'])
                self.envelope['revocation'] = copy.deepcopy(body)
                return self.view()
            if path.endswith('/calls') and method == 'POST':
                assert vc._text_signed(KEYS[who][1], records.mandate_statements(self.envelope['body'], deal_id=body['deal_id'], call_id=body['call_id'], amount=body['amount'])['call'], body['signature'])
                self.calls.append({**copy.deepcopy(body), 'creditor': {'participant_id': IDS[who]}, 'state': 'open'})
                return self.view()
            if '/note-template' in path:
                call = self.calls[0]
                bound = '?bound=1' in path
                now = int(time.time() * 1000)
                ts = now // 1000 * 1000 + (nv.BOUND_MS if bound else 0)
                return {'issuer_pubkey': KEYS['owner'][1], 'recipient_pubkey': KEYS['creditor'][1],
                        'amount': call['amount'], 'prior_total': 0, 'prior_timestamp': 0, 'prior_note': None,
                        'total': call['amount'], 'timestamp': ts, 'tracker_nft_id': NFT, 'denomination': 'erg',
                        **({'call': copy.deepcopy(call)} if self.call_evidence == 'template' else {}), **self.template_patch}
            if path.endswith('/honor'):
                if self.bound_required and 'prior_signature' not in body['credit_note']:
                    raise vc.ValunError('bound_note_required', 'bound required', status=409)
                call = self.calls[0]
                assert vc._text_signed(KEYS['owner'][1], records.mandate_statements(self.envelope['body'], call_id=call['call_id'], amount=body['amount'])['honor'], body['signature'])
                note = body['credit_note']
                assert vc.verify_note(KEYS['owner'][1], KEYS['creditor'][1], note['total'], note['timestamp'], note['signature'], NFT, 'erg')
                if 'prior_signature' in note:
                    assert vc._verify_hex(KEYS['owner'][1], nv.prior_message(KEYS['owner'][1], KEYS['creditor'][1], 0, 0, note['timestamp'], NFT, 'erg'), note['prior_signature'])
                call['state'] = 'honored'
                return {**self.view(), 'call': copy.deepcopy(call)}
            return self.view()
        if path == '/pilot/v1/deals' or path.endswith('/counter'):
            return copy.deepcopy(body)
        raise AssertionError((method, path))

    def create(self, **options):
        owner, agent = self.clients['owner'], self.clients['agent']
        return agent.create_mandate(owner, per_deal=100, outstanding=300, cover_cap=300, **options)


class MandateFixtureTests(unittest.TestCase):
    def verify(self, env=None, **options):
        return records.verify_mandate_offline(FIXTURE if env is None else env, server_pubkey=options.pop('server_pubkey', PIN), now=options.pop('now', NOW), **options)

    def test_exact_fixture_hash_and_signatures(self):
        h = hashlib.sha256(vc.canonical(FIXTURE['body']).encode('utf-8')).hexdigest()
        self.assertEqual(FIXTURE['mandate_id'], 'vm_' + h)
        self.assertEqual(records.mandate_hash(FIXTURE['body']), h)
        self.assertEqual(records.mandate_id_of(FIXTURE['body']), FIXTURE['mandate_id'])
        result = self.verify()
        self.assertTrue(result['ok'], result)
        self.assertTrue(result['in_force'])
        self.assertEqual(result['status'], 'active')

    def test_time_boundaries(self):
        for at, status in [('2026-11-29T23:59:59.999Z', 'not_yet_valid'), ('2026-11-30T00:00:00.000Z', 'active'),
                           ('2026-12-30T00:00:00.000Z', 'expired')]:
            with self.subTest(at=at):
                result = self.verify(now=at)
                self.assertTrue(result['ok'])
                self.assertEqual(result['status'], status)
                self.assertEqual(result['in_force'], status == 'active')

    def test_no_pin_and_wrong_pin_fail(self):
        for pin in (None, KEYS['attacker'][1]):
            self.assertFalse(self.verify(server_pubkey=pin)['ok'])

    def test_every_signed_body_field_mutation_invalidates(self):
        paths = [('network',), ('unit',), ('tracker_nft_id',), ('nonce',), ('valid_from',), ('expires_at',),
                 ('owner', 'participant_id'), ('owner', 'pubkey'), ('agent', 'participant_id'), ('agent', 'pubkey'),
                 ('caps', 'per_deal'), ('caps', 'outstanding'), ('caps', 'per_period'), ('caps', 'period_seconds'), ('caps', 'lifetime'),
                 ('scope', 'categories'), ('scope', 'counterparties'), ('scope', 'only_own_proposals'), ('scope', 'max_offer_ttl_seconds'),
                 ('backing', 'owner_cover', 'cap_total'), ('backing', 'owner_cover', 'call_after_hours'),
                 ('backing', 'owner_cover', 'honor_within_hours'), ('backing', 'owner_cover', 'expires_at')]
        for path in paths:
            with self.subTest(path=path):
                env = copy.deepcopy(FIXTURE)
                parent = env['body']
                for part in path[:-1]:
                    parent = parent[part]
                value = parent[path[-1]]
                parent[path[-1]] = not value if type(value) is bool else value + 1 if type(value) is int else 'changed'
                self.assertFalse(self.verify(env)['ok'])

    def test_envelope_record_and_signature_mutations_fail(self):
        for path in [('mandate_id',), ('signatures', 'grant'), ('signatures', 'ack'),
                     ('signatures', 'record', 'recorded_at'), ('signatures', 'record', 'server_pubkey'),
                     ('signatures', 'record', 'signature')]:
            env = copy.deepcopy(FIXTURE)
            parent = env
            for part in path[:-1]:
                parent = parent[part]
            value = parent[path[-1]]
            parent[path[-1]] = ('0' if value[-1] != '0' else '1').join([value[:-1], ''])
            self.assertFalse(self.verify(env)['ok'], path)

    def test_duplicate_json_keys_at_every_level_rejected(self):
        raw = json.dumps(FIXTURE)
        for name, value in [('mandate_id', FIXTURE['mandate_id']), ('protocol', records.MANDATE_PROTOCOL),
                            ('per_deal', 1000000), ('grant', FIXTURE['signatures']['grant']), ('recorded_at', FIXTURE['signatures']['record']['recorded_at'])]:
            pair = json.dumps(name) + ': ' + json.dumps(value)
            mutated = raw.replace(pair, pair + ', ' + pair, 1)
            with self.assertRaises(ValueError):
                records.parse_mandate_envelope(mutated)
            self.assertFalse(self.verify(mutated)['ok'])

    def test_unknown_and_missing_keys_rejected(self):
        for path in [(), ('body',), ('body', 'owner'), ('body', 'caps'), ('body', 'scope'), ('body', 'backing'),
                     ('body', 'backing', 'owner_cover'), ('signatures',), ('signatures', 'record')]:
            env = copy.deepcopy(FIXTURE)
            parent = env
            for part in path:
                parent = parent[part]
            parent['unknown'] = None
            self.assertFalse(self.verify(env)['ok'], path)
        for key_name in FIXTURE['body']:
            env = copy.deepcopy(FIXTURE)
            del env['body'][key_name]
            self.assertFalse(self.verify(env)['ok'])

    def test_strict_numeric_scope_and_date_validation(self):
        for bad in (True, False, 0, -1, 1.5, 2 ** 53, '1', None):
            body = copy.deepcopy(FIXTURE['body'])
            body['caps']['per_deal'] = bad
            with self.assertRaises(ValueError):
                records.validate_mandate_body(body)
        for bad in (['summaries', 'research'], ['research', 'research'], ['UPPER'], 'research', [None]):
            body = copy.deepcopy(FIXTURE['body'])
            body['scope']['categories'] = bad
            with self.assertRaises(ValueError):
                records.validate_mandate_body(body)
        for bad in ('2026-11-30T00:00:00Z', '2026-11-30T00:00:00.00Z', '2026-11-30T00:00:00.000+00:00', '2026-02-30T00:00:00.000Z'):
            body = copy.deepcopy(FIXTURE['body'])
            body['valid_from'] = bad
            with self.assertRaises(ValueError):
                records.validate_mandate_body(body)

    def test_builder_defaults_and_sorted_sets(self):
        f = FIXTURE['body']
        body = records.build_mandate_body(owner=f['owner'], agent=f['agent'], network=f['network'], tracker_nft_id=NFT,
                unit=f['unit'], per_deal=1, outstanding=2, valid_from=f['valid_from'], expires_at=f['expires_at'],
                categories=['summaries', 'research', 'summaries'], cap_total=2, nonce='ab' * 16)
        self.assertEqual(body['caps'], {'per_deal': 1, 'outstanding': 2, 'per_period': None, 'period_seconds': None, 'lifetime': None})
        self.assertEqual(body['scope'], {'categories': ['research', 'summaries'], 'counterparties': 'any', 'only_own_proposals': True, 'max_offer_ttl_seconds': 7200})
        self.assertEqual(body['backing']['owner_cover']['call_after_hours'], 24)
        self.assertEqual(body['backing']['owner_cover']['honor_within_hours'], 72)

    def test_integral_json_numbers_have_javascript_canonical_form(self):
        body = copy.deepcopy(FIXTURE['body'])
        body['caps']['per_deal'] = 1000000.0
        self.assertEqual(records.mandate_hash(body), records.mandate_hash(FIXTURE['body']))
        texts = records.mandate_statements(records.mandate_hash(body), call_id=CALL, amount=1.0)
        self.assertTrue(texts['honor'].endswith('\n1'))

    def test_all_six_statements_and_signer_separation(self):
        h = records.mandate_hash(FIXTURE['body'])
        texts = records.mandate_statements(h, recorded_at=NOW, revoked_at=NOW, deal_id=DEAL, call_id=CALL, amount=7)
        suffixes = {'grant': h, 'ack': h, 'record': h + '\n' + NOW, 'revoke': h + '\n' + NOW,
                    'call': h + '\n' + DEAL + '\n' + CALL + '\n7', 'honor': h + '\n' + CALL + '\n7'}
        roles = {'grant': 'owner', 'ack': 'agent', 'record': 'server', 'revoke': 'owner', 'call': 'creditor', 'honor': 'owner'}
        for kind, text in texts.items():
            self.assertEqual(text, 'valun-pilot/mandate-' + kind + '/1\n' + suffixes[kind])
            signature = sign(roles[kind], text)
            self.assertTrue(vc._text_signed(KEYS[roles[kind]][1], text, signature))
            self.assertFalse(vc._text_signed(KEYS['attacker'][1], text, signature))
            self.assertFalse(vc._text_signed(KEYS[roles[kind]][1], text + '\n', signature))


class MandateRefusalWordsTests(unittest.TestCase):
    """Bounty #3 (Drop 1): verify_mandate_offline refuses in the JavaScript client's order and words (the whole corpus is
    js/test/fixtures/mandate-parity-python.json, replayed by js/test/mandates.test.js); and three verdicts that differed in
    0.8.15 no longer do."""

    def failed(self, env=None, **options):
        report = records.verify_mandate_offline(FIXTURE if env is None else env, server_pubkey=options.pop('server_pubkey', PIN),
                                                now=options.pop('now', NOW))
        return report, [c['detail'] for c in report['checks'] if not c['ok']]

    def body_with(self, **fields):
        env = copy.deepcopy(FIXTURE)
        env['body'].update(fields)
        return env

    def test_any_finite_time_is_judged_and_other_times_are_refused_in_the_same_words(self):
        for now, status in ((1e20, 'expired'), (-1e20, 'not_yet_valid'), (2 ** 60, 'expired'), (1795996799999.5, 'not_yet_valid'),
                            (1795996800000, 'active'), (datetime(2026, 12, 1, tzinfo=timezone.utc), 'active')):
            with self.subTest(now=now):
                report, failed = self.failed(now=now)
                self.assertEqual((report['ok'], report['status'], failed), (True, status, []))
        for now, words in ((True, 'invalid verification time'), (float('nan'), 'invalid verification time'),
                           (float('inf'), 'invalid verification time'), (10 ** 400, 'invalid verification time'),
                           ([], 'invalid verification time'), ('2026-12-01T00:00:00Z', 'now must be a canonical date'),
                           ('2026-11-30T24:00:00.000Z', 'now must be a canonical date'),
                           (datetime(2026, 12, 1), 'now must have a timezone')):
            with self.subTest(now=now):
                report, failed = self.failed(now=now)
                self.assertEqual((report['ok'], report['status'], failed), (False, 'invalid', [words]))

    def test_dates_are_canonical_ascii_instants_on_every_python(self):
        for value, words in (('2026-11-30T24:00:00.000Z', 'invalid mandate date'),        # CPython 3.14 reads it as midnight
                             ('2026-02-30T00:00:00.000Z', 'invalid mandate date'),
                             ('0000-11-30T00:00:00.000Z', 'invalid mandate date'),
                             ('٢٠٢٦-11-30T00:00:00.000Z', 'mandate dates must be YYYY-MM-DDTHH:mm:ss.sssZ'),
                             ('2026-11-30T00:00:00Z', 'mandate dates must be YYYY-MM-DDTHH:mm:ss.sssZ')):
            with self.subTest(value=value):
                self.assertEqual(self.failed(self.body_with(valid_from=value))[1], [words])
                with self.assertRaisesRegex(ValueError, '^' + re.escape(words) + '$'):
                    records.mandate_statements(records.mandate_hash(FIXTURE['body']), recorded_at=value)

    def test_json_text_is_read_as_strictly_and_worded_as_the_javascript_client(self):
        text = json.dumps(FIXTURE)
        for name, given, words in (
                ('1e400 where null is signed', text.replace('"lifetime": null', '"lifetime": 1e400'), 'JSON number out of range'),
                ('400 digits', text.replace('"per_deal": 1000000', '"per_deal": ' + '9' * 400), 'JSON number out of range'),
                ('NaN', text.replace('"per_deal": 1000000', '"per_deal": NaN'), 'invalid JSON value'),
                ('a bad escape', text.replace('"nanoERG"', '"nano\\qERG"'), 'invalid JSON string'),
                ('a raw control character', text.replace('"nanoERG"', '"nano\x01ERG"'), 'invalid JSON string'),
                ('a BOM in text', '﻿' + text, 'invalid JSON value'),
                ('a duplicate', text.replace('"unit": ', '"un\\u0069t": "x", "unit": ', 1), 'duplicate JSON key: unit'),
                ('cut after a key', text[:text.index('"protocol"') + 10], 'expected JSON colon'),
                ('trailing content', text + ' {}', 'trailing JSON content'),
                ('25 deep', text[:-1] + ', "deep": ' + '[' * 24 + '0' + ']' * 24 + '}', 'mandate JSON is too deeply nested'),
                ('a lone surrogate', text.replace('"valun-testnet-1"', '"\\ud800"'), 'a lone surrogate')):
            with self.subTest(name):
                report, failed = self.failed(given)
                self.assertEqual((report['ok'], failed), (False, [words]))
                with self.assertRaisesRegex(ValueError, '^' + re.escape(words) + '$'):
                    records.parse_mandate_envelope(given)
        for given in (text.replace('"per_deal": 1000000', '"per_deal": 1e6'), text.encode('utf-8-sig'), text.encode('utf-16')):
            with self.subTest(given=given[:12]):
                self.assertTrue(self.failed(given)[0]['ok'])

    def test_the_first_problem_in_the_shared_order_is_the_one_reported(self):
        env = self.body_with(network='', valid_from='bad', caps={**FIXTURE['body']['caps'], 'per_deal': None})
        self.assertEqual(self.failed(env)[1], ['mandate network and unit must be nonempty text'])
        env = self.body_with(valid_from='bad', backing={'owner_cover': None, 'x': 1})
        self.assertEqual(self.failed(env)[1], ['backing must contain exactly: owner_cover'])
        env = self.body_with(caps={**FIXTURE['body']['caps'], 'per_deal': None, 'outstanding': 0})
        self.assertEqual(self.failed(env)[1], ['caps.per_deal must be a positive safe integer'])
        self.assertEqual(self.failed(self.body_with(network='\ud800'))[1], ['a lone surrogate'])


class MandateClientTests(unittest.TestCase):
    def setUp(self):
        self.world = World()
        self.owner, self.agent, self.creditor = (self.world.clients[name] for name in ('owner', 'agent', 'creditor'))

    def test_create_record_pin_and_get(self):
        result = self.world.create()
        mid = result['mandate']['mandate_id']
        self.assertEqual(self.agent.state['mandate_record_pubkey'], KEYS['server'][1])
        self.assertEqual(self.agent.get_mandate(mid), result)
        self.assertTrue(records.verify_mandate_offline(result['mandate'], KEYS['server'][1])['ok'])
        self.assertTrue(any(path == '/pilot/v1/mandates' for _, _, path, _ in self.world.requests))

    def test_server_key_swap_fails_and_keeps_pin(self):
        self.agent.info()
        self.world.record_key = KEYS['attacker'][1]
        with self.assertRaises(vc.ValunError) as error:
            self.agent.info()
        self.assertEqual(error.exception.code, 'mandate_record_key_changed')
        self.assertEqual(self.agent.state['mandate_record_pubkey'], KEYS['server'][1])

    def test_nested_pin_swap_and_conflicting_pins_fail(self):
        self.agent.state['pins'] = {'tracker_nft_id': NFT, 'denomination': 'erg', 'mandate_record_pubkey': KEYS['attacker'][1]}
        with self.assertRaises(vc.ValunError):
            self.agent.info()
        self.agent.state['mandate_record_pubkey'] = KEYS['server'][1]
        with self.assertRaises(vc.ValunError):
            self.agent.info()

    def test_tampered_returned_record_rejected(self):
        self.world.bad_record = True
        with self.assertRaises(vc.ValunError):
            self.world.create()

    def test_owner_grant_transfer_and_wrong_agent_rejected(self):
        grant = self.owner.prepare_mandate(self.agent, per_deal=100, outstanding=300)
        self.assertNotIn('ack', grant['signatures'])
        with self.assertRaises(vc.ValunError):
            self.creditor.create_mandate(grant)
        self.assertTrue(self.agent.create_mandate(json.dumps(grant))['mandate']['signatures']['ack'])

    def test_tampered_grant_never_signed_or_posted(self):
        grant = self.owner.prepare_mandate(self.agent, per_deal=100, outstanding=300)
        grant['body']['caps']['per_deal'] += 1
        with patch.object(self.agent, '_sign', side_effect=AssertionError('must not sign')):
            with self.assertRaises(vc.ValunError):
                self.agent.create_mandate(grant)

    def test_wrong_grant_id_never_acknowledged(self):
        grant = self.owner.prepare_mandate(self.agent, per_deal=100, outstanding=300)
        grant['mandate_id'] = 'vm_' + '00' * 32
        with patch.object(self.agent, '_sign', side_effect=AssertionError('must not sign')):
            with self.assertRaises(vc.ValunError):
                self.agent.create_mandate(grant)

    def test_grant_and_ack_signers_are_offline(self):
        grant = self.owner.prepare_mandate(self.agent, per_deal=100, outstanding=300)
        with patch.object(self.owner, 'request', side_effect=AssertionError('must not read')), patch.object(self.agent, 'request', side_effect=AssertionError('must not read')):
            self.assertTrue(self.owner.sign_mandate_grant(grant['body']))
            self.assertTrue(self.agent.sign_mandate_ack(grant['body']))

    def test_revoke_and_tampered_revocation(self):
        result = self.world.create()
        mid = result['mandate']['mandate_id']
        result = self.owner.revoke_mandate(mid)
        report = records.verify_mandate_offline(result['mandate'], KEYS['server'][1])
        self.assertTrue(report['ok'])
        self.assertEqual(report['status'], 'revoked')
        self.assertFalse(report['in_force'])
        result['mandate']['revocation']['signature'] = sign('agent', records.mandate_statements(result['mandate']['body'], revoked_at=result['mandate']['revocation']['revoked_at'])['revoke'])
        self.assertFalse(records.verify_mandate_offline(result['mandate'], KEYS['server'][1])['ok'])

    def test_unsigned_and_wrong_role_records_fail(self):
        grant = self.owner.prepare_mandate(self.agent, per_deal=100, outstanding=300)
        with self.assertRaises(vc.ValunError):
            self.agent.record_mandate(grant)
        with self.assertRaises(vc.ValunError):
            self.owner.sign_mandate_ack(grant['body'])

    def test_get_unverified_returns_bad_proof_for_inspection(self):
        self.world.create()
        self.world.envelope['signatures']['record']['signature'] = sign('attacker', 'wrong')
        mid = self.world.envelope['mandate_id']
        self.assertEqual(self.agent.get_mandate(mid, verify=False)['mandate'], self.world.envelope)
        with self.assertRaises(vc.ValunError):
            self.agent.get_mandate(mid)

    def public_client(self, info_patch=None):
        public = vc.Client(Store('creditor'))
        public.state = public.store.state = {'server': 'http://valun.invalid'}
        def request(method, path, body=None, **options):
            if path == '/pilot/v1/info':
                return {**self.world.handle('creditor', method, path, body), **(info_patch or {})}
            self.assertFalse(options.get('auth', True))
            return self.world.handle('creditor', method, path, body)
        public.request = request
        return public

    def test_public_get_verifies_without_joined_profile(self):
        recorded = self.world.create()
        public = self.public_client()
        result = public.get_mandate(recorded['mandate']['mandate_id'])
        self.assertEqual(result, recorded)
        self.assertEqual(public.state['mandate_record_pubkey'], KEYS['server'][1])
        self.assertIsNone(public.participant_id)
        self.assertNotIn('network', public.state)

    def test_public_get_checks_id_signature_and_info_network(self):
        recorded = self.world.create()
        mid = recorded['mandate']['mandate_id']
        with self.assertRaises(vc.ValunError):
            self.public_client().get_mandate('vm_' + '00' * 32)
        for field in ('network', 'unit', 'tracker_nft_id'):
            with self.subTest(field=field), self.assertRaises(vc.ValunError):
                self.public_client({field: 'different'}).get_mandate(mid)
        self.world.envelope['signatures']['ack'] = sign('attacker', 'wrong')
        with self.assertRaises(vc.ValunError):
            self.public_client().get_mandate(mid)

    def test_public_get_without_record_key_returns_raw(self):
        recorded = self.world.create()
        public = self.public_client({'mandate_record_pubkey': None})
        self.world.envelope['signatures']['ack'] = sign('attacker', 'wrong')
        self.assertEqual(public.get_mandate(recorded['mandate']['mandate_id']), self.world.view())
        self.assertNotIn('mandate_record_pubkey', public.state)
        with self.assertRaises(vc.ValunError):
            public.record_mandate(recorded['mandate'])

    def proposal(self, **options):
        return self.agent.propose(IDS['creditor'], 'payer', 'Title', 'Description', 'Text', 10, **options)

    def test_auto_attachment_and_default_ttl(self):
        self.world.create(categories=['research'])
        result = self.proposal(category='research')
        t = result['terms']
        self.assertEqual(t['mandate'], {'mandate_id': self.world.envelope['mandate_id'], 'category': 'research'})
        expiry = datetime.fromisoformat(t['offer_expires_at'].replace('Z', '+00:00'))
        self.assertLessEqual((expiry - datetime.now(timezone.utc)).total_seconds(), 7200)
        self.assertGreater((expiry - datetime.now(timezone.utc)).total_seconds(), 7190)
        self.assertNotIn('signed_mandate', result)

    def test_scope_and_explicit_ttl_fail_before_signing(self):
        self.world.create(categories=['research'])
        for options in ({'category': 'other'}, {'category': 'research', 'offer_ttl_hours': 24}, {'category': 'INVALID'}):
            with patch.object(self.agent, '_sign', side_effect=AssertionError('must not sign')):
                with self.assertRaises(vc.ValunError):
                    self.proposal(**options)

    def test_explicit_envelope_and_legacy_omission(self):
        result = self.proposal()
        self.assertNotIn('mandate', result['terms'])
        self.world.create()
        result = self.proposal(signed_mandate=self.world.envelope)
        self.assertEqual(result['terms']['mandate']['category'], None)

    def test_optional_terms_shape_is_strict(self):
        for bad in ({}, {'mandate_id': FIXTURE['mandate_id']}, {'mandate_id': FIXTURE['mandate_id'], 'category': None, 'extra': 1},
                    {'mandate_id': 'vm_bad', 'category': None}, {'mandate_id': FIXTURE['mandate_id'], 'category': 'A'}):
            with self.assertRaises(vc.ValunError):
                self.agent._check_terms_mandate(bad)

    def test_payer_counter_keeps_mandate_category_and_clamps_ttl(self):
        self.world.create(categories=['research'])
        proposal = self.proposal(category='research')
        self.agent.deal = lambda _: {'current': {**proposal, 'by': IDS['agent']}}
        result = self.agent.counter(proposal['terms']['deal_id'], price=11)
        self.assertEqual(result['terms']['mandate'], proposal['terms']['mandate'])
        self.assertEqual(result['terms']['version'], 2)
        self.assertLessEqual(result['terms']['offer_expires_at'], proposal['terms']['offer_expires_at'])

    def test_revoked_auto_mandate_is_omitted_but_explicit_use_rejected(self):
        self.world.create()
        mid = self.world.envelope['mandate_id']
        self.owner.revoke_mandate(mid)
        self.assertNotIn('mandate', self.proposal()['terms'])
        with self.assertRaises(vc.ValunError):
            self.proposal(mandate_id=mid)

    def call(self):
        self.world.create()
        mid = self.world.envelope['mandate_id']
        self.creditor.call_mandate_cover(mid, DEAL, 10)
        return mid, self.world.calls[0]['call_id']

    def test_call_and_honor_real_signatures(self):
        mid, cid = self.call()
        result = self.owner.honor_mandate_cover(mid, cid, expected_amount=10, expected_recipient_pubkey=KEYS['creditor'][1])
        self.assertEqual(result['calls'][0]['state'], 'honored')
        self.assertEqual(self.owner.state['mandate_honors'][mid][cid]['state'], 'honored')
        self.assertEqual(records.confirmed_total(self.owner.state['records'], KEYS['owner'][1] + '>' + KEYS['creditor'][1]), 10)

    def test_bound_note_retry(self):
        mid, cid = self.call()
        self.world.bound_required = True
        result = self.owner.honor_mandate_cover(mid, cid)
        self.assertEqual(result['calls'][0]['state'], 'honored')
        self.assertTrue(any(path.endswith('note-template?bound=1') for _, _, path, _ in self.world.requests))

    def test_honor_embedded_template_call_without_view_calls(self):
        mid, cid = self.call()
        self.world.call_evidence = 'template'
        result = self.owner.honor_mandate_cover(mid, cid)
        self.assertEqual(result['call']['state'], 'honored')
        self.assertEqual(self.owner.state['mandate_honors'][mid][cid]['state'], 'honored')

    def test_honor_template_only_and_bound_retry(self):
        for bound in (False, True):
            with self.subTest(bound=bound):
                self.setUp()
                mid, cid = self.call()
                self.world.call_evidence = 'none'
                self.world.bound_required = bound
                result = self.owner.honor_mandate_cover(mid, cid)
                self.assertEqual(result['call']['state'], 'honored')
                self.assertEqual(self.owner.state['mandate_honors'][mid][cid]['state'], 'honored')

    def test_template_only_scoping_and_self_creditor_fail(self):
        for fields in ({'mandate_id': 'vm_' + 'ff' * 32}, {'call_id': CALL},
                       {'recipient_pubkey': KEYS['owner'][1]}, {'recipient_pubkey': KEYS['agent'][1]},
                       {'recipient_pubkey': '02' + 'ff' * 32}, {'amount': 301, 'total': 301}):
            with self.subTest(fields=fields):
                self.setUp()
                mid, cid = self.call()
                self.world.call_evidence = 'none'
                self.world.template_patch.update(fields)
                with patch.object(self.owner, '_sign', side_effect=AssertionError('must not sign')), patch.object(self.owner, '_sign_message', side_effect=AssertionError('must not sign')):
                    with self.assertRaises(vc.ValunError):
                        self.owner.honor_mandate_cover(mid, cid)

    def test_honor_stale_approval_bad_call_and_bad_template_never_sign(self):
        for mode in ('amount', 'recipient', 'call', 'template'):
            with self.subTest(mode=mode):
                self.setUp()
                mid, cid = self.call()
                options = {}
                if mode == 'amount':
                    options['expected_amount'] = 11
                if mode == 'recipient':
                    options['expected_recipient_pubkey'] = KEYS['attacker'][1]
                if mode == 'call':
                    self.world.calls[0]['amount'] = 11
                if mode == 'template':
                    self.world.template_patch['recipient_pubkey'] = KEYS['attacker'][1]
                with patch.object(self.owner, '_sign', side_effect=AssertionError('must not sign')), patch.object(self.owner, '_sign_message', side_effect=AssertionError('must not sign')):
                    with self.assertRaises(vc.ValunError):
                        self.owner.honor_mandate_cover(mid, cid, **options)

    def test_card_signed_mandate_checks_and_binding(self):
        self.world.create()
        digest = avl.build_tree([])['digest']
        card = {'card': 1, 'network': 'valun-testnet-1', 'agent': {'id': IDS['agent']}, 'mandate': {},
                'signed_mandate': copy.deepcopy(self.world.envelope), 'anchor_proof': {
                    'protocol': 'valun-card-proof/1', 'construction': 'basis-avl/1', 'proof_protocol': avl.PROOF_PROTOCOL,
                    'tracker_nft_id': NFT, 'tree_digest': digest, 'r5_hex': avl.r5_hex(digest), 'denomination': 'erg',
                    'edges': [], 'agent_pubkeys': [KEYS['agent'][1]]}}
        card['card_hash'] = vc.sha256_hex(vc.canonical({'card': 1, 'network': card['network'], 'agent': IDS['agent'], 'mandate': {}}))
        result = card_verify.verify_card_packet(card, mandate_record_pubkey=KEYS['server'][1])
        self.assertTrue(result['valid'], result)
        self.assertTrue(result['signed_mandate']['ok'])
        # The anchor lists only the key the mandate names: nothing is left unproved, and authenticity is not a limit.
        self.assertEqual((result['mandate_verified'], result['mandate_agent_pubkey'], result['unproved_agent_pubkeys']),
                         (True, KEYS['agent'][1], []))
        self.assertIs(result['mandate_in_force'], result['signed_mandate']['in_force'])
        self.assertNotIn('mandate authenticity', result['does_not_prove'])
        self.assertNotIn(card_verify.KEY_OWNERSHIP, result['does_not_prove'])
        # An earlier key the server lists is the server's word: reported as unproved, refused under strict_identity.
        other = copy.deepcopy(card)
        other['anchor_proof']['agent_pubkeys'].append(KEYS['attacker'][1])
        loose = card_verify.verify_card_packet(other, mandate_record_pubkey=KEYS['server'][1])
        self.assertEqual((loose['valid'], loose['unproved_agent_pubkeys']), (True, [KEYS['attacker'][1]]))
        self.assertIn(card_verify.KEY_OWNERSHIP, loose['does_not_prove'])
        strict = card_verify.verify_card_packet(other, mandate_record_pubkey=KEYS['server'][1], strict_identity=True)
        self.assertEqual(strict['code'], 'unbound_agent_pubkeys')
        unpinned = card_verify.verify_card_packet(card, mandate_record_pubkey=None)
        self.assertFalse(unpinned['valid'])
        self.assertEqual(unpinned['code'], 'mandate_key_not_pinned')
        card['signed_mandate']['signatures']['ack'] = sign('attacker', 'wrong')
        self.assertFalse(card_verify.verify_card_packet(card, mandate_record_pubkey=KEYS['server'][1])['valid'])


if __name__ == '__main__':
    unittest.main()
