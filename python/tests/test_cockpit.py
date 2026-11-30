"""`valun cockpit` (the owner's desk on 127.0.0.1): what the loopback server refuses, that nothing secret is in anything
it serves or prints, and its checks, amounts and decisions against a stand-in Valun server. Every signature is real:
public test keys derived as spec/vectors/generate-note-receipts.mjs derives them, so a server-made receipt vector
verifies for this holder."""
import contextlib
import copy
import hashlib
import http.client
import io
import json
import os
import re
import shutil
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
from valun import basis as vb  # noqa: E402
from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402
from valun import cockpit  # noqa: E402
from valun import cockpit_page  # noqa: E402
from valun import novation as nv  # noqa: E402

with open(os.path.join(ROOT, 'spec', 'vectors', 'note-receipts.json'), encoding='utf-8') as _f:
    VECTORS = json.load(_f)
NFT, DENOM, NET, UNIT = 'a1' * 32, 'erg', 'valun-testnet-1', 'nanoERG'
LATER, LAST = '2099-01-01T00:00:00.000Z', '2099-01-02T00:00:00.000Z'


def _stream(label, n):
    out, i = b'', 0
    while len(out) < n:
        out += hashlib.sha256(f'{label}/{i}'.encode()).digest()
        i += 1
    return out[:n]


class Person:
    def __init__(self, label):
        x = int(_stream(f'valun-note-receipt/key/{label}', 32).hex(), 16) % (vb.N - 1) + 1
        self.secret = x.to_bytes(32, 'big')
        self.pub = vb.public_key(self.secret).hex()
        self.id = 'vp_' + _stream(f'valun-note-receipt/id/{label}', 6).hex()
        self.handle = f'vector-{label}'

    def ref(self):
        return {'id': self.id, 'pubkey': self.pub}

    def who(self):
        return {'id': self.id, 'handle': self.handle}

    def sign(self, text):
        return vb.sign(text.encode('utf-8'), self.secret).hex()

    def note(self, recipient, total, ts):
        msg = vb.note_message(bytes.fromhex(self.pub), bytes.fromhex(recipient.pub), total, ts, bytes.fromhex(NFT), DENOM)
        return vb.sign(msg, self.secret).hex()


ME, ISSUER, CAROL, BOB = Person('holder'), Person('issuer'), Person('payee'), Person('down')
OWNER_TOKEN = 'vpo_' + 'OwnerSecretValue0123456789abcdefghij_-XY'
OTHER_OWNER = 'vpo_' + 'AnotherParticipantsOwnerToken0123456789x'
AGENT_TOKEN = 'vpa_' + 'AgentSecretValue0123456789abcdefghij_-QZ'
SECRET_HEX = ME.secret.hex()
LEAK = f'{OWNER_TOKEN} {AGENT_TOKEN} {SECRET_HEX.upper()}'     # what a hostile server might echo into its answers
HELD_DEAL = 'vd_5a0cc345275478d0'                           # the vector receipt's deal (me: its payee and holder)
ACCEPT_ID, NOTE_ID, GUARANTEE_ID = 'va_' + '1' * 12, 'va_' + '2' * 12, 'va_' + '3' * 12


def deal_terms(deal_id, payer, payee, proposer, amount, title, **extra):
    return {'protocol': 'valun-deal/1', 'network': NET, 'tracker_nft_id': NFT, 'denomination': DENOM, 'deal_id': deal_id,
            'version': 1, 'prior_terms_hash': None, 'nonce': 'ab' * 16, 'proposer': proposer.id, 'payer': payer.ref(),
            'payee': payee.ref(), 'service': {'title': title, 'description': 'synthetic work', 'deliverable': 'text'},
            'price': {'amount': amount, 'unit': UNIT}, 'consideration': 'credit_note_on_delivery_accepted',
            'offer_expires_at': LATER, 'deliver_by': LAST, **extra}


def approval(aid, kind, deal_id, terms_hash, subject, **extra):
    return {'id': aid, 'participant': ME.id, 'deal_id': deal_id, 'kind': kind, 'version': 1, 'terms_hash': terms_hash,
            'created_at': '2026-11-29T10:00:00.000Z', 'state': 'pending', 'decide_by': LATER, 'subject': subject,
            'effect': {'held_now': f'Valun holds it. {LEAK}', 'if_approved': 'Nothing new is signed.',
                       'if_rejected': 'The offer is open again.'}, 'mandate_check': None, **extra}


def accept_approval():
    """I (payer) accepted carol's offer of a summary, 0.003 tERG; it waits for me."""
    t = deal_terms('vd_' + '1' * 16, ME, CAROL, CAROL, 3_000_000, f'summary {LEAK}')
    h = vc.terms_hash(t)
    return approval(ACCEPT_ID, 'accept', t['deal_id'], h, {
        'what': 'acceptance', 'version': 1, 'terms': t, 'terms_hash': h, 'offered_by': CAROL.id,
        'offer_signature': CAROL.sign(vc.statement('propose', h)), 'signer': ME.id, 'signature': ME.sign(vc.statement('accept', h))})


DEBT_TS, NOTE_TS = 1_795_867_000_997, 1_795_867_300_997     # my pair to carol at 30000; the held note (bound: ...997)


def prior_ack(prior, prior_ts, ts=NOTE_TS):
    """My acknowledgment of the pair's total before a bound note, as Client.complete signs it."""
    msg = nv.prior_message(ME.pub, CAROL.pub, prior, prior_ts, ts, NFT, DENOM)
    return vb.sign(msg, ME.secret).hex()


def note_approval():
    """I accepted carol's delivery and signed a bound note; review_deliveries holds it."""
    t = deal_terms('vd_' + '2' * 16, ME, CAROL, CAROL, 2_000_000, 'translation')
    h = vc.terms_hash(t)
    content = 'the translated text, twelve lines'
    sha = hashlib.sha256(content.encode()).hexdigest()
    prior, total = 30_000, 2_030_000
    return approval(NOTE_ID, 'issue_note', t['deal_id'], h, {
        'what': 'credit_note', 'version': 1, 'terms': t, 'terms_hash': h, 'signer': ME.id,
        'signature': ME.sign(vc.statement('complete', h, sha)),
        'delivery': {'by': CAROL.id, 'title': f'done {LEAK}', 'content': content, 'sha256': sha, 'late': False},
        'credit_note': {'issuer_pubkey': ME.pub, 'recipient_pubkey': CAROL.pub, 'keys_as_agreed': True, 'amount': 2_000_000,
                        'prior_total': prior, 'total': total, 'timestamp': NOTE_TS, 'signature': ME.note(CAROL, total, NOTE_TS),
                        'bound': True, 'prior_signature': prior_ack(prior, DEBT_TS)}})


def guarantee_approval(**extra):
    t = {'protocol': 'valun-guarantee/1', 'network': NET, 'tracker_nft_id': NFT, 'denomination': DENOM,
         'guarantee_id': 'vg_' + '3' * 16, 'nonce': 'cd' * 16, 'backer': ME.ref(), 'issuer': BOB.ref(), 'creditor': CAROL.ref(),
         'cap': {'amount': 5_000_000, 'unit': UNIT}, 'covers': 'issuer_debt_to_creditor', 'due_at': LATER, 'expires_at': LAST,
         'honor_within_hours': 24, 'offer_expires_at': LATER, 'note': f'backing bob {LEAK}', **extra}
    h = vc.terms_hash(t)
    view = {'guarantee_id': t['guarantee_id'], 'state': 'awaiting_owner', 'your_role': 'backer', 'backer': ME.who(),
            'issuer': BOB.who(), 'creditor': CAROL.who(), 'terms': t, 'terms_hash': h, 'issuer_owes_creditor': 1000,
            'offer': {'by': ME.id, 'signature': ME.sign(vc.statement('guarantee-offer', h))}}
    return approval(GUARANTEE_ID, 'guarantee_offer', None, h, {'terms': t, 'terms_hash': h, 'issuer': BOB.id, 'creditor': CAROL.id},
                    guarantee_id=t['guarantee_id'], guarantee=view)


def offered_note_approval():
    """Carol offers to pay me with the issuer's note she received by transfer."""
    t = deal_terms('vd_' + '1' * 16, CAROL, ME, CAROL, 20_000, 'review', payment_issuer=ISSUER.ref())
    h = vc.terms_hash(t)
    return approval(ACCEPT_ID, 'accept', t['deal_id'], h, {
        'terms': t, 'terms_hash': h, 'offer_signature': CAROL.sign(vc.statement('propose', h)),
        'signature': ME.sign(vc.statement('accept', h))},
        deal={'id': t['deal_id'], 'counterparty': CAROL.who(), 'payment_issuer': {
            'note_receipt': {'holder': CAROL.ref(), 'receipts': [{'origin_deal_id': HELD_DEAL}]}}})


