import { test, describe } from 'node:test';
import assert from 'node:assert';
import { buildMessage, buildDaySep, continues, parseDate, dayKey, dayLabel, safeUrl, attachmentKind, fileKind, fileSize, snippetOf, splitQuote, bodyText, initialOf, fallbackColor } from '../src/public/chat/message-view.js';
import { splitButtons, answersOf } from '../src/public/chat/answers.js';
import { translator, langOf, WORDS } from '../src/public/chat/i18n.js';
import { createDocument } from './helpers/fake-dom.js';

const doc = createDocument();
const t = translator('en');
const ctxOf = (extra = {}) => ({ t, me: 'Alice', locale: 'en', cont: false, color: () => '#336699', isAgent: (m) => m.author_role === 'agent', parent: undefined, answers: null, win: {}, ...extra });
const msg = (o) => ({ id: 1, author: 'Bob', author_role: 'human', content: 'hi', created_at: '2026-01-05 10:00:00', ...o });

describe('Message view: what a message looks like', () => {
  test('another person: avatar, author line, time, bubble; an agent gets its badge', () => {
    const node = buildMessage(doc, msg({ author: 'Planner', author_role: 'agent', content: 'Plan **ready**' }), ctxOf());
    assert.ok(node.className.split(' ').includes('other'));
    assert.equal(node.byClass('avatar')[0].textContent, 'P');
    assert.equal(node.byClass('author')[0].textContent, 'Planner');
    assert.equal(node.byClass('badge')[0].textContent, 'AI');
    assert.equal(node.byTag('time').length, 1);
    assert.ok(node.byClass('body')[0].innerHTML.includes('<strong>ready</strong>'));
    assert.equal(node.getAttribute('id'), 'msg-1');
  });

  test('my message: no avatar, no author, actions to edit and delete; the others only react and reply', () => {
    const mine = buildMessage(doc, msg({ author: 'Alice' }), ctxOf());
    assert.ok(mine.className.split(' ').includes('own'));
    assert.equal(mine.byClass('avatar').length, 0);
    assert.equal(mine.byClass('author').length, 0);
    assert.deepEqual(mine.byClass('act').map((b) => b.attrs['data-act']), ['picker', 'reply', 'edit', 'delete']);
    const other = buildMessage(doc, msg(), ctxOf());
    assert.deepEqual(other.byClass('act').map((b) => b.attrs['data-act']), ['picker', 'reply']);
  });

  test('a continued message has no author line and no avatar letter', () => {
    const node = buildMessage(doc, msg(), ctxOf({ cont: true }));
    assert.equal(node.byClass('head').length, 0);
    assert.equal(node.byClass('avatar')[0].textContent, '');
  });

  test('grouping: same author within five minutes of the same day', () => {
    const a = msg({ id: 1 }), b = msg({ id: 2, created_at: '2026-01-05 10:04:59' }), c = msg({ id: 3, created_at: '2026-01-05 10:06:00' });
    assert.equal(continues(a, b), true);
    assert.equal(continues(a, c), false);
    assert.equal(continues(a, msg({ id: 4, author: 'Carol' })), false);
    assert.equal(continues(null, a), false);
    assert.equal(continues({ ...a, type: 'system' }, b), false);
  });

  test('a script in a message, in an author name or in a file name never becomes an element', () => {
    const node = buildMessage(doc, msg({ author: '<script>x</script>', content: '<script>alert(1)</script>', attachments: [{ url: '/files/abc/<img onerror=x>.pdf', filename: '<img src=x onerror=alert(1)>.pdf', mime_type: 'application/pdf', size: 10 }] }), ctxOf());
    assert.equal(node.byTag('script').length, 0);
    assert.equal(node.byTag('img').length, 0);
    assert.ok(node.toHTML().includes('&lt;script&gt;alert(1)&lt;/script&gt;'));
  });

  test('pictures are shown in a grid and open the viewer; svg and unknown types are cards; javascript: and data: addresses are dropped', () => {
    const node = buildMessage(doc, msg({ attachments: [
      { url: '/files/a/1.png', filename: '1.png', mime_type: 'image/png', size: 1000 },
      { url: '/files/a/2.jpg', filename: '2.jpg', mime_type: 'image/jpeg', size: 1000 },
      { url: '/files/a/3.svg', filename: '3.svg', mime_type: 'image/svg+xml', size: 1000 },
      { url: 'javascript:alert(1)', filename: 'bad.png', mime_type: 'image/png' },
      { url: 'data:text/html,hi', filename: 'bad.html', mime_type: 'text/html' },
      { url: '/files/a/v.mp4', filename: 'v.mp4', mime_type: 'video/mp4', size: 5 },
      { url: '/files/a/s.ogg', filename: 's.ogg', mime_type: 'audio/ogg', size: 5 },
      { url: '/files/a/r.pdf', filename: 'r.pdf', mime_type: 'application/pdf', size: 2048 }
    ] }), ctxOf());
    assert.equal(node.byClass('att-pic').length, 2);
    assert.equal(node.byClass('att-pic')[0].attrs['data-act'], 'lightbox');
    assert.equal(node.byClass('att-pics')[0].className.includes('n2'), true);
    assert.deepEqual(node.byClass('att-file').map((n) => n.attrs.href), ['/files/a/3.svg', '/files/a/r.pdf']);
    assert.equal(node.byTag('video').length, 1);
    assert.equal(node.byTag('audio').length, 1);
    assert.ok(!node.toHTML().includes('javascript:') && !node.toHTML().includes('data:text'));
    assert.ok(node.byClass('att-meta').some((n) => n.textContent === 'PDF · 2 KB'));
  });

  test('a reply shows its quote: from the loaded message, from the server fields, or from the prefix a bridge wrote', () => {
    const loaded = buildMessage(doc, msg({ id: 5, reply_to: 2 }), ctxOf({ parent: msg({ id: 2, author: 'Carol', content: 'The **first** one' }) }));
    const q = loaded.byClass('reply-quote')[0];
    assert.equal(q.attrs['data-act'], 'jump');
    assert.equal(q.attrs['data-id'], '2');
    assert.ok(q.textContent.includes('Carol') && q.textContent.includes('The first one'));
    const server = buildMessage(doc, msg({ reply_to: 2, reply_to_author: 'Dan', reply_to_excerpt: 'older words' }), ctxOf());
    assert.ok(server.byClass('reply-quote')[0].textContent.includes('Dan') && server.byClass('reply-quote')[0].textContent.includes('older words'));
    const bridge = msg({ reply_to: 2, content: '> Eve : was that it\n\nYes it was' });
    assert.deepEqual(splitQuote(bridge), { author: 'Eve', text: 'was that it', body: 'Yes it was' });
    const node = buildMessage(doc, bridge, ctxOf());
    assert.equal(node.byClass('body')[0].textContent, 'Yes it was');
    assert.ok(node.byClass('reply-quote')[0].textContent.includes('Eve'));
  });

  test('deleted: only the placeholder, no actions, no reactions', () => {
    const node = buildMessage(doc, msg({ deleted: true, content: '', reactions: [{ emoji: '👍', count: 1, members: ['Bob'] }] }), ctxOf());
    assert.equal(node.byClass('deleted')[0].textContent, 'Message deleted');
    assert.equal(node.byClass('toolbar').length, 0);
    assert.equal(node.byClass('reactions').length, 0);
  });

  test('reactions: a pill each, mine marked, counts as numbers', () => {
    const node = buildMessage(doc, msg({ reactions: [{ emoji: '👍', count: 2, members: ['Alice', 'Bob'] }, { emoji: '✅', count: 1, members: ['Bob'] }] }), ctxOf());
    const pills = node.byClass('reaction');
    assert.equal(pills.length, 2);
    assert.ok(pills[0].className.includes('mine'));
    assert.ok(!pills[1].className.includes('mine'));
    assert.equal(pills[0].byClass('count')[0].textContent, '2');
    assert.equal(pills[0].attrs['data-emoji'], '👍');
  });

  test('answer buttons: the block is hidden from the text and the buttons are drawn; once answered they freeze on the choice', () => {
    const content = 'Which day?\n\n```central\n{"buttons":[{"label":"Monday","kind":"choice"},{"label":"No","kind":"no"},{"label":"I will write","kind":"write"}]}\n```';
    const m = msg({ id: 9, content });
    assert.equal(bodyText(m), 'Which day?');
    const list = [m];
    const open = answersOf(m, list, 'Alice');
    assert.equal(open.answered, false);
    const node = buildMessage(doc, m, ctxOf({ answers: open }));
    assert.deepEqual(node.byClass('answer').map((b) => b.textContent), ['Monday', 'No', 'I will write']);
    assert.ok(!node.toHTML().includes('central'));
    const done = answersOf(m, [m, msg({ id: 10, author: 'Alice', reply_to: 9, content: 'Monday' })], 'Alice');
    assert.deepEqual({ answered: done.answered, chosen: done.chosen }, { answered: true, chosen: 0 });
    const frozen = buildMessage(doc, m, ctxOf({ answers: done }));
    assert.ok(frozen.byClass('answer')[0].className.includes('chosen'));
    assert.ok(frozen.byClass('answer').every((b) => 'disabled' in b.attrs));
  });

  test('answer buttons: not for my own message, not after a comment, not from an invalid block', () => {
    const m = msg({ id: 9, author: 'Bob', content: 'Q?\n\n```central\n{"buttons":["A","B"]}\n```' });
    assert.equal(answersOf({ ...m, author: 'Alice' }, [], 'Alice'), null);
    assert.equal(answersOf(m, [m, msg({ id: 10, author: 'Alice', reply_to: 9, content: 'let me think' })], 'Alice').answered, false);
    assert.deepEqual(splitButtons('x\n\n```central\n{"buttons":[]}\n```').buttons, []);
    assert.deepEqual(splitButtons('x\n\n```central\nnot json\n```'), { text: 'x\n\n```central\nnot json\n```', buttons: [] });
    assert.equal(splitButtons('x\n\n```central\n{"buttons":[{"label":"a","kind":"evil"}]}\n```').buttons.length, 0);
    assert.equal(splitButtons('plain text').text, 'plain text');
  });
});

