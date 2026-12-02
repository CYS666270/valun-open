"""Opt-in schema and read budgets, including the CLI's JSON-RPC stdio boundary."""
import copy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import textwrap
import unittest
from unittest import mock

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / 'python' / 'src'))
from valun import agent as va, mcp_server, offers, schemas  # noqa: E402

READS = {
    'valun_status': {},
    'valun_evaluate_offer': {'deal_id': 'vd_' + 'a' * 16},
    'valun_match_payment': {'payee': 'alice', 'amount': 1000000},
}
TRUTHY = ('1', 'true', 'yes', 'on', ' TRUE ', '\tYes\n')
FALSY = ('', '0', 'false', 'no', 'off', 'enabled')


def structure(value):
    """Remove prose only; retain a *property* named description and every other field/order."""
    if isinstance(value, dict):
        return {k: structure(v) for k, v in value.items() if not (k == 'description' and isinstance(v, str))}
    if isinstance(value, list):
        return [structure(v) for v in value]
    return value


class CleanEnvironment(unittest.TestCase):
    def setUp(self):
        env = mock.patch.dict(os.environ)
        env.start()
        self.addCleanup(env.stop)
        os.environ.pop('VALUN_COMPACT_SCHEMAS', None)
        os.environ.pop('VALUN_BRIEF_READS', None)


class CompactSchemas(CleanEnvironment):
    def test_size_and_every_structural_field_including_order(self):
        for network in (schemas.PILOT, schemas.TESTNET, None):
            with self.subTest(network=network):
                full = copy.deepcopy(schemas.for_network(network))
                compact = schemas.for_network(network, compact=True)
                encoded = json.dumps(compact)
                self.assertLessEqual(len(encoded.encode('utf-8')), 8400)  # 17 tools including mandate; JSON with spaces
                if network != schemas.PILOT:
                    self.assertLessEqual(len(encoded), len(json.dumps(full)) * .25)
                self.assertEqual(len(compact), 17)
                self.assertEqual(json.dumps(structure(compact)), json.dumps(structure(full)))
                for tool in compact:
                    self.assertTrue(tool['description'].strip(), tool['name'])
                    for prop in tool['parameters']['properties'].values():
                        self.assertLessEqual(len(prop.get('description', '')), 90)
                self.assertEqual(schemas.for_network(network), full, 'compaction cannot mutate full schemas')

    def test_units_and_operational_guidance(self):
        compact = schemas.for_network(schemas.TESTNET, compact=True)
        text = json.dumps(compact)
        self.assertIn('nanoERG', text)
        self.assertIn('Ergo testnet', text)
        self.assertNotRegex(text, r'\bPC\b|pilot')
        self.assertIn('PC', json.dumps(schemas.for_network(schemas.PILOT, compact=True)))
        by = {t['name']: json.dumps(t) for t in compact}
        for word in ('read-only', 'offline', 'signature', 'receipt', 'reserve', 'mandate',
                     'decision_options.accept.args', 'expected_terms_hash'):
            self.assertIn(word.lower(), by['valun_evaluate_offer'].lower())
        for word in ('accept', 'expected_terms_hash', 'counter', 'price', 'pay_with'):
            self.assertIn(word, by['valun_respond'])
        for word in ('held', 'issuer', 'nanoERG'):
            self.assertIn(word.lower(), by['valun_propose'].lower())

    def test_default_full_payloads_still_equal_the_existing_parity_fixture(self):
        fixture = json.loads((ROOT / 'js/test/fixtures/schemas-python.json').read_text(encoding='utf-8'))
        for network, key in ((schemas.PILOT, 'tools'), (schemas.TESTNET, 'tools_testnet'), (None, 'tools_not_joined')):
            self.assertEqual(json.dumps(schemas.for_network(network)), json.dumps(fixture[key]))
        self.assertEqual(schemas.for_network(), schemas.for_network(schemas.TESTNET))

    def test_env_helpers_and_explicit_overrides_without_changing_pure_default(self):
        for network in (schemas.PILOT, schemas.TESTNET, None):
            full = schemas.for_network(network)
            compact = schemas.for_network(network, compact=True)
            for flag in (*TRUTHY, *FALSY):
                with self.subTest(network=network, flag=flag):
                    os.environ['VALUN_COMPACT_SCHEMAS'] = flag
                    want = compact if flag in TRUTHY else full
                    self.assertEqual(schemas.for_network(network), full)
                    self.assertEqual(schemas.for_network(network, compact=False), full)
                    self.assertEqual(schemas.for_network(network, compact=True), compact)
                    self.assertEqual(schemas.for_network(network, compact=None), want)
                    self.assertEqual(schemas.tool_schemas(network), want)
                    self.assertEqual(schemas.tool_schemas(network, compact=False), full)
                    self.assertEqual(schemas.tool_schemas(network, compact=True), compact)

    def test_mcp_annotations_and_input_schema_structure_do_not_change(self):
        for network in (schemas.PILOT, schemas.TESTNET, None):
            for mode in ('ask', 'none', 'client-prompt', 'console'):
                full = mcp_server.tool_list(mode, network, compact=False)
                compact = mcp_server.tool_list(mode, network, compact=True)
                self.assertEqual(json.dumps(structure(full)), json.dumps(structure(compact)))

    def test_agent_schema_helper_uses_local_profile_network_and_overrides(self):
        cases = (
            ({'network': schemas.PILOT}, schemas.PILOT),
            ({'network': schemas.TESTNET}, schemas.TESTNET),
            ({'participant_id': 'vp_' + 'a' * 12}, schemas.PILOT),
            ({}, schemas.TESTNET),
        )
        with tempfile.TemporaryDirectory(prefix='valun-agent-schemas-') as home:
            path = Path(home) / 'profile.json'
            with mock.patch.object(va.vc.Client, 'request', side_effect=AssertionError('schemas must stay local')) as request:
                for state, network in cases:
                    path.write_text(json.dumps(state), encoding='utf-8', newline='\n')
                    for store in (path, va.vc.FileStore(path)):
                        agent = va.ValunAgent(store)
                        full = schemas.for_network(network)
                        compact = schemas.for_network(network, compact=True)
                        for env in (None, ' ON ', 'false'):
                            with self.subTest(state=state, path=isinstance(store, Path), env=env):
                                if env is None:
                                    os.environ.pop('VALUN_COMPACT_SCHEMAS', None)
                                else:
                                    os.environ['VALUN_COMPACT_SCHEMAS'] = env
                                self.assertEqual(agent.tool_schemas(), compact if env == ' ON ' else full)
                                self.assertEqual(agent.tool_schemas(compact=False), full)
                                self.assertEqual(agent.tool_schemas(compact=True), compact)
                request.assert_not_called()