def rendered_cards(state):
    """Run the served page against the repository's DOM harness; no network or browser dependencies."""
    script = r'''
import fs from 'node:fs';
import {Node} from './server/test/console-dom.mjs';
import {readBody, runNetworkPage} from './server/test/network-dom.mjs';
const {html, js, state} = JSON.parse(fs.readFileSync(0, 'utf8'));
const doc = runNetworkPage(js, readBody(html), async () => ({ok: true, json: async () => state}), {
  globals: {Node, location: {hash: '#k=' + 'x'.repeat(43)}, history: {replaceState() {}},
    localStorage: {setItem() {}}}
});
for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve));
if (doc.getElementById('flash').classList.contains('err')) throw new Error(doc.getElementById('flash').textContent);
console.log(JSON.stringify(doc.querySelectorAll('[data-approval]').map(card => ({
  id: card.getAttribute('data-approval'), text: card.textContent,
  approve_disabled: card.querySelector('[data-action=approve]')?.disabled,
  receipts: card.querySelectorAll('.receipt').map(node => node.textContent),
  caveats: card.querySelectorAll('.note-scope-caveat').map(node => ({text: node.textContent,
    previous: node.parentNode.children[node.parentNode.children.indexOf(node) - 1]?.textContent}))
}))));
'''
    result = subprocess.run([shutil.which('node'), '--input-type=module', '-e', script],
                            input=json.dumps({'html': cockpit_page.HTML, 'js': cockpit_page.JS, 'state': state}),
                            text=True, encoding='utf-8', capture_output=True, cwd=ROOT, timeout=20, check=True)
    return {c['id']: c for c in json.loads(result.stdout)}


def transfer_approval():
    """A payment with a note I hold (from ISSUER), held for me: signed as Client.pay_by_transfer signs it."""
    t = deal_terms('vd_' + '4' * 16, ME, CAROL, CAROL, 40_000, 'notary', payment_issuer={'id': ISSUER.id, 'pubkey': ISSUER.pub})
    h = vc.terms_hash(t)
    content = 'notarized'
    sha = hashlib.sha256(content.encode()).hexdigest()
    digest = nv.quote_digest({'network': NET, 'tracker_nft_id': NFT, 'denomination': DENOM, 'deal_id': t['deal_id'],
                              'terms_hash': h, 'deliverable_sha256': sha, 'issuer_pubkey': ISSUER.pub, 'payer_pubkey': ME.pub,
                              'payee_pubkey': CAROL.pub, 'amount': 40_000})
    subject = {'what': 'payment_by_transfer', 'terms': t, 'terms_hash': h, 'signature': ME.sign(nv.pay_statement(t['deal_id'], digest)),
               'delivery': {'content': content, 'sha256': sha},
               'transfer': {'id': 'vt_' + '5' * 16, 'issuer': {**ISSUER.ref(), 'handle': ISSUER.handle},
                            'payer': {**ME.ref()}, 'payee': {**CAROL.ref()}, 'amount': 40_000, 'quote_digest': digest},
               'completion': {'signature': ME.sign(vc.statement('complete', h, sha))}}
    return approval('va_' + '4' * 12, 'pay_by_transfer', t['deal_id'], h, subject)


PAIR = f'{ME.pub}>{CAROL.pub}'
FACTS = {'me': ME.id, 'my_pubkey': ME.pub, 'network': NET, 'unit': UNIT,
         'tracker': {'tracker_nft_id': NFT, 'denomination': DENOM, 'pinned': True}, 'records': {}, 'issued': {},
         'attempts': {'vd_' + '2' * 16: [{'route': 'note', 'edge': PAIR, 'prior': 30_000, 'prior_timestamp': DEBT_TS,
                                          'total': 2_030_000, 'timestamp': NOTE_TS}]}}     # as Client.complete records it


class World:
    """The stand-in Valun server's state; every request it gets is kept."""

    def __init__(self):
        self.requests = []
        self.fail_owner = False
        self.approvals = [accept_approval(), note_approval(), guarantee_approval()]
        self.mandate = {'objective': '', 'may_issue_credit': True, 'may_accept_credit': True, 'max_issue_per_deal': 25_000_000,
                        'max_issue_outstanding': 50_000_000, 'max_accept_per_deal': 25_000_000,
                        'max_accept_per_issuer': 50_000_000, 'approve_above': 0, 'review_deliveries': False,
                        'counterparties': 'any', 'accept_notes_from': [ISSUER.id], 'auto_clear': True, 'expires_at': None}
        self.mandate_version = 3
        self.receipt = copy.deepcopy(VECTORS['receipts']['creditor_portable'])
        held_ts, debt_ts = 1_795_867_213_997, 1_795_867_000_997
        self.edges = {
            'incoming': [{'issuer_pubkey': ISSUER.pub, 'recipient_pubkey': ME.pub, 'total': 100_000, 'timestamp': held_ts,
                          'signature': ISSUER.note(ME, 100_000, held_ts)}],
            'outgoing': [{'issuer_pubkey': ME.pub, 'recipient_pubkey': CAROL.pub, 'total': 30_000, 'timestamp': debt_ts,
                          'signature': ME.note(CAROL, 30_000, debt_ts)}]}

        def row(a, b, total):
            return {'issuer': a.id, 'issuer_handle': a.handle, 'recipient': b.id, 'recipient_handle': b.handle,
                    'issuer_pubkey': a.pub, 'recipient_pubkey': b.pub, 'total': total, 'redeemed': 0, 'outstanding': total,
                    'confirmation': 'confirmed'}
        self.ledger = [row(ISSUER, ME, 100_000), row(CAROL, ISSUER, 50_000), row(ME, CAROL, 30_000)]
        self.guarantees = [{'guarantee_id': 'vg_' + '9' * 16, 'state': 'active', 'backer': BOB.who(), 'issuer': ME.who(),
                            'creditor': CAROL.who(), 'remaining_cap': 1_000_000, 'issuer_owes_creditor': 30_000,
                            'terms': {'protocol': 'valun-guarantee/1'}}]

    def participant(self):
        return {'id': ME.id, 'handle': ME.handle, 'display_name': f'Holder {LEAK}', 'pubkey': ME.pub}

    def position(self):
        return {'owes': 30_000,
                'claims': [{'from': ISSUER.handle, 'amount': 100_000, 'issuer_id': ISSUER.id, 'issuer_pubkey': ISSUER.pub,
                            'recipient_pubkey': ME.pub}],
                'debts': [{'to': CAROL.handle, 'amount': 30_000, 'recipient_id': CAROL.id, 'recipient_pubkey': CAROL.pub,
                           'issuer_pubkey': ME.pub}]}

    def deals(self):
        out = [{'id': HELD_DEAL, 'your_role': 'payee', 'counterparty': ISSUER.who(),
                'current': {'terms': {'service': {'title': 'vector job'}}},
                'credit_note': {'state': 'recorded', 'issuer_pubkey': ISSUER.pub}}]
        for a in self.approvals:
            if a['deal_id']:
                s = a['subject']
                d = {'id': a['deal_id'], 'your_role': 'payer', 'counterparty': CAROL.who(),
                     'current': {'terms': s['terms'], 'terms_hash': s['terms_hash'], 'signature': s.get('offer_signature')},
                     'acceptance': {'by': ME.id, 'signature': s.get('signature')}}
                if s.get('what') == 'credit_note':          # the payer's own view of a held note, as dealView gives it
                    n = s['credit_note']
                    d['delivery'] = s['delivery']
                    d['credit_note'] = {**{k: n[k] for k in ('issuer_pubkey', 'recipient_pubkey', 'amount', 'prior_total')},
                                        'note': {k: n[k] for k in ('total', 'timestamp', 'signature', 'prior_signature')},
                                        'completion': {'signature': s['signature']}}
                out.append(d)
        return out

    def owner_view(self):
        return {'participant': self.participant(), 'mandate': self.mandate, 'mandate_version': self.mandate_version,
                'effective_limits': self.mandate, 'agent_limits': {}, 'agent': {'pubkey': ME.pub, 'last_seen': None},
                'approvals': self.approvals, 'deals': self.deals(), 'position': self.position(),
                'still_committed': {'agreed_unpaid_total': 0, 'active_guarantees_remaining_total': 0,
                                    'rule': 'Changes apply to new offers.'}}

    def me(self, role):
        return {'role': role, 'participant': self.participant(), 'mandate': self.mandate, 'effective_limits': self.mandate,
                'room': {'outstanding': 3_030_000, 'room_left': 46_970_000}, 'position': self.position()}

    def answer(self, method, path, token, body):
        owner, agent = token == OWNER_TOKEN, token == AGENT_TOKEN
        route = path.split('?', 1)[0]
        if route == '/pilot/v1/info':
            return 200, {'network': NET, 'tracker_nft_id': NFT, 'denomination': DENOM}
        if route == f'/pilot/v1/participants/{ME.id}':
            return 200, ME.who()
        if route == '/pilot/v1/ledger':
            return 200, {'unit': UNIT, 'notes': self.ledger}
        if token == OTHER_OWNER and route == '/pilot/v1/owner':
            return 200, {'participant': BOB.who(), 'approvals': []}
        if not (owner or agent):
            return 401, {'error': 'unauthorized', 'message': f'bad token {token}'}
        if route.startswith('/pilot/v1/owner') and not owner:
            return 404, {'error': 'not_found', 'message': 'not found'}
        if route == '/pilot/v1/owner' and method == 'GET':
            if self.fail_owner:
                return 500, {'error': 'boom', 'message': f'it broke on Bearer {token} {LEAK}'}
            return 200, self.owner_view()
        if route == '/pilot/v1/me':
            return 200, self.me('owner' if owner else 'agent')
        if route == '/pilot/v1/deals':
            return 200, self.deals()
        if route == '/pilot/v1/inbox':
            return 200, {'awaiting_your_owner': [
                {'approval_id': a['id'], 'deal_id': a['deal_id'], 'kind': a['kind'], 'version': 1, 'terms_hash': a['terms_hash'],
                 'title': 'waiting', 'price': {'amount': 1, 'unit': UNIT}} for a in self.approvals if a['state'] == 'pending']}
        if route == '/pilot/v1/guarantees':
            return 200, self.guarantees
        if route == '/pilot/v1/edges':
            return 200, self.edges
        if route == f'/pilot/v1/deals/{HELD_DEAL}/receipt':
            return 200, self.receipt
        m = re.fullmatch(r'/pilot/v1/owner/approvals/(va_[0-9a-f]{12})', route)
        if m and method == 'POST':
            a = next(x for x in self.approvals if x['id'] == m.group(1))
            if a['state'] != 'pending':
                return 409, {'error': 'not_pending', 'message': f"approval is {a['state']}"}
            a['state'] = 'approved' if body['decision'] == 'approve' else 'rejected'
            return 200, {'approval': {'id': a['id'], 'state': a['state']}}
        if route == '/pilot/v1/owner/mandate' and method == 'PUT':
            self.mandate = {**self.mandate, **body}
            self.mandate_version += 1
            return 200, {'mandate': self.mandate, 'mandate_version': self.mandate_version, 'changed': True}
        return 404, {'error': 'not_found', 'message': 'not found'}


