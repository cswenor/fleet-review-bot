import { createHash } from 'node:crypto';

// The exact first nonblank line is authority; examples in the body are not.
const freshDowngradeDirective = /^((?:[ \t]*\r?\n)*)- Fresh full-review prior blocker downgrades: (P2, P3|P2|P3)(?:\r?\n|$)/u;

export function freshDowngradeSeverities(policy) {
  return freshDowngradeDirective.exec(policy ?? '')?.[2].split(', ') ?? [];
}

export function reviewCriteriaHash(policy, bytes, fullHash) {
  const match = freshDowngradeDirective.exec(policy);
  if (!match) return fullHash;
  // The matched prefix and directive are ASCII. Hash all remaining bytes verbatim.
  return createHash('sha256').update(bytes.subarray(0, match[1].length))
    .update(bytes.subarray(match[0].length)).digest('hex');
}
