import { execFileSync } from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, rm, mkdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadReviewPolicy, loadThresholds, Mirror } from './mirror.mjs';
import { createHash } from 'node:crypto';
import { buildCheckOutput, prContextDigest } from './evidence.mjs';
import { Store } from './store.mjs';
import { Publisher } from './publish.mjs';
import { callJev, findingsForPublication, scoreVerdict } from './verdict.mjs';
import { FIX_EVIDENCE_PROTOCOL } from './fix-evidence.mjs';
import { VerdictService } from './verdict-service.mjs';
import { Approval } from './approval.mjs';
import { REPOSITORY, REVIEW_APP_ID, REVIEW_BOT } from './identity.mjs';
const mainSha = 'a'.repeat(40);
const headSha = 'b'.repeat(40);
const thresholds = { model: 'jev-1.13.0', calibratedModel: 'jev-1.13.0', block: 0.5,
  approveBlockingMax: 0.3, approveSevereMax: 0.05, priorResolvedMin: 0.8 };

test('calibrated runner evidence controls the ledger, check and exact-head approval', async (t) => {
  for (const [kind, expected] of [
    ['advisory', 'success'], ['Evermore refile', 'success'], ['real blocker', 'failure'], ['missing inspection', 'neutral'],
    ['runner failure', 'neutral'], ['provider refusal', 'failure'], ['judge unavailable', 'neutral'],
    ['large refusal', 'failure'], ['large timeout', 'neutral'], ['large early exit', 'neutral'], ['small timeout', 'neutral'],
    ['legacy full', 'failure'], ['legacy delta', 'failure'], ['capped advisory', 'success'],
    ['capped P0', 'failure'], ['capped prior blocker', 'failure'],
  ]) await t.test(kind, async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'calibration-'));
    const store = new Store(':memory:');
    t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
    const legacy = kind.startsWith('legacy'), delta = kind === 'legacy delta';
    const file = 'retry.mjs', patch = delta ? 'review/delta.patch' : 'review/diff.patch', source = `review/head/${file}`;
    const workRoot = join(root, 'work'), sessionsRoot = join(root, 'sessions'), writes = [];
    const github = { repo: REPOSITORY, appId: REVIEW_APP_ID, paginate: async () => [],
      async request(method, path, body, fence) {
        await fence('before_send');
        if (method === 'GET') return { state: 'open', node_id: 'PR1',
          head: { sha: headSha, repo: { full_name: this.repo } }, base: { ref: 'main', repo: { full_name: this.repo } } };
        writes.push({ path, body });
        return body.event === 'APPROVE'
          ? { id: 8, user: REVIEW_BOT, state: 'APPROVED', commit_id: body.commit_id } : { id: 7 };
      } };
    const mirror = new Mirror({ github, workRoot, sessionsRoot });
    const model = 'openai-codex/gpt-6.2-sol';
    const finding = { id: null, status: 'new', file, line: 1, category: 'correctness', severity: 'blocking',
      title: 'Retry loses saved position', scenario: 'The next attempt skips committed work.',
      confidence: 'medium', counterargument_checked: 'The receipt may already preserve the old position.' };
    const refile = kind === 'Evermore refile';
    const refused = kind === 'provider refusal' || kind === 'large refusal';
    const timedOut = kind.endsWith('timeout');
    const emptySession = timedOut || kind === 'large early exit';
    const changedLines = kind.startsWith('large') || kind === 'advisory' || kind === 'runner failure' ? 10000
      : kind === 'small timeout' || kind === 'provider refusal' ? 9999 : undefined;
    const capped = kind.startsWith('capped');
    const priorBlocker = kind === 'capped prior blocker';
    const newP0 = kind === 'capped P0';
    const confident = { ...finding, confidence: 'high',
      counterargument_checked: 'The transaction does not restore the saved position.' };
    const priorFindings = priorBlocker
      ? store.saveFindings(store.enqueue({ pr: 1, head_sha: mainSha, base_ref: 'main', due: 0, reason: 'opened' }, 0),
        [{ ...confident, title: 'Prior incomplete write' }]) : [];
    if (priorBlocker) store.update(store.active(1).id, { status: 'completed' });
    const clone = { ...finding, category: 'simplicity', severity: 'P2', introduced_by_pr: true,
      stock_replacement: 'Use one WorldState field inventory.',
      title: 'Keep one WorldState clone implementation',
      scenario: 'Derived Clone and clone_with_scheduling_prefix define separate copy semantics; a future edit may update only one.' };
    const formatter = { ...clone, title: 'Share the budget formatter', scenario: 'Two unrelated formatters can drift.',
      stock_replacement: 'Use the display budget formatter in both callers.' };
    let advisories;
    if (refile) {
      const seedCancelled = (sha, finding, receipt) => {
        const earlier = store.enqueue({ pr: 1, head_sha: sha, base_ref: 'main', due: 0, reason: 'synchronize' }, 0);
        store.saveFindings(earlier, [finding]);
        store.update(earlier.id, { status: 'cancelled', result_json: JSON.stringify(receipt) });
      };
      seedCancelled(mainSha, clone, { postedReviewId: 31 });
      seedCancelled('c'.repeat(40), formatter, {});
      advisories = store.priorAdvisories(1);
      assert.deepEqual(store.priorAdvisories(2), []);
    }
    const row = store.update(store.enqueue({ pr: 1, head_sha: headSha, base_ref: 'main', due: 0, reason: 'opened' }, 0).id,
      { status: 'running', run_id: 'fixture', check_run_id: 7 });
    const report = { reviewed_sha: headSha, inputs_sufficient: true, prior_findings_checked: true, suggestions: [],
      findings: refile ? [
        { ...clone, line: 17 },
        { ...clone, line: 18, repeats_advisory: 'F1', title: 'Give WorldState cloning one field inventory',
          scenario: 'Future fields could be wrong only in rollback bases because derived and rollback clones copy fields independently.' },
        formatter,
      ] : legacy ? [{ ...finding, confidence: undefined, counterargument_checked: undefined,
        ...(delta && { file: 'untouched.mjs', category: 'data_integrity', p0_scope_exception: 'data-loss' }) }] : [
        capped ? { ...confident, priority: 'P1', blocking_impact: 'broken_core_acceptance' } : finding,
        { ...finding, severity: 'P3', title: 'Rename helper' },
        ...(newP0 ? [{ ...confident, category: 'data_integrity', title: 'Retry deletes accepted records',
          priority: 'P0' }] : []),
        ...priorFindings.map((prior) => ({ ...prior, status: 'still_open' })),
        ...(kind === 'real blocker' ? [{ ...finding, title: 'Cancellation discards the receipt', confidence: 'high',
          counterargument_checked: 'The transaction commits deletion before checking cancellation.' }] : []),
      ] };
    const events = [
      { type: 'model_change', model }, { type: 'thinking_level_change', thinkingLevel: 'medium' },
      ...(kind === 'missing inspection' ? [patch] : [patch, source]).flatMap((path, i) => [
        { type: 'custom', customType: 'tool_execution_start', data: { toolCallId: `${i}`, toolName: 'read', args: { path } } },
        { type: 'message', message: { role: 'toolResult', toolCallId: `${i}`, toolName: 'read', isError: false } },
      ]),
      ...(refused ? [{ type: 'custom', customType: 'provider_refusal',
        data: { provider: 'openai-codex', model: 'gpt-6.2-sol', stopType: 'refusal' } }] : []),
      { type: 'message', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol', stopReason: 'stop',
        usage: { totalTokens: 10 }, content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` }] } },
      { type: 'custom', customType: 'session_exit', data: { kind: 'normal' } },
    ];
    const work = join(workRoot, row.run_id), sessionDir = join(sessionsRoot, row.run_id);
    await mkdir(join(work, 'repo', 'review'), { recursive: true });
    await mkdir(sessionDir, { recursive: true });
    await Promise.all([
      writeFile(join(work, 'metadata.json'), JSON.stringify({ base_sha: mainSha, fix_evidence_protocol: FIX_EVIDENCE_PROTOCOL,
        priorFindingIds: priorFindings.map(({ id }) => id),
        pr_changed_lines: changedLines,
        ...(kind !== 'small timeout' && { max_time: 1200 }),
        policy: { revision: mainSha }, review_route: { scope: delta ? 'delta' : 'full', model, thinking: 'medium' },
        ...(capped && { verifyPriorOnly: true }),
        ...(!legacy && { finding_calibration: refile || capped ? 2 : 1 }) })),
      writeFile(join(work, 'repo', 'review', 'inspection.json'), JSON.stringify({
        inspectionPatch: patch, inspectionTargets: { [file]: [source] }, exportedEntries: [patch, source],
      })),
      writeFile(join(work, 'repo', 'review', 'pr.json'), JSON.stringify({ title: 'Fix retry' })),
      writeFile(join(work, 'repo', 'review', 'prior-findings.json'), JSON.stringify({ findings: priorFindings, replies: [], advisories })),
      writeFile(join(work, 'repo', 'review', 'diff.patch'),
        `diff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-old\n+new\n`),
      ...(emptySession ? [] : [writeFile(join(sessionDir, 'run.jsonl'), events.map((entry) => JSON.stringify(entry)).join('\n'))]),
    ]);
    const durationMs = kind === 'large timeout' ? 1_200_000 : kind === 'large early exit' ? 1_199_999
      : kind === 'small timeout' ? 600_000 : 1;
    const exited = store.executionExited(row, { state: 'exited', exitCode: kind === 'runner failure' ? 1 : 0, durationMs });
    const review = await mirror.result(exited, JSON.parse(exited.execution_exit_json));
    store.publicationIntent(row, review);
    const verdict = new VerdictService({ mirror: { thresholds: async () => thresholds }, judgeToken: 'fixture-token',
      log: () => {}, judgeImpl: async ({ body }) => {
        if (kind === 'judge unavailable') throw new Error('test outage');
        const effective = legacy ? ['blocking'] : capped ? ['P2', 'P2', ...(newP0 || priorBlocker ? ['blocking'] : [])]
          : kind === 'real blocker' ? ['P2', 'blocking'] : ['P2'];
        assert.deepEqual(body.state.finding_resolutions.map(({ severity }) => severity), effective);
        const wireReport = body.state.review_report.replace(/^```json\n|\n```$/gu, '');
        assert.deepEqual(JSON.parse(wireReport).findings.map(({ severity }) => severity), effective);
        const blocking = expected === 'failure' ? 0 : 1;
        return { model: thresholds.model, requestId: 'fixture',
          answers: { blocking_defect: { noul: blocking },
            most_severe: { probabilities: { blocking, non_blocking: 1 - blocking, none: 0 } } } };
      } });
    review.verdict = await verdict.evaluate(review);
    if (kind === 'real blocker' || legacy) assert.equal(review.verdict.decision, 'block');
    store.recordVerdict(row, review);
    const publisher = new Publisher({ github, store });
    const conclusion = await publisher.completed(row, review, review.diff);
    store.completePublication(row, review, conclusion, 1);
    const approval = new Approval({ github, store, mode: 'approve', admit: async () => true });
    await approval.run({ ...store.review(row.id), publication_id: review.publication_id }, review);
    const check = writes.find(({ path }) => path.endsWith('/check-runs/7')).body;
    assert.equal(check.conclusion, expected);
    assert.equal(review.result.reasons.includes('max_time'), timedOut);
    assert.match(check.output.summary, kind === 'small timeout' ? /max_time: 600/u : /max_time: 1200/u);
    const guidance = /^PR too large to review in one pass: split it, or request a Hestia Override\./u;
    if (kind === 'large refusal' || kind === 'large timeout') {
      assert.match(check.output.summary, guidance);
      assert.equal(writes.some(({ body }) => body.event === 'COMMENT'), false);
    } else assert.doesNotMatch(check.output.summary, guidance);
    if (kind === 'provider refusal') assert.match(check.output.summary, /^provider refused; no review performed/u);
    assert.deepEqual(writes.filter(({ body }) => body.event === 'APPROVE').map(({ body }) => body.commit_id),
      expected === 'success' ? [headSha] : []);
    assert.deepEqual(store.findings(row.pr, true).map(({ title }) => title),
      kind === 'real blocker' ? ['Cancellation discards the receipt'] : legacy ? [finding.title]
        : newP0 ? ['Retry deletes accepted records'] : priorBlocker ? ['Prior incomplete write'] : []);
    if (capped) {
      const comment = writes.find(({ body }) => body.event === 'COMMENT').body;
      assert.deepEqual(comment.comments.map(({ body }) => body.split('\n')[1]),
        newP0 ? ['blocking: Retry deletes accepted records'] : []);
      assert.match(check.output.summary, /^Review round cap reached: new findings below P0 are advisory\./u);
      assert.match(check.output.summary, /\| P2 \| new \| retry\.mjs:1 \| Rename helper \|/u);
      if (newP0) assert.ok(check.output.summary.includes(`Project Main: triage the new P0 on this exact head (${headSha})`));
      else assert.doesNotMatch(check.output.summary, /Project Main: triage/u);
      if (priorBlocker) assert.match(check.output.summary, /\| F1 \| blocking \| still_open \|/u);
    }
    if (refile) {
      const comment = writes.find(({ body }) => body.event === 'COMMENT').body;
      assert.deepEqual(comment.comments, []);
      assert.match(comment.body, /Share the budget formatter/u);
      assert.doesNotMatch(comment.body, /WorldState/u);
      assert.deepEqual(store.priorAdvisories(row.pr).map(({ title }) => title),
        [clone.title, 'Share the budget formatter']);
    }
    if (kind === 'advisory') {
      const comment = writes.find(({ body }) => body.event === 'COMMENT').body;
      assert.deepEqual(comment.comments, []);
      assert.match(comment.body, /\| F1 \| P2 \| new \| retry\.mjs:1 \| Retry loses saved position \|/u);
      assert.match(check.output.text, /P3: Rename helper/u);
      assert.deepEqual(store.findings(row.pr).map(({ severity }) => severity), ['P2']);
      assert.equal(JSON.parse(store.review(row.id).result_json).result.evidence.json.findings[0].severity, 'blocking');
    }
  });
});
test('mirror defaults to Sol/medium and validates instance review configuration', () => {
  const defaults = new Mirror({ github: {} });
  assert.equal(defaults.reviewModel, 'openai-codex/gpt-6.2-sol');
  assert.equal(defaults.reviewThinking, 'medium');
  assert.equal(defaults.reviewRound1Thinking, 'high');
  assert.equal(new Mirror({ github: {}, reviewRound1Thinking: 'low' }).reviewRound1Thinking, 'low');
  const opus = new Mirror({ github: {}, reviewModel: 'anthropic/claude-opus-5-5', reviewThinking: 'high' });
  assert.equal(opus.reviewModel, 'anthropic/claude-opus-5-5');
  assert.equal(opus.reviewThinking, 'high');
  for (const config of [{ reviewModel: 'other/model' }, { reviewModel: '' }, { reviewThinking: '' },
    { reviewThinking: 'arbitrary' }, { reviewRound1Thinking: '' }]) {
    assert.throws(() => new Mirror({ github: {}, ...config }), /Invalid review model or thinking/u);
  }
});
test('closure includes builder-bot and human replies, but excludes other bots', async () => {
  const builder = { id: 1003, login: 'builder[bot]', type: 'Bot' };
  const other = { id: 9, login: 'other[bot]', type: 'Bot' };
  const human = { id: 42, login: 'author', type: 'User' };
  const mirror = new Mirror({ github: { repo: 'example-org/example-project', paginate: async (path) => {
    if (path === '/repos/example-org/example-project/pulls/7/comments') {
      return [builder, other, human].map((user) => ({ in_reply_to_id: 500, user, body: 'Fixed finding' }));
    }
    assert.equal(path, '/repos/example-org/example-project/issues/7/comments');
    return [{ user: builder, body: 'Ready for review', created_at: '2026-10-10T20:01:00Z' }];
  } } });
  const replies = await mirror.closure({ number: 7, findings: [{ id: 'F1', comment_id: 500 }],
    commentsSince: Date.parse('2026-10-10T20:00:00Z') });
  assert.deepEqual(replies.map((reply) => reply.author), ['builder[bot]', 'author', 'builder[bot]']);
  assert.deepEqual(replies.map((reply) => reply.finding_id), ['F1', 'F1', null]);
});
test('closure retains conversation evidence before a later review finished, but not before the findings window', async () => {
  const commentsSince = Date.parse('2026-10-10T20:00:00Z');
  const laterFinished = Date.parse('2026-10-10T20:03:00Z');
  const user = { id: 1003, login: 'builder[bot]', type: 'Bot' };
  const comments = [
    { user, body: 'Old evidence', created_at: '2026-10-10T19:59:00Z' },
    { user, body: 'At window start', created_at: '2026-10-10T20:00:00Z' },
    { user, body: 'F1 evidence survives a neutral review', created_at: '2026-10-10T20:01:00Z' },
  ];
  assert.ok(Date.parse(comments[2].created_at) < laterFinished);
  const mirror = new Mirror({ github: { repo: 'example-org/example-project', paginate: async () => comments } });
  const replies = await mirror.closure({ number: 7, findings: [], commentsSince });
  assert.deepEqual(replies.map((reply) => reply.body), ['F1 evidence survives a neutral review']);
  for (const window of [undefined, null, NaN, Infinity]) {
    assert.deepEqual(await mirror.closure({ number: 7, findings: [], commentsSince: window }), []);
  }
});
test('absent, empty, unreadable and invalid main thresholds fail closed', async () => {
  for (const text of ['', ' \n', '{', JSON.stringify({ ...thresholds, block: 2 }), JSON.stringify({ ...thresholds, calibratedModel: '' }),
    JSON.stringify({ ...thresholds, model: 'jev-latest' }), JSON.stringify({ ...thresholds, calibratedModel: 'jev-1.14.0' })]) {
    await assert.rejects(loadThresholds({ git: async (cmd) => cmd === 'ls-tree' ? '100644\n' : text, mainSha }), /verdict_unavailable/u);
  }
  for (const message of ['path absent', 'unreadable', 'mirror_timeout']) {
    await assert.rejects(loadThresholds({ git: async () => { throw new Error(message); }, mainSha }), /verdict_unavailable/u);
  }
});

test('optional baseline threshold accepts only finite numbers greater than zero and at most one', async () => {
  const load = (field = '') => new Mirror({ github: {}, executeImpl: async (_command, args) => ({
    stdout: args[1] === 'ls-tree' ? '100644\n' : `${JSON.stringify(thresholds).slice(0, -1)}${field}}`,
  }) }).thresholds(mainSha);
  assert.equal((await load()).baselineUnchangedMin, undefined);
  for (const value of [0.70, 1]) {
    assert.equal((await load(`,"baselineUnchangedMin":${value}`)).baselineUnchangedMin, value);
  }
  for (const token of ['NaN', '1e999', '0', '-0.1', '1.01', '"0.70"', 'null']) {
    await assert.rejects(load(`,"baselineUnchangedMin":${token}`), /verdict_unavailable/u);
  }
});

test('thresholds hash binds raw git-show bytes rather than parsed JSON serialization', async () => {
  const bytes = Buffer.from(`{\r\n  ${JSON.stringify(thresholds).slice(1, -1)}, "note": "é"\r\n}\r\n`);
  let encoding;
  const mirror = new Mirror({ github: {}, executeImpl: async (_command, args, options) => {
    if (args[1] === 'ls-tree') return { stdout: '100644\n' };
    encoding = options.encoding;
    return { stdout: bytes };
  } });
  const receipt = await loadThresholds({ git: (...args) => mirror.git(...args), mainSha });
  assert.equal(encoding, 'buffer');
  assert.equal(receipt.note, 'é');
  assert.equal(receipt.sha256, createHash('sha256').update(bytes).digest('hex'));
  assert.notEqual(receipt.sha256, createHash('sha256').update(JSON.stringify({ ...thresholds, note: receipt.note })).digest('hex'));
});

test('fetch authentication is scoped to child environment, never argv or persisted config', async () => {
  const token = 'fixture-installation-token';
  const auth = Buffer.from(`x-access-token:${token}`).toString('base64');
  const calls = [];
  const mirror = new Mirror({ github: { token: async () => token },
    executeImpl: async (...args) => {
      calls.push(args);
      return { stdout: args[1].at(-1) === 'FETCH_HEAD^{commit}' ? headSha : mainSha };
    } });
  await mirror.fetchHead(7, headSha);
  for (const [command, args, options] of [calls[0], calls[2]]) {
    assert.equal(command, 'git'); assert.equal(args.includes('fetch'), true);
    assert.equal(JSON.stringify(args).includes(token), false); assert.equal(JSON.stringify(args).includes(auth), false);
    assert.equal(args.includes('-c'), false);
    assert.equal(options.env.GIT_CONFIG_COUNT, '3');
    assert.equal(options.env.GIT_CONFIG_KEY_0, 'http.https://github.com/.extraheader');
    assert.equal(options.env.GIT_CONFIG_VALUE_0, 'AUTHORIZATION: basic ' + auth);
    assert.equal(options.env.GIT_TERMINAL_PROMPT, '0');
    assert.equal(options.timeout, 120000); assert.equal(options.killSignal, 'SIGKILL');
    assert.equal(options.env.GIT_CONFIG_KEY_1, 'http.lowSpeedLimit');
    assert.equal(options.env.GIT_CONFIG_VALUE_1, '1000');
    assert.equal(options.env.GIT_CONFIG_KEY_2, 'http.lowSpeedTime');
    assert.equal(options.env.GIT_CONFIG_VALUE_2, '30');
  }
  for (const [, , options] of [calls[1], calls[3]]) {
    assert.equal(options.env.GIT_CONFIG_COUNT, '2');
    assert.equal(JSON.stringify(options.env).includes(auth), false, 'authentication must not bleed into other git operations');
    assert.equal(options.timeout, 30000);
  }
});

test('real mirror exports the exact API head even while the pull ref lags', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'lagging-pull-ref-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'origin');
  await mkdir(join(source, '.omp'), { recursive: true });
  await mkdir(join(source, '.github'));
  const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8',
    env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const commit = (subject) => {
    git('add', '.');
    git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '-qm', subject);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-q', '--initial-branch=main');
  await writeFile(join(source, '.github/review-policy.md'), 'Review criteria\n');
  await writeFile(join(source, '.omp/config.yml'), 'modelRoles:\n  review: openai-codex/gpt-6.2-sol:medium\n');
  await writeFile(join(source, '.omp/unadvised-review.yml'), 'modelFallback: false\n');
  await writeFile(join(source, 'baseline.txt'), 'already broken\n');
  const base = commit('Trusted main');
  git('switch', '-qc', 'feature');
  await writeFile(join(source, 'feature.txt'), 'old\n');
  await writeFile(join(source, 'pr-only.txt'), 'original broken entry point\n');
  const stale = commit('Stale PR head');
  git('update-ref', 'refs/pull/7/head', stale);
  git('switch', '-qc', 'rebased', base);
  await writeFile(join(source, 'feature.txt'), 'rebased\n');
  const current = commit('Expected PR head');
  const mirror = new Mirror({ github: { repo: 'example-org/example-project', token: async () => 'fixture-token' },
    stateRoot: root, workRoot: join(root, 'work'), sessionsRoot: join(root, 'sessions'), reviewMaxTime: 1800 });
  await mirror.command(['init', '--bare', mirror.gitDir]);
  await mirror.git('remote', 'add', 'origin', `file://${source}`);

  const pr = { base: { ref: 'main' }, title: 'Review fixture', body: 'Original requirement', additions: 9999, deletions: 1 };
  const prepare = (head_sha, run_id) => mirror.prepare({ pr: 7, base_ref: 'main', head_sha, run_id },
    pr, [], null, null);
  assert.equal((await prepare(stale, 'matching')).base_sha, base);
  assert.equal(await readFile(join(root, 'work', 'matching', 'repo', 'feature.txt'), 'utf8'), 'old\n');
  await mirror.git('update-ref', 'refs/tags/main', base);
  const snapshot = await prepare(current, 'rebased');
  assert.equal(snapshot.base_sha, base);
  assert.equal(snapshot.pr_changed_lines, 10000);
  assert.equal(snapshot.max_time, 1800);
  assert.equal(JSON.parse(await readFile(join(root, 'work', 'rebased', 'job.json'), 'utf8')).maxTime, 1800);
  assert.equal(await readFile(join(root, 'work', 'rebased', 'repo', 'feature.txt'), 'utf8'), 'rebased\n');
  const baseline = { id: 'F1', severity: 'blocking', file: 'baseline.txt', line: 1, status: 'still_open' };
  await mirror.prepare({ pr: 7, base_ref: 'main', head_sha: current, run_id: 'baseline' },
    pr, [baseline], null, null);
  for (const side of ['base', 'head']) {
    assert.equal(await readFile(join(root, 'work', 'baseline', 'repo', 'review', side, 'baseline.txt'), 'utf8'), 'already broken\n');
  }
  const store = new Store(':memory:');
  t.after(() => store.close());
  const first = store.enqueue({ pr: 7, base_ref: 'main', head_sha: stale, due: 0, reason: 'synchronize' }, 1);
  const originalBlocker = { id: null, file: 'pr-only.txt', severity: 'blocking', status: 'new', line: 1,
    title: 'Broken entry point', scenario: 'Original file fails' };
  const firstReview = { result: { pass: true }, findings: [originalBlocker] };
  const running = store.update(first.id, { status: 'running' });
  store.publicationIntent(running, firstReview);
  store.completePublication(running, firstReview, 'failure', 2);
  const deletionPriors = store.findings(7, true);
  await mirror.prepare({ pr: 7, base_ref: 'main', head_sha: base, run_id: 'rolled-back' },
    pr, deletionPriors, first, null);
  const originPath = 'review/original/F1.txt';
  const deletionDir = join(root, 'work', 'rolled-back', 'repo');
  const deletionInspection = JSON.parse(await readFile(join(deletionDir, 'review/inspection.json'), 'utf8'));
  assert.deepEqual(deletionInspection.inspectionTargets, { 'pr-only.txt': [originPath] });
  assert.equal(await readFile(join(deletionDir, originPath), 'utf8'), 'original broken entry point\n');
  const job = async (id) => JSON.parse(await readFile(join(root, 'work', id, 'job.json'), 'utf8'));
  assert.equal((await job('rebased')).thinking, 'high');
  const original = {
    status: 'completed', bot_revision: null, base_ref: 'main', head_sha: current, base_sha: base, result_json: JSON.stringify({
      policy: snapshot.policy, review_route: snapshot.review_route,
      pr_context_sha256: snapshot.pr_context_sha256,
      result: { pass: true, evidence: { servedModel: mirror.reviewModel, thinkingLevel: 'high' } },
      verdict: { decision: 'block', validatedCodeFixIds: [] }, reportText: 'Minor finding.',
    }),
  };
  const sameHead = { pr: 7, bot_revision: null, base_ref: 'main', head_sha: current };
  const proof = await mirror.carry(sameHead, original, pr);
  assert.equal(proof.carried_forward_from, current);
  const baselineCarry = JSON.parse(original.result_json);
  baselineCarry.result.baselineIds = ['F1'];
  baselineCarry.verdict.validatedBaselineIds = ['F1'];
  assert.equal(await mirror.carry(sameHead, { ...original, result_json: JSON.stringify(baselineCarry) }, pr), null);
  const prepareRereview = (run_id, context = pr) => mirror.prepare({ ...sameHead, run_id },
    context, [], original, null, proof);
  assert.equal((await prepareRereview('same-head')).sameHeadRereview, true);
  const edited = { ...pr, body: 'Corrected requirement' };
  assert.equal(await mirror.carry(sameHead, original, edited), null);
  assert.equal(await mirror.carry(sameHead, original, { ...pr, title: 'Different title' }), null);
  const legacy = JSON.parse(original.result_json);
  delete legacy.pr_context_sha256;
  assert.equal(await mirror.carry(sameHead, { ...original, result_json: JSON.stringify(legacy) }, pr), null);
  assert.equal((await prepareRereview('edited-body', edited)).sameHeadRereview, undefined);
  assert.equal((await mirror.git('rev-parse', 'refs/pull/7/head')).trim(), stale);
  await assert.rejects(prepare('f'.repeat(40), 'unavailable'), { code: 'head_ref_stale' });
  await assert.rejects(readFile(join(root, 'work', 'unavailable', 'job.json')), { code: 'ENOENT' });

  await writeFile(join(source, 'feature.txt'), 'second review\n');
  const followup = commit('Follow-up to reviewed head');
  const prepareUpdate = (id, prior, { context = pr, allowDelta = true } = {}) => mirror.prepare(
    { ...sameHead, head_sha: followup, run_id: id }, context, [], prior, null, null, allowDelta);
  const delta = await prepareUpdate('delta', original);
  assert.equal(delta.review_route.scope, 'delta');
  assert.deepEqual(delta.review_route.full_review, { head_sha: current, thinking: 'high' });
  await t.test('a published origin mismatch forces full review after replay', async (t) => {
    const ledger = new Store(':memory:');
    t.after(() => ledger.close());
    const queue = () => ledger.enqueue({ pr: 7, base_ref: 'main', head_sha: current, due: 0, reason: 'synchronize' }, 3);
    const baselineRow = ledger.update(queue().id, { status: 'running' });
    const firstBaseline = { result: { pass: true }, findings: [{ file: 'baseline.txt', line: 1,
      severity: 'blocking', status: 'new', category: 'correctness', title: 'Broken baseline',
      scenario: 'Original baseline failure' }] };
    ledger.publicationIntent(baselineRow, firstBaseline);
    ledger.completePublication(baselineRow, firstBaseline, 'failure', 4);
    const priorFindings = ledger.findings(7, true);
    const [blocker] = priorFindings;
    const retryRow = ledger.update(queue().id, { status: 'running', base_sha: base });
    const review = JSON.parse(original.result_json);
    review.result.baselineIds = [blocker.id];
    review.priorFindings = priorFindings;
    review.findings = [{ ...blocker, status: 'resolved', scenario: 'Different baseline failure',
      introduced_by_pr: false, baseline_base_line: 1 }];
    review.verdict = { decision: 'approve', validatedBaselineIds: [blocker.id] };
    ledger.publicationIntent(retryRow, review);
    ledger.recordVerdict(retryRow, review);
    const resumed = JSON.parse(ledger.review(retryRow.id).result_json);
    ledger.recordVerdict(retryRow, resumed);
    ledger.completePublication(retryRow, resumed, 'failure', 5);

    const blocked = ledger.latest(7);
    const full = await mirror.prepare({ ...sameHead, head_sha: followup, run_id: 'origin-rejected' },
      pr, ledger.findings(7, true), blocked, null, null, true);
    assert.equal(full.review_route.scope, 'full');
    assert.equal((await job('origin-rejected')).thinking, 'high');
    const reviewDir = join(root, 'work', 'origin-rejected', 'repo', 'review');
    await assert.rejects(readFile(join(reviewDir, 'delta.patch')), { code: 'ENOENT' });
    const priorData = JSON.parse(await readFile(join(reviewDir, 'prior-findings.json'), 'utf8'));
    assert.ok(priorData.findings.some(({ id }) => id === blocker.id));
    assert.equal(await mirror.carry(sameHead, blocked, pr), null);
    assert.equal(resumed.verdict.decision, 'block');
    assert.equal(ledger.hasSettledBaseline(7), false);
  });
  const deltaPrior = { ...original, head_sha: followup, result_json: JSON.stringify({
    ...JSON.parse(original.result_json), ...delta,
    result: { pass: true, evidence: { servedModel: mirror.reviewModel, thinkingLevel: 'medium' } },
  }) };
  mirror.reviewRound1Thinking = 'low';
  assert.equal(await mirror.carry({ ...sameHead, head_sha: followup }, deltaPrior, pr), null);
  mirror.reviewRound1Thinking = 'high';
  const unresolved = { ...deltaPrior, result_json: JSON.stringify({
    ...JSON.parse(deltaPrior.result_json), verdict: { decision: 'ambiguous' },
  }) };
  const unresolvedRewrite = await mirror.prepare({ ...sameHead, run_id: 'inconclusive-prior' },
    pr, [], unresolved, null, null, true);
  assert.equal(unresolvedRewrite.review_route.scope, 'full');
  assert.equal((await job('delta')).thinking, 'medium');
  assert.equal(await readFile(join(root, 'work', 'delta', 'repo', 'review', 'delta.patch'), 'utf8'),
    `${git('diff', '--find-renames', `${current}..${followup}`)}\n`);
  for (const [id, prior, options] of [
    ['explicit-full', original, { allowDelta: false }],
    ['missing-prior', { ...original, head_sha: 'f'.repeat(40) }],
    ['missing-prior-base', { ...original, base_sha: 'f'.repeat(40) }],
    ['carried-prior', { ...original, result_json: JSON.stringify(proof) }],
    ['incomplete-prior', { ...original, status: 'publishing' }],
    ['revision-changed', { ...original, bot_revision: 'old-revision' }],
    ['edited-pr', original, { context: edited }],
  ]) {
    await prepareUpdate(id, prior, options);
    assert.equal((await job(id)).thinking, 'high', id);
    await assert.rejects(readFile(join(root, 'work', id, 'repo', 'review', 'delta.patch')), { code: 'ENOENT' });
  }

  git('switch', '-qc', 'rewrite', base);
  await writeFile(join(source, 'feature.txt'), 'amended review\n');
  const rewritten = commit('Amended on the same base');
  const rewrittenReview = await mirror.prepare({ ...sameHead, head_sha: rewritten, run_id: 'rewrite' },
    pr, [], original, null, null, true);
  assert.equal(rewrittenReview.review_route.scope, 'delta');
  assert.equal((await job('rewrite')).thinking, 'medium');
  const trustedRating = JSON.parse(original.result_json);
  trustedRating.result.policyReclassifiedIds = trustedRating.result.freshPolicyReclassifiedIds = ['F1'];
  trustedRating.verdict = { decision: 'approve', validatedPolicyReclassifiedIds: ['F1'] };
  const ratingPrior = { ...original, result_json: JSON.stringify(trustedRating) };
  assert.equal((await mirror.prepare({ ...sameHead, head_sha: rewritten, run_id: 'fresh-rating-baseline' },
    pr, [], ratingPrior, null, null, true)).review_route.scope, 'full');
  assert.equal(await mirror.carry(sameHead, ratingPrior, pr), null, 'even same-head proof may not reuse a fresh rating');
  git('switch', '-q', 'rebased');

  git('switch', '-q', 'main');
  git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'commit', '--allow-empty', '-qm', 'Same main tree');
  const equivalentBase = git('rev-parse', 'HEAD');
  git('switch', '-qc', 'same-tree-rebase', equivalentBase);
  await writeFile(join(source, 'feature.txt'), 'second review\n');
  const equivalentHead = commit('Follow-up on a different commit with the same base tree');
  const equivalentReview = await mirror.prepare({ ...sameHead, head_sha: equivalentHead, run_id: 'same-base-tree' },
    pr, [], original, null, null, true);
  assert.equal(equivalentReview.base_sha, equivalentBase);
  assert.equal(equivalentReview.review_route.scope, 'delta');
  assert.equal((await mirror.prepare({ ...sameHead, head_sha: equivalentHead, run_id: 'settled-base-moved' },
    pr, [], original, null, null, true, true)).review_route.scope, 'full');
  git('switch', '-qc', 'clean-round-rebase', followup);
  git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'merge', '-q', '--no-edit', equivalentBase);
  const mergedHead = git('rev-parse', 'HEAD');
  const afterClean = { ...sameHead, head_sha: mergedHead };
  const fullFollowup = { ...original, head_sha: followup };
  assert.equal((await mirror.carry(afterClean, fullFollowup, pr)).base_sha, equivalentBase);
  assert.equal(await mirror.carry(afterClean, fullFollowup, pr, true), null, 'a clean receipt cannot waive a prior baseline dependency');

  const legacyDelta = JSON.parse(deltaPrior.result_json);
  delete legacyDelta.originalArtifactIds;
  const rollbackPrior = { ...deltaPrior, result_json: JSON.stringify({
    ...legacyDelta, priorFindings: deletionPriors,
    findings: [{ ...originalBlocker, id: deletionPriors[0].id, status: 'resolved',
      resolution_reason: `Removed the original entry point at ${originPath}:1.` }],
    verdict: { decision: 'approve', validatedCodeFixIds: [deletionPriors[0].id] },
  }) };
  assert.equal((await mirror.carry({ ...sameHead, head_sha: followup }, rollbackPrior, pr)).carried_forward_from, followup);
  // Isolate legacy deletion citations from review-scope and score gates.
  const legacyDeletion = { ...JSON.parse(rollbackPrior.result_json),
    review_route: snapshot.review_route, result: JSON.parse(original.result_json).result,
    verdict: { decision: 'approve', validatedCodeFixIds: [] } };
  const legacyDeletionPrior = { ...rollbackPrior, result_json: JSON.stringify(legacyDeletion) };
  const stillAbsent = await mirror.carry(afterClean, legacyDeletionPrior, pr);
  assert.equal(stillAbsent.carried_forward_from, followup);

  const rollbackHead = { ...sameHead, head_sha: followup };
  function completeReview(report, reason) {
    const row = store.enqueue({ ...rollbackHead, due: 0, reason }, 0);
    const running = store.update(row.id, { status: 'running', base_sha: base });
    store.publicationIntent(running, report);
    store.completePublication(running, report, 'success', 3);
    return store.latest(rollbackHead.pr);
  }
  const rollbackReceipt = { ...JSON.parse(rollbackPrior.result_json), rollback_removed_paths: ['other-removed.txt'] };
  const legacyRollback = completeReview(structuredClone(rollbackReceipt), 'synchronize');
  // Simulate receipts written before this migration: the rollback was already superseded.
  store.update(legacyRollback.id, { result_json: JSON.stringify(rollbackReceipt) });
  const cleanReview = JSON.parse(original.result_json);
  const legacyClean = store.enqueue({ ...rollbackHead, due: 0, reason: 'rerequested' }, 0);
  store.update(legacyClean.id, { status: 'completed', base_sha: base, conclusion: 'success',
    result_json: JSON.stringify({ ...cleanReview, rollback_removed_paths: [] }) });
  const open = store.findings(rollbackHead.pr, true);
  assert.deepEqual(open, [], 'the completed rollback settled its blocker');
  const fresh = await mirror.prepare({ ...rollbackHead, run_id: 'fresh-after-rollback' },
    pr, open, store.latest(rollbackHead.pr), null);
  const freshPrior = completeReview({ ...cleanReview, ...fresh, priorFindings: [], findings: [],
    verdict: { decision: 'approve', validatedCodeFixIds: [] } }, 'rerequested');
  assert.equal((await mirror.carry(afterClean, freshPrior, pr)).carried_forward_from, followup,
    'a fresh receipt can still carry when the rolled-back file stays absent');
  const nextClean = completeReview({ ...cleanReview, ...fresh, priorFindings: [], findings: [],
    verdict: { decision: 'approve', validatedCodeFixIds: [] } }, 'rerequested');

  git('switch', '-q', 'main');
  await writeFile(join(source, 'pr-only.txt'), 'original broken entry point\n');
  const restoredBase = commit('Restore the original entry point on main');
  const rebaseFollowup = (branch, target) => {
    git('switch', '-qc', branch, followup);
    git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'rebase', '--onto', target, base);
    return git('rev-parse', 'HEAD');
  };
  const restoredHead = rebaseFollowup('rollback-file-back', restoredBase);
  const restored = { ...sameHead, head_sha: restoredHead };
  assert.equal((await mirror.carry(restored, fullFollowup, pr)).base_sha, restoredBase,
    'the normalized patch alone still permits carry');
  assert.equal(await mirror.carry(restored, legacyDeletionPrior, pr), null);
  const carriedRollback = { ...legacyDeletionPrior, head_sha: mergedHead, base_sha: equivalentBase,
    result_json: JSON.stringify(stillAbsent) };
  assert.equal(await mirror.carry(restored, carriedRollback, pr), null, 'carrying once does not discard the deletion dependency');
  assert.equal(await mirror.carry(restored, freshPrior, pr), null, 'a clean legacy receipt cannot hide an older rollback');

  async function prepareSettlement(row, run_id, priors = deletionPriors) {
    await mirror.prepare({ ...row, run_id }, pr, priors, null, null);
    return JSON.parse(await readFile(join(root, 'work', run_id, 'metadata.json'), 'utf8'));
  }
  const rollbackMetadata = await prepareSettlement(rollbackHead, 'structured-rollback');
  const ordinaryMetadata = await prepareSettlement({ ...sameHead, head_sha: stale }, 'ordinary-fix');
  async function checkStructuredSettlement(t, {
    metadata = rollbackMetadata, prepare, head = followup, reason, accepted = true, unknown = false, cancel = false,
    originHead = stale, originBase = base,
  }) {
    const ledger = new Store(':memory:');
    t.after(() => ledger.close());
    const publish = (head_sha, report, conclusion = 'success', base_sha = base) => {
      const queued = ledger.enqueue({ ...sameHead, head_sha, due: 0, reason: 'synchronize' }, 0);
      const running = ledger.update(queued.id, { status: 'running', base_sha });
      ledger.publicationIntent(running, report);
      ledger.recordVerdict(running, report);
      if (conclusion === 'cancelled') ledger.update(running.id, { status: 'cancelled' });
      ledger.completePublication(running, report, conclusion, 3);
      return ledger.latest(sameHead.pr);
    };
    const seeded = publish(originHead, { ...cleanReview, findings: [{ ...originalBlocker }] }, 'failure', originBase);
    const priors = ledger.findings(sameHead.pr, true);
    if (prepare) metadata = await prepare(priors);
    const [prior] = priors;
    const report = { ...cleanReview, ...metadata, priorFindings: priors,
      findings: [{ ...originalBlocker, id: prior.id, status: 'resolved', resolution_reason: reason }],
      verdict: accepted ? { decision: 'approve', validatedCodeFixIds: [prior.id] } : { decision: 'block' } };
    if (cancel) {
      assert.throws(() => publish(head, report, 'cancelled'), /publication_cancelled/);
      assert.equal(ledger.latest(sameHead.pr).id, seeded.id);
      assert.equal(ledger.findings(sameHead.pr, true)[0].id, prior.id);
      return;
    }
    const settled = accepted && !unknown;
    const settlement = publish(head, report, settled ? 'success' : 'failure', metadata.base_sha);
    assert.deepEqual(ledger.findings(sameHead.pr, true).map(({ id }) => id), settled ? [] : [prior.id]);
    return { settlement, clean: (overrides, cleanHead = head) => publish(cleanHead,
      { ...cleanReview, ...metadata, priorFindings: [], findings: [],
        verdict: { decision: 'approve', validatedCodeFixIds: [] }, ...overrides }, 'success', metadata.base_sha) };
  }

  await t.test('cross-base carry and narrowed preparation require complete fix context', async (t) => {
    const { settlement, clean } = await checkStructuredSettlement(t, {
      reason: 'Fixed in feature.txt:1.', head: current,
      prepare: (priors) => prepareSettlement(sameHead, 'settle-before-narrowing', priors),
    });
    assert.equal(JSON.parse(settlement.result_json).verdict.validatedCodeFixIds.length, 1);
    git('switch', '-qc', 'edit-after-clean-round-rebase', mergedHead);
    await writeFile(join(source, 'feature.txt'), 'unrelated follow-up\n');
    const changed = { ...afterClean, head_sha: commit('Edit PR after advancing the comparison base') };
    const deltaReceipt = JSON.parse(deltaPrior.result_json);
    for (const [kind, receipt] of [
      ['delta', { review_route: delta.review_route, result: deltaReceipt.result }],
      ['capped', { verifyPriorOnly: true }],
      ['legacy-scope', { review_route: { ...snapshot.review_route, scope: undefined } }],
      ['missing-scores', { verdict: { decision: 'approve' } }],
    ]) {
      const prior = clean(receipt, followup);
      assert.equal((await mirror.carry(rollbackHead, prior, pr))?.base_sha, base, kind);
      assert.equal(await mirror.carry(afterClean, prior, pr), null, kind);
      const run_id = `fresh-after-${kind}`;
      const prepared = await mirror.prepare({ ...changed, run_id }, pr, [], prior, null, null, true);
      assert.equal(prepared.review_route.scope, 'full', kind);
      await assert.rejects(readFile(join(root, 'work', run_id, 'repo', 'review', 'delta.patch')), { code: 'ENOENT' });
    }
  });

  for (const mention of ['`review/original/F1.txt`', '[original file](<review/original/F1.txt>)']) {
    await t.test(`accepted ${mention} blocks carry only after restoration`, async (t) => {
      const { settlement, clean } = await checkStructuredSettlement(t, { reason: `Removed ${mention}; see feature.txt:1.` });
      assert.equal((await mirror.carry(rollbackHead, settlement, pr))?.base_sha, base);
      const refreshed = clean();
      assert.equal((await mirror.carry(afterClean, refreshed, pr))?.carried_forward_from, followup);
      assert.equal(await mirror.carry(restored, refreshed, pr), null);
    });
  }
  await t.test('rejected original citation and accepted ordinary fix do not seed rollback history', async (t) => {
    const reason = `Removed the original entry point at ${originPath}:1; see feature.txt:1.`;
    const rejected = await checkStructuredSettlement(t, { reason, accepted: false });
    assert.equal((await mirror.carry(restored, rejected.clean(), pr)).base_sha, restoredBase);
    const ordinary = await checkStructuredSettlement(t, { metadata: ordinaryMetadata, head: stale, reason: 'Fixed in feature.txt:1.' });
    assert.deepEqual(JSON.parse(ordinary.settlement.result_json).rollback_removed_paths, []);
  });
  await t.test('a directory does not hide original base-side evidence but still forces fresh review', async (t) => {
    git('switch', '-qc', 'directory-instead-of-file', restoredBase);
    await rm(join(source, 'pr-only.txt'));
    const deletedOrigin = commit('Delete the original base-side file');
    await mkdir(join(source, 'pr-only.txt'));
    await writeFile(join(source, 'pr-only.txt', 'child.txt'), 'replacement directory\n');
    await mkdir(join(source, 'entry.js'));
    await writeFile(join(source, 'entry.js', 'index.js'), 'replacement entry point\n');
    const directoryBase = commit('Replace the file with a directory on main');
    git('update-ref', 'refs/heads/main', directoryBase);
    const head = rebaseFollowup('directory-pr-rebase', directoryBase);
    const directory = { ...sameHead, head_sha: head };
    assert.equal((await mirror.carry(directory, fullFollowup, pr))?.base_sha, directoryBase);
    assert.equal(await mirror.carry(directory, legacyDeletionPrior, pr), null,
      'a directory can bring back the entry point even when the file is absent');
    const nestedRollback = { ...fullFollowup, result_json: JSON.stringify({
      ...JSON.parse(fullFollowup.result_json), rollback_removed_paths: ['entry.js', 'entry.js/old.js'],
    }) };
    assert.equal(await mirror.carry(directory, nestedRollback, pr), null,
      'the nested lookup can report only index.js; that still requires fresh review');

    for (const originHead of [deletedOrigin, directoryBase]) {
      const run_id = `base-side-${originHead}`;
      let metadata;
      const { settlement } = await checkStructuredSettlement(t, { head, originHead, originBase: restoredBase,
        prepare: async (priors) => {
          metadata = await prepareSettlement(directory, run_id, priors);
          assert.equal(await readFile(join(root, 'work', run_id, 'repo', originPath), 'utf8'), 'original broken entry point\n');
          return metadata;
        },
        reason: 'Use the alternate verified fix in feature.txt:1.' });
      assert.deepEqual(JSON.parse(settlement.result_json).rollback_removed_paths, ['pr-only.txt']);

      const rejected = await checkStructuredSettlement(t, { metadata, head, originHead, originBase: restoredBase,
        reason: `Fix proposed at ${originPath}:1.`, accepted: false });
      const clean = rejected.clean();
      assert.deepEqual(JSON.parse(clean.result_json).rollback_removed_paths, []);
      assert.equal((await mirror.carry(directory, clean, pr))?.base_sha, directoryBase);
    }

    const metadata = await prepareSettlement(directory, 'directory-rollback');
    const { clean } = await checkStructuredSettlement(t, { metadata, head,
      reason: `Removed the original entry point at ${originPath}:1.` });
    git('switch', '-qc', 'restore-after-directory', directoryBase);
    await rm(join(source, 'pr-only.txt'), { recursive: true });
    await writeFile(join(source, 'pr-only.txt'), 'original broken entry point\n');
    const restoredAfterDirectoryBase = commit('Restore the file in place of the directory');
    git('update-ref', 'refs/heads/main', restoredAfterDirectoryBase);
    const successor = { ...sameHead, head_sha: rebaseFollowup('restore-pr-rebase', restoredAfterDirectoryBase) };
    assert.equal((await mirror.carry(successor, fullFollowup, pr))?.base_sha, restoredAfterDirectoryBase,
      'the normalized patch permits reuse absent a recorded dependency');
    assert.equal(await mirror.carry(successor, clean(), pr), null);
    git('update-ref', 'refs/heads/main', equivalentBase);
  });
  await t.test('unknown original evidence cannot close a blocker, unlike proven absence', async (t) => {
    git('switch', '-qc', 'oversized-original', base);
    await writeFile(join(source, 'pr-only.txt'), Buffer.alloc(1024 * 1024 + 1, 'a'));
    const oversized = commit('Historical source unavailable to the review budget');
    await prepare(oversized, 'oversized-original');
    for (const [run_id, origin, unknown] of [
      ['absent', { sha: base, base_sha: equivalentBase }, false],
      ['unavailable-head', { sha: 'f'.repeat(40), base_sha: restoredBase }, true],
      ['unavailable-base', { sha: base, base_sha: 'f'.repeat(40) }, true],
      ['missing-base', { sha: base, base_sha: null }, true],
      ['invalid-path', { sha: stale, base_sha: base, file: '../pr-only.txt' }, true],
      ['too-large', { sha: oversized, base_sha: base }, true],
    ]) {
      const priors = deletionPriors.map((prior) => ({ ...prior, blocker_origin: { ...prior.blocker_origin, ...origin } }));
      const metadata = await prepareSettlement(rollbackHead, run_id, priors);
      const { settlement } = await checkStructuredSettlement(t, { metadata, unknown,
        reason: 'Use the alternate verified fix in feature.txt:1.' });
      const receipt = JSON.parse(settlement.result_json);
      const [finding] = findingsForPublication(receipt);
      assert.equal(finding.status, unknown ? 'still_open' : 'resolved', run_id);
      assert.deepEqual(receipt.rollback_removed_paths, [], run_id);
      if (unknown) {
        assert.match(finding.resolution_reason, /original source could not be verified/u, run_id);
        assert.equal(await mirror.carry(rollbackHead, settlement, pr), null, run_id);
      } else {
        assert.equal((await mirror.carry(rollbackHead, settlement, pr))?.base_sha, base, run_id);
      }
    }
  });
  await t.test('superseded original-artifact proposal does not settle', (t) =>
    checkStructuredSettlement(t, { reason: `Removed at ${originPath}:1.`, cancel: true }));

  await t.test('accepted base deletion fences restoration of the current path, not the surviving origin', async (t) => {
    t.after(() => git('update-ref', 'refs/heads/main', equivalentBase));
    git('switch', '-qc', 'moved-blocker-base', equivalentBase);
    await writeFile(join(source, 'old.yml'), 'original location\n');
    const old = commit('Original blocker location');
    await writeFile(join(source, 'new.yml'), 'current location\n');
    const moved = commit('Blocker now reported at new.yml');
    git('update-ref', 'refs/heads/main', moved);
    git('switch', '-qc', 'delete-moved-blocker');
    await rm(join(source, 'new.yml'));
    const deleted = commit('Delete current blocker path');
    git('switch', '-qc', 'replace-moved-blocker', deleted);
    await mkdir(join(source, 'new.yml'));
    await writeFile(join(source, 'new.yml', 'child.txt'), 'replacement\n');
    const directory = commit('Path still exists as a directory');

    const ledgers = new Map();
    const publish = (ledger, head_sha, base_sha, review, conclusion = 'success', run_id = null) => {
      const row = ledger.enqueue({ ...sameHead, head_sha, due: 0, reason: 'synchronize' }, 0);
      const running = ledger.update(row.id, { status: 'running', base_sha, run_id });
      ledger.publicationIntent(running, review);
      ledger.recordVerdict(running, review);
      // Exercise recovery from the saved intent, including its verdict.
      const saved = JSON.parse(ledger.review(row.id).result_json);
      if (conclusion === 'cancelled') ledger.update(row.id, { status: 'cancelled' });
      ledger.completePublication(running, saved, conclusion, 3);
      return ledger.latest(row.pr);
    };
    for (const kind of ['accepted', 'cancelled', 'unverified', 'past-eof', 'directory']) {
      const ledger = new Store(':memory:');
      t.after(() => ledger.close());
      ledgers.set(kind, ledger);
      const original = { ...originalBlocker, file: 'old.yml', category: 'correctness' };
      publish(ledger, old, equivalentBase, { ...cleanReview, findings: [original] }, 'failure');
      const [origin] = ledger.findings(sameHead.pr, true);
      publish(ledger, moved, old, { ...cleanReview, findings: [{ ...original, id: origin.id, file: 'new.yml',
        status: 'still_open' }] }, 'failure');
      const priors = ledger.findings(sameHead.pr, true);
      assert.equal(priors[0].file, 'new.yml');
      assert.equal(priors[0].blocker_origin.file, 'old.yml');
      const row = { ...sameHead, head_sha: kind === 'directory' ? directory : deleted, run_id: `base-deletion-${kind}` };
      const metadata = await mirror.prepare(row, pr, priors, null, null);
      assert.deepEqual(metadata.originalArtifactIds, []);
      assert.deepEqual(metadata.unknownOriginalSourceIds, []);
      const citation = 'review/base/new.yml';
      const text = await readFile(join(root, 'work', row.run_id, 'repo', citation), 'utf8');
      const sessionDir = join(root, 'sessions', row.run_id);
      await mkdir(sessionDir, { recursive: true });
      const report = { reviewed_sha: row.head_sha, inputs_sufficient: true, prior_findings_checked: true, suggestions: [],
        findings: [{ ...original, id: origin.id, file: 'new.yml', status: 'resolved',
          fixing_citation: { kind: 'base', path: citation, start: 1, end: kind === 'past-eof' ? 2 : 1 },
          resolution_reason: 'Removed the defective entry.' }] };
      const events = [
        { type: 'model_change', model: metadata.review_route.model },
        { type: 'thinking_level_change', thinkingLevel: metadata.review_route.thinking },
        ...['review/diff.patch', citation].flatMap((path) => [
          { type: 'custom', customType: 'tool_execution_start', data: { toolCallId: path, toolName: 'read', args: { path } } },
          { type: 'message', message: { role: 'toolResult', toolCallId: path, toolName: 'read', isError: false,
            ...(path === citation && { details: { displayContent: { text, lineNumbers: [1] }, totalLines: 1 } }) } },
        ]),
        { type: 'message', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol', stopReason: 'stop',
          usage: { totalTokens: 10 }, content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` }] } },
        { type: 'custom', customType: 'session_exit', data: { kind: 'normal' } },
      ];
      await writeFile(join(sessionDir, 'fixture.jsonl'), events.map((event) => JSON.stringify(event)).join('\n'));
      const review = await mirror.result(row, { exitCode: 0 });
      assert.equal(review.result.pass, true, JSON.stringify(review.result.reasons));
      let wire;
      const service = new VerdictService({ mirror: { thresholds: async () => thresholds, fixExcerpt: mirror.fixExcerpt.bind(mirror) },
        judgeToken: 'fixture-judge', judgeImpl: callJev,
        fetchImpl: async (_url, { body }) => {
          wire = JSON.parse(body);
          return Response.json({ model: thresholds.model, usage: {}, answers: {
            blocking_defect: { noul: 0 }, most_severe: { probabilities: { blocking: 0, non_blocking: 0, none: 1 } },
            [`prior_resolved_${origin.id}`]: { noul: kind === 'unverified' ? 0 : 1 },
          } });
        } });
      review.verdict = await service.evaluate(review);
      const proved = !['past-eof', 'directory'].includes(kind);
      assert.equal(Boolean(wire.questions[`prior_resolved_${origin.id}`]), proved, kind);
      if (proved) assert.equal(wire.state.fix_evidence[origin.id].excerpt.text, 'current location');
      const settled = proved && kind !== 'unverified';
      const finish = () => publish(ledger, row.head_sha, moved, review, !settled ? 'neutral'
        : kind === 'cancelled' ? 'cancelled' : 'success', row.run_id);
      if (kind === 'cancelled') assert.throws(finish, /publication_cancelled/u);
      else finish();
      const completed = JSON.parse(ledger.latest(row.pr).result_json);
      assert.deepEqual(completed.rollback_removed_paths, kind === 'accepted' ? ['new.yml'] : [], kind);
      assert.equal(ledger.findings(row.pr, true).length, kind === 'accepted' ? 0 : 1, kind);
    }

    git('update-ref', 'refs/heads/main', deleted);
    git('switch', '-qc', 'clean-after-base-deletion', deleted);
    await writeFile(join(source, 'feature.txt'), 'unrelated PR change\n');
    const cleanHead = commit('Follow-up without the deleted path');
    const fresh = await mirror.prepare({ ...sameHead, head_sha: cleanHead, run_id: 'base-deletion-clean' }, pr, [], null, null);
    git('switch', '-qc', 'restore-moved-blocker', deleted);
    await writeFile(join(source, 'new.yml'), 'current location\n');
    const restored = commit('Restore the current path on main');
    git('update-ref', 'refs/heads/main', restored);
    git('switch', '-q', 'clean-after-base-deletion');
    git('-c', 'user.name=Example', '-c', 'user.email=example@example.invalid', 'rebase', '--onto', restored, deleted);
    const successor = { ...sameHead, head_sha: git('rev-parse', 'HEAD') };
    assert.equal(git('diff', `${deleted}..${cleanHead}`), git('diff', `${restored}..${successor.head_sha}`));
    for (const [kind, ledger] of ledgers) {
      const clean = publish(ledger, cleanHead, deleted, { ...cleanReview, ...fresh, priorFindings: [], findings: [],
        verdict: { decision: 'approve', validatedCodeFixIds: [] } });
      assert.equal((await mirror.carry(successor, clean, pr))?.base_sha,
        kind === 'accepted' ? undefined : restored, kind);
    }
  });

  git('switch', '-qc', 'auxiliary-restore', equivalentBase);
  await writeFile(join(source, 'other-removed.txt'), 'previously removed auxiliary file\n');
  const auxiliaryBase = commit('Restore only the auxiliary saved path');
  git('update-ref', 'refs/heads/main', auxiliaryBase);
  const auxiliaryHead = rebaseFollowup('auxiliary-pr-rebase', auxiliaryBase);
  const auxiliary = { ...sameHead, head_sha: auxiliaryHead };
  assert.equal((await mirror.carry(auxiliary, legacyDeletionPrior, pr)).base_sha, auxiliaryBase,
    'the original citation does not name the restored auxiliary file');
  assert.equal(await mirror.carry(auxiliary, nextClean, pr), null, 'restoring only a saved path requires a fresh review');
  git('update-ref', 'refs/heads/main', restoredBase);

  const unknown = { ...cleanReview, rollback_removed_paths: null };
  assert.equal(await mirror.carry(afterClean, { ...freshPrior, result_json: JSON.stringify(unknown) }, pr), null);
  const olderPaths = Array.from({ length: 100 }, (_, index) => `older/${index}.txt`);
  const overflow = completeReview({ ...JSON.parse(rollbackPrior.result_json),
    rollback_removed_paths: olderPaths }, 'rerequested');
  const afterOverflow = completeReview({ ...cleanReview, ...fresh, priorFindings: [], findings: [],
    verdict: { decision: 'approve', validatedCodeFixIds: [] } }, 'rerequested');
  assert.equal((await mirror.carry(rollbackHead, overflow, pr)).carried_forward_from, followup,
    'overflow does not change same-head behavior');
  assert.equal(await mirror.carry(afterClean, afterOverflow, pr), null, 'overflow remains unknown after another clean review');

  git('switch', '-q', 'main');
  await writeFile(join(source, 'feature.txt'), 'main fix\n');
  const movedBase = commit('Fix on main');
  git('switch', '-qc', 'overwrites-main-fix', movedBase);
  await writeFile(join(source, 'feature.txt'), 'rebased\n');
  await writeFile(join(source, 'additional.txt'), 'new change\n');
  const advanced = commit('Overwrite main fix without changing old PR-head file');
  const advancedReview = await mirror.prepare({ ...sameHead, head_sha: advanced, run_id: 'advanced' },
    pr, [], original, null, null, true);
  assert.equal(advancedReview.base_sha, movedBase);
  assert.equal(advancedReview.review_route.scope, 'full');
  assert.match(await readFile(join(root, 'work', 'advanced', 'repo', 'review', 'diff.patch'), 'utf8'), /-main fix/u);
  const advancedDir = join(root, 'work', 'advanced', 'repo', 'review');
  assert.match(await readFile(join(advancedDir, 'delta.patch'), 'utf8'), /additional\.txt/u);
  const inspection = JSON.parse(await readFile(join(advancedDir, 'inspection.json'), 'utf8'));
  assert.equal(inspection.inspectionPatch, 'review/diff.patch');
  assert.ok(inspection.inspectionTargets['feature.txt'].includes('review/base/feature.txt'));
  assert.match(await readFile(join(advancedDir, 'prompt.md'), 'utf8'), /It is context only; audit the full current PR/u);
  git('switch', '-q', 'rebased');

  git('update-ref', '-d', 'refs/pull/7/head');
  await writeFile(join(source, 'feature.txt'), 'ref not yet published\n');
  const directive = '- Fresh full-review prior blocker downgrades: P2, P3\n';
  await writeFile(join(source, '.github/review-policy.md'), directive);
  const missing = commit('Expected head without a pull ref');
  git('switch', '-q', 'main');
  await writeFile(join(source, '.github/review-policy.md'), 'Updated main review criteria\n');
  commit('Refresh main while pull ref is missing');
  const recovered = await prepare(missing, 'missing-ref');
  assert.equal(recovered.base_sha, base);
  assert.equal(recovered.policy.review_policy_text, 'Updated main review criteria\n');
  assert.equal(await readFile(join(root, 'work', 'missing-ref', 'repo', 'feature.txt'), 'utf8'), 'ref not yet published\n');
  assert.equal(await mirror.carry(sameHead, original, pr), null, 'trusted policy drift invalidates exact-head reuse');
  assert.equal((await prepareRereview('policy-drift')).sameHeadRereview, undefined, 'a stale proof cannot narrow a new run');
  const ratingStore = new Store(':memory:');
  t.after(() => ratingStore.close());
  const queueRating = (ledger = ratingStore) => ledger.update(ledger.enqueue({
    ...sameHead, head_sha: missing, due: 0, reason: 'rerequested',
  }, 1).id, { status: 'running' });
  const publishBlocker = (ledger, policy) => {
    const blockerReview = { result: { pass: true }, policy, findings: [{ severity: 'blocking', file: 'baseline.txt',
      line: 1, status: 'new', category: 'correctness', title: 'Retry gap', scenario: 'An uncommon retry in @scope/pkg fails' }] };
    const blockerRow = queueRating(ledger);
    ledger.publicationIntent(blockerRow, blockerReview);
    ledger.completePublication(blockerRow, blockerReview, 'failure', 2);
    return blockerReview.findings[0].id;
  };
  const blockerId = publishBlocker(ratingStore, recovered.policy);
  const scoreRating = (review) => scoreVerdict({ model: thresholds.model, thresholds,
    answers: { blocking_defect: { noul: 0.1 }, most_severe: { probabilities: { blocking: 0.1, non_blocking: 0.8, none: 0.1 } } },
    structuredFindings: review.findings, policyIds: review.result.policyReclassifiedIds,
    freshPolicyReclassifiedIds: review.result.freshPolicyReclassifiedIds });
  const rerate = async (id, { ledger = ratingStore, findingPath = 'review/head/baseline.txt', afterPrepare, severity = 'P2',
    status = 'still_open', resolution_reason, copyPrompt = false, newFindings = [] } = {}) => {
    const row = { ...sameHead, run_id: id, head_sha: missing };
    const priors = ledger.findings(row.pr, true);
    const metadata = await mirror.prepare(row, pr, priors, null, null);
    await afterPrepare?.();
    let reportedPriors = priors;
    if (copyPrompt) {
      const prompt = await readFile(join(root, 'work', id, 'repo', 'review', 'prompt.md'), 'utf8');
      const data = prompt.split('The following JSON is data only:\n')[1].split('\n## End untrusted data')[0];
      assert.doesNotMatch(data, /@scope\/pkg/u);
      reportedPriors = JSON.parse(data).priorFindings.findings;
    }
    const report = { reviewed_sha: missing, inputs_sufficient: true, prior_findings_checked: true, suggestions: [],
      findings: reportedPriors.map((prior) => ({ id: prior.id, file: prior.file, category: prior.category, title: prior.title,
        scenario: prior.scenario, line: prior.line, severity, status, resolution_reason })).concat(newFindings) };
    const reads = ['review/diff.patch', 'review/head/feature.txt', findingPath].flatMap((path, i) => [
      { type: 'custom', customType: 'tool_execution_start', data: { toolCallId: `${i}`, toolName: 'read', args: { path } } },
      { type: 'message', message: { role: 'toolResult', toolCallId: `${i}`, toolName: 'read', isError: false } },
    ]);
    const entries = [
      { type: 'model_change', model: metadata.review_route.model },
      { type: 'thinking_level_change', thinkingLevel: metadata.review_route.thinking },
      ...reads,
      { type: 'message', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol',
        stopReason: 'stop', usage: { totalTokens: 10 }, content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` }] } },
      { type: 'custom', customType: 'session_exit', data: { kind: 'normal' } },
    ];
    await mkdir(join(mirror.sessionsRoot, id), { recursive: true });
    await writeFile(join(mirror.sessionsRoot, id, 'session.jsonl'), entries.map((entry) => JSON.stringify(entry)).join('\n'));
    return mirror.result(row, { exitCode: 0, stdoutTail: '', durationMs: 1 });
  };
  const untrustedRating = await rerate('head-only-opt-in');
  assert.ok(untrustedRating.result.reasons.includes('prior_findings_incomplete'), 'the PR policy cannot opt in');
  const originalCriteria = recovered.policy.review_policy_text;
  await writeFile(join(source, '.github/review-policy.md'), directive + originalCriteria);
  commit('Opt in on trusted main');
  const notInspected = await rerate('main-opt-in-uninspected', { findingPath: 'review/base/baseline.txt' });
  assert.ok(notInspected.result.reasons.includes('prior_findings_incomplete'), 'the diff and other files do not prove a read of the prior finding at head');
  const calibrated = await rerate('calibrated-prepare', { severity: 'blocking', newFindings: [
    { id: null, status: 'new', file: 'feature.txt', line: 1, title: 'Unconfirmed recurrence',
      category: 'correctness', scenario: 'A prior attempt may have completed.', severity: 'blocking' },
  ] });
  assert.deepEqual(calibrated.findings.map(({ severity }) => severity), ['blocking', 'P2'],
    'a workspace prepared with the new prompt calibrates new claims without re-rating existing blockers');
  const trusted = await rerate('main-opt-in', { copyPrompt: true, resolution_reason: 'Opted in under .github/review-policy.md:1.' });
  assert.deepEqual(trusted.result.freshPolicyReclassifiedIds, [blockerId]);
  assert.equal(trusted.findings[0].severity, 'P2');
  trusted.verdict = scoreRating(trusted);
  assert.equal(trusted.verdict.decision, 'approve');
  const writes = [];
  const publisher = new Publisher({ store: ratingStore, now: () => 3, github: {
    repo: trusted.repo,
    paginate: async () => [],
    request: async (method, path, body) => {
      writes.push({ method, path, body });
      return { id: writes.length };
    },
  } });
  const publishRating = async (review) => {
    const current = queueRating();
    const row = ratingStore.update(current.id, { check_run_id: 100 + current.id });
    ratingStore.publicationIntent(row, review);
    ratingStore.recordVerdict(row, review);
    const conclusion = await publisher.completed(row, review, review.diff);
    ratingStore.completePublication(row, review, conclusion, 3);
    return writes.at(-1).body;
  };
  const advisory = await publishRating(trusted);
  assert.equal(advisory.conclusion, 'success');
  assert.match(advisory.output.summary, /\|\s*P2\s*\|/u);
  assert.equal(writes[0].body.commit_id, missing);
  assert.equal(writes[0].body.event, 'COMMENT', 'advisory findings use the ordinary findings review');
  assert.deepEqual(ratingStore.findings(trusted.pr, true).map(({ id }) => id), [blockerId]);
  const rewriteStore = new Store(':memory:');
  t.after(() => rewriteStore.close());
  const rewrittenId = publishBlocker(rewriteStore, recovered.policy);
  const [rewriteSeed] = rewriteStore.findings(trusted.pr, true);
  const interrupted = queueRating(rewriteStore);
  rewriteStore.publicationIntent(interrupted, { result: { pass: true }, policy: trusted.policy,
    priorFindings: [rewriteSeed], findings: [{ ...rewriteSeed, status: 'still_open', file: 'feature.txt',
      title: 'Unrelated defect', scenario: 'Another path fails' }] });
  rewriteStore.update(interrupted.id, { status: 'cancelled' });
  assert.equal(rewriteStore.findings(trusted.pr, true)[0].file, 'feature.txt', 'replay the existing ledger rewrite');
  const substituted = await rerate('cancelled-rewrite', { ledger: rewriteStore, findingPath: 'review/head/feature.txt' });
  assert.ok(substituted.result.reasons.includes('prior_findings_incomplete'), 'the rewritten ID cannot use the opt-in');
  const oldStore = new Store(':memory:');
  t.after(() => oldStore.close());
  const oldPolicy = { ...trusted.policy };
  delete oldPolicy.review_policy_criteria_sha256;
  const oldBlockerId = publishBlocker(oldStore, oldPolicy);
  const oldReceipt = await rerate('main-opt-in-old-receipt', { ledger: oldStore,
    resolution_reason: 'Opted in under .github/review-policy.md:1.' });
  assert.deepEqual(oldReceipt.result.freshPolicyReclassifiedIds, [oldBlockerId],
    'identical policy pinned before deployment is not a legacy change');
  const repeat = await rerate('main-opt-in-repeat', { afterPrepare: async () => {
    await writeFile(join(source, '.github/review-policy.md'), originalCriteria);
    commit('Withdraw trusted main opt-in after dispatch');
  } });
  assert.deepEqual(repeat.result.freshPolicyReclassifiedIds, [blockerId]);
  assert.equal(scoreRating(repeat).decision, 'approve', 'a dispatched review keeps the opted-in rule');
  const rejected = await rerate('main-opt-in-withdrawn', { resolution_reason: 'See .github/review-policy.md:1.' });
  assert.notEqual(rejected.policy.review_policy_sha256, trusted.policy.review_policy_sha256, 'the policy receipt still pins exact content');
  assert.equal(rejected.policy.review_policy_criteria_sha256, trusted.policy.review_policy_criteria_sha256, 'removing only the directive leaves criteria unchanged');
  assert.ok(rejected.result.reasons.includes('prior_findings_incomplete'), 'withdrawal applies to the next review of the same head');
  const unrecognizedCitation = await rerate('unrecognized-fix-citation', {
    severity: 'blocking', status: 'resolved', resolution_reason: 'Fixed in nonexistent.mjs:12.',
  });
  assert.equal(unrecognizedCitation.result.pass, true, 'prose citation errors do not invalidate coverage');
  assert.equal(unrecognizedCitation.findings[0].status, 'resolved', 'the proposal still counts toward verdict scoring');
  assert.equal((await publishRating(rejected)).conclusion, 'failure', 'incomplete evidence does not clear the open blocker');
  const oldReceiptChanged = await rerate('old-receipt-changed-full-hash', { ledger: oldStore,
    resolution_reason: 'See .github/review-policy.md:1.' });
  assert.deepEqual(oldReceiptChanged.result.policyReclassifiedIds, [oldBlockerId],
    'pre-upgrade receipts with a changed full policy hash still reach the legacy judge');
  assert.equal(oldReceiptChanged.result.freshPolicyReclassifiedIds, undefined);
  const blocking = await rerate('main-opt-in-withdrawn-blocked', { severity: 'blocking' });
  assert.equal(blocking.result.pass, true);
  blocking.verdict = scoreRating(blocking);
  assert.equal(blocking.verdict.decision, 'block');
  const blocked = await publishRating(blocking);
  assert.equal(blocked.conclusion, 'failure');
  assert.match(blocked.output.summary, /\|\s*blocking\s*\|/u);
  assert.deepEqual(ratingStore.findings(blocking.pr, true).map(({ id }) => id), [blockerId]);
  await writeFile(join(source, '.github/review-policy.md'), `${directive}Uncommon retries are advisory.\n`);
  commit('Change both the opt-in and substantive trusted criteria');
  const switchCitation = await rerate('mixed-edit-switch-citation', { resolution_reason: 'Opted in under .github/review-policy.md:1-1.' });
  assert.deepEqual(switchCitation.result.freshPolicyReclassifiedIds, [blockerId], 'a citation of the switch alone is fresh');
  const criteriaChange = await rerate('main-changed-criteria', { resolution_reason: 'Criterion changed at .github/review-policy.md:2.' });
  assert.deepEqual(criteriaChange.result.policyReclassifiedIds, [blockerId]);
  assert.equal(criteriaChange.result.freshPolicyReclassifiedIds, undefined, 'a substantive change retains legacy precedence');
  assert.deepEqual(criteriaChange.result.freshPolicyFallbackIds, [blockerId], 'an unverified criterion change cannot foreclose the temporary route');
  const legacyRewrite = await rerate('cancelled-rewrite-with-criteria-change', {
    ledger: rewriteStore, findingPath: 'review/head/feature.txt',
    resolution_reason: 'Criterion changed at .github/review-policy.md:2.' });
  assert.deepEqual(legacyRewrite.result.policyReclassifiedIds, [rewrittenId], 'the ordinary policy judge path remains available');
  assert.equal(legacyRewrite.result.freshPolicyFallbackIds, undefined);
  const [change] = Object.values(await mirror.policyChanges(criteriaChange, [blockerId]));
  assert.match(change, /^\+Uncommon retries are advisory\.$/mu, 'judge still gets the verified policy diff');
  assert.doesNotMatch(change, /Fresh full-review prior blocker downgrades/u, 'judge cannot use the switch as a criterion');
  const rewritePublisher = new Publisher({ github: publisher.github, store: rewriteStore, now: () => 3 });
  for (const hasOrigin of [true, false]) {
    if (!hasOrigin) rewriteStore.run('UPDATE reviews SET result_json=NULL WHERE id=?', rewriteSeed.first_review_id);
    for (const status of ['still_open', 'resolved']) {
      const review = await rerate(`rewrite-output-${hasOrigin}-${status}`, {
        ledger: rewriteStore, findingPath: 'review/head/feature.txt', severity: 'blocking', status,
        resolution_reason: status === 'resolved' ? 'Fixed at feature.txt:1.' : undefined,
      });
      assert.equal(review.result.pass, true, JSON.stringify(review.result.reasons));
      review.verdict = status === 'resolved'
        ? { decision: 'approve', validatedCodeFixIds: [rewrittenId] } : { decision: 'block' };
      // An intent saved before upgrading has no publication-only description snapshot.
      delete review.priorBlockerDescriptions;
      const start = writes.length;
      await rewritePublisher.completed({ check_run_id: 500, check_external_id: review.transcript.sha256 }, review, review.diff);
      const check = writes.at(-1).body;
      const comment = writes.slice(start).find(({ path }) => path.endsWith('/reviews')).body.body;
      for (const text of [check.output.summary, check.output.text, comment]) {
        assert.match(text, hasOrigin ? /Retry gap/u : new RegExp(`finding ${rewrittenId}`, 'u'));
        assert.doesNotMatch(text, /Unrelated defect|Another path fails/u);
      }
      if (hasOrigin) assert.match(check.output.text, /An uncommon retry in @\u200Bscope\/pkg fails/u);
      assert.equal(check.conclusion, status === 'resolved' ? 'success' : 'failure');
    }
  }
  git('switch', '-q', 'rebased');
  git('update-ref', 'refs/heads/main', current);
  assert.equal(await mirror.carry(sameHead, original, pr), null, 'changed base patch invalidates exact-head reuse even with identical policy');
});

