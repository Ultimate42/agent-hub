#!/usr/bin/env node
// Refreshes vendor/central-chat from a checkout of the private application that owns those modules (read only: nothing is written there).
//
//   node scripts/import-central-chat.mjs <path-to-the-application> [--motifs <file>] [--no-tests]
//
// It runs the application's own export script (scripts/export-chat-kit.mjs), with this repository's manifest
// (scripts/central-chat-manifest.json) and this repository's vendor/central-chat as the destination. That script
//   1. copies the listed files into a staging folder, with their checksums,
//   2. refuses the export when a file holds a secret or a private detail: generic secret patterns, then a list of personal
//      motifs that lives OUTSIDE both repositories (EXPORT_MOTIFS, or --motifs <file>): the list itself is private,
//   3. runs the exported tests, and only then replaces vendor/central-chat (a refusal leaves it exactly as it was).
// Its report names files, lines and rule numbers, never the text that matched. Nothing is committed: look at `git diff`, then commit.
// Exit code: that of the export script (0 exported, 1 refused by the analysis, 2 any other failure).
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..');

const args = process.argv.slice(2);
const passthrough = [];
let source = null;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--motifs') passthrough.push('--motifs', path.resolve(args[++i] || ''));
  else if (args[i] === '--no-tests') passthrough.push('--no-tests');
  else if (args[i] === '--commit') { console.error('--commit is not offered here: commit yourself, with a neutral author'); process.exit(2); }
  else if (args[i].startsWith('--')) { console.error(`unknown option ${args[i]}`); process.exit(2); }
  else if (!source) source = path.resolve(args[i]);
  else { console.error('one source path only'); process.exit(2); }
}
if (!source) { console.error('usage: node scripts/import-central-chat.mjs <path-to-the-application> [--motifs <file>] [--no-tests]'); process.exit(2); }

const exporter = path.join(source, 'scripts', 'export-chat-kit.mjs');
if (!fs.existsSync(exporter)) { console.error('no scripts/export-chat-kit.mjs in that folder: is it the application checkout?'); process.exit(2); }

const run = spawnSync(process.execPath, [
  exporter, path.join(REPO, 'vendor', 'central-chat'), '--manifest', path.join(REPO, 'scripts', 'central-chat-manifest.json'), ...passthrough
], { stdio: 'inherit', env: { ...process.env, CHAT_KIT_ROOT: source } });
process.exit(run.status ?? 2);
