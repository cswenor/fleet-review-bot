import { buildVerdictRequest, callJev, scoreVerdict } from './verdict.mjs';
import { sanitize } from './evidence.mjs';
import { substantivePolicy } from './review-policy.mjs';

function settlementInputs(review) {
  const policyIds = review.result.policyReclassifiedIds ?? [], baselineIds = review.result.baselineIds ?? [];
  const priors = review.priorFindings.filter(({ severity }) => severity === 'blocking');
  const resolved = new Set(review.findings.filter(({ status }) => status === 'resolved').map(({ id }) => id));
  const fixIds = priors.filter(({ id }) => resolved.has(id) && !baselineIds.includes(id) && !policyIds.includes(id))
    .map(({ id }) => id);
  return { priors, fixIds, policyIds, baselineIds };
}

function score(review, response, thresholds, { fixIds, policyIds, baselineIds }, { eligibleFixIds, policy, baselines, carry }) {
  return scoreVerdict({ answers: response.answers, thresholds, model: response.model, structuredFindings: review.findings,
    fixIds, policyIds, baselineIds, eligibleFixIds, policyEvidenceIds: policy, baselineEvidenceIds: baselines,
    freshPolicyReclassifiedIds: carry ? undefined : review.result.freshPolicyReclassifiedIds,
    freshPolicyFallbackIds: carry ? undefined : review.result.freshPolicyFallbackIds });
}

function redactJudgeState(value, clean) {
  if (typeof value === 'string') return clean(value);
  if (Array.isArray(value)) return value.map((item) => redactJudgeState(item, clean));
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value)
    .map(([key, item]) => [clean(key), redactJudgeState(item, clean)]));
  return value;
}

function verificationIntact(value, options) {
  if (typeof value === 'string') return sanitize(value, options) === value;
  return !value || typeof value !== 'object' ||
    Object.entries(value).every(([key, item]) => verificationIntact(key, options) && verificationIntact(item, options));
}

function authorizedEvidence({ policyChanges, trustedPolicy }, options) {
  const intact = (value) => verificationIntact(value, options);
  return {
    policyChanges: Object.fromEntries(Object.entries(policyChanges).filter(([, value]) => intact(value))),
    trustedPolicy: typeof trustedPolicy === 'string' && trustedPolicy.trim() && intact(trustedPolicy)
      ? trustedPolicy : undefined,
  };
}

// These fields have already been checked byte-for-byte before authorizing a question.
const PINNED_EVIDENCE = new Set(['trusted_policy_changes', 'trusted_policy', 'prior_fix_evidence']);

async function ordinaryFixInput(mirror, review, priors, fixIds, clean, intact) {
  const fixEvidence = new Map();
  if (!fixIds.length) return { fixEvidence, ordinaryPriors: [], findings: review.findings, reportText: review.reportText };
  const proposed = new Set(fixIds);
  const byId = new Map(review.findings.map((finding) => [finding.id, finding]));
  for (const prior of priors) {
    if (!proposed.has(prior.id)) continue;
    const { resolution_reason: reason, fixing_citations: citations } = byId.get(prior.id);
    if (typeof reason !== 'string') continue;
    const explanation = clean(reason);
    if (explanation !== reason || !explanation.trim()) continue;
    const excerpts = await mirror.readFixExcerpts(review, prior, citations, intact);
    if (excerpts?.length) fixEvidence.set(prior.id, {
      head_sha: review.head_sha, explanation: explanation.trim(), excerpts,
    });
  }
  // Neither raw proposed reasons nor unverified locators are alternate fix evidence.
  const findings = review.findings.map((finding) => {
    if (!proposed.has(finding.id)) return finding;
    const { resolution_reason, fixing_citations, ...description } = finding;
    return description;
  });
  return { fixEvidence, findings, ordinaryPriors: priors.filter(({ id }) => fixEvidence.has(id)),
    reportText: JSON.stringify({ findings, suggestions: review.suggestions }) };
}

