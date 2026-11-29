"""Offline checks of supplied card edges, and a read-only check against a pinned tracker on Ergo.

A packet proves only the edges the server includes. Its hash binds the mandate's text, not its authenticity;
redemptions, outstanding balances and solvency require other evidence. No helper signs or saves anything.
"""
import re
import time

from . import audit, avl
from .client import ValunError, canonical, sha256_hex

CARD_PROOF_PROTOCOL = 'valun-card-proof/1'
DEFAULT_EXPLORER = 'https://api-testnet.ergoplatform.com'
DOES_NOT_PROVE = (
    'that unlisted edges are absent',
    'redemptions or outstanding balances',
    'mandate authenticity',
    'solvency',
)
_HEX64 = re.compile(r'[0-9a-f]{64}')
_PUBKEY = re.compile(r'0[23][0-9a-f]{64}')


def _honesty():
    return {'edge_coverage': 'server_supplied_only', 'does_not_prove': list(DOES_NOT_PROVE)}


def _failure(code, reason):
    return {'valid': False, 'code': code, 'reason': reason, **_honesty()}


def verify_card_packet(card, expected_r5_or_digest=None, expected_tracker_nft=None):
    """Verify a card's hash and each supplied AVL+ edge, without I/O. Malformed packets return valid=False.

    Without an independently obtained expected digest, a valid packet is internally consistent only. An empty
    edges list establishes no facts about the tree; neither an empty nor a nonempty list establishes coverage.
    """
    try:
        return _verify_card_packet(card, expected_r5_or_digest, expected_tracker_nft)
    except Exception:  # noqa: BLE001 - untrusted JSON, including cycles and unsupported canonical values
        return _failure('invalid_card', 'the card packet is malformed')


def _verify_card_packet(card, expected, expected_tracker):
    if (type(card) is not dict or type(card.get('agent')) is not dict or type(card.get('mandate')) is not dict
            or type(card.get('card')) is not int or abs(card['card']) > avl.MAX_SAFE_INTEGER
            or not isinstance(card.get('network'), str) or not isinstance(card['agent'].get('id'), str)):
        return _failure('invalid_card', 'the card and its agent must be objects')
    try:
        card_hash = sha256_hex(canonical({'card': card['card'], 'network': card['network'],
                                         'agent': card['agent']['id'], 'mandate': card['mandate']}))
    except Exception:  # noqa: BLE001 - canonical input is untrusted
        return _failure('invalid_card', 'the card hash fields are malformed')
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
    edges, keys = anchor.get('edges'), anchor.get('agent_pubkeys')
    if (not isinstance(edges, list) or not isinstance(keys, list)
            or any(not isinstance(k, str) or not _PUBKEY.fullmatch(k) for k in keys)):
        return _failure('invalid_edges', 'the anchor proof must supply edges and agent public keys')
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
        if edge['issuer_pubkey'] not in keys and edge['recipient_pubkey'] not in keys:
            return _failure('invalid_edge', f'edges[{i}] does not touch an agent public key')
        proof = avl.verify_key_proof(edge.get('avl_proof'), expected if expected is not None else r5, expected_key=key)
        if not proof['valid']:
            return _failure('invalid_proof', f'edges[{i}]: {proof["reason"]}')
        if 'recorded_total' not in edge or (proof['total'] if proof['found'] else None) != edge['recorded_total']:
            return _failure('recorded_total_mismatch', f'edges[{i}] recorded total does not match its proof')
        verified.append({'debt_key': key, **proof})
    return {'valid': True, 'card_hash': card_hash, 'tracker_nft_id': nft, 'digest': anchor['tree_digest'],
            'edge_count': len(verified), 'edges': verified, **_honesty()}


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
            packet = out['packet'] = verify_card_packet(card)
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
