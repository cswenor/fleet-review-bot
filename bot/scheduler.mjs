import { randomBytes } from 'node:crypto';
import { readdir, lstat, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { resolvePullRequests, routeEvent } from './webhook.mjs';
import { RUN_ID } from './runner.mjs';
import { builderUser, effectiveHumanReviews } from './approval.mjs';
import { botMayUpdateBranch, HUMAN_APPROVERS, renovatePr, statusBody } from './shepherd.mjs';
import { mergeGate } from './merge-gate.mjs';
import { prContextDigest, requiresCurrentPrContext, sanitize } from './evidence.mjs';
import { BatchLane } from './batch-lane.mjs';
import { mergePriority } from './batch-plan.mjs';
import { NativeCi } from './native-ci.mjs';
import { findCommitWorkflowRuns } from '../scripts/ci-tested-tree.mjs';
import { withReconcileMetrics, withRequestPhase, withoutRequestMetrics } from './request-metrics.mjs';
import { invalidateInformational } from './informational-cache.mjs';
import { prepareInOrder } from './read-preparation.mjs';
import { withGitHubPriority, withGitHubReplayBudget } from './github-budget.mjs';
import { githubRequestRejected } from './github-app.mjs';
import { matchesReviewRoute, resolutionCitations } from './transcript.mjs';
import { findingsForPublication } from './verdict.mjs';
import { SHADOW_REVIEW } from './identity.mjs';

const UPGRADE_REREVIEWS_PER_HOUR = 6;
const FAST_CI_RECHECK_MS = 60000;
const WORK_PRUNE_INTERVAL_MS = 300000;
const RUNNER_LOSS_BATCH = 8;
const RUNNER_LOSS_REPLAY_INTERVAL_MS = 5000;
const RUNNER_LOSS_REPEAT_BACKOFF_MS = 300000;
// A comment this long before a review started was visible when the review read the PR (clock-skew margin).
const COMMENT_COVERAGE_MARGIN_MS = 30000;
// Reasons eligible for branch-update carry, which does not read comments.
const CARRY_REASONS = ['synchronize', 'reconcile'];
const minorFinding = (finding) => ['P2', 'P3'].includes(finding.severity);

class PriorityDiscoveryUnavailable extends Error {
  constructor(cause) {
    super(cause?.message ?? 'priority_discovery_unavailable', { cause });
    this.name = 'PriorityDiscoveryUnavailable';
    if (cause?.retryAt !== undefined) this.retryAt = cause.retryAt;
    if (cause?.github !== undefined) this.github = cause.github;
    if (cause?.code !== undefined) this.code = cause.code;
  }
}

class QueuedPrReadDeferred extends Error {}

class SchedulerTickFailure extends Error {
  constructor(stage, cause) {
    super(cause?.message ?? 'scheduler_tick_failed', { cause });
    this.stage = stage;
  }
}

// Diagnostics are structural, not redacted payloads: even a message, error name,
// code or object key can contain a credential or an upstream response body.
function safeErrorCause(error, depth = 0) {
  const constructor = [Error, TypeError, SyntaxError, RangeError, ReferenceError, URIError, EvalError]
    .find((type) => error?.constructor === type)?.name
    ?? (error instanceof PriorityDiscoveryUnavailable ? 'PriorityDiscoveryUnavailable' : 'Error');
  const result = { constructor };
  if (['github_budget_deferred', 'github_rate_limited', 'github_timeout',
    'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'SQLITE_BUSY', 'SQLITE_CORRUPT'].includes(error?.code)) result.code = error.code;
  if (depth < 3 && error?.cause) result.cause = safeErrorCause(error.cause, depth + 1);
  return result;
}

export class Scheduler {
  #freshRunnerLosses = new Map();
  #admittingRunnerLoss = null;
  #runnerLossRevocations = new Map();

  constructor({ store, github, publisher, mirror, verdict, approval, admission, fetchImpl = fetch, runnerUrl = 'http://runner:8081', mode = 'advisory',
    concurrency = 2, retentionDays = 180, workRetentionHours = 2, workCleanupEnabled = true, workRoot = '/work', now = Date.now, log = () => {},
    shepherd = null, approvalGate = null, revision = null, batchAuthor = null, batchMirror = null, batchMaxSize = 5,
    batchCollectSeconds = 180, batchEnabled = false, mergeLaneEnabled = true, batchReadProof, batchConfirmTree, readMergeDrain = async () => null,
    reconcileIntervalMs = 60000, fastCiChecks = [] }) {
    if (typeof mergeLaneEnabled !== 'boolean') throw new Error('Invalid mergeLaneEnabled');
    if (!Number.isInteger(reconcileIntervalMs) || reconcileIntervalMs < 60000 || reconcileIntervalMs > 300000) throw new Error('Invalid reconcile interval (60000–300000 ms)');
    Object.assign(this, { store, github, publisher, mirror, verdict, approval, admission, fetch: fetchImpl, runnerUrl, mode, concurrency,
      retentionDays, workRetentionHours, workCleanupEnabled, workRoot, now, log, revision, readMergeDrain, reconcileIntervalMs, mergeLaneEnabled, approvalGate });
    this.shepherd = mergeLaneEnabled ? shepherd : null;
    this.lastReconcileAt = 0;
    this.lastReconcileOkAt = null;
    this.startedAt = this.now();
    this.lastPruneAt = 0;
    this.pruneFailures = 0;
    this.nextWorkPruneAt = -Infinity;
    this.workPrune = null;
    this.busy = false;
    this.lastTickCompletedAt = this.now();
    this.operations = Promise.resolve();
    this.pendingCancels = new Map();
    this.pendingEnqueues = new Set();
    this.starting = new Map();
    this.preparing = new Map();
    this.polling = new Map();
    this.startStatus = new Map();
    this.refilling = null;
    this.refillDiscovery = null;
    this.releasedRuns = new Set();
    this.ciDisplay = new Map();
    this.sweepSeen = new Map();
    this.fastCiChecks = new Set(fastCiChecks);
    this.fastCiRetry = new Map();
    this.presentationPreparations = 0;
    this.disarmSweep = null;
    this.reconcileSoonAt = null;
    this.orphanSweepDue = false;
    this.orphanSweep = null;
    this.runnerLossDrain = null;
    this.laneCandidates = [];
    this.laneCursor = 0;
    this.lastLaneReconcileAt = 0;
    this.statusDue = new Set();
    this.mergeDrain = Object.freeze({ requested: false, request_id: null, acknowledged: false, observed_at: null, error: null });
    this.nativeCi = mergeLaneEnabled ? new NativeCi(this) : null;
    this.batchLane = mergeLaneEnabled ? new BatchLane({ host: this, author: batchAuthor, mirror: batchMirror,
      maxSize: batchMaxSize, collectSeconds: batchCollectSeconds, batchEnabled, readProof: batchReadProof, confirmTree: batchConfirmTree,
      selectionPaused: () => this.#refreshMergeDrain() }) : null;
  }
  frozenCarrier(pr, headSha) {
    if (this.mergeLaneEnabled) return false;
    if (pr != null) return this.store.sealedCarrier(pr);
    if (!headSha) return false;
    const known = this.store.all('SELECT DISTINCT pr FROM reviews WHERE head_sha=?', headSha);
    return known.length > 0 && known.every((row) => this.store.sealedCarrier(row.pr));
  }
  recordPollFailure(row, error, event = 'review_poll_failed') {
    const clean = (value, limit) => sanitize(value, { secrets: this.publisher?.secrets ?? [], limit });
    const cause = { name: clean(error?.name ?? 'Error', 100), message: clean(error?.message ?? error, 1000) };
    if (error?.code !== undefined) cause.code = clean(error.code, 100);
    if (error?.github) cause.github = {
      status: error.github.status,
      headers: Object.fromEntries(Object.entries(error.github.headers ?? {}).map(([key, value]) => [key, value === null ? null : clean(value, 128)])),
      message: error.github.message === null ? null : clean(error.github.message, 512),
    };
    if (Number.isSafeInteger(error?.retryAt)) cause.retryAt = error.retryAt;
    const current = this.store.review(row.id);
    let review = null;
    if (['running', 'publishing'].includes(current?.status) && current.result_json) {
      // Diagnose the fresh receipt, never overwrite an accepted remote POST with
      // the stale row from the start of this polling attempt.
      try { review = JSON.parse(current.result_json); }
      catch { /* An invalid result is itself the logged failure; preserve its retry behavior. */ }
    }
    let failure = null;
    if (review?.result && Array.isArray(review.findings)) {
      const previous = review.publication_failure;
      failure = { first_failed_at: previous?.first_failed_at ?? this.now(), last_failed_at: this.now(),
        attempts: (previous?.attempts ?? 0) + 1, cause };
    }
    this.log({ event, review: row.id, pr: row.pr, head_sha: row.head_sha, cause,
      ...(failure ? { first_failed_at: failure.first_failed_at, last_failed_at: failure.last_failed_at, attempts: failure.attempts } : {}) });
    if (failure) {
      review.publication_failure = failure;
      this.store.update(row.id, { result_json: JSON.stringify(review) });
    }
  }
  publicationFailures() {
    return this.store.all("SELECT id,pr,head_sha,result_json FROM reviews WHERE status IN ('running','publishing') AND result_json IS NOT NULL")
      .flatMap((row) => {
        if (this.frozenCarrier(row.pr)) return [];
        const failure = JSON.parse(row.result_json).publication_failure;
        return failure ? [{ review: row.id, pr: row.pr, head_sha: row.head_sha, attempts: failure.attempts,
          first_failed_at: failure.first_failed_at, last_failed_at: failure.last_failed_at }] : [];
      });
  }
  runner(method, id) { return this.fetch(`${this.runnerUrl}/runs/${id}`, { method, signal: AbortSignal.timeout(10000) }); }
  recordTickFailure(error) {
    const staged = error instanceof SchedulerTickFailure;
    const cause = staged ? error.cause : error;
    this.log({ event: 'scheduler_tick_failed', stage: cause instanceof PriorityDiscoveryUnavailable
      ? 'refill_discovery' : staged ? error.stage : 'tick', cause: safeErrorCause(cause) });
  }
  reconcileSoon(delayMs) { this.reconcileSoonAt = Math.min(this.reconcileSoonAt ?? Infinity, this.now() + delayMs); }
  reviewGitHubPriority(row) {
    if (!this.mergeLaneEnabled) return 'review';
    const batch = this.store.activeMergeBatch();
    return batch?.kind === 'batch' && batch.sealed && batch.target_pr === row.pr
      && batch.head_sha === row.head_sha ? 'merge' : 'review';
  }
  async #refreshMergeDrain(acknowledge = false) {
    const previous = this.mergeDrain;
    // Revoke the old ACK before yielding: a new request or failed read cannot reuse it.
    this.mergeDrain = Object.freeze({ ...this.mergeDrain, acknowledged: false });
    let request;
    try { request = await this.readMergeDrain(); }
    catch { request = { request_id: null, error: 'unavailable' }; }
    const status = { requested: request !== null, request_id: request?.request_id ?? null,
      acknowledged: false, observed_at: this.now(), error: request?.error ?? null };
    if (acknowledge && status.request_id && !status.error) {
      try {
        // Review-only ACK proves this process owns no lane authority, not that
        // old workers stopped or that frozen native intents have been settled.
        status.acknowledged = !this.mergeLaneEnabled || (!this.store.activeMergeBatch()
          && this.store.pendingBatchPublications().length === 0
          && !this.store.get('SELECT 1 AS armed FROM approvals WHERE armed=1 LIMIT 1'));
      } catch { status.error = 'unavailable'; }
    }
    if (status.requested !== previous.requested || status.request_id !== previous.request_id || status.error !== previous.error) {
      this.reconcileSoon(0);
    }
    this.mergeDrain = Object.freeze(status);
    return status.requested;
  }
  async releaseRun(row) {
    if (this.frozenCarrier(row.pr)) return;
    if (!row.run_id || this.releasedRuns.has(row.run_id)) return;
    try {
      const response = await this.runner('DELETE', row.run_id);
      if (!response.ok && response.status !== 404) throw new Error('Runner unavailable');
      this.releasedRuns.add(row.run_id);
    } catch { this.log({ event: 'runner_release_unavailable', review: row.id }); }
  }
  serialize(callback) {
    const work = this.operations.then(callback);
    this.operations = work.catch(() => {});
    return work;
  }
  dirtySweep({ pr, headSha, all = false }) {
    for (const [number, seen] of this.sweepSeen) {
      if (all || (pr === number && (!headSha || seen.headSha === headSha))
        || (headSha && seen.headSha === headSha)) {
        this.sweepSeen.set(number, { headSha: seen.headSha, dirty: true });
      }
    }
  }
  dirtyDelivery(event, payload) {
    if (payload.repository?.full_name !== this.github.repo || this.unchangedReviewStatus(event, payload)) return;
    const headSha = payload.workflow_run?.head_sha ?? payload.check_run?.head_sha ?? payload.check_suite?.head_sha
      ?? payload.pull_request?.head?.sha ?? (event === 'status' ? payload.sha : undefined);
    const pr = payload.pull_request?.number ?? payload.issue?.number ?? (payload.pull_request ? payload.number : undefined);
    if (event === 'push' && payload.ref === 'refs/heads/main') this.dirtySweep({ all: true });
    else if (['pull_request', 'pull_request_review', 'check_run', 'check_suite', 'status'].includes(event)
      || (event === 'workflow_run' && payload.workflow_run?.name === 'CI')) this.dirtySweep({ pr, headSha });
  }
  deliveryOperations(event, payload, options) {
    return routeEvent(event, payload, { ...options, fastCiChecks: this.fastCiChecks }).map(operation => operation.type === 'mergeChanged'
      ? { ...operation, pr: payload.pull_request?.number ?? payload.number } : operation);
  }
  noteCancellation(operation) {
    if (this.frozenCarrier(operation.pr, operation.head_sha)) return null;
    const all = operation.type === 'mainMoved' || (operation.type === 'mergeChanged' && operation.pr === undefined);
    this.dirtySweep({ pr: operation.pr, headSha: operation.head_sha,
      all: operation.type === 'mainMoved' || (operation.type === 'mergeChanged' && operation.pr === undefined) });
    invalidateInformational(this.github, { pr: operation.pr, headSha: operation.head_sha, all });
    this.batchLane?.invalidateCandidates({ pr: operation.pr, headSha: operation.head_sha, all });
    if (all) this.ciDisplay.clear();
    if (operation.head_sha) this.ciDisplay.delete(operation.head_sha);
    if (['enqueue', 'reuseVerdict', 'commentRereview'].includes(operation.type)) this.pendingEnqueues.add(operation);
    // Synchronize may arrive out of order. It can replace a different
    // review only after the serialized handler confirms its live head.
    if (operation.pr === undefined || operation.reason === 'synchronize') return null;
    const row = this.store.active(operation.pr) ?? this.store.latest(operation.pr);
    if (!row || !(operation.type === 'cancel' || operation.type === 'markDraft'
      || (operation.type === 'enqueue' && (operation.head_sha !== row.head_sha || operation.reason === 'rerequested')))) return null;
    this.pendingCancels.set(row.id, operation.type === 'enqueue' ? 'superseded' : operation.type === 'markDraft' ? 'draft' : operation.reason);
    return row.id;
  }
  handle(operation) {
    const cancelled = this.noteCancellation(operation);
    return this.serialize(() => this.apply(operation)).finally(() => {
      if (cancelled !== null) this.pendingCancels.delete(cancelled);
      this.pendingEnqueues.delete(operation);
    });
  }
  unchangedReviewStatus(event, payload) {
    const check = payload.check_run;
    if (event !== 'check_run' || payload.action !== 'completed' || check?.name !== 'codex-review'
      || check.status !== 'completed' || !['success', 'neutral', 'skipped'].includes(check.conclusion)
      || !Number.isSafeInteger(check.id) || check.id <= 0 || !Number.isSafeInteger(check.app?.id)
      || check.app.id !== Number(this.github.appId) || !/^[0-9a-f]{40}$/u.test(check.head_sha ?? '')) return false;
    const row = this.store.get('SELECT * FROM reviews WHERE check_run_id=? AND head_sha=? ORDER BY id DESC LIMIT 1',
      check.id, check.head_sha);
    if (!row || row.status !== 'completed' || row.conclusion !== check.conclusion
      || this.store.latest(row.pr)?.id !== row.id) return false;
    // This is an exact echo of an existing local publication, not a blanket
    // own-App exemption. Changed admission facts or expired hints still revoke.
    try { return this.batchLane?.unchangedReviewStatus(row) ?? false; }
    catch { return false; }
  }
  processDelivery(id) {
    const delivery = this.store.get('SELECT * FROM deliveries WHERE id=?', id);
    const marked = [];
    const pending = [];
    if (delivery?.state === 'received' && delivery.payload_json) {
      const payload = JSON.parse(delivery.payload_json);
      this.dirtyDelivery(delivery.event, payload);
      const head = payload.workflow_run?.head_sha ?? payload.check_run?.head_sha ?? payload.check_suite?.head_sha
        ?? payload.pull_request?.head?.sha ?? (delivery.event === 'status' ? payload.sha : undefined);
      const pr = payload.pull_request?.number ?? payload.issue?.number ?? (payload.pull_request ? payload.number : undefined);
      const all = delivery.event === 'push' && payload.ref === 'refs/heads/main';
      if (!this.unchangedReviewStatus(delivery.event, payload)) {
        if (head) this.ciDisplay.delete(head);
        if (all) this.ciDisplay.clear();
        invalidateInformational(this.github, { headSha: head, pr, all });
        this.batchLane?.invalidateCandidates({ headSha: head, pr, all });
      }
      for (const operation of this.deliveryOperations(delivery.event, payload, {
        appId: this.github?.appId, now: this.now(),
      })) {
        if (operation.reason === 'rerequested') operation.deliveryId = id;
        if (operation.type === 'fastCiChanged') this.#invalidateFastCi(operation.head_sha);
        if (['enqueue', 'reuseVerdict', 'commentRereview'].includes(operation.type)) pending.push(operation);
        const cancelled = this.noteCancellation(operation);
        if (cancelled !== null) marked.push(cancelled);
      }
    }
    return this.serialize(() => this.processDeliveryNow(id)).catch((error) => {
      // Failed deliveries remain durable; ticks retry them independently of the sweep.
      // Reconcile immediately as well, so an undecided comment request disarms old authority.
      this.reconcileSoon(0);
      throw error;
    }).finally(() => {
      for (const row of marked) this.pendingCancels.delete(row);
      for (const operation of pending) this.pendingEnqueues.delete(operation);
    });
  }
  async processDeliveryNow(id, replay = false) {
    const delivery = this.store.get('SELECT * FROM deliveries WHERE id=?', id);
    if (!delivery || delivery.state === 'processed') return;
    const rerequest = this.store.get('SELECT * FROM rerequests WHERE delivery_id=?', id);
    if (delivery.attempts >= 3 && !rerequest) throw new Error('Delivery retries exhausted');
    let payload;
    let revocation = false;
    let deferred = false;
    let charged = false;
    const charge = () => {
      if (charged) return;
      this.store.run('UPDATE deliveries SET attempts=attempts+1,updated_at=? WHERE id=?', this.now(), id);
      charged = true;
    };
    try {
      if (!rerequest) {
        payload = JSON.parse(delivery.payload_json);
        // Lifecycle events retain their write-ahead attempt accounting.
        const signed = this.approvalGate?.isSignedRevocation(delivery.event, payload);
        revocation = signed;
        deferred = (signed && replay && this.github.budget?.serverBackoffActive())
          || this.#waitForSynchronizeTerminal(delivery.event, payload);
      }
    } finally {
      if (!revocation && !deferred) charge();
    }
    if (deferred) return;
    if (rerequest) {
      if (this.mode !== 'off') await withRequestPhase('deliveries', rerequest.pr, () => this.queueRerequest(rerequest, 'rerequested'));
      this.store.processedDelivery(id, this.now());
      return;
    }
    if (!payload || typeof payload !== 'object') throw new Error('Delivery payload unavailable');
    this.dirtyDelivery(delivery.event, payload);
    if (await this.approvalGate?.delivery(delivery.event, payload, revocation ? charge : undefined) === false) return;
    const pr = payload.pull_request;
    const completed = pr ? Boolean(this.store.latest(pr.number ?? payload.number, pr.head?.sha)) : false;
    if (this.mode !== 'off') for (const operation of this.deliveryOperations(delivery.event, payload, {
      appId: this.github.appId, now: this.now(), completed,
    })) await withRequestPhase('deliveries', operation.pr ?? null, () => this.apply(
      operation.type === 'waiveFinding' ? { ...operation, delivery_id: id } : operation));
    this.store.processedDelivery(id, this.now());
  }
  #waitForSynchronizeTerminal(event, payload) {
    if (this.mode === 'off' || event !== 'pull_request' || payload?.action !== 'synchronize') return false;
    const operation = this.deliveryOperations(event, payload, { now: this.now() })
      .find(({ type, reason }) => type === 'enqueue' && reason === 'synchronize');
    if (!operation) return false;
    const { pr, head_sha: head } = operation;
    if (this.frozenCarrier(pr, head)) return false;
    // Newer reviews do not settle an outstanding terminal check on this head.
    // Only a mixed chain can admit a fresh synchronize once that write settles.
    return Boolean(this.store.get(`SELECT 1 FROM reviews WHERE pr=? AND head_sha=? AND base_ref='main'
      AND attempt=2 AND status='failed' AND reason='runner_lost_terminal_pending' LIMIT 1`, pr, head))
      && !this.#sameHeadRetryExhausted(pr, head);
  }
  async retryReceivedNow() {
    if (this.mode === 'off') return;
    for (const delivery of this.store.all("SELECT id FROM deliveries WHERE state='received' AND attempts<3 AND received_at<=? AND updated_at<=? AND NOT EXISTS (SELECT 1 FROM rerequests WHERE delivery_id=deliveries.id)",
      this.now() - 15000, this.now() - 15000)) {
      try { await this.processDeliveryNow(delivery.id, true); } catch (error) {
        if (this.reconcileCounts) this.reconcileCounts.failed++;
        const clean = (value, limit) => sanitize(value, { secrets: this.publisher?.secrets ?? [], limit });
        this.log({ event: 'delivery_retry_failed', id: delivery.id,
          cause: { name: clean(error?.name ?? 'Error', 100), message: clean(error?.message ?? error, 1000) } });
      }
    }
  }
  #invalidateFastCi(head) {
    // A check change invalidates live evidence; its webhook does not establish a pass.
    this.fastCiRetry.delete(head);
    for (const preparation of this.preparing.values()) {
      if (preparation.head_sha === head) preparation.fastCiInvalidated = true;
    }
  }

  async apply(operation) {
    if (this.frozenCarrier(operation.pr, operation.head_sha)) return;
    if (operation.type === 'fastCiChanged') {
      this.#invalidateFastCi(operation.head_sha);
      return;
    }
    if (operation.type !== 'ignore') this.dirtySweep({ pr: operation.pr, headSha: operation.head_sha });
    if (operation.pr !== undefined || operation.head_sha) {
      invalidateInformational(this.github, { pr: operation.pr, headSha: operation.head_sha });
      this.batchLane?.invalidateCandidates({ pr: operation.pr, headSha: operation.head_sha });
    }
    if (this.mode === 'off') return;
    if (['mainMoved', 'mergeChanged'].includes(operation.type)) {
      this.dirtySweep({ pr: operation.pr, all: operation.type === 'mainMoved' || operation.pr === undefined });
      if (operation.pr === undefined) this.ciDisplay.clear();
      invalidateInformational(this.github, { pr: operation.pr, all: operation.pr === undefined });
      this.batchLane?.invalidateCandidates({ pr: operation.pr, all: operation.pr === undefined });
      this.reconcileSoon(0);
      return;
    }
    if (operation.type === 'ignore') { this.log({ event: operation.reason }); return; }
    if (!this.mergeLaneEnabled && operation.type === 'ciCompleted') return;
    if (operation.type === 'commentRereview') return this.commentRereview(operation);
    if (operation.type === 'waiveFinding') return this.#waiveFinding(operation);
    if (operation.pr === undefined && ['enqueue', 'ciCompleted'].includes(operation.type)) {
      for (const pr of await resolvePullRequests(this.github, operation)) {
        if (pr.head.repo?.full_name !== this.github.repo) continue;
        if (pr.base?.ref !== 'main') { await this.cancel(pr.number, 'target_changed'); continue; }
        await this.apply({ ...operation, pr: pr.number, base_ref: pr.base.ref });
      }
      return;
    }
    if (operation.type === 'enqueue') {
      if (operation.reason === 'synchronize') {
        if (this.frozenCarrier(operation.pr, operation.head_sha)) return;
        const pr = await this.#readReviewPr(operation.pr);
        if (pr.state !== 'open' || pr.draft || pr.base?.ref !== 'main'
          || pr.head?.repo?.full_name !== this.github.repo || pr.head.sha !== operation.head_sha) return;
      }
      return this.enqueue(operation);
    }
    if (operation.type === 'cancel') {
      if (operation.reason === 'draft') {
        // Skip a stale conversion only when the live read confirms ready.
        // On lookup failure retain the existing cancellation behavior.
        const pr = await this.github.request('GET', `/repos/${this.github.repo}/pulls/${operation.pr}`).catch(() => null);
        if (pr?.draft === false) return;
      }
      return this.cancel(operation.pr, operation.reason);
    }
    if (operation.type === 'markDraft') {
      await this.cancel(operation.pr, 'draft');
      try {
        return await this.publisher.draft(operation.pr, operation.head_sha, async () => {
          const pr = await this.github.request('GET', `/repos/${this.github.repo}/pulls/${operation.pr}`);
          if (pr.base?.ref !== 'main' || pr.state !== 'open' || !pr.draft || pr.head.sha !== operation.head_sha) throw new Error('publication_cancelled');
        });
      } catch (error) { if (error.message !== 'publication_cancelled') throw error; }
    }
    // CI completion wakes the single merge lane; it never starts another review.
    if (operation.type === 'ciCompleted') {
      const batch = this.store.activeMergeBatch();
      const row = batch ? null : this.store.latest(operation.pr, operation.head_sha);
      const approved = row?.status === 'completed' && row.head_sha === operation.head_sha
        && this.store.approvalForReview(row.id)?.outcome === 'approved';
      const selected = batch?.target_pr === operation.pr && batch.head_sha === operation.head_sha;
      if (this.mode === 'approve' && (selected || approved)) {
        try {
          const unresolved = await this.reconcileArmed();
          if (unresolved.size === 0) {
            const open = batch ? [] : await this.github.paginate(`/repos/${this.github.repo}/pulls?state=open&per_page=100`);
            await this.advanceMergeLane(open);
          } else this.reconcileSoon(0);
        } catch { this.reconcileSoon(0); }
      } else this.reconcileSoon(0);
      return;
    }
    if (operation.type === 'reuseVerdict') return this.enqueue({ ...operation, due: this.now(), reason: 'reuse_verdict' });
  }
  disarm(pr) {
    if (!this.mergeLaneEnabled || !this.approval) return;
    const pending = this.#runnerLossRevocations.get(pr);
    if (pending) return pending;
    if (!this.disarmSweep) return this.approval.disable(pr);
    if (!this.disarmSweep.has(pr)) this.disarmSweep.set(pr, this.approval.disable(pr));
    return this.disarmSweep.get(pr);
  }
  pendingRestart(pr, head, { runnerLoss = false } = {}) {
    return this.store.get(`SELECT * FROM reviews AS pending WHERE pr=? AND head_sha=?
      AND status='failed' AND (reason='restart_terminal_pending' OR (? AND reason='runner_lost_terminal_pending'))
      AND NOT EXISTS (SELECT 1 FROM reviews AS newer WHERE newer.pr=pending.pr AND newer.id>pending.id)
      ORDER BY id DESC LIMIT 1`, pr, head, Number(runnerLoss));
  }
  #sameHeadRetryExhausted(pr, head, afterReviewId = 0) {
    // An expired create cannot authorize a new automatic same-head check.
    // For ordinary runner failures, retain the two-loss chain requirement.
    return this.store.get(`SELECT 1 FROM reviews AS lost
      LEFT JOIN reviews AS prior ON prior.id=(SELECT id FROM reviews WHERE pr=lost.pr AND id<lost.id ORDER BY id DESC LIMIT 1)
      WHERE lost.pr=? AND lost.head_sha=? AND lost.base_ref='main' AND lost.id>?
        AND lost.status='failed' AND lost.attempt=2
        AND (lost.reason='queued_check_unconfirmed' OR (
          lost.reason IN ('runner_lost', 'runner_lost_terminal_pending')
          AND prior.head_sha=lost.head_sha AND prior.base_ref=lost.base_ref
          AND prior.status='failed' AND prior.attempt=1 AND prior.reason IN ('runner_lost', 'runner_lost_terminal_pending')))
      LIMIT 1`, pr, head, afterReviewId);
  }
  #mootBoundRerequests(row, now) {
    this.store.run(`UPDATE rerequests SET moot_at=? WHERE pr=? AND head_sha=?
      AND satisfied_by_review_id IS NULL AND moot_at IS NULL`, now, row.pr, row.head_sha);
  }
  async enqueue(operation) {
    if (this.frozenCarrier(operation.pr, operation.head_sha)) return null;
    if (operation.base_ref === undefined) {
      const pr = await this.github.request('GET', `/repos/${this.github.repo}/pulls/${operation.pr}`);
      operation = { ...operation, base_ref: pr.base?.ref };
    }
    if (operation.base_ref !== 'main') { await this.cancel(operation.pr, 'target_changed'); return null; }
    // fail() passes attempt 2 for a bounded continuation of an already
    // admitted review, not for fresh admission on an exhausted head.
    // A successful explicit review can restore normal maintenance, but cannot
    // re-enable synchronize for the exhausted head (including delayed events).
    const blocked = () => (operation.reason !== 'comment_rereview' && operation.attempt !== 2
      && this.#sameHeadRetryExhausted(operation.pr, operation.head_sha, operation.reason === 'synchronize'
        ? 0 : this.store.latest(operation.pr, operation.head_sha)?.id ?? 0))
      || (['reconcile', 'upgrade_rereview', 'reuse_verdict', 'synchronize', 'ambiguous_rereview'].includes(operation.reason)
        && this.pendingRestart(operation.pr, operation.head_sha, { runnerLoss: true }));
    if (blocked()) return null;
    const active = this.store.active(operation.pr);
    if (active && active.base_ref === 'main' && active.head_sha === operation.head_sha
      && operation.reason !== 'rerequested' && operation.reason !== 'rerequest_recovered'
      && !(operation.reason === 'comment_rereview' && ['running', 'publishing'].includes(active.status))) {
      // A same-head push can debounce automatic work, not an explicit review or its retry.
      if (active.status === 'queued' && !(operation.reason === 'synchronize'
        && (active.reason === 'comment_rereview' || active.reason === 'rerequested' || active.reason === 'rerequest_recovered'))) {
        this.store.update(active.id, { due_at: operation.due });
      }
      return active;
    }
    if (active) await this.cancel(operation.pr, 'superseded');
    else await this.disarm(operation.pr);
    if (blocked()) return null;
    return this.#publishQueuedCheck(this.store.enqueue(operation, this.now()));
  }
  async #queueWithExecutionGuard(row) {
    let firstReplacementGuard = row.attempt > 1;
    const onReadFailure = error => {
      if (githubRequestRejected(error, 'GET', `/repos/${this.github.repo}/pulls/${row.pr}`, 404)) return { state: 'closed' };
      // Persist backoff before the shared lease rejects. Joiners never run
      // their own guard when the owner's first read fails.
      this.deferStart(row, error, error.retryAt ?? this.now() + 60000);
      throw new QueuedPrReadDeferred('queued_pr_read_deferred');
    };
    try {
      return await this.publisher.queued(row, async () => {
        const handleReadFailure = firstReplacementGuard ? onReadFailure : undefined;
        firstReplacementGuard = false;
        if (!await this.#executionPr(row, handleReadFailure)) throw new Error('publication_cancelled');
      });
    } catch (error) {
      if (!(error instanceof QueuedPrReadDeferred)) throw error;
      return null;
    }
  }
  async #publishQueuedCheck(row) {
    try { return await this.#queueWithExecutionGuard(row) ?? this.store.review(row.id); }
    catch (error) {
      if (error.code === 'queued_check_reconciliation_pending') this.deferStart(row, error);
      else if (error.message === 'queued_check_unconfirmed') await this.fail(row, error.message);
      else if (error.message !== 'publication_cancelled') throw error;
      return this.store.review(row.id);
    }
  }
  async #waiveFinding(operation) {
    const { pr: number, finding_id, comment_id, created_at, commenter } = operation;
    const done = (outcome) => this.log({ event: 'finding_waiver', pr: number, finding_id, comment_id, outcome });
    if (!HUMAN_APPROVERS.some(({ id, login }) => id === commenter.id && login === commenter.login)) return done('unauthorized');
    const source = `comment:${comment_id}`;
    const saved = this.store.findingClosure(source);
    if (saved && (saved.revocation_head || saved.receipt.delivery_id !== operation.delivery_id
      || saved.pr !== number || saved.finding_id !== finding_id)) return done('already_processed');
    const live = (pr, head) => pr.number === number && pr.state === 'open' && !pr.draft
      && pr.base?.ref === 'main' && pr.head?.repo?.full_name === this.github.repo && pr.head.sha === head;
    if (saved) {
      const pr = await this.#readReviewPr(number);
      if (live(pr, saved.receipt.head_sha)) await this.commentRereview({ ...operation,
        created_at: saved.receipt.recorded_at, due: this.now(), trigger: 'waiver_retry' }, pr);
      return done('already_recorded');
    }
    const row = this.store.latest(number);
    if (!row?.result_json || !['success', 'failure'].includes(row.conclusion) || row.base_ref !== 'main'
      || !Number.isFinite(created_at) || !Number.isFinite(row.finished_at)
      || Math.floor(created_at / 1000) <= Math.floor(row.finished_at / 1000)) return done('no_current_publication');
    let pr = await this.#readReviewPr(number);
    if (!live(pr, row.head_sha)) return done('head_changed');
    const review = JSON.parse(row.result_json);
    const finding = review.result?.pass && findingsForPublication(review).find(({ id, status }) => id === finding_id && status !== 'resolved');
    if (!finding || !this.store.findings(number).some(({ id, status }) => id === finding_id && status !== 'resolved')) {
      return done('finding_not_open');
    }
    const origin = this.store.originalFinding(number, finding_id);
    if (!origin) return done('source_unavailable');
    const paths = new Set([finding.file, origin.file]);
    for (const { title, scenario, resolution_reason, stock_replacement, counterargument_checked } of [origin, finding]) {
      for (const text of [title, scenario, resolution_reason, stock_replacement, counterargument_checked]) {
        for (const { path } of resolutionCitations(text, { includePrior: true })) {
          // Original-finding artifacts contain ledger text, not repository source.
          if (!path.startsWith('review/original/')) paths.add(path.replace(/^review\/(?:symlinks\/)?(?:head|base|prior)\//u, ''));
        }
      }
    }
    const entries = await this.mirror.findingEntries(row.head_sha, row.base_sha, [...paths]).catch(() => null);
    if (!entries) return done('source_unavailable');
    const regular = (entry) => /^(?:100644|100755) blob /u.test(entry ?? '');
    if (!entries.every(({ head, base }) => regular(head) || regular(base))) return done('source_unavailable');
    pr = await this.#readReviewPr(number);
    // Signed lifecycle deliveries can arrive while either GitHub read is in flight.
    // Reject instead of attributing the comment to an old publication.
    const transition = this.store.all(`SELECT payload_json FROM deliveries WHERE state='received' AND event='pull_request'`)
      .some(({ payload_json }) => {
        const payload = JSON.parse(payload_json);
        return (payload.pull_request?.number ?? payload.number) === number
          && (['synchronize', 'reopened', 'closed', 'converted_to_draft', 'ready_for_review'].includes(payload.action)
            || (payload.action === 'edited' && payload.changes?.base));
      });
    if (transition || !live(pr, row.head_sha) || this.store.latest(number)?.id !== row.id
      || this.store.get('SELECT 1 FROM reviews WHERE pr=? AND id>? AND (head_sha<>? OR base_ref<>?) LIMIT 1',
        number, row.id, row.head_sha, row.base_ref)) return done('head_changed');
    const reason = sanitize(operation.reason, { secrets: this.publisher?.secrets, neutralizeMentions: false });
    if (!this.store.recordFindingClosure(number, finding_id, { source, kind: 'waived', actor: commenter.login,
      reason, head_sha: row.head_sha, base_sha: row.base_sha, finding, entries, delivery_id: operation.delivery_id, recorded_at: this.now() })) {
      return done('already_closed');
    }
    await this.commentRereview({ ...operation, due: this.now(), trigger: 'waiver' }, pr);
    return done('recorded');
  }
  async commentRereview(operation, livePr) {
    if (this.frozenCarrier(operation.pr, operation.head_sha)) return;
    const done = (outcome) => { this.log({ event: 'comment_rereview', pr: operation.pr, trigger: operation.trigger, outcome }); };
    const waiver = operation.trigger === 'waiver';
    const pr = livePr ?? await this.github.request('GET', `/repos/${this.github.repo}/pulls/${operation.pr}`);
    if (pr.state !== 'open' || pr.draft || pr.base?.ref !== 'main' || pr.head?.repo?.full_name !== this.github.repo) {
      return done('ineligible');
    }
    const commenter = operation.commenter ?? {};
    const authorized = (commenter.id !== undefined && commenter.id === pr.user?.id)
      || HUMAN_APPROVERS.some((user) => user.id === commenter.id && user.login === commenter.login)
      || builderUser(commenter);
    if (!authorized) return done('unauthorized');
    const head = pr.head.sha;
    if (!waiver && Number.isFinite(operation.created_at)
      && this.store.hasPublishedCommentCoverage(pr.number, head, operation.created_at + COMMENT_COVERAGE_MARGIN_MS)) {
      return done('covered');
    }
    this.fastCiRetry.delete(head);
    let active = this.store.active(pr.number);
    if (active?.head_sha === head && (waiver || !this.#commentMayBeSeen(operation, active))) active = this.#requeuePreparation(active);
    if (active?.head_sha === head && active.status === 'queued' && this.store.get(`SELECT id FROM rerequests
      WHERE head_sha=? AND (pr IS NULL OR pr=?) AND id>? AND parked=1
        AND satisfied_by_review_id IS NULL AND moot_at IS NULL`, head, pr.number, active.rerequest_watermark)) {
      // The command requests fresh evidence beyond a parked native attempt.
      // Do not advance the old row's watermark or confer that authority on its check.
      await this.cancel(pr.number, 'superseded');
      active = null;
    }
    if (active?.head_sha === head && active.status === 'queued') {
      // An explicit command requires reading discussion unless a full manual check rerun already will.
      this.store.update(active.id, { due_at: operation.due,
        ...(!this.#canRerunDraft(active) ? { reason: 'comment_rereview', allow_draft: 0 } : {}) });
      if (this.shepherd) this.statusDue.add(pr.number);
      return done('absorbed');
    }
    await this.enqueue({ pr: pr.number, head_sha: head, base_ref: 'main', due: operation.due, reason: 'comment_rereview' });
    if (this.shepherd) this.statusDue.add(pr.number);
    return done('queued');
  }
  // Timing can let an attempt proceed, but only a substantive publication covers the command.
  #commentMayBeSeen(operation, row) {
    if (!Number.isFinite(operation.created_at) || row?.started_at == null
      || operation.created_at >= row.started_at - COMMENT_COVERAGE_MARGIN_MS) return false;
    if (row.result_json) {
      const review = JSON.parse(row.result_json);
      return !review.carried_forward_from;
    }
    return !CARRY_REASONS.includes(row.reason);
  }
  // A comment request is decided only when its delivery is processed; until then it fences
  // execution and approval that did not see the comment, across retries and restarts.
  pendingCommentRereview(row) {
    const review = this.store.review(row.review_id ?? row.id);
    return this.store.all(`SELECT event,payload_json FROM deliveries WHERE state='received'
      AND event='issue_comment' AND payload_json IS NOT NULL`)
      .some((delivery) => routeEvent(delivery.event, JSON.parse(delivery.payload_json))
        .some((operation) => operation.type === 'commentRereview' && operation.pr === row.pr
          && !this.#commentMayBeSeen(operation, review)));
  }
  async cancel(pr, reason) {
    if (this.frozenCarrier(pr)) return;
    const row = this.store.active(pr);
    if (row) this.store.update(row.id, { status: 'cancelled', reason, conclusion: 'cancelled', finished_at: this.now(),
      // A shadow check is born terminal. Its own create guard can cancel this
      // review; cancellation must not join that create to perform a check write.
      ...(SHADOW_REVIEW ? {} : {
        result_json: JSON.stringify({ ...JSON.parse(row.result_json ?? '{}'), cancellation_terminal_pending: { retry_at: 0 } }),
      }) });
    try {
      if (!row) { await this.resumeCancellationTerminals(pr); return; }
      if (['running', 'publishing'].includes(row.status) && row.run_id) {
        try { await this.runner('DELETE', row.run_id); } catch { this.log({ event: 'runner_cancel_unavailable', review: row.id }); }
        this.releasedRuns.delete(row.run_id);
      }
      await this.finishCancellationTerminal(this.store.review(row.id));
    } finally { await this.disarm(pr); }
  }
  async finishCancellationTerminal(row, { historical = false } = {}) {
    if (this.frozenCarrier(row.pr)) return;
    const result = JSON.parse(row.result_json ?? '{}');
    const intent = result.cancellation_terminal_pending;
    if (row.status !== 'cancelled' || !intent) return;
    // A shared deadline belongs to this durable obligation too: the next
    // process has a fresh GitHubApp and cannot recover an in-memory window.
    if (this.now() < this.github?.retryAt && this.github.retryAt > intent.retry_at) {
      intent.retry_at = this.github.retryAt;
      this.store.update(row.id, { result_json: JSON.stringify(result) });
    }
    if (this.now() < intent.retry_at) return;
    // Neither an accepted queued POST nor an in-flight in-progress PATCH may
    // land after the terminal write. Re-read only this review's canonical ID.
    await this.startStatus.get(row.id)?.catch(() => {});
    await this.publisher.queuedPending?.get(row.id)?.catch(() => {});
    row = this.store.review(row.id);
    let check;
    let failure;
    let rejected = false;
    try {
      if (!row.check_run_id && this.publisher.findCheck) check = await this.publisher.findCheck(row);
    } catch (error) { failure = error; }
    // Store failures are not GitHub deferrals, even when they carry similar metadata.
    if (check) row = this.store.update(row.id, { check_run_id: check.id });
    if (!failure) {
      try { await this.publisher.terminal(row, 'cancelled', row.reason); }
      catch (error) {
        failure = error;
        // Only the historical sweep may skip this exact check, not an auth failure or a live cancellation.
        rejected = historical && row.check_run_id && this.github && !this.github.budgetFailure
          && githubRequestRejected(error, 'PATCH', `/repos/${this.github.repo}/check-runs/${row.check_run_id}`, 422);
      }
    }
    if (failure) {
      if (!rejected && !(['github_rate_limited', 'github_budget_deferred'].includes(failure.code) && Number.isSafeInteger(failure.retryAt))
        && failure.message !== 'github_timeout' && !(failure.github?.status >= 500 && failure.github.status <= 599)) throw failure;
      const result = JSON.parse(this.store.review(row.id).result_json);
      const pending = result.cancellation_terminal_pending;
      pending.retry_at = Math.max(this.now() + 1000,
        Number.isSafeInteger(failure.retryAt) ? failure.retryAt : this.now() + 60000);
      if (rejected) pending.rejected_status = 422;
      this.store.update(row.id, { result_json: JSON.stringify(result) });
      this.log({ event: rejected ? 'cancellation_terminal_rejected' : 'cancellation_terminal_deferred', review: row.id });
      return;
    }
    const completed = JSON.parse(this.store.review(row.id).result_json);
    delete completed.cancellation_terminal_pending;
    this.store.update(row.id, { result_json: Object.keys(completed).length ? JSON.stringify(completed) : null });
  }
  async resumeCancellationTerminals(pr) {
    for (const row of this.store.all(`SELECT * FROM reviews WHERE status='cancelled'
      AND json_extract(result_json,'$.cancellation_terminal_pending') IS NOT NULL
      ${pr === undefined ? '' : 'AND pr=?'} ORDER BY id`, ...(pr === undefined ? [] : [pr]))) {
      await this.finishCancellationTerminal(row, { historical: pr === undefined });
    }
  }
  async recover({ waitForPublications = true } = {}) {
    await this.resumeCancellationTerminals();
    if (this.mode === 'off') { await this.reconcileArmed(); return; }
    this.#startRunnerLossDrain();
    const rows = this.store.all("SELECT * FROM reviews WHERE status IN ('running','publishing')");
    // Fast CI still owns admission. No runner dispatch or in-progress check
    // PATCH was attempted for these leases; retain their original attempt.
    for (const row of rows) {
      if (row.status !== 'running' || row.fast_ci_admission !== 'preparing' || this.frozenCarrier(row.pr)) continue;
      if (row.run_id) await this.#discardUnstartedWorkspace(row);
      this.store.update(row.id, { status: 'queued', run_id: null, started_at: null, fast_ci_admission: null });
    }
    // Priority discovery is retryable execution work, not a prerequisite for
    // durable recovery or installing HTTP intake and the ordinary execution timer.
    let starts = [];
    try { starts = await this.refill(); }
    catch (error) {
      if (!(error instanceof PriorityDiscoveryUnavailable)) throw error;
      this.log({ event: 'recovery_refill_failed' });
    }
    const resumes = [];
    for (const row of rows) {
      if (this.frozenCarrier(row.pr)) continue;
      if (row.status === 'running' && row.fast_ci_admission === 'preparing') continue;
      if (row.allow_draft && !this.#canRerunDraft(row)) {
        this.store.update(row.id, { status: 'cancelled', reason: 'native_rerequest_origin_unverified',
          conclusion: 'cancelled', finished_at: this.now() });
        if (row.run_id) { try { await this.runner('DELETE', row.run_id); } catch { /* Runner may also have restarted. */ } }
        continue;
      }
      if (row.result_json || row.execution_exit_json) {
        resumes.push(this.poll(row).catch((error) => {
          if (error.message !== 'publication_cancelled') this.recordPollFailure(row, error, 'publication_resume_failed');
        }));
        continue;
      }
      if (row.status === 'publishing') {
        await this.fail(row, 'review_evidence_failed');
        continue;
      }
      const stopped = row.run_id ? await this.runner('DELETE', row.run_id).catch(() => null) : null;
      if (stopped?.status === 404) {
        resumes.push(this.fail(row, 'runner_lost', true).catch(error =>
          this.recordPollFailure(row, error, 'runner_loss_recovery_failed')));
        continue;
      }
      this.store.update(row.id, { status: 'failed', reason: 'restart_terminal_pending',
        conclusion: 'failure', finished_at: this.now() });
    }
    await this.resumeRestartTerminals();
    if (waitForPublications) {
      await this.reconcileRerequests();
      await this.retryReceivedNow();
      await Promise.all([...resumes, ...starts]);
    } else {
      // Startup installs HTTP intake and the execution timer after initialization,
      // not after a resumed verdict or publisher finally finishes.
      Promise.all([...resumes, ...starts]).catch(error => this.log({ event: 'recovery_failed',
        cause: sanitize(error.message, { secrets: this.publisher?.secrets ?? [], limit: 1000 }) }));
      this.serialize(async () => {
        await this.reconcileRerequests();
        await this.retryReceivedNow();
      }).catch(error => this.log({ event: 'recovery_maintenance_failed',
        cause: sanitize(error.message, { secrets: this.publisher?.secrets ?? [], limit: 1000 }) }));
    }
  }
  async resumeRestartTerminals() {
    for (const row of this.store.all(`SELECT * FROM reviews WHERE status='failed'
      AND reason='restart_terminal_pending' ORDER BY id`)) {
      await this.#finishRestartTerminal(row);
    }
  }
  #runnerLossAdmissionPending(pr) {
    if (this.#admittingRunnerLoss?.pr === pr) return true;
    for (const loss of this.#freshRunnerLosses.values()) if (loss.pr === pr) return true;
    return false;
  }
  #startRunnerLossDrain() {
    if (this.runnerLossDrain) return;
    // A stalled PATCH cannot hold up intake, maintenance or retry admission.
    this.runnerLossDrain = this.#drainRunnerLossTerminals()
      .catch(error => this.log({ event: 'runner_loss_drain_failed', cause: safeErrorCause(error) }))
      .finally(() => {
        this.runnerLossDrain = null;
        if (this.#freshRunnerLosses.size) this.#startRunnerLossDrain();
      });
  }
  #runnerLossReplayBatch() {
    const now = this.now();
    if (now < (this.runnerLossReplayAt ?? 0)) return [];
    const rowsAfter = (id) => this.store.all(`SELECT * FROM reviews WHERE status='failed'
      AND reason='runner_lost_terminal_pending' AND due_at<=? AND id>? ORDER BY id LIMIT ?`,
    now, id, RUNNER_LOSS_BATCH);
    const cursor = this.runnerLossCursor ?? 0;
    const rows = rowsAfter(cursor);
    return !rows.length && cursor ? rowsAfter(0) : rows;
  }
  async #drainRunnerLossTerminals() {
    // Snapshot historical candidates before awaiting: newly recorded losses get
    // one live attempt, and their repeat writes belong to a later sweep.
    const replay = this.#freshRunnerLosses.size ? [] : this.#runnerLossReplayBatch();
    let index = 0;
    for (;;) {
      const { value: entry, done } = this.#freshRunnerLosses.entries().next();
      if (!done) {
        const [id, loss] = entry;
        this.#freshRunnerLosses.delete(id);
        this.#admittingRunnerLoss = loss;
        const admitted = () => {
          if (this.#admittingRunnerLoss !== loss) return;
          this.#admittingRunnerLoss = null;
          loss.ready?.();
        };
        try {
          const row = this.store.review(id);
          if (row.reason === 'runner_lost_terminal_pending' && row.due_at <= this.now()) {
            await this.#writeRunnerLossTerminal(row, false, admitted);
          }
        } finally { admitted(); } // Also release if the first request was refused locally.
        continue;
      }
      const row = replay[index++];
      if (!row) return;
      if (await this.#writeRunnerLossTerminal(row, true)) this.runnerLossCursor = row.id;
      else index = replay.length;
    }
  }
  async #writeRunnerLossTerminal(row, replay, onDispatch) {
    if (this.mode === 'off' || this.admission?.state?.mode === 'off') return false;
    if (this.frozenCarrier(row.pr)) return true;
    try {
      // Only live discovery/refill may refresh auth. A cold installation leaves
      // the original check obligation and deadline untouched.
      // Even if revocation was interrupted (or an older row recorded neutral),
      // completing the lost check must never satisfy branch protection.
      const write = () => this.publisher.terminal(row, 'failure', 'runner_lost', undefined,
        { deferRequestFailure: true, cachedTokenOnly: true, onDispatch });
      const outcome = await withGitHubPriority(this.reviewGitHubPriority(row), () =>
        replay ? withGitHubReplayBudget(write) : write());
      if (replay) this.runnerLossReplayAt = this.now() + RUNNER_LOSS_REPLAY_INTERVAL_MS;
      if (outcome?.requestFailure) {
        const error = outcome.requestFailure;
        const failedAt = this.now();
        this.store.update(row.id, { due_at: Number.isSafeInteger(error.retryAt) ? Math.max(failedAt + 1000, error.retryAt)
          : failedAt + (replay ? RUNNER_LOSS_REPEAT_BACKOFF_MS : 60000) });
        this.recordPollFailure(row, error, 'runner_lost_terminal_deferred');
      } else this.store.update(row.id, { reason: 'runner_lost', conclusion: 'failure' });
    } catch (error) {
      if (error.message === 'github_cached_token_unavailable') return false;
      // Local faults cannot reject the intake tick or hold other obligations.
      this.log({ event: 'runner_lost_terminal_local_failure', review: row.id, cause: safeErrorCause(error),
        ...(error?.reason === 'github_budget_accounting_unavailable' ? { reason: error.reason } : {}) });
    }
    return true;
  }
  async #finishRestartTerminal(row) {
    if (this.frozenCarrier(row.pr)) return;
    if (row.allow_draft && !this.#canRerunDraft(row)) {
      this.store.update(row.id, { reason: 'native_rerequest_origin_unverified' });
      return;
    }
    try {
      // Older pending rows can contain neutral; a restart did not produce a review pass.
      const conclusion = 'failure';
      await this.publisher.terminal(row, conclusion, 'restart');
      const replaced = () => this.store.get('SELECT id FROM reviews WHERE pr=? AND id>? LIMIT 1', row.pr, row.id);
      const retryAllowed = () => this.mode !== 'off' && this.admission?.state?.mode !== 'off';
      if (row.attempt < 2 && retryAllowed() && !replaced()) {
        await this.disarm(row.pr);
        // The replacement and completion marker commit together. A crash after
        // the remote PATCH can repeat it, but cannot consume another attempt.
        this.store.transaction(() => {
          if (retryAllowed() && !replaced()) this.store.enqueue({ pr: row.pr, head_sha: row.head_sha, base_ref: row.base_ref,
            due: this.now(), reason: 'restart', attempt: row.attempt + 1,
            ambiguousRereviews: row.ambiguous_rereviews, allowDraft: Boolean(row.allow_draft) }, this.now());
          this.store.update(row.id, { reason: 'restart', conclusion });
        });
      } else this.store.update(row.id, { reason: 'restart', conclusion });
    } catch (error) {
      if (!(['github_rate_limited', 'github_budget_deferred'].includes(error.code) && Number.isSafeInteger(error.retryAt))
        && error.message !== 'github_timeout' && !(error.github?.status >= 500 && error.github.status <= 599)) throw error;
      this.log({ event: 'restart_terminal_deferred', review: row.id });
    }
  }
  queuedDue(row) {
    if (this.frozenCarrier(row.pr)) return false;
    const current = this.store.review(row.id);
    return current?.status === 'queued' && current.due_at <= this.now()
      && !this.pendingCancels.has(row.id) && !this.pendingCommentRereview(current) && !this.#armedRunnerLossRetry(current)
      && this.mode !== 'off' && this.admission?.state?.mode !== 'off';
  }

  #unsatisfiedRerequest(row, proofWatermark = 0) {
    return this.store.get(`SELECT id FROM rerequests WHERE head_sha=?
      AND (pr=? OR (pr IS NULL AND (parked=0 OR id>?)))
      AND satisfied_by_review_id IS NULL AND moot_at IS NULL`, row.head_sha, row.pr, proofWatermark);
  }

  #matchingFindingLedger(report, findings) {
    if (!Array.isArray(report?.findings)) return false;
    const blockers = findingsForPublication(report).filter(({ severity, status }) => severity === 'blocking' && status !== 'resolved');
    // Publication intent writes SQLite before completion. A cancelled review's
    // blocker edits cannot authorize narrowing a new review.
    const byId = new Map(blockers.map((finding) => [finding.id, finding]));
    return blockers.length === findings.length && findings.every((finding) => {
      const source = byId.get(finding.id);
      return source && ['severity', 'status', 'file', 'line', 'title', 'scenario', 'category', 'stock_replacement',
        'introduced_by_pr'].every((field) => (source[field] ?? null) === finding[field]);
    });
  }

  async #discardUnstartedWorkspace(row) {
    if (!this.workCleanupEnabled) return;
    try { await rm(join(this.workRoot, row.run_id), { recursive: true, force: true }); }
    catch (error) { this.log({ event: 'unstarted_workspace_cleanup_failed', review: row.id, cause: safeErrorCause(error) }); }
  }
  #requeuePreparation(row) {
    const lease = this.preparing.get(row.id);
    const current = this.store.review(row.id);
    if (!lease || lease.revoked || current?.status !== 'running' || current.run_id !== lease.run_id
      || current.pr !== row.pr || current.head_sha !== row.head_sha || current.result_json || current.execution_exit_json) return current;
    // Revoke only this still-local preparation. Never await its promise here:
    // it can itself be waiting for serialized publication behind this delivery.
    const queued = this.store.update(row.id, { status: 'queued', run_id: null, started_at: null, fast_ci_admission: null });
    lease.revoked = true;
    return queued;
  }
  #canRerunDraft(row) {
    // A migrated request may have been bound by SHA alone.
    return Boolean(row.allow_draft && this.store.get(`SELECT id FROM rerequests WHERE pr=? AND head_sha=?
      AND id<=? AND origin_verified=1 AND satisfied_by_review_id IS NULL AND moot_at IS NULL AND parked=0`,
    row.pr, row.head_sha, row.rerequest_watermark));
  }
  #requiresFastCi(row) {
    return this.fastCiChecks.size > 0 && !this.#canRerunDraft(row);
  }
  async #fastCiPassed(row) {
    const retry = { at: this.now() + FAST_CI_RECHECK_MS };
    this.fastCiRetry.set(row.head_sha, retry);
    let runs;
    try {
      runs = await this.github.paginate(`/repos/${this.github.repo}/commits/${row.head_sha}/check-runs?filter=all`, 'check_runs');
    } catch (error) {
      if (error.retryAt) throw error;
      this.log({ event: 'fast_ci_unavailable', pr: row.pr, cause: safeErrorCause(error) });
      return false;
    }
    const latest = new Map(), latestCompleted = new Map();
    for (const run of runs) {
      if (run.head_sha !== row.head_sha || !this.fastCiChecks.has(run.name)
          || !Number.isSafeInteger(run.id) || run.id < 1) continue;
      if (run.id > (latest.get(run.name)?.id ?? 0)) latest.set(run.name, run);
      const completedAt = Date.parse(run.completed_at);
      if (run.status !== 'completed' || !Number.isFinite(completedAt)) continue;
      const prior = latestCompleted.get(run.name);
      if (!prior || completedAt > prior.completedAt) {
        latestCompleted.set(run.name, { completedAt, passed: run.conclusion === 'success' });
      } else if (completedAt === prior.completedAt && run.conclusion !== 'success') prior.passed = false;
    }
    // A newer pending attempt, or an older overlapping attempt that finished
    // more recently with a failure, must not be hidden by a green result.
    const passed = latest.size === this.fastCiChecks.size && [...latest.values()]
      .every((run) => run.status === 'completed' && run.conclusion === 'success'
        && latestCompleted.get(run.name)?.passed !== false);
    if (passed && this.fastCiRetry.get(row.head_sha) === retry) this.fastCiRetry.delete(row.head_sha);
    return passed;
  }
  start(row) {
    return withGitHubPriority(this.reviewGitHubPriority(row), () => withoutRequestMetrics(() => this.#startNow(row)));
  }
  #runnerLossRetry(row) {
    if (row.attempt !== 2) return false;
    // The replacement can absorb /rereview and change its reason. Its
    // predecessor retains the loss marker before and after the terminal PATCH.
    const prior = this.store.get(`SELECT head_sha, base_ref, attempt, status, reason FROM reviews
      WHERE pr=? AND id<? ORDER BY id DESC LIMIT 1`, row.pr, row.id);
    return prior?.head_sha === row.head_sha && prior.base_ref === row.base_ref && prior.attempt === 1 && prior.status === 'failed'
      && ['runner_lost_terminal_pending', 'runner_lost'].includes(prior.reason);
  }
  #armedRunnerLossRetry(row) {
    return row?.status === 'queued' && row.attempt === 2 && this.mergeLaneEnabled && this.approval
      && this.store.armedApproval(row.pr) && this.#runnerLossRetry(row);
  }
  #deferRunnerLossRevocation(row) {
    if (!this.#armedRunnerLossRetry(row)) return false;
    const { pr, id } = row;
    if (row.due_at <= this.now() && !this.#runnerLossAdmissionPending(pr) && !this.#runnerLossRevocations.has(pr)) {
      const work = Promise.resolve().then(() => {
        if (this.#runnerLossAdmissionPending(pr) || !this.#armedRunnerLossRetry(this.store.review(id))) return;
        return this.disarmSweep?.get(pr) ?? this.approval.disable(pr);
      });
      this.#runnerLossRevocations.set(pr, work);
      void work.catch(error => {
        const current = this.store.review(id);
        if (current?.status === 'queued') {
          this.store.update(id, { due_at: Math.max(current.due_at, this.now() + 60000,
            Number.isSafeInteger(error.retryAt) ? error.retryAt : 0) });
        }
        this.log({ event: 'runner_loss_retry_disarm_failed', pr, review: id, cause: safeErrorCause(error) });
      }).finally(() => this.#runnerLossRevocations.delete(pr)).catch(error => {
        this.log({ event: 'runner_loss_retry_disarm_local_failure', pr, review: id, cause: safeErrorCause(error) });
      });
    }
    return true;
  }
  async #startNow(row) {
    if (this.frozenCarrier(row.pr) || this.#deferRunnerLossRevocation(row)) return;
    const path = `/repos/${this.github.repo}/pulls/${row.pr}`;
    let pr;
    try { pr = await this.github.request('GET', path); }
    catch (error) {
      // Only a rejection of this GET proves the PR is gone. An unavailable
      // read must leave the queued attempt eligible to adopt its check later.
      if (!githubRequestRejected(error, 'GET', path, 404)) {
        return this.deferStart(row, error, error.retryAt ?? this.now() + 60000);
      }
      pr = { state: 'closed' };
    }
    if (!this.queuedDue(row)) return;
    row = this.store.review(row.id);
    if (pr.state !== 'open' || row.base_ref !== 'main' || pr.base?.ref !== 'main'
      || pr.head.sha !== row.head_sha || (pr.draft && !this.#canRerunDraft(row))
      || pr.head.repo?.full_name !== this.github.repo) {
      return this.serialize(() => {
        if (this.store.active(row.pr)?.id === row.id) {
          return this.cancel(row.pr, pr.state !== 'open' ? 'closed' : pr.draft ? 'draft' : 'superseded');
        }
      });
    }
    if (!row.check_run_id) {
      try {
        row = await this.#queueWithExecutionGuard(row);
        if (!row) return;
      } catch (error) {
        if (error.message !== 'publication_cancelled' || !this.pendingCommentRereview(row)) throw error;
        return;
      }
    }
    // Cancellation owns the durable terminal write after the queued lease;
    // a stale start must neither bypass its backoff nor stamp another status.
    if (this.store.review(row.id).status !== 'queued') return;
    if (!this.queuedDue(row)) return;
    row = this.store.review(row.id);
    const run_id = `${row.id}-${row.head_sha.slice(0, 12)}-${randomBytes(4).toString('hex')}`;
    const needsFastCi = this.#requiresFastCi(row);
    row = this.store.update(row.id, { status: 'running', run_id, started_at: this.now(),
      bot_revision: this.revision, fast_ci_admission: needsFastCi ? 'preparing' : null });
    const preparation = { run_id, head_sha: row.head_sha, revoked: false, fastCiInvalidated: false };
    this.preparing.set(row.id, preparation);
    let runnerRequested = false;
    let workspacePrepared = false;
    let statusFailed = false;
    const markStarted = async () => {
      const status = this.publisher.started(row, async () => {
        if (preparation.revoked || !await this.executionFence(row) || preparation.revoked) throw new Error('publication_cancelled');
      });
      this.startStatus.set(row.id, status);
      try { await status; }
      catch (error) { statusFailed = true; throw error; }
      finally { this.startStatus.delete(row.id); }
    };
    try {
      if (!needsFastCi && !row.allow_draft) await markStarted();
      if (preparation.revoked || this.pendingCommentRereview(row)) return;
      const previous = this.store.latest(row.pr);
      const closures = SHADOW_REVIEW ? [] : this.store.activeFindingClosures(row.pr);
      const settledBaseline = this.store.hasSettledBaseline(row.pr);
      const needsRerequestReview = () => this.#unsatisfiedRerequest(row, previous?.rerequest_watermark);
      const sameHead = row.reason === 'comment_rereview' && previous?.head_sha === row.head_sha;
      const branchUpdate = CARRY_REASONS.includes(row.reason) && previous?.head_sha !== row.head_sha;
      const explicitCheckRerequest = ['rerequested', 'rerequest_recovered'].includes(row.reason);
      const previousReport = !explicitCheckRerequest && previous?.result_json ? JSON.parse(previous.result_json) : null;
      // Supersession can cancel publication after the origin check. Do not
      // bypass that rejection by reusing the older completed review.
      const refusal = this.store.latestRefusal(row.pr, row.head_sha);
      const recoveryReview = refusal && !this.store.nativeApprovalSurvivesRefusal(row.pr, row.head_sha,
        previous?.head_sha === row.head_sha ? this.store.approvalForReview(previous.id)?.github_review_id ?? null : null);
      const reusable = !recoveryReview && previous && previousReport?.carry?.kind !== 'deferral_settlement'
        && !this.store.hasBaselineOriginRejectionAfter(row.pr, previous.id);
      const proof = previous && reusable && ((sameHead && !closures.length) || branchUpdate)
        && (this.revision === null || previous.bot_revision === this.revision)
        && !explicitCheckRerequest && !needsRerequestReview() ? await this.mirror.carry(row, previous, pr, settledBaseline) : null;
      if (preparation.revoked || this.pendingCommentRereview(row)) return;
      const findings = this.store.findings(row.pr, true, true);
      // Show every comment since the review that last judged the open findings started.
      const judged = findings.map((finding) => this.store.review(finding.last_review_id)?.started_at).filter(Number.isFinite);
      const commentsSince = judged.length ? Math.min(...judged) : previous?.finished_at ?? null;
      const ledgerMatches = (report) => this.#matchingFindingLedger(report, findings);
      const sameHeadProof = sameHead && ledgerMatches(proof) ? proof : null;
      const carried = branchUpdate && proof
        ? await this.#carryWithFindingClosures(row, proof, closures, findings) : null;
      if (carried) {
        if (preparation.revoked || !await this.executionFence(row) || preparation.revoked || this.pendingCommentRereview(row)) return;
        await this.attachCi(row, carried);
        pr = await this.#executionPr(row);
        if (!pr || preparation.revoked || this.pendingCommentRereview(row)) return;
        if (!needsRerequestReview() && this.store.findingClosuresCurrent(carried)
          && prContextDigest(pr) === carried.pr_context_sha256) {
          row = this.store.update(row.id, { base_sha: carried.base_sha });
          if (this.preparing.get(row.id) === preparation) this.preparing.delete(row.id);
          this.store.publicationIntent(row, carried);
          this.refill().catch((error) => this.recordPollFailure(row, error, 'review_refill_failed'));
          await this.serialize(() => this.publishNow(this.store.review(row.id), carried));
          return;
        }
      }
      if (preparation.revoked || this.pendingCommentRereview(row)) return;
      if (sameHead) {
        pr = await this.#executionPr(row);
        if (!pr || preparation.revoked) return;
      }
      if (needsFastCi && !await this.#fastCiPassed(row)) {
        this.#requeuePreparation(row);
        return;
      }
      const currentPreparation = () => {
        const current = this.store.review(row.id);
        return current.status === 'running' && current.run_id === run_id && !preparation.revoked
          && !this.pendingCancels.has(row.id) && !this.pendingCommentRereview(row);
      };
      if (!currentPreparation()) return;
      const priorIds = new Set(findings.map(({ id }) => id));
      const advisories = this.store.priorAdvisories(row.pr).filter(({ id }) => !priorIds.has(id));
      const deltaEligible = reusable && previous.head_sha !== row.head_sha && !explicitCheckRerequest && !needsRerequestReview();
      const allowConflictDelta = deltaEligible && branchUpdate
        && this.#matchingDispositionLedger(previousReport, closures, findings);
      const metadata = await this.mirror.prepare(row, pr, findings, previous, commentsSince,
        sameHeadProof && !needsRerequestReview()
          && prContextDigest(pr) === sameHeadProof.pr_context_sha256 ? sameHeadProof : null,
        !closures.length && deltaEligible && ledgerMatches(previousReport), settledBaseline,
        closures.length ? (baseSha) => this.#checkFindingClosures(row, baseSha, closures) : undefined, advisories,
        !recoveryReview && !SHADOW_REVIEW && this.store.hasReachedReviewCap(row.pr), allowConflictDelta);
      workspacePrepared = true;
      if (!currentPreparation()) return;
      this.store.update(row.id, { base_sha: metadata.base_sha });
      if (!await this.executionFence(row) || !currentPreparation()) return;
      preparation.fastCiInvalidated = false;
      if (needsFastCi && !await this.#fastCiPassed(row)) {
        this.#requeuePreparation(row);
        return;
      }
      // Check pagination is not atomic with the PR lookup. Refresh PR identity
      // after it, with no publication write between the final reads and dispatch.
      if (needsFastCi && !await this.executionFence(row)) return;
      if (!currentPreparation()) return;
      if ((metadata.review_route?.scope === 'delta' && needsRerequestReview())
        || (needsFastCi ? preparation.fastCiInvalidated : this.#requiresFastCi(row))) {
        this.#requeuePreparation(row);
        return;
      }
      if (needsFastCi) this.store.update(row.id, { fast_ci_admission: 'passed' });
      if (this.preparing.get(row.id) === preparation) this.preparing.delete(row.id);
      runnerRequested = true;
      const response = await this.runner('POST', run_id);
      if (response.status !== 202) throw new Error('runner_start_failed');
      if (this.store.review(row.id).status !== 'running') await this.runner('DELETE', run_id);
      else if (needsFastCi || row.allow_draft) {
        // Keep the GitHub check queued through the last live CI read. A progress
        // PATCH after dispatch must never fail or retry an already admitted run.
        try { await markStarted(); }
        catch (error) {
          if (error.message !== 'publication_cancelled') this.recordPollFailure(row, error, 'review_start_status_failed');
        }
      }
    } catch (error) {
      if (preparation.revoked) return;
      if (!runnerRequested && error.message === 'publication_cancelled' && this.pendingCommentRereview(row)) return;
      if (statusFailed) throw error;
      const publishing = this.store.review(row.id)?.status === 'publishing';
      if (error.retryAt && !publishing) { this.deferStart(row, error); return; }
      if (error.message !== 'publication_cancelled' && publishing) this.recordPollFailure(row, error, 'publication_start_failed');
      const reason = error.code === 'mirror_timeout' || error.message === 'mirror_timeout' || error.cause?.message === 'mirror_timeout' ? 'mirror_timeout'
        : error.message === 'github_timeout' ? 'github_timeout'
        : error.code === 'head_ref_stale' ? 'head_ref_stale'
        : error.code === 'workspace_too_large' ? 'workspace_too_large'
        : error.message === 'policy_unavailable' ? 'policy_unavailable'
        : error.message === 'verdict_unavailable' ? 'verdict_unavailable' : 'workspace_export_failed';
      if (!publishing || ['github_timeout', 'mirror_timeout'].includes(reason)) await this.serialize(() => this.fail(row, reason));
    } finally {
      if (!runnerRequested && this.pendingCommentRereview(row)) this.#requeuePreparation(row);
      if (this.preparing.get(row.id) === preparation) this.preparing.delete(row.id);
      if (workspacePrepared && !runnerRequested) await this.#discardUnstartedWorkspace(row);
    }
  }
  #matchingDispositionLedger(report, closures, findings) {
    if (!Array.isArray(report?.findings)) return false;
    const sources = new Set(report.withdrawalClosures);
    for (const { closure } of report.findings) if (closure) sources.add(closure.source);
    // Use only dispositions backed by the published review and live ledger.
    if (sources.size !== closures.length || closures.some(({ source }) => !sources.has(source))) return false;
    const closedIds = new Set(closures.map(({ finding }) => finding.id));
    const blockers = findings.filter(({ id, severity }) => severity === 'blocking' && !closedIds.has(id));
    // A legacy advisory-only change request needs a fresh verdict.
    return this.#matchingFindingLedger(report, blockers) && (report.verdict?.decision !== 'block' || blockers.length > 0);
  }

  async #carryWithFindingClosures(row, proof, closures, findings) {
    if (!this.#matchingDispositionLedger(proof, closures, findings)) return null;
    if (closures.length && (await this.#checkFindingClosures(row, proof.base_sha, closures)).length !== closures.length) return null;
    return proof;
  }

  async #checkFindingClosures(row, baseSha, closures) {
    const paths = [...new Set(closures.flatMap(({ entries }) => entries.map(({ path }) => path)))];
    const current = new Map((await this.mirror.findingEntries(row.head_sha, baseSha, paths)).map((entry) => [entry.path, entry]));
    // Revoke on the first Git proof, before discussion, export or dispatch can fail.
    return this.store.transaction(() => closures.filter(({ source, entries }) => {
      const unchanged = entries.every(({ path, head, base }) => current.get(path).head === head && current.get(path).base === base)
        && this.store.isFindingClosureCurrent(source);
      if (!unchanged) this.store.revokeFindingClosure(source, row.head_sha);
      return unchanged;
    }));
  }
  #applyFindingClosures(review) {
    const scoped = review.findingClosures;
    delete review.findingClosures;
    if (!review.result.pass) return;
    const byId = new Map((scoped ?? []).map((receipt) => [receipt.finding.id, receipt]));
    // An admitted open finding suspends its old disposition even when the
    // runner read a small causal file in full instead of using a line selector.
    for (const { id, status } of review.findings) {
      const receipt = byId.get(id);
      if (receipt && status === 'still_open') {
        const reopens = review.reopenedClosures ??= [];
        if (!reopens.includes(receipt.source)) reopens.push(receipt.source);
      }
    }
    if (!review.findings.some(({ status }) => status === 'disposition_unchanged')) return;
    review.findings = review.findings.map((fresh) => {
      if (fresh.status !== 'disposition_unchanged') return fresh;
      const receipt = byId.get(fresh.id);
      if (!receipt || !this.store.isFindingClosureCurrent(receipt.source)) {
        return { ...fresh, status: 'still_open' };
      }
      const { finding, source, kind, reason, actor } = receipt;
      return { ...finding, status: 'resolved', disposition: kind, resolution_reason: reason,
        closure: { source, ...(actor && { actor }) } };
    });
    // The judge receives effective findings, not the pre-overlay report.
    review.reportText = JSON.stringify({ findings: review.findings, suggestions: review.suggestions });
  }
  deferStart(row, error, retryAt = error.retryAt) {
    if (this.frozenCarrier(row.pr)) return;
    const current = this.store.review(row.id);
    if (current && ['queued', 'running'].includes(current.status) && !this.pendingCancels.has(row.id)
      && !current.result_json && !current.execution_exit_json) {
      // A deferred start must not consume an attempt or strand a model that
      // was never started.
      this.store.update(row.id, { status: 'queued', due_at: Math.max(current.due_at, retryAt),
        run_id: null, started_at: null, fast_ci_admission: null });
    }
    this.recordPollFailure(row, error, 'review_start_deferred');
  }
  #failureConclusion(row) {
    // Retry eligibility does not change whether the current check may pass.
    return this.store.findings(row.pr, true).length ? 'failure' : 'neutral';
  }
  async fail(row, reason, retry = false) {
    if (this.frozenCarrier(row.pr)) return;
    const current = this.store.review(row.id);
    if (!['queued', 'running', 'publishing'].includes(current.status)) return;
    if (this.pendingCancels.has(row.id)) return this.cancel(row.pr, this.pendingCancels.get(row.id));
    if (reason === 'queued_check_unconfirmed') {
      const now = this.now();
      this.store.transaction(() => {
        this.store.update(row.id, { status: 'failed', reason, conclusion: 'failure', finished_at: now });
        this.#mootBoundRerequests(current, now);
      });
      // No canonical check is known; late-orphan cleanup still owns the nonce.
      return;
    }
    // A check attached during start was still blocking when the final guard failed.
    // Completing it as neutral would let the failed attempt satisfy branch protection.
    const attachedDuringStart = !row.check_run_id && current.check_run_id;
    const conclusion = reason === 'runner_lost' || attachedDuringStart ? 'failure' : this.#failureConclusion(row);
    if ((current.result_json || current.execution_exit_json) && ['github_timeout', 'mirror_timeout'].includes(reason)) {
      // An unavailable publisher does not erase its durable identity or rerun the reviewer.
      this.store.update(row.id, { reason, conclusion });
      try { await this.publisher.terminal(current, conclusion, reason); }
      catch { this.log({ event: 'publication_timeout_check_unavailable', review: row.id }); }
      return;
    }
    if (reason === 'runner_lost') {
      const retryAllowed = () => retry && current.attempt < 2 && current.base_ref === 'main'
        && this.mode !== 'off' && this.admission?.state?.mode !== 'off' && !this.pendingCancels.has(current.id);
      const now = this.now();
      const replacement = this.store.transaction(() => {
        this.store.update(current.id, { status: 'failed', reason: 'runner_lost_terminal_pending',
          conclusion, finished_at: now, due_at: now });
        if (current.base_ref === 'main' && this.#runnerLossRetry(current)) {
          // Retire already-bound requests in the same commit as exhaustion
          // so they cannot keep fencing approval of a later explicit review.
          this.#mootBoundRerequests(current, now);
        }
        // The queued replacement has no check identity. Its normal execution
        // fence must verify this exact PR/head before any GitHub check is created.
        return retryAllowed() ? this.store.enqueue({ pr: current.pr, head_sha: current.head_sha,
          base_ref: current.base_ref, due: now, reason, attempt: current.attempt + 1,
          ambiguousRereviews: current.ambiguous_rereviews, allowDraft: Boolean(current.allow_draft) }, now) : null;
      });
      const armed = replacement && this.mergeLaneEnabled && this.approval && this.store.armedApproval(current.pr);
      const admission = armed && !this.runnerLossDrain ? Promise.withResolvers() : null;
      this.#freshRunnerLosses.set(current.id, { pr: current.pr, ready: admission?.resolve });
      // A blocking completion is safe while armed. Wait only for admission if
      // idle; if busy, leave disarm and admission of the retry to the next tick.
      this.#startRunnerLossDrain();
      if (!replacement) return;
      if (admission) await admission.promise;
      if (this.#deferRunnerLossRevocation(replacement)) return;
      await this.disarm(current.pr);
      await this.#publishQueuedCheck(replacement);
      return;
    }
    this.store.update(row.id, { status: 'failed', reason, conclusion, finished_at: this.now() });
    await this.publisher.terminal(current, conclusion, reason);
    if (retry && row.attempt < 2) await this.enqueue({ pr: row.pr, head_sha: row.head_sha, due: this.now(),
      reason, attempt: row.attempt + 1, ambiguousRereviews: row.ambiguous_rereviews, allowDraft: Boolean(row.allow_draft) });
  }
  poll(row) {
    if (this.frozenCarrier(row.pr)) return Promise.resolve();
    if (this.polling.has(row.id)) return this.polling.get(row.id);
    const work = withGitHubPriority(this.reviewGitHubPriority(row), () => withoutRequestMetrics(() =>
      this.pollNow(this.store.review(row.id)).finally(() => this.polling.delete(row.id))));
    this.polling.set(row.id, work);
    return work;
  }
  async checkpoint(row, review) {
    if (!await this.publicationFence(row, review)) throw new Error('publication_cancelled');
  }
  async executionFence(row) {
    return Boolean(await this.#executionPr(row));
  }
  #latestPendingPush(number) {
    let push;
    for (const operation of this.pendingEnqueues) {
      if (operation.reason === 'synchronize' && operation.pr === number) push = operation;
    }
    return push;
  }
  async #readReviewPr(number) {
    // A push delivered during the GET may be newer than its response. Read
    // again before using that response, without trusting the delivery's SHA.
    const path = `/repos/${this.github.repo}/pulls/${number}`;
    let push, pr;
    do {
      push = this.#latestPendingPush(number);
      pr = await this.github.request('GET', path);
    } while (push !== this.#latestPendingPush(number));
    return pr;
  }
  async #executionPr(row, onReadFailure) {
    if (this.frozenCarrier(row.pr)) return false;
    const eligible = () => {
      const current = this.store.review(row.id);
      return this.mode !== 'off' && this.admission?.state?.mode !== 'off'
        && ['queued', 'running', 'publishing'].includes(current?.status) && !this.#armedRunnerLossRetry(current)
        && !this.pendingCancels.has(row.id) && !this.pendingCommentRereview(row);
    };
    if (!eligible()) return false;
    const read = this.#readReviewPr(row.pr);
    const pr = await (onReadFailure ? read.catch(onReadFailure) : read);
    if (!eligible()) return false;
    if (row.base_ref === 'main' && this.store.review(row.id)?.base_ref === 'main' && pr.base?.ref === 'main'
      && pr.state === 'open' && pr.head.sha === row.head_sha && (!pr.draft || this.#canRerunDraft(row))
      && pr.head.repo?.full_name === this.github.repo) return pr;
    const reason = pr.state !== 'open' ? 'closed' : 'superseded';
    this.pendingCancels.set(row.id, reason);
    this.serialize(() => {
      if (this.store.active(row.pr)?.id === row.id) return this.cancel(row.pr, reason);
    }).catch((error) => this.recordPollFailure(row, error))
      .finally(() => { if (this.pendingCancels.get(row.id) === reason) this.pendingCancels.delete(row.id); });
    return false;
  }
  async publicationFence(row, review) {
    if (this.frozenCarrier(row.pr)) return false;
    if (this.mode === 'off' || this.admission?.state?.mode === 'off'
      || !['queued', 'running', 'publishing'].includes(this.store.review(row.id).status)) return false;
    if (this.pendingCancels.has(row.id)) {
      await this.cancel(row.pr, this.pendingCancels.get(row.id));
      return false;
    }
    const pr = await this.#readReviewPr(row.pr);
    if (this.mode === 'off' || this.admission?.state?.mode === 'off'
      || !['queued', 'running', 'publishing'].includes(this.store.review(row.id).status)) return false;
    if (this.pendingCancels.has(row.id)) {
      await this.cancel(row.pr, this.pendingCancels.get(row.id));
      return false;
    }
    if (row.base_ref !== 'main' || pr.base?.ref !== 'main'
      || this.store.review(row.id).base_ref !== 'main'
      || pr.state !== 'open' || pr.head.sha !== row.head_sha || (pr.draft && !row.allow_draft)) {
      await this.cancel(row.pr, pr.state !== 'open' ? 'closed' : 'superseded');
      return false;
    }
    if (review && requiresCurrentPrContext(review) && prContextDigest(pr) !== review.pr_context_sha256) {
      throw new Error('pr_context_changed');
    }
    if (review?.carried_forward_from && !this.store.findingClosuresCurrent(review)) {
      throw new Error('review_policy_changed');
    }
    return true;
  }
  async pollNow(row) {
    if (row && this.frozenCarrier(row.pr)) return;
    if (!row || !['running', 'publishing'].includes(row.status) || this.starting.has(row.id)) return;
    if (row.status === 'publishing' && this.now() < this.github?.retryAt) return;
    if (row.result_json) {
      const review = JSON.parse(row.result_json);
      if (review.result && Array.isArray(review.findings)) {
        if (SHADOW_REVIEW && review.publication_failure?.cause?.code === 'queued_check_reconciliation_pending'
          && this.now() < review.publication_failure.cause.retryAt) return;
        if (!row.provider_refused && !await this.executionFence(row)) return;
        this.store.publicationIntent(row, review);
        this.refill().catch((error) => this.recordPollFailure(row, error, 'review_refill_failed'));
        await this.releaseRun(row);
        return this.serialize(() => this.publishNow(this.store.review(row.id), review));
      }
    }
    let exit = row.execution_exit_json ? JSON.parse(row.execution_exit_json) : null;
    if (!exit) {
      const response = await this.runner('GET', row.run_id);
      if (response.status === 404) return this.serialize(() => this.fail(row, 'runner_lost', true));
      if (!response.ok) throw new Error('Runner unavailable');
      exit = await response.json();
      if (exit.state !== 'exited') return;
      if (this.store.review(row.id)?.status !== 'running') return;
      row = this.store.executionExited(row, exit);
      // Free capacity before evidence, GitHub, verdict, or publication can block.
      this.refill().catch((error) => this.recordPollFailure(row, error, 'review_refill_failed'));
    }
    if (this.now() < this.github?.retryAt) return;
    let review;
    try { review = await this.mirror.result(row, exit); }
    catch (error) {
      if (['github_timeout', 'mirror_timeout'].includes(error.message) || error.retryAt) throw error;
      return this.serialize(() => this.fail(row, 'review_evidence_failed'));
    }
    if (review.result.reasons?.includes('provider_refused') && this.store.recordProviderRefusal(row, review)) {
      this.batchLane?.invalidateCandidates({ pr: row.pr, headSha: row.head_sha });
      return this.serialize(() => {
        const current = this.store.review(row.id);
        if (current.status !== 'publishing') return this.approvalGate?.revokeRefusedHead(row.head_sha);
        return this.publishNow(current, review);
      });
    }
    // Read-only fences during evidence preparation; publication waits for the queue.
    if (this.store.review(row.id)?.status !== 'publishing' || this.pendingCancels.has(row.id) || this.mode === 'off') return;
    await this.attachCi(row, review);
    if (!await this.executionFence(row)) return;
    if (review.result.pass && !review.findingsAssigned
      && review.findings.some((finding) => finding.status !== 'new' && !review.priorFindingIds.includes(finding.id))) {
      return this.serialize(() => this.fail(row, 'finding_identity_invalid'));
    }
    const pr = await this.#executionPr(row);
    if (!pr) return;
    if (requiresCurrentPrContext(review) && prContextDigest(pr) !== review.pr_context_sha256) {
      await this.releaseRun(row);
      return this.serialize(() => this.fail(row, 'pr_context_changed', true));
    }
    if (review.result.pass && row.reason === 'comment_rereview' && review.sameHeadRereview
      && !this.#unsatisfiedRerequest(row, this.store.latest(row.pr)?.rerequest_watermark)) {
      review.findings = review.findings.filter((finding) => {
        if (finding.status !== 'new' || !minorFinding(finding)) return true;
        review.suggestions.push({ file: finding.file, line: finding.line,
          text: `${finding.severity}: ${finding.title}\n\n${finding.scenario}` });
        return false;
      });
    }
    this.#applyFindingClosures(review);
    this.store.publicationIntent(row, review);
    // Full intent is durable independently of the serialized publisher backlog.
    await this.releaseRun(row);
    return this.serialize(() => this.publishNow(this.store.review(row.id), review));
  }
  async ciRuns(headSha, { requireComplete = false, informational = false, pr } = {}) {
    const options = informational ? { informational: true, headSha, pr } : {};
    const runs = await findCommitWorkflowRuns({ sha: headSha, repository: this.github.repo,
      workflowPath: '.github/workflows/ci.yml', event: 'pull_request', requireComplete,
      get: (path) => this.github.request('GET', `/repos/${this.github.repo}/${path}`, undefined, undefined, options),
      list: (path, key) => this.github.paginate(`/repos/${this.github.repo}/${path}`, key, undefined, options) });
    return runs.filter((run) => run.name === 'CI' && run.head_sha === headSha).sort((a, b) => b.id - a.id);
  }
  async displayCi(headSha) {
    const cached = this.ciDisplay.get(headSha);
    if (cached && (cached.pending || cached.expiresAt > this.now())) return cached.pending ?? cached.runs;
    const entry = { pending: this.ciRuns(headSha, { informational: true }), expiresAt: 0 };
    this.ciDisplay.set(headSha, entry);
    while (this.ciDisplay.size > 64) this.ciDisplay.delete(this.ciDisplay.keys().next().value);
    try {
      const runs = await entry.pending;
      entry.runs = runs;
      entry.pending = null;
      entry.expiresAt = this.now() + (runs.length && runs.every((run) => run.status === 'completed') ? 300000 : 30000);
      return runs;
    } catch (error) {
      if (this.ciDisplay.get(headSha) === entry) this.ciDisplay.delete(headSha);
      throw error;
    }
  }
  async latestCi(headSha, { display = false, informational = false, pr } = {}) {
    // Presentation/discovery may opt in; authority defaults remain unconditional.
    return (await (display ? this.displayCi(headSha) : this.ciRuns(headSha, { informational, pr }))).map((run) => ({ id: run.id, run_attempt: run.run_attempt ?? 1,
      status: run.status, conclusion: run.conclusion, html_url: run.html_url,
      completed_at: Date.parse(run.completed_at ?? run.updated_at) || 0 }))[0] ?? null;
  }
  async attachCi(row, review) {
    review.ci = await withGitHubPriority(this.reviewGitHubPriority(row), () => this.latestCi(row.head_sha, { display: true }));
  }
  hasPendingEnqueue(row, { discovering = false } = {}) {
    for (const operation of this.pendingEnqueues) {
      if (operation.deliveryId) {
        const target = this.store.get('SELECT pr FROM rerequests WHERE delivery_id=?', operation.deliveryId)?.pr;
        if (operation.head_sha === row.head_sha && (target == null || target === row.pr)) return true;
      } else if (operation.head_sha === row.head_sha || operation.pr === row.pr) return true;
    }
    if (this.pendingCommentRereview(row)) return true;
    const watermark = row.rerequest_watermark
      ?? this.store.review(row.review_id ?? row.id)?.rerequest_watermark ?? 0;
    const gated = Boolean(row.fast_ci_admission);
    return Boolean(this.store.get(`SELECT id FROM rerequests WHERE head_sha=?
      AND (id>? OR (?=1 AND parked=0))
      AND (pr IS NULL OR pr=?) AND satisfied_by_review_id IS NULL AND moot_at IS NULL
      AND (?=0 OR pr IS NOT NULL OR parked=0)`, row.head_sha, watermark, Number(gated), row.pr, Number(discovering)));
  }
  #parkUnattributedRerequest(request) {
    // Keep an authority fence for older results, but allow discovery and fresh
    // proof. An explicit command is addressed to a PR and can recover it.
    this.store.run('UPDATE rerequests SET pr=NULL,parked=1 WHERE id=? AND origin_verified=0', request.id);
    this.log({ event: 'rerequest_origin_unverified', rerequest: request.id, head_sha: request.head_sha });
    return false;
  }
  async queueRerequest(request, reason = 'rerequest_recovered') {
    if (this.frozenCarrier(request.pr, request.head_sha)) return false;
    if (request.satisfied_by_review_id !== null || request.moot_at !== null || request.parked) return false;
    this.store.run('UPDATE rerequests SET attempts=attempts+1,next_attempt_at=? WHERE id=?',
      this.now() + Math.min(600000, 60000 * 2 ** Math.min(request.attempts, 4)), request.id);
    let verified = Boolean(request.origin_verified);
    let number = verified || this.fastCiChecks.size === 0 ? request.pr : null;
    if (number === null) {
      const delivery = this.store.get('SELECT payload_json FROM deliveries WHERE id=?', request.delivery_id);
      // No source evidence: an older version may have pruned the delivery.
      // Never reassign such a request to the last surviving PR with this SHA.
      if (!delivery?.payload_json) return this.#parkUnattributedRerequest(request);
      const check = JSON.parse(delivery.payload_json).check_run;
      if (Number.isSafeInteger(check?.id) && check.id > 0) {
        // Old numeric adoption could have stored another PR's check ID. A
        // nonce created by this publisher establishes provenance for the row.
        number = this.store.get(`SELECT pr FROM reviews WHERE check_run_id=? AND head_sha=?
          AND check_external_id IS NOT NULL ORDER BY id DESC LIMIT 1`, check.id, request.head_sha)?.pr ?? null;
        if (number === null) {
          // Legacy compact deliveries dropped external_id. Read their originating
          // check rather than ever assigning it to another PR sharing the SHA.
          let source = check;
          if (check.external_id === undefined) {
            try { source = await this.github.request('GET', `/repos/${this.github.repo}/check-runs/${check.id}`); }
            catch (error) {
              if (error.github?.status !== 404) throw error;
              return this.#parkUnattributedRerequest(request);
            }
          }
          if (source?.id !== check.id || source.app?.id !== Number(this.github.appId)
              || source.name !== 'codex-review' || source.head_sha !== request.head_sha) return this.#parkUnattributedRerequest(request);
          const draft = /^draft:([1-9]\d*):([a-f0-9]{40})$/u.exec(source.external_id ?? '');
          const draftPr = Number(draft?.[1]);
          if (draft && Number.isSafeInteger(draftPr) && draft[2] === request.head_sha) number = draftPr;
          else if (typeof source.external_id === 'string') {
            // Only a persisted nonce matches here, never a reusable publication ID.
            number = this.store.get(`SELECT pr FROM reviews WHERE check_external_id=? AND head_sha=?
              AND (check_run_id IS NULL OR check_run_id=?)`, source.external_id, request.head_sha, check.id)?.pr ?? null;
          }
          if (number === null) return this.#parkUnattributedRerequest(request);
        }
        verified = true;
      }
    }
    if (number === null) {
      if (this.fastCiChecks.size > 0) return this.#parkUnattributedRerequest(request);
      const linked = await this.github.paginate(`/repos/${this.github.repo}/commits/${request.head_sha}/pulls`);
      const matching = linked.filter((pr) => pr.state === 'open' && pr.head.sha === request.head_sha
        && pr.head.repo?.full_name === this.github.repo && pr.base?.ref === 'main');
      if (matching.length !== 1) {
        if (linked.length && linked.every((pr) => pr.base?.ref !== 'main' || pr.state !== 'open' || pr.head.sha !== request.head_sha)) {
          this.store.run('UPDATE rerequests SET moot_at=? WHERE id=?', this.now(), request.id);
        }
        return false;
      }
      number = matching[0].number;
    }
    if (this.frozenCarrier(number)) return false;
    const pr = await this.github.request('GET', `/repos/${this.github.repo}/pulls/${number}`);
    if (pr.base?.ref !== 'main' || pr.state !== 'open' || pr.head.sha !== request.head_sha || pr.head.repo?.full_name !== this.github.repo) {
      this.store.run('UPDATE rerequests SET moot_at=? WHERE id=?', this.now(), request.id);
      return false;
    }
    request = this.store.bindRerequest(request.id, number, { verified });
    if (request.satisfied_by_review_id !== null || request.parked) return false;
    if (this.#sameHeadRetryExhausted(number, request.head_sha)) {
      const now = this.now();
      this.store.run('UPDATE rerequests SET moot_at=? WHERE id=?', now, request.id);
      this.store.processedDelivery(request.delivery_id, now);
      return false;
    }
    const active = this.store.active(number);
    // An automatic row queued after delivery intake can have the watermark
    // without having granted the explicit fast CI bypass.
    if (active?.head_sha === request.head_sha && active.allow_draft && !active.fast_ci_admission
      && !this.#requiresFastCi(active) && active.rerequest_watermark >= request.id) return false;
    const queued = await this.enqueue({ pr: number, head_sha: request.head_sha, base_ref: pr.base.ref, due: this.now(), reason, allowDraft: true });
    if (!queued) return false;
    this.store.processedDelivery(request.delivery_id, this.now());
    if (this.reconcileCounts) this.reconcileCounts.recovered++;
    this.log({ event: 'rerequest_queued', pr: number, rerequest: request.id });
    return true;
  }
  async reconcileRerequests() {
    for (const request of this.store.all(`SELECT * FROM rerequests WHERE satisfied_by_review_id IS NULL
      AND moot_at IS NULL AND parked=0 AND next_attempt_at<=? ORDER BY id`, this.now())) {
      try { await withRequestPhase('rerequests', request.pr, () => this.queueRerequest(request)); }
      catch {
        if (this.reconcileCounts) this.reconcileCounts.failed++;
        this.log({ event: 'rerequest_retry_failed', pr: request.pr, rerequest: request.id });
      }
    }
  }
  reviewRouteMatches(review) {
    return matchesReviewRoute(review, this.mirror?.reviewModel, this.mirror?.reviewThinking, this.mirror?.reviewRound1Thinking);
  }
  approvalCheckpoint(row) {
    if (this.frozenCarrier(row.pr)) throw new Error('publication_cancelled');
    const persisted = this.store.review(row.id);
    const review = persisted?.result_json && JSON.parse(persisted.result_json);
    if (!review || !this.reviewRouteMatches(review) || !this.store.findingClosuresCurrent(review)) {
      throw new Error('publication_cancelled');
    }
    if (row.base_ref !== 'main' || persisted.base_ref !== 'main'
      || this.mode !== 'approve' || this.pendingCancels.has(row.id) || this.hasPendingEnqueue(persisted)
      || persisted.status !== 'completed' || this.store.active(row.pr)
      || this.store.latest(row.pr)?.id !== row.id
      || row.id <= this.store.latestRefusal(row.pr, row.head_sha)) throw new Error('publication_cancelled');
  }
  async approveCompleted(row, review) {
    if (this.mode !== 'approve' || review.verdict?.decision !== 'approve') return;
    if (this.frozenCarrier(row.pr)) return;
    // Older evidence could claim approval while silently downgrading an open
    // blocker. Don't create fresh approval authority from it during migration.
    if (!this.mergeLaneEnabled && this.revision !== null && row.bot_revision !== this.revision
      && this.store.findings(row.pr, true).length) return;
    if (!this.reviewRouteMatches(review)) {
      if (this.store.review(row.id)?.status === 'completed' && this.store.latest(row.pr)?.id === row.id
        && !this.store.active(row.pr)) {
        await this.enqueue({ pr: row.pr, head_sha: row.head_sha, base_ref: row.base_ref, due: this.now(), reason: 'reconcile' });
      }
      return;
    }
    if (this.shepherd && this.revision !== null && row.bot_revision !== this.revision
      && !['approved', 'merged_direct'].includes(this.store.approvalForReview(row.id)?.outcome)) return;
    if (review.publication_id !== row.id) throw new Error('Invalid approval publication identity');
    row = { ...row, publication_id: review.publication_id };
    this.approvalCheckpoint(row);
    const alreadyApproved = ['approved', 'merged_direct'].includes(this.store.approvalForReview(row.id)?.outcome);
    const receipt = await this.approval.run(row, review, async () => this.approvalCheckpoint(row));
    if (requiresCurrentPrContext(review) && (!receipt || alreadyApproved
      || ['approved', 'failed:pr_context_changed'].includes(receipt.outcome))) {
      const pr = await this.github.request('GET', `/repos/${this.github.repo}/pulls/${row.pr}`);
      if (pr.state === 'open' && pr.base?.ref === 'main' && pr.head.sha === row.head_sha
        && (!pr.draft || row.allow_draft) && prContextDigest(pr) !== review.pr_context_sha256) {
        this.approvalCheckpoint(row);
        await this.enqueue({ pr: row.pr, head_sha: row.head_sha, base_ref: row.base_ref, due: this.now(),
          reason: 'pr_context_changed', allowDraft: Boolean(row.allow_draft) });
        return;
      }
    }
    if (!receipt) return;
    review.approval = { ...receipt, branch_update: this.mergeLaneEnabled
      ? this.store.failedUpdate(row.pr, row.head_sha)?.outcome ?? null : null };
    this.store.update(row.id, { result_json: JSON.stringify(review) });
    if (this.approvalGate && !alreadyApproved && receipt.outcome === 'approved') {
      // Reuse the review-submitted path: the receipt triggers fresh reads,
      // but only live exact-head approval and hold checks can turn the gate green.
      try {
        await this.approvalGate.delivery('pull_request_review', {
          action: 'submitted', repository: { full_name: this.github.repo },
          pull_request: { number: row.pr, head: { sha: row.head_sha } },
        });
      } catch (error) {
        // A missing check update must not replay publication or suppress evidence.
        // Signed review deliveries and the periodic gate sweep can still recover it.
        this.recordPollFailure(row, error, 'app_approval_refresh_failed');
      }
    }
    // A completed review/approval is lane work, not a request to wait behind
    // informational status updates and an unrelated full-repository sweep.
    if (this.mergeLaneEnabled && !alreadyApproved && receipt.outcome === 'approved' && this.shepherd) {
      try {
        const unresolved = await this.reconcileArmed();
        if (unresolved.size === 0) {
          const open = this.store.activeMergeBatch() ? []
            : await withGitHubPriority('review', () => this.github.paginate(`/repos/${this.github.repo}/pulls?state=open`));
          await this.advanceMergeLane(open);
        }
      } catch (error) {
        // The lane owns its durable failure/uncertain-write journal. Do not
        // misclassify a merge failure as a failed review publication.
        this.log({ event: 'merge_lane_reconcile_failed',
          cause: sanitize(error.message, { secrets: this.publisher?.secrets ?? [], limit: 1000 }) });
        this.reconcileSoon(error.code === 'github_budget_deferred' ? Math.max(1000, error.retryAt - this.now()) : 0);
      }
    }
    await this.publisher.updateEvidence(row, review);
    return receipt;
  }
  publishNow(row, review) {
    if (this.frozenCarrier(row.pr)) return Promise.resolve();
    return withGitHubPriority(this.reviewGitHubPriority(row), async () => {
      let completed;
      try { completed = await this.#publishNow(row, review); }
      catch (error) {
        if (!['pr_context_changed', 'review_policy_changed'].includes(error.message)) throw error;
        return this.fail(row, error.message, true);
      }
      if (!completed) return;
      this.dirtySweep({ pr: row.pr, headSha: row.head_sha });
      this.releasedRuns.delete(row.run_id);
      // Only completed-row reconciliation retries approval and evidence. A
      // tail error must never reenter publication or review-start recovery.
      try { await this.approveCompleted(completed, review); }
      catch (error) {
        if (this.deferBudget(error, row.pr, 'approval')) return;
        if (error.message !== 'publication_cancelled') this.recordPollFailure(completed, error, 'approval_reconcile_pending');
      }
      this.reconcileSoon(0);
      if (review.verdict?.decision === 'ambiguous' && !review.verdict.reason && row.ambiguous_rereviews < 1) {
        await this.enqueue({ pr: row.pr, head_sha: row.head_sha, due: this.now(), reason: 'ambiguous_rereview',
          attempt: 1, ambiguousRereviews: row.ambiguous_rereviews + 1, allowDraft: Boolean(row.allow_draft) });
      }
      if (this.shepherd) this.statusDue.add(row.pr);
    });
  }
  async #publishNow(row, review) {
    if (row.provider_refused) {
      await this.approvalGate?.revokeRefusedHead(row.head_sha);
      await this.releaseRun(row);
    }
    const guard = () => this.checkpoint(row, review);
    await guard();
    if (!row.check_run_id) row = await this.publisher.queued(row, guard);
    await guard();
    if (review.carry?.kind === 'deferral_settlement') return this.fail(row, 'review_policy_changed', true);
    if (review.result.pass && this.revision !== null && row.bot_revision !== this.revision) {
      // Old pending results may omit or relabel restored blockers without a policy proposal.
      const priorBlockers = new Set((review.priorFindings ?? [])
        .filter((finding) => finding.severity === 'blocking').map(({ id }) => id));
      const proposals = new Set(review.result.policyReclassifiedIds);
      const covered = new Set(review.findings.filter(({ id, severity }) => priorBlockers.has(id)
        && (severity === 'blocking' || proposals.has(id))).map(({ id }) => id));
      if (this.store.findings(row.pr, true).some(({ id }) => !covered.has(id))) {
        return this.fail(row, 'review_policy_changed', true);
      }
    }
    if (review.result.pass) {
      if (review.carried_forward_from && !review.carry.verdict_rescored) {
        review.verdict = await this.verdict.carry(review);
        review.carry.verdict_rescored = true;
      } else if (!review.verdict) review.verdict = await this.verdict.evaluate(review);
      if (review.verdict?.reason === 'verdict_unavailable') review.result.reasons = ['verdict_unavailable'];
    }
    await guard();
    this.store.recordVerdict(row, review);
    const conclusion = await this.publisher.completed(row, review, review.diff, guard);
    await guard();
    if (this.pendingCancels.has(row.id)) {
      await this.cancel(row.pr, this.pendingCancels.get(row.id));
      return;
    }
    review.publication_state = 'completed';
    delete review.diff;
    delete review.publication_failure;
    if (['running', 'publishing'].includes(this.store.review(row.id).status)) {
      this.store.completePublication(row, review, conclusion, this.now());
      return this.store.review(row.id);
    }
  }
  async reconcileArmed() {
    const unresolved = new Set();
    if (!this.mergeLaneEnabled || !this.approval) return unresolved;
    // Clean cutover: no open PR keeps a legacy bot-owned auto-merge request.
    // Human requests remain human-owned; strict main checks still govern them.
    for (const { pr: number } of this.store.all('SELECT DISTINCT pr FROM approvals WHERE armed=1')) {
      // Off mode will not dispatch the check or its retry. Revocation must
      // still run, regardless of either review deadline.
      if (this.mode !== 'off'
        && (this.#runnerLossAdmissionPending(number) || this.#deferRunnerLossRevocation(this.store.active(number)))) {
        unresolved.add(number);
        continue;
      }
      try { await withRequestPhase('disarm', number, () => this.disarm(number)); }
      catch {
        unresolved.add(number);
        if (this.reconcileCounts) this.reconcileCounts.failed++;
        this.log({ event: 'approval_disarm_retry_pending', pr: number });
      }
    }
    return unresolved;
  }
  startOrphanSweep() {
    if (!this.orphanSweepDue || this.orphanSweep) return;
    this.orphanSweepDue = false;
    const work = this.reconcileOrphanedChecks().finally(() => { this.orphanSweep = null; });
    this.orphanSweep = work;
    return work;
  }
  async reconcileOrphanedChecks() {
    // A timed-out POST can become visible after terminal cleanup's adoption
    // read. Use the durable nonce even when the PR is closed or moved on.
    for (const row of this.store.all(`SELECT * FROM reviews
      WHERE status IN ('cancelled','failed','completed') AND check_cleanup_at<=?
      AND (check_run_id IS NOT NULL OR json_extract(result_json,'$.cancellation_terminal_pending') IS NULL)
      ORDER BY check_cleanup_at,id`, this.now())) {
      const allowed = () => this.mode !== 'off' && this.admission?.state?.mode !== 'off' && !this.frozenCarrier(row.pr);
      if (!allowed()) continue;
      try {
        await withGitHubPriority('presentation', () => this.publisher.settleOrphanedChecks(row, allowed));
      } catch (error) {
        if (error.message === 'publication_cancelled') continue;
        if (error.message === 'github_cached_token_unavailable') break;
        if (error.code === 'github_budget_deferred') {
          this.reconcileSoon(Math.max(1000, error.retryAt - this.now()));
          break;
        }
        this.log({ event: 'orphaned_check_cleanup_failed', review: row.id, cause: safeErrorCause(error) });
      }
    }
  }
  async reconcile() {
    if (this.mode === 'off') return;
    return withReconcileMetrics(this.log, async () => {
      this.disarmSweep = new Map();
      this.reconcileCounts = { skipped: 0, failed: 0, recovered: 0, deferred: 0 };
      this.reconcileSoonAt = null;
      try {
        await this.reconcileNow();
      } catch (error) {
        if (!this.deferBudget(error, null, 'sweep')) {
          this.reconcileCounts.failed++;
          this.log({ event: 'reconcile_sweep_failed' });
        }
      } finally {
        // The pump uses durable terminal attempts, not the open-PR discovery result.
        this.orphanSweepDue = true;
        this.lastReconcileAt = this.now();
        this.lastLaneReconcileAt = this.now();
        this.lastReconcileCounts = this.reconcileCounts;
        this.log({ event: 'reconcile_completed', ...this.reconcileCounts });
        this.reconcileCounts = null;
        this.disarmSweep = null;
      }
    });
  }
  async reconcileNow() {
    await withRequestPhase('rerequests', null, () => this.reconcileRerequests());
    const unresolved = await withRequestPhase('disarm', null, () => this.reconcileArmed());
    await withRequestPhase('deliveries', null, () => this.retryReceivedNow());
    // Durable lane progress must not wait behind an unrelated informational scan.
    const hadActiveLane = this.mergeLaneEnabled && Boolean(this.store.activeMergeBatch() || this.store.pendingBatchPublications().length);
    if (hadActiveLane && unresolved.size === 0) await withRequestPhase('lane', null, () => this.advanceMergeLane([]));
    const open = await withRequestPhase('openPRs', null, () => withGitHubPriority(
      this.shepherd && this.approval && this.mode === 'approve' ? 'merge' : 'review',
      () => this.github.paginate(`/repos/${this.github.repo}/pulls?state=open`)));
    const openNumbers = new Set(open.map((pr) => pr.number));
    for (const number of this.sweepSeen.keys()) if (!openNumbers.has(number)) this.sweepSeen.delete(number);
    this.lastReconcileOkAt = this.now();
    const candidates = [];
    for (const pr of open) {
      try {
        if (this.frozenCarrier(pr.number)) continue;
        if (unresolved.has(pr.number)) continue;
        if (pr.head.repo?.full_name !== this.github.repo || pr.base?.ref !== 'main' || pr.draft) continue;
        const active = this.store.active(pr.number);
        if (active?.base_ref === 'main' && active.head_sha === pr.head.sha && !this.pendingCancels.has(active.id)) continue;
        // Ignore updated_at: our status comments change it without changing PR semantics.
        const key = JSON.stringify([pr.head.sha, pr.base.sha, pr.base.ref, pr.head.repo?.full_name,
          pr.draft, pr.title, pr.body, pr.user?.id, pr.auto_merge, this.mode, this.revision,
          (pr.labels ?? []).map((label) => typeof label === 'string' ? label : label.name).sort()]);
        let seen = this.sweepSeen.get(pr.number);
        // Thirty-minute missed-event safety net; this hint is never write authority.
        if (!seen?.dirty && seen?.key === key && seen.identity === this.presentationIdentity(pr)
          && this.now() - seen.at < 1800000) continue;
        if (!seen) {
          seen = { headSha: pr.head.sha, dirty: true };
          this.sweepSeen.set(pr.number, seen);
        }
        candidates.push({ pr, key, seen });
      } catch (error) {
        this.reconcileCounts.failed++;
        this.log({ event: 'reconcile_pr_failed', pr: pr.number, step: 'candidate',
          cause: sanitize(error.message, { secrets: this.publisher?.secrets ?? [], limit: 1000 }) });
      }
    }
    for await (const { item: { pr, key, seen }, value, error } of this.preparePresentations(candidates)) {
      try {
        if (error) throw error;
        if (!value || value.skipped || this.mode === 'off' || this.now() < this.github?.retryAt
          || this.pendingRestart(pr.number, pr.head.sha)) continue;
        if (this.presentationPending(pr)) { this.skipPreparedReview(pr); continue; }
        if (value.identity !== this.presentationIdentity(pr)) continue;
        const failures = this.reconcileCounts?.failed;
        const skipped = this.reconcileCounts?.skipped;
        const deferred = this.reconcileCounts?.deferred;
        // Reuse the pure inspection, but never use its prefetched head/base as
        // write authority. The compare is presentation-only; all native fences
        // retain their own unconditional inspections.
        let inspection = value.inspection ?? null;
        if (inspection) {
          const fresh = await withRequestPhase('inspect', pr.number, () =>
            this.github.request('GET', `/repos/${this.github.repo}/pulls/${pr.number}`));
          if (fresh.head?.sha !== pr.head.sha || fresh.base?.sha !== inspection.pr.base?.sha
            || fresh.base?.ref !== 'main' || fresh.head?.repo?.full_name !== this.github.repo
            || fresh.state !== 'open' || fresh.draft) continue;
          inspection = { ...inspection, pr: fresh,
            conflicting: fresh.mergeable === false ? true : fresh.mergeable === true ? false : null };
        }
        if (this.presentationPending(pr)) { this.skipPreparedReview(pr); continue; }
        if (value.identity !== this.presentationIdentity(pr) || this.pendingRestart(pr.number, pr.head.sha)) continue;
        const shepherded = await withRequestPhase('inspect', pr.number, () =>
          this.shepherdBefore(pr.number, inspection, value.inspectionError));
        if (shepherded?.update !== 'accepted') await withRequestPhase('review', pr.number, () => this.reconcileReview(inspection?.pr ?? pr));
        if (!this.pendingRestart(pr.number, pr.head.sha)) {
          await withRequestPhase('status', pr.number, () => this.shepherdAfter(shepherded, value));
        }
        const latest = this.store.latest(pr.number, pr.head.sha);
        const approvalRetry = latest?.result_json && JSON.parse(latest.result_json).approval?.arm_error;
        if (failures === this.reconcileCounts?.failed && skipped === this.reconcileCounts?.skipped
          && deferred === this.reconcileCounts?.deferred
          && !approvalRetry && this.sweepSeen.get(pr.number) === seen
          && shepherded?.inspection?.conflicting !== null) {
          this.sweepSeen.set(pr.number, { key, headSha: pr.head.sha,
            identity: this.presentationIdentity(pr), at: this.now() });
        }
      } catch (error) {
        if (this.deferBudget(error, pr.number, 'preparation')) continue;
        this.reconcileCounts.failed++;
        this.log({ event: 'reconcile_pr_failed', pr: pr.number, step: 'preparation',
          cause: sanitize(error.message, { secrets: this.publisher?.secrets ?? [], limit: 1000 }) });
      }
    }
    if (!this.mergeLaneEnabled) return;
    // Scheduling hints only; the lane still re-reads every native safety fence.
    this.laneCandidates = open.filter((pr) => {
      if (pr.state !== 'open' || pr.draft || pr.base?.ref !== 'main'
        || pr.head?.repo?.full_name !== this.github.repo || !mergeGate(pr).pass) return false;
      const row = this.store.latest(pr.number, pr.head.sha);
      return row?.status === 'completed' && this.store.approvalForReview(row.id)?.outcome === 'approved';
    });
    if (!hadActiveLane && unresolved.size === 0) await withRequestPhase('lane', null, () => this.advanceMergeLane(open));
  }
  deferBudget(error, pr, step) {
    if (error?.code !== 'github_budget_deferred') return false;
    this.reconcileSoon(Math.max(1000, error.retryAt - this.now()));
    if (this.reconcileCounts) this.reconcileCounts.deferred = (this.reconcileCounts.deferred ?? 0) + 1;
    this.dirtySweep({ pr });
    this.log({ event: 'reconcile_pr_deferred', status: 'DEFERRED', pr, step,
      reason: sanitize(error.reason ?? error.code, { limit: 100 }),
      priority: error.priority, retryAt: error.retryAt });
    return true;
  }
  async *preparePresentations(candidates) {
    this.presentationPreparations++;
    try {
      yield* prepareInOrder(candidates, ({ pr }) => this.preparePresentation(pr),
        () => this.mode !== 'off' && !(this.now() < this.github?.retryAt));
    } finally {
      // The iterator drains its workers before candidate discovery may begin.
      this.presentationPreparations--;
    }
  }
  skipPreparedReview(pr) {
    if (this.reconcileCounts) this.reconcileCounts.skipped++;
    this.log({ event: 'reconcile_pr_skipped', pr: pr.number, step: 'preparation' });
  }
  presentationPending(pr) {
    const stored = this.store.latest(pr.number, pr.head.sha);
    const row = stored ?? { id: null, pr: pr.number, head_sha: pr.head.sha };
    return this.hasPendingEnqueue(row, { discovering: !stored }) || this.pendingCancels.has(row.id);
  }
  presentationIdentity(pr) {
    const row = this.store.latest(pr.number, pr.head.sha);
    const pending = this.presentationPending(pr);
    return JSON.stringify([row, row && this.store.approvalForReview(row.id), this.store.active(pr.number),
      this.mergeLaneEnabled ? this.store.nativeCiFailure(pr.number, pr.head.sha) : null,
      this.store.exhaustedFailure(pr.number, pr.head.sha), pending]);
  }
  async preparePresentation(pr) {
    const identity = this.presentationIdentity(pr);
    if (!this.shepherd) return { identity };
    return withGitHubPriority('presentation', () => withRequestPhase('inspect', pr.number, async () => {
      const options = { informational: true, headSha: pr.head.sha, pr: pr.number };
      let inspection;
      try {
        inspection = await this.shepherd.inspect(pr.number, options);
        if (inspection.pr.head.sha !== pr.head.sha) return { skipped: true };
      } catch (inspectionError) {
        if (inspectionError.code === 'github_budget_deferred') {
          this.reconcileSoon(Math.max(1000, inspectionError.retryAt - this.now()));
        }
        return { identity, inspectionError };
      }
      try {
        const humans = [...effectiveHumanReviews(await this.github.paginate(
          `/repos/${this.github.repo}/pulls/${pr.number}/reviews`, undefined, undefined, options)).values()];
        const ci = await this.latestCi(pr.head.sha, { display: true });
        return { identity, inspection, humans, ci };
      } catch (presentationError) {
        if (presentationError.code === 'github_budget_deferred') {
          this.reconcileSoon(Math.max(1000, presentationError.retryAt - this.now()));
        }
        // These reads formerly ran after review reconciliation. Preserve that
        // liveness: a status outage must not suppress enqueue/approval recovery.
        return { identity, inspection, presentationError };
      }
    }));
  }
  presentationGuard(pr, batch = null) {
    const identity = this.presentationIdentity(pr);
    const refuse = (cause) => {
      throw Object.assign(new Error('publication_cancelled'), { presentationCause: cause });
    };
    const mergedMember = () => {
      const current = batch && this.batchLane.current(batch);
      const member = current?.members.find((item) => item.pr === pr.number);
      const proof = current?.member_proofs?.[pr.number];
      return current?.state === 'publishing' && Boolean(current.deploy_proof)
        && member?.pull_request_id === pr.node_id && proof?.native_merged === true
        && proof.observed_head === pr.head.sha;
    };
    const checkpoint = () => {
      if (this.mode === 'off') refuse('mode_off');
      if (this.admission?.state?.mode === 'off') refuse('admission_off');
      if (this.presentationPending(pr)) refuse('presentation_pending');
      if (this.pendingRestart(pr.number, pr.head.sha)) refuse('restart_terminal_pending');
      if (identity !== this.presentationIdentity(pr)) refuse('presentation_identity_changed');
    };
    return async (phase) => {
      checkpoint();
      if (phase === 'before_send') {
        const fresh = await this.github.request('GET', `/repos/${this.github.repo}/pulls/${pr.number}`);
        checkpoint();
        // A journaled post-merge receipt expects the source to be merged. Ordinary
        // presentation still requires an open PR, including a closed unmerged one.
        if (fresh.state !== 'open' && !(fresh.merged === true && mergedMember())) refuse('source_not_open');
        if (fresh.draft) refuse('source_draft');
        if (fresh.head?.sha !== pr.head.sha) refuse('source_head_changed');
        if (fresh.base?.ref !== pr.base?.ref) refuse('source_base_ref_changed');
        if (fresh.base?.sha !== pr.base?.sha) refuse('source_base_sha_changed');
        if (fresh.head?.repo?.full_name !== this.github.repo) refuse('source_repository_changed');
      }
    };
  }
  async reconcileReview(pr) {
    if (this.frozenCarrier(pr.number)) return;
    let step = 'recovery';
    try {
      if (this.pendingRestart(pr.number, pr.head.sha, { runnerLoss: true })) return;
      const active = this.store.active(pr.number);
      if (active?.base_ref === 'main' && active.head_sha === pr.head.sha) return;
      if (active) await this.cancel(pr.number, 'superseded');
      step = 'inspection';
      const stored = this.store.get(`SELECT * FROM reviews WHERE pr=? AND head_sha=? AND base_ref='main'
        AND (status='completed' OR (status='failed' AND attempt>=2)) ORDER BY id DESC LIMIT 1`, pr.number, pr.head.sha);
      const review = stored?.status === 'completed' && stored.result_json ? JSON.parse(stored.result_json) : null;
      if (!stored || (review && !this.store.findingClosuresCurrent(review))) {
        step = 'enqueue';
        await this.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: pr.base.ref, due: this.now(), reason: 'reconcile' });
      } else if (review) {
        step = 'upgrade_rereview';
        if (!this.mergeLaneEnabled && await this.upgradeRereview(pr, true)) return;
        step = 'approval';
        await this.approveCompleted(stored, review);
      }
    } catch (error) {
      if (this.deferBudget(error, pr.number, step)) return;
      const skipped = error.message === 'publication_cancelled';
      this.reconcileCounts[skipped ? 'skipped' : 'failed']++;
      this.log({ event: skipped ? 'reconcile_pr_skipped' : 'reconcile_pr_failed', pr: pr.number, step });
    }
  }
  async shepherdBefore(number, prepared, inspectionError) {
    if (!this.shepherd) return null;
    try {
      // Preserve the original failure boundary without retrying a failed prefetch.
      if (inspectionError) throw inspectionError;
      const inspection = prepared ?? await this.shepherd.inspect(number);
      if (inspection.pr.state !== 'open' || inspection.pr.draft || inspection.pr.base?.ref !== 'main'
        || inspection.pr.head.repo?.full_name !== this.github.repo) return null;
      if (inspection.conflicting === null) {
        this.reconcileSoon(60000);
        return { inspection, update: null };
      }
      // Behind-only updates belong exclusively to the persisted merge lane.
      // Conflicts remain visible for their author; the bot cannot resolve them.
      const update = botMayUpdateBranch(inspection.pr)
        ? this.store.failedUpdate(number, inspection.pr.head.sha)?.outcome ?? null : null;
      await this.shepherd.syncLabel({ pr: inspection.pr,
        needsUpdate: inspection.conflicting || Boolean(update?.startsWith('failed:')), guard: this.presentationGuard(inspection.pr) });
      return { inspection, update };
    } catch (error) {
      if (this.deferBudget(error, number, 'before')) return null;
      const skipped = error.message === 'publication_cancelled';
      this.reconcileCounts[skipped ? 'skipped' : 'failed']++;
      this.log({ event: skipped ? 'shepherd_skipped' : 'shepherd_failed', pr: number, step: 'before' });
      return null;
    }
  }
  reviewApproved(pr, humans) {
    return humans.some((r) => r.state === 'APPROVED' && r.user.id !== pr.user?.id
      && HUMAN_APPROVERS.some((user) => user.id === r.user.id && user.login === r.user.login));
  }
  async sourceAuthorization({ pr, conflicting, behindBy }, options = {}) {
    if (pr.state !== 'open' || pr.draft || pr.base?.ref !== 'main'
      || pr.head?.repo?.full_name !== this.github.repo || conflicting === true
      || !mergeGate(pr).pass) return { state: 'blocked' };
    if (conflicting === null) return { state: 'wait', reason: 'mergeability_unknown' };
    if (this.store.active(pr.number)) return { state: 'wait', reason: 'review_active' };
    if (this.store.nativeCiFailure(pr.number, pr.head.sha)) return { state: 'blocked' };
    const row = this.store.latest(pr.number, pr.head.sha);
    const failed = this.store.exhaustedFailure(pr.number, pr.head.sha);
    if (failed && (!row || failed.id > row.id)) return { state: 'blocked' };
    if (!row || row.status !== 'completed' || !row.result_json) return { state: 'wait', reason: 'review_pending' };
    const review = JSON.parse(row.result_json);
    if (!review.result?.pass || review.verdict?.reason || review.verdict?.decision !== 'approve') return { state: 'blocked' };
    if (requiresCurrentPrContext(review) && prContextDigest(pr) !== review.pr_context_sha256) {
      return { state: 'blocked', reason: 'pr_context_changed' };
    }
    try { this.approvalCheckpoint(row); } catch { return { state: 'wait', reason: 'approval_checkpoint' }; }
    const humans = [...effectiveHumanReviews(await this.github.paginate(`/repos/${this.github.repo}/pulls/${pr.number}/reviews`, undefined, undefined, options)).values()];
    if (humans.some((human) => human.state === 'CHANGES_REQUESTED')) return { state: 'blocked' };
    const receipt = this.store.approvalForReview(row.id);
    if (!receipt?.github_review_id || receipt.outcome !== 'approved' || receipt.armed
      || !this.store.nativeApprovalSurvivesRefusal(row.pr, row.head_sha, receipt.github_review_id)) {
      return { state: 'wait', reason: 'approval_receipt_pending' };
    }
    return { state: 'authorized', row, review, carrierOnly: behindBy > 0 && !botMayUpdateBranch(pr) };
  }
  async readinessCi(inspection, options = {}) {
    const authorization = await this.sourceAuthorization(inspection, options);
    if (authorization.state !== 'authorized') return authorization;
    const ci = await this.latestCi(inspection.pr.head.sha, options);
    try { this.approvalCheckpoint(authorization.row); } catch { return { state: 'wait', reason: 'approval_checkpoint' }; }
    if (this.store.nativeCiFailure(inspection.pr.number, inspection.pr.head.sha)) return { state: 'blocked' };
    return { ...authorization, ci };
  }
  async prepareReadiness(inspection, options = {}) {
    const readiness = await this.readinessCi(inspection, options);
    if (readiness.state !== 'authorized') return readiness;
    const native = await this.nativeCi.preparation(readiness.ci);
    try { this.approvalCheckpoint(readiness.row); } catch { return { state: 'wait', reason: 'approval_checkpoint' }; }
    if (this.store.nativeCiFailure(inspection.pr.number, inspection.pr.head.sha)) return { state: 'blocked' };
    if (native === 'wait') return { ...readiness, state: 'wait', native, reason: 'ci_pending' };
    return { ...readiness, state: ['native', 'deferred'].includes(native) ? 'prepared' : 'blocked', native };
  }
  async mergeReadiness(inspection) {
    const readiness = await this.readinessCi(inspection);
    if (readiness.state !== 'authorized') return readiness;
    if (readiness.carrierOnly) return { state: 'blocked' };
    if (!readiness.ci || readiness.ci.status !== 'completed') return { state: 'wait', reason: 'ci_pending' };
    return { ...readiness, state: readiness.ci.conclusion === 'success' ? 'ready' : 'blocked' };
  }
  async advanceMergeLane(open) {
    if (this.mergeLaneEnabled) return this.batchLane.advance(open);
  }
  async reconcileLane() {
    if (!this.mergeLaneEnabled || !this.shepherd || !this.approval || this.mode !== 'approve') return;
    const batch = this.store.activeMergeBatch();
    // Journal recovery/publication is real lane work, not a scan of unrelated PRs.
    if (batch && (batch.mutation || !batch.target_pr || ['closing', 'publishing'].includes(batch.state))) {
      await this.advanceMergeLane([]);
      return;
    }
    // Bound the safety net to one candidate per pass even with ten approved PRs.
    // Events wake normal reconciliation; unchanged presentations rescan after 30 min.
    const candidate = batch
      ? { number: batch.target_pr, head: { sha: batch.head_sha } }
      : this.laneCandidates[this.laneCursor++ % this.laneCandidates.length];
    if (!candidate) return;
    // The bounded unconditional probe is also a lost-webhook recovery owner.
    // Its observation must not be hidden by a cached negative on the next sweep.
    if (!batch) this.batchLane.invalidateCandidates({ pr: candidate.number });
    const { inspection, ready } = await withGitHubPriority('merge', async () => {
      const inspection = await this.shepherd.inspect(candidate.number);
      const ready = batch ? await this.mergeReadiness(inspection) : await this.prepareReadiness(inspection);
      return { inspection, ready };
    });
    if (ready.state === (batch ? 'ready' : 'prepared') || (batch && ready.state === 'blocked')
      || inspection.pr.state !== 'open' || inspection.pr.head.sha !== candidate.head.sha) {
      this.reconcileSoon(0);
    }
  }
  async shepherdAfter(s, presentation) {
    if (!s) return;
    let operation = 'upgrade_rereview';
    try {
      if (s.update !== 'accepted') await this.upgradeRereview(s.inspection.pr);
      operation = 'presentation';
      if (presentation?.presentationError) throw presentation.presentationError;
      operation = 'publish_status';
      if (s.inspection.conflicting !== null) await this.publishStatus(s.inspection, s.update, undefined, presentation);
    } catch (error) {
      if (this.deferBudget(error, s.inspection.pr.number, operation)) return;
      this.reconcileCounts.failed++;
      const secrets = [...(this.publisher?.secrets ?? []), ...(this.shepherd?.secrets ?? [])];
      const clean = (value, limit) => sanitize(value, { secrets, limit });
      const cause = { name: clean(error?.name ?? 'Error', 100), message: clean(error?.message ?? error, 1000) };
      if (error?.code !== undefined) cause.code = clean(error.code, 100);
      this.log({ event: 'shepherd_failed', pr: s.inspection.pr.number, step: 'after', operation, cause });
    }
  }
  async upgradeRereview(pr, policyOnly = false) {
    if (this.pendingRestart(pr.number, pr.head.sha, { runnerLoss: true })) return;
    if (this.revision === null || this.store.active(pr.number)) return;
    const latest = this.store.latest(pr.number, pr.head.sha);
    if (!latest || latest.base_ref !== 'main' || latest.bot_revision === this.revision
      || ['approved', 'merged_direct'].includes(this.store.approvalForReview(latest.id)?.outcome)
      || this.store.upgradeRereviewsSince(this.now() - 3600000) >= UPGRADE_REREVIEWS_PER_HOUR) return;
    if (this.store.exhaustedFailure(pr.number, pr.head.sha)?.id > latest.id) return;
    if (policyOnly && !this.store.needsReviewPolicyUpgrade(pr.number, pr.head.sha)) return;
    await this.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main', due: this.now(), reason: 'upgrade_rereview' });
    this.log({ event: 'upgrade_rereview_queued', pr: pr.number });
    return true;
  }
  publishStatus(inspection, update, batch = this.batchLane?.statusBatch(inspection.pr.number), presentation) {
    if (!this.mergeLaneEnabled) return;
    const owned = batch && (this.batchLane.active(batch) || this.batchLane.current(batch)?.state === 'publishing');
    return withGitHubPriority(owned ? 'merge' : 'presentation', async () => {
      try { return await this.#publishStatus(inspection, update, batch, presentation); }
      catch (error) {
        if (error.message !== 'publication_cancelled') throw error;
        this.log({ event: 'status_publication_cancelled', pr: inspection.pr.number,
          head_sha: inspection.pr.head.sha, cause: error.presentationCause ?? 'publication_guard_cancelled' });
        // Presentation can race a legitimate review transition. It owns no
        // authority to retire the selection; the next status pass uses fresh facts.
        return { pending: true };
      }
    });
  }
  async #publishStatus(inspection, update, batch, presentation) {
    const { pr } = inspection;
    const head = pr.head.sha;
    const active = this.store.active(pr.number);
    const latest = this.store.latest(pr.number, head);
    const failed = this.store.exhaustedFailure(pr.number, head);
    const exhausted = failed && (!latest || failed.id > latest.id);
    // The exact check reports exhaustion; the existing comment still tracks ordinary PR status.
    const checkOnlyFailure = Boolean(exhausted && ['runner_lost', 'runner_lost_terminal_pending'].includes(failed.reason));
    let guard = this.presentationGuard(pr, batch);
    let review = !exhausted && latest?.result_json ? JSON.parse(latest.result_json) : null;
    const failedReason = exhausted && !checkOnlyFailure ? failed.reason : null;
    const humans = presentation?.humans ?? [...effectiveHumanReviews(await this.github.paginate(
      `/repos/${this.github.repo}/pulls/${pr.number}/reviews`, undefined, undefined, { informational: true, headSha: head, pr: pr.number })).values()];
    if (update === undefined) update = botMayUpdateBranch(pr) ? this.store.failedUpdate(pr.number, head)?.outcome ?? null : null;
    if (latest?.status === 'completed' && !active && review?.approval?.arm_error) {
      const branchUpdate = this.store.failedUpdate(pr.number, head)?.outcome ?? null;
      if (review.approval.branch_update !== branchUpdate) {
        await guard('before_send');
        review.approval.branch_update = branchUpdate;
        this.store.update(latest.id, { result_json: JSON.stringify(review) });
        guard = this.presentationGuard(pr, batch);
        await guard('before_send');
        await this.publisher.updateEvidence(latest, review);
      }
    }
    const quarantine = this.store.nativeCiFailure(pr.number, head);
    const nativeStatus = quarantine
      ? [`Native CI quarantined for this exact head: [run ${quarantine.run_id}, attempt ${quarantine.run_attempt}, job ${quarantine.job_id}](https://github.com/${this.github.repo}/actions/runs/${quarantine.run_id}/job/${quarantine.job_id}). A new push is required; a successful rerun does not clear quarantine.`]
      : [];
    return this.shepherd.publishStatus(pr.number, statusBody({
      number: pr.number, headSha: head, author: pr.user?.login, conflicting: inspection.conflicting,
      behindBy: inspection.behindBy, update, botUpdatesBranch: botMayUpdateBranch(pr), renovateBranch: renovatePr(pr),
      active: active?.head_sha === head ? active.status : null, review, failedReason, checkOnlyFailure,
      botApproved: latest && ['approved', 'merged_direct'].includes(this.store.approvalForReview(latest.id)?.outcome),
      reviewApproved: this.reviewApproved(pr, humans),
      changesRequestedBy: humans.filter((r) => r.state === 'CHANGES_REQUESTED').map((r) => r.user.login),
      ci: presentation ? presentation.ci : await this.latestCi(head, { display: true }), autoMerge: Boolean(pr.auto_merge), gate: mergeGate(pr), secrets: this.shepherd.secrets,
      batch: [...nativeStatus, ...this.batchLane.statusLines(pr.number, batch)],
      mergeSelected: this.store.activeMergeBatch()?.members.some((member) => member.pr === pr.number) ?? false,
    }), this.batchLane.statusJournal(pr.number, batch), guard).catch((error) => {
      if (error.message === 'publication_cancelled') throw error;
      if (error.code === 'github_budget_deferred') {
        this.reconcileSoon(Math.max(1000, error.retryAt - this.now()));
        throw error;
      }
      const current = batch && this.store.mergeBatch(batch.id, batch.generation);
      if (current && (this.batchLane.active(current) || current.state === 'publishing')) {
        this.batchLane.patch(current, { reason: sanitize(error.message, {
          secrets: this.publisher?.secrets ?? [], limit: 1000,
        }) });
      }
      throw error;
    });
  }
  refreshStatus(number) {
    return withGitHubPriority('presentation', () => this.#refreshStatus(number)).catch((error) => {
      if (error.code === 'github_budget_deferred') this.reconcileSoon(Math.max(1000, error.retryAt - this.now()));
      throw error;
    });
  }
  async #refreshStatus(number) {
    if (!this.mergeLaneEnabled || !this.shepherd) return;
    const inspection = await this.shepherd.inspect(number);
    const { pr, conflicting } = inspection;
    if (pr.state !== 'open' || pr.base?.ref !== 'main' || pr.draft || pr.head.repo?.full_name !== this.github.repo) return;
    if (conflicting === null) this.reconcileSoon(60000);
    else await this.publishStatus(inspection, undefined);
  }
  #startWorkPrune() {
    if (!this.workCleanupEnabled || this.workPrune || this.now() < this.nextWorkPruneAt) return;
    this.nextWorkPruneAt = this.now() + WORK_PRUNE_INTERVAL_MS;
    this.workPrune = this.#pruneWork()
      .catch(error => this.log({ event: 'work_prune_failed', cause: safeErrorCause(error) }))
      .finally(() => { this.workPrune = null; });
    return this.workPrune;
  }
  async #pruneWork() {
    const cutoff = this.now() - this.workRetentionHours * 3600000;
    let runnerUnavailable = false;
    for (const entry of await readdir(this.workRoot, { withFileTypes: true })) {
      const { name } = entry;
      if (!entry.isDirectory() || !RUN_ID.test(name)) continue;
      const id = Number(name.slice(0, name.indexOf('-')));
      // A cancellation can mark the row terminal before preparation or polling returns.
      if (this.starting.has(id) || this.preparing.has(id) || this.polling.has(id)) continue;
      const current = this.store.get('SELECT run_id,status,finished_at FROM reviews WHERE id=?', id);
      const review = current?.run_id === name ? current : null;
      if (review && ['running', 'queued', 'publishing'].includes(review.status)) continue;
      const path = join(this.workRoot, name);
      if (review?.status !== 'completed') {
        if (runnerUnavailable || review?.finished_at > cutoff) continue;
        const info = await lstat(path).catch(error => {
          if (error.code !== 'ENOENT') throw error;
        });
        if (!info?.isDirectory() || info.mtimeMs > cutoff) continue;
        // Failed, cancelled and orphaned jobs can still be running after a lost
        // reply or an asynchronous stop. Age alone is not proof of runner exit.
        try {
          const response = await this.runner('GET', name);
          if (response.status !== 404) {
            if (!response.ok) throw new Error('Runner unavailable');
            if ((await response.json()).state !== 'exited') continue;
          }
        } catch (error) {
          runnerUnavailable = true;
          this.log({ event: 'work_prune_runner_unavailable', cause: safeErrorCause(error) });
          continue;
        }
      }
      await rm(path, { recursive: true, force: true });
    }
  }
  async prune() {
    const cutoff = this.now() - this.retentionDays * 86400000;
    this.approvalGate?.prune(cutoff);
    // Keep approval-fencing comments, synchronize receipts that can still
    // retry after a terminal wait, and unresolved check identities.
    this.store.run(`DELETE FROM deliveries WHERE received_at<?
      AND NOT (state='received' AND (event='issue_comment' OR
        (attempts<3 AND event='pull_request' AND json_extract(payload_json,'$.action') IS 'synchronize')))
      AND NOT EXISTS (SELECT 1 FROM rerequests WHERE delivery_id=deliveries.id
        AND pr IS NULL AND parked=0 AND satisfied_by_review_id IS NULL AND moot_at IS NULL)`, this.now() - 7 * 86400000);
  }
  async refill() {
    if (this.refilling) return this.refilling;
    const work = withoutRequestMetrics(async () => {
      if (this.mode === 'off' || this.admission?.state?.mode === 'off' || this.now() < this.github?.retryAt) return [];
      const occupied = () => (this.mergeLaneEnabled ? this.store.counts().running
        : this.store.all("SELECT pr FROM reviews WHERE status='running'").filter((row) => !this.frozenCarrier(row.pr)).length)
        + [...this.starting.keys()].filter((id) => {
          const row = this.store.review(id);
          return !this.frozenCarrier(row?.pr) && !['running', 'publishing', 'completed'].includes(row?.status);
        }).length;
      if (occupied() >= this.concurrency) return [];
      const now = this.now();
      const candidates = this.store.all("SELECT * FROM reviews WHERE status='queued' AND due_at<=? ORDER BY created_at,id", now);
      const queuedHeads = new Set(candidates.map(row => row.head_sha));
      for (const [head, retry] of this.fastCiRetry) {
        if (retry.at <= now && !queuedHeads.has(head)) this.fastCiRetry.delete(head);
      }
      const retryAt = new Map(candidates.map(row => [row.id,
        this.fastCiRetry.has(row.head_sha) && this.#requiresFastCi(row) ? this.fastCiRetry.get(row.head_sha).at : 0]));
      let queued = candidates.filter((row) => !this.frozenCarrier(row.pr) && !this.starting.has(row.id)
        && !this.pendingCancels.has(row.id) && retryAt.get(row.id) <= now && !this.#deferRunnerLossRevocation(row));
      if (!queued.length) return [];
      let open = [];
      // This process-local latch gates only broad review-priority discovery. A
      // restart reconsults durable accounting; successful discovery clears it.
      // Never clear it for an intake wake or use it to defer selected merge work.
      if (!this.refillDiscovery || this.now() >= this.refillDiscovery.retryAt) {
        try {
          open = await withGitHubPriority('review', () => this.github.paginate(`/repos/${this.github.repo}/pulls?state=open`));
          this.refillDiscovery = null;
        } catch (cause) {
          if (!['github_budget_deferred', 'github_rate_limited'].includes(cause?.code)
            || !Number.isSafeInteger(cause.retryAt) || cause.retryAt <= this.now()) throw new PriorityDiscoveryUnavailable(cause);
          this.refillDiscovery = { state: 'DEFERRED', priority: 'review', retryAt: cause.retryAt };
          this.log({ event: 'refill_discovery_deferred', ...this.refillDiscovery, cause: safeErrorCause(cause) });
        }
      }
      if (this.refillDiscovery) {
        // A sealed carrier is already selected. Starting only that exact review
        // needs no unrelated PR ranking; start() still revalidates live authority.
        queued = queued.filter(row => this.reviewGitHubPriority(row) === 'merge' && this.queuedDue(row));
        if (!queued.length) return [];
      }
      const priorities = new Map(open.map((pr) => [pr.number, mergePriority(pr) ?? Infinity]));
      const opportunity = row => retryAt.get(row.id) || row.created_at;
      queued.sort((a, b) => (priorities.get(a.pr) ?? Infinity) - (priorities.get(b.pr) ?? Infinity)
        || opportunity(a) - opportunity(b));
      const starts = [];
      for (const row of queued) {
        if (this.mode === 'off' || this.admission?.state?.mode === 'off') break;
        // Starting rows already running count once; exited rows no longer reserve.
        if (occupied() >= this.concurrency) break;
        if (this.starting.has(row.id) || this.#deferRunnerLossRevocation(row) || !this.queuedDue(row)) continue;
        this.starting.set(row.id, null);
        const start = this.start(row).catch((error) => error.retryAt ? this.deferStart(row, error) : this.serialize(() =>
          this.fail(row, ['github_timeout', 'queued_check_unconfirmed'].includes(error.message) ? error.message : 'review_start_failed')))
          .finally(() => this.starting.delete(row.id));
        this.starting.set(row.id, start);
        starts.push(start);
      }
      return starts;
    });
    this.refilling = work;
    try { return await work; }
    finally { if (this.refilling === work) this.refilling = null; }
  }
  async executionPump() {
    if (this.mode === 'off') return;
    // Do not keep hold/approval deliveries waiting behind cleanup network I/O.
    const orphanSweep = this.startOrphanSweep();
    const polls = this.store.all("SELECT * FROM reviews WHERE status IN ('running','publishing')")
      .filter((row) => !this.frozenCarrier(row.pr))
      .map((row) => this.poll(row).catch((error) => {
        if (error.message !== 'publication_cancelled') this.recordPollFailure(row, error);
      }));
    await Promise.all([...polls, this.refill().then((starts) => Promise.all(starts)), orphanSweep]);
  }
  tick() {
    // Every existing timer tick observes executions, even when the authority queue
    // is blocked. Per-row leases prevent duplicate polls and publications.
    const pump = this.executionPump().catch((cause) => { throw new SchedulerTickFailure('execution_pump', cause); });
    const workPrune = this.#startWorkPrune();
    if (this.busy) return Promise.all([pump, workPrune]);
    this.busy = true;
    const maintenance = this.serialize(() => this.tickNow())
      .then(async () => { this.lastTickCompletedAt = this.now(); await Promise.all(await this.refill()); })
      .catch((cause) => { throw new SchedulerTickFailure('maintenance', cause); })
      .finally(() => { this.busy = false; });
    return Promise.all([pump, maintenance, workPrune]);
  }
  async tickNow() {
    try {
      if (this.admission) this.mode = (await this.admission.refresh()).mode;
      await this.resumeCancellationTerminals();
      if (this.mode === 'off') { await this.reconcileArmed(); return; }
      if (this.now() < this.github?.retryAt) {
        this.approvalGate?.deferSweep('github_rate_limited');
        return;
      }
      this.#startRunnerLossDrain();
      await this.approvalGate?.reconcile();
      await this.resumeRestartTerminals();
      await this.reconcileRerequests();
      await this.retryReceivedNow();
      for (const pr of [...this.statusDue]) {
        this.statusDue.delete(pr);
        try { await this.refreshStatus(pr); } catch { this.log({ event: 'status_refresh_failed', pr }); }
      }
      if (this.now() - this.lastReconcileAt >= 300000
        || (this.reconcileSoonAt !== null && this.now() >= this.reconcileSoonAt)) await this.reconcile();
      else if (this.mergeLaneEnabled && this.now() - this.lastLaneReconcileAt >= this.reconcileIntervalMs
        && (this.store.activeMergeBatch() || this.laneCandidates.length)) {
        this.lastLaneReconcileAt = this.now();
        try { await this.reconcileLane(); }
        catch { this.log({ event: 'merge_lane_reconcile_failed' }); }
      }
      if (this.now() - this.lastPruneAt >= 86400000) {
        try { await this.prune(); }
        catch { this.log({ event: 'prune_failed', failures: ++this.pruneFailures }); }
        finally { this.lastPruneAt = this.now(); }
      }
      if (this.admission && this.admission.state?.mode !== undefined && this.mode !== this.admission.state.mode) {
        this.mode = this.admission.state.mode;
        if (this.mode === 'off') await this.reconcileArmed();
      }
    } finally {
      // Only the serialized scheduler, never a health read, may acknowledge idle.
      await this.#refreshMergeDrain(true);
    }
  }
}
