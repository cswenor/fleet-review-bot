import { REVIEW_BOT } from './identity.mjs';
import { githubPriority, withGitHubPriority } from './github-budget.mjs';
import { githubRequestNotDispatched, pullResponse, responseArray, responseObject } from './github-app.mjs';
import { inspectPull, isUnbuiltQueueEntry, readQueue, runHoldCheck } from './hold-check.mjs';
import { setTimeout as sleep } from 'node:timers/promises';

export const APPROVAL_GATE = 'app-approval';
const SHA = /^[0-9a-f]{40}$/u;
const HEAD_CHANGED = 'PR head changed during evaluation; re-evaluating';
const QUEUE_REFS = 'refs/heads/gh-readonly-queue/main/';
const deferredSweep = (error) => ['github_budget_deferred', 'github_rate_limited'].includes(error?.code);
const isDismissal = (event, payload) => event === 'pull_request_review' && payload.action === 'dismissed';
const isHoldAddition = (event, payload) => event === 'pull_request' && payload.action === 'labeled' && payload.holdApplied === true;

// Only the deployed App's installation token publishes this check. Actions
// callers retain the generic hold-only status; no PR workflow is authority.
export class ApprovalGate {
  constructor({ github, store = null, now = Date.now, intervalMs = 300000, reviewer = REVIEW_BOT, wait = sleep, log = () => {} }) {
    this.github = github;
    this.store = store;
    this.now = now;
    this.intervalMs = intervalMs;
    this.nextAt = 0;
    this.sweep = { lastReturnedAt: null, failure: null };
    this.reviewer = reviewer;
    this.wait = wait;
    this.log = log;
    this.checks = new Map();
    this.dependencies = new Map();
    this.origins = new Map();
    this.unobservedSince = new Map();
    this.observed = null;
    let identity;
    for (const receipt of store?.all('SELECT * FROM approval_gate_heads WHERE app_id=? AND repo=?',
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
      if (receipt.origin !== null) this.origins.set(receipt.head_sha, receipt.origin);
      if (receipt.unobserved_since !== null) this.unobservedSince.set(receipt.head_sha, receipt.unobserved_since);
    }
    const [owner, repo] = github.repo.split('/');
    this.repo = { owner, repo };
    this.base = `/repos/${github.repo}`;
    const get = async (path, validateResponse = responseObject) =>
      ({ data: await github.request('GET', path, undefined, undefined, { validateResponse }) });
    this.adapter = {
      graphql: (query, variables, validatePage) => github.graphql(query, variables, undefined, validatePage),
      rest: {
        pulls: {
          get: ({ pull_number }) => get(`${this.base}/pulls/${pull_number}`, pullResponse),
          list: ({ page, per_page }, onInitialListFailure, validatePage = responseArray) => {
            const path = `${this.base}/pulls?state=open&per_page=${per_page}&page=${page}`;
            const request = get(path, validatePage);
            if (page !== 1 || !onInitialListFailure) return request;
            return request.catch((error) => {
              if (githubRequestNotDispatched(error, 'GET', path)) onInitialListFailure(error);
              throw error;
            });
          },
          listReviews: ({ pull_number, page, per_page }, validatePage) =>
            get(`${this.base}/pulls/${pull_number}/reviews?per_page=${per_page}&page=${page}`, validatePage),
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

  #stampOrigin(sha, origin) {
    if (origin === null || this.origins.get(sha) === origin) return;
    this.store?.run('UPDATE approval_gate_heads SET origin=? WHERE app_id=? AND repo=? AND head_sha=?',
      origin, this.github.appId, this.github.repo, sha);
    this.origins.set(sha, origin);
  }

  #observe(sha) {
    this.observed?.add(sha);
    if (!this.unobservedSince.has(sha)) return;
    this.store?.run('UPDATE approval_gate_heads SET unobserved_since=NULL WHERE app_id=? AND repo=? AND head_sha=?',
      this.github.appId, this.github.repo, sha);
    this.unobservedSince.delete(sha);
  }

  #forget(sha) {
    this.store?.run('DELETE FROM approval_gate_heads WHERE app_id=? AND repo=? AND head_sha=?',
      this.github.appId, this.github.repo, sha);
    this.checks.delete(sha);
    this.dependencies.delete(sha);
    this.origins.delete(sha);
    this.unobservedSince.delete(sha);
  }

  prune(cutoff) {
    for (const [sha, missingSince] of this.unobservedSince) {
      if (missingSince < cutoff) this.#forget(sha);
    }
  }

  // The origin records evaluation provenance, not current approval. Ordinary
  // writes and origin-less revocations cannot clear known group context.
  async publish(sha, state, description, diagnostic, origin = 'ordinary', receiptOnly = false) {
    if (diagnostic) {
      const { stage, reason, group_head, member_head } = diagnostic;
      this.log({ event: 'app_approval_group_failed', stage, reason, group_head, ...(member_head ? { member_head } : {}) });
      description += `. Stage: ${stage}; reason: ${reason}; group: ${group_head}${member_head ? `; member: ${member_head}` : ''}.`;
    }
    if (!SHA.test(sha)) throw new Error('Invalid approval-gate SHA');
    this.observed?.add(sha);
    // A PR-side denial must not erase the group's claim on the same check.
    if (state !== 'success' && origin === 'ordinary'
      && (this.#awaitsGroupVerification(sha) || this.#protectsSyntheticHead(sha))) origin = null;
    let existing = this.checks.get(sha);
    if (existing === undefined) {
      const inserted = this.store?.run('INSERT OR IGNORE INTO approval_gate_heads(app_id,repo,head_sha,origin) VALUES(?,?,?,?)',
        this.github.appId, this.github.repo, sha, origin);
      if (inserted?.changes && origin !== null) this.origins.set(sha, origin);
      // An unresolved write still belongs in future sweeps and retention.
      if (origin === 'unverified_synthetic') this.checks.set(sha, undefined);
    }
    // Record group context even if the check lookup or write fails.
    if (origin === 'unverified_synthetic') this.#stampOrigin(sha, origin);
    if (existing === undefined) {
      try {
        existing = await this.#findCheck(sha);
      } catch (error) {
        if (error.code === 'github_budget_deferred' && githubPriority() === 'presentation') return false;
        throw error;
      }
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
    this.#stampOrigin(sha, origin);
    return this.#writeCheck(sha, existing, state, description, receiptOnly);
  }

  async #findCheck(sha) {
    const path = `${this.base}/commits/${sha}/check-runs?check_name=${APPROVAL_GATE}&filter=all`;
    const checks = await this.github.paginate(path, 'check_runs');
    let latest = null;
    for (const check of checks) {
      if (check.name === APPROVAL_GATE && check.head_sha === sha
        && check.app?.id === Number(this.github.appId) && Number.isSafeInteger(check.id)
        && (!latest || check.id > latest.id)) latest = check;
    }
    return latest;
  }

  async #denyExistingGreen(sha) {
    let check = this.checks.get(sha);
    if (check === undefined) check = await this.#findCheck(sha);
    if (check?.status !== 'completed' || check.conclusion !== 'success') return;
    // A cold check may belong to a former queue group. Keep a receipt so
    // restarts remember the check without assigning its origin.
    this.store?.run('INSERT OR IGNORE INTO approval_gate_heads(app_id,repo,head_sha) VALUES(?,?,?)',
      this.github.appId, this.github.repo, sha);
    if (await this.#writeCheck(sha, check, 'failure', 'Live replacement PR head is held') === false) {
      throw new Error('Replacement hold revocation deferred');
    }
  }

  async #writeCheck(sha, existing, state, description, receiptOnly = false) {
    const pending = state === 'pending';
    const conclusion = state === 'success' ? 'success' : 'failure';
    if (!pending && existing?.status === 'completed' && existing.conclusion === conclusion) return;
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
      const validateResponse = (receipt) => {
        if (!Number.isSafeInteger(receipt?.id) || receipt.head_sha !== sha
          || receipt.app?.id !== Number(this.github.appId) || receipt.name !== APPROVAL_GATE
          || receipt.status !== body.status || (!pending && receipt.conclusion !== conclusion)) {
          throw new Error('Approval-gate publication unconfirmed');
        }
        return receipt;
      };
      const receipt = await this.github.request(method, path, body, undefined,
        { receiptRevocation: receiptOnly && method === 'PATCH', validateResponse });
      this.checks.set(sha, receipt);
      this.store?.run('UPDATE approval_gate_heads SET check_run_id=?,conclusion=? WHERE app_id=? AND repo=? AND head_sha=?',
        receipt.id, pending ? null : conclusion, this.github.appId, this.github.repo, sha);
    } catch (error) {
      if (error.code === 'github_budget_deferred' && githubPriority() === 'presentation'
        && githubRequestNotDispatched(error, method, path)) {
        // An unsent receipt-only write must not force a higher-priority read later.
        if (existing) this.store?.run(
          'UPDATE approval_gate_heads SET check_run_id=?,conclusion=? WHERE app_id=? AND repo=? AND head_sha=?',
          existing.id, ['success', 'failure'].includes(existing.conclusion) ? existing.conclusion : null,
          this.github.appId, this.github.repo, sha);
        return false;
      }
      this.checks.set(sha, undefined); // Reconcile an ambiguous write by reading.
      throw error;
    }
  }

  remember(sha, members) {
    // Membership is revocation evidence only, never cached approval authority.
    // Retain the union for a SHA if queue positions change on a later read.
    const previous = this.dependencies.get(sha) ?? [];
    const dependencies = [...new Map([...previous, ...members].map((member) =>
      [`${member.number}:${member.head}`, member])).values()];
    this.store?.run(`INSERT INTO approval_gate_heads(app_id,repo,head_sha,dependencies_json) VALUES(?,?,?,?)
      ON CONFLICT(app_id,repo,head_sha) DO UPDATE SET dependencies_json=excluded.dependencies_json`,
    this.github.appId, this.github.repo, sha, JSON.stringify(dependencies));
    this.dependencies.set(sha, dependencies);
  }

  isKnownSyntheticHead(sha) {
    return this.origins.get(sha) === 'verified_synthetic';
  }

  #awaitsGroupVerification(sha) {
    const origin = this.origins.get(sha);
    return origin === 'unverified_synthetic' || (origin === undefined && this.checks.has(sha));
  }