describe('Message view: helpers', () => {
  test('dates: the database writes UTC without a zone, live events write ISO', () => {
    assert.equal(parseDate('2026-01-05 10:00:00').toISOString(), '2026-01-05T10:00:00.000Z');
    assert.equal(parseDate('2026-01-05T10:00:00.000Z').toISOString(), '2026-01-05T10:00:00.000Z');
    assert.equal(parseDate('2026-01-05T10:00:00+02:00').toISOString(), '2026-01-05T08:00:00.000Z');
    assert.ok(Number.isNaN(parseDate('').getTime()));
  });
  test('day labels: today, yesterday, then the date', () => {
    const now = new Date(2026, 0, 10, 12);
    assert.equal(dayLabel(new Date(2026, 0, 10, 8), t, 'en', now), 'Today');
    assert.equal(dayLabel(new Date(2026, 0, 9, 23), t, 'en', now), 'Yesterday');
    assert.ok(/Monday/.test(dayLabel(new Date(2026, 0, 5), t, 'en', now)));
    assert.ok(/2025/.test(dayLabel(new Date(2025, 11, 31), t, 'en', now)));
    assert.equal(dayKey(new Date(NaN)), '');
    assert.equal(buildDaySep(doc, 'Today').textContent, 'Today');
  });
  test('safe addresses, kinds and sizes', () => {
    assert.equal(safeUrl('/files/a/b.png'), '/files/a/b.png');
    assert.equal(safeUrl('https://example.com/x'), 'https://example.com/x');
    for (const bad of ['javascript:1', 'data:text/html,x', '//evil.example', '', null, 'ftp://x']) assert.equal(safeUrl(bad), null, String(bad));
    assert.equal(attachmentKind({ mime_type: 'image/webp' }), 'image');
    assert.equal(attachmentKind({ mime_type: 'image/svg+xml' }), 'file');
    assert.equal(attachmentKind({ mime_type: 'audio/webm' }), 'audio');
    assert.deepEqual(fileKind({ filename: 'a.xlsx' }), ['XLS', 'sheet']);
    assert.deepEqual(fileKind({ filename: 'a.weird' }), ['WEIR', 'file']);
    assert.equal(fileSize(0), ''); assert.equal(fileSize(500), '500 B'); assert.equal(fileSize(1536), '2 KB'); assert.equal(fileSize(3 * 1048576), '3.0 MB');
  });
  test('a one-line snippet: no markers, no code, files named when there is no text', () => {
    assert.equal(snippetOf(msg({ content: '**Bold** and `code` and\n\n```js\nlong code\n```' })), 'Bold and code and code');
    assert.equal(snippetOf(msg({ content: '', attachments: [{ filename: 'a.png' }, { filename: 'b.pdf' }] })), 'a.png, b.pdf');
    assert.equal(snippetOf(msg({ content: 'x'.repeat(200) }), 20).length, 20);
  });
  test('initials and colours', () => {
    assert.equal(initialOf('émile'), 'É'); assert.equal(initialOf(''), '?'); assert.equal(initialOf('😀 x'), '😀');
    assert.equal(fallbackColor('Alice'), fallbackColor('Alice'));
    assert.notEqual(fallbackColor('Alice'), fallbackColor('Bob'));
  });
  test('words: both languages have the same keys; the browser language picks one', () => {
    assert.deepEqual(Object.keys(WORDS.fr).sort(), Object.keys(WORDS.en).sort());
    assert.equal(langOf('fr-CA'), 'fr'); assert.equal(langOf('en-GB'), 'en'); assert.equal(langOf(undefined), 'en');
    assert.equal(translator('fr')('send'), 'Envoyer'); assert.equal(translator('de')('send'), 'Send'); assert.equal(translator('en')('nope'), 'nope');
  });
});
