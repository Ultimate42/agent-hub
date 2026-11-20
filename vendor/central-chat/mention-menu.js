// « @ » in a text field offers the members of the room: a list above the field, filtered as one types, a touch inserts « @Name ».
// A module of its own, usable with any editable field (a contenteditable or a textarea-like surface): a message bar hands it
// its field, nothing here knows rooms or the bar. Looks: the page's own stylesheet (classes `cmp-mentions`, `cmp-mention`, `on`, `cmp-mention-dot`, `-name`, `-role`). Syntax and filtering: people.js (the hub's own syntax,
// unchanged).
//
// attachMentionMenu({ field, host, members, insertText?, changed?, isBusy?, labels? }) → { refresh, close, isOpen, element }
//   field: the editable element (its text nodes hold what is typed) · host: the positioned box the list is placed in, above its top
//   edge (the bar: it rises with it when the keyboard opens, and the field keeps the focus, so the keyboard stays open)
//   members() → { members: [{ name, role, color }], me } · insertText(text): how the page writes into the field (default: execCommand)
//   changed(): called after an insertion · isBusy(): true = no list now (a note being recorded)
//   labels: { list, roles: { role: text } } the words the list shows and announces (default: French, as the first version had them)
// Desktop: ArrowUp/ArrowDown, Enter or Tab choose, Escape closes. Phone: Enter stays a line break.
import { mentionQuery, suggest } from './people.js';

export const LABELS_FR = { list: 'Mentionner un membre du salon', roles: { human: 'humain', agent: 'agent', manager: 'manager', observer: 'observateur', automatic: 'automatique' } };
export const LABELS_EN = { list: 'Mention a room member', roles: { human: 'human', agent: 'agent', manager: 'manager', observer: 'observer', automatic: 'automatic' } };
let boxes = 0; // lists created so far (their ids)

const el = (tag, cls, props = {}) => Object.assign(document.createElement(tag), { className: cls }, props);

