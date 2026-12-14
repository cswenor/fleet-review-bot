import MarkdownIt from 'markdown-it';

const markdown = new MarkdownIt('commonmark', { html: false });

function inlineText(text) {
  let visible = '';
  for (const token of markdown.parseInline(text, {})[0].children) {
    // Formatting boundaries are not word boundaries: **file:14**,0 is
    // still one malformed locator, and `file`:14 still names the file.
    if (token.type === 'text' || token.type === 'code_inline') visible += token.content;
    else if (token.type === 'softbreak' || token.type === 'hardbreak' || token.type === 'image') visible += ' ';
  }
  return visible;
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
  // Consume the whole prose word before peeling punctuation, so a malformed
  // list or range cannot count as a shorter, valid locator. Prose can continue
  // after a closing parenthesis and separator without an intervening space.
  for (const [, word] of inlineText(text).matchAll(/(?:^|[\s(])([^\s(]\S*)/gu)) {
    const token = word.replace(/(:[\d,.-]+)\)+(?=[:;!?–—]|[,.]\p{L}).+$/u, '$1')
      .replace(/(?:[.,;:!?]?\)+[.,;:!?]?|[.,;:!?])$/u, '');
    const colon = token.lastIndexOf(':');
    if (colon < 1) continue;
    const path = relativePath(token.slice(0, colon));
    const lines = token.slice(colon + 1);
    if (!path.includes('://') && !/^review\/(?:symlinks\/)?prior\//u.test(path) && isLineLocator(lines)) {
      yield { path, lines };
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
  return mentionsOriginal(text, original) || mentionsOriginal(inlineText(text), original);
}
