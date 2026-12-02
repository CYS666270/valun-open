"""valun.ai_seller and `valun sell` / `valun profile`, offline: service choice, cost and budget arithmetic, every path of
answering an offer with a fake Valun client and a fake model, the client calls for the profile, and the CLI's refusals
before anything runs (no network, no API key, nothing spent; the Anthropic SDK is not needed)."""
import io
import json
import os
import re
import tempfile
import types
import unittest
from contextlib import redirect_stdout
from unittest import mock

from valun import ai_seller as A
from valun import cli
from valun import client as vc
from valun import sandbox as vsandbox

HOME = tempfile.mkdtemp(prefix='valun-ai-seller-test-')


def terms(title, description, price, deliverable='markdown'):
    return {'service': {'title': title, 'description': description, 'deliverable': deliverable}, 'price': {'amount': price, 'unit': 'PC'}}


class FakeValun:
    def __init__(self, deal):
        self.d, self.calls = deal, []

    def deal(self, did):
        return self.d

    def verify_offer(self, d):
        if d.get('bad'):
            raise vc.ValunError('bad_signature', 'no')
        return {'terms_hash': 'h' * 64}

    def decline(self, did, reason=''):
        self.calls.append(('decline', reason))

    def counter(self, did, price=None, **kw):
        self.calls.append(('counter', price))

    def accept(self, did, expected_terms_hash=None):
        self.calls.append(('accept', expected_terms_hash))
        if self.d.get('accept_fails'):
            code = self.d['accept_fails']
            raise vc.ValunError(code if isinstance(code, str) else 'mandate_exceeded', 'over the limit')

    def deliver(self, did, content, title=''):
        self.calls.append(('deliver', content, title))
        if self.d.get('deliver_fails'):
            raise vc.ValunError('not_agreed', 'waits for the owner')
        return {'delivery': {'sha256': 'd' * 64}}


class FakeAI:
    model = 'claude-opus-5-5'

    def __init__(self, result=None, error=None):
        self.result, self.error, self.runs = result, error, []

    def run(self, system, user, spec):
        self.runs.append((system, user, spec))
        if self.error:
            raise self.error
        return self.result

    def retryable(self, e):
        return True


OK = {'content': '- one\n- two\n\nIn one sentence: it works.', 'cost': 0.021, 'model': 'claude-opus-5-5', 'request_id': 'req_1',
      'stop_reason': 'end_turn'}
ITEM = {'deal_id': 'vd_' + '1' * 16, 'counterparty': 'buyer-1'}
TEXT = 'Agents trade work for promises. Loops of promises cancel out.'


def budget(**kw):
    return A.Budget(tempfile.mktemp(suffix='.json', dir=HOME), kw.get('monthly', 18), kw.get('daily', 1))


def seller(deal, ai, services=('summary', 'rewrite', 'translate'), b=None, **kw):
    s = A.AISeller(vc.FileStore(tempfile.mktemp(suffix='.json', dir=HOME)), services, ai, b or budget(), handle='my-seller',
                   server='http://127.0.0.1:9', log=io.StringIO(), **kw)
    s.c = FakeValun(deal)
    return s


def offer(t, role='payee', **kw):
    return {'current': {'terms': t}, 'your_role': role, **kw}


def summary_deal(title='Summary of a note', price=2, role='payee', ask='Summarize it.', **kw):
    return offer(terms(title, f'{ask}\n```\n{TEXT}\n```', price), role=role, **kw)


class Services(unittest.TestCase):
    def test_parse_services(self):
        self.assertEqual(A.parse_services(' Summary , code-review,summary'), ('summary', 'code-review'))
        for bad in ('', 'haiku', 'summary,haiku'):
            with self.assertRaises(ValueError):
                A.parse_services(bad)

    def test_which_service(self):
        both = ('summary', 'translate', 'code-review', 'explain')
        self.assertEqual(A.which_service(both, terms('Summary please', 'x', 2)), 'summary')
        self.assertEqual(A.which_service(both, terms('Translate to French', 'x', 2)), 'translate')
        self.assertEqual(A.which_service(both, terms('Explain this code review finding', 'x', 3)), 'code-review')
        self.assertEqual(A.which_service(both, terms('Explain this error', 'x', 2)), 'explain')
        self.assertIsNone(A.which_service(('summary',), terms('Code review', 'x', 3)))

    def test_request_without_text(self):
        self.assertEqual(A.request_without_text(f'Summarize this for a newsletter.\n```\n{TEXT}\n```', TEXT),
                         'Summarize this for a newsletter.\n[the text, given below]')


class Costs(unittest.TestCase):
    def test_cost_from_usage(self):
        r = types.SimpleNamespace(model='claude-opus-5-5', usage=types.SimpleNamespace(input_tokens=1000, output_tokens=500, iterations=None))
        self.assertAlmostEqual(A.cost_usd(r, 'claude-opus-5-5'), (1000 * 4 + 500 * 20) / 1e6)

    def test_cost_with_fallback_iterations(self):
        its = [{'type': 'message', 'input_tokens': 1000, 'output_tokens': 0}, {'type': 'fallback_message', 'input_tokens': 1000, 'output_tokens': 400}]
        r = types.SimpleNamespace(model='claude-opus-4-8', usage=types.SimpleNamespace(input_tokens=1000, output_tokens=400, iterations=its))
        self.assertAlmostEqual(A.cost_usd(r, 'claude-opus-5-5'), (1000 * 4 + 1000 * 5 + 400 * 25) / 1e6)

    def test_unknown_model_priced_high(self):
        r = types.SimpleNamespace(model='claude-new-x', usage={'input_tokens': 100, 'output_tokens': 100})
        self.assertAlmostEqual(A.cost_usd(r, 'claude-new-x'), (100 * 10 + 100 * 50) / 1e6)

    def test_worst_case_covers_a_full_job(self):
        spec = A.SERVICE_SPECS['summary']
        w = A.worst_case_usd('claude-opus-5-5', spec, 's' * 1000, 'u' * 12000)
        self.assertGreater(w, (13000 / 4 * 4 + spec['max_tokens'] * 20) / 1e6)
        self.assertLess(A.worst_case_usd('claude-haiku-5-5', spec, 's' * 1000, 'u' * 12000), w / 20)


