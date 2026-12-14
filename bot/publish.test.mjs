import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitize, buildCheckOutput, prContextDigest } from './evidence.mjs';
import { Publisher, rightSideLines } from './publish.mjs';
import { generateKeyPairSync } from 'node:crypto';
import { GitHubApp } from './github-app.mjs';
import { Store } from './store.mjs';
const privateKey = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' });
const head = 'a'.repeat(40);
const finding = { id: 'F1', severity: 'P2', status: 'new', file: 'src/file.mjs', line: 2,
  title: '@bors r+ @person', scenario: 'fixture-gateway-token', resolution_reason: '' };
const diff = 'diff --git a/src/file.mjs b/src/file.mjs\n--- a/src/file.mjs\n+++ b/src/file.mjs\n@@ -1,2 +1,2 @@\n keep\n-old\n+new\n';
function fixture() {
  const bodies = [];
  const github = { repo: 'example-org/example-project', request: async (method, path, body) => { bodies.push({ method, path, body }); return { id: 20 }; },
    paginate: async () => [{ id: 30, body: '<!-- codex-review finding F1 -->' }] };
  const updates = [];
  const store = { update: (id, values) => ({ id, ...values }), run: (...args) => updates.push(args),
    get: () => ({ previous: 0 }), findings: () => [], blockerDescription: () => undefined };
  const publisher = new Publisher({ github, store, secrets: ['fixture-gateway-token'], now: () => 0 });
  const review = { repo: github.repo, pr: 1, head_sha: head, base_sha: 'b'.repeat(40), policy: { source: 'main@' + head },
    priorFindingIds: [], findings: [finding], suggestions: [], result: { pass: true, reasons: [], evidence: { servedModel: 'openai-codex/gpt-6.2-sol', thinkingLevel: 'medium' } } };
  review.verdict = { decision: 'approve', model: 'jev-1.13.0', request_ids: ['fixture-verdict'] };
  return { publisher, bodies, updates, review };
}
test('the latest shared check follows both stored PR decisions even when the older run finishes last', async (t) => {
  const f = fixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  f.publisher.store = store;
  f.review.findings = [];
  const pulls = [1, 2].map(number => ({ number, head: { sha: head }, base: { ref: 'main' } }));
  const app = { id: 1001 };
  f.publisher.github.appId = app.id;
  const newer = { id: 20, app, name: 'codex-review', head_sha: head, status: 'completed', conclusion: 'success' };
  const sharedRuns = [newer];
  f.publisher.github.paginate = async path => path.includes('/pulls?') ? pulls : sharedRuns;
  f.publisher.github.request = async (method, path, body) => {
    f.bodies.push({ method, path, body });
    if (path.endsWith('/20')) Object.assign(newer, body);
  };
  const sibling = store.enqueue({ pr: 2, head_sha: head, base_ref: 'main', due: 0, reason: 'opened' }, 0);
  store.update(sibling.id, { status: 'completed', check_run_id: newer.id, conclusion: 'success',
    result_json: JSON.stringify({ sameHeadRereview: true, pr_context_sha256: prContextDigest(pulls[1]) }) });
  const publish = () => f.publisher.completed({ pr: 1, check_run_id: 10, head_sha: head }, f.review, diff);
  const ownCheck = () => f.bodies.findLast(({ path }) => path.endsWith('/10')).body.conclusion;

  f.review.verdict.decision = 'block';
  assert.equal(await publish(), 'failure');
  assert.equal(ownCheck(), 'failure');
  assert.equal(newer.conclusion, 'failure');

  store.update(sibling.id, { conclusion: 'failure' });
  f.review.verdict.decision = 'approve';
  assert.equal(await publish(), 'success', 'the PR-local result must not inherit its sibling’s blocker');
  assert.equal(ownCheck(), 'failure');
  assert.equal(newer.conclusion, 'failure');

  store.update(sibling.id, { conclusion: 'success' });
  pulls[1].body = 'Updated after the review';
  assert.equal(await publish(), 'success');
  assert.equal(newer.conclusion, 'failure', 'a success from an older PR context must not turn the check green');
  delete pulls[1].body;
  store.saveFindings(sibling, [{ ...finding, severity: 'blocking' }]);
  assert.equal(await publish(), 'success', 'the effective stored conclusion, not the historical ledger, governs the check');
  assert.equal(ownCheck(), 'success');
  assert.equal(newer.conclusion, 'success');

  store.enqueue({ pr: 2, head_sha: head, base_ref: 'main', due: 1, reason: 'comment_rereview' }, 1);
  assert.equal(await publish(), 'success');
  assert.equal(newer.conclusion, 'failure', 'an older passing verdict cannot stand in for the pending review');

  pulls.pop();
  f.review.verdict.decision = 'ambiguous';
  assert.equal(await publish(), 'neutral');
  assert.equal(ownCheck(), 'neutral');
});

