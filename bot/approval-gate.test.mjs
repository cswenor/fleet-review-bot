import test from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalGate, APPROVAL_GATE } from './approval-gate.mjs';
import { REPOSITORY as repository, REVIEW_BOT } from './identity.mjs';
import { createHmac, generateKeyPairSync } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from './store.mjs';
import { GitHubBudget, githubPriority } from './github-budget.mjs';
import { GitHubApp } from './github-app.mjs';
import { Publisher } from './publish.mjs';
import { Scheduler } from './scheduler.mjs';
import { createWebhookServer } from './server.mjs';

const sha = (digit) => digit.repeat(40);
const root = `/repos/${repository}`;
const bot = { ...REVIEW_BOT, type: 'Bot', html_url: `https://github.com/apps/${REVIEW_BOT.graphqlLogin}` };
const pr = (number, head = sha('a')) => ({ number, state: 'open', draft: false, body: '', labels: [],
  head: { sha: head }, base: { ref: 'main' } });
const approved = (head = sha('a')) => [{ id: 1, user: bot, state: 'APPROVED', commit_id: head,
  submitted_at: '2026-11-12T12:00:00Z' }];

function fixture({ pulls = [pr(1)], queue = [], refs = [] } = {}) {
  const checks = [];
  const writes = [];
  const logs = [];
  const reviews = new Map(pulls.map((pull) => [pull.number, approved(pull.head.sha)]));
  let clock = 100000;
  let sequence = 0;
  const github = {
    repo: repository, appId: 1007,
    graphql: async (_query, { branch }) => ({ repository: { mergeQueue: branch === 'main' && queue.length ? { entries: {
      nodes: queue, totalCount: queue.length, pageInfo: { hasNextPage: false, endCursor: null },
    } } : null } }),
    paginate: async (path) => {
      const target = path.split('/commits/')[1]?.split('/')[0];
      assert.ok(target);
      return checks.filter((check) => check.head_sha === target);
    },
    request: async (method, path, body) => {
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
      throw new Error('Unexpected fixture endpoint');
    },
  };
  const gate = new ApprovalGate({ github, now: () => clock, log: (event) => logs.push(event) });
  const delivery = (event, action, pull = pulls[0]) => gate.delivery(event,
    { action, repository: { full_name: repository }, pull_request: pull });
  return { gate, github, checks, writes, logs, reviews, pulls, delivery, advance: () => { clock += 300001; } };
}

const result = (f, head = sha('a')) => f.checks.filter((check) => check.head_sha === head && check.name === APPROVAL_GATE).at(-1);

