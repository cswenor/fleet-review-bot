import { mergeGate } from './merge-gate.mjs';

const SHA = /^[0-9a-f]{40}$/u;
const MAX_PAGES = 100;
const requireData = (condition, message) => {
  if (!condition) throw new Error(message);
};

export function isUnbuiltQueueEntry(entry) {
  return entry?.state === 'QUEUED' && entry.headCommit === null;
}

// Queue entry baseCommit is not a documented membership chain. Inspect the
// conservative complete queue prefix through the uniquely matching group head.
// Only explicitly unbuilt entries after that prefix may lack synthetic commits.
// Earlier entries still count even when their baseCommit is shared.
export function groupMembers(group, entries) {
  requireData(SHA.test(group?.head_sha) && SHA.test(group?.base_sha), 'Unknown group SHA');
  requireData(Array.isArray(entries) && entries.length > 0, 'Empty merge queue');
  requireData(group.head_sha !== group.base_sha, 'Empty merge group');
  const target = entries.find((entry) => entry?.headCommit?.oid === group.head_sha);
  requireData(target, 'Unknown synthetic queue head');
  const heads = new Set();
  const numbers = new Set();
  for (const entry of entries) {
    requireData(Number.isSafeInteger(entry?.pullRequest?.number) && entry.pullRequest.number > 0
      && SHA.test(entry.pullRequest.headRefOid)
      && Number.isSafeInteger(entry.position) && entry.position > 0, 'Incomplete queue entry');
    requireData(!numbers.has(entry.pullRequest.number), 'Ambiguous queue entries');
    numbers.add(entry.pullRequest.number);
    if (entry.position > target.position && isUnbuiltQueueEntry(entry)) continue;
    requireData(SHA.test(entry.headCommit?.oid) && SHA.test(entry.baseCommit?.oid), 'Incomplete queue entry');
    requireData(!heads.has(entry.headCommit.oid), 'Ambiguous queue entries');
    heads.add(entry.headCommit.oid);
  }
  const members = entries.filter((entry) => entry.position <= target.position)
    .sort((a, b) => a.position - b.position);
  requireData(members.length === target.position
    && members.every((entry, index) => entry.position === index + 1), 'Partial or noncontiguous queue prefix');
  requireData(members.some((entry) => entry.baseCommit.oid === group.base_sha)
    || members.slice(0, -1).some((entry) => entry.headCommit.oid === group.base_sha), 'Unknown synthetic group base');
  return members;
}

const isLivePull = (pr, { number, base }) => pr?.number === number && pr.state === 'open' && pr.base?.ref === base
  && SHA.test(pr.head?.sha) && typeof pr.draft === 'boolean'
  && (pr.body === null || typeof pr.body === 'string')
  && Array.isArray(pr.labels) && pr.labels.every((label) => typeof label?.name === 'string');

export function inspectPull(pr, { number, head, base }) {
  requireData(isLivePull(pr, { number, base }), 'Unknown live PR data');
  requireData(!head || pr.head.sha === head, 'Stale event head');
  const gate = mergeGate(pr);
  return { pass: !pr.draft && gate.pass, sha: pr.head.sha, number, gate };
}

const QUEUE_QUERY = `query($owner:String!,$repo:String!,$branch:String!,$after:String) {
  repository(owner:$owner,name:$repo) {
    mergeQueue(branch:$branch) {
      entries(first:100,after:$after) {
        totalCount pageInfo { hasNextPage endCursor }
        nodes { position state baseCommit { oid } headCommit { oid } pullRequest { number headRefOid } }
      }
    }
  }
}`;

