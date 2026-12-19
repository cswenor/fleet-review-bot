import test from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalGate, APPROVAL_GATE } from './approval-gate.mjs';
import { REPOSITORY, REVIEW_BOT } from './identity.mjs';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from './store.mjs';
import { GitHubBudget, githubPriority, withGitHubPriority } from './github-budget.mjs';
import { GitHubApp } from './github-app.mjs';
import { Publisher } from './publish.mjs';
import { Scheduler } from './scheduler.mjs';
import { createWebhookServer } from './server.mjs';

const sha = (digit) => digit.repeat(40);
const repository = 'example/project';
const root = `/repos/${repository}`;
const bot = { ...REVIEW_BOT, type: 'Bot', html_url: `https://github.com/apps/${REVIEW_BOT.graphqlLogin}` };
const pr = (number, head = sha('a')) => ({ number, state: 'open', draft: false, body: '', labels: [],
  head: { sha: head }, base: { ref: 'main' } });
const approved = (head = sha('a')) => [{ id: 1, user: bot, state: 'APPROVED', commit_id: head,
  submitted_at: '2026-11-12T12:00:00Z' }];

function fixture({ pulls = [pr(1)], queue = [], refs = [], repo = repository } = {}) {
  const root = `/repos/${repo}`;
  const checks = [];
  const writes = [];
  const logs = [];
  const reviews = new Map(pulls.map((pull) => [pull.number, approved(pull.head.sha)]));
  let clock = 100000;
  let sequence = 0;
  const github = {
    repo, appId: 1007,
    graphql: async (_query, { branch }) => ({ repository: { mergeQueue: branch === 'main' && queue.length ? { entries: {
      nodes: queue, totalCount: queue.length, pageInfo: { hasNextPage: false, endCursor: null },
    } } : null } }),
    paginate: async (path) => {
      const target = path.split('/commits/')[1]?.split('/')[0];
      assert.ok(target);
      return checks.filter((check) => check.head_sha === target);
    },
    request: async (method, path, body, _guard, options) => {
      options?.beforeDispatch?.();
      options?.onDispatch?.();
      const url = new URL(path, 'https://api.github.com');
      if (method !== 'GET') {
        assert.ok(path.startsWith(`${root}/check-runs`), 'no statuses, workflow dispatch or repository writes');
        const id = method === 'PATCH' ? Number(path.split('/').at(-1)) : ++sequence;
        const previous = checks.find((check) => check.id === id);
        const result = { ...previous, ...structuredClone(body), id, app: { id: github.appId } };
        if (previous) checks.splice(checks.indexOf(previous), 1, result); else checks.push(result);
        writes.push(structuredClone(result));
        return result;
      }
      if (url.pathname.startsWith('/users/')) return bot;
      if (url.pathname === `${root}/pulls`) return url.searchParams.get('page') === '1' ? pulls : [];
      const pull = url.pathname.match(/\/pulls\/(\d+)(\/reviews)?$/);
      if (pull) return pull[2] ? reviews.get(Number(pull[1])) ?? [] : pulls.find((row) => row.number === Number(pull[1]));
      if (url.pathname.includes('/git/matching-refs/')) return refs;
      if (url.pathname.includes('/git/ref/')) {
        const ref = `refs/${url.pathname.split('/git/ref/')[1]}`;
        return refs.find((row) => row.ref === ref);
      }
      throw new Error(`Unexpected fixture endpoint: ${method} ${path}`);
    },
  };
  const gate = new ApprovalGate({ github, now: () => clock, log: (event) => logs.push(event) });
  const delivery = (event, action, pull = pulls[0]) => gate.delivery(event,
    { action, repository: { full_name: repo }, pull_request: pull });
  return { gate, github, checks, writes, logs, reviews, pulls, delivery, advance: (ms = 300001) => { clock += ms; } };
}

const result = (f, head = sha('a')) => f.checks.filter((check) => check.head_sha === head && check.name === APPROVAL_GATE).at(-1);

function meterSweep(t, f, respond, { charge = 80, reserve = 0 } = {}) {
  const store = new Store(':memory:');
  t.after(() => store.close());
  const budget = new GitHubBudget({ store, scope: 'sweep-order', now: f.gate.now,
    limits: { presentation: { charge }, review: { charge }, merge: { charge: charge + reserve } },
    revocationReserve: reserve });
  const { request, paginate, graphql } = f.github;
  const wire = [];
  const app = new GitHubApp({ appId: f.github.appId, repo: repository, budget, now: f.gate.now,
    sleep: async () => {},
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => {
      const { pathname, search } = new URL(url);
      const data = body === undefined ? undefined : JSON.parse(body);
      wire.push([method, pathname]);
      const fallback = async () => Response.json(pathname === '/graphql' ? { data: await graphql(data.query, data.variables) }
        : pathname.includes('/commits/') ? { check_runs: await paginate(pathname + search) }
          : await request(method, pathname + search, data));
      return respond(method, pathname, data, fallback);
    } });
  app.cachedToken = { token: 'fixture-token', expiresAt: f.gate.now() + 1_000_000 };
  f.github.request = app.request.bind(app);
  f.github.graphql = app.graphql.bind(app);
  f.github.paginate = app.paginate.bind(app);
  return { budget, wire, leaveOrdinary(count) {
    const { total: { primaryCharges }, revocationReserve: { used } } = budget.snapshot();
    for (let remaining = charge - primaryCharges + used; remaining > count; remaining--) {
      budget.settle(budget.reserve('review'), { status: 200 });
    }
  } };
}

for (const earlierHold of [false, true]) {
  test(`a nonlanding listed-head denial gets the next two ordinary requests (earlier hold: ${earlierHold})`, async (t) => {
    const head = sha('b'), later = sha('c'), replacement = sha('d');
    const f = fixture({ pulls: [pr(1, replacement), pr(2, head), pr(3, later)] });
    await f.gate.reconcile();
    const listedCheck = `${root}/check-runs/${result(f, head).id}`;
    const earlierCheck = `${root}/check-runs/${result(f, replacement).id}`;
    if (earlierHold) f.pulls[0] = pr(1);
    f.pulls[1].labels = [{ name: 'hold' }];
    f.advance();
    let failedAt;
    const { wire, leaveOrdinary } = meterSweep(t, f, (method, path, body, fallback) => {
      if (earlierHold && method === 'GET' && path === `${root}/pulls/1`) {
        return Response.json({ ...pr(1, replacement), labels: [{ name: 'hold' }] });
      }
      if (method === 'PATCH' && path === listedCheck && failedAt === undefined) {
        failedAt = wire.length - 1;
        leaveOrdinary(2);
        // Dispatch occurred, but the service never applied the denial.
        throw new Error('lost listed denial response');
      }
      return fallback();
    });
    await assert.rejects(f.gate.reconcile());
    assert.deepEqual(wire.slice(failedAt, failedAt + 3), [
      ['PATCH', listedCheck], ['GET', `${root}/commits/${head}/check-runs`], ['PATCH', listedCheck],
    ]);
    assert.equal(result(f, head).conclusion, 'failure');
    if (earlierHold) {
      const earlier = wire.findIndex(([method, path]) => method === 'PATCH' && path === earlierCheck);
      assert.ok(earlier >= 0 && earlier < failedAt);
      assert.equal(result(f, replacement).conclusion, 'failure');
    }
  });
}

test('a confirmed held replacement uses reserve before queue discovery after a lost listed denial', async (t) => {
  const listed = sha('a'), replacement = sha('b');
  const f = fixture({ pulls: [pr(1), pr(2, replacement)] });
  await f.gate.reconcile();
  const listedCheck = `${root}/check-runs/${result(f, listed).id}`;
  const replacementCheck = `${root}/check-runs/${result(f, replacement).id}`;
  f.pulls.pop();
  f.advance();
  let failedAt;
  const { wire, budget, leaveOrdinary } = meterSweep(t, f, (method, path, body, fallback) => {
    if (method === 'GET' && path === `${root}/pulls/1`) {
      return Response.json({ ...pr(1, replacement), labels: [{ name: 'hold' }] });
    }
    if (method === 'PATCH' && path === listedCheck) {
      failedAt = wire.length - 1;
      leaveOrdinary(1);
      // The write landed; the last ordinary read confirms it.
      return fallback().then(() => { throw new Error('lost listed denial response'); });
    }
    return fallback();
  }, { reserve: 1 });
  await assert.rejects(f.gate.reconcile());
  assert.deepEqual(wire.slice(failedAt), [
    ['PATCH', listedCheck], ['GET', `${root}/commits/${listed}/check-runs`], ['PATCH', replacementCheck],
  ]);
  assert.equal(result(f, replacement).conclusion, 'failure');
  assert.equal(budget.snapshot().revocationReserve.used, 1);
});

test('a nonlanding replacement denial is reconciled after exact dependencies and before discovery', async (t) => {
  const listed = sha('a'), replacement = sha('b'), group = sha('d');
  const queue = [{ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: group },
    pullRequest: { number: 1, headRefOid: listed } }];
  const refs = [{ ref: 'refs/heads/gh-readonly-queue/main/pr-1-fixture', object: { sha: group } }];
  const f = fixture({ pulls: [pr(1), pr(2, replacement)], queue, refs });
  await f.gate.reconcile();
  const replacementCheck = `${root}/check-runs/${result(f, replacement).id}`;
  const groupCheck = `${root}/check-runs/${result(f, group).id}`;
  queue.length = 0;
  f.pulls.pop();
  f.advance();
  let failedAt;
  const { wire } = meterSweep(t, f, (method, path, _body, fallback) => {
    if (method === 'GET' && path === `${root}/pulls/1`) {
      return Response.json({ ...pr(1, replacement), labels: [{ name: 'hold' }] });
    }
    if (method === 'PATCH' && path === replacementCheck && failedAt === undefined) {
      failedAt = wire.length - 1;
      return new Response('temporarily unavailable', { status: 503 });
    }
    return fallback();
  });
  await f.gate.reconcile();
  assert.deepEqual(wire.slice(failedAt, failedAt + 5), [
    ['PATCH', replacementCheck], ['PATCH', groupCheck], ['GET', `${root}/commits/${replacement}/check-runs`],
    ['PATCH', replacementCheck], ['POST', '/graphql'],
  ]);
  assert.equal(result(f, replacement).conclusion, 'failure');
  assert.equal(result(f, group).conclusion, 'failure');
});

test('an unrelated ambiguous denial and unreadable receipt do not prevent visible queue recovery', async (t) => {
  const head = sha('a'), unrelated = sha('b'), group = sha('d');
  const queue = [{ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: group },
    pullRequest: { number: 1, headRefOid: head } }];
  const refs = [{ ref: 'refs/heads/gh-readonly-queue/main/pr-1-fixture', object: { sha: group } }];
  const f = fixture({ pulls: [pr(1), pr(2, unrelated)], queue, refs });
  f.reviews.set(1, []);
  await f.gate.reconcile();
  assert.equal(result(f, group).conclusion, 'failure');
  f.reviews.set(1, approved());
  f.pulls[1].labels = [{ name: 'hold' }];
  f.advance();
  const unrelatedCheck = `${root}/check-runs/${result(f, unrelated).id}`;
  const { wire } = meterSweep(t, f, (method, path, body, fallback) => {
    if ((method === 'PATCH' && path === unrelatedCheck) || path === `${root}/commits/${unrelated}/check-runs`) {
      throw new Error('unrelated check is temporarily unavailable');
    }
    return fallback();
  });
  await assert.rejects(f.gate.reconcile(), /reconciliation incomplete/u);
  assert.ok(wire.some(([method, path]) => method === 'GET' && path === `${root}/commits/${unrelated}/check-runs`));
  assert.equal(result(f, group).conclusion, 'success');
  assert.equal(result(f, head).conclusion, 'success');
});

test('App-owned exact-head authority revokes a dismissed approval independently of PR workflows', async () => {
  const f = fixture();
  await f.delivery('pull_request_review', 'submitted');
  assert.equal(result(f).conclusion, 'success');
  assert.equal(result(f).app.id, f.github.appId);
  f.reviews.set(1, [{ ...approved()[0], state: 'DISMISSED' }]);
  await f.delivery('pull_request_review', 'dismissed');
  assert.equal(result(f).conclusion, 'failure');
  assert.ok(f.writes.every((write) => write.name === APPROVAL_GATE && write.head_sha === sha('a')));
  f.reviews.set(1, approved());
  await f.delivery('pull_request_review', 'submitted');
  assert.equal(result(f).conclusion, 'success', 'a previously classified ordinary head can recover');
});

test('delayed events cannot authorize a new head using an older approved review', async () => {
  const f = fixture();
  const old = structuredClone(f.pulls[0]);
  f.pulls[0].head.sha = sha('b');
  await f.delivery('pull_request', 'synchronize', old);
  assert.equal(result(f, sha('b')).conclusion, 'failure');
  assert.equal(result(f), undefined);
  f.reviews.set(1, approved(sha('b')));
  await f.delivery('pull_request_review', 'submitted', old);
  assert.equal(result(f, sha('b')).conclusion, 'success');
});

test('missed webhooks are repaired by periodic live approval and hold reconciliation', async () => {
  const f = fixture();
  await f.gate.reconcile();
  assert.equal(result(f).conclusion, 'success');
  f.pulls[0].labels = [{ name: 'hold' }];
  f.advance();
  await f.gate.reconcile();
  assert.equal(result(f).conclusion, 'failure');
  f.pulls[0].labels = [];
  f.reviews.set(1, approved().map((review) => ({ ...review, user: { ...bot, id: bot.id + 1 } })));
  f.advance();
  await f.gate.reconcile();
  assert.equal(result(f).conclusion, 'failure');
});

test('periodic queue checks require every member and recover after valid approval returns', async () => {
  const pulls = [pr(1), pr(2, sha('b')), pr(3, sha('f'))];
  const queue = [
    { position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: sha('d') }, pullRequest: { number: 1, headRefOid: sha('a') } },
    { position: 2, baseCommit: { oid: sha('d') }, headCommit: { oid: sha('e') }, pullRequest: { number: 2, headRefOid: sha('b') } },
  ];
  const refs = queue.map((entry, i) => ({ ref: `refs/heads/gh-readonly-queue/main/pr-${i + 1}-fixture`, object: { sha: entry.headCommit.oid } }));
  const f = fixture({ pulls, queue, refs });
  f.reviews.set(3, []);
  await f.gate.reconcile();
  assert.equal(result(f, sha('d')).conclusion, 'success');
  assert.equal(result(f, sha('e')).conclusion, 'success');
  assert.ok(f.writes.filter((write) => [sha('d'), sha('e')].includes(write.head_sha))
    .every((write) => write.status === 'in_progress' || write.conclusion === 'success'),
  'Healthy queue heads must never receive a temporary failure while being checked');
  f.reviews.set(2, [{ ...approved(sha('b'))[0], state: 'DISMISSED' }]);
  f.advance();
  await f.gate.reconcile();
  assert.equal(result(f, sha('d')).conclusion, 'success');
  assert.equal(result(f, sha('e')).conclusion, 'failure');
  f.reviews.set(2, approved(sha('b')));
  f.advance();
  await f.gate.reconcile();
  assert.equal(result(f, sha('e')).conclusion, 'success');
});

test('review API loss cannot preserve prior success', async () => {
  const f = fixture();
  await f.delivery('pull_request_review', 'submitted');
  const request = f.github.request;
  f.github.request = async (method, path, body) => {
    if (path.includes('/reviews')) throw new Error('Unavailable');
    return request(method, path, body);
  };
  await f.delivery('pull_request_review', 'dismissed');
  assert.equal(result(f).conclusion, 'failure');
});

test('signed webhook reaches durable scheduler and revokes live App check; unsigned input cannot', async (t) => {
  const f = fixture();
  await f.delivery('pull_request_review', 'submitted');
  f.reviews.set(1, [{ ...approved()[0], state: 'DISMISSED' }]);
  const directory = await mkdtemp(join(tmpdir(), 'approval-webhook-'));
  const store = new Store(join(directory, 'state.sqlite'));
  const publisher = new Publisher({ github: f.github, store });
  const scheduler = new Scheduler({ store, github: f.github, publisher, approvalGate: f.gate,
    mode: 'advisory', mergeLaneEnabled: false });
  const secret = 'synthetic-webhook-secret';
  const server = createWebhookServer({ store, scheduler, secret, appId: f.github.appId });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const body = JSON.stringify({ repository: { full_name: repository },
    action: 'dismissed', pull_request: f.pulls[0] });
  const url = `http://127.0.0.1:${server.address().port}/github`;
  const headers = { 'x-github-event': 'pull_request_review', 'x-github-delivery': 'dismiss-fixture' };
  assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 401);
  assert.equal(result(f).conclusion, 'success');
  headers['x-hub-signature-256'] = `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`;
  assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 202);
  await scheduler.operations;
  assert.equal(result(f).conclusion, 'failure');
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', 'dismiss-fixture').state, 'processed');
});

test('periodic group evaluation cannot restore authority revoked by an unapproved shared-head PR', async () => {
  const pulls = [pr(1), pr(2)];
  const queue = [{ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: sha('d') },
    pullRequest: { number: 1, headRefOid: sha('a') } }];
  const refs = [{ ref: 'refs/heads/gh-readonly-queue/main/pr-1-fixture', object: { sha: sha('d') } }];
  const f = fixture({ pulls, queue, refs });
  await f.gate.reconcile();
  assert.equal(result(f, sha('d')).conclusion, 'success');
  f.reviews.set(2, []);
  f.advance();
  await f.gate.reconcile();
  assert.equal(result(f, sha('d')).conclusion, 'failure');
  f.reviews.set(2, approved());
  f.advance();
  await f.gate.reconcile();
  assert.equal(result(f, sha('d')).conclusion, 'success');
});

