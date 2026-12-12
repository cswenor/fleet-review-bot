import { createHash } from 'node:crypto';

export const OPERATOR_EXEMPTIONS_PATH = '.github/review-finding-overrides.json';
const advisory = (severity) => severity === 'P2' || severity === 'P3';
const headSha = /^[a-f0-9]{40}$/u;
const findingId = /^F[1-9][0-9]*$/u;
const blobEntry = /^100(?:644|755) blob ([a-f0-9]{40}) +(\d+)\t/u;
const maxBytes = 1024 * 1024;
const text = (value) => typeof value === 'string' && value.trim().length > 0;
const validBlocker = (blocker) => blocker && Object.keys(blocker).length === 5
  && text(blocker.path) && Number.isSafeInteger(blocker.line) && blocker.line > 0
  && text(blocker.category) && text(blocker.title) && text(blocker.scenario);

function blockerFields({ file: path, line, category, title, scenario }) {
  return { path, line, category, title, scenario };
}

const matchesBlocker = (blocker, finding) => blocker && blocker.path === finding.file
  && blocker.line === finding.line && blocker.category === finding.category
  && blocker.title === finding.title && blocker.scenario === finding.scenario;

export function findOperatorRule(rules, prior, finding) {
  if (prior.severity !== 'blocking' || finding.status !== 'still_open' || finding.baseline_base_line !== undefined) return;
  return rules?.get(finding.id)?.find(({ blocker }) => matchesBlocker(blocker, prior) && matchesBlocker(blocker, finding));
}

// Keep invalid-file evidence, but only a valid file can supply grants.
export async function loadOperatorExemptions(mainSha, git) {
  const entry = await git('--no-replace-objects', '--literal-pathspecs', 'ls-tree', '-l', '-z', mainSha, '--', OPERATOR_EXEMPTIONS_PATH);
  if (!entry) return undefined;
  const blob = blobEntry.exec(entry);
  if (!blob || entry.slice(blob[0].length) !== `${OPERATOR_EXEMPTIONS_PATH}\0` || Number(blob[2]) > maxBytes) {
    return { invalid: true };
  }
  const bytes = await git('--no-replace-objects', 'cat-file', 'blob', blob[1]);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  let value;
  try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
  catch { return { sha256, invalid: true }; }
  if (!value || Object.keys(value).length !== 2 || value.version !== 1 || !Array.isArray(value.overrides)) {
    return { sha256, invalid: true };
  }
  const keys = new Set();
  for (const rule of value.overrides) {
    if (!rule || Object.keys(rule).length !== 4
      || typeof rule.id !== 'string' || !findingId.test(rule.id)
      || typeof rule.head !== 'string' || !headSha.test(rule.head) || !advisory(rule.severity)
      || !validBlocker(rule.blocker)) {
      return { sha256, invalid: true };
    }
    const { path, line, category, title, scenario } = rule.blocker;
    const key = JSON.stringify([rule.head, rule.id, path, line, category, title, scenario]);
    if (keys.has(key)) return { sha256, invalid: true };
    keys.add(key);
  }
  return { sha256, overrides: value.overrides };
}

export function exactHeadExemptions(review) {
  const policy = review.policy?.operator_exemptions;
  if (policy?.overrides?.length && !policy.invalid && !policy.unsupported) {
    const rules = new Map();
    for (const rule of policy.overrides) {
      if (rule.head !== review.head_sha) continue;
      const candidates = rules.get(rule.id);
      if (candidates) candidates.push(rule);
      else rules.set(rule.id, [rule]);
    }
    return rules;
  }
}

// An earlier intent can rewrite the ledger after this review took its snapshot.
// Narrow authority inside publicationIntent's transaction, before the judge.
export function bindLiveBlockers(review, openBlockers) {
  const rules = exactHeadExemptions(review);
  if (!rules?.size) return;
  const priors = new Map(review.priorFindings.map((finding) => [finding.id, finding]));
  const reports = new Map(review.findings.filter(({ status }) => status === 'still_open')
    .map((finding) => [finding.id, finding]));
  const keep = new Set();
  const bound = [];
  for (const blocker of openBlockers) {
    const prior = priors.get(blocker.id);
    const report = reports.get(blocker.id);
    if (!rules.has(blocker.id) || !prior || !report) continue;
    if (!matchesBlocker(blockerFields(prior), blocker)) {
      // The report was prepared from a stale blocker. Do not overwrite the
      // intervening write (or apply a grant to it) in this publication intent.
      keep.add(blocker.id);
    } else {
      const rule = findOperatorRule(rules, blocker, report);
      if (rule) {
        keep.add(blocker.id);
        bound.push(rule);
      }
    }
    // A non-exempt report on a current prior can update the blocking evidence.
  }
  review.policy.operator_exemptions.overrides = bound;
  return keep;
}

export function assessOperatorFindings(review) {
  const exemptions = exactHeadExemptions(review);
  const operatorOnly = review.result?.operatorOnlyIds;
  if (!exemptions?.size && !operatorOnly?.length) return review.findings;
  const priors = new Map(review.priorFindings
    .filter(({ severity, status }) => severity === 'blocking' && status !== 'resolved')
    .map((finding) => [finding.id, finding]));
  return review.findings?.map((finding) => {
    const prior = finding.status === 'still_open' && priors.get(finding.id);
    if (!prior) return finding;
    const rule = findOperatorRule(exemptions, prior, finding);
    // A grant changes effective severity, not the reviewer's rationale for
    // an independent trusted-policy downgrade.
    if (rule) return { ...finding, severity: rule.severity };
    if (!operatorOnly?.includes(finding.id)) return finding;
    const { file, line, title, scenario, category, stock_replacement, introduced_by_pr } = prior;
    return { ...finding, file, line, title, scenario, category, stock_replacement, introduced_by_pr,
      severity: 'blocking', resolution_reason: 'The prior blocker remains open: no matching protected-main exemption.' };
  });
}