test('reconciliation follows membership changes and repairs a formerly shared check after restart', async (t) => {
  const f = fixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  f.publisher.store = store;
  const pulls = [1, 2].map(number => ({ number, head: { sha: head }, base: { ref: 'main' } }));
  for (const { number } of pulls) {
    const row = store.enqueue({ pr: number, head_sha: head, base_ref: 'main', due: 0, reason: 'opened' }, 0);
    store.update(row.id, { status: 'completed', conclusion: 'success', result_json: '{}' });
  }
  const check = { id: 20, app: { id: 1001 }, name: 'codex-review', head_sha: head,
    status: 'completed', conclusion: 'success' };
  const github = { appId: check.app.id, repo: f.review.repo, paginate: async () => [check],
    request: async (_method, _path, body) => Object.assign(check, body) };
  const eligible = () => true;
  pulls.push({ number: 3, head: { sha: head }, base: { ref: 'release' } });
  await new Publisher({ github, store }).reconcileSharedChecks(pulls, eligible);
  assert.equal(check.conclusion, 'failure', 'a new unreviewed PR changes the shared check without a review run');
  await new Publisher({ github, store }).reconcileSharedChecks(pulls.slice(0, 1), eligible);
  assert.equal(check.conclusion, 'success', 'the sole remaining PR repairs the latest check even if it belongs to a closed PR');
});

test('a skipped draft or an unavailable review cannot mask a shared-head failure', async () => {
  const f = fixture();
  const app = { id: 1001 };
  f.publisher.github.appId = app.id;
  const pulls = [1, 2].map(number => ({ number, head: { sha: head }, draft: number === 1 }));
  f.publisher.github.paginate = async path => path.includes('/pulls?') ? pulls : [];
  await f.publisher.draft(1, head);
  await f.publisher.terminal({ pr: 1, check_run_id: 10, head_sha: head }, 'neutral', 'review unavailable');
  assert.deepEqual(f.bodies.map(({ body }) => body.conclusion), ['failure', 'failure']);
});

test('sanitizer breaks all mentions, redacts gateway bearer and credential forms and bounds output', () => {
  const output = sanitize('@bors r+ @person fixture-gateway-token sk-' + 'x'.repeat(25), { secrets: ['fixture-gateway-token'] });
  assert.equal(output.includes('@bors'), false); assert.equal(output.includes('@person'), false);
  assert.equal(output.includes('fixture-gateway-token'), false); assert.match(output, /\[redacted\]/u);
  assert.equal(sanitize('x'.repeat(200), { limit: 40 }).length, 40);
});
test('new advisory hunk findings are sanitized exact-head RIGHT-side COMMENT reviews on a passing check', async () => {
  const f = fixture();
  assert.equal(await f.publisher.completed({ id: 1, check_run_id: 10 }, f.review, diff), 'success');
  const post = f.bodies.find((call) => call.path.endsWith('/reviews'));
  assert.equal(post.body.commit_id, head); assert.equal(post.body.event, 'COMMENT');
  assert.equal(post.body.comments[0].side, 'RIGHT'); assert.equal(post.body.comments[0].line, 2);
  assert.match(post.body.comments[0].body, /P2:/u);
  assert.match(post.body.body, /P2\/P3 are advisory/u);
  assert.equal(JSON.stringify(post.body).includes('@bors'), false);
  assert.equal(JSON.stringify(post.body).includes('fixture-gateway-token'), false);
  assert.ok(f.updates.some((args) => args.includes(30)));
});

