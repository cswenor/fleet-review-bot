import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtemp, mkdir, writeFile, readFile, rm, lstat, symlink, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, dirname } from 'node:path';
import { exportWorkspace, WorkspaceExportError } from './workspace.mjs';
import { parseSession, classifyRun } from './transcript.mjs';

function successfulReview(headSha, paths, conflictPatch) {
  const report = { reviewed_sha: headSha, inputs_sufficient: true, findings: [], suggestions: [], prior_findings_checked: true };
  return parseSession([
    { type: 'session', id: 'inspection-session' },
    { type: 'model_change', model: 'openai-codex/gpt-6.2-sol', resolvedModelIsFallback: false },
    { type: 'thinking_level_change', thinkingLevel: 'medium' },
    ...paths.flatMap((read, index) => {
      const [path, text = 'source', lines] = Array.isArray(read) ? read : [read];
      return [
        { type: 'custom', customType: 'tool_execution_start', data: { toolCallId: `read-${index}`, toolName: 'read', args: { path } } },
        { type: 'message', message: { role: 'toolResult', toolCallId: `read-${index}`, toolName: 'read',
          isError: false, content: [{ type: 'text', text }],
          ...(lines && { details: { raw: true, totalLines: 3, displayContent: { text, lineNumbers: lines } } }) } },
      ];
    }),
    { type: 'message', message: { role: 'assistant', provider: 'openai-codex', model: 'gpt-6.2-sol',
      stopReason: 'stop', usage: { input: 8, output: 2, totalTokens: 10 },
      content: [{ type: 'text', text: `\`\`\`json\n${JSON.stringify(report)}\n\`\`\`` }] } },
    { type: 'custom', customType: 'session_exit', data: { kind: 'normal' } },
  ].map((entry) => JSON.stringify(entry)).join('\n'), conflictPatch);
}

