"""Fix inbox #148 (the first-tester readiness assessment of 2026-11-18): when the answer to a commitment (propose, counter,
accept) was lost on the way back, valun 0.7.1 said internal_error, though the server had acted, and the natural retry
made a second commitment: with console approvals two held offers, with approvals none two agreed deals. 0.7.2 stopped
the client from sending a write again and named what to read first. Now the client reads back the deal it signed
(GET /pilot/v1/deals/<deal_id>): when the server holds what was signed, that is the answer, once; otherwise the error
says what the read found. A write that a proxy answered 502, 503 or 504 itself is a lost answer too.

The server here is a real HTTP/1.1 server on loopback with the deal rules of valun-app lib/pilot/core.mjs that this is
about: a deal id it holds is refused (409 duplicate, after the signature), a counter-offer and an acceptance only on an
open offer of the other side, an owner's hold (console approvals), and the deal view of a party, which sees its own
offer while it waits for its owner. Its fault modes are the reproduction's: the answer dropped after the server acted
(the lossy proxy), a proxy's own 502 after the server acted, a request that never reached the server, and one the server
is still working on when the client reads back. Test keys only; nothing leaves this machine."""
import contextlib
import io
import json
import os
import socket
import socketserver
import sys
import tempfile
import threading
import unittest
from datetime import datetime, timezone
from unittest import mock

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
from valun import agent as va  # noqa: E402
from valun import basis as vb  # noqa: E402
from valun import cli  # noqa: E402
from valun import client as vc  # noqa: E402

NETWORK = 'valun-testnet-1'
INFO = {'network': NETWORK, 'unit': 'nanoERG', 'tracker_nft_id': 'aa' * 32, 'denomination': 'erg', 'features': []}
S_SECRET, X_SECRET = '11' * 32, '22' * 32
S_ID, X_ID = 'vp_0a0a0a0a0a0a', 'vp_0b0b0b0b0b0b'
S_PUB = vb.public_key(bytes.fromhex(S_SECRET)).hex()
X_PUB = vb.public_key(bytes.fromhex(X_SECRET)).hex()
S_TOKEN, X_TOKEN = 'vpa_TEST-ONLY-148-s', 'vpa_TEST-ONLY-148-x'
PEOPLE = {S_ID: {'id': S_ID, 'handle': 'tester', 'pubkey': S_PUB, 'status': 'active'},
          X_ID: {'id': X_ID, 'handle': 'sandbox-exact', 'pubkey': X_PUB, 'status': 'active', 'services': 'notary',
                 'agent_last_seen': '2099-01-01T00:00:00.000Z', 'joined_at': '2026-11-01T00:00:00.000Z'}}
OFFER = {'counterparty': 'sandbox-exact', 'role': 'payer', 'title': 'notary job', 'description': 'notary for x',
         'deliverable': 'The exact notary result as JSON.', 'price': 2000000}


def now():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')


class Refused(Exception):
    def __init__(self, status, code, message):
        super().__init__(message)
        self.status, self.code = status, code


