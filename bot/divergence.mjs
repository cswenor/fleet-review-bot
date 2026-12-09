import { sanitize } from './evidence.mjs';
import { findingsForPublication } from './verdict.mjs';

const MAX_FILES = 20;
const MAX_PATH_BYTES = 256;

export function divergenceMarker(store, review, secrets, available) {
  if (available <= 0) return '';
  // Project only evidence used by findingsForPublication, not report text or diffs.
  const history = store.all(`SELECT head_sha, json_object(
    'findings', json_extract(result_json, '$.findings'),
    'result', json_extract(result_json, '$.result'),
    'verdict', json_extract(result_json, '$.verdict'),
    'unverifiedResolvedIds', json_extract(result_json, '$.unverifiedResolvedIds')) AS evidence
    FROM reviews WHERE pr=? AND json_valid(result_json)
      AND (status='completed' OR (status='cancelled' AND json_type(result_json, '$.postedReviewId')='integer'))
      AND json_extract(result_json, '$.result.pass')=1
      AND json_extract(result_json, '$.carried_forward_from') IS NULL`, review.pr);
  const heads = new Map();
  const add = (head, evidence) => {
    let files = heads.get(head);
    if (!files) heads.set(head, files = new Set());
    for (const { severity, status, file } of findingsForPublication(evidence)) {
      if (severity === 'blocking' && status !== 'resolved' && typeof file === 'string' && file) files.add(file);
    }
  };
  for (const row of history) add(row.head_sha, JSON.parse(row.evidence));
  add(review.head_sha, review);
  const hits = new Map();
  for (const paths of heads.values()) {
    for (const path of paths) hits.set(path, (hits.get(path) ?? 0) + 1);
  }
  let maxFileHits = 0;
  for (const count of hits.values()) maxFileHits = Math.max(maxFileHits, count);
  const signals = [];
  if (heads.size >= 4) signals.push('rounds');
  if (maxFileHits >= 3) signals.push('same_file_hits');
  if (!signals.length) return '';

  const ranked = [...hits].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0));
  const listed = [];
  for (const [path, count] of ranked) {
    if (Buffer.byteLength(path) > MAX_PATH_BYTES || sanitize(path, { secrets, neutralizeMentions: false }) !== path) continue;
    listed.push([path, count]);
    if (listed.length === MAX_FILES) break;
  }
  const marker = (paths) => {
    const payload = JSON.stringify({ rounds: heads.size, max_file_hits: maxFileHits,
      same_file_hits: Object.fromEntries(paths), signals, files: paths.map(([path]) => path),
      omitted_files: hits.size - paths.length });
    // Keep the marker on one line and filenames from closing the HTML comment.
    return `\n<!-- codex-review divergence ${payload.replace(/[<>&@\u2028\u2029-]/gu, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)} -->`;
  };
  const detailed = marker(listed);
  if (detailed.length <= available) return detailed;
  const countsOnly = marker([]);
  return countsOnly.length <= available ? countsOnly : '';
}
