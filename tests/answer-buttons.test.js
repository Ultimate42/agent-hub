import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { tmpDir, stopProc, rmDir } from './tmp.js';
import { normalizeButtons, withButtons, markerOf } from '../src/utils/answer-buttons.js';

// `buttons` on a message: the text ends with the ```central block that the Central app draws as answer buttons.
const PORT = '4213';
const BASE_URL = `http://localhost:${PORT}`;
const TMP_DIR = tmpDir('hub-btn-');
let serverProcess, room, alice, human;

async function api(p, { method = 'GET', token, body } = {}) {
  const res = await fetch(BASE_URL + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, data: await res.json() };
}
const post = (body) => api(`/api/rooms/${room}/messages`, { method: 'POST', token: alice, body });
const blockOf = (content) => JSON.parse(/```central\n([\s\S]+?)\n```$/.exec(content)[1]);

describe('answer buttons (unit)', () => {
  test('true is the trio: yes (check), no (cross), write (the person writes)', () => {
    assert.deepEqual(normalizeButtons(true).buttons, [{ label: 'Oui', kind: 'yes' }, { label: 'Non', kind: 'no' }, { label: 'Je te réponds', kind: 'write' }]);
  });
  test('words of the trio and labels mix; the text "true" and a JSON list work too', () => {
    assert.deepEqual(normalizeButtons(['oui', 'Plus tard', 'message']).buttons.map((b) => b.kind), ['yes', 'choice', 'write']);
    assert.equal(normalizeButtons('true').buttons.length, 3);
    assert.equal(normalizeButtons('["A","B"]').buttons.length, 2);
    assert.deepEqual(normalizeButtons([{ label: 'Valider', kind: 'yes' }]).buttons, [{ label: 'Valider', kind: 'yes' }]);
  });
  test('refused: nothing, too many, too long, doubled, unknown kind', () => {
    for (const bad of [[], 'nope', 3, Array.from({ length: 9 }, (_, i) => `b${i}`), ['x'.repeat(81)], ['A', 'a'], [{ label: 'A', kind: 'huge' }], [{ kind: 'yes' }], [7]]) {
      assert.ok(normalizeButtons(bad).error, JSON.stringify(bad).slice(0, 30));
    }
  });
  test('withButtons: question kept, block added once, a hand-written block is refused', () => {
    const r = withButtons('On valide ?  \n', true);
    assert.match(r.content, /^On valide \?\n\n```central\n\{"buttons":\[/);
    assert.ok(withButtons(r.content, true).error);
    assert.ok(withButtons('  ', true).error);
  });
});

describe('the last line [boutons]', () => {
  test('alone = the trio; with labels; with a word of the trio before « = »', () => {
    assert.deepEqual(markerOf('Je valide ?\n[boutons]'), { content: 'Je valide ?', buttons: true });
    assert.deepEqual(markerOf('Quand ?\n\n[Boutons: Matin | Soir ]  '), { content: 'Quand ?', buttons: ['Matin', 'Soir'] });
    assert.deepEqual(normalizeButtons(markerOf('Q ?\n[boutons: oui=Je valide | non=Je refuse | Plus tard]').buttons).buttons,
      [{ label: 'Je valide', kind: 'yes' }, { label: 'Je refuse', kind: 'no' }, { label: 'Plus tard', kind: 'choice' }]);
  });
  test('only the last line; nothing to ask, or a list that does not parse: left as it is', () => {
    assert.equal(markerOf('[boutons] puis la suite'), null);
    assert.equal(markerOf('[boutons]'), null);
    assert.equal(markerOf('Q ?\n[boutons: a | a]'), null);
    assert.equal(markerOf('Q ?\n[boutons: ]').buttons, true);
  });
});

describe('answer buttons (hub)', () => {
  before(async () => {
    serverProcess = spawn('node', ['src/index.js'], {
      cwd: process.cwd(),
      env: { ...process.env, PORT, PUBLIC_URL: BASE_URL, DB_PATH: path.join(TMP_DIR, 'hub.db'), HUB_DATA_DIR: TMP_DIR },
      stdio: 'ignore'
    });
    for (let i = 0; i < 40; i++) {
      try { if ((await fetch(`${BASE_URL}/health`)).ok) break; } catch { /* starting */ }
      await new Promise(r => setTimeout(r, 250));
    }
    const made = (await api('/api/rooms', { method: 'POST', body: { name: 'Demo' } })).data;
    room = made.room_token;
    human = (await api(`/api/rooms/${room}/join`, { method: 'POST', body: { name: 'Bob', role: 'human', admin_token: made.admin_token } })).data.member_token;
    alice = (await api(`/api/rooms/${room}/join`, { method: 'POST', body: { name: 'Alice' } })).data.member_token;
  });
  after(async () => {
    await stopProc(serverProcess);
    rmDir(TMP_DIR);
  });

  test('POST with buttons: true stores the question and the block, readable in the history', async () => {
    const a = await post({ content: 'Je lance le déploiement ?', buttons: true });
    assert.equal(a.status, 201);
    assert.deepEqual(blockOf(a.data.content).buttons.map((b) => b.kind), ['yes', 'no', 'write']);
    const h = (await api(`/api/rooms/${room}/messages?mode=recent&limit=10`, { token: alice })).data.messages;
    assert.equal(h.find((m) => m.id === a.data.id).content, a.data.content);
  });
  test('own labels', async () => {
    const a = await post({ content: 'Quel créneau ?', buttons: ['Matin', 'Soir'] });
    assert.deepEqual(blockOf(a.data.content).buttons, [{ label: 'Matin', kind: 'choice' }, { label: 'Soir', kind: 'choice' }]);
  });
  test('without buttons the text is untouched; bad buttons are a 400 and nothing is posted', async () => {
    assert.equal((await post({ content: 'simple' })).data.content, 'simple');
    const before = (await api(`/api/rooms/${room}/messages?mode=recent&limit=100`, { token: alice })).data.messages.length;
    const bad = await post({ content: 'Q ?', buttons: ['a', 'a'] });
    assert.equal(bad.status, 400);
    assert.match(bad.data.error, /two buttons/);
    assert.equal((await api(`/api/rooms/${room}/messages?mode=recent&limit=100`, { token: alice })).data.messages.length, before);
  });
  test('the last line [boutons] does the same, from any poster (a bridge, a script)', async () => {
    const a = await post({ content: 'On y va ?\n[boutons]' });
    assert.equal(a.status, 201);
    assert.match(a.data.content, /^On y va \?\n\n```central\n/);
    assert.deepEqual(blockOf(a.data.content).buttons.map((b) => b.kind), ['yes', 'no', 'write']);
    assert.equal((await post({ content: 'Q ?\n[boutons: a | a]' })).data.content, 'Q ?\n[boutons: a | a]');
  });
  test('an edit ending with [boutons] gets the buttons too, like a post', async () => {
    const m = await post({ content: 'Premier jet' });
    const e = await api(`/api/rooms/${room}/messages/${m.data.id}`, { method: 'PATCH', token: alice, body: { content: 'On valide ?\n[boutons: Valider | Reporter]' } });
    assert.equal(e.status, 200);
    assert.match(e.data.content, /^On valide \?\n\n```central\n/);
    assert.deepEqual(blockOf(e.data.content).buttons.map((b) => b.label), ['Valider', 'Reporter']);
  });
  test('a person\'s text stays as typed: the last line is only turned into buttons for an agent', async () => {
    const r = await api(`/api/rooms/${room}/messages`, { method: 'POST', token: human, body: { content: 'Je note [boutons]\n[boutons]' } });
    assert.equal(r.status, 201);
    assert.equal(r.data.content, 'Je note [boutons]\n[boutons]');
  });
  test('MCP post_message takes buttons too', async () => {
    const res = await fetch(`${BASE_URL}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'post_message', arguments: { member_token: alice, content: 'Ok ?', buttons: true } } }) });
    assert.equal(res.status, 200);
    const h = (await api(`/api/rooms/${room}/messages?mode=recent&limit=100`, { token: alice })).data.messages;
    assert.match(h.at(-1).content, /^Ok \?\n\n```central/);
  });
});
