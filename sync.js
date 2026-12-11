// ===== Googleドライブ同期 =====
// データは自分のGoogleドライブの「アプリ専用領域（appDataFolder）」に保存されます。
// ドライブの通常のファイル一覧には表示されず、このアプリ以外からは読めません。

// ---------- 統合ロジック（純粋関数） ----------
// state = { tx:[], accounts:[], accountsAt, cats, catsAt, recons:{}, tomb:{ tx:{id:ts}, acct:{id:ts} } }
const SyncCore = (() => {
  const maxMerge = (a = {}, b = {}) => {
    const o = { ...a };
    for (const [k, v] of Object.entries(b)) if (!(o[k] >= v)) o[k] = v;
    return o;
  };

  function merge(L, R, now = Date.now()) {
    if (!R) R = { tx: [], accounts: [], accountsAt: 0, cats: null, catsAt: 0, recons: {}, tomb: {} };
    const tomb = { tx: maxMerge(L.tomb?.tx, R.tomb?.tx), acct: maxMerge(L.tomb?.acct, R.tomb?.acct) };

    // 取引：同じIDは更新日時が新しい方を採用
    const map = new Map();
    for (const t of L.tx) map.set(t.id, t);
    for (const t of R.tx) {
      const m = map.get(t.id);
      if (!m || (t.updatedAt || 0) > (m.updatedAt || 0)) map.set(t.id, t);
    }
    // 削除の反映（削除より後に編集されたものは残す）
    for (const [id, ts] of Object.entries(tomb.tx)) {
      const t = map.get(id);
      if (t && ts >= (t.updatedAt || 0)) map.delete(id);
    }
    // 同じCSV（PayPay/Suica）を両方の端末で取り込んだ場合の重複を1件にまとめる
    const byExt = new Map();
    for (const t of [...map.values()].sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0) || (a.id < b.id ? -1 : 1))) {
      if (!t.extId) continue;
      if (byExt.has(t.extId)) { map.delete(t.id); tomb.tx[t.id] = Math.max(now, t.updatedAt || 0); }
      else byExt.set(t.extId, t.id);
    }

    // 口座：IDごとに更新日時の新しい方。片方にしかない口座は削除記録がなければ残す
    const acc = new Map();
    for (const a of L.accounts || []) acc.set(a.id, a);
    for (const a of R.accounts || []) {
      const m = acc.get(a.id);
      if (!m || (a.updatedAt || 0) > (m.updatedAt || 0)) acc.set(a.id, a);
    }
    for (const [id, ts] of Object.entries(tomb.acct)) {
      const a = acc.get(id);
      if (a && ts >= (a.updatedAt || 0)) acc.delete(id);
    }
    // 取引が残っている口座は消さない（お金の行方が分からなくなるため）
    const used = new Set();
    for (const t of map.values()) { used.add(t.accountId); if (t.toAccountId) used.add(t.toAccountId); }
    for (const id of used) {
      if (!acc.has(id)) {
        const a = [...(L.accounts || []), ...(R.accounts || [])].find(x => x.id === id);
        if (a) { acc.set(id, a); delete tomb.acct[id]; }
      }
    }

    // カテゴリ：新しく保存した方
    const useR = R.cats && (R.catsAt || 0) > (L.catsAt || 0);
    const cats = useR ? R.cats : (L.cats || R.cats);
    const catsAt = Math.max(L.catsAt || 0, R.catsAt || 0);

    // 照合記録：記録時刻で和集合
    const recons = {};
    for (const src of [L.recons || {}, R.recons || {}]) {
      for (const [id, list] of Object.entries(src)) {
        const cur = (recons[id] ||= []);
        const seen = new Set(cur.map(r => r.at));
        cur.push(...list.filter(r => !seen.has(r.at)));
      }
    }
    Object.values(recons).forEach(l => l.sort((a, b) => a.at - b.at));

    // 180日より古い削除記録は整理
    const limit = now - 180 * 86400000;
    for (const k of ['tx', 'acct']) for (const [id, ts] of Object.entries(tomb[k])) if (ts < limit) delete tomb[k][id];

    return {
      tx: [...map.values()],
      accounts: [...acc.values()],
      accountsAt: Math.max(L.accountsAt || 0, R.accountsAt || 0),
      cats, catsAt, recons, tomb,
    };
  }
  return { merge };
})();