export async function readQueue(github, repo, branch, observePage) {
  const entries = [];
  const cursors = new Set();
  let after = null;
  let count;
  for (let page = 0; page < MAX_PAGES; page++) {
    const data = await github.graphql(QUEUE_QUERY, { ...repo, branch, after });
    if (data?.repository?.mergeQueue === null) {
      requireData(page === 0, 'Queue disappeared during pagination');
      return [];
    }
    const connection = data?.repository?.mergeQueue?.entries;
    requireData(connection && Number.isSafeInteger(connection.totalCount) && connection.totalCount >= 0
      && Array.isArray(connection.nodes) && typeof connection.pageInfo?.hasNextPage === 'boolean', 'Unknown queue page');
    requireData(connection.nodes.every(Boolean), 'Queue changed or partial page');
    // A valid page can give deny-only evidence even if the full queue cannot be verified.
    observePage?.(connection.nodes);
    count ??= connection.totalCount;
    requireData(count === connection.totalCount, 'Queue changed or partial page');
    entries.push(...connection.nodes);
    requireData(entries.length <= count, 'Inconsistent queue count');
    if (!connection.pageInfo.hasNextPage) {
      requireData(entries.length === count, 'Truncated queue membership');
      return entries;
    }
    after = connection.pageInfo.endCursor;
    requireData(connection.nodes.length > 0 && typeof after === 'string' && after && !cursors.has(after), 'Invalid queue pagination');
    cursors.add(after);
  }
  throw new Error('Queue pagination limit exceeded');
}

function snapshot(members) {
  // groupMembers returns the prefix in position order. State transitions on
  // its built entries don't change membership.
  return JSON.stringify(members, (key, value) => key === 'state' ? undefined : value);
}