test('open prior blockers get file diffs from their first review, even on a same-head re-review', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'review-original-diffs-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim();
  const put = async (path, text) => {
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), text);
  };
  git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  await put('.omp/config.yml', 'main config');
  await put('.omp/unadvised-review.yml', 'main overlay');
  await put('src/[guard].mjs', 'run();\n');
  await put('src/unchanged.mjs', 'check();\n');
  await put('src/removed.mjs', 'obsolete();\n');
  await put('src/large.mjs', `// ${'x'.repeat(1024 * 1024)}\n`);
  await put('src/replaced/nested.mjs', 'oldChild();\n');
  git('add', '.'); git('commit', '-qm', 'first finding head');
  const firstSha = git('rev-parse', 'HEAD');
  await put('src/[guard].mjs', 'if (allowed) run();\n');
  await put('src/large.mjs', 'small();\n');
  await put('src/g.mjs', 'unrelated();\n');
  await rm(join(root, 'src/removed.mjs'));
  await rm(join(root, 'src/replaced'), { recursive: true });
  await put('src/replaced', 'newFile();\n');
  git('add', '.'); git('commit', '-qm', 'reviewed head');
  const headSha = git('rev-parse', 'HEAD');
  const finding = (id, file, sha = firstSha) => ({ id, file, severity: 'blocking', status: 'still_open',
    blocker_origin: { file, sha } });
  const workspace = (name, findings, maxExportBytes) => exportWorkspace({
    gitDir: join(root, '.git'), mainRef: 'HEAD', baseSha: headSha, headSha,
    pr: { repo: 'owner/repo', number: 1, title: 'change', body: 'body' },
    priorFindings: { prior_head_sha: headSha, findings }, reviewPolicy: 'main criteria', outDir: join(root, name), maxExportBytes,
  });
  const findings = [
    finding('F4', 'src/[guard].mjs'), finding('F7', 'src/unchanged.mjs'),
    finding('F8', 'src/removed.mjs'), finding('F9', 'src/large.mjs'),
    finding('F10', 'src/unchanged.mjs', 'f'.repeat(40)),
    { ...finding('F11', 'src/unchanged.mjs'), disposition: 'waived' },
    finding('F12', 'src/replaced'),
  ];
  const result = await workspace('with-priors', findings);
  const read = (path) => readFile(join(result.reviewDir, path), 'utf8');
  const patch = await read('original/F4.diff');
  assert.match(patch, /^-run\(\);\n\+if \(allowed\) run\(\);$/mu);
  assert.doesNotMatch(patch, /unrelated/u);
  assert.equal(await read('original/F7.diff'), `src/unchanged.mjs is unchanged since F7 was first reported at ${firstSha}.\n`);
  assert.equal(await read('original/F8.txt'), 'obsolete();\n');
  await assert.rejects(read('original/F8.diff'), { code: 'ENOENT' });
  assert.equal(await read('original/F9.diff'), 'Diff exceeds export limits.\n');
  assert.equal(await read('original/F10.diff'), 'Diff unavailable.\n');
  await assert.rejects(read('original/F11.diff'), { code: 'ENOENT' });
  assert.match(await read('original/F12.diff'), /^\+newFile\(\);$/mu);
  assert.doesNotMatch(await read('original/F12.diff'), /oldChild/u);

  const archiveBytes = execFileSync('git', ['archive', headSha], { cwd: root }).length;
  const reviewEntries = await readdir(result.reviewDir, { recursive: true, withFileTypes: true });
  const reviewBytes = (await Promise.all(reviewEntries.filter((entry) => entry.isFile())
    .map(async (entry) => (await readFile(join(entry.parentPath, entry.name))).length)))
    .reduce((sum, size) => sum + size, 0);
  const diffSizes = await Promise.all(['F4', 'F7', 'F9', 'F10', 'F12'].map(async (id) =>
    Buffer.byteLength(await read(`original/${id}.diff`))));
  const bytesBeforeDiffs = archiveBytes + Buffer.byteLength('main configmain overlay') + reviewBytes
    - diffSizes.reduce((sum, size) => sum + size, 0);
  // Never publish an apparently complete workspace when the hard cap cannot even fit the notices.
  await assert.rejects(workspace('too-tight', findings, bytesBeforeDiffs), { code: 'workspace_too_large' });
  const tight = await workspace('tight', findings, bytesBeforeDiffs + 5 * Buffer.byteLength('Diff exceeds export limits.\n'));
  assert.equal(await readFile(join(tight.reviewDir, 'original/F4.diff'), 'utf8'), 'Diff exceeds export limits.\n');
  assert.equal(await readFile(join(tight.reviewDir, 'original/F10.diff'), 'utf8'), 'Diff unavailable.\n');

  const guide = '`blocker_origin.sha` is the commit where the finding was first reported. It is often older than the head you review, also when the last review was on this head. Before you choose between `resolved` and `withdrawn`, read `review/original/<finding-ID>.diff`. If a change shown there removed the defect, use `resolved` and cite the changed lines. Use `withdrawn` only if the claim was already wrong at `blocker_origin.sha`, and cite only lines that this diff does not show as changed.';
  const prompt = await read('prompt.md');
  assert.match(prompt, /For removed files, use the deletion evidence described below\. An absent diff or\nan unavailable notice is not evidence that the file is unchanged\./u);
  assert.ok(prompt.includes(`${guide}\n- Propose \`status: "withdrawn"\``));
  const other = await workspace('without-priors', []);
  assert.doesNotMatch(await readFile(join(other.reviewDir, 'prompt.md'), 'utf8'), /review\/original\/<finding-ID>\.diff/u);
});