export class VerdictService {
  constructor({ mirror, token, judgeToken, log = (entry) => console.error(JSON.stringify(entry)),
    secrets = [], fetchImpl = fetch, judgeImpl = callJev }) {
    Object.assign(this, { mirror, token, judgeToken, log, secrets, fetchImpl, judgeImpl });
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
      const judgePolicyIds = policyIds.filter((id) => !review.result.freshPolicyReclassifiedIds?.includes(id));
      const policyChanges = judgePolicyIds.length ? await this.mirror.policyChanges(review, judgePolicyIds) : {};
      const options = { secrets: [this.token, this.judgeToken, ...this.secrets], limit: Infinity };
      const exactOptions = { ...options, neutralizeMentions: false };
      const evidence = authorizedEvidence({ policyChanges,
        trustedPolicy: baselineIds.length ? substantivePolicy(review.policy.review_policy_text) : undefined },
      exactOptions);
      const clean = (value) => sanitize(value, options);
      const { fixEvidence, ordinaryPriors, findings, reportText } = await ordinaryFixInput(
        this.mirror, review, priors, fixIds, clean, (value) => verificationIntact(value, exactOptions));
      const body = buildVerdictRequest({ prTitle: review.prTitle, reportText,
        priorFindings: ordinaryPriors, fixEvidence,
        policyPriors: priors.filter(({ id }) => judgePolicyIds.includes(id)),
        baselinePriors: priors.filter(({ id }) => baselineIds.includes(id)), ...evidence,
        replies: review.replies, structuredFindings: findings, model: thresholds.model });
      for (const [key, value] of Object.entries(body.state)) {
        if (!PINNED_EVIDENCE.has(key)) body.state[key] = redactJudgeState(value, clean);
      }
      // OMP 18.8.7 rejects pinned judge IDs. Use hosted TypeSafe without an alias
      // fallback; its credential remains in this trusted web process only.
      const response = await this.judgeImpl({ gatewayUrl: 'https://api.typesafe.ai', token: this.judgeToken, body, fetchImpl: this.fetchImpl });
      return { ...response, request_ids: [response.requestId], thresholds,
        ...score(review, response, thresholds, inputs, {
          eligibleFixIds: [...fixEvidence.keys()], policy: Object.keys(evidence.policyChanges),
          baselines: evidence.trustedPolicy ? baselineIds : [],
        }) };
    } catch (error) {
      // Provider/configuration errors are evidence of no verdict, not permission to approve.
      const options = { secrets: [this.token, this.judgeToken, ...this.secrets], limit: 500 };
      this.log({ event: 'verdict_unavailable', pr: review.pr, head_sha: review.head_sha,
        message: sanitize(error?.message ?? 'Verdict evaluation failed', options),
        status: Number.isInteger(error?.status) ? error.status : undefined,
        error_type: typeof error?.errorType === 'string' ? sanitize(error.errorType, options) : undefined });
      return { decision: 'ambiguous', reason: 'verdict_unavailable', request_ids: [] };
    }
  }
  async carry(review) {
    // Carry admits completed reviews only, excluding temporary policy ratings.
    // The source verdict's validated downgrades already settled in the ledger.
    const settledPolicyIds = review.verdict?.validatedPolicyReclassifiedIds;
    const settlements = settledPolicyIds?.length ? { validatedPolicyReclassifiedIds: settledPolicyIds } : {};
    try {
      const thresholds = await this.mirror.thresholds(review.carry.main_sha);
      const { validatedCodeFixIds, validatedBaselineIds, ...verdict } = review.verdict;
      const inputs = settlementInputs(review);
      inputs.policyIds = inputs.policyIds.filter((id) => !settledPolicyIds?.includes(id));
      const rescored = score(review, verdict, thresholds, inputs,
        { eligibleFixIds: validatedCodeFixIds ?? [], carry: true });
      if (validatedCodeFixIds?.some((id) => !rescored.validatedCodeFixIds?.includes(id))
        || validatedBaselineIds?.length) {
        rescored.decision = 'ambiguous';
      }
      return { ...verdict, thresholds, ...rescored, ...settlements };
    } catch {
      return { decision: 'ambiguous', reason: 'verdict_unavailable', request_ids: [], ...settlements };
    }
  }
}