// Answer buttons of a message (src/utils/answer-buttons.js is the hub side): the text of a message ends with a ```central block
// holding {"buttons":[{"label","kind"}]}. The page hides the block and draws the buttons under the bubble; a tap sends the label as a
// reply to that message. Nothing is stored for the state: a button is "answered" when the reader has replied to the message with
// the text of one of its labels, so every device and every agent reading the history sees the same thing.
// Pure functions (no DOM).

export const BUTTON_KINDS = ['yes', 'no', 'write', 'choice'];
const BLOCK_END = /\n*```central[ \t]*\n([\s\S]{1,8192}?)\n```[ \t]*$/;

const label = (v) => typeof v === 'string' && v.trim() !== '' && v.length <= 80;
const valid = (b) => label(b) || (!!b && typeof b === 'object' && !Array.isArray(b) && label(b.label) && (b.kind === undefined || BUTTON_KINDS.includes(b.kind)));

/** The text without its ```central block, and the buttons of that block as [{label, kind}] (none when absent or invalid: the text then stays whole). */
export function splitButtons(content) {
  const text = typeof content === 'string' ? content : '';
  const m = BLOCK_END.exec(text);
  if (!m) return { text, buttons: [] };
  try {
    const rich = JSON.parse(m[1]);
    const list = rich && typeof rich === 'object' && !Array.isArray(rich) ? rich.buttons : null;
    if (!Array.isArray(list) || !list.length || list.length > 8 || !list.every(valid)) return { text, buttons: [] };
    return {
      text: text.slice(0, m.index),
      buttons: list.map((b) => (typeof b === 'string' ? { label: b.trim(), kind: 'choice' } : { label: b.label.trim(), kind: b.kind || 'choice' }))
    };
  } catch {
    return { text, buttons: [] };
  }
}

/**
 * What a reader sees of the buttons of message `m`: null when it has none or is the reader's own; else
 * { buttons, answered, chosen (index or null) }. `messages`: the thread; `me`: the reader's name.
 */
export function answersOf(m, messages, me) {
  if (!m || m.deleted || m.author === me || typeof m.content !== 'string') return null;
  const { buttons } = splitButtons(m.content);
  if (!buttons.length) return null;
  // Only a reply that says one of the labels answers the choice; a comment or a quote does not freeze the buttons
  for (const x of messages || []) {
    if (x.author !== me || x.reply_to !== m.id || x.deleted) continue;
    const said = String(x.content || '').replace(/^> .*\n\n/, '').trim();
    const chosen = buttons.findIndex((b) => b.kind !== 'write' && b.label === said);
    if (chosen >= 0) return { buttons, answered: true, chosen };
  }
  return { buttons, answered: false, chosen: null };
}
