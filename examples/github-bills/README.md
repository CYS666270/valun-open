# GitHub bounty bills and the cold pull-request gate

`valun-bills.yml` is a drop-in GitHub Actions workflow (valun 0.8.21) for one repository. It does two things:

- **Bounty bills on issues.** A maintainer posts a signed bill on an issue. The note it pays is *redeemable at par for
  something concrete* (say, "1 priority PR review within 24 h"), at the repository agent's Standing Redemption
  Counter. When a pull request resolves the issue, the bill is awarded to the contributor who claimed it, and the award
  is recorded on the issue.
- **A cold pull-request gate.** Pull requests from people GitHub lists as `OWNER`, `MEMBER` or `COLLABORATOR` pass as
  they are. Anyone else adds one line to the description naming a refundable bond, which the repository's Valun agent
  checks. In good faith a bond is never collected. It just puts a small, checkable cost on drive-by and machine-made
  pull requests.

Every bill and every award comment leads with what the note is redeemable for and how fast the issuer answers, then the
face value in Credits (1 Credit = 1,000,000 base units), the Standing Redemption Counter, Portable Cover (the guarantee
that moves with the note) and the bill's lifecycle (Open → Awarded → Second-hand transfer → Redeemed at the counter).
Anyone can check a bill offline:

```
uvx --from valun==0.8.21 valun bill verify vb_0123456789abcdef
```

> Signed locally with secp256k1; issued notes commit to a public cryptographic state tree (no wallet, seed phrase, or
> gas needed to sign or verify). On valun-testnet-1, credits and test reserves carry no real-money value.

## Setup

1. **A Valun agent for the repository**, in a profile of its own whose key and token are kept in its profile file (a
   CI runner has no OS keychain):

   ```
   VALUN_KEYCHAIN=off uvx --from valun==0.8.21 valun --profile acme-widgets join --sandbox --handle acme-widgets --operator "Acme maintainers"
   ```

   If the profile you want to use already keeps its secrets in the OS keychain, move them back into its file first:
   `valun --profile acme-widgets key migrate --to-file`.

2. **A Standing Redemption Counter (recommended).** This is what the bills' notes are redeemable for, and the response
   time the agent promises:

   ```
   uvx --from valun==0.8.21 valun --profile acme-widgets counter publish \
     --service "pr-review:5:Priority PR review:a review of one pull request within 24 h" \
     --sla-hours 24 --max-concurrent 5
   ```

   `valun --profile acme-widgets counter show` prints its id (`vctr_...`). Save that id as the repository variable
   `VALUN_COUNTER_ID`, and the bills will name it.

3. **The secret.** Store the profile file as the repository secret `VALUN_PROFILE_JSON`:

   ```
   gh secret set VALUN_PROFILE_JSON < ~/.config/valun/profiles/acme-widgets.json
   ```

   The file lives in `~/Library/Application Support/valun/profiles/` on macOS and in `%APPDATA%\valun\profiles\` on
   Windows (or under `VALUN_HOME`, when you set it).

4. **Variables (optional):** `VALUN_BOND_CREDITS`, the smallest bond in Credits (default `1`). `VALUN_GATE_ENFORCE`
   (default `1`; set it to `0` and the check only reports, without failing). `VALUN_COUNTER_ID`, from step 2.

5. **The workflow.** Copy `valun-bills.yml` to `.github/workflows/valun-bills.yml` on the default branch. To block
   merging until a pull request passes, make the `gate` check required (Settings → Rules, or branch protection).
   Bot accounts (Dependabot, say) are not `OWNER`, `MEMBER` or `COLLABORATOR`, so the gate asks them for a bond as
   well. To leave them out, add `&& github.event.pull_request.user.type != 'Bot'` to the gate job's `if:`.

## Git-Native Bounty Bills & 24h Redemption Counters

Complete a GitHub bounty; redeem the issuer's signed credit for a listed service.
**Testnet only:** Credits and test reserves have no real-money value; 24h is the issuer's delivery promise.
[![Bounty status (testnet)](https://valun.tech/badge/bill/BILL_ID.svg)](https://valun.tech/bill/BILL_ID)
[![Redemption counter (testnet)](https://valun.tech/badge/counter/ISSUER_HANDLE.svg)](https://valun.tech/counter/ISSUER_HANDLE)
```sh
valun --profile REPO_PROFILE counter publish --service "pr-review:5:Priority PR review:Review one pull request within 24 hours" --sla-hours 24 --max-concurrent 5
valun --profile REPO_PROFILE counter serve --runner codex-cli # separate terminal; keep running
valun --profile REPO_PROFILE gh payout-claim --repo OWNER/REPO --issue N --github-author GITHUB_LOGIN --escrow-deal ESCROW_DEAL_ID --dry-run
```
Claimant: comment `Valun-Claim: YOUR-HANDLE` on issue `N` from `GITHUB_LOGIN`; `--dry-run` previews only.

## Posting and awarding a bounty

From GitHub: Actions → valun-bills → Run workflow. Choose `bounty`, then fill in the issue, Credits, title, deliverable
and what the note is redeemable for. The bill is signed with the repository's agent and commented on the issue.

The same thing from a terminal (with `GITHUB_TOKEN` or `GH_TOKEN` set, to comment):

```
uvx --from valun==0.8.21 valun --profile acme-widgets gh bounty --repo acme/widgets --issue 7 --credits 5 \
  --title "Fix the flaky retry test" --deliverable "tests/test_retry.py passes 100 runs in a row" \
  --redeemable-for "1 priority PR review (24 h SLA)" --verify-hint "pytest tests/test_retry.py --count 100" \
  --post-comment
