# Fleet Review Bot

A single-repository GitHub Review App with exact-head reviews and isolated read-only model execution. Each installation owns its App credentials, state database, workspaces, runner, broker and gateway. This repository contains the generic implementation, not a shared multi-tenant service.

## Safety defaults

`MERGE_LANE_ENABLED=false` and `MERGE_BATCH_ENABLED=false` by default. Review-only means the bot can publish checks and exact-head APPROVE reviews; it does not merge, enqueue, enable auto-merge, or update branches. Use GitHub native auto-merge or merge queue as the supported merge path. An authorized release actor arms GitHub only after independent review, required final-head CI, exact-head Review App approval and release authorization. A new push invalidates that authorization.

The legacy direct merge lane remains available only with explicit `MERGE_LANE_ENABLED=true`; its Builder App, CI protocol and batch settings require separate project-specific approval. Do not enable it for native merge mode.

A held PR can still be reviewed and approved. Therefore installations MUST require the `merge-gate` status in their actual live branch ruleset, alongside CI and App-bound review authority. Committed workflow files alone do not enforce protection. Configure stale-review dismissal, independent last-push approval and no builder/admin bypass. Keep an owner-controlled repair path outside the bot's own gate.

## Quickstart for installation tooling

Fleet's planned `fleet review-bot` commands will drive this contract; those commands are not implemented here.

