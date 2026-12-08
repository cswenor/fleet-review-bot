import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildCheckOutput } from './evidence.mjs';
import { VerdictService } from './verdict-service.mjs';
import { Store } from './store.mjs';
import { findingsForPublication } from './verdict.mjs';
import { loadThresholds } from './mirror.mjs';
const sha = 'a'.repeat(40), revision = 'b'.repeat(40);
const thresholds = { model: 'jev-1.13.0', calibratedModel: 'jev-1.13.0', block: 0.5,
  approveBlockingMax: 0.3, approveSevereMax: 0.05, priorResolvedMin: 0.8 };
const answers = { blocking_defect: { noul: 0.01 }, most_severe: { probabilities: { blocking: 0.01, non_blocking: 0.01, none: 0.98 } } };
const fixingExcerpt = [{ file: 'a.mjs', side: 'head', sha, cited_lines: '4', start_line: 4, text: 'if (valid) run();' }];
function fixture({ model = 'jev-1.13.0', failure = false } = {}) {
  const calls = [];
  const service = new VerdictService({ token: 'fixture-token', judgeToken: 'fixture-judge-token',
    mirror: { thresholds: async () => ({ ...thresholds, source: 'main@' + sha }),
      codeFixEvidence: async (_review, ids) => ({
        excerpts: Object.fromEntries(ids.map((id) => [id, fixingExcerpt])), removalDiffs: {},
      }) },
    judgeImpl: async (request) => { calls.push(request); if (failure) throw new Error('unavailable');
      return { model, answers, requestId: 'receipt', latencyMs: 12, usage: { input_tokens: 10 } }; } });
  const review = { result: { pass: true }, policy: { revision: sha }, reportText: 'No findings.',
    prTitle: 'Change', findings: [], priorFindings: [], replies: [] };
  return { service, calls, review };
}
test('pass review uses trusted model and records all verdict evidence', async () => {
  const f = fixture(); const receipt = await f.service.evaluate(f.review);
  assert.equal(receipt.decision, 'approve'); assert.deepEqual(receipt.request_ids, ['receipt']);
  assert.equal(receipt.thresholds.source, 'main@' + sha); assert.equal(receipt.model, 'jev-1.13.0');
});
test('model drift is ambiguous and non-pass never calls jev', async () => {
  const f = fixture({ model: 'jev-2.0.0' });
  assert.equal((await f.service.evaluate(f.review)).decision, 'ambiguous');
  f.review.result.pass = false; assert.equal(await f.service.evaluate(f.review), null);
  assert.equal(f.calls.length, 1);
});
test('missing report and judge errors are explicitly unavailable', async () => {
  const f = fixture(); delete f.review.reportText;
  assert.equal((await f.service.evaluate(f.review)).reason, 'verdict_unavailable');
  assert.equal(f.calls.length, 0);
  const failed = fixture({ failure: true });
  assert.equal((await failed.service.evaluate(failed.review)).reason, 'verdict_unavailable');
});
test('missing hosted credentials never call the judge or approve', async () => {
  const f = fixture(); f.service.judgeToken = undefined;
  const result = await f.service.evaluate(f.review);
  assert.equal(result.reason, 'verdict_unavailable');
  assert.equal(result.decision, 'ambiguous');
  assert.equal(f.calls.length, 0);
});
test('carried verdict is re-scored against current trusted thresholds without a judge call', async () => {
  const f = fixture(); f.review.verdict = await f.service.evaluate(f.review);
  f.review.carry = { main_sha: sha };
  f.service.mirror.thresholds = async () => ({ ...thresholds, model: 'jev-1.14.0',
    calibratedModel: 'jev-1.14.0', source: 'main@' + revision });
  const receipt = await f.service.carry(f.review);
  assert.equal(receipt.decision, 'ambiguous'); assert.equal(receipt.thresholds.source, 'main@' + revision);
  assert.equal(f.calls.length, 1);
});
test('thresholds load only the exact main revision', async () => {
  const calls = [];
  const result = await loadThresholds({ git: async (...args) => {
    calls.push(args); return JSON.stringify(thresholds);
  }, mainSha: sha });
  assert.equal(result.source, 'main@' + sha);
  assert.deepEqual(calls, [['show', sha + ':bot/verdict-thresholds.json']]);
});

