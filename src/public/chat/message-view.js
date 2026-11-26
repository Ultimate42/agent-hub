// One message of the room, as DOM nodes: avatar, author line, quoted reply, text (Markdown), pictures, files, players, answer buttons,
// reactions and the actions that appear under the pointer. The builders take the document and plain data, set no listener of their
// own (the page listens once, on the list, and finds the action in `data-act`), and never give a message text to innerHTML (the only
// innerHTML is a constant icon): see markdown.js. Pure helpers (dates, grouping, file kinds) are exported for the tests.
import { renderMarkdown } from './markdown.js';
import { splitButtons } from './answers.js';
import { ICONS } from './icons.js';

// ---- time -------------------------------------------------------------------------------------------------------------
/** SQLite writes "YYYY-MM-DD HH:MM:SS" in UTC without a zone; live events carry an ISO string. */
export function parseDate(s) {
  if (s instanceof Date) return s;
  if (typeof s === 'number') return new Date(s);
  if (!s) return new Date(NaN);
  return new Date(/[zZ]|[+-]\d\d:?\d\d$/.test(s) ? s : String(s).replace(' ', 'T') + 'Z');
}
export const dayKey = (d) => (Number.isNaN(d.getTime()) ? '' : `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`);
export function dayLabel(d, t, locale, now = new Date()) {
  if (dayKey(d) === dayKey(now)) return t('today');
  const yesterday = new Date(now); yesterday.setDate(now.getDate() - 1);
  if (dayKey(d) === dayKey(yesterday)) return t('yesterday');
  return d.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long', ...(d.getFullYear() !== now.getFullYear() ? { year: 'numeric' } : {}) });
}
export const timeLabel = (d, locale) => (Number.isNaN(d.getTime()) ? '' : d.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' }));

/** A message continues the previous one (no avatar, no author line) when the same person wrote it within five minutes of it. */
export function continues(prev, msg) {
  if (!prev || !msg || prev.type === 'system' || msg.type === 'system' || prev.deleted) return false;
  if (!prev.author || prev.author !== msg.author) return false;
  const a = parseDate(prev.created_at), b = parseDate(msg.created_at);
  return dayKey(a) === dayKey(b) && b - a >= 0 && b - a < 5 * 60 * 1000;
}

// ---- text helpers -----------------------------------------------------------------------------------------------------
/** A reply posted through a bridge carries its quote in the text ("> Author : excerpt", blank line, answer): the page shows it as a chip. */
const QUOTE = /^> (.+?) : (.*)\n\n/;
export function splitQuote(msg) {
  if (!msg?.reply_to || typeof msg.content !== 'string') return null;
  const m = QUOTE.exec(msg.content);
  return m ? { author: m[1], text: m[2], body: msg.content.slice(m[0].length) } : null;
}
/** The text of a message as the page shows it: no quote prefix, no ```central block. */
export const bodyText = (msg) => splitButtons(splitQuote(msg)?.body ?? (msg.content || '')).text;

/** One line to name a message (the reply bar, a quote, a search result, a notification). */
export function snippetOf(msg, max = 90) {
  const text = bodyText(msg).replace(/```[\s\S]*?```/g, ' code ').replace(/[`*_>#~]/g, '').replace(/\s+/g, ' ').trim();
  if (text) return text.length > max ? text.slice(0, max - 1) + '…' : text;
  return msg.attachments?.length ? msg.attachments.map((a) => a.filename).join(', ') : '';
}

// ---- files ----------------------------------------------------------------------------------------------------------
/** A link the page may follow: this site's own path or an http(s) address; anything else (javascript:, data:) is refused. */
export function safeUrl(u) {
  const s = String(u || '');
  return /^\/(?!\/)/.test(s) || /^https?:\/\//i.test(s) ? s : null;
}
export function fileSize(n) {
  if (!Number.isFinite(n) || n <= 0) return '';
  return n < 1024 ? `${n} B` : n < 1048576 ? `${Math.round(n / 1024)} KB` : `${(n / 1048576).toFixed(1)} MB`;
}
const IMAGE = /^image\/(png|jpe?g|gif|webp|avif|bmp)$/i;
/** 'image' | 'audio' | 'video' | 'file' from the declared type (an image/svg is a file: opened on its own it could run scripts). */
export function attachmentKind(a) {
  const type = String(a?.mime_type || '').toLowerCase();
  if (IMAGE.test(type)) return 'image';
  if (type.startsWith('audio/')) return 'audio';
  if (/^video\/(mp4|webm|quicktime|x-m4v|ogg)$/.test(type)) return 'video';
  return 'file';
}
const FILE_KINDS = [
  [/\.pdf$|pdf/i, 'PDF', 'pdf'], [/\.(csv|xlsx?|ods|tsv)$|spreadsheet|csv/i, 'XLS', 'sheet'],
  [/\.(zip|7z|rar|tar|gz|tgz)$|zip|compressed|tar/i, 'ZIP', 'archive'], [/\.(docx?|odt|rtf)$|word|opendocument\.text/i, 'DOC', 'document'],
  [/\.(txt|md|log|json|ya?ml|xml)$|^text\//i, 'TXT', 'text'], [/\.(heic|heif|tiff?|bmp|svg)$|^image\//i, 'IMG', 'image']
];
/** [badge, wordKey] of a file card: a short badge in the card's corner and the key of the word that names its kind. */
export function fileKind(a) {
  const probe = `${a?.mime_type || ''} ${a?.filename || ''}`;
  const hit = FILE_KINDS.find(([re]) => re.test(probe));
  return hit ? [hit[1], hit[2]] : [(String(a?.filename || '').split('.').pop() || 'FILE').slice(0, 4).toUpperCase(), 'file'];
}

// ---- people ---------------------------------------------------------------------------------------------------------
export function initialOf(name) {
  const s = String(name || '?').trim();
  return (Array.from(s)[0] || '?').toUpperCase();
}
/** A colour for a name nobody gave one to (the same name always gets the same one). */
export function fallbackColor(name) {
  let h = 0;
  for (const c of String(name || '')) h = (h * 31 + c.codePointAt(0)) >>> 0;
  return `hsl(${h % 360} 55% 48%)`;
}

// ---- builders -------------------------------------------------------------------------------------------------------
function el(doc, tag, className, text) {
  const node = doc.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}
function icon(doc, name) {
  const span = el(doc, 'span', 'ico');
  span.innerHTML = ICONS[name] || ''; // a constant of icons.js, never a message
  return span;
}
function button(doc, act, label, iconName, extra = {}) {
  const b = el(doc, 'button', 'act');
  b.setAttribute('type', 'button');
  b.setAttribute('data-act', act);
  b.setAttribute('title', label);
  b.setAttribute('aria-label', label);
  for (const [k, v] of Object.entries(extra)) b.setAttribute(k, String(v));
  b.append(icon(doc, iconName));
  return b;
}

/** A day separator between two messages of different days. */
export function buildDaySep(doc, label) {
  return el(doc, 'div', 'day-sep', label);
}
/** A system line (a member came, left, the directive changed). */
export function buildSystem(doc, text) {
  return el(doc, 'div', 'msg system', text);
}

function attachmentsNode(doc, list, t) {
  const box = el(doc, 'div', 'atts');
  const pictures = list.filter((a) => attachmentKind(a) === 'image' && safeUrl(a.url));
  if (pictures.length) {
    const grid = el(doc, 'div', 'att-pics n' + Math.min(pictures.length, 4));
    for (const a of pictures.slice(0, 4)) {
      const link = el(doc, 'button', 'att-pic');
      link.setAttribute('type', 'button');
      link.setAttribute('data-act', 'lightbox');
      link.setAttribute('data-src', a.url);
      link.setAttribute('data-name', a.filename || '');
      link.setAttribute('aria-label', a.filename || t('image'));
      const img = el(doc, 'img');
      img.setAttribute('src', a.url);
      img.setAttribute('alt', a.filename || '');
      img.setAttribute('loading', 'lazy');
      img.setAttribute('decoding', 'async');
      link.append(img);
      if (pictures.length > 4 && a === pictures[3]) link.append(el(doc, 'span', 'att-more', '+' + (pictures.length - 4)));
      grid.append(link);
    }
    box.append(grid);
  }
  for (const a of list) {
    const kind = attachmentKind(a);
    const url = safeUrl(a.url);
    if (kind === 'image' && url) continue;
    if (!url) continue;
    if (kind === 'audio' || kind === 'video') {
      const media = el(doc, 'div', 'att-media ' + kind);
      if (kind === 'audio') media.append(el(doc, 'div', 'att-name', a.filename || ''));
      const m = el(doc, kind);
      m.setAttribute('controls', '');
      m.setAttribute('preload', kind === 'audio' ? 'none' : 'metadata');
      m.setAttribute('src', url);
      media.append(m);
      box.append(media);
      continue;
    }
    const [badge, wordKey] = fileKind(a);
    const card = el(doc, 'a', 'att-file');
    card.setAttribute('href', url);
    card.setAttribute('target', '_blank');
    card.setAttribute('rel', 'noopener noreferrer');
    card.setAttribute('download', a.filename || '');
    card.setAttribute('aria-label', `${t('download')} ${a.filename || ''}`);
    const info = el(doc, 'span', 'att-info');
    info.append(el(doc, 'span', 'att-name', a.filename || t('file')), el(doc, 'span', 'att-meta', [t(wordKey), fileSize(a.size)].filter(Boolean).join(' · ')));
    card.append(el(doc, 'span', 'att-badge', badge), info, icon(doc, 'download'));
    box.append(card);
  }
  return box;
}

function reactionsNode(doc, reactions, me) {
  const box = el(doc, 'div', 'reactions');
  for (const r of reactions) {
    const b = el(doc, 'button', 'reaction' + (r.members?.includes(me) ? ' mine' : ''));
    b.setAttribute('type', 'button');
    b.setAttribute('data-act', 'react');
    b.setAttribute('data-emoji', r.emoji);
    b.setAttribute('title', (r.members || []).join(', '));
    b.append(el(doc, 'span', 'emoji', r.emoji), el(doc, 'span', 'count', String(Number(r.count) || 0)));
    box.append(b);
  }
  return box;
}

function answersNode(doc, answers, t) {
  const box = el(doc, 'div', 'answers' + (answers.answered ? ' answered' : ''));
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', answers.answered ? t('answered') : t('answerGroup'));
  const ICON = { yes: 'check', no: 'close', write: 'message', choice: 'reply' };
  answers.buttons.forEach((b, i) => {
    const node = el(doc, 'button', `answer answer-${b.kind}` + (i === answers.chosen ? ' chosen' : ''));
    node.setAttribute('type', 'button');
    node.setAttribute('data-act', 'answer');
    node.setAttribute('data-index', String(i));
    if (answers.answered) { node.setAttribute('disabled', ''); if (i === answers.chosen) node.setAttribute('aria-pressed', 'true'); }
    node.append(icon(doc, ICON[b.kind] || 'reply'), el(doc, 'span', 'answer-label', b.label));
    box.append(node);
  });
  return box;
}

/**
 * The node of a message. ctx: { t, me, locale, cont, color(name), isAgent(msg), parent (the message it answers, if loaded),
 * answers (answersOf result or null), win }.
 */
export function buildMessage(doc, msg, ctx) {
  const { t, me } = ctx;
  const own = !!me && msg.author === me;
  const id = Number(msg.id) || 0;
  const node = el(doc, 'div', ['msg', 'message', own ? 'own' : 'other', ctx.cont ? 'cont' : '', msg.deleted ? 'is-deleted' : ''].filter(Boolean).join(' '));
  if (id) { node.setAttribute('id', 'msg-' + id); node.setAttribute('data-id', String(id)); }

  if (!own) {
    const av = el(doc, 'div', 'avatar', ctx.cont ? '' : initialOf(msg.author));
    av.setAttribute('aria-hidden', 'true');
    if (!ctx.cont) av.setAttribute('style', `background:${ctx.color(msg.author)}`);
    node.append(av);
  }

  const main = el(doc, 'div', 'main');
  const date = parseDate(msg.created_at);
  if (!ctx.cont) {
    const head = el(doc, 'div', 'head');
    if (!own) {
      head.append(el(doc, 'span', 'author', msg.author || '?'));
      if (ctx.isAgent?.(msg)) head.append(el(doc, 'span', 'badge', t('agent')));
    }
    const time = el(doc, 'time', 'time', timeLabel(date, ctx.locale));
    if (!Number.isNaN(date.getTime())) time.setAttribute('datetime', date.toISOString());
    head.append(time);
    main.append(head);
  }

  const bubble = el(doc, 'div', 'bubble');
  const quote = splitQuote(msg);
  const parentId = Number(msg.reply_to) || 0;
  if (parentId && !msg.deleted) {
    const q = el(doc, 'button', 'reply-quote');
    q.setAttribute('type', 'button');
    q.setAttribute('data-act', 'jump');
    q.setAttribute('data-id', String(parentId));
    const parent = ctx.parent;
    const who = parent?.author || msg.reply_to_author || quote?.author;
    const what = parent ? (parent.deleted ? t('deletedQuote') : snippetOf(parent, 80)) : (msg.reply_to_excerpt || quote?.text || '');
    q.append(icon(doc, 'reply'), el(doc, 'strong', '', who || '#' + parentId), el(doc, 'span', 'reply-text', what));
    bubble.append(q);
  }
  if (msg.deleted) {
    bubble.append(el(doc, 'p', 'deleted', t('deleted')));
  } else {
    const text = bodyText(msg);
    if (text.trim()) {
      const body = el(doc, 'div', 'body message-body');
      renderMarkdown(doc, body, text, { labels: { copy: t('copy'), copied: t('copied'), copyFailed: t('copyFailed'), code: t('code') }, win: ctx.win });
      bubble.append(body);
    }
    if (msg.attachments?.length) bubble.append(attachmentsNode(doc, msg.attachments, t));
    if (msg.edited_at) bubble.append(el(doc, 'span', 'edited', `(${t('edited')})`));
  }
  if (bubble.children.length || bubble.firstChild) main.append(bubble);

  if (!msg.deleted) {
    if (ctx.answers) main.append(answersNode(doc, ctx.answers, t));
    if (msg.reactions?.length) main.append(reactionsNode(doc, msg.reactions, me));
  }
  node.append(main);

  if (id && !msg.deleted) {
    const bar = el(doc, 'div', 'toolbar');
    bar.setAttribute('role', 'toolbar');
    bar.append(button(doc, 'picker', t('react'), 'react'), button(doc, 'reply', t('reply'), 'reply'));
    if (own) bar.append(button(doc, 'edit', t('edit'), 'edit'), button(doc, 'delete', t('delete'), 'trash'));
    node.append(bar);
  }
  return node;
}
