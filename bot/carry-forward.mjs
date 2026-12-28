import { createHash } from 'node:crypto';
import { resolutionCitations } from './transcript.mjs';

const MAX_ROLLBACK_PATHS = 100;

// null is sticky: unknown evidence or overflow must never become an empty set.
export function rollbackRemovedPaths(...receipts) {
  const paths = new Set();
  const add = (path) => {
    if (typeof path !== 'string' || path.includes('\0')
      || path.split('/').some((part) => !part || part === '.' || part === '..')) return false;
    paths.add(path);
    return paths.size <= MAX_ROLLBACK_PATHS;
  };
  for (const receipt of receipts) {
    if (receipt === null) return null;
    const saved = receipt.rollback_removed_paths;
    if (saved !== undefined) {
      if (!Array.isArray(saved) || saved.length > MAX_ROLLBACK_PATHS || !saved.every(add)) return null;
    }
    // Structured receipts record dependencies at settlement, not from proposals.
    if (receipt.originalArtifactIds !== undefined) continue;
    for (const finding of receipt.findings ?? []) {
      if (finding.status !== 'resolved') continue;
      const citation = `review/original/${finding.id}.txt`;
      for (const { path } of resolutionCitations(finding.resolution_reason)) {
        if (path !== citation) continue;
        const source = receipt.priorFindings?.find(({ id }) => id === finding.id)?.blocker_origin?.file;
        if (!add(source)) return null;
        break;
      }
    }
  }
  return [...paths];
}

// Clean carry retains every diff byte except hunk start offsets.
// latin1 is a byte-preserving round trip, including non-UTF-8 source contents.
export function fingerprintDiff(bytes, compareNet = false) {
  let patch = bytes.toString('latin1');
  if (compareNet) {
    // Zero-context text edits are independent of blob IDs and inferred hunk
    // headings. Keep modes, paths, exact changed lines and binary identities.
    patch = patch.replace(/^index [a-f0-9]+\.\.[a-f0-9]+(?: \d+)?\n(?=--- [^\n]+\n\+\+\+ [^\n]+\n@@ )/gmu, '')
      .replace(/(^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@)[^\n]*/gmu, '$1');
  }
  const normalized = patch.replace(/(^|\n)@@ -\d+(,\d+)? \+\d+(,\d+)? @@/gu,
    (_, lineStart, oldCount = '', newCount = '') => `${lineStart}@@ -0${oldCount} +0${newCount} @@`);
  return createHash('sha256').update(Buffer.from(normalized, 'latin1')).digest('hex');
}

const isSha = (sha) => /^[0-9a-f]{40}$/u.test(sha ?? '');

async function replayPick(git, checkMerge, old, parent, commit) {
  // Model cherry-pick's explicit base on Git 2.39. No ref or index changes;
  // the synthetic commit is left to Git GC.
  const onto = (await git('-c', 'commit.gpgSign=false', 'commit-tree',
    `${parent}^{tree}`, '-p', `${old}^`, '-m', 'Review carry replay')).trim();
  return checkMerge(onto, old, commit);
}

async function replayMergeRebase(git, checkMerge, priorBase, priorHead, newBase, headSha, after) {
  const parentMap = (lines) => new Map(lines.map((line) => {
    const [sha, ...parents] = line.split(' ');
    return [sha, parents];
  }));
  const oldGraph = parentMap((await git('rev-list', '--parents', `${priorBase}..${priorHead}`)).trim().split('\n'));
  const newGraph = parentMap(after);
  if (oldGraph.size !== newGraph.size) return false;

  // Match ordered parents from the tips so parallel branches need not appear
  // in the same rev-list order. A shared PR ancestor must stay shared.
  const matched = new Map();
  const used = new Set();
  const pending = [[priorHead, headSha]];
  while (pending.length) {
    const [old, commit] = pending.pop();
    const before = oldGraph.get(old);
    const parents = newGraph.get(commit);
    if (!before) {
      // Upstream edges may stay at their old commit or move onto the new base.
      if (parents || (commit !== old && commit !== newBase)) return false;
      continue;
    }
    if (matched.has(old)) {
      if (matched.get(old) !== commit) return false;
      continue;
    }
    if (used.has(commit) || parents?.length !== before.length || !before.length || before.length > 2) return false;
    matched.set(old, commit);
    used.add(commit);
    if (before.length === 2) {
      // Neither the reviewed merge nor its replay may hide manual edits.
      if (!await checkMerge(...before, old) || !await checkMerge(...parents, commit)) return false;
    } else if (!await replayPick(git, checkMerge, old, parents[0], commit)) return false;
    for (let i = 0; i < parents.length; i++) pending.push([before[i], parents[i]]);
  }
  return matched.size === oldGraph.size;
}