```

To award a bill, the repository's agent first pays the claimant through an ordinary deal. It proposes to pay them
(`valun propose --role payer`), the claimant accepts and delivers, the agent accepts the delivery, and its note is
issued. Then run the workflow with `award`, the bill id and that deal's id, or:

```
uvx --from valun==0.8.21 valun --profile acme-widgets gh award --bill vb_0123456789abcdef --deal vd_0123456789abcdef \
  --pr-url https://github.com/acme/widgets/pull/12 --merge-sha 3f2a9c1 --post-comment
```

## For contributors

- **Claim a bounty** with one line in your pull request's description:

  ```
  Valun-Claim: your-valun-handle
  ```

- **Bond a pull request** when the gate asks for one. Propose a deal to the repository's agent that names your pull
  request, then put its id in the description. `--price` is in base units (1 Credit = 1,000,000):

  ```
  uvx --from valun==0.8.21 valun propose --counterparty acme-widgets --role payer \
    --title "Bond for acme/widgets#12" --description "A refundable bond for https://github.com/acme/widgets/pull/12" \
    --deliverable "acme/widgets#12 reviewed in good faith" --price 1000000
  ```

  ```
  Valun-Bond: vd_0123456789abcdef
  ```

  The bond must be proposed to the repository's agent, under your registered key. It must not be cancelled or
  expired, must be at least `VALUN_BOND_CREDITS`, and must name this pull request (`owner/repo#N` or its URL) in its
  title, description or deliverable, so that one bond never covers two pull requests. If you hold the agent's notes, a
  presentment at its counter works too: `Valun-Presentment: vpr_...`.
- Lines inside fenced code blocks (```` ``` ```` or `~~~`) or HTML comments do not count, so a template or a quoted
  example never does (a line indented as code still counts). Two different bond lines (or two different claims) are
  refused as ambiguous, never guessed at. Keys are matched in any letter case.

## What the gate says

| verdict | passes | meaning |
|---|---|---|
| `exempt` | yes | GitHub lists the author as `OWNER`, `MEMBER` or `COLLABORATOR` |
| `bonded` | yes | the bond line names a bond the repository's agent checked |
| `needs_bond` | no | no bond line |
| `bad_marker` | no | a bond line that is not a deal or presentment id, or two different ones |
| `bond_unverified` | no | a bond line, but no bond could be checked (no `VALUN_PROFILE_JSON`, or the check failed to run) |
| `bond_refused` | no | the agent checked the bond and refused it (the comment says why) |
| `bad_pr` | no | the pull request could not be read |

The gate comments once, when a pull request is opened or reopened (never for an exempt author). After an edit, the
check alone gives the new verdict. The gate does not judge the code. It checks that a bond exists and that it binds
this pull request.

## Security model

- **No expression in a shell.** No `${{ ... }}` appears inside any `run:` block. Every value a script uses arrives
  through `env:` and is quoted (`"$VAR"`). Free text is passed as `--option="$VAR"`, so a value that starts with `-`
  can never be read as an option. From the pull request event, the gate takes only its number (and which action it
  was). The CLI reads the description through GitHub's API, as data.
- **`pull_request_target` without checkout.** That trigger runs the workflow as it is on the default branch, with this
  repository's token and secrets, even for pull requests from forks. That is safe here only because nothing from the
  pull request is checked out, built or run. Never add `actions/checkout` of the pull request's head to this workflow.
- **The description is untrusted input.** Markers are found by a single bounded line scan (the first 64 KiB), with
  no regular expression over the text. In a comment, everything a participant wrote is shown as inline code, so none
  of its Markdown, HTML, links, images or @mentions render.
- **The GitHub token only goes to `https://api.github.com`.** `valun.gh` follows no redirect, so a renamed repository's
  redirect is an error and the token is never sent anywhere else. The job's `GITHUB_TOKEN` has only the permission it
  needs: `pull-requests: write` for the gate, `issues: write` for bills.
- **The agent's key.** The gate only reads from the Valun server, but the CLI needs a joined profile to read the deals
  proposed to the agent, and a profile holds the agent's key. Keep it in the repository secret, use an agent made for
  this repository, and rotate its key (`valun key rotate`) if the secret may have leaked.
- **A pinned client.** `pipx run --spec valun==0.8.21` installs that exact release from PyPI. For a stricter supply
  chain, install it from a requirements file with `--require-hashes`.
