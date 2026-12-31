import { executeProcess, SubprocessOutputLimitError } from './subprocess.mjs';
import { mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { resolve, dirname } from 'node:path';
import { buildPrompt } from './prompt.mjs';
import { Transform, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

const MAX_FILE_BYTES = 1024 * 1024;
const DIFF_TOO_LARGE = 'Diff exceeds export limits.\n';

export class WorkspaceExportError extends Error {
  constructor(command, cause) {
    super(`Workspace export failed: ${command}`, { cause });
    this.name = 'WorkspaceExportError';
    this.code = cause?.code === 'workspace_too_large' || cause?.code === 'subprocess_output_limit' ? 'workspace_too_large'
      : cause?.code === 'mirror_timeout' || cause?.message === 'mirror_timeout' ? 'mirror_timeout' : 'workspace_export_failed';
  }
}

function gitEnvironment() {
  return { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '2',
    GIT_CONFIG_KEY_0: 'http.lowSpeedLimit', GIT_CONFIG_VALUE_0: '1000',
    GIT_CONFIG_KEY_1: 'http.lowSpeedTime', GIT_CONFIG_VALUE_1: '30' };
}
async function run(command, args, options = {}) {
  return (await executeProcess(command, args, { ...options, timeout: 30000, encoding: 'buffer', env: gitEnvironment() })).stdout;
}

async function inspectExportTree(gitDir, headSha, maxExportBytes, maxEntries) {
  let pending = ''; let count = 0; let size = 0; const paths = [];
  const decoder = new StringDecoder('utf8');
  const sink = new Writable({ write(chunk, encoding, callback) {
    try {
      pending += decoder.write(chunk);
      let end;
      while ((end = pending.indexOf('\0')) !== -1) {
        const entry = pending.slice(0, end); pending = pending.slice(end + 1);
        const tab = entry.indexOf('\t');
        const fields = entry.slice(0, tab).trim().split(/\s+/u);
        count++;
        if (fields[1] === 'blob') size += Number(fields[3]);
        if (count > maxEntries) throw Object.assign(new Error(`Workspace exceeds ${maxEntries} entries`), { code: 'workspace_too_large' });
        if (size > maxExportBytes) throw new SubprocessOutputLimitError(maxExportBytes);
        if (fields[1] !== 'tree') paths.push(entry.slice(tab + 1));
      }
      callback();
    } catch (error) { callback(error); }
  } });
  await executeProcess('git', [`--git-dir=${resolve(gitDir)}`, 'ls-tree', '-r', '-t', '-l', '-z', headSha],
    { stdoutSink: sink, env: gitEnvironment() });
  return paths;
}

async function lookupOriginalFile(git, sha, file) {
  const output = await git('--literal-pathspecs', 'ls-tree', '--full-tree', '-lz', sha, '--', file);
  for (const entry of output.toString().split('\0')) {
    const tab = entry.indexOf('\t');
    if (tab < 0 || entry.slice(tab + 1) !== file) continue;
    const fields = entry.slice(0, tab).split(/ +/u);
    return fields[1] === 'tree' ? undefined : fields;
  }
}

async function originalDiff(gitDir, headSha, id, file, sha, limit) {
  if (!/^[0-9a-f]{40}$/u.test(sha ?? '')) return 'Diff unavailable.\n';
  try {
    // The literal exclusion keeps files from a former directory of this name out of the patch.
    const patch = await run('git', [`--git-dir=${resolve(gitDir)}`, 'diff', '--no-color', '--no-ext-diff',
      '--no-textconv', '--no-renames', sha, headSha, '--', `:(top,literal)${file}`, `:(top,exclude,literal)${file}/`],
      { maxBuffer: limit });
    const content = patch.length ? patch : `${file.replace(/[\r\n]/gu, ' ')} is unchanged since ${id} was first reported at ${sha}.\n`;
    return Buffer.byteLength(content) <= limit ? content : DIFF_TOO_LARGE;
  } catch (error) {
    return error.code === 'subprocess_output_limit' ? DIFF_TOO_LARGE : 'Diff unavailable.\n';
  }
}

async function streamArchive(gitDir, headSha, repoDir, budget) {
  const controller = new AbortController();
  const pipe = new Transform({ transform(chunk, encoding, callback) {
    try { budget.take(chunk.length); callback(null, chunk); }
    catch (error) { callback(error); }
  } });
  const options = { signal: controller.signal, env: gitEnvironment() };
  const stop = (error) => { controller.abort(error); throw error; };
  // GNU tar otherwise exits at its zero-block end marker, before the producer closes
  // stdout. Consume through actual EOF so pipeline() observes a normal stdin finish.
  const extract = executeProcess('tar', ['-x', '--ignore-zeros', '-C', repoDir], { ...options, inputStream: pipe }).catch(stop);
  const archive = executeProcess('git', [`--git-dir=${resolve(gitDir)}`, 'archive', headSha],
    { ...options, stdoutSink: pipe, maxOutputBytes: budget.limit }).catch(stop);
  const results = await Promise.allSettled([archive, extract]);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) throw failure.reason;
}

// Discovery sources: omp://{context-files,mcp-config,config-usage,extension-loading,
// custom-tools,system-prompt-customization}.md. Strip at every tree depth so
// nested context cannot become trusted policy; retain blobs as review/head data.
function policyRoot(path) {
  const parts = path.split('/');
  const directories = new Set(['.omp', '.claude', '.codex', '.gemini', '.agent', '.agents',
    '.cursor', '.windsurf', '.clinerules', '.vscode', '.codeium', '.opencode', '.pi']);
  for (let index = 0; index < parts.length; index++) {
    if (directories.has(parts[index])) return parts.slice(0, index + 1).join('/');
    if (parts[index] === '.github' && ['copilot-instructions.md', 'instructions', 'skills'].includes(parts[index + 1])) {
      return parts.slice(0, index + 2).join('/');
    }
    if (parts[index] === '.config' && parts[index + 1] === 'opencode') return parts.slice(0, index + 2).join('/');
  }
  const name = parts.at(-1).toLowerCase();
  if (['agents.md', 'claude.md', 'gemini.md', 'system.md', 'system_template.md', 'append_system.md',
    'title_system.md', 'mcp.json', '.mcp.json', 'opencode.json', 'opencode.jsonc', '.cursorrules',
    '.windsurfrules', '.clinerules', 'ssh.json', '.ssh.json'].includes(name)) return path;
  return null;
}

async function walkCheckout(root, visit, prefix = '') {
  for (const entry of await readdir(resolve(root, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${entry.name}` : entry.name;
    await visit(path, entry);
    if (entry.isDirectory()) await walkCheckout(root, visit, path);
  }
}

export async function exportWorkspace(options) {
  let ownsCheckout = false;
  try { return await exportWorkspaceData(options, () => { ownsCheckout = true; }); }
  catch (cause) {
    if (ownsCheckout) await rm(resolve(options.outDir, 'repo'), { recursive: true, force: true });
    const error = cause instanceof WorkspaceExportError ? cause : new WorkspaceExportError('git workspace export', cause);
    if (ownsCheckout && options.deltaBase && error.code === 'workspace_too_large') {
      return exportWorkspace({ ...options, deltaBase: undefined, conflictDelta: undefined });
    }
    throw error;
  }
}

async function exportWorkspaceData({ gitDir, mainRef, baseSha, headSha, pr, priorFindings, replies, outDir,
  reviewPolicy, deltaBase, priorBaseSha, verifyPriorOnly, conflictDelta,
  maxExportBytes = 512 * 1024 * 1024, maxEntries = 200000 }, onCreated) {
  const budget = { limit: maxExportBytes, used: 0, take(bytes) {
    this.used += bytes;
    if (this.used > this.limit) throw new SubprocessOutputLimitError(this.limit);
  } };
  const git = async (...args) => {
    try { return await run('git', [`--git-dir=${resolve(gitDir)}`, ...args]); }
    catch (cause) { throw new WorkspaceExportError(`git ${args.join(' ')}`, cause); }
  };
  for (const sha of [baseSha, headSha]) {
    if (!/^[0-9a-f]{40}$/u.test(sha)) throw new WorkspaceExportError('git archive/diff (invalid SHA)');
  }
  const mainSha = (await git('rev-parse', '--verify', `${mainRef}^{commit}`)).toString().trim();
  const repoDir = resolve(outDir, 'repo');
  const headPaths = await inspectExportTree(gitDir, headSha, maxExportBytes, maxEntries);
  await mkdir(resolve(outDir), { recursive: true });
  await mkdir(repoDir);
  onCreated();
  try { await streamArchive(gitDir, headSha, repoDir, budget); }
  catch (cause) { throw new WorkspaceExportError(`git archive ${headSha} | tar -x`, cause); }
  const symlinkPaths = new Set();
  // Dirents never follow a link, including links to directories outside repo.
  await walkCheckout(repoDir, async (path, entry) => {
    if (entry.isSymbolicLink()) {
      symlinkPaths.add(path);
      await rm(resolve(repoDir, path));
    }
  });
  const strippedPaths = headPaths.filter((path) => policyRoot(path));
  const roots = new Set(strippedPaths.map(policyRoot));
  roots.add('review');
  for (const path of roots) await rm(resolve(repoDir, path), { recursive: true, force: true });
  const checkoutFiles = new Set();
  await walkCheckout(repoDir, async (path, entry) => {
    if (entry.isFile()) checkoutFiles.add(path);
  });
  await mkdir(resolve(repoDir, '.omp'));
  for (const path of ['.omp/config.yml', '.omp/unadvised-review.yml']) {
    try {
      const content = await git('show', `${mainSha}:${path}`);
      budget.take(content.length);
      await writeFile(resolve(repoDir, path), content, { flag: 'wx' });
    }
    catch (cause) { throw new WorkspaceExportError(`git show ${mainSha}:${path} | exclusive policy write`, cause); }
  }
  const trustedPolicyPaths = new Set(['.omp', '.omp/config.yml', '.omp/unadvised-review.yml']);
  await walkCheckout(repoDir, async (path, entry) => {
    if (entry.isSymbolicLink() || (policyRoot(path) && !trustedPolicyPaths.has(path))) {
      throw new WorkspaceExportError(`git archive (unsafe checkout path ${path})`);
    }
  });
  const reviewDir = resolve(repoDir, 'review');
  await mkdir(reviewDir);
  const put = async (path, content) => {
    const target = resolve(reviewDir, path);
    if (!target.startsWith(`${reviewDir}/`)) throw new WorkspaceExportError('git diff (unsafe path)');
    budget.take(Buffer.byteLength(content));
    await mkdir(dirname(target), { recursive: true });
    try { await writeFile(target, content, { flag: 'wx' }); }
    catch (cause) { throw new WorkspaceExportError(`git archive (exclusive export write ${path})`, cause); }
  };
  const range = `${baseSha}..${headSha}`;
  await put('diff.patch', await git('diff', '--no-color', '--find-renames', range));
  const changedPaths = async (revisions) => (await git('diff', '--name-only', '--no-renames', '-z', revisions))
    .toString().split('\0').filter(Boolean);
  let deltaPaths;
  let deltaPatch;
  let contextPatch;
  if (conflictDelta) {
    deltaPaths = conflictDelta.paths;
    deltaPatch = Buffer.from(conflictDelta.patch);
  } else if (/^[0-9a-f]{40}$/u.test(deltaBase ?? '') && deltaBase !== headSha && /^[0-9a-f]{40}$/u.test(priorBaseSha ?? '')) {
    const revisions = `${deltaBase}..${headSha}`;
    // An unavailable prior object or optional delta that exceeds the budget
    // must not prevent a full review of the current head.
    try {
      const patch = await git('diff', '--no-color', '--no-ext-diff', '--no-textconv', '--find-renames', revisions);
      if (patch.length && patch.length <= budget.limit - budget.used) {
        // A head-to-head comparison misses changes in what the PR overwrites on
        // the base. Only exact base tree identity makes it safe to narrow.
        const sameBaseTree = priorBaseSha === baseSha
          || await git('rev-parse', `${priorBaseSha}^{tree}`, `${baseSha}^{tree}`).then((trees) => {
            const [priorTree, currentTree] = trees.toString().trim().split('\n');
            return priorTree === currentTree;
          });
        if (sameBaseTree) {
          const changed = await changedPaths(revisions);
          if (changed.length) {
            deltaPaths = changed;
            deltaPatch = patch;
          }
        } else {
          contextPatch = patch;
        }
      }
    } catch (error) {
      if (!(error instanceof WorkspaceExportError)) throw error;
    }
  }
  await put('commits.txt', await git('log', '--reverse', '--format=%H %s', range));
  await put('changed-files.txt', await git('diff', '--name-status', '--find-renames', range));
  await put('tree.txt', await git('ls-tree', '-r', '--name-only', headSha));
  // Without rename pairing, both the old and new names are exported on the available side.
  const paths = await changedPaths(range);
  const currentPaths = deltaPaths ? new Set([...paths, ...deltaPaths]) : paths;
  const allTargets = Object.fromEntries([...currentPaths].map((path) => [path, checkoutFiles.has(path) ? [path] : []]));
  const uninspectablePaths = new Set();
  const sides = [['head', headSha], ['base', baseSha]];
  if (deltaPaths && !conflictDelta) sides.push(['prior', deltaBase]);
  // An incorrectly attributed baseline finding may be outside the current diff.
  const blockers = (priorFindings?.findings ?? []).filter(({ severity }) => severity === 'blocking');
  const priorBlockerPaths = blockers.map(({ file }) => file);
  let headEntries;
  for (const [side, sha] of sides) {
    const exportPaths = side === 'prior' ? deltaPaths.filter((path) => !allTargets[path].length)
      : new Set([...currentPaths, ...priorBlockerPaths, ...(side === 'head' ? [...strippedPaths, ...symlinkPaths] : [])]);
    if (side === 'prior' && !exportPaths.length) continue;
    const tree = (await git('ls-tree', '-r', '-z', sha)).toString().split('\0').filter(Boolean);
    const blobs = new Map(tree.map((entry) => {
      const tab = entry.indexOf('\t');
      return [entry.slice(tab + 1), entry.slice(0, tab).split(' ')];
    }));
    if (side === 'head') headEntries = blobs;
    for (const path of exportPaths) {
      const entry = blobs.get(path);
      if (!entry) continue;
      if (entry[1] !== 'blob') {
        await put(`skipped/${side}/${path}`, 'Not a blob (submodule)\n');
        uninspectablePaths.add(path);
        continue;
      }
      if (entry[0] === '120000') {
        await put(`symlinks/${side}/${path}`, await git('cat-file', 'blob', entry[2]));
        if (Object.hasOwn(allTargets, path)) allTargets[path].push(`review/symlinks/${side}/${path}`);
        continue;
      }
      const size = Number((await git('cat-file', '-s', entry[2])).toString());
      if (size > MAX_FILE_BYTES) {
        await put(`skipped/${side}/${path}`, 'File exceeds 1 MiB\n');
        uninspectablePaths.add(path);
        continue;
      }
      await put(`${side}/${path}`, await git('cat-file', 'blob', entry[2]));
      if (Object.hasOwn(allTargets, path)) allTargets[path].push(`review/${side}/${path}`);
    }
  }
  const originalArtifactIds = [];
  const unknownOriginalSourceIds = [];
  const originalDiffs = [];
  for (const { id, file: currentFile, blocker_origin: origin, status, disposition } of blockers) {
    const file = origin?.file;
    const diffFile = file ?? currentFile;
    if (headEntries.has(diffFile) && status !== 'resolved' && !disposition && /^F[1-9]\d*$/u.test(id)) {
      originalDiffs.push({ id, file: diffFile, sha: origin?.sha, path: `original/${id}.diff` });
    }
    if (headEntries.has(file)) continue;
    if (!/^F[1-9]\d*$/u.test(id) || !/^[0-9a-f]{40}$/u.test(origin?.sha ?? '')
      || typeof file !== 'string' || file.includes('\0')
      || file.split('/').some((part) => !part || part === '.' || part === '..')) {
      unknownOriginalSourceIds.push(id);
      continue;
    }
    let content;
    try {
      let entry = await lookupOriginalFile(git, origin.sha, file);
      // A deletion finding may have cited the original review's base-side file.
      if (!entry && /^[0-9a-f]{40}$/u.test(origin.base_sha ?? '')) {
        if (origin.base_sha !== origin.sha) entry = await lookupOriginalFile(git, origin.base_sha, file);
        if (!entry) continue; // Both pinned sides prove absence.
      }
      if (entry?.[1] === 'blob' && ['100644', '100755'].includes(entry[0])
        && Number(entry[3]) <= Math.min(MAX_FILE_BYTES, budget.limit - budget.used)) {
        content = await git('cat-file', 'blob', entry[2]);
      }
    } catch (error) {
      if (!(error instanceof WorkspaceExportError)) throw error;
    }
    if (!content) {
      unknownOriginalSourceIds.push(id);
      continue;
    }
    const path = `original/${id}.txt`;
    await put(path, content);
    originalArtifactIds.push(id);
    if (!paths.length && !deltaPaths) (allTargets[file] ??= []).push(`review/${path}`);
  }
  // Oversized or unsupported changed sources cannot borrow credit from a
  // checkout copy, another side, or a generated skip receipt.
  for (const path of uninspectablePaths) {
    if (Object.hasOwn(allTargets, path)) allTargets[path] = [];
  }
  const hasTargets = (path) => allTargets[path].length > 0;
  const delta = (conflictDelta
    ? deltaPaths.every((path) => allTargets[path].includes(`review/head/${path}`))
    : deltaPaths?.some(hasTargets) === true) && deltaPatch.length <= budget.limit - budget.used;
  const conflictScope = delta && Boolean(conflictDelta);
  if (delta) await put('delta.patch', deltaPatch);
  const deltaContext = contextPatch !== undefined && contextPatch.length <= budget.limit - budget.used;
  if (deltaContext) await put('delta.patch', contextPatch);
  const inspectionPatch = delta ? 'review/delta.patch' : 'review/diff.patch';
  const inspectionTargets = deltaPaths
    ? Object.fromEntries((delta ? deltaPaths : paths).map((path) => [path, allTargets[path]]))
    : allTargets;
  const commits = (await git('log', '--reverse', '--format=%H%x00%s', range)).toString().trimEnd()
    .split('\n').filter(Boolean).map((line) => { const [sha, subject] = line.split('\0'); return { sha, subject }; });
  const prior = { prior_head_sha: priorFindings?.prior_head_sha ?? null,
    findings: priorFindings?.findings ?? [], replies: replies ?? [],
    ...(priorFindings?.advisories?.length && { advisories: priorFindings.advisories }) };
  await put('pr.json', JSON.stringify({ repo: pr.repo, number: pr.number, title: pr.title, body: pr.body,
    base_sha: baseSha, head_sha: headSha, commits }, null, 2));
  await put('prior-findings.json', JSON.stringify(prior, null, 2));
  // Standalone exports must use the same main revision, never a local/image policy.
  if (reviewPolicy === undefined) reviewPolicy = (await git('show', `${mainSha}:.github/review-policy.md`)).toString();
  await put('prompt.md', buildPrompt({ repo: pr.repo, pr, baseSha, headSha, commits,
    priorFindings: prior, replies: prior.replies, mainSha, reviewPolicy, delta, deltaContext, verifyPriorOnly, conflictScope }));
  const exportedEntries = new Set();
  await walkCheckout(repoDir, async (path, entry) => {
    exportedEntries.add(path);
    if (entry.isDirectory()) exportedEntries.add(`${path}/`);
  });
  exportedEntries.add('review/inspection.json');
  const inspection = () => JSON.stringify({ inspectionPatch, inspectionTargets,
    ...(conflictScope && { conflictPatchLines: conflictDelta.patch.replace(/\n$/u, '').split('\n').length,
      conflictSourceRanges: conflictDelta.sourceRanges }),
    exportedEntries: [...exportedEntries].sort() }, null, 2);
  let inspectionText = inspection();
  let selectedDiffs = 0;
  let available = budget.limit - budget.used - Buffer.byteLength(inspectionText);
  const inventoryBytes = (entry) => Buffer.byteLength(`    ${JSON.stringify(entry)},\n`);
  // Diffs are context only. Reserve their inventory entries and at least a
  // one-line notice per artifact before spending the remaining export budget.
  for (const { path } of originalDiffs) {
    const entry = `review/${path}`;
    const directory = 'review/original/';
    const bytes = inventoryBytes(entry) + DIFF_TOO_LARGE.length
      + (exportedEntries.has(directory) ? 0 : inventoryBytes(directory));
    if (bytes > available) break;
    available -= bytes;
    exportedEntries.add(directory);
    exportedEntries.add(entry);
    selectedDiffs++;
  }
  if (selectedDiffs) inspectionText = inspection();
  await put('inspection.json', inspectionText);
  for (let index = 0; index < selectedDiffs; index++) {
    const { id, file, sha, path } = originalDiffs[index];
    const remainingNotices = (selectedDiffs - index - 1) * DIFF_TOO_LARGE.length;
    const limit = Math.min(MAX_FILE_BYTES, budget.limit - budget.used - remainingNotices);
    await put(path, await originalDiff(gitDir, headSha, id, file, sha, limit));
  }
  return { repoDir, reviewDir, mainSha, commits, changedPaths: paths, inspectionTargets, exportedEntries,
    originalArtifactIds, unknownOriginalSourceIds, delta, conflictScope };
}
