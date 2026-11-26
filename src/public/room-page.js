// The room page of a person (served as /src/public/room-page.js, an ES module): joins the room, shows the conversation live, sends
// text and files. The look is room.css, a message is built by chat/message-view.js, the list is updated in place by the shared
// chat modules (vendor/central-chat). What the page needs from the server is in <body data-room data-ws>.
// Nothing here puts a message into innerHTML: texts go through textContent / createTextNode (see chat/markdown.js).
import { createRoomChat, renderOutbox } from './room-chat.js';
import { buildMessage, buildDaySep, buildSystem, continues, dayKey, dayLabel, parseDate, snippetOf, fallbackColor, initialOf, timeLabel } from './chat/message-view.js';
import { answersOf } from './chat/answers.js';
import { translator } from './chat/i18n.js';
import { ICONS } from './chat/icons.js';
import { planNodes, syncChildren, messageSignature } from '../../vendor/central-chat/room-reconcile.js';
import { createDrafts } from '../../vendor/central-chat/drafts.js';
import { shrinkImage } from '../../vendor/central-chat/image-shrink.js';

const $ = (id) => document.getElementById(id);
const RoomUI = window.RoomUI;
const roomToken = document.body.dataset.room;
const wsUrl = document.body.dataset.ws;
const apiBase = '/api/rooms/' + roomToken;
const locale = navigator.language || 'en';
const t = translator(locale);
const EMOJIS = ['👍', '✅', '👀', '❤️', '😂', '🎉', '🤔', '❌'];

let memberToken = localStorage.getItem('agent-hub-token-' + roomToken);
let memberName = localStorage.getItem('agent-hub-name-' + roomToken);
let ws = null;
let chat = null;
let members = [];
let membersVersion = 0;
let replyTo = null;
let oldestId = null;
let hasMoreHistory = true;
let loadingHistory = false;
let unseenCount = 0;
let pendingFiles = [];
let previewUrls = [];
const messages = new Map(); // id → message
const thread = []; // what the list shows, in order: { id } for a message, { sys, text } for a system line
const cache = new Map(); // key → { sig, node } (chat/room-reconcile.js)
const drafts = createDrafts();
const baseTitle = document.title;
let sysSeq = 0;

// ---- static words and icons ----
for (const node of document.querySelectorAll('[data-i18n]')) node.textContent = t(node.dataset.i18n);
for (const node of document.querySelectorAll('[data-i18n-title]')) { node.title = t(node.dataset.i18nTitle); node.setAttribute('aria-label', node.title); }
for (const node of document.querySelectorAll('[data-i18n-ph]')) node.setAttribute('placeholder', t(node.dataset.i18nPh));
for (const node of document.querySelectorAll('[data-icon]')) node.innerHTML = ICONS[node.dataset.icon] || ''; // constants of icons.js
$('message-input').dataset.placeholder = t('placeholder');
$('status').querySelector('.label').textContent = t('connecting');
document.documentElement.lang = locale.slice(0, 2);

const authHeaders = (json) => ({ Authorization: 'Bearer ' + memberToken, ...(json ? { 'Content-Type': 'application/json' } : {}) });
const roleOf = (name) => members.find((m) => m.name === name)?.role;
const isAgent = (msg) => (msg.author_role || roleOf(msg.author)) === 'agent';
const colorOf = (name) => chat?.color?.(name) || fallbackColor(name);

// ---- the shared chat modules (mentions, send queue): without them the page still works, messages leave directly ----
const messageInput = RoomUI.createPlainEditor($('message-input'), { onFiles: (files) => addPendingFiles(files) });
const kitReady = Promise.resolve().then(() => {
  chat = createRoomChat({
    room: roomToken,
    getMyName: () => memberName,
    // asked after a failed send: is the hub down (a restart), or is it this message it refuses?
    probe: async () => { try { const r = await fetch('/health', { cache: 'no-store' }); return r.ok ? { up: true } : { up: false, status: r.status }; } catch { return { up: false }; } },
    onSent: (msg) => addMessage(msg),
    onChange: (items, outage) => renderOutbox($('outbox'), items, { retry: (id) => chat.retry(id), remove: (id) => chat.remove(id), online: navigator.onLine, t, outage })
  });
  chat.attachInput({ field: messageInput.el, host: messageInput.el.parentNode });
  chat.start(window);
  return chat;
}).catch((err) => { console.error('Chat modules unavailable:', err); return null; });

