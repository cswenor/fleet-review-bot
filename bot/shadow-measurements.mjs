export const SHADOW_CHECK_NAME = 'codex-review-shadow';
const PREFIX = 'shadow-measurement-v1: ';
const VERDICTS = new Set(['approve', 'block', 'ambiguous', 'unavailable']);
const positiveInteger = (n) => Number.isSafeInteger(n) && n > 0;

export function shadowMeasurementLine(record) {
  return PREFIX + JSON.stringify(record);
}

export function collectShadowMeasurements(checks, appId) {
  const latest = new Map();
  for (const check of checks) {
    if (check.app?.id !== appId || check.name !== SHADOW_CHECK_NAME || check.status !== 'completed'
      || check.conclusion !== 'neutral' || !positiveInteger(check.id) || typeof check.completed_at !== 'string') continue;
    const completed = Date.parse(check.completed_at);
    if (!Number.isFinite(completed)) continue;
    const line = check.output?.summary?.split('\n').find((line) => line.startsWith(PREFIX));
    if (!line) continue;
    let r;
    try { r = JSON.parse(line.slice(PREFIX.length)); } catch { continue; }
    if (!r || !positiveInteger(r.pr) || !positiveInteger(r.round_index) || !VERDICTS.has(r.verdict)
      || !Number.isSafeInteger(r.blocking_finding_count) || r.blocking_finding_count < 0
      || !/^[a-f0-9]{40}$/u.test(r.head_sha) || r.head_sha !== check.head_sha
      || typeof r.attempt_nonce !== 'string' || !r.attempt_nonce.startsWith(`review:${r.pr}:`)
      || r.attempt_nonce !== check.external_id) continue;
    const key = `${r.pr}:${r.head_sha}`;
    const previous = latest.get(key);
    if (!previous || completed > previous.completed || (completed === previous.completed && check.id > previous.check_id)) {
      latest.set(key, { pr: r.pr, head_sha: r.head_sha, attempt_nonce: r.attempt_nonce, verdict: r.verdict,
        blocking_finding_count: r.blocking_finding_count, round_index: r.round_index, check_id: check.id,
        completed, completed_at: check.completed_at });
    }
  }
  const records = [...latest.values()].sort((a, b) => a.pr - b.pr || a.completed - b.completed || a.check_id - b.check_id);
  const counts = { approve: 0, block: 0, ambiguous: 0, unavailable: 0 };
  const rounds = new Map();
  for (const r of records) {
    counts[r.verdict]++;
    rounds.set(r.pr, (rounds.get(r.pr) ?? 0) + 1);
  }
  const judged = counts.approve + counts.block;
  return { counts, judged_block_rate: judged ? counts.block / judged : null,
    rounds_per_pr: Object.fromEntries(rounds), records: records.map(({ completed, ...record }) => record) };
}

if (import.meta.main) {
  const { readFileSync } = await import('node:fs');
  const appId = Number(process.argv[2]);
  if (!positiveInteger(appId)) throw new Error('Usage: node bot/shadow-measurements.mjs APP_ID < check-runs.json');
  const checks = JSON.parse(readFileSync(0, 'utf8'));
  if (!Array.isArray(checks)) throw new Error('Expected an array of GitHub check runs from one repository and cohort');
  process.stdout.write(JSON.stringify(collectShadowMeasurements(checks, appId), null, 2) + '\n');
}
