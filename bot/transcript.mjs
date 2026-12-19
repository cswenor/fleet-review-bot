import { validJob } from './runner.mjs';
import { freshDowngradeDirectiveLine, freshDowngradeSeverities } from './review-policy.mjs';

const PRIMARY_MODEL = 'openai-codex/gpt-6.2-sol';
const FALLBACK_MODEL = 'anthropic/claude-opus-5-5';
const authorizedFallback = (change) => change.model === FALLBACK_MODEL
  && change.role === 'fallback' && change.resolvedModelIsFallback === true;

function isProviderRefusal({ provider, model, stopType, stopDetails, stopReason, errorMessage, providerPayload }, journal = false) {
  const codex = provider === 'openai-codex' && model === 'gpt-6.2-sol';
  if (!codex && !(provider === 'anthropic' && model === 'claude-opus-5-5')) return false;
  const type = journal ? stopType : stopDetails?.type;
  if (type === 'refusal' || type === 'sensitive') return true;
  if (journal || !codex) return false;
  // A completed Codex response can include a refusal without an error stop.
  if (providerPayload?.type === 'openaiResponsesHistory' && providerPayload.provider === provider
    && Array.isArray(providerPayload.items) && providerPayload.items.some((item) =>
      item?.type === 'message' && item.role === 'assistant' && Array.isArray(item.content)
      && item.content.some((part) => part?.type === 'refusal'))) return true;
  // OMP 18.22.2 puts the Codex provider diagnostic in the assistant error,
  // not in model prose, the runner streams, or a tool result.
  return stopReason === 'error' && typeof errorMessage === 'string'
    && /^Codex (?:error event|response failed)(?=[: ]|$)/u.test(errorMessage)
    && (/^Codex (?:error event|response failed): This content was flagged for possible cybersecurity risk\b/u.test(errorMessage)
      || / \(code=cyber_policy(?:, status=[^)\r\n]*)?\)$/u.test(errorMessage));
}
export function matchesReviewRoute(review, model, thinking, round1Thinking = thinking) {
  const route = review?.review_route;
  if (route?.scope === 'full' || route?.scope === undefined) thinking = round1Thinking;
  else if (route?.scope === 'delta') {
    if (route.full_review?.thinking !== round1Thinking
      || !/^[0-9a-f]{40}$/u.test(route.full_review?.head_sha ?? '')) return false;
  } else return false;
  return typeof model === 'string' && typeof thinking === 'string'
    && route?.model === model && route.thinking === thinking
    && review.result?.evidence?.servedModel === model && review.result.evidence.thinkingLevel === thinking;
}
export function parseSession(jsonlText) {
  const session = { id: null, modelChanges: [], thinkingLevel: null, servedModel: null,
    stopReason: null, exitKind: null, credentialPin: null, toolReads: [],
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
    finalText: '', json: null, jsonState: 'missing', malformed: false, errorMessages: [],
    assistantTurns: [], reportReceipt: null, providerRefused: false };
  const pendingTools = new Map();
  let fallbackAuthorized = false;
  for (const line of jsonlText.split('\n').filter((value) => value.trim())) {
    let entry;
    try { entry = JSON.parse(line); } catch { session.malformed = true; continue; }
    if (entry.type === 'session') session.id = entry.id;
    if (entry.type === 'model_change') {
      const change = { model: entry.model, role: entry.role ?? null,
        resolvedModelIsFallback: entry.resolvedModelIsFallback ?? false };
      session.modelChanges.push(change);
      fallbackAuthorized = authorizedFallback(change);
    }
    if (entry.type === 'thinking_level_change') session.thinkingLevel = entry.thinkingLevel;
    if (entry.type === 'credential_pin') session.credentialPin = {
      provider: entry.provider, hashPrefix: entry.hash.slice(0, 12) };
    if (entry.type === 'custom' && entry.customType === 'session_exit') session.exitKind = entry.data.kind;
    if (entry.type === 'custom' && entry.customType === 'tool_execution_start') {
      const { toolCallId, toolName, args } = entry.data;
      if (typeof toolCallId === 'string' && ['read', 'grep', 'glob'].includes(toolName)) {
        pendingTools.set(toolCallId, { toolName, path: args?.path ?? args?.pattern ?? null });
      }
    }
    if (entry.type === 'message' && entry.message?.role === 'toolResult') {
      const message = entry.message;
      const started = pendingTools.get(message.toolCallId);
      pendingTools.delete(message.toolCallId);
      if (started && message.toolName === started.toolName && message.isError === false) {
        session.toolReads.push({ ...started, toolCallId: message.toolCallId });
      }
    }
    if (entry.type === 'custom' && entry.customType === 'provider_refusal' && entry.data) {
      session.providerRefused ||= isProviderRefusal(entry.data, true);
    }
    if (entry.type !== 'message' || entry.message?.role !== 'assistant') continue;
    const message = entry.message;
    session.providerRefused ||= isProviderRefusal(message);
    if (message.stopReason === 'error' && typeof message.errorMessage === 'string') {
      session.errorMessages.push(message.errorMessage);
    }
    session.stopReason = message.stopReason;
    session.finalText = (message.content ?? []).filter((part) => part.type === 'text').map((part) => part.text).join('\n');
    const receipt = { provider: message.provider ?? null, model: message.model ?? null,
      servedModel: message.provider && message.model ? `${message.provider}/${message.model}` : null,
      usage: message.usage ?? null, stopReason: message.stopReason, fallbackAuthorized, thinking: session.thinkingLevel };
    session.assistantTurns.push(receipt);
    session.reportReceipt = receipt;
    session.servedModel = message.stopReason !== 'error' && message.usage?.totalTokens > 0
      ? receipt.servedModel : null;
    for (const key of Object.keys(session.usage)) session.usage[key] += message.usage?.[key] ?? 0;
  }
  const blocks = [...session.finalText.matchAll(/(?:^|\n)```json\s*\n([\s\S]*?)\n```/gu)];
  if (blocks.length) {
    session.jsonState = 'invalid';
    if (blocks.length === 1 && session.finalText.slice(blocks[0].index + blocks[0][0].length).trim() === '') {
      try { session.json = JSON.parse(blocks[0][1]); session.jsonState = 'parsed'; } catch { /* invalid JSON */ }
    }
  }
  return session;
}

