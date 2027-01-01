// ===== Googleドライブ同期 =====
// データは自分のGoogleドライブの「アプリ専用領域（appDataFolder）」に保存されます。
// ドライブの通常のファイル一覧には表示されず、このアプリ以外からは読めません。

// ---------- 統合ロジック（純粋関数） ----------
// state = { tx:[], accounts:[], accountsAt, cats, catsAt, recons:{}, pending:[], aiCfg, aiCfgAt, tomb:{ tx:{id:ts}, acct:{id:ts}, pend:{id:ts} } }
const SyncCore = (() => {
  const maxMerge = (a = {}, b = {}) => {
    const o = { ...a };
    for (const [k, v] of Object.entries(b)) if (!(o[k] >= v)) o[k] = v;
    return o;
  };

  function merge(L, R, now = Date.now()) {
    if (!R) R = { tx: [], accounts: [], accountsAt: 0, cats: null, catsAt: 0, recons: {}, tomb: {} };
    const tomb = { tx: maxMerge(L.tomb?.tx, R.tomb?.tx), acct: maxMerge(L.tomb?.acct, R.tomb?.acct), pend: maxMerge(L.tomb?.pend, R.tomb?.pend) };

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
    // PayPay履歴とレシートを1件にまとめた取引（refsあり）を優先して残す
    const byExt = new Map();
    const keys = t => [t.extId, ...(t.refs || [])].filter(Boolean);
    for (const t of [...map.values()].sort((a, b) => (b.refs?.length || 0) - (a.refs?.length || 0) || (a.createdAt || 0) - (b.createdAt || 0) || (a.id < b.id ? -1 : 1))) {
      const ks = keys(t);
      if (!ks.length) continue;
      if (ks.some(k => byExt.has(k))) { map.delete(t.id); tomb.tx[t.id] = Math.max(now, t.updatedAt || 0); }
      else ks.forEach(k => byExt.set(k, t.id));
    }

    // 未解析の箱：IDごとに更新日時の新しい方。登録・破棄されたものは除く
    const pmap = new Map();
    const pAt = p => p.updatedAt || p.addedAt || 0;
    for (const p of L.pending || []) pmap.set(p.id, p);
    for (const p of R.pending || []) { const m = pmap.get(p.id); if (!m || pAt(p) > pAt(m)) pmap.set(p.id, p); }
    for (const [id, ts] of Object.entries(tomb.pend)) { const p = pmap.get(id); if (p && ts >= pAt(p)) pmap.delete(id); }
    for (const t of map.values()) for (const k of keys(t)) if (k.startsWith('pend:')) pmap.delete(k.slice(5));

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
        const byAt = new Map(cur.map(r => [r.at, r]));
        for (const r of list) {
          const m = byAt.get(r.at);
          if (!m) { const c = { ...r }; cur.push(c); byAt.set(r.at, c); }
          else {
            if (r.del && !m.del) m.del = true; // どちらかで削除した記録は削除
            if ((r.gap?.mAt || 0) > (m.gap?.mAt || 0)) m.gap = r.gap; // 差異のメモ・状態は新しい方
          }
        }
      }
    }
    Object.values(recons).forEach(l => l.sort((a, b) => a.at - b.at));

    // 180日より古い削除記録は整理
    const limit = now - 180 * 86400000;
    for (const k of ['tx', 'acct', 'pend']) for (const [id, ts] of Object.entries(tomb[k])) if (ts < limit) delete tomb[k][id];

    return {
      tx: [...map.values()],
      accounts: [...acc.values()],
      accountsAt: Math.max(L.accountsAt || 0, R.accountsAt || 0),
      cats, catsAt, recons, tomb,
      pending: [...pmap.values()],
      aiCfg: (R.aiCfgAt || 0) > (L.aiCfgAt || 0) ? R.aiCfg : (L.aiCfg || R.aiCfg || null),
      aiCfgAt: Math.max(L.aiCfgAt || 0, R.aiCfgAt || 0),
    };
  }
  return { merge };
})();

