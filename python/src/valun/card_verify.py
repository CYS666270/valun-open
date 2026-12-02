"""Offline checks of supplied card edges, and a read-only check against a pinned tracker on Ergo.

A packet proves only the edges the server includes. Its hashes bind the mandate's text and any committed public
state claims, not their authenticity; redemptions, balances and solvency require other evidence. A verified signed
mandate binds one agent key to the agent, the one it names: an edge is attributed to the agent through that key only
(key_bound); the other keys of anchor_proof.agent_pubkeys are the server's unsigned word (unproved_agent_pubkeys). No
helper signs or saves anything. The JavaScript client's verifyCardPacket (js/src/card.js) returns the same verdicts and
the same fields; spec/vectors/verifier-parity.json pins the two.

Wave 32 (Boardy #7): a card may carry agent_attestation, the agent's own signature (its key, basis-schnorr) over
card_attest_statement: valun-pilot/card-attest/1, its participant id, its key, the card hash, and the tracker box and
digest it read the card against ('unanchored' and 'none' when there was none). verify_card_packet checks it when present
and fails closed (invalid_agent_attestation) when it does not verify, names another card, or is signed by a key that is
not one of the card's agent_pubkeys; a card without one verifies as before, with agent_signed False. tracker_box_bound:
the attestation verified and names a tracker box and digest. tracker_commitment ({box_id, digest, confirmed_height}, the
server's unsigned word on its tracker when it served the card) is checked for its shape only (invalid_tracker_commitment).
"""
import re
import time

from . import audit, avl, records
from . import basis as vb
from .client import ValunError, canonical_strict, js_safe_int, sha256_hex

CARD_PROOF_PROTOCOL = 'valun-card-proof/1'
CARD_COMMITMENT_PROTOCOL = 'valun-card-commitment/1'
DEFAULT_EXPLORER = 'https://api-testnet.ergoplatform.com'
EXPLORER_LAG_HINT = ('if the public explorer lags /pilot/v1/chain, re-run with --node <ergo-node-url> '
                     'to read from an indexed Ergo node')
MANDATE_AUTHENTICITY = 'mandate authenticity'
# anchor_proof.agent_pubkeys is the server's unsigned list (the agent's current key and its earlier ones). A verified
# signed mandate binds the one key it names; nothing in a packet shows who holds any other (no signed key history).
KEY_OWNERSHIP = ('that agent_pubkeys a verified signed mandate does not name (unproved_agent_pubkeys: earlier or '
                 'unrelated keys) belong to this agent')
DOES_NOT_PROVE = (
    'that unlisted edges are absent',
    'redemptions or outstanding balances',
    MANDATE_AUTHENTICITY,
    KEY_OWNERSHIP,
    'solvency',
)
_HEX64 = re.compile(r'[0-9a-f]{64}')
_PUBKEY = re.compile(r'0[23][0-9a-f]{64}')
_DIGEST = re.compile(r'[0-9a-f]{66}')
_PID = re.compile(r'vp_[0-9a-f]{12}')
_SIG = re.compile(r'0[23][0-9a-f]{128}')
CARD_ATTEST_PREFIX = 'valun-pilot/card-attest/1'
CARD_ATTEST_PATH = '/pilot/v1/me/card-attest'


def card_attest_statement(participant_id, pubkey, card_hash, tracker_box_id=None, tracker_digest=None):
    """The statement an agent signs to attest its own budget card (WIRE-SPEC section 7):
    valun-pilot/card-attest/1, then one per line: participant_id, pubkey, card_hash, tracker_box_id (or 'unanchored')
    and tracker_digest (or 'none'). Each part must be of its shape (a participant id, a compressed key, a 64-hex hash,
    a 64-hex box id, a 66-hex AVL+ digest), so that no part can carry a line of its own: ValueError otherwise."""
    if not (isinstance(participant_id, str) and _PID.fullmatch(participant_id)):
        raise ValueError('participant_id is vp_ and 12 hex digits')
    if not (isinstance(pubkey, str) and _PUBKEY.fullmatch(pubkey)):
        raise ValueError('pubkey is a compressed public key (66 lowercase hex)')
    if not (isinstance(card_hash, str) and _HEX64.fullmatch(card_hash)):
        raise ValueError('card_hash is 64 lowercase hex')
    if tracker_box_id is not None and not (isinstance(tracker_box_id, str) and _HEX64.fullmatch(tracker_box_id)):
        raise ValueError('tracker_box_id is null or a box id (64 lowercase hex)')
    if tracker_digest is not None and not (isinstance(tracker_digest, str) and _DIGEST.fullmatch(tracker_digest)):
        raise ValueError('tracker_digest is null or an AVL+ digest (66 lowercase hex)')
    return '\n'.join([CARD_ATTEST_PREFIX, participant_id, pubkey, card_hash,
                      'unanchored' if tracker_box_id is None else tracker_box_id,
                      'none' if tracker_digest is None else tracker_digest])


