// What the room page takes from the shared chat modules (vendor/central-chat): a completion list on "@", mentions coloured by the
// member they name, and a send queue that keeps a message on the device until the server has it. This file is the page's own
// glue (it is not exported from anywhere); the modules it imports are generated, never edited here.
//
// Served as /src/public/room-chat.js, next to /vendor/central-chat/*.js: the relative imports are the same in the browser and in
// the tests. Nothing here touches the document at import time.
import { mentionNames, mentions, pickSlot, PALETTE } from '../../vendor/central-chat/people.js';
import { attachMentionMenu, LABELS_EN } from '../../vendor/central-chat/mention-menu.js';
import { markMentions } from '../../vendor/central-chat/mention-mark.js';
import { createSendQueue, errorText, isStuck, REASONS_EN, storageNames } from '../../vendor/central-chat/send-queue.js';

/** localStorage keys and prefix of this page: the queue lives under `agent-hub.outbox`. */
export const STORAGE_PREFIX = 'agent-hub';
export const OUTBOX_KEY = storageNames(STORAGE_PREFIX).key;
const colorsKey = (room) => `${STORAGE_PREFIX}-colors-${room}`;
const tokenKey = (room) => `${STORAGE_PREFIX}-token-${room}`;

/**
 * One colour per member of a room. A name gets a palette slot the first time it is seen (pickSlot: a slot nobody here wears, as
 * far as possible from the worn ones) and keeps it, in `storage`, so a colour never changes by itself when members come and go.
 */
export function createRoomColors(storage, room) {
  let slots = {};
  try { slots = JSON.parse(storage?.getItem(colorsKey(room)) || '{}') || {}; } catch { slots = {}; }
  const key = (name) => String(name).toLowerCase();
  return {
    /** Gives a slot to every name that has none yet; true when something was added. */
    assign(names) {
      let added = false;
      for (const name of names) {
        if (key(name) in slots) continue;
        slots[key(name)] = pickSlot(name, Object.values(slots).filter((s) => Number.isInteger(s)), []);
        added = true;
      }
      if (added) { try { storage?.setItem(colorsKey(room), JSON.stringify(slots)); } catch { /* private mode: kept in memory */ } }
      return added;
    },
    color(name) { const s = slots[key(name)]; return Number.isInteger(s) ? PALETTE[s]?.hex ?? null : null; }
  };
}

/** A failed answer as the queue wants it: an Error carrying the HTTP status (no status = the network, kept and retried). */
async function failure(res) {
  let error = '';
  try { error = (await res.json()).error || ''; } catch { /* not JSON */ }
  return Object.assign(new Error(error || `HTTP ${res.status}`), { status: res.status, error });
}

/**
 * createRoomChat({ room, storage, getMyName, onSent, onChange, fetchImpl })
 *   room: the room token (the queue's `thread`) · getMyName(): the reader's name in this room
 *   onSent(message): the server stored a queued message (the page shows it at once, the live feed would too) ·
 *   onChange(items, outage): the queue's items for this room changed (the page redraws its "not sent yet" list); `outage` is null, or
 *   { kind: 'restart' | 'unreachable' } while the server does not answer (nothing leaves, nothing is lost)
 *   probe(): optional, -> { up: true } | { up: false, status }: asks the server's health after a failed send (the queue then waits out a restart)
 */