test('App-owned exact-head authority revokes a dismissed approval independently of PR workflows', async () => {
  const f = fixture();
  await f.delivery('pull_request_review', 'submitted');
  assert.equal(result(f).conclusion, 'success');
  assert.equal(result(f).app.id, f.github.appId);
  f.reviews.set(1, [{ ...approved()[0], state: 'DISMISSED' }]);
  await f.delivery('pull_request_review', 'dismissed');
  assert.equal(result(f).conclusion, 'failure');
  assert.ok(f.writes.every((write) => write.name === APPROVAL_GATE && write.head_sha === sha('a')));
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

const queuedFixture = () => {
  const queue = [
    { position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: sha('d') }, pullRequest: { number: 1, headRefOid: sha('a') } },
    { position: 2, baseCommit: { oid: sha('d') }, headCommit: { oid: sha('e') }, pullRequest: { number: 2, headRefOid: sha('b') } },
  ];
  const refs = queue.map((entry, i) => ({ ref: `refs/heads/gh-readonly-queue/main/pr-${i + 1}-fixture`, object: { sha: entry.headCommit.oid } }));
  const f = fixture({ pulls: [pr(1), pr(2, sha('b')), pr(3, sha('f'))], queue, refs });
  const payload = { action: 'checks_requested', repository: { full_name: repository }, merge_group: {
    head_sha: sha('e'), base_sha: sha('d'), base_ref: 'refs/heads/main', head_ref: refs[1].ref,
  } };
  return { ...f, queue, refs, payload };
};

const exhaustedPresentationApp = (f, store) => new GitHubApp({
  appId: f.github.appId, repo: repository, now: f.gate.now,
  budget: new GitHubBudget({ store, scope: 'unsent-receipt-write', now: f.gate.now,
    limits: { presentation: { charge: 0 } } }),
  privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
  fetchImpl: async () => assert.fail('Exhausted presentation write must not dispatch'),
});

for (const interruption of ['budget deferral', 'write failure', 'restart mid-plan', 'newer exact approval',
  'off-mode redelivery', 'PR-head write failure']) {
  test(`delivery retains denied groups across ${interruption}`, async (t) => {
    const f = queuedFixture();
    const peer = pr(4);
    f.pulls.push(peer);
    f.reviews.set(4, approved());
    const directory = await mkdtemp(join(tmpdir(), 'approval-plan-'));
    const path = join(directory, 'state.sqlite');
    let store = new Store(path);
    t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
    let applied = 0;
    let receiveReads = true;
    const start = () => {
      const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
      const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now,
        publisher: new Publisher({ github: f.github, store }), mergeLaneEnabled: false });
      const apply = scheduler.apply.bind(scheduler);
      scheduler.apply = (...args) => { applied++; return apply(...args); };
      return { gate, scheduler };
    };
    let { gate, scheduler } = start();
    await gate.reconcile();
    const first = sha('d');
    const last = sha('e');
    f.queue.length = 0;
    const hold = ['restart mid-plan', 'PR-head write failure'].includes(interruption);
    if (hold) peer.labels = [{ name: 'hold' }];
    else f.reviews.set(4, [{ ...approved()[0], state: 'DISMISSED' }]);
    const request = f.github.request;
    const firstId = result(f, first).id;
    const lastId = result(f, last).id;
    let interrupt = true;
    let initialDelivery = true;
    const app = new GitHubApp({
      appId: f.github.appId, repo: repository, now: f.gate.now,
      budget: new GitHubBudget({ store, scope: 'plan-fixture', now: f.gate.now,
        limits: { presentation: { charge: 1 } } }),
      privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
      fetchImpl: async (url, { method, body }) => Response.json(await request(method, new URL(url).pathname, JSON.parse(body))),
    });
    app.token = async () => 'fixture';
    f.github.request = (method, endpoint, body) => {
      assert.ok(receiveReads || method !== 'GET', 'saved plans must not rediscover PR or review authority');
      if (interrupt && method === 'PATCH' && interruption === 'PR-head write failure') throw new Error('Checks unavailable');
      if (interrupt && method === 'PATCH' && (endpoint.endsWith(`/${firstId}`) || endpoint.endsWith(`/${lastId}`))) {
        if (initialDelivery) return app.request(method, endpoint, body);
        if (endpoint.endsWith(`/${lastId}`)) throw new Error('Group check temporarily unwritable');
      }
      return request(method, endpoint, body);
    };
    const id = 'dismiss-peer';
    if (hold) peer.head.repo = { full_name: repository };
    const event = hold ? 'pull_request' : 'pull_request_review';
    const payload = { action: hold ? 'labeled' : 'dismissed', holdApplied: hold,
      repository: { full_name: repository }, pull_request: peer };
    store.receiveDelivery(id, event, payload, f.gate.now());
    await scheduler.processDelivery(id).catch(() => {});
    initialDelivery = false;
    assert.equal(result(f, first).conclusion, interruption === 'PR-head write failure' ? 'success' : 'failure');
    assert.equal(result(f, last).conclusion, 'success');
    assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'received');
    const originalOperations = applied;
    if (interruption === 'restart mid-plan') assert.equal(originalOperations, 0, 'receipt debt holds the native operation');

    if (interruption === 'off-mode redelivery') {
      const secret = 'fixture';
      const server = createWebhookServer({ store, scheduler, secret, mode: 'off', appId: f.github.appId });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const body = JSON.stringify(payload);
        const headers = { 'x-github-event': event, 'x-github-delivery': id,
          'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` };
        assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/github`,
          { method: 'POST', headers, body })).status, 202);
      } finally {
        await new Promise((resolve) => server.close(resolve));
      }
      assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'received');
    }

    if (interruption === 'restart mid-plan') {
      store.close();
      store = new Store(path);
      ({ gate, scheduler } = start());
    }
    peer.head.sha = sha('9');
    f.reviews.set(4, approved(peer.head.sha));
    if (interruption === 'write failure') {
      receiveReads = false;
      for (let i = 0; i < 3; i++) {
        f.advance();
        await scheduler.retryReceivedNow();
      }
      assert.equal(result(f, last).conclusion, 'success', 'the target remains pending while unwritable');
    }
    interrupt = false;
    if (interruption === 'newer exact approval') {
      f.queue.push(
        { position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: first }, pullRequest: { number: 1, headRefOid: sha('a') } },
        { position: 2, baseCommit: { oid: first }, headCommit: { oid: last }, pullRequest: { number: 2, headRefOid: sha('b') } },
      );
      await gate.delivery('merge_group', f.payload);
    }
    if (interruption === 'PR-head write failure') {
      await gate.delivery('pull_request_review', {
        action: 'submitted', repository: { full_name: repository }, pull_request: f.pulls[0],
      });
      f.advance();
      await scheduler.retryReceivedNow();
      assert.equal(result(f, last).conclusion, 'failure', 'the saved normal fallback was paid before native work');
    }
    receiveReads = false;
    const before = f.writes.length;
    f.advance();
    await scheduler.retryReceivedNow();
    assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'processed');
    assert.equal(applied, originalOperations + Number(hold),
      'prior delivery operations must not replay');
    const writtenHeads = ['newer exact approval', 'PR-head write failure'].includes(interruption) ? [] : [last];
    assert.deepEqual(f.writes.slice(before).map(({ head_sha, conclusion }) => [head_sha, conclusion]),
      writtenHeads.map((head) => [head, 'failure']));
    assert.equal(result(f, last).conclusion, interruption === 'newer exact approval' ? 'success' : 'failure');
  });
}

test('a later retarget operation failure does not replay an already-completed cancel', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  f.queue.length = 0;
  const pull = f.pulls[0];
  const old = structuredClone(pull);
  old.head.repo = { full_name: repository };
  const id = 'retarget-with-group-plan';
  const keepGreen = result(f, sha('e')).id;
  const request = f.github.request;
  const app = exhaustedPresentationApp(f, store);
  let liveReads = 0;
  let interrupt = true;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === 2) pull.head.sha = sha('9');
    if (interrupt && method === 'PATCH' && endpoint.endsWith(`/${keepGreen}`)) return app.request(method, endpoint, body);
    return request(method, endpoint, body);
  };
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now,
    mergeLaneEnabled: false, publisher: {
      queued: async () => { throw new Error('Queued check temporarily unwritable'); },
      terminal: async () => {},
    } });
  store.receiveDelivery(id, 'pull_request', { action: 'edited', changes: { base: {} },
    repository: { full_name: repository }, pull_request: old }, f.gate.now());
  await assert.rejects(scheduler.processDelivery(id), /revocations pending/u);
  assert.equal(store.active(1), undefined);
  interrupt = false;
  f.advance();
  await assert.rejects(scheduler.processDelivery(id), /Queued check temporarily unwritable/u);
  const replacement = store.active(1);
  assert.ok(replacement);
  f.advance();
  await scheduler.retryReceivedNow();
  assert.equal(store.active(1)?.id, replacement.id, 'retry must not cancel the replacement');
  assert.equal(result(f, sha('e')).conclusion, 'failure');
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'processed');
});

for (const interrupted of [sha('a'), sha('8')]) {
test(`restart during the ${interrupted[0]} head write retains observed drift and omitted groups`, async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-drift-plan-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const start = () => {
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    return { gate, scheduler: new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false }) };
  };
  let { gate, scheduler } = start();
  await gate.reconcile();
  f.queue.length = 0;
  const pull = f.pulls[0];
  const next = sha('8');
  const request = f.github.request;
  let liveReads = 0;
  const reached = Promise.withResolvers();
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === 2) pull.head.sha = next;
    if (method !== 'GET' && (body?.head_sha ?? f.checks.find(({ id }) => endpoint.endsWith(`/${id}`))?.head_sha)
      === interrupted && body?.conclusion === 'failure') {
      reached.resolve();
      return new Promise(() => {}); // The process stops while the write is unconfirmed.
    }
    return request(method, endpoint, body);
  };
  const id = 'changed-head';
  store.receiveDelivery(id, 'pull_request_review', {
    action: 'dismissed', repository: { full_name: repository }, pull_request: pull,
  }, f.gate.now());
  void scheduler.processDelivery(id).catch(() => {});
  await reached.promise;
  assert.equal(result(f, sha('e')).conclusion, 'success');
  store.close();

  f.github.request = request;
  pull.head.sha = sha('9');
  f.reviews.set(1, approved(pull.head.sha));
  store = new Store(path);
  ({ scheduler } = start());
  for (let i = 0; i < 2; i++) {
    f.advance();
    await scheduler.retryReceivedNow();
  }
  assert.equal(result(f, pull.head.sha).conclusion, 'success');
  for (const target of [sha('a'), sha('d'), sha('e')]) assert.equal(result(f, target)?.conclusion, 'failure');
  assert.equal(result(f, next)?.conclusion, interrupted === next ? 'failure' : undefined);
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'processed');
});
}

for (const synthetic of [false, true]) {
  test(`restart during queue pagination preserves confirmed denials, not provisional drift (synthetic: ${synthetic})`, async (t) => {
    const f = queuedFixture();
    const directory = await mkdtemp(join(tmpdir(), 'approval-paginated-drift-'));
    const path = join(directory, 'state.sqlite');
    let store = new Store(path);
    t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
    const start = () => {
      const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
      return { gate, scheduler: new Scheduler({ store, github: f.github, approvalGate: gate,
        now: f.gate.now, mergeLaneEnabled: false }) };
    };
    let { gate, scheduler } = start();
    await gate.reconcile();
    const pull = f.pulls[synthetic ? 2 : 0];
    const original = synthetic ? sha('e') : pull.head.sha;
    pull.head.sha = original;
    f.reviews.set(pull.number, approved(original));
    f.queue.length = 0;
    const event = 'pull_request_review';
    const payload = { action: 'submitted', repository: { full_name: repository }, pull_request: pull };
    await gate.delivery(event, payload);
    assert.equal(result(f, original).conclusion, 'success');

    const drift = sha('8');
    const graphql = f.github.graphql;
    const nextPage = Promise.withResolvers();
    f.github.graphql = async (_query, { after }) => {
      if (after === 'next') {
        nextPage.resolve();
        return new Promise(() => {}); // The process stops while reading the next page.
      }
      return { repository: { mergeQueue: { entries: {
        nodes: [{ position: 1, state: 'QUEUED', headCommit: null,
          pullRequest: { number: pull.number, headRefOid: drift } }],
        totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 'next' },
      } } } };
    };
    const id = 'interrupted-queue-pagination';
    store.receiveDelivery(id, event, payload, f.gate.now());
    void scheduler.processDelivery(id).catch(() => {});
    await nextPage.promise;
    assert.equal(result(f, original).conclusion, 'success', 'the original write has not dispatched');
    store.close();

    f.github.graphql = graphql;
    pull.head.sha = sha('9');
    f.reviews.set(pull.number, approved(pull.head.sha));
    store = new Store(path);
    ({ scheduler } = start());
    for (let i = 0; i < 2; i++) {
      f.advance();
      await scheduler.retryReceivedNow();
    }
    assert.equal(result(f, original).conclusion, synthetic ? 'success' : 'failure');
    assert.equal(result(f, drift), undefined);
    assert.equal(result(f, pull.head.sha).conclusion, 'success');
    assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'processed');
  });
}

for (const interruption of ['shared hold before review', 'synthetic snapshot mismatch']) {
  test(`restart preserves only established denials after ${interruption}`, async (t) => {
    const f = queuedFixture();
    const directory = await mkdtemp(join(tmpdir(), 'approval-established-denials-'));
    const path = join(directory, 'state.sqlite');
    let store = new Store(path);
    t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
    const start = () => new ApprovalGate({ github: f.github, store, now: f.gate.now });
    let gate = start();
    const group = sha('e');
    const changed = sha('8');
    const hold = interruption === 'shared hold before review';
    const pull = f.pulls[hold ? 0 : 2];
    const peer = pr(4);
    if (hold) {
      f.pulls.push(peer);
      f.reviews.set(4, approved());
    }
    await gate.reconcile();
    const groupId = result(f, group).id;
    f.queue.length = 0;
    if (hold) peer.labels = [{ name: 'hold' }];
    else {
      pull.head.sha = group;
      f.reviews.set(pull.number, approved(group));
    }

    const request = f.github.request;
    const reached = Promise.withResolvers();
    let sharedReads = 0;
    f.github.request = (method, endpoint, body) => {
      if (!hold && method === 'GET' && endpoint.startsWith(`${root}/pulls?`) && ++sharedReads === 2) {
        pull.head.sha = changed;
      }
      if (hold ? method === 'GET' && endpoint.startsWith(`${root}/pulls/4/reviews?`)
        : method === 'PATCH' && endpoint.endsWith(`/${groupId}`) && body?.conclusion === 'failure') {
        reached.resolve();
        return new Promise(() => {}); // The next operation never returns.
      }
      return request(method, endpoint, body);
    };
    const id = 'observed-denial';
    const payload = { action: 'dismissed', repository: { full_name: repository }, pull_request: pull };
    store.receiveDelivery(id, 'pull_request_review', payload, f.gate.now());
    void gate.delivery('pull_request_review', payload, id).catch(() => {});
    await reached.promise;
    assert.equal(result(f, group).conclusion, 'success');
    store.close();

    f.github.request = request;
    if (hold) peer.head.sha = changed;
    store = new Store(path);
    gate = start();
    await gate.drainRevocations(id);
    assert.equal(result(f, group).conclusion, hold ? 'failure' : 'success');
  });
}

for (const interruption of ['final live read', 'next branch queue', 'failure after first drift in final live read', 'review after final live hold']) {
test(`complete queue evidence survives interruption at the ${interruption}`, async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-visible-drift-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const start = () => new ApprovalGate({ github: f.github, store, now: f.gate.now });
  let gate = start();
  const [pull, peer] = f.pulls;
  peer.head.sha = pull.head.sha;
  f.reviews.set(2, approved(pull.head.sha));
  const group = sha('e');
  f.queue.splice(0, f.queue.length, {
    position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: group },
    pullRequest: { number: peer.number, headRefOid: pull.head.sha },
  });
  await gate.delivery('merge_group', { ...f.payload, merge_group: { ...f.payload.merge_group, base_sha: sha('c') } });
  assert.equal(result(f, group).conclusion, 'success');
  const lateDrift = interruption === 'failure after first drift in final live read';
  const lateHold = interruption === 'review after final live hold';
  const original = pull.head.sha;
  if (!lateDrift && !lateHold) f.queue.push({ position: 2, state: 'QUEUED', headCommit: null,
    pullRequest: { number: pull.number, headRefOid: sha('8') } });
  const request = f.github.request;
  const graphql = f.github.graphql;
  const reached = Promise.withResolvers();
  const stopped = () => {
    reached.resolve();
    return new Promise(() => {}); // The next request never completes.
  };
  if (interruption === 'next branch queue') {
    f.pulls[2].base.ref = 'release';
    f.github.graphql = (query, variables) => variables.branch === 'release'
      ? stopped() : graphql(query, variables);
  } else {
    let snapshots = 0;
    f.github.request = (method, endpoint, body) => {
      if (method === 'GET' && endpoint.startsWith(`${root}/pulls?`) && ++snapshots === 2) {
        if (lateHold) peer.labels = [{ name: 'hold' }];
        else if (lateDrift) pull.head.sha = sha('8');
        else return stopped();
      }
      if (lateHold && snapshots === 2 && endpoint.startsWith(`${root}/pulls/1/reviews?`)) return stopped();
      const head = body?.head_sha ?? f.checks.find(({ id }) => endpoint.endsWith(`/${id}`))?.head_sha;
      if (lateDrift && body?.conclusion === 'failure' && head === original) return stopped();
      return request(method, endpoint, body);
    };
  }
  const id = 'observed-built-drift';
  const event = 'pull_request_review';
  const payload = { action: lateHold ? 'submitted' : 'dismissed', repository: { full_name: repository }, pull_request: pull };
  store.receiveDelivery(id, event, payload, f.gate.now());
  void gate.delivery(event, payload, id).catch(() => {});
  await reached.promise;
  assert.equal(result(f, group).conclusion, 'success', 'the journal must not advance failure writes');
  store.close();

  f.github.request = request;
  f.github.graphql = graphql;
  pull.head.sha = sha('9');
  f.queue.length = 0;
  store = new Store(path);
  gate = start();
  await gate.drainRevocations(id);
  assert.equal(result(f, group).conclusion, 'failure');
});

}

test('an invalid built prefix does not suppress the final live drift observation', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const [pull] = f.pulls;
  const actual = sha('9');
  await gate.publish(actual, 'success', 'Prior exact approval');
  f.queue[0].pullRequest.headRefOid = sha('8');
  f.queue[1].position = f.queue[0].position;
  const request = f.github.request;
  const graphql = f.github.graphql;
  let queueReads = 0;
  let snapshots = 0;
  f.github.graphql = (query, variables) => {
    if (++queueReads > 1) f.queue.length = 0;
    return graphql(query, variables);
  };
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint.startsWith(`${root}/pulls?`) && ++snapshots === 2) pull.head.sha = actual;
    return request(method, endpoint, body);
  };
  const id = 'unverified-prefix';
  const event = 'pull_request_review';
  const payload = { action: 'submitted', repository: { full_name: repository }, pull_request: pull };
  store.receiveDelivery(id, event, payload, f.gate.now());
  await gate.delivery(event, payload, id);
  assert.equal(result(f, actual).conclusion, 'failure');
});

for (const recover of [false, true]) {
test(`promotion preserves receipt-map order with one presentation slot (retry: ${recover})`, async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const [pull, peer] = f.pulls;
  const early = sha('e');
  const late = sha('7');
  await gate.delivery('merge_group', f.payload);
  pull.head.sha = peer.head.sha;
  f.reviews.set(1, approved(pull.head.sha));
  const ref = 'refs/heads/gh-readonly-queue/main/pr-1-later';
  f.refs.push({ ref, object: { sha: late } });
  f.queue.splice(0, f.queue.length, {
    position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: late },
    pullRequest: { number: pull.number, headRefOid: pull.head.sha },
  });
  await gate.delivery('merge_group', { ...f.payload, merge_group: {
    ...f.payload.merge_group, head_sha: late, base_sha: sha('c'), head_ref: ref,
  } });
  assert.equal(result(f, early).conclusion, 'success');
  assert.equal(result(f, late).conclusion, 'success');
  f.queue.splice(0, f.queue.length, { position: 1, state: 'QUEUED', headCommit: null,
    pullRequest: { number: pull.number, headRefOid: sha('8') } });
  pull.labels = [{ name: 'hold' }];
  const ids = new Set([result(f, early).id, result(f, late).id]);
  const request = f.github.request;
  const app = new GitHubApp({
    appId: f.github.appId, repo: repository, now: f.gate.now,
    budget: new GitHubBudget({ store, scope: 'promoted-receipt', now: f.gate.now,
      limits: { presentation: { charge: 1 } } }),
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => Response.json(await request(method, new URL(url).pathname, JSON.parse(body))),
  });
  app.token = async () => 'fixture';
  let writer = recover ? exhaustedPresentationApp(f, store) : app;
  f.github.request = (method, endpoint, body) => method === 'PATCH' && ids.has(Number(endpoint.split('/').at(-1)))
    ? writer.request(method, endpoint, body) : request(method, endpoint, body);
  const event = 'pull_request';
  const payload = { action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: pull };
  const id = 'promoted-receipt-order';
  store.receiveDelivery(id, event, payload, f.gate.now());
  if (recover) {
    const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false });
    await assert.rejects(scheduler.processDelivery(id), /revocations pending/u);
    assert.equal(result(f, early).conclusion, 'success');
    assert.equal(result(f, late).conclusion, 'success');
    writer = app;
    f.advance();
    await scheduler.retryReceivedNow();
  } else {
    await gate.delivery(event, payload, id);
  }
  assert.equal(result(f, early).conclusion, 'failure');
  assert.equal(result(f, late).conclusion, 'success');
});
}

test('a failed listed receipt does not take the remaining shared presentation slot', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const [pull, peer] = f.pulls;
  const listed = sha('e');
  const shared = sha('7');
  await gate.delivery('merge_group', f.payload);
  const ref = 'refs/heads/gh-readonly-queue/main/pr-2-later';
  f.refs.push({ ref, object: { sha: shared } });
  f.queue.splice(0, f.queue.length, {
    position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: shared },
    pullRequest: { number: peer.number, headRefOid: peer.head.sha },
  });
  await gate.delivery('merge_group', { ...f.payload, merge_group: {
    ...f.payload.merge_group, head_sha: shared, base_sha: sha('c'), head_ref: ref,
  } });
  assert.equal(result(f, listed).conclusion, 'success');
  assert.equal(result(f, shared).conclusion, 'success');
  f.queue.length = 0;
  pull.labels = [{ name: 'hold' }];
  const listedPath = `${root}/check-runs/${result(f, listed).id}`;
  const sharedPath = `${root}/check-runs/${result(f, shared).id}`;
  const request = f.github.request;
  const paginate = f.github.paginate;
  const wire = [];
  const app = new GitHubApp({
    appId: f.github.appId, repo: repository, now: f.gate.now,
    budget: new GitHubBudget({ store, scope: 'listed-shared-retry', now: f.gate.now,
      limits: { presentation: { charge: 3 } } }),
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => {
      const { pathname, search } = new URL(url);
      wire.push([method, pathname]);
      if (method === 'GET') return Response.json({ check_runs: await paginate(pathname + search) });
      if (pathname === listedPath) return Response.json({ message: 'check-specific rejection' }, { status: 422 });
      return Response.json(await request(method, pathname, JSON.parse(body)));
    },
  });
  app.token = async () => 'fixture';
  let retry = false;
  let listedLookups = 0;
  f.github.request = (method, path, body) => method === 'PATCH' && (path === listedPath || path === sharedPath)
    ? retry ? app.request(method, path, body) : Promise.reject(new Error('Listed check temporarily unwritable'))
    : request(method, path, body);
  f.github.paginate = async (path, key) => {
    if (!retry || !path.includes(`/commits/${listed}/`)) return paginate(path, key);
    listedLookups++;
    return (await app.request('GET', path))[key];
  };
  const id = 'listed-to-shared';
  const event = 'pull_request';
  const payload = { action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: structuredClone(pull) };
  store.receiveDelivery(id, event, payload, f.gate.now());
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false });
  await assert.rejects(scheduler.processDelivery(id), /authority could not be fully revoked/u);
  pull.head.sha = peer.head.sha;
  retry = true;
  await assert.rejects(scheduler.processDelivery(id), /authority could not be fully revoked|revocation deferred/u);
  assert.equal(listedLookups, 1, 'the scheduler does not try the listed receipt again');
  assert.equal(result(f, listed).conclusion, 'success', 'the failed listed check is still due');
  assert.equal(result(f, shared).conclusion, 'failure', 'the independent shared check gets the last presentation slot');
  assert.deepEqual(wire, [['GET', `${root}/commits/${listed}/check-runs`], ['PATCH', listedPath], ['PATCH', sharedPath]]);
});

test('normal recovery keeps visible prefix order after reverse-order receipt promotion', async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-normal-order-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const start = () => new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const gate = start();
  const first = sha('d');
  const second = sha('e');
  await gate.delivery('merge_group', f.payload);
  await gate.delivery('merge_group', { ...f.payload, merge_group: {
    ...f.payload.merge_group, head_sha: first, base_sha: sha('c'), head_ref: f.refs[0].ref,
  } });
  assert.equal(result(f, first).conclusion, 'success');
  assert.equal(result(f, second).conclusion, 'success');
  const pull = f.pulls[0];
  pull.labels = [{ name: 'hold' }];
  const firstPath = `${root}/check-runs/${result(f, first).id}`;
  const secondPath = `${root}/check-runs/${result(f, second).id}`;
  const request = f.github.request;
  const reached = Promise.withResolvers();
  f.github.request = (method, endpoint, body) => {
    if (method === 'PATCH' && (endpoint === firstPath || endpoint === secondPath)) {
      reached.resolve(endpoint);
      return new Promise(() => {});
    }
    return request(method, endpoint, body);
  };
  const id = 'normal-prefix-order';
  const event = 'pull_request';
  const payload = { action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: pull };
  store.receiveDelivery(id, event, payload, f.gate.now());
  void gate.delivery(event, payload, id).catch(() => {});
  assert.equal(await reached.promise, firstPath, 'fresh writes still begin at the first visible prefix');
  store.close();

  f.queue.length = 0;
  store = new Store(path);
  const app = new GitHubApp({
    appId: f.github.appId, repo: repository, now: f.gate.now,
    budget: new GitHubBudget({ store, scope: 'normal-prefix-order', now: f.gate.now,
      limits: { presentation: { charge: 1 }, review: { charge: 1 } } }),
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => Response.json(await request(method, new URL(url).pathname, JSON.parse(body))),
  });
  app.token = async () => 'fixture';
  f.github.request = (method, endpoint, body) => method === 'PATCH' && (endpoint === firstPath || endpoint === secondPath)
    ? app.request(method, endpoint, body) : request(method, endpoint, body);
  await assert.rejects(start().drainRevocations(id), { code: 'github_budget_deferred' });
  assert.equal(result(f, first).conclusion, 'failure');
  assert.equal(result(f, second).conclusion, 'success', 'the second normal write is still deferred');
});

for (const observedAt of ['direct GET', 'shared list', 'absent list member', 'malformed list member',
  'queue recheck', 'queue invalid prefix', 'queue base change', 'queue member reorder', 'queue member replaced']) {
test(`merge-group member drift recovery from ${observedAt}`, async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-group-member-drift-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const start = () => {
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    return new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false });
  };
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.delivery('merge_group', f.payload);
  const target = f.payload.merge_group.head_sha;
  const checkId = result(f, target).id;
  const drift = sha('8');
  const queueObservation = observedAt.startsWith('queue ');
  if (observedAt === 'direct GET') f.pulls[0].head.sha = drift;
  const graphql = f.github.graphql;
  if (queueObservation) {
    let queueReads = 0;
    f.github.graphql = async (...args) => {
      const response = await graphql(...args);
      if (++queueReads % 2 !== 0) return response;
      const fresh = structuredClone(response);
      const [first, second] = fresh.repository.mergeQueue.entries.nodes;
      switch (observedAt) {
        case 'queue recheck': first.pullRequest.headRefOid = drift; break;
        case 'queue invalid prefix':
          first.pullRequest.headRefOid = drift;
          first.position = second.position;
          break;
        case 'queue base change': first.baseCommit.oid = sha('9'); break;
        case 'queue member reorder': [first.pullRequest, second.pullRequest] = [second.pullRequest, first.pullRequest]; break;
        case 'queue member replaced': first.pullRequest = { number: 3, headRefOid: sha('f') }; break;
      }
      return fresh;
    };
  }
  const request = f.github.request;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint.startsWith(`${root}/pulls?`) && !queueObservation && observedAt !== 'direct GET') {
      const [member, ...peers] = f.pulls;
      if (observedAt === 'absent list member') return peers;
      return [{ ...member, head: { sha: drift }, ...(observedAt === 'malformed list member' && { draft: undefined }) },
        ...peers];
    }
    if (method === 'PATCH' && endpoint.endsWith(`/${checkId}`) && body?.conclusion === 'failure') {
      throw new Error('Group check temporarily unwritable');
    }
    return request(method, endpoint, body);
  };
  const id = 'confirmed-group-member-drift';
  store.receiveDelivery(id, 'merge_group', f.payload, f.gate.now());
  let scheduler = start();
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(scheduler.processDelivery(id));
    f.advance();
  }
  assert.equal(result(f, target).conclusion, 'success');
  store.close();

  f.github.request = request;
  f.github.graphql = graphql;
  f.queue.length = 0;
  store = new Store(path);
  scheduler = start();
  await scheduler.retryReceivedNow();
  const confirmed = ['direct GET', 'shared list', 'queue recheck'].includes(observedAt);
  assert.equal(result(f, target).conclusion, confirmed ? 'failure' : 'success');
  assert.equal(result(f, drift), undefined, 'only the synthetic check can be denied');
});
}

test('exhausted recovery pays independent saved receipts after a hard normal failure', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  f.queue.length = 0;
  const original = f.pulls[0];
  const drift = sha('8');
  const group = sha('e');
  const checkId = result(f, group).id;
  const request = f.github.request;
  const app = exhaustedPresentationApp(f, store);
  let liveReads = 0;
  let presentationAvailable = false;
  let normalAvailable = false;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === 2) original.head.sha = drift;
    if (!normalAvailable && body?.head_sha === drift && body?.conclusion === 'failure') {
      throw new Error('Orphaned normal check unavailable');
    }
    if (!presentationAvailable && method === 'PATCH' && endpoint.endsWith(`/${checkId}`)) {
      return app.request(method, endpoint, body);
    }
    return request(method, endpoint, body);
  };
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false });
  const id = 'independent-exhausted-receipt';
  store.receiveDelivery(id, 'pull_request_review', {
    action: 'dismissed', repository: { full_name: repository }, pull_request: original,
  }, f.gate.now());
  await assert.rejects(scheduler.processDelivery(id));
  original.head.sha = sha('9');
  f.reviews.set(1, approved(original.head.sha));
  presentationAvailable = true;
  for (let attempt = 0; attempt < 2; attempt++) {
    f.advance();
    await assert.rejects(scheduler.processDelivery(id));
    assert.equal(result(f, group).conclusion, 'success', 'the failed normal phase still blocks fresh presentation');
  }

  f.advance();
  await assert.rejects(scheduler.processDelivery(id), /Orphaned normal check unavailable/u);
  assert.equal(result(f, group).conclusion, 'failure');
  normalAvailable = true;
  f.advance();
  await scheduler.retryReceivedNow();
  assert.equal(result(f, drift).conclusion, 'failure', 'the original hard error did not erase the normal obligation');
});

test('a cold pending check cannot outrun the journal for a fetched hold', async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-cold-hold-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const start = () => new ApprovalGate({ github: f.github, store, now: f.gate.now });
  let gate = start();
  await gate.delivery('merge_group', f.payload);
  const pull = f.pulls[0];
  const group = sha('e');
  assert.equal(result(f, group).conclusion, 'success');
  assert.equal(result(f, pull.head.sha), undefined);
  f.queue.length = 0;
  pull.labels = [{ name: 'hold' }];
  const request = f.github.request;
  const reached = Promise.withResolvers();
  f.github.request = (method, endpoint, body) => {
    if (method === 'POST' && body?.head_sha === pull.head.sha && body?.status === 'in_progress') {
      reached.resolve();
      return new Promise(() => {}); // The pending check never reaches GitHub.
    }
    return request(method, endpoint, body);
  };
  const id = 'hold-before-pending';
  const payload = { action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: pull };
  store.receiveDelivery(id, 'pull_request', payload, f.gate.now());
  void gate.delivery('pull_request', payload, id).catch(() => {});
  await reached.promise;
  store.close();

  f.github.request = request;
  pull.head.sha = sha('9');
  pull.labels = [];
  f.reviews.set(1, approved(pull.head.sha));
  store = new Store(path);
  gate = start();
  await gate.drainRevocations(id);
  assert.equal(result(f, group).conclusion, 'failure');
});

test('synchronize preserves fetched direct hold evidence across a cold pending lookup and restart', async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-cold-sync-hold-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const start = () => new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await f.gate.delivery('merge_group', f.payload);
  const pull = f.pulls[0];
  const head = pull.head.sha;
  await f.gate.publish(head, 'success', 'Prior exact verification');
  await f.gate.publish(sha('e'), 'success', 'Prior group verification');
  let gate = start();
  gate.remember(sha('e'), [{ number: pull.number, head }]);
  pull.labels = [{ name: 'HoLd' }];
  const paginate = f.github.paginate;
  const reached = Promise.withResolvers();
  f.github.paginate = (endpoint, key) => {
    if (endpoint.startsWith(`${root}/commits/${head}/check-runs?`)) {
      reached.resolve();
      return new Promise(() => {}); // Crashed before the cold pending lookup returned.
    }
    return paginate(endpoint, key);
  };
  const id = 'synchronize-hold-before-pending';
  const payload = { action: 'synchronize', repository: { full_name: repository }, pull_request: pull };
  store.receiveDelivery(id, 'pull_request', payload, f.gate.now());
  void gate.delivery('pull_request', payload, id).catch(() => {});
  await reached.promise;
  assert.equal(result(f, head).conclusion, 'success');
  store.close();

  f.github.paginate = paginate;
  pull.head.sha = sha('9');
  pull.labels = [];
  f.reviews.set(1, approved(pull.head.sha));
  store = new Store(path);
  gate = start();
  await gate.drainRevocations(id);
  assert.equal(result(f, head).conclusion, 'failure', 'autonomous recovery revokes the already-observed A');
  assert.equal(result(f, sha('e')).conclusion, 'success', 'direct preflight does not create receipt or group debt');
});

test('synchronize cold lookup does not journal mismatched or malformed hold observations', async (t) => {
  for (const [kind, override] of [
    ['mismatched PR', { number: 4, labels: [{ name: 'hold' }] }],
    ['wrong base', { base: { ref: 'release' }, labels: [{ name: 'hold' }] }],
    ['malformed labels', { labels: [{ name: 'hold' }, { name: 7 }] }],
    ['body-only hold', { body: '- [ ] Gate: later' }],
    ['draft-only', { draft: true }],
  ]) await t.test(kind, async (t) => {
    const f = queuedFixture();
    const store = new Store(':memory:');
    t.after(() => store.close());
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    const pull = f.pulls[0];
    const request = f.github.request;
    f.github.request = (method, endpoint, body) => method === 'GET' && endpoint === `${root}/pulls/1`
      ? Promise.resolve({ ...pull, ...override }) : request(method, endpoint, body);
    const reached = Promise.withResolvers();
    f.github.paginate = () => {
      reached.resolve();
      return new Promise(() => {});
    };
    const id = 'unproven-synchronize-hold';
    const payload = { action: 'synchronize', repository: { full_name: repository }, pull_request: pull };
    store.receiveDelivery(id, 'pull_request', payload, f.gate.now());
    void gate.delivery('pull_request', payload, id).catch(() => {});
    await reached.promise;
    assert.equal(store.hasPendingRevocations(id), false);
  });
});

test('a saved listed receipt takes the last presentation slot before a fresh shared receipt', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const pull = f.pulls[0];
  const next = sha('9');
  const peer = pr(4, next);
  f.pulls.push(peer);
  f.reviews.set(peer.number, approved(next));
  pull.head.repo = { full_name: repository };
  const listed = sha('7');
  const shared = sha('8');
  for (const [member, group] of [[pull, listed], [peer, shared]]) {
    const ref = `refs/heads/gh-readonly-queue/main/pr-${member.number}-alone`;
    f.queue.splice(0, f.queue.length, {
      position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: group },
      pullRequest: { number: member.number, headRefOid: member.head.sha },
    });
    f.refs.push({ ref, object: { sha: group } });
    await gate.delivery('merge_group', { ...f.payload, merge_group: {
      ...f.payload.merge_group, head_sha: group, base_sha: sha('c'), head_ref: ref,
    } });
  }
  f.queue.length = 0;
  pull.labels = [{ name: 'hold' }];
  const listedId = result(f, listed).id;
  const sharedId = result(f, shared).id;
  const request = f.github.request;
  let hardError = true;
  const app = new GitHubApp({
    appId: f.github.appId, repo: repository, now: f.gate.now,
    budget: new GitHubBudget({ store, scope: 'saved-listed-retry', now: f.gate.now,
      limits: { presentation: { charge: 1 } } }),
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, { method, body }) => Response.json(await request(method, new URL(url).pathname, JSON.parse(body))),
  });
  app.token = async () => 'fixture';
  f.github.request = (method, endpoint, body) => {
    if (method === 'PATCH' && (endpoint.endsWith(`/${listedId}`) || endpoint.endsWith(`/${sharedId}`))) {
      if (hardError) throw new Error('Listed check temporarily unwritable');
      return app.request(method, endpoint, body);
    }
    return request(method, endpoint, body);
  };
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false });
  const id = 'saved-listed-beats-fresh-shared';
  const payload = { action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: pull };
  store.receiveDelivery(id, 'pull_request', payload, f.gate.now());
  await assert.rejects(scheduler.processDelivery(id), /authority could not be fully revoked/u);
  assert.equal(result(f, listed).conclusion, 'success');
  assert.equal(result(f, shared).conclusion, 'success');

  hardError = false;
  pull.head.sha = next;
  f.advance();
  await scheduler.retryReceivedNow();
  assert.equal(result(f, listed).conclusion, 'failure');
  assert.equal(result(f, shared).conclusion, 'success');
});

test('a pre-checkpoint retry pays the saved normal phase before new presentation work', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  const original = sha('a');
  const current = sha('8');
  const receipt = sha('7');
  const peer = pr(4, current);
  const member = pr(5, current);
  peer.head.repo = { full_name: repository };
  f.pulls.push(peer, member);
  f.reviews.set(peer.number, approved(current));
  f.reviews.set(member.number, approved(current));
  const ref = 'refs/heads/gh-readonly-queue/main/pr-5-previous';
  f.queue.splice(0, f.queue.length, {
    position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: receipt },
    pullRequest: { number: member.number, headRefOid: current },
  });
  f.refs.push({ ref, object: { sha: receipt } });
  await gate.delivery('merge_group', { ...f.payload, merge_group: {
    ...f.payload.merge_group, head_sha: receipt, base_sha: sha('c'), head_ref: ref,
  } });
  f.queue.length = 0;
  peer.head.sha = original;
  peer.labels = [{ name: 'hold' }];
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false });
  const request = f.github.request;
  let primaryWritable = false;
  f.github.request = (method, endpoint, body) => {
    const head = body?.head_sha ?? f.checks.find(({ id }) => endpoint.endsWith(`/${id}`))?.head_sha;
    if (!primaryWritable && method !== 'GET' && body?.conclusion === 'failure' && head === original) {
      throw new Error('Normal check unwritable');
    }
    return request(method, endpoint, body);
  };
  const id = 'pre-checkpoint-priority';
  const payload = { action: 'labeled', holdApplied: true, repository: { full_name: repository }, pull_request: peer };
  store.receiveDelivery(id, 'pull_request', payload, f.gate.now());
  await assert.rejects(scheduler.processDelivery(id));
  peer.head.sha = current;
  assert.equal(result(f, receipt).conclusion, 'success');

  f.advance();
  await scheduler.retryReceivedNow();
  assert.equal(result(f, receipt).conclusion, 'success', 'normal failure must leave new presentation work untouched');

  primaryWritable = true;
  f.advance();
  const before = f.writes.length;
  await scheduler.retryReceivedNow();
  assert.deepEqual(f.writes.slice(before).filter(({ conclusion }) => conclusion === 'failure')
    .map(({ head_sha }) => head_sha), [original, receipt]);
});

test('restart after a review-only queue-error fallback does not replay the linked denial', async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-dismissal-fallback-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const start = () => new ApprovalGate({ github: f.github, store, now: f.gate.now });
  let gate = start();
  await gate.reconcile();
  const pull = f.pulls[0];
  const omitted = sha('e');
  const groupId = result(f, omitted).id;
  f.queue.length = 0;
  f.reviews.set(1, []);
  const request = f.github.request;
  const graphql = f.github.graphql;
  f.github.graphql = async () => { throw new Error('Queue unavailable'); };
  const reached = Promise.withResolvers();
  f.github.request = (method, endpoint, body) => {
    if (method === 'PATCH' && endpoint.endsWith(`/${groupId}`) && body?.conclusion === 'failure') {
      reached.resolve();
      return new Promise(() => {}); // The fallback write never reaches GitHub.
    }
    return request(method, endpoint, body);
  };
  const id = 'dismissal-fallback';
  const payload = { action: 'dismissed', repository: { full_name: repository }, pull_request: pull };
  store.receiveDelivery(id, 'pull_request_review', payload, f.gate.now());
  void gate.delivery('pull_request_review', payload, id).catch(() => {});
  await reached.promise;
  assert.equal(result(f, omitted).conclusion, 'success');
  store.close();

  f.github.request = request;
  f.github.graphql = graphql;
  pull.head.sha = sha('9');
  f.reviews.set(1, approved(pull.head.sha));
  store = new Store(path);
  gate = start();
  await gate.drainRevocations(id);
  assert.equal(result(f, omitted).conclusion, 'success');
});

test('a stale shared list cannot persist a fallback denial of another merge group', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const pull = f.pulls[0];
  const peer = pr(4, pull.head.sha);
  f.pulls.push(peer);
  f.reviews.set(4, approved(peer.head.sha));
  await gate.reconcile();
  const group = sha('e');
  assert.equal(result(f, group).conclusion, 'success');
  const groupCheck = `${root}/check-runs/${result(f, group).id}`;
  const request = f.github.request;
  let liveAttempts = 0;
  f.github.graphql = async () => { throw new Error('Queue unavailable'); };
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint.startsWith(`${root}/pulls/4/reviews?`)) {
      peer.head.sha = sha('8');
      f.reviews.set(4, approved(peer.head.sha));
    }
    if (method === 'PATCH' && endpoint === groupCheck && body.conclusion === 'failure') {
      liveAttempts++;
      throw new Error('Legacy fallback did not reach GitHub');
    }
    return request(method, endpoint, body);
  };
  const id = 'unconfirmed-shared-head-fallback';
  const event = 'pull_request_review';
  const payload = { action: 'dismissed', repository: { full_name: repository }, pull_request: pull };
  store.receiveDelivery(id, event, payload, f.gate.now());
  await assert.rejects(gate.delivery(event, payload, id));
  assert.equal(peer.head.sha, sha('8'));
  assert.equal(liveAttempts, 1, 'keep the legacy live fallback');
  assert.equal(result(f, group).conclusion, 'success');

  f.github.request = request;
  await gate.drainRevocations(id, { recoveryOnly: true });
  assert.equal(result(f, group).conclusion, 'success');
});

for (const visibleBeforeDrift of [false, true]) {
test(`a hard receipt write error stops stale retarget cancellation (initial queue visible: ${visibleBeforeDrift})`, async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  if (!visibleBeforeDrift) f.queue.length = 0;
  const pull = f.pulls[0];
  const old = structuredClone(pull);
  old.head.repo = { full_name: repository };
  old.base.ref = 'earlier-target';
  const freshHead = sha('9');
  const row = store.enqueue({ pr: 1, head_sha: freshHead, base_ref: 'main', reason: 'synchronize', due: 0 }, f.gate.now());
  store.update(row.id, { status: 'running', run_id: 'current-run' });
  const groupId = result(f, sha('e')).id;
  const request = f.github.request;
  let liveReads = 0;
  let snapshots = 0;
  f.github.request = (method, endpoint, body) => {
    if (!visibleBeforeDrift && method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === 2) pull.head.sha = freshHead;
    if (visibleBeforeDrift && method === 'GET' && endpoint.startsWith(`${root}/pulls?`) && ++snapshots === 2) {
      pull.head.sha = freshHead;
      f.queue.length = 0;
    }
    if (method === 'PATCH' && endpoint.endsWith(`/${groupId}`)) throw new Error('Hard receipt write failure');
    return request(method, endpoint, body);
  };
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now,
    mergeLaneEnabled: false, publisher: { terminal: async () => {} } });
  const released = [];
  scheduler.runner = async (method, run) => {
    released.push([method, run]);
    return new Response(null, { status: 204 });
  };
  const id = 'stale-retarget-with-hard-receipt-error';
  store.receiveDelivery(id, 'pull_request', { action: 'edited', changes: { base: {} },
    repository: { full_name: repository }, pull_request: old }, f.gate.now());
  await assert.rejects(scheduler.processDelivery(id));
  assert.equal(store.active(1)?.id, row.id);
  assert.deepEqual(released, []);
  assert.equal(result(f, sha('e')).conclusion, 'success');

  f.github.request = request;
  await gate.drainRevocations(id);
  assert.equal(result(f, sha('e')).conclusion, 'failure');
  assert.equal(store.active(1)?.id, row.id);
});
}

test('restart during the drift write retains a confirmed shared-only omitted group', async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-shared-drift-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const start = () => new ApprovalGate({ github: f.github, store, now: f.gate.now });
  let gate = start();
  const pull = f.pulls[0];
  const peer = pr(4);
  f.pulls.push(peer);
  f.reviews.set(4, approved());
  await gate.reconcile();
  const shared = sha('7');
  const ref = 'refs/heads/gh-readonly-queue/main/pr-4-shared';
  f.queue.splice(0, f.queue.length, {
    position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: shared },
    pullRequest: { number: 4, headRefOid: sha('a') },
  });
  f.refs.push({ ref, object: { sha: shared } });
  await gate.delivery('merge_group', { ...f.payload, merge_group: {
    ...f.payload.merge_group, head_sha: shared, base_sha: sha('c'), head_ref: ref,
  } });
  f.queue.length = 0;
  f.reviews.set(4, []);
  const next = sha('8');
  const reached = Promise.withResolvers();
  let confirmed = false;
  const request = f.github.request;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint.startsWith(`${root}/pulls?`)) pull.head.sha = next;
    if (method === 'GET' && endpoint === `${root}/pulls/4`) confirmed = true;
    if (method === 'POST' && body?.head_sha === next && body.conclusion === 'failure') {
      reached.resolve();
      return new Promise(() => {}); // Stop during B's write, after confirming the blocking peer.
    }
    return request(method, endpoint, body);
  };
  const id = 'shared-confirmation-before-drift';
  const payload = { action: 'dismissed', repository: { full_name: repository }, pull_request: pull };
  store.receiveDelivery(id, 'pull_request_review', payload, f.gate.now());
  void gate.delivery('pull_request_review', payload, id).catch(() => {});
  await reached.promise;
  assert.equal(confirmed, true);
  assert.equal(result(f, shared).conclusion, 'success');
  store.close();

  f.github.request = request;
  pull.head.sha = sha('9');
  peer.state = 'closed';
  store = new Store(path);
  gate = start();
  await gate.drainRevocations(id);
  assert.equal(result(f, shared).conclusion, 'failure');
});

test('one evaluation revokes only the last observed changed head on retry', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const first = sha('8');
  const last = sha('9');
  const peer = pr(4, first);
  f.pulls.push(peer);
  f.reviews.set(4, approved(first));
  await gate.delivery('pull_request_review', {
    action: 'submitted', repository: { full_name: repository }, pull_request: peer,
  });
  const pull = f.pulls[0];
  const request = f.github.request;
  let liveReads = 0;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === 2) pull.head.sha = first;
    return request(method, endpoint, body);
  };
  f.queue.splice(0, f.queue.length, {
    position: 1, state: 'QUEUED', headCommit: null, pullRequest: { number: 1, headRefOid: last },
  });
  const id = 'last-observed-head';
  const payload = { action: 'dismissed', repository: { full_name: repository }, pull_request: pull };
  store.receiveDelivery(id, 'pull_request_review', payload, f.gate.now());
  await gate.delivery('pull_request_review', payload, id);
  assert.equal(result(f, last)?.conclusion, 'failure');
  assert.equal(result(f, first)?.conclusion, 'success');
  await gate.drainRevocations(id);
  assert.equal(result(f, first)?.conclusion, 'success', 'the valid peer must not lose its check on replay');
});

test('unknown synthetic authority retries the same failed transport write without journaling it', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now, wait: async () => {} });
  await gate.reconcile();
  const target = sha('e');
  const path = `${root}/check-runs/${result(f, target).id}`;
  const request = f.github.request;
  let attempts = 0;
  f.queue.length = 0;
  f.github.request = (method, endpoint, body) => {
    if (method === 'PATCH' && endpoint === path && body.conclusion === 'failure' && ++attempts === 1) {
      throw new TypeError('fetch failed');
    }
    return request(method, endpoint, body);
  };
  const id = 'incomplete-group-transport';
  store.receiveDelivery(id, 'merge_group', f.payload, f.gate.now());
  await assert.rejects(gate.delivery('merge_group', f.payload, id));
  assert.equal(attempts, 2);
  assert.equal(result(f, target).conclusion, 'failure');
  assert.equal(store.hasPendingRevocations(id), false);
});

for (const held of [false, true]) {
test(`a synthetic head fails on fallback after three HTTP 502 responses (confirmed hold: ${held})`, async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now, wait: async () => {} });
  await gate.reconcile();
  if (held) f.pulls[0].labels = [{ name: 'hold' }];
  else f.queue.length = 0;
  const target = sha('e');
  const path = `${root}/check-runs/${result(f, target).id}`;
  const request = f.github.request;
  let attempts = 0;
  const retryDelays = [];
  const app = new GitHubApp({
    appId: f.github.appId, repo: repository, now: f.gate.now,
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    sleep: async (ms) => retryDelays.push(ms),
    fetchImpl: async (url, { method, body }) => {
      assert.equal(new URL(url).pathname, path);
      assert.equal(method, 'PATCH');
      if (++attempts <= 3) return new Response('Bad Gateway', { status: 502 });
      return Response.json(await request(method, path, JSON.parse(body)));
    },
  });
  app.cachedToken = { token: 'fixture-token', expiresAt: f.gate.now() + 600000 };
  f.github.request = (method, endpoint, body) => method === 'PATCH' && endpoint === path
    ? app.request(method, endpoint, body) : request(method, endpoint, body);
  const id = 'incomplete-group-http';
  store.receiveDelivery(id, 'merge_group', f.payload, f.gate.now());
  await assert.rejects(gate.delivery('merge_group', f.payload, id), /HTTP 502/u);
  assert.deepEqual(retryDelays, [1000, 3000]);
  assert.equal(attempts, 4);
  assert.equal(result(f, target).conclusion, 'failure');
  assert.equal(store.hasPendingRevocations(id), false);
});
}

for (const scenario of ['both reads fail', 'empty fallback', 'invalid built prefix']) {
test(`recovery cannot fail a provisional peer head (${scenario})`, async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const pull = f.pulls[0];
  const drift = sha('8');
  f.pulls.push(pr(4, drift));
  f.reviews.set(4, approved(drift));
  await gate.reconcile();
  const driftCheck = `${root}/check-runs/${result(f, drift).id}`;
  const request = f.github.request;
  const graphql = f.github.graphql;
  let rejectedPages = 0, driftWrites = 0;
  if (scenario === 'invalid built prefix') {
    f.queue[0].pullRequest.headRefOid = drift;
    f.queue[1].position = f.queue[0].position;
  } else f.queue.length = 0;
  f.github.graphql = async (query, { after, ...variables }) => {
    if (scenario === 'invalid built prefix' || (scenario === 'empty fallback' && rejectedPages)) {
      return graphql(query, { ...variables, after });
    }
    if (after === 'next') {
      rejectedPages++;
      throw new Error('Second queue page unavailable');
    }
    return { repository: { mergeQueue: { entries: {
      nodes: [{ position: 1, state: 'QUEUED', headCommit: null,
        pullRequest: { number: pull.number, headRefOid: drift } }],
      totalCount: 2, pageInfo: { hasNextPage: true, endCursor: 'next' },
    } } } };
  };
  f.github.request = (method, endpoint, body) => {
    if (method === 'PATCH' && endpoint === driftCheck && body.conclusion === 'failure') {
      driftWrites++;
      throw new Error('Drift PATCH unavailable before recovery');
    }
    return request(method, endpoint, body);
  };
  const id = 'queue-only-drift';
  const event = 'pull_request_review';
  const payload = { action: 'submitted', repository: { full_name: repository }, pull_request: pull };
  store.receiveDelivery(id, event, payload, f.gate.now());
  await assert.rejects(gate.delivery(event, payload, id));
  assert.equal(rejectedPages, { 'both reads fail': 2, 'empty fallback': 1, 'invalid built prefix': 0 }[scenario]);
  assert.equal(driftWrites, 1, 'keep the legacy live write even after incomplete queue reads');
  assert.equal(result(f, drift).conclusion, 'success');
  assert.equal(result(f, pull.head.sha).conclusion, 'failure', 'confirmed denial still fails the original head');

  pull.head.sha = sha('9');
  f.github.request = request;
  f.github.graphql = graphql;
  await gate.drainRevocations(id, { recoveryOnly: true });
  assert.equal(result(f, drift).conclusion, 'success');
});
}

test('ordinary drift selection keeps legacy live targets and journals only directly confirmed heads', async (t) => {
  // Main's last-observation write is independent of later read/review errors.
  // The only live exception is saved normal debt: its hard failure delays C.
  const cases = [
    { name: 'direct GET confirms B, queue fails', direct: 'match', main: 'b', debt: 'b' },
    { name: 'direct GET mismatches PR identity', direct: 'mismatch' },
    { name: 'direct GET fails', direct: 'fail' },
    { name: 'terminal LIST confirms B, queue fallback fails', list: 'terminal', main: 'b' },
    { name: 'terminal LIST then peer review rejects', list: 'terminal', rejectReview: true, main: 'b' },
    { name: 'partial LIST sees B then next page fails', list: 'partial', main: 'b' },
    { name: 'final LIST fails without observing a head', list: 'fail' },
    { name: 'partial LIST then peer review rejects before completion', list: 'partial', rejectReview: true, main: 'b' },
    { name: 'complete queue observes B, later fallback fails', queue: 'complete', list: 'fail', main: 'b' },
    { name: 'partial queue observes B, both reads fail', queue: 'partial', main: 'b' },
    { name: 'partial queue observes B, empty fallback completes', queue: 'empty fallback', main: 'b' },
    { name: 'later partial queue observes C after LIST B', queue: 'later', list: 'terminal', main: 'c' },
    { name: 'queue C cannot inherit direct proof of B', queue: 'override', direct: 'match', main: 'c' },
    { name: 'saved normal hard failure delays directly confirmed C', direct: 'match', saved: true, main: 'c', debt: 'c' },
    { name: 'renewed live failure of saved A delays directly confirmed C',
      direct: 'match', saved: true, repeatSaved: true, main: 'c', debt: 'c' },
    { name: 'renewed live failure of saved A delays already-journaled C',
      direct: 'match', saved: true, repeatSaved: true, alreadySavedDrift: true, main: 'c', debt: 'c' },
    { name: 'LIST-only observation cannot publish a previously saved C past failed A',
      direct: 'match', list: 'terminal', saved: true, repeatSaved: true, alreadySavedDrift: true, listOnRetry: true, main: 'c', debt: 'c' },
    { name: 'saved normal hard failure does not suppress LIST-only B', list: 'terminal', saved: true, main: 'b' },
    { name: 'saved normal hard failure does not suppress queue-only B', queue: 'empty fallback', saved: true, main: 'b' },
    { name: 'saved normal budget refusal still blocks LIST-only B', list: 'terminal', saved: true, budget: true, main: 'b' },
    { name: 'saved normal hard failure allows existing receipt selection before live-only B',
      list: 'terminal', saved: true, confirm: 'peer', main: 'b' },
    { name: 'saved normal hard failure delays C selected by existing receipt lookup',
      queue: 'complete', saved: true, confirm: 'primary', main: 'c', debt: 'c' },
    { name: 'saved normal hard failure permits existing receipt lookup to discover first C',
      saved: true, confirm: 'primary', main: 'c', debt: 'c' },
    { name: 'saved hard failure and local presentation refusal still deny live-only B',
      list: 'terminal', saved: true, confirm: 'peer', confirmRefusal: 'local', main: 'b' },
    { name: 'saved hard failure and shared throttle do not dispatch B',
      list: 'terminal', saved: true, confirm: 'peer', confirmRefusal: 'shared', main: 'b' },
  ];
  for (const row of cases) await t.test(row.name, async (t) => {
    const f = queuedFixture();
    const store = new Store(':memory:');
    t.after(() => store.close());
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    const pull = f.pulls[0];
    const original = pull.head.sha;
    const b = sha('8'), c = sha('9');
    const peer = pr(4, original);
    f.pulls.push(peer, pr(5, b), pr(6, c));
    for (const p of f.pulls) f.reviews.set(p.number, approved(p.head.sha));
    await gate.reconcile();
    f.queue.length = 0;
    const id = 'ordinary-drift-selection';
    const event = row.confirm ? 'pull_request_review' : 'pull_request';
    const payload = { action: row.confirm ? 'dismissed' : 'synchronize',
      repository: { full_name: repository }, pull_request: structuredClone(pull) };
    store.receiveDelivery(id, event, payload, f.gate.now());
    const request = f.github.request;
    const graphql = f.github.graphql;
    const selected = row.saved && row.debt ? c : b;
    let attempt = 1, prReads = 0, listReads = 0, queueReads = 0;
    const attempts = [], wire = [];
    const savedError = Object.assign(new Error('Saved normal write unavailable'),
      row.budget ? { code: 'github_budget_deferred' } : { github: { status: 422 } });
    const presentation = row.confirmRefusal === 'local' ? exhaustedPresentationApp(f, store) : undefined;
    let blocked = true;
    const code = (head) => head === b ? 'b' : 'c';
    const requestUnderTest = (method, endpoint, body) => {
      if (row.confirm && githubPriority() === 'presentation' && method === 'GET'
        && endpoint === `${root}/pulls/${row.confirm === 'peer' ? peer.number : pull.number}`) {
        wire.push('confirm');
        if (row.confirm === 'primary') pull.head.sha = c;
        if (presentation) return presentation.request(method, endpoint, body);
        if (row.confirmRefusal === 'shared') throw Object.assign(new Error('Shared GitHub throttle'), { code: 'github_rate_limited' });
      }
      if (method === 'GET' && endpoint === `${root}/pulls/1` && ++prReads === 2 && row.direct
        && (!row.saved || (attempt > 1 ? !row.listOnRetry : row.alreadySavedDrift))) {
        if (row.direct === 'fail') throw new Error('Direct PR lookup unavailable');
        if (row.direct === 'mismatch') return pr(45, b);
        pull.head.sha = selected;
      }
      if (method === 'GET' && endpoint.startsWith(`${root}/pulls?`)) {
        const page = new URL(endpoint, 'https://api.github.com').searchParams.get('page');
        if (page === '2') throw new Error('Next PR list page unavailable');
        if (++listReads === 2 && row.list) {
          if (row.list === 'fail') throw new Error('Final PR list unavailable');
          pull.head.sha = row.listOnRetry ? c : b;
          if (row.rejectReview || row.confirm === 'peer') f.reviews.set(peer.number, []);
          if (row.list === 'partial') return [...f.pulls,
            ...Array.from({ length: 100 - f.pulls.length }, (_, i) => pr(i + 100, sha('6')))];
        }
      }
      if (blocked && method !== 'GET' && body?.conclusion === 'failure') {
        const head = body.head_sha ?? f.checks.find(({ id }) => endpoint.endsWith(`/${id}`))?.head_sha;
        if (head === b || head === c) {
          attempts.push(code(head));
          wire.push(code(head));
          if (row.repeatSaved && attempt > 1) return request(method, endpoint, body);
          throw new Error('Changed-head write unavailable');
        }
        if (row.saved && head === original) {
          wire.push('saved');
          throw savedError;
        }
        if (row.confirm && githubPriority() === 'presentation') wire.push('presentation failure');
      }
      return request(method, endpoint, body);
    };
    f.github.request = requestUnderTest;
    const graphqlUnderTest = async (query, { after, ...vars }) => {
      if (after) throw new Error('Next queue page unavailable');
      const read = ++queueReads;
      if ((!row.queue && row.list && read === 1) || (row.queue === 'empty fallback' && read === 2)) {
        return graphql(query, { after, ...vars });
      }
      if (row.queue) {
        if (row.queue === 'complete' && read > 1) throw new Error('Fallback queue unavailable');
        if (row.queue === 'later' && read === 1) return graphql(query, { after, ...vars });
        const partial = row.queue !== 'complete';
        return { repository: { mergeQueue: { entries: {
          nodes: [{ position: 1, state: 'QUEUED', headCommit: null,
            pullRequest: { number: pull.number, headRefOid: row.queue === 'later' || row.queue === 'override' ? c : b } }],
          totalCount: partial ? 2 : 1,
          pageInfo: { hasNextPage: partial, endCursor: partial ? 'next' : null },
        } } } };
      }
      throw new Error('Queue unavailable');
    };
    if (row.saved) {
      if (row.alreadySavedDrift) {
        f.github.graphql = graphqlUnderTest;
        await assert.rejects(gate.delivery(event, payload, id, attempt), /Changed-head write unavailable/u);
        assert.deepEqual(wire, ['saved', 'c']);
        assert.deepEqual(store.all('SELECT head_sha FROM approval_gate_revocations WHERE delivery_id=? AND drift_attempt=0 ORDER BY priority', id)
          .map(({ head_sha }) => head_sha), [original, c]);
        attempts.length = 0;
      } else {
        pull.labels = [{ name: 'hold' }];
        await assert.rejects(gate.delivery(event, payload, id, attempt), /Saved normal write unavailable/u);
      }
      pull.head.sha = row.repeatSaved ? original : sha('7');
      pull.labels = [];
      f.reviews.set(pull.number, approved(pull.head.sha));
      if (row.confirm) {
        const group = sha('3');
        const ref = 'refs/heads/gh-readonly-queue/main/pr-1-current';
        f.queue.push({ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: group },
          pullRequest: { number: pull.number, headRefOid: pull.head.sha } });
        f.refs.push({ ref, object: { sha: group } });
        f.github.request = request;
        await gate.delivery('merge_group', { ...f.payload, merge_group: {
          ...f.payload.merge_group, head_sha: group, base_sha: sha('c'), head_ref: ref,
        } });
        assert.equal(result(f, group)?.conclusion, 'success');
        f.queue.length = 0;
        f.github.request = requestUnderTest;
        if (row.confirm === 'peer') {
          peer.head.sha = pull.head.sha;
          f.reviews.set(peer.number, approved(peer.head.sha));
        } else f.reviews.set(pull.number, []);
      }
      prReads = listReads = queueReads = wire.length = 0;
      attempt++;
    }
    f.github.graphql = graphqlUnderTest;
    if (row.saved) await assert.rejects(gate.delivery(event, payload, id, attempt), (error) => error === savedError);
    else await assert.rejects(gate.delivery(event, payload, id, attempt));
    const liveWrite = row.main && !row.budget && row.confirmRefusal !== 'shared' && !(row.saved && row.debt);
    assert.deepEqual(attempts, liveWrite ? [row.main] : [],
      'legacy live write, except when saved normal debt delays a durable drift');
    if (row.saved) assert.deepEqual(wire, ['saved', ...(row.confirm ? ['confirm'] : []),
      ...(liveWrite ? [row.main] : [])], 'A is attempted before any selected live write');
    const debt = store.all('SELECT head_sha FROM approval_gate_revocations WHERE delivery_id=? AND drift_attempt=0', id)
      .map(({ head_sha }) => head_sha).filter((head) => head === b || head === c).map(code);
    assert.deepEqual(debt, row.debt ? [row.debt] : [], 'only direct exact evidence can become recovery debt');

    pull.head.sha = sha('2');
    if (row.alreadySavedDrift) {
      // The independent exact recovery path retains its existing policy even
      // when the same A is still failing; only the live retry is tier-fenced.
      await assert.rejects(gate.drainRevocations(id, { recoveryOnly: true }), (error) => error === savedError);
      assert.equal(result(f, c).conclusion, 'failure');
      assert.equal(result(f, original).conclusion, 'success');
    }
    blocked = false;
    const writesBefore = f.writes.length;
    await gate.drainRevocations(id, { recoveryOnly: true });
    const recovered = f.writes.slice(writesBefore).filter(({ conclusion }) => conclusion === 'failure').map(({ head_sha }) => head_sha);
    if (row.saved) assert.deepEqual(recovered.filter((head) => head !== sha('3')),
      row.debt && !row.alreadySavedDrift ? [original, c] : [original],
      'saved normal debt replays before exact drift; live-only drift does not replay');
    if (row.confirm) assert.equal(result(f, sha('3'))?.conclusion, 'failure', 'the listed exact target is not lost');
    for (const [label, head] of [['b', b], ['c', c]]) {
      assert.equal(result(f, head).conclusion, row.debt === label ? 'failure' : 'success');
    }
  });
});

for (const tier of ['listed', 'shared']) {
  test(`saved ${tier} synthetic receipt is not live-only when LIST rediscovers it`, async (t) => {
    const f = queuedFixture();
    const store = new Store(':memory:');
    t.after(() => store.close());
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    const target = f.pulls[tier === 'listed' ? 0 : 2];
    const a = f.pulls[0].head.sha;
    const c = sha('e');
    target.head.sha = a;
    f.reviews.set(target.number, approved(a));
    await gate.reconcile();
    assert.equal(result(f, c).conclusion, 'success');
    f.queue.length = 0;
    const payload = { action: 'dismissed', repository: { full_name: repository }, pull_request: structuredClone(target) };
    const id = `saved-${tier}-receipt`;
    store.receiveDelivery(id, 'pull_request_review', payload, f.gate.now());
    const original = f.github.request;
    const savedError = Object.assign(new Error('Saved A rejected'), { github: { status: 422 } });
    const aCheck = `${root}/check-runs/${result(f, a).id}`;
    target.labels = [{ name: 'hold' }];
    f.github.request = (method, endpoint, body) => {
      if (method === 'PATCH' && endpoint === aCheck && body?.conclusion === 'failure') {
        throw Object.assign(new Error('Initial review budget deferred'), { code: 'github_budget_deferred' });
      }
      return original(method, endpoint, body);
    };
    await assert.rejects(gate.delivery('pull_request_review', payload, id, 1), /Initial review budget deferred/u);
    const receiptPriority = tier === 'listed' ? 2 : 3;
    const owedPriority = (head) => store.get('SELECT priority FROM approval_gate_revocations WHERE delivery_id=? AND head_sha=?',
      id, head)?.priority;
    assert.equal(owedPriority(a), 0);
    assert.equal(owedPriority(c), receiptPriority);

    const d = sha('7');
    target.head.sha = d;
    target.labels = [];
    f.reviews.set(target.number, approved(d));
    let listReads = 0;
    const wire = [];
    f.github.request = (method, endpoint, body) => {
      if (method === 'GET' && endpoint.startsWith(`${root}/pulls?`) && ++listReads === 2) target.head.sha = c;
      if (method !== 'GET' && body?.conclusion === 'failure') {
        const head = body.head_sha ?? f.checks.find(({ id }) => endpoint.endsWith(`/${id}`))?.head_sha;
        wire.push(head);
        if (head === a) throw savedError;
      }
      return original(method, endpoint, body);
    };
    await assert.rejects(gate.delivery('pull_request_review', payload, id, 2), (error) => error === savedError);
    assert.deepEqual(wire, [d, a], 'deny current D, attempt saved A, never send saved C as live-only');
    assert.equal(result(f, c).conclusion, 'success');
    assert.equal(owedPriority(c), receiptPriority);
  });
}

test('restart pays old-green debt but cannot replay debt superseded by newer exact verification', async (t) => {
  for (const situation of ['old green', 'accepted success without local receipt', 'unaccepted success']) {
    await t.test(situation, async (t) => {
      const f = queuedFixture();
      const directory = await mkdtemp(join(tmpdir(), 'approval-newer-exact-'));
      const database = join(directory, 'state.sqlite');
      let store = new Store(database);
      t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
      const newGate = () => new ApprovalGate({ github: f.github, store, now: f.gate.now });
      let gate = newGate();
      await gate.reconcile();
      const group = f.payload.merge_group.head_sha;
      const path = `${root}/check-runs/${result(f, group).id}`;
      const id = 'older-group-denial';
      store.receiveDelivery(id, 'merge_group', f.payload, f.gate.now());
      const pull = f.pulls[0];
      const request = f.github.request;
      f.github.request = (method, endpoint, body) => {
        if (method === 'PATCH' && endpoint === path && body.conclusion === 'failure') {
          throw new Error('Failure publication refused');
        }
        return request(method, endpoint, body);
      };
      pull.labels = [{ name: 'hold' }];
      await assert.rejects(gate.delivery('merge_group', f.payload, id), /Failure publication refused/u);
      assert.equal(store.hasPendingRevocations(id), true);
      assert.equal(result(f, group).conclusion, 'success');

      f.github.request = request;
      if (situation !== 'old green') {
        // Start from red so a complete live verification has to write success.
        await request('PATCH', path, { conclusion: 'failure' });
        pull.labels = [];
        gate = newGate();
        const { promise: atSuccess, resolve, reject } = Promise.withResolvers();
        f.github.request = async (method, endpoint, body) => {
          if (method === 'PATCH' && endpoint === path && body.conclusion === 'success') {
            if (situation === 'accepted success without local receipt') await request(method, endpoint, body);
            resolve();
            // The old process never consumes the response or updates SQLite.
            return new Promise(() => {});
          }
          return request(method, endpoint, body);
        };
        void gate.delivery('merge_group', f.payload, id).then(
          () => reject(new Error('Verification did not reach success publication')), reject);
        await atSuccess;
      }

      f.github.request = request;
      store.close();
      store = new Store(database);
      gate = newGate();
      assert.equal(store.hasPendingRevocations(id), situation === 'old green', 'only fresh exact verification supersedes debt');
      const writesBefore = f.writes.length;
      await gate.drainRevocations(id, { recoveryOnly: true });
      assert.deepEqual(f.writes.slice(writesBefore).map(({ conclusion }) => conclusion),
        situation === 'old green' ? ['failure'] : []);
      assert.equal(result(f, group).conclusion,
        situation === 'accepted success without local receipt' ? 'success' : 'failure');
    });
  }
});

test('automatic exact 422 replay backs off each target without blocking independent denials', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  let now = f.gate.now();
  const gate = new ApprovalGate({ github: f.github, store, now: () => now });
  await gate.reconcile();
  const a = sha('a'), c = sha('e');
  const target = `${root}/check-runs/${result(f, a).id}`;
  const rejected = [];
  const original = f.github.request;
  const app = new GitHubApp({ appId: f.github.appId, repo: repository, now: () => now,
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, opts) => {
      const path = new URL(url).pathname;
      if (path === `${root}/installation`) return new Response('{"message":"Installation unavailable"}', { status: 422 });
      assert.equal(path, target);
      assert.equal(opts.method, 'PATCH');
      rejected.push(now);
      return new Response('{"message":"Rejected this check"}', { status: 422 });
    },
  });
  f.github.request = (method, endpoint, body) => method === 'PATCH' && endpoint === target && body?.conclusion === 'failure'
    ? app.request(method, endpoint, body) : original(method, endpoint, body);
  for (const id of ['first', 'overlap']) store.receiveDelivery(id, 'merge_group', f.payload, now);
  gate.recordRevocations('first', [a, c], 1, 0);
  gate.recordRevocations('overlap', [a], 1, 0);
  const firstAt = now;
  const replay = (id = 'first') => gate.drainRevocations(id, { recoveryOnly: true });

  await assert.rejects(replay(), /installation HTTP 422/u);
  app.cachedToken = { token: 'fixture-only-token', expiresAt: now + 3600000 };
  await assert.rejects(replay(), /check-runs\/\d+ HTTP 422/u);
  assert.equal(result(f, c).conclusion, 'failure', 'unrelated debt was paid in the first walk');
  for (const delay of [60000, 120000, 240000, 480000, 900000, 900000, 900000]) {
    const attempts = rejected.length;
    now += delay - 1;
    await replay('overlap');
    await replay();
    assert.equal(rejected.length, attempts, 'neither delivery can retry this target before its deadline');
    now++;
    app.cachedToken.expiresAt = now + 3600000;
    await assert.rejects(replay(), /HTTP 422/u);
  }
  assert.equal(rejected[0], firstAt);
  assert.equal(result(f, a).conclusion, 'success');
  assert.equal(store.hasPendingRevocations('first'), true);
  assert.equal(store.hasPendingRevocations('overlap'), true);

  const restarted = new ApprovalGate({ github: f.github, store, now: () => now });
  await assert.rejects(restarted.drainRevocations('first', { recoveryOnly: true }), /HTTP 422/u);
  f.github.request = original;
  now += 60000;
  await restarted.drainRevocations('first', { recoveryOnly: true });
  assert.equal(result(f, a).conclusion, 'failure');
  assert.equal(store.hasPendingRevocations('first'), false);
  assert.equal(store.hasPendingRevocations('overlap'), false);
});

for (const sweep of [false, true]) {
  test(`pre-success journal retirement error does not send denial on ${sweep ? 'sweep' : 'delivery'}`, async (t) => {
    const f = queuedFixture();
    const store = new Store(':memory:');
    t.after(() => store.close());
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    await gate.reconcile();
    const group = f.payload.merge_group.head_sha;
    const target = `${root}/check-runs/${result(f, group).id}`;
    const id = 'unpaid-verified-group';
    store.receiveDelivery(id, 'merge_group', f.payload, f.gate.now());
    const pull = f.pulls[0];
    const request = f.github.request;
    pull.labels = [{ name: 'hold' }];
    f.github.request = (method, endpoint, body) => {
      if (method === 'PATCH' && endpoint === target && body.conclusion === 'failure') {
        throw new Error('Failure publication refused');
      }
      return request(method, endpoint, body);
    };
    await assert.rejects(gate.delivery('merge_group', f.payload, id), /Failure publication refused/u);
    assert.equal(store.hasPendingRevocations(id), true);
    pull.labels = [];
    f.github.request = request;
    f.advance();
    store.run(`CREATE TRIGGER blocked_retirement BEFORE DELETE ON approval_gate_revocations
      WHEN OLD.head_sha='${group}' BEGIN SELECT RAISE(ABORT, 'fixture journal retirement failed'); END`);
    const before = f.writes.length;
    await assert.rejects(sweep ? gate.reconcile() : gate.delivery('merge_group', f.payload, id),
      (error) => (sweep ? error.errors?.[0] : error)?.cause?.message === 'fixture journal retirement failed');
    assert.deepEqual(f.writes.slice(before).filter(({ head_sha }) => head_sha === group), []);
    assert.equal(result(f, group).conclusion, 'success');
    assert.equal(store.hasPendingRevocations(id), true);
  });
}

test('periodic discovery fallback continues after confirmed failure cleanup cannot delete exact debt', async (t) => {
  for (const alreadyRed of [false, true]) await t.test(alreadyRed ? 'already-red canonical check' : 'newly acknowledged failure', async (t) => {
    const f = queuedFixture();
    const store = new Store(':memory:');
    t.after(() => store.close());
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    const first = f.pulls[0].head.sha;
    const second = f.pulls[1].head.sha;
    await gate.publish(first, alreadyRed ? 'failure' : 'success', 'prior outcome');
    await gate.publish(second, 'success', 'prior outcome');
    store.receiveDelivery('unpaid-fallback', 'pull_request', {}, f.gate.now());
    gate.recordRevocations('unpaid-fallback', [first, second], 1, 0);
    store.run(`CREATE TRIGGER blocked_fallback_cleanup BEFORE DELETE ON approval_gate_revocations
      WHEN OLD.head_sha='${first}' BEGIN SELECT RAISE(ABORT, 'fixture acknowledged failure cleanup'); END`);
    if (alreadyRed) {
      await assert.rejects(gate.drainRevocations('unpaid-fallback', { recoveryOnly: true }),
        (error) => (error.cause ?? error).message === 'fixture acknowledged failure cleanup');
      assert.equal(result(f, second).conclusion, 'success', 'the autonomous exact drain still stops on a SQLite fault');
    }
    const request = f.github.request;
    f.github.request = (method, endpoint, body) => {
      if (method === 'GET' && endpoint.startsWith(`${root}/pulls?`)) throw new Error('ordinary discovery unavailable');
      return request(method, endpoint, body);
    };

    const writes = f.writes.length;
    const error = await gate.reconcile().then(() => assert.fail('the sweep lost the cleanup fault'), (failure) => failure);
    assert.equal(result(f, first).conclusion, 'failure');
    assert.equal(result(f, second).conclusion, 'failure', 'unrelated B is revoked despite the first cleanup failure');
    assert.equal(f.writes.length - writes, alreadyRed ? 1 : 2, 'only unacknowledged failure checks are written');
    assert.deepEqual([...gate.orderedRevocations('unpaid-fallback')].map(row => row.head_sha), [first]);
    assert.ok(error.errors.some((failure) => failure.cause?.message === 'fixture acknowledged failure cleanup'));
  });
});

test('an ordinary sweep retirement fault does not skip independent ordinary or group denials', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const unrelated = pr(4, sha('8'));
  f.pulls.push(unrelated);
  f.reviews.set(4, approved(unrelated.head.sha));
  await gate.reconcile();
  const affected = f.pulls[2].head.sha;
  const group = f.payload.merge_group.head_sha;
  for (const head of [affected, unrelated.head.sha, group]) assert.equal(result(f, head).conclusion, 'success');
  store.receiveDelivery('old-ordinary-denial', 'pull_request', {}, f.gate.now());
  gate.recordRevocations('old-ordinary-denial', [affected], 3, 0);
  store.run(`CREATE TRIGGER blocked_ordinary_retirement BEFORE DELETE ON approval_gate_revocations
    WHEN OLD.head_sha='${affected}' BEGIN SELECT RAISE(ABORT, 'fixture ordinary retirement failed'); END`);

  unrelated.labels = [{ name: 'hold' }];
  const request = f.github.request;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/git/matching-refs/heads/gh-readonly-queue/main/`) {
      f.pulls[0].labels = [{ name: 'hold' }];
    }
    return request(method, endpoint, body);
  };
  f.advance();
  const error = await gate.reconcile().then(() => assert.fail('the sweep lost the retirement fault'), (failure) => failure);
  assert.equal(result(f, affected).conclusion, 'success');
  assert.equal(result(f, unrelated.head.sha).conclusion, 'failure', 'a later ordinary head still re-evaluates');
  assert.equal(result(f, group).conclusion, 'failure', 'a newly held group still re-evaluates');
  assert.ok(error.errors.some((failure) => failure.cause?.message === 'fixture ordinary retirement failed'));
  assert.equal(store.hasPendingRevocations('old-ordinary-denial'), true);
});

