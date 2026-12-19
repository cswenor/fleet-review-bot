export function divergenceMarker(store, pr, available) {
  if (available <= 0) return '';
  const rounds = store.countPublishedReviewHeads(pr);
  if (rounds < 4) return '';
  const marker = `\n<!-- codex-review divergence ${JSON.stringify({ rounds, signals: ['rounds'] })} -->`;
  return marker.length <= available ? marker : '';
}
