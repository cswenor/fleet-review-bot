import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Mirror } from './mirror.mjs';
import { Store } from './store.mjs';
import { VerdictService } from './verdict-service.mjs';
import { FIX_EVIDENCE_PROTOCOL } from './fix-evidence.mjs';

const model = 'jev-1.13.0';
const thresholds = { model, calibratedModel: model, block: 0.5, approveBlockingMax: 0.3,
  approveSevereMax: 0.05, priorResolvedMin: 0.8 };
const proof = (kind, path, start = 1, end = start) => ({ kind, path, start, end });
const sha = 'a'.repeat(40);

function startControl(stateRoot, workRoot = stateRoot) {
  return spawnSync(process.execPath, ['bot/server.mjs'], { encoding: 'utf8', timeout: 5000,
    env: { ...process.env, STATE_ROOT: stateRoot, WORK_ROOT: workRoot, IMAGE_REVISION: sha,
      REVIEW_BOT_MODE: 'off', GITHUB_WEBHOOK_SECRET: '' } });
}

function transcript(metadata, report, paths, originalRead) {
  const read = (path, details, isError = false) => [
    { type: 'custom', customType: 'tool_execution_start', data: { toolCallId: path, toolName: 'read', args: { path } } },
    { type: 'message', message: { role: 'toolResult', toolCallId: path, toolName: 'read', isError, details } },
  ];
  return [
    { type: 'model_change', model: metadata.review_route.model },
    { type: 'thinking_level_change', thinkingLevel: metadata.review_route.thinking },
    ...paths.flatMap((path) => read(path)),
    ...(originalRead === 'none' ? [] : read(`review/original/${originalRead === 'wrong' ? 'F2' : 'F3'}.txt`, {
      totalLines: 1, displayContent: { lineNumbers: [1], text: 'Old incompatible configuration' },
    }, originalRead === 'failed')),
    { type: 'message', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol', stopReason: 'stop',
      usage: { totalTokens: 10 }, content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` }] } },
    { type: 'custom', customType: 'session_exit', data: { kind: 'normal' } },
  ].map((event) => JSON.stringify(event)).join('\n');
}

test('typed proofs through prepared Git workspace, judge HTTP and guarded SQLite completion', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'typed-fix-'));
  t.after(() => rm(root, { force: true, recursive: true }));
  const git = (...args) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' }).trim();
  const put = (path, text) => writeFile(join(root, path), text);
  const commit = (title) => { git('add', '.'); git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', 'commit', '-qm', title); return git('rev-parse', 'HEAD'); };
  git('init', '-qb', 'main');
  await mkdir(join(root, '.omp'));
  await mkdir(join(root, '.github'));
  await mkdir(join(root, 'bot'));
  await mkdir(join(root, 'review'));
  await put('.omp/config.yml', 'modelRoles:\n  review: openai-codex/gpt-6.2-sol\n');
  await put('.omp/unadvised-review.yml', 'modelFallback: false\n');
  await put('.github/review-policy.md', 'Only regressions block.\n');
  await put('bot/verdict-thresholds.json', JSON.stringify(thresholds));
  await put('docs spec.md', 'Wrong documented guarantee\n');
  await put('review/config.yml', 'disabled: true\n');
  await put('old.yml', 'Old location survives\n');
  await put('origin.yml', 'Old incompatible configuration\n');
  await put('code.mjs', 'export const limit = 0;\n');
  const original = commit('Original defects');
  git('switch', '-qc', 'origin-file-replaced');
  await rm(join(root, 'origin.yml'));
  await mkdir(join(root, 'origin.yml'));
  await put('origin.yml/child', 'Not the original file.\n');
  const replaced = commit('Original head replaced a base file with a directory');
  git('switch', '-qc', 'base-with-moved-blocker', original);
  await rm(join(root, 'origin.yml'));
  await put('new.yml', 'Current defective configuration\n-----BEGIN PRIVATE KEY-----\nsynthetic-private-key-body\n-----END PRIVATE KEY-----\n');
  const base = commit('Comparison base has moved blocker');
  git('update-ref', 'refs/heads/main', base);
  git('switch', '-qc', 'head');
  await put('docs spec.md', 'Still incorrect; previous PR revision.\n');
  const deltaBase = commit('Earlier PR head');
  await put('docs spec.md', 'The documented guarantee is restored.\n\n');
  await put('review/config.yml', 'disabled: false\n');
  await put('code.mjs', 'export const limit = 1;\n');
  await put('mixed.txt', 'redaction-fixture-marker\nmultiline-secret-start\nmultiline-secret-end\nSafe sibling evidence — ✓\n');
  await put('data.bin', Buffer.from([255, 0, 10]));
  await symlink('code.mjs', join(root, 'link.mjs'));
  await rm(join(root, 'new.yml'));
  const head = commit('Fix docs, code and config and remove defective file');
  await put('docs spec.md', 'Working-tree content is not the pinned commit.\n');
  const workRoot = join(root, 'work'), sessionsRoot = join(root, 'sessions');
  const mirror = new Mirror({ github: { repo: 'fixture/repo' }, stateRoot: root, workRoot, sessionsRoot });
  mirror.gitDir = join(root, '.git');
  mirror.fetchHead = async () => {};
  await t.test('a control crash during the metadata write cannot leave a partial startup receipt', async () => {
    const store = new Store(join(root, 'bot.sqlite'));
    try {
      const queued = store.enqueue({ base_ref: 'main', pr: 1, head_sha: head, due: 0, reason: 'synchronize' }, 0);
      const row = store.update(queued.id, { status: 'running', run_id: 'interrupted', bot_revision: sha });
      // Fault injection in the child only: write a prefix at the actual
      // receipt destination, then exit before the rest of the write.
      const options = { stateRoot: root, workRoot, sessionsRoot, github: { repo: 'fixture/repo' } };
      const child = spawnSync(process.execPath, ['--input-type=module', '--eval', `
        import fs from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        const { open, writeFile } = fs;
        const receipt = ${JSON.stringify(join(workRoot, row.run_id, 'metadata.json'))};
        const staging = (path) => path === receipt || path === receipt + '.tmp';
        fs.writeFile = async (path, data, options) => {
          if (!staging(path)) return writeFile(path, data, options);
          await writeFile(path, '{', options);
          process.exit(79);
        };
        fs.open = async (path, ...args) => {
          const file = await open(path, ...args);
          if (staging(path)) {
            const write = file.writeFile.bind(file);
            file.writeFile = async () => {
              await write('{');
              await file.sync();
              process.exit(79);
            };
          }
          return file;
        };
        syncBuiltinESMExports();
        const { Mirror } = await import('./bot/mirror.mjs');
        const mirror = new Mirror(${JSON.stringify(options)});
        mirror.gitDir = ${JSON.stringify(join(root, '.git'))};
        mirror.fetchHead = async () => {};
        await mirror.prepare(${JSON.stringify(row)}, { base: { ref: 'main' }, title: 'Changes' }, [], null, null);
      `], { encoding: 'utf8', timeout: 5000 });
      assert.equal(child.status, 79, child.stderr);
      const restarted = startControl(root, workRoot);
      assert.equal(restarted.status, 1);
      assert.match(restarted.stderr, /Invalid webhook secret/u, 'startup proceeds past the cutover guard');
      assert.deepEqual(store.review(row.id), row);
    } finally { store.close(); }
  });
  const paths = ['docs spec.md', 'old.yml', 'origin.yml', 'review/config.yml', 'code.mjs'];
  const proofs = [proof('head', paths[0]), proof('base', 'review/base/new.yml'), proof('original', 'review/original/F3.txt'),
    proof('head', `review/head/${paths[3]}`), proof('head', paths[4])];
  const pr = { base: { ref: 'main' }, title: 'Fix defects' };
  const earlier = await mirror.prepare({ pr: 1, base_ref: 'main', head_sha: deltaBase, run_id: 'earlier-head' }, pr, [], null, null);
  const previous = { base_ref: 'main', head_sha: deltaBase, base_sha: base, status: 'completed', bot_revision: null,
    result_json: JSON.stringify({ ...earlier, verdict: { decision: 'block' },
      result: { pass: true, evidence: { servedModel: earlier.review_route.model, thinkingLevel: earlier.review_route.thinking } } }) };
  const goodExcerpts = ['The documented guarantee is restored.', 'Current defective configuration',
    'Old incompatible configuration', 'disabled: false', 'export const limit = 1;'];
  const cases = [
    { name: 'mixed head, moved base without export, original and code', texts: goodExcerpts },
    { name: 'fresh delta uses the same protocol; original artifact can come from its historical base', delta: true,
      originHead: replaced, texts: goodExcerpts },
    { name: 'blank head line is real evidence', doc: proof('head', paths[0], 2), docText: '' },
    { name: 'terminal LF does not create another line; wrong original ID', doc: proof('head', paths[0], 3), originalRead: 'wrong', open: ['F1', 'F3'] },
    { name: 'mixed proposals and failed original read', doc: [proofs[0], proofs[1]], originalRead: 'failed', open: ['F1', 'F3'] },
    { name: 'bare reserved namespace and absent original read', doc: proof('head', paths[3]), originalRead: 'none', open: ['F1', 'F3'] },
    { name: 'nonregular, redacted and binary source', doc: proof('head', 'link.mjs'),
      config: proof('head', 'mixed.txt'), code: proof('head', 'data.bin'), open: ['F1', 'F4', 'F5'] },
    { name: 'partial secrets stay off the wire but a safe range in the same file is eligible',
      doc: proof('head', 'mixed.txt', 3), base: proof('base', 'review/base/new.yml', 3),
      config: proof('head', 'mixed.txt', 4), configText: 'Safe sibling evidence — ✓', open: ['F1', 'F2'] },
    { name: 'oversized ordinary-fix payload cannot crowd out its siblings',
      explanation: 'oversized-fix-payload-'.repeat(4096), open: ['F1'], budget: 24000 },
    { name: 'blank explanation leaves intact source ineligible', explanation: ' \n', open: ['F1'] },
    { name: 'redacted explanation and missing pinned path never use prose', explanation: 'redaction-fixture-marker',
      config: proof('head', 'absent.md'), open: ['F1', 'F4'] },
    { name: 'unknown original is still vetoed by the ledger, not the base proof', unknown: true, open: ['F2'] },
    { name: 'global source coverage remains mandatory', noDiff: true, open: ['F1', 'F2', 'F3', 'F4', 'F5'] },
    { name: 'interruption after verdict checkpoint cannot settle siblings', doc: null, cancel: true, open: ['F1', 'F2', 'F3', 'F4', 'F5'] },
  ];
  for (const [index, scenario] of cases.entries()) await t.test(scenario.name, async () => {
    const store = new Store(':memory:');
    try {
      const queue = (head_sha) => store.enqueue({ base_ref: 'main', pr: 1, head_sha, due: 0, reason: 'synchronize' }, 0);
      const seed = queue(scenario.originHead ?? original);
      const findings = store.saveFindings(seed, paths.map((file) => ({ id: null, severity: 'blocking', category: 'correctness',
        file, line: 1, title: file, scenario: 'Supported path has incorrect behavior', status: 'new' })));
      store.update(seed.id, { status: 'completed', base_sha: original, result_json: JSON.stringify({ findings }) });
      const moved = queue(base);
      store.saveFindings(moved, [{ ...findings[1], file: 'new.yml', status: 'still_open' }]);
      store.update(moved.id, { status: 'completed', base_sha: base, result_json: JSON.stringify({ findings: [] }) });
      const priors = store.findings(1, true);
      if (scenario.unknown) priors.find(({ id }) => id === 'F2').blocker_origin = { file: 'not-in-history.yml', sha };
      const row = store.update(queue(head).id, { run_id: `case-${index}`, status: 'running', base_sha: base });
      const metadata = await mirror.prepare(row, pr, priors, scenario.delta ? previous : null, null, null, scenario.delta);
      assert.equal(metadata.review_route.scope, scenario.delta ? 'delta' : 'full');
      assert.deepEqual(metadata.originalArtifactIds, ['F3']);
      assert.deepEqual(metadata.unknownOriginalSourceIds, scenario.unknown ? ['F2'] : []);
      const report = { reviewed_sha: head, inputs_sufficient: true, prior_findings_checked: true, suggestions: [],
        findings: priors.map((prior) => {
          const n = Number(prior.id.slice(1)) - 1;
          return { ...prior, status: 'resolved', fixing_citation: n === 0 && Object.hasOwn(scenario, 'doc') ? scenario.doc
            : n === 1 && scenario.base ? scenario.base : n === 3 && scenario.config ? scenario.config
              : n === 4 && scenario.code ? scenario.code : proofs[n],
          resolution_reason: n === 0 ? scenario.explanation ?? 'Corrected the documented behavior (see Lines 62–77).'
            : 'Removed the cause of the reported failure.' };
        }) };
      const sessionDir = join(sessionsRoot, row.run_id);
      await mkdir(sessionDir, { recursive: true });
      await writeFile(join(sessionDir, 'fixture.jsonl'), transcript(metadata, report,
        ['docs spec.md', ...(scenario.noDiff ? [] : [scenario.delta ? 'review/delta.patch' : 'review/diff.patch'])], scenario.originalRead));
      const review = await mirror.result(row, { exitCode: 0, durationMs: 1 });
      store.publicationIntent(row, review);
      let calls = 0;
      const ids = findings.map(({ id }) => id);
      const expected = scenario.unknown ? ids : scenario.cancel ? ids.slice(1) : ids.filter((id) => !scenario.open?.includes(id));
      const verdict = new VerdictService({ mirror, judgeToken: 'fixture-judge',
        secrets: ['redaction-fixture-marker', 'multiline-secret-start\nmultiline-secret-end'],
        fetchImpl: async (_url, { body }) => {
          calls++;
          assert.doesNotMatch(body, /redaction-fixture-marker|Working-tree content|synthetic-private-key-body|multiline-secret-end/u);
          if (scenario.budget && Buffer.byteLength(body) > scenario.budget) {
            return Response.json({ detail: { error_type: 'max_tokens_exceeded' } }, { status: 400 });
          }
          const { state, questions } = JSON.parse(body);
          const judgeReport = JSON.parse(state.review_report);
          for (const surface of [judgeReport.findings, state.finding_resolutions]) {
            assert.deepEqual(surface, ids.map((id) => ({ id, status: 'resolved', severity: 'blocking' })));
          }
          assert.doesNotMatch(body, /oversized-fix-payload-/u);
          assert.deepEqual(Object.keys(questions).filter((key) => key.startsWith('prior_resolved_')).sort(), expected.map((id) => `prior_resolved_${id}`));
          assert.deepEqual(Object.keys(state.fix_evidence ?? {}).sort(), expected);
          for (const [n, text] of scenario.texts?.entries() ?? []) assert.equal(state.fix_evidence[ids[n]].excerpt.text, text);
          if (Object.hasOwn(scenario, 'docText')) assert.equal(state.fix_evidence.F1.excerpt.text, scenario.docText);
          if (scenario.configText) assert.equal(state.fix_evidence.F4.excerpt.text, scenario.configText);
          return Response.json({ model, usage: {}, answers: { blocking_defect: { noul: 0 },
            most_severe: { probabilities: { blocking: 0, non_blocking: 0, none: 1 } },
            ...Object.fromEntries(ids.map((id) => [`prior_resolved_${id}`, { noul: 1 }])) } });
        } });
      review.verdict = await verdict.evaluate(review);
      assert.equal(calls, scenario.noDiff ? 0 : 1);
      if (!scenario.noDiff) assert.deepEqual(review.verdict.validatedCodeFixIds.slice().sort(), expected);
      store.recordVerdict(row, review);
      assert.equal(store.findings(1, true).length, ids.length);
      if (scenario.unknown) assert.equal(review.verdict.decision, 'block');
      else if (!scenario.noDiff) assert.equal(review.verdict.decision, expected.length === ids.length ? 'approve' : 'ambiguous');
      if (scenario.cancel) store.update(row.id, { status: 'cancelled' });
      const settle = () => store.completePublication(row, JSON.parse(store.review(row.id).result_json), 'neutral', 2);
      if (scenario.cancel) assert.throws(settle, /publication_cancelled/u);
      else settle();
      assert.deepEqual(store.findings(1, true).map(({ id }) => id).sort(), scenario.open ?? []);
      if (scenario.texts) assert.deepEqual(JSON.parse(store.review(row.id).result_json).rollback_removed_paths.sort(), ['new.yml', 'origin.yml']);
    } finally { store.close(); }
  });
});

test('control startup refuses old staged, unjudged and checkpointed attempts without modifying them', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'typed-fix-cutover-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const db = join(root, 'bot.sqlite');
  const store = new Store(db);
  t.after(() => store.close());
  const queue = (pr) => store.enqueue({ base_ref: 'main', pr, head_sha: sha, due: 0, reason: 'synchronize' }, 0);
  const completed = store.update(queue(9).id, { status: 'completed', result_json: JSON.stringify({ historical: true }) });
  const start = () => startControl(root);
  for (const [index, kind] of ['staged', 'malformed', 'unjudged', 'checkpointed'].entries()) {
    const preparing = kind === 'staged' || kind === 'malformed';
    const saved = preparing ? null : JSON.stringify({ result: { pass: true }, findings: [],
      ...(kind === 'checkpointed' && { verdict: { decision: 'approve', validatedCodeFixIds: ['F1'] } }) });
    const status = preparing ? 'running' : 'publishing';
    const run_id = `old-${kind}`;
    await mkdir(join(root, run_id));
    await writeFile(join(root, run_id, 'metadata.json'), kind === 'malformed' ? '{' : '{}');
    const row = store.update(queue(index + 1).id, { status, run_id, result_json: saved });
    const exit = start();
    assert.equal(exit.status, 1);
    assert.match(exit.stderr, /pending attempt without the current fix-evidence protocol/u);
    assert.deepEqual(store.review(row.id), row);
    assert.deepEqual(store.review(completed.id), completed);
    // With a current receipt startup proceeds to the existing config validation.
    if (preparing) await writeFile(join(root, run_id, 'metadata.json'), JSON.stringify({ fix_evidence_protocol: FIX_EVIDENCE_PROTOCOL }));
    else store.update(row.id, { result_json: JSON.stringify({ ...JSON.parse(saved), fix_evidence_protocol: FIX_EVIDENCE_PROTOCOL }) });
  }
  assert.match(start().stderr, /Invalid webhook secret/u);
});