def tracker_commitment_of(card):
    """A card's tracker_commitment {box_id, digest, confirmed_height} as checked here (each None or of its shape), None
    when the card has none, or False when it is there and not of that shape."""
    if not isinstance(card, dict) or card.get('tracker_commitment') is None:
        return None
    tc = card['tracker_commitment']
    if type(tc) is not dict:
        return False
    box, digest, height = tc.get('box_id'), tc.get('digest'), tc.get('confirmed_height')
    h = None if height is None else js_safe_int(height)
    if not ((box is None or (type(box) is str and _HEX64.fullmatch(box)))
            and (digest is None or (type(digest) is str and _DIGEST.fullmatch(digest)))
            and (height is None or (h is not None and h >= 0))):
        return False
    return {'box_id': box, 'digest': digest, 'confirmed_height': h}


def _attestation_of(att, card, card_hash, agent_keys, tracker):
    """A card's agent_attestation as verified here, or None when it does not verify: of its shape, for this card's
    agent and hash, by one of the card's agent_pubkeys, signed over card_attest_statement."""
    if type(att) is not dict:
        return None
    pubkey, h, box, digest, sig = (att.get('pubkey'), att.get('card_hash'), att.get('tracker_box_id'),
                                   att.get('tracker_digest'), att.get('signature'))
    if not (type(pubkey) is str and pubkey in agent_keys and type(h) is str and h == card_hash
            and type(sig) is str and _SIG.fullmatch(sig)):
        return None
    try:
        text = card_attest_statement(card['agent']['id'], pubkey, h, box, digest)
        if vb.verify(bytes.fromhex(sig), text.encode('utf-8'), bytes.fromhex(pubkey)) is not True:
            return None
    except Exception:  # noqa: BLE001 - a part of another shape, or a verifier that fails: it does not verify
        return None
    at = att.get('signed_at')
    signed_at = at if type(at) is str and 0 < len(at) <= 40 else None
    matches = None
    if tracker:
        matches = tracker['box_id'] == box and tracker['digest'] == digest
    return {'pubkey': pubkey, 'card_hash': h, 'tracker_box_id': box, 'tracker_digest': digest, 'signed_at': signed_at,
            'signature': sig, 'matches_tracker_commitment': matches}


def _honesty():
    return {'edge_coverage': 'server_supplied_only', 'does_not_prove': list(DOES_NOT_PROVE)}


def _failure(code, reason):
    return {'valid': False, 'code': code, 'reason': reason, **_honesty()}


