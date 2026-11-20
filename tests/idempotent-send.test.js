import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { tmpDir } from './tmp.js';

// POST /api/rooms/:token/messages with a client_id: a repeat from the same member returns the first message instead of posting
// twice (a client may re-send when an answer is lost, or from two tabs at once).
const PORT = '4200';
const BASE_URL = `http://localhost:${PORT}`;
const TMP_DIR = tmpDir('hub-idem-');

let serverProcess, room, alice, bob;

async function api(p, { method = 'GET', token, body } = {}) {
  const res = await fetch(BASE_URL + p, {
    method,
    headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body)
  });
  return { status: res.status, data: await res.json() };
}
const post = (token, body) => api(`/api/rooms/${room}/messages`, { method: 'POST', token, body });
const history = async () => (await api(`/api/rooms/${room}/messages?mode=recent&limit=100`, { token: alice })).data.messages;

describe('Idempotent send (client_id)', () => {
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
    room = (await api('/api/rooms', { method: 'POST', body: { name: 'Demo' } })).data.room_token;
    alice = (await api(`/api/rooms/${room}/join`, { method: 'POST', body: { name: 'Alice' } })).data.member_token;
    bob = (await api(`/api/rooms/${room}/join`, { method: 'POST', body: { name: 'Bob' } })).data.member_token;
  });
  after(() => {
    serverProcess?.kill('SIGTERM');
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  test('the same client_id twice: 201 then 200 with the same message, stored once', async () => {
    const a = await post(alice, { content: 'hello', client_id: 'cid-0000000001' });
    const b = await post(alice, { content: 'hello', client_id: 'cid-0000000001' });
    assert.equal(a.status, 201);
    assert.equal(b.status, 200);
    assert.equal(b.data.id, a.data.id);
    assert.equal(b.data.content, 'hello');
    assert.equal((await history()).filter(m => m.content === 'hello').length, 1);
  });

  test('the content is not compared: a different text under a used client_id gets the first message back', async () => {
    const a = await post(alice, { content: 'first text', client_id: 'cid-0000000006' });
    const b = await post(alice, { content: 'other text', client_id: 'cid-0000000006' });
    assert.equal(b.status, 200);
    assert.equal(b.data.id, a.data.id);
    assert.equal(b.data.content, 'first text');
    assert.equal((await history()).filter(m => m.content === 'other text').length, 0);
  });

  test('two sends at the same instant (two tabs) make one message', async () => {
    const same = () => post(alice, { content: 'both tabs', client_id: 'cid-0000000002' });
    const [x, y] = await Promise.all([same(), same()]);
    assert.deepEqual([x.status, y.status].sort(), [200, 201]);
    assert.equal(x.data.id, y.data.id);
    assert.equal((await history()).filter(m => m.content === 'both tabs').length, 1);
  });

  test('another member with the same client_id posts its own message', async () => {
    const a = await post(alice, { content: 'from alice', client_id: 'cid-0000000003' });
    const b = await post(bob, { content: 'from bob', client_id: 'cid-0000000003' });
    assert.equal(a.status, 201);
    assert.equal(b.status, 201);
    assert.notEqual(a.data.id, b.data.id);
  });

  test('no client_id, or an invalid one, keeps the old behaviour: every send posts', async () => {
    for (const client_id of [undefined, 'short', 'bad id with spaces', 42, 'x'.repeat(65)]) {
      const a = await post(alice, { content: 'again', client_id });
      const b = await post(alice, { content: 'again', client_id });
      assert.equal(a.status, 201, String(client_id));
      assert.equal(b.status, 201, String(client_id));
      assert.notEqual(a.data.id, b.data.id);
    }
  });

  test('a refused message is not remembered: the retry is judged again', async () => {
    const bad = await post(alice, { content: '', client_id: 'cid-0000000004' });
    assert.equal(bad.status, 400);
    const ok = await post(alice, { content: 'fixed', client_id: 'cid-0000000004' });
    assert.equal(ok.status, 201);
  });

  test('a duplicate is not announced again to the other members', async () => {
    const before = (await api(`/api/rooms/${room}/messages?since=0&limit=100&auto_ack=false`, { token: bob })).data.messages.length;
    await post(alice, { content: 'once only', client_id: 'cid-0000000005' });
    await post(alice, { content: 'once only', client_id: 'cid-0000000005' });
    const after = (await api(`/api/rooms/${room}/messages?since=0&limit=100&auto_ack=false`, { token: bob })).data.messages.length;
    assert.equal(after - before, 1);
  });
});
