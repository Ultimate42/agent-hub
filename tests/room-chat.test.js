import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createRoomColors, createRoomChat, outboxStatus, renderOutbox, OUTBOX_KEY, STORAGE_PREFIX } from '../src/public/room-chat.js';
import { PALETTE } from '../vendor/central-chat/people.js';

// The glue between the room page and the shared chat modules: colours per member, the send queue wired to the hub's API,
// the "not sent yet" list. No browser: storage, network and timers are faked.
const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };
const settle = () => new Promise((r) => setTimeout(r, 0));
const noTimers = { setTimer: () => 0, clearTimer: () => {} }; // retries are triggered by wake(), never by the clock

const MEMBERS = ['Alice', 'Bob', 'Carol', 'Dave'].map((name, i) => ({ name, role: i === 0 ? 'human' : 'agent', is_you: i === 0 }));

describe('Colours of the members of a room', () => {
  test('each member gets a colour of the palette, the first ones all different', () => {
    const c = createRoomColors(mem(), 'room1');
    assert.equal(c.assign(MEMBERS.map((m) => m.name)), true);
    const hexes = MEMBERS.map((m) => c.color(m.name));
    assert.ok(hexes.every((h) => PALETTE.some((p) => p.hex === h)));
    assert.equal(new Set(hexes).size, hexes.length);
    assert.equal(c.color('Nobody'), null);
    assert.equal(c.color('BOB'), c.color('bob'), 'case ignored, like mentions');
  });
  test('a colour never changes by itself: it is kept for the next visit, and a new member does not move the others', () => {
    const storage = mem();
    const first = createRoomColors(storage, 'room1');
    first.assign(['Alice', 'Bob']);
    const before = ['Alice', 'Bob'].map((n) => first.color(n));
    const later = createRoomColors(storage, 'room1');
    assert.equal(later.assign(['Eve', 'Alice', 'Bob']), true);
    assert.deepEqual(['Alice', 'Bob'].map((n) => later.color(n)), before);
    assert.equal(later.assign(['Eve']), false);
    assert.equal(createRoomColors(storage, 'room2').color('Alice'), null, 'another room has its own colours');
  });
  test('a storage that refuses (private mode) or holds garbage does not break it', () => {
    const broken = { getItem: () => '{not json', setItem: () => { throw new Error('quota'); } };
    const c = createRoomColors(broken, 'r');
    assert.equal(c.assign(['Alice']), true);
    assert.ok(c.color('Alice'));
  });
});