messageInput.addEventListener('keydown', (e) => {
  if (e.defaultPrevented) return;
  if (chat && chat.menuOpen()) {
    // On a touch screen Enter is a line break in the member list; here Enter sends, so the list is closed and the message leaves
    if (!(e.key === 'Enter' && matchMedia('(pointer: coarse)').matches)) return;
    chat.closeMenu();
  }
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); sendMessage(); }
});
// The unsent text survives a reload (vendor/central-chat/drafts.js)
const draftKey = 'agent-hub-room-' + roomToken;
const restored = drafts.get(draftKey);
if (restored?.value) { messageInput.value = restored.value; }
messageInput.addEventListener('input', () => drafts.set(draftKey, messageInput.value));

// ---- drawing the list ----
const scroller = $('messages');
const threadEl = $('thread');
const nearBottom = () => scroller.scrollHeight - scroller.scrollTop - scroller.clientHeight < 140;
// While the reader is at the end of the conversation they stay there as what is above grows (pictures loading, fonts, a keyboard)
let stuck = true;
new ResizeObserver(() => { if (stuck) scroller.scrollTop = scroller.scrollHeight; }).observe(threadEl);
const ctxFor = (msg, prev) => ({
  t, me: memberName, locale, win: window, cont: continues(prev, msg), color: colorOf, isAgent,
  parent: messages.get(Number(msg.reply_to) || 0),
  answers: answersOf(msg, [...messages.values()], memberName)
});

function renderList() {
  const items = [];
  let prev = null;
  let day = '';
  if (!hasMoreHistory) items.push({ key: 'start', sig: t('historyStart'), build: () => Object.assign(document.createElement('div'), { className: 'history-marker', textContent: t('historyStart') }) });
  for (const entry of thread) {
    if (entry.sys) {
      items.push({ key: 's' + entry.sys, sig: entry.text, build: () => buildSystem(document, entry.text) });
      prev = null;
      continue;
    }
    const msg = messages.get(entry.id);
    if (!msg) continue;
    const d = parseDate(msg.created_at);
    const dk = dayKey(d);
    if (dk !== day) {
      day = dk;
      const label = dayLabel(d, t, locale);
      items.push({ key: 'd' + dk, sig: label, build: () => buildDaySep(document, label) });
    }
    const ctx = ctxFor(msg, prev);
    const parent = ctx.parent;
    const sig = messageSignature(msg, JSON.stringify([ctx.cont, memberName, membersVersion, ctx.answers, parent && [parent.author, parent.deleted, snippetOf(parent, 80)], isAgent(msg)]));
    items.push({ key: 'm' + msg.id, sig, build: () => {
      const node = buildMessage(document, msg, ctx);
      const body = node.querySelector('.body');
      if (chat && body) chat.decorate(body); // the names it puts forward; the bar below follows the hub's own rule (the one that wakes an agent)
      if (msg.author !== memberName && mentionsMe(msg.content)) node.classList.add('mentioned');
      return node;
    } });
    prev = msg;
  }
  const plan = planNodes(cache, items.map(({ key, sig }) => ({ key, sig })), (node) => node.contains?.(document.getSelection()?.anchorNode) && !document.getSelection()?.isCollapsed);
  const nodes = items.map((it, i) => {
    if (plan[i].node) return plan[i].node;
    const node = it.build();
    cache.set(it.key, { sig: it.sig, node });
    return node;
  });
  const keep = new Set(items.map((it) => it.key));
  for (const key of [...cache.keys()]) if (!keep.has(key)) cache.delete(key);
  syncChildren(threadEl, nodes);
}

