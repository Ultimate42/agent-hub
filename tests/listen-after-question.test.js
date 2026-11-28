// Listening after a question: a member who asked something hears the next messages of the room without a mention.
// Pure rule (isQuestion, listeningTo, decideWake) + the real paths of the hub (wake-check, file wake target).
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { decideWake, isQuestion, listeningTo, DEFAULT_LISTEN } from '../src/wake-policy.js';
import { until } from './runner-helpers.js';
import { tmpDir, stopProc, rmDir } from './tmp.js';

const me = { id: 1, name: 'Alice' };
const T0 = Date.parse('2026-01-01T10:00:00Z');
const min = (n) => T0 + n * 60000;
let nextId = 100;
// history is written oldest first for readability, then reversed (the rule wants newest first)
const m = (author, content, o = {}) => ({ id: nextId++, author_id: author === 'Alice' ? 1 : 2, author, author_role: author === 'Human' ? 'human' : 'agent', content, type: 'message', t: min(0), ...o });
const newestFirst = (...msgs) => msgs.reverse();
const wake = (o) => decideWake({ policy: null, member: me, loopLimit: 6, ...o });

describe('isQuestion', () => {
  const yes = ['Tu peux ?', "C'est prêt?", 'Ok ? Merci', '(vraiment ?)', 'Is it done?', 'ça marche？', 'Plusieurs points.\nOn part là-dessus ?\n'];
  const no = ['fini.', 'voir https://example.com/a?b=1 ok', 'la requête `a ? b : c` marche', 'a ?? b', 'x==y?1:2', '> Bob : tu viens ?\nOui.',
    '```js\nconst x = ok ? 1 : 2;\n```\nterminé', '', null, undefined, 42];
  for (const t of yes) test(`question: ${JSON.stringify(t)}`, () => assert.strictEqual(isQuestion(t), true));
  for (const t of no) test(`not a question: ${JSON.stringify(t)}`, () => assert.strictEqual(isQuestion(t), false));
});

describe('listeningTo', () => {
  const q = m('Alice', 'Tu as fini ?', { t: min(0) });
  const msg = (o = {}) => m('Bob', 'oui', { t: min(5), ...o });

  test('open right after my question; returns its id', () => {
    assert.strictEqual(listeningTo({ message: msg(), member: me, recent: newestFirst(q) }), q.id);
  });
  test('no question of mine in the history: closed', () => {
    assert.strictEqual(listeningTo({ message: msg(), member: me, recent: newestFirst(m('Alice', 'bonjour'), m('Bob', 'salut ?')) }), false);
  });
  test('the next N messages are heard, the (N+1)th is not (N = 6)', () => {
    for (let k = 0; k <= 8; k++) {
      const others = Array.from({ length: k }, (_, i) => m(i % 2 ? 'Bob' : 'Carl', `r${i}`));
      const heard = listeningTo({ message: msg(), member: me, recent: newestFirst(q, ...others) });
      assert.strictEqual(Boolean(heard), k < 6, `k=${k}`);
    }
  });
  test('my own messages and the hub notices do not count in N', () => {
    const noise = [m('Alice', 'précision'), m('HubWatchdog', 'alerte'), m('Auto-ack', 'ok'), m('Bob', 'a'), m('Alice', 'encore'), m('system', 'x'), m('Bob', 'b'), m('Bob', 'c', { type: 'reaction' })];
    assert.ok(listeningTo({ message: msg(), member: me, recent: newestFirst(q, ...noise) }));
  });
  test('a remark of mine that is not a question does not close it', () => {
    assert.strictEqual(listeningTo({ message: msg(), member: me, recent: newestFirst(q, m('Bob', 'attends'), m('Alice', 'je note.')) }), q.id);
  });
  test('the latest question wins: asking again reopens the count', () => {
    const q2 = m('Alice', 'Et le reste ?', { t: min(30) });
    const others = Array.from({ length: 6 }, (_, i) => m('Bob', `r${i}`));
    assert.strictEqual(listeningTo({ message: msg({ t: min(31) }), member: me, recent: newestFirst(q, ...others, q2) }), q2.id);
  });
  test('time limit: 120 minutes by default, configurable', () => {
    assert.ok(listeningTo({ message: msg({ t: min(120) }), member: me, recent: newestFirst(q) }));
    assert.strictEqual(listeningTo({ message: msg({ t: min(121) }), member: me, recent: newestFirst(q) }), false);
    assert.strictEqual(listeningTo({ message: msg({ t: min(11) }), member: me, recent: newestFirst(q), listen: { ...DEFAULT_LISTEN, minutes: 10 } }), false);
  });
  test('messages: 0 turns it off; N is configurable', () => {
    assert.strictEqual(listeningTo({ message: msg(), member: me, recent: newestFirst(q), listen: { ...DEFAULT_LISTEN, messages: 0 } }), false);
    const two = newestFirst(q, m('Bob', 'a'), m('Bob', 'b'));
    assert.strictEqual(listeningTo({ message: msg(), member: me, recent: two, listen: { ...DEFAULT_LISTEN, messages: 2 } }), false);
    assert.ok(listeningTo({ message: msg(), member: me, recent: two, listen: { ...DEFAULT_LISTEN, messages: 3 } }));
  });
  test('history without ids: still open (true)', () => {
    assert.strictEqual(listeningTo({ message: msg(), member: me, recent: [{ author: 'Alice', content: 'ok ?', type: 'message' }] }), true);
  });
});