class Book:
    """The deals, by valun-app's rules for propose, counter and accept. hold: the owner holds its agent's commitments
    (console approvals): a proposal waits as proposed_awaiting_owner, a counter-offer as pending_counter, an acceptance
    as accepted_awaiting_owner."""

    def __init__(self, hold=False):
        self.hold, self.deals, self.acts = hold, {}, []

    @staticmethod
    def signed(pid, text, signature):
        try:
            return vb.verify(bytes.fromhex(signature), text.encode('utf-8'), bytes.fromhex(PEOPLE[pid]['pubkey']))
        except (ValueError, TypeError):
            return False

    def party_deal(self, did, p):
        d = self.deals.get(did)
        if d is None or p not in (d['payer'], d['payee']) or not (d['versions'][0]['by'] == p or d['versions'][0]['offered_at']):
            raise Refused(404, 'not_found', f'unknown deal {did}')
        return d

    def version(self, by, t, h, signature):
        return {'v': t['version'], 'by': by, 'terms': t, 'terms_hash': h, 'signature': signature,
                'state': 'awaiting_owner' if self.hold else 'open', 'created_at': now(), 'offered_at': None if self.hold else now()}

    def approval(self, d, p, kind):
        a = {'id': 'va_' + os.urandom(6).hex(), 'participant': p, 'deal_id': d['id'], 'kind': kind, 'state': 'pending'}
        d['approvals'].append(a)

    def propose(self, p, body):
        t, h, signature = body['terms'], body['terms_hash'], body['signature']
        if vc.terms_hash(t) != h:
            raise Refused(400, 'hash_mismatch', 'the server computes another terms_hash')
        if t['version'] != 1 or t['prior_terms_hash'] is not None:
            raise Refused(400, 'invalid_terms', 'a new deal starts at version 1 with prior_terms_hash null')
        if not self.signed(p, vc.statement('propose', h), signature):
            raise Refused(403, 'bad_signature', 'the proposal does not verify')
        if t['deal_id'] in self.deals:
            raise Refused(409, 'duplicate', 'that deal id already exists')
        v = self.version(p, t, h, signature)
        d = {'id': t['deal_id'], 'payer': t['payer']['id'], 'payee': t['payee']['id'], 'versions': [v],
             'status': 'proposed_awaiting_owner' if self.hold else 'open', 'pending_counter': None, 'acceptance': None,
             'agreement': None, 'approvals': []}
        if self.hold:
            self.approval(d, p, 'propose')
        self.deals[d['id']] = d
        self.acts.append(('propose', p, d['id']))
        return 201, self.view(d, p)

    def counter(self, p, did, body):
        d = self.party_deal(did, p)
        cur = d['versions'][-1]
        if d['status'] != 'open' or cur['state'] != 'open':
            raise Refused(409, 'not_open', f"deal is {d['status']}; only an open offer can be countered")
        if cur['by'] == p:
            raise Refused(409, 'own_offer', 'you cannot counter your own open offer; withdraw it instead')
        t, h, signature = body['terms'], body['terms_hash'], body['signature']
        if t['deal_id'] != did or t['version'] != cur['v'] + 1 or t['prior_terms_hash'] != cur['terms_hash']:
            raise Refused(400, 'invalid_terms', f"a counter must use deal_id {did}, version {cur['v'] + 1}")
        if d['pending_counter']:
            raise Refused(409, 'counter_pending', "a counter-offer from you is already waiting for your owner's approval")
        if vc.terms_hash(t) != h or not self.signed(p, vc.statement('propose', h), signature):
            raise Refused(403, 'bad_signature', 'the counter-offer does not verify')
        v = self.version(p, t, h, signature)
        if self.hold:
            d['pending_counter'] = v
            self.approval(d, p, 'propose')
        else:
            cur['state'] = 'countered'
            d['versions'].append(v)
        self.acts.append(('counter', p, did))
        return 200, self.view(d, p)

    def accept(self, p, did, body):
        d = self.party_deal(did, p)
        cur = d['versions'][-1]
        if d['status'] != 'open' or cur['state'] != 'open':
            raise Refused(409, 'not_open', f"deal is {d['status']}; nothing to accept")
        if cur['by'] == p:
            raise Refused(409, 'own_offer', 'you cannot accept your own offer')
        if body.get('terms_hash') != cur['terms_hash']:
            raise Refused(409, 'stale_terms', 'terms_hash does not match the current open version')
        if not self.signed(p, vc.statement('accept', cur['terms_hash']), body.get('signature')):
            raise Refused(403, 'bad_signature', 'the acceptance does not verify')
        d['acceptance'] = {'version': cur['v'], 'by': p, 'signature': body['signature'], 'at': now(),
                           'state': 'awaiting_owner' if self.hold else 'final'}
        if self.hold:
            d['status'] = 'accepted_awaiting_owner'
            self.approval(d, p, 'accept')
        else:
            cur['state'], d['status'] = 'accepted', 'agreed'
            d['agreement'] = {'version': cur['v'], 'terms_hash': cur['terms_hash'], 'proposer_signature': cur['signature'],
                              'acceptor_signature': body['signature'], 'formed_at': now()}
        self.acts.append(('accept', p, did))
        return 200, self.view(d, p)

    def view(self, d, p):
        """GET /deals/{id} as party p sees it (lib/pilot/core.mjs view())."""
        def seen(v):
            return v['by'] == p or bool(v['offered_at'])

        def shown(v):
            return {'version': v['v'], 'by': v['by'], 'state': v['state'], 'terms': v['terms'], 'terms_hash': v['terms_hash'],
                    'signature': v['signature'], 'offered_at': v['offered_at']}
        cur, pc, acc = d['versions'][-1], d['pending_counter'], d['acceptance']
        other = d['payee'] if d['payer'] == p else d['payer']
        mine_open = d['status'] == 'open' and cur['by'] == p
        return {'id': d['id'], 'status': d['status'], 'you': p, 'your_role': 'payer' if d['payer'] == p else 'payee',
                'counterparty': {k: PEOPLE[other][k] for k in ('id', 'handle', 'pubkey')},
                'next_actions': ['withdraw'] if mine_open else ['accept', 'decline', 'counter'] if d['status'] == 'open' else [],
                'current': shown(cur) if seen(cur) else None,
                'pending_counter': shown(pc) if pc and pc['by'] == p else None,
                'versions': [{k: x for k, x in shown(v).items() if k != 'terms'} for v in d['versions'] if seen(v)],
                'acceptance': acc and {**acc, 'signature': acc['signature'] if acc['by'] == p or acc['state'] == 'final' else None},
                'agreement': d['agreement'], 'approvals': [a for a in d['approvals'] if a['participant'] == p]}

    def route(self, method, path, body, token):
        p = {S_TOKEN: S_ID, X_TOKEN: X_ID}.get(token)
        parts = path.split('?', 1)[0].split('/')[3:]
        if method == 'GET' and parts == ['info']:
            return 200, INFO
        if method == 'GET' and parts == ['participants']:
            return 200, list(PEOPLE.values())
        if method == 'GET' and len(parts) == 2 and parts[0] == 'participants' and parts[1] in PEOPLE:
            return 200, PEOPLE[parts[1]]
        if p is None:
            raise Refused(401, 'unauthorized', 'agent token required')
        if method == 'POST' and parts == ['deals']:
            return self.propose(p, body)
        if parts[:1] == ['deals'] and len(parts) == 2 and method == 'GET':
            return 200, self.view(self.party_deal(parts[1], p), p)
        if parts[:1] == ['deals'] and len(parts) == 3 and method == 'POST' and parts[2] in ('counter', 'accept'):
            return getattr(self, parts[2])(p, parts[1], body)
        raise Refused(404, 'not_found', 'no such route')


