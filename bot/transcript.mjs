import { DEFAULT_REVIEW_MAX_TIME, validJob } from './runner.mjs';
import { freshDowngradeDirectiveLine, freshDowngradeSeverities } from './review-policy.mjs';
import { SIMPLICITY_BLOCKING_IMPACTS } from './prompt.mjs';

const P0_DELTA_EXCEPTIONS = ['security', 'data-loss', 'outage'];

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
function verifiedConflictRange(started, content, patch) {
  if (!patch || started.unpinned || started.toolName !== 'read' || typeof started.path !== 'string') return null;
  const selector = /(?:^|\/)review\/delta\.patch:(?:raw:(\d+)(?:-(\d+))?|(\d+)(?:-(\d+))?:raw)$/u.exec(started.path);
  if (!selector || content?.length !== 1 || content[0].type !== 'text') return null;
  const first = Number(selector[1] ?? selector[3]);
  const last = Number(selector[2] ?? selector[4] ?? first);
  if (first < 1 || last < first || last > patch.length) return null;
  // Pinned OMP raw closed ranges return exactly these source lines without
  // row prefixes. A truncated, evicted or summarized result cannot match.
  return content[0].text === patch.slice(first - 1, last).join('\n') ? [first, last] : null;
}

// OMP can preserve the original row map when it spills or clips the output.
function displayedReadRanges(message) {
  const { displayContent, summary, meta, raw, totalLines } = message.details ?? {};
  const rows = displayContent?.lineNumbers;
  if (summary || meta?.truncation || meta?.limits?.columnTruncated || !Array.isArray(rows)) return [];
  if (raw) {
    // A one-range raw read has no row prefixes; the rendered text must match
    // the row map's text without a preview notice appended.
    if (message.content?.length !== 1 || message.content[0].type !== 'text'
      || message.content[0].text !== displayContent.text) return [];
    // Pinned OMP omits the row map entry for a singleton blank raw result.
    // Keep its reported start provisional until the literal path is resolved.
    if (rows.length === 0 && displayContent.text === '' && Number.isSafeInteger(displayContent.startLine)
      && displayContent.startLine > 0 && message.details.fileSize > 0 && !message.details.notes?.length) {
      return displayContent.startLine;
    }
  } else if (rows.length !== totalLines) return [];
  const ranges = [];
  for (const row of rows) {
    if (!Number.isSafeInteger(row) || row < 1) continue;
    const last = ranges.at(-1);
    if (last && row === last[1] + 1) last[1] = row;
    else ranges.push([row, row]);
  }
  return ranges;
}

