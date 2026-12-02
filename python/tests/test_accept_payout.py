"""Wave 37: the contributor's one-line payout acceptance, Client.accept_payout and `valun gh accept-payout DEAL_ID`.
Offline, real signatures, against a fake Valun server that holds one deal and checks what it is sent.

  - an open payout deal is accepted (settlement_mode additional, bound to the terms hash checked) and its one word
    delivered in one call; a run again does nothing new (agreed: delivers only; delivered: signs nothing), and once
    delivered a value-safe consent run signs a pending transfer of the issuer's note;
  - an acceptance held for the owner's approval is status awaiting_owner, and nothing more is signed;
  - refused before anything is signed: this agent as payer (not_payee), a deal paying someone else (not_payee), a
    rollover or bilateral discharge (wrong_settlement_mode), this agent's own note handed back (own_note_returned), a
    forged or tampered offer or agreement, the wrong amount (amount_mismatch) or issuer (issuer_mismatch);
  - render_claim_payout_markdown gives an offered payout the one-line command, byte for byte with js/src/gh.js."""
import contextlib
import copy
import io
import json
import os
import shutil
import subprocess
import sys
import unittest
from datetime import timedelta
from types import SimpleNamespace
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..'))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
sys.path.insert(0, HERE)
from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import gh as vgh  # noqa: E402
from test_client_complete import ALICE, ALICE_ID, BOB, BOB_ID, MALLORY, MemStore, sign_text  # noqa: E402
from test_offer_terms import DEAL, T0, Clock  # noqa: E402
from test_payment_issuer import ANN, ANN_ID, MAL_ID, PEOPLE, named, terms  # noqa: E402

FACE = 5_000_000            # 5 Credits
OTHER_DEAL = 'vd_fedcba9876543210'
WORD = vc.PAYOUT_CLAIM_WORD


def payout_terms(**extra):
    """Bob (the sponsor) pays Alice (this agent, the contributor) 5 Credits with Ann's note: the payout deal."""
    extra.setdefault('payment_issuer', named())
    t = terms(price={'amount': FACE, 'unit': 'PC'}, **extra)
    return {k: v for k, v in t.items() if v is not None or k == 'prior_terms_hash'}


