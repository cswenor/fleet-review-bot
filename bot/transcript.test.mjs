import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSession, classifyRun } from './transcript.mjs';
import { Store } from './store.mjs';

// Sanitized fixtures follow the real JSONL paths documented in transcript.mjs.
const sha = 'a'.repeat(40);
const report = { reviewed_sha: sha, inputs_sufficient: true, findings: [], suggestions: [], prior_findings_checked: true };
function fixture({ result = report, text, fallback = false } = {}) {
  return [
    { type: 'session', version: 3, id: 'review-session' },
    { type: 'model_change', model: 'openai-codex/gpt-6.2-sol', resolvedModelIsFallback: false },
    { type: 'thinking_level_change', thinkingLevel: 'medium', configured: null },
    { type: 'credential_pin', provider: 'openai-codex', hash: '0123456789ab-redacted' },
    ...['review/diff.patch', 'review/head/src/example.mjs:1-40'].flatMap((path, index) => [
      { type: 'custom', customType: 'tool_execution_start',
        data: { toolCallId: `read-${index}`, toolName: 'read', args: { path } } },
      { type: 'message', message: { role: 'toolResult', toolCallId: `read-${index}`,
        toolName: 'read', isError: false, content: [{ type: 'text', text: 'fixture source' }] } },
    ]),
    ...(fallback ? [{ type: 'model_change', model: 'anthropic/claude-opus-5-5', role: 'fallback', resolvedModelIsFallback: true },
      { type: 'message', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol',
        stopReason: 'error', content: [], usage: { totalTokens: 0 } } }] : []),
    { type: 'message', message: { role: 'assistant', provider: fallback ? 'anthropic' : 'openai-codex',
      model: fallback ? 'claude-opus-5-5' : 'gpt-6.2-sol', stopReason: 'stop',
      content: [{ type: 'text', text: text ?? `\`\`\`json\n${JSON.stringify(result)}\n\`\`\`` }],
      usage: { input: 8, output: 2, cacheRead: 3, cacheWrite: 0, totalTokens: 13 } } },
    { type: 'custom', customType: 'session_exit', data: { reason: 'dispose', kind: 'normal' } },
  ].map((entry) => JSON.stringify(entry)).join('\n');
}
function rewriteFixture(change, options) {
  const entries = fixture(options).split('\n').map((line) => JSON.parse(line));
  change(entries);
  return entries.map((entry) => JSON.stringify(entry)).join('\n');
}
const inspectionFixture = (paths) => {
  const inspectionTargets = Object.fromEntries(paths.map((path) => [path, [path, `review/head/${path}`, `review/base/${path}`]]));
  return { inspectionTargets, exportedEntries: ['review/diff.patch', ...Object.values(inspectionTargets).flat()] };
};
const classify = (session, extra = {}) => classifyRun({ session, stdout: '', exitCode: 0,
  signal: null, headSha: sha, calibrateNewFindings: true, ...inspectionFixture(['src/example.mjs']), ...extra });
const nativeCodexPayload = (part) => ({ type: 'openaiResponsesHistory', provider: 'openai-codex', dt: true,
  items: [{ type: 'message', role: 'assistant', status: 'completed', content: [part] }] });
test('fix agreement proof credits only cited lines shown in pinned source', () => {
  const prior = { id: 'F1', severity: 'blocking', status: 'still_open', file: 'src/example.mjs',
    line: 4, title: 'Missing guard', scenario: 'Bad input passes', category: 'correctness' };
  const classifyFix = (resolution_reason) => {
    const session = parseSession(rewriteFixture((entries) => {
      for (const id of ['read-0', 'read-1']) {
        entries.find((entry) => entry.message?.toolCallId === id).message.details = {
          totalLines: 5, displayContent: { lineNumbers: [1, 2, 3, 4, 5] },
        };
      }
    }, { result: { ...report, findings: [{ ...prior, status: 'resolved', resolution_reason }] } }));
    return classify(session, { priorFindings: [prior] });
  };
  for (const rationale of [
    'Added guard at review/head/src/example.mjs:4-5',
    'Added guard at src/example.mjs:4-5',
    'Added guard at src/example.mjs:4 and another reference at src/example.mjs:6',
  ]) {
    assert.deepEqual(classifyFix(rationale).displayedFixCitationIds, ['F1'], rationale);
  }
  for (const rationale of [
    'Added guard at review/head/src/example.mjs:6',
    'Added guard at review/head/src/example.mjs:4-6',
    'Added guard at review/base/src/example.mjs:4',
    'Added guard at review/diff.patch:1',
  ]) {
    const result = classifyFix(rationale);
    assert.equal(result.pass, true, 'normal review admission remains unchanged');
    assert.equal(result.displayedFixCitationIds, undefined, rationale);
  }
});

test('other copies of a file and file deletions cannot supply agreement proof', () => {
  for (const [file, side, deleted] of [
    ['src/example.mjs', 'base', false],
    ['src/example.mjs', 'base', true],
    ['src/example.mjs', 'root', false],
    ['.omp/config.yml', 'root', false],
  ]) {
    const head = `review/head/${file}`, base = `review/base/${file}`;
    const source = side === 'root' ? file : base;
    const resolution_reason = side === 'root' ? `Fix at ${head}:2`
      : deleted ? `Deleted file; see ${base}:2` : `Before at ${base}:2, fixed at ${head}:2`;
    const prior = { id: 'F1', severity: 'blocking', status: 'still_open', file, line: 2,
      title: 'Missing guard', scenario: 'Bad input passes', category: 'correctness' };
    const session = parseSession(rewriteFixture((entries) => {
      entries.find((entry) => entry.data?.toolCallId === 'read-1').data.args.path = `${source}:1-3`;
      const read = entries.find((entry) => entry.message?.toolCallId === 'read-1').message;
      read.content = [{ type: 'text', text: 'Different bytes than the PR-head blob' }];
      read.details = { totalLines: 3, displayContent: { lineNumbers: [1, 2, 3] } };
    }, { result: { ...report, findings: [{ ...prior, status: 'resolved', resolution_reason }] } }));
    const inspection = inspectionFixture(['src/other.mjs']);
    const copies = deleted ? [base] : [file, base, head];
    inspection.inspectionTargets[file] = copies;
    inspection.exportedEntries.push(...copies);
    session.toolReads.push({ toolName: 'read', path: 'src/other.mjs:1' });
    const result = classify(session, { ...inspection, priorFindings: [prior] });
    assert.equal(result.pass, true, resolution_reason);
    assert.equal(result.displayedFixCitationIds, undefined, resolution_reason);
    if (side === 'base') assert.deepEqual(result.baseDeletionCandidates, [['F1', file]]);
  }
});

