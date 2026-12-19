import { executeProcess } from './subprocess.mjs';
import { createHash } from 'node:crypto';
import { canCarryForward, fingerprintDiff, rollbackRemovedPaths } from './carry-forward.mjs';
import { mkdir, writeFile, readdir, readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { exportWorkspace } from './workspace.mjs';
import { parseSession, classifyRun, matchesReviewRoute } from './transcript.mjs';
import { prContextDigest, sanitize } from './evidence.mjs';
import { builderUser } from './approval.mjs';
import { validJob } from './runner.mjs';
import { freshDowngradeDirectiveLine, omitDirectiveFromPolicyDiff, reviewCriteriaHash } from './review-policy.mjs';

async function loadTrustedSource({ git, mainSha, path, reason, criteriaHash = false }) {
  try {
    const mode = (await git('ls-tree', '--full-tree', '--format=%(objectmode)', mainSha, '--', path)).trim();
    if (mode !== '100644' && mode !== '100755') throw new Error(reason);
    const content = await git('show', `${mainSha}:${path}`);
    const bytes = Buffer.isBuffer(content) ? content : Buffer.from(content);
    const text = bytes.toString('utf8');
    if (!text.trim()) throw new Error('Empty trusted policy');
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    return { text, source: `main@${mainSha}`, sha256, ...(criteriaHash && { criteriaSha256: reviewCriteriaHash(text, bytes, sha256) }) };
  } catch { throw new Error(reason); }
}

async function loadTrustedJson(options) {
  const receipt = await loadTrustedSource(options);
  try {
    const value = JSON.parse(receipt.text);
    if (!options.validate(value)) throw new Error('Invalid trusted configuration');
    return { ...value, source: receipt.source, sha256: receipt.sha256 };
  } catch { throw new Error(options.reason); }
}

export async function loadReviewPolicy({ git, mainSha }) {
  const receipt = await loadTrustedSource({ git, mainSha,
    path: '.github/review-policy.md', reason: 'policy_unavailable', criteriaHash: true });
  return receipt;
}

export function loadThresholds({ git, mainSha }) {
  return loadTrustedJson({ git, mainSha,
    path: 'bot/verdict-thresholds.json', reason: 'verdict_unavailable',
    validate: (value) => typeof value?.model === 'string' && /^jev-\d+\.\d+\.\d+$/u.test(value.model)
      && value.calibratedModel === value.model
      && ['block', 'approveBlockingMax', 'approveSevereMax', 'priorResolvedMin']
        .every((key) => Number.isFinite(value[key]) && value[key] >= 0 && value[key] <= 1)
      && (!Object.hasOwn(value, 'baselineUnchangedMin')
        || (Number.isFinite(value.baselineUnchangedMin) && value.baselineUnchangedMin > 0 && value.baselineUnchangedMin <= 1)) });
}

const FIX_CITATION_LIMIT = 4;
const FIX_LINE_LIMIT = 16;
const FIX_BLOB_LIMIT = 1024 * 1024;
const FIX_EXCERPT_LIMIT = 4096;
const FIX_REQUEST_LIMIT = 32 * 1024;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const commitSha = (sha) => typeof sha === 'string' && /^[a-f0-9]{40}$/u.test(sha);
const repoPath = (path) => typeof path === 'string' && !/[\u0000-\u001f\u007f]/u.test(path)
  && path.split('/').every((part) => part && part !== '.' && part !== '..');

function parseFixCitation(citation) {
  if (typeof citation !== 'string' || citation.length > 1024) return null;
  const match = /^(.+):([1-9]\d*)(?:-([1-9]\d*))?$/u.exec(citation);
  if (match?.[0] !== citation) return null;
  const [, path, first, last = first] = match;
  const start = Number(first), end = Number(last);
  return repoPath(path) && Number.isSafeInteger(end) && end >= start && end - start < FIX_LINE_LIMIT
    ? { path, start, end } : null;
}

function sourceLines(source, start, end) {
  let offset = 0, first;
  for (let line = 1; line <= end && offset < source.length; line++) {
    if (line === start) first = offset;
    const newline = source.indexOf('\n', offset);
    if (line === end) return source.slice(first, newline < 0 ? source.length : newline);
    if (newline < 0) break;
    offset = newline + 1;
  }
}

function sameReviewPolicy(current, previous) {
  return ['review_policy_sha256', 'review_config_sha256', 'review_overlay_sha256']
    .every((key) => current[key] === previous?.[key]);
}

export class Mirror {
  constructor({ github, stateRoot = '/state', workRoot = '/work', sessionsRoot = '/sessions', secrets = [],
    reviewModel = 'openai-codex/gpt-6.2-sol', reviewThinking = 'medium',
    reviewRound1Thinking = reviewThinking === 'medium' ? 'high' : reviewThinking,
    executeImpl = executeProcess, timeouts = { fetch: 120000, git: 30000 } }) {
    if (![reviewThinking, reviewRound1Thinking].every((thinking) => validJob({
      model: reviewModel, thinking, maxTime: 600,
    }))) throw new Error('Invalid review model or thinking');
    Object.assign(this, { github, stateRoot, workRoot, sessionsRoot, secrets, reviewModel, reviewThinking, reviewRound1Thinking,
      execute: executeImpl, timeouts });
    this.gitDir = join(stateRoot, 'mirror.git');
    this.chain = Promise.resolve();
  }
  async command(args, { fetch = false, env = {}, signal: parentSignal, encoding = 'utf8', maxBuffer = 16 * 1024 * 1024 } = {}) {
    const timeout = fetch ? this.timeouts.fetch : this.timeouts.git;
    const signal = parentSignal ? AbortSignal.any([AbortSignal.timeout(timeout), parentSignal]) : AbortSignal.timeout(timeout);
    const offset = Number(env.GIT_CONFIG_COUNT ?? 0);
    try {
      return await this.execute('git', args, { maxBuffer, encoding,
        timeout, signal, detached: true, killSignal: 'SIGKILL',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...env, GIT_CONFIG_COUNT: String(offset + 2),
          [`GIT_CONFIG_KEY_${offset}`]: 'http.lowSpeedLimit', [`GIT_CONFIG_VALUE_${offset}`]: '1000',
          [`GIT_CONFIG_KEY_${offset + 1}`]: 'http.lowSpeedTime', [`GIT_CONFIG_VALUE_${offset + 1}`]: '30' } });
    } catch (error) {
      throw new Error(signal.aborted || error.killed ? 'mirror_timeout' : 'Mirror git command failed');
    }
  }
  async git(...args) {
    return (await this.command([`--git-dir=${this.gitDir}`, ...args],
      { encoding: args[0] === 'show' ? 'buffer' : 'utf8' })).stdout;
  }
  async fetchHead(pr, headSha) {
    const token = await this.github.token();
    const auth = Buffer.from(`x-access-token:${token}`).toString('base64');
    const ref = `refs/pull/${pr}/head`;
    const fetch = (...args) => this.command([`--git-dir=${this.gitDir}`, 'fetch', '--no-tags', ...args], {
      fetch: true, env: { GIT_CONFIG_COUNT: '1',
        GIT_CONFIG_KEY_0: 'http.https://github.com/.extraheader', GIT_CONFIG_VALUE_0: `AUTHORIZATION: basic ${auth}` },
    });
    const main = '+refs/heads/main:refs/heads/main';
    try {
      await fetch('--prune', 'origin', main, `+${ref}:${ref}`);
      if ((await this.git('rev-parse', '--verify', `${ref}^{commit}`)).trim() === headSha) return;
    } catch (error) {
      if (error.message !== 'Mirror git command failed') throw error;
      // When the pull ref is missing, the combined fetch may not refresh main.
      // Require a fresh trusted main before attempting to recover the head.
      await fetch('--prune', 'origin', main);
    }

    // The PR API and its Git ref can converge at different times after a push.
    // Only a full object ID is safe as a fetch refspec; never retarget the PR ref.
    if (!/^[0-9a-f]{40}$/u.test(headSha)) throw new Error('Invalid review head SHA');
    let fetched;
    try {
      await fetch('origin', headSha);
      fetched = (await this.git('rev-parse', '--verify', 'FETCH_HEAD^{commit}')).trim();
    } catch (error) {
      if (error.message !== 'Mirror git command failed') throw error;
      throw Object.assign(new Error('Could not fetch the expected PR head', { cause: error }), { code: 'head_ref_stale' });
    }
    if (fetched !== headSha) {
      throw Object.assign(new Error('Fetched PR head does not match the expected SHA'), { code: 'head_ref_stale' });
    }
  }
  async closure(pr) {
    const ids = new Map(pr.findings.filter((finding) => finding.comment_id).map((finding) => [finding.comment_id, finding.id]));
    const replies = [];
    if (ids.size) for (const comment of await this.github.paginate(`/repos/${this.github.repo}/pulls/${pr.number}/comments`)) {
      if (ids.has(comment.in_reply_to_id) && (comment.user?.type !== 'Bot' || builderUser(comment.user))) replies.push({ finding_id: ids.get(comment.in_reply_to_id),
        author: sanitize(comment.user.login, { secrets: this.secrets }), body: sanitize(comment.body, { secrets: this.secrets, limit: 4000 }) });
    }
    if (Number.isFinite(pr.commentsSince)) for (const comment of await this.github.paginate(`/repos/${this.github.repo}/issues/${pr.number}/comments`)) {
      if ((comment.user?.type !== 'Bot' || builderUser(comment.user)) && Date.parse(comment.created_at) > pr.commentsSince) replies.push({ finding_id: null,
        author: sanitize(comment.user.login, { secrets: this.secrets }), body: sanitize(comment.body, { secrets: this.secrets, limit: 4000 }) });
    }
    return replies;
  }
  async policyReceipt(mainSha) {
    const reviewPolicy = await loadReviewPolicy({ git: (...args) => this.git(...args), mainSha });
    const configReceipt = await loadTrustedSource({ git: (...args) => this.git(...args), mainSha,
      path: '.omp/config.yml', reason: 'policy_unavailable' });
    const overlay = await loadTrustedSource({ git: (...args) => this.git(...args), mainSha,
      path: '.omp/unadvised-review.yml', reason: 'policy_unavailable' });
    const config = configReceipt.text;
    const roleBlock = /^modelRoles:\s*\n((?:[ \t].*(?:\n|$))*)/mu.exec(config)?.[1] ?? '';
    const role = /^\s+review:\s*(.+)$/mu.exec(roleBlock)?.[1]?.trim();
    if (!role) throw new Error('policy_unavailable');
    return { revision: mainSha, source: reviewPolicy.source, review_role: role,
      review_policy_path: '.github/review-policy.md', review_policy_sha256: reviewPolicy.sha256,
      review_policy_criteria_sha256: reviewPolicy.criteriaSha256,
      review_policy_source: reviewPolicy.source, review_policy_text: reviewPolicy.text,
      review_config_sha256: configReceipt.sha256, review_overlay_sha256: overlay.sha256 };
  }
  async patchFingerprint(baseSha, headSha, signal) {
    const result = await this.command([`--git-dir=${this.gitDir}`, 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
      '--full-index', '--binary', baseSha, headSha], { encoding: 'buffer', signal });
    return fingerprintDiff(result.stdout);
  }
  #matchingPrior(row, previous, pr) {
    if (row.base_ref !== 'main' || previous?.base_ref !== 'main' || !previous.result_json
      || previous.bot_revision !== row.bot_revision || !pr) return null;
    const prior = JSON.parse(previous.result_json);
    if (!prior.result?.pass || !['approve', 'block'].includes(prior.verdict?.decision) || prior.verdict.reason
      || prior.baseline_origin_rejected_ids?.length || prior.result.freshPolicyReclassifiedIds?.length
      || prior.unverifiedResolvedIds?.some((id) => prior.unknownOriginalSourceIds?.includes(id))
      || prior.pr_context_sha256 !== prContextDigest(pr)
      || !matchesReviewRoute(prior, this.reviewModel, this.reviewThinking, this.reviewRound1Thinking)) return null;
    return prior;
  }

  carry(row, previous, pr, settledBaseline = false) {
    const work = this.chain.then(async () => {
      const prior = this.#matchingPrior(row, previous, pr);
      if (!prior?.reportText) return null;
      // The normalized PR patch cannot prove the baseline source stayed the same.
      if (prior.result.baselineIds?.length) return null;
      const validated = prior.verdict.validatedPolicyReclassifiedIds;
      if (prior.result.policyReclassifiedIds?.some((id) => !validated?.includes(id))) return null;
      try { await lstat(this.gitDir); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
      await this.fetchHead(row.pr, row.head_sha);
      const mainSha = (await this.git('rev-parse', '--verify', 'refs/heads/main^{commit}')).trim();
      const signal = AbortSignal.timeout(this.timeouts.git);
      const git = async (...args) => (await this.command([`--git-dir=${this.gitDir}`, ...args], { signal })).stdout;
      let proven;
      try {
        proven = await canCarryForward({ mainSha, priorHead: previous.head_sha, priorBase: previous.base_sha,
          headSha: row.head_sha, git,
          patchFingerprint: (base, head) => this.patchFingerprint(base, head, signal) });
        if (proven && row.head_sha !== previous.head_sha) {
          // A normalized diff cannot tell whether main restored a file whose removal settled a blocker.
          const removed = rollbackRemovedPaths(prior);
          if (removed === null) return null;
          if (removed.length) {
            try {
              if ((await git('--literal-pathspecs', 'ls-tree', '-z', row.head_sha, '--', ...removed)).length) return null;
            } catch (error) {
              if (!['Mirror git command failed', 'mirror_timeout'].includes(error.message)) throw error;
              return null;
            }
          }
        }
      } catch (error) {
        // An expired/unavailable old Git object cannot prove reuse; inspect the current head afresh.
        if (error.message !== 'Mirror git command failed') throw error;
        return null;
      }
      if (!proven) return null;
      const policy = await this.policyReceipt(mainSha);
      if (!sameReviewPolicy(policy, prior.policy)) return null;
      const baseSha = (await this.git('merge-base', mainSha, row.head_sha)).trim();
      if (settledBaseline && baseSha !== previous.base_sha) return null;
      const commits = (await this.git('log', '--reverse', '--format=%H%x00%s', `${baseSha}..${row.head_sha}`)).trimEnd()
        .split('\n').filter(Boolean).map((line) => { const [sha, subject] = line.split('\0'); return { sha, subject }; });
      const review = { ...prior, head_sha: row.head_sha, base_sha: baseSha, commits, diff: '',
        prior_review: { check_run_id: previous.check_run_id, head_sha: previous.head_sha },
        carried_forward_from: previous.head_sha, source_review_head: prior.source_review_head ?? previous.head_sha,
        carry: { main_sha: mainSha, policy, patch_fingerprint: 'sha256-normalized-hunk-offsets' }, publication_state: 'pending' };
      delete review.sameHeadRereview;
      delete review.postedReviewId;
      delete review.approval;
      delete review.waitingForHuman;
      return review;
    });
    this.chain = work.catch(() => {});
    return work;
  }
  prepare(row, pr, findings, previous, commentsSince, sameHeadProof = null, allowDelta = false, settledBaseline = false) {
    // One mirror fetch/export at a time: main must not change mid-policy receipt.
    const work = this.chain.then(async () => {
      if (row.base_ref !== 'main' || pr.base?.ref !== 'main') throw new Error('Unsupported review target');
      await mkdir(this.stateRoot, { recursive: true });
      try { await lstat(this.gitDir); } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        await this.command(['init', '--bare', this.gitDir]);
        await this.git('remote', 'add', 'origin', `https://github.com/${this.github.repo}.git`);
      }
      await this.fetchHead(row.pr, row.head_sha);
      const mainSha = (await this.git('rev-parse', '--verify', 'refs/heads/main^{commit}')).trim();
      const baseSha = (await this.git('merge-base', mainSha, row.head_sha)).trim();
      const policy = await this.policyReceipt(mainSha);
      const baselineReview = allowDelta && previous?.status === 'completed' && previous.head_sha !== row.head_sha
        && (!settledBaseline || baseSha === previous.base_sha)
        ? this.#matchingPrior(row, previous, pr) : null;
      const deltaBase = baselineReview && !baselineReview.carried_forward_from && sameReviewPolicy(policy, baselineReview.policy)
        ? previous.head_sha : undefined;
      const replies = await this.closure({ number: row.pr, findings, commentsSince });
      const prior = { prior_head_sha: previous?.head_sha ?? null, findings };
      const outDir = join(this.workRoot, row.run_id);
      const exported = await exportWorkspace({ gitDir: this.gitDir, mainRef: mainSha, baseSha,
        headSha: row.head_sha, pr: { repo: this.github.repo, number: row.pr, title: pr.title, body: pr.body ?? '' },
        priorFindings: prior, replies, outDir, reviewPolicy: policy.review_policy_text, deltaBase, priorBaseSha: previous?.base_sha });
      const thinking = exported.delta ? this.reviewThinking : this.reviewRound1Thinking;
      const review_route = { model: this.reviewModel, thinking, scope: exported.delta ? 'delta' : 'full' };
      if (exported.delta) review_route.full_review = baselineReview.review_route.full_review ?? {
        head_sha: previous.head_sha,
        thinking: baselineReview.review_route.thinking,
      };
      await writeFile(join(outDir, 'job.json'), JSON.stringify({ model: this.reviewModel, thinking, maxTime: 600 }), { flag: 'wx', mode: 0o644 });
      const metadata = { base_sha: baseSha, commits: exported.commits, priorFindingIds: findings.map((finding) => finding.id),
        originalArtifactIds: exported.originalArtifactIds,
        unknownOriginalSourceIds: exported.unknownOriginalSourceIds,
        prior_review: previous ? { check_run_id: previous.check_run_id, head_sha: previous.head_sha } : null,
        policy, review_route, finding_calibration: 1,
        priorPolicies: Object.fromEntries(findings.filter(({ blocker_policy }) => blocker_policy)
          .map(({ id, blocker_policy }) => [id, blocker_policy])),
        pr_context_sha256: prContextDigest(pr) };
      // Prepare fetches again; do not reuse authority from a different snapshot.
      if (sameHeadProof && baseSha === sameHeadProof.base_sha && mainSha === sameHeadProof.carry.main_sha
        && metadata.pr_context_sha256 === sameHeadProof.pr_context_sha256) {
        metadata.sameHeadRereview = true;
      }
      await writeFile(join(outDir, 'metadata.json'), JSON.stringify(metadata), { flag: 'wx', mode: 0o644 });
      return metadata;
    });
    this.chain = work.catch(() => {});
    return work;
  }
  thresholds(mainSha) {
    return loadThresholds({ git: (...args) => this.git(...args), mainSha });
  }
  async policyChanges(review, policyIds) {
    const load = async ({ revision, sha256 }) => {
      if (!/^[0-9a-f]{40}$/u.test(revision ?? '')) throw new Error('policy_unavailable');
      const policy = await loadReviewPolicy({ git: (...args) => this.git(...args), mainSha: revision });
      if (policy.sha256 !== sha256) throw new Error('policy_unavailable');
      return policy;
    };
    const { revision, review_policy_sha256: sha256 } = review.policy;
    const current = await load({ revision, sha256 });
    const newDirective = freshDowngradeDirectiveLine(current.text);
    const diffs = new Map(), changes = {};
    for (const id of policyIds) {
      const receipt = review.priorPolicies?.[id];
      if (!receipt || receipt.sha256 === sha256) throw new Error('policy_unavailable');
      const key = `${receipt.revision}:${receipt.sha256}`;
      if (!diffs.has(key)) {
        const prior = await load(receipt);
        if (prior.criteriaSha256 === current.criteriaSha256) {
          diffs.set(key, null); // An old full-hash receipt can admit a switch-only edit.
        } else {
          const diff = await this.git('diff', '--text', '--no-color', '--no-ext-diff', '--no-textconv', receipt.revision, revision,
            '--', '.github/review-policy.md');
          if (!diff.trim()) throw new Error('policy_unavailable');
          diffs.set(key, omitDirectiveFromPolicyDiff(diff, freshDowngradeDirectiveLine(prior.text), newDirective));
        }
      }
      const diff = diffs.get(key);
      if (diff !== null) changes[id] = diff;
    }
    return changes;
  }
  async fixEvidence(review, fixIds, intact) {
    const evidence = {};
    if (!commitSha(review.head_sha)) return evidence;
    const priors = new Map(review.priorFindings.map((prior) => [prior.id, prior]));
    const findings = new Map(review.findings.map((finding) => [finding.id, finding]));
    let remaining = FIX_REQUEST_LIMIT;
    for (const id of fixIds) {
      const citations = findings.get(id).fixing_citations;
      if (!Array.isArray(citations) || !citations.length || citations.length > FIX_CITATION_LIMIT
        || review.unknownOriginalSourceIds?.includes(id)) continue;
      const excerpts = [];
      for (const citation of citations) {
        const parsed = parseFixCitation(citation);
        if (!parsed) break;
        const excerpt = await this.#fixExcerpt(review, priors.get(id), parsed, intact);
        if (!excerpt) break;
        excerpts.push(excerpt);
      }
      if (excerpts.length !== citations.length) continue;
      const group = { head_sha: review.head_sha, excerpts };
      const size = Buffer.byteLength(JSON.stringify(group));
      if (size > remaining) continue;
      evidence[id] = group;
      remaining -= size;
    }
    return evidence;
  }
  async #fixExcerpt(review, prior, { path, start, end }, intact) {
    const { head_sha: head } = review;
    let revision = head, removed;
    const entryAt = (sha, file) => this.git('--literal-pathspecs', 'ls-tree', '--full-tree', '-lz', sha, '--', file);
    try {
      let entry;
      if (path.startsWith('review/base/') || path.startsWith('review/original/')) {
        const origin = prior.blocker_origin;
        const file = prior.file;
        if (!repoPath(file) || origin?.file !== file || !review.originalArtifactIds?.includes(prior.id)
          || await entryAt(head, file) !== '') return null;
        removed = file;
        if (path === `review/base/${file}` && commitSha(review.base_sha)) {
          revision = review.base_sha;
          entry = await entryAt(revision, file);
        } else if (path === `review/original/${prior.id}.txt` && commitSha(origin.sha)) {
          revision = origin.sha;
          entry = await entryAt(revision, file);
          if (!entry && origin.base_sha !== revision && commitSha(origin.base_sha)) {
            revision = origin.base_sha;
            entry = await entryAt(revision, file);
          }
        } else return null;
      } else {
        const file = path.replace(/^review\/head\//u, '');
        if (!repoPath(file) || file.startsWith('review/')) return null;
        entry = await entryAt(head, file);
      }
      const blob = /^100(?:644|755) blob ([a-f0-9]{40}) +([1-9]\d*)\t/u.exec(entry);
      if (!blob || Number(blob[2]) > FIX_BLOB_LIMIT) return null;
      const source = decoder.decode(await this.git('show', blob[1]));
      // Check the whole source before slicing so a range inside a private-key block cannot skip redaction.
      if (source.includes('\0') || !intact(source)) return null;
      const text = sourceLines(source, start, end);
      if (text === undefined || Buffer.byteLength(text) > FIX_EXCERPT_LIMIT || !text.trim()) return null;
      const excerpt = { path, revision, start, end, text, ...(removed && { removed_from_head: removed }) };
      return intact(excerpt) ? excerpt : null;
    } catch (error) {
      if (error.code === 'ERR_ENCODING_INVALID_ENCODED_DATA'
        || ['Mirror git command failed', 'mirror_timeout'].includes(error.message)) return null;
      throw error;
    }
  }
  async result(row, exit) {
    const work = join(this.workRoot, row.run_id);
    const metadata = JSON.parse(await readFile(join(work, 'metadata.json'), 'utf8'));
    const inspection = JSON.parse(await readFile(join(work, 'repo', 'review', 'inspection.json'), 'utf8'));
    const prData = JSON.parse(await readFile(join(work, 'repo', 'review', 'pr.json'), 'utf8'));
    const prior = JSON.parse(await readFile(join(work, 'repo', 'review', 'prior-findings.json'), 'utf8'));
    const directory = join(this.sessionsRoot, row.run_id);
    const names = (await readdir(directory)).filter((name) => name.endsWith('.jsonl'));
    if (names.length > 1) throw new Error('Multiple reviewer transcripts');
    let text = '';
    let transcript = null;
    if (names.length) {
      const path = join(directory, names[0]);
      if (!(await lstat(path)).isFile() || (await lstat(path)).isSymbolicLink()) throw new Error('Invalid reviewer transcript');
      text = await readFile(path, 'utf8');
      transcript = { path: `/var/lib/project-alpha-review-bot/sessions/${row.run_id}/${names[0]}`,
        sha256: createHash('sha256').update(text).digest('hex') };
    }
    const session = parseSession(text);
    const prefix = `${work}/repo/`;
    session.toolReads = session.toolReads.map((read) => typeof read.path === 'string' && read.path.startsWith(prefix)
      ? { ...read, path: read.path.slice(prefix.length) } : read);
    // An exit receipt can outlive the image that prepared the review prompt.
    const calibrateNewFindings = metadata.finding_calibration === 1;
    const { findings = [], suggestions = [], ...result } = classifyRun({ session, stdout: exit.stdoutTail, stderr: exit.stderrTail, exitCode: exit.exitCode,
      signal: exit.signal, headSha: row.head_sha, ...inspection, priorFindings: prior.findings,
      reviewPolicyHash: metadata.policy.review_policy_sha256,
      reviewCriteriaHash: metadata.policy.review_policy_criteria_sha256, priorPolicies: metadata.priorPolicies,
      policyDirectiveLine: freshDowngradeDirectiveLine(metadata.policy.review_policy_text),
      trustedFullReviewPolicy: metadata.review_route.scope === 'full' ? metadata.policy.review_policy_text : undefined,
      reviewModel: metadata.review_route.model, reviewThinking: metadata.review_route.thinking,
      allowModelFallback: false, calibrateNewFindings,
      maxTimeExpired: exit.durationMs >= 600000 && !session.exitKind });
    // Keep the historical judge input for old workspaces; new ones supply the
    // same calibrated severities to the judge and the ledger.
    const reportText = !result.pass ? session.finalText : calibrateNewFindings ? JSON.stringify({ findings, suggestions })
      : metadata.review_route.scope === 'delta' ? JSON.stringify({ findings }) : session.finalText;
    return { repo: this.github.repo, pr: row.pr, head_sha: row.head_sha, ...metadata, result, transcript,
      prTitle: prData.title, reportText, priorFindings: prior.findings, replies: prior.replies, findings, suggestions, exit,
      diff: await readFile(join(work, 'repo', 'review', 'diff.patch'), 'utf8') };
  }
}
