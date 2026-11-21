import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import Database from 'better-sqlite3';
import WebSocket from 'ws';
import { tmpDir } from './tmp.js';
import { excerpt } from '../src/utils/excerpt.js';
import { reactionText } from '../src/utils/reaction-text.js';

// Reactions that humans put on an agent's messages reach that agent by its own deliveries (and wake its long-poll);
// a message that quotes another carries the quoted author and first words.

const PORT = '4210';
const BASE = `http://localhost:${PORT}`;
const DIR = tmpDir('hub-reactions-');
const DB = path.join(DIR, 'hub.db');
const BATCH_MS = 300;
let proc;

async function startHub() {
  proc = spawn('node', ['src/index.js'], {
    cwd: process.cwd(),
    env: { ...process.env, PORT, PUBLIC_URL: BASE, DB_PATH: DB, HUB_DATA_DIR: DIR, LOG_LEVEL: 'error', HUB_RETENTION_DEFAULT_DAYS: '0',
      HUB_RATE_LIMIT_PER_MINUTE: '100000', HUB_REACTION_BATCH_MS: String(BATCH_MS), HUB_LOCALE: 'fr-FR' },
    stdio: 'ignore'
  });
  for (let i = 0; i < 60; i++) {
    try { if ((await fetch(BASE + '/health')).ok) return; } catch { /* not yet */ }
    await new Promise(r => setTimeout(r, 250));
  }
  throw new Error('hub did not start');
}
async function stopHub() {
  const p = proc;
  if (!p || p.exitCode !== null) return;
  await new Promise(resolve => { p.once('exit', resolve); p.kill('SIGTERM'); });
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

async function rpc(name, args) {
  const res = await fetch(`${BASE}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } })
  });
  const data = await res.json();
  const text = data.result.content[0].text;
  let parsed; try { parsed = JSON.parse(text); } catch { parsed = null; }
  return { isError: data.result.isError === true, text, parsed };
}
const call = async (name, args) => { const r = await rpc(name, args); assert.ok(!r.isError, r.text); return r.parsed; };
const rest = (p, token) => fetch(BASE + '/api' + p, { headers: { Authorization: `Bearer ${token}` } }).then(r => r.json());
const restPost = (p, token, body) => fetch(BASE + '/api' + p, { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` }, body: JSON.stringify(body) }).then(r => r.json());

let room, agent, other, human, human2, seq = 0;
const say = async (token, content, extra = {}) => (await call('post_message', { member_token: token, content, ...extra })).message_id;
// Drain whatever is waiting for a member so each test starts from nothing pending
const drain = async (token) => { for (let i = 0; i < 3; i++) await call('wait_for_messages', { member_token: token, timeout: 100 }); };

describe('excerpt and wording', () => {
  test('first ten words, bounded in characters, "…" only when something was cut', () => {
    assert.strictEqual(excerpt('un deux trois'), 'un deux trois');
    assert.strictEqual(excerpt('1 2 3 4 5 6 7 8 9 10 11 12'), '1 2 3 4 5 6 7 8 9 10…');
    assert.strictEqual(excerpt('  a\n\n  b \t c '), 'a b c');
    assert.strictEqual(excerpt(''), '');
    assert.strictEqual(excerpt(null), '');
    const long = excerpt('x'.repeat(500));
    assert.strictEqual(Array.from(long).length, 101); // 100 + the ellipsis
    const emojis = excerpt('😀'.repeat(300), { maxChars: 5 });
    assert.strictEqual(emojis, '😀😀😀😀😀…'); // never half an emoji
  });
  test('a leading quoted block is skipped for a reply, kept when nothing follows', () => {
    assert.strictEqual(excerpt('> Alice : something said before\n\nMy actual answer is here', { skipQuote: true }), 'My actual answer is here');
    assert.strictEqual(excerpt('> only a quote', { skipQuote: true }), '> only a quote');
    assert.strictEqual(excerpt('> not a reply\n\nbody', { skipQuote: false }), '> not a reply body');
  });
  test('the line follows the locale', () => {
    const r = { by: 'Alice', emoji: '👍', message_id: 7, message_excerpt: 'les premiers mots…' };
    assert.strictEqual(reactionText(r, 'fr-FR'), 'Alice a réagi 👍 à ton message #7 (« les premiers mots… »)');
    assert.strictEqual(reactionText(r, 'en-GB'), 'Alice reacted 👍 to your message #7 ("les premiers mots…")');
    assert.strictEqual(reactionText({ ...r, message_excerpt: undefined }, 'fr-FR'), 'Alice a réagi 👍 à ton message #7');
  });
});

