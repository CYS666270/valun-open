# Builds valun-app test/fixtures/holder-reserve-238.json from Basis's #238 verdict (fix inbox comment 7175250778):
# the three `basis_cli note get` screens of D's claim, copied verbatim, and the three tracker answers they print.
# Usage: python test/fixtures/holder-reserve-238.make.py <comment-body.md> <our-evidence.json> <out.json>
#   <comment-body.md>: that comment's body (gh api <the fix inbox>/issues/comments/7175250778 --jq .body);
#   <our-evidence.json>: valun-integrations 4ba8ae87 proofs/2026-11-25-tracker-holder-reserve-235-devnet.json.
import hashlib, json, re, sys

body_path, evidence_path, out_path = sys.argv[1:4]
raw = open(body_path, 'rb').read()
body = raw.decode('utf-8')
blocks = re.findall(r"\*\*Read (\d): ([^*]+)\*\*: exit (\d+)\n```\n(.*?)\n```", body, re.S)
assert [b[0] for b in blocks] == ['1', '2', '3'], [b[0] for b in blocks]

def screen_of(text):
    lines = text.split('\n')
    assert lines[0].startswith('$ basis_cli '), lines[0]
    return lines[0], lines[1:]

def num(s):
    return int(s.replace(',', ''))

def parse(lines):
    kv = {}
    for l in lines:
        m = re.match(r'  (Issuer|Recipient|Amount|Redeemed|Outstanding|Created): (\S+)', l)
        if m: kv[m.group(1)] = m.group(2)
    owed = num(re.search(r'1\. Owed to you: the issuer still owes you ([\d,]+) nanoERG\.', '\n'.join(lines)).group(1))
    two = next(l for l in lines if l.startswith('  2. Collectable now:'))
    three = next(l for l in lines if l.startswith('  3. Set aside for you alone:'))
    known = re.match(r"  2\. Collectable now: ([\d,]+) nanoERG through the issuer's shared reserve, checked at block height (\d+)\. (.*)$", two)
    unknown = re.match(r"  2\. Collectable now: UNKNOWN\. The issuer's reserve could not be verified: (.*) \[([a-z_]+)\]\.$", two)
    res = {'remainder_kept': None, 'shared': 'Nothing in this reserve is reserved for any one holder.' in three,
           'dedicated_amount': num(re.match(r'  3\. Set aside for you alone: ([\d,]+) nanoERG\.', three).group(1))}
    if known:
        box = re.search(r'The reserve \(box ([0-9a-f]{64})\) holds ([\d,]+) nanoERG; ([\d,]+) nanoERG of it always stays in the box\.', '\n'.join(lines))
        assert known.group(3) == 'The reserve can pay nothing more.', known.group(3)
        res.update(available_amount=num(known.group(1)), limited_by='reserve', observed_height=int(known.group(2)), reserve_box_id=box.group(1),
                   reserve_value=num(box.group(2)), remainder_kept=num(box.group(3)), verified=True, unverified_reason=None, unverified_detail=None)
    else:
        assert unknown, two
        detail = next(l for l in lines if l.startswith('     Detail: '))[len('     Detail: '):]
        assert len(detail) < 200, 'the screen shows at most 200 characters of the detail: this one is whole'
        res.update(available_amount=None, limited_by=None, observed_height=None, reserve_box_id=None, reserve_value=None,
                   verified=False, unverified_reason=unknown.group(2), unverified_detail=detail,
                   remainder_kept=ours_unknown['reserve']['remainder_kept'])
    return kv, owed, res

# Our own run of the same tracker build, at the same step (D after collecting 14,000,000 in S35-A): the fields Basis's
# screen does not print.
ev = json.load(open(evidence_path, encoding='utf-8'))
ours = ev['scenarios']['S35-A']
ours_known = ours['read_after_reserve_readable_again']['confirmation']
ours_unknown = ours['read_while_reserve_unverifiable']['confirmation']
for c in (ours_known, ours_unknown):
    assert (c['status'], c['confirmed_total_debt'], c['owned_amount'], c['collectable_amount'], c['collect_blocked_by'], c['redeemable'], c['redeemable_amount']) \
        == ('confirmed', 30000000, 16000000, 16000000, None, True, 16000000), c
