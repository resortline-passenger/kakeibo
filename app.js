// ===== マイ会計簿 本体 =====
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const yen = n => (n < 0 ? '-¥' : '¥') + Math.abs(n).toLocaleString('ja-JP');
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const thisMonth = () => today().slice(0, 7);
const KIND = { expense: '支出', income: '収入', transfer: '振替' };
const SOURCE = { manual: '手入力', receipt: 'レシート', pdf: 'PDF', paypay: 'PayPay', suica: 'Suica', adjust: '照合' };
const ADJUST_CAT = '残高調整';

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---------- 状態 ----------
const S = { accounts: [], cats: { expense: [], income: [] }, tx: [], recons: {} };

const DEFAULT_ACCOUNTS = [
  { id: 'a_cash', name: '現金（財布）', type: 'cash', initial: 0 },
  { id: 'a_bank', name: '銀行口座', type: 'bank', initial: 0 },
  { id: 'a_paypay', name: 'PayPay残高', type: 'emoney', initial: 0 },
  { id: 'a_ppoint', name: 'PayPayポイント', type: 'emoney', initial: 0 },
  { id: 'a_suica', name: 'モバイルSuica', type: 'emoney', initial: 0 },
  { id: 'a_card', name: 'クレジットカード', type: 'card', initial: 0 },
];
const DEFAULT_CATS = {
  expense: ['食費', '外食', '日用品', '交通費', '住居', '水道光熱費', '通信費', '医療・健康', '衣服・美容', '趣味・娯楽', '交際費', '教育', '保険', '税金', '送金', '手数料', 'その他', '未分類'],
  income: ['給与', '賞与', '副収入', '返金', 'ポイント', '受取', '利息', 'その他', '未分類'],
};
const TYPE_LABEL = { cash: '現金', bank: '銀行', emoney: '電子マネー', card: 'クレカ', other: 'その他' };

async function load() {
  S.accounts = await DB.getMeta('accounts', null);
  if (!S.accounts) { S.accounts = structuredClone(DEFAULT_ACCOUNTS); await DB.setMeta('accounts', S.accounts, 0); }
  S.cats = await DB.getMeta('cats', null);
  if (!S.cats) { S.cats = structuredClone(DEFAULT_CATS); await DB.setMeta('cats', S.cats, 0); }
  S.recons = await DB.getMeta('recons', {});
  S.tx = await DB.all('tx');
}
const acct = id => S.accounts.find(a => a.id === id);
const acctName = id => acct(id)?.name ?? '(削除済み口座)';
const firstOfType = (t, fallback) => (S.accounts.find(a => a.type === t) || acct(fallback) || S.accounts[0])?.id;

function balanceOf(id, until = null) {
  const a = acct(id); let b = a ? a.initial : 0;
  for (const t of S.tx) {
    if (until && t.date > until) continue;
    if (t.kind === 'income' && t.accountId === id) b += t.amount;
    else if (t.kind === 'expense' && t.accountId === id) b -= t.amount;
    else if (t.kind === 'transfer') { if (t.accountId === id) b -= t.amount; if (t.toAccountId === id) b += t.amount; }
  }
  return b;
}

async function saveTx(tx) {
  tx.amount = Math.round(Math.abs(Number(tx.amount)));
  if (!Number.isFinite(tx.amount) || tx.amount <= 0) throw new Error('金額は1円以上の整数で入力してください');
  if (!tx.id) { tx.id = uid(); tx.createdAt = Date.now(); }
  tx.updatedAt = Date.now();
  await DB.put('tx', tx);
  const i = S.tx.findIndex(t => t.id === tx.id);
  if (i >= 0) S.tx[i] = tx; else S.tx.push(tx);
}
async function saveManyTx(list) {
  const now = Date.now();
  list.forEach((t, i) => { t.id = t.id || uid(); t.createdAt = t.createdAt || now + i; t.updatedAt = now; });
  await DB.putMany('tx', list);
  S.tx.push(...list);
}
async function addTombstone(kind, id) {
  const tomb = await DB.getMeta('tombstones', { tx: {}, acct: {} });
  (tomb[kind] ||= {})[id] = Date.now();
  await DB.setMeta('tombstones', tomb);
}
async function deleteTx(id) {
  const t = S.tx.find(x => x.id === id);
  await addTombstone('tx', id);
  await DB.del('tx', id);
  S.tx = S.tx.filter(x => x.id !== id);
  await AIBox.dropFileIfUnused(t?.fileId);
  await AIBox.dropFileIfUnused(t?.photoId);
}

// 過去の同じ店名からカテゴリを推定（学習）
const KEYWORDS = [
  [/(セブン|ローソン|ファミリーマート|ファミマ|ミニストップ|デイリー|コンビニ)/, '食費'],
  [/(イオン|西友|ライフ|イトーヨーカドー|マルエツ|成城石井|スーパー|業務スーパー|オーケー)/, '食費'],
  [/(マクドナルド|スターバックス|スタバ|ドトール|すき家|吉野家|松屋|ガスト|サイゼリヤ|カフェ|食堂|ラーメン|寿司)/, '外食'],
  [/(マツモトキヨシ|ウエルシア|ツルハ|スギ薬局|ドラッグ|ダイソー|セリア|無印)/, '日用品'],
  [/(JR|鉄道|メトロ|バス|タクシー|交通|Suica|PASMO|ICOCA)/i, '交通費'],
  [/(ドコモ|au|ソフトバンク|楽天モバイル|ahamo|povo|LINEMO)/i, '通信費'],
  [/(電力|ガス|水道)/, '水道光熱費'],
  [/(病院|クリニック|医院|歯科|薬局)/, '医療・健康'],
  [/(ユニクロ|GU|ZARA|美容|ヘア)/i, '衣服・美容'],
];
function guessCategory(payee, kind = 'expense') {
  if (!payee) return '未分類';
  const hit = [...S.tx].filter(t => t.kind === kind && t.payee === payee && t.category && t.category !== '未分類')
    .sort((a, b) => b.createdAt - a.createdAt)[0];
  if (hit) return hit.category;
  if (kind === 'expense') for (const [re, c] of KEYWORDS) if (re.test(payee) && S.cats.expense.includes(c)) return c;
  return '未分類';
}

