#!/usr/bin/env node
// Before publication: refuses a tree, a staged change or a history that holds something private (a name, an address, a secret).
//
//   HUB_PRIVATE_MOTIFS=<file> node scripts/check-private.mjs [--tree | --staged | --history [<base>]] [--require-motifs]
//
//   --tree (default)   every file git knows in the working tree (tracked, or not tracked and not ignored)
//   --staged           the content about to be committed, and the identity the commit would carry (what a pre-commit hook asks)
//   --history [base]   every commit of base..HEAD (all of HEAD's history without base): author and committer name and address,
//                      message, and the lines the commit added
//   --message <file>   a commit message file (what a commit-msg hook gets)
//   --require-motifs   refuse (exit 2) when the list of motifs is not given, instead of only checking the generic secret patterns
//   --motifs <file>    the list of motifs (instead of the variable) · --allow <file>  the public words (default: scripts/check-private.allow.txt)
//
// The list of motifs is NOT in this repository: it is a file of the maintainers' choice, whose path is in HUB_PRIVATE_MOTIFS (or
// EXPORT_MOTIFS, the variable of the export script of the private application, which reads the same file). One regular expression per
// line, « ; » starts a comment line. It is read as the export script reads it: letters are compared without accents and without case,
// with Unicode word edges, escapes (\uXXXX, \xXX, HTML entities) are decoded first, and a list that does not match its two witness
// texts is refused as broken. The report names file, line and rule number, never the text that matched.
// A list made for one purpose flags words that are public in this repository (the name of a product, an example address, a default
// port). scripts/check-private.allow.txt lists, one regular expression per line, the WORDS that are known to be public: a motif
// that matches only inside such a word is not a hit. The word is the whole run of letters, digits and - . / : # around the match
// (so « Claude » is allowed, « Claude-Somebody » is not). The file holds nothing private: it is part of this repository.
// Exit codes: 0 clean, 1 something found, 2 cannot run (list missing or broken, not a git repository).
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';