describe('The send queue wired to the hub', () => {
  async function setup({ fetchImpl, storage = mem(), token = 'tok-room1' } = {}) {
    if (token) storage.setItem('agent-hub-token-room1', token);
    const events = { sent: [], changes: [] };
    const chat = createRoomChat({
      room: 'room1', storage, getMyName: () => 'Alice', fetchImpl, ...noTimers,
      onSent: (m) => events.sent.push(m), onChange: (items) => events.changes.push(items.map((i) => ({ state: i.state, tries: i.tries, sending: i.sending })))
    });
    chat.start({ addEventListener: () => {}, document: { addEventListener: () => {}, hidden: false } });
    await settle(); // the start-up pass ends before a first message is added, as it does on the page
    return { chat, storage, events };
  }
  const okResponse = (body) => ({ ok: true, status: 201, json: async () => body });
  const errResponse = (status, error) => ({ ok: false, status, json: async () => ({ error }) });
  const stored = (storage) => JSON.parse(storage.getItem(OUTBOX_KEY) || '[]');

  test('the queue lives under agent-hub.outbox', () => {
    assert.equal(STORAGE_PREFIX, 'agent-hub');
    assert.equal(OUTBOX_KEY, 'agent-hub.outbox');
  });

  test('online: the message leaves at once, with its client_id and the member token, and the queue empties', async () => {
    const calls = [];
    const { chat, storage, events } = await setup({ fetchImpl: async (url, init) => { calls.push({ url, init }); return okResponse({ id: 7, content: 'hi', author: 'Alice' }); } });
    chat.send({ content: 'hi' });
    await settle(); await settle();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, '/api/rooms/room1/messages');
    assert.equal(calls[0].init.headers.Authorization, 'Bearer tok-room1');
    const body = JSON.parse(calls[0].init.body);
    assert.equal(body.content, 'hi');
    assert.match(body.client_id, /^[0-9a-f]{24}$/);
    assert.deepEqual(events.sent.map((m) => m.id), [7]);
    assert.deepEqual(stored(storage), []);
  });

  test('network cut: the message stays on the device, then leaves once, by itself, when the network is back', async () => {
    let online = false;
    const calls = [];
    const { chat, storage, events } = await setup({
      fetchImpl: async (url, init) => { calls.push(JSON.parse(init.body)); if (!online) throw new TypeError('Failed to fetch'); return okResponse({ id: 9, content: 'later' }); }
    });
    chat.send({ content: 'later', reply_to: 3 });
    await settle(); await settle();
    assert.equal(stored(storage).length, 1, 'kept on the device');
    assert.equal(stored(storage)[0].payload.reply_to, 3);
    assert.equal(chat.items().length, 1);
    assert.equal(events.sent.length, 0);
    online = true;
    await chat.queue.wake();
    await settle();
    assert.deepEqual(events.sent.map((m) => m.id), [9]);
    assert.deepEqual(stored(storage), []);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].client_id, calls[1].client_id, 'the retry carries the same client_id, so the server answers the first message');
  });

  test('the hub restarts: the message is not lost and not failed; it waits, says so, and leaves once when the hub answers again', async () => {
    const timers = [];
    let hubUp = false;
    const calls = [];
    const seen = [];
    const storage = mem();
    storage.setItem('agent-hub-token-room1', 'tok-room1');
    const chat = createRoomChat({
      room: 'room1', storage, getMyName: () => 'Alice',
      fetchImpl: async (url, init) => { calls.push(JSON.parse(init.body)); return hubUp ? okResponse({ id: 11, content: 'hello' }) : errResponse(502, ''); },
      probe: async () => (hubUp ? { up: true } : { up: false, status: 502 }),
      setTimer: (fn) => timers.push(fn) && timers.length, clearTimer: () => {},
      onSent: () => {}, onChange: (items, outage) => seen.push({ n: items.length, outage })
    });
    chat.start({ addEventListener: () => {}, document: { addEventListener: () => {}, hidden: false } });
    await settle();
    chat.send({ content: 'hello' });
    await settle(); await settle();
    assert.equal(calls.length, 1, 'one try, then the queue waits instead of trying again');
    assert.equal(stored(storage).length, 1, 'kept on the device');
    assert.equal(stored(storage)[0].state === 'failed', false, 'a restart does not make the message "not sent"');
    assert.deepEqual(seen.at(-1).outage && seen.at(-1).outage.kind, 'restart');
    assert.equal(outboxStatus(chat.items()[0], true, seen.at(-1).outage), 'The hub is restarting, it will be sent as soon as it is back');
    hubUp = true;
    for (const run of timers.splice(0)) await run(); // the clock asks the probe, which now answers
    await settle(); await settle();
    assert.deepEqual(stored(storage), []);
    assert.equal(seen.at(-1).outage, null, 'the outage is over');
    assert.equal(calls.filter((c) => c.client_id === calls[0].client_id).length, calls.length, 'always the same client_id: the hub keeps one copy');
  });

  test('a message queued by the previous page load is sent by the next one', async () => {
    const storage = mem();
    const first = await setup({ storage, fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
    first.chat.send({ content: 'survives a reload' });
    await settle(); await settle();
    const calls = [];
    const second = await setup({ storage, fetchImpl: async (url, init) => { calls.push(JSON.parse(init.body)); return okResponse({ id: 11 }); } });
    await settle(); await settle();
    assert.deepEqual(calls.map((c) => c.content), ['survives a reload']);
    assert.deepEqual(second.events.sent.map((m) => m.id), [11]);
    assert.deepEqual(stored(storage), []);
  });

  test('a refusal by the server (4xx) keeps the message visible as failed, with the server\'s words, for Retry or Delete', async () => {
    let answer = errResponse(403, 'Write permission required');
    const { chat, storage } = await setup({ fetchImpl: async () => answer });
    const it = chat.send({ content: 'nope' });
    await settle(); await settle();
    assert.equal(chat.items()[0].state, 'failed');
    assert.equal(outboxStatus(chat.items()[0]), 'Not sent: refused by the server');
    answer = okResponse({ id: 12 });
    chat.retry(it.client_id);
    await settle(); await settle();
    assert.deepEqual(stored(storage), []);
  });

  test('the "@" list is not open before it is attached (the page asks before treating Enter as Send)', async () => {
    const { chat } = await setup({ fetchImpl: async () => okResponse({}) });
    assert.equal(chat.menuOpen(), false);
  });

  test('Delete removes a waiting message: it never leaves', async () => {
    const { chat, storage } = await setup({ fetchImpl: async () => { throw new TypeError('Failed to fetch'); } });
    const it = chat.send({ content: 'changed my mind' });
    await settle(); await settle();
    assert.equal(chat.remove(it.client_id), true);
    assert.deepEqual(stored(storage), []);
    assert.equal(chat.items().length, 0);
  });

  test('without a member token for the room the message waits (401), it is not dropped', async () => {
    const calls = [];
    const { chat, storage } = await setup({ token: null, fetchImpl: async () => { calls.push(1); return okResponse({ id: 1 }); } });
    chat.send({ content: 'not signed in yet' });
    await settle(); await settle();
    assert.equal(calls.length, 0);
    assert.equal(stored(storage).length, 1);
    assert.equal(chat.items()[0].state, 'waiting');
  });

  test('items of other rooms are not in this room\'s list', async () => {
    const storage = mem();
    storage.setItem(OUTBOX_KEY, JSON.stringify([{ client_id: 'abcdef0123456789', kind: 'message', thread: 'other', payload: { content: 'elsewhere' }, tries: 0, state: 'failed', next_at: 0 }]));
    const { chat } = await setup({ storage, fetchImpl: async () => okResponse({ id: 1 }) });
    assert.deepEqual(chat.items(), []);
  });

  test('members: mention test is the hub\'s, and the set of names tells when the page must redraw', async () => {
    const { chat } = await setup({ fetchImpl: async () => okResponse({}) });
    assert.equal(chat.setMembers(MEMBERS), true);
    assert.equal(chat.setMembers(MEMBERS), false);
    assert.equal(chat.setMembers([...MEMBERS, { name: 'Erin', role: 'agent' }]), true);
    assert.equal(chat.mentionsMe('hello @alice, ok?'), true);
    assert.equal(chat.mentionsMe('mail@alice.example.com'), true, 'same rule as the hub: a name ends where a letter would continue it');
    assert.equal(chat.mentionsMe('@Alices'), false);
    assert.equal(chat.mentionsMe('@Bob'), false);
  });
});