// ---------- ファイル保存・読み込み ----------
async function sha256(buf) {
  if (!crypto.subtle) return null;
  const h = await crypto.subtle.digest('SHA-256', buf);
  return [...new Uint8Array(h)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function findFileByHash(hash) {
  if (!hash) return null;
  const local = (await DB.all('files')).find(f => f.hash === hash);
  if (local) return local;
  const remote = (await DB.getMeta('remoteFiles', [])).find(f => f.hash === hash);
  return remote ? { id: remote.fileId, name: remote.name } : null;
}
async function showFile(fileId) {
  let f = await DB.get('files', fileId);
  if (!f && await Sync.enabled()) {
    toast('Googleドライブから添付を取得中…');
    try { f = await Sync.fetchAttachment(fileId); } catch (err) { return toast(err.message); }
  }
  if (!f) return toast('添付ファイルが見つかりません');
  const url = URL.createObjectURL(f.blob);
  const body = $('#modal-body');
  body.innerHTML = f.type === 'application/pdf'
    ? `<iframe src="${url}"></iframe>` : `<img src="${url}" alt="">`;
  body.insertAdjacentHTML('beforeend', `<p class="hint">${esc(f.name)}　<a href="${url}" download="${esc(f.name)}">ダウンロード</a></p>`);
  $('#modal').showModal();
}

// 外部ライブラリは中身のハッシュ（SRI）で固定し、配信元で改ざんされていたら実行しない
const LIBS = {
  pdf: ['https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js', 'sha384-/1qUCSGwTur9vjf/z9lmu/eCUYbpOTgSjmpbMQZ1/CtX2v/WcAIKqRv+U1DUCG6e'],
  pdfWorker: ['https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js', 'sha384-SnzOobpRMLXZ52iJvZm/C0fYw0OQemTXzTjIsdsfMcrCtCEe9qgzxTd3RSklO5x2'],
  tesseract: ['https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/tesseract.min.js', 'sha384-GJqSu7vueQ9qN0E9yLPb3Wtpd7OrgK8KmYzC8T1IysG1bcvxvIO4qtYR/D3A991F'],
  tessWorker: ['https://cdn.jsdelivr.net/npm/tesseract.js@5.1.1/dist/worker.min.js', 'sha384-zxn+VqofFzXpH99dUb3fa4ywoSBQJPy6/6oEaJHPlblZXr53a0g1Jl6720vgSzB7'],
  tessCoreSimd: ['https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1/tesseract-core-simd-lstm.wasm.js', 'sha384-YM1G+zaWYy9VSRP2C101LCgzh7n3Hqb6OEm9qDoZYgCADsni3nnECskC3WialQB7'],
  tessCore: ['https://cdn.jsdelivr.net/npm/tesseract.js-core@5.1.1/tesseract-core-lstm.wasm.js', 'sha384-EKWY5JDwphQoyxhvYU7eaCcyQ0EdV6fZK3L2vzfZcv2ichRdNd6pSnyWPNv6fMuR'],
};
const LIB_ERR = 'ライブラリを読み込めませんでした（ネット接続を確認してください。内容が改ざんされている場合も読み込みません）: ';
function loadScript(src, integrity) {
  return new Promise((res, rej) => {
    if ($$('script').some(s => s.src === src)) return res();
    const s = document.createElement('script'); s.src = src; s.onload = res;
    if (integrity) { s.integrity = integrity; s.crossOrigin = 'anonymous'; }
    s.onerror = () => rej(new Error(LIB_ERR + src));
    document.head.appendChild(s);
  });
}
// Web Worker の中で動くファイルはSRIを指定できないので、ハッシュを確認してから blob URL にして渡す
const verifiedUrls = {};
async function verifiedBlobUrl([url, integrity], suffix = '') {
  if (verifiedUrls[url]) return verifiedUrls[url];
  let res;
  try { res = await fetch(url, { integrity, mode: 'cors', credentials: 'omit' }); } catch { throw new Error(LIB_ERR + url); }
  if (!res.ok) throw new Error(LIB_ERR + url);
  const blob = new Blob([await res.arrayBuffer()], { type: 'application/javascript' });
  return (verifiedUrls[url] = URL.createObjectURL(blob) + suffix);
}
// WebAssembly SIMD に対応しているか（対応していれば速い版の文字読み取りエンジンを使う）
const WASM_SIMD = (() => { try { return WebAssembly.validate(new Uint8Array([0, 97, 115, 109, 1, 0, 0, 0, 1, 5, 1, 96, 0, 1, 123, 3, 2, 1, 0, 10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11])); } catch { return false; } })();

async function ocr(canvasOrImg, onProgress) {
  await loadScript(...LIBS.tesseract);
  const [workerPath, corePath] = await Promise.all([
    verifiedBlobUrl(LIBS.tessWorker),
    verifiedBlobUrl(WASM_SIMD ? LIBS.tessCoreSimd : LIBS.tessCore, '#.js'), // 末尾が .js だとそのファイルを直接使う
  ]);
  const r = await Tesseract.recognize(canvasOrImg, 'jpn+eng', {
    workerPath, corePath,
    logger: m => m.status === 'recognizing text' && onProgress?.(Math.round(m.progress * 100)),
  });
  return r.data.text;
}
async function imageToCanvas(blob, max = 2000) {
  const img = await createImageBitmap(blob);
  const k = Math.min(1, max / Math.max(img.width, img.height));
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return c;
}
async function pdfOpen(buf) {
  await loadScript(...LIBS.pdf);
  pdfjsLib.GlobalWorkerOptions.workerSrc = await verifiedBlobUrl(LIBS.pdfWorker);
  return pdfjsLib.getDocument({ data: buf, isEvalSupported: false }).promise;
}
async function pdfText(pdf) {
  const out = [];
  for (let p = 1; p <= Math.min(pdf.numPages, 5); p++) {
    const tc = await (await pdf.getPage(p)).getTextContent();
    let line = [], lastY = null;
    for (const it of tc.items) {
      const y = Math.round(it.transform[5]);
      if (lastY !== null && Math.abs(y - lastY) > 3) { out.push(line.join(' ')); line = []; }
      line.push(it.str); lastY = y;
    }
    out.push(line.join(' '));
  }
  return out.join('\n');
}
async function pdfPageCanvas(pdf, scale = 2) {
  const page = await pdf.getPage(1);
  const vp = page.getViewport({ scale });
  const c = document.createElement('canvas'); c.width = vp.width; c.height = vp.height;
  await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
  return c;
}

// ---------- 共通UI部品 ----------
function acctOptions(sel, { blank = false } = {}) {
  return (blank ? '<option value="">（すべて）</option>' : '') +
    S.accounts.map(a => `<option value="${a.id}" ${a.id === sel ? 'selected' : ''}>${esc(a.name)}</option>`).join('');
}
function catOptions(kind, sel) {
  const list = [...(S.cats[kind] || [])];
  if (sel && !list.includes(sel)) list.push(sel);
  return list.map(c => `<option ${c === sel ? 'selected' : ''}>${esc(c)}</option>`).join('');
}

// 取引フォーム（手入力・編集・レシート取り込みで共用）
function txForm(tx, { submitLabel = '登録', onSubmit, onCancel, withFile = false }) {
  const f = document.createElement('form');
  const name = 'k' + uid().slice(0, 8);
  f.innerHTML = `
    <div class="row"><span>種別</span><span class="seg">
      ${Object.entries(KIND).map(([k, v]) => `<label><input type="radio" name="${name}" value="${k}">${v}</label>`).join('')}
    </span></div>
    <div class="row"><span>日時</span><span class="dt"><input type="date" name="date" required><input type="time" name="time" step="60" aria-label="時刻（24時間）"></span></div>
    <div class="row"><span>金額（円）</span><input type="text" inputmode="numeric" name="amount" class="amt" required placeholder="0"></div>
    <div class="row"><span class="lbl-acct">支払元</span><select name="accountId"></select></div>
    <div class="row r-to"><span>入金先</span><select name="toAccountId"></select></div>
    <div class="row r-cat"><span>カテゴリ</span><select name="category"></select></div>
    <div class="row"><span>店名・相手</span><input name="payee" list="payee-list"></div>
    <div class="row r-transit"><span>区間</span><span style="display:flex;gap:6px;align-items:center"><input name="from" placeholder="出発" style="width:45%"> → <input name="to" placeholder="到着" style="width:45%"></span></div>
    <div class="row r-transit"><span></span><label class="inline"><input type="checkbox" name="reimburse"> 精算対象（会社・取引先に請求する交通費）</label></div>
    <div class="row"><span>メモ</span><input name="memo"></div>
    ${withFile ? '<div class="row"><span>添付</span><input type="file" name="file" accept="image/*,application/pdf"></div>' : ''}
    <div class="warnmsg"></div>
    <div class="toolbar"><button type="submit">${submitLabel}</button>${onCancel ? '<button type="button" class="secondary cancel">キャンセル</button>' : ''}</div>`;
  const el = n => f.elements[n];
  const kindVal = () => f.querySelector(`input[name="${name}"]:checked`)?.value || 'expense';
  function sync(keepCat) {
    const k = kindVal();
    $('.lbl-acct', f).textContent = k === 'income' ? '入金先' : k === 'transfer' ? '移動元' : '支払元';
    $('.r-to', f).style.display = k === 'transfer' ? '' : 'none';
    $('.r-cat', f).style.display = k === 'transfer' ? 'none' : '';
    if (k !== 'transfer') {
      const cur = keepCat ? el('category').value : '';
      el('category').innerHTML = catOptions(k, cur || (keepCat ? '' : '未分類'));
    }
    $$('.r-transit', f).forEach(r => r.style.display = (k === 'expense' && el('category').value === '交通費') ? '' : 'none');
  }
  function fill(t) {
    (f.querySelector(`input[name="${name}"][value="${t.kind || 'expense'}"]`) || {}).checked = true;
    el('date').value = t.date || today();
    el('time').value = normTime(t.time);
    el('amount').value = t.amount ? t.amount.toLocaleString('ja-JP') : '';
    el('accountId').innerHTML = acctOptions(t.accountId || 'a_cash');
    el('toAccountId').innerHTML = acctOptions(t.toAccountId || 'a_paypay');
    el('category').innerHTML = catOptions(t.kind === 'income' ? 'income' : 'expense', t.category || '未分類');
    el('payee').value = t.payee || ''; el('memo').value = t.memo || '';
    el('from').value = t.transit?.from || ''; el('to').value = t.transit?.to || '';
    el('reimburse').checked = !!t.reimburse;
    sync(true);
  }
  fill(tx);
  f.addEventListener('change', e => {
    if (e.target.name === name) sync(false);
    if (e.target.name === 'category') sync(true);
  });
  el('payee').addEventListener('change', () => {
    if (kindVal() !== 'transfer' && el('category').value === '未分類') {
      el('category').value = guessCategory(el('payee').value.trim(), kindVal()); sync(true);
    }
  });
  el('amount').addEventListener('blur', () => {
    const v = Parsers.parseYen(el('amount').value); if (v != null) el('amount').value = Math.abs(v).toLocaleString('ja-JP');
  });
  f.addEventListener('submit', async e => {
    e.preventDefault();
    const k = kindVal();
    const amount = Parsers.parseYen(el('amount').value);
    if (amount == null || amount === 0) return toast('金額を正しく入力してください');
    if (k === 'transfer' && el('accountId').value === el('toAccountId').value) return toast('移動元と入金先が同じです');
    const out = {
      ...tx, kind: k, date: el('date').value, time: normTime(el('time').value), amount: Math.abs(amount),
      accountId: el('accountId').value,
      toAccountId: k === 'transfer' ? el('toAccountId').value : undefined,
      category: k === 'transfer' ? undefined : el('category').value,
      payee: el('payee').value.trim(), memo: el('memo').value.trim(),
    };
    if (k === 'expense' && out.category === '交通費') {
      out.transit = { from: el('from').value.trim(), to: el('to').value.trim() };
      out.reimburse = el('reimburse').checked;
    } else { delete out.transit; delete out.reimburse; }
    try { await onSubmit(out, withFile ? el('file').files[0] : null, f); }
    catch (err) { console.error(err); toast(err.message); }
  });
  $('.cancel', f)?.addEventListener('click', onCancel);
  f.fill = fill;
  f.setWarn = html => { $('.warnmsg', f).innerHTML = html ? `<div class="alert warn">${html}</div>` : ''; };
  return f;
}

// 写真を「文字が読める画質」のJPEGに縮小（長辺2000px・画質75%）。小さくならなければ元のまま
const IMG_MAX = 2000, IMG_QUALITY = 0.75;
async function shrinkImage(file) {
  if (!/^image\//.test(file.type) || file.type === 'image/gif' || file.type === 'image/svg+xml') return file;
  try {
    const img = await createImageBitmap(file);
    const k = Math.min(1, IMG_MAX / Math.max(img.width, img.height));
    const c = document.createElement('canvas');
    c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    const g = c.getContext('2d');
    g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height); // 透過PNG対策
    g.drawImage(img, 0, 0, c.width, c.height);
    img.close?.();
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', IMG_QUALITY));
    if (!blob || blob.size >= file.size) return file;
    return new File([blob], file.name.replace(/\.[^.]+$/, '') + '.jpg', { type: 'image/jpeg' });
  } catch (err) {
    console.warn('画像の縮小に失敗したため元のまま保存します', err);
    return file;
  }
}

// hash は元ファイルのもの（同じ写真を再登録したときの重複検出用）
async function storeFile(original, buf, hash) {
  const file = await shrinkImage(original);
  const id = uid();
  await DB.put('files', { id, name: file.name, type: file.type || (file.name.endsWith('.pdf') ? 'application/pdf' : ''), blob: file, hash, addedAt: Date.now() });
  return id;
}

// 時刻を HH:MM（24時間）にそろえる。読めなければ空文字
function normTime(t) {
  const m = String(t || '').normalize('NFKC').match(/(\d{1,2})[:時](\d{2})/);
  if (!m || +m[1] > 23 || +m[2] > 59) return '';
  return `${m[1].padStart(2, '0')}:${m[2]}`;
}
// 日時の表示：YYYY-MM-DD HH:MM（時刻がなければ日付だけ）
function stamp(date, time) {
  const hm = normTime(time);
  return `${date || ''}${hm ? ' ' + hm : ''}`;
}

function sameTx(t) {
  return S.tx.filter(x => x.id !== t.id && x.date === t.date && x.amount === t.amount && x.kind === t.kind);
}

// ---------- 画面切替 ----------
const renderers = {};
function show(view) {
  $$('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === view));
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + view));
  currentView = view;
  renderers[view]?.();
  window.scrollTo(0, 0);
}
$('#tabs').addEventListener('click', e => { if (e.target.dataset.view) show(e.target.dataset.view); });

function refreshPayeeList() {
  let dl = $('#payee-list');
  if (!dl) { dl = document.createElement('datalist'); dl.id = 'payee-list'; document.body.appendChild(dl); }
  const set = [...new Set(S.tx.map(t => t.payee).filter(Boolean))].slice(-300);
  dl.innerHTML = set.map(p => `<option value="${esc(p)}">`).join('');
}

// ---------- ホーム ----------
renderers.dashboard = () => {
  const m = $('#dash-month').value || thisMonth();
  const txs = S.tx.filter(t => t.date.startsWith(m));
  const inc = txs.filter(t => t.kind === 'income' && t.category !== ADJUST_CAT).reduce((s, t) => s + t.amount, 0);
  const exp = txs.filter(t => t.kind === 'expense' && t.category !== ADJUST_CAT).reduce((s, t) => s + t.amount, 0);
  const adj = txs.filter(t => t.category === ADJUST_CAT).reduce((s, t) => s + (t.kind === 'income' ? t.amount : -t.amount), 0);
  const total = S.accounts.reduce((s, a) => s + balanceOf(a.id), 0);
  $('#dash-summary').innerHTML = [
    ['収入', yen(inc), 'inc'], ['支出', yen(exp), 'exp'], ['収支', yen(inc - exp), inc - exp >= 0 ? 'inc' : 'exp'],
    ['純資産（全口座合計）', yen(total), ''], ['取引件数', txs.length + ' 件', ''],
  ].map(([l, v, c]) => `<div class="card"><div class="label">${l}</div><div class="value ${c}">${v}</div></div>`).join('');

  const alerts = [];
  const unc = S.tx.filter(t => t.category === '未分類').length;
  if (unc) alerts.push(`未分類の取引が <b>${unc}件</b> あります。<button class="link" data-goto="list-uncat">確認する</button>`);
  if (adj) alerts.push(`この月は残高調整（使途不明金）が <b>${yen(adj)}</b> あります。`);
  for (const a of S.accounts) {
    const r = (S.recons[a.id] || []).at(-1);
    if (!r) alerts.push(`「${esc(a.name)}」はまだ残高照合していません。`);
    else if (r.actual !== r.book) alerts.push(`「${esc(a.name)}」の前回照合（${r.date}）で ${yen(r.actual - r.book)} のズレがありました。`);
  }
  $('#dash-alerts').innerHTML = alerts.length
    ? `<div class="alert warn">${alerts.join('<br>')}　<button class="link" data-goto="accounts">残高照合へ</button></div>`
    : '<div class="alert okbox">すべての口座が照合済みで、ズレはありません。</div>';

  $('#dash-accounts').innerHTML = `<table>${S.accounts.map(a => {
    const b = balanceOf(a.id);
    return `<tr><td>${esc(a.name)}<span class="badge">${TYPE_LABEL[a.type] || ''}</span></td><td class="num ${b < 0 ? 'exp' : ''}">${yen(b)}</td></tr>`;
  }).join('')}<tr><th>合計</th><th class="num">${yen(total)}</th></tr></table>`;

  const byCat = {};
  txs.filter(t => t.kind === 'expense' && t.category !== ADJUST_CAT).forEach(t => byCat[t.category] = (byCat[t.category] || 0) + t.amount);
  const ents = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
  const max = ents[0]?.[1] || 1;
  $('#dash-cats').innerHTML = ents.length ? ents.map(([c, v]) =>
    `<div class="bar"><span>${esc(c)}</span><div class="track"><div class="fill" style="width:${(v / max * 100).toFixed(1)}%"></div></div><span class="num">${yen(v)}</span></div>`).join('')
    : '<p class="muted">この月の支出はまだありません。</p>';
};
$('#dash-month').addEventListener('change', renderers.dashboard);
document.addEventListener('click', e => {
  const g = e.target.dataset?.goto;
  if (!g) return;
  if (g === 'list-uncat') { $('#list-month').value = ''; $('#list-cat').value = '未分類'; show('list'); }
  else show(g);
});

// ---------- 取引一覧 ----------
// チェックを外した取引（初期状態はすべてチェックON）
const listUnchecked = new Set();
let listRows = [];
renderers.list = () => {
  const aSel = $('#list-account'), cSel = $('#list-cat');
  const aVal = aSel.value, cVal = cSel.value;
  aSel.innerHTML = acctOptions(aVal, { blank: true });
  const cats = [...new Set([...S.cats.expense, ...S.cats.income, ADJUST_CAT])];
  cSel.innerHTML = '<option value="">（すべて）</option><option value="__transfer">（振替）</option>' + cats.map(c => `<option ${c === cVal ? 'selected' : ''}>${esc(c)}</option>`).join('');
  cSel.value = cVal;
  const m = $('#list-month').value, q = $('#list-q').value.trim().toLowerCase();
  const rows = S.tx.filter(t =>
    (!m || t.date.startsWith(m)) &&
    (!aVal || t.accountId === aVal || t.toAccountId === aVal) &&
    (!cVal || (cVal === '__transfer' ? t.kind === 'transfer' : t.category === cVal)) &&
    (!q || `${t.payee} ${t.memo} ${t.transit?.from ?? ''} ${t.transit?.to ?? ''}`.toLowerCase().includes(q))
  ).sort((a, b) => b.date.localeCompare(a.date) || normTime(b.time).localeCompare(normTime(a.time)) || b.createdAt - a.createdAt);
  const inc = rows.filter(t => t.kind === 'income').reduce((s, t) => s + t.amount, 0);
  const exp = rows.filter(t => t.kind === 'expense').reduce((s, t) => s + t.amount, 0);
  $('#list-total').innerHTML = `${rows.length}件　収入 <span class="inc">${yen(inc)}</span>　支出 <span class="exp">${yen(exp)}</span>`;
  listRows = rows;
  const allOn = rows.length > 0 && rows.every(t => !listUnchecked.has(t.id));
  $('#list-table').innerHTML = `<tr><th class="c-chk"><input type="checkbox" id="list-chk-all" ${allOn ? 'checked' : ''} title="すべて選択・解除" aria-label="すべて選択"></th><th>日付</th><th>種別</th><th>口座</th><th>カテゴリ</th><th>内容</th><th class="num">金額</th><th></th><th></th></tr>` +
    rows.map(t => {
      const sign = t.kind === 'income' ? '+' : t.kind === 'expense' ? '-' : '';
      const cls = t.kind === 'income' ? 'inc' : t.kind === 'expense' ? 'exp' : 'muted';
      const ac = t.kind === 'transfer' ? `${esc(acctName(t.accountId))} → ${esc(acctName(t.toAccountId))}` : esc(acctName(t.accountId));
      const desc = [t.payee, t.transit && (t.transit.from || t.transit.to) ? `${t.transit.from}→${t.transit.to}` : '', t.memo].filter(Boolean).map(esc).join(' / ');
      return `<tr class="txrow"><td class="c-chk"><input type="checkbox" class="txchk" data-id="${t.id}" ${listUnchecked.has(t.id) ? '' : 'checked'} aria-label="請求に含める"></td><td class="c-date">${t.date}${normTime(t.time) ? ` <span class="muted">${normTime(t.time)}</span>` : ''}</td><td class="c-kind" data-meta="　${esc(acctName(t.accountId))}${t.category ? ' / ' + esc(t.category) : ''}">${KIND[t.kind]}<span class="badge">${SOURCE[t.source] || ''}</span></td>
        <td class="c-acct">${ac}</td><td class="c-cat">${esc(t.category || '')}</td><td class="c-desc">${desc || '<span class="muted">（内容なし）</span>'}</td><td class="num c-amt ${cls}">${sign}${yen(t.amount)}</td>
        <td class="c-file">${t.fileId ? `<button class="link" data-file="${t.fileId}" title="添付を表示">📎</button>` : ''}</td>
        <td class="c-ops"><button class="small secondary" data-edit="${t.id}">編集</button> <button class="small secondary" data-del="${t.id}">削除</button></td></tr>`;
    }).join('');
  updateListSel();
};
// チェックした取引の請求額：支出の合計 − 収入の合計（振替は含めない）
function billOf(list) {
  return list.reduce((s, t) => s + (t.kind === 'expense' ? t.amount : t.kind === 'income' ? -t.amount : 0), 0);
}
function listSelected() { return listRows.filter(t => !listUnchecked.has(t.id)); }
function updateListSel() {
  const sel = listSelected(), billable = sel.filter(t => t.kind !== 'transfer');
  const bill = billOf(sel);
  $('#list-sel').innerHTML = `チェック ${sel.length}件　請求対象 <b>${yen(bill)}</b> <span class="muted">（支出 − 収入。振替は含めません）</span>
    <button id="guest-new" class="small" ${billable.length && bill > 0 ? '' : 'disabled'}>ゲストページを作成</button>`;
  const all = $('#list-chk-all');
  if (all) { const on = sel.length; all.checked = on === listRows.length && on > 0; all.indeterminate = on > 0 && on < listRows.length; }
}
$('#list-table').addEventListener('change', e => {
  if (e.target.classList.contains('txchk')) {
    if (e.target.checked) listUnchecked.delete(e.target.dataset.id); else listUnchecked.add(e.target.dataset.id);
    updateListSel();
  }
  if (e.target.id === 'list-chk-all') {
    listRows.forEach(t => e.target.checked ? listUnchecked.delete(t.id) : listUnchecked.add(t.id));
    $$('#list-table .txchk').forEach(c => c.checked = e.target.checked);
    updateListSel();
  }
});
['#list-month', '#list-account', '#list-cat'].forEach(s => $(s).addEventListener('change', renderers.list));
$('#list-q').addEventListener('input', renderers.list);
$('#list-all-months').addEventListener('click', () => { $('#list-month').value = ''; renderers.list(); });
$('#list-table').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.file) showFile(b.dataset.file);
  if (b.dataset.edit) openEntry(S.tx.find(t => t.id === b.dataset.edit));
  if (b.dataset.del) {
    const t = S.tx.find(x => x.id === b.dataset.del);
    if (!confirm(`${stamp(t.date, t.time)} ${t.payee || ''} ${yen(t.amount)} を削除しますか？（元に戻せません）`)) return;
    await deleteTx(t.id); toast('削除しました'); renderers.list();
  }
});