test('historical terminal recovery propagates a nested GitHub installation 422 without marking the check', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const calls = [];
  const github = new GitHubApp({ appId: f.github.appId, repo: repository, now: f.gate.now,
    privateKey: generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey.export({ type: 'pkcs8', format: 'pem' }),
    fetchImpl: async (url, opts) => {
      calls.push([opts.method, new URL(url).pathname]);
      return new Response('{"message":"Installation unavailable"}', { status: 422 });
    },
  });
  const publisher = new Publisher({ github, store, now: f.gate.now });
  const scheduler = new Scheduler({ store, github, publisher, now: f.gate.now, mode: 'off', mergeLaneEnabled: false });
  const row = store.enqueue({ pr: 1, head_sha: sha('a'), base_ref: 'main', reason: 'synchronize', due: 0 }, f.gate.now());
  store.update(row.id, { check_run_id: 321 });
  scheduler.recordCancellation(row, 'closed');
  await assert.rejects(scheduler.recover(), /installation HTTP 422/u);
  assert.deepEqual(calls, [['GET', `${root}/installation`]]);
  assert.deepEqual(JSON.parse(store.review(row.id).result_json).cancellation_terminal_pending, { retry_at: 0 });
});

test('off-mode startup retires only exhausted unbound provisional observations without GitHub I/O', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const github = { appId: f.github.appId, repo: repository, request: () => assert.fail('off cleanup must not contact GitHub') };
  const scheduler = new Scheduler({ store, github, mode: 'off', mergeLaneEnabled: false, now: f.gate.now });
  const insert = (id, attempts, { appId = github.appId, repo = repository, pending = null, drift = 1 } = {}) => {
    store.receiveDelivery(id, 'pull_request', {}, f.gate.now());
    store.run('UPDATE deliveries SET attempts=?,pending_native_json=? WHERE id=?', attempts, pending, id);
    store.run(`INSERT INTO approval_gate_revocations(delivery_id,app_id,repo,head_sha,member_pr,priority,evidence_at,drift_attempt)
      VALUES(?,?,?,?,?,?,?,?)`, id, appId, repo, sha('e'), 1, 1, f.gate.now(), drift);
  };
  insert('exhausted', 3);
  insert('fresh', 2);
  insert('bound', 3, { pending: '[{"type":"finishBoundCancellation","pr":1,"reviewId":10}]' });
  insert('exact', 3, { drift: 0 });
  insert('other-app', 3, { appId: github.appId + 1 });
  insert('other-repo', 3, { repo: 'somewhere/else' });
  await scheduler.recover();
  assert.deepEqual(store.all('SELECT delivery_id FROM approval_gate_revocations ORDER BY delivery_id').map(row => row.delivery_id),
    ['bound', 'exact', 'fresh', 'other-app', 'other-repo']);
  assert.deepEqual(JSON.parse(store.get('SELECT pending_native_json FROM deliveries WHERE id=?', 'bound').pending_native_json),
    [{ type: 'finishBoundCancellation', pr: 1, reviewId: 10 }]);
});