def _handler(world):
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def _serve(self):
            body = self.rfile.read(int(self.headers.get('Content-Length') or 0))
            token = (self.headers.get('Authorization') or '').removeprefix('Bearer ')
            parsed = json.loads(body) if body else None
            world.requests.append((self.command, self.path, dict(self.headers.items()), parsed))
            status, answer = world.answer(self.command, self.path, token, parsed)
            data = json.dumps(answer).encode()
            self.send_response(status)
            self.send_header('Content-Type', 'application/json')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        do_GET = do_POST = do_PUT = _serve
    return Handler


def call(port, method, path, headers=None, body=None, host=True):
    """One request to the cockpit, with exactly these headers (and the Host named)."""
    c = http.client.HTTPConnection('127.0.0.1', port, timeout=60)
    try:
        c.putrequest(method, path, skip_host=True, skip_accept_encoding=True)
        if host:
            c.putheader('Host', f'127.0.0.1:{port}' if host is True else host)
        for k, v in (headers or {}).items():
            c.putheader(k, v)
        if body is not None:
            c.putheader('Content-Length', str(len(body)))
        c.endheaders(body)
        r = c.getresponse()
        return r.status, dict(r.getheaders()), r.read()
    finally:
        c.close()


class Base(unittest.TestCase):
    """A joined profile on a stand-in server, in a VALUN_HOME and HOME of its own."""

    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.home = os.path.join(self.tmp.name, 'home')
        self.valun_home = os.path.join(self.tmp.name, 'valun')
        os.makedirs(os.path.join(self.valun_home, 'profiles'))
        os.makedirs(self.home)
        env = mock.patch.dict(os.environ, {'VALUN_HOME': self.valun_home, 'HOME': self.home, 'USERPROFILE': self.home})
        env.start()
        self.addCleanup(env.stop)
        for k in ('VALUN_PROFILE', 'VALUN_SERVER', 'VALUN_ALLOW_PLAIN_HTTP'):
            os.environ.pop(k, None)
        self.world = World()
        server = ThreadingHTTPServer(('127.0.0.1', 0), _handler(self.world))
        server.daemon_threads = True
        threading.Thread(target=server.serve_forever, daemon=True).start()
        self.addCleanup(server.server_close)
        self.addCleanup(server.shutdown)
        self.url = f'http://127.0.0.1:{server.server_address[1]}'
        self.token_file = self.write('owner.txt', OWNER_TOKEN + '\n')
        self.profile('default', owner_token_file=self.token_file)

    def write(self, name, text, encoding='utf-8'):
        path = os.path.join(self.tmp.name, name)
        with open(path, 'w', encoding=encoding, newline='') as f:
            f.write(text)
        return path

    def profile(self, name, **extra):
        state = {'server': self.url, 'participant_id': ME.id, 'secret': SECRET_HEX, 'agent_token': AGENT_TOKEN,
                 'pubkey': ME.pub, 'network': NET, 'approvals': 'console',
                 'pins': {'tracker_nft_id': NFT, 'denomination': DENOM}, **extra}
        state = {k: v for k, v in state.items() if v is not None}
        path = os.path.join(self.valun_home, 'profiles', f'{name}.json')
        with open(path, 'w', encoding='utf-8', newline='\n') as f:
            json.dump(state, f)
        return path

    def open(self, name='default', token_file=None):
        return cockpit.open_cockpit(name, vc.FileStore(os.path.join(self.valun_home, 'profiles', f'{name}.json')), self.url,
                                    token_file)

    def serve(self, ck=None):
        self.said = []
        httpd = cockpit.CockpitServer(ck or self.open(), 0, say=self.said.append)
        threading.Thread(target=httpd.serve_forever, daemon=True).start()
        self.addCleanup(httpd.server_close)
        self.addCleanup(httpd.shutdown)
        return httpd

    def sign_in(self, httpd):
        status, headers, _ = call(httpd.server_port, 'GET', httpd.launch_url().split(httpd.host_header, 1)[1])
        self.assertEqual(status, 303)
        cookie = headers['Set-Cookie'].split(';', 1)[0]
        key = headers['Location'].split('#k=', 1)[1]
        return {'Cookie': cookie, 'X-Valun-Cockpit-Key': key}

    def post(self, httpd, session, path, body, **headers):
        sent = {**session, 'Content-Type': 'application/json', 'Origin': httpd.origin, 'X-Valun-Cockpit': '1', **headers}
        sent = {k: v for k, v in sent.items() if v is not None}
        status, _h, data = call(httpd.server_port, 'POST', path, sent, json.dumps(body).encode())
        return status, data

    def state(self, httpd, session):
        status, _h, data = call(httpd.server_port, 'GET', '/api/state', session)
        self.assertEqual(status, 200, data)
        return json.loads(data)

    def writes(self):
        return [(m, p, b) for m, p, _h, b in self.world.requests if m in ('POST', 'PUT')]

    def assert_no_secret(self, text):
        if isinstance(text, bytes):
            text = text.decode('utf-8', 'replace')
        for secret in (OWNER_TOKEN, AGENT_TOKEN, SECRET_HEX):
            self.assertNotIn(secret.lower(), text.lower())