test('a restored refusal fences shared and group checks until qualifying approval despite an unknown receipt outage', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'refusal-gate-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const db = join(directory, 'state.sqlite');
  const source = sha('a'), group = sha('d'), unknown = sha('f');
  const pulls = [pr(1), pr(2), pr(3, unknown)];
  const queue = [{ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: group },
    pullRequest: { number: 1, headRefOid: source } }];
  const refs = [{ ref: 'refs/heads/gh-readonly-queue/main/pr-1-fixture', object: { sha: group } }];
  const f = fixture({ pulls, queue, refs });
  {
    const store = new Store(db);
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    await gate.reconcile();
    assert.equal(result(f, source).conclusion, 'success');
    assert.equal(result(f, group).conclusion, 'success');
    store.run('UPDATE approval_gate_heads SET dependencies_json=NULL WHERE head_sha=?', unknown);
    const refusal = store.enqueue({ pr: 2, head_sha: source, base_ref: 'main', due: 0, reason: 'opened' }, 1);
    store.recordProviderRefusal(store.update(refusal.id, { status: 'publishing' }),
      { result: { pass: false, reasons: ['provider_refused'] } });
    store.update(refusal.id, { status: 'completed' });
    store.close();
  }
  const store = new Store(db);
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const request = f.github.request;
  let unknownFailure = false;
  f.github.request = async (method, path, body) => {
    if (method === 'PATCH' && path.endsWith(`/check-runs/${result(f, unknown).id}`)) {
      unknownFailure = true;
      throw new Error('Unrelated check unavailable');
    }
    return request(method, path, body);
  };
  await gate.revokeRefusedHead(source);
  assert.equal(unknownFailure, true);
  assert.equal(result(f, source).conclusion, 'failure');
  assert.equal(result(f, group).conclusion, 'failure');
  assert.equal(result(f, unknown).conclusion, 'success');
  await gate.reconcile();
  assert.equal(result(f, source).conclusion, 'failure');
  assert.equal(result(f, group).conclusion, 'failure');
  const fresh = store.enqueue({ pr: 2, head_sha: source, base_ref: 'main', due: 0, reason: 'comment_rereview' }, 2);
  store.update(fresh.id, { status: 'completed', result_json: JSON.stringify({
    result: { pass: true }, verdict: { decision: 'approve' }, review_route: { scope: 'full' },
  }) });
  store.reserveApproval(fresh, 'PR_node', 2, 'new-attempt');
  store.updateApproval(fresh.publication_id, { outcome: 'approved', github_review_id: 2 }, 2);
  f.reviews.set(2, [{ ...approved(source)[0], id: 2 }]);
  f.advance();
  await gate.reconcile();
  assert.equal(result(f, source).conclusion, 'success');
  assert.equal(result(f, group).conclusion, 'success');
});

test('a cold refusal source cannot spend the last request ahead of a known dependent check', async (t) => {
  const source = sha('a'), group = sha('d');
  const queue = [{ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: group },
    pullRequest: { number: 1, headRefOid: source } }];
  const refs = [{ ref: 'refs/heads/gh-readonly-queue/main/pr-1-fixture', object: { sha: group } }];
  const f = fixture({ queue, refs });
  await f.gate.reconcile();
  const groupCheck = `${root}/check-runs/${result(f, group).id}`;
  // After a lost response the source is already denied remotely, but cold locally.
  result(f, source).conclusion = 'failure';
  f.gate.checks.set(source, undefined);
  const { wire, leaveOrdinary } = meterSweep(t, f, (_method, _path, _body, fallback) => fallback());
  leaveOrdinary(1);
  await assert.rejects(f.gate.revokeRefusedHead(source), /could not be fully revoked/u);
  assert.deepEqual(wire, [['PATCH', groupCheck]]);
  assert.equal(result(f, group).conclusion, 'failure');
});

test('a cancelled refusal reconciles a nonlanding server rejection before returning', async (t) => {
  const f = fixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ store, github: f.github, now: f.gate.now });
  await gate.reconcile();
  const source = sha('a');
  const row = store.enqueue({ pr: 1, head_sha: source, base_ref: 'main', due: 0, reason: 'opened' }, 1);
  const cancelled = store.update(row.id, { status: 'cancelled' });
  assert.equal(store.recordProviderRefusal(cancelled, { result: { pass: false, reasons: ['provider_refused'] } }), true);
  const checkPath = `${root}/check-runs/${result(f, source).id}`;
  const { wire } = meterSweep(t, f, (_method, path, _body, fallback) => {
    if (path === checkPath && wire.length === 1) return new Response('temporarily unavailable', { status: 503 });
    return fallback();
  });
  await gate.revokeRefusedHead(source, cancelled);
  assert.deepEqual(wire, [
    ['PATCH', checkPath], ['GET', `${root}/commits/${source}/check-runs`], ['PATCH', checkPath],
  ]);
  assert.equal(result(f, source).conclusion, 'failure');
  assert.deepEqual(store.pendingRefusalRevocations(), []);
});

test('pending refusal keeps the unsent exact check receipt across a different refusal’s 429', async (t) => {
  const first = sha('a'), second = sha('b');
  const f = fixture({ pulls: [pr(1, first), pr(2, second)] });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const buildGate = () => new ApprovalGate({ store, github: f.github, now: f.gate.now });
  await buildGate().reconcile();
  for (const pull of f.pulls) {
    const row = store.enqueue({ pr: pull.number, head_sha: pull.head.sha, base_ref: 'main', due: 0, reason: 'opened' }, 1);
    store.recordProviderRefusal(store.update(row.id, { status: 'cancelled' }),
      { result: { pass: false, reasons: ['provider_refused'] } });
  }
  const firstCheck = `${root}/check-runs/${result(f, first).id}`;
  const secondCheck = `${root}/check-runs/${result(f, second).id}`;
  const { wire, budget, leaveOrdinary } = meterSweep(t, f, (method, path, _body, fallback) => {
    if (method === 'PATCH' && path === firstCheck) {
      return new Response('{"message":"secondary rate limit"}', { status: 429, headers: { 'Retry-After': '60' } });
    }
    return fallback();
  }, { reserve: 2 });
  leaveOrdinary(0);
  await assert.rejects(buildGate().reconcile());
  assert.deepEqual(wire, [['PATCH', firstCheck]]);
  assert.equal(result(f, second).conclusion, 'success');

  f.advance();
  assert.throws(() => budget.reserve('review'), { code: 'github_budget_deferred' });
  await assert.rejects(buildGate().reconcile());
  assert.deepEqual(wire, [['PATCH', firstCheck], ['PATCH', secondCheck]]);
  assert.equal(result(f, second).conclusion, 'failure');
  assert.equal(budget.snapshot().revocationReserve.used, 2);
});

test('refusal still revokes a known queue check if GitHub rejects the source check write', async () => {
  const source = sha('a'), group = sha('d');
  const queue = [{ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: group },
    pullRequest: { number: 1, headRefOid: source } }];
  const refs = [{ ref: 'refs/heads/gh-readonly-queue/main/pr-1-fixture', object: { sha: group } }];
  const f = fixture({ queue, refs });
  await f.gate.reconcile();
  const request = f.github.request;
  f.github.request = (method, path, body) => {
    if (method === 'PATCH' && path.endsWith(`/check-runs/${result(f, source).id}`)) throw new Error('Exact source write refused');
    return request(method, path, body);
  };
  await assert.rejects(f.gate.revokeRefusedHead(source), /could not be fully revoked/u);
  assert.equal(result(f, group).conclusion, 'failure');
});

for (const queued of [false, true]) {
  test(`refusal during authentication prevents dispatch of ${queued ? 'queue' : 'shared'} success`, async (t) => {
    const privateKey = generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const source = sha('a'), group = sha('d'), base = sha('c');
    const target = queued ? group : source;
    const headRef = 'refs/heads/gh-readonly-queue/main/pr-1-fixture';
    const f = fixture({ pulls: [pr(1), pr(2)],
      queue: queued ? [{ position: 1, baseCommit: { oid: base }, headCommit: { oid: group },
        pullRequest: { number: 1, headRefOid: source } }] : [],
      refs: queued ? [{ ref: headRef, object: { sha: group } }] : [] });
    const store = new Store(':memory:');
    t.after(() => store.close());
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    await gate.publish(target, 'failure', 'Waiting for initial authority', undefined, queued ? 'unverified_synthetic' : 'ordinary');
    const row = store.enqueue({ pr: 2, head_sha: source, base_ref: 'main', due: 0, reason: 'opened' }, 1);
    const refusal = store.update(row.id, { status: 'publishing' });
    const request = f.github.request;
    const app = new GitHubApp({ appId: f.github.appId, privateKey, repo: repository, now: f.gate.now,
      fetchImpl: async (url, { method, body }) => Response.json(await request(method, new URL(url).pathname, JSON.parse(body))) });
    const authenticating = Promise.withResolvers(), resume = Promise.withResolvers();
    app.token = async () => {
      authenticating.resolve();
      await resume.promise;
      return 'fixture-token';
    };
    f.github.request = (method, path, body, guard, options) => method === 'PATCH' && body.conclusion === 'success'
      ? app.request(method, path, body, guard, options) : request(method, path, body, guard, options);
    const evaluation = queued ? gate.evaluate('merge_group', { action: 'checks_requested', merge_group: {
      head_sha: group, base_sha: base, base_ref: 'refs/heads/main', head_ref: headRef,
    } }) : gate.evaluate('pull_request_target', { pull_request: f.pulls[0] });
    await Promise.race([authenticating.promise, evaluation.then(() => assert.fail('success must reach authentication'))]);
    store.recordProviderRefusal(refusal, { result: { pass: false, reasons: ['provider_refused'] } });
    resume.resolve();
    assert.equal(await evaluation, false);
    assert.equal(result(f, target).conclusion, 'failure');
    assert.equal(f.writes.some((check) => check.head_sha === target && check.conclusion === 'success'), false);
  });
}

test('refusal uses the receipt reserve for known source and queue checks before an unrelated lookup', async (t) => {
  const source = sha('a'), group = sha('d'), unknown = sha('f');
  const f = fixture({
    queue: [{ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: group },
      pullRequest: { number: 1, headRefOid: source } }],
    refs: [{ ref: 'refs/heads/gh-readonly-queue/main/pr-1-fixture', object: { sha: group } }],
  });
  await f.gate.reconcile();
  f.gate.checks.set(unknown, undefined);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const budget = new GitHubBudget({ store, scope: 'refusal-reserve', now: f.gate.now,
    limits: { presentation: { charge: 1 }, review: { charge: 1 }, merge: { charge: 3 } }, revocationReserve: 2 });
  budget.settle(budget.reserve('review'), { status: 200 });
  const operations = [];
  const request = f.github.request;
  const app = new GitHubApp({ appId: f.github.appId, repo: repository, budget, now: f.gate.now,
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => {
      const path = new URL(url).pathname;
      operations.push(path);
      return Response.json(await request(method, path, JSON.parse(body)));
    } });
  app.cachedToken = { token: 'fixture-token', expiresAt: f.gate.now() + 1_000_000 };
  f.github.request = (...args) => app.request(...args);
  f.github.paginate = async () => { operations.push('ordinary lookup'); throw new Error('ordinary capacity exhausted'); };
  await f.gate.revokeRefusedHead(source);
  assert.deepEqual(operations, [
    `${root}/check-runs/${result(f, source).id}`, `${root}/check-runs/${result(f, group).id}`, 'ordinary lookup',
  ]);
  assert.equal(result(f, source).conclusion, 'failure');
  assert.equal(result(f, group).conclusion, 'failure');
  assert.equal(budget.snapshot().revocationReserve.used, 2);
});

for (const restart of [false, true]) {
  test(`refusal reuses a proven-unsent denial receipt${restart ? ' after a deferred sweep and cold auth deferral' : ''}`, async (t) => {
    const f = fixture();
    const source = sha('a');
    const store = new Store(':memory:');
    t.after(() => store.close());
    let gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    await gate.reconcile();
    const { id } = result(f, source);
    assert.equal(result(f, source).conclusion, 'success');

    const budget = new GitHubBudget({ store, scope: 'refusal-retry', now: f.gate.now,
      limits: { presentation: { charge: 1 }, review: { charge: 1 }, merge: { charge: 3 } }, revocationReserve: 1 });
    budget.settle(budget.reserve('review'), { status: 200 });
    budget.settle(budget.reserve('review', true), { status: 200 });
    f.advance(60_000);
    // Keep an ordinary charge in a later bucket so only the reserve frees up.
    budget.settle(budget.reserve('merge'), { status: 200 });

    const operations = [];
    const request = f.github.request;
    const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
    const makeClient = () => new GitHubApp({ appId: f.github.appId, repo: repository, budget, now: f.gate.now,
      privateKey, fetchImpl: async (url, { method, body }) => {
        const path = new URL(url).pathname;
        operations.push([method, path]);
        return Response.json(await request(method, path, JSON.parse(body)));
      } });
    const useClient = (app) => {
      f.github.request = app.request.bind(app);
      f.github.paginate = app.paginate.bind(app);
    };
    const authenticated = makeClient();
    authenticated.cachedToken = { token: 'fixture-token', expiresAt: f.gate.now() + 4_000_000 };
    useClient(authenticated);

    const revoke = () => withGitHubPriority('review', () => gate.revokeRefusedHead(source));
    await assert.rejects(revoke(), /could not be fully revoked/u);
    assert.deepEqual(operations, [], 'neither pool admitted the denial');
    assert.equal(result(f, source).conclusion, 'success');
    f.advance(60 * 60_000);
    assert.throws(() => budget.reserve('review'), { code: 'github_budget_deferred' });
    if (restart) {
      // The sweep cannot read the PR list or spend reserve on its fallback denial.
      await assert.rejects(withGitHubPriority('review', () => gate.reconcile()), /could not be fully revoked/u);
      assert.deepEqual(operations, [], 'the sweep does not spend the recovered reserve');
      useClient(makeClient());
      gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
      await assert.rejects(revoke(), /could not be fully revoked/u);
      assert.deepEqual(operations, [], 'a cold client cannot spend reserve on authentication');
      assert.equal(result(f, source).conclusion, 'success');
      useClient(authenticated);
      gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    }
    await revoke();
    assert.deepEqual(operations, [['PATCH', `${root}/check-runs/${id}`]]);
    assert.equal(result(f, source).conclusion, 'failure');
    assert.equal(budget.snapshot().revocationReserve.used, 1);
  });
}

test('App approval cannot authorize unsupported base branches or their synthetic heads', async () => {
  const member = pr(1);
  member.base.ref = 'release';
  const f = fixture({ pulls: [member] });
  await f.delivery('pull_request_review', 'submitted');
  assert.equal(result(f).conclusion, 'failure');
  await f.gate.delivery('merge_group', { action: 'checks_requested', repository: { full_name: repository },
    merge_group: { head_sha: sha('d'), base_sha: sha('c'), base_ref: 'refs/heads/release',
      head_ref: 'refs/heads/gh-readonly-queue/release/pr-1-fixture' } });
  assert.equal(result(f, sha('d')).conclusion, 'failure');
});

test('main PR evaluation cannot clear a same-head unsupported base failure', async () => {
  const pulls = [pr(1), pr(2)];
  pulls[1].base.ref = 'release';
  const f = fixture({ pulls });
  await f.delivery('pull_request_review', 'submitted', pulls[1]);
  assert.equal(result(f).conclusion, 'failure');
  await f.delivery('pull_request_review', 'submitted', pulls[0]);
  assert.equal(result(f).conclusion, 'failure');
  assert.ok(!f.writes.some((write) => write.conclusion === 'success'));
});

test('restart plus unavailable queue discovery revokes durable prior success instead of forgetting it', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'approval-receipts-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const queue = [{ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: sha('d') },
    pullRequest: { number: 1, headRefOid: sha('a') } }];
  const refs = [{ ref: 'refs/heads/gh-readonly-queue/main/pr-1-fixture', object: { sha: sha('d') } }];
  const f = fixture({ queue, refs });
  let gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  assert.equal(result(f, sha('d')).conclusion, 'success');
  queue.length = 0;
  const request = f.github.request;
  let refReads = 0;
  f.github.request = (method, endpoint, body) => {
    if (endpoint.includes('/git/matching-refs/')) refReads++;
    return request(method, endpoint, body);
  };
  f.advance();
  await gate.reconcile();
  assert.equal(refReads, 0);
  assert.equal(result(f, sha('d')).conclusion, 'success');
  store.close();
  store = new Store(path);
  gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const graphql = f.github.graphql;
  f.github.graphql = async () => { throw new Error('Queue discovery unavailable'); };
  f.reviews.set(1, []);
  await assert.rejects(gate.reconcile());
  assert.equal(result(f, sha('d')).conclusion, 'failure');
  f.github.graphql = graphql;
  f.reviews.set(1, approved());
  queue.push({ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: sha('d') },
    pullRequest: { number: 1, headRefOid: sha('a') } });
  f.advance();
  await gate.reconcile();
  assert.equal(result(f, sha('d')).conclusion, 'success');
});

