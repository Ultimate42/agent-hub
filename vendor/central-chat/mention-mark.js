// Puts forward, in the text of a message, the members it names (« @Alice »). A module of its own: it takes the DOM of a
// message (or any element) and a list of people, and knows neither rooms nor a chat. Looks: the page's own stylesheet (classes `mention`, `mention me`, `--mw` for the colour).
import { findMentions } from './people.js';

/**
 * Puts forward the members a text names (« @Alice »): each becomes <span class="mention" style="--mw: colour">, and
 * `.me` when it names the reader. The syntax is the hub's, the same one that wakes an agent (people.js findMentions). Text
 * inside a link, code, a file card or a button is left as it is. people: { names (people.js mentionNames), color(name) →
 * hex | null, me }. Returns true when the text names the reader.
 */
export function markMentions(root, people, me) {
  if (!people?.names?.length || !root.textContent.includes('@')) return false;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (n) => (n.data.includes('@') && !n.parentElement.closest('a, code, pre, button, .md-code, .fcard, .att-file, .mention') ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT)
  });
  const nodes = [];
  for (let n = walker.nextNode(); n; n = walker.nextNode()) nodes.push(n);
  let aimed = false;
  for (const node of nodes) {
    const found = findMentions(node.data, people.names);
    if (!found.length) continue;
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const f of found) {
      frag.append(node.data.slice(last, f.start));
      const you = !!me && f.name.toLowerCase() === String(me).toLowerCase();
      const span = document.createElement('span');
      span.className = you ? 'mention me' : 'mention';
      span.dataset.mention = f.name;
      const hex = you ? null : people.color?.(f.name);
      if (hex) span.style.setProperty('--mw', hex);
      span.textContent = node.data.slice(f.start, f.end);
      frag.append(span);
      aimed = aimed || you;
      last = f.end;
    }
    frag.append(node.data.slice(last));
    node.replaceWith(frag);
  }
  return aimed;
}
