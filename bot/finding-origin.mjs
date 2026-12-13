// Location equality is required to narrow review scope, not to apply the
// existing line-insensitive policy of an ordinary full review.
export function hasExactBlockerOrigin({ blocker_origin: origin, file, line }) {
  return origin?.matches_current === true && origin.file === file
    && Number.isInteger(origin.line) && origin.line > 0 && origin.line === line;
}