  #protectsSyntheticHead(sha) {
    return this.isKnownSyntheticHead(sha) || Boolean(this.dependencies.get(sha)?.length);
  }

  affectedPull(number, head) {
    return new Set([...this.checks.keys()].filter((sha) => {
      const members = this.dependencies.get(sha);
      return sha === head || !members || members.some((member) => member.number === number || member.head === head);
    }).concat(SHA.test(head) ? [head] : []));
  }

  async evaluate(eventName, payload, {
    noteBlockedPullHead, signedVeto, nativeBlock, onPullHeadChanged, onLiveReplacement, onHeadVerified, onInitialListFailure,
    onEvaluationError, onComplete,
  } = {}) {
    let failed = false;
    let groupVerified = false;
    const incomplete = [];
    const core = { setFailed: () => { failed = true; }, error: (_message, pull) => { incomplete.push(pull); } };
    const pass = await runHoldCheck({ github: this.adapter, onInitialListFailure, onEvaluationError, onComplete,
      context: { repo: this.repo, eventName, payload }, core,
      reviewApp: this.reviewer.login.slice(0, -'[bot]'.length),
      isKnownSyntheticHead: (sha) => this.#protectsSyntheticHead(sha),
      noteBuiltDenial: (sha) => {
        if (!this.#protectsSyntheticHead(sha)) this.#stampOrigin(sha, 'unverified_synthetic');
      },
      noteBlockedPullHead, signedVeto, nativeBlock, onPullHeadChanged, onLiveReplacement,
      publishStatus: async (sha, state, description, diagnostic, synthetic, confirmedVeto) => {
        if (state === 'pending' || eventName === 'merge_group' || synthetic) this.#observe(sha);
        let origin;
        if (eventName === 'merge_group') {
          origin = groupVerified ? 'verified_synthetic' : 'unverified_synthetic';
        } else {
          // A pending check or earlier failure alone does not classify the SHA.
          const ordinary = this.origins.get(sha) === 'ordinary' && this.dependencies.get(sha)?.length === 0;
          if (synthetic || (confirmedVeto && !ordinary && !this.#protectsSyntheticHead(sha))) {
            return this.publish(sha, state, description, diagnostic, 'unverified_synthetic');
          }
          if (state === 'pending' && (this.#awaitsGroupVerification(sha) || this.#protectsSyntheticHead(sha))) return;
          if (state === 'success') {
            // Apply the new fence only at publication, after drift and revocation handling.
            if (this.#awaitsGroupVerification(sha)) {
              failed = true;
              return this.publish(sha, 'failure', 'Queue membership unverified; merge-group evaluation required', undefined, null);
            }
            this.remember(sha, []);
          }
        }
        const published = await this.publish(sha, state, description, diagnostic, origin);
        if (state === 'success' && published !== false) onHeadVerified?.(sha);
        return published;
      },
      rememberGroup: (sha, members) => {
        this.remember(sha, members.map((member) => ({ number: member.pullRequest.number, head: member.pullRequest.headRefOid })));
        groupVerified = true;
      },
      settleGroup: async (resolve) => {
        for (const delay of [250, 1000, 2000, 4000, null]) {
          try { return await resolve(); }
          catch (error) {
            if (delay === null) throw error;
            await this.wait(delay);
          }
        }
      } });
    if (incomplete.length) {
      const heads = new Set(incomplete.flatMap((pull) => pull
        ? [...this.affectedPull(pull.number, pull.head)] : [...this.checks.keys()]));
      await this.revokeKnown(heads);
      const error = new Error('Approval-gate membership or revocation incomplete');
      error.scopedApproval = incomplete.every(Boolean);
      throw error;
    }
    return pass && !failed;
  }

  #observeReplacement(sha, notePersistenceFault) {
    // A failed reset keeps the old clock without blocking denial.
    try { this.#observe(sha); }
    catch (error) {
      notePersistenceFault?.(error);
      this.log({ event: 'app_approval_drift_retention_reset_failed', head: sha });
    }
  }

  isSignedRevocation(event, payload) {
    return payload?.repository?.full_name === this.github.repo
      && (isDismissal(event, payload) || isHoldAddition(event, payload));
  }

  async delivery(event, payload, chargeRevocationAttempt, bound) {
    if (payload.repository?.full_name !== this.github.repo) return;
    let receipt;
    let complete = false;
    let persistenceFault;
    const notePersistenceFault = bound && ((error) => {
      if (error?.code === 'ERR_SQLITE_ERROR') persistenceFault ??= error;
    });
    let number;
    let head = payload.pull_request?.head?.sha;
    let blockedPull = false;
    let nativeDeniedHead;
    let unapprovedPull;
    let changedHead;
    let lateChangedHead;
    let receiptRevocationError;
    const noteChangedHead = (sha) => {
      changedHead = sha;
      this.#observeReplacement(sha, notePersistenceFault);
    };
    const recordReceiptError = (error, supplemental) => {
      if (!error) return;
      notePersistenceFault?.(error);
      if (supplemental) {
        this.log({ event: 'app_approval_receipt_revocation_incomplete', pr: number, head });
      } else {
        receiptRevocationError ??= error;
      }
    };
    try {
      if (event === 'merge_group' && payload.action === 'checks_requested') {
        await this.evaluate('merge_group', payload);
      } else if ((event === 'pull_request_review' && ['submitted', 'edited', 'dismissed'].includes(payload.action))
        || (event === 'pull_request' && ['opened', 'reopened', 'synchronize', 'edited', 'labeled', 'unlabeled',
          'ready_for_review', 'converted_to_draft'].includes(payload.action))) {
        // A delayed webhook is only a PR identity hint: fetch its current head.
        number = payload.pull_request?.number ?? payload.number;
        if (!Number.isSafeInteger(number) || number < 1) throw new Error('Missing approval-gate PR identity');
        const dismissed = isDismissal(event, payload);
        const held = isHoldAddition(event, payload);
        const nativeAction = event === 'pull_request' && ['converted_to_draft', 'edited'].includes(payload.action);
        const path = `${this.base}/pulls/${number}`;
        let pr;
        try {
          pr = await this.github.request('GET', path, undefined, undefined,
            { onDispatch: chargeRevocationAttempt, validateResponse: pullResponse });
        } catch (error) {
          // Classify only the first live lookup, before fallback can replace its error.
          if (chargeRevocationAttempt && githubRequestNotDispatched(error, 'GET', path)
            && (error.serverBackoff || error.code === 'github_rate_limited')) return false;
          throw error;
        }
        chargeRevocationAttempt?.();
        if (nativeAction && pr?.number !== number) throw new Error('Mismatched approval-gate PR identity');
        head = pr?.head?.sha ?? head;
        if (bound) {
          receipt = { pr: pr?.number, head: pr?.head?.sha, kind: 'incomplete' };
          if (receipt.pr !== number || receipt.pr !== bound.pr || !SHA.test(receipt.head)) return receipt;
          // The scheduler may confirm a stale event independently. A Gate
          // evaluation of the alternate SHA says nothing about the bound SHA.
          if (receipt.head !== bound.head) return { ...receipt, kind: 'different-head' };
          if (pr.state === 'closed') return { ...receipt, kind: 'closed' };
        }
        if (pr.state === 'open') {
          await this.evaluate('pull_request_target', { action: 'edited', pull_request: pr }, {
            signedVeto: dismissed || held,
            noteBlockedPullHead: dismissed || held ? (reviewedPull) => {
              blockedPull = true;
              unapprovedPull = reviewedPull;
            } : undefined,
            nativeBlock: nativeAction ? { action: payload.action, notify: (sha) => {
              nativeDeniedHead = sha;
              blockedPull = true;
            } } : undefined,
            onPullHeadChanged: noteChangedHead,
            onEvaluationError: notePersistenceFault,
            onComplete: bound && (() => { complete = true; }),
          });
          if (persistenceFault) throw persistenceFault;
        }
      }
    } catch (error) {
      notePersistenceFault?.(error);
      chargeRevocationAttempt?.(); // Ordinary failures still count before fallback runs.
      try {
        if (event === 'merge_group') {
          await this.revokeKnown([payload.merge_group?.head_sha].filter((sha) => SHA.test(sha)), 'unverified_synthetic');
        } else {
          await this.revokeKnown(this.affectedPull(number, head));
        }
      } catch (cleanupError) {
        notePersistenceFault?.(cleanupError);
        throw cleanupError;
      }
      throw error;
    } finally {
      if (blockedPull || changedHead) {
        const nativeDenial = nativeDeniedHead !== undefined;
        // Visible groups and queue-error fallback retain their normal priority.
        const listedAtHead = (member) => member.number === number && member.head === head;
        const confirmListed = unapprovedPull !== undefined
          && this.dependencies.values().some((members) => members?.some(listedAtHead));
        const failChangedHead = async (sha) => {
          if (await this.publish(sha, 'failure', HEAD_CHANGED) === false) {
            throw new Error('Changed PR head revocation deferred');
          }
        };
        try {
          if (confirmListed) {
            const current = await withGitHubPriority('presentation',
              () => this.confirmReceiptPull(unapprovedPull, number, head, noteChangedHead));
            if (current?.head.sha === head) unapprovedPull = undefined;
          }
          if (changedHead) await failChangedHead(changedHead);
        } catch (error) {
          notePersistenceFault?.(error);
          receiptRevocationError = error;
        }
        try {
          // A live draft/Gate veto belongs to the PR, including receipts from before a push.
          const listed = (members) => members?.some(changedHead || nativeDenial
            ? (member) => member.number === number : listedAtHead);
          await withGitHubPriority('presentation', async () => {
            if (changedHead || unapprovedPull === undefined) {
              const { deferred, error } = await this.revokeReceiptGroups(number, head, listed, notePersistenceFault);
              // Native receipt-only misses belong to the live sweep, not delivery replay.
              recordReceiptError(error, nativeDenial && !changedHead);
              if (deferred) return;
            }
            if (!blockedPull) return;

            // Additional reads and writes must not take budget from existing revocations.
            const sharedHead = nativeDeniedHead ?? head;
            const sharedOnly = (members) => members?.some((member) => member.head === sharedHead) && !listed(members);
            if (unapprovedPull !== undefined) {
              if (confirmListed || !this.dependencies.values().some(sharedOnly)) return;
              const current = await this.confirmReceiptPull(unapprovedPull, number, head,
                (sha) => {
                  lateChangedHead = sha;
                  this.#observeReplacement(sha, notePersistenceFault);
                });
              if (current?.head.sha !== head) return;
            }
            const { error } = await this.revokeReceiptGroups(number, sharedHead, sharedOnly, notePersistenceFault);
            recordReceiptError(error, nativeDenial);
          });
          // Shared-only drift invalidates the replacement PR head, not the old peer group.
          if (lateChangedHead && lateChangedHead !== changedHead) await failChangedHead(lateChangedHead);
        } catch (error) {
          notePersistenceFault?.(error);
          receiptRevocationError ??= error;
        }
      }
      if (persistenceFault) throw persistenceFault;
    }
    if (receiptRevocationError) throw receiptRevocationError;
    if (bound) {
      if (!receipt) return { kind: 'incomplete' };
      if (changedHead || lateChangedHead) receipt.kind = 'drift';
      else if (complete) receipt.kind = 'complete';
      return receipt;
    }
  }

  async confirmReceiptPull(reviewedPull, number, head, observeDrift) {
    try {
      // A complete review list does not prove that the PR still shares this head.
      const current = await this.github.request('GET', `${this.base}/pulls/${reviewedPull}`, undefined, undefined,
        { validateResponse: pullResponse });
      if (current?.number === reviewedPull && SHA.test(current.head?.sha)) {
        if (reviewedPull === number && current.head.sha !== head
          && (current.state === 'open' || current.state === 'closed')) observeDrift?.(current.head.sha);
        if (current.state === 'open') return current;
      }
    } catch (error) {
      this.log({ event: error.code === 'github_budget_deferred'
        ? 'app_approval_receipt_revocation_deferred' : 'app_approval_receipt_review_head_unverified', pr: number, head });
    }
  }

  async revokeReceiptGroups(number, head, matches, notePersistenceFault) {
    let failed = false;
    let deferred = false;
    for (const [sha, members] of this.dependencies) {
      if (!matches(members)) continue;
      try {
        if (await this.publish(sha, 'failure', 'Queue approval or hold authority blocked; re-evaluation required',
          undefined, 'unverified_synthetic', true) === false) {
          this.log({ event: 'app_approval_receipt_revocation_deferred', pr: number, head });
          deferred = true;
          break;
        }
      } catch (error) {
        notePersistenceFault?.(error);
        failed = true;
      }
    }
    return {
      deferred,
      error: failed ? new Error('Known approval-gate authority could not be fully revoked') : undefined,
    };
  }

  async revokeKnown(heads = this.checks.keys(), syntheticOrigin = null) {
    let failed = false;
    let persistenceFault;
    for (const sha of [...heads]) {
      const origin = syntheticOrigin ?? (this.checks.has(sha) || this.origins.has(sha) ? null : 'ordinary');
      try { await this.publish(sha, 'failure', 'Live approval membership unavailable; prior authority revoked', undefined, origin); }
      catch (error) {
        if (error?.code === 'ERR_SQLITE_ERROR') persistenceFault ??= error;
        failed = true;
      }
    }
    if (persistenceFault) throw persistenceFault;
    if (failed) throw new Error('Known approval-gate authority could not be fully revoked');
  }

  deferSweep(reason) {
    if (this.now() >= this.nextAt) this.sweep = { lastReturnedAt: this.sweep.lastReturnedAt, failure: 'deferred', reason };
  }

  async reconcile() {
    if (this.now() < this.nextAt) return;
    this.nextAt = this.now() + this.intervalMs;
    let until;
    let failure;
    const heldReplacements = new Set();
    try {
      try {
        await this.#reconcileDue((error) => {
          if (error.code === 'github_budget_deferred') until = error.serverBackoffUntil;
        }, (pull) => {
          this.#observeReplacement(pull.head.sha);
          if (pull.state === 'open' && typeof pull.base?.ref === 'string'
            && !inspectPull(pull, { number: pull.number, base: pull.base.ref }).gate.pass) {
            heldReplacements.add(pull.head.sha);
          }
        }, (sha) => heldReplacements.delete(sha));
      } catch (error) {
        failure = error;
      }
      // Spend the sweep's budget on existing denials first. A failed
      // listed-head write must not discard a hold already confirmed on its replacement.
      for (const sha of heldReplacements) {
        try { await this.#denyExistingGreen(sha); }
        catch (error) { failure ??= error; }
      }
      if (failure) throw failure;
    } catch (error) {
      this.sweep = { lastReturnedAt: this.sweep.lastReturnedAt,
        failure: until || deferredSweep(error) || this.now() < this.github.retryAt ? 'deferred' : 'error',
        ...(until ? { reason: 'github_ledger_backoff', until } : {}) };
      throw error;
    }
    this.sweep = { lastReturnedAt: this.now(), failure: null };
  }

  async #reconcileDue(onInitialListFailure, onLiveReplacement, onHeadVerified) {
    this.observed = new Set();
    let complete = false;
    let entries;
    const failures = [];
    try {
      let refs = [];
      try {
        try {
          await this.evaluate('approval_reconcile', { action: 'reconcile' }, {
            onInitialListFailure, onLiveReplacement, onHeadVerified,
          });
        } catch (error) {
          if (!error.scopedApproval) throw error;
          failures.push(error);
        }
        entries = await readQueue(this.adapter, this.repo, 'main');
        if (entries.length) {
          refs = await this.github.request('GET', `${this.base}/git/matching-refs/heads/gh-readonly-queue/main/`);
          if (!Array.isArray(refs)) throw new Error('Unknown approval-gate queue refs');
        }
      } catch (error) {
        await this.revokeKnown();
        throw error;
      }
      // One group's failed publication must not skip validation of later heads.
      const built = new Set();
      for (const entry of entries) {
        if (isUnbuiltQueueEntry(entry)) continue;
        const sha = entry?.headCommit?.oid;
        built.add(sha);
        this.#observe(sha);
        try {
          const matches = refs.filter((ref) => ref.object?.sha === sha
            && ref.ref?.startsWith('refs/heads/gh-readonly-queue/main/'));
          if (matches.length !== 1) {
            await this.publish(sha, 'failure', 'Current synthetic queue ref could not be verified',
              typeof sha === 'string' && SHA.test(sha) ? { stage: 'resolve', reason: 'ref_unverified', group_head: sha } : undefined,
              'unverified_synthetic');
            continue;
          }
          await this.evaluate('merge_group', { action: 'checks_requested', merge_group: {
            head_sha: sha, base_sha: entry?.baseCommit?.oid, base_ref: 'refs/heads/main', head_ref: matches[0].ref,
          } }, { onHeadVerified });
        } catch (error) {
          try { await this.revokeKnown([sha], 'unverified_synthetic'); }
          catch (revocationError) { failures.push(revocationError); }
          failures.push(error);
        }
      }
      // Queue data and refs are read separately. A known ref without a built
      // entry is unverified, not retired. Revoke it and keep its receipt.
      const unmatched = new Set();
      for (const ref of refs) {
        const sha = ref.object?.sha;
        if (ref.ref?.startsWith('refs/heads/gh-readonly-queue/main/')
          && this.checks.has(sha) && !built.has(sha)) {
          this.#observe(sha);
          unmatched.add(sha);
        }
      }
      if (unmatched.size) {
        try { await this.revokeKnown(unmatched, 'unverified_synthetic'); }
        catch (error) { failures.push(error); }
      }
      complete = failures.length === 0;
      if (failures.length) throw new AggregateError(failures, 'Approval-gate reconciliation incomplete');
    } finally {
      if (complete) for (const sha of this.checks.keys()) {
        if (this.observed.has(sha)) continue;
        // An unresolved group may still be propagating. Start the existing
        // retention window on the first complete sweep that cannot see it.
        if (this.origins.get(sha) === 'unverified_synthetic') {
          if (!this.unobservedSince.has(sha)) {
            const now = this.now();
            this.store?.run('UPDATE approval_gate_heads SET unobserved_since=? WHERE app_id=? AND repo=? AND head_sha=?',
              now, this.github.appId, this.github.repo, sha);
            this.unobservedSince.set(sha, now);
          }
          continue;
        }
        // An empty queue skipped ref discovery, so it cannot retire a known group.
        if (!entries.length && this.#protectsSyntheticHead(sha)) continue;
        this.#forget(sha);
      }
      this.observed = null;
    }
  }
}
