import { createHash } from 'node:crypto';
import { resolutionCitations } from './transcript.mjs';

const MAX_ROLLBACK_PATHS = 100;

export const requiresRollbackReview = (state) => state === 'review_required' || state === 'recheck_carried';

export function originalRollbackPaths(receipt, exportedEntries, known) {
  const paths = [];
  for (const { id, status } of receipt.findings ?? []) {
    if (status !== 'resolved') continue;
    const source = receipt.priorFindings?.find((finding) => finding.id === id)?.blocker_origin?.file;
    if (known?.has(source)) continue;
    if (exportedEntries && !exportedEntries.includes(`review/original/${id}.txt`)) continue;
    if (!exportedEntries || !source) return null;
    paths.push(source);
  }
  return paths;
}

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
    for (const saved of [receipt.rollback_removed_paths, receipt.rollback_original_paths]) {
      if (saved !== undefined && (!Array.isArray(saved) || saved.length > MAX_ROLLBACK_PATHS || !saved.every(add))) return null;
    }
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

// The stricter, approved comparison retains every diff byte except hunk start offsets.
// latin1 is a byte-preserving round trip, including non-UTF-8 source contents.
export function fingerprintDiff(bytes) {
  const normalized = bytes.toString('latin1').replace(/(^|\n)@@ -\d+(,\d+)? \+\d+(,\d+)? @@/gu,
    (_, lineStart, oldCount = '', newCount = '') => `${lineStart}@@ -0${oldCount} +0${newCount} @@`);
  return createHash('sha256').update(Buffer.from(normalized, 'latin1')).digest('hex');
}

// --verbatim implies --stable but preserves whitespace, including indentation:
// https://git-scm.com/docs/git-patch-id#Documentation/git-patch-id.txt---verbatim
export async function canCarryForward({ git, patchFingerprint, mainSha, priorHead, priorBase, headSha }) {
  if (![mainSha, priorHead, priorBase, headSha].every((sha) => /^[0-9a-f]{40}$/u.test(sha ?? ''))) return false;
  const version = /^git version (\d+)\.(\d+)/u.exec(await git('--version'));
  if (!version || Number(version[1]) < 2 || (Number(version[1]) === 2 && Number(version[2]) < 39)) return false;
  try { await git('patch-id', '--verbatim'); } catch { return false; }
  if (headSha === priorHead) {
    const newBase = (await git('merge-base', mainSha, headSha)).trim();
    return newBase === priorBase
      || await patchFingerprint(priorBase, priorHead) === await patchFingerprint(newBase, headSha);
  }
  const newBase = (await git('merge-base', mainSha, headSha)).trim();
  const commonHead = (await git('merge-base', priorHead, headSha)).trim();
  if (commonHead !== priorHead) {
    // A rewritten branch must actually advance onto main, not merely replace
    // its history on the old base. Both prior objects must still be available.
    if (newBase === priorBase || (await git('merge-base', priorBase, newBase)).trim() !== priorBase) return false;
    return await patchFingerprint(priorBase, priorHead) === await patchFingerprint(newBase, headSha);
  }
  const commits = (await git('rev-list', '--first-parent', `${priorHead}..${headSha}`)).trim()
    .split('\n').filter(Boolean).reverse();
  if (!commits.length) return false;
  let expectedParent = priorHead;
  for (const commit of commits) {
    const parents = (await git('show', '-s', '--format=%P', commit)).trim().split(' ');
    if (parents.length < 2 || parents[0] !== expectedParent) return false;
    for (const incoming of parents.slice(1)) {
      if ((await git('merge-base', incoming, mainSha)).trim() !== incoming) return false;
    }
    expectedParent = commit;
  }
  if (expectedParent !== headSha) return false;
  return await patchFingerprint(priorBase, priorHead) === await patchFingerprint(newBase, headSha);
}