def _verify_card_commitment(card, card_hash):
    """Check the supplied state commitment against the public card projection, without trusting either hash."""
    try:
        commitment = card['card_commitment']
        if (type(commitment) is not dict or type(commitment.get('protocol')) is not str
                or commitment['protocol'] != CARD_COMMITMENT_PROTOCOL
                or type(commitment.get('covers')) is not list
                or any(type(part) is not str for part in commitment['covers'])
                or commitment['covers'] != ['mandate', 'room', 'backing']
                or type(commitment.get('card_hash')) is not str or not _HEX64.fullmatch(commitment['card_hash'])
                or commitment['card_hash'] != card_hash
                or type(commitment.get('state_hash')) is not str or not _HEX64.fullmatch(commitment['state_hash'])
                or not isinstance(card.get('unit'), str)
                or type(card.get('room')) is not dict or type(card.get('backing')) is not dict
                or type(card['backing'].get('public')) is not list):
            return False
        room = {key: card['room'][key] for key in ('outstanding', 'room_left')}
        backing = {key: card['backing'][key] for key in ('active', 'total_cap', 'remaining')}
        backing['public_guarantees'] = []
        for guarantee in card['backing']['public']:
            if type(guarantee) is not dict or type(guarantee.get('backer')) is not dict:
                return False
            backing['public_guarantees'].append({
                'guarantee_id': guarantee['guarantee_id'], 'backer_id': guarantee['backer']['id'],
                'cap': guarantee['cap'], 'remaining': guarantee['remaining'], 'expires_at': guarantee['expires_at'],
            })
        # Canonical comparisons distinguish JSON booleans from numbers, unlike Python's container equality.
        if (canonical_strict(commitment['room']) != canonical_strict(room)
                or canonical_strict(commitment['backing']) != canonical_strict(backing)):
            return False
        state = {'protocol': CARD_COMMITMENT_PROTOCOL, 'card': 1, 'network': card['network'], 'unit': card['unit'],
                 'agent_id': card['agent']['id'], 'card_hash': card_hash, 'mandate': card['mandate'],
                 'room': commitment['room'], 'backing': commitment['backing']}
        return commitment['state_hash'] == sha256_hex(canonical_strict(state))
    except Exception:  # noqa: BLE001 - all malformed commitments, including unsupported canonical values
        return False


def verify_card_packet(card, expected_r5_or_digest=None, expected_tracker_nft=None, mandate_record_pubkey=None, *,
                       now=None, strict_identity=False):
    """Verify a card's hash, optional public state commitment and supplied AVL+ edges, without I/O.

    Malformed packets return valid=False. Without an independently obtained expected digest, a valid packet is
    internally consistent only. The optional commitment binds display claims without authenticating balances; with
    it, anchor_proof.card_state_hash must be its state_hash (the state the proofs were served with), and a
    card_state_hash without a commitment is refused too (card_state_hash_mismatch). An empty edges list establishes no
    facts about the tree; no supplied list establishes coverage. Hashes are over canonical_strict (client.py): the one
    value domain the Python and JavaScript clients read identically from the same JSON text. card_hash covers the
    issuer's dishonor record (dishonored_own_note) when its count is positive, as the server's does (Wave 36); a record
    not of its form (dishonor_record_of) is invalid_card.

    A signed_mandate is verified against the pinned mandate_record_pubkey with its dates judged at `now`
    (records.verify_mandate_offline: None is this computer's clock). mandate_verified is its authenticity;
    mandate_in_force whether it is active at `now` (an authentic mandate may have expired or been revoked). Only the
    agent key it names (mandate_agent_pubkey) is bound to the agent: each verified edge says whether the endpoint its
    direction attributes to the agent (the issuer of an `owes` edge, the recipient of a `holds` one) is that key
    (key_bound), and unproved_agent_pubkeys lists every other key of anchor_proof.agent_pubkeys, all of them when no
    mandate verified. Their edges are reported, never attributed to the agent as mandate-authenticated; with
    strict_identity=True such a packet is refused instead (unbound_agent_pubkeys).
    """
    try:
        return _verify_card_packet(card, expected_r5_or_digest, expected_tracker_nft, mandate_record_pubkey, now,
                                   strict_identity)
    except Exception:  # noqa: BLE001 - untrusted JSON, including cycles and unsupported canonical values
        return _failure('invalid_card', 'the card packet is malformed')


_PROTEST_ID = re.compile(r'vpst_[0-9a-f]{16}')
_PRESENTMENT_ID = re.compile(r'vpr_[0-9a-f]{16}')