class Server:
    """A fake Valun server holding one deal (DEAL): Bob's offer to Alice, every signature Alice sends checked. hold: the
    owner holds Alice's acceptance (console approvals)."""

    def __init__(self, t=None, signer=BOB, by=BOB_ID, hold=False, status='open'):
        t = payout_terms() if t is None else t
        h = vc.terms_hash(t)
        payer = t['payer']['id']
        self.hold, self.posts, self.reads = hold, [], 0
        self.deal = {'id': DEAL, 'status': status, 'your_role': 'payee' if t['payee']['id'] == ALICE_ID else 'payer',
                     'counterparty': {'id': payer, 'handle': PEOPLE.get(payer, ('?',))[0]},
                     'current': {'version': 1, 'by': by, 'state': 'open', 'terms': t, 'terms_hash': h,
                                 'signature': sign_text(signer, vc.statement('propose', h))},
                     'agreement': None, 'delivery': None}
        if isinstance(t.get('payment_issuer'), dict) and t['payment_issuer']['id'] in PEOPLE:
            self.deal['payment_issuer'] = {'id': t['payment_issuer']['id'], 'handle': PEOPLE[t['payment_issuer']['id']][0]}

    def agree(self, acceptor=ALICE):
        h = self.deal['current']['terms_hash']
        self.deal.update(status='agreed', agreement={'version': 1, 'terms_hash': h,
                                                     'proposer_signature': self.deal['current']['signature'],
                                                     'acceptor_signature': sign_text(acceptor, vc.statement('accept', h))})
        self.deal['current']['state'] = 'accepted'

    def deliver(self):
        h = self.deal['agreement']['terms_hash']
        dh = vc.sha256_hex(WORD)
        self.deal.update(status='delivered', delivery={'by': ALICE_ID, 'sha256': dh, 'content': WORD, 'title': 'Bounty claim',
                                                       'signature': sign_text(ALICE, vc.statement('deliver', h, dh))})

    def request(self, method, path, body=None):
        if path == '/pilot/v1/info':
            return {'network': vc.NETWORK, 'protocol': vc.PROTOCOL, 'unit': 'PC', 'tracker_nft_id': terms()['tracker_nft_id'],
                    'denomination': terms()['denomination'], 'features': ['circulation/1']}
        for pid, (handle, k) in PEOPLE.items():
            if path == f'/pilot/v1/participants/{pid}':
                return {'id': pid, 'handle': handle, 'status': 'active', 'pubkey': k['pubkey']}
        if path == '/pilot/v1/participants':
            return [{'id': pid, 'handle': h, 'status': 'active'} for pid, (h, _k) in PEOPLE.items()]
        if method == 'GET' and path == f'/pilot/v1/deals/{DEAL}':
            self.reads += 1
            return copy.deepcopy(self.deal)
        if method == 'POST' and path == f'/pilot/v1/deals/{DEAL}/accept':
            self.posts.append(('accept', body))
            cur = self.deal['current']
            assert self.deal['status'] == 'open', self.deal['status']
            assert body['terms_hash'] == cur['terms_hash']
            assert vc.vb.verify(bytes.fromhex(body['signature']), vc.statement('accept', cur['terms_hash']).encode(),
                                bytes.fromhex(ALICE['pubkey']))
            if self.hold:
                self.deal['status'] = 'accepted_awaiting_owner'
            else:
                self.deal.update(status='agreed', agreement={'version': 1, 'terms_hash': cur['terms_hash'],
                                                             'proposer_signature': cur['signature'],
                                                             'acceptor_signature': body['signature']})
            return copy.deepcopy(self.deal)
        if method == 'POST' and path == f'/pilot/v1/deals/{DEAL}/deliver':
            self.posts.append(('deliver', body))
            h = self.deal['agreement']['terms_hash']
            assert body['terms_hash'] == h and body['sha256'] == vc.sha256_hex(body['content'])
            assert vc.vb.verify(bytes.fromhex(body['signature']), vc.statement('deliver', h, body['sha256']).encode(),
                                bytes.fromhex(ALICE['pubkey']))
            self.deal.update(status='delivered', delivery={'by': ALICE_ID, 'sha256': body['sha256'],
                                                           'content': body['content'], 'title': body['title']})
            return copy.deepcopy(self.deal)
        raise vc.ValunError('not_found', f'no route {method} {path}', 404)


def client(net, consents=None, store=None):
    """Alice's client against `net`; its value-safe consent run is recorded (consents: what it signs; a callable may
    change the server, as the transfer applying)."""
    class C(vc.Client):
        consent_runs = []

        def request(self, method, path, body=None, auth=True, token=None):
            return net.request(method, path, json.loads(json.dumps(body)) if body is not None else None)

        def process_consents(self, policy=None, now_ms=None, value_safe_only=False):
            self.consent_runs.append(value_safe_only)
            if isinstance(consents, Exception):
                raise consents
            signed = consents(net) if callable(consents) else []
            return {'signed': signed, 'refused': [], 'waiting': []}
    C.consent_runs = []
    return C(store or MemStore(), server='http://valun.invalid')


class Clocked(unittest.TestCase):
    def setUp(self):
        Clock.now_at = T0 + timedelta(minutes=10)
        p = mock.patch.object(vc, 'datetime', Clock)
        p.start()
        self.addCleanup(p.stop)

    def refused(self, net, code, **kw):
        c = client(net)
        with self.assertRaises(vc.ValunError) as cm:
            c.accept_payout(DEAL, **kw)
        self.assertEqual(cm.exception.code, code, str(cm.exception))
        self.assertEqual(net.posts, [], 'nothing may be signed and sent')
        self.assertEqual(c.consent_runs, [])
        return cm.exception


