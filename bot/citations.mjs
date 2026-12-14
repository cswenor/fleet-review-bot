import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt('commonmark', { html: false });

function* inlineSpans(text) {
  for (const token of markdown.parseInline(text, {})[0].children) {
    if (token.type === 'text' || token.type === 'code_inline') yield token.content;
  }
}

function relativePath(path) {
  return path.replace(/^(?:\.\/)+/u, '').replace(/^\/work\/repo\//u, '');
}

function isLineLocator(locator) {
  return locator.split(',').every((part) => {
    const range = /^([1-9]\d*)(?:-([1-9]\d*))?$/u.exec(part);
    if (!range) return false;
    const [, start, end] = range;
    return end === undefined || start.length < end.length || (start.length === end.length && start <= end);
  });
}

export function* resolutionCitations(text) {
  if (typeof text !== 'string') return;
  for (const span of inlineSpans(text)) {
    // Consume the whole prose word before peeling terminal punctuation, so a
    // malformed list or range cannot count as a shorter, valid locator.
    for (const [, word] of span.matchAll(/(?:^|[\s(])([^\s(]\S*)/gu)) {
      const token = word.replace(/(?:[.,;:!?]?\)+[.,;:!?]?|[.,;:!?])$/u, '');
      const colon = token.lastIndexOf(':');
      if (colon < 1) continue;
      const path = relativePath(token.slice(0, colon));
      const lines = token.slice(colon + 1);
      if (!path.includes('://') && !/^review\/(?:symlinks\/)?prior\//u.test(path) && isLineLocator(lines)) {
        yield { path, lines };
      }
    }
  }
}

function mentionsOriginal(text, original) {
  for (const [, path] of text.matchAll(/(?:^|[\s`(])((?:\.\/)*(?:\/work\/repo\/)?review\/original\/[^:\s`(]+\.txt):/gu)) {
    if (relativePath(path) === original) return true;
  }
  return false;
}

export function referencesOriginalFinding(text, id) {
  if (typeof text !== 'string') return false;
  const original = `review/original/${id}.txt`;
  // Retain rollback dependencies even for malformed locators or older receipts
  // that cited a Markdown link destination. Neither validates a fix citation.
  if (mentionsOriginal(text, original)) return true;
  for (const span of inlineSpans(text)) {
    if (mentionsOriginal(span, original)) return true;
  }
  return false;
}
