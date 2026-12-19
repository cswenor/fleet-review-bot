import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rename, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { canCarryForward, fingerprintDiff } from './carry-forward.mjs';
import { Mirror } from './mirror.mjs';
import { prContextDigest } from './evidence.mjs';

async function repo(t, seed = async () => {}) {
  const dir = await mkdtemp(join(tmpdir(), 'carry-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: dir, input: '', encoding: 'utf8',
    env: { ...process.env, GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture',
      GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture' } });
  git('init', '-b', 'main');
  await writeFile(join(dir, 'source.txt'), 'first\nsecond\nthird\n');
  await seed(dir);
  git('add', '.'); git('commit', '-m', 'base');
  const priorBase = git('rev-parse', 'HEAD').trim();
  git('checkout', '-b', 'change');
  await writeFile(join(dir, 'source.txt'), 'first\n  second\nthird\n');
  git('add', '.'); git('commit', '-m', 'change');
  const priorHead = git('rev-parse', 'HEAD').trim();
  const patchFingerprint = async (base, head) => fingerprintDiff(execFileSync('git',
    ['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--full-index', '--binary', base, head], { cwd: dir }));
  return { dir, git, priorBase, priorHead, patchFingerprint };
}
test('pure main merge with identical PR patch carries forward', async (t) => {
  const f = await repo(t);
  f.git('checkout', 'main'); await writeFile(join(f.dir, 'main.txt'), 'main-only\n');
  f.git('add', '.'); f.git('commit', '-m', 'main advances');
  const mainSha = f.git('rev-parse', 'HEAD').trim();
  f.git('checkout', 'change'); f.git('merge', '--no-ff', 'main', '-m', 'update branch');
  const headSha = f.git('rev-parse', 'HEAD').trim();
  assert.equal(await canCarryForward({ ...f, mainSha, headSha }), true);
});
for (const drift of [false, true]) {
  test(`clean rebase ${drift ? 'with an extra patch byte runs fresh' : 'onto advanced main carries forward'}`, async (t) => {
    const f = await repo(t);
    f.git('checkout', 'main');
    await writeFile(join(f.dir, 'main.txt'), 'main-only\n');
    f.git('add', '.'); f.git('commit', '-m', 'main advances');
    const mainSha = f.git('rev-parse', 'HEAD').trim();
    f.git('checkout', 'change'); f.git('rebase', 'main');
    if (drift) {
      await writeFile(join(f.dir, 'source.txt'), 'first\n   second\nthird\n');
      f.git('add', '.'); f.git('commit', '--amend', '--no-edit');
    }
    const headSha = f.git('rev-parse', 'HEAD').trim();
    assert.throws(() => f.git('merge-base', '--is-ancestor', f.priorHead, headSha));
    assert.equal(await canCarryForward({ ...f, mainSha, headSha }), !drift);
  });
}
for (const changed of [true, false]) {
  test(`fixed-blocker scores need a fresh review after ${changed ? 'a surviving source change' : 'an empty main commit'}`, async (t) => {
    const f = await repo(t, async (dir) => {
      await mkdir(join(dir, '.omp'));
      await writeFile(join(dir, '.omp/config.yml'), 'modelRoles:\n  review: fixture\n');
      await writeFile(join(dir, '.omp/unadvised-review.yml'), 'fixture overlay\n');
      await writeFile(join(dir, 'defaults.txt'), 'strict=true\n');
    });
    f.git('switch', 'main');
    if (changed) {
      await writeFile(join(f.dir, 'defaults.txt'), 'strict=false\n');
      f.git('add', 'defaults.txt');
    }
    f.git('commit', '--allow-empty', '-m', 'Advance main');
    const mainSha = f.git('rev-parse', 'HEAD').trim();
    f.git('switch', 'change'); f.git('rebase', 'main');
    const head_sha = f.git('rev-parse', 'HEAD').trim();
    assert.equal(await f.patchFingerprint(f.priorBase, f.priorHead), await f.patchFingerprint(mainSha, head_sha));

    const workRoot = join(f.dir, 'reviews');
    const mirror = new Mirror({ github: { repo: 'fixture/repo' }, stateRoot: f.dir, workRoot });
    mirror.gitDir = join(f.dir, '.git');
    mirror.fetchHead = async () => {};
    mirror.closure = async () => [];
    const policy = { review_policy_text: 'Fixture review criteria.', review_policy_sha256: 'policy-v1' };
    mirror.policyReceipt = async () => policy;
    const pr = { title: 'Review fixture', base: { ref: 'main' } };
    const previous = { head_sha: f.priorHead, base_sha: f.priorBase, base_ref: 'main', status: 'completed',
      check_run_id: 7, result_json: JSON.stringify({ policy, publication_state: 'completed',
        pr_context_sha256: prContextDigest(pr), reportText: 'F1 fixed by the strict default.',
        verdict: { decision: 'approve', validatedCodeFixIds: ['F1'] },
        review_route: { model: mirror.reviewModel, thinking: 'high', scope: 'full' },
        result: { pass: true, evidence: { servedModel: mirror.reviewModel, thinkingLevel: 'high' } },
      }) };
    const row = { pr: 1, base_ref: 'main', head_sha, run_id: 'fresh' };
    assert.ok(await mirror.carry(row, previous, pr) === null, 'do not reuse the previous score');
    const fresh = await mirror.prepare(row, pr, [], previous, null, null, true, false, undefined, [], false, true);
    assert.equal(fresh.review_route.scope, 'full');
    const checkout = join(workRoot, row.run_id, 'repo');
    await assert.rejects(readFile(join(checkout, 'review', 'delta.patch')), { code: 'ENOENT' });
    assert.equal(await readFile(join(checkout, 'defaults.txt'), 'utf8'), `strict=${!changed}\n`);

    // main advanced, but an unchanged review head still compares against its old base.
    const sameBase = await mirror.carry({ ...row, head_sha: f.priorHead }, previous, pr);
    assert.equal(sameBase?.base_sha, f.priorBase);
    assert.deepEqual(sameBase.verdict.validatedCodeFixIds, ['F1']);
    if (!changed) {
      await writeFile(join(f.dir, 'source.txt'), 'first\n  second\nfourth\n');
      f.git('commit', '-am', 'Follow-up edit on the new base');
      const followup = { ...row, head_sha: f.git('rev-parse', 'HEAD').trim(), run_id: 'followup' };
      const review = await mirror.prepare(followup, pr, [], previous, null, null, true);
      assert.equal(review.review_route.scope, 'full');
    }
  });
}

test('preserved merges carry only when every replay is clean and the PR patch is unchanged', async (t) => {
  const f = await repo(t, async (dir) => {
    await mkdir(join(dir, '.omp'));
    await writeFile(join(dir, '.omp/config.yml'), 'modelRoles:\n  review: fixture\n');
    await writeFile(join(dir, '.omp/unadvised-review.yml'), 'fixture overlay\n');
  });
  const commit = async (path, text) => {
    await writeFile(join(f.dir, path), text);
    f.git('add', path); f.git('commit', '-m', path);
  };
  f.git('switch', '-c', 'side');
  await commit('side.txt', 'side branch\n');
  f.git('switch', 'change');
  await commit('feature.txt', 'feature branch\n');
  f.git('merge', '--no-ff', '--no-edit', 'side');
  await commit('tail.txt', 'after the merge\n');
  const priorHead = f.git('rev-parse', 'HEAD').trim();
  f.git('switch', 'main');
  await commit('main.txt', 'main-only\n');
  const mainSha = f.git('rev-parse', 'HEAD').trim();
  f.git('switch', 'change'); f.git('rebase', '--rebase-merges', 'main');
  const head_sha = f.git('rev-parse', 'HEAD').trim();
  assert.equal(f.git('rev-list', '--count', '--merges', `${mainSha}..${head_sha}`).trim(), '1');

  const mirror = new Mirror({ github: { repo: 'fixture/repo' }, stateRoot: f.dir, workRoot: join(f.dir, 'reviews') });
  mirror.gitDir = join(f.dir, '.git');
  mirror.fetchHead = async () => {};
  mirror.closure = async () => [];
  const policy = { review_policy_text: 'Fixture review criteria.', review_policy_sha256: 'policy-v1' };
  mirror.policyReceipt = async () => policy;
  const pr = { title: 'Review fixture', base: { ref: 'main' } };
  const previous = { head_sha: priorHead, base_sha: f.priorBase, base_ref: 'main', status: 'completed',
    check_run_id: 7, result_json: JSON.stringify({ policy, publication_state: 'completed',
      pr_context_sha256: prContextDigest(pr), reportText: 'Reviewed.', verdict: { decision: 'approve', validatedCodeFixIds: [] },
      review_route: { model: mirror.reviewModel, thinking: 'high', scope: 'full' },
      result: { pass: true, evidence: { servedModel: mirror.reviewModel, thinkingLevel: 'high' } },
    }) };
  const row = { pr: 1, base_ref: 'main', head_sha };
  const carried = await mirror.carry(row, previous, pr);
  assert.equal(carried?.carried_forward_from, priorHead);
  assert.equal(carried.base_sha, mainSha);

  // Amend the recreated merge, then show that restoring the final patch
  // doesn't hide its manual edit.
  f.git('switch', '-c', 'edited-merge', `${head_sha}^`);
  await writeFile(join(f.dir, 'side.txt'), 'edited during merge\n');
  f.git('commit', '-am', 'edited merge', '--amend');
  f.git('cherry-pick', head_sha);
  const edited = { ...row, head_sha: f.git('rev-parse', 'HEAD').trim(), run_id: 'changed-merge' };
  assert.equal(await mirror.carry(edited, previous, pr), null);
  const review = await mirror.prepare(edited, pr, [], previous, null, null, true, false, undefined, [], false, true);
  assert.equal(review.review_route.scope, 'full');

  await writeFile(join(f.dir, 'side.txt'), 'side branch\n');
  f.git('commit', '-am', 'restore final patch', '--amend');
  const restored = f.git('rev-parse', 'HEAD').trim();
  assert.equal(await f.patchFingerprint(mainSha, restored), await f.patchFingerprint(f.priorBase, priorHead));
  assert.equal(await mirror.carry({ ...row, head_sha: restored }, previous, pr), null);

  f.git('switch', '-c', 'extra-side', f.priorHead);
  await commit('extra.txt', 'another side branch\n');
  f.git('switch', '-c', 'octopus', `${priorHead}^^`);
  f.git('merge', '--no-ff', '--no-edit', 'side', 'extra-side');
  const octopusPrior = { ...previous, head_sha: f.git('rev-parse', 'HEAD').trim() };
  f.git('rebase', '--rebase-merges', 'main');
  const octopus = { ...row, head_sha: f.git('rev-parse', 'HEAD').trim(), run_id: 'octopus' };
  assert.equal(f.git('rev-list', '--parents', '-1', octopus.head_sha).trim().split(' ').length, 4);
  assert.equal(await f.patchFingerprint(mainSha, octopus.head_sha),
    await f.patchFingerprint(f.priorBase, octopusPrior.head_sha));
  assert.equal(await mirror.carry(octopus, octopusPrior, pr), null);
  const octopusReview = await mirror.prepare(octopus, pr, [], octopusPrior, null, null, true, false, undefined, [], false, true);
  assert.equal(octopusReview.review_route.scope, 'full');
});

for (const shape of ['merge', 'rebase', 'rename', 'gitlink', 'main-taken', 'retained']) {
  test(`conflict replay ${shape}: only resolutions that still bind final source use delta review`, async (t) => {
    const notes = `section\nold requirement\n${'unchanged context for rename detection\n'.repeat(8)}footer\n`;
    const f = await repo(t, async (dir) => {
      await mkdir(join(dir, '.omp'));
      await writeFile(join(dir, '.omp/config.yml'), 'modelRoles:\n  review: fixture\n');
      await writeFile(join(dir, '.omp/unadvised-review.yml'), 'fixture overlay\n');
      await writeFile(join(dir, 'spec.md'), notes);
      if (shape === 'rebase') await writeFile(join(dir, 'second.md'), notes);
    });
    const set = (path, text) => writeFile(join(f.dir, path), text);
    const setting = shape === 'main-taken' ? 'shared setting' : shape === 'merge' ? 'retained PR setting' : 'footer';
    const prNotes = notes.replace('old requirement', 'PR requirement').replace('footer', setting);
    await set('spec.md', prNotes);
    await set('already-reviewed.txt', 'carry this unchanged PR logic\n');
    f.git('add', '.'); f.git('commit', '-m', 'edit the specification');
    if (shape === 'rebase') {
      await set('second.md', notes.replace('old requirement', 'second PR requirement'));
      f.git('add', 'second.md'); f.git('commit', '-m', 'add a second specification');
      f.git('switch', 'main');
      await set('old-main.txt', 'earlier upstream change\n');
      f.git('add', 'old-main.txt'); f.git('commit', '-m', 'earlier upstream');
      f.git('switch', 'change'); f.git('merge', '--no-ff', 'main', '-m', 'earlier clean sync');
      await set('tail.md', 'a pre-reviewed change on a different path\n');
      f.git('add', 'tail.md'); f.git('commit', '-m', 'add independent documentation');
    } else if (shape === 'rename') {
      f.git('mv', 'spec.md', 'renamed.md'); f.git('commit', '-m', 'move the specification');
      await set('spec.md', 'compatibility stub\n');
      f.git('add', 'spec.md'); f.git('commit', '-m', 'restore old entry point');
    }
    const priorHead = f.git('rev-parse', 'HEAD').trim();
    const priorBase = f.git('merge-base', 'main', priorHead).trim();
    f.git('switch', 'main');
    let mainNotes = notes.replace('old requirement', 'main requirement')
      .replace('footer', shape === 'main-taken' ? setting : 'footer');
    if (shape === 'merge') {
      const lines = mainNotes.split('\n');
      lines.splice(6, 0, 'distant main context');
      mainNotes = lines.join('\n');
    }
    await set('spec.md', mainNotes);
    await set('second.md', notes.replace('old requirement', 'main requirement'));
    await set('main-only.txt', 'upstream context, not a resolution\n');
    f.git('add', '.');
    if (shape === 'gitlink') f.git('update-index', '--add', '--cacheinfo', `160000,${priorBase},dependency`);
    f.git('commit', '-m', 'main advances');
    const baseSha = f.git('rev-parse', 'HEAD').trim();
    f.git('switch', 'change');
    const isMerge = ['merge', 'gitlink', 'main-taken', 'retained'].includes(shape);
    assert.throws(() => f.git(isMerge ? 'merge' : 'rebase', 'main'), { status: 1 });
    await set('spec.md', mainNotes.replace('main requirement',
      shape === 'retained' ? 'PR requirement\nmain requirement' : 'reconciled requirement').replace('footer', setting));
    f.git('add', 'spec.md');
    if (isMerge) {
      if (shape === 'gitlink') {
        f.git('update-index', '--cacheinfo', `160000,${priorHead},dependency`);
        f.git('config', 'diff.ignoreSubmodules', 'all');
      }
      f.git('commit', '--no-edit');
    } else if (shape === 'rebase') {
      assert.throws(() => f.git('-c', 'core.editor=true', 'rebase', '--continue'), { status: 1 });
      await set('second.md', notes.replace('old requirement', 'second reconciled requirement'));
      f.git('add', 'second.md'); f.git('-c', 'core.editor=true', 'rebase', '--continue');
    } else {
      f.git('-c', 'core.editor=true', 'rebase', '--continue');
    }
    const head_sha = f.git('rev-parse', 'HEAD').trim();
    const mirror = new Mirror({ github: { repo: 'fixture/repo' }, stateRoot: f.dir, workRoot: join(f.dir, 'reviews') });
    mirror.gitDir = join(f.dir, '.git');
    mirror.fetchHead = async () => {};
    mirror.closure = async () => [];
    const policy = { review_policy_text: 'Fixture review criteria.', review_policy_sha256: 'policy-v1' };
    mirror.policyReceipt = async () => policy;
    const pr = { title: 'Review fixture', base: { ref: 'main' } };
    const previous = { head_sha: priorHead, base_sha: priorBase, base_ref: 'main', status: 'completed',
      check_run_id: 7, result_json: JSON.stringify({ policy, publication_state: 'completed',
        pr_context_sha256: prContextDigest(pr), reportText: 'Reviewed.', verdict: { decision: 'approve', validatedCodeFixIds: [] },
        review_route: { model: mirror.reviewModel, thinking: 'high', scope: 'full' },
        result: { pass: true, evidence: { servedModel: mirror.reviewModel, thinkingLevel: 'high' } },
      }) };
    const row = { pr: 1, base_ref: 'main', head_sha };
    const prepare = (run_id, sha = head_sha) => mirror.prepare({ ...row, head_sha: sha, run_id },
      pr, [], previous, null, null, true, false, undefined, [], false, true);
    assert.equal(await mirror.carry(row, previous, pr), null);
    const review = await prepare('conflict');
    if (shape === 'gitlink') {
      assert.match(f.git('diff', '--raw', '--ignore-submodules=none', baseSha, head_sha), /:160000 160000 .* M\tdependency/u);
      assert.equal(review.review_route.scope, 'full');
      return;
    }
    if (shape === 'rename') {
      assert.match(await readFile(join(f.dir, 'renamed.md'), 'utf8'), /reconciled requirement/u);
      assert.equal(review.review_route.scope, 'full');
      return;
    }
    if (shape === 'main-taken') {
      assert.match(f.git('diff', priorBase, priorHead, '--', 'spec.md'), /^\+shared setting$/mu);
      assert.doesNotMatch(f.git('diff', baseSha, head_sha, '--', 'spec.md'), /^[+-]shared setting$/mu);
      assert.equal(review.review_route.scope, 'full');
      return;
    }
    assert.equal(review.review_route.scope, 'delta');
    assert.equal(review.review_route.thinking, 'medium');
    assert.equal(review.review_route.conflict_replay.prior_head_sha, priorHead);
    assert.equal(review.base_sha, baseSha);
    if (shape === 'rebase') {
      for (const kind of ['verified-fix', 'clean-delta']) {
        const receipt = JSON.parse(previous.result_json);
        if (kind === 'verified-fix') receipt.verdict.validatedCodeFixIds = ['F1'];
        else {
          receipt.review_route = review.review_route;
          receipt.result.evidence.thinkingLevel = 'medium';
        }
        const full = await mirror.prepare({ ...row, run_id: `conflict-after-${kind}` }, pr, [],
          { ...previous, result_json: JSON.stringify(receipt) }, null, null, true, false, undefined, [], false, true);
        assert.equal(full.review_route.scope, 'full', kind);
      }
    }
    const dir = join(f.dir, 'reviews/conflict/repo/review');
    const delta = await readFile(join(dir, 'delta.patch'), 'utf8');
    if (shape === 'retained') {
      assert.doesNotMatch(delta, /^\+(?!\+\+)/mu);
      assert.match(delta, /^-=======$/mu);
      const inspection = JSON.parse(await readFile(join(dir, 'inspection.json'), 'utf8'));
      assert.deepEqual(inspection.conflictSourceRanges, { 'spec.md': ['2-3'] });
      return;
    }
    assert.match(delta, /^\+reconciled requirement$/mu);
    if (shape === 'rebase') assert.match(delta, /^\+second reconciled requirement$/mu);
    assert.doesNotMatch(delta, /already-reviewed|main-only/u);
    const inspection = JSON.parse(await readFile(join(dir, 'inspection.json'), 'utf8'));
    assert.equal(inspection.inspectionPatch, 'review/delta.patch');
    assert.deepEqual(Object.keys(inspection.inspectionTargets).sort(), shape === 'merge' ? ['spec.md'] : ['second.md', 'spec.md']);

    const path = shape === 'merge' ? 'spec.md' : 'second.md';
    await set(path, notes.replace('old requirement', 'new resolution').replace('footer', 'unrelated footer edit'));
    f.git('commit', '-am', 'extra same-file edit', '--amend');
    const edited = await prepare('extra-edit', f.git('rev-parse', 'HEAD').trim());
    assert.equal(edited.review_route.scope, 'full');
    assert.equal(edited.review_route.thinking, 'high');

    mirror.policyReceipt = async () => ({ ...policy, review_policy_sha256: 'policy-v2' });
    assert.equal((await prepare('policy-changed')).review_route.scope, 'full');
  });
}
for (const sameFile of [false, true]) {
  test(`conflict replay rejects a re-exposed net edit ${sameFile ? 'outside the hunk' : 'on another path'}`, async (t) => {
    const conflictPath = 'spec.md';
    const settingPath = sameFile ? conflictPath : 'setting.txt';
    const section = `spec=original\n${'stable context\n'.repeat(12)}`;
    const content = (enabled, spec = 'original') => {
      const specText = section.replace('spec=original', `spec=${spec}`);
      const setting = `setting=${enabled ? 'on' : 'off'}\n`;
      return sameFile ? { [conflictPath]: specText + setting } : { [conflictPath]: specText, [settingPath]: setting };
    };
    const write = async (dir, files) => {
      for (const [path, text] of Object.entries(files)) await writeFile(join(dir, path), text);
    };
    const f = await repo(t, async (dir) => {
      await mkdir(join(dir, '.omp'));
      await writeFile(join(dir, '.omp/config.yml'), 'modelRoles:\n  review: fixture\n');
      await writeFile(join(dir, '.omp/unadvised-review.yml'), 'fixture overlay\n');
      await write(dir, content(false));
    });
    await write(f.dir, content(true));
    f.git('commit', '-am', 'enable setting');
    await write(f.dir, content(false));
    f.git('commit', '-am', 'undo setting change');
    await write(f.dir, content(false, 'PR'));
    f.git('commit', '-am', 'update the specification');
    const priorHead = f.git('rev-parse', 'HEAD').trim();
    f.git('switch', 'main');
    await write(f.dir, content(true, 'main'));
    f.git('commit', '-am', 'main enables setting and updates the specification');
    const newBase = f.git('rev-parse', 'HEAD').trim();
    f.git('switch', 'change');
    assert.throws(() => f.git('rebase', '--reapply-cherry-picks', '--empty=keep', 'main'), { status: 1 });
    await write(f.dir, content(false, 'resolved'));
    f.git('add', conflictPath); f.git('-c', 'core.editor=true', 'rebase', '--continue');
    const head_sha = f.git('rev-parse', 'HEAD').trim();
    assert.doesNotMatch(f.git('diff', f.priorBase, priorHead), /^[+-]setting=/mu);
    assert.match(f.git('diff', newBase, head_sha, '--', settingPath), /^\+setting=off$/mu);

    const mirror = new Mirror({ github: { repo: 'fixture/repo' }, stateRoot: f.dir, workRoot: join(f.dir, 'reviews') });
    mirror.gitDir = join(f.dir, '.git');
    mirror.fetchHead = async () => {};
    mirror.closure = async () => [];
    const policy = { review_policy_text: 'Fixture review criteria.', review_policy_sha256: 'policy-v1' };
    mirror.policyReceipt = async () => policy;
    const pr = { title: 'Review fixture', base: { ref: 'main' } };
    const prior = { head_sha: priorHead, base_sha: f.priorBase, base_ref: 'main', status: 'completed',
      check_run_id: 7, result_json: JSON.stringify({ policy, publication_state: 'completed',
        pr_context_sha256: prContextDigest(pr), reportText: 'Reviewed.', verdict: { decision: 'approve', validatedCodeFixIds: [] },
        review_route: { model: mirror.reviewModel, thinking: 'high', scope: 'full' },
        result: { pass: true, evidence: { servedModel: mirror.reviewModel, thinkingLevel: 'high' } },
      }) };
    const row = { pr: 1, base_ref: 'main', head_sha, run_id: 'conflict' };
    const review = await mirror.prepare(row, pr, [], prior, null, null, true, false, undefined, [], false, true);
    assert.equal(review.review_route.scope, 'full');
  });
}
test('indentation-only conflict resolution forces a fresh review', async (t) => {
  const f = await repo(t);
  f.git('checkout', 'main'); await writeFile(join(f.dir, 'source.txt'), 'first\nsecond   \nthird\n');
  f.git('add', '.'); f.git('commit', '-m', 'main whitespace');
  const mainSha = f.git('rev-parse', 'HEAD').trim();
  f.git('checkout', 'change'); assert.throws(() => f.git('merge', '--no-ff', 'main'));
  await writeFile(join(f.dir, 'source.txt'), 'first\n    second\nthird\n');
  f.git('add', '.'); f.git('commit', '--no-edit');
  const headSha = f.git('rev-parse', 'HEAD').trim();
  assert.equal(await canCarryForward({ ...f, mainSha, headSha }), false);
});
test('a later main sync does not hide edits in an earlier sync merge', async (t) => {
  const f = await repo(t);
  f.git('switch', 'main');
  await writeFile(join(f.dir, 'main.txt'), 'upstream\n');
  f.git('add', '.'); f.git('commit', '-m', 'main advances');
  f.git('switch', 'change'); f.git('merge', '--no-ff', '--no-commit', 'main');
  await writeFile(join(f.dir, 'main.txt'), 'manual merge edit\n');
  f.git('add', '.'); f.git('commit', '-m', 'edited merge');
  f.git('switch', 'main');
  await writeFile(join(f.dir, 'main.txt'), 'second upstream version\n');
  f.git('add', '.'); f.git('commit', '-m', 'main advances again');
  const mainSha = f.git('rev-parse', 'HEAD').trim();
  f.git('switch', 'change');
  assert.throws(() => f.git('merge', '--no-ff', 'main'));
  f.git('restore', '--source=main', '--staged', '--worktree', 'main.txt');
  f.git('commit', '-m', 'merge restores upstream version');
  const headSha = f.git('rev-parse', 'HEAD').trim();
  assert.equal(await f.patchFingerprint(f.priorBase, f.priorHead), await f.patchFingerprint(mainSha, headSha));
  assert.equal(await canCarryForward({ ...f, mainSha, headSha }), false);
});
test('rebasing onto main cannot hide intermediate PR edits that cancel out', async (t) => {
  const f = await repo(t);
  f.git('switch', 'main');
  await writeFile(join(f.dir, 'main.txt'), 'upstream\n');
  f.git('add', '.'); f.git('commit', '-m', 'main advances');
  const mainSha = f.git('rev-parse', 'HEAD').trim();
  f.git('switch', 'change'); f.git('rebase', 'main');
  await writeFile(join(f.dir, 'temporary.txt'), 'extra PR work\n');
  f.git('add', '.'); f.git('commit', '-m', 'add code');
  f.git('rm', 'temporary.txt'); f.git('commit', '-m', 'remove code');
  const headSha = f.git('rev-parse', 'HEAD').trim();
  assert.equal(await f.patchFingerprint(f.priorBase, f.priorHead), await f.patchFingerprint(mainSha, headSha));
  assert.equal(await canCarryForward({ ...f, mainSha, headSha }), false);
});
test('a conflict in an intermediate replay forces review even with an unchanged final patch', async (t) => {
  const f = await repo(t, async (dir) => {
    await mkdir(join(dir, 'old'));
    await writeFile(join(dir, 'old', 'guard'), 'guard\n');
  });
  await writeFile(join(f.dir, 'old', 'temporary'), 'temporary\n');
  f.git('add', '.'); f.git('commit', '-m', 'temporarily add a file');
  f.git('rm', 'old/temporary'); f.git('commit', '-m', 'remove the file');
  const priorHead = f.git('rev-parse', 'HEAD').trim();
  f.git('switch', 'main'); f.git('mv', 'old', 'new'); f.git('commit', '-m', 'rename directory');
  const mainSha = f.git('rev-parse', 'HEAD').trim();
  f.git('switch', 'change');
  assert.throws(() => f.git('rebase', 'main'), { status: 1 });
  f.git('rm', '--cached', 'new/temporary');
  await mkdir(join(f.dir, 'old'), { recursive: true });
  await rename(join(f.dir, 'new', 'temporary'), join(f.dir, 'old', 'temporary'));
  f.git('add', 'old/temporary'); f.git('-c', 'core.editor=true', 'rebase', '--continue');
  const headSha = f.git('rev-parse', 'HEAD').trim();
  assert.equal(await f.patchFingerprint(f.priorBase, priorHead), await f.patchFingerprint(mainSha, headSha));

  const mirror = new Mirror({ stateRoot: f.dir, reviewRound1Thinking: 'medium' });
  mirror.gitDir = join(f.dir, '.git');
  mirror.fetchHead = async () => {};
  mirror.policyReceipt = async () => ({});
  const pr = { title: 'Review fixture' };
  const previous = { head_sha: priorHead, base_sha: f.priorBase, base_ref: 'main', result_json: JSON.stringify({
    policy: {}, pr_context_sha256: prContextDigest(pr), reportText: 'Reviewed.', verdict: { decision: 'approve' },
    review_route: { model: mirror.reviewModel, thinking: 'medium' },
    result: { pass: true, evidence: { servedModel: mirror.reviewModel, thinkingLevel: 'medium' } },
  }) };
  assert.equal(await mirror.carry({ pr: 1, base_ref: 'main', head_sha: headSha }, previous, pr), null);
});
test('a clean replay can preserve the PR patch across distant edits in a transiently touched file', async (t) => {
  const text = `first\n${'middle\n'.repeat(12)}last\n`;
  const f = await repo(t, (dir) => writeFile(join(dir, 'shared.txt'), text));
  await writeFile(join(f.dir, 'shared.txt'), text.replace('first', 'temporary'));
  f.git('add', '.'); f.git('commit', '-m', 'temporarily edit shared file');
  await writeFile(join(f.dir, 'shared.txt'), text);
  f.git('add', '.'); f.git('commit', '-m', 'restore shared file');
  const priorHead = f.git('rev-parse', 'HEAD').trim();
  f.git('switch', 'main');
  await writeFile(join(f.dir, 'shared.txt'), text.replace('last', 'upstream'));
  f.git('add', '.'); f.git('commit', '-m', 'edit distant line');
  const mainSha = f.git('rev-parse', 'HEAD').trim();
  f.git('switch', 'change'); f.git('rebase', 'main');
  const headSha = f.git('rev-parse', 'HEAD').trim();
  assert.equal(await f.patchFingerprint(f.priorBase, priorHead), await f.patchFingerprint(mainSha, headSha));
  assert.equal(await canCarryForward({ ...f, priorHead, mainSha, headSha }), true);
});
test('ordinary PR commits never carry forward even when content returns to the old patch', async (t) => {
  const f = await repo(t); f.git('commit', '--allow-empty', '-m', 'ordinary commit');
  assert.equal(await canCarryForward({ ...f, mainSha: f.priorBase, headSha: f.git('rev-parse', 'HEAD').trim() }), false);
});
test('old or unavailable verbatim capability forces re-review', async () => {
  const sha = 'a'.repeat(40);
  for (const version of ['git version 2.38.5', 'git version 2.39.5']) {
    const git = async (...args) => { if (args[0] === '--version') return version; throw new Error('unavailable'); };
    assert.equal(await canCarryForward({ git, patchFingerprint: () => assert.fail('No comparison allowed'),
      mainSha: sha, priorHead: sha, priorBase: sha, headSha: sha }), false);
  }
});
test('fingerprint normalizes only hunk offsets and preserves whitespace, metadata and arbitrary bytes', () => {
  const diff = Buffer.from('@@ -1,3 +1,4 @@ function\n unchanged\n+  changed\n');
  assert.equal(fingerprintDiff(diff), fingerprintDiff(Buffer.from(diff.toString().replace('-1,3 +1,4', '-21,3 +24,4'))));
  assert.notEqual(fingerprintDiff(diff), fingerprintDiff(Buffer.from(diff.toString().replace('+  changed', '+    changed'))));
  assert.notEqual(fingerprintDiff(Buffer.from('+line\r@@ -1 +2 @@\n')),
    fingerprintDiff(Buffer.from('+line\r@@ -3 +4 @@\n')));
  assert.notEqual(fingerprintDiff(diff), fingerprintDiff(Buffer.concat([diff, Buffer.from('\\ No newline at end of file\n')])));
  assert.notEqual(fingerprintDiff(Buffer.concat([diff, Buffer.from([255])])), fingerprintDiff(Buffer.concat([diff, Buffer.from([254])])));
});