test('normal and fallback receipts derive served model from successful assistant usage', () => {
  for (const fallback of [false, true]) {
    const session = parseSession(fixture({ fallback }));
    assert.equal(classify(session).pass, true);
    assert.equal(session.servedModel, fallback ? 'anthropic/claude-opus-5-5' : 'openai-codex/gpt-6.2-sol');
    assert.equal(session.credentialPin.hashPrefix, '0123456789ab');
    assert.equal(session.usage.totalTokens, 13);
    assert.equal(session.id, 'review-session');
    if (fallback) assert.equal(session.modelChanges[1].role, 'fallback');
  }
});
test('positive provider refusals survive a later valid review on the same route', () => {
  const assistant = (message) => ({ type: 'message', message: { role: 'assistant',
    provider: 'openai-codex', model: 'gpt-6.2-sol', stopReason: 'error', content: [], ...message } });
  const fixtures = [
    { type: 'custom', customType: 'provider_refusal', data: {
      provider: 'openai-codex', model: 'gpt-6.2-sol', stopType: 'refusal',
    } },
    assistant({ provider: 'anthropic', model: 'claude-opus-5-5', stopDetails: { type: 'refusal' } }),
    assistant({ stopReason: 'stop', stopDetails: { type: 'sensitive' } }),
    assistant({ errorMessage: 'Codex error event: request denied (code=cyber_policy, status=failed)' }),
    assistant({ errorMessage: 'Codex response failed: This content was flagged for possible cybersecurity risk.' }),
    assistant({ stopReason: 'stop', providerPayload: nativeCodexPayload({ type: 'refusal', refusal: 'fixture' }) }),
  ];
  for (const event of fixtures) {
    const session = parseSession(rewriteFixture((entries) => entries.splice(-2, 0, event),
      { fallback: event.message?.provider === 'anthropic' }));
    assert.deepEqual(classify(session), { pass: false, reasons: ['provider_refused'] });
  }
});
test('refusal-like prose, tool output and unrelated provider errors are not refusal evidence', () => {
  const phrase = 'Codex response failed: This content was flagged for possible cybersecurity risk.';
  const session = parseSession(rewriteFixture((entries) => entries.splice(-2, 0,
    { type: 'message', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol',
      stopReason: 'error', errorMessage: 'Codex error event: rate limited (code=rate_limit_exceeded)' } },
    { type: 'message', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol',
      stopReason: 'stop', errorMessage: phrase, content: [{ type: 'text', text: phrase }],
      providerPayload: nativeCodexPayload({ type: 'output_text', text: phrase }) } },
    { type: 'message', message: { role: 'assistant', provider: 'other', model: 'gpt-6.2-sol',
      stopReason: 'error', stopDetails: { type: 'sensitive' }, errorMessage: phrase } },
    { type: 'message', message: { role: 'toolResult', content: [{ type: 'text', text: phrase }] } })));
  assert.equal(classify(session, { stdout: phrase, stderr: phrase }).pass, true);
});
test('pinned work rejects fallback and effort drift even if the last effort is restored', () => {
  const fallback = parseSession(fixture({ fallback: true }));
  assert.ok(classify(fallback, { allowModelFallback: false }).reasons.includes('model_not_allowed'));
  const drift = parseSession(rewriteFixture((entries) => {
    const reportIndex = entries.findIndex((entry) => entry.message?.role === 'assistant');
    entries.splice(reportIndex, 0, { type: 'thinking_level_change', thinkingLevel: 'low' });
    entries.splice(reportIndex + 2, 0, { type: 'thinking_level_change', thinkingLevel: 'medium' });
  }));
  assert.ok(classify(drift, { allowModelFallback: false }).reasons.includes('effort_mismatch'));
});
test('a delta admits changed findings, known prior IDs and only the explicit blocking P0 exception', () => {
  const finding = { id: null, severity: 'P2', category: 'correctness', file: 'untouched.mjs', line: 1,
    title: 'Finding', scenario: 'Failure', resolution_reason: '', status: 'new' };
  const result = { ...report, findings: [
    finding,
    { ...finding, title: 'Changed', file: 'src/example.mjs' },
    { ...finding, title: 'Open prior', status: 'still_open', id: 'F1' },
    { ...finding, title: 'P1 on changed path', severity: 'blocking', file: 'src/example.mjs',
      confidence: 'high', counterargument_checked: 'The transaction does not cover the retry.' },
    { ...finding, title: 'P1', severity: 'blocking',
      confidence: 'high', counterargument_checked: 'The transaction does not cover the retry.' },
    { ...finding, title: 'P0', severity: 'blocking', category: 'data_integrity', p0_scope_exception: 'data-loss',
      confidence: 'high', counterargument_checked: 'The backup omits these records.' },
    { ...finding, title: 'Uncertain P0', severity: 'blocking', category: 'data_integrity', p0_scope_exception: 'data-loss',
      confidence: 'medium', counterargument_checked: 'The backup may have these records.' },
    { ...finding, title: 'Out-of-delta P3', severity: 'P3' },
  ] };
  const session = parseSession(fixture({ result }).replace('review/diff.patch', 'review/delta.patch'));
  const { inspectionTargets, exportedEntries } = inspectionFixture(['src/example.mjs']);
  const classified = classify(session, { inspectionTargets, exportedEntries: [...exportedEntries, 'review/delta.patch'],
    priorFindings: [{ id: 'F1', severity: 'P2' }] });
  assert.equal(classified.pass, true);
  assert.deepEqual(classified.findings.map(({ title, severity }) => [title, severity]),
    [['Changed', 'P2'], ['Open prior', 'P2'], ['P1 on changed path', 'blocking'], ['P0', 'blocking']]);
  assert.deepEqual(classified.suggestions, []);
  const invalidSession = { ...session, json: { ...result, findings: result.findings.map((item) =>
    item.title === 'P1 on changed path' ? { ...item, id: 'F2' } : item) } };
  assert.ok(classify(invalidSession, { inspectionTargets, exportedEntries: [...exportedEntries, 'review/delta.patch'],
    priorFindings: [{ id: 'F1', severity: 'P2' }] }).reasons.includes('json_invalid (new finding 4: id is invalid)'));
  const full = { inspectionTargets, exportedEntries: [...exportedEntries, 'review/delta.patch'],
    inspectionPatch: 'review/diff.patch', priorFindings: [{ id: 'F1', severity: 'P2' }] };
  assert.ok(classify(session, full).reasons.includes('no_source_inspection'), 'context patch does not prove full inspection');
  const fullReview = classify(parseSession(fixture({ result })), full);
  assert.equal(fullReview.pass, true);
  assert.deepEqual(fullReview.findings.map(({ title, severity }) => [title, severity]), [
    ['Finding', 'P2'], ['Changed', 'P2'], ['Open prior', 'P2'], ['P1 on changed path', 'blocking'],
    ['P1', 'blocking'], ['P0', 'blocking'], ['Uncertain P0', 'P2'],
  ]);
  assert.match(fullReview.suggestions[0].text, /^P3: Out-of-delta P3/u);
});

test('a capped delta retains a P0 outage and rejects malformed priority without a verdict', () => {
  const finding = { id: null, status: 'new', severity: 'blocking', category: 'correctness',
    file: 'untouched.mjs', line: 12, title: 'Retry takes the service offline',
    scenario: 'New retries permanently exhaust the existing worker pool.',
    confidence: 'high', counterargument_checked: 'The per-job limit does not bound total retries.',
    p0_scope_exception: 'outage' };
  const adjudicate = (priority) => {
    const result = { ...report, findings: [{ ...finding, priority }] };
    const session = parseSession(fixture({ result }).replace('review/diff.patch', 'review/delta.patch'));
    const { inspectionTargets, exportedEntries } = inspectionFixture(['src/example.mjs']);
    return classify(session, { inspectionTargets, exportedEntries: [...exportedEntries, 'review/delta.patch'],
      verifyPriorOnly: true });
  };
  const accepted = adjudicate('P0');
  assert.equal(accepted.pass, true);
  assert.deepEqual(accepted.findings.map(({ severity }) => severity), ['blocking']);
  for (const priority of [undefined, 'P1', 'P2']) {
    const invalid = adjudicate(priority);
    assert.equal(invalid.pass, false);
    assert.ok(invalid.reasons.includes(priority === undefined ? 'json_invalid (new finding 1: priority is missing)'
      : priority === 'P1' ? 'json_invalid (new finding 1: p0_scope_exception is invalid)'
        : 'json_invalid (new finding 1: priority is invalid)'));
    assert.equal(invalid.findings, undefined);
  }
});