function churnFixture(t) {
  const f = fixture();
  const store = new Store(':memory:');
  t.after(() => store.close());
  f.publisher.store = store;
  f.review.findings = [];
  f.reads = [];
  const paginate = f.publisher.github.paginate;
  f.publisher.github.paginate = (path) => { f.reads.push(path); return paginate(path); };
  f.save = (sha, { pr = 1, pass = true, carried = false,
    status = 'completed', postedReviewId } = {}) => {
    store.run('INSERT INTO reviews (pr,head_sha,status,result_json) VALUES (?,?,?,?)',
      pr, sha, status, JSON.stringify({ result: { pass }, postedReviewId,
        ...(carried && { carried_forward_from: head }) }));
  };
  f.publish = async () => {
    const row = { check_run_id: 10, check_external_id: 'review:1:fixture', pr: 1, head_sha: head, base_ref: 'main' };
    const conclusion = await f.publisher.completed(row, f.review, diff);
    const post = f.bodies.find(call => call.method === 'POST' && call.path.endsWith('/reviews'));
    const matches = [...(post?.body.body ?? '').matchAll(/^<!-- codex-review divergence (.+) -->$/gmu)];
    assert.ok(matches.length <= 1);
    const check = f.bodies.find(call => call.method === 'PATCH' && call.path.endsWith('/10'));
    return { conclusion, marker: matches[0] ? JSON.parse(matches[0][1]) : null, check, post };
  };
  return f;
}

test('only four distinct source-reviewed PR heads trigger the round advisory', async (t) => {
  const f = churnFixture(t);
  f.review.findings = [finding];
  f.save('first');
  f.save('second');
  f.save('second');
  f.save('different-pr', { pr: 2 });
  f.save('failed', { pass: false });
  f.save('carried', { carried: true });
  f.save(head);
  const quiet = await f.publish();
  assert.equal(quiet.marker, null);
  assert.equal(quiet.conclusion, 'success');
  const quietReads = f.reads.splice(0);

  f.bodies.length = 0;
  delete f.review.postedReviewId;
  f.save('third');
  const divergent = await f.publish();
  assert.deepEqual(divergent.marker, { rounds: 4, signals: ['rounds'] });
  assert.equal(divergent.post.body.body.slice(0, divergent.post.body.body.lastIndexOf('\n')), quiet.post.body.body);
  assert.deepEqual(divergent.post.body.comments, quiet.post.body.comments);
  assert.equal(divergent.post.body.commit_id, head);
  assert.equal(divergent.post.body.event, 'COMMENT');
  assert.equal(divergent.conclusion, quiet.conclusion);
  assert.deepEqual(divergent.check.body, quiet.check.body);
  assert.deepEqual(f.bodies.map(({ method }) => method), ['POST', 'PATCH']);
  assert.deepEqual(f.reads, quietReads, 'markers must not add GitHub reads or writes');
});

test('a cancelled review with a durable COMMENT receipt still counts as a reviewed head', async (t) => {
  const f = churnFixture(t);
  f.review.findings = [finding];
  f.save('unpublished', { status: 'cancelled' });
  f.save('first', { status: 'cancelled', postedReviewId: 20 });
  f.save('second');
  f.save('third');
  const { marker } = await f.publish();
  assert.equal(marker.rounds, 4);
  assert.deepEqual(marker.signals, ['rounds']);
});

test('a qualifying marker is omitted rather than truncating findings', async (t) => {
  const f = churnFixture(t);
  f.review.findings = [{ ...finding, scenario: 'x'.repeat(66_000) }];
  const quiet = await f.publish();
  f.bodies.length = 0;
  delete f.review.postedReviewId;
  for (const sha of ['first', 'second', 'third']) f.save(sha);
  const divergent = await f.publish();
  assert.equal(divergent.marker, null);
  assert.equal(divergent.post.body.body, quiet.post.body.body);
  assert.deepEqual(divergent.check.body, quiet.check.body);
});