// ---- reading the list, comparing without disguises (the same rules as the export script) ----
const WORD = '[\\p{L}\\p{N}_]';
const EDGE = `(?:(?<!${WORD})(?=${WORD})|(?<=${WORD})(?!${WORD}))`;
const fold = (s) => s.normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '');
const compileMotif = (src) => new RegExp(fold(src).replace(/\\\\|\\b/g, (m) => (m === '\\b' ? EDGE : m)), 'iu');
const codePoint = (n) => (n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : '');
export function decode(text) {
  const once = (t) => t.replace(/\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})|&#[xX]([0-9a-fA-F]{1,6});?|&#(\d{1,7});?|&([A-Za-z])(?:acute|grave|circ|uml|cedil|tilde|ring|slash|caron);|&(amp|lt|gt|quot|apos|nbsp|shy);/g,
    (m, a, b, c, d, e, letter, named) => (letter ? letter : named ? { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', shy: '' }[named] : codePoint(parseInt(a || b || c || d || e, a || b || c || d ? 16 : 10))));
  return once(once(text));
}
export const views = (line) => [...new Set([fold(line), fold(decode(line))])];
const flatten = (text) => text.split('\n').map((l) => l.replace(/^\s*(\/\/+|\/?\*+\/?|#+)\s?/, '')).join(' ').replace(/\*\/|\/\*/g, ' ').replace(/\s+/g, ' ');
// the two texts a good list must match (built here, not written whole, so that this file does not match them itself)
const WITNESS = ['export', 'witness', '7f3a'].join('-');
const WITNESS_ACCENT = ['export', 'witness'].join('-') + String.fromCharCode(0x65, 0x301);

/** The compiled list of a motifs file; throws (code 2) when the file is missing, too short or does not match its witnesses. */
export function loadMotifs(file) {
  let text;
  try { text = fs.readFileSync(file, 'utf8'); } catch { throw Object.assign(new Error('the list of motifs is not readable'), { code: 2 }); }
  const motifs = [];
  text.split('\n').forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith(';')) return;
    try { motifs.push(compileMotif(line)); } catch { throw Object.assign(new Error(`the list of motifs: line ${i + 1} is not a valid expression`), { code: 2 }); }
  });
  if (motifs.length < 5) throw Object.assign(new Error('the list of motifs is too short to trust'), { code: 2 });
  if (!motifs.some((m) => m.test(WITNESS)) || !motifs.some((m) => views(` ${WITNESS_ACCENT} `).some((v) => m.test(v)))) {
    throw Object.assign(new Error('the list of motifs does not match its witness texts: it is broken'), { code: 2 });
  }
  return motifs;
}

/** The public words of scripts/check-private.allow.txt (or --allow <file>) as regular expressions, tested on the whole word. */
export function loadAllow(file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return []; }
  return text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith(';')).map((l) => new RegExp(l, 'iu'));
}
const WORD_CHARS = /[\p{L}\p{N}_\-./:#@]/u;
/** The run of word characters around [start, end) in `text`, without the dots and colons that only end a sentence. */
function wordAround(text, start, end) {
  let a = start, b = end;
  while (a > 0 && WORD_CHARS.test(text[a - 1])) a--;
  while (b < text.length && WORD_CHARS.test(text[b])) b++;
  return text.slice(a, b).replace(/^[.:/]+|[.:]+$/g, '');
}
/** True when every place `motif` matches in `text` lies inside a word of the allow list. */
function onlyAllowed(motif, text, allow) {
  if (!allow.length) return false;
  const re = new RegExp(motif.source, motif.flags.includes('g') ? motif.flags : motif.flags + 'g');
  let any = false;
  for (const m of text.matchAll(re)) {
    if (!m[0]) continue;
    any = true;
    const w = wordAround(text, m.index, m.index + m[0].length);
    if (!allow.some((a) => a.test(w))) return false;
  }
  return any;
}

// ---- generic secrets: the patterns that need no list ----
export const SECRET_RULES = [
  ['private key block', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['AWS access key', /\b(AKIA|ASIA)[0-9A-Z]{16}\b/],
  ['GitHub token', /\bgh[pousr]_[A-Za-z0-9]{30,}\b|\bgithub_pat_[A-Za-z0-9_]{30,}\b/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['API key (sk-)', /\bsk-[A-Za-z0-9_-]{20,}/],
  ['Google API key', /\bAIza[0-9A-Za-z_-]{35}\b/],
  ['JSON web token', /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/],
  ['Telegram bot token', /\b\d{8,10}:[A-Za-z0-9_-]{35}\b/],
  ['e-mail address', /[\w.+-]+@(?![A-Za-z0-9.-]*(?:example\.(?:com|org|net)|users\.noreply\.github\.com|github\.com|anthropic\.com)\b)[A-Za-z0-9-]+\.[A-Za-z]{2,}/]
];

/**
 * Looks into one text. `where` names it (a file, « commit abc1234 message »), `base` is added to the line numbers.
 * -> [{ where, line, rule }] (a line is 0 when the motif was found across lines).
 */
export function scanText(where, text, motifs, { generic = true, allow = [] } = {}) {
  const hits = [];
  const found = new Set();
  text.split('\n').forEach((line, n) => {
    for (const [i, m] of motifs.entries()) {
      const seen = views(line).filter((v) => m.test(v));
      if (!seen.length) continue;
      found.add(i); // matched here, allowed or not: the across-lines look below is for what no single line shows
      if (!seen.every((v) => onlyAllowed(m, v, allow))) hits.push({ where, line: n + 1, rule: `personal motif #${i + 1}` });
    }
    if (!generic) return;
    for (const v of [line, decode(line)]) for (const [name, re] of SECRET_RULES) if (re.test(v)) hits.push({ where, line: n + 1, rule: `secret pattern: ${name}` });
  });
  const whole = views(flatten(text));
  for (const [i, m] of motifs.entries()) if (!found.has(i) && whole.some((v) => m.test(v) && !onlyAllowed(m, v, allow))) hits.push({ where, line: 0, rule: `personal motif #${i + 1} (across lines)` });
  return hits;
}

const git = (args, opts = {}) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'], ...opts });
const isText = (buf) => !buf.includes(0);
/** A file name that holds a motif: the first rule found, line 0. */
function nameHits(name, motifs, allow = []) {
  const i = motifs.findIndex((m) => views(name).some((v) => m.test(v) && !onlyAllowed(m, v, allow)));
  return i < 0 ? [] : [{ where: name, line: 0, rule: `personal motif #${i + 1} (in the file name)` }];
}

function scanTree(motifs, opts) {
  const files = git(['ls-files', '-z', '--cached', '--others', '--exclude-standard']).split('\0').filter(Boolean);
  const hits = [];
  for (const f of files) {
    hits.push(...nameHits(f, motifs, opts.allow));
    let buf;
    try { buf = fs.readFileSync(f); } catch { continue; }
    if (!isText(buf)) continue;
    hits.push(...scanText(f, buf.toString('utf8'), motifs, opts));
  }
  return { hits, count: files.length, what: 'files of the working tree' };
}

function scanStaged(motifs, opts) {
  const names = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']).split('\0').filter(Boolean);
  const hits = [];
  for (const f of names) {
    hits.push(...nameHits(f, motifs, opts.allow));
    const buf = execFileSync('git', ['show', `:${f}`], { maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    if (isText(buf)) hits.push(...scanText(f, buf.toString('utf8'), motifs, opts));
  }
  // the identity the commit would carry
  for (const v of ['GIT_AUTHOR_IDENT', 'GIT_COMMITTER_IDENT']) {
    try { hits.push(...scanText(v === 'GIT_AUTHOR_IDENT' ? 'the author of the commit' : 'the committer of the commit', git(['var', v]), motifs, opts)); } catch { /* no identity set: git refuses the commit by itself */ }
  }
  return { hits, count: names.length, what: 'staged files and the identity of the commit' };
}

function scanMessage(motifs, opts, file) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8').split('\n').filter((l) => !l.startsWith('#')).join('\n'); } catch { throw Object.assign(new Error('message file'), { code: 2 }); }
  return { hits: scanText('the commit message', text, motifs, opts), count: 1, what: 'commit message' };
}

function scanHistory(motifs, opts, base) {
  const range = base ? [`${base}..HEAD`] : ['HEAD'];
  const SEP = '\u001e';
  // %x1e starts a commit: hash, author, author address, committer, committer address, then the message; the patch follows the message
  const log = git(['log', '--no-color', '-p', '--no-ext-diff', '-U0', '--topo-order', `--format=${SEP}%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1f`, ...range]);
  const commits = log.split(SEP).filter(Boolean);
  const hits = [];
  for (const c of commits) {
    const [hash, an, ae, cn, ce, message, patch = ''] = c.split('\u001f');
    const id = `commit ${hash.slice(0, 7)}`;
    hits.push(...scanText(`${id} author`, `${an}\n${ae}`, motifs, opts), ...scanText(`${id} committer`, `${cn}\n${ce}`, motifs, opts), ...scanText(`${id} message`, message, motifs, opts));
    const added = patch.split('\n').filter((l) => l.startsWith('+') && !l.startsWith('+++')).map((l) => l.slice(1)).join('\n');
    const names = patch.split('\n').filter((l) => l.startsWith('+++ ')).map((l) => l.slice(4));
    for (const n of names) hits.push(...nameHits(n, motifs, opts.allow).map((h) => ({ ...h, where: `${id} file name` })));
    hits.push(...scanText(`${id} added lines`, added, motifs, opts));
  }
  return { hits, count: commits.length, what: `commits (authors, committers, messages, added lines)` };
}

function main(argv) {
  let mode = 'tree', base = null, require = false, allowFile = new URL('./check-private.allow.txt', import.meta.url).pathname, file = process.env.HUB_PRIVATE_MOTIFS || process.env.EXPORT_MOTIFS || '';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--tree') mode = 'tree';
    else if (a === '--staged') mode = 'staged';
    else if (a === '--history') { mode = 'history'; if (argv[i + 1] && !argv[i + 1].startsWith('--')) base = argv[++i]; }
    else if (a === '--message') { mode = 'message'; base = argv[++i] || ''; }
    else if (a === '--require-motifs') require = true;
    else if (a === '--motifs') file = argv[++i] || '';
    else if (a === '--allow') allowFile = argv[++i] || '';
    else { console.error(`unknown option ${a}`); return 2; }
  }
  let motifs = [];
  if (file) {
    try { motifs = loadMotifs(file); } catch (e) { console.error(`check-private: ${e.message}`); return e.code || 2; }
  } else if (require) {
    console.error('check-private: no list of motifs (set HUB_PRIVATE_MOTIFS to its path): refusing to say the tree is clean');
    return 2;
  } else {
    console.error('check-private: no list of motifs (HUB_PRIVATE_MOTIFS): only the generic secret patterns are checked');
  }
  let result;
  try {
    const opts = { generic: true, allow: loadAllow(allowFile) };
    result = mode === 'message' ? scanMessage(motifs, opts, base) : mode === 'staged' ? scanStaged(motifs, opts) : mode === 'history' ? scanHistory(motifs, opts, base) : scanTree(motifs, opts);
  } catch (e) { console.error(`check-private: cannot read the repository (${e.code || 'git failed'})`); return 2; }
  const { hits, count, what } = result;
  for (const h of hits) console.log(`FOUND  ${h.where}${h.line ? `:${h.line}` : ''}  ${h.rule}`);
  console.log(`check-private (${mode}): ${count} ${what}, ${motifs.length} personal motifs, ${SECRET_RULES.length} secret patterns, ${hits.length} hit(s)`);
  return hits.length ? 1 : 0;
}

import { fileURLToPath } from 'node:url';
if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) process.exitCode = main(process.argv.slice(2));