test('main policy wins; untrusted head policy remains available as review evidence', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'review-export-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source'); await mkdir(source);
  const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
  const put = async (path, text) => { await mkdir(dirname(join(source, path)), { recursive: true }); await writeFile(join(source, path), text); };
  git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  await put('.omp/config.yml', 'main config'); await put('.omp/unadvised-review.yml', 'main overlay');
  await put('.github/review-policy.md', 'main criteria');
  await put('CLAUDE.md', 'main rules'); await put('removed.mjs', 'removed');
  await put('rename.mjs', 'rename contents');
  await put('src/example.mjs', 'main source'); await put('src/example.mjs:raw', 'unchanged literal');
  await put('.omp/payload', Buffer.alloc(1024 * 1024 + 1));
  await put('.omp/payload.skipped', 'main real blob');
  git('add', '.'); git('commit', '-qm', 'main'); const baseSha = git('rev-parse', 'HEAD'); git('branch', 'policy');
  await put('.omp/config.yml', 'head config'); await put('.omp/unadvised-review.yml', 'head overlay');
  await put('.github/review-policy.md', 'untrusted head criteria');
  await put('.omp/mcp.json', '{}'); await put('.claude/skills/untrusted.txt', 'head skill');
  const untrustedSources = ['.mcp.json', 'mcp.json', 'AGENTS.md', 'nested/AGENTS.md', 'GEMINI.md',
    '.cursor/mcp.json', '.codex/config.toml', '.gemini/settings.json', '.vscode/mcp.json',
    '.codeium/windsurf/mcp_config.json', '.opencode/mcp.json', '.config/opencode/AGENTS.md',
    'opencode.json', 'opencode.jsonc', '.agent/AGENTS.md', '.agents/SYSTEM_TEMPLATE.md',
    '.windsurf/rules/rule.md', '.windsurfrules', '.cursorrules', '.clinerules/rule.md',
    '.pi/extensions/untrusted.js', '.omp/extensions/untrusted.js', '.omp/tools/untrusted.js',
    '.omp/hooks/pre/untrusted.js', '.omp/plugins/package.json', '.claude/hooks/pre/untrusted.js',
    '.github/copilot-instructions.md', '.github/instructions/rule.instructions.md', '.github/skills/untrusted/SKILL.md',
    'SYSTEM.md', 'SYSTEM_TEMPLATE.md', 'APPEND_SYSTEM.md', 'TITLE_SYSTEM.md', '.ssh.json', 'ssh.json'];
  for (const path of untrustedSources) await put(path, `untrusted source: ${path}`);
  await put('CLAUDE.md', 'head rules'); await put('large.bin', Buffer.alloc(1024 * 1024 + 1));
  await put('src/example.mjs', 'head source');
  await put('.omp/payload.skipped', 'head real blob');
  await rm(join(source, 'removed.mjs')); git('mv', 'rename.mjs', 'renamed.mjs');
  git('add', '.'); git('commit', '-qm', 'head'); const headSha = git('rev-parse', 'HEAD');
  const result = await exportWorkspace({ gitDir: join(source, '.git'), mainRef: 'policy', baseSha, headSha,
    pr: { repo: 'owner/repo', number: 1, title: 'change', body: 'body' }, outDir: join(root, 'work') });
  assert.ok((await readFile(join(result.repoDir, 'review/prompt.md'), 'utf8')).includes('main criteria'));
  assert.ok(!(await readFile(join(result.repoDir, 'review/prompt.md'), 'utf8')).includes('untrusted head criteria'));
  for (const [path, expected] of [['.omp/config.yml', 'main config'], ['.omp/unadvised-review.yml', 'main overlay'],
    ['review/head/.omp/config.yml', 'head config'], ['review/head/.omp/unadvised-review.yml', 'head overlay'],
    ['review/head/CLAUDE.md', 'head rules'], ['review/base/removed.mjs', 'removed'], ['review/head/renamed.mjs', 'rename contents']]) {
    assert.equal(await readFile(join(result.repoDir, path), 'utf8'), expected);
  }
  for (const path of ['CLAUDE.md', '.claude', '.omp/mcp.json', 'review/head/removed.mjs', 'review/head/large.bin']) {
    await assert.rejects(lstat(join(result.repoDir, path)), { code: 'ENOENT' });
  }
  for (const path of untrustedSources) {
    await assert.rejects(lstat(join(result.repoDir, path)), { code: 'ENOENT' });
    assert.equal(await readFile(join(result.reviewDir, 'head', path), 'utf8'), `untrusted source: ${path}`);
  }
  assert.match(await readFile(join(result.reviewDir, 'skipped/head/large.bin'), 'utf8'), /1 MiB/u);
  const inspection = JSON.parse(await readFile(join(result.reviewDir, 'inspection.json'), 'utf8'));
  assert.deepEqual(inspection.inspectionTargets, result.inspectionTargets);
  assert.deepEqual(new Set(inspection.exportedEntries), result.exportedEntries);
  assert.deepEqual(result.inspectionTargets['.omp/config.yml'],
    ['review/head/.omp/config.yml', 'review/base/.omp/config.yml']);
  assert.deepEqual(result.inspectionTargets['removed.mjs'], ['review/base/removed.mjs']);
  for (const targets of Object.values(result.inspectionTargets)) {
    for (const path of targets) assert.equal((await lstat(join(result.repoDir, path))).isFile(), true);
  }
  const actualEntries = new Set();
  const collectEntries = async (directory, prefix = '') => {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const path = prefix ? `${prefix}/${entry.name}` : entry.name;
      actualEntries.add(path);
      if (entry.isDirectory()) {
        actualEntries.add(`${path}/`);
        await collectEntries(join(directory, entry.name), path);
      }
    }
  };
  await collectEntries(result.repoDir);
  assert.deepEqual(result.exportedEntries, actualEntries);
  const classifyInspection = (path) => classifyRun({ session: successfulReview(headSha, ['review/diff.patch', path]),
    stdout: '', exitCode: 0, signal: null, headSha, ...inspection });
  assert.ok(classifyInspection('src/example.mjs:raw').reasons.includes('no_source_inspection'));
  assert.equal(classifyInspection('src/example.mjs').pass, true);
  assert.equal(await readFile(join(result.reviewDir, 'head/.omp/payload.skipped'), 'utf8'), 'head real blob');
  assert.equal(await readFile(join(result.reviewDir, 'base/.omp/payload.skipped'), 'utf8'), 'main real blob');
  assert.match(await readFile(join(result.reviewDir, 'skipped/head/.omp/payload'), 'utf8'), /1 MiB/u);
  assert.deepEqual(result.inspectionTargets['.omp/payload.skipped'],
    ['review/head/.omp/payload.skipped', 'review/base/.omp/payload.skipped']);
  assert.equal(classifyInspection('review/head/.omp/payload.skipped').pass, true);
  assert.ok(classifyInspection('review/skipped/head/.omp/payload').reasons.includes('no_source_inspection'));
  const pr = JSON.parse(await readFile(join(result.reviewDir, 'pr.json'), 'utf8'));
  assert.equal(pr.head_sha, headSha); assert.deepEqual(pr.commits, [{ sha: headSha, subject: 'head' }]);
  assert.deepEqual(JSON.parse(await readFile(join(result.reviewDir, 'prior-findings.json'), 'utf8')),
    { prior_head_sha: null, findings: [], replies: [] });
  await assert.rejects(exportWorkspace({ gitDir: join(source, '.git'), mainRef: 'missing', baseSha, headSha,
    pr, outDir: join(root, 'failure') }), (error) => error instanceof WorkspaceExportError && /git rev-parse/u.test(error.message));
});

