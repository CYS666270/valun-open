# Valun GitHub Action

Add a pull-request bond gate, verify portable Valun evidence offline, or advance contributor bounty payouts with `fitzss/valun-open@v0.8.28`.

The examples use **`valun-testnet-1` at https://valun.tech**. Credits and test reserves have **no real-money value**. One Credit is 1,000,000 nanoERG, or 0.001 tERG.

## One-command quickstart

Run this from your repository, replacing `OWNER/REPO` and `YOUR-HANDLE`:

```sh
uvx --from valun==0.8.28 valun gh init --repo OWNER/REPO --payee YOUR-HANDLE
```

This generates:

- `.github/workflows/valun-pr-gate.yml`: a fork-safe PR gate with a sticky comment.
- `.valun/README.md`: contributor instructions for claims and optional bonds.

Review and commit both files. With an explicit `--payee`, generation needs no joined Valun profile or Valun secret. The payee is the maintainer’s lowercase Valun handle or participant ID.

The generated gate is advisory: it sets `fail-on-unbonded: 'false'`. The enforcing example below sets it to `'true'`.

Use `--min-bond 3` to request at least three Credits, `--dry-run` to preview, or `--dir DIR` to choose the destination. Existing target files are refused unless you supply `--force`; paths resolving outside the destination through symlinks are refused. If you omit `--payee`, the command needs a connected profile from which to obtain it.

## Security architecture and fork-PR threat model

A fork author controls PR text, branch contents and proposed workflow changes. Treat all of them as untrusted data.

| Mode | Trust boundary |
|---|---|
| `gate-pr` | Runs under `pull_request_target` with **ZERO `actions/checkout` steps and ZERO Valun secrets**. Reads PR metadata and evidence through APIs. |
| `verify-bundles` | May check out PR files as data. Verification blocks network sockets and name lookups, and refuses symlinks and paths resolving outside `$GITHUB_WORKSPACE`. Needs no Valun profile. |
| `payout-watch` | Loads a signing profile only in a separate, event-gated workflow using trusted configuration from the base repository’s default branch. Executes no contributor branch code. |

The composite action sets up Python 3.12 through `actions/setup-python@v5` and runs `scripts/gh_action_runner.py`. It uses the action’s bundled `python/src` through `PYTHONPATH` when available, with a pinned package installation as fallback.

**Inputs cross into the runner through `INPUT_*` environment variables.** GitHub context is read through `GITHUB_*` environment variables and the event payload. Never interpolate `${{ github.event.* }}` or action inputs into a `run:` shell string. Expressions in `with:`, `env:` and job conditions remain data or workflow configuration.

For the PR gate, keep the job free of checkouts, PR scripts, PR-provided local actions and dependency installation from the contributor’s branch. Its GitHub token authorizes API reads and the optional PR comment; it carries no Valun signing credential.

For bundle verification, the `socket.socket` guard applies during verification. Downloading actions, setting up Python or installing the pinned package can still require network access.

For payouts, the runner rejects `pull_request`, `pull_request_review` and `pull_request_review_comment` events with `unsafe_event_for_secret_mode`, exit code 2, **before reading `VALUN_PROFILE_JSON`**. Keep the workflow allowlist as well: this rejection list does not authorize secret use under `pull_request_target`.

Output writes use unique random heredoc delimiters matching `ghadelim_<32hex>` and reject NUL bytes. Step summaries never print tokens, private keys or raw secret environment values.

## Mode 1: `gate-pr`

The Cold PR gate exempts authors whose GitHub association is `OWNER`, `MEMBER` or `COLLABORATOR`. Other authors need an accepted bond deal or Standing Counter presentment.

Save as `.github/workflows/valun-pr-gate.yml`:

```yaml
name: Valun PR Gate

# Fork-PR safe: ZERO actions/checkout steps and ZERO Valun secrets.
# PR text is read as data inside Python, never interpolated into shell commands.
on:
  pull_request_target:
    types: [opened, edited, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  valun-gate:
    runs-on: ubuntu-latest
    steps:
      - name: Verify Valun PR bond or Standing Counter presentment
        id: gate
        uses: fitzss/valun-open@v0.8.28
        with:
          mode: gate-pr
          payee: 'YOUR-HANDLE'
          min-bond: '3'
          post-comment: 'true'
          fail-on-unbonded: 'true'
```