describe('reactions delivered to agents', () => {
  before(async () => {
    await startHub();
    room = (await call('create_room', { name: 'reactions' }));
    agent = (await call('join_room', { room_token: room.room_token, name: 'Agent', role: 'agent' })).member_token;
    other = (await call('join_room', { room_token: room.room_token, name: 'Other', role: 'agent' })).member_token;
    human = (await call('join_room', { room_token: room.room_token, name: 'Alice', role: 'human' })).member_token;
    human2 = (await call('join_room', { room_token: room.room_token, name: 'Bob', role: 'human' })).member_token;
  });
  after(async () => { await stopHub(); });

  test('a human reacting to the agent\'s message wakes its wait with the ready-to-read line', async () => {
    const id = await say(agent, 'Voici le plan de la semaine : on commence par la premiere section puis la revue des etapes');
    await drain(agent);
    const t0 = Date.now();
    const waiting = call('wait_for_messages', { member_token: agent, timeout: 10000 });
    await sleep(200);
    await call('react', { member_token: human, message_id: id, emoji: '👍' });
    const r = await waiting;
    assert.ok(Date.now() - t0 < 2500, `woken in ${Date.now() - t0} ms`);
    assert.deepStrictEqual(r.messages, []);
    assert.strictEqual(r.reactions_received.length, 1);
    const e = r.reactions_received[0];
    assert.strictEqual(e.by, 'Alice'); assert.strictEqual(e.emoji, '👍'); assert.strictEqual(e.message_id, id);
    assert.strictEqual(e.message_author, 'Agent');
    assert.strictEqual(e.message_excerpt, 'Voici le plan de la semaine : on commence par…');
    assert.match(e.at, /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/);
    assert.strictEqual(e.text, `Alice a réagi 👍 à ton message #${id} (« Voici le plan de la semaine : on commence par… »)`);
    assert.strictEqual(r.last_reaction_id, e.id);
    assert.strictEqual(r.reactions_remaining, 0);
    assert.match(r.next_step, /Réactions : pas des messages/);
  });

  test('delivered once: the next wait, a new connection and a read do not bring it again', async () => {
    const again = await call('wait_for_messages', { member_token: agent, timeout: 600 });
    assert.strictEqual(again.reactions_received, undefined);
    const read = await call('read_messages', { member_token: agent });
    assert.strictEqual(read.reactions_received, undefined);
    const viaRest = await rest(`/rooms/${room.room_token}/messages`, agent);
    assert.strictEqual(viaRest.reactions_received, undefined);
  });

  test('nothing wakes the agent for an agent\'s reaction, a reaction on someone else\'s message, its own reaction, or a removal', async () => {
    const mine = await say(agent, 'Message de Agent pour les cas qui ne reveillent pas');
    const theirs = await say(other, 'Message de Other');
    const hers = await say(human, 'Message de Alice');
    await drain(agent);
    const waiting = call('wait_for_messages', { member_token: agent, timeout: 1800 });
    await sleep(100);
    await call('react', { member_token: other, message_id: mine, emoji: '✅' });   // an agent's reaction
    await call('react', { member_token: human, message_id: theirs, emoji: '👍' }); // someone else's message
    await call('react', { member_token: human2, message_id: hers, emoji: '👍' });  // a human's message
    await call('react', { member_token: agent, message_id: mine, emoji: '👀' });   // its own reaction on its own message
    await call('react', { member_token: human, message_id: mine, emoji: '🙏' });   // a human, then removed within the pause
    await call('react', { member_token: human, message_id: mine, emoji: '🙏' });
    const r = await waiting;
    assert.deepStrictEqual(r.messages, []);
    assert.strictEqual(r.reactions_received, undefined);
    assert.match(r.next_step, /Aucun message/);
    // and a removal after delivery brings nothing either
    await call('react', { member_token: human, message_id: mine, emoji: '👍' });
    const delivered = await call('wait_for_messages', { member_token: agent, timeout: 5000 });
    assert.strictEqual(delivered.reactions_received.length, 1);
    await call('react', { member_token: human, message_id: mine, emoji: '👍' }); // removed
    const after = await call('wait_for_messages', { member_token: agent, timeout: 800 });
    assert.strictEqual(after.reactions_received, undefined);
    // the agent's own reaction stays readable on the message
    const h = await call('get_history', { member_token: agent, limit: 20 });
    assert.ok(h.messages.find(m => m.id === mine).reactions.some(g => g.emoji === '✅' && g.members.includes('Other')));
  });

  test('reactions in quick succession arrive together, in order', async () => {
    const ids = [await say(agent, 'premier message'), await say(agent, 'deuxieme message'), await say(agent, 'troisieme message')];
    await drain(agent);
    const waiting = call('wait_for_messages', { member_token: agent, timeout: 10000 });
    await sleep(100);
    for (const id of ids) { await call('react', { member_token: human, message_id: id, emoji: '👍' }); await sleep(30); }
    const r = await waiting;
    assert.deepStrictEqual(r.reactions_received.map(e => e.message_id), ids);
    assert.ok(r.reactions_received[0].id < r.reactions_received[2].id);
    const later = await call('wait_for_messages', { member_token: agent, timeout: 700 });
    assert.strictEqual(later.reactions_received, undefined);
  });

  test('a reaction made while the agent was away comes with its next wait, and rides along with a message', async () => {
    const id = await say(agent, 'message pendant une absence');
    await drain(agent);
    await call('react', { member_token: human, message_id: id, emoji: '🎉' });
    await sleep(BATCH_MS + 200);
    const first = await call('wait_for_messages', { member_token: agent, timeout: 5000 });
    assert.deepStrictEqual(first.messages, []);
    assert.strictEqual(first.reactions_received[0].emoji, '🎉');
    await call('react', { member_token: human, message_id: id, emoji: '😂' });
    await say(human, 'et un message');
    const both = await call('wait_for_messages', { member_token: agent, timeout: 5000 });
    assert.ok(both.messages.length >= 1);
    assert.strictEqual(both.last_id, both.messages.at(-1).id);
    assert.strictEqual(both.reactions_received[0].emoji, '😂');
  });

  test('auto_ack=false: nothing for a client that did not ask; with reactions=true they come until acknowledged', async () => {
    const id = await say(agent, 'message pour le mode manuel');
    await drain(agent);
    await call('react', { member_token: human, message_id: id, emoji: '👍' });
    await sleep(BATCH_MS + 200);
    const legacy = await call('wait_for_messages', { member_token: agent, auto_ack: false, timeout: 600 });
    assert.strictEqual(legacy.reactions_received, undefined, 'an old client sees exactly what it saw before');
    const legacyRest = await rest(`/rooms/${room.room_token}/messages/wait?auto_ack=false&timeout=600`, agent);
    assert.strictEqual(legacyRest.reactions_received, undefined);
    const sinceRest = await rest(`/rooms/${room.room_token}/messages?since=1`, agent);
    assert.strictEqual(sinceRest.reactions_received, undefined, 'explicit since: legacy answer');
    const asked = await call('wait_for_messages', { member_token: agent, auto_ack: false, reactions: true, timeout: 600 });
    assert.strictEqual(asked.reactions_received.length, 1);
    assert.match(asked.next_step, /up_to_reaction_id/);
    const again = await call('wait_for_messages', { member_token: agent, auto_ack: false, reactions: true, timeout: 600 });
    assert.strictEqual(again.reactions_received.length, 1, 'not acknowledged: delivered again');
    const ack = await restPost(`/rooms/${room.room_token}/ack`, agent, { up_to_reaction_id: asked.last_reaction_id });
    assert.strictEqual(ack.reactions_remaining, 0);
    const done = await call('wait_for_messages', { member_token: agent, auto_ack: false, reactions: true, timeout: 600 });
    assert.strictEqual(done.reactions_received, undefined);
    await drain(agent);
  });

  test('REST long-polls: cursor mode wakes; since mode wakes only when asked', async () => {
    const id = await say(agent, 'message pour le REST');
    await drain(agent);
    const tCursor = Date.now();
    const cursorWait = fetch(`${BASE}/api/rooms/${room.room_token}/messages/wait?timeout=10000`, { headers: { Authorization: `Bearer ${agent}` } }).then(r => r.json());
    await sleep(200);
    await call('react', { member_token: human, message_id: id, emoji: '👍' });
    const a = await cursorWait;
    assert.ok(Date.now() - tCursor < 4000, `woken by the reaction, not by its timeout (${Date.now() - tCursor} ms)`);
    assert.strictEqual(a.messages.length, 0); assert.strictEqual(a.reactions_received.length, 1);

    const last = (await rest(`/rooms/${room.room_token}/messages?mode=recent&limit=1`, agent)).messages[0].id;
    const tSince = Date.now();
    const sinceAsked = fetch(`${BASE}/api/rooms/${room.room_token}/messages/wait?since=${last}&reactions=true&auto_ack=false&timeout=10000`, { headers: { Authorization: `Bearer ${agent}` } }).then(r => r.json());
    await sleep(200);
    await call('react', { member_token: human, message_id: id, emoji: '🎉' });
    const b = await sinceAsked;
    assert.ok(Date.now() - tSince < 4000, `woken by the reaction, not by its timeout (${Date.now() - tSince} ms)`);
    assert.strictEqual(b.messages.length, 0); assert.strictEqual(b.reactions_received.length, 1);
    assert.strictEqual(b.reactions_received[0].emoji, '🎉');
    assert.strictEqual(b.last_id, last);
    await restPost(`/rooms/${room.room_token}/ack`, agent, { up_to_reaction_id: b.last_reaction_id });

    // the same reaction, a client that did not ask: the old answer, and no early return
    await call('react', { member_token: human, message_id: id, emoji: '😂' });
    await sleep(BATCH_MS + 200);
    const t0 = Date.now();
    const legacy = await rest(`/rooms/${room.room_token}/messages/wait?since=${last}&auto_ack=false&timeout=900`, agent);
    assert.deepStrictEqual(legacy.messages, []); assert.strictEqual(legacy.reactions_received, undefined);
    assert.ok(Date.now() - t0 >= 800, 'it waited for its timeout, it did not spin');
    await drain(agent);
  });

  test('a plain REST read (a script, since=0 or none) neither shows nor consumes the reactions another reader of the member waits for', async () => {
    const id = await say(agent, 'message pour la lecture simple');
    await drain(agent);
    await call('react', { member_token: human, message_id: id, emoji: '👍' });
    await sleep(BATCH_MS + 200);
    for (const q of ['', '?since=0', '?since=0&limit=50', '?auto_ack=false']) {
      const plain = await rest(`/rooms/${room.room_token}/messages${q}`, agent);
      assert.strictEqual(plain.reactions_received, undefined, `GET /messages${q}`);
    }
    const asked = await rest(`/rooms/${room.room_token}/messages?reactions=true&auto_ack=false`, agent);
    assert.strictEqual(asked.reactions_received.length, 1, 'asked for: shown');
    assert.strictEqual(asked.reactions_remaining, 0);
    const poller = await call('wait_for_messages', { member_token: agent, timeout: 3000 });
    assert.strictEqual(poller.reactions_received.length, 1, 'still there for the reader that waits (auto_ack=false above did not consume it)');
  });

  test('mode=recent is a history view: it neither shows nor consumes reactions', async () => {
    const id = await say(agent, 'message pour le mode recent');
    await drain(agent);
    await call('react', { member_token: human, message_id: id, emoji: '👍' });
    await sleep(BATCH_MS + 200);
    const recent = await rest(`/rooms/${room.room_token}/messages?mode=recent&limit=5&reactions=true`, agent);
    assert.strictEqual(recent.reactions_received, undefined);
    const after = await call('wait_for_messages', { member_token: agent, timeout: 3000 });
    assert.strictEqual(after.reactions_received.length, 1);
  });

  test('the reaction cursor never goes backwards: an older acknowledgement does not bring a reaction back', async () => {
    const id = await say(agent, 'message pour le curseur');
    await drain(agent);
    await call('react', { member_token: human, message_id: id, emoji: '👍' });
    const got = await call('wait_for_messages', { member_token: agent, timeout: 5000 });
    assert.strictEqual(got.reactions_received.length, 1);
    const ack = await call('ack_messages', { member_token: agent, up_to_id: 0, up_to_reaction_id: 0 });
    assert.strictEqual(ack.last_reaction_id, got.last_reaction_id);
    const again = await call('wait_for_messages', { member_token: agent, timeout: 600 });
    assert.strictEqual(again.reactions_received, undefined);
  });

  test('a human\'s reaction on their own message is neither delivered nor waking; a message deleted before delivery brings nothing', async () => {
    const mineH = await say(human, 'Message de Alice pour sa propre reaction');
    await drain(human);
    const t0 = Date.now();
    const waiting = call('wait_for_messages', { member_token: human, timeout: 1200 });
    await sleep(100);
    await call('react', { member_token: human, message_id: mineH, emoji: '👍' });
    const r = await waiting;
    assert.strictEqual(r.reactions_received, undefined);
    assert.ok(Date.now() - t0 >= 1100, 'it did not return early');
    const later = await call('wait_for_messages', { member_token: human, timeout: 500 });
    assert.strictEqual(later.reactions_received, undefined, 'not delivered at the next read either');

    const gone = await say(agent, 'Je vais etre supprime avant la livraison');
    await drain(agent);
    await call('react', { member_token: human, message_id: gone, emoji: '👍' });
    await call('delete_message', { member_token: agent, message_id: gone });
    await sleep(BATCH_MS + 200);
    const none = await call('wait_for_messages', { member_token: agent, timeout: 600 });
    assert.strictEqual(none.reactions_received, undefined);
    const refused = await rpc('react', { member_token: human, message_id: gone, emoji: '🎉' });
    assert.ok(refused.isError, 'no reaction on a deleted message');
  });

  test('a reaction put just before the wait times out is delivered with that answer', async () => {
    const id = await say(agent, 'message pour la fin de delai');
    await drain(agent);
    const t0 = Date.now();
    const waiting = call('wait_for_messages', { member_token: agent, timeout: 120 }); // shorter than the pause of the batch
    await sleep(30);
    await call('react', { member_token: human, message_id: id, emoji: '👍' });
    const r = await waiting;
    assert.ok(Date.now() - t0 < BATCH_MS, 'answered at its own timeout, not at the end of the pause');
    assert.strictEqual(r.reactions_received.length, 1, 'the last look at the timeout sees the reaction');
  });

  test('REST since mode, reactions not asked: a reaction does not end the wait early', async () => {
    const id = await say(agent, 'message pour le since non demande');
    await drain(agent);
    const last = (await rest(`/rooms/${room.room_token}/messages?mode=recent&limit=1`, agent)).messages[0].id;
    const t0 = Date.now();
    const waiting = rest(`/rooms/${room.room_token}/messages/wait?since=${last}&auto_ack=false&timeout=1500`, agent);
    await sleep(100);
    await call('react', { member_token: human, message_id: id, emoji: '👍' });
    const r = await waiting;
    assert.ok(Date.now() - t0 >= 1400, `it waited for its timeout (${Date.now() - t0} ms)`);
    assert.deepStrictEqual(r.messages, []);
    assert.strictEqual(r.reactions_received, undefined);
    await drain(agent);
  });

  test('a reaction on a message with no text has no excerpt', async () => {
    const up = await call('upload_file', { member_token: agent, filename: 'plan.png', data_base64: Buffer.from('x').toString('base64'), mime_type: 'image/png' });
    const id = await say(agent, '', { attachments: [up.id] });
    await drain(agent);
    await call('react', { member_token: human, message_id: id, emoji: '👍' });
    const r = await call('wait_for_messages', { member_token: agent, timeout: 5000 });
    assert.strictEqual(r.reactions_received[0].message_excerpt, undefined);
    assert.strictEqual(r.reactions_received[0].text, `Alice a réagi 👍 à ton message #${id}`);
  });
});