describe('The list of messages not sent yet', () => {
  // the smallest document that renderOutbox needs
  function fakeDoc() {
    const el = (tag) => ({ tag, children: [], dataset: {}, className: '', textContent: '', listeners: {},
      append(...c) { this.children.push(...c); }, replaceChildren() { this.children = []; }, addEventListener(t, f) { this.listeners[t] = f; }, ownerDocument: null });
    const doc = { createElement: (t) => { const e = el(t); e.ownerDocument = doc; return e; } };
    const box = doc.createElement('div');
    return { box, doc };
  }
  const item = (over) => ({ client_id: 'abcdef0123456789', payload: { content: 'text <b>not html</b>' }, state: 'waiting', tries: 0, ...over });

  test('the words under a message follow its state', () => {
    assert.equal(outboxStatus(item({ sending: true })), 'Sending…');
    assert.equal(outboxStatus(item({})), 'Sending…');
    assert.match(outboxStatus(item({ tries: 1 })), /^Waiting for the network/);
    assert.match(outboxStatus(item({}), false), /^Waiting for the network/);
    assert.equal(outboxStatus(item({ state: 'failed', status: 403 })), 'Not sent: refused by the server');
    assert.equal(outboxStatus(item({ tries: 3, error: 'Pas de réponse du serveur' })), 'Not sent: the server is not answering');
  });

  test('each message is drawn as text, with Retry and Delete unless it is leaving; an empty list hides the box', () => {
    const { box } = fakeDoc();
    const calls = [];
    renderOutbox(box, [item({ tries: 1 }), item({ client_id: 'zzzzzzzzzzzz', sending: true })], { retry: (id) => calls.push(['retry', id]), remove: (id) => calls.push(['remove', id]) });
    assert.equal(box.hidden, false);
    assert.equal(box.children.length, 2);
    const [row] = box.children;
    assert.equal(row.children[0].textContent, 'text <b>not html</b>', 'text, never HTML');
    const buttons = row.children[1].children.filter((c) => c.tag === 'button');
    assert.deepEqual(buttons.map((b) => b.textContent), ['Retry', 'Delete']);
    buttons[0].listeners.click(); buttons[1].listeners.click();
    assert.deepEqual(calls, [['retry', 'abcdef0123456789'], ['remove', 'abcdef0123456789']]);
    assert.equal(box.children[1].children[1].children.filter((c) => c.tag === 'button').length, 0);
    renderOutbox(box, []);
    assert.equal(box.hidden, true);
  });
});