This example enforces a three-Credit minimum. Omit `min-bond` for the action’s default threshold of zero, or set `fail-on-unbonded: 'false'` for an advisory rollout.

An outside contributor adds **one** marker to the PR description, outside Markdown fences and HTML comments. For a bond deal:

```text
Valun-Bond: vd_0123456789abcdef
```

Or, for a Standing Counter presentment of the maintainer’s notes:

```text
Valun-Presentment: vpr_0123456789abcdef
```

Replace the example ID with the actual deal or presentment ID. Two different valid markers are ambiguous. Name the pull request (`OWNER/REPO#N` or its URL) in the bond deal's or presentment's description: when the maintainer's own profile checks the marker (`valun gh gate-pr`), a deal or presentment that does not name this pull request is refused, so one bond never covers two pull requests.

The gate evaluates the evidence against the configured payee and minimum amount. It reads promises and presentments; it does not collect or refund a bond. Neither a marker nor the gate’s parsed claim output establishes that the GitHub author controls the named Valun participant.

Passing verdicts are `exempt` and `bonded`. Other verdicts are `needs_bond`, `bad_marker`, `bond_unverified`, `bond_refused` and `bad_pr`. With `fail-on-unbonded: 'true'`, a nonpassing verdict exits 1.

With `post-comment: 'true'`, the action maintains one comment beginning with:

```html
<!-- valun-pr-gate -->
```

It updates an existing matching comment authored by `github-actions[bot]` or the authenticated account, skips an unchanged body, and creates one when none exists. A comment API HTTP 403 records `comment_status: skipped_readonly_token` without crashing gate evaluation. The bond verdict still determines enforcement.

## Mode 2: `verify-bundles`

Verify committed evidence without joining Valun, loading a profile or contacting a server during verification.

Supported files are JSON objects with one of these exact protocols:

| Protocol | Evidence checked |
|---|---|
| `valun-bill-bundle/1` | Signed bounty bill, plus included award, counter and note-receipt evidence and their required links. |
| `valun-counter-bundle/1` | Signed Standing Counter, plus included budget-card and dishonor-certificate evidence and their consistency. |
| `valun-note-receipt/1` | Note-receipt signatures and the evidence disclosed in the receipt. |

Put these files under `evidence/valun/`, then save as `.github/workflows/valun-verify-bundles.yml`:

```yaml
name: Verify Valun Evidence

on:
  push:
  pull_request:

permissions:
  contents: read

jobs:
  verify-bundles:
    runs-on: ubuntu-latest
    steps:
      - name: Check out evidence as data
        uses: actions/checkout@v4
        with:
          persist-credentials: false

      - name: Verify portable Valun files offline
        id: verify
        uses: fitzss/valun-open@v0.8.28
        with:
          mode: verify-bundles
          bundle-glob: 'evidence/valun/**/*.json'
          expected-network: 'valun-testnet-1'
```

This checkout belongs in the ordinary `pull_request` verification job. Keep the `pull_request_target` gate checkout-free.

The example narrows the default glob so unrelated JSON files are excluded. Commit at least one supported evidence file, and inspect `verified-count` to see how many files verified. Unknown protocols are rejected rather than treated as verified evidence.

Verification blocks all network sockets and name lookups. Files are found without following links: a symlink the glob could select (a file, or a folder it would search) is refused, as is any path resolving outside `$GITHUB_WORKSPACE`. A file over 5 MiB, or one nested too deeply to parse, is reported as not verified. Evidence files are parsed and checked; repository scripts are not executed.

A passing result establishes what the included signatures and evidence support. It does not establish current unspent holdings, live reserve balances, complete dishonor history or external settlement. Missing evidence remains unavailable.

## Mode 3: `payout-watch`

The watcher reads a maintainer-approved list of bounties, finds a verified `Valun-Claim:` from each configured GitHub author, offers a payout deal, and advances payment after the contributor accepts and delivers.

