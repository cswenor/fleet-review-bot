import { buildVerdictRequest, callJev, onlyLowFixScores, scoreVerdict } from './verdict.mjs';
import { sanitize } from './evidence.mjs';
import { substantivePolicy } from './review-policy.mjs';

function settlementInputs(review) {
  const closed = new Set(review.findings.filter(({ closure }) => closure).map(({ id }) => id));
  const policyIds = (review.result.policyReclassifiedIds ?? []).filter((id) => !closed.has(id));
  const baselineIds = (review.result.baselineIds ?? []).filter((id) => !closed.has(id));
  const priors = review.priorFindings.filter(({ id, severity }) => severity === 'blocking' && !closed.has(id));
  const resolved = new Map(review.findings.filter(({ status }) => status === 'resolved').map((finding) => [finding.id, finding]));
  const fixIds = priors.filter(({ id }) => resolved.has(id) && !baselineIds.includes(id) && !policyIds.includes(id))
    .map(({ id }) => id);
  const withdrawals = new Map(fixIds.filter((id) => resolved.get(id).disposition === 'withdrawn')
    .map((id) => [id, resolved.get(id)]));
  return { priors, fixIds, policyIds, baselineIds, withdrawals };
}

export function canAgreeOnFixes(review, unverified = []) {
  if (!review.result?.pass || review.carried_forward_from || !unverified.length || !review.verdict
    || review.findings.some(({ severity, status }) => severity === 'blocking' && status !== 'resolved')) return false;
  const { fixIds, policyIds, baselineIds, withdrawals } = settlementInputs(review);
  const { verdict } = review;
  // A passing transcript alone doesn't prove the cited lines were displayed.
  // A sub-threshold withdrawal has no judge-verified counter-evidence.
  return unverified.every((id) => fixIds.includes(id) && !withdrawals.has(id)
    && !review.unknownOriginalSourceIds?.includes(id) && review.result.displayedFixCitationIds?.includes(id))
    && policyIds.every((id) => verdict.validatedPolicyReclassifiedIds?.includes(id))
    && baselineIds.every((id) => verdict.validatedBaselineIds?.includes(id))
    && onlyLowFixScores(verdict, fixIds, unverified);
}

