export const ROUND_CAP = 3;
export const ROUND_CAP_NOTICE = 'Three substantive review rounds reached. Project Main: please take over. '
  + 'Further bot reviews verify prior findings and only report genuinely new P0s.';
export const ROUND_CAP_COMMENT = `<!-- codex-review round cap v1 -->\n**${ROUND_CAP_NOTICE}**`;

export function substantiveHeads(store, pr) {
  return store.all(`SELECT DISTINCT head_sha FROM reviews
    WHERE pr=? AND status IN ('completed','cancelled')
      AND CASE WHEN json_valid(result_json) THEN
        (status='completed' OR (json_type(result_json, '$.postedReviewId')='integer'
          AND json_extract(result_json, '$.postedReviewId') > 0))
        AND json_type(result_json, '$.result.pass')='true'
        AND json_extract(result_json, '$.carried_forward_from') IS NULL
        AND json_extract(result_json, '$.verdict.reason') IS NULL
        AND (json_extract(result_json, '$.verdict.decision') IN ('approve','block')
          OR (json_extract(result_json, '$.verdict.decision')='ambiguous'
            AND json_type(result_json, '$.verdict.validatedCodeFixIds')='array'))
      ELSE 0 END LIMIT ?`, pr, ROUND_CAP).map(({ head_sha }) => head_sha);
}

export function scoredRound(review) {
  const { verdict } = review;
  return review.result?.pass === true && review.carried_forward_from == null && verdict?.reason == null
    && (['approve', 'block'].includes(verdict?.decision)
      || (verdict?.decision === 'ambiguous' && Array.isArray(verdict.validatedCodeFixIds)));
}