// ---------- ゲストページ（請求ページ）の作成 ----------
// 内容はリンクの「#」以降に圧縮して入れる。#以降はサーバーに送られないので、どこにも保存されない
async function packGuest(obj) {
  const bytes = new TextEncoder().encode(JSON.stringify(obj));
  let data = bytes, tag = 'j';
  if (typeof CompressionStream !== 'undefined') {
    data = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate-raw'))).arrayBuffer());
    tag = 'z';
  }
  let bin = ''; for (let i = 0; i < data.length; i += 0x8000) bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
  return tag + '.' + btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
const Guest = {
  items: [], total: 0, touched: false,
  open() {
    this.items = listSelected().filter(t => t.kind !== 'transfer')
      .sort((a, b) => a.date.localeCompare(b.date) || normTime(a.time).localeCompare(normTime(b.time)));
    this.total = billOf(this.items); this.touched = false;
    const f = $('#guest-form'), m = $('#list-month').value;
    f.reset();
    f.title.value = m ? `${m.slice(0, 4)}年${+m.slice(5)}月分のご請求` : 'ご請求';
    f.split.value = 1;
    this.recalc();
    $('#guest-summary').textContent = `チェックした ${this.items.length}件（${this.items[0]?.date} 〜 ${this.items.at(-1)?.date}）　合計 ${yen(this.total)}`;
    $('#guest-result').hidden = true;
    $('#guest-dlg').showModal();
  },
  recalc() {
    const f = $('#guest-form'), n = Math.max(1, Math.min(99, parseInt(f.split.value, 10) || 1));
    if (!this.touched) f.amount.value = Math.ceil(this.total / n).toLocaleString('ja-JP'); // 割り切れない端数は切り上げ
  },
  async create() {
    const f = $('#guest-form');
    const amount = Parsers.parseYen(f.amount.value);
    if (amount == null || amount <= 0) return toast('請求金額を正しく入力してください');
    const n = Math.max(1, Math.min(99, parseInt(f.split.value, 10) || 1));
    const data = {
      v: 1, title: f.title.value.trim() || 'ご請求', to: f.to.value.trim(), from: f.from.value.trim(), msg: f.msg.value.trim(),
      issued: today(), split: n, total: this.total, amount,
      items: this.items.map(t => ({
        d: t.date, t: normTime(t.time), p: t.payee || (t.transit && (t.transit.from || t.transit.to) ? `${t.transit.from}→${t.transit.to}` : ''),
        c: f.showCat.checked ? (t.category || '') : '', m: f.showMemo.checked ? (t.memo || '') : '',
        a: t.kind === 'income' ? -t.amount : t.amount,
      })),
    };
    const url = new URL('guest.html', location.href).href.split('#')[0] + '#' + await packGuest(data);
    $('#guest-url').value = url;
    $('#guest-open').href = url;
    $('#guest-share').hidden = !navigator.share;
    $('#guest-result').hidden = false;
    $('#guest-url').scrollIntoView({ block: 'nearest' });
  },
};
document.addEventListener('click', e => { if (e.target.id === 'guest-new') Guest.open(); });
$('#guest-form').addEventListener('submit', e => { e.preventDefault(); Guest.create(); });
$('#guest-form').split.addEventListener('input', () => Guest.recalc());
$('#guest-form').amount.addEventListener('input', () => { Guest.touched = true; });
$('#guest-form').amount.addEventListener('blur', e => { const v = Parsers.parseYen(e.target.value); if (v != null) e.target.value = Math.abs(v).toLocaleString('ja-JP'); });
$('#guest-auto').addEventListener('click', () => { Guest.touched = false; Guest.recalc(); });
$('#guest-cancel').addEventListener('click', () => $('#guest-dlg').close());
$('#guest-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText($('#guest-url').value); toast('リンクをコピーしました'); }
  catch { $('#guest-url').select(); toast('リンクを選択しました。コピーしてください'); }
});
$('#guest-share').addEventListener('click', () => navigator.share({ title: $('#guest-form').title.value, url: $('#guest-url').value }).catch(() => {}));

// ---------- 手入力 ----------
function openEntry(tx) {
  const editing = !!tx?.id;
  $('#entry-title').textContent = editing ? '取引を編集' : '取引を追加';
  const base = tx || { kind: 'expense', date: today(), accountId: 'a_cash', category: '未分類', source: 'manual' };
  const f = txForm(base, {
    submitLabel: editing ? '保存' : '登録', withFile: !editing || !tx.fileId,
    onCancel: editing ? () => show('list') : null,
    onSubmit: async (t, file, form) => {
      if (!editing && sameTx(t).length && !form.dataset.confirmed) {
        form.dataset.confirmed = '1';
        return form.setWarn(`同じ日付・金額の${KIND[t.kind]}が既に${sameTx(t).length}件あります。二重登録でなければもう一度「登録」を押してください。`);
      }
      if (file) {
        const buf = await file.arrayBuffer();
        t.fileId = await storeFile(file, buf, await sha256(buf));
      }
      await saveTx(t); refreshPayeeList();
      toast(editing ? '保存しました' : `登録しました：${yen(t.amount)}`);
      if (editing) show('list'); else openEntry({ ...base, kind: t.kind, accountId: t.accountId, date: t.date, category: '未分類', source: 'manual' });
    },
  });
  $('#entry-form').replaceWith(f); f.id = 'entry-form';
  if (editing) { $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-entry')); $$('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === 'entry')); }
}
renderers.entry = () => openEntry(null);

