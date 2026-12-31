import { createHash } from 'node:crypto';
import { APPROVER_NAMES } from './identity.mjs';
import { findingsForPublication } from './verdict.mjs';
import { DEFAULT_REVIEW_MAX_TIME } from './runner.mjs';

const LARGE_PR_CHANGED_LINES = 10_000;

export function prContextDigest(pr) {
  return createHash('sha256').update(JSON.stringify([pr.title, pr.body ?? ''])).digest('hex');
}

export function requiresCurrentPrContext(review) {
  return review.sameHeadRereview || review.carry?.kind === 'deferral_settlement'
    || Boolean(review.carried_forward_from) || review.review_route?.scope === 'delta';
}

export function sanitize(text, { secrets = [], limit = 65000, neutralizeMentions = true } = {}) {
  let result = String(text ?? '');
  for (const secret of secrets.filter((value) => typeof value === 'string' && value.length)) result = result.split(secret).join('[redacted]');
  result = result.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/gu, '[redacted]')
    .replace(/sk-ant-[A-Za-z0-9_-]+|sk-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_.-]*/gu, '[redacted]');
  if (neutralizeMentions) result = result.replace(/@(?=[A-Za-z0-9_-])/gu, '@\u200B');
  const suffix = '\n…[truncated]';
  return result.length > limit ? result.slice(0, Math.max(0, limit - suffix.length)) + suffix : result;
}
export function buildCheckOutput(review, { secrets = [], blockerDescription } = {}) {
  const evidence = review.result?.evidence ?? {};
  const reasons = review.result?.reasons ?? [];
  const refused = reasons.includes('provider_refused');
  const largePrNonPass = review.result?.pass === false && review.pr_changed_lines >= LARGE_PR_CHANGED_LINES
    && (refused || reasons.includes('max_time'));
  const clean = (value) => sanitize(typeof value === 'string' ? value : JSON.stringify(value ?? 'none'), { secrets });
  const policy = review.policy ?? {};
  const findings = findingsForPublication(review);
  const reads = evidence.toolReads ?? [];
  const fallback = (evidence.modelChanges ?? []).filter((change) => change.role === 'fallback');
  const agreement = review.verdict?.sameHeadFixAgreement;
  const fields = [
    ['repo', review.repo], ['pr', review.pr], ['base_sha', review.base_sha], ['head_sha', review.head_sha],
    ['commit_set', review.commits ?? []], ['ci_run', review.ci ?? 'none'], ['policy.revision', policy.revision],
    ['policy.review_policy_path', policy.review_policy_path], ['policy.review_policy_sha256', policy.review_policy_sha256],
    ['policy.review_policy_source', policy.review_policy_source],
    ['policy.review_role', policy.review_role],
    ['policy.source', policy.source],
    ['reviewer.provider/model/effort', `${evidence.servedModel ?? 'unavailable'} ${evidence.thinkingLevel ?? 'unavailable'}`],
    ['reviewer.scope', review.review_route?.scope], ['reviewer.full_review', review.review_route?.full_review],
    ['reviewer.conflict_replay', review.review_route?.conflict_replay],
    ['reviewer.session_id', evidence.id], ['reviewer.fallback', fallback.length ? fallback : 'none'],
    ['reviewer.account_pin', evidence.credentialPin ?? 'gateway-resolved'],
    ['overlay', 'unadvised-review.yml + reviewer-overlay.yml'], ['advisor', 'disabled'], ['tools', 'read,grep,glob'],
    ['max_time', review.max_time ?? (review.exit ? DEFAULT_REVIEW_MAX_TIME : 'none')],
    ['pr_changed_lines', review.pr_changed_lines], ['source_inspection', { head_sha: review.source_review_head ?? review.head_sha,
      count: reads.length, paths: reads.slice(0, 50).map((read) => read.path) }],
    ['transcript_ref', review.transcript ?? 'none'], ['prior_review', review.prior_review ?? 'none'],
    ['exit_state', review.exit ?? 'none'], ['non-pass reasons', reasons],
    ['verdict.decision', review.verdict?.decision ?? 'none'], ['verdict.reason', review.verdict?.reason ?? 'none'],
    ['verdict.model', review.verdict?.model ?? 'none'], ['verdict.request_ids', review.verdict?.request_ids ?? []],
    ['verdict.probabilities', review.verdict?.answers ?? {}], ['verdict.thresholds', review.verdict?.thresholds ?? 'none'],
    ['thresholds.source', review.verdict?.thresholds?.source ?? 'none'],
    ['verdict.thresholds_sha256', review.verdict?.thresholds?.sha256 ?? 'none'],
    ['verdict.usage', review.verdict?.usage ?? 'none'], ['verdict.latency_ms', review.verdict?.latencyMs ?? 'none'],
    ['approval', review.approval ?? 'none'], ['carry', review.carry ?? 'none'],
    ['findings.source_head', review.source_review_head ?? review.head_sha],
  ];
  const table = ['| id | severity | status | file:line | title |', '|---|---|---|---|---|'];
  const details = [];
  const withdrawalNotices = [];
  for (const [index, proposal] of (review.findings ?? []).entries()) {
    if (proposal.disposition !== 'withdrawn' || proposal.closure || findings[index].status !== 'still_open') continue;
    const { id } = proposal;
    const reason = review.withdrawalFailures?.[id] ?? (review.verdict?.withdrawalRejectedIds?.includes(id)
      ? 'the cited counter-evidence did not verify the proposed withdrawal'
      : 'the withdrawal did not receive a verified judge decision');
    withdrawalNotices.push(
      `${id}: the reviewer withdrew this blocker, but the bot cannot accept that: ${reason.replace(/[\r\n]+/gu, ' ')}. Next: push a fix, post /rereview, or an approver posts /waive ${id} with a reason.`);
  }
  for (const finding of findings) {
    const { id, severity, status, resolution_reason, disposition, closure } = finding;
    const label = status === 'resolved' ? disposition ?? status : status;
    const reason = disposition === 'waived' && closure
      ? `Approver ${closure.actor}: ${String(resolution_reason).replace(/[^\p{L}\p{N}\s]/gu, (char) => `&#${char.codePointAt(0)};`)}`
      : resolution_reason;
    const useOrigin = review.priorFindingIds?.includes(id) && (status === 'still_open'
      || (status === 'resolved' && !review.result?.baselineIds?.includes(id)));
    const description = useOrigin ? blockerDescription?.(id) : finding;
    const location = description ? `${useOrigin ? 'originally ' : ''}${description.file}:${description.line}` : '';
    const title = description?.title ?? `finding ${id}`;
    table.push(`| ${id} | ${severity} | ${label} | ${location} | ${title} |`);
    details.push(`${id} ${severity} ${label}${location ? `: ${location}` : ''}\n${title}`
      + (description ? `\nCategory: ${description.category ?? 'unavailable'}\nScenario: ${description.scenario}` : '')
      + `\nResolution: ${reason ?? ''}`
      + (description?.category === 'simplicity'
        ? `\nStock replacement: ${description.stock_replacement}\nIntroduced by PR: ${description.introduced_by_pr}` : ''));
  }
  const manifest = findings.map(({ id, severity, status, file, line }) => ({
    id, severity, status, path: clean(file), line,
  }));
  const envelope = `<!-- dlq-findings v1 ${Buffer.from(JSON.stringify(manifest)).toString('base64')} -->`;
  // Reserve the final line before truncating prose. Never publish a partial manifest.
  const suffix = `\n${envelope.length <= 64_980 ? envelope : '<!-- dlq-findings unavailable -->'}`;
  return {
    title: sanitize(`codex-review ${review.outcome} · ${(evidence.servedModel ?? 'unavailable').split('/').at(-1)} ${evidence.thinkingLevel ?? 'unknown'} · ${review.head_sha.slice(0, 12)}`, { secrets, limit: 256 }),
    summary: sanitize((largePrNonPass
      ? 'PR too large to review in one pass: split it, or request a Hestia Override.\nSize is a heuristic, not a confirmed cause.\n\n'
      : refused ? 'provider refused; no review performed\n\n' : '')
      + (review.verifyPriorOnly && !review.carried_forward_from
        ? 'Review round cap reached: new findings below P0 are advisory.\n'
          + (findings.some(({ status, severity }) => status === 'new' && severity === 'blocking')
            ? `Project Main: triage the new P0 on this exact head (${review.head_sha}).\n\n` : '\n') : '')
      + fields.map(([key, value]) => `${key}: ${clean(value)}`
        + (key === 'verdict.decision' && withdrawalNotices.length ? `\n\n${withdrawalNotices.join('\n\n')}\n` : '')).join('\n')
      + (review.carried_forward_from ? `\ncarried_forward_from ${review.carried_forward_from}` : '')
      + (agreement ? `\n${agreement.findingIds.join(', ')} accepted by two reviews of ${agreement.headSha} (earlier review record ${agreement.priorReviewId}). The original fix scores did not meet the ${agreement.priorResolvedMin} threshold.` : '')
      + (review.waitingForHuman ? `\nverdict: ambiguous after re-review; waiting for a human (override: ${APPROVER_NAMES})`
        : review.result?.pass && review.verdict?.decision === 'ambiguous' && !review.verdict.reason
          ? '\nverdict: ambiguous; eligible for automatic re-review. No override requested at this stage. If no new codex-review starts, comment /rereview.'
          : '')
      + (findings.some(({ severity }) => severity === 'P2' || severity === 'P3')
        ? '\nP2/P3 are advisory; no fix, deferral, or reply is required.' : '')
      + '\n\n' + table.join('\n'), { secrets }),
    text: sanitize(details.join('\n\n')
      + '\n\nSuggestions:\n' + (review.suggestions ?? []).map((suggestion) => `${suggestion.file}:${suggestion.line} ${suggestion.text}`).join('\n'),
      { secrets, limit: 65_000 - suffix.length }) + suffix,
  };
}
