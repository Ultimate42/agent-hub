import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { tmpDir } from './tmp.js';

// vendor/central-chat is generated (see its README): nothing edits it by hand, the server serves exactly its modules, and the room
// page loads them and no other completion code.
const VENDOR = new URL('../vendor/central-chat/', import.meta.url);
const PORT = '4201';
const BASE_URL = `http://localhost:${PORT}`;
const TMP_DIR = tmpDir('hub-vendor-');
let serverProcess, room;

describe('vendor/central-chat is the generated copy', () => {
  test('every file matches CHECKSUMS.json (a hand edit would be lost at the next export)', () => {
    const sums = JSON.parse(fs.readFileSync(new URL('CHECKSUMS.json', VENDOR), 'utf8'));
    assert.ok(Object.keys(sums).length >= 8);
    for (const [file, sum] of Object.entries(sums)) {
      assert.equal(crypto.createHash('sha256').update(fs.readFileSync(new URL(file, VENDOR))).digest('hex'), sum, file);
    }
  });
  test('no file is there without being listed', () => {
    const sums = JSON.parse(fs.readFileSync(new URL('CHECKSUMS.json', VENDOR), 'utf8'));
    const found = [];
    const walk = (dir, rel = '') => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}${e.name}/`); else found.push(rel + e.name); } };
    walk(VENDOR.pathname);
    const extra = found.filter(f => !(f in sums) && f !== 'CHECKSUMS.json' && f !== '.chat-kit-export.json');
    assert.deepEqual(extra, []);
  });
});

describe('The room page and the shared chat modules', () => {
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
    room = (await (await fetch(`${BASE_URL}/api/rooms`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name: 'Demo' }) })).json()).room_token;
  });
  after(() => {
    serverProcess?.kill('SIGTERM');
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  test('each exported module and the page glue are served as JavaScript, byte for byte', async () => {
    for (const f of ['people.js', 'mention-menu.js', 'mention-mark.js', 'room-reconcile.js', 'send-queue.js']) {
      const res = await fetch(`${BASE_URL}/vendor/central-chat/${f}`);
      assert.equal(res.status, 200, f);
      assert.match(res.headers.get('content-type'), /javascript/);
      assert.equal(await res.text(), fs.readFileSync(new URL(f, VENDOR), 'utf8'), f);
    }
    const glue = await fetch(`${BASE_URL}/src/public/room-chat.js`);
    assert.equal(glue.status, 200);
    assert.equal(await glue.text(), fs.readFileSync(new URL('../src/public/room-chat.js', import.meta.url), 'utf8'));
  });

  test('nothing else is served from there: other files, tests, traversal', async () => {
    for (const p of ['README.md', 'CHECKSUMS.json', 'tests/people.test.js', 'nope.js', '..%2f..%2fpackage.json', '..%2fpackage.json', '%2e%2e/%2e%2e/package.json', 'people.js%00.md']) {
      const res = await fetch(`${BASE_URL}/vendor/central-chat/${p}`);
      assert.equal(res.status, 404, p);
    }
  });

  test('the page loads the glue and has the places for the queue; the old completion code is gone', async () => {
    const html = await (await fetch(`${BASE_URL}/r/${room}`)).text();
    assert.match(html, /import\('\/src\/public\/room-chat\.js'\)/);
    assert.match(html, /<div id="outbox" hidden><\/div>/);
    assert.match(html, /chat\.send\(\{ content, reply_to: replyTo \}\)/);
    assert.match(html, /chat\.decorate\(bodyEl\)/);
    assert.match(html, /kitReady\.then\(connect\)/);
    assert.match(html, /chat\.menuOpen\(\)/, 'the page asks the open "@" list before treating Enter as Send');
    assert.match(html, /pointer: coarse[\s\S]{0,80}chat\.closeMenu\(\)/, 'on a touch screen Enter closes the list and sends');
    assert.doesNotMatch(html, /attachMentionAutocomplete|mention-menu\b|memberNames/);
    const ui = await (await fetch(`${BASE_URL}/assets/room-ui.js`)).text();
    assert.doesNotMatch(ui, /attachMentionAutocomplete/);
  });
});
