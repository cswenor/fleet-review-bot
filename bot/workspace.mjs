import { executeProcess, SubprocessOutputLimitError } from './subprocess.mjs';
import { mkdir, writeFile, rm, readdir, mkdtemp, lstat, readFile, realpath } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, dirname } from 'node:path';
import { buildPrompt } from './prompt.mjs';
import { Transform, Writable } from 'node:stream';
import { StringDecoder } from 'node:string_decoder';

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

const MAX_EXPORT_BYTES = 512 * 1024 * 1024;
const MAX_EXPORT_ENTRIES = 200000;

async function inspectExportTree(gitDir, headSha, maxExportBytes, maxEntries, signal) {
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
    { stdoutSink: sink, env: gitEnvironment(), signal });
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

async function streamArchive(gitDir, headSha, repoDir, budget, signal) {
  const controller = new AbortController();
  const pipe = new Transform({ transform(chunk, encoding, callback) {
    try { budget.take(chunk.length); callback(null, chunk); }
    catch (error) { callback(error); }
  } });
  const options = { signal: signal ? AbortSignal.any([signal, controller.signal]) : controller.signal, env: gitEnvironment() };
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

async function materializeSource(gitDir, headSha, repoDir, headPaths, budget, signal) {
  try { await streamArchive(gitDir, headSha, repoDir, budget, signal); }
  catch (cause) { throw new WorkspaceExportError(`git archive ${headSha} | tar -x`, cause); }
  const symlinkPaths = new Set();
  // Dirents never follow a link, including links to directories outside repo.
  await walkCheckout(repoDir, async (path, entry) => {
    signal?.throwIfAborted();
    if (entry.isSymbolicLink()) {
      symlinkPaths.add(path);
      await rm(resolve(repoDir, path));
    }
  });
  const strippedPaths = headPaths.filter((path) => policyRoot(path));
  const roots = new Set(strippedPaths.map(policyRoot));
  roots.add('review');
  for (const path of roots) await rm(resolve(repoDir, path), { recursive: true, force: true });
  return { symlinkPaths, strippedPaths };
}

function exportBudget(limit) {
  return { limit, used: 0, take(bytes) {
    this.used += bytes;
    if (this.used > limit) throw new SubprocessOutputLimitError(limit);
  } };
}

export async function matchesRetainedSource({ gitDir, workRoot, retained, headSha, sourceHead, sourceBase, pr, repo, signal }) {
  // The runner mounts this workspace read-only. Retention may remove it,
  // but no fresh export will write to the same run directory.
  const prior = resolve(workRoot, retained, 'repo');
  let scratch;
  try {
    signal.throwIfAborted();
    if (await realpath(prior) !== prior) return false;
    const receiptPath = resolve(prior, 'review/pr.json');
    if (await realpath(receiptPath) !== receiptPath) return false;
    const receiptInfo = await lstat(receiptPath);
    if (!receiptInfo.isFile() || receiptInfo.size > MAX_EXPORT_BYTES) return false;
    const receipt = JSON.parse(await readFile(receiptPath, { signal }));
    if (receipt.head_sha !== sourceHead || receipt.base_sha !== sourceBase || receipt.number !== pr || receipt.repo !== repo) return false;
    const paths = await inspectExportTree(gitDir, headSha, MAX_EXPORT_BYTES, MAX_EXPORT_ENTRIES, signal);
    scratch = await mkdtemp(resolve(workRoot, '.carry-'));
    await materializeSource(gitDir, headSha, scratch, paths, exportBudget(MAX_EXPORT_BYTES), signal);
    const currentBytes = exportBudget(MAX_EXPORT_BYTES), priorBytes = exportBudget(MAX_EXPORT_BYTES);
    let entries = 0;
    async function digest(path, bytes) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(path, { signal })) {
        bytes.take(chunk.length);
        hash.update(chunk);
      }
      return hash.digest('hex');
    }
    async function sameDirectory(current, previous, root = false) {
      signal.throwIfAborted();
      const names = (await readdir(previous, { encoding: 'buffer' }))
        .filter((name) => !root || (!name.equals(Buffer.from('review')) && !name.equals(Buffer.from('.omp'))))
        .sort(Buffer.compare);
      const actual = (await readdir(current, { encoding: 'buffer' })).sort(Buffer.compare);
      if (names.length !== actual.length || entries + names.length > MAX_EXPORT_ENTRIES) return false;
      entries += names.length;
      for (let i = 0; i < names.length; i++) {
        signal.throwIfAborted();
        const name = names[i].toString();
        if (!names[i].equals(actual[i]) || !names[i].equals(Buffer.from(name))) return false;
        const a = resolve(current, name), b = resolve(previous, name);
        const first = await lstat(a), second = await lstat(b);
        if (first.mode !== second.mode) return false;
        if (first.isDirectory()) {
          if (!await sameDirectory(a, b)) return false;
        } else if (!first.isFile() || first.size !== second.size
          || await digest(a, currentBytes) !== await digest(b, priorBytes)) return false;
      }
      return true;
    }
    return await sameDirectory(scratch, prior, true) && !signal.aborted;
  } catch {
    // Removed, unreadable, or over-budget evidence cannot authorize carry.
    return false;
  } finally {
    if (scratch) await rm(scratch, { recursive: true, force: true });
  }
}