function validReport(report) {
  return report && /^[0-9a-f]{40}$/u.test(report.reviewed_sha)
    && typeof report.inputs_sufficient === 'boolean' && typeof report.prior_findings_checked === 'boolean'
    && Array.isArray(report.findings) && report.findings.every((finding) =>
      (finding?.status === 'new' ? finding.id === null : typeof finding?.id === 'string' && /^F[1-9][0-9]*$/u.test(finding.id))
      && ['blocking', 'P2', 'P3'].includes(finding.severity)
      && ['correctness', 'security', 'data_integrity', 'contract', 'test', 'simplicity'].includes(finding.category)
      && (finding.category !== 'simplicity' || (typeof finding.stock_replacement === 'string'
        && finding.stock_replacement.trim().length > 0 && typeof finding.introduced_by_pr === 'boolean'
        && (finding.introduced_by_pr || finding.severity === 'P3' || finding.status === 'resolved')))
      && ['new', 'still_open', 'resolved'].includes(finding.status)
      && (finding.baseline_base_line == null || (finding.status === 'resolved'
        && finding.severity === 'blocking' && finding.introduced_by_pr === false
        && Number.isSafeInteger(finding.baseline_base_line) && finding.baseline_base_line > 0))
      && typeof finding.file === 'string' && Number.isInteger(finding.line) && finding.line >= 1
      && typeof finding.title === 'string' && typeof finding.scenario === 'string'
      && (typeof finding.resolution_reason === 'string'
        || (finding.status !== 'resolved' && finding.resolution_reason == null)))
    && Array.isArray(report.suggestions) && report.suggestions.every((suggestion) =>
      typeof suggestion?.file === 'string' && Number.isInteger(suggestion.line) && suggestion.line >= 0
      && typeof suggestion.text === 'string');
}