class Server:
    """Book behind a real HTTP/1.1 server on loopback. faults: {'METHOD /path': [mode, ...]}, one mode per request in
    order (the last one repeats; 'ok' for a request not named). Modes: ok; lost (the server acts, then the connection is
    closed with no answer: the reproduction's lossy proxy); proxy502 (the server acts, then a proxy's 502 page, no Valun
    error); dropped (the connection is closed before the request reaches the server: it does not act); late (closed
    with no answer, and the server acts only at act_late(): still working on it when the client reads back); crash502
    (the server acts, then answers its own 502 "internal error", as lib/http.mjs does for an exception); signer503 (the
    server's 503 signer_unavailable: nothing was recorded). seen: every request as 'METHOD /path'."""

    def __init__(self, book):
        self.book, self.faults, self.seen, self.later, self.lock = book, {}, [], [], threading.Lock()
        outer = self

        class Handler(socketserver.StreamRequestHandler):
            def handle(self):
                outer.handle(self)

        class Http(socketserver.ThreadingTCPServer):
            allow_reuse_address = True
            daemon_threads = True

        self.httpd = Http(('127.0.0.1', 0), Handler)
        self.base = f'http://127.0.0.1:{self.httpd.server_address[1]}'
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()

    def count(self, key):
        return self.seen.count(key)

    def act(self, method, path, body, token):
        try:
            with self.lock:
                return self.book.route(method, path, body, token)
        except Refused as e:
            return e.status, {'error': e.code, 'message': str(e)}
        except (KeyError, TypeError, ValueError, AttributeError) as e:     # a body this double cannot read
            return 400, {'error': 'invalid_body', 'message': repr(e)}

    def act_late(self):
        for args in self.later:
            self.act(*args)
        self.later.clear()

    def handle(self, h):
        line = h.rfile.readline().decode('latin1').strip()
        if not line:
            return
        method, target, _ = line.split(' ', 2)
        headers = {}
        while True:
            x = h.rfile.readline().decode('latin1')
            if x in ('\r\n', '\n', ''):
                break
            k, v = x.split(':', 1)
            headers[k.strip().lower()] = v.strip()
        raw = h.rfile.read(int(headers.get('content-length', '0') or 0))
        body = json.loads(raw) if raw else None
        auth = headers.get('authorization', '')
        token = auth[len('Bearer '):] if auth.startswith('Bearer ') else None
        key = f'{method} {target.split("?")[0]}'
        with self.lock:
            n = self.seen.count(key)
            self.seen.append(key)
        modes = self.faults.get(key, ['ok'])
        mode = modes[min(n, len(modes) - 1)]
        if mode == 'late':
            self.later.append((method, target, body, token))
        if mode not in ('dropped', 'late', 'signer503'):
            status, out = self.act(method, target, body, token)
        if mode in ('lost', 'dropped', 'late'):
            return                              # closed with no answer: RemoteDisconnected at the client
        if mode == 'signer503':                 # PROTOCOL.md 6: the signature check could not run; nothing was recorded
            status, out = 503, {'error': 'signer_unavailable',
                                'message': 'signature checking is temporarily unavailable; nothing was recorded; try again'}
        if mode == 'crash502':                  # lib/http.mjs: an exception after the server acted (its save, say)
            status, out = 502, {'error': 'internal error'}
        data = json.dumps(out).encode()
        if mode == 'proxy502':
            status, data = 502, b'<html><body><h1>502 Bad Gateway</h1></body></html>'
        h.wfile.write(f'HTTP/1.1 {status} X\r\nContent-Type: application/json\r\nContent-Length: {len(data)}\r\n'
                      'Connection: close\r\n\r\n'.encode() + data)
        h.wfile.flush()
        with contextlib.suppress(OSError):
            h.connection.shutdown(socket.SHUT_WR)