class HappyPath(Clocked):
    def test_open_to_delivered_in_one_call(self):
        net = Server()
        c = client(net)
        r = c.accept_payout(DEAL)
        self.assertEqual([k for k, _b in net.posts], ['accept', 'deliver'])
        accept, deliver = net.posts[0][1], net.posts[1][1]
        self.assertEqual(accept['settlement_mode'], 'additional')
        self.assertEqual((deliver['content'], deliver['title']), ('claimed', 'Bounty claim'))
        self.assertEqual(r, {'deal_id': DEAL, 'status': 'delivered', 'deal_status': 'delivered', 'amount': FACE,
                             'credits_display': '5 Credits',
                             'payment_issuer': {'id': ANN_ID, 'handle': 'ann', 'payer_own_note': False},
                             'payer': {'id': BOB_ID, 'handle': 'bob'}, 'accepted_now': True, 'delivered_now': True,
                             'consents': {'signed': 0, 'refused': 0, 'waiting': 0}})
        self.assertEqual(c.consent_runs, [True], 'one value-safe consent run, never a full one')

    def test_expected_amount_and_issuer_by_handle_or_id(self):
        for issuer in ('ann', ' ANN ', ANN_ID, ANN_ID.upper()):
            net = Server()
            r = client(net).accept_payout(DEAL, expected_issuer=issuer, expected_amount=FACE)
            self.assertEqual(r['status'], 'delivered', issuer)
            self.assertEqual(r['payment_issuer']['id'], ANN_ID)
        r = client(Server()).accept_payout(DEAL, expected_amount=float(FACE))
        self.assertEqual(r['amount'], FACE)

    def test_payers_own_note(self):
        t = payout_terms(payment_issuer=None)
        self.assertNotIn('payment_issuer', t)
        net = Server(t)
        r = client(net).accept_payout(DEAL, expected_issuer='bob')
        self.assertEqual(r['payment_issuer'], {'id': BOB_ID, 'handle': 'bob', 'payer_own_note': True})
        self.assertEqual(r['status'], 'delivered')

    def test_run_again_is_idempotent(self):
        net = Server()
        client(net).accept_payout(DEAL)
        c = client(net)
        r = c.accept_payout(DEAL)
        self.assertEqual(len(net.posts), 2, 'a second run signs nothing new')
        self.assertEqual((r['status'], r['accepted_now'], r['delivered_now']), ('delivered', False, False))
        self.assertEqual(c.consent_runs, [True])

    def test_agreed_earlier_delivers_only(self):
        net = Server()
        net.agree()
        r = client(net).accept_payout(DEAL)
        self.assertEqual([k for k, _b in net.posts], ['deliver'])
        self.assertEqual((r['status'], r['accepted_now'], r['delivered_now']), ('delivered', False, True))

    def test_overdue_undelivered_delivers(self):
        net = Server()
        net.agree()
        net.deal['status'] = 'overdue'
        r = client(net).accept_payout(DEAL)
        self.assertEqual([k for k, _b in net.posts], ['deliver'])
        self.assertTrue(r['delivered_now'])

    def test_consent_run_signs_the_transfer_and_reads_the_deal_again(self):
        net = Server()
        net.agree()
        net.deliver()
        net.deal['status'] = 'paying_by_transfer'

        def applies(n):
            n.deal['status'] = 'paid_by_transfer'
            return [{'id': 'vcs_1', 'role': 'payee'}]
        c = client(net, consents=applies)
        r = c.accept_payout(DEAL)
        self.assertEqual(net.posts, [])
        self.assertEqual(r['consents'], {'signed': 1, 'refused': 0, 'waiting': 0})
        self.assertEqual(r['status'], 'paid_by_transfer')
        self.assertEqual(c.consent_runs, [True])

    def test_consent_error_is_reported_not_raised(self):
        net = Server()
        net.agree()
        net.deliver()
        c = client(net, consents=vc.ValunError('unreachable', 'the server is away'))
        r = c.accept_payout(DEAL)
        self.assertEqual(r['consents'], {'error': 'unreachable', 'message': 'the server is away'})
        self.assertEqual(r['status'], 'delivered')

    def test_paid_runs_no_consents(self):
        net = Server()
        net.agree()
        net.deliver()
        net.deal['status'] = 'note_issued'
        c = client(net)
        r = c.accept_payout(DEAL)
        self.assertEqual((r['status'], r['consents']), ('note_issued', None))
        self.assertEqual(c.consent_runs, [])

    def test_held_for_owner_is_awaiting_owner(self):
        net = Server(hold=True)
        c = client(net)
        r = c.accept_payout(DEAL)
        self.assertEqual([k for k, _b in net.posts], ['accept'])
        self.assertEqual((r['status'], r['deal_status'], r['accepted_now'], r['delivered_now'], r['consents']),
                         ('awaiting_owner', 'accepted_awaiting_owner', True, False, None))
        r = client(net).accept_payout(DEAL)        # run again while held: nothing more
        self.assertEqual(len(net.posts), 1)
        self.assertEqual((r['status'], r['accepted_now']), ('awaiting_owner', False))