test('opening a cross-base shared-head PR immediately revokes main queue authority', async () => {
  const queue = [{ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: sha('d') },
    pullRequest: { number: 1, headRefOid: sha('a') } }];
  const refs = [{ ref: 'refs/heads/gh-readonly-queue/main/pr-1-fixture', object: { sha: sha('d') } }];
  const f = fixture({ queue, refs });
  await f.gate.reconcile();
  assert.equal(result(f, sha('d')).conclusion, 'success');
  const alias = pr(2);
  alias.base.ref = 'release';
  f.pulls.push(alias);
  f.reviews.set(2, approved());
  await f.delivery('pull_request', 'opened', alias);
  assert.equal(result(f, sha('d')).conclusion, 'failure');
});

test('restart after an accepted success with a lost response reads and revokes remote authority', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'approval-ambiguous-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const f = fixture();
  let gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.publish(sha('a'), 'failure', 'Initially blocked');
  const request = f.github.request;
  f.github.request = async (method, path, body) => {
    const response = await request(method, path, body);
    if (method === 'PATCH' && body.conclusion === 'success') throw new Error('Response lost after acceptance');
    return response;
  };
  await assert.rejects(gate.publish(sha('a'), 'success', 'Live approval verified'));
  assert.equal(result(f).conclusion, 'success');
  store.close();
  store = new Store(path);
  gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  f.reviews.set(1, []);
  await gate.delivery('pull_request_review', {
    action: 'dismissed', repository: { full_name: repository }, pull_request: f.pulls[0],
  });
  assert.equal(result(f).conclusion, 'failure');
});

const queuedFixture = (repo = repository) => {
  const queue = [
    { position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: sha('d') }, pullRequest: { number: 1, headRefOid: sha('a') } },
    { position: 2, baseCommit: { oid: sha('d') }, headCommit: { oid: sha('e') }, pullRequest: { number: 2, headRefOid: sha('b') } },
  ];
  const refs = queue.map((entry, i) => ({ ref: `refs/heads/gh-readonly-queue/main/pr-${i + 1}-fixture`, object: { sha: entry.headCommit.oid } }));
  const f = fixture({ pulls: [pr(1), pr(2, sha('b')), pr(3, sha('f'))], queue, refs, repo });
  const payload = { action: 'checks_requested', repository: { full_name: repo }, merge_group: {
    head_sha: sha('e'), base_sha: sha('d'), base_ref: 'refs/heads/main', head_ref: refs[1].ref,
  } };
  return { ...f, queue, refs, payload };
};

function unbuiltTailFixture() {
  const f = queuedFixture();
  f.queue[0].state = 'AWAITING_CHECKS';
  Object.assign(f.queue[1], { state: 'QUEUED', headCommit: null, baseCommit: null });
  f.refs.pop();
  Object.assign(f.payload.merge_group, {
    head_sha: sha('d'), base_sha: sha('c'), head_ref: f.refs[0].ref,
  });
  f.gate.wait = async () => {};
  return f;
}

test('a due approval sweep reports client backoff without GitHub I/O', async (t) => {
  const f = queuedFixture();
  await f.gate.reconcile();
  const lastReturnedAt = f.gate.now();
  const store = new Store(':memory:');
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: f.gate, now: f.gate.now,
    mode: 'advisory', mergeLaneEnabled: false });
  const server = createWebhookServer({ store, scheduler, secret: 'fixture', now: f.gate.now, revision: sha('a'),
    fetchImpl: async () => ({ ok: true }) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); store.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let outbound = 0;
  f.github.request = f.github.graphql = async () => { outbound++; throw new Error('Pending GitHub throttle'); };
  f.github.retryAt = f.gate.now() + 600000;
  await scheduler.tickNow();
  assert.equal((await fetch(`${base}/health`)).status, 200);
  f.advance();
  await scheduler.tickNow();
  scheduler.lastTickCompletedAt = f.gate.now();
  const response = await fetch(`${base}/health`);
  assert.equal(response.status, 503);
  const { approvalGateSweep } = await response.json();
  assert.equal(approvalGateSweep.failure, 'deferred');
  assert.equal(approvalGateSweep.reason, 'github_rate_limited');
  assert.equal(approvalGateSweep.lastReturnedAt, lastReturnedAt);
  assert.equal((await fetch(`${base}/ready`)).status, 200);
  assert.equal(outbound, 0);
});

test('a failed receipt cleanup keeps approval sweep health unhealthy after a later tick', async (t) => {
  const f = fixture();
  const store = new Store(':memory:');
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  const lastReturnedAt = f.gate.now();
  const budget = new GitHubBudget({ store, scope: 'cleanup-ledger', now: f.gate.now });
  f.github.budget = budget;
  const graphql = f.github.graphql;
  f.github.graphql = async (...args) => {
    const reservation = budget.reserve();
    const result = await graphql(...args);
    // The successful last read opens a backoff window, but no request was deferred.
    budget.settle(reservation, { status: 200, headers: { 'retry-after': '1' } });
    return result;
  };
  const scheduler = new Scheduler({ store, github: f.github, publisher: new Publisher({ github: f.github, store }),
    approvalGate: gate, now: f.gate.now, mode: 'advisory', mergeLaneEnabled: false });
  const server = createWebhookServer({ store, scheduler, secret: 'fixture-cleanup', now: f.gate.now, revision: sha('a'),
    fetchImpl: async () => ({ ok: true }) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); store.close(); });
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/health`)).status, 200);

  store.db.exec(`CREATE TRIGGER reject_cleanup BEFORE DELETE ON approval_gate_heads
    BEGIN SELECT RAISE(ABORT, 'fixture cleanup failed'); END;`);
  f.pulls.length = 0;
  f.advance();
  await assert.rejects(scheduler.tickNow(), /fixture cleanup failed/u);
  await scheduler.tickNow();
  scheduler.lastTickCompletedAt = f.gate.now();
  assert.equal(budget.serverBackoffActive(), true);
  const failed = await fetch(`${base}/health`);
  assert.equal(failed.status, 503);
  assert.deepEqual((await failed.json()).approvalGateSweep, { lastReturnedAt, failure: 'error' });
  assert.equal((await fetch(`${base}/ready`)).status, 200);

  f.advance();
  await assert.rejects(scheduler.tickNow(), /fixture cleanup failed/u);
  scheduler.lastTickCompletedAt = f.gate.now();
  const stillFailed = await fetch(`${base}/health`);
  assert.equal(stillFailed.status, 503);
  assert.deepEqual((await stillFailed.json()).approvalGateSweep, { lastReturnedAt, failure: 'error' });
  assert.equal(store.get('SELECT head_sha FROM approval_gate_heads').head_sha, sha('a'));

  store.db.exec('DROP TRIGGER reject_cleanup');
  f.advance();
  await scheduler.tickNow();
  scheduler.lastTickCompletedAt = f.gate.now();
  const recovered = await fetch(`${base}/health`);
  assert.equal(recovered.status, 200);
  assert.deepEqual((await recovered.json()).approvalGateSweep, { lastReturnedAt: f.gate.now(), failure: null });
  assert.equal(store.get('SELECT head_sha FROM approval_gate_heads'), undefined);
});

async function initialListHealth(t, { dispatch }) {
  const now = () => 100_000;
  const store = new Store(':memory:');
  const budget = new GitHubBudget({ store, scope: 'first-sweep-ledger', now,
    limits: { presentation: { charge: 1 }, review: { charge: 1 } } });
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  let dispatched = 0;
  const github = new GitHubApp({ appId: 1007, privateKey, repo: repository, budget, now,
    sleep: async () => {},
    fetchImpl: async () => {
      dispatched++;
      return Response.json({}, { status: 503, headers: { 'retry-after': '10' } });
    } });
  const gate = new ApprovalGate({ github, now });
  const scheduler = new Scheduler({ store, github, approvalGate: gate, now, mode: 'advisory', mergeLaneEnabled: false });
  const server = createWebhookServer({ store, scheduler, secret: 'fixture-no-receipts', now,
    fetchImpl: async () => ({ ok: true }) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); store.close(); });
  if (dispatch) github.cachedToken = { token: 'fixture-token', expiresAt: now() + 1_000_000 };
  else budget.settle(budget.reserve(), { status: 200, headers: { 'retry-after': '10' } });
  await assert.rejects(scheduler.tickNow(), /approval-gate membership or revocation incomplete/iu);
  const response = await fetch(`http://127.0.0.1:${server.address().port}/health`);
  assert.equal(response.status, 503);
  assert.equal(dispatched, dispatch ? 1 : 0);
  return (await response.json()).approvalGateSweep;
}

test('a due initial list reports the shared deadline even when cold auth is also over its hourly budget', async (t) => {
  assert.deepEqual(await initialListHealth(t, { dispatch: false }), {
    lastReturnedAt: null, failure: 'deferred', reason: 'github_ledger_backoff', until: 110_000,
  });
});

test('a dispatched initial list stays a generic failure when the ledger refuses its retry', async (t) => {
  assert.deepEqual(await initialListHealth(t, { dispatch: true }), { lastReturnedAt: null, failure: 'error' });
});

test('queue drift remains a generic sweep failure when ledger backoff blocks the fallback', async (t) => {
  const f = fixture();
  await f.gate.reconcile();
  const lastReturnedAt = f.gate.now();
  const store = new Store(':memory:');
  const budget = new GitHubBudget({ store, scope: 'queue-drift-ledger', now: f.gate.now });
  f.github.budget = budget;
  const request = f.github.request;
  f.github.request = async (...args) => {
    const reservation = budget.reserve();
    try { return await request(...args); }
    finally { budget.settle(reservation); }
  };
  f.github.graphql = async (_query, { after }) => {
    budget.settle(budget.reserve(), { status: 200, headers: after ? { 'retry-after': '10' } : {} });
    return { repository: { mergeQueue: { entries: {
      nodes: [{ position: after ? 2 : 1 }], totalCount: after ? 3 : 2,
      pageInfo: { hasNextPage: !after, endCursor: 'page-1' },
    } } } };
  };
  f.pulls.length = 0;
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: f.gate, now: f.gate.now,
    mode: 'advisory', mergeLaneEnabled: false });
  const server = createWebhookServer({ store, scheduler, secret: 'fixture-queue-drift', now: f.gate.now,
    fetchImpl: async () => ({ ok: true }) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => { await new Promise((resolve) => server.close(resolve)); store.close(); });
  f.advance();
  await assert.rejects(scheduler.tickNow(), /known approval-gate authority could not be fully revoked/iu);
  const response = await fetch(`http://127.0.0.1:${server.address().port}/health`);
  assert.equal(response.status, 503);
  assert.deepEqual((await response.json()).approvalGateSweep, { lastReturnedAt, failure: 'error' });
});