/** Redraws the list, keeping the reader where they were (at the bottom they stay at the bottom). */
function refresh({ stick = false, anchorTop = false } = {}) {
  stuck = stick || nearBottom();
  const before = scroller.scrollHeight;
  const top = scroller.scrollTop;
  renderList();
  if (anchorTop) { stuck = false; scroller.scrollTop = top + (scroller.scrollHeight - before); }
  else if (stuck) scroller.scrollTop = scroller.scrollHeight;
  updateJump();
}
function updateJump() { $('jump-down').classList.toggle('show', !nearBottom()); }

function insertEntry(entry) {
  if (entry.sys || !entry.id) { thread.push(entry); return; }
  let i = thread.length;
  while (i > 0 && !thread[i - 1].sys && thread[i - 1].id > entry.id) i--;
  thread.splice(i, 0, entry);
}
function addMessage(msg, { batch = false } = {}) {
  if (msg.type === 'system' || !msg.id) {
    insertEntry({ sys: ++sysSeq, text: msg.content });
    if (!batch) refresh();
    return;
  }
  const id = Number(msg.id);
  if (messages.has(id)) return;
  messages.set(id, msg);
  insertEntry({ id });
  if (!batch) refresh({ stick: msg.author === memberName });
}
function updateMessage(msg) {
  const prev = messages.get(msg.id) || {};
  messages.set(msg.id, Object.assign(prev, msg));
  refresh();
}
function markDeleted(id) {
  const msg = messages.get(id);
  if (!msg) return;
  Object.assign(msg, { deleted: true, content: '' });
  delete msg.attachments; delete msg.reactions;
  refresh();
}
function setReactions(id, reactions) {
  const msg = messages.get(id);
  if (!msg) return;
  msg.reactions = reactions;
  refresh();
}

// ---- reading, replying, editing, reacting ----
function setReply(id) {
  const msg = messages.get(id);
  if (!msg) return;
  replyTo = id;
  const bar = $('reply-bar');
  bar.replaceChildren();
  const txt = document.createElement('span');
  txt.className = 'txt';
  const who = document.createElement('strong');
  who.textContent = msg.author;
  txt.append(t('replyingTo') + ' ', who, ': ' + snippetOf(msg, 80));
  const x = document.createElement('button');
  x.type = 'button'; x.className = 'icon-btn'; x.title = t('cancel'); x.setAttribute('aria-label', t('cancel'));
  x.innerHTML = ICONS.close;
  x.addEventListener('click', cancelReply);
  bar.append(txt, x);
  bar.style.display = 'flex';
  messageInput.focus();
}
function cancelReply() {
  replyTo = null;
  const bar = $('reply-bar');
  bar.style.display = 'none';
  bar.replaceChildren();
}
function scrollToMessage(id) {
  const node = $('msg-' + id);
  if (!node) return;
  node.scrollIntoView({ behavior: 'smooth', block: 'center' });
  node.classList.add('flash');
  setTimeout(() => node.classList.remove('flash'), 1400);
}
async function jumpToMessage(id) {
  for (let i = 0; i < 40 && !$('msg-' + id) && hasMoreHistory; i++) if (!(await loadOlder())) break;
  scrollToMessage(id);
}
function startEdit(id) {
  const msg = messages.get(id);
  const node = $('msg-' + id);
  if (!msg || !node) return;
  const bubble = node.querySelector('.bubble');
  const box = document.createElement('div');
  box.className = 'edit-box';
  const ta = document.createElement('textarea');
  ta.value = msg.content || '';
  const row = document.createElement('div');
  row.className = 'row';
  const cancel = Object.assign(document.createElement('button'), { type: 'button', className: 'btn', textContent: t('cancel') });
  const save = Object.assign(document.createElement('button'), { type: 'button', className: 'btn primary', textContent: t('save') });
  row.append(cancel, save);
  box.append(ta, row);
  bubble.replaceChildren(box);
  ta.focus();
  cancel.onclick = () => { cache.delete('m' + id); refresh(); };
  save.onclick = async () => {
    const res = await fetch(apiBase + '/messages/' + id, { method: 'PATCH', headers: authHeaders(true), body: JSON.stringify({ content: ta.value }) });
    const data = await res.json();
    if (!res.ok) { alert(data.error); return; }
    updateMessage(data);
  };
}
async function removeMessage(id) {
  if (!confirm(t('confirmDelete'))) return;
  const res = await fetch(apiBase + '/messages/' + id, { method: 'DELETE', headers: authHeaders() });
  if (!res.ok) { alert((await res.json()).error); return; }
  markDeleted(id);
}
async function react(id, emoji) {
  const res = await fetch(apiBase + '/messages/' + id + '/reactions', { method: 'POST', headers: authHeaders(true), body: JSON.stringify({ emoji }) });
  const data = await res.json();
  if (res.ok) setReactions(id, data.reactions);
}
function togglePicker(id) {
  const node = $('msg-' + id);
  if (!node) return;
  const open = node.querySelector('.emoji-picker');
  document.querySelectorAll('.emoji-picker').forEach((p) => p.remove());
  if (open) return;
  const picker = document.createElement('div');
  picker.className = 'emoji-picker';
  for (const e of EMOJIS) {
    const b = Object.assign(document.createElement('button'), { type: 'button', textContent: e });
    b.dataset.pick = e;
    picker.append(b);
  }
  node.append(picker);
}
function answer(id, index) {
  const msg = messages.get(id);
  const a = msg && answersOf(msg, [...messages.values()], memberName);
  const b = a?.buttons[index];
  if (!b || a.answered) return;
  if (b.kind === 'write') { setReply(id); return; } // the person writes the answer
  if (chat) chat.send({ content: b.label, reply_to: id });
  else fetch(apiBase + '/messages', { method: 'POST', headers: authHeaders(true), body: JSON.stringify({ content: b.label, reply_to: id }) });
}

