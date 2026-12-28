import { executeProcess } from './subprocess.mjs';
import { createHash } from 'node:crypto';
import { canCarryForward, conflictResolutionDelta, fingerprintDiff, rollbackRemovedPaths, textDiff, textHunks } from './carry-forward.mjs';
import { mkdir, writeFile, readdir, readFile, lstat } from 'node:fs/promises';
import { join } from 'node:path';
import { exportWorkspace } from './workspace.mjs';
import { parseSession, classifyRun, matchesReviewRoute } from './transcript.mjs';
import { prContextDigest, sanitize } from './evidence.mjs';
import { builderUser } from './approval.mjs';
import { DEFAULT_REVIEW_MAX_TIME, validJob, validReviewMaxTime } from './runner.mjs';
import { freshDowngradeDirectiveLine, omitDirectiveFromPolicyDiff, reviewCriteriaHash } from './review-policy.mjs';
import { SHADOW_REVIEW } from './identity.mjs';

const regularEntry = (entry) => /^(?:100644|100755) blob [0-9a-f]{40}$/u.test(entry ?? '');
const sourceCitation = ({ path, lines }) => {
  const alias = /^review\/(head|base)\/(.+)$/u.exec(path);
  return { path, lines, side: alias?.[1] ?? 'head', file: alias?.[2] ?? path };
};

const blobId = (entry) => entry.slice(-40);
async function withdrawalExcerpt({ path, lines }, ranges, entry, priorEntry, readLines, readHunks) {
  const location = `${path}:${lines}`;
  const unreadable = `could not read the cited file or range at ${location}`;
  const changed = `cited lines changed since the finding was first reported (${location})`;
  if (!regularEntry(entry)) return { failure: unreadable };
  const blob = await readLines(entry);
  if (!blob || ranges.some(([, last]) => last > blob.length)) return { failure: unreadable };
  const text = ranges.map(([first, last]) => blob.slice(first - 1, last).join('\n')).join('\n…\n');
  if (!text.trim()) return { failure: unreadable };
  if (text.length > 8000) return { failure: `cited excerpt exceeds 8000 characters at ${location}` };
  if (priorEntry === null) return { failure: changed };
  if (!regularEntry(priorEntry)) return { failure: unreadable };
  if (blobId(entry) !== blobId(priorEntry)) {
    const hunks = await readHunks();
    if (!hunks?.length) return { failure: unreadable };
    if (ranges.some(([first, last]) => hunks.some(({ new: [start, end] }) => {
      const lo = first - 1;
      // A deletion changes the range only when its anchor is strictly inside.
      return start === end ? lo < start && start < last : start < last && lo < end;
    }))) return { failure: changed };
  }
  return { excerpt: { path, lines, text } };
}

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

function sameReviewPolicy(current, previous) {
  return ['review_policy_sha256', 'review_config_sha256', 'review_overlay_sha256']
    .every((key) => current[key] === previous?.[key]);
}

function canReuseFixContext(prior, priorBase, baseSha) {
  if (priorBase === baseSha) return true;
  // A delta or capped review can omit fixes already settled in the ledger.
  // Only an unrestricted review with an explicit empty fix score list can
  // be reused across bases; missing legacy evidence is not an empty list.
  const fixes = prior.verdict.validatedCodeFixIds;
  return prior.review_route.scope === 'full' && !prior.verifyPriorOnly && Array.isArray(fixes) && fixes.length === 0;
}