test('new blocking authority needs high confidence and a nonblank counterargument, without re-rating priors', () => {
  const finding = { id: null, status: 'new', severity: 'blocking', category: 'correctness',
    file: 'src/example.mjs', line: 12, title: 'A cancelled retry advances cursor', scenario: 'The retry drops the record.',
    confidence: 'high', counterargument_checked: 'Cancellation happens after the cursor advances.' };
  for (const [patch, expected] of [
    [{}, 'blocking'], [{ confidence: 'medium' }, 'P2'], [{ confidence: undefined }, 'P2'],
    [{ confidence: 'HIGH' }, 'P2'], [{ counterargument_checked: undefined }, 'P2'],
    [{ counterargument_checked: '  ' }, 'P2'], [{ counterargument_checked: true }, 'P2'],
  ]) {
    const prior = { ...finding, id: 'F1', status: 'still_open', confidence: patch.confidence,
      counterargument_checked: undefined };
    const session = parseSession(fixture({ result: { ...report, findings: [{ ...finding, ...patch }, prior] } }));
    const classified = classify(session, { priorFindings: [{ id: 'F1', severity: 'blocking' }] });
    assert.deepEqual(classified.findings.map(({ severity }) => severity), [expected, 'blocking']);
    assert.equal(classified.evidence.json.findings[0].severity, 'blocking');
  }
});
test('configured primary model and effort must match every successful turn and model change', () => {
  for (const reviewModel of ['openai-codex/gpt-6.2-sol', 'anthropic/claude-opus-5-5']) {
    for (const reviewThinking of ['low', 'medium', 'high']) {
      const session = parseSession(rewriteFixture((entries) => {
        const [provider, model] = reviewModel.split('/');
        entries.find((entry) => entry.type === 'model_change').model = reviewModel;
        entries.find((entry) => entry.type === 'thinking_level_change').thinkingLevel = reviewThinking;
        entries.find((entry) => entry.type === 'credential_pin').provider = provider;
        Object.assign(entries.find((entry) => entry.message?.role === 'assistant').message, { provider, model });
      }));
      assert.equal(classify(session, { reviewModel, reviewThinking }).pass, true);
      const otherModel = reviewModel === 'openai-codex/gpt-6.2-sol'
        ? 'anthropic/claude-opus-5-5' : 'openai-codex/gpt-6.2-sol';
      assert.ok(classify(session, { reviewModel: otherModel, reviewThinking }).reasons.includes('model_not_allowed'));
      const changedModel = { ...session, modelChanges: [...session.modelChanges, { model: otherModel }] };
      assert.ok(classify(changedModel, { reviewModel, reviewThinking }).reasons.includes('model_not_allowed'));
      const changedTurn = { ...session, assistantTurns: [...session.assistantTurns,
        { servedModel: otherModel, stopReason: 'toolUse', fallbackAuthorized: false }] };
      assert.ok(classify(changedTurn, { reviewModel, reviewThinking }).reasons.includes('model_not_allowed'));
      assert.ok(classify(session, { reviewModel, reviewThinking: reviewThinking === 'high' ? 'low' : 'high' })
        .reasons.includes('effort_mismatch'));
      assert.ok(classify(session, { reviewModel: 'other/model', reviewThinking }).reasons.includes('model_not_allowed'));
      assert.ok(classify(session, { reviewModel, reviewThinking: 'arbitrary' }).reasons.includes('model_not_allowed'));
    }
  }
});
const cases = [
  ['exit_nonzero', {}, { exitCode: 1 }], ['killed', {}, { signal: 'SIGTERM' }],
  ['no_session_exit', { exitKind: null }], ['abnormal_exit', { exitKind: 'fatal' }],
  ['stop_reason_not_stop', { stopReason: 'error' }], ['json_missing', { jsonState: 'missing', json: null }],
  ['json_invalid', { jsonState: 'invalid', json: null }],
  ['sha_mismatch', { json: { ...report, reviewed_sha: 'b'.repeat(40) } }],
  ['inputs_insufficient', { json: { ...report, inputs_sufficient: false } }],
  ['no_source_inspection', { toolReads: [] }], ['model_not_allowed', { servedModel: 'other/model' }],
  ['effort_mismatch', { thinkingLevel: 'high' }],
];
for (const [reason, change, extra] of cases) test(`non-pass: ${reason}`, () => {
  const result = classify({ ...parseSession(fixture()), ...change }, extra);
  assert.equal(result.pass, false); assert.ok(result.reasons.includes(reason));
});
test('invalid fence, duplicate fences, schema and malformed JSONL fail closed', () => {
  for (const text of ['```json\n{\n```', '```json\n{}\n```', `${parseSession(fixture()).finalText}\n\`\`\`json\n{}\n\`\`\``]) {
    assert.ok(classify(parseSession(fixture({ text }))).reasons.includes('json_invalid'));
  }
  assert.ok(classify(parseSession(fixture() + '\n{broken')).reasons.includes('json_invalid'));
  assert.deepEqual(classify(parseSession(fixture({ result: { ...report, findings: [null] } }))).reasons,
    ['json_invalid (finding 1: expected an object)']);
  assert.deepEqual(classify(parseSession(fixture({ result: { ...report, suggestions: [null] } }))).reasons,
    ['json_invalid']);
});

const scenarioPriors = [
  { id: 'F1', status: 'still_open', severity: 'blocking', category: 'correctness', file: 'src/example.mjs',
    line: 12, title: 'Retry skips an entry', scenario: 'An early retry advances the cursor.' },
  { id: 'F2', status: 'still_open', severity: 'blocking', category: 'correctness', file: 'src/example.mjs',
    line: 18, title: 'Retry keeps a stale lock', scenario: 'A cancelled retry leaves the lock held.' },
];
const resolvedWithoutScenario = ({ scenario, ...prior }) => ({
  ...prior, status: 'resolved', resolution_reason: 'Fixed at src/example.mjs:12.',
});
const checkScenarioReport = (findings) => classify(parseSession(fixture({ result: { ...report, findings } })),
  { priorFindings: scenarioPriors });

test('restores and stores omitted scenarios for two known resolved findings', (t) => {
  const { findings, suggestions, ...result } = checkScenarioReport(scenarioPriors.map(resolvedWithoutScenario));
  assert.deepEqual(result.reasons, []);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const seed = store.enqueue({ pr: 1, head_sha: 'b'.repeat(40), base_ref: 'main', due: 0, reason: 'opened' }, 0);
  store.saveFindings(seed, scenarioPriors.map((prior) => ({ ...prior, id: null, status: 'new' })));
  store.update(seed.id, { status: 'completed' });
  const queued = store.enqueue({ pr: 1, head_sha: sha, base_ref: 'main', due: 0, reason: 'synchronize' }, 0);
  const row = store.update(queued.id, { status: 'running', run_id: 'scenario-review' });
  store.publicationIntent(row, { result, findings, suggestions });
  const saved = JSON.parse(store.review(row.id).result_json);
  assert.deepEqual(saved.findings.map(({ id, scenario }) => [id, scenario]), [
    ['F1', 'An early retry advances the cursor.'],
    ['F2', 'A cancelled retry leaves the lock held.'],
  ]);
  assert.deepEqual(store.findings(1, true).map(({ id }) => id), ['F1', 'F2'], 'validation does not settle blockers');
});

test('only an omitted scenario on a known resolved finding can be restored', () => {
  const [first, second] = scenarioPriors.map(resolvedWithoutScenario);
  const accept = checkScenarioReport([{ ...first, scenario: 'Reviewer supplied a different description.' }, second]);
  assert.deepEqual(accept.reasons, []);
  assert.equal(accept.findings[0].scenario, 'Reviewer supplied a different description.');
  for (const [patch, detail] of [
    [{ status: 'still_open' }, 'finding F1: scenario is missing'],
    [{ status: 'withdrawn' }, 'finding F1: scenario is missing'],
    [{ status: 'disposition_unchanged' }, 'finding F1: scenario is missing'],
    [{ status: 'new', id: null }, 'new finding 1: scenario is missing'],
    [{ id: 'F3' }, 'finding 1: scenario is missing'],
    [{ status: undefined }, 'finding F1: status is missing'],
    [{ scenario: null }, 'finding F1: scenario is invalid'],
    [{ scenario: 123 }, 'finding F1: scenario is invalid'],
    [{ title: undefined }, 'finding F1: title is missing'],
  ]) {
    const result = checkScenarioReport([{ ...first, ...patch }, second]);
    assert.deepEqual(result.reasons, [`json_invalid (${detail})`, 'prior_findings_incomplete']);
    assert.equal(result.findings, undefined);
  }
});

test('invalid report reasons show the first finding rule without quoting report text', () => {
  const finding = { ...scenarioPriors[0], id: null, status: 'new' };
  const secretText = 'Do not include this report text';
  for (const [patch, reason] of [
    [{ status: undefined, scenario: undefined }, 'json_invalid (new finding 2: status is missing)'],
    [{ severity: secretText }, 'json_invalid (new finding 2: severity is invalid)'],
    [{ status: 'resolved', id: secretText }, 'json_invalid (finding 2: id is invalid)'],
  ]) {
    const result = { ...report, findings: [finding, { ...finding, ...patch }] };
    assert.deepEqual(classify(parseSession(fixture({ result }))).reasons, [reason]);
  }
  assert.deepEqual(classify(parseSession(fixture({ text: '```json\nnot JSON\n```' }))).reasons, ['json_invalid']);
});

