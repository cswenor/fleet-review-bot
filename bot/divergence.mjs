export const ROUND_CAP = 3;
export const ROUND_CAP_NOTICE = 'Review round limit reached. Project Main: take over review of this PR. Automated reviews now verify existing findings only.';
export const ROUND_CAP_TRIAGE = 'A possible new P0 requires independent review. This run did not approve the current commit. Inspect the exact change before proceeding.';

export function substantiveRounds(store, number, excludeHead = '') {
  return store.get(`SELECT COUNT(DISTINCT head_sha) AS count FROM reviews
    WHERE pr=? AND base_ref='main' AND head_sha<>? AND CASE WHEN json_valid(result_json) THEN
      (status='completed' OR (status='cancelled' AND json_type(result_json, '$.postedReviewId')='integer'))
      AND json_extract(result_json, '$.result.pass')=1
      AND json_extract(result_json, '$.carried_forward_from') IS NULL
      AND (json_extract(result_json, '$.verdict.decision') IN ('approve','block')
        OR (json_extract(result_json, '$.verdict.decision')='ambiguous'
          AND json_type(result_json, '$.verdict.validatedCodeFixIds')='array'))
      AND json_extract(result_json, '$.verdict.reason') IS NULL
      AND json_extract(result_json, '$.result.possibleNewP0') IS NOT 1
    ELSE 0 END`, number, excludeHead).count;
}

export function needsManualTriage(store, { pr, head_sha }) {
  // A verified runner report is durable at publication intent, before any
  // GitHub write. Superseding an attempt does not erase the same-head evidence.
  return Boolean(store.get(`SELECT 1 FROM reviews WHERE pr=? AND head_sha=? AND base_ref='main'
    AND CASE WHEN json_valid(result_json) THEN
      json_extract(result_json, '$.verifyPriorOnly')=1 AND json_extract(result_json, '$.result.possibleNewP0')=1
    ELSE 0 END LIMIT 1`, pr, head_sha));
}

export function divergenceMarker(store, { pr, head_sha }, available) {
  if (available <= 0) return '';
  // This COMMENT represents the current review even before its receipt is saved.
  const { previous } = store.get(`SELECT COUNT(DISTINCT head_sha) AS previous
    FROM reviews WHERE pr=? AND head_sha<>?
      AND CASE WHEN json_valid(result_json) THEN
        (status='completed' OR (status='cancelled' AND json_type(result_json, '$.postedReviewId')='integer'))
        AND json_extract(result_json, '$.result.pass')=1
        AND json_extract(result_json, '$.carried_forward_from') IS NULL
      ELSE 0 END`, pr, head_sha);
  const rounds = previous + 1;
  if (rounds < 4) return '';
  const marker = `\n<!-- codex-review divergence ${JSON.stringify({ rounds, signals: ['rounds'] })} -->`;
  return marker.length <= available ? marker : '';
}
