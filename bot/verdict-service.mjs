import { buildVerdictRequest, callJev, scoreVerdict } from './verdict.mjs';
import { sanitize } from './evidence.mjs';
import { substantivePolicy } from './review-policy.mjs';
import { FIX_EVIDENCE_PROTOCOL, MAX_FIX_EXCERPT_BYTES, parseFixProof } from './fix-evidence.mjs';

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
  return { priors, fixIds, policyIds, baselineIds, withdrawals, resolved };
}

function score(review, response, thresholds, { fixIds, policyIds, baselineIds }, { eligibleFixIds, policy, baselines, carry }) {
  return scoreVerdict({ answers: response.answers, thresholds, model: response.model, structuredFindings: review.findings,
    fixIds, policyIds, baselineIds, eligibleFixIds, policyEvidenceIds: policy, baselineEvidenceIds: baselines,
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
const PINNED_EVIDENCE = new Set(['trusted_policy_changes', 'trusted_policy', 'withdrawal_evidence', 'fix_evidence']);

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
      const { priors, fixIds, policyIds, baselineIds, withdrawals, resolved } = inputs;
      const judgePolicyIds = policyIds.filter((id) => !review.result.freshPolicyReclassifiedIds?.includes(id));
      const policyChanges = judgePolicyIds.length ? await this.mirror.policyChanges(review, judgePolicyIds) : {};
      const options = { secrets: [this.token, this.judgeToken, ...this.secrets], limit: Infinity };
      const pinnedOptions = { ...options, neutralizeMentions: false };
      const evidence = authorizedEvidence({ policyChanges, withdrawals, withdrawalEvidence: review.withdrawalEvidence,
        trustedPolicy: baselineIds.length ? substantivePolicy(review.policy.review_policy_text) : undefined }, pinnedOptions);
      const fixEvidence = {}, baseDeletionPaths = {};
      const ordinaryIds = new Set(fixIds.filter((id) => !withdrawals.has(id)));
      if (review.fix_evidence_protocol === FIX_EVIDENCE_PROTOCOL) {
        for (const prior of priors) {
          const { id } = prior;
          if (!ordinaryIds.has(id)) continue;
          const { fixing_citation, resolution_reason: explanation } = resolved.get(id);
          if (typeof explanation !== 'string' || !explanation.trim() || Buffer.byteLength(explanation) > MAX_FIX_EXCERPT_BYTES
            || !verificationIntact(explanation, pinnedOptions)) continue;
          const proof = parseFixProof(fixing_citation, prior);
          if (!proof) continue;
          const excerpt = await this.mirror.fixExcerpt(review, proof, id, pinnedOptions.secrets);
          if (!excerpt || !verificationIntact(excerpt, pinnedOptions)) continue;
          fixEvidence[id] = { explanation, excerpt };
          if (proof.kind === 'base') baseDeletionPaths[id] = proof.file;
        }
      }
      const eligibleFixIds = fixIds.filter((id) => Object.hasOwn(evidence.withdrawalEvidence, id) || Object.hasOwn(fixEvidence, id));
      // Ordinary-fix payloads enter only through fix_evidence. Rebuild the
      // report on the wire instead of reusing its unfiltered JSON.
      const structuredFindings = ordinaryIds.size ? review.findings.map((finding) => {
        const { id, status, severity } = finding;
        return status === 'resolved' && ordinaryIds.has(id) ? { id, status, severity } : finding;
      }) : review.findings;
      const reportText = ordinaryIds.size
        ? JSON.stringify({ findings: structuredFindings, suggestions: review.suggestions ?? [] }) : review.reportText;
      const body = buildVerdictRequest({ prTitle: review.prTitle, reportText,
        priorFindings: priors.filter(({ id }) => eligibleFixIds.includes(id))
          .map((prior) => evidence.withdrawalEvidence[prior.id]?.original ?? prior),
        policyPriors: priors.filter(({ id }) => judgePolicyIds.includes(id)),
        baselinePriors: priors.filter(({ id }) => baselineIds.includes(id)), ...evidence, fixEvidence,
        replies: review.replies, structuredFindings, model: thresholds.model });
      const clean = (value) => sanitize(value, options);
      for (const [key, value] of Object.entries(body.state)) {
        if (!PINNED_EVIDENCE.has(key)) body.state[key] = redactJudgeState(value, clean);
      }
      // OMP 18.8.7 rejects pinned judge IDs. Use hosted TypeSafe without an alias
      // fallback; its credential remains in this trusted web process only.
      const response = await this.judgeImpl({ gatewayUrl: 'https://api.typesafe.ai', token: this.judgeToken, body, fetchImpl: this.fetchImpl });
      if (Object.keys(baseDeletionPaths).length) review.baseDeletionPaths = baseDeletionPaths;
      return { ...response, request_ids: [response.requestId], thresholds,
        ...score(review, response, thresholds, inputs, {
          eligibleFixIds, policy: Object.keys(evidence.policyChanges),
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