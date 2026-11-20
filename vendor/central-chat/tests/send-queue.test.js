import { test, describe } from 'node:test';
import assert from 'node:assert';
import { createSendQueue, memoryBlobs, isTransient, retryDelay, QUEUE_KEY, HOLD_TRIES, STALL_MS, isStuck, errorText, storageNames, idbBlobs, REASONS_EN, REASONS_FR } from '../send-queue.js';

const mem = () => { const m = new Map(); return { getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: (k) => m.delete(k), m }; };
const down = (status) => Object.assign(new Error(status ? `HTTP ${status}` : 'Failed to fetch'), status ? { status } : {});

// Horloge et minuteries à la main : rien n'attend vraiment
function clock() {
  const c = { t: 1_000_000, timers: [] };
  c.now = () => c.t;
  c.setTimer = (fn, ms) => { const tm = { fn, at: c.t + ms }; c.timers.push(tm); return tm; };
  c.clearTimer = (tm) => { c.timers = c.timers.filter(x => x !== tm); };
  c.advance = async (ms) => { c.t += ms; for (const tm of c.timers.filter(x => x.at <= c.t)) { c.clearTimer(tm); tm.fn(); } await settle(); };
  return c;
}
const settle = () => new Promise(r => setTimeout(r, 0));

/** Serveur simulé : en panne tant que `fail` est défini ; journal des client_id reçus */
function server() {
  const s = { fail: null, got: [] };
  s.send = async (it, { blob } = {}) => {
    const e = typeof s.fail === 'function' ? s.fail(it) : s.fail;
    if (e) throw e;
    s.got.push({ id: it.client_id, kind: it.kind, content: it.payload.content, blob });
    return { id: s.got.length };
  };
  return s;
}

function make(opts = {}) {
  const c = opts.clock || clock(), storage = opts.storage || mem(), srv = opts.server || server(), events = [];
  const q = createSendQueue({ storage, send: (...a) => srv.send(...a), now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer, random: () => 0.5, blobs: opts.blobs || memoryBlobs(), onChange: (e) => events.push(e) });
  q.load();
  return { q, c, storage, srv, events };
}