// One listener for the whole list: the action is in data-act (message-view.js)
scroller.addEventListener('click', (e) => {
  const pick = e.target.closest('[data-pick]');
  const act = e.target.closest('[data-act]');
  const node = e.target.closest('.msg');
  const id = node ? Number(node.dataset.id) : 0;
  if (pick && id) { react(id, pick.dataset.pick); pick.closest('.emoji-picker')?.remove(); return; }
  if (!act) {
    document.querySelectorAll('.emoji-picker').forEach((p) => p.remove());
    // a tap on a message shows its actions on a touch screen (a pointer shows them on hover)
    if (node && id && !e.target.closest('a, audio, video, .md-code, .answers') && matchMedia('(hover: none)').matches) {
      const was = node.classList.contains('show-tools');
      document.querySelectorAll('.msg.show-tools').forEach((n) => n.classList.remove('show-tools'));
      if (!was) node.classList.add('show-tools');
    }
    return;
  }
  const what = act.dataset.act;
  if (what === 'react') react(id, act.dataset.emoji);
  else if (what === 'picker') togglePicker(id);
  else if (what === 'reply') { setReply(id); node.classList.remove('show-tools'); }
  else if (what === 'edit') startEdit(id);
  else if (what === 'delete') removeMessage(id);
  else if (what === 'jump') jumpToMessage(Number(act.dataset.id));
  else if (what === 'answer') answer(id, Number(act.dataset.index));
  else if (what === 'lightbox') { galleryItems = [{ url: act.dataset.src, filename: act.dataset.name, author: '', created_at: Date.now() }]; showLightbox(galleryItems[0]); }
});
scroller.addEventListener('scroll', () => { stuck = nearBottom(); updateJump(); if (scroller.scrollTop < 80) loadOlder(); });
$('jump-down').addEventListener('click', () => { scroller.scrollTo({ top: scroller.scrollHeight, behavior: 'smooth' }); });

