import { buildVerdictRequest, callJev, scoreVerdict } from './verdict.mjs';
import { sanitize } from './evidence.mjs';

function settlementInputs(review) {
  const policyIds = review.result.policyReclassifiedIds ?? [], baselineIds = review.result.baselineIds ?? [];
  const priors = review.priorFindings.filter(({ severity }) => severity === 'blocking');
  const resolved = new Set(review.findings.filter(({ status }) => status === 'resolved').map(({ id }) => id));
  const fixIds = priors.filter(({ id }) => resolved.has(id) && !baselineIds.includes(id) && !policyIds.includes(id))
    .map(({ id }) => id);
  return { priors, fixIds, policyIds, baselineIds };
}

function score(review, response, thresholds, { fixIds, policyIds, baselineIds }, fixEvidenceIds, baselineEvidenceIds) {
  return scoreVerdict({ answers: response.answers, thresholds, model: response.model, structuredFindings: review.findings,
    fixIds, policyIds, baselineIds, fixEvidenceIds, baselineEvidenceIds });
}

function redactJudgeState(value, clean) {
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value)) return value.map((item) => redactJudgeState(item, clean));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .map(([key, item]) => [clean(key), redactJudgeState(item, clean)]));
  return value;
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
      const inputs = settlementInputs(review);
      const { priors, fixIds, policyIds, baselineIds } = inputs;
      const policyChanges = policyIds.length ? await this.mirror.policyChanges(review) : undefined;
      const trustedPolicy = review.policy.review_policy_text;
      const fixEvidence = fixIds.length ? await this.mirror.codeFixEvidence(review, fixIds) : {};
      const baseline = baselineIds.length && trustedPolicy ? await this.mirror.baselineEvidence(review) : { excerpts: {} };
      const options = { secrets: [this.token, this.judgeToken], limit: Infinity };
      const clean = (value) => sanitize(value, options);
      // Secret removal may erase multiple patch lines. Never ask the judge to
      // infer baseline reachability from a diff missing parts of its hunks.
      const baselineDiff = baseline.diff?.includes('-----BEGIN ') &&
        clean(baseline.diff).split('\n').length !== baseline.diff.split('\n').length ? undefined : baseline.diff;
      const body = buildVerdictRequest({ prTitle: review.prTitle, reportText: review.reportText,
        priorFindings: priors.filter(({ id }) => fixIds.includes(id)), fixEvidence,
        policyPriors: priors.filter(({ id }) => policyIds.includes(id)),
        baselinePriors: priors.filter(({ id }) => baselineIds.includes(id)), baselineEvidence: baseline.excerpts,
        baselineDiff, trustedPolicy,
        replies: review.replies, structuredFindings: review.findings, policyChanges, model: thresholds.model });
      // Redact before JSON encoding: a PEM match may consume its string, but never
      // other fields or closing syntax. Do not truncate verdict inputs.
      body.state = redactJudgeState(body.state, clean);
      // OMP 18.8.7 rejects pinned judge IDs. Use hosted TypeSafe without an alias
      // fallback; its credential remains in this trusted web process only.
      const response = await this.judgeImpl({ gatewayUrl: 'https://api.typesafe.ai', token: this.judgeToken, body, fetchImpl: this.fetchImpl });
      return { ...response, request_ids: [response.requestId], thresholds,
        ...score(review, response, thresholds, inputs, Object.keys(fixEvidence), baselineDiff ? Object.keys(baseline.excerpts) : []) };
    } catch {
      // Provider/configuration errors are evidence of no verdict, not permission to approve.
      return { decision: 'ambiguous', reason: 'verdict_unavailable', request_ids: [] };
    }
  }
  async carry(review) {
    try {
      const thresholds = await this.mirror.thresholds(review.carry.main_sha);
      const { validatedPolicyReclassifiedIds, validatedCodeFixIds, validatedBaselineIds, ...verdict } = review.verdict;
      const rescored = score(review, verdict, thresholds, settlementInputs(review), validatedCodeFixIds);
      // Do not change finding history by carrying a verdict under stricter thresholds.
      if (validatedPolicyReclassifiedIds?.some((id) => !rescored.validatedPolicyReclassifiedIds?.includes(id))
        || validatedCodeFixIds?.some((id) => !rescored.validatedCodeFixIds?.includes(id))
        || validatedBaselineIds?.length) {
        return { ...verdict, thresholds, ...rescored, decision: 'ambiguous' };
      }
      return { ...verdict, thresholds, ...rescored };
    } catch {
      return { decision: 'ambiguous', reason: 'verdict_unavailable', request_ids: [] };
    }
  }
}