async function retrySignedRevocationThroughBackoff(t, event, action) {
  const f = queuedFixture(REPOSITORY);
  const head = sha('e');
  await f.gate.reconcile();
  const lastReturnedAt = f.gate.now();
  assert.equal(result(f, head).conclusion, 'success');
  f.queue.length = 0;
  const label = { name: 'hold' };
  if (action === 'dismissed') f.reviews.set(1, [{ ...approved()[0], state: 'DISMISSED' }]);
  else f.pulls[0].labels = [label];
  const store = new Store(':memory:');
  const budget = new GitHubBudget({ store, scope: 'ledger-backoff', now: f.gate.now });
  f.github.budget = budget;
  let upstreamUnavailable = true;
  let rejectPull = false;
  let dispatched = 0;
  let pauseLookup;
  let pauseInstallation;
  let installationUnavailable = false;
  const request = f.github.request;
  const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
  const app = new GitHubApp({ appId: f.github.appId, privateKey, repo: REPOSITORY, budget, now: f.gate.now,
    sleep: async () => {}, // The durable clock advances only at explicit test boundaries.
    fetchImpl: async (url, { method }) => {
      dispatched++;
      const { pathname, search } = new URL(url);
      if (pathname === '/fixture-backoff') return Response.json({}, { headers: { 'retry-after': '5' } });
      if (pathname === '/fixture-rate-limit') return Response.json({}, { status: 429, headers: { 'retry-after': '1' } });
      if (pathname === `/repos/${REPOSITORY}/installation`) {
        if (installationUnavailable) return Response.json({}, { status: 503, headers: { 'retry-after': '1' } });
        pauseInstallation.admitted();
        await pauseInstallation.resume;
        return Response.json({ id: 1 });
      }
      if (upstreamUnavailable) throw new Error('fixture upstream unavailable');
      if (rejectPull) return Response.json({}, { status: 429, headers: { 'retry-after': '1' } });
      return Response.json(await request(method, pathname + search));
    },
  });
  app.cachedToken = { token: 'fixture-token', expiresAt: f.gate.now() + 2_000_000 };
  const token = app.token.bind(app);
  app.token = async () => {
    const pause = pauseLookup;
    if (pause) {
      pauseLookup = undefined;
      pause.admitted();
      await pause.resume;
    }
    return token();
  };
  for (const key of ['request', 'paginate', 'graphql']) {
    const call = f.github[key];
    f.github[key] = async (...args) => {
      if (key === 'request' && args[0] === 'GET' && (args[1] === `/repos/${REPOSITORY}/pulls/1`
        || args[1].startsWith(`/repos/${REPOSITORY}/pulls?state=open&`))) {
        return app.request(...args);
      }
      const receipt = budget.reserve();
      try {
        dispatched++;
        if (upstreamUnavailable) throw new Error('fixture upstream unavailable');
        return await call(...args);
      } finally { budget.settle(receipt, { status: 200 }); }
    };
  }
  const scheduler = new Scheduler({ store, github: f.github, publisher: new Publisher({ github: f.github, store }),
    approvalGate: f.gate, now: f.gate.now, mode: 'advisory', mergeLaneEnabled: false, log: (event) => f.logs.push(event) });
  const secret = 'fixture-ledger-webhook';
  const server = createWebhookServer({ store, scheduler, secret, appId: f.github.appId, now: f.gate.now,
    fetchImpl: async () => ({ ok: true }) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await scheduler.operations;
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const id = 'revocation-ledger-final-attempt';
  const body = JSON.stringify({ action, label, repository: { full_name: REPOSITORY }, pull_request: f.pulls[0] });
  const response = await fetch(`${base}/github`, { method: 'POST', body, headers: {
    'x-github-event': event, 'x-github-delivery': id,
    'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
  } });
  assert.equal(response.status, 202);
  await scheduler.operations;
  const receipt = () => ({ ...store.get('SELECT state,attempts FROM deliveries WHERE id=?', id) });
  assert.deepEqual(receipt(), { state: 'received', attempts: 1 }, 'a dispatched transport failure consumes an attempt');
  f.advance(20_000);
  upstreamUnavailable = false;
  rejectPull = true;
  await scheduler.retryReceivedNow();
  assert.deepEqual(receipt(), { state: 'received', attempts: 2 }, 'a dispatched HTTP 429 consumes an attempt');
  rejectPull = false;

  f.advance(20_000);
  const updated = () => store.get('SELECT updated_at FROM deliveries WHERE id=?', id).updated_at;
  const lastAttempt = updated();
  const beforeRace = dispatched;
  const admitted = Promise.withResolvers();
  const resume = Promise.withResolvers();
  pauseLookup = { admitted: admitted.resolve, resume: resume.promise };
  const retry = scheduler.retryReceivedNow();
  await admitted.promise;
  try {
    await app.request('GET', '/fixture-backoff'); // Another request closes the window before the PR read reserves.
  } finally {
    resume.resolve();
    await retry;
  }
  assert.equal(dispatched, beforeRace + 1, 'only the concurrent request reached GitHub');
  assert.equal(updated(), lastAttempt, 'an admitted but unsent revocation does not update the retry receipt');
  assert.deepEqual(receipt(), { state: 'received', attempts: 2 });
  assert.equal(result(f).conclusion, 'success');
  assert.equal(result(f, head).conclusion, 'success');
  f.advance(5_000);

  // The PR GET is also unsent when backoff begins during a cold token refresh.
  const warmToken = app.cachedToken;
  app.cachedToken = null;
  const authenticating = Promise.withResolvers();
  const finishLookup = Promise.withResolvers();
  pauseInstallation = { admitted: authenticating.resolve, resume: finishLookup.promise };
  const beforeAuthRace = dispatched;
  const coldRetry = scheduler.retryReceivedNow();
  await authenticating.promise;
  try {
    await assert.rejects(app.send('GET', '/fixture-rate-limit', undefined, warmToken.token), { code: 'github_rate_limited' });
  } finally {
    finishLookup.resolve();
    await coldRetry;
  }
  assert.equal(dispatched, beforeAuthRace + 2, 'only installation lookup and concurrent request dispatched');
  assert.equal(updated(), lastAttempt, 'local backoff during token refresh must also preserve the retry receipt');
  assert.deepEqual(receipt(), { state: 'received', attempts: 2 });
  f.advance(1_000);

  installationUnavailable = true;
  const beforeAuthRetry = dispatched;
  await scheduler.retryReceivedNow();
  assert.equal(dispatched, beforeAuthRetry + 1, '503 sends the auth lookup but no auth retry or PR read');
  assert.equal(updated(), lastAttempt, 'backoff refusing an auth retry must not charge the unsent PR read');
  assert.deepEqual(receipt(), { state: 'received', attempts: 2 });
  app.cachedToken = warmToken;
  f.advance(1_000);

  budget.settle(budget.reserve(), { status: 200, headers: {
    'x-ratelimit-resource': 'core', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '800',
  } });
  const beforeBackoff = dispatched;
  f.advance(280_001);
  await assert.rejects(scheduler.tickNow(), 'the blocked due sweep still exits the tick before replay');
  assert.deepEqual(receipt(), { state: 'received', attempts: 2 });
  const health = await fetch(`${base}/health`);
  assert.equal(health.status, 503);
  assert.deepEqual((await health.json()).approvalGateSweep, {
    lastReturnedAt, failure: 'deferred', reason: 'github_ledger_backoff', until: 800_000,
  });
  assert.equal(dispatched, beforeBackoff, 'reporting the deferral makes no GitHub requests');

  // Simulate a restart between durable receipt of a close and its first dispatch.
  const closed = f.pulls[1];
  const review = store.enqueue({ pr: closed.number, head_sha: closed.head.sha, base_ref: 'main',
    due: f.gate.now(), reason: 'opened' }, f.gate.now());
  store.receiveDelivery('close-before-dispatch', 'pull_request', {
    action: 'closed', repository: { full_name: REPOSITORY },
    pull_request: { ...closed, state: 'closed', merged: false, head: { ...closed.head, repo: { full_name: REPOSITORY } } },
  }, f.gate.now());
  const retargeted = f.pulls[2];
  const retarget = 'retarget-final-attempt';
  store.receiveDelivery(retarget, 'pull_request', {
    action: 'edited', changes: { base: true }, repository: { full_name: REPOSITORY },
    pull_request: { ...retargeted, base: { ref: 'release' }, head: { ...retargeted.head, repo: { full_name: REPOSITORY } } },
  }, f.gate.now());
  store.run('UPDATE deliveries SET attempts=2 WHERE id=?', retarget);
  f.advance(20_000);
  await scheduler.tickNow();
  assert.equal(store.review(review.id).status, 'cancelled', 'local close replay must not wait behind GitHub backoff');
  assert.deepEqual(receipt(), { state: 'received', attempts: 2 }, 'blocked revocation does not stop local replay');
  assert.equal(store.get('SELECT attempts FROM deliveries WHERE id=?', retarget).attempts, 3,
    'an ordinary retarget uses its usual retry accounting');
  for (let tick = 1; tick < 3; tick++) {
    f.advance(20_000);
    await scheduler.tickNow();
    assert.deepEqual(receipt(), { state: 'received', attempts: 2 }, `non-due tick ${tick + 1} must not consume the last retry`);
  }
  f.advance(240_000);
  await assert.rejects(scheduler.tickNow(), 'the next due sweep remains blocked');
  assert.equal(dispatched, beforeBackoff);
  assert.equal(result(f).conclusion, 'success');
  assert.equal(result(f, head).conclusion, 'success');

  f.advance(800_000 - f.gate.now());
  await scheduler.tickNow(); // The sweep is not due, so only delivery replay can revoke the checks.
  assert.deepEqual(receipt(), { state: 'processed', attempts: 3 },
    JSON.stringify(f.logs.filter(({ event }) => event === 'delivery_retry_failed')));
  assert.equal(result(f).conclusion, 'failure');
  assert.equal(result(f, head).conclusion, 'failure');
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', retarget).state, 'received',
    'the exhausted stale retarget is not replayed after backoff');
}

test('ledger backoff before and after admission preserves the final signed dismissal retry', { timeout: 5000 }, async (t) => {
  await retrySignedRevocationThroughBackoff(t, 'pull_request_review', 'dismissed');
});

test('ledger backoff before and after admission preserves the final signed hold retry', { timeout: 5000 }, async (t) => {
  await retrySignedRevocationThroughBackoff(t, 'pull_request', 'labeled');
});

for (const [trigger, observation] of [
  ['dismissal', 'empty'],
  ['hold', 'changed'],
  ['dismissal', 'unavailable'],
]) {
  test(`member ${trigger} revokes stored groups when the queue is ${observation}`, async (t) => {
    const directory = await mkdtemp(join(tmpdir(), 'approval-member-revocation-'));
    const path = join(directory, 'state.sqlite');
    let store = new Store(path);
    t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
    const f = queuedFixture();
    let gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    await gate.reconcile();
    const groups = [sha('d'), sha('e')];
    for (const head of groups) assert.equal(result(f, head).conclusion, 'success');

    store.close();
    store = new Store(path);
    gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    if (observation === 'unavailable') {
      f.github.graphql = async () => { throw new Error('Queue unavailable'); };
    } else {
      f.queue.length = observation === 'changed' ? 1 : 0;
    }
    const before = f.writes.length;
    const pull = f.pulls[trigger === 'hold' ? 1 : 0];
    const label = { name: 'Hold' };
    if (trigger === 'hold') pull.labels = [label];
    else f.reviews.set(pull.number, [{ ...approved()[0], state: 'DISMISSED' }]);
    const event = trigger === 'hold' ? 'pull_request' : 'pull_request_review';
    const payload = {
      action: trigger === 'hold' ? 'labeled' : 'dismissed',
      label, repository: { full_name: repository }, pull_request: pull,
    };
    if (trigger === 'hold') {
      const publisher = new Publisher({ github: f.github, store });
      const scheduler = new Scheduler({ store, github: f.github, publisher, approvalGate: gate,
        mode: 'advisory', mergeLaneEnabled: false });
      const secret = 'synthetic-webhook-secret';
      const server = createWebhookServer({ store, scheduler, secret, appId: f.github.appId });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const body = JSON.stringify(payload);
        const headers = { 'x-github-event': event, 'x-github-delivery': 'hold-fixture',
          'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` };
        const url = `http://127.0.0.1:${server.address().port}/github`;
        assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 202);
        await scheduler.operations;
        assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', 'hold-fixture').state, 'processed');
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
    } else {
      const delivery = gate.delivery(event, payload);
      if (observation === 'unavailable') await assert.rejects(delivery, /revocation incomplete/u);
      else await delivery;
    }

    const affected = trigger === 'hold' ? [sha('e')] : groups;
    for (const head of groups) assert.equal(result(f, head).conclusion, affected.includes(head) ? 'failure' : 'success', head);
    assert.deepEqual(f.writes.slice(before).map(({ head_sha, conclusion }) => [head_sha, conclusion]).sort(),
      [pull.head.sha, ...affected].map((head) => [head, 'failure']).sort());
    assert.equal(result(f, f.pulls[2].head.sha).conclusion, 'success');
  });
}

for (const observation of [
  'final PR list', 'hold live PR read', 'dismissal receipt confirmation', 'hold failure queue read',
  'healthy-path queue read', 'later queue head', 'partial queue read',
  'receipt confirmation after queue drift', 'final PR list after queue drift',
  'closed live PR read', 'closed receipt confirmation', 'paginated final PR list',
]) {
  test(`head drift observed in ${observation} fails the new head and stored groups`, async () => {
    const f = queuedFixture();
    const pull = f.pulls[0];
    const next = sha('9');
    const entries = f.queue.splice(0);
    pull.head = { sha: next };
    f.reviews.set(1, approved(next));
    await f.delivery('pull_request_review', 'submitted');
    assert.equal(result(f, next).conclusion, 'success');

    f.queue.push(...entries);
    pull.head = { sha: sha('a') };
    f.reviews.set(1, approved());
    await f.gate.reconcile();
    f.queue.length = 0;
    for (const group of [sha('d'), sha('e')]) assert.equal(result(f, group).conclusion, 'success');

    const before = f.writes.length;
    const graphql = f.github.graphql;
    const laterRestDrift = observation.endsWith('after queue drift');
    let queueReads = 0;
    const move = () => {
      pull.head = { sha: next };
      if (observation.startsWith('hold')) pull.labels = [{ name: 'hold' }];
    };
    if (observation === 'paginated final PR list') {
      const request = f.github.request;
      let firstPages = 0;
      f.github.request = (method, endpoint, body) => {
        if (method === 'GET' && endpoint.startsWith(`${root}/pulls?`)) {
          const page = new URL(endpoint, 'https://api.github.com').searchParams.get('page');
          if (page === '1' && ++firstPages === 2) {
            return [...Array.from({ length: 99 }, (_, i) => pr(i + 10, sha('7'))), pr(1, sha('8'))];
          }
          if (page === '2') return [pr(1, next)];
        }
        return request(method, endpoint, body);
      };
    } else if (observation === 'final PR list') {
      f.github.graphql = (...args) => { move(); return graphql(...args); };
    } else if (observation === 'partial queue read') {
      f.github.graphql = async (query, variables) => {
        if (variables.after) throw new Error('Second queue page unavailable');
        if (++queueReads !== 1) return graphql(query, variables); // Fallback sees an empty queue.
        move();
        return { repository: { mergeQueue: { entries: {
          nodes: [{ position: 1, state: 'QUEUED', headCommit: null, pullRequest: { number: 1, headRefOid: next } }],
          totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 'second' },
        } } } };
      };
    } else if (observation.endsWith('queue read') || observation === 'later queue head' || laterRestDrift) {
      // A hold on H1 skips further live PR reads; only the queue reports H2.
      if (observation.startsWith('hold')) pull.labels = [{ name: 'hold' }];
      f.github.graphql = (...args) => {
        queueReads++;
        if (observation === 'final PR list after queue drift' && queueReads === 2) f.queue.length = 0;
        else {
          if (observation !== 'healthy-path queue read') move();
          f.queue.splice(0, f.queue.length, {
            position: 1, state: 'QUEUED', headCommit: null,
            pullRequest: { number: 1, headRefOid: laterRestDrift ? sha('8') : next },
          });
        }
        return graphql(...args);
      };
    }
    if (observation.includes('receipt confirmation')) f.reviews.set(1, []);
    if (['dismissal receipt confirmation', 'hold live PR read', 'later queue head', 'closed live PR read',
      'closed receipt confirmation'].includes(observation)) {
      const request = f.github.request;
      let liveReads = 0;
      f.github.request = (method, endpoint, body) => {
        if (method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === 2) {
          if (observation === 'later queue head') pull.head = { sha: sha('8') };
          else move();
          if (observation.startsWith('closed')) pull.state = 'closed';
        }
        return request(method, endpoint, body);
      };
    }

    if (observation.startsWith('hold')) {
      await f.gate.delivery('pull_request', {
        action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: pull,
      });
    } else {
      await f.delivery('pull_request_review', 'dismissed');
    }
    assert.equal(result(f, next).conclusion, 'failure');
    assert.match(result(f, next).output.summary, /head changed during evaluation; re-evaluating/u);
    assert.deepEqual(f.writes.slice(before).filter((check) => check.head_sha === next)
      .map((check) => check.conclusion), ['failure']);
    for (const group of [sha('d'), sha('e')]) assert.equal(result(f, group).conclusion, 'failure');
    assert.equal(result(f, sha('f')).conclusion, 'success');
    if (observation === 'later queue head' || laterRestDrift || observation === 'paginated final PR list') {
      assert.equal(result(f, sha('8')), undefined, 'only fail the last changed head');
    }
    if (observation === 'partial queue read' || observation === 'final PR list after queue drift') {
      assert.equal(queueReads, 2, 'existing queue fallback ran');
    } else if (observation === 'healthy-path queue read' || observation === 'hold failure queue read') {
      assert.equal(queueReads, 1, 'reuse the queue read for invalidation');
    }

    f.github.graphql = graphql;
    f.queue.length = 0;
    pull.head = { sha: next };
    pull.state = 'open';
    pull.labels = [];
    f.reviews.set(1, approved(next));
    await f.delivery('pull_request_review', 'submitted');
    assert.equal(result(f, next).conclusion, 'success');
  });
}

test('a budget-blocked changed-head write cannot starve the visible group invalidation', async () => {
  const f = queuedFixture();
  const next = sha('9');
  const entries = f.queue.splice(0);
  f.pulls[0].head = { sha: next };
  f.reviews.set(1, approved(next));
  await f.delivery('pull_request_review', 'submitted');
  f.queue.push(...entries);
  f.pulls[0].head = { sha: sha('a') };
  f.reviews.set(1, approved());
  await f.gate.reconcile();
  f.queue.length = 1;
  const group = f.queue[0].headCommit.oid;
  for (const head of [sha('a'), next, group]) assert.equal(result(f, head).conclusion, 'success');

  let remaining = 3; // Fail H1, read the queue, fail the visible group.
  const reserve = () => {
    if (remaining-- <= 0) throw new Error('Review request budget exhausted');
  };
  const request = f.github.request;
  const graphql = f.github.graphql;
  let liveReads = 0;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === 2) {
      f.pulls[0].head = { sha: next };
    }
    if (method === 'PATCH') reserve();
    return request(method, endpoint, body);
  };
  f.github.graphql = (...args) => { reserve(); return graphql(...args); };

  const delivery = f.delivery('pull_request_review', 'dismissed');
  await assert.rejects(delivery);
  assert.equal(result(f, group).conclusion, 'failure');
  assert.equal(result(f).conclusion, 'failure');
  await assert.rejects(delivery, /budget exhausted/u);
});

test('dismissing a human review leaves groups green when App approval still passes', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.queue.length = 0;
  f.reviews.get(1).push({ id: 2, state: 'DISMISSED', user: { id: bot.id + 1, login: 'maintainer' },
    commit_id: sha('a'), submitted_at: '2026-11-12T13:00:00Z' });
  await f.delivery('pull_request_review', 'dismissed');
  for (const head of [sha('a'), sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'success');
});

