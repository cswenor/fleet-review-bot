const DIRECTIVE = '- Fresh full-review prior blocker downgrades:';

export function freshDowngradeSeverities(policy) {
  if (!policy?.includes(DIRECTIVE)) return [];
  let value, fence;
  const visible = policy.replace(/<!--[^]*?(?:-->|$)/gu, (comment) => comment.replace(/[^\r\n]/gu, ' '));
  for (const line of visible.split(/\r?\n/u)) {
    const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
    if (fence) {
      if (marker && marker[1][0] === fence[0] && marker[1].length >= fence.length && !marker[2].trim()) fence = undefined;
      continue;
    }
    if (marker) { fence = marker[1]; continue; }
    if (!line.startsWith(DIRECTIVE)) continue;
    if (value !== undefined) return [];
    value = line.slice(DIRECTIVE.length);
  }
  if (value === ' P2, P3') return ['P2', 'P3'];
  if (value === ' P2' || value === ' P3') return [value.slice(1)];
  return [];
}
