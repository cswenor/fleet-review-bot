# Guarded manual merge

Use this only for `publication.mode: manual`, after [accepting the review and
exact-head CI](review-and-publication.md) and obtaining any project-required Main
GO. Use the guard from the pinned target, not the candidate. A GO must cover
this repository, PR, head, target commit and reviewer session. Fleet itself
uses its [project-specific GO and merge procedure](https://github.com/cswenor/fleet/blob/main/docs/main/auto-merge.md#fleet-manual-publication).

In Bash, set `REVIEW_DIR` to the accepted review's private artifact directory.
Where Main GO is required, take **all** other inputs from that ruling, not
from the selected directory: `REVIEW_REPO` (OWNER/REPO), `PR_NUMBER`,
`GATED_HEAD`, `GATED_TARGET` (branch), `GATED_BASE` (target commit), and
`GATED_SESSION` (reviewer session ID). Otherwise take them from the accepted
review. Reconfirm its applicable policy paths. The live target must still be
the exact commit whose policy and overlay were accepted.

Run the guard and synchronous merge together, with no intervening work. Use the
project's configured `merge_method` in place of `squash` if different.

```bash
check_manual_pr() {
  local live base
  set -- "${REVIEW_DIR:?}"/session/*.jsonl
  test "$#" -eq 1 &&
  jq -ne --arg session "${GATED_SESSION:?}" \
    'first(inputs | select(.type == "session")).id == $session' "$1" >/dev/null &&
  base=$(command git --no-replace-objects merge-base "${GATED_BASE:?}" "${GATED_HEAD:?}") &&
  jq -e --arg repo "${REVIEW_REPO:?}" --arg pr "${PR_NUMBER:?}" --arg target "${GATED_TARGET:?}" \
    --arg tip "$GATED_BASE" --arg head "$GATED_HEAD" --arg base "$base" '
      (.target_repo | ascii_downcase) == ($repo | ascii_downcase) and
      (.pr_number | tostring) == $pr and .target_branch == $target and
      .head_sha == $head and .target_sha == $tip and .base_sha == $base
    ' "$REVIEW_DIR/review-input.json" >/dev/null &&
  live=$(GH_HOST=github.com gh api graphql --hostname github.com \
    -f owner="${REVIEW_REPO%/*}" -f name="${REVIEW_REPO#*/}" -F pr="$PR_NUMBER" -f query='
    query($owner: String!, $name: String!, $pr: Int!) {
      repository(owner: $owner, name: $name) {
        pullRequest(number: $pr) { url baseRef { name target { oid } } headRefOid }
      }
    }' --jq '.data.repository.pullRequest') &&
  jq -e --arg url "https://github.com/$REVIEW_REPO/pull/$PR_NUMBER" \
    --arg target "$GATED_TARGET" --arg tip "$GATED_BASE" --arg head "$GATED_HEAD" '
      (.url | ascii_downcase) == ($url | ascii_downcase) and
      .baseRef.name == $target and .baseRef.target.oid == $tip and .headRefOid == $head
    ' <<< "$live" >/dev/null || {
    printf '%s\n' 'Withhold publication: live PR or review evidence does not match the authorized inputs.' >&2
    return 1
  }
}

check_manual_pr &&
  merged=$(GH_HOST=github.com gh api --hostname github.com --method PUT \
    "repos/$REVIEW_REPO/pulls/$PR_NUMBER/merge" -f sha="$GATED_HEAD" -f merge_method=squash) &&
  jq -e 'if .merged == true then . else error(.message // "GitHub did not confirm a merge") end' <<< "$merged"
```

`gh api` uses `--hostname` and an explicit repository in the query or API path,
not `--repo`. One query observes the PR target branch, its current tip (not
`baseRefOid`), and the head together. The
[synchronous API](https://docs.github.com/en/rest/pulls/pulls#merge-a-pull-request)
cannot enqueue a merge. Require `merged: true`; on refusal or unknown outcome,
reconcile the PR state. Do not fall back to `gh pr merge`, arm the queue or use
`--auto` or `--admin`.

If a lookup fails, do not merge. On a retarget, restore the authorized branch
and recheck. For a changed target commit or head, obtain a fresh review and
any required GO, with CI green for the exact head. GitHub enforces the head
match at merge time; the target check is a preflight, not an atomic lock.