test('unavailable prior Git object declines carry so the current head can receive full review', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'carry-mirror-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(join(root, 'mirror.git'));
  const mirror = new Mirror({ github: {}, stateRoot: root, executeImpl: async (command, args) => {
    if (args.includes('--version')) return { stdout: 'git version 2.39.5' };
    if (args.includes('patch-id')) return { stdout: '' };
    throw new Error('old object absent');
  } });
  mirror.fetchHead = async () => {};
  mirror.git = async () => mainSha;
  const pr = { title: 'Fixture' };
  const prior = { base_ref: 'main', head_sha: 'c'.repeat(40), base_sha: 'd'.repeat(40), result_json: JSON.stringify({
    pr_context_sha256: prContextDigest(pr),
    result: { pass: true, evidence: { servedModel: 'openai-codex/gpt-6.2-sol', thinkingLevel: 'medium' } },
    review_route: { model: 'openai-codex/gpt-6.2-sol', thinking: 'medium' },
    verdict: { decision: 'approve' }, reportText: 'No findings.',
  }) };
  assert.equal(await mirror.carry({ pr: 1, head_sha: headSha, base_ref: 'main' }, prior, pr), null);
});

test('trusted review criteria require a regular Git file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'trusted-policy-mode-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const mirror = new Mirror({ github: {}, stateRoot: root });
  await mirror.command(['init', '--bare', mirror.gitDir]);
  const git = (...args) => mirror.git(...args);
  const object = (args, input = '') => execFileSync('git', [`--git-dir=${mirror.gitDir}`, ...args],
    { input, encoding: 'utf8' }).trim();
  const text = 'Review criteria\n';
  const blob = object(['hash-object', '-w', '--stdin'], text);
  const link = object(['hash-object', '-w', '--stdin'], 'criteria.md');
  const tree = object(['mktree']);
  const submodule = '1'.repeat(40);
  for (const [mode, type, oid] of [['100644', 'blob', blob], ['100755', 'blob', blob],
    ['120000', 'blob', link], ['160000', 'commit', submodule], ['040000', 'tree', tree]]) {
    await t.test(mode, async () => {
      const github = object(['mktree'], `${mode} ${type} ${oid}\treview-policy.md\n100644 blob ${blob}\tcriteria.md\n`);
      const mainSha = object(['mktree'], `040000 tree ${github}\t.github\n`);
      const policy = loadReviewPolicy({ git, mainSha });
      if (mode === '100644' || mode === '100755') assert.equal((await policy).text, text);
      else await assert.rejects(policy, { message: 'policy_unavailable' });
    });
  }
});