export class Mirror {
  constructor({ github, stateRoot = '/state', workRoot = '/work', sessionsRoot = '/sessions', secrets = [],
    reviewModel = 'openai-codex/gpt-6.2-sol', reviewThinking = 'medium',
    reviewRound1Thinking = reviewThinking === 'medium' ? 'high' : reviewThinking,
    reviewMaxTime = DEFAULT_REVIEW_MAX_TIME, executeImpl = executeProcess, timeouts = { fetch: 120000, git: 30000 } }) {
    if (!validReviewMaxTime(reviewMaxTime)) throw new Error('Invalid review deadline');
    if (![reviewThinking, reviewRound1Thinking].every((thinking) => validJob({
      model: reviewModel, thinking, maxTime: reviewMaxTime,
    }))) throw new Error('Invalid review model or thinking');
    Object.assign(this, { github, stateRoot, workRoot, sessionsRoot, secrets, reviewModel, reviewThinking, reviewRound1Thinking, reviewMaxTime,
      execute: executeImpl, timeouts });
    this.gitDir = join(stateRoot, 'mirror.git');
    this.chain = Promise.resolve();
  }
  async command(args, { fetch = false, env = {}, signal: parentSignal, encoding = 'utf8', maxBuffer = 16 * 1024 * 1024,
    allowConflict = false } = {}) {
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
      if (!signal.aborted && allowConflict && error.exitCode === 1) return { stdout: error.stdout, conflicted: true };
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
  async patchFingerprint(baseSha, headSha, signal, exclude = []) {
    const compareNet = exclude.length !== 0;
    const options = compareNet ? ['--unified=0', '--no-indent-heuristic', '--no-renames'] : [];
    const pathspec = compareNet ? ['--', ...exclude.map((path) => `:(exclude,literal)${path}`)] : [];
    const result = await this.command([`--git-dir=${this.gitDir}`, 'diff', '--no-color', '--no-ext-diff', '--no-textconv',
      '--full-index', '--binary', '--ignore-submodules=none', ...options, baseSha, headSha, ...pathspec],
      { encoding: 'buffer', signal });
    return fingerprintDiff(result.stdout, compareNet);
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

  #syncGit() {
    const signal = AbortSignal.timeout(this.timeouts.git);
    const env = {
      GIT_AUTHOR_NAME: 'Fleet Review Bot', GIT_AUTHOR_EMAIL: 'fleet-review-bot@example.invalid', GIT_AUTHOR_DATE: '@1 +0000',
      GIT_COMMITTER_NAME: 'Fleet Review Bot', GIT_COMMITTER_EMAIL: 'fleet-review-bot@example.invalid', GIT_COMMITTER_DATE: '@1 +0000',
    };
    const command = (args, options) => this.command([`--git-dir=${this.gitDir}`, ...args], { signal, env, ...options });
    return {
      git: async (...args) => (await command(args)).stdout,
      patchFingerprint: (base, head, exclude) => this.patchFingerprint(base, head, signal, exclude),
      mergeTree: (left, right) => command(['-c', 'merge.conflictStyle=merge',
        'merge-tree', '--write-tree', '--name-only', '-z', left, right], { allowConflict: true }),
    };
  }

  async #removedSourcesStayRemoved(prior, headSha, git) {
    const removed = rollbackRemovedPaths(prior);
    return removed !== null && (!removed.length
      || !(await git('--literal-pathspecs', 'ls-tree', '-z', headSha, '--', ...removed)).length);
  }

