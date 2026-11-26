// Send queue: what a user sends (room messages, photos, files, voice notes, tasks) is kept on the device the moment they press
// Send, then sent in order, exactly once. Server down, network cut, page reloaded or app killed: the item stays in the queue
// and leaves by itself (growing delay 0.5 s -> 30 s, and at once when the network or the tab comes back). A final refusal
// by the server (4xx) keeps it visible as « failed » to retry or delete by hand. The client_id of each item makes a re-send
// harmless when the server honours it: the server answers the first result instead of posting twice.
// An item that keeps failing (or whose send no longer answers) never holds back what follows: after HOLD_TRIES attempts it
// no longer blocks its room: it is only retried by its own delay (spaced up to 30 s), by Retry, or by the network coming back
// (if it failed for lack of network), and it is shown with its reason, « Retry » and « Delete ». A send that is dropped
// (no answer) or deleted is really cancelled (abort signal).
// A server that is down or restarting (a deployment cuts it for a few tens of seconds) is not a failure of the item: when a send
// fails like that (network error, 502/503/504 of the proxy), the queue asks the health probe (`probe`) whether the server answers.
// If not, it enters OUTAGE: nothing leaves, no attempt is counted (the item never becomes « not sent »), the probe is repeated
// with a growing delay (1 s -> 10 s), and the moment it answers everything waiting leaves at once, in order (the client_id keeps it
// to one copy). The page shows « Central redémarre, envoi dès son retour » meanwhile (outage.kind: 'restart' | 'unreachable').
// Pure logic (storage, send, probe and timers are injected): testable without a browser.
//
// Storage names: localStorage key `<prefix>.outbox`, IndexedDB database `<prefix>-outbox`. The default prefix keeps the names
// the first version used (QUEUE_KEY, DEFAULT_DB), so an item queued by an older page is still found and sent by this one. Another page picks its own
// prefix (storageNames('my-app')).

export const QUEUE_KEY = 'central.outbox';
export const DEFAULT_DB = 'central-outbox';
/** The storage names for a prefix: { key (localStorage), db (IndexedDB) }. No prefix: the names above, spelled out so that a
 *  rename can never pass unnoticed (a queue under another name would strand what an older page left in the old one). */
export const storageNames = (prefix) => {
  if (prefix === undefined) return { key: QUEUE_KEY, db: DEFAULT_DB };
  if (!/^[A-Za-z0-9_.-]{1,40}$/.test(prefix)) throw new Error('invalid storage prefix');
  return { key: `${prefix}.outbox`, db: `${prefix}-outbox` };
};
const MAX_DELAY_MS = 30000;
/** Failed attempts beyond which an item no longer holds back what follows it in its room. */
export const HOLD_TRIES = 3;
/** A send with no answer or sign of life (progress) for this long is abandoned, counted as a passing failure. */
export const STALL_MS = 90000;

/** What a gateway says when the server behind it is down (a deployment): not a verdict on the message. */
export const GATEWAY_DOWN = new Set([502, 503, 504]);
/** Probe spacing during an outage: 1 s, 2 s, 4 s, 8 s, then 10 s (a deployment lasts tens of seconds: the return is seen fast);
 *  30 s after OUTAGE_LONG probes (a real breakdown: no need to keep asking so often), ±20 % against tabs moving in step. */
export const OUTAGE_MAX_DELAY_MS = 10000, OUTAGE_LONG = 40;
export const outageDelay = (probes, random = Math.random) => Math.round((probes >= OUTAGE_LONG ? 30000 : Math.min(OUTAGE_MAX_DELAY_MS, 1000 * 2 ** Math.max(0, probes))) * (0.8 + 0.4 * random()));
/** A server told it is restarting (WebSocket closed with 1012 « Service Restart ») counts for this long. */
export const RESTART_NOTICE_MS = 120000;

/** An item the server itself answered (a refusal, an error: not a gateway's « server down »): the outage does not speak for it. */
export const answered = (it) => !!it?.status && !GATEWAY_DOWN.has(it.status);

/** An item that is still waiting but has failed too often to hold back what follows (shown with its error). */
export const isStuck = (it) => it?.state === 'waiting' && (it.tries || 0) >= HOLD_TRIES;