test('neutralizing quoted marker syntax preserves the existing findings body budget', async (t) => {
  const f = churnFixture(t);
  const quoted = '<!-- codex-review divergence';
  const neutral = '< !- codex-review divergence';
  f.review.findings = [{ ...finding, scenario: neutral.repeat(2250) }];
  const { post: expected } = await f.publish();
  f.bodies.length = 0;
  delete f.review.postedReviewId;
  f.review.findings[0].scenario = quoted.repeat(2250);
  const { post, marker } = await f.publish();
  assert.equal(marker, null);
  assert.equal(post.body.body, expected.body.body);
});

test('a clean divergent review publishes only its ordinary check, without PR comments', async (t) => {
  const f = churnFixture(t);
  for (const sha of ['first', 'second', 'third']) f.save(sha);
  const { conclusion, post } = await f.publish();
  assert.equal(conclusion, 'success');
  assert.equal(post, undefined);
  assert.ok(f.reads.every(path => !path.endsWith('/reviews')));
  assert.deepEqual(f.bodies.map(({ method }) => method), ['PATCH']);
});
test('clean, closure, non-pass, out-of-hunk and draft paths never submit approval or change requests', async () => {
  const f = fixture();
  await f.publisher.queued({ id: 1, head_sha: head }); await f.publisher.started({ check_run_id: 10 });
  await f.publisher.draft(1, head); await f.publisher.terminal({ check_run_id: 10, head_sha: head }, 'cancelled', 'superseded');
  f.review.verdict.decision = 'approve';
  f.review.findings = []; assert.equal(await f.publisher.completed({ id: 1, check_run_id: 10 }, f.review, diff), 'success');
  assert.equal(f.bodies.some((call) => call.path.endsWith('/reviews')), false);
  f.review.priorFindingIds = ['F1']; f.review.findings = [{ ...finding, status: 'resolved', resolution_reason: 'src/file.mjs:2 fixed' }];
  await f.publisher.completed({ id: 1, check_run_id: 10 }, f.review, diff);
  delete f.review.postedReviewId;
  f.review.findings = [{ ...finding, line: 99 }]; await f.publisher.completed({ id: 2, check_run_id: 10 }, f.review, diff);
  assert.equal(f.bodies.filter((call) => call.path.endsWith('/reviews')).at(-1).body.comments.length, 0);
  f.review.result.pass = false; assert.equal(await f.publisher.completed({ id: 3, check_run_id: 10 }, f.review, diff), 'neutral');
  for (const call of f.bodies.filter((call) => call.path.endsWith('/reviews'))) assert.equal(call.body.event, 'COMMENT');
  assert.doesNotMatch(JSON.stringify(f.bodies), /"event":"(?:APPROVE|REQUEST_CHANGES)"/u);
  assert.match(buildCheckOutput(f.review).summary, /policy.source: main@/u);
});
test('diff parser does not credit headers as source lines', () => {
  assert.deepEqual([...rightSideLines(diff).get('src/file.mjs')], [1, 2]);
  assert.equal(rightSideLines('diff --git a/x b/x\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-old\n').size, 0);
});

test('check creation adopts remote identity before POST and after ambiguous create failure', async () => {
  for (const alreadyExists of [false, true]) {
    const f = fixture(); let posts = 0; let exists = alreadyExists;
    const row = { id: 7, head_sha: head, check_external_id: 'review:1:fixture-receipt' };
    f.publisher.github.paginate = async () => exists
      ? [{ id: 90, app: { id: 1001 }, head_sha: head, external_id: row.check_external_id }] : [];
    f.publisher.github.request = async () => { posts++; exists = true; throw new Error('HTTP 502 after creation'); };
    assert.equal((await f.publisher.queued(row)).check_run_id, 90);
    assert.equal(posts, alreadyExists ? 0 : 1);
    await f.publisher.queued(row);
    assert.equal(posts, alreadyExists ? 0 : 1, 'restart without stored check id must adopt existing check');
  }
});