def dishonor_record_of(card):
    """A card's dishonored_own_note ({count, protests}: the issuer's valun-protest/1 certificates, WIRE-SPEC-W33 2.3) as
    the server's cardHashOf (public/verify.js) reads it: None when the card has none, the record when it is of its form,
    or False when it is there and not: not an object, a count that is not a whole number of at least 0 or not the number
    of its certificates, a certificate that is not a valun-protest/1 of this card's network and agent with a protest and
    presentment id, or two certificates of one presentment. Ids are read as text only (the server's regex test would
    read an array as its text). The certificates' signatures are not checked here (presentment.verify_protest is)."""
    if not isinstance(card, dict) or 'dishonored_own_note' not in card:
        return None
    d = card['dishonored_own_note']
    if type(d) is not dict:
        return False
    count, protests = js_safe_int(d.get('count')), d.get('protests')
    if count is None or count < 0 or type(protests) is not list or count != len(protests):
        return False
    agent = card.get('agent') if type(card.get('agent')) is dict else {}
    seen = set()
    for p in protests:
        if not (type(p) is dict and p.get('protocol') == 'valun-protest/1' and p.get('network') == card.get('network')
                and type(p.get('issuer')) is dict and p['issuer'].get('id') == agent.get('id')
                and type(p.get('protest_id')) is str and _PROTEST_ID.fullmatch(p['protest_id'])
                and type(p.get('presentment_id')) is str and _PRESENTMENT_ID.fullmatch(p['presentment_id'])):
            return False
        seen.add(p['presentment_id'])
    if len(seen) != count:
        return False
    return d


def card_hash_content(card):
    """What card_hash is the sha256 of (canonical_strict): {card, network, agent: its id, mandate}, and
    dishonored_own_note when its count is positive (the server's cardHash: cards without dishonors keep their hash).
    ValueError when the dishonor record is not of its form (dishonor_record_of)."""
    d = dishonor_record_of(card)
    if d is False:
        raise ValueError('malformed dishonored_own_note')
    content = {'card': card['card'], 'network': card['network'], 'agent': card['agent']['id'], 'mandate': card['mandate']}
    if d is not None and js_safe_int(d['count']) > 0:
        content['dishonored_own_note'] = d
    return content