export async function exportWorkspace(options) {
  let ownsCheckout = false;
  try { return await exportWorkspaceData(options, () => { ownsCheckout = true; }); }
  catch (cause) {
    if (ownsCheckout) await rm(resolve(options.outDir, 'repo'), { recursive: true, force: true });
    const error = cause instanceof WorkspaceExportError ? cause : new WorkspaceExportError('git workspace export', cause);
    if (ownsCheckout && options.deltaBase && error.code === 'workspace_too_large') {
      return exportWorkspace({ ...options, deltaBase: undefined });
    }
    throw error;
  }
}

async function exportWorkspaceData({ gitDir, mainRef, baseSha, headSha, pr, priorFindings, replies, outDir,
  reviewPolicy, deltaBase, priorBaseSha, maxExportBytes = MAX_EXPORT_BYTES, maxEntries = MAX_EXPORT_ENTRIES }, onCreated) {
  const budget = exportBudget(maxExportBytes);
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
  const { symlinkPaths, strippedPaths } = await materializeSource(gitDir, headSha, repoDir, headPaths, budget);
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
  if (/^[0-9a-f]{40}$/u.test(deltaBase ?? '') && deltaBase !== headSha && /^[0-9a-f]{40}$/u.test(priorBaseSha ?? '')) {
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
  if (deltaPaths) sides.push(['prior', deltaBase]);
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
      if (size > 1024 * 1024) {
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
  for (const { id, blocker_origin: origin } of blockers) {
    const file = origin?.file;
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
        && Number(entry[3]) <= Math.min(1024 * 1024, budget.limit - budget.used)) {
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
  const delta = deltaPaths?.some((path) => allTargets[path].length > 0) === true
    && deltaPatch.length <= budget.limit - budget.used;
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
    findings: priorFindings?.findings ?? [], replies: replies ?? [] };
  await put('pr.json', JSON.stringify({ repo: pr.repo, number: pr.number, title: pr.title, body: pr.body,
    base_sha: baseSha, head_sha: headSha, commits }, null, 2));
  await put('prior-findings.json', JSON.stringify(prior, null, 2));
  // Standalone exports must use the same main revision, never a local/image policy.
  if (reviewPolicy === undefined) reviewPolicy = (await git('show', `${mainSha}:.github/review-policy.md`)).toString();
  await put('prompt.md', buildPrompt({ repo: pr.repo, pr, baseSha, headSha, commits,
    priorFindings: prior, replies: prior.replies, mainSha, reviewPolicy, delta, deltaContext }));
  const exportedEntries = new Set();
  await walkCheckout(repoDir, async (path, entry) => {
    exportedEntries.add(path);
    if (entry.isDirectory()) exportedEntries.add(`${path}/`);
  });
  exportedEntries.add('review/inspection.json');
  await put('inspection.json', JSON.stringify({ inspectionPatch, inspectionTargets, exportedEntries: [...exportedEntries].sort() }, null, 2));
  return { repoDir, reviewDir, mainSha, commits, changedPaths: paths, inspectionTargets, exportedEntries,
    originalArtifactIds, unknownOriginalSourceIds, delta };
}