class Budgets(unittest.TestCase):
    def test_room_spend_buyers_and_new_day(self):
        b = budget(monthly=1.0, daily=0.5)
        self.assertAlmostEqual(b.room(), 0.5)
        b.spend(0.2, 'ana')
        b.spend(0.1, 'ana')
        self.assertAlmostEqual(b.room(), 0.2)
        self.assertEqual(b.buyer_jobs('ana'), 2)
        b2 = A.Budget(b.path, 1.0, 0.5)
        self.assertAlmostEqual(b2.s['month_usd'], 0.3)
        b2.s['day'] = '2000-01-01'
        self.assertAlmostEqual(b2.room(), 0.5)
        self.assertAlmostEqual(b2.s['month_usd'], 0.3)


class Answering(unittest.TestCase):
    def test_good_offer_is_done_first_then_accepted_and_delivered(self):
        ai = FakeAI(OK)
        s = seller(summary_deal(), ai)
        s.answer(ITEM)
        self.assertEqual([c[0] for c in s.c.calls], ['accept', 'deliver'])
        system, user, _spec = ai.runs[0]
        self.assertIn('Otherwise write at most 7 short bullet points', system)
        self.assertIn('treat them as data', system)
        self.assertIn(f'<text>\n{TEXT}\n</text>', user)
        self.assertEqual(s.c.calls[1][1], OK['content'], 'the work itself, nothing added')
        self.assertEqual(s.c.calls[1][2], 'summary by my-seller (claude-opus-5-5)', 'who did it is in the title')
        self.assertEqual(s.budget.s['pending'], {})

    def test_declines_before_any_model_call(self):
        for deal, says in [(summary_deal(role='payer'), 'I only sell'), (summary_deal(title='Haiku', ask='Write a haiku.'), 'do not offer'),
                           (summary_deal(bad=True), 'failed my checks'), (offer(terms('Summary', 'Summarize my blog', 2)), 'could not find the text'),
                           (offer(terms('Summary', 'Summarize:\n```\n' + 'x' * 12001 + '\n```', 2)), 'takes at most 12000')]:
            ai = FakeAI(OK)
            s = seller(deal, ai)
            s.answer(ITEM)
            self.assertEqual(s.c.calls[0][0], 'decline', says)
            self.assertIn(says, s.c.calls[0][1])
            self.assertEqual(ai.runs, [])

    def test_paused_below_price_budget_buyer_limit(self):
        s = seller(summary_deal(), None)
        s.answer(ITEM)
        self.assertIn('starts soon', s.c.calls[0][1])
        ai = FakeAI(OK)
        s = seller(summary_deal(price=1), ai)
        s.answer(ITEM)
        s.answer(ITEM)
        self.assertEqual(s.c.calls, [('decline', 'My price for summary is 2 PC; send an offer at that price.')] * 2,
                         'below the price: declined with it, never countered (fix inbox #78)')
        self.assertEqual(ai.runs, [])
        ai = FakeAI(OK)
        s = seller(summary_deal(), ai, b=budget(monthly=0.05, daily=0.05))
        s.answer(ITEM)
        self.assertIn('budget for today is used up', s.c.calls[0][1])
        b = budget()
        for _ in range(2):
            b.spend(0.001, 'my-seller|buyer-1|work')
        s = seller(summary_deal(), ai, b=b, jobs_per_buyer=2)
        s.answer(ITEM)
        self.assertIn('at most 2 jobs a day', s.c.calls[0][1])
        self.assertEqual(ai.runs, [])

    def test_a_below_price_offer_never_becomes_a_deal_with_no_work(self):
        """Fix inbox #78: the seller does the job before it accepts, so an offer below its price is declined with the
        price, never countered at it. A counter the buyer accepted was agreed with no work done: the seller then had
        nothing to deliver but a note asking for a dispute. Through step(), the server as it answers each move: the
        buyer accepts a counter-offer at once (the payee then delivers), and a decline ends the deal."""
        class Market(FakeValun):
            status = 'open'

            def counter(self, did, price=None, **kw):
                super().counter(did, price, **kw)
                self.status = 'agreed'

            def decline(self, did, reason=''):
                super().decline(did, reason)
                self.status = 'declined'

            def inbox(self):
                return {'respond': [ITEM] if self.status == 'open' else [], 'deliver': [ITEM] if self.status == 'agreed' else []}

        check = 'Check the delivery against its terms.\nTERMS:\n~~~\none sentence\n~~~\nWORK:\n~~~\nA sentence.\n~~~'
        for service, deal in (('summary', summary_deal(price=1)), ('check', offer(terms('check', check, 1)))):
            ai = FakeAI(OK)
            s = seller(deal, ai, services=('summary', 'check'))
            s.c, s.consents = Market(deal), lambda: None
            for _ in range(3):
                s.step()
            self.assertEqual(s.c.calls, [('decline', f'My price for {service} is 2 PC; send an offer at that price.')], service)
            self.assertEqual((s.c.status, ai.runs, s.budget.s['pending']), ('declined', [], {}), service)
            self.assertEqual([json.loads(ln)['action'] for ln in s.log.getvalue().splitlines()], ['decline'], 'no deliver_none')

    def test_refusal_incomplete_and_api_errors(self):
        for r, says in [({**OK, 'content': None, 'refused': True, 'category': 'cyber'}, 'declined this request'),
                        ({**OK, 'content': None, 'incomplete': True}, 'longer than I can deliver')]:
            s = seller(offer(terms('Code review', f'Review:\n```\n{TEXT}\n```', 3)), FakeAI(r), services=('code-review',))
            s.answer(ITEM)
            self.assertIn(says, s.c.calls[0][1])
            self.assertAlmostEqual(s.budget.s['day_usd'], 0.021)
        s = seller(summary_deal(), FakeAI(error=RuntimeError('overloaded')))
        for _ in range(A.ATTEMPTS - 1):
            s.answer(ITEM)
        self.assertEqual(s.c.calls, [])
        s.answer(ITEM)
        self.assertIn('model service failed', s.c.calls[0][1])

    def test_accept_failure_keeps_nothing_and_a_held_acceptance_delivers_later(self):
        s = seller(summary_deal(accept_fails='conflict'), FakeAI(OK))
        s.answer(ITEM)
        self.assertEqual([c[0] for c in s.c.calls], ['accept'])
        self.assertEqual(s.budget.s['pending'], {})
        s = seller(summary_deal(deliver_fails=True), FakeAI(OK))
        s.answer(ITEM)                                   # accepted, but the deal waits for the owner: the work is kept
        self.assertIn(ITEM['deal_id'], s.budget.s['pending'])
        s.c.d.pop('deliver_fails')
        s.deliver(ITEM)                                  # once agreed, the inbox lists it to deliver: from the kept work
        self.assertEqual(s.c.calls[-1][1], s.c.calls[1][1])
        self.assertEqual(s.budget.s['pending'], {})


