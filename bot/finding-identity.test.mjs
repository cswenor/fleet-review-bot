import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { Mirror } from './mirror.mjs';
import { Store } from './store.mjs';

test('pinned blocker fingerprints survive retry and only enroll legacy rows from the original defect', async (t) => {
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
  commit('Trusted main');
  git('switch', '-qc', 'feature');
  const code = 'function originalHandler() {\nenter();\nprocess(input);\nleave();\n}\n';
  await writeFile(join(source, 'input.mjs'), code);
  const original = commit('Introduces defect');
  await writeFile(join(source, 'unrelated.mjs'), 'export const unrelated = true;\n');
  const unrelated = commit('Edits an unrelated file');
  await writeFile(join(source, 'input.mjs'), code.replace('originalHandler', 'replacementHandler'));
  const replaced = commit('Replaces the handler but reuses the same anchor');
  await writeFile(join(source, '.gitattributes'), 'input.mjs export-subst\n');
  await writeFile(join(source, 'input.mjs'), `// $Format:%h%n$\n${code}`);
  const transformed = commit('Archive expands a line before the handler');
  git('switch', '-qc', 'historical-attributes', original);
  await writeFile(join(source, '.gitattributes'), 'input.mjs text eol=crlf\n');
  const converted = commit('Historical checkout conversion');
  await rm(join(source, '.gitattributes'));
  const restoredCheckout = commit('Removes checkout conversion without changing the source blob');
  const mirror = new Mirror({ github: { repo: 'example-org/example-project', token: async () => 'fixture-token' },
    stateRoot: root, workRoot: join(root, 'work'), sessionsRoot: join(root, 'sessions'), reviewRound1Thinking: 'medium' });
  await mirror.command(['init', '--bare', mirror.gitDir]);
  await mirror.git('remote', 'add', 'origin', `file://${source}`);
  const finding = { id: null, status: 'new', severity: 'blocking', category: 'correctness',
    file: 'input.mjs', line: 3, title: 'Unlikely retries leave stale input', scenario: 'Two failures leave stale input',
    fingerprint: '0'.repeat(64), findingFingerprints: ['0'.repeat(64)] };
  let clock = 0;
  const review = async (head_sha, findings) => {
    const run_id = `run-${++clock}`;
    git('update-ref', 'refs/pull/7/head', head_sha);
    const queued = store.enqueue({ pr: 7, base_ref: 'main', head_sha, due: 0, reason: 'rerequested' }, clock);
    const row = store.update(queued.id, { status: 'running', run_id });
    const blockers = store.findings(7, true);
    await mirror.prepare(row, { base: { ref: 'main' }, title: 'Input processing' }, blockers, null, null,
      null, false, false, store.legacyFindingOrigins(7, blockers));
    const events = [
      { type: 'model_change', model: 'openai-codex/gpt-6.2-sol' },
      { type: 'thinking_level_change', thinkingLevel: 'medium' },
      ...['review/diff.patch', 'review/head/input.mjs'].flatMap((read, index) => [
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
  const stored = () => store.findings(7, true).map(({ id }) => store.findingOrigin(7, id)?.fingerprint ?? null);
  const another = { ...finding, title: 'Replacement scenario', scenario: 'Different failure via the same line' };
  const missing = { ...finding, file: 'missing.mjs' };
  const outside = { ...finding, file: 'input.mjs', line: 6 };
  const unanchored = await review(original, [missing, outside]);
  assert.equal(unanchored.report.findingOriginReceipts, undefined);
  store.update(unanchored.row.id, { status: 'cancelled' });
  const shifted = await review(transformed, [{ ...finding, line: 5 }]);
  assert.equal((await readFile(join(mirror.workRoot, shifted.row.run_id, 'repo', 'input.mjs'), 'utf8'))
    .split('\n')[4], 'process(input);');
  assert.equal(shifted.report.findingOriginReceipts, undefined);
  store.update(shifted.row.id, { status: 'cancelled' });
  const first = await review(original, [finding, another]);
  const [firstFinding, secondFinding] = first.report.findings;
  const originalReceipt = first.report.findingOriginReceipts?.get(firstFinding);
  const originalFingerprint = originalReceipt?.fingerprint;
  assert.match(originalFingerprint ?? '', /^[0-9a-f]{64}$/u);
  assert.notEqual(originalFingerprint, finding.fingerprint);
  const secondReceipt = first.report.findingOriginReceipts.get(secondFinding);
  assert.notEqual(originalFingerprint, secondReceipt.fingerprint);
  // Simulate a pre-upgrade F1 row.
  first.report.findingOriginReceipts.delete(firstFinding);
  complete(first);
  assert.equal(stored()[0], null);
  const secondFingerprint = stored()[1];
  const current = (proposal, id) => ({ ...proposal, id, status: 'still_open' });
  const relocated = await review(replaced, [current(finding, 'F1'), current(another, 'F2')]);
  complete(relocated);
  assert.deepEqual(stored(), [null, secondFingerprint], 'the same unique span in a new blob cannot enroll a legacy blocker');
  const substituted = await review(unrelated, [current(another, 'F1'), current(finding, 'F2')]);
  complete(substituted);
  assert.deepEqual(stored(), [null, secondFingerprint], 'neither a legacy substitution nor a re-report can replace identity');
  assert.equal(store.findings(7, true).find(({ id }) => id === 'F2').scenario, finding.scenario);
  assert.deepEqual(store.findingOrigin(7, 'F2'), secondReceipt);
  assert.equal(secondReceipt.scenario, another.scenario);
  const restored = await review(unrelated, [current(finding, 'F1'), current(another, 'F2')]);
  store.publicationIntent(restored.row, restored.report);
  store.close(); store = new Store(path);
  const retry = {};
  store.publicationIntent(restored.row, retry);
  assert.deepEqual(stored(), [originalFingerprint, secondFingerprint]);
  assert.deepEqual(store.findingOrigin(7, 'F1'), originalReceipt);
  assert.equal(originalReceipt.blob, git('rev-parse', `${original}:input.mjs`));
  assert.deepEqual(retry.findings.map(({ id }) => id), ['F1', 'F2']);
  store.completePublication(restored.row, retry, 'failure', clock);
  const superseded = await review(unrelated, [current(another, 'F1'), current(finding, 'F2')]);
  store.update(superseded.row.id, { status: 'cancelled' });
  assert.throws(() => store.publicationIntent(superseded.row, superseded.report), /Publication cancelled/u);
  assert.deepEqual(stored(), [originalFingerprint, secondFingerprint]);
  const existing = [current(finding, 'F1'), current(another, 'F2')];
  const convertedFinding = { ...finding, title: 'Reported with historical checkout conversion' };
  const oldExport = await review(converted, [...existing, convertedFinding]);
  assert.match(await readFile(join(mirror.workRoot, oldExport.row.run_id, 'repo', 'input.mjs'), 'utf8'), /\r\n/u);
  complete(oldExport);
  assert.equal(store.findingOrigin(7, 'F3'), undefined);
  const cleanExport = await review(restoredCheckout, [...existing, current(convertedFinding, 'F3')]);
  complete(cleanExport);
  assert.equal(store.findingOrigin(7, 'F3'), undefined, 'a clean current checkout does not certify the converted original');
});
