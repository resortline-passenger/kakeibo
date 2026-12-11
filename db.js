// IndexedDB ラッパー（データはすべてこのブラウザ内に保存）
const DB = (() => {
  const NAME = 'my-kakeibo', VERSION = 1;
  let dbp = null;

  function open() {
    if (dbp) return dbp;
    dbp = new Promise((resolve, reject) => {
      const req = indexedDB.open(NAME, VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('tx')) {
          const s = db.createObjectStore('tx', { keyPath: 'id' });
          s.createIndex('extId', 'extId', { unique: false });
          s.createIndex('date', 'date', { unique: false });
        }
        if (!db.objectStoreNames.contains('files')) db.createObjectStore('files', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('meta')) db.createObjectStore('meta', { keyPath: 'key' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbp;
  }

  function wrap(req) {
    return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
  }
  async function store(name, mode = 'readonly') {
    const db = await open();
    return db.transaction(name, mode).objectStore(name);
  }

  // 変更通知（同期用）。silent 中は通知しない（同期で取り込んだ変更が再同期を起こさないように）
  const SYNCED_META = ['accounts', 'cats', 'recons', 'tombstones'];
  let listener = null, silent = 0;
  const notify = (name, key) => {
    if (silent || !listener) return;
    if (name === 'meta' && !SYNCED_META.includes(key)) return;
    listener(name);
  };

  return {
    onChange(fn) { listener = fn; },
    async silently(fn) { silent++; try { return await fn(); } finally { silent--; } },
    async all(name) { return wrap((await store(name)).getAll()); },
    async get(name, key) { return wrap((await store(name)).get(key)); },
    async put(name, value) { const r = await wrap((await store(name, 'readwrite')).put(value)); notify(name, value.key); return r; },
    async del(name, key) { const r = await wrap((await store(name, 'readwrite')).delete(key)); notify(name, key); return r; },
    async clear(name) { return wrap((await store(name, 'readwrite')).clear()); },
    async putMany(name, values) {
      const db = await open();
      return new Promise((resolve, reject) => {
        const t = db.transaction(name, 'readwrite');
        const s = t.objectStore(name);
        values.forEach(v => s.put(v));
        t.oncomplete = () => { notify(name); resolve(); };
        t.onerror = () => reject(t.error);
      });
    },
    async getMeta(key, def) { const r = await this.get('meta', key); return r ? r.value : def; },
    async getMetaRec(key) { return (await this.get('meta', key)) || null; },
    async setMeta(key, value, updatedAt = Date.now()) { return this.put('meta', { key, value, updatedAt }); },
  };
})();
