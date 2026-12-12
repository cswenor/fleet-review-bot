import test from 'node:test';
import assert from 'node:assert/strict';
import { ApprovalGate, APPROVAL_GATE } from './approval-gate.mjs';
import { REPOSITORY, REVIEW_BOT } from './identity.mjs';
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
const repository = REPOSITORY;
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
  ['converted_to_draft', 'changed'],
  ['edited', 'changed'],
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
    const nativeVeto = trigger === 'converted_to_draft' || trigger === 'edited';
    if (trigger === 'hold') pull.labels = [label];
    else if (trigger === 'converted_to_draft') pull.draft = true;
    else if (trigger === 'edited') pull.body = '- [ ] Gate: owner sign-off';
    else f.reviews.set(pull.number, [{ ...approved()[0], state: 'DISMISSED' }]);
    const event = trigger === 'dismissal' ? 'pull_request_review' : 'pull_request';
    const payload = {
      action: trigger === 'hold' ? 'labeled' : trigger === 'dismissal' ? 'dismissed' : trigger,
      label, repository: { full_name: repository }, pull_request: pull,
    };
    const reads = [];
    const priorities = [];
    if (nativeVeto) {
      // Both refs still exist, but only the first group appears in the queue.
      const request = f.github.request;
      const graphql = f.github.graphql;
      f.github.request = (method, endpoint, body) => {
        if (method === 'GET') reads.push(endpoint);
        else priorities.push(githubPriority() ?? 'default');
        return request(method, endpoint, body);
      };
      f.github.graphql = (...args) => { reads.push('queue'); return graphql(...args); };
    }
    if (event === 'pull_request') {
      const publisher = new Publisher({ github: f.github, store });
      const scheduler = new Scheduler({ store, github: f.github, publisher, approvalGate: gate,
        mode: 'advisory', mergeLaneEnabled: false });
      const secret = 'synthetic-webhook-secret';
      const server = createWebhookServer({ store, scheduler, secret, appId: f.github.appId });
      await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
      try {
        const body = JSON.stringify(payload);
        const headers = { 'x-github-event': event, 'x-github-delivery': 'veto-fixture',
          'x-hub-signature-256': `sha256=${createHmac('sha256', secret).update(body).digest('hex')}` };
        const url = `http://127.0.0.1:${server.address().port}/github`;
        assert.equal((await fetch(url, { method: 'POST', headers, body })).status, 202);
        await scheduler.operations;
        assert.equal(store.get('SELECT state FROM deliveries WHERE id=?', 'veto-fixture').state, 'processed');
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
    if (nativeVeto) {
      assert.deepEqual(f.writes.slice(before).map(({ head_sha, conclusion }) => [head_sha, conclusion]),
        [pull.head.sha, ...groups].map((head) => [head, 'failure']));
      assert.deepEqual(reads, [`${root}/pulls/${pull.number}`, `/users/${encodeURIComponent(bot.login)}`,
        `${root}/pulls/${pull.number}`, `${root}/pulls/${pull.number}/reviews?per_page=100&page=1`, 'queue']);
      assert.deepEqual(priorities, ['default', 'default', 'presentation']);
    }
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
    } else if (denial === 'draft' || denial === 'Gate') {
      await f.delivery('pull_request', denial === 'draft' ? 'converted_to_draft' : 'edited', peer);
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

for (const action of ['converted_to_draft', 'edited']) {
  for (const moveOnRead of [1, 2]) {
    test(`${action} revokes omitted groups when the PR moves on live read ${moveOnRead}`, async () => {
      const f = queuedFixture();
      await f.gate.reconcile();
      f.queue.length = 0;
      const [pull, , peer] = f.pulls;
      const next = peer.head.sha;
      const eventPull = structuredClone(pull);
      if (action === 'converted_to_draft') pull.draft = true;
      else pull.body = '- [ ] Gate: owner sign-off';
      const request = f.github.request;
      let liveReads = 0;
      f.github.request = (method, endpoint, body) => {
        if (method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === moveOnRead) {
          pull.head = { sha: next };
        }
        return request(method, endpoint, body);
      };
      f.reviews.set(1, approved(next));

      await f.delivery('pull_request', action, eventPull);
      for (const head of [next, sha('d'), sha('e')]) {
        assert.equal(result(f, head).conclusion, 'failure', head);
      }
    });
  }
}

for (const action of ['converted_to_draft', 'edited']) {
  for (const queueView of ['visible', 'omitted', 'unavailable', 'veto cleared', 'veto switched and omitted']) {
    test(`${action} follows validated vetoes to the new SHA with queue ${queueView}`, async () => {
      const f = queuedFixture();
      await f.gate.reconcile();
      const [unrelated, member, pull] = f.pulls;
      const next = member.head.sha;
      const prior = pull.head.sha;
      const setVeto = (active) => {
        if (action === 'converted_to_draft') pull.draft = active;
        else pull.body = active ? '- [ ] Gate: owner sign-off' : '- [x] Gate: owner sign-off';
      };
      setVeto(true);
      const omitted = queueView === 'omitted' || queueView === 'veto switched and omitted';
      if (omitted) f.queue.length = 1;
      if (queueView === 'unavailable') f.github.graphql = async () => { throw new Error('Queue unavailable'); };
      const affected = result(f, sha('e'));
      assert.equal(affected.conclusion, 'success');
      const request = f.github.request;
      let liveReads = 0;
      const groupWritePriorities = [];
      f.github.request = (method, endpoint, body) => {
        if (method === 'GET' && endpoint === `${root}/pulls/${pull.number}` && ++liveReads === 2) {
          pull.head = { sha: next };
          if (queueView === 'veto cleared' || queueView === 'veto switched and omitted') setVeto(false);
          if (queueView === 'veto switched and omitted') {
            if (action === 'edited') pull.draft = true;
            else pull.body = '- [ ] Gate: owner sign-off';
          }
        }
        if (method === 'PATCH' && endpoint === `${root}/check-runs/${affected.id}`) {
          groupWritePriorities.push(githubPriority() ?? 'default');
        }
        return request(method, endpoint, body);
      };

      const delivery = f.delivery('pull_request', action, pull);
      if (queueView === 'unavailable') await assert.rejects(delivery, /revocation incomplete/u);
      else await delivery;
      for (const head of [prior, next]) assert.equal(result(f, head).conclusion, 'failure', head);
      assert.equal(result(f, unrelated.head.sha).conclusion, 'success');
      assert.equal(result(f, sha('d')).conclusion, 'success');
      assert.equal(result(f, sha('e')).conclusion, queueView === 'veto cleared' ? 'success' : 'failure');
      assert.deepEqual(groupWritePriorities, queueView === 'veto cleared' ? []
        : [omitted ? 'presentation' : 'default']);
    });
  }
}

for (const limited of [true, false]) {
  test(`new SHA targets cannot displace baseline failures with ${limited ? 'limited' : 'ample'} budget`, async () => {
    const f = queuedFixture();
    const [peer, pull] = f.pulls;
    await f.delivery('pull_request_review', 'submitted', peer);
    await f.delivery('pull_request_review', 'submitted', pull);
    await f.gate.delivery('merge_group', f.payload);
    const earlier = sha('d');
    const later = sha('e');
    assert.equal(result(f, earlier), undefined, 'the earlier queue group needs a cold check lookup');
    assert.equal(result(f, later).conclusion, 'success');

    pull.body = '- [ ] Gate: owner sign-off';
    const before = f.writes.length;
    let liveReads = 0;
    let remaining = limited ? 3 : Infinity; // Evaluated head, queue read, later baseline group.
    const reserve = () => {
      if (remaining-- <= 0) throw new Error('Review request budget exhausted');
    };
    const { request, graphql, paginate } = f.github;
    f.github.request = (method, endpoint, body) => {
      if (method === 'GET' && endpoint === `${root}/pulls/${pull.number}` && ++liveReads === 2) {
        pull.head = { sha: peer.head.sha };
      }
      if (method !== 'GET') reserve();
      return request(method, endpoint, body);
    };
    f.github.graphql = (...args) => { reserve(); return graphql(...args); };
    f.github.paginate = (...args) => { reserve(); return paginate(...args); };

    const delivery = f.delivery('pull_request', 'edited', pull);
    if (limited) await assert.rejects(delivery);
    else await delivery;
    assert.equal(result(f, later).conclusion, 'failure');
    assert.deepEqual(f.writes.slice(before).map(({ head_sha, conclusion }) => [head_sha, conclusion]),
      (limited ? [sha('b'), later] : [sha('b'), later, sha('a'), earlier]).map((head) => [head, 'failure']));
  });
}

test('a synthetic head veto cannot starve the existing queue-observed changed-head failure', async () => {
  const f = queuedFixture();
  const synthetic = sha('e');
  const pull = f.pulls[2];
  const next = pull.head.sha;
  await f.gate.reconcile();
  f.queue.pop();
  f.refs.pop();
  f.queue.push({ position: 2, state: 'QUEUED', headCommit: null, pullRequest: { number: pull.number, headRefOid: next } });
  assert.equal(result(f, synthetic).conclusion, 'success');
  assert.equal(result(f, next).conclusion, 'success');
  pull.head = { sha: synthetic };
  pull.body = '- [ ] Gate: owner sign-off';
  f.reviews.set(3, approved(synthetic));

  let reads = 0;
  let remaining = 1;
  const { request } = f.github;
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/3` && ++reads === 2) {
      pull.body = '- [x] Gate: owner sign-off';
    }
    if (method === 'PATCH' && remaining-- <= 0) throw new Error('Review request budget exhausted');
    return request(method, endpoint, body);
  };
  await assert.rejects(f.delivery('pull_request', 'edited', pull));
  assert.equal(result(f, next).conclusion, 'failure');
  assert.equal(result(f, synthetic).conclusion, 'success', 'the supplemental failure had no remaining budget');

  remaining = Infinity;
  reads = 0;
  pull.body = '- [ ] Gate: owner sign-off';
  await f.delivery('pull_request', 'edited', pull);
  assert.equal(result(f, synthetic).conclusion, 'failure');
});

for (const limited of [false, true]) {
  const name = limited ? 'a peer veto cannot displace a baseline drift receipt at the presentation ceiling'
    : 'native edit revokes omitted groups listing a vetoed same-head peer by number or SHA';
  test(name, async () => {
    const f = queuedFixture();
    const [eventPull, peer, unrelated] = f.pulls;
    await f.delivery('pull_request_review', 'submitted', unrelated);
    assert.equal(result(f, unrelated.head.sha).conclusion, 'success');
    f.queue.shift();
    Object.assign(f.queue[0], { position: 1, baseCommit: { oid: sha('c') } });
    await f.gate.delivery('merge_group', {
      ...f.payload, merge_group: { ...f.payload.merge_group, base_sha: sha('c') },
    });
    assert.equal(result(f, sha('e')).conclusion, 'success'); // Only the peer at its original SHA.

    Object.assign(f.queue[0], {
      position: 1, baseCommit: { oid: sha('c') }, headCommit: { oid: sha('8') },
      pullRequest: { number: eventPull.number, headRefOid: eventPull.head.sha },
    });
    const shaOnlyRef = f.refs[0].ref;
    f.refs[0].object.sha = sha('8');
    await f.gate.delivery('merge_group', {
      ...f.payload, merge_group: { ...f.payload.merge_group, head_sha: sha('8'), base_sha: sha('c'), head_ref: shaOnlyRef },
    });
    assert.equal(result(f, sha('8')).conclusion, 'success');

    f.queue.length = 0;
    peer.head = { sha: eventPull.head.sha };
    f.reviews.set(peer.number, approved(peer.head.sha));
    peer.body = '- [ ] Gate: owner sign-off';
    unrelated.body = '- [ ] Gate: owner sign-off';
    if (limited) {
      const next = unrelated.head.sha;
      f.queue.push({ position: 1, state: 'QUEUED', headCommit: null,
        pullRequest: { number: eventPull.number, headRefOid: next } });
      let presentationWrites = 1;
      const { request } = f.github;
      f.github.request = (method, endpoint, body) => {
        if (method === 'PATCH' && githubPriority() === 'presentation' && presentationWrites-- <= 0) {
          throw new Error('Presentation request budget exhausted');
        }
        return request(method, endpoint, body);
      };
      await assert.rejects(f.delivery('pull_request', 'edited', eventPull));
      assert.equal(result(f, next).conclusion, 'failure');
      assert.equal(result(f, sha('8')).conclusion, 'failure', 'the event PR receipt gets the remaining slot');
      assert.equal(result(f, sha('e')).conclusion, 'success', 'the peer receipt must wait');
    } else {
      await f.delivery('pull_request', 'edited', eventPull);
      for (const head of [eventPull.head.sha, sha('8'), sha('e')]) assert.equal(result(f, head).conclusion, 'failure', head);
      assert.equal(result(f, unrelated.head.sha).conclusion, 'success');
    }
  });
}

test('a same-head recovery does not erase the veto already observed by this delivery', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.queue.length = 0;
  const [pull] = f.pulls;
  pull.body = '- [ ] Gate: owner sign-off';
  const request = f.github.request;
  let liveReads = 0;
  let queueReads = 0;
  const graphql = f.github.graphql;
  f.github.graphql = (...args) => { queueReads++; return graphql(...args); };
  f.github.request = (method, endpoint, body) => {
    if (method === 'GET' && endpoint === `${root}/pulls/1` && ++liveReads === 2) {
      pull.body = '- [x] Gate: owner sign-off';
    }
    return request(method, endpoint, body);
  };

  await f.delivery('pull_request', 'edited');
  for (const head of [pull.head.sha, sha('d'), sha('e')]) {
    assert.equal(result(f, head).conclusion, 'failure', head);
  }
  assert.equal(queueReads, 1, 'failure reuses the already observed queue');
  await f.delivery('pull_request', 'edited');
  assert.equal(result(f, pull.head.sha).conclusion, 'success', 'the next delivery evaluates fresh evidence');
});

for (const scenario of ['supplemental', 'legacy', 'ready before retry']) {
  test(`${scenario}: revocation error preserves draft cancellation and delivery boundaries`, async (t) => {
    const f = queuedFixture();
    await f.gate.reconcile();
    f.queue.length = 0;
    const directory = await mkdtemp(join(tmpdir(), 'approval-draft-cancel-'));
    const path = join(directory, 'state.sqlite');
    let store = new Store(path);
    t.after(async () => { store.close(); await rm(directory, { recursive: true, force: true }); });
    const [pull] = f.pulls;
    const supplemental = scenario !== 'legacy';
    pull.head.repo = { full_name: repository };
    pull.draft = true;
    const review = store.enqueue({ pr: pull.number, head_sha: pull.head.sha,
      base_ref: 'main', due: 0, reason: 'synchronize' }, f.gate.now());
    const runId = '123-012345abcdef-00000001';
    store.update(review.id, { status: 'running', run_id: runId });
    const deletes = [];
    const makeScheduler = () => new Scheduler({
      store, github: f.github, publisher: { terminal: async () => {}, queued: async () => {} }, approvalGate: f.gate,
      mergeLaneEnabled: false, now: f.gate.now,
      fetchImpl: async (url, { method }) => { deletes.push([method, url]); return { status: 202, ok: true }; },
    });
    let scheduler = makeScheduler();
    const id = 'draft-cancel-fixture';
    store.receiveDelivery(id, 'pull_request', { action: 'converted_to_draft',
      repository: { full_name: repository }, pull_request: pull }, f.gate.now(), f.github.appId);

    const receipt = result(f, supplemental ? sha('e') : pull.head.sha);
    const { request } = f.github;
    f.github.request = (method, endpoint, body) => {
      if (method === 'PATCH' && endpoint === `${root}/check-runs/${receipt.id}`) {
        throw new Error('Check PATCH unavailable');
      }
      return request(method, endpoint, body);
    };
    await assert.rejects(scheduler.processDeliveryNow(id));
    const delivery = () => store.get('SELECT state,attempts FROM deliveries WHERE id=?', id);
    assert.deepEqual({ ...delivery() }, { state: 'received', attempts: 1 });
    const state = () => store.review(review.id).status;
    assert.equal(state(), supplemental ? 'cancelled' : 'running');
    const deletion = ['DELETE', `http://runner:8081/runs/${runId}`];
    assert.deepEqual(deletes, supplemental ? [deletion] : []);

    f.github.request = request;
    let replacement;
    if (scenario === 'ready before retry') {
      pull.draft = false;
      store.receiveDelivery('ready-fixture', 'pull_request', { action: 'ready_for_review',
        repository: { full_name: repository }, pull_request: pull }, f.gate.now(), f.github.appId);
      await scheduler.processDeliveryNow('ready-fixture');
      replacement = store.active(pull.number);
      store.update(replacement.id, { status: 'running', run_id: '124-abcdef012345-00000001' });
      store.close();
      store = new Store(path);
      scheduler = makeScheduler();
    }

    f.advance();
    await scheduler.retryReceivedNow();
    assert.deepEqual({ ...delivery() }, { state: 'processed', attempts: 2 });
    assert.equal(state(), 'cancelled');
    assert.deepEqual(deletes, [deletion], 'receipt retry must not cancel a runner again');
    if (replacement) assert.equal(store.review(replacement.id).status, 'running');
    else assert.equal(result(f, sha('e')).conclusion, 'failure');
  });
}

test('an edit without a validated Gate denial does not run supplemental draft receipt revocation', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.queue.length = 0;
  f.pulls[0].draft = true;
  await f.delivery('pull_request', 'edited');
  assert.equal(result(f).conclusion, 'failure');
  assert.equal(result(f, sha('e')).conclusion, 'success');
});

test('an edit with a ticked Gate does not revoke omitted groups on missing review authority alone', async () => {
  const f = queuedFixture();
  await f.gate.reconcile();
  f.queue.length = 0;
  f.pulls[0].body = '- [x] Gate: owner sign-off';
  f.reviews.set(1, []);
  await f.delivery('pull_request', 'edited');
  assert.equal(result(f).conclusion, 'failure');
  for (const head of [sha('d'), sha('e')]) assert.equal(result(f, head).conclusion, 'success');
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
