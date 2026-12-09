import { sanitize } from './evidence.mjs';
import { findingsForPublication } from './verdict.mjs';

const MAX_FILES = 20;
const MAX_PATH_BYTES = 256;

export function divergenceMarker(store, review, secrets) {
  // Project only evidence used by findingsForPublication, not report text or diffs.
  const history = store.all(`SELECT head_sha, json_object(
    'diff_lines', json_extract(result_json, '$.diff_lines'),
    'findings', json_extract(result_json, '$.findings'),
    'result', json_extract(result_json, '$.result'),
    'verdict', json_extract(result_json, '$.verdict'),
    'unverifiedResolvedIds', json_extract(result_json, '$.unverifiedResolvedIds')) AS evidence
    FROM reviews WHERE pr=? AND json_valid(result_json)
      AND (status='completed' OR (status='cancelled' AND json_type(result_json, '$.postedReviewId')='integer'))
      AND json_extract(result_json, '$.result.pass')=1
      AND json_extract(result_json, '$.carried_forward_from') IS NULL ORDER BY id`, review.pr);
  const heads = new Map();
  const add = (head, evidence) => {
    let files = heads.get(head);
    if (!files) heads.set(head, files = new Set());
    for (const { severity, status, file } of findingsForPublication(evidence)) {
      if (severity === 'blocking' && status !== 'resolved' && typeof file === 'string' && file) files.add(file);
    }
  };
  const diffLines = review.diff_lines ?? null;
  let baseline = diffLines;
  for (const [index, row] of history.entries()) {
    const evidence = JSON.parse(row.evidence);
    if (index === 0) baseline = evidence.diff_lines;
    add(row.head_sha, evidence);
  }
  add(review.head_sha, review);
  const hits = new Map();
  for (const paths of heads.values()) {
    for (const path of paths) hits.set(path, (hits.get(path) ?? 0) + 1);
  }
  const signals = [];
  if (heads.size >= 4) signals.push('rounds');
  if ([...hits.values()].some(count => count >= 3)) signals.push('same_file_hits');
  if (baseline !== null && diffLines !== null && diffLines > 2 * baseline) signals.push('diff_growth');
  if (!signals.length) return '';

  const ranked = [...hits].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0));
  const listed = [];
  for (const [path, count] of ranked) {
    if (Buffer.byteLength(path) > MAX_PATH_BYTES || sanitize(path, { secrets, neutralizeMentions: false }) !== path) continue;
    listed.push([path, count]);
    if (listed.length === MAX_FILES) break;
  }
  const payload = JSON.stringify({ rounds: heads.size, same_file_hits: Object.fromEntries(listed),
    diff_lines: diffLines, baseline_diff_lines: baseline, signals,
    files: listed.map(([path]) => path), omitted_files: hits.size - listed.length });
  // Keep the marker on one line and filenames from closing the HTML comment.
  return `\n<!-- codex-review divergence ${payload.replace(/[<>&@\u2028\u2029-]/gu, char => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`)} -->`;
}
