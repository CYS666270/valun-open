"""QUEUE 388 offline, with real signatures and throwaway keys: the answers a valun-testnet-1 server gives about it.

frank (the note issuer) paid bob (the holder) with its own note for deal D1, and erin (a backer) guarantees that note
portably (valun-guarantee/2, scope current_holder_of_deal). bob then offers alice (the payee) work paid by passing
frank's note on (deal D2: payment_issuer frank, consideration below face). alice owes carol, who owes frank, so holding
frank's note closes a loop of three. Shared by test_evaluate_offer.py and the JavaScript fixtures generator
(js/test/fixtures/generate_python_fixtures.py), which records the Python client's answers for the JavaScript one.

M-124 (Muse QUEUE 455-457): bob called PG (CALL) and erin honored the call with its own note to bob, a note with no deal.
Its receipt is GET /deals/CALL/receipt (the slice names origin_call_id, origin.honor holds the call's honor record), and
bob offers alice work paid by passing that honor note on (deal D6: payment_issuer erin).

Roles are names in `keys` ({name: {secret: hex, pubkey: hex}}) and `ids` ({name: participant id})."""
import json
from datetime import datetime, timezone

from valun import basis as vb
from valun import client as vc

PAYEE, HOLDER, ISSUER, BACKER, MID = 'alice', 'bob', 'frank', 'erin', 'carol'
ROLES = (PAYEE, HOLDER, ISSUER, BACKER, MID)
TESTNET = 'valun-testnet-1'
D1 = 'vd_d1d1d1d1d1d1d1d1'          # frank paid bob with its own note: the origin of the note
D2 = 'vd_d2d2d2d2d2d2d2d2'          # bob offers alice work paid with frank's note
D3 = 'vd_d3d3d3d3d3d3d3d3'          # bob offers alice work paid with bob's own note
D4 = 'vd_d4d4d4d4d4d4d4d4'          # alice offers bob work for bob's note
D5 = 'vd_d5d5d5d5d5d5d5d5'          # bob offers alice work paid with frank's note that bob's call of PG froze (#271)
D6 = 'vd_d6d6d6d6d6d6d6d6'          # bob offers alice work paid with erin's honor note of CALL (M-124, QUEUE 457)
CALL = 'vgc_6666666666666666'       # bob's call of PG for the units it covers (#271); erin honored it with its own note
BG = 'vg_4444444444444444'          # erin's creditor-bound guarantee of what frank owes bob (M-124: the other kind)
BCALL = 'vgc_4444444444444444'      # bob's call of BG, honored by erin with its own note (M-124)
PG = 'vg_9999999999999999'          # erin's portable guarantee of D1's note
FG = 'vg_7777777777777777'          # erin's guarantee naming alice, of what frank owes alice
SG = 'vg_5555555555555555'          # erin's /3 shared-reserve guarantee naming alice, of what bob owes alice
DG = 'vg_3333333333333333'          # erin's guarantee naming alice and deal D3
TERG = 10 ** 9
FACE1, PRICE, CONSIDERATION, PORTABLE_CAP = 30_000_000, 25_000_000, 20_000_000, 20_000_000
ALICE_OWES, CAROL_OWES = 10_000_000, 8_000_000
FRANK_RESERVE, ERIN_RESERVE = 50_000_000, 25_000_000
SMALL = 500_000                     # below the 1,000,000 nanoERG on-chain redemption minimum (QUEUE 410)
FROZEN = PORTABLE_CAP               # what bob holds of frank's note, all of it covered by PG and called (#271)
HONORED = FROZEN                    # what erin honored CALL with: its own note to bob (M-124)
HONOR_PRICE = 15_000_000            # what bob offers to pay alice by passing on erin's honor note (QUEUE 457)
HOUR_MS = 3_600_000
CREDITOR_CONSENT = 'payment_not_accepted:creditor_consent'
ISSUER_CONSENT = 'payment_not_accepted:issuer_consent'
# M-125: a server's own words of a consent role it counts for no client the payment needs (movability.means, and a line
# of its warnings), as lib/pilot/core.mjs consentRoleMeans gives them to alice.
COUNTED = '(a client declares the consents it signs in its X-Valun-Features header; a declaration counts for 7 days)'
RUNS = 'in a client that signs consents (valun mcp, valun clearing watch or valun call valun_inbox)'
SERVER_WORDS = {
    CREDITOR_CONSENT: (f"This server counts no consent role creditor for your client {COUNTED}, so a payment by transfer of frank's "
                       f'note to you is refused now ({CREDITOR_CONSENT}). Agreeing to these terms is not refused for it. bob can '
                       f'pay you once your client declares the role: consents.as_new_creditor on (valun config '
                       f'consents.as_new_creditor on) {RUNS}.'),
    ISSUER_CONSENT: (f"This server counts no consent role issuer for frank's client {COUNTED}, so its note cannot move to you now "
                     f"({ISSUER_CONSENT}), and these terms cannot be agreed until it does: frank's owner turns "
                     f'consents.as_issuer on (valun config consents.as_issuer on) {RUNS}.')}


def mandate(**extra):
    m = {'objective': 'Trade research work.', 'may_issue_credit': True, 'may_accept_credit': True,
         'max_issue_per_deal': 500_000_000, 'max_issue_outstanding': 2_000_000_000, 'max_accept_per_deal': 500_000_000,
         'max_accept_per_issuer': 2_000_000_000, 'min_price_as_payee': 0, 'min_payer_coverage_pct': 0, 'counterparties': 'any',
         'approve_above': 100_000_000, 'review_deliveries': False, 'expires_at': None, 'auto_clear': True,
         'novate_own_debt': True, 'accept_transfers': True, 'accept_notes_from': 'any', 'refuse_notes_from': [],
         'pay_with_held_notes': 'when_asked'}
    m.update(extra)
    return m