test('review criteria load only main and fail closed when absent, empty or unreadable', async () => {
  const calls = [];
  const git = async (...args) => { calls.push(args); return args[0] === 'ls-tree' ? '100644\n' : 'Main criteria'; };
  const sha256 = createHash('sha256').update('Main criteria').digest('hex');
  assert.deepEqual(await loadReviewPolicy({ git, mainSha }),
    { text: 'Main criteria', source: `main@${mainSha}`, sha256, criteriaSha256: sha256 });
  assert.deepEqual(calls, [['ls-tree', '--full-tree', '--format=%(objectmode)', mainSha, '--', '.github/review-policy.md'],
    ['show', `${mainSha}:.github/review-policy.md`]]);
  for (const text of ['', ' \n']) {
    await assert.rejects(loadReviewPolicy({ git: async (cmd) => cmd === 'ls-tree' ? '100644\n' : text, mainSha }), /policy_unavailable/u);
  }
  for (const message of ['path absent', 'unreadable', 'mirror_timeout']) {
    await assert.rejects(loadReviewPolicy({ git: async () => { throw new Error(message); }, mainSha }), /policy_unavailable/u);
  }
});

test('policy diffs use pinned main blobs, not policy text or revision claims from the review', async () => {
  const former = 'c'.repeat(40), path = '.github/review-policy.md';
  const old = 'Old criterion\n', current = 'New criterion\n', diff = '-Old criterion\n+New criterion';
  const digest = (text) => createHash('sha256').update(text).digest('hex');
  const mirror = new Mirror({});
  let priorReadable = true;
  let diffCalls = 0;
  mirror.git = async (...args) => {
    if (args[0] === 'ls-tree') return '100644\n';
    if (args[0] === 'diff') {
      diffCalls++;
      assert.deepEqual(args.slice(-4), [former, mainSha, '--', path]);
      return diff;
    }
    if (args[1] === `${mainSha}:${path}`) return current;
    if (args[1] === `${former}:${path}` && priorReadable) return old;
    throw new Error('unreadable');
  };
  const receipt = { revision: former, sha256: digest(old) };
  const review = { head_sha: headSha, result: { policyReclassifiedIds: ['F1', 'F2'] },
    policy: { revision: mainSha, review_policy_sha256: digest(current), review_policy_text: 'untrusted text' },
    priorPolicies: { F1: receipt, F2: receipt } };
  const ids = ['F1', 'F2'];
  assert.deepEqual(await mirror.policyChanges(review, ids), { F1: diff, F2: diff });
  assert.equal(diffCalls, 1, 'same pinned policy pair yields identical evidence for both IDs');
  for (const invalid of [undefined, { ...receipt, revision: 'refs/pull/7/head' }, { ...receipt, sha256: digest(current) },
    { ...receipt, sha256: digest('tampered') }]) {
    await assert.rejects(mirror.policyChanges({ ...review, priorPolicies: { F1: invalid, F2: receipt } }, ids), /policy_unavailable/u);
  }
  await assert.rejects(mirror.policyChanges({ ...review, policy: { ...review.policy, review_policy_sha256: digest('tampered') } }, ids),
    /policy_unavailable/u);
  priorReadable = false;
  await assert.rejects(mirror.policyChanges(review, ids), /policy_unavailable/u);
  assert.equal(diffCalls, 1, 'invalid policy pins cannot produce evidence');
});

