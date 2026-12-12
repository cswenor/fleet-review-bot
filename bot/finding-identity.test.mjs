import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Mirror } from './mirror.mjs';
import { Store } from './store.mjs';

test('origin receipts preserve the first pinned blocker through retries and same-ID re-reports', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'finding-identity-'));
  const source = join(root, 'origin');
  const path = join(root, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(root, { force: true, recursive: true }); });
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
  await writeFile(join(source, 'base-only.mjs'), 'before();\nrequiredCheck();\nafter();\nfinish();\n');
  commit('Trusted main');
  git('switch', '-qc', 'feature');
  const code = 'function originalHandler() {\nenter();\nprocess(input);\nleave();\nenter();\nprocess(input);\nleave();\n}\n';
  await writeFile(join(source, 'input.mjs'), code);
  await writeFile(join(source, 'base-only.mjs'), 'before();\nafter();\nfinish();\n');
  const original = commit('Introduces defect');
  await writeFile(join(source, '.gitattributes'), 'input.mjs export-subst\n');
  await writeFile(join(source, 'input.mjs'), `// $Format:%h%n$\n${code}`);
  const transformed = commit('Archive expands a line before the handler');
  const mirror = new Mirror({ github: { repo: 'example-org/example-project', token: async () => 'fixture-token' },
    stateRoot: root, workRoot: join(root, 'work'), sessionsRoot: join(root, 'sessions'), reviewRound1Thinking: 'medium' });
  await mirror.command(['init', '--bare', mirror.gitDir]);
  await mirror.git('remote', 'add', 'origin', `file://${source}`);
  const finding = { id: null, status: 'new', severity: 'blocking', category: 'correctness',
    file: 'input.mjs', line: 3, title: 'Unlikely retries leave stale input', scenario: 'Two failures leave stale input',
    fingerprint: '0'.repeat(64), findingFingerprints: ['0'.repeat(64)] };
  let clock = 0;
  const withHeadEvidence = (finding) => ({ ...finding, head_evidence: { file: finding.file, line: finding.line } });
  const review = async (head_sha, findings, sourceRead = 'review/head/input.mjs') => {
    const run_id = `run-${++clock}`;
    git('update-ref', 'refs/pull/7/head', head_sha);
    const queued = store.enqueue({ pr: 7, base_ref: 'main', head_sha, due: 0, reason: 'rerequested' }, clock);
    const row = store.update(queued.id, { status: 'running', run_id });
    await mirror.prepare(row, { base: { ref: 'main' }, title: 'Input processing' }, store.findings(7, true), null, null);
    const events = [
      { type: 'model_change', model: 'openai-codex/gpt-6.2-sol' },
      { type: 'thinking_level_change', thinkingLevel: 'medium' },
      ...['review/diff.patch', sourceRead].flatMap((read, index) => [
        { type: 'custom', customType: 'tool_execution_start', data: { toolCallId: `read-${index}`, toolName: 'read', args: { path: read } } },
        { type: 'message', message: { role: 'toolResult', toolCallId: `read-${index}`, toolName: 'read', isError: false } },
      ]),
      { type: 'message', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol', stopReason: 'stop',
        content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify({ reviewed_sha: head_sha, inputs_sufficient: true,
          prior_findings_checked: true, findings, suggestions: [] })}\n\`\`\`` }], usage: { totalTokens: 10 } } },
      { type: 'custom', customType: 'session_exit', data: { kind: 'normal' } },
    ];
    const session = join(mirror.sessionsRoot, run_id);
    await mkdir(session, { recursive: true });
    await writeFile(join(session, 'session.jsonl'), events.map((event) => JSON.stringify(event)).join('\n'));
    const report = await mirror.result(row, { stdoutTail: '', stderrTail: '', exitCode: 0, signal: null, durationMs: 1 });
    assert.equal(report.result.pass, true, report.result.reasons.join(', '));
    return { row, report };
  };
  const complete = ({ row, report }) => {
    store.publicationIntent(row, report);
    store.completePublication(row, report, 'failure', clock);
  };
  const stored = (id) => {
    const row = store.get('SELECT receipt_json FROM finding_origins WHERE pr=? AND finding_id=?', 7, id);
    return row && JSON.parse(row.receipt_json);
  };
  const another = { ...finding, title: 'Replacement scenario', scenario: 'Different failure via the same line' };
  const missing = { ...finding, file: 'missing.mjs' };
  const outside = { ...finding, file: 'input.mjs', line: 20 };
  const unanchored = await review(original, [withHeadEvidence(missing), withHeadEvidence(outside)]);
  assert.equal(unanchored.report.findingOriginReceipts, undefined);
  store.update(unanchored.row.id, { status: 'cancelled' });
  const deleted = { ...finding, file: 'base-only.mjs', line: 2, title: 'The required base check was deleted' };
  const baseOnly = await review(original, [deleted, withHeadEvidence(deleted)], 'review/base/base-only.mjs');
  assert.equal(baseOnly.report.findingOriginReceipts, undefined);
  assert.equal(baseOnly.report.findings.length, 2);
  assert.ok(baseOnly.report.findings.every((item) => !Object.hasOwn(item, 'head_evidence')));
  assert.doesNotMatch(baseOnly.report.reportText, /head_evidence/u);
  store.update(baseOnly.row.id, { status: 'cancelled' });
  const shifted = await review(transformed, [withHeadEvidence({ ...finding, line: 5 })]);
  assert.equal((await readFile(join(mirror.workRoot, shifted.row.run_id, 'repo', 'input.mjs'), 'utf8'))
    .split('\n')[4], 'process(input);');
  assert.equal(shifted.report.findingOriginReceipts, undefined);
  store.update(shifted.row.id, { status: 'cancelled' });
  const repeated = await review(original, [withHeadEvidence(finding), withHeadEvidence({ ...finding, line: 6 })]);
  const [repeat1, repeat2] = repeated.report.findings.map((item) => repeated.report.findingOriginReceipts.get(item));
  assert.equal(repeat1.blob, repeat2.blob);
  assert.notEqual(repeat1.fingerprint, repeat2.fingerprint);
  store.update(repeated.row.id, { status: 'cancelled' });
  const first = await review(original, [withHeadEvidence(finding), withHeadEvidence(another)]);
  const [firstFinding, secondFinding] = first.report.findings;
  const originalReceipt = first.report.findingOriginReceipts?.get(firstFinding);
  const originalFingerprint = originalReceipt?.fingerprint;
  assert.match(originalFingerprint ?? '', /^[0-9a-f]{64}$/u);
  assert.notEqual(originalFingerprint, finding.fingerprint);
  const secondReceipt = first.report.findingOriginReceipts.get(secondFinding);
  assert.notEqual(originalFingerprint, secondReceipt.fingerprint);
  assert.equal(originalReceipt.blob, git('rev-parse', `${original}:input.mjs`));
  assert.equal(originalReceipt.sha, original);
  store.publicationIntent(first.row, first.report);
  store.close(); store = new Store(path);
  const retry = {};
  store.publicationIntent(first.row, retry);
  assert.deepEqual(retry.findings.map(({ id }) => id), ['F1', 'F2']);
  assert.deepEqual(stored('F1'), originalReceipt);
  assert.deepEqual(stored('F2'), secondReceipt);
  store.completePublication(first.row, retry, 'failure', clock);

  const current = (proposal, id) => ({ ...proposal, id, status: 'still_open' });
  const superseded = await review(original, [current(finding, 'F1'), current(another, 'F2'),
    withHeadEvidence({ ...finding, title: 'New finding in cancelled run' })]);
  store.update(superseded.row.id, { status: 'cancelled' });
  assert.throws(() => store.publicationIntent(superseded.row, superseded.report), /Publication cancelled/u);
  assert.equal(stored('F3'), undefined);

  const substituted = await review(original, [current(another, 'F1'), current(finding, 'F2')]);
  complete(substituted);
  assert.equal(store.findings(7, true).find(({ id }) => id === 'F2').scenario, finding.scenario);
  assert.deepEqual(stored('F1'), originalReceipt);
  assert.deepEqual(stored('F2'), secondReceipt);

  const prior = [current(another, 'F1'), current(finding, 'F2')];
  const third = { ...finding, title: 'Reported from the raw evidence copy' };
  const attributes = join(mirror.gitDir, 'info', 'attributes');
  await writeFile(attributes, 'input.mjs export-ignore\n');
  const omitted = await review(original, [...prior, withHeadEvidence(third)]);
  await assert.rejects(readFile(join(mirror.workRoot, omitted.row.run_id, 'repo', 'input.mjs')), { code: 'ENOENT' });
  complete(omitted);
  assert.equal(stored('F3'), undefined);
  await rm(attributes);
  const present = await review(original, [...prior, withHeadEvidence(current(third, 'F3'))]);
  complete(present);
  assert.equal(stored('F3'), undefined, 'today’s restored checkout cannot certify a past report');
});
