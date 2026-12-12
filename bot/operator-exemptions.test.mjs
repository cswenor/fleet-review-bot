import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildCheckOutput, sanitize } from './evidence.mjs';
import { Mirror } from './mirror.mjs';
import { OPERATOR_EXEMPTIONS_PATH } from './operator-exemptions.mjs';
import { Store } from './store.mjs';
import { VerdictService } from './verdict-service.mjs';

const copyBlocker = (check) => JSON.parse(/Override blocker JSON:\n```json\n([^\n]+)\n```/u.exec(check.text)[1]);

for (const kind of ['fix', 'baseline']) {
  test(`copyable blocker comes from the ledger after a rejected ${kind} proposal`, (t) => {
    const store = new Store(':memory:');
    t.after(() => store.close());
    const pr = 7;
    const enqueue = (head_sha, now) => store.enqueue({ pr, head_sha, base_ref: 'main', due: now, reason: 'synchronize' }, now);
    const first = store.update(enqueue('a'.repeat(40), 1).id, { status: 'running' });
    const firstReview = { result: { pass: true }, findings: [{
      id: null, status: 'new', severity: 'blocking', file: 'input.mjs', line: 12,
      category: 'correctness', title: 'Stale input', scenario: 'Two failures leave stale input',
    }] };
    store.publicationIntent(first, firstReview);
    store.completePublication(first, firstReview, 'failure', 1);

    const row = store.update(enqueue('b'.repeat(40), 2).id, { status: 'running' });
    const [prior] = store.findings(pr, true);
    const review = { pr, head_sha: row.head_sha, priorFindings: [prior],
      result: { pass: true, ...(kind === 'baseline' && { baselineIds: [prior.id] }) },
      policy: { operator_exemptions: { overrides: [] } },
      findings: [{ ...prior, status: 'resolved', line: 32, scenario: `Claimed ${kind}` }],
      verdict: { decision: 'block' },
    };
    store.publicationIntent(row, review);
    store.recordVerdict(row, review);
    const { file: path, line, category, title, scenario } = prior;
    assert.deepEqual(copyBlocker(buildCheckOutput(review)), { path, line, category, title, scenario });
  });
}