export function createRoomChat({ room, storage = globalThis.localStorage, getMyName = () => null, onSent = () => {}, onChange = () => {}, fetchImpl = (...a) => globalThis.fetch(...a), probe = null, setTimer, clearTimer } = {}) {
  const colors = createRoomColors(storage, room);
  let members = [];
  let names = [];
  let menu = null;

  let outage = null; // { kind: 'restart' | 'unreachable' } while the server does not answer: nothing leaves, nothing is lost
  const queue = createSendQueue({
    storage, prefix: STORAGE_PREFIX,
    // asked after a failed send, when the page gives one: is the server down (a restart), or is it this message it refuses?
    ...(probe ? { probe } : {}), ...(setTimer ? { setTimer, clearTimer } : {}),
    // the item's own room decides the address and the member token: a message queued in another room by another tab leaves too
    send: async (item, { signal }) => {
      const token = storage?.getItem(tokenKey(item.thread));
      if (!token) throw Object.assign(new Error('not signed in'), { status: 401 });
      const res = await fetchImpl(`/api/rooms/${encodeURIComponent(item.thread)}/messages`, {
        method: 'POST', signal,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...item.payload, client_id: item.client_id })
      });
      if (!res.ok) throw await failure(res);
      return res.json();
    },
    onChange: (e) => {
      if (e.type === 'sent' && e.item.thread === room && e.result) onSent(e.result);
      if (e.type === 'outage') outage = e.outage;
      onChange(mine(), outage);
    }
  });
  const mine = () => queue.list((it) => it.thread === room && it.kind === 'message');

  return {
    queue,
    /** The members of the room, as GET /members gives them. True when the set of names changed (the page redraws its messages). */
    setMembers(list) {
      members = (list || []).map((m) => ({ name: m.name, role: m.role, you: !!m.is_you }));
      colors.assign(mentionNames(members));
      const next = mentionNames(members);
      const changed = next.join('\n') !== names.join('\n');
      names = next;
      return changed;
    },
    /** The colour of a member's avatar and mentions (null for a name that has none). */
    color: (name) => colors.color(name),
    /** True when `text` names the reader (the hub's own test: the same that wakes an agent). */
    mentionsMe: (text) => mentions(text, getMyName()),
    /** Puts the mentions of a rendered message forward; true when it names the reader. */
    decorate: (el) => markMentions(el, { names, color: (name) => colors.color(name) }, getMyName()),
    /** The "@" completion list on a message field. */
    attachInput({ field, host, changed }) {
      host.style.position ||= 'relative';
      menu = attachMentionMenu({
        field, host, changed, labels: LABELS_EN,
        members: () => ({ members: members.map((m) => ({ ...m, color: colors.color(m.name) })), me: getMyName() })
      });
      return menu;
    },
    /** True while the "@" list is open: Enter then belongs to the list, not to Send. */
    menuOpen: () => !!menu?.isOpen(),
    closeMenu: () => menu?.close(),
    /** Keeps a text message on the device and sends it, once, as soon as the network allows. */
    send({ content, reply_to }) {
      return queue.add({ kind: 'message', thread: room, payload: { content, ...(reply_to ? { reply_to } : {}) } });
    },
    retry: (id) => queue.retry(id),
    remove: (id) => queue.remove(id),
    items: mine,
    /** Start-up and the events that mean "try now": network back, tab back, another tab changed the queue. */
    start(win = globalThis.window) {
      queue.load();
      onChange(mine());
      queue.flush();
      win?.addEventListener('online', () => queue.wake());
      win?.document?.addEventListener('visibilitychange', () => { if (!win.document.hidden) queue.wake(); });
      win?.addEventListener('storage', (e) => { if (e.key === OUTBOX_KEY) { queue.load(); queue.flush(); } });
    }
  };
}

/** The words under a queued message. */
export function outboxStatus(item, online = true, outage = null) {
  if (outage) return outage.kind === 'restart' ? 'The hub is restarting, it will be sent as soon as it is back' : 'Waiting for the network, it will be sent by itself';
  if (item.sending) return 'Sending…';
  if (item.state === 'failed' || isStuck(item)) return `Not sent: ${errorText(item, REASONS_EN)}`;
  return online && !item.tries ? 'Sending…' : 'Waiting for the network, it will be sent by itself';
}

/** Draws the queued messages of the room into `box` (text only, no HTML): the message, its state, Retry and Delete.
 *  `t` (optional) translates the two buttons: t('retry') and t('delete'); the page's own words are used when it has them. */
export function renderOutbox(box, items, { retry, remove, online = true, t = null, outage = null } = {}) {
  box.replaceChildren();
  box.hidden = !items.length;
  const word = (key, fallback) => { const w = t?.(key); return w && w !== key ? w : fallback; };
  for (const it of items) {
    const row = box.ownerDocument.createElement('div');
    row.className = 'msg message own pending';
    row.dataset.clientId = it.client_id;
    const body = box.ownerDocument.createElement('div');
    body.className = 'message-body bubble';
    body.textContent = it.payload?.content || '';
    const status = box.ownerDocument.createElement('div');
    status.className = 'pending-status' + (it.state === 'failed' || isStuck(it) ? ' failed' : '');
    status.textContent = outboxStatus(it, online, outage);
    row.append(body, status);
    if (!it.sending) {
      for (const [label, fn] of [[word('retry', 'Retry'), retry], [word('delete', 'Delete'), remove]]) {
        const b = box.ownerDocument.createElement('button');
        b.type = 'button';
        b.className = 'btn';
        b.textContent = label;
        b.addEventListener('click', () => fn?.(it.client_id));
        status.append(' ', b);
      }
    }
    box.append(row);
  }
}
