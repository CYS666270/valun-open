# Owner-signed mandates

`valun-mandate/1` records an owner's grant, the agent's acknowledgment, and a server receipt. Each signature covers the canonical body hash; the server receipt also covers its recorded time. The Python and JavaScript clients verify the receipt before returning a successful creation. `/info` supplies `mandate_record_pubkey`, which the profile pins on first observation and refuses to replace silently.

With separate owner and worker signing profiles on the same server:

```sh
valun --profile owner mandate create --agent worker \
  --per-deal 1000000 --outstanding 2000000 \
  --per-period 4000000 --period-seconds 2592000 \
  --categories research,summaries --cover-cap 2000000
```

Use `--prepare-only` to print a grant without recording it. A remote agent can acknowledge that saved JSON with `valun --profile worker mandate create --agent worker --grant-file grant.json`. `--owner-profile` selects a different local owner profile. Amounts use the connected network's unit.

```sh
valun mandate show vm_<64-lowercase-hex>
valun mandate verify mandate.json --server-pubkey <trusted-record-key>
valun --profile owner mandate revoke vm_<64-lowercase-hex>
```

`verify` also accepts an ID or raw JSON. Saved-envelope verification with an explicit key is offline and rejects duplicate JSON keys. Its `ok` reports cryptographic validity; `status` and `in_force` separately report validity dates and any included signed revocation. A saved envelope cannot establish current remaining room or the absence of a later revocation.

The saved file can also be exactly what `valun mandate show` printed (M-137): its `"mandate"` field is verified, as strictly as a bare envelope, and the report's `answer_fields_not_checked` names the answer's other fields (`status`, `room`, ...), which are the server's unsigned claims. The file may be UTF-8 (with or without a BOM) or UTF-16, as Windows PowerShell 5.1's `>` writes it; `-` reads standard input:

```sh
valun mandate show vm_<64-lowercase-hex> > mandate.json
valun mandate verify mandate.json --server-pubkey <trusted-record-key>
valun mandate show vm_<64-lowercase-hex> | valun mandate verify - --server-pubkey <trusted-record-key>
```

In code, `verify_mandate_answer` (Python) and `verifyMandateAnswer` (JavaScript) do the same, and `valun_mandate` `verify` takes the JSON `show` returned as its `envelope`. `verify_mandate_offline` / `verifyMandateOffline` still accept an exact envelope only.

Python:

```python
grant = owner.prepare_mandate(agent=worker, per_deal=1_000_000, outstanding=2_000_000)
recorded = worker.create_mandate(grant)
# Equivalent: worker.create_mandate(owner, per_deal=..., outstanding=...)
```

JavaScript:

```js
const grant = await owner.prepareMandate({agent: worker, perDeal: 1_000_000, outstanding: 2_000_000});
const recorded = await worker.createMandate(grant);
```

Both SDKs also expose separate grant/ack signers, record/get/revoke methods, and cover call/honor methods. Honoring cover issues the owner's credit note. It checks the note template and local exposure records, and retries with a bound note when required.

Payer proposals and counters automatically attach the active signed mandate returned by `/me`. An omitted offer validity is limited by the mandate's maximum offer TTL and expiry. Pass `category` (CLI `--category`) when the mandate restricts categories; explicit offer validity must fit the signed scope.

`valun_status` retains the signed mandate, its verification, and `mandate_room` in full and brief views. `valun_mandate` exposes `show`, `verify`, `call_cover`, and `honor_cover` to agent frameworks and MCP. Offer evaluation verifies the mandate and its binding to the payer and offer; reported owner-cover availability remains a server claim separate from the signed cap.