// ---------- Googleドライブ API ----------
const Drive = (() => {
  const API = 'https://www.googleapis.com/drive/v3/files';
  const UP = 'https://www.googleapis.com/upload/drive/v3/files';
  const SCOPE = 'https://www.googleapis.com/auth/drive.appdata';
  // ゲストページにレシート画像を載せるときだけ追加で許可をもらう（このアプリが作ったファイルだけを扱える権限）
  const SHARE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
  // Suicaの利用履歴のスプレッドシートを読むときだけ追加で許可をもらう（ドライブのファイルの閲覧のみ。変更・削除はできない）
  const READ_SCOPE = 'https://www.googleapis.com/auth/drive.readonly';
  const extraScope = share => share === true ? SHARE_SCOPE : share === 'read' ? READ_SCOPE : '';
  const GIS = 'https://accounts.google.com/gsi/client';
  const TOKEN_KEY = 'kakeibo-gtoken';
  const STATE_KEY = 'kakeibo-oauth-state';
  let tokenClient = null, clientId = null;

  const tokenRec = () => { try { const t = JSON.parse(localStorage.getItem(TOKEN_KEY)); return t && t.exp > Date.now() + 60000 ? t : null; } catch { return null; } };
  const tokenValid = () => tokenRec()?.token || null;
  const canShare = () => !!tokenRec()?.scope?.includes('drive.file');
  const canRead = () => !!tokenRec()?.scope?.includes('drive.readonly');
  const saveToken = (token, expiresIn, scope = '') => {
    localStorage.setItem(TOKEN_KEY, JSON.stringify({ token, scope, exp: Date.now() + (Number(expiresIn || 3600) - 60) * 1000 }));
    localStorage.removeItem(SILENT_KEY); localStorage.removeItem(BLOCK_KEY);
  };
  // 開いたときの自動ログイン用（この端末だけに保存。同期もしない）
  const SILENT_KEY = 'kakeibo-silent';      // 更新中の記録 { state, clientId, at, resume, tries }
  const BLOCK_KEY = 'kakeibo-silent-block'; // この時刻までは自動ログインを試さない
  const HINT_KEY = 'kakeibo-ghint';         // 同期に使っているGoogleアカウント（複数アカウントのときに取り違えないため）
  const REDIRECT_OK = 'kakeibo-redirect-ok'; // このURLで、画面移動型のログインから戻ってこられた
  const readJson = k => { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } };

  // iPhone/iPad の Safari と「ホーム画面に追加」したアプリはポップアップでのログインが不安定なため、
  // Googleのログイン画面へ移動して戻ってくる方式を使う
  const isIOS = /iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  const standalone = navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
  const usesRedirect = () => isIOS || standalone;
  const redirectUri = () => location.origin + location.pathname.replace(/index\.html$/, '');

  function setClient(id) { clientId = id; }
  async function init(id) {
    clientId = id;
    if (!usesRedirect()) await loadScript(GIS).catch(() => {});
  }
  function preload() { if (!usesRedirect()) loadScript(GIS).catch(() => {}); }

  function redirectSignIn(consent, share) {
    const state = Math.random().toString(36).slice(2) + Date.now().toString(36);
    localStorage.setItem(STATE_KEY, JSON.stringify({ state, clientId, at: Date.now() }));
    const q = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri(), response_type: 'token',
      scope: `${SCOPE} ${extraScope(share)}`.trim(), state, include_granted_scopes: 'true',
    });
    if (consent) q.set('prompt', 'consent'); else if (localStorage.getItem(HINT_KEY)) q.set('login_hint', localStorage.getItem(HINT_KEY));
    location.href = 'https://accounts.google.com/o/oauth2/v2/auth?' + q;
    return new Promise(() => {}); // ページを移動するので完了しない
  }
  // Googleのログインは約1時間で切れる。アプリを開いたときに切れていたら、画面を出さずに更新する（prompt=none）。
  // Googleへ一瞬移動して、そのまま戻ってくる。戻り値：true（移動した）| false（移動しない）
  async function silentSignIn(resume = null, stillOk = () => true) {
    const hint = localStorage.getItem(HINT_KEY);
    if (tokenValid() || !clientId || !hint || !navigator.onLine) return false;
    if (location.protocol !== 'https:' && !localStorage.getItem(REDIRECT_OK)) return false; // 戻り先として登録されていないURLかもしれない
    if (Number(localStorage.getItem(BLOCK_KEY)) > Date.now()) return false;
    const prev = readJson(SILENT_KEY);
    if (prev && Date.now() - prev.at < 15000) return false; // 別のタブなどで更新中
    const tries = (prev?.tries || 0) + 1;
    // 2回続けて戻ってこられなかったら、手で同期するまで自動ではやらない
    if (tries > 2) { localStorage.setItem(BLOCK_KEY, String(Date.now() + 3650 * 864e5)); return false; }
    // 本当に通信できるかを先に確かめる（圏外で移動すると、エラー画面になってしまうため）
    const ac = new AbortController(), timer = setTimeout(() => ac.abort(), 4000);
    try { await fetch('https://www.googleapis.com/generate_204', { mode: 'no-cors', cache: 'no-store', signal: ac.signal }); }
    catch { return false; } finally { clearTimeout(timer); }
    if (tokenValid() || !stillOk()) return false;
    const state = [...crypto.getRandomValues(new Uint8Array(16))].map(x => x.toString(16).padStart(2, '0')).join('');
    localStorage.setItem(SILENT_KEY, JSON.stringify({ state, clientId, at: Date.now(), resume, tries }));
    const q = new URLSearchParams({
      client_id: clientId, redirect_uri: redirectUri(), response_type: 'token', scope: SCOPE, state,
      include_granted_scopes: 'true', prompt: 'none', login_hint: hint,
    });
    nav.go('https://accounts.google.com/o/oauth2/v2/auth?' + q);
    return true;
  }
  const nav = { go: url => location.replace(url) };
  // 同期に使っているアカウントを覚えておく
  async function rememberAccount() {
    if (localStorage.getItem(HINT_KEY)) return;
    const j = await (await req('https://www.googleapis.com/drive/v3/about?fields=user(emailAddress)')).json();
    if (j.user?.emailAddress) localStorage.setItem(HINT_KEY, j.user.emailAddress);
  }
  // ログイン画面から戻ってきたときの処理。戻り値：null（該当なし）| { ok, clientId } | { error }
  function handleRedirect() {
    const h = location.hash;
    if (!/[#&](access_token|error)=/.test(h)) return null;
    const p = new URLSearchParams(h.slice(1));
    history.replaceState(null, '', location.pathname + location.search);
    const quiet = readJson(SILENT_KEY);
    if (quiet && quiet.state === p.get('state')) {
      localStorage.removeItem(SILENT_KEY);
      const scope = p.get('scope') || '';
      if (p.get('error') || !p.get('access_token') || (scope && !scope.includes('drive.appdata'))) {
        localStorage.setItem(BLOCK_KEY, String(Date.now() + 6 * 3600000)); // Google側でログアウト中など。しばらくは試さず「タップして同期」を出す
        return { silent: true, resume: quiet.resume, error: p.get('error') || 'scope' };
      }
      saveToken(p.get('access_token'), p.get('expires_in'), scope);
      return { ok: true, silent: true, resume: quiet.resume, clientId: quiet.clientId };
    }
    let saved = null;
    try { saved = JSON.parse(localStorage.getItem(STATE_KEY)); } catch { }
    localStorage.removeItem(STATE_KEY);
    if (!saved || saved.state !== p.get('state')) return { error: 'ログインの確認に失敗しました。もう一度お試しください' };
    if (p.get('error')) return { error: p.get('error') === 'access_denied' ? 'ログインがキャンセルされました' : 'Googleログインに失敗しました：' + p.get('error') };
    const scope = p.get('scope');
    if (scope && !scope.includes('drive.appdata')) return { error: 'Googleドライブへのアクセスが許可されませんでした。もう一度ログインしてチェックを入れてください' };
    saveToken(p.get('access_token'), p.get('expires_in'), scope || '');
    localStorage.setItem(REDIRECT_OK, '1'); localStorage.removeItem(HINT_KEY); // アカウントは次の同期で覚え直す
    return { ok: true, clientId: saved.clientId };
  }

  // ログイン。PCはポップアップ（開けなければ画面移動型に切り替え）、iPhoneは画面移動型
  // share=true：ゲストページ用の共有の許可も一緒にもらう
  function signIn(consent = false, share = false) {
    if (usesRedirect() || !window.google?.accounts?.oauth2) return redirectSignIn(consent, share);
    return new Promise((resolve, reject) => {
      tokenClient = google.accounts.oauth2.initTokenClient({
        client_id: clientId, scope: `${SCOPE} ${extraScope(share)}`.trim(), include_granted_scopes: true,
        ...(!consent && localStorage.getItem(HINT_KEY) ? { login_hint: localStorage.getItem(HINT_KEY) } : {}),
        callback: r => {
          if (r.error) return reject(new Error('Googleログインに失敗しました：' + r.error));
          saveToken(r.access_token, r.expires_in, r.scope || ''); localStorage.removeItem(HINT_KEY);
          if (share === true && !(r.scope || '').includes('drive.file')) return reject(new Error('レシート画像を共有する許可が得られませんでした。もう一度お試しください'));
          if (share === 'read' && !(r.scope || '').includes('drive.readonly')) return reject(new Error('ドライブのファイルを読む許可が得られませんでした。許可の画面でチェックを入れてください'));
          resolve(r.access_token);
        },
        error_callback: e => {
          if (e.type === 'popup_failed_to_open') return void redirectSignIn(consent, share);
          reject(new Error(e.type === 'popup_closed' ? 'ログインがキャンセルされました' : 'Googleログインに失敗しました：' + (e.message || e.type)));
        },
      });
      tokenClient.requestAccessToken({ prompt: consent ? 'consent' : '' });
    });
  }
  function signOut() {
    const t = tokenValid();
    if (t && window.google?.accounts?.oauth2) google.accounts.oauth2.revoke(t, () => {});
    [TOKEN_KEY, HINT_KEY, SILENT_KEY, BLOCK_KEY].forEach(k => localStorage.removeItem(k));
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
  // ---- ゲストページ用の共有画像（通常のドライブ内の専用フォルダ。リンクを知っている人が閲覧可） ----
  const GUEST_KEY = 'kakeiboGuest';
  async function guestFolder() {
    const q = new URLSearchParams({ q: `appProperties has { key='${GUEST_KEY}' and value='folder' } and trashed=false`, fields: 'files(id)', spaces: 'drive' });
    const j = await (await req(`${API}?${q}`)).json();
    if (j.files?.length) return j.files[0].id;
    const r = await req(`${API}?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'マイ会計簿 ゲストページ用（共有中のレシート）', mimeType: 'application/vnd.google-apps.folder', appProperties: { [GUEST_KEY]: 'folder' } }) });
    return (await r.json()).id;
  }
  async function shareFile(name, blob, folderId) {
    const meta = { name, parents: [folderId], appProperties: { [GUEST_KEY]: 'file' } };
    const b = 'kakeibo' + Math.random().toString(36).slice(2);
    const body = new Blob([
      `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(meta)}\r\n`,
      `--${b}\r\nContent-Type: ${blob.type || 'application/octet-stream'}\r\n\r\n`, blob, `\r\n--${b}--`,
    ]);
    const { id } = await (await req(`${UP}?uploadType=multipart&fields=id`, { method: 'POST', headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body })).json();
    await req(`${API}/${id}/permissions?fields=id`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ role: 'reader', type: 'anyone' }) });
    return id;
  }
  async function sharedExists(id) {
    try { const j = await (await req(`${API}/${id}?fields=id,trashed`)).json(); return !j.trashed; } catch (err) { if (err.auth) throw err; return false; }
  }
  async function removeAllShared() {
    const q = new URLSearchParams({ q: `appProperties has { key='${GUEST_KEY}' and value='folder' } and trashed=false`, fields: 'files(id)', spaces: 'drive' });
    const j = await (await req(`${API}?${q}`)).json();
    for (const f of j.files || []) await req(`${API}/${f.id}`, { method: 'DELETE' }); // フォルダごと削除（中の画像も消える）
    return (j.files || []).length;
  }
  // 名前でスプレッドシートを探す（ゴミ箱以外・更新が新しい順）
  async function findSheets(name) {
    const q = new URLSearchParams({
      q: `name contains '${name.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}' and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false`,
      fields: 'files(id,name,modifiedTime,ownedByMe,owners(emailAddress))', orderBy: 'modifiedTime desc', pageSize: '10', spaces: 'drive',
    });
    return (await (await req(`${API}?${q}`)).json()).files || [];
  }
  // ほかのアカウントから共有されたスプレッドシート（新しい順）。共有直後は名前の検索に出ないことがあるので、一覧から探す
  async function sharedSheets() {
    const q = new URLSearchParams({
      q: "sharedWithMe=true and mimeType='application/vnd.google-apps.spreadsheet' and trashed=false",
      fields: 'files(id,name,modifiedTime,ownedByMe,owners(emailAddress))', orderBy: 'sharedWithMeTime desc', pageSize: '100', spaces: 'drive',
    });
    return (await (await req(`${API}?${q}`)).json()).files || [];
  }
  const sheetInfo = async id => (await req(`${API}/${encodeURIComponent(id)}?fields=id,name,mimeType,ownedByMe,owners(emailAddress)`)).json();
  // スプレッドシートの指定したタブの中身（Google Sheets API。読むだけ）
  async function sheetValues(id, tab) {
    const token = tokenValid();
    if (!token) throw Object.assign(new Error('Googleへの再ログインが必要です'), { auth: true });
    const res = await fetch(`https://sheets.googleapis.com/v4/spreadsheets/${id}/values/${encodeURIComponent(`'${tab.replace(/'/g, "''")}'`)}?valueRenderOption=FORMATTED_VALUE`, { headers: { Authorization: 'Bearer ' + token } });
    if (res.status === 401) { localStorage.removeItem(TOKEN_KEY); throw Object.assign(new Error('Googleへの再ログインが必要です'), { auth: true }); }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      if (/SERVICE_DISABLED|has not been used|is disabled/i.test(t)) throw Object.assign(new Error('Google Sheets APIが有効になっていません。アプリの同期で使っているGoogle Cloudのプロジェクトで「Google Sheets API」を有効にしてください（有効にしてから数分かかることがあります）'), { sheetsApi: true });
      if (res.status === 400 && /parse range|Unable to parse/i.test(t)) throw Object.assign(new Error(`「${tab}」というタブが見つかりません。スクリプトの setup を実行したか、タブの名前を確かめてください`), { noTab: true });
      throw new Error(`スプレッドシートを読めませんでした（${res.status}）`);
    }
    return (await res.json()).values || [];
  }
  // スプレッドシート（最初のシート）をCSVの文字で受け取る
  const sheetCsv = async id => (await req(`${API}/${id}/export?mimeType=text/csv`)).text();
  const update = (id, blob) => req(`${UP}/${id}?uploadType=media`, { method: 'PATCH', headers: { 'Content-Type': blob.type }, body: blob });
  const remove = id => req(`${API}/${id}`, { method: 'DELETE' });
  return { nav, silentSignIn, rememberAccount, init, preload, setClient, usesRedirect, redirectUri, handleRedirect, signIn, signOut, tokenValid, canShare, canRead, findSheets, sharedSheets, sheetInfo, sheetCsv, sheetValues, list, download, create, update, remove, guestFolder, shareFile, sharedExists, removeAllShared };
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
    const [acc, cats, recons, tomb, aiCfg] = await Promise.all(['accounts', 'cats', 'recons', 'tombstones', 'aiCfg'].map(k => DB.getMetaRec(k)));
    return {
      tx: await DB.all('tx'),
      accounts: acc?.value || [], accountsAt: acc?.updatedAt || 0,
      cats: cats?.value || null, catsAt: cats?.updatedAt || 0,
      recons: recons?.value || {}, tomb: tomb?.value || { tx: {}, acct: {} },
      pending: await DB.all('pending'),
      aiCfg: aiCfg?.value || null, aiCfgAt: aiCfg?.updatedAt || 0,
    };
  }

  // 作ったゲストページのリンク { ページID: { url, amount, at, del? } }：ページごとに新しい方（at）を残す。取り消しは del で記録
  function mergeGuestPages(a = {}, b = {}) {
    const out = { ...a };
    for (const [k, v] of Object.entries(b || {})) if (v && (!out[k] || (v.at || 0) > (out[k].at || 0))) out[k] = v;
    return out;
  }

  async function run() {
    setStatus({ state: 'syncing', msg: '同期中…' });
    const files = await Drive.list();
    const stateFile = files.find(f => f.name === STATE);
    const remote = stateFile ? JSON.parse(await (await Drive.download(stateFile.id)).text()) : null;
    const local = await localState();
    const merged = SyncCore.merge(local, remote);
    const gpLocal = await DB.getMeta('guestPages', {}), gp = mergeGuestPages(gpLocal, remote?.guestPages);
    const gpChanged = JSON.stringify(gpLocal) !== JSON.stringify(gp);

    // この端末に反映
    const localMap = new Map(local.tx.map(t => [t.id, t]));
    const mergedIds = new Set(merged.tx.map(t => t.id));
    const put = merged.tx.filter(t => { const m = localMap.get(t.id); return !m || (m.updatedAt || 0) !== (t.updatedAt || 0); });
    const del = local.tx.filter(t => !mergedIds.has(t.id));
    const lp = new Map(local.pending.map(p => [p.id, p]));
    const mp = new Set(merged.pending.map(p => p.id));
    const pPut = merged.pending.filter(p => { const m = lp.get(p.id); return !m || JSON.stringify(m) !== JSON.stringify(p); });
    const pDel = local.pending.filter(p => !mp.has(p.id));
    const pendingChanged = pPut.length + pDel.length > 0 || (merged.aiCfgAt || 0) !== (local.aiCfgAt || 0);
    const changed = put.length + del.length > 0 || pendingChanged || gpChanged ||
      JSON.stringify([local.accounts, local.cats, local.recons]) !== JSON.stringify([merged.accounts, merged.cats, merged.recons]);
    await DB.silently(async () => {
      if (put.length) await DB.putMany('tx', put);
      for (const t of del) await DB.del('tx', t.id);
      await DB.setMeta('accounts', merged.accounts, merged.accountsAt);
      if (merged.cats) await DB.setMeta('cats', merged.cats, merged.catsAt);
      await DB.setMeta('recons', merged.recons);
      await DB.setMeta('tombstones', merged.tomb);
      for (const p of pPut) await DB.put('pending', p);
      for (const p of pDel) await DB.del('pending', p.id);
      if (merged.aiCfg) await DB.setMeta('aiCfg', merged.aiCfg, merged.aiCfgAt);
      if (gpChanged) await DB.setMeta('guestPages', gp);
    });

    // 添付ファイル：この端末にしかないものをアップロード、どの取引にも使われていないものは削除
    const usedFiles = new Set([...merged.tx, ...merged.pending].flatMap(t => [t.fileId, t.photoId]).filter(Boolean));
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
    const blob = new Blob([JSON.stringify({ app: 'my-kakeibo', version: 1, savedAt: new Date().toISOString(), ...merged, guestPages: gp })], { type: 'application/json' });
    if (stateFile) await Drive.update(stateFile.id, blob); else await Drive.create(STATE, blob);

    await DB.setMeta('lastSync', Date.now());
    await Drive.rememberAccount().catch(() => {});
    setStatus({ state: 'ok', at: Date.now(), msg: '' });
    return { changed, pendingChanged, received: put.filter(t => !localMap.has(t.id)).length, removed: del.length };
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

  // ボタン操作から呼ぶ。ポップアップ方式では、Safari に止められないよう待ち処理より先にログイン画面を開く
  async function connect(clientId) {
    clientId = clientId.trim();
    Drive.setClient(clientId);
    if (Drive.usesRedirect()) {
      await DB.setMeta('syncCfg', { clientId, enabled: true });
      return Drive.signIn(true);
    }
    const login = Drive.signIn(true);
    await DB.setMeta('syncCfg', { clientId, enabled: true });
    await login;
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
