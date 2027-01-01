# Changelog

## Unreleased

- Reviews can omit the original scenario when resolving a known finding. The bot restores the original text and still requires the usual evidence to close the finding. Invalid findings now identify the first failed field without quoting review text (Fleet TASK-720).

## 0.2.46

- Reviews of open blockers include a file diff from the first report so reviewers can distinguish a fix from a mistaken finding. If a withdrawal is refused, the check summary and PR review comment explain why and what to do next. Withdrawal acceptance rules are unchanged (Fleet TASK-716).

## 0.2.45

- A reviewer can withdraw a mistaken blocker using cited lines the diff shows are unchanged since the original review, even if edits elsewhere shifted their line numbers. The judge still verifies the withdrawal. If pinned excerpts changed, exceed the limits, or cannot be read, the review explains why they were not sent to the judge (Fleet TASK-692).

## 0.2.44

- When two reviews of the same commit agree that a prior blocker was fixed and cite the fix, the bot can approve instead of asking for a human if the fix score is the only thing holding it back. The review notes which fixes were accepted by agreement, not by score (Fleet TASK-653).

## 0.2.43

- An initial ambiguous verdict now explains that it is eligible for automatic re-review and that no override is requested yet. If no new `codex-review` starts, comment `/rereview`. Verdicts that require a human after re-review keep their existing override instructions (Fleet TASK-657).

## 0.2.42

- Refresh `app-approval` immediately after the bot posts its exact-head approval. Signed review webhooks and periodic reconciliation still recover a failed check if GitHub has not yet exposed the approval or the immediate check update fails (Fleet TASK-652).

## 0.2.40

- When the comparison base changes, the bot runs a fresh full review instead of reusing a narrowed review or a receipt missing fix evidence. A narrowed review can omit a previously verified fix that still depends on the old base (Fleet TASK-648).

## 0.2.39

- After two published substantive review heads, the bot verifies prior findings and only accepts new P0 blockers. The reviewer prompt now includes examples from owner overrides that distinguish advisory edge cases from material harm (Fleet TASK-649).

## 0.2.38

- After a rebase onto a different comparison base, the bot runs a full review instead of reusing verified blocker-fix scores. This applies even when the PR diff is unchanged, since a fix can depend on source outside that diff (Fleet TASK-587).

## 0.2.37

- When a blocker is resolved by a deletion supported by a verified citation to the pinned base, restoring the deleted file requires a fresh review even if the remaining PR diff is unchanged. Existing rules for resolving blockers are unchanged (Fleet TASK-588).

## 0.2.36

- A conflict-only review falls back to full review when main absorbs a previously reviewed edit outside the conflict. It also requires the reviewer to read every final resolution line, even when the patch only removes markers (Fleet TASK-612).

## 0.2.35

- When both GitHub API budgets block revoking an older approval after a review refusal, the bot keeps the check receipt. An already-authenticated client can retry using recovered reserve without waiting for ordinary API capacity. A cold client still needs ordinary capacity to authenticate (Fleet TASK-635).

## 0.2.34

- When the review provider refuses a review, older approvals for that PR and commit no longer satisfy the bot's merge gates. A fresh full review and a new App approval are required (Fleet TASK-566).

## 0.2.33

- A raw read that selects only a real blank line can now support a citation resolving a prior finding (Fleet TASK-631).

## 0.2.32

- Raw reads with open-ended line ranges no longer let the reviewer resolve a prior finding by citing a nonexistent line after the file's final newline (Fleet TASK-629).

## 0.2.31

- A whole-file raw read no longer lets the reviewer resolve a prior finding by citing a nonexistent line after the file's final newline (Fleet TASK-626).

## 0.2.30

- A prior finding can be resolved by citing lines the reviewer read in a head-only export, such as a vendored `.omp` runbook absent from the review checkout (Fleet TASK-623).

## 0.2.29

- Carry the prior review after a clean `git rebase --rebase-merges` onto `main` when the PR patch is unchanged and the preserved two-parent merges replay without manual edits. An octopus merge recreated by the rebase prevents carry; an unchanged octopus merge in already-reviewed history does not by itself block carry after a later clean two-parent merge from `main` (Fleet TASK-609).

## 0.2.28

- The Fleet divergence advisory counts only completed, published fresh reviews. Cancelled and in-flight attempts do not count, even if they posted a findings comment (Fleet TASK-615).

## 0.2.26

- When processing a delayed `/rereview`, the bot accepts a qualifying published review of the current head instead of rescheduling or superseding active work (Fleet TASK-616).

