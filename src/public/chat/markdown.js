// Markdown of a message, as a safe subset: paragraphs, headings, bold, italic, strike, inline code, fenced code (with a Copy button),
// quotes, nested lists, simple tables, rules, http(s) links. The text is NEVER turned into HTML: parseMarkdown() gives a small tree of
// plain objects and renderMarkdown() builds DOM nodes with textContent, so a "<script>" in a message is only letters on the screen,
// and a link is only drawn when it starts with http:// or https://.
//
// The two halves are apart so that the parser is tested without a browser (tests/markdown.test.js), and the DOM builder with a tiny
// stand-in for the document. The look is the page's stylesheet (classes md-*, room.css).

const SAFE_URL = /^https?:\/\/[^\s<>"']+$/i;
const BARE_URL = /https?:\/\/[^\s<>"'`]+/;
const TRAILING = /[.,;:!?)\]}»…*_]+$/;

/** The inline tree of one line of text. Nodes: {t:'text',v} {t:'b'|'i'|'del',c} {t:'code',v} {t:'a',href,c}. */
export function parseInline(text, { links = true } = {}) {
  const out = [];
  let rest = String(text ?? '');
  const push = (node) => {
    if (node.t === 'text' && out.length && out[out.length - 1].t === 'text') out[out.length - 1].v += node.v;
    else out.push(node);
  };
  // The first construct that starts the earliest in `rest`
  const RULES = [
    { re: /`([^`\n]+)`/, make: (m) => ({ t: 'code', v: m[1] }) },
    { re: /\*\*([^*\n](?:[^\n]*?[^*\n])?)\*\*/, make: (m) => ({ t: 'b', c: parseInline(m[1], { links }) }) },
    { re: /~~([^~\n]+)~~/, make: (m) => ({ t: 'del', c: parseInline(m[1], { links }) }) },
    { re: /(?<![\w*])\*([^*\s](?:[^*\n]*[^*\s])?)\*(?![\w*])/, make: (m) => ({ t: 'i', c: parseInline(m[1], { links }) }) },
    { re: /(?<![\w_])_([^_\s](?:[^_\n]*[^_\s])?)_(?![\w_])/, make: (m) => ({ t: 'i', c: parseInline(m[1], { links }) }) }
  ];
  if (links) {
    RULES.push({
      re: /\[([^\]\n]{1,300})\]\(([^\s)]+)\)/,
      make: (m) => (SAFE_URL.test(m[2]) ? { t: 'a', href: m[2], c: parseInline(m[1], { links: false }) } : { t: 'text', v: m[0] })
    });
    RULES.push({
      re: BARE_URL,
      make: (m) => {
        const url = m[0].replace(TRAILING, '');
        return SAFE_URL.test(url) ? { t: 'a', href: url, c: [{ t: 'text', v: url }], tail: m[0].slice(url.length) } : { t: 'text', v: m[0] };
      }
    });
  }
  while (rest) {
    let best = null;
    for (const rule of RULES) {
      const m = rule.re.exec(rest);
      if (m && (!best || m.index < best.m.index)) best = { m, rule };
    }
    if (!best) { push({ t: 'text', v: rest }); break; }
    if (best.m.index > 0) push({ t: 'text', v: rest.slice(0, best.m.index) });
    const node = best.rule.make(best.m);
    const tail = node.tail; delete node.tail;
    push(node);
    if (tail) push({ t: 'text', v: tail });
    rest = rest.slice(best.m.index + best.m[0].length);
  }
  return out;
}

const TABLE_SEP = /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/;
const cells = (line) => line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((c) => c.trim());
const isTableStart = (head, sep) => sep !== undefined && head.includes('|') && sep.includes('|') && sep.includes('-') && TABLE_SEP.test(sep) && cells(head).length === cells(sep).length;
const alignOf = (cell) => (/^:-+:$/.test(cell) ? 'center' : /-:$/.test(cell) ? 'right' : null);

/** The blocks of a text: code, quote, ul/ol (nested through `items[].children`), h, table, hr, p. */
export function parseMarkdown(text) {
  const lines = String(text ?? '').replace(/\r\n?/g, '\n').replace(/\s+$/, '').split('\n');
  const blocks = [];
  let para = null;
  let quote = null;
  let list = null; // { block, stack: [{ indent, block }] }
  const flush = () => { para = null; quote = null; list = null; };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const fence = /^\s*(```+|~~~+)\s*([\w+#.-]*)\s*$/.exec(line);
    if (fence) {
      flush();
      const body = [];
      const close = new RegExp('^\\s*' + fence[1][0] + '{' + fence[1].length + ',}\\s*$');
      for (i++; i < lines.length && !close.test(lines[i]); i++) body.push(lines[i]);
      blocks.push({ t: 'code', lang: fence[2] || '', code: body.join('\n') });
      continue;
    }
    if (!line.trim()) { flush(); continue; }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flush(); blocks.push({ t: 'hr' }); continue; }
    if (isTableStart(line, lines[i + 1])) {
      flush();
      const align = cells(lines[i + 1]).map(alignOf);
      const head = cells(line).map((c) => parseInline(c));
      const rows = [];
      i += 1;
      while (i + 1 < lines.length && lines[i + 1].includes('|') && lines[i + 1].trim()) rows.push(cells(lines[++i]).map((c) => parseInline(c)));
      blocks.push({ t: 'table', align, head, rows });
      continue;
    }
    const q = /^\s*>\s?(.*)$/.exec(line);
    if (q) {
      para = null; list = null;
      if (!quote) { quote = { t: 'quote', lines: [] }; blocks.push(quote); }
      quote.lines.push(parseInline(q[1]));
      continue;
    }
    quote = null;
    const item = /^(\s*)(?:[-*+•]|(\d+)[.)])\s+(.*)$/.exec(line);
    if (item) {
      para = null;
      const indent = item[1].replace(/\t/g, '    ').length;
      const ordered = item[2] !== undefined;
      if (!list) {
        const block = { t: ordered ? 'ol' : 'ul', start: ordered ? Number(item[2]) : 1, items: [] };
        blocks.push(block);
        list = { stack: [{ indent, block }] };
      }
      // Deeper than the current level: a list inside the last item; shallower: back up to the level it belongs to
      let top = list.stack[list.stack.length - 1];
      if (indent > top.indent && top.block.items.length) {
        const parent = top.block.items[top.block.items.length - 1];
        const block = { t: ordered ? 'ol' : 'ul', start: ordered ? Number(item[2]) : 1, items: [] };
        (parent.children ||= []).push(block);
        list.stack.push({ indent, block });
      } else {
        while (list.stack.length > 1 && indent < top.indent) { list.stack.pop(); top = list.stack[list.stack.length - 1]; }
      }
      list.stack[list.stack.length - 1].block.items.push({ inline: parseInline(item[3]) });
      continue;
    }
    list = null;
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading) { para = null; blocks.push({ t: 'h', level: Math.min(heading[1].length, 4), inline: parseInline(heading[2]) }); continue; }
    if (!para) { para = { t: 'p', lines: [] }; blocks.push(para); }
    para.lines.push(parseInline(line));
  }
  return blocks;
}