// omp://tools/read.md: recognize complete suffixes only. The full exported-entry
// inventory enforces literal file/directory precedence; Git names are not inferred.
function isReadSelector(suffix) {
  if (!suffix.startsWith(':')) return false;
  const parts = suffix.slice(1).split(':');
  const isRange = (value) => value.split(',').every((part) => {
    if (/^-[1-9]\d*$/u.test(part)) return true;
    const match = /^L?([1-9]\d*)(?:(-|\.\.|\+)L?([1-9]\d*)?)?$/u.exec(part);
    return Boolean(match) && (match[2] !== '+' || match[3] !== undefined)
      && (!match[3] || match[2] === '+' || Number(match[3]) >= Number(match[1]));
  });
  if (parts.length === 1) return ['raw', 'img', 'conflicts'].includes(parts[0]) || isRange(parts[0]);
  return parts.length === 2 && ((parts[0] === 'raw' && isRange(parts[1]))
    || (isRange(parts[0]) && parts[1] === 'raw'));
}

export function* resolutionCitations(text) {
  if (typeof text !== 'string') return;
  for (const match of text.matchAll(/(?:^|[\s`(])([^\s`(][^\s`]*):([1-9]\d*(?:-[1-9]\d*)?(?:,[1-9]\d*(?:-[1-9]\d*)?)*)(?=$|[\s`),.;])/gu)) {
    const path = match[1].replace(/^(?:\.\/)+/u, '').replace(/^\/work\/repo\//u, '');
    if (!path.includes('://') && !/^review\/(?:symlinks\/)?prior\//u.test(path) && isReadSelector(`:${match[2]}`)) {
      yield { path, lines: match[2] };
    }
  }
}

const policyCitation = new Set(['.github/review-policy.md']);

function citesPolicyCriterion(text, directiveLine) {
  for (const { path, lines } of resolutionCitations(text)) {
    if (policyCitation.has(path) && lines.split(',').some((range) => {
      const [start, end = start] = range.split('-');
      return Number(start) !== directiveLine || Number(end) !== directiveLine;
    })) return true;
  }
  return false;
}

function completePriorFindings(report, priors, entries, inspected, reviewPolicyHash, reviewCriteriaHash, policyDirectiveLine, priorPolicies,
  policyReclassifiedIds, baselineIds, trustedFullReviewPolicy, freshPolicyReclassifiedIds, freshPolicyFallbackIds) {
  if (report?.prior_findings_checked !== true || !Array.isArray(report.findings)) return false;
  const directories = new Set();
  for (const entry of entries) {
    if (entry.endsWith('/')) directories.add(entry.slice(0, -1));
    for (let slash = entry.indexOf('/'); slash >= 0; slash = entry.indexOf('/', slash + 1)) {
      directories.add(entry.slice(0, slash));
    }
  }
  const files = new Set([...entries].filter((entry) => !entry.endsWith('/') && !directories.has(entry)));
  const byId = new Map();
  for (const finding of report.findings) if (finding?.id != null) {
    if (byId.has(finding.id)) return false;
    byId.set(finding.id, finding);
  }
  const freshDowngrades = freshDowngradeSeverities(trustedFullReviewPolicy);
  return priors.every((prior) => {
    const { id, severity } = prior;
    const finding = byId.get(id);
    if (finding?.baseline_base_line !== undefined) {
      if (severity !== 'blocking' || !files.has(`review/base/${finding.file}`)
        || !files.has(`review/head/${finding.file}`)
        || !inspected(`review/base/${finding.file}`) || !inspected(`review/head/${finding.file}`)
        || !citesPolicyCriterion(finding.resolution_reason, policyDirectiveLine)) return false;
      baselineIds.push(id);
      return true;
    }
    if (finding?.status === 'resolved') {
      for (const { path } of resolutionCitations(finding.resolution_reason)) {
        if (path.startsWith('review/original/')) {
          if (path === `review/original/${id}.txt` && inspected(path)) return true;
        } else if (files.has(path) || files.has(path.replace(/^review\/(?:head|base)\//u, ''))) return true;
      }
      return false;
    }
    if (finding?.status !== 'still_open') return false;
    if (severity !== 'blocking' || finding.severity === 'blocking') return true;
    const receipt = priorPolicies[id];
    const compareCriteria = receipt?.criteria_sha256 !== undefined && reviewCriteriaHash !== undefined;
    const priorHash = compareCriteria ? receipt.criteria_sha256 : receipt?.sha256;
    const currentHash = compareCriteria ? reviewCriteriaHash : reviewPolicyHash;
    const legacy = /^[0-9a-f]{64}$/u.test(priorHash ?? '') && /^[0-9a-f]{64}$/u.test(currentHash ?? '')
      && priorHash !== currentHash && citesPolicyCriterion(finding.resolution_reason, policyDirectiveLine);
    const headPath = `review/head/${prior.file}`;
    const fresh = freshDowngrades.includes(finding.severity) && prior.blocker_origin?.matches_current === true
      && finding.file === prior.file && finding.category === prior.category && finding.title === prior.title
      && finding.scenario === prior.scenario && files.has(headPath) && inspected(headPath);
    if (!legacy && !fresh) return false;
    if (fresh) (legacy ? freshPolicyFallbackIds : freshPolicyReclassifiedIds).push(id);
    policyReclassifiedIds.push(id);
    return true;
  });
}

const p0Exception = (finding) => finding.severity === 'blocking'
  && ['security', 'data-loss', 'outage'].includes(finding.p0_scope_exception);

const sameDefect = (a, b) => a.category === b.category && a.title === b.title && a.scenario === b.scenario;
const sameSite = (a, b) => a.file === b.file && a.line === b.line;

function effectiveReport(report, deltaPaths, calibrateNewFindings, capped) {
  const findings = [];
  let suggestions = capped ? [] : report.suggestions;
  const admitted = capped ? [] : null;
  const priorDispositions = capped ? new Map(report.findings.filter(({ id }) => id != null)
    .map((finding) => [finding.id, finding])) : null;
  for (let finding of report.findings) {
    // Existing blocker IDs settle through the prior-finding rules, not calibration.
    if (finding.status === 'new') {
      if ((calibrateNewFindings || capped) && finding.severity === 'blocking' && (finding.confidence !== 'high'
        || typeof finding.counterargument_checked !== 'string' || !finding.counterargument_checked.trim())) {
        if (capped && p0Exception(finding)) return null;
        finding = { ...finding, severity: 'P2' };
      }
      if (capped) {
        if (finding.severity !== 'blocking' || finding.p0_scope_exception === 'not-p0') continue;
        if (!p0Exception(finding)) return null;
        if (finding.introduced_by_pr !== true || !finding.title.trim() || !finding.scenario.trim()
          || !capped.inspectedChange(finding)) return null;
        if (admitted.some((other) => sameSite(other, finding) && sameDefect(other, finding))) continue;
        let covered = false, ambiguous = false;
        for (const prior of capped.priorFindings) {
          if (prior.severity !== 'blocking') continue;
          const disposition = priorDispositions.get(prior.id);
          const stillBlocks = disposition.status === 'still_open' && disposition.severity === 'blocking';
          if (stillBlocks && sameSite(disposition, finding) && sameDefect(disposition, finding)) covered = true;
          if (!sameDefect(prior, finding) && !sameDefect(disposition, finding)) continue;
          const distinct = Object.hasOwn(finding.p0_distinct_from ?? {}, prior.id) && finding.p0_distinct_from[prior.id];
          if ([...resolutionCitations(distinct)].some(({ path }) => path === finding.p0_evidence)) continue;
          if (stillBlocks) covered = true;
          else ambiguous = true;
        }
        if (covered) continue;
        if (ambiguous) return null;
        admitted.push(finding);
      }
      if (deltaPaths && !Object.hasOwn(deltaPaths, finding.file) && !p0Exception(finding)) continue;
      if (calibrateNewFindings && finding.severity === 'P3') {
        if (suggestions === report.suggestions) suggestions = suggestions.slice();
        suggestions.push({ file: finding.file, line: finding.line, text: `P3: ${finding.title}\n\n${finding.scenario}` });
        continue;
      }
    }
    findings.push(finding);
  }
  return { findings, suggestions };
}

export function classifyRun({ session, stdout, stderr = '', maxTimeExpired = false, exitCode, signal,
  headSha, inspectionPatch, inspectionTargets = {}, p0ChangeTargets = {}, exportedEntries = [], priorFindings = [], reviewPolicyHash,
  reviewCriteriaHash, trustedFullReviewPolicy, policyDirectiveLine = freshDowngradeDirectiveLine(trustedFullReviewPolicy), priorPolicies = {},
  reviewModel = PRIMARY_MODEL, reviewThinking = 'medium', allowModelFallback = true, calibrateNewFindings = false,
  verifyPriorOnly = false }) {
  if (session.providerRefused) return { pass: false, reasons: ['provider_refused'] };
  const reasons = [];
  if (exitCode !== 0) reasons.push('exit_nonzero');
  if (signal) reasons.push('killed');
  // Measured --max-time 20 exited 0 without JSONL or a textual timeout marker;
  // require the runner's elapsed-time/no-session-exit receipt, never infer from silence.
  if (maxTimeExpired) reasons.push('max_time');
  const diagnostic = [stderr, stdout, ...(session.errorMessages ?? [])].join('\n');
  // Measured markers from prototype/out/ac3-{d,e,g}/stderr.txt (OMP 18.8.7).
  if ((exitCode !== 0 || session.stopReason === 'error')
      && /auth-gateway 401:|No API key found for openai-codex\./u.test(diagnostic)) reasons.push('auth_failed');
  if (/phase: readPipedInput/u.test(stderr)) reasons.push('stdin_wait');
  // Forced gateway egress loss produced these primary/fallback error messages;
  // recovered retries on an otherwise successful run must not fail the review.
  if ((exitCode !== 0 || session.stopReason !== 'stop')
      && /getaddrinfo ETIMEOUT (?:gateway|chatgpt\.com)|Connection error\.|socket connection was closed unexpectedly/u.test(diagnostic)) {
    reasons.push('provider_error');
  }
  // With a live session the same OMP deadline ends with a normal session_exit.
  // Measured scenarios b-final and c stderr: "Deadline exceeded".
  if (!maxTimeExpired && /(?:^|\n)Deadline exceeded(?:\n|$)/u.test(stderr)) reasons.push('max_time');
  if (!session.exitKind) reasons.push('no_session_exit');
  else if (session.exitKind !== 'normal') reasons.push('abnormal_exit');
  if (session.stopReason !== 'stop') reasons.push('stop_reason_not_stop');
  if (session.jsonState === 'missing') reasons.push('json_missing');
  else if (session.malformed || !validReport(session.json) || session.json.findings.some((finding) =>
    finding.status !== 'new' && !priorFindings.some(({ id }) => id === finding.id))) {
    reasons.push('json_invalid');
  } else {
    for (const finding of session.json.findings) {
      finding.resolution_reason ??= '';
      if (finding.baseline_base_line === null) delete finding.baseline_base_line;
    }
  }
  if (session.json && session.json.reviewed_sha !== headSha) reasons.push('sha_mismatch');
  if (session.json?.inputs_sufficient === false) reasons.push('inputs_insufficient');
  const entries = exportedEntries instanceof Set ? exportedEntries : new Set(exportedEntries);
  const changedTargets = Object.values(inspectionTargets).flat().filter((target) => entries.has(target));
  const reads = session.toolReads.filter((read) => read.toolName === 'read' && typeof read.path === 'string')
    .map((read) => read.path.replace(/^\/work\/repo\//u, '').replace(/^(?:\.\/)+/u, ''));
  const inspected = (target) => entries.has(target) && reads.some((path) => path === target
    || (!entries.has(path) && path.startsWith(`${target}:`) && isReadSelector(path.slice(target.length))));
  // Workspaces staged before the scope receipt used patch presence to select it.
  const patch = inspectionPatch ?? (entries.has('review/delta.patch') ? 'review/delta.patch' : 'review/diff.patch');
  const policyReclassifiedIds = [], baselineIds = [], freshPolicyReclassifiedIds = [], freshPolicyFallbackIds = [];
  if (session.json?.prior_findings_checked === false
      || (priorFindings.length > 0 && !completePriorFindings(session.json, priorFindings, entries, inspected,
        reviewPolicyHash, reviewCriteriaHash, policyDirectiveLine, priorPolicies, policyReclassifiedIds, baselineIds,
        inspectionPatch === 'review/diff.patch' ? trustedFullReviewPolicy : undefined,
        freshPolicyReclassifiedIds, freshPolicyFallbackIds))) {
    reasons.push('prior_findings_incomplete');
  }
  if (!inspected(patch) || !changedTargets.some(inspected)) reasons.push('no_source_inspection');
  const allowedFallback = (change) => allowModelFallback && reviewModel === PRIMARY_MODEL && authorizedFallback(change);
  const allowedTurn = (turn) => turn.servedModel === reviewModel
    || (allowModelFallback && reviewModel === PRIMARY_MODEL && turn.servedModel === FALLBACK_MODEL && turn.fallbackAuthorized);
  if (!validJob({ model: reviewModel, thinking: reviewThinking, maxTime: 600 })
      || ![PRIMARY_MODEL, FALLBACK_MODEL].includes(session.servedModel)
      || !session.reportReceipt || !(session.reportReceipt.usage?.totalTokens > 0)
      || !allowedTurn(session.reportReceipt)
      || session.assistantTurns.some((turn) => turn.stopReason !== 'error' && !allowedTurn(turn))
      || session.modelChanges.some((change) => change.model !== reviewModel && !allowedFallback(change))) {
    reasons.push('model_not_allowed');
  }
  if (session.thinkingLevel !== reviewThinking || (!allowModelFallback
    && session.assistantTurns.some((turn) => turn.stopReason !== 'error' && turn.thinking !== reviewThinking))) {
    reasons.push('effort_mismatch');
  }
  const inspectedFile = (target) => !target.endsWith('/') && !entries.has(`${target}/`) && inspected(target);
  const capped = verifyPriorOnly ? {
    priorFindings,
    inspectedChange: ({ file, p0_evidence }) => typeof p0_evidence === 'string'
      && Object.hasOwn(p0ChangeTargets, file) && p0ChangeTargets[file].includes(p0_evidence)
      && inspected('review/diff.patch') && inspectedFile(p0_evidence),
  } : null;
  const effective = reasons.length ? undefined
    : effectiveReport(session.json, patch === 'review/delta.patch' ? inspectionTargets : null, calibrateNewFindings, capped);
  if (effective === null) reasons.push('p0_evidence_incomplete');
  const pass = reasons.length === 0;
  return { pass, reasons, evidence: { ...session, stdout, stderr, maxTimeExpired }, ...effective,
    ...(pass && policyReclassifiedIds.length > 0 && { policyReclassifiedIds }),
    ...(pass && freshPolicyReclassifiedIds.length > 0 && { freshPolicyReclassifiedIds }),
    ...(pass && freshPolicyFallbackIds.length > 0 && { freshPolicyFallbackIds }),
    ...(pass && baselineIds.length > 0 && { baselineIds }) };
}