## 0.2.25

- The bot decides `/rereview` when it processes the comment; it does not wait for a running review to publish. Failed, refused, timed-out, and cancelled attempts do not satisfy the command or count toward the three-head review cap (Fleet TASK-571).

## 0.2.24

- Automatic PR reviews now wait 20 seconds instead of 60 before becoming eligible to start. Rapid pushes within that window still coalesce into one review of the latest head (Fleet TASK-562).

## 0.2.23

- When checking whether a prior finding is resolved, the judge now considers cited changes to the product guarantee backed by matching code or tests. Reclassifying the same defect does not count as a fix. Approval thresholds are unchanged (Fleet TASK-548).

## 0.2.22

- After a merge or linear rebase from `main`, review only verified text-conflict resolutions and recheck prior findings when Git replay proves there were no other PR edits. Waivers and withdrawals still reopen when their cited files change. Unproven syncs take the normal review path (Fleet TASK-595).

## 0.2.21

- Set a per-instance review deadline with `REVIEW_MAX_TIME_SECONDS` (600–1800 seconds, default 600). If a PR with at least 10,000 changed lines times out or the provider refuses it, the review tells authors to split the PR or request a Hestia Override. Review and approval rules are unchanged (Fleet TASK-604).

## 0.2.20

- On a clean merge or rebase from `main` with the same normalized PR patch, publish the previous review on the new head without rerunning the reviewer. Previously published waivers and withdrawals carry only while their cited files still match. Conflict resolutions and changed patches take the normal review path (Fleet TASK-579).

## 0.2.19

- After three distinct published substantive review heads, fresh reviews still verify prior finding IDs. New findings below P0 are summary-only advisories; a new P0 still blocks and the check directs project Main to triage the exact head (Fleet TASK-586).

## 0.2.18

- New simplicity findings block only when they demonstrate P0/P1 harm. P2 findings appear in the summary, not as inline comments, and the bot checks prior rounds for repeats (Fleet TASK-561).

- Configured review approvers can post `/waive F<n> <reason>` as a standalone PR comment after the review completes. A reviewer can withdraw a prior blocker with judge-validated counter-evidence. Both dispositions appear in review output and reopen when the cited files change (Fleet TASK-556).

## 0.2.17

- New P0/P1 findings block only with high confidence and a checked counterargument. Other blocking claims become advisory P2 findings; new P3 observations appear in the summary only (Fleet TASK-557).

## 0.2.16

- The first review asks for all evidenced instances of the same problem in one round (Fleet TASK-558).

## 0.2.15

- Neutral `codex-review-shadow` checks now report blocking finding IDs, severities, categories, and fixed category-based titles in `shadow-measurement-v2`. The full count remains available when finding details exceed the summary limit (Fleet TASK-576).

## 0.2.14

- A dedicated `shadow` instance reports measured verdicts as completed neutral `codex-review-shadow` checks. It does not publish PR reviews, approvals, or merge-queue checks (Fleet TASK-563).

## 0.2.13