// ---------- レシート・PDF ----------
async function receiptAdd(files) {
  if (!files?.length) return;
  files = [...files];
  // 箱モードなら「未解析の箱」に溜めて自宅PCで解析。オフならその場で簡易読み取り
  if (await boxMode()) return AIBox.add(files);
  for (const file of files) receiptItem(file);
}
async function receiptItem(file) {
  const box = document.createElement('div');
  box.className = 'panel qitem';
  box.innerHTML = `<div class="thumb"></div><div><div class="status hint">読み込み中…</div><div class="formslot"></div>
    <details><summary>読み取った文字</summary><pre class="ocrtext"></pre></details></div>`;
  $('#receipt-queue').prepend(box);
  const status = m => $('.status', box).innerHTML = m;
  const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
  const buf = await file.arrayBuffer();
  const hash = await sha256(buf);
  const base = { kind: 'expense', date: today(), accountId: 'a_cash', category: '未分類', source: isPdf ? 'pdf' : 'receipt' };
  const form = txForm(base, {
    submitLabel: '登録',
    onCancel: () => box.remove(),
    onSubmit: async (t, _f, form) => {
      if (sameTx(t).length && !form.dataset.confirmed) {
        form.dataset.confirmed = '1';
        return form.setWarn(`同じ日付・金額の取引が既に${sameTx(t).length}件あります（PayPay等で取り込み済みかもしれません）。二重計上でなければもう一度「登録」を押してください。`);
      }
      t.fileId = await storeFile(file, buf, hash);
      await saveTx(t); refreshPayeeList();
      toast(`登録しました：${t.payee || ''} ${yen(t.amount)}`);
      box.remove();
    },
  });
  $('.formslot', box).appendChild(form);

  const dupFile = await findFileByHash(hash);
  if (dupFile) {
    const used = S.tx.find(t => t.fileId === dupFile.id);
    form.setWarn(`このファイルは登録済みです${used ? `（${stamp(used.date, used.time)} ${esc(used.payee || '')} ${yen(used.amount)}）` : ''}。二重登録に注意してください。`);
  }

  try {
    let text = '', canvas;
    if (isPdf) {
      status('PDFを解析中…');
      const pdf = await pdfOpen(buf.slice(0));
      canvas = await pdfPageCanvas(pdf, 1.2);
      text = await pdfText(pdf);
      if (text.replace(/\s/g, '').length < 15 && $('#receipt-ocr').checked) {
        status('文字データがないPDFのため画像から読み取り中…');
        text = await ocr(await pdfPageCanvas(pdf, 2.5), p => status(`文字を読み取り中… ${p}%`));
      }
    } else {
      canvas = await imageToCanvas(file, 1600);
      $('.thumb', box).appendChild(canvas);
      if ($('#receipt-ocr').checked) {
        status('文字を読み取り中…（初回は1分ほどかかることがあります）');
        text = await ocr(canvas, p => status(`文字を読み取り中… ${p}%`));
      }
    }
    if (isPdf) $('.thumb', box).appendChild(canvas);
    canvas.addEventListener('click', () => {
      const url = URL.createObjectURL(file);
      $('#modal-body').innerHTML = isPdf ? `<iframe src="${url}"></iframe>` : `<img src="${url}">`;
      $('#modal').showModal();
    });
    $('.ocrtext', box).textContent = text || '（読み取りなし）';
    const r = Parsers.parseReceipt(text);
    const cur = { ...base, date: r.date || base.date, amount: r.amount || '', payee: r.payee || '' };
    cur.category = guessCategory(cur.payee);
    if (cur.category === '交通費') cur.transit = { from: '', to: '' };
    form.fill(cur);
    const miss = [!r.date && '日付', !r.amount && '金額', !r.payee && '店名'].filter(Boolean);
    status(`<b>${esc(file.name)}</b>　${miss.length ? `<span class="ng">${miss.join('・')}を読み取れませんでした。入力してください。</span>` : '<span class="ok">読み取り完了。内容を確認して登録してください。</span>'}`);
  } catch (err) {
    console.error(err);
    status(`<b>${esc(file.name)}</b>　<span class="ng">${esc(err.message)}</span>　手入力で登録できます。`);
  }
}
$('#receipt-file').addEventListener('change', e => { receiptAdd(e.target.files); e.target.value = ''; });
$('#fab-camera').addEventListener('change', e => { show('receipt'); receiptAdd(e.target.files); e.target.value = ''; });
// ---------- 連続撮影モード：カメラを開いたまま何枚でも撮れる ----------
const Cam = {
  stream: null, n: 0,
  hint: 'シャッターを押すたびに未解析の箱に入ります。複数のレシートを並べて1枚に撮ってもOK（自動で分けます）。暗めの机の上に、重ならないように並べると分けやすくなります。',
  async open() {
    this.n = 0; this.count();
    $('#cam-fallback').hidden = true; $('#cam-msg').textContent = 'カメラを起動中…';
    $('#cam').showModal();
    try {
      this.stream = await navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 4096 }, height: { ideal: 3072 } } });
      const v = $('#cam-video'); v.srcObject = this.stream; await v.play();
      $('#cam-msg').textContent = this.hint;
    } catch (err) {
      console.warn(err);
      $('#cam-msg').textContent = `カメラを起動できませんでした（${err.name === 'NotAllowedError' ? 'カメラの使用が許可されていません' : err.message}）。下のボタンで撮影してください。`;
      $('#cam-fallback').hidden = false;
    }
  },
  count() { $('#cam-count').textContent = `${this.n}枚`; },
  async shot() {
    const v = $('#cam-video'); if (!v.videoWidth) return;
    const c = document.createElement('canvas'); c.width = v.videoWidth; c.height = v.videoHeight;
    c.getContext('2d').drawImage(v, 0, 0);
    const fl = $('#cam-flash'); fl.classList.add('on'); setTimeout(() => fl.classList.remove('on'), 60);
    navigator.vibrate?.(30);
    this.n++; this.count();
    const blob = await new Promise(r => c.toBlob(r, 'image/jpeg', 0.92));
    await receiptAdd([new File([blob], `camera-${new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().replace(/\D/g, '').slice(0, 14)}-${this.n}.jpg`, { type: 'image/jpeg' })]); // 撮るたびに保存（途中で閉じても失われない）
  },
  stop() { this.stream?.getTracks().forEach(t => t.stop()); this.stream = null; $('#cam-video').srcObject = null; },
  close() { if ($('#cam').open) $('#cam').close(); },
};
$('#cam-shot').addEventListener('click', () => Cam.shot());
$('#cam-done').addEventListener('click', () => Cam.close());
$('#cam').addEventListener('close', () => { Cam.stop(); if (Cam.n) show('receipt'); });
$('#cam-file').addEventListener('change', async e => { const files = [...e.target.files]; e.target.value = ''; if (!files.length) return; Cam.n += files.length; Cam.count(); await receiptAdd(files); });
// 📷ボタン：カメラが使えるブラウザでは連続撮影モード、使えなければ標準のカメラ
for (const id of ['#fab-camera', '#receipt-camera']) {
  $(id).closest('label').addEventListener('click', e => {
    if (!navigator.mediaDevices?.getUserMedia) return;
    e.preventDefault(); Cam.open();
  });
}
$('#fab-add').addEventListener('click', () => show('entry'));
$('#receipt-camera').addEventListener('change', e => { receiptAdd(e.target.files); e.target.value = ''; });
const dz = $('#receipt-drop');
dz.addEventListener('dragover', e => { e.preventDefault(); dz.classList.add('over'); });
dz.addEventListener('dragleave', () => dz.classList.remove('over'));
dz.addEventListener('drop', e => { e.preventDefault(); dz.classList.remove('over'); receiptAdd(e.dataTransfer.files); });


