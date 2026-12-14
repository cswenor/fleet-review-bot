---
name: fleet
description: >-
  Operate the full Fleet project workflow: onboarding, Main Run and inbox waits,
  Pad briefs, fresh builders, task threads, independent review and CI, publication,
  deployment coordination, quota parking, retirement and Orca restart recovery.
metadata:
  version: 0.1.0
---

# Fleet workflow

Read the project's AGENTS instructions, Fleet configuration, roadmap, assigned Pad
item and all handoff comments first. Project bindings supply paths, workspace,
Run, lanes, approval records and deployment policy; examples below are placeholders.
Use the same explicit `fleet --config /private/project/fleet.yml` for every Fleet
command. `orca` below means the executable selected by the installed orca-cli skill,
not an assumed Linux binary. Load orca-cli/orchestration before native operations.
Never print credentials, provider identities, environments or sensitive deploy logs.

## Project policy precedence

A project's own review policy, `AGENTS.md`, and committed project docs take
precedence over this generic recipe where they differ. Follow local reviewer
model routing and any stricter review, arming order or publication gates.
Use policy already in force on the PR's target branch, including the
[shared Fleet review policy](references/review-policy.md) when adopted;
a candidate's changes do not govern its own review or publication.
Project policy cannot waive independent review or green CI on the exact final
PR head. Record that SHA with the review evidence and meet any stricter evidence
requirements. A changed head requires fresh review and CI. Never arm auto-merge
before an accepted exact-head independent verdict or bypass the configured
release policy. `PASS` is the [default](references/review-and-publication.md#opt-in-botnative-auto-merge-mode).
Main may configure `review.accepted_verdicts` only in agreement with the pinned
target policy. A manual-only `BASELINE-ONLY` verdict never authorizes arming.

This clause governs the skill's recipe, not Fleet's generated launcher policy.
The configured release mode controls the generated prompt and is not overridden
by project docs. Main must reconcile any mismatch before launching: use
`publication.release: main` when project policy requires CI, Review App approval
or other sign-off before arming. `none` is for projects that permit arming as
soon as the accepted exact-head verdict is posted, subject to holds and vetoes.

Project policy cannot weaken Fleet's owner-only approvals or safety invariants:
record owner consent before spending saved resets, keep secrets out of shared
artifacts, use only configured lanes and worktrees, fail closed on quota and
launch admission, and never interrupt a live lane outside Fleet's sanctioned
emergency stop procedure.

## Authority and stock-first boundary

- Main coordinates; builders implement only their assigned brief. Main confirms
  every launch; `next` is a read-only proposal, not an automatic dispatcher.
- Builders decide task-local implementation/tests. Main decides scope, public
  contracts, security posture and cross-project changes. Owner alone approves
  budget/reset spending, rollout projects/order, shared-runtime restarts and
  dispatcher mode. Record decisions on Pad before acting; unknown is not approval.
- Use stock omp skill discovery, config overlays and async commands, native Orca
  transport/reply/replay/ack, gh network/CI operations and systemd user services.
  Retain Fleet `next`, `launch`, `restart`, `reconcile`, `wait`, `watch-pr` and task
  threads: stock commands do not provide equivalent admission, overlay/thinking
  pins, exact retirement, Pad durability or whole-PR events. CI-only watches do not
  cover conflicts/reviews/closure/merge-group failure. Standalone builders cannot
  use Dispatch-only native `ask` or claim supervised `worker_done`.
- See the [Orca lifecycle audit (TASK-31)](https://github.com/cswenor/fleet/blob/main/docs/orca-feature-map.md#task-31-stock-first-lifecycle-audit-2026-11-06)
  and the [omp/gh audit (TASK-32)](https://github.com/cswenor/fleet/blob/main/docs/stock-omp-gh-audit.md).
  Recheck installed capabilities before proposing replacements; do not delete
  guards based on similar command names.

## Open the procedure before acting

At each new task or after compaction, read every reference that matches what
you are about to do. Project policy still takes precedence as described above.

| When you are… | The rule that applies | Open |
|---|---|---|
| Installing or updating Fleet in a project | Copy the entire Fleet skill folder and unchanged review overlay; do not overwrite project policy. | [Onboarding and discovery](references/onboarding.md) |
| Installing or proving Fleet on a Mac | CI is not actual-host acceptance; automatic retirement still requires unsupported exact proof and refuses on macOS. | [Common onboarding](references/onboarding.md) and [macOS onboarding](references/macos-onboarding.md) |
| Starting or re-arming Main's wait, recovering a lost delivery, or triaging relays | Use one bound Run Delivery, and process the whole batch before acknowledging it. | [Main startup and inbox](references/main-inbox.md) |
| Proposing or launching a task | Post the brief first; a proposal reserves nothing. | [Brief, propose, launch](#brief-propose-launch) and [quota and PARK](references/quota-and-park.md) |
| Opening a task, carrying a prerequisite, asking Main, or resuming after a decision | A builder stays unbound; use the canonical task thread, not a second decision channel. | [Builder execution and decisions](references/builder-threads.md) |
| Running long work, verifying a fix, steering, or responding to STOP | Bound the waits; process steering before ack. Only the sanctioned emergency stop may interrupt work. | [Builder execution and decisions](references/builder-threads.md), including [verification](references/builder-threads.md#verify-the-assigned-work) |
| Opening, reviewing, fixing, or merging a PR | Arm `watch-pr` while open; review under target policy with the stock overlay. Review and CI must cover the exact final head. | [Review, CI, and publication](references/review-and-publication.md) |
| Arming auto-merge, entering the queue, or pushing after arming | Follow the configured release mode. Verify disarm/dequeue before any new push. | [Opt-in bot/native auto-merge](references/review-and-publication.md#opt-in-botnative-auto-merge-mode) |
| Finishing, handing off, retiring, or proposing a shared rollout | Settle the attempt and prove completion; no readiness on inherited work, no deployment permission from merge. | [Completion, deployment and retirement](references/retirement-and-recovery.md) |
| Handling reserve, PARK, or saved resets | Unknown quota does not authorize PARK. Saved-reset spend needs prior recorded owner approval. | [Quota, PARK and saved resets](references/quota-and-park.md) |
| Restarting shared Orca or recovering after a restart | Builders never restart Orca; Main needs owner approval and project notice, and leaves inbox waits running. | [Orca shared-runtime restart and recovery](references/orca-restart.md) |

## Brief, propose, launch

Put the full brief in the Pad task/handoff comments **before** launch:

```text
Pad-Ref: TASK-N
Goal / Why (optional): outcome and why it matters; use it to flag a better approach.
Target: exact files/surface and non-goals.
Change: concrete behavior and contract.
Constraints: invariants, approvals, no secrets/extra worktrees/stash.
Traps (optional): known false leads or assumptions to check.
Ownership: configured slot and task branch; no competing writer.
Observable acceptance: real scenario, failure boundaries, review + CI receipts.
```

`fleet ... next --json` lists eligibility/slot exclusions; Main applies scope,
prose dates, budget and dependencies. It reserves nothing. Launch rechecks under
lock; unknown quota/liveness or unresolved receipts block starts. Same-ref
recovery (last launch ref or current task-branch ref matches) preserves the exact
branch and committed/unpushed WIP without fetch/switch. Tracked/staged changes
withhold launch; untracked user files are preserved and listed in the receipt
(first 50 paths plus count) and protected by the builder prompt. Conflicting
checkouts refuse. Different-ref launch fetches origin, refuses detached/unpushed
work, then prepares the title-derived task
branch from `origin/main` or reuses its pushed unmerged branch. Merged name
collisions receive numeric suffixes; existing branches are never reset/deleted.
The prompt and receipt name the prepared branch; primary `thread open` verifies
it against actual Git. Main does not switch a live OLD session's branch. Explicitly:

```sh
fleet --config /private/project/fleet.yml launch TASK-N --slot /path/to/lane
```

Require a fresh omp session per task, pinned to the resolved launch selection
(project default unless a plan mapping or paired one-shot override applies),
no model fallback, no auto-resume, extended context off, fixed `f200000`
compaction and fail-closed reserve. `builder.plan_models` maps the nearest
PLAN ancestor to `{model: provider/model, thinking: level}`; unmapped nearer
plans use defaults, never outer mappings. `builder.allowed_models` maps resolved
IDs to allowed thinking-level lists; the project default pair is implicitly
allowed. `launch`/`restart`/`relaunch --model ID --thinking LEVEL` requires both flags
and an allowed pair, overrides the plan for this launch only, and never rewrites
config. Main approves model/cost decisions; budget/reset approval stays owner-only.
Quota follows the selected provider; receipts, prompt headers and FRESH-READY
state model/thinking/source. Ready predicts the next selection; Main's later
launch resolves again, never inheriting the finished launch's override.
Verify actual `model_change` / `thinking_level_change` session events against
the receipt, not requested argv or launch.effective. Ambiguous receipt/input
acceptance forbids another launch; inspect launch/preparation receipts, terminal
incarnation and session first. Never bypass withheld admission or silently
change providers. Reviewer model and both publication gates remain unchanged.
