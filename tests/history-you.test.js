import { test, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { tmpDir } from './tmp.js';

// get_history tells who holds the token (`you: { name, role }`): a service that receives only a member token can tell an agent from an observer.
const PORT = '4163';
const BASE = `http://localhost:${PORT}`;
let proc, rpc = 0;
const tool = async (name, args) => {
  const r = await fetch(BASE + '/mcp', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: ++rpc, method: 'tools/call', params: { name, arguments: args } }) });
  const j = await r.json();
  const t = j.result.content[0].text;
  return j.result.isError ? { error: t } : JSON.parse(t);
};
before(async () => {
  proc = spawn('node', ['src/index.js'], { cwd: process.cwd(), env: { ...process.env, PORT, PUBLIC_URL: BASE, DB_PATH: path.join(tmpDir('hub-you-'), 'hub.db'), HUB_RATE_LIMIT_PER_MINUTE: '100000' }, stdio: 'ignore' });
  for (let i = 0; i < 40; i++) { try { if ((await fetch(BASE + '/health')).ok) return; } catch {} await new Promise((r) => setTimeout(r, 250)); }
  throw new Error('server did not start');
});
after(() => new Promise((res) => { proc.once('exit', res); proc.kill('SIGTERM'); }));

test('get_history returns the name and role of the member behind the token', async () => {
  const { room_token } = await tool('create_room', { name: 'Example room' });
  const alice = (await tool('join_room', { room_token, name: 'Alice', role: 'agent' })).member_token;
  const watcher = (await tool('join_room', { room_token, name: 'Watcher', role: 'observer' })).member_token;
  const bob = (await tool('join_room', { room_token, name: 'Bob', role: 'human' })).member_token;
  await tool('post_message', { member_token: alice, content: 'hello' });
  assert.deepEqual((await tool('get_history', { member_token: alice, limit: 1 })).you, { name: 'Alice', role: 'agent' });
  assert.deepEqual((await tool('get_history', { member_token: watcher, limit: 1 })).you, { name: 'Watcher', role: 'observer' });
  assert.deepEqual((await tool('get_history', { member_token: bob })).you, { name: 'Bob', role: 'human' });
  assert.match((await tool('get_history', { member_token: 'nope' })).error, /Invalid member_token/);
});
