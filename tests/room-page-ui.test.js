import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { tmpDir } from './tmp.js';

// The room page in a real Chromium, on a phone (390 px) and on a computer (1280 px): Markdown is drawn (list, table, code with its Copy
// button, link), a message with tags and a javascript: link stays text and runs nothing, a picture and a file are drawn, answer buttons
// answer as a reply and freeze, reactions and the picker work, and the page never scrolls sideways. Skipped without Playwright
// (PLAYWRIGHT_DIR=/path/to/node_modules/playwright, PLAYWRIGHT_BROWSERS_PATH if the browsers live elsewhere). CAPS_DIR=<folder> saves screenshots.
let pw = null;
try { pw = await import(`${process.env.PLAYWRIGHT_DIR || '/tmp/pw/node_modules/playwright'}/index.mjs`); } catch { /* skipped below */ }

const PORT = '4203';
const BASE = `http://localhost:${PORT}`;
const TMP_DIR = tmpDir('hub-page-ui-');
const CAPS = process.env.CAPS_DIR || '';
if (CAPS) fs.mkdirSync(CAPS, { recursive: true });

async function api(p, { method = 'GET', token, body, raw, type } = {}) {
  const res = await fetch(BASE + p, { method, headers: { ...(raw ? { 'Content-Type': type } : { 'Content-Type': 'application/json' }), ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: raw ?? (body === undefined ? undefined : JSON.stringify(body)) });
  return { status: res.status, data: await res.json() };
}
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

describe('Room page: what a person sees (real browser)', { skip: !pw && 'Playwright absent' }, () => {
  let server, room, alice, planner, browser, ctx, page, alerts, planId, askId;
  const shot = (name) => (CAPS ? page.screenshot({ path: path.join(CAPS, `${name}.png`) }) : null);

  before(async () => {
    server = spawn('node', ['src/index.js'], { cwd: process.cwd(), env: { ...process.env, PORT, PUBLIC_URL: BASE, DB_PATH: path.join(TMP_DIR, 'hub.db'), HUB_DATA_DIR: TMP_DIR }, stdio: 'ignore' });
    for (let i = 0; i < 40; i++) { try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 250)); }
    room = (await api('/api/rooms', { method: 'POST', body: { name: 'Demo room' } })).data.room_token;
    const join = async (name, role) => (await api(`/api/rooms/${room}/join`, { method: 'POST', body: { name, role } })).data.member_token;
    alice = await join('Alice', 'human'); planner = await join('Planner', 'agent');
    const say = async (token, content, extra = {}) => (await api(`/api/rooms/${room}/messages`, { method: 'POST', token, body: { content, ...extra } })).data;
    planId = (await say(planner, '## Plan\n\n1. Order the wood\n2. Check [the plan](https://example.com/plan)\n\n| Item | Cost |\n|---|---|\n| Wood | 120 |\n\n```js\nconst n = 3;\n```\n\nSee https://example.com/guide.')).id;
    const up = (await api(`/api/rooms/${room}/files?filename=site.png`, { method: 'POST', token: planner, raw: PIXEL, type: 'image/png' })).data;
    const doc = (await api(`/api/rooms/${room}/files?filename=quote.pdf`, { method: 'POST', token: planner, raw: Buffer.from('%PDF-1.4 test'), type: 'application/pdf' })).data;
    await say(planner, 'The site this morning', { attachments: [up.id, doc.id] });
    await say(planner, "<script>window.__pwned = 1</script> <img src=x onerror=\"window.__pwned = 2\"> [click](javascript:window.__pwned=3) **still bold**");
    askId = (await say(planner, 'Which day for the visit?', { buttons: ['Monday', 'Tuesday', { label: 'I will write', kind: 'write' }] })).id;

    browser = await pw.chromium.launch();
    ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    await ctx.addInitScript(([r, t]) => { localStorage.setItem(`agent-hub-token-${r}`, t); localStorage.setItem(`agent-hub-name-${r}`, 'Alice'); }, [room, alice]);
    page = await ctx.newPage();
    alerts = 0;
    page.on('dialog', (d) => { alerts++; d.dismiss(); });
    await page.goto(`${BASE}/r/${room}`);
    await page.waitForSelector(`#msg-${askId} .answers`);
  });
  after(async () => {
    await browser?.close();
    server?.kill('SIGTERM');
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  test('Markdown is drawn: heading, numbered list, link, table, code block with its Copy button, bare link', async () => {
    const m = page.locator(`#msg-${planId}`);
    assert.equal(await m.locator('.md-h1, .md-h2').count(), 1);
    assert.equal(await m.locator('ol li').count(), 2);
    assert.equal(await m.locator('a[href="https://example.com/plan"]').count(), 1);
    assert.equal(await m.locator('a[href="https://example.com/guide"]').count(), 1);
    assert.equal(await m.locator('.md-table th').count(), 2);
    assert.equal(await m.locator('.md-code pre').innerText(), 'const n = 3;');
    assert.equal(await m.locator('.md-code-copy').count(), 1);
    assert.ok(!(await m.innerText()).includes('**') && !(await m.innerText()).includes('##'), 'no Markdown marker is left on the screen');
    await page.evaluate((id) => document.getElementById('msg-' + id).scrollIntoView(), planId);
    await shot('p1-markdown-390');
  });

  test('a picture and a file are drawn; the picture opens in the viewer', async () => {
    assert.equal(await page.locator('.att-pic img').count(), 1);
    assert.equal(await page.locator('.att-file .att-name', { hasText: 'quote.pdf' }).count(), 1);
    assert.equal(await page.locator('.att-file .att-badge', { hasText: 'PDF' }).count(), 1);
    await page.locator('.att-pic').first().tap();
    await page.waitForSelector('#lightbox.open');
    await shot('p2-viewer-390');
    await page.keyboard.press('Escape');
    await page.waitForSelector('#lightbox.open', { state: 'detached' });
  });

  test('a message with tags, an event handler and a javascript: link: only text, nothing runs', async () => {
    const body = page.locator('.msg', { hasText: 'still bold' }).locator('.body');
    assert.equal(await body.locator('script, img, iframe, a').count(), 0);
    assert.ok((await body.innerText()).includes('<script>window.__pwned = 1</script>'));
    assert.ok((await body.innerText()).includes('[click](javascript:window.__pwned=3)'));
    assert.equal(await body.locator('strong', { hasText: 'still bold' }).count(), 1);
    assert.equal(await page.evaluate(() => window.__pwned), undefined);
    assert.equal(alerts, 0);
  });

  test('answer buttons: a tap replies with the label, the buttons freeze on it, the block is not shown', async () => {
    const m = page.locator(`#msg-${askId}`);
    assert.ok(!(await m.innerText()).includes('central'), 'the ```central block stays hidden');
    assert.equal(await m.locator('.answer').count(), 3);
    await m.locator('.answer', { hasText: 'Tuesday' }).tap();
    await m.locator('.answers.answered .answer.chosen', { hasText: 'Tuesday' }).waitFor();
    const mine = (await api(`/api/rooms/${room}/messages?mode=recent&limit=50`, { token: alice })).data.messages.filter((x) => x.author === 'Alice' && x.reply_to === askId);
    assert.deepEqual(mine.map((x) => x.content), ['Tuesday']);
    await shot('p3-answered-390');
  });

  test('reactions: the picker adds mine, a tap on the pill removes it', async () => {
    await page.locator(`#msg-${planId}`).scrollIntoViewIfNeeded();
    await page.locator(`#msg-${planId} .bubble`).tap();
    await page.locator(`#msg-${planId} [data-act="picker"]`).tap();
    await page.locator(`#msg-${planId} [data-pick="👍"]`).tap();
    await page.locator(`#msg-${planId} .reaction.mine`).waitFor();
    await page.locator(`#msg-${planId} .reaction.mine`).tap();
    await page.locator(`#msg-${planId} .reaction`).waitFor({ state: 'detached' });
  });

  test('390 px and 1280 px: the page never scrolls sideways, the composer stays on the screen', async () => {
    for (const [w, h] of [[390, 844], [390, 500], [1280, 800]]) {
      await page.setViewportSize({ width: w, height: h });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), 0, `${w}x${h}`);
      const box = await page.locator('#message-input').boundingBox();
      assert.ok(box.y >= 0 && box.y + box.height <= h, `composer visible at ${w}x${h}`);
      assert.equal(await page.evaluate(() => { const l = document.getElementById('messages'); return l.scrollWidth - l.clientWidth; }), 0, `list ${w}x${h}`);
    }
    await shot('p4-desktop-1280');
  });
});
