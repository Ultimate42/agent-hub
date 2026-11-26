// Persistent drafts: text being typed survives a tab change, a page change and a reload. One entry per key
// (e.g. "skills:<skill>:comment"), removed on send/cancel. Storage is injectable (tests); a private mode / full storage never throws.
const PREFIX = 'central.draft.';
export function createDrafts(storage = (() => { try { return globalThis.localStorage; } catch { return null; } })()) {
  return {
    /** { value, extra, at } or null */
    get(key) {
      try { const j = JSON.parse(storage.getItem(PREFIX + key)); return j && typeof j.value === 'string' && j.value ? j : null; } catch { return null; }
    },
    /** An empty value removes the draft. */
    set(key, value, extra) {
      try { if (!value) storage.removeItem(PREFIX + key); else storage.setItem(PREFIX + key, JSON.stringify({ value, extra: extra ?? null, at: new Date().toISOString() })); } catch { /* memory only */ }
    },
    clear(key) { try { storage.removeItem(PREFIX + key); } catch { /* ignore */ } }
  };
}

/** Key of the unsent message of a room. */
export const roomDraftKey = (thread) => `room:${thread}`;

/** The files waiting to leave with a message (the tray of the bar), one list per key like the text drafts: files do not fit in
 *  localStorage, they go in a blob store (IndexedDB in the app: idbBlobs of send-queue.js; memory in tests or when it is refused).
 *  A failing store never throws: the files then live in memory only, as before. */
export function createDraftFiles(blobs) {
  const KEY = (key) => `${PREFIX}files.${key}`;
  const mem = new Map();
  return {
    /** -> Promise<File[]> (empty when none) */
    async get(key) {
      try { const v = await blobs.get(KEY(key)); return Array.isArray(v?.files) ? v.files.filter(Boolean) : []; } catch { return mem.get(key) || []; }
    },
    /** An empty list removes the entry. */
    async set(key, files) {
      if (!files.length) { mem.delete(key); try { await blobs.delete(KEY(key)); } catch { /* ignore */ } return; }
      mem.set(key, files);
      try { await blobs.put(KEY(key), { files, at: new Date().toISOString() }); mem.delete(key); } catch { /* kept in memory */ }
    },
    clear(key) { return this.set(key, []); }
  };
}