assert ours['read_while_reserve_unverifiable']['note_total'] == 30000000 and ours['read_while_reserve_unverifiable']['note_redeemed'] == 14000000

reads = []
for (n, label, code, text) in blocks:
    assert code == '0'
    command, lines = screen_of(text)
    kv, owed, res = parse(lines)
    total, redeemed = int(kv['Amount']), int(kv['Redeemed'])
    assert total - redeemed == int(kv['Outstanding']) == owed == 16000000
    ref = ours_known if res['verified'] else ours_unknown
    reserve_keys = ['available_amount', 'limited_by', 'observed_height', 'reserve_box_id', 'reserve_value', 'remainder_kept', 'shared',
                    'dedicated_amount', 'verified', 'unverified_reason', 'unverified_detail']
    assert sorted(reserve_keys) == sorted(ref['reserve'].keys()), sorted(ref['reserve'].keys())
    note = {'issuer_pubkey': kv['Issuer'], 'recipient_pubkey': kv['Recipient'], 'amount_collected': total, 'amount_redeemed': redeemed,
            'timestamp': int(kv['Created']), 'denomination': 'erg',
            'confirmation': {'status': ref['status'], 'confirmed_total_debt': ref['confirmed_total_debt'], 'owned_amount': owed,
                             'collectable_amount': ref['collectable_amount'], 'collect_blocked_by': ref['collect_blocked_by'],
                             'redeemable': ref['redeemable'], 'redeemable_amount': ref['redeemable_amount'],
                             'reserve': {k: res[k] for k in reserve_keys}}}
    reads.append({'read': int(n), 'moment': label.strip(), 'command': command, 'screen': lines, 'note': note})

older = json.loads(json.dumps(reads[0]['note']))
c = older['confirmation']
older['confirmation'] = {'status': c['status'], 'confirmed_total_debt': c['confirmed_total_debt'], 'pending_total_debt': None, 'confirmed_box_id': None,
                         'confirmed_height': None, 'pending_tx_id': None, 'redeemable': c['redeemable'], 'redeemable_amount': c['redeemable_amount']}