// ---------- AI解析：レシートを溜めて自宅PCでまとめて解析 ----------
// 未解析の箱はGoogleドライブ経由で全端末に同期される。スマホで溜めて、自宅PCで解析 → 結果がスマホにも届く
const PAY_ACCOUNT = {
  cash: () => 'a_cash', credit_card: () => firstOfType('card', 'a_cash'), paypay: () => (acct('a_paypay') ? 'a_paypay' : firstOfType('emoney')),
  suica: () => (acct('a_suica') ? 'a_suica' : firstOfType('emoney')), other_emoney: () => firstOfType('emoney', 'a_cash'), unknown: () => 'a_cash',
};
const PAY_LABEL = { cash: '現金', credit_card: 'クレジットカード', paypay: 'PayPay', suica: 'Suica', other_emoney: '電子マネー', unknown: '不明' };
async function boxMode() { return (await DB.getMeta('aiCfg', { boxMode: true }))?.boxMode !== false; }
const AIBox = {
  cards: new Map(), running: false, analyzing: new Set(), urls: new Map(),
  // ローカルにある画像のURL（他の端末で撮ったものはドライブから取得するまで無い）
  async url(p) {
    if (this.urls.has(p.fileId)) return this.urls.get(p.fileId);
    const f = await DB.get('files', p.fileId);
    if (!f) return '';
    const u = URL.createObjectURL(f.blob); this.urls.set(p.fileId, u); return u;
  },
  async blobOf(p) {
    let f = await DB.get('files', p.fileId);
    if (!f && await Sync.enabled()) f = await Sync.fetchAttachment(p.fileId);
    if (!f) throw new Error('レシート画像がまだこの端末に届いていません。同期してからもう一度お試しください');
    return f.blob;
  },
  // 旧形式（画像を箱の中に直接保存）からの移行
  async migrate() {
    for (const p of await DB.all('pending')) {
      if (!p.blob) continue;
      const fileId = uid();
      await DB.put('files', { id: fileId, name: p.name, type: p.type, blob: p.blob, hash: p.hash, addedAt: p.addedAt || Date.now() });
      delete p.blob; p.fileId = fileId; p.updatedAt = Date.now();
      if (p.status === 'analyzing') p.status = 'waiting';
      await DB.put('pending', p);
    }
  },
  async add(files) {
    const pend = await DB.all('pending');
    for (const file of files) {
      const isPdf = file.type === 'application/pdf' || /\.pdf$/i.test(file.name);
      const buf = await file.arrayBuffer();
      const hash = await sha256(buf);
      const found = await findFileByHash(hash);
      const inTx = found && S.tx.find(t => t.fileId === found.id || t.photoId === found.id);
      const inBox = pend.some(p => p.hash === hash);
      const fileId = await storeFile(file, buf, hash);
      const f = await DB.get('files', fileId);
      const now = Date.now();
      const rec = {
        id: uid(), fileId, name: f.name, type: isPdf ? 'application/pdf' : (f.type || 'image/jpeg'), hash,
        addedAt: now, updatedAt: now, status: 'waiting',
        dup: inTx ? `このレシートは登録済みです（${stamp(inTx.date, inTx.time)} ${inTx.payee || ''} ${yen(inTx.amount)}）` : inBox ? '箱に同じ写真があります' : '',
      };
      await DB.put('pending', rec); pend.push(rec);
    }
    toast(`${files.length}枚を箱に入れました`);
    this.render();
  },
  async splitInto(p, parts) {
    const kids = [], now = Date.now(), base = (p.name || 'receipt').replace(/\.[^.]+$/, '');
    for (let i = 0; i < parts.length; i++) {
      const hash = await sha256(await parts[i].arrayBuffer());
      const fileId = uid();
      await DB.put('files', { id: fileId, name: `${base}-${i + 1}.jpg`, type: 'image/jpeg', blob: parts[i], hash, addedAt: now });
      const k = {
        id: uid(), fileId, photoId: p.fileId, part: `${i + 1}/${parts.length}`, name: `${base}-${i + 1}.jpg`, type: 'image/jpeg', hash,
        addedAt: p.addedAt + (i + 1) / 1000, updatedAt: now, status: 'waiting', dup: p.dup || '',
      };
      await DB.put('pending', k); kids.push(k);
    }
    await addTombstone('pend', p.id);
    await DB.del('pending', p.id);
    return kids;
  },
  // ファイルがどの取引・箱にも使われていなければ削除
  async dropFileIfUnused(fileId, exceptPendId) {
    if (!fileId) return;
    const used = S.tx.some(t => t.fileId === fileId || t.photoId === fileId) ||
      (await DB.all('pending')).some(q => q.id !== exceptPendId && (q.fileId === fileId || q.photoId === fileId));
    if (!used) await DB.del('files', fileId);
  },
  async discard(p) {
    await addTombstone('pend', p.id);
    await DB.del('pending', p.id);
    await this.dropFileIfUnused(p.fileId, p.id);
    await this.dropFileIfUnused(p.photoId, p.id);
    this.render();
  },
  async render() {
    const box = $('#ai-box'); if (!box) return;
    const all = (await DB.all('pending')).sort((a, b) => a.addedAt - b.addedAt);
    if (!await boxMode() && !all.length) { box.innerHTML = ''; return; }
    const waiting = all.filter(p => p.status !== 'done');
    const n = waiting.filter(p => !this.analyzing.has(p.id)).length;
    const can = AI.configured();
    const synced = await Sync.enabled();
    const thumbs = await Promise.all(waiting.map(p => p.type === 'application/pdf' ? '' : this.url(p)));
    box.innerHTML = `<div class="panel">
      <h2>未解析の箱 <span class="badge">${waiting.length}枚</span></h2>
      <p class="hint">${can
        ? `「AI解析スタート」を押すと、このPCのAI（${esc(AI.cfg().model)}）がまとめて読み取ります。レシート画像は外部のAIサービスには送られません。`
        : 'ここに溜めたレシートはGoogleドライブ経由で自宅PCに届きます。自宅PCでこの会計簿を開き「AI解析スタート」を押してください。結果はこの端末にも同期されます。'}</p>
      ${!synced ? '<p class="ng">⚠ Googleドライブ同期が未設定のため、この箱は他の端末に届きません（設定画面で接続してください）。</p>' : ''}
      <div class="pgrid">${waiting.map((p, i) => `<div class="pitem" data-id="${p.id}">
        ${p.type === 'application/pdf' ? '<div class="pdfthumb">PDF</div>' : thumbs[i] ? `<img src="${thumbs[i]}" alt="">` : '<div class="pdfthumb" title="他の端末で撮影（ドライブに保存済み）">☁</div>'}
        <span class="pst ${this.analyzing.has(p.id) ? 'analyzing' : p.status}">${this.analyzing.has(p.id) ? '解析中…' : p.status === 'error' ? 'エラー' : '待機中'}</span>
        ${!this.analyzing.has(p.id) ? '<button class="small secondary pdel" title="箱から削除">×</button>' : ''}
        ${p.error ? `<div class="perr">${esc(p.error)}</div>` : ''}${p.dup ? `<div class="perr">${esc(p.dup)}</div>` : ''}
      </div>`).join('') || '<p class="muted">箱は空です。📷で撮影するか、ファイルを選んでください。</p>'}</div>
      ${can ? `<div class="toolbar"><button id="ai-start" ${n && !this.running ? '' : 'disabled'}>${this.running ? 'AI解析中…' : `AI解析スタート（${n}枚）`}</button></div>` : ''}
    </div>`;
    const done = all.filter(p => p.status === 'done');
    for (const p of done) if (!this.cards.has(p.id)) this.card(p);
    for (const [id, el] of this.cards) if (!done.some(p => p.id === id)) { el.remove(); this.cards.delete(id); }
  },
  async start() {
    if (this.running || !AI.configured()) return;
    this.running = true;
    const queue = (await DB.all('pending')).filter(p => p.status !== 'done').sort((a, b) => a.addedAt - b.addedAt);
    queue.forEach(p => this.analyzing.add(p.id));
    this.render();
    const cats = [...new Set([...S.cats.expense, '未分類'])];
    let ok = 0, ng = 0, fatal = '';
    toast('AIモデルを準備中…（初回は20秒ほどかかります）');
    try { await AI.warm(); } catch (err) { console.error(err); if (/接続できません|入っていません/.test(err.message)) fatal = err.message; }
    for (let qi = 0; qi < queue.length; qi++) {
      const q = queue[qi];
      const p = await DB.get('pending', q.id);
      if (!p || p.status === 'done' || fatal) { this.analyzing.delete(q.id); continue; } // 他の端末で削除・解析済み／接続できない
      try {
        const blob = await this.blobOf(p);
        // 1枚の写真に複数のレシートが写っていれば切り分ける（切り抜き済み・PDF・判定済みは除く）
        if (!p.photoId && p.type !== 'application/pdf' && p.split !== false) {
          const parts = await AI.split(blob);
          if (parts.length >= 2 && await DB.get('pending', p.id)) {
            const kids = await this.splitInto(p, parts);
            kids.forEach(k => this.analyzing.add(k.id));
            queue.splice(qi + 1, 0, ...kids);
            this.analyzing.delete(p.id);
            toast(`1枚の写真から${parts.length}枚のレシートを見つけました`);
            this.render();
            continue;
          }
          p.split = false; // 1枚と判定済み（やり直すときは判定を省く）
        }
        p.result = await AI.analyze(blob, p.type, cats);
        p.status = 'done'; p.error = ''; ok++;
      } catch (err) {
        console.error(err);
        p.status = 'error'; p.error = err.message; ng++;
        if (/接続できません|入っていません/.test(err.message)) fatal = err.message;
      }
      if (await DB.get('pending', p.id)) { p.updatedAt = Date.now(); await DB.put('pending', p); }
      this.analyzing.delete(p.id);
      this.render();
    }
    this.running = false;
    this.render();
    toast(fatal ? fatal : `AI解析が終わりました（成功 ${ok}枚${ng ? `・失敗 ${ng}枚` : ''}）。内容を確認して登録してください`);
  },
  dateWarn(r) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(r.date || '')) return '日付を読み取れませんでした';
    const days = (Date.parse(today()) - Date.parse(r.date)) / 864e5;
    if (days < 0) return '日付が未来になっています。年を確認してください';
    if (days > 365) return '1年以上前の日付です。年を確認してください';
    return '';
  },
  toTx(p) {
    const r = p.result || {};
    const payee = (r.store_name || '').trim();
    // 過去に同じ店で選んだカテゴリがあればそれを優先
    const learned = payee && S.tx.filter(t => t.kind === 'expense' && t.payee === payee && t.category && t.category !== '未分類').sort((a, b) => b.createdAt - a.createdAt)[0]?.category;
    const category = learned || (S.cats.expense.includes(r.category) ? r.category : '未分類');
    const items = (r.items || []).filter(i => i.name);
    const tx = {
      kind: 'expense', date: /^\d{4}-\d{2}-\d{2}$/.test(r.date || '') ? r.date : today(), time: normTime(r.time), amount: r.total || '',
      accountId: (PAY_ACCOUNT[r.payment_method] || PAY_ACCOUNT.unknown)(), category, payee,
      memo: items.map(i => `${i.name} ${i.price}`).join(' / ').slice(0, 200),
      source: p.type === 'application/pdf' ? 'pdf' : 'receipt', items, aiModel: r.model,
    };
    if (category === '交通費') tx.transit = { from: '', to: '' };
    return tx;
  },
  card(p) {
    const r = p.result || {};
    const el = document.createElement('div');
    el.className = 'panel qitem';
    const warn = [!r.is_receipt && 'レシートではない可能性があります', !r.total && '合計金額を読み取れませんでした', this.dateWarn(r), r.note, p.dup].filter(Boolean);
    el.innerHTML = `<div class="thumb"><button type="button" class="small secondary pview">🧾 レシートを表示</button></div>
      <div><div class="status hint"><b>AI解析結果</b>${p.part ? `（1枚の写真に写った${esc(p.part.split('/')[1])}枚のうち${esc(p.part.split('/')[0])}枚目）` : ''}　支払方法：${PAY_LABEL[r.payment_method] || '不明'}
        ${warn.length ? `<br><span class="ng">⚠ ${warn.map(esc).join(' / ')}</span>` : '<br><span class="ok">内容を確認して登録してください</span>'}</div>
        <div class="formslot"></div>
        ${(r.items || []).length ? `<details><summary>品目（${r.items.length}件）</summary><table>${r.items.map(i => `<tr><td>${esc(i.name)}</td><td class="num">${yen(i.price)}</td></tr>`).join('')}</table></details>` : ''}
      </div>`;
    $('.pview', el).addEventListener('click', () => showFile(p.fileId));
    if (p.photoId) {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'small secondary'; b.textContent = '📷 元の写真';
      b.addEventListener('click', () => showFile(p.photoId));
      $('.thumb', el).appendChild(b);
    }
    if (p.type !== 'application/pdf') this.url(p).then(u => {
      if (!u) return;
      const img = document.createElement('img'); img.src = u; img.alt = '';
      img.addEventListener('click', () => showFile(p.fileId));
      $('.pview', el).replaceWith(img);
    });
    const form = txForm(this.toTx(p), {
      submitLabel: '登録',
      onCancel: async () => { if (confirm('この解析結果を破棄しますか？（レシート画像も消えます）')) await this.discard(p); },
      onSubmit: async (t, _f, form) => {
        if (!await DB.get('pending', p.id)) { toast('このレシートは他の端末で登録または破棄されています'); return this.render(); }
        if (sameTx(t).length && !form.dataset.confirmed) {
          form.dataset.confirmed = '1';
          return form.setWarn(`同じ日付・金額の取引が既に${sameTx(t).length}件あります（PayPay等で取り込み済みかもしれません）。二重計上でなければもう一度「登録」を押してください。`);
        }
        t.items = this.toTx(p).items;
        t.fileId = p.fileId;
        if (p.photoId) t.photoId = p.photoId;
        t.extId = 'pend:' + p.id; // 2台で同時に登録しても1件にまとまる
        await saveTx(t); refreshPayeeList();
        await addTombstone('pend', p.id);
        await DB.del('pending', p.id);
        toast(`登録しました：${t.payee || ''} ${yen(t.amount)}`);
        this.render();
      },
    });
    $('.formslot', el).appendChild(form);
    $('#ai-results').appendChild(el);
    this.cards.set(p.id, el);
  },
};
document.addEventListener('click', async e => {
  if (e.target.id === 'ai-start') AIBox.start();
  if (e.target.classList.contains('pdel')) {
    const p = await DB.get('pending', e.target.closest('.pitem').dataset.id);
    if (p && confirm('このレシートを箱から削除しますか？')) AIBox.discard(p);
  }
});

