import { test, describe, before, after } from 'node:test';
import assert from 'node:assert';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { tmpDir, rmDir } from './tmp.js';

// scripts/check-private.mjs on a throw-away repository, with an invented list of motifs (the real list lives outside the repository).
// With HUB_PRIVATE_MOTIFS set (a maintainer's machine) the last test also checks this very repository.
const SCRIPT = path.resolve(import.meta.dirname, '../scripts/check-private.mjs');
const WORK = tmpDir('hub-private-');
const REPO = path.join(WORK, 'repo');
const LIST = path.join(WORK, 'motifs.txt');
const ALLOW = path.join(WORK, 'allow.txt');
const NO_HOOKS = path.join(WORK, 'no-hooks');   // an empty place for git hooks (/dev/null does not exist on Windows)
// the witness texts are built here, as in the script
const witness = ['export', 'witness', '7f3a'].join('-');
const accented = ['export', 'witness'].join('-') + 'é';

const run = (args, { cwd = REPO, env = {} } = {}) => {
  const e = { ...process.env, GIT_AUTHOR_NAME: 'Test Person', GIT_AUTHOR_EMAIL: 'person@example.com', GIT_COMMITTER_NAME: 'Test Person', GIT_COMMITTER_EMAIL: 'person@example.com' };
  delete e.HUB_PRIVATE_MOTIFS; delete e.EXPORT_MOTIFS;
  Object.assign(e, env);
  const r = spawnSync(process.execPath, [SCRIPT, ...args], { cwd, env: e, encoding: 'utf8' });
  return { code: r.status, out: r.stdout, err: r.stderr };
};
const git = (...args) => { const r = spawnSync('git', ['-C', REPO, '-c', 'user.name=Test Person', '-c', 'user.email=person@example.com', '-c', `core.hooksPath=${NO_HOOKS}`, ...args], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout; };
const write = (name, text) => { fs.mkdirSync(path.dirname(path.join(REPO, name)), { recursive: true }); fs.writeFileSync(path.join(REPO, name), text); };

describe('check-private: refuses what holds a private motif', () => {
  before(() => {
    fs.mkdirSync(REPO, { recursive: true });
    fs.writeFileSync(LIST, ['; an invented list', 'zorglub', '\\bmarcel dupont\\b', 'quux\\.example\\.net', `${witness}|${accented.slice(0, -1)}[eé\u0301]`, 'plugh', 'xyzzy'].join('\n'));
    fs.writeFileSync(ALLOW, '^plugh-docs$\n');
    git('init', '-q');
    write('README.md', 'A neutral readme. Mail alice@example.com is fine.\n');
    git('add', '-A'); git('commit', '-q', '-m', 'Initial commit');
  });
  after(() => rmDir(WORK));

  test('a clean repository passes, and says how much it looked at', () => {
    const r = run(['--tree', '--require-motifs'], { env: { HUB_PRIVATE_MOTIFS: LIST } });
    assert.equal(r.code, 0, r.out + r.err);
    assert.match(r.out, /1 files of the working tree, 6 personal motifs, \d+ secret patterns, 0 hit\(s\)/);
  });

  test('without a list: refused under --require-motifs, generic patterns only otherwise; a broken list is refused', () => {
    assert.equal(run(['--tree', '--require-motifs']).code, 2);
    assert.equal(run(['--tree']).code, 0);
    const bad = path.join(WORK, 'bad.txt');
    fs.writeFileSync(bad, 'one\ntwo\nthree\nfour\nfive\nsix\n');
    const r = run(['--tree', '--require-motifs'], { env: { HUB_PRIVATE_MOTIFS: bad } });
    assert.equal(r.code, 2);
    assert.match(r.err, /witness/);
    fs.writeFileSync(bad, 'one\ntwo\n');
    assert.equal(run(['--tree'], { env: { HUB_PRIVATE_MOTIFS: bad } }).code, 2, 'a list that is too short is not trusted');
  });

  test('a motif in a file, written plainly, with an accent, as an escape, split over two lines: found, with its place and rule, never its text', () => {
    write('src/a.js', "const a = 1;\nconst who = 'Zorglub';\n");
    write('src/b.js', "const who = 'Zörglub';\n".replace('ö', 'o\u0308'));
    write('src/c.js', "const who = '\\u005aorglub';\n");
    write('src/d.js', '// a comment that names Marcel\n// Dupont over two lines\n');
    const r = run(['--tree', '--require-motifs'], { env: { HUB_PRIVATE_MOTIFS: LIST } });
    assert.equal(r.code, 1);
    assert.match(r.out, /FOUND  src\/a\.js:2  personal motif #1/);
    assert.match(r.out, /FOUND  src\/b\.js:1  personal motif #1/);
    assert.match(r.out, /FOUND  src\/c\.js:1  personal motif #1/);
    assert.match(r.out, /FOUND  src\/d\.js  personal motif #2 \(across lines\)/);
    assert.ok(!/zorglub|dupont/i.test(r.out), 'the report never prints what matched');
    fs.rmSync(path.join(REPO, 'src'), { recursive: true });
  });

  test('a motif in a file name, an address that is not an example, a secret: found', () => {
    write('notes-for-zorglub.txt', 'nothing\n');
    write('mail.txt', 'write to someone@' + 'private-company.org\n');
    write('key.txt', '-----BEGIN ' + 'PRIVATE KEY-----\n');
    const r = run(['--tree', '--require-motifs'], { env: { HUB_PRIVATE_MOTIFS: LIST } });
    assert.equal(r.code, 1);
    assert.match(r.out, /FOUND  notes-for-zorglub\.txt  personal motif #1 \(in the file name\)/);
    assert.match(r.out, /FOUND  mail\.txt:1  secret pattern: e-mail address/);
    assert.match(r.out, /FOUND  key\.txt:1  secret pattern: private key block/);
    for (const f of ['notes-for-zorglub.txt', 'mail.txt', 'key.txt']) fs.rmSync(path.join(REPO, f));
  });

  test('the public words of the allow file are not hits, a longer word around the same motif is', () => {
    write('doc.md', 'see plugh-docs for details\n');
    const ok = run(['--tree', '--require-motifs', '--allow', ALLOW], { env: { HUB_PRIVATE_MOTIFS: LIST } });
    assert.equal(ok.code, 0, ok.out);
    write('doc.md', 'see plugh-secret-docs for details\n');
    assert.equal(run(['--tree', '--require-motifs', '--allow', ALLOW], { env: { HUB_PRIVATE_MOTIFS: LIST } }).code, 1);
    assert.equal(run(['--tree', '--require-motifs', '--allow', path.join(WORK, 'none.txt')], { env: { HUB_PRIVATE_MOTIFS: LIST } }).code, 1);
    fs.rmSync(path.join(REPO, 'doc.md'));
  });

  test('--staged: what is about to be committed and the identity it carries', () => {
    write('new.js', "const x = 'xyzzy';\n");
    git('add', 'new.js');
    const r = run(['--staged', '--require-motifs'], { env: { HUB_PRIVATE_MOTIFS: LIST } });
    assert.equal(r.code, 1);
    assert.match(r.out, /FOUND  new\.js:1  personal motif #6/);
    git('reset', '-q'); fs.rmSync(path.join(REPO, 'new.js'));
    write('ok.js', 'const x = 1;\n'); git('add', 'ok.js');
    assert.equal(run(['--staged', '--require-motifs'], { env: { HUB_PRIVATE_MOTIFS: LIST } }).code, 0);
    // the identity: a committer whose name holds a motif
    const id = run(['--staged', '--require-motifs'], { env: { HUB_PRIVATE_MOTIFS: LIST, GIT_AUTHOR_NAME: 'Marcel Dupont', GIT_AUTHOR_EMAIL: 'a@example.com' } });
    assert.equal(id.code, 1);
    assert.match(id.out, /FOUND  the author of the commit:1  personal motif #2/);
    git('reset', '-q'); fs.rmSync(path.join(REPO, 'ok.js'));
  });

  test('--message: the text of a commit message', () => {
    const f = path.join(WORK, 'msg.txt');
    fs.writeFileSync(f, 'Fix the thing\n\nAsked by Marcel Dupont\n# a comment line of git\n');
    assert.equal(run(['--message', f, '--require-motifs'], { env: { HUB_PRIVATE_MOTIFS: LIST } }).code, 1);
    fs.writeFileSync(f, 'Fix the thing\n# Marcel Dupont only in a git comment\n');
    assert.equal(run(['--message', f, '--require-motifs'], { env: { HUB_PRIVATE_MOTIFS: LIST } }).code, 0);
  });

  test('--history: authors, committers, messages and the lines a commit added, even when a later commit removed them', () => {
    write('leak.js', "const who = 'zorglub';\n");
    git('add', '-A'); git('commit', '-q', '-m', 'Add a thing');
    git('rm', '-q', 'leak.js'); git('commit', '-q', '-m', 'Remove it');
    write('b.txt', 'b\n'); git('add', '-A');
    spawnSync('git', ['-C', REPO, '-c', 'user.name=Marcel Dupont', '-c', 'user.email=person@example.com', '-c', `core.hooksPath=${NO_HOOKS}`, 'commit', '-q', '-m', 'Mention plugh here'], { encoding: 'utf8' });
    const r = run(['--history', '--require-motifs'], { env: { HUB_PRIVATE_MOTIFS: LIST } });
    assert.equal(r.code, 1);
    assert.match(r.out, /commit [0-9a-f]{7} added lines:1  personal motif #1/, 'the removed line is still in the history');
    assert.match(r.out, /commit [0-9a-f]{7} author:1  personal motif #2/);
    assert.match(r.out, /commit [0-9a-f]{7} message:1  personal motif #5/);
    const head = git('rev-parse', 'HEAD~2').trim();
    assert.equal(run(['--history', head, '--require-motifs'], { env: { HUB_PRIVATE_MOTIFS: LIST } }).code, 1);
    const first = git('rev-list', '--max-parents=0', 'HEAD').trim();
    assert.equal(run(['--history', first], { env: { HUB_PRIVATE_MOTIFS: LIST } }).code, 1);
  });

  test('this repository, when the maintainers\' list is set (HUB_PRIVATE_MOTIFS): its tree holds nothing private', { skip: !process.env.HUB_PRIVATE_MOTIFS && 'HUB_PRIVATE_MOTIFS not set' }, () => {
    const r = run(['--tree', '--require-motifs'], { cwd: path.resolve(import.meta.dirname, '..'), env: { HUB_PRIVATE_MOTIFS: process.env.HUB_PRIVATE_MOTIFS } });
    assert.equal(r.code, 0, r.out);
  });
});
