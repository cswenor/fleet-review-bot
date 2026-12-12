import { createHash } from 'node:crypto';

export const OPERATOR_EXEMPTIONS_PATH = '.github/review-finding-overrides.json';
const advisory = (severity) => severity === 'P2' || severity === 'P3';
const headSha = /^[a-f0-9]{40}$/u;
const findingId = /^F[1-9][0-9]*$/u;
const blobEntry = /^100(?:644|755) blob ([a-f0-9]{40}) +(\d+)\t/u;
const maxBytes = 1024 * 1024;

// Undefined means absent (legacy behavior). Present-but-invalid never opts out.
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
    if (!rule || Object.keys(rule).length !== 4 || !Number.isSafeInteger(rule.pr) || rule.pr <= 0
      || typeof rule.id !== 'string' || !findingId.test(rule.id)
      || typeof rule.head !== 'string' || !headSha.test(rule.head) || !advisory(rule.severity)) {
      return { sha256, invalid: true };
    }
    const key = `${rule.pr}:${rule.head}:${rule.id}`;
    if (keys.has(key)) return { sha256, invalid: true };
    keys.add(key);
  }
  return { sha256, overrides: value.overrides };
}

export function exactHeadExemptions(review) {
  const matching = review.policy?.operator_exemptions?.overrides;
  if (matching?.length) {
    return new Map(matching.filter(({ pr, head }) => pr === review.pr && head === review.head_sha)
      .map(({ id, severity }) => [id, severity]));
  }
}

export function assessOperatorFindings(review) {
  if (!review.policy?.operator_exemptions || !review.priorFindings?.length) return review.findings;
  const exemptions = exactHeadExemptions(review);
  const priors = new Map(review.priorFindings
    .filter(({ severity, status }) => severity === 'blocking' && status !== 'resolved')
    .map((finding) => [finding.id, finding]));
  return review.findings?.map((finding) => {
    const prior = finding.status === 'still_open' && priors.get(finding.id);
    if (!prior) return finding;
    const severity = exemptions?.get(finding.id);
    if (!severity && finding.severity === 'blocking') return finding;
    const { file, line, title, scenario, category, stock_replacement, introduced_by_pr } = prior;
    return { ...finding, file, line, title, scenario, category, stock_replacement, introduced_by_pr,
      severity: severity ?? 'blocking',
      resolution_reason: severity ? `Target maintainer exemption for this exact head (${severity}); the blocker remains open for other heads.`
        : 'The prior blocker remains open: no matching protected-main exemption.' };
  });
}