// ---------- 取り込みプレビュー共通 ----------
function importTable(container, rows, cols, onImport) {
  // rows: [{tx, dup, warn, cells:{...}}]
  const fresh = rows.filter(r => !r.dup).length;
  container.innerHTML = `<div class="panel">
    <div class="toolbar"><b>${rows.length}件中 新規 ${fresh}件</b>（登録済み ${rows.length - fresh}件は灰色・自動で除外）
      <button class="doimport">チェックした取引を登録</button></div>
    <div class="tablewrap"><table><tr><th><input type="checkbox" class="all" checked></th>${cols.map(c => `<th class="${c.num ? 'num' : ''}">${c.label}</th>`).join('')}<th>区分</th><th>口座</th><th>カテゴリ</th></tr>
    ${rows.map((r, i) => `<tr class="${r.dup ? 'dup' : ''} ${r.warn ? 'warn' : ''}" data-i="${i}">
      <td><input type="checkbox" class="pick" ${r.dup ? 'disabled' : 'checked'}></td>
      ${cols.map(c => `<td class="${c.num ? 'num' : ''}">${c.render(r)}</td>`).join('')}
      <td><select class="kind">${Object.entries(KIND).map(([k, v]) => `<option value="${k}" ${k === r.tx.kind ? 'selected' : ''}>${v}</option>`).join('')}</select></td>
      <td class="acc"></td><td class="cat"></td></tr>`).join('')}
    </table></div></div>`;
  const syncRow = tr => {
    const r = rows[tr.dataset.i]; const k = r.tx.kind;
    $('.acc', tr).innerHTML = k === 'transfer'
      ? `<select class="from">${acctOptions(r.tx.accountId)}</select> → <select class="to">${acctOptions(r.tx.toAccountId)}</select>`
      : `<select class="from">${acctOptions(r.tx.accountId)}</select>`;
    $('.cat', tr).innerHTML = k === 'transfer' ? '' : `<select class="c">${catOptions(k, r.tx.category)}</select>`;
  };
  $$('tr[data-i]', container).forEach(syncRow);
  container.addEventListener('change', e => {
    const tr = e.target.closest('tr[data-i]');
    if (e.target.classList.contains('all')) return $$('.pick:not(:disabled)', container).forEach(c => c.checked = e.target.checked);
    if (!tr) return;
    const r = rows[tr.dataset.i];
    if (e.target.classList.contains('kind')) {
      r.tx.kind = e.target.value;
      if (r.tx.kind === 'transfer') r.tx.toAccountId = r.tx.toAccountId || S.accounts[0].id;
      else r.tx.category = r.tx.kind === 'income' ? '未分類' : guessCategory(r.tx.payee);
      syncRow(tr);
    }
    if (e.target.classList.contains('from')) r.tx.accountId = e.target.value;
    if (e.target.classList.contains('to')) r.tx.toAccountId = e.target.value;
    if (e.target.classList.contains('c')) r.tx.category = e.target.value;
  });
  $('.doimport', container).addEventListener('click', async () => {
    const pick = $$('tr[data-i]', container).filter(tr => $('.pick', tr).checked).map(tr => rows[tr.dataset.i].tx);
    if (!pick.length) return toast('登録する取引がありません');
    for (const t of pick) {
      if (t.kind === 'transfer') { delete t.category; if (t.accountId === t.toAccountId) return toast(`${t.date} の振替で移動元と入金先が同じです`); }
      else delete t.toAccountId;
      if (!(t.kind === 'expense' && t.category === '交通費')) { delete t.transit; delete t.reimburse; }
    }
    await saveManyTx(pick); refreshPayeeList();
    toast(`${pick.length}件を登録しました`);
    onImport?.(pick);
  });
}
const extIds = () => new Set(S.tx.map(t => t.extId).filter(Boolean));

// ---------- PayPay ----------
let lastPayPay = null;
function paypayBuild(parsed) {
  const ids = extIds();
  const from = $('#paypay-chargefrom').value;
  const PP = acct('a_paypay') ? 'a_paypay' : firstOfType('emoney');
  const PT = acct('a_ppoint') ? 'a_ppoint' : PP;
  const CARD = firstOfType('card', PP);
  const seen = new Map();
  return parsed.map(p => {
    let ext = p.no ? 'paypay:' + p.no : `paypay:${p.date}:${p.time}:${p.out}:${p.inn}:${p.partner}`;
    const n = seen.get(ext) || 0; seen.set(ext, n + 1); if (n) ext += '#' + n;
    const c = p.content, m = p.method;
    const viaAcct = /クレジット|カード/.test(m) && !/PayPayカード.*残高/.test(m) ? CARD : /ポイント/.test(m) && !/残高/.test(m) ? PT : PP;
    const tx = { date: p.date, time: normTime(p.time), source: 'paypay', extId: ext, payee: p.partner || c, memo: [c, m].filter(Boolean).join(' / ') };
    if (p.inn) {
      tx.amount = p.inn;
      if (/チャージ/.test(c)) Object.assign(tx, { kind: 'transfer', accountId: from, toAccountId: PP, payee: 'PayPayチャージ' });
      else if (/ポイント/.test(c) || /ポイント/.test(m)) Object.assign(tx, { kind: 'income', accountId: PT, category: 'ポイント' });
      else if (/返金|キャンセル|取消/.test(c)) Object.assign(tx, { kind: 'income', accountId: viaAcct, category: S.cats.income.includes('返金') ? '返金' : '未分類' });
      else Object.assign(tx, { kind: 'income', accountId: PP, category: S.cats.income.includes('受取') ? '受取' : '未分類' });
    } else {
      tx.amount = p.out;
      if (/出金|引き出し|払出/.test(c)) Object.assign(tx, { kind: 'transfer', accountId: PP, toAccountId: firstOfType('bank', from), payee: 'PayPay出金' });
      else if (/送/.test(c)) Object.assign(tx, { kind: 'expense', accountId: viaAcct, category: S.cats.expense.includes('送金') ? '送金' : '未分類' });
      else Object.assign(tx, { kind: 'expense', accountId: viaAcct, category: guessCategory(p.partner) });
    }
    return { tx, dup: ids.has(ext), p };
  });
}
function paypayRender() {
  if (!lastPayPay) return;
  const rows = paypayBuild(lastPayPay);
  importTable($('#paypay-preview'), rows, [
    { label: '日時', render: r => `${r.p.date}<br><span class="muted">${normTime(r.p.time)}</span>` },
    { label: '取引内容', render: r => esc(r.p.content) },
    { label: '取引先', render: r => esc(r.p.partner) },
    { label: '取引方法', render: r => esc(r.p.method) },
    { label: '金額', num: true, render: r => r.p.inn ? `<span class="inc">+${yen(r.p.inn)}</span>` : `<span class="exp">-${yen(r.p.out)}</span>` },
  ], () => { lastPayPay = null; $('#paypay-preview').innerHTML = '<div class="alert okbox">取り込みが完了しました。「口座・照合」でPayPayアプリの残高と一致するか確認しましょう。</div>'; });
}
$('#paypay-file').addEventListener('change', async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try {
    lastPayPay = Parsers.parsePayPay(Parsers.decode(await file.arrayBuffer()));
    if (!lastPayPay.length) throw new Error('取引が見つかりませんでした');
    paypayRender();
  } catch (err) { $('#paypay-preview').innerHTML = `<div class="alert warn">${esc(err.message)}</div>`; }
});
$('#paypay-chargefrom').addEventListener('change', paypayRender);
renderers.paypay = () => {
  const v = $('#paypay-chargefrom').value || 'a_bank';
  $('#paypay-chargefrom').innerHTML = acctOptions(v);
};

// ---------- Suica ----------
function suicaRun(text) {
  const year = +$('#suica-year').value || new Date().getFullYear();
  const { rows, gaps } = Parsers.parseSuica(text, year);
  const box = $('#suica-preview');
  if (!rows.length) { box.innerHTML = '<div class="alert warn">履歴を読み取れませんでした。「月日・種別・利用場所・残高・差額」の表をそのまま貼り付けてください。</div>'; return; }
  const SU = acct('a_suica') ? 'a_suica' : firstOfType('emoney');
  const from = $('#suica-chargefrom').value;
  const ids = extIds();
  const TYPE = { train: '鉄道', bus: 'バス', charge: 'チャージ', shop: '物販', carry: '繰越', other: 'その他' };
  const items = rows.map(r => {
    const ext = `suica:${r.date}:${r.balance}:${r.amount}`;
    const tx = { date: r.date, source: 'suica', extId: ext, amount: Math.abs(r.amount), suicaBalance: r.balance };
    if (r.amount > 0) Object.assign(tx, r.type === 'charge'
      ? { kind: 'transfer', accountId: from, toAccountId: SU, payee: 'Suicaチャージ', memo: r.desc }
      : { kind: 'income', accountId: SU, category: '返金', payee: r.desc });
    else if (r.type === 'train' || r.type === 'bus') Object.assign(tx, {
      kind: 'expense', accountId: SU, category: '交通費',
      payee: r.type === 'bus' ? 'バス' : '鉄道', transit: { from: r.from, to: r.to }, memo: r.type === 'bus' ? r.desc : '',
    });
    else Object.assign(tx, { kind: 'expense', accountId: SU, category: '未分類', payee: r.type === 'shop' ? 'Suica物販' : r.desc });
    return { tx, dup: ids.has(ext), warn: r.gap, r, type: TYPE[r.type] };
  });
  const last = rows.at(-1);
  const head = gaps
    ? `<div class="alert warn">残高が連続しない箇所が <b>${gaps}か所</b> あります（オレンジの行の直前）。履歴の抜けがないか確認し、抜けている期間の履歴も追加で貼り付けてください。</div>`
    : '<div class="alert okbox">残高はすべて連続しています（履歴の抜けなし）。</div>';
  box.innerHTML = head + '<div class="tbl"></div>';
  importTable($('.tbl', box), items, [
    { label: '日付', render: x => x.r.date },
    { label: '種別', render: x => x.type },
    { label: '内容', render: x => x.r.type === 'train' ? `${esc(x.r.from)} → ${esc(x.r.to)}` : esc(x.r.desc) },
    { label: '差額', num: true, render: x => `<span class="${x.r.amount > 0 ? 'inc' : 'exp'}">${x.r.amount > 0 ? '+' : ''}${x.r.amount.toLocaleString()}</span>${x.r.inferred ? '<span class="badge">推定</span>' : ''}` },
    { label: '残高', num: true, render: x => yen(x.r.balance) },
  ], () => {
    const book = balanceOf(SU);
    const ok = book === last.balance;
    box.innerHTML = `<div class="alert ${ok ? 'okbox' : 'warn'}">取り込み完了。履歴の最新残高 <b>${yen(last.balance)}</b>（${last.date}）／帳簿上のSuica残高 <b>${yen(book)}</b>
      ${ok ? '— 一致しています。' : `— 差額 ${yen(last.balance - book)}。開始残高の設定や、取り込み前の履歴・未登録の取引がないか確認してください。<button class="link" data-goto="accounts">残高照合へ</button>`}</div>`;
    $('#suica-text').value = '';
  });
}
$('#suica-parse').addEventListener('click', () => suicaRun($('#suica-text').value));
$('#suica-file').addEventListener('change', async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  const text = Parsers.decode(await file.arrayBuffer());
  $('#suica-text').value = text; suicaRun(text);
});
renderers.suica = () => {
  if (!$('#suica-year').value) $('#suica-year').value = new Date().getFullYear();
  $('#suica-chargefrom').innerHTML = acctOptions($('#suica-chargefrom').value || firstOfType('card', 'a_cash'));
};