test('group review denial from a stale shared-head listing is live-only', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const peer = pr(4);
  f.pulls.push(peer);
  f.reviews.set(4, approved());
  await gate.reconcile();
  const memberHead = peer.head.sha;
  peer.head.sha = sha('9');
  f.reviews.set(4, approved(peer.head.sha));
  const group = f.payload.merge_group.head_sha;
  const path = `${root}/check-runs/${result(f, group).id}`;
  const request = f.github.request;
  let liveFailures = 0;
  let blockWrite = true;
  f.github.request = async (method, endpoint, body) => {
    if (method === 'GET' && endpoint.startsWith(`${root}/pulls?`)) {
      return (await request(method, endpoint, body)).map((listed) =>
        listed.number === peer.number ? pr(peer.number, memberHead) : listed);
    }
    if (method === 'PATCH' && endpoint === path && body.conclusion === 'failure') {
      liveFailures++;
      if (blockWrite) throw new Error('Group check temporarily unwritable');
    }
    return request(method, endpoint, body);
  };
  const id = 'group-stale-peer-review';
  store.receiveDelivery(id, 'merge_group', f.payload, f.gate.now());
  await assert.rejects(gate.delivery('merge_group', f.payload, id), /Group check temporarily unwritable/u);
  assert.equal(liveFailures, 1, 'keep the conservative live denial');
  blockWrite = false;
  await gate.drainRevocations(id, { recoveryOnly: true });
  assert.equal(liveFailures, 1, 'a stale listing plus a review cannot authorize autonomous replay');
  assert.equal(result(f, group).conclusion, 'success');
});