export async function runHoldCheck({ github, context, core, reviewApp = '', publishStatus, noteBlockedPullHead,
  onPullHeadChanged, onDriftEvidence, onLiveSelectionComplete, recordDenials,
  settleGroup = (resolve) => resolve(), rememberGroup = () => {},
  isKnownSyntheticHead = () => false }) {
  if (context.eventName === 'approval_reconcile') {
    // Only the independently deployed App invokes this sweep, never a
    // PR-controlled workflow. All authority comes from fresh live API reads.
    const pulls = [];
    const seen = new Set();
    try {
      requireData(context.payload?.action === 'reconcile', 'Unsupported approval reconcile');
      let complete = false;
      for (let page = 1; page <= MAX_PAGES; page++) {
        const { data } = await github.rest.pulls.list({ ...context.repo, state: 'open', per_page: 100, page });
        requireData(Array.isArray(data) && data.length <= 100, 'Unknown review-signal PR page');
        for (const pr of data) {
          requireData(Number.isSafeInteger(pr?.number) && !seen.has(pr.number), 'Unknown review-signal membership');
          seen.add(pr.number);
          pulls.push(pr);
        }
        if (data.length < 100) { complete = true; break; }
      }
      requireData(complete, 'Review-signal PR pagination limit exceeded');
      let pass = true;
      for (const pr of pulls) {
        const result = await runHoldCheck({ github, core, reviewApp, publishStatus, isKnownSyntheticHead,
          context: { ...context, eventName: 'pull_request_target', payload: { action: 'edited', pull_request: pr } } });
        pass = result && pass;
      }
      return pass;
    } catch (error) {
      core.error(error.message);
      return false;
    }
  }
  const repo = context.repo;
  const event = context.payload;
  const group = event.merge_group;
  const pull = event.pull_request;
  const target = group?.head_sha ?? pull?.head?.sha;
  requireData(SHA.test(target), 'Missing event target SHA');
  const status = async (sha, state, description, diagnostic) => {
    requireData(SHA.test(sha), 'Invalid status SHA');
    if (publishStatus) return publishStatus(sha, state, description, diagnostic);
    await github.rest.repos.createCommitStatus({ ...repo, sha, state, context: 'merge-gate', description,
      target_url: `${context.serverUrl ?? 'https://github.com'}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}` });
  };
  let reviewer;
  const resolveReviewer = async () => {
    if (!reviewApp || reviewer) return;
    const login = `${reviewApp}[bot]`;
    const { data } = await github.rest.users.getByUsername({ username: login });
    requireData(data?.login === login && data.type === 'Bot' && Number.isSafeInteger(data.id)
      && data.id > 0 && data.html_url === `https://github.com/apps/${reviewApp}`, 'Unknown Review App identity');
    reviewer = { id: data.id, login };
  };
  let pullHeadBlocked = false;
  let deniedBy;
  let unapprovedPull;
  let headChanged = false;
  const noteHeadChange = (number, sha) => {
    if (!onPullHeadChanged || number !== pull.number || !SHA.test(sha) || sha === target) return;
    headChanged = true;
    onPullHeadChanged(sha, takeVisibleHeads());
  };
  const confirmDrift = (number, sha) => {
    if (onDriftEvidence && number === pull.number && SHA.test(sha) && sha !== target) onDriftEvidence(sha);
  };
  const observeLiveHead = (candidate) => {
    if (candidate?.state === 'open' || candidate?.state === 'closed') {
      noteHeadChange(candidate.number, candidate.head?.sha);
    }
  };
  const observeQueuePage = onPullHeadChanged && ((entries) => {
    for (const { pullRequest } of entries) noteHeadChange(pullRequest?.number, pullRequest?.headRefOid);
  });
  const matchesMemberHead = (number, expected, actual) => {
    if (expected === actual) return true;
    // A validated mismatch denies the synthetic check, never the member SHA.
    recordDenials?.([target], number, false, true);
    return false;
  };
  const inspectAuthorityPull = (candidate, expected) => {
    const checkLiveBase = noteBlockedPullHead && expected.head === target && typeof candidate?.base?.ref === 'string';
    const driftedMember = group && expected.head && candidate?.head?.sha !== expected.head;
    const result = inspectPull(candidate, driftedMember ? { ...expected, head: undefined }
      : checkLiveBase ? { ...expected, base: candidate.base.ref } : expected);
    if (driftedMember) requireData(matchesMemberHead(result.number, expected.head, result.sha), 'Stale event head');
    if (!result.pass) {
      deniedBy = result.number;
      const firstHeadVeto = result.sha === target && !pullHeadBlocked;
      pullHeadBlocked ||= result.sha === target;
      if (group || firstHeadVeto) recordDenials?.([target], result.number, firstHeadVeto, true, takeVisibleHeads());
    }
    if (checkLiveBase) requireData(candidate.base.ref === expected.base, 'Live PR base changed');
    return result;
  };
  const requireApproval = async (number, sha) => {
    if (!reviewer) return;
    let latest;
    let complete = false;
    const seen = new Set();
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { data } = await github.rest.pulls.listReviews({ ...repo, pull_number: number, per_page: 100, page });
      requireData(Array.isArray(data) && data.length <= 100, 'Unknown review page');
      for (const review of data) {
        requireData(Number.isSafeInteger(review?.id) && !seen.has(review.id), 'Unknown or repeated review');
        seen.add(review.id);
        if (review.user?.id !== reviewer.id || review.user?.login !== reviewer.login
          || review.user?.type !== 'Bot'
          || !['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state)) continue;
        const time = Date.parse(review.submitted_at);
        requireData(Number.isFinite(time) && SHA.test(review.commit_id), 'Unknown App review authority');
        if (!latest || time > latest.time || (time === latest.time && review.id > latest.review.id)) {
          latest = { time, review };
        }
      }
      if (data.length < 100) { complete = true; break; }
    }
    requireData(complete, 'Review pagination limit exceeded');
    const approved = latest?.review.state === 'APPROVED' && latest.review.commit_id === sha;
    if (!approved) {
      if (sha === target) unapprovedPull = number;
      deniedBy = number;
      recordDenials?.([target], number, false, true, takeVisibleHeads());
    }
    requireData(approved, 'Missing configured Review App exact-head approval');
  };
  let stage = 'setup';
  let reason = 'evaluation_failed';
  let memberHead;
  const livePull = async (number, head, base) => {
    const { data } = await github.rest.pulls.get({ ...repo, pull_number: number });
    if (onPullHeadChanged && data?.number === number) {
      observeLiveHead(data);
      if (data.state === 'open' || data.state === 'closed') confirmDrift(number, data.head?.sha);
    }
    const result = inspectAuthorityPull(data, { number, head, base });
    await requireApproval(number, result.sha);
    if (reviewer && group) {
      const shared = await sharedHeadPulls(head, { number, base });
      const present = shared.pulls.some((candidate) => candidate.number === number);
      const pass = present && shared.pulls.every((candidate) => candidate.pass);
      if (present && !pass) reason = 'member_blocked';
      requireData(pass, 'A PR sharing a queue member head lacks authority');
    }
    return result;
  };
  const sharedHeadPulls = async (sharedHead = target, member) => {
    const results = [];
    const numbers = new Set();
    const bases = new Set();
    let listedDrift;
    for (let page = 1; page <= MAX_PAGES; page++) {
      const { data } = await github.rest.pulls.list({ ...repo, state: 'open', per_page: 100, page });
      requireData(Array.isArray(data) && data.length <= 100, 'Unknown open PR page');
      // Record deny-only observations before validating the membership snapshot.
      if (onPullHeadChanged) for (const candidate of data) observeLiveHead(candidate);
      const first = results.length;
      let unsupportedBase = false;
      for (const candidate of data) {
        requireData(Number.isSafeInteger(candidate?.number) && !numbers.has(candidate.number)
          && SHA.test(candidate.head?.sha) && typeof candidate.base?.ref === 'string', 'Unknown open PR membership');
        numbers.add(candidate.number);
        bases.add(candidate.base.ref);
        if (onDriftEvidence && candidate.number === pull.number && candidate.state === 'open') listedDrift = candidate.head.sha;
        if (candidate.head.sha === sharedHead) {
          unsupportedBase ||= Boolean(reviewer) && candidate.base.ref !== 'main';
          results.push(inspectAuthorityPull(candidate,
            { number: candidate.number, head: sharedHead, base: candidate.base.ref }));
        } else if (member && isLivePull(candidate, member)) {
          // Correlate drift before the SHA filter discards the member. Keep
          // listing, review, and membership validation unchanged.
          matchesMemberHead(member.number, sharedHead, candidate.head.sha);
        }
      }
      // Check the page's hold metadata before rejecting its base or reading reviews.
      requireData(!unsupportedBase, 'Shared head includes an unsupported App base branch');
      for (let i = first; i < results.length; i++) await requireApproval(results[i].number, sharedHead);
      if (data.length < 100) {
        if (listedDrift !== undefined) confirmDrift(pull.number, listedDrift);
        return { pulls: results.sort((a, b) => a.number - b.number), bases: [...bases].sort() };
      }
    }
    throw new Error('Open PR pagination limit exceeded');
  };
  const confirmQueuedDrift = (entries) => {
    if (!onDriftEvidence) return;
    let matched;
    for (const { pullRequest } of entries) {
      if (pullRequest?.number !== pull.number) continue;
      if (matched) return;
      matched = pullRequest;
    }
    if (matched) confirmDrift(matched.number, matched.headRefOid);
  };
  const affectedHeads = (entries) => {
    const heads = new Set();
    for (const entry of entries) {
      if (!isUnbuiltQueueEntry(entry) && (!reviewApp
        || groupMembers({ head_sha: entry?.headCommit?.oid, base_sha: entry?.baseCommit?.oid }, entries)
          .some((member) => member.pullRequest.number === pull.number || member.pullRequest.headRefOid === target))) {
        heads.add(entry?.headCommit?.oid);
      }
    }
    return heads;
  };
  let visibleHeads;
  let checkedVisiblePrefix = false;
  let useDriftSnapshot = false;
  let mainEntries;
  let base;
  const takeVisibleHeads = () => {
    if (checkedVisiblePrefix || !mainEntries || !recordDenials
      || (deniedBy === undefined && (!headChanged || isKnownSyntheticHead(target)))) return;
    checkedVisiblePrefix = true;
    try {
      visibleHeads = affectedHeads(mainEntries);
    } catch {
      // The completed read may still contain an inconsistent built prefix.
      // It proves no affected group set. Keep the final live read and let the
      // ordinary failure path report validation failures in its own snapshot.
    }
    return visibleHeads;
  };
  let preflightError;
  try {
    requireData(typeof reviewApp === 'string' && (!reviewApp
      || /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/u.test(reviewApp)), 'Invalid Review App slug');
    if (noteBlockedPullHead && !group) {
      // The App passes its live PR read. Commit an already-known veto before
      // any pending-check I/O, but keep the pending/failure publication order.
      requireData(context.eventName === 'pull_request_target' && Number.isSafeInteger(pull?.number)
        && typeof pull.base?.ref === 'string', 'Unsupported or incomplete PR event');
      requireData(inspectAuthorityPull(pull, { number: pull.number, head: target, base: pull.base.ref }).pass,
        'PR is held, draft, or has an unticked Gate');
    }
  } catch (error) { preflightError = error; }
  try {
    await status(target, 'pending', 'Inspecting live holds and complete queue membership');
    if (preflightError) throw preflightError;
    await resolveReviewer();
    if (group) {
      requireData(context.eventName === 'merge_group' && event.action === 'checks_requested', 'Unsupported merge group event');
      requireData(typeof group.base_ref === 'string' && group.base_ref.startsWith('refs/heads/')
        && typeof group.head_ref === 'string' && group.head_ref.startsWith('refs/heads/gh-readonly-queue/'), 'Unknown merge group refs');
      base = group.base_ref.slice('refs/heads/'.length);
      if (reviewer) requireData(base === 'main', 'Configured App approval supports main only');
      stage = 'resolve';
      const checkRef = async () => {
        reason = 'ref_unverified';
        const { data } = await github.rest.git.getRef({ ...repo, ref: group.head_ref.slice('refs/'.length) });
        requireData(data?.object?.sha === target, 'Stale group head');
      };
      // A checks_requested delivery can precede visibility of its queue/ref.
      // Retry discovery only: approval/hold failures must still revoke promptly.
      const members = await settleGroup(async () => {
        await checkRef();
        reason = 'queue_unavailable';
        const current = await readQueue(github, repo, base);
        reason = 'membership_unverified';
        return groupMembers(group, current);
      });
      const expected = snapshot(members);
      stage = 'verify';
      reason = 'evaluation_failed';
      await rememberGroup(target, members);
      const results = [];
      for (const member of members) {
        reason = 'member_unverified';
        memberHead = member.pullRequest.headRefOid;
        results.push(await livePull(member.pullRequest.number, memberHead, base));
      }
      const blocked = results.find((result) => !result.pass);
      if (blocked) {
        reason = 'member_blocked';
        memberHead = blocked.sha;
      }
      requireData(!blocked, 'A merge group member is held, draft, or has an unticked Gate');
      stage = 'recheck';
      memberHead = undefined;
      reason = 'queue_unavailable';
      const freshEntries = await readQueue(github, repo, base);
      reason = 'queue_changed';
      const freshMembers = groupMembers(group, freshEntries);
      const unchanged = expected === snapshot(freshMembers);
      if (!unchanged && recordDenials) {
        const previousHeads = new Map(results.map(({ number, sha }) => [number, sha]));
        for (const { pullRequest: { number, headRefOid } } of freshMembers) {
          const previous = previousHeads.get(number);
          if (previous !== undefined && !matchesMemberHead(number, previous, headRefOid)) break;
        }
      }
      requireData(unchanged, 'Queue changed during evaluation');
      // Read each member again after resolving the queue; no cached webhook body is authority.
      for (const result of results) {
        reason = 'member_unverified';
        memberHead = result.sha;
        const fresh = await livePull(result.number, result.sha, base);
        if (!fresh.pass) reason = 'member_blocked';
        requireData(fresh.pass, 'Merge group member changed');
      }
      memberHead = undefined;
      await checkRef();
    } else {
      requireData(context.eventName === 'pull_request_target'
        && Number.isSafeInteger(pull?.number) && typeof pull.base?.ref === 'string', 'Unsupported or incomplete PR event');
      base = pull.base.ref;
      if (reviewer) requireData(base === 'main', 'Configured App approval supports main only');
      const result = await livePull(pull.number, target, base);
      requireData(result.pass, 'PR is held, draft, or has an unticked Gate');
      requireData((await livePull(pull.number, target, base)).pass, 'PR changed during evaluation');
    }
    // Commit statuses are SHA-scoped, not PR-scoped: another branch with this
    // head must not clear a held PR's failure. Reconcile all matching open PRs.
    reason = 'shared_head_unverified';
    const shared = await sharedHeadPulls();
    requireData(group || shared.pulls.some((candidate) => candidate.number === pull.number), 'Event PR missing from live membership');
    requireData(shared.pulls.every((candidate) => candidate.pass), 'A PR sharing this head is held, draft, or has an unticked Gate');
    if (!group) {
      // A PR branch may point directly at a synthetic queue commit. Its PR
      // event cannot grant that SHA authority without checking group members.
      for (const branch of shared.bases) {
        const queued = await readQueue(github, repo, branch, observeQueuePage);
        confirmQueuedDrift(queued);
        if (branch === 'main') mainEntries = queued;
        requireData(!queued.some((entry) => entry.headCommit?.oid === target), 'PR head aliases a synthetic queue head');
        // The snapshot or the drift can arrive first. Commit the intersection
        // synchronously when the second observation arrives.
        const heads = takeVisibleHeads();
        if (heads) recordDenials(heads, pull.number);
      }
    }
    // Preserve the final live read and its normal failure path, even after queue drift.
    requireData(JSON.stringify(shared) === JSON.stringify(await sharedHeadPulls()), 'Shared-head PR authority changed');
    // A missing built entry does not prove that the known queue ref is gone.
    // Leave its existing check alone; only a group evaluation can grant success.
    if (!group && isKnownSyntheticHead(target)) {
      onLiveSelectionComplete?.();
      return false;
    }
    if (headChanged) {
      useDriftSnapshot = true;
      throw new Error('PR head changed during evaluation');
    }
    onLiveSelectionComplete?.();
    stage = 'publish';
    reason = 'evaluation_failed';
    await status(target, 'success', 'Live hold, draft, and Gate checks passed');
    return true;
  } catch (error) {
    // No errors, ref names, PR content, or other unchecked data cross this boundary.
    const diagnostic = group && typeof target === 'string' ? {
      stage, reason, group_head: target,
      ...(typeof memberHead === 'string' && SHA.test(memberHead) ? { member_head: memberHead } : {}),
    } : undefined;
    if (deniedBy !== undefined || (headChanged && !isKnownSyntheticHead(target))) {
      recordDenials?.([target], deniedBy ?? pull.number, pullHeadBlocked, deniedBy !== undefined);
    }
    await status(target, 'failure', 'Hold gate blocked or live membership could not be verified', diagnostic);
    if (!group && (base || reviewApp)) {
      // Hold-only callers retain conservative base-wide revocation. When App
      // approvals are required, ordinary unapproved PRs are expected: revoke
      // only queue prefixes containing this PR (or its SHA-scoped authority).
      // GitHub has no atomic read/check/merge API; this is not a race-free
      // guarantee. A revoked group requires a fresh group evaluation.
      try {
        // A queue read can omit a still-live group. Report positive evidence after
        // the head write so the caller can revoke receipts after queue invalidation.
        if (pullHeadBlocked || unapprovedPull !== undefined) {
          noteBlockedPullHead?.(pullHeadBlocked ? undefined : unapprovedPull, deniedBy);
        }
        // GitHub checks the rebuilt group, not superseded refs. The App sweep
        // revokes unmatched known refs when it reads a nonempty queue.
        let heads = useDriftSnapshot ? visibleHeads : undefined;
        if (!heads) {
          const entries = (useDriftSnapshot && mainEntries)
            || await readQueue(github, repo, reviewApp ? 'main' : base, observeQueuePage);
          heads = affectedHeads(entries);
          if (deniedBy !== undefined || headChanged) recordDenials?.(heads, deniedBy ?? pull.number);
          confirmQueuedDrift(entries);
        }
        onLiveSelectionComplete?.();
        for (const sha of heads) {
          await status(sha, 'failure', 'PR hold or approval invalidated queue authority; re-evaluation required');
        }
      } catch (invalidationError) {
        core.error(`Queue authority could not be fully invalidated: ${invalidationError.message}`,
          { number: pull.number, head: target });
      }
    }
    core.setFailed(error.message);
    return false;
  }
}