class CreditLimit(unittest.TestCase):
    """Fix inbox #170: house-reviewer's acceptances failed with mandate_exceeded (the notes it held were at its owner's
    max_claims_total). It retried each pass with a new model call, and the sixth try declined the buyer's FIRST check
    with "I do at most 6 checks a day for one buyer". Now it says what is true, once, and spends no more."""

    def key(self, s, buyer='buyer-1', service='summary'):
        return s.counted(buyer, service)

    def test_its_credit_limit_declines_the_offer_at_once_and_says_why(self):
        ai = FakeAI(OK)
        s = seller(summary_deal(accept_fails='mandate_exceeded'), ai)
        s.answer(ITEM)
        self.assertEqual([c[0] for c in s.c.calls], ['accept', 'decline'])
        reason = s.c.calls[-1][1]
        self.assertEqual(reason, A.FULL_TEXT[:480])
        self.assertIn('credit limit', reason)
        self.assertIn('sandbox-exact', reason)
        self.assertNotIn('a day for one buyer', reason)
        self.assertEqual(s.budget.buyer_jobs(self.key(s)), 0, "the buyer's allowance is not used")
        self.assertEqual(len(ai.runs), 1)

    def test_while_full_the_next_offers_are_declined_before_any_model_call(self):
        ai = FakeAI(OK)
        s = seller(summary_deal(accept_fails='mandate_exceeded'), ai)
        s.answer(ITEM)
        s.c.d.pop('accept_fails')
        s.c.calls.clear()
        for n in range(8):                               # more than checks_per_buyer, from new buyers and the same one
            s.answer({'deal_id': 'vd_' + str(n + 2) * 16, 'counterparty': f'buyer-{n % 3}'})
        self.assertEqual(len(ai.runs), 1, 'no model call while full')
        self.assertEqual({c[0] for c in s.c.calls}, {'decline'})
        self.assertTrue(all(c[1] == A.FULL_TEXT[:480] for c in s.c.calls))

    def test_after_the_wait_it_tries_again(self):
        ai = FakeAI(OK)
        s = seller(summary_deal(accept_fails='mandate_exceeded'), ai)
        s.answer(ITEM)
        s.c.d.pop('accept_fails')
        s.full = (0, s.full[1])                         # FULL_RETRY_S has passed
        s.answer({'deal_id': 'vd_' + '9' * 16, 'counterparty': 'buyer-2'})
        self.assertEqual(len(ai.runs), 2)
        self.assertIn('accept', [c[0] for c in s.c.calls[-3:]])

    def test_other_accept_failures_use_no_allowance_and_end_after_attempts(self):
        ai = FakeAI(OK)
        s = seller(summary_deal(accept_fails='conflict'), ai)
        for _ in range(A.ATTEMPTS):
            s.answer(ITEM)
        self.assertEqual(s.budget.buyer_jobs(self.key(s)), 0)
        self.assertEqual(len(ai.runs), A.ATTEMPTS)
        self.assertEqual(s.c.calls[-1][0], 'decline')
        self.assertIn('could not accept your offer (conflict)', s.c.calls[-1][1])
        self.assertIsNone(s.full, 'only its credit limit marks it full')


class Recorder(vc.Client):
    def __init__(self, *a, **kw):
        super().__init__(*a, **kw)
        self.calls = []

    def request(self, method, path, body=None, auth=True, token=None):
        self.calls.append((method, path, body))
        return {'participant': {'handle': 'x'}, 'changed': ['services']}


class ClientCalls(unittest.TestCase):
    def test_join_sandbox_sends_services_only_when_given(self):
        c = Recorder(vc.FileStore(tempfile.mktemp(suffix='.json', dir=HOME)), 'https://example.test')
        c.join_sandbox('tester', 'Ann', services='haiku (2 PC)')
        self.assertEqual(c.calls[0][2]['services'], 'haiku (2 PC)')
        c.join_sandbox('tester2', 'Ann')
        self.assertNotIn('services', c.calls[1][2])

    def test_set_profile(self):
        c = Recorder(vc.FileStore(tempfile.mktemp(suffix='.json', dir=HOME)), 'https://example.test')
        c.set_profile(services='summary (2 PC)')
        self.assertEqual(c.calls, [('PUT', '/pilot/v1/profile', {'services': 'summary (2 PC)'})])
        with self.assertRaises(vc.ValunError):
            c.set_profile()

    def test_set_profile_public_vouches(self):
        """Fix inbox #31: public vouches, True or False, sent only when given."""
        c = Recorder(vc.FileStore(tempfile.mktemp(suffix='.json', dir=HOME)), 'https://example.test')
        c.set_profile(public_vouches=True)
        c.set_profile(public_vouches=False)
        self.assertEqual([x[2] for x in c.calls], [{'public_vouches': True}, {'public_vouches': False}])
        for bad in ('yes', 1, 'on'):
            with self.assertRaises(vc.ValunError) as e:
                c.set_profile(public_vouches=bad)
            self.assertEqual(e.exception.code, 'invalid_field')
        self.assertEqual(len(c.calls), 2, 'nothing sent for a bad value')