test('visible group acknowledgement is not re-journaled as a receipt before native work', async (t) => {
  for (const acknowledges of [true, false]) await t.test(acknowledges ? 'acknowledged failure' : 'failed write', async (t) => {
    const f = queuedFixture();
    const store = new Store(':memory:');
    t.after(() => store.close());
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    await gate.reconcile();
    const pull = f.pulls[0];
    const group = sha('e');
    const changedHead = sha('9');
    const groupCheck = `${root}/check-runs/${result(f, group).id}`;
    const graphql = f.github.graphql;
    f.github.graphql = (...args) => {
      pull.head.sha = changedHead;
      return graphql(...args);
    };
    const request = f.github.request;
    let groupWrites = 0;
    f.github.request = (method, endpoint, body) => {
      if (method === 'PATCH' && endpoint === groupCheck && body.conclusion === 'failure') {
        groupWrites++;
        if (!acknowledges) throw new Error('Group check write refused');
      }
      return request(method, endpoint, body);
    };
    const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false });
    const native = [];
    const apply = scheduler.apply.bind(scheduler);
    scheduler.apply = async (operation, ...args) => {
      native.push(operation.type);
      return apply(operation, ...args);
    };
    const id = 'receipt-after-visible-denial';
    store.receiveDelivery(id, 'pull_request', { action: 'edited', repository: { full_name: repository },
      pull_request: { ...pull, head: { ...pull.head, repo: { full_name: repository } } } }, f.gate.now());
    if (acknowledges) await scheduler.processDelivery(id);
    else await assert.rejects(scheduler.processDelivery(id), /Approval-gate membership or revocation incomplete/u);

    assert.equal(groupWrites, 1, 'same group is not written twice');
    assert.equal(result(f, group).conclusion, acknowledges ? 'failure' : 'success');
    assert.deepEqual(store.all('SELECT head_sha FROM approval_gate_revocations WHERE delivery_id=?', id)
      .map(({ head_sha }) => head_sha), acknowledges ? [] : [group]);
    assert.deepEqual(native, acknowledges ? ['mergeChanged'] : []);
    if (acknowledges) assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'processed');
  });
});