export function attachMentionMenu({ field, host, members, insertText, changed = () => {}, isBusy = () => false, labels = LABELS_FR }) {
  const ROLES = labels.roles || {};
  const box = el('div', 'cmp-mentions', { hidden: true, id: `cmp-mentions-${++boxes}` });
  box.setAttribute('role', 'listbox');
  box.setAttribute('aria-label', labels.list || LABELS_FR.list);
  host.append(box);
  field.setAttribute('aria-autocomplete', 'list');
  field.setAttribute('aria-controls', box.id);
  field.setAttribute('aria-expanded', 'false');
  const write = insertText || ((t) => document.execCommand?.('insertText', false, t));

  let pick = null; // { node, start, end, list, active } while the list is open

  function close() {
    if (!pick) return;
    pick = null;
    box.hidden = true;
    box.replaceChildren();
    field.setAttribute('aria-expanded', 'false');
    field.removeAttribute('aria-activedescendant');
  }

  function paint() {
    const rows = pick.list.map((m, i) => {
      const row = el('div', 'cmp-mention' + (i === pick.active ? ' on' : ''), { id: `${box.id}-${i}` });
      row.setAttribute('role', 'option');
      row.setAttribute('aria-selected', i === pick.active ? 'true' : 'false');
      row.dataset.i = String(i);
      const dot = el('span', 'cmp-mention-dot');
      dot.setAttribute('aria-hidden', 'true');
      const name = el('span', 'cmp-mention-name', { textContent: '@' + m.name });
      if (m.color) { dot.style.background = m.color; name.style.color = m.color; }
      row.append(dot, name, el('span', 'cmp-mention-role', { textContent: ROLES[m.role] || m.role || '' }));
      return row;
    });
    box.replaceChildren(...rows);
    box.hidden = false;
    field.setAttribute('aria-expanded', 'true');
    field.setAttribute('aria-activedescendant', `${box.id}-${pick.active}`);
    rows[pick.active]?.scrollIntoView({ block: 'nearest' });
  }

  /** Opens, refreshes or closes the list according to what stands before the caret. */
  function refresh() {
    if (isBusy()) return;
    const sel = window.getSelection();
    const node = sel.anchorNode;
    // What is typed after the last « @ » of the text node holding the caret: the node is the line being written, so the offsets
    // stay right whatever the browser does with line breaks. Typing under the keyboard's composition counts (Android keeps the word there).
    if (!sel.rangeCount || !sel.isCollapsed || !node || node.nodeType !== 3 || !field.contains(node)) return close();
    const q = mentionQuery(node.data.slice(0, sel.anchorOffset));
    if (!q) return close();
    const { members: list0, me } = members() || {};
    const list = suggest(list0, q.query, me);
    if (!list.length) return close();
    const same = pick && pick.node === node && pick.list.length === list.length && pick.list.every((m, i) => m.name === list[i].name);
    pick = { node, start: q.start, end: sel.anchorOffset, list, active: same ? pick.active : 0 };
    paint();
  }

  // The keyboard's composition (Gboard keeps the word being typed, « @Al », under composition): replacing text while it is open can
  // make the keyboard put the old word back (« @Al » after « @Alice »). So a choice made during a composition waits for its end
  // (compositionend, or COMPOSE_WAIT ms if the keyboard never says), writes, then checks the text twice and repairs it.
  const COMPOSE_WAIT = 250;
  let composing = false, whenDone = null;
  field.addEventListener('compositionstart', () => { composing = true; });
  field.addEventListener('compositionend', () => { composing = false; const f = whenDone; whenDone = null; if (f) setTimeout(f, 0); });

  /** The member `i` of the list replaces what was typed after the @, followed by a space. */
  function choose(i) {
    const m = pick?.list[i];
    if (!m) return;
    const { node, start, end } = pick;
    close();
    field.focus({ preventScroll: true });
    if (!composing) return put(node, start, end, m);
    let done = false;
    const go = () => { if (done) return; done = true; whenDone = null; put(node, start, end, m); };
    whenDone = go;
    setTimeout(() => { composing = false; go(); }, COMPOSE_WAIT);
  }

  function put(node, start, end, m) {
    if (!node.isConnected) return;
    const word = `@${m.name} `, line = node.data, typed = line.slice(start, Math.min(end, line.length));
    const r = document.createRange();
    r.setStart(node, start);
    r.setEnd(node, Math.min(end, node.length));
    const sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
    write(word);
    // what stands there now: the word, and nothing of what was typed left behind it
    const repair = () => {
      if (!node.isConnected) return;
      let d = node.data, fixed = false;
      if (d.slice(start, start + word.length) !== word) { d = d.slice(0, start) + word + d.slice(Math.min(end, d.length)); fixed = true; }
      if (typed.length > 1 && d.slice(start + word.length, start + word.length + typed.length) === typed) { d = d.slice(0, start + word.length) + d.slice(start + word.length + typed.length); fixed = true; }
      if (!fixed) return;
      node.data = d;
      const at = document.createRange();
      at.setStart(node, Math.min(start + word.length, node.length));
      at.collapse(true);
      const s2 = window.getSelection();
      s2.removeAllRanges();
      s2.addRange(at);
      changed();
    };
    repair();
    setTimeout(repair, 0);   // the keyboard answers in the next task
    setTimeout(repair, 120); // and sometimes once more
    changed();
  }

  const keep = (e) => e.preventDefault(); // a touch on the list never takes the focus from the field
  box.addEventListener('pointerdown', keep);
  box.addEventListener('mousedown', keep);
  box.addEventListener('click', (e) => { const row = e.target.closest('.cmp-mention'); if (row) choose(Number(row.dataset.i)); });
  field.addEventListener('keydown', (e) => {
    if (!pick || e.isComposing) return;
    const fine = !matchMedia('(pointer: coarse)').matches;
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      pick.active = (pick.active + (e.key === 'ArrowDown' ? 1 : pick.list.length - 1)) % pick.list.length;
      paint();
    } else if (e.key === 'Escape') {
      close(); e.stopPropagation();
    } else if (e.key === 'Tab' || (e.key === 'Enter' && fine && !e.shiftKey)) {
      choose(pick.active);
    } else return;
    e.preventDefault();
  });
  field.addEventListener('keyup', (e) => { if (!['ArrowDown', 'ArrowUp', 'Escape', 'Enter', 'Tab'].includes(e.key)) refresh(); });
  field.addEventListener('pointerup', () => setTimeout(refresh, 0)); // the caret moved by a touch
  field.addEventListener('blur', () => setTimeout(() => { if (document.activeElement !== field) close(); }, 150));

  return { refresh, close, isOpen: () => !!pick, element: box };
}