/** The words of the failure reasons. French is the default (as the first version had it); REASONS_EN is the English set.
 *  tooBig(mb) gets the size limit read from the server text, or undefined. */
export const REASONS_FR = {
  tooBig: (mb) => (mb ? `fichier trop gros, ${mb} Mo au plus` : 'fichier trop gros'),
  storageFull: 'espace de stockage plein', emptyFile: 'fichier vide', fileGone: 'fichier plus disponible sur l’appareil',
  sessionExpired: 'session expirée, reconnecte-toi', forbidden: 'refusé par le serveur', notFound: 'salon introuvable',
  badType: 'type de fichier refusé', tooMany: 'trop d’envois d’un coup, nouvel essai bientôt', noAnswer: 'le serveur ne répond pas',
  groupPending: 'les autres pièces du message ne sont pas encore parties', cutOff: 'envoi coupé en route',
  serverDown: 'serveur indisponible', offline: 'coupure réseau', refused: (status) => `refusé par le serveur (erreur ${status})`,
  outageRestart: 'Central redémarre, envoi dès son retour', outageUnreachable: 'Central injoignable, envoi dès son retour'
};
export const REASONS_EN = {
  tooBig: (mb) => (mb ? `file too large, ${mb} MB at most` : 'file too large'),
  storageFull: 'storage full', emptyFile: 'empty file', fileGone: 'file no longer available on the device',
  sessionExpired: 'session expired, sign in again', forbidden: 'refused by the server', notFound: 'room not found',
  badType: 'file type refused', tooMany: 'too many sends at once, trying again soon', noAnswer: 'the server is not answering',
  groupPending: 'the other parts of the message have not left yet', cutOff: 'send interrupted',
  serverDown: 'server unavailable', offline: 'network down', refused: (status) => `refused by the server (error ${status})`,
  outageRestart: 'Central is restarting, sending as soon as it is back', outageUnreachable: 'Central is unreachable, sending as soon as it is back'
};

/** The words of an outage (outage.kind), for the bubbles, the tags and the status pill. */
export const outageText = (kind, reasons = REASONS_FR) => (kind === 'restart' ? reasons.outageRestart : reasons.outageUnreachable);

/** Why a send failed, in the reader's words, from the HTTP status and the raw server text (kept in the log). */
export function errorText({ status, error } = {}, reasons = REASONS_FR) {
  const e = String(error || '');
  if (status === 413) return reasons.tooBig((/max\D{0,3}(\d+)\s*(?:MB|Mo)/i.exec(e) || [])[1]);
  if (status === 507) return reasons.storageFull;
  if (/empty file/i.test(e)) return reasons.emptyFile;
  if (status === 410) return reasons.fileGone;
  if (status === 401) return reasons.sessionExpired;
  if (status === 403) return reasons.forbidden;
  if (status === 404) return reasons.notFound;
  if (status === 415) return reasons.badType;
  if (status === 429) return reasons.tooMany;
  // The patterns below are also the texts this queue and its first host raise themselves (« Pas de réponse du serveur »…)
  if (status === 408 || /pas de réponse|ne répond pas|time(d)? ?out/i.test(e)) return reasons.noAnswer;
  if (/(photos|pièces) du groupe/i.test(e)) return reasons.groupPending;
  if (/interrupted|aborted|interrompu|coupé/i.test(e)) return reasons.cutOff;
  if (status >= 500) return reasons.serverDown;
  if (!status) return reasons.offline;
  return reasons.refused(status);
}

/** A passing failure (keep and retry) or a final refusal (4xx: the server read it and said no). */
export function isTransient(err) {
  const s = err?.status;
  // 401: the session must be redone, the message waits for the sign-in; 408/425/429: « later »
  return !s || s >= 500 || s === 401 || s === 408 || s === 425 || s === 429;
}

/** Delay before the n-th new attempt: 0.5 s, 1 s, 2 s… capped at 30 s, ±20 % so that tabs do not move in step. */
export function retryDelay(tries, random = Math.random) {
  const base = Math.min(MAX_DELAY_MS, 500 * 2 ** Math.max(0, tries - 1));
  return Math.round(base * (0.8 + 0.4 * random()));
}

