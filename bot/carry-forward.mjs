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
  if (newBase === priorBase || (await git('merge-base', priorBase, newBase)).trim() !== priorBase) return false;
  if (await patchFingerprint(priorBase, priorHead) !== await patchFingerprint(newBase, headSha)) return false;

  // A matching final diff alone can hide a manually resolved merge or edits
  // in intermediate commits. Only accept clean Git merges and linear replays.
  const cleanMerge = async (left, right, head) =>
    (await git('merge-tree', '--write-tree', '--no-messages', left, right)).trim()
      === (await git('rev-parse', `${head}^{tree}`)).trim();
  const commonHead = (await git('merge-base', priorHead, headSha)).trim();
  if (commonHead !== priorHead) {
    const before = (await git('rev-list', '--reverse', '--no-merges', `${priorBase}..${priorHead}`)).trim().split('\n');
    const after = (await git('rev-list', '--reverse', '--parents', `${newBase}..${headSha}`)).trim().split('\n');
    if (before.length !== after.length) return false;
    for (let i = 0; i < before.length; i++) {
      const [commit, parent, extra] = after[i].split(' ');
      if (!parent || extra) return false;
      // Model cherry-pick's explicit base on Git 2.39. The synthetic commit
      // uses the new parent's tree and the old commit's parent as its parent.
      // No ref or index is changed; the unreferenced object is left to Git GC.
      const onto = (await git('-c', 'commit.gpgSign=false', 'commit-tree',
        `${parent}^{tree}`, '-p', `${before[i]}^`, '-m', 'Review carry replay')).trim();
      if (!await cleanMerge(onto, before[i], commit)) return false;
    }
    return true;
  }
  const commits = (await git('rev-list', '--reverse', '--first-parent', '--parents', `${priorHead}..${headSha}`)).trim().split('\n');
  let expectedParent = priorHead;
  for (const line of commits) {
    const [commit, parent, incoming, extra] = line.split(' ');
    if (parent !== expectedParent || !incoming || extra
      || (await git('merge-base', incoming, mainSha)).trim() !== incoming
      || !await cleanMerge(parent, incoming, commit)) return false;
    expectedParent = commit;
  }
  return expectedParent === headSha;
}