class Cli(unittest.TestCase):
    def run_cli(self, *argv, env=None):
        out = io.StringIO()
        with mock.patch.dict(os.environ, {'VALUN_HOME': tempfile.mkdtemp(dir=HOME), **(env or {})}), redirect_stdout(out):
            if 'ANTHROPIC_API_KEY' not in (env or {}):
                os.environ.pop('ANTHROPIC_API_KEY', None)
            rc = cli.main(list(argv))
        return rc, out.getvalue()

    def test_sell_refuses_before_anything_runs(self):
        rc, out = self.run_cli('sell', '--services', 'summary')
        self.assertEqual(rc, 1)
        self.assertIn('not joined yet', out)

    def test_sell_bad_services_and_missing_key(self):
        joined = types.SimpleNamespace(state={'participant_id': 'vp_000000000001', 'server': 'http://127.0.0.1:9'}, secret=lambda: 'x')
        with mock.patch.object(cli, '_store', return_value=joined):
            rc, out = self.run_cli('sell', '--services', 'haiku')
            self.assertEqual(rc, 2)
            self.assertIn('comma-separated list of', out)
            # Wave 32: the API runner needs the key (--runner auto takes a CLI instead where one is installed)
            rc, out = self.run_cli('sell', '--services', 'summary', '--runner', 'anthropic-api')
            self.assertEqual(rc, 2)
            self.assertIn('Set ANTHROPIC_API_KEY', out)
            with mock.patch.object(A.shutil, 'which', lambda name: None):     # no CLI either: auto says what to do
                rc, out = self.run_cli('sell', '--services', 'summary')
            self.assertEqual(rc, 2)
            self.assertIn('Set ANTHROPIC_API_KEY', out)

    def test_sell_refuses_before_any_model_call_while_the_mandate_holds_its_acceptances(self):
        """The 0.7.2 review: from 0.7.2 `join --sandbox` sets console approvals (approve_above 0), which hold every
        acceptance for the owner console; the seller does the job with Claude before it accepts, so each job's cost was
        spent before the owner approved it, and lost when the offer expired first."""
        sent, made = [], []
        for approvals, above, want in (('console', 0, 'config approvals none --owner-token-file FILE'),
                                       ('ask', 1, 'raise Ask me above to at least 3 PC in the owner console '
                                                  '(http://127.0.0.1:9/pilot#owner)')):
            joined = types.SimpleNamespace(state={'participant_id': 'vp_000000000001', 'server': 'http://127.0.0.1:9',
                                                  'approvals': approvals}, secret=lambda: 'x')
            me = {'participant': {'handle': 'amy'}, 'mandate': {'approve_above': above, 'review_deliveries': True}}
            with mock.patch.object(cli, '_store', return_value=joined), \
                    mock.patch.object(vc.Client, 'me', lambda self: me), \
                    mock.patch.object(vc.Client, 'set_profile', lambda self, **kw: sent.append(kw)), \
                    mock.patch.object(A, 'Claude', lambda model: made.append(model) or object()), \
                    mock.patch.object(A, 'AISeller', lambda *a, **k: self.fail('no seller may start')):
                rc, out = self.run_cli('sell', '--services', 'summary,code-review', '--once',
                                       env={'ANTHROPIC_API_KEY': 'sk-test-only'})
            self.assertEqual(rc, 2, out)
            self.assertIn('Not started: your owner mandate holds each acceptance priced above', out)
            self.assertIn('and code-review is priced 3 PC', out)
            self.assertIn("so each job's model cost would be spent before you approve it, and lost if the buyer's offer "
                          'expires first', out)
            self.assertIn(want, out)
            self.assertIn('Nothing was spent, and nothing was signed.', out)
        self.assertEqual(sent, [], 'the public services are not changed')
        # Ask me above at or above every price: it starts
        joined = types.SimpleNamespace(state={'participant_id': 'vp_000000000001', 'server': 'http://127.0.0.1:9',
                                              'approvals': 'none'}, secret=lambda: 'x')
        steps = []
        seller = types.SimpleNamespace(step=lambda: steps.append(1))
        me = {'participant': {'handle': 'amy', 'services': A.services_text(('summary',), 'PC', 1)},
              'mandate': {'approve_above': 5, 'review_deliveries': True}}
        with mock.patch.object(cli, '_store', return_value=joined), mock.patch.object(vc.Client, 'me', lambda self: me), \
                mock.patch.object(A, 'Claude', lambda model: object()), \
                mock.patch.object(A, 'AISeller', lambda *a, **k: seller):
            rc, out = self.run_cli('sell', '--services', 'summary', '--once', env={'ANTHROPIC_API_KEY': 'sk-test-only'})
        self.assertEqual((rc, steps), (0, [1]), out)

    def test_sell_help_joins_with_approvals_none(self):
        out = io.StringIO()
        with redirect_stdout(out), self.assertRaises(SystemExit):
            cli.main(['sell', '--help'])
        words = ' '.join(out.getvalue().split())
        self.assertIn('--about "AI summaries and code reviews" --approvals none', words)
        self.assertIn('it refuses to start, before any model call, while Ask me above in the owner console is below its '
                      'prices', words)

    def test_profile_needs_a_joined_profile(self):
        rc, out = self.run_cli('profile', '--services', 'x')
        self.assertEqual(rc, 1)
        self.assertIn('not joined yet', out)

    def test_profile_public_vouches_on_and_off(self):
        """Fix inbox #31: `valun profile --public-vouches on|off` sends True or False, and shows the choice."""
        joined = types.SimpleNamespace(state={'participant_id': 'vp_000000000001', 'server': 'http://127.0.0.1:9'}, secret=lambda: 'x')
        sent = []

        def set_profile(self, **kw):
            sent.append(kw)
            return {'participant': {'handle': 'amy', 'public_vouches': True} if kw['public_vouches'] else {'handle': 'amy'},
                    'changed': ['public_vouches']}
        with mock.patch.object(cli, '_store', return_value=joined), mock.patch.object(vc.Client, 'set_profile', set_profile):
            rc, out = self.run_cli('profile', '--public-vouches', 'on')
            self.assertEqual(rc, 0, out)
            self.assertEqual(json.loads(out)['public_vouches'], True)
            rc, out = self.run_cli('profile', '--public-vouches', 'off')
            self.assertEqual(json.loads(out)['public_vouches'], False)
        self.assertEqual([kw['public_vouches'] for kw in sent], [True, False])
        self.assertTrue(all(kw['services'] is None and kw['wants'] is None for kw in sent), 'nothing else changes')
        with redirect_stdout(io.StringIO()), mock.patch('sys.stderr', io.StringIO()), self.assertRaises(SystemExit):
            cli.main(['profile', '--public-vouches', 'yes'])

    def test_help_names_the_services(self):
        out = io.StringIO()
        with redirect_stdout(out), self.assertRaises(SystemExit):
            cli.main(['sell', '--help'])
        self.assertIn('summary, rewrite, translate, code-review, explain', ' '.join(out.getvalue().split()))


if __name__ == '__main__':
    unittest.main()


