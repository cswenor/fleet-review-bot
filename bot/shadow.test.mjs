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

const head = 'a'.repeat(40);
function fixture(t) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const row = store.enqueue({ pr: 1, head_sha: head, base_ref: 'main', due: 0, reason: 'opened' }, 0);
  const review = { pr: 1, head_sha: head, result: { pass: true }, verdict: { decision: 'block' },
    priorFindingIds: [], findings: [{ id: 'F1', status: 'new', severity: 'blocking' }] };
  return { store, row, review };
}

function schedulerFixture(t) {
  const { store, row, review } = fixture(t);
  let now = 1000000;
  const pr = { number: row.pr, state: 'open', draft: false, head: { sha: head, repo: { full_name: REPOSITORY } },
    base: { ref: 'main' } };
  const writes = [];
  const github = { repo: REPOSITORY, appId: REVIEW_APP_ID, paginate: async () => [],
    request: async (method, path, body, guard, options) => {
      if (method === 'GET') return pr;
      await guard();
      options.onDispatch();
      writes.push(body);
      throw new Error('github_timeout');
    } };
  const publisher = new Publisher({ github, store, now: () => now });
  const scheduler = new Scheduler({ github, publisher, store, now: () => now, mode: 'shadow',
    mergeLaneEnabled: false, mergeBatchEnabled: false });
  store.update(row.id, { status: 'publishing', result_json: JSON.stringify(review) });
  return { store, row, review, pr, github, writes, scheduler, advance: (elapsed) => { now += elapsed; } };
}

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

test('expired attempt-one shadow POST cannot trigger a new review on the same head', async t => {
  const f = schedulerFixture(t);
  const publish = () => f.scheduler.publishNow(f.store.review(f.row.id), f.review);
  await assert.rejects(publish(), /queued_check_reconciliation_pending/u);
  f.advance(3600000);
  await publish();
  const failed = f.store.review(f.row.id);
  assert.deepEqual([failed.attempt, failed.status, failed.reason], [1, 'failed', 'queued_check_unconfirmed']);
  await f.scheduler.reconcileReview(f.pr);
  assert.equal(f.store.active(f.row.pr), undefined);
  assert.equal(await f.scheduler.enqueue({ pr: f.row.pr, head_sha: head, base_ref: 'main', due: 0,
    reason: 'synchronize' }), null);
  const replay = f.store.recordRerequest('late-shadow-rerequest', head, 0);
  assert.equal(await f.scheduler.queueRerequest(f.store.bindRerequest(replay.id, f.row.pr, { verified: true })), false);
  const newHead = 'b'.repeat(40);
  f.pr.head.sha = newHead;
  await f.scheduler.reconcileReview(f.pr);
  assert.equal(f.store.active(f.row.pr).head_sha, newHead);
  assert.equal(f.writes.length, 1);
});

test('publishes the measured blocker only as one final neutral shadow check', async t => {
  const { store, row, review } = fixture(t);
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

test('signed merge-group delivery is ignored; only the shadow check can request a rerun', async t => {
  const { store } = fixture(t);
  const server = createWebhookServer({ store, scheduler: { processDelivery() {} }, secret: 'fixture-secret', mode: 'shadow' });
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
  for (const [id, name, app] of [['ordinary', 'codex-review', REVIEW_APP_ID], ['other', 'codex-review-shadow', 999],
    ['shadow', 'codex-review-shadow', REVIEW_APP_ID]]) {
    await send(id, 'check_run', { action: 'rerequested', check_run: { id: 20, name, head_sha: head, app: { id: app } } });
  }
  assert.deepEqual(store.all('SELECT delivery_id FROM rerequests').map(row => row.delivery_id), ['shadow']);
});

test('shadow executable refuses either merge mechanism before startup', () => {
  for (const flag of ['MERGE_LANE_ENABLED', 'MERGE_BATCH_ENABLED']) {
    const child = spawnSync(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], { encoding: 'utf8',
      env: { ...process.env, MERGE_LANE_ENABLED: 'false', MERGE_BATCH_ENABLED: 'false', [flag]: 'true' } });
    assert.equal(child.status, 1);
    assert.match(child.stderr, /Shadow review requires merge lane and merge batch disabled/u);
  }
});
