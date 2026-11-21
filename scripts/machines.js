#!/usr/bin/env node
// The machines settings file of the hub (HUB_MACHINES_FILE), read again by the hub when it changes: no restart.
//
//   node scripts/machines.js list
//   node scripts/machines.js add <name> sha256:<64 hex>    the machine made its token and gave its fingerprint (preferred:
//                                                          no secret travels)
//   node scripts/machines.js add <name> --generate         a new token, printed ONCE here, to carry to the machine
//   node scripts/machines.js revoke <name>                 its connection is closed within seconds; kept as revoked
//   node scripts/machines.js remove <name>
// The file: --file <path>, else HUB_MACHINES_FILE. Only fingerprints are written, never a clear token.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

const args = process.argv.slice(2);
const fileAt = args.indexOf('--file');
const file = fileAt >= 0 ? args.splice(fileAt, 2)[1] : process.env.HUB_MACHINES_FILE;
const [cmd, name, spec] = args;

function fail(text) { console.error(text); process.exit(2); }
if (!file) fail('No file: pass --file <path> or set HUB_MACHINES_FILE');

function read() {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) {
    if (e.code === 'ENOENT') return { machines: {} };
    fail(`${file}: unreadable (${e.code || 'invalid JSON'})`);
  }
}
function write(data) {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(tmp, file);
}
const checkName = (n) => { if (!/^[\w.-]{1,32}$/.test(n || '')) fail('name: 1 to 32 letters, digits, ".", "_" or "-"'); };

const data = read();
data.machines ||= {};
switch (cmd) {
  case 'list':
    for (const [n, e] of Object.entries(data.machines)) {
      console.log(`${n}\t${e.revoked ? 'revoked' : 'active'}\tsha256:${String(e.token_sha256).slice(0, 12)}…\t${e.added_at || ''}`);
    }
    break;
  case 'add': {
    checkName(name);
    let digest, token;
    if (spec === '--generate') {
      token = crypto.randomBytes(32).toString('base64url');
      digest = crypto.createHash('sha256').update(token, 'utf8').digest('hex');
    } else {
      const m = /^sha256:([0-9a-f]{64})$/i.exec(spec || '');
      if (!m) fail('add <name> sha256:<64 hex> | --generate');
      digest = m[1].toLowerCase();
    }
    data.machines[name] = { token_sha256: digest, revoked: false, added_at: new Date().toISOString() };
    write(data);
    console.log(`${name} added (fingerprint sha256:${digest.slice(0, 12)}…). The hub accepts it within 5 s.`);
    if (token) console.log(`Token (shown once, put it in the machine's settings, never in a room or a repository):\n${token}`);
    break;
  }
  case 'revoke':
    checkName(name);
    if (!data.machines[name]) fail(`${name}: unknown`);
    data.machines[name].revoked = true;
    data.machines[name].revoked_at = new Date().toISOString();
    write(data);
    console.log(`${name} revoked: its connection is closed within 5 s.`);
    break;
  case 'remove':
    checkName(name);
    delete data.machines[name];
    write(data);
    console.log(`${name} removed.`);
    break;
  default:
    fail('usage: machines.js [--file <path>] list | add <name> sha256:<hex>|--generate | revoke <name> | remove <name>');
}