test('a held peer on another base revokes groups on the evaluated member head', async () => {
  const f = queuedFixture();
  const peer = pr(4);
  f.pulls.push(peer);
  f.reviews.set(4, approved());
  await f.gate.reconcile();
  peer.base = { ref: 'release' };
  peer.labels = [{ name: 'hold' }];
  f.queue.length = 0;
  await f.delivery('pull_request_review', 'dismissed');
  for (const head of [sha('a'), sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'failure');
});

for (const denial of ['dismissal', 'hold', 'draft', 'Gate', 'dismissal after head drift', 'dismissal with late head drift']) {
  test(`nonmember ${denial} affects only omitted groups with a member at the denied head`, async () => {
    const f = queuedFixture();
    const head = sha('b');
    const replacement = sha('9');
    const lateDrift = denial === 'dismissal with late head drift';
    const peer = pr(4, lateDrift ? replacement : head);
    f.pulls.push(peer);
    if (lateDrift) {
      f.reviews.set(peer.number, approved(replacement));
      await f.delivery('pull_request_review', 'submitted', peer);
      assert.equal(result(f, replacement).conclusion, 'success');
      peer.head = { sha: head };
    }
    f.reviews.set(peer.number, approved(head));
    await f.gate.reconcile();
    for (const group of [head, sha('d'), sha('e')]) assert.equal(result(f, group).conclusion, 'success');

    // Keep the synthetic refs live, but omit both built entries from the queue read.
    f.queue.length = 0;
    const reviewDenied = denial.startsWith('dismissal');
    if (reviewDenied) f.reviews.set(peer.number, [{ ...approved(head)[0], state: 'DISMISSED' }]);
    if (denial === 'hold') peer.labels = [{ name: 'hold' }];
    if (denial === 'draft') peer.draft = true;
    if (denial === 'Gate') peer.body = '- [ ] Gate: owner sign-off';
    const drift = denial === 'dismissal after head drift';
    const before = f.writes.length;
    const sharedGroupCheck = result(f, sha('e')).id;
    const request = f.github.request;
    let queueReads = 0;
    let receiptReads = 0;
    const graphql = f.github.graphql;
    f.github.graphql = (...args) => { queueReads++; return graphql(...args); };
    f.github.request = async (method, endpoint, body) => {
      if (method === 'GET' && githubPriority() === 'presentation') {
        assert.equal(endpoint, `${root}/pulls/4`);
        assert.equal(queueReads, 1, 'visible queue invalidation runs first');
        receiptReads++;
        if (lateDrift) peer.head = { sha: replacement };
      }
      if (drift && method === 'GET' && endpoint.startsWith(`${root}/pulls/4/reviews?`)) {
        peer.head = { sha: replacement };
      }
      if (lateDrift && method === 'PATCH' && endpoint === `${root}/check-runs/${result(f, replacement).id}`) {
        assert.notEqual(githubPriority(), 'presentation', 'replacement revocation uses the delivery budget');
      }
      if (method === 'PATCH' && endpoint === `${root}/check-runs/${sharedGroupCheck}`) {
        assert.equal(githubPriority(), 'presentation');
        assert.equal(queueReads, 1, 'visible queue invalidation runs first');
      }
      return request(method, endpoint, body);
    };

    if (denial === 'hold') {
      await f.gate.delivery('pull_request', {
        action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: peer,
      });
    } else {
      await f.delivery('pull_request_review', 'dismissed', peer);
    }

    assert.equal(result(f, head).conclusion, 'failure');
    assert.equal(result(f, sha('d')).conclusion, 'success');
    assert.equal(result(f, sha('e')).conclusion, drift || lateDrift ? 'success' : 'failure');
    if (lateDrift) {
      assert.equal(result(f, replacement).conclusion, 'failure');
      assert.deepEqual(f.writes.slice(before).map((write) => write.head_sha), [head, replacement]);
    }
    assert.equal(queueReads, 1, 'no extra queue discovery');
    assert.equal(receiptReads, reviewDenied ? 1 : 0);
    assert.ok(f.writes.slice(before).every((write) => write.conclusion === 'failure'));
  });
}

for (const [action, deny] of [
  ['converted_to_draft', (pull) => { pull.draft = true; }],
  ['edited', (pull) => { pull.body = '- [ ] Gate: owner sign-off'; }],
]) {
  test(`native ${action} fails the PR and visible group before an omitted live group`, async () => {
    const f = queuedFixture();
    await f.gate.reconcile();
    const [visible, omitted] = f.queue.map((entry) => entry.headCommit.oid);
    const head = f.pulls[0].head.sha;
    for (const sha of [head, visible, omitted]) assert.equal(result(f, sha).conclusion, 'success');
    f.queue.pop(); // The second group's ref is still live.
    const snapshot = structuredClone(f.pulls[0]);
    deny(f.pulls[0]);

    const failures = [];
    const request = f.github.request;
    f.github.request = async (method, endpoint, body) => {
      const response = await request(method, endpoint, body);
      if (body?.conclusion === 'failure') failures.push([response.head_sha, githubPriority() ?? 'normal']);
      return response;
    };
    await f.delivery('pull_request', action, snapshot);
    assert.deepEqual(failures, [[head, 'normal'], [visible, 'normal'], [omitted, 'presentation']]);
    for (const sha of [head, visible, omitted]) assert.equal(result(f, sha).conclusion, 'failure');

    const deniedSnapshot = structuredClone(f.pulls[0]);
    f.pulls[0].draft = false;
    f.pulls[0].body = '- [x] Gate: owner sign-off';
    await f.delivery('pull_request', action === 'converted_to_draft' ? 'ready_for_review' : 'edited');
    assert.equal(result(f, head).conclusion, 'success');

    const currentHead = sha('9');
    f.pulls[0].head.sha = currentHead;
    f.reviews.set(1, approved(currentHead));
    await f.delivery('pull_request', 'synchronize');
    const rebuilt = sha('8');
    f.queue[0].headCommit.oid = rebuilt;
    f.queue[0].pullRequest.headRefOid = currentHead;
    f.refs[0].object.sha = rebuilt;
    await f.gate.delivery('merge_group', { ...f.payload, merge_group: {
      ...f.payload.merge_group, head_sha: rebuilt, base_sha: sha('c'), head_ref: f.refs[0].ref,
    } });
    assert.equal(result(f, rebuilt).conclusion, 'success');
    failures.length = 0;
    await f.delivery('pull_request', action, deniedSnapshot);
    assert.deepEqual(failures, []);
    assert.equal(result(f, currentHead).conclusion, 'success');
    assert.equal(result(f, rebuilt).conclusion, 'success');
    assert.equal(result(f, omitted).conclusion, 'failure');
  });

  test(`native ${action} revokes an omitted group containing the denied PR's former head`, async () => {
    const f = queuedFixture();
    await f.gate.reconcile();
    const [unrelated, affected] = f.queue.map((entry) => entry.headCommit.oid);
    assert.equal(result(f, unrelated).conclusion, 'success');
    assert.equal(result(f, affected).conclusion, 'success');
    f.queue.length = 0; // Leave both refs live.
    const pull = f.pulls[1];
    const currentHead = sha('9');
    // Simulate the denied event's snapshot arriving after a subsequent push.
    deny(pull);
    const snapshot = structuredClone(pull);
    pull.head.sha = currentHead;
    f.reviews.set(2, approved(currentHead));
    await f.delivery('pull_request', action, snapshot);
    assert.equal(result(f, currentHead).conclusion, 'failure');
    assert.equal(result(f, affected).conclusion, 'failure');
    assert.equal(result(f, unrelated).conclusion, 'success');
  });

  test(`native ${action} revokes omitted main groups after a live retarget`, async () => {
    const f = queuedFixture();
    await f.gate.reconcile();
    const [unrelated, affected] = f.queue.map((entry) => entry.headCommit.oid);
    assert.equal(result(f, affected).conclusion, 'success');
    f.queue.pop();
    const pull = f.pulls[1];
    const snapshot = structuredClone(pull);
    deny(pull);
    pull.base.ref = 'release';
    await f.delivery('pull_request', action, snapshot);
    assert.equal(result(f, pull.head.sha).conclusion, 'failure');
    assert.equal(result(f, affected).conclusion, 'failure');
    assert.equal(result(f, unrelated).conclusion, 'success');
  });
}

test('a live Gate veto after head drift revokes an omitted group sharing the new head', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  const omitted = f.queue.pop().headCommit.oid;
  const visible = f.queue[0].headCommit.oid;
  assert.equal(result(f, omitted).conclusion, 'success');
  const pull = f.pulls[2]; // Not a queue member.
  pull.body = '- [ ] Gate: owner sign-off';
  const snapshot = structuredClone(pull);
  const nextHead = f.pulls[1].head.sha;
  const request = f.github.request;
  let reads = 0;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/3` && ++reads === 2) {
      pull.head.sha = nextHead;
    }
    return request(method, endpoint, body);
  };
  await f.delivery('pull_request', 'edited', snapshot);
  assert.equal(result(f, nextHead).conclusion, 'failure');
  assert.equal(result(f, omitted).conclusion, 'failure');
  assert.equal(result(f, visible).conclusion, 'success');
});

test('a Gate edit still observes a head move after the first native PR read', async () => {
  const nextHead = sha('b');
  const f = fixture({ pulls: [pr(1), pr(2, nextHead)] });
  await f.gate.reconcile();
  assert.equal(result(f, nextHead).conclusion, 'success');
  const pull = f.pulls[0];
  pull.body = '- [ ] Gate: owner sign-off';
  const snapshot = structuredClone(pull);
  const request = f.github.request;
  let reads = 0;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++reads === 2) {
      pull.head.sha = nextHead;
    }
    return request(method, endpoint, body);
  };
  await f.delivery('pull_request', 'edited', snapshot);
  assert.equal(result(f, snapshot.head.sha).conclusion, 'failure');
  assert.equal(result(f, nextHead).conclusion, 'failure');
});

test('a Gate cleared before the evaluation read leaves an exact queued group green', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  const head = f.queue[0].headCommit.oid;
  assert.equal(result(f, head).conclusion, 'success');
  const pull = f.pulls[0];
  pull.body = '- [ ] Gate: owner sign-off';
  const snapshot = structuredClone(pull);
  const request = f.github.request;
  let reads = 0;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++reads === 2) {
      pull.body = '- [x] Gate: owner sign-off';
    }
    return request(method, endpoint, body);
  };
  const before = f.writes.length;
  await f.delivery('pull_request', 'edited', snapshot);
  assert.equal(result(f).conclusion, 'success');
  assert.equal(result(f, head).conclusion, 'success');
  assert.ok(f.writes.slice(before).every((write) => write.conclusion !== 'failure'));
});

test('signed native draft completes without replay when an omitted group write fails', async (t) => {
  const f = queuedFixture();
  await f.gate.reconcile();
  const omitted = f.queue.pop().headCommit.oid;
  const checkId = result(f, omitted).id;
  let missed = false;
  const request = f.github.request;
  f.github.request = async (method, endpoint, body) => {
    if (method === 'PATCH' && endpoint === `${root}/check-runs/${checkId}` && body.conclusion === 'failure') {
      missed = true;
      throw new Error('Receipt write unavailable');
    }
    return request(method, endpoint, body);
  };
  const store = new Store(':memory:');
  const scheduler = new Scheduler({ store, github: f.github, publisher: new Publisher({ github: f.github, store }),
    approvalGate: f.gate, mode: 'advisory', mergeLaneEnabled: false });
  const secret = 'fixture-native-draft';
  const server = createWebhookServer({ store, scheduler, secret, appId: f.github.appId });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
  });
  const pull = f.pulls[0];
  pull.draft = true;
  const id = 'native-draft-receipt-miss';
  const body = JSON.stringify({ action: 'converted_to_draft', repository: { full_name: repository }, pull_request: pull });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/github`, { method: 'POST', body, headers: {
    'x-github-event': 'pull_request', 'x-github-delivery': id,
    'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}`,
  } });
  assert.equal(response.status, 202);
  await scheduler.operations;
  assert.equal(missed, true);
  assert.equal(result(f).conclusion, 'failure');
  assert.equal(result(f, omitted).conclusion, 'success');
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'processed');

  f.github.request = request;
  f.advance();
  await f.gate.reconcile();
  assert.equal(result(f, omitted).conclusion, 'failure');
});

test('a hold on a retargeted member revokes its omitted groups', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.pulls[0].base = { ref: 'release' };
  f.pulls[0].labels = [{ name: 'hold' }];
  f.queue.length = 0;
  await f.gate.delivery('pull_request', {
    action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: f.pulls[0],
  });
  for (const head of [sha('a'), sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'failure');
});

test('a same-head hold observed during a base change revokes omitted groups', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.queue.length = 0;
  const request = f.github.request;
  let liveReads = 0;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === 2) {
      f.pulls[0].base = { ref: 'release' };
      f.pulls[0].labels = [{ name: 'hold' }];
    }
    return request(method, endpoint, body);
  };
  await f.delivery('pull_request_review', 'dismissed');
  for (const head of [sha('a'), sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'failure');
});

test('a live hold revokes stored groups when reviewer identity is unavailable after restart', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'approval-held-restart-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const f = queuedFixture();
  await new ApprovalGate({ github: f.github, store, now: f.gate.now }).reconcile();
  store.close();
  store = new Store(path);
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  f.queue.length = 0;
  f.pulls[0].labels = [{ name: 'hold' }];
  const request = f.github.request;
  f.github.request = async (method, endpoint, body) => {
    if (method === 'GET' && endpoint.startsWith('/users/')) throw new Error('Review App identity unavailable');
    return request(method, endpoint, body);
  };
  await gate.delivery('pull_request', {
    action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: f.pulls[0],
  });
  for (const head of [sha('a'), sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'failure');
});

test('a cold held delivery revokes the visible group within the remaining request budget', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.queue.length = 1;
  f.pulls[0].labels = [{ name: 'hold' }];
  const gate = new ApprovalGate({ github: f.github, now: f.gate.now });
  await gate.publish(sha('a'), 'success', 'Prior live approval');
  await gate.publish(sha('d'), 'success', 'Prior live approval');
  const request = f.github.request;
  const graphql = f.github.graphql;
  let remaining = 5;
  const reserve = () => {
    if (remaining-- <= 0) throw new Error('Review request budget exhausted');
  };
  f.github.request = (method, endpoint, body) => {
    reserve();
    if (method === 'GET' && endpoint.startsWith('/users/')) throw new Error('Review App identity unavailable');
    return request(method, endpoint, body);
  };
  f.github.graphql = (...args) => {
    reserve();
    return graphql(...args);
  };
  await gate.delivery('pull_request', {
    action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: f.pulls[0],
  });
  assert.equal(result(f, sha('a')).conclusion, 'failure');
  assert.equal(result(f, sha('d')).conclusion, 'failure');
});

test('a peer that leaves the evaluated SHA cannot revoke the member’s omitted groups', async () => {
  const f = queuedFixture();
  const peer = pr(4);
  f.pulls.push(peer);
  f.reviews.set(4, approved());
  await f.gate.reconcile();
  f.queue.length = 0;
  const request = f.github.request;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint.startsWith(`${root}/pulls/4/reviews?`)) {
      peer.head.sha = sha('9');
      f.reviews.set(4, []);
    }
    return request(method, endpoint, body);
  };
  await f.delivery('pull_request_review', 'dismissed');
  for (const head of [sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'success');
});

test('a same-page peer hold revokes member groups despite an earlier review lookup failure', async () => {
  const f = queuedFixture();
  const peer = pr(4);
  f.pulls.push(peer);
  f.reviews.set(4, approved());
  await f.gate.reconcile();
  assert.equal(result(f, sha('e')).conclusion, 'success');
  peer.labels = [{ name: 'hold' }];
  f.queue.length = 0;
  const request = f.github.request;
  let reads = 0;
  f.github.request = async (method, endpoint, body) => {
    if (method === 'GET' && endpoint.startsWith(`${root}/pulls/1/reviews?`) && ++reads === 3) {
      throw new Error('Review lookup temporarily unavailable');
    }
    return request(method, endpoint, body);
  };
  await f.delivery('pull_request_review', 'dismissed');
  for (const head of [sha('a'), sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'failure');
});

test('a failed shared-head review read alone does not revoke stored group authority', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.queue.length = 0;
  const request = f.github.request;
  let reads = 0;
  f.github.request = async (method, endpoint, body) => {
    if (method === 'GET' && endpoint.startsWith(`${root}/pulls/1/reviews?`) && ++reads === 3) {
      throw new Error('Review lookup temporarily unavailable');
    }
    return request(method, endpoint, body);
  };
  await f.delivery('pull_request_review', 'dismissed');
  assert.equal(result(f).conclusion, 'failure');
  for (const head of [sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'success');
});

test('dismissal observed on the final approval read still revokes a known group', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.queue.length = 0;
  const graphql = f.github.graphql;
  f.github.graphql = async (...args) => {
    f.reviews.set(1, [{ ...approved()[0], state: 'DISMISSED' }]);
    return graphql(...args);
  };
  await f.delivery('pull_request_review', 'dismissed');
  for (const head of [sha('a'), sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'failure');
});

test('a confirmed hold revokes member groups even if the review lookup fails', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.queue.length = 0;
  f.pulls[0].labels = [{ name: 'hold' }];
  const request = f.github.request;
  f.github.request = async (method, endpoint, body) => {
    if (method === 'GET' && endpoint.startsWith(`${root}/pulls/1/reviews?`)) throw new Error('Review lookup unavailable');
    return request(method, endpoint, body);
  };
  await f.gate.delivery('pull_request', {
    action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: f.pulls[0],
  });
  for (const head of [sha('a'), sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'failure');
});

test('the visible affected group gets the remaining budget before historical receipts', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  const currentHead = sha('9');
  f.queue.length = 1;
  f.queue[0].headCommit = { oid: currentHead };
  f.refs[0].object = { sha: currentHead };
  await f.gate.delivery('merge_group', { ...f.payload, merge_group: {
    ...f.payload.merge_group, head_sha: currentHead, base_sha: sha('c'), head_ref: f.refs[0].ref,
  } });
  assert.equal(result(f, currentHead).conclusion, 'success');
  f.reviews.set(1, [{ ...approved()[0], state: 'DISMISSED' }]);
  const request = f.github.request;
  const graphql = f.github.graphql;
  let remaining = 3; // Evaluated PR head invalidation, one queue read, one group invalidation.
  const reserve = () => {
    if (remaining-- <= 0) throw new Error('Review request budget exhausted');
  };
  f.github.request = (method, endpoint, body) => {
    if (method === 'PATCH') reserve();
    return request(method, endpoint, body);
  };
  f.github.graphql = (...args) => {
    reserve();
    return graphql(...args);
  };
  await assert.rejects(f.delivery('pull_request_review', 'dismissed'));
  assert.equal(result(f, sha('a')).conclusion, 'failure');
  assert.equal(result(f, currentHead).conclusion, 'failure');
  for (const head of [sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'success');
});

for (const listedAttempt of ['last slot', 'lost response']) {
  test(`listed receipt gets priority and a ${listedAttempt} does not hide other revocations`, async (t) => {
    const f = queuedFixture();
    const peer = pr(4);
    f.pulls.push(peer);
    f.reviews.set(4, approved());
    await f.gate.reconcile();

    const later = sha('9');
    f.queue.splice(0, f.queue.length, {
      position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: later },
      pullRequest: { number: peer.number, headRefOid: sha('a') },
    });
    const ref = 'refs/heads/gh-readonly-queue/main/pr-4-fixture';
    f.refs.push({ ref, object: { sha: later } });
    await f.gate.delivery('merge_group', { ...f.payload, merge_group: {
      ...f.payload.merge_group, head_sha: later, base_sha: sha('c'), head_ref: ref,
    } });
    for (const head of [sha('d'), sha('e'), later]) assert.equal(result(f, head).conclusion, 'success');

    f.queue.length = 0;
    peer.labels = [{ name: 'hold' }];
    const request = f.github.request;
    if (listedAttempt === 'last slot') {
      const store = new Store(':memory:');
      t.after(() => store.close());
      const budget = new GitHubBudget({
        store, scope: 'approval-budget', now: f.gate.now,
        limits: { presentation: { charge: 2 } }, // PR head PATCH and one receipt PATCH.
      });
      const app = new GitHubApp({
        appId: f.github.appId, repo: repository, budget, now: f.gate.now,
        privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
        fetchImpl: async (url, { method, body }) => Response.json(await request(method, new URL(url).pathname, JSON.parse(body))),
      });
      app.token = async () => 'fixture';
      f.github.request = (method, endpoint, body) => method === 'PATCH'
        ? app.request(method, endpoint, body)
        : request(method, endpoint, body);
    } else {
      f.github.request = async (method, endpoint, body) => {
        const response = await request(method, endpoint, body);
        if (method === 'PATCH' && response.head_sha === later) throw new Error('Accepted receipt PATCH response was lost');
        return response;
      };
    }
    const before = f.writes.length;
    const delivery = f.gate.delivery('pull_request', {
      action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: peer,
    });
    if (listedAttempt === 'last slot') await delivery;
    else await assert.rejects(delivery, /authority could not be fully revoked/u);

    const writtenHeads = listedAttempt === 'last slot' ? [sha('a'), later] : [sha('a'), later, sha('d'), sha('e')];
    assert.deepEqual(f.writes.slice(before).map(({ head_sha, conclusion }) => [head_sha, conclusion]),
      writtenHeads.map((head) => [head, 'failure']));
  });
}