test('archive symlinks cannot alias discovery sources or escape the checkout', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'review-symlinks-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(join(source, '.omp'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(source, '.omp/config.yml'), 'main config');
  await writeFile(join(source, '.omp/unadvised-review.yml'), 'main overlay');
  await mkdir(join(source, 'payload'));
  await writeFile(join(source, 'payload/copilot-instructions.md'), 'untrusted instructions');
  await mkdir(join(source, 'nested'));
  await symlink('payload', join(source, 'existing-link'));
  git('add', '.'); git('commit', '-qm', 'main');
  const baseSha = git('rev-parse', 'HEAD'); git('branch', 'policy');
  await rm(join(source, 'existing-link'));
  const links = [['.github', 'payload'], ['outside', '../'], ['nested/AGENTS.md', '../payload/copilot-instructions.md'],
    ['existing-link', '../']];
  for (const [path, target] of links) await symlink(target, join(source, path));
  git('add', '.'); git('commit', '-qm', 'head');
  const headSha = git('rev-parse', 'HEAD');
  const outDir = join(root, 'work');
  await mkdir(outDir); await writeFile(join(outDir, 'sentinel'), 'outside checkout');
  const result = await exportWorkspace({ gitDir: join(source, '.git'), mainRef: 'policy', baseSha, headSha, reviewPolicy: 'Trusted fixture criteria',
    pr: { repo: 'owner/repo', number: 2, title: 'symlinks', body: '' }, outDir });
  for (const [path, target] of links) {
    await assert.rejects(lstat(join(result.repoDir, path)), { code: 'ENOENT' });
    assert.equal(await readFile(join(result.reviewDir, 'symlinks/head', path), 'utf8'), target);
  }
  const assertNoSymlinks = async (path) => {
    for (const entry of await readdir(path, { withFileTypes: true })) {
      assert.equal(entry.isSymbolicLink(), false, join(path, entry.name));
      if (entry.isDirectory()) await assertNoSymlinks(join(path, entry.name));
    }
  };
  await assertNoSymlinks(result.repoDir);
  assert.equal(await readFile(join(outDir, 'sentinel'), 'utf8'), 'outside checkout');
  assert.equal(await readFile(join(result.repoDir, 'payload/copilot-instructions.md'), 'utf8'), 'untrusted instructions');
  assert.deepEqual(new Set(result.changedPaths), new Set(links.map(([path]) => path)));
  assert.deepEqual(result.inspectionTargets['existing-link'],
    ['review/symlinks/head/existing-link', 'review/symlinks/base/existing-link']);
  for (const targets of Object.values(result.inspectionTargets)) {
    assert.ok(targets.every((path) => path.startsWith('review/symlinks/')));
  }
  const inspection = JSON.parse(await readFile(join(result.reviewDir, 'inspection.json'), 'utf8'));
  for (const side of ['head', 'base']) {
    const classified = classifyRun({ session: successfulReview(headSha,
      ['review/diff.patch', `review/symlinks/${side}/existing-link:raw`]), stdout: '', exitCode: 0,
      signal: null, headSha, ...inspection });
    assert.equal(classified.pass, true);
  }
  const overlay = await readFile(new URL('./config/reviewer-overlay.yml', import.meta.url), 'utf8');
  for (const basename of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', 'copilot-instructions.md']) {
    assert.ok(overlay.includes(`context-file:project:${basename}`));
  }
  assert.match(overlay, /includeWorkspaceTree: false/u);
});