1. Pin an independently reviewed source commit and a tested image **digest**. Never auto-follow a branch or mutable image tag. Create a separate selected-repository Review App and separate Builder App identity for each instance; never reuse another project's keys or SQLite database.
2. Add trusted-main files to the consuming repository: `.github/review-policy.md`, `.omp/config.yml` with its `modelRoles.review` binding, `.omp/unadvised-review.yml`, and `bot/verdict-thresholds.json`. Policy and thresholds are read from the consuming repository's trusted `main`, not from a PR or the image. Missing or malformed policy refuses approval.
   Use the [review policy guidance](#review-policy-guidance) to define the consuming repository's severity and threat model.
3. Calibrate the judge model and thresholds on the consuming project's own data. The shipped threshold file is an **uncalibrated starting example**, not approval to adopt another project's calibration. Retain local calibration evidence privately. The judge's returned model must match `calibratedModel` exactly.
   Optional `baselineUnchangedMin` in `bot/verdict-thresholds.json` must be a finite number greater than zero and at most one. It applies only to unchanged-baseline findings. If omitted, those findings use `priorResolvedMin`, which still governs code fixes and policy reclassifications.
4. Supply the instance environment below through a private secret manager or mode-0600 environment file. Never commit real values. Configure runner model routes and overlays through an instance-specific read-only configuration mount. Saved-reset spending is disabled in the stock overlay; do not enable automatic spending.
5. Deploy the pinned image as separate control-plane, broker, gateway and no-egress read-only runner processes. The image ENTRYPOINT supplies `tini`, not a deployment topology. Use `node /opt/pr-review-bot/bot/server.mjs` for the control plane and `node /opt/pr-review-bot/bot/runner.mjs` for the runner. Isolate `/state`, `/work` and `/sessions` per instance. Keys and judge credentials belong only in the trusted control plane/gateway, never the reviewed checkout or model runner. Hosting, secrets and network adapters are deployment-owner choices; no host or secret-store project is embedded.
6. Install the reusable merge-gate workflow pinned to the same reviewed commit; see its contract below. Require its status in the live ruleset. All other required CI must run on both pull requests and `merge_group` synthetic heads. Enable native queue only when repository capability and synthetic-head checks are proved.
7. Prove a scratch PR: hold blocks before and after queueing, unticked Gate boxes block, a failing review/CI blocks, push dismisses stale approval, fresh exact-head approval permits authorized native auto-merge, actual merge is observed, and rollback restores the pinned compatible image/state. A successful build is not deployment or wake-delivery evidence.

### Per-instance configuration

| Surface | Contract |
|---|---|
| Identity | `GITHUB_REPOSITORY=example-org/example-project`; numeric `GITHUB_APP_ID`, `REVIEW_BOT_USER_ID`; `REVIEW_BOT_LOGIN=example-review[bot]` |
| Builder identity | `BUILDER_BOT_LOGIN=example-builder[bot]`, numeric `BUILDER_BOT_USER_ID`; not needed in shadow mode |
| Human authority | `REVIEW_APPROVERS=example-owner:1004`; explicit nonempty comma-separated login:id pairs; not needed in shadow mode |
| Mode | `REVIEW_BOT_MODE=off\|advisory\|approve\|shadow` is required; use advisory until calibration and live protection are proved |
| Credentials | `GITHUB_APP_PRIVATE_KEY_B64`, `GITHUB_WEBHOOK_SECRET`, `OMP_GATEWAY_TOKEN`, `TYPESAFE_API_KEY`; names only, never values in source/logs/argv |
| Runtime | `RUNNER_URL` (default `http://runner:8081`), `GATEWAY_URL` (`http://gateway:4000`), `STATE_ROOT=/state`, `WORK_ROOT=/work`, `SESSIONS_ROOT=/sessions`, `PORT=8080` |
| Reviewer route | `REVIEW_MODEL` defaults to `openai-codex/gpt-6.2-sol`; also supports `anthropic/claude-opus-5-5`. `REVIEW_THINKING=low\|medium\|high` sets delta-review effort (default medium). `REVIEW_ROUND1_THINKING` sets full-review effort (default high when `REVIEW_THINKING` is medium, otherwise inherits it). The runner and transcript classifier validate the dispatched route |
| Runner policy | Mount per-instance `reviewer-models.yml` and `reviewer-overlay.yml` read-only at `/opt/pr-review-bot/config`; stock policy disables fallback, advisors and saved-reset spending. When upgrading to v0.1.2, also update the mounted `reviewer-models.yml`: its explicit Sol 6.2 metadata lets isolated runners resolve the model without provider credentials |
| Builder CLI | `scripts/builder/builder.mjs gh ...` uses `REVIEW_BOT_BUILDER_REAL_GH` for the installed real gh executable; mark builder checkouts with `git config review-bot.builder true` to require Builder App credentials and refuse `gh auth`. Unmarked checkouts retain ordinary gh identity |
| Limits | `REVIEW_CONCURRENCY=2`, `RETENTION_DAYS=180`, `RECONCILE_INTERVAL_MS=60000`; `GITHUB_REVOCATION_REQUEST_RESERVE=3` (whole requests, 0–20) |
| Review deadline | Set `REVIEW_MAX_TIME_SECONDS` in the trusted control-plane environment (whole seconds, 600–1800; default 600). The `codex-review` check records the deadline used. On PRs with at least 10,000 added plus deleted lines, a timeout or provider refusal gives split/Override guidance in that check. Size is a heuristic, not proof of the cause or a limit on admission |
| Fast CI | `REVIEW_FAST_CI_CHECKS` is an optional comma-separated list of exact check-run names. The latest run of each name must succeed on the current head before the bot starts the reviewer. Leave empty to disable |
| Native mode | Explicitly set `MERGE_LANE_ENABLED=false`, `MERGE_BATCH_ENABLED=false`; configure GitHub rulesets, not a second custom merger |
| Legacy opt-in | Builder client/key environment, `MERGE_BATCH_MAX_SIZE` (1–5), `MERGE_BATCH_COLLECT_SECONDS` (0–900); not needed by supported native mode |

The current protocol targets the `main` base branch. Each instance is single-repository; webhook repository identity and installation grants must match it. Approval mode degrades to advisory if gateway/judge readiness is unavailable; inspect `/health` rather than assuming requested mode became effective. `/health` includes image revision and merge-lane state. Verify the deployed image digest separately.

A `shadow` instance needs its own Review App, webhook and state, and both
`MERGE_LANE_ENABLED` and `MERGE_BATCH_ENABLED` disabled. Omit the Builder identity,
Builder credentials and `REVIEW_APPROVERS`. Subscribe the App to `pull_request`
only; give it Checks write and read-only repository permissions.
It publishes completed neutral `codex-review-shadow` checks on PR heads, with
the measured verdict and would-be conclusion in the summary. It does not post
PR comments or reviews, `app-approval`, or merge-group checks. Do not make the
shadow check required or switch an existing reviewer with populated state to
shadow mode. Confirm any aggregate gate ignores the new check and producer
before enabling it on a live repository.
`codex-review-shadow` cannot be re-run manually: push a new head or wait for
the next PR update.

Shadow publication is at-least-once, deduplicated at analysis time. A lost
POST reply followed by expiry or a PR close/reopen can leave multiple completed
neutral checks for the same PR head. On lookup expiry the bot retries publishing
the saved result, not running the review again. Every check summary includes a
`shadow-measurement-v2` JSON line with the PR, head SHA, attempt nonce, verdict,
unresolved blocking-finding count, and one-based local publication attempt index
for that PR. The attempt index is not the measured round count. V2 also includes
blocking finding IDs, severities, recognized categories, and fixed category-based
titles, never reviewer prose. Use the PR and finding ID to join to the private
ledger. If the check summary cannot fit all details, `blocking_findings_truncated`
is true and the total count is unchanged. The Fleet collector still reads v1
records from earlier releases.

For analysis, use only completed neutral records from the dedicated App that
match an enrolled `(PR, head SHA)` pair. HEAD SHA alone does not establish
cohort membership. For each pair, use the latest completion, breaking ties by
check ID. `ambiguous` means a scored judgment. An outage or unusable judge
response uses `unavailable`, with `reason` set to `verdict_unavailable` or
`judge_receipt_unscored` respectively.

If GitHub rejects the update to a historical cancellation check with HTTP 422,
the bot starts and processes other checks. `/health` returns 503 and lists the
affected reviews, PRs and check runs under `cancellationTerminalRejections`
until they settle. The bot waits at least one minute before retrying that check.

The bot can cancel a leftover queued check from a terminal review attempt even
when listing open PRs fails. Cleanup only touches matching checks from this App
and defers when cached authentication or the request budget is unavailable.

Only receipt-only `app-approval` revocation PATCHes can spend the GitHub request
reserve. They first try their ordinary priority; reads, authentication and new
check creation always use ordinary capacity. The default of three leaves room
for several historical check updates or retries while taking less than 0.1%
of the existing 4,000 primary charges. The maximum of 20 reserves at most 0.5%
of that budget. The rolling totals (4,000 charges and 10,000 wire attempts),
GitHub backoff and core-rate-limit floors are unchanged.
The reserve is shared across deliveries and restarts. It does not guarantee a
revocation if the required reads or authentication cannot run, or if the
configured reserve is spent. Set it to `0` to disable the reservation. `/health` reports
the configured limit and attempts spent from the reserve.

During reconciliation, a failed PR's listed check gets the first denial
attempt, followed by its confirmed held replacement and known dependent
checks, before more queue discovery. An unfinished denial stays scoped to
that evaluation. A provider refusal is retried by the next due sweep even
if a same-head rereview cancelled its publication. The retry stops if a
later qualifying full review already approved that PR and commit. If a
receipt is missing or the earlier write's outcome is unknown, the bot needs
ordinary capacity to look up the check. Neither pool overrides GitHub backoff.

When a prior blocker stays open or is reported fixed, the check and review
comment describe the original blocker. If that description is unavailable,
they identify the blocker by a neutral label such as `finding F1`.

Finding replies are read as evidence, not treated as review requests. For a
blocker, push a fix or post an explicit `/rereview` PR comment. You can also
re-run a `codex-review` check whose receipt identifies the PR. Only the check
rerun bypasses the fast CI gate for a model run.

Configured `REVIEW_APPROVERS` can post a standalone `/waive F1 <reason>` PR
comment for an open finding, using its published ID and a plain-text reason
of up to 200 characters. Post it after the current review has settled; if
posted too early or on a superseded review, post a fresh comment after the
current one completes. A waiver requests a fresh review, not an approval.
Reviewers may also withdraw a prior blocker by citing pinned counter-evidence
that the judge verifies. Both dispositions show in the review. A disposition
no longer applies if the cited files change or a fresh review reopens the
finding. Restoring the old bytes does not restore the old disposition.

If the bot loses the first runner for a review, it automatically queues a
second attempt on the same PR and head, with a new check. If GitHub cannot
complete the lost attempt's check, the bot retries that update on the
original check, even after a restart. No `/rereview` comment is needed.
If the retry also loses its runner, the bot completes that retry's check too.
The native re-run button and synchronize events no longer start a review for
that PR and commit, even after a successful `/rereview`. Push a new commit or
post an authorized `/rereview` comment to start another review.

For ready PRs, delayed push notifications for older commits do not replace
the review of the current commit.

After three distinct heads on a PR get completed, scored, fresh reviews, a
new review still verifies prior finding IDs but reports new findings below
P0 as advisory P2 in the summary. Retries on the same head, failed or
unpublished attempts, and carried reviews do not add rounds. A new P0 still
blocks through the existing review check; the summary points project Main
to the exact head for triage. Approval and queue rules are unchanged.

The bot adds a Fleet divergence marker at four distinct source-reviewed heads.
Repeat reviews on a head and carried-forward results do not add rounds. The
marker reports review rounds, not diff growth or same-file recurrence. Fleet
uses its own diff size, review-round and finding-count thresholds for PR churn.

The advisory marker uses only spare space in the findings comment. If it does
not fit, it is omitted. Verdicts, check conclusions and merge gates are unchanged.
The marker is included only in findings COMMENT reviews the bot already posts,
with zero additional GitHub calls. A clean divergent round with no findings
COMMENT emits no marker; Fleet's own PR churn thresholds still apply.
Only completed, scored, published fresh reviews count, using the same rule as
the three-head review cap. A saved findings COMMENT alone does not count, and
the current head does not add a round until a qualifying review is published.

Pre-upgrade checks with numeric external IDs cannot be rerun after upgrading,
even with fast CI off. The old format does not identify a PR, and a restored
database can reuse its numeric IDs. Existing results remain intact. Post
`/rereview` on the intended PR to request a fresh verdict; its new check
supports native reruns. An unattributed request cannot reapprove an older
result or bypass CI for a different PR.
The upgrade retires queued legacy native reruns locally without changing
checks whose ownership cannot be proven.

Before upgrading an instance from numeric check IDs, let in-flight check
creation finish and persist its GitHub response. An old queued check without
a confirmed local check ID is not adopted by the new publisher. Use the new
check rather than cancelling an old check whose PR ownership is unclear.

Do not run an old image on a database opened by this version. For rollback,
stop intake and let pending Check and findings COMMENT writes reconcile and
persist their GitHub receipts with the new image. Then stop it and restore the
paired pre-upgrade SQLite snapshot offline before starting the old image.
Restoring SQLite does not undo remote writes: reconcile any GitHub checks or
findings comments created after the snapshot before resuming the old image.

On the first completed review after upgrading, the bot checks up to 100 prior
completed reviews for that PR for files whose removal settled a blocker. If
one of those files returns, the bot reviews the new head instead of reusing
the previous review. If the history cannot establish which files were removed
or exceeds the limit, the bot requires a fresh review rather than reusing a
result on a different head.

After upgrading, post `/rereview` on open PRs whose rollback history was
recorded before the upgrade. Wait for a fresh passing review of the current
head before merging, even if an earlier App approval or queue check is green.
Older rollback history can omit files removed in earlier revisions.

New reviews record a rollback dependency when the bot exports the original
file and accepts the fix, even if a separate citation justified it. Replacing
the file with a directory counts as removing the file, but the bot requires
a fresh review if either a file or a directory occupies a saved path on a
later head. The bot checks the original review's base if the file was absent
from its head and blocks approval if it cannot verify the original source
for a proposed fix. Post `/rereview` after making the source available.
A file-only reference such as `review/original/F1.txt` is still not a valid
closure citation. If an older review lacked the artifact or citation and the
removed file returns, post `/rereview` and wait for a fresh passing review
before merging.

Before upgrading to the release containing [the rollback-history backfill](https://github.com/cswenor/fleet-review-bot/pull/75),
wait for all in-flight carries to finish publishing. A legacy carry that was
still pending when the bot upgraded can publish a successful check before the
backfill runs. For any affected PR, post `/rereview` after the recovered carry
finishes and wait for a fresh review of the current head before merging. Do
not rely on the carried result.

**Upgrades that change approval or review-origin rules (Fleet TASK-393):**
1. Freeze merges in the affected repositories. Drain in-flight publications
   and stop the old bot. Before starting the upgrade, verify that no old
   approval writes remain in flight. Record the cutover: every PR governed by
   the bot that already existed needs fresh review before merging, including
   unapproved PRs, drafts, and PRs reopened later. A stored pass under the old
   rules can lead to a new approval even after the upgrade.
2. Have a maintainer with GitHub review dismissal permission dismiss all App
   approvals based on old results before re-reviewing the affected PR.
   Otherwise a same-head re-review can pass and adopt an approval that came
   from an old result.
3. Once the upgraded bot is healthy, Main posts `/rereview` on each affected
   PR as it becomes eligible to merge. Release that PR only after a new review
   passes on its current head and the App posts a new GitHub approval for that
   review and head. If the run reused an approval, dismiss the old approval
   and request another review. If the repository cannot enforce this per PR,
   keep the repository-wide merge freeze in place.

If publication is still uncertain, dismissal is unavailable, or a fresh
approval cannot be verified, keep the affected PR blocked.

Give the fast PR jobs repository-unique check names: the bot selects by exact name
and head SHA, not by workflow or App. Do not list checks that depend on the
review itself. The newest run by check-run ID must pass, and if runs complete
out of order all runs tied for most recent completion must also pass. Before dispatch,
the bot reads live checks and reconfirms the PR head. Those reads and runner
dispatch are separate operations, not an atomic snapshot or transaction.
GitHub's [commit check-run list](https://docs.github.com/en/rest/checks/runs#list-check-runs-for-a-git-reference)
includes only the most recent 1,000 check suites. If a configured name has
aged out, the bot keeps the review queued; rerun that fast check or use a
verified `codex-review` check rerun for an intentional bypass.
Run selection is limited to the visible suites; a truncated older suite can
also hide an overlapping attempt that completed later.

## Review policy guidance

Use the following contract in trusted `.github/review-policy.md`. Document
the repository's actual threat model rather than assuming it is private.

- **P0 (`blocking`):** critical security or privacy exposure, data loss or
  corruption, outage, or exploitable availability failure.
- **P1 (`blocking`):** a broken acceptance criterion or common supported
  path, or a real security or privacy exposure within the actual threat model.
- **P2 (advisory):** a concrete uncommon edge case or maintainability defect
  below the blocking bar. **P3 (advisory):** style, naming or optional improvement.

Only unresolved P0/P1 findings hold a new bot approval. Require a supported
trigger, observable consequence, violated requirement or boundary, and exact
file/line evidence. Re-review must account for each prior blocker. For each
proposed fix, the independent reviewer should inspect the affected artifact
(code, documentation, specification, or configuration) and cite the change.
The judge evaluates whether the review gives a concrete, cited explanation of
how that change addresses the blocker; it does not inspect the artifact itself.

**Known limitation (Fleet TASK-332):** Fix validation uses the latest
description under a finding ID. If a re-review reused the ID for a different
defect, a fix for that replacement can clear the original blocker. Before
merging, compare the first and latest reports and verify the original defect
separately. Report distinct defects as separate findings; a green check alone
does not establish that the original was fixed.

An unchanged-baseline finding can close only if the independent reviewer reads
pinned base and head source and cites both to show the PR did not introduce,
expose, or worsen the issue. The judge evaluates that cited explanation and the
trusted policy, not the raw PR diff or source excerpts. Missing or redaction-altered
trusted policy prevents baseline settlement but does not stop evaluation of proposed fixes.
A repair to the review-policy artifact can fix a defect in that artifact.
Changing whether the same defect counts as blocking is instead a downgrade,
which normally requires a trusted policy citation and separate judge validation against
the trusted diff. The source reviewer and judge distinguish fixes from downgrades;
the bot does not verify the cited artifact's line contents. A PR's own policy
edits are not trusted evidence for a downgrade. A judge-validated downgrade
settles a blocker only if the claim and current finding match the original
file, category, title and failure scenario. The line may move. Missing or
conflicting origin evidence keeps the finding open and blocking. This check
does not change previously completed results. P2/P3 are visible in reviews
and checks; they never require a fix, deferral or reply.
A qualifying clean rebase carry keeps settled policy downgrades advisory in
the check even if trusted `priorResolvedMin` increases. The carry does not
settle new downgrades; fresh reviews use the current trusted threshold.
Other carry and approval requirements still apply.

After `git rebase --rebase-merges` onto `main`, the bot can carry the prior
review if the PR patch is unchanged and the preserved two-parent merges
replay cleanly. If the rebase recreates an octopus merge (more than two
parents), the bot runs a fresh review instead of carrying the prior one.
An octopus merge that stays unchanged in already-reviewed history does not
by itself block carry after a later clean two-parent merge from `main`.

An unchanged-baseline claim must also match the original blocker under that
finding ID: same file, category, title, and scenario. The cited line may move.
If the origin is missing or does not match, the bot keeps the blocker open and
requires a full review the next time it reviews the PR; it does not carry the
blocked result forward or use it to narrow review scope.

**Results published before this change (Fleet TASK-337):** A reused finding ID
may already have let an unchanged-baseline claim clear a different blocker.
Before merging on such a result, compare the claim with the first report for
the ID. If the defect changed, keep the PR on hold until a full review checks
whether the original defect is fixed or qualifies as unchanged baseline.

To let a fresh full review re-rate a prior blocker as advisory without a separate
per-finding judge question, put this exact bullet on the first nonblank line of
`.github/review-policy.md` on protected `main`:

```markdown
- Fresh full-review prior blocker downgrades: P2, P3
```

Use `P2` or `P3` in place of `P2, P3` to opt in to only that severity.
A missing or malformed first-line bullet leaves normal downgrade handling unchanged.
The full review must cover the exact current head, account for every prior blocker,
read the finding's current file under `review/head/`, and report the same finding as
`still_open` with a severity listed in the opt-in. The finding's ID, file, category,
title and failure scenario must match both the current blocker and its first
recorded blocking report; its line number may change. The policy on protected
`main` pinned at dispatch governs the entire
review, not a finding's citation or text in the PR checkout. Policy changes apply
from the next review: after withdrawing the opt-in, a maintainer can re-request
review of the same head. The overall judge and publication gates still apply, and
a claim that the defect is fixed still goes to the judge. The advisory rating
applies only to this review's publication. The blocker stays in the ledger, and
each later review must account for it again. The bot uses the ordinary check
and App approval lifecycle: an effective blocker in the published findings
fails `codex-review`, even if the judge could not verify a claimed fix. An
inconclusive re-review is neutral only if there is no open blocker in the PR's
findings ledger. If a blocker remains open, a draft marker, a failed review
attempt or a restart reports `failure`, even when a retry is still due.
A citation of a changed trusted criterion can settle the
blocker durably if the judge verifies it; if it does not, an independently
eligible advisory rating can still apply. The judge does
not receive the opt-in directive as trusted criteria. Adding or removing
only the opt-in bullet does not change the review criteria when both receipts
have a criteria fingerprint. Older blocker receipts track only the full policy
hash, so a switch-only edit can still qualify as a legacy proposal. The judge
does not receive a per-finding question without a substantive criteria diff.
A review that uses this opt-in cannot be carried forward or become the baseline
for a partial review.
Independent review, CI, hold and exact-head App approval requirements still apply.

If the bot cannot confirm creation of a replacement review's check, it retries
the check lookup without posting a second check for that attempt. The lookup
window survives restarts. After five minutes, a successful lookup that still
cannot find the check fails the attempt (`queued_check_unconfirmed`). Automatic
same-head retries stop. Push a new head or use an authorized `/rereview` to
request a fresh review after that failure.

**Use a distinct head commit for each open PR.** GitHub's `codex-review` check
belongs to the commit, not the PR. If two open PRs share a head SHA, a newer
check from either PR can supersede the other PR's result. A green check alone
does not show that the bot passed this PR. Push a distinct commit, or close the
other PR and use `/rereview` on the remaining PR before relying on its check.
PR review and approval requirements still apply.

**Known limitations of fix citations.** The reviewer reports fix citations as
prose `path:line` references.

- **TASK-214:** A missing or unrecognized citation can make the entire
  re-review inconclusive instead of reporting the prior finding as still open.
  If the PR's findings ledger still has an open blocker, `codex-review` fails
  even when the structured findings are unavailable.
- **TASK-206:** The prose parser does not reliably recognize paths containing
  spaces. Confirm the exact file and change before treating the finding as fixed.
- **TASK-215:** A citation can pass validation by naming an exported reviewer
  input rather than the changed artifact. Confirm the citation against the
  actual change, not merely a file in the review workspace.
- **TASK-216:** A bare line list with an invalid member can be read as only
  its valid prefix: `src/example.mjs:14,0` can count as `src/example.mjs:14`.
  Use separate `path:line` citations for valid lines and verify each against
  the changed artifact before relying on the reported fix.

When a citation is ambiguous, verify the fix independently before relying on
the bot's review.

Judge request failures produce a `verdict_unavailable` container log event with
sanitized diagnostics, including the HTTP status and provider error type when available.

**Simplicity.** Call out unnecessary state, custom protocols, and one-use
wrappers. Name the smallest direct alternative in `stock_replacement`, such as
one transaction, a uniqueness constraint, or the existing owner and normal
reconciliation. Block only when the change meets P0/P1 criteria. Put unrelated
existing complexity in suggestions; real domain complexity is not a defect.

**Private repositories and single-writer automation.** Where there are no
untrusted public-fork PRs, review against the actual job, token and runner
boundaries; don't require a second isolation layer without a concrete crossing.
This does not grant token or OIDC authority to an unauthorized job. One
automation writer owns each operation, and GitHub is authoritative for live PR
state. If a timeout, lost response or crash leaves a write uncertain, don't
infer success or advance approval. On the next sweep, reconcile the authoritative
PR, head and App identity; adopt only a confirmed matching result, and retry
only when safe to repeat or known not to have landed.

Omit speculative cases with no concrete defect. A transient failure that
reconciles on the next sweep, or a timing window requiring several unlikely
external mutations or legacy faults, is at most P2 unless a supported path or
reachable security boundary meets the higher bar. Prefer normal reconciliation
over multi-phase state machines, reservation journals, synchronous dismissal
writes in reconcile or external services for theoretical windows. Keep supported
paths, exact identities, authorization, trusted inputs and required merge checks strict.

## Merge hold gate

The reusable workflow is `.github/workflows/merge-gate.yml`. Pin `uses: cswenor/fleet-review-bot/.github/workflows/merge-gate.yml@<reviewed-full-commit>` in a trusted consuming workflow and grant only its documented permissions. Never execute PR-controlled scripts with write credentials. A `hold` label (case-insensitive), draft state, or any unticked `Gate:` checkbox blocks release. Queue evaluation must inspect every group member and refuse unknown or incomplete membership; checking only the last queue PR is unsafe.

Callers must pass literal `source_repository: cswenor/fleet-review-bot` and `source_sha: <the-same-reviewed-full-commit>`, trigger on `pull_request_target` hold/body/draft changes and `merge_group: checks_requested`, and grant `contents: read`, `pull-requests: read`, `statuses: write`. See the workflow's complete invocation example. It publishes the explicit `merge-gate` commit status on the live PR or synthetic head, not a misleading base-SHA Actions check. Protect the caller workflow and its source pin as release authority. Queue membership is conservatively the complete contiguous prefix through the matching synthetic head; this can block an earlier entry outside the minimal group rather than risk omitting a held member.

### App-owned approval gate (native bot mode)

The App supports `main` only; other PR/queue base branches always fail its
approval gate rather than gaining authority without periodic reconciliation.
With `MERGE_LANE_ENABLED=false`, the independently deployed Review App publishes
`app-approval` check runs using its own installation identity. Require both
`app-approval` and `codex-review` bound to that Review App integration ID, plus
the project's required CI. The generic Actions `merge-gate` remains hold-only;
it is not the configured App's approval authority.

Signed `pull_request_review` submitted/edited/dismissed, PR head/hold/body/draft
changes, and `merge_group: checks_requested` cause fresh live-state evaluation.
The scheduler also rechecks every open PR and current synthetic queue ref every
300 seconds, independently of whether a review job is active. PR-controlled
workflows, webhook review bodies, workflow artifacts and human approvals never
grant authority. A PR cannot suppress this service's webhook subscriptions by
editing its workflow files. No Actions-write or repository-dispatch permission
is needed.

One exception to webhook timing: if the runner is lost on attempt 2 after a
retry for changed PR context, an eligible `pull_request: synchronize` for that
same PR and head stays `received` without using a delivery attempt while the
terminal `codex-review` failure PATCH is pending. After the PATCH settles, the
scheduler retries the delivery through the ordinary live approval path.
Periodic approval reconciliation and other webhook paths are not delayed by
this wait.

The gate resolves the App's canonical Bot identity and requires its latest
decisive review to be `APPROVED` on the exact live head, for every queue member
and every open PR sharing a check head. Stale, dismissed, wrong-App or human
reviews do not satisfy it. Missing identity, API failures or incomplete
pagination block the gate. New heads have no success until evaluated.

**Known limitation (TASK-193):** A same-head re-review can fail `codex-review`
for a blocker without revoking the earlier GitHub App approval. This includes
inconclusive re-reviews when the PR's findings ledger still has an open blocker.
`app-approval` can remain green even after reevaluation. Require both checks;
do not treat green `app-approval` alone as evidence that no blocker remains.
Cached App check invalidation is tracked in TASK-329.

**Known limitation (TASK-277):** If a re-review of an already approved commit
fails to start or ends inconclusive, the earlier App approval can still count
for that same commit. A green `app-approval` check does not prove that the
re-review passed. Re-request the review (for example, comment `/rereview`) and
wait for a passing result before merging. If the stale approval must no longer
count in the meantime, have a maintainer with review dismissal permission
dismiss it on GitHub.

**Known limitation (TASK-293):** A delayed `synchronize` webhook from when a PR
was a draft can interrupt runner preparation or cancel an accepted rereview
even after the PR is ready. If that happens, comment `/rereview` again once
the PR is ready and wait for the new result.

**Known limitation (TASK-294):** A pending draft conversion can cancel a
review at a publication checkpoint before the bot reads the PR's current
state, even if the PR is already ready. Comment `/rereview` again once the PR
is ready and wait for the new result.

The [draft conversion fix (#57)](https://github.com/cswenor/fleet-review-bot/pull/57)
skips cancellation in the conversion handler only when a live GitHub read
confirms the PR is ready. If that lookup fails, the handler still cancels
the review. This does not change the earlier publication checkpoint.

Missing approvals revoke only queue prefixes containing that PR or its shared
head, not unrelated approved groups; periodic reconciliation reevaluates
current groups after approval returns.
GitHub [rebuilds temporary queue branches after membership changes](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/configuring-pull-request-merges/managing-a-merge-queue#failing-ci)
and uses checks on the rebuilt group. A superseded ref is not merge authority
for its replacement. During a nonempty-queue sweep, the App revokes known refs
still visible without a matching queue head. Their old checks can remain visible
until that sweep. `/health` reports `approvalGateSweep.lastReturnedAt`, when
the sweep last returned without throwing. This tracks execution, not live
verification: a refused or unverifiable group can still receive a red check.
`/health` returns 503 if a sweep throws or the scheduler skips a due sweep
because the GitHub client is already rate limited. If an active shared GitHub
backoff blocks the initial open-PR list of a due sweep, `approvalGateSweep`
reports `failure: "deferred"`, `reason: "github_ledger_backoff"` and `until`
(the shared backoff deadline in Unix milliseconds, not a later budget reset).
Later sweep failures do not get this reason. `/ready` is unchanged.
Only publication receipts and immutable Bot identity are cached; approval,
hold and queue authority are always read afresh. Unchanged results are not
republished, avoiding check-event churn and unnecessary review API consumption.
Direct merge-group evaluation and per-head synthetic ref verification failures
log a fixed reason code, stage, group SHA, and member SHA when known. A newly
failed `app-approval` check from either path includes these details in its
summary. Indirect PR-event and reconciliation fallback revocations retain their
generic summaries.

Known head/check receipts are scoped to App and repository in SQLite and survive
restart. For an unverified group receipt, the `RETENTION_DAYS` window starts at
the first complete sweep that misses the head after its last recorded
observation. A later recorded observation resets that window, including when
a webhook evaluation or a periodic sweep's live PR lookup confirms a replacement
head after the original head moves. This reset is best effort: if saving it
fails, the bot logs the failure and keeps the prior expiry window without
changing the existing denial or delivery retry behavior. An expired receipt no
longer blocks PR-only approval for that SHA.
A remote write first makes its durable receipt unknown, so a crash or
lost response forces a GitHub read before any publication shortcut. Incomplete
PR/queue discovery or revocation fails the refresh and attempts to revoke every
known check; receipts remain until a complete live snapshot proves a head retired.
GitHub API write outages can
prevent remote revocation: disarm/dequeue for an emergency stop, and never
describe this asynchronous check as an atomic merge fence.

A successful `codex-review` judge check alone does not prove an approval was
published. Ordinary approval-count rules cannot select a required App reviewer.

### Minimal native App permissions

| App | Repository permissions | Used endpoints / events |
|---|---|---|
| Review | contents read; pull_requests write; checks write; actions read; issues read; statuses read; implicit metadata read | Mirror contents/commits; PR reviews/comments; codex-review and app-approval checks; CI run/job reads; issue-comment reads; status invalidation. No legacy merge/update-branch/label writes. |
| Builder | contents write; pull_requests write; implicit metadata read | Native branch publication and PR creation/comments/auto-merge. No administration, ruleset, Actions write or legacy batch permissions. Workflow-file publication requires a separately approved workflows permission. |

Review webhook subscriptions: `pull_request`, `pull_request_review`,
`pull_request_review_comment`, `issue_comment`, `check_run`, `check_suite`,
`status`, `push`, `workflow_run`, `merge_group`. Builder needs no webhook events.
Keep both Apps private and install with **Only select repositories**, selecting
exactly the instance's repository. Installation tooling must verify this scope;
a manifest alone cannot enforce repository selection.

Do not add workflow concurrency to the gate or its caller: GitHub replaces pending runs even with `cancel-in-progress: false`, which can discard a held PR's status revocation. Every trigger must run its live-state evaluation.

Because commit statuses are SHA-scoped, the gate checks every open PR sharing the event head, across paginated live membership, before granting success. A held/draft/incomplete PR on another branch with the same commit conservatively blocks that shared authority.
PR events also refuse to authorize a head currently used by an observed synthetic queue entry: only a merge-group evaluation may grant that authority. A missing queue entry does not override an existing App receipt with unverified or unknown group provenance. Queue lookups cover every base represented in open PRs; unavailable membership fails closed.
A signed dismissal or hold event that confirms an exact-head App dismissal or a live `hold` label also records the SHA as unverified when the bot has not previously classified it. While that receipt is retained, only a verified merge-group evaluation can restore success, even if the denied PR closes or changes head. An ordinary PR first seen this way may need a new head. Missing approval alone, draft status, and unticked `Gate:` boxes do not create this fence.

GitHub webhooks/checks are asynchronous. For an emergency hold after auto-merge is armed or a queue group starts, also disable auto-merge/dequeue the PR and verify removal; a delayed workflow cannot revoke a merge GitHub already completed. Do not describe label delivery as a synchronous atomic merge fence.

## Development and maintenance

Requires Node 24, Git, Python 3 and Docker. The fixture identity is synthetic and intentionally independent of the triggering repository:

```sh
env -u GITHUB_REPOSITORY node --env-file=bot/test.env --test --test-concurrency=4 bot/*.test.mjs
docker build --platform linux/amd64 --build-arg GIT_SHA=$(git rev-parse HEAD) -f bot/Dockerfile .
```

CI runs the full existing suite and real Linux image build, without pushing or deploying. The image pins the public OMP release and checksum. Consumer OMP configuration must be compatible with that exact version.

Changes require PRs that meet this repository's [manual review and publication policy](.github/review-policy.md). Release with semver tags and CHANGELOG entries; build an immutable source-SHA image and retain its registry digest. Consumers opt into updates explicitly. Before schema-changing rollout, back up SQLite with writers stopped and document backward compatibility; do not assume an older image can read new state. Keep rollback image/config/state receipts per instance.

### Release procedure

Before the first release, configure the GitHub `release` environment with required
owner/Main reviewers and disallow self-approval. Restrict release tag creation to
authorized maintainers with a tag ruleset; never grant builders a bypass.
The workflow does not establish those GitHub settings itself.
After independent review, green final-head CI and explicit release GO, a
maintainer creates an **annotated** `vMAJOR.MINOR.PATCH` tag on that approved
commit in `main` history. The matching `## MAJOR.MINOR.PATCH` changelog heading
must exist. Pushing that tag runs `Release`: tests and the real image build run
before the protected publication job. No moving `latest` tag is published.

The release asset `release.json` records the full source commit, exact
`ghcr.io/...@sha256:...` image, platform and workflow URL. Both semver and
`sha-<full-commit>` tags are write-once by workflow policy; existing tags or
releases refuse replacement. Registry administrators can still change/delete
tags: consumers must use the digest, never trust tag immutability alone.
GHCR creates a first package private by default. After the first authorized
publication, the owner must make that package public in its GitHub package
settings and verify an anonymous pull of the receipt's digest before accepting
it for installation. Public source does not prove a public package.

An interrupted publication can leave an image without a release. Preserve the
run's metadata/digest; do not delete/repoint tags or blindly rerun. Reconcile
the exact image revision and successful verification job, then have the
authorized maintainer publish the missing receipt/release only. No image
rebuild or new digest is implied by that recovery.

## Provenance

Derived from an existing single-repository review bot and its maintained fork, including exact-head approval, budget/authority fencing, review-only isolation and durable recovery fixes. This public repository starts with one sanitized root commit; private source history, deployment identifiers and captured project content are intentionally not distributed.

## License

MIT. See [LICENSE](LICENSE).
