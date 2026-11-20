import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { tmpDir } from './tmp.js';

// The room page in a real Chromium (phone 390x844, then 390x500 with the keyboard open): "@" offers the members, a mention is
// coloured by the member it names, and a message written with the network cut leaves once, by itself, when it is back (also when
// the answer to the first try is lost). Skipped without Playwright (PLAYWRIGHT_DIR=/path/to/node_modules/playwright, and
// PLAYWRIGHT_BROWSERS_PATH if the browsers live elsewhere). CAPS_DIR=<folder> also saves screenshots.
let pw = null;
try { pw = await import(`${process.env.PLAYWRIGHT_DIR || '/tmp/pw/node_modules/playwright'}/index.mjs`); } catch { /* skipped below */ }

const PORT = '4202';
const BASE = `http://localhost:${PORT}`;
const TMP_DIR = tmpDir('hub-chat-ui-');
const CAPS = process.env.CAPS_DIR || '';
if (CAPS) fs.mkdirSync(CAPS, { recursive: true });

async function api(p, { method = 'GET', token, body } = {}) {
  const res = await fetch(BASE + p, { method, headers: { 'Content-Type': 'application/json', ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: res.status, data: await res.json() };
}

describe('Room page: "@" completion, coloured mentions, send queue (real browser)', { skip: !pw && 'Playwright absent' }, () => {
  let server, room, alice, bob, carol, browser, ctx, page;
  const shot = (name) => (CAPS ? page.screenshot({ path: path.join(CAPS, `${name}.png`) }) : null);
  const mine = async (text) => (await api(`/api/rooms/${room}/messages?mode=recent&limit=100`, { token: alice })).data.messages.filter((m) => m.content === text);
  const field = () => page.locator('#message-input');

  before(async () => {
    server = spawn('node', ['src/index.js'], { cwd: process.cwd(), env: { ...process.env, PORT, PUBLIC_URL: BASE, DB_PATH: path.join(TMP_DIR, 'hub.db'), HUB_DATA_DIR: TMP_DIR }, stdio: 'ignore' });
    for (let i = 0; i < 40; i++) { try { if ((await fetch(`${BASE}/health`)).ok) break; } catch { /* starting */ } await new Promise((r) => setTimeout(r, 250)); }
    room = (await api('/api/rooms', { method: 'POST', body: { name: 'Demo room' } })).data.room_token;
    const join = async (name, role) => (await api(`/api/rooms/${room}/join`, { method: 'POST', body: { name, role } })).data.member_token;
    alice = await join('Alice', 'human'); bob = await join('Bob', 'agent'); carol = await join('Carol', 'agent');
    await api(`/api/rooms/${room}/messages`, { method: 'POST', token: bob, body: { content: 'Hi @Alice, the report is ready. @Carol can you review it? Not a mention: bob@example.com' } });
    await api(`/api/rooms/${room}/messages`, { method: 'POST', token: carol, body: { content: 'On it, @Bob. `@Alice` stays code.' } });

    browser = await pw.chromium.launch();
    ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 2 });
    await ctx.addInitScript(([r, t]) => { localStorage.setItem(`agent-hub-token-${r}`, t); localStorage.setItem(`agent-hub-name-${r}`, 'Alice'); }, [room, alice]);
    page = await ctx.newPage();
    await page.goto(`${BASE}/r/${room}`);
    await page.waitForSelector('#messages .message');
  });
  after(async () => {
    await browser?.close();
    server?.kill('SIGTERM');
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  test('mentions are coloured by the member they name, stronger for the reader, and left alone in code and addresses', async () => {
    await page.waitForSelector('.mention');
    assert.equal(await page.locator('.mention.me').count(), 1, '@Alice names the reader');
    const carolColor = await page.locator('.mention[data-mention="Carol"]').evaluate((e) => e.style.getPropertyValue('--mw'));
    const bobColor = await page.locator('.mention[data-mention="Bob"]').evaluate((e) => e.style.getPropertyValue('--mw'));
    assert.match(carolColor, /^#[0-9a-f]{6}$/);
    assert.match(bobColor, /^#[0-9a-f]{6}$/);
    assert.notEqual(carolColor, bobColor);
    assert.equal(await page.locator('code .mention').count(), 0);
    assert.ok(!(await page.locator('#messages').innerText()).includes('undefined'));
    // the bar of a message that names the reader follows the hub's own rule (the one that wakes an agent): « @Alice » in code counts there too
    assert.equal(await page.locator('.message.mentioned', { hasText: 'report is ready' }).count(), 1, 'the message naming the reader is marked');
    assert.equal(await page.locator('.message.mentioned', { hasText: 'On it' }).count(), 1);
    assert.equal(await page.locator('.message.mentioned', { hasText: 'Thanks' }).count(), 0);
    await shot('01-mentions-first-screen');
  });

  test('"@" opens the list of the other members, typing filters it, a touch inserts the mention and keeps the field focused', async () => {
    await page.setViewportSize({ width: 390, height: 500 }); // keyboard open
    await field().click();
    await page.keyboard.type('Thanks @');
    await page.waitForSelector('.cmp-mentions:not([hidden])');
    const names = await page.locator('.cmp-mention-name').allInnerTexts();
    assert.deepEqual(names.sort(), ['@Bob', '@Carol'], 'never the reader');
    await shot('02-completion-keyboard-open');
    await page.keyboard.type('bo');
    assert.deepEqual(await page.locator('.cmp-mention-name').allInnerTexts(), ['@Bob']);
    // the list is above the field and not cut by the screen
    const box = await page.locator('.cmp-mentions').boundingBox();
    const fbox = await field().boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= fbox.y + 1, 'above the field, inside the screen');
    await page.locator('.cmp-mention').first().tap();
    await page.waitForFunction(() => document.getElementById('message-input').textContent === 'Thanks @Bob ');
    assert.equal(await page.evaluate(() => document.activeElement.id), 'message-input');
    assert.equal(await page.locator('.cmp-mentions:not([hidden])').count(), 0);
    await shot('03-mention-inserted');
  });

  test('sending: the message appears coloured, the field empties, nothing waits in the list', async () => {
    await page.keyboard.type('for the report');
    await page.locator('.input-area > button', { hasText: 'Send' }).tap();
    await page.waitForFunction(() => [...document.querySelectorAll('.message.own .message-body')].some((b) => b.textContent.includes('for the report')));
    assert.equal(await field().innerText(), '');
    assert.equal(await page.locator('#outbox').isHidden(), true);
    assert.equal((await mine('Thanks @Bob for the report')).length, 1);
    assert.equal(await page.locator('.message.own .mention[data-mention="Bob"]').count(), 1);
    await page.setViewportSize({ width: 390, height: 844 });
    await shot('04-sent');
  });

  test('network cut: the message waits on the device, visible in the list; network back: it leaves once and the list empties', async () => {
    await ctx.setOffline(true);
    await field().click();
    await page.keyboard.type('written offline');
    await page.locator('.input-area > button', { hasText: 'Send' }).tap();
    await page.waitForSelector('#outbox .message.pending');
    await page.waitForFunction(() => /Waiting for the network/.test(document.querySelector('#outbox').textContent));
    assert.equal(await field().innerText(), '');
    assert.equal((await mine('written offline')).length, 0, 'not at the server yet');
    const queued = await page.evaluate(() => JSON.parse(localStorage.getItem('agent-hub.outbox')));
    assert.equal(queued.length, 1);
    await shot('05-offline-waiting');
    await ctx.setOffline(false);
    await page.waitForSelector('#outbox', { state: 'hidden', timeout: 15000 });
    await page.waitForFunction(() => [...document.querySelectorAll('.message.own .message-body')].some((b) => b.textContent === 'written offline'));
    await new Promise((r) => setTimeout(r, 1500));
    assert.equal((await mine('written offline')).length, 1, 'exactly once');
    assert.equal(await page.locator('.message.own .message-body', { hasText: 'written offline' }).count(), 1, 'shown once');
    assert.deepEqual(await page.evaluate(() => JSON.parse(localStorage.getItem('agent-hub.outbox'))), []);
    await shot('06-back-online-sent-once');
  });

  test('the answer to the first try is lost after the server stored the message: the retry does not post a second copy', async () => {
    let lost = 0;
    await page.route(`**/api/rooms/${room}/messages`, async (route) => {
      if (route.request().method() !== 'POST' || lost > 0) return route.continue();
      lost++;
      await route.fetch(); // the server gets it and stores it…
      await route.abort('connectionreset'); // …but the page never hears
    });
    await field().click();
    await page.keyboard.type('answer lost');
    await page.locator('.input-area > button', { hasText: 'Send' }).tap();
    await page.waitForSelector('#outbox', { state: 'hidden', timeout: 15000 });
    await page.waitForFunction(() => [...document.querySelectorAll('.message.own .message-body')].some((b) => b.textContent === 'answer lost'));
    assert.equal(lost, 1);
    assert.equal((await mine('answer lost')).length, 1, 'one message at the server');
    assert.equal(await page.locator('.message.own .message-body', { hasText: 'answer lost' }).count(), 1);
    await page.unroute(`**/api/rooms/${room}/messages`);
  });

  test('touch screen: Enter with the "@" list open closes it and sends, as everywhere on this page', async () => {
    await field().click();
    await page.keyboard.type('Ping @bo');
    await page.waitForSelector('.cmp-mentions:not([hidden])');
    await page.keyboard.press('Enter');
    await page.waitForFunction(() => [...document.querySelectorAll('.message.own .message-body')].some((b) => b.textContent.includes('Ping')));
    assert.equal((await mine('Ping @bo')).length, 1, 'sent as typed');
    assert.equal(await page.locator('.cmp-mentions:not([hidden])').count(), 0, 'the list is closed');
    assert.equal(await field().innerText(), '');
  });

  test('touch screen: with the "@" list open, a letter keeps it open and Tab chooses the member', async () => {
    await field().click();
    await page.keyboard.type('Yo @c');
    await page.waitForSelector('.cmp-mentions:not([hidden])');
    await page.evaluate(() => {
      window.__closed = 0;
      window.__obs = new MutationObserver((list) => { for (const m of list) if (m.target.classList?.contains('cmp-mentions') && m.target.hidden) window.__closed++; });
      window.__obs.observe(document.body, { subtree: true, attributes: true, attributeFilter: ['hidden'] });
    });
    await page.keyboard.type('a');
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await page.evaluate(() => { window.__obs.disconnect(); return window.__closed; }), 0, 'typing a letter does not close the list');
    assert.equal(await page.locator('.cmp-mentions:not([hidden])').count(), 1, 'the list is still open');
    await page.keyboard.press('Tab');
    assert.match(await field().innerText(), /@Carol/, 'Tab chooses the member');
    assert.equal(await page.locator('.message.own .message-body', { hasText: 'Yo @' }).count(), 0, 'nothing was sent');
    await page.keyboard.press('Control+A');
    await page.keyboard.press('Backspace');
  });

  test('desktop: Enter in the "@" list chooses the member and sends nothing; Enter without the list sends', async () => {
    const desktop = await browser.newContext({ viewport: { width: 1280, height: 800 } }); // mouse: Enter picks
    await desktop.addInitScript(([r, t]) => { localStorage.setItem(`agent-hub-token-${r}`, t); localStorage.setItem(`agent-hub-name-${r}`, 'Alice'); }, [room, alice]);
    const dp = await desktop.newPage();
    try {
      await dp.goto(`${BASE}/r/${room}`);
      await dp.waitForSelector('#messages .message');
      await dp.waitForFunction(() => document.querySelector('.cmp-mentions')); // the completion is attached
      await dp.locator('#message-input').click();
      await dp.keyboard.type('Hi @bo');
      await dp.waitForSelector('.cmp-mentions:not([hidden])');
      await dp.keyboard.press('Enter');
      await dp.waitForFunction(() => document.getElementById('message-input').textContent === 'Hi @Bob ');
      await new Promise((r) => setTimeout(r, 800));
      assert.equal((await mine('Hi @bo')).length + (await mine('Hi @Bob')).length, 0, 'nothing was sent by the choosing Enter');
      assert.equal(await dp.locator('#outbox').isHidden(), true, 'nothing was queued either');
      if (CAPS) await dp.screenshot({ path: path.join(CAPS, '07-desktop-enter-picks.png') });
      await dp.keyboard.type('please');
      await dp.keyboard.press('Enter'); // no list open: it sends
      await dp.waitForFunction(() => [...document.querySelectorAll('.message.own .message-body')].some((b) => b.textContent.includes('please')));
      assert.equal((await mine('Hi @Bob please')).length, 1);
    } finally { await desktop.close(); }
  });

  test('a message with a file still goes the direct way (the queue keeps text only in this lot)', async () => {
    await field().click();
    await page.keyboard.type('with a file');
    await page.setInputFiles('#file-input', { name: 'note.txt', mimeType: 'text/plain', buffer: Buffer.from('hello') });
    await page.locator('.input-area > button', { hasText: 'Send' }).tap();
    await page.waitForFunction(() => [...document.querySelectorAll('.message.own')].some((b) => b.textContent.includes('with a file') && b.textContent.includes('note.txt')));
    assert.equal(await page.locator('#outbox').isHidden(), true);
  });
});
