import { createHash } from 'node:crypto';

// The exact first nonblank line is authority; examples in the body are not.
const freshDowngradeDirective = /^((?:[ \t]*\r?\n)*)- Fresh full-review prior blocker downgrades: (P2, P3|P2|P3)(?:\r?\n|$)/u;

export function freshDowngradeSeverities(policy) {
  return freshDowngradeDirective.exec(policy ?? '')?.[2].split(', ') ?? [];
}

export function substantivePolicy(policy) {
  return policy?.replace(freshDowngradeDirective, '$1\n'); // Preserve citation line indices.
}

export function freshDowngradeDirectiveLine(policy) {
  const match = freshDowngradeDirective.exec(policy ?? '');
  return match && match[1].split('\n').length;
}

export function omitDirectiveFromPolicyDiff(diff, oldDirective, newDirective) {
  if (!oldDirective && !newDirective) return diff;
  let oldLine = 0, newLine = 0;
  return diff.split('\n').map((line) => {
    const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/u.exec(line);
    if (hunk) {
      [, oldLine, newLine] = hunk.map(Number);
      return line.replace(/ @@.*$/u, ' @@'); // Do not leak Git's context heading.
    }
    const prefix = line[0];
    if (!oldLine && !newLine) return line;
    const omit = (prefix !== '+' && oldLine === oldDirective) || (prefix !== '-' && newLine === newDirective);
    if (prefix === ' ' || prefix === '-') oldLine++;
    if (prefix === ' ' || prefix === '+') newLine++;
    return omit && [' ', '-', '+'].includes(prefix) ? prefix : line;
  }).join('\n');
}

export function reviewCriteriaHash(policy, bytes, fullHash) {
  const match = freshDowngradeDirective.exec(policy);
  if (!match) return fullHash;
  // The matched prefix and directive are ASCII. Hash all remaining bytes verbatim.
  return createHash('sha256').update(bytes.subarray(0, match[1].length))
    .update(bytes.subarray(match[0].length)).digest('hex');
}
