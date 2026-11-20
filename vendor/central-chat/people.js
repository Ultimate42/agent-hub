// Who speaks in a room, as the chat shows it: the members one can mention (@Name), a colour of their own for each author, and
// where a message names someone. Pure functions (no DOM, no network), usable by a page and by a server alike (one source for
// the syntax and for the palette).
//
// The syntax is Agent Hub's, not ours: a message names a member with « @Name » (the name may hold spaces, accents or
// parentheses), case ignored, and the name ends where a letter, a digit or _ would continue it (agent-hub/src/utils/mentions.js
// isMentioned, which wakes the agent; the nearest check there is wake-policy.js isAddressed). Nothing here changes it.

/** Hub-internal authors: never mentioned, never coloured (agent-hub/src/wake-policy.js isSystemAuthor). */
export function isSystemName(name) {
  const n = String(name || '').trim().toLowerCase();
  return !n || n === 'system' || n === 'hubwatchdog' || n === 'transcription' || n.startsWith('auto-');
}

const WORD = /[\p{L}\p{N}_]/u;
const fold = (s) => String(s).toLowerCase();

/** The names the chat can show as mentions: no duplicate (case apart), no system author, longest first (« Alice Smith »
 *  wins over « Alice » where both are members). */
export function mentionNames(members) {
  const seen = new Set(), out = [];
  for (const m of members || []) {
    const name = typeof m === 'string' ? m : m?.name;
    if (!name || isSystemName(name) || seen.has(fold(name))) continue;
    seen.add(fold(name));
    out.push(name);
  }
  return out.sort((a, b) => b.length - a.length);
}

/** Where `text` names a member: [{ start, end, name }] (start at the @, end after the name), in order, without overlap.
 *  `names` as given by mentionNames (longest first). */
export function findMentions(text, names) {
  const out = [];
  if (typeof text !== 'string' || !names?.length) return out;
  // Positions are those of `text` itself: only slices of the same length are compared, each lowercased on its own (lowercasing the
  // whole text can change its length, « İ » becomes two units, and every later position would shift).
  const folded = names.map(fold);
  for (let i = text.indexOf('@'); i >= 0; i = text.indexOf('@', i + 1)) {
    for (let k = 0; k < names.length; k++) {
      const end = i + 1 + names[k].length;
      if (end > text.length || fold(text.slice(i + 1, end)) !== folded[k] || WORD.test(text.charAt(end))) continue;
      out.push({ start: i, end, name: names[k] });
      i = end - 1;
      break;
    }
  }
  return out;
}

/** True when `text` names `name` (the hub's own test, for the reader's own name). */
export const mentions = (text, name) => !!name && findMentions(text, [name]).length > 0;

const QUERY = /(^|[\s(])@([^\n@]{0,40})$/u;
/** What is being typed at the end of `before` (the text up to the caret) when it is a mention: { start, query }, else null.
 *  start = offset of the @ in `before`. A name with spaces is searched as typed, spaces included. */
export function mentionQuery(before) {
  const m = QUERY.exec(String(before ?? ''));
  return m ? { start: m.index + m[1].length, query: m[2] } : null;
}

const plain = (s) => fold(s).normalize('NFD').replace(/[̀-ͯ]/g, '');
/** The members matching what is typed after the @ : names starting with it first, then names holding it at the start of a
 *  word or inside (« smith » finds AliceSmith). Accents and case are ignored. `me` is never offered. */
export function suggest(members, query, me = null, limit = 8) {
  const q = plain(query || ''); // not trimmed: « Alice » followed by a space is a name complete, not one being typed
  const mine = me ? fold(me) : null;
  const starts = [], inside = [];
  for (const m of members || []) {
    if (!m?.name || isSystemName(m.name) || fold(m.name) === mine) continue;
    const n = plain(m.name);
    if (!q || n.startsWith(q)) starts.push(m);
    else if (n.includes(q)) inside.push(m);
  }
  return [...starts, ...inside].slice(0, limit);
}

// ---- colours ----
// Dark-blue palette: light, slightly desaturated tones that hold ≥ 7:1 on dark bubbles. No red or orange (the alert colours)
// and no sky blue (the reader's own accent #8cc4ff): the reader is the blue one, every other author has another tone. Order = the hue wheel, so that two neighbours differ less than two far ones.
export const PALETTE = [
  { id: 'cyan', hex: '#6ee7f2' },
  { id: 'teal', hex: '#5fe0c0' },
  { id: 'green', hex: '#8ee08a' },
  { id: 'lime', hex: '#cde36a' },
  { id: 'gold', hex: '#f2cf6b' },
  { id: 'pink', hex: '#f59ac8' },
  { id: 'magenta', hex: '#e29af2' },
  { id: 'violet', hex: '#b9a6ff' },
  { id: 'indigo', hex: '#93a4ff' }
];
/** The reader's own colour (the app's accent). */
export const SELF = { id: 'self', hex: '#8cc4ff' };

function slotOf(name) { // FNV-1a over the lowercased name: the same slot everywhere, whatever the room
  let h = 0x811c9dc5;
  for (const ch of fold(name)) { h ^= ch.codePointAt(0); h = Math.imul(h, 0x01000193) >>> 0; }
  return h % PALETTE.length;
}

/** The slot a name receives the first time it is seen (a page or a server keeps it from then on, so a colour never changes
 *  by itself). `worn`: the slots of the members already in the room, `usage[slot]`: how many names wear it
 *  elsewhere. Order of wishes: a slot nobody here wears, as far as possible from the ones worn (the palette follows the hue
 *  wheel: two neighbours are two close tones), then the least worn elsewhere, then the closest to what the name's hash says. */
const before = (a, b) => { for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return a[i] < b[i]; return false; }; // a comes first, key by key
export function pickSlot(name, worn = [], usage = []) {
  const want = slotOf(name);
  let best = null;
  for (let s = 0; s < PALETTE.length; s++) {
    if (worn.includes(s)) continue;
    const key = [-Math.min(3, ...worn.map((w) => Math.abs(w - s))), usage[s] || 0, Math.abs(s - want)];
    if (!best || before(key, best.key)) best = { s, key };
  }
  return best ? best.s : want; // more members than tones: the palette is shared
}

/** The colour of one author alone, from the name only: what a chat without the room's list of colours shows. */
export const colorOf = (name, me = null) => (me && fold(name) === fold(me) ? SELF : PALETTE[slotOf(name)]);