// Real repository/mirror/runner evidence/SQLite; only the hosted judge call is a fixture.
test('protected-main exemption applies to one existing blocker on one exact PR head without closing it', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'operator-exemptions-'));
  const source = join(root, 'origin');
  const store = new Store(join(root, 'state.sqlite'));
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
  const originalPolicy = 'Review criteria\n';
  await writeFile(join(source, '.github/review-policy.md'), originalPolicy);
  await writeFile(join(source, '.omp/config.yml'), 'modelRoles:\n  review: openai-codex/gpt-6.2-sol:medium\n');
  await writeFile(join(source, '.omp/unadvised-review.yml'), 'modelFallback: false\n');
  const main = commit('Trusted main without a companion');
  git('switch', '-qc', 'feature');
  await writeFile(join(source, 'input.mjs'), 'process(input);\n');
  const head = commit('Introduces blocker');
  await writeFile(join(source, 'other.mjs'), 'export const unrelated = true;\n');
  const next = commit('Distinct head changes an unrelated file');
  const initial = { id: null, status: 'new', severity: 'blocking', category: 'correctness',
    file: 'input.mjs', line: 1, title: 'Unlikely retries leave stale input', scenario: 'Two failures leave stale input in `@org/pkg`' };
  const { file: path, line, category, title, scenario } = initial;
  const rule = { pr: 7, id: 'F10', head, severity: 'P2', blocker: { path, line, category, title, scenario } };
  const policyFile = join(source, OPERATOR_EXEMPTIONS_PATH);
  await writeFile(policyFile, JSON.stringify({ version: 1, overrides: [{ ...rule, head: next }] }));
  const prCopy = commit('Untrusted PR branch claims an exemption');
  git('switch', '-q', 'main');

  const mirror = new Mirror({ github: { repo: 'example-org/example-project', token: async () => 'fixture-token' },
    stateRoot: root, workRoot: join(root, 'work'), sessionsRoot: join(root, 'sessions'), reviewRound1Thinking: 'medium' });
  await mirror.command(['init', '--bare', mirror.gitDir]);
  await mirror.git('remote', 'add', 'origin', `file://${source}`);
  const thresholds = { model: 'jev-1.13.0', calibratedModel: 'jev-1.13.0', priorResolvedMin: 0.8 };
  mirror.thresholds = async () => thresholds;
  const verdictService = new VerdictService({ mirror, judgeToken: 'fixture-judge', log: () => {},
    judgeImpl: async ({ body }) => {
      assert.deepEqual(Object.keys(body.questions), ['blocking_defect', 'most_severe',
        ...(judgePolicy ? ['policy_reclassified_F10'] : [])]);
      assert.equal(body.state.finding_resolutions[0].scenario, sanitize(expectedScenario));
      if (judgePolicy) assert.match(body.state.trusted_policy_changes.F10, /Only supported effects are blockers/u);
      return { model: thresholds.model, answers: { blocking_defect: { noul: 0.1 },
        most_severe: { probabilities: { blocking: 0.1, non_blocking: 0.8, none: 0.1 } },
        policy_reclassified_F10: { noul: policyScore } } };
    } });
  let expectedScenario = initial.scenario;
  let judgePolicy = false;
  let policyScore = 0.99;
  let tick = 0;
  const enqueue = (sha) => store.enqueue({ pr: 7, base_ref: 'main', head_sha: sha, due: 0, reason: 'synchronize' }, ++tick);
  const initialRow = store.update(enqueue(head).id, { status: 'running' });
  const original = { result: { pass: true }, priorFindings: [],
    policy: { revision: main, review_policy_sha256: createHash('sha256').update(originalPolicy).digest('hex') }, findings: [
    ...Array.from({ length: 9 }, (_, i) => ({ ...initial, title: `Advisory ${i}`, severity: 'P3' })), initial,
  ] };
  store.publicationIntent(initialRow, original);
  store.completePublication(initialRow, original, 'failure', tick);
  assert.deepEqual(store.findings(7, true).map(({ id }) => id), ['F10']);

  const updatePolicy = (overrides, subject) => {
    // Commit policies onto the target branch, never the source branch.
    return writeFile(policyFile, typeof overrides === 'string' ? overrides : JSON.stringify({ version: 1, overrides }))
      .then(() => commit(subject));
  };
  const run = async (sha, { severity = 'blocking', verdict = true, findingScenario = initial.scenario,
    beforeIntent, ledgerScenario = initial.scenario, resolution_reason } = {}) => {
    git('update-ref', 'refs/pull/7/head', sha);
    const row = store.update(enqueue(sha).id, { status: 'running', run_id: `run-${tick}` });
    await mirror.prepare(row, { base: { ref: 'main' }, title: 'Input processing' }, store.findings(7, true), null, null);
    const events = [
      { type: 'model_change', model: 'openai-codex/gpt-6.2-sol' },
      { type: 'thinking_level_change', thinkingLevel: 'medium' },
      ...['review/diff.patch', 'review/head/input.mjs'].flatMap((read, index) => [
        { type: 'custom', customType: 'tool_execution_start', data: { toolCallId: `read-${index}`, toolName: 'read', args: { path: read } } },
        { type: 'message', message: { role: 'toolResult', toolCallId: `read-${index}`, toolName: 'read', isError: false } },
      ]),
      { type: 'message', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol', stopReason: 'stop',
        content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify({ reviewed_sha: sha, inputs_sufficient: true,
          prior_findings_checked: true, findings: [{ ...initial, id: 'F10', severity, status: 'still_open',
            scenario: findingScenario, resolution_reason }], suggestions: [] })}\n\`\`\`` }],
        usage: { totalTokens: 10 } } },
      { type: 'custom', customType: 'session_exit', data: { kind: 'normal' } },
    ];
    const session = join(mirror.sessionsRoot, row.run_id);
    await mkdir(session, { recursive: true });
    await writeFile(join(session, 'session.jsonl'), events.map((event) => JSON.stringify(event)).join('\n'));
    const report = await mirror.result(row, { stdoutTail: '', stderrTail: '', exitCode: 0, signal: null, durationMs: 1 });
    if (!verdict) { store.update(row.id, { status: 'cancelled' }); return report; }
    assert.equal(report.result.pass, true, report.result.reasons.join(', '));
    beforeIntent?.(row);
    store.publicationIntent(row, report);
    report.verdict = await verdictService.evaluate(report);
    store.recordVerdict(row, report);
    store.completePublication(row, report, report.verdict.decision === 'approve' ? 'success' : 'failure', tick);
    assert.deepEqual(store.findings(7, true).map(({ id, severity: value, scenario }) => [id, value, scenario]),
      judgePolicy && policyScore >= thresholds.priorResolvedMin ? [] : [['F10', 'blocking', ledgerScenario]]);
    const check = buildCheckOutput(report);
    const manifest = JSON.parse(Buffer.from(/<!-- dlq-findings v1 ([A-Za-z0-9+/=]+) -->/u.exec(check.text)[1], 'base64'));
    return { manifest, verdict: report.verdict.decision, policy: report.policy.operator_exemptions, check };
  };
  const expect = (result, decision, severity) => {
    assert.equal(result.verdict, decision);
    assert.deepEqual(result.manifest, [{ id: 'F10', severity, status: 'still_open', path: 'input.mjs', line: 1 }]);
  };
  const optedOut = await run(prCopy, { severity: 'P2', verdict: false });
  assert.equal(optedOut.policy.operator_exemptions, undefined);
  assert.deepEqual(optedOut.result.reasons, ['prior_findings_incomplete']);
  await updatePolicy([], 'Opt into operator exemptions with no rule');
  const ungranted = await run(prCopy);
  expect(ungranted, 'block', 'blocking');
  assert.match(ungranted.check.text, /\\u0040org\/pkg/u);
  const copied = copyBlocker(ungranted.check);
  assert.deepEqual(copied, rule.blocker);
  await updatePolicy([{ ...rule, pr: 8 }, { ...rule, id: 'F11' }], 'Rules for a different PR or ID');
  expect(await run(head), 'block', 'blocking');
  await updatePolicy([{ ...rule, blocker: copied }], 'Target operator approves exact head from the published JSON');
  expect(await run(head), 'approve', 'P2');
  expect(await run(head, { severity: 'P2' }), 'approve', 'P2');
  mirror.mergeLaneEnabled = true;
  const legacy = await run(head);
  expect(legacy, 'block', 'blocking');
  assert.equal(legacy.policy.unsupported, true);
  mirror.mergeLaneEnabled = false;
  expect(await run(next), 'block', 'blocking');
  await updatePolicy([rule, { ...rule, severity: 'P3' }], 'A conflicting duplicate invalidates the file');
  const duplicate = await run(head);
  expect(duplicate, 'block', 'blocking');
  assert.equal(duplicate.policy.invalid, true);
  await updatePolicy('{', 'A malformed policy cannot supply authority');
  expect(await run(head), 'block', 'blocking');
  await updatePolicy([rule], 'Target operator reconfirms the original exact blocker');
  const replacement = 'A different defect now occupies F10';
  function rewrite(row) {
    // Reproduce the ledger mutation left by a superseded publication intent.
    store.saveFindings(row, [{ ...initial, id: 'F10', status: 'still_open', scenario: replacement }]);
  }
  expect(await run(head, { severity: 'P2', beforeIntent: rewrite, ledgerScenario: replacement }), 'block', 'blocking');
  expectedScenario = replacement;
  expect(await run(head, { findingScenario: replacement, ledgerScenario: replacement }), 'block', 'blocking');
  const correction = 'A corrected description of the current blocker';
  expectedScenario = correction;
  expect(await run(head, { findingScenario: correction, ledgerScenario: correction }), 'block', 'blocking');
  await updatePolicy([{ ...rule, blocker: { ...rule.blocker, scenario: correction } }], 'Maintainer verifies the corrected blocker');
  expect(await run(head, { findingScenario: correction, ledgerScenario: correction }), 'approve', 'P2');

  await writeFile(join(source, '.github/review-policy.md'), 'Only supported effects are blockers\n');
  await updatePolicy([], 'Change the trusted review policy without granting an exemption');
  judgePolicy = true;
  policyScore = 0.5;
  expectedScenario = 'Reworded by the rejected downgrade proposal';
  const rejected = await run(head, { severity: 'P3', findingScenario: expectedScenario, ledgerScenario: correction,
    resolution_reason: '.github/review-policy.md:1 explains why this no longer blocks' });
  expect(rejected, 'block', 'blocking');
  assert.deepEqual(copyBlocker(rejected.check), { ...rule.blocker, scenario: correction });
  await updatePolicy([{ ...rule, blocker: copyBlocker(rejected.check) }], 'Maintainer copies the retained blocker after rejection');
  judgePolicy = false;
  expectedScenario = correction;
  expect(await run(head, { findingScenario: correction, ledgerScenario: correction }), 'approve', 'P2');

  await updatePolicy('{{', 'An invalid exemption file does not disable trusted policy');
  judgePolicy = true;
  policyScore = 0.99;
  expect(await run(head, { severity: 'P3', findingScenario: correction,
    resolution_reason: '.github/review-policy.md:1 explains why this no longer blocks' }), 'approve', 'P3');
});