test('a SHA-only confirmation cannot spend the last slot needed for known drift revocation', async (t) => {
  const f = queuedFixture();
  const head = sha('b');
  const next = sha('9');
  await f.gate.delivery('merge_group', f.payload);
  const original = sha('e');
  const extra = sha('8');
  const extraRef = 'refs/heads/gh-readonly-queue/main/pr-2-extra';
  f.queue.splice(0, f.queue.length, {
    position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: extra },
    pullRequest: { number: 2, headRefOid: head },
  });
  f.refs.push({ ref: extraRef, object: { sha: extra } });
  await f.gate.delivery('merge_group', { ...f.payload, merge_group: {
    ...f.payload.merge_group, head_sha: extra, base_sha: sha('c'), head_ref: extraRef,
  } });
  for (const group of [original, extra]) assert.equal(result(f, group).conclusion, 'success');
  await f.delivery('pull_request_review', 'submitted', f.pulls[1]);
  assert.equal(result(f, head).conclusion, 'success');

  f.pulls[0].head = { sha: head };
  f.reviews.set(1, [{ ...approved(head)[0], state: 'DISMISSED' }]);
  const graphql = f.github.graphql;
  f.github.graphql = (...args) => {
    f.pulls[0].head = { sha: next };
    f.queue.splice(0, f.queue.length, {
      position: 1, state: 'QUEUED', headCommit: null, pullRequest: { number: 1, headRefOid: next },
    });
    return graphql(...args);
  };
  const store = new Store(':memory:');
  t.after(() => store.close());
  const budget = new GitHubBudget({
    store, scope: 'approval-budget', now: f.gate.now,
    limits: { presentation: { charge: 3 } }, // Two PR head writes and one receipt PATCH.
  });
  const request = f.github.request;
  const app = new GitHubApp({
    appId: f.github.appId, repo: repository, budget, now: f.gate.now,
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => Response.json(await request(method, new URL(url).pathname,
      body === undefined ? undefined : JSON.parse(body))),
  });
  app.token = async () => 'fixture';
  f.github.request = (method, endpoint, body) => method !== 'GET' || githubPriority() === 'presentation'
    ? app.request(method, endpoint, body)
    : request(method, endpoint, body);

  await f.delivery('pull_request_review', 'dismissed');
  for (const target of [head, next, original]) assert.equal(result(f, target).conclusion, 'failure', target);
  assert.equal(result(f, extra).conclusion, 'success');
});

test('a historical revocation spends reserved capacity and leaves headroom for the next visible group', async (t) => {
  const f = queuedFixture();
  await f.gate.reconcile();
  const currentHead = sha('9');
  f.queue.shift();
  Object.assign(f.queue[0], { position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: currentHead } });
  f.refs[1].object = { sha: currentHead };
  await f.gate.delivery('merge_group', { ...f.payload, merge_group: {
    ...f.payload.merge_group, head_sha: currentHead, base_sha: sha('c'),
  } });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const budget = new GitHubBudget({
    store, scope: 'approval-budget', now: f.gate.now,
    limits: { presentation: { charge: 6 }, review: { charge: 12 } },
    revocationReserve: 1,
  });
  const meter = (operation) => (...args) => {
    const receipt = budget.reserve(githubPriority() ?? 'review');
    budget.settle(receipt, { status: 200 });
    return operation(...args);
  };
  const request = f.github.request;
  const app = new GitHubApp({
    appId: f.github.appId, repo: repository, budget, now: f.gate.now,
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => Response.json(await request(method, new URL(url).pathname, JSON.parse(body))),
  });
  app.token = async () => 'fixture';
  const get = meter(request);
  f.github.request = (method, endpoint, body, guard, options) => method === 'PATCH'
    ? app.request(method, endpoint, body, guard, options)
    : get(method, endpoint, body);
  f.github.graphql = meter(f.github.graphql);
  f.github.paginate = meter(f.github.paginate);
  f.reviews.set(1, [{ ...approved()[0], state: 'DISMISSED' }]);
  f.reviews.set(2, [{ ...approved(sha('b'))[0], state: 'DISMISSED' }]);
  await f.delivery('pull_request_review', 'dismissed');
  assert.equal(result(f, sha('d')).conclusion, 'failure');
  assert.equal(result(f, currentHead).conclusion, 'success');
  assert.equal(budget.snapshot().revocationReserve.used, 1);
  await f.delivery('pull_request_review', 'dismissed', f.pulls[1]);
  assert.equal(result(f, sha('b')).conclusion, 'failure');
  assert.equal(result(f, currentHead).conclusion, 'failure');
});

test('a dispatched historical write whose retry is deferred surfaces the failed revocation', async (t) => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.queue.length = 0;
  const store = new Store(':memory:');
  t.after(() => store.close());
  const budget = new GitHubBudget({
    store, scope: 'approval-budget', now: f.gate.now,
    limits: { presentation: { charge: 2 } },
  });
  const request = f.github.request;
  const blockedId = result(f, sha('d')).id;
  const app = new GitHubApp({
    appId: f.github.appId, repo: repository, budget, now: f.gate.now, sleep: async () => {},
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => {
      const endpoint = new URL(url).pathname;
      if (endpoint === `${root}/check-runs/${blockedId}`) return new Response('Temporary failure', { status: 500 });
      return Response.json(await request(method, endpoint, JSON.parse(body)));
    },
  });
  app.token = async () => 'fixture';
  f.github.request = (method, endpoint, body) => method === 'PATCH'
    ? app.request(method, endpoint, body)
    : request(method, endpoint, body);
  f.reviews.set(1, [{ ...approved()[0], state: 'DISMISSED' }]);
  await assert.rejects(f.delivery('pull_request_review', 'dismissed'), /could not be fully revoked/);
  assert.equal(result(f, sha('a')).conclusion, 'failure');
  assert.equal(result(f, sha('d')).conclusion, 'success');
});

test('denial of a different SHA does not revoke a stored member head', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.queue.length = 0;
  const evaluated = sha('9');
  f.pulls[0].head.sha = evaluated;
  await f.delivery('pull_request_review', 'dismissed');
  assert.equal(result(f, evaluated).conclusion, 'failure');
  for (const head of [sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'success');
});

test('a failed group write follows the held PR head failure without revoking an unrelated legacy group', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  const old = structuredClone(f.pulls[1]);
  const currentHead = f.pulls[1].head.sha;
  old.head.sha = f.pulls[2].head.sha;
  f.pulls[1].labels = [{ name: 'hold' }];
  f.queue.pop();
  f.gate.dependencies.set(sha('d'), null);
  assert.equal(result(f, currentHead).conclusion, 'success');
  const before = f.writes.length;
  const request = f.github.request;
  let lostResponse = false;
  f.github.request = async (method, endpoint, body) => {
    const response = await request(method, endpoint, body);
    if (!lostResponse && method === 'PATCH' && response.head_sha === sha('e') && body.conclusion === 'failure') {
      lostResponse = true;
      throw new Error('Group check write accepted but response lost');
    }
    return response;
  };
  await assert.rejects(f.gate.delivery('pull_request', {
    action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: old,
  }));
  assert.deepEqual(f.writes.slice(before).map(({ head_sha, conclusion }) => [head_sha, conclusion]),
    [currentHead, sha('e')].map((head) => [head, 'failure']));
  assert.equal(result(f, sha('d')).conclusion, 'success');
});

test('an open PR keeps its synthetic receipt observed even when publication is deferred', async () => {
  const f = queuedFixture();
  const syntheticHead = sha('e');
  await f.gate.reconcile();
  assert.equal(result(f, syntheticHead).conclusion, 'success');

  f.queue.pop();
  f.refs.pop();
  f.pulls[2].head.sha = syntheticHead;
  f.reviews.set(3, approved(syntheticHead));
  const writes = f.writes.length;
  f.advance();
  await f.gate.reconcile();

  assert.equal(f.writes.slice(writes).some((write) => write.head_sha === syntheticHead), false);
  assert.equal(f.gate.isKnownSyntheticHead(syntheticHead), true);
});

test('a later unbuilt queue entry does not block the earlier group or acquire authority itself', async () => {
  const f = unbuiltTailFixture();
  f.pulls[1].labels = [{ name: 'hold' }];
  const graphql = f.github.graphql;
  let reads = 0;
  f.github.graphql = async (...args) => {
    if (++reads === 2) f.queue[0].state = 'MERGEABLE';
    return graphql(...args);
  };
  await f.gate.delivery('merge_group', f.payload);
  assert.equal(result(f, sha('d')).conclusion, 'success', JSON.stringify(f.logs));
  const laterWrites = f.writes.length;
  await f.gate.delivery('pull_request', { ...f.payload, action: 'labeled', pull_request: f.pulls[1] });
  await f.gate.reconcile();
  assert.equal(result(f, sha('d')).conclusion, 'success');
  assert.equal(result(f, sha('b')).conclusion, 'failure');
  assert.ok(f.writes.slice(laterWrites).every((write) => write.head_sha !== sha('d') || write.conclusion !== 'failure'));
  f.pulls[0].labels = [{ name: 'hold' }];
  await f.gate.delivery('pull_request', { ...f.payload, action: 'labeled', pull_request: f.pulls[0] });
  assert.equal(result(f, sha('d')).conclusion, 'failure');
});

test('an enqueue behind the evaluated group does not invalidate its approval', async () => {
  const f = queuedFixture();
  const tail = f.queue.pop();
  f.refs.pop();
  Object.assign(f.payload.merge_group, {
    head_sha: sha('d'), base_sha: sha('c'), head_ref: f.refs[0].ref,
  });
  const graphql = f.github.graphql;
  let reads = 0;
  f.github.graphql = async (...args) => {
    if (++reads === 2) f.queue.push({ ...tail, state: 'QUEUED', headCommit: null, baseCommit: null });
    return graphql(...args);
  };
  await f.gate.delivery('merge_group', f.payload);
  assert.equal(result(f, sha('d')).conclusion, 'success', JSON.stringify(f.logs));
});

test('a known synthetic ref that outlives its queue head loses approval during reconciliation', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  assert.equal(result(f, sha('e')).conclusion, 'success');

  Object.assign(f.queue[1], { state: 'QUEUED', headCommit: null, baseCommit: null });
  f.pulls[1].labels = [{ name: 'hold' }];
  f.advance();
  await f.gate.reconcile();
  assert.equal(result(f, sha('d')).conclusion, 'success');
  assert.equal(result(f, sha('e')).conclusion, 'failure');
});

test('headless entries at or before the target, or without QUEUED evidence, still deny approval', async () => {
  for (const change of [
    ({ queue }) => { queue[1].state = 'AWAITING_CHECKS'; },
    ({ queue }) => { queue[1].position = 1; queue[0].position = 2; },
    ({ queue }) => {
      queue[0].state = 'QUEUED';
      queue[0].headCommit = null;
    },
  ]) {
    const f = unbuiltTailFixture();
    change(f);
    await f.gate.delivery('merge_group', f.payload);
    assert.equal(result(f, sha('d')).conclusion, 'failure');
    assert.match(result(f, sha('d')).output.summary, /membership_unverified/u);
  }
});

const privateInput = 'private fixture value';
for (const [stage, reason, arrange, member] of [
  ['setup', 'evaluation_failed', (f) => { f.payload.merge_group.base_ref = privateInput; }],
  ['resolve', 'ref_unverified', (f) => { f.refs.pop(); }],
  ['resolve', 'queue_unavailable', (f) => { f.github.graphql = async () => { throw new Error(privateInput); }; }],
  ['resolve', 'membership_unverified', (f) => { f.queue.pop(); }],
  ['verify', 'member_unverified', (f) => { f.reviews.set(2, []); }, 'b'],
  ['verify', 'member_blocked', (f) => {
    f.pulls[0].labels = [{ name: 'hold' }];
    f.pulls[0].body = privateInput;
  }, 'a'],
  ['recheck', 'queue_changed', (f) => {
    const graphql = f.github.graphql;
    let reads = 0;
    f.github.graphql = async (...args) => {
      if (++reads === 2) f.queue.pop();
      return graphql(...args);
    };
  }],
  ['recheck', 'queue_changed', (f) => {
    const graphql = f.github.graphql;
    let reads = 0;
    f.github.graphql = async (...args) => {
      if (++reads === 2) f.queue[0] = { ...f.queue[0], baseCommit: { oid: sha('8') } };
      return graphql(...args);
    };
  }],
  ['recheck', 'shared_head_unverified', (f) => {
    const request = f.github.request;
    let listings = 0;
    f.github.request = async (method, path, body) => {
      if (path.includes('/pulls?') && ++listings === 5) throw new Error(privateInput);
      return request(method, path, body);
    };
  }],
]) {
  test(`App reports ${reason} at ${stage} on the failed group without raw input`, async () => {
    const f = queuedFixture();
    f.gate.wait = async () => {};
    arrange(f);
    await f.gate.delivery('merge_group', f.payload);
    const check = result(f, sha('e'));
    assert.equal(check.conclusion, 'failure');
    assert.ok(check.output.summary.includes(`Stage: ${stage}; reason: ${reason}; group: ${sha('e')}`));
    if (member) assert.ok(check.output.summary.includes(`member: ${sha(member)}`));
    else assert.ok(!check.output.summary.includes('member:'));
    assert.ok(!check.output.summary.includes(privateInput));
    assert.deepEqual(f.logs, [{ event: 'app_approval_group_failed', stage, reason, group_head: sha('e'),
      ...(member ? { member_head: sha(member) } : {}) }]);
  });
}

test('approval receipt origin distinguishes PR failures from unverified and verified groups after restart', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const openGate = () => new ApprovalGate({ github: f.github, store, wait: async () => {} });
  const origin = (head) => store.get('SELECT origin FROM approval_gate_heads WHERE head_sha=?', head).origin;
  const gate = openGate();
  const member = f.queue.pop();
  f.reviews.set(2, []);
  await gate.delivery('pull_request_review', {
    action: 'submitted', repository: { full_name: repository }, pull_request: f.pulls[1],
  });
  assert.equal(result(f, sha('b')).conclusion, 'failure');
  assert.equal(origin(sha('b')), 'ordinary');

  await gate.delivery('merge_group', f.payload);
  assert.equal(result(f, sha('e')).conclusion, 'failure');
  assert.equal(origin(sha('e')), 'unverified_synthetic');
  const restarted = openGate();
  assert.equal(restarted.isKnownSyntheticHead(sha('b')), false);
  assert.equal(restarted.isKnownSyntheticHead(sha('e')), false);

  f.queue.push(member);
  const writes = f.writes.length;
  await restarted.delivery('merge_group', f.payload);
  assert.equal(f.writes.length, writes, 'proof upgrades the origin even if the check remains failed');
  assert.equal(origin(sha('e')), 'verified_synthetic');
  const verified = openGate();
  assert.equal(verified.isKnownSyntheticHead(sha('e')), true);
  f.queue.pop();
  await verified.delivery('merge_group', f.payload);
  assert.equal(origin(sha('e')), 'unverified_synthetic', 'only proof from this evaluation stamps a verified origin');
  assert.equal(openGate().isKnownSyntheticHead(sha('e')), false);
});

for (const context of ['group delivery', 'legacy receipt', 'direct alias denial']) {
  test(`App cannot approve a shared SHA with unverified ${context}`, async (t) => {
    const f = queuedFixture();
    const store = new Store(':memory:');
    t.after(() => store.close());
    const openGate = () => new ApprovalGate({ github: f.github, store, wait: async () => {} });
    const target = f.payload.merge_group.head_sha;
    const peers = [f.pulls[2], pr(4, target)];
    peers[0].head.sha = target;
    f.pulls.push(peers[1]);
    for (const { number } of peers) f.reviews.set(number, approved(target));
    const submit = (gate, pull) => gate.delivery('pull_request_review', {
      action: 'submitted', repository: { full_name: repository }, pull_request: pull,
    });

    if (context === 'direct alias denial') await submit(openGate(), peers[0]);
    const member = f.queue.pop();
    if (context !== 'direct alias denial') await openGate().delivery('merge_group', f.payload);
    if (context === 'legacy receipt') store.run('UPDATE approval_gate_heads SET origin=NULL WHERE head_sha=?', target);
    const before = f.writes.length;
    const gate = openGate();
    // An ordinary denial followed by a different PR's approval must not
    // erase the check's group context while the built entry is absent.
    f.reviews.set(peers[0].number, []);
    await submit(gate, peers[0]);
    f.reviews.set(peers[0].number, approved(target));
    await submit(openGate(), peers[1]);
    await openGate().reconcile();
    assert.equal(result(f, target).conclusion, 'failure');
    assert.ok(!f.writes.slice(before).some((write) => write.head_sha === target && write.conclusion === 'success'));
    assert.equal(result(f, f.pulls[0].head.sha).conclusion, 'success', 'ordinary PR approval is unchanged');

    f.queue.push(member);
    await openGate().delivery('merge_group', f.payload);
    assert.equal(result(f, target).conclusion, 'success');
  });
}