// Order is kept per room (messages and files mixed) and for tasks; a failure in one does not hold back the others
const laneOf = (it) => (it.kind === 'todo' ? 'todo' : `thread:${it.thread}`);

export const newClientId = () => Array.from(globalThis.crypto.getRandomValues(new Uint8Array(12)), b => b.toString(16).padStart(2, '0')).join('');

/** Old format (text only: { client_id, thread, content, reply_to }) -> typed item. Nothing is lost when a page is updated. */
function normalize(it) {
  if (!it || typeof it !== 'object' || typeof it.client_id !== 'string') return null;
  if (it.kind) return { tries: 0, state: 'waiting', next_at: 0, ...it };
  if (typeof it.content !== 'string') return null;
  return {
    client_id: it.client_id, kind: 'message', thread: it.thread, created_at: it.created_at || new Date().toISOString(),
    payload: { content: it.content, ...(it.reply_to ? { reply_to: it.reply_to } : {}) }, tries: 0, state: 'waiting', next_at: 0
  };
}

/** Files in memory only (tests, or IndexedDB unavailable). */
export function memoryBlobs() {
  const m = new Map();
  return { put: async (k, b) => { m.set(k, b); }, get: async (k) => m.get(k) || null, delete: async (k) => { m.delete(k); }, keys: async () => [...m.keys()], m };
}

/** The queue's files in IndexedDB (a photo, a voice note survive a reload; localStorage only takes text). `name`: the database,
 *  storageNames(prefix).db for another page than the first one. */