describe('File d\'envoi (client)', () => {
  test('serveur HS : le message reste en file, sur l\'appareil, puis part seul au retour du serveur', async () => {
    const { q, c, storage, srv, events } = make();
    srv.fail = down(502);
    const it = q.add({ kind: 'message', thread: 2, payload: { content: 'Message écrit pendant la panne' } });
    await settle();
    assert.equal(srv.got.length, 0);
    assert.equal(JSON.parse(storage.getItem(QUEUE_KEY))[0].client_id, it.client_id, 'gardé dès l\'envoi');
    assert.equal(q.get(it.client_id).state, 'waiting');
    assert.ok(events.some(e => e.type === 'waiting'));
    srv.fail = null;
    await c.advance(500); // premier nouvel essai : 0,5 s
    assert.deepEqual(srv.got.map(g => g.content), ['Message écrit pendant la panne']);
    assert.equal(q.list().length, 0);
    assert.deepEqual(JSON.parse(storage.getItem(QUEUE_KEY)), []);
    assert.equal(events.at(-1).type, 'sent');
  });

  test('survit au rechargement : une nouvelle file sur le même stockage renvoie avec le même client_id', async () => {
    const storage = mem(), srv = server();
    srv.fail = down();
    const first = make({ storage, server: srv });
    const it = first.q.add({ kind: 'message', thread: 1, payload: { content: 'avant rechargement', reply_to: 7 } });
    await settle();
    // la page est rechargée : nouvelle instance, même localStorage
    srv.fail = null;
    const again = make({ storage, server: srv });
    assert.equal(again.q.list()[0].client_id, it.client_id);
    assert.deepEqual(again.q.list()[0].payload, { content: 'avant rechargement', reply_to: 7 });
    await again.q.flush();
    assert.deepEqual(srv.got.map(g => g.id), [it.client_id]);
  });

  test('ancien format de la file (texte seul) repris tel quel au déploiement', async () => {
    const storage = mem();
    storage.setItem(QUEUE_KEY, JSON.stringify([{ client_id: 'abcdef123456', thread: 3, content: 'resté du vieux code', created_at: '2026-11-12T11:48:00Z' }, { bogus: true }]));
    const { q, srv } = make({ storage });
    assert.equal(q.list().length, 1);
    await q.flush();
    assert.deepEqual(srv.got, [{ id: 'abcdef123456', kind: 'message', content: 'resté du vieux code', blob: undefined }]);
  });

  test('l\'ordre est gardé : rien ne double un message en attente, tout part dans l\'ordre au retour', async () => {
    const { q, c, srv } = make();
    srv.fail = down(503);
    q.add({ kind: 'message', thread: 1, payload: { content: 'un' } });
    await settle();
    srv.fail = null;
    // ajouté pendant l'attente : relance la file tout de suite, « un » d'abord
    q.add({ kind: 'message', thread: 1, payload: { content: 'deux' } });
    q.add({ kind: 'message', thread: 2, payload: { content: 'trois' } });
    await settle(); await settle();
    assert.deepEqual(srv.got.map(g => g.content), ['un', 'deux', 'trois']);
    assert.equal(c.timers.length, 0);
  });

  test('délai croissant plafonné à 30 s, et le retour du réseau / de l\'onglet (wake) renvoie sans attendre', async () => {
    assert.deepEqual([1, 2, 3, 4, 5, 6, 7, 8, 12].map(n => retryDelay(n, () => 0.5)), [500, 1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000]);
    assert.ok(retryDelay(3, () => 0) >= 1600 && retryDelay(3, () => 0.999) <= 2400, '±20 %');
    const { q, c, srv } = make();
    srv.fail = down();
    q.add({ kind: 'message', thread: 1, payload: { content: 'x' } });
    await settle();
    for (const ms of [500, 1000, 2000, 4000]) await c.advance(ms);
    const it = q.list()[0];
    assert.equal(it.tries, 5);
    assert.equal(it.next_at - c.t, 8000);
    srv.fail = null;
    await q.wake();
    assert.equal(srv.got.length, 1);
  });

  test('panne passagère ou refus définitif', () => {
    for (const s of [undefined, 0, 500, 502, 503, 504, 401, 408, 425, 429]) assert.equal(isTransient(s === undefined ? new Error('réseau') : { status: s }), true, String(s));
    for (const s of [400, 403, 404, 410, 413, 415, 422]) assert.equal(isTransient({ status: s }), false, String(s));
  });

  test('refusé (4xx) : gardé en échec, n\'empêche pas la suite ; Réessayer le renvoie', async () => {
    const storage = mem(), srv = { got: [], ok: false };
    srv.send = async (it) => { if (it.payload.content === 'trop long' && !srv.ok) throw down(413); srv.got.push({ content: it.payload.content }); return {}; };
    const { q } = make({ storage, server: srv });
    const bad = q.add({ kind: 'message', thread: 1, payload: { content: 'trop long' } });
    q.add({ kind: 'message', thread: 1, payload: { content: 'suivant' } });
    await settle(); await settle();
    assert.deepEqual(srv.got.map(g => g.content), ['suivant']);
    assert.equal(q.get(bad.client_id).state, 'failed');
    assert.match(q.get(bad.client_id).error, /413/);
    assert.equal(JSON.parse(storage.getItem(QUEUE_KEY))[0].state, 'failed', 'l\'échec survit au rechargement');
    srv.ok = true;
    q.retry(bad.client_id);
    await settle(); await settle();
    assert.deepEqual(srv.got.map(g => g.content), ['suivant', 'trop long']);
  });

  test('Supprimer un message bloqué : il ne part jamais', async () => {
    const { q, c, srv, events } = make();
    srv.fail = down(502);
    const it = q.add({ kind: 'message', thread: 1, payload: { content: 'à oublier' } });
    await settle();
    assert.equal(q.remove(it.client_id), true);
    assert.equal(events.at(-1).type, 'removed');
    srv.fail = null;
    await c.advance(60000);
    await q.wake();
    assert.equal(srv.got.length, 0);
    assert.equal(q.list().length, 0);
  });

  test('note vocale / photo : le fichier est gardé (IndexedDB) jusqu\'à l\'envoi, relu après rechargement, effacé ensuite', async () => {
    const storage = mem(), blobs = memoryBlobs(), srv = server();
    srv.fail = down();
    const a = make({ storage, blobs, server: srv });
    const note = { size: 12, type: 'audio/mp4', name: 'note-vocale.m4a' }; // tient lieu de Blob
    const it = a.q.add({ kind: 'file', thread: 1, blob: note, payload: { name: 'note-vocale.m4a', type: 'audio/mp4', kind: 'audio', duration: 4 } });
    await settle();
    assert.equal(blobs.m.get(it.client_id), note);
    srv.fail = null;
    const b = make({ storage, blobs, server: srv }); // rechargement : seul IndexedDB a le fichier
    await b.q.flush();
    assert.equal(srv.got[0].blob, note);
    assert.equal(srv.got[0].id, it.client_id);
    await settle();
    assert.equal(blobs.m.size, 0, 'fichier effacé une fois envoyé');
  });

  test('fichier perdu (IndexedDB vidée) : en échec visible, pas de boucle', async () => {
    const storage = mem();
    storage.setItem(QUEUE_KEY, JSON.stringify([{ client_id: 'fffff0000011', kind: 'file', thread: 1, payload: { name: 'x.jpg' }, blob: true, tries: 0, state: 'waiting', next_at: 0 }]));
    const { q, srv, c } = make({ storage });
    await q.flush();
    assert.equal(q.list()[0].state, 'failed');
    assert.equal(srv.got.length, 0);
    assert.equal(c.timers.length, 0);
  });

  test('prune : les fichiers orphelins d\'IndexedDB sont effacés', async () => {
    const blobs = memoryBlobs();
    await blobs.put('orphelin12345', {});
    const { q } = make({ blobs });
    await q.prune();
    assert.equal(blobs.m.size, 0);
  });

  test('stockage indisponible : la file marche en mémoire, sans exception', async () => {
    const broken = { getItem() { throw new Error('denied'); }, setItem() { throw new Error('full'); }, removeItem() {} };
    const { q, srv } = make({ storage: broken });
    q.add({ kind: 'message', thread: 1, payload: { content: 'mode privé' } });
    await settle();
    assert.equal(srv.got.length, 1);
  });

  test('un seul envoi à la fois : flush appelé en rafale n\'envoie pas deux fois', async () => {
    const srv = server();
    let release;
    const gate = new Promise(r => { release = r; });
    const send = srv.send;
    srv.send = async (...a) => { await gate; return send(...a); };
    const { q } = make({ server: srv });
    q.add({ kind: 'message', thread: 1, payload: { content: 'une fois' } });
    q.flush(); q.flush(); q.wake();
    release();
    await settle(); await settle();
    assert.equal(srv.got.length, 1);
  });
  test('un ajout pendant un envoi qui échoue ne fait pas tourner la minuterie à vide (on attend la tête de file)', async () => {
    const srv = server();
    let release;
    const gate = new Promise(r => { release = r; });
    srv.send = async () => { await gate; throw down(502); };
    const c = clock();
    const { q } = make({ server: srv, clock: c });
    q.add({ kind: 'message', thread: 1, payload: { content: 'tête' } });
    q.add({ kind: 'message', thread: 1, payload: { content: 'derrière' } }); // ajouté pendant l'envoi de la tête
    release();
    await settle(); await settle();
    assert.equal(c.timers.length, 1);
    assert.equal(c.timers[0].at - c.t, 500, 'prochain essai = délai de la tête, pas 0 ms');
  });

  test('une panne propre à une file (service des tâches HS, un salon) ne retient pas les autres salons ; l\'ordre reste gardé dans chaque file', async () => {
    const srv = server();
    srv.fail = (it) => (it.kind === 'todo' || it.thread === 2 ? down(502) : null);
    const { q, c } = make({ server: srv });
    q.add({ kind: 'todo', payload: { body: { title: 't' } } });
    q.add({ kind: 'message', thread: 2, payload: { content: 'salon 2' } });
    q.add({ kind: 'message', thread: 1, payload: { content: 'un' } });
    q.add({ kind: 'message', thread: 2, payload: { content: 'salon 2 bis' } });
    q.add({ kind: 'message', thread: 1, payload: { content: 'deux' } });
    await settle(); await settle();
    assert.deepEqual(srv.got.map(g => g.content), ['un', 'deux']);
    assert.equal(c.timers.length, 1, 'une seule minuterie, celle de la tête la plus proche');
    srv.fail = null;
    await c.advance(30000);
    assert.deepEqual(srv.got.map(g => g.content ?? g.kind), ['un', 'deux', 'todo', 'salon 2', 'salon 2 bis']);
  });

  test('deux onglets : une écriture de l\'un avant l\'événement « storage » n\'efface pas l\'ajout de l\'autre', async () => {
    const storage = mem(), srv = server();
    srv.fail = down(503);
    const a = make({ storage, server: srv }), b = make({ storage, server: srv });
    a.q.add({ kind: 'message', thread: 1, payload: { content: 'un' } });
    await settle();
    b.q.load(); // b connaît « un »
    a.q.add({ kind: 'message', thread: 1, payload: { content: 'deux' } }); // b n'a pas encore reçu l'événement
    await settle();
    await b.c.advance(500); // b réessaie « un », échoue et réécrit la file
    const stored = JSON.parse(storage.getItem(QUEUE_KEY)).map(it => it.payload.content);
    assert.deepEqual(stored, ['un', 'deux']);
    srv.fail = null;
    b.q.load(); await b.q.wake();
    assert.deepEqual([...new Set(srv.got.map(g => g.content))], ['un', 'deux']);
    assert.deepEqual(JSON.parse(storage.getItem(QUEUE_KEY)), []);
  });

  test('Réessayer relance tout de suite, y compris ce qui précède dans la file', async () => {
    const srv = server();
    srv.fail = down(503);
    const { q, c } = make({ server: srv });
    q.add({ kind: 'message', thread: 1, payload: { content: 'a' } });
    await settle();
    const b = q.add({ kind: 'message', thread: 1, payload: { content: 'b' } }); // « a » retenté avec lui, attend 1 s
    assert.ok(c.timers.length);
    await settle(); await settle();
    assert.equal(q.get(b.client_id).state, 'waiting');
    srv.fail = null;
    q.retry(b.client_id); // sans avancer l'horloge
    await settle(); await settle();
    assert.deepEqual(srv.got.map(g => g.content), ['a', 'b']);
  });

  test('un élément qui échoue encore et encore ne retient plus la suite : elle part, lui reste visible, relancé seulement par son délai ou Réessayer', async () => {
    const srv = server();
    // Le serveur répond, mais refuse toujours ce fichier-là (cas vécu : .json lu comme JSON, « Upload interrupted » en boucle)
    srv.fail = (it) => (it.kind === 'file' ? new Error('Upload interrupted') : null);
    const { q, c } = make({ server: srv });
    const f = q.add({ kind: 'file', thread: 2, payload: { name: 'client_secret.json' }, blob: { size: 300 } });
    await settle();
    const t1 = q.add({ kind: 'message', thread: 2, payload: { content: 'texte après' } });
    await settle(); await settle();
    assert.equal(srv.got.length, 0, 'tant que la tête n\'a pas trop échoué, l\'ordre est gardé');
    for (let i = 0; i < HOLD_TRIES; i++) await c.advance(30000);
    assert.deepEqual(srv.got.map(g => g.content), ['texte après']);
    assert.equal(q.get(t1.client_id), null);
    const cur = q.get(f.client_id);
    assert.ok(isStuck(cur), 'toujours dans la file, marqué bloqué');
    assert.equal(errorText(cur), 'envoi coupé en route');
    // Un nouveau message part tout de suite, sans relancer d'abord le fichier « Non envoyé »
    const tries = cur.tries;
    q.add({ kind: 'message', thread: 2, payload: { content: 'encore un' } });
    await settle(); await settle();
    assert.deepEqual(srv.got.map(g => g.content), ['texte après', 'encore un']);
    assert.equal(q.get(f.client_id).tries, tries, 'pas relancé devant le nouveau message');
    // Son propre délai le relance (espacé)
    await c.advance(30000);
    assert.equal(q.get(f.client_id).tries, tries + 1);
    // Réessayer : il part dès que le serveur l'accepte
    srv.fail = null;
    q.retry(f.client_id);
    await settle(); await settle();
    assert.equal(q.list().length, 0);
    assert.equal(srv.got.at(-1).kind, 'file');
  });

  test('panne réseau : même après plusieurs essais, le retour du réseau renvoie tout dans l\'ordre ; un refus du serveur garde son délai', async () => {
    const { q, c, srv } = make();
    srv.fail = down();
    q.add({ kind: 'message', thread: 1, payload: { content: 'un' } });
    await settle();
    for (const ms of [500, 1000, 2000, 4000]) await c.advance(ms); // « un » ne retient plus, attend 8 s
    q.add({ kind: 'message', thread: 1, payload: { content: 'deux' } });
    await settle(); await settle();
    srv.fail = null;
    await q.wake(); // retour du réseau
    assert.deepEqual(srv.got.map(g => g.content), ['un', 'deux']);
    // Refus du serveur (il répond 507) : le retour de l'onglet ne relance pas l'élément « Non envoyé »
    srv.fail = down(507);
    const v = q.add({ kind: 'file', thread: 1, payload: { name: 'video.mp4' }, blob: { size: 9e8 } });
    await settle();
    for (const ms of [500, 1000, 2000]) await c.advance(ms);
    const tries = q.get(v.client_id).tries;
    assert.ok(isStuck(q.get(v.client_id)));
    assert.equal(errorText(q.get(v.client_id)), 'espace de stockage plein');
    await q.wake();
    assert.equal(q.get(v.client_id).tries, tries);
  });

  test('raisons en français, quel que soit le texte brut du serveur', () => {
    const t = (status, error) => errorText({ status, error });
    assert.equal(t(413, 'File too large (max 25 MB)'), 'fichier trop gros, 25 Mo au plus');
    assert.equal(t(507, 'Storage quota reached'), 'espace de stockage plein');
    assert.equal(t(400, 'Empty file'), 'fichier vide');
    assert.equal(t(null, 'Upload interrupted'), 'envoi coupé en route');
    assert.equal(t(502, 'HTTP 502'), 'serveur indisponible');
    assert.equal(t(null, 'Failed to fetch'), 'coupure réseau');
    assert.equal(t(null, 'Pas de réponse du serveur'), 'le serveur ne répond pas');
    assert.equal(t(401, 'No session'), 'session expirée, reconnecte-toi');
    assert.equal(t(410, 'Fichier non conservé sur l\'appareil'), 'fichier plus disponible sur l’appareil');
    assert.equal(t(400, 'Bad thing'), 'refusé par le serveur (erreur 400)');
  });

  test('un envoi qui ne répond jamais est lâché après STALL_MS : la file continue, l\'élément est retenté', async () => {
    const srv = server();
    let hang = true;
    const send = srv.send;
    let signal;
    srv.send = (it, o) => (hang && it.kind === 'file' ? (signal = o.signal, new Promise(() => {})) : send(it, o));
    const { q, c } = make({ server: srv });
    const f = q.add({ kind: 'file', thread: 1, payload: { name: 'x.json' }, blob: { size: 10 } });
    q.add({ kind: 'message', thread: 3, payload: { content: 'autre salon' } });
    await settle();
    assert.equal(q.sending, f.client_id);
    assert.equal(srv.got.length, 0, 'tout attend derrière l\'envoi figé');
    await c.advance(STALL_MS);
    assert.deepEqual(srv.got.map(g => g.content), ['autre salon']);
    assert.match(q.get(f.client_id).error, /Pas de réponse/);
    assert.ok(signal.aborted, 'la requête lâchée est vraiment annulée');
    hang = false;
    await c.advance(1000);
    assert.equal(q.list().length, 0);
  });

  test('un envoi long qui progresse (alive) n\'est pas lâché', async () => {
    const srv = server();
    let alive, done;
    srv.send = (it, o) => { alive = o.alive; return new Promise(r => { done = r; }); };
    const { q, c } = make({ server: srv });
    q.add({ kind: 'file', thread: 1, payload: { name: 'gros.mp4' }, blob: { size: 1e9 } });
    await settle();
    for (let i = 0; i < 5; i++) { await c.advance(STALL_MS - 1000); alive(); }
    done({ id: 1 });
    await settle(); await settle();
    assert.equal(q.list().length, 0);
  });

  test('Supprimer pendant l\'envoi annule la requête : rien ne part après coup, la suite part', async () => {
    const srv = server();
    let signal;
    const send = srv.send;
    srv.send = (it, o) => (it.kind === 'file' ? (signal = o.signal, new Promise(() => {})) : send(it, o));
    const { q } = make({ server: srv });
    const f = q.add({ kind: 'file', thread: 1, payload: { name: 'x.json' }, blob: { size: 10 } });
    q.add({ kind: 'message', thread: 1, payload: { content: 'après' } });
    await settle();
    assert.equal(q.sending, f.client_id);
    assert.equal(q.remove(f.client_id), true);
    assert.ok(signal.aborted);
    await settle(); await settle();
    assert.deepEqual(srv.got.map(g => g.content), ['après']);
    assert.equal(q.list().length, 0);
  });

  test('fichier relu tard (IndexedDB lente) après l\'abandon : l\'envoi lâché ne part pas', async () => {
    let release;
    const slow = memoryBlobs();
    const get = slow.get;
    slow.get = (k) => new Promise(r => { release = () => r(get(k)); });
    const srv = server();
    const c = clock();
    const storage = mem();
    // Élément venu d'un rechargement : son fichier n'est que dans IndexedDB
    await slow.put('abcdefabcdefabcdefabcdef', { size: 5 });
    storage.setItem(QUEUE_KEY, JSON.stringify([{ client_id: 'abcdefabcdefabcdefabcdef', kind: 'file', thread: 1, payload: { name: 'n.json' }, blob: true, created_at: 'x', tries: 0, state: 'waiting', next_at: 0 }]));
    const { q } = make({ server: srv, clock: c, storage, blobs: slow });
    q.flush();
    await settle();
    await c.advance(STALL_MS);
    release();
    await settle(); await settle();
    assert.equal(srv.got.length, 0, 'send jamais appelé pour l\'essai lâché');
    assert.match(q.list()[0].error, /Pas de réponse/);
  });

});

