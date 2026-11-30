"""Mandate CLI, status and approval adapters, without network access."""
import copy
import io
import json
from contextlib import redirect_stdout
from pathlib import Path
from types import SimpleNamespace
import unittest
from unittest.mock import Mock, patch

from valun import agent, cli, client, schemas


VECTOR_PATH = Path(__file__).parent / 'fixtures' / 'mandate-v1.json'
VECTOR = json.loads(VECTOR_PATH.read_text(encoding='utf-8'))
KEY = VECTOR['signatures']['record']['server_pubkey']
MID = VECTOR['mandate_id']
CID = 'vmc_' + '12' * 8
ROOM = {'room_left': 1500000, 'reserved_by_offers': 500000,
        'per_period': {'room_left': 3500000}, 'cover': {'available': 2000000}}


class MandateAdapters(unittest.TestCase):
    def run_cli(self, argv):
        output = io.StringIO()
        with redirect_stdout(output):
            code = cli.main(argv)
        return code, json.loads(output.getvalue())

    def test_cli_offline_vector_and_duplicate_rejection(self):
        with patch.object(cli, '_store', side_effect=AssertionError('offline verification reads no profile')):
            code, result = self.run_cli(['mandate', 'verify', str(VECTOR_PATH), '--server-pubkey', KEY])
            self.assertEqual(code, 0)
            self.assertTrue(result['ok'])
            self.assertEqual(result['mandate_id'], MID)
            raw = json.dumps(VECTOR).replace('"protocol":', '"protocol":"bad", "protocol":', 1)
            code, result = self.run_cli(['mandate', 'verify', raw, '--server-pubkey', KEY])
            self.assertEqual(code, 1)
            self.assertFalse(result['ok'])

    def test_cli_show_revoke_create_and_grant_file(self):
        store = SimpleNamespace(state={'server': 'https://valun.invalid'})
        fake = Mock()
        fake.state = {'server': 'https://valun.invalid', 'mandate_record_pubkey': KEY}
        fake.participant_id = VECTOR['body']['agent']['participant_id']
        fake.pubkey = VECTOR['body']['agent']['pubkey']
        answer = {'mandate': VECTOR, 'status': 'active', 'room': ROOM}
        fake.get_mandate.return_value = answer
        fake.revoke_mandate.return_value = answer
        fake.prepare_mandate.return_value = VECTOR
        fake.create_mandate.return_value = answer
        with patch.object(cli, '_store', return_value=store), patch.object(cli.vc, 'Client', return_value=fake):
            self.assertEqual(self.run_cli(['mandate', 'show', MID])[1], answer)
            self.assertEqual(self.run_cli(['mandate', 'revoke', MID])[0], 0)
            fake.revoke_mandate.assert_called_once_with(MID)
            flags = ['mandate', 'create', '--agent', 'worker', '--owner-profile', 'owner',
                     '--per-deal', '1000000', '--outstanding', '2000000', '--per-period', '4000000',
                     '--period-seconds', '2592000', '--categories', 'summaries,research', '--cover-cap', '2000000']
            self.assertEqual(self.run_cli(flags)[1], answer)
            self.assertEqual(fake.prepare_mandate.call_args.kwargs['max_offer_ttl_seconds'], 7200)
            self.assertTrue(fake.prepare_mandate.call_args.kwargs['only_own_proposals'])
            self.assertEqual(self.run_cli(flags + ['--prepare-only'])[1], VECTOR)
            self.assertEqual(self.run_cli(['mandate', 'create', '--agent', 'worker', '--grant-file', str(VECTOR_PATH)])[0], 0)
            fake.create_mandate.assert_called_with(VECTOR)

    def test_cli_propose_preserves_category_and_unspecified_ttl(self):
        with patch.object(cli, 'cmd_call', return_value=0) as call:
            self.assertEqual(cli.main(['propose', '--counterparty', 'worker', '--role', 'payer', '--title', 'Research',
                '--description', 'A short brief', '--deliverable', 'Markdown', '--price', '50', '--category', 'research']), 0)
        args = json.loads(call.call_args.args[0].json)
        self.assertEqual(args['category'], 'research')
        self.assertNotIn('offer_valid_hours', args)

    def fake_agent(self):
        c = Mock()
        c.state = {'server': 'https://valun.invalid', 'mandate_record_pubkey': KEY}
        c.unit, c.network, c.pubkey = 'nanoERG', 'valun-testnet-1', VECTOR['body']['owner']['pubkey']
        c.me.return_value = {'participant': {'id': VECTOR['body']['agent']['participant_id']},
            'mandate': {}, 'mandate_version': 1, 'position': {}, 'authority': 'agent',
            'signed_mandate': copy.deepcopy(VECTOR), 'mandate_room': copy.deepcopy(ROOM)}
        c.info.return_value = {'network': 'valun-testnet-1', 'unit': 'nanoERG', 'features': [], 'mandate_record_pubkey': KEY}
        c.get_mandate.return_value = {'mandate': VECTOR, 'status': 'active', 'room': ROOM}
        c.request.return_value = {'amount': 250, 'recipient_pubkey': VECTOR['body']['agent']['pubkey']}
        a = agent.ValunAgent(None, process_consents=False)
        a.client = lambda require_connection=True: c
        return a, c

    def test_status_preserves_signed_mandate_room_and_verification_full_and_brief(self):
        a, _ = self.fake_agent()
        for brief in (False, True):
            result = a.call('valun_status', {'brief': brief})
            self.assertEqual(result['signed_mandate'], VECTOR)
            self.assertEqual(result['mandate_room'], ROOM)
            self.assertTrue(result['mandate_verification']['ok'])

    def test_tool_dispatch_and_bound_honor_approval(self):
        a, c = self.fake_agent()
        for action in ('show', 'verify', 'call_cover'):
            self.assertFalse(a.is_commitment('valun_mandate', {'action': action}))
        self.assertTrue(a.is_commitment('valun_mandate', {'action': 'honor_cover'}))
        self.assertTrue(a.is_commitment('valun_mandate', {'action': 'HONOR'}))
        self.assertTrue(a.call('valun_mandate', {'action': 'verify', 'envelope': json.dumps(VECTOR)})['ok'])
        a.call('valun_mandate', {'action': 'call_cover', 'mandate_id': MID, 'deal_id': 'vd_' + '34' * 8, 'amount': 250})
        c.call_mandate_cover.assert_called_once_with(MID, 'vd_' + '34' * 8, 250)
        prepared = a.prepare('valun_mandate', {'action': 'honor_cover', 'mandate_id': MID, 'call_id': CID})
        self.assertEqual(prepared['args']['expected_amount'], 250)
        self.assertIn(VECTOR['body']['agent']['pubkey'], prepared['text'])
        a.call('valun_mandate', prepared['args'])
        c.honor_mandate_cover.assert_called_once_with(MID, CID, expected_amount=250,
                                                   expected_recipient_pubkey=VECTOR['body']['agent']['pubkey'])
        with self.assertRaises(client.ValunError):
            a.prepare('valun_mandate', {**prepared['args'], 'expected_amount': 251})

    def test_compact_schema_keeps_mandate_contract(self):
        for compact in (False, True):
            tool = next(t for t in schemas.for_network(compact=compact) if t['name'] == 'valun_mandate')
            self.assertEqual(tool['parameters']['properties']['action']['enum'], ['show', 'verify', 'call_cover', 'honor_cover'])
            self.assertLess(len(tool['description']), 220)


if __name__ == '__main__':
    unittest.main()