async function replaySync({ git, mainSha, priorHead, priorBase, newBase, headSha }, checkMerge, strict = false) {
  if (newBase === priorBase || (await git('merge-base', priorBase, newBase)).trim() !== priorBase) return false;
  const commonHead = (await git('merge-base', priorHead, headSha)).trim();
  if (commonHead !== priorHead) {
    const after = (await git('rev-list', '--reverse', '--parents', `${newBase}..${headSha}`)).trim().split('\n');
    if (!strict && after.some((line) => line.split(' ', 3).length === 3)) {
      return replayMergeRebase(git, checkMerge, priorBase, priorHead, newBase, headSha, after);
    }
    const before = strict
      ? await priorLinearPatches(git, priorBase, priorHead)
      : (await git('rev-list', '--reverse', '--no-merges', `${priorBase}..${priorHead}`)).trim().split('\n');
    if (!before || before.length !== after.length) return false;
    let newParent = newBase;
    for (let i = 0; i < before.length; i++) {
      const old = before[i];
      const [commit, parent, extra] = after[i].split(' ');
      if (!parent || extra || (strict && parent !== newParent)) return false;
      if (!await replayPick(git, checkMerge, old, parent, commit)) return false;
      newParent = commit;
    }
    return true;
  }
  const commits = (await git('rev-list', '--reverse', '--first-parent', '--parents', `${priorHead}..${headSha}`)).trim().split('\n');
  let expectedParent = priorHead;
  for (const line of commits) {
    const [commit, parent, incoming, extra] = line.split(' ');
    if (parent !== expectedParent || !incoming || extra
      || (await git('merge-base', incoming, mainSha)).trim() !== incoming
      || !await checkMerge(parent, incoming, commit)) return false;
    expectedParent = commit;
  }
  return expectedParent === headSha;
}

async function priorLinearPatches(git, base, head) {
  const steps = (await git('rev-list', '--reverse', '--first-parent', '--parents', `${base}..${head}`)).trim().split('\n');
  const patches = [];
  for (const step of steps) {
    const [sha, parent, incoming, extra] = step.split(' ');
    if (!parent || extra) return null;
    if (!incoming) {
      patches.push(sha);
      continue;
    }
    // A previous main merge may be flattened by rebase. Skip it only if its
    // other parent is covered by the old base and it added no manual edits.
    if ((await git('merge-base', incoming, base)).trim() !== incoming
      || (await git('merge-tree', '--write-tree', '--no-messages', parent, incoming)).trim()
        !== (await git('rev-parse', `${sha}^{tree}`)).trim()) return null;
  }
  return patches;
}

// --verbatim implies --stable but preserves whitespace, including indentation.
// A matching final diff alone can hide edits in intermediate commits.
export async function canCarryForward({ git, patchFingerprint, mainSha, priorHead, priorBase, headSha }) {
  if (![mainSha, priorHead, priorBase, headSha].every(isSha)) return false;
  const version = /^git version (\d+)\.(\d+)/u.exec(await git('--version'));
  if (!version || Number(version[1]) < 2 || (Number(version[1]) === 2 && Number(version[2]) < 39)) return false;
  try { await git('patch-id', '--verbatim'); } catch { return false; }
  const newBase = (await git('merge-base', mainSha, headSha)).trim();
  if (headSha === priorHead && newBase === priorBase) return true;
  if (await patchFingerprint(priorBase, priorHead) !== await patchFingerprint(newBase, headSha)) return false;
  if (headSha === priorHead) return true;
  return replaySync({ git, mainSha, priorHead, priorBase, newBase, headSha }, async (left, right, head) =>
    (await git('merge-tree', '--write-tree', '--no-messages', left, right)).trim()
      === (await git('rev-parse', `${head}^{tree}`)).trim());
}

