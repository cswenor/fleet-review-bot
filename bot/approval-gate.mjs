import { REVIEW_BOT } from './identity.mjs';
import { githubPriority, withGitHubPriority } from './github-budget.mjs';
import { githubRequestNotDispatched, githubRequestRejected } from './github-app.mjs';
import { hasLiveHold, isUnbuiltQueueEntry, readQueue, runHoldCheck } from './hold-check.mjs';
import { setTimeout as sleep } from 'node:timers/promises';

export const APPROVAL_GATE = 'app-approval';
const SHA = /^[0-9a-f]{40}$/u;
const HEAD_CHANGED = 'PR head changed during evaluation; re-evaluating';
const REVOCATION_ORDER = { primary: 0, drifted: 1, listed: 2, shared: 3 };
const revocationDeferred = (error) => ['github_budget_deferred', 'github_rate_limited'].includes(error?.code)
  || /^(ERR_)?SQLITE/u.test(error?.code ?? '');

class RevocationRetirementError extends Error {
  constructor(cause) { super('Could not retire superseded approval-gate revocations', { cause }); }
}

class ConfirmedRevocationCleanupError extends Error {
  constructor(cause) {
    super('Could not clear exact debt after confirmed approval-gate failure', { cause });
    this.code = cause.code;
  }
}

// Only the deployed App's installation token publishes this check. Actions
// callers retain the generic hold-only status; no PR workflow is authority.
export class ApprovalGate {
  // Each gate owns one App/repository; only the automatic exact walk uses this clock.
  #recoveryBackoff = new Map();

  constructor({ github, store = null, now = Date.now, intervalMs = 300000, reviewer = REVIEW_BOT, wait = sleep, log = () => {} }) {
    this.github = github;
    this.store = store;
    this.now = now;
    this.intervalMs = intervalMs;
    this.nextAt = 0;
    this.reviewer = reviewer;
    this.wait = wait;
    this.log = log;
    this.checks = new Map();
    this.dependencies = new Map();
    this.observed = null;
    let identity;
    for (const receipt of store?.all('SELECT * FROM approval_gate_heads WHERE app_id=? AND repo=? ORDER BY rowid',
      github.appId, github.repo) ?? []) {
      if (!SHA.test(receipt.head_sha) || (receipt.check_run_id !== null
        && (!Number.isSafeInteger(receipt.check_run_id) || receipt.check_run_id < 1))
        || ![null, 'success', 'failure'].includes(receipt.conclusion)) throw new Error('Invalid durable approval-gate receipt');
      this.checks.set(receipt.head_sha, receipt.check_run_id === null ? undefined : {
        id: receipt.check_run_id, head_sha: receipt.head_sha, name: APPROVAL_GATE, app: { id: Number(github.appId) },
        status: receipt.conclusion === null ? 'in_progress' : 'completed', conclusion: receipt.conclusion,
      });
      const dependencies = receipt.dependencies_json === null ? null : JSON.parse(receipt.dependencies_json);
      if (dependencies !== null && (!Array.isArray(dependencies) || !dependencies.every((member) =>
        Number.isSafeInteger(member?.number) && member.number > 0 && SHA.test(member.head)))) {
        throw new Error('Invalid durable approval-gate dependencies');
      }
      this.dependencies.set(receipt.head_sha, dependencies);
    }
    const [owner, repo] = github.repo.split('/');
    this.repo = { owner, repo };
    this.base = `/repos/${github.repo}`;
    const get = async (path) => ({ data: await github.request('GET', path) });
    this.adapter = {
      graphql: (query, variables) => github.graphql(query, variables),
      rest: {
        pulls: {
          get: ({ pull_number }) => get(`${this.base}/pulls/${pull_number}`),
          list: ({ page, per_page }) => get(`${this.base}/pulls?state=open&per_page=${per_page}&page=${page}`),
          listReviews: ({ pull_number, page, per_page }) => get(`${this.base}/pulls/${pull_number}/reviews?per_page=${per_page}&page=${page}`),
        },
        git: { getRef: ({ ref }) => get(`${this.base}/git/ref/${ref}`) },
        users: { getByUsername: async ({ username }) => {
          const result = identity ?? await get(`/users/${encodeURIComponent(username)}`);
          if (result.data?.id !== this.reviewer.id || result.data?.login !== this.reviewer.login) {
            throw new Error('Configured Review App identity mismatch');
          }
          identity = result; // Immutable Bot identity only; never cache approval authority.
          return result;
        } },
      },
    };
  }

