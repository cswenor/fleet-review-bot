import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { buildCheckOutput } from './evidence.mjs';
import { VerdictService } from './verdict-service.mjs';
import { Store } from './store.mjs';
import { callJev, findingsForPublication } from './verdict.mjs';
import { loadThresholds } from './mirror.mjs';
import { FIX_EVIDENCE_PROTOCOL } from './fix-evidence.mjs';
const sha = 'a'.repeat(40), revision = 'b'.repeat(40);
const thresholds = { model: 'jev-1.13.0', calibratedModel: 'jev-1.13.0', block: 0.5,
  approveBlockingMax: 0.3, approveSevereMax: 0.05, priorResolvedMin: 0.8 };
const answers = { blocking_defect: { noul: 0.01 }, most_severe: { probabilities: { blocking: 0.01, non_blocking: 0.01, none: 0.98 } } };
const headProof = (path, start, end = start) => ({ kind: 'head', path, start, end });
function fixture({ model = 'jev-1.13.0', failure = false } = {}) {
  const calls = [], logs = [];
  const service = new VerdictService({ token: 'fixture-token', judgeToken: 'fixture-judge-token',
    log: (event) => logs.push(event),
    mirror: { thresholds: async () => ({ ...thresholds, source: 'main@' + sha }),
      fixExcerpt: async (_review, { kind, path, start, end }) => ({ kind, path, start, end, text: 'Require a recorded receipt.' }) },
    judgeImpl: async (request) => { calls.push(request); if (failure) throw new Error('Failure with fixture-judge-token');
      return { model, answers, requestId: 'receipt', latencyMs: 12, usage: { input_tokens: 10 } }; } });
  const review = { fix_evidence_protocol: FIX_EVIDENCE_PROTOCOL, result: { pass: true }, policy: { revision: sha }, reportText: 'No findings.',
    prTitle: 'Change', findings: [], priorFindings: [], replies: [] };
  return { service, calls, review, logs };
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
  assert.equal(failed.logs[0].event, 'verdict_unavailable');
  assert.equal(failed.logs[0].message, 'Failure with [redacted]');
});
test('Jev max_tokens_exceeded is neutral and logs only safe HTTP diagnostics', async () => {
  const { service, review, logs } = fixture();
  service.judgeImpl = callJev;
  service.fetchImpl = async () => Response.json({
    detail: { error_type: 'max_tokens_exceeded', message: 'Sensitive provider body fixture-judge-token' },
  }, { status: 400 });
  assert.deepEqual(await service.evaluate(review),
    { decision: 'ambiguous', reason: 'verdict_unavailable', request_ids: [] });
  assert.deepEqual(logs.map(({ event, status, error_type, message }) => ({ event, status, error_type, message })), [{
    event: 'verdict_unavailable', status: 400, error_type: 'max_tokens_exceeded',
    message: 'Jev HTTP 400 (max_tokens_exceeded)',
  }]);
  assert.doesNotMatch(JSON.stringify(logs), /Sensitive provider body|fixture-judge-token/u);
});
test('one judge request retains every eligible ID in either order; absent answers and oversize never approve', async () => {
  const { service, review } = fixture();
  const ids = ['F1', 'F2', 'F3', 'F4', 'F5'];
  const priors = ids.map((id) => ({ id, severity: 'blocking', file: `${id}.md` }));
  review.findings = priors.map((prior) => ({ ...prior, status: 'resolved',
    fixing_citation: headProof(prior.file, 1), resolution_reason: 'Updated the documented requirement.' }));
  service.mirror.fixExcerpt = async (_review, { kind, path, start, end }) => ({ kind, path, start, end, text: 'x'.repeat(8000) });
  service.judgeImpl = callJev;
  let calls = 0, oversized = false;
  service.fetchImpl = async (_url, { body }) => {
    calls++;
    assert.ok(Buffer.byteLength(body) > 32768);
    const { state, questions } = JSON.parse(body);
    assert.deepEqual(Object.keys(state.fix_evidence), review.priorFindings.map(({ id }) => id));
    assert.deepEqual(Object.keys(questions).slice(2).sort(), ids.map((id) => `prior_resolved_${id}`));
    return oversized ? Response.json({ detail: { error_type: 'max_tokens_exceeded' } }, { status: 400 })
      : Response.json({ model: thresholds.model, usage: {}, answers: { ...answers,
        ...Object.fromEntries(ids.slice(0, -1).map((id) => [`prior_resolved_${id}`, { noul: 1 }])) } });
  };
  for (const order of [priors, priors.toReversed()]) {
    review.priorFindings = order;
    const result = await service.evaluate(review);
    assert.equal(result.decision, 'ambiguous');
    assert.deepEqual(result.validatedCodeFixIds, order.map(({ id }) => id).filter((id) => id !== 'F5'));
  }
  oversized = true;
  assert.equal((await service.evaluate(review)).reason, 'verdict_unavailable');
  assert.equal(calls, 3);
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
    calls.push(args); return args[0] === 'ls-tree' ? '100644\n' : JSON.stringify(thresholds);
  }, mainSha: sha });
  assert.equal(result.source, 'main@' + sha);
  assert.deepEqual(calls, [['ls-tree', '--full-tree', '--format=%(objectmode)', sha, '--', 'bot/verdict-thresholds.json'],
    ['show', sha + ':bot/verdict-thresholds.json']]);
});