test('an unseen unverified group survives restart and ages out through scheduled pruning', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  const root = await mkdtemp(join(tmpdir(), 'approval-retention-'));
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const openGate = () => new ApprovalGate({ github: f.github, store, now: f.gate.now, wait: async () => {} });
  const target = f.payload.merge_group.head_sha;
  f.queue.pop();
  f.refs.pop();
  await openGate().delivery('merge_group', f.payload);
  await openGate().reconcile(); // Another built entry is visible; this SHA is not.
  assert.equal(result(f, target).conclusion, 'failure');

  const gate = openGate();
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now,
    retentionDays: 2, workRoot: root, sessionsRoot: root, mergeLaneEnabled: false });
  f.advance(86400000);
  await scheduler.prune();
  const peer = f.pulls[2];
  peer.head.sha = target;
  f.reviews.set(peer.number, approved(target));
  const submit = () => gate.delivery('pull_request_review', {
    action: 'submitted', repository: { full_name: repository }, pull_request: peer,
  });
  await submit();
  assert.equal(result(f, target).conclusion, 'failure');

  // Subsequent absence starts a new window, rather than inheriting the old one.
  peer.state = 'closed';
  f.pulls.pop();
  await gate.reconcile();
  f.advance(86400001);
  await scheduler.prune();
  peer.state = 'open';
  f.pulls.push(peer);
  await submit();
  assert.equal(result(f, target).conclusion, 'failure');
  f.pulls.pop();
  peer.state = 'closed';
  await gate.reconcile();
  f.advance(2 * 86400000 + 1);
  await scheduler.prune();
  peer.state = 'open';
  f.pulls.push(peer);
  await submit();
  assert.equal(result(f, target).conclusion, 'success', 'the expired receipt no longer fences the PR');
});

for (const source of ['live PR read', 'queue page', 'receipt confirmation']) {
  test(`near-expiry replacement observed by ${source} stays fenced after pruning and restart`, async (t) => {
    const f = queuedFixture();
    const store = new Store(':memory:');
    const workRoot = await mkdtemp(join(tmpdir(), 'approval-drift-retention-'));
    t.after(async () => { store.close(); await rm(workRoot, { recursive: true, force: true }); });
    const newGate = () => new ApprovalGate({ github: f.github, store, now: f.gate.now, wait: async () => {} });
    const gate = newGate();
    const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now,
      retentionDays: 2, workRoot, sessionsRoot: workRoot, mergeLaneEnabled: false });
    const replacement = f.payload.merge_group.head_sha;
    f.queue.pop();
    f.refs.pop();
    await gate.delivery('merge_group', f.payload);
    await gate.reconcile(); // Start the absence clock.
    // Sweep again just before expiry, so pruning can happen before the next sweep.
    f.advance(2 * 86400000 - 1);
    await gate.reconcile();

    const pull = f.pulls[0];
    const request = f.github.request;
    const graphql = f.github.graphql;
    const repositoryPayload = { full_name: repository };
    if (source === 'queue page') {
      pull.labels = [{ name: 'hold' }];
      f.github.graphql = (...args) => {
        f.queue.splice(0, f.queue.length, {
          position: 1, state: 'QUEUED', headCommit: null, pullRequest: { number: pull.number, headRefOid: replacement },
        });
        return graphql(...args);
      };
      await gate.delivery('pull_request', {
        action: 'labeled', holdApplied: true, repository: repositoryPayload, pull_request: pull,
      });
    } else {
      if (source === 'receipt confirmation') f.reviews.set(pull.number, []);
      let liveReads = 0;
      f.github.request = (method, endpoint, body) => {
        if (method === 'GET' && endpoint === `${root}/pulls/${pull.number}`
          && ++liveReads === (source === 'receipt confirmation' ? 3 : 2)) {
          pull.head.sha = replacement;
        }
        return request(method, endpoint, body);
      };
      await gate.delivery('pull_request_review', {
        action: 'dismissed', repository: repositoryPayload, pull_request: pull,
      });
    }

    f.github.request = request;
    f.github.graphql = graphql;
    f.queue.length = 0;
    f.advance(2);
    await scheduler.prune();

    // A peer with an exact-head approval still cannot clear the denial.
    f.pulls.shift();
    const peer = f.pulls.at(-1);
    peer.head.sha = replacement;
    f.reviews.set(peer.number, approved(replacement));
    await newGate().delivery('pull_request_review', {
      action: 'submitted', repository: repositoryPayload, pull_request: peer,
    });
    assert.equal(result(f, replacement).conclusion, 'failure');
  });
}

for (const [hold, metadata, expected] of [
  ['hold label', { labels: [{ name: 'hold' }] }, 'failure'],
  ['unticked Gate', { body: '- [ ] Gate: owner sign-off' }, 'failure'],
  ['no hold', {}, 'success'],
]) {
  test(`periodic sweep handles a late replacement with ${hold}`, async () => {
    const replacement = sha('b');
    const f = fixture({ pulls: [pr(1, replacement)] });
    await f.gate.reconcile();
    assert.equal(result(f, replacement).conclusion, 'success');

    f.advance();
    f.pulls[0] = pr(1);
    f.reviews.set(1, approved());
    const request = f.github.request;
    let reads = 0;
    f.github.request = (method, endpoint, body) => method === 'GET' && endpoint === `${root}/pulls/1` && ++reads === 2
      ? { ...pr(1, replacement), ...metadata }
      : request(method, endpoint, body);

    await f.gate.reconcile();
    assert.equal(result(f).conclusion, 'failure', 'the listed head still fails the live check');
    assert.equal(result(f, replacement).conclusion, expected);
  });
}

test('periodic sweep leaves a held replacement without an App check untouched', async () => {
  const replacement = sha('b');
  const f = fixture();
  const request = f.github.request;
  f.github.request = (method, endpoint, body) => method === 'GET' && endpoint === `${root}/pulls/1`
    ? { ...pr(1, replacement), labels: [{ name: 'hold' }] }
    : request(method, endpoint, body);

  await f.gate.reconcile();
  assert.equal(result(f).conclusion, 'failure');
  assert.equal(result(f, replacement), undefined);
});

test('revoking a cold replacement does not authorize later PR-only success', async (t) => {
  const replacement = sha('b');
  const f = fixture({ pulls: [pr(1, replacement)] });
  await f.gate.reconcile(); // Seed the existing green App check.
  f.pulls[0] = pr(1);
  f.reviews.set(1, approved());
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const request = f.github.request;
  f.github.request = (method, endpoint, body) => method === 'GET' && endpoint === `${root}/pulls/1`
    ? { ...pr(1, replacement), body: '- [ ] Gate: owner sign-off' }
    : request(method, endpoint, body);

  await gate.reconcile();
  assert.equal(result(f, replacement).conclusion, 'failure');
  f.github.request = request;
  f.pulls[0] = pr(1, replacement);
  f.reviews.set(1, approved(replacement));
  const restarted = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await restarted.reconcile();
  assert.equal(result(f, replacement).conclusion, 'failure', 'unknown group provenance still fences PR success');
});

test('an unsent cold replacement denial is still found by the next sweep fallback', async (t) => {
  const replacement = sha('b');
  const f = fixture({ pulls: [pr(1, replacement)] });
  await f.gate.reconcile();
  const checkPath = `${root}/check-runs/${result(f, replacement).id}`;
  f.pulls[0] = pr(1);
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const budget = new GitHubBudget({ store, scope: 'cold-replacement', now: f.gate.now,
    limits: { presentation: { charge: 0 }, review: { charge: 0 } } });
  const app = new GitHubApp({ appId: f.github.appId, repo: repository, budget, now: f.gate.now,
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async () => assert.fail('denial must not dispatch') });
  app.cachedToken = { token: 'fixture-token', expiresAt: f.gate.now() + 1_000_000 };
  const request = f.github.request;
  f.github.request = (method, path, body) => {
    if (method === 'GET' && path === `${root}/pulls/1`) return { ...pr(1, replacement), labels: [{ name: 'hold' }] };
    if (method === 'PATCH' && path === checkPath) return app.request(method, path, body);
    return request(method, path, body);
  };
  await assert.rejects(gate.reconcile(), /reconciliation incomplete/u);
  assert.equal(gate.sweep.failure, 'deferred');
  assert.equal(result(f, replacement).conclusion, 'success');

  f.advance();
  f.github.request = (method, path, body) => {
    if (method === 'GET' && path.startsWith(`${root}/pulls?`)) throw new Error('PR listing unavailable');
    return request(method, path, body);
  };
  await assert.rejects(gate.reconcile());
  assert.equal(result(f, replacement).conclusion, 'failure');
});

test('a later exact-head verification supersedes an earlier replacement hold', async () => {
  const replacement = sha('b');
  const f = fixture({ pulls: [pr(1), pr(2, replacement)] });
  await f.gate.reconcile();
  assert.equal(result(f, replacement).conclusion, 'success');

  f.advance();
  const request = f.github.request;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1`) {
      const heldReplacement = { ...pr(1, replacement), labels: [{ name: 'hold' }] };
      f.pulls[0] = { ...heldReplacement, head: { sha: sha('c') } };
      return heldReplacement;
    }
    return request(method, endpoint, body);
  };

  await f.gate.reconcile();
  assert.equal(result(f).conclusion, 'failure');
  assert.equal(result(f, replacement).conclusion, 'success');
});

test('periodic sweep denies a held replacement when the listed-head write fails', async () => {
  const replacement = sha('b');
  const f = fixture({ pulls: [pr(1, replacement)] });
  await f.gate.reconcile();
  f.pulls[0] = pr(1);
  f.reviews.set(1, approved());
  f.advance();
  await f.gate.reconcile(); // Forget B locally; GitHub still has its green check.
  assert.equal(result(f, replacement).conclusion, 'success');

  f.advance();
  const request = f.github.request;
  const listedCheck = `${root}/check-runs/${result(f).id}`;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1`) {
      return { ...pr(1, replacement), labels: [{ name: 'hold' }] };
    }
    if (method === 'PATCH' && endpoint === listedCheck) throw new Error('listed-head write failed');
    return request(method, endpoint, body);
  };

  await assert.rejects(f.gate.reconcile());
  assert.equal(f.gate.sweep.failure, 'error');
  assert.equal(result(f, replacement).conclusion, 'failure');
});

test('periodic sweep still denies a newly held queue member after the listed and replacement denials', async () => {
  const listed = sha('a');
  const replacement = sha('b');
  const group = sha('d');
  const member = sha('e');
  const queue = [{ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: group },
    pullRequest: { number: 2, headRefOid: member } }];
  const refs = [{ ref: 'refs/heads/gh-readonly-queue/main/pr-2-fixture', object: { sha: group } }];
  const f = fixture({ pulls: [pr(1, replacement), pr(2, member)], queue, refs });
  await f.gate.reconcile();
  assert.equal(result(f, group).conclusion, 'success');

  f.advance();
  f.pulls[0] = pr(1, listed);
  const request = f.github.request;
  let memberReads = 0;
  let budget = 3;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1`) {
      return { ...pr(1, replacement), labels: [{ name: 'hold' }] };
    }
    if (method === 'GET' && endpoint === `${root}/pulls/2` && ++memberReads > 2) {
      return { ...pr(2, member), labels: [{ name: 'hold' }] };
    }
    if (method === 'PATCH' && body.conclusion === 'failure' && budget-- <= 0) {
      throw Object.assign(new Error('fixture budget exhausted'), { code: 'github_budget_deferred' });
    }
    return request(method, endpoint, body);
  };

  await f.gate.reconcile();
  assert.equal(result(f, listed).conclusion, 'failure');
  assert.equal(result(f, replacement).conclusion, 'failure');
  assert.equal(result(f, group).conclusion, 'failure');
});

for (const resetFails of [false, true]) {
  test(`periodic sweep observes a near-expiry replacement (reset fails: ${resetFails})`, async (t) => {
    const f = queuedFixture();
    const store = new Store(':memory:');
    t.after(() => store.close());
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now, wait: async () => {},
      log: (event) => f.logs.push(event) });
    const replacement = f.payload.merge_group.head_sha;
    f.queue.pop();
    f.refs.pop();
    await gate.delivery('merge_group', f.payload);
    await gate.reconcile();

    const retention = 2 * 86400000;
    f.advance(retention - 1);
    const pull = f.pulls[0];
    const request = f.github.request;
    f.github.request = (method, endpoint, body) => method === 'GET' && endpoint === `${root}/pulls/${pull.number}`
      ? { ...pull, head: { sha: replacement } }
      : request(method, endpoint, body);
    if (resetFails) {
      store.db.exec(`CREATE TRIGGER reject_drift_reset BEFORE UPDATE OF unobserved_since ON approval_gate_heads
        WHEN OLD.head_sha = '${replacement}' AND NEW.unobserved_since IS NULL
        BEGIN SELECT RAISE(ABORT, 'fixture drift reset failed'); END;`);
    }

    await gate.reconcile();
    assert.equal(gate.sweep.failure, null);
    assert.equal(result(f).conclusion, 'failure', 'the listed head still fails the live check');

    f.advance(2);
    gate.prune(f.gate.now() - retention); // Past the old expiry, before the next due sweep.
    const receipt = store.get('SELECT unobserved_since FROM approval_gate_heads WHERE head_sha=?', replacement);
    if (resetFails) {
      assert.equal(receipt, undefined, 'failed reset keeps the old expiry');
      assert.ok(f.logs.some(({ event, head }) =>
        event === 'app_approval_drift_retention_reset_failed' && head === replacement));
    } else {
      assert.equal(receipt?.unobserved_since, null, 'the replacement receipt survived the old expiry');
    }
  });
}

test('a failed replacement retention reset denies the head without failing delivery', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const newGate = () => new ApprovalGate({ github: f.github, store, now: f.gate.now, wait: async () => {},
    log: (event) => f.logs.push(event) });
  const replacement = f.payload.merge_group.head_sha;
  await newGate().delivery('merge_group', f.payload);
  assert.equal(result(f, replacement).conclusion, 'success');
  // Model an unverified receipt whose earlier denial was never dispatched.
  store.run("UPDATE approval_gate_heads SET origin='unverified_synthetic' WHERE head_sha=?", replacement);
  f.queue.pop();
  f.refs.pop();
  const gate = newGate();
  await gate.reconcile();
  f.queue.length = 0;

  const run = store.run.bind(store);
  const unavailable = new Error('Retention store temporarily unavailable');
  store.run = (sql, ...args) => {
    if (sql.includes('SET unobserved_since=NULL') && args.at(-1) === replacement) {
      store.run = run;
      throw unavailable;
    }
    return run(sql, ...args);
  };
  const pull = f.pulls[0];
  const request = f.github.request;
  let liveReads = 0;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/${pull.number}` && ++liveReads === 2) {
      pull.head.sha = replacement;
    }
    return request(method, endpoint, body);
  };
  await gate.delivery('pull_request_review', {
    action: 'dismissed', repository: { full_name: repository }, pull_request: pull,
  });
  assert.equal(result(f, replacement).conclusion, 'failure');
  assert.ok(f.logs.some(({ event, head }) => event === 'app_approval_drift_retention_reset_failed' && head === replacement));
});

test('failed check lookup and precautionary revocation do not prevent receipt expiry', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now, wait: async () => {} });
  const target = f.payload.merge_group.head_sha;
  f.queue.pop();
  f.refs.pop();
  const paginate = f.github.paginate;
  f.github.paginate = async () => { throw new Error('check lookup unavailable'); };
  await assert.rejects(gate.delivery('merge_group', f.payload), /could not be fully revoked/);
  f.github.paginate = paginate;
  await gate.reconcile();

  f.advance(86400000);
  const graphql = f.github.graphql;
  f.github.graphql = async () => { throw new Error('queue discovery unavailable'); };
  await assert.rejects(gate.reconcile(), /queue discovery unavailable/);
  f.github.graphql = graphql;

  f.advance(86400001);
  await gate.reconcile();
  gate.prune(f.gate.now() - 2 * 86400000);
  const peer = f.pulls[2];
  peer.head.sha = target;
  f.reviews.set(peer.number, approved(target));
  await gate.delivery('pull_request_review', {
    action: 'submitted', repository: { full_name: repository }, pull_request: peer,
  });
  assert.equal(result(f, target).conclusion, 'success', 'the failed sweep did not restart the absence window');
});

test('an unknown receipt does not suppress drift revocation for a group sharing its SHA', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const openGate = () => new ApprovalGate({ github: f.github, store });
  const sharedHead = f.pulls[0].head.sha;
  const peer = f.pulls[2];
  peer.head.sha = sharedHead;
  f.reviews.set(peer.number, approved(sharedHead));
  await openGate().reconcile();
  assert.equal(result(f, sha('d')).conclusion, 'success');
  store.run('UPDATE approval_gate_heads SET origin=NULL WHERE head_sha=?', sharedHead);

  const next = sha('9');
  f.queue.push({ position: 3, state: 'QUEUED', headCommit: null, baseCommit: null,
    pullRequest: { number: peer.number, headRefOid: next } });
  await openGate().delivery('pull_request_review', {
    action: 'submitted', repository: { full_name: repository }, pull_request: peer,
  });
  assert.equal(result(f, sha('d')).conclusion, 'failure');
  assert.equal(result(f, next).conclusion, 'failure');
});