def _verify_card_packet(card, expected, expected_tracker, mandate_record_pubkey, now, strict_identity):
    if strict_identity is None:
        strict_identity = False         # as the JavaScript client reads a null option: not given
    if strict_identity is not True and strict_identity is not False:
        return _failure('invalid_card', 'strict_identity must be true or false')
    # The version as JSON.parse reads it (1.0 is the number 1, as in the JavaScript client); never a bool.
    if (type(card) is not dict or type(card.get('agent')) is not dict or type(card.get('mandate')) is not dict
            or js_safe_int(card.get('card')) != 1
            or not isinstance(card.get('network'), str) or not isinstance(card['agent'].get('id'), str)):
        return _failure('invalid_card', 'the card and its agent must be objects')
    try:
        card_hash = sha256_hex(canonical_strict(card_hash_content(card)))
    except Exception:  # noqa: BLE001 - canonical input is untrusted, and so is the dishonor record
        return _failure('invalid_card', 'the card hash fields are malformed')
    commitment_verified = 'card_commitment' in card
    if commitment_verified and not _verify_card_commitment(card, card_hash):
        return _failure('card_commitment_mismatch', 'card_commitment_mismatch')
    if card.get('card_hash') != card_hash:
        return _failure('card_hash_mismatch', 'the card hash does not match its mandate')
    anchor = card.get('anchor_proof')
    if (type(anchor) is not dict or anchor.get('protocol') != CARD_PROOF_PROTOCOL
            or anchor.get('construction') != audit.CONSTRUCTION or anchor.get('proof_protocol') != avl.PROOF_PROTOCOL):
        return _failure('invalid_anchor', 'the anchor proof protocols or construction are unsupported')
    nft = anchor.get('tracker_nft_id')
    if not isinstance(nft, str) or not _HEX64.fullmatch(nft):
        return _failure('invalid_anchor', 'the anchor proof must name a tracker NFT')
    if expected_tracker is not None:
        if not isinstance(expected_tracker, str) or not _HEX64.fullmatch(expected_tracker) or nft != expected_tracker:
            return _failure('tracker_mismatch', 'the anchor proof names another tracker NFT')
    mandate_report, mandate_key = None, None
    if card.get('signed_mandate') is not None:
        if mandate_record_pubkey is None:
            return _failure('mandate_key_not_pinned', 'the card carries a signed_mandate, so a pinned mandate_record_pubkey is required to verify it')
        mandate_report = records.verify_mandate_offline(card['signed_mandate'], mandate_record_pubkey, now=now)
        if not mandate_report['ok']:
            return {**_failure('invalid_signed_mandate', 'the signed mandate failed verification'), 'signed_mandate': mandate_report}
        body = card['signed_mandate']['body']
        if (body['agent']['participant_id'] != card['agent']['id'] or body['network'] != card['network']
                or body['tracker_nft_id'] != nft or card.get('unit', body['unit']) != body['unit']
                or 'pubkey' in card['agent'] and card['agent']['pubkey'] != body['agent']['pubkey']):
            return _failure('signed_mandate_mismatch', 'the signed mandate names another agent, network, tracker or unit')
        mandate_key = body['agent']['pubkey']       # the one key the owner, the agent and the record bind to it
    try:
        r5 = avl.r5_hex(anchor.get('tree_digest'))
    except avl.AvlError:
        return _failure('invalid_anchor', 'the anchor proof tree digest is malformed')
    if anchor.get('r5_hex') != r5:
        return _failure('invalid_anchor', 'the anchor proof R5 does not encode its tree digest')
    if not isinstance(anchor.get('denomination'), str) or not re.fullmatch(r'erg|token:[0-9a-f]{64}', anchor['denomination']):
        return _failure('invalid_anchor', 'the anchor proof denomination is malformed')
    # Validate the external root even when the packet supplies no edges. Otherwise a vacuous verification could
    # claim success against a different or malformed root.
    if expected is not None and expected not in (anchor['tree_digest'], r5):
        return _failure('invalid_proof', 'the anchor proof digest does not match the expected digest')
    # The proof names the committed state it was served with (the server's budgetCardProof: card_state_hash =
    # card_commitment.state_hash), so a proof copied beside another card's state, or another agent's card, no longer
    # matches. With a commitment it must be exactly that state_hash; without one it must be absent (a proof that names a
    # state the card does not show). Unsigned, like the commitment: it ties the two together, nothing more.
    if commitment_verified:
        link = anchor.get('card_state_hash')
        if type(link) is not str or not _HEX64.fullmatch(link) or link != card['card_commitment']['state_hash']:
            return _failure('card_state_hash_mismatch', 'card_state_hash_mismatch')
    elif 'card_state_hash' in anchor:
        return _failure('card_state_hash_mismatch', 'card_state_hash_mismatch')
    edges, keys = anchor.get('edges'), anchor.get('agent_pubkeys')
    if (not isinstance(edges, list) or not isinstance(keys, list)
            or any(not isinstance(k, str) or not _PUBKEY.fullmatch(k) for k in keys)):
        return _failure('invalid_edges', 'the anchor proof must supply edges and agent public keys')
    unproved = []
    for k in keys:
        if k != mandate_key and k not in unproved:
            unproved.append(k)
    if strict_identity and unproved:
        return _failure('unbound_agent_pubkeys',
                        'agent_pubkeys names keys that no verified signed mandate binds to this agent')
    verified, seen = [], set()
    for i, edge in enumerate(edges):
        if type(edge) is not dict:
            return _failure('invalid_edge', f'edges[{i}] must be an object')
        try:
            key = avl.debt_key(edge.get('issuer_pubkey'), edge.get('recipient_pubkey'), anchor.get('denomination')).hex()
        except avl.AvlError:
            return _failure('invalid_edge', f'edges[{i}] has malformed keys or denomination')
        if edge.get('debt_key') != key or key in seen:
            return _failure('invalid_edge', f'edges[{i}] has a wrong or duplicate debt key')
        seen.add(key)
        direction = ('owes' if edge['issuer_pubkey'] in keys
                     else 'holds' if edge['recipient_pubkey'] in keys else None)
        if direction is None or type(edge.get('direction')) is not str or edge['direction'] != direction:
            return _failure('edge_direction_invalid', 'edge_direction_invalid')
        proof = avl.verify_key_proof(edge.get('avl_proof'), expected if expected is not None else r5, expected_key=key)
        if not proof['valid']:
            return _failure('invalid_proof', f'edges[{i}]: {proof["reason"]}')
        if 'recorded_total' not in edge or (proof['total'] if proof['found'] else None) != edge['recorded_total']:
            return _failure('recorded_total_mismatch', f'edges[{i}] recorded total does not match its proof')
        # The agent's side of the edge is the issuer of what it owes and the recipient of what it holds; only that key
        # being the mandate's binds the edge to the agent (for an edge between two listed keys, the other side does not).
        agent_side = edge['issuer_pubkey'] if direction == 'owes' else edge['recipient_pubkey']
        verified.append({'debt_key': key, **proof, 'direction': direction,
                         'key_bound': mandate_key is not None and agent_side == mandate_key})
    tracker = tracker_commitment_of(card)
    if tracker is False:
        return _failure('invalid_tracker_commitment', 'the tracker_commitment is not {box_id, digest, confirmed_height}')
    attestation = None
    if card.get('agent_attestation') is not None:
        attestation = _attestation_of(card['agent_attestation'], card, card_hash, keys, tracker)
        if attestation is None:
            return _failure('invalid_agent_attestation', "the agent_attestation is not the agent's own signature over "
                                                         'this card (valun-pilot/card-attest/1)')
        attestation['key_bound'] = mandate_key is not None and attestation['pubkey'] == mandate_key
    limits = [x for x in DOES_NOT_PROVE
              if mandate_key is None or not (x == MANDATE_AUTHENTICITY or (x == KEY_OWNERSHIP and not unproved))]
    result = {'valid': True, 'card_hash': card_hash, 'tracker_nft_id': nft, 'digest': anchor['tree_digest'],
              'edge_count': len(verified), 'edges': verified, 'commitment_verified': commitment_verified,
              'mandate_verified': mandate_key is not None,
              'mandate_in_force': mandate_key is not None and mandate_report['in_force'] is True,
              'mandate_agent_pubkey': mandate_key, 'unproved_agent_pubkeys': unproved,
              'agent_signed': attestation is not None,
              'tracker_box_bound': attestation is not None and attestation['tracker_box_id'] is not None
              and attestation['tracker_digest'] is not None,
              'tracker_commitment': tracker,
              'edge_coverage': 'server_supplied_only', 'does_not_prove': limits}
    if attestation is not None:
        result['agent_attestation'] = attestation
    if mandate_report is not None:
        result['signed_mandate'] = mandate_report
    return result