function score(review, response, thresholds, { fixIds, policyIds, baselineIds }, { eligibleFixIds, policy, baselines, carry, agreedFixIds }) {
  return scoreVerdict({ answers: response.answers, thresholds, model: response.model, structuredFindings: review.findings,
    fixIds, policyIds, baselineIds, eligibleFixIds, policyEvidenceIds: policy, baselineEvidenceIds: baselines, agreedFixIds,
    freshPolicyReclassifiedIds: carry ? undefined : review.result.freshPolicyReclassifiedIds?.filter((id) => policyIds.includes(id)),
    freshPolicyFallbackIds: carry ? undefined : review.result.freshPolicyFallbackIds?.filter((id) => policyIds.includes(id)) });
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

function authorizedEvidence({ policyChanges, trustedPolicy, withdrawals, withdrawalEvidence }, options) {
  const intact = (value) => verificationIntact(value, options);
  return {
    policyChanges: Object.fromEntries(Object.entries(policyChanges).filter(([, value]) => intact(value))),
    trustedPolicy: typeof trustedPolicy === 'string' && trustedPolicy.trim() && intact(trustedPolicy)
      ? trustedPolicy : undefined,
    withdrawalEvidence: Object.fromEntries([...withdrawals].flatMap(([id, finding]) => {
      const evidence = withdrawalEvidence?.[id];
      return evidence && intact(evidence) && intact(finding.resolution_reason) ? [[id, evidence]] : [];
    })),
  };
}

// These fields have already been checked byte-for-byte before authorizing a question.
const PINNED_EVIDENCE = new Set(['trusted_policy_changes', 'trusted_policy', 'withdrawal_evidence']);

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
      const { priors, fixIds, policyIds, baselineIds, withdrawals } = inputs;
      const judgePolicyIds = policyIds.filter((id) => !review.result.freshPolicyReclassifiedIds?.includes(id));
      const policyChanges = judgePolicyIds.length ? await this.mirror.policyChanges(review, judgePolicyIds) : {};
      const options = { secrets: [this.token, this.judgeToken, ...this.secrets], limit: Infinity };
      const evidence = authorizedEvidence({ policyChanges, withdrawals, withdrawalEvidence: review.withdrawalEvidence,
        trustedPolicy: baselineIds.length ? substantivePolicy(review.policy.review_policy_text) : undefined },
      { ...options, neutralizeMentions: false });
      const eligibleFixIds = fixIds.filter((id) => !withdrawals.has(id) || Object.hasOwn(evidence.withdrawalEvidence, id));
      const body = buildVerdictRequest({ prTitle: review.prTitle, reportText: review.reportText,
        priorFindings: priors.filter(({ id }) => eligibleFixIds.includes(id))
          .map((prior) => evidence.withdrawalEvidence[prior.id]?.original ?? prior),
        policyPriors: priors.filter(({ id }) => judgePolicyIds.includes(id)),
        baselinePriors: priors.filter(({ id }) => baselineIds.includes(id)), ...evidence,
        replies: review.replies, structuredFindings: review.findings, model: thresholds.model });
      const clean = (value) => sanitize(value, options);
      for (const [key, value] of Object.entries(body.state)) {
        if (!PINNED_EVIDENCE.has(key)) body.state[key] = redactJudgeState(value, clean);
      }
      // OMP 18.8.7 rejects pinned judge IDs. Use hosted TypeSafe without an alias
      // fallback; its credential remains in this trusted web process only.
      const response = await this.judgeImpl({ gatewayUrl: 'https://api.typesafe.ai', token: this.judgeToken, body, fetchImpl: this.fetchImpl });
      const verdict = score(review, response, thresholds, inputs, {
        eligibleFixIds, policy: Object.keys(evidence.policyChanges),
        baselines: evidence.trustedPolicy ? baselineIds : [],
      });
      const withdrawalRejectedIds = Object.keys(evidence.withdrawalEvidence).filter((id) => {
        const value = response.answers?.[`prior_resolved_${id}`]?.noul;
        return Array.isArray(verdict.validatedCodeFixIds) && Number.isFinite(value)
          && value >= 0 && value < thresholds.priorResolvedMin;
      });
      return { ...response, request_ids: [response.requestId], thresholds, ...verdict,
        ...(withdrawalRejectedIds.length && { withdrawalRejectedIds }) };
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
      const { validatedCodeFixIds, validatedBaselineIds, sameHeadFixAgreement, ...verdict } = review.verdict;
      const inputs = settlementInputs(review);
      inputs.policyIds = inputs.policyIds.filter((id) => !settledPolicyIds?.includes(id));
      // Carry grants no new agreement. Keep the original acceptance limit so a
      // relaxation and later restoration of that limit don't lose the evidence.
      const agreement = verdict.decision === 'approve' && !verdict.reason
        && verdict.model === thresholds.calibratedModel
        && thresholds.priorResolvedMin <= sameHeadFixAgreement?.priorResolvedMin ? sameHeadFixAgreement : undefined;
      const rescored = score(review, verdict, thresholds, inputs,
        { eligibleFixIds: validatedCodeFixIds ?? [], carry: true, agreedFixIds: agreement?.findingIds });
      if (validatedCodeFixIds?.some((id) => !rescored.validatedCodeFixIds?.includes(id))
        || validatedBaselineIds?.length) {
        rescored.decision = 'ambiguous';
      }
      return { ...verdict, thresholds, ...rescored, ...settlements,
        ...(agreement && rescored.decision === 'approve' && { sameHeadFixAgreement: agreement }) };
    } catch {
      return { decision: 'ambiguous', reason: 'verdict_unavailable', request_ids: [], ...settlements };
    }
  }
}