describe('decideWake with listening', () => {
  const q = m('Alice', 'Tu peux envoyer le zip ?');
  const reply = (content = 'voici le zip', o = {}) => m('Bob', content, { t: min(3), ...o });

  test('an agent message without mention wakes the asker (default policy)', () => {
    const d = wake({ message: reply(), recent: newestFirst(q) });
    assert.deepStrictEqual([d.wake, d.reason, d.question_id], [true, 'listening', q.id]);
  });
  test('same message without a question before: policy as before', () => {
    const d = wake({ message: reply(), recent: newestFirst(m('Alice', 'voilà.')) });
    assert.deepStrictEqual([d.wake, d.reason], [false, 'policy']);
  });
  test('no duplicate: a mention keeps the reason mention', () => {
    const d = wake({ message: reply('@Alice voici'), recent: newestFirst(q) });
    assert.deepStrictEqual([d.wake, d.reason], [true, 'mention']);
  });
  test('a reply to my message keeps the reason mention', () => {
    const d = wake({ message: reply('voici', { reply_to_member_id: 1 }), recent: newestFirst(q) });
    assert.strictEqual(d.reason, 'mention');
  });
  test('human messages keep the reason human', () => {
    assert.strictEqual(wake({ message: m('Human', 'oui', { t: min(2) }), recent: newestFirst(q) }).reason, 'human');
  });
  test('never on my own messages', () => {
    assert.strictEqual(wake({ message: m('Alice', 'et ça ?', { t: min(2) }), recent: newestFirst(q) }).reason, 'own');
  });
  test('the "mentions" policy is the strict opt-out', () => {
    const d = wake({ policy: 'mentions', message: reply(), recent: newestFirst(q) });
    assert.deepStrictEqual([d.wake, d.reason], [false, 'policy']);
  });
  test('after N messages or the delay: back to the policy', () => {
    const six = Array.from({ length: 6 }, (_, i) => m('Bob', `r${i}`, { t: min(1) }));
    assert.strictEqual(wake({ message: reply(), recent: newestFirst(q, ...six) }).reason, 'policy');
    assert.strictEqual(wake({ message: reply('tard', { t: min(500) }), recent: newestFirst(q) }).reason, 'policy');
  });
  test("'all' keeps waking; when the loop guard suspends it, an open question still wakes", () => {
    const chat = Array.from({ length: 7 }, (_, i) => m(i % 2 ? 'Bob' : 'Carl', `bla${i}`, { t: min(1) }));
    // no question: suspended by the guard (limit 6)
    assert.strictEqual(wake({ policy: 'all', message: reply(), recent: newestFirst(...chat.slice(0, 7)) }).reason, 'loop-suspended');
    // question 3 messages ago: listening rescues it
    const d = wake({ policy: 'all', message: reply(), recent: newestFirst(...chat.slice(0, 4), q, ...chat.slice(4, 7).slice(0, 0), m('Bob', 'x'), m('Carl', 'y'), m('Bob', 'z')) });
    assert.ok(d.wake, JSON.stringify(d));
  });
  test('agent-only chains are bounded: two agents that keep asking each other do not wake each other forever', () => {
    // Alice and Bob alternate questions without human or mention
    const hist = [];
    for (let i = 0; i < 20; i++) hist.push(m(i % 2 ? 'Alice' : 'Bob', 'et toi ?', { t: min(1) }));
    const d = wake({ message: m('Bob', 'et toi ?', { t: min(2) }), recent: newestFirst(...hist) });
    assert.deepStrictEqual([d.wake, d.reason], [false, 'loop-suspended']);
    // a human in the middle starts a new chain
    hist.splice(15, 0, m('Human', 'continuez', { t: min(1) }));
    const d2 = wake({ message: m('Bob', 'et toi ?', { t: min(2) }), recent: newestFirst(...hist) });
    assert.strictEqual(d2.reason, 'listening');
  });
  test('listen.messages = 0 restores the previous behaviour', () => {
    const d = wake({ message: reply(), recent: newestFirst(q), listen: { ...DEFAULT_LISTEN, messages: 0 } });
    assert.deepStrictEqual([d.wake, d.reason], [false, 'policy']);
  });
});