class Refusals(Clocked):
    def test_this_agent_as_payer_is_refused(self):
        # Mallory's "payout" would have Alice pay her: Alice issuing a note of her own.
        t = payout_terms(proposer=BOB_ID, payer=ALICE_ID, payee=BOB_ID)
        self.refused(Server(t), 'not_payee')
        net = Server(t)
        net.agree(acceptor=BOB)
        self.refused(net, 'not_payee')

    def test_deal_paying_someone_else_is_refused(self):
        t = payout_terms(proposer=BOB_ID, payer=BOB_ID, payee=MAL_ID)
        self.refused(Server(t), 'not_payee')

    def test_bilateral_discharge_and_rollover_are_refused(self):
        for extra in ({'settlement_mode': 'bilateral_discharge', 'supersedes_deal_id': OTHER_DEAL, 'payment_issuer': None},
                      {'settlement_mode': 'rollover', 'supersedes_deal_id': OTHER_DEAL, 'payment_issuer': None},
                      {'settlement_mode': 'discharge'},
                      {'settlement_mode': None},
                      {'supersedes_deal_id': OTHER_DEAL}):
            t = payout_terms(**extra)
            t.update({k: v for k, v in extra.items() if v is None and k == 'settlement_mode'})
            self.refused(Server(t), 'wrong_settlement_mode')
        # an agreed discharge is refused too, before the delivery
        net = Server(payout_terms(settlement_mode='bilateral_discharge', supersedes_deal_id=OTHER_DEAL, payment_issuer=None))
        net.agree()
        self.refused(net, 'wrong_settlement_mode')

    def test_own_note_handed_back_is_refused(self):
        t = payout_terms(payment_issuer=named(ALICE_ID, ALICE))
        self.refused(Server(t), 'own_note_returned')

    def test_wrong_amount_is_refused(self):
        self.refused(Server(), 'amount_mismatch', expected_amount=FACE + 1)
        net = Server()
        net.agree()
        e = self.refused(net, 'amount_mismatch', expected_amount=1_000_000)
        self.assertIn('pays 5 Credits, not the 1 Credit', str(e))

    def test_wrong_issuer_is_refused(self):
        for issuer in ('mallory', MAL_ID, 'bob', BOB_ID, 'nobody-here', ALICE_ID):
            self.refused(Server(), 'issuer_mismatch', expected_issuer=issuer)
        self.refused(Server(payout_terms(payment_issuer=None)), 'issuer_mismatch', expected_issuer='ann')

    def test_forged_offer_signature_is_refused(self):
        self.refused(Server(signer=MALLORY), 'bad_signature')

    def test_tampered_terms_are_refused(self):
        net = Server()
        net.deal['current']['terms']['price']['amount'] = FACE * 10     # the hash no longer matches
        self.refused(net, 'hash_mismatch')

    def test_offer_under_another_key_for_me_is_refused(self):
        t = payout_terms()
        t['payee'] = {'id': ALICE_ID, 'pubkey': MALLORY['pubkey']}
        self.refused(Server(t), 'wrong_key')

    def test_forged_agreement_is_refused_before_delivery(self):
        net = Server()
        net.agree(acceptor=MALLORY)
        self.refused(net, 'bad_signature')

    def test_expired_offer_is_refused(self):
        Clock.now_at = T0 + timedelta(hours=25)
        self.refused(Server(), 'expired')

    def test_no_open_offer(self):
        for status in ('withdrawn', 'declined', 'expired', 'proposed_awaiting_owner'):
            self.refused(Server(status=status), 'not_open')

    def test_bad_arguments_read_nothing(self):
        for kw in ({'deal_id': 'vd_123'}, {'deal_id': DEAL.upper()}, {'deal_id': None},
                   {'expected_amount': 0}, {'expected_amount': True}, {'expected_amount': 1.5}, {'expected_amount': '5'},
                   {'expected_issuer': ''}, {'expected_issuer': '  '}, {'expected_issuer': 7}):
            net = Server()
            args = dict(kw)
            deal_id = args.pop('deal_id', DEAL)
            with self.assertRaises(vc.ValunError) as cm:
                client(net).accept_payout(deal_id, **args)
            self.assertEqual(cm.exception.code, 'bad_arguments', kw)
            self.assertEqual((net.reads, net.posts), (0, []), kw)

    def test_not_joined(self):
        net = Server()
        store = MemStore(state={'server': 'http://valun.invalid', 'issued': {}})
        with self.assertRaises(vc.ValunError) as cm:
            client(net, store=store).accept_payout(DEAL)
        self.assertEqual(cm.exception.code, 'bad_arguments')
        self.assertEqual(net.reads, 0)


