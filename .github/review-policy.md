# Fleet Review Bot repository review policy

Use the [shared Fleet independent review policy](../.omp/skills/fleet/references/review-policy.md) and [portable review recipe](../.omp/skills/fleet/references/review-and-publication.md) from the pinned PR target, subject to the Fleet-lane cutover below. This policy governs manual PR publication for this repository, not the Review App's verdict or approval rules for installations.

## Threat model

Independent review guards against honest mistakes and normal concurrency, not deliberate bypass. List findings that require a malicious or deliberately racing actor under “Out of threat model”; they do not block. An error or unhealthy status can be acceptable; a false pass is not.

## Manual publication

Require an exact-head independent review, green exact-head CI (Bot CI tests and image build, plus the `merge-gate` hold status), and exact-head Main GO. Accept `PASS` or, for manual publication only, `BASELINE-ONLY` with a Pad follow-up for every confirmed pre-existing finding and those refs recorded in the PR body. Neither verdict authorizes arming auto-merge.

Fleet lane builders follow the [cross-repository procedure](https://github.com/cswenor/fleet/blob/main/docs/main/cross-repo-bot.md) for the bot PR watch and task thread, not `fleet watch-pr` against the Fleet repository. On that route, vendoring does not activate the portable recipe: use it only once the Fleet runbook makes its artifact and session evidence sufficient for Main GO. Until then, the existing Fleet review procedure still applies. This PR gate does not authorize a release or deployment.