class Refusals(Base):
    def test_it_listens_on_loopback_only_and_answers_only_its_own_host(self):
        httpd = self.serve()
        self.assertEqual(httpd.server_address[0], '127.0.0.1')
        session = self.sign_in(httpd)
        port = httpd.server_port
        for host in ('evil.com', f'evil.com:{port}', f'localhost:{port}', '127.0.0.1', f'127.0.0.1:{port + 1}', None):
            for path in ('/', '/api/state', '/cockpit.js'):
                with self.subTest(host=host, path=path):
                    status, _h, data = call(port, 'GET', path, session, host=host)
                    self.assertEqual(status, 403, data)
            status, data = self.post(httpd, session, f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'approve'}) \
                if host == f'127.0.0.1:{port + 1}' else (403, b'')
            self.assertEqual(status, 403 if host != f'127.0.0.1:{port + 1}' else 200)
        status, _h, _d = call(port, 'POST', f'/api/approvals/{NOTE_ID}/decide', {
            **session, 'Origin': 'http://evil.com', 'X-Valun-Cockpit': '1', 'Content-Type': 'application/json'},
            b'{"decision":"approve"}', host='evil.com')
        self.assertEqual(status, 403)
        self.assertEqual([p for _m, p, _b in self.writes()], [f'/pilot/v1/owner/approvals/{ACCEPT_ID}'])

    def test_a_taken_port_is_refused_and_cannot_be_shared(self):
        httpd = self.serve()
        with self.assertRaises(cockpit.CockpitError) as caught:
            cockpit.serve(self.open(), port=httpd.server_port, open_browser=False, say=lambda line: None)
        self.assertEqual(caught.exception.code, 'port_unavailable')
        if os.name == 'nt':                             # there SO_REUSEADDR alone would let another process take it
            with socket.socket() as s:
                s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
                self.assertRaises(OSError, s.bind, ('127.0.0.1', httpd.server_port))

    def test_a_rebound_name_cannot_spend_the_launch_link(self):
        httpd = self.serve()
        path = httpd.launch_url().split(httpd.host_header, 1)[1]
        self.assertEqual(call(httpd.server_port, 'GET', path, host='evil.com')[0], 403)
        self.sign_in(httpd)                                         # still unused

    def test_the_launch_link_works_once(self):
        httpd = self.serve()
        path = httpd.launch_url().split(httpd.host_header, 1)[1]
        self.assertEqual(call(httpd.server_port, 'GET', '/launch/' + 'x' * 43)[0], 403)
        status, headers, body = call(httpd.server_port, 'GET', path)
        self.assertEqual(status, 303)
        self.assertRegex(headers['Set-Cookie'], rf'^valun_cockpit_{httpd.server_port}=[A-Za-z0-9_-]{{43}}; Path=/; HttpOnly; SameSite=Strict$')
        self.assertRegex(headers['Location'], r'^/#k=[A-Za-z0-9_-]{43}$')
        self.assertEqual(body, b'')
        status, headers, _b = call(httpd.server_port, 'GET', path)
        self.assertEqual(status, 403)
        self.assertNotIn('Set-Cookie', headers)
        self.assertIsNone(httpd.launch_url())
        self.assertTrue(any('used launch link was opened again' in line for line in self.said))
        self.assertNotIn(httpd.session, ' '.join(self.said))

    def test_without_the_session_cookie_nothing_is_served(self):
        httpd = self.serve()
        session = self.sign_in(httpd)
        wrong = {'Cookie': f'valun_cockpit_{httpd.server_port}=nope', 'X-Valun-Cockpit-Key': session['X-Valun-Cockpit-Key']}
        for headers in ({}, wrong, {'Cookie': session['Cookie'].replace(str(httpd.server_port), '1')}):
            for path in ('/', '/cockpit.js', '/cockpit.css', '/api/state'):
                with self.subTest(headers=headers, path=path):
                    self.assertEqual(call(httpd.server_port, 'GET', path, headers)[0], 401)
            status, _d = self.post(httpd, headers, f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'approve'})
            self.assertEqual(status, 401)
        self.assertEqual(self.writes(), [])

    def test_the_cookie_alone_is_not_enough_for_the_api(self):
        """Cookies are not scoped to a port: another loopback server gets this one, never the page key."""
        httpd = self.serve()
        session = self.sign_in(httpd)
        cookie_only = {'Cookie': session['Cookie']}
        self.assertEqual(call(httpd.server_port, 'GET', '/', cookie_only)[0], 200)
        status, _h, data = call(httpd.server_port, 'GET', '/api/state', cookie_only)
        self.assertEqual((status, json.loads(data)['error']), (403, 'no_page_key'))
        status, data = self.post(httpd, cookie_only, f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'approve'})
        self.assertEqual(status, 403)
        status, data = self.post(httpd, {**cookie_only, 'X-Valun-Cockpit-Key': 'guess'}, '/api/mandate', {'action': 'pause'})
        self.assertEqual(status, 403)
        self.assertEqual(self.writes(), [])

    def test_a_write_needs_this_origin_and_the_custom_header(self):
        httpd = self.serve()
        session = self.sign_in(httpd)
        port = httpd.server_port
        bad = [{'X-Valun-Cockpit': None}, {'X-Valun-Cockpit': '0'}, {'Origin': None}, {'Origin': 'null'},
               {'Origin': 'http://evil.com'}, {'Origin': f'http://127.0.0.1:{port + 1}'}, {'Origin': f'https://127.0.0.1:{port}'},
               {'Origin': f'http://localhost:{port}'}, {'Sec-Fetch-Site': 'cross-site'}, {'Sec-Fetch-Site': 'same-site'}]
        for headers in bad:
            for path, body in ((f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'approve'}), ('/api/mandate', {'action': 'pause'})):
                with self.subTest(headers=headers, path=path):
                    status, data = self.post(httpd, session, path, body, **headers)
                    self.assertEqual(status, 403, data)
        self.assertEqual(self.writes(), [])

    def test_other_methods_bodies_and_paths_are_refused_without_cors(self):
        httpd = self.serve()
        session = self.sign_in(httpd)
        port = httpd.server_port
        status, headers, _d = call(port, 'OPTIONS', '/api/mandate', {'Origin': 'http://evil.com',
                                                                    'Access-Control-Request-Method': 'POST'})
        self.assertEqual(status, 403)
        self.assertFalse([k for k in headers if k.lower().startswith('access-control')])
        for method in ('PUT', 'DELETE', 'PATCH', 'HEAD'):
            self.assertEqual(call(port, method, '/api/state', session)[0], 405, method)
        self.assertEqual(call(port, 'GET', f'/api/approvals/{ACCEPT_ID}/decide', session)[0], 404)
        self.assertEqual(call(port, 'GET', '//evil.com/api/state', session)[0], 404)
        self.assertEqual(call(port, 'GET', '/../cockpit.py', session)[0], 404)
        self.assertEqual(call(port, 'GET', '/api/state?x=1', session)[0], 200)
        base = {**session, 'Origin': httpd.origin, 'X-Valun-Cockpit': '1'}
        self.assertEqual(call(port, 'POST', '/api/mandate', {**base, 'Content-Type': 'text/plain'}, b'{"action":"pause"}')[0], 415)
        self.assertEqual(self.post(httpd, session, '/api/mandate', {'action': 'pause', 'may_issue_credit': True})[0], 400)
        self.assertEqual(self.post(httpd, session, '/api/mandate', {'action': 'freeze'})[0], 400)
        self.assertEqual(self.post(httpd, session, f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'maybe'})[0], 400)
        self.assertEqual(self.post(httpd, session, f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'reject', 'note': 'x' * 301})[0], 400)
        self.assertEqual(self.post(httpd, session, '/api/approvals/va_x/decide', {'decision': 'approve'})[0], 404)
        self.assertEqual(call(port, 'POST', '/api/mandate', {**base, 'Content-Type': 'application/json'},
                              b'{"action":"pause"' + b' ' * cockpit.MAX_BODY + b'}')[0], 413)
        self.assertEqual(self.writes(), [])

    def test_the_page_is_strict_csp_with_nothing_inline(self):
        httpd = self.serve()
        session = self.sign_in(httpd)
        for path in ('/', '/cockpit.js', '/cockpit.css', '/api/state', '/nope'):
            status, headers, _d = call(httpd.server_port, 'GET', path, session)
            csp = headers['Content-Security-Policy']
            self.assertIn("default-src 'self'", csp, path)
            self.assertNotIn('unsafe', csp)
            self.assertIn("frame-ancestors 'none'", csp)
            self.assertEqual((headers['X-Content-Type-Options'], headers['Referrer-Policy'], headers['Cache-Control']),
                             ('nosniff', 'no-referrer', 'no-store'))
        html = cockpit_page.HTML
        self.assertNotRegex(html, r'<script(?![^>]*\bsrc=)')
        self.assertNotRegex(html, r'<style|\sstyle=|\son[a-z]+=')
        for banned in ('innerHTML', 'outerHTML', 'insertAdjacentHTML', 'document.write', 'eval(', 'new Function', "setAttribute('style'"):
            self.assertNotIn(banned, cockpit_page.JS)
        for asset, (data, _type) in cockpit_page.ASSETS.items():
            self.assertNotIn(b'\r', data, asset)
            if asset != '/favicon.svg':
                self.assertNotIn(b'http://', data.replace(b'http://www.w3.org/2000/svg', b''), asset)   # no outside resource