describe('Storage prefix', () => {
  test('the default names are exactly those of the first version', () => {
    assert.deepEqual(storageNames(), { key: 'central.outbox', db: 'central-outbox' });
    assert.equal(QUEUE_KEY, 'central.outbox');
    assert.deepEqual(storageNames('central'), storageNames());
  });

  test('a queue without prefix writes under the first version\'s key, and sends what an older page left there', async () => {
    const storage = mem();
    storage.setItem('central.outbox', JSON.stringify([{ client_id: 'abcdef123456', thread: 3, content: 'left by an older page', created_at: '2026-01-01T00:00:00Z' }]));
    const srv = server(), c = clock();
    const q = createSendQueue({ storage, send: srv.send, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
    q.load();
    await q.flush();
    assert.deepEqual(srv.got.map((g) => g.content), ['left by an older page']);
    assert.deepEqual(JSON.parse(storage.getItem('central.outbox')), []);
  });

  test('a prefix gives its own key, and two prefixes do not see each other', async () => {
    assert.deepEqual(storageNames('my-app'), { key: 'my-app.outbox', db: 'my-app-outbox' });
    const storage = mem(), c = clock();
    const down1 = () => Promise.reject(down());
    const a = createSendQueue({ storage, prefix: 'app-a', send: down1, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
    a.add({ kind: 'message', thread: 'r1', payload: { content: 'for a' } });
    await settle();
    assert.equal(JSON.parse(storage.getItem('app-a.outbox')).length, 1);
    assert.equal(storage.getItem('central.outbox'), null);
    const srv = server();
    const b = createSendQueue({ storage, prefix: 'app-b', send: srv.send, now: c.now, setTimer: c.setTimer, clearTimer: c.clearTimer });
    b.load();
    await b.flush();
    assert.equal(srv.got.length, 0);
  });

  test('a prefix that could break a name is refused', () => {
    for (const bad of ['', 'a b', 'a/b', 'x'.repeat(41)]) assert.throws(() => storageNames(bad), /prefix/);
  });

  test('idbBlobs opens the database of the default names unless told otherwise', () => {
    const opened = [];
    const idb = { open: (name) => { opened.push(name); return {}; } };
    idbBlobs(undefined, idb).keys().catch(() => {});
    idbBlobs(storageNames('my-app').db, idb).keys().catch(() => {});
    assert.deepEqual(opened, ['central-outbox', 'my-app-outbox']);
  });
});

describe('Failure reasons in another language', () => {
  test('the French default is unchanged and the English set answers every case', () => {
    const cases = [[413, 'max 10 MB'], [413, ''], [507], [410], [401], [403], [404], [415], [429], [408], [null, 'timed out'], [null, 'aborted'], [502], [null, ''], [400]];
    for (const [status, error] of cases) {
      const fr = errorText({ status, error }), en = errorText({ status, error }, REASONS_EN);
      assert.ok(fr && en, `${status} ${error}`);
      assert.notEqual(fr, en, `${status} ${error}`);
    }
    assert.equal(errorText({ status: 413, error: 'max 10 MB' }), 'fichier trop gros, 10 Mo au plus');
    assert.equal(errorText({ status: 413, error: 'max 10 MB' }, REASONS_EN), 'file too large, 10 MB at most');
    assert.equal(errorText({ status: 418 }, REASONS_EN), 'refused by the server (error 418)');
    assert.equal(errorText({}, REASONS_FR), 'coupure réseau');
  });
});

describe('An add() made while a pass is ending', () => {
  test('an item added a few microtasks after a send settles is sent, whatever the moment (no wait for the next wake-up)', async () => {
    for (let delay = 0; delay <= 10; delay++) {
      const srv = server(), c = clock();
      const { q } = make({ server: srv, clock: c });
      q.add({ kind: 'message', thread: 1, payload: { content: 'first' } });
      let p = Promise.resolve();
      for (let i = 0; i < delay; i++) p = p.then(() => {});
      await p;
      q.add({ kind: 'message', thread: 1, payload: { content: 'second' } });
      await settle(); await settle();
      assert.deepEqual(srv.got.map((g) => g.content), ['first', 'second'], `delay ${delay}`);
      assert.equal(q.list().length, 0, `delay ${delay}`);
    }
  });

  test('a flush on an empty queue followed at once by an add() does not strand the item', async () => {
    const srv = server();
    const { q } = make({ server: srv });
    q.flush();
    q.add({ kind: 'message', thread: 1, payload: { content: 'right after' } });
    await settle(); await settle();
    assert.deepEqual(srv.got.map((g) => g.content), ['right after']);
  });
});