test('verdict and check evidence retain the raw main thresholds digest', async () => {
  const bytes = Buffer.from(JSON.stringify(thresholds, null, 2) + '\r\n');
  const expected = createHash('sha256').update(bytes).digest('hex');
  const f = fixture();
  f.service.mirror.thresholds = (mainSha) => loadThresholds({ git: async () => bytes, mainSha });
  const verdict = await f.service.evaluate(f.review);
  assert.equal(verdict.thresholds.sha256, expected);
  assert.notEqual(expected, createHash('sha256').update(JSON.stringify(thresholds)).digest('hex'));
  const output = buildCheckOutput({ ...f.review, head_sha: sha, verdict });
  assert.ok(output.summary.includes(`verdict.thresholds_sha256: ${expected}`));
});
test('absent, empty, unreadable and invalid main thresholds fail closed before calling the judge', async () => {
  for (const text of ['', ' \n', '{', JSON.stringify({ ...thresholds, block: 2 })]) {
    await assert.rejects(loadThresholds({ git: async () => text, mainSha: sha }), /verdict_unavailable/u);
  }
  for (const message of ['path absent', 'unreadable', 'mirror_timeout']) {
    await assert.rejects(loadThresholds({ git: async () => { throw new Error(message); }, mainSha: sha }), /verdict_unavailable/u);
  }
  const f = fixture();
  f.service.mirror.thresholds = (mainSha) => loadThresholds({
    git: async () => { throw new Error('path absent'); }, mainSha,
  });
  assert.equal((await f.service.evaluate(f.review)).reason, 'verdict_unavailable');
  assert.equal(f.calls.length, 0);
});
test('untrusted report, title and prior data never forward either bearer upstream', async () => {
  const f = fixture();
  f.review.reportText = 'fixture-token fixture-judge-token'; f.review.prTitle = 'fixture-token fixture-judge-token';
  f.review.priorFindings = [{ id: 'F1', severity: 'blocking', title: 'fixture-token fixture-judge-token' }];
  f.review.findings = [{ id: 'F1', status: 'resolved' }];
  await f.service.evaluate(f.review);
  const state = JSON.stringify(f.calls[0].body.state);
  assert.equal(state.includes('fixture-token'), false);
  assert.equal(state.includes('fixture-judge-token'), false);
});

test('secret redaction withholds only the affected settlement, ignoring unsolicited answers', async () => {
  const f = fixture();
  f.review.priorFindings = ['F1', 'F2', 'F3'].map((id) => ({ id, severity: 'blocking' }));
  f.review.findings = f.review.priorFindings.map((prior) => ({ ...prior, status: 'resolved' }));
  f.review.reportText = '-----BEGIN PRIVATE KEY-----\nfixture-key-data';
  f.service.mirror.codeFixEvidence = async () => ({
    excerpts: { F1: [{ ...fixingExcerpt[0], text: '-----BEGIN PRIVATE KEY-----\nfixture-key-data' }],
      F2: fixingExcerpt, F3: [{ ...fixingExcerpt[0], side: 'original' }] },
    removalDiffs: { [sha]: 'diff with fixture-token' },
  });
  f.service.judgeImpl = async ({ body }) => {
    const request = JSON.parse(JSON.stringify(body));
    assert.equal(request.state.review_report, '[redacted]');
    assert.deepEqual(request.state.code_fix_evidence, { F2: fixingExcerpt });
    assert.deepEqual(request.state.removal_diffs, {});
    assert.equal(request.questions.prior_resolved_F1, undefined);
    assert.equal(request.questions.prior_resolved_F3, undefined);
    return { model: thresholds.model, answers: { ...answers,
      prior_resolved_F1: { noul: 1 }, prior_resolved_F2: { noul: 1 }, prior_resolved_F3: { noul: 1 } } };
  };
  const verdict = await f.service.evaluate(f.review);
  assert.equal(verdict.decision, 'ambiguous');
  assert.deepEqual(verdict.validatedCodeFixIds, ['F2']);
});