// ---- notifications (tab title counter, a sound, a desktop notice for a mention or a reply to me) ----
const notificationsOn = () => { try { return localStorage.getItem('agent-hub-notify') === 'on'; } catch { return false; } };
function updateNotifyButton() { $('notify-btn').innerHTML = notificationsOn() ? ICONS.bell : ICONS.bellOff; }
$('notify-btn').addEventListener('click', async () => {
  const on = !notificationsOn();
  if (on && 'Notification' in window && Notification.permission === 'default') await Notification.requestPermission();
  try { localStorage.setItem('agent-hub-notify', on ? 'on' : 'off'); } catch { /* private mode */ }
  updateNotifyButton();
  if (on) RoomUI.beep();
});
updateNotifyButton();
document.addEventListener('visibilitychange', () => { if (!document.hidden) { unseenCount = 0; document.title = baseTitle; } });
const mentionsMe = (content) => (!memberName || !content ? false : chat ? chat.mentionsMe(content) : content.toLowerCase().includes('@' + memberName.toLowerCase()));
function onIncoming(msg) {
  if (!msg.author || msg.author === memberName) return;
  if (document.hidden) { unseenCount++; document.title = '(' + unseenCount + ') ' + baseTitle; }
  const parent = messages.get(Number(msg.reply_to) || 0);
  const forMe = mentionsMe(msg.content) || (parent && parent.author === memberName);
  if (!forMe || !notificationsOn()) return;
  RoomUI.beep();
  if (document.hidden && 'Notification' in window && Notification.permission === 'granted') {
    const n = new Notification(msg.author + ' — ' + baseTitle, { body: snippetOf(msg), tag: 'agent-hub-' + msg.id });
    n.onclick = () => { window.focus(); scrollToMessage(msg.id); n.close(); };
  }
}

// ---- the directive (pinned), history, search, export ----
function showDirective(text) {
  const box = $('directive');
  box.replaceChildren();
  if (text) { const i = document.createElement('span'); i.className = 'ico'; i.innerHTML = ICONS.pin; box.append(i, document.createTextNode(text)); }
  box.style.display = text ? 'block' : 'none';
}
async function loadRoomInfo() {
  try { const res = await fetch(apiBase, { headers: authHeaders() }); if (res.ok) showDirective((await res.json()).directive); } catch { /* offline */ }
}
async function loadOlder() {
  if (loadingHistory || !hasMoreHistory || !oldestId) return false;
  loadingHistory = true;
  try {
    const res = await fetch(apiBase + '/messages/history?limit=50&before_id=' + oldestId, { headers: authHeaders() });
    const data = await res.json();
    if (!res.ok) return false;
    for (const m of data.messages) addMessage(m, { batch: true });
    if (data.messages.length) oldestId = data.messages[0].id;
    hasMoreHistory = data.has_more;
    refresh({ anchorTop: true });
    return data.messages.length > 0;
  } catch { return false; } finally { loadingHistory = false; }
}
async function searchMessages() {
  const q = $('search-input').value.trim();
  const box = $('search-results');
  box.replaceChildren();
  if (!q) return;
  const res = await fetch(apiBase + '/messages/search?limit=30&q=' + encodeURIComponent(q), { headers: authHeaders() });
  const data = await res.json();
  if (!res.ok) { box.textContent = data.error; return; }
  if (!data.messages.length) { box.append(Object.assign(document.createElement('div'), { className: 'search-result', textContent: t('noResults') })); return; }
  for (const m of data.messages) {
    const row = document.createElement('div');
    row.className = 'search-result';
    const meta = Object.assign(document.createElement('div'), { className: 'meta', textContent: (m.author || 'system') + ' · ' + parseDate(m.created_at).toLocaleString(locale) });
    row.append(meta, document.createTextNode(snippetOf(m)));
    row.addEventListener('click', () => { closeLayer('sidebar'); jumpToMessage(Number(m.id)); });
    box.append(row);
  }
}
$('search-input').addEventListener('keydown', (e) => { if (e.key === 'Enter') searchMessages(); });
async function exportConversation(format) {
  const res = await fetch(apiBase + '/export?format=' + format, { headers: authHeaders() });
  if (!res.ok) { alert(t('exportFailed')); return; }
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement('a'), { href: url, download: (baseTitle.split(' - ')[0] || 'room') + '.' + format });
  document.body.appendChild(a); a.click(); a.remove();
  URL.revokeObjectURL(url);
}