test('open findings accept omitted or null resolution reasons, but resolved findings require a string', () => {
  const prior = { id: 'F1', severity: 'blocking' };
  const resolved = { ...prior, category: 'correctness', file: 'src/example.mjs', line: 12,
    title: 'guard', scenario: 'missing guard', status: 'resolved', resolution_reason: 'Fixed in src/example.mjs:12.' };
  const check = (findings) => classify(parseSession(fixture({ result: { ...report, findings } })),
    { priorFindings: [prior] });
  for (const resolution_reason of [undefined, null, 'Still reproduces']) {
    const newFinding = { ...resolved, id: null, status: 'new', resolution_reason };
    const stillOpen = { ...resolved, status: 'still_open', resolution_reason };
    for (const [findings, index] of [[[resolved, newFinding], 1], [[stillOpen], 0]]) {
      const result = check(findings);
      assert.deepEqual(result.reasons, [], `${findings[index].status}: ${resolution_reason}`);
      assert.equal(result.evidence.json.findings[index].resolution_reason, resolution_reason ?? '');
    }
  }
  for (const resolution_reason of [undefined, null]) {
    assert.equal(check([{ ...resolved, resolution_reason }]).reasons[0],
      resolution_reason === undefined ? 'json_invalid (finding F1: resolution_reason is missing)'
        : 'json_invalid (finding F1: resolution_reason is invalid)');
  }
  assert.equal(check([{ ...resolved, status: 'still_open', resolution_reason: 42 }]).reasons[0],
    'json_invalid (finding F1: resolution_reason is invalid)');
});
test('directory searches cannot substitute for reading diff and changed source', () => {
  const session = parseSession(fixture());
  session.toolReads = [{ toolName: 'glob', path: '**/*.mjs' }, { toolName: 'read', path: 'review/diff.patch' }];
  assert.ok(classify(session).reasons.includes('no_source_inspection'));
});

test('Opus exact reads and normalized checkout/snapshot paths prove changed-source inspection', () => {
  const session = parseSession(fixture({ fallback: true }));
  for (const prefix of ['', './', '/work/repo/']) {
    session.toolReads = [
      { toolName: 'read', path: `${prefix}review/diff.patch` },
      { toolName: 'grep', path: 'review/head' },
      { toolName: 'read', path: `${prefix}review/head/.github/workflows/deploy-kamal.yml` },
    ];
    assert.equal(classify(session, inspectionFixture(['.github/workflows/deploy-kamal.yml'])).pass, true);
    for (const side of ['review/base/', '']) {
      session.toolReads[2].path = `${prefix}${side}.github/workflows/deploy-kamal.yml:1-40`;
      assert.equal(classify(session, inspectionFixture(['.github/workflows/deploy-kamal.yml'])).pass, true);
    }
  }
});

test('silent max-time expiry requires an explicit runner receipt, not an empty session guess', () => {
  const empty = parseSession('');
  assert.ok(!classify(empty).reasons.includes('max_time'));
  assert.ok(classify(empty, { maxTimeExpired: true }).reasons.includes('max_time'));
});

test('measured auth failures work with stderr-only and persisted assistant errors', () => {
  for (const marker of ['auth-gateway 401: {"error":"unauthorized"}', 'No API key found for openai-codex.']) {
    assert.ok(classify(parseSession(''), { exitCode: 1, stderr: marker }).reasons.includes('auth_failed'));
    const session = parseSession(JSON.stringify({ type: 'message', message: {
      role: 'assistant', stopReason: 'error', content: [], errorMessage: marker, usage: { totalTokens: 0 },
    } }));
    assert.deepEqual(session.errorMessages, [marker]);
    assert.ok(classify(session, { exitCode: 1 }).reasons.includes('auth_failed'));
    assert.ok(!classify({ ...parseSession(fixture()), errorMessages: [marker] }).reasons.includes('auth_failed'));
  }
});

test('open stdin receives the measured startup phase reason', () => {
  const result = classify(parseSession(''), { exitCode: 124,
    stderr: 'Still starting after 10s — phase: readPipedInput' });
  assert.ok(result.reasons.includes('stdin_wait'));
  assert.equal(result.pass, false);
});

test('forced primary/fallback provider errors and live-session deadline are non-pass', () => {
  const markers = ['The socket connection was closed unexpectedly.',
    'getaddrinfo ETIMEOUT chatgpt.com', 'getaddrinfo ETIMEOUT gateway', 'Connection error.'];
  for (const marker of markers) {
    const session = { ...parseSession(fixture()), stopReason: 'aborted', errorMessages: [marker] };
    const result = classify(session, { exitCode: 1, stderr: 'Deadline exceeded\n' });
    assert.ok(result.reasons.includes('provider_error'));
    assert.ok(result.reasons.includes('max_time'));
    assert.equal(result.pass, false);
    assert.equal(classify({ ...parseSession(fixture()), errorMessages: [marker] }).pass, true);
  }
});

test('inspection requires correlated successful completions, not tool starts', () => {
  for (const mode of ['failed', 'missing', 'orphan', 'wrong-tool']) {
    const jsonl = rewriteFixture((entries) => {
      for (let index = entries.length - 1; index >= 0; index--) {
        const message = entries[index].message;
        if (message?.role !== 'toolResult') continue;
        if (mode === 'failed') {
          message.isError = true;
          message.content = [{ type: 'text', text: 'File not found' }];
        } else if (mode === 'missing') entries.splice(index, 1);
        else if (mode === 'orphan') message.toolCallId = `orphan-${index}`;
        else message.toolName = 'glob';
      }
    });
    const session = parseSession(jsonl);
    assert.deepEqual(session.toolReads, []);
    assert.ok(classify(session).reasons.includes('no_source_inspection'), mode);
  }
  assert.equal(parseSession(fixture()).toolReads.length, 2);
});

test('the final report cannot reuse an earlier successful model or usage receipt', () => {
  for (const mode of ['zero-usage', 'missing-usage', 'missing-provider', 'wrong-model', 'unreceipted-opus']) {
    const session = parseSession(rewriteFixture((entries) => {
      const finalIndex = entries.findLastIndex((entry) => entry.message?.role === 'assistant');
      const final = entries[finalIndex].message;
      entries.splice(finalIndex, 0, { type: 'message', message: { ...final,
        content: [{ type: 'text', text: 'Inspecting source.' }] } });
      if (mode === 'zero-usage') final.usage = { totalTokens: 0 };
      else if (mode === 'missing-usage') delete final.usage;
      else if (mode === 'missing-provider') delete final.provider;
      else if (mode === 'wrong-model') { final.provider = 'untrusted'; final.model = 'other'; }
      else { final.provider = 'anthropic'; final.model = 'claude-opus-5-5'; }
    }));
    assert.equal(session.jsonState, 'parsed');
    assert.ok(classify(session).reasons.includes('model_not_allowed'), mode);
    if (['zero-usage', 'missing-usage', 'missing-provider'].includes(mode)) assert.equal(session.servedModel, null);
  }
});

test('every successful assistant turn and non-primary model change must be authorized', () => {
  const intermediate = parseSession(rewriteFixture((entries) => {
    const finalIndex = entries.findLastIndex((entry) => entry.message?.role === 'assistant');
    entries.splice(finalIndex, 0, { type: 'message', message: {
      role: 'assistant', provider: 'untrusted', model: 'other', stopReason: 'toolUse',
      usage: { totalTokens: 3 }, content: [],
    } });
  }));
  assert.equal(intermediate.servedModel, 'openai-codex/gpt-6.2-sol');
  assert.ok(classify(intermediate).reasons.includes('model_not_allowed'));
  for (const change of [{ role: undefined }, { resolvedModelIsFallback: false },
    { model: 'anthropic/other' }]) {
    const session = parseSession(rewriteFixture((entries) => {
      Object.assign(entries.find((entry) => entry.type === 'model_change' && entry.role === 'fallback'), change);
    }, { fallback: true }));
    assert.ok(classify(session).reasons.includes('model_not_allowed'));
  }
  const unused = parseSession(rewriteFixture((entries) => entries.splice(1, 0, {
    type: 'model_change', model: 'anthropic/claude-opus-5-5', resolvedModelIsFallback: false,
  })));
  assert.ok(classify(unused).reasons.includes('model_not_allowed'));
  assert.equal(classify(parseSession(fixture({ fallback: true }))).pass, true);
});

