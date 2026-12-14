import { createHash, randomUUID } from 'node:crypto';
import { sanitize, buildCheckOutput, prContextDigest, requiresCurrentPrContext } from './evidence.mjs';
import { REVIEW_APP_ID } from './identity.mjs';
import { ownUser } from './approval.mjs';
import { githubRequestNotDispatched } from './github-app.mjs';
import { divergenceMarker } from './divergence.mjs';
import { findingsForPublication } from './verdict.mjs';

const CHECK_CLEANUP_SCANS = 3;
const CHECK_CLEANUP_INTERVAL_MS = 300000;

export function rightSideLines(diff) {
  const lines = new Map();
  let path = null;
  let line = 0;
  let remaining = 0;
  for (const text of diff.split('\n')) {
    if (text.startsWith('diff --git ')) { path = null; remaining = 0; }
    if (text.startsWith('+++ b/')) { path = text.slice(6); if (!lines.has(path)) lines.set(path, new Set()); }
    else if (text.startsWith('+++ "b/')) {
      // Git quotes unusual names; only plain JSON-compatible quoting is used inline.
      try { path = JSON.parse(text.slice(4)).slice(2); if (!lines.has(path)) lines.set(path, new Set()); } catch { path = null; }
    } else {
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/u.exec(text);
      if (hunk) { line = Number(hunk[1]); remaining = hunk[2] === undefined ? 1 : Number(hunk[2]); }
      else if (path && remaining > 0 && (text.startsWith('+') || text.startsWith(' '))) {
        lines.get(path).add(line++); remaining--;
      }
    }
  }
  return lines;
}
export class Publisher {
  constructor({ github, store, secrets = [], draftConclusion = 'skipped', now = Date.now }) {
    Object.assign(this, { github, store, secrets, draftConclusion, now });
    this.queuedPending = new Map();
  }
  async guarded(guard, operation) {
    await guard();
    const result = await operation();
    await guard();
    return result;
  }
  async findCheck(row, guard = async () => {}) {
    if (!row.check_external_id) return undefined;
    const checks = await this.guarded(guard, () => this.github.paginate(`/repos/${this.github.repo}/commits/${row.head_sha}/check-runs?check_name=codex-review&app_id=${this.github.appId ?? REVIEW_APP_ID}`, 'check_runs', guard));
    return checks.find((check) => check.app?.id === Number(this.github.appId ?? REVIEW_APP_ID)
      && check.head_sha === row.head_sha && check.external_id === row.check_external_id);
  }
  async settleOrphanedChecks(row, allowed) {
    const guard = () => {
      const current = this.store.review(row.id);
      if (!allowed() || current?.status !== row.status || current.pr !== row.pr
        || current.head_sha !== row.head_sha || current.check_external_id !== row.check_external_id
        || current.check_run_id !== row.check_run_id) throw new Error('publication_cancelled');
    };
    const appId = Number(this.github.appId ?? REVIEW_APP_ID);
    // Presentation cleanup must not start or join the shared installation-token refresh.
    const options = { cachedTokenOnly: true };
    const checks = await this.github.paginate(
      `/repos/${this.github.repo}/commits/${row.head_sha}/check-runs?check_name=codex-review&app_id=${appId}&filter=all`, 'check_runs', guard, options);
    for (const check of checks) {
      if (check.app?.id !== appId || check.name !== 'codex-review'
        || check.head_sha !== row.head_sha || check.external_id !== row.check_external_id) continue;
      // The canonical check belongs to ordinary publication or cancellation.
      if (check.id === row.check_run_id) continue;
      if (check.status === 'queued' || check.status === 'in_progress') {
        // GitHub treats neutral as passing; a newer orphan must not mask a failure.
        await this.terminal({ ...row, check_run_id: check.id }, 'cancelled', 'Late check for a terminal review attempt.', guard, options);
      }
    }
    // A later POST from the same attempt can still appear after this listing.
    // Count only scans that listed and settled successfully, not elapsed time.
    const remaining = row.check_cleanup_scans - 1;
    guard();
    this.store.update(row.id, {
      check_cleanup_scans: remaining || null,
      check_cleanup_at: remaining ? this.now() + CHECK_CLEANUP_INTERVAL_MS : null,
    });
  }
  async queued(row, guard = async () => {}) {
    let work = this.queuedPending.get(row.id);
    if (!work) {
      work = this.createQueued(row, guard).finally(() => {
        if (this.queuedPending.get(row.id) === work) this.queuedPending.delete(row.id);
      });
      this.queuedPending.set(row.id, work);
    }
    const current = await work;
    await guard();
    if (current.head_sha !== row.head_sha || current.pr !== row.pr
      || current.publication_id !== row.publication_id) throw new Error('publication_cancelled');
    return current;
  }
  async createQueued(row, guard) {
    const current = () => {
      const live = this.store.review ? this.store.review(row.id) : row;
      if (!live || live.head_sha !== row.head_sha || live.pr !== row.pr
        || live.publication_id !== row.publication_id) throw new Error('publication_cancelled');
      return live;
    };
    await guard();
    row = current();
    if (row.check_run_id) return row;
    if (!row.check_external_id) {
      // Publication row IDs can repeat after SQLite restore. Persist a scoped
      // nonce before the POST so retries only adopt this row's check.
      const check_external_id = `review:${row.pr}:${randomUUID()}`;
      this.store.update(row.id, { check_external_id });
      row = { ...row, check_external_id };
    }
    let check = await this.findCheck(row, guard);
    let firstPostConfirmed = false;
    if (!check) {
      const firstUncertainPost = row.check_cleanup_scans == null;
      // Persist before the POST: a lost response or process exit cannot prove
      // that GitHub did not create a run for this nonce.
      if (firstUncertainPost) this.store.update(row.id, { check_cleanup_scans: CHECK_CLEANUP_SCANS, check_cleanup_at: 0 });
      try {
        check = await this.guarded(guard, () => this.github.request('POST', `/repos/${this.github.repo}/check-runs`, {
          name: 'codex-review', head_sha: row.head_sha, status: 'queued', external_id: row.check_external_id,
          output: { title: `codex-review queued · ${row.head_sha.slice(0, 12)}`, summary: 'Review queued.' } }, guard));
        firstPostConfirmed = firstUncertainPost;
      } catch (error) {
        if (githubRequestNotDispatched(error, 'POST', `/repos/${this.github.repo}/check-runs`)) {
          if (firstUncertainPost) this.store.update(row.id, { check_cleanup_scans: null, check_cleanup_at: null });
          throw error;
        }
        // A cancellation may race an accepted POST. Read-only adoption retains
        // its exact identity so cancellation can terminalize it after this lease.
        check = await this.findCheck(row, error.message === 'publication_cancelled' ? undefined : guard);
        if (!check) throw error;
        current();
        this.store.update(row.id, { check_run_id: check.id });
        if (error.message === 'publication_cancelled') throw error;
      }
    }
    const live = current();
    const saved = this.store.update(row.id, {
      check_run_id: live.check_run_id ?? check.id,
      ...(firstPostConfirmed ? { check_cleanup_scans: null, check_cleanup_at: null } : {}),
    });
    await guard();
    return { ...live, ...saved };
  }
  async findReview(review, marker, guard = async () => {}) {
    return (await this.guarded(guard, () => this.github.paginate(`/repos/${this.github.repo}/pulls/${review.pr}/reviews`, null, guard)))
      .find((receipt) => ownUser(receipt.user)
        && receipt.commit_id === review.head_sha && receipt.body?.split('\n', 1)[0] === marker);
  }
  async started(row, guard = async () => {}) {
    await this.github.request('PATCH', `/repos/${this.github.repo}/check-runs/${row.check_run_id}`, {
      status: 'in_progress', started_at: new Date(this.now()).toISOString() }, guard);
  }
  async terminal(row, conclusion, summary, guard, options) {
    if (!row.check_run_id) return;
    if (guard) guard();
    if (conclusion === 'neutral' && row.pr != null) {
      const shared = await this.#sharedHead(row.pr, row.head_sha, conclusion, guard);
      if (shared) {
        conclusion = shared.conclusion;
        await this.#updateSharedChecks(row, shared, guard);
      }
    }
    // An uncertain terminal PATCH must not leave an older output receipt reusable.
    this.#forgetOutput(row);
    if (summary === 'head_ref_stale') {
      summary = 'head_ref_stale: GitHub’s pull-request ref was missing or did not match the expected head, and the bot could not verify that commit by fetching its SHA. Re-run the check on the current head.';
    }
    await this.github.request('PATCH', `/repos/${this.github.repo}/check-runs/${row.check_run_id}`, {
      status: 'completed', conclusion, completed_at: new Date(this.now()).toISOString(),
      output: { title: `codex-review ${conclusion} · ${row.head_sha.slice(0, 12)}`, summary: sanitize(summary, { secrets: this.secrets }) } }, guard, options);
  }
  async draft(pr, head_sha, guard = async () => {}) {
    const identity = { check_external_id: `draft:${pr}:${head_sha}`, head_sha };
    if (await this.findCheck(identity, guard)) return;
    const shared = await this.#sharedHead(pr, head_sha, 'skipped', guard);
    if (shared) await this.#updateSharedChecks(identity, shared, guard);
    try {
      await this.guarded(guard, () => this.github.request('POST', `/repos/${this.github.repo}/check-runs`, {
        name: 'codex-review', head_sha, external_id: identity.check_external_id, status: 'completed',
        conclusion: shared?.conclusion ?? this.draftConclusion,
        completed_at: new Date(this.now()).toISOString(), output: {
          title: `codex-review ${shared ? 'failure' : 'skipped'} · draft · ${head_sha.slice(0, 12)}`,
          summary: 'Re-run this check to review the draft.' } }, guard));
    } catch (error) {
      if (githubRequestNotDispatched(error, 'POST', `/repos/${this.github.repo}/check-runs`)) throw error;
      if (error.message === 'publication_cancelled' || !await this.findCheck(identity, guard)) throw error;
    }
  }
  #checkOutput(review) {
    return buildCheckOutput(review, { secrets: this.secrets,
      blockerDescription: (id) => this.store.blockerDescription(review.pr, id) });
  }
  async postReview(review, diff, row, guard = async () => {}, output) {
    if (!review.result.pass || review.carried_forward_from) return;
    if (!review.findings.length && !review.priorFindingIds.length
      && !(review.sameHeadRereview && review.suggestions?.length)) return;
    const clean = (text, limit) => sanitize(text, { secrets: this.secrets, limit });
    const prose = (text, limit) => clean(text.replaceAll('<!-- codex-review divergence', '< !- codex-review divergence'), limit);
    const eligible = rightSideLines(diff);
    const comments = review.findings.filter((finding) => finding.status === 'new' && eligible.get(finding.file)?.has(finding.line)
      && clean(finding.file) === finding.file)
      .map((finding) => ({ path: finding.file, line: finding.line, side: 'RIGHT',
        body: prose(`<!-- codex-review finding ${finding.id} -->\n${finding.severity}: ${finding.title}\n\n${finding.scenario}`) }));
    if (!review.postedReviewId) {
      const marker = `<!-- codex-review review ${row.check_external_id ?? review.publication_id ?? row.publication_id ?? row.id} -->`;
      let receipt = await this.findReview(review, marker, guard);
      if (!receipt) {
        output ??= this.#checkOutput(review);
        const findingsBody = prose(`${marker}\n${output.summary}\n\n${output.text}`, 65_000);
        const body = findingsBody + divergenceMarker(this.store, review, 65_000 - findingsBody.length);
        try {
          receipt = await this.guarded(guard, () => this.github.request('POST', `/repos/${this.github.repo}/pulls/${review.pr}/reviews`, {
            commit_id: review.head_sha, event: 'COMMENT', body, comments }, guard));
        } catch (error) {
          if (githubRequestNotDispatched(error, 'POST', `/repos/${this.github.repo}/pulls/${review.pr}/reviews`)) throw error;
          if (error.message === 'publication_cancelled') throw error;
          receipt = await this.findReview(review, marker, guard);
          if (!receipt && comments.length && error.github?.status === 422) {
            // GitHub conclusively rejected the anchors. Keep the same exact-head
            // review and finding body, but make only one body-only attempt.
            try {
              receipt = await this.guarded(guard, () => this.github.request('POST', `/repos/${this.github.repo}/pulls/${review.pr}/reviews`, {
                commit_id: review.head_sha, event: 'COMMENT', body }, guard));
            } catch (fallbackError) {
              if (githubRequestNotDispatched(fallbackError, 'POST', `/repos/${this.github.repo}/pulls/${review.pr}/reviews`)) throw fallbackError;
              if (fallbackError.message === 'publication_cancelled') throw fallbackError;
              receipt = await this.findReview(review, marker, guard);
              if (!receipt) throw fallbackError;
            }
          }
          if (!receipt) throw error;
        }
      }
      review.postedReviewId = receipt.id;
      review.publication_state = 'review_posted';
      if (row.id !== undefined) this.store.update(row.id, { result_json: JSON.stringify(review) });
    }
    if (comments.length) {
      const posted = await this.guarded(guard, () => this.github.paginate(`/repos/${this.github.repo}/pulls/${review.pr}/reviews/${review.postedReviewId}/comments`, null, guard));
      for (const comment of posted) {
        const id = /<!-- codex-review finding (F[1-9]\d*) -->/u.exec(comment.body)?.[1];
        if (id) this.store.run('UPDATE findings SET comment_id=? WHERE pr=? AND finding_id=?', comment.id, review.pr, id);
      }
    }
  }
  #storedConclusion(pull) {
    const latest = this.store.get(`SELECT status, conclusion, base_ref, allow_draft, result_json FROM reviews
      WHERE pr=? AND head_sha=? ORDER BY id DESC LIMIT 1`, pull.number, pull.head.sha);
    if (latest?.status !== 'completed' || latest.base_ref !== pull.base?.ref
      || (pull.draft && !latest.allow_draft) || !latest.result_json) return;
    const review = JSON.parse(latest.result_json);
    if (requiresCurrentPrContext(review) && prContextDigest(pull) !== review.pr_context_sha256) return;
    return latest.conclusion;
  }
  async #visibleChecks(head, guard) {
    const appId = Number(this.github.appId ?? REVIEW_APP_ID);
    const checks = await this.github.paginate(
      `/repos/${this.github.repo}/commits/${head}/check-runs?check_name=codex-review&app_id=${appId}&filter=latest`,
      'check_runs', guard);
    return checks.filter(check => check.app?.id === appId && check.name === 'codex-review' && check.head_sha === head);
  }
  #trackSharedHead(head) {
    this.store.run('INSERT OR IGNORE INTO shared_review_heads(app_id,repo,head_sha) VALUES(?,?,?)',
      Number(this.github.appId ?? REVIEW_APP_ID), this.github.repo, head);
  }
  async #sharedHead(pr, head, localConclusion, guard) {
    const open = await this.github.paginate(`/repos/${this.github.repo}/pulls?state=open`, null, guard);
    const cohort = open.filter(pull => pull.head?.sha === head);
    // A terminal write can concern a PR that has already left this head.
    if (cohort.length < 2 || !cohort.some(pull => pull.number === pr)) return null;
    const allPass = localConclusion === 'success'
      && cohort.every(pull => pull.number === pr || this.#storedConclusion(pull) === 'success');
    const checks = await this.#visibleChecks(head, guard);
    // A later sweep (including after restart) must repair the visible check
    // when the head becomes single-PR again, even if a write loses its reply.
    this.#trackSharedHead(head);
    return { conclusion: allPass ? 'success' : 'failure', checks };
  }
  async reconcileSharedChecks(open, eligible) {
    const scope = [Number(this.github.appId ?? REVIEW_APP_ID), this.github.repo];
    const tracked = new Set(this.store.all('SELECT head_sha FROM shared_review_heads WHERE app_id=? AND repo=?', ...scope)
      .map(row => row.head_sha));
    const heads = new Map();
    for (const pull of open) {
      const head = pull.head?.sha;
      if (!head) continue;
      const cohort = heads.get(head);
      if (cohort) cohort.push(pull);
      else heads.set(head, [pull]);
    }
    for (const [head, cohort] of heads) {
      const shared = cohort.length > 1;
      if ((!shared && !tracked.has(head)) || !eligible(head)) continue;
      const conclusion = shared
        ? (cohort.every(pull => this.#storedConclusion(pull) === 'success') ? 'success' : 'failure')
        : this.#storedConclusion(cohort[0]);
      if (!conclusion) continue;
      const checks = await this.#visibleChecks(head);
      if (shared && checks.length) this.#trackSharedHead(head);
      await this.#updateSharedChecks({}, { conclusion, checks });
      if (!shared && checks.length && checks.every(check => check.status === 'completed')) {
        this.store.run('DELETE FROM shared_review_heads WHERE app_id=? AND repo=? AND head_sha=?', ...scope, head);
      }
    }
  }
  async #updateSharedChecks(row, shared, guard) {
    for (const check of shared.checks) {
      if (check.id === row.check_run_id || check.status !== 'completed' || check.conclusion === shared.conclusion) continue;
      // The newest run can belong to a sibling and remain the visible check
      // even when an older run finishes. Leave pending runs and PR evidence alone.
      await this.github.request('PATCH', `/repos/${this.github.repo}/check-runs/${check.id}`,
        { conclusion: shared.conclusion }, guard);
    }
  }
  async completed(row, review, diff, guard = async () => {}) {
    const decision = review.result.pass ? review.verdict?.decision : undefined;
    // The check is a merge signal, not the verdict used for re-review retries.
    const findings = findingsForPublication(review);
    const blocked = decision === 'block'
      || findings.some(({ severity, status }) => severity === 'blocking' && status !== 'resolved')
      // A discarded or incomplete snapshot cannot clear an open PR blocker.
      // Keep explicit dispositions (including verified fixes and policy re-ratings).
      || this.store.findings(review.pr, true).some(({ id }) => !findings.some((finding) => finding.id === id));
    const conclusion = blocked ? 'failure' : decision === 'approve' ? 'success' : 'neutral';
    review.outcome = conclusion;
    const output = this.#checkOutput(review);
    await this.guarded(guard, () => this.postReview(review, diff, row, guard, output));
    const shared = await this.#sharedHead(review.pr, review.head_sha, conclusion, guard);
    if (shared?.conclusion === 'failure') await this.#updateSharedChecks(row, shared, guard);
    this.#forgetOutput(row);
    await this.guarded(guard, () => this.github.request('PATCH', `/repos/${this.github.repo}/check-runs/${row.check_run_id}`, {
      status: 'completed', conclusion: shared?.conclusion ?? conclusion,
      completed_at: new Date(this.now()).toISOString(), output }, guard));
    if (shared?.conclusion === 'success') await this.#updateSharedChecks(row, shared, guard);
    this.#recordOutput(this.#outputReceipt(row, review, output));
    review.publication_state = 'check_posted';
    if (row.id !== undefined) this.store.update(row.id, { result_json: JSON.stringify(review) });
    return conclusion;
  }
  #outputReceipt(row, review, output) {
    return [Number(this.github.appId ?? REVIEW_APP_ID), this.github.repo, row.check_run_id,
      String(row.publication_id ?? row.id), row.head_sha ?? review.head_sha,
      createHash('sha256').update(JSON.stringify(output)).digest('hex')];
  }
  #recordOutput(receipt) {
    this.store.run(`INSERT INTO check_output_receipts(app_id,repo,check_run_id,publication_id,head_sha,output_sha256)
      VALUES(?,?,?,?,?,?) ON CONFLICT(app_id,repo,check_run_id) DO UPDATE SET
      publication_id=excluded.publication_id,head_sha=excluded.head_sha,output_sha256=excluded.output_sha256`, ...receipt);
  }
  #forgetOutput(row) {
    this.store.run('DELETE FROM check_output_receipts WHERE app_id=? AND repo=? AND check_run_id=?',
      Number(this.github.appId ?? REVIEW_APP_ID), this.github.repo, row.check_run_id);
  }
  async updateEvidence(row, review) {
    review.outcome = row.conclusion;
    const output = this.#checkOutput(review);
    const receipt = this.#outputReceipt(row, review, output);
    // Scheduler serializes publication. This is only an accepted display-output
    // receipt, never review/approval/admission authority or a completion shortcut.
    if (this.store.get(`SELECT 1 FROM check_output_receipts WHERE app_id=? AND repo=? AND check_run_id=?
      AND publication_id=? AND head_sha=? AND output_sha256=?`, ...receipt)) return;
    // A failed response may still mean GitHub accepted the idempotent PATCH.
    // Invalidate the old receipt before sending, not just after a known success.
    this.#forgetOutput(row);
    await this.github.request('PATCH', `/repos/${this.github.repo}/check-runs/${row.check_run_id}`, { output });
    this.#recordOutput(receipt);
  }
}