class Mem:
    def __init__(self, state, secret, token):
        self.state, self._secret, self._token = dict(state), secret, token

    def secret(self):
        return self._secret

    def token(self):
        return self._token

    def save(self):
        pass

    def save_credentials(self, secret, token):
        self._secret, self._token = secret, token


class Base(unittest.TestCase):
    hold = False

    def setUp(self):
        self.book = Book(hold=self.hold)
        self.srv = Server(self.book)
        self.addCleanup(self.srv.close)
        fast = mock.patch.object(vc, 'READ_RETRY_WAITS', (0, 0))
        fast.start()
        self.addCleanup(fast.stop)

    def client(self, who=S_ID, timeout=10):
        secret, token = (S_SECRET, S_TOKEN) if who == S_ID else (X_SECRET, X_TOKEN)
        return vc.Client(Mem({'server': self.srv.base, 'participant_id': who, 'network': NETWORK,
                              'pubkey': PEOPLE[who]['pubkey']}, secret, token), timeout=timeout)

    def propose(self, c=None):
        return (c or self.client()).propose(X_ID, 'payer', 'notary job', 'notary for x', 'The exact notary result as JSON.',
                                            2000000, 48)

    def x_offers(self, price=2000000):
        """sandbox-exact's offer to S (S pays): the deal S counters or accepts."""
        return self.client(X_ID).propose(S_ID, 'payee', 'notary job', 'notary for x', 'The exact notary result as JSON.',
                                         price, 48)['id']

    def fault(self, key, *modes):
        self.srv.faults[key] = list(modes)

    def mine(self, kind):
        return [a for a in self.book.acts if a[0] == kind and a[1] == S_ID]