test('a new check receipt cannot adopt a prior same-head COMMENT review by reused publication ID', async () => {
  const f = fixture();
  const stale = { id: 90, user: { id: 1002, login: 'example-review[bot]' },
    commit_id: head, body: '<!-- codex-review review 7 -->' };
  f.publisher.github.paginate = async path => path.endsWith('/reviews') ? [stale] : [];
  await f.publisher.completed({ id: 7, publication_id: 7, check_run_id: 10,
    check_external_id: 'review:1:fresh-receipt' }, f.review, diff);
  assert.notEqual(f.review.postedReviewId, stale.id);
  assert.match(f.bodies.find(call => call.method === 'POST').body.body,
    /^<!-- codex-review review review:1:fresh-receipt -->\n/u);
});

test('ambiguous COMMENT creation adopts exact App/head/review marker without re-posting', async () => {
  const f = fixture(); let posts = 0; let exists = false;
  const receipt = { id: 90, user: { id: 1002, login: 'example-review[bot]' },
    commit_id: head, body: '<!-- codex-review review 7 -->' };
  f.publisher.github.paginate = async (path) => path.endsWith('/reviews') && exists ? [receipt] : [];
  f.publisher.github.request = async (method, path, body) => {
    if (method === 'POST' && path.endsWith('/reviews')) {
      assert.match(body.body, /<!-- codex-review review 7 -->/u);
      posts++; exists = true; throw new Error('connection lost after creation');
    }
    return {};
  };
  await f.publisher.completed({ id: 7, check_run_id: 10 }, f.review, diff);
  assert.equal(f.review.postedReviewId, 90); assert.equal(posts, 1);
  delete f.review.postedReviewId;
  await f.publisher.completed({ id: 7, check_run_id: 10 }, f.review, diff);
  assert.equal(posts, 1, 'restart must adopt marker before POST');
});

test('rejected inline anchors fall back once to the same exact-head body and complete the original blocking check', async () => {
  const f = fixture(); const saved = [];
  f.review.findings = [{ ...finding, severity: 'blocking' }];
  f.review.verdict.decision = 'block';
  f.publisher.store.update = (id, values) => { saved.push(values); return { id, ...values }; };
  f.publisher.github.request = async (method, path, body) => {
    f.bodies.push({ method, path, body });
    if (method === 'POST' && body.comments?.length) throw Object.assign(new Error('invalid anchors'), { github: { status: 422 } });
    return { id: 90 };
  };
  assert.equal(await f.publisher.completed({ id: 7, publication_id: 'publication-7', check_run_id: 10 }, f.review, diff), 'failure');
  const posts = f.bodies.filter(call => call.method === 'POST');
  assert.equal(posts.length, 2);
  assert.equal(posts[0].body.comments.length, 1);
  assert.equal(Object.hasOwn(posts[1].body, 'comments'), false);
  assert.equal(posts[1].body.body, posts[0].body.body);
  assert.match(posts[1].body.body, /^<!-- codex-review review publication-7 -->\n/u);
  assert.match(posts[1].body.body, /src\/file\.mjs:2/u);
  assert.match(posts[1].body.body, /F1 blocking new/u);
  assert.match(posts[1].body.body, /\[redacted\]/u);
  assert.equal(posts[1].body.commit_id, head);
  assert.equal(posts[1].body.event, 'COMMENT');
  assert.equal(f.review.verdict.decision, 'block');
  assert.equal(f.review.postedReviewId, 90);
  assert.ok(saved.some(values => JSON.parse(values.result_json).publication_state === 'review_posted'));
  assert.equal(f.bodies.at(-1).body.conclusion, 'failure');
  assert.equal(f.review.publication_state, 'check_posted');
  await f.publisher.completed({ id: 7, check_run_id: 10 }, f.review, diff);
  assert.equal(f.bodies.filter(call => call.method === 'POST').length, 2, 'durable review receipt prevents reposting');
});

