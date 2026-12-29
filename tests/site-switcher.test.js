// The optional button to the other sites of a deployment (HUB_SITES_SCRIPT, src/services/site-switcher.js)
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { stopProc, tmpDir } from './tmp.js';

const root = path.resolve(import.meta.dirname, '..');
const GOOD = "customElements.define('team-sites', class extends HTMLElement {});";
const CSP = "connect-src 'self' wss: ws: blob: data:";
let answer = GOOD;
let status = 200;
let asked = 0;
let sites;
let sitesUrl;

before(async () => {
  sites = http.createServer((req, res) => { asked++; res.writeHead(status).end(answer); });
  await new Promise((resolve) => sites.listen(0, '127.0.0.1', resolve));
  sitesUrl = `http://127.0.0.1:${sites.address().port}/sites.js`;
});
after(() => sites.close());

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
});

/** Runs a hub with these variables on this data folder, gives its reader to `use`, then stops it */
async function withHub(dir, env, use) {
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const proc = spawn('node', ['src/index.js'], { cwd: root, stdio: 'ignore', env: {
    PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, PORT: String(port), HOST: '127.0.0.1', HUB_DATA_DIR: dir, ...env } });
  try {
    for (let i = 0; ; i++) {
      try { if ((await fetch(base + '/health')).ok) break; } catch { /* starting */ }
      if (i > 100) throw new Error('the hub did not start');
      await new Promise((r) => setTimeout(r, 100));
    }
    const room = await (await fetch(base + '/api/rooms', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"name":"Sites"}' })).json();
    const read = async (url) => { const r = await fetch(base + url); return { text: await r.text(), csp: r.headers.get('content-security-policy') }; };
    await use({ read, roomPage: () => read(`/r/${room.room_token}`) });
  } finally { await stopProc(proc); }
}
async function until(check) {
  for (let i = 0; i < 50; i++) { if (await check()) return; await new Promise((r) => setTimeout(r, 100)); }
  assert.fail('waited 5 s for nothing');
}

test('not set: no button, no script, the same Content-Security-Policy, even with the other variables', async () => {
  await withHub(tmpDir('sites-off-'), { HUB_SITES_KEY: 'chat', HUB_SITES_CONNECT: 'https://app.example.com' }, async ({ read, roomPage }) => {
    for (const page of [await read('/'), await roomPage()]) {
      assert.doesNotMatch(page.text, /sites/);
      assert.ok(page.csp.endsWith(CSP), page.csp);
    }
    assert.equal((await read('/assets/sites.js')).text, '');
  });
});

test('set: the button is on both pages, and the last copy stays when the other server is wrong or down', async () => {
  const dir = tmpDir('sites-on-');
  const env = { HUB_SITES_SCRIPT: sitesUrl, HUB_SITES_KEY: 'chat"><b>', HUB_SITES_CONNECT: "https://app.example.com http://*.example.com:* wss://live.example.com:8443 x; 'none'" };
  const shown = async ({ read, roomPage }) => {
    for (const page of [await read('/'), await roomPage()]) {
      assert.match(page.text, /<script src="\/assets\/sites\.js"><\/script>/);
      assert.match(page.text, /<header class="topbar"[^>]*>\s*<team-sites site="chatb" compact><a href="\/">Agent Hub<\/a><\/team-sites>/);
      assert.ok(page.csp.endsWith(CSP + ' https://app.example.com http://*.example.com:* wss://live.example.com:8443'), page.csp);
    }
    assert.equal((await read('/assets/sites.js')).text, GOOD);
  };
  await withHub(dir, env, async (hub) => {
    await until(async () => (await hub.read('/assets/sites.js')).text);
    await shown(hub);
    assert.equal(asked, 1); // at most once a minute, however many pages are read
  });
  assert.equal(fs.readFileSync(path.join(dir, 'sites.js'), 'utf8'), GOOD);

  status = 502; answer = GOOD + '// error page';
  await withHub(dir, env, async (hub) => { await until(() => asked === 2); await shown(hub); });
  status = 200; answer = '<html>login</html>';
  await withHub(dir, env, async (hub) => { await until(() => asked === 3); await shown(hub); });
  await withHub(dir, { ...env, HUB_SITES_SCRIPT: `http://127.0.0.1:${await freePort()}/sites.js` }, shown);
  assert.equal(fs.readFileSync(path.join(dir, 'sites.js'), 'utf8'), GOOD);
});

test('no copy yet and an answer that is not the script: the pages have no button', async () => {
  answer = '<html>login</html>';
  const before = asked;
  await withHub(tmpDir('sites-none-'), { HUB_SITES_SCRIPT: sitesUrl }, async ({ read, roomPage }) => {
    await until(() => asked > before);
    for (const page of [await read('/'), await roomPage()]) assert.doesNotMatch(page.text, /sites/);
    assert.equal((await read('/assets/sites.js')).text, '');
  });
});