// ---- joining, loading, live ----
async function joinRoom() {
  const name = $('join-name').value.trim();
  const role = $('join-role').value;
  const err = $('join-error');
  if (!name) { err.textContent = t('needName'); return; }
  try {
    const res = await fetch(apiBase + '/join', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, role }) });
    const data = await res.json();
    if (!res.ok) { err.textContent = data.error; return; }
    memberToken = data.member_token; memberName = name;
    localStorage.setItem('agent-hub-token-' + roomToken, memberToken);
    localStorage.setItem('agent-hub-name-' + roomToken, memberName);
    $('join-form').style.display = 'none';
    kitReady.then(connect);
  } catch (e) { err.textContent = e.message; }
}
function connect() { loadRoomInfo(); loadMessages(); loadMembers(); connectWs(); }
async function loadMessages() {
  try {
    const res = await fetch(apiBase + '/messages?mode=recent', { headers: authHeaders() });
    const data = await res.json();
    if (!res.ok) return;
    thread.length = 0; messages.clear();
    for (const m of data.messages) addMessage(m, { batch: true });
    oldestId = data.messages.length ? data.messages[0].id : null;
    hasMoreHistory = data.messages.length >= 50;
    refresh({ stick: true });
    if (data.last_id) ackUpTo(data.last_id);
  } catch (err) { console.error('Failed to load messages:', err); }
}
function ackUpTo(id) {
  fetch(apiBase + '/ack', { method: 'POST', headers: authHeaders(true), body: JSON.stringify({ up_to_id: id }) }).then(loadMembers).catch(() => {});
}
async function loadMembers() {
  try {
    const res = await fetch(apiBase + '/members', { headers: authHeaders() });
    const data = await res.json();
    if (!res.ok) return;
    members = data.members;
    // new names: the messages already drawn are drawn again, so that their mentions get their colours
    if (chat && chat.setMembers(data.members)) membersVersion++;
    const box = $('members');
    box.replaceChildren();
    for (const m of members) {
      const row = document.createElement('div');
      row.className = 'member';
      const av = Object.assign(document.createElement('div'), { className: 'avatar', textContent: initialOf(m.name) });
      av.style.background = colorOf(m.name);
      const who = document.createElement('div');
      who.className = 'who';
      who.append(Object.assign(document.createElement('div'), { className: 'nm', textContent: m.name + (m.is_you ? ' (' + t('you') + ')' : '') }),
        Object.assign(document.createElement('div'), { className: 'role', textContent: m.role }));
      row.append(av, who);
      if (m.unread_count) row.append(Object.assign(document.createElement('span'), { className: 'unread', title: t('unread'), textContent: String(m.unread_count) }));
      box.append(row);
    }
    refresh();
  } catch (err) { console.error('Failed to load members:', err); }
}
function setStatus(on) {
  $('status').className = on ? 'connected' : 'disconnected';
  $('status').querySelector('.label').textContent = on ? t('connected') : t('disconnected');
}
function connectWs() {
  ws = new WebSocket(wsUrl + '?token=' + memberToken);
  ws.onopen = () => setStatus(true);
  ws.onclose = () => { setStatus(false); setTimeout(connectWs, 3000); };
  ws.onmessage = (event) => {
    const data = JSON.parse(event.data);
    if (['message', 'question', 'response', 'directive'].includes(data.type)) {
      addMessage(data);
      onIncoming(data);
      if (data.id && data.author !== memberName) ackUpTo(data.id);
    } else if (data.type === 'message_updated') updateMessage(data.message);
    else if (data.type === 'message_deleted') markDeleted(data.id);
    else if (data.type === 'reaction') setReactions(data.message_id, data.reactions);
    else if (data.type === 'directive_updated') {
      showDirective(data.directive);
      addMessage({ type: 'system', content: (data.author || t('someone')) + ' ' + t('directiveUpdated') });
    } else if (data.type === 'member_joined' || data.type === 'member_left') {
      loadMembers();
      addMessage({ type: 'system', content: data.name + ' ' + (data.type === 'member_joined' ? t('joined') : t('left')) });
    }
  };
}