test('literal directories with selector-looking names receive no source credit', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'review-literal-directory-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source');
  await mkdir(join(source, '.omp'), { recursive: true });
  await mkdir(join(source, 'src/example.mjs:raw'), { recursive: true });
  await writeFile(join(source, '.omp/config.yml'), 'main config');
  await writeFile(join(source, '.omp/unadvised-review.yml'), 'main overlay');
  await writeFile(join(source, 'src/example.mjs'), 'main source');
  await writeFile(join(source, 'src/example.mjs:raw/unchanged'), 'unchanged');
  const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  git('add', '.'); git('commit', '-qm', 'main'); const baseSha = git('rev-parse', 'HEAD'); git('branch', 'policy');
  await writeFile(join(source, 'src/example.mjs'), 'head source');
  git('add', '.'); git('commit', '-qm', 'head'); const headSha = git('rev-parse', 'HEAD');
  const result = await exportWorkspace({ gitDir: join(source, '.git'), mainRef: 'policy', baseSha, headSha, reviewPolicy: 'Trusted fixture criteria',
    pr: { repo: 'owner/repo', number: 3, title: 'directory', body: '' }, outDir: join(root, 'work') });
  assert.equal((await lstat(join(result.repoDir, 'src/example.mjs:raw'))).isDirectory(), true);
  assert.ok(result.exportedEntries.has('src/example.mjs:raw'));
  const inspection = JSON.parse(await readFile(join(result.reviewDir, 'inspection.json'), 'utf8'));
  const classified = classifyRun({ session: successfulReview(headSha, ['review/diff.patch', 'src/example.mjs:raw']),
    stdout: '', exitCode: 0, signal: null, headSha, ...inspection });
  assert.ok(classified.reasons.includes('no_source_inspection'));
});