  async #conflictDelta(row, previous, prior, mainSha, newBase) {
    if (prior.publication_state !== 'completed' || prior.result.baselineIds?.length
      || prior.result.policyReclassifiedIds?.some((id) => !prior.verdict.validatedPolicyReclassifiedIds?.includes(id))) return null;
    const commands = this.#syncGit();
    try {
      if (!await this.#removedSourcesStayRemoved(prior, row.head_sha, commands.git)) return null;
      return await conflictResolutionDelta({ ...commands, mainSha, newBase,
        priorHead: previous.head_sha, priorBase: previous.base_sha, headSha: row.head_sha });
    } catch (error) {
      if (!['Mirror git command failed', 'mirror_timeout'].includes(error.message)) throw error;
      return null;
    }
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
      const commands = this.#syncGit();
      try {
        if (!await canCarryForward({ ...commands, mainSha, priorHead: previous.head_sha, priorBase: previous.base_sha,
          headSha: row.head_sha })) return null;
        if (row.head_sha !== previous.head_sha
          && !await this.#removedSourcesStayRemoved(prior, row.head_sha, commands.git)) return null;
      } catch (error) {
        // A conflict, missing object or expired proof requires a fresh review.
        if (!['Mirror git command failed', 'mirror_timeout'].includes(error.message)) throw error;
        return null;
      }
      const policy = await this.policyReceipt(mainSha);
      if (!sameReviewPolicy(policy, prior.policy)) return null;
      const baseSha = (await this.git('merge-base', mainSha, row.head_sha)).trim();
      if ((settledBaseline && baseSha !== previous.base_sha) || !canReuseFixContext(prior, previous.base_sha, baseSha)) return null;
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
  async #findingTree(sha, paths) {
    if (!/^[0-9a-f]{40}$/u.test(sha ?? '')) throw new Error('Unpinned finding evidence');
    const output = await this.git('--literal-pathspecs', 'ls-tree', '--full-tree', '-z', sha, '--', ...paths);
    return new Map(output.split('\0').filter(Boolean).map((entry) => {
      const tab = entry.indexOf('\t');
      return [entry.slice(tab + 1), entry.slice(0, tab)];
    }));
  }
  async findingEntries(headSha, baseSha, paths) {
    const [head, base] = await Promise.all([this.#findingTree(headSha, paths), this.#findingTree(baseSha, paths)]);
    return paths.map((path) => ({ path, head: head.get(path) ?? null, base: base.get(path) ?? null }));
  }
  async withdrawalEvidence(row, baseSha, findings, priors) {
    const withdrawalEvidence = {}, withdrawalFailures = {};
    for (const finding of findings) {
      if (finding.disposition !== 'withdrawn') continue;
      const original = priors.find(({ id }) => id === finding.id);
      const origin = original?.blocker_origin;
      if (!origin?.matches_current) continue;
      const citations = finding.withdrawal_citations.map(sourceCitation);
      const paths = [...new Set([original.file, ...citations.map(({ file }) => file)])];
      const entries = await this.findingEntries(row.head_sha, baseSha, paths).catch(() => null);
      if (!entries || !(regularEntry(entries[0].head) || regularEntry(entries[0].base))) {
        withdrawalFailures[finding.id] = `could not read the finding file at ${original.file}:${original.line}`;
        continue;
      }
      const currentByPath = new Map(entries.map((entry) => [entry.path, entry]));
      const originalTrees = new Map();
      const blobs = new Map(), diffs = new Map();
      const readLines = async (entry) => {
        const oid = blobId(entry);
        if (!blobs.has(oid)) {
          const raw = await this.git('show', oid).catch(() => null);
          const lines = raw?.toString('utf8').split('\n');
          if (lines?.at(-1) === '') lines.pop();
          blobs.set(oid, lines);
        }
        return blobs.get(oid);
      };
      const excerpts = [];
      let lineBudget = 40;
      for (const citation of citations) {
        const { path, lines, side, file } = citation;
        const ranges = lines.split(',').map((range) => {
          const [first, last = first] = range.split('-').map(Number);
          return [first, last];
        });
        lineBudget -= ranges.reduce((sum, [first, last]) => sum + last - first + 1, 0);
        if (lineBudget < 0 || !Number.isSafeInteger(lineBudget)) {
          withdrawalFailures[finding.id] = `more than 40 cited lines at ${path}:${lines}`;
          break;
        }
        const entry = currentByPath.get(file)[side];
        let priorEntry = entry;
        const [currentSha, originalSha] = side === 'head' ? [row.head_sha, origin.sha] : [baseSha, origin.base_sha];
        if (currentSha !== originalSha) {
          if (!originalTrees.has(side)) {
            const citedPaths = [...new Set(citations.filter((item) => item.side === side).map((item) => item.file))];
            originalTrees.set(side, await this.#findingTree(originalSha, citedPaths).catch(() => null));
          }
          const tree = originalTrees.get(side);
          priorEntry = tree ? tree.get(file) ?? null : undefined;
        }
        const readHunks = async () => {
          const key = `${side}:${file}`;
          if (!diffs.has(key)) {
            const patch = await textDiff(this.git.bind(this), originalSha, currentSha, file).catch(() => null);
            diffs.set(key, patch === null ? null : textHunks(patch));
          }
          return diffs.get(key);
        };
        const { excerpt, failure } = await withdrawalExcerpt(citation, ranges, entry, priorEntry, readLines, readHunks);
        if (failure) {
          withdrawalFailures[finding.id] = failure;
          break;
        }
        excerpts.push(excerpt);
      }
      if (excerpts.length && excerpts.length === citations.length) withdrawalEvidence[finding.id] = { original, entries, excerpts };
    }
    return { withdrawalEvidence, withdrawalFailures };
  }
  async reopenedFindingClosures(headSha, baseSha, closures, reopenCitations) {
    const reopened = [];
    for (const { source, head_sha, base_sha, finding } of closures) {
      if (!reopenCitations?.[finding.id] || (headSha === head_sha && baseSha === base_sha)) continue;
      const citations = reopenCitations[finding.id].map(sourceCitation);
      const paths = [...new Set(citations.map(({ file }) => file))];
      const prior = await this.findingEntries(head_sha, base_sha, paths).catch(() => null);
      if (!prior) continue;
      const current = await this.findingEntries(headSha, baseSha, paths);
      if (citations.some(({ file, side }) => {
        const i = paths.indexOf(file);
        return regularEntry(current[i][side]) && current[i][side] !== prior[i][side];
      })) reopened.push(source);
    }
    return reopened;
  }
  prepare(row, pr, findings, previous, commentsSince, sameHeadProof = null, allowDelta = false, settledBaseline = false,
    resolveClosures, advisories = [], verifyPriorOnly = false, allowConflictDelta = false) {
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
      const findingClosures = resolveClosures ? await resolveClosures(baseSha) : [];
      if (findingClosures.length) findings = findings.map((finding) => {
        const closure = findingClosures.find(({ finding: closed }) => closed.id === finding.id);
        return closure ? { ...finding, disposition: closure.kind } : finding;
      });
      const policy = await this.policyReceipt(mainSha);
      const baselineReview = (allowDelta || allowConflictDelta) && previous?.status === 'completed'
        && previous.head_sha !== row.head_sha && (!settledBaseline || baseSha === previous.base_sha)
        ? this.#matchingPrior(row, previous, pr) : null;
      const reusableBaseline = baselineReview && sameReviewPolicy(policy, baselineReview.policy)
        && canReuseFixContext(baselineReview, previous.base_sha, baseSha);
      const conflictDelta = allowConflictDelta && reusableBaseline && baseSha !== previous.base_sha
        ? await this.#conflictDelta(row, previous, baselineReview, mainSha, baseSha) : null;
      const deltaBase = conflictDelta || (allowDelta && reusableBaseline && !baselineReview.carried_forward_from)
        ? previous.head_sha : undefined;
      const replies = await this.closure({ number: row.pr, findings, commentsSince });
      const prior = { prior_head_sha: previous?.head_sha ?? null, findings, advisories };
      const outDir = join(this.workRoot, row.run_id);
      const exported = await exportWorkspace({ gitDir: this.gitDir, mainRef: mainSha, baseSha,
        headSha: row.head_sha, pr: { repo: this.github.repo, number: row.pr, title: pr.title, body: pr.body ?? '' },
        priorFindings: prior, replies, outDir, reviewPolicy: policy.review_policy_text, deltaBase,
        priorBaseSha: previous?.base_sha, verifyPriorOnly, conflictDelta });
      const thinking = exported.delta ? this.reviewThinking : this.reviewRound1Thinking;
      const review_route = { model: this.reviewModel, thinking, scope: exported.delta ? 'delta' : 'full' };
      if (exported.delta) review_route.full_review = baselineReview.review_route.full_review ?? {
        head_sha: baselineReview.source_review_head ?? previous.head_sha,
        thinking: baselineReview.review_route.thinking,
      };
      if (exported.conflictScope) review_route.conflict_replay = {
        prior_base_sha: previous.base_sha, prior_head_sha: previous.head_sha,
        patch_sha256: createHash('sha256').update(conflictDelta.patch).digest('hex'),
      };
      await writeFile(join(outDir, 'job.json'), JSON.stringify({ model: this.reviewModel, thinking, maxTime: this.reviewMaxTime }), { flag: 'wx', mode: 0o644 });
      const { additions, deletions } = pr;
      const pr_changed_lines = [additions, deletions].every((count) => Number.isSafeInteger(count) && count >= 0)
        ? additions + deletions : null;
      const metadata = { base_sha: baseSha, commits: exported.commits, priorFindingIds: findings.map((finding) => finding.id),
        max_time: this.reviewMaxTime, pr_changed_lines,
        originalArtifactIds: exported.originalArtifactIds,
        unknownOriginalSourceIds: exported.unknownOriginalSourceIds,
        prior_review: previous ? { check_run_id: previous.check_run_id, head_sha: previous.head_sha } : null,
        policy, review_route, finding_calibration: 2, ...(verifyPriorOnly && { verifyPriorOnly }),
        ...(findingClosures.length && { findingClosures }),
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
    let conflictPatch;
    if (metadata.review_route.conflict_replay) {
      conflictPatch = await readFile(join(work, 'repo', 'review', 'delta.patch'), 'utf8');
      if (createHash('sha256').update(conflictPatch).digest('hex') !== metadata.review_route.conflict_replay.patch_sha256) {
        throw new Error('Conflict resolution artifact does not match the review receipt');
      }
    }
    const session = parseSession(text, conflictPatch);
    const prefix = `${work}/repo/`;
    session.toolReads = session.toolReads.map((read) => typeof read.path === 'string' && read.path.startsWith(prefix)
      ? { ...read, path: read.path.slice(prefix.length) } : read);
    // An exit receipt can outlive the image that prepared the review prompt.
    const maxTime = metadata.max_time ?? DEFAULT_REVIEW_MAX_TIME;
    const calibrateSimplicity = metadata.finding_calibration === 2;
    const calibrateNewFindings = calibrateSimplicity || metadata.finding_calibration === 1;
    const { findings = [], suggestions = [], baseDeletionCandidates, ...result } = classifyRun({ session, stdout: exit.stdoutTail, stderr: exit.stderrTail, exitCode: exit.exitCode,
      signal: exit.signal, headSha: row.head_sha, ...inspection, priorFindings: prior.findings,
      reviewPolicyHash: metadata.policy.review_policy_sha256,
      reviewCriteriaHash: metadata.policy.review_policy_criteria_sha256, priorPolicies: metadata.priorPolicies,
      policyDirectiveLine: freshDowngradeDirectiveLine(metadata.policy.review_policy_text),
      trustedFullReviewPolicy: metadata.review_route.scope === 'full' ? metadata.policy.review_policy_text : undefined,
      reviewModel: metadata.review_route.model, reviewThinking: metadata.review_route.thinking,
      allowModelFallback: false, calibrateNewFindings, calibrateSimplicity, priorAdvisories: prior.advisories,
      verifyPriorOnly: metadata.verifyPriorOnly === true,
      maxTimeExpired: exit.durationMs >= maxTime * 1000 && !session.exitKind });
    // Keep the historical judge input for old workspaces; new ones supply the
    // same calibrated severities to the judge and the ledger.
    const reportText = !result.pass ? session.finalText : calibrateNewFindings ? JSON.stringify({ findings, suggestions })
      : metadata.review_route.scope === 'delta' ? JSON.stringify({ findings }) : session.finalText;
    const withdrawals = !SHADOW_REVIEW && result.pass && findings.some(({ disposition }) => disposition === 'withdrawn')
      ? await this.withdrawalEvidence(row, metadata.base_sha, findings, prior.findings) : undefined;
    let baseDeletionPaths;
    if (baseDeletionCandidates?.length) {
      const paths = [...new Set(baseDeletionCandidates.map(([, file]) => file))];
      const entries = await this.findingEntries(row.head_sha, metadata.base_sha, paths);
      const deleted = new Set(entries.filter(({ head, base }) => head === null && regularEntry(base)).map(({ path }) => path));
      if (deleted.size) baseDeletionPaths = Object.fromEntries(baseDeletionCandidates.filter(([, file]) => deleted.has(file)));
    }
    const { reopenCitations } = result;
    delete result.reopenCitations;
    const reopenedClosures = metadata.findingClosures?.length && reopenCitations
      ? await this.reopenedFindingClosures(row.head_sha, metadata.base_sha, metadata.findingClosures, reopenCitations) : undefined;
    return { repo: this.github.repo, pr: row.pr, head_sha: row.head_sha, ...metadata, result, transcript, ...withdrawals, reopenedClosures,
      ...(baseDeletionPaths && { baseDeletionPaths }),
      prTitle: prData.title, reportText, priorFindings: prior.findings, replies: prior.replies, findings, suggestions, exit,
      diff: await readFile(join(work, 'repo', 'review', 'diff.patch'), 'utf8') };
  }
}