function conflictPaths(fields) {
  const end = fields.indexOf('');
  if (end < 1) return null;
  const paths = new Set(fields.slice(0, end));
  const content = new Set();
  for (let i = end + 1; i < fields.length - 1;) {
    const [count, path, type] = fields.slice(i, i + 3);
    if (count !== '1') return null;
    if (['CONFLICT (contents)', 'CONFLICT (add/add)'].includes(type) && paths.has(path)) content.add(path);
    else if (type !== 'Auto-merging') return null;
    i += 4; // count, path, stable message type, human message
  }
  return content.size === paths.size ? paths : null;
}

function markerRanges(source, left, right) {
  const ranges = [];
  let start;
  let divider = false;
  let lineNo = 0;
  for (const line of source.split('\n')) {
    lineNo++;
    if (line === `<<<<<<< ${left}` && !start) {
      start = lineNo;
    } else if (line === '=======' && start && !divider) {
      divider = true;
    } else if (line === `>>>>>>> ${right}` && start && divider) {
      ranges.push([start, lineNo]);
      start = undefined;
      divider = false;
    } else if (/^(?:<<<<<<< |=======$|>>>>>>> )/u.test(line)) {
      return [];
    }
  }
  return start ? [] : ranges;
}

const treeDiff = (git, from, to, ...args) => git('--literal-pathspecs', 'diff', '--no-color', '--no-ext-diff',
  '--no-textconv', '--no-renames', '--ignore-submodules=none', from, to, ...args);
export const textDiff = (git, from, to, path) => treeDiff(git, from, to, '--text', '--unified=0', '--no-indent-heuristic', '--', path);

// Use half-open line offsets, including Git's empty-side insertion anchors.
export function textHunks(patch) {
  const headers = [...patch.matchAll(/(?<=^|\n)@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@[^\n]*\n/gu)];
  return headers.map(([header, oldLine, oldCount = '1', newLine, newCount = '1'], i) => {
    const span = (line, count) => {
      const first = Number(line) - (count === '0' ? 0 : 1);
      return [first, first + Number(count)];
    };
    return { old: span(oldLine, oldCount), new: span(newLine, newCount),
      edits: patch.slice(headers[i].index + header.length, headers[i + 1]?.index) };
  });
}

function projectRanges(ranges, hunks) {
  return ranges.map(([first, last]) => {
    const lo = first - 1;
    let offset = 0, length = last - lo;
    for (const { old: [start, end], new: [a, b] } of hunks) {
      if (start > last || (start === last && end > start)) break;
      const shift = (b - a) - (end - start);
      if (end <= lo && start < lo) offset += shift;
      else if (start < lo || end > last) return null;
      else length += shift;
    }
    return [lo + offset, lo + offset + length];
  });
}

function outsideEdits(patch, spans, alignment) {
  const outside = [];
  for (const { new: [start, end], edits } of textHunks(patch)) {
    if (spans.some(([lo, hi]) => start === end ? lo < start && start < hi : lo <= start && end <= hi)) continue;
    // Anchor the remaining edits to the common automatic tree. If Git didn't
    // align an outside edit to unchanged lines, don't try to equate it.
    let offset = 0;
    for (const { old: [a, b], new: [lo, hi] } of alignment) {
      if (end <= lo && start < lo) break;
      if (start >= hi && end > hi) offset = b - hi;
      else return null;
    }
    outside.push(`${start + offset}:${end + offset}\n${edits}`);
  }
  return outside.join('');
}