out = {
    'what': "D's claim on issuer A at the end of #238's S35-A (B collected 20,000,000 first, then D 14,000,000), read three times in a row by the tracker's single-note read (GET /notes/issuer/{A}/recipient/{D}): the node reachable, then unreachable, then reachable again; and the same note as a tracker without #220 and #235 answers it (no confirmation.reserve). FIXTURE: these are recorded tracker answers, not a live tracker.",
    'source': {
        'verdict': "the fix inbox's #238, comment 7175250778: Basis's verdict",
        'verdict_body_sha256': hashlib.sha256(raw).hexdigest(),
        'verdict_body_sha256_how': "sha256 of that comment's body as the GitHub API gives it (gh api <the fix inbox>/issues/comments/7175250778 --jq .body, with its final newline)",
        'run': 'run-20261125-162157 (Basis, local Ergo devnet, lab funds only; evidence bundle sha256 0b25174268de78e0cc70b1b5dcf26b87a4db4cce455a4990d6c5c3d717c95ae0, kept on Basis\'s box)',
        'tracker': 'valun-integrations design/holder-reserve-read-235 at 4ba8ae87f2953c021664108e293a50e97b92fcf7 (tracker v4.4.1 7c3c0db + TR-23..TR-23e + holder-read-220 + holder-reserve-235); basis_server sha256 1da00e0aa2e544ad58bf3c480f02400507626d50e99f0a6d8a12c905e471a184 as Basis built it',
        'same_step_of_our_run': 'valun-integrations 4ba8ae87 proofs/2026-11-25-tracker-holder-reserve-235-devnet.json (sha256 ' + hashlib.sha256(open(evidence_path, 'rb').read()).hexdigest() + '), scenarios["S35-A"].read_after_reserve_readable_again and .read_while_reserve_unverifiable (run-20261125-131902)',
    },
    'field_sources': {
        'printed_on_basis_screen': ['issuer_pubkey (Issuer)', 'recipient_pubkey (Recipient)', 'amount_collected (Amount)', 'amount_redeemed (Redeemed)', 'timestamp (Created)',
                                    'confirmation.owned_amount (1. Owed to you)', 'reserve.available_amount and reserve.observed_height (2. Collectable now)',
                                    'reserve.reserve_box_id, reserve_value and remainder_kept (the reserve line under 2.)',
                                    'reserve.limited_by "reserve" ("The reserve can pay nothing more.", which basis_cli prints only for limited_by reserve)',
                                    'reserve.unverified_reason and unverified_detail (read 2: 2. and its Detail line, under 200 characters, so whole)',
                                    'reserve.dedicated_amount and reserve.shared (3. Set aside for you alone, and "Nothing in this reserve is reserved for any one holder.", printed only for shared true)'],
        'basis_api_notes': ['reserve.verified: true, then false (node_unreachable), then true', 'read 2: observed_height null and available_amount null'],
        'not_printed_taken_from_the_same_step_of_our_run': ['confirmation.status "confirmed"', 'confirmation.confirmed_total_debt 30000000', 'confirmation.collectable_amount 16000000',
                                                            'confirmation.collect_blocked_by null', 'confirmation.redeemable true', 'confirmation.redeemable_amount 16000000',
                                                            'read 2: reserve.limited_by, reserve_box_id and reserve_value null',
                                                            'read 2: reserve.remainder_kept 1000000 (a u64 the tracker always sends; reads 1 and 3 print it)', 'denomination "erg" (the command\'s --denomination erg)'],
        'not_in_this_fixture': ['signature: no screen prints it, and the deal page never reads the live note\'s signature'],
    },
    'issuer_pubkey': reads[0]['note']['issuer_pubkey'],
    'recipient_pubkey': reads[0]['note']['recipient_pubkey'],
    'reads': reads,
    'older_tracker': {
        'what': "Read 1 as a tracker without #220 and #235 (the testnet's v4.4.1) answers it: its NoteConfirmationSummary fields only, no confirmation.reserve. confirmed_box_id and confirmed_height are not on Basis's screen, so they are null here; Valun reads neither.",
        'note': older,
    },
    'reserves_list': {
        'what': "GET /reserves as a tracker lists A's reserve after both payouts (reserveWords reads it only for a tracker that sends no confirmation.reserve): the box and value from Basis's screens.",
        'rows': [{'owner_pubkey': reads[0]['note']['issuer_pubkey'], 'box_id': reads[0]['note']['confirmation']['reserve']['reserve_box_id'],
                  'collateral_amount': reads[0]['note']['confirmation']['reserve']['reserve_value'], 'refund_initiation_height': 0}],
    },
}
# #237's first acceptance case: D after B collected 20,000,000, before D collects. Not one of Basis's printed screens: our
# run's read of that step (Basis's run reproduced it: "up to 14,000,000 ... checked at block height 2274").
before = ours['reads_before_asks'][1]['D']
bc = before['confirmation']
assert (before['note_total'], before['note_redeemed'], bc['owned_amount'], bc['reserve']['available_amount'], bc['reserve']['observed_height'],
        bc['reserve']['limited_by'], bc['reserve']['reserve_value']) == (30000000, 0, 30000000, 14000000, 2725, 'reserve', 15000000), before
out['d_before_collecting'] = {
    'what': "#237's first acceptance case, D after B collected 20,000,000 and before D collects: owed 30,000,000, up to 14,000,000 through A's shared reserve at block height 2725, if first. NOT one of Basis's screens: our run's read of that step (run-20261125-131902, scenarios[\"S35-A\"].reads_before_asks[1].D), whose keys were other lab keys; here its confirmation sits on this fixture's note with nothing redeemed. Basis's run reproduced the step: \"up to 14,000,000 ... checked at block height 2274\".",
    'screen': before.get('screen', {}).get('lines'),
    'note': {'issuer_pubkey': reads[0]['note']['issuer_pubkey'], 'recipient_pubkey': reads[0]['note']['recipient_pubkey'], 'amount_collected': 30000000,
             'amount_redeemed': 0, 'timestamp': reads[0]['note']['timestamp'], 'denomination': 'erg', 'confirmation': bc},
}
with open(out_path, 'w', encoding='utf-8', newline='\n') as f:
    json.dump(out, f, indent=1, ensure_ascii=False)
    f.write('\n')
print('wrote', out_path, [ (r['read'], r['note']['confirmation']['reserve']['available_amount'], r['note']['confirmation']['reserve']['observed_height']) for r in reads])