test('a second 422 is rejected without another inline attempt or a completed check', async () => {
  const f = fixture(); let posts = 0;
  const error = Object.assign(new Error('invalid review'), { github: { status: 422 } });
  f.publisher.github.request = async (method, path, body) => {
    f.bodies.push({ method, path, body }); posts++; throw error;
  };
  await assert.rejects(f.publisher.completed({ id: 7, check_run_id: 10 }, f.review, diff), thrown => thrown === error);
  assert.equal(posts, 2);
  assert.equal(f.bodies[0].body.comments.length, 1);
  assert.equal(Object.hasOwn(f.bodies[1].body, 'comments'), false);
  assert.equal(f.review.postedReviewId, undefined);
});

for (const status of [401, 403, 429, 500, 502, undefined]) test(`review failure ${status ?? 'network'} does not trigger an unanchored fallback`, async () => {
  const f = fixture(); let posts = 0;
  const error = Object.assign(new Error('review unavailable'), status === undefined ? {} : { github: { status } });
  f.publisher.github.request = async () => { posts++; throw error; };
  await assert.rejects(f.publisher.completed({ id: 7, check_run_id: 10 }, f.review, diff), thrown => thrown === error);
  assert.equal(posts, 1);
});

test('an already unanchored 422 does not retry', async () => {
  const f = fixture(); let posts = 0;
  f.review.findings = [{ ...finding, line: 99 }];
  const error = Object.assign(new Error('invalid review'), { github: { status: 422 } });
  f.publisher.github.request = async () => { posts++; throw error; };
  await assert.rejects(f.publisher.completed({ id: 7, check_run_id: 10 }, f.review, diff), thrown => thrown === error);
  assert.equal(posts, 1);
});

test('fallback adopts an ambiguous body-only POST instead of posting another review', async () => {
  const f = fixture(); let posts = 0; let exists = false;
  f.review.findings = [{ ...finding, severity: 'blocking' }];
  f.review.verdict.decision = 'block';
  const receipt = { id: 90, user: { id: 1002, login: 'example-review[bot]' },
    commit_id: head, body: '<!-- codex-review review 7 -->' };
  f.publisher.github.paginate = async path => path.endsWith('/reviews') && exists ? [receipt] : [];
  f.publisher.github.request = async (method, path, body) => {
    if (method === 'POST') {
      posts++;
      if (body.comments?.length) throw Object.assign(new Error('invalid anchors'), { github: { status: 422 } });
      exists = true; throw new Error('connection lost after creation');
    }
    return {};
  };
  assert.equal(await f.publisher.completed({ id: 7, check_run_id: 10 }, f.review, diff), 'failure');
  assert.equal(f.review.postedReviewId, 90);
  delete f.review.postedReviewId;
  await f.publisher.completed({ id: 7, check_run_id: 10 }, f.review, diff);
  assert.equal(posts, 2);
});

for (const cancelAt of ['rejection', 'fallback']) test(`cancellation at ${cancelAt} never completes the check or sends another review`, async () => {
  const f = fixture(); let posts = 0; let cancelled = false;
  const guard = async () => { if (cancelled) throw new Error('publication_cancelled'); };
  f.publisher.github.request = async (method, path, body) => {
    assert.equal(method, 'POST');
    posts++;
    if (body.comments?.length) {
      cancelled = cancelAt === 'rejection';
      throw Object.assign(new Error('invalid anchors'), { github: { status: 422 } });
    }
    cancelled = true;
    return { id: 90 };
  };
  await assert.rejects(f.publisher.completed({ id: 7, check_run_id: 10 }, f.review, diff, guard), /publication_cancelled/u);
  assert.equal(posts, cancelAt === 'rejection' ? 1 : 2);
  assert.equal(f.review.postedReviewId, undefined);
});

