export function freshDowngradeSeverities(policy) {
  // The exact first nonblank line is authority; examples in the body are not.
  const value = /^(?:[ \t]*\r?\n)*- Fresh full-review prior blocker downgrades: (P2, P3|P2|P3)(?=\r?\n|$)/u.exec(policy ?? '')?.[1];
  return value?.split(', ') ?? [];
}