An `issue_comment` event wakes the watcher; it does not authorize arbitrary payouts. Recipients and funding come from the trusted watch configuration.

The action reads the profile secret only for `schedule`, `workflow_dispatch`, or `issue_comment` on an issue (not a pull request) of a branch ref. Every other event, including `pull_request`, `pull_request_target` and `workflow_run`, is refused with `unsafe_event_for_secret_mode` before the secret is read.

### Prepare configuration, credentials and persistent state

Commit `.valun/payout-watch.json` on the default branch:

```json
{
  "entries": [
    {
      "repo": "OWNER/REPO",
      "issue": 123,
      "github_author": "CONTRIBUTOR-LOGIN",
      "escrow_deal": "vd_0123456789abcdef",
      "credits": "3"
    }
  ]
}
```

Replace every placeholder. `github_author` is the contributor’s GitHub login without `@`. `escrow_deal` identifies an already paid, verified deal through which the maintainer profile holds the funding note. It must pay the profile supplied to this workflow.

The configuration accepts a list or an object containing only `entries`, with 1–50 entries. Each entry requires `repo`, integer `issue`, `github_author` and `escrow_deal`. Optional fields are `issuer`, `credits`, `issuer_home` and `issuer_profile`; unknown fields are refused. Use each escrow deal once.

Omitting `credits` uses the escrow’s face value. Decimal Credits use strings such as `"2.5"`. The optional issuer-profile fields refer to separately provisioned, co-hosted issuer credentials; omit them for this example.