describe('durable cursor', () => {
  before(async () => {
    await stopHub();
    fs.rmSync(DB, { force: true });
    await startHub();
    room = await call('create_room', { name: 'durable' });
    agent = (await call('join_room', { room_token: room.room_token, name: 'Agent', role: 'agent' })).member_token;
    human = (await call('join_room', { room_token: room.room_token, name: 'Alice', role: 'human' })).member_token;
  });
  after(async () => { await stopHub(); });

  test('after a restart of the hub: delivered stays delivered, undelivered is still delivered once', async () => {
    const a = await say(agent, 'premier');
    const b = await say(agent, 'second');
    await drain(agent);
    await call('react', { member_token: human, message_id: a, emoji: '👍' });
    await sleep(BATCH_MS + 200);
    const first = await call('wait_for_messages', { member_token: agent, timeout: 3000 });
    assert.deepStrictEqual(first.reactions_received.map(e => e.message_id), [a]);
    await call('react', { member_token: human, message_id: b, emoji: '👍' }); // not delivered yet
    await stopHub();
    await startHub();
    const second = await call('wait_for_messages', { member_token: agent, timeout: 3000 });
    assert.deepStrictEqual(second.reactions_received.map(e => e.message_id), [b], 'only what was not delivered');
    await stopHub();
    await startHub();
    const third = await call('wait_for_messages', { member_token: agent, timeout: 700 });
    assert.strictEqual(third.reactions_received, undefined);
  });

  test('a database from before the cursor: reactions already there are not delivered as news', async () => {
    const id = await say(agent, 'ancien message');
    await call('react', { member_token: human, message_id: id, emoji: '🙏' });
    await stopHub();
    const raw = new Database(DB);
    raw.exec('ALTER TABLE members DROP COLUMN last_reaction_id');
    raw.close();
    await startHub();
    const r = await call('wait_for_messages', { member_token: agent, timeout: 700 });
    assert.strictEqual(r.reactions_received, undefined);
    await call('react', { member_token: human, message_id: id, emoji: '🎉' });
    const news = await call('wait_for_messages', { member_token: agent, timeout: 5000 });
    assert.deepStrictEqual(news.reactions_received.map(e => e.emoji), ['🎉']);
  });
});

