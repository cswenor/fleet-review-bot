import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const FIX_EVIDENCE_PROTOCOL = 1;
export const MAX_FIX_EXCERPT_BYTES = 8192;

// A proposal names one proof, not alternative routes to try after failure.
export function parseFixProof(proof, prior) {
  if (!proof || typeof proof !== 'object' || Array.isArray(proof) || Object.keys(proof).length !== 4) return;
  const { kind, path, start, end } = proof;
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start || end - start >= 40
    || typeof path !== 'string' || Buffer.byteLength(path) > 4096) return;
  let file;
  if (kind === 'head') {
    const prefix = 'review/head/';
    if (path.startsWith(prefix)) file = path.slice(prefix.length);
    else if (path !== 'review' && !path.startsWith('review/')) file = path;
  } else if (kind === 'base' && path === `review/base/${prior.file}`) file = prior.file;
  else if (kind === 'original' && path === `review/original/${prior.id}.txt`) file = prior.blocker_origin?.file;
  if (!file || /[\u0000-\u001F\u007F]/u.test(file) || file.split('/').some((part) => !part || part === '.' || part === '..')) return;
  return { kind, path, file, start, end };
}

// An old pending verdict may already have published externally. Refuse startup
// before recovery, leaving that attempt for its owning image; never reset it.
export async function requireCurrentFixEvidenceAttempts(store, workRoot, revision) {
  const rows = store.all(`SELECT id, run_id, bot_revision, result_json, execution_exit_json FROM reviews
    WHERE status IN ('running','publishing') OR (status='queued' AND run_id IS NOT NULL)`);
  for (const row of rows) {
    const intent = row.result_json && JSON.parse(row.result_json);
    if (intent?.result && Array.isArray(intent.findings)) {
      if (intent.fix_evidence_protocol === FIX_EVIDENCE_PROTOCOL) continue;
    } else if (row.run_id) {
      const metadata = await readFile(join(workRoot, row.run_id, 'metadata.json'), 'utf8')
        .catch((error) => { if (error.code !== 'ENOENT') throw error; });
      if (metadata === undefined) {
        if (revision && row.bot_revision === revision && !row.execution_exit_json) continue;
      } else {
        let parsed;
        try { parsed = JSON.parse(metadata); } catch { /* Invalid receipt is not a missing one. */ }
        if (parsed?.fix_evidence_protocol === FIX_EVIDENCE_PROTOCOL) continue;
      }
    }
    throw new Error(`Review ${row.id} has a pending attempt without the current fix-evidence protocol; reconcile it with the owning image before upgrading`);
  }
}
