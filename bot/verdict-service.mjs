import { buildVerdictRequest, callJev, scoreVerdict } from './verdict.mjs';
import { sanitize } from './evidence.mjs';

function score(review, response, thresholds) {
  const policyIds = review.result.policyReclassifiedIds ?? [];
  return scoreVerdict({ answers: response.answers, thresholds, model: response.model, structuredFindings: review.findings,
    hasPrior: review.priorFindings.some(({ id, severity }) => severity === 'blocking' && !policyIds.includes(id)),
    policyIds });
}

export class VerdictService {
  constructor({ mirror, token, judgeToken, fetchImpl = fetch, judgeImpl = callJev }) {
    Object.assign(this, { mirror, token, judgeToken, fetchImpl, judgeImpl });
  }
  async evaluate(review) {
    if (!review.result.pass) return null;
    try {
      if (typeof review.reportText !== 'string' || !review.reportText.trim() || typeof review.prTitle !== 'string'
        || !Array.isArray(review.priorFindings) || !Array.isArray(review.replies)) throw new Error('Missing verdict inputs');
      if (typeof this.judgeToken !== 'string' || !this.judgeToken || /\s/u.test(this.judgeToken)) throw new Error('Missing hosted judge credential');
      const thresholds = await this.mirror.thresholds(review.policy.revision);
      const policyIds = review.result.policyReclassifiedIds ?? [];
      const priorFindings = [], policyPriors = [];
      for (const prior of review.priorFindings) if (prior.severity === 'blocking') {
        (policyIds.includes(prior.id) ? policyPriors : priorFindings).push(prior);
      }
      const policyChanges = policyIds.length ? await this.mirror.policyChanges(review) : undefined;
      const body = buildVerdictRequest({ prTitle: review.prTitle, reportText: review.reportText,
        priorFindings, policyPriors, replies: review.replies, structuredFindings: review.findings, policyChanges, model: thresholds.model });
      // Reviewer output is untrusted, including any bearer it might have read. Redact
      // the complete JSON state before forwarding it upstream; never truncate verdict inputs.
      body.state = JSON.parse(sanitize(JSON.stringify(body.state),
        { secrets: [this.token, this.judgeToken].filter(Boolean).map((secret) => JSON.stringify(secret).slice(1, -1)), limit: Infinity }));
      // OMP 18.8.7 rejects pinned judge IDs. Use hosted TypeSafe without an alias
      // fallback; its credential remains in this trusted web process only.
      const response = await this.judgeImpl({ gatewayUrl: 'https://api.typesafe.ai', token: this.judgeToken, body, fetchImpl: this.fetchImpl });
      return { ...response, request_ids: [response.requestId], thresholds, ...score(review, response, thresholds) };
    } catch {
      // Provider/configuration errors are evidence of no verdict, not permission to approve.
      return { decision: 'ambiguous', reason: 'verdict_unavailable', request_ids: [] };
    }
  }
  async carry(review) {
    try {
      const thresholds = await this.mirror.thresholds(review.carry.main_sha);
      const { validatedPolicyReclassifiedIds: priorValid, ...verdict } = review.verdict;
      const rescored = score(review, verdict, thresholds);
      // Do not change finding history by carrying a verdict under stricter thresholds.
      if (priorValid?.some((id) => !rescored.validatedPolicyReclassifiedIds?.includes(id))) {
        return { ...verdict, thresholds, ...rescored, decision: 'ambiguous' };
      }
      return { ...verdict, thresholds, ...rescored };
    } catch {
      return { decision: 'ambiguous', reason: 'verdict_unavailable', request_ids: [] };
    }
  }
}