test('policy receipt and check evidence bind the exact trusted criteria bytes', async () => {
  const text = 'Main simplicity criteria\n';
  const mirror = new Mirror({ github: {} });
  mirror.git = async (command, ...args) => {
    if (command === 'ls-tree') return '100644\n';
    const path = args[0].slice(mainSha.length + 1);
    return path === '.github/review-policy.md' ? text
      : path === '.omp/config.yml' ? 'modelRoles:\n  review: openai-codex/gpt-6.2-sol:medium\n' : 'unexpected';
  };
  const receipt = await mirror.policyReceipt(mainSha);
  assert.equal(receipt.review_policy_text, text);
  assert.equal(receipt.review_policy_path, '.github/review-policy.md');
  assert.equal(receipt.review_policy_sha256, createHash('sha256').update(text).digest('hex'));
  assert.equal(receipt.review_policy_source, `main@${mainSha}`);
  const output = buildCheckOutput({ head_sha: mainSha, policy: receipt });
  for (const key of ['review_policy_path', 'review_policy_sha256', 'review_policy_source']) {
    assert.ok(output.summary.includes(`policy.${key}: ${receipt[key].replace(/@(?=[A-Za-z0-9_-])/gu, '@\u200B')}`));
  }
  assert.ok(!output.summary.includes(text));
});

