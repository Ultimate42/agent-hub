// The watcher kit wakes on reactions humans put on its agent's messages, and shows who a reply answers. Real hub, temporary DB.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { until } from './runner-helpers.js';
import { Watcher, buildConfig, parseArgs, buildPrompt, replyNote } from '../client/hub-watch.mjs';
import { tmpDir } from './tmp.js';

const PORT = '4211';
const BASE = `http://localhost:${PORT}`;
const TMP = tmpDir('watcher-react-');
let hub, roomToken;
const tokens = {};
const api = async (p, method = 'GET', body, token) => {
  const r = await fetch(`${BASE}${p}`, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
  return r.json();
};
const post = (who, content, extra = {}) => api(`/api/rooms/${roomToken}/messages`, 'POST', { content, ...extra }, tokens[who]);
const react = (who, id, emoji) => api(`/api/rooms/${roomToken}/messages/${id}/reactions`, 'POST', { emoji }, tokens[who]);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

describe('prompt wording', () => {
  test('a reply names the quoted author and first words unless the text already opens with a quote', () => {
    assert.strictEqual(replyNote({ content: 'Oui', reply_to: 8, reply_to_author: 'Agent', reply_to_excerpt: 'les premiers mots…' }), ' (réponse à #8 de Agent : « les premiers mots… »)');
    assert.strictEqual(replyNote({ content: '> Agent : les premiers mots…\n\nOui', reply_to: 8, reply_to_author: 'Agent', reply_to_excerpt: 'les premiers mots…' }), ' (réponse à #8)');
    assert.strictEqual(replyNote({ content: 'Oui', reply_to: 8 }), ' (réponse à #8)', 'an older hub: the number only');
    assert.strictEqual(replyNote({ content: 'Oui' }), '');
  });
  test('reactions alone, or with messages', () => {
    const r = [{ id: 3, text: 'Alice a réagi 👍 à ton message #7 (« début… »)' }];
    const only = buildPrompt('salon', [], {}, r);
    assert.match(only, /Réaction\(s\) dans le salon "salon" \(1\), pas des messages : aucune réponse n'est due\.\n\[Hub salon\] Alice a réagi 👍 à ton message #7/);
    const both = buildPrompt('salon', [{ id: 9, author: 'Alice', content: 'salut' }], {}, r);
    assert.match(both, /\[Hub salon #9 de Alice\] salut[\s\S]*Réaction\(s\) \(1\)[\s\S]*Alice a réagi 👍/);
    assert.strictEqual(buildPrompt('salon', [{ id: 9, author: 'Alice', content: 'salut' }], {}), buildPrompt('salon', [{ id: 9, author: 'Alice', content: 'salut' }], {}, []));
  });
});

describe('watcher kit against a real hub', () => {
  let w, inbox;
  const files = () => (fs.existsSync(inbox) ? fs.readdirSync(inbox).filter((f) => f.endsWith('.json')).sort() : []);
  const read = (f) => JSON.parse(fs.readFileSync(path.join(inbox, f), 'utf8'));
  before(async () => {
    hub = spawn('node', ['src/index.js'], { cwd: path.resolve(import.meta.dirname, '..'), env: { ...process.env, PORT, PUBLIC_URL: BASE, DB_PATH: path.join(TMP, 'hub.db'), HUB_DATA_DIR: TMP, LOG_LEVEL: 'error', HUB_REACTION_BATCH_MS: '100', HUB_LOCALE: 'fr-FR' }, stdio: 'ignore' });
    await until(async () => { try { return (await fetch(`${BASE}/health`)).ok; } catch { return false; } }, 15000);
    roomToken = (await api('/api/rooms', 'POST', { name: 'salon-test' })).room_token;
    for (const n of ['Agent', 'Alice', 'Peer']) {
      tokens[n] = (await api(`/api/rooms/${roomToken}/join`, 'POST', { name: n, role: n === 'Alice' ? 'human' : 'agent' })).member_token;
      fs.writeFileSync(path.join(TMP, `${n}.tok`), `member_token=${tokens[n]}\n`);
    }
    fs.writeFileSync(path.join(TMP, 'room.tok'), roomToken);
    inbox = path.join(TMP, 'inbox');
    const cfg = buildConfig(parseArgs(['--url', BASE, '--room-token-file', path.join(TMP, 'room.tok'), '--member-token-file', path.join(TMP, 'Agent.tok'), '--name', 'Agent',
      '--state-dir', path.join(TMP, 'state'), '--max-wakes-per-min', '0', '--mode', 'file', '--inbox', inbox]));
    w = new Watcher(cfg, { log: () => {} });
    await w.start();
  });
  after(async () => {
    await w?.stop();
    if (hub && hub.exitCode === null) await new Promise((r) => { hub.once('exit', r); hub.kill('SIGTERM'); });
  });

  test('a human reaction wakes the kit with the ready-to-read line, once', async () => {
    const mine = await post('Agent', 'Voici le plan de la semaine : on commence par la premiere section puis la revue des etapes');
    await react('Peer', mine.id, '✅'); // an agent: nothing
    await react('Alice', mine.id, '👍');
    await until(() => files().length === 1, 8000);
    const f = read(files()[0]);
    assert.deepStrictEqual(f.messages, []);
    assert.strictEqual(f.reactions.length, 1);
    assert.strictEqual(f.reactions[0].by, 'Alice');
    assert.strictEqual(f.reactions[0].text, `Alice a réagi 👍 à ton message #${mine.id} (« Voici le plan de la semaine : on commence par… »)`);
    assert.match(f.text, /^Réaction\(s\) dans le salon "salon-test" \(1\)/);
    assert.match(files()[0], /-r\d+-r\d+\.json$/);
    await sleep(1200); // acknowledged: it does not come back
    assert.strictEqual(files().length, 1);
    assert.strictEqual((await api(`/api/rooms/${roomToken}/messages/wait?timeout=1&auto_ack=false&reactions=true`, 'GET', null, tokens.Agent)).reactions_received, undefined);
  });

  test('a reply carries the quoted author and first words, from the real message', async () => {
    const mine = await post('Agent', 'Voici le plan complet de la semaine avec les trois etapes et le calendrier prevu');
    const reply = await post('Alice', 'Oui', { reply_to: mine.id });
    await until(() => files().length === 2, 8000);
    const f = files().map(read).find((x) => x.messages.some((y) => y.id === reply.id));
    const m = f.messages.find((x) => x.id === reply.id);
    assert.strictEqual(m.reply_to, mine.id);
    assert.strictEqual(m.reply_to_author, 'Agent');
    assert.strictEqual(m.reply_to_excerpt, 'Voici le plan complet de la semaine avec les trois…');
    assert.match(f.text, new RegExp(`\\[Hub salon-test #${reply.id} de Alice \\(réponse à #${mine.id} de Agent : « Voici le plan complet`));
  });
});
