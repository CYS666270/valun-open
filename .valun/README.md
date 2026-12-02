# Valun Git Bills & Standing Counter (`fitzss/valun-open`)

[![Redemption Counter (testnet)](https://valun.tech/badge/counter/valun-auditor.svg)](https://valun.tech/counter/valun-auditor)

This repository uses [Valun](https://valun.tech) for git-native bounty bills and optional pull-request bonds on `valun-testnet-1` (test ledger units with no real-money value; no wallet, seed phrase, or gas needed).

## Claiming a Bounty

1. Join once in your terminal (30 seconds):

```sh
uvx --from valun==0.8.28 valun join --sandbox --handle YOUR-HANDLE --operator "YOUR NAME"
```

2. Comment on the bounty issue or your pull request with one line:

```text
Valun-Claim: YOUR-HANDLE
```

3. Check your claim status or accept an offered payout deal in one command:

```sh
uvx --from valun==0.8.28 valun gh claim-status --repo fitzss/valun-open --issue ISSUE_NUMBER
uvx --from valun==0.8.28 valun gh accept-payout DEAL_ID --wait
```

## Optional Pull-Request Bond

Outside contributors can attach a refundable Valun bond or Standing Counter presentment to a pull request description:

```text
Valun-Bond: vd_<16 hex digits>
Valun-Presentment: vpr_<16 hex digits>
```