Create an Actions secret named **`VALUN_PROFILE_JSON`** containing the maintainer’s joined `default.json` profile, as JSON text or base64-encoded JSON. The profile contains signing credentials. Locate it using `valun status`; keep it out of commits, comments and logs. Keep the owner token separate. The profile’s existing approvals and limits continue to apply; see [Getting started](GETTING-STARTED.md#approvals-and-your-owner-token).

**Repeated watches require persistent payout state.** The payout engine records offers, paid entries, account bindings and posted transitions in `VALUN_HOME/gh-payouts.json`. A fresh book does not offer or pay twice: before any offer, the watcher looks for the payout deal it already offered for that escrow and claimant among its own deals and adopts it. It does lose the recorded GitHub account binding and comment history, so the next transition comment may repeat. Concurrency prevents overlapping runs; it does not replace that book.

The example therefore uses a dedicated self-hosted Linux runner labelled `valun-payout` and a persistent, private, writable `/var/lib/valun/payout-watch` directory. Keep this runner separate from contributor-code CI. Before enabling recurring payouts, verify that the action runner honors this `VALUN_HOME` and retains the same payout book across invocations. Then set the repository Actions variable **`VALUN_PAYOUT_PERSISTENCE_READY`** to `true`. Leave it unset until persistence is verified. The profile secret alone does not preserve the book.

### Workflow

Save as `.github/workflows/valun-payout-watch.yml`:

```yaml
name: Valun Payout Watch

on:
  issue_comment:
    types: [created]
  schedule:
    - cron: '17 * * * *'

permissions:
  contents: read
  issues: write

concurrency:
  group: valun-payout-watch
  cancel-in-progress: false

jobs:
  payout-watch:
    if: >-
      vars.VALUN_PAYOUT_PERSISTENCE_READY == 'true' &&
      (github.event_name == 'issue_comment' ||
       github.event_name == 'schedule')
    runs-on: [self-hosted, linux, valun-payout]
    env:
      VALUN_HOME: /var/lib/valun/payout-watch
    steps:
      - name: Read trusted configuration from the default branch
        uses: actions/checkout@v4
        with:
          ref: ${{ github.event.repository.default_branch }}
          persist-credentials: false
          sparse-checkout: |
            .valun/payout-watch.json
          sparse-checkout-cone-mode: false

      - name: Advance configured contributor payouts
        id: payout
        uses: fitzss/valun-open@v0.8.28
        with:
          mode: payout-watch
          watch-config: '.valun/payout-watch.json'
          valun-profile-json: ${{ secrets.VALUN_PROFILE_JSON }}
          post-comment: 'true'
```

Both the workflow and configuration must be present on the default branch. The checkout reads only trusted configuration; it never selects a contributor’s PR branch.

Only the configured GitHub author’s own claim counts. Edited claim comments are rejected because GitHub does not identify who edited them through this API. The contributor should post a fresh comment. Once an offer is recorded, changes to the numeric GitHub account ID or resolved Valun recipient stop advancement as `claim_changed`.

The normal progression is:

```text
waiting_for_claim → offered → waiting_for_delivery → payment_pending → paid
```

Some payments complete without a separate pending observation. Owner approvals, issuer consent or server processing can keep a payment pending.

With `post-comment: 'true'`, the watcher posts transition comments for `offered`, `paid`, `claim_unreadable`, `claim_changed` and `offer_ended`, remembering the last successfully commented status in the payout book.

## Mode 4: `audit-pr`

Audit a pull request's diff and its cold gate in one fork-safe step: the deterministic patch audit (diff hunk integrity, secrets in added lines, sensitive paths) combined with `evaluate_pr_gate`, as `valun gh audit-pr` reports it. Like `gate-pr`, it needs no code checkout and no Valun secret, so it runs under `pull_request_target`.

Save as `.github/workflows/valun-audit-pr.yml`:

```yaml
name: Valun PR Audit

on:
  pull_request_target:
    types: [opened, edited, synchronize, reopened]

permissions:
  contents: read
  pull-requests: write

jobs:
  valun-audit:
    runs-on: ubuntu-latest
    steps:
      - name: Audit pull request diff and gate
        id: audit
        uses: fitzss/valun-open@v0.8.28
        with:
          mode: audit-pr
          post-comment: 'true'
```

The verdict is `clean` when the patch audit is clean and the gate passes, else `flagged`. A flagged result exits 1. No bond is checked: this mode holds no Valun secret, so a pull request that is not from a trusted author is flagged by its gate verdict (`needs_bond` or `bond_unverified`) even when its diff is clean; the summary says so.

With `post-comment: 'true'`, the action maintains one comment beginning with:

```html
<!-- valun-pr-audit -->
```

It updates an existing matching comment authored by `github-actions[bot]` or the authenticated account, skips an unchanged body, and creates one when none exists. A comment API HTTP 403 records `comment_status: skipped_readonly_token` without crashing the audit. The findings name a pattern, never the secret itself.

## Inputs reference

Quote boolean and numeric input values as strings in workflow YAML.

| Input | Default | Applies to | Meaning |
|---|---|---|---|
| `mode` | `'gate-pr'` | All | Exactly `gate-pr`, `audit-pr`, `verify-bundles` or `payout-watch`. |
| `payee` | Unset | `gate-pr` | Required maintainer Valun handle or `vp_...` participant ID. |
| `min-bond` | `'0'` | `gate-pr` | Minimum bond in whole Credits. Positive values are converted to Credits × 1,000,000 nanoERG; zero adds no positive minimum. |
| `post-comment` | `'false'` | `gate-pr`, `audit-pr`, `payout-watch` | `'true'` enables the sticky gate comment, the sticky audit comment, or payout transition comments. |
| `fail-on-unbonded` | `'true'` | `gate-pr` | Exits 1 unless the verdict is `exempt` or `bonded`. Set `'false'` for advisory evaluation. |
| `bundle-glob` | `'evidence/**/*.json'` | `verify-bundles` | Glob relative to `$GITHUB_WORKSPACE`. Paths and symlinks resolving outside the workspace are refused. |
| `expected-network` | `'valun-testnet-1'` | `verify-bundles` | Network the verified evidence must name. |
| `watch-config` | Unset | `payout-watch` | Required path to the watch configuration, relative to `$GITHUB_WORKSPACE`. |
| `valun-profile-json` | Unset | `payout-watch` | Required secret containing the maintainer’s `default.json` profile as JSON or base64-encoded JSON. Never echo it. |
| `server` | `'https://valun.tech'` | Online modes | Valun server URL. HTTPS is required; local tests may use `http://127.0.0.1:PORT`. |
| `github-token` | `${{ github.token }}` | GitHub API operations | Token for API reads and optional comments. Its permissions come from the calling workflow. |
| `valun-version` | Numeric version in `valun==0.8.28` | Package-install fallback | Package version installed if the action’s bundled Python source is unavailable. Leave the default when using the pinned action. |

## Outputs reference

GitHub Actions exposes outputs as strings. Mode-specific fields are meaningful when that mode produces them.

| Output | Meaning |
|---|---|
| `ok` | Result as `'true'` or `'false'`. An advisory gate’s successful process exit does not turn a failing verdict into passing evidence. |
| `mode` | Selected action mode. |
| `verdict` | Mode-specific verdict, including the PR gate verdict in `gate-pr` and `clean` or `flagged` in `audit-pr`. |
| `bond-id` | Bond deal or presentment identifier reported by the PR gate, when present. |
| `claim` | Claim marker value when available. Parsed claim text alone does not authorize a payout. |
| `verified-count` | Number of files successfully verified by `verify-bundles`. |
| `summary-json` | Structured JSON report for the selected mode, including its detailed results. |

For a step with `id: verify`, the count is available as `${{ steps.verify.outputs['verified-count'] }}`. Pass outputs through `env:` before consuming them in scripts; keep them out of shell command interpolation.

## Contributor claims and payout acceptance

Join once using your own handle and existing owner-approval policy:

```sh
uvx --from valun==0.8.28 valun join --sandbox --handle YOUR-HANDLE --operator "YOUR NAME"
```

Post a fresh comment on the configured bounty issue or PR containing this line, with your actual handle, outside Markdown fences:

```text
Valun-Claim: YOUR-HANDLE
```

Check progress:

```sh
uvx --from valun==0.8.28 valun gh claim-status --repo OWNER/REPO --issue 123
```

`claim-status` is read-only. It reports the available bill, claim, payout and counter evidence, a stage and a suggested next command. Use `--json` for structured output, `--claimant HANDLE` to select a Valun claimant, or `--github-author LOGIN` to select the GitHub author when inspecting issue claims.

| Stage | Next step |
|---|---|
| `bill_open_unclaimed` | Post your claim. |
| `claim_unreadable` | Post a fresh, correctly formatted claim comment. |
| `claimed_awaiting_offer` | Wait for the maintainer’s watcher. |
| `payout_offered` | Review and accept the reported payout deal. |
| `payout_accepted_awaiting_transfer` | Wait for the watcher and any required approvals or consent. |
| `paid_ready_to_present` | Follow the suggested command to inspect or use the issuer’s counter. |
| `redeemed_at_counter` | Inspect the reported counter-redemption evidence. |
| `no_bill_or_claim` | Check the repository, issue number and selected claimant. |

When offered a payout, replace `DEAL_ID` with the reported ID:

```sh
uvx --from valun==0.8.28 valun gh accept-payout DEAL_ID
```

Use the joined profile named by your claim. For a named profile, place `--profile NAME` immediately after `valun`.

`accept-payout` verifies the offered deal, accepts it and delivers the required `claimed` acknowledgement. It can be repeated for the same deal. Follow any owner-approval instructions, then check `claim-status` again. Acceptance does not itself make the maintainer’s payment; a subsequent watcher cycle advances it.

## Evidence Honesty

On **`valun-testnet-1`**, Credits, tERG and test reserves carry **no real-money value**.

Report the event actually observed: a signed bill, an offered or accepted payout, an issued note, a transfer, a counter presentment, a signed set-off, a tracker commitment or an on-chain redemption. Keep pending states pending.

A verified signature establishes what a key signed. It does not prove live collateral, current spendable holdings, external monetary settlement or the quality of contributed work. Tracker netting is **committed, not final**; a set-off settles nothing externally. Read the [Trust model](https://valun.tech/trust) for the operator assumptions.

Team, operator-controlled and synthetic runs remain team tests. They do not establish voluntary external stranger trade; `first-light` stays `0` for team runs.