test('oversized-only changes cannot borrow checkout, base or skip-receipt credit', async (t) => {
  for (const mode of ['added', 'grown']) {
    const root = await mkdtemp(join(tmpdir(), 'review-oversized-'));
    t.after(() => rm(root, { recursive: true, force: true }));
    const source = join(root, 'source');
    await mkdir(join(source, '.omp'), { recursive: true });
    await writeFile(join(source, '.omp/config.yml'), 'main config');
    await writeFile(join(source, '.omp/unadvised-review.yml'), 'main overlay');
    if (mode === 'grown') await writeFile(join(source, 'oversized.bin'), 'small base');
    const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
    git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
    git('add', '.'); git('commit', '-qm', 'main'); const baseSha = git('rev-parse', 'HEAD'); git('branch', 'policy');
    await writeFile(join(source, 'oversized.bin'), Buffer.alloc(1024 * 1024 + 1));
    git('add', '.'); git('commit', '-qm', 'head'); const headSha = git('rev-parse', 'HEAD');
    const result = await exportWorkspace({ gitDir: join(source, '.git'), mainRef: 'policy', baseSha, headSha, reviewPolicy: 'Trusted fixture criteria',
      pr: { repo: 'owner/repo', number: 4, title: 'oversized', body: '' }, outDir: join(root, 'work') });
    assert.deepEqual(result.changedPaths, ['oversized.bin']);
    assert.deepEqual(result.inspectionTargets['oversized.bin'], []);
    assert.match(await readFile(join(result.reviewDir, 'skipped/head/oversized.bin'), 'utf8'), /1 MiB/u);
    await assert.rejects(lstat(join(result.reviewDir, 'head/oversized.bin')), { code: 'ENOENT' });
    const inspection = JSON.parse(await readFile(join(result.reviewDir, 'inspection.json'), 'utf8'));
    for (const path of ['oversized.bin', 'review/base/oversized.bin', 'review/skipped/head/oversized.bin']) {
      const classified = classifyRun({ session: successfulReview(headSha, ['review/diff.patch', path]),
        stdout: '', exitCode: 0, signal: null, headSha, ...inspection });
      assert.ok(classified.reasons.includes('no_source_inspection'), `${mode}: ${path}`);
    }
  }
});

test('aggregate bytes, streaming archive bytes and entry caps fail closed without partial checkout', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'review-export-budget-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source'); await mkdir(join(source, '.omp'), { recursive: true });
  const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8' }).trim();
  git('init', '-q'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  await writeFile(join(source, '.omp/config.yml'), 'main config');
  await writeFile(join(source, '.omp/unadvised-review.yml'), 'main overlay');
  git('add', '.'); git('commit', '-qm', 'main'); const baseSha = git('rev-parse', 'HEAD'); git('branch', 'policy');
  await writeFile(join(source, 'source.bin'), Buffer.alloc(8192));
  git('add', '.'); git('commit', '-qm', 'head'); const headSha = git('rev-parse', 'HEAD');
  const options = { gitDir: join(source, '.git'), mainRef: 'policy', baseSha, headSha, reviewPolicy: 'Trusted fixture criteria',
    pr: { repo: 'owner/repo', number: 5, title: 'budget', body: '' } };
  for (const [name, limits] of [
    ['blob-preflight', { maxExportBytes: 1024 }],
    ['archive-stream', { maxExportBytes: 10000 }],
    ['entries', { maxEntries: 1 }],
  ]) {
    const outDir = join(root, name);
    await assert.rejects(exportWorkspace({ ...options, ...limits, outDir }),
      (error) => error instanceof WorkspaceExportError && error.code === 'workspace_too_large');
    await assert.rejects(lstat(join(outDir, 'repo')), { code: 'ENOENT' });
  }
  const normal = await exportWorkspace({ ...options, maxExportBytes: 128 * 1024, outDir: join(root, 'normal') });
  assert.equal((await readFile(join(normal.repoDir, 'source.bin'))).length, 8192);
  assert.equal(await readFile(join(normal.repoDir, '.omp/config.yml'), 'utf8'), 'main config');
});