test('closure requires each supplied prior finding exactly once with an explicit status and cited resolution', () => {
  const finding = { id: 'F1', severity: 'blocking', category: 'correctness', file: 'src/example.mjs', line: 12,
    title: 'guard', scenario: 'missing guard', status: 'resolved', resolution_reason: 'Fixed in src/example.mjs:12.' };
  const check = (findings, checked = true) => classify(parseSession(fixture({
    result: { ...report, findings, prior_findings_checked: checked },
  })), { priorFindings: [{ id: 'F1', severity: 'blocking' }], exportedEntries: [...inspectionFixture(['src/example.mjs']).exportedEntries,
    'path', 'apps/worker/src/runners/infra-alert.ts', 'apps/worker/src/lib/infra-review.ts', 'empty-dir', 'empty-dir/',
    'review/base/removed.mjs'] });
  for (const findings of [[], [finding, finding], [{ ...finding, status: 'new' }],
    [{ ...finding, id: 'F2' }], [{ ...finding, resolution_reason: '' }],
    [{ ...finding, resolution_reason: 'Fixed.' }], [{ ...finding, resolution_reason: 'src/example.mjs:0' }],
    [{ ...finding, resolution_reason: 'Fixed at https://example.invalid:12' }]]) {
    assert.ok(check(findings).reasons.includes('prior_findings_incomplete'));
  }
  assert.ok(check([finding], false).reasons.includes('prior_findings_incomplete'));
  assert.equal(check([finding]).pass, true);
  assert.equal(check([{ ...finding, status: 'still_open', resolution_reason: '' }]).pass, true);
  const realReason = 'apps/worker/src/runners/infra-alert.ts:329-349 loads … apps/worker/src/lib/infra-review.ts:432-453 …';
  for (const citation of [realReason, 'path:12', 'path:12-30', 'path:12,40', 'path:12-30,40',
    '`path:12-30`', 'path:12)', 'path:12.', 'path:12,', 'path:12;', 'path:12-30,40-50',
    './src/example.mjs:12', '/work/repo/src/example.mjs:12', 'review/head/src/example.mjs:12',
    'review/base/src/example.mjs:12', 'review/base/removed.mjs:1', '/work/repo/review/base/removed.mjs:1',
    'review/head/path:12', 'review/base/path:12', 'Fixed (path:12).',
    'see (review/head/src/example.mjs:12-30,40); done', '(src/example.mjs:12)',
    'Head assigns it (review/head/src/example.mjs:76-78,103-107); disabled policy returns early (review/base/removed.mjs:1).',
    'path:62-77 now resolves the newest main push Build image run.']) {
    assert.equal(check([{ ...finding, resolution_reason: citation }]).pass, true, citation);
  }
  for (const citation of ['https://x:443', 'line 12', '12', '12:30', 'Fixed in release v1.2:3.',
    '12.5:30', 'example.com:443', 'nonexistent.mjs:12', 'src:12', 'empty-dir:12', 'path:30-12',
    'CLAUDE.md:12', 'removed.mjs:1', 'review/head/nonexistent.mjs:12', 'review/base/nonexistent.mjs:1',
    '(nonexistent.mjs:12)', '((https://x:443))',
    'Lines 62–77 now resolve the newest main push Build image run.', 'path:62–77']) {
    assert.ok(check([{ ...finding, resolution_reason: citation }]).reasons.includes('prior_findings_incomplete'), citation);
  }
  for (const mention of ['`review/original/F1.txt`', '[original file](<review/original/F1.txt>)']) {
    assert.equal(check([{ ...finding, resolution_reason: `Removed ${mention}; see path:12.` }]).pass, true, mention);
    assert.ok(check([{ ...finding, resolution_reason: `Removed ${mention}.` }]).reasons.includes('prior_findings_incomplete'), mention);
  }
  const twoPrior = classify(parseSession(fixture({ result: { ...report, findings: [finding] } })),
    { priorFindings: [{ id: 'F1', severity: 'blocking' }, { id: 'F2', severity: 'blocking' }] });
  assert.ok(twoPrior.reasons.includes('prior_findings_incomplete'));
  assert.deepEqual(check([finding, { ...finding, id: 'F2' }]).reasons,
    ['json_invalid (finding 2: id is not a supplied prior)']);
  assert.deepEqual(classify(parseSession(fixture({ result: { ...report, findings: [finding] } }))).reasons,
    ['json_invalid (finding 1: id is not a supplied prior)']);
});

test('matters#151: a resolution can cite lines read in a head-only export', () => {
  const file = '.omp/skills/fleet/references/manual-publication.md';
  const head = `review/head/${file}`;
  const base = `review/base/${file}`;
  const other = 'review/head/.omp/skills/fleet/references/review-and-publication.md';
  const check = ({ cite = file, lines = '3-6', path = head, rows = [1, 2, 3, 4, 5, 6, 7], raw = false, meta,
    totalLines = 7, preview, extraEntries = [], startLine, fileSize, notes,
    text = 'Use the local review guard only after an accepted session.\nCheck CI.\nObtain Main GO.\nDo not use the guard for exempt PRs.',
    ...args } = {}) => {
    const finding = { id: 'F1', severity: 'blocking', category: 'contract', file, line: 3,
      title: 'Manual publication rejects policy-approved PRs without a local review session',
      scenario: 'Publication routes without a local reviewer still invoke the guard.',
      status: 'resolved', resolution_reason: `The guard is now limited to local sessions at \`${cite}:${lines}\`.` };
    return classify(parseSession(rewriteFixture((entries) => {
      entries.find((entry) => entry.data?.toolCallId === 'read-1').data.args = { path, ...args };
      const { message } = entries.find((entry) => entry.message?.toolCallId === 'read-1');
      message.details = { displayContent: rows && { text, startLine, lineNumbers: rows },
        raw, totalLines, meta, fileSize, notes };
      if (raw || preview) message.content = [{ type: 'text', text: preview ?? text }];
    }, { result: { ...report, findings: [finding] } })), {
      priorFindings: [{ id: 'F1', severity: 'blocking' }],
      inspectionTargets: { [file]: [head], other: [other] },
      exportedEntries: ['review/diff.patch', head, base, other, ...extraEntries],
    });
  };
  assert.deepEqual(check().reasons, []);
  const rawRead = { cite: head, path: `${head}:3-6:raw`, rows: [3, 4, 5, 6], raw: true };
  assert.deepEqual(check(rawRead).reasons, []);
  assert.deepEqual(check({ ...rawRead, text: 'Check CI.\nObtain Main GO.\nUse the guard here.\n' }).reasons, []);
  // Pinned OMP reads the same LF-terminated file with and without a display-only EOF row.
  const source = 'first\nsecond\n\n';
  for (const [suffix, text, rows] of [
    [':raw', source, [1, 2, 3, 4]],
    [':1-:raw', source, [1, 2, 3, 4]],
    [':raw:2-', 'second\n\n', [2, 3, 4]],
    [':2..:raw', 'second\n\n', [2, 3, 4]],
    [':-2:raw', 'second\n', [2, 3]],
    [':raw:-2', 'second\n', [2, 3]],
    [':2-3:raw', 'second\n', [2, 3]],
  ]) {
    const read = { cite: head, path: `${head}${suffix}`, raw: true, text, rows, totalLines: 3 };
    assert.deepEqual(check({ ...read, lines: '3' }).reasons, [], `${suffix}: last real blank line`);
    assert.deepEqual(check({ ...read, lines: '4' }).reasons, ['prior_findings_incomplete'], `${suffix}: past EOF`);
  }
  // OMP 18.22.2 reports startLine but no display rows for an isolated blank line.
  const blankRead = { cite: head, raw: true, text: '', rows: [], totalLines: 3, startLine: 3, fileSize: 14 };
  for (const suffix of [':raw:-1', ':3-3:raw']) {
    const read = { ...blankRead, path: `${head}${suffix}` };
    assert.deepEqual(check({ ...read, lines: '3' }).reasons, [], suffix);
    for (const lines of ['2', '4', '2-3']) {
      assert.deepEqual(check({ ...read, lines }).reasons, ['prior_findings_incomplete'], `${suffix}: ${lines}`);
    }
  }
  assert.deepEqual(check({ ...blankRead, path: `${head}:2-2:raw`, startLine: 2, totalLines: 4, lines: '2' }).reasons, []);
  for (const read of [
    { ...blankRead, path: `${head}:raw:4-4`, rows: null, totalLines: undefined, notes: ['Line 4 is beyond end of file'], lines: '4' },
    { ...blankRead, path: `${head}:raw:-1`, fileSize: 0, startLine: 1, totalLines: 1, lines: '1' },
    { ...blankRead, path: `${head}:3-3:raw`, preview: '[Superseded by a newer read of this file]' },
    { ...blankRead, path: `${head}:3-3:raw`, extraEntries: [`${head}:3-3`] },
    { ...blankRead, path: `${head}:raw:-1`, extraEntries: [`${head}:raw:-1`] },
    { ...blankRead, path: `${head}:2-3:raw` },
    { ...blankRead, path: `${head}:3,3:raw` },
  ]) assert.ok(check({ lines: '3', ...read }).reasons.includes('prior_findings_incomplete'), JSON.stringify(read));
  const literal = `${head}:2-`;
  const literalRead = { path: `${literal}:raw`, raw: true, text: source, rows: [1, 2, 3, 4],
    totalLines: 3, extraEntries: [literal], lines: '3' };
  assert.deepEqual(check({ ...literalRead, cite: literal }).reasons, []);
  assert.ok(check({ ...literalRead, cite: head }).reasons.includes('prior_findings_incomplete'));
  for (const input of [{ rows: [] }, { rows: [1, 2, 3, null, null, 6, 7] }, { rows: [1, 2, 3, 4, 5] },
    { path: other }, { path: base }, { rev: 'HEAD' }, { cite: head, path: other },
    { ...rawRead, preview: 'A preview of the source.\n\n[File not scanned to EOF]' },
    { meta: { truncation: { direction: 'middle', truncatedBy: 'middle', artifactId: 'fixture-spill' } },
      preview: '1:Title\n2:\n…\n7:Next section' },
    { meta: { limits: { columnTruncated: { maxColumn: 768, lines: { first: 4, last: 4 } } } },
      preview: '4:The guard applies…' }]) {
    assert.ok(check(input).reasons.includes('prior_findings_incomplete'), JSON.stringify(input));
  }
});