class SecretsStayHere(Base):
    def test_nothing_served_or_said_holds_a_secret(self):
        httpd = self.serve()
        session = self.sign_in(httpd)
        seen = []
        for path in ('/', '/cockpit.js', '/cockpit.css', '/favicon.svg', '/api/state', '/nope'):
            status, headers, data = call(httpd.server_port, 'GET', path, session)
            seen += [data, json.dumps(headers)]
        state = json.loads(seen[8])
        self.assertIn('[redacted]', state['participant']['display_name'])       # the hostile echo was scrubbed
        self.assertIn('[redacted]', json.dumps(state['approvals']))
        self.assertNotIn(httpd.session, seen[8].decode())
        self.assertNotIn(httpd.page_key, seen[8].decode())
        seen.append(self.post(httpd, session, f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'approve'})[1])
        seen.append(self.post(httpd, session, f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'approve'})[1])    # 409
        seen.append(self.post(httpd, session, '/api/mandate', {'action': 'pause'})[1])
        self.world.fail_owner = True
        status, _h, data = call(httpd.server_port, 'GET', '/api/state', session)
        self.assertEqual(status, 500)
        self.assertIn('[redacted]', json.loads(data)['message'])
        seen.append(data)
        for item in seen + self.said:
            self.assert_no_secret(item)

    def profile_bytes(self):
        with open(os.path.join(self.valun_home, 'profiles', 'default.json'), 'rb') as f:
            return f.read()

    def test_the_owner_token_goes_only_as_a_bearer_and_the_agent_token_not_at_all(self):
        before = self.profile_bytes()
        httpd = self.serve()
        session = self.sign_in(httpd)
        self.state(httpd, session)
        self.post(httpd, session, f'/api/approvals/{NOTE_ID}/decide', {'decision': 'reject'})
        self.assertTrue(self.world.requests)
        for method, path, headers, body in self.world.requests:
            self.assertNotIn(OWNER_TOKEN, path + json.dumps(body))
            self.assertNotIn(AGENT_TOKEN, json.dumps(headers) + path + json.dumps(body))
            self.assertNotIn(SECRET_HEX, json.dumps(headers) + path + json.dumps(body))
            self.assertNotIn('X-Valun-Features', headers)       # the cockpit declares no consent role for the agent
            if path.startswith(('/pilot/v1/info', '/pilot/v1/ledger', '/pilot/v1/participants/')):
                self.assertNotIn('Authorization', headers, path)
        self.assertEqual(self.profile_bytes(), before)

    def test_a_file_that_is_not_an_owner_token_is_never_sent(self):
        for text in ('hunter2-not-a-token', AGENT_TOKEN, f'{OWNER_TOKEN}\nsecond line', ''):
            path = self.write('other.txt', text)
            with self.assertRaises(cockpit.CockpitError) as caught:
                self.open(token_file=path)
            self.assertEqual(caught.exception.code, 'not_an_owner_token')
            self.assertNotIn(text or 'zzz', str(caught.exception))
        self.assertFalse([h for _m, _p, h, _b in self.world.requests if 'Authorization' in h])

    def test_another_participants_token_is_refused(self):
        path = self.write('other.txt', OTHER_OWNER)
        with self.assertRaises(cockpit.CockpitError) as caught:
            self.open(token_file=path)
        self.assertEqual(caught.exception.code, 'not_owner')
        self.profile('default', owner_token_file=path)                  # found by itself: read-only, saying why
        ck = self.open()
        self.assertEqual(ck.mode, 'read_only')
        self.assertIn("not the owner token of this profile's participant", ck.read_only_reason)

    def test_windows_written_token_files_are_read(self):
        for encoding in ('utf-8-sig', 'utf-16'):
            self.assertEqual(cockpit.read_owner_token(self.write('w.txt', OWNER_TOKEN + '\r\n', encoding)), OWNER_TOKEN)


