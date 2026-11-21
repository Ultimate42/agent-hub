// Machines that compute for a service of this deployment (today: a voice service), over one WebSocket each.
//
//   machine ──/machines/ws──▶ hub ◀──/machines/service── service
//
// A machine keeps an outgoing connection open; that connection is its presence ("it is on"). The service keeps one
// connection too. The hub relays, and decides nothing: the service chooses which machine computes what.
//
// Tokens. A machine presents `Authorization: Bearer <token>` in the handshake, checked BEFORE the connection is
// accepted (401 otherwise). The hub only keeps sha256 fingerprints, in a JSON settings file read again when it changes
// (HUB_MACHINES_FILE): adding a machine needs no restart, removing or revoking one closes its live connection. The
// service has its own token (HUB_MACHINE_SERVICE_TOKEN, clear or "sha256:<64 hex>").
//
// Frames.
//   text  : JSON. From the service, `{t, machine, ...}` is sent to that machine without `machine`; from a machine,
//           `{...}` is sent to the service with `machine` added. The hub reads only `t` and `id` (busy or free, and the
//           journal); it never logs a frame's content (a `speak` order carries the text of a message).
//   binary: from a machine, [1 byte n][n bytes job id][payload]; sent to the service as
//           [1 byte m][m bytes machine name][the machine's frame]. Nothing binary flows towards a machine.
//
// Back-pressure. Audio is relayed as it comes. The machine is never held to the pace of a listener: the service writes
// what it receives at once. Only when the service's socket holds more than `relayHighWater` bytes (the service stopped
// reading) does the hub stop reading the machine's socket, until it drains: that protects the hub's memory, nothing
// else. Without a service, audio frames are dropped and the machine is told to cancel that job.
import crypto from 'crypto';
import fs from 'fs';
import { WebSocketServer } from 'ws';
import { parseTokenSpec } from '../config.js';
import { logger } from '../utils/logger.js';

const NAME_RE = /^[\w.-]{1,32}$/;
/** A short printable id (string or finite number), else null: never String() on an object a peer chose. */
const idOf = (v, max = 64) => (typeof v === 'string' ? v.slice(0, max) : (typeof v === 'number' && Number.isFinite(v) ? String(v) : null));
const FROM_MACHINE = new Set(['hello', 'state', 'piece', 'done', 'error', 'pong']);   // what a machine may send to the service
const sha256 = (text) => crypto.createHash('sha256').update(text, 'utf8').digest();

/**
 * The machines file -> {machines: Map name -> {digest: Buffer, revoked: bool}, problems: [text]}.
 * Format: {"machines": {"<name>": {"token_sha256": "<64 hex>", "revoked": false, "note": "..."}}}.
 * A refused entry is reported by its name and reason, never with a value.
 */
export function parseMachinesFile(text) {
  const machines = new Map(), problems = [];
  let data;
  try { data = JSON.parse(text); } catch { return { machines, problems: ['machines file: not valid JSON (no machine accepted)'] }; }
  const entries = data && typeof data.machines === 'object' && !Array.isArray(data.machines) ? data.machines : null;
  if (!entries) return { machines, problems: ['machines file: expected {"machines": {"<name>": {...}}}'] };
  for (const [name, e] of Object.entries(entries)) {
    if (!NAME_RE.test(name)) { problems.push('machines file: a name must be 1 to 32 letters, digits, ".", "_" or "-" (entry ignored)'); continue; }
    const hex = typeof e?.token_sha256 === 'string' ? e.token_sha256 : '';
    if (!/^[0-9a-f]{64}$/i.test(hex)) { problems.push(`machines file: ${name}: token_sha256 must be 64 hexadecimal characters (ignored)`); continue; }
    machines.set(name, { digest: Buffer.from(hex, 'hex'), revoked: e.revoked === true });
  }
  return { machines, problems };
}

/** The bearer token of an upgrade request ('' when absent). Never from the URL. */
export function bearerOf(req) {
  const auth = req.headers?.authorization || '';
  return auth.startsWith('Bearer ') ? auth.slice(7).trim() : '';
}

function refuse(socket, status, text) {
  try {
    socket.write(`HTTP/1.1 ${status} ${text}\r\nConnection: close\r\nContent-Type: text/plain\r\nContent-Length: ${text.length}\r\n\r\n${text}`);
  } catch { /* already gone */ }
  socket.destroy();
}

function percentile(values, p) {
  if (!values.length) return null;
  const s = [...values].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.ceil(p * s.length) - 1)];
}

/**
 * The machines endpoint. options: {file, serviceToken, maxPayload, relayHighWater, relayLowWater, heartbeatMs,
 * reloadMs, log}. Returns {handleUpgrade(req, socket, head, path), presence(), reload(), close()}.
 */