describe('listening on the real hub paths (temporary DB)', () => {
  const PORT = '4197';
  const BASE = `http://localhost:${PORT}`;
  const TMP = tmpDir('listen-');
  const INBOX = path.join(TMP, 'inbox');
  const notes = () => (fs.existsSync(INBOX) ? fs.readdirSync(INBOX).map((f) => fs.readFileSync(path.join(INBOX, f), 'utf8')) : []);
  let hub, roomToken; const tok = {};
  const api = async (p, method = 'GET', body, token) => {
    const r = await fetch(`${BASE}${p}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, body: await r.json() };
  };
  const post = async (who, content) => (await api(`/api/rooms/${roomToken}/messages`, 'POST', { content }, tok[who])).body.id;
  const check = async (who, ids) => (await api(`/api/rooms/${roomToken}/wake-check`, 'POST', { message_ids: ids }, tok[who])).body;

  before(async () => {
    hub = spawn('node', ['src/index.js'], { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, PORT, PUBLIC_URL: BASE, DB_PATH: path.join(TMP, 'hub.db'), HUB_LISTEN_MESSAGES: '3' }, stdio: 'ignore' });
    await until(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, 15000);
    roomToken = (await api('/api/rooms', 'POST', { name: 'listen' })).body.room_token;
    for (const [n, role] of [['Human', 'human'], ['Alice', 'agent'], ['Bob', 'agent'], ['Carl', 'agent']]) {
      tok[n] = (await api(`/api/rooms/${roomToken}/join`, 'POST', { name: n, role })).body.member_token;
    }
  });
  after(async () => { await stopProc(hub); rmDir(TMP); });

  test('wake-check: the next 3 messages (HUB_LISTEN_MESSAGES) wake the asker, the 4th does not; others unaffected', async () => {
    const q = await post('Alice', 'Quelqu’un a-t-il le chiffre ?');
    const r = [await post('Bob', 'un instant'), await post('Carl', 'je cherche'), await post('Bob', 'trouvé : 42'), await post('Carl', 'bravo')];
    const a = await check('Alice', [q, ...r]);
    assert.deepStrictEqual(a.listen, { messages: 3, minutes: 120, chain: 12 });
    const by = Object.fromEntries(a.decisions.map((d) => [d.id, d]));
    assert.strictEqual(by[q].reason, 'own');
    for (const id of r.slice(0, 3)) assert.deepStrictEqual([by[id].wake, by[id].reason, by[id].question_id], [true, 'listening', q]);
    assert.deepStrictEqual([by[r[3]].wake, by[r[3]].reason], [false, 'policy']);
    // Bob and Carl asked nothing: agent messages without mention do not wake them
    assert.ok((await check('Bob', r)).decisions.every((d) => !d.wake));
  });

  test('wake target (file): the asker is notified of the answer, once, with the reason', async () => {
    const reg = await api('/api/members/wake-target', 'POST', { type: 'file', path: INBOX }, tok.Alice);
    assert.ok(reg.status < 300, JSON.stringify(reg));
    await post('Alice', 'Où est le fichier ?');
    await new Promise((r) => setTimeout(r, 300));
    assert.strictEqual(notes().length, 0, 'own message: no notification');
    const id = await post('Bob', 'il est dans /tmp');
    await until(() => notes().length > 0, 5000);
    await new Promise((r) => setTimeout(r, 300));
    const all = notes();
    assert.strictEqual(all.length, 1);
    assert.match(all[0], new RegExp(`Message ID\\*\\*: ${id}\\b`));
    assert.match(all[0], /follows your question #\d+/);
    assert.match(all[0], /il est dans \/tmp/);
  });

  test('wake-policy info announces the listening settings; "mentions" opts out', async () => {
    const info = (await api('/api/members/wake-policy', 'GET', null, tok.Bob)).body;
    assert.strictEqual(info.listen.messages, 3);
    await api('/api/members/wake-policy', 'PUT', { policy: 'mentions' }, tok.Carl);
    const q = await post('Carl', 'Quelqu’un ?');
    const a = await post('Bob', 'oui');
    assert.deepStrictEqual((await check('Carl', [a])).decisions.map((d) => [d.wake, d.reason]), [[false, 'policy']]);
    assert.ok(q > 0);
  });
});

describe('runner: peers heard after the agent asked a question', async () => {
  const { AgentBridge } = await import('../runner/runner.js');
  const { ListenWindow, decide } = await import('../runner/lib.js');
  const A = { name: 'Alpha', maxMessagesPerMinute: 0 };
  const peers = ['Alpha', 'Beta'];
  const mk = (id, author, content, o = {}) => ({ id, type: 'message', author, content, ...o });
  const bridge = (t = { v: 0 }) => ({ t, b: new AgentBridge({ agent: A, peers, session: { push: () => Promise.resolve(true) }, now: () => t.v }) });

  test('without a question of its own a peer that does not mention it stays filtered (as before)', () => {
    const { b } = bridge();
    assert.deepStrictEqual([b.handle(mk(1, 'Beta', 'bla')).push, b.handle(mk(1, 'Beta', 'bla')).reason], [false, 'peer-not-mentioned']);
  });
  test('after its question: the next 6 messages are pushed, the 7th is not; a human is always pushed', () => {
    const { b } = bridge();
    b.handle(mk(10, 'Alpha', 'Tu en es où ?'));
    const out = Array.from({ length: 7 }, (_, i) => b.handle(mk(11 + i, 'Beta', `r${i}`)));
    assert.deepStrictEqual(out.map((d) => d.push), [true, true, true, true, true, true, false]);
    assert.strictEqual(out[0].reason, 'listening');
    assert.strictEqual(b.handle(mk(30, 'Alice', 'salut')).push, true);
  });
  test('the window ends after 120 minutes; a new question reopens it; a statement does not close it', () => {
    const { b, t } = bridge();
    b.handle(mk(10, 'Alpha', 'Prêt ?'));
    b.handle(mk(11, 'Alpha', 'je note.'));
    t.v = 119 * 60000; assert.strictEqual(b.handle(mk(12, 'Beta', 'oui')).push, true);
    t.v = 121 * 60000; assert.strictEqual(b.handle(mk(13, 'Beta', 'tard')).push, false);
    b.handle(mk(14, 'Alpha', 'Et maintenant ?'));
    assert.strictEqual(b.handle(mk(15, 'Beta', 'oui')).push, true);
  });
  test('a mention is still pushed, and counted once', () => {
    const lw = new ListenWindow({ messages: 2 });
    lw.noteOwn('ok ?');
    assert.strictEqual(decide(mk(1, 'Beta', 'hé @Alpha'), A, { peers, listen: lw }).reason, 'peer-mentioned');
    assert.strictEqual(decide(mk(2, 'Beta', 'x'), A, { peers, listen: lw }).reason, 'listening');
    assert.strictEqual(decide(mk(3, 'Beta', 'y'), A, { peers, listen: lw }).push, false);
  });
});