test('an unresolved group receipt prevents a PR evaluation from retaining an earlier green check', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const openGate = () => new ApprovalGate({ github: f.github, store, wait: async () => {} });
  const target = f.payload.merge_group.head_sha;
  const member = f.queue.pop();
  f.pulls[2].head.sha = target;
  f.reviews.set(3, approved(target));
  const submit = () => openGate().delivery('pull_request_review', {
    action: 'submitted', repository: { full_name: repository }, pull_request: f.pulls[2],
  });
  await submit();
  assert.equal(result(f, target).conclusion, 'success');

  const request = f.github.request;
  f.github.request = async (method, path, body) => {
    if (method === 'PATCH') throw new Error('check update unavailable');
    return request(method, path, body);
  };
  await assert.rejects(openGate().delivery('merge_group', f.payload), /could not be fully revoked/);
  f.github.request = request;

  await submit();
  assert.equal(result(f, target).conclusion, 'failure');
  assert.match(result(f, target).output.summary, /Queue membership unverified/u);

  f.queue.push(member);
  await openGate().delivery('merge_group', f.payload);
  assert.equal(result(f, target).conclusion, 'success');
});

test('a PR denial stamps its own receipt separately from queue checks it invalidates', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store });
  f.reviews.set(1, []);
  await gate.delivery('pull_request_review', {
    action: 'dismissed', repository: { full_name: repository }, pull_request: f.pulls[0],
  });
  const origin = (head) => store.get('SELECT origin FROM approval_gate_heads WHERE head_sha=?', head).origin;
  assert.equal(result(f).conclusion, 'failure');
  assert.equal(result(f, sha('d')).conclusion, 'failure');
  assert.equal(origin(sha('a')), 'ordinary');
  assert.equal(origin(sha('d')), 'unverified_synthetic');
});

for (const [veto, event] of [['dismissal', 'dismissal'], ['hold', 'hold'], ['hold', 'dismissal'], ['dismissal', 'hold']]) {
  test(`a confirmed ${veto} during a signed ${event} fences an unclassified SHA until group verification`, async (t) => {
    const f = queuedFixture();
    const store = new Store(':memory:');
    t.after(() => store.close());
    const openGate = () => new ApprovalGate({ github: f.github, store, wait: async () => {} });
    const target = f.payload.merge_group.head_sha;
    const entry = f.queue.pop();
    const denied = f.pulls[2];
    denied.head.sha = target;
    const peer = pr(4, target);
    f.pulls.push(peer);
    f.reviews.set(peer.number, approved(target));
    const gate = openGate();
    if (veto === 'dismissal') f.reviews.set(denied.number, [{ ...approved(target)[0], state: 'DISMISSED' }]);
    else denied.labels = [{ name: 'hold' }];
    if (event === 'dismissal') {
      await gate.delivery('pull_request_review', { action: 'dismissed', repository: { full_name: repository },
        pull_request: denied });
    } else {
      await gate.delivery('pull_request', { action: 'labeled', holdApplied: true,
        repository: { full_name: repository }, pull_request: denied });
    }
    if (veto === 'dismissal') f.pulls.splice(2, 1); // Closed: no longer in the open PR list.
    else denied.head.sha = sha('f');
    assert.equal(result(f, target).conclusion, 'failure');

    const restarted = openGate();
    const before = f.writes.length;
    await restarted.delivery('pull_request_review', { action: 'submitted', repository: { full_name: repository },
      pull_request: peer });
    await restarted.reconcile();
    assert.equal(result(f, target).conclusion, 'failure');
    assert.ok(!f.writes.slice(before).some((write) => write.head_sha === target && write.conclusion === 'success'));
    assert.equal(result(f).conclusion, 'success', 'an unrelated ordinary head still approves');

    f.queue.push(entry);
    await restarted.delivery('merge_group', f.payload);
    assert.equal(result(f, target).conclusion, 'success');
  });
}

test('an early approval denial records an exact built queue head as synthetic', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store });
  const denied = f.pulls[2];
  const target = f.payload.merge_group.head_sha;
  denied.head.sha = target;
  f.reviews.set(denied.number, []);

  await gate.delivery('pull_request_review', {
    action: 'dismissed', repository: { full_name: repository }, pull_request: denied,
  });

  const receipt = store.get('SELECT origin,conclusion FROM approval_gate_heads WHERE head_sha=?', target);
  assert.equal(receipt.conclusion, 'failure');
  assert.equal(receipt.origin, 'unverified_synthetic');
  assert.deepEqual(f.writes.map((write) => [write.head_sha, write.status, write.conclusion]),
    [[target, 'in_progress', undefined], [target, 'completed', 'failure']]);
});

test('an exact built denial records provenance even when queue membership is malformed', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store });
  const denied = f.pulls[2];
  const target = f.payload.merge_group.head_sha;
  denied.head.sha = target;
  f.reviews.set(denied.number, []);
  Object.assign(f.queue[0], { state: 'AWAITING_CHECKS', headCommit: null });

  await assert.rejects(gate.delivery('pull_request_review', {
    action: 'dismissed', repository: { full_name: repository }, pull_request: denied,
  }), /membership or revocation incomplete/u);

  const receipt = store.get('SELECT origin,conclusion FROM approval_gate_heads WHERE head_sha=?', target);
  assert.equal(receipt.conclusion, 'failure');
  assert.equal(receipt.origin, 'unverified_synthetic');
  assert.deepEqual(f.writes.map((write) => [write.head_sha, write.status, write.conclusion]),
    [[target, 'in_progress', undefined], [target, 'completed', 'failure']]);
});

test('an early approval denial preserves verified origin for an unrelated built group', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store });
  const denied = f.pulls[2];
  const target = f.payload.merge_group.head_sha;
  await gate.delivery('merge_group', f.payload);
  assert.equal(result(f, target).conclusion, 'success');

  denied.head.sha = target;
  f.reviews.set(denied.number, []);
  await gate.delivery('pull_request_review', {
    action: 'dismissed', repository: { full_name: repository }, pull_request: denied,
  });

  const receipt = store.get('SELECT origin,conclusion FROM approval_gate_heads WHERE head_sha=?', target);
  assert.equal(receipt.conclusion, 'failure');
  assert.equal(receipt.origin, 'verified_synthetic');
});

test('legacy group receipts retain conservative guards without acquiring verified origin', async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-legacy-origin-'));
  const path = join(directory, 'state.sqlite');
  const target = sha('e');
  const old = new DatabaseSync(path);
  try {
    old.exec(`CREATE TABLE approval_gate_heads(app_id INTEGER NOT NULL,repo TEXT NOT NULL,head_sha TEXT NOT NULL,
      check_run_id INTEGER,conclusion TEXT,dependencies_json TEXT,PRIMARY KEY(app_id,repo,head_sha))`);
    old.prepare('INSERT INTO approval_gate_heads VALUES(?,?,?,?,?,?)')
      .run(f.github.appId, repository, target, 42, 'failure', JSON.stringify([{ number: 2, head: sha('b') }]));
  } finally { old.close(); }
  const store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const gate = new ApprovalGate({ github: f.github, store });
  assert.equal(gate.isKnownSyntheticHead(target), false);

  f.queue.length = 0;
  f.refs.length = 0;
  f.pulls[2].head.sha = target;
  f.reviews.set(f.pulls[2].number, approved(target));
  await gate.reconcile();
  const receipt = store.get('SELECT origin,conclusion FROM approval_gate_heads WHERE head_sha=?', target);
  assert.equal(receipt.origin, null);
  assert.equal(receipt.conclusion, 'failure');
  assert.equal(result(f, target), undefined, 'PR authority alone did not publish for the legacy group head');
});

test('a later failure reason is logged after restart without rewriting an already failed check', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = () => new ApprovalGate({ github: f.github, store, wait: async () => {},
    log: (event) => f.logs.push(event) });
  const member = f.queue.pop();
  await gate().delivery('merge_group', f.payload);
  assert.match(result(f, sha('e')).output.summary, /membership_unverified/u);
  const before = f.writes.length;
  await gate().delivery('merge_group', f.payload);
  assert.equal(f.writes.length, before, 'the same failure is not republished after restart');
  f.queue.push(member);
  f.refs.pop();
  await gate().delivery('merge_group', f.payload);
  assert.equal(f.logs.at(-1).reason, 'ref_unverified');
  assert.match(result(f, sha('e')).output.summary, /membership_unverified/u);
  assert.equal(f.writes.length, before);
  assert.equal(result(f, sha('e')).conclusion, 'failure');
});

test('reconciliation marks a revoked unmatched queue ref unverified without relabeling ordinary denials', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const openGate = () => new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const target = f.payload.merge_group.head_sha;
  const peer = f.pulls[2];
  const ordinary = f.pulls[0].head.sha;
  const receipt = (head) => store.get('SELECT origin FROM approval_gate_heads WHERE head_sha=?', head).origin;

  f.queue.pop();
  peer.head.sha = target;
  f.reviews.set(peer.number, approved(target));
  await openGate().delivery('pull_request_review', {
    action: 'submitted', repository: { full_name: repository }, pull_request: peer,
  });
  assert.equal(result(f, target).conclusion, 'success');
  assert.equal(receipt(target), 'ordinary');

  // The PR no longer points at this SHA, but its exact ref is still visible
  // alongside another built group. The sweep, not a PR event, must revoke it.
  peer.head.sha = sha('f');
  f.reviews.set(peer.number, approved(peer.head.sha));
  f.reviews.set(1, []);
  await openGate().reconcile();

  assert.equal(result(f, target).conclusion, 'failure');
  assert.equal(receipt(target), 'unverified_synthetic');
  assert.equal(result(f, ordinary).conclusion, 'failure');
  assert.equal(receipt(ordinary), 'ordinary');
});

test('per-head reconciliation reports the missing ref without failing another group', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, log: (event) => f.logs.push(event) });
  f.refs.pop();
  await gate.reconcile();
  assert.equal(store.get('SELECT origin FROM approval_gate_heads WHERE head_sha=?', sha('e')).origin, 'unverified_synthetic');
  assert.equal(result(f, sha('d')).conclusion, 'success');
  const failed = result(f, sha('e'));
  assert.equal(failed.conclusion, 'failure');
  assert.ok(failed.output.summary.includes(`Stage: resolve; reason: ref_unverified; group: ${sha('e')}`));
  assert.deepEqual(f.logs, [{ event: 'app_approval_group_failed', stage: 'resolve',
    reason: 'ref_unverified', group_head: sha('e') }]);
});

for (const missing of ['ref', 'membership']) {
  test(`enqueue waits for delayed ${missing} without revoking other authority`, async () => {
    const f = queuedFixture();
    await f.gate.reconcile();
    // The second synthetic head has not been evaluated on this process yet.
    f.checks.splice(f.checks.findIndex((check) => check.head_sha === sha('e')), 1);
    f.gate.checks.delete(sha('e'));
    const before = f.writes.length;
    const absent = missing === 'ref' ? f.refs.pop() : f.queue.pop();
    const delays = [];
    f.gate.wait = async (delay) => {
      delays.push(delay);
      assert.equal(result(f, sha('e')).status, 'in_progress');
      assert.equal(result(f, sha('d')).conclusion, 'success');
      assert.equal(result(f, sha('a')).conclusion, 'success');
      if (delays.length === 2) (missing === 'ref' ? f.refs : f.queue).push(absent);
    };
    await f.gate.delivery('merge_group', f.payload);
    assert.deepEqual(delays, [250, 1000]);
    assert.equal(result(f, sha('e')).conclusion, 'success');
    assert.deepEqual(f.writes.slice(before).map((write) => [write.head_sha, write.status, write.conclusion]),
      [[sha('e'), 'in_progress', undefined], [sha('e'), 'completed', 'success']]);
  });
}

test('persistent group incompleteness and publication errors revoke only the evaluated head', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.queue.pop();
  const delays = [];
  f.gate.wait = async (delay) => { delays.push(delay); };
  const before = f.writes.length;
  await f.gate.delivery('merge_group', f.payload);
  assert.deepEqual(delays, [250, 1000, 2000, 4000]);
  assert.equal(result(f, sha('e')).conclusion, 'failure');
  assert.deepEqual(f.writes.slice(before).map((write) => write.head_sha), [sha('e')]);
  const request = f.github.request;
  f.github.request = async (method, path, body) => {
    const response = await request(method, path, body);
    if (method === 'PATCH' && response.head_sha === sha('e')) throw new Error('Response lost');
    return response;
  };
  f.gate.checks.set(sha('e'), { ...result(f, sha('e')), conclusion: 'success' });
  await assert.rejects(f.gate.delivery('merge_group', f.payload));
  for (const head of ['a', 'b', 'f', 'd']) assert.equal(result(f, sha(head)).conclusion, 'success');
});

test('signed enqueue webhook persists pending then success while membership settles', async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-enqueue-'));
  const store = new Store(join(directory, 'state.sqlite'));
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  const member = f.queue.pop();
  // Replay a newly built synthetic head after prior PR/group authority exists.
  f.payload.merge_group.head_sha = sha('9');
  f.refs[1].object.sha = sha('9');
  member.headCommit.oid = sha('9');
  const publisher = new Publisher({ github: f.github, store });
  const scheduler = new Scheduler({ store, github: f.github, publisher, approvalGate: gate,
    mode: 'advisory', mergeLaneEnabled: false });
  gate.wait = async () => {
    assert.equal(result(f, sha('9')).status, 'in_progress');
    assert.equal(store.get('SELECT conclusion FROM approval_gate_heads WHERE head_sha=?', sha('9')).conclusion, null);
    f.queue.push(member);
  };
  const secret = 'synthetic-enqueue-secret';
  const server = createWebhookServer({ store, scheduler, secret, appId: f.github.appId });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const body = JSON.stringify(f.payload);
  const headers = { 'x-github-event': 'merge_group', 'x-github-delivery': 'enqueue-fixture',
    'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` };
  const url = `http://127.0.0.1:${server.address().port}/github`;
  assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 202);
  await scheduler.operations;
  assert.equal(result(f, sha('9')).conclusion, 'success');
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', 'enqueue-fixture').state, 'processed');
  assert.equal(store.get('SELECT conclusion FROM approval_gate_heads WHERE head_sha=?', sha('9')).conclusion, 'success');
  for (const head of ['a', 'b', 'f', 'd']) assert.equal(result(f, sha(head)).conclusion, 'success');
});

test('periodic group publication failure does not revoke other PR or synthetic heads', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.gate.checks.set(sha('e'), { ...result(f, sha('e')), conclusion: 'failure' });
  const request = f.github.request;
  f.github.request = async (method, path, ...args) => {
    const response = await request(method, path, ...args);
    if (method === 'PATCH' && response.head_sha === sha('e')) throw new Error('Response lost');
    return response;
  };
  f.advance();
  await assert.rejects(f.gate.reconcile());
  assert.equal(result(f, sha('e')).conclusion, 'failure');
  for (const head of ['a', 'f', 'd']) assert.equal(result(f, sha(head)).conclusion, 'success');
});

test('PR enqueue discovery loss revokes only its durable dependents and recovers', async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-dependencies-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  let gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  store.close();
  store = new Store(path);
  gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const graphql = f.github.graphql;
  f.github.graphql = async () => { throw new Error('Enqueue discovery temporarily unavailable'); };
  const before = f.writes.length;
  await assert.rejects(gate.delivery('pull_request', {
    action: 'edited', repository: { full_name: repository }, pull_request: f.pulls[1],
  }));
  assert.deepEqual(f.writes.slice(before).map((write) => write.head_sha).sort(), [sha('b'), sha('e')].sort());
  assert.equal(result(f, sha('b')).conclusion, 'failure');
  assert.equal(result(f, sha('e')).conclusion, 'failure');
  assert.equal(result(f, sha('e')).output.summary, 'Live approval membership unavailable; prior authority revoked');
  for (const head of ['a', 'f', 'd']) assert.equal(result(f, sha(head)).conclusion, 'success');
  f.github.graphql = graphql;
  await gate.delivery('pull_request', {
    action: 'edited', repository: { full_name: repository }, pull_request: f.pulls[1],
  });
  assert.equal(result(f, sha('b')).conclusion, 'success');
  await gate.delivery('merge_group', f.payload);
  assert.equal(result(f, sha('e')).conclusion, 'success');
});

test('unknown legacy dependency receipts fail closed until fresh reconciliation', async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-legacy-dependencies-'));
  const store = new Store(join(directory, 'state.sqlite'));
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  let gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  // Model pre-migration authority: the additive column has no membership proof.
  store.run('UPDATE approval_gate_heads SET dependencies_json=NULL');
  gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const graphql = f.github.graphql;
  f.github.graphql = async () => { throw new Error('Queue unavailable'); };
  await assert.rejects(gate.delivery('pull_request', {
    action: 'edited', repository: { full_name: repository }, pull_request: f.pulls[1],
  }));
  for (const head of ['a', 'b', 'f', 'd', 'e']) assert.equal(result(f, sha(head)).conclusion, 'failure');
  f.github.graphql = graphql;
  await gate.reconcile();
  for (const head of ['a', 'b', 'f', 'd', 'e']) assert.equal(result(f, sha(head)).conclusion, 'success');
});

test('an early group publication error cannot skip later stale-group validation', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.gate.checks.set(sha('d'), { ...result(f, sha('d')), conclusion: 'failure' });
  f.pulls[1].head.sha = sha('8');
  f.reviews.set(2, approved(sha('8')));
  const request = f.github.request;
  f.github.request = async (method, path, ...args) => {
    const response = await request(method, path, ...args);
    if (method === 'PATCH' && response.head_sha === sha('d')) throw new Error('Response lost');
    return response;
  };
  f.advance();
  await assert.rejects(f.gate.reconcile());
  assert.equal(result(f, sha('e')).conclusion, 'failure');
  assert.equal(result(f, sha('f')).conclusion, 'success');
});
