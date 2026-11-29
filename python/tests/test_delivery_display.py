"""valun_deal shows a delivery whole up to the server's limit of 32768 bytes (fix inbox #187).

valun 0.7.2 showed the first 16,000 characters and no tool returned the rest. So a payer's agent was asked to accept,
and sign a note for, work it had seen half of, while a payee could put anything after the first 16,000 characters.
Only a delivery past the server's limit, which the server should have refused, is cut, between code points, and the
answer says so (content_complete false)."""
import http.server
import json
import os
import sys
import threading
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(os.path.dirname(HERE), 'src'))
sys.path.insert(0, HERE)
from valun import agent as va  # noqa: E402
from valun import client as vc  # noqa: E402
from test_client_complete import ALICE, ALICE_ID, BOB, BOB_ID, DENOM, NFT, MemStore, sign_text  # noqa: E402
from test_offer_terms import DEAL, H, T0, iso  # noqa: E402


class DeliveryText(unittest.TestCase):
    def test_whole_up_to_the_server_limit(self):
        for content in ('x', 'x' * 16001, 'x' * 32000, 'x' * 32768, 'é' * 16384, '\U0001F600' * 8192):
            body, complete = va.delivery_text(content)
            self.assertEqual((body, complete), (content, True), len(content.encode('utf-8')))

    def test_past_the_limit_cut_between_code_points(self):
        body, complete = va.delivery_text('x' * 32769)
        self.assertEqual((body, complete), ('x' * 32768 + va.DELIVERY_CUT, False))
        # 32760 bytes of x, ' ' (32761), U+1F600 (32765), ' ' (32766); the next U+1F600 would make 32770
        body, complete = va.delivery_text(('x' * 32760) + ' \U0001F600' * 3)
        self.assertFalse(complete)
        self.assertEqual(body, ('x' * 32760) + ' \U0001F600 ' + va.DELIVERY_CUT)
        self.assertLessEqual(len(body[:-len(va.DELIVERY_CUT)].encode('utf-8')), va.DELIVERY_MAX_BYTES)
        self.assertIn("Don't accept work you couldn't read in full", body)

    def test_a_lone_surrogate_counts_three_bytes_as_the_server_counts_it(self):
        content = 'x' * 32765 + '\ud800'                 # 32768 bytes by Buffer.byteLength: whole
        self.assertEqual(va.delivery_text(content), (content, True))
        body, complete = va.delivery_text(content + 'y')
        self.assertEqual((body, complete), (content + va.DELIVERY_CUT, False))

    def test_the_old_cut_is_gone(self):
        content = ('x' * 15990) + ' \U0001F600' * 20     # 0.7.2's fixture: cut then, whole now
        self.assertEqual(va.delivery_text(content), (content, True))
        self.assertNotIn('truncated for display', va.DELIVERY_CUT)

    def test_multibyte_utf8_32kb_delivery_serializes_raw_utf8_under_35kib_and_over_32768_refused_199(self):
        """Fix inbox #199: Client.request encodes raw UTF-8 JSON (not ASCII \\uXXXX escapes) so 32,768-byte multibyte
        UTF-8 deliveries stay < 35 KiB, and valun_deliver checks UTF-8 byte length against 32768 before sending."""
        terms = {'protocol': vc.PROTOCOL, 'network': vc.NETWORK, 'tracker_nft_id': NFT, 'denomination': DENOM,
                 'deal_id': DEAL, 'version': 1, 'prior_terms_hash': None, 'nonce': 'ab' * 16, 'proposer': BOB_ID,
                 'payer': {'id': BOB_ID, 'pubkey': BOB['pubkey']}, 'payee': {'id': ALICE_ID, 'pubkey': ALICE['pubkey']},
                 'service': {'title': 'Report', 'description': 'Write the report.', 'deliverable': 'UTF-8 text.'},
                 'price': {'amount': 10, 'unit': 'PC'}, 'consideration': 'credit_note_on_delivery_accepted',
                 'deliver_by': iso(T0 + 48 * H), 'offer_expires_at': iso(T0 + 24 * H)}
        th = vc.terms_hash(terms)
        agreed_deal = {'id': DEAL, 'status': 'agreed', 'your_role': 'payee', 'counterparty': {'id': BOB_ID, 'handle': 'bob'},
                       'current': {'version': 1, 'by': BOB_ID, 'state': 'accepted', 'terms': terms, 'terms_hash': th,
                                   'signature': sign_text(BOB, vc.statement('propose', th))},
                       'agreement': {'version': 1, 'terms_hash': th,
                                     'proposer_signature': sign_text(BOB, vc.statement('propose', th)),
                                     'acceptor_signature': sign_text(ALICE, vc.statement('accept', th))}}
        raw_posts = []

        class Handler(http.server.BaseHTTPRequestHandler):
            def log_message(self, *args):
                pass

            def do_GET(self):
                body = json.dumps(agreed_deal).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_POST(self):
                n = int(self.headers.get('Content-Length', '0'))
                raw = self.rfile.read(n)
                raw_posts.append(raw)
                parsed = json.loads(raw.decode('utf-8'))
                resp = json.dumps({'id': DEAL, 'status': 'delivered',
                                   'delivery': {'sha256': parsed['sha256'], 'bytes': len(parsed['content'].encode('utf-8'))}}).encode('utf-8')
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.send_header('Content-Length', str(len(resp)))
                self.end_headers()
                self.wfile.write(resp)

        srv = http.server.HTTPServer(('127.0.0.1', 0), Handler)
        th_srv = threading.Thread(target=srv.serve_forever, daemon=True)
        th_srv.start()
        try:
            url = f'http://127.0.0.1:{srv.server_port}'
            agent = va.ValunAgent(MemStore(), server=url, process_consents=False, check_link_hosts=False)
            cyrillic_32k = 'ж' * 16300 + 'a' * 168
            emoji_mix_32k = '\U0001F600' * 4000 + 'ж' * 8000 + '€' * 200 + 'é' * 84
            for payload in (cyrillic_32k, emoji_mix_32k):
                self.assertEqual(len(payload.encode('utf-8')), 32768)
                raw_posts.clear()
                res = agent.call('valun_deliver', {'deal_id': DEAL, 'content': payload})
                self.assertEqual(res['status'], 'delivered')
                self.assertEqual(len(raw_posts), 1)
                self.assertLess(len(raw_posts[0]), 35 * 1024, f'raw UTF-8 JSON was {len(raw_posts[0])} bytes')
                self.assertEqual(json.loads(raw_posts[0].decode('utf-8'))['content'], payload)
            # Over 32,768 UTF-8 bytes (even when character count is < 32,768) is refused locally before any HTTP call:
            raw_posts.clear()
            too_big = 'ж' * 16385   # 16,385 chars, 32,770 UTF-8 bytes
            err = agent.call_safe('valun_deliver', {'deal_id': DEAL, 'content': too_big})
            self.assertEqual(err['error'], 'content_too_large')
            self.assertEqual(err['message'], 'content is 32770 UTF-8 bytes; the limit is 32768')
            self.assertIn('32768 UTF-8 byte', err['what_this_means'])
            self.assertEqual(raw_posts, [])
        finally:
            srv.shutdown()
            srv.server_close()


if __name__ == '__main__':
    unittest.main()