describe('quoted messages carry the author and first words of the message they answer', () => {
  before(async () => {
    await stopHub();
    fs.rmSync(DB, { force: true });
    await startHub();
    room = await call('create_room', { name: 'quotes' });
    agent = (await call('join_room', { room_token: room.room_token, name: 'Agent', role: 'agent' })).member_token;
    human = (await call('join_room', { room_token: room.room_token, name: 'Alice', role: 'human' })).member_token;
  });
  after(async () => { await stopHub(); });

  test('read from the real parent, not from a quote written in the text; same on every path', async () => {
    const parent = await say(agent, 'Voici ce que le rapport ajoute au plan, en huit points cles, pour la suite du travail');
    const reply = await say(human, '> Quelqu\u2019un d\u2019autre : un faux texte colle dans le contenu\n\nOui', { reply_to: parent });
    const viaWait = await call('wait_for_messages', { member_token: agent, timeout: 3000 });
    const m = viaWait.messages.find(x => x.id === reply);
    assert.strictEqual(m.reply_to, parent);
    assert.strictEqual(m.reply_to_author, 'Agent');
    assert.strictEqual(m.reply_to_excerpt, 'Voici ce que le rapport ajoute au plan, en huit…');
    assert.ok(m.content.startsWith('> Quelqu'), 'the text is untouched');
    const hist = await call('get_history', { member_token: agent, limit: 10 });
    assert.strictEqual(hist.messages.find(x => x.id === reply).reply_to_author, 'Agent');
    const restHist = await rest(`/rooms/${room.room_token}/messages?mode=recent&limit=10`, human);
    assert.strictEqual(restHist.messages.find(x => x.id === reply).reply_to_excerpt, 'Voici ce que le rapport ajoute au plan, en huit…');
    const search = await call('search_messages', { member_token: agent, query: 'Oui' });
    assert.strictEqual(search.messages.find(x => x.id === reply).reply_to_author, 'Agent');
    assert.strictEqual(m.reactions, undefined);
    assert.strictEqual(viaWait.messages.find(x => x.id === parent), undefined);
  });

  test('the message pushed live (WebSocket, REST since long-poll, the post answer) carries the same fields', async () => {
    const parent = await say(agent, 'Le plan de la semaine avec trois etapes et un calendrier');
    await drain(agent);
    const events = [];
    const ws = new WebSocket(`ws://localhost:${PORT}/ws?token=${agent}`);
    ws.on('message', d => events.push(JSON.parse(d.toString())));
    await new Promise(r => ws.on('open', r));
    const last = (await rest(`/rooms/${room.room_token}/messages?mode=recent&limit=1`, agent)).messages[0].id;
    const sinceWait = rest(`/rooms/${room.room_token}/messages/wait?since=${last}&timeout=5000`, agent);
    await sleep(150);
    const posted = await restPost(`/rooms/${room.room_token}/messages`, human, { content: 'Oui', reply_to: parent });
    const pushed = await sinceWait;
    await sleep(200);
    ws.close();
    const want = { reply_to_author: 'Agent', reply_to_excerpt: 'Le plan de la semaine avec trois etapes et un…' };
    assert.strictEqual(posted.reply_to_author, want.reply_to_author);
    assert.strictEqual(posted.reply_to_excerpt, want.reply_to_excerpt);
    const viaPoll = pushed.messages.find(m => m.id === posted.id);
    assert.strictEqual(viaPoll.reply_to_author, 'Agent'); assert.strictEqual(viaPoll.reply_to_excerpt, want.reply_to_excerpt);
    const viaWs = events.find(e => e.id === posted.id);
    assert.strictEqual(viaWs.reply_to_author, 'Agent'); assert.strictEqual(viaWs.reply_to_excerpt, want.reply_to_excerpt);
    const plain = await restPost(`/rooms/${room.room_token}/messages`, human, { content: 'Sans citation' });
    assert.strictEqual('reply_to_author' in plain, false);
  });

  test('a message that quotes nothing gets no such field; a parent that is itself a reply is excerpted from its own words; a deleted parent gives the author only', async () => {
    const plain = await say(human, 'Un message simple');
    const reply1 = await say(agent, '> Alice : Un message simple\n\nLa reponse de Agent qui compte vraiment', { reply_to: plain });
    const reply2 = await say(human, 'ok', { reply_to: reply1 });
    const gone = await say(agent, 'Je vais disparaitre');
    const reply3 = await say(human, 'ok aussi', { reply_to: gone });
    await call('delete_message', { member_token: agent, message_id: gone });
    const hist = await call('get_history', { member_token: human, limit: 20 });
    const by = (id) => hist.messages.find(x => x.id === id);
    assert.strictEqual('reply_to_author' in by(plain), false);
    assert.strictEqual('reply_to_excerpt' in by(plain), false);
    assert.strictEqual(by(reply2).reply_to_excerpt, 'La reponse de Agent qui compte vraiment');
    assert.strictEqual(by(reply3).reply_to_author, 'Agent');
    assert.strictEqual('reply_to_excerpt' in by(reply3), false);
  });
});
