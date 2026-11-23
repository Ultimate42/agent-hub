// Answer buttons on a message (« boutons de réponse »): a poster adds `buttons` to its message and the hub ends the text with the
// ```central block that the Central app draws as buttons at the right of the bubble (public/chat/answers.js in Central). The block is
// plain text, so any other reader (an agent reading the history, another app) sees what was offered.
//
//   buttons: true                      -> the trio: Oui (check), Non (cross), Je te réponds (bubble: the answer is a message)
//   buttons: ["oui", "non", "Plus tard"] -> « oui », « non », « message » are the trio's words; any other text is the label of a button
//   buttons: [{ label: "Valider", kind: "yes" }, { label: "Refuser", kind: "no" }, { label: "Autre", kind: "write" }]
//     kind: yes (check) | no (cross) | write (the person writes the answer) | choice (default, the label is sent as the answer)
//
// A tap sends the label as a reply to the message; « write » sends nothing and opens the reply bar on that message.
//
// The same thing written in the text, for an agent whose messages leave through a bridge or a script (no field to fill): the LAST line of the
// message. `[boutons]` is the trio; `[boutons: Valider | Reporter]` own labels; `[boutons: oui=Je valide | non=Je refuse | Plus tard]` a word of
// the trio before « = » gives the icon. The hub removes the line and adds the block. A line that does not parse is left as it is.

export const MAX_BUTTONS = 8;
export const MAX_LABEL = 80;
export const KINDS = ['yes', 'no', 'write', 'choice'];
const TRIO = [{ label: 'Oui', kind: 'yes' }, { label: 'Non', kind: 'no' }, { label: 'Je te réponds', kind: 'write' }];
const WORDS = { oui: TRIO[0], yes: TRIO[0], non: TRIO[1], no: TRIO[1], message: TRIO[2], write: TRIO[2] };
const MARKER_END = /\n*[ \t]*\[(?:boutons|buttons)(?:[ \t]*:([^\]\n]*))?\][ \t]*$/i;
const BLOCK_END = /\n*```central[ \t]*\n[\s\S]{1,8192}?\n```[ \t]*$/;

/** The buttons as [{ label, kind }], or { error }. `buttons`: true, a JSON text of the array, or the array. */
export function normalizeButtons(buttons) {
  let list = buttons;
  if (typeof list === 'string') {
    const t = list.trim();
    if (t === 'true') list = true;
    else { try { list = JSON.parse(t); } catch { return { error: 'buttons must be true or a list of labels' }; } }
  }
  if (list === true) return { buttons: TRIO.map((b) => ({ ...b })) };
  if (!Array.isArray(list) || !list.length) return { error: 'buttons must be true or a non-empty list of labels' };
  if (list.length > MAX_BUTTONS) return { error: `at most ${MAX_BUTTONS} buttons` };
  const out = [];
  for (const b of list) {
    let one;
    const kinded = typeof b === 'string' ? /^\s*(oui|non|message|yes|no|write)\s*=\s*(.+)$/i.exec(b) : null;
    if (kinded) one = { label: kinded[2], kind: WORDS[kinded[1].toLowerCase()].kind };
    else if (typeof b === 'string') one = WORDS[b.trim().toLowerCase()] ? { ...WORDS[b.trim().toLowerCase()] } : { label: b, kind: 'choice' };
    else if (b && typeof b === 'object' && !Array.isArray(b)) one = { label: b.label, kind: b.kind === undefined ? 'choice' : b.kind };
    else return { error: 'a button is a text or { label, kind }' };
    if (typeof one.label !== 'string') return { error: 'a button needs a label' };
    one.label = one.label.replace(/\s+/g, ' ').trim();
    if (!one.label || one.label.length > MAX_LABEL) return { error: `a button label is 1 to ${MAX_LABEL} characters` };
    if (!KINDS.includes(one.kind)) return { error: `kind must be one of ${KINDS.join(', ')}` };
    if (out.some((x) => x.label.toLowerCase() === one.label.toLowerCase())) return { error: `two buttons are called « ${one.label} »` };
    out.push(one);
  }
  return { buttons: out };
}

/** `content` ended with the block of `buttons`. { content } or { error }. */
export function withButtons(content, buttons) {
  const n = normalizeButtons(buttons);
  if (n.error) return { error: n.error };
  if (typeof content !== 'string' || !content.trim()) return { error: 'buttons need a question: content is empty' };
  if (BLOCK_END.test(content)) return { error: 'the content already ends with a ```central block: drop it or drop buttons' };
  return { content: `${content.replace(/\s+$/, '')}\n\n\`\`\`central\n${JSON.stringify({ buttons: n.buttons })}\n\`\`\`` };
}

/** A message that ends with the line `[boutons]` / `[boutons: a | b]`: { content (the text without the line), buttons } ; null when it does not. */
export function markerOf(content) {
  if (typeof content !== 'string') return null;
  const m = MARKER_END.exec(content);
  if (!m) return null;
  const text = content.slice(0, m.index);
  if (!text.trim()) return null;
  const n = m[1] === undefined || !m[1].trim() ? { buttons: true } : { buttons: m[1].split('|').map((x) => x.trim()).filter(Boolean) };
  if (normalizeButtons(n.buttons).error) return null;
  return { content: text, buttons: n.buttons };
}