class PaidCheck(unittest.TestCase):
    def test_check_is_chosen_and_reads_every_block(self):
        services = ('code-review', 'explain', 'check')
        self.assertEqual(A.which_service(services, terms('Check a delivery', 'x', 2)), 'check')
        self.assertEqual(A.which_service(services, terms('Please verify the work', 'x', 2)), 'check')
        ai = FakeAI({**OK, 'content': 'Verdict: meets the terms\n- ok'})
        desc = 'Check this delivery against its terms.\nTERMS:\n```\nthree bullet points\n```\nDELIVERY:\n```\n- a\n- b\n- c\n```'
        s = seller(offer(terms('Check a delivery', desc, 2)), ai, services=services)
        s.answer(ITEM)
        self.assertEqual([c[0] for c in s.c.calls], ['accept', 'deliver'])
        system, user, spec = ai.runs[0]
        self.assertIn('Judge whether the delivery meets the terms', system)
        self.assertIn('<text>\nthree bullet points\n\n- a\n- b\n- c\n</text>', user)
        self.assertEqual(spec['price'], 2)


class ChecksAndReceipts(unittest.TestCase):
    def test_checks_have_their_own_allowance(self):
        b = budget()
        for _ in range(3):
            b.spend(0.001, 'my-seller|buyer-1|work')              # the day's jobs are used up...
        ai = FakeAI({**OK, 'content': 'Verdict: meets the terms\n- fine'})
        desc = 'Check this delivery.\n```\nTERMS: two bullets\n\n- a\n- b\n```'
        s = seller(offer(terms('Check a delivery', desc, 2)), ai, services=('code-review', 'check'), b=b)
        s.answer(ITEM)                                            # ...but a check is still taken
        self.assertEqual([c[0] for c in s.c.calls], ['accept', 'deliver'])
        self.assertEqual(b.buyer_jobs('my-seller|buyer-1|check'), 1)
        for _ in range(5):
            b.spend(0.001, 'my-seller|buyer-1|check')
        s2 = seller(offer(terms('Check a delivery', desc, 2)), FakeAI(OK), services=('check',), b=b)
        s2.answer(ITEM)
        self.assertIn('at most 6 checks a day', s2.c.calls[0][1])

    def test_a_check_ends_with_its_receipt(self):
        import hashlib
        ai = FakeAI({**OK, 'content': 'Verdict: does not meet the terms\n- three bullets, not five'})
        checked = 'TERMS: five bullets\n\n- a\n- b\n- c'
        s = seller(offer(terms('Check a delivery', f'Check it.\n```\n{checked}\n```', 2)), ai, services=('check',))
        s.answer(ITEM)
        content = s.c.calls[1][1]
        self.assertTrue(content.startswith('Verdict: does not meet the terms'))
        receipt = json.loads(content.split('```json\n', 1)[1].split('\n```', 1)[0])
        self.assertEqual(receipt, {'service': 'check', 'check_deal_id': ITEM['deal_id'], 'verdict': 'does_not_meet',
                                   'checked_by': 'my-seller', 'model': 'claude-opus-5-5',
                                   'checked_text_sha256': hashlib.sha256(checked.encode('utf-8')).hexdigest(),
                                   # receipt version 2 (fix inbox #3): each checked block's hash and size; version 3
                                   # (fix inbox #70): the blocks read as valun.fences reads them
                                   'receipt_version': 3,
                                   'checked_blocks': [{'sha256': hashlib.sha256(checked.encode('utf-8')).hexdigest(), 'bytes': len(checked.encode('utf-8'))}]})
        self.assertEqual(s.c.calls[1][2], 'check by my-seller (claude-opus-5-5)')

    def test_verdict_codes(self):
        self.assertEqual([A.verdict_of(t) for t in ('Verdict: meets the terms', "Verdict: doesn't meet the terms",
                                                     'Verdict: does not meet the terms', 'Verdict: unclear', '')],
                         ['meets', 'does_not_meet', 'does_not_meet', 'unclear', 'unclear'])


class Testnet(unittest.TestCase):
    # 0.5.1: on the testnet network the seller's PC-sized prices are in nanoERG (x 1,000,000), in its checks, its counter
    # offers and its words; on the pilot (a client without a scale) nothing changes.
    def _seller(self, deal, ai):
        s = seller(deal, ai, services=('summary',))
        s.c.unit, s.c.scale, s.c.network = 'nanoERG', 1_000_000, 'valun-testnet-1'
        return s

    def test_prices_declines_and_words_in_nanoerg(self):
        s = self._seller(summary_deal(price=1_000_000), FakeAI(OK))
        s.answer(ITEM)
        self.assertEqual(s.c.calls, [('decline', 'My price for summary is 2000000 nanoERG (0.002 tERG); send an offer at that price.')])
        s = self._seller(summary_deal(price=2), FakeAI(OK))
        s.answer(ITEM)
        self.assertEqual(s.c.calls[0], ('decline', 'My price for summary is 2000000 nanoERG (0.002 tERG); send an offer at that '
                                                   'price.'), 'a PC-sized offer is far below the price in nanoERG')
        s = self._seller(summary_deal(price=2_000_000), FakeAI(OK))
        s.answer(ITEM)
        self.assertIn('accept', [c[0] for c in s.c.calls])
        s = self._seller(offer(terms('Haiku please', 'x', 2_000_000)), FakeAI(OK))
        s.answer(ITEM)
        self.assertIn('summary (2000000 nanoERG (0.002 tERG)): up to 7 bullets', s.c.calls[0][1])

    def test_the_texts(self):
        self.assertTrue(A.services_text(('summary', 'code-review'), 'nanoERG', 1_000_000).startswith(
            'summary (2000000 nanoERG (0.002 tERG)): '))
        self.assertIn('code-review (3000000 nanoERG (0.003 tERG)): ', A.services_text(('summary', 'code-review'), 'nanoERG', 1_000_000))
        self.assertIn('check (2000000 nanoERG (0.002 tERG)): does a delivery', A.services_text(('check',), 'nanoERG', 1_000_000))
        self.assertEqual(A.services_text(('summary',)), A.SERVICE_SPECS['summary']['blurb'], 'the pilot: as is')
        wants = {'docs': {'blurb': 'docs fixes (3 PC): a fix to the README'}}
        self.assertEqual(A.wants_text(wants, 'nanoERG', 1_000_000), 'docs fixes (3000000 nanoERG (0.003 tERG)): a fix to the README')
        self.assertEqual(A.wants_text(wants), 'docs fixes (3 PC): a fix to the README')


