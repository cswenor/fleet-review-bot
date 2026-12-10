# Fleet Review Bot operating rules

## Independent review and publication

Fleet Review Bot's manual independent review guards against honest mistakes and
normal concurrency, not deliberate bypass. List concerns that require a malicious
or deliberately racing actor under “Out of threat model”; they do not block.
An error or unhealthy status can be acceptable; a false pass is not.

PRs **to** `cswenor/fleet-review-bot` publish manually only. Obtain Main GO for
the exact reviewed, CI-green head and use a head-matched manual merge. Never arm
auto-merge or enqueue PRs to this repository. Before adopting this rule, Main
must verify no open PR is armed or queued; if any are, hold the cutover until
they are disarmed or dequeued. This does not change consumer installations.

A manual-mode PASS is never arming evidence. If publication mode changes,
close or re-review every open PR under the new mode before any arming.
