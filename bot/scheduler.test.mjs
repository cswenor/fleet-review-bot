import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, mkdir, writeFile, readdir } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { Scheduler } from './scheduler.mjs';
import { Publisher } from './publish.mjs';
import { Mirror } from './mirror.mjs';
import { prContextDigest } from './evidence.mjs';
import { Approval } from './approval.mjs';
import { ApprovalGate } from './approval-gate.mjs';
import { Shepherd } from './shepherd.mjs';
import { minimalPayload } from './webhook.mjs';
import { readSelectionDrainRequest } from './merge-drain.mjs';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { GitHubApp } from './github-app.mjs';
import { createWebhookServer } from './server.mjs';
import { createRunner } from './runner.mjs';
import { GitHubBudget, GitHubBudgetDeferred } from './github-budget.mjs';
const sha = (letter) => letter.repeat(40);
const builder = { id: 1003, login: 'builder[bot]' };
async function fixture(t, options = {}) {
  const root = await mkdtemp(join(tmpdir(), 'review-scheduler-'));
  await mkdir(join(root, 'work')); await mkdir(join(root, 'sessions'));
  const store = new Store(join(root, 'state.sqlite'));
  t.after(async () => { store.close(); await rm(root, { recursive: true }); });
  const calls = []; let now = 1000000;
  const github = { repo: 'example-org/example-project', appId: 1001, request: async () => ({ state: 'open', draft: false, head: { sha: sha('c'), ref: 'feature', repo: { full_name: 'example-org/example-project' } }, base: { ref: 'main', repo: { full_name: 'example-org/example-project' } } }), paginate: async () => [] };
  const publisher = { queued: async (row) => store.update(row.id, { check_run_id: row.id + 10 }),
    terminal: async (row, conclusion, reason) => calls.push(['check', row.id, conclusion, reason]), started: async () => {} };
  const mirror = { reviewModel: 'openai-codex/gpt-6.2-sol', reviewThinking: 'medium',
    prepare: async () => ({ base_sha: sha('d') }), carry: async () => null };
  const verdict = { evaluate: async (review) => ({
    decision: review.findings?.some((finding) => finding.status !== 'resolved') ? 'block' : 'approve',
    validatedCodeFixIds: review.findings?.filter(({ id, status }) => id && status === 'resolved').map(({ id }) => id) ?? [],
    model: 'jev-1.13.0', request_ids: ['fixture-verdict'],
  }) };
  const fetchImpl = async (url, options) => { calls.push([options.method, url]); return { status: 202, ok: true }; };
  const scheduler = new Scheduler({ store, github, publisher, mirror, verdict, fetchImpl, now: () => now,
    workRoot: join(root, 'work'), sessionsRoot: join(root, 'sessions'), ...options });
  return { root, store, scheduler, calls, github, setNow: (value) => { now = value; } };
}

const fastRun = (id, name, conclusion = 'success', head_sha = sha('c'), status = 'completed') =>
  ({ id, name, status, conclusion, head_sha });

async function fastCiFixture(t, fastCiChecks = ['Fast / lint', 'Fast / test']) {
  const f = await fixture(t, { fastCiChecks, mergeLaneEnabled: false });
  f.scheduler.publisher.queued = async row => f.store.update(row.id, {
    check_run_id: row.id + 10, check_external_id: `review:${row.pr}:fixture-${row.id}`,
  });
  const prs = [
    { number: 1, state: 'open', draft: false, head: { sha: sha('c'), repo: { full_name: f.github.repo } }, base: { ref: 'main' } },
    { number: 2, state: 'open', draft: false, head: { sha: sha('b'), repo: { full_name: f.github.repo } }, base: { ref: 'main' } },
  ];
  const state = { checks: [], reads: [], error: null };
  f.github.request = async (_method, path) => prs[Number(path.split('/').at(-1)) - 1];
  f.github.paginate = async (path, key) => {
    if (path.includes('/pulls?')) return prs;
    if (path.endsWith('/pulls')) return prs.filter(pr => path.endsWith(`/${pr.head.sha}/pulls`));
    const [, head] = /\/commits\/([a-f0-9]{40})\/check-runs\?filter=all$/u.exec(path);
    assert.equal(key, 'check_runs');
    state.reads.push(head);
    if (state.error) throw state.error;
    return state.checks;
  };
  const push = async (number = 1) => {
    const pr = prs[number - 1];
    return f.scheduler.handle({ type: 'enqueue', pr: pr.number, head_sha: pr.head.sha, base_ref: 'main', due: 0, reason: 'synchronize' });
  };
  const webhook = (action, check_run) => ({ repository: { full_name: f.github.repo }, action, check_run });
  return { ...f, state, prs, push, webhook, posts: () => f.calls.filter(([method]) => method === 'POST') };
}

test('signed check completion wakes a red review only after every latest run on its head is green', async t => {
  const f = await fastCiFixture(t);
  const row = await f.push();
  const secret = 'fixture-fast-ci-secret';
  const server = createWebhookServer({ store: f.store, scheduler: f.scheduler, secret });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  let delivery = 0;
  const complete = async run => {
    const body = JSON.stringify(f.webhook('completed', run));
    const response = await fetch(`http://127.0.0.1:${server.address().port}/github`, { method: 'POST', body,
      headers: { 'x-github-event': 'check_run', 'x-github-delivery': `fast-${++delivery}`,
        'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') } });
    assert.equal(response.status, 202);
    await f.scheduler.operations;
  };
  const lintGreen = fastRun(10, 'Fast / lint');
  const lintRed = fastRun(11, 'Fast / lint', 'failure');
  const testWrongHead = fastRun(30, 'Fast / test', 'success', sha('b'));
  f.state.checks = [lintRed, lintGreen, testWrongHead];
  await f.scheduler.executionPump();
  assert.equal(f.store.review(row.id).status, 'queued');
  assert.deepEqual(f.posts(), []);
  await complete(testWrongHead);
  await f.scheduler.executionPump();
  assert.deepEqual(f.state.reads, [row.head_sha], 'wrong head cannot wake the held review');
  const testGreen = fastRun(31, 'Fast / test');
  await complete(testGreen);
  await f.scheduler.executionPump();
  assert.deepEqual(f.posts(), [], 'webhook payload alone cannot prove live success');
  f.state.checks.push(testGreen);
  await complete(testGreen);
  await f.scheduler.executionPump();
  assert.deepEqual(f.posts(), [], 'older green lint does not supersede latest lint failure');
  const lintRerun = fastRun(12, 'Fast / lint');
  f.state.checks.push(lintRerun);
  await complete(lintRerun);
  await f.scheduler.executionPump();
  assert.equal(f.store.review(row.id).status, 'running');
  assert.equal(f.posts().length, 1);
});

test('periodic reconciliation releases a held review after a missed webhook; unrelated work can start meanwhile', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  f.scheduler.concurrency = 1;
  const held = await f.push();
  const other = await f.push(2);
  f.state.checks = [fastRun(20, 'Fast / lint', 'success', sha('b'))];
  await f.scheduler.executionPump();
  assert.equal(f.store.review(held.id).status, 'queued');
  await f.scheduler.executionPump();
  assert.equal(f.store.review(other.id).status, 'running');
  await f.scheduler.cancel(2, 'closed');
  f.state.checks.push(fastRun(21, 'Fast / lint'));
  f.setNow(1300000);
  await f.scheduler.tick();
  assert.equal(f.store.review(held.id).status, 'running');
  assert.equal(f.posts().filter(([, url]) => url.includes(`/runs/${held.id}-`)).length, 1);
});

test('a slower red backlog cannot starve the first probe of an unrelated green head', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  f.scheduler.concurrency = 1;
  const held = await f.push();
  const green = await f.push(2);
  f.state.checks = [fastRun(20, 'Fast / lint', 'success', green.head_sha)];
  await f.scheduler.executionPump();
  assert.equal(f.store.review(held.id).status, 'queued');
  f.setNow(1300000);
  await f.scheduler.executionPump();
  assert.deepEqual(f.state.reads, [held.head_sha, green.head_sha, green.head_sha]);
  assert.equal(f.posts().length, 1);
});

test('a due green retry wins over newly queued work even without a completion webhook', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  f.scheduler.concurrency = 1;
  const held = await f.push();
  await f.scheduler.executionPump();
  f.setNow(1300000);
  const newcomer = await f.push(2);
  f.state.checks = [fastRun(20, 'Fast / lint', 'success', held.head_sha),
    fastRun(21, 'Fast / lint', 'success', newcomer.head_sha)];
  await f.scheduler.executionPump();
  assert.equal(f.store.review(held.id).status, 'running');
  assert.equal(f.store.review(newcomer.id).status, 'queued');
});

test('an original head restored during preparation cannot use a now-moot rerun to bypass red CI', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const [pr] = f.prs;
  const old = await f.push();
  const check = { id: old.check_run_id, app: { id: f.github.appId }, name: 'codex-review', head_sha: old.head_sha };
  f.store.receiveDelivery('moot-during-prepare', 'check_run', minimalPayload(f.webhook('rerequested', check)), f.scheduler.now());
  await f.scheduler.processDelivery('moot-during-prepare');
  const manual = f.store.active(pr.number);
  let progressUpdates = 0;
  f.scheduler.publisher.started = async () => { progressUpdates++; };
  const prepare = f.scheduler.mirror.prepare;
  f.scheduler.mirror.prepare = async (...args) => {
    pr.head.sha = sha('e');
    f.setNow(1300000);
    await f.scheduler.reconcileRerequests();
    await mkdir(join(f.root, 'work', args[0].run_id));
    pr.head.sha = old.head_sha;
    return prepare(...args);
  };
  f.state.checks = [fastRun(10, 'Fast / lint', 'failure')];
  await f.scheduler.executionPump();
  await f.scheduler.executionPump();
  assert.equal(f.store.review(manual.id).status, 'queued');
  assert.deepEqual(f.posts(), []);
  assert.equal(progressUpdates, 0, 'a revoked bypass must not set the queued check in progress');
  assert.deepEqual(await readdir(join(f.root, 'work')), []);
});

for (const tied of [false, true]) {
  test(`completion order cannot hide the most recent failure behind a newer green attempt (timestamps tied: ${tied})`, async t => {
    const f = await fastCiFixture(t, ['Fast / lint']);
    const row = await f.push();
    f.state.checks = [
      { ...fastRun(11, 'Fast / lint'), completed_at: tied ? '2026-07-01T00:02:00Z' : '2026-07-01T00:01:00Z' },
      { ...fastRun(10, 'Fast / lint', 'failure'), completed_at: '2026-07-01T00:02:00Z' },
    ];
    await f.scheduler.executionPump();
    assert.equal(f.store.review(row.id).status, 'queued');
    assert.deepEqual(f.posts(), []);
    f.state.checks.push({ ...fastRun(12, 'Fast / lint'), completed_at: '2026-07-01T00:03:00Z' });
    f.setNow(1061000);
    await f.scheduler.executionPump();
    assert.equal(f.posts().length, 1);
  });
}

for (const during of ['workspace export', 'final PR read']) {
  test(`a newly pending fast check during ${during} holds and discards the unused workspace`, async t => {
    const f = await fastCiFixture(t, ['Fast / lint']);
    const row = await f.push();
    f.state.checks = [fastRun(10, 'Fast / lint')];
    let exported = false;
    const supersede = () => {
      f.state.checks.push(fastRun(11, 'Fast / lint', null, row.head_sha, 'in_progress'));
    };
    const request = f.github.request;
    f.github.request = async (...args) => {
      if (exported && during === 'final PR read') supersede();
      return request(...args);
    };
    f.scheduler.mirror.prepare = async (preparing) => {
      await mkdir(join(f.root, 'work', preparing.run_id));
      exported = true;
      if (during === 'workspace export') supersede();
      return { base_sha: sha('d') };
    };
    await f.scheduler.executionPump();
    assert.deepEqual(f.posts(), []);
    assert.equal(f.store.review(row.id).status, 'queued');
    assert.deepEqual(await readdir(join(f.root, 'work')), []);
  });
}

for (const action of ['created', 'completed']) test(`a configured check ${action} during the final PR read fences dispatch before serialized processing`, async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const row = await f.push();
  f.state.checks = [fastRun(10, 'Fast / lint')];
  const request = f.github.request;
  const release = Promise.withResolvers();
  let busy, processing;
  f.github.request = async (...args) => {
    if (f.state.reads.length === 2) {
      const entered = Promise.withResolvers();
      busy = f.scheduler.serialize(() => { entered.resolve(); return release.promise; });
      await entered.promise;
      const newRun = action === 'created'
        ? fastRun(11, 'Fast / lint', null, row.head_sha, 'queued') : fastRun(11, 'Fast / lint', 'failure');
      f.state.checks.push(newRun);
      f.store.receiveDelivery('check-during-final-pr', 'check_run',
        minimalPayload(f.webhook(action, newRun)), f.scheduler.now());
      processing = f.scheduler.processDelivery('check-during-final-pr');
    }
    return request(...args);
  };
  try {
    await f.scheduler.executionPump();
    assert.equal(f.store.get("SELECT state FROM deliveries WHERE id='check-during-final-pr'").state, 'received');
    assert.equal(f.store.review(row.id).status, 'queued');
    assert.deepEqual(f.posts(), []);
  } finally {
    release.resolve();
    await Promise.all([busy, processing]);
  }
});

test('a head update during the last fast-CI read does not dispatch the superseded review', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const row = await f.push();
  f.state.checks = [fastRun(10, 'Fast / lint')];
  const paginate = f.github.paginate;
  f.github.paginate = async (...args) => {
    const runs = await paginate(...args);
    if (f.state.reads.length === 2) f.prs[0].head.sha = sha('e');
    return runs;
  };
  await f.scheduler.executionPump();
  await f.scheduler.serialize(() => {});
  assert.equal(f.store.review(row.id).status, 'cancelled');
  assert.deepEqual(f.posts(), []);
});

test('a failed progress PATCH cannot lose an already admitted fast-CI review', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const row = await f.push();
  f.state.checks = [fastRun(10, 'Fast / lint')];
  f.scheduler.publisher.started = async () => { throw new Error('progress status unavailable'); };
  await f.scheduler.executionPump();
  assert.equal(f.posts().length, 1);
  assert.equal(f.store.review(row.id).status, 'running');
});

for (const sharedHead of [false, true]) {
  test(`a durable manual rerun supersedes an automatic row that already has its watermark (shared head: ${sharedHead})`, async t => {
    const f = await fastCiFixture(t, ['Fast / lint']);
    if (sharedHead) f.prs[1].head.sha = f.prs[0].head.sha;
    const old = await f.push();
    await f.scheduler.cancel(1, 'closed');
    const check = { id: old.check_run_id, app: { id: f.github.appId }, name: 'codex-review', head_sha: old.head_sha };
    f.store.receiveDelivery('manual-first', 'check_run', minimalPayload(f.webhook('rerequested', check)), f.scheduler.now());
    const automatic = await f.push();
    f.state.checks = [fastRun(10, 'Fast / lint', 'failure')];
    await f.scheduler.processDelivery('manual-first');
    await f.scheduler.executionPump();
    assert.equal(f.store.review(automatic.id).status, 'cancelled');
    assert.equal(f.store.active(1).reason, 'rerequested');
    assert.equal(f.store.active(2), undefined);
    assert.equal(f.posts().length, 1);
  });
}

for (const state of ['ready', 'draft', 'unavailable']) {
  test(`draft conversion keeps the scheduled review only when GitHub confirms ready (${state})`, async t => {
    const f = await fastCiFixture(t);
    const pr = f.prs[0];
    const deliver = (action, draft) => {
      f.store.receiveDelivery(action, 'pull_request',
        minimalPayload({ action, repository: { full_name: f.github.repo }, pull_request: { ...pr, draft } }),
        f.scheduler.now());
      return f.scheduler.processDelivery(action);
    };

    await deliver('ready_for_review', false);
    const row = f.store.active(pr.number);
    pr.draft = state === 'draft';
    if (state === 'unavailable') {
      f.github.request = async () => { throw new Error('PR lookup unavailable'); };
    }
    await deliver('converted_to_draft', true);

    if (state === 'ready') {
      assert.equal(f.store.active(pr.number)?.id, row.id);
      assert.equal(f.store.review(row.id).status, 'queued');
    } else {
      assert.equal(f.store.review(row.id).status, 'cancelled');
      assert.equal(f.store.review(row.id).reason, 'draft');
    }
  });
}

for (const state of ['open', 'closed']) {
  for (const legacy of [false, true]) {
    test(`a draft check rerequest stays bound to its ${state} PR on a shared head (legacy: ${legacy})`, async t => {
      const f = await fastCiFixture(t, ['Fast / lint']);
      const [draft, sibling] = f.prs;
      draft.draft = sibling.draft = true;
      sibling.head.sha = draft.head.sha;
      draft.state = state;
      const check = { id: 700, app: { id: f.github.appId }, name: 'codex-review',
        head_sha: draft.head.sha, external_id: `draft:1:${draft.head.sha}` };
      const request = f.github.request;
      f.github.request = async (method, path, ...args) =>
        path.endsWith('/check-runs/700') ? check : request(method, path, ...args);
      const payload = f.webhook('rerequested', legacy ? { ...check, external_id: undefined } : check);
      f.store.receiveDelivery('draft-rerun', 'check_run', minimalPayload(payload), f.scheduler.now());
      await f.scheduler.processDelivery('draft-rerun');
      await f.scheduler.executionPump();
      assert.equal(f.store.active(2), undefined);
      assert.equal(f.store.active(1)?.reason, state === 'open' ? 'rerequested' : undefined);
      assert.equal(f.posts().length, state === 'open' ? 1 : 0);
    });
  }
}

for (const deliveryPruned of [false, true]) {
  test(`receipt aging never redirects an unresolved draft rerun to a sibling (already pruned: ${deliveryPruned})`, async t => {
    const f = await fastCiFixture(t, ['Fast / lint']);
    const [draft, sibling] = f.prs;
    sibling.head.sha = draft.head.sha;
    draft.state = 'closed';
    const check = { id: 700, app: { id: f.github.appId }, name: 'codex-review',
      head_sha: draft.head.sha, external_id: `draft:1:${draft.head.sha}` };
    f.store.receiveDelivery('old-draft-rerun', 'check_run', minimalPayload(f.webhook('rerequested', check)), f.scheduler.now());
    if (deliveryPruned) f.store.run("DELETE FROM deliveries WHERE id='old-draft-rerun'");
    f.setNow(f.scheduler.now() + 8 * 86400000);
    await f.scheduler.prune();
    await f.scheduler.reconcileRerequests();
    await f.scheduler.executionPump();
    assert.equal(f.store.active(2), undefined);
    assert.deepEqual(f.posts(), []);
    if (deliveryPruned) {
      const fresh = await f.push(2);
      assert.equal(f.scheduler.hasPendingEnqueue(fresh), false);
      const liveCheck = { ...check, id: fresh.check_run_id, external_id: String(fresh.publication_id) };
      f.store.receiveDelivery('bound-fresh-rerun', 'check_run', minimalPayload(f.webhook('rerequested', liveCheck)), f.scheduler.now());
      await f.scheduler.processDelivery('bound-fresh-rerun');
      await f.scheduler.executionPump();
      assert.equal(f.store.active(2).reason, 'rerequested');
      assert.equal(f.scheduler.hasPendingEnqueue(f.store.active(2)), false);
      assert.equal(f.posts().length, 1);
    }
  });
}

test('an unowned GitHub check cannot bind by a reused local publication ID after restore', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  f.prs[1].head.sha = f.prs[0].head.sha;
  f.prs[0].state = 'closed';
  const candidate = f.store.enqueue({ pr: 2, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'synchronize' }, f.scheduler.now());
  const stale = { id: 700, app: { id: f.github.appId }, name: 'codex-review',
    head_sha: candidate.head_sha, external_id: String(candidate.publication_id) };
  f.state.checks = [fastRun(10, 'Fast / lint', 'failure')];
  f.store.receiveDelivery('unowned-check', 'check_run', minimalPayload(f.webhook('rerequested', stale)), f.scheduler.now());
  await f.scheduler.processDelivery('unowned-check');
  await f.scheduler.executionPump();
  assert.equal(f.store.active(2).id, candidate.id);
  assert.deepEqual(f.posts(), []);
});

test('a legacy misbound check cannot bypass CI, block discovery, or reapprove an older result', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const [a, b] = f.prs;
  b.head.sha = a.head.sha;
  const legacy = f.store.enqueue({ pr: b.number, head_sha: b.head.sha, base_ref: 'main', due: 0, reason: 'synchronize' }, 1);
  f.store.update(legacy.id, { status: 'completed', check_run_id: 700 });
  const check = { id: 700, app: { id: f.github.appId }, name: 'codex-review',
    head_sha: a.head.sha, external_id: String(legacy.publication_id) };
  f.store.receiveDelivery('misbound-legacy', 'check_run', minimalPayload(f.webhook('rerequested', check)), f.scheduler.now());
  await f.scheduler.processDelivery('misbound-legacy');
  assert.equal(f.store.active(b.number), undefined);
  assert.equal(f.scheduler.hasPendingEnqueue(f.store.review(legacy.id)), true);
  assert.equal(f.scheduler.hasPendingEnqueue(f.store.update(legacy.id, { fast_ci_admission: 'passed' })), true,
    'parking an unattributed rerun must also fence an older gated verdict');
  assert.equal(f.scheduler.presentationPending(a), false);
  await f.scheduler.reconcileReview(a);
  f.state.checks = [fastRun(10, 'Fast / lint', 'failure')];
  await f.scheduler.executionPump();
  assert.equal(f.store.active(a.number).reason, 'reconcile');
  assert.deepEqual(f.posts(), []);
});

test('a queued legacy rerun with a SHA-only binding cannot escape the CI gate after upgrade', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const [a, b] = f.prs;
  b.head.sha = a.head.sha;
  const source = { id: 700, app: { id: f.github.appId }, name: 'codex-review',
    head_sha: a.head.sha, external_id: '30' };
  f.store.receiveDelivery('legacy-bound', 'check_run', minimalPayload(f.webhook('rerequested', source)), f.scheduler.now());
  f.store.bindRerequest(f.store.get("SELECT id FROM rerequests WHERE delivery_id='legacy-bound'").id, b.number);
  const queued = f.store.enqueue({ pr: b.number, head_sha: b.head.sha, base_ref: 'main', due: 0,
    reason: 'rerequested', allowDraft: true }, f.scheduler.now());
  f.state.checks = [fastRun(10, 'Fast / lint', 'failure')];
  await f.scheduler.executionPump();
  await f.scheduler.processDelivery('legacy-bound');
  await f.scheduler.executionPump();
  assert.equal(f.store.review(queued.id).status, 'queued');
  assert.equal(f.store.active(a.number), undefined);
  assert.deepEqual(f.posts(), []);
  b.draft = true;
  f.state.checks = [fastRun(11, 'Fast / lint')];
  f.setNow(1300000);
  await f.scheduler.executionPump();
  assert.deepEqual(f.posts(), [], 'green CI must not grant an unverified legacy row access to a draft');
});

test('upgrading retires a misbound queued rerun before it can dispatch on a green sibling', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const [a, b] = f.prs;
  b.head.sha = a.head.sha;
  const request = f.store.recordRerequest('before-upgrade', a.head.sha, f.scheduler.now());
  f.store.bindRerequest(request.id, b.number);
  const legacy = f.store.enqueue({ pr: b.number, head_sha: a.head.sha, base_ref: 'main', due: 0,
    reason: 'restart', allowDraft: true }, f.scheduler.now());
  f.store.run('UPDATE rerequests SET moot_at=? WHERE id=?', f.scheduler.now(), request.id);
  f.store.run('ALTER TABLE rerequests DROP COLUMN origin_verified');
  const upgraded = new Store(join(f.root, 'state.sqlite'));
  t.after(() => upgraded.close());
  const scheduler = new Scheduler({ store: upgraded, github: f.github, publisher: f.scheduler.publisher,
    mirror: f.scheduler.mirror, now: f.scheduler.now, mergeLaneEnabled: false,
    fastCiChecks: ['Fast / lint'], fetchImpl: async () => { throw new Error('must not dispatch legacy rerun'); } });
  f.state.checks = [fastRun(10, 'Fast / lint')];
  await scheduler.executionPump();
  assert.equal(upgraded.review(legacy.id).status, 'cancelled');
  assert.deepEqual(f.state.reads, []);
});

test('one authorized command replaces a queued review older than a parked numeric rerun', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const [pr] = f.prs;
  const old = await f.push();
  f.state.checks = [fastRun(10, 'Fast / lint', 'failure')];
  await f.scheduler.executionPump();
  const check = { id: 700, app: { id: f.github.appId }, name: 'codex-review', head_sha: old.head_sha, external_id: '30' };
  f.store.receiveDelivery('queued-then-legacy', 'check_run', minimalPayload(f.webhook('rerequested', check)), f.scheduler.now());
  await f.scheduler.processDelivery('queued-then-legacy');
  await f.scheduler.handle({ type: 'commentRereview', pr: pr.number, commenter: builder, due: 0 });
  const replacement = f.store.active(pr.number);
  assert.notEqual(replacement.id, old.id);
  f.state.checks.push(fastRun(11, 'Fast / lint'));
  await f.scheduler.executionPump();
  assert.equal(f.posts().length, 1);
  const report = verdictReport(f);
  report.verdict = { decision: 'approve', model: 'jev-1.13.0' };
  f.store.publicationIntent(f.store.review(replacement.id), report);
  const completed = f.store.update(replacement.id, { status: 'completed', conclusion: 'success', result_json: JSON.stringify(report) });
  const native = nativeApprovalFixture(f);
  await f.scheduler.approveCompleted(completed, report);
  assert.equal(native.reviews.length, 1);
});

test('upgrade recovery does not restart an unverified legacy native rerun already in flight', async t => {
  const f = await fastCiFixture(t, []);
  const [pr] = f.prs;
  const running = await f.push();
  f.store.update(running.id, { status: 'running', reason: 'rerequested', allow_draft: 1, run_id: 'legacy-run' });
  const report = verdictReport(f);
  f.store.publicationIntent(f.store.review(running.id), report);
  f.scheduler.poll = async () => { assert.fail('unverified legacy publication must not resume'); };
  const terminal = await f.push(2);
  f.store.update(terminal.id, { status: 'failed', reason: 'restart_terminal_pending', allow_draft: 1 });
  await f.scheduler.recover();
  await f.scheduler.executionPump();
  assert.equal(f.store.active(pr.number), undefined);
  assert.equal(f.store.active(2), undefined);
  assert.equal(f.store.review(running.id).status, 'cancelled');
  assert.equal(JSON.parse(f.store.review(running.id).result_json).head_sha, report.head_sha);
  assert.equal(f.calls.filter(([method]) => method === 'DELETE').length, 1);
  assert.deepEqual(f.posts(), []);
});

test('a fresh gated command can approve after an earlier manual request parked awaiting a human', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const [pr] = f.prs;
  const { id } = f.store.recordRerequest('parked-manual', pr.head.sha, f.scheduler.now());
  f.store.bindRerequest(id, pr.number, { verified: true });
  f.store.run('UPDATE rerequests SET parked=1 WHERE id=?', id);
  const command = await f.scheduler.handle({ type: 'enqueue', pr: pr.number, head_sha: pr.head.sha,
    base_ref: 'main', due: 0, reason: 'comment_rereview' });
  f.state.checks = [fastRun(10, 'Fast / lint')];
  await f.scheduler.executionPump();
  const report = verdictReport(f);
  report.verdict = { decision: 'approve', model: 'jev-1.13.0' };
  f.store.publicationIntent(f.store.review(command.id), report);
  const completed = f.store.update(command.id, { status: 'completed', conclusion: 'success', result_json: JSON.stringify(report) });
  const native = nativeApprovalFixture(f);
  await f.scheduler.approveCompleted(completed, report);
  assert.equal(native.reviews.length, 1);
  assert.equal(native.reviews[0].commit_id, pr.head.sha);
});

test('a pending rerun redelivery on a superseded head does not fence the current head approval', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const native = nativeApprovalFixture(f);
  const { row, report } = completedApprovalRow(f);
  const check = { id: 700, app: { id: f.github.appId }, name: 'codex-review', head_sha: sha('b') };
  f.store.receiveDelivery('old-head-redelivery', 'check_run', minimalPayload(f.webhook('rerequested', check)), f.scheduler.now());
  f.store.bindRerequest(f.store.get("SELECT id FROM rerequests WHERE delivery_id='old-head-redelivery'").id,
    row.pr, { verified: true });
  const release = Promise.withResolvers();
  const prior = f.scheduler.serialize(() => release.promise);
  const processing = f.scheduler.processDelivery('old-head-redelivery');
  try { await f.scheduler.approveCompleted(row, report); }
  finally { release.resolve(); await Promise.all([prior, processing]); }
  assert.equal(native.reviews.length, 1);
  assert.equal(native.reviews[0].commit_id, row.head_sha);
});

test('a publisher on a restored database does not adopt the old same-head check for a reused row ID', async t => {
  const f = await fixture(t);
  const restored = new Store(':memory:');
  t.after(() => restored.close());
  const checks = [];
  f.github.paginate = async () => checks;
  f.github.request = async (_method, _path, body) => {
    const check = { id: 700 + checks.length, head_sha: body.head_sha, external_id: body.external_id,
      app: { id: f.github.appId } };
    checks.push(check);
    return check;
  };
  const row = (store, pr) => store.enqueue({ pr, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'synchronize' }, 1);
  const first = await new Publisher({ store: f.store, github: f.github }).queued(row(f.store, 1));
  const second = await new Publisher({ store: restored, github: f.github }).queued(row(restored, 2));
  assert.equal(first.publication_id, second.publication_id);
  assert.deepEqual([first.check_run_id, second.check_run_id], [700, 701]);
  assert.notEqual(checks[0].external_id, checks[1].external_id);
});

test('a completed automatic review cannot consume a native fast-CI bypass during delayed binding', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const old = await f.push();
  await f.scheduler.cancel(1, 'closed');
  const check = { id: old.check_run_id, app: { id: f.github.appId }, name: 'codex-review', head_sha: old.head_sha };
  f.store.receiveDelivery('manual-delayed', 'check_run', minimalPayload(f.webhook('rerequested', check)), f.scheduler.now());
  const request = f.github.request;
  f.github.request = async () => { throw new Error('PR lookup temporarily unavailable'); };
  await assert.rejects(f.scheduler.processDelivery('manual-delayed'), /PR lookup temporarily unavailable/u);
  f.github.request = request;
  const automatic = await f.push();
  f.state.checks = [fastRun(10, 'Fast / lint')];
  await f.scheduler.executionPump();
  const report = verdictReport(f);
  report.verdict = { decision: 'approve', model: 'jev-1.13.0' };
  f.store.publicationIntent(f.store.review(automatic.id), report);
  const completed = f.store.update(automatic.id, { status: 'completed', conclusion: 'success', result_json: JSON.stringify(report) });
  const native = nativeApprovalFixture(f);
  await assert.rejects(f.scheduler.approveCompleted(completed, report), /publication_cancelled/u);
  assert.deepEqual(native.reviews, []);
  await f.scheduler.processDelivery('manual-delayed');
  await f.scheduler.executionPump();
  assert.equal(f.store.active(1)?.reason, 'rerequested');
  assert.equal(f.posts().length, 2);
});

test('a bound rerun fences only its own PR on a shared head', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  f.prs[1].head.sha = f.prs[0].head.sha;
  const [first, second] = [await f.push(1), await f.push(2)];
  const check = { id: first.check_run_id, app: { id: f.github.appId }, name: 'codex-review', head_sha: first.head_sha };
  f.store.receiveDelivery('known-rerun', 'check_run', minimalPayload(f.webhook('rerequested', check)), f.scheduler.now());
  assert.equal(f.scheduler.hasPendingEnqueue(second), true, 'unknown origin retains a conservative fence');
  await f.scheduler.processDelivery('known-rerun');
  assert.equal(f.scheduler.hasPendingEnqueue(first), true);
  assert.equal(f.scheduler.hasPendingEnqueue(second), false);
});

test('a process restart before fast CI responds does not consume the last attempt', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const row = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, attempt: 2, reason: 'restart' }, f.scheduler.now());
  const blocked = Promise.withResolvers(), release = Promise.withResolvers();
  const paginate = f.github.paginate;
  f.github.paginate = async (path, key) => {
    if (key === 'check_runs') {
      blocked.resolve();
      await release.promise;
      return [];
    }
    return paginate(path, key);
  };
  const interrupted = f.scheduler.start(row);
  await Promise.race([blocked.promise, interrupted.then(() => assert.fail('review did not wait for CI'))]);
  const preparing = f.store.review(row.id);
  await mkdir(join(f.root, 'work', preparing.run_id));
  f.github.paginate = paginate;
  const restarted = new Scheduler({
    store: f.store, github: f.github, publisher: f.scheduler.publisher, mirror: f.scheduler.mirror,
    fastCiChecks: ['Fast / lint'], mergeLaneEnabled: false, workRoot: f.scheduler.workRoot, now: f.scheduler.now,
    fetchImpl: async (url, { method }) => { f.calls.push([method, url]); return { status: 202 }; },
  });
  try { await restarted.recover(); }
  finally { release.resolve(); await interrupted; }
  assert.equal(f.store.review(row.id).status, 'queued');
  assert.equal(f.store.review(row.id).attempt, 2);
  assert.deepEqual(await readdir(join(f.root, 'work')), []);
  assert.deepEqual(f.calls, []);
  f.state.checks = [fastRun(10, 'Fast / lint')];
  f.setNow(1061000);
  await restarted.executionPump();
  assert.equal(f.posts().length, 1);
  assert.equal(f.store.active(1).id, row.id);
});

test('a fast check delivery cannot jump a GitHub budget deadline, but a manual rerequest bypasses red CI', async t => {
  const f = await fastCiFixture(t, ['Fast / lint']);
  const row = await f.push();
  const failed = fastRun(10, 'Fast / lint', 'failure');
  f.state.error = new GitHubBudgetDeferred('review', 1120000, 'fixture');
  await f.scheduler.executionPump();
  const deliver = async (id, action, check) => {
    f.store.receiveDelivery(id, 'check_run', minimalPayload(f.webhook(action, check)), f.scheduler.now());
    await f.scheduler.processDelivery(id);
  };
  f.setNow(1060000);
  f.state.error = null;
  f.state.checks = [failed];
  await deliver('completed', 'completed', failed);
  await f.scheduler.executionPump();
  assert.deepEqual(f.state.reads, [row.head_sha], 'budget retry still fences GitHub reads');
  f.setNow(1120000);
  await f.scheduler.executionPump();
  assert.equal(f.store.review(row.id).status, 'queued');
  assert.deepEqual(f.posts(), []);
  const reads = f.state.reads.length;
  await deliver('manual', 'rerequested', { id: row.check_run_id, app: { id: f.github.appId }, name: 'codex-review', head_sha: row.head_sha });
  await f.scheduler.executionPump();
  assert.equal(f.store.review(row.id).status, 'cancelled');
  assert.equal(f.store.active(1).reason, 'rerequested');
  assert.equal(f.posts().length, 1);
  assert.equal(f.state.reads.length, reads);
});

test('an instance without configured checks never reads fast CI before starting', async t => {
  const f = await fastCiFixture(t, []);
  await f.push();
  await f.scheduler.executionPump();
  assert.equal(f.posts().length, 1);
  assert.deepEqual(f.state.reads, []);
});


test('reconcile metrics retain PR phases across real nested reads and mutations', async (t) => {
  const f = await fixture(t);
  const logs = [], requests = [];
  const prs = [1, 2].map((number) => ({
    number, state: 'open', draft: false, mergeable: true, labels: [{ name: 'needs-update' }],
    head: { sha: sha(number === 1 ? 'a' : 'b'), ref: `feature-${number}`, repo: { full_name: f.github.repo } },
    base: { ref: 'main', sha: sha('d') }, user: { login: 'author', type: 'User' },
  }));
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (input, options) => {
      const url = new URL(input), path = url.pathname.replace(`/repos/${f.github.repo}`, '');
      requests.push([options.method, path]);
      let body;
      if (path === '/pulls') body = prs;
      else if (/^\/pulls\/[12]$/u.test(path)) body = prs[Number(path.split('/').at(-1)) - 1];
      else if (path.startsWith('/compare/')) body = { behind_by: 0, base_commit: { sha: sha('d') } };
      else if (/^\/issues\/[12]\/labels\/needs-update$/u.test(path)) return new Response(null, { status: 204 });
      else if (/^\/pulls\/[12]\/reviews$/u.test(path)) body = [];
      else if (/^\/commits\/[ab]+\/check-runs$/u.test(path)) body = { check_runs: [] };
      else if (/^\/commits\/[ab]+\/check-suites$/u.test(path)) body = { check_suites: [] };
      else if (path === '/check-runs') body = { id: 100 + requests.length };
      else if (/^\/issues\/[12]\/comments$/u.test(path)) body = options.method === 'POST' ? { id: 200 + requests.length } : [];
      else throw new Error(`Unexpected metrics fixture request: ${options.method} ${path}`);
      return Response.json(body);
    } });
  github.cachedToken = { token: 'fixture-token', expiresAt: Date.now() + 3600000 };
  f.scheduler.github = github;
  f.scheduler.publisher = new Publisher({ github, store: f.store });
  f.scheduler.shepherd = new Shepherd({ github, store: f.store });
  f.scheduler.log = (row) => logs.push(row);
  await f.scheduler.reconcile();
  const phases = logs.filter((row) => row.event === 'reconcile_request_phase');
  const summary = logs.find((row) => row.event === 'reconcile_request_summary');
  assert.equal(f.scheduler.lastReconcileCounts.failed, 0);
  assert.equal(summary.complete, true);
  assert.equal(summary.attempts, requests.length);
  assert.equal(summary.inflight, 0);
  assert.equal(new Set(phases.map((row) => row.cycleId)).size, 1);
  assert.ok(phases.every((row) => row.cycleId === summary.cycleId && row.appId === github.appId));
  assert.equal(phases.find((row) => row.phase === 'openPRs').pr, null);
  for (const pr of prs) {
    const rows = phases.filter((row) => row.pr === pr.number);
    assert.ok(rows.some((row) => row.phase === 'inspect' && row.method === 'GET' && row.attempts > 0));
    assert.ok(rows.some((row) => row.phase === 'inspect' && row.method === 'DELETE' && row.statusCounts['204'] === 1));
    assert.ok(rows.some((row) => row.phase === 'review' && row.method === 'POST' && row.attempts === 1));
    assert.ok(rows.some((row) => row.phase === 'review' && row.method === 'GET' && row.attempts > 1));
    assert.ok(rows.some((row) => row.phase === 'status' && row.method === 'POST' && row.attempts === 1));
    assert.equal(f.store.active(pr.number).status, 'queued');
    assert.equal(f.store.active(pr.number).attempt, 1);
  }
  assert.deepEqual(requests.filter(([method]) => method === 'DELETE').map(([, path]) => path),
    ['/issues/1/labels/needs-update', '/issues/2/labels/needs-update']);
  assert.equal(f.calls.length, 0, 'observing reconciliation does not launch runner work');
});

test('reconcile metrics flush failed discovery without capturing independent poll or start work', async (t) => {
  const f = await fixture(t);
  const logs = [], requests = [];
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let release, background;
  const blocked = new Promise((resolve) => { release = resolve; });
  const queued = f.store.enqueue({ pr: 9, head_sha: sha('c'), base_ref: 'main', due: 2000000, reason: 'synchronize' }, 1000000);
  const running = f.store.enqueue({ pr: 8, head_sha: sha('b'), base_ref: 'main', due: 1000000, reason: 'synchronize' }, 1000000);
  f.store.update(running.id, { status: 'running' });
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (input) => {
      const path = new URL(input).pathname;
      requests.push(path);
      if (path.endsWith('/pulls')) {
        background = [f.scheduler.poll(running), f.scheduler.start(queued)];
        throw new Error('fixture_discovery_failure');
      }
      if (path.endsWith('/pulls/8')) {
        await blocked;
        return Response.json({});
      }
      if (path.endsWith('/pulls/9')) return Response.json({});
      throw new Error(`Unexpected independent fixture request: ${path}`);
    } });
  github.cachedToken = { token: 'fixture-token', expiresAt: Date.now() + 3600000 };
  f.scheduler.github = github;
  f.scheduler.pollNow = () => github.request('GET', `/repos/${github.repo}/pulls/8`);
  f.scheduler.log = (row) => logs.push(row);
  try {
    await f.scheduler.reconcile();
    const summary = logs.find((row) => row.event === 'reconcile_request_summary');
    assert.equal(summary.complete, true, 'independent poll must not hold the root open');
    assert.equal(summary.attempts, 1);
    assert.equal(summary.logicalCalls, 1);
    assert.equal(summary.inflight, 0);
    assert.equal(f.scheduler.lastReconcileCounts.failed, 1);
    assert.ok(logs.some((row) => row.event === 'reconcile_sweep_failed'));
    assert.equal(f.store.review(queued.id).status, 'queued');
    assert.equal(f.store.review(queued.id).due_at, 2000000);
    assert.equal(f.store.review(queued.id).attempt, 1);
  } finally {
    release();
    await Promise.all(background ?? []);
  }
  assert.equal(requests.length, 3);
  assert.equal(logs.filter((row) => row.event === 'reconcile_request_summary').length, 1);
});

function ciProvider(github) {
  const state = { runs: [], legacyRuns: [] };
  const request = github.request, paginate = github.paginate;
  const app = { id: 15368, slug: 'github-actions' };
  github.paginate = async (input, key, guard) => {
    const url = new URL(input, 'https://api.github.com');
    const path = url.pathname.replace(`/repos/${github.repo}/`, '');
    if (path === 'actions/runs' || path === 'actions/workflows/ci.yml/runs') {
      if (state.legacyRuns instanceof Error) throw state.legacyRuns;
      return state.legacyRuns;
    }
    const commit = /^commits\/([a-f0-9]{40})\/check-suites$/u.exec(path);
    if (commit) return state.runs.filter((run) => run.head_sha === commit[1]).map((run) => ({
      id: run.id + 1000, head_sha: run.head_sha, app, repository: { full_name: github.repo },
    }));
    const suite = /^check-suites\/(\d+)\/check-runs$/u.exec(path);
    if (suite) return state.runs.filter((run) => run.id + 1000 === Number(suite[1])).map((run) => ({
      id: run.id + 2000, head_sha: run.head_sha, app, check_suite: { id: run.id + 1000 },
      details_url: `https://github.com/${github.repo}/actions/runs/${run.id}/job/${run.id + 2000}`,
    }));
    return paginate(input, key, guard);
  };
  github.request = async (method, input, body, guard) => {
    const path = new URL(input, 'https://api.github.com').pathname.replace(`/repos/${github.repo}/`, '');
    const run = /^actions\/runs\/(\d+)$/u.exec(path);
    if (run) {
      assert.equal(method, 'GET');
      const value = state.runs.find((candidate) => candidate.id === Number(run[1]));
      if (!value) throw new Error(`Unexpected fixture run: ${run[1]}`);
      return { ...value, check_suite_id: value.id + 1000 };
    }
    return request(method, input, body, guard);
  };
  const run = { id: 42, run_attempt: 2, name: 'CI', event: 'pull_request', head_sha: sha('c'),
    path: '.github/workflows/ci.yml', workflow_id: 7, repository: { full_name: github.repo },
    head_repository: { full_name: github.repo }, status: 'completed', conclusion: 'success',
    html_url: `https://github.com/${github.repo}/actions/runs/42` };
  state.runs.push(run);
  return { state, run };
}

test('scheduler publishes exact-head green CI despite an empty legacy workflow-run index', async (t) => {
  const f = await fixture(t);
  ciProvider(f.github);
  const review = {};
  await f.scheduler.attachCi({ head_sha: sha('c') }, review);
  assert.deepEqual(review.ci, { id: 42, run_attempt: 2, status: 'completed', conclusion: 'success',
    html_url: `https://github.com/${f.github.repo}/actions/runs/42`, completed_at: 0 });
});

test('scheduler exposes newest queued then failed CI instead of older green despite a flaky legacy index', async (t) => {
  const f = await fixture(t);
  const { state, run } = ciProvider(f.github);
  state.legacyRuns = new Error('legacy workflow-runs index unavailable');
  const latest = { ...run, id: 43, status: 'queued', conclusion: null };
  state.runs = [latest, run];
  let ci = await f.scheduler.latestCi(sha('c'));
  assert.equal(ci.id, 43);
  assert.equal(ci.status, 'queued');
  assert.equal(ci.conclusion, null);
  latest.status = 'completed';
  latest.conclusion = 'failure';
  ci = await f.scheduler.latestCi(sha('c'));
  assert.equal(ci.id, 43);
  assert.equal(ci.conclusion, 'failure');
});

test('scheduler CI display admits neither foreign authority nor unrelated workflow names', async (t) => {
  const f = await fixture(t);
  const { state, run } = ciProvider(f.github);
  state.runs = [
    { ...run, id: 900, head_repository: { full_name: 'attacker/repo' } },
    { ...run, id: 901, repository: { full_name: 'attacker/repo' } },
    { ...run, id: 902, event: 'push' },
    { ...run, id: 903, path: '.github/workflows/other.yml' },
    { ...run, id: 904, head_sha: sha('b') },
    { ...run, id: 905, name: 'Other workflow' },
  ];
  assert.equal(await f.scheduler.latestCi(sha('c')), null);
  state.runs.push(run);
  assert.equal((await f.scheduler.latestCi(sha('c'))).id, 42);
});

test('drain ACK waits for both writer retirement and completion publication, and follows the current request', async (t) => {
  const f = await fixture(t);
  f.scheduler.mode = 'off';
  const marker = join(f.root, 'merge-selection-drain.request');
  const first = 'd66bd611-34ce-43c9-bbb6-34c323a9267f';
  const second = '5d5ddc53-f903-45c4-b9d8-db82b02762ce';
  f.scheduler.readMergeDrain = () => readSelectionDrainRequest(marker);
  await writeFile(marker, first);
  const selected = f.store.selectMergeBatch({ id: 'drain-existing', generation: 1, kind: 'single', state: 'selected',
    selected_at: 1000000, updated_at: 1000000, base_sha: sha('a'), head_sha: sha('b'), target_pr: 1,
    members: [{ pr: 1, head_sha: sha('b'), review_id: null, publication_id: null, github_review_id: null,
      pull_request_id: 'PR_1', ci_run_id: null, ci_attempt: null, priority: null, created_at: null }] });
  await f.scheduler.tick();
  assert.equal(f.scheduler.mergeDrain.request_id, first);
  assert.equal(f.scheduler.mergeDrain.acknowledged, false, 'an active writer is not drained');
  f.store.retireMergeBatch(selected.id, 1, 'publishing', 1000000);
  await f.scheduler.tick();
  assert.equal(f.scheduler.mergeDrain.acknowledged, false, 'released main authority still has a publication to finish');
  f.store.updateMergeBatch(selected.id, 1, { state: 'merged' });
  await f.scheduler.tick();
  assert.equal(f.scheduler.mergeDrain.acknowledged, true);
  await writeFile(marker, second);
  await f.scheduler.tick();
  assert.equal(f.scheduler.mergeDrain.request_id, second);
  assert.equal(f.scheduler.mergeDrain.acknowledged, true);
  await rm(marker);
  await f.scheduler.tick();
  assert.equal(f.scheduler.mergeDrain.requested, false);
  assert.equal(f.scheduler.mergeDrain.request_id, null);
  assert.equal(f.scheduler.mergeDrain.acknowledged, false);
});

test('a failed drain read revokes an old ACK without granting new selection or exposing the error', async (t) => {
  const f = await fixture(t);
  f.scheduler.mode = 'off';
  const request_id = 'd66bd611-34ce-43c9-bbb6-34c323a9267f';
  f.scheduler.readMergeDrain = async () => ({ request_id, error: null });
  await f.scheduler.tick();
  assert.equal(f.scheduler.mergeDrain.acknowledged, true);
  f.scheduler.readMergeDrain = async () => { throw new Error('private-read-diagnostic'); };
  await f.scheduler.tick();
  assert.equal(f.scheduler.mergeDrain.requested, true);
  assert.equal(f.scheduler.mergeDrain.request_id, null);
  assert.equal(f.scheduler.mergeDrain.acknowledged, false);
  assert.equal(f.scheduler.mergeDrain.error, 'unavailable');
});
test('three synchronize events collapse into newest debounced head', async (t) => {
  const f = await fixture(t);
  const pr = await f.github.request();
  f.github.request = async () => pr;
  for (const [index, letter] of ['a', 'b', 'c'].entries()) {
    pr.head.sha = sha(letter);
    await f.scheduler.handle({ type: 'enqueue', pr: 1, head_sha: pr.head.sha,
      due: 1060000 + index * 1000, reason: 'synchronize' });
  }
  assert.equal(f.store.counts().queued, 1);
  assert.equal(f.store.active(1).head_sha, sha('c'));
  assert.equal(f.store.active(1).due_at, 1062000);
  f.setNow(1062000); await f.scheduler.tick();
  assert.equal(f.store.counts().running, 1);
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
});

async function queuedReviews(t, entries, concurrency = 4) {
  const f = await fixture(t);
  f.scheduler.concurrency = concurrency;
  f.scheduler.lastReconcileAt = f.scheduler.now();
  const prs = new Map(entries.map(({ pr, priority }) => [pr, {
    number: pr, state: 'open', draft: false,
    labels: priority === undefined ? [] : [{ name: `merge-priority:${priority}` }],
    head: { sha: sha('c'), repo: { full_name: f.github.repo } },
    base: { ref: 'main', repo: { full_name: f.github.repo } },
  }]));
  f.github.paginate = async () => [...prs.values()];
  f.github.request = async (_method, path) => prs.get(Number(path.split('/').at(-1)));
  const started = [];
  f.scheduler.mirror.prepare = async row => { started.push(row.pr); return { base_sha: sha('d') }; };
  for (const { pr, created, due = 0 } of entries) {
    f.store.enqueue({ pr, head_sha: sha('c'), base_ref: 'main', due, reason: 'opened' }, created);
  }
  return { ...f, prs, started };
}

test('ready reviews use priority then queue age and id, respect due time and fill four slots', async t => {
  const f = await queuedReviews(t, [
    { pr: 1, priority: 2, created: 1 },
    { pr: 2, priority: 0, created: 30 },
    { pr: 3, priority: 0, created: 20, due: 100 },
    { pr: 4, priority: 0, created: 20, due: 200 },
    { pr: 5, priority: 1, created: 10 },
    { pr: 6, priority: 0, created: 0, due: 1000001 },
    { pr: 7, created: -10 },
  ]);
  await f.scheduler.tick();
  assert.deepEqual(f.started, [3, 4, 2, 5]);
  assert.deepEqual(f.store.all('SELECT pr,status FROM reviews ORDER BY pr').map(row => [row.pr, row.status]), [
    [1, 'queued'], [2, 'running'], [3, 'running'], [4, 'running'],
    [5, 'running'], [6, 'queued'], [7, 'queued'],
  ]);
});

test('queued review priority follows current labels rather than enqueue-time labels', async t => {
  const f = await queuedReviews(t, [
    { pr: 1, priority: 0, created: 1 },
    { pr: 2, priority: 2, created: 2 },
  ], 1);
  f.prs.get(1).labels = [];
  f.prs.get(2).labels = [{ name: 'merge-priority:0' }];
  await f.scheduler.tick();
  assert.equal(f.store.active(2).status, 'running');
  assert.equal(f.store.active(1).status, 'queued');
});

test('unavailable review priorities leave eligible work queued without a FIFO fallback', async t => {
  const f = await queuedReviews(t, [{ pr: 1, priority: 0, created: 1 }]);
  f.github.paginate = async () => { throw new Error('priority metadata unavailable'); };
  await assert.rejects(f.scheduler.tick(), /priority metadata unavailable/u);
  assert.equal(f.store.active(1).status, 'queued');
  assert.deepEqual(f.started, []);
});

test('initial refill failure does not skip running and publishing recovery', async t => {
  const f = await queuedReviews(t, [1, 2, 3].map(pr => ({ pr, created: pr })));
  const running = f.store.active(2), publishing = f.store.active(3);
  f.store.update(running.id, { status: 'running' });
  f.store.update(publishing.id, { status: 'publishing' });
  f.github.paginate = async () => { throw new Error('priority metadata unavailable'); };
  const logs = [];
  f.scheduler.log = entry => logs.push(entry);
  await f.scheduler.recover();
  assert.deepEqual(logs, [{ event: 'recovery_refill_failed' }]);
  assert.equal(f.store.active(1).status, 'queued');
  assert.equal(f.store.review(running.id).reason, 'restart');
  assert.equal(f.store.active(2).attempt, 2);
  assert.equal(f.store.active(2).status, 'queued');
  assert.equal(f.store.review(publishing.id).reason, 'review_evidence_failed');
  assert.equal(f.store.review(publishing.id).status, 'failed');
  assert.deepEqual(f.started, []);
  assert.equal(f.calls.some(([method]) => method === 'POST'), false);
});

test('initial refill failure does not hide unrelated durable recovery errors', async t => {
  const f = await queuedReviews(t, [1, 2].map(pr => ({ pr, created: pr })));
  f.store.update(f.store.active(2).id, { status: 'running' });
  f.github.paginate = async () => { throw new Error('priority metadata unavailable'); };
  const failure = new Error('terminal recovery unavailable');
  f.scheduler.publisher.terminal = async () => { throw failure; };
  await assert.rejects(f.scheduler.recover({ waitForPublications: false }), error => error === failure);
  assert.equal(f.store.active(1).status, 'queued');
  assert.deepEqual(f.started, []);
});

for (const waitForPublications of [true, false]) {
  test(`recovery propagates malformed durable batch data before priority discovery (wait=${waitForPublications})`, async t => {
    const f = await queuedReviews(t, [{ pr: 1, created: 1 }]);
    f.store.run('INSERT INTO merge_batches(id,generation,record_json) VALUES(?,?,?)', 'malformed-recovery', 1, '{');
    f.store.run('INSERT INTO active_merge_batch(slot,id,generation) VALUES(?,?,?)', 1, 'malformed-recovery', 1);
    let discoveries = 0;
    const logs = [];
    f.github.paginate = async () => { discoveries++; throw new Error('priority metadata unavailable'); };
    f.scheduler.log = entry => logs.push(entry);
    await assert.rejects(f.scheduler.recover({ waitForPublications }), SyntaxError);
    assert.equal(discoveries, 0, 'the failure must originate inside refill before its GitHub await');
    assert.equal(f.store.active(1).status, 'queued');
    assert.deepEqual(f.started, []);
    assert.deepEqual(logs, [], 'durable corruption must not be recorded as retryable discovery failure');
  });
}

test('rate-limited refill discovery is DEFERRED without changing queued work', async t => {
  const f = await queuedReviews(t, [{ pr: 1, created: 1 }]);
  const failure = Object.assign(new Error('private upstream response'), {
    retryAt: 1060000, code: 'github_rate_limited', github: { status: 403, headers: { 'retry-after': '60' } },
  });
  const before = f.store.active(1), logs = [];
  let discoveries = 0;
  f.scheduler.log = row => logs.push(row);
  f.github.paginate = async () => { discoveries++; throw failure; };
  for (let i = 0; i < 6; i++) {
    f.setNow(1000000 + i * 5000);
    await f.scheduler.tick();
  }
  assert.equal(discoveries, 1);
  assert.deepEqual(f.scheduler.refillDiscovery, { state: 'DEFERRED', priority: 'review', retryAt: 1060000 });
  assert.deepEqual(f.store.active(1), before);
  assert.deepEqual(logs, [{ event: 'refill_discovery_deferred', state: 'DEFERRED', priority: 'review', retryAt: 1060000,
    cause: { constructor: 'Error', code: 'github_rate_limited' } }]);
  assert.equal(f.store.active(1).status, 'queued');
  assert.deepEqual(f.started, []);
});

test('exhausted review discovery is latched across both tick entrypoints until the exact accounting wake', async t => {
  const f = await queuedReviews(t, [{ pr: 1, created: 1 }, { pr: 2, created: 2 }]);
  const running = f.store.active(2);
  f.store.update(running.id, { status: 'running', run_id: '2-cccccccccccc-12345678' });
  const queued = f.store.active(1), logs = [];
  const budget = new GitHubBudget({ store: f.store, scope: 'discovery-wake', now: f.scheduler.now,
    limits: { presentation: { charge: 1, wire: 1, floor: 0 },
      review: { charge: 1, wire: 1, floor: 0 }, merge: { charge: 100, wire: 100, floor: 0 } } });
  budget.settle(budget.reserve('review'), { status: 200 });
  const usage = budget.snapshot().total;
  let discoveries = 0, polls = 0, maintenance = 0;
  const paginate = f.github.paginate;
  f.github.paginate = async (...args) => {
    discoveries++;
    const receipt = budget.reserve('review');
    budget.settle(receipt, { status: 200 });
    return paginate(...args);
  };
  f.scheduler.fetch = async (_url, { method }) => {
    if (method === 'GET') polls++;
    return { status: method === 'GET' ? 200 : 202, ok: true, json: async () => ({ state: 'running' }) };
  };
  const cancellationMaintenance = f.scheduler.resumeCancellationTerminals.bind(f.scheduler);
  f.scheduler.resumeCancellationTerminals = async () => { maintenance++; return cancellationMaintenance(); };
  f.scheduler.log = row => logs.push(row);
  for (let i = 0; i < 6; i++) {
    f.setNow(1000000 + i * 5000);
    await f.scheduler.tick();
  }
  assert.equal(discoveries, 1, 'neither execution pump nor maintenance retries local admission each tick');
  assert.equal(polls, 6);
  assert.equal(maintenance, 6);
  assert.deepEqual(f.store.active(1), queued);
  assert.deepEqual(budget.snapshot().total, usage, 'refused discovery does not reset or add accounting');
  assert.equal(f.github.retryAt, undefined, 'no global GitHub backoff is introduced');
  assert.equal(logs.filter(row => row.event === 'refill_discovery_deferred').length, 1);
  const retryAt = f.scheduler.refillDiscovery.retryAt;
  f.setNow(retryAt - 1);
  f.scheduler.lastReconcileAt = f.scheduler.now();
  await f.scheduler.tick();
  assert.equal(discoveries, 1);
  f.setNow(retryAt);
  f.scheduler.lastReconcileAt = f.scheduler.now();
  await f.scheduler.tick();
  assert.equal(discoveries, 2, 'the exact durable-accounting deadline permits discovery');
  assert.equal(f.scheduler.refillDiscovery, null);
  assert.equal(f.store.active(1).status, 'running');
  assert.equal(f.store.active(1).attempt, queued.attempt);
});

test('unexpected discovery failures reject real ticks and diagnostics contain only safe structure', async t => {
  const f = await queuedReviews(t, [{ pr: 1, created: 1 }]), logs = [];
  f.scheduler.log = row => logs.push(row);
  const privateCause = Object.assign(new TypeError('secret body'), { code: 'ECONNRESET', secret_key: 'secret value' });
  const failure = Object.assign(new Error('secret message', { cause: privateCause }), { code: 'secret code' });
  f.github.paginate = async () => { throw failure; };
  await assert.rejects(f.scheduler.tick(), error => {
    f.scheduler.recordTickFailure(error);
    return true;
  });
  assert.deepEqual(logs, [{ event: 'scheduler_tick_failed', stage: 'refill_discovery',
    cause: { constructor: 'PriorityDiscoveryUnavailable', cause: { constructor: 'Error',
      cause: { constructor: 'TypeError', code: 'ECONNRESET' } } } }]);
  assert.equal(f.scheduler.refillDiscovery, null);
  assert.equal(f.store.active(1).status, 'queued');
});

test('each real exit refills independently while verdict publication remains serialized', async t => {
  const f = await queuedReviews(t, [1, 2, 3, 4].map(pr => ({ pr, created: pr })), 2);
  const exited = new Set([1]);
  const firstVerdict = Promise.withResolvers(), releaseVerdict = Promise.withResolvers();
  const started = new Map([3, 4].map(pr => [pr, Promise.withResolvers()]));
  const intent = new Map([1, 2].map(pr => [pr, Promise.withResolvers()]));
  const polls = [], publications = [], approvals = [];
  for (const pr of [1, 2]) {
    const row = f.store.active(pr);
    f.store.update(row.id, { status: 'running', run_id: `${row.id}-cccccccccccc-12345678`, check_run_id: row.id + 10 });
  }
  f.scheduler.mode = 'approve';
  f.scheduler.approval = { run: async row => { assert.ok(publications.includes(row.pr)); approvals.push(row.pr); return null; }, disable: async () => {} };
  f.scheduler.attachCi = async () => {};
  f.scheduler.mirror.result = async () => ({ result: { pass: true }, priorFindingIds: [], findings: [], diff: '' });
  f.scheduler.fetch = async (url, { method }) => {
    const id = Number(url.split('/').at(-1).split('-')[0]);
    const row = f.store.review(id);
    if (method === 'GET') {
      polls.push(row.pr);
      return { ok: true, status: 200, json: async () => ({ state: exited.has(row.pr) ? 'exited' : 'running', exitCode: 0 }) };
    }
    if (method === 'POST') {
      assert.ok(f.store.counts().running <= 2);
      started.get(row.pr)?.resolve();
    }
    if (method === 'DELETE') {
      assert.equal(row.status, 'publishing');
      assert.ok(JSON.parse(row.result_json).publication_id);
      intent.get(row.pr)?.resolve();
    }
    return { ok: true, status: method === 'POST' ? 202 : 200 };
  };
  f.scheduler.verdict.evaluate = async review => {
    if (review.publication_id === f.store.active(1)?.id) {
      firstVerdict.resolve();
      await releaseVerdict.promise;
    }
    return { decision: 'approve' };
  };
  f.scheduler.publisher.completed = async row => { publications.push(row.pr); return 'success'; };
  const firstTick = f.scheduler.tick();
  await Promise.all([firstVerdict.promise, started.get(3).promise]);
  assert.equal(f.store.active(1).status, 'publishing');
  assert.equal(f.store.active(2).status, 'running');
  assert.equal(f.store.counts().running, 2);
  assert.deepEqual(publications, []);
  assert.deepEqual(approvals, []);
  exited.add(2);
  const secondTick = f.scheduler.tick();
  await Promise.all([started.get(4).promise, intent.get(2).promise]);
  assert.equal(f.store.active(2).status, 'publishing');
  assert.equal(f.store.counts().running, 2);
  assert.deepEqual(publications, []);
  assert.deepEqual(approvals, []);
  assert.equal(polls.filter(pr => pr === 1).length, 1, 'blocked publication retains its per-row poll lease');
  assert.ok(f.store.review(f.store.active(2).id).execution_exit_json);
  releaseVerdict.resolve();
  await Promise.all([firstTick, secondTick]);
  assert.deepEqual(publications, [1, 2]);
  assert.equal(f.store.latest(1).status, 'completed');
  assert.equal(f.store.latest(2).status, 'completed');
});

for (const supersede of [false, true]) {
  test(`${supersede ? 'superseding' : 'cancelling'} an exited publishing review fences its blocked verdict`, async t => {
    const f = await fixture(t);
    let row = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
    row = f.store.update(row.id, { status: 'running', run_id: '1-cccccccccccc-12345678', check_run_id: 11 });
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    f.scheduler.attachCi = async () => {};
    f.scheduler.mirror.result = async () => ({ result: { pass: true }, priorFindingIds: [], findings: [], diff: '' });
    f.scheduler.fetch = async () => ({ ok: true, status: 200, json: async () => ({ state: 'exited', exitCode: 0 }) });
    f.scheduler.verdict.evaluate = async () => { entered.resolve(); await release.promise; return { decision: 'approve' }; };
    let publications = 0, approvals = 0;
    f.scheduler.publisher.completed = async () => { publications++; return 'success'; };
    f.scheduler.approval = { disable: async () => {}, run: async () => { approvals++; } };
    f.scheduler.mode = 'approve';
    const polling = f.scheduler.poll(row);
    const rejected = assert.rejects(polling, /publication_cancelled/u);
    await entered.promise;
    assert.equal(f.store.review(row.id).status, 'publishing');
    if (supersede) {
      const pr = await f.github.request();
      pr.head.sha = sha('b');
      f.github.request = async () => pr;
    }
    const operation = f.scheduler.handle(supersede
      ? { type: 'enqueue', pr: 1, head_sha: sha('b'), base_ref: 'main', due: 0, reason: 'synchronize' }
      : { type: 'cancel', pr: 1, reason: 'closed' });
    release.resolve();
    await Promise.all([rejected, operation]);
    assert.equal(f.store.review(row.id).status, 'cancelled');
    assert.equal(publications, 0);
    assert.equal(approvals, 0);
    assert.equal(f.store.active(1)?.head_sha, supersede ? sha('b') : undefined);
  });
}

test('delayed synchronize for an old head does not cancel a publishing live head', async t => {
  const f = await fixture(t);
  const old = await f.scheduler.enqueue({ pr: 1, head_sha: sha('b'), base_ref: 'main', due: 0, reason: 'opened' });
  const row = await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' });
  const running = f.store.update(row.id, { status: 'running', run_id: '1-cccccccccccc-12345678' });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.scheduler.attachCi = async () => {};
  f.scheduler.mirror.result = async () => ({ result: { pass: true }, priorFindingIds: [], findings: [], diff: '' });
  f.scheduler.fetch = async () => ({ ok: true, status: 200, json: async () => ({ state: 'exited', exitCode: 0 }) });
  f.scheduler.verdict.evaluate = async () => {
    entered.resolve();
    await release.promise;
    return { decision: 'approve' };
  };
  const published = [];
  f.scheduler.publisher.completed = async ({ head_sha }) => { published.push(head_sha); return 'success'; };
  const secret = 'fixture-synchronize-secret';
  const server = createWebhookServer({ store: f.store, scheduler: f.scheduler, secret });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));

  const polling = f.scheduler.poll(running);
  await entered.promise;
  try {
    assert.equal(f.store.review(row.id).status, 'publishing');
    const body = JSON.stringify({ action: 'synchronize', repository: { full_name: f.github.repo },
      pull_request: { number: 1, draft: false, base: { ref: 'main' },
        head: { sha: old.head_sha, repo: { full_name: f.github.repo } } } });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/github`, { method: 'POST', body,
      headers: { 'x-github-event': 'pull_request', 'x-github-delivery': 'delayed-synchronize',
        'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') } });
    assert.equal(response.status, 202);
  } finally { release.resolve(); }
  await Promise.all([polling, f.scheduler.operations]);
  assert.deepEqual(published, [row.head_sha]);
  assert.deepEqual(f.store.all('SELECT id FROM reviews WHERE pr=1 ORDER BY id').map(({ id }) => id),
    [old.id, row.id], 'the old head was not queued again');
  assert.equal(f.store.review(row.id).status, 'completed');
  assert.equal(f.store.get('SELECT state FROM deliveries WHERE id=?', 'delayed-synchronize').state, 'processed');
});

test('a push back to the active head during synchronize validation preserves its review', async t => {
  const f = await fixture(t);
  const pr = { ...await f.github.request(), number: 1 };
  const row = await f.scheduler.enqueue({ pr: 1, head_sha: pr.head.sha, base_ref: 'main', due: 0, reason: 'opened' });
  let live = { ...pr, head: { ...pr.head, sha: sha('b') } };
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.github.request = async () => {
    const snapshot = live;
    entered.resolve();
    await release.promise;
    return snapshot;
  };
  const deliver = id => {
    f.store.receiveDelivery(id, 'pull_request', minimalPayload({
      repository: { full_name: f.github.repo }, action: 'synchronize', pull_request: live,
    }), f.scheduler.now());
    return f.scheduler.processDelivery(id);
  };
  const first = deliver('new-head');
  await entered.promise;
  live = pr;
  const second = deliver('return-to-active-head');
  release.resolve();
  await Promise.all([first, second]);

  assert.equal(f.store.active(1)?.id, row.id);
  assert.deepEqual(f.store.all('SELECT head_sha FROM reviews WHERE pr=1').map(({ head_sha }) => head_sha), [row.head_sha]);
});

test('a blocked maintenance queue does not prevent tick execution polling and refill', async t => {
  const f = await queuedReviews(t, [1, 2].map(pr => ({ pr, created: pr })), 1);
  let row = f.store.active(1);
  row = f.store.update(row.id, { status: 'running', run_id: '1-cccccccccccc-12345678', check_run_id: 11 });
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), started = Promise.withResolvers();
  const maintenance = f.scheduler.serialize(async () => { entered.resolve(); await release.promise; });
  await entered.promise;
  f.scheduler.attachCi = async () => {};
  f.scheduler.mirror.result = async () => ({ result: { pass: false }, priorFindingIds: [], findings: [], diff: '' });
  f.scheduler.publisher.completed = async () => 'neutral';
  f.scheduler.fetch = async (_url, { method }) => {
    if (method === 'POST') started.resolve();
    return { ok: true, status: method === 'POST' ? 202 : 200, json: async () => ({ state: 'exited', exitCode: 0 }) };
  };
  const tick = f.scheduler.tick();
  await started.promise;
  assert.equal(f.store.review(row.id).status, 'publishing');
  assert.equal(f.store.counts().running, 1);
  assert.equal(f.store.active(2).status, 'running');
  release.resolve();
  await Promise.all([tick, maintenance]);
  assert.equal(f.store.review(row.id).status, 'completed');
});

test('starting reservations bound capacity without blocking another runner poll or setup', async t => {
  const f = await queuedReviews(t, [1, 2, 3].map(pr => ({ pr, created: pr })), 2);
  const preparing = Promise.withResolvers(), release = Promise.withResolvers(), second = Promise.withResolvers();
  f.scheduler.mirror.prepare = async row => {
    if (row.pr === 1) { preparing.resolve(); await release.promise; }
    return { base_sha: sha('d') };
  };
  let polled = 0;
  f.scheduler.fetch = async (url, { method }) => {
    if (method === 'POST' && url.includes('/2-')) second.resolve();
    if (method === 'GET') polled++;
    return { ok: true, status: method === 'POST' ? 202 : 200, json: async () => ({ state: 'running' }) };
  };
  const firstTick = f.scheduler.tick();
  await Promise.all([preparing.promise, second.promise]);
  await f.scheduler.starting.get(f.store.active(2).id);
  const secondTick = f.scheduler.tick();
  await secondTick;
  assert.equal(polled, 1, 'unfinished setup does not hide the other live runner');
  assert.equal(f.store.counts().running, 2);
  assert.equal(f.store.active(3).status, 'queued');
  assert.equal(f.scheduler.starting.size, 1);
  release.resolve();
  await firstTick;
  assert.equal(f.scheduler.starting.size, 0);
});

for (const canonical of [false, true]) {
  test(`restart resumes ${canonical ? 'canonical intent' : 'durable exit before intent'} without another model`, async t => {
    const f = await fixture(t);
    let row = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
    row = f.store.update(row.id, { status: 'running', run_id: '1-cccccccccccc-12345678', check_run_id: 11 });
    const exit = { state: 'exited', exitCode: 0 };
    row = f.store.executionExited(row, exit);
    const review = { result: { pass: false }, priorFindingIds: [], findings: [], diff: 'durable diff' };
    if (canonical) f.store.publicationIntent(row, review);
    let evidenceReads = 0, publications = 0;
    const recovered = new Scheduler({ store: f.store, github: f.github,
      publisher: { ...f.scheduler.publisher, completed: async () => { publications++; return 'neutral'; } },
      mirror: { result: async (_row, receipt) => { evidenceReads++; assert.deepEqual(receipt, exit); return review; } },
      fetchImpl: async (_url, { method }) => { assert.equal(method, 'DELETE'); return { ok: true, status: 200 }; } });
    recovered.attachCi = async () => {};
    await recovered.recover();
    assert.equal(evidenceReads, canonical ? 0 : 1);
    assert.equal(publications, 1);
    assert.equal(f.store.review(row.id).status, 'completed');
    assert.equal(f.store.all('SELECT id FROM reviews').length, 1);
    assert.equal(f.store.review(row.id).result_json.includes('durable diff'), false, 'completed evidence drops the publication-only diff');
  });
}
test('newer head cancels running reviewer and its check', async (t) => {
  const f = await fixture(t);
  const old = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('a'), due: 0, reason: 'opened' });
  f.store.update(old.id, { status: 'running', run_id: '1-aaaaaaaaaaaa-12345678' });
  await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('b'), due: 1, reason: 'synchronize' });
  assert.equal(f.store.review(old.id).status, 'cancelled');
  assert.ok(f.calls.some(([method, path]) => method === 'DELETE' && path.endsWith(old.id + '-aaaaaaaaaaaa-12345678')));
  assert.ok(f.calls.some(([kind, id, conclusion]) => kind === 'check' && id === old.id && conclusion === 'cancelled'));
});
test('pre-start re-read cancels stale, closed and unapproved draft heads', async (t) => {
  const f = await fixture(t);
  const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('a'), due: 0, reason: 'opened' });
  await f.scheduler.start(row);
  assert.equal(f.store.review(row.id).reason, 'superseded');
  assert.equal(f.calls.some(([method]) => method === 'POST'), false);
  for (const state of ['closed', 'draft']) {
    f.github.request = async () => ({ state: state === 'closed' ? 'closed' : 'open', draft: state === 'draft', head: { sha: sha('a'), repo: { full_name: f.github.repo } }, base: { ref: 'main', repo: { full_name: 'example-org/example-project' } } });
    const next = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('a'), due: 0, reason: 'opened' });
    await f.scheduler.start(next); assert.equal(f.store.review(next.id).reason, state);
  }
});
test('reconcile enqueues a missed non-draft same-repo head', async (t) => {
  const f = await fixture(t);
  f.github.paginate = async (path) => path.includes('/pulls?') ? [{ number: 9, draft: false, head: { sha: sha('a'), ref: 'feature', repo: { full_name: f.github.repo } }, base: { ref: 'main' } }] : [];
  await f.scheduler.reconcile();
  assert.equal(f.store.active(9).reason, 'reconcile');
});
for (const openBlocker of [false, true]) {
  test(`restart recovery retries once and publishes the terminal check (open blocker: ${openBlocker})`, async (t) => {
    const f = await fixture(t);
    const patches = captureTerminalPatches(f);
    if (openBlocker) seedEarlierBlocker(f);
    const first = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'synchronize' });
    f.store.update(first.id, { status: 'running', run_id: '1-cccccccccccc-12345678' });
    await f.scheduler.recover();
    assert.equal(f.store.review(first.id).reason, 'restart');
    const second = f.store.active(1);
    assert.equal(second.attempt, 2);
    f.store.update(second.id, { status: 'running', check_run_id: second.id + 10 });
    await f.scheduler.recover();
    const conclusion = 'failure';
    assert.equal(f.store.active(1), undefined);
    assert.equal(f.store.review(second.id).reason, 'restart');
    assert.equal(f.store.review(second.id).conclusion, conclusion);
    assert.equal(f.store.review(first.id).conclusion, conclusion);
    assert.deepEqual(patches, [
      [first.check_run_id, conclusion, 'restart'],
      [second.id + 10, conclusion, 'restart'],
    ]);
    assert.equal(f.store.get('SELECT COUNT(*) AS count FROM reviews WHERE pr=1 AND head_sha=?', first.head_sha).count, 2);
  });
}
test('off mode ignores enqueue and reconcile', async (t) => {
  const f = await fixture(t); f.scheduler.mode = 'off';
  await f.scheduler.handle({ type: 'enqueue', pr: 1, head_sha: sha('a'), due: 0, reason: 'opened' });
  await f.scheduler.reconcile(); await f.scheduler.tick(); assert.equal(f.store.counts().queued, 0);
});

test('lost runner fails the original check and is re-enqueued only once', async (t) => {
  const f = await fixture(t);
  const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('a'), due: 0, reason: 'opened' });
  const running = f.store.update(row.id, { status: 'running', run_id: '1-aaaaaaaaaaaa-12345678' });
  f.scheduler.fetch = async () => ({ status: 404 });
  await f.scheduler.poll(running);
  await f.scheduler.runnerLossDrain;
  assert.deepEqual([f.store.review(row.id).reason, f.store.review(row.id).conclusion], ['runner_lost', 'failure']);
  assert.equal(f.store.active(1).attempt, 2);
});

test('completed execution re-checks head, persists findings and publishes once after transient check failure', async (t) => {
  const f = await fixture(t);
  const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
  let running = f.store.update(row.id, { status: 'running', run_id: '1-cccccccccccc-12345678' });
  const runnerCalls = [];
  f.scheduler.fetch = async (_url, { method }) => {
    runnerCalls.push(method);
    if (method === 'DELETE') {
      assert.ok(JSON.parse(f.store.review(row.id).result_json).result);
      return { status: 200, ok: true };
    }
    assert.equal(runnerCalls.filter((call) => call === 'GET').length, 1, 'consumed results must not be polled again');
    return { status: 200, ok: true, json: async () => ({ state: 'exited', exitCode: 0 }) };
  };
  f.scheduler.mirror.result = async () => ({ result: { pass: true }, priorFindingIds: [], diff: 'fixture diff',
    findings: [{ id: null, status: 'new', severity: 'P2', file: 'src/file.mjs', line: 1, title: 'bug', scenario: 'broken contract' }] });
  let attempts = 0;
  f.scheduler.publisher.completed = async () => { if (attempts++ === 0) throw new Error('transient'); return 'failure'; };
  await assert.rejects(f.scheduler.poll(running));
  running = f.store.review(row.id);
  await f.scheduler.poll(running);
  assert.equal(f.store.review(row.id).status, 'completed');
  assert.equal(f.store.review(row.id).conclusion, 'failure');
  assert.deepEqual(f.store.findings(1).map((finding) => finding.id), ['F1']);
  assert.deepEqual(runnerCalls, ['GET', 'DELETE']);
});

test('a failed enqueue-time check POST cannot lose durable queued work', async (t) => {
  const f = await fixture(t);
  let creates = 0;
  f.scheduler.publisher.queued = async (row) => {
    if (creates++ === 0) throw new Error('unavailable');
    return f.store.update(row.id, { check_run_id: 99 });
  };
  await assert.rejects(f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' }));
  const row = f.store.active(1);
  assert.equal(row.status, 'queued');
  await f.scheduler.start(row);
  assert.equal(f.store.review(row.id).check_run_id, 99);
  assert.equal(f.store.review(row.id).status, 'running');
});

test('a stale pre-start request cannot cancel the newer queued head', async (t) => {
  const f = await fixture(t);
  const old = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('a'), due: 0, reason: 'opened' });
  f.github.request = async () => {
    await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('b'), due: 0, reason: 'synchronize' });
    return { state: 'open', draft: false, head: { sha: sha('b'), repo: { full_name: f.github.repo } }, base: { ref: 'main', repo: { full_name: 'example-org/example-project' } } };
  };
  await f.scheduler.start(old);
  assert.equal(f.store.active(1).head_sha, sha('b'));
  assert.equal(f.store.active(1).status, 'queued');
});

test('cancel and newer head during CI pagination prevent old publication and finding writes', async (t) => {
  const f = await fixture(t);
  const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
  const running = f.store.update(row.id, { status: 'running', run_id: '1-cccccccccccc-12345678' });
  f.scheduler.fetch = async () => ({ status: 200, ok: true, json: async () => ({ state: 'exited' }) });
  f.scheduler.mirror.result = async () => ({ result: { pass: true }, priorFindingIds: [], diff: '',
    findings: [{ id: null, status: 'new', severity: 'P2', file: 'src/file.mjs', line: 1, title: 'bug', scenario: 'broken' }] });
  let release, entered;
  const waiting = new Promise((done) => { entered = done; });
  f.github.paginate = async () => { entered(); return new Promise((done) => { release = () => done([]); }); };
  let posts = 0; f.scheduler.publisher.completed = async () => { posts++; return 'failure'; };
  const poll = f.scheduler.poll(running);
  await waiting;
  const pr = await f.github.request();
  pr.head.sha = sha('b');
  f.github.request = async () => pr;
  const cancel = f.scheduler.handle({ type: 'cancel', pr: 1, reason: 'superseded' });
  const newer = f.scheduler.handle({ type: 'enqueue', pr: 1, head_sha: sha('b'), due: 0, reason: 'synchronize' });
  release(); await Promise.all([poll, cancel, newer]);
  assert.equal(posts, 0);
  assert.equal(f.store.findings(1).length, 0);
  assert.equal(f.store.review(row.id).status, 'cancelled');
  assert.equal(f.store.active(1).head_sha, sha('b'));
});

test('reconcile ignores skipped and neutral draft placeholders on a ready head', async (t) => {
  for (const conclusion of ['skipped', 'neutral']) {
    const f = await fixture(t);
    f.github.paginate = async (path) => path.includes('/pulls?') ? [{ number: 9, draft: false, head: { sha: sha('a'), ref: 'feature', repo: { full_name: f.github.repo } }, base: { ref: 'main' } }]
      : [{ app: { id: 1001 }, head_sha: sha('a'), conclusion, output: { title: 'codex-review skipped · draft · aaaaaaaaaaaa' } }];
    await f.scheduler.reconcile();
    assert.equal(f.store.active(9).reason, 'reconcile');
  }
});

test('startup and periodic reconciliation retry received deliveries with bounded attempts', async (t) => {
  const f = await fixture(t);
  const payload = { repository: { full_name: f.github.repo }, action: 'completed',
    workflow_run: { name: 'CI', head_sha: sha('a'), head_branch: 'feature', conclusion: 'success' } };
  f.store.receiveDelivery('retry-success', 'workflow_run', payload, 1);
  f.github.paginate = async () => { throw new Error('transient resolution failure'); };
  await f.scheduler.recover();
  assert.equal(f.store.get('SELECT attempts FROM deliveries WHERE id=?', 'retry-success').attempts, 1);
  assert.equal(f.store.get('SELECT state FROM deliveries WHERE id=?', 'retry-success').state, 'received');
  f.setNow(1060001); f.github.paginate = async () => [];
  await f.scheduler.reconcile();
  assert.equal(f.store.get('SELECT state FROM deliveries WHERE id=?', 'retry-success').state, 'processed');
  f.store.receiveDelivery('retry-fail', 'workflow_run', payload, 1);
  f.github.paginate = async () => { throw new Error('persistent failure'); };
  for (const now of [1120001, 1180002, 1240003, 1300004]) {
    f.setNow(now); await f.scheduler.recover();
  }
  assert.equal(f.store.get('SELECT attempts FROM deliveries WHERE id=?', 'retry-fail').attempts, 3);
  assert.equal(f.store.get('SELECT state FROM deliveries WHERE id=?', 'retry-fail').state, 'received');
});

test('failed delivery recovers on a tick within thirty seconds without redelivery or a sweep', async (t) => {
  const f = await fixture(t);
  const payload = { repository: { full_name: f.github.repo }, action: 'completed',
    workflow_run: { name: 'CI', head_sha: sha('a'), head_branch: 'feature', conclusion: 'success' } };
  f.store.receiveDelivery('tick-retry', 'workflow_run', payload, f.scheduler.now());
  f.github.paginate = async () => { throw new Error('transient'); };
  await assert.rejects(f.scheduler.processDelivery('tick-retry'), /transient/);
  f.github.paginate = async () => [];
  f.scheduler.lastReconcileAt = f.scheduler.now();
  f.setNow(1015000);
  await f.scheduler.tick();
  assert.equal(f.store.get('SELECT state FROM deliveries WHERE id=?', 'tick-retry').state, 'processed');
});

test('full sweeps stay at five minutes while bounded lane probes use the configured fast cadence', async (t) => {
  const f = await fixture(t), probes = [];
  let sweeps = 0;
  f.github.paginate = async () => { sweeps++; return []; };
  const candidate = { number: 1, state: 'open', draft: false, base: { ref: 'main' },
    head: { sha: sha('a'), repo: { full_name: f.github.repo } } };
  f.scheduler.mode = 'approve'; f.scheduler.approval = {};
  f.scheduler.shepherd = { inspect: async (number) => {
    probes.push(number); return { pr: { ...candidate, number }, conflicting: false, behindBy: 0 };
  } };
  f.scheduler.laneCandidates = [candidate, { ...candidate, number: 2 }];
  f.scheduler.lastReconcileAt = f.scheduler.lastLaneReconcileAt = f.scheduler.now();
  f.setNow(1059999); await f.scheduler.tick();
  assert.deepEqual(probes, []);
  f.setNow(1060000); await f.scheduler.tick();
  f.setNow(1120000); await f.scheduler.tick();
  assert.deepEqual(probes, [1, 2]);
  assert.equal(sweeps, 0);
  f.setNow(1300000); await f.scheduler.tick();
  assert.equal(sweeps, 1);
  f.store.selectMergeBatch({ id: 'inflight', generation: 1, kind: 'single', state: 'testing',
    selected_at: f.scheduler.now(), updated_at: f.scheduler.now(), target_pr: 1, head_sha: sha('a'),
    members: [{ pr: 1, head_sha: sha('a'), review_id: null, publication_id: null,
      github_review_id: null, ci_run_id: null, ci_attempt: null, pull_request_id: null, priority: null, created_at: null }] });
  f.setNow(1360000); await f.scheduler.tick();
  assert.deepEqual(probes, [1, 2, 1]);
  assert.equal(sweeps, 1);
  f.store.retireMergeBatch('inflight', 1, 'invalidated', f.scheduler.now());
  for (const reconcileIntervalMs of [0, 59999, 300001, 60000.5, NaN]) {
    assert.throws(() => new Scheduler({ store: f.store, reconcileIntervalMs }), /reconcile interval/);
  }
  const configured = new Scheduler({ store: f.store, now: f.scheduler.now, mode: 'approve',
    approval: {}, shepherd: f.scheduler.shepherd, reconcileIntervalMs: 120000 });
  configured.laneCandidates = [candidate];
  configured.lastReconcileAt = configured.lastLaneReconcileAt = configured.now();
  f.setNow(1479999); await configured.tick();
  assert.deepEqual(probes, [1, 2, 1]);
  f.setNow(1480000); await configured.tick();
  assert.deepEqual(probes, [1, 2, 1, 1]);
});

test('only an open eligible exact-head approved PR keeps the fast safety-net sweep awake', async (t) => {
  const f = await fixture(t);
  const pr = { number: 1, state: 'open', draft: false, labels: [], body: '', base: { ref: 'main' },
    head: { sha: sha('c'), repo: { full_name: f.github.repo } } };
  f.github.paginate = async () => [pr];
  const row = f.store.enqueue({ pr: 1, head_sha: pr.head.sha, base_ref: 'main', due: 0, reason: 'opened' }, 1);
  f.store.update(row.id, { status: 'completed' });
  f.store.reserveApproval(row, 'PR_1', 1);
  f.store.updateApproval(row.id, { github_review_id: 10, outcome: 'approved' }, 1);
  await f.scheduler.reconcileNow();
  assert.deepEqual(f.scheduler.laneCandidates.map((pr) => pr.number), [1]);
  pr.head.sha = sha('d');
  await f.scheduler.reconcileNow();
  assert.deepEqual(f.scheduler.laneCandidates, []);
  pr.head.sha = sha('c'); pr.labels = [{ name: 'hold' }];
  await f.scheduler.reconcileNow();
  assert.deepEqual(f.scheduler.laneCandidates, []);
  f.github.paginate = async () => [];
  await f.scheduler.reconcileNow();
  assert.deepEqual(f.scheduler.laneCandidates, []);
});

test('an approval recovered during a sweep immediately enables the fast CI fallback', async (t) => {
  const f = await fixture(t);
  nativeApprovalFixture(f);
  const { row } = completedApprovalRow(f);
  await f.scheduler.reconcile();
  assert.equal(f.store.approvalForReview(row.id).outcome, 'approved');
  assert.deepEqual(f.scheduler.laneCandidates.map((pr) => pr.number), [1]);
});

async function publicationFixture(t) {
  const f = await fixture(t);
  let row = f.store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' }, 1);
  row = f.store.update(row.id, { status: 'running', check_run_id: 10, run_id: '1-cccccccccccc-12345678' });
  const review = { repo: f.github.repo, pr: 1, head_sha: sha('c'), base_sha: sha('d'), policy: {},
    priorFindingIds: [], findings: [{ id: null, severity: 'P2', status: 'new', file: 'src/file.mjs',
      line: 99, title: 'bug', scenario: 'broken' }], suggestions: [], diff: '',
    result: { pass: true, reasons: [], evidence: {} } };
  f.store.publicationIntent(row, review);
  f.scheduler.publisher = new Publisher({ github: f.github, store: f.store });
  return { ...f, row, review };
}

for (const exactCarrier of [false, true]) {
  test(`polling publication ${exactCarrier ? 'uses the exact carrier reserve' : 'cannot borrow an unrelated carrier reserve'}`, async (t) => {
    const f = await publicationFixture(t), requests = [];
    const budget = new GitHubBudget({ store: f.store, scope: 'poll-publication', now: () => 1_000_000,
      limits: { presentation: { charge: 2, wire: 2, floor: 0 },
        review: { charge: 3, wire: 3, floor: 0 }, merge: { charge: 100, wire: 100, floor: 0 } } });
    for (let i = 0; i < 3; i++) budget.settle(budget.reserve('review'), { status: 200 });
    f.store.selectMergeBatch({ id: 'poll-carrier', generation: 1, kind: 'batch', state: 'testing',
      selected_at: 1, updated_at: 1, base_sha: sha('d'), head_sha: sha('c'), tree_sha: sha('e'),
      target_pr: exactCarrier ? 1 : 2, carrier_branch: 'integration/poll', sealed: true,
      manifest_digest: 'a'.repeat(64), members: [3, 4].map(pr => ({ pr, head_sha: sha('a'),
        review_id: null, publication_id: null, github_review_id: null, pull_request_id: null,
        ci_run_id: null, ci_attempt: null, priority: null, created_at: null })) });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, budget,
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      fetchImpl: async (input, options) => {
        const path = new URL(input).pathname;
        requests.push({ method: options.method, path, body: options.body && JSON.parse(options.body) });
        if (options.method === 'GET' && path.endsWith('/pulls/1')) {
          return Response.json({ state: 'open', draft: false, head: { sha: sha('c'),
            repo: { full_name: f.github.repo } }, base: { ref: 'main' } });
        }
        if (options.method === 'GET' && path.endsWith('/reviews')) return Response.json([]);
        if (options.method === 'POST' && path.endsWith('/reviews')) return Response.json({ id: 901 });
        if (options.method === 'PATCH' && path.endsWith('/check-runs/10')) return Response.json({});
        throw new Error(`Unexpected publication request: ${options.method} ${path}`);
      } });
    github.cachedToken = { token: 'fixture-token', expiresAt: Date.now() + 3600000 };
    f.scheduler.github = github;
    f.scheduler.publisher = new Publisher({ github, store: f.store });
    if (!exactCarrier) {
      await assert.rejects(f.scheduler.poll(f.row), { code: 'github_budget_deferred' });
      assert.equal(requests.length, 0, 'ordinary publication cannot spend the merge reserve');
      assert.equal(f.store.review(f.row.id).status, 'publishing');
      return;
    }
    await f.scheduler.poll(f.row);
    assert.equal(f.store.review(f.row.id).status, 'completed');
    assert.equal(f.store.review(f.row.id).conclusion, 'failure', 'real findings still block the carrier');
    assert.ok(requests.some(r => r.method === 'PATCH' && r.body.status === 'completed'
      && r.body.conclusion === 'failure'), 'the final native review check publishes through fresh fences');
  });
}

test('runner loss on a sealed carrier cannot spend its merge reserve on an ordinary due check', async t => {
  const f = await fixture(t);
  const ordinary = f.store.enqueue({ pr: 2, head_sha: sha('a'), base_ref: 'main', due: 0, reason: 'runner_lost', attempt: 2 }, 1);
  f.store.update(ordinary.id, { status: 'failed', conclusion: 'neutral', check_run_id: 90, reason: 'runner_lost_terminal_pending' });
  const carrier = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened', attempt: 2 }, 2);
  f.store.update(carrier.id, { status: 'running', check_run_id: 91, run_id: 'lost' });
  f.store.selectMergeBatch({ id: 'terminal-carrier', generation: 1, kind: 'batch', state: 'testing',
    selected_at: 1, updated_at: 1, base_sha: sha('d'), head_sha: carrier.head_sha, tree_sha: sha('e'),
    target_pr: carrier.pr, carrier_branch: 'integration/terminal', sealed: true, manifest_digest: 'a'.repeat(64),
    members: [3, 4].map(pr => ({ pr, head_sha: sha('a'), review_id: null, publication_id: null,
      github_review_id: null, pull_request_id: null, ci_run_id: null, ci_attempt: null, priority: null, created_at: null })) });
  const budget = new GitHubBudget({ store: f.store, scope: 'terminal-carrier', now: f.scheduler.now,
    limits: { presentation: { charge: 2, wire: 2, floor: 0 },
      review: { charge: 3, wire: 3, floor: 0 }, merge: { charge: 100, wire: 100, floor: 0 } } });
  for (let i = 0; i < 3; i++) budget.settle(budget.reserve('review'), { status: 200 });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const patches = [];
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, budget, now: f.scheduler.now,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method }) => {
      if (method === 'PATCH') patches.push(Number(new URL(url).pathname.split('/').at(-1)));
      return Response.json({});
    } });
  github.cachedToken = { token: 'fixture-token', expiresAt: f.scheduler.now() + 3600000 };
  Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store }),
    fetch: async () => ({ status: 404 }) });
  await f.scheduler.poll(f.store.review(carrier.id));
  await f.scheduler.runnerLossDrain;
  f.scheduler.lastReconcileAt = f.scheduler.now();
  await f.scheduler.tickNow();
  await f.scheduler.runnerLossDrain;
  assert.deepEqual(patches, [91]);
  assert.equal(f.store.review(carrier.id).reason, 'runner_lost');
  assert.equal(f.store.review(ordinary.id).reason, 'runner_lost_terminal_pending');
  assert.ok(f.store.review(ordinary.id).due_at > f.scheduler.now());
});

test('a queued sealed carrier starts through real ticks while ordinary discovery is already deferred', async (t) => {
  const f = await fixture(t), requests = [];
  const carrier = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 1005000, reason: 'opened' }, 1);
  const ordinary = f.store.enqueue({ pr: 2, head_sha: sha('a'), base_ref: 'main', due: 0, reason: 'opened' }, 2);
  const budget = new GitHubBudget({ store: f.store, scope: 'refill-carrier', now: () => 1_000_000,
    limits: { presentation: { charge: 2, wire: 2, floor: 0 },
      review: { charge: 3, wire: 3, floor: 0 }, merge: { charge: 100, wire: 100, floor: 0 } } });
  for (let i = 0; i < 3; i++) budget.settle(budget.reserve('review'), { status: 200 });
  f.store.selectMergeBatch({ id: 'refill-carrier', generation: 1, kind: 'batch', state: 'testing',
    selected_at: 1, updated_at: 1, base_sha: sha('d'), head_sha: sha('c'), tree_sha: sha('e'),
    target_pr: 1, carrier_branch: 'integration/refill', sealed: true, manifest_digest: 'a'.repeat(64),
    members: [3, 4].map(pr => ({ pr, head_sha: sha('a'), review_id: null, publication_id: null,
      github_review_id: null, pull_request_id: null, ci_run_id: null, ci_attempt: null,
      priority: null, created_at: null })) });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, budget,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (input, options) => {
      const path = new URL(input).pathname;
      requests.push(path);
      assert.equal(options.method, 'GET');
      assert.ok(path.endsWith('/pulls/1'), 'unrelated discovery and ordinary review do not spend the reserve');
      return Response.json({ state: 'open', draft: false, head: { sha: sha('c'),
        repo: { full_name: f.github.repo } }, base: { ref: 'main' } });
    } });
  github.cachedToken = { token: 'fixture-token', expiresAt: Date.now() + 3600000 };
  f.scheduler.github = github;
  f.scheduler.lastReconcileAt = f.scheduler.lastLaneReconcileAt = f.scheduler.now();
  await f.scheduler.tick();
  const deferred = f.scheduler.refillDiscovery;
  assert.equal(deferred.state, 'DEFERRED');
  assert.equal(f.store.review(carrier.id).status, 'queued');
  assert.equal(requests.length, 0, 'review discovery refuses locally before any wire request');
  f.setNow(1005000);
  await f.scheduler.tick();
  assert.equal(f.scheduler.refillDiscovery, deferred, 'carrier start does not clear the review discovery latch');
  assert.equal(f.store.review(carrier.id).status, 'running');
  assert.equal(f.store.review(ordinary.id).status, 'queued');
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1, 'one real start reaches the runner boundary');
  assert.ok(requests.length > 0);
});

test('cancellation during review receipt pagination aborts before POST and never completes', async (t) => {
  const f = await publicationFixture(t); let release, entered; let posts = 0;
  const waiting = new Promise((done) => { entered = done; });
  f.github.paginate = async () => { entered(); return new Promise((done) => { release = () => done([]); }); };
  const request = f.github.request;
  f.github.request = async (method, ...args) => { if (method === 'POST') posts++; return request(method, ...args); };
  const publishing = f.scheduler.serialize(() => f.scheduler.publishNow(f.row, f.review));
  const aborted = assert.rejects(publishing, /publication_cancelled/u);
  await waiting;
  const cancellation = f.scheduler.handle({ type: 'cancel', pr: 1, reason: 'closed' });
  release(); await Promise.all([aborted, cancellation]);
  assert.equal(posts, 0); assert.equal(f.store.review(f.row.id).status, 'cancelled');
});

test('restart resumes original publication after accepted COMMENT or ambiguous create', async (t) => {
  for (const crash of ['after_comment', 'ambiguous_accepted', 'ambiguous_not_accepted']) {
    const f = await publicationFixture(t); let created = 0; let crashed = false; let receipt;
    const request = f.github.request;
    f.github.paginate = async () => {
      if (crashed) throw new Error('simulated process exit');
      return receipt ? [receipt] : [];
    };
    f.github.request = async (method, path, body) => {
      if (method === 'POST') {
        if (!crashed && crash === 'ambiguous_not_accepted') { crashed = true; throw new Error('ambiguous POST'); }
        created++; receipt = { id: 90, user: { id: 1002, login: 'example-review[bot]' },
          commit_id: sha('c'), body: body.body };
        if (!crashed && crash === 'ambiguous_accepted') { crashed = true; throw new Error('ambiguous POST'); }
        return receipt;
      }
      if (method === 'PATCH' && !crashed && crash === 'after_comment') { crashed = true; throw new Error('simulated process exit'); }
      if (method === 'PATCH' && crash === 'ambiguous_accepted' && crashed) throw new Error('simulated process exit');
      return request(method, path, body);
    };
    await assert.rejects(f.scheduler.publishNow(f.row, f.review));
    assert.equal(f.store.review(f.row.id).status, 'publishing');
    f.github.paginate = async () => receipt ? [receipt] : [];
    f.github.request = async (method, path, body) => {
      if (method === 'POST') {
        created++; receipt = { id: 90, user: { id: 1002, login: 'example-review[bot]' },
          commit_id: sha('c'), body: body.body }; return receipt;
      }
      return request(method, path, body);
    };
    const recovered = new Scheduler({ store: f.store, github: f.github,
      publisher: new Publisher({ github: f.github, store: f.store }),
      mirror: { result: () => { throw new Error('must not rerun reviewer'); } } });
    await recovered.recover();
    assert.equal(created, 1, crash);
    assert.equal(f.store.all('SELECT id FROM reviews').length, 1);
    const completed = f.store.review(f.row.id);
    assert.equal(completed.status, 'completed');
    assert.equal(JSON.parse(completed.result_json).publication_id, f.row.id);
    assert.equal(JSON.parse(completed.result_json).publication_state, 'completed');
    assert.match(receipt.body, new RegExp(`<!-- codex-review review ${f.row.id} -->`, 'u'));
  }
});

for (const timing of ['during judge call', 'after verdict checkpoint']) test(
  `superseding an origin-rejected publication ${timing} cannot reuse an older review`, async (t) => {
  const f = await fixture(t);
  const original = publicationRow(f);
  const first = verdictReport(f);
  first.findings = [{ severity: 'blocking', status: 'new', file: 'a.mjs', line: 4,
    title: 'Missing guard', scenario: 'Unsupported path fails', category: 'correctness' }];
  first.verdict = { decision: 'block' };
  f.store.publicationIntent(original, first);
  f.store.completePublication(original, first, 'failure', 2);

  const rejected = publicationRow(f);
  const review = verdictReport(f);
  review.priorFindings = f.store.findings(1, true);
  const [blocker] = review.priorFindings;
  review.result.baselineIds = [blocker.id];
  review.findings = [{ ...blocker, status: 'resolved', scenario: 'Different defect',
    baseline_base_line: 3, introduced_by_pr: false }];
  const judgment = { decision: 'approve', validatedBaselineIds: [blocker.id] };
  f.store.publicationIntent(rejected, review);

  const getPr = f.github.request;
  let liveHead = sha('c');
  f.github.request = async () => {
    const pr = await getPr();
    pr.head.sha = liveHead;
    return pr;
  };
  if (timing === 'during judge call') {
    f.scheduler.verdict.evaluate = async () => {
      liveHead = sha('b');
      return judgment;
    };
    await assert.rejects(f.scheduler.publishNow(rejected, review), /publication_cancelled/u);
  } else {
    review.verdict = judgment;
    f.store.recordVerdict(rejected, review);
    liveHead = sha('b');
    await assert.rejects(f.scheduler.checkpoint(rejected, review), /publication_cancelled/u);
  }
  assert.equal(f.store.review(rejected.id).status, 'cancelled');
  assert.equal(f.store.latest(1).id, original.id);

  let carries = 0, prepared;
  f.scheduler.mirror.carry = async () => { carries++; return null; };
  f.scheduler.mirror.prepare = async (...args) => { prepared = args; return { base_sha: sha('d') }; };
  const start = async () => {
    const row = await f.scheduler.enqueue({ pr: 1, head_sha: liveHead, base_ref: 'main', due: 0, reason: 'synchronize' });
    await f.scheduler.start(row);
    return f.store.review(row.id);
  };
  const next = await start();
  assert.equal(prepared[6], false, 'the cancelled rejection disallows delta from the older review');
  assert.equal(carries, 0, 'the older verdict cannot carry either');

  const full = { ...verdictReport(f), head_sha: liveHead, verdict: { decision: 'block' },
    findings: [{ ...blocker, status: 'still_open' }] };
  f.store.publicationIntent(next, full);
  f.store.completePublication(next, full, 'failure', 3);
  liveHead = sha('e');
  await start();
  assert.equal(prepared[6], true, 'a newer completed full review restores delta eligibility');
  assert.equal(carries, 1);
});

test('conversation evidence survives a completed non-pass review after the findings were judged', async (t) => {
  const f = await fixture(t);
  const judged = f.store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' }, 1);
  f.store.update(judged.id, { status: 'completed', conclusion: 'success', started_at: 100, finished_at: 200,
    result_json: JSON.stringify({ result: { pass: true } }) });
  f.store.saveFindings(judged, [{ id: null, severity: 'blocking', status: 'new', file: 'a.mjs', line: 3,
    title: 'Open defect', scenario: 'Evidence is needed' }]);
  const neutral = f.store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'comment_rereview' }, 300);
  f.store.update(neutral.id, { status: 'running', started_at: 300 });
  f.store.publicationIntent(neutral, { result: { pass: false }, findings: [] });
  f.store.update(neutral.id, { status: 'completed', conclusion: 'neutral', started_at: 300, finished_at: 400 });
  let prepared;
  f.scheduler.mirror.prepare = async (...args) => { prepared = args; return { base_sha: sha('d') }; };
  const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'comment_rereview' });
  await f.scheduler.start(row);
  assert.equal(prepared[2][0].last_review_id, judged.id);
  assert.equal(prepared[3].id, neutral.id);
  assert.equal(prepared[4], 100);
  assert.equal(f.store.review(row.id).status, 'running');
});

test('conversation evidence without open findings starts after the previous completed review finished', async (t) => {
  const f = await fixture(t);
  const previous = f.store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' }, 1);
  f.store.update(previous.id, { status: 'completed', conclusion: 'success', started_at: 100, finished_at: 200 });
  let prepared;
  f.scheduler.mirror.prepare = async (...args) => { prepared = args; return { base_sha: sha('d') }; };
  const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'comment_rereview' });
  await f.scheduler.start(row);
  assert.deepEqual(prepared[2], []);
  assert.equal(prepared[3].id, previous.id);
  assert.equal(prepared[4], 200);
  assert.equal(f.store.review(row.id).status, 'running');
});

test('stalled mirror fetch aborts, records neutral timeout, and leaves serialized work independent', async (t) => {
  const f = await fixture(t);
  let killed = false;
  const mirror = new Mirror({ github: { token: async () => 'fixture-token' }, timeouts: { fetch: 10, git: 10 },
    executeImpl: async (command, args, options) => new Promise((accept, reject) => {
      assert.equal(options.killSignal, 'SIGKILL');
      options.signal.addEventListener('abort', () => { killed = true; reject(new Error('aborted')); }, { once: true });
    }) });
  f.scheduler.mirror.prepare = (row) => mirror.fetchHead(row.pr, row.head_sha);
  const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
  const hold = setTimeout(() => {}, 100);
  try {
    const stalled = f.scheduler.start(row);
    let advanced = false;
    const next = f.scheduler.serialize(() => { advanced = true; });
    await Promise.all([stalled, next]);
    assert.equal(killed, true); assert.equal(advanced, true);
    assert.equal(f.store.review(row.id).reason, 'mirror_timeout');
    assert.equal(f.store.review(row.id).conclusion, 'neutral');
  } finally { clearTimeout(hold); }
});

test('unverified fallback head completes the expected check as neutral with a stale-ref summary', async (t) => {
  const f = await fixture(t);
  const patches = [];
  const publisher = new Publisher({ github: { ...f.github, request: async (method, path, body) => {
    patches.push({ method, path, body });
  } }, store: f.store });
  f.scheduler.publisher.terminal = publisher.terminal.bind(publisher);
  const mirror = new Mirror({ github: { token: async () => 'fixture-token' },
    executeImpl: async (_command, args) => ({ stdout: args.includes('rev-parse') ? sha('a') : '' }) });
  f.scheduler.mirror.prepare = (row) => mirror.fetchHead(row.pr, row.head_sha);
  const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
  await f.scheduler.start(row);
  const failed = f.store.review(row.id);
  assert.equal(failed.reason, 'head_ref_stale');
  assert.equal(failed.status, 'failed');
  assert.equal(patches.length, 1);
  assert.equal(patches[0].path, `/repos/${f.github.repo}/check-runs/${failed.check_run_id}`);
  assert.equal(patches[0].body.conclusion, 'neutral');
  assert.match(patches[0].body.output.summary, /^head_ref_stale: GitHub’s pull-request ref was missing or did not match/u);
  assert.deepEqual(f.calls, [], 'an unverified head never reaches the runner');
});

test('workspace budget rejection produces controlled neutral workspace_too_large', async (t) => {
  const f = await fixture(t);
  f.scheduler.mirror.prepare = async () => { throw Object.assign(new Error('Workspace budget exceeded'), { code: 'workspace_too_large' }); };
  const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
  await f.scheduler.start(row);
  assert.equal(f.store.review(row.id).reason, 'workspace_too_large');
  assert.equal(f.store.review(row.id).conclusion, 'neutral');
});

for (const reason of ['policy_unavailable', 'verdict_unavailable']) {
  test(`missing trusted main input publishes neutral ${reason} without starting a reviewer`, async (t) => {
    const f = await fixture(t);
    f.scheduler.mirror.prepare = async () => { throw new Error(reason); };
    const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
    await f.scheduler.start(row);
    assert.equal(f.store.review(row.id).reason, reason);
    assert.equal(f.store.review(row.id).conclusion, 'neutral');
    assert.deepEqual(f.calls, [['check', row.id, 'neutral', reason]]);
  });
}

function verdictReport(f) {
  return { repo: f.github.repo, pr: 1, head_sha: sha('c'), base_sha: sha('d'),
    policy: { revision: sha('e') }, priorFindingIds: [], priorFindings: [], replies: [],
    prTitle: 'Change', reportText: 'No findings.', findings: [], suggestions: [], diff: '',
    review_route: { model: 'openai-codex/gpt-6.2-sol', thinking: 'medium' },
    result: { pass: true, reasons: [], evidence: { servedModel: 'openai-codex/gpt-6.2-sol', thinkingLevel: 'medium' } } };
}
function publicationRow(f, attempt = 1) {
  const row = f.store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: attempt === 1 ? 'opened' : 'ambiguous_rereview', attempt }, 1);
  return f.store.update(row.id, { status: 'running', check_run_id: row.id + 10 });
}
for (const origin of ['matching', 'different claim', 'different ledger finding', 'missing']) {
  test(`legacy policy downgrade publishes and settles according to ${origin} origin`, async (t) => {
    const f = await fixture(t);
    const first = publicationRow(f);
    const original = verdictReport(f);
    original.findings = [{ severity: 'blocking', status: 'new', file: 'a.mjs', line: 4,
      title: 'Missing guard', scenario: 'Unsupported path fails', category: 'correctness' }];
    original.verdict = { decision: 'block' };
    f.store.publicationIntent(first, original);
    f.store.completePublication(first, original, 'failure', 2);
    if (origin === 'missing') f.store.update(first.id, { result_json: null });

    const row = publicationRow(f);
    const report = verdictReport(f);
    report.priorFindings = f.store.findings(1, true);
    const [blocker] = report.priorFindings;
    if (origin === 'different ledger finding') {
      f.store.saveFindings(first, [{ ...blocker, status: 'still_open', title: 'Different defect' }]);
    }
    report.result.policyReclassifiedIds = [blocker.id];
    report.findings = [{ ...blocker, severity: 'P2', status: 'still_open', line: 9,
      scenario: origin === 'different claim' ? 'Other path fails' : blocker.scenario }];
    f.store.publicationIntent(row, report);
    f.scheduler.verdict.evaluate = async () => ({ decision: 'approve', validatedPolicyReclassifiedIds: [blocker.id] });
    f.scheduler.publisher = new Publisher({ github: f.github, store: f.store });
    let check;
    const request = f.github.request;
    f.github.request = async (method, path, body) => {
      if (method === 'POST' && path.endsWith('/reviews')) return { id: 901 };
      if (method === 'PATCH' && path.endsWith(`/check-runs/${row.check_run_id}`)) check = body;
      return request(method, path, body);
    };

    await f.scheduler.publishNow(row, report);
    const settles = origin === 'matching';
    assert.equal(check?.conclusion, settles ? 'success' : 'failure');
    assert.deepEqual(f.store.findings(1, true).map(({ id }) => id), settles ? [] : [blocker.id]);
    assert.deepEqual(JSON.parse(f.store.review(row.id).result_json).verdict.validatedPolicyReclassifiedIds,
      settles ? [blocker.id] : []);
    assert.equal(f.store.active(1), undefined);
  });
}

test('ambiguous verdict re-reviews exactly once then waits without approval', async (t) => {
  const f = await fixture(t); let judges = 0;
  f.scheduler.verdict.evaluate = async () => { judges++; return { decision: 'ambiguous', model: 'jev-1.13.0' }; };
  f.scheduler.publisher.completed = async () => 'neutral';
  f.scheduler.approval = { run: () => assert.fail('Ambiguity cannot approve'), disable: async () => {} };
  const first = publicationRow(f);
  const report = verdictReport(f); f.store.publicationIntent(first, report);
  await f.scheduler.publishNow(first, report);
  const second = f.store.active(1);
  assert.equal(second.reason, 'ambiguous_rereview'); assert.equal(second.attempt, 1);
  assert.equal(second.ambiguous_rereviews, 1);
  const running = f.store.update(second.id, { status: 'running' });
  const closure = verdictReport(f); f.store.publicationIntent(running, closure);
  await f.scheduler.publishNow(running, closure);
  assert.equal(judges, 2); assert.equal(f.store.active(1), undefined);
  assert.equal(closure.waitingForHuman, true);
});
test('a rejected baseline identity satisfies a second explicit review as blocked, not parked', async (t) => {
  const f = await fixture(t);
  nativeApprovalFixture(f);
  const { row: original } = completedApprovalRow(f);
  const [blocker, other] = f.store.saveFindings(original, [
    { severity: 'blocking', status: 'new', file: 'a.mjs', line: 4,
      title: 'Missing guard', scenario: 'Unsupported path fails', category: 'correctness' },
    { severity: 'blocking', status: 'new', file: 'b.mjs', line: 6,
      title: 'Missing bounds check', scenario: 'An empty queue throws', category: 'correctness' },
  ]);
  f.store.update(original.id, { result_json: JSON.stringify({ result: { pass: true }, findings: [blocker, other] }) });
  f.store.receiveDelivery('baseline-request', 'check_run', rerequestPayload(f), f.scheduler.now());
  await f.scheduler.processDelivery('baseline-request');
  f.scheduler.verdict.evaluate = async (review) => ({
    decision: 'ambiguous', ...(review.result.baselineIds && { validatedBaselineIds: [blocker.id] }),
  });
  f.scheduler.publisher.completed = async (_row, review) => review.verdict.decision === 'block' ? 'failure' : 'neutral';

  for (const baseline of [false, true]) {
    const row = f.store.update(f.store.active(1).id, { status: 'running' });
    const report = verdictReport(f);
    report.priorFindings = f.store.findings(1, true);
    report.findings = [{ ...blocker, status: 'resolved' }, { ...other, status: 'resolved' }];
    if (baseline) {
      Object.assign(report.findings[0], { scenario: 'Different defect', baseline_base_line: 3, introduced_by_pr: false });
      report.result.baselineIds = [blocker.id];
    }
    f.store.publicationIntent(row, report);
    await f.scheduler.publishNow(row, report);
  }

  const latest = f.store.latest(1);
  const request = f.store.get('SELECT parked, satisfied_by_review_id FROM rerequests');
  assert.equal(latest.conclusion, 'failure');
  assert.deepEqual({ ...request }, { parked: 0, satisfied_by_review_id: latest.id });
  assert.deepEqual(f.store.findings(1, true).map(({ id }) => id), [blocker.id, other.id]);
});

for (const conclusion of ['neutral', 'failure']) test(`requested second ambiguity parks recovery with a ${conclusion} check`, async (t) => {
  const f = await fixture(t); nativeApprovalFixture(f);
  const { row: old } = completedApprovalRow(f);
  let judges = 0;
  f.scheduler.verdict.evaluate = async () => { judges++; return { decision: 'ambiguous', model: 'jev-1.13.0' }; };
  f.scheduler.publisher.completed = async () => conclusion;
  f.store.receiveDelivery('parked-request', 'check_run', rerequestPayload(f), f.scheduler.now());
  await f.scheduler.processDelivery('parked-request');
  for (let i = 0; i < 2; i++) {
    const row = f.store.update(f.store.active(1).id, { status: 'running' });
    const report = verdictReport(f); f.store.publicationIntent(row, report);
    await f.scheduler.publishNow(row, report);
    assert.equal(f.store.get('SELECT satisfied_by_review_id FROM rerequests').satisfied_by_review_id, null);
  }
  const request = f.store.get('SELECT * FROM rerequests');
  assert.equal(judges, 2);
  assert.equal(request.parked, 1);
  assert.equal(request.satisfied_by_review_id, null);
  assert.equal(f.scheduler.hasPendingEnqueue(old), true, 'Parking retains the old approval fence');
  for (let i = 1; i <= 3; i++) {
    f.setNow(request.next_attempt_at + i * 7200000);
    await f.scheduler.tick(); await f.scheduler.reconcile(); await f.scheduler.recover();
    assert.equal(f.store.active(1), undefined);
    assert.equal(f.store.get('SELECT attempts FROM rerequests WHERE id=?', request.id).attempts, request.attempts);
  }
  f.store.receiveDelivery('new-explicit-request', 'check_run', rerequestPayload(f), f.scheduler.now());
  await f.scheduler.processDelivery('new-explicit-request');
  const fresh = f.store.active(1);
  assert.equal(fresh.reason, 'rerequested');
  assert.equal(fresh.ambiguous_rereviews, 0);
  assert.equal(f.store.get('SELECT parked FROM rerequests WHERE delivery_id=?', 'new-explicit-request').parked, 0);
  await f.scheduler.processDelivery('new-explicit-request');
  await f.scheduler.reconcileRerequests();
  assert.equal(f.store.active(1).id, fresh.id, 'Exactly one new cycle is queued');
  assert.equal(judges, 2, 'Parked work never calls the judge again');
});
for (const reason of ['auth_failed', 'provider_error', 'max_time', 'workspace_export_failed', 'workspace_too_large', 'verdict_unavailable']) {
  test(`requested neutral ${reason} remains retryable, not parked`, async (t) => {
    const f = await fixture(t); nativeApprovalFixture(f);
    f.store.receiveDelivery('retryable-request', 'check_run', rerequestPayload(f), f.scheduler.now());
    await f.scheduler.processDelivery('retryable-request');
    const first = f.store.active(1);
    f.store.update(first.id, { status: 'completed', conclusion: 'neutral',
      result_json: JSON.stringify({ result: { pass: false, reasons: [reason] }, waitingForHuman: false }) });
    const request = f.store.get('SELECT * FROM rerequests');
    assert.equal(request.parked, 0); assert.equal(request.satisfied_by_review_id, null);
    f.setNow(request.next_attempt_at); await f.scheduler.reconcileRerequests();
    assert.equal(f.store.active(1).reason, 'rerequest_recovered');
    assert.notEqual(f.store.active(1).id, first.id);
  });
}
test('unavailable verdict is neutral without automatic re-review', async (t) => {
  const f = await fixture(t);
  f.scheduler.verdict.evaluate = async () => ({ decision: 'ambiguous', reason: 'verdict_unavailable' });
  f.scheduler.publisher.completed = async () => 'neutral';
  const row = publicationRow(f), report = verdictReport(f); f.store.publicationIntent(row, report);
  await f.scheduler.publishNow(row, report);
  assert.deepEqual(report.result.reasons, ['verdict_unavailable']);
  assert.equal(f.store.active(1), undefined); assert.equal(report.waitingForHuman, false);
});
test('approve publication completes its check before native approval; advisory does not approve', async (t) => {
  for (const mode of ['advisory', 'approve']) {
    const f = await fixture(t); f.scheduler.mode = mode; const order = [];
    f.scheduler.publisher.completed = async () => { order.push('check'); return 'success'; };
    f.scheduler.publisher.updateEvidence = async () => { order.push('evidence'); };
    f.scheduler.approval = { disable: async () => {}, run: async (row, report, guard) => {
      await guard(); assert.equal(f.store.review(row.id).status, 'completed');
      order.push('approve'); return { outcome: 'approved', publication_id: row.publication_id };
    } };
    const row = publicationRow(f), report = verdictReport(f); f.store.publicationIntent(row, report);
    await f.scheduler.publishNow(row, report);
    assert.deepEqual(order, mode === 'approve' ? ['check', 'approve', 'evidence'] : ['check']);
  }
});
test('proven main-merge carry publishes a new identity without runner or judge calls', async (t) => {
  const f = await fixture(t); f.scheduler.mode = 'approve';
  const original = verdictReport(f); original.verdict = { decision: 'approve', model: 'jev-1.13.0' };
  original.pr_context_sha256 = prContextDigest(await f.github.request('GET'));
  const prior = f.store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('a'), due: 0, reason: 'opened' }, 1);
  f.store.update(prior.id, { status: 'completed', base_sha: sha('d'), result_json: JSON.stringify(original), check_run_id: 10 });
  const native = [];
  f.scheduler.approval = { disable: async () => native.push('disable'), run: async (row, report, guard) => {
    await guard(); native.push(row.publication_id); return { outcome: 'approved' };
  } };
  f.scheduler.publisher.completed = async () => 'success'; f.scheduler.publisher.updateEvidence = async () => {};
  f.scheduler.mirror.carry = async () => ({ ...original, carried_forward_from: sha('a'),
    source_review_head: sha('a'), carry: { main_sha: sha('e') } });
  f.scheduler.mirror.prepare = () => assert.fail('Carry does not run the reviewer');
  f.scheduler.verdict.evaluate = () => assert.fail('Carry does not call the judge');
  f.scheduler.verdict.carry = async () => original.verdict;
  const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'synchronize' });
  await f.scheduler.start(row);
  const saved = JSON.parse(f.store.review(row.id).result_json);
  assert.equal(saved.publication_id, row.id); assert.notEqual(saved.publication_id, prior.id);
  assert.equal(saved.carried_forward_from, sha('a')); assert.equal(f.store.review(row.id).status, 'completed');
  assert.deepEqual(native, ['disable', row.id]);
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 0);
});

for (const scenario of ['normal', 'explicit', 'pending', 'arrives-during-export']) {
  test(`scheduler dispatches delta only with no check-run rerequest: ${scenario}`, async (t) => {
    const f = await fixture(t);
    const prior = f.store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('a'), due: 0, reason: 'opened' }, 1);
    f.store.update(prior.id, { status: 'completed', result_json: JSON.stringify(verdictReport(f)) });
    const request = () => {
      const { id } = f.store.recordRerequest('fixture-check', sha('c'), 2);
      f.store.bindRerequest(id, 1, { verified: true });
    };
    if (scenario === 'pending') request();
    const scopes = [];
    f.scheduler.mirror.prepare = async (_row, _pr, _findings, _previous, _since, _proof, allowDelta) => {
      scopes.push(allowDelta ? 'delta' : 'full');
      if (scenario === 'arrives-during-export' && scopes.length === 1) request();
      return { base_sha: sha('d'), review_route: { scope: scopes.at(-1) } };
    };
    const reason = scenario === 'explicit' ? 'rerequested' : 'synchronize';
    const row = await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason });
    await f.scheduler.start(row);
    if (scenario === 'arrives-during-export') {
      assert.equal(f.store.review(row.id).status, 'queued');
      assert.equal(f.calls.filter(([method]) => method === 'POST').length, 0);
      await f.scheduler.start(f.store.review(row.id));
    }
    assert.deepEqual(scopes, scenario === 'normal' ? ['delta'] : scenario === 'arrives-during-export' ? ['delta', 'full'] : ['full']);
    assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
  });
}

const reviewFinding = (severity, title = severity) => ({
  id: null, status: 'new', severity, file: 'a.mjs', line: 7, title, scenario: `Scenario for ${title}`,
});
function sameHeadPrior(f, { previousHead = sha('c'), blocking = true } = {}) {
  const queued = f.store.enqueue({ base_ref: 'main', pr: 1, head_sha: previousHead, due: 0, reason: 'opened' }, 1);
  const previous = f.store.update(queued.id, { status: 'running', check_run_id: queued.id + 10 });
  const report = verdictReport(f);
  Object.assign(report, { head_sha: previousHead, findings: [reviewFinding(blocking ? 'blocking' : 'P2', 'Open defect')],
    pr_context_sha256: prContextDigest({}), verdict: { decision: 'block' } });
  f.store.publicationIntent(previous, report);
  const target = report.findings[0].id;
  f.store.run('UPDATE findings SET comment_id=501 WHERE pr=1 AND finding_id=?', target);
  f.store.update(previous.id, { status: 'completed', started_at: 800000, finished_at: 850000,
    conclusion: 'failure', base_sha: sha('d'), bot_revision: sha('a') });
  f.scheduler.revision = sha('a');
  f.scheduler.mirror.carry = async () => ({ ...structuredClone(report), carried_forward_from: previousHead,
    carry: { main_sha: sha('e'), policy: report.policy } });
  f.scheduler.publisher.completed = async (_row, review) => review.verdict.decision === 'approve' ? 'success' : 'failure';
  return { target, report };
}

test('advisory replies do not fence review; an explicit same-head command still runs a reviewer', async (t) => {
  const f = await fixture(t);
  const { target } = sameHeadPrior(f, { blocking: false });
  const author = { id: 42, login: 'author', type: 'User' };
  const pr = { ...await f.github.request('GET'), number: 1, user: author };
  f.github.request = async () => pr;
  const comment = { id: 902, user: author, created_at: new Date(f.scheduler.now()).toISOString(), body: 'Track this in TASK-183' };
  const reply = { action: 'created', repository: { full_name: f.github.repo }, pull_request: pr,
    comment: { ...comment, in_reply_to_id: 501 } };
  f.store.receiveDelivery('advisory-reply', 'pull_request_review_comment', minimalPayload(reply), f.scheduler.now());
  const old = f.store.latest(1);
  assert.equal(f.scheduler.hasPendingEnqueue(old), false);
  await f.scheduler.processDelivery('advisory-reply');
  assert.equal(f.store.active(1), undefined);
  const command = { action: 'created', repository: { full_name: f.github.repo },
    issue: { number: 1, pull_request: true }, comment: { ...comment, body: '/rereview' } };
  f.store.receiveDelivery('rereview-command', 'issue_comment', minimalPayload(command), f.scheduler.now());
  await f.scheduler.processDelivery('rereview-command');
  f.scheduler.mirror.prepare = async (_row, _pr, findings, _previous, _since, proof) => {
    assert.deepEqual(findings, []);
    assert.ok(proof, 'same-head proof still allows a contractive rerun');
    return { base_sha: sha('d') };
  };
  const row = f.store.active(1);
  await f.scheduler.start(row);
  assert.equal(f.store.review(row.id).status, 'running');
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
  assert.equal(f.store.findings(1).find(({ id }) => id === target)?.status, 'new');
});

test('recovery fails a legacy deferral settlement with an open blocker and retries', async (t) => {
  const f = await fixture(t);
  seedEarlierBlocker(f);
  const patches = captureTerminalPatches(f);
  const row = publicationRow(f);
  const report = { ...verdictReport(f), carried_forward_from: row.head_sha, pr_context_sha256: prContextDigest({}),
    carry: { kind: 'deferral_settlement', verdict_rescored: true }, verdict: { decision: 'approve' } };
  f.store.publicationIntent(row, report);
  f.scheduler.publisher.completed = () => assert.fail('legacy settlement must never publish a success');
  await f.scheduler.recover();
  assert.equal(f.store.review(row.id).conclusion, 'failure');
  assert.deepEqual(patches, [[row.check_run_id, 'failure', 'review_policy_changed']]);
  assert.equal(f.store.active(1)?.reason, 'review_policy_changed');
});

test('recovery cannot publish a legacy report that did not check a restored blocker', async (t) => {
  const f = await fixture(t);
  const { target } = sameHeadPrior(f);
  const downgraded = publicationRow(f);
  const priorFindings = f.store.findings(1, true);
  const advisory = { ...priorFindings[0], severity: 'P2', status: 'still_open' };
  f.store.saveFindings(downgraded, [advisory]);
  f.store.update(downgraded.id, { status: 'completed', conclusion: 'failure',
    result_json: JSON.stringify({ ...verdictReport(f), priorFindings, findings: [advisory], verdict: { decision: 'block' } }) });
  const pending = publicationRow(f);
  f.store.publicationIntent(pending, { ...verdictReport(f), priorFindings: [advisory],
    priorFindingIds: [target], findings: [advisory], findingsAssigned: true });
  f.store.update(pending.id, { bot_revision: sha('a') });
  f.scheduler.revision = sha('b');
  f.scheduler.verdict.evaluate = () => assert.fail('an old report must not reach the new judge');
  f.scheduler.publisher.completed = () => assert.fail('an old report must not publish success');
  const patches = captureTerminalPatches(f);
  await f.scheduler.recover();
  assert.equal(f.store.review(pending.id).conclusion, 'failure');
  assert.deepEqual(patches, [[pending.check_run_id, 'failure', 'review_policy_changed']]);
  assert.equal(f.store.active(1)?.reason, 'review_policy_changed');
  assert.deepEqual(f.store.findings(1, true).map(({ id }) => id), [target]);
});

test('a remote failure leaves checked closures pending until original publication recovers', async (t) => {
  const f = await fixture(t);
  const { target } = sameHeadPrior(f);
  const row = publicationRow(f);
  const report = { ...verdictReport(f), priorFindings: f.store.findings(1, true) };
  report.priorFindingIds = [target];
  report.findings = [{ ...report.priorFindings[0], status: 'resolved', resolution_reason: 'Added a guard at a.mjs:4' }];
  f.store.publicationIntent(row, report);
  f.scheduler.verdict.evaluate = async () => ({ decision: 'approve', validatedCodeFixIds: [target] });
  f.scheduler.publisher.completed = async () => { throw new Error('check write failed'); };
  await assert.rejects(f.scheduler.publishNow(row, report), /check write failed/u);
  assert.deepEqual(f.store.findings(1, true).map(({ id }) => id), [target]);
  assert.equal(JSON.parse(f.store.review(row.id).verdict_json).decision, 'approve');
  f.scheduler.verdict.evaluate = () => assert.fail('publication recovery must use its recorded verdict');
  f.scheduler.publisher.completed = async () => 'success';
  await f.scheduler.recover();
  assert.equal(f.store.review(row.id).conclusion, 'success');
  assert.deepEqual(f.store.findings(1, true), []);
});

for (const phase of ['approval', 'evidence', 'budget']) {
  test(`completed publication survives a ${phase} tail failure and reconciles without republishing`, async (t) => {
    const f = await fixture(t);
    f.scheduler.mode = 'approve';
    const { target } = sameHeadPrior(f);
    const row = publicationRow(f);
    const priorFindings = f.store.findings(1, true);
    const report = { ...verdictReport(f), priorFindings, priorFindingIds: [target],
      findings: [{ ...priorFindings[0], status: 'resolved', resolution_reason: 'Added a guard at a.mjs:4' }] };
    f.store.publicationIntent(row, report);
    let tailAvailable = false;
    let publications = 0, evidenceWrites = 0;
    f.scheduler.publisher.completed = async () => { publications++; return 'success'; };
    f.scheduler.approval = { run: async (_row, _report, guard) => {
      await guard();
      if (!tailAvailable && phase === 'approval') throw new Error('github_timeout');
      if (!tailAvailable && phase === 'budget') throw new GitHubBudgetDeferred('review', 1005000, 'fixture');
      return { outcome: 'approved' };
    } };
    f.scheduler.publisher.updateEvidence = async () => {
      if (!tailAvailable && phase === 'evidence') throw new Error('pr_context_changed');
      evidenceWrites++;
    };
    await f.scheduler.publishNow(row, report);
    assert.equal(f.store.latest(1).id, row.id);
    assert.equal(f.store.latest(1).conclusion, 'success');
    assert.equal(JSON.parse(f.store.latest(1).result_json).publication_state, 'completed');
    assert.deepEqual(f.store.findings(1, true), []);
    assert.equal(f.scheduler.reconcileSoonAt, phase === 'budget' ? 1005000 : 1000000);

    tailAvailable = true;
    await f.scheduler.recover();
    await f.scheduler.reconcileReview({ number: 1, head: { sha: row.head_sha } });
    assert.equal(f.store.latest(1).id, row.id);
    assert.equal(JSON.parse(f.store.latest(1).result_json).approval.outcome, 'approved');
    assert.equal(publications, 1);
    assert.equal(evidenceWrites, 1);
  });
}

test('a synchronize received during the final PR read prevents stale finding settlement', async (t) => {
  const f = await fixture(t);
  const { target } = sameHeadPrior(f);
  const row = publicationRow(f);
  const priorFindings = f.store.findings(1, true);
  const report = { ...verdictReport(f), priorFindings, priorFindingIds: [target],
    findings: [{ ...priorFindings[0], status: 'resolved', resolution_reason: 'Added a guard at a.mjs:4' }] };
  f.store.publicationIntent(row, report);
  const original = await f.github.request();
  let live = original;
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  f.scheduler.publisher.completed = async () => {
    f.github.request = async () => {
      // The final publication GET took its snapshot before the new push.
      const snapshot = live;
      entered.resolve();
      await release.promise;
      return snapshot;
    };
    return 'success';
  };
  const publication = f.scheduler.serialize(() => f.scheduler.publishNow(row, report));
  const result = publication.catch(error => {
    if (error.message !== 'publication_cancelled') throw error;
  });
  await entered.promise;
  live = { ...original, head: { ...original.head, sha: sha('b') } };
  f.store.receiveDelivery('new-head-during-final-get', 'pull_request', minimalPayload({
    repository: { full_name: f.github.repo }, action: 'synchronize',
    pull_request: { ...live, number: 1 },
  }), f.scheduler.now());
  const delivery = f.scheduler.processDelivery('new-head-during-final-get');
  release.resolve();
  await Promise.all([result, delivery]);

  assert.deepEqual(f.store.findings(1, true).map(({ id }) => id), [target]);
  assert.equal(f.store.review(row.id).status, 'cancelled');
  assert.equal(f.store.active(1)?.head_sha, live.head.sha);
});

test('a late PR description edit cannot settle a judged same-head fix', async (t) => {
  const f = await fixture(t);
  const { target } = sameHeadPrior(f);
  const row = publicationRow(f);
  const priorFindings = f.store.findings(1, true);
  const report = { ...verdictReport(f), priorFindings, priorFindingIds: [target], sameHeadRereview: true,
    pr_context_sha256: prContextDigest({}), findings: [{ ...priorFindings[0], status: 'resolved' }] };
  f.store.publicationIntent(row, report);
  const original = await f.github.request('GET');
  f.scheduler.verdict.evaluate = async () => ({ decision: 'approve', validatedCodeFixIds: [target] });
  f.scheduler.publisher.completed = async () => {
    f.github.request = async () => ({ ...original, body: 'Changed requirements' });
    return 'success';
  };
  await f.scheduler.publishNow(row, report);
  assert.equal(f.store.review(row.id).conclusion, 'failure');
  assert.equal(f.store.active(1)?.reason, 'pr_context_changed');
  assert.deepEqual(f.store.findings(1, true).map(({ id }) => id), [target]);
});

for (const blocking of [false, true]) {
  test(`review-only upgrade re-reviews legacy advisory-only change requests, not ordinary blocks (${blocking})`, async (t) => {
    const f = await fixture(t, { mergeLaneEnabled: false });
    const { target } = sameHeadPrior(f, { blocking });
    const neutral = publicationRow(f);
    f.store.update(neutral.id, { bot_revision: sha('a'), status: 'completed', conclusion: 'neutral', result_json: '{}' });
    f.scheduler.revision = sha('b');
    const pr = { ...await f.github.request('GET'), number: 1 };
    await f.scheduler.reconcileReview(pr);
    assert.equal(f.store.active(1)?.reason, blocking ? undefined : 'upgrade_rereview');
    assert.deepEqual(f.store.findings(1, true).map(({ id }) => id), blocking ? [target] : []);
  });
}

test('review-only upgrade re-reviews legacy approve evidence that hid a blocker', async (t) => {
  const f = await fixture(t, { mergeLaneEnabled: false, mode: 'approve' });
  const { target, report } = sameHeadPrior(f);
  const legacy = publicationRow(f);
  const priorFindings = f.store.findings(1, true);
  const advisory = { ...priorFindings[0], severity: 'P2', status: 'still_open' };
  f.store.saveFindings(legacy, [advisory]);
  const receipt = { ...report, priorFindings, findings: [advisory], verdict: { decision: 'approve' }, publication_id: legacy.id };
  f.store.update(legacy.id, { bot_revision: sha('a'), status: 'completed', conclusion: 'success', result_json: JSON.stringify(receipt) });
  f.scheduler.revision = sha('b');
  let approvals = 0;
  f.scheduler.approval = { run: async () => { approvals++; } };
  const pr = { ...await f.github.request('GET'), number: 1 };
  await f.scheduler.reconcileReview(pr);
  assert.equal(f.store.active(1)?.reason, 'upgrade_rereview');
  assert.deepEqual(f.store.findings(1, true).map(({ id }) => id), [target]);
  assert.equal(approvals, 0);
});

test('a cancelled review cannot downgrade a completed blocking finding', async (t) => {
  const f = await fixture(t);
  const { target } = sameHeadPrior(f);
  const cancelled = publicationRow(f);
  const report = verdictReport(f);
  const blocker = f.store.findings(1).find((finding) => finding.id === target);
  report.findings = [{ ...blocker, severity: 'P2', status: 'still_open' }];
  report.result.policyReclassifiedIds = [target];
  f.store.publicationIntent(cancelled, report);
  await f.scheduler.cancel(1, 'superseded');
  const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'comment_rereview' });
  await f.scheduler.start(row);
  assert.equal(f.store.review(row.id).status, 'running');
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
  assert.deepEqual(f.store.findings(1, true).map(({ id }) => id), [target]);
});

for (const scenario of ['minors-only', 'blocking', 'cancelled-resolution', 'cancelled-rewrite', 'policy-drift', 'revision-drift', 'new-head',
  'rerequest-pending', 'rerequest-during-proof', 'rerequest-during-run', 'rerequested',
  'description-during-proof', 'description-during-run', 'description-during-run-after-exhaustion',
  'description-during-run-then-loss-native', 'description-during-run-then-loss-sync',
  'description-during-run-then-loss-sync-pending', 'description-during-run-then-loss-sync-stale',
  'description-during-run-then-loss-sync-backoff',
  'description-during-run-then-loss-sync-settled-backoff',
  'description-during-run-then-loss-sync-approval-reserve', 'description-during-run-then-loss-sync-admission-reserve',
  'description-during-run-then-loss-sync-evaluation-reserve',
  'description-during-run-then-loss-sync-short-backoff', 'description-during-run-then-loss-sync-second-terminal',
  'description-during-run-then-loss-sync-second-terminal-hidden',
  'description-during-run-then-loss-sync-explicit-queued', 'description-during-run-then-loss-sync-explicit-completed',
  'description-during-run-then-loss-sync-explicit-first',
  'description-during-run-then-loss-sync-explicit-after-second-terminal',
  'description-during-run-then-loss-sync-explicit-churn', 'description-during-run-then-loss-sync-explicit-churn-completed',
  'description-during-run-then-loss-sync-explicit-churn-unconfirmed',
  'opened', 'synchronize', 'reconcile', 'upgrade_rereview']) {
  test(`comment convergence preserves the correct finding authority: ${scenario}`, async (t) => {
    const f = await fixture(t);
    const { target } = sameHeadPrior(f, { previousHead: scenario === 'new-head' ? sha('b') : sha('c'),
      blocking: scenario !== 'minors-only' });
    const request = () => f.store.receiveDelivery('check-rerequest', 'check_run', rerequestPayload(f), 1000000);
    if (scenario === 'rerequest-pending') request();
    if (scenario === 'revision-drift') f.scheduler.revision = sha('f');
    if (scenario === 'policy-drift') f.scheduler.mirror.carry = async () => null;
    if (scenario === 'description-during-run-after-exhaustion') {
      for (const attempt of [1, 2]) {
        const lost = f.store.enqueue({ pr: 1, base_ref: 'main', head_sha: sha('c'), due: 0, reason: 'runner_lost', attempt }, 900000);
        f.store.update(lost.id, { status: 'failed', conclusion: 'failure' });
      }
    }
    const mixedRetry = scenario.startsWith('description-during-run-then-loss-');
    const native = mixedRetry ? nativeApprovalFixture(f) : null;
    if (['cancelled-resolution', 'cancelled-rewrite'].includes(scenario)) {
      const otherHead = f.store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('b'), due: 0, reason: 'synchronize' }, 900000);
      const cancelled = f.store.update(otherHead.id, { status: 'running' });
      const blocker = f.store.findings(1).find((finding) => finding.id === target);
      const finding = scenario === 'cancelled-resolution' ? { ...blocker, status: 'resolved' }
        : { ...blocker, status: 'still_open', file: 'b.mjs', scenario: 'Different defect' };
      f.store.publicationIntent(cancelled, { ...verdictReport(f), head_sha: sha('b'), findings: [finding] });
      await f.scheduler.cancel(1, 'superseded');
    }
    let body;
    const requestPr = f.github.request;
    f.github.request = async (...args) => ({ ...await requestPr(...args), body });
    const carry = f.scheduler.mirror.carry;
    f.scheduler.mirror.carry = async () => {
      if (scenario === 'rerequest-during-proof') request();
      if (scenario === 'description-during-proof') body = 'Updated requirements';
      return carry();
    };
    const reason = ['rerequested', 'opened', 'synchronize', 'reconcile', 'upgrade_rereview'].includes(scenario)
      ? scenario : 'comment_rereview';
    const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason });
    // The mirror-preparation contract is independently exercised with real Git in mirror.test.mjs.
    let preparedProof;
    let preparedBody;
    f.scheduler.mirror.prepare = async (_row, pr, _findings, _previous, _since, proof) => {
      preparedBody = pr.body;
      preparedProof = proof;
      return { base_sha: sha('d') };
    };
    const previous = f.store.findings(1, true);
    const fresh = verdictReport(f);
    const liveFinding = previous.find((finding) => finding.id === target);
    const minorsOnly = scenario === 'minors-only';
    const rediscovered = ['cancelled-resolution', 'cancelled-rewrite'].includes(scenario);
    const resolutions = previous.map((finding) => ({ ...finding,
      status: finding.id === target && rediscovered ? 'resolved' : 'still_open' }));
    fresh.priorFindings = previous;
    fresh.priorFindingIds = previous.map((finding) => finding.id);
    fresh.findings = [...resolutions, reviewFinding('P2', 'New minor'), reviewFinding('P3', 'New nit')];
    if (!minorsOnly && !rediscovered) fresh.findings.push(reviewFinding('blocking', 'New correctness defect'));
    f.scheduler.verdict.evaluate = async (review) => ({
      decision: review.findings.some(({ severity, status }) => severity === 'blocking' && status !== 'resolved') ? 'block' : 'approve',
    });
    f.scheduler.mirror.result = async () => ({ ...fresh, sameHeadRereview: Boolean(preparedProof),
      pr_context_sha256: prContextDigest({ body: preparedBody }) });
    f.scheduler.runner = async (method) => {
      f.calls.push([method]);
      return method === 'GET' ? Response.json({ state: 'exited' }) : { status: 202 };
    };
    await f.scheduler.start(row);
    assert.equal(f.store.review(row.id).status, 'running');
    assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
    if (scenario === 'rerequest-during-run') request();
    const descriptionChanged = scenario.startsWith('description-during-run');
    if (descriptionChanged) body = 'Updated requirements';
    await f.scheduler.poll(f.store.review(row.id));
    const completed = f.store.review(row.id);
    if (descriptionChanged) {
      assert.equal(completed.conclusion, 'failure');
      const retry = f.store.active(1);
      assert.deepEqual([retry?.reason, retry?.attempt], ['pr_context_changed', 2]);
      if (mixedRetry) {
        f.scheduler.runner = async (method) => {
          f.calls.push([method]);
          return method === 'POST' ? { status: 202 } : { status: 404 };
        };
        await f.scheduler.start(retry);
        const afterLoss = scenario.split('-then-loss-sync-')[1];
        if (afterLoss) {
          await synchronizeDuringTerminalFailure(t, f, native.pr, f.store.review(retry.id), afterLoss);
          return;
        }
        await f.scheduler.poll(f.store.review(retry.id));
        await f.scheduler.runnerLossDrain;
        assert.equal(f.store.review(retry.id).reason, 'runner_lost');
        assert.equal(f.store.active(1), undefined, 'no automatic third attempt');
        const rerun = scenario.endsWith('-native');
        f.store.receiveDelivery('after-mixed-retry', rerun ? 'check_run' : 'pull_request', rerun
          ? rerequestPayload(f)
          : { repository: { full_name: f.github.repo }, action: 'synchronize', pull_request: native.pr }, f.scheduler.now());
        await f.scheduler.processDelivery('after-mixed-retry');
        const fresh = f.store.active(1);
        assert.deepEqual([fresh?.reason, fresh?.attempt], [rerun ? 'rerequested' : 'synchronize', 1]);
      }
      return;
    }
    if (scenario === 'description-during-proof') assert.equal(preparedBody, 'Updated requirements');
    const published = JSON.parse(completed.result_json);
    const demote = ['minors-only', 'blocking', 'cancelled-resolution'].includes(scenario);
    assert.equal(completed.conclusion, minorsOnly || rediscovered ? 'success' : 'failure');
    assert.equal(published.findings.find((finding) => finding.id === target)?.status,
      minorsOnly ? undefined : rediscovered ? 'resolved' : 'still_open');
    assert.equal(f.store.findings(1).find((finding) => finding.id === target).severity, liveFinding?.severity ?? 'P2');
    assert.equal(f.store.findings(1).find((finding) => finding.title === 'New correctness defect')?.severity,
      minorsOnly || rediscovered ? undefined : 'blocking');
    assert.equal(f.store.findings(1).some((finding) => finding.title === 'New minor'), !demote);
    assert.equal(f.store.findings(1).some((finding) => finding.title === 'New nit'), !demote);
    assert.deepEqual(published.suggestions, demote ? [
      { file: 'a.mjs', line: 7, text: 'P2: New minor\n\nScenario for New minor' },
      { file: 'a.mjs', line: 7, text: 'P3: New nit\n\nScenario for New nit' },
    ] : []);
  });
}
async function synchronizeDuringTerminalFailure(t, f, pr, lost, scenario) {
  const stale = scenario === 'stale', shortBackoff = scenario === 'short-backoff';
  const backoff = scenario === 'backoff' || shortBackoff;
  const secondHidden = scenario === 'second-terminal-hidden';
  const secondOnly = scenario === 'second-terminal' || secondHidden;
  const settledBackoff = scenario === 'settled-backoff';
  const approvalReserve = scenario === 'approval-reserve', admissionReserve = scenario === 'admission-reserve';
  const evaluationReserve = scenario === 'evaluation-reserve';
  if (evaluationReserve) Object.assign(pr, { body: '', labels: [] });
  const settledWithBudgetHold = settledBackoff || approvalReserve || admissionReserve || evaluationReserve;
  const started = Promise.withResolvers(), unavailable = Promise.withResolvers();
  const lostAt = f.scheduler.now();
  let patches = 0, approvalChecks = 0, pullReads = 0, reviewerReads = 0;
  let terminalSettled = false;
  const gateWrites = [];
  const reviewer = { ...botUser, html_url: 'https://github.com/apps/example-review' };
  const existingGate = { name: 'app-approval', id: 700, head_sha: lost.head_sha, status: 'completed',
    conclusion: 'success', app: { id: f.github.appId } };
  const reserveHeaders = { 'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '1',
    'x-ratelimit-reset': String((lostAt + 90000) / 1000) };
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const budget = new GitHubBudget({ store: f.store, scope: 'mixed-retry', now: f.scheduler.now });
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, now: f.scheduler.now, budget,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => {
      const path = new URL(url).pathname;
      if (evaluationReserve) {
        if (path === `/repos/${github.repo}/check-runs/${existingGate.id}`) {
          const update = JSON.parse(body);
          gateWrites.push(update.conclusion);
          return Response.json({ ...existingGate, ...update });
        }
        if (path.endsWith(`/commits/${lost.head_sha}/check-runs`)) {
          return Response.json({ check_runs: [existingGate] });
        }
        if (path.startsWith('/users/')) { reviewerReads++; return Response.json(reviewer); }
        if (path === `/repos/${github.repo}/pulls`) return Response.json([pr]);
        if (path.endsWith(`/pulls/${pr.number}/reviews`)) return Response.json([]);
        if (path === '/graphql') return Response.json({ data: { repository: { mergeQueue: null } } });
      }
      if (method === 'GET') {
        if (settledBackoff && path === `/repos/${github.repo}`) {
          return new Response('unavailable', { status: 503, headers: { 'Retry-After': '90' } });
        }
        assert.equal(path, `/repos/${github.repo}/pulls/${pr.number}`);
        pullReads++;
        const reserve = (admissionReserve && approvalChecks === 0) || (evaluationReserve && pullReads === 1);
        return Response.json(pr, { headers: reserve ? reserveHeaders : {} });
      }
      assert.equal(method, 'PATCH');
      const checkId = lost.check_run_id + (secondOnly && patches === 2 ? 100 : 0);
      assert.equal(new URL(url).pathname, `/repos/${github.repo}/check-runs/${checkId}`);
      const check = JSON.parse(body);
      assert.deepEqual([check.status, check.conclusion, check.output.summary], ['completed', 'failure', 'runner_lost']);
      if (++patches === 1) {
        started.resolve();
        await unavailable.promise;
        if (!settledWithBudgetHold) return new Response('unavailable', {
          status: 503, headers: backoff ? { 'Retry-After': shortBackoff ? '20' : '90' } : {},
        });
      }
      terminalSettled = true;
      return Response.json({ id: checkId }, { headers: approvalReserve ? reserveHeaders : {} });
    } });
  github.cachedToken = { token: 'fixture-token', expiresAt: f.scheduler.now() + 3600000 };
  const terminal = new Publisher({ github, store: f.store, now: f.scheduler.now });
  const publishOther = f.scheduler.publisher.terminal.bind(f.scheduler.publisher);
  f.scheduler.publisher.terminal = (row, ...args) => row.id === lost.id
    ? terminal.terminal(row, ...args)
    : publishOther(row, ...args);
  await f.scheduler.poll(lost);
  const drain = f.scheduler.runnerLossDrain;
  const deliver = () => {
    f.store.receiveDelivery('during-terminal', 'pull_request',
      minimalPayload({ repository: { full_name: github.repo }, action: 'synchronize', pull_request: pr }), f.scheduler.now());
    return f.scheduler.processDelivery('during-terminal');
  };
  const makeGate = (store) => {
    const gate = new ApprovalGate({ github, store, now: f.scheduler.now });
    gate.evaluate = async (_event, _payload, { onComplete }) => { approvalChecks++; onComplete?.(); };
    return gate;
  };
  const queueExplicit = async () => {
    pr.user = { id: 42, login: 'author', type: 'User' };
    f.store.receiveDelivery('after-terminal-comment', 'issue_comment', minimalPayload({
      repository: { full_name: github.repo }, action: 'created', issue: { number: pr.number, pull_request: true },
      comment: { id: 901, body: '/rereview', created_at: new Date(f.scheduler.now()).toISOString(), user: pr.user },
    }), f.scheduler.now());
    await f.scheduler.processDelivery('after-terminal-comment');
    const review = f.store.active(pr.number);
    assert.equal(review.reason, 'comment_rereview');
    return review;
  };
  let explicit;
  try {
    await started.promise;
    if (scenario === 'explicit-first') explicit = await queueExplicit();
    if (!backoff) await deliver();
    assert.equal(f.store.active(pr.number)?.id, explicit?.id, 'cannot queue a review while the terminal check is in flight');
    if (explicit) assert.equal(f.store.review(explicit.id).due_at, explicit.due_at, 'intake cannot delay an earlier /rereview');
    if (settledBackoff) {
      await assert.rejects(github.request('GET', `/repos/${github.repo}`, undefined, undefined, { retryServerErrors: false }), /503/);
      assert.equal(budget.serverBackoffActive(), true);
    }
  } finally {
    unavailable.resolve();
    await drain;
  }
  if (!backoff) {
    const delivery = f.store.get("SELECT attempts FROM deliveries WHERE id='during-terminal'");
    assert.equal(delivery.attempts, 0, 'O: the independent terminal PATCH never spends a delivery retry');
  }
  if (settledWithBudgetHold) {
    assert.equal(f.store.review(lost.id).reason, 'runner_lost', 'the dispatched PATCH settled');
    let gate;
    if (evaluationReserve) {
      f.store.run(`INSERT INTO approval_gate_heads(app_id,repo,head_sha,check_run_id,conclusion,origin)
        VALUES(?,?,?,?,'success','ordinary')`, github.appId, github.repo, lost.head_sha, existingGate.id);
      gate = new ApprovalGate({ github, store: f.store, now: f.scheduler.now, reviewer });
    } else {
      gate = makeGate(f.store);
    }
    Object.assign(f.scheduler, { github, approvalGate: gate });
    for (const elapsed of [15000, 30000, 45000, 60000, 75000]) {
      f.setNow(lostAt + elapsed);
      await f.scheduler.retryReceivedNow();
    }
    assert.equal(approvalChecks, admissionReserve ? 1 : 0);
    const held = f.store.get("SELECT state,attempts FROM deliveries WHERE id='during-terminal'");
    assert.deepEqual([held.state, held.attempts], ['received', 0], 'local refusal cannot spend delivery attempts');
    assert.equal(f.store.active(pr.number), undefined);
    if (evaluationReserve) assert.deepEqual([pullReads, reviewerReads, gateWrites], [1, 0, []]);
    f.setNow(lostAt + 90000);
    await f.scheduler.retryReceivedNow();
    if (evaluationReserve) {
      assert.equal(reviewerReads, 1, 'the real gate evaluated after the reserve cleared');
      assert.deepEqual(gateWrites, ['failure'], 'fresh evaluation did not retain the old approval');
    } else {
      assert.equal(approvalChecks, admissionReserve ? 2 : 1, 'fresh approval ran after the reserve cleared');
    }
    const fresh = f.store.active(pr.number);
    assert.deepEqual(fresh && [fresh.reason, fresh.attempt, fresh.head_sha], ['synchronize', 1, lost.head_sha]);
    return;
  }
  if (backoff) {
    assert.equal(budget.serverBackoffActive(), true, 'the PATCH and approval gate share one budget');
    Object.assign(f.scheduler, { github, approvalGate: makeGate(f.store) });
    // Intake may fail locally; approval and admission must still recover on replay.
    await Promise.allSettled([deliver()]);
    f.setNow(lostAt + 15000);
    await f.scheduler.retryReceivedNow();
    assert.equal(approvalChecks, 0, 'approval read is blocked during Retry-After');
    f.setNow(lostAt + 30000);
    await f.scheduler.retryReceivedNow();
    assert.equal(approvalChecks, shortBackoff ? 1 : 0, 'approval retries before the terminal write settles');
    assert.equal(f.store.active(pr.number), undefined);
  }

  const pending = f.store.review(lost.id);
  const settleAt = lostAt + (backoff && !shortBackoff ? 90000 : 60000);
  assert.deepEqual([patches, pending.reason, pending.due_at], [1, 'runner_lost_terminal_pending', lostAt + 60000]);
  let secondTerminal;
  if (secondOnly || scenario === 'explicit-after-second-terminal') {
    const row = f.store.enqueue({ pr: pr.number, head_sha: lost.head_sha, base_ref: 'main',
      reason: 'runner_lost', attempt: 2, due: settleAt + 60000 }, f.scheduler.now());
    secondTerminal = f.store.update(row.id, { status: 'failed', reason: 'runner_lost_terminal_pending',
      check_run_id: lost.check_run_id + 100, conclusion: 'failure' });
    if (secondHidden) {
      const newer = await queueExplicit();
      await f.scheduler.fail(newer, 'mirror_timeout');
      assert.equal(f.store.review(newer.id).status, 'failed');
    }
  }
  if (scenario.startsWith('explicit-') && !explicit) {
    f.setNow(lostAt + 1000);
    explicit = await queueExplicit();
    if (scenario.startsWith('explicit-churn')) {
      await f.scheduler.start(explicit);
      const running = f.store.review(explicit.id);
      assert.equal(running.status, 'running');
      await f.scheduler.fail(running, 'pr_context_changed', true);
      explicit = f.store.active(pr.number);
      assert.deepEqual([explicit?.reason, explicit?.attempt], ['pr_context_changed', 2]);
      if (scenario === 'explicit-churn-completed') {
        explicit = f.store.update(explicit.id, { status: 'completed', conclusion: 'failure', finished_at: f.scheduler.now() });
      } else if (scenario === 'explicit-churn-unconfirmed') {
        await f.scheduler.fail(explicit, 'queued_check_unconfirmed');
        explicit = f.store.review(explicit.id);
      }
    } else if (scenario === 'explicit-completed') {
      explicit = f.store.update(explicit.id, { status: 'completed', conclusion: 'failure', finished_at: f.scheduler.now() });
    }
  }
  const reopened = new Store(join(f.root, 'state.sqlite'));
  t.after(() => reopened.close());
  const recoveredTerminal = new Publisher({ github, store: reopened, now: f.scheduler.now });
  const restarted = new Scheduler({
    store: reopened, github: backoff ? github : f.github, now: f.scheduler.now, concurrency: 0,
    approvalGate: backoff ? makeGate(reopened) : undefined,
    publisher: {
      terminal: recoveredTerminal.terminal.bind(recoveredTerminal),
      queued: async row => {
        assert.equal(terminalSettled, true);
        return reopened.update(row.id, { check_run_id: row.id + 10 });
      },
    },
  });
  for (const remaining of [45000, 30000, 15000]) {
    if (settleAt - remaining < f.scheduler.now()) continue;
    f.setNow(settleAt - remaining);
    await restarted.retryReceivedNow();
    assert.equal(reopened.active(pr.number)?.id, explicit?.status === 'queued' ? explicit.id : undefined,
      '503 must not admit an automatic replacement');
    if (explicit) {
      assert.equal(reopened.review(explicit.id).due_at, explicit.due_at, 'held synchronize cannot delay /rereview');
      assert.notEqual(reopened.get("SELECT state FROM deliveries WHERE id='during-terminal'").state, 'processed',
        'a later review does not settle this delivery’s terminal check');
    }
  }
  if (stale) pr.head = { ...pr.head, sha: sha('b') };
  f.setNow(settleAt);
  await restarted.recover();
  await restarted.runnerLossDrain;
  f.setNow(settleAt + 15000);
  await restarted.retryReceivedNow();
 
  assert.equal(patches, 2);
  if (secondOnly) {
    const saved = reopened.get("SELECT state,terminal_review_id FROM deliveries WHERE id='during-terminal'");
    assert.deepEqual([saved.state, saved.terminal_review_id], ['received', lost.id], 'B cannot consume or rebind the held delivery');
    assert.equal(reopened.active(pr.number), undefined);
    const secondDue = reopened.review(secondTerminal.id).due_at;
    for (let now = settleAt + 15000; now < secondDue; now += 15000) {
      f.setNow(now);
      await restarted.retryReceivedNow();
    }
    f.setNow(secondDue);
    await restarted.recover();
    await restarted.runnerLossDrain;
    f.setNow(secondDue + 15000);
    await restarted.retryReceivedNow();
    assert.equal(patches, 3);
    assert.equal(reopened.review(secondTerminal.id).reason, 'runner_lost');
  }
  if (shortBackoff) assert.equal(approvalChecks, 2, 'fresh approval must run again before replayed admission');
  else if (backoff) assert.ok(approvalChecks > 0, 'approval must run before replayed admission');
  assert.equal(reopened.review(lost.id).reason, 'runner_lost');
  const fresh = reopened.active(pr.number);
  if (explicit) {
    assert.equal(reopened.review(explicit.id).due_at, explicit.due_at);
    assert.equal(fresh?.id, explicit.status === 'queued' ? explicit.id : undefined);
  } else {
    assert.deepEqual(fresh && [fresh.reason, fresh.attempt, fresh.head_sha],
      stale ? undefined : ['synchronize', 1, lost.head_sha]);
  }
  const delivery = reopened.get("SELECT state,terminal_review_id FROM deliveries WHERE id='during-terminal'");
  assert.equal(delivery.state, 'processed');
  if (secondTerminal) {
    if (!secondOnly) assert.equal(reopened.review(secondTerminal.id).reason, 'runner_lost_terminal_pending');
    assert.equal(delivery.terminal_review_id, lost.id, 'a newer terminal check cannot replace the original binding');
  }
}

test('changed patch disables the prior arm before starting full closure', async (t) => {
  const f = await fixture(t); const order = [];
  f.scheduler.approval = { disable: async () => order.push('disable') };
  f.scheduler.mirror.carry = async () => null;
  f.scheduler.mirror.prepare = async () => { order.push('review'); return { base_sha: sha('d') }; };
  const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'synchronize' });
  await f.scheduler.start(row);
  assert.deepEqual(order, ['disable', 'review']);
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
});

test('a lost runner execution retry still gets one independent ambiguity re-review', async (t) => {
  const f = await fixture(t);
  const first = publicationRow(f);
  f.scheduler.fetch = async () => ({ status: 404 });
  await f.scheduler.poll(f.store.update(first.id, { run_id: '1-cccccccccccc-12345678' }));
  const retry = f.store.active(1);
  assert.equal(retry.attempt, 2); assert.equal(retry.ambiguous_rereviews, 0);
  f.scheduler.verdict.evaluate = async () => ({ decision: 'ambiguous', model: 'jev-1.13.0' });
  f.scheduler.publisher.completed = async () => 'neutral';
  const running = f.store.update(retry.id, { status: 'running' }), report = verdictReport(f);
  f.store.publicationIntent(running, report);
  await f.scheduler.publishNow(running, report);
  const fresh = f.store.active(1);
  assert.equal(fresh.reason, 'ambiguous_rereview'); assert.equal(fresh.attempt, 1);
  assert.equal(fresh.ambiguous_rereviews, 1);
  f.store.update(fresh.id, { status: 'running', run_id: '3-cccccccccccc-12345678' });
  await f.scheduler.recover();
  const resumed = f.store.active(1);
  assert.equal(resumed.attempt, 2); assert.equal(resumed.ambiguous_rereviews, 1);
  const closureRow = f.store.update(resumed.id, { status: 'running' }), closure = verdictReport(f);
  f.store.publicationIntent(closureRow, closure);
  await f.scheduler.publishNow(closureRow, closure);
  assert.equal(f.store.active(1), undefined); assert.equal(closure.waitingForHuman, true);
});

for (const wireRefusal of [false, true]) {
  test(`bound legacy synchronize ${wireRefusal ? 'charges a returned 429' : 'survives a rate window opening mid-tick'}`, async (t) => {
    const f = await fixture(t, { mergeLaneEnabled: false, concurrency: 0 });
    const { pr } = nativeApprovalFixture(f);
    const lost = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main',
      attempt: 2, reason: 'runner_lost', due: 0 }, f.scheduler.now());
    f.store.update(lost.id, { status: 'failed', reason: 'runner_lost_terminal_pending' });
    f.store.receiveDelivery('bound', 'pull_request', minimalPayload({
      action: 'synchronize', repository: { full_name: f.github.repo }, pull_request: pr,
    }), f.scheduler.now());
    await f.scheduler.processDelivery('bound');
    f.store.update(lost.id, { reason: 'runner_lost' });
    if (!wireRefusal) {
      const native = rerequestPayload(f);
      native.check_run.head_sha = sha('b');
      f.store.receiveDelivery('unrelated-native', 'check_run', native, f.scheduler.now(), f.github.appId);
      f.store.bindRerequest(f.store.get("SELECT id FROM rerequests WHERE delivery_id='unrelated-native'").id, 2, { verified: true });
    }
    let limitedRequests = 0, boundRequests = 0;
    const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const github = new GitHubApp({ repo: f.github.repo, appId: f.github.appId, now: f.scheduler.now, privateKey,
      fetchImpl: async (url, { method }) => {
        assert.equal(method, 'GET');
        const path = new URL(url).pathname;
        const isBound = path === `/repos/${f.github.repo}/pulls/${pr.number}`;
        assert.ok(isBound || path === `/repos/${f.github.repo}/pulls/2`);
        if (isBound) boundRequests++;
        if (wireRefusal === isBound && limitedRequests++ < 3) {
          return Response.json({}, { status: 429, headers: { 'Retry-After': '10' } });
        }
        return Response.json(isBound ? pr : { state: 'closed' });
      } });
    github.cachedToken = { token: 'fixture-token', expiresAt: f.scheduler.now() + 3600000 };
    f.scheduler.github = github;
    for (const elapsed of [15000, 60000, 120000, 240000]) {
      f.setNow(f.scheduler.now() + elapsed);
      f.scheduler.lastReconcileAt = f.scheduler.now();
      await f.scheduler.tickNow();
    }
    const delivery = f.store.get("SELECT state,attempts FROM deliveries WHERE id='bound'");
    assert.deepEqual([delivery.state, delivery.attempts, boundRequests],
      wireRefusal ? ['received', 3, 3] : ['processed', 0, 1]);
    const replacement = f.store.active(pr.number);
    assert.deepEqual(replacement && [replacement.reason, replacement.attempt],
      wireRefusal ? undefined : ['synchronize', 1]);
  });
}

test('bound synchronize caps dispatched approval 429s while its terminal check is pending', async (t) => {
  const f = await fixture(t);
  const { pr } = nativeApprovalFixture(f);
  const start = f.scheduler.now();
  const lost = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main',
    attempt: 2, reason: 'runner_lost', due: start }, start);
  f.store.update(lost.id, { status: 'failed', reason: 'runner_lost_terminal_pending' });

  const dispatchedAt = [];
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const budget = new GitHubBudget({ store: f.store, scope: 'held-approval', now: f.scheduler.now });
  const github = new GitHubApp({ repo: f.github.repo, appId: f.github.appId, now: f.scheduler.now, privateKey, budget,
    fetchImpl: async (url, { method }) => {
      assert.equal(method, 'GET');
      assert.equal(new URL(url).pathname, `/repos/${f.github.repo}/pulls/${pr.number}`);
      dispatchedAt.push(f.scheduler.now() - start);
      return Response.json({}, { status: 429, headers: { 'Retry-After': '60' } });
    } });
  github.cachedToken = { token: 'fixture-token', expiresAt: start + 3600000 };
  Object.assign(f.scheduler, { github, approvalGate: new ApprovalGate({ github, store: f.store, now: f.scheduler.now }) });
  f.store.receiveDelivery('bound', 'pull_request', minimalPayload({
    action: 'synchronize', repository: { full_name: github.repo }, pull_request: pr,
  }), start);
  await assert.rejects(f.scheduler.processDelivery('bound'));
  for (let elapsed = 15000; elapsed <= 240000; elapsed += 15000) {
    f.setNow(start + elapsed);
    await f.scheduler.retryReceivedNow();
  }
  assert.deepEqual(dispatchedAt, [0, 60000, 120000]);
  const delivery = f.store.get("SELECT state,attempts,terminal_review_id FROM deliveries WHERE id='bound'");
  assert.deepEqual([delivery.state, delivery.attempts, delivery.terminal_review_id], ['received', 3, lost.id]);
  assert.equal(f.store.review(lost.id).reason, 'runner_lost_terminal_pending');
  assert.equal(f.store.active(pr.number), undefined);
});

test('bound replay accounts for wire and no-wire failures at each GitHub step', async (t) => {
  const cases = [
    { name: 'A: cold installation GET before locally refused re-admission', method: 'GET',
      suffix: '/installation', status: 503, held: true, cold: true },
    { name: 'A: invalid access-token receipt', method: 'POST', path: '/app/installations/42/access_tokens',
      status: 201, invalid: {}, held: true, cold: true },
    { name: 'B: approval PR GET', method: 'GET', suffix: '/pulls/1', held: true },
    { name: 'C: approval reviewer identity GET', method: 'GET', path: '/users/example-review%5Bbot%5D', held: true },
    { name: 'D: hold evaluation live PR GET', method: 'GET', suffix: '/pulls/1', ordinal: 2, held: true, approved: true },
    { name: 'D: approval reviews GET', method: 'GET', suffix: '/pulls/1/reviews', held: true },
    { name: 'E: shared-head PR list GET', method: 'GET', suffix: '/pulls', held: true, approved: true },
    { name: 'E: shared-head PR membership repeats across pages', method: 'GET', suffix: '/pulls',
      ordinal: 2, duplicatePull: true, status: 200, held: true, approved: true, queue: true },
    { name: 'B: SQLite revocation fault survives initial local refusal', method: 'GET', suffix: '/pulls/1',
      localOnly: true, cleanupFault: true, held: true },
    { name: 'F: approval queue GraphQL execution error before successful fallback', method: 'POST',
      path: '/graphql', queue: true, status: 200, invalid: { errors: [{ message: 'Queue read failed' }] }, held: true, approved: true },
    { name: 'F: invalid GraphQL queue page', method: 'POST', path: '/graphql', queue: true,
      status: 200, invalid: { data: {} }, held: true, approved: true },
    { name: 'F: queue disappeared on page two before a successful fallback', method: 'POST', path: '/graphql',
      ordinal: 2, queue: true, pageTwo: true, status: 200, held: true, approved: true,
      invalid: { data: { repository: { mergeQueue: null } } } },
    { name: 'local SQLite provenance fault surfaces after successful denial', method: 'POST', path: '/graphql',
      status: 200, held: true, approved: true, persistenceFault: true,
      invalid: { data: { repository: { mergeQueue: null } } } },
    { name: 'G: approval check discovery GET', method: 'GET', suffix: `/commits/${sha('c')}/check-runs`, held: true, coldGate: true },
    { name: 'H: approval check POST', method: 'POST', suffix: '/check-runs', held: true, coldGate: true },
    { name: 'H: approval denial PATCH', method: 'PATCH', suffix: '/check-runs/700', held: true },
    { name: 'I: admission PR GET', method: 'GET', suffix: '/pulls/1' },
    { name: 'I: invalid admission PR response', method: 'GET', suffix: '/pulls/1', status: 200, invalid: {} },
    { name: 'J: disarm PR GET', method: 'GET', suffix: '/pulls/1', ordinal: 2, disarm: true },
    { name: 'J: disarm GraphQL mutation', method: 'POST', path: '/graphql', disarm: true },
    { name: 'J: disarm confirming PR GET', method: 'GET', suffix: '/pulls/1', ordinal: 3, disarm: true },
    { name: 'K: superseded review terminal PATCH', method: 'PATCH', suffix: '/check-runs/701', supersede: true },
    { name: 'K: superseded check discovery GET', method: 'GET', suffix: `/commits/${sha('b')}/check-runs`, discover: true },
    { name: 'L: guarded publication PR GET', method: 'GET', suffix: '/pulls/1', ordinal: 2 },
    { name: 'M: queued check discovery GET', method: 'GET', suffix: `/commits/${sha('c')}/check-runs` },
    { name: 'N: queued check POST', method: 'POST', suffix: '/check-runs' },
    { name: 'N: queued check POST before a locally refused guard GET', method: 'POST', suffix: '/check-runs', status: 503 },
    { name: 'N: truncated queued POST before a locally refused guard GET', method: 'POST',
      suffix: '/check-runs', status: 201, truncated: true },
  ];
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  for (const step of cases) for (const wire of step.localOnly ? [false] : step.status ? [true] : [false, true]) {
    await t.test(`${step.name}: ${wire ? `returned ${step.status ?? 429}` : 'local reserve refusal'}`, async (t) => {
      const f = await fixture(t, { mergeLaneEnabled: Boolean(step.disarm) });
      const native = nativeApprovalFixture(f);
      const { pr } = native;
      Object.assign(pr, { body: step.approved ? '- [x] Gate: owner sign-off' : '', labels: [] });
      const now = f.scheduler.now;
      if (step.disarm) armReceipt(f, native);
      const lost = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main',
        attempt: 2, reason: 'runner_lost', due: now() }, now());
      f.store.update(lost.id, { status: 'failed', reason: 'runner_lost_terminal_pending' });
      f.store.receiveDelivery('bound', 'pull_request', minimalPayload({
        action: 'synchronize', repository: { full_name: f.github.repo }, pull_request: pr,
      }), now());

      if (!step.held) {
        await f.scheduler.processDelivery('bound');
        f.store.update(lost.id, { reason: 'runner_lost' });
      }
      if (step.supersede || step.discover) {
        const old = f.store.enqueue({ pr: pr.number, head_sha: sha('b'), base_ref: 'main',
          reason: 'synchronize', due: now() }, now());
        if (step.discover) f.store.update(old.id, { check_external_id: 'check:previous-head' });
        else f.store.update(old.id, { check_run_id: 701 });
      }
      if (step.held && !step.coldGate) f.store.run(`INSERT INTO approval_gate_heads(app_id,repo,head_sha,check_run_id,conclusion,origin)
        VALUES(?,?,?,700,'success','ordinary')`, f.github.appId, f.github.repo, pr.head.sha);
      if (step.persistenceFault) f.store.run(`CREATE TRIGGER fail_provenance BEFORE INSERT ON approval_gate_heads
        WHEN NEW.dependencies_json IS NOT NULL
        BEGIN SELECT RAISE(ABORT, 'fixture provenance write failed'); END`);

      if (step.cleanupFault) f.store.run(`CREATE TRIGGER fail_revocation BEFORE UPDATE OF check_run_id ON approval_gate_heads
        WHEN NEW.check_run_id IS NULL
        BEGIN SELECT RAISE(ABORT, 'fixture revocation write failed'); END`);

      const budget = new GitHubBudget({ store: f.store, scope: 'bound-steps', now });
      const target = step.path ?? `/repos/${f.github.repo}${step.suffix}`;
      let targeted = false, wireCalls = 0, wireMatches = 0, requestMatches = 0, laterGuardReads = 0, laterGraphqlReads = 0;
      const gateWrites = [];
      const github = new GitHubApp({ repo: f.github.repo, appId: f.github.appId, privateKey, now, budget,
        fetchImpl: async (url, { method, body }) => {
          const path = new URL(url).pathname;
          if (method === step.method && path === target && ++wireMatches === (step.ordinal ?? 1)) {
            wireCalls++;
            if (step.truncated) return new Response('{"id":', { status: 201, headers: {
              'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '1',
              'x-ratelimit-reset': String((now() + 60000) / 1000),
            } });
            if (step.duplicatePull) {
              assert.equal(new URL(url).searchParams.get('page'), '2');
              return Response.json([pr]);
            }
            if (step.invalid) {
              if (step.pageTwo) assert.equal(JSON.parse(body).variables.after, 'fixture-page-two');
              return Response.json(step.invalid, { status: step.status });
            }
            return Response.json({}, { status: step.status ?? 429, headers: { 'Retry-After': '60' } });
          }
          if ((step.status === 503 || step.truncated) && wireCalls && path.endsWith('/pulls/1')) {
            assert.fail('PR guard GET escaped shared budget');
          }
          if (path.endsWith('/installation')) return Response.json({ id: 42 });
          if (path === `/repos/${f.github.repo}/pulls/1`) return Response.json(pr);
          if (path === `/repos/${f.github.repo}/pulls` && step.approved) {
            if (step.duplicatePull) {
              assert.equal(new URL(url).searchParams.get('page'), '1');
              return Response.json([pr, ...Array.from({ length: 99 }, (_, i) => ({
                number: i + 2, head: { sha: sha('b') }, base: { ref: 'main' },
              }))]);
            }
            return Response.json([pr]);
          }
          if (path.endsWith('/pulls/1/reviews')) return Response.json(step.approved ? [{
            id: 1, user: { ...botUser, html_url: 'https://github.com/apps/example-review' }, state: 'APPROVED',
            commit_id: pr.head.sha, submitted_at: '2026-11-12T12:00:00Z',
          }] : []);
          if (path === '/graphql') {
            if (step.disarm) {
              pr.auto_merge = null;
              return Response.json({ data: { disablePullRequestAutoMerge: { pullRequest: { id: pr.node_id } } } });
            }
            if (step.pageTwo && !wireCalls) {
              assert.equal(JSON.parse(body).variables.after, null);
              return Response.json({ data: { repository: { mergeQueue: { entries: {
                totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 'fixture-page-two' },
                nodes: [{ position: 1, state: 'QUEUED', pullRequest: { number: 2, headRefOid: sha('b') } }],
              } } } } });
            }
            if (step.queue && wireCalls) {
              assert.equal(JSON.parse(body).variables.after, null, 'fallback starts a fresh complete scan');
              laterGraphqlReads++;
            }
            return Response.json({ data: { repository: { mergeQueue: null } } });
          }
          if (path.startsWith('/users/')) return Response.json({ ...botUser, html_url: 'https://github.com/apps/example-review' });
          if (method === 'GET' && path.includes('/commits/') && path.endsWith('/check-runs')) return Response.json({ check_runs: [] });
          if (path === `/repos/${f.github.repo}/check-runs/700`) {
            const update = JSON.parse(body);
            gateWrites.push(update.conclusion);
            return Response.json({ ...update, id: 700, head_sha: pr.head.sha, app: { id: github.appId } });
          }
          throw new Error(`Unexpected fixture request: ${method} ${path}`);
        }, sleep: async () => {} });
      if (!step.cold) github.cachedToken = { token: 'fixture-token', expiresAt: now() + 3600000 };
      const request = github.request.bind(github);
      github.request = (method, path, body, guard, options) => {
        if (!step.cold && (step.status === 503 || step.truncated) && wireCalls && method === 'GET' && path.endsWith('/pulls/1')) {
          return request(method, path, body, guard, options).catch(error => {
            if (error.serverBackoff || error.reason === 'github_core_reserve') {
              assert.equal(f.store.get("SELECT attempts FROM deliveries WHERE id='bound'").attempts, 1,
                'the POST failure charged before the fallback guard');
              laterGuardReads++;
            }
            throw error;
          });
        }
        if (method !== step.method || path.split('?')[0] !== target || ++requestMatches !== (step.ordinal ?? 1)) {
          return request(method, path, body, guard, options);
        }
        targeted = true;
        if (wire) return request(method, path, body, guard, options);
        return request(method, path, body, async (phase) => {
          await guard?.(phase);
          if (phase === 'before_send') budget.settle(budget.reserve('review'), { headers: new Headers({
            'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '1',
            'x-ratelimit-reset': String((now() + 60000) / 1000),
          }) });
        }, options);
      };
      Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store, now }),
        approval: step.disarm ? new Approval({ github, store: f.store, now, mode: 'approve', mergeLaneEnabled: true }) : undefined,
        approvalGate: step.held ? new ApprovalGate({ github, store: f.store, now,
          reviewer: { ...botUser, html_url: 'https://github.com/apps/example-review' } }) : undefined });
      f.setNow(now() + 15000);
      if (step.persistenceFault || step.cleanupFault) {
        await assert.rejects(f.scheduler.processDelivery('bound'), {
          code: 'ERR_SQLITE_ERROR',
          message: step.cleanupFault ? 'fixture revocation write failed' : 'fixture provenance write failed',
        });
        assert.deepEqual(gateWrites, step.cleanupFault ? [] : ['failure']);
      } else if (step.held) await Promise.allSettled([f.scheduler.processDelivery('bound')]);
      else await f.scheduler.retryReceivedNow();

      assert.equal(step.cold ? wireCalls > 0 : targeted, true, 'the selected production call was reached');
      assert.equal(wireCalls, Number(wire));
      if (!step.cold && (step.status === 503 || step.truncated)) {
        assert.ok(laterGuardReads > 0, 'the POST response caused a no-wire guard GET refusal');
      }
      if (step.queue) assert.ok(laterGraphqlReads > 0, 'the GraphQL fallback succeeded');
      if (step.pageTwo || step.duplicatePull) assert.deepEqual(gateWrites, ['failure']);
      if (step.supersede || step.discover) {
        assert.equal(f.store.active(pr.number), undefined, 'supersede failure cannot admit a replacement');
        assert.equal(f.store.get('SELECT count(*) AS n FROM reviews WHERE pr=? AND head_sha=?',
          pr.number, pr.head.sha).n, 1, 'no second review row for the bound head');
      }
      const delivery = f.store.get("SELECT state,attempts,terminal_review_id,held_approval_done FROM deliveries WHERE id='bound'");
      assert.deepEqual([delivery.state, delivery.attempts, delivery.terminal_review_id],
        ['received', Number(wire && !step.persistenceFault), lost.id]);
      if (step.held) {
        assert.equal(delivery.held_approval_done, 0);
        assert.equal(f.store.active(pr.number), undefined);
      }
    });
  }
});

test('K: cancellation joins blocked queued publication without admitting or charging a replacement', async (t) => {
  const f = await fixture(t, { mergeLaneEnabled: false });
  const { pr } = nativeApprovalFixture(f);
  const now = f.scheduler.now;
  const lost = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main',
    attempt: 2, reason: 'runner_lost', due: now() }, now());
  f.store.update(lost.id, { status: 'failed', reason: 'runner_lost_terminal_pending' });
  f.store.receiveDelivery('bound', 'pull_request', minimalPayload({
    action: 'synchronize', repository: { full_name: f.github.repo }, pull_request: pr,
  }), now());
  await f.scheduler.processDelivery('bound');
  f.store.update(lost.id, { reason: 'runner_lost' });
  const old = f.store.enqueue({ pr: pr.number, head_sha: sha('b'), base_ref: 'main',
    reason: 'synchronize', due: now() }, now());
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const guardStarted = Promise.withResolvers();
  const failGuard = Promise.withResolvers();
  const cancelling = Promise.withResolvers();
  const calls = [];
  const github = new GitHubApp({ repo: f.github.repo, appId: f.github.appId, privateKey, now,
    fetchImpl: async (url, { method }) => {
      const path = new URL(url).pathname;
      calls.push(`${method} ${path}`);
      if (path.endsWith('/owner-guard')) {
        guardStarted.resolve();
        await failGuard.promise;
        throw new Error('fixture owner transport failure');
      }
      if (path.endsWith('/pulls/1')) return Response.json(pr);
      if (path.includes('/commits/')) return Response.json({ check_runs: [] });
      return Response.json({ id: 703 });
    } });
  github.cachedToken = { token: 'fixture-token', expiresAt: now() + 3600000 };
  const publisher = new Publisher({ github, store: f.store, now });
  Object.assign(f.scheduler, { github, publisher });
  const finishCancellation = f.scheduler.finishCancellationTerminal.bind(f.scheduler);
  t.mock.method(f.scheduler, 'finishCancellationTerminal', (...args) => {
    cancelling.resolve();
    return finishCancellation(...args);
  });
  const owner = assert.rejects(publisher.queued(old, () => github.request('GET', '/owner-guard')));
  await guardStarted.promise;
  f.setNow(now() + 15000);
  const replay = f.scheduler.retryReceivedNow();
  try {
    await cancelling.promise;
  } finally { failGuard.resolve(); }
  await Promise.all([owner, replay]);
  const delivery = () => f.store.get("SELECT state,attempts FROM deliveries WHERE id='bound'");
  assert.deepEqual({ ...delivery() }, { state: 'received', attempts: 0 });
  assert.equal(f.store.active(pr.number), undefined);
  assert.equal(calls.some((call) => call.startsWith('POST')), false);

  f.setNow(now() + 15000);
  await f.scheduler.retryReceivedNow();
  assert.deepEqual({ ...delivery() }, { state: 'processed', attempts: 0 });
  assert.equal(f.store.active(pr.number).check_run_id, 703);
});

test('bound replay joins the in-progress PATCH without spending the owner’s retry', async (t) => {
  const f = await fixture(t, { mergeLaneEnabled: false });
  const { pr } = nativeApprovalFixture(f);
  const now = f.scheduler.now;
  const lost = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main',
    attempt: 2, reason: 'runner_lost', due: now() }, now());
  f.store.update(lost.id, { status: 'failed', reason: 'runner_lost_terminal_pending' });
  f.store.receiveDelivery('bound', 'pull_request', minimalPayload({
    action: 'synchronize', repository: { full_name: f.github.repo }, pull_request: pr,
  }), now());
  await f.scheduler.processDelivery('bound');
  f.store.update(lost.id, { reason: 'runner_lost' });

  const other = { ...pr, head: { ...pr.head, sha: sha('b') } };
  let live = other;
  const old = f.store.enqueue({ pr: pr.number, head_sha: other.head.sha, base_ref: 'main',
    reason: 'opened', due: now() }, now());
  f.store.update(old.id, { check_run_id: 701 });
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), cancelling = Promise.withResolvers();
  const mutations = [];
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const github = new GitHubApp({ repo: f.github.repo, appId: f.github.appId, privateKey, now,
    fetchImpl: async (url, { method, body }) => {
      const path = new URL(url).pathname;
      if (method === 'GET' && path.endsWith('/pulls/1')) return Response.json(live);
      if (method === 'GET' && path.includes('/commits/')) return Response.json({ check_runs: [] });
      const { status, conclusion } = JSON.parse(body);
      mutations.push([method, status, conclusion]);
      if (status === 'in_progress') {
        entered.resolve();
        await release.promise;
        throw new Error('fixture in-progress transport failure');
      }
      return Response.json({ id: 702 });
    } });
  github.cachedToken = { token: 'fixture-token', expiresAt: now() + 3600000 };
  Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store, now }) });
  const finishCancellation = f.scheduler.finishCancellationTerminal.bind(f.scheduler);
  t.mock.method(f.scheduler, 'finishCancellationTerminal', (...args) => {
    cancelling.resolve();
    return finishCancellation(...args);
  });
  const owner = assert.rejects(f.scheduler.start(f.store.review(old.id)));
  await Promise.race([entered.promise, owner.then(() => assert.fail('start did not dispatch the PATCH'))]);
  live = pr;
  f.setNow(now() + 15000);
  const replay = f.scheduler.processDelivery('bound');
  try {
    await Promise.race([cancelling.promise, replay.then(() => assert.fail('replay did not cancel the old review'))]);
  } finally { release.resolve(); }
  await Promise.all([owner, replay]);
  const delivery = () => f.store.get("SELECT state,attempts FROM deliveries WHERE id='bound'");
  assert.deepEqual({ ...delivery() }, { state: 'received', attempts: 0 });
  assert.equal(f.store.active(pr.number), undefined);
  assert.deepEqual(mutations, [['PATCH', 'in_progress', undefined], ['PATCH', 'completed', 'cancelled']]);

  f.setNow(now() + 15000);
  await f.scheduler.retryReceivedNow();
  assert.deepEqual({ ...delivery() }, { state: 'processed', attempts: 0 });
  assert.equal(f.store.active(pr.number).check_run_id, 702);
});

test('bound replay waits for a superseded cancellation deadline before admitting a replacement', async (t) => {
  const f = await fixture(t, { mergeLaneEnabled: false });
  const { pr } = nativeApprovalFixture(f);
  const now = f.scheduler.now;
  const lost = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main',
    attempt: 2, reason: 'runner_lost', due: now() }, now());
  f.store.update(lost.id, { status: 'failed', reason: 'runner_lost_terminal_pending' });
  f.store.receiveDelivery('bound', 'pull_request', minimalPayload({
    action: 'synchronize', repository: { full_name: f.github.repo }, pull_request: pr,
  }), now());
  await f.scheduler.processDelivery('bound');
  f.store.update(lost.id, { reason: 'runner_lost' });
  const old = f.store.enqueue({ pr: pr.number, head_sha: sha('b'), base_ref: 'main',
    reason: 'synchronize', due: now() }, now());
  f.store.update(old.id, { status: 'running', run_id: 'old', check_run_id: 700 });
  const deadline = now() + 60000;
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const writes = [];
  const github = new GitHubApp({ repo: f.github.repo, appId: f.github.appId, privateKey, now,
    fetchImpl: async (url, { method }) => {
      const path = new URL(url).pathname;
      if (path.endsWith('/pulls/1')) return Response.json(pr);
      if (path.endsWith('/unrelated-read')) return new Response('limited', {
        status: 429, headers: { 'Retry-After': String((deadline - now()) / 1000) },
      });
      if (method === 'GET' && path.includes('/commits/')) return Response.json({ check_runs: [] });
      writes.push(method);
      return Response.json({ id: method === 'PATCH' ? 700 : 701 });
    } });
  github.cachedToken = { token: 'fixture-token', expiresAt: now() + 3600000 };
  const publisher = new Publisher({ github, store: f.store, now });
  const dispatchIndependentRead = Promise.withResolvers();
  // Register outside the replay's request-outcome context.
  const independentRead = dispatchIndependentRead.promise.then(() => assert.rejects(
    github.request('GET', '/unrelated-read'), /429/));
  const runnerCalls = [];
  Object.assign(f.scheduler, { github, publisher, runner: async (method, id) => {
    runnerCalls.push([method, id]);
    dispatchIndependentRead.resolve();
    await independentRead;
  } });

  const delivery = () => ({ ...f.store.get("SELECT state,attempts,terminal_review_id FROM deliveries WHERE id='bound'") });
  for (const elapsed of [0, 15000]) {
    f.setNow(deadline - 60000 + elapsed);
    await f.scheduler.processDelivery('bound');
    assert.equal(f.store.get('SELECT count(*) AS n FROM reviews WHERE pr=? AND head_sha=?',
      pr.number, pr.head.sha).n, 1, 'no replacement row until the terminal has settled');
    assert.deepEqual(delivery(), { state: 'received', attempts: 0, terminal_review_id: lost.id });
    assert.deepEqual(writes, []);
    assert.deepEqual(runnerCalls, [['DELETE', 'old']]);
    assert.equal(JSON.parse(f.store.review(old.id).result_json).cancellation_terminal_pending.retry_at, deadline);
    // Only the durable obligation survives a new client's in-memory window.
    github.retryAt = 0;
  }
  f.setNow(deadline);
  await f.scheduler.processDelivery('bound');
  assert.deepEqual(writes, ['PATCH', 'POST']);
  assert.deepEqual(delivery(), { state: 'processed', attempts: 0, terminal_review_id: lost.id });
  assert.equal(f.store.active(pr.number).check_run_id, 701);
});

test('bound Gate replay requires complete exact-head authority before checkpoint or admission', async (t) => {
  const changes = ['first', 'during', 'closed', 'superseded', 'stable-closure', 'reopened'];
  for (const stage of ['held', 'settled', 'covered']) for (const change of changes) {
    await t.test(`${stage}, ${change}`, async (t) => {
      const f = await fixture(t, { mergeLaneEnabled: false });
      const { pr } = nativeApprovalFixture(f);
      Object.assign(pr, { body: '', labels: [] });
      const now = f.scheduler.now;
      const lost = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main',
        attempt: 2, reason: 'runner_lost', due: now() }, now());
      f.store.update(lost.id, { status: 'failed', reason: 'runner_lost_terminal_pending' });
      f.store.receiveDelivery('bound', 'pull_request', minimalPayload({
        action: 'synchronize', repository: { full_name: f.github.repo }, pull_request: pr,
      }), now());

      const other = { ...pr, head: { ...pr.head, sha: sha('b') } };
      let drift = false, reads = 0, wireHead;
      const checks = new Map(), gateWrites = [];
      const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
      const github = new GitHubApp({ repo: f.github.repo, appId: f.github.appId, privateKey, now,
        fetchImpl: async (url, { method, body }) => {
          const path = new URL(url).pathname;
          if (method === 'GET' && path.endsWith('/pulls/1')) {
            reads++;
            wireHead = pr;
            if (drift) {
              if (change === 'superseded' || change === 'first' && reads === 1 || change === 'during' && reads === 2) {
                wireHead = other;
              } else if (change === 'stable-closure' || change === 'reopened' && reads === 1 || change === 'closed' && reads === 2) {
                wireHead = { ...pr, state: 'closed' };
              }
            }
            return Response.json(wireHead);
          }
          if (method === 'GET' && path.includes('/commits/')) return Response.json({ check_runs: [] });
          if (method === 'GET' && path.endsWith('/reviews')) return Response.json([]);
          if (method === 'GET' && path.startsWith('/users/')) {
            return Response.json({ ...botUser, html_url: 'https://github.com/apps/example-review' });
          }
          if (method === 'GET' && path.endsWith('/pulls')) return Response.json([wireHead ?? pr]);
          if (path === '/graphql') return Response.json({ data: { repository: { mergeQueue: null } } });
          const write = JSON.parse(body);
          const id = method === 'POST' ? checks.size + 700 : Number(path.split('/').at(-1));
          const receipt = { ...checks.get(id), ...write, id, app: { id: github.appId } };
          checks.set(id, receipt);
          if (receipt.name === 'app-approval' && receipt.status === 'completed') gateWrites.push(receipt.head_sha);
          return Response.json(receipt);
        } });
      github.cachedToken = { token: 'fixture-token', expiresAt: now() + 3600000 };
      Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store, now }),
        approvalGate: new ApprovalGate({ github, store: f.store, now,
          reviewer: { ...botUser, html_url: 'https://github.com/apps/example-review' } }) });
      let covered;
      if (stage !== 'held') {
        await f.scheduler.processDelivery('bound');
        f.store.update(lost.id, { reason: 'runner_lost' });
        if (stage === 'covered') covered = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha,
          base_ref: 'main', reason: 'comment_rereview', due: now() + 50000 }, now());
      }
      reads = 0;
      gateWrites.length = 0;
      drift = true;
      await f.scheduler.processDelivery('bound');
      const delivery = () => f.store.get("SELECT state,attempts,held_approval_done FROM deliveries WHERE id='bound'");
      const retired = (change === 'superseded' || change === 'stable-closure') && stage !== 'held';
      assert.deepEqual({ ...delivery() }, { state: retired ? 'processed' : 'received', attempts: 0,
        held_approval_done: Number(stage !== 'held') });
      assert.equal(f.store.active(pr.number)?.id, covered?.id);
      if (change === 'first' || change === 'superseded' || change === 'stable-closure' || change === 'reopened') {
        assert.deepEqual(gateWrites, [], 'an alternate or closed initial snapshot is not evaluated');
        assert.equal(reads, stage === 'held' ? 1 : 2);
      } else assert.ok(reads >= 2);
      if (retired) return;

      drift = false;
      f.setNow(now() + 15000);
      await f.scheduler.retryReceivedNow();
      assert.deepEqual({ ...delivery() }, { state: stage === 'held' ? 'received' : 'processed', attempts: 0, held_approval_done: 1 });
      if (covered) assert.equal(f.store.active(pr.number).due_at, covered.due_at);
      else if (stage === 'settled') assert.equal(f.store.active(pr.number).head_sha, pr.head.sha);
    });
  }
});

test('bound cancellation surfaces the original SQLite receipt failure through disarm refusal', async (t) => {
  const f = await fixture(t, { mergeLaneEnabled: true });
  const native = nativeApprovalFixture(f);
  const { pr } = native;
  armReceipt(f, native);
  const now = f.scheduler.now;
  const lost = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main',
    attempt: 2, reason: 'runner_lost', due: now() }, now());
  f.store.update(lost.id, { status: 'failed', reason: 'runner_lost_terminal_pending' });
  f.store.receiveDelivery('bound', 'pull_request', minimalPayload({
    action: 'synchronize', repository: { full_name: f.github.repo }, pull_request: pr,
  }), now());
  await f.scheduler.processDelivery('bound');
  f.store.update(lost.id, { reason: 'runner_lost' });
  const old = f.store.enqueue({ pr: pr.number, head_sha: sha('b'), base_ref: 'main', reason: 'opened', due: now() }, now());
  f.store.update(old.id, { check_run_id: 701 });
  f.store.run(`CREATE TRIGGER fail_cancellation_receipt BEFORE UPDATE OF result_json ON reviews
    WHEN OLD.id=${old.id} AND OLD.status='cancelled' AND NEW.result_json IS NULL
    BEGIN SELECT RAISE(ABORT, 'fixture cancellation receipt failed'); END`);
  let original;
  const update = f.store.update.bind(f.store);
  t.mock.method(f.store, 'update', (...args) => {
    try { return update(...args); }
    catch (error) { original = error; throw error; }
  });
  let patched = false, refused = false;
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const github = new GitHubApp({ repo: f.github.repo, appId: f.github.appId, privateKey, now, budget: {
    reserve(priority) {
      if (!patched) return {};
      refused = true;
      throw new GitHubBudgetDeferred(priority, now() + 60000, 'github_core_reserve');
    },
    settle() {},
  }, fetchImpl: async (url, { method }) => {
    if (method === 'GET' && !patched) return Response.json(pr);
    assert.equal(method, 'PATCH');
    assert.ok(new URL(url).pathname.endsWith('/check-runs/701'));
    patched = true;
    return Response.json({ id: 701 });
  } });
  github.cachedToken = { token: 'fixture-token', expiresAt: now() + 3600000 };
  Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store, now }),
    approval: new Approval({ github, store: f.store, now, mode: 'approve', mergeLaneEnabled: true }) });
  await assert.rejects(f.scheduler.processDelivery('bound'), (error) => error === original && error.code === 'ERR_SQLITE_ERROR');
  assert.equal(patched, true, 'the remote terminal PATCH succeeded');
  assert.equal(refused, true, 'the cleanup disarm was refused before dispatch');
  const delivery = f.store.get("SELECT state,attempts FROM deliveries WHERE id='bound'");
  assert.deepEqual({ ...delivery }, { state: 'received', attempts: 0 });
  assert.ok(JSON.parse(f.store.review(old.id).result_json).cancellation_terminal_pending);
  assert.equal(f.store.active(pr.number), undefined);
});

test('B: an accounting outage does not exhaust bound replay before recovery', async (t) => {
  const f = await fixture(t, { mergeLaneEnabled: false });
  const { pr } = nativeApprovalFixture(f);
  const now = f.scheduler.now;
  const lost = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main',
    attempt: 2, reason: 'runner_lost', due: now() }, now());
  f.store.update(lost.id, { status: 'failed', reason: 'runner_lost_terminal_pending' });
  f.store.receiveDelivery('bound', 'pull_request', minimalPayload({
    action: 'synchronize', repository: { full_name: f.github.repo }, pull_request: pr,
  }), now());
  await f.scheduler.processDelivery('bound');
  f.store.update(lost.id, { reason: 'runner_lost' });

  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const ledger = new GitHubBudget({ store: f.store, scope: 'bound-outage', now });
  const calls = [];
  const makeClient = (budget) => {
    const github = new GitHubApp({ repo: f.github.repo, appId: f.github.appId, privateKey, now, budget,
      fetchImpl: async (url) => {
        calls.push(new URL(url).pathname);
        return Response.json({ ...pr, state: 'closed' });
      } });
    github.cachedToken = { token: 'fixture-token', expiresAt: now() + 3600000 };
    return github;
  };
  const broken = makeClient({
    reserve: (...args) => ledger.reserve(...args),
    settle() { throw new Error('test settlement fault'); },
  });
  await broken.request('GET', '/preflight');
  f.scheduler.github = broken;
  for (let retry = 0; retry < 4; retry++) {
    f.setNow(now() + 15000);
    await f.scheduler.retryReceivedNow();
  }
  const delivery = () => f.store.get("SELECT state,attempts,terminal_review_id FROM deliveries WHERE id='bound'");
  assert.deepEqual({ ...delivery() }, { state: 'received', attempts: 0, terminal_review_id: lost.id });
  assert.deepEqual(calls, ['/preflight']);

  f.scheduler.github = makeClient(ledger);
  f.setNow(now() + 15000);
  await f.scheduler.retryReceivedNow();
  assert.deepEqual({ ...delivery() }, { state: 'processed', attempts: 0, terminal_review_id: lost.id });
  assert.deepEqual(calls, ['/preflight', `/repos/${f.github.repo}/pulls/1`]);
  assert.equal(f.store.active(pr.number), undefined);
});

test('J: cached disarm refusal from a reconcile sweep does not charge a bound join after reset', async (t) => {
  const f = await fixture(t, { mergeLaneEnabled: true });
  const native = nativeApprovalFixture(f);
  const { pr } = native;
  armReceipt(f, native);
  const now = f.scheduler.now;
  const lost = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main',
    attempt: 2, reason: 'runner_lost', due: now() }, now());
  f.store.update(lost.id, { status: 'failed', reason: 'runner_lost_terminal_pending' });
  f.store.receiveDelivery('bound', 'pull_request', minimalPayload({
    action: 'synchronize', repository: { full_name: f.github.repo }, pull_request: pr,
  }), now());
  await f.scheduler.processDelivery('bound');
  f.store.update(lost.id, { reason: 'runner_lost' });
  f.setNow(now() + 15000);
  const reset = now() + 1000;
  const ledger = new GitHubBudget({ store: f.store, scope: 'bound-disarm', now });
  ledger.settle(ledger.reserve('review'), { status: 200, headers: new Headers({
    'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '1', 'x-ratelimit-reset': String(reset / 1000),
  }) });
  let refused = 0, reads = 0, disarms = 0;
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const github = new GitHubApp({ repo: f.github.repo, appId: f.github.appId, privateKey, now, budget: {
    reserve(...args) {
      try { return ledger.reserve(...args); }
      catch (error) {
        assert.equal(error.reason, 'github_core_reserve');
        refused++;
        f.setNow(reset);
        throw error;
      }
    },
    settle: (...args) => ledger.settle(...args),
  }, fetchImpl: async (url, { method }) => {
    const path = new URL(url).pathname;
    if (method === 'GET' && path.endsWith('/pulls/1')) { reads++; return Response.json(pr); }
    if (method === 'GET' && path.endsWith('/pulls')) return Response.json([]);
    if (method === 'GET' && path.includes('/commits/')) return Response.json({ check_runs: [] });
    if (method === 'POST' && path.endsWith('/check-runs')) return Response.json({ id: 702 });
    assert.equal(path, '/graphql');
    disarms++;
    pr.auto_merge = null;
    return Response.json({ data: { disablePullRequestAutoMerge: { pullRequest: { id: pr.node_id } } } });
  } });
  github.cachedToken = { token: 'fixture-token', expiresAt: now() + 3600000 };
  Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store, now }),
    approval: new Approval({ github, store: f.store, now, mode: 'approve', mergeLaneEnabled: true }) });
  await f.scheduler.reconcile();
  const delivery = () => f.store.get("SELECT state,attempts FROM deliveries WHERE id='bound'");
  assert.deepEqual({ ...delivery() }, { state: 'received', attempts: 0 });
  assert.deepEqual([refused, reads, disarms], [1, 1, 0], 'admission passed but disarm joined the earlier refusal');
  assert.equal(f.store.active(pr.number), undefined);
  assert.ok(f.store.armedApproval(pr.number));

  f.setNow(now() + 15000);
  await f.scheduler.retryReceivedNow();
  assert.deepEqual({ ...delivery() }, { state: 'processed', attempts: 0 });
  assert.equal(disarms, 1);
  assert.equal(f.store.armedApproval(pr.number), undefined);
  assert.equal(f.store.active(pr.number).check_run_id, 702);
});

test('a non-GitHub replay fault surfaces without finalizing or spending a request retry', async (t) => {
  const f = await fixture(t, { mergeLaneEnabled: false });
  const { pr } = nativeApprovalFixture(f);
  const now = f.scheduler.now();
  const lost = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main',
    attempt: 2, reason: 'runner_lost', due: now }, now);
  f.store.update(lost.id, { status: 'failed', reason: 'runner_lost_terminal_pending' });
  f.store.receiveDelivery('bound', 'pull_request', minimalPayload({
    action: 'synchronize', repository: { full_name: f.github.repo }, pull_request: pr,
  }), now);
  const failure = new Error('local fixture store fault');
  const gate = new ApprovalGate({ github: f.github, store: f.store, now: f.scheduler.now });
  t.mock.method(gate, 'delivery', async () => { throw failure; });
  f.scheduler.approvalGate = gate;
  await assert.rejects(f.scheduler.processDelivery('bound'), (error) => error === failure);
  const row = f.store.get("SELECT state,attempts,held_approval_done FROM deliveries WHERE id='bound'");
  assert.deepEqual({ ...row }, { state: 'received', attempts: 0, held_approval_done: 0 });
});

test('a restarted scheduler sees the retry charged before approval fallback returns', async (t) => {
  const f = await fixture(t);
  const { pr } = nativeApprovalFixture(f);
  const now = f.scheduler.now;
  const lost = f.store.enqueue({ pr: pr.number, head_sha: pr.head.sha, base_ref: 'main',
    attempt: 2, reason: 'runner_lost', due: now() }, now());
  f.store.update(lost.id, { status: 'failed', reason: 'runner_lost_terminal_pending' });
  f.store.receiveDelivery('bound', 'pull_request', minimalPayload({
    action: 'synchronize', repository: { full_name: f.github.repo }, pull_request: pr,
  }), now());
  f.store.run("UPDATE deliveries SET attempts=2 WHERE id='bound'");
  f.store.run(`INSERT INTO approval_gate_heads(app_id,repo,head_sha,check_run_id,conclusion,origin)
    VALUES(?,?,?,700,'success','ordinary')`, f.github.appId, f.github.repo, pr.head.sha);

  const fallbackStarted = Promise.withResolvers(), releaseFallback = Promise.withResolvers();
  let failedReads = 0, restartedReads = 0;
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const app = (fetchImpl) => {
    const github = new GitHubApp({ repo: f.github.repo, appId: f.github.appId, privateKey, now, fetchImpl, sleep: async () => {} });
    github.cachedToken = { token: 'fixture-token', expiresAt: now() + 3600000 };
    return github;
  };
  const github = app(async (url, { method, body }) => {
    if (method === 'GET') {
      assert.equal(new URL(url).pathname, `/repos/${f.github.repo}/pulls/1`);
      failedReads++;
      return Response.json({}, { status: 502 });
    }
    assert.equal(method, 'PATCH');
    assert.equal(new URL(url).pathname, `/repos/${f.github.repo}/check-runs/700`);
    fallbackStarted.resolve();
    await releaseFallback.promise;
    return Response.json({ ...JSON.parse(body), id: 700, head_sha: pr.head.sha, app: { id: github.appId } });
  });
  const makeGate = (client, store) => new ApprovalGate({ github: client, store, now });
  Object.assign(f.scheduler, { github, approvalGate: makeGate(github, f.store) });
  const first = f.scheduler.processDelivery('bound').catch(error => error);
  try {
    await Promise.race([fallbackStarted.promise, first.then(() => assert.fail('approval fallback did not block'))]);
    assert.equal(failedReads, 3, 'the primary logical GET exhausted its transport retries');

    const reopened = new Store(join(f.root, 'state.sqlite'));
    t.after(() => reopened.close());
    const nextGitHub = app(async () => { restartedReads++; return Response.json({ ...pr, state: 'closed' }); });
    const restarted = new Scheduler({ store: reopened, github: nextGitHub, now, concurrency: 0,
      publisher: f.scheduler.publisher, approvalGate: makeGate(nextGitHub, reopened) });
    f.setNow(now() + 15000);
    await restarted.retryReceivedNow();
    const delivery = reopened.get("SELECT state,attempts,terminal_review_id FROM deliveries WHERE id='bound'");
    assert.deepEqual([delivery.state, delivery.attempts, delivery.terminal_review_id, restartedReads],
      ['received', 3, lost.id, 0], 'the fresh scheduler must not reissue the exhausted GET');
  } finally {
    releaseFallback.resolve();
    await first;
  }
});

const botUser = { id: 1002, login: 'example-review[bot]', type: 'Bot' };
function nativeApprovalFixture(f) {
  const calls = [], reviews = [];
  const pr = { number: 1, node_id: 'PR_fixture', state: 'open', draft: false, auto_merge: null,
    head: { sha: sha('c'), ref: 'feature', repo: { full_name: f.github.repo } },
    base: { ref: 'main', repo: { full_name: f.github.repo } } };
  f.github.request = async (method, path, body, guard = async () => {}) => {
    await guard('before_send'); calls.push({ method, path, body });
    if (method === 'GET') return structuredClone(pr);
    if (method === 'POST') {
      const review = { id: reviews.length + 1, user: botUser, state: 'APPROVED', ...body };
      reviews.push(review); return review;
    }
    if (method === 'PUT') { pr.state = 'closed'; pr.merged = true; pr.merged_by = botUser; return { merged: true }; }
    throw new Error('Unexpected mutation');
  };
  f.github.paginate = async (path, key, guard = async () => {}) => {
    await guard();
    if (path.endsWith('/reviews')) return structuredClone(reviews);
    if (path.includes('/pulls?state=open') || path.endsWith('/pulls')) return pr.state === 'open' ? [structuredClone(pr)] : [];
    return [];
  };
  f.github.graphql = async (query, variables, guard = async () => {}) => {
    await guard(); calls.push({ method: 'GRAPHQL', query, variables });
    if (query.includes('disablePullRequestAutoMerge(input:')) {
      pr.auto_merge = null; return { disablePullRequestAutoMerge: { pullRequest: { id: pr.node_id } } };
    }
    throw new Error('Unexpected auto-merge mutation');
  };
  f.scheduler.mode = 'approve';
  f.scheduler.approval = new Approval({ store: f.store, github: f.github, mode: 'approve',
    admit: async () => true, now: () => 1 });
  f.scheduler.publisher.updateEvidence = async () => {};
  return { pr, calls, reviews };
}
for (const kind of ['verified', 'unverified', 'unknown original source']) test(`publishing a fix with ${kind} evidence`, async (t) => {
  const f = await fixture(t);
  const native = nativeApprovalFixture(f);
  const unknown = kind === 'unknown original source';
  const verified = kind === 'verified';
  if (!unknown) {
    const approved = completedApprovalRow(f);
    await f.scheduler.approveCompleted(approved.row, approved.report);
    assert.equal(native.reviews.find(({ state }) => state === 'APPROVED')?.commit_id, native.pr.head.sha);
  }

  const { target } = sameHeadPrior(f);
  const request = f.github.request;
  f.github.request = async (method, path, body, guard = async () => {}) => {
    if (method === 'PATCH' && path.includes('/check-runs/')) {
      await guard();
      native.calls.push({ method, path, body });
      return {};
    }
    const result = await request(method, path, body, guard);
    if (method === 'POST' && body.event === 'COMMENT') result.state = 'COMMENTED';
    return result;
  };
  f.scheduler.publisher = new Publisher({ github: f.github, store: f.store, now: f.scheduler.now });
  f.scheduler.verdict.evaluate = async () => ({
    decision: verified || unknown ? 'approve' : 'ambiguous', validatedCodeFixIds: verified || unknown ? [target] : [],
  });
  const row = publicationRow(f);
  const priorFindings = f.store.findings(1, true);
  const report = { ...verdictReport(f), priorFindings, priorFindingIds: [target], sameHeadRereview: true,
    ...(unknown && { unknownOriginalSourceIds: [target] }),
    pr_context_sha256: prContextDigest(native.pr),
    findings: [{ ...priorFindings[0], status: 'resolved', resolution_reason: 'Added a guard at a.mjs:4' }] };
  f.store.publicationIntent(row, report);
  await f.scheduler.publishNow(f.store.review(row.id), report);
  assert.deepEqual(f.store.findings(1, true).map(({ id }) => id), verified ? [] : [target]);
  const check = native.calls.find(({ method, path }) => method === 'PATCH' && path.endsWith(`/check-runs/${row.check_run_id}`));
  assert.equal(check?.body.conclusion, verified ? 'success' : 'failure');
  assert.match(check.body.output.text, verified ? /blocking resolved/u : /blocking still_open/u);
  if (unknown) {
    const completed = f.store.review(row.id);
    await f.scheduler.approveCompleted(completed, JSON.parse(completed.result_json));
    assert.equal(native.calls.some(({ method, body }) => method === 'POST' && body.event === 'APPROVE'), false);
  }
});

function completedApprovalRow(f) {
  const row = publicationRow(f), report = verdictReport(f);
  report.verdict = { decision: 'approve', model: 'jev-1.13.0' };
  f.store.publicationIntent(row, report);
  return { row: f.store.update(row.id, { status: 'completed', conclusion: 'success', result_json: JSON.stringify(report) }), report };
}

for (const reserved of [false, true]) test(`a changed PR queues fresh review after approval veto (reserved=${reserved})`, async (t) => {
  const f = await fixture(t);
  const { pr, reviews } = nativeApprovalFixture(f);
  const { row, report } = completedApprovalRow(f);
  report.carried_forward_from = sha('a');
  report.pr_context_sha256 = prContextDigest(pr);
  f.store.update(row.id, { result_json: JSON.stringify(report) });
  if (reserved) {
    f.store.reserveApproval({ ...row, publication_id: row.id }, pr.node_id, f.scheduler.now());
    f.store.updateApproval(row.id, { outcome: 'failed:pr_context_changed' }, f.scheduler.now());
  }
  pr.body = 'New requirements after check completion';
  await f.scheduler.approveCompleted(row, report);
  assert.equal(reviews.length, 0);
  assert.equal(f.store.active(row.pr)?.head_sha, pr.head.sha);
  assert.equal(f.store.active(row.pr)?.reason, 'pr_context_changed');
});

test('legacy medium full review does not grant native approval when full effort is high', async (t) => {
  const f = await fixture(t);
  const { reviews } = nativeApprovalFixture(f);
  const { row, report } = completedApprovalRow(f);
  f.scheduler.mirror.reviewRound1Thinking = 'high';
  await f.scheduler.approveCompleted(row, report);
  assert.equal(reviews.length, 0);
  assert.equal(f.store.active(row.pr)?.head_sha, row.head_sha);
});

async function preparationFixture(t) {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  const { row, report } = completedApprovalRow(f);
  await f.scheduler.approveCompleted(row, report);
  const ci = ciProvider(f.github);
  ci.run.conclusion = 'failure';
  const jobs = [
    { name: 'Native admission', status: 'completed', conclusion: 'failure',
      steps: [{ name: 'Native execution deferred until selected', conclusion: 'failure' }] },
    ...['Reuse tested PR tree', 'Rust checks', 'TypeScript', 'Bots', 'PR image / build']
      .map((name) => ({ name, status: 'completed', conclusion: 'success' })),
    { name: 'Rust tests', status: 'completed', conclusion: 'skipped' },
    { name: 'Rust', status: 'completed', conclusion: 'failure' },
  ];
  const paginate = f.github.paginate;
  f.github.paginate = async (path, ...args) => path.endsWith('/attempts/2/jobs') ? jobs : paginate(path, ...args);
  return { ...f, ...native, ...ci, row, report, jobs,
    inspection: { pr: native.pr, conflicting: false, behindBy: 0 } };
}

test('recognized fast-green deferred CI prepares a source but never grants final merge readiness', async (t) => {
  const f = await preparationFixture(t);
  const prepared = await f.scheduler.prepareReadiness(f.inspection);
  assert.equal(prepared.state, 'prepared');
  assert.equal(prepared.native, 'deferred');
  assert.equal(prepared.row.id, f.row.id);
  assert.equal(prepared.ci.id, 42);
  assert.equal((await f.scheduler.mergeReadiness(f.inspection)).state, 'blocked');
  f.run.conclusion = 'success';
  assert.equal((await f.scheduler.prepareReadiness(f.inspection)).native, 'native');
  assert.equal((await f.scheduler.mergeReadiness(f.inspection)).state, 'ready');
});

test('a PR edit invalidates live merge authorization even with an existing native approval', async (t) => {
  const f = await preparationFixture(t);
  f.run.conclusion = 'success';
  f.report.carried_forward_from = sha('a');
  f.report.pr_context_sha256 = prContextDigest(f.pr);
  f.store.update(f.row.id, { result_json: JSON.stringify(f.report) });
  assert.equal((await f.scheduler.mergeReadiness(f.inspection)).state, 'ready');
  f.pr.body = 'New requirements after bot approval';
  assert.deepEqual(await f.scheduler.mergeReadiness(f.inspection), { state: 'blocked', reason: 'pr_context_changed' });
  await f.scheduler.approveCompleted(f.row, f.report);
  assert.equal(f.store.active(f.pr.number)?.reason, 'pr_context_changed');
});

for (const scenario of ['unknown', 'cancelled', 'fast-red', 'untrusted', 'queued']) {
  test(`source preparation refuses ${scenario} CI`, async (t) => {
    const f = await preparationFixture(t);
    if (scenario === 'unknown') f.jobs[0].steps[0].name = 'Native admission metadata unavailable';
    if (scenario === 'cancelled') f.run.conclusion = 'cancelled';
    if (scenario === 'fast-red') f.jobs.find((job) => job.name === 'Bots').conclusion = 'failure';
    if (scenario === 'untrusted') f.run.head_repository.full_name = 'attacker/repo';
    if (scenario === 'queued') { f.run.status = 'queued'; f.run.conclusion = null; }
    assert.equal((await f.scheduler.prepareReadiness(f.inspection)).state,
      ['untrusted', 'queued'].includes(scenario) ? 'wait' : 'blocked');
    assert.notEqual((await f.scheduler.mergeReadiness(f.inspection)).state, 'ready');
  });
}

for (const scenario of ['human-veto', 'withdrawal', 'armed', 'missing-native-receipt', 'review-blocked', 'held', 'old-head', 'cancelled', 'new-review', 'pending-enqueue', 'mode']) {
  test(`preparation and final readiness preserve ${scenario} authorization fence`, async (t) => {
    const f = await preparationFixture(t);
    if (scenario === 'human-veto') f.reviews.push({ id: 99, state: 'CHANGES_REQUESTED',
      user: { id: 123, login: 'human', type: 'User' }, submitted_at: '2026-10-22T00:00:00Z' });
    if (scenario === 'withdrawal') f.store.updateApproval(f.row.publication_id, { outcome: 'withdrawn' }, 2);
    if (scenario === 'armed') f.store.updateApproval(f.row.publication_id, { armed: 1 }, 2);
    if (scenario === 'missing-native-receipt') f.store.updateApproval(f.row.publication_id, { github_review_id: null }, 2);
    if (scenario === 'review-blocked') f.store.update(f.row.id, { result_json: JSON.stringify({
      ...f.report, verdict: { decision: 'block' },
    }) });
    if (scenario === 'held') f.pr.labels = [{ name: 'hold' }];
    if (scenario === 'old-head') f.pr.head.sha = sha('b');
    if (scenario === 'cancelled') f.scheduler.pendingCancels.set(f.row.id, 'closed');
    if (scenario === 'new-review') f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'rerequested' }, 2);
    if (scenario === 'pending-enqueue') f.scheduler.pendingEnqueues.add({ type: 'enqueue', pr: 1, head_sha: sha('c') });
    if (scenario === 'mode') f.scheduler.mode = 'advisory';
    assert.notEqual((await f.scheduler.prepareReadiness(f.inspection)).state, 'prepared');
    f.run.conclusion = 'success';
    assert.notEqual((await f.scheduler.mergeReadiness(f.inspection)).state, 'ready');
  });
}

test('preparation rechecks authorization after deferred-job discovery', async (t) => {
  const f = await preparationFixture(t);
  const paginate = f.github.paginate;
  f.github.paginate = async (path, ...args) => {
    const result = await paginate(path, ...args);
    if (path.endsWith('/jobs')) f.scheduler.pendingCancels.set(f.row.id, 'superseded');
    return result;
  };
  assert.equal((await f.scheduler.prepareReadiness(f.inspection)).state, 'wait');
});

test('recorded selected native failure blocks the exact head through a green rerun and restart', async (t) => {
  const f = await preparationFixture(t);
  f.store.recordNativeCiFailure({ pr: 1, head_sha: sha('c'), run_id: 42, run_attempt: 1,
    job_id: 9042, reason: 'native_test_failure' }, 2);
  f.run.conclusion = 'success';
  f.run.run_attempt = 3;
  const restarted = new Scheduler({ store: f.store, github: f.github, mode: 'approve',
    mirror: f.scheduler.mirror, approval: f.scheduler.approval });
  assert.equal((await restarted.prepareReadiness(f.inspection)).state, 'blocked');
  assert.equal((await restarted.mergeReadiness(f.inspection)).state, 'blocked');
  const receipt = f.store.nativeCiFailure(1, sha('c'));
  assert.equal(receipt.run_id, 42);
  assert.equal(receipt.job_id, 9042);
  f.pr.head.sha = sha('b'); f.run.head_sha = sha('b');
  const next = f.store.enqueue({ pr: 1, head_sha: sha('b'), base_ref: 'main', due: 0, reason: 'synchronize' }, 3);
  const row = f.store.update(next.id, { status: 'completed', result_json: JSON.stringify(f.report) });
  f.store.reserveApproval(row, f.pr.node_id, 3);
  f.store.updateApproval(row.id, { github_review_id: 100, outcome: 'approved' }, 3);
  assert.equal((await restarted.prepareReadiness(f.inspection)).state, 'prepared');
  assert.equal((await restarted.mergeReadiness(f.inspection)).state, 'ready');
  assert.deepEqual(f.store.nativeCiFailure(1, sha('c')), receipt, 'old-head failure remains durable');
});

test('unselected deferred source wakes reconciliation without pretending to be final ready', async (t) => {
  const f = await preparationFixture(t);
  f.scheduler.shepherd = { inspect: async () => f.inspection };
  f.scheduler.laneCandidates = [f.pr];
  await f.scheduler.reconcileLane();
  assert.equal(f.scheduler.reconcileSoonAt, f.scheduler.now());
  assert.equal((await f.scheduler.mergeReadiness(f.inspection)).state, 'blocked');
});

test('source status keeps native quarantine run and job receipt visible until a new push', async (t) => {
  const f = await shepherdFixture(t);
  f.add(1);
  f.store.recordNativeCiFailure({ pr: 1, head_sha: sha('a'), run_id: 42, run_attempt: 2,
    job_id: 9042, reason: 'native_test_failure' }, f.scheduler.now());
  await f.scheduler.publishStatus(await f.scheduler.shepherd.inspect(1), null);
  const body = f.api.find((call) => call.body?.body).body.body;
  assert.match(body, /Native CI quarantined for this exact head/u);
  assert.match(body, /run 42, attempt 2, job 9042/u);
  assert.match(body, /A new push is required; a successful rerun does not clear quarantine/u);
  f.api.length = 0;
  f.prs[0].head.sha = sha('b');
  await f.scheduler.publishStatus(await f.scheduler.shepherd.inspect(1), null);
  assert.doesNotMatch(f.api.find((call) => call.body?.body).body.body, /quarantined/u);
});

test('serialized approval completion and tick never adopt an in-flight approval intent', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  const first = completedApprovalRow(f);
  const other = structuredClone(native.pr);
  other.number = 2; other.node_id = 'PR_other'; other.head.sha = sha('b');
  const otherRow = f.store.enqueue({ base_ref: 'main', pr: 2, head_sha: other.head.sha, due: 0, reason: 'opened' }, 1);
  const report = { ...verdictReport(f), pr: 2, head_sha: other.head.sha, verdict: { decision: 'approve' } };
  f.store.publicationIntent(f.store.update(otherRow.id, { status: 'running', check_run_id: otherRow.id + 10 }), report);
  const row = f.store.update(otherRow.id, { status: 'completed', conclusion: 'success', result_json: JSON.stringify(report) });
  const request = f.github.request, paginate = f.github.paginate;
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  f.github.request = async (method, path, body, guard) => {
    if (method === 'GET' && path.endsWith('/pulls/2')) return structuredClone(other);
    if (method === 'POST' && path.endsWith('/pulls/1/reviews')) {
      started.resolve(); await release.promise;
    }
    return request(method, path, body, guard);
  };
  f.github.paginate = async (path, ...args) => {
    if (path.includes('/pulls?state=open')) return [structuredClone(native.pr), structuredClone(other)];
    if (path.endsWith('/pulls/2/reviews')) return native.reviews.filter((r) => r.commit_id === other.head.sha);
    return paginate(path, ...args);
  };
  const approving = f.scheduler.serialize(() => f.scheduler.approveCompleted(first.row, first.report));
  await started.promise;
  const waiting = f.scheduler.serialize(() => f.scheduler.approveCompleted(row, report));
  const ticking = f.scheduler.tick();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.store.approval(first.report.publication_id).outcome, 'reserved');
  assert.equal(f.store.approval(report.publication_id), undefined);
  assert.equal(native.reviews.length, 0);
  release.resolve();
  await Promise.all([approving, waiting, ticking]);
  for (const head of [native.pr.head.sha, other.head.sha]) {
    assert.equal(native.reviews.filter((r) => r.commit_id === head && r.state === 'APPROVED').length, 1);
  }
  assert.equal(f.store.approval(first.report.publication_id).outcome, 'approved');
  assert.equal(f.store.approval(report.publication_id).outcome, 'approved');
  assert.equal(native.calls.some((call) => call.method === 'GRAPHQL' || call.method === 'PUT'), false);
});


test('terminal historical arm refusal survives scheduler reconciliation without mutation', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  const { row, report } = completedApprovalRow(f);
  f.store.reserveApproval({ ...row, publication_id: report.publication_id }, native.pr.node_id, 1);
  f.store.updateApproval(report.publication_id, { outcome: 'failed:arm' }, 1);
  await f.scheduler.tick();
  assert.equal(f.store.approval(report.publication_id).outcome, 'failed:arm');
  assert.equal(native.calls.some((c) => c.method === 'POST' || c.method === 'PUT' || c.method === 'GRAPHQL'), false);
});

function rerequestPayload(f) {
  return { repository: { full_name: f.github.repo }, action: 'rerequested',
    check_run: { app: { id: Number(f.github.appId) }, name: 'codex-review', head_sha: sha('c'),
      check_suite: { head_branch: 'feature' } } };
}
test('unresolved same-head re-request arriving at APPROVE fences the mutation', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  const { row, report } = completedApprovalRow(f);
  const started = Promise.withResolvers(), release = Promise.withResolvers();
  const request = f.github.request;
  f.github.request = async (method, path, body, guard) => {
    if (method === 'POST' && path.endsWith('/reviews')) {
      started.resolve(); await release.promise;
    }
    return request(method, path, body, guard);
  };
  const publishing = f.scheduler.serialize(() => f.scheduler.approveCompleted(row, report));
  await started.promise;
  f.store.receiveDelivery('same-head-rerequest', 'check_run', rerequestPayload(f), 1);
  const delivery = f.scheduler.processDelivery('same-head-rerequest');
  assert.equal(f.store.active(1), undefined, 'PR resolution/dispatch has not happened');
  assert.equal(f.scheduler.pendingEnqueues.size, 1);
  assert.throws(() => f.scheduler.approvalCheckpoint(row), /publication_cancelled/u);
  release.resolve(); await Promise.all([publishing, delivery]);
  assert.equal(native.reviews.length, 0);
  assert.equal(native.calls.some((call) => call.method === 'POST' || call.method === 'PUT'), false);
  assert.equal(f.store.active(1).reason, 'rerequested');
});
test('failed and exhausted unresolved same-head re-request remains a fence after scheduler restart', async (t) => {
  const f = await fixture(t); nativeApprovalFixture(f);
  const { row } = completedApprovalRow(f);
  f.store.receiveDelivery('failed-rerequest', 'check_run', rerequestPayload(f), 1);
  f.github.paginate = async () => { throw new Error('PR lookup failed'); };
  await assert.rejects(f.scheduler.processDelivery('failed-rerequest'), /PR lookup failed/u);
  assert.equal(f.scheduler.pendingEnqueues.size, 0);
  f.store.run("UPDATE deliveries SET attempts=3 WHERE id='failed-rerequest'");
  const restarted = new Scheduler({ store: f.store, github: f.github, mode: 'approve', now: f.scheduler.now });
  assert.throws(() => restarted.approvalCheckpoint(row), /publication_cancelled/u);
  const foreign = rerequestPayload(f); foreign.check_run.app.id = 42;
  f.store.run("UPDATE deliveries SET payload_json=? WHERE id='failed-rerequest'", JSON.stringify(foreign));
  assert.throws(() => restarted.approvalCheckpoint(row), /publication_cancelled/u, 'Durable accepted request is independent of delivery payload');
});
function armReceipt(f, native) {
  const saved = completedApprovalRow(f);
  f.store.reserveApproval(saved.row, native.pr.node_id, 1);
  f.store.updateApproval(saved.row.publication_id, { armed: 1, outcome: 'approved', github_review_id: 7 }, 1);
  native.pr.auto_merge = { enabled_by: botUser };
  return saved;
}
test('armed reconcile disarms a missed draft transition and retries failed revocation on the next sweep', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  const { row } = armReceipt(f, native);
  native.pr.draft = true;
  const graphql = f.github.graphql; let attempts = 0;
  f.github.graphql = async (...args) => {
    if (args[0].includes('disablePullRequestAutoMerge(input:') && ++attempts === 1) throw new Error('Transient revoke failure');
    return graphql(...args);
  };
  await f.scheduler.reconcile();
  assert.equal(attempts, 1); assert.equal(f.store.approval(row.publication_id).armed, 1);
  await f.scheduler.reconcile();
  assert.equal(attempts, 2); assert.equal(f.store.approval(row.publication_id).armed, 0);
  assert.equal(native.pr.auto_merge, null);
  await f.scheduler.reconcile(); assert.equal(attempts, 2);
});
test('a live lost check takes the last available core slot before legacy disarm without blocking retry fencing', { timeout: 5000 }, async t => {
  const deferred = Promise.withResolvers();
  const f = await fixture(t, { log: event => {
    if (event.event === 'runner_loss_retry_disarm_failed') deferred.resolve(event);
  } });
  const native = nativeApprovalFixture(f);
  armReceipt(f, native);
  const first = f.store.enqueue({ pr: 1, head_sha: native.pr.head.sha, base_ref: 'main', due: 0, reason: 'synchronize' }, 2);
  const lost = f.store.update(first.id, { status: 'running', check_run_id: 91, run_id: 'lost' });
  const reset = f.scheduler.now() + 3600000;
  const budget = new GitHubBudget({ store: f.store, scope: 'lost-check-before-disarm', now: f.scheduler.now });
  budget.settle(budget.reserve(), { status: 200, headers: new Headers({
    'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '801', 'x-ratelimit-reset': String(reset / 1000),
  }) });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const calls = [], reply = Promise.withResolvers();
  t.after(() => reply.resolve());
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, budget, now: f.scheduler.now,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => {
      calls.push([method, new URL(url).pathname, body ? JSON.parse(body).conclusion : null]);
      if (method === 'PATCH') {
        await reply.promise;
        return Response.json({ id: 91 });
      }
      return Response.json(native.pr);
    } });
  github.cachedToken = { token: 'fixture-only-token', expiresAt: reset };
  Object.assign(f.scheduler, { github, approval: new Approval({ github, store: f.store }),
    publisher: new Publisher({ github, store: f.store, now: f.scheduler.now }) });
  f.scheduler.fetch = async () => ({ status: 404 });

  await f.scheduler.poll(lost);
  assert.equal((await deferred.promise).cause.code, 'github_budget_deferred');
  assert.equal(f.store.active(1).due_at, reset);
  assert.deepEqual(calls, [['PATCH', `/repos/${github.repo}/check-runs/91`, 'failure']]);
  assert.ok(f.store.armedApproval(1));
  assert.deepEqual([f.store.active(1).attempt, f.store.active(1).check_run_id], [2, null]);
  assert.equal(f.store.review(first.id).reason, 'runner_lost_terminal_pending');
  reply.resolve();
  await f.scheduler.runnerLossDrain;
  assert.equal(f.store.review(first.id).reason, 'runner_lost');
});

test('busy lost-check worker fences revocation from consuming the next loss admission', { timeout: 5000 }, async t => {
  const deferred = Promise.withResolvers();
  const f = await fixture(t, { log: event => {
    if (event.event === 'runner_loss_retry_disarm_failed') deferred.resolve(event);
  } });
  const native = nativeApprovalFixture(f);
  armReceipt(f, native);
  const reset = f.scheduler.now() + 3600000;
  const budget = new GitHubBudget({ store: f.store, scope: 'queued-loss-before-disarm', now: f.scheduler.now });
  budget.settle(budget.reserve(), { status: 200, headers: new Headers({
    'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '802', 'x-ratelimit-reset': String(reset / 1000),
  }) });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const held = [Promise.withResolvers(), Promise.withResolvers()];
  const started = [Promise.withResolvers(), Promise.withResolvers()];
  t.after(() => held.forEach(({ resolve }) => resolve()));
  const calls = [];
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, budget, now: f.scheduler.now,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => {
      const path = new URL(url).pathname;
      calls.push([method, path, body ? JSON.parse(body).conclusion : null]);
      if (method !== 'PATCH') return Response.json(native.pr);
      const id = Number(path.split('/').at(-1));
      started[id - 91].resolve();
      await held[id - 91].promise;
      return Response.json({ id });
    } });
  github.cachedToken = { token: 'fixture-only-token', expiresAt: reset };
  Object.assign(f.scheduler, { github, approval: new Approval({ github, store: f.store }),
    publisher: new Publisher({ github, store: f.store, now: f.scheduler.now }) });
  f.scheduler.fetch = async () => ({ status: 404 });
  const running = (pr, attempt, check) => {
    const row = f.store.enqueue({ pr, head_sha: native.pr.head.sha, base_ref: 'main', due: 0, reason: 'synchronize', attempt }, 2);
    return f.store.update(row.id, { status: 'running', check_run_id: check, run_id: `lost-${check}` });
  };

  await f.scheduler.poll(running(2, 2, 91));
  await started[0].promise;
  const lost = running(1, 1, 92);
  await f.scheduler.poll(lost);
  const retry = f.store.active(1);
  assert.deepEqual([...await f.scheduler.reconcileArmed()], [1]);
  await f.scheduler.start(retry);
  const exact = id => ['PATCH', `/repos/${github.repo}/check-runs/${id}`, 'failure'];
  assert.deepEqual(calls, [exact(91)]);
  assert.equal(f.store.review(retry.id).check_run_id, null);

  held[0].resolve();
  await started[1].promise;
  // Revocation no longer waits for the response, but cannot take the reserved slot.
  assert.deepEqual([...await f.scheduler.reconcileArmed()], [1]);
  assert.equal((await deferred.promise).cause.code, 'github_budget_deferred');
  assert.equal(f.store.review(retry.id).due_at, reset);
  assert.deepEqual(calls, [exact(91), exact(92)]);
  assert.ok(f.store.armedApproval(1));
  assert.equal(f.store.review(retry.id).check_run_id, null);
  held[1].resolve();
  await f.scheduler.runnerLossDrain;
  assert.equal(f.store.review(lost.id).reason, 'runner_lost');
});

test('runner loss survives an exit before legacy disarm; recovery fences the retry until revocation', { timeout: 5000 }, async t => {
  const interruptedLive = Promise.withResolvers(), interruptedRecovery = Promise.withResolvers();
  const f = await fixture(t, { log: event => {
    if (event.event === 'runner_loss_retry_disarm_failed') interruptedLive.resolve();
  } });
  const native = nativeApprovalFixture(f);
  armReceipt(f, native);
  const first = f.store.enqueue({ pr: 1, head_sha: native.pr.head.sha, base_ref: 'main', due: 0, reason: 'synchronize' }, 2);
  f.store.update(first.id, { status: 'running', check_run_id: 91, run_id: 'lost' });
  const reader = new Store(join(f.root, 'state.sqlite'));
  t.after(() => reader.close());
  const interrupted = new Error('legacy disarm interrupted');
  const graphql = f.github.graphql;
  let atDisarm, afterRestart = false, restored = false;
  f.github.graphql = async (...args) => {
    if (args[0].includes('disablePullRequestAutoMerge(input:')) {
      if (!afterRestart) {
        const original = reader.review(first.id);
        const retry = reader.active(1);
        atDisarm = [original.reason, original.check_run_id, retry?.status, retry?.attempt, retry?.head_sha];
      }
      if (!restored) throw interrupted;
    }
    return graphql(...args);
  };
  f.scheduler.publisher.terminal = async () => { throw new Error('github_cached_token_unavailable'); };
  f.scheduler.fetch = async () => ({ status: 404 });
  await f.scheduler.poll(f.store.review(first.id));
  await interruptedLive.promise;
  await f.scheduler.runnerLossDrain;
  assert.deepEqual(atDisarm, ['runner_lost_terminal_pending', 91, 'queued', 2, first.head_sha]);
  assert.ok(reader.armedApproval(1));

  afterRestart = true;
  const terminals = [], starts = [];
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const checkGitHub = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, now: f.scheduler.now,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => {
      terminals.push([method, new URL(url).pathname, JSON.parse(body).conclusion, Boolean(reader.armedApproval(1))]);
      return restored ? Response.json({ id: 91 }) : new Response('check unavailable', { status: 503 });
    } });
  checkGitHub.cachedToken = { token: 'fixture-token', expiresAt: f.scheduler.now() + 3600000 };
  const publisher = new Publisher({ github: checkGitHub, store: reader, now: f.scheduler.now });
  const startedAt = f.scheduler.now();
  const restarted = new Scheduler({ store: reader, github: f.github, now: f.scheduler.now, mirror: f.scheduler.mirror,
    workRoot: join(f.root, 'work'), sessionsRoot: join(f.root, 'sessions'), approval: new Approval({ github: f.github, store: reader }),
    log: event => { if (event.event === 'runner_loss_retry_disarm_failed') interruptedRecovery.resolve(); },
    publisher: { ...f.scheduler.publisher, queued: async row => reader.update(row.id, { check_run_id: 92 }),
      terminal: publisher.terminal.bind(publisher) },
    fetchImpl: async (url, { method }) => { if (method === 'POST') starts.push(url); return { status: 202 }; } });
  f.setNow(startedAt + 60000);
  await restarted.recover();
  await interruptedRecovery.promise;
  await restarted.runnerLossDrain;
  const retry = reader.active(1);
  const exactPath = `/repos/${f.github.repo}/check-runs/91`;
  assert.deepEqual(terminals, [['PATCH', exactPath, 'failure', true]]);
  assert.equal(reader.review(first.id).reason, 'runner_lost_terminal_pending');
  assert.deepEqual(starts, []);
  assert.equal(retry.status, 'queued');
  assert.equal(retry.check_run_id, null);
  assert.ok(reader.armedApproval(1));
  restored = true;
  await restarted.executionPump();
  assert.deepEqual(starts, [], 'revocation failure backs off the queued retry');
  f.setNow(f.scheduler.now() + 60000);
  await restarted.executionPump();
  await restarted.disarm(1);
  await restarted.executionPump();
  assert.equal(reader.armedApproval(1), undefined);
  assert.equal(reader.active(1).id, retry.id);
  assert.equal(reader.review(retry.id).check_run_id, 92);
  assert.equal(starts.length, 1);
  f.setNow(startedAt + 360000);
  await restarted.tickNow();
  await restarted.runnerLossDrain;
  assert.deepEqual(terminals, [['PATCH', exactPath, 'failure', true], ['PATCH', exactPath, 'failure', false]]);
  assert.equal(reader.review(first.id).reason, 'runner_lost');
});

test('a comment absorbed by the same queued runner-loss retry cannot bypass armed revocation', async t => {
  const f = await fixture(t);
  const native = nativeApprovalFixture(f);
  armReceipt(f, native);
  native.pr.user = { id: 123 };
  const first = f.store.enqueue({ pr: 1, head_sha: native.pr.head.sha, base_ref: 'main', due: 0, reason: 'synchronize' }, 2);
  const lost = f.store.update(first.id, { status: 'running', check_run_id: 91, run_id: 'lost' });
  f.github.graphql = async () => { throw new Error('revocation unavailable'); };
  f.scheduler.fetch = async () => ({ status: 404 });
  await f.scheduler.poll(lost);
  const retry = f.store.active(1);
  await f.scheduler.commentRereview({ pr: 1, due: f.scheduler.now(), commenter: native.pr.user });
  assert.equal(f.store.active(1).id, retry.id);
  assert.equal(f.store.review(retry.id).reason, 'comment_rereview');
  await f.scheduler.executionPump();
  assert.ok(f.store.armedApproval(1));
  assert.equal(f.store.review(retry.id).check_run_id, null);
  assert.equal(f.store.review(retry.id).status, 'queued');
  assert.equal(f.calls.some(([method]) => method === 'POST'), false);
});

test('a pending runner-loss retry revocation does not reserve the only runner slot', { timeout: 5000 }, async t => {
  const f = await fixture(t, { concurrency: 1 });
  const native = nativeApprovalFixture(f);
  armReceipt(f, native);
  const first = f.store.enqueue({ pr: 1, head_sha: native.pr.head.sha, base_ref: 'main', due: 0, reason: 'synchronize' }, 2);
  const lost = f.store.update(first.id, { status: 'running', check_run_id: 91, run_id: 'lost' });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const graphql = f.github.graphql;
  let revocations = 0;
  f.github.graphql = async (...args) => {
    if (args[0].includes('disablePullRequestAutoMerge(input:')) {
      revocations++;
      entered.resolve();
      await release.promise;
    }
    return graphql(...args);
  };
  f.github.paginate = async () => [
    { ...native.pr, number: 1, labels: [{ name: 'merge-priority:0' }] },
    { ...native.pr, number: 2, labels: [] },
  ];
  const fetch = f.scheduler.fetch;
  f.scheduler.fetch = async (url, options) => options.method === 'GET' ? { status: 404 } : fetch(url, options);
  const handling = f.scheduler.poll(lost);
  await entered.promise;
  const retry = f.store.active(1);
  const other = f.store.enqueue({ pr: 2, head_sha: retry.head_sha, base_ref: 'main', due: 0, reason: 'synchronize' }, f.scheduler.now() + 1);
  const starts = await f.scheduler.refill();
  try {
    assert.equal(f.scheduler.starting.has(retry.id), false, 'the armed retry must not reserve the runner slot');
    await Promise.all(starts);
    assert.deepEqual([...await f.scheduler.reconcileArmed()], [1]);
    assert.equal(f.store.review(retry.id).check_run_id, null);
    assert.equal(f.store.review(other.id).status, 'running');
    assert.ok(f.store.armedApproval(1));
    assert.equal(revocations, 1);
  } finally {
    release.resolve();
    await Promise.all([handling, ...starts]);
  }
  await f.scheduler.disarm(1);
  assert.equal(f.store.armedApproval(1), undefined);
});

test('off-mode startup revokes a legacy arm without releasing the pending lost check or future retry', async t => {
  const f = await fixture(t);
  const native = nativeApprovalFixture(f);
  armReceipt(f, native);
  f.scheduler.mode = 'off';
  const review = { pr: 1, head_sha: native.pr.head.sha, base_ref: 'main', reason: 'runner_lost' };
  const now = f.scheduler.now();
  const original = f.store.enqueue({ ...review, due: now }, now);
  f.store.update(original.id, { status: 'failed', reason: 'runner_lost_terminal_pending',
    check_run_id: 91, conclusion: 'failure', finished_at: now });
  const retry = f.store.enqueue({ ...review, attempt: 2, due: now + 60000 }, now);
  const pending = f.store.review(original.id);

  await f.scheduler.recover();

  assert.equal(native.pr.auto_merge, null);
  assert.equal(f.store.armedApproval(1), undefined);
  assert.deepEqual(f.store.review(original.id), pending);
  assert.deepEqual(f.store.active(1), retry);
  assert.deepEqual(f.calls, []);
});

test('armed reconcile retains a receipt until revocation is observed, not just acknowledged', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  const { row } = armReceipt(f, native); native.pr.draft = true;
  const graphql = f.github.graphql;
  f.github.graphql = async () => ({ disablePullRequestAutoMerge: { pullRequest: { id: native.pr.node_id } } });
  await f.scheduler.reconcile(); assert.equal(f.store.approval(row.publication_id).armed, 1);
  f.github.graphql = graphql;
  await f.scheduler.reconcile(); assert.equal(f.store.approval(row.publication_id).armed, 0);
});
test('armed reconcile clears closed PR receipts even though open-PR enumeration excludes them', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  const { row } = armReceipt(f, native); native.pr.state = 'closed';
  await f.scheduler.reconcile();
  assert.equal(f.store.approval(row.publication_id).armed, 0);
  assert.equal(native.calls.some((call) => call.method !== 'GET'), false);
});
for (const change of ['superseded', 'non-approve', 'human-owned']) {
  test(`armed reconcile handles ${change} independently of review eligibility`, async (t) => {
    const f = await fixture(t), native = nativeApprovalFixture(f);
    const { row, report } = armReceipt(f, native);
    if (change === 'superseded') native.pr.head.sha = sha('b');
    if (change === 'non-approve') {
      report.verdict.decision = 'block'; f.store.update(row.id, { result_json: JSON.stringify(report) });
    }
    if (change === 'human-owned') {
      native.pr.draft = true;
      native.pr.auto_merge = { enabled_by: { id: 1004, login: 'example-owner' } };
    }
    await f.scheduler.reconcile();
    assert.equal(f.store.approval(row.publication_id).armed, 0);
    const disables = native.calls.filter((call) => call.query?.includes('disablePullRequestAutoMerge(input:'));
    assert.equal(disables.length, change === 'human-owned' ? 0 : 1);
    assert.equal(native.calls.some((call) => call.method === 'POST' || call.method === 'PUT'
      || call.query?.includes('enablePullRequestAutoMerge(input:')), false);
  });
}

test('failed armed cleanup is attempted once per sweep even when an eligible queued delivery also needs disarm', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  const { row } = armReceipt(f, native);
  native.pr.head.sha = sha('b');
  const payload = rerequestPayload(f); payload.check_run.head_sha = sha('b');
  f.store.receiveDelivery('new-head-rerequest', 'check_run', payload, 1);
  const graphql = f.github.graphql; let attempts = 0;
  f.github.graphql = async (...args) => {
    if (args[0].includes('disablePullRequestAutoMerge(input:') && ++attempts === 1) throw new Error('Transient revoke failure');
    return graphql(...args);
  };
  await f.scheduler.reconcile();
  assert.equal(attempts, 1); assert.equal(f.store.approval(row.publication_id).armed, 1);
  assert.equal(f.store.active(1), undefined);
  assert.equal(f.store.get("SELECT state FROM deliveries WHERE id='new-head-rerequest'").state, 'received');
  f.setNow(1060001);
  await f.scheduler.reconcile();
  assert.equal(attempts, 2); assert.equal(f.store.approval(row.publication_id).armed, 0);
  assert.equal(f.store.active(1).head_sha, sha('b'));
  assert.equal(f.store.get("SELECT state FROM deliveries WHERE id='new-head-rerequest'").state, 'processed');
});

async function exhaustedFenceFixture(t) {
  const f = await fixture(t), native = nativeApprovalFixture(f), saved = completedApprovalRow(f);
  const receivedAt = 90000000;
  f.setNow(receivedAt + 1000);
  f.store.receiveDelivery('exhausted-fence', 'check_run', rerequestPayload(f), receivedAt);
  f.store.run("UPDATE deliveries SET attempts=3 WHERE id='exhausted-fence'");
  f.store.run('UPDATE rerequests SET next_attempt_at=?', receivedAt + 60000);
  return { f, native, ...saved, receivedAt };
}
test('live exhausted approval fence skips only its PR; bookkeeping, pruning and unrelated dispatch proceed', async (t) => {
  const { f, native, row } = await exhaustedFenceFixture(t), logs = [];
  f.scheduler.log = (event) => logs.push(event);
  const other = { number: 2, state: 'open', draft: false, head: { sha: sha('b'), ref: 'other', repo: { full_name: f.github.repo } }, base: { ref: 'main' } };
  const request = f.github.request, paginate = f.github.paginate;
  f.github.request = async (method, path, ...args) => path.endsWith('/pulls/2')
    ? structuredClone(other) : request(method, path, ...args);
  f.github.paginate = async (path, ...args) => path.endsWith('/pulls?state=open')
    ? [structuredClone(native.pr), structuredClone(other)] : paginate(path, ...args);
  const queued = await f.scheduler.enqueue({ base_ref: 'main', pr: 2, head_sha: sha('b'), due: 0, reason: 'opened' });
  assert.throws(() => f.scheduler.approvalCheckpoint(row), /publication_cancelled/u);
  await f.scheduler.tick();
  assert.equal(f.store.review(queued.id).status, 'running');
  assert.equal(f.scheduler.lastReconcileAt, 90001000);
  assert.equal(f.scheduler.lastPruneAt, 90001000);
  assert.equal(f.scheduler.lastTickCompletedAt, 90001000);
  assert.deepEqual(f.scheduler.lastReconcileCounts, { skipped: 1, failed: 0, recovered: 0, deferred: 0 });
  assert.ok(logs.some((event) => event.event === 'reconcile_pr_skipped' && event.pr === 1));
  assert.equal(native.calls.some((call) => call.method === 'POST' || call.method === 'PUT'
    || call.query?.includes('enablePullRequestAutoMerge(input:')), false);
  assert.equal(f.scheduler.hasPendingEnqueue(row), true);
});
for (const step of ['approval', 'enqueue', 'disarm']) {
  test(`per-PR ${step} failure is logged and counted without stopping the sweep`, async (t) => {
    const f = await fixture(t), native = nativeApprovalFixture(f), logs = [];
    f.scheduler.log = (event) => logs.push(event);
    const { row, report } = step === 'disarm' ? armReceipt(f, native) : completedApprovalRow(f);
    if (step === 'approval') f.scheduler.approveCompleted = async () => { throw new Error('Fixture approval failure'); };
    if (step === 'enqueue') {
      f.store.run('UPDATE reviews SET base_ref=NULL WHERE id=?', row.id);
      f.scheduler.enqueue = async () => { throw new Error('Fixture enqueue failure'); };
    }
    if (step === 'disarm') {
      native.pr.draft = true; f.github.graphql = async () => { throw new Error('Fixture disarm failure'); };
    }
    await f.scheduler.reconcile();
    assert.equal(f.scheduler.lastReconcileAt, 1000000);
    assert.equal(f.scheduler.lastReconcileCounts.failed, 1);
    assert.ok(logs.some((event) => event.pr === 1
      && event.event === (step === 'disarm' ? 'approval_disarm_retry_pending' : 'reconcile_pr_failed')));
    assert.ok(logs.some((event) => event.event === 'reconcile_completed'));
  });
}
test('a PR inspection failure does not stop later reconciliation or queued execution', async (t) => {
  const f = await queuedReviews(t, [{ pr: 2, created: 1 }]);
  const logs = [];
  f.scheduler.log = (event) => logs.push(event);
  f.scheduler.lastReconcileAt = 0;
  for (const number of [1, 3]) {
    f.prs.set(number, { ...structuredClone(f.prs.get(2)), number });
  }
  f.scheduler.shepherdBefore = async (number) => {
    if (number === 1) throw new Error('GitHub check-suites HTTP 403');
    return null;
  };
  await f.scheduler.tick();
  assert.equal(f.store.active(2).status, 'running');
  assert.equal(f.store.active(3).status, 'running');
  assert.equal(f.scheduler.lastReconcileCounts.failed, 1);
  assert.ok(logs.some((row) => row.event === 'reconcile_pr_failed' && row.pr === 1));
});

test('global open-PR enumeration failure still advances reconciliation bookkeeping', async (t) => {
  const f = await fixture(t);
  f.github.paginate = async () => { throw new Error('Fixture enumeration failure'); };
  await f.scheduler.reconcile();
  assert.equal(f.scheduler.lastReconcileAt, 1000000);
  assert.equal(f.scheduler.lastReconcileCounts.failed, 1);
});


test('failed requested review does not satisfy the request; backoff recovery queues another fresh row', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f), { row: old } = completedApprovalRow(f);
  f.store.receiveDelivery('monotonic-request', 'check_run', rerequestPayload(f), 1000000);
  await f.scheduler.processDelivery('monotonic-request');
  const first = f.store.active(1), request = f.store.get('SELECT * FROM rerequests');
  assert.equal(first.rerequest_watermark, request.id);
  f.store.update(first.id, { status: 'failed', conclusion: 'neutral' });
  assert.equal(f.store.get('SELECT satisfied_by_review_id FROM rerequests').satisfied_by_review_id, null);
  assert.throws(() => f.scheduler.approvalCheckpoint(old), /publication_cancelled/u);
  f.setNow(request.next_attempt_at); await f.scheduler.reconcile();
  const retry = f.store.active(1);
  assert.equal(retry.reason, 'rerequest_recovered'); assert.notEqual(retry.id, first.id);
  assert.equal(f.scheduler.hasPendingEnqueue(old), true);
  f.setNow(request.next_attempt_at + 7200000);
  assert.equal(f.scheduler.hasPendingEnqueue(old), true, 'There is no time expiry');
  assert.equal(native.calls.some((call) => call.method === 'POST' || call.method === 'PUT'
    || call.query?.includes('enablePullRequestAutoMerge(input:')), false);
});
test('older running review completing after request cannot satisfy it or approve', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f), row = publicationRow(f), report = verdictReport(f);
  f.scheduler.publisher.completed = async () => 'success';
  f.store.receiveDelivery('during-review', 'check_run', rerequestPayload(f), 1000000);
  f.store.publicationIntent(row, report);
  await f.scheduler.publishNow(row, report);
  assert.equal(f.store.review(row.id).status, 'completed');
  assert.equal(f.store.get('SELECT satisfied_by_review_id FROM rerequests').satisfied_by_review_id, null);
  assert.equal(native.calls.some((call) => call.method !== 'GET'), false);
});
for (const reason of ['rerequested', 'rerequest_recovered', 'restart', 'ambiguous_rereview', 'batch_fallback']) {
  test(`${reason} must run a fresh reviewer, never carry prior evidence`, async (t) => {
    const f = await fixture(t); completedApprovalRow(f);
    f.scheduler.mirror.carry = () => assert.fail('Reason is not in the carry allowlist');
    const row = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason });
    await f.scheduler.start(row);
    assert.equal(f.store.review(row.id).status, 'running');
    assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
  });
}
for (const change of ['closed', 'superseded']) {
  test(`${change} PR makes its durable request moot`, async (t) => {
    const f = await fixture(t), native = nativeApprovalFixture(f);
    completedApprovalRow(f); f.store.receiveDelivery('moot-request', 'check_run', rerequestPayload(f), 1);
    await f.scheduler.processDelivery('moot-request');
    const request = f.store.get('SELECT * FROM rerequests');
    if (change === 'closed') native.pr.state = 'closed'; else native.pr.head.sha = sha('b');
    f.setNow(request.next_attempt_at); await f.scheduler.reconcile();
    assert.notEqual(f.store.get('SELECT moot_at FROM rerequests').moot_at, null);
    assert.equal(f.store.get('SELECT satisfied_by_review_id FROM rerequests').satisfied_by_review_id, null);
  });
}

test('unresolved durable requests retry at startup and indefinitely with persisted bounded backoff', async (t) => {
  const f = await fixture(t); nativeApprovalFixture(f); const { row } = completedApprovalRow(f);
  f.store.receiveDelivery('indefinite-request', 'check_run', rerequestPayload(f), 1);
  f.github.paginate = async () => { throw new Error('Fixture lookup failure'); };
  await f.scheduler.recover();
  let request = f.store.get('SELECT * FROM rerequests');
  assert.equal(request.attempts, 1);
  for (let i = 0; i < 5; i++) {
    f.setNow(request.next_attempt_at);
    await f.scheduler.reconcile();
    const next = f.store.get('SELECT * FROM rerequests');
    assert.equal(next.attempts, request.attempts + 1);
    assert.ok(next.next_attempt_at - f.scheduler.now() <= 600000);
    request = next;
  }
  assert.ok(request.attempts > 3);
  assert.equal(request.satisfied_by_review_id, null); assert.equal(request.moot_at, null);
  assert.throws(() => f.scheduler.approvalCheckpoint(row), /publication_cancelled/u);
});

test('stale synchronize or close events cannot mark a still-current live request moot', async (t) => {
  const f = await fixture(t); nativeApprovalFixture(f); const { row } = completedApprovalRow(f);
  f.store.receiveDelivery('current-request', 'check_run', rerequestPayload(f), 1);
  await f.scheduler.processDelivery('current-request');
  await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('b'), due: 0, reason: 'synchronize' });
  await f.scheduler.cancel(1, 'closed');
  assert.equal(f.store.get('SELECT moot_at FROM rerequests').moot_at, null);
  assert.throws(() => f.scheduler.approvalCheckpoint(row), /publication_cancelled/u);
});

test('every scheduler tick refreshes effective approve admission before work', async (t) => {
  const f = await fixture(t); let mode = 'approve', checks = 0;
  f.scheduler.admission = { refresh: async () => { checks++; return { mode }; } };
  await f.scheduler.tick(); assert.equal(f.scheduler.mode, 'approve');
  mode = 'advisory'; await f.scheduler.tick(); assert.equal(f.scheduler.mode, 'advisory');
  mode = 'approve'; await f.scheduler.tick(); assert.equal(f.scheduler.mode, 'approve');
  assert.equal(checks, 3);
});

test('admission degradation preserves an exact-head approval without granting merge authority', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  const { row, report } = completedApprovalRow(f);
  const state = { mode: 'approve', modeDegraded: null };
  f.scheduler.admission = { state, refresh: async () => state };
  f.scheduler.approval.admit = async () => state.mode === 'approve';
  f.scheduler.lastReconcileAt = f.scheduler.now();
  await f.scheduler.approveCompleted(row, report);
  state.mode = 'advisory'; state.modeDegraded = 'approve→advisory';
  await f.scheduler.tick();
  await f.scheduler.reconcile();
  assert.equal(f.store.approval(row.publication_id).armed, 0);
  assert.equal(native.pr.auto_merge, null);
  state.mode = 'approve'; state.modeDegraded = null;
  await f.scheduler.tick();
  await f.scheduler.reconcile();
  assert.equal(native.calls.filter(call => call.query?.includes('enablePullRequestAutoMerge(input:')).length, 0);
  assert.equal(native.calls.filter(call => call.method === 'POST').length, 1);
  assert.equal(native.calls.filter(call => call.query?.includes('disablePullRequestAutoMerge(input:')).length, 0);
});


for (const outcome of ['failed:approval_admission_failed', 'failed:approval_interrupted',
  'approval_review_blocked', 'reserved', 'armed', 'unknown']) {
  for (const mode of ['advisory', 'off']) {
    test(`unconfirmed ${outcome} arm is retried and disarmed without admission in ${mode}`, async (t) => {
      const f = await fixture(t), native = nativeApprovalFixture(f);
      const { row } = armReceipt(f, native);
      f.store.updateApproval(row.publication_id, { outcome, github_review_id: null }, 2);
      f.scheduler.mode = mode;
      f.scheduler.approval.mode = mode;
      f.scheduler.approval.admit = async () => { throw new Error('cleanup must not ask admission'); };
      const graphql = f.github.graphql;
      let attempts = 0;
      f.github.graphql = async (...args) => {
        if (args[0].includes('disablePullRequestAutoMerge(input:') && ++attempts === 1) {
          throw new Error('Transient disable failure');
        }
        return graphql(...args);
      };
      assert.deepEqual([...(await f.scheduler.reconcileArmed())], [row.pr]);
      assert.equal(f.store.approval(row.publication_id).armed, 1);
      assert.ok(native.pr.auto_merge);
      assert.equal((await f.scheduler.reconcileArmed()).size, 0);
      assert.equal(f.store.approval(row.publication_id).armed, 0);
      assert.equal(native.pr.auto_merge, null);
      assert.equal(attempts, 2);
      await f.scheduler.reconcileArmed();
      assert.equal(attempts, 2);
      assert.equal(native.calls.filter(call => call.method === 'POST' || call.method === 'PUT'
        || call.query?.includes('enablePullRequestAutoMerge(input:')).length, 0);
    });
  }
}

test('fresh admission loss during polling leaves other confirmed approvals armed', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  const { row } = armReceipt(f, native);
  f.scheduler.lastReconcileAt = f.scheduler.now();
  const state = { mode: 'approve' };
  f.scheduler.admission = { state, refresh: async () => state };
  const running = await f.scheduler.enqueue({ base_ref: 'main', pr: 2, head_sha: sha('c'), due: f.scheduler.now(), reason: 'fixture' });
  f.store.update(running.id, { status: 'running' });
  f.scheduler.pollNow = async () => { state.mode = 'advisory'; };
  await f.scheduler.tick();
  assert.equal(f.scheduler.mode, 'advisory');
  assert.equal(f.store.approval(row.publication_id).armed, 1); assert.ok(native.pr.auto_merge);
});

test('failed daily prune is counted and logged without starving queued dispatch', async (t) => {
  const f = await fixture(t); f.setNow(90001000);
  f.scheduler.lastReconcileAt = f.scheduler.now();
  await f.scheduler.handle({ type: 'enqueue', pr: 1, head_sha: sha('c'),
    due: f.scheduler.now(), reason: 'fixture' });
  let attempts = 0; const logs = [];
  f.scheduler.log = event => logs.push(event);
  f.scheduler.prune = async () => { attempts++; throw new Error('Read-only filesystem'); };
  await f.scheduler.tick();
  assert.equal(f.store.counts().running, 1);
  assert.equal(f.scheduler.lastPruneAt, 90001000);
  assert.equal(f.scheduler.pruneFailures, 1);
  assert.deepEqual(logs.find(event => event.event === 'prune_failed'), { event: 'prune_failed', failures: 1 });
  await f.scheduler.tick(); assert.equal(attempts, 1);
});

for (const operation of ['recover', 'tick']) {
  test(`off mode ${operation} disarms bot-owned receipts without reviewing or approving`, async (t) => {
    const f = await fixture(t), native = nativeApprovalFixture(f);
    const { row } = armReceipt(f, native);
    f.scheduler.mode = 'off';
    f.scheduler.approval = new Approval({ store: f.store, github: f.github, mode: 'off' });
    await f.scheduler[operation]();
    assert.equal(f.store.approval(row.publication_id).armed, 0);
    assert.equal(native.pr.auto_merge, null);
    assert.equal(native.calls.filter(call => call.query?.includes('disablePullRequestAutoMerge(input:')).length, 1);
    assert.deepEqual(native.calls.filter(call => call.method === 'POST' || call.method === 'PUT'
      || call.query?.includes('enablePullRequestAutoMerge(input:')), []);
    assert.deepEqual(f.calls, []);
  });
}


test('non-main target intake, reconciliation and re-request never start a review', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  native.pr.base.ref = 'release';
  assert.equal(await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' }), null);
  await f.scheduler.reconcile();
  assert.equal(f.store.counts().queued, 0);
  f.store.receiveDelivery('unsupported-target', 'check_run', rerequestPayload(f), f.scheduler.now());
  await f.scheduler.processDelivery('unsupported-target');
  assert.equal(f.store.counts().queued, 0);
  assert.equal(f.store.get('SELECT moot_at FROM rerequests').moot_at, f.scheduler.now());
  assert.equal(native.calls.some(call => call.method === 'POST' || call.method === 'PUT' || call.query?.includes('enablePullRequestAutoMerge(input:')), false);
});

test('edited target cancels and disarms same-head work; retargeting main starts a fresh review', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  let row = await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
  row = f.store.update(row.id, { status: 'running', run_id: '1-cccccccccccc-12345678' });
  f.store.reserveApproval(row, native.pr.node_id, f.scheduler.now());
  f.store.updateApproval(row.publication_id, { armed: 1, outcome: 'armed' }, f.scheduler.now());
  native.pr.auto_merge = { enabled_by: { id: 1002, login: 'example-review[bot]' } };
  native.pr.base.ref = 'release';
  const edit = () => ({ repository: { full_name: f.github.repo }, action: 'edited',
    pull_request: structuredClone(native.pr), changes: { base: { ref: { from: 'main' } } } });
  f.store.receiveDelivery('retarget-out', 'pull_request', edit(), f.scheduler.now());
  await f.scheduler.processDelivery('retarget-out');
  assert.equal(f.store.review(row.id).status, 'cancelled');
  assert.equal(f.store.approval(row.publication_id).armed, 0);
  assert.equal(native.pr.auto_merge, null);
  assert.ok(f.calls.some(([method]) => method === 'DELETE'));
  assert.equal(native.calls.some(call => call.method === 'POST'), false);
  native.pr.base.ref = 'main';
  f.store.receiveDelivery('retarget-main', 'pull_request', edit(), f.scheduler.now());
  await f.scheduler.processDelivery('retarget-main');
  const fresh = f.store.active(1);
  assert.notEqual(fresh.id, row.id);
  assert.equal(fresh.base_ref, 'main');
  assert.equal(fresh.reason, 'retargeted');
  let prepared = false;
  f.scheduler.mirror.carry = () => assert.fail('Retargeting cannot reuse a prior review');
  f.scheduler.mirror.prepare = async () => { prepared = true; return { base_sha: sha('d') }; };
  await f.scheduler.start(fresh);
  assert.equal(prepared, true);
  assert.equal(f.store.review(fresh.id).status, 'running');
});

for (const stage of ['start', 'publish']) {
  test(`missed retarget webhook is fenced at ${stage}`, async (t) => {
    const f = await fixture(t), native = nativeApprovalFixture(f);
    let row = await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
    if (stage === 'publish') row = f.store.update(row.id, { status: 'running' });
    native.pr.base.ref = 'release';
    if (stage === 'start') await f.scheduler.start(row);
    else await assert.rejects(f.scheduler.checkpoint(row), /publication_cancelled/u);
    assert.equal(f.store.review(row.id).status, 'cancelled');
    assert.equal(f.calls.some(([method]) => method === 'POST'), false);
    assert.equal(native.calls.some(call => call.method === 'POST'), false);
  });
}
test('unbound historical review cannot approve and reconciliation queues fresh main evidence', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  const { row, report } = completedApprovalRow(f);
  f.store.run('UPDATE reviews SET base_ref=NULL WHERE id=?', row.id);
  assert.throws(() => f.scheduler.approvalCheckpoint(row), /publication_cancelled/u);
  await f.scheduler.reconcile();
  assert.notEqual(f.store.active(1).id, row.id);
  assert.equal(f.store.active(1).base_ref, 'main');
  assert.equal(native.calls.some(call => call.method === 'POST'), false);
});

test('cancelled check from an unbound migrated queued row cannot suppress fresh main review', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  const old = await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
  f.store.run('UPDATE reviews SET base_ref=NULL WHERE id=?', old.id);
  await f.scheduler.start(f.store.review(old.id));
  assert.equal(f.store.review(old.id).status, 'cancelled');
  const paginate = f.github.paginate;
  f.github.paginate = async (path, ...args) => path.includes('/check-runs?')
    ? [{ app: { id: Number(f.github.appId) }, head_sha: sha('c'), conclusion: 'cancelled' }]
    : paginate(path, ...args);
  await f.scheduler.reconcile();
  const fresh = f.store.active(1);
  assert.notEqual(fresh.id, old.id);
  assert.equal(fresh.base_ref, 'main');
  assert.equal(fresh.reason, 'reconcile');
  assert.equal(native.calls.some(call => call.method === 'POST'), false);
});
for (const status of ['queued', 'running', 'publishing']) {
  test(`unbound active ${status} row is replaced rather than counted as coverage`, async (t) => {
    const f = await fixture(t); nativeApprovalFixture(f);
    const old = await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
    f.store.run('UPDATE reviews SET base_ref=NULL WHERE id=?', old.id);
    if (status !== 'queued') f.store.update(old.id, { status, run_id: '1-cccccccccccc-12345678' });
    await f.scheduler.reconcile();
    assert.equal(f.store.review(old.id).status, 'cancelled');
    assert.notEqual(f.store.active(1).id, old.id);
    assert.equal(f.store.active(1).base_ref, 'main');
  });
}
for (const status of ['queued', 'running', 'publishing', 'completed']) {
  test(`exact-head main-bound ${status} row provides durable coverage`, async (t) => {
    const f = await fixture(t); nativeApprovalFixture(f);
    const row = status === 'completed' ? completedApprovalRow(f).row
      : await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
    if (['running', 'publishing'].includes(status)) f.store.update(row.id, { status });
    const before = f.store.get('SELECT COUNT(*) AS count FROM reviews').count;
    await f.scheduler.reconcile();
    assert.equal(f.store.get('SELECT COUNT(*) AS count FROM reviews').count, before);
  });
}

for (const conclusion of ['cancelled', 'skipped', 'success']) {
  test(`App ${conclusion} check alone is not main-bound review coverage`, async (t) => {
    const f = await fixture(t); nativeApprovalFixture(f);
    const paginate = f.github.paginate;
    f.github.paginate = async (path, ...args) => path.includes('/check-runs?')
      ? [{ app: { id: Number(f.github.appId) }, head_sha: sha('c'), conclusion }]
      : paginate(path, ...args);
    await f.scheduler.reconcile();
    assert.equal(f.store.active(1).base_ref, 'main');
    assert.equal(f.store.active(1).reason, 'reconcile');
  });
}

function seedEarlierBlocker(f, head_sha = sha('b')) {
  const earlier = f.store.enqueue({ pr: 1, head_sha, base_ref: 'main', due: 0, reason: 'opened' }, 1);
  f.store.update(earlier.id, { status: 'completed', conclusion: 'failure' });
  f.store.saveFindings(earlier, [{ severity: 'blocking', status: 'new', file: 'a.mjs', line: 3,
    title: 'Writes can be lost', scenario: 'A failed write is reported as successful.' }]);
  return earlier;
}

for (const interrupted of ['not-applied', 'applied', 'body-lost', 'reset', 404, 422]) {
  test(`runner loss keeps a single same-head retry across an interrupted terminal PATCH (${interrupted})`, async t => {
    const f = await fixture(t, { mergeLaneEnabled: false });
    const head = sha('c');
    const earlier = seedEarlierBlocker(f, head);
    f.store.update(earlier.id, { check_run_id: 90 });
    const first = f.store.enqueue({ pr: 1, head_sha: head, base_ref: 'main', due: 0, reason: 'comment_rereview' }, 2);
    f.store.update(first.id, { status: 'running', run_id: 'lost', check_run_id: 91 });
    const livePr = { number: 1, state: 'open', draft: false, head: { sha: head, repo: { full_name: f.github.repo } },
      base: { ref: 'main' } };
    const checks = new Map([[90, { status: 'completed', conclusion: 'failure' }], [91, { status: 'in_progress' }],
      [93, { status: 'in_progress' }]]);
    const terminals = [];
    const unrelated = f.store.enqueue({ pr: 2, head_sha: sha('b'), base_ref: 'main', due: 0, reason: 'restart', attempt: 2 }, 3);
    f.store.update(unrelated.id, { status: 'failed', reason: 'restart_terminal_pending', check_run_id: 93 });
    const store = new Store(join(f.root, 'state.sqlite'));
    t.after(() => store.close());
    let blocked = true;
    const rejected = Number.isInteger(interrupted);
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const createGithub = () => new GitHubApp({ appId: f.github.appId, repo: f.github.repo, now: f.scheduler.now,
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      fetchImpl: async (url, { method, body: json }) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/installation')) return Response.json({ id: 1 });
        if (path.endsWith('/access_tokens')) return Response.json({ token: 'fixture-token', expires_at: new Date(4600000).toISOString() });
        if (path.endsWith('/pulls/1')) return Response.json(livePr);
        if (path.endsWith('/pulls')) return Response.json([livePr]);
        if (path.includes('/commits/') && path.endsWith('/check-runs')) return Response.json({ check_runs: [] });
        const body = JSON.parse(json);
        if (method === 'POST') {
          assert.equal(path, `/repos/${f.github.repo}/check-runs`);
          assert.equal(body.head_sha, head);
          assert.match(body.external_id, /^review:1:/u);
          assert.equal(checks.has(92), false, 'retry creates just one check');
          checks.set(92, body);
          return Response.json({ id: 92 });
        }
        assert.equal(method, 'PATCH');
        const id = Number(path.split('/').at(-1));
        if (body.status === 'completed' && id !== 93) {
          if (!terminals.length) {
            const intent = store.review(first.id);
            const replacement = store.active(1);
            // Defer this assertion until after poll so a transport error handler
            // cannot accidentally swallow the assertion from inside fetch.
            atFirstPatch = [intent.status, intent.reason, intent.check_run_id,
              replacement?.pr, replacement?.head_sha, replacement?.attempt];
          }
          terminals.push([id, body.conclusion]);
          if (blocked) {
            if (rejected) return new Response('check unavailable', { status: interrupted });
            if (interrupted === 'applied' || interrupted === 'body-lost') Object.assign(checks.get(id), body);
            if (interrupted === 'body-lost') return new Response('{"id":', { status: 200 });
            if (interrupted === 'reset') throw reset;
            throw new Error('github_timeout');
          }
        }
        Object.assign(checks.get(id), body);
        return Response.json({ id });
      } });
    const reset = new TypeError('fetch failed', { cause: Object.assign(new Error('connection reset'), { code: 'ECONNRESET' }) });
    let atFirstPatch;
    const github = createGithub();
    await github.request('GET', `/repos/${github.repo}/pulls/1`);
    Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store, now: f.scheduler.now }) });
    f.scheduler.fetch = async () => ({ status: 404 });
    await f.scheduler.poll(f.store.review(first.id));
    await f.scheduler.runnerLossDrain;
    assert.deepEqual(atFirstPatch, ['failed', 'runner_lost_terminal_pending', 91, 1, head, 2]);
    assert.deepEqual(terminals, [[91, 'failure']]);
    assert.equal(checks.get(91).status, ['applied', 'body-lost'].includes(interrupted) ? 'completed' : 'in_progress');

    const posts = [];
    const restartedGitHub = createGithub();
    const restarted = new Scheduler({ store, github: restartedGitHub, mergeLaneEnabled: false, mirror: f.scheduler.mirror,
      workRoot: join(f.root, 'work'), sessionsRoot: join(f.root, 'sessions'), now: f.scheduler.now,
      publisher: new Publisher({ github: restartedGitHub, store, now: f.scheduler.now }),
      fetchImpl: async (url, { method }) => {
        if (method !== 'POST') return { status: 404 };
        posts.push(url);
        return { status: 202 };
      } });
    const retry = store.active(1);
    assert.deepEqual([retry?.pr, retry?.head_sha, retry?.attempt], [1, head, 2]);
    assert.notEqual(retry.id, earlier.id);
    f.setNow(restarted.now() + 60000);
    await restarted.recover();
    assert.equal(checks.get(93).status, 'completed', 'the rejected runner-loss write cannot starve the next row');
    assert.equal(store.active(1).id, retry.id);
    assert.equal(store.review(retry.id).check_run_id, 92);
    assert.equal(checks.get(92).status, 'in_progress');
    assert.equal(posts.length, 1);

    await restarted.runnerLossDrain;
    restarted.lastReconcileAt = restarted.now();
    await restarted.tickNow();
    await restarted.runnerLossDrain;
    assert.equal(terminals.length, 2, 'the failed replay backs off without aborting maintenance');
    assert.equal(store.review(first.id).reason, 'runner_lost_terminal_pending');
    blocked = false;
    f.setNow(restarted.now() + 60000);
    restarted.lastReconcileAt = restarted.now();
    await restarted.tickNow();
    await restarted.runnerLossDrain;
    assert.equal(terminals.length, 2, 'a repeated rejection backs off for longer');
    f.setNow(store.review(first.id).due_at);
    restarted.lastReconcileAt = restarted.now();
    await restarted.tickNow();
    await restarted.runnerLossDrain;
    assert.deepEqual(terminals, [[91, 'failure'], [91, 'failure'], [91, 'failure']]);
    assert.equal(checks.get(91).status, 'completed');
    assert.equal(checks.get(92).status, 'in_progress', 'historical replay cannot complete the retry');
    assert.deepEqual(checks.get(90), { status: 'completed', conclusion: 'failure' });
    await restarted.poll(store.review(retry.id));
    await restarted.tickNow();
    await restarted.runnerLossDrain;
    await restarted.reconcileReview(livePr);
    assert.equal(store.active(1), undefined);
    assert.deepEqual(terminals, [[91, 'failure'], [91, 'failure'], [91, 'failure'], [92, 'failure']]);
    assert.equal(store.all('SELECT id FROM reviews WHERE pr=1').length, 3, 'earlier review and exactly two attempts');
  });
}

test('a stalled runner-loss PATCH does not hold up admission, cold recovery or delivery maintenance', { timeout: 5000 }, async t => {
  const logs = [];
  const f = await fixture(t, { mergeLaneEnabled: false, log: event => logs.push(event) });
  const first = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
  const pending = f.store.update(first.id, { status: 'failed', reason: 'runner_lost_terminal_pending', check_run_id: 91,
    conclusion: 'neutral', due_at: f.scheduler.now() });
  const retry = f.store.enqueue({ pr: 1, head_sha: first.head_sha, base_ref: 'main', due: 0, reason: 'runner_lost', attempt: 2 }, 2);
  const patches = [];
  const dispatched = Promise.withResolvers();
  const reply = Promise.withResolvers();
  t.after(() => reply.resolve({ id: 91 }));
  const secret = 'fixture-runner-loss';
  const server = createWebhookServer({ store: f.store, scheduler: f.scheduler, secret });
  t.after(() => server.listening && new Promise(resolve => server.close(resolve)));
  const livePr = { number: 2, state: 'open', draft: false, head: { sha: sha('b'), repo: { full_name: f.github.repo } },
    base: { ref: 'main' } };
  const realPublisher = new Publisher({ github: f.github, store: f.store, now: f.scheduler.now });
  f.scheduler.publisher.terminal = realPublisher.terminal.bind(realPublisher);
  f.github.request = async (method, path) => {
    if (method === 'PATCH') {
      patches.push(path);
      dispatched.resolve();
      return reply.promise;
    }
    if (path.endsWith('/pulls/2')) return livePr;
    return { ...livePr, number: 1, head: { ...livePr.head, sha: first.head_sha } };
  };
  const recovery = f.scheduler.recover({ waitForPublications: false });
  await dispatched.promise;
  // Recovery has no network wait left in this fixture once the drain detaches.
  const recovered = await Promise.race([recovery.then(() => true), new Promise(resolve => setImmediate(() => resolve(false)))]);
  if (!recovered) {
    reply.resolve({ id: 91 });
    await recovery;
  }
  assert.ok(recovered, 'startup returned before the stalled PATCH responded');
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const body = JSON.stringify({ action: 'opened', number: 2, pull_request: livePr, repository: { full_name: f.github.repo } });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/github`, { method: 'POST', body,
    headers: { 'x-github-event': 'pull_request', 'x-github-delivery': 'unrelated-delivery',
      'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') } });
  assert.equal(response.status, 202);
  f.scheduler.lastReconcileAt = f.scheduler.now();
  await f.scheduler.tick();
  await f.scheduler.tick();
  assert.equal(f.store.active(2)?.head_sha, sha('b'));
  assert.equal(f.store.active(1)?.id, retry.id);
  assert.equal(f.store.review(retry.id).status, 'running');
  assert.equal(f.store.review(first.id).reason, pending.reason);
  const exactPath = `/repos/${f.github.repo}/check-runs/91`;
  assert.deepEqual(patches, [exactPath]);
  reply.resolve({ id: 91 });
  await f.scheduler.runnerLossDrain;
  assert.equal(f.store.review(first.id).reason, 'runner_lost');
  assert.deepEqual(patches, [exactPath]);
  assert.deepEqual(logs.filter(event => event.event === 'runner_lost_terminal_local_failure'), []);
});

for (const status of [422, 503]) {
  test(`in-flight runner-loss HTTP ${status} is deferred despite another request's budget settlement fault`, async t => {
    const f = await fixture(t, { mergeLaneEnabled: false });
    const first = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
    f.store.update(first.id, { status: 'failed', reason: 'runner_lost_terminal_pending', check_run_id: 91,
      conclusion: 'neutral', due_at: f.scheduler.now() });
    const budget = new GitHubBudget({ store: f.store, scope: 'terminal-overlap', now: f.scheduler.now });
    const dispatched = Promise.withResolvers();
    const reply = Promise.withResolvers();
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const paths = [];
    const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, budget, now: f.scheduler.now,
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      fetchImpl: async (url, { method }) => {
        paths.push(new URL(url).pathname);
        if (method !== 'PATCH') return Response.json({});
        dispatched.resolve();
        return reply.promise;
      } });
    github.cachedToken = { token: 'fixture-token', expiresAt: f.scheduler.now() + 3600000 };
    Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store }) });
    const recovery = f.scheduler.recover();
    await dispatched.promise;
    const settle = budget.settle.bind(budget);
    try {
      budget.settle = () => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); };
      await github.request('GET', '/user');
      assert.equal(github.budgetFailure, true);
    } finally {
      budget.settle = settle;
      reply.resolve(new Response('check unavailable', { status }));
      await recovery;
      await f.scheduler.runnerLossDrain;
    }
    const row = f.store.review(first.id);
    assert.deepEqual([row.reason, row.check_run_id, row.due_at],
      ['runner_lost_terminal_pending', 91, f.scheduler.now() + 300000]);
    assert.deepEqual(paths, [`/repos/${f.github.repo}/check-runs/91`, '/user']);
  });
}

test('a cold terminal sweep never joins a live token refresh that exceeds its budget', { timeout: 5000 }, async t => {
  const f = await fixture(t);
  const carrier = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 7, reason: 'runner_lost', attempt: 2 }, 1);
  const ordinary = f.store.enqueue({ pr: 2, head_sha: sha('a'), base_ref: 'main', due: 8, reason: 'runner_lost', attempt: 2 }, 2);
  for (const [row, check_run_id] of [[carrier, 91], [ordinary, 92]]) {
    f.store.update(row.id, { status: 'failed', conclusion: 'neutral', check_run_id, reason: 'runner_lost_terminal_pending' });
  }
  f.store.selectMergeBatch({ id: 'auth-carrier', generation: 1, kind: 'batch', state: 'testing',
    selected_at: 1, updated_at: 1, base_sha: sha('d'), head_sha: carrier.head_sha, tree_sha: sha('e'),
    target_pr: carrier.pr, carrier_branch: 'integration/auth', sealed: true, manifest_digest: 'a'.repeat(64),
    members: [3, 4].map(pr => ({ pr, head_sha: sha('a'), review_id: null, publication_id: null,
      github_review_id: null, pull_request_id: null, ci_run_id: null, ci_attempt: null, priority: null, created_at: null })) });
  const budget = new GitHubBudget({ store: f.store, scope: 'terminal-auth', now: f.scheduler.now,
    limits: { presentation: { charge: 2, wire: 2, floor: 0 },
      review: { charge: 3, wire: 3, floor: 0 }, merge: { charge: 100, wire: 100, floor: 0 } } });
  for (let i = 0; i < 2; i++) budget.settle(budget.reserve('review'), { status: 200 });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const installation = Promise.withResolvers();
  const reply = Promise.withResolvers();
  const paths = [];
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, budget, now: f.scheduler.now,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path.endsWith('/installation')) {
        installation.resolve();
        return reply.promise;
      }
      assert.fail(`unexpected wire request: ${path}`);
    } });
  Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store }) });
  const ordinaryRequest = assert.rejects(github.request('GET', '/user'), { code: 'github_budget_deferred' });
  await installation.promise;
  await f.scheduler.recover({ waitForPublications: false });
  reply.resolve(Response.json({ id: 42 }));
  await ordinaryRequest;
  await f.scheduler.runnerLossDrain;
  assert.deepEqual(paths, [`/repos/${f.github.repo}/installation`]);
  assert.deepEqual([f.store.review(carrier.id).due_at, f.store.review(ordinary.id).due_at], [7, 8]);
});

test('two due runner-loss terminal rows do not inherit cold auth HTTP 429 as a PATCH deadline', async t => {
  const f = await fixture(t);
  const paths = [];
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, now: f.scheduler.now,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async url => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path.endsWith('/installation')) return Response.json({ id: 42 });
      if (path.endsWith('/access_tokens')) return f.scheduler.now() < 1120000
        ? Response.json({ message: 'rate limited' }, { status: 429, headers: { 'Retry-After': '120' } })
        : Response.json({ token: 'fixture-installation-token', expires_at: new Date(5000000).toISOString() });
      if (path.endsWith('/pulls')) return Response.json([]);
      if (path.includes('/check-runs/')) return Response.json({});
      assert.fail(`unexpected wire request: ${path}`);
    } });
  Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store }) });
  const rows = [1, 2].map(pr => {
    const row = f.store.enqueue({ pr, head_sha: sha('c'), base_ref: 'main', due: pr, reason: 'synchronize' }, pr);
    return f.store.update(row.id, { status: 'failed', conclusion: 'neutral', check_run_id: 90 + pr,
      reason: 'runner_lost_terminal_pending' });
  });
  await f.scheduler.recover();
  await f.scheduler.runnerLossDrain;
  assert.deepEqual(paths, [], 'startup does not authenticate for the terminal backlog');
  await f.scheduler.reconcile();
  assert.deepEqual(paths, [`/repos/${f.github.repo}/installation`, '/app/installations/42/access_tokens']);
  assert.equal(github.retryAt, f.scheduler.now() + 120000);
  assert.deepEqual(rows.map(row => {
    const { reason, due_at } = f.store.review(row.id);
    return [reason, due_at];
  }), [['runner_lost_terminal_pending', 1], ['runner_lost_terminal_pending', 2]]);
  f.setNow(github.retryAt);
  await f.scheduler.reconcile();
  await f.scheduler.tickNow();
  await f.scheduler.runnerLossDrain;
  assert.deepEqual(paths.filter(path => path.includes('/check-runs/')),
    [91, 92].map(id => `/repos/${f.github.repo}/check-runs/${id}`));
  assert.deepEqual(rows.map(row => f.store.review(row.id).reason), ['runner_lost', 'runner_lost']);
});

for (const failing of ['receipt', 'budget reservation']) {
  test(`runner loss surfaces a local ${failing} SQLite failure without deferring the remote write`, async t => {
    const logs = [];
    const f = await fixture(t, { mergeLaneEnabled: false, log: event => logs.push(event) });
    const first = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
    const pending = f.store.update(first.id, { status: 'failed', reason: 'runner_lost_terminal_pending', check_run_id: 91,
      conclusion: 'neutral', due_at: f.scheduler.now() });
    const sqliteBusy = Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const budgetStore = new Store(join(f.root, 'state.sqlite'));
    t.after(() => budgetStore.close());
    const budget = new GitHubBudget({ store: budgetStore, scope: 'runner-loss', now: f.scheduler.now });
    const wire = [];
    const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, now: f.scheduler.now, budget,
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      fetchImpl: async (url, { method }) => {
        wire.push(method);
        if (url.endsWith('/installation')) return Response.json({ id: 42 });
        if (url.endsWith('/access_tokens')) return Response.json({ token: 'fixture', expires_at: '2099-01-01T00:00:00Z' });
        return Response.json({ id: 91 });
      } });
    const original = {
      run: f.store.run.bind(f.store),
      transaction: budgetStore.transaction.bind(budgetStore),
    };
    if (failing === 'receipt') {
      f.store.run = (sql, ...args) => {
        if (sql.startsWith('DELETE FROM check_output_receipts')) throw sqliteBusy;
        return original.run(sql, ...args);
      };
    } else {
      budgetStore.transaction = () => { throw sqliteBusy; };
    }
    github.cachedToken = { token: 'fixture-only-token', expiresAt: 5000000 };
    f.scheduler.publisher = new Publisher({ github, store: f.store });
    await f.scheduler.recover();
    await f.scheduler.runnerLossDrain;
    assert.deepEqual(wire, []);
    assert.deepEqual([f.store.review(first.id).reason, f.store.review(first.id).due_at], [pending.reason, pending.due_at]);
    const [fault] = logs.filter(event => event.event === 'runner_lost_terminal_local_failure');
    assert.equal(fault?.review, first.id);
    assert.equal(fault.cause.code, failing === 'receipt' ? 'SQLITE_BUSY' : 'github_budget_deferred');
    if (failing === 'budget reservation') assert.equal(fault.reason, 'github_budget_accounting_unavailable');
    f.store.run = original.run;
    budgetStore.transaction = original.transaction;
    f.scheduler.lastReconcileAt = f.scheduler.now();
    await f.scheduler.tickNow();
    await f.scheduler.runnerLossDrain;
    assert.equal(f.store.review(first.id).reason, 'runner_lost', 'repairing SQLite allows the next tick to write immediately');
    assert.deepEqual(wire, ['PATCH']);
  });
}

test('first and exhausted retries publish failure while an earlier blocker remains open', async (t) => {
  const f = await fixture(t);
  const patches = captureTerminalPatches(f);
  seedEarlierBlocker(f);

  f.scheduler.fetch = async () => ({ status: 404 });
  const first = await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), due: 0, reason: 'synchronize' });
  await f.scheduler.poll(f.store.update(first.id, { status: 'running', run_id: '1-cccccccccccc-12345678' }));
  await f.scheduler.runnerLossDrain;
  const retry = f.store.active(1);
  assert.equal(retry.attempt, 2);

  f.scheduler.mirror.prepare = async () => { throw new Error('mirror_timeout'); };
  await f.scheduler.start(retry);
  assert.equal(f.store.review(retry.id).conclusion, 'failure');
  assert.equal(f.store.active(1), undefined);
  assert.equal(f.store.review(first.id).conclusion, 'failure');
  assert.deepEqual(patches, [
    [first.check_run_id, 'failure', 'runner_lost'],
    [retry.check_run_id, 'failure', 'mirror_timeout'],
  ]);
});

for (const reason of ['github_timeout', 'mirror_timeout']) {
  test(`publication ${reason} fails the check with an open blocker and retains the original result`, async t => {
    const f = await fixture(t);
    seedEarlierBlocker(f);
    const patches = captureTerminalPatches(f);
    const row = publicationRow(f);
    f.store.publicationIntent(row, verdictReport(f));
    const { result_json } = f.store.review(row.id);

    await f.scheduler.fail(row, reason);

    const live = f.store.active(1);
    assert.equal(live.id, row.id);
    assert.equal(live.status, 'publishing');
    assert.equal(live.result_json, result_json);
    assert.equal(live.conclusion, 'failure');
    assert.deepEqual(patches, [[row.check_run_id, 'failure', reason]]);
  });
}

for (const draftConclusion of ['skipped', 'neutral']) {
  test(`a new draft head with an earlier blocker is red instead of ${draftConclusion}`, async t => {
    const f = await fixture(t);
    seedEarlierBlocker(f);
    const checks = [];
    f.github.request = async (method, path, body) => {
      if (method === 'GET') return { state: 'open', draft: true, base: { ref: 'main' }, head: { sha: sha('c') } };
      assert.equal(path, `/repos/${f.github.repo}/check-runs`);
      assert.equal(method, 'POST');
      checks.push(body);
      return { id: 100 + checks.length };
    };
    f.scheduler.publisher = new Publisher({ github: f.github, store: f.store, draftConclusion });

    for (const pr of [1, 2]) {
      await f.scheduler.handle({ type: 'markDraft', pr, head_sha: sha('c') });
    }

    assert.deepEqual(checks.map(({ name, head_sha, external_id, status, conclusion }) =>
      [name, head_sha, external_id, status, conclusion]), [
      ['codex-review', sha('c'), `draft:1:${sha('c')}`, 'completed', 'failure'],
      ['codex-review', sha('c'), `draft:2:${sha('c')}`, 'completed', draftConclusion],
    ]);
    assert.match(checks[0].output.summary, /Open review blockers remain/u);
  });
}

test('returning to a previously marked draft head corrects only its passing marker', async t => {
  const f = await fixture(t);
  const marker = { id: 101, app: { id: f.github.appId }, head_sha: sha('c'),
    external_id: `draft:1:${sha('c')}`, status: 'completed', conclusion: 'skipped' };
  const sibling = { ...marker, id: 102, external_id: `draft:2:${sha('c')}` };
  const patches = [];
  f.github.paginate = async () => [sibling, marker];
  f.github.request = async (method, path, body) => {
    if (method === 'GET') return { state: 'open', draft: true, base: { ref: 'main' }, head: { sha: sha('c') } };
    assert.equal(method, 'PATCH');
    assert.equal(path, `/repos/${f.github.repo}/check-runs/${marker.id}`);
    patches.push(body);
    Object.assign(marker, body);
    return marker;
  };
  f.scheduler.publisher = new Publisher({ github: f.github, store: f.store });
  const mark = () => f.scheduler.handle({ type: 'markDraft', pr: 1, head_sha: sha('c') });

  await mark();
  assert.equal(marker.conclusion, 'skipped');
  seedEarlierBlocker(f);
  await mark();
  await mark();

  assert.deepEqual(patches.map(({ status, conclusion }) => [status, conclusion]), [['completed', 'failure']]);
  assert.equal(marker.external_id, `draft:1:${sha('c')}`);
  assert.equal(sibling.conclusion, 'skipped');
});

function captureTerminalPatches(f) {
  const patches = [];
  const publisher = new Publisher({ store: f.store, github: { ...f.github, request: async (method, path, body) => {
    assert.equal(method, 'PATCH');
    assert.equal(body.status, 'completed');
    patches.push([Number(path.split('/').at(-1)), body.conclusion, body.output.summary]);
  } } });
  f.scheduler.publisher.terminal = publisher.terminal.bind(publisher);
  return patches;
}

for (const restart of ['comment', 'push']) test(`native runner loss exhausts the head until a fresh ${restart}`, { timeout: 5000 }, async t => {
  const f = await fixture(t, { mergeLaneEnabled: false });
  const { pr, reviews } = nativeApprovalFixture(f);
  pr.user = { id: 42, login: 'author', type: 'User' };
  const patches = captureTerminalPatches(f), started = [], checkIds = [];
  const queued = f.scheduler.publisher.queued;
  f.scheduler.publisher.queued = async row => {
    const persisted = await queued(row);
    checkIds.push(persisted.check_run_id);
    return persisted;
  };
  f.scheduler.runner = async (method, runId) => {
    if (method === 'POST') { started.push(runId); return { status: 202 }; }
    return { status: 404 };
  };
  const deliver = async (id, event, payload) => {
    f.store.receiveDelivery(id, event, minimalPayload({ repository: { full_name: f.github.repo }, ...payload }), f.scheduler.now());
    await f.scheduler.processDelivery(id);
  };
  const rerun = id => {
    const payload = rerequestPayload(f);
    return deliver(id, 'check_run', { ...payload, check_run: {
      ...payload.check_run, id: 75, external_id: `draft:${pr.number}:${pr.head.sha}`,
    } });
  };
  const push = id => deliver(id, 'pull_request', { action: 'synchronize', pull_request: pr });
  const comment = (id, user) => deliver(id, 'issue_comment', { action: 'created',
    issue: { number: pr.number, pull_request: true },
    comment: { id: 901, body: '/rereview', created_at: new Date(f.scheduler.now()).toISOString(), user },
  });
  await rerun('native-first');
  const attempts = [];
  for (const attempt of [1, 2]) {
    const row = f.store.active(1);
    assert.equal(row.attempt, attempt);
    attempts.push(row);
    await f.scheduler.start(row);
    assert.equal(started.length, attempt);
    if (attempt === 2) {
      const terminal = f.scheduler.publisher.terminal;
      const settled = Promise.withResolvers();
      f.scheduler.publisher.terminal = async (...args) => { await settled.promise; return terminal(...args); };
      try {
        await f.scheduler.poll(f.store.review(row.id));
        await push('during-second-loss');
        assert.equal(f.store.active(1), undefined);
        assert.equal(f.store.get("SELECT state FROM deliveries WHERE id='during-second-loss'").state, 'processed');
      } finally {
        settled.resolve();
        await f.scheduler.runnerLossDrain;
        f.scheduler.publisher.terminal = terminal;
      }
    } else {
      await f.scheduler.poll(f.store.review(row.id));
      await f.scheduler.runnerLossDrain;
    }
  }
  assert.deepEqual(patches, attempts.map(row => [row.check_run_id, 'failure', 'runner_lost']));

  // Let both the original delivery's backoff and repeated reconciliation pass.
  for (let sweep = 1; sweep <= 3; sweep++) {
    f.setNow(1000000 + sweep * 600000);
    await f.scheduler.recover();
    await f.scheduler.reconcile();
    await f.scheduler.executionPump();
    assert.equal(f.store.active(1), undefined);
    assert.equal(started.length, 2);
  }
  await push('late-same-head-sync');
  await rerun('native-new');
  await comment('unauthorized-comment', { id: 99, login: 'other', type: 'User' });
  f.setNow(f.scheduler.now() + 600000);
  await f.scheduler.recover();
  await f.scheduler.executionPump();
  assert.equal(f.store.active(1), undefined);
  assert.equal(started.length, 2);

  if (restart === 'comment') await comment('authorized-comment', pr.user);
  else {
    pr.head.sha = sha('b');
    await push('new-head-sync');
    f.setNow(f.scheduler.now() + 60000);
  }
  const fresh = f.store.active(1);
  assert.deepEqual([fresh.attempt, fresh.head_sha, fresh.reason],
    [1, pr.head.sha, restart === 'comment' ? 'comment_rereview' : 'synchronize']);
  await f.scheduler.start(fresh);
  assert.equal(started.length, 3);
  if (restart === 'comment') {
    // Refusing a late request must not fence this already-authorized review.
    await rerun('native-during-comment');
    const publishing = Promise.withResolvers(), release = Promise.withResolvers();
    t.after(() => release.resolve());
    f.scheduler.publisher.completed = async () => {
      publishing.resolve();
      await release.promise;
      return 'success';
    };
    const report = verdictReport(f);
    f.store.publicationIntent(f.store.review(fresh.id), report);
    const publication = f.scheduler.serialize(() => f.scheduler.publishNow(f.store.review(fresh.id), report));
    await publishing.promise;
    const deliveries = [rerun('native-while-publishing'), push('same-head-sync-while-publishing')];
    release.resolve();
    await Promise.all([publication, ...deliveries]);
    assert.equal(f.store.review(fresh.id).status, 'completed');
    // Also cover deliveries first received after the authorized review succeeded.
    await rerun('native-after-success');
    await push('same-head-sync-after-success');

    const reservedRead = Promise.withResolvers(), releaseRead = Promise.withResolvers();
    t.after(() => releaseRead.resolve());
    const request = f.github.request;
    f.github.request = async (method, path, body, fence) => {
      if (method === 'GET' && path.endsWith('/pulls/1') && f.store.approval(fresh.id)?.outcome === 'reserved') {
        reservedRead.resolve();
        await releaseRead.promise;
      }
      return request(method, path, body, fence);
    };
    const completed = f.store.review(fresh.id);
    const approval = f.scheduler.serialize(() => f.scheduler.approveCompleted(completed, JSON.parse(completed.result_json)));
    await reservedRead.promise;
    const fencedDeliveries = [rerun('native-after-reservation'), push('same-head-sync-after-reservation')];
    releaseRead.resolve();
    await Promise.all([approval, ...fencedDeliveries]);
    assert.deepEqual(reviews, [], 'the reserved approval cannot POST while delivery intake fences it');
    f.github.request = request;
    f.setNow(f.scheduler.now() + 600000);
    await f.scheduler.reconcile();
    await f.scheduler.executionPump();
    assert.deepEqual(checkIds, [...attempts, fresh].map(row => row.check_run_id));
    assert.equal(started.length, 3);
    assert.deepEqual(reviews.map(({ event, commit_id }) => [event, commit_id]), [['APPROVE', pr.head.sha]]);
  }
});
test('all main-bound completed conclusions provide coverage even without report text', async (t) => {
  const f = await fixture(t); nativeApprovalFixture(f);
  const row = await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
  for (const conclusion of ['success', 'failure', 'neutral', 'cancelled']) {
    f.store.update(row.id, { status: 'completed', conclusion });
    await f.scheduler.reconcile();
    assert.equal(f.store.active(1), undefined);
    assert.equal(f.store.get('SELECT COUNT(*) AS count FROM reviews').count, 1);
  }
});

async function shepherdFixture(t) {
  const f = await fixture(t);
  const prs = [], api = [];
  f.github.request = async (method, path, body) => {
    api.push({ method, path, body });
    if (path.includes('/compare/main...')) return { behind_by: 0, base_commit: { sha: sha('d') } };
    if (/\/pulls\/\d+$/u.test(path)) return prs.find((pr) => path.endsWith('/' + pr.number));
    return { id: 100 + api.length };
  };
  f.github.paginate = async (path) => path.includes('/pulls?') ? prs : [];
  f.scheduler.shepherd = new Shepherd({ github: f.github, store: f.store, now: f.scheduler.now });
  f.scheduler.revision = sha('f');
  const add = (number, headSha = sha('a')) => {
    const pr = { number, state: 'open', draft: false, mergeable: true, labels: [], user: { login: 'author' },
      head: { sha: headSha, repo: { full_name: f.github.repo } }, base: { ref: 'main' } };
    prs.push(pr);
    const row = f.store.enqueue({ pr: number, head_sha: pr.head.sha, base_ref: 'main', due: 0, reason: 'opened' }, 0);
    f.store.update(row.id, { status: 'completed', result_json: JSON.stringify({
      result: { pass: true }, verdict: { decision: 'block' }, findings: [{ id: 'F1', status: 'new' }],
    }) });
    return row;
  };
  return { ...f, prs, api, add };
}
for (const stage of ['preparation', 'before', 'review', 'after']) {
  test(`typed budget deferral during ${stage} stays dirty and resumes due work without failure`, async (t) => {
    const f = await shepherdFixture(t);
    const row = f.add(1);
    f.store.update(row.id, { bot_revision: sha('f') });
    const logs = [];
    f.scheduler.log = (entry) => logs.push(entry);
    const [owner, method] = stage === 'preparation' ? [f.scheduler, 'preparePresentation']
      : stage === 'before' ? [f.scheduler.shepherd, 'inspect']
        : stage === 'review' ? [f.scheduler, 'approveCompleted'] : [f.scheduler, 'publishStatus'];
    const original = owner[method];
    owner[method] = async () => { throw new GitHubBudgetDeferred('presentation', 1005000, 'github_hourly_budget'); };
    await f.scheduler.reconcile();
    assert.equal(f.scheduler.lastReconcileCounts.failed, 0);
    assert.equal(f.scheduler.lastReconcileCounts.deferred, 1);
    assert.equal(f.scheduler.sweepSeen.get(1).dirty, true);
    assert.equal(f.scheduler.reconcileSoonAt, 1005000);
    const deferred = logs.filter((entry) => entry.event === 'reconcile_pr_deferred');
    assert.equal(deferred.length, 1);
    assert.equal(deferred[0].status, 'DEFERRED');
    assert.equal(deferred[0].priority, 'presentation');
    assert.equal(deferred[0].retryAt, 1005000);
    assert.equal(deferred[0].reason, 'github_hourly_budget');
    assert.equal(logs.some((entry) => entry.event === 'shepherd_failed' || entry.event === 'reconcile_pr_failed'), false);
    owner[method] = original;
    f.setNow(1005000);
    await f.scheduler.reconcile();
    assert.equal(f.scheduler.lastReconcileCounts.failed, 0);
    assert.equal(f.scheduler.lastReconcileCounts.deferred, 0);
    assert.equal(f.scheduler.sweepSeen.get(1).dirty, undefined, 'due work is retried and only then becomes clean');
    assert.equal(f.scheduler.sweepSeen.get(1).at, 1005000);
  });
}

test('upgrade backfill queues six per hour, skips approved and current revision heads', async (t) => {
  const f = await shepherdFixture(t);
  for (let number = 1; number <= 8; number++) f.add(number);
  const approved = f.add(9);
  f.store.reserveApproval({ ...approved, publication_id: approved.id }, 'PR9', 0);
  f.store.updateApproval(approved.id, { outcome: 'approved' }, 0);
  const current = f.add(10); f.store.update(current.id, { bot_revision: sha('f') });
  await f.scheduler.reconcile();
  assert.equal(f.store.all("SELECT * FROM reviews WHERE reason='upgrade_rereview'").length, 6);
  assert.equal(f.store.active(9), undefined); assert.equal(f.store.active(10), undefined);
  f.setNow(4600000);
  for (const row of f.store.all("SELECT * FROM reviews WHERE reason='upgrade_rereview'")) {
    f.store.update(row.id, { status: 'cancelled' });
    f.store.update(f.store.latest(row.pr).id, { bot_revision: sha('f') });
  }
  await f.scheduler.reconcile();
  assert.deepEqual(f.store.all("SELECT pr FROM reviews WHERE reason='upgrade_rereview' AND status='queued'").map((r) => r.pr), [7, 8]);
});

for (const operation of ['upgrade_rereview', 'presentation', 'publish_status']) {
  test(`shepherd after ${operation} failures retain bounded sanitized causes`, async (t) => {
    const f = await shepherdFixture(t);
    f.add(1);
    const logs = [];
    f.scheduler.log = (entry) => logs.push(entry);
    f.scheduler.reconcileCounts = { failed: 0 };
    f.scheduler.publisher.secrets = ['publisher-private'];
    f.scheduler.shepherd.secrets = ['shepherd-private'];
    const token = `ghp_${'a'.repeat(36)}`;
    const error = Object.assign(new Error(`endpoint unavailable publisher-private shepherd-private ${token} ${'x'.repeat(1200)}`), {
      name: `RemoteError publisher-private ${'n'.repeat(120)}`,
      code: `HTTP_503 shepherd-private ${'c'.repeat(120)}`,
      stack: 'must not log stack',
      headers: { authorization: 'must not log headers' },
    });
    let publications = 0;
    f.scheduler.upgradeRereview = async () => { if (operation === 'upgrade_rereview') throw error; };
    f.scheduler.publishStatus = async () => { publications++; throw error; };
    await f.scheduler.shepherdAfter({ inspection: { pr: f.prs[0], conflicting: false } },
      operation === 'presentation' ? { presentationError: error } : undefined);
    assert.equal(f.scheduler.reconcileCounts.failed, 1, 'genuine failures must still count');
    assert.equal(publications, operation === 'publish_status' ? 1 : 0);
    assert.equal(logs.length, 1);
    const entry = logs[0];
    assert.equal(entry.event, 'shepherd_failed');
    assert.equal(entry.pr, 1);
    assert.equal(entry.step, 'after');
    assert.equal(entry.operation, operation);
    assert.deepEqual(Object.keys(entry.cause).sort(), ['code', 'message', 'name']);
    assert.match(entry.cause.message, /^endpoint unavailable \[redacted\] \[redacted\] \[redacted\]/u);
    for (const [key, limit] of [['name', 100], ['message', 1000], ['code', 100]]) {
      assert.equal(entry.cause[key].length, limit);
      assert.match(entry.cause[key], /…\[truncated\]$/u);
    }
    assert.doesNotMatch(JSON.stringify(entry), /publisher-private|shepherd-private|ghp_|must not log/u);
  });
}

for (const executionChanges of [false, true]) {
  test(`upgrade status ${executionChanges ? 'rejects an execution change during its fresh fence' : 'captures the newly queued row before fencing'}`, async (t) => {
    const f = await shepherdFixture(t);
    const previous = f.add(1), logs = [];
    f.scheduler.log = (entry) => logs.push(entry);
    f.scheduler.reconcileCounts = { failed: 0 };
    const request = f.github.request;
    let fencing = false, writes = 0;
    f.github.request = async (method, path, body, guard) => {
      if (method === 'POST' && path.endsWith('/comments')) {
        fencing = true;
        await guard('before_send');
        writes++;
      } else if (fencing && method === 'GET' && path.endsWith('/pulls/1') && executionChanges) {
        const active = f.store.active(1);
        assert.equal(active.reason, 'upgrade_rereview');
        f.store.update(active.id, { status: 'running', started_at: f.scheduler.now() });
      }
      return request(method, path, body);
    };
    await f.scheduler.shepherdAfter({ inspection: { pr: f.prs[0], conflicting: false, behindBy: 0 } },
      { humans: [], ci: null });
    const active = f.store.active(1);
    assert.notEqual(active.id, previous.id);
    assert.equal(active.reason, 'upgrade_rereview');
    assert.equal(writes, executionChanges ? 0 : 1);
    if (executionChanges) {
      assert.equal(f.store.shepherdState(1)?.comment_id, undefined, 'stale status must not publish');
    } else {
      assert.ok(f.store.shepherdState(1)?.comment_id);
    }
  });
}
test('shepherd ignores draft, non-main and fork PRs entirely', async (t) => {
  const f = await shepherdFixture(t);
  f.add(1); f.prs[0].draft = true;
  f.add(2); f.prs[1].base.ref = 'release';
  f.add(3); f.prs[2].head.repo.full_name = 'other/repo';
  await f.scheduler.reconcile(); assert.deepEqual(f.api, []);
});
test('synchronize does not carry a verdict across bot revisions', async (t) => {
  const f = await fixture(t); f.scheduler.revision = sha('f');
  const previous = f.store.enqueue({ pr: 1, head_sha: sha('a'), base_ref: 'main', due: 0, reason: 'opened' }, 0);
  f.store.update(previous.id, { status: 'completed', bot_revision: sha('e') });
  let carried = false; f.scheduler.mirror.carry = async () => { carried = true; return null; };
  const row = await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'synchronize' });
  await f.scheduler.start(row); assert.equal(carried, false);
  assert.equal(f.store.review(row.id).status, 'running');
});
test('merged main delivery schedules a sweep on the next tick', async (t) => {
  const f = await fixture(t); f.scheduler.lastReconcileAt = 999999;
  f.store.receiveDelivery('merged-main', 'pull_request', { action: 'closed',
    repository: { full_name: f.github.repo }, pull_request: { number: 7, merged: true,
      base: { ref: 'main' }, head: { sha: sha('a'), repo: { full_name: f.github.repo } } } }, 1000000);
  await f.scheduler.processDelivery('merged-main');
  assert.equal(f.scheduler.reconcileSoonAt, 1000000);
  await f.scheduler.tick();
  assert.equal(f.scheduler.lastReconcileAt, 1000000); assert.equal(f.scheduler.reconcileSoonAt, null);
});
test('unselected reconciliation preserves author-owned branches and never refreshes a builder merely behind main', async (t) => {
  const f = await shepherdFixture(t); const row = f.add(1);
  const result = JSON.stringify({ result: { pass: true }, verdict: { decision: 'approve' }, findings: [] });
  f.store.update(row.id, { bot_revision: sha('f'), result_json: result });
  f.prs[0].user = { id: 9, login: 'renovate[bot]', type: 'Bot' };
  f.prs[0].head.ref = 'renovate/npm-nodemailer-vulnerability';
  f.github.request = async (method, path, body) => {
    f.api.push({ method, path, body });
    if (path.includes('/compare/main...')) return { behind_by: 3, base_commit: { sha: sha('c') } };
    if (path.endsWith('/pulls/1')) return f.prs[0];
    return { id: 123 };
  };
  f.store.saveUpdateAttempt(1, sha('a'), sha('c'), 'failed:HTTP 422', f.scheduler.now());
  await f.scheduler.reconcile();
  assert.equal(f.api.filter((c) => c.method === 'PUT').length, 0);
  assert.equal(f.api.some((c) => c.method === 'POST' && c.path.endsWith('/issues/1/labels')), false);
  await f.scheduler.refreshStatus(1);
  assert.equal(f.api.filter((c) => c.method === 'PUT').length, 0);
  f.prs[0].user = { ...builder, type: 'Bot' };
  f.prs[0].head.ref = 'task-x'; f.prs[0].head.sha = sha('b');
  const next = f.store.enqueue({ pr: 1, head_sha: sha('b'), base_ref: 'main', due: 0, reason: 'opened' }, f.scheduler.now());
  f.store.update(next.id, { status: 'completed', bot_revision: sha('f'), result_json: result });
  await f.scheduler.reconcile();
  assert.equal(f.api.filter((c) => c.method === 'PUT' && c.path.endsWith('/update-branch')).length, 0);
});

test('failed and cancelled upgrade reviews still consume the hourly cap after reason changes', async (t) => {
  const f = await shepherdFixture(t);
  for (let number = 1; number <= 8; number++) f.add(number);
  await f.scheduler.reconcile();
  const queued = f.store.all("SELECT * FROM reviews WHERE reason='upgrade_rereview'");
  assert.equal(queued.length, 6);
  for (const [index, row] of queued.entries()) {
    f.store.update(row.id, { status: index % 2 ? 'cancelled' : 'failed',
      reason: index % 2 ? 'superseded' : 'runner_lost', finished_at: f.scheduler.now() });
  }
  assert.equal(f.store.upgradeRereviewsSince(f.scheduler.now() - 3600000), 6);
  await f.scheduler.reconcile();
  assert.equal(f.store.counts().queued, 0);
  assert.equal(f.store.all('SELECT * FROM upgrade_rereviews').length, 6);
  assert.equal(f.store.active(7), undefined); assert.equal(f.store.active(8), undefined);
});
test('pending stored update is neither a refusal label nor an update status', async (t) => {
  const f = await shepherdFixture(t); f.add(1);
  f.store.saveUpdateAttempt(1, sha('a'), sha('d'), 'pending', f.scheduler.now());
  await f.scheduler.refreshStatus(1);
  const comment = f.api.find((c) => c.body?.body);
  assert.ok(comment); assert.doesNotMatch(comment.body.body, /Behind|pending/u);
  await f.scheduler.reconcile();
  assert.equal(f.api.some((c) => c.method === 'PUT' || c.path.includes('/labels')), false);
});

for (const currentRevision of [false, true]) {
  test(`shepherd reconciliation ${currentRevision ? 'approves current-revision' : 're-reviews stale-revision'} approve evidence`, async (t) => {
    const f = await shepherdFixture(t);
    const native = nativeApprovalFixture(f);
    native.pr.mergeable = true; native.pr.labels = [];
    const request = f.github.request;
    f.github.request = async (method, path, body, guard) => {
      if (path.includes('/compare/main...')) return { behind_by: 0, base_commit: { sha: sha('d') } };
      if (path.endsWith('/comments')) return { id: 123 };
      return request(method, path, body, guard);
    };
    const { row } = completedApprovalRow(f);
    if (currentRevision) f.store.update(row.id, { bot_revision: sha('f') });
    await f.scheduler.reconcile();
    const arms = native.calls.filter((c) => c.query?.includes('enablePullRequestAutoMerge(input:'));
    const approvals = native.calls.filter((c) => c.method === 'POST' && c.body?.event === 'APPROVE');
    if (currentRevision) {
      assert.equal(f.store.approvalForReview(row.id).outcome, 'approved');
      assert.equal(arms.length, 0); assert.equal(approvals.length, 1);
      assert.equal(f.store.active(1), undefined);
    } else {
      assert.equal(f.store.approvalForReview(row.id), undefined);
      assert.equal(arms.length, 0); assert.equal(approvals.length, 0);
      assert.equal(f.store.active(1).reason, 'upgrade_rereview');
    }
  });
}

for (const newerFailure of [true, false]) {
  test(`status renders ${newerFailure ? 'newer exhausted failure' : 'newer completed verdict'} for a re-reviewed head`, async (t) => {
    const f = await shepherdFixture(t);
    f.add(1);
    const failed = f.store.enqueue({ pr: 1, head_sha: sha('a'), base_ref: 'main',
      due: 0, reason: 'rerequested', attempt: 2 }, f.scheduler.now());
    f.store.update(failed.id, { status: 'failed', reason: 'review_evidence_failed' });
    if (!newerFailure) {
      const completed = f.store.enqueue({ pr: 1, head_sha: sha('a'), base_ref: 'main',
        due: 0, reason: 'rerequested' }, f.scheduler.now());
      f.store.update(completed.id, { status: 'completed', result_json: JSON.stringify({
        result: { pass: true }, verdict: { decision: 'block' }, findings: [{ id: 'F2', severity: 'blocking', status: 'new' }],
      }) });
    }
    await f.scheduler.publishStatus(await f.scheduler.shepherd.inspect(1), null);
    const body = f.api.find((call) => call.body?.body).body.body;
    if (newerFailure) {
      assert.match(body, /codex-review could not complete.*review_evidence_failed/u);
      assert.doesNotMatch(body, /finding\(s\)/u);
    } else {
      assert.match(body, /1 codex-review finding\(s\).*F2/u);
      assert.doesNotMatch(body, /could not complete|review_evidence_failed/u);
    }
  });
}

test('ordinary PR status and conflict labels still update while the exhausted exact check remains pending or settles', async t => {
  const f = await shepherdFixture(t);
  const old = f.add(1);
  f.store.update(old.id, { bot_revision: f.scheduler.revision });
  const pr = f.prs[0];
  const request = f.github.request;
  f.github.request = async (method, path, body, guard) => {
    await guard?.('before_send');
    const receipt = await request(method, path, body);
    if (path.includes('/compare/main...') && pr.head.ref?.startsWith('renovate/')) return { ...receipt, behind_by: 2 };
    return method === 'PATCH' && path.includes('/issues/comments/') ? { id: Number(path.split('/').at(-1)) } : receipt;
  };
  pr.mergeable = false;
  await f.scheduler.reconcile();
  const labels = `/repos/${f.github.repo}/issues/1/labels`;
  assert.deepEqual(f.api.find(call => call.method === 'POST' && call.path === labels)?.body, { labels: ['needs-update'] });
  const created = f.api.find(call => call.method === 'POST' && call.path.endsWith('/issues/1/comments'));
  assert.match(created?.body.body ?? '', /Conflicts with `main`/u);
  const commentPath = `/repos/${f.github.repo}/issues/comments/${f.store.shepherdState(1).comment_id}`;

  const exhausted = f.store.enqueue({ pr: 1, head_sha: old.head_sha, base_ref: 'main', due: 0,
    reason: 'runner_lost', attempt: 2 }, f.scheduler.now());
  f.store.update(exhausted.id, { status: 'failed', reason: 'runner_lost_terminal_pending',
    check_run_id: 91, conclusion: 'neutral' });
  pr.labels = [{ name: 'needs-update' }, { name: 'hold' }];
  pr.mergeable = true;
  await f.scheduler.reconcile();
  assert.ok(f.api.some(call => call.method === 'DELETE' && call.path === `${labels}/needs-update`));
  const statusUpdates = () => f.api.filter(call => call.method === 'PATCH' && call.path === commentPath).map(call => call.body.body);
  const [held] = statusUpdates();
  assert.match(held ?? '', /`hold` label/u);
  assert.doesNotMatch(held, /Conflicts with|runner_lost|Waiting for codex-review|Waiting for the bot's approval/u);
  assert.equal(f.store.review(exhausted.id).reason, 'runner_lost_terminal_pending');

  f.store.update(exhausted.id, { reason: 'runner_lost' });
  pr.labels = [];
  pr.head.ref = 'renovate/example';
  pr.user = { login: 'renovate[bot]', type: 'Bot' };
  await f.scheduler.reconcile();
  assert.equal(statusUpdates().length, 2);
  const [, behind] = statusUpdates();
  assert.match(behind, /Behind `main`.*Renovate owns branch updates/u);
  assert.doesNotMatch(behind, /`hold` label|runner_lost|Waiting for codex-review|Waiting for the bot's approval|approved, green source|may join/u);
  assert.equal(f.store.active(1), undefined);
});

test('a cold terminal backlog does not spend auth requests during repeated live token 503s', async t => {
  const f = await fixture(t, { mergeLaneEnabled: false });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const calls = [];
  let healthy = false;
  const budget = new GitHubBudget({ store: f.store, scope: 'cold-terminal-backlog', now: f.scheduler.now });
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, budget, now: f.scheduler.now,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method }) => {
      const path = new URL(url).pathname;
      calls.push([method, path]);
      if (path.endsWith('/installation')) return Response.json({ id: 42 });
      if (path.endsWith('/access_tokens')) return healthy
        ? Response.json({ token: 'fixture-only-token', expires_at: new Date(5000000).toISOString() })
        : new Response(null, { status: 503 });
      if (path.endsWith('/pulls')) return Response.json([]);
      return Response.json({ id: Number(path.split('/').at(-1)) });
    } });
  Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store }) });
  const initialDue = f.scheduler.now();
  for (let pr = 1; pr <= 9; pr++) {
    const row = f.store.enqueue({ pr, head_sha: sha('c'), base_ref: 'main', reason: 'runner_lost', due: initialDue }, 1);
    f.store.update(row.id, { status: 'failed', reason: 'runner_lost_terminal_pending',
      check_run_id: 90 + pr, conclusion: 'neutral', finished_at: initialDue });
  }
  await f.scheduler.recover();
  await f.scheduler.runnerLossDrain;
  assert.deepEqual(calls, [], 'cold recovery alone makes no auth request');
  for (let tick = 0; tick < 3; tick++) {
    f.setNow(f.scheduler.now() + 5000);
    f.scheduler.reconcileSoon(0);
    await f.scheduler.tickNow();
    await f.scheduler.runnerLossDrain;
  }
  const lookup = ['GET', `/repos/${github.repo}/installation`], token = ['POST', '/app/installations/42/access_tokens'];
  assert.deepEqual(calls, [lookup, token, lookup, token, lookup, token], 'only live discovery attempted auth');
  assert.equal(f.store.get("SELECT count(*) AS n FROM reviews WHERE reason='runner_lost_terminal_pending' AND due_at=?", initialDue).n, 9);
  healthy = true;
  f.setNow(f.scheduler.now() + 5000);
  await f.scheduler.reconcile();
  await f.scheduler.tickNow();
  await f.scheduler.runnerLossDrain;
  assert.deepEqual(calls.slice(6), [lookup, token, ['GET', `/repos/${github.repo}/pulls`],
    ...Array.from({ length: 8 }, (_, i) => ['PATCH', `/repos/${github.repo}/check-runs/${91 + i}`])]);
  assert.equal(f.store.get("SELECT check_run_id FROM reviews WHERE reason='runner_lost_terminal_pending'").check_run_id, 99);
});

test('a second live runner loss keeps first-write budget priority while a terminal PATCH is busy', { timeout: 5000 }, async t => {
  const f = await fixture(t, { mergeLaneEnabled: false });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const budget = new GitHubBudget({ store: f.store, scope: 'busy-loss-terminal', now: f.scheduler.now });
  const dispatched = Promise.withResolvers(), reply = Promise.withResolvers();
  t.after(() => reply.resolve());
  const reset = f.scheduler.now() + 3600000;
  const patches = [];
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, budget, now: f.scheduler.now,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => {
      assert.equal(method, 'PATCH');
      const id = Number(new URL(url).pathname.split('/').at(-1));
      patches.push([id, JSON.parse(body).conclusion]);
      if (id === 91) {
        dispatched.resolve();
        await reply.promise;
      }
      return Response.json({ id }, { headers: {
        'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '1530', 'x-ratelimit-reset': String(reset / 1000),
      } });
    } });
  github.cachedToken = { token: 'fixture-only-token', expiresAt: reset };
  Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store }) });
  f.scheduler.fetch = async () => ({ status: 404 });
  const row = pr => f.store.enqueue({ pr, head_sha: sha('c'), base_ref: 'main', reason: 'runner_lost',
    due: f.scheduler.now(), attempt: 2 }, f.scheduler.now());
  const lose = pr => f.scheduler.poll(f.store.update(row(pr).id, { status: 'running', run_id: `lost-${pr}`, check_run_id: 90 + pr }));
  const historical = row(3);
  f.store.update(historical.id, { status: 'failed', reason: 'runner_lost_terminal_pending', check_run_id: 93, conclusion: 'failure' });

  await lose(1);
  await dispatched.promise;
  await lose(2);
  assert.deepEqual(patches, [[91, 'failure']]);
  reply.resolve();
  await f.scheduler.runnerLossDrain;
  f.scheduler.lastReconcileAt = f.scheduler.lastLaneReconcileAt = f.scheduler.now();
  await f.scheduler.tickNow();
  await f.scheduler.runnerLossDrain;
  assert.deepEqual(patches, [[91, 'failure'], [92, 'failure']]);
  assert.equal(f.store.review(historical.id).due_at, reset, 'the same budget still defers historical replay');
});

test('historical terminal replay rotates through a small batch and backs off exact checks that still reject it', async t => {
  const f = await fixture(t);
  const patches = [];
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, now: f.scheduler.now,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method }) => {
      assert.equal(method, 'PATCH');
      patches.push(Number(new URL(url).pathname.split('/').at(-1)));
      return new Response(null, { status: 422 });
    } });
  github.cachedToken = { token: 'fixture-only-token', expiresAt: 5000000 };
  Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store }) });
  for (let i = 1; i <= 9; i++) {
    const row = f.store.enqueue({ pr: i, head_sha: sha('c'), base_ref: 'main', reason: 'runner_lost',
      due: f.scheduler.now(), attempt: 2 }, 1);
    f.store.update(row.id, { status: 'failed', reason: 'runner_lost_terminal_pending',
      check_run_id: 90 + i, conclusion: 'neutral', finished_at: f.scheduler.now() - 60000 });
  }
  const sweep = async () => {
    f.scheduler.lastReconcileAt = f.scheduler.lastLaneReconcileAt = f.scheduler.now();
    await f.scheduler.tickNow();
    await f.scheduler.runnerLossDrain;
  };
  await sweep();
  assert.deepEqual(patches, [91, 92, 93, 94, 95, 96, 97, 98]);
  await sweep();
  assert.equal(patches.length, 8, 'other ticks cannot start a second replay batch during the interval');
  f.setNow(f.scheduler.now() + 60000);
  await sweep();
  assert.deepEqual(patches, [91, 92, 93, 94, 95, 96, 97, 98, 99]);
  assert.equal(f.store.all("SELECT id FROM reviews WHERE reason='runner_lost_terminal_pending'").length, 9);
});

test('exhausted upgrade head is not automatically re-reviewed again after the hourly cap expires', async (t) => {
  const f = await shepherdFixture(t); f.add(1);
  const failed = f.store.enqueue({ pr: 1, head_sha: sha('a'), base_ref: 'main',
    due: 0, reason: 'upgrade_rereview', attempt: 2 }, f.scheduler.now());
  f.store.update(failed.id, { status: 'failed', reason: 'runner_lost' });
  f.setNow(4600000);
  await f.scheduler.reconcile();
  assert.equal(f.store.active(1), undefined);
  assert.equal(f.store.all('SELECT * FROM upgrade_rereviews').length, 1);
});
for (const scenario of ['unlisted', 'juli', 'author', 'dismissed', 'wrong-id', 'wrong-login']) {
  test(`human approval status requires effective named non-author identity: ${scenario}`, async (t) => {
    const f = await shepherdFixture(t);
    const row = f.add(1);
    f.store.update(row.id, { result_json: JSON.stringify({ result: { pass: true },
      verdict: { decision: 'ambiguous' }, waitingForHuman: true, findings: [] }) });
    let user = { id: 1005, login: 'second-approver' };
    if (scenario === 'unlisted') user = { id: 999, login: 'someone' };
    if (scenario === 'wrong-id') user = { ...user, id: 999 };
    if (scenario === 'wrong-login') user = { ...user, login: 'someone' };
    if (scenario === 'author') f.prs[0].user = { ...user };
    const reviews = [{ id: 1, user, state: 'APPROVED', submitted_at: '2026-10-10T00:00:00Z' }];
    if (scenario === 'dismissed') reviews.push({ id: 2, user, state: 'DISMISSED', submitted_at: '2026-10-10T01:00:00Z' });
    const paginate = f.github.paginate;
    f.github.paginate = async (path) => path.endsWith('/reviews') ? reviews : paginate(path);
    f.github.graphql = async () => assert.fail('Status does not query ruleset reviewDecision');
    await f.scheduler.publishStatus(await f.scheduler.shepherd.inspect(1), null);
    const body = f.api.find((call) => call.body?.body).body.body;
    if (scenario === 'juli') assert.doesNotMatch(body, /Needs a human approval/u);
    else assert.match(body, /Needs a human approval/u);
  });
}

for (const producingRevision of [null, sha('e')]) {
  test(`recovered approve evidence preserves producing revision ${producingRevision ?? 'NULL'} and waits for upgrade review`, async (t) => {
    const f = await shepherdFixture(t);
    const native = nativeApprovalFixture(f);
    native.pr.mergeable = true; native.pr.labels = [];
    const request = f.github.request;
    f.github.request = async (method, path, body, guard) => {
      if (path.includes('/compare/main...')) return { behind_by: 0, base_commit: { sha: sha('d') } };
      if (path.endsWith('/comments')) return { id: 123 };
      return request(method, path, body, guard);
    };
    f.scheduler.publisher.completed = async () => 'success';
    const row = publicationRow(f);
    const report = verdictReport(f);
    report.verdict = { decision: 'approve' };
    f.store.publicationIntent(row, report);
    f.store.update(row.id, { bot_revision: producingRevision });
    await f.scheduler.recover();
    assert.equal(f.store.review(row.id).status, 'completed');
    assert.equal(f.store.review(row.id).bot_revision, producingRevision);
    assert.equal(f.store.approvalForReview(row.id), undefined);
    assert.equal(native.calls.some((c) => c.query?.includes('enablePullRequestAutoMerge(input:')), false);
    assert.equal(native.calls.some((c) => c.body?.event === 'APPROVE'), false);
    await f.scheduler.reconcile();
    assert.equal(f.store.active(1).reason, 'upgrade_rereview');
    await f.scheduler.start(f.store.active(1));
    assert.equal(f.store.active(1).bot_revision, sha('f'));
  });
}


function commentFixture(f) {
  const pr = { number: 1, state: 'open', draft: false, user: { id: 42, login: 'author' },
    head: { sha: sha('c'), repo: { full_name: f.github.repo } }, base: { ref: 'main' } };
  f.github.request = async () => structuredClone(pr);
  f.store.run("INSERT INTO findings(pr,finding_id,first_review_id,last_review_id,status,comment_id) VALUES(1,'F1',1,1,'new',500)");
  const outcomes = [];
  f.scheduler.log = (entry) => { if (entry.event === 'comment_rereview') outcomes.push(entry.outcome); };
  const command = (overrides = {}) => f.scheduler.handle({ type: 'commentRereview', pr: 1, trigger: 'command',
    created_at: 1000000, commenter: { id: 42, login: 'author' }, due: 1000000, ...overrides });
  return { pr, outcomes, command };
}
test('an approver /rereview on another author\'s PR queues immediately', async (t) => {
  const f = await fixture(t), c = commentFixture(f);
  await c.command({ commenter: { id: 1004, login: 'example-owner' } });
  assert.equal(f.store.active(1).reason, 'comment_rereview');
  assert.equal(f.store.active(1).due_at, 1000000);
  assert.deepEqual(c.outcomes, ['queued']);
});
test('the builder bot /rereview on a legacy author PR queues immediately', async (t) => {
  const f = await fixture(t), c = commentFixture(f);
  await c.command({ commenter: { id: 1003, login: 'builder[bot]' } });
  assert.equal(f.store.active(1).reason, 'comment_rereview');
  assert.equal(f.store.active(1).due_at, 1000000);
  assert.deepEqual(c.outcomes, ['queued']);
});
test('persisted builder prose and inline author replies neither enqueue nor fence execution; a command does', async (t) => {
  const f = await fixture(t), c = commentFixture(f);
  c.pr.user = { ...builder };
  const repo = { full_name: f.github.repo };
  const comment = { id: 902, created_at: new Date(1000000).toISOString(),
    body: 'F1: track separately in TASK-183.', user: { ...builder, type: 'Bot' } };
  const check = await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' });
  for (const [event, input] of [
    ['issue_comment', { issue: { number: 1, pull_request: true }, comment }],
    ['pull_request_review_comment', { pull_request: c.pr, comment: { ...comment, in_reply_to_id: 500 } }],
  ]) {
    f.store.receiveDelivery(event, event, minimalPayload({ action: 'created', repository: repo, ...input }), 1000000);
    assert.equal(f.scheduler.hasPendingEnqueue(check), false);
    await f.scheduler.processDelivery(event);
    assert.equal(f.store.active(1).reason, 'opened');
    assert.equal(f.store.active(1).due_at, 0);
  }
  f.store.receiveDelivery('explicit', 'issue_comment', minimalPayload({ action: 'created', repository: repo,
    issue: { number: 1, pull_request: true }, comment: { ...comment, body: `${comment.body}\n/rereview` } }), 1000000);
  assert.equal(f.scheduler.hasPendingEnqueue(check), true);
  await f.scheduler.processDelivery('explicit');
  assert.equal(f.store.active(1).reason, 'comment_rereview');
  assert.deepEqual(c.outcomes, ['absorbed']);
});
test('unauthorized commenters, drafts and non-main targets never queue', async (t) => {
  const f = await fixture(t), c = commentFixture(f);
  await c.command({ commenter: { id: 99, login: 'other' } });
  await c.command({ commenter: { id: 1004, login: 'impostor' } });
  c.pr.draft = true; await c.command();
  c.pr.draft = false; c.pr.base.ref = 'release'; await c.command();
  c.pr.base.ref = 'main'; c.pr.head.repo.full_name = 'other/repo'; await c.command();
  assert.equal(f.store.get('SELECT count(*) AS n FROM reviews').n, 0);
  assert.deepEqual(c.outcomes, ['unauthorized', 'unauthorized', 'ineligible', 'ineligible', 'ineligible']);
});
test('explicit commands are not capped on the same head after attempts fail', async (t) => {
  const f = await fixture(t), c = commentFixture(f);
  for (let index = 0; index < 5; index++) {
    await c.command();
    const row = f.store.active(1);
    assert.equal(row.head_sha, sha('c'));
    f.store.update(row.id, { status: 'failed' });
  }
  assert.deepEqual(c.outcomes, Array(5).fill('queued'));
});
test('a running review that already saw the comment covers it; a later comment replaces it', async (t) => {
  const f = await fixture(t), c = commentFixture(f);
  const running = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' });
  f.store.update(running.id, { status: 'running', run_id: `${running.id}-cccccccccccc-12345678`, started_at: 1000000 });
  await c.command({ created_at: 900000 });
  assert.equal(f.store.review(running.id).status, 'running');
  assert.equal(c.outcomes.at(-1), 'covered');
  await c.command({ created_at: 1000000 });
  assert.equal(f.store.review(running.id).status, 'cancelled');
  assert.equal(f.store.review(running.id).reason, 'superseded');
  assert.equal(f.store.active(1).reason, 'comment_rereview');
  assert.equal(f.store.active(1).status, 'queued');
  assert.equal(c.outcomes.at(-1), 'queued');
});
test('a command absorbed into a queued carry-eligible review forces a fresh reviewer', async (t) => {
  const f = await fixture(t), c = commentFixture(f);
  const previous = f.store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('b'), due: 0, reason: 'opened' }, 1);
  f.store.update(previous.id, { status: 'completed', conclusion: 'success', result_json: '{}', started_at: 1, finished_at: 2 });
  const queued = await f.scheduler.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 1000000, reason: 'synchronize' });
  await c.command();
  assert.equal(c.outcomes.at(-1), 'absorbed');
  assert.equal(f.store.review(queued.id).reason, 'comment_rereview');
  f.scheduler.mirror.carry = () => assert.fail('An answered finding needs a fresh reviewer');
  f.setNow(f.store.review(queued.id).due_at);
  await f.scheduler.start(f.store.review(queued.id));
  assert.equal(f.store.review(queued.id).status, 'running');
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
});
test('an undecided comment request fences approval across failed processing until a fresh review sees it', async (t) => {
  const f = await fixture(t);
  const c = commentFixture(f);
  const old = f.store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'opened' }, 1);
  // An approving verdict, so only the comment fence can invalidate its arm.
  f.store.update(old.id, { status: 'completed', conclusion: 'success', started_at: 1000000, finished_at: 1000001,
    result_json: JSON.stringify({ result: { pass: true }, verdict: { decision: 'approve' } }) });
  f.store.receiveDelivery('comment-1', 'issue_comment', minimalPayload({ action: 'created', repository: { full_name: f.github.repo },
    issue: { number: 1, pull_request: { url: 'x' } }, comment: { id: 901, created_at: new Date(1000000).toISOString(),
      body: '/rereview', user: { id: 42, login: 'author', type: 'User' } } }), 1000000);
  f.github.request = async () => { throw new Error('GitHub unavailable'); };
  await assert.rejects(f.scheduler.processDelivery('comment-1'), /GitHub unavailable/u);
  assert.equal(f.store.get("SELECT state FROM deliveries WHERE id='comment-1'").state, 'received');
  assert.equal(f.scheduler.hasPendingEnqueue(f.store.review(old.id)), true);
  assert.equal(f.scheduler.reconcileSoonAt, 1000000, 'Failed processing schedules arm cleanup');
  f.store.run(`INSERT INTO approvals(publication_id,pr,head_sha,review_id,pull_request_id,armed,outcome,updated_at)
    VALUES(?,1,?,?,'PR_1',1,'approved',1)`, old.id, sha('c'), old.id);
  const disabled = [];
  f.scheduler.approval = { disable: async (pr) => { disabled.push(pr); } };
  f.github.request = async () => structuredClone(c.pr);
  await f.scheduler.reconcileArmed();
  assert.deepEqual(disabled, [1], 'An existing bot arm is disarmed while the request is undecided');
  const fresh = f.store.enqueue({ base_ref: 'main', pr: 1, head_sha: sha('c'), due: 0, reason: 'rerequested' }, 1);
  f.store.update(fresh.id, { status: 'completed', conclusion: 'success', result_json: '{}', started_at: 1040000, finished_at: 1040001 });
  assert.equal(f.scheduler.hasPendingEnqueue(f.store.review(fresh.id)), false);
  assert.equal(f.scheduler.hasPendingEnqueue(f.store.review(old.id)), true);
  f.setNow(1000000 + 30 * 86400000); await f.scheduler.prune();
  assert.equal(f.scheduler.hasPendingEnqueue(f.store.review(old.id)), true, 'Retention never lifts an undecided fence');
  f.store.processedDelivery('comment-1', 1050000);
  assert.equal(f.scheduler.hasPendingEnqueue(f.store.review(old.id)), false);
});

test('display CI coalesces discovery while authoritative reads never inherit cached green', async t => {
  const f = await fixture(t), { state, run } = ciProvider(f.github);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const paginate = f.github.paginate;
  let suites = 0;
  f.github.paginate = async (...args) => {
    if (args[0].endsWith('/check-suites')) { suites++; entered.resolve(); await release.promise; }
    return paginate(...args);
  };
  const first = f.scheduler.latestCi(sha('c'), { display: true });
  await entered.promise;
  const second = f.scheduler.latestCi(sha('c'), { display: true });
  release.resolve();
  assert.deepEqual((await Promise.all([first, second])).map(ci => ci.id), [42, 42]);
  assert.equal(suites, 1, 'concurrent display requests share the suite/check/run fan-out');
  state.runs.unshift({ ...run, id: 43, status: 'queued', conclusion: null });
  assert.equal((await f.scheduler.latestCi(sha('c'))).id, 43, 'authority always sees the new attempt');
  assert.equal((await f.scheduler.latestCi(sha('c'), { display: true })).id, 42, 'only display may reuse its bounded receipt');
});
test('CI completion invalidates display state and absent webhooks cannot retain it past its TTL', async t => {
  const f = await fixture(t), { state, run } = ciProvider(f.github);
  await f.scheduler.latestCi(sha('c'), { display: true });
  state.runs.unshift({ ...run, id: 43, conclusion: 'failure' });
  await f.scheduler.handle({ type: 'ciCompleted', pr: 1, head_sha: sha('c') });
  assert.equal((await f.scheduler.latestCi(sha('c'), { display: true })).conclusion, 'failure');
  state.runs.unshift({ ...run, id: 44, status: 'queued', conclusion: null });
  f.setNow(1300001);
  assert.equal((await f.scheduler.latestCi(sha('c'), { display: true })).id, 44);
});
test('a failed CI discovery is not retained as an empty or green display receipt', async t => {
  const f = await fixture(t);
  ciProvider(f.github);
  const paginate = f.github.paginate;
  let failed = false;
  f.github.paginate = async (...args) => {
    if (!failed && args[0].includes('/check-suites')) { failed = true; throw new Error('fixture rate window'); }
    return paginate(...args);
  };
  await assert.rejects(f.scheduler.latestCi(sha('c'), { display: true }), /fixture rate window/u);
  assert.equal((await f.scheduler.latestCi(sha('c'), { display: true })).id, 42);
});
test('unchanged review intake skips redundant inspection but labels and safety-net expiry wake it', async t => {
  const f = await shepherdFixture(t);
  const active = f.add(1), settled = f.add(2);
  f.store.update(active.id, { status: 'queued' });
  f.store.update(settled.id, { bot_revision: sha('f') });
  const inspect = f.scheduler.shepherd.inspect.bind(f.scheduler.shepherd), inspected = [];
  f.scheduler.shepherd.inspect = async number => { inspected.push(number); return inspect(number); };
  await f.scheduler.reconcile();
  await f.scheduler.reconcile();
  assert.deepEqual(inspected, [2], 'active exact-head coverage and unchanged settled intake do no repeated per-PR reads');
  f.prs[1].labels = [{ name: 'hold' }];
  await f.scheduler.reconcile();
  assert.deepEqual(inspected, [2, 2], 'live label changes are not hidden by the intake hint');
  f.setNow(2800001);
  await f.scheduler.reconcile();
  assert.deepEqual(inspected, [2, 2, 2], 'a missing webhook cannot suppress the periodic safety net');
});
test('incremental sweeps read only changed webhook identities, not own comment timestamps', async t => {
  const f = await shepherdFixture(t);
  for (const number of [1, 2]) {
    const row = f.add(number, sha(number === 1 ? 'a' : 'b'));
    f.store.update(row.id, { bot_revision: sha('f') });
  }
  const reads = [];
  const request = f.github.request, paginate = f.github.paginate;
  f.github.request = async (method, path, ...args) => {
    if (method === 'GET') reads.push(path);
    return request(method, path, ...args);
  };
  f.github.paginate = async (path, ...args) => {
    if (!path.includes('/pulls?')) reads.push(path);
    return paginate(path, ...args);
  };
  const sweep = async () => {
    reads.length = 0;
    await f.scheduler.reconcile();
    assert.equal(f.scheduler.lastReconcileCounts.failed, 0);
    return [...reads];
  };
  const initial = await sweep();
  assert.ok(initial.length > 0, 'unknown startup evidence performs real per-PR reads');
  f.setNow(1300000);
  for (const pr of f.prs) pr.updated_at = 'own-status-comment-timestamp';
  assert.deepEqual(await sweep(), [], 'next five-minute sweep has zero per-PR GETs/pagination');
  const deliver = async (id, event, payload) => {
    f.store.receiveDelivery(id, event, minimalPayload({ repository: { full_name: f.github.repo }, ...payload }), f.scheduler.now());
    await f.scheduler.processDelivery(id);
  };
  await deliver('human-veto', 'pull_request_review', { action: 'submitted', pull_request: f.prs[0] });
  const changed = await sweep();
  assert.ok(changed.length > 0);
  assert.ok(changed.every(path => !path.includes('/pulls/2') && !path.includes('/issues/2')
    && !path.includes(sha('b'))), 'a human review wakes exactly its PR/head');
  assert.deepEqual(await sweep(), []);
  await deliver('unrelated', 'workflow_run', { action: 'completed', workflow_run: { name: 'Docs', head_sha: sha('b') } });
  await deliver('own-comment', 'issue_comment', { action: 'created', issue: { number: 2, pull_request: true },
    comment: { id: 99, body: 'status', user: { type: 'Bot', login: 'example-review[bot]' } } });
  assert.deepEqual(await sweep(), [], 'unrelated workflows and status-comment echoes do not dirty the catalogue');
  await deliver('one-label', 'pull_request', { action: 'labeled', pull_request: f.prs[1] });
  const labeled = await sweep();
  assert.ok(labeled.length > 0);
  assert.ok(labeled.every(path => !path.includes('/pulls/1') && !path.includes('/issues/1')
    && !path.includes(sha('a'))), 'mergeChanged from a PR event is scoped, not a global rescan');
  await deliver('one-check', 'check_suite', { action: 'completed', check_suite: { head_sha: sha('a') } });
  assert.equal((await sweep()).length, changed.length, 'head-only check events need no discovery read to dirty the exact PR');
  f.scheduler.sweepSeen.clear();
  assert.ok((await sweep()).length > 0, 'restart/unknown evidence never fabricates readiness');
  await deliver('main-moved', 'push', { ref: 'refs/heads/main' });
  const main = await sweep();
  assert.ok(main.some(path => path.endsWith('/pulls/1')) && main.some(path => path.endsWith('/pulls/2')),
    'main movement wakes both PRs without changing their heads');
  f.prs[0].body = 'source routing changed without an updated_at dependency';
  assert.ok((await sweep()).some(path => path.endsWith('/pulls/1')), 'listing semantics recover missed body-routing events');
  f.prs[1].head.sha = sha('c');
  assert.ok((await sweep()).some(path => path.endsWith('/pulls/2')), 'head movement cannot inherit a clean old-head hint');
});
test('rate backoff still journals actual exits without consuming a queued execution slot', async t => {
  const f = await queuedReviews(t, [{ pr: 1, created: 1 }, { pr: 2, created: 2 }], 1);
  const row = f.store.active(1);
  f.store.update(row.id, { status: 'running', run_id: '1-cccccccccccc-12345678' });
  f.github.retryAt = 1060000;
  f.github.request = f.github.paginate = async () => { throw new Error('no GitHub request during the shared window'); };
  const methods = [];
  f.scheduler.fetch = async (_url, { method }) => {
    methods.push(method);
    return { status: 200, ok: true, json: async () => ({ state: 'exited', exitCode: 0 }) };
  };
  await f.scheduler.tick();
  assert.equal(f.store.review(row.id).status, 'publishing');
  assert.deepEqual(JSON.parse(f.store.review(row.id).execution_exit_json), { state: 'exited', exitCode: 0 });
  assert.equal(f.store.active(2).status, 'queued');
  assert.deepEqual(methods, ['GET'], 'a local exit needs neither a new model nor remote publication');
});
test('rate rejection during setup defers the same review and starts its model once after reset', async t => {
  const f = await queuedReviews(t, [{ pr: 1, created: 1 }], 1);
  const original = f.store.active(1);
  let preparations = 0;
  f.scheduler.mirror.prepare = async () => {
    if (preparations++ === 0) {
      f.github.retryAt = 1060000;
      throw Object.assign(new Error('fixture rate limit'), { code: 'github_rate_limited', retryAt: 1060000 });
    }
    return { base_sha: sha('d') };
  };
  await f.scheduler.tick();
  const deferred = f.store.active(1);
  assert.equal(deferred.id, original.id);
  assert.equal(deferred.status, 'queued');
  assert.equal(deferred.attempt, original.attempt);
  assert.equal(deferred.due_at, 1060000);
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 0);
  f.setNow(1060000);
  await f.scheduler.tick();
  assert.equal(f.store.active(1).id, original.id);
  assert.equal(f.store.active(1).status, 'running');
  assert.equal(f.calls.filter(([method]) => method === 'POST').length, 1);
});

test('cancellation publishes terminal after an already-in-flight start PATCH settles', async t => {
  const f = await queuedReviews(t, [{ pr: 1, created: 1 }], 1);
  const row = f.store.active(1);
  f.store.update(row.id, { check_run_id: 11 });
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), cancelled = Promise.withResolvers();
  t.after(() => release.resolve());
  const request = f.github.request, statuses = [];
  f.github.request = async (method, path, body, guard = async () => {}) => {
    if (method !== 'PATCH') return request(method, path, body, guard);
    await guard('before_send');
    if (body.status === 'in_progress') { entered.resolve(); await release.promise; }
    statuses.push(body.status);
    await guard();
    return {};
  };
  f.scheduler.publisher = new Publisher({ github: f.github, store: f.store });
  f.scheduler.fetch = async (_url, { method }) => {
    assert.equal(method, 'DELETE', 'a cancelled setup must never dispatch a model');
    cancelled.resolve();
    return { status: 200, ok: true };
  };
  const starting = f.scheduler.tick();
  await entered.promise;
  const cancel = f.scheduler.handle({ type: 'cancel', pr: 1, reason: 'closed' });
  await cancelled.promise;
  assert.deepEqual(statuses, []);
  release.resolve();
  await Promise.all([starting, cancel]);
  assert.deepEqual(statuses, ['in_progress', 'completed'], 'the cancelled check cannot be left in progress by a late PATCH');
  assert.equal(f.store.review(row.id).status, 'cancelled');
});

for (const newerWork of [false, true]) {
  test(`shared-backoff mixed startup retains terminal recovery across crash and newer work=${newerWork}`, async t => {
    const f = await queuedReviews(t, [{ pr: 1, created: 1 }, { pr: 2, created: 2 }]);
    const old = f.store.active(2);
    f.store.update(old.id, { status: 'running', run_id: '2-cccccccccccc-12345678', check_run_id: 92 });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    let limited = true;
    const patches = [];
    const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo,
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), now: f.scheduler.now,
      sleep: async () => { throw new Error('unexpected sleep'); },
      fetchImpl: async (url, options) => {
        if (url.endsWith('/installation')) return Response.json({ id: 1 });
        if (url.endsWith('/access_tokens')) return Response.json({ token: 'fixture-token', expires_at: new Date(4600000).toISOString() });
        if (options.method === 'PATCH') { patches.push(JSON.parse(options.body)); return Response.json({ id: 92 }); }
        assert.match(url, /\/pulls\?/u);
        if (limited) return new Response('rate limit', { status: 429, headers: { 'retry-after': '2' } });
        return Response.json([]);
      } });
    const publisher = new Publisher({ github, store: f.store, now: f.scheduler.now });
    Object.assign(f.scheduler, { github, publisher });
    await f.scheduler.recover({ waitForPublications: false });
    assert.equal(github.retryAt, 1002000);
    assert.equal(f.store.review(old.id).reason, 'restart_terminal_pending');
    assert.equal(f.store.active(2), undefined);
    assert.equal(patches.length, 0);
    const secret = 'fixture-recovery-secret';
    const server = createWebhookServer({ store: f.store, scheduler: f.scheduler, secret });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const body = JSON.stringify({ repository: { full_name: github.repo } });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/github`, { method: 'POST', body,
      headers: { 'x-github-event': 'ping', 'x-github-delivery': `backoff-${newerWork}`,
        'x-hub-signature-256': 'sha256=' + createHmac('sha256', secret).update(body).digest('hex') } });
    assert.equal(response.status, 202, 'HTTP intake remains available during the shared rate window');
    let newer;
    if (newerWork) newer = f.store.enqueue({ pr: 2, head_sha: sha('b'), base_ref: 'main',
      due: 1100000, reason: 'comment_rereview' }, 1001000);
    f.setNow(1002000); limited = false;
    const update = f.store.update.bind(f.store);
    f.store.update = (id, values) => {
      if (id === old.id && values.reason === 'restart') throw new Error('crash before terminal completion commit');
      return update(id, values);
    };
    await assert.rejects(f.scheduler.tickNow(), /crash before terminal completion commit/u);
    f.store.update = update;
    assert.equal(f.store.review(old.id).reason, 'restart_terminal_pending');
    assert.equal(f.store.all('SELECT id FROM reviews WHERE pr=2').length, newerWork ? 2 : 1);
    // A fresh connection and scheduler see only committed durable obligations.
    const reopened = new Store(join(f.root, 'state.sqlite'));
    t.after(() => reopened.close());
    const recovered = new Scheduler({ store: reopened, github,
      publisher: new Publisher({ github, store: reopened, now: f.scheduler.now }),
      now: f.scheduler.now, fetchImpl: f.scheduler.fetch });
    recovered.lastReconcileAt = recovered.now();
    await recovered.tickNow();
    await recovered.tickNow();
    assert.equal(reopened.review(old.id).reason, 'restart');
    assert.equal(reopened.review(old.id).check_run_id, 92);
    assert.equal(patches.length, 2, 'idempotent terminal PATCH repeats only for the uncommitted crash');
    const active = reopened.active(2);
    assert.equal(active.attempt, newerWork ? 1 : 2);
    assert.equal(active.head_sha, newerWork ? sha('b') : old.head_sha);
    assert.equal(active.due_at, newerWork ? 1100000 : 1002000);
    assert.equal(reopened.all('SELECT id FROM reviews WHERE pr=2').length, 2);
    if (!newerWork) {
      reopened.update(active.id, { status: 'running' });
      recovered.concurrency = 0;
      await recovered.recover();
      assert.equal(reopened.active(2), undefined, 'restart consumes at most two attempts');
    }
  });
}


for (const boundary of ['lookup', 'post']) {
  test(`enqueue and pump share one canonical queued check during ${boundary}`, async t => {
    const f = await queuedReviews(t, []);
    f.prs.set(1, { number: 1, state: 'open', draft: false, base: { ref: 'main' },
      head: { sha: sha('c'), repo: { full_name: f.github.repo } } });
    const entered = Promise.withResolvers(), releaseLookup = Promise.withResolvers();
    const releaseFirstPost = Promise.withResolvers();
    const checks = [], creations = [];
    let lookups = 0, posts = 0;
    const request = f.github.request;
    f.github.paginate = async path => {
      if (!path.includes('/check-runs')) return [...f.prs.values()];
      // Capture the response before yielding: the first lookup cannot adopt a
      // check created by a competing caller while its response was delayed.
      const snapshot = checks.slice();
      lookups++;
      if (boundary === 'lookup' && lookups === 1) { entered.resolve(); await releaseLookup.promise; }
      return snapshot;
    };
    f.github.request = async (method, path, body, guard = async () => {}) => {
      if (method === 'PATCH') {
        const check = checks.find(candidate => candidate.id === Number(path.split('/').at(-1)));
        assert.ok(check);
        Object.assign(check, body);
        return check;
      }
      if (method !== 'POST') return request(method, path, body);
      const ordinal = ++posts;
      const check = { id: 90 + ordinal, head_sha: body.head_sha, external_id: body.external_id,
        app: { id: f.github.appId }, status: body.status };
      creations.push(check);
      // The first accepted creation remains undiscoverable until its response
      // is released. A competing POST creates a distinct, newer required check
      // and returns first, rather than adopting the delayed first response.
      if (ordinal === 1) {
        if (boundary === 'post') entered.resolve();
        await releaseFirstPost.promise;
      }
      checks.push(check);
      await guard();
      return check;
    };
    f.scheduler.publisher = new Publisher({ store: f.store, github: f.github });
    const enqueue = f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' });
    await entered.promise;
    const starts = await f.scheduler.refill();
    assert.equal(starts.length, 1);
    // These fixture APIs have no I/O/timers. An event-loop turn drains their
    // finite promise chains, allowing an unleased contender to complete POST 2
    // before POST 1 returns, without depending on wall-clock delays.
    await new Promise(resolve => setImmediate(resolve));
    releaseLookup.resolve();
    await new Promise(resolve => setImmediate(resolve));
    releaseFirstPost.resolve();
    await enqueue; await Promise.all(starts);
    assert.equal(creations.length, 1, 'overlap must not create a second required check');
    assert.equal(f.store.active(1).check_run_id, 91);
    assert.deepEqual(f.started, [1]);
    await f.scheduler.cancel(1, 'closed');
    assert.deepEqual(checks.map(check => [check.id, check.status, check.conclusion]), [[91, 'completed', 'cancelled']],
      'terminal publication reaches the sole canonical required check');
  });
}

test('queued creation cancellation adopts accepted POST and terminalizes only its exact row', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let checks = [], posts = 0;
  const patches = [], request = f.github.request;
  f.github.paginate = async () => checks;
  f.github.request = async (method, path, body, guard = async () => {}) => {
    if (method === 'POST') {
      posts++;
      checks = [{ id: 91, head_sha: body.head_sha, external_id: body.external_id, app: { id: f.github.appId } }];
      entered.resolve(); await release.promise; await guard(); return checks[0];
    }
    if (method === 'PATCH') { patches.push({ path, body }); return {}; }
    return request(method, path, body);
  };
  f.scheduler.publisher = new Publisher({ store: f.store, github: f.github });
  const enqueue = f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' });
  await entered.promise;
  const old = f.store.active(1);
  const cancel = f.scheduler.handle({ type: 'cancel', pr: 1, reason: 'closed' });
  release.resolve();
  await enqueue; await cancel;
  assert.equal(posts, 1);
  assert.equal(f.store.review(old.id).status, 'cancelled');
  assert.equal(f.store.review(old.id).check_run_id, 91);
  assert.deepEqual(patches.map(p => [p.path, p.body.conclusion]), [[`/repos/${f.github.repo}/check-runs/91`, 'cancelled']]);
});

for (const outcome of ['two timeouts', 'budget deferral', 'retry succeeds', 'first POST succeeds']) {
  test(`late-check reconcile after ${outcome}`, async t => {
    const f = await fixture(t);
    const sweep = async () => { await f.scheduler.tickNow(); await f.scheduler.executionPump(); };
    const checks = [], created = [], patches = [];
    let reads = 0, deferred = false;
    let nextScan = f.scheduler.now();
    const request = f.github.request;
    f.github.paginate = async path => {
      if (path.includes('/pulls?')) return [];
      assert.ok(path.startsWith(`/repos/${f.github.repo}/commits/${sha('c')}/check-runs?`));
      reads++;
      if (deferred) throw new GitHubBudgetDeferred('presentation', nextScan, 'reserve');
      return checks;
    };
    f.github.request = async (method, path, body) => {
      if (method === 'POST' && path.endsWith('/check-runs')) {
        const check = { id: 91 + created.length, ...body, app: { id: f.github.appId } };
        created.push(check);
        if (outcome === 'first POST succeeds' || (outcome === 'retry succeeds' && created.length === 2)) {
          checks.push(check);
          return check;
        }
        throw new Error('github_timeout');
      }
      if (method === 'PATCH') {
        const id = Number(path.split('/').at(-1));
        patches.push(id);
        return Object.assign(checks.find(value => value.id === id), body);
      }
      return request(method, path, body);
    };
    f.scheduler.publisher = new Publisher({ store: f.store, github: f.github, now: f.scheduler.now });
    const enqueue = f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' });
    if (outcome === 'first POST succeeds') await enqueue;
    else await assert.rejects(enqueue, /github_timeout/u);
    const row = f.store.active(1);
    if (outcome === 'two timeouts') await assert.rejects(f.scheduler.publisher.queued(row), /github_timeout/u);
    if (outcome === 'retry succeeds') {
      const retry = await f.scheduler.publisher.queued(row);
      // The retry published a blocking verdict before the original POST landed.
      Object.assign(created[1], { status: 'completed', conclusion: 'failure' });
      f.store.update(row.id, { status: 'completed', conclusion: 'failure', finished_at: f.scheduler.now() });
      assert.equal(retry.check_run_id, 92);
    } else await f.scheduler.cancel(1, 'closed');

    const beforeSweep = reads;
    if (outcome === 'first POST succeeds') {
      await sweep();
      assert.equal(reads, beforeSweep, 'confirmed first POST adds no reconciliation read');
      assert.deepEqual(patches, [91], 'ordinary cancellation still patches only its canonical check');
      return;
    }
    assert.deepEqual(patches, []);
    const [late, sibling] = created;
    if (outcome === 'retry succeeds') late.id = 98; // GitHub created the timed-out run last.
    const unrelated = [
      { ...late, id: 93, app: { id: 1002 } }, { ...late, id: 94, name: 'another-check' },
      { ...late, id: 95, external_id: 'another-attempt' }, { ...late, id: 96, head_sha: sha('b') },
    ];
    checks.push(late, ...unrelated);

    if (outcome === 'budget deferral') {
      nextScan += 3600000;
      deferred = true;
      await sweep();
      assert.deepEqual(patches, [], 'the budget rejects the first sweep');
      f.setNow(nextScan);
      deferred = false;
    }
    await sweep();
    assert.deepEqual(patches, [late.id], 'the next permitted sweep recovers the first late run');
    assert.equal(late.status, 'completed');
    assert.equal(late.conclusion, 'cancelled', 'a newer required check must not turn a blocking review green');
    for (const check of unrelated) assert.equal(check.status, 'queued');

    if (outcome === 'two timeouts') {
      sibling.status = 'in_progress';
      checks.push(sibling);
    }
    const afterFirstScan = reads;
    await f.scheduler.reconcile();
    await f.scheduler.executionPump();
    assert.equal(reads, afterFirstScan, 'an early reconcile cannot spend the next scan');
    f.setNow(nextScan + 300000);
    await sweep();
    assert.deepEqual(patches, outcome === 'two timeouts' ? [91, 92] : [late.id]);
    if (sibling) {
      assert.equal(sibling.status, 'completed');
      assert.equal(sibling.conclusion, outcome === 'two timeouts' ? 'cancelled' : 'failure');
    }
    assert.equal(f.store.review(row.id).check_run_id, outcome === 'retry succeeds' ? 92 : null);

    f.setNow(nextScan + 600000);
    await sweep();
    const afterLastScan = reads;
    f.setNow(nextScan + 900000);
    await sweep();
    assert.equal(reads, afterLastScan, 'successful reconciliation scans are bounded');
  });
}

for (const obstacle of ['canonical rejection', 'discovery outage']) {
  test(`orphan sweep handles ${obstacle}`, async t => {
    const { store, scheduler } = await fixture(t);
    const row = store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
    const check = { app: { id: 1001 }, name: 'codex-review', head_sha: row.head_sha, external_id: 'review:1:attempt' };
    const canonical = { ...check, id: 91, status: 'in_progress' };
    const late = { ...check, id: 92, status: 'queued' };
    const foreign = { ...late, id: 93, app: { id: 1002 } };
    const rejected = obstacle === 'canonical rejection';
    store.update(row.id, { check_external_id: check.external_id, check_cleanup_scans: 3, check_cleanup_at: 0,
      ...(rejected ? { check_run_id: canonical.id } : { status: 'failed', conclusion: 'neutral' }) });

    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const patches = [];
    let discoveryAttempts = 0;
    const github = new GitHubApp({ appId: check.app.id, repo: scheduler.github.repo, now: scheduler.now,
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), sleep: async () => {},
      fetchImpl: async (url, options) => {
        if (url.endsWith('/installation')) return Response.json({ id: 1 });
        if (url.endsWith('/access_tokens')) return Response.json({ token: 'fixture-token', expires_at: new Date(4600000).toISOString() });
        if (url.includes('/pulls?')) {
          discoveryAttempts++;
          return rejected ? Response.json([]) : new Response('unavailable', { status: 503 });
        }
        if (url.includes(`/commits/${row.head_sha}/check-runs?`)) {
          return Response.json({ check_runs: rejected ? [canonical, late] : [late, foreign] });
        }
        assert.equal(options.method, 'PATCH');
        const id = Number(url.split('/').at(-1));
        patches.push(id);
        if (id === canonical.id) return new Response('validation failed', { status: 422 });
        assert.equal(id, late.id);
        Object.assign(late, JSON.parse(options.body));
        return Response.json(late);
      } });
    Object.assign(scheduler, { github, publisher: new Publisher({ github, store, now: scheduler.now }) });
    if (rejected) await assert.rejects(scheduler.cancel(1, 'closed'), /PATCH.*HTTP 422/u);
    await scheduler.tickNow();
    await scheduler.executionPump();
    if (!rejected) assert.equal(discoveryAttempts, 3, 'repository-wide discovery exhausts its own retries');
    assert.equal(late.status, 'completed');
    assert.equal(late.conclusion, 'cancelled');
    if (rejected) {
      assert.deepEqual(patches, [91, 91, 92], 'only ordinary cancellation tries the canonical check');
      assert.equal(canonical.status, 'in_progress');
      assert.equal(JSON.parse(store.review(row.id).result_json).cancellation_terminal_pending.rejected_status, 422);
    } else assert.deepEqual(patches, [92]);
  });
}

test('a slow orphan lookup after failed discovery does not block a hold delivery for another PR', async t => {
  const f = await fixture(t);
  const row = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
  f.store.update(row.id, { status: 'failed', check_external_id: 'review:1:attempt', check_cleanup_scans: 3, check_cleanup_at: 0 });
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const late = { id: 92, app: { id: Number(f.github.appId ?? 153826) }, name: 'codex-review', head_sha: row.head_sha,
    external_id: 'review:1:attempt', status: 'queued' };
  let holdRevoked = false;
  f.scheduler.approvalGate = {
    reconcile: async () => {},
    isSignedRevocation: (_event, payload) => payload.label?.name === 'hold',
    delivery: async (_event, payload, charge) => {
      charge();
      holdRevoked = payload.pull_request.number === 2;
    },
  };
  f.scheduler.publisher = new Publisher({ store: f.store, github: f.github, now: f.scheduler.now });
  f.github.appId = late.app.id;
  f.github.paginate = async path => {
    if (path.includes('/pulls?')) throw new Error('open PR discovery unavailable');
    assert.ok(path.includes('/check-runs?'));
    entered.resolve(true);
    await release.promise;
    return [late];
  };
  const writes = [];
  f.github.request = async (method, path) => {
    if (method === 'PATCH') writes.push(path);
  };
  const work = f.scheduler.tick().then(() => f.scheduler.tick());
  let delivery;
  try {
    assert.equal(await Promise.race([entered.promise, work.then(() => false)]), true, 'the orphan lookup must start');
    f.store.receiveDelivery('late-check-hold', 'pull_request', { action: 'labeled', label: { name: 'hold' },
      repository: { full_name: f.github.repo }, pull_request: { number: 2 } }, f.scheduler.now());
    delivery = f.scheduler.processDelivery('late-check-hold');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(holdRevoked, true, 'the revocation must run while the unrelated check lookup is still blocked');
    f.store.update(row.id, { check_run_id: late.id });
  } finally {
    release.resolve();
    await Promise.all([delivery, work]);
  }
  assert.deepEqual(writes, [], 'a check that became canonical during lookup is not cancelled');
});

test('cold orphan cleanup cannot consume the auth refresh of a concurrent approval read', async t => {
  const { store, scheduler, setNow } = await fixture(t);
  const row = store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
  const late = { id: 92, app: { id: 1001 }, name: 'codex-review', head_sha: row.head_sha,
    external_id: 'review:1:attempt', status: 'queued' };
  store.update(row.id, { status: 'failed', check_external_id: late.external_id, check_cleanup_scans: 3, check_cleanup_at: 0 });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const release = Promise.withResolvers();
  let blockRefresh = false, presentationRemaining = 1, installations = 0;
  const github = new GitHubApp({ repo: scheduler.github.repo, appId: late.app.id, now: scheduler.now,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    budget: {
      reserve(priority) {
        if (priority === 'presentation' && presentationRemaining-- <= 0) {
          throw new GitHubBudgetDeferred(priority, scheduler.now() + 1000, 'reserve');
        }
      },
      settle() {},
    },
    fetchImpl: async (url, options) => {
      if (url.endsWith('/installation')) {
        installations++;
        if (blockRefresh) await release.promise;
        return Response.json({ id: 3 });
      }
      if (url.endsWith('/access_tokens')) {
        return Response.json({ token: 'fixture', expires_at: new Date(scheduler.now() + 3600000).toISOString() });
      }
      if (url.includes('/pulls?')) return Response.json([]);
      if (url.endsWith('/pulls/2')) return Response.json({ state: 'open' });
      if (url.includes('/check-runs?')) return Response.json({ check_runs: [late] });
      if (url.endsWith(`/check-runs/${late.id}`) && options.method === 'PATCH') {
        return Response.json(Object.assign(late, JSON.parse(options.body)));
      }
      throw new Error(`Unexpected request: ${options.method} ${url}`);
    },
  });
  scheduler.github = github;
  scheduler.publisher = new Publisher({ store, github, now: scheduler.now });
  await scheduler.tickNow();
  assert.equal(installations, 1);
  setNow(scheduler.now() + 3400000);
  blockRefresh = true;
  const sweep = scheduler.executionPump();
  await new Promise(resolve => setImmediate(resolve));
  const approvalRead = github.request('GET', `/repos/${github.repo}/pulls/2`);
  release.resolve();
  const [, pr] = await Promise.all([sweep, approvalRead]);
  assert.equal(pr.state, 'open');
  assert.equal(installations, 2, 'only the approval read refreshed authentication');
  assert.equal(presentationRemaining, 1, 'cleanup deferred before spending any auth charge');
  assert.equal(late.status, 'queued');

  presentationRemaining = 2;
  await scheduler.tickNow();
  await scheduler.executionPump();
  assert.equal(installations, 2, 'warm cleanup reuses the approval token for listing and cancellation');
  assert.equal(late.conclusion, 'cancelled');
});

for (const [phase, outcome] of [
  ...['preflight', 'first publisher guard'].flatMap(phase =>
    ['timeout', 'network', 503, 429, 404, 'closed', 'moved'].map(outcome => [phase, outcome])),
  ...['timeout', 'network', 429, 'closed', 'moved'].map(outcome => ['final publisher guard', outcome]),
]) {
  test(`queued replacement PR ${phase}: ${outcome}`, async t => {
    const f = await fixture(t);
    const head = sha('c');
    const due = f.scheduler.now();
    const row = f.store.enqueue({ pr: 1, head_sha: head, base_ref: 'main', due,
      reason: 'runner_lost', attempt: 2 }, due);
    const check = { id: 91, name: 'codex-review', head_sha: head, external_id: `review:1:fixture-${row.id}`,
      app: { id: f.github.appId }, status: 'queued' };
    f.store.update(row.id, { check_external_id: check.external_id, check_cleanup_scans: 3, check_cleanup_at: 0 });
    const pr = { state: 'open', base: { ref: 'main' }, head: { sha: head, repo: { full_name: f.github.repo } } };
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    let reads = 0;
    let attachedOnFault = false;
    let unavailable = true;
    const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, now: f.scheduler.now,
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), sleep: async () => {},
      fetchImpl: async (url, { method, body }) => {
        const path = new URL(url).pathname;
        if (path.endsWith('/installation')) return Response.json({ id: 1 });
        if (path.endsWith('/access_tokens')) return Response.json({
          token: 'fixture-token', expires_at: new Date(due + 3600000).toISOString(),
        });
        if (path.endsWith('/pulls')) return Response.json([]);
        if (path.endsWith('/pulls/1')) {
          reads++;
          if (!unavailable || (phase === 'first publisher guard' && reads === 1)
            || (phase === 'final publisher guard' && f.store.review(row.id).check_run_id !== check.id)) return Response.json(pr);
          attachedOnFault = f.store.review(row.id).check_run_id === check.id;
          if (outcome === 'timeout') throw new Error('github_timeout');
          if (outcome === 'network') throw new TypeError('fetch failed');
          if (outcome === 'closed') return Response.json({ ...pr, state: 'closed' });
          if (outcome === 'moved') return Response.json({ ...pr, head: { ...pr.head, sha: sha('d') } });
          return new Response('', { status: outcome, headers: outcome === 429 ? { 'retry-after': '5' } : {} });
        }
        if (method === 'GET' && path.includes('/commits/') && path.endsWith('/check-runs')) {
          return Response.json({ check_runs: [check] });
        }
        assert.equal(method, 'PATCH', 'the already accepted check must not be recreated');
        assert.equal(path, `/repos/${github.repo}/check-runs/${check.id}`);
        return Response.json(Object.assign(check, JSON.parse(body)));
      } });
    Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store, now: f.scheduler.now }) });
    const refill = async () => Promise.all(await f.scheduler.refill());
    await refill();
    const finalGuard = phase === 'final publisher guard';
    assert.equal(attachedOnFault, finalGuard);

    if (finalGuard && ['timeout', 'network'].includes(outcome)) {
      const failed = f.store.review(row.id);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.check_run_id, check.id);
      assert.equal(check.status, 'completed');
      assert.equal(check.conclusion, 'failure');
      assert.deepEqual(f.calls, []);
      return;
    }

    if ([404, 'closed', 'moved'].includes(outcome)) {
      assert.equal(f.store.review(row.id).status, 'cancelled');
      assert.equal(f.store.review(row.id).reason, outcome === 'moved' ? 'superseded' : 'closed');
      assert.equal(check.conclusion, 'cancelled');
      assert.deepEqual(f.calls, []);
      return;
    }

    const retryAt = due + (outcome === 429 ? 5000 : 60000);
    const deferred = f.store.review(row.id);
    assert.equal(deferred.status, 'queued');
    assert.equal(deferred.due_at, retryAt);
    assert.equal(deferred.check_run_id, finalGuard ? check.id : null);
    assert.equal(check.status, 'queued');
    assert.deepEqual(f.calls, []);
    unavailable = false;
    f.setNow(retryAt - 1);
    const failedReads = reads;
    await refill();
    assert.equal(reads, failedReads, 'backoff prevents another GET until due');

    f.setNow(retryAt);
    await Promise.all([refill(), refill()]);
    await refill();
    const started = f.store.review(row.id);
    assert.equal(started.status, 'running');
    assert.equal(started.attempt, 2);
    assert.equal(started.check_run_id, check.id);
    assert.equal(check.status, 'in_progress');
    assert.equal(f.store.all('SELECT id FROM reviews').length, 1);
    assert.deepEqual(f.calls, [['POST', `http://runner:8081/runs/${started.run_id}`]]);
  });
}

for (const moved of [false, true]) {
  test(`refill joins a replacement lease whose first PR read fails (moved on retry: ${moved})`, { timeout: 5000 }, async t => {
    const { scheduler, store, github, calls, setNow } = await fixture(t);
    const due = scheduler.now(), head = sha('c');
    const first = store.enqueue({ pr: 1, head_sha: head, base_ref: 'main', due, reason: 'opened' }, due);
    const lost = store.update(first.id, { status: 'running', run_id: 'lost', check_run_id: 90 });
    const check = { id: 91, name: 'codex-review', head_sha: head, external_id: 'review:1:replacement',
      app: { id: github.appId }, status: 'queued' };
    const entered = Promise.withResolvers(), release = Promise.withResolvers(), joined = Promise.withResolvers();
    const pr = await github.request();
    let reads = 0;
    scheduler.fetch = async (url, { method }) => {
      calls.push([method, url]);
      return { status: method === 'GET' ? 404 : 202 };
    };
    github.request = async (method, path, body) => {
      if (method === 'GET' && path.endsWith('/pulls/1')) {
        if (++reads === 1) {
          entered.resolve(true);
          await release.promise;
          throw new TypeError('fetch failed');
        }
        return reads > 2 && moved ? { ...pr, head: { ...pr.head, sha: sha('d') } } : pr;
      }
      assert.equal(method, 'PATCH', 'the already accepted replacement check must not be recreated');
      if (path.endsWith('/check-runs/90')) return { id: 90 };
      assert.equal(path, `/repos/${github.repo}/check-runs/${check.id}`);
      return Object.assign(check, body);
    };
    github.paginate = async path => path.includes('/check-runs?') ? [check] : [];
    const publisher = new Publisher({ github, store, now: scheduler.now });
    scheduler.publisher = publisher;
    const queued = publisher.queued.bind(publisher);
    let queuedCalls = 0;
    publisher.queued = (row, guard) => {
      const work = queued(row, guard);
      if (++queuedCalls === 2) joined.resolve(true);
      return work;
    };

    const refill = async () => Promise.all(await scheduler.refill());
    const poll = scheduler.poll(lost);
    let joinedRefill, replacement, outcomes;
    try {
      assert.equal(await Promise.race([entered.promise, poll.then(() => false)]), true);
      replacement = store.active(1);
      // Model a check GitHub accepted without a recorded canonical ID.
      store.update(replacement.id, { check_external_id: check.external_id, check_cleanup_scans: 3, check_cleanup_at: 0 });
      joinedRefill = refill();
      assert.equal(await Promise.race([joined.promise, joinedRefill.then(() => false)]), true);
      assert.equal(reads, 2, 'refill passed its own PR preflight before joining');
    } finally {
      release.resolve();
      outcomes = await Promise.allSettled([poll, joinedRefill]);
    }
    await scheduler.runnerLossDrain;

    const retryAt = due + 60000;
    assert.equal(store.active(1)?.id, replacement.id, 'the joined refill must not terminalize the replacement');
    for (const outcome of outcomes) if (outcome.status === 'rejected') throw outcome.reason;
    assert.equal(store.review(replacement.id).due_at, retryAt);
    assert.equal(store.review(replacement.id).check_run_id, null);
    assert.equal(check.status, 'queued');
    assert.deepEqual(calls, [['GET', 'http://runner:8081/runs/lost']]);
    setNow(retryAt - 1);
    await refill();
    assert.equal(reads, 2, 'no preflight before the retry is due');

    setNow(retryAt);
    await Promise.all([refill(), refill()]);
    const current = store.review(replacement.id);
    assert.equal(current.attempt, 2);
    assert.equal(store.all('SELECT id FROM reviews').length, 2);
    if (moved) {
      assert.equal(current.status, 'cancelled');
      assert.equal(current.reason, 'superseded');
      assert.equal(check.conclusion, 'cancelled');
      assert.deepEqual(calls, [['GET', 'http://runner:8081/runs/lost']]);
    } else {
      assert.equal(current.status, 'running');
      assert.equal(current.check_run_id, check.id);
      assert.equal(check.status, 'in_progress');
      assert.deepEqual(calls, [['GET', 'http://runner:8081/runs/lost'], ['POST', `http://runner:8081/runs/${current.run_id}`]]);
    }
  });
}

test('failed queued creation releases its lease and restart adopts only the exact external identity', async t => {
  const f = await fixture(t);
  const row = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
  let checks = [], posts = 0;
  f.github.paginate = async () => checks;
  f.github.request = async () => { posts++; throw new Error('creation unavailable'); };
  let publisher = new Publisher({ store: f.store, github: f.github });
  await assert.rejects(publisher.queued(row), /creation unavailable/u);
  assert.equal(f.store.review(row.id).check_run_id, null);
  const external = f.store.review(row.id).check_external_id;
  checks = [{ id: 90, head_sha: sha('b'), external_id: external, app: { id: f.github.appId } },
    { id: 91, head_sha: row.head_sha, external_id: String(row.id), app: { id: f.github.appId } },
    { id: 92, head_sha: row.head_sha, external_id: external, app: { id: f.github.appId } }];
  publisher = new Publisher({ store: f.store, github: f.github });
  assert.equal((await publisher.queued(row)).check_run_id, 92);
  assert.equal(posts, 1);
});

test('queued creation retry shares a fresh lease and rejects a different row identity', async t => {
  const f = await fixture(t);
  const row = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
  const publisher = new Publisher({ store: f.store, github: f.github });
  f.github.paginate = async () => [];
  f.github.request = async () => { throw new Error('not accepted'); };
  const failed = publisher.queued(row);
  const joinedFailure = publisher.queued(row);
  const results = await Promise.allSettled([failed, joinedFailure]);
  assert.ok(results.every(result => result.status === 'rejected' && result.reason.message === 'not accepted'));
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  let posts = 0;
  f.github.request = async () => { posts++; entered.resolve(); await release.promise; return { id: 93 }; };
  const retry = publisher.queued(row);
  await entered.promise;
  const otherIdentity = assert.rejects(publisher.queued({ ...row, head_sha: sha('b') }), /publication_cancelled/u);
  const joined = publisher.queued(row);
  release.resolve();
  assert.equal((await retry).check_run_id, 93);
  assert.equal((await joined).check_run_id, 93);
  await otherIdentity;
  assert.equal(posts, 1);
  assert.equal(f.store.review(row.id).check_run_id, 93);
});

for (const attempt of [1, 2]) {
  test(`startup with a missing runner fails the exact check and preserves the retry ceiling (attempt ${attempt})`, async t => {
    const f = await fixture(t);
    const { server } = createRunner({ homeRoot: join(f.root, 'runner-home') });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => server.close(resolve)));
    const row = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened', attempt }, 1);
    f.store.update(row.id, { status: 'running', run_id: '1-cccccccccccc-12345678', check_run_id: 91 });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const writes = [];
    let unavailable = true;
    const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, now: f.scheduler.now,
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      sleep: async () => {},
      fetchImpl: async (url, { method, body }) => {
        const path = new URL(url).pathname;
        if (method === 'GET') return path.endsWith('/pulls/1') ? Response.json(await f.github.request())
          : Response.json({ check_runs: [] });
        const { status, conclusion, output } = JSON.parse(body);
        writes.push([method, path, status, conclusion, output?.summary]);
        if (method === 'POST') return Response.json({ id: 92 }, { status: 201 });
        return unavailable ? new Response('unavailable', { status: 503 }) : Response.json({ id: 91 });
      } });
    github.cachedToken = { token: 'fixture-token', expiresAt: f.scheduler.now() + 3600000 };
    Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store, now: f.scheduler.now }),
      concurrency: 0, fetch, runnerUrl: `http://127.0.0.1:${server.address().port}` });

    await f.scheduler.recover();
    await f.scheduler.runnerLossDrain;
    const exact = ['PATCH', `/repos/${github.repo}/check-runs/91`, 'completed', 'failure', 'runner_lost'];
    assert.deepEqual(writes.filter(([, , status]) => status === 'completed'), [exact]);
    const pending = f.store.review(row.id);
    assert.deepEqual([pending.reason, pending.due_at], ['runner_lost_terminal_pending', f.scheduler.now() + 60000]);
    const retry = f.store.active(1);
    if (attempt === 1) {
      assert.deepEqual([retry.attempt, retry.head_sha, retry.reason], [2, row.head_sha, 'runner_lost']);
      assert.equal(retry.check_run_id, 92);
    } else assert.equal(retry, undefined);

    unavailable = false;
    f.setNow(pending.due_at - 1);
    await f.scheduler.recover();
    await f.scheduler.runnerLossDrain;
    assert.deepEqual(writes.filter(([, , status]) => status === 'completed'), [exact]);
    f.setNow(pending.due_at);
    await f.scheduler.recover();
    await f.scheduler.runnerLossDrain;
    assert.deepEqual(writes.filter(([, , status]) => status === 'completed'), [exact, exact]);
    assert.deepEqual(writes.filter(([method]) => method === 'POST').map(([method, path, status]) => [method, path, status]),
      attempt === 1 ? [['POST', `/repos/${github.repo}/check-runs`, 'queued']] : []);
    assert.deepEqual([f.store.review(row.id).reason, f.store.review(row.id).conclusion], ['runner_lost', 'failure']);
    assert.equal(f.store.active(1)?.id, retry?.id);
    assert.equal(f.store.all('SELECT id FROM reviews WHERE pr=1').length, attempt === 1 ? 2 : 1);
  });
}

for (const outcome of ['accepted POST with a lost reply', 'rejected POST', 'uncertain legacy POST']) {
  test(`startup replacement check recovery across restart: ${outcome}`, async t => {
    const accepted = outcome.startsWith('accepted'), legacy = outcome.startsWith('uncertain');
    const f = await fixture(t, { mergeLaneEnabled: false });
    const first = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
    f.store.update(first.id, { status: 'running', run_id: '1-cccccccccccc-12345678', check_run_id: 91 });
    const pr = { ...await f.github.request(), number: 1, user: { id: 501, login: 'author' } };
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    let check, nativeRequestId, visible = false, listingUnavailable = false, posts = 0, starts = 0;
    const patches = [];
    const makeScheduler = store => {
      const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo, now: f.scheduler.now,
        privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), timeoutMs: 20, sleep: async () => {},
        fetchImpl: async (url, { method, body, signal }) => {
          const { pathname, searchParams } = new URL(url);
          if (method === 'GET') {
            if (pathname.endsWith('/pulls/1')) return Response.json(pr);
            if (pathname.endsWith('/pulls')) return Response.json([pr]);
            if (pathname.endsWith('/check-runs')) {
              if (listingUnavailable) return new Response('unavailable', { status: 503 });
              return Response.json({ check_runs: visible && searchParams.get('filter') === 'all'
                ? [{ ...check, id: 90, name: 'other-check' }, check] : [] });
            }
          } else if (method === 'POST' && pathname.endsWith('/check-runs')) {
            posts++;
            if (!accepted && !legacy && posts === 1) return new Response('rate limit', { status: 429, headers: { 'Retry-After': '60' } });
            check = { id: 91 + posts, ...JSON.parse(body), app: { id: f.github.appId } };
            if (accepted && posts === 1) await delay(60000, undefined, { signal });
            return Response.json(check, { status: 201 });
          } else if (method === 'PATCH') {
            patches.push([Number(pathname.split('/').at(-1)), JSON.parse(body).status]);
            return Response.json({});
          }
          throw new Error(`unexpected fixture request ${method} ${url}`);
        } });
      github.cachedToken = { token: 'fixture-token', expiresAt: f.scheduler.now() + 3600000 };
      return new Scheduler({ store, github, now: f.scheduler.now, mergeLaneEnabled: false,
        publisher: new Publisher({ github, store, now: f.scheduler.now }), mirror: f.scheduler.mirror,
        workRoot: join(f.root, 'work'), sessionsRoot: join(f.root, 'sessions'),
        fetchImpl: async (_url, { method }) => {
          if (method === 'POST') starts++;
          return new Response(null, { status: method === 'DELETE' ? 404 : 202 });
        } });
    };
    if (legacy) {
      // State written by the old publisher before an ambiguous or rejected POST.
      const external_id = 'review:1:legacy';
      f.store.update(first.id, { status: 'failed', reason: 'runner_lost', conclusion: 'failure' });
      nativeRequestId = f.store.recordRerequest('spent-native-request', first.head_sha, f.scheduler.now()).id;
      f.store.bindRerequest(nativeRequestId, 1, { verified: true });
      const row = f.store.enqueue({ pr: 1, head_sha: first.head_sha, base_ref: 'main', due: 0,
        reason: 'runner_lost', attempt: 2, allowDraft: true }, f.scheduler.now());
      f.store.update(row.id, { check_external_id: external_id, check_cleanup_scans: 3, check_cleanup_at: 0 });
      check = { id: 98, name: 'codex-review', head_sha: row.head_sha, external_id,
        app: { id: f.github.appId }, status: 'queued' };
    }
    const initial = makeScheduler(f.store);
    await initial.recover();
    await initial.runnerLossDrain;
    const replacement = f.store.active(1);
    assert.equal(replacement.attempt, 2);
    assert.equal(replacement.check_run_id, null);
    assert.equal(posts, legacy ? 0 : 1);

    const reopened = new Store(join(f.root, 'state.sqlite'));
    t.after(() => reopened.close());
    const restarted = makeScheduler(reopened);
    f.setNow(f.scheduler.now() + 60000);
    await restarted.recover();
    if (legacy) {
      assert.equal(reopened.active(1).id, replacement.id);
      f.setNow(1300000);
      listingUnavailable = true;
      await restarted.executionPump();
      assert.equal(reopened.active(1).id, replacement.id, 'an unavailable lookup cannot establish a miss');
      listingUnavailable = false;
      f.setNow(1360000);
      await restarted.executionPump();
      const failed = reopened.review(replacement.id);
      assert.deepEqual([failed.status, failed.reason, failed.conclusion], ['failed', 'queued_check_unconfirmed', 'failure']);
      // Also exercise a replay whose origin was verified after the expiry commit.
      const replay = reopened.recordRerequest('late-native-replay', replacement.head_sha, f.scheduler.now());
      const boundReplay = reopened.bindRerequest(replay.id, 1, { verified: true });
      assert.equal(await restarted.queueRerequest(boundReplay), false, 'native replay cannot renew exhausted same-head work');
      assert.equal(await restarted.enqueue({ pr: 1, head_sha: replacement.head_sha, base_ref: 'main',
        due: f.scheduler.now(), reason: 'synchronize' }), null, 'delayed synchronize cannot renew exhausted same-head work');
      assert.equal(reopened.get('SELECT moot_at FROM rerequests WHERE id=?', nativeRequestId).moot_at, failed.finished_at);
      assert.equal(reopened.get('SELECT moot_at FROM rerequests WHERE id=?', replay.id).moot_at, failed.finished_at);
      await restarted.reconcileReview(pr);
      assert.equal(reopened.active(1), undefined);
      assert.equal(posts, 0, 'expiry must not create a sibling');
      assert.equal(starts, 0);
      visible = true;
      await restarted.reconcileOrphanedChecks();
      assert.deepEqual(patches, [[98, 'completed']], 'late orphan cleanup still owns the missed check');
      await restarted.commentRereview({ pr: 1, commenter: pr.user, due: f.scheduler.now() });
      assert.notEqual(reopened.active(1)?.id, replacement.id);
      assert.equal(reopened.active(1)?.reason, 'comment_rereview');
      assert.equal(posts, 1, 'a new authorized review can create its own check');
      assert.notEqual(check.external_id, failed.check_external_id);
      pr.head.sha = sha('e');
      const newHead = await restarted.enqueue({ pr: 1, head_sha: pr.head.sha, base_ref: 'main',
        due: f.scheduler.now(), reason: 'synchronize' });
      assert.equal(newHead.head_sha, pr.head.sha, 'the exhaustion fence does not hold a new head');
      assert.equal(posts, 2);
      return;
    }
    if (accepted) {
      assert.equal(posts, 1, 'a successful but empty lookup must not create another check');
      assert.equal(starts, 0);
      assert.equal(reopened.active(1).id, replacement.id);
      assert.equal(reopened.active(1).status, 'queued');
      visible = true;
      await restarted.executionPump();
      assert.equal(starts, 0, 'a miss defers lookup until the next deadline');
      f.setNow(reopened.active(1).due_at);
      await restarted.executionPump();
    }
    const checkId = accepted ? 92 : 93;
    assert.equal(posts, accepted ? 1 : 2);
    assert.equal(starts, 1);
    assert.equal(reopened.active(1).id, replacement.id);
    assert.equal(reopened.active(1).check_run_id, checkId);
    assert.equal(reopened.all('SELECT id FROM reviews WHERE pr=1').length, 2);
    assert.deepEqual(patches, [[91, 'completed'], [checkId, 'in_progress']]);
  });
}

for (const boundary of ['terminal', 'disarm']) {
  test(`restart replacement admission respects mode off during ${boundary}`, async t => {
    const f = await fixture(t);
    const row = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
    f.store.update(row.id, { status: 'failed', reason: 'restart_terminal_pending', conclusion: 'neutral', check_run_id: 91 });
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const terminal = f.scheduler.publisher.terminal;
    f.scheduler.publisher.terminal = async (...args) => {
      if (boundary === 'terminal') { entered.resolve(); await release.promise; }
      return terminal(...args);
    };
    f.scheduler.approval = { disable: async () => {
      if (boundary === 'disarm') { entered.resolve(); await release.promise; }
    } };
    const recovery = f.scheduler.resumeRestartTerminals();
    await entered.promise;
    f.scheduler.mode = 'off';
    release.resolve();
    await recovery;
    assert.equal(f.store.review(row.id).reason, 'restart', 'the real terminal obligation may settle');
    assert.equal(f.store.review(row.id).check_run_id, 91);
    assert.equal(f.store.active(1), undefined, 'off mode must not admit a replacement');
    assert.equal(f.store.all('SELECT id FROM reviews WHERE pr=1').length, 1);
    assert.deepEqual(f.calls, [['check', row.id, 'failure', 'restart']]);
  });
}

test('terminal HTTP 5xx without shared backoff fences automatic same-head admission and preserves retry ceiling', async t => {
  const f = await queuedReviews(t, [{ pr: 1, created: 1 }]);
  const row = f.store.active(1);
  f.store.update(row.id, { status: 'running', check_run_id: 91 });
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  let unavailable = true, patches = 0;
  const github = new GitHubApp({ appId: f.github.appId, repo: f.github.repo,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), now: f.scheduler.now,
    sleep: async () => {},
    fetchImpl: async (url, options) => {
      if (url.endsWith('/installation')) return Response.json({ id: 1 });
      if (url.endsWith('/access_tokens')) return Response.json({ token: 'fixture-token', expires_at: new Date(4600000).toISOString() });
      if (options.method === 'PATCH') {
        patches++;
        return unavailable ? new Response('unavailable', { status: 503 }) : Response.json({ id: 91 });
      }
      throw new Error(`unexpected fixture request ${options.method} ${url}`);
    } });
  Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store, now: f.scheduler.now }) });
  f.scheduler.concurrency = 0;
  f.scheduler.reconcileCounts = { failed: 0, skipped: 0 };
  await f.scheduler.recover();
  assert.equal(github.retryAt, 0, 'ordinary 503 establishes no shared rate window');
  assert.equal(patches, 3, 'real GitHubApp exhausts the bounded PATCH retry');
  assert.equal(f.store.review(row.id).reason, 'restart_terminal_pending');
  await f.scheduler.reconcileReview(f.prs.get(1));
  for (const reason of ['reconcile', 'upgrade_rereview', 'reuse_verdict', 'synchronize', 'ambiguous_rereview']) {
    assert.equal(await f.scheduler.enqueue({ pr: 1, head_sha: row.head_sha, base_ref: 'main', due: 0, reason }), null);
  }
  assert.equal(f.store.all('SELECT id FROM reviews').length, 1, 'automatic work cannot reset attempt to one');
  assert.equal(f.store.active(1), undefined);
  unavailable = false;
  await f.scheduler.tickNow();
  const retry = f.store.active(1);
  assert.equal(retry.attempt, 2);
  assert.equal(retry.reason, 'restart');
  f.store.update(retry.id, { status: 'running', check_run_id: 92 });
  unavailable = true;
  await f.scheduler.recover();
  await f.scheduler.reconcileReview(f.prs.get(1));
  assert.equal(f.store.review(retry.id).reason, 'restart_terminal_pending');
  assert.equal(f.store.active(1), undefined);
  unavailable = false;
  await f.scheduler.tickNow();
  await f.scheduler.reconcileReview(f.prs.get(1));
  assert.equal(f.store.review(retry.id).reason, 'restart');
  assert.equal(f.store.active(1), undefined, 'terminal attempt two cannot become a fresh automatic attempt one');
  assert.equal(f.store.all('SELECT id FROM reviews').length, 2);
});

test('pending restart fences only its unsuperseded exact head, not authorized fresh comment work', async t => {
  const f = await fixture(t);
  const row = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
  f.store.update(row.id, { status: 'failed', reason: 'restart_terminal_pending' });
  assert.equal(f.scheduler.pendingRestart(1, sha('b')), undefined);
  const fresh = await f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main',
    due: 1060000, reason: 'comment_rereview' });
  assert.equal(fresh.attempt, 1);
  assert.equal(fresh.due_at, 1060000);
  assert.equal(f.scheduler.pendingRestart(1, sha('c')), undefined, 'newer explicit work supersedes the old retry obligation');
  await f.scheduler.resumeRestartTerminals();
  assert.equal(f.store.active(1).id, fresh.id);
  assert.equal(f.store.active(1).due_at, 1060000);
});

test('pending restart permits automatic reconciliation of a genuinely newer head', async t => {
  const f = await queuedReviews(t, [{ pr: 1, created: 1 }]);
  const old = f.store.active(1);
  f.store.update(old.id, { status: 'failed', reason: 'restart_terminal_pending' });
  f.prs.get(1).head.sha = sha('b');
  await f.scheduler.reconcileReview(f.prs.get(1));
  const fresh = f.store.active(1);
  assert.equal(fresh.head_sha, sha('b'));
  assert.equal(fresh.attempt, 1);
  await f.scheduler.resumeRestartTerminals();
  assert.equal(f.store.active(1).id, fresh.id);
  assert.equal(f.store.all('SELECT id FROM reviews WHERE pr=1').length, 2);
});

for (const missingIdentity of [false, true]) {
  test(`cancelled canonical survives shared GitHubApp backoff and off-mode restart; missing ID=${missingIdentity}`, async t => {
    const f = await fixture(t);
    const row = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
    const evidence = { publication_id: row.id, postedReviewId: 72, result: { pass: true }, findings: [] };
    const external = 'review:1:cancelled-canonical-receipt';
    f.store.update(row.id, { status: 'running', run_id: '1-cccccccccccc-12345678', check_external_id: external,
      check_run_id: missingIdentity ? null : 91, result_json: JSON.stringify(evidence) });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const checks = [
      { id: 90, head_sha: sha('b'), external_id: external, app: { id: f.github.appId }, status: 'queued' },
      { id: 91, head_sha: row.head_sha, external_id: external, app: { id: f.github.appId }, status: 'in_progress' },
      { id: 92, head_sha: row.head_sha, external_id: String(row.id + 1), app: { id: f.github.appId }, status: 'queued' },
    ];
    const patches = [];
    const requests = [];
    const createGithub = () => new GitHubApp({ appId: f.github.appId, repo: f.github.repo,
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), now: f.scheduler.now,
      sleep: async () => { throw new Error('unexpected sleep'); },
      fetchImpl: async (url, options) => {
        requests.push([options.method, url]);
        if (url.endsWith('/installation')) return Response.json({ id: 1 });
        if (url.endsWith('/access_tokens')) return Response.json({ token: 'fixture-token', expires_at: new Date(4600000).toISOString() });
        if (url.includes('/pulls?')) return new Response('rate limit', { status: 429, headers: { 'retry-after': '2' } });
        if (url.includes('/commits/')) return Response.json({ check_runs: checks });
        assert.equal(options.method, 'PATCH', 'terminal recovery must never create a check or review');
        const id = Number(url.split('/').at(-1)), body = JSON.parse(options.body);
        patches.push({ id, body });
        Object.assign(checks.find(check => check.id === id), body);
        return Response.json({ id });
      } });
    const github = createGithub();
    Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store, now: f.scheduler.now }) });
    await assert.rejects(github.paginate(`/repos/${github.repo}/pulls?state=open`), error => error.code === 'github_rate_limited');
    await f.scheduler.handle({ type: 'cancel', pr: 1, reason: 'closed' });
    await f.scheduler.handle({ type: 'cancel', pr: 1, reason: 'superseded' });
    assert.equal(f.store.review(row.id).status, 'cancelled');
    assert.equal(f.store.review(row.id).reason, 'closed');
    assert.equal(checks[1].status, 'in_progress', 'the real shared window prevents the immediate terminal PATCH');
    assert.equal(f.calls.filter(([method]) => method === 'DELETE').length, 1);
    const newer = f.store.enqueue({ pr: 1, head_sha: sha('b'), base_ref: 'main', due: 1100000, reason: 'synchronize' }, 1001000);
    f.store.update(newer.id, { check_run_id: 90 });
    const reopened = new Store(join(f.root, 'state.sqlite'));
    t.after(() => reopened.close());
    const freshGithub = createGithub();
    assert.equal(freshGithub.retryAt, 0, 'a real restart loses the original client window');
    const beforeRecovery = requests.length;
    const restarted = new Scheduler({ store: reopened, github: freshGithub, mode: 'off', now: f.scheduler.now,
      publisher: new Publisher({ github: freshGithub, store: reopened, now: f.scheduler.now }),
      fetchImpl: async () => { throw new Error('cancelled recovery must not contact runner'); } });
    await restarted.recover();
    f.setNow(1001999);
    await restarted.tickNow();
    assert.equal(requests.length, beforeRecovery, 'the persisted deadline suppresses every request without a fresh 429');
    assert.equal(patches.length, 0);
    f.setNow(1002000);
    await restarted.tickNow();
    await restarted.tickNow();
    assert.deepEqual(patches.map(({ id, body }) => [id, body.conclusion, body.output.summary]), [[91, 'cancelled', 'closed']]);
    assert.equal(checks[1].status, 'completed');
    assert.equal(checks[0].status, 'queued');
    assert.equal(checks[2].status, 'queued');
    assert.equal(reopened.active(1).id, newer.id);
    assert.equal(reopened.active(1).due_at, 1100000);
    assert.equal(reopened.review(row.id).check_run_id, 91);
    assert.deepEqual(JSON.parse(reopened.review(row.id).result_json), evidence, 'terminal journal must preserve publication evidence');
    assert.equal(reopened.all('SELECT id FROM reviews').length, 2);
  });
}

for (const endpoint of ['installation', 'access_tokens', 'check-runs/91']) {
  test(`cancellation does not isolate a 422 from ${endpoint} on the strict path`, async t => {
    const { store, scheduler } = await fixture(t, { mode: 'off' });
    const row = store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
    store.update(row.id, { check_run_id: 91 });
    const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const requests = [];
    const github = new GitHubApp({ appId: 1001, repo: 'example-org/example-project', now: scheduler.now,
      privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }),
      fetchImpl: async (url, { method }) => {
        requests.push(method);
        if (url.endsWith(`/${endpoint}`)) return Response.json({ message: 'validation failed' }, { status: 422 });
        if (url.endsWith('/installation')) return Response.json({ id: 1 });
        if (url.endsWith('/access_tokens')) return Response.json({ token: 'fixture-token', expires_at: new Date(4600000).toISOString() });
        assert.fail(`unexpected ${method} ${url}`);
      } });
    Object.assign(scheduler, { github, publisher: new Publisher({ github, store, now: scheduler.now }) });
    if (endpoint === 'check-runs/91') {
      await assert.rejects(scheduler.cancel(1, 'closed'), { message: /PATCH.*HTTP 422/u });
      await assert.rejects(scheduler.resumeCancellationTerminals(1), { message: /PATCH.*HTTP 422/u });
      assert.deepEqual(requests, ['GET', 'POST', 'PATCH', 'PATCH']);
    } else {
      store.update(row.id, { status: 'cancelled', reason: 'closed',
        result_json: JSON.stringify({ cancellation_terminal_pending: { retry_at: 0 } }) });
      await assert.rejects(scheduler.recover(), { message: new RegExp(`${endpoint} HTTP 422$`, 'u') });
      assert.deepEqual(requests, endpoint === 'installation' ? ['GET'] : ['GET', 'POST']);
    }
    assert.deepEqual(JSON.parse(store.review(row.id).result_json), { cancellation_terminal_pending: { retry_at: 0 } });
  });
}

for (const failureKind of ['timeout', '503', 'unrelated', 'store']) {
  test(`cancellation terminal defers only recognized external failures: ${failureKind}`, async t => {
    const f = await fixture(t);
    const row = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
    f.store.update(row.id, { status: 'running', check_run_id: 91 });
    let attempts = 0, failing = true;
    const failure = failureKind === 'timeout' ? new Error('github_timeout')
      : failureKind === 'unrelated' ? new Error('permission denied')
        : Object.assign(new Error('unavailable'), { github: { status: 503 } });
    f.scheduler.publisher.terminal = async () => { attempts++; if (failing && failureKind !== 'store') throw failure; };
    const update = f.store.update.bind(f.store);
    if (failureKind === 'store') f.store.update = (id, values) => {
      if (values.result_json === null) throw failure;
      return update(id, values);
    };
    if (['unrelated', 'store'].includes(failureKind)) {
      await assert.rejects(f.scheduler.cancel(1, 'draft'), error => error === failure);
    } else {
      await f.scheduler.cancel(1, 'draft');
      await f.scheduler.resumeCancellationTerminals();
      assert.equal(attempts, 1, 'timeout/5xx retry is bounded to one attempt per minute');
      f.setNow(1060000);
    }
    assert.equal(f.store.review(row.id).status, 'cancelled');
    assert.equal(f.store.review(row.id).reason, 'draft');
    assert.ok(JSON.parse(f.store.review(row.id).result_json).cancellation_terminal_pending);
    failing = false; f.store.update = update;
    await f.scheduler.resumeCancellationTerminals();
    assert.equal(f.store.review(row.id).result_json, null);
    assert.equal(f.store.active(1), undefined);
    assert.equal(f.store.all('SELECT id FROM reviews').length, 1);
  });
}

test('accepted queued POST under shared backoff is adopted after cancellation restart without creating again', async t => {
  const f = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const checks = [], patches = [];
  let posts = 0;
  const createGithub = () => new GitHubApp({ appId: f.github.appId, repo: f.github.repo,
    privateKey: privateKey.export({ type: 'pkcs8', format: 'pem' }), now: f.scheduler.now,
    sleep: async () => { throw new Error('unexpected sleep'); },
    fetchImpl: async (url, options) => {
      if (url.endsWith('/installation')) return Response.json({ id: 1 });
      if (url.endsWith('/access_tokens')) return Response.json({ token: 'fixture-token', expires_at: new Date(4600000).toISOString() });
      if (url.endsWith('/pulls/1')) return Response.json({ state: 'open', draft: false, base: { ref: 'main' },
        head: { sha: sha('c'), repo: { full_name: f.github.repo } } });
      if (url.includes('/pulls?')) return new Response('limited', { status: 429, headers: { 'retry-after': '2' } });
      if (url.includes('/commits/')) return Response.json({ check_runs: checks });
      if (options.method === 'POST') {
        posts++;
        const body = JSON.parse(options.body);
        checks.push({ ...body, id: 91, app: { id: f.github.appId } });
        entered.resolve(); await release.promise;
        return Response.json(checks[0]);
      }
      assert.equal(options.method, 'PATCH');
      patches.push(JSON.parse(options.body));
      Object.assign(checks[0], patches.at(-1));
      return Response.json({ id: 91 });
    } });
  const github = createGithub();
  Object.assign(f.scheduler, { github, publisher: new Publisher({ github, store: f.store, now: f.scheduler.now }) });
  const enqueue = f.scheduler.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' });
  const enqueueDeferred = assert.rejects(enqueue, error => error.code === 'github_rate_limited');
  await entered.promise;
  const row = f.store.active(1);
  const cancelled = f.scheduler.handle({ type: 'cancel', pr: 1, reason: 'closed' });
  await assert.rejects(github.paginate(`/repos/${github.repo}/pulls?state=open`), error => error.code === 'github_rate_limited');
  release.resolve();
  // A queued POST may have been accepted although its guarded response and
  // immediate read-only adoption are blocked by the shared window.
  await Promise.all([enqueueDeferred, cancelled]);
  assert.equal(f.store.review(row.id).status, 'cancelled');
  assert.equal(checks[0].status, 'queued');
  assert.equal(patches.length, 0);
  const reopened = new Store(join(f.root, 'state.sqlite'));
  t.after(() => reopened.close());
  const freshGithub = createGithub();
  assert.equal(freshGithub.retryAt, 0);
  const restarted = new Scheduler({ store: reopened, github: freshGithub, mode: 'off', now: f.scheduler.now,
    publisher: new Publisher({ github: freshGithub, store: reopened, now: f.scheduler.now }),
    fetchImpl: async () => { throw new Error('no reviewer may start'); } });
  await restarted.recover();
  assert.equal(patches.length, 0, 'fresh-client recovery must honor the persisted shared deadline');
  f.setNow(1002000);
  await restarted.tickNow();
  await restarted.tickNow();
  assert.equal(posts, 1);
  assert.equal(reopened.review(row.id).check_run_id, 91);
  assert.equal(reopened.review(row.id).reason, 'closed');
  assert.equal(reopened.review(row.id).result_json, null);
  assert.equal(checks[0].status, 'completed');
  assert.deepEqual(patches.map(body => [body.conclusion, body.output.summary]), [['cancelled', 'closed']]);
  assert.equal(reopened.all('SELECT id FROM reviews').length, 1);
});

async function pendingCommandFixture(t) {
  const f = await queuedReviews(t, [1, 3].map(pr => ({ pr, created: pr })), 2);
  f.prs.set(2, { ...structuredClone(f.prs.get(3)), number: 2, user: { id: 42, login: 'author' } });
  const previous = f.store.enqueue({ pr: 2, head_sha: sha('b'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
  f.store.update(previous.id, { status: 'completed', conclusion: 'success', result_json: '{}', started_at: 1, finished_at: 2 });
  const queued = f.store.enqueue({ pr: 2, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'synchronize' }, 2);
  const outcomes = [];
  f.scheduler.log = entry => { if (entry.event === 'comment_rereview') outcomes.push(entry.outcome); };
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  f.scheduler.verdict.evaluate = async () => { entered.resolve(); await release.promise; return { decision: 'approve' }; };
  f.scheduler.publisher.completed = async () => 'success';
  const publishing = f.store.update(f.store.active(1).id, { status: 'running', check_run_id: 91 });
  const report = { result: { pass: true }, findings: [], priorFindingIds: [], diff: '' };
  f.store.publicationIntent(publishing, report);
  const publication = f.scheduler.serialize(() => f.scheduler.publishNow(f.store.review(publishing.id), report));
  await entered.promise;
  const receive = ({ id = 'pending-command', author = true, pr = 2, createdAt = f.scheduler.now() } = {}) => {
    f.store.receiveDelivery(id, 'issue_comment', minimalPayload({
      action: 'created', repository: { full_name: f.github.repo }, issue: { number: pr, pull_request: true },
      comment: { id: 901, created_at: new Date(createdAt).toISOString(),
        body: '/rereview', user: { id: author ? 42 : 99, login: author ? 'author' : 'other', type: 'User' } },
    }), f.scheduler.now());
    return id;
  };
  return { ...f, queued, previous, outcomes, receive, publication, releasePublication: release.resolve };
}

for (const [boundary, decideFirst] of [
  ...['queued', 'pr_read', 'queued_check', 'start_status', 'carry', 'carry_ci', 'prepare'].map(boundary => [boundary, false]),
  ...['start_status', 'carry', 'carry_ci', 'prepare'].map(boundary => [boundary, true]),
]) {
  test(`durable command holds the same review at ${boundary}, delivery decides before preparation=${decideFirst}`, async t => {
    const f = await pendingCommandFixture(t);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    t.after(() => release.resolve());
    let held = false;
    const hold = async pr => {
      if (pr === 2 && !held) { held = true; entered.resolve(); await release.promise; }
    };
    if (boundary === 'pr_read') {
      const request = f.github.request;
      f.github.request = async (...args) => {
        if (args[1].endsWith('/pulls/2')) await hold(2);
        return request(...args);
      };
    }
    if (boundary === 'queued_check') {
      const queued = f.scheduler.publisher.queued;
      f.scheduler.publisher.queued = async (row, guard) => { await hold(row.pr); await guard(); return queued(row, guard); };
    }
    if (boundary === 'start_status') {
      f.scheduler.publisher.started = async (row, guard) => { await hold(row.pr); await guard(); };
    }
    const carries = [];
    f.scheduler.mirror.carry = async row => {
      carries.push(row.pr);
      if (boundary === 'carry') await hold(row.pr);
      return ['carry', 'carry_ci'].includes(boundary)
        ? { base_sha: sha('d'), result: { pass: true }, findings: [], priorFindingIds: [], diff: '' } : null;
    };
    if (boundary === 'carry_ci') f.scheduler.attachCi = async row => { await hold(row.pr); };
    if (boundary === 'prepare') {
      const prepare = f.scheduler.mirror.prepare;
      f.scheduler.mirror.prepare = async (...args) => { await hold(args[0].pr); return prepare(...args); };
    }
    const posts = [];
    f.scheduler.fetch = async (url, { method }) => {
      if (method === 'POST') posts.push(f.store.review(Number(url.split('/').at(-1).split('-')[0])).pr);
      return { ok: true, status: method === 'POST' ? 202 : 200 };
    };
    let delivery, starts;
    if (boundary === 'queued') delivery = f.scheduler.processDelivery(f.receive());
    starts = Promise.all(await f.scheduler.refill());
    if (boundary !== 'queued') {
      await entered.promise;
      delivery = f.scheduler.processDelivery(f.receive());
      if (decideFirst) {
        f.releasePublication();
        await Promise.all([f.publication, delivery]);
        const absorbedBeforePreparation = f.store.review(f.queued.id);
        assert.equal(absorbedBeforePreparation.status, 'queued', 'delivery must revoke exact provisional execution without awaiting it');
        assert.equal(absorbedBeforePreparation.run_id, null);
        assert.equal(absorbedBeforePreparation.reason, 'comment_rereview');
        assert.equal(absorbedBeforePreparation.due_at, 1000000);
      }
      release.resolve();
    }
    await starts;
    const heldRow = f.store.review(f.queued.id);
    assert.equal(heldRow.status, 'queued', 'an unstarted preparation must not strand a running/no-runner row');
    assert.equal(heldRow.run_id, null);
    assert.equal(heldRow.started_at, null);
    assert.equal(heldRow.reason, decideFirst ? 'comment_rereview' : 'synchronize', 'authorization owns carry policy, not the pending fence');
    assert.equal(heldRow.due_at, decideFirst ? 1000000 : 0);
    assert.deepEqual(posts, [3], 'a pending command fences only its PR while publication blocks serialized delivery');
    assert.equal(f.store.get("SELECT state FROM deliveries WHERE id='pending-command'").state, decideFirst ? 'processed' : 'received');
    const carryAttempts = carries.length;
    f.releasePublication();
    await Promise.all([f.publication, delivery]);
    const absorbed = f.store.review(f.queued.id);
    assert.equal(f.store.active(2).id, f.queued.id);
    assert.equal(absorbed.reason, 'comment_rereview');
    assert.equal(absorbed.due_at, 1000000);
    assert.deepEqual(f.outcomes, ['absorbed']);
    assert.equal(f.store.all('SELECT id FROM reviews WHERE pr=2').length, 2, 'no replacement review or comment budget is consumed');
    f.setNow(1060000);
    await Promise.all(await f.scheduler.refill());
    assert.deepEqual(posts, [3, 2]);
    assert.equal(carries.length, carryAttempts, 'the absorbed command disables carry before the eventual start');
  });
}

test('an undecided unauthorized command holds only until serialized authorization rejects it', async t => {
  const f = await pendingCommandFixture(t);
  const delivery = f.scheduler.processDelivery(f.receive({ author: false }));
  await Promise.all(await f.scheduler.refill());
  assert.equal(f.store.review(f.queued.id).status, 'queued');
  assert.equal(f.store.active(3).status, 'running');
  f.releasePublication();
  await Promise.all([f.publication, delivery]);
  assert.deepEqual(f.outcomes, ['unauthorized']);
  assert.equal(f.store.review(f.queued.id).reason, 'synchronize');
  await Promise.all(await f.scheduler.refill());
  assert.equal(f.store.review(f.queued.id).status, 'running', 'a rejected command cannot leave a permanent false hold');
});

test('a received command fences queued execution across restart before delivery processing', async t => {
  const f = await pendingCommandFixture(t);
  f.receive();
  f.releasePublication();
  await f.publication;
  const reopened = new Store(join(f.root, 'state.sqlite'));
  t.after(() => reopened.close());
  const posts = [];
  const restarted = new Scheduler({ store: reopened, github: f.github, now: f.scheduler.now, concurrency: 2,
    publisher: { ...f.scheduler.publisher, queued: async row => reopened.update(row.id, { check_run_id: row.id + 10 }) },
    mirror: f.scheduler.mirror, verdict: f.scheduler.verdict,
    fetchImpl: async (url, { method }) => {
      if (method === 'POST') posts.push(reopened.review(Number(url.split('/').at(-1).split('-')[0])).pr);
      return { ok: true, status: method === 'POST' ? 202 : 200 };
    } });
  await restarted.recover();
  assert.deepEqual(posts, [3], 'startup refill must honor the durable command without any in-memory processDelivery marker');
  assert.equal(reopened.review(f.queued.id).status, 'queued');
  assert.equal(reopened.get("SELECT state FROM deliveries WHERE id='pending-command'").state, 'received');
  await restarted.processDelivery('pending-command');
  assert.equal(reopened.active(2).id, f.queued.id);
  assert.equal(reopened.review(f.queued.id).reason, 'comment_rereview');
  assert.equal(reopened.review(f.queued.id).due_at, 1000000);
});

for (const control of ['unrelated', 'covered', 'runner_post']) {
  test(`pending command cannot roll back ${control} execution`, async t => {
    const f = await pendingCommandFixture(t);
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    t.after(() => release.resolve());
    if (control === 'covered') f.store.update(f.queued.id, { reason: 'opened' });
    if (control !== 'runner_post') {
      const prepare = f.scheduler.mirror.prepare;
      f.scheduler.mirror.prepare = async (...args) => { entered.resolve(); await release.promise; return prepare(...args); };
    }
    let posts = 0;
    f.scheduler.fetch = async (_url, { method }) => {
      if (method === 'POST') {
        posts++;
        if (control === 'runner_post') { entered.resolve(); await release.promise; }
      }
      return { ok: true, status: method === 'POST' ? 202 : 200 };
    };
    const starting = f.scheduler.start(f.store.review(f.queued.id));
    await entered.promise;
    const delivery = f.scheduler.processDelivery(f.receive({
      pr: control === 'unrelated' ? 3 : 2,
      createdAt: control === 'covered' ? 900000 : f.scheduler.now(),
    }));
    release.resolve();
    await starting;
    assert.equal(posts, 1);
    const running = f.store.review(f.queued.id);
    assert.equal(running.status, 'running');
    assert.ok(running.run_id);
    assert.equal(running.started_at, 1000000);
    f.releasePublication();
    await Promise.all([f.publication, delivery]);
    if (control === 'runner_post') {
      assert.equal(f.store.review(f.queued.id).status, 'cancelled', 'a genuinely launched review uses normal cancellation, never provisional rollback');
      assert.notEqual(f.store.active(2).id, f.queued.id);
    } else {
      assert.equal(f.store.active(2).id, f.queued.id);
      assert.equal(f.store.active(2).status, 'running');
      assert.deepEqual(f.outcomes, [control === 'covered' ? 'covered' : 'unauthorized']);
    }
  });
}

for (const boundary of ['execution', 'start']) {
  test(`deferred ${boundary} cancellation cannot cancel a reconciled newer-head review`, async (t) => {
    const f = await fixture(t);
    const old = f.store.enqueue({ pr: 1, head_sha: sha('c'), base_ref: 'main', due: 0, reason: 'opened' }, 1);
    f.store.update(old.id, { status: boundary === 'execution' ? 'publishing' : 'queued', check_run_id: 11 });
    const current = { number: 1, state: 'open', draft: false, user: builder, labels: [],
      head: { sha: sha('e'), repo: { full_name: f.github.repo } }, base: { ref: 'main', sha: sha('d') } };
    f.github.request = async () => current;
    f.github.paginate = async (path) => path === `/repos/${f.github.repo}/pulls?state=open` ? [current] : [];
    const paused = Promise.withResolvers(), release = Promise.withResolvers();
    f.scheduler.shepherdBefore = async () => { paused.resolve(); await release.promise; return null; };
    const reconciling = f.scheduler.serialize(() => f.scheduler.reconcile());
    await paused.promise;
    let staleStart;
    try {
      if (boundary === 'execution') assert.equal(await f.scheduler.executionFence(f.store.review(old.id)), false);
      else {
        staleStart = f.scheduler.start(f.store.review(old.id));
        // Drain the PR-read continuation so its cancellation queues behind the sweep.
        await new Promise(resolve => setImmediate(resolve));
      }
    } finally { release.resolve(); }
    await reconciling;
    await staleStart;
    await f.scheduler.operations;
    const replacement = f.store.active(1);
    assert.equal(f.store.review(old.id).status, 'cancelled');
    assert.equal(f.store.review(old.id).reason, 'superseded');
    assert.notEqual(replacement?.id, old.id);
    assert.equal(replacement.head_sha, current.head.sha);
    assert.equal(replacement.status, 'queued');
    assert.equal(replacement.check_run_id, replacement.id + 10);
    assert.deepEqual(f.calls.filter(call => call[0] === 'check'), [['check', old.id, 'cancelled', 'superseded']]);
    await Promise.all(await f.scheduler.refill());
    assert.equal(f.store.review(replacement.id).status, 'running');
    assert.equal(f.store.review(replacement.id).head_sha, current.head.sha);
    assert.equal(f.calls.filter(call => call[0] === 'POST').length, 1);
  });
}

test('blocked four-worker presentation preparation does not queue an independent runner start', async (t) => {
  const f = await queuedReviews(t, [{ pr: 1, created: 1 }], 1);
  const candidate = { ...structuredClone(f.prs.get(1)), number: 3, mergeable: true,
    head: { sha: sha('b'), repo: { full_name: f.github.repo } } };
  f.prs.set(3, candidate);
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), started = Promise.withResolvers();
  f.github.paginate = async (path) => path.includes('pulls?') ? [...f.prs.values()] : [];
  f.github.request = async (_method, path, _body, _guard, options) => {
    if (path.endsWith('/pulls/3')) {
      if (options?.informational) { entered.resolve(); await release.promise; }
      return structuredClone(candidate);
    }
    if (path.includes('/compare/')) return { behind_by: 0, base_commit: { sha: sha('d') } };
    return f.prs.get(Number(path.split('/').at(-1)));
  };
  f.scheduler.shepherd = new Shepherd({ github: f.github, store: f.store });
  f.scheduler.shepherd.publishStatus = async () => {};
  f.scheduler.attachCi = async () => {};
  f.scheduler.fetch = async (_url, { method }) => {
    if (method === 'POST') started.resolve();
    return { status: 202, ok: true };
  };
  const maintenance = f.scheduler.serialize(() => f.scheduler.reconcileNow());
  await entered.promise;
  const tick = f.scheduler.tick();
  await started.promise;
  assert.equal(f.store.active(1).status, 'running');
  assert.ok(!f.store.active(3), 'preparation still waits without publishing or enqueuing its PR');
  release.resolve();
  await Promise.all([maintenance, tick]);
});

for (const change of ['head', 'pending-delivery', 'debounced-enqueue', 'off']) {
  test(`ordered presentation drops a prepared PR after ${change} changes while reads are pending`, async (t) => {
    const f = await fixture(t);
    const pr = { number: 1, state: 'open', draft: false, mergeable: true, labels: [{ name: 'needs-update' }],
      head: { sha: sha('c'), repo: { full_name: f.github.repo } }, base: { ref: 'main', sha: sha('d') } };
    const entered = Promise.withResolvers(), release = Promise.withResolvers();
    const writes = [];
    f.github.paginate = async (path) => {
      if (path.includes('pulls?')) return [structuredClone(pr)];
      if (path.endsWith('/reviews')) { entered.resolve(); await release.promise; }
      return [];
    };
    f.github.request = async (method, path, _body, guard) => {
      if (method !== 'GET') { await guard?.('before_send'); writes.push([method, path]); return { id: 100 }; }
      if (path.includes('/compare/')) return { behind_by: 0, base_commit: { sha: sha('d') } };
      return structuredClone(pr);
    };
    f.scheduler.shepherd = new Shepherd({ github: f.github, store: f.store });
    const sweep = f.scheduler.reconcile();
    await entered.promise;
    if (change === 'head') pr.head.sha = sha('b');
    if (change === 'off') f.scheduler.mode = 'off';
    if (change === 'debounced-enqueue') f.scheduler.noteCancellation({ type: 'enqueue', pr: 1,
      head_sha: sha('c'), reason: 'synchronize', due: f.scheduler.now() + 60000 });
    if (change === 'pending-delivery') {
      f.store.receiveDelivery('live-preparation-comment', 'issue_comment', minimalPayload({
        action: 'created', repository: { full_name: f.github.repo }, issue: { number: 1, pull_request: {} },
        comment: { id: 999, created_at: new Date(f.scheduler.now()).toISOString(), body: '/rereview', user: builder },
      }), f.scheduler.now());
    }
    release.resolve();
    await sweep;
    assert.deepEqual(writes, [], 'stale informational work cannot cause a label, review, or status write');
    assert.ok(!f.store.active(1));
  });
}

test('presentation reads occupy at most four workers and out-of-order completion preserves label commit order', async (t) => {
  const f = await fixture(t);
  const gates = Array.from({ length: 6 }, () => Promise.withResolvers());
  const fourStarted = Promise.withResolvers();
  const prs = gates.map((_, index) => ({ number: index + 1, state: 'open', draft: false, mergeable: true,
    labels: [{ name: 'needs-update' }], head: { sha: (index + 1).toString(16).repeat(40), repo: { full_name: f.github.repo } },
    base: { ref: 'main', sha: sha('d') } }));
  let active = 0, peak = 0, entered = 0;
  const labels = [];
  f.github.paginate = async (path) => path.includes('pulls?') ? structuredClone(prs) : [];
  f.github.request = async (method, path, _body, guard, options) => {
    const number = Number(/\/pulls\/(\d+)/u.exec(path)?.[1]);
    if (options?.informational && number) {
      peak = Math.max(peak, ++active);
      if (++entered === 4) fourStarted.resolve();
      await gates[number - 1].promise;
      active--;
    }
    if (method === 'DELETE') {
      await guard?.('before_send');
      const number = Number(/\/issues\/(\d+)/u.exec(path)[1]);
      labels.push(number); prs[number - 1].labels = [];
      return {};
    }
    if (path.includes('/compare/')) return { behind_by: 0, base_commit: { sha: sha('d') } };
    return structuredClone(prs[number - 1]);
  };
  f.scheduler.shepherd = new Shepherd({ github: f.github, store: f.store });
  f.scheduler.shepherd.publishStatus = async () => {};
  const sweep = f.scheduler.reconcile();
  await fourStarted.promise;
  gates[3].resolve(); gates[2].resolve(); gates[1].resolve(); gates[4].resolve(); gates[5].resolve();
  await new Promise(setImmediate);
  assert.deepEqual(labels, [], 'later preparations may finish, but the first PR owns the next commit');
  gates[0].resolve();
  await sweep;
  assert.equal(peak, 4);
  assert.deepEqual(labels, [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(f.store.all('SELECT pr FROM reviews ORDER BY id').map((row) => row.pr), [1, 2, 3, 4, 5, 6]);
});

test('approval recovery cannot nest candidate discovery above the four presentation workers', async (t) => {
  const f = await fixture(t), native = nativeApprovalFixture(f);
  native.pr.base.sha = sha('d');
  native.pr.mergeable = true;
  const completed = completedApprovalRow(f).row;
  const prs = [native.pr, ...Array.from({ length: 5 }, (_, index) => ({
    ...structuredClone(native.pr), number: index + 2, node_id: `PR_${index + 2}`,
    head: { ...structuredClone(native.pr.head), sha: sha((index + 2).toString(16)) },
  }))];
  ciProvider(f.github);
  const request = f.github.request, paginate = f.github.paginate;
  const fourStarted = Promise.withResolvers(), approved = Promise.withResolvers(), release = Promise.withResolvers();
  let active = 0, peak = 0, started = 0;
  f.github.request = async (method, path, ...args) => {
    const number = Number(/\/pulls\/(\d+)$/u.exec(path)?.[1]);
    if (args[2]?.informational && number > 1) {
      peak = Math.max(peak, ++active);
      if (++started === 4) fourStarted.resolve();
      await release.promise;
      active--;
    }
    if (method === 'GET' && number) return structuredClone(prs[number - 1]);
    if (path.endsWith('/git/ref/heads/main')) return { object: { sha: sha('d') } };
    if (path.includes('/compare/main...')) return { behind_by: 0, base_commit: { sha: sha('d') } };
    const result = await request(method, path, ...args);
    if (method === 'POST' && path.endsWith('/reviews')) approved.resolve();
    return result;
  };
  f.github.paginate = async (path, ...args) => path.includes('pulls?') ? structuredClone(prs) : paginate(path, ...args);
  f.scheduler.shepherd = new Shepherd({ github: f.github, store: f.store });
  const sweep = f.scheduler.reconcile();
  await fourStarted.promise;
  await approved.promise;
  await new Promise(setImmediate);
  const duringRecovery = peak;
  release.resolve();
  await sweep;
  assert.equal(f.store.approvalForReview(completed.id).outcome, 'approved');
  assert.equal(duringRecovery, 4, 'recovered approval must not start a second discovery pool before presentation drains');
  assert.equal(peak, 4);
});

for (const unavailable of ['human-display', 'ci-display', 'compare-inspection']) {
  for (const work of ['enqueue', 'approval-recovery']) {
    test(`${unavailable} prefetch failure cannot suppress ${work} reconciliation`, async (t) => {
      const f = await fixture(t), native = nativeApprovalFixture(f), logs = [];
      native.pr.mergeable = true;
      const completed = work === 'approval-recovery' ? completedApprovalRow(f).row : null;
      ciProvider(f.github);
      const request = f.github.request, paginate = f.github.paginate;
      f.github.request = async (method, path, ...args) => {
        if (method === 'GET' && path.includes('/compare/main...')) {
          if (unavailable === 'compare-inspection') throw new Error('comparison_endpoint_HTTP_503');
          return { behind_by: 0, base_commit: { sha: sha('d') } };
        }
        return request(method, path, ...args);
      };
      f.github.paginate = async (path, key, guard, options) => {
        if (options?.informational && (unavailable === 'human-display' ? path.endsWith('/reviews') : path.endsWith('/check-suites'))) {
          throw new Error('presentation_endpoint_unavailable');
        }
        return paginate(path, key, guard, options);
      };
      f.scheduler.shepherd = new Shepherd({ github: f.github, store: f.store });
      f.scheduler.log = (event) => logs.push(event);
      // This owner covers the review/status boundary, not native lane selection.
      f.scheduler.advanceMergeLane = async () => {};
      await f.scheduler.reconcile();
      if (completed) {
        assert.equal(f.store.approvalForReview(completed.id).outcome, 'approved');
        assert.equal(native.calls.filter(({ method, path }) => method === 'POST' && path.endsWith('/reviews')).length, 1);
      } else {
        assert.equal(f.store.active(1).status, 'queued');
        assert.equal(f.store.active(1).reason, 'reconcile');
        assert.ok(f.store.active(1).check_run_id, 'durable queued intake still publishes its queued check');
      }
      assert.ok(logs.some((entry) => entry.event === 'shepherd_failed' && entry.pr === 1
        && entry.step === (unavailable === 'compare-inspection' ? 'before' : 'after')),
        'informational failure stays isolated from enqueue and approval recovery');
      assert.equal(f.store.shepherdState(1)?.comment_id, undefined);
    });
  }
}

test('restart cannot approve or merge persisted evidence from another reviewer route', async (t) => {
  for (const changed of ['model', 'effort', 'missing-receipt']) {
    const f = await fixture(t), native = nativeApprovalFixture(f);
    const { row, report } = completedApprovalRow(f);
    if (changed === 'model') f.scheduler.mirror.reviewModel = 'anthropic/claude-opus-5-5';
    else if (changed === 'effort') f.scheduler.mirror.reviewThinking = 'high';
    else {
      delete report.review_route;
      f.store.update(row.id, { result_json: JSON.stringify(report) });
    }
    assert.throws(() => f.scheduler.approvalCheckpoint(row), /publication_cancelled/u);
    f.scheduler.reconcileCounts = { failed: 0, skipped: 0, deferred: 0 };
    await f.scheduler.reconcileReview(native.pr);
    assert.equal(native.reviews.length, 0);
    assert.ok(!native.calls.some((call) => ['POST', 'PUT'].includes(call.method)));
    const queued = f.store.active(1);
    assert.equal(queued.reason, 'reconcile');
    assert.equal(queued.head_sha, row.head_sha);
    assert.notEqual(queued.id, row.id);
  }
});
