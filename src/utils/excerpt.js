// Short extract of a message for notices written by the hub (a reaction, a quoted message): the first words, bounded in characters.

/**
 * The first `words` words of a text on one line, at most `maxChars` characters, "…" appended when something was cut.
 * `skipQuote`: a reply may open with a quoted block (lines starting with ">", then a blank line); the extract is
 * then taken from what follows, unless nothing follows.
 */
export function excerpt(content, { words = 10, maxChars = 100, skipQuote = false } = {}) {
  let text = typeof content === 'string' ? content : '';
  if (skipQuote && text.startsWith('>')) {
    const rest = text.replace(/^(?:>[^\n]*\n?)+\s*/, '');
    if (rest.trim()) text = rest;
  }
  const all = text.trim().split(/\s+/).filter(Boolean);
  if (all.length === 0) return '';
  let out = all.slice(0, words).join(' ');
  let cut = all.length > words;
  const chars = Array.from(out); // code points: an emoji is never split
  if (chars.length > maxChars) { out = chars.slice(0, maxChars).join('').trimEnd(); cut = true; }
  return cut ? out + '…' : out;
}