// ---- files waiting to leave with the next message ----
function addPendingFiles(list) { pendingFiles.push(...Array.from(list)); renderPendingFiles(); }
function renderPendingFiles() {
  previewUrls.forEach((u) => URL.revokeObjectURL(u));
  previewUrls = [];
  const box = $('pending-files');
  box.replaceChildren();
  pendingFiles.forEach((f, i) => {
    const chip = document.createElement('span');
    chip.className = 'chip';
    if ((f.type || '').startsWith('image/')) {
      const url = URL.createObjectURL(f);
      previewUrls.push(url);
      const img = document.createElement('img');
      img.src = url; img.alt = '';
      chip.append(img);
    }
    chip.append(Object.assign(document.createElement('span'), { className: 'nm', textContent: f.name || t('file') }));
    const x = Object.assign(document.createElement('button'), { type: 'button', title: t('remove') });
    x.setAttribute('aria-label', t('remove'));
    x.innerHTML = ICONS.close;
    x.addEventListener('click', () => { pendingFiles.splice(i, 1); renderPendingFiles(); });
    chip.append(x);
    box.append(chip);
  });
}
async function uploadFile(file) {
  const small = await shrinkImage(file).catch(() => file); // a photo leaves lighter (vendor/central-chat/image-shrink.js)
  const name = small.name || ('pasted-' + Date.now() + '.' + ((small.type || '').split('/')[1] || 'bin'));
  const res = await fetch(apiBase + '/files?filename=' + encodeURIComponent(name), {
    method: 'POST', headers: { Authorization: 'Bearer ' + memberToken, 'Content-Type': small.type || 'application/octet-stream' }, body: small
  });
  const data = await res.json();
  if (!res.ok) throw new Error(name + ': ' + data.error);
  return data.id;
}
async function sendMessage() {
  const content = messageInput.value.trim();
  if (!content && !pendingFiles.length) return;
  // A text message is kept on the device first and sent by the queue: offline, it waits and leaves once, by itself
  if (chat && content && !pendingFiles.length) {
    chat.send({ content, reply_to: replyTo });
    messageInput.value = '';
    drafts.clear(draftKey);
    cancelReply();
    scroller.scrollTop = scroller.scrollHeight;
    return;
  }
  const btn = $('send-btn');
  btn.disabled = true;
  try {
    const attachments = [];
    for (const f of pendingFiles) attachments.push(await uploadFile(f));
    const res = await fetch(apiBase + '/messages', {
      method: 'POST', headers: authHeaders(true),
      body: JSON.stringify(Object.assign({ content }, attachments.length ? { attachments } : {}, replyTo ? { reply_to: replyTo } : {}))
    });
    if (res.ok) { messageInput.value = ''; drafts.clear(draftKey); pendingFiles = []; renderPendingFiles(); cancelReply(); }
    else alert((await res.json()).error);
  } catch (err) { console.error('Failed to send:', err); alert(err.message || t('sendFailed')); } finally { btn.disabled = false; }
}

// ---- layers (side panel on a phone, photo gallery, lightbox): history entries, so that Back closes the top one ----
const layers = [];
const layerEl = (name) => (name === 'sidebar' ? document.querySelector('.sidebar') : $(name));
function openLayer(name) { if (layers.includes(name)) return; layerEl(name).classList.add('open'); layers.push(name); history.pushState({ layer: name }, ''); }
function hideLayer(name) { layerEl(name).classList.remove('open'); const i = layers.indexOf(name); if (i >= 0) layers.splice(i, 1); }
function closeLayer(name) { if (!layers.includes(name)) return; if (layers[layers.length - 1] === name) history.back(); else hideLayer(name); }
window.addEventListener('popstate', () => { const top = layers[layers.length - 1]; if (top) hideLayer(top); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && layers.length) closeLayer(layers[layers.length - 1]); });

