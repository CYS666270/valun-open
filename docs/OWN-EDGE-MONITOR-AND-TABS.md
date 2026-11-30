# Own-edge monitoring and bilateral tabs

Version 0.8.4 adds the participant's own continuous anchor check and creditor-signed acknowledgments of satisfaction outside Valun.

## Own-edge monitoring

Supply snapshots containing `{box_id, height, digest, rows}`. Read each digest from your independent chain source;
the monitor recomputes it from all committed rows before using that snapshot. Rows accept `total` or the
`committed_total` field returned by `GET /pilot/v1/ledger/committed`, with decimal strings for totals.

```python
from valun.client import Client

client = Client(".valun/agent.json")
client.sync_edges()  # verifies issuer signatures on current states and journal entries
verdict = client.monitor_anchors(snapshots, now_ms=now_ms, anchoring=anchoring)
```

```js
await client.syncEdges();
const verdict = await client.monitorAnchors(snapshots, {nowMs, anchoring});
```

Keep the profile between runs. The client retains confirmed edge history, full signed setoff/transfer packages,
and `{box_id, height}` on verified states seen in valid snapshots. Latest confirmed signatures and anchored
signatures survive the 30-day historical-signature horizon. A box commits a total rather than a timestamp; when
several signed states share that total, the retained baseline conservatively uses the earliest possible state.

The pure APIs are `valun.anchor_monitor.monitor(...)` and JavaScript's exported `monitor({...})`. Their inputs are
`keys`, `snapshots`, issuer-verified `states`, signed whole `consents`, `now_ms`, and optional `anchoring`. They do no
network reads and verify no state signatures themselves. The client methods supply locally reverified evidence.

`ok` requires at least one valid snapshot and no alarms. Alarm names are `decrease_without_your_consent`,
`partial_setoff`, `partial_transfer`, `reverted_to_superseded_state`, `above_your_signed_state`, and `unknown`.
Missing or unreadable evidence produces an `unknown` alarm. `not_yet_anchored` is a warning with an `overdue` flag;
operator interval or daily-cap claims cannot postpone its deadline beyond the monitor's network limits.

The monitor checks only edges involving the profile's current or past keys. It cannot see omitted snapshots,
changes between snapshots, or which timestamp a repeated total represents. Without a prior snapshot or retained
anchor baseline, an earlier loss can look like lag; keep that evidence and inspect overdue warnings.

## Bilateral tabs and receipts

```python
tab = client.tab("alice")           # verifies sha256(canonical(statement)) == statement_hash
receipts = client.tab_receipts("alice")
result = client.record_tab_receipt("alice", 1_000_000, "testnet-ack", proof={"note": "Acknowledged"})
```

```js
const tab = await client.tab('alice');
const receipts = await client.tabReceipts('alice');
const result = await client.recordTabReceipt('alice', 1_000_000, 'testnet-ack', {
  proof: {note: 'Acknowledged'}, statement: tab,
});
```

```text
valun tab alice --json
valun tab alice --receipts --json
valun tab receipt alice --amount 1000000 --rail testnet-ack --note "Acknowledged" --json
valun tab receipt alice --amount 1000000 --rail lightning-signet --preimage HEX --payment-hash HEX --bolt11 INVOICE --json
```

Only the current creditor can create a receipt. If supplied, a preimage and payment hash must both be 32-byte
lowercase hex strings, and `sha256(preimage)` must equal the payment hash. `bitcoin-mainnet` and
`lightning-mainnet` are disabled locally. The client can use a supplied statement, or fetch a fresh tab first.

The receipt protocol is `valun-tab-receipt/1`. To match the existing server endpoint, the current creditor signs
`"valun-pilot/tab-receipt/1\n" + sha256(canonical(receipt))` with its local Basis key. That signing domain differs
from the receipt object's protocol string.

A recorded receipt acknowledges satisfaction outside Valun. Preimage verification proves the hash relation;
it does not independently establish payment amount, rail, or finality. Recording a receipt leaves the tracker
claim unchanged until it is retired on tracker.