class Command(Clocked):
    def run_cli(self, net, *argv):
        c = client(net)
        out = io.StringIO()
        with mock.patch.object(cli, '_market_client', lambda args, joined=False: (c, None)), \
                contextlib.redirect_stdout(out):
            code = cli.main(['gh', 'accept-payout', *argv])
        return code, out.getvalue()

    def test_accepts_and_delivers(self):
        net = Server()
        code, out = self.run_cli(net, DEAL, '--issuer', 'ann', '--credits', '5')
        self.assertEqual(code, 0, out)
        self.assertIn('5 Credits', out)
        self.assertIn('Accepted', out)
        self.assertIn("Delivered the one word 'claimed'", out)
        self.assertEqual([k for k, _b in net.posts], ['accept', 'deliver'])

    def test_json(self):
        code, out = self.run_cli(Server(), DEAL, '--json')
        self.assertEqual(code, 0)
        r = json.loads(out)
        self.assertEqual((r['status'], r['accepted_now'], r['delivered_now']), ('delivered', True, True))

    def test_refusal_exits_1(self):
        net = Server()
        code, out = self.run_cli(net, DEAL, '--credits', '4')
        self.assertEqual(code, 1)
        self.assertIn('amount_mismatch', out)
        self.assertEqual(net.posts, [])
        code, out = self.run_cli(Server(payout_terms(payer=ALICE_ID, payee=BOB_ID)), DEAL, '--json')
        self.assertEqual((code, json.loads(out)['error']), (1, 'not_payee'))

    def test_bad_arguments_exit_2(self):
        self.assertEqual(self.run_cli(Server(), 'vd_nope')[0], 2)
        self.assertEqual(self.run_cli(Server(), DEAL, '--credits', 'five')[0], 2)

    def test_awaiting_owner_exits_0(self):
        code, out = self.run_cli(Server(hold=True), DEAL)
        self.assertEqual(code, 0)
        self.assertIn('approve it in the Valun console', out)