- When the bot detects a provider refusal (including typed Codex refusals and other supported refusal signals), `codex-review` fails with `provider refused; no review performed` and no verdict (#128).
- Anthropic classifier refusals that the pinned OMP version drops still appear as generic non-passing results (Fleet TASK-570). `/rereview` coverage is unchanged (Fleet TASK-571).

## 0.2.12

- **Before upgrading, let all pending legacy review carries finish publishing.** For any head whose carry was still pending at upgrade, post `/rereview` after the carry finishes and wait for a fresh passing review of the current head before merging. Do not rely on the recovered success (#77).
- When the bot records a runner loss, including when it finds the runner already missing at startup, `codex-review` marks the original check failed so that attempt cannot satisfy branch protection. If GitHub cannot accept the update, the bot retries it even after a restart. The single automatic same-head retry uses its own check. Other interrupted reviews recovered at startup also fail the original check rather than marking it neutral (#112, #113).
- After two runner losses on the same head, automatic reviews and GitHub check reruns no longer restart that head. Use an authorized `/rereview` or push a new head (#114).
- For normal review scheduling, when a live PR read confirms that a delayed push notification is for an older head, the bot ignores it rather than replacing the current review (#115).
- If GitHub does not confirm creation of a replacement review check, the bot looks for the original check instead of posting another one. The lookup window survives restarts. After five minutes, a successful lookup that still finds no check fails the attempt and stops automatic same-head retries. Push a new head or use an authorized `/rereview` (#117).
- If an initial PR read is unavailable while preparing or starting a replacement review, the bot defers it so the retry can reuse its queued check. A live read that confirms the PR is no longer eligible can still cancel the review (#118, #119, #120).
- If the final PR read fails with a timeout or network error after the bot attaches a replacement check during startup, the bot tries to mark that check failed. If that final PR read is rate limited instead, the review stays queued (#121).
- If a runner is lost on the second attempt after a retry for changed PR context, an eligible push notification for that same PR and head waits for the failed check update without using a delivery attempt. It then goes through the normal live approval path. Other webhook paths and periodic approval reconciliation do not wait (#122, #124).
- A push notification for the same head no longer reschedules an already queued explicit review request, including one waiting in retry backoff (#123).

## 0.2.11

- **Before upgrading, freeze merges and drain old approval writes.** Every bot-governed PR that existed at cutover, including drafts, unapproved PRs, and PRs reopened later, needs a fresh passing review and a new App approval for its current head before merging. Dismiss old App approvals before posting `/rereview`; do not rely on a reused approval (Fleet TASK-393, #93).
- If `codex-review` stays `in_progress` after the runner is lost and the terminal check update times out, post `/rereview` to request a new check on the same head under the usual review gates. The old check may remain in progress in GitHub history (Fleet TASK-469).
- For open PRs with pre-upgrade rollback history, use `/rereview` and wait for a fresh passing result on the current head even if earlier App or queue checks are green. If a previously removed file returns and old history lacked the original artifact or a valid line citation, do not rely on a carried approval (#88, #97, #100).
- With a blocker still open, `codex-review` reports `failure`, not neutral or success, for failed attempts (including the first attempt and exhausted retries), restart recovery of failed attempts, draft markers, publication timeouts, and legacy publication recovery. Retry rules and verdicts from completed reviews are unchanged: an opted-in advisory downgrade for one review can still pass without closing the blocker (#108, #109, #110).
- Record rollback paths for accepted code fixes that remove the original artifact, even if a different citation proves the fix. If a file or directory later occupies a recorded path, require a fresh review. Check the original review’s pinned base when its head lacked the file, and keep the blocker open if the original source for a proposed fix cannot be verified. File-only references still do not prove a fix (#106, #107).
- Reserve three requests by default for receipt-only `app-approval` revocations without raising the GitHub request limit. Set `GITHUB_REVOCATION_REQUEST_RESERVE` to 0–20 requests; `0` disables the reserve (Fleet TASK-243, #99).
- Keep settled policy downgrades advisory when a qualifying clean rebase carries a review across a stricter verdict threshold (Fleet TASK-219, #98).
- Keep blockers open when a judge-validated policy downgrade does not match the original finding or its origin is missing (Fleet TASK-355, #96).
- Keep blockers open when an unchanged-baseline claim does not match the original finding or its origin is missing. Use a full review on the next run rather than reusing that blocked result. For old results with a reused finding ID, verify the original defect before merging (#86, #89).
- Use a distinct head commit for each open PR. Two PRs sharing a SHA can supersede each other’s `codex-review` checks, so a green check alone does not identify which PR passed (#95).
- Repository contributions use Fleet’s shared independent review policy and the bot repository’s own manual publication rules (#91).
- A bare citation list with an invalid line number can be read as only its valid prefix. Use separate `path:line` citations and verify each against the changed artifact (#84).

## 0.2.10

- **Before upgrading, let all in-flight review carries finish publishing.** If a carry was still pending at upgrade, post `/rereview` after it finishes and wait for a fresh review of the current head before merging. Do not rely on the recovered success ([#77](https://github.com/cswenor/fleet-review-bot/pull/77)).
- Cross-head review carry now requires proof that files whose removal settled blockers are still absent. Fresh reviews retain that history, and the first completed review after upgrade backfills it from up to 100 earlier completed reviews for the PR. Missing or oversized history requires a fresh review on head advance (#64, #65, #75).
- `codex-review` fails when the published findings still contain a blocker, including when a claimed fix could not be verified. It also fails when an inconclusive re-review drops a blocker still open in the PR's findings ledger. Inconclusive verdicts still follow the existing re-review retry and parking rules. An earlier same-head App approval can remain valid; in non-queue mode, require both Review App checks, `codex-review` and `app-approval` (#70, #73, #74).
- Checks and review comments describe the original blocker when it remains open or is reported fixed. If the original description is unavailable, the bot uses a neutral finding label (#78).
- Document known fix-citation limits and the risk of a reused finding ID. If an ID was reused for a different defect, compare the first and latest reports and verify the original separately before merging; the display change does not change fix validation (#63, #80).
- A protected-main review policy can opt in to accepting a P2/P3 downgrade of a prior blocker from a fresh full review of the exact PR head without a per-finding judge question. Fix claims and the overall review and approval gates are unchanged (#50).
- Signed review dismissals and `hold` label additions preserve their retry attempts when GitHub rate-limit backoff prevents the first live PR read, including when it starts after replay admission. After backoff, the bot rechecks live GitHub state before revoking affected approvals (#42, #44).
- `/health` reports `github_ledger_backoff` and the shared deadline when that backoff prevents the initial open-PR list of a due approval sweep. Later sweep failures do not use that reason (#61).
- Reconciliation cancels matching orphaned queued checks from terminal review attempts, including checks found late or when open-PR discovery fails. Cleanup uses cached authentication and defers when the request budget is unavailable (#62, #69).
- Retain `app-approval` denials for unverified merge-group heads and for unclassified heads after a signed event confirms a dismissal or hold. When drift handling or a sweep confirms a replacement head, the bot tries to refresh its retention window; a failed refresh keeps the prior expiry. The sweep also revokes an existing green check on a replacement head with a hold label or unticked Gate box (#47, #53–#56, #66–#68, #71).
- Skip draft-conversion cancellation when a live read confirms the PR is ready for review. The README documents when to use `/rereview` after draft conversion or when an inconclusive review leaves a prior App approval in place (#52, #57, #59).

## 0.2.9

- Moving a PR to draft or unticking a `Gate:` checkbox now triggers revocation attempts for `app-approval` on affected known merge groups, even if GitHub's queue view temporarily omits them. The bot uses current PR metadata, not the webhook's snapshot.
- If an approval event observes that its PR moved during evaluation, fail `app-approval` on the last observed head other than the one under evaluation, and revoke known merge groups containing that PR. An incomplete queue scan can provide evidence of drift, but cannot grant approval.
- When a review dismissal or hold label uncovers a confirmed block, fail the evaluated PR head and affected visible merge groups. Also revoke known groups omitted from GitHub's queue view if a member shares the blocked commit, even if the blocked PR is not queued. Receipt-only revocation uses the low-priority request budget. Retries evaluate the PR again.
- `/health` reports when the approval sweep last returned without throwing. It becomes unhealthy if a sweep throws or the scheduler skips a due sweep because the GitHub client is already rate limited.
- Keep approvals for unchanged merge-queue prefixes when another PR joins behind them.
- Require regular Git files for trusted review policy, reviewer configuration, and verdict thresholds. Symlinks, submodules, and directories are rejected.

## 0.2.8

- Fix `app-approval` failures when a later GitHub merge-queue entry is still queued without a synthetic head. The earlier group still requires a verified queue prefix and live approval for every member.

## 0.2.7

- Let prior blockers settle on concrete cited fixes to specifications, documentation, and configuration as well as code. The source reviewer and judge distinguish artifact fixes from changes in severity; the bot does not independently verify cited line contents. Policy downgrades still require trusted policy evidence.

## 0.2.6

- The Review App logs a fixed reason code, stage, and available commit SHAs for direct merge-group evaluation and per-head ref verification failures. Newly failed `app-approval` checks from those paths include the same details. Indirect PR-event and reconciliation fallback revocations retain their generic summaries; unchanged results are not republished.
- Report advisory review divergence in existing findings comments at four distinct source-reviewed heads. Counts include the current head and eligible recorded history; an earlier comment visible on GitHub can go uncounted. Clean rounds without a comment emit no marker, and the marker never displaces findings. Diff growth and same-file recurrence are not bot signals; Fleet uses its own diff-size, round, and finding counts for PR churn. No extra GitHub calls or changes to approvals or check conclusions.

## 0.2.5

- Ask one citation-based question for unchanged-baseline findings. Set `baselineUnchangedMin` to calibrate their settlement independently; when omitted, they still use `priorResolvedMin`. Code fixes and policy reclassifications are unchanged.

## 0.2.4

- Evaluate unchanged-baseline findings using the independent review's cited base/head evidence and trusted policy, without sending the raw PR diff or source excerpts that could exceed the judge's input limit.
- Log sanitized diagnostics when the hosted judge is unavailable.

## 0.2.3

- Restore the calibrated per-blocker judge question for cited code-fix resolutions instead of asking the judge to re-review source excerpts. Unchanged-baseline and trusted policy checks are unchanged.

## 0.2.2

- Accept omitted or null resolution reasons on open findings and null baseline lines. Resolved findings still require a resolution reason and the existing citation checks.

## 0.2.1

- Verify each prior blocker’s cited code fix independently. An unrelated open blocker no longer prevents a verified fix from settling or causes it to reopen in later reviews.
- Let a prior blocker settle as unchanged baseline when the judge confirms pinned base/head evidence and trusted policy says it does not block the PR. Unverified claims remain blockers.

## 0.2.0

- Start with a full PR review at `REVIEW_ROUND1_THINKING`. On compatible follow-ups, narrow to the delta at `REVIEW_THINKING` only when the base tree is unchanged and the last completed review inspected source directly. With a changed base tree, the head-to-head delta is optional context for a full review. Explicit check reruns also get a full review.
- Reuse settled reviews on clean rebases and pure main merges only when the normalized PR patch, trusted policy and reviewer route, and PR title/body still match.
- Opt in to `REVIEW_FAST_CI_CHECKS` to wait for every named check to pass on the exact PR head before starting Codex. Explicit `codex-review` check reruns bypass the wait.
- Finding replies and builder prose no longer start a review. Push a new commit, post `/rereview`, or rerun the `codex-review` check. Explicit comment requests are not capped per head.
- Report P2/P3 findings as advisory without blocking review approval or requiring deferrals. Continue verifying every prior blocker and require trusted policy-change evidence before accepting a downgrade.
- Document when a single-writer polling bot should reconcile an uncertain GitHub write and when unnecessary machinery warrants a Simplicity finding.
- Preserve completed review results and settled findings when optional approval or evidence updates fail.

## 0.1.3

- Review the exact PR head even when GitHub’s pull-request ref is missing or lags after a push. If the expected commit cannot be fetched and verified, `codex-review` reports neutral `head_ref_stale` instead of a workspace export failure.

## 0.1.2

- Switch the default OpenAI reviewer route and accepted model to Sol 6.2, including transcript validation and the image startup check. Existing instances must migrate their reviewer configuration to `openai-codex/gpt-6.2-sol`.
- Pin OMP 18.22.2 with its verified public asset checksum for the updated reviewer runtime.
- Supply verified Sol 6.2 metadata in the isolated runner policy; existing installations must update their mounted `reviewer-models.yml` alongside the image.

## 0.1.1

- Keep new merge-group approval checks pending while initial queue membership/ref visibility settles (five reads with 250 ms, 1 s, 2 s and 4 s backoff). Exhaustion fails closed for that synthetic head; member approval and hold failures are never retried.
- Scope merge-group evaluation/publication failures to that group's synthetic head, preserving independently verified PR heads and other groups. Repository-wide discovery failures during reconciliation still revoke known authority.
- Persist synthetic-head member PR/head dependencies in an additive SQLite column. PR-local discovery/invalidation loss revokes only that PR head and known dependent groups; legacy unknown mappings fail closed until fresh reconciliation. An errored group no longer skips validation of later queue entries.

## 0.1.0

- Add an annotated-semver release workflow with verified main ancestry, full tests/image build, protected publication environment, immutable digest receipts and refusal to replace existing image tags/releases.
- Add an App-owned app-approval required check for exact-head approvals and holds, signed review/head/merge-group events and periodic live reconciliation of every PR and queue prefix; generic Actions hold enforcement remains unchanged.
- Extract a project-neutral, single-repository review bot with synthetic fixtures and fresh public history.
- Default to review-only: both custom merge lane and batch merging are disabled.
- Keep native GitHub auto-merge/queue as the supported release path, with required hold enforcement and explicit release authority.
- Configure repository identity, policy, calibration and reviewer routing per instance; isolate Apps, credentials and persistent state.
- Pin public build dependencies and require independent review plus final-head CI for versioned releases.
- Bind approval readiness to the configured reviewer provider and make the standalone Builder CLI independent of missing private wrapper files.
- Preserve every hold-triggered workflow run; bind carried reviews to the original configured model/effort receipt as well as served-model evidence. Old reviews without the receipt require fresh execution.
- Reconcile shared-head PR holds before publishing SHA-scoped success; bind carry-forward to both trusted OMP configuration files and reject missing or changed inputs.
- Require matching reviewer-route evidence at recovered approvals and every legacy merge checkpoint; queue fresh execution instead of approving incompatible persisted reviews after restart.

No release tag or image publication is implied by this preparation. The first semver release requires independent review, green CI and explicit publication approval. The owner authorized MIT licensing and confirmed redistribution rights.