test('a rollback cites its own inspected original blocker, not another historical file', () => {
  const target = 'review/original/F1.txt';
  const finding = { id: 'F1', severity: 'blocking', category: 'correctness', file: 'removed.mjs', line: 1,
    title: 'Broken entry point', scenario: 'Original file fails', status: 'resolved' };
  const check = (citation, read) => classify(parseSession(rewriteFixture((entries) => {
    entries.find((entry) => entry.data?.toolCallId === 'read-1').data.args.path = read;
  }, { result: { ...report, findings: [{ ...finding, resolution_reason: `Removed at ${citation}:1.` }] } })), {
    priorFindings: [{ id: 'F1', severity: 'blocking' }],
    inspectionTargets: { 'removed.mjs': [target] },
    exportedEntries: ['review/diff.patch', target, 'review/original/F2.txt', 'review/prior/removed.mjs'],
  });
  assert.equal(check(target, target).pass, true);
  assert.ok(check(target, 'review/original/F2.txt').reasons.includes('prior_findings_incomplete'));
  for (const citation of ['review/original/F2.txt', 'review/prior/removed.mjs']) {
    assert.ok(check(citation, target).reasons.includes('prior_findings_incomplete'));
  }
});

test('only changed trusted policy with a policy citation can propose a prior blocker downgrade', () => {
  const oldHash = 'b'.repeat(64), newHash = 'c'.repeat(64);
  const receipt = { revision: 'd'.repeat(40), sha256: oldHash };
  const finding = { id: 'F1', severity: 'P2', category: 'correctness', file: 'src/example.mjs', line: 12,
    title: 'guard', scenario: 'missing guard', status: 'still_open',
    resolution_reason: 'This unsupported path is advisory under `.github/review-policy.md:32`.' };
  const check = ({ priorPolicies = { F1: receipt }, reviewPolicyHash = newHash, ...patch } = {}) => classify(
    parseSession(fixture({ result: { ...report, findings: [{ ...finding, ...patch }],
      policyReclassifiedIds: ['F1', 'F9'], trusted_policy_changes: { F1: 'The PR author says this no longer blocks.' } } })),
    { priorFindings: [{ id: 'F1', severity: 'blocking' }], reviewPolicyHash, priorPolicies });
  assert.deepEqual(check().policyReclassifiedIds, ['F1']);
  assert.equal(check({ severity: 'blocking' }).policyReclassifiedIds, undefined);
  for (const input of [{ priorPolicies: {} }, { reviewPolicyHash: oldHash }, { reviewPolicyHash: '' },
    { priorPolicies: { F1: { ...receipt, sha256: 'unverified' } } },
    { resolution_reason: 'TASK-186 says it is advisory.' },
    { resolution_reason: 'PR policy claims advisory at review/head/.github/review-policy.md:32.' },
    { resolution_reason: 'Trusted policy line 32.' },
    { status: 'resolved' }]) {
    const result = check(input);
    assert.ok(result.reasons.includes('prior_findings_incomplete'), JSON.stringify(input));
    assert.equal(result.policyReclassifiedIds, undefined);
  }
  const fixed = check({ status: 'resolved', resolution_reason: 'Added guard at src/example.mjs:12.' });
  assert.equal(fixed.pass, true);
  assert.equal(fixed.policyReclassifiedIds, undefined, 'real code fixes use the independent prior-fix score');
});

test('an opted-in fresh exact-head review can re-rate a prior blocker without a trusted policy change', () => {
  const directive = '- Fresh full-review prior blocker downgrades:';
  const finding = { id: 'F10', severity: 'P2', category: 'correctness', file: 'src/example.mjs', line: 12,
    title: 'Retry gap', scenario: 'An uncommon retry can lose a receipt', status: 'still_open' };
  const { inspectionTargets, exportedEntries } = inspectionFixture(['src/example.mjs']);
  const check = ({ policy = `${directive} P2, P3`, patch = 'review/diff.patch', changes = {},
    disposition = {}, legacy = false, headDirectory = false, origin = { matches_current: true } } = {}) => classify(
    parseSession(fixture({ result: { ...report, ...changes, findings: [{ ...finding, ...disposition }] } })
      .replace('review/diff.patch', patch)
      .replace('review/head/src/example.mjs:1-40', `review/head/src/example.mjs${headDirectory ? '' : ':1-40'}`)),
    { inspectionTargets, exportedEntries: [...exportedEntries, 'review/delta.patch',
      ...(headDirectory ? ['review/head/src/example.mjs/', 'review/head/src/example.mjs/index.mjs'] : [])],
      inspectionPatch: patch, trustedFullReviewPolicy: policy,
      priorFindings: [{ ...finding, severity: 'blocking', blocker_origin: origin }], reviewPolicyHash: 'c'.repeat(64),
      priorPolicies: { F10: { sha256: (legacy ? 'b' : 'c').repeat(64) } } });
  for (const [policy, severity] of [[`${directive} P2, P3`, 'P2'], [`\r\n \r\n${directive} P2\r\n# Policy`, 'P2'],
    [`${directive} P3`, 'P3']]) {
    const result = check({ policy, disposition: { severity, line: 42 } });
    assert.equal(result.pass, true);
    assert.deepEqual(result.policyReclassifiedIds, ['F10']);
    assert.deepEqual(result.freshPolicyReclassifiedIds, ['F10']);
  }
  for (const input of [{ policy: '' }, { policy: `${directive} P3` }, { policy: `${directive} P2, P1` },
    { policy: `# Policy\n${directive} P2` }, { policy: `<pre>\n${directive} P2\n</pre>` },
    { policy: `\`\`\`markdown\n${directive} P2\n\`\`\`` }, { policy: `<!--\n${directive} P2\n-->` },
    { disposition: { file: 'src/neighbor.mjs' } }, { disposition: { category: 'test' } },
    { disposition: { title: 'Another retry' } }, { disposition: { scenario: 'An unrelated call needs merging' } },
    { headDirectory: true }, { origin: null },
    { patch: 'review/delta.patch' }, { changes: { reviewed_sha: 'f'.repeat(40) } },
    { changes: { inputs_sufficient: false } }, { changes: { prior_findings_checked: false } }]) {
    const result = check(input);
    assert.equal(result.pass, false, JSON.stringify(input));
    assert.equal(result.freshPolicyReclassifiedIds, undefined);
  }
  const resolution_reason = 'Advisory under .github/review-policy.md:2.';
  for (const legacy of [check({ legacy: true, disposition: { resolution_reason } }),
    check({ patch: 'review/delta.patch', legacy: true, disposition: { resolution_reason } }),
    check({ disposition: { scenario: 'An unrelated call needs merging', resolution_reason }, legacy: true })]) {
    assert.equal(legacy.pass, true);
    assert.deepEqual(legacy.policyReclassifiedIds, ['F10']);
    assert.equal(legacy.freshPolicyReclassifiedIds, undefined);
  }
  const fixed = check({ disposition: { status: 'resolved', resolution_reason: 'Fixed in src/example.mjs:12.' } });
  assert.equal(fixed.pass, true);
  assert.equal(fixed.policyReclassifiedIds, undefined);
});

