// The machines endpoint inside the real hub (src/index.js): routing next to /ws, presence and release routes.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import WebSocket from 'ws';
import { tmpDir, stopProc } from './tmp.js';

const PORT = '4187';
const BASE = `http://127.0.0.1:${PORT}`;
const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
const MACHINE = 'm-' + crypto.randomBytes(20).toString('hex');
const SERVICE = 's-' + crypto.randomBytes(20).toString('hex');
const ADMIN = 'a-' + crypto.randomBytes(20).toString('hex');
const dir = tmpDir('machines-hub-');
const releaseDir = path.join(dir, 'release');
let proc;

function upgrade(p, token) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${PORT}${p}`, token ? { headers: { Authorization: `Bearer ${token}` } } : {});
    ws.on('open', () => resolve({ status: 101, ws }));
    ws.on('unexpected-response', (req, res) => resolve({ status: res.statusCode }));
    ws.on('error', () => resolve({ status: 0 }));
  });
}
const get = (p, token) => fetch(BASE + p, { headers: token ? { Authorization: `Bearer ${token}` } : {} });

describe('machines in the real hub', () => {
  before(async () => {
    fs.writeFileSync(path.join(dir, 'machines.json'), JSON.stringify({ machines: { 'old-pc': { token_sha256: sha(MACHINE) } } }));
    proc = spawn('node', ['src/index.js'], {
      cwd: process.cwd(), stdio: 'pipe',
      env: { ...process.env, PORT, HOST: '127.0.0.1', PUBLIC_URL: BASE, DB_PATH: path.join(dir, 'hub.db'), HUB_MACHINES_FILE: path.join(dir, 'machines.json'), HUB_MACHINE_SERVICE_TOKEN: SERVICE, HUB_REUSE_ADMIN_TOKEN: ADMIN, HUB_VOICE_WORKER_DIR: releaseDir }
    });
    proc.stdout.on('data', () => {}); proc.stderr.on('data', () => {});
    for (let i = 0; i < 60; i++) { try { if ((await fetch(BASE + '/health')).ok) return; } catch {} await new Promise((r) => setTimeout(r, 250)); }
    throw new Error('hub did not start');
  });
  after(() => stopProc(proc));

  test('/ws is still answered by the rooms handler; the machines endpoint and a 404 sit next to it', async () => {
    const room = new WebSocket(`ws://127.0.0.1:${PORT}/ws?token=not-a-member-token`);
    const code = await new Promise((r) => room.on('close', (c) => r(c)));
    assert.strictEqual(code, 4003);   // "Invalid token" from src/ws/handler.js: the upgrade reached it
    assert.strictEqual((await upgrade('/elsewhere', MACHINE)).status, 404);
    assert.strictEqual((await upgrade('/machines/ws')).status, 401);
    const ok = await upgrade('/machines/ws', MACHINE);
    assert.strictEqual(ok.status, 101);
    const svc = await upgrade('/machines/service', SERVICE);
    assert.strictEqual(svc.status, 101);
    const r = await get('/api/machines', SERVICE);
    assert.strictEqual(r.status, 200);
    const p = await r.json();
    assert.strictEqual(p.service.connected, true);
    assert.strictEqual(p.machines.find((m) => m.name === 'old-pc').connected, true);
    assert.strictEqual((await get('/api/machines', MACHINE)).status, 401);   // a machine does not read the others
    assert.strictEqual((await get('/api/machines', ADMIN)).status, 200);
    assert.strictEqual((await get('/api/machines')).status, 401);
    ok.ws.close(); svc.ws.close();
  });

  test('release: 404 before publication, then served as published to a machine token only', async () => {
    assert.strictEqual((await get('/api/machines/worker/release', MACHINE)).status, 404);
    fs.mkdirSync(releaseDir, { recursive: true });
    fs.writeFileSync(path.join(releaseDir, 'voice_worker.py'), 'print(1)\n');
    fs.writeFileSync(path.join(releaseDir, 'secret.txt'), 'not listed');
    const release = JSON.stringify({ version: 2, files: [{ name: 'voice_worker.py', sha256: 'x', size: 9 }] });
    fs.writeFileSync(path.join(releaseDir, 'release.json'), release);
    fs.writeFileSync(path.join(releaseDir, 'release.json.sig'), 'c2lnbmF0dXJl\n');
    assert.strictEqual((await get('/api/machines/worker/release')).status, 401);
    const r = await get('/api/machines/worker/release', MACHINE);
    assert.strictEqual(r.status, 200);
    const j = await r.json();
    assert.strictEqual(j.release, release);
    assert.strictEqual(j.signature, 'c2lnbmF0dXJl');
    const f = await get('/api/machines/worker/files/voice_worker.py', MACHINE);
    assert.strictEqual(await f.text(), 'print(1)\n');
    assert.strictEqual((await get('/api/machines/worker/files/secret.txt', MACHINE)).status, 404);
    assert.strictEqual((await get('/api/machines/worker/files/..%2Fmachines.json', MACHINE)).status, 404);
  });
});