class StateAndDecisions(Base):
    def test_each_waiting_item_with_its_amounts_and_checks(self):
        httpd = self.serve()
        state = self.state(httpd, self.sign_in(httpd))
        self.assertEqual((state['mode'], state['notice'], state['health']['invalid'], state['health']['pending']),
                         ('owner', None, 0, 3))
        cards = {c['id']: c for c in state['approvals']}
        for c in cards.values():
            self.assertEqual(c['verification']['status'], 'verified', c['verification']['checks'])
        accept = cards[ACCEPT_ID]['accounting']
        self.assertEqual((accept['face'], accept['discount'], accept['covered'], accept['uncovered'], accept['settlement_mode'],
                          accept['backing_level']), (3_000_000, 0, 970_000, 2_030_000, 'note', 'promise_only'))
        loop = accept['loop_fit']
        self.assertEqual((loop['state'], loop['members'], loop['clearable'], loop['path']),
                         ('closes', 3, 50_000, [ME.handle, CAROL.handle, ISSUER.handle, ME.handle]))
        guarantee = cards[GUARANTEE_ID]
        self.assertEqual((guarantee['accounting']['face'], guarantee['accounting']['covered'], guarantee['accounting']['uncovered'],
                          guarantee['accounting']['backing_level'], guarantee['accounting']['settlement_mode']),
                         (5_000_000, 0, 5_000_000, 'promise_only', 'guarantee'))
        self.assertEqual(guarantee['title'], f'Guarantee of what {BOB.handle} owes {CAROL.handle}')
        self.assertEqual(cards[NOTE_ID]['delivery']['content'], 'the translated text, twelve lines')
        self.assertEqual(state['capacity'], {'used': 3_030_000, 'cap': 50_000_000, 'owed': 30_000, 'agreed_unpaid': 0,
                                             'guarantee_caps': 0})
        self.assertEqual(state['mandate']['accept_notes_from'], [ISSUER.handle])

    def test_guarantee_memos_carry_the_scope_caveat_in_card_json(self):
        ck = self.open()
        expected = ("Free-text backer memo (signed as written); enforced scope is creditor-bound: covers "
                    f"{BOB.handle}'s direct tracker debt to {CAROL.handle} (not a specific note) "
                    "and does not follow transferred notes.")
        for scope, supplied, note, want in ((None, None, 'a memo', expected),
                                             ('creditor', 'server caveat', 'a memo', 'server caveat'),
                                             ('current_holder_of_deal', None, 'a memo', None),
                                             ('current_holder_of_deal', 'portable caveat', 'a memo', 'portable caveat'),
                                             ('creditor', None, '', None)):
            with self.subTest(scope=scope, supplied=supplied, note=note):
                a = guarantee_approval(note=note, **({'scope': scope} if scope else {}))
                if supplied:
                    a['guarantee']['note_scope_caveat'] = supplied
                self.world.approvals = [a]
                state = ck.state()
                card, = state['approvals']
                self.assertEqual(card['offer']['note'], note)
                if want:
                    self.assertEqual(card['offer']['note_scope_caveat'], want)
                else:
                    self.assertNotIn('note_scope_caveat', card['offer'])

    @unittest.skipUnless(shutil.which('node'), 'Node is needed to run the rendered page')
    def test_guarantee_caveats_render_immediately_beside_the_memo(self):
        ck = self.open()
        for scope, supplied in (('creditor', None), ('creditor', 'Provided creditor caveat'),
                                ('current_holder_of_deal', None), ('current_holder_of_deal', 'Provided portable caveat')):
            with self.subTest(scope=scope, supplied=supplied):
                a = guarantee_approval(note='Memo <b>is plain text</b>', scope=scope)
                if supplied:
                    a['guarantee']['note_scope_caveat'] = supplied
                self.world.approvals = [a]
                state = ck.state()
                offer = state['approvals'][0]['offer']
                rendered = rendered_cards(state)[GUARANTEE_ID]
                self.assertIn(offer['note'], rendered['text'])
                self.assertEqual(rendered['caveats'], [{'text': offer['note_scope_caveat'], 'previous': offer['note']}]
                                 if offer.get('note_scope_caveat') else [])

    def test_offered_receipt_keeps_private_origin_status_and_can_be_approved(self):
        self.world.approvals = [offered_note_approval()]
        self.world.receipt = copy.deepcopy(VECTORS['receipts']['holder_with_transfer'])
        self.world.receipt['origin']['agreement'] = None
        httpd = self.serve()
        session = self.sign_in(httpd)
        card, = self.state(httpd, session)['approvals']
        receipt, = card['offered_receipts']
        self.assertEqual((receipt['status'], receipt['missing'], receipt['failed'], receipt['errors']),
                         ('incomplete', ['origin.agreement'], [], []))
        self.assertIs(receipt['origin_agreement_private'], True)
        self.assertGreater(receipt['checks_passed'], 0)
        self.assertEqual(card['verification']['status'], 'verified')
        status, data = self.post(httpd, session, f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'approve'})
        self.assertEqual((status, json.loads(data)['state']), (200, 'approved'))

    def test_a_private_origin_never_hides_a_forged_transfer_or_allows_approval(self):
        self.world.approvals = [offered_note_approval()]
        self.world.receipt = copy.deepcopy(VECTORS['receipts']['holder_with_transfer'])
        self.world.receipt['origin']['agreement'] = None
        self.world.receipt['transfer_chain'][0]['amount'] += 1
        httpd = self.serve()
        session = self.sign_in(httpd)
        card, = self.state(httpd, session)['approvals']
        receipt, = card['offered_receipts']
        self.assertEqual((receipt['status'], card['verification']['status']), ('invalid', 'invalid'))
        self.assertNotIn('origin_agreement_private', receipt)
        self.assertTrue(receipt['failed'])
        status, data = self.post(httpd, session, f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'approve'})
        self.assertEqual((status, json.loads(data)['error']), (409, 'verification_failed'))
        self.assertEqual(self.writes(), [])

    @unittest.skipUnless(shutil.which('node'), 'Node is needed to run the rendered page')
    def test_private_receipt_explanation_and_invalid_approve_button_render(self):
        self.world.approvals = [offered_note_approval()]
        self.world.receipt = copy.deepcopy(VECTORS['receipts']['holder_with_transfer'])
        self.world.receipt['origin']['agreement'] = None
        private_line = ('All note & transfer signatures verified on this machine '
                        '(origin deal’s agreement terms kept private by its parties).')
        rendered = rendered_cards(self.open().state())[ACCEPT_ID]
        self.assertIn(private_line, rendered['receipts'][0])
        self.assertNotIn('Proof incomplete', rendered['receipts'][0])
        self.assertFalse(rendered['approve_disabled'])
        self.world.receipt['origin']['issuance'] = None
        rendered = rendered_cards(self.open().state())[ACCEPT_ID]
        self.assertIn('Proof incomplete', rendered['receipts'][0])
        self.assertNotIn(private_line, rendered['receipts'][0])
        self.world.receipt = copy.deepcopy(VECTORS['receipts']['holder_with_transfer'])
        self.world.receipt['origin']['agreement'] = None
        self.world.receipt['transfer_chain'][0]['amount'] += 1
        rendered = rendered_cards(self.open().state())[ACCEPT_ID]
        self.assertIn('Does not verify', rendered['receipts'][0])
        self.assertNotIn(private_line, rendered['receipts'][0])
        self.assertTrue(rendered['approve_disabled'])

    def test_held_notes_carry_receipts_verified_on_this_machine(self):
        httpd = self.serve()
        session = self.sign_in(httpd)
        held, = self.state(httpd, session)['notes']['held']
        self.assertEqual((held['amount'], held['status'], held['verification']['status']), (100_000, 'verified', 'verified'))
        receipt, = held['receipts']
        self.assertEqual((receipt['status'], receipt['origin_deal_id'], receipt['covered_units']), ('verified', HELD_DEAL, 60_000))
        self.assertGreaterEqual(receipt['checks_passed'], 8)
        debt, = self.state(httpd, session)['notes']['debts']
        self.assertEqual((debt['amount'], debt['status']), (30_000, 'verified'))

    def test_held_private_origin_keeps_its_incomplete_status(self):
        self.world.receipt['origin']['agreement'] = None
        held, = self.open().state()['notes']['held']
        receipt, = held['receipts']
        self.assertEqual((held['status'], receipt['status'], held['verification']['status']),
                         ('incomplete', 'incomplete', 'verified'))
        self.assertEqual(receipt['missing'], ['origin.agreement'])
        self.assertIs(receipt['origin_agreement_private'], True)

    def test_a_forged_receipt_or_note_state_is_called_out(self):
        self.world.receipt['origin']['issuance']['total'] += 1                      # the issuer did not sign that
        self.world.edges['incoming'][0]['total'] = 900_000
        self.world.edges['outgoing'][0]['signature'] = CAROL.note(CAROL, 30_000, 1)
        httpd = self.serve()
        state = self.state(httpd, self.sign_in(httpd))
        held, debt = state['notes']['held'][0], state['notes']['debts'][0]
        self.assertEqual((held['status'], held['receipts'][0]['status'], debt['status']), ('invalid', 'invalid', 'invalid'))
        self.assertIn('origin.issuance.signature', held['receipts'][0]['failed'])
        self.assertFalse(state['health']['ok'])

    def test_approve_and_reject_go_to_the_owner_route_once(self):
        httpd = self.serve()
        session = self.sign_in(httpd)
        accept = next(c for c in self.state(httpd, session)['approvals'] if c['id'] == ACCEPT_ID)
        status, data = self.post(httpd, session, f'/api/approvals/{ACCEPT_ID}/decide',
                                 {'decision': 'approve', 'note': ' fine ', 'seen': accept['terms_hash']})
        self.assertEqual(status, 200, data)
        self.assertEqual(json.loads(data), {'ok': True, 'id': ACCEPT_ID, 'decision': 'approve', 'kind': 'accept',
                                            'deal_id': 'vd_' + '1' * 16, 'state': 'approved'})
        status, data = self.post(httpd, session, f'/api/approvals/{NOTE_ID}/decide', {'decision': 'reject'})
        self.assertEqual((status, json.loads(data)['state']), (200, 'rejected'))
        status, data = self.post(httpd, session, f'/api/approvals/{NOTE_ID}/decide', {'decision': 'approve'})
        self.assertEqual((status, json.loads(data)['error']), (409, 'not_pending'))
        status, data = self.post(httpd, session, '/api/approvals/va_000000000000/decide', {'decision': 'approve'})
        self.assertEqual(status, 404)
        self.assertEqual(self.writes(), [('POST', f'/pilot/v1/owner/approvals/{ACCEPT_ID}', {'decision': 'approve', 'note': 'fine'}),
                                         ('POST', f'/pilot/v1/owner/approvals/{NOTE_ID}', {'decision': 'reject', 'note': ''})])
        self.assertTrue(all(h['Authorization'] == f'Bearer {OWNER_TOKEN}' for m, _p, h, _b in self.world.requests if m == 'POST'))
        self.assertIn(f'Approved {ACCEPT_ID} (accept, deal vd_{"1" * 16}).', self.said)

    def test_a_changed_or_unverifiable_item_is_not_approved(self):
        a = self.world.approvals[0]                                 # the server raises the price after the agent signed
        terms = a['subject']['terms']
        terms['price']['amount'] = 9_000_000
        a['terms_hash'] = a['subject']['terms_hash'] = vc.terms_hash(terms)
        httpd = self.serve()
        session = self.sign_in(httpd)
        card = next(c for c in self.state(httpd, session)['approvals'] if c['id'] == ACCEPT_ID)
        self.assertEqual(card['verification']['status'], 'invalid')
        status, data = self.post(httpd, session, f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'approve'})
        self.assertEqual((status, json.loads(data)['error']), (409, 'verification_failed'))
        status, data = self.post(httpd, session, f'/api/approvals/{NOTE_ID}/decide', {'decision': 'approve', 'seen': 'ff' * 32})
        self.assertEqual((status, json.loads(data)['error']), (409, 'changed'))
        self.assertEqual(self.writes(), [])
        status, data = self.post(httpd, session, f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'reject'})
        self.assertEqual(status, 200, data)

    def test_pause_and_resume_issuance(self):
        httpd = self.serve()
        session = self.sign_in(httpd)
        self.assertEqual(self.post(httpd, session, '/api/mandate', {'action': 'pause'})[0], 200)
        self.assertTrue(self.state(httpd, session)['pause']['issuance_paused'])
        self.assertEqual(self.post(httpd, session, '/api/mandate', {'action': 'pause'})[0], 200)   # twice keeps the memory
        status, data = self.post(httpd, session, '/api/mandate', {'action': 'resume'})
        self.assertEqual((status, json.loads(data)['may_issue_credit'], json.loads(data)['review_deliveries']), (200, True, False))
        self.assertEqual([b for m, _p, b in self.writes() if m == 'PUT'], [
            {'may_issue_credit': False, 'review_deliveries': True}, {'may_issue_credit': False, 'review_deliveries': True},
            {'may_issue_credit': True, 'review_deliveries': False}])

    def test_read_only_without_an_owner_token(self):
        self.profile('default', owner_token_file=None)
        httpd = self.serve()
        session = self.sign_in(httpd)
        state = self.state(httpd, session)
        self.assertEqual((state['mode'], state['notice']), ('read_only', 'Read-only mode: pass --owner-token-file to approve/reject'))
        self.assertIn('there is no', state['read_only_reason'])
        cards = {c['id']: c for c in state['approvals']}
        for aid in (ACCEPT_ID, NOTE_ID):
            self.assertEqual(cards[aid]['verification']['status'], 'verified', cards[aid]['verification'])
        self.assertEqual(cards[GUARANTEE_ID]['verification']['status'], 'unavailable')      # the inbox shows no signature
        for path, body in ((f'/api/approvals/{ACCEPT_ID}/decide', {'decision': 'approve'}), ('/api/mandate', {'action': 'pause'})):
            status, data = self.post(httpd, session, path, body)
            self.assertEqual((status, json.loads(data)['error']), (403, 'read_only'))
        self.assertEqual(self.writes(), [])
        self.assertFalse([p for _m, p, _h, _b in self.world.requests if p.startswith('/pilot/v1/owner')])
        self.assert_no_secret(json.dumps(state))