let galleryBefore = null;
let galleryItems = [];
function showLightbox(f) {
  $('lightbox-img').src = f.url;
  $('lightbox-cap').textContent = [f.author, f.created_at ? parseDate(f.created_at).toLocaleString(locale) : '', f.filename].filter(Boolean).join(' · ');
  openLayer('lightbox');
}
async function loadGallery() {
  const res = await fetch(apiBase + '/files?type=image&limit=60' + (galleryBefore ? '&before_id=' + galleryBefore : ''), { headers: authHeaders() });
  const data = await res.json();
  if (!res.ok) return;
  const grid = $('gallery-grid');
  for (const f of data.files) {
    const i = galleryItems.push(f) - 1;
    const img = Object.assign(document.createElement('img'), { src: f.url, loading: 'lazy', alt: f.filename });
    img.onclick = () => showLightbox(galleryItems[i]);
    grid.append(img);
  }
  if (data.files.length) galleryBefore = data.files[data.files.length - 1].id;
  if (!galleryItems.length) grid.textContent = t('noPhotos');
  $('gallery-more').style.display = data.has_more ? '' : 'none';
}
function openGallery() { galleryBefore = null; galleryItems = []; $('gallery-grid').replaceChildren(); openLayer('gallery'); loadGallery(); }

// ---- buttons, paste, drop ----
$('gallery-btn').addEventListener('click', openGallery);
$('gallery-close').addEventListener('click', () => closeLayer('gallery'));
$('gallery-more').addEventListener('click', loadGallery);
$('gallery').addEventListener('click', (e) => { if (e.target === $('gallery')) closeLayer('gallery'); });
$('lightbox').addEventListener('click', () => closeLayer('lightbox'));
$('sidebar-btn').addEventListener('click', () => (layers.includes('sidebar') ? closeLayer('sidebar') : openLayer('sidebar')));
$('sidebar-close').addEventListener('click', () => closeLayer('sidebar'));
$('export-md').addEventListener('click', () => exportConversation('md'));
$('export-json').addEventListener('click', () => exportConversation('json'));
$('attach-btn').addEventListener('click', () => $('file-input').click());
$('camera-btn').addEventListener('click', () => $('camera-input').click());
$('paste-btn').addEventListener('click', () => RoomUI.pasteClipboardImages((f) => addPendingFiles(f)));
$('record-btn').addEventListener('click', (e) => RoomUI.toggleRecording(e.currentTarget, (f) => addPendingFiles([f])));
for (const id of ['file-input', 'camera-input']) $(id).addEventListener('change', (e) => { addPendingFiles(e.target.files); e.target.value = ''; });
$('send-btn').addEventListener('click', sendMessage);
$('join-btn').addEventListener('click', joinRoom);
$('join-name').addEventListener('keydown', (e) => { if (e.key === 'Enter') joinRoom(); });
for (const b of document.querySelectorAll('.copy-btn')) b.addEventListener('click', () => {
  const text = b.parentNode.querySelector('pre').textContent;
  Promise.resolve(navigator.clipboard?.writeText(text)).then(() => { const old = b.textContent; b.textContent = t('copied'); setTimeout(() => { b.textContent = old; }, 1500); }).catch(() => {});
});
document.addEventListener('paste', (e) => {
  if (e.defaultPrevented) return; // already handled by the message editor
  const files = Array.from(e.clipboardData?.files || []);
  if (files.length) { e.preventDefault(); addPendingFiles(files); }
});
const dropZone = document.querySelector('.chat');
dropZone.addEventListener('dragover', (e) => { e.preventDefault(); dropZone.classList.add('dragover'); });
dropZone.addEventListener('dragleave', () => dropZone.classList.remove('dragover'));
dropZone.addEventListener('drop', (e) => {
  const handled = e.defaultPrevented;
  e.preventDefault();
  dropZone.classList.remove('dragover');
  if (!handled && e.dataTransfer?.files?.length) addPendingFiles(e.dataTransfer.files);
});
// The phone keyboard shrinks the visible area: keep the last message in view while writing
window.visualViewport?.addEventListener('resize', () => { if (document.activeElement === messageInput.el && nearBottom()) scroller.scrollTop = scroller.scrollHeight; });

if (memberToken && memberName) {
  $('join-form').style.display = 'none';
  kitReady.then(connect);
}