class BriefReads(CleanEnvironment):
    def make_agent(self, **options):
        a = va.ValunAgent(None, process_consents=False, **options)
        a._full_status = lambda: {'connected': True, 'network': schemas.TESTNET, 'honest_labels': {'detail': 'full'}}
        client = mock.Mock(unit='nanoERG')
        client.evaluate_offer.side_effect = lambda deal_id, brief: {'brief': brief}
        client.match_payment.side_effect = lambda payee, amount, brief: {'brief': brief}
        a.client = lambda *args, **kwargs: client
        return a

    def assert_reads(self, agent, expected):
        for name, args in READS.items():
            for direct in (False, True):
                for override in (None, False, True):
                    with self.subTest(name=name, direct=direct, override=override):
                        given = dict(args, **({} if override is None else {'brief': override}))
                        before = copy.deepcopy(given)
                        result = agent.handlers[name](given) if direct else agent.call(name, given)
                        self.assertIs(result.get('brief', False), expected if override is None else override)
                        self.assertEqual(given, before, 'caller arguments are not mutated')

    def test_unset_and_constructor_overrides(self):
        self.assert_reads(self.make_agent(), False)
        self.assert_reads(self.make_agent(brief_reads=True), True)
        self.assert_reads(self.make_agent(brief_reads=False), False)

    def test_env_truth_values_and_explicit_constructor_false(self):
        for flag in (*TRUTHY, *FALSY):
            with self.subTest(flag=flag):
                os.environ['VALUN_BRIEF_READS'] = flag
                self.assert_reads(self.make_agent(), flag in TRUTHY)
                self.assert_reads(self.make_agent(brief_reads=False), False)
                self.assert_reads(self.make_agent(brief_reads=True), True)

    def test_legacy_profile_default_and_explicit_null_keep_their_behavior(self):
        self.assert_reads(self.make_agent(brief_status=True, brief_reads=False), True)
        for legacy in (False, True):
            a = self.make_agent(brief_reads=True, brief_status=legacy)
            for name, args in READS.items():
                for direct in (False, True):
                    with self.subTest(legacy=legacy, name=name, direct=direct):
                        given = dict(args, brief=None)
                        result = a.handlers[name](given) if direct else a.call(name, given)
                        self.assertIs(result.get('brief', False), legacy)
                        self.assertIsNone(given['brief'])
                for bad in ('true', 1, [], {}):
                    self.assertEqual(a.call_safe(name, dict(args, brief=bad))['error'], 'bad_arguments')

    def test_other_tools_receive_no_new_arguments(self):
        a = self.make_agent(brief_reads=True)
        a.handlers['valun_directory'] = lambda args: dict(args)
        self.assertEqual(a.call('valun_directory', {'limit': 3}), {'limit': 3})

    def test_real_evaluation_and_match_packets_keep_the_same_checks(self):
        import test_evaluate_offer as reference
        w = reference.world()
        for name, role, routes, args, project in (
            ('valun_evaluate_offer', reference.PAYEE, w.payee_routes(), {'deal_id': reference.D2}, offers.brief_evaluation),
            ('valun_match_payment', reference.HOLDER, w.payer_routes(),
             {'payee': 'alice', 'amount': reference.q.PRICE}, offers.brief_match),
        ):
            server = reference.Served(routes)
            with mock.patch.object(reference.vc.Client, 'request',
                                   lambda c, method, path, body=None, **kw: server.request(method, path, body)):
                a = va.ValunAgent(reference.Store(role), brief_reads=True, process_consents=False)
                full = a.call(name, dict(args, brief=False))
                brief = a.call(name, args)
                self.assertIs(brief['brief'], True)
                self.assertEqual(brief, va.with_unit_neutral_names(project(full)))
                self.assertLess(len(json.dumps(brief)), len(json.dumps(full)))
                self.assertEqual(server.posts, [])