export function idbBlobs(name = 'central-outbox', idb = globalThis.indexedDB) {
  let opening = null;
  const open = () => opening ||= new Promise((resolve, reject) => {
    if (!idb) return reject(new Error('IndexedDB indisponible'));
    const r = idb.open(name, 1);
    r.onupgradeneeded = () => r.result.createObjectStore('blobs');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  const run = (mode, fn) => open().then(db => new Promise((resolve, reject) => {
    const tx = db.transaction('blobs', mode);
    const req = fn(tx.objectStore('blobs'));
    tx.oncomplete = () => resolve(req?.result);
    tx.onerror = tx.onabort = () => reject(tx.error);
  }));
  return {
    put: (k, b) => run('readwrite', s => s.put(b, k)),
    get: (k) => run('readonly', s => s.get(k)).then(v => v || null),
    delete: (k) => run('readwrite', s => s.delete(k)),
    keys: () => run('readonly', s => s.getAllKeys())
  };
}

/**
 * storage: localStorage (or equivalent); send(item, { blob, alive, signal }) -> result, or rejects an error { status? };
 * onChange(event): { type: 'added'|'sending'|'waiting'|'failed'|'sent'|'removed'|'reloaded', item, result?, error? };
 * prefix: the storage prefix (see storageNames; the key is `<prefix>.outbox`), or key to give the whole key.
 * probe(): -> { up: true } | { up: false, status } : asks the server's health (a few seconds at most, never rejects). Without it, no
 * outage mode: a failure counts as an attempt, as always. An error with `foreign: true` (a 4xx page of the proxy, no JSON body) is treated
 * like a gateway error. Outage events: { type: 'outage', outage } (outage null = over).
 */
export function createSendQueue({ storage, prefix, key = storageNames(prefix).key, send, blobs = memoryBlobs(), onChange = () => {}, now = Date.now,
  setTimer = (fn, ms) => setTimeout(fn, ms), clearTimer = (t) => clearTimeout(t), random = Math.random, stallMs = STALL_MS, probe = null } = {}) {
  let items = [];
  const local = new Map(); // client_id -> Blob kept in memory (immediate send without reading IndexedDB, and a fallback if it refuses)
  let sending = null, running = null, again = false, timer = null, loaded = false;
  let current = null; // AbortController of the send in progress: dropped (no answer) or deleted = really cancelled
  let outage = null; // { since, kind: 'restart' | 'unreachable', probes } while the server does not answer (nothing leaves)
  let probeTimer = null, probing = false, restartNoticeAt = 0;

  function read() {
    try { const raw = JSON.parse(storage?.getItem(key) || '[]'); return Array.isArray(raw) ? raw.map(normalize).filter(Boolean) : []; } catch { return []; }
  }
  const gone = new Set(); // client_ids sent or removed here: not to be taken back from the storage
  function save() {
    try {
      // Another tab may have added an item whose « storage » event has not reached this one yet: it is taken over
      // instead of being overwritten (otherwise it would vanish from the storage, then from that tab at its next reload)
      const known = new Set(items.map(it => it.client_id));
      const theirs = read().filter(it => !known.has(it.client_id) && !gone.has(it.client_id));
      storage?.setItem(key, JSON.stringify(theirs.length ? [...items, ...theirs] : items));
    } catch { /* private mode or storage full: the queue lives in memory */ }
  }
  const emit = (type, item, extra) => { try { onChange({ type, item, ...extra }); } catch { /* the display must never break the queue */ } };
  const find = (id) => items.find(it => it.client_id === id);

  function schedule() {
    clearTimer(timer);
    timer = null;
    if (outage) return; // the probe wakes the queue, not the items' own delays
    // Order is kept within each lane (room, tasks): what counts is the time of its head (and of what follows a head that
    // no longer holds back), the nearest one wakes the queue
    const due = [], held = new Set();
    for (const it of items) {
      if (it.state !== 'waiting' || held.has(laneOf(it))) continue;
      due.push(it);
      if (!isStuck(it)) held.add(laneOf(it));
    }
    if (!due.length) return;
    const wait = Math.max(0, Math.min(...due.map(it => (it.next_at || 0) - now())));
    timer = setTimer(() => { timer = null; flush(); }, wait);
  }

  // --- Outage: the server does not answer (restart, breakdown) ---
  // A restart is the most telling reading: once seen (gateway error, or the server's own notice), the outage keeps that name
  const kindOf = (status) => (outage?.kind === 'restart' || status > 0 || now() - restartNoticeAt < RESTART_NOTICE_MS ? 'restart' : 'unreachable'); // status > 0: the proxy answered, Central behind it did not
  const emitOutage = () => emit('outage', null, { outage: outage ? { ...outage } : null });
  function startOutage(status, firstProbeMs) {
    const kind = kindOf(status);
    if (!outage) outage = { since: now(), kind, probes: 0 };
    else if (outage.kind !== kind) outage.kind = kind;
    else return;
    clearTimer(timer); timer = null;
    emitOutage();
    scheduleProbe(firstProbeMs);
  }
  function scheduleProbe(delay = outageDelay(outage?.probes || 0, random)) {
    clearTimer(probeTimer);
    probeTimer = outage ? setTimer(() => { probeTimer = null; runProbe(); }, delay) : null;
  }
  async function runProbe() {
    if (!outage || probing || !probe) return;
    probing = true;
    let r;
    try { r = await probe(); } catch { r = { up: false }; }
    probing = false;
    if (!outage) return;
    if (r?.up) return endOutage();
    outage.probes++;
    const kind = kindOf(r?.status);
    if (kind !== outage.kind) { outage.kind = kind; emitOutage(); }
    scheduleProbe();
  }
  function endOutage() {
    const was = outage;
    outage = null;
    clearTimer(probeTimer); probeTimer = null;
    for (const it of items) if (it.state === 'waiting' && !(isStuck(it) && answered(it))) it.next_at = 0; // everything leaves at once, in order (but not a « Not sent » item the server refuses: it keeps its delay)
    save();
    emit('outage', null, { outage: null, was });
    flush();
  }
  /** Is the failed send a sign that the server is down (and not a verdict on the item)? Asks the probe, unless it is already known. */
  async function serverIsDown(err) {
    // Only a failure that says nothing about the message: no answer at all (network, timeout, watchdog) or a gateway's own error
    // `foreign`: a 4xx that is not Central's own answer (no JSON body: a proxy page while the container is swapped, « 404 » read as
    // « salon introuvable »). Central's own refusals always carry a JSON error: those stay final, never sent again in a loop.
    if (!probe || (err?.status && !GATEWAY_DOWN.has(err.status) && !err.foreign)) return false;
    if (outage) return true;
    let r;
    try { r = await probe(); } catch { r = { up: false }; }
    if (r?.up) return false; // the server answers: the failure was this send's own (counted as an attempt)
    startOutage(err?.status || r?.status);
    return true;
  }

  /** Bounded send: with no answer or sign of life (alive()) for stallMs it is cancelled (signal) and the queue goes on;
   *  Delete during the send cancels it the same way. run(alive, signal) must pass the signal on to its request. */
  function bounded(run) {
    const ctrl = new AbortController();
    current = ctrl;
    return new Promise((resolve, reject) => {
      let t = null, over = false;
      const end = (fn, v) => { if (over) return; over = true; clearTimer(t); t = null; if (current === ctrl) current = null; fn(v); };
      const alive = () => {
        if (over) return;
        clearTimer(t);
        t = setTimer(() => ctrl.abort(Object.assign(new Error('Pas de réponse du serveur'), { stalled: true })), stallMs);
      };
      ctrl.signal.addEventListener('abort', () => end(reject, ctrl.signal.reason));
      alive();
      Promise.resolve().then(() => run(alive, ctrl.signal)).then((v) => end(resolve, v), (e) => end(reject, e));
    });
  }

  async function blobOf(id) {
    if (local.has(id)) return local.get(id);
    try { return await blobs.get(id); } catch { return null; }
  }

  async function drain() {
    for (;;) {
      again = false;
      const blocked = new Set(); // lanes (room, tasks) whose head is waiting: the rest of that lane waits behind it
      for (const id of items.map(x => x.client_id)) {
        if (outage) break; // the server does not answer: nothing leaves until the probe sees it back
        const it = find(id);
        if (!it || it.state !== 'waiting') continue; // deleted meanwhile, or failed (does not stop what follows from leaving)
        const lane = laneOf(it);
        if (blocked.has(lane)) continue;
        if ((it.next_at || 0) > now()) {
          // Order is kept: nothing overtakes a waiting item. Unless it has failed too often: what follows leaves without it
          if (!isStuck(it)) blocked.add(lane);
          continue;
        }
        sending = id;
        emit('sending', it);
        let result;
        try {
          // Reading the file included: an IndexedDB that stops answering does not freeze the queue either
          result = await bounded(async (alive, signal) => {
            const blob = it.blob ? await blobOf(id) : undefined;
            // Dropped or deleted during the read: nothing leaves
            if (signal.aborted || !find(id)) throw signal.reason || new Error('Envoi annulé');
            if (it.blob && !blob) throw Object.assign(new Error('Fichier non conservé sur l\'appareil'), { status: 410 });
            return send(it, { blob, alive, signal });
          });
        } catch (err) {
          sending = null;
          const cur = find(id); // another tab may have reloaded the queue during the send
          if (!cur) continue;
          // Server down or restarting: not the item's fault, so not an attempt (it never turns « not sent »); it leaves when the probe sees the server back
          if (await serverIsDown(err)) {
            cur.next_at = 0;
            cur.error = String(err?.message || err || 'échec').slice(0, 200);
            cur.status = err?.status || null;
            save();
            emit('waiting', cur, { error: err, outage: true });
            continue;
          }
          cur.tries = (cur.tries || 0) + 1;
          cur.error = String(err?.message || err || 'échec').slice(0, 200);
          cur.status = err?.status || null;
          if (isTransient(err)) {
            cur.next_at = now() + retryDelay(cur.tries, random);
            save();
            emit('waiting', cur, { error: err });
            // a failing task service or room does not block the other rooms; an item that has failed too often no longer
            // holds back its own
            if (!isStuck(cur)) blocked.add(lane);
            continue;
          }
          cur.state = 'failed';
          save();
          emit('failed', cur, { error: err });
          continue;
        }
        sending = null;
        items = items.filter(x => x.client_id !== id);
        gone.add(id);
        save();
        local.delete(id);
        if (it.blob) blobs.delete(id).catch(() => {});
        emit('sent', it, { result });
      }
      if (!again) break;
    }
    schedule();
  }

  /** Sends what is due. One pass at a time; a call during a pass starts another right after it. */
  function flush() {
    if (running) { again = true; return running; }
    // a call that came while the pass was ending (after its last look, before `running` is cleared) asks for another pass
    running = drain().finally(() => { running = null; if (again) { again = false; flush(); } });
    return running;
  }

  return {
    /** Reloads from the storage (start-up, or another tab changed the queue). */
    load() {
      const fresh = read();
      const mine = new Map(items.map(it => [it.client_id, it]));
      // An item being sent here keeps its in-memory state
      items = fresh.map(it => (it.client_id === sending && mine.has(it.client_id) ? mine.get(it.client_id) : it));
      // Page (re)loaded: what was waiting leaves at once, without finishing the previous page's delay
      if (!loaded) for (const it of items) it.next_at = 0;
      loaded = true;
      emit('reloaded', null);
      return items;
    },
    /** Adds and starts the send; returns the item. blob: the photo / voice note, copied into IndexedDB in the background
     *  (the send leaves from the in-memory copy without waiting for it: the order of sends stays the order of presses). */
    add({ kind, thread, payload, blob, client_id = newClientId() }) {
      gone.delete(client_id); // put back after a Delete (Undo)
      const it = { client_id, kind, ...(thread !== undefined ? { thread } : {}), payload: payload || {}, created_at: new Date(now()).toISOString(), tries: 0, state: 'waiting', next_at: 0, ...(blob ? { blob: true } : {}) };
      if (blob) {
        local.set(client_id, blob);
        blobs.put(client_id, blob)
          .then(() => { if (!find(client_id)) return blobs.delete(client_id); }) // already gone meanwhile
          .catch(() => { const cur = find(client_id); if (cur) { cur.volatile = true; save(); } }); // too big or refused: kept while the page lives
      }
      // A new send is a sign that things should leave: what was waiting leaves with it, in order. Not an item marked
      // « Not sent » (a video refused for lack of space does not leave again in front of every message)
      for (const x of items) if (x.state === 'waiting' && !isStuck(x)) x.next_at = 0;
      items.push(it);
      save();
      emit('added', it);
      flush();
      return it;
    },
    /** Items (copies); optional filter. */
    list(filter = () => true) { return items.filter(filter).map(it => ({ ...it, sending: it.client_id === sending })); },
    get(id) { const it = find(id); return it ? { ...it, sending: it.client_id === sending } : null; },
    blob: blobOf,
    /** Immediate new attempt of a waiting or failed item. */
    retry(id) {
      const it = find(id);
      if (!it) return false;
      it.state = 'waiting';
      if (outage) runProbe();
      // « Retry » = right now, and what precedes it too (except the other « Not sent » items: each has its own Retry)
      for (const x of items) if (x.state === 'waiting' && (x === it || !isStuck(x))) x.next_at = 0;
      save();
      emit('waiting', it);
      flush();
      return true;
    },
    /** Removes an item from the queue (it will not leave). Being sent: the request is cancelled (if the server already got
     *  it, it is posted anyway; the client_id finds it again if the removal is undone). */
    remove(id) {
      const it = find(id);
      if (!it) return false;
      if (it.client_id === sending) current?.abort(new Error('Envoi annulé'));
      items = items.filter(x => x !== it);
      gone.add(id);
      save();
      local.delete(id);
      if (it.blob) blobs.delete(id).catch(() => {});
      emit('removed', it);
      schedule();
      return true;
    },
    /** Network or tab back: what is waiting leaves at once, in order. Except a « Not sent » item the server refuses (it
     *  answered): it keeps its spaced delay. */
    wake() {
      if (outage) runProbe(); // network or tab back during an outage: look at the server now instead of waiting for the next probe
      let any = false;
      for (const it of items) if (it.state === 'waiting' && it.next_at && !(isStuck(it) && it.status)) { it.next_at = 0; any = true; }
      if (any) save();
      return flush();
    },
    flush,
    /** The outage in progress ({ since, kind, probes }) or null. */
    get outage() { return outage ? { ...outage } : null; },
    /** The server announced its restart (WebSocket closed with 1012): the queue holds back at once, without a failed send to learn it. */
    announceRestart() {
      if (!probe) return;
      restartNoticeAt = now();
      startOutage(undefined, 2500); // the old process may still answer for a moment: the first look comes a little later
    },
    /** IndexedDB files that no longer belong to any item (sent by another tab, queue emptied). */
    async prune() {
      const keep = new Set(items.filter(it => it.blob).map(it => it.client_id));
      try { for (const k of await blobs.keys()) if (!keep.has(k)) await blobs.delete(k); } catch { /* no IndexedDB */ }
    },
    get sending() { return sending; }
  };
}
