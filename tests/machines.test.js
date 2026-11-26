// Machines endpoint (src/services/machines.js) and the path routing of WebSocket upgrades (src/ws/upgrade.js),
// in process: a small HTTP server with the same wiring as src/index.js. The hub started for real: machines-hub.test.js.
import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import WebSocket from 'ws';
import { WebSocketServer } from 'ws';
import { tmpDir } from './tmp.js';
import { createMachines, parseMachinesFile } from '../src/services/machines.js';
import { routeUpgrades } from '../src/ws/upgrade.js';

const quiet = { info() {}, warn() {}, error() {}, debug() {} };
const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
const MACHINE_TOKEN = 'machine-token-' + crypto.randomBytes(16).toString('hex');
const OTHER_TOKEN = 'other-token-' + crypto.randomBytes(16).toString('hex');
const SERVICE_TOKEN = 'service-token-' + crypto.randomBytes(16).toString('hex');

const dir = tmpDir('machines-test-');
const file = path.join(dir, 'machines.json');
const writeMachines = (machines) => fs.writeFileSync(file, JSON.stringify({ machines }));

let server, machines, base, roomWss;

function open(pathname, token, { headers = {} } = {}) {
  return new Promise((resolve) => {
    const ws = new WebSocket(`ws://127.0.0.1:${server.address().port}${pathname}`, {
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...headers }
    });
    const inbox = [];
    const waiters = [];
    ws.on('message', (data, isBinary) => {
      const item = isBinary ? { binary: Buffer.from(data) } : JSON.parse(data.toString());
      if (item.t === 'hb' && pathname.startsWith('/machines/ws')) { ws.send(JSON.stringify(item)); return; }   // as a machine does
      inbox.push(item);
      for (const w of [...waiters]) if (w.pred(item)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(item); }
    });
    ws.next = (pred, ms = 3000) => {
      const hit = inbox.find(pred);
      if (hit) { inbox.splice(inbox.indexOf(hit), 1); return Promise.resolve(hit); }
      return new Promise((res, rej) => {
        const w = { pred, resolve: (x) => { clearTimeout(t); inbox.splice(inbox.indexOf(x), 1); res(x); } };
        const t = setTimeout(() => { waiters.splice(waiters.indexOf(w), 1); rej(new Error('timeout waiting for a frame')); }, ms);
        waiters.push(w);
      });
    };
    ws.inbox = inbox;
    ws.closed = new Promise((res) => ws.on('close', (code) => res(code)));
    ws.on('open', () => resolve({ ws, status: 101 }));
    ws.on('unexpected-response', (req, res) => resolve({ ws: null, status: res.statusCode }));
    ws.on('error', () => resolve({ ws: null, status: 0 }));
  });
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, ms = 3000) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (pred()) return true; await wait(20); }
  return false;
}