test('both removal forms share a complete patch and do not settle a relocated defect', async () => {
  const f = fixture();
  f.review.priorFindings = ['F1', 'F2'].map((id) => ({ id, severity: 'blocking' }));
  f.review.findings = f.review.priorFindings.map((prior) => ({ ...prior, status: 'resolved' }));
  const deletion = [{ ...fixingExcerpt[0], side: 'original' }];
  const patch = 'diff --git a/a.mjs b/a.mjs\n-brokenDispatch();\ndiff --git a/b.mjs b/b.mjs\n+brokenDispatch();\n';
  f.service.mirror.codeFixEvidence = async () => ({
    excerpts: { F1: [{ ...deletion[0], side: 'base' }], F2: deletion }, removalDiffs: { [sha]: patch },
  });
  f.service.judgeImpl = async ({ body }) => {
    assert.deepEqual(body.state.removal_diffs, { [sha]: patch });
    assert.equal(body.state.code_fix_evidence.F1[0].sha, sha);
    assert.match(body.questions.prior_resolved_F1.instructions, /moved elsewhere/u);
    return { model: thresholds.model, answers: { ...answers, prior_resolved_F1: { noul: 0.1 }, prior_resolved_F2: { noul: 1 } } };
  };
  const verdict = await f.service.evaluate(f.review);
  assert.equal(verdict.decision, 'ambiguous');
  assert.deepEqual(verdict.validatedCodeFixIds, ['F2']);
});

test('unanswered new and prior advisory findings approve in evaluation and carry', async () => {
  const f = fixture();
  f.review.priorFindings = [{ id: 'F4', severity: 'P2', status: 'still_open' }];
  f.review.findings = [{ id: 'F4', severity: 'P2', status: 'still_open' }, { id: null, severity: 'P3', status: 'new' }];
  f.review.reportText = 'F4 remains open in code, and a new P3 is advisory.';
  f.review.verdict = await f.service.evaluate(f.review);
  assert.equal(f.review.verdict.decision, 'approve');
  assert.deepEqual(f.calls[0].body.state.prior_findings, []);
  assert.equal(f.calls[0].body.questions.prior_resolved, undefined);
  f.review.carry = { main_sha: revision };
  assert.equal((await f.service.carry(f.review)).decision, 'approve');
});

test('advisories do not waive or add to the prior blocker code-fix requirement', async () => {
  const f = fixture();
  f.review.priorFindings = [{ id: 'F4', severity: 'P3' }, { id: 'F5', severity: 'blocking' }];
  f.review.findings = [{ id: 'F4', severity: 'P3', status: 'still_open' },
    { id: 'F5', severity: 'blocking', status: 'resolved', resolution_reason: 'Fixed in a.mjs:4' }];
  let confidence = 0.03;
  f.service.judgeImpl = async ({ body }) => {
    assert.deepEqual(body.state.prior_findings.map((finding) => finding.id), ['F5']);
    assert.ok(body.questions.prior_resolved_F5);
    assert.deepEqual(body.state.code_fix_evidence.F5, fixingExcerpt);
    return { model: 'jev-1.13.0', answers: { ...answers, prior_resolved_F5: { noul: confidence } } };
  };
  f.review.verdict = await f.service.evaluate(f.review);
  assert.equal(f.review.verdict.decision, 'ambiguous');
  f.review.carry = { main_sha: revision };
  assert.equal((await f.service.carry(f.review)).decision, 'ambiguous');
  confidence = 0.99;
  f.review.verdict = await f.service.evaluate(f.review);
  assert.equal((await f.service.carry(f.review)).decision, 'approve');
});