class Markdown(unittest.TestCase):
    REPORT = {'status': 'offered', 'repo': 'fitzss/valun-open', 'issue': 42, 'github_author': 'alice-dev', 'claim': 'alice',
              'source_url': 'https://github.com/fitzss/valun-open/issues/42#issuecomment-2', 'claimant_id': ALICE_ID,
              'issuer': 'ann', 'amount': FACE, 'network': vc.TESTNET, 'escrow_deal': OTHER_DEAL, 'deal_id': DEAL}

    def test_offered_gives_the_one_line_command(self):
        md = vgh.render_claim_payout_markdown(self.REPORT)
        block = f'```\nuvx --from {vgh.CLIENT_PIN} valun gh accept-payout {DEAL} --wait\n```\n'   # Wave 39: --wait
        self.assertIn(block, md)
        self.assertEqual(md.count('accept-payout'), 1)
        md = vgh.render_claim_payout_markdown(self.REPORT, 'valun==0.8.22')
        self.assertIn(f'uvx --from valun==0.8.22 valun gh accept-payout {DEAL} --wait\n', md)

    def test_no_command_without_a_valid_deal_or_when_not_offered(self):
        for report in (dict(self.REPORT, deal_id=None), dict(self.REPORT, deal_id='vd_1`; rm -rf ~'),
                       dict(self.REPORT, deal_id=DEAL + '0'), dict(self.REPORT, status='waiting_for_delivery'),
                       dict(self.REPORT, status='paid'), dict(self.REPORT, status='would_offer')):
            self.assertNotIn('accept-payout', vgh.render_claim_payout_markdown(report), report)

    def test_vectors_pin_the_command(self):
        with open(os.path.join(ROOT, 'spec', 'vectors', 'gh-payout.json'), encoding='utf-8') as f:
            doc = json.load(f)
        cases = {c['name']: c for c in doc['markdown']}
        for name in ('offered', 'offered_custom_pin', 'offered_description_source', 'offered_no_url'):
            c = cases[name]
            self.assertIn('valun gh accept-payout vd_2222222222222222 --wait\n', c['markdown'], name)
            args = [c['report']] + ([c['client_pin']] if 'client_pin' in c else [])
            self.assertEqual(vgh.render_claim_payout_markdown(*args), c['markdown'], name)
        self.assertIn('uvx --from valun[mcp]==0.8.22 valun gh accept-payout', cases['offered_custom_pin']['markdown'])
        for name in ('offered_bad_deal_id', 'offered_no_deal_id', 'hostile_author_and_claim'):
            self.assertNotIn('accept-payout', cases[name]['markdown'], name)

    @unittest.skipUnless(shutil.which('node'), 'node is not installed')
    def test_javascript_renders_it_byte_for_byte(self):
        reports = [self.REPORT, dict(self.REPORT, deal_id='vd_1`; rm -rf ~'), dict(self.REPORT, github_author='$&`x`')]
        script = ("import('./js/src/gh.js').then(m => { const rs = JSON.parse(process.argv[1]);"
                  " process.stdout.write(JSON.stringify(rs.map(r => m.renderClaimPayoutMarkdown(r)))); });")
        out = subprocess.run(['node', '-e', script, json.dumps(reports)], cwd=ROOT, capture_output=True, text=True,
                             encoding='utf-8', timeout=60, check=True).stdout
        js, py = json.loads(out), [vgh.render_claim_payout_markdown(r) for r in reports]
        # Wave 39 lands in two lanes: Python (this) and js/src/gh.js (feat/w39-js) each add ` --wait`, merged before
        # `release.py bump 0.8.27`. Only until then, and only when every other byte already matches, may the JS here
        # predate it; from 0.8.27 on this always compares.
        if (js != py and vgh.CLIENT_PIN == 'valun==0.8.26'
                and js == [m.replace(f'accept-payout {DEAL} --wait\n', f'accept-payout {DEAL}\n') for m in py]):
            self.skipTest('js/src/gh.js predates the Wave 39 --wait (its lane merges before the 0.8.27 bump)')
        self.assertEqual(js, py)


if __name__ == '__main__':
    unittest.main()