class McpStdio(CleanEnvironment):
    # Replace external reads only; CLI parsing, agent dispatch, brief selection and MCP transport are real.
    READ_STUB = textwrap.dedent('''
        from valun.agent import ValunAgent
        from valun.cli import main
        class Client:
            unit = 'nanoERG'
            def evaluate_offer(self, deal_id, brief=False):
                return {'brief': brief}
            def match_payment(self, payee, amount, brief=False):
                return {'brief': brief}
        ValunAgent.client = lambda self, *args, **kwargs: Client()
        ValunAgent._full_status = lambda self: {'connected': True, 'network': 'valun-testnet-1'}
        raise SystemExit(main())
    ''')

    def exchange(self, flags=(), env=None, calls=(), stub_reads=False):
        requests = [
            {'jsonrpc': '2.0', 'id': 1, 'method': 'initialize',
             'params': {'protocolVersion': '2025-06-18', 'capabilities': {}}},
            {'jsonrpc': '2.0', 'method': 'notifications/initialized'},
            {'jsonrpc': '2.0', 'id': 2, 'method': 'tools/list'},
        ]
        requests += [{'jsonrpc': '2.0', 'id': i + 3, 'method': 'tools/call',
                      'params': {'name': name, 'arguments': args}} for i, (name, args) in enumerate(calls)]
        with tempfile.TemporaryDirectory(prefix='valun-compact-mcp-') as home:
            child_env = dict(os.environ, PYTHONPATH=str(ROOT / 'python/src'), VALUN_HOME=home, **(env or {}))
            command = [sys.executable, '-c', self.READ_STUB] if stub_reads else [sys.executable, '-m', 'valun']
            run = subprocess.run([*command, 'mcp', *flags], cwd=ROOT, env=child_env,
                                 input=''.join(json.dumps(r) + '\n' for r in requests),
                                 capture_output=True, text=True, timeout=30)
        self.assertEqual(run.returncode, 0, run.stderr)
        replies = [json.loads(line) for line in run.stdout.splitlines()]
        self.assertEqual([r['id'] for r in replies], [1, 2, *range(3, 3 + len(calls))])
        self.assertTrue(all('result' in r for r in replies), replies)
        return [r['result'] for r in replies]

    def test_compact_flag_env_and_unchanged_default_over_stdio(self):
        for flags, env, compact in (
            ((), {}, False),
            (('--compact-schemas',), {}, True),
            ((), {'VALUN_COMPACT_SCHEMAS': ' YES '}, True),
            ((), {'VALUN_COMPACT_SCHEMAS': 'false'}, False),
        ):
            with self.subTest(flags=flags, env=env):
                results = self.exchange(flags, env)
                listed = results[1]['tools']
                self.assertEqual(listed, mcp_server.tool_list(network=schemas.TESTNET, compact=compact))
                reduced = [{'name': t['name'], 'description': t['description'], 'parameters': t['inputSchema']} for t in listed]
                # the credit tools, the .forum tools of this package's server (0.8.18), then the Wave 34 tools
                # (0.8.22), compact as asked
                self.assertEqual(reduced, schemas.for_network(schemas.TESTNET, compact=compact) + schemas.forum_tool_schemas(compact)
                                 + schemas.presentment_tool_schemas(compact))
                if compact:
                    self.assertLessEqual(len(json.dumps(reduced[:17])), 8400)
                    self.assertLessEqual(len(json.dumps(reduced[17:24])), 2000)       # the .forum tools
                    self.assertLessEqual(len(json.dumps(reduced[24:])), 3700)         # the Wave 34 tools (35..37's counter list, status, verify bundle)

    def test_brief_flag_and_env_default_all_three_reads_over_stdio(self):
        calls = [(name, dict(args, **override)) for name, args in READS.items()
                 for override in ({}, {'brief': False}, {'brief': True})]
        for flags, env, expected in (
            ((), {}, False),
            (('--brief-reads',), {}, True),
            (('--brief-reads', '--compact-schemas'), {'VALUN_BRIEF_READS': '0'}, True),
            ((), {'VALUN_BRIEF_READS': '1'}, True),
            ((), {'VALUN_BRIEF_READS': 'off'}, False),
        ):
            with self.subTest(flags=flags, env=env):
                results = self.exchange(flags, env, calls, stub_reads=True)[2:]
                for (_, args), result in zip(calls, results):
                    self.assertFalse(result.get('isError', False), result)
                    body = result['structuredContent']
                    self.assertEqual(json.loads(result['content'][0]['text']), body)
                    self.assertIs(body.get('brief', False), args.get('brief', expected))


if __name__ == '__main__':
    unittest.main()