describe('WebSocket routing and machines', () => {
  before(async () => {
    writeMachines({ 'old-pc': { token_sha256: sha(MACHINE_TOKEN) }, 'gpu-box': { token_sha256: sha(OTHER_TOKEN), revoked: true } });
    machines = createMachines({ file, serviceToken: SERVICE_TOKEN, log: quiet, reloadMs: 100, heartbeatMs: 200, relayHighWater: 64 * 1024, relayLowWater: 16 * 1024 });
    server = http.createServer((req, res) => res.end('ok'));
    // The rooms endpoint, as src/ws/handler.js builds it (noServer)
    roomWss = new WebSocketServer({ noServer: true });
    roomWss.on('connection', (ws) => ws.send(JSON.stringify({ type: 'connected' })));
    routeUpgrades(server, {
      '/ws': (req, socket, head) => roomWss.handleUpgrade(req, socket, head, (ws) => roomWss.emit('connection', ws, req)),
      '/machines/ws': machines.handleUpgrade,
      '/machines/service': machines.handleUpgrade
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => { machines.close(); roomWss.close(); server.close(); });

  test('machines file: fingerprints only, bad entries reported without their value', () => {
    const r = parseMachinesFile(JSON.stringify({ machines: { ok: { token_sha256: 'a'.repeat(64) }, 'bad name!': { token_sha256: 'a'.repeat(64) }, short: { token_sha256: 'abc' } } }));
    assert.deepStrictEqual([...r.machines.keys()], ['ok']);
    assert.strictEqual(r.problems.length, 2);
    assert.ok(!r.problems.join(' ').includes('abc'));
    assert.strictEqual(parseMachinesFile('{').machines.size, 0);
  });

  test('/ws still works next to the machines endpoint, an unknown path gets 404', async () => {
    const room = await open('/ws?token=x');
    assert.strictEqual(room.status, 101);
    assert.strictEqual((await room.ws.next((m) => m.type === 'connected')).type, 'connected');
    room.ws.close();
    assert.strictEqual((await open('/nowhere', MACHINE_TOKEN)).status, 404);
  });

  test('a machine without token, with a wrong, revoked or URL token is refused before acceptance', async () => {
    assert.strictEqual((await open('/machines/ws')).status, 401);
    assert.strictEqual((await open('/machines/ws', 'x'.repeat(40))).status, 401);
    assert.strictEqual((await open('/machines/ws', OTHER_TOKEN)).status, 401);   // revoked
    assert.strictEqual((await open(`/machines/ws?token=${MACHINE_TOKEN}`)).status, 401);
    assert.strictEqual((await open('/machines/ws', SERVICE_TOKEN)).status, 401);   // the service token is not a machine's
    assert.strictEqual((await open('/machines/service', MACHINE_TOKEN)).status, 401);
    assert.strictEqual((await open('/machines/service')).status, 401);
  });

  test('relay between a machine and the service, presence busy then free', async () => {
    const svc = await open('/machines/service', SERVICE_TOKEN);
    assert.strictEqual(svc.status, 101);
    await svc.ws.next((m) => m.t === 'machines');
    const pc = await open('/machines/ws', MACHINE_TOKEN);
    assert.strictEqual(pc.status, 101);
    assert.strictEqual((await pc.ws.next((m) => m.t === 'welcome')).name, 'old-pc');
    await svc.ws.next((m) => m.t === 'machine_up' && m.machine === 'old-pc');

    pc.ws.send(JSON.stringify({ t: 'hello', version: 3, rendering: { ptts: '0.7.1' }, loaded: true }));
    const hello = await svc.ws.next((m) => m.t === 'hello');
    assert.strictEqual(hello.machine, 'old-pc');
    assert.strictEqual(hello.rendering.ptts, '0.7.1');

    svc.ws.send(JSON.stringify({ t: 'speak', machine: 'old-pc', id: 'job1-1', texts: ['Bonjour.'], voice: 'v', rate: 24000 }));
    const speak = await pc.ws.next((m) => m.t === 'speak');
    assert.strictEqual(speak.id, 'job1-1');
    assert.strictEqual(speak.machine, undefined);
    let p = machines.presence().machines.find((m) => m.name === 'old-pc');
    assert.strictEqual(p.connected, true);
    assert.strictEqual(p.busy, true);
    assert.strictEqual(p.announced.version, 3);

    const id = Buffer.from('job1-1');
    const pcm = crypto.randomBytes(61440);
    pc.ws.send(Buffer.concat([Buffer.from([id.length]), id, pcm]));
    const frame = (await svc.ws.next((m) => m.binary)).binary;
    const name = frame.subarray(1, 1 + frame[0]).toString();
    assert.strictEqual(name, 'old-pc');
    const rest = frame.subarray(1 + frame[0]);
    assert.strictEqual(rest.subarray(1, 1 + rest[0]).toString(), 'job1-1');
    assert.ok(rest.subarray(1 + rest[0]).equals(pcm));

    pc.ws.send(JSON.stringify({ t: 'done', id: 'job1-1' }));
    assert.strictEqual((await svc.ws.next((m) => m.t === 'done')).machine, 'old-pc');
    p = machines.presence().machines.find((m) => m.name === 'old-pc');
    assert.strictEqual(p.busy, false);
    assert.ok(await until(() => machines.presence().machines.find((m) => m.name === 'old-pc').rtt_ms.n > 0, 2000), 'heartbeat round trip measured');
    // The order to an absent machine comes back as machine_down
    svc.ws.send(JSON.stringify({ t: 'speak', machine: 'nobody', id: 'j2-1', texts: ['x'] }));
    assert.strictEqual((await svc.ws.next((m) => m.t === 'machine_down' && m.machine === 'nobody')).id, 'j2-1');

    pc.ws.close();
    await svc.ws.next((m) => m.t === 'machine_down' && m.machine === 'old-pc');
    svc.ws.close();
    await svc.ws.closed;
  });

  test('without a service, audio is dropped and the machine told to cancel', async () => {
    const pc = await open('/machines/ws', MACHINE_TOKEN);
    await pc.ws.next((m) => m.t === 'welcome');
    const id = Buffer.from('lost-1');
    pc.ws.send(Buffer.concat([Buffer.from([id.length]), id, Buffer.alloc(100)]));
    assert.strictEqual((await pc.ws.next((m) => m.t === 'cancel')).id, 'lost-1');
    pc.ws.close();
    await pc.ws.closed;
  });

  test('a service that stops reading pauses the machine relay (hub memory), nothing is lost once it reads again', async () => {
    const svc = await open('/machines/service', SERVICE_TOKEN);
    await svc.ws.next((m) => m.t === 'machines');
    const pc = await open('/machines/ws', MACHINE_TOKEN);
    await pc.ws.next((m) => m.t === 'welcome');
    svc.ws._socket.pause();   // the service no longer reads
    const id = Buffer.from('big-1');
    const frames = 300, size = 60000;   // 18 MB: more than the kernel buffers of a loopback socket
    for (let i = 0; i < frames; i++) pc.ws.send(Buffer.concat([Buffer.from([id.length]), id, Buffer.alloc(size, i)]));
    assert.ok(await until(() => machines.presence().machines.find((m) => m.name === 'old-pc').relay.pauses > 0, 5000), 'relay paused');
    svc.ws._socket.resume();
    assert.ok(await until(() => svc.ws.inbox.filter((m) => m.binary).length === frames, 10000), 'every frame arrives');
    pc.ws.close(); svc.ws.close();
    await pc.ws.closed; await svc.ws.closed;
  });

  test('a new service connection replaces the old one; a closed service cancels the machine job', async () => {
    const svc = await open('/machines/service', SERVICE_TOKEN);
    await svc.ws.next((m) => m.t === 'machines');
    const pc = await open('/machines/ws', MACHINE_TOKEN);
    await pc.ws.next((m) => m.t === 'welcome');
    svc.ws.send(JSON.stringify({ t: 'speak', machine: 'old-pc', id: 'j3-1', texts: ['x'] }));
    await pc.ws.next((m) => m.t === 'speak');
    const svc2 = await open('/machines/service', SERVICE_TOKEN);
    assert.strictEqual(await svc.ws.closed, 4000);
    assert.strictEqual((await pc.ws.next((m) => m.t === 'cancel')).id, 'j3-1', 'the old service\'s job is cancelled');
    assert.deepStrictEqual((await svc2.ws.next((m) => m.t === 'machines')).machines.map((m) => m.machine), ['old-pc']);
    await pc.ws.next((m) => m.t === 'hello_again');
    svc2.ws.send(JSON.stringify({ t: 'speak', machine: 'old-pc', id: 'j4-1', texts: ['x'] }));
    await pc.ws.next((m) => m.t === 'speak' && m.id === 'j4-1');
    svc2.ws.close();
    assert.strictEqual((await pc.ws.next((m) => m.t === 'cancel')).id, 'j4-1');
    pc.ws.close();
    await pc.ws.closed;
  });

  test('revoking the token in the settings file closes the live connection, no restart', async () => {
    const pc = await open('/machines/ws', MACHINE_TOKEN);
    await pc.ws.next((m) => m.t === 'welcome');
    await wait(20);
    writeMachines({ 'old-pc': { token_sha256: sha(MACHINE_TOKEN), revoked: true } });
    assert.strictEqual(await Promise.race([pc.ws.closed, wait(3000).then(() => 'still open')]), 4003);
    assert.strictEqual((await open('/machines/ws', MACHINE_TOKEN)).status, 401);
    writeMachines({ 'old-pc': { token_sha256: sha(MACHINE_TOKEN) } });   // and given back
    await wait(250);
    const again = await open('/machines/ws', MACHINE_TOKEN);
    assert.strictEqual(again.status, 101);
    again.ws.close();
    await again.ws.closed;
  });

  test('an unreadable or broken settings file refuses every machine, never throws, and is read again once fixed', async () => {
    let uncaught = null;
    const onUncaught = (e) => { uncaught = e; };
    process.on('uncaughtException', onUncaught);
    try {
      const pc = await open('/machines/ws', MACHINE_TOKEN);
      await pc.ws.next((m) => m.t === 'welcome');
      fs.writeFileSync(file + '.new', JSON.stringify({ machines: { 'old-pc': { token_sha256: sha(MACHINE_TOKEN) } } }), { mode: 0o000 });
      fs.renameSync(file + '.new', file);   // as if written by another user
      // a file with mode 0 stays readable for its owner on Windows (and for root): nothing to observe there
      const unreadable = process.getuid?.() === 0 || process.platform === 'win32' ? null : await Promise.race([pc.ws.closed, wait(3000).then(() => 'still open')]);
      if (unreadable !== null) assert.strictEqual(unreadable, 4003, 'live connection closed');
      if (unreadable !== null) assert.strictEqual((await open('/machines/ws', MACHINE_TOKEN)).status, 401);
      fs.rmSync(file); fs.mkdirSync(file);   // a folder instead of the file
      await wait(300);
      assert.strictEqual((await open('/machines/ws', MACHINE_TOKEN)).status, 401);
      assert.doesNotThrow(() => machines.caller(MACHINE_TOKEN));
      fs.rmSync(file, { recursive: true });
      fs.writeFileSync(file, '{"machines": {"old-pc": ');   // cut in the middle
      await wait(300);
      assert.strictEqual((await open('/machines/ws', MACHINE_TOKEN)).status, 401);
      writeMachines({ 'old-pc': { token_sha256: sha(MACHINE_TOKEN) } });
      await wait(300);
      const back = await open('/machines/ws', MACHINE_TOKEN);
      assert.strictEqual(back.status, 101, 'accepted again once the file is readable');
      back.ws.close(); await back.ws.closed;
      assert.strictEqual(uncaught, null, 'no exception left the machines endpoint');
    } finally { process.off('uncaughtException', onUncaught); }
  });

  test('a machine cannot send the service the hub\'s own messages', async () => {
    const svc = await open('/machines/service', SERVICE_TOKEN);
    await svc.ws.next((m) => m.t === 'machines');
    const pc = await open('/machines/ws', MACHINE_TOKEN);
    await pc.ws.next((m) => m.t === 'welcome');
    await svc.ws.next((m) => m.t === 'machine_up');
    for (const t of ['link_down', 'machines', 'machine_up', 'machine_down', 'speak']) pc.ws.send(JSON.stringify({ t, machines: [{ machine: 'ghost' }] }));
    pc.ws.send(JSON.stringify({ t: 'state', loaded: true }));
    const got = await svc.ws.next((m) => m.t === 'state');
    assert.strictEqual(got.machine, 'old-pc');
    assert.ok(!svc.ws.inbox.some((m) => ['link_down', 'machines', 'machine_up', 'machine_down', 'speak'].includes(m.t)), 'nothing else relayed');
    pc.ws.close(); svc.ws.close();
    await pc.ws.closed; await svc.ws.closed;
  });

  test('no frame, whatever its shape, from a machine or the service stops the hub', async () => {
    let uncaught = null;
    const onUncaught = (e) => { uncaught = e; };
    process.on('uncaughtException', onUncaught);
    try {
      const svc = await open('/machines/service', SERVICE_TOKEN);
      await svc.ws.next((m) => m.t === 'machines');
      const pc = await open('/machines/ws', MACHINE_TOKEN);
      await pc.ws.next((m) => m.t === 'welcome');
      svc.ws.send(JSON.stringify({ t: 'speak', machine: 'old-pc', id: 'j9-1', texts: ['x'] }));
      await pc.ws.next((m) => m.t === 'speak');
      const trap = { valueOf: 1, toString: 1 };
      const deep = '['.repeat(100000) + ']'.repeat(100000);
      const frames = [
        { t: 'hb', at: trap }, { t: 'hb', at: [1] }, { t: 'hb', at: 'x' }, { t: 'hb', at: 1e308 }, { t: 'hb', at: null },
        { t: 'done', id: trap }, { t: 'error', id: 'j9-1', kind: trap }, { t: 'error', id: trap, kind: trap },
        { t: 'hello', version: trap, rendering: trap, threads: [trap], platform: { toString: 'x' } },
        { t: 'state', loaded: trap, selftest: trap, stopping: trap }, { t: 'pong', n: trap },
        { t: trap }, { t: ['hb'] }, { t: 'hb', __proto__: { at: 1 } }, { toString: 1 }, [1, 2], 'text', 42, null, true,
        { t: 'x'.repeat(200000) }, { t: 'done', id: 'x'.repeat(200000) }
      ];
      for (const f of frames) pc.ws.send(JSON.stringify(f));
      for (const raw of ['{', '{"t":', 'null', '"', '\u0000', deep.slice(0, 250000), '{"t":"hb","at":' + '9'.repeat(1000) + '}']) pc.ws.send(raw);
      for (const b of [Buffer.alloc(0), Buffer.from([255]), Buffer.from([0]), Buffer.from([10, 1, 2]), crypto.randomBytes(200000)]) pc.ws.send(b);
      // the same from the service
      for (const f of [...frames, { t: 'speak', machine: 'old-pc', id: trap }, { t: 'cancel', machine: 'old-pc', id: trap },
        { t: 'speak', machine: trap }, { t: 'ping', machine: 'nobody', id: trap }, { t: 'ping', machine: 'x'.repeat(100000), id: 'y' }]) svc.ws.send(JSON.stringify(f));
      for (const raw of ['{', deep.slice(0, 250000)]) svc.ws.send(raw);
      svc.ws.send(crypto.randomBytes(1000));
      await wait(500);
      assert.strictEqual(uncaught, null, 'nothing escaped');
      // the hub still answers: presence, a frame relayed both ways, a new connection
      assert.strictEqual(machines.presence().machines.find((m) => m.name === 'old-pc').connected, true);
      pc.ws.send(JSON.stringify({ t: 'state', loaded: true }));
      await svc.ws.next((m) => m.t === 'state' && m.loaded === true);
      svc.ws.send(JSON.stringify({ t: 'ping', machine: 'old-pc', n: 1 }));
      await pc.ws.next((m) => m.t === 'ping');
      const room = await open('/ws?token=x');
      assert.strictEqual(room.status, 101);
      room.ws.close();
      pc.ws.close(); svc.ws.close();
      await pc.ws.closed; await svc.ws.closed;
    } finally { process.off('uncaughtException', onUncaught); }
  });

  test('presence lists known machines that are off, and logs no frame content', async () => {
    const lines = [];
    const spy = { info: (m, d) => lines.push(JSON.stringify([m, d])), warn: (m, d) => lines.push(JSON.stringify([m, d])), error() {}, debug() {} };
    const m2 = createMachines({ file, serviceToken: SERVICE_TOKEN, log: spy, reloadMs: 100 });
    const s2 = http.createServer();
    routeUpgrades(s2, { '/machines/ws': m2.handleUpgrade, '/machines/service': m2.handleUpgrade });
    await new Promise((r) => s2.listen(0, '127.0.0.1', r));
    const url = (p) => `ws://127.0.0.1:${s2.address().port}${p}`;
    const svc = new WebSocket(url('/machines/service'), { headers: { Authorization: `Bearer ${SERVICE_TOKEN}` } });
    await new Promise((r) => svc.on('open', r));
    const pc = new WebSocket(url('/machines/ws'), { headers: { Authorization: `Bearer ${MACHINE_TOKEN}` } });
    const got = new Promise((r) => pc.on('message', (d) => { if (JSON.parse(d).t === 'speak') r(); }));
    await new Promise((r) => pc.on('open', r));
    await until(() => m2.presence().machines.some((m) => m.connected));
    svc.send(JSON.stringify({ t: 'speak', machine: 'old-pc', id: 'j5-1', texts: ['Texte secret du message'], voice: 'v' }));
    await got;
    pc.send(JSON.stringify({ t: 'error', id: 'j5-1', kind: 'ValueError' }));
    await wait(100);
    pc.close(); svc.close();
    await until(() => !m2.presence().machines.find((m) => m.name === 'old-pc').connected);
    const off = m2.presence().machines.find((m) => m.name === 'old-pc');
    assert.strictEqual(off.known, true);
    assert.strictEqual(off.connected, false);
    assert.ok(off.last_close);
    assert.ok(lines.some((l) => l.includes('Machine job sent')));
    assert.ok(!lines.join('\n').includes('secret'), 'no text in the journal');
    assert.ok(!lines.join('\n').includes(MACHINE_TOKEN.slice(0, 20)), 'no token in the journal');
    m2.close(); s2.close();
  });
});