test('a deferred receipt write cannot bind native work to unfinished drift from prior intake', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  f.queue.length = 0;
  const pull = f.pulls[0];
  const head = pull.head.sha;
  const drift = sha('8');
  const target = sha('e');
  const originalCheck = `${root}/check-runs/${result(f, head).id}`;
  const receiptCheck = `${root}/check-runs/${result(f, target).id}`;
  const app = exhaustedPresentationApp(f, store);
  const request = f.github.request;
  let readCount = 0, receiptDeferrals = 0;
  let stage = 'interrupted';
  f.github.request = (method, endpoint, body) => {
    if (stage === 'interrupted') {
      if (method === 'GET' && endpoint === `${root}/pulls/1` && ++readCount === 2) pull.head.sha = drift;
      if (method === 'PATCH' && endpoint === originalCheck && body.conclusion === 'failure') {
        throw Object.assign(new Error('Original denial budget deferred'), { code: 'github_budget_deferred' });
      }
    }
    if (stage === 'presentation-blocked' && method === 'PATCH' && endpoint === receiptCheck
      && body.conclusion === 'failure' && githubPriority() === 'presentation') {
      receiptDeferrals++;
      return app.request(method, endpoint, body);
    }
    return request(method, endpoint, body);
  };
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false });
  const mergeEvents = [];
  const apply = scheduler.apply.bind(scheduler);
  scheduler.apply = async (operation, ...args) => {
    if (operation.type === 'mergeChanged') mergeEvents.push(operation.type);
    return apply(operation, ...args);
  };
  const id = 'receipt-write-with-abandoned-drift';
  pull.head.repo = { full_name: repository };
  store.receiveDelivery(id, 'pull_request', { action: 'labeled', holdApplied: true,
    repository: { full_name: repository }, pull_request: pull }, f.gate.now());
  await assert.rejects(scheduler.processDelivery(id), /Original denial budget deferred/u);
  assert.equal(store.get('SELECT head_sha FROM approval_gate_revocations WHERE delivery_id=? AND drift_attempt>0', id)?.head_sha, drift);
  assert.equal(result(f, drift), undefined);

  pull.head.sha = head;
  pull.labels = [{ name: 'hold' }];
  stage = 'presentation-blocked';
  await assert.rejects(scheduler.processDelivery(id), { code: 'github_budget_deferred' });
  assert.equal(receiptDeferrals, 1);
  assert.equal(result(f, target).conclusion, 'success');
  assert.deepEqual(mergeEvents, []);

  // Exact recovery can pay the receipt but cannot finish a provisional observation.
  stage = 'recovered';
  await gate.drainRevocations(id, { recoveryOnly: true });
  assert.equal(result(f, target).conclusion, 'failure');
  await scheduler.processDelivery(id);
  assert.equal(result(f, drift), undefined);
  assert.deepEqual(mergeEvents, ['mergeChanged']);
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'processed');
});

test('a held enqueue with no active predecessor ignores an unrelated historical 422', async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-historical-terminal-'));
  const store = new Store(':memory:');
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const terminal = [], queued = [];
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false,
    workRoot: directory, sessionsRoot: directory, publisher: {
      queued: async (row) => queued.push(row.head_sha),
      terminal: async (row) => {
        terminal.push(row.id);
        throw Object.assign(new Error('Historical terminal HTTP 422'), { github: { status: 422 } });
      },
    } });
  scheduler.runner = async () => new Response(null, { status: 204 });
  await gate.reconcile();
  const historical = store.enqueue({ pr: 1, head_sha: sha('6'), base_ref: 'main', reason: 'synchronize',
    due: f.gate.now() + 3600000 }, f.gate.now());
  await assert.rejects(scheduler.cancel(1, 'stale_head'), /Historical terminal HTTP 422/u);
  assert.equal(store.active(1), undefined);

  f.queue.length = 0;
  const pull = f.pulls[0];
  const next = sha('9');
  const payloadPull = structuredClone(pull);
  payloadPull.head = { sha: next, repo: { full_name: repository } };
  const target = sha('e');
  const path = `${root}/check-runs/${result(f, target).id}`;
  const app = exhaustedPresentationApp(f, store);
  const request = f.github.request;
  let liveReads = 0, writable = false;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === 2) pull.head.sha = next;
    if (!writable && method === 'PATCH' && endpoint === path && body.conclusion === 'failure') {
      return app.request(method, endpoint, body);
    }
    return request(method, endpoint, body);
  };
  const id = 'new-enqueue-no-active-predecessor';
  store.receiveDelivery(id, 'pull_request', { action: 'synchronize',
    repository: { full_name: repository }, pull_request: payloadPull }, f.gate.now());
  await assert.rejects(scheduler.processDelivery(id), /revocations pending/u);
  assert.equal(store.active(1), undefined);
  writable = true;
  await scheduler.processDelivery(id);
  assert.equal(result(f, target).conclusion, 'failure');
  assert.equal(store.active(1)?.head_sha, next);
  assert.deepEqual(terminal, [historical.id]);
  assert.deepEqual(queued, [next]);
});

test('ordinary review reconciliation leaves a bound replacement to its held delivery', async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-held-reconcile-'));
  const store = new Store(':memory:');
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const queued = [], terminal = [];
  let terminalWritable = false;
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false,
    workRoot: directory, sessionsRoot: directory, publisher: {
      queued: async (row) => queued.push(row.pr),
      terminal: async (row) => {
        terminal.push(row.id);
        if (!terminalWritable) throw Object.assign(new Error('Terminal HTTP 503'), { github: { status: 503 } });
      },
    } });
  scheduler.runner = async () => new Response(null, { status: 204 });
  await gate.reconcile();
  f.queue.length = 0;
  const pull = f.pulls[0];
  const next = sha('9');
  const payloadPull = structuredClone(pull);
  payloadPull.head = { sha: next, repo: { full_name: repository } };
  const unrelated = pr(4, sha('7'));
  unrelated.head.repo = { full_name: repository };
  const target = sha('e');
  const path = `${root}/check-runs/${result(f, target).id}`;
  const app = exhaustedPresentationApp(f, store);
  const request = f.github.request;
  let reads = 0, writable = false;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++reads === 2) pull.head = payloadPull.head;
    if (!writable && method === 'PATCH' && endpoint === path && body.conclusion === 'failure') {
      return app.request(method, endpoint, body);
    }
    return request(method, endpoint, body);
  };
  const paginate = f.github.paginate;
  f.github.paginate = (url, key) => url.startsWith(`${root}/pulls?`) ? [pull, unrelated] : paginate(url, key);
  const active = store.enqueue({ pr: 1, head_sha: sha('6'), base_ref: 'main', reason: 'synchronize',
    due: f.gate.now() + 3600000 }, f.gate.now());
  const id = 'replacement-held-during-sweep';
  store.receiveDelivery(id, 'pull_request', { action: 'synchronize',
    repository: { full_name: repository }, pull_request: payloadPull }, f.gate.now());
  await assert.rejects(scheduler.processDelivery(id), /revocations pending/u);
  await scheduler.reconcile();
  assert.equal(result(f, target).conclusion, 'success');
  assert.equal(store.active(1)?.id, active.id);
  assert.deepEqual(terminal, []);
  assert.deepEqual(queued, [4]);

  writable = true;
  await assert.rejects(scheduler.processDelivery(id), /Bound cancellation terminal publication pending/u);
  assert.equal(result(f, target).conclusion, 'failure');
  assert.equal(store.active(1), undefined);
  await scheduler.reconcile();
  assert.deepEqual(queued, [4], 'paid denials do not bypass the exact cancellation marker');

  terminalWritable = true;
  f.advance();
  await scheduler.processDelivery(id);
  assert.equal(store.active(1)?.head_sha, next);
  assert.deepEqual(terminal, [active.id, active.id]);
  assert.deepEqual(queued, [4, 1]);
});