/** What the renderer writes in the page: the words are the page's (translated there), never the message's. */
export const MARKDOWN_LABELS = { copy: 'Copy', copied: 'Copied', copyFailed: 'Copy failed', code: 'Code' };

/** Copy text to the clipboard (the async API, then a hidden field for a page that is not in a secure context). */
export async function copyText(text, win = globalThis) {
  try { await win.navigator.clipboard.writeText(text); return true; } catch { /* the fallback below */ }
  try {
    const doc = win.document;
    const ta = doc.createElement('textarea');
    ta.value = text;
    ta.style.cssText = 'position:fixed;opacity:0;top:0;left:0';
    doc.body.append(ta);
    ta.select();
    const ok = doc.execCommand('copy');
    ta.remove();
    return !!ok;
  } catch { return false; }
}

function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

/** Draws inline nodes into `parent` (text only goes through createTextNode / textContent). */
export function renderInline(doc, parent, nodes) {
  for (const n of nodes) {
    if (n.t === 'text') parent.append(doc.createTextNode(n.v));
    else if (n.t === 'code') parent.append(el(doc, 'code', '', n.v));
    else if (n.t === 'a') {
      const a = el(doc, 'a');
      a.setAttribute('href', n.href);
      a.setAttribute('target', '_blank');
      a.setAttribute('rel', 'noopener noreferrer');
      renderInline(doc, a, n.c);
      parent.append(a);
    } else {
      const node = el(doc, n.t === 'b' ? 'strong' : n.t === 'i' ? 'em' : 'del');
      renderInline(doc, node, n.c);
      parent.append(node);
    }
  }
}