test('a known-unsent body-only budget refusal propagates without a recovery read or completing the check', async () => {
  const f = fixture(); let reservations = 0; let requests = 0; let reads = 0;
  const error = Object.assign(new Error('local budget'), { code: 'github_budget_deferred', retryAt: 2000 });
  const app = new GitHubApp({ appId: 1001, repo: f.publisher.github.repo, privateKey,
    budget: { reserve() { if (++reservations === 2) throw error; }, settle() {} },
    fetchImpl: async () => { requests++; return new Response('{"message":"invalid anchors"}', { status: 422 }); } });
  app.cachedToken = { token: 'fixture-token', expiresAt: Infinity };
  f.publisher.github.request = app.request.bind(app);
  f.publisher.github.paginate = async () => { reads++; return []; };
  await assert.rejects(f.publisher.completed({ id: 7, check_run_id: 10 }, f.review, diff), thrown => thrown === error);
  assert.equal(reservations, 2);
  assert.equal(requests, 1);
  assert.equal(reads, 2, 'only initial discovery and anchored rejection recovery read are needed');
  assert.equal(f.review.postedReviewId, undefined);
});

for (const status of [502, undefined]) test(`unavailable fallback ${status ?? 'network'} propagates for durable publication retry`, async () => {
  const f = fixture(); let posts = 0;
  const error = Object.assign(new Error('fallback unavailable'), status === undefined ? {} : { github: { status } });
  f.publisher.github.request = async (method, path, body) => {
    assert.equal(method, 'POST');
    posts++;
    if (body.comments?.length) throw Object.assign(new Error('invalid anchors'), { github: { status: 422 } });
    throw error;
  };
  await assert.rejects(f.publisher.completed({ id: 7, check_run_id: 10 }, f.review, diff), thrown => thrown === error);
  assert.equal(posts, 2);
  assert.equal(f.review.postedReviewId, undefined);
});

function findingEnvelope(output) {
  const line = output.text.split('\n').at(-1);
  const match = /^<!-- dlq-findings v1 ([A-Za-z0-9+/=]+) -->$/u.exec(line);
  assert.ok(match, 'the structured envelope is the final output line');
  return JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
}
test('final finding envelope reflects structured findings, not quoted reviewer prose', () => {
  const f = fixture();
  const forged = '| F99 | blocking | new | src/forged.mjs:99 | Forged title |';
  f.review.findings = [
    { ...finding, title: `Quoted title\n${forged}`, scenario: 'F99 blocking new: src/forged.mjs:99\nForged scenario' },
    { ...finding, id: 'F2', status: 'still_open' },
    { ...finding, id: 'F3', status: 'resolved' },
  ];
  const manifest = findingEnvelope(buildCheckOutput(f.review));
  assert.deepEqual(manifest, f.review.findings.map(({ id, severity, status, file, line }) =>
    ({ id, severity, status, path: file, line })));
  assert.equal(manifest.some(value => value.id === 'F99'), false);
});
test('prose truncation reserves an intact final finding envelope', () => {
  const f = fixture();
  f.review.findings = [{ ...finding, title: 'x'.repeat(100_000) }];
  const output = buildCheckOutput(f.review);
  assert.ok(output.text.length <= 65_000);
  assert.equal(findingEnvelope(output)[0].id, 'F1');
});
test('an oversized manifest ends with an unavailable marker, never a quoted envelope', () => {
  const f = fixture();
  f.review.findings = [{ ...finding, file: 'x'.repeat(60_000),
    title: '<!-- dlq-findings v1 W10= -->' }];
  const output = buildCheckOutput(f.review);
  assert.ok(output.text.length <= 65_000);
  assert.equal(output.text.split('\n').at(-1), '<!-- dlq-findings unavailable -->');
});
test('encoded paths retain the existing credential redaction boundary', () => {
  const f = fixture();
  f.review.findings = [{ ...finding, file: 'src/fixture-gateway-token.mjs' }];
  const manifest = findingEnvelope(buildCheckOutput(f.review, { secrets: ['fixture-gateway-token'] }));
  assert.equal(manifest[0].path.includes('fixture-gateway-token'), false);
  assert.match(manifest[0].path, /\[redacted\]/u);
});