// Compare each actual replay tree to Git's automatic tree. Only ordinary text
// conflicts qualify, and even in those files only Git's marked spans may differ.
export async function conflictResolutionDelta({ git, mergeTree, patchFingerprint, mainSha, priorHead, priorBase, newBase, headSha }) {
  if (![mainSha, priorHead, priorBase, newBase, headSha].every(isSha) || headSha === priorHead || priorBase === newBase) return null;
  const patches = [];
  const resolved = new Map();
  let patchBytes = 0;
  let lastResolution;
  const diff = (...args) => treeDiff(git, ...args);
  const check = async (left, right, head, verifyNet = false) => {
    const { stdout, conflicted } = await mergeTree(left, right);
    const [tree, ...fields] = stdout.split('\0');
    if (!isSha(tree)) return false;
    if (!conflicted) return !verifyNet && tree === (await git('rev-parse', `${head}^{tree}`)).trim();
    const conflicts = conflictPaths(fields);
    if (!conflicts || (verifyNet && conflicts.size !== resolved.size)) return false;
    const changes = (await diff(tree, head, '--raw', '-z')).split('\0');
    if (changes.length !== conflicts.size * 2 + 1) return false;
    for (let i = 0; i < changes.length - 1; i += 2) {
      const [entry, path] = changes.slice(i, i + 2);
      if (!conflicts.has(path) || !/^:(100644|100755) \1 [a-f0-9]+ [a-f0-9]+ M$/u.test(entry)) return false;
      const before = await git('show', `${tree}:${path}`);
      if (/[\0\uFFFD]/u.test(before)) return false;
      const ranges = markerRanges(before, left, right);
      if (!ranges.length) return false;
      const labels = new RegExp(`^(<<<<<<< ${left}|>>>>>>> ${right})$`, 'gmu');
      const source = createHash('sha256').update(before.replace(labels, (line) => line.slice(0, 7))).digest('hex');
      if (verifyNet) {
        // The entire automatic file, including the marked spans and their
        // positions, must agree. Per-step proof already bound the final blob.
        const final = resolved.get(path);
        if (final?.source !== source) return false;
        const oldHunks = textHunks(await textDiff(git, tree, priorHead, path));
        const oldSpans = projectRanges(ranges, oldHunks);
        if (oldSpans.some((span) => span === null)) return false;
        const oldOutside = outsideEdits(await textDiff(git, priorBase, priorHead, path), oldSpans, oldHunks);
        if (oldOutside === null
          || oldOutside !== outsideEdits(await textDiff(git, newBase, headSha, path), final.spans, final.hunks)) return false;
        continue;
      }
      const after = await git('show', `${head}:${path}`);
      if (/[\0\uFFFD]/u.test(after) || after.includes(`<<<<<<< ${left}`) || after.includes(`>>>>>>> ${right}`)) return false;
      const patch = await textDiff(git, tree, head, path);
      patchBytes += Buffer.byteLength(patch);
      if (patchBytes > 1024 * 1024) return false;
      const hunks = textHunks(patch);
      if (!hunks.length || !hunks.every(({ old: [start, end] }) =>
        ranges.some(([first, last]) => start >= first - 1 && end <= last))) return false;
      const spans = projectRanges(ranges, hunks);
      if (spans.some((span) => span === null)) return false;
      resolved.set(path, { source, spans, hunks });
      patches.push(`Conflict resolution in ${head}\n${patch}`);
    }
    lastResolution = head;
    return true;
  };
  const proven = await replaySync({ git, mainSha, priorHead, priorBase, newBase, headSha }, async (left, right, head) => {
    // A later rename or edit must not detach the resolution from final source.
    if (lastResolution && (await diff(lastResolution, head, '--name-only', '--', ...resolved.keys())).length) return false;
    return check(left, right, head);
  }, true);
  if (!proven || !resolved.size || await patchFingerprint(priorBase, priorHead) === await patchFingerprint(newBase, headSha)) return null;
  const paths = [...resolved.keys()];
  if (await patchFingerprint(priorBase, priorHead, paths) !== await patchFingerprint(newBase, headSha, paths)) return null;

  // A tree-exact replay can re-expose edits that canceled in the old PR.
  // Independently apply its net change to the new base and require the same
  // conflict spans and automatic contents, with no unexplained differences.
  const isMerge = (await git('merge-base', priorHead, headSha)).trim() === priorHead;
  if (isMerge) {
    if ((await git('merge-base', '--all', priorHead, newBase)).trim() !== priorBase
      || !await check(priorHead, newBase, headSha, true)) return null;
  } else {
    const onto = (await git('-c', 'commit.gpgSign=false', 'commit-tree',
      `${newBase}^{tree}`, '-p', priorBase, '-m', 'Review carry net replay')).trim();
    if (!await check(onto, priorHead, headSha, true)) return null;
  }
  return { paths, patch: patches.join('\n'), sourceRanges: Object.fromEntries([...resolved].map(([path, { spans }]) =>
    [path, spans.filter(([lo, hi]) => lo < hi).map(([lo, hi]) => `${lo + 1}-${hi}`)])) };
}