// ---------- 交通費 ----------
function transitRows() {
  const m = $('#transit-month').value || thisMonth();
  return S.tx.filter(t => t.kind === 'expense' && t.category === '交通費' && t.date.startsWith(m) && (!$('#transit-only-reimb').checked || t.reimburse))
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
}
renderers.transit = () => {
  if (!$('#transit-month').value) $('#transit-month').value = thisMonth();
  const rows = transitRows();
  const total = rows.reduce((s, t) => s + t.amount, 0);
  const reimb = rows.filter(t => t.reimburse).reduce((s, t) => s + t.amount, 0);
  $('#transit-summary').innerHTML = [['交通費合計', yen(total)], ['うち精算対象', yen(reimb)], ['件数', rows.length + ' 件']]
    .map(([l, v]) => `<div class="card"><div class="label">${l}</div><div class="value">${v}</div></div>`).join('');
  $('#transit-table').innerHTML = `<tr><th>精算</th><th>日付</th><th>区間</th><th>内容</th><th>支払元</th><th class="num">金額</th><th>メモ（用務先など）</th></tr>` +
    rows.map(t => `<tr data-id="${t.id}"><td><input type="checkbox" class="rb" ${t.reimburse ? 'checked' : ''}></td><td>${t.date}</td>
      <td>${esc(t.transit?.from || '')}${t.transit?.from || t.transit?.to ? ' → ' : ''}${esc(t.transit?.to || '')}</td>
      <td>${esc(t.payee || '')}</td><td>${esc(acctName(t.accountId))}</td><td class="num">${yen(t.amount)}</td>
      <td><input class="mm" value="${esc(t.memo || '')}" style="width:100%"></td></tr>`).join('') +
    (rows.length ? '' : '<tr><td colspan="7" class="muted">この月の交通費はありません（カテゴリ「交通費」の支出が表示されます）。</td></tr>');
};
['#transit-month', '#transit-only-reimb'].forEach(s => $(s).addEventListener('change', renderers.transit));
$('#transit-table').addEventListener('change', async e => {
  const tr = e.target.closest('tr[data-id]'); if (!tr) return;
  const t = S.tx.find(x => x.id === tr.dataset.id);
  if (e.target.classList.contains('rb')) t.reimburse = e.target.checked;
  if (e.target.classList.contains('mm')) t.memo = e.target.value.trim();
  await saveTx(t); renderers.transit();
});
function download(name, content, type) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(content instanceof Blob ? content : new Blob([content], { type }));
  a.download = name; a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