test('simplicity requires a replacement and introduction flag; open existing code is P3 only', () => {
  const finding = { id: null, severity: 'blocking', category: 'simplicity', file: 'src/example.mjs', line: 1,
    title: 'Custom fence', scenario: 'New lease duplicates the existing transaction', status: 'new',
    resolution_reason: '', stock_replacement: 'one DB transaction', introduced_by_pr: true };
  const check = (value) => classify(parseSession(fixture({ result: { ...report, findings: [value] } })));
  assert.equal(check(finding).pass, true);
  assert.equal(check({ ...finding, severity: 'P3', introduced_by_pr: false }).pass, true);
  for (const [patch, detail] of [
    [{ category: undefined }, 'category is missing'], [{ category: 'other' }, 'category is invalid'],
    [{ stock_replacement: '' }, 'stock_replacement is invalid'], [{ stock_replacement: '   ' }, 'stock_replacement is invalid'],
    [{ introduced_by_pr: undefined }, 'introduced_by_pr is missing'], [{ introduced_by_pr: false }, 'introduced_by_pr is invalid'],
    [{ introduced_by_pr: false, severity: 'P2' }, 'introduced_by_pr is invalid'],
  ]) {
    assert.deepEqual(check({ ...finding, ...patch }).reasons, [`json_invalid (new finding 1: ${detail})`]);
  }
});

test('Email Sherpa #819 F10/F11: complexity alone stays advisory; proved Home breakage can block', () => {
  const file = 'src/server/pipeline/owner-read.ts';
  const base = { id: null, status: 'new', severity: 'P2', category: 'simplicity', file,
    confidence: 'high', introduced_by_pr: true };
  const savepoint = { ...base, line: 1095, title: 'Use Drizzle nested transactions for optional-read savepoints',
    scenario: 'An optional query timeout rolls back the manual savepoint; a rollback error would leave the outer transaction unrecovered.',
    stock_replacement: 'Use the existing nested transaction API.',
    counterargument_checked: 'The outer transaction rejects on connection termination. The claim does not establish a reachable cleanup failure that nesting avoids.' };
  const overload = { ...base, line: 1815, title: 'Remove the test-only second implementation of Home snapshot revisions',
    scenario: 'The parity test exercises an alternate overload while Home uses withOwnerHomeSnapshot.',
    stock_replacement: 'Exercise withOwnerHomeSnapshot from the parity test.',
    counterargument_checked: 'Production does not pass includeRevision. The duplicated path does not change the result Home serves.' };
  const check = (findings, calibrateSimplicity) => {
    const session = parseSession(fixture({ result: { ...report, findings } }));
    session.toolReads.push({ toolName: 'read', path: `review/head/${file}` });
    return classify(session, { ...inspectionFixture([file]), calibrateSimplicity });
  };
  const severities = (result) => result.findings.map(({ severity }) => severity);
  assert.deepEqual(severities(check([savepoint, overload], true)), ['P2', 'P2']);
  const coreFailure = { ...savepoint, severity: 'blocking',
    scenario: 'An ordinary optional statement timeout leaves the outer transaction aborted because the new helper never rolls back; Home then cannot load its required reads.',
    counterargument_checked: 'Catching the timeout in the page does not clear PostgreSQL’s aborted state.',
    blocking_impact: 'broken_core_acceptance' };
  assert.deepEqual(severities(check([coreFailure, overload], true)), ['blocking', 'P2']);
  assert.deepEqual(check([{ ...coreFailure, blocking_impact: undefined }], true).reasons,
    ['json_invalid (new finding 1: blocking_impact is missing)']);
  assert.deepEqual(check([{ ...coreFailure, blocking_impact: 'maintenance_cost' }], true).reasons,
    ['json_invalid (new finding 1: blocking_impact is invalid)']);
  assert.deepEqual(severities(check([{ ...coreFailure, blocking_impact: undefined }], false)), ['blocking'],
    'old prompt attempts retain their contract');
});

test('a delta P0 cannot disappear when the simplicity impact is explicitly rated none', () => {
  const finding = { id: null, status: 'new', severity: 'blocking', category: 'simplicity', file: 'untouched.mjs',
    line: 42, title: 'The secondary write deletes the only copy', scenario: 'Normal cleanup deletes the live record.',
    stock_replacement: 'Use the existing transactional retention path.', introduced_by_pr: true,
    confidence: 'high', counterargument_checked: 'The backup excludes this record.', p0_scope_exception: 'data-loss' };
  const check = (blocking_impact) => {
    const session = parseSession(fixture({ result: { ...report, findings: [{ ...finding, blocking_impact }] } }));
    session.toolReads.push({ toolName: 'read', path: 'review/delta.patch' });
    return classify(session, { inspectionPatch: 'review/delta.patch', calibrateSimplicity: true,
      exportedEntries: ['review/delta.patch', 'review/head/src/example.mjs'] });
  };
  assert.deepEqual(check('none').reasons, ['json_invalid (new finding 1: blocking_impact is invalid)']);
  assert.deepEqual(check('data_loss_or_corruption').findings.map(({ severity }) => severity), ['blocking']);
});

