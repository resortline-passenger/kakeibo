// IndexedDB ラッパー（データはすべてこのブラウザ内に保存）
const DB = (() => {
  const NAME = 'my-kakeibo', VERSION = 2;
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
        // v2: AI解析待ちのレシート（端末内のみ・同期しない）
        if (!db.objectStoreNames.contains('pending')) db.createObjectStore('pending', { keyPath: 'id' });
      };
      req.onsuccess = () => {
        const db = req.result;
        // iPhone の Safari は、ページを離れて戻ったときなどに接続を勝手に閉じることがある → 次回つなぎ直す
        db.onclose = () => { if (current === db) dbp = current = null; };
        db.onversionchange = () => { db.close(); if (current === db) dbp = current = null; };
        current = db;
        resolve(db);
      };
      req.onerror = () => { dbp = null; reject(req.error); };
      req.onblocked = () => { dbp = null; reject(new Error('データベースを開けません。このアプリを開いている他のタブを閉じてください')); };
    });
    return dbp;
  }
  let current = null;
  // 別ページから戻ってきたとき（Safari のページキャッシュ復元）は接続を作り直す
  addEventListener('pageshow', e => { if (e.persisted) dbp = current = null; });

  // 接続が閉じていたら1回だけつなぎ直して再実行
  async function transaction(names, mode) {
    for (let i = 0; ; i++) {
      const db = await open();
      try { return db.transaction(names, mode); }
      catch (e) {
        if (i === 0 && (e.name === 'InvalidStateError' || /clos/i.test(e.message))) { dbp = current = null; continue; }
        throw e;
      }
    }
  }

  function wrap(req) {
    return new Promise((resolve, reject) => { req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error); });
  }
  async function store(name, mode = 'readonly') {
    return (await transaction(name, mode)).objectStore(name);
  }

  // 変更通知（同期用）。silent 中は通知しない（同期で取り込んだ変更が再同期を起こさないように）
  const SYNCED_META = ['accounts', 'cats', 'recons', 'tombstones'];
  let listener = null, silent = 0;
  const notify = (name, key) => {
    if (silent || !listener || name === 'pending') return;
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
      const t = await transaction(name, 'readwrite');
      return new Promise((resolve, reject) => {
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