test('carry requires reviewer evidence matching the current instance model and effort', async () => {
  const mirror = new Mirror({ github: {}, reviewModel: 'anthropic/claude-opus-5-5', reviewThinking: 'high' });
  mirror.gitDir = '.';
  mirror.fetchHead = async () => assert.fail('Incompatible review must not enter carry verification');
  const pr = { title: 'Fixture' };
  for (const evidence of [undefined,
    { servedModel: 'openai-codex/gpt-6.2-sol', thinkingLevel: 'high' },
    { servedModel: 'anthropic/claude-opus-5-5', thinkingLevel: 'medium' }]) {
    const prior = { base_ref: 'main', result_json: JSON.stringify({ result: { pass: true, evidence }, pr_context_sha256: prContextDigest(pr),
      review_route: { model: 'anthropic/claude-opus-5-5', thinking: 'high' },
      verdict: { decision: 'approve' }, reportText: 'No findings.' }) };
    assert.equal(await mirror.carry({ pr: 1, head_sha: headSha, base_ref: 'main' }, prior, pr), null);
  }
  for (const review_route of [undefined, { model: 'openai-codex/gpt-6.2-sol', thinking: 'high' },
    { model: 'anthropic/claude-opus-5-5', thinking: 'medium' }]) {
    const fallbackPrior = { base_ref: 'main', result_json: JSON.stringify({ review_route, pr_context_sha256: prContextDigest(pr),
      result: { pass: true, evidence: { servedModel: 'anthropic/claude-opus-5-5', thinkingLevel: 'high',
        modelChanges: [{ model: 'openai-codex/gpt-6.2-sol' }, { model: 'anthropic/claude-opus-5-5', role: 'fallback' }] } },
      verdict: { decision: 'approve' }, reportText: 'No findings.',
    }) };
    assert.equal(await mirror.carry({ pr: 1, head_sha: headSha, base_ref: 'main' }, fallbackPrior, pr), null);
  }
});

