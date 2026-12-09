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