  async publish(sha, state, description, diagnostic, onUnsent, recoveryOnly = false) {
    if (diagnostic) {
      const { stage, reason, group_head, member_head } = diagnostic;
      this.log({ event: 'app_approval_group_failed', stage, reason, group_head, ...(member_head ? { member_head } : {}) });
      description += `. Stage: ${stage}; reason: ${reason}; group: ${group_head}${member_head ? `; member: ${member_head}` : ''}.`;
    }
    if (!SHA.test(sha)) throw new Error('Invalid approval-gate SHA');
    this.observed?.add(sha);
    let existing = this.checks.get(sha);
    if (existing === undefined) {
      this.store?.run('INSERT OR IGNORE INTO approval_gate_heads(app_id,repo,head_sha) VALUES(?,?,?)',
        this.github.appId, this.github.repo, sha);
      const path = `${this.base}/commits/${sha}/check-runs?check_name=${APPROVAL_GATE}&filter=all`;
      let checks;
      try {
        checks = await this.github.paginate(path, 'check_runs');
      } catch (error) {
        if (error.code === 'github_budget_deferred' && githubPriority() === 'presentation') {
          onUnsent?.(error);
          return false;
        }
        throw error;
      }
      const own = checks.filter((check) => check.name === APPROVAL_GATE && check.head_sha === sha
        && check.app?.id === Number(this.github.appId) && Number.isSafeInteger(check.id));
      existing = own.sort((a, b) => b.id - a.id)[0] ?? null;
      this.checks.set(sha, existing);
      if (existing) this.store?.run(
        'UPDATE approval_gate_heads SET check_run_id=?,conclusion=? WHERE app_id=? AND repo=? AND head_sha=?',
        existing.id, ['success', 'failure'].includes(existing.conclusion) ? existing.conclusion : null,
        this.github.appId, this.github.repo, sha);
    }
    const pending = state === 'pending';
    // Existing heads keep their last result while fresh reads run. Only a new
    // head needs an in-progress check; a temporary failure ejects healthy queues.
    if (pending && existing) return;
    const conclusion = state === 'success' ? 'success' : 'failure';
    if (!pending && existing?.status === 'completed' && existing.conclusion === conclusion) {
      if (state === 'failure') this.#settleConfirmedRevocation(sha);
      return;
    }
    const body = {
      name: APPROVAL_GATE, external_id: `fleet-app-approval:${sha}`,
      status: pending ? 'in_progress' : 'completed',
      output: { title: pending ? 'Checking live App approval and holds' : state === 'success'
        ? 'Exact-head App approval and holds verified' : 'App approval or hold authority blocked', summary: description },
    };
    if (!existing) body.head_sha = sha;
    if (!pending) {
      body.conclusion = conclusion;
      body.completed_at = new Date(this.now()).toISOString();
    }
    const method = existing ? 'PATCH' : 'POST';
    const path = existing ? `${this.base}/check-runs/${existing.id}` : `${this.base}/check-runs`;
    try {
      // The remote write may succeed without a response, or outlive this process.
      // A restart must read GitHub, never trust the previous local conclusion.
      this.store?.run('UPDATE approval_gate_heads SET check_run_id=NULL,conclusion=NULL WHERE app_id=? AND repo=? AND head_sha=?',
        this.github.appId, this.github.repo, sha);
      const receipt = await this.github.request(method, path, body);
      if (!Number.isSafeInteger(receipt?.id) || receipt.head_sha !== sha
        || receipt.app?.id !== Number(this.github.appId) || receipt.name !== APPROVAL_GATE
        || receipt.status !== body.status || (!pending && receipt.conclusion !== conclusion)) {
        throw new Error('Approval-gate publication unconfirmed');
      }
      this.checks.set(sha, receipt);
      this.store?.transaction(() => {
        this.store.run('UPDATE approval_gate_heads SET check_run_id=?,conclusion=? WHERE app_id=? AND repo=? AND head_sha=?',
          receipt.id, pending ? null : conclusion, this.github.appId, this.github.repo, sha);
        if (state === 'failure') this.#settleConfirmedRevocation(sha);
      });
    } catch (error) {
      if (error.code === 'github_budget_deferred' && githubPriority() === 'presentation'
        && githubRequestNotDispatched(error, method, path)) {
        // An unsent receipt-only write must not force a higher-priority read later.
        if (existing) this.store?.run(
          'UPDATE approval_gate_heads SET check_run_id=?,conclusion=? WHERE app_id=? AND repo=? AND head_sha=?',
          existing.id, ['success', 'failure'].includes(existing.conclusion) ? existing.conclusion : null,
          this.github.appId, this.github.repo, sha);
        onUnsent?.(error);
        return false;
      }
      if (recoveryOnly && githubRequestRejected(error, method, path, 422)) {
        const delay = Math.min(900000, (this.#recoveryBackoff.get(sha)?.delay ?? 30000) * 2);
        this.#recoveryBackoff.set(sha, { delay, due: this.now() + delay });
      }
      this.checks.set(sha, undefined); // Reconcile an ambiguous write by reading.
      throw error;
    }
  }

  recordRevocations(id, heads, member, priority) {
    const evidence = this.now();
    for (const sha of heads) {
      // A newly promoted row joins the end of its new phase in observation order.
      this.store.run(`INSERT INTO approval_gate_revocations
        (delivery_id,app_id,repo,head_sha,member_pr,priority,evidence_at) VALUES(?,?,?,?,?,?,?)
        ON CONFLICT(delivery_id,app_id,repo,head_sha,drift_attempt) DO UPDATE SET
          rowid=excluded.rowid,priority=excluded.priority WHERE excluded.priority<priority`,
      id, this.github.appId, this.github.repo, sha, member, priority, evidence);
    }
  }

  #settleConfirmedRevocation(sha) {
    try { this.settleRevocations(sha); }
    catch (error) {
      // Only a SQLite constraint is tied to this DELETE's row. Database-wide
      // I/O, locking, or availability errors retain the ordinary strict path.
      if ((error.errcode & 0xff) === 19) throw new ConfirmedRevocationCleanupError(error);
      throw error;
    }
  }

  settleRevocations(sha) {
    // The scheduler serializes evaluation and drain. A confirmed failure (or
    // freshly verified success) settles only previously observed exact targets.
    this.store?.run('DELETE FROM approval_gate_revocations WHERE app_id=? AND repo=? AND head_sha=? AND drift_attempt=0',
      this.github.appId, this.github.repo, sha);
    this.#recoveryBackoff.delete(sha);
  }

  *orderedRevocations(id, priority = null, includePending) {
    const targets = this.store.all(`SELECT head_sha,priority FROM approval_gate_revocations
      WHERE delivery_id=? AND app_id=? AND repo=? AND drift_attempt=0 AND (? IS NULL OR priority=?)
      ORDER BY priority,rowid`, id, this.github.appId, this.github.repo, includePending ? null : priority, priority);
    if (priority !== null) {
      // A receipt already journaled for normal recovery can still be due in
      // its legacy presentation phase if the visible/fallback write missed it.
      const pending = new Map();
      for (const target of targets) {
        if (target.priority === priority || includePending?.(target)) pending.set(target.head_sha, target);
      }
      yield* this.receiptOrder(pending);
      return;
    }
    let index = 0;
    for (; index < targets.length && targets[index].priority < REVOCATION_ORDER.listed; index++) yield targets[index];
    while (index < targets.length) {
      const tier = targets[index].priority;
      const pending = new Map();
      do {
        const target = targets[index++];
        pending.set(target.head_sha, target);
      } while (targets[index]?.priority === tier);
      // Persist only the obligation's phase; reuse the live receipt order.
      yield* this.receiptOrder(pending);
    }
  }

  *receiptOrder(pending) {
    // Promotion changes the tier, not the receipt's legacy place in it.
    for (const sha of this.dependencies.keys()) {
      const target = pending.get(sha);
      if (!target) continue;
      pending.delete(sha);
      yield target;
    }
    yield* pending.values();
  }

  async drainRevocations(id, { onlyHeads, attempted, acknowledged, liveFailures, recoveryOnly = false } = {}) {
    let failure;
    let normalFailed = false;
    for (const target of this.orderedRevocations(id)) {
      if (onlyHeads && !onlyHeads.has(target.head_sha)) continue;
      const normal = target.priority < REVOCATION_ORDER.listed;
      // The live path must pay earlier normal denials before sending saved
      // drift or receipt targets. Exact recovery can still pay them independently.
      if (target.priority >= REVOCATION_ORDER.drifted && normalFailed && !recoveryOnly) break;
      if (attempted?.has(target.head_sha)) {
        // A live attempt avoids duplicate I/O, but only settlement removed the
        // row. Carry forward the earlier error for debt that is still owed.
        const earlier = liveFailures?.get(target.head_sha);
        if (earlier) {
          failure ??= earlier;
          normalFailed ||= normal;
        }
        continue;
      }
      if (recoveryOnly && this.now() < this.#recoveryBackoff.get(target.head_sha)?.due) continue;
      attempted?.add(target.head_sha);
      try {
        const completed = await withGitHubPriority(normal ? 'review' : 'presentation',
          () => this.publish(target.head_sha, 'failure', 'Previously observed queue or PR authority blocked; re-evaluation required',
            undefined, (error) => { throw error; }, recoveryOnly));
        if (completed === false) {
          throw Object.assign(new Error('Pending approval-gate revocation deferred'), { code: 'github_budget_deferred' });
        }
        acknowledged?.add(target.head_sha);
      } catch (error) {
        if (revocationDeferred(error)) throw error;
        failure ??= error;
        normalFailed ||= normal;
      }
    }
    if (failure) throw failure;
  }

  remember(sha, members) {
    // Membership is revocation evidence only, never cached approval authority.
    // Retain the union for a SHA if queue positions change on a later read.
    const previous = this.dependencies.get(sha) ?? [];
    const dependencies = [...new Map([...previous, ...members].map((member) =>
      [`${member.number}:${member.head}`, member])).values()];
    this.store?.run('INSERT OR IGNORE INTO approval_gate_heads(app_id,repo,head_sha) VALUES(?,?,?)',
      this.github.appId, this.github.repo, sha);
    this.store?.run('UPDATE approval_gate_heads SET dependencies_json=? WHERE app_id=? AND repo=? AND head_sha=?',
      JSON.stringify(dependencies), this.github.appId, this.github.repo, sha);
    this.dependencies.set(sha, dependencies);
  }

  isKnownSyntheticHead(sha) {
    // PR receipts have no members; a group receipt has a verified nonempty prefix.
    return Boolean(this.dependencies.get(sha)?.length);
  }

  affectedPull(number, head) {
    return new Set([...this.checks.keys()].filter((sha) => {
      const members = this.dependencies.get(sha);
      return sha === head || !members || members.some((member) => member.number === number || member.head === head);
    }).concat(SHA.test(head) ? [head] : []));
  }

  async evaluate(eventName, payload, { noteBlockedPullHead, onPullHeadChanged, onDirectHeadChanged, onLiveSelectionComplete,
    recordDenials, assertJournal, beforeFallback, sweepRetirementFailures, sweepCleanupFailures,
    publish = this.publish.bind(this), attempted } = {}) {
    let failed = false;
    let retirementFailure;
    const assertJournals = () => {
      if (retirementFailure) throw retirementFailure;
      assertJournal?.();
    };
    const incomplete = [];
    const core = { setFailed: () => { failed = true; }, error: (_message, pull) => { incomplete.push(pull); } };
    const pass = await runHoldCheck({ github: this.adapter,
      context: { repo: this.repo, eventName, payload }, core,
      reviewApp: this.reviewer.login.slice(0, -'[bot]'.length),
      isKnownSyntheticHead: (sha) => this.isKnownSyntheticHead(sha),
      noteBlockedPullHead, onPullHeadChanged, onDirectHeadChanged, onLiveSelectionComplete, recordDenials,
      publishStatus: (sha, state, description, diagnostic) => {
        assertJournals();
        if (sweepRetirementFailures?.has(sha)) return;
        // Full live verification supersedes exact debt before any check read
        // or success write the process could lose the response to.
        if (state === 'success') {
          try { this.settleRevocations(sha); }
          catch (cause) {
            // Evaluation's failure status is not evidence against this SHA.
            const error = new RevocationRetirementError(cause);
            if (sweepRetirementFailures) {
              // This batched ordinary sweep reports the error after considering
              // independent targets; no other callback may publish this SHA.
              sweepRetirementFailures.set(sha, error);
              return;
            }
            retirementFailure = error;
            throw error;
          }
        }
        if (eventName !== 'merge_group') {
          if (state === 'pending' && this.isKnownSyntheticHead(sha)) {
            // Keep the receipt live without changing the existing check.
            this.observed?.add(sha);
            return;
          }
          if (state === 'success') this.remember(sha, []);
        }
        return publish(sha, state, description, diagnostic);
      },
      rememberGroup: (sha, members) => this.remember(sha,
        members.map((member) => ({ number: member.pullRequest.number, head: member.pullRequest.headRefOid }))),
      settleGroup: async (resolve) => {
        for (const delay of [250, 1000, 2000, 4000, null]) {
          try { return await resolve(); }
          catch (error) {
            if (delay === null) throw error;
            await this.wait(delay);
          }
        }
      } });
    assertJournals();
    if (incomplete.length) {
      const heads = new Set(incomplete.flatMap((pull) => pull
        ? [...this.affectedPull(pull.number, pull.head)] : [...this.checks.keys()]));
      if (sweepRetirementFailures) for (const sha of sweepRetirementFailures.keys()) heads.delete(sha);
      beforeFallback?.(heads);
      await this.revokeKnown(heads, undefined, publish, attempted, sweepCleanupFailures);
      const error = new Error('Approval-gate membership or revocation incomplete');
      error.scopedApproval = incomplete.every(Boolean);
      throw error;
    }
    return pass && !failed;
  }

  async delivery(event, payload, id, attempt = 1) {
    if (payload.repository?.full_name !== this.github.repo) return;
    const durable = this.store && id !== undefined;
    // A discovery failure can only fall back to the exact obligations known
    // at entry, and cannot dispatch the current attempt's provisional drift.
    const saved = new Set();
    const savedNormal = new Set();
    if (durable && attempt > 1) {
      for (const { head_sha, priority } of this.orderedRevocations(id)) {
        saved.add(head_sha);
        if (priority < REVOCATION_ORDER.listed) savedNormal.add(head_sha);
      }
    }
    const attempted = new Set();
    const acknowledged = new Set();
    const transportRetry = new Set();
    const fallbackRetried = new Set();
    let liveSelectionComplete = false;
    const directDriftHeads = new Set();
    let dispatchFailed = false;
    let deferred;
    const deferPublication = (error) => { deferred ??= error; };
    let confirmationDeferred;
    let localConfirmationRefusal = false;
    const deferConfirmation = (error, path) => {
      confirmationDeferred ??= error;
      localConfirmationRefusal = error.code === 'github_budget_deferred' && error.priority === 'presentation'
        && ['github_core_reserve', 'github_hourly_budget'].includes(error.reason)
        && githubRequestNotDispatched(error, 'GET', path);
    };
    let evaluationError;
    let savedNormalLiveFailures;
    const publish = async (sha, state, description, diagnostic) => {
      if (state === 'failure') {
        if (attempted.has(sha)) return;
        attempted.add(sha);
      }
      try {
        const result = await this.publish(sha, state, description, diagnostic, deferPublication);
        if (result !== false) {
          if (state === 'failure') acknowledged.add(sha);
          if (state === 'success') {
            attempted.delete(sha);
            acknowledged.delete(sha);
          }
        }
        return result;
      } catch (error) {
        dispatchFailed = true;
        if (revocationDeferred(error)) deferPublication(error);
        else if (state === 'failure') {
          if (savedNormal.has(sha)) (savedNormalLiveFailures ??= new Map()).set(sha, error);
          if (!fallbackRetried.has(sha) && (error instanceof TypeError || error.message === 'github_timeout'
            || (error.github?.status >= 500 && error.github.status < 600))) {
            transportRetry.add(sha);
          }
        }
        throw error;
      }
    };
    let journalError;
    const assertJournal = () => { if (journalError) throw journalError; };
    function* unpaid(heads) {
      // A later receipt can rediscover a SHA whose failure is already confirmed.
      for (const sha of heads) if (!acknowledged.has(sha)) yield sha;
    }
    const record = (heads, member, priority = REVOCATION_ORDER.primary) =>
      this.recordRevocations(id, unpaid(heads), member, priority);
    const clearProvisional = () => this.store.run(`DELETE FROM approval_gate_revocations
      WHERE delivery_id=? AND app_id=? AND repo=? AND drift_attempt>0`, id, this.github.appId, this.github.repo);
    let number;
    let head = payload.pull_request?.head?.sha;
    let blockedMember;
    let directHoldMember;
    let unapprovedPull;
    let changedHead;
    let receiptRevocationError;
    const dismissed = event === 'pull_request_review' && payload.action === 'dismissed';
    const held = event === 'pull_request' && payload.action === 'labeled' && payload.holdApplied === true;
    const listedAtHead = (member) => member.number === number && member.head === head;
    const listedByNumber = (member) => member.number === number;
    const listed = (members) => members?.some(changedHead ? listedByNumber : listedAtHead);
    const sharedOnly = (members) => members?.some((member) => member.head === head) && !listed(members);
    const gate = this;
    function* receiptHeads(matches) {
      for (const [sha, members] of gate.dependencies) {
        if (matches(members)) yield sha;
      }
    }
    const recordGroups = (matches, member, priority) => record(receiptHeads(matches), member, priority);
    const recordDrift = (sha) => {
      // Attempts can record candidates, but only finalized rows can dispatch.
      this.store.run(`INSERT INTO approval_gate_revocations
        (delivery_id,app_id,repo,head_sha,member_pr,priority,evidence_at,drift_attempt) VALUES(?,?,?,?,?,?,?,?)
        ON CONFLICT(delivery_id,app_id,repo,drift_attempt) WHERE drift_attempt>0
        DO UPDATE SET head_sha=excluded.head_sha,evidence_at=excluded.evidence_at`,
      id, this.github.appId, this.github.repo, sha, number, REVOCATION_ORDER.drifted, this.now(), attempt);
      recordGroups(listed, number, REVOCATION_ORDER.listed);
    };
    const sealSelectedDrift = () => {
      if (directDriftHeads.has(changedHead)) record([changedHead], number, REVOCATION_ORDER.drifted);
      clearProvisional();
    };
    const observeDenial = (observation) => {
      if (observation.kind === 'drift') {
        if (changedHead === observation.sha && !observation.heads) return;
        observation.first = changedHead === undefined;
        changedHead = observation.sha;
      }
      if (!durable) return;
      assertJournal();
      try {
        this.store.transaction(() => {
          switch (observation.kind) {
            case 'primary': {
              const { heads, member, confirmedHold, directHold, visibleHeads } = observation;
              if (directHold) directHoldMember = member;
              record(heads, member);
              if (visibleHeads) record(visibleHeads, member);
              if (confirmedHold && (dismissed || held)) {
                recordGroups(listed, member, REVOCATION_ORDER.listed);
                recordGroups(sharedOnly, member, REVOCATION_ORDER.shared);
              }
              break;
            }
            case 'drift':
              // Drift denies an ordinary original head, not a known synthetic
              // check that only a group evaluation can establish as invalid.
              if (observation.first && !this.isKnownSyntheticHead(head)) record([head], number);
              recordDrift(observation.sha);
              if (observation.heads) record(observation.heads, number);
              break;
            case 'fallback':
              for (const sha of observation.heads) {
                const members = this.dependencies.get(sha);
                if ((directHoldMember !== undefined && members?.some((member) => member.head === head))
                  || (changedHead && members?.some(listedByNumber))) record([sha], directHoldMember ?? number);
              }
              break;
            case 'receipts':
              if (observation.listed) recordGroups(listed, observation.member, REVOCATION_ORDER.listed);
              if (observation.shared) recordGroups(sharedOnly, observation.member, REVOCATION_ORDER.shared);
              if (observation.sealDrift) sealSelectedDrift();
              break;
            case 'selectedDrift':
              sealSelectedDrift();
              break;
          }
        });
      } catch (error) { journalError = error; throw error; }
    };
    const recordDenials = (heads, member, confirmedHold, directHold, visibleHeads) =>
      observeDenial({ kind: 'primary', heads, member, confirmedHold, directHold, visibleHeads });
    const observeDrift = (sha, heads) => observeDenial({ kind: 'drift', sha, heads });
    const observeDirectDrift = (sha) => directDriftHeads.add(sha);
    const beforeFallback = (heads) => {
      // Review-only denial does not prove that the reviewer still shares this SHA.
      if (directHoldMember !== undefined || changedHead) observeDenial({ kind: 'fallback', heads });
      // Restore the evaluator's immediate same-SHA retry without changing
      // either the durable debt or the maintenance pass's deduplication.
      for (const sha of heads) {
        if (!transportRetry.delete(sha)) continue;
        fallbackRetried.add(sha);
        attempted.delete(sha);
      }
    };
    function* presentationTargets(matches, priority, eligible = true) {
      if (!durable) {
        if (eligible) yield* receiptHeads(matches);
        return;
      }
      const includePending = eligible ? ({ head_sha, priority: rank }) =>
        rank < REVOCATION_ORDER.listed && matches(gate.dependencies.get(head_sha)) : undefined;
      for (const { head_sha } of gate.orderedRevocations(id, priority, includePending)) {
        if (!attempted.has(head_sha)) yield head_sha;
      }
    }
    try {
      if (event === 'merge_group' && payload.action === 'checks_requested') {
        await this.evaluate('merge_group', payload, {
          assertJournal, recordDenials: durable ? recordDenials : undefined, publish, attempted,
        });
      } else if ((event === 'pull_request_review' && ['submitted', 'edited', 'dismissed'].includes(payload.action))
        || (event === 'pull_request' && ['opened', 'reopened', 'synchronize', 'edited', 'labeled', 'unlabeled',
          'ready_for_review', 'converted_to_draft'].includes(payload.action))) {
        // A delayed webhook is only a PR identity hint: fetch its current head.
        number = payload.pull_request?.number ?? payload.number;
        if (!Number.isSafeInteger(number) || number < 1) throw new Error('Missing approval-gate PR identity');
        const pr = await this.github.request('GET', `${this.base}/pulls/${number}`);
        head = pr?.head?.sha ?? head;
        if (pr.state === 'open') {
          if (durable && event === 'pull_request' && payload.action === 'synchronize'
            && hasLiveHold(pr, { number, base: 'main' }) && !this.isKnownSyntheticHead(head)) {
            // Preserve only the directly observed ordinary head; leave the
            // evaluator's live reads, publications, and receipt policy intact.
            recordDenials([head], number);
          }
          await this.evaluate('pull_request_target', { action: 'edited', pull_request: pr }, {
            noteBlockedPullHead: dismissed || held ? (reviewedPull, member) => {
              blockedMember = member;
              unapprovedPull = reviewedPull;
            } : undefined,
            onPullHeadChanged: observeDrift,
            onDirectHeadChanged: observeDirectDrift,
            onLiveSelectionComplete: () => { liveSelectionComplete = true; },
            assertJournal,
            beforeFallback,
            recordDenials: durable ? recordDenials : undefined, publish, attempted,
          });
        } else if (pr.state === 'closed') liveSelectionComplete = true;
      }
    } catch (error) {
      if (error instanceof RevocationRetirementError) journalError ??= error;
      assertJournal();
      if (revocationDeferred(error)) deferPublication(error);
      if (!deferred) {
        const heads = event === 'merge_group' ? [payload.merge_group?.head_sha].filter((sha) => SHA.test(sha))
          : this.affectedPull(number, head);
        beforeFallback(heads);
        await this.revokeKnown(heads, undefined, publish, attempted);
      }
      evaluationError = error;
    } finally {
      // Only this existing receipt lookup can still replace the selected drift.
      const confirmListed = unapprovedPull !== undefined
        && this.dependencies.values().some((members) => members?.some(listedAtHead));
      const sealBeforeDrain = savedNormal.size && !confirmListed && directDriftHeads.has(changedHead);
      let savedNormalError;
      if (!journalError && !deferred && savedNormal.size) {
        if (sealBeforeDrain) observeDenial({ kind: 'selectedDrift' });
        try {
          await this.drainRevocations(id, { onlyHeads: savedNormal, attempted, acknowledged, liveFailures: savedNormalLiveFailures });
        } catch (error) {
          if (revocationDeferred(error) || sealBeforeDrain || !(changedHead || confirmListed)) throw error;
          // A target-specific write error can delay exact debt, but replay cannot
          // discover drift or pay a live-only target. Finish existing selection.
          savedNormalError = error;
        }
      }
      if (!journalError && !deferred && (blockedMember !== undefined || changedHead)) {
        // Visible groups and queue-error fallback retain their normal priority.
        try {
          if (confirmListed) {
            const current = await withGitHubPriority('presentation',
              () => this.confirmReceiptPull(unapprovedPull, number, head, (sha) => {
                observeDrift(sha);
                observeDirectDrift(sha);
              }, deferConfirmation));
            if (current?.head.sha === head) unapprovedPull = undefined;
          }
          // Keep the legacy live target on optional-read refusal, without
          // sealing provisional drift or allowing intake to bind native work.
          observeDenial({ kind: 'receipts', member: blockedMember ?? number,
            listed: Boolean(changedHead) || unapprovedPull === undefined,
            shared: blockedMember !== undefined && unapprovedPull === undefined,
            sealDrift: changedHead && !confirmationDeferred && !sealBeforeDrain });
          if (changedHead && !attempted.has(changedHead)
            && (!savedNormalError || (!directDriftHeads.has(changedHead) && !saved.has(changedHead)
              && (!confirmationDeferred || localConfirmationRefusal)))
            && await publish(changedHead, 'failure', HEAD_CHANGED) === false) {
            throw new Error('Changed PR head revocation deferred');
          }
        } catch (error) {
          if (revocationDeferred(error)) deferPublication(error);
          receiptRevocationError = error;
        }
        // A failed saved normal target still blocks presentation and native work.
        assertJournal();
        if (savedNormalError) throw savedNormalError;
        try {
          if (!deferred) await withGitHubPriority('presentation', async () => {
            if (durable || changedHead || unapprovedPull === undefined) {
              const { deferred, error } = await this.revokeReceiptGroups(number, head,
                presentationTargets(listed, REVOCATION_ORDER.listed, Boolean(changedHead) || unapprovedPull === undefined), publish);
              receiptRevocationError ??= error;
              if (deferred) return;
            }
            if (blockedMember === undefined) return;

            // Additional reads and writes must not take budget from existing revocations.
            if (unapprovedPull !== undefined) {
              if (confirmListed || !this.dependencies.values().some(sharedOnly)) return;
              const current = await this.confirmReceiptPull(unapprovedPull, number, head, undefined, deferConfirmation);
              if (current?.head.sha !== head) return;
              observeDenial({ kind: 'receipts', shared: true, member: unapprovedPull });
            }
            const { error } = await this.revokeReceiptGroups(number, head, presentationTargets(sharedOnly, REVOCATION_ORDER.shared), publish);
            receiptRevocationError ??= error;
          });
        } catch (error) {
          receiptRevocationError ??= error;
        }
      }
    }
    assertJournal();
    if (receiptRevocationError) throw receiptRevocationError;
    // A shared-only confirmation can defer after the live drift was finalized.
    // Keep that delivery on intake as well: exact replay cannot confirm a peer
    // or resolve any provisional observation from an unfinished selection.
    const selectionDeferred = confirmationDeferred ?? deferred;
    if (durable && selectionDeferred && ((changedHead && confirmationDeferred)
      || this.store.get(`SELECT 1 FROM approval_gate_revocations
        WHERE delivery_id=? AND app_id=? AND repo=? AND drift_attempt>0 LIMIT 1`, id, this.github.appId, this.github.repo))) {
      throw selectionDeferred;
    }
    if (evaluationError) {
      if (!dispatchFailed && !deferred && !confirmationDeferred && saved.size) {
        await this.drainRevocations(id, { onlyHeads: saved, attempted, acknowledged });
      }
      throw evaluationError;
    }
    // A selected drift was finalized before dispatch. A complete evaluation
    // without drift can discard candidates left by an interrupted attempt.
    if (durable && liveSelectionComplete && !changedHead && !selectionDeferred) clearProvisional();
  }

  async confirmReceiptPull(reviewedPull, number, head, observeDrift, onDeferred) {
    let current;
    const path = `${this.base}/pulls/${reviewedPull}`;
    try {
      // A complete review list does not prove that the PR still shares this head.
      current = await this.github.request('GET', path);
    } catch (error) {
      this.log({ event: error.code === 'github_budget_deferred'
        ? 'app_approval_receipt_revocation_deferred' : 'app_approval_receipt_review_head_unverified', pr: number, head });
      if (revocationDeferred(error)) onDeferred?.(error, path);
      return;
    }
    if (current?.number !== reviewedPull || !SHA.test(current.head?.sha)) return;
    if (reviewedPull === number && current.head.sha !== head
      && (current.state === 'open' || current.state === 'closed')) observeDrift?.(current.head.sha);
    if (current.state === 'open') return current;
  }

  async revokeReceiptGroups(number, head, heads, publish) {
    let failed = false;
    let deferred = false;
    for (const sha of heads) {
      try {
        if (await publish(sha, 'failure', 'Queue approval or hold authority blocked; re-evaluation required') === false) {
          this.log({ event: 'app_approval_receipt_revocation_deferred', pr: number, head });
          deferred = true;
          break;
        }
      } catch (error) {
        if (revocationDeferred(error)) {
          throw Object.assign(new Error('Known approval-gate authority could not be fully revoked', { cause: error }), { code: error.code });
        }
        failed = true;
      }
    }
    return {
      deferred,
      error: failed ? new Error('Known approval-gate authority could not be fully revoked') : undefined,
    };
  }

  async revokeKnown(heads = this.checks.keys(), summary = 'Live approval membership unavailable; prior authority revoked',
    publish = this.publish.bind(this), attempted, sweepCleanupFailures) {
    let failed = false;
    for (const sha of [...heads]) {
      if (attempted?.has(sha) || sweepCleanupFailures?.has(sha)) continue;
      try { await publish(sha, 'failure', summary); }
      catch (error) {
        if (sweepCleanupFailures && error instanceof ConfirmedRevocationCleanupError) {
          sweepCleanupFailures.set(sha, error);
          continue;
        }
        if (revocationDeferred(error)) throw error;
        failed = true;
      }
    }
    if (failed) throw new Error('Known approval-gate authority could not be fully revoked');
  }

  async reconcile() {
    if (this.now() < this.nextAt) return;
    this.nextAt = this.now() + this.intervalMs;
    this.observed = new Set();
    let complete = false;
    let entries;
    const failures = [];
    const sweepRetirementFailures = new Map();
    const sweepCleanupFailures = new Map();
    const revokeFallback = (heads) => this.revokeKnown(heads, undefined, undefined, undefined, sweepCleanupFailures);
    const journalFailures = () => [...sweepRetirementFailures.values(), ...sweepCleanupFailures.values()];
    try {
      let refs = [];
      try {
        try {
          await this.evaluate('approval_reconcile', { action: 'reconcile' }, { sweepRetirementFailures, sweepCleanupFailures });
        }
        catch (error) {
          if (!error.scopedApproval) throw error;
          failures.push(error);
        }
        entries = await readQueue(this.adapter, this.repo, 'main');
        if (entries.length) {
          refs = await this.github.request('GET', `${this.base}/git/matching-refs/heads/gh-readonly-queue/main/`);
          if (!Array.isArray(refs)) throw new Error('Unknown approval-gate queue refs');
        }
      } catch (error) {
        const heads = sweepRetirementFailures.size
          ? this.checks.keys().filter((sha) => !sweepRetirementFailures.has(sha)) : undefined;
        try { await revokeFallback(heads); }
        catch (failure) {
          if (!sweepRetirementFailures.size && !sweepCleanupFailures.size) throw failure;
          failures.push(failure);
        }
        if (!sweepRetirementFailures.size && !sweepCleanupFailures.size) throw error;
        throw new AggregateError([error, ...journalFailures(), ...failures], 'Approval-gate reconciliation incomplete');
      }
      // One group's failed publication must not skip validation of later heads.
      const built = new Set();
      for (const entry of entries) {
        if (isUnbuiltQueueEntry(entry)) continue;
        const sha = entry?.headCommit?.oid;
        built.add(sha);
        if (sweepRetirementFailures.has(sha)) continue;
        try {
          const matches = refs.filter((ref) => ref.object?.sha === sha
            && ref.ref?.startsWith('refs/heads/gh-readonly-queue/main/'));
          if (matches.length !== 1) {
            await this.publish(sha, 'failure', 'Current synthetic queue ref could not be verified',
              typeof sha === 'string' && SHA.test(sha) ? { stage: 'resolve', reason: 'ref_unverified', group_head: sha } : undefined);
            continue;
          }
          await this.evaluate('merge_group', { action: 'checks_requested', merge_group: {
            head_sha: sha, base_sha: entry?.baseCommit?.oid, base_ref: 'refs/heads/main', head_ref: matches[0].ref,
          } });
        } catch (error) {
          if (!(error instanceof RevocationRetirementError)) {
            try { await revokeFallback([sha]); }
            catch (revocationError) { failures.push(revocationError); }
          }
          failures.push(error);
        }
      }
      // Queue data and refs are read separately. A known ref without a built
      // entry is unverified, not retired. Revoke it and keep its receipt.
      const unmatched = new Set();
      for (const ref of refs) {
        const sha = ref.object?.sha;
        if (ref.ref?.startsWith('refs/heads/gh-readonly-queue/main/')
          && this.checks.has(sha) && !built.has(sha) && !sweepRetirementFailures.has(sha)) unmatched.add(sha);
      }
      if (unmatched.size) {
        try { await revokeFallback(unmatched); }
        catch (error) { failures.push(error); }
      }
      complete = failures.length === 0 && sweepRetirementFailures.size === 0 && sweepCleanupFailures.size === 0;
      if (!complete) throw new AggregateError([...failures, ...journalFailures()], 'Approval-gate reconciliation incomplete');
    } finally {
      if (complete) for (const sha of this.checks.keys()) {
        // An empty queue skipped ref discovery, so it cannot retire a known group.
        if (this.observed.has(sha) || (!entries.length && this.isKnownSyntheticHead(sha))) continue;
        this.checks.delete(sha);
        this.dependencies.delete(sha);
        this.store?.run('DELETE FROM approval_gate_heads WHERE app_id=? AND repo=? AND head_sha=?',
          this.github.appId, this.github.repo, sha);
      }
      this.observed = null;
    }
  }
}