export function createMachines(options = {}) {
  const opts = {
    maxPayload: 256 * 1024, relayHighWater: 8 * 1024 * 1024, relayLowWater: 1024 * 1024,
    heartbeatMs: 10000, reloadMs: 5000, log: logger, ...options
  };
  const log = opts.log;
  const service = { digest: null };
  if (opts.serviceToken) {
    const spec = parseTokenSpec(String(opts.serviceToken).trim());
    if (spec.problem) log.warn(`Machines: service token ignored: ${spec.problem}`);
    else service.digest = spec.digest;
  }
  const wss = new WebSocketServer({ noServer: true, maxPayload: opts.maxPayload, perMessageDeflate: false });

  let registry = new Map(); // name -> {digest, revoked}
  let registryStamp = '';
  const live = new Map();   // name -> machine state (connected only)
  const seen = new Map();   // name -> {last_seen, disconnects, last_close} (kept after a disconnection)
  let serviceWs = null;
  let serviceSince = null;

  // Any failure to read the settings (missing, unreadable, a folder, broken JSON) refuses every machine and keeps the hub
  // alive: it must never stop the hub (its rooms) nor accept anyone. An unreadable file is tried again at every tick.
  let lastProblem = null;
  function reload() {
    if (!opts.file) { registry = new Map(); return; }
    let stamp, problem = null, parsed = null;
    try {
      const st = fs.statSync(opts.file);
      if (!st.isFile()) throw Object.assign(new Error('not a file'), { code: 'ENOTFILE' });
      stamp = `${st.mtimeMs}:${st.size}`;
      if (stamp === registryStamp) return;
      parsed = parseMachinesFile(fs.readFileSync(opts.file, 'utf8'));
    } catch (e) {
      problem = e.code === 'ENOENT' ? 'settings file missing' : `settings file unreadable (${e.code || e.name})`;
      stamp = null;   // tried again next time
    }
    registryStamp = stamp;
    if (problem) {
      registry = new Map();
      if (problem !== lastProblem) log.warn(`Machines: ${problem}: no machine accepted`);
    } else {
      for (const p of parsed.problems) log.warn(`Machines: ${p}`);
      registry = parsed.machines;
      log.info('Machines: settings read', { machines: registry.size, revoked: [...registry.values()].filter((m) => m.revoked).length });
    }
    lastProblem = problem;
    // A machine removed, revoked or given a new token loses its connection now
    for (const [name, m] of live) {
      const entry = registry.get(name);
      if (!entry || entry.revoked || !crypto.timingSafeEqual(entry.digest, m.digest)) {
        log.info('Machine token withdrawn: connection closed', { machine: name });
        m.ws.close(4003, 'token withdrawn');
      }
    }
  }
  reload();
  const reloadTimer = setInterval(reload, opts.reloadMs);
  reloadTimer.unref();

  /** The machine a token belongs to, or null (every entry is compared: no early exit on a match by name). */
  function machineOf(token) {
    if (!token) return null;
    const digest = sha256(token);
    let found = null;
    for (const [name, entry] of registry) {
      if (crypto.timingSafeEqual(entry.digest, digest) && !entry.revoked) found = { name, digest };
    }
    return found;
  }

  const isService = (token) => !!(token && service.digest && crypto.timingSafeEqual(sha256(token), service.digest));

  function toService(obj) {
    if (!serviceWs || serviceWs.readyState !== serviceWs.OPEN) return false;
    try { serviceWs.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  function toMachine(m, obj) {
    if (m.ws.readyState !== m.ws.OPEN) return false;
    try { m.ws.send(JSON.stringify(obj)); return true; } catch { return false; }
  }

  // --- machines ----------------------------------------------------------------------------------------------------
  function acceptMachine(ws, who) {
    const old = live.get(who.name);
    if (old) { old.replaced = true; old.ws.close(4000, 'replaced by a new connection'); }
    const m = {
      ws, name: who.name, digest: who.digest, since: new Date().toISOString(), sinceMs: Date.now(), hello: null, state: null,
      job: null, jobSince: null, rtt: [], alive: true, frames: 0, bytes: 0, pauses: 0, jobs: 0, paused: false, replaced: false
    };
    live.set(who.name, m);
    const s = seen.get(who.name) || { disconnects: 0 };
    seen.set(who.name, s);
    log.info('Machine connected', { machine: who.name });
    ws.on('pong', () => { m.alive = true; });
    // No frame, whatever its shape, may stop the hub: anything unexpected is dropped (its error kind logged, never its content)
    ws.on('message', (data, isBinary) => {
      try { fromMachine(m, s, data, isBinary); } catch (err) { log.warn('Machine frame ignored', { machine: m.name, error: err?.name || 'error' }); }
    });
    function fromMachine(m, s, data, isBinary) {
      m.alive = true;
      s.last_seen = new Date().toISOString();
      if (isBinary) return relayAudio(m, data);
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.t !== 'string') return;
      if (msg.t === 'hb') {   // the hub's own heartbeat: round trip hub <-> machine
        const sent = msg.at;
        if (typeof sent === 'number' && Number.isFinite(sent) && Math.abs(Date.now() - sent) < 3600000) {
          m.rtt.push(Date.now() - sent); if (m.rtt.length > 100) m.rtt.shift();
        }
        return;
      }
      if (!FROM_MACHINE.has(msg.t)) return;   // a machine cannot speak for the hub (link_down, machines, machine_up...)
      if (msg.t === 'hello') m.hello = { version: msg.version ?? null, rendering: msg.rendering ?? null, threads: msg.threads ?? null, priority: msg.priority ?? null, platform: msg.platform ?? null };
      if (msg.t === 'hello' || msg.t === 'state') m.state = { loaded: !!msg.loaded, selftest: msg.selftest ?? null, stopping: !!msg.stopping, at: new Date().toISOString() };
      if ((msg.t === 'done' || msg.t === 'error') && m.job !== null && m.job === idOf(msg.id)) {
        log.info('Machine job ended', { machine: m.name, job: m.job.slice(0, 40), ok: msg.t === 'done', kind: msg.t === 'error' ? (idOf(msg.kind, 40) ?? undefined) : undefined, ms: Date.now() - m.jobSince });
        m.job = null; m.jobSince = null;
      }
      toService({ ...msg, machine: m.name });
    }
    ws.on('close', (code) => {
      if (live.get(m.name) === m) live.delete(m.name);
      s.disconnects += 1;
      s.last_close = { at: new Date().toISOString(), code, after_s: Math.round((Date.now() - m.sinceMs) / 1000), job_running: !!m.job };
      log.info('Machine disconnected', { machine: m.name, code, job_running: !!m.job, replaced: m.replaced });
      if (!m.replaced) toService({ t: 'machine_down', machine: m.name, code });
    });
    ws.on('error', (err) => log.warn('Machine socket error', { machine: m.name, error: err.code || err.name }));
    toMachine(m, { t: 'welcome', name: m.name, max_frame: opts.maxPayload });
    toService({ t: 'machine_up', machine: m.name });
  }

  function relayAudio(m, data) {
    m.frames += 1; m.bytes += data.length;
    if (!serviceWs || serviceWs.readyState !== serviceWs.OPEN) {
      const n = data[0];
      const id = data.length > n ? data.subarray(1, 1 + n).toString('latin1') : '';
      if (id && m.dropped !== id) { m.dropped = id; toMachine(m, { t: 'cancel', id }); log.warn('Machine audio without a service: job cancelled', { machine: m.name }); }
      return;
    }
    const name = Buffer.from(m.name, 'latin1');
    serviceWs.send(Buffer.concat([Buffer.from([name.length]), name, data]), { binary: true });
    if (serviceWs.bufferedAmount > opts.relayHighWater && !m.paused) {
      m.paused = true; m.pauses += 1;
      m.ws._socket?.pause();
      log.warn('Machine relay paused: the service does not read', { machine: m.name, buffered: serviceWs.bufferedAmount });
    }
  }

  // Resume machines whose relay was paused once the service's socket drained
  const drainTimer = setInterval(() => {
    const buffered = serviceWs && serviceWs.readyState === serviceWs.OPEN ? serviceWs.bufferedAmount : 0;
    if (buffered > opts.relayLowWater) return;
    for (const m of live.values()) if (m.paused) { m.paused = false; m.ws._socket?.resume(); }
  }, 50);
  drainTimer.unref();

  // Heartbeat: a WebSocket ping (a machine that misses two is dropped) and an application `hb` that measures the round trip
  const heartbeatTimer = setInterval(() => {
    for (const m of live.values()) {
      if (!m.alive) { log.warn('Machine silent: connection dropped', { machine: m.name }); m.ws.terminate(); continue; }
      m.alive = false;
      try { m.ws.ping(); } catch { /* closing */ }
      toMachine(m, { t: 'hb', at: Date.now() });
    }
  }, opts.heartbeatMs);
  heartbeatTimer.unref();

  // --- the service -------------------------------------------------------------------------------------------------
  function acceptService(ws) {
    if (serviceWs) {
      serviceWs.replaced = true; serviceWs.close(4000, 'replaced by a new connection');
      // The jobs of the old service (restarted) are nobody's now: the machines stop them and are free for the new one
      for (const m of live.values()) if (m.job) { toMachine(m, { t: 'cancel', id: m.job }); m.job = null; m.jobSince = null; }
    }
    serviceWs = ws;
    serviceSince = new Date().toISOString();
    log.info('Machine service connected');
    ws.on('message', (data, isBinary) => {
      try { fromService(data, isBinary); } catch (err) { log.warn('Machine service frame ignored', { error: err?.name || 'error' }); }
    });
    function fromService(data, isBinary) {
      if (isBinary) return;
      let msg;
      try { msg = JSON.parse(data.toString()); } catch { return; }
      if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.t !== 'string' || typeof msg.machine !== 'string') return;
      const id = idOf(msg.id);
      const m = live.get(msg.machine);
      if (!m) { toService({ t: 'machine_down', machine: msg.machine.slice(0, 64), ...(id ? { id } : {}), code: 0 }); return; }
      const { machine, ...out } = msg;
      if (out.t === 'speak') {
        if (!id) return;   // a job without a usable id could never be ended
        m.job = id; m.jobSince = Date.now(); m.jobs += 1;
        log.info('Machine job sent', { machine: m.name, job: id.slice(0, 40), pieces: Array.isArray(out.texts) ? out.texts.length : 0 });
      } else if (out.t === 'cancel' && id && m.job === id) {
        log.info('Machine job cancelled', { machine: m.name, job: id.slice(0, 40) });
        m.job = null; m.jobSince = null;
      }
      toMachine(m, out);
    }
    ws.on('close', () => {
      if (serviceWs === ws) {
        serviceWs = null;
        // Nobody receives what the machines compute any more: they stop
        for (const m of live.values()) if (m.job) { toMachine(m, { t: 'cancel', id: m.job }); m.job = null; m.jobSince = null; }
      }
      log.info('Machine service disconnected', { replaced: !!ws.replaced });
    });
    ws.on('error', (err) => log.warn('Machine service socket error', { error: err.code || err.name }));
    toService({ t: 'machines', machines: [...live.values()].map((m) => ({ machine: m.name, since: m.since })) });
    // Each machine says again who it is to the new service
    for (const m of live.values()) toMachine(m, { t: 'hello_again' });
  }

  /** The upgrade of /machines/ws (a machine) or /machines/service (the service); refused before acceptance. */
  function handleUpgrade(req, socket, head, path) {
    reload();
    const token = bearerOf(req);
    if (path === '/machines/service') {
      if (!isService(token)) { log.warn('Machine service refused: bad token'); return refuse(socket, 401, 'Unauthorized'); }
      return wss.handleUpgrade(req, socket, head, (ws) => acceptService(ws));
    }
    const who = machineOf(token);
    if (!who) { log.warn('Machine refused: missing, unknown or revoked token'); return refuse(socket, 401, 'Unauthorized'); }
    return wss.handleUpgrade(req, socket, head, (ws) => acceptMachine(ws, who));
  }

  /** Who is connected, since when, free or busy, what it announces; known machines that are off are listed too. */
  function presence() {
    const names = new Set([...registry.keys(), ...live.keys(), ...seen.keys()]);
    const machines = [...names].sort().map((name) => {
      const m = live.get(name), s = seen.get(name) || {}, entry = registry.get(name);
      const out = { name, known: !!entry, revoked: !!entry?.revoked, connected: !!m, last_seen: s.last_seen || null, disconnects: s.disconnects || 0, last_close: s.last_close || null };
      if (m) Object.assign(out, {
        since: m.since, busy: !!m.job, job_for_s: m.job ? Math.round((Date.now() - m.jobSince) / 100) / 10 : null,
        announced: m.hello, state: m.state,
        rtt_ms: { p50: percentile(m.rtt, 0.5), p95: percentile(m.rtt, 0.95), n: m.rtt.length },
        relay: { frames: m.frames, bytes: m.bytes, pauses: m.pauses, jobs: m.jobs }
      });
      return out;
    });
    return { service: { connected: !!serviceWs, since: serviceWs ? serviceSince : null }, machines };
  }

  function close() {
    clearInterval(reloadTimer); clearInterval(drainTimer); clearInterval(heartbeatTimer);
    for (const m of live.values()) m.ws.terminate();
    serviceWs?.terminate();
    wss.close();
  }

  /** Who presents this token over HTTP: {role: 'service'} or {role: 'machine', name}, or null. */
  function caller(token) {
    reload();
    if (isService(token)) return { role: 'service' };
    const who = machineOf(token);
    return who ? { role: 'machine', name: who.name } : null;
  }

  return { handleUpgrade, presence, reload, close, caller, enabled: () => !!(opts.file || service.digest) };
}