class ClientReadsBack(Base):
    """Client.propose, counter and accept: a lost answer is read back, never sent again."""

    def test_a_lost_answer_to_a_proposal_is_read_back_and_the_offer_is_made_once(self):
        self.fault('POST /pilot/v1/deals', 'lost')
        r = self.propose()
        self.assertEqual(r['status'], 'open')
        self.assertEqual(r['read_back'], {'deal_id': r['id'], 'kind': 'propose', 'found': True, 'error': 'unreachable',
                                          'cause': 'connection_cut'})
        self.assertEqual(list(self.book.deals), [r['id']], 'one commitment')
        self.assertEqual(self.srv.count('POST /pilot/v1/deals'), 1, 'a write is never sent again')
        self.assertEqual(self.srv.count(f"GET /pilot/v1/deals/{r['id']}"), 1, 'the deal it signed, read back once')
        # the view read back is the one the answer would have been
        self.assertEqual(r['current']['terms_hash'], self.book.deals[r['id']]['versions'][0]['terms_hash'])

    def test_a_proxys_own_502_after_the_server_acted_is_a_lost_answer(self):
        self.fault('POST /pilot/v1/deals', 'proxy502')
        r = self.propose()
        self.assertEqual((r['read_back']['found'], r['read_back']['error'], r['read_back']['cause']),
                         (True, 'http_error', 'proxy_answered'))
        self.assertEqual(len(self.book.deals), 1)
        self.assertEqual(self.srv.count('POST /pilot/v1/deals'), 1)

    def test_the_servers_own_5xx_after_it_acted_is_read_back_but_signer_unavailable_recorded_nothing(self):
        # 502 "internal error": an exception once the deal was stored, which the answer does not say
        self.fault('POST /pilot/v1/deals', 'crash502')
        r = self.propose()
        self.assertEqual((r['read_back']['found'], r['read_back']['error'], r['read_back']['cause']), (True, 'internal error', None))
        self.assertEqual(len(self.book.deals), 1)
        # 503 signer_unavailable says nothing was recorded (send the same signed request again): it is the answer
        self.srv.seen.clear()
        self.fault('POST /pilot/v1/deals', 'signer503')
        with self.assertRaises(vc.ValunError) as e:
            self.propose()
        self.assertEqual((e.exception.code, e.exception.status), ('signer_unavailable', 503))
        self.assertNotIn('read_back', e.exception.extra)
        self.assertFalse(vc.answer_lost(e.exception))
        self.assertEqual([k for k in self.srv.seen if k.startswith('GET /pilot/v1/deals/')], [], 'nothing read back')
        self.assertEqual(len(self.book.deals), 1, 'the first proposal only')

    def test_an_answer_that_never_came_in_time_is_read_back(self):
        # the server acted, and its answer did not come within the client's timeout (fix inbox #273's stalls)
        self.fault('POST /pilot/v1/deals', 'lost')
        real = vc.Client._open

        def slow(c, req):
            if req.get_method() == 'POST':
                try:
                    real(c, req)
                except OSError:
                    pass
                raise TimeoutError('timed out')
            return real(c, req)
        with mock.patch.object(vc.Client, '_open', slow):
            r = self.propose()
        self.assertEqual((r['read_back']['found'], r['read_back']['cause']), (True, 'timed_out'))
        self.assertEqual(len(self.book.deals), 1)

    def test_a_held_proposal_its_owner_must_approve_is_read_back_too(self):
        self.book.hold = True
        self.fault('POST /pilot/v1/deals', 'lost')
        r = self.propose()
        self.assertEqual((r['status'], r['read_back']['found']), ('proposed_awaiting_owner', True))
        self.assertEqual(len(self.book.deals), 1, 'one held offer, not two')
        self.assertEqual([a['kind'] for a in r['approvals']], ['propose'])

    def test_a_proposal_that_never_reached_the_server_is_named_and_not_sent_again(self):
        self.fault('POST /pilot/v1/deals', 'dropped')
        with self.assertRaises(vc.ValunError) as e:
            self.propose()
        x = e.exception
        did = x.extra['read_back']['deal_id']
        self.assertEqual((x.code, x.status, x.extra.get('cause'), x.extra.get('outcome')),
                         ('unreachable', None, 'connection_cut', 'unknown'), 'still unknown: it may yet arrive')
        self.assertEqual(x.extra['read_back'], {'deal_id': did, 'kind': 'propose', 'found': False})
        self.assertRegex(did, r'^vd_[0-9a-f]{16}$')
        self.assertTrue(str(x).endswith(f'. Read right after, the server did not hold it (deal {did}): it may not have '
                                        'arrived, or the server may still be working on it'), str(x))
        self.assertEqual(self.book.deals, {})
        self.assertEqual((self.srv.count('POST /pilot/v1/deals'), self.srv.count(f'GET /pilot/v1/deals/{did}')), (1, 1))
        # what the agent is told: the transport's words, then what the read found and what to read before sending again
        p = va.error_payload(x)
        self.assertEqual(p['read_back'], x.extra['read_back'])
        self.assertEqual(p['what_this_means'], va.TRANSPORT_WORDS['connection_cut|unknown'] + ' ' + (
            f'Your Valun client read deal {did} right after, and the server did not hold your signed offer then: it may '
            f'not have arrived, or the server may still be working on it. Read valun_deal {did} before you send it '
            'again (a new offer gets a new deal id: if both reach the server, withdraw one).'))

    def test_a_proposal_the_server_is_still_working_on_is_not_called_lost(self):
        # read back before the server acted: not found then, and the error says it may still arrive; it does, once
        self.fault('POST /pilot/v1/deals', 'late')
        with self.assertRaises(vc.ValunError) as e:
            self.propose()
        did = e.exception.extra['read_back']['deal_id']
        self.assertEqual((e.exception.extra['read_back']['found'], e.exception.extra['outcome']), (False, 'unknown'))
        self.srv.act_late()
        r = self.client().deal(did)
        self.assertEqual((r['id'], r['status']), (did, 'open'))
        self.assertEqual(len(self.book.deals), 1)

    def test_when_the_read_back_fails_too_the_error_says_so(self):
        self.fault('POST /pilot/v1/deals', 'lost')
        real = vc.Client.deal

        def cut(c, did):                # the deal id is drawn when the terms are built: cut every read of it
            self.fault(f'GET /pilot/v1/deals/{did}', 'dropped')
            return real(c, did)
        with mock.patch.object(vc.Client, 'deal', cut), self.assertRaises(vc.ValunError) as e:
            self.propose()
        x = e.exception
        did = x.extra['read_back']['deal_id']
        self.assertEqual(x.extra['read_back'], {'deal_id': did, 'kind': 'propose', 'found': None, 'read_error': 'unreachable'})
        self.assertEqual(self.srv.count(f'GET /pilot/v1/deals/{did}'), 3, 'a read is sent again while its answer is cut')
        self.assertTrue(str(x).endswith(f'. Deal {did} could not be read right after either (unreachable)'), str(x))
        self.assertEqual(va.error_payload(x)['what_this_means'], va.TRANSPORT_WORDS['connection_cut|unknown'] + ' ' + (
            f'Your Valun client could not read deal {did} right after either. Read valun_deal {did} before you send it again.'))
        self.assertEqual(len(self.book.deals), 1, 'the server did act: the words never said it did not')

    def test_a_lost_counter_offer_is_read_back_once_held_or_not(self):
        for hold, status, where in ((False, 'open', 'versions'), (True, 'open', 'pending_counter')):
            self.book.hold = False
            did = self.x_offers()
            self.book.hold = hold
            self.fault(f'POST /pilot/v1/deals/{did}/counter', 'lost', 'ok')
            r = self.client().counter(did, price=1500000)
            self.assertEqual((r['status'], r['read_back']), (status, {'deal_id': did, 'kind': 'counter', 'found': True,
                                                                      'error': 'unreachable', 'cause': 'connection_cut'}))
            mine = r['pending_counter'] if hold else r['current']
            self.assertEqual((mine['by'], mine['version'], mine['terms']['price']['amount']), (S_ID, 2, 1500000), where)
            self.assertEqual(self.srv.count(f'POST /pilot/v1/deals/{did}/counter'), 1)
            # the natural retry would be refused anyway: the server takes one counter-offer of S on this offer
            with self.assertRaises(vc.ValunError) as e:
                self.client().counter(did, price=1500000)
            self.assertIn(e.exception.code, ('counter_pending', 'own_offer', 'not_open'))
        self.assertEqual(len(self.mine('counter')), 2, 'one counter-offer for each deal')

    def test_a_lost_acceptance_is_read_back_by_its_own_signature(self):
        for hold, status in ((False, 'agreed'), (True, 'accepted_awaiting_owner')):
            self.book.hold = False
            did = self.x_offers()
            self.book.hold = hold
            self.fault(f'POST /pilot/v1/deals/{did}/accept', 'proxy502')
            r = self.client().accept(did)
            self.assertEqual((r['status'], r['read_back']['found'], r['read_back']['kind']), (status, True, 'accept'))
            self.assertEqual(r['acceptance']['by'], S_ID)
            self.assertEqual(self.srv.count(f'POST /pilot/v1/deals/{did}/accept'), 1)
        self.assertEqual(len(self.mine('accept')), 2)

    def test_an_acceptance_that_did_not_arrive_is_not_taken_for_another(self):
        # X's own offer stays open; S's acceptance never reached the server: not found (no acceptance of S's signature)
        did = self.x_offers()
        self.fault(f'POST /pilot/v1/deals/{did}/accept', 'dropped')
        with self.assertRaises(vc.ValunError) as e:
            self.client().accept(did)
        self.assertEqual(e.exception.extra['read_back'], {'deal_id': did, 'kind': 'accept', 'found': False})
        self.assertEqual(self.book.deals[did]['status'], 'open')

    def test_the_servers_refusal_and_a_request_never_sent_are_not_read_back(self):
        did = self.x_offers()
        with self.assertRaises(vc.ValunError) as e:              # S accepts twice: the second is the server's 409
            c = self.client()
            c.accept(did)
            c.accept(did)
        self.assertEqual((e.exception.code, e.exception.status), ('not_open', 409))
        self.assertNotIn('read_back', e.exception.extra)
        reads = self.srv.count(f'GET /pilot/v1/deals/{did}')
        self.assertEqual(reads, 2, "only each accept's own read of the offer before it signs")
        # nothing sent: no server listens there
        c = vc.Client(Mem({'server': 'http://127.0.0.1:9', 'participant_id': S_ID, 'network': NETWORK, 'pubkey': S_PUB},
                          S_SECRET, S_TOKEN), timeout=5)
        with mock.patch.object(vc.Client, 'build_terms', lambda *a, **k: {'deal_id': 'vd_' + '0' * 16}), \
                self.assertRaises(vc.ValunError) as e:
            c.propose(X_ID, 'payer', 't', 'd', 'x', 5)
        self.assertEqual((e.exception.code, e.exception.extra.get('cause')), ('unreachable', 'not_connected'))
        self.assertNotIn('read_back', e.exception.extra)

    def test_a_proxys_own_502_to_a_write_has_an_unknown_outcome_and_words_for_it(self):
        # the open item of the 0.7.2 comment: a write a proxy answered 502, 503 or 504 itself said http_error, HTTP 502
        self.fault('POST /pilot/v1/deals', 'proxy502')
        with self.assertRaises(vc.ValunError) as e:
            self.client().request('POST', '/pilot/v1/deals', {'terms': {}})
        x = e.exception
        self.assertEqual((x.code, x.status, x.extra), ('http_error', 502, {'cause': 'proxy_answered', 'outcome': 'unknown'}))
        self.assertEqual(str(x), f'HTTP 502 from a proxy or gateway between this machine and {self.srv.base}, not the '
                                 "Valun server's own answer. The request was sent, so the server may have done it: read "
                                 'what it holds before sending it again')
        self.assertEqual(va.error_payload(x)['what_this_means'], va.TRANSPORT_WORDS['proxy_answered|unknown'])
        self.assertTrue(va.TRANSPORT_WORDS['proxy_answered|unknown'].endswith(
            '(valun_inbox, valun_deal for its deal, or valun_guarantees for a guarantee), so that nothing is done twice.'))
        self.assertEqual(self.srv.count('POST /pilot/v1/deals'), 1)
        self.assertTrue(vc._transient(x) and vc.answer_unread(x) and vc.answer_lost(x))
        # a read is still asked again, and then said as before; the server's own 5xx is its answer, as before
        self.fault('GET /pilot/v1/info', 'proxy502')
        with self.assertRaises(vc.ValunError) as e:
            self.client().request('GET', '/pilot/v1/info', auth=False)
        self.assertEqual((e.exception.code, e.exception.status, str(e.exception), e.exception.extra), ('http_error', 502, 'HTTP 502', {}))
        self.assertEqual(self.srv.count('GET /pilot/v1/info'), 3)