test('a persisted bound replacement waits for its exact restart terminal receipt', async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-held-restart-terminal-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const first = sha('6');
  const next = sha('9');
  const active = store.enqueue({ pr: 1, head_sha: first, base_ref: 'main', reason: 'synchronize',
    due: f.gate.now() + 3600000 }, f.gate.now());
  store.update(active.id, { status: 'running', check_run_id: 321 });
  const id = 'bound-restart-terminal';
  store.receiveDelivery(id, 'pull_request', {}, f.gate.now());
  store.run('UPDATE deliveries SET pending_native_json=? WHERE id=?', JSON.stringify([{
    type: 'enqueue', pr: 1, head_sha: next, base_ref: 'main', reason: 'synchronize',
    due: f.gate.now() + 3600000, latestReviewId: active.id, activePredecessorId: active.id,
  }]), id);
  store.close();

  f.advance();
  store = new Store(path);
  const remote = [];
  let writable = false;
  const scheduler = new Scheduler({ store, github: f.github, now: f.gate.now, mergeLaneEnabled: false, concurrency: 0,
    workRoot: directory, sessionsRoot: directory, publisher: {
      terminal: async (row, conclusion, reason) => {
        remote.push([row.id, row.check_run_id, conclusion, reason, writable]);
        if (!writable) throw Object.assign(new Error('Restart terminal HTTP 503'), { github: { status: 503 } });
      },
      queued: async (row) => remote.push(['queued', row.head_sha]),
    } });
  const received = () => store.get('SELECT state,pending_native_json FROM deliveries WHERE id=?', id);
  await scheduler.recover();
  assert.equal(store.review(active.id).reason, 'restart_terminal_pending');
  assert.equal(received().state, 'received');
  assert.ok(received().pending_native_json);
  assert.equal(store.active(1), undefined);

  f.advance();
  await scheduler.resumeRestartTerminals();
  await scheduler.retryReceivedNow();
  assert.equal(received().state, 'received');
  assert.equal(store.active(1), undefined);
  assert.deepEqual(remote, [
    [active.id, 321, 'neutral', 'restart', false],
    [active.id, 321, 'neutral', 'restart', false],
  ]);

  writable = true;
  f.advance();
  await scheduler.resumeRestartTerminals();
  await scheduler.retryReceivedNow();
  assert.equal(store.review(active.id).reason, 'restart');
  assert.equal(store.active(1)?.head_sha, next);
  assert.equal(received().state, 'processed');
  assert.deepEqual(remote.slice(2), [[active.id, 321, 'neutral', 'restart', true], ['queued', next]]);
});

for (const startup of [false, true]) {
test(`presentation refusal does not block already-paid native work (startup: ${startup})`, async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-presentation-independent'));
  const store = new Store(':memory:');
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  const target = sha('e');
  const path = `${root}/check-runs/${result(f, target).id}`;
  const app = exhaustedPresentationApp(f, store);
  const request = f.github.request;
  f.github.request = (method, endpoint, body) => method === 'PATCH' && endpoint === path && githubPriority() === 'presentation'
    ? app.request(method, endpoint, body) : request(method, endpoint, body);
  f.queue.length = 0;
  f.pulls[0].labels = [{ name: 'hold' }];
  const id = 'blocked-presentation';
  store.receiveDelivery(id, 'pull_request', {}, f.gate.now());
  gate.recordRevocations(id, [target], 1, 2);

  const paidId = 'paid-bound-suffix';
  const paid = sha('7');
  store.receiveDelivery(paidId, 'pull_request', {}, f.gate.now());
  gate.recordRevocations(paidId, [paid], 4, 0);
  store.run('UPDATE deliveries SET pending_native_json=? WHERE id=?', JSON.stringify([{
    type: 'enqueue', pr: 4, head_sha: sha('8'), base_ref: 'main', reason: 'synchronize',
    due: f.gate.now() + 3600000, latestReviewId: null, activePredecessorId: null,
  }]), paidId);
  await gate.drainRevocations(paidId);
  assert.equal(store.hasPendingRevocations(paidId), false);

  const queued = [];
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false,
    workRoot: directory, sessionsRoot: directory, publisher: { queued: async (row) => queued.push(row.head_sha) } });
  const paginate = f.github.paginate;
  f.github.paginate = (url, key) => url.startsWith(`${root}/pulls?`) ? [] : paginate(url, key);
  f.advance();
  if (startup) await scheduler.recover();
  else {
    await scheduler.tick();
    assert.equal(result(f, sha('a')).conclusion, 'failure');
  }
  assert.equal(result(f, target).conclusion, 'success');
  assert.equal(store.hasPendingRevocations(id), true);
  assert.deepEqual(queued, [sha('8')]);
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', paidId).state, 'processed');
});
}

test('a later live hold revokes a same-pass verified success after journal replay', async (t) => {
  const f = queuedFixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  const head = sha('a');
  const peer = pr(4, head);
  f.pulls.push(peer);
  f.reviews.set(peer.number, approved(head));
  f.queue.length = 0;
  const id = 'shared-head-recovery';
  store.receiveDelivery(id, 'pull_request', {}, f.gate.now());
  gate.recordRevocations(id, [head], 1, 0);
  const checkPath = `${root}/check-runs/${result(f, head).id}`;
  const outcomes = [];
  const request = f.github.request;
  f.github.request = (method, endpoint, body) => {
    const response = request(method, endpoint, body);
    if (method === 'PATCH' && endpoint === checkPath) {
      outcomes.push(body.conclusion);
      if (body.conclusion === 'success') peer.labels = [{ name: 'hold' }];
    }
    return response;
  };
  const paginate = f.github.paginate;
  f.github.paginate = (path, key) => path.startsWith(`${root}/pulls?`) ? [] : paginate(path, key);
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false });
  f.advance();
  scheduler.lastPruneAt = f.gate.now();
  await scheduler.tick();
  assert.deepEqual(outcomes, ['failure', 'success', 'failure']);
  assert.equal(result(f, head).conclusion, 'failure');
});

test('deferred shared-only receipt confirmation keeps intake pending after the live drift write', async (t) => {
  const pull = pr(1);
  const peer = pr(4);
  const group = sha('e');
  const next = sha('8');
  const queue = [{ position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: group },
    pullRequest: { number: peer.number, headRefOid: peer.head.sha } }];
  const refs = [{ ref: 'refs/heads/gh-readonly-queue/main/pr-4-shared', object: { sha: group } }];
  const f = fixture({ pulls: [pull, peer], queue, refs });
  const store = new Store(':memory:');
  t.after(() => store.close());
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  assert.equal(result(f, group)?.conclusion, 'success');
  queue.length = 0;

  let lists = 0;
  let deferrals = 0;
  const request = f.github.request;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint.startsWith(`${root}/pulls?`) && endpoint.endsWith('page=1') && ++lists === 2) {
      pull.head.sha = next;
      f.reviews.set(peer.number, []);
    }
    if (method === 'GET' && endpoint === `${root}/pulls/${peer.number}` && githubPriority() === 'presentation') {
      deferrals++;
      throw Object.assign(new Error('Shared-only receipt confirmation deferred'), { code: 'github_budget_deferred' });
    }
    return request(method, endpoint, body);
  };
  const id = 'deferred-shared-only-confirmation';
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false });
  store.receiveDelivery(id, 'pull_request_review', {
    action: 'dismissed', repository: { full_name: repository }, pull_request: pull,
  }, f.gate.now());
  const outcome = await scheduler.processDelivery(id).catch((error) => error);
  assert.equal(deferrals, 1, 'reached the later shared-only peer confirmation');
  assert.equal(result(f, next)?.conclusion, 'failure', 'preserve the live drift write');
  assert.equal(result(f, group)?.conclusion, 'success', 'no confirmed denial for the omitted group');
  const delivery = store.get('SELECT state,pending_native_json FROM deliveries WHERE id=?', id);
  assert.equal(delivery.state, 'received');
  assert.match(outcome?.message ?? '', /Shared-only receipt confirmation deferred/u);
  assert.equal(delivery.pending_native_json, null);
  const priorWrites = () => f.writes.filter(({ head_sha }) => head_sha === next || head_sha === group).length;
  const liveWrites = priorWrites();
  await gate.drainRevocations(id, { recoveryOnly: true });
  assert.equal(priorWrites(), liveWrites, 'neither the live-only head nor the unconfirmed group replays');

  f.github.request = request;
  pull.head.sha = sha('9');
  f.reviews.set(pull.number, approved(pull.head.sha));
  f.advance();
  await scheduler.retryReceivedNow();
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'processed');
  assert.equal(result(f, pull.head.sha)?.conclusion, 'success', 'retry ran live intake at the current head');
  assert.equal(priorWrites(), liveWrites, 'retry did not replay the older head or unconfirmed group');
});

for (const confirmation of ['primary', 'peer']) {
for (const exhausted of [false, true]) {
test(`deferred ${confirmation} confirmation preserves live denial without binding unfinished drift (exhausted: ${exhausted})`, async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-provisional-exhaustion-'));
  const store = new Store(':memory:');
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  const pull = f.pulls[0];
  const peer = pr(4);
  const next = sha('8');
  f.pulls.push(peer, pr(5, next));
  f.reviews.set(peer.number, approved());
  f.reviews.set(5, approved(next));
  await gate.reconcile();
  assert.equal(result(f, next).conclusion, 'success');
  const reviewee = confirmation === 'primary' ? pull.number : peer.number;
  f.reviews.set(reviewee, []);
  f.queue.length = 0;
  const request = f.github.request;
  const graphql = f.github.graphql;
  if (confirmation === 'primary') {
    // Primary review denial short-circuits the LIST; the queue supplies B.
    f.github.graphql = (...args) => {
      pull.head.sha = next;
      f.queue[0] = { position: 1, state: 'QUEUED', headCommit: null,
        pullRequest: { number: pull.number, headRefOid: next } };
      return graphql(...args);
    };
  }
  let deferrals = 0;
  f.github.request = (method, endpoint, body) => {
    if (confirmation === 'peer' && method === 'GET' && endpoint.startsWith(`${root}/pulls?`)) pull.head.sha = next;
    if (method === 'GET' && endpoint === `${root}/pulls/${reviewee}` && githubPriority() === 'presentation') {
      deferrals++;
      throw Object.assign(new Error('Receipt confirmation deferred'), { code: 'github_budget_deferred' });
    }
    return request(method, endpoint, body);
  };
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false,
    workRoot: directory, sessionsRoot: directory });
  const id = `deferred-${confirmation}-confirmation`;
  store.receiveDelivery(id, 'pull_request_review', {
    action: 'dismissed', repository: { full_name: repository }, pull_request: pull,
  }, f.gate.now());
  if (exhausted) store.run('UPDATE deliveries SET attempts=2 WHERE id=?', id);
  await assert.rejects(scheduler.processDelivery(id), /Receipt confirmation deferred/u);
  assert.equal(deferrals, 1);
  assert.equal(result(f, next)?.conclusion, 'failure', 'presentation refusal does not suppress the legacy live denial');
  assert.equal(store.get('SELECT pending_native_json FROM deliveries WHERE id=?', id).pending_native_json, null);
  f.github.request = request;
  f.github.graphql = graphql;
  f.queue.length = 0;
  pull.head.sha = sha('9');
  f.reviews.set(pull.number, approved(pull.head.sha));
  const liveWrites = f.writes.filter(({ head_sha }) => head_sha === next).length;
  f.advance();
  await scheduler.retryReceivedNow();
  assert.equal(f.writes.filter(({ head_sha }) => head_sha === next).length, liveWrites, 'no replay for the live-only SHA');
  if (exhausted) {
    await scheduler.recover({ waitForPublications: false });
    await scheduler.operations;
    assert.equal(store.hasPendingRevocations(id), false);
    await assert.rejects(scheduler.processDelivery(id), /Delivery retries exhausted/u);
    store.run('UPDATE deliveries SET received_at=? WHERE id=?', f.gate.now() - 8 * 86400000, id);
    await scheduler.prune();
    assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id), undefined);
  } else {
    assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'processed');
  }
});
}
}