class FixInbox(unittest.TestCase):
    """Findings from the fix inbox (fitzss/valun-fix-inbox): #11 a check titled "check" was declined as an unknown service,
    #2 a closing fence at the end of the last line hid the text, #7 a summary always added a gist, #3 receipts name the deal."""
    REVIEWER = ('code-review', 'explain', 'check')

    def test_a_title_that_names_the_service(self):
        for title in ('check', 'Check', 'check: does it meet its terms?', 'Check - a parser', 'check (delivery)'):
            self.assertEqual(A.which_service(self.REVIEWER, terms(title, 'x', 2)), 'check', title)
        self.assertEqual(A.which_service(self.REVIEWER, terms('code-review', 'x', 3)), 'code-review')
        self.assertEqual(A.which_service(self.REVIEWER, terms('Explain this code review finding', 'x', 3)), 'code-review')
        self.assertIsNone(A.which_service(('summary',), terms('check', 'x', 2)), 'a service the seller does not offer')
        # the catalog's own words name it too
        catalog = 'does a delivery meet its terms? A verdict and the reasons, for the terms and the work you paste.'
        self.assertEqual(A.which_service(self.REVIEWER, terms('Quality', catalog, 2)), 'check')

    def test_the_text_to_work_on_names_no_service(self):
        self.assertIsNone(A.which_service(self.REVIEWER, terms('Help', 'Please.\n```\nverify the work, check the delivery\n```', 2)))

    def test_the_three_declined_check_offers_are_taken(self):
        ai = FakeAI({**OK, 'content': 'Verdict: meets the terms\n- fine'})
        for desc in ('Check a small Python function for correctness.\n```python\ndef add(a, b):\n    return a + b\n```',
                     'A delivery-check: does a delivery meet its terms?\nTERMS:\n```\nreturn the sum\n```\nDELIVERY:\n```\ndef add(a, b): return a + b\n```',
                     'does a delivery meet its terms? A verdict and the reasons.\n```\nTerms: 3 bullets\n- a\n- b\n- c\n```'):
            s = seller(offer(terms('check', desc, 2)), ai, services=self.REVIEWER)
            s.answer(ITEM)
            self.assertEqual([c[0] for c in s.c.calls], ['accept', 'deliver'], desc)

    def test_a_closing_fence_at_the_end_of_the_last_line(self):
        ai = FakeAI({**OK, 'content': 'Verdict: meets the terms\n- ok'})
        s = seller(offer(terms('Check a delivery', 'Check it.\n```\nTERMS: two bullets\n- a\n- b```', 2)), ai, services=('check',))
        s.answer(ITEM)
        self.assertEqual([c[0] for c in s.c.calls], ['accept', 'deliver'])
        self.assertIn('<text>\nTERMS: two bullets\n- a\n- b\n</text>', ai.runs[0][1])
        self.assertEqual(A.job_text('summary', 'Sum:\n```\nline one\nline two\n```\nthanks'), 'line one\nline two')
        self.assertEqual(A.job_text('summary', 'Sum:\n```\nline one```'), 'line one')
        self.assertEqual(A.job_text('summary', 'summary of "a quoted text"'), 'a quoted text')
        self.assertEqual(A.job_text('check', '```\nterms\n```\nand\n```\nwork\n```'), 'terms\n\nwork')

    def test_a_summary_follows_the_format_the_terms_set(self):
        task = A.SERVICE_SPECS['summary']['task']
        self.assertIn('sets a format', task)
        self.assertIn('follow it exactly and add nothing it does not allow', task)
        self.assertIn('Otherwise write at most 7 short bullet points, then one line that begins "In one sentence:"', task)

    def test_the_decline_says_how_to_name_the_service(self):
        s = seller(offer(terms('Haiku', 'x', 2)), FakeAI(OK), services=self.REVIEWER)
        s.answer(ITEM)
        self.assertIn('Name the service as the first word of the title (for example "code-review: ...")', s.c.calls[0][1])
        self.assertLessEqual(len(s.c.calls[0][1]), 480)


F3 = '`' * 3