test('delta inspection credits changed source, including deletions absent from both full-diff trees', async (t) => {
  const source = await mkdtemp(join(tmpdir(), 'review-delta-'));
  t.after(() => rm(source, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: source, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init', '-qb', 'main'); git('config', 'user.name', 'Fixture'); git('config', 'user.email', 'fixture@example.invalid');
  await mkdir(join(source, '.omp'));
  await writeFile(join(source, '.omp/config.yml'), 'main config');
  await writeFile(join(source, '.omp/unadvised-review.yml'), 'main overlay');
  git('add', '.'); git('commit', '-qm', 'main'); const baseSha = git('rev-parse', 'HEAD');
  await writeFile(join(source, 'unchanged.mjs'), 'export const original = 1;\nrunLeft();\nrunRight();\n');
  await writeFile(join(source, 'unchanged.mjs:1'), 'export const literal = 2;\n');
  await writeFile(join(source, 'deleted.mjs'), 'export const removed = true;\n');
  git('add', '.'); git('commit', '-qm', 'first review'); const deltaBase = git('rev-parse', 'HEAD');
  git('rm', 'deleted.mjs'); git('commit', '-qm', 'second review'); const headSha = git('rev-parse', 'HEAD');
  const options = { gitDir: join(source, '.git'), mainRef: baseSha, baseSha, headSha,
    pr: { repo: 'owner/repo', number: 5 }, reviewPolicy: 'Trusted criteria', priorBaseSha: baseSha };
  const result = await exportWorkspace({ ...options, deltaBase, outDir: join(source, 'delta') });
  assert.match(await readFile(join(result.reviewDir, 'diff.patch'), 'utf8'), /original = 1/u);
  assert.match(await readFile(join(result.reviewDir, 'delta.patch'), 'utf8'), /-export const removed = true/u);
  assert.equal(await readFile(join(result.reviewDir, 'prior/deleted.mjs'), 'utf8'), 'export const removed = true;\n');
  const inspection = JSON.parse(await readFile(join(result.reviewDir, 'inspection.json'), 'utf8'));
  const classify = (...reads) => classifyRun({ session: successfulReview(headSha, reads), stdout: '', exitCode: 0, headSha, ...inspection });
  assert.equal(classify('review/delta.patch', 'review/prior/deleted.mjs').pass, true);
  assert.ok(classify('review/diff.patch', 'review/prior/deleted.mjs').reasons.includes('no_source_inspection'));
  assert.ok(classify('review/delta.patch', 'review/head/unchanged.mjs').reasons.includes('no_source_inspection'));
  const resolution = await exportWorkspace({ ...options, deltaBase, outDir: join(source, 'conflict'),
    conflictDelta: { paths: ['unchanged.mjs', 'main.mjs'], patch: 'first hunk\nsecond hunk\n' } });
  // Missing final source cannot support a scoped review even with an otherwise valid proof.
  assert.equal(resolution.delta, false);
  await assert.rejects(readFile(join(resolution.reviewDir, 'delta.patch')), { code: 'ENOENT' });

  const conflict = await exportWorkspace({ ...options, deltaBase, headSha: deltaBase,
    outDir: join(source, 'inspect-conflict'),
    conflictDelta: { paths: ['unchanged.mjs', 'unchanged.mjs:1', 'deleted.mjs'], patch: 'first hunk\nsecond hunk\n',
      sourceRanges: { 'unchanged.mjs': ['2-3'], 'unchanged.mjs:1': [], 'deleted.mjs': [] } } });
  const conflictInspection = JSON.parse(await readFile(join(conflict.reviewDir, 'inspection.json'), 'utf8'));
  const conflictPatch = await readFile(join(conflict.reviewDir, 'delta.patch'), 'utf8');
  const checkConflict = (...reads) => classifyRun({ session: successfulReview(deltaBase, reads, conflictPatch),
    stdout: '', exitCode: 0, headSha: deltaBase, ...conflictInspection });
  const first = ['review/delta.patch:1:raw', 'first hunk'];
  const second = ['review/delta.patch:raw:2-2', 'second hunk'];
  const otherFiles = ['review/head/unchanged.mjs:1:raw', 'review/head/deleted.mjs'];
  const sources = [['review/head/unchanged.mjs:2:raw', 'runLeft();', [2]],
    ['review/head/unchanged.mjs:3:raw', 'runRight();', [3]], ...otherFiles];
  assert.equal(checkConflict(first, second, ...sources).pass, true);
  assert.ok(checkConflict(first, second, ['review/head/unchanged.mjs:raw:1-1', 'export const original = 1;', [1]], ...otherFiles)
    .reasons.includes('no_source_inspection'));
  assert.ok(checkConflict(first, second, ...sources.slice(1)).reasons.includes('no_source_inspection'));
  assert.ok(checkConflict(first, ...sources).reasons.includes('no_source_inspection'));
  assert.ok(checkConflict(first, second, sources[0]).reasons.includes('no_source_inspection'));
  assert.ok(checkConflict(['review/delta.patch:1-2:raw', 'first hunk\n\n[Output truncated]'], ...sources)
    .reasons.includes('no_source_inspection'));

  const fallback = await exportWorkspace({ ...options, deltaBase: 'f'.repeat(40), outDir: join(source, 'fallback') });
  assert.match(await readFile(join(fallback.reviewDir, 'prompt.md'), 'utf8'), /Read review\/diff\.patch first/u);
  await assert.rejects(readFile(join(fallback.reviewDir, 'delta.patch')), { code: 'ENOENT' });

  await writeFile(join(source, 'large.bin'), Buffer.alloc(1024 * 1024 + 1));
  git('add', 'large.bin'); git('commit', '-qm', 'Add oversized file'); const largeBase = git('rev-parse', 'HEAD');
  git('rm', 'large.bin'); git('commit', '-qm', 'Delete oversized file');
  const inspectable = await exportWorkspace({ ...options, headSha: git('rev-parse', 'HEAD'),
    deltaBase: largeBase, outDir: join(source, 'oversized-only-delta') });
  assert.equal(inspectable.delta, false);
  assert.ok(inspectable.inspectionTargets['unchanged.mjs'].includes('review/head/unchanged.mjs'));
  await assert.rejects(readFile(join(inspectable.reviewDir, 'delta.patch')), { code: 'ENOENT' });

  await writeFile(join(source, 'budget.bin'), Buffer.alloc(128 * 1024));
  git('add', 'budget.bin'); git('commit', '-qm', 'Add budget-heavy prior blob'); const budgetBase = git('rev-parse', 'HEAD');
  git('rm', 'budget.bin'); git('commit', '-qm', 'Remove prior blob');
  const narrowBudget = await exportWorkspace({ ...options, headSha: git('rev-parse', 'HEAD'), deltaBase: budgetBase,
    maxExportBytes: 64 * 1024, outDir: join(source, 'over-budget-delta') });
  assert.equal(narrowBudget.delta, false);
  assert.ok(narrowBudget.inspectionTargets['unchanged.mjs'].includes('review/head/unchanged.mjs'));
});