// ---------- Googleドライブ API ----------
const Drive = (() => {
  const API = 'https://www.googleapis.com/drive/v3/files';
  const UP = 'https://www.googleapis.com/upload/drive/v3/files';
  const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  const GIS = 'https://accounts.google.com/gsi/client';
  const TOKEN_KEY = 'kakeibo-gtoken';
  let tokenClient = null, clientId = null;

  const tokenValid = () => {
    try { const t = JSON.parse(localStorage.getItem(TOKEN_KEY)); return t && t.exp > Date.now() + 60000 ? t.token : null; }
    catch { return null; }
  };
  async function init(id) {
    clientId = id;
    await loadScript(GIS);
    tokenClient = null;
  }
  // ログイン（ポップアップ）。ボタン操作の中から呼ぶ必要があります
  function signIn(consent = false) {
    return new Promise((resolve, reject) => {
      if (!window.google?.accounts?.oauth2) return reject(new Error('Googleのログイン部品を読み込めませんでした'));
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: clientId, scope: SCOPE,
        callback: r => {
          if (r.error) return reject(new Error('Googleログインに失敗しました：' + r.error));
          localStorage.setItem(TOKEN_KEY, JSON.stringify({ token: r.access_token, exp: Date.now() + (r.expires_in - 60) * 1000 }));
          resolve(r.access_token);
        },
        error_callback: e => reject(new Error(e.type === 'popup_closed' ? 'ログインがキャンセルされました' : 'Googleログインに失敗しました：' + (e.message || e.type))),
      });
      tokenClient.requestAccessToken({ prompt: consent ? 'consent' : '' });
    });
  }
  function signOut() {
    const t = tokenValid();
    if (t && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(t, () => {});
    localStorage.removeItem(TOKEN_KEY);
  }
  async function req(url, opt = {}) {
    const token = tokenValid();
    if (!token) throw Object.assign(new Error('Googleへの再ログインが必要です'), { auth: true });
    const res = await fetch(url, { ...opt, headers: { ...(opt.headers || {}), Authorization: 'Bearer ' + token } });
    if (res.status === 401) { localStorage.removeItem(TOKEN_KEY); throw Object.assign(new Error('Googleへの再ログインが必要です'), { auth: true }); }
    if (!res.ok) throw new Error(`Googleドライブとの通信に失敗しました（${res.status}）`);
    return res;
  }
  async function list() {
    const out = []; let page = '';
    do {
      const q = new URLSearchParams({ spaces: 'appDataFolder', fields: 'nextPageToken,files(id,name,appProperties,size)', pageSize: '1000' });
      if (page) q.set('pageToken', page);
      const j = await (await req(`${API}?${q}`)).json();
      out.push(...j.files); page = j.nextPageToken;
    } while (page);
    return out;
  }
  const download = async id => (await req(`${API}/${id}?alt=media`)).blob();
  async function create(name, blob, appProperties = {}) {
    const meta = { name, parents: ['appDataFolder'], appProperties };
    const b = 'kakeibo' + Math.random().toString(36).slice(2);
    const body = new Blob([
      `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${b}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`, blob, `\r\n--${b}--`,
    ]);
    return (await req(`${UP}?uploadType=multipart&fields=id`, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body })).json();
  }
  const update = (id, blob) => req(`${UP}/${id}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': blob.type }, body: blob });
  const remove = id => req(`${API}/${id}`, { method: 'DELETE' });
  return { init, signIn, signOut, tokenValid, list, download, create, update, remove };
})();

// ---------- 同期の実行 ----------
const Sync = (() => {
  const STATE = 'kakeibo-state.json';
  const ATT = 'att-';
  let running = null, timer = null, again = false;
  let status = { state: 'off', at: null, msg: '' };
  const listeners = [];
  const setStatus = s => { status = { ...status, ...s }; listeners.forEach(f => f(status)); };

  async function cfg() { return DB.getMeta('syncCfg', null); }
  async function enabled() { const c = await cfg(); return !!(c && c.clientId && c.enabled); }

  async function localState() {
    const [acc, cats, recons, tomb] = await Promise.all(['accounts', 'cats', 'recons', 'tombstones'].map(k => DB.getMetaRec(k)));
    return {
      tx: await DB.all('tx'),
      accounts: acc?.value || [], accountsAt: acc?.updatedAt || 0,
      cats: cats?.value || null, catsAt: cats?.updatedAt || 0,
      recons: recons?.value || {}, tomb: tomb?.value || { tx: {}, acct: {} },
    };
  }

  async function run() {
    setStatus({ state: 'syncing', msg: '同期中…' });
    const files = await Drive.list();
    const stateFile = files.find(f => f.name === STATE);
    const remote = stateFile ? JSON.parse(await (await Drive.download(stateFile.id)).text()) : null;
    const local = await localState();
    const merged = SyncCore.merge(local, remote);

    // この端末に反映
    const localMap = new Map(local.tx.map(t => [t.id, t]));
    const mergedIds = new Set(merged.tx.map(t => t.id));
    const put = merged.tx.filter(t => { const m = localMap.get(t.id); return !m || (m.updatedAt || 0) !== (t.updatedAt || 0); });
    const del = local.tx.filter(t => !mergedIds.has(t.id));
    const changed = put.length + del.length > 0 ||
      JSON.stringify([local.accounts, local.cats, local.recons]) !== JSON.stringify([merged.accounts, merged.cats, merged.recons]);
    await DB.silently(async () => {
      if (put.length) await DB.putMany('tx', put);
      for (const t of del) await DB.del('tx', t.id);
      await DB.setMeta('accounts', merged.accounts, merged.accountsAt);
      if (merged.cats) await DB.setMeta('cats', merged.cats, merged.catsAt);
      await DB.setMeta('recons', merged.recons);
      await DB.setMeta('tombstones', merged.tomb);
    });

    // 添付ファイル：この端末にしかないものをアップロード、どの取引にも使われていないものは削除
    const usedFiles = new Set(merged.tx.map(t => t.fileId).filter(Boolean));
    const remoteAtt = new Map(files.filter(f => f.name.startsWith(ATT)).map(f => [f.appProperties?.fileId || f.name.slice(ATT.length), f]));
    const localFiles = await DB.all('files');
    let up = 0;
    for (const f of localFiles) {
      if (!usedFiles.has(f.id)) { await DB.silently(() => DB.del('files', f.id)); continue; }
      if (remoteAtt.has(f.id)) continue;
      setStatus({ msg: `添付をアップロード中… ${++up}` });
      const r = await Drive.create(ATT + f.id, f.blob, { fileId: f.id, name: (f.name || '').slice(0, 100), type: f.type || '', hash: f.hash || '' });
      remoteAtt.set(f.id, { id: r.id, appProperties: { fileId: f.id, hash: f.hash || '', name: f.name, type: f.type } });
    }
    for (const [fid, f] of remoteAtt) if (!usedFiles.has(fid)) { await Drive.remove(f.id); remoteAtt.delete(fid); }
    // 他の端末の添付の一覧（重複レシートの判定と、表示時のダウンロードに使用）
    await DB.setMeta('remoteFiles', [...remoteAtt].map(([fileId, f]) => ({ fileId, driveId: f.id, hash: f.appProperties?.hash || '', name: f.appProperties?.name || '', type: f.appProperties?.type || '' })));

    // ドライブに保存
    const blob = new Blob([JSON.stringify({ app: 'my-kakeibo', version: 1, savedAt: new Date().toISOString(), ...merged })], { type: 'application/json' });
    if (stateFile) await Drive.update(stateFile.id, blob); else await Drive.create(STATE, blob);

    await DB.setMeta('lastSync', Date.now());
    setStatus({ state: 'ok', at: Date.now(), msg: '' });
    return { changed, received: put.filter(t => !localMap.has(t.id)).length, removed: del.length };
  }

  // interactive=true はボタン操作から（必要ならログイン画面を出せる）
  async function syncNow({ interactive = false } = {}) {
    const c = await cfg();
    if (!c?.clientId || !c.enabled) { setStatus({ state: 'off' }); return null; }
    if (running) { again = true; return running; }
    running = (async () => {
      try {
        await Drive.init(c.clientId);
        if (!Drive.tokenValid()) {
          if (!interactive) { setStatus({ state: 'auth', msg: 'タップして同期' }); return null; }
          await Drive.signIn();
        }
        return await run();
      } catch (err) {
        console.error(err);
        setStatus(err.auth ? { state: 'auth', msg: 'タップして同期' } : { state: 'error', msg: err.message });
        return null;
      } finally {
        running = null;
        if (again) { again = false; schedule(500); }
      }
    })();
    return running;
  }
  function schedule(ms = 3000) {
    clearTimeout(timer);
    timer = setTimeout(() => syncNow(), ms);
  }

  async function connect(clientId) {
    await DB.setMeta('syncCfg', { clientId: clientId.trim(), enabled: true });
    await Drive.init(clientId.trim());
    await Drive.signIn(true);
    return syncNow({ interactive: true });
  }
  async function disconnect() {
    const c = await cfg();
    Drive.signOut();
    await DB.setMeta('syncCfg', { ...(c || {}), enabled: false });
    setStatus({ state: 'off', msg: '' });
  }
  async function fetchAttachment(fileId) {
    const rf = (await DB.getMeta('remoteFiles', [])).find(f => f.fileId === fileId);
    if (!rf) return null;
    const c = await cfg(); await Drive.init(c.clientId);
    if (!Drive.tokenValid()) await Drive.signIn();
    const blob = await Drive.download(rf.driveId);
    const rec = { id: fileId, name: rf.name, type: rf.type, hash: rf.hash, blob: new Blob([blob], { type: rf.type || blob.type }), addedAt: Date.now() };
    await DB.silently(() => DB.put('files', rec));
    return rec;
  }

  return { syncNow, schedule, connect, disconnect, enabled, cfg, fetchAttachment, onStatus: f => listeners.push(f), get status() { return status; } };
})();