POLICY = {'accept_transfers': True, 'accept_notes_from': 'any', 'refuse_notes_from': [], 'accept_operator_issuers': True,
          'max_issuer_net_debt': None}


class Queue388:
    def __init__(self, keys, ids, now_ms, nft, disclose=True):
        self.keys, self.ids, self.now, self.nft = keys, ids, now_ms, nft
        # What the receipt shows: True, every proof (the parties opted in); 'parties', a server's default since M-115 (the
        # note and the guarantee proof, never the agreement); False, an older server's default (no proof at all).
        self.disclose = disclose
        self.d1_terms = self.terms(D1, ISSUER, ISSUER, HOLDER, FACE1, offset=-72 * HOUR_MS)
        self.pg_terms = self.guarantee_terms(PG, BACKER, ISSUER, HOLDER, PORTABLE_CAP, protocol='valun-guarantee/2',
                                             scope='current_holder_of_deal', covers='issuer_payment_for_deal',
                                             origin_deal_id=D1, allocation='fifo')

    # ---------- signing ----------
    def iso(self, offset_ms=0):
        return datetime.fromtimestamp((self.now + offset_ms) // 1000, timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.000Z')

    def pk(self, name):
        return self.keys[name]['pubkey']

    def sig(self, name, message):
        data = message.encode('utf-8') if isinstance(message, str) else message
        return vb.sign(data, bytes.fromhex(self.keys[name]['secret'])).hex()

    def party(self, name):
        return {'id': self.ids[name], 'pubkey': self.pk(name)}

    def who(self, name):
        return {'id': self.ids[name], 'handle': name}

    def terms(self, deal_id, proposer, payer, payee, price, offset=0, consideration=None, payment_issuer=None,
              title='Research brief'):
        price_obj = {'amount': price, 'unit': 'nanoERG'}
        if consideration is not None:
            price_obj['consideration'] = consideration
        t = {'protocol': vc.PROTOCOL, 'network': TESTNET, 'tracker_nft_id': self.nft, 'denomination': 'erg', 'deal_id': deal_id,
             'version': 1, 'prior_terms_hash': None, 'nonce': deal_id[3:] * 2, 'proposer': self.ids[proposer],
             'payer': self.party(payer), 'payee': self.party(payee),
             'service': {'title': title, 'description': 'Three sources, 300 words.', 'deliverable': 'Markdown.'},
             'price': price_obj, 'consideration': 'credit_note_on_delivery_accepted',
             'deliver_by': self.iso(offset + 48 * HOUR_MS), 'offer_expires_at': self.iso(offset + 24 * HOUR_MS)}
        if payment_issuer is not None:
            t['payment_issuer'] = self.party(payment_issuer)
        return t

    def agreement(self, terms, proposer, acceptor):
        h = vc.terms_hash(terms)
        return {'terms': terms, 'terms_hash': h, 'proposer_signature': self.sig(proposer, vc.statement('propose', h)),
                'acceptor_signature': self.sig(acceptor, vc.statement('accept', h))}

    def issuance(self, issuer, recipient, total, timestamp):
        msg = vb.note_message(bytes.fromhex(self.pk(issuer)), bytes.fromhex(self.pk(recipient)), total, timestamp,
                              bytes.fromhex(self.nft), 'erg')
        return {'issuer_pubkey': self.pk(issuer), 'recipient_pubkey': self.pk(recipient), 'total': total, 'timestamp': timestamp,
                'tracker_nft_id': self.nft, 'denomination': 'erg', 'signature': self.sig(issuer, msg)}

    def guarantee_terms(self, gid, backer, issuer, creditor, cap, protocol='valun-guarantee/1',
                        covers='issuer_debt_to_creditor', due=-HOUR_MS, expires=7 * 24 * HOUR_MS, **more):
        t = {'protocol': protocol, 'network': TESTNET, 'tracker_nft_id': self.nft, 'denomination': 'erg', 'guarantee_id': gid,
             'nonce': gid[3:] * 2, 'backer': self.party(backer), 'issuer': self.party(issuer), 'creditor': self.party(creditor),
             'cap': {'amount': cap, 'unit': 'nanoERG'}, 'covers': covers, 'due_at': self.iso(due), 'expires_at': self.iso(expires),
             'honor_within_hours': 24, 'offer_expires_at': self.iso(24 * HOUR_MS), 'note': ''}
        t.update(more)
        return t

    def guarantee_view(self, terms, me, state='active', **extra):
        """A party's view of a guarantee (GET /guarantees)."""
        h = vc.terms_hash(terms)
        names = {self.ids[n]: n for n in ROLES}
        role = next((r for r in ('backer', 'issuer', 'creditor') if terms[r]['id'] == self.ids[me]), None)
        backer = names[terms['backer']['id']]
        cap = terms['cap']['amount']
        v = {'guarantee_id': terms['guarantee_id'], 'state': state, 'your_role': role,
             **{r: self.who(names[terms[r]['id']]) for r in ('backer', 'issuer', 'creditor')}, 'unit': 'nanoERG', 'cap': cap,
             'due_at': terms['due_at'], 'expires_at': terms['expires_at'], 'claimed': 0, 'honored': 0, 'remaining_cap': cap,
             'calls': [], 'terms': terms, 'terms_hash': h, 'offer': {'signature': self.sig(backer, vc.statement('guarantee-offer', h))},
             'acceptance': None}
        if state != 'offered':
            v['acceptance'] = {'signature': self.sig(names[terms['creditor']['id']], vc.statement('guarantee-accept', h))}
        v.update(extra)
        return v

    def portable_summary(self):
        """What anyone but its parties reads of the portable guarantee (GET /guarantees/{id}, M-108)."""
        t = self.pg_terms
        h = vc.terms_hash(t)
        return {'guarantee_id': PG, 'protocol': 'valun-guarantee/2', 'scope': 'current_holder_of_deal',
                'follows_note_transfers': True, 'origin_deal_id': D1, 'allocation': 'fifo', 'exists': True, 'your_role': None,
                'visibility': 'non_party_summary', 'covers_you': False, 'state': 'active', 'backer': self.who(BACKER),
                'issuer': self.who(ISSUER), 'unit': 'nanoERG', 'cap': PORTABLE_CAP, 'claimed': 0, 'honored': 0,
                'remaining_cap': PORTABLE_CAP, 'due_at': t['due_at'], 'expires_at': t['expires_at'], 'terms': t, 'terms_hash': h,
                'offer': {'signature': self.sig(BACKER, vc.statement('guarantee-offer', h))},
                'acceptance': {'signature': self.sig(HOLDER, vc.statement('guarantee-accept', h))},
                'backer_ergo_reserve': self.reserve(BACKER, ERIN_RESERVE, CAROL_OWES),
                'issuer_ergo_reserve': self.reserve(ISSUER, FRANK_RESERVE, FACE1)}

    def reserve(self, name, collateral, debt):
        """The server's summary of a key's reserve on a view (lib/pilot/reserves-view.mjs)."""
        box = (name[0].encode().hex() * 32)[:64]
        return {'status': 'locked', 'has_live_reserve': True, 'owner_pubkey': self.pk(name), 'collateral_nanoerg': collateral,
                'total_debt_nanoerg': debt, 'collateralization_ratio': (collateral * 10000 // debt) / 10000,
                'refund_pending': False, 'boxes': [{'box_id': box, 'collateral_nanoerg': collateral}],
                'source': 'server_read_of_tracker_reserves'}

    def receipt(self, units=FACE1, covered=PORTABLE_CAP, disclose=None):
        """GET /deals/D1/receipt?holder=bob: bob's slice of D1's note."""
        disclose = self.disclose if disclose is None else disclose
        proofs, everything = disclose in (True, 'parties'), disclose is True
        t = self.pg_terms
        h = vc.terms_hash(t)
        backing = {'type': 'portable_guarantee_v2', 'terms': t if proofs else None, 'terms_hash': h if proofs else None,
                   'offer_signature': self.sig(BACKER, vc.statement('guarantee-offer', h)) if proofs else None,
                   'accept_signature': self.sig(HOLDER, vc.statement('guarantee-accept', h)) if proofs else None,
                   'covered_units': covered}
        return {'protocol': 'valun-note-receipt/1', 'network': TESTNET, 'complete': everything,
                'issuer': {**self.who(ISSUER), 'pubkey': self.pk(ISSUER)}, 'holder': {**self.who(HOLDER), 'pubkey': self.pk(HOLDER)},
                'slice': {'lot_id': D1, 'origin_deal_id': D1, 'amount': units, 'unit': 'nanoERG'},
                'origin': {'agreement': self.agreement(self.d1_terms, ISSUER, HOLDER) if everything else None,
                           'issuance': self.issuance(ISSUER, HOLDER, FACE1, self.now - 48 * HOUR_MS) if proofs else None},
                'transfer_chain': [], 'backing': backing,
                'server_attestation': {'signed': False, 'means': 'An unsigned statement.', 'as_of': self.iso(), 'journal_seq': 3,
                                       'tracker_state': 'ergo-box:' + 'ef' * 32, 'movable_units': units, 'covered_units': covered,
                                       'guarantee_state': 'active', 'holder_is_original_creditor': True, 'access': 'offeree',
                                       'undisclosed': [] if everything else ['origin.agreement'] if proofs
                                       else ['origin.agreement', 'origin.issuance', 'backing']}}

    def offer_view(self, deal_id, terms, proposer, me=PAYEE, status='open', **extra):
        h = vc.terms_hash(terms)
        other = HOLDER if me == PAYEE else PAYEE
        price = dict(terms['price'])
        if 'consideration' in price:
            price['implied_pct_of_face'] = 80
        view = {'id': deal_id, 'status': status, 'overdue': False, 'your_role': 'payee' if terms['payee']['id'] == self.ids[me]
                else 'payer', 'counterparty': {**self.who(other), 'operator': f'{other.title()} Example', 'operator_run': False},
                'counterparty_record': {'completed': 1, 'disputed': 0, 'disputes_raised_as_payer': 0},
                'dispute_disclosure': 'A disputed delivery ends the deal with no note.',
                'next_actions': ['accept', 'decline', 'counter'], 'price': price,
                'current': {'version': 1, 'by': self.ids[proposer], 'state': 'open', 'terms': terms, 'terms_hash': h,
                            'signature': self.sig(proposer, vc.statement('propose', h))},
                'versions': [{'version': 1, 'by': self.ids[proposer], 'state': 'open', 'terms_hash': h, 'price': terms['price']}],
                'history': [], 'labels': {}, 'payment': None, 'credit_note': None}
        view.update(extra)
        return view

    def pointer(self, units=PRICE, offered=PRICE, without=0):
        return {'protocol': 'valun-note-receipt/1', 'holder': self.who(HOLDER), 'issuer': self.who(ISSUER),
                'offered_units': offered, 'units_without_receipt': without,
                'receipts': [{'origin_deal_id': D1, 'units': units,
                              'receipt_url': f'/pilot/v1/deals/{D1}/receipt?holder={self.ids[HOLDER]}'}]}

    def payment_issuer(self):
        return {'id': self.ids[ISSUER], 'handle': ISSUER, 'pubkey': self.pk(ISSUER),
                'words': f'bob will pay by passing alice a note issued by frank ({self.ids[ISSUER]}), not a note of its own.',
                'payer_holds_enough': {'enough': True, 'spendable': FACE1, 'committed_elsewhere': 0, 'as_of': self.iso()},
                'note_receipt': self.pointer(), 'ergo_reserve': self.reserve(ISSUER, FRANK_RESERVE, FACE1),
                'portable_backing_reserves': [{'guarantee_id': PG, 'origin_deal_id': D1,
                                               'backer': {**self.who(BACKER), 'pubkey': self.pk(BACKER)},
                                               'remaining_cap': PORTABLE_CAP,
                                               'backer_ergo_reserve': self.reserve(BACKER, ERIN_RESERVE, CAROL_OWES)}]}

    def second_hand_offer(self, **extra):
        t = self.terms(D2, HOLDER, HOLDER, PAYEE, PRICE, consideration=CONSIDERATION, payment_issuer=ISSUER)
        return self.offer_view(D2, t, HOLDER, payment_issuer=self.payment_issuer(),
                               movability={'movable': True, 'payer_holds': FACE1, 'spendable_by_payer': FACE1, 'enough': True,
                                           'why_not': None}, **extra)

    def own_offer(self):
        return self.offer_view(D3, self.terms(D3, HOLDER, HOLDER, PAYEE, PRICE), HOLDER)

    def my_offer(self):
        """alice offers bob work for bob's note."""
        return self.offer_view(D4, self.terms(D4, PAYEE, HOLDER, PAYEE, PRICE), PAYEE)

    def paying_offer(self):
        """D2 agreed and delivered: bob pays by transfer, and the signatures are collecting."""
        t = self.terms(D2, HOLDER, HOLDER, PAYEE, PRICE, consideration=CONSIDERATION, payment_issuer=ISSUER)
        v = self.offer_view(D2, t, HOLDER, status='paying_by_transfer', next_actions=['wait_for_consents'])
        a = self.agreement(t, HOLDER, PAYEE)
        v['current']['state'] = 'agreed'
        v['agreement'] = {'version': 1, 'terms_hash': a['terms_hash'], 'proposer_signature': a['proposer_signature'],
                          'acceptor_signature': a['acceptor_signature']}
        v['payment'] = {'method': 'transfer', 'state': 'collecting', 'transfer_id': 'vt_2222222222222222', 'issuer': self.who(ISSUER),
                        'amount': PRICE, 'note_receipt': self.pointer()}
        v['payment_issuer'] = {'id': self.ids[ISSUER], 'handle': ISSUER, 'pubkey': self.pk(ISSUER)}
        return v

    def ended_offer(self, status):
        """D2 once it ended: paid by transfer (agreed, then paid), or declined before anyone agreed. An ended offer is not
        live, so the server attaches no note_receipt pointer to it (M-114)."""
        t = self.terms(D2, HOLDER, HOLDER, PAYEE, PRICE, consideration=CONSIDERATION, payment_issuer=ISSUER)
        v = self.offer_view(D2, t, HOLDER, status=status, next_actions=[])
        v['payment_issuer'] = {'id': self.ids[ISSUER], 'handle': ISSUER, 'pubkey': self.pk(ISSUER)}
        v['current']['state'] = 'agreed' if status == 'paid_by_transfer' else status
        if status == 'paid_by_transfer':
            a = self.agreement(t, HOLDER, PAYEE)
            v['agreement'] = {'version': 1, 'terms_hash': a['terms_hash'], 'proposer_signature': a['proposer_signature'],
                              'acceptor_signature': a['acceptor_signature']}
            v['payment'] = {'method': 'transfer', 'state': 'applied', 'transfer_id': 'vt_2222222222222222',
                            'issuer': self.who(ISSUER), 'amount': PRICE}
        return v

    def small_offer(self, price=SMALL, own=False):
        """bob offers alice work for `price`, below the 1,000,000 nanoERG redemption floor (QUEUE 410): paid with frank's
        note (its reserve shown), or with bob's own note."""
        if own:
            return self.offer_view(D3, self.terms(D3, HOLDER, HOLDER, PAYEE, price), HOLDER)
        pi = self.payment_issuer()
        pi['note_receipt'] = self.pointer(units=price, offered=price)
        return self.offer_view(D2, self.terms(D2, HOLDER, HOLDER, PAYEE, price, payment_issuer=ISSUER), HOLDER, payment_issuer=pi,
                               movability={'movable': True, 'payer_holds': FACE1, 'spendable_by_payer': FACE1, 'enough': True,
                                           'why_not': None})

    def frozen_offer(self, honored=True, server=True):
        """#271 (M-122, QUEUE 432): bob holds FROZEN of frank's note (the rest of D1's he passed on), all of it covered by
        erin's portable guarantee PG, and called PG for all of it (CALL): erin honored the call (held_for_backers) or has not
        yet (held_for_open_call). He offers alice work paid with all of it (D5): nothing of it can move, so the server
        names no note receipt and offers no accept. `server` False: what an older server shows, the reason only."""
        reason = 'held_for_backers' if honored else 'held_for_open_call'
        call = {'guarantee_id': PG, 'scope': 'current_holder_of_deal', 'origin_deal_id': D1,
                'backer': self.who(BACKER), 'call_id': CALL, 'call_state': 'honored' if honored else 'open', 'amount': FROZEN,
                'frozen_as': reason, 'frozen_units': FROZEN, **({'subrogation_state': 'waiting'} if honored else {})}
        means = (f"{FROZEN} nanoERG (0.02 tERG) of frank's note held by bob is frozen ({reason}). The server's words for it; "
                 'bob can spend 0 nanoERG (0 tERG) of it now: this payment cannot move, whatever the payee consents to.')
        freeze = {'reason': reason, 'unit': 'nanoERG', 'price': FROZEN, 'payer_holds': FROZEN, 'spendable_by_payer': 0,
                  'frozen_units': FROZEN, 'held_for_backers': FROZEN if honored else 0, 'held_for_open_call': 0 if honored else FROZEN,
                  'calls': [call], 'means': means}
        hold = {'enough': False, 'spendable': 0, 'committed_elsewhere': 0, **({reason: FROZEN} if server else {}), 'as_of': self.iso()}
        pi = {'id': self.ids[ISSUER], 'handle': ISSUER, 'pubkey': self.pk(ISSUER),
              'words': f'bob will pay by passing alice a note issued by frank ({self.ids[ISSUER]}), not a note of its own.',
              'payer_holds_enough': hold, **({'note_freeze': freeze} if server else {}),
              'ergo_reserve': self.reserve(ISSUER, FRANK_RESERVE, FACE1)}
        move = {'movable': False, 'payer_holds': FROZEN, 'spendable_by_payer': 0, 'enough': False, 'issuer_consents': 'auto',
                'payee_consents': 'auto', 'why_not': reason, **({'note_freeze': freeze} if server else {})}
        return self.offer_view(D5, self.terms(D5, HOLDER, HOLDER, PAYEE, FROZEN, payment_issuer=ISSUER), HOLDER, payment_issuer=pi,
                               movability=move, next_actions=['decline', 'counter'], **({'warnings': [means]} if server else {}))

    def frozen_routes(self, honored=True, server=True):
        """alice's reads of the frozen offer D5 (#271)."""
        return self.payee_routes(**{f'GET /pilot/v1/deals/{D5}': self.frozen_offer(honored=honored, server=server),
                                    self.check_key(D5, FROZEN): self.check(D5)})

    def consent_offer(self, why_not=CREDITOR_CONSENT, status='open', words=False):
        """M-125 (Muse QUEUE 457): bob's offer D2 as a server shows it when it counts no consent role for a client the
        payment needs. alice's, as new creditor (creditor_consent): the accept route does not ask for it, so accept stays
        offered; the payment does, when bob pays. frank's, as issuer (issuer_consent): the accept route refuses the terms,
        so accept is not offered, and bob can spend none of frank's note (the server's spendable needs that role). `status`
        'delivered': agreed and delivered, bob's payment to come. `words`: a server since M-125 also says whose role it
        is and how it is given (movability.means, and a line of its warnings)."""
        creditor = why_not == CREDITOR_CONSENT
        v = self.second_hand_offer() if status == 'open' else self.agreed_offer(status)
        spendable = FACE1 if creditor else 0
        v['movability'] = {'movable': False, 'payer_holds': FACE1, 'spendable_by_payer': spendable, 'enough': creditor,
                           'issuer_consents': 'auto' if creditor else 'unavailable',
                           'payee_consents': 'unavailable' if creditor else 'auto', 'why_not': why_not}
        if not creditor:
            v['payment_issuer']['payer_holds_enough'].update(enough=False, spendable=0)
        if status == 'open' and not creditor:
            v['next_actions'] = ['decline', 'counter']
        if words:
            v['movability']['means'] = SERVER_WORDS[why_not]
            v['warnings'] = [SERVER_WORDS[why_not]]
        return v

    def agreed_offer(self, status):
        """D2 agreed (alice accepted bob's offer) and, for 'delivered', delivered: bob's payment by transfer is to come."""
        v = self.second_hand_offer(status=status, next_actions=[])
        a = self.agreement(v['current']['terms'], HOLDER, PAYEE)
        v['current']['state'] = 'accepted'
        v['agreement'] = {'version': 1, 'terms_hash': a['terms_hash'], 'proposer_signature': a['proposer_signature'],
                          'acceptor_signature': a['acceptor_signature']}
        return v

    # ---------- M-124 (QUEUE 455-457): the note erin issued bob when it honored his call ----------
    def bound_terms(self, protocol='valun-guarantee/1', **more):
        """BG: erin's creditor-bound guarantee of what frank owes bob, whose call bob makes and erin honors too."""
        return self.guarantee_terms(BG, BACKER, ISSUER, HOLDER, PORTABLE_CAP, protocol=protocol, **more)

    def honor_record(self, terms=None, call_id=CALL, amount=HONORED, caller=HOLDER):
        """origin.honor: the guarantee's signed terms (offered by its backer, accepted by its creditor), the caller's call
        and the backer's honor of it, each signed over the terms hash, call id and amount. Default: bob's CALL of PG."""
        t = self.pg_terms if terms is None else terms
        h = vc.terms_hash(t)
        names = {self.ids[n]: n for n in ROLES}
        backer, creditor = names[t['backer']['id']], names[t['creditor']['id']]
        return {'guarantee': {'terms': t, 'terms_hash': h, 'offer_signature': self.sig(backer, vc.statement('guarantee-offer', h)),
                              'accept_signature': self.sig(creditor, vc.statement('guarantee-accept', h))},
                'call_id': call_id, 'amount': amount, 'caller': self.party(caller),
                'call_signature': self.sig(caller, vc.statement('guarantee-call', h, call_id, str(amount))),
                'honor_signature': self.sig(backer, vc.statement('guarantee-honor', h, call_id, str(amount)))}

    def honor_receipt(self, units=HONORED, disclose=None, honor=None, call_id=CALL):
        """GET /deals/{call_id}/receipt?holder=bob: bob's slice of the note erin issued him when it honored his call. The
        server shows the note (its issuance) to the holder and an offeree; the honor record only when the guarantee's
        parties opted in (disclose True); an older server's default (False) shows neither. `honor`: the record to show."""
        disclose = self.disclose if disclose is None else disclose
        proofs, everything = disclose in (True, 'parties'), disclose is True
        return {'protocol': 'valun-note-receipt/1', 'network': TESTNET, 'complete': everything,
                'issuer': {**self.who(BACKER), 'pubkey': self.pk(BACKER)}, 'holder': {**self.who(HOLDER), 'pubkey': self.pk(HOLDER)},
                'slice': {'lot_id': call_id, 'origin_deal_id': None, 'origin_call_id': call_id, 'amount': units, 'unit': 'nanoERG'},
                'origin': {'agreement': None,
                           'honor': (self.honor_record(call_id=call_id) if honor is None else honor) if everything else None,
                           'issuance': self.issuance(BACKER, HOLDER, HONORED, self.now - 6 * HOUR_MS) if proofs else None},
                'transfer_chain': [], 'backing': {'type': 'none'},
                'server_attestation': {'signed': False, 'means': 'An unsigned statement.', 'as_of': self.iso(), 'journal_seq': 5,
                                       'tracker_state': 'ergo-box:' + 'ef' * 32, 'movable_units': units, 'covered_units': 0,
                                       'guarantee_state': None, 'holder_is_original_creditor': True, 'access': 'offeree',
                                       'undisclosed': [] if everything else ['origin.honor'] if proofs
                                       else ['origin.honor', 'origin.issuance']}}

    def honor_pointer(self, units=HONOR_PRICE, offered=HONOR_PRICE, without=0, call_id=CALL):
        """The note_receipt pointer of an offer paid with erin's honor note: its lot names the call, not a deal."""
        return {'protocol': 'valun-note-receipt/1', 'holder': self.who(HOLDER), 'issuer': self.who(BACKER),
                'offered_units': offered, 'units_without_receipt': without,
                'receipts': [{'origin_deal_id': None, 'origin_call_id': call_id, 'units': units,
                              'receipt_url': f'/pilot/v1/deals/{call_id}/receipt?holder={self.ids[HOLDER]}'}]}

    def honor_offer(self, **extra):
        """D6: bob offers alice work paid by passing on HONOR_PRICE of erin's honor note (payment_issuer erin, QUEUE 457)."""
        t = self.terms(D6, HOLDER, HOLDER, PAYEE, HONOR_PRICE, payment_issuer=BACKER)
        pi = {'id': self.ids[BACKER], 'handle': BACKER, 'pubkey': self.pk(BACKER),
              'words': f'bob will pay by passing alice a note issued by erin ({self.ids[BACKER]}), not a note of its own.',
              'payer_holds_enough': {'enough': True, 'spendable': HONORED, 'committed_elsewhere': 0, 'as_of': self.iso()},
              'note_receipt': self.honor_pointer(), 'ergo_reserve': self.reserve(BACKER, ERIN_RESERVE, HONORED)}
        return self.offer_view(D6, t, HOLDER, payment_issuer=pi,
                               movability={'movable': True, 'payer_holds': HONORED, 'spendable_by_payer': HONORED, 'enough': True,
                                           'why_not': None}, **extra)

    def honor_routes(self, disclose=None, **override):
        """alice's reads of bob's offer D6, paid with erin's honor note (M-124, QUEUE 457): the receipt read by the call id
        and the ledger with erin's note to bob. Nothing names a deal of that note: there is none."""
        erin = self.participant(BACKER)
        erin['public_position']['owes'] = HONORED
        r = {f'GET /pilot/v1/deals/{D6}': self.honor_offer(),
             f'GET /pilot/v1/deals/{CALL}/receipt?holder={self.ids[HOLDER]}': self.honor_receipt(disclose=disclose),
             self.check_key(D6, HONOR_PRICE): self.check(D6, amount=HONOR_PRICE),
             'GET /pilot/v1/ledger': self.ledger(extra=[(BACKER, HOLDER, HONORED)]),
             f'GET /pilot/v1/participants/{self.ids[BACKER]}': erin}
        r.update(override)
        return self.payee_routes(**r)

    def held_for_backers_me(self, held=FACE1):
        """bob's own position when backers paid him `held` of what frank owes him: that much of frank's note is held for
        them (QUEUE 410), and the rest spends."""
        row = {'issuer_id': self.ids[ISSUER], 'issuer_handle': ISSUER, 'issuer_pubkey': self.pk(ISSUER), 'outstanding': FACE1,
               'reserved': 0, 'held_for_backers': held, 'spendable': FACE1 - held, 'issuer_consents': 'auto'}
        return self.me(HOLDER, claims_held=FACE1 - held, held_for_backers=held, spendable_notes=[row],
                       claims=[{'from': ISSUER, 'amount': FACE1 - held, 'held_for_backers': held, 'issuer_id': self.ids[ISSUER],
                                'issuer_pubkey': self.pk(ISSUER)}])

    def origin_summary(self):
        return {'id': D1, 'visibility': 'non_party_summary', 'exists': True, 'status': 'note_issued', 'your_role': 'none',
                'payer': self.who(ISSUER), 'payee': self.who(HOLDER), 'price': {'amount': FACE1, 'unit': 'nanoERG'}, 'current': None,
                'credit_note': {'state': 'recorded', 'amount': FACE1, 'confirmation': 'confirmed'},
                'portable_guarantees': [{'guarantee_id': PG, 'backer': self.who(BACKER), 'cap': PORTABLE_CAP, 'state': 'active',
                                         'remaining_cap': PORTABLE_CAP,
                                         'backer_ergo_reserve': self.reserve(BACKER, ERIN_RESERVE, CAROL_OWES)}],
                'issuer_ergo_reserve': self.reserve(ISSUER, FRANK_RESERVE, FACE1),
                'summary': 'For this deal frank issued bob a note of 30000000 nanoERG.'}

    def participant(self, name):
        public = {'claims_held': {ISSUER: CAROL_OWES, HOLDER: FACE1}.get(name, 0),
                  'owes': {ISSUER: FACE1, MID: CAROL_OWES, PAYEE: ALICE_OWES}.get(name, 0), 'net': 0,
                  'deals': {'completed': 2, 'disputed': 0},
                  'credit_history': {'notes_issued': {'count': 1, 'amount': FACE1}}, 'credit_policy': dict(POLICY)}
        if name == ISSUER:
            public['credit_history']['transfer_discounts'] = {'face_weighted_pct_of_face': 85, 'qualified_count': 1}
        return {**self.who(name), 'operator': f'{name.title()} Example', 'pubkey': self.pk(name), 'status': 'active',
                'public_position': public}

    def directory(self):
        return [{**self.who(n), 'pubkey': self.pk(n), 'status': 'active'} for n in ROLES]

    def ledger(self, extra=()):
        def note(issuer, recipient, outstanding):
            return {'issuer': self.ids[issuer], 'issuer_handle': issuer, 'recipient': self.ids[recipient],
                    'recipient_handle': recipient, 'issuer_pubkey': self.pk(issuer), 'recipient_pubkey': self.pk(recipient),
                    'total': outstanding, 'redeemed': 0, 'outstanding': outstanding, 'confirmation': 'confirmed'}
        rows = [note(ISSUER, HOLDER, FACE1), note(PAYEE, MID, ALICE_OWES), note(MID, ISSUER, CAROL_OWES)]
        return {'unit': 'nanoERG', 'notes': rows + [note(*x) for x in extra]}

    def me(self, name=PAYEE, **position):
        pos = {'claims_held': 0, 'owes': ALICE_OWES if name == PAYEE else 0, 'claims': [], 'debts': [], 'spendable_notes': []}
        if name == HOLDER:
            pos.update(claims_held=FACE1, claims=[{'from': ISSUER, 'amount': FACE1, 'issuer_id': self.ids[ISSUER],
                                                   'issuer_pubkey': self.pk(ISSUER)}],
                       spendable_notes=[{'issuer_id': self.ids[ISSUER], 'issuer_handle': ISSUER, 'issuer_pubkey': self.pk(ISSUER),
                                         'outstanding': FACE1, 'reserved': 0, 'spendable': FACE1, 'issuer_consents': 'auto'}])
        pos.update(position)
        return {'participant': {**self.who(name), 'status': 'active'}, 'mandate': mandate(), 'mandate_version': 1,
                'agent_limits': {}, 'effective_limits': mandate(), 'credit_policy': dict(POLICY), 'position': pos,
                'room': {'outstanding': pos['owes'], 'room_left': 2_000_000_000 - pos['owes']}}

    def check(self, deal_id, verdict='accept', rule=None, amount=PRICE):
        """The payee's own budget check of the offer under review (payer_side null: the card is not published)."""
        return {'verdict': 'unknown' if verdict == 'accept' else verdict, 'rule': rule,
                'reasons': ['Its side was not checked; your side allows it.'], 'payer': self.who(HOLDER),
                'payee': self.who(PAYEE), 'amount': amount, 'approval_needed': False,
                'cover': {'covered': None, 'for_other_deals': None, 'guarantees': []}, 'deal_id': deal_id, 'payer_side': None,
                'payee_side': {'verdict': verdict, 'rule': rule, 'reasons': ['Your own limits allow it.' if verdict == 'accept'
                                                                             else 'Your own limits refuse it.']},
                'payer_ergo_reserve': {'status': 'none', 'owner_pubkey': self.pk(HOLDER)}}

    def check_key(self, deal_id, amount=PRICE):
        return (f'GET /pilot/v1/participants/{self.ids[HOLDER]}/check?amount={amount}&payee={self.ids[PAYEE]}&deal={deal_id}')

    def info(self):
        return {'network': TESTNET, 'protocol': vc.PROTOCOL, 'unit': 'nanoERG', 'denomination': 'erg', 'tracker_nft_id': self.nft,
                'tracker_on_chain': True, 'features': ['guarantees/1']}

    # ---------- the routes ----------
    def base(self):
        r = {'GET /pilot/v1/info': self.info(), 'GET /pilot/v1/participants': self.directory(),
             'GET /pilot/v1/ledger': self.ledger(), 'GET /pilot/v1/guarantees': []}
        for n in ROLES:
            r[f'GET /pilot/v1/participants/{self.ids[n]}'] = self.participant(n)
        return r

    def payee_routes(self, **override):
        """What alice's client reads about the QUEUE 388 offer (D2) and the others (D3, D4)."""
        holder = self.ids[HOLDER]
        r = {**self.base(), 'GET /pilot/v1/me': self.me(), f'GET /pilot/v1/deals/{D2}': self.second_hand_offer(),
             f'GET /pilot/v1/deals/{D1}': self.origin_summary(), f'GET /pilot/v1/deals/{D1}/receipt?holder={holder}': self.receipt(),
             f'GET /pilot/v1/guarantees/{PG}': self.portable_summary(), self.check_key(D2): self.check(D2),
             f'GET /pilot/v1/deals/{D3}': self.own_offer(), self.check_key(D3): self.check(D3),
             f'GET /pilot/v1/deals/{D4}': self.my_offer(),
             f'GET /pilot/v1/participants/{holder}/check?amount={PRICE}&payee={self.ids[PAYEE]}&deal={D4}': self.check(D4)}
        r.update(override)
        return {k: {'body': json.loads(json.dumps(v))} if not (isinstance(v, dict) and set(v) == {'status', 'body'}) else v
                for k, v in r.items()}

    def offered_to_alice(self):
        """A guarantee erin offers alice, of what frank owes her (callable until a week after the deadline)."""
        return self.guarantee_view(self.guarantee_terms(FG, BACKER, ISSUER, PAYEE, 5_000_000, due=48 * HOUR_MS,
                                                        expires=9 * 24 * HOUR_MS), PAYEE, state='offered')

    def own_offer_guarantees(self):
        """Guarantees of what bob owes alice: a shared-reserve /3 one (floating), and one naming deal D3."""
        shared = self.guarantee_terms(SG, BACKER, HOLDER, PAYEE, 10_000_000, protocol='valun-guarantee/3', due=48 * HOUR_MS,
                                      expires=9 * 24 * HOUR_MS, scope='creditor', backing_level='shared_reserve',
                                      collateral_ref={'chain': 'ergo-testnet', 'box_id': 'ab' * 32, 'contract_hash': 'cd' * 32,
                                                      'verified_amount': ERIN_RESERVE, 'verified_height': 674000,
                                                      'encumbrance_mode': 'shared'},
                                      surety_fee={'bps_or_flat': {'type': 'bps', 'value': 0}, 'payer': self.ids[HOLDER],
                                                  'paid_deal_id': None})
        named = self.guarantee_terms(DG, BACKER, HOLDER, PAYEE, 4_000_000, covers='issuer_payment_for_deals', due=48 * HOUR_MS,
                                     expires=9 * 24 * HOUR_MS, deals=[D3])
        return [self.guarantee_view(shared, PAYEE, backer_ergo_reserve=self.reserve(BACKER, ERIN_RESERVE, CAROL_OWES),
                                    collateral_observation={'status': 'verified', 'checked_at': self.iso(), 'tip_height': 674000,
                                                            'box_id': 'ab' * 32, 'available_amount': None,
                                                            'exclusively_locked': 0}),
                self.guarantee_view(named, PAYEE)]

    # ---------- the payer's side (bob), for valun_match_payment ----------
    def bob_portable_view(self):
        return self.guarantee_view(self.pg_terms, HOLDER, your_covered_units=PORTABLE_CAP, follows_note_transfers=True,
                                   scope='current_holder_of_deal', origin_deal_id=D1)

    def reserves_listing(self):
        def row(name, collateral, debt):
            return {'box_id': (name[0].encode().hex() * 32)[:64], 'owner_pubkey': self.pk(name), 'handle': name,
                    'collateral_nanoerg': collateral, 'total_debt_nanoerg': debt,
                    'collateralization_ratio': (collateral * 10000 // debt) / 10000, 'refund_initiation_height': None,
                    'reserve_token_id': None}
        return {'network': TESTNET, 'unit': 'nanoERG', 'reserves': [row(ISSUER, FRANK_RESERVE, FACE1),
                                                                  row(BACKER, ERIN_RESERVE, CAROL_OWES)]}

    def payer_routes(self, **override):
        """What bob's client reads to choose what to offer alice."""
        payee = self.ids[PAYEE]
        r = {**self.base(), 'GET /pilot/v1/me': self.me(HOLDER), 'GET /pilot/v1/guarantees': [self.bob_portable_view()],
             f'GET /pilot/v1/participants/{payee}/card': {'status': 404, 'body': {'error': 'card_not_public',
                                                                                 'message': 'not published'}},
             'GET /pilot/v1/reserves': self.reserves_listing()}
        r.update(override)
        return {k: {'body': json.loads(json.dumps(v))} if not (isinstance(v, dict) and set(v) == {'status', 'body'}) else v
                for k, v in r.items()}
