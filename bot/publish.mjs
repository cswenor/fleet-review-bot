import { createHash, randomUUID } from 'node:crypto';
import { sanitize, buildCheckOutput } from './evidence.mjs';
import { REVIEW_APP_ID, REVIEW_CHECK_NAME, SHADOW_REVIEW } from './identity.mjs';
import { ownUser } from './approval.mjs';
import { githubRequestRetryable, githubRequestNotDispatched, githubRequestRejected } from './github-app.mjs';
import { divergenceMarker, needsManualTriage, ROUND_CAP, ROUND_CAP_NOTICE, ROUND_CAP_TRIAGE, substantiveRounds } from './divergence.mjs';
import { findingsForPublication } from './verdict.mjs';

const CHECK_RECONCILE_INTERVAL_MS = 60000;
const CHECK_RECONCILE_WINDOW_MS = 5 * CHECK_RECONCILE_INTERVAL_MS;
const CHECK_CLEANUP_SCANS = 3;
const CHECK_CLEANUP_INTERVAL_MS = 300000;
const SHADOW_SUMMARY_MAX_BYTES = 65000;
const SHADOW_FINDING_TITLES = new Map([
  ['correctness', 'Correctness defect'],
  ['security', 'Security defect'],
  ['data_integrity', 'Data integrity defect'],
  ['contract', 'Contract defect'],
  ['test', 'Test defect'],
  ['simplicity', 'Unnecessary complexity'],
]);