test('verdict and check evidence retain the raw main thresholds digest', async () => {
  const bytes = Buffer.from(JSON.stringify(thresholds, null, 2) + '\r\n');
  const expected = createHash('sha256').update(bytes).digest('hex');
  const f = fixture();
  f.service.mirror.thresholds = (mainSha) => loadThresholds({ git: async (cmd) => cmd === 'ls-tree' ? '100644\n' : bytes, mainSha });
  const verdict = await f.service.evaluate(f.review);
  assert.equal(verdict.thresholds.sha256, expected);
  assert.notEqual(expected, createHash('sha256').update(JSON.stringify(thresholds)).digest('hex'));
  const output = buildCheckOutput({ ...f.review, head_sha: sha, verdict });
  assert.ok(output.summary.includes(`verdict.thresholds_sha256: ${expected}`));
});
test('absent, empty, unreadable and invalid main thresholds fail closed before calling the judge', async () => {
  for (const text of ['', ' \n', '{', JSON.stringify({ ...thresholds, block: 2 })]) {
    await assert.rejects(loadThresholds({ git: async (cmd) => cmd === 'ls-tree' ? '100644\n' : text, mainSha: sha }), /verdict_unavailable/u);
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

test('a cited specification fix can settle its prior blocker without settling an advisory', async () => {
  const f = fixture();
  f.review.priorFindings = [{ id: 'F4', severity: 'P3' }, { id: 'F5', severity: 'blocking' }];
  f.review.findings = [{ id: 'F4', severity: 'P3', status: 'still_open' },
    { id: 'F5', severity: 'blocking', status: 'resolved', fixing_citation: headProof('docs/spec.md', 4),
      resolution_reason: 'The specification now requires a recorded receipt before retrying an ambiguous request.' }];
  let confidence = 0.03;
  f.service.judgeImpl = async ({ body }) => {
    assert.deepEqual(body.state.prior_findings.map((finding) => finding.id), ['F5']);
    assert.match(body.questions.prior_resolved_F5.instructions, /documentation, specification, or configuration/u);
    assert.match(body.questions.prior_resolved_F5.instructions, /whether the same defect counts as blocking is not a fix/u);
    assert.deepEqual(body.state.fix_evidence.F5, { explanation: f.review.findings[1].resolution_reason,
      excerpt: { ...headProof('docs/spec.md', 4), text: 'Require a recorded receipt.' } });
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

test('Email Sherpa #989 F2 asks Jev to assess the cited product guarantee without changing the approval cutoff', async () => {
  const { service, review } = fixture();
  const model = 'jev-1.14.0';
  service.mirror.thresholds = async () => ({ ...thresholds, model, calibratedModel: model, approveSevereMax: 0.01 });
  review.head_sha = '9e9f90cdbb599f51c7f02ca532148ce4b8b96bd7';
  const original = {
    id: 'F2', severity: 'blocking', category: 'correctness', file: 'src/server/gmail-training-signals.ts', line: 311,
    title: 'A checkpointed Sherpa read suppresses a later Gmail archive',
    scenario: "After sync consumes a Sherpa reader action's UNREAD removal, replay leaves the thread snapshot newer than the checkpoint's pass-start timestamp. The next sync can consume an exact Gmail archive without exporting a gmail_unattributed row, even though the reader action was created and dispatched before the checkpoint.",
  };
  review.priorFindings = [original];
  review.findings = [{ ...original, status: 'resolved', introduced_by_pr: true, fixing_citation: headProof('docs/decision-training.md', 7, 15),
    resolution_reason: 'The veto is unchanged. The updated capture specification at docs/decision-training.md:7-15 and docs/decision-training.md:149-152 explicitly permits this omission: the snapshot timestamp cannot distinguish checkpoint replay from late Sherpa settlement, so the first archive need not be exported and is not backfilled. The two cases at src/server/gmail-sync.test.ts:704-742 assert omission immediately after replay, capture after a quiet checkpoint, and canonical archive processing in both cases. The reported missing row is therefore outside the documented capture guarantee, not a canonical state divergence.' }];
  review.reportText = JSON.stringify({ findings: review.findings });
  let priorScore = 0.73;
  const requests = [];
  service.judgeImpl = async ({ body }) => {
    requests.push(body);
    return { model, answers: {
      blocking_defect: { type: 'noul', noul: 0.1 },
      most_severe: { type: 'choice', choice: 'none', confidence: 1, probabilities: { blocking: 0, non_blocking: 0, none: 1 } },
      prior_resolved_F2: { type: 'noul', noul: priorScore },
    } };
  };

  const recorded = await service.evaluate(review);
  const [request] = requests;
  assert.match(request.questions.prior_resolved_F2.instructions, /runtime behavior.+satisfies the actual guarantee/u);
  assert.match(request.questions.prior_resolved_F2.instructions, /whether the same defect counts as blocking is not a fix/u);
  assert.deepEqual(request.state.prior_findings, [original]);
  assert.deepEqual(request.state.finding_resolutions, [{ id: 'F2', status: 'resolved', severity: 'blocking' }]);
  assert.equal(request.state.fix_evidence.F2.explanation, review.findings[0].resolution_reason);
  assert.equal(recorded.decision, 'ambiguous');
  assert.deepEqual(recorded.validatedCodeFixIds, []);

  // This is a gate boundary, not a prediction of the revised prompt's live score.
  priorScore = 0.8;
  const verified = await service.evaluate(review);
  assert.equal(verified.decision, 'approve');
  assert.deepEqual(verified.validatedCodeFixIds, ['F2']);
});

const withdrawalEvidence = {
  original: { id: 'F1', severity: 'blocking', file: 'route.mjs', title: 'Missing permission check',
    scenario: 'Dispatch can run without checking the caller.' },
  entries: [{ path: 'review/base/route.mjs', sha }],
  excerpts: [{ path: 'review/base/route.mjs', lines: '4-5', text: '4 requirePermission(caller, "@read");\n5 dispatch();' }],
};
function withdrawalReview() {
  const f = fixture();
  f.review.priorFindings = [{ ...withdrawalEvidence.original, scenario: 'Mutable display differs from the original.' },
    { id: 'F2', severity: 'blocking' }];
  f.review.findings = [{ ...withdrawalEvidence.original, status: 'resolved', disposition: 'withdrawn',
    resolution_reason: 'The guard already predates this PR; see review/base/route.mjs:4-5.',
    withdrawal_citations: [{ path: 'review/base/route.mjs', lines: '4-5' }] },
  { id: 'F2', severity: 'blocking', status: 'resolved', fixing_citation: headProof('rules.mjs', 8),
    resolution_reason: 'Added the missing guard.' }];
  f.review.withdrawalEvidence = { F1: structuredClone(withdrawalEvidence) };
  return f;
}

test('the judge evaluates withdrawal against pinned excerpts and the immutable original, at the same gate as a fix', async () => {
  const { service, review } = withdrawalReview();
  let confidence = 0.79;
  service.judgeImpl = async ({ body }) => {
    assert.deepEqual(body.state.withdrawal_evidence, { F1: withdrawalEvidence });
    assert.deepEqual(body.state.prior_findings[0], withdrawalEvidence.original);
    assert.match(body.questions.prior_resolved_F1.instructions, /withdrawal_evidence\[F1\]\.original was mistaken, not fixed afterward/u);
    assert.match(body.questions.prior_resolved_F1.instructions, /unchanged baseline defect, a policy or severity change/u);
    assert.match(body.questions.prior_resolved_F2.instructions, /how the change addresses the prior finding/u);
    return { model: thresholds.model, answers: { ...answers,
      prior_resolved_F1: { noul: confidence }, prior_resolved_F2: { noul: 1 } } };
  };
  review.verdict = await service.evaluate(review);
  assert.equal(review.verdict.decision, 'ambiguous');
  assert.deepEqual(review.verdict.validatedCodeFixIds, ['F2']);
  const [unverified] = findingsForPublication(review);
  assert.equal(unverified.status, 'still_open');
  assert.equal(unverified.disposition, undefined);
  assert.match(unverified.resolution_reason, /cited counter-evidence/u);
  confidence = thresholds.priorResolvedMin;
  review.verdict = await service.evaluate(review);
  assert.equal(review.verdict.decision, 'approve');
  assert.deepEqual(review.verdict.validatedCodeFixIds, ['F1', 'F2']);
  assert.equal(findingsForPublication(review)[0].disposition, 'withdrawn');
  assert.equal(findingsForPublication({ ...review, unverifiedResolvedIds: ['F1'] })[0].status, 'still_open');
});

test('missing or redacted pinned evidence cannot validate a withdrawal, even with an unsolicited positive answer', async () => {
  for (const mode of ['missing', 'excerpt', 'original', 'path', 'rationale']) {
    const { service, review } = withdrawalReview();
    if (mode === 'missing') delete review.withdrawalEvidence;
    if (mode === 'excerpt') review.withdrawalEvidence.F1.excerpts[0].text += ' fixture-token';
    if (mode === 'original') review.withdrawalEvidence.F1.original.title += ' fixture-token';
    if (mode === 'path') review.withdrawalEvidence.F1.entries[0].path += ' fixture-token';
    if (mode === 'rationale') review.findings[0].resolution_reason += ' fixture-token';
    service.judgeImpl = async ({ body }) => {
      assert.equal(body.state.withdrawal_evidence, undefined, mode);
      assert.equal(body.questions.prior_resolved_F1, undefined, mode);
      assert.ok(body.questions.prior_resolved_F2);
      assert.doesNotMatch(JSON.stringify(body.state), /fixture-token/u);
      return { model: thresholds.model, answers: { ...answers,
        prior_resolved_F1: { noul: 1 }, prior_resolved_F2: { noul: 1 } } };
    };
    const receipt = await service.evaluate(review);
    assert.equal(receipt.decision, 'ambiguous', mode);
    assert.deepEqual(receipt.validatedCodeFixIds, ['F2'], mode);
  }
});

test('authorized closure overlays are not new judge proposals', async () => {
  const { service, review } = withdrawalReview();
  for (const [index, disposition] of ['withdrawn', 'waived'].entries()) {
    Object.assign(review.findings[index], { disposition, closure: { reason: 'Previously accepted' } });
  }
  review.result.policyReclassifiedIds = review.result.freshPolicyFallbackIds = ['F1'];
  review.result.baselineIds = ['F2'];
  service.mirror.policyChanges = async () => assert.fail('Overlays must not load a policy diff');
  service.judgeImpl = async ({ body }) => {
    assert.deepEqual(Object.keys(body.questions), ['blocking_defect', 'most_severe']);
    assert.equal(body.state.withdrawal_evidence, undefined);
    assert.equal(body.state.policy_reclassified_priors, undefined);
    assert.equal(body.state.baseline_priors, undefined);
    return { model: thresholds.model, answers };
  };
  const receipt = await service.evaluate(review);
  assert.equal(receipt.decision, 'approve');
  assert.deepEqual(receipt.validatedCodeFixIds, []);
  assert.equal(receipt.temporaryPolicyIds, undefined);
  assert.deepEqual(findingsForPublication({ ...review, verdict: receipt }), review.findings);
});

test('the judge receives per-ID trusted policy diffs separately from prior code fixes', async () => {
  const { service, review } = fixture();
  review.priorFindings = ['F1', 'F2', 'F3'].map((id) => ({ id, severity: 'blocking' }));
  review.findings = [{ id: 'F1', severity: 'P2', status: 'still_open', resolution_reason: '.github/review-policy.md:32' },
    { id: 'F2', severity: 'P3', status: 'still_open', resolution_reason: '.github/review-policy.md:19' },
    { id: 'F3', severity: 'blocking', status: 'resolved', fixing_citation: headProof('a.mjs', 4),
      resolution_reason: 'Added the missing guard.' }];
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
  assert.equal(carried.decision, 'approve');
  assert.deepEqual(carried.validatedPolicyReclassifiedIds, ['F1', 'F2']);
  assert.equal(calls, 2, 'clean rebase carry does not ask the judge again');
  const fresh = await service.evaluate(review);
  assert.equal(fresh.decision, 'block');
  assert.deepEqual(fresh.validatedPolicyReclassifiedIds, ['F1']);
  service.mirror.policyChanges = async () => { throw new Error('policy_unavailable'); };
  assert.equal((await service.evaluate(review)).reason, 'verdict_unavailable');
  assert.equal(calls, 3, 'missing trusted policy evidence never reaches the judge');
});

test('fresh advisory ratings require a valid verdict but only verified fixes settle durably', async (t) => {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const queue = () => store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha, due: 0, reason: 'rerequested' }, 1);
  const first = store.update(queue().id, { status: 'running' });
  const blockers = store.saveFindings(first, ['retry gap', 'broken guard'].map((title) => ({
    title, severity: 'blocking', status: 'new', file: 'a.mjs', line: 4, scenario: 'Supported path fails',
  })));
  store.update(first.id, { status: 'completed' });

  for (const model of ['jev-2.0.0', thresholds.model]) {
    const { service, review } = fixture();
    review.priorFindings = store.findings(1, true);
    review.findings = [{ ...blockers[0], severity: 'P2', status: 'still_open' },
    { ...blockers[1], status: 'resolved', fixing_citation: headProof('a.mjs', 4), resolution_reason: 'Added the missing guard.' }];
    review.result.policyReclassifiedIds = review.result.freshPolicyReclassifiedIds = [blockers[0].id];
    service.judgeImpl = async ({ body }) => {
      assert.deepEqual(Object.keys(body.questions), ['blocking_defect', 'most_severe', 'prior_resolved_F2']);
      return { model, answers: { ...answers, prior_resolved_F2: { noul: 0.97 } } };
    };
    const current = store.update(queue().id, { status: 'running' });
    store.publicationIntent(current, review);
    if (model === thresholds.model) {
      const acceptedFix = service.judgeImpl;
      service.judgeImpl = async (request) => ({ ...await acceptedFix(request),
        answers: { ...answers, prior_resolved_F2: { noul: 0.1 } } });
      assert.equal((await service.evaluate(review)).decision, 'ambiguous', 'fresh rating cannot clear a separate unverified fix');
      service.judgeImpl = acceptedFix;
    }
    review.verdict = await service.evaluate(review);
    store.recordVerdict(current, review);
    const valid = model === thresholds.model;
    assert.equal(review.verdict.decision, valid ? 'approve' : 'ambiguous');
    const [rated, fixed] = findingsForPublication(review);
    assert.equal(rated.severity, valid ? 'P2' : 'blocking');
    assert.equal(rated.status, 'still_open');
    assert.equal(fixed.status, valid ? 'resolved' : 'still_open');
    assert.equal(store.findings(1, true).length, 2, 'before publication both blockers are still open');
    store.completePublication(current, review, valid ? 'success' : 'neutral', 2);
    assert.deepEqual(store.findings(1, true).map(({ id }) => id), valid ? [blockers[0].id] : blockers.map(({ id }) => id));
  }
});

test('a rejected legacy criterion claim can use a separately eligible temporary rating without settling the blocker', async (t) => {
  const { service, review } = fixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const request = { base_ref: 'main', pr: 1, head_sha: sha, due: 0, reason: 'rerequested' };
  const first = store.update(store.enqueue(request, 1).id, { status: 'running' });
  const original = { result: { pass: true }, findings: [{ severity: 'blocking', status: 'new', file: 'a.mjs',
    line: 4, title: 'Retry gap', scenario: 'Supported path fails', category: 'correctness' }] };
  store.publicationIntent(first, original);
  store.completePublication(first, original, 'failure', 2);
  const [blocker] = original.findings;
  review.priorFindings = store.findings(1, true);
  review.findings = [{ ...blocker, severity: 'P2', status: 'still_open',
    resolution_reason: 'Current criterion at .github/review-policy.md:2.' }];
  review.result.policyReclassifiedIds = review.result.freshPolicyFallbackIds = [blocker.id];
  service.mirror.policyChanges = async () => ({ F1: '-Old criterion\n+New criterion' });
  for (const confidence of [0.01, 0.99]) {
    service.judgeImpl = async ({ body }) => {
      assert.ok(body.questions.policy_reclassified_F1);
      return { model: thresholds.model, answers: { ...answers, policy_reclassified_F1: { noul: confidence } } };
    };
    const next = structuredClone(review);
    const row = store.update(store.enqueue(request, 1).id, { status: 'running' });
    store.publicationIntent(row, next);
    next.verdict = await service.evaluate(next);
    assert.equal(next.verdict.decision, 'approve');
    store.recordVerdict(row, next);
    store.completePublication(row, next, 'success', 2);
    const temporary = confidence < thresholds.priorResolvedMin;
    assert.deepEqual(store.findings(1, true).map(({ id }) => id), temporary ? [blocker.id] : []);
    assert.deepEqual(JSON.parse(store.review(row.id).result_json).result.freshPolicyReclassifiedIds,
      temporary ? [blocker.id] : undefined);
    if (!temporary) {
      const rebasedHead = 'c'.repeat(40);
      const carried = { ...JSON.parse(store.review(row.id).result_json),
        carried_forward_from: sha, carry: { main_sha: revision }, head_sha: rebasedHead };
      service.mirror.thresholds = async () => { throw new Error('Missing thresholds'); };
      service.judgeImpl = () => assert.fail('Carry must not call the judge');
      const unavailable = await service.carry(carried);
      assert.equal(unavailable.decision, 'ambiguous');
      assert.match(buildCheckOutput({ ...carried, verdict: unavailable }).summary, /\| F1 \| P2 \| still_open \|/u);
      const rebased = store.update(store.enqueue({ ...request, head_sha: rebasedHead }, 3).id, { status: 'running' });
      store.publicationIntent(rebased, carried);
      service.mirror.thresholds = async () => ({ ...thresholds, priorResolvedMin: 1 });
      carried.verdict = await service.carry(carried);
      store.recordVerdict(rebased, carried);
      assert.equal(carried.verdict.decision, 'approve');
      store.completePublication(rebased, carried, 'success', 4);
      assert.deepEqual(store.findings(1, true), []);
      const [settled] = store.findings(1);
      const saved = JSON.parse(store.review(rebased.id).result_json);
      assert.match(buildCheckOutput(saved).summary,
        new RegExp(`\\| ${settled.id} \\| ${settled.severity} \\| ${settled.status} \\|`, 'u'));
      assert.equal(settled.severity, 'P2');
    }
  }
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
    ...(i < 2 && { fixing_citation: headProof('a.mjs', 4) }),
    resolution_reason: i < 2 ? 'Added the missing guard.' : 'Developer disputes scope; impact still reproduces' }));
  store.publicationIntent(current, review);
  service.judgeImpl = async ({ body }) => {
    assert.deepEqual(body.state.prior_findings.map(({ id }) => id), ['F1', 'F2']);
    assert.equal(body.questions.prior_resolved_F3, undefined);
    assert.match(body.questions.prior_resolved_F2.instructions, /Evaluate only F2\b/u);
    return { model: thresholds.model, answers: { ...answers,
      prior_resolved_F1: { noul: 0.98 }, prior_resolved_F2: { noul: 0.41 }, prior_resolved_F3: { noul: 1 },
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

test('baseline proposals need intact policy and independent judge acceptance before settling', async (t) => {
  const { service, review } = fixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const queue = () => store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha, due: 0, reason: 'rerequested' }, 1);
  const first = queue();
  const [blocker] = store.saveFindings(first, [{ severity: 'blocking', status: 'new', file: 'a.mjs',
    line: 4, title: 'Missing guard', scenario: 'Unsupported path fails', category: 'correctness' }]);
  store.update(first.id, { status: 'completed',
    result_json: JSON.stringify({ result: { pass: true }, findings: [blocker] }) });
  review.result.baselineIds = [blocker.id];
  review.findings = [{ ...blocker, line: 5, status: 'resolved', introduced_by_pr: false, baseline_base_line: 3,
    resolution_reason: 'Same trigger at review/base/a.mjs:3 and review/head/a.mjs:5 under .github/review-policy.md:1.' }];
  for (const [policy, confidence, accepted, eligible = false, judgePolicy = policy] of [
    [undefined, 1, false],
    [' \n', 1, false],
    ['Only regressions block. fixture-token', 1, false],
    ['Only regressions block.', 0.1, false, true],
    ['- Fresh full-review prior blocker downgrades: P2\nOnly regressions block.', 0.1, false, true, '\nOnly regressions block.'],
    ['Only regressions block.', 0.99, true, true],
  ]) {
    const current = store.update(queue().id, { status: 'running' });
    review.priorFindings = store.findings(1, true);
    store.publicationIntent(current, review);
    review.policy.review_policy_text = policy;
    service.judgeImpl = async ({ body }) => {
      assert.equal(body.state.trusted_policy, eligible ? judgePolicy : undefined);
      assert.equal(Boolean(body.questions.baseline_unchanged_F1), eligible);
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

test('large PR diff stays out of the actual HTTP body; an unavailable baseline question does not lose a code fix', async () => {
  const { service, review, logs } = fixture();
  const baseline = { id: 'F1', severity: 'blocking', file: 'a.mjs', line: 4, title: 'Baseline' };
  const fix = { id: 'F2', severity: 'blocking', file: 'b.mjs', line: 5, title: 'Fixed' };
  review.result.baselineIds = ['F1'];
  review.priorFindings = [baseline, fix];
  review.findings = [
    { ...baseline, status: 'resolved', baseline_base_line: 3, introduced_by_pr: false,
      resolution_reason: 'Same trigger at review/base/a.mjs:3 and review/head/a.mjs:4 under .github/review-policy.md:1.' },
    { ...fix, status: 'resolved', fixing_citation: headProof('b.mjs', 5), resolution_reason: 'Added the missing guard.' },
  ];
  review.reportText = JSON.stringify({ findings: review.findings });
  review.diff = '+raw source line\n'.repeat(14_000);
  service.judgeImpl = callJev;
  let wire;
  service.fetchImpl = async (_url, { body }) => {
    wire = body;
    return Response.json({ model: thresholds.model, usage: {}, answers: { ...answers,
      baseline_unchanged_F1: { noul: 1 }, prior_resolved_F2: { noul: 1 } } });
  };
  for (const [policy, shouldSettle] of [['Only regressions block.', true], ['fixture-judge-token', false]]) {
    review.policy.review_policy_text = policy;
    const verdict = await service.evaluate(review);
    assert.ok(Buffer.byteLength(wire) < 4000);
    assert.doesNotMatch(wire, /baseline_pr_diff|baseline_evidence|raw source line|fixture-judge-token/u);
    const { state, questions } = JSON.parse(wire);
    assert.deepEqual(state.baseline_priors, [baseline]);
    const projected = [review.findings[0], { id: 'F2', status: 'resolved', severity: 'blocking' }];
    assert.deepEqual(JSON.parse(state.review_report).findings, projected);
    assert.deepEqual(state.finding_resolutions, projected);
    assert.equal(state.fix_evidence.F2.explanation, 'Added the missing guard.');
    assert.equal(Boolean(questions.baseline_unchanged_F1), shouldSettle);
    assert.ok(questions.prior_resolved_F2);
    assert.deepEqual(verdict.validatedBaselineIds, shouldSettle ? ['F1'] : []);
    assert.deepEqual(verdict.validatedCodeFixIds, ['F2']);
    assert.equal(verdict.decision, shouldSettle ? 'approve' : 'block');
  }
  assert.deepEqual(logs, []);
});
