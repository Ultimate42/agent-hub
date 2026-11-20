import { test, describe } from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import { isSystemName, mentionNames, findMentions, mentions, mentionQuery, suggest, PALETTE, SELF, pickSlot, colorOf } from '../people.js';

// people.js : who the chat can mention, where a message names someone, the colour of each author. The syntax is Agent Hub's
// (« @Name », case ignored, ends before a letter, a digit or _): when the module sits in a hub checkout, the same test is run
// against the hub's own function (HUB_MENTIONS overrides its place). Neutral fixtures: this file is exported with the module.
const HUB_MENTIONS = process.env.HUB_MENTIONS || new URL('../../../src/utils/mentions.js', import.meta.url).pathname;
const NAMES = mentionNames(['Alice', 'BobManager', 'Tasks (été)', 'Carol', 'Dave', 'bob', 'Frank']);

describe('Mentions : même syntaxe que le hub', () => {
  test('a name is found whatever its case, with spaces and parentheses', () => {
    const t = 'Salut @bobmanager et @Tasks (été) !';
    assert.deepEqual(findMentions(t, NAMES).map((m) => m.name), ['BobManager', 'Tasks (été)']);
    assert.equal(t.slice(findMentions(t, NAMES)[0].start, findMentions(t, NAMES)[0].end), '@bobmanager');
  });
  test('the name ends before a letter, a digit or _ : @Daves and @Dave_2 name nobody', () => {
    assert.deepEqual(findMentions('@Daves @Dave_2 @Dave2', NAMES), []);
    assert.equal(findMentions('@Dave.', NAMES).length, 1);
    assert.equal(findMentions('@Dave,@Carol', NAMES).length, 2);
  });
  test('positions stay those of the text when lowercasing changes its length (İ)', () => {
    const t = 'İİİ salut @Dave puis @BobManager.';
    const f = findMentions(t, NAMES);
    assert.deepEqual(f.map((m) => t.slice(m.start, m.end)), ['@Dave', '@BobManager']);
    assert.deepEqual(findMentions('@İzmir ok', mentionNames(['İzmir']))[0], { start: 0, end: 6, name: 'İzmir' });
  });
  test('the longest name wins over a shorter one it starts with', () => {
    const names = mentionNames(['bob', 'bob smith']);
    assert.equal(findMentions('@Bob Smith ?', names)[0].name, 'bob smith');
    assert.equal(findMentions('@bob ?', names)[0].name, 'bob');
  });
  test('the hub\'s own authors are never offered', () => {
    for (const n of ['system', 'HubWatchdog', 'Transcription', 'auto-news', '']) assert.ok(isSystemName(n), n);
    assert.deepEqual(mentionNames(['HubWatchdog', 'Dave', 'dave', 'Transcription']), ['Dave']);
  });
  test('same answer as the hub\'s isMentioned on a set of sentences', async (t) => {
    if (!fs.existsSync(HUB_MENTIONS)) return t.skip('agent-hub absent');
    const { isMentioned } = await import(HUB_MENTIONS);
    const texts = ['@Dave ok', 'mail@dave.example.com', 'à @DAVE', '@Dave2', '@Dave_', 'x@Dave', '@Davé', '(@Tasks (été))', '@Tasks (été)x', '@tasks (ÉTÉ).', 'rien'];
    for (const name of ['Dave', 'Tasks (été)', 'Alice']) for (const text of texts) assert.equal(mentions(text, name), isMentioned(text, name), `${name} / ${text}`);
  });
});

describe('Mentions : ce qu\'on tape après @', () => {
  test('mentionQuery reads the word at the end of the text before the caret', () => {
    assert.deepEqual(mentionQuery('Dis @bo'), { start: 4, query: 'bo' });
    assert.deepEqual(mentionQuery('@'), { start: 0, query: '' });
    assert.deepEqual(mentionQuery('a (@Tas'), { start: 3, query: 'Tas' });
    assert.deepEqual(mentionQuery('@Tasks (é'), { start: 0, query: 'Tasks (é' });
    assert.equal(mentionQuery('mail@x'), null);
    assert.equal(mentionQuery('Dis @ salut\nligne'), null);
  });
  const members = [{ name: 'Alice', role: 'human' }, { name: 'BobManager', role: 'agent' }, { name: 'Bob Smith', role: 'agent' }, { name: 'Dave', role: 'observer' }, { name: 'HubWatchdog', role: 'agent' }];
  test('suggest : the names that start with it first, then those that hold it ; never me nor a system author', () => {
    assert.deepEqual(suggest(members, '', 'Alice').map((m) => m.name), ['BobManager', 'Bob Smith', 'Dave']);
    assert.deepEqual(suggest(members, 'bo', 'Alice').map((m) => m.name), ['BobManager', 'Bob Smith']);
    assert.deepEqual(suggest(members, 'manager', 'Alice').map((m) => m.name), ['BobManager']);
    assert.deepEqual(suggest(members, 'DAVÉ', 'alice').map((m) => m.name), ['Dave']); // accents and case ignored
    assert.deepEqual(suggest(members, 'dav', 'alice').map((m) => m.name), ['Dave']);
  });
  test('suggest : a name typed complete and followed by a space offers nothing (the mention is done)', () => {
    assert.deepEqual(suggest(members, 'Dave ', 'Alice'), []);
    assert.deepEqual(suggest(members, 'Bob ', 'Alice').map((m) => m.name), ['Bob Smith']);
  });
});

describe('Couleurs des auteurs', () => {
  test('the palette is light enough on the night-blue bubbles (≥ 7:1) and has no red nor sky blue', () => {
    const lum = (h) => { const c = [1, 3, 5].map((i) => parseInt(h.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4)); return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2]; };
    const ratio = (a, b) => { const [x, y] = [lum(a), lum(b)].sort((m, n) => n - m); return (x + 0.05) / (y + 0.05); };
    for (const c of PALETTE) assert.ok(ratio(c.hex, '#0a1529') >= 7, `${c.id} ${ratio(c.hex, '#0a1529').toFixed(1)}`);
    assert.equal(new Set(PALETTE.map((c) => c.hex)).size, PALETTE.length);
    assert.ok(!PALETTE.some((c) => c.hex === SELF.hex));
  });
  test('pickSlot takes a slot nobody wears in the room, far from the worn ones', () => {
    for (const name of ['BobManager', 'Dave', 'Carol', 'Erin', 'Grace']) {
      const worn = [3, 4];
      const s = pickSlot(name, worn, []);
      assert.ok(!worn.includes(s));
      assert.ok(Math.abs(s - 3) >= 2 && Math.abs(s - 4) >= 2 || s < 1 || s > 5, `${name} -> ${s}`);
    }
  });
  test('pickSlot spreads the names that are alone : the least worn elsewhere comes first', () => {
    const usage = Array(PALETTE.length).fill(2); usage[6] = 0;
    assert.equal(pickSlot('Anyone', [], usage), 6);
  });
  test('pickSlot with every slot worn shares the palette instead of failing', () => {
    const s = pickSlot('Dixième', PALETTE.map((_, i) => i), []);
    assert.ok(s >= 0 && s < PALETTE.length);
  });
  test('colorOf (no list of colours) is stable per name, whatever the case, and the reader is the accent', () => {
    assert.equal(colorOf('Dave'), colorOf('DAVE'));
    assert.equal(colorOf('Alice', 'alice'), SELF);
  });
});