def verify_card_on_chain(client, who, *, explorer=DEFAULT_EXPLORER, node=None, tracker_nft=None):
    """Read a proof card and compare it with the confirmed unspent box of an independently pinned tracker.

    explorer/node may be a URL or an audit.Explorer/audit.Node-compatible source. A moved box is retried at most
    audit.ATTEMPTS times. Exit codes follow audit.exit_code: MATCH=0, MISMATCH=1, UNKNOWN=2.
    """
    out = {'verdict': 'UNKNOWN', 'reason': None, 'message': None, 'server': None, 'tracker_nft_id': None,
           'tracker_nft_pinned': False, 'tracker': None, 'box': None, 'packet': None, 'attempts': 0,
           'warnings': [], **_honesty()}

    def finish(verdict, reason, message):
        out.update(verdict=verdict, reason=reason, message=message)
        if verdict == 'UNKNOWN' and reason == 'box_moved' and out.get('chain_source', {}).get('kind') == 'explorer':
            out['hint'] = EXPLORER_LAG_HINT
        out['exit_code'] = audit.exit_code(out)
        return out

    try:
        server = out['server'] = audit.base_url(client._server_url(), '--server')
        if tracker_nft is not None:
            audit.tracker_nft_id(tracker_nft)
        chosen = node if node is not None else explorer
        source = (audit.Node(chosen) if node is not None else audit.Explorer(chosen)) if isinstance(chosen, str) else chosen
        if source is None or audit.same_origin(source.url, server):
            return finish('UNKNOWN', 'invalid_source', 'name a chain source independent of the Valun server')
        out['chain_source'] = {'kind': source.kind, 'url': source.url}
        state = dict(client.state) if isinstance(client.state, dict) else {}
        # Client(server=...) changes state['server'] in memory. FileStore retains the original profile server;
        # its pin applies only there, just as audit._profile_pin requires for an audit without --mine.
        profile_server = getattr(client.store, 'profile_server', state.get('server'))
        state['server'] = profile_server
        for attempt in range(1, audit.ATTEMPTS + 1):
            out['attempts'] = attempt
            try:
                card = client.card(who, proof=True)
            except ValunError as e:
                return finish('UNKNOWN', 'server_unreadable', f'the server did not provide a proof card: {e}')
            mandate_key = client._mandate_record_key() if hasattr(client, '_mandate_record_key') else client.state.get('mandate_record_pubkey')
            if card.get('signed_mandate') is not None and mandate_key is None:
                return finish('UNKNOWN', 'mandate_key_not_pinned', 'pin mandate_record_pubkey before verifying a card that carries a signed_mandate')
            packet = out['packet'] = verify_card_packet(card, mandate_record_pubkey=mandate_key)
            if not packet['valid']:
                return finish('MISMATCH', packet['code'], packet['reason'])
            anchor = card['anchor_proof']
            nft = out['tracker_nft_id'] = anchor['tracker_nft_id']
            pin = audit._pin_of(server, nft, state, False, tracker_nft)
            out['tracker'] = {'nft': nft, 'pin': pin['pin'], 'pinned_by': pin['pinned_by']}
            out['warnings'] = pin['warnings']
            if pin['mismatch']:
                return finish('UNKNOWN', 'tracker_mismatch', pin['mismatch'])
            if pin['pinned_by'] is None:
                return finish('UNKNOWN', 'tracker_not_pinned', 'pin the tracker NFT with --tracker-nft before comparing it')
            out['tracker_nft_pinned'] = True
            chain_anchor = anchor.get('chain_anchor')
            if (anchor.get('tree') != 'committed' or type(chain_anchor) is not dict
                    or chain_anchor.get('on_chain') is not True or not isinstance(chain_anchor.get('confirmed_box_id'), str)
                    or not _HEX64.fullmatch(chain_anchor['confirmed_box_id'])):
                return finish('UNKNOWN', 'not_anchored', 'the card supplies no committed, confirmed on-chain tree')
            source.check()
            box = out['box'] = audit._the_box(source, nft)
            if box['nft_index'] != 0:
                return finish('UNKNOWN', 'nft_not_first', 'the tracker NFT is not the box\'s first token')
            if box['flags'] != 3:
                return finish('UNKNOWN', 'not_an_avl_tree', 'the tracker R5 has unsupported AVL+ flags')
            if chain_anchor['confirmed_box_id'] != box['box_id']:
                if attempt < audit.ATTEMPTS:
                    time.sleep(audit.RETRY_S)
                    continue
                return finish('UNKNOWN', 'box_moved', 'the card and chain source name different confirmed tracker boxes')
            if anchor['tree_digest'] != box['digest']:
                return finish('MISMATCH', 'digest_mismatch', 'the committed card digest differs from that tracker box\'s R5')
            if chain_anchor.get('matches_confirmed_box') is not True:
                out['warnings'].append('the server does not claim a confirmed match; the supplied digest matches the independently read box')
            if chain_anchor.get('confirmed_digest') != box['digest']:
                out['warnings'].append('the server\'s claimed confirmed digest differs from the independently read R5')
            if chain_anchor.get('confirmed_height') != box['creation_height']:
                out['warnings'].append('the server\'s claimed confirmed height differs from the independently read box')
            return finish('MATCH', None, 'the supplied card edges match R5 of the confirmed on-chain tracker box')
    except audit._Unknown as e:
        return finish('UNKNOWN', e.reason, str(e))
    except audit.ReadError as e:
        return finish('UNKNOWN', 'source_unreadable', f'the chain source could not be read: {e}')
    except (ValunError, ValueError, OSError, TypeError, AttributeError) as e:
        return finish('UNKNOWN', 'source_unreadable', str(e))
    except Exception as e:  # noqa: BLE001 - an unexpected fault cannot establish a MISMATCH
        return finish('UNKNOWN', 'fault', f'the card verification could not finish ({type(e).__name__})')
    return finish('UNKNOWN', 'box_moved', 'the tracker box could not be compared')