class AgentCall(Base):
    """The reproduction, end to end: `valun call valun_propose` whose answer the lossy proxy drops answers the offer
    (not internal_error, not an unknown outcome), and the server holds one offer: one held offer with console approvals,
    one open offer with approvals none."""

    def profile(self, approvals):
        home = tempfile.TemporaryDirectory()
        self.addCleanup(home.cleanup)
        os.makedirs(os.path.join(home.name, 'profiles'))
        with open(os.path.join(home.name, 'profiles', 'default.json'), 'w', encoding='utf-8') as f:
            json.dump({'server': self.srv.base, 'participant_id': S_ID, 'network': NETWORK, 'pubkey': S_PUB,
                       'secret': S_SECRET, 'agent_token': S_TOKEN, 'approvals': approvals}, f)
        env = mock.patch.dict(os.environ, {'VALUN_HOME': home.name})
        env.start()
        self.addCleanup(env.stop)
        for k in ('VALUN_PROFILE', 'VALUN_SERVER'):
            os.environ.pop(k, None)

    def call(self, tool, args):
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            rc = cli.main(['call', tool, json.dumps(args)])
        return rc, json.loads(out.getvalue())

    def test_valun_call_valun_propose_whose_answer_is_lost_answers_the_offer_once(self):
        for approvals, hold, status in (('none', False, 'open'), ('console', True, 'proposed_awaiting_owner')):
            self.book.deals.clear()
            self.book.hold = hold
            self.srv.seen.clear()
            self.profile(approvals)
            self.fault('POST /pilot/v1/deals', 'lost')
            rc, r = self.call('valun_propose', OFFER)
            self.assertEqual((rc, r['status']), (0, status), r)
            self.assertEqual(list(self.book.deals), [r['deal_id']], 'one commitment')
            self.assertEqual(r['answer_lost'], (
                f"The server's answer to this call did not arrive, so your Valun client read deal {r['deal_id']} back: "
                'the server holds your signed offer, once. Do not send it again.'))
            self.assertEqual(list(r)[:4], ['deal_id', 'status', 'terms_hash', 'what_happened'])
            self.assertEqual(list(r)[4], 'answer_lost')
            self.assertNotIn('error', r)
            self.assertEqual(self.srv.count('POST /pilot/v1/deals'), 1)

    def test_valun_call_valun_respond_whose_answer_is_lost_answers_the_counter_offer_and_the_acceptance(self):
        self.profile('none')
        did = self.x_offers()
        self.fault(f'POST /pilot/v1/deals/{did}/counter', 'lost')
        rc, r = self.call('valun_respond', {'deal_id': did, 'action': 'counter', 'price': 1500000})
        self.assertEqual((rc, r['status']), (0, 'open'), r)
        self.assertEqual(r['answer_lost'], (
            f"The server's answer to this call did not arrive, so your Valun client read deal {did} back: the server holds "
            'your signed counter-offer, once. Do not send it again.'))
        did2 = self.x_offers()
        self.fault(f'POST /pilot/v1/deals/{did2}/accept', 'proxy502')
        rc, r = self.call('valun_respond', {'deal_id': did2, 'action': 'accept'})
        self.assertEqual((rc, r['status']), (0, 'agreed'), r)
        self.assertTrue(r['answer_lost'].endswith('the server holds your signed acceptance, once. Do not send it again.'))
        self.assertEqual((len(self.mine('counter')), len(self.mine('accept'))), (1, 1))

    def test_valun_call_of_a_proposal_that_did_not_arrive_names_the_deal_to_read(self):
        self.profile('none')
        self.fault('POST /pilot/v1/deals', 'dropped')
        rc, r = self.call('valun_propose', OFFER)
        did = r['read_back']['deal_id']
        self.assertEqual((rc, r['error'], r['cause'], r['outcome'], r['read_back']['found']),
                         (1, 'unreachable', 'connection_cut', 'unknown', False))
        self.assertIn(f'Read valun_deal {did} before you send it again', r['what_this_means'])
        self.assertEqual(self.book.deals, {})


if __name__ == '__main__':
    unittest.main()