class CommandLine(Base):
    def run_cli(self, *argv):
        out, err = io.StringIO(), io.StringIO()
        with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
            code = cli.main(list(argv))
        self.assert_no_secret(out.getvalue() + err.getvalue())
        return code, out.getvalue(), err.getvalue()

    def test_once_json_is_the_state_and_exits_by_its_health(self):
        code, out, _err = self.run_cli('cockpit', '--once-json')
        state = json.loads(out)
        self.assertEqual((code, state['ok'], state['mode'], state['profile']), (0, True, 'owner', 'default'))
        self.assertEqual(state['health'], {'pending': 3, 'invalid': 0, 'caution': 0, 'unavailable': 0, 'ok': True})
        self.world.edges['incoming'][0]['total'] += 1
        code, out, _err = self.run_cli('--profile', 'default', 'cockpit', '--once-json')
        self.assertEqual((code, json.loads(out)['health']['invalid']), (2, 1))
        self.world.fail_owner = True
        code, out, _err = self.run_cli('cockpit', '--profile', 'default', '--once-json')
        self.assertEqual((code, json.loads(out)['ok'], json.loads(out)['error']), (1, False, 'boom'))
        self.assertEqual(self.writes(), [])

    def test_once_json_keeps_receipt_privacy_and_guarantee_scope_context(self):
        self.world.approvals = [offered_note_approval(), guarantee_approval(note='A signed memo')]
        self.world.receipt = copy.deepcopy(VECTORS['receipts']['holder_with_transfer'])
        self.world.receipt['origin']['agreement'] = None
        # This receipt is Carol's offered note; this scenario has no notes already held by me.
        with mock.patch.object(self.world, 'position', return_value={'owes': 0, 'claims': [], 'debts': []}):
            code, out, _err = self.run_cli('cockpit', '--once-json')
        self.assertEqual(code, 0)
        cards = {card['id']: card for card in json.loads(out)['approvals']}
        receipt, = cards[ACCEPT_ID]['offered_receipts']
        self.assertEqual((receipt['status'], receipt['missing'], receipt['failed']),
                         ('incomplete', ['origin.agreement'], []))
        self.assertIs(receipt['origin_agreement_private'], True)
        self.assertEqual(cards[GUARANTEE_ID]['offer']['note'], 'A signed memo')
        self.assertIn("enforced scope is creditor-bound", cards[GUARANTEE_ID]['offer']['note_scope_caveat'])
        self.assertEqual(self.writes(), [])

    def test_the_token_file_join_would_write_is_found_by_handle(self):
        self.profile('default', owner_token_file=None)
        default = os.path.join(self.home, f'valun-owner-token-{ME.handle}.txt')
        with open(default, 'w', encoding='utf-8') as f:
            f.write(OWNER_TOKEN + '\n')
        code, out, _err = self.run_cli('cockpit', '--once-json')
        self.assertEqual((code, json.loads(out)['mode']), (0, 'owner'))
        # another participant's profile records that file (same handle, another server say): it is not read
        self.profile('other', participant_id=BOB.id, owner_token_file=default, server='https://elsewhere.example')
        code, out, _err = self.run_cli('cockpit', '--profile', 'default', '--once-json')
        state = json.loads(out)
        self.assertEqual((state['mode'], "profile 'other'" in state['read_only_reason']), ('read_only', True))

    def test_an_explicit_token_file_that_cannot_be_used_stops_it(self):
        code, out, _err = self.run_cli('cockpit', '--owner-token-file', os.path.join(self.tmp.name, 'missing'), '--once-json')
        self.assertEqual((code, json.loads(out)['error']), (1, 'token_unreadable'))

    def test_which_profile(self):
        self.assertEqual(cockpit.resolve_profile(), ('default', None))
        self.profile('work', owner_token_file=os.path.join(self.home, 'valun-owner-token-alice.txt'))
        name, said = cockpit.resolve_profile()
        self.assertEqual(name, 'default')
        self.assertIn('work', said)
        self.assertEqual(cockpit.resolve_profile('alice')[0], 'work')           # by handle
        self.assertEqual(cockpit.resolve_profile('work'), ('work', None))
        os.remove(os.path.join(self.valun_home, 'profiles', 'default.json'))
        self.assertEqual(cockpit.resolve_profile()[0], 'work')
        self.profile('play')
        with self.assertRaises(cockpit.CockpitError) as caught:
            cockpit.resolve_profile()
        self.assertEqual(caught.exception.code, 'choose_profile')
        code, out, _err = self.run_cli('cockpit', '--once-json')
        self.assertEqual((code, json.loads(out)['error']), (1, 'choose_profile'))
        code, out, _err = self.run_cli('cockpit', '--profile', 'nobody', '--once-json')
        self.assertEqual((code, json.loads(out)['error']), (1, 'not_joined'))

    def test_serving_prints_the_link_and_never_a_secret(self):
        opened = []

        def stop(server):
            raise KeyboardInterrupt
        with mock.patch.object(cockpit.CockpitServer, 'serve_forever', stop), \
                mock.patch.object(cockpit.webbrowser, 'open', lambda url: opened.append(url) or True):
            code, out, _err = self.run_cli('cockpit', '--no-open')
            self.assertEqual((code, opened), (0, []))
            self.assertRegex(out, r'http://127\.0\.0\.1:\d+/launch/[A-Za-z0-9_-]{43}\n')
            self.assertIn(self.token_file, out)
            self.assertIn('Cockpit stopped.', out)
            with mock.patch.object(cli, '_no_browser', lambda: None):
                code, out, _err = self.run_cli('cockpit')
            self.assertEqual(len(opened), 1)
            self.assertIn(opened[0], out)