function renderLines(doc, parent, lines) {
  lines.forEach((inline, i) => { if (i) parent.append(doc.createElement('br')); renderInline(doc, parent, inline); });
}

function renderList(doc, block) {
  const list = el(doc, block.t);
  if (block.t === 'ol' && block.start !== 1) list.setAttribute('start', String(block.start));
  for (const it of block.items) {
    const li = el(doc, 'li');
    renderInline(doc, li, it.inline);
    for (const child of it.children || []) li.append(renderList(doc, child));
    list.append(li);
  }
  return list;
}

function codeNode(doc, block, labels, win) {
  const wrap = el(doc, 'div', 'md-code');
  const head = el(doc, 'div', 'md-code-head');
  const btn = el(doc, 'button', 'md-code-copy', labels.copy);
  btn.setAttribute('type', 'button');
  btn.setAttribute('aria-label', labels.copy);
  let timer = null;
  btn.addEventListener('click', async (e) => {
    e.stopPropagation?.();
    const ok = await copyText(block.code, win);
    btn.textContent = ok ? labels.copied : labels.copyFailed;
    btn.className = 'md-code-copy' + (ok ? ' done' : '');
    clearTimeout(timer);
    timer = setTimeout(() => { btn.textContent = labels.copy; btn.className = 'md-code-copy'; }, 1800);
  });
  head.append(el(doc, 'span', 'md-code-lang', block.lang || labels.code), btn);
  const pre = el(doc, 'pre');
  pre.setAttribute('tabindex', '0'); // a keyboard user can scroll a long line
  pre.append(el(doc, 'code', '', block.code));
  wrap.append(head, pre);
  return wrap;
}

function tableNode(doc, block) {
  const wrap = el(doc, 'div', 'md-table');
  const table = el(doc, 'table');
  const thead = el(doc, 'thead');
  const hr = el(doc, 'tr');
  block.head.forEach((c, i) => {
    const th = el(doc, 'th');
    if (block.align[i]) th.setAttribute('style', 'text-align:' + block.align[i]);
    renderInline(doc, th, c);
    hr.append(th);
  });
  thead.append(hr);
  const tbody = el(doc, 'tbody');
  for (const row of block.rows) {
    const tr = el(doc, 'tr');
    block.head.forEach((_, i) => {
      const td = el(doc, 'td');
      if (block.align[i]) td.setAttribute('style', 'text-align:' + block.align[i]);
      renderInline(doc, td, row[i] || []);
      tr.append(td);
    });
    tbody.append(tr);
  }
  table.append(thead, tbody);
  wrap.append(table);
  return wrap;
}

/** Draws `text` into `container`. doc: the document; labels: MARKDOWN_LABELS translated by the page; win: for the clipboard. */
export function renderMarkdown(doc, container, text, { labels = MARKDOWN_LABELS, win = globalThis } = {}) {
  for (const b of parseMarkdown(text)) {
    if (b.t === 'code') container.append(codeNode(doc, b, labels, win));
    else if (b.t === 'table') container.append(tableNode(doc, b));
    else if (b.t === 'ul' || b.t === 'ol') container.append(renderList(doc, b));
    else if (b.t === 'hr') container.append(doc.createElement('hr'));
    else if (b.t === 'quote') renderLines(doc, container.appendChild(el(doc, 'blockquote')), b.lines);
    else if (b.t === 'h') renderInline(doc, container.appendChild(el(doc, 'p', 'md-h md-h' + b.level)), b.inline);
    else renderLines(doc, container.appendChild(el(doc, 'p')), b.lines);
  }
  return container;
}