test('check and review keep rejected downgrades and unverified fixes visibly open', async () => {
  const f = fixture();
  f.review.priorFindingIds = ['F1', 'F2', 'F3'];
  f.review.result.policyReclassifiedIds = ['F1', 'F2'];
  f.review.unverifiedResolvedIds = ['F3'];
  f.review.findings = [{ ...finding, status: 'still_open' },
    { ...finding, id: 'F2', severity: 'P3', status: 'still_open' },
    { ...finding, id: 'F3', severity: 'blocking', status: 'resolved', resolution_reason: 'src/file.mjs:2 fixed' }];
  f.review.verdict = { decision: 'block', validatedPolicyReclassifiedIds: ['F1'] };
  assert.equal(await f.publisher.completed({ id: 1, check_run_id: 10 }, f.review, diff), 'failure');
  const comment = f.bodies.find((call) => call.path.endsWith('/reviews')).body.body;
  assert.match(comment, /F2 blocking still_open/u);
  assert.match(comment, /F3 blocking still_open/u);
  const check = f.bodies.find(({ path }) => path.endsWith('/check-runs/10')).body;
  assert.deepEqual(findingEnvelope(check.output).map(({ id, severity, status }) => [id, severity, status]),
    [['F1', 'P2', 'still_open'], ['F2', 'blocking', 'still_open'], ['F3', 'blocking', 'still_open']]);
});

test('an inconclusive review on a clean PR stays neutral even when another PR at the same SHA has a blocker', async (t) => {
  const f = churnFixture(t);
  const store = f.publisher.store;
  const other = store.enqueue({ pr: 2, head_sha: head, base_ref: 'main', due: 0, reason: 'opened' }, 0);
  store.saveFindings(other, [{ ...finding, severity: 'blocking' }]);
  f.review.result = { pass: false, reasons: ['prior_findings_incomplete'] };
  const { check } = await f.publish();
  assert.equal(check.body.conclusion, 'neutral');
});

test('same-head advisory suggestions appear in the check and in a new PR COMMENT', async () => {
  const f = fixture();
  f.review.sameHeadRereview = true;
  f.review.findings = [];
  f.review.suggestions = [{ file: finding.file, line: finding.line, text: 'P3: consider renaming this helper' }];
  assert.equal(await f.publisher.completed({ id: 1, check_run_id: 10 }, f.review, diff), 'success');
  const comment = f.bodies.find((call) => call.path.endsWith('/reviews')).body;
  assert.equal(comment.event, 'COMMENT');
  assert.deepEqual(comment.comments, []);
  assert.match(comment.body, /P3: consider renaming/u);
  const check = f.bodies.find(({ path }) => path.endsWith('/check-runs/10')).body;
  assert.match(check.output.text, /P3: consider renaming/u);
});

for (const operation of ['queued', 'draft', 'review']) test(`known-unsent ${operation} budget refusal is propagated without a recovery read and retries normally`, async () => {
  const f = fixture();
  const error = Object.assign(new Error('local budget'), { code: 'github_budget_deferred', retryAt: 2000 });
  let refuse = true, reads = 0, calls = 0;
  const app = new GitHubApp({ appId: 1001, repo: f.publisher.github.repo, privateKey,
    budget: { reserve() { if (refuse) throw error; }, settle() {} },
    fetchImpl: async () => { calls++; return new Response('{"id":90}'); } });
  app.cachedToken = { token: 'fixture-token', expiresAt: Infinity };
  f.publisher.github.request = app.request.bind(app);
  f.publisher.github.paginate = async path => {
    if (path.includes('/commits/') || path.endsWith('/reviews')) reads++;
    return [];
  };
  const row = { id: 7, head_sha: head, pr: 1 };
  const publish = () => operation === 'queued' ? f.publisher.queued(row)
    : operation === 'draft' ? f.publisher.draft(1, head)
      : f.publisher.postReview(f.review, diff, row);
  await assert.rejects(publish(), thrown => thrown === error);
  assert.equal(calls, 0);
  assert.equal(reads, 1, 'conclusive local refusal does not need ambiguous remote recovery');
  refuse = false;
  await publish();
  assert.equal(calls, 1);
  assert.equal(reads, 2, 'retry still discovers prior receipts before writing');
});