class Checks(unittest.TestCase):
    """verify_approval, the amounts and check_receipt, with no server."""

    def check(self, a, subject=None):
        return cockpit.verify_approval(a, subject or a['subject'], a.get('guarantee'), FACTS)

    def failed(self, result):
        return sorted(c['check'] for c in result['checks'] if c['ok'] is False and c['severity'] == 'fail')

    def test_each_kind_verifies_and_each_edit_is_caught(self):
        for build in (accept_approval, note_approval, guarantee_approval, transfer_approval):
            a = build()
            r = self.check(a)
            self.assertEqual(r['status'], 'verified', (a['kind'], r['checks']))
        a = note_approval()
        a['subject']['credit_note']['total'] += 1_000_000            # a note for more than the price
        self.assertEqual(self.failed(self.check(a)), ['note_amount', 'note_signature'])
        a = note_approval()
        a['subject']['delivery']['content'] = 'something else'
        self.assertEqual(self.failed(self.check(a)), ['delivery_hash'])
        a = transfer_approval()
        a['subject']['transfer']['amount'] = 400_000
        self.assertEqual(self.failed(self.check(a)), ['amount', 'quote', 'your_signature'])
        a = transfer_approval()
        a['subject']['transfer']['payee'] = BOB.ref()
        self.assertIn('payee', self.failed(self.check(a)))
        a = accept_approval()
        a['subject']['signature'] = CAROL.sign(vc.statement('accept', a['terms_hash']))
        self.assertEqual(self.failed(self.check(a)), ['your_signature'])
        a = accept_approval()
        del a['subject']['signature']
        self.assertEqual(self.check(a)['status'], 'unavailable')
        a = guarantee_approval()
        a['guarantee']['offer']['signature'] = BOB.sign(vc.statement('guarantee-offer', a['terms_hash']))
        self.assertEqual(self.failed(self.check(a)), ['your_signature'])
        self.assertEqual(cockpit.verify_approval({'kind': 'new_kind'}, {'terms': {}}, None, FACTS)['status'], 'unavailable')
        self.assertEqual(cockpit.verify_approval(accept_approval(), {'terms': {'price': 1.5}}, None, FACTS)['status'], 'invalid')

    def test_a_server_cannot_pass_off_a_larger_note(self):
        """The agent signed a note 9000000 above the pair's 30000; the server says the prior was 7030000, so the
        amount it shows adds up to the price. The acknowledgment and the client's record say otherwise."""
        edges = {'outgoing': [{'issuer_pubkey': ME.pub, 'recipient_pubkey': CAROL.pub, 'total': 30_000,
                               'timestamp': DEBT_TS, 'signature': ME.note(CAROL, 30_000, DEBT_TS)}]}
        honest = note_approval()
        r = cockpit.verify_approval(honest, honest['subject'], None, {**FACTS, 'attempts': {}}, edges=edges)
        self.assertEqual(r['status'], 'verified', r['checks'])
        a = note_approval()
        a['subject']['credit_note'].update(total=9_030_000, prior_total=7_030_000, signature=ME.note(CAROL, 9_030_000, NOTE_TS))
        r = cockpit.verify_approval(a, a['subject'], None, {**FACTS, 'attempts': {}}, edges=edges)
        self.assertEqual((r['status'], self.failed(r)), ('invalid', ['prior_acknowledgment']), r['checks'])
        recorded = {a['deal_id']: [{'edge': PAIR, 'total': 9_030_000, 'timestamp': NOTE_TS, 'prior': 30_000,
                                    'prior_timestamp': DEBT_TS}]}
        r = cockpit.verify_approval(a, a['subject'], None, {**FACTS, 'attempts': recorded})
        self.assertEqual((r['status'], self.failed(r)), ('invalid', ['prior_acknowledgment', 'prior_as_you_signed']))
        a = note_approval()
        del a['subject']['credit_note']['prior_signature']              # a bound note shown without it
        r = cockpit.verify_approval(a, a['subject'], None, {**FACTS, 'attempts': {}}, edges=edges)
        self.assertEqual(r['status'], 'unavailable')

    def test_what_is_missing_is_not_checked_rather_than_forged(self):
        for edit in (lambda s: s.pop('credit_note'), lambda s: s.pop('delivery'), lambda s: s.pop('signature')):
            a = note_approval()
            edit(a['subject'])
            r = self.check(a)
            self.assertEqual((r['status'], self.failed(r)), ('unavailable', []), r['checks'])
        a = transfer_approval()
        del a['subject']['transfer']
        self.assertEqual(self.check(a)['status'], 'unavailable')

    def test_anything_shaped_like_a_token_is_scrubbed_held_here_or_not(self):
        stranger = 'vpo_' + 'q' * 43
        out = cockpit.redact({'a': f'x {stranger} y', stranger: [f'{OTHER_OWNER}', 'vpe_' + '0f' * 12, ME.id]}, set())
        self.assertEqual(out, {'a': 'x [redacted] y', '[redacted]': ['[redacted]', '[redacted]', ME.id]})

    def test_the_propose_and_confirm_offer_signature(self):
        t = deal_terms('vd_' + '6' * 16, CAROL, ME, ME, 2_000_000, 'review')
        h = vc.terms_hash(t)
        for kind in ('propose', 'confirm_offer'):
            a = approval('va_' + '6' * 12, kind, t['deal_id'], h, {'terms': t, 'terms_hash': h,
                                                                    'signature': ME.sign(vc.statement('propose', h))})
            self.assertEqual(self.check(a)['status'], 'verified')

    def test_a_note_your_records_disagree_with_is_a_caution(self):
        a = note_approval()
        facts = {**FACTS, 'issued': {f'{ME.pub}>{CAROL.pub}': 25_000}}
        r = cockpit.verify_approval(a, a['subject'], None, facts, ledger=[])
        self.assertEqual(r['status'], 'caution', r['checks'])
        self.assertEqual(sorted(c['check'] for c in r['checks'] if c['ok'] is False), ['prior_in_records', 'prior_on_tracker'])

    def test_receipts_are_checked_offline_and_bound_to_the_holder_and_deal(self):
        receipt = VECTORS['receipts']['creditor_portable']
        with mock.patch('socket.socket', side_effect=AssertionError('no network')):
            good = cockpit.check_receipt(receipt, HELD_DEAL, ME.id, FACTS)
            self.assertEqual((good['status'], good['covered_units'], good['failed']), ('verified', 60_000, []))
            self.assertEqual(cockpit.check_receipt(receipt, 'vd_' + '0' * 16, ME.id, FACTS)['status'], 'invalid')
            self.assertEqual(cockpit.check_receipt(receipt, HELD_DEAL, CAROL.id, FACTS)['status'], 'invalid')
            other = {**FACTS, 'tracker': {**FACTS['tracker'], 'tracker_nft_id': 'b2' * 32}}
            self.assertEqual(cockpit.check_receipt(receipt, HELD_DEAL, ME.id, other)['status'], 'invalid')
            self.assertEqual(cockpit.check_receipt({}, HELD_DEAL, ME.id, FACTS)['status'], 'invalid')

    def test_private_origin_flag_requires_every_other_receipt_check_to_pass(self):
        private = copy.deepcopy(VECTORS['receipts']['holder_with_transfer'])
        private['origin']['agreement'] = None
        for name, change, status in (
                ('only the agreement is private', lambda r: None, 'incomplete'),
                ('issuance missing', lambda r: r['origin'].update(issuance=None), 'incomplete'),
                ('old issuance without tracker or unit', lambda r: (
                    r['origin']['issuance'].pop('tracker_nft_id'), r['origin']['issuance'].pop('denomination')), 'incomplete'),
                ('old issuance without tracker', lambda r: r['origin']['issuance'].pop('tracker_nft_id'), 'invalid'),
                ('forged issuance', lambda r: r['origin']['issuance'].update(total=1), 'invalid'),
                ('missing transfer signature', lambda r: r['transfer_chain'][0].pop('issuer_to_signature'), 'incomplete')):
            with self.subTest(name=name):
                receipt = copy.deepcopy(private)
                change(receipt)
                checked = cockpit.check_receipt(receipt, HELD_DEAL, CAROL.id, FACTS)
                self.assertEqual(checked['status'], status, checked)
                self.assertEqual(checked.get('origin_agreement_private', False), name == 'only the agreement is private')
        good = cockpit.check_receipt(VECTORS['receipts']['holder_with_transfer'], HELD_DEAL, CAROL.id, FACTS)
        self.assertEqual(good['status'], 'verified')
        self.assertNotIn('origin_agreement_private', good)
        wrong_holder = cockpit.check_receipt(private, HELD_DEAL, BOB.id, FACTS)
        self.assertEqual(wrong_holder['status'], 'invalid')
        self.assertNotIn('origin_agreement_private', wrong_holder)

    def test_coverage_counts_only_room_left_on_active_guarantees(self):
        def g(**k):
            return {'state': 'active', 'issuer': {'id': 'p'}, 'creditor': {'id': 'c'}, 'remaining_cap': 100,
                    'issuer_owes_creditor': 0, **k}
        self.assertEqual(cockpit.coverage('p', 'c', 'vd_x', 300, [g(), g(state='offered'), g(issuer_owes_creditor=40)])[:3],
                         (160, 140, 'promise_only'))
        self.assertEqual(cockpit.coverage('p', 'c', 'vd_x', 50, [g(deals=['vd_y'])])[:3], (0, 50, 'none'))
        self.assertEqual(cockpit.coverage('p', 'c', 'vd_x', 50, [g(deals=['vd_x'], terms={'backing_level': 'shared_reserve'})])[:3],
                         (50, 0, 'shared_reserve'))
        self.assertEqual(cockpit.coverage('p', 'c', 'vd_x', 50, [g(issuer_owes_creditor=None)])[0], 0)
        self.assertIsNone(cockpit.coverage('p', 'c', 'vd_x', 50, None)[0])

    def test_loop_fit(self):
        def row(a, b, n):
            return {'issuer': a, 'recipient': b, 'outstanding': n}
        names = {'a': 'ann', 'b': 'bob', 'c': 'cat'}
        self.assertEqual(cockpit.loop_fit('a', 'b', 10, [row('b', 'a', 4)], names)['clearable'], 4)
        fit = cockpit.loop_fit('a', 'b', 10, [row('b', 'c', 7), row('c', 'a', 3)], names)
        self.assertEqual((fit['members'], fit['clearable'], fit['path']), (3, 3, ['ann', 'bob', 'cat', 'ann']))
        self.assertEqual(cockpit.loop_fit('a', 'b', 10, [row('a', 'b', 4)], names)['state'], 'none')
        self.assertEqual(cockpit.loop_fit('a', 'b', 10, None, names)['state'], 'unknown')


if __name__ == '__main__':
    unittest.main()