test('the judge receives per-ID trusted policy diffs separately from prior code fixes', async () => {
  const { service, review } = fixture();
  review.priorFindings = ['F1', 'F2', 'F3'].map((id) => ({ id, severity: 'blocking' }));
  review.findings = [{ id: 'F1', severity: 'P2', status: 'still_open', resolution_reason: '.github/review-policy.md:32' },
    { id: 'F2', severity: 'P3', status: 'still_open', resolution_reason: '.github/review-policy.md:19' },
    { id: 'F3', severity: 'blocking', status: 'resolved', resolution_reason: 'Fixed in a.mjs:4' }];
  review.result.policyReclassifiedIds = ['F1', 'F2'];
  const relevant = '-Any wrapper blocks\n+Only supported-path defects block';
  const unrelated = '-Style notes\n+Style guidance';
  let changes = { F1: relevant, F2: unrelated }, calls = 0;
  service.mirror.policyChanges = async () => changes;
  service.judgeImpl = async ({ body }) => {
    calls++;
    assert.deepEqual(body.state.prior_findings.map(({ id }) => id), ['F3']);
    assert.deepEqual(body.state.policy_reclassified_priors.map(({ id }) => id), ['F1', 'F2']);
    assert.deepEqual(body.state.trusted_policy_changes, changes);
    assert.match(body.questions.policy_reclassified_F1.instructions, /only F1/u);
    assert.match(body.questions.policy_reclassified_F2.instructions, /only F2/u);
    assert.equal(body.questions.policy_reclassified_F3, undefined);
    return { model: thresholds.model, answers: { ...answers,
      prior_resolved_F3: { noul: 1 },
      policy_reclassified_F1: { noul: body.state.trusted_policy_changes.F1 === relevant ? 1 : 0.01 },
      policy_reclassified_F2: { noul: body.state.trusted_policy_changes.F2 === relevant ? 0.99 : 0.01 } } };
  };
  const partial = await service.evaluate(review);
  assert.equal(partial.decision, 'block');
  assert.deepEqual(partial.validatedPolicyReclassifiedIds, ['F1']);

  changes = { F1: relevant, F2: relevant };
  review.verdict = await service.evaluate(review);
  assert.equal(review.verdict.decision, 'approve');
  assert.deepEqual(review.verdict.validatedPolicyReclassifiedIds, ['F1', 'F2']);
  review.carry = { main_sha: revision };
  assert.equal((await service.carry(review)).decision, 'approve');
  service.mirror.thresholds = async () => ({ ...thresholds, priorResolvedMin: 1 });
  const carried = await service.carry(review);
  assert.equal(carried.decision, 'ambiguous');
  assert.deepEqual(carried.validatedPolicyReclassifiedIds, ['F1']);
  assert.equal(calls, 2, 'clean rebase carry re-scores without another hosted request');
  service.mirror.policyChanges = async () => { throw new Error('policy_unavailable'); };
  assert.equal((await service.evaluate(review)).reason, 'verdict_unavailable');
  assert.equal(calls, 2, 'missing trusted policy evidence never reaches the judge');
});

test('a blocked round settles only the verified fixes and keeps them settled on the next review', async (t) => {
  const { service, review } = fixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const queue = () => store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha, due: 0, reason: 'rerequested' }, 1);
  const first = queue();
  const original = store.saveFindings(first, ['guard', 'retry', 'disputed'].map((title) => ({
    severity: 'blocking', status: 'new', file: 'a.mjs', line: 1, title, scenario: 'Supported path fails',
  })));
  store.update(first.id, { status: 'completed' });
  const current = store.update(queue().id, { status: 'running' });
  review.priorFindings = store.findings(1, true);
  review.findings = original.map((finding, i) => ({ ...finding, status: i < 2 ? 'resolved' : 'still_open',
    resolution_reason: i < 2 ? 'Fixed at a.mjs:4' : 'Developer disputes scope; impact still reproduces' }));
  store.publicationIntent(current, review);
  service.mirror.codeFixEvidence = async () => ({ excerpts: { F1: fixingExcerpt }, removalDiffs: {} });
  service.judgeImpl = async ({ body }) => {
    assert.deepEqual(body.state.prior_findings.map(({ id }) => id), ['F1', 'F2']);
    assert.equal(body.questions.prior_resolved_F3, undefined);
    assert.equal(body.questions.prior_resolved_F2, undefined);
    return { model: thresholds.model, answers: { ...answers,
      prior_resolved_F1: { noul: 0.98 }, prior_resolved_F2: { noul: 1 }, prior_resolved_F3: { noul: 1 },
      prior_resolved: { noul: 0.32 } } };
  };
  review.verdict = await service.evaluate(review);
  assert.equal(review.verdict.decision, 'block');
  store.recordVerdict(current, review);
  assert.deepEqual(findingsForPublication(review).map(({ status }) => status), ['resolved', 'still_open', 'still_open']);
  assert.deepEqual(store.findings(1, true).map(({ id }) => id), ['F1', 'F2', 'F3']);
  store.completePublication(current, review, 'failure', 2);
  assert.deepEqual(store.findings(1, true).map(({ id }) => id), ['F2', 'F3']);
  assert.equal(store.findings(1)[0].status, 'resolved');
});