test('a baseline disposition requires an existing blocker, both scoped reads, and a trusted policy citation', () => {
  const finding = { id: 'F1', severity: 'blocking', category: 'simplicity', file: 'src/example.mjs', line: 12,
    title: 'Unused wrapper', scenario: 'The wrapper is unchanged baseline code outside the reviewed diff.',
    status: 'resolved', resolution_reason: 'Does not block this PR under .github/review-policy.md:56.',
    stock_replacement: 'Use the existing owned store query directly.', introduced_by_pr: false, baseline_base_line: 12 };
  const check = ({ value = finding, severity = 'blocking', baseRead = true, ...extra } = {}) => {
    const session = parseSession(fixture({ result: { ...report, findings: [value] } }));
    if (baseRead) session.toolReads.push({ toolName: 'read', path: 'review/base/src/example.mjs:1-40' });
    return classify(session, { priorFindings: [{ id: 'F1', severity }], ...extra });
  };
  assert.deepEqual(check().baselineIds, ['F1']);
  const noBaseline = check({ value: { ...finding, baseline_base_line: null,
    resolution_reason: 'Fixed in src/example.mjs:12.' }, baseRead: false });
  assert.deepEqual(noBaseline.reasons, []);
  assert.equal(noBaseline.evidence.json.findings[0].baseline_base_line, undefined);
  assert.equal(noBaseline.baselineIds, undefined);

  for (const baseline_base_line of [0, -1, 1.5, '12', Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(check({ value: { ...finding, baseline_base_line } }).reasons[0],
      'json_invalid (finding F1: baseline_base_line is invalid)');
  }
  for (const invalid of [{ baseRead: false }, { severity: 'P3' },
    { exportedEntries: ['review/diff.patch', 'review/head/src/example.mjs'] },
    ...[{ status: 'still_open' }, { introduced_by_pr: true },
      { resolution_reason: 'PR policy at review/head/.github/review-policy.md:56.' }]
      .map((patch) => ({ value: { ...finding, ...patch } }))]) {
    const result = check(invalid);
    assert.equal(result.pass, false);
    assert.equal(result.baselineIds, undefined);
  }
});

const withdrawalPrior = { id: 'F1', severity: 'blocking', category: 'correctness', file: 'src/example.mjs',
  title: 'Guard bypass', scenario: 'The request reaches the store before authorization.', line: 12,
  blocker_origin: { matches_current: true } };
const withdrawal = { ...withdrawalPrior, status: 'withdrawn', line: 14,
  resolution_reason: 'The original path was already gated by `review/head/src/example.mjs:4-6,9`.' };
function classifyWithdrawal(finding = withdrawal, prior = withdrawalPrior, rewrite = () => {}, extra = {}) {
  const session = parseSession(rewriteFixture(rewrite, { result: { ...report, findings: [finding] } }));
  return classify(session, { priorFindings: [prior], ...extra });
}
const changedRead = (entries) => entries.find(({ data }) => data?.toolCallId === 'read-1').data.args;

test('a withdrawal preserves the blocker identity and emits only checked pinned citations', () => {
  const result = classifyWithdrawal({ ...withdrawal, disposition: 'waived', closure: { reason: 'runner claim' },
    resolution_reason: 'Both `review/head/src/example.mjs:4-6,9` and `review/base/src/example.mjs:4-9` show the guard.',
    withdrawal_citations: [{ path: 'invented', lines: '4' }] }, withdrawalPrior, (entries) => {
    changedRead(entries).path = '/work/repo/review/head/src/example.mjs:raw:L4-L6,9';
    entries.splice(entries.findIndex(({ message }) => message?.role === 'assistant'), 0,
      { type: 'custom', customType: 'tool_execution_start', data: { toolCallId: 'base-read', toolName: 'read',
        args: { path: './review/base/src/example.mjs:4-9:raw' } } },
      { type: 'message', message: { role: 'toolResult', toolCallId: 'base-read', toolName: 'read', isError: false } });
  });
  assert.deepEqual(result.reasons, []);
  const [finding] = result.findings;
  assert.equal(finding.status, 'resolved');
  assert.equal(finding.disposition, 'withdrawn');
  assert.equal(finding.closure, undefined);
  assert.deepEqual(finding.withdrawal_citations,
    [{ path: 'review/head/src/example.mjs', lines: '4-6,9' }, { path: 'review/base/src/example.mjs', lines: '4-9' }]);
  assert.equal(result.baselineIds, undefined);
  assert.equal(result.policyReclassifiedIds, undefined);
});

test('a withdrawal cannot restate the alleged defect or stand in for a baseline or policy proposal', () => {
  for (const override of [{ id: 'F2' }, { severity: 'P2' }, { file: 'other.mjs' }, { category: 'contract' },
    { title: 'Different title' }, { scenario: 'Different trigger' }, { baseline_base_line: 12 },
    { resolution_reason: withdrawal.resolution_reason + ' Reclassified under .github/review-policy.md:4.' }]) {
    const result = classifyWithdrawal({ ...withdrawal, ...override });
    assert.equal(result.pass, false, JSON.stringify(override));
    assert.equal(result.findings, undefined);
  }
  for (const override of [{ severity: 'P2' }, { status: 'resolved' }, { blocker_origin: { matches_current: false } },
    { blocker_origin: undefined }]) {
    assert.equal(classifyWithdrawal(withdrawal, { ...withdrawalPrior, ...override }).pass, false, JSON.stringify(override));
  }
});

test('all withdrawal citations must be explicitly pinned and covered by successful reads', () => {
  const citation = 'review/head/src/example.mjs:4-6,9';
  for (const reason of ['No source supplied.', 'Guarded by src/example.mjs:4-6.', 'Guarded by ./review/head/src/example.mjs:4-6.',
    'Guarded by review/head/src/example.mjs:6-4.', 'Guarded by review/head/src/example.mjs:1-41.',
    'Guarded by review/base/src/example.mjs:4-6.', `${citation} and review/prior/src/example.mjs:4-6`,
    `${citation} and src/example.mjs:4-6`, `${citation} and review/head/src/example.mjs:12-`,
    `${citation} and review/head/src/not-exported.mjs:4`]) {
    assert.ok(classifyWithdrawal({ ...withdrawal, resolution_reason: reason }).reasons.includes('prior_findings_incomplete'), reason);
  }
  for (const selector of ['', ':raw', ':4-6', ':1-8', ':img']) {
    assert.ok(classifyWithdrawal(withdrawal, withdrawalPrior, (entries) => {
      changedRead(entries).path = `review/head/src/example.mjs${selector}`;
    }).reasons.includes('prior_findings_incomplete'), selector);
  }
  for (const mode of ['rev', 'failed']) {
    assert.ok(classifyWithdrawal(withdrawal, withdrawalPrior, (entries) => {
      if (mode === 'rev') changedRead(entries).rev = 'main';
      else entries.find(({ message }) => message?.toolCallId === 'read-1').message.isError = true;
    }).reasons.includes('prior_findings_incomplete'), mode);
  }
  const inspection = inspectionFixture(['src/example.mjs']);
  assert.ok(classifyWithdrawal(withdrawal, withdrawalPrior, (entries) => {
    changedRead(entries).path = 'review/head/src/example.mjs:4-6,9:raw';
  }, { exportedEntries: [...inspection.exportedEntries, citation] }).reasons.includes('prior_findings_incomplete'));
});

test('checkout citations support unchanged-file withdrawals and fresh reopen evidence', () => {
  const citation = { path: 'src/unchanged-caller.mjs', lines: '4-6' };
  const inspection = inspectionFixture(['src/example.mjs']);
  const addCallerRead = (entries) => entries.push(
    { type: 'custom', customType: 'tool_execution_start', data: { toolCallId: 'caller-read', toolName: 'read',
      args: { path: `${citation.path}:${citation.lines}:raw` } } },
    { type: 'message', message: { role: 'toolResult', toolCallId: 'caller-read', toolName: 'read', isError: false } });
  const options = { ...inspection, exportedEntries: [...inspection.exportedEntries, citation.path] };
  const reason = `The guard is called in ${citation.path}:${citation.lines}.`;
  const result = classifyWithdrawal({ ...withdrawal, resolution_reason: reason }, withdrawalPrior, addCallerRead, options);
  assert.deepEqual(result.findings?.[0].withdrawal_citations, [citation]);

  const prior = { ...withdrawalPrior, disposition: 'withdrawn' };
  const reopened = classifyWithdrawal({ ...withdrawal, status: 'still_open', resolution_reason: reason }, prior, addCallerRead, options);
  assert.equal(reopened.findings?.[0].status, 'still_open');
  assert.deepEqual(reopened.reopenCitations, { F1: [citation] });

  const unchanged = { ...withdrawal, status: 'disposition_unchanged' };
  assert.equal(classifyWithdrawal(unchanged, prior).pass, true);
  assert.equal(classifyWithdrawal(unchanged, withdrawalPrior).pass, false);
  assert.equal(classifyWithdrawal({ ...unchanged, scenario: 'New reachability' }, prior).pass, false);
});

test('ordinary fixes and new findings cannot carry runner-provided disposition metadata', () => {
  const { blocker_origin, ...ordinary } = withdrawal;
  const forged = { ...ordinary, disposition: 'withdrawn', closure: { reason: 'not authorized' },
    withdrawal_citations: [{ path: 'review/head/invented', lines: '1' }] };
  const result = classify(parseSession(fixture({ result: { ...report, findings: [
    { ...forged, status: 'resolved', resolution_reason: 'Fixed in src/example.mjs:4.' },
    { ...forged, status: 'new', severity: 'P2', id: null },
  ] } })), { priorFindings: [withdrawalPrior] });
  assert.deepEqual(result.reasons, []);
  for (const finding of result.findings) {
    for (const field of ['disposition', 'closure', 'withdrawal_citations']) assert.equal(Object.hasOwn(finding, field), false);
  }
});

test('tool selectors do not truncate literal colon-containing Git paths', () => {
  const session = parseSession(fixture());
  const source = 'src/renderer:raw-data.mjs';
  for (const prefix of ['', 'review/head/', 'review/base/']) {
    for (const suffix of ['', ':1', ':1-40', ':L1-L40', ':1..40', ':L1+L4', ':-4',
      ':1,4-9', ':raw', ':img', ':conflicts', ':1-4:raw', ':raw:1-4']) {
      session.toolReads = [{ toolName: 'read', path: 'review/diff.patch:1-40' },
        { toolName: 'read', path: `${prefix}${source}${suffix}` }];
      assert.equal(classify(session, inspectionFixture([source])).pass, true, `${prefix}${suffix}`);
    }
  }
  for (const [path, changedPath] of [['src/renderer', source], [source, 'src/renderer'],
    ['src/renderer:raw-data', 'src/renderer'], ['src/renderer:1+0', 'src/renderer'],
    ['src/renderer:4-1', 'src/renderer']]) {
    session.toolReads = [{ toolName: 'read', path: 'review/diff.patch' }, { toolName: 'read', path }];
    assert.ok(classify(session, inspectionFixture([changedPath])).reasons.includes('no_source_inspection'));
  }
  session.toolReads[1].path = 'review/head/src/renderer:raw:1-4';
  assert.equal(classify(session, inspectionFixture(['src/renderer:raw'])).pass, true);
});

test('a successful diff cannot compensate for a failed source read, or vice versa', () => {
  for (const toolCallId of ['read-0', 'read-1']) {
    const session = parseSession(rewriteFixture((entries) => {
      entries.find((entry) => entry.message?.role === 'toolResult'
        && entry.message.toolCallId === toolCallId).message.isError = true;
    }));
    assert.equal(session.toolReads.length, 1);
    assert.ok(classify(session).reasons.includes('no_source_inspection'));
  }
});

test('unchanged literal selector-looking files cannot prove changed-source inspection', () => {
  const session = parseSession(fixture());
  const inspection = inspectionFixture(['src/example.mjs']);
  for (const literal of ['src/example.mjs:raw', 'review/head/src/example.mjs:1-40']) {
    session.toolReads = [{ toolName: 'read', path: 'review/diff.patch' }, { toolName: 'read', path: literal }];
    assert.equal(classify(session, inspection).pass, true);
    assert.ok(classify(session, { ...inspection, exportedEntries: [...inspection.exportedEntries, literal] })
      .reasons.includes('no_source_inspection'));
  }
  assert.ok(classify(parseSession(fixture()), { inspectionTargets: {}, exportedEntries: [] })
    .reasons.includes('no_source_inspection'));
});
