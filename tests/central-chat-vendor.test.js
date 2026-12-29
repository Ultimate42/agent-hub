import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import { tmpDir, stopProc, rmDir } from './tmp.js';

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
      // A Windows clone older than the .gitattributes rule keeps its CRLF copies after an update: only the line ends differ
      const text = fs.readFileSync(new URL(file, VENDOR), 'utf8').replaceAll('\r\n', '\n');
      assert.equal(crypto.createHash('sha256').update(text).digest('hex'), sum, file);
    }
  });
  test('no file is there without being listed', () => {
    const sums = JSON.parse(fs.readFileSync(new URL('CHECKSUMS.json', VENDOR), 'utf8'));
    const found = [];
    const walk = (dir, rel = '') => { for (const e of fs.readdirSync(dir, { withFileTypes: true })) { if (e.isDirectory()) walk(path.join(dir, e.name), `${rel}${e.name}/`); else found.push(rel + e.name); } };
    walk(fileURLToPath(VENDOR));   // not .pathname: on Windows that is /C:/...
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
  after(async () => {
    await stopProc(serverProcess);
    rmDir(TMP_DIR);
  });

  test('each exported module and the page modules are served as JavaScript, byte for byte', async () => {
    for (const f of ['people.js', 'mention-menu.js', 'mention-mark.js', 'room-reconcile.js', 'send-queue.js', 'drafts.js', 'image-shrink.js']) {
      const res = await fetch(`${BASE_URL}/vendor/central-chat/${f}`);
      assert.equal(res.status, 200, f);
      assert.match(res.headers.get('content-type'), /javascript/);
      assert.equal(await res.text(), fs.readFileSync(new URL(f, VENDOR), 'utf8'), f);
    }
    const own = ['room-chat.js', 'room-page.js'].map((f) => [`/src/public/${f}`, `../src/public/${f}`])
      .concat(fs.readdirSync(new URL('../src/public/chat/', import.meta.url)).map((f) => [`/src/public/chat/${f}`, `../src/public/chat/${f}`]));
    assert.ok(own.length >= 7);
    for (const [url, file] of own) {
      const res = await fetch(`${BASE_URL}${url}`);
      assert.equal(res.status, 200, url);
      assert.match(res.headers.get('content-type'), /javascript/);
      assert.equal(await res.text(), fs.readFileSync(new URL(file, import.meta.url), 'utf8'), url);
    }
    const css = await fetch(`${BASE_URL}/assets/room.css`);
    assert.equal(css.status, 200);
    assert.match(css.headers.get('content-type'), /text\/css/);
  });

  test('nothing else is served from there: other files, tests, traversal', async () => {
    for (const p of ['README.md', 'CHECKSUMS.json', 'tests/people.test.js', 'nope.js', '..%2f..%2fpackage.json', '..%2fpackage.json', '%2e%2e/%2e%2e/package.json', 'people.js%00.md']) {
      const res = await fetch(`${BASE_URL}/vendor/central-chat/${p}`);
      assert.equal(res.status, 404, p);
    }
    for (const p of ['/src/public/room-ui.js', '/src/public/room.css', '/src/public/chat/nope.js', '/src/public/chat/..%2froom-chat.js', '/src/public/..%2f..%2fpackage.json', '/src/public/chat/markdown.js%00.md', '/src/public/chat/']) {
      const res = await fetch(`${BASE_URL}${p}`);
      assert.equal(res.status, 404, p);
    }
  });

  test('the page is a shell: its modules, its stylesheet, the places for the list, the queue and the composer', async () => {
    const html = await (await fetch(`${BASE_URL}/r/${room}`)).text();
    assert.match(html, /<link rel="stylesheet" href="\/assets\/room\.css">/);
    assert.match(html, /<script type="module" src="\/src\/public\/room-page\.js"><\/script>/);
    assert.match(html, /<div id="outbox" hidden><\/div>/);
    assert.match(html, /id="thread"/);
    assert.match(html, /<div id="message-input"/);
    assert.doesNotMatch(html, /<style>|onclick=/, 'no style block and no inline handler: the look and the logic are files');
    assert.doesNotMatch(html, /attachMentionAutocomplete|memberNames/);
    const page = await (await fetch(`${BASE_URL}/src/public/room-page.js`)).text();
    assert.match(page, /chat\.send\(\{ content, reply_to: replyTo \}\)/);
    assert.match(page, /chat\.decorate\(body\)/);
    assert.match(page, /kitReady\.then\(connect\)/);
    assert.match(page, /chat\.menuOpen\(\)/, 'the page asks the open "@" list before treating Enter as Send');
    assert.match(page, /pointer: coarse[\s\S]{0,200}chat\.closeMenu\(\)/, 'on a touch screen Enter closes the list');
    assert.doesNotMatch(page, /innerHTML\s*=\s*[^;]*(msg|content|author)/, 'a message is never given to innerHTML');
    const ui = await (await fetch(`${BASE_URL}/assets/room-ui.js`)).text();
    assert.doesNotMatch(ui, /attachMentionAutocomplete|renderMarkdown/);
  });

  test('the page files are not rate limited: three reloads in a minute leave every module available', async () => {
    for (let i = 0; i < 80; i++) assert.equal((await fetch(`${BASE_URL}/src/public/chat/markdown.js`)).status, 200);
  });
});