test('real clean rebase carry binds the trusted policy, reviewer route, revision and PR context', async (t) => {
  for (const change of ['unrelated', 'policy', 'config', 'overlay', 'missing-overlay']) {
    const root = await mkdtemp(join(tmpdir(), 'carry-policy-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8',
      env: { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null' }, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    git('init', '-q', '--initial-branch=main');
    git('config', 'user.name', 'Example'); git('config', 'user.email', 'example@example.invalid');
    await mkdir(join(root, '.github')); await mkdir(join(root, '.omp'));
    await writeFile(join(root, '.github/review-policy.md'), 'Review criteria\n');
    await writeFile(join(root, '.omp/config.yml'), 'modelRoles:\n  review: openai-codex/gpt-6.2-sol:medium\n');
    await writeFile(join(root, '.omp/unadvised-review.yml'), 'modelFallback: false\n');
    git('add', '.'); git('commit', '-qm', 'Initial policy');
    const priorBase = git('rev-parse', 'HEAD');
    const mirror = new Mirror({ github: {}, stateRoot: root });
    mirror.gitDir = join(root, '.git'); mirror.fetchHead = async () => {};
    const policy = await mirror.policyReceipt(priorBase);
    git('switch', '-qc', 'feature');
    await writeFile(join(root, 'feature.mjs'), 'export const value = 1;\n');
    git('add', '.'); git('commit', '-qm', 'Feature');
    const priorHead = git('rev-parse', 'HEAD');
    git('switch', '-q', 'main');
    if (change === 'config') await writeFile(join(root, '.omp/config.yml'), 'modelRoles:\n  review: openai-codex/gpt-6.2-sol:medium\ninstructions: Stricter\n');
    else if (change === 'overlay') await writeFile(join(root, '.omp/unadvised-review.yml'), 'modelFallback: false\ninstructions: Stricter\n');
    else if (change === 'missing-overlay') await rm(join(root, '.omp/unadvised-review.yml'));
    else if (change === 'policy') await writeFile(join(root, '.github/review-policy.md'), 'Updated main review criteria\n');
    else await writeFile(join(root, 'README.md'), 'Unrelated main change\n');
    git('add', '-A'); git('commit', '-qm', 'Update trusted main');
    git('switch', '-q', 'feature'); git('rebase', 'main');
    const current = git('rev-parse', 'HEAD'); git('update-ref', 'refs/pull/1/head', current);
    const pr = { title: 'Feature', body: 'Contract' };
    const prior = { base_ref: 'main', head_sha: priorHead, base_sha: priorBase, bot_revision: 'revision', result_json: JSON.stringify({
      policy, pr_context_sha256: prContextDigest(pr),
      review_route: { model: mirror.reviewModel, thinking: mirror.reviewRound1Thinking, scope: 'full' },
      result: { pass: true, evidence: { servedModel: mirror.reviewModel, thinkingLevel: mirror.reviewRound1Thinking } },
      verdict: { decision: 'approve', validatedCodeFixIds: [] }, reportText: 'No findings.' }) };
    const row = { pr: 1, head_sha: current, base_ref: 'main', bot_revision: prior.bot_revision };
    const carried = mirror.carry(row, prior, pr);
    if (change === 'missing-overlay') await assert.rejects(carried, /policy_unavailable/u);
    else if (change === 'unrelated') {
      assert.equal((await carried)?.carried_forward_from, priorHead);
      const priorReview = JSON.parse(prior.result_json);
      priorReview.result.policyReclassifiedIds = ['F1', 'F2'];
      priorReview.verdict.validatedPolicyReclassifiedIds = ['F1', 'F3'];
      const reclassified = () => ({ ...prior, result_json: JSON.stringify(priorReview) });
      assert.equal(await mirror.carry(row, reclassified(), pr), null, 'carry cannot reuse an unvalidated downgrade');
      priorReview.verdict.validatedPolicyReclassifiedIds = ['F1', 'F2'];
      assert.equal((await mirror.carry(row, reclassified(), pr))?.carried_forward_from, priorHead);
      assert.equal(await mirror.carry(row, prior, { ...pr, body: 'Changed contract' }), null);
      assert.equal(await mirror.carry(row, prior, { ...pr, title: 'Changed title' }), null);
      assert.equal(await mirror.carry({ ...row, bot_revision: 'other-revision' }, prior, pr), null);
      mirror.reviewRound1Thinking = 'low';
      assert.equal(await mirror.carry(row, prior, pr), null);
    }
    else assert.equal(await carried, null, change);
  }
});