test('baseline proposals need pinned evidence and independent judge acceptance before settling', async (t) => {
  const { service, review } = fixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const queue = () => store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha, due: 0, reason: 'rerequested' }, 1);
  const first = queue();
  const [blocker] = store.saveFindings(first, [{ severity: 'blocking', status: 'new', file: 'a.mjs',
    line: 4, title: 'Missing guard', scenario: 'Unsupported path fails' }]);
  store.update(first.id, { status: 'completed' });
  review.policy.review_policy_text = 'Only regressions block.';
  review.result.baselineIds = [blocker.id];
  review.findings = [{ ...blocker, status: 'resolved', introduced_by_pr: false, baseline_base_line: 3,
    resolution_reason: 'Same trigger on both sides; unchanged baseline under .github/review-policy.md:1.' }];
  const source = { start_line: 1, cited_lines: '3', text: 'callWithoutGuard();' };
  const pinned = { F1: { file: 'a.mjs', base: { ...source, sha: revision }, head: { ...source, sha, cited_lines: '4' } } };
  const unrelated = 'diff --git a/README.md b/README.md\n+Fix spelling\n';
  const changedCaller = 'diff --git a/caller.mjs b/caller.mjs\n+callWithoutGuard();\n';
  for (const [evidence, diff, confidence, accepted, usable = diff] of [
    [{}, unrelated, 1, false],
    [pinned, undefined, 1, false],
    [pinned, 'diff --git a/parser.mjs b/parser.mjs\n+-----BEGIN PRIVATE KEY-----\n+fixture-data\n', 1, false, null],
    [{ F1: { ...pinned.F1, base: { ...pinned.F1.base, text: 'fixture-token' } } }, unrelated, 1, false],
    [pinned, changedCaller, 0.1, false],
    [pinned, unrelated, 0.99, true],
  ]) {
    const current = store.update(queue().id, { status: 'running' });
    review.priorFindings = store.findings(1, true);
    store.publicationIntent(current, review);
    service.mirror.baselineEvidence = async () => ({ excerpts: evidence, diff });
    service.judgeImpl = async ({ body }) => {
      const verified = usable && evidence.F1?.base.text !== 'fixture-token' ? evidence : {};
      assert.deepEqual(body.state.baseline_evidence, verified);
      assert.equal(body.state.trusted_policy, usable ? review.policy.review_policy_text : undefined);
      assert.equal(body.state.baseline_pr_diff, usable || undefined);
      assert.equal(Boolean(body.questions.baseline_unchanged_F1), Boolean(verified.F1));
      assert.equal(body.questions.prior_resolved_F1, undefined);
      return { model: thresholds.model, answers: { ...answers, baseline_unchanged_F1: { noul: confidence } } };
    };
    review.verdict = await service.evaluate(review);
    assert.equal(review.verdict.decision, accepted ? 'approve' : 'block');
    store.recordVerdict(current, review);
    assert.equal(store.hasSettledBaseline(1), false, 'a verdict checkpoint is not a settlement');
    assert.equal(findingsForPublication(review)[0].status, accepted ? 'resolved' : 'still_open');
    store.completePublication(current, review, accepted ? 'success' : 'failure', 2);
    assert.deepEqual(store.findings(1, true).map(({ id }) => id), accepted ? [] : ['F1']);
    assert.equal(store.hasSettledBaseline(1), accepted);
    assert.equal(store.hasSettledBaseline(2), false);
    if (accepted) assert.equal(store.findings(1)[0].status, 'resolved');
  }
  const cleanDelta = store.update(queue().id, { status: 'running' });
  const clean = { ...review, result: { pass: true }, findings: [], priorFindings: [] };
  store.publicationIntent(cleanDelta, clean);
  store.completePublication(cleanDelta, clean, 'success', 3);
  assert.equal(store.latest(1).id, cleanDelta.id);
  assert.equal(store.hasSettledBaseline(1), true, 'a later clean delta cannot forget a settled baseline');
});
