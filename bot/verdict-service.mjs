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

function score(review, response, thresholds, { fixIds, policyIds, baselineIds }, { fixes, policy, baselines }) {
  return scoreVerdict({ answers: response.answers, thresholds, model: response.model, structuredFindings: review.findings,
    fixIds, policyIds, baselineIds, fixEvidenceIds: fixes, policyEvidenceIds: policy, baselineEvidenceIds: baselines });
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

function authorizedEvidence({ fixes, policyChanges, baseline, trustedPolicy }, options) {
  const intact = (value) => verificationIntact(value, options);
  const filter = (entries) => Object.fromEntries(Object.entries(entries).filter(([, value]) => intact(value)));
  const originalDiffs = filter(fixes.originalDiffs);
  const fixEvidence = Object.fromEntries(Object.entries(fixes.excerpts).filter(([, excerpts]) =>
    intact(excerpts) && excerpts.every(({ side, sha }) => side !== 'original' || Object.hasOwn(originalDiffs, sha))));
  const referenced = new Set(Object.values(fixEvidence).flatMap((excerpts) =>
    excerpts.filter(({ side }) => side === 'original').map(({ sha }) => sha)));
  const baselineDiff = baseline.diff && trustedPolicy && intact(baseline.diff) && intact(trustedPolicy) ? baseline.diff : undefined;
  return {
    fixEvidence, originalDiffs: Object.fromEntries([...referenced].map((sha) => [sha, originalDiffs[sha]])),
    policyChanges: filter(policyChanges),
    baselineEvidence: baselineDiff ? filter(baseline.excerpts) : {},
    baselineDiff, trustedPolicy: baselineDiff ? trustedPolicy : undefined,
  };
}

// These fields have already been checked byte-for-byte before authorizing a question.
const PINNED_EVIDENCE = new Set(['code_fix_evidence', 'original_fix_diffs', 'trusted_policy_changes',
  'baseline_evidence', 'baseline_pr_diff', 'trusted_policy']);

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
      const policyChanges = policyIds.length ? await this.mirror.policyChanges(review) : {};
      const trustedPolicy = review.policy.review_policy_text;
      const fixes = fixIds.length ? await this.mirror.codeFixEvidence(review, fixIds) : { excerpts: {}, originalDiffs: {} };
      const baseline = baselineIds.length && trustedPolicy ? await this.mirror.baselineEvidence(review) : { excerpts: {} };
      const options = { secrets: [this.token, this.judgeToken], limit: Infinity };
      const evidence = authorizedEvidence({ fixes, policyChanges, baseline, trustedPolicy }, { ...options, neutralizeMentions: false });
      const body = buildVerdictRequest({ prTitle: review.prTitle, reportText: review.reportText,
        priorFindings: priors.filter(({ id }) => fixIds.includes(id)),
        policyPriors: priors.filter(({ id }) => policyIds.includes(id)),
        baselinePriors: priors.filter(({ id }) => baselineIds.includes(id)), ...evidence,
        replies: review.replies, structuredFindings: review.findings, model: thresholds.model });
      const clean = (value) => sanitize(value, options);
      for (const [key, value] of Object.entries(body.state)) {
        if (!PINNED_EVIDENCE.has(key)) body.state[key] = redactJudgeState(value, clean);
      }
      // OMP 18.8.7 rejects pinned judge IDs. Use hosted TypeSafe without an alias
      // fallback; its credential remains in this trusted web process only.
      const response = await this.judgeImpl({ gatewayUrl: 'https://api.typesafe.ai', token: this.judgeToken, body, fetchImpl: this.fetchImpl });
      return { ...response, request_ids: [response.requestId], thresholds,
        ...score(review, response, thresholds, inputs, {
          fixes: Object.keys(evidence.fixEvidence), policy: Object.keys(evidence.policyChanges),
          baselines: Object.keys(evidence.baselineEvidence),
        }) };
    } catch {
      // Provider/configuration errors are evidence of no verdict, not permission to approve.
      return { decision: 'ambiguous', reason: 'verdict_unavailable', request_ids: [] };
    }
  }
  async carry(review) {
    try {
      const thresholds = await this.mirror.thresholds(review.carry.main_sha);
      const { validatedPolicyReclassifiedIds, validatedCodeFixIds, validatedBaselineIds, ...verdict } = review.verdict;
      const rescored = score(review, verdict, thresholds, settlementInputs(review),
        { fixes: validatedCodeFixIds, policy: validatedPolicyReclassifiedIds });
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