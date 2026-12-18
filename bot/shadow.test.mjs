import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// The executable reads its deployment identity once, at module load.
process.env.REVIEW_BOT_MODE = 'shadow';
delete process.env.BUILDER_BOT_LOGIN;
delete process.env.BUILDER_BOT_USER_ID;
delete process.env.REVIEW_APPROVERS;
const { Publisher } = await import('./publish.mjs');
const { Store } = await import('./store.mjs');
const { Scheduler } = await import('./scheduler.mjs');
const { createWebhookServer } = await import('./server.mjs');
const { REPOSITORY, REVIEW_APP_ID } = await import('./identity.mjs');
const { scoreVerdict } = await import('./verdict.mjs');

const head = 'a'.repeat(40);
const measurement = ({ output }) => JSON.parse(output.summary.split('\n\nshadow-measurement-v2: ')[1]);
function fixture(t, attempt = 1) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const row = store.enqueue({ pr: 1, head_sha: head, base_ref: 'main', due: 0, reason: 'opened', attempt }, 0);
  const review = { pr: 1, head_sha: head, result: { pass: true }, verdict: { decision: 'block' },
    priorFindingIds: [], findings: [{ id: 'F1', status: 'new', severity: 'blocking' }] };
  return { store, row, review };
}

function schedulerFixture(t, attempt) {
  const { store, row, review } = fixture(t, attempt);
  let now = 1000000;
  const pr = { number: row.pr, state: 'open', draft: false, head: { sha: head, repo: { full_name: REPOSITORY } },
    base: { ref: 'main' } };
  const writes = [];
  const github = { repo: REPOSITORY, appId: REVIEW_APP_ID, paginate: async () => [],
    request: async (method, path, body, guard, options) => {
      if (method === 'GET') return pr;
      await guard();
      options.onDispatch();
      const check = { id: writes.length + 1, ...body, app: { id: REVIEW_APP_ID } };
      writes.push(check);
      if (writes.length === 1) throw new Error('github_timeout');
      return check;
    } };
  const publisher = new Publisher({ github, store, now: () => now });
  const scheduler = new Scheduler({ github, publisher, store, now: () => now, mode: 'shadow',
    mergeLaneEnabled: false, mergeBatchEnabled: false });
  store.update(row.id, { status: 'publishing', result_json: JSON.stringify(review) });
  return { store, row, review, pr, github, writes, publisher, scheduler, advance: (elapsed) => { now += elapsed; } };
}

test('shadow publishing and reconciliation do not escalate on the fourth distinct measured head', async t => {
  const f = schedulerFixture(t);
  for (const letter of ['b', 'c', 'd']) f.store.run(
    "INSERT INTO reviews (pr,head_sha,base_ref,status,result_json) VALUES (1,?,'main','completed',?)",
    letter.repeat(40), JSON.stringify({ result: { pass: true }, verdict: { decision: 'approve' } }));
  f.github.paginate = async path => path.endsWith('/pulls?state=open') ? [f.pr] : [];
  f.github.request = async (method, path, body, guard, options) => {
    if (method === 'GET') return f.pr;
    assert.equal(method, 'POST');
    assert.match(path, /\/check-runs$/u);
    await guard();
    options.onDispatch();
    f.writes.push(body);
    return { id: 170, ...body };
  };
  await f.scheduler.reconcile();
  await f.publisher.completed(f.row, f.review, '', async () => {});
  assert.equal(f.writes.length, 1);
  assert.equal(f.writes[0].conclusion, 'neutral');
  assert.doesNotMatch(f.writes[0].output.summary, /Project Main/u);
  assert.equal(measurement(f.writes[0]).blocking_finding_count, 1);
});

test('closing a PR during shadow check lookup cancels without stalling serialized work', { timeout: 1000 }, async t => {
  const f = schedulerFixture(t);
  f.github.paginate = async () => {
    f.pr.state = 'closed';
    return [];
  };
  const completion = f.scheduler.serialize(() => f.scheduler.publishNow(f.store.review(f.row.id), f.review));
  const next = f.scheduler.serialize(() => f.store.review(f.row.id));
  await assert.rejects(completion, /publication_cancelled/u);
  const cancelled = await next;
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(cancelled.reason, 'closed');
  assert.deepEqual(f.writes, []);
});

test('shadow close/reopen writes only neutral measurements with distinct attempt identities', async t => {
  const f = schedulerFixture(t);
  const publish = () => f.scheduler.publishNow(f.store.review(f.row.id), f.review);
  await assert.rejects(publish(), /queued_check_reconciliation_pending/u);
  f.advance(3600000);
  f.pr.state = 'closed';
  await assert.rejects(publish(), /publication_cancelled/u);
  assert.equal(f.store.review(f.row.id).reason, 'closed');
  f.pr.state = 'open';
  await f.scheduler.reconcileReview(f.pr);
  const retry = f.store.active(f.row.pr);
  f.store.update(retry.id, { status: 'publishing' });
  await f.scheduler.publishNow(f.store.review(retry.id), {
    ...f.review, verdict: { decision: 'approve' }, findings: [],
  });
  const [older, newer] = f.writes;
  assert.equal(older.conclusion, 'neutral');
  assert.equal(newer.conclusion, 'neutral');
  assert.notEqual(newer.external_id, older.external_id);
  assert.deepEqual(measurement(older), { pr: 1, head_sha: head, attempt_nonce: older.external_id,
    verdict: 'block', blocking_finding_count: 1, round_index: 1,
    blocking_findings: [{ id: 'F1', severity: 'blocking', title: 'Other' }], blocking_findings_truncated: false });
  assert.deepEqual(measurement(newer), { pr: 1, head_sha: head, attempt_nonce: newer.external_id,
    verdict: 'approve', blocking_finding_count: 0, round_index: 2,
    blocking_findings: [], blocking_findings_truncated: false });
});

test('expired lookup republishes the already-computed replacement verdict after a lost POST', async t => {
  const f = schedulerFixture(t, 2);
  const publish = () => f.scheduler.publishNow(f.store.review(f.row.id), f.review);
  await assert.rejects(publish(), /queued_check_reconciliation_pending/u);
  f.advance(3600000);
  await publish();
  const completed = f.store.review(f.row.id);
  assert.equal(completed.status, 'completed');
  assert.equal(completed.check_run_id, f.writes[1].id);
  assert.equal(f.writes[0].external_id, f.writes[1].external_id);
  assert.equal(f.writes[1].conclusion, 'neutral');
  assert.deepEqual(measurement(f.writes[1]), measurement(f.writes[0]), 'republishing does not change the measurement');
});

test('unavailable judge is not a measured ambiguous verdict', async t => {
  const f = schedulerFixture(t);
  f.review.verdict = { decision: 'ambiguous', reason: 'verdict_unavailable' };
  const publish = () => f.scheduler.publishNow(f.store.review(f.row.id), f.review);
  await assert.rejects(publish(), /queued_check_reconciliation_pending/u);
  const record = measurement(f.writes[0]);
  assert.equal(record.verdict, 'unavailable');
  assert.equal(record.reason, 'verdict_unavailable');
});

test('shadow distinguishes unscored judge receipts from scored ambiguity', async t => {
  const validAnswers = { blocking_defect: { noul: 0.1 },
    most_severe: { probabilities: { blocking: 0, non_blocking: 0, none: 1 } } };
  const thresholds = { calibratedModel: 'jev-pinned', priorResolvedMin: 0.95 };
  for (const [model, answers, expected] of [
    ['jev-other', validAnswers, 'unavailable'],
    ['jev-pinned', { blocking_defect: validAnswers.blocking_defect }, 'unavailable'],
    ['jev-pinned', validAnswers, 'ambiguous'],
  ]) {
    const f = schedulerFixture(t);
    const verdict = scoreVerdict({ model, answers, thresholds, structuredFindings: [], fixIds: ['F1'] });
    assert.equal(verdict.decision, 'ambiguous');
    await assert.rejects(f.scheduler.publishNow(f.store.review(f.row.id), { ...f.review, verdict, findings: [] }),
      /queued_check_reconciliation_pending/u);
    const record = measurement(f.writes[0]);
    assert.equal(record.verdict, expected);
    assert.equal(record.reason, expected === 'unavailable' ? 'judge_receipt_unscored' : undefined);
  }
});

test('publishes measured blockers only as one final neutral shadow check', async t => {
  const { store, row, review } = fixture(t);
  const [current, omitted, rejected, resolved, advisory] = store.saveFindings(row, [
    { severity: 'blocking', category: 'correctness', title: 'Token in ``const token = `fixture-only` ``\nprivate excerpt' },
    { severity: 'blocking', category: 'contract', title: 'Dropped retry' },
    { severity: 'blocking', category: 'security', title: 'Incorrect access decision' },
    { severity: 'blocking', category: 'correctness', title: 'Fixed retry' },
    { severity: 'P2', category: 'test', title: 'Missing coverage' },
  ].map(finding => ({ ...finding, status: 'new', file: 'private-path.mjs', line: 7, scenario: 'private scenario' })));
  review.findings = [current, { ...rejected, status: 'resolved', category: 'test', title: 'Rejected replacement' },
    { ...resolved, status: 'resolved' }, advisory];
  review.unverifiedResolvedIds = [rejected.id];
  const writes = [];
  const github = { repo: REPOSITORY, paginate: async () => [],
    async request(method, path, body, guard, options) {
      await guard();
      options.onDispatch();
      writes.push({ method, path, body });
      return { id: 20 };
    } };
  const publisher = new Publisher({ github, store });
  await publisher.queued(row);
  await publisher.started(row);
  await publisher.draft(row.pr, head);
  await publisher.terminal(row, 'failure', 'runner_lost');
  assert.deepEqual(writes, []);
  assert.equal(await publisher.completed(row, review, ''), 'failure');
  await publisher.terminal(store.review(row.id), 'cancelled', 'superseded');
  assert.deepEqual(writes.map(({ method, path, body }) => [method, path, body.name, body.head_sha, body.status, body.conclusion]),
    [['POST', `/repos/${REPOSITORY}/check-runs`, 'codex-review-shadow', head, 'completed', 'neutral']]);
  assert.match(writes[0].body.output.summary, /Verdict: block\..*would conclude: failure\./su);
  const record = measurement(writes[0].body);
  assert.deepEqual(record, { pr: 1, head_sha: head, attempt_nonce: writes[0].body.external_id,
    verdict: 'block', blocking_finding_count: 3, round_index: 1,
    blocking_findings: [
      { id: current.id, severity: 'blocking', category: 'correctness', title: 'Correctness defect' },
      { id: rejected.id, severity: 'blocking', category: 'security', title: 'Security defect' },
      { id: omitted.id, severity: 'blocking', category: 'contract', title: 'Contract defect' },
    ],
    blocking_findings_truncated: false });
  assert.doesNotMatch(writes[0].body.output.summary, /fixture-only|Rejected replacement|private (?:excerpt|scenario)|private-path/u);
});

test('shadow budgets serialized UTF-8 bytes and retains the total for truncated findings', async t => {
  const { store, row, review } = fixture(t);
  const writes = [];
  const github = { repo: REPOSITORY, paginate: async () => [], async request(method, path, body, guard, options) {
    await guard();
    options.onDispatch();
    writes.push(body);
    return { id: 20 };
  } };
  review.findings = Array.from({ length: 1000 }, (_, i) => ({
    id: `F${i + 1}`, severity: 'blocking', status: 'new', category: 'data_integrity',
  }));
  await new Publisher({ github, store }).completed(row, review, '');
  assert.equal(writes.length, 1);
  assert.equal(writes[0].conclusion, 'neutral');
  assert.ok(Buffer.byteLength(writes[0].output.summary) <= 65000);
  const record = measurement(writes[0]);
  assert.equal(record.blocking_finding_count, 1000);
  assert.equal(record.blocking_findings_truncated, true);
  assert.ok(record.blocking_findings.length > 0 && record.blocking_findings.length < 1000);
  assert.deepEqual(record.blocking_findings.map(({ id }) => id),
    review.findings.slice(0, record.blocking_findings.length).map(({ id }) => id));
  assert.equal(record.blocking_findings[0].title, 'Data integrity defect');
});

test('lost final POST reply adopts the exact shadow receipt after restart, without reposting', async t => {
  const { store, row, review } = fixture(t);
  let posts = 0, published, visible = false;
  const github = { repo: REPOSITORY,
    async paginate(path) {
      assert.match(path, /check_name=codex-review-shadow&app_id=/u);
      if (!published) return [];
      return [{ ...published, name: 'codex-review', id: 99 }, ...(visible ? [published] : [])];
    },
    async request(method, path, body, guard, options) {
      await guard();
      options.onDispatch();
      posts++;
      published = { ...body, id: 20, app: { id: REVIEW_APP_ID } };
      throw new Error('lost response');
    } };
  await assert.rejects(new Publisher({ store, github }).completed(row, review, ''),
    { code: 'queued_check_reconciliation_pending' });
  visible = true;
  await new Publisher({ store, github }).completed(store.review(row.id), review, '');
  assert.equal(posts, 1);
  assert.equal(store.review(row.id).check_run_id, 20);
});

test('shadow accepts signed PR updates but ignores merge-group and all check rerequests', async t => {
  const { store } = fixture(t);
  const processed = [];
  const server = createWebhookServer({ store, scheduler: { async processDelivery(id) { processed.push(id); } },
    secret: 'fixture-secret', mode: 'shadow' });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const send = async (id, event, payload) => {
    const body = JSON.stringify({ repository: { full_name: REPOSITORY }, ...payload });
    const signature = createHmac('sha256', 'fixture-secret').update(body).digest('hex');
    const response = await fetch(`http://127.0.0.1:${server.address().port}/github`, { method: 'POST', body,
      headers: { 'x-hub-signature-256': `sha256=${signature}`, 'x-github-delivery': id, 'x-github-event': event } });
    return response.json();
  };
  assert.deepEqual(await send('group', 'merge_group', { action: 'checks_requested', merge_group: { head_sha: head } }), { ignored: true });
  for (const [checkId, name] of [[20, 'codex-review'], [21, 'codex-review-shadow'], [22, 'codex-review-shadow']]) {
    const payload = { action: 'rerequested', check_run: { id: checkId, name, head_sha: head,
      external_id: 'review:1:fixture', app: { id: REVIEW_APP_ID } } };
    assert.deepEqual(await send(`check-${checkId}`, 'check_run', payload), { ignored: true });
  }
  assert.deepEqual(store.all('SELECT delivery_id FROM rerequests'), []);
  await send('push', 'pull_request', { action: 'synchronize', pull_request: {
    number: 1, head: { sha: head, repo: { full_name: REPOSITORY } }, base: { ref: 'main' },
  } });
  assert.deepEqual(processed, ['push']);
});

test('shadow executable refuses either merge mechanism before startup', () => {
  for (const flag of ['MERGE_LANE_ENABLED', 'MERGE_BATCH_ENABLED']) {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], { encoding: 'utf8',
      env: { ...process.env, MERGE_LANE_ENABLED: 'false', MERGE_BATCH_ENABLED: 'false', [flag]: 'true' } });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Shadow review requires merge lane and merge batch disabled/u);
  }
});
