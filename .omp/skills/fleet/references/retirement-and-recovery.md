# Completion, deployment and retirement

After merge, update the project roadmap and durable Pad result:
`fleet ... thread result TASK-N --body 'PR, exact review/CI receipts, runtime proof, outcome'`.
Unresolved decisions prevent settlement. Keep reusable slots. Pick the next piece
by plan priority, usually the same feature; the same ref is allowed. Never switch
to an unrelated task just to get a different ref. FRESH-READY requires this
session's NEXT piece merged after its launch and a concrete next-piece handoff
written after that merge, never an inherited boundary.

Before writing a Pad handoff or PARK resume note, reconcile `git status`, live
jobs and actual exit codes. Put the handoff declaration on line one and the
reconciled facts in the body. Add short **Choices**, **Spec corrections**, and
**Release follow-through** bullets as applicable: decisions, corrected
assumptions, and pending gates or rollout with owner. On pickup, check live
state before acting on the note.

Investigation-only exception: Pad done plus an exact-launch settled result with
a standalone `No-PR: reason` line qualifies without a PR, with the concrete
handoff strictly after settlement instead of merge (including same-ref).
After the primary thread result settles, make this the last lane action, then stop:

```sh
fleet --config /private/project/fleet.yml thread ready NEXT --body 'Next-piece handoff'
```

When complete but no concrete next ref exists, settle `thread result`, then make
`fleet --config CONFIG thread needs-next REF` the last lane action and end the
turn. It proves a newer merged PR, explicit park completion or validated no-PR
completion and sends one `NEEDS-NEXT-REF` native question per launch. Never
substitute a status report. The supervisor also requests the next task once per
launch for a canonically settled, positively idle OMP/shell with any of those
three completion proofs and no ready/needs-next report. Neither request needs
a next-ref handoff. Blocked, stalled or unknown idle never qualifies.

After a successful ready report, end your turn with a final message and do nothing
else: no further tool calls, no background jobs, and never a job that waits on your
own terminal/idle state or sends input to your own terminal. Main (or the owner)
retires the idle session via the documented retirement path below.

`--body TEXT` is optional. Use the same explicit config as `thread open` and
replace NEXT with the proposed next ref. The caller must be the unbound terminal
of the current authoritative primary launch, with a settled canonical attempt.
For either ref choice, post a Pad comment on NEXT such as
`TASK-123 handoff: document the findings`, using the finished ref and a
non-empty next-piece description. It must follow the new merge or, for a
validated no-PR result, settlement. Those are legacy examples. For disposable
log-mode proof, attest on line one with
`TASK-123 handoff: Next-Action: verify PARK refuses submodules`, at least
60 seconds after the merge or investigation handoff boundary. In disposable
log mode, pass `--pr N` to `thread ready` or `thread needs-next` for merged work;
omit it for a settled Pad-done investigation. The handoff proof checks
prefix and time; Main still judges the action. For disposable PARK use the
[log-mode resume note and receipt procedure](quota-and-park.md#disposable-log-mode-park).
Pad done alone is insufficient. Never raw `orca send` for FRESH-READY or decisions; use
`thread question` for decisions. Ordinary progress/PARK reports may still
raw-send native `status`, never keystrokes.

Ready sends native `question` exactly once to wake Main's decision-filtered wait,
where it is a `builder_decision_request`. Main replies in that native thread with
the launch ruling; the builder stops after sending without waiting for the reply.
Existing sent `status` receipts remain valid: never resend them on upgrade.
Ready stores an idempotent receipt with
the native message ID before writing a Pad comment containing that ID. Retry
the same known-ID receipt to finish a failed Pad comment without resending.
Ambiguous sends without a message ID refuse duplicates: reconcile with
Main/native history, never raw-send a replacement. A message ID proves durable
enqueue, not wake/read or approval. Ready does not schedule or launch anything;
Main approves the fresh launch.

Merge is not deployment permission. A shared Fleet checkout may back every
project's launcher/supervisor: fast-forwarding it deploys behavior immediately.
Before updating shared code or changing launch/supervisor/admission behavior,
Main announces exact change/head/risk to **every affected project's Main**, offers
per-project pinning, and coordinates rollout/rollback and owner-only approvals.
Do not change other projects, restart shared services or imply installation from
merge alone. Verify actual deployed CLI/service/browser and report receipts.

For a completed investigation, the no-PR proof is Pad OLD done plus OLD's
exact launch/slot/terminal canonical result settled after launch, with a
standalone `No-PR: reason` line. `thread ready`, `thread needs-next` and the
supervisor's lane-free request also recognize a matching exact-launch Main
no-PR retirement receipt. Ordinary restart refuses an already recorded
retirement attempt for the current launch before checking completion.
No PR is reported; publication gates are unchanged.

The configured Run-bound Main can also supply evidence directly with
`fleet --config CONFIG restart NEXT --slot SLOT --finished-ref OLD --no-pr-evidence TEXT`.
This requires Pad OLD done and OLD's exact launch/slot/terminal canonical settled
result, but bypasses the result-marker and handoff requirements. Main's evidence
must be a nonempty printable line of at most 2000 characters; Fleet records it
on Pad before input and in the retirement receipt. OLD is the primary ref,
even for carried NEXT.


For finished work, Main can use
`fleet ... restart NEXT --slot /path/to/lane --finished-ref OLD`.
For publication-based completion, different-ref restart requires a merged PR
carrying OLD plus Pad OLD done or a post-publication handoff on NEXT. Same-ref
restart requires a PR carrying OLD merged strictly after the retiring launch
and a concrete handoff on that ref strictly after the merge. A valid park
receipt for the current launch also qualifies without a merge; same-ref restart
confirms a fresh resume on the parked branch.

For validated no-PR completion, ordinary restart requires the configured
Run-bound Main and the standalone result marker. Its completion check requires
a concrete Pad handoff on the same ref strictly after settlement for same-ref
restart, but no handoff for different-ref restart. The default launch policy
still rejects a `done` NEXT, so same-ref no-PR completion cannot lead to a
same-ref restart under that policy: reopening it would invalidate the no-PR
proof. Use an eligible different NEXT for restart.

All paths retain exact launch/session/foreground ownership, positive idle/empty
composer, next-task admission, and one journaled exit followed
by same-incarnation verified shell. No force, Esc, interrupt or blind retry.
Only strict bounded terminal-reply residue permits one journaled Ctrl-U (no Enter):
same-boot exact OMP PID/starttime exit, unchanged terminal incarnation, and sole
foreground bash/zsh/sh on the recorded pts with matching routing are required.
Restart revalidates proof before input and requires the exact clean prompt after.
Failure leaves `shell-verified-with-residue` and withholds launch; manually verify
and clear the line, never retry cleanup or restart. Normal launch stays prompt-only.
Inspect retirement receipts after partial failure. Only after verified retirement
does normal launch prepare NEXT's branch. If preparation refuses, preserve the
slot and inspect `launch-preparations`; after confirming no new builder input,
reconcile the Git/admission issue and retry `launch`, never repeat retirement.

For positively observed manual exit only, Main's configured terminal may run:
`fleet ... reconcile --slot /path/to/lane --launch EXACT_ID --evidence 'observed non-secret exit proof'`.
It records evidence, never stops anything; unknown/live/incomplete health refuses.
Missing terminal, transport loss or a stale shell screen is not exit proof.

For a shared service restart, use [Orca restart and recovery](orca-restart.md).