export function parseSession(jsonlText, conflictPatch) {
  const patch = conflictPatch?.replace(/\n$/u, '').split('\n');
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
        pendingTools.set(toolCallId, { toolName, path: args?.path ?? args?.pattern ?? null,
          ...(args?.rev != null && { unpinned: true }) });
      }
    }
    if (entry.type === 'message' && entry.message?.role === 'toolResult') {
      const message = entry.message;
      const started = pendingTools.get(message.toolCallId);
      pendingTools.delete(message.toolCallId);
      if (started && message.toolName === started.toolName && message.isError === false) {
        const range = verifiedConflictRange(started, message.content, patch);
        const read = started.toolName === 'read' && !started.unpinned;
        const displayed = read ? displayedReadRanges(message) : [];
        const rawSourceLines = read && message.details?.raw ? message.details.totalLines : undefined;
        session.toolReads.push({ ...started, toolCallId: message.toolCallId,
          ...(range && { conflictRange: range }), ...(displayed.length > 0 && { displayed }),
          ...(typeof displayed === 'number' && { blankRawLine: displayed }),
          ...(Number.isSafeInteger(rawSourceLines) && { rawSourceLines }) });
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

const isPriorId = (id) => typeof id === 'string' && /^F[1-9][0-9]*$/u.test(id);

function restoreResolvedScenarios(report, priors) {
  if (!Array.isArray(report?.findings)) return;
  for (const finding of report.findings) {
    if (finding?.status !== 'resolved' || !isPriorId(finding.id) || Object.hasOwn(finding, 'scenario')) continue;
    const prior = priors.find(({ id }) => id === finding.id);
    if (typeof prior?.scenario === 'string') finding.scenario = prior.scenario;
  }
}

function invalidFindingField(finding, calibrateSimplicity, verifyPriorOnly) {
  if (!['new', 'still_open', 'resolved', 'withdrawn', 'disposition_unchanged'].includes(finding.status)) return 'status';
  if (!(finding.status === 'new' ? finding.id === null : isPriorId(finding.id))) return 'id';
  if (!['blocking', 'P2', 'P3'].includes(finding.severity)) return 'severity';
  if (verifyPriorOnly && finding.status === 'new' && finding.severity === 'blocking') {
    if (!['P0', 'P1'].includes(finding.priority)) return 'priority';
    if (finding.p0_scope_exception != null
      && !(finding.priority === 'P0' && P0_DELTA_EXCEPTIONS.includes(finding.p0_scope_exception))) return 'p0_scope_exception';
  }
  if (!['correctness', 'security', 'data_integrity', 'contract', 'test', 'simplicity'].includes(finding.category)) return 'category';
  if (finding.category === 'simplicity') {
    if (typeof finding.stock_replacement !== 'string' || !finding.stock_replacement.trim()) return 'stock_replacement';
    if (typeof finding.introduced_by_pr !== 'boolean' || (!finding.introduced_by_pr && finding.severity !== 'P3'
      && !['resolved', 'withdrawn', 'disposition_unchanged'].includes(finding.status))) return 'introduced_by_pr';
    if (calibrateSimplicity && finding.status === 'new' && finding.severity === 'blocking'
      && !SIMPLICITY_BLOCKING_IMPACTS.includes(finding.blocking_impact)) return 'blocking_impact';
  }
  if (finding.baseline_base_line != null && !(finding.status === 'resolved' && finding.severity === 'blocking'
    && finding.introduced_by_pr === false && Number.isSafeInteger(finding.baseline_base_line)
    && finding.baseline_base_line > 0)) return 'baseline_base_line';
  if (typeof finding.file !== 'string') return 'file';
  if (!Number.isInteger(finding.line) || finding.line < 1) return 'line';
  if (typeof finding.title !== 'string') return 'title';
  if (typeof finding.scenario !== 'string') return 'scenario';
  if (typeof finding.resolution_reason !== 'string'
    && (['resolved', 'withdrawn'].includes(finding.status) || finding.resolution_reason != null)) return 'resolution_reason';
  return null;
}

function reportError(report, priors, calibrateSimplicity, verifyPriorOnly) {
  if (!report || !/^[0-9a-f]{40}$/u.test(report.reviewed_sha)
    || typeof report.inputs_sufficient !== 'boolean' || typeof report.prior_findings_checked !== 'boolean'
    || !Array.isArray(report.findings)) return 'json_invalid';
  for (const [index, finding] of report.findings.entries()) {
    if (!finding || typeof finding !== 'object' || Array.isArray(finding)) {
      return `json_invalid (finding ${index + 1}: expected an object)`;
    }
    const field = invalidFindingField(finding, calibrateSimplicity, verifyPriorOnly);
    if (field) {
      const prior = priors.find(({ id }) => id === finding.id);
      const label = finding.status === 'new' || finding.id === null ? `new finding ${index + 1}`
        : `finding ${prior?.id ?? index + 1}`;
      return `json_invalid (${label}: ${field} is ${Object.hasOwn(finding, field) ? 'invalid' : 'missing'})`;
    }
  }
  if (!Array.isArray(report.suggestions) || !report.suggestions.every((suggestion) =>
    typeof suggestion?.file === 'string' && Number.isInteger(suggestion.line) && suggestion.line >= 0
    && typeof suggestion.text === 'string')) return 'json_invalid';
  return null;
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

const citationMatches = (text) => text.matchAll(/(?:^|[\s`(])([^\s`(][^\s`]*):([1-9]\d*(?:-[1-9]\d*)?(?:,[1-9]\d*(?:-[1-9]\d*)?)*)(?=$|[\s`),.;])/gu);

export function* resolutionCitations(text, { includePrior = false } = {}) {
  if (typeof text !== 'string') return;
  for (const match of citationMatches(text)) {
    const path = match[1].replace(/^(?:\.\/)+/u, '').replace(/^\/work\/repo\//u, '');
    if (!path.includes('://') && (includePrior || !/^review\/(?:symlinks\/)?prior\//u.test(path)) && isReadSelector(`:${match[2]}`)) {
      yield { path, lines: match[2] };
    }
  }
}

const MAX_WITHDRAWAL_LINES = 40;

function readRanges(suffix) {
  if (!isReadSelector(suffix)) return [];
  const selector = suffix.split(':').find((part) => /\d/u.test(part));
  if (!selector) return [];
  return selector.split(',').flatMap((part) => {
    const match = /^L?([1-9]\d*)(?:(-|\.\.|\+)L?([1-9]\d*))?$/u.exec(part);
    if (!match) return [];
    const start = Number(match[1]);
    const end = match[2] === '+' ? start + Number(match[3]) - 1 : Number(match[3] ?? start);
    return Number.isSafeInteger(start) && Number.isSafeInteger(end) ? [[start, end]] : [];
  });
}

function pinnedCitations(reason, files, readLines, maxLines = MAX_WITHDRAWAL_LINES) {
  const citations = [];
  let citedLines = 0;
  for (const [, path, selector] of reason.matchAll(/(?:^|[\s`(])([^\s`()]+):(L?[+-]?\d[^\s`();]*)(?=$|[\s`();])/gu)) {
    const lines = selector.replace(/[.,]$/u, '');
    if ((path.startsWith('review/') && !/^review\/(?:head|base)\//u.test(path))
      || path === '.github/review-policy.md' || path.includes('://') || !files.has(path)
      || !/^[1-9]\d*(?:-[1-9]\d*)?(?:,[1-9]\d*(?:-[1-9]\d*)?)*$/u.test(lines)) return null;
    if (citations.some((citation) => citation.path === path && citation.lines === lines)) continue;
    const ranges = readRanges(`:${lines}`);
    if (ranges.length !== lines.split(',').length) return null;
    const read = readLines(path, lines).sort(([a], [b]) => a - b);
    for (let [start, end] of ranges) {
      citedLines += end - start + 1;
      if (citedLines > maxLines) return null;
      for (const [first, last] of read) {
        if (first > start || start > end) break;
        if (last >= start) start = last + 1;
      }
      if (start <= end) return null;
    }
    citations.push({ path, lines });
  }
  return citations.length ? citations : null;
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

function completePriorFindings(report, priors, entries, inspected, readLines, displayedLines, reviewPolicyHash, reviewCriteriaHash, policyDirectiveLine,
  priorPolicies, policyReclassifiedIds, baselineIds, trustedFullReviewPolicy, freshPolicyReclassifiedIds, freshPolicyFallbackIds, withdrawals, reopens) {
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
    if (finding?.status === 'disposition_unchanged') {
      return ['waived', 'withdrawn'].includes(prior.disposition) && finding.severity === severity
        && finding.file === prior.file && finding.category === prior.category
        && finding.title === prior.title && finding.scenario === prior.scenario;
    }
    if (finding?.status === 'withdrawn') {
      if (severity !== 'blocking' || prior.status === 'resolved' || finding.severity !== 'blocking'
        || prior.blocker_origin?.matches_current !== true || finding.file !== prior.file
        || finding.category !== prior.category || finding.title !== prior.title || finding.scenario !== prior.scenario) return false;
      // The mirror applies the withdrawal limit and reports the offending citation.
      const citations = pinnedCitations(finding.resolution_reason, files, readLines, Infinity);
      if (!citations) return false;
      withdrawals.set(id, citations);
      return true;
    }
    if (finding?.baseline_base_line !== undefined) {
      if (severity !== 'blocking' || !files.has(`review/base/${finding.file}`)
        || !files.has(`review/head/${finding.file}`)
        || !inspected(`review/base/${finding.file}`) || !inspected(`review/head/${finding.file}`)
        || !citesPolicyCriterion(finding.resolution_reason, policyDirectiveLine)) return false;
      baselineIds.push(id);
      return true;
    }
    if (finding?.status === 'resolved') {
      for (const { path, lines } of resolutionCitations(finding.resolution_reason)) {
        if (path.startsWith('review/original/')) {
          if (path === `review/original/${id}.txt` && inspected(path)) return true;
          continue;
        }
        const relative = path.replace(/^review\/(?:head|base)\//u, '');
        const head = `review/head/${relative}`;
        // Policy/context files stripped from the checkout are head evidence only
        // when the reviewer actually saw the cited lines in their exported copy.
        if (!files.has(relative) && files.has(head) && (path === relative || path === head)) {
          if (displayedLines(head, lines)) return true;
        } else if (files.has(path) || files.has(relative)) return true;
      }
      return false;
    }
    if (finding?.status !== 'still_open') return false;
    if (prior.disposition) {
      const citations = pinnedCitations(finding.resolution_reason, files, readLines);
      if (citations) reopens.set(id, citations);
    }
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

function effectiveReport(report, deltaPaths, calibrateNewFindings, priorAdvisories, withdrawals, verifyPriorOnly) {
  const findings = [];
  let { suggestions } = report;
  for (let finding of report.findings) {
    // Existing blocker IDs settle through the prior-finding rules, not calibration.
    if (finding.status === 'new') {
      if (verifyPriorOnly && finding.severity !== 'P2'
        && !(finding.severity === 'blocking' && finding.priority === 'P0')) {
        finding = { ...finding, severity: 'P2' };
      }
      if (calibrateNewFindings && finding.severity === 'blocking' && (finding.confidence !== 'high'
        || typeof finding.counterargument_checked !== 'string' || !finding.counterargument_checked.trim())) {
        finding = { ...finding, severity: 'P2' };
      }
      if (deltaPaths && !Object.hasOwn(deltaPaths, finding.file)
        && !(finding.severity === 'blocking' && P0_DELTA_EXCEPTIONS.includes(finding.p0_scope_exception))) continue;
      if (finding.severity === 'P2' && priorAdvisories.some((prior) =>
        prior.file === finding.file && prior.category === finding.category
        && (prior.id === finding.repeats_advisory
          || (prior.title === finding.title && prior.scenario === finding.scenario)))) continue;
      if (calibrateNewFindings && finding.severity === 'P3') {
        if (suggestions === report.suggestions) suggestions = suggestions.slice();
        suggestions.push({ file: finding.file, line: finding.line, text: `P3: ${finding.title}\n\n${finding.scenario}` });
        continue;
      }
    }
    const citations = withdrawals.get(finding.id);
    findings.push(citations ? { ...finding, status: 'resolved', disposition: 'withdrawn', withdrawal_citations: citations } : finding);
  }
  return { findings, suggestions };
}

export function classifyRun({ session, stdout, stderr = '', maxTimeExpired = false, exitCode, signal,
  headSha, inspectionPatch, inspectionTargets = {}, exportedEntries = [], priorFindings = [], reviewPolicyHash,
  reviewCriteriaHash, trustedFullReviewPolicy, policyDirectiveLine = freshDowngradeDirectiveLine(trustedFullReviewPolicy), priorPolicies = {},
  reviewModel = PRIMARY_MODEL, reviewThinking = 'medium', allowModelFallback = true, calibrateNewFindings = false,
  calibrateSimplicity = false, priorAdvisories = [], verifyPriorOnly = false, conflictPatchLines, conflictSourceRanges }) {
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
  restoreResolvedScenarios(session.json, priorFindings);
  const schemaError = reportError(session.json, priorFindings, calibrateSimplicity, verifyPriorOnly);
  const unknownPriorIndex = schemaError ? -1 : session.json.findings.findIndex((finding) =>
    finding.status !== 'new' && !priorFindings.some(({ id }) => id === finding.id));
  if (session.jsonState === 'missing') reasons.push('json_missing');
  else if (session.malformed) reasons.push('json_invalid');
  else if (schemaError) reasons.push(schemaError);
  else if (unknownPriorIndex >= 0) reasons.push(`json_invalid (finding ${unknownPriorIndex + 1}: id is not a supplied prior)`);
  else {
    for (const finding of session.json.findings) {
      finding.resolution_reason ??= '';
      if (finding.baseline_base_line === null) delete finding.baseline_base_line;
      delete finding.disposition;
      delete finding.closure;
      delete finding.withdrawal_citations;
    }
  }
  if (session.json && session.json.reviewed_sha !== headSha) reasons.push('sha_mismatch');
  if (session.json?.inputs_sufficient === false) reasons.push('inputs_insufficient');
  const entries = exportedEntries instanceof Set ? exportedEntries : new Set(exportedEntries);
  const changedTargets = Object.values(inspectionTargets).flat().filter((target) => entries.has(target));
  const reads = session.toolReads.filter((read) => read.toolName === 'read' && typeof read.path === 'string')
    .map(({ path, unpinned, conflictRange, displayed, blankRawLine, rawSourceLines }) => ({
      path: path.replace(/^\/work\/repo\//u, '').replace(/^(?:\.\/)+/u, ''),
      unpinned, conflictRange, displayed, blankRawLine, rawSourceLines,
    }));
  const inspected = (target) => entries.has(target) && reads.some(({ path }) => path === target
    || (!entries.has(path) && path.startsWith(`${target}:`) && isReadSelector(path.slice(target.length))));
  const readTarget = (path) => {
    if (entries.has(path)) return path;
    // A longer literal name takes precedence over a multi-part selector.
    for (let colon = path.lastIndexOf(':'); colon > 0; colon = path.lastIndexOf(':', colon - 1)) {
      const prefix = path.slice(0, colon);
      if (entries.has(prefix) && isReadSelector(path.slice(colon))) return prefix;
    }
    return null;
  };
  const readLines = (target, lines) => entries.has(`${target}:${lines}`) ? [] : reads.flatMap(({ path, unpinned }) =>
    !unpinned && path.startsWith(`${target}:`) && readTarget(path) === target ? readRanges(path.slice(target.length)) : []);
  const displayedLines = (target, lines) => {
    const cited = readRanges(`:${lines}`);
    if (cited.length !== lines.split(',').length) return false;
    const shown = [];
    for (const { path, displayed, blankRawLine, rawSourceLines } of reads) {
      if ((!displayed && blankRawLine === undefined) || readTarget(path) !== target) continue;
      // Raw reads to EOF can display a sentinel after the final LF.
      const limit = rawSourceLines ?? Infinity;
      if (displayed) {
        for (const range of displayed) {
          const [first, last] = range;
          if (first <= limit) shown.push(last <= limit ? range : [first, limit]);
        }
      } else if (blankRawLine <= limit) {
        const suffix = path.slice(target.length);
        const selector = /^:raw:([^:,]+)$|^:([^:,]+):raw$/u.exec(suffix);
        const part = selector?.[1] ?? selector?.[2];
        if (!part) continue;
        const [[first, last] = []] = readRanges(suffix);
        if ((first === blankRawLine && last === blankRawLine)
          || (part === '-1' && blankRawLine === rawSourceLines)) shown.push([blankRawLine, blankRawLine]);
      }
    }
    shown.sort(([a], [b]) => a - b);
    return cited.every(([first, last]) => {
      for (const [start, end] of shown) {
        if (start > first) break;
        if (end >= last) return true;
        if (end >= first) first = end + 1;
      }
      return false;
    });
  };
  // Workspaces staged before the scope receipt used patch presence to select it.
  const patch = inspectionPatch ?? (entries.has('review/delta.patch') ? 'review/delta.patch' : 'review/diff.patch');
  const policyReclassifiedIds = [], baselineIds = [], freshPolicyReclassifiedIds = [], freshPolicyFallbackIds = [];
  const withdrawals = new Map(), reopens = new Map();
  if (session.json?.prior_findings_checked === false
      || (priorFindings.length > 0 && (schemaError || !completePriorFindings(session.json, priorFindings, entries,
        inspected, readLines, displayedLines, reviewPolicyHash, reviewCriteriaHash, policyDirectiveLine, priorPolicies,
        policyReclassifiedIds, baselineIds, inspectionPatch === 'review/diff.patch' ? trustedFullReviewPolicy : undefined,
        freshPolicyReclassifiedIds, freshPolicyFallbackIds, withdrawals, reopens)))) {
    reasons.push('prior_findings_incomplete');
  }
  let sourceInspection;
  if (conflictPatchLines !== undefined) {
    const ranges = [], pinnedTargets = new Set();
    for (const { path, unpinned, conflictRange } of reads) {
      if (unpinned) continue;
      const target = readTarget(path);
      if (target === patch && conflictRange) ranges.push(conflictRange);
      if (target?.startsWith('review/head/')) pinnedTargets.add(target);
    }
    ranges.sort(([a], [b]) => a - b);
    let covered = 0;
    for (const [first, last] of ranges) {
      if (first > covered + 1) break;
      covered = Math.max(covered, last);
    }
    const paths = Object.keys(inspectionTargets);
    sourceInspection = entries.has(patch) && conflictPatchLines > 0 && covered >= conflictPatchLines
      && paths.length > 0 && paths.every((path) => {
        const target = `review/head/${path}`;
        return pinnedTargets.has(target) && Object.hasOwn(conflictSourceRanges ?? {}, path)
          && conflictSourceRanges[path].every((span) => displayedLines(target, span));
      });
  } else {
    sourceInspection = inspected(patch) && changedTargets.some((target) => inspected(target));
  }
  if (!sourceInspection) reasons.push('no_source_inspection');
  const allowedFallback = (change) => allowModelFallback && reviewModel === PRIMARY_MODEL && authorizedFallback(change);
  const allowedTurn = (turn) => turn.servedModel === reviewModel
    || (allowModelFallback && reviewModel === PRIMARY_MODEL && turn.servedModel === FALLBACK_MODEL && turn.fallbackAuthorized);
  if (!validJob({ model: reviewModel, thinking: reviewThinking, maxTime: DEFAULT_REVIEW_MAX_TIME })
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
  const pass = reasons.length === 0;
  const effective = pass && effectiveReport(session.json, patch === 'review/delta.patch' ? inspectionTargets : null,
    calibrateNewFindings, priorAdvisories, withdrawals, verifyPriorOnly);
  const baseDeletionCandidates = [], displayedFixCitationIds = [];
  if (effective && priorFindings.length) {
    const paths = new Map(priorFindings.filter(({ severity }) => severity === 'blocking')
      .map(({ id, file }) => [id, file]));
    for (const { id, status, disposition, resolution_reason } of effective.findings) {
      const file = paths.get(id);
      if (!file || status !== 'resolved' || disposition || baselineIds.includes(id)) continue;
      // Only the exported PR-head blob can prove display for agreement.
      for (const { path, lines } of resolutionCitations(resolution_reason)) {
        const head = path.startsWith('review/head/') ? path : !path.startsWith('review/') ? `review/head/${path}` : null;
        if (head && displayedLines(head, lines)) {
          displayedFixCitationIds.push(id);
          break;
        }
      }
      const target = `review/base/${file}`;
      if (!entries.has(target) || entries.has(`${target}/`)) continue;
      for (const { path, lines } of resolutionCitations(resolution_reason)) {
        if (path === target && displayedLines(path, lines)) {
          baseDeletionCandidates.push([id, file]);
          break;
        }
      }
    }
  }
  return { pass, reasons, evidence: { ...session, stdout, stderr, maxTimeExpired },
    ...effective,
    ...(baseDeletionCandidates.length > 0 && { baseDeletionCandidates }),
    ...(displayedFixCitationIds.length > 0 && { displayedFixCitationIds }),
    ...(pass && policyReclassifiedIds.length > 0 && { policyReclassifiedIds }),
    ...(pass && freshPolicyReclassifiedIds.length > 0 && { freshPolicyReclassifiedIds }),
    ...(pass && freshPolicyFallbackIds.length > 0 && { freshPolicyFallbackIds }),
    ...(pass && baselineIds.length > 0 && { baselineIds }),
    ...(pass && reopens.size > 0 && { reopenCitations: Object.fromEntries(reopens) }) };
}