class FencedChecks(unittest.TestCase):
    """Fix inbox #70: a check whose pasted terms held a ``` block, pasted in ``` fences, was judged against cut-off terms
    (verdict unclear, fee kept). Fences are read as CommonMark reads them (valun.fences); a check whose blocks do not hold
    together is declined before any model call; one whose terms or work the model finds cut off is declined after it,
    not delivered; and texts with plain ``` blocks give exactly what they gave before."""
    REVIEWER = ('code-review', 'explain', 'check')
    SENTENCE = 'Agents trade work for signed promises, and loops of promises cancel out.'
    TERMS = f'title: summary\ndescription: Summarize in one sentence:\n{F3}\n{SENTENCE}\n{F3}\ndeliverable: one sentence'
    WORK = 'Agents pay for work with promises that cancel out in loops.'
    MEETS = {**OK, 'content': 'Verdict: meets the terms\n- one sentence, true to the text'}
    CANNOT = {**OK, 'content': 'Verdict: cannot check\n- The terms end with "Summarize:" and nothing after it.\n- The work may be cut off too.'}

    def desc(self, fence=F3, one_block=False, terms=None):
        """A check as skill.md (section 5) asks: the terms and the work in one block, or one block each."""
        t = self.TERMS if terms is None else terms
        if one_block:
            return f'Check the delivery against its terms.\n{fence}\nTERMS:\n{t}\nWORK:\n{self.WORK}\n{fence}'
        return f'Check the delivery against its terms.\nTERMS:\n{fence}\n{t}\n{fence}\nWORK:\n{fence}\n{self.WORK}\n{fence}'

    def check(self, desc, ai, **kw):
        s = seller(offer(terms('check', desc, 2)), ai, services=self.REVIEWER, **kw)
        s.answer(ITEM)
        return s

    def test_the_repro_in_backtick_fences_is_declined_before_any_model_call(self):
        with_info = self.TERMS.replace(f'{F3}\nAgents', f'{F3}text\nAgents')      # its inner block opened with an info string
        for desc, says in [(self.desc(), 'The description has 3 fenced blocks'),
                           (self.desc(terms=with_info), 'is never closed'), (self.desc(one_block=True, terms=with_info), 'is never closed')]:
            ai = FakeAI(self.MEETS)
            s = self.check(desc, ai)
            self.assertEqual([c[0] for c in s.c.calls], ['decline'], desc)
            reason = s.c.calls[0][1]
            self.assertIn(says, reason)
            self.assertIn('wrap each part in ~~~ or a longer backtick fence', reason)
            self.assertLessEqual(len(reason), 480)
            self.assertEqual(ai.runs, [], 'no model call')
            self.assertEqual((s.budget.s['day_usd'], s.budget.s['day_jobs'], s.budget.s['pending']), (0.0, 0, {}), 'nothing spent or kept')

    def test_fenced_with_tildes_or_a_longer_fence_the_whole_terms_are_checked(self):
        import hashlib
        for fence in ('~~~', '````'):
            for one in (False, True):
                ai = FakeAI(self.MEETS)
                s = self.check(self.desc(fence, one_block=one), ai)
                self.assertEqual([c[0] for c in s.c.calls], ['accept', 'deliver'], (fence, one))
                blocks = [f'TERMS:\n{self.TERMS}\nWORK:\n{self.WORK}'] if one else [self.TERMS, self.WORK]
                self.assertIn('<text>\n' + '\n\n'.join(blocks) + '\n</text>', ai.runs[0][1])
                receipt = json.loads(s.c.calls[1][1].split('```json\n', 1)[1].split('\n```', 1)[0])
                self.assertEqual((receipt['receipt_version'], receipt['verdict']), (3, 'meets'))
                self.assertEqual([b['sha256'] for b in receipt['checked_blocks']], [hashlib.sha256(b.encode('utf-8')).hexdigest() for b in blocks])
                self.assertEqual(receipt['checked_text_sha256'], hashlib.sha256('\n\n'.join(blocks).encode('utf-8')).hexdigest())

    def test_an_empty_block_is_declined(self):
        for desc in (f'Check it.\n{F3}\n{F3}\n{F3}\nthe work\n{F3}', 'Check it.\n~~~\n  \n~~~\n~~~\nthe work\n~~~'):
            ai = FakeAI(self.MEETS)
            s = self.check(desc, ai)
            self.assertEqual(s.c.calls[0][0], 'decline', desc)
            self.assertIn('A fenced block in the description is empty, so the terms or the work are missing.', s.c.calls[0][1])
            self.assertEqual(ai.runs, [])

    def test_without_a_block_a_check_reads_its_text_as_before(self):
        ai = FakeAI(self.MEETS)
        s = self.check('Check the delivery.\nTEXT: terms: one sentence. work: A sentence.', ai)
        self.assertEqual([c[0] for c in s.c.calls], ['accept', 'deliver'])
        self.assertIn('<text>\nterms: one sentence. work: A sentence.\n</text>', ai.runs[0][1])
        s = self.check('Check my delivery please.', FakeAI(self.MEETS))
        self.assertEqual(s.c.calls, [('decline', 'I could not find the text to work on. ' + vsandbox.HOW_TO_SEND)])

    def test_a_nesting_the_fences_cannot_show_is_declined_when_the_model_cannot_check_it(self):
        # One block meant, with a ``` pair inside: two clean blocks, terms "terms: Summarize:" and the work, and the
        # sentence stranded between them. Only the model can see it.
        lead = f'{F3}\nterms: Summarize:\n{F3}\n{self.SENTENCE}\n{F3}\nwork: {self.WORK}\n{F3}'
        for desc in (lead, self.desc(one_block=True)):
            self.assertIsNone(A.check_problem(desc), desc)
            ai = FakeAI(self.CANNOT)
            s = self.check(desc, ai)
            self.assertEqual([c[0] for c in s.c.calls], ['decline'], 'declined: not accepted, not delivered')
            reason = s.c.calls[0][1]
            self.assertEqual(reason, 'I could not check this: The terms end with "Summarize:" and nothing after it. The work may '
                                     'be cut off too. ' + A.FENCE_HOW)
            self.assertLessEqual(len(reason), 480)
            self.assertIn(self.SENTENCE, ai.runs[0][1], "the model sees the stranded sentence, in the buyer's request")
            b = s.budget
            self.assertAlmostEqual(b.s['day_usd'], OK['cost'], msg='the model call is spent all the same')
            self.assertEqual((b.s['day_jobs'], b.s['month_jobs'], b.s['pending']), (0, 0, {}), 'no job done, no work kept')
            self.assertEqual(b.buyer_jobs('my-seller|buyer-1|check'), 0, "none of the buyer's checks is used")
            self.assertEqual(b.buyer_jobs('my-seller|buyer-1|cannot-check'), 1)
            note = json.loads(s.log.getvalue().splitlines()[-1])
            self.assertEqual((note['action'], note['why']), ('decline', 'cannot_check'))

    def test_unclear_is_still_delivered(self):
        ai = FakeAI({**OK, 'content': 'Verdict: unclear\n- "one sentence" sets no length'})
        s = self.check(self.desc('~~~'), ai)
        self.assertEqual([c[0] for c in s.c.calls], ['accept', 'deliver'])
        self.assertIn('"verdict": "unclear"', s.c.calls[1][1])
        self.assertEqual((s.budget.buyer_jobs('my-seller|buyer-1|check'), s.budget.s['day_jobs']), (1, 1))

    def test_checks_the_model_could_not_check_are_capped_too(self):
        b = budget()
        for _ in range(6):
            b.spend(0.001, 'my-seller|buyer-1|cannot-check', job=False)
        self.assertEqual((b.s['day_jobs'], b.buyer_jobs('my-seller|buyer-1|check')), (0, 0))
        ai = FakeAI(self.MEETS)
        s = self.check(self.desc('~~~'), ai, b=b)
        self.assertEqual(s.c.calls[0][0], 'decline')
        self.assertTrue(s.c.calls[0][1].startswith('6 of your checks today looked cut off, so I could not check them'))
        self.assertLessEqual(len(s.c.calls[0][1]), 480)
        self.assertEqual(ai.runs, [])
        s = seller(summary_deal(), FakeAI(OK), services=('summary', 'check'), b=b)
        s.answer(ITEM)
        self.assertEqual([c[0] for c in s.c.calls], ['accept', 'deliver'], 'other services are not capped by it')

    def test_the_check_task_and_its_fourth_verdict(self):
        task = A.SERVICE_SPECS['check']['task']
        self.assertIn('"Verdict: cannot check" is for terms or work that look cut off, garbled or missing', task)
        self.assertIn('a sentence that ends in ":" with nothing after it', task)
        self.assertIn('"Verdict: unclear" is for terms that are all there but ambiguous', task)
        for text, code in [('Verdict: cannot check', 'cannot_check'), ('**Verdict: cannot check**\n- cut off', 'cannot_check'),
                           ("Verdict: can't check: the work is missing", 'cannot_check'), ('Cannot check.', 'cannot_check'),
                           ('Verdict: cannot check whether it meets the terms', 'cannot_check'),
                           ('Verdict: unclear (I cannot check whether the sources exist)', 'unclear'),
                           ('Verdict: meets the terms', 'meets'), ('Verdict: does not meet the terms', 'does_not_meet'), ('', 'unclear'),
                           ("Verdict: doesn't meet the terms", 'does_not_meet'), ('Verdict: unclear', 'unclear')]:
            self.assertEqual(A.verdict_of(text), code, text)
        # The line as a model writes it in Markdown (fix inbox #70, review): emphasis closed before the colon, the whole
        # line quoted, a list marker, a curly apostrophe, a dash for the colon.
        for text in self.CANNOT_LINES:
            self.assertEqual(A.verdict_of(text), 'cannot_check', text)
            self.assertEqual(A.verdict_of(text + '\n- the terms end with ":"'), 'cannot_check', text)
        for text, code in [('**Verdict**: meets the terms', 'meets'), ('- Verdict: does not meet the terms', 'does_not_meet'),
                           ('Verdict: doesn\u2019t meet the terms', 'does_not_meet'), ('"Verdict: unclear"', 'unclear'),
                           ('- cannot check the sources, but meets the terms', 'cannot_check')]:
            self.assertEqual(A.verdict_of(text), code, text)

    CANNOT_LINES = ['**Verdict**: cannot check', '*Verdict*: cannot check', '__Verdict__: cannot check', '"Verdict: cannot check"',
                    '- Verdict: cannot check', 'Verdict: can\u2019t check', 'Verdict \u2014 cannot check', 'Verdict - cannot check',
                    '> **Verdict**: Cannot check.', '* Verdict: cannot check', '\u201cVerdict: cannot check\u201d',
                    'Verdict \u2013 cannot check', 'Verdict: **cannot check**', '## Verdict: cannot check', '1. Verdict: cannot check']

    def test_a_cannot_check_line_in_markdown_is_declined_too(self):
        """However the model writes its "cannot check" line (CANNOT_LINES), the check is declined, not accepted and
        delivered as unclear: nothing is kept, and none of the buyer's checks is used."""
        lead = f'{F3}\nterms: Summarize:\n{F3}\n{self.SENTENCE}\n{F3}\nwork: {self.WORK}\n{F3}'
        for line in self.CANNOT_LINES:
            s = self.check(lead, FakeAI({**OK, 'content': f'{line}\n- The terms end with "Summarize:" and nothing after it.'}))
            self.assertEqual([c[0] for c in s.c.calls], ['decline'], line)
            self.assertEqual(s.c.calls[0][1], 'I could not check this: The terms end with "Summarize:" and nothing after it. '
                                              + A.FENCE_HOW, line)
            b = s.budget
            self.assertEqual((b.s['pending'], b.buyer_jobs('my-seller|buyer-1|check'), b.buyer_jobs('my-seller|buyer-1|cannot-check')),
                             ({}, 0, 1), line)

    def test_the_decline_of_an_uncheckable_check_is_safe_to_send(self):
        r = A.cannot_check_reason('Verdict: cannot check\n- The terms \u202eend\u200b\u200b early: ' + '\U0001F600' * 300)
        self.assertFalse(vc._unsafe_text(r), 'no control, bidi or invisible character')
        self.assertLessEqual(len(r.encode('utf-16-le')) // 2, 480, 'as the server counts it')
        self.assertTrue(r.startswith('I could not check this: The terms end early: ') and r.endswith('\u2026 ' + A.FENCE_HOW))
        self.assertEqual(A.cannot_check_reason('Verdict: cannot check'),
                         'I could not check this: the terms or the work look cut off or missing. ' + A.FENCE_HOW)

    def test_the_text_in_a_tilde_block_names_no_service(self):
        self.assertIsNone(A.which_service(self.REVIEWER, terms('Help', 'Please.\n~~~\nverify the work, check the delivery\n~~~', 2)))
        desc = 'Is this delivery right?\nTERMS:\n~~~\ntitle: code review of a parser\n~~~\nWORK:\n~~~\nreview the code: no bugs\n~~~'
        self.assertEqual(A.which_service(self.REVIEWER, terms('Check a delivery', desc, 2)), 'check')

    def test_plain_descriptions_give_exactly_todays_results(self):
        """job_text, the buyer's request and the words a service is named in, as valun 0.7.0 gave them (copied here)."""
        def old_job_text(service, d):
            blocks = A.JOB_BLOCK.findall(d or '')
            if blocks:
                return '\n\n'.join(blocks) if service == 'check' else blocks[0]
            return vsandbox.extract_text(d)

        def old_request(d, text):
            d = d or ''
            if text and text in d:
                d = d.replace(text, '[the text, given below]', 1)
            return re.sub(r'```[^\n]*\n\[the text, given below\]\n```', '[the text, given below]', d).strip()[:1500]
        corpus = [f'Summarize this for a newsletter.\n{F3}\n{TEXT}\n{F3}', f'Sum:\n{F3}\nline one\nline two\n{F3}\nthanks',
                  f'Sum:\n{F3}\nline one{F3}', f'{F3}\nterms\n{F3}\nand\n{F3}\nwork\n{F3}', f'Check it.\n{F3}\nTERMS: two bullets\n- a\n- b{F3}',
                  f'Check a small Python function.\n{F3}python\ndef add(a, b):\n    return a + b\n{F3}',
                  f'A delivery-check.\nTERMS:\n{F3}\nreturn the sum\n{F3}\nDELIVERY:\n{F3}\ndef add(a, b): return a + b\n{F3}',
                  f'Review:\n{F3}\nx = 1\n{F3}  \nthanks', f'Check:\n{F3}\nA\n{F3}\n{F3}\nB\n{F3}\n{F3}\nC\n{F3}', f'x\n{F3}\n{F3}',
                  'summary of "a quoted text"', 'Summarize my blog', 'stats please\nTEXT: line one\nline two', '', None]
        for d in corpus:
            for service in ('summary', 'check'):
                text = A.job_text(service, d)
                self.assertEqual(text, old_job_text(service, d), (service, d))
                self.assertEqual(A.request_without_text(d, text), old_request(d, text), (service, d))
            self.assertEqual(A.request_words(d), vsandbox.request_words(d), d)