function shadowSummary(prose, record, blockers) {
  const start = `${prose}\n\nshadow-measurement-v2: ${JSON.stringify(record).slice(0, -1)},"blocking_findings":[`;
  const end = '],"blocking_findings_truncated":';
  let remaining = SHADOW_SUMMARY_MAX_BYTES - Buffer.byteLength(start) - `${end}false}`.length;
  const entries = [];
  for (const { id, severity, category } of blockers.values()) {
    // No reviewer prose or source excerpts in the public finding record.
    const title = SHADOW_FINDING_TITLES.get(category);
    const entry = JSON.stringify(title ? { id, severity, category, title } : { id, severity, title: 'Other' });
    const cost = Buffer.byteLength(entry) + Number(entries.length > 0);
    if (cost > remaining) break;
    remaining -= cost;
    entries.push(entry);
  }
  return `${start}${entries.join(',')}${end}${entries.length < blockers.size}}`;
}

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
  async findCheck(row, guard = async () => {}, all = false) {
    if (!row.check_external_id) return undefined;
    const appId = Number(this.github.appId ?? REVIEW_APP_ID);
    const path = `/repos/${this.github.repo}/commits/${row.head_sha}/check-runs?check_name=${REVIEW_CHECK_NAME}&app_id=${appId}`;
    const checks = await this.guarded(guard, () => this.github.paginate(all ? `${path}&filter=all` : path, 'check_runs', guard));
    return checks.find((check) => check.app?.id === appId && ((!all && !SHADOW_REVIEW) || check.name === REVIEW_CHECK_NAME)
      && check.head_sha === row.head_sha && check.external_id === row.check_external_id);
  }
  async #reconcileQueued(row, guard, cause) {
    // Older rows recorded the cleanup marker, but not when reconciliation began.
    // Start the same durable window on their first reconciliation under this build.
    const until = row.queued_check_reconcile_until ?? this.now() + CHECK_RECONCILE_WINDOW_MS;
    if (row.queued_check_reconcile_until == null) this.store.update(row.id, { queued_check_reconcile_until: until });
    let readError;
    try {
      const check = await this.findCheck(row, guard, true);
      if (check) return check;
    } catch (error) {
      if (error.message === 'publication_cancelled') throw error;
      readError = error;
    }
    if (!readError && this.now() >= until) {
      // Retry the same computed shadow result at the next create, not the
      // review. A late prior check is neutral and the collector deduplicates it.
      if (SHADOW_REVIEW) {
        if (!cause) return undefined;
      } else throw new Error('queued_check_unconfirmed');
    }
    // A listing miss (or read failure) doesn't prove a dispatched POST failed.
    throw Object.assign(new Error('queued_check_reconciliation_pending', { cause: readError ?? cause }), {
      code: 'queued_check_reconciliation_pending',
      retryAt: Math.max(this.now() + CHECK_RECONCILE_INTERVAL_MS, readError?.retryAt ?? 0, cause?.retryAt ?? 0),
    });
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
      `/repos/${this.github.repo}/commits/${row.head_sha}/check-runs?check_name=${REVIEW_CHECK_NAME}&app_id=${appId}&filter=all`, 'check_runs', guard, options);
    for (const check of checks) {
      if (check.app?.id !== appId || check.name !== REVIEW_CHECK_NAME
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
    if (SHADOW_REVIEW) {
      await guard();
      return row;
    }
    return this.#ensureCheck(row, guard);
  }
  async #ensureCheck(row, guard, completion) {
    let work = this.queuedPending.get(row.id);
    if (!work) {
      work = this.#createCheck(row, guard, completion).finally(() => {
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
  async #createCheck(row, guard, completion) {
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
    const reconcilePost = SHADOW_REVIEW || row.attempt > 1;
    const firstUncertainPost = row.check_cleanup_scans == null;
    let check = reconcilePost && !firstUncertainPost
      ? await this.#reconcileQueued(row, guard)
      : await this.findCheck(row, guard);
    let firstPostConfirmed = false;
    if (!check) {
      const path = `/repos/${this.github.repo}/check-runs`;
      let dispatched = false;
      const markDispatch = () => {
        if (firstUncertainPost || SHADOW_REVIEW) this.store.update(row.id, {
          check_cleanup_scans: CHECK_CLEANUP_SCANS, check_cleanup_at: 0,
          ...(SHADOW_REVIEW ? { queued_check_reconcile_until: this.now() + CHECK_RECONCILE_WINDOW_MS } : {}),
        });
        dispatched = true;
      };
      // For replacements and shadow checks, record intent at the wire boundary.
      if (!reconcilePost) markDispatch();
      try {
        check = await this.guarded(guard, () => this.github.request('POST', path, {
          name: REVIEW_CHECK_NAME, head_sha: row.head_sha, external_id: row.check_external_id,
          ...(completion ? completion(row) : { status: 'queued',
            output: this.#visibleOutput(row, { title: `codex-review queued · ${row.head_sha.slice(0, 12)}`, summary: 'Review queued.' }) }),
        }, guard, reconcilePost ? { onDispatch: markDispatch } : undefined));
        firstPostConfirmed = firstUncertainPost;
      } catch (error) {
        if (!dispatched) throw error;
        const status = error.github?.status;
        if (githubRequestNotDispatched(error, 'POST', path)
          || (reconcilePost && status >= 400 && status < 500 && status !== 408
            && githubRequestRejected(error, 'POST', path, status))) {
          if (firstUncertainPost) this.store.update(row.id, { check_cleanup_scans: null, check_cleanup_at: null });
          throw error;
        }
        // A cancellation may race an accepted POST. Read-only adoption retains
        // its exact identity so cancellation can terminalize it after this lease.
        const cancelled = error.message === 'publication_cancelled';
        check = reconcilePost && !cancelled
          ? await this.#reconcileQueued(row, guard, error)
          : await this.findCheck(row, cancelled ? undefined : guard, reconcilePost);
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
    if (SHADOW_REVIEW) return guard();
    await this.github.request('PATCH', `/repos/${this.github.repo}/check-runs/${row.check_run_id}`, {
      status: 'in_progress', started_at: new Date(this.now()).toISOString() }, guard);
  }
  async terminal(row, conclusion, summary, guard, options) {
    if (SHADOW_REVIEW || !row.check_run_id) return;
    if (guard) guard();
    // An uncertain terminal PATCH must not leave an older output receipt reusable.
    this.#forgetOutput(row);
    if (summary === 'head_ref_stale') {
      summary = 'head_ref_stale: GitHub’s pull-request ref was missing or did not match the expected head, and the bot could not verify that commit by fetching its SHA. Re-run the check on the current head.';
    }
    const title = summary === 'runner_lost' ? 'runner lost' : conclusion;
    const body = { status: 'completed', conclusion, completed_at: new Date(this.now()).toISOString(),
      output: this.#visibleOutput(row, {
        title: `codex-review ${title} · ${row.head_sha.slice(0, 12)}`, summary: sanitize(summary, { secrets: this.secrets }),
      }) };
    const deferRequestFailure = options?.deferRequestFailure;
    const path = `/repos/${this.github.repo}/check-runs/${row.check_run_id}`;
    try {
      // The durable drain owns retries. A second wire attempt could obscure a
      // confirmed rejection if the client's budget becomes unavailable after it.
      await this.github.request('PATCH', path, body, guard, deferRequestFailure ? { ...options, retryServerErrors: false } : options);
    } catch (error) {
      if (!deferRequestFailure || !githubRequestRetryable(error, 'PATCH', path)) throw error;
      return { requestFailure: error };
    }
  }
  async draft(pr, head_sha, guard = async () => {}) {
    if (SHADOW_REVIEW) return;
    const identity = { check_external_id: `draft:${pr}:${head_sha}`, head_sha };
    const existing = await this.findCheck(identity, guard);
    try {
      await this.guarded(guard, () => {
        const blocked = this.store.findings(pr, true).length > 0;
        // Returning to an old draft head can reuse a previously passing marker.
        if (existing && (!blocked || !['neutral', 'skipped', 'success'].includes(existing.conclusion))) return;
        const completion = {
          status: 'completed', conclusion: blocked ? 'failure' : this.draftConclusion,
          completed_at: new Date(this.now()).toISOString(), output: {
            title: `codex-review ${blocked ? 'failure' : 'skipped'} · draft · ${head_sha.slice(0, 12)}`,
            summary: `${blocked ? 'Open review blockers remain. ' : ''}Re-run this check to review the draft.` } };
        return existing
          ? this.github.request('PATCH', `/repos/${this.github.repo}/check-runs/${existing.id}`, completion, guard)
          : this.github.request('POST', `/repos/${this.github.repo}/check-runs`, {
            name: 'codex-review', head_sha, external_id: identity.check_external_id, ...completion }, guard);
      });
    } catch (error) {
      if (existing || githubRequestNotDispatched(error, 'POST', `/repos/${this.github.repo}/check-runs`)) throw error;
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
  async completed(row, review, diff, guard = async () => {}) {
    const decision = review.result.pass ? review.verdict?.decision : undefined;
    // The check is a merge signal, not the verdict used for re-review retries.
    const findings = findingsForPublication(review);
    const blocked = decision === 'block' || (!SHADOW_REVIEW && review.result.possibleNewP0)
      || review.result.reasons?.includes('provider_refused')
      || findings.some(({ severity, status }) => severity === 'blocking' && status !== 'resolved')
      // A discarded or incomplete snapshot cannot clear an open PR blocker.
      // Keep explicit dispositions (including verified fixes and policy re-ratings).
      || this.store.findings(review.pr, true).some(({ id }) => !findings.some((finding) => finding.id === id));
    const conclusion = blocked ? 'failure' : decision === 'approve' ? 'success' : 'neutral';
    review.outcome = conclusion;
    if (SHADOW_REVIEW) {
      // Only a scored ambiguity carries evidence, even when no fixes validated.
      const measurementReason = review.verdict?.reason === 'verdict_unavailable' ? 'verdict_unavailable'
        : decision === 'ambiguous' && !Array.isArray(review.verdict.validatedCodeFixIds) ? 'judge_receipt_unscored' : null;
      const verdict = measurementReason ? 'unavailable' : decision ?? 'unavailable';
      const reason = measurementReason ?? review.verdict?.reason ?? review.result.reasons?.[0];
      const summary = sanitize(`Advisory measurement only. Verdict: ${verdict}.\n`
        + `Normal review check would conclude: ${conclusion}.${reason ? `\nReason: ${reason}.` : ''}`,
      { secrets: this.secrets, limit: 1024 });
      const knownIds = new Set(findings.map(({ id }) => id));
      const blockers = new Map();
      for (const finding of findings) {
        if (finding.severity === 'blocking' && finding.status !== 'resolved') blockers.set(finding.id, finding);
      }
      for (const finding of this.store.findings(row.pr, true)) {
        // A rejected disposition can restore severity without restoring the
        // original description. Prefer the open ledger entry for that ID.
        if (blockers.has(finding.id) || !knownIds.has(finding.id)) blockers.set(finding.id, finding);
      }
      await this.#ensureCheck(row, guard, (attempt) => {
        const { count } = this.store.get(`SELECT COUNT(*) AS count FROM reviews
          WHERE pr=? AND id<=? AND check_external_id IS NOT NULL`, attempt.pr, attempt.id);
        const record = { pr: attempt.pr, head_sha: attempt.head_sha,
          attempt_nonce: attempt.check_external_id, verdict,
          blocking_finding_count: blockers.size, round_index: count,
          ...(measurementReason && { reason: measurementReason }) };
        return { status: 'completed', conclusion: 'neutral', completed_at: new Date(this.now()).toISOString(),
          output: { title: `${REVIEW_CHECK_NAME} · PR #${attempt.pr} · ${attempt.head_sha.slice(0, 12)}`,
            summary: shadowSummary(summary, record, blockers) } };
      });
      return conclusion;
    }
    const reviewOutput = this.#checkOutput(review);
    await this.guarded(guard, () => this.postReview(review, diff, row, guard, reviewOutput));
    const output = row.allow_draft ? reviewOutput : this.#roundCapOutput(row, reviewOutput, review);
    this.#forgetOutput(row);
    await this.guarded(guard, () => this.github.request('PATCH', `/repos/${this.github.repo}/check-runs/${row.check_run_id}`, {
      status: 'completed', conclusion, completed_at: new Date(this.now()).toISOString(), output }, guard));
    this.#recordOutput(this.#outputReceipt(row, review, output));
    review.publication_state = 'check_posted';
    if (row.id !== undefined) this.store.update(row.id, { result_json: JSON.stringify(review) });
    return conclusion;
  }
  #outputReceipt(row, review, output) {
    return [Number(this.github.appId ?? REVIEW_APP_ID), this.github.repo, row.check_run_id,
      String(row.publication_id ?? row.id), row.head_sha ?? review?.head_sha,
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
  #visibleOutput(row, output) {
    return row.allow_draft || row.base_ref !== 'main' ? output : this.#roundCapOutput(row, output);
  }
  #roundCapOutput(row, output, review) {
    if (SHADOW_REVIEW) return output;
    const pr = row.pr ?? review?.pr;
    if (pr === undefined) return output;
    let capped = substantiveRounds(this.store, pr) >= ROUND_CAP;
    if (!capped && review?.result.pass && !review.carried_forward_from && !review.result.possibleNewP0
      && (['approve', 'block'].includes(review.verdict?.decision)
        || (review.verdict?.decision === 'ambiguous' && Array.isArray(review.verdict.validatedCodeFixIds)))
      && !review.verdict.reason) {
      capped = substantiveRounds(this.store, pr, row.head_sha ?? review.head_sha) >= ROUND_CAP - 1;
    }
    if (!capped) return output;
    let summary = output.summary;
    if (summary.startsWith(`${ROUND_CAP_NOTICE}\n\n`)) summary = summary.slice(ROUND_CAP_NOTICE.length + 2);
    if (summary.startsWith(`${ROUND_CAP_TRIAGE}\n\n`)) summary = summary.slice(ROUND_CAP_TRIAGE.length + 2);
    const triage = needsManualTriage(this.store, { pr, head_sha: row.head_sha ?? review.head_sha }) ? `${ROUND_CAP_TRIAGE}\n\n` : '';
    return { ...output, summary: sanitize(`${ROUND_CAP_NOTICE}\n\n${triage}${summary}`, { secrets: this.secrets }) };
  }
  async refreshRoundCap(row, guard) {
    if (SHADOW_REVIEW || !row.check_external_id) return;
    const path = `/repos/${this.github.repo}/check-runs/${row.check_run_id}`;
    const check = await this.guarded(guard, () => this.github.request('GET', path, undefined, guard));
    if (check.id !== row.check_run_id || check.app?.id !== Number(this.github.appId ?? REVIEW_APP_ID)
      || check.name !== REVIEW_CHECK_NAME || check.head_sha !== row.head_sha || check.external_id !== row.check_external_id
      || check.status !== 'completed' || check.conclusion !== row.conclusion
      || typeof check.output?.title !== 'string' || typeof check.output?.summary !== 'string') return;
    const { title, summary, text } = check.output;
    const output = this.#roundCapOutput(row, { title, summary, ...(typeof text === 'string' && { text }) });
    if (output.summary === summary) return;
    await this.#updateOutput(row, output, guard);
  }
  async updateEvidence(row, review) {
    review.outcome = row.conclusion;
    const output = this.#checkOutput(review);
    await this.#updateOutput(row, row.allow_draft ? output : this.#roundCapOutput(row, output, review), undefined, review);
  }
  async #updateOutput(row, output, guard, review) {
    const receipt = this.#outputReceipt(row, review, output);
    // Scheduler serializes publication. This is only an accepted display-output
    // receipt, never review/approval/admission authority or a completion shortcut.
    if (this.store.get(`SELECT 1 FROM check_output_receipts WHERE app_id=? AND repo=? AND check_run_id=?
      AND publication_id=? AND head_sha=? AND output_sha256=?`, ...receipt)) return;
    // A failed response may still mean GitHub accepted the idempotent PATCH.
    // Invalidate the old receipt before sending, not just after a known success.
    this.#forgetOutput(row);
    await this.github.request('PATCH', `/repos/${this.github.repo}/check-runs/${row.check_run_id}`, { output }, guard);
    this.#recordOutput(receipt);
  }
}
