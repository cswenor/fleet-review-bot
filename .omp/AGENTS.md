# Fleet Review Bot operating rules

## Independent review and publication

Fleet Review Bot's manual independent review guards against honest mistakes and
normal concurrency, not deliberate bypass. List concerns that require a malicious
or deliberately racing actor under “Out of threat model”; they do not block.
An error or unhealthy status can be acceptable; a false pass is not.

`cswenor/fleet-review-bot` publishes manually only, with exact-head Main GO.
Never arm auto-merge. If this policy changes, close or re-review every open PR
under the new mode before any arming. A manual-mode PASS is never arming evidence.