for (const startup of [false, true]) {
test(`an unrelated historical 422 does not strand a newly paid native suffix (startup: ${startup})`, async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-paid-suffix-'));
  const store = new Store(':memory:');
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  f.queue.length = 0;
  const pull = f.pulls[0];
  const eventPull = structuredClone(pull);
  eventPull.head.repo = { full_name: repository };
  const predecessor = store.enqueue({ pr: pull.number, head_sha: sha('6'), base_ref: 'main', reason: 'synchronize',
    due: f.gate.now() + 3600000 }, f.gate.now());
  const unrelated = store.enqueue({ pr: 3, head_sha: sha('f'), base_ref: 'main', reason: 'synchronize', due: 0 }, f.gate.now());
  const later = store.enqueue({ pr: 4, head_sha: sha('a'), base_ref: 'main', reason: 'synchronize', due: 0 }, f.gate.now());
  const paginate = f.github.paginate;
  f.github.paginate = (endpoint) => endpoint === `${root}/pulls?state=open` ? f.pulls : paginate(endpoint);
  const queued = [];
  let rejectLater = true, rejectUnrelated = true;
  const app = exhaustedPresentationApp(f, store);
  const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false, concurrency: 0,
    workRoot: directory, sessionsRoot: directory, publisher: {
      queued: async (row) => queued.push(row.id),
      terminal: async (row) => {
        if ((row.id === unrelated.id && rejectUnrelated) || (row.id === later.id && rejectLater)) {
          throw app.failure('PATCH', `${root}/check-runs/${row.check_run_id}`, new Response('', { status: 422 }), '', 'fixture-token');
        }
      },
    } });
  store.update(unrelated.id, { check_run_id: 321 });
  store.update(later.id, { check_run_id: 322 });
  await assert.rejects(scheduler.cancel(3, 'retargeted'), /check-runs\/321 HTTP 422/u);
  await assert.rejects(scheduler.cancel(4, 'retargeted'), /check-runs\/322 HTTP 422/u);
  rejectLater = false;

  const group = sha('e');
  const groupCheck = `${root}/check-runs/${result(f, group).id}`;
  const request = f.github.request;
  const presentation = exhaustedPresentationApp(f, store);
  let liveReads = 0;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/${pull.number}` && ++liveReads === 2) pull.head.sha = sha('9');
    if (method === 'PATCH' && endpoint === groupCheck && body.conclusion === 'failure') {
      return presentation.request(method, endpoint, body);
    }
    return request(method, endpoint, body);
  };
  const id = 'paid-beside-historical-422';
  store.receiveDelivery(id, 'pull_request', { action: 'synchronize',
    repository: { full_name: repository }, pull_request: eventPull }, f.gate.now());
  await assert.rejects(scheduler.processDelivery(id), /revocations pending/u);
  assert.equal(store.active(pull.number)?.id, predecessor.id);
  assert.equal(result(f, group).conclusion, 'success');

  f.github.request = request;
  f.advance();
  await (startup ? scheduler.recover({ waitForPublications: false }) : scheduler.tick());
  await scheduler.operations;
  assert.equal(result(f, group).conclusion, 'failure', 'the exact denial was paid');
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'received',
    'the journal walk does not replay intake from the same pass');
  f.advance();
  await scheduler.tick();
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'processed');
  assert.equal(store.review(predecessor.id).status, 'cancelled');
  assert.deepEqual(queued, [store.active(pull.number).id], 'only the bound replacement was queued');
  assert.equal(store.review(later.id).result_json, null, 'maintenance continued to the next terminal row');
  assert.equal(JSON.parse(store.review(unrelated.id).result_json).cancellation_terminal_pending.rejected_status, 422);
  const server = createWebhookServer({ store, scheduler, secret: 'fixture-secret', now: f.gate.now,
    revision: sha('1'), fetchImpl: async () => ({ ok: true }) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve())));
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.equal((await fetch(`${base}/ready`)).status, 200);
  const failed = await fetch(`${base}/health`);
  assert.equal(failed.status, 503);
  assert.deepEqual((await failed.json()).cancellationTerminalRejections, [{ review: unrelated.id, pr: 3, checkRunId: 321 }]);

  rejectUnrelated = false;
  f.advance();
  await scheduler.tick();
  const healthy = await fetch(`${base}/health`);
  assert.equal(healthy.status, 200);
  assert.deepEqual((await healthy.json()).cancellationTerminalRejections, []);
});
}

for (const action of ['edited', 'synchronize']) {
for (const external of [false, true]) {
test(`journal recovery holds terminal and native suffix (${action}, external cancellation: ${external})`, async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-cancel-plan-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const queued = [];
  const terminal = [];
  let terminalStatus = 422, boundTerminalStatus = 200;
  const start = () => {
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    const scheduler = new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false,
      workRoot: directory, sessionsRoot: directory,
      publisher: { queued: async (row) => queued.push(row.id), terminal: async (row) => {
        terminal.push(row.id);
        const status = row.pr === 3 ? terminalStatus : boundTerminalStatus;
        if (status !== 200) throw Object.assign(new Error(`Native terminal HTTP ${status}`), { github: { status } });
      } } });
    scheduler.runner = async () => new Response(null, { status: 204 });
    return { gate, scheduler };
  };
  let { gate, scheduler } = start();
  await gate.reconcile();
  f.queue.length = 0;
  const pull = f.pulls[0];
  const edited = structuredClone(pull);
  edited.head.repo = { full_name: repository };
  const existing = store.enqueue({ pr: 1, head_sha: sha('6'), base_ref: 'main', reason: 'synchronize', due: f.gate.now() + 3600000 }, f.gate.now());
  const unrelated = store.enqueue({ pr: 3, head_sha: sha('f'), base_ref: 'main', reason: 'synchronize', due: 0 }, f.gate.now());
  await assert.rejects(scheduler.cancel(3, 'retargeted'), /HTTP 422/u);
  const target = sha('e');
  const groupId = result(f, target).id;
  const request = f.github.request;
  let liveReads = 0, denyAttempts = 0, denyWritable = false;
  const app = exhaustedPresentationApp(f, store);
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === 2) pull.head.sha = sha('9');
    if (method === 'PATCH' && endpoint.endsWith(`/${groupId}`) && body?.conclusion === 'failure') {
      denyAttempts++;
      if (!denyWritable) return app.request(method, endpoint, body);
    }
    return request(method, endpoint, body);
  };
  const id = 'retarget-held-by-denial';
  store.receiveDelivery(id, 'pull_request', { action, changes: { base: {} },
    repository: { full_name: repository }, pull_request: edited }, f.gate.now());
  await assert.rejects(scheduler.processDelivery(id), /revocations pending/u);
  assert.equal(store.active(1)?.id, existing.id);
  assert.equal(result(f, target).conclusion, 'success');

  if (external) {
    boundTerminalStatus = 503;
    await scheduler.cancel(1, 'stale_head');
    assert.equal(store.review(existing.id).status, 'cancelled');
  }
  terminalStatus = 503;
  await scheduler.tick();
  assert.equal(denyAttempts, 2, 'one App attempt per maintenance pass despite the unrelated native failure');
  assert.deepEqual(terminal, [unrelated.id, ...(external ? [existing.id] : []), unrelated.id]);
  assert.equal(store.active(1)?.id, external ? undefined : existing.id);
  assert.deepEqual(queued, []);
  const server = createWebhookServer({ store, scheduler, secret: 'fixture-secret', now: f.gate.now,
    fetchImpl: async () => ({ ok: true }) });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    assert.equal((await fetch(`http://127.0.0.1:${server.address().port}/health`)).status, 503);
  } finally { await new Promise((resolve) => server.close(resolve)); }

  store.close();
  store = new Store(path);
  ({ scheduler } = start());
  denyWritable = true;
  await scheduler.recover({ waitForPublications: false });
  await scheduler.operations;
  assert.equal(denyAttempts, 3);
  assert.equal(result(f, target).conclusion, 'failure');
  assert.equal(store.active(1)?.id, external ? undefined : existing.id, 'startup pays the denial without dispatching the held suffix');
  assert.deepEqual(terminal, [unrelated.id, ...(external ? [existing.id] : []), unrelated.id],
    'startup did not retry checks inside their saved backoff');

  const aged = f.gate.now() - 8 * 86400000;
  store.run('UPDATE deliveries SET received_at=?,updated_at=? WHERE id=?', aged, aged, id);
  store.receiveDelivery('old-unbound', 'pull_request', {}, aged);
  await scheduler.prune();
  assert.equal(store.get('SELECT id FROM deliveries WHERE id=?', 'old-unbound'), undefined, 'prune ran');
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'received');

  terminalStatus = 200;
  if (external) {
    await assert.rejects(scheduler.processDelivery(id), /Bound cancellation terminal publication pending/u);
    assert.deepEqual(queued, []);
    f.advance();
  }
  boundTerminalStatus = 422;
  for (let redelivery = 0; redelivery < 2; redelivery++) {
    await assert.rejects(scheduler.processDelivery(id), /Native terminal HTTP 422/u);
    assert.equal(store.review(existing.id).status, 'cancelled');
    assert.equal(store.active(1), undefined);
    assert.deepEqual(queued, []);
  }
  assert.deepEqual(terminal.slice(-2), [existing.id, existing.id], 'only the bound marker was reattempted');
  boundTerminalStatus = 200;
  store.run(`CREATE TRIGGER reject_native_enqueue BEFORE INSERT ON reviews
    WHEN NEW.pr=1 BEGIN SELECT RAISE(ABORT,'native enqueue temporarily unavailable'); END`);
  for (let attempt = 0; attempt < 4; attempt++) {
    f.advance();
    await scheduler.retryReceivedNow();
  }
  assert.equal(store.review(existing.id).status, 'cancelled');
  assert.equal(store.active(1), undefined);
  assert.deepEqual(queued, []);
  const held = store.get('SELECT attempts,pending_native_json FROM deliveries WHERE id=?', id);
  assert.ok(held.attempts > 3);
  assert.deepEqual(JSON.parse(held.pending_native_json).map(({ type }) => type), ['enqueue']);
  const healthEvents = [];
  const healthServer = createWebhookServer({ store, scheduler, secret: 'fixture-secret', now: f.gate.now,
    fetchImpl: async () => ({ ok: true }), log: (event) => healthEvents.push(event) });
  await new Promise((resolve) => healthServer.listen(0, '127.0.0.1', resolve));
  try {
    const response = await fetch(`http://127.0.0.1:${healthServer.address().port}/health`);
    assert.equal(response.status, 503);
    await response.body.cancel();
    assert.ok(healthEvents.find(({ event }) => event === 'health_state').failures.includes('delivery_native_suffix_pending'));
  } finally { await new Promise((resolve) => healthServer.close(resolve)); }
  store.run('DROP TRIGGER reject_native_enqueue');
  f.advance();
  await scheduler.retryReceivedNow();
  assert.equal(store.review(existing.id).status, 'cancelled');
  assert.notEqual(store.active(1)?.id, existing.id);
  assert.equal(queued.length, 1);
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'processed');
});
}
}

for (const restart of [false, true]) {
test(`unfinished drift cannot dispatch after a failed replacement (restart: ${restart})`, async (t) => {
  const f = queuedFixture();
  const directory = await mkdtemp(join(tmpdir(), 'approval-provisional-replacement-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const start = () => {
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    return new Scheduler({ store, github: f.github, approvalGate: gate, now: f.gate.now, mergeLaneEnabled: false,
      workRoot: directory, sessionsRoot: directory });
  };
  let scheduler = start();
  const gate = scheduler.approvalGate;
  await gate.reconcile();
  const first = sha('8');
  const last = sha('9');
  const peer = pr(4, first);
  f.pulls.push(peer);
  f.reviews.set(4, approved(first));
  await gate.delivery('pull_request_review', {
    action: 'submitted', repository: { full_name: repository }, pull_request: peer,
  });
  const [pull] = f.pulls;
  const original = pull.head.sha;
  const event = 'pull_request_review';
  const id = 'failed-drift-replacement';
  store.receiveDelivery(id, event, { action: 'dismissed', repository: { full_name: repository }, pull_request: pull }, f.gate.now());
  gate.recordRevocations(id, [sha('e')], pull.number, 2);
  store.run('UPDATE deliveries SET attempts=1 WHERE id=?', id);
  store.run(`CREATE TRIGGER reject_drift_replacement BEFORE UPDATE OF head_sha ON approval_gate_revocations
    WHEN OLD.drift_attempt>0 AND NEW.head_sha='${last}' BEGIN SELECT RAISE(ABORT,'journal replacement refused'); END`);
  const request = f.github.request;
  let liveReads = 0;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === 2) pull.head.sha = first;
    return request(method, endpoint, body);
  };
  f.queue.splice(0, f.queue.length, {
    position: 1, state: 'QUEUED', headCommit: null, pullRequest: { number: 1, headRefOid: last },
  });
  await assert.rejects(scheduler.processDelivery(id), /journal replacement refused/u);
  assert.equal(result(f, first)?.conclusion, 'success');
  assert.equal(result(f, last), undefined);
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'received');
  assert.equal(store.hasPendingRevocations(id), true);
  // A checkpoint after the error cannot distinguish this candidate from one
  // saved before a process died while still selecting. Neither can pay B.
  pull.head.sha = original;
  f.github.request = request;
  f.queue.length = 0;
  if (restart) {
    store.close();
    store = new Store(path);
    scheduler = start();
    await scheduler.recover({ waitForPublications: false });
    await scheduler.operations;
  } else {
    await scheduler.tick();
  }
  assert.equal(result(f, first)?.conclusion, 'success');
  assert.equal(result(f, last), undefined);
  assert.equal(result(f, original).conclusion, 'failure');
  assert.equal(result(f, sha('e')).conclusion, 'failure');
  f.advance();
  await scheduler.retryReceivedNow();
  assert.equal(result(f, first)?.conclusion, 'success');
  assert.equal(result(f, last), undefined);
  assert.equal(store.hasPendingRevocations(id), false);
  assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', id).state, 'processed');
});
}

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

test('an empty queue preserves known synthetic receipts through a restart without reading refs', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'approval-empty-queue-'));
  const path = join(directory, 'state.sqlite');
  let store = new Store(path);
  t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
  const f = queuedFixture();
  let gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  await gate.reconcile();
  assert.equal(result(f, sha('e')).conclusion, 'success');

  f.queue.length = 0;
  let refReads = 0;
  const request = f.github.request;
  f.github.request = async (method, endpoint, body) => {
    if (method === 'GET' && endpoint.includes('/git/')) refReads++;
    return request(method, endpoint, body);
  };
  f.advance();
  await gate.reconcile();
  assert.equal(refReads, 0);
  assert.equal(result(f, sha('e')).conclusion, 'success');

  store.close();
  store = new Store(path);
  gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
  f.github.graphql = async () => { throw new Error('Queue discovery unavailable'); };
  await assert.rejects(gate.reconcile());
  assert.equal(result(f, sha('e')).conclusion, 'failure');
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

for (const denial of ['dismissal', 'hold', 'draft', 'Gate', 'dismissal after head drift']) {
  test(`nonmember ${denial} affects only omitted groups with a member at the denied head`, async () => {
    const f = queuedFixture();
    const head = sha('b');
    const peer = pr(4, head);
    f.pulls.push(peer);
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
      }
      if (drift && method === 'GET' && endpoint.startsWith(`${root}/pulls/4/reviews?`)) {
        peer.head = { sha: sha('9') };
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
    assert.equal(result(f, sha('e')).conclusion, drift ? 'success' : 'failure');
    assert.equal(queueReads, 1, 'no extra queue discovery');
    assert.equal(receiptReads, reviewDenied ? 1 : 0);
    assert.ok(f.writes.slice(before).every((write) => write.conclusion === 'failure'));
  });
}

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

for (const interruption of ['journal abort', 'one presentation request on retry']) {
  test(`held head and omitted groups recover together after ${interruption}`, async (t) => {
    const f = queuedFixture();
    const store = new Store(':memory:');
    t.after(() => store.close());
    const gate = new ApprovalGate({ github: f.github, store, now: f.gate.now });
    const peer = pr(4);
    f.pulls.push(peer);
    f.reviews.set(4, approved());
    await gate.reconcile();
    const listed = sha('9');
    const ref = 'refs/heads/gh-readonly-queue/main/pr-4-fixture';
    f.queue.splice(0, f.queue.length, {
      position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: listed },
      pullRequest: { number: 4, headRefOid: sha('a') },
    });
    f.refs.push({ ref, object: { sha: listed } });
    await gate.delivery('merge_group', { ...f.payload, merge_group: {
      ...f.payload.merge_group, head_sha: listed, base_sha: sha('c'), head_ref: ref,
    } });
    f.queue.length = 0;
    peer.labels = [{ name: 'hold' }];
    const payload = { action: 'labeled', holdApplied: true,
      repository: { full_name: repository }, pull_request: peer };
    const id = 'hold-omitted-groups';
    store.receiveDelivery(id, 'pull_request', payload, f.gate.now());
    const request = f.github.request;
    let groupWrites = 0;
    let attemptedDenials = 0;
    const listedId = result(f, listed).id;
    const groupIds = [listedId, result(f, sha('d')).id, result(f, sha('e')).id];
    f.github.request = (method, endpoint, body) => {
      if (interruption === 'journal abort' && body?.conclusion === 'failure') {
        attemptedDenials++;
        throw new Error('Failure writes unavailable');
      }
      if (method === 'PATCH' && groupIds.some((check) => endpoint.endsWith(`/${check}`)) && groupWrites-- <= 0) {
        throw Object.assign(new Error('Presentation budget exhausted'), { code: 'github_budget_deferred' });
      }
      return request(method, endpoint, body);
    };

    if (interruption === 'journal abort') {
      store.run(`CREATE TRIGGER fail_hold_journal BEFORE INSERT ON approval_gate_revocations
        WHEN NEW.head_sha='${listed}' BEGIN SELECT RAISE(ABORT, 'hold journal interrupted'); END`);
      await assert.rejects(gate.delivery('pull_request', payload, id), /hold journal interrupted/u);
      assert.equal(store.hasPendingRevocations(id), false, 'there must be no partial committed deny set');
      assert.equal(attemptedDenials, 0, 'no denial may use a journal that failed to commit');
    } else {
      await assert.rejects(gate.delivery('pull_request', payload, id), /authority could not be fully revoked/u);
      groupWrites = 1;
      await assert.rejects(gate.drainRevocations(id), { code: 'github_budget_deferred' });
      assert.equal(result(f, listed).conclusion, 'failure', 'the directly listed group gets the last write');
      assert.equal(result(f, sha('d')).conclusion, 'success');
    }
  });
}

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

test('a deferred historical group write preserves headroom for the next visible group', async (t) => {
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
  f.github.request = (method, endpoint, body) => method === 'PATCH'
    ? app.request(method, endpoint, body)
    : get(method, endpoint, body);
  f.github.graphql = meter(f.github.graphql);
  f.github.paginate = meter(f.github.paginate);
  f.reviews.set(1, [{ ...approved()[0], state: 'DISMISSED' }]);
  f.reviews.set(2, [{ ...approved(sha('b'))[0], state: 'DISMISSED' }]);
  await f.delivery('pull_request_review', 'dismissed');
  assert.equal(result(f, sha('d')).conclusion, 'success');
  assert.equal(result(f, currentHead).conclusion, 'success');
  assert.ok(f.logs.some(({ event, pr }) => event === 'app_approval_receipt_revocation_deferred' && pr === 1));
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

test('per-head reconciliation reports the missing ref without failing another group', async () => {
  const f = queuedFixture();
  f.refs.pop();
  await f.gate.reconcile();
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
  f.github.request = async (method, path, body) => {
    const response = await request(method, path, body);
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
  f.github.request = async (method, path, body) => {
    const response = await request(method, path, body);
    if (method === 'PATCH' && response.head_sha === sha('d')) throw new Error('Response lost');
    return response;
  };
  f.advance();
  await assert.rejects(f.gate.reconcile());
  assert.equal(result(f, sha('e')).conclusion, 'failure');
  assert.equal(result(f, sha('f')).conclusion, 'success');
});