const csvCell = v => /[",\n]/.test(String(v ?? '')) ? `"${String(v).replace(/"/g, '""')}"` : String(v ?? '');
$('#transit-export').addEventListener('click', () => {
  const rows = transitRows();
  if (!rows.length) return toast('書き出す交通費がありません');
  const lines = [['日付', '出発', '到着', '内容', '金額', '支払元', '精算対象', 'メモ']]
    .concat(rows.map(t => [t.date, t.transit?.from, t.transit?.to, t.payee, t.amount, acctName(t.accountId), t.reimburse ? '○' : '', t.memo]))
    .concat([['合計', '', '', '', rows.reduce((s, t) => s + t.amount, 0)]]);
  download(`交通費_${$('#transit-month').value}.csv`, '﻿' + lines.map(r => r.map(csvCell).join(',')).join('\r\n'), 'text/csv');
});

// ---------- 口座・照合 ----------
renderers.accounts = () => {
  $('#recon-table').innerHTML = `<tr><th>口座</th><th class="num">帳簿残高</th><th>実際の残高</th><th class="num">差額</th><th>前回照合</th><th></th></tr>` +
    S.accounts.map(a => {
      const r = (S.recons[a.id] || []).at(-1);
      return `<tr data-id="${a.id}"><td>${esc(a.name)}</td><td class="num">${yen(balanceOf(a.id))}</td>
        <td><input class="actual amt" inputmode="numeric" placeholder="実残高"></td><td class="num diff">—</td>
        <td>${r ? `${r.date}　${r.actual === r.book ? '<span class="ok">一致</span>' : `<span class="ng">${yen(r.actual - r.book)}</span>`}` : '<span class="muted">未照合</span>'}</td>
        <td style="white-space:nowrap"><button class="small rec" disabled>照合を記録</button> <button class="small secondary adj" disabled>差額を調整</button></td></tr>`;
    }).join('');
  $('#acct-table').innerHTML = `<tr><th>口座名</th><th>種類</th><th class="num">開始残高</th><th class="num">現在残高</th><th>取引数</th><th></th></tr>` +
    S.accounts.map(a => {
      const n = S.tx.filter(t => t.accountId === a.id || t.toAccountId === a.id).length;
      return `<tr data-id="${a.id}"><td><input class="nm" value="${esc(a.name)}"></td><td>${TYPE_LABEL[a.type] || a.type}</td>
        <td class="num"><input class="ini amt" value="${a.initial}" inputmode="numeric"></td><td class="num">${yen(balanceOf(a.id))}</td><td>${n}</td>
        <td>${n ? '' : '<button class="small secondary delacct">削除</button>'}</td></tr>`;
    }).join('');
};
$('#recon-table').addEventListener('input', e => {
  const tr = e.target.closest('tr[data-id]'); if (!tr || !e.target.classList.contains('actual')) return;
  const v = Parsers.parseYen(e.target.value);
  const book = balanceOf(tr.dataset.id);
  const d = v == null ? null : v - book;
  $('.diff', tr).innerHTML = d == null ? '—' : d === 0 ? '<span class="ok">0円 ✓</span>' : `<span class="ng">${d > 0 ? '+' : ''}${yen(d)}</span>`;
  $('.rec', tr).disabled = v == null; $('.adj', tr).disabled = !d;
});
$('#recon-table').addEventListener('click', async e => {
  const tr = e.target.closest('tr[data-id]'); if (!tr || !e.target.matches('button')) return;
  const id = tr.dataset.id, a = acct(id);
  const actual = Parsers.parseYen($('.actual', tr).value); if (actual == null) return;
  const book = balanceOf(id), diff = actual - book;
  if (e.target.classList.contains('adj')) {
    if (!confirm(`「${a.name}」に ${yen(diff)} の残高調整取引を記録します。\n原因が分かる場合は、調整ではなく漏れている取引を登録するのがおすすめです。続けますか？`)) return;
    await saveTx({ kind: diff > 0 ? 'income' : 'expense', date: today(), amount: Math.abs(diff), accountId: id, category: ADJUST_CAT, payee: '残高調整', memo: `帳簿 ${yen(book)} → 実残高 ${yen(actual)}`, source: 'adjust' });
  }
  (S.recons[id] ||= []).push({ date: today(), actual, book: e.target.classList.contains('adj') ? actual : book, at: Date.now() });
  await DB.setMeta('recons', S.recons);
  toast(diff === 0 || e.target.classList.contains('adj') ? `「${a.name}」照合OK` : `「${a.name}」差額 ${yen(diff)} を記録しました`);
  renderers.accounts();
});
$('#acct-table').addEventListener('change', async e => {
  const tr = e.target.closest('tr[data-id]'); if (!tr) return;
  const a = acct(tr.dataset.id);
  if (e.target.classList.contains('nm')) a.name = e.target.value.trim() || a.name;
  if (e.target.classList.contains('ini')) { const v = Parsers.parseYen(e.target.value); if (v != null) a.initial = v; }
  a.updatedAt = Date.now();
  await DB.setMeta('accounts', S.accounts); renderers.accounts();
});
$('#acct-table').addEventListener('click', async e => {
  if (!e.target.classList.contains('delacct')) return;
  const tr = e.target.closest('tr[data-id]');
  if (!confirm(`口座「${acctName(tr.dataset.id)}」を削除しますか？`)) return;
  S.accounts = S.accounts.filter(a => a.id !== tr.dataset.id);
  await addTombstone('acct', tr.dataset.id);
  await DB.setMeta('accounts', S.accounts); renderers.accounts();
});
$('#acct-add').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target;
  S.accounts.push({ id: 'a_' + uid().slice(0, 8), name: f.name.value.trim(), type: f.type.value, initial: Parsers.parseYen(f.initial.value) || 0, updatedAt: Date.now() });
  await DB.setMeta('accounts', S.accounts); f.reset(); renderers.accounts(); toast('口座を追加しました');
});

// ---------- 設定 ----------
renderers.receipt = async () => {
  const bm = await boxMode();
  $('#receipt-ocr-row').hidden = bm;
  $('#receipt-mode').innerHTML = bm
    ? '<span class="ok">AI読み取りモード</span>：撮影・選択したレシートは下の「未解析の箱」に溜まり、自宅PCのAIでまとめて読み取ります。複数のレシートを並べて1枚に撮っても、自動で1枚ずつに分けます。'
    : '端末内の簡易読み取り（OCR）を使います。設定画面で「レシートを未解析の箱に溜める」をオンにすると、自宅PCのAIで読み取れます。';
  AIBox.render();
};
renderers.ai = async () => {
  const c = AI.cfg();
  $('#ai-boxmode').checked = await boxMode();
  $('#ai-enabled').checked = AI.configured();
  $('#ai-url').value = c.url;
  $('#ai-model').value = c.model;
  $('#ai-status').innerHTML = AI.configured() ? '<span class="ok">この端末でAI解析します</span>' : 'この端末では解析しません（レシートを溜めるだけ）';
};
const aiForm = () => ({ url: $('#ai-url').value.trim() || AI.DEFAULTS.url, model: $('#ai-model').value.trim() || AI.DEFAULTS.model, enabled: $('#ai-enabled').checked });
$('#ai-boxmode').addEventListener('change', async e => {
  await DB.setMeta('aiCfg', { boxMode: e.target.checked });
  toast(e.target.checked ? 'レシートを未解析の箱に溜めます（全端末共通）' : 'レシートはその場で簡易読み取りします（全端末共通）');
});
$('#ai-save').addEventListener('click', () => { AI.setCfg(aiForm()); renderers.ai(); toast('自宅PCのAI設定を保存しました'); });
$('#ai-test').addEventListener('click', async () => {
  AI.setCfg(aiForm());
  $('#ai-status').textContent = '接続を確認中…';
  try { $('#ai-status').innerHTML = `<span class="ok">${esc(await AI.test())}</span>`; }
  catch (err) { $('#ai-status').innerHTML = `<span class="ng">${esc(err.message)}</span>`; }
});
// ---------- 取り込んだ明細をまとめて削除 ----------
const PURGE_GROUPS = [
  { key: 'receipt', label: 'レシート・PDF', match: t => t.source === 'receipt' || t.source === 'pdf' },
  { key: 'paypay', label: 'PayPay', match: t => t.source === 'paypay' },
  { key: 'suica', label: 'Suica（交通費）', match: t => t.source === 'suica' },
  { key: 'manual', label: '手入力', match: t => !t.source || t.source === 'manual' },
  { key: 'adjust', label: '残高調整（照合）', match: t => t.source === 'adjust' },
];
async function purgeData(txIds, pendIds) {
  const now = Date.now();
  const tomb = await DB.getMeta('tombstones', { tx: {}, acct: {} });
  tomb.tx ||= {}; tomb.pend ||= {};
  const txSet = new Set(txIds), pendSet = new Set(pendIds);
  txSet.forEach(id => tomb.tx[id] = now);
  pendSet.forEach(id => tomb.pend[id] = now);
  const pend = await DB.all('pending');
  const ids = x => [x.fileId, x.photoId];
  const goneFiles = [...S.tx.filter(t => txSet.has(t.id)), ...pend.filter(p => pendSet.has(p.id))].flatMap(ids).filter(Boolean);
  S.tx = S.tx.filter(t => !txSet.has(t.id));
  const keep = new Set([...S.tx, ...pend.filter(p => !pendSet.has(p.id))].flatMap(ids).filter(Boolean));
  await DB.silently(async () => {
    for (const id of txSet) await DB.del('tx', id);
    for (const id of pendSet) await DB.del('pending', id);
    for (const f of new Set(goneFiles)) if (!keep.has(f)) await DB.del('files', f);
  });
  await DB.setMeta('tombstones', tomb); // ここで同期が予約され、他の端末・ドライブからも消える
}
renderers.purge = async () => {
  const pend = await DB.all('pending');
  $('#purge-list').innerHTML = PURGE_GROUPS.map(g => {
    const n = S.tx.filter(g.match).length;
    return `<label class="check"><input type="checkbox" value="${g.key}" ${n ? '' : 'disabled'}> ${g.label}（${n}件）</label>`;
  }).join('') + `<label class="check"><input type="checkbox" value="box" ${pend.length ? '' : 'disabled'}> 未解析の箱（${pend.length}枚）</label>`;
};
$('#purge-run').addEventListener('click', async () => {
  const keys = $$('#purge-list input:checked').map(i => i.value);
  if (!keys.length) return toast('削除する明細を選んでください');
  const groups = PURGE_GROUPS.filter(g => keys.includes(g.key));
  const tx = S.tx.filter(t => groups.some(g => g.match(t)));
  const pend = keys.includes('box') ? await DB.all('pending') : [];
  const what = [...groups.map(g => `${g.label} ${S.tx.filter(g.match).length}件`), ...(pend.length ? [`未解析の箱 ${pend.length}枚`] : [])].join('、');
  const synced = await Sync.enabled();
  if (!confirm(`次の明細を削除します：\n${what}\n\n添付のレシート画像も削除されます。${synced ? '同期している他の端末とGoogleドライブからも消えます。' : ''}元に戻せません（必要なら先にバックアップを書き出してください）。\n\n本当に削除しますか？`)) return;
  await purgeData(tx.map(t => t.id), pend.map(p => p.id));
  refreshPayeeList();
  toast(`削除しました（${what}）`);
  renderers.settings();
});

renderers.settings = async () => {
  renderers.sync();
  renderers.purge();
  renderers.ai();
  $('#cat-expense').value = S.cats.expense.join('\n');
  $('#cat-income').value = S.cats.income.join('\n');
  const files = await DB.all('files');
  const size = files.reduce((s, f) => s + (f.blob?.size || 0), 0);
  const last = await DB.getMeta('lastBackup', null);
  $('#backup-info').textContent = `取引 ${S.tx.length}件 / 添付 ${files.length}件（${(size / 1048576).toFixed(1)} MB）　最終バックアップ：${last ? new Date(last).toLocaleString('ja-JP') : 'なし'}`;
};
$('#cat-save').addEventListener('click', async () => {
  const parse = s => [...new Set(s.split('\n').map(x => x.trim()).filter(Boolean))];
  S.cats = { expense: parse($('#cat-expense').value), income: parse($('#cat-income').value) };
  ['expense', 'income'].forEach(k => { if (!S.cats[k].includes('未分類')) S.cats[k].push('未分類'); });
  if (!S.cats.expense.includes('交通費')) S.cats.expense.push('交通費');
  await DB.setMeta('cats', S.cats); toast('カテゴリを保存しました'); renderers.settings();
});
const b64 = blob => new Promise(r => { const fr = new FileReader(); fr.onload = () => r(fr.result); fr.readAsDataURL(blob); });
$('#backup-export').addEventListener('click', async () => {
  const files = await DB.all('files');
  const data = {
    app: 'my-kakeibo', version: 1, exportedAt: new Date().toISOString(),
    accounts: S.accounts, cats: S.cats, recons: S.recons, tx: S.tx,
    files: await Promise.all(files.map(async f => ({ ...f, blob: undefined, data: await b64(f.blob) }))),
  };
  download(`会計簿バックアップ_${today()}.json`, JSON.stringify(data), 'application/json');
  await DB.setMeta('lastBackup', Date.now()); renderers.settings();
});
$('#backup-import').addEventListener('change', async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try {
    const d = JSON.parse(await file.text());
    if (d.app !== 'my-kakeibo') throw new Error('このアプリのバックアップではありません');
    if (!confirm(`バックアップ（${d.exportedAt}、取引${d.tx.length}件）で現在のデータをすべて置き換えます。よろしいですか？`)) return;
    await DB.clear('tx'); await DB.clear('files');
    await DB.putMany('tx', d.tx);
    for (const f of d.files) { const blob = await (await fetch(f.data)).blob(); delete f.data; await DB.put('files', { ...f, blob }); }
    await DB.setMeta('accounts', d.accounts); await DB.setMeta('cats', d.cats); await DB.setMeta('recons', d.recons || {});
    await load(); refreshPayeeList(); toast('復元しました'); show('dashboard');
  } catch (err) { toast('復元に失敗しました：' + err.message); }
});
// 別の端末（PC⇔スマホ）のバックアップを統合
$('#backup-merge').addEventListener('change', async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  try {
    const d = JSON.parse(await file.text());
    if (d.app !== 'my-kakeibo') throw new Error('このアプリのバックアップではありません');
    const byId = new Map(S.tx.map(t => [t.id, t]));
    const ext = extIds();
    const add = [], upd = []; let skip = 0;
    for (const t of d.tx) {
      const mine = byId.get(t.id);
      if (mine) { if ((t.updatedAt || 0) > (mine.updatedAt || 0)) upd.push(t); else skip++; }
      else if (t.extId && ext.has(t.extId)) skip++;   // 両方の端末で同じCSVを取り込んだ場合
      else add.push(t);
    }
    const msg = `統合します：新規 ${add.length}件 / 更新 ${upd.length}件 / 重複・既存 ${skip}件\n（どちらかの端末で削除した取引は、統合しても削除されません）`;
    if (!confirm(msg)) return;
    const have = new Set((await DB.all('files')).map(f => f.id));
    const need = new Set([...add, ...upd].map(t => t.fileId).filter(Boolean));
    for (const f of d.files) {
      if (have.has(f.id) || !need.has(f.id)) continue;
      const blob = await (await fetch(f.data)).blob(); delete f.data; await DB.put('files', { ...f, blob });
    }
    await DB.putMany('tx', [...add, ...upd]);
    for (const a of d.accounts) if (!acct(a.id)) S.accounts.push(a);
    for (const k of ['expense', 'income']) S.cats[k] = [...new Set([...S.cats[k], ...(d.cats?.[k] || [])])];
    for (const [id, list] of Object.entries(d.recons || {})) {
      const seen = new Set((S.recons[id] ||= []).map(r => r.at));
      S.recons[id].push(...list.filter(r => !seen.has(r.at)));
      S.recons[id].sort((a, b) => a.at - b.at);
    }
    await DB.setMeta('accounts', S.accounts); await DB.setMeta('cats', S.cats); await DB.setMeta('recons', S.recons);
    await load(); refreshPayeeList();
    toast(`統合しました（新規 ${add.length}件・更新 ${upd.length}件）`); renderers.settings();
  } catch (err) { toast('統合に失敗しました：' + err.message); }
});
$('#csv-export').addEventListener('click', () => {
  const rows = [...S.tx].sort((a, b) => a.date.localeCompare(b.date));
  const lines = [['日付', '時刻', '種別', '金額', '口座', '振替先', 'カテゴリ', '店名・相手', '出発', '到着', 'メモ', '取込元', '精算対象']]
    .concat(rows.map(t => [t.date, t.time, KIND[t.kind], t.amount, acctName(t.accountId), t.toAccountId ? acctName(t.toAccountId) : '', t.category, t.payee, t.transit?.from, t.transit?.to, t.memo, SOURCE[t.source], t.reimburse ? '○' : '']));
  download(`取引一覧_${today()}.csv`, '﻿' + lines.map(r => r.map(csvCell).join(',')).join('\r\n'), 'text/csv');
});
$('#wipe').addEventListener('click', async () => {
  if (!confirm('この端末のすべての取引・添付・口座設定を削除し、同期も停止します。元に戻せません（Googleドライブ上のデータは残ります）。本当に削除しますか？')) return;
  Drive.signOut();
  if (prompt('確認のため「削除」と入力してください') !== '削除') return;
  await DB.clear('tx'); await DB.clear('files'); await DB.clear('meta');
  await load(); toast('削除しました'); show('dashboard');
});

// ---------- Googleドライブ同期 ----------
let currentView = 'dashboard';
function renderSyncStatus(st) {
  const el = $('#sync-chip');
  const lastTxt = st.at ? new Date(st.at).toLocaleTimeString('ja-JP', { hour: '2-digit', minute: '2-digit' }) : '';
  const map = {
    off: ['', ''], syncing: ['☁ 同期中…', 'busy'], ok: [`☁ 同期済み ${lastTxt}`, 'ok'],
    auth: ['☁ タップして同期', 'warn'], error: ['☁ 同期エラー', 'err'],
  };
  const [txt, cls] = map[st.state] || ['', ''];
  el.textContent = txt; el.className = 'sync-chip ' + cls; el.hidden = !txt;
  el.title = st.msg || '';
  const info = $('#sync-info');
  if (info) info.innerHTML = st.state === 'error' ? `<span class="ng">${esc(st.msg)}</span>` : st.state === 'ok' ? `<span class="ok">最終同期：${new Date(st.at).toLocaleString('ja-JP')}</span>` : esc(st.msg || '');
}
Sync.onStatus(renderSyncStatus);
async function doSync(interactive) {
  const r = await Sync.syncNow({ interactive });
  if (r?.changed) {
    await load(); refreshPayeeList();
    // 入力中の画面は作り直さない
    const busy = ['entry', 'receipt', 'paypay', 'suica'].includes(currentView) ||
      (currentView === 'accounts' && $$('#recon-table .actual').some(i => i.value)) || document.activeElement?.matches('input,textarea,select');
    if (!busy) renderers[currentView]?.();
    else if (r.pendingChanged && currentView === 'receipt') renderers.receipt();
    if (interactive || r.received || r.removed) toast(`同期しました（受信 ${r.received}件・削除 ${r.removed}件）`);
  } else if (r && interactive) toast('同期しました（変更なし）');
  return r;
}
$('#sync-chip').addEventListener('click', () => doSync(true));
DB.onChange(async () => { if (await Sync.enabled()) Sync.schedule(3000); });
let autoSyncHooked = false;
function hookAutoSync() {
  if (autoSyncHooked) return; autoSyncHooked = true;
  // スマホでアプリに戻ってきたとき・オンライン復帰時・5分ごとに同期
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') doSync(false); });
  window.addEventListener('online', () => doSync(false));
  setInterval(() => { if (document.visibilityState === 'visible') doSync(false); }, 5 * 60000);
}
renderers.sync = async () => {
  Drive.preload();
  const c = await Sync.cfg();
  $('#sync-redirect').textContent = Drive.redirectUri();
  $('#sync-client').value = c?.clientId || '';
  $('#sync-origin').textContent = location.origin;
  const on = !!(c?.enabled && c?.clientId);
  $('#sync-connect').hidden = on; $('#sync-now').hidden = !on; $('#sync-disconnect').hidden = !on;
  $('#sync-client').disabled = on;
  if (!on) $('#sync-info').textContent = '未接続';
};
$('#sync-connect').addEventListener('click', async () => {
  const id = $('#sync-client').value.trim();
  if (!/\.apps\.googleusercontent\.com$/.test(id)) return toast('クライアントIDの形式が正しくありません（…apps.googleusercontent.com）');
  try {
    const r = await Sync.connect(id);
    if (r) { await load(); refreshPayeeList(); toast('Googleドライブと接続しました'); hookAutoSync(); }
  } catch (err) { toast(err.message); await Sync.disconnect(); }
  renderers.sync();
});
$('#sync-now').addEventListener('click', () => doSync(true));
$('#sync-disconnect').addEventListener('click', async () => {
  if (!confirm('同期を停止します。この端末とGoogleドライブのデータはどちらも残ります。よろしいですか？')) return;
  await Sync.disconnect(); renderers.sync(); toast('同期を停止しました');
});

// ---------- 起動 ----------
(async () => {
  try {
    await load();
    localStorage.removeItem('kakeibo-ai'); // 旧Claude API設定（APIキー）を削除
    await AIBox.migrate();
    $('#dash-month').value = thisMonth();
    $('#list-month').value = thisMonth();
    refreshPayeeList();
    openEntry(null);
    show('dashboard');
    // Googleのログイン画面から戻ってきた場合
    const back = Drive.handleRedirect();
    if (back?.ok) { await DB.setMeta('syncCfg', { clientId: back.clientId, enabled: true }); toast('Googleにログインしました。同期します…'); }
    else if (back?.error) toast(back.error);
    if (await Sync.enabled()) {
      hookAutoSync();
      Drive.preload();
      const r = await doSync(false);
      if (back?.ok && r) toast(`同期しました（受信 ${r.received}件）`);
    }
    if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(console.warn);
    // スマホのブラウザが容量不足時にデータを自動削除しないよう要求
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) navigator.storage.persist();
  } catch (err) {
    document.body.insertAdjacentHTML('afterbegin', `<div class="alert warn">データベースを開けませんでした：${esc(err.message)}</div>`);
  }
})();
