// ===== マイ会計簿 本体 =====
// 画面に出すバージョン。公開するたびに sw.js の VERSION と同じ番号に上げる
const APP_VERSION = 'v88', APP_DATE = '2027-01-01';
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const yen = n => (n < 0 ? '-¥' : '¥') + Math.abs(n).toLocaleString('ja-JP');
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
const today = () => { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const thisMonth = () => today().slice(0, 7);
const KIND = { expense: '支出', income: '収入', transfer: '振替' };
const SOURCE = { manual: '手入力', receipt: 'レシート', pdf: 'PDF', paypay: 'PayPay', suica: 'Suica', ekinet: 'えきねっと', bank: '銀行明細', mail: '通知メール', adjust: '照合' };
const ADJUST_CAT = '残高調整';
// 残高調整は帳簿と実際の残高の差を合わせるだけの記録。支出・収入の集計や請求には含めない（口座残高には反映する）
const isAdj = t => t.source === 'adjust' || t.category === ADJUST_CAT;

function toast(msg) {
  const t = $('#toast'); t.textContent = msg; t.classList.add('show');
  clearTimeout(toast._t); toast._t = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---------- 状態 ----------
const S = { accounts: [], cats: { expense: [], income: [] }, tx: [], recons: {} };

const DEFAULT_ACCOUNTS = [
  { id: 'a_cash', name: '現金（財布）', type: 'cash', initial: 0 },
  { id: 'a_smbc', name: '三井住友銀行', type: 'bank', initial: 0 },
  { id: 'a_ppbank', name: 'PayPay銀行', type: 'bank', initial: 0 },
  { id: 'a_yucho', name: 'ゆうちょ銀行', type: 'bank', initial: 0 },
  { id: 'a_nomura', name: '野村證券', type: 'invest', initial: 0, keys: 'ノムラシヨウケン, ノムラショウケン, 野村證券, 野村証券' },
  { id: 'a_paypay', name: 'PayPay残高', type: 'emoney', initial: 0 },
  { id: 'a_ppoint', name: 'PayPayポイント', type: 'emoney', initial: 0 },
  { id: 'a_suica', name: 'モバイルSuica', type: 'emoney', initial: 0 },
  { id: 'a_aeonpay', name: 'イオンペイ', type: 'emoney', initial: 0, keys: 'AEON Pay, イオンペイ' },
  { id: 'a_sbux', name: 'スターバックスカード', type: 'emoney', initial: 0, keys: 'スターバックスカード, Starbucks Card, スタバカード' },
  { id: 'a_card', name: 'クレジットカード', type: 'card', initial: 0 },
];
// 後から追加した電子マネー（既に使っている人にも1回だけ追加する）
const WALLETS = [
  { id: 'a_aeonpay', re: /イオンペイ|AEON ?Pay/i },
  { id: 'a_sbux', re: /スターバックス|スタバ|Starbucks/i },
];
const DEFAULT_CATS = {
  expense: ['食費', '外食', '日用品', '交通費', '住居', '水道光熱費', '通信費', '医療・健康', '衣服・美容', '趣味・娯楽', '交際費', '教育', '保険', '税金', '送金', '手数料', 'その他', '未分類'],
  income: ['給与', '賞与', '副収入', '返金', 'ポイント', '受取', '利息', 'その他', '未分類'],
};
const TYPE_LABEL = { cash: '現金', bank: '銀行', emoney: '電子マネー', invest: '証券', card: 'クレカ', other: 'その他' };

async function load() {
  S.accounts = await DB.getMeta('accounts', null);
  if (!S.accounts) { S.accounts = structuredClone(DEFAULT_ACCOUNTS); await DB.setMeta('accounts', S.accounts, 0); }
  S.cats = await DB.getMeta('cats', null);
  if (!S.cats) { S.cats = structuredClone(DEFAULT_CATS); await DB.setMeta('cats', S.cats, 0); }
  S.recons = await DB.getMeta('recons', {});
  S.tx = await DB.all('tx');
}
const acct = id => S.accounts.find(a => a.id === id);
// 残高の記録（照合）：削除したものを除き、日付の古い順
const reconsOf = id => (S.recons[id] || []).filter(r => !r.del).sort((a, b) => a.date.localeCompare(b.date) || a.at - b.at);
// 銀行口座：明細の文字（取引先・取引方法など）から、どの銀行かを見分ける
const BANKS = [
  { id: 'a_smbc', name: '三井住友銀行', re: /三井住友|SMBC/i },
  { id: 'a_ppbank', name: 'PayPay銀行', re: /PayPay銀行|ジャパンネット/i },
  { id: 'a_yucho', name: 'ゆうちょ銀行', re: /ゆうちょ|郵便貯金|JPバンク/i },
];
function bankFor(text) {
  for (const b of BANKS) if (b.re.test(text || '')) return S.accounts.find(a => a.type === 'bank' && b.re.test(a.name))?.id || null;
  return null;
}
// 「銀行口座」1つだったのを、三井住友・PayPay銀行・ゆうちょの3口座に分ける（1回だけ）
async function setupBanks() {
  if (await DB.getMeta('banksV1', false)) return;
  const now = Date.now();
  let added = 0, moved = 0;
  for (const b of BANKS) {
    if (S.accounts.some(a => a.type === 'bank' && b.re.test(a.name))) continue;
    S.accounts.push({ id: b.id, name: b.name, type: 'bank', initial: 0, updatedAt: now }); added++;
  }
  // 汎用の「銀行口座」を使っている取引は、明細に銀行名があればその口座へ
  const generic = S.accounts.filter(a => a.type === 'bank' && !BANKS.some(b => b.re.test(a.name))).map(a => a.id);
  for (const t of S.tx) {
    const id = bankFor(`${t.payee || ''} ${t.memo || ''}`);
    if (!id) continue;
    let ch = false;
    if (generic.includes(t.accountId)) { t.accountId = id; ch = true; }
    if (generic.includes(t.toAccountId)) { t.toAccountId = id; ch = true; }
    if (ch) { await saveTx(t); moved++; }
  }
  // 使われていない汎用の「銀行口座」は片付ける（残高照合や開始残高があれば残す）
  let removed = 0;
  for (const id of generic) {
    const a = acct(id);
    if (!a || a.initial || (S.recons[id] || []).length || S.tx.some(t => t.accountId === id || t.toAccountId === id)) continue;
    S.accounts = S.accounts.filter(x => x.id !== id); await addTombstone('acct', id); removed++;
  }
  if (added || removed) await DB.setMeta('accounts', S.accounts);
  await DB.setMeta('banksV1', true, 0);
  const left = generic.filter(id => acct(id));
  if (added || moved) toast(`銀行口座を三井住友・PayPay銀行・ゆうちょに分けました${moved ? `（取引${moved}件を振り分け）` : ''}${left.length ? `。「${acctName(left[0])}」の取引は銀行名が分からないため残しています` : ''}`);
}
// 証券口座（野村證券）を追加し、取り込み済みの銀行明細の「野村證券への振込」を支出から振替に直す（1回だけ）
async function setupInvest() {
  if (await DB.getMeta('investV1', false)) return;
  let inv = S.accounts.find(a => a.type === 'invest' && /野村/.test(a.name)), added = false;
  if (!inv) {
    added = true;
    inv = { ...DEFAULT_ACCOUNTS.find(a => a.id === 'a_nomura'), updatedAt: Date.now() };
    const at = S.accounts.findIndex(a => a.type !== 'cash' && a.type !== 'bank');
    S.accounts.splice(at < 0 ? S.accounts.length : at, 0, inv);
    await DB.setMeta('accounts', S.accounts);
  }
  const list = S.tx.filter(t => t.source === 'bank' && (t.kind === 'expense' || t.kind === 'income') && acctFor(`${t.payee} ${t.memo}`, ['invest']) === inv.id);
  for (const t of list) {
    const out = t.kind === 'expense', bankId = t.accountId;
    Object.assign(t, { kind: 'transfer', accountId: out ? bankId : inv.id, toAccountId: out ? inv.id : bankId, updatedAt: Date.now() });
    delete t.category;
  }
  if (list.length) await DB.putMany('tx', list);
  if (added || list.length) toast(`${added ? `口座に「${inv.name}」（証券）を追加しました。` : ''}${list.length ? `銀行明細の振込${list.length}件を証券口座への入出金（振替）に直しました` : ''}`);
  await DB.setMeta('investV1', true, 0);
}
async function setupWallets() {
  if (await DB.getMeta('walletsV1', false)) return;
  const add = WALLETS.filter(w => !S.accounts.some(a => a.id === w.id || w.re.test(a.name))).map(w => ({ ...DEFAULT_ACCOUNTS.find(a => a.id === w.id), updatedAt: Date.now() }));
  if (add.length) {
    const at = S.accounts.findIndex(a => a.type === 'card');
    S.accounts.splice(at < 0 ? S.accounts.length : at, 0, ...add);
    await DB.setMeta('accounts', S.accounts);
    toast(`口座に「${add.map(a => a.name).join('」「')}」を追加しました`);
  }
  await DB.setMeta('walletsV1', true, 0);
}
// 口座の「見分け方」：カンマ区切り。4桁の数字はカード番号の下4桁、それ以外はレシート・明細での表記
const compact = s => Parsers.nfkc(s || '').toLowerCase().replace(/[\s\-ー−ｰ‐・.]/g, '');
const keysOf = a => String(a.keys || '').split(/[,、，]+/).map(k => k.trim()).filter(Boolean);
// カード会社：銀行明細のカナ表記 → その会社のカード口座の名前
const ISSUERS = [
  { stmt: /ジエシビ|jcb/, name: /JCB|ジェーシービー/i },
  { stmt: /ミツイスミトモカ|三井住友カ|smcc/, name: /三井住友カード|三井住友VISA|Olive|SMCC/i },
  { stmt: /ラクテンカ|楽天カ/, name: /楽天/ },
  { stmt: /イオンカ|イオンフイナンシヤル|イオンフィナンシャル/, name: /イオン|AEON/i },
  { stmt: /セゾン|クレデイセゾン/, name: /セゾン|SAISON/i },
  { stmt: /エポス/, name: /エポス|EPOS/i },
  { stmt: /ビユカ|ビューカ/, name: /ビュー|VIEW/i },
  { stmt: /オリコ|オリエントコ/, name: /オリコ|Orico/i },
  { stmt: /アプラス/, name: /アプラス/ },
  { stmt: /ニコス|nicos|ミツビシユ|三菱UFJニコス/i, name: /ニコス|NICOS|三菱UFJカード|MUFG/i },
  { stmt: /アメツクス|アメックス|amex|アメリカンエキスプレス/, name: /アメックス|AMEX|American Express/i },
  { stmt: /ダイナス|ダイナース/, name: /ダイナース|Diners/i },
  { stmt: /dカ|ドコモ/, name: /dカード|ドコモ/i },
  { stmt: /auペイカ|auPAYカ|auフイナンシヤル/i, name: /au ?PAY ?カード/i },
];
// 支払方法の印字（「VISA ****1234」「AEON Pay」など）から口座を特定する。types で口座の種類を絞る
function acctFor(text, types = ['card', 'emoney']) {
  const raw = Parsers.nfkc(text || ''), c = compact(text);
  if (!c) return null;
  const cands = S.accounts.filter(a => types.includes(a.type));
  // 1) カード番号の下4桁（「****1234」「末尾1234」「下4桁1234」「XXXX-1234」）
  const last4 = [...raw.matchAll(/(?:[*xX•●]{2,}[\s\-]*|末尾\s*|下4桁\s*:?\s*)(\d{4})(?!\d)/g)].map(m => m[1]);
  if (last4.length) { const hit = cands.find(a => keysOf(a).some(k => /^\d{4}$/.test(k) && last4.includes(k))); if (hit) return hit.id; }
  // 2) 登録した表記（「AEON Pay」「JCB」など）
  const byKey = cands.filter(a => keysOf(a).some(k => !/^\d{4}$/.test(k) && c.includes(compact(k))));
  if (byKey.length === 1) return byKey[0].id;
  // 3) 銀行明細のカード会社名 → その会社のカード
  for (const is of ISSUERS) if (is.stmt.test(c)) { const a = cands.find(x => x.type === 'card' && (is.name.test(x.name) || keysOf(x).some(k => is.name.test(k)))); if (a) return a.id; }
  // 4) 口座名そのもの（「スターバックスカード」など）
  const byName = cands.filter(a => compact(a.name).length >= 3 && c.includes(compact(a.name)));
  return byName.length === 1 ? byName[0].id : byKey[0]?.id || null;
}
// カード会社の引き落としが、どのカードの分か。同じ会社のカードが複数あれば、利用の合計で決める
//  JCBは15日締め・翌月10日払い：その期間の利用の合計が引き落とし額と一致するカード → 無ければ、最近の利用が一番多いカード
function cardForDebit(desc, amount, date) {
  const cards = S.accounts.filter(a => a.type === 'card'), c = compact(desc), is = ISSUERS.find(x => x.stmt.test(c));
  let cs = is ? cards.filter(a => is.name.test(a.name) || keysOf(a).some(k => is.name.test(k))) : [];
  if (!cs.length) { const id = acctFor(desc, ['card']); cs = id ? [acct(id)] : cards; }
  if (cs.length < 2) return { id: cs[0]?.id || firstOfType('card'), sure: true };
  const ym = n => { const d = new Date(Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1 - n, 1)); return d.toISOString().slice(0, 7); };
  const used = (id, from, to) => S.tx.reduce((s, t) => t.accountId !== id || isAdj(t) || t.date < from || t.date > to ? s : s + (t.kind === 'income' ? -t.amount : t.amount), 0);
  const exact = cs.filter(a => used(a.id, `${ym(2)}-16`, `${ym(1)}-15`) === amount);
  if (exact.length === 1) return { id: exact[0].id, sure: true };
  const sums = cs.map(a => ({ id: a.id, n: used(a.id, `${ym(3)}-01`, date) })).sort((a, b) => b.n - a.n);
  return { id: sums[0].id, sure: sums[0].n > 0 && sums[1].n <= 0 };
}
// 支払方法の印字に会社名しか無く（下4桁なし）、同じ会社のカードが複数あって決められない
function cardAmbiguous(text) {
  const raw = Parsers.nfkc(text || ''), c = compact(text), is = ISSUERS.find(x => x.stmt.test(c));
  if (!is || /(?:[*xX•●]{2,}[\s\-]*|末尾\s*|下4桁\s*:?\s*)\d{4}(?!\d)/.test(raw)) return false;
  const cs = S.accounts.filter(a => a.type === 'card' && is.name.test(`${a.name} ${a.keys || ''}`));
  return cs.length > 1 && cs.filter(a => c.includes(compact(a.name)) || keysOf(a).some(k => !/^\d{4}$/.test(k) && c.includes(compact(k)))).length !== 1;
}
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
  [/(JR|鉄道|メトロ|バス|タクシー|交通|Suica|PASMO|ICOCA|UBER ?\*? ?TRIP|GO ?タクシー|S\.RIDE)/i, '交通費'],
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
  // 日本語のPDF（請求書・銀行明細など）の文字を読むための文字コード表（pdf.js公式のcmaps。アプリに同梱）
  return pdfjsLib.getDocument({ data: buf, isEvalSupported: false, cMapUrl: new URL('cmaps/', location.href).href, cMapPacked: true }).promise;
}
// PDFの全ページの文字と位置（銀行明細の読み取り用。画像にはしない）
async function pdfTextItems(buf) {
  const pdf = await pdfOpen(buf), pages = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const tc = await (await pdf.getPage(n)).getTextContent();
    pages.push(tc.items.map(i => ({ x: i.transform[4], y: i.transform[5], w: i.width, s: i.str })));
  }
  return pages;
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
    ${tx.items?.some(i => i.name) ? `<details class="genres">
      <summary>品名（ゲストページでの表示）：<span class="g-sum"></span></summary>
      <p class="muted small">ゲストページには右側の「ざっくり品名」が表示されます。空欄にすると、次にゲストページを作るとき自宅PCのAIが付け直します。</p>
      ${tx.items.map((i, k) => i.name ? `<div class="row g-row"><span class="g-name" title="${esc(i.name)}">${esc(i.name)}</span><input name="genre-${k}" data-k="${k}" maxlength="20" placeholder="例：お茶・本" value="${esc(i.genre || '')}"></div>` : '').join('')}
    </details>` : ''}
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
  // 決済記録から登録した取引は、種別・日時・金額を変更できない（レシートの読み取り間違いだけは履歴付きで修正可）
  const seal = tx.id && tx.seal, st = seal ? sealState(tx) : '';
  if (seal) {
    const lockEls = [el('date'), el('time'), el('amount')];
    const lock = on => lockEls.forEach(x => { x.disabled = on; });
    lock(true);
    const fixable = (seal.by === 'receipt' || seal.by === 'pdf') && st !== 'tamper';
    const orig = { ...seal, date: seal.date || '' };
    const box = document.createElement('div');
    box.className = 'alert sealnote ' + (st === 'tamper' ? 'warn' : 'info');
    box.innerHTML = `🔒 ${SEAL_BY[seal.by]}の決済記録（${esc(stampLabel(orig))}）から登録した取引のため、日時・金額は変更できません（種別・口座・カテゴリは直せます）。`
      + (tx.receiptRead ? `<br><span class="muted small">レシートの読み取り：${esc(tx.receiptRead.store || '')} ${esc(stampLabel(tx.receiptRead))}</span>` : '')
      + (st === 'edited' ? `<br><span class="small">読み取り間違いとして修正済み（元の読み取り：${esc(stampLabel(tx.edits[0].from))}）</span>` : '')
      + (st === 'tamper' ? '<br><b>⚠ 記録した決済時刻・金額と今の内容が一致しません。</b>他の端末での変更やデータの直接書き換えの可能性があります。<button type="button" class="link seal-restore">記録した内容に戻す</button>' : '')
      + (fixable ? '<br><button type="button" class="link seal-unlock">レシートの読み取り間違いを修正する</button>' : '');
    f.insertBefore(box, f.firstChild);
    $('.seal-unlock', box)?.addEventListener('click', e => { lock(false); f.dataset.unlocked = '1'; e.target.replaceWith(Object.assign(document.createElement('span'), { className: 'small', textContent: '修正できます（修正履歴が残ります）' })); });
    $('.seal-restore', box)?.addEventListener('click', () => {
      if (seal.h !== sealHash(seal)) return toast('記録自体が書き換えられているため戻せません。取引を削除して取り込み直してください');
      el('date').value = seal.date; el('time').value = seal.time; el('amount').value = seal.amount.toLocaleString('ja-JP');
      sync(true); toast('記録した内容に戻しました。「保存」で確定します');
    });
  }
  const gSum = () => {
    const s = $('.g-sum', f); if (!s) return;
    const g = [...new Set($$('.g-row input', f).map(x => x.value.trim() || tx.items[x.dataset.k].name))];
    s.textContent = g.join('・');
  };
  gSum(); f.addEventListener('input', e => { if (e.target.closest?.('.g-row')) gSum(); });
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
    if (tx.items?.length && $('.g-row', f)) {
      out.items = tx.items.map((i, n) => {
        const inp = f.elements[`genre-${n}`]; if (!inp) return i;
        const { genre, ...rest } = i, v = inp.value.trim();
        return v ? { ...rest, genre: v } : rest;
      });
    }
    if (k === 'expense' && out.category === '交通費') {
      out.transit = { from: el('from').value.trim(), to: el('to').value.trim() };
      out.reimburse = el('reimburse').checked;
    } else { delete out.transit; delete out.reimburse; }
    if (seal) {
      const cur = sealVals(out), before = sealVals(tx);
      if (sameVals(cur, seal)) delete out.edits; // 記録どおり
      else if (!sameVals(cur, before)) {
        if (!f.dataset.unlocked) return toast('決済記録から登録した取引の日時・金額は変更できません');
        out.edits = [...(tx.edits || []), { at: Date.now(), from: before, to: cur }];
      }
    }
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

// ---------- 決済時刻によるタイムスタンプ管理 ----------
// PayPay履歴・Suica履歴・レシートから登録した取引には「封印」（記録時の種別・決済日時・金額と検証コード）を付ける。
// 封印した項目は編集画面で変更できず、内容が封印と食い違えば「要確認」と表示する。
const SEAL_BY = { paypay: 'PayPay履歴', suica: 'Suica履歴', bank: '銀行明細', receipt: 'レシート', pdf: 'PDF' };
function cyrb53(str) {
  let h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (let i = 0; i < str.length; i++) { const ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507); h1 ^= Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507); h2 ^= Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
const sealHash = s => cyrb53(JSON.stringify(['kakeibo-seal-v1', s.by, s.ref || '', s.kind, s.date, s.time, s.amount, s.at]));
const sealVals = t => ({ kind: t.kind, date: t.date, time: normTime(t.time), amount: t.amount });
const sameVals = (a, b) => a.date === b.date && a.time === b.time && a.amount === b.amount; // 種別（支出・振替など）は解釈なので比べない
function sealTx(t, by = t.source, ref = t.extId) {
  if (!SEAL_BY[by]) return t;
  const s = { by, ref: ref || '', ...sealVals(t), at: Date.now() };
  s.h = sealHash(s); t.seal = s; delete t.edits;
  return t;
}
// '' 封印なし / 'ok' 一致 / 'edited' 読み取り間違いとして修正（履歴あり） / 'tamper' 食い違い
function sealState(t) {
  const s = t.seal; if (!s) return '';
  if (s.h !== sealHash(s)) return 'tamper';
  const cur = sealVals(t);
  if (sameVals(cur, s)) return 'ok';
  const e = t.edits?.at(-1);
  return e && sameVals(e.to, cur) && sameVals(t.edits[0].from, s) ? 'edited' : 'tamper';
}
const payMin = t => normTime(t.time) ? Date.parse(`${t.date}T${normTime(t.time)}:00`) / 60000 : null;
// 同じ支払いか：'time' 金額が同じで決済時刻が10分以内 / 'date' 時刻がない方があり同じ日・同じ金額 / 'conflict' 3分以内なのに金額が違う
function payMatch(a, b) {
  if (a.kind !== 'expense' || b.kind !== 'expense') return null;
  const ma = payMin(a), mb = payMin(b), both = ma != null && mb != null;
  if (both ? Math.abs(ma - mb) > 10 : a.date !== b.date) return null;
  if (a.amount === b.amount) return both ? 'time' : 'date';
  return both && Math.abs(ma - mb) <= 3 ? 'conflict' : null;
}
const hasRef = (t, prefix) => [t.extId, ...(t.refs || [])].some(r => (r || '').startsWith(prefix));
const stampLabel = t => `${t.date.slice(5).replace('-', '/')}${normTime(t.time) ? ' ' + normTime(t.time) : ''} ${yen(t.amount)}`;
// 決済時刻（タイムスタンプ）の状態：一覧の日時の下に表示する
const TS_KIND = {
  ok: { cls: 'ok', name: '確定' }, edited: { cls: 'edited', name: '修正あり' },
  tamper: { cls: 'tamper', name: '要確認' }, none: { cls: 'none', name: '未確定' },
};
function tsInfo(t) {
  const st = sealState(t) || 'none', s = t.seal;
  const by = s ? (s.by === 'paypay' && t.fileId ? 'PayPay＋レシート' : SEAL_BY[s.by].replace('履歴', '')) : '';
  const label = st === 'ok' ? `🔒 ${by}` : st === 'edited' ? `✎ 修正あり（${by}）` : st === 'tamper' ? '⚠ 要確認' : '未確定';
  const title = st === 'ok' ? `${SEAL_BY[s.by]}の決済時刻 ${stampLabel(s)} で確定。日時・金額は変更できません${t.receiptRead ? `（レシートの読み取り ${stampLabel(t.receiptRead)}）` : ''}`
    : st === 'edited' ? `レシートの読み取り間違いとして修正（元の読み取り ${stampLabel(t.edits[0].from)}）`
    : st === 'tamper' ? '記録した決済時刻・金額と、今の内容が一致しません。編集画面で確認してください'
    : '決済記録（PayPay履歴・Suica履歴・レシート）から登録していない取引です';
  return { st, html: `<span class="ts ts-${TS_KIND[st].cls}" title="${esc(title)}">${esc(label)}</span>` };
}
let listTsFilter = '';
// 以前に登録した取引にも封印を付ける（1回だけ）
async function sealMigrate() {
  if (await DB.getMeta('sealV1', false)) return;
  const now = Date.now();
  const list = S.tx.filter(t => !t.seal && SEAL_BY[t.source]);
  for (const t of list) { sealTx(t, t.source, t.extId); t.updatedAt = now; }
  if (list.length) await DB.putMany('tx', list);
  await DB.setMeta('sealV1', true, 0);
}
// デビットカード払い：銀行の明細に載るのは売上が確定した日なので、買った日から数日遅れることがある
const DEBIT_LAG = 7;
const lagDays = (buy, post) => (Date.parse(post) - Date.parse(buy)) / 864e5;
const debitNear = (buy, post) => { const d = lagDays(buy, post); return d >= -1 && d <= DEBIT_LAG; };
// 店名が似ているか（明細の「V123456 ﾛｰｿﾝ」とレシートの「ローソン 新宿店」など）。3文字以上の共通部分があれば似ている
const stripStmt = x => compact(Parsers.nfkc(String(x || '')).replace(/^\s*(?:V\d+|V ?デビット|デビット|Visa ?デビット(?:お支払い)?|JCBデビット)\s*/i, '').replace(/\s*\d[A-Z]\d{6}\s*$/, ''));
function nameSim(a, b) {
  const x = stripStmt(a), y = stripStmt(b);
  if (x.length < 3 || y.length < 3) return false;
  for (let i = 0; i + 3 <= x.length; i++) if (y.includes(x.slice(i, i + 3))) return true;
  return false;
}
// PayPay履歴の取引にレシートをまとめる（日時・金額・口座はPayPay履歴を正とする）
async function attachReceiptTo(P, t, p) {
  P.fileId = p.fileId; if (p.photoId) P.photoId = p.photoId;
  P.items = t.items;
  if (!P.category || P.category === '未分類') P.category = t.category;
  if (!P.payee) P.payee = t.payee;
  if (P.source === 'bank' || P.source === 'mail') { // 明細の摘要（「V123456 ﾛｰｿﾝ」など）より、レシートの店名・カテゴリ・買った日時の方が分かりやすい
    P.memo = [P.payee !== t.payee && P.source === 'bank' ? `明細：${P.payee}` : '', P.memo].filter(Boolean).join(' / ');
    if (t.payee) P.payee = t.payee;
    if (t.category && t.category !== '未分類') P.category = t.category;
  }
  P.receiptRead = { store: t.payee, ...sealVals(t) }; // レシートで読み取った値（照合の記録）
  P.refs = [...new Set([...(P.refs || []), 'pend:' + p.id])];
  await saveTx(P);
  await addTombstone('pend', p.id);
  await DB.del('pending', p.id);
}
// 登録済みのレシートに、後から取り込んだPayPay履歴をまとめる
async function mergePayPayInto(R, pp) {
  R.receiptRead = { store: R.payee, ...sealVals(R) };
  R.refs = [...new Set([...(R.refs || []), R.extId].filter(Boolean))];
  Object.assign(R, { kind: pp.kind, date: pp.date, time: pp.time, amount: pp.amount, accountId: pp.accountId, source: 'paypay', extId: pp.extId });
  if (!R.category || R.category === '未分類') R.category = pp.category;
  if (!R.payee) R.payee = pp.payee;
  sealTx(R, 'paypay', pp.extId);
  await saveTx(R);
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

// ---------- 入力元（source）別の金額 ----------
// 支出・収入は残高調整を除く。PayPay履歴・銀行明細にレシートをまとめた取引は「レシート」の枠に数える
const withReceipt = t => !!t.fileId && t.kind === 'expense' && (t.source === 'paypay' || t.source === 'bank');
const srcOf = t => withReceipt(t) ? 'receipt' : (t.source || 'manual');
// 入力元の絞り込み：「レシート＋PDF」は両方
const SRC_GROUP = { 'receipt+pdf': ['receipt', 'pdf'] };
const srcIs = (t, k) => (SRC_GROUP[k] || [k]).includes(srcOf(t));
function srcTable(txs, { link = false } = {}) {
  const keys = [...Object.keys(SOURCE), ...new Set(txs.map(srcOf).filter(k => !(k in SOURCE)))];
  const rows = keys.map(k => {
    const l = txs.filter(t => srcOf(t) === k);
    const sum = f => l.filter(f).reduce((s, t) => s + t.amount, 0);
    const part = by => { const x = l.filter(t => withReceipt(t) && t.source === by); return x.length ? `${by === 'paypay' ? 'PayPay＋レシート' : '銀行明細（デビット）＋レシート'} ${x.length}件 ${yen(x.reduce((s, t) => s + t.amount, 0))}` : ''; };
    return { k, n: l.length, exp: sum(t => t.kind === 'expense' && !isAdj(t)), inc: sum(t => t.kind === 'income' && !isAdj(t)), tr: sum(t => t.kind === 'transfer'),
      adj: l.filter(isAdj).reduce((s, t) => s + (t.kind === 'income' ? t.amount : -t.amount), 0), sub: k === 'receipt' ? [part('paypay'), part('bank')].filter(Boolean).map(x => 'うち' + x).join('<br>') : '' };
  }).filter(r => r.n);
  if (!rows.length) return '<p class="muted">取引はありません。</p>';
  const tot = rows.reduce((a, r) => ({ n: a.n + r.n, exp: a.exp + r.exp, inc: a.inc + r.inc, tr: a.tr + r.tr }), { n: 0, exp: 0, inc: 0, tr: 0 });
  const v = (x, c) => x ? `<span class="${c}">${yen(x)}</span>` : '<span class="muted">—</span>';
  // レシート＋PDFの小計（合計には二重に数えない）
  const rp = rows.filter(r => r.k === 'receipt' || r.k === 'pdf');
  const rpAt = rows.indexOf(rp.at(-1));
  const rpRow = rp.length ? (() => { const t = rp.reduce((a, r) => ({ n: a.n + r.n, exp: a.exp + r.exp, inc: a.inc + r.inc, tr: a.tr + r.tr }), { n: 0, exp: 0, inc: 0, tr: 0 });
    return `<tr class="srcsub${link ? ' srcrow' : ''}"${link ? ' data-src="receipt+pdf" title="レシートとPDFの取引を一覧で見る"' : ''}><td>レシート＋PDF<div class="small muted">小計（上の2行の合計）</div></td><td class="num">${t.n}</td><td class="num">${v(t.exp, 'exp')}</td><td class="num">${v(t.inc, 'inc')}</td><td class="num">${v(t.tr, 'muted')}</td></tr>`; })() : '';
  return `<table class="srctable"><tr><th>入力元</th><th class="num">件数</th><th class="num">支出</th><th class="num">収入</th><th class="num">振替</th></tr>`
    + rows.map((r, i) => `<tr${link ? ` class="srcrow" data-src="${esc(r.k)}" title="${esc(SOURCE[r.k] || r.k)}の取引を一覧で見る"` : ''}><td>${esc(r.k === 'adjust' ? '照合（残高調整）' : SOURCE[r.k] || r.k)}${r.sub ? `<div class="small muted">${r.sub}</div>` : ''}</td>
      <td class="num">${r.n}</td>${r.k === 'adjust' ? `<td class="num muted" colspan="2">${r.adj > 0 ? '+' : ''}${yen(r.adj)}（収支に含めない）</td>` : `<td class="num">${v(r.exp, 'exp')}</td><td class="num">${v(r.inc, 'inc')}</td>`}<td class="num">${v(r.tr, 'muted')}</td></tr>${i === rpAt ? rpRow : ''}`).join('')
    + `<tr class="srctotal"><th>合計</th><th class="num">${tot.n}</th><th class="num">${v(tot.exp, 'exp')}</th><th class="num">${v(tot.inc, 'inc')}</th><th class="num">${v(tot.tr, 'muted')}</th></tr></table>`;
}

// ---------- 資産サマリー ----------
// 種類ごとの残高。証券口座は「入金額（元本）＝帳簿の残高」と「評価額＝残高の記録で入れた時価」を分けて示す
const ASSET_TYPES = ['cash', 'bank', 'emoney', 'invest', 'other', 'card'];
function investInfo(a) {
  const book = balanceOf(a.id), r = reconsOf(a.id).at(-1);
  if (!r) return { book, value: null };
  const after = book - balanceOf(a.id, r.date); // 評価額を記録した後の入出金
  const value = r.actual + after, gain = r.actual - balanceOf(a.id, r.date);
  return { book, value, gain, date: r.date, base: balanceOf(a.id, r.date) };
}
function assetSummary() {
  let net = 0, hasValue = false;
  const rows = ASSET_TYPES.map(type => {
    const list = S.accounts.filter(a => (ASSET_TYPES.includes(a.type) ? a.type : 'other') === type);
    if (!list.length) return '';
    let sum = 0;
    const lines = list.map(a => {
      if (type === 'invest') {
        const v = investInfo(a);
        const amt = v.value ?? v.book; sum += amt; if (v.value != null) hasValue = true;
        const pct = v.value != null && v.base > 0 ? ` (${v.gain >= 0 ? '+' : ''}${(v.gain / v.base * 100).toFixed(1)}%)` : '';
        return `<tr class="asub"><td>${esc(a.name)}<div class="small muted">入金額（元本）${yen(v.book)}${v.value != null ? `　評価額 ${yen(v.value)}（${v.date.slice(5).replace('-', '/')}時点の記録から）` : '　評価額は未記録'}</div>
          ${v.value != null ? `<div class="small ${v.gain >= 0 ? 'inc' : 'exp'}">評価損益 ${v.gain >= 0 ? '+' : ''}${yen(v.gain)}${pct}</div>` : ''}</td><td class="num">${yen(amt)}</td></tr>`;
      }
      const b = balanceOf(a.id); sum += b;
      return `<tr class="asub"><td>${esc(a.name)}</td><td class="num ${b < 0 ? 'exp' : ''}">${yen(b)}</td></tr>`;
    }).join('');
    net += sum;
    const label = type === 'card' ? 'クレジットカード（未払い）' : TYPE_LABEL[type];
    return `<tr class="agroup"><th>${label}</th><th class="num ${sum < 0 ? 'exp' : ''}">${yen(sum)}</th></tr>${lines}`;
  }).join('');
  const html = `<table class="assets">${rows}<tr class="atotal"><th>純資産</th><th class="num">${yen(net)}</th></tr></table>
    <p class="hint">証券口座の評価額は「口座・照合」の「日付を指定して残高を記録」で証券口座を選び、その日の評価額（時価）を入れてください。銀行から証券口座への入金は振替として元本に加わります。</p>`;
  return { net, hasValue, html };
}

// ---------- ホーム ----------
// 期間のボタン：全期間 ＋ 取引のある月（新しい順。今月と選んでいる月は取引がなくても出す）
// 値は隠しinputに入れる（ホームは全期間＝'all'、ほかのタブは全期間＝空）
const MONTH_PICKERS = {
  dash: { box: '#dash-months', input: '#dash-month', all: 'all', render: () => renderers.dashboard() },
  list: { box: '#list-months', input: '#list-month', all: '', range: true, render: () => renderers.list() },
  transit: { box: '#transit-months', input: '#transit-month', all: '', render: () => renderers.transit() },
};
function drawMonths(key) {
  const P = MONTH_PICKERS[key], m = $(P.input).value;
  const months = [...new Set([thisMonth(), m, ...S.tx.map(t => t.date.slice(0, 7))])].filter(x => /^\d{4}-\d{2}$/.test(x)).sort().reverse();
  let html = `<button type="button" data-m="${P.all}" class="${m === P.all ? 'on' : ''}">全期間</button>`, yr = '';
  if (P.range) html += `<button type="button" data-m="range" class="${m === 'range' ? 'on' : ''}">期間を指定</button>`;
  for (const x of months) {
    if (x.slice(0, 4) !== yr) { yr = x.slice(0, 4); html += `<span class="yr">${yr}年</span>`; }
    html += `<button type="button" data-m="${x}" class="${x === m ? 'on' : ''}">${+x.slice(5)}月</button>`;
  }
  const box = $(P.box); box.innerHTML = html;
  // 選んだボタンが見えていないときだけ横に動かす（見えているときはボタンの位置を変えない）
  const on = $('.on', box), x = on ? on.offsetLeft - box.offsetLeft : 0;
  if (on && (x < box.scrollLeft || x + on.offsetWidth > box.scrollLeft + box.clientWidth)) box.scrollLeft = Math.max(0, x - 60);
}
for (const P of Object.values(MONTH_PICKERS)) $(P.box).addEventListener('click', e => {
  const b = e.target.closest('button[data-m]'); if (!b) return;
  if (b.dataset.m === 'range') initRange($(P.input).value);
  $(P.input).value = b.dataset.m; P.render();
});
// 取引一覧の「期間を指定」：最初に押したときは、見ていた月の1日〜末日（全期間なら今月1日〜今日）を入れておく
function initRange(m) {
  if ($('#list-from').value || $('#list-to').value) return;
  const isM = /^\d{4}-\d{2}$/.test(m), ym = isM ? m : thisMonth();
  $('#list-from').value = ym + '-01';
  $('#list-to').value = isM ? `${ym}-${new Date(+ym.slice(0, 4), +ym.slice(5), 0).getDate()}` : today();
}
// 選んでいる期間に入る日付か（開始日・終了日を含む。片方だけならその日以降・以前。前後が逆なら入れ替えて扱う）
function listPeriod() {
  const m = $('#list-month').value;
  if (m !== 'range') return d => !m || d.startsWith(m);
  let a = $('#list-from').value, b = $('#list-to').value;
  if (a && b && a > b) [a, b] = [b, a];
  return d => (!a || d >= a) && (!b || d <= b);
}
function rangeTitle() {
  const f = d => d ? `${+d.slice(0, 4)}/${+d.slice(5, 7)}/${+d.slice(8)}` : '';
  const [a, b] = [$('#list-from').value, $('#list-to').value], r = a && b && a > b ? [b, a] : [a, b];
  return a || b ? `${f(r[0])}〜${f(r[1])}分のご請求` : 'ご請求';
}
renderers.dashboard = () => {
  if (!$('#dash-month').value) $('#dash-month').value = thisMonth();
  const m = $('#dash-month').value, all = m === 'all';
  drawMonths('dash');
  const txs = all ? S.tx : S.tx.filter(t => t.date.startsWith(m));
  const inc = txs.filter(t => t.kind === 'income' && !isAdj(t)).reduce((s, t) => s + t.amount, 0);
  const exp = txs.filter(t => t.kind === 'expense' && !isAdj(t)).reduce((s, t) => s + t.amount, 0);
  const adj = txs.filter(isAdj).reduce((s, t) => s + (t.kind === 'income' ? t.amount : -t.amount), 0);
  const total = S.accounts.reduce((s, a) => s + balanceOf(a.id), 0);
  const val = assetSummary();
  $('#dash-summary').innerHTML = [
    ['収入', yen(inc), 'inc'], ['支出', yen(exp), 'exp'], ['収支', yen(inc - exp), inc - exp >= 0 ? 'inc' : 'exp'],
    [val.hasValue ? '純資産（証券は評価額）' : '純資産（全口座合計）', yen(val.net), ''], ['取引件数', txs.length + ' 件', ''],
  ].map(([l, v, c]) => `<div class="card"><div class="label">${l}</div><div class="value ${c}">${v}</div></div>`).join('');

  const alerts = [];
  const unc = S.tx.filter(t => t.category === '未分類').length;
  if (unc) alerts.push(`未分類の取引が <b>${unc}件</b> あります。<button class="link" data-goto="list-uncat">確認する</button>`);
  if (adj) alerts.push(`${all ? '全期間で' : 'この月は'}残高調整（帳簿と実際の残高の差）が <b>${adj > 0 ? '+' : ''}${yen(adj)}</b> あります（支出・収入には含めていません。原因の取引が分かれば登録し、調整を削除してください。調整は取引一覧の入力元で「照合（残高調整）」を選ぶと表示されます）。`);
  for (const a of S.accounts) {
    const r = reconsOf(a.id).at(-1);
    if (a.type === 'invest') continue; // 証券口座の差は評価損益（資産サマリーに表示）
    if (!r) alerts.push(`「${esc(a.name)}」はまだ残高照合していません。`);
    else if (r.actual !== r.book && !['open', 'done'].includes(r.gap?.st)) alerts.push(`「${esc(a.name)}」の前回照合（${r.date}）で ${yen(r.actual - r.book)} のズレがありました。`);
  }
  for (const { id, r } of gapList('open')) {
    const now = gapNow(id, r);
    alerts.push(`「${esc(acctName(id))}」に原因不明の差異 <b>${signed(r.gap.d)}</b>（${r.date}）の記録があります。${now === 0 ? 'いまは差額がなくなっています。' : now !== r.gap.d ? `残りは ${signed(now)} です。` : ''}`);
  }
  $('#dash-alerts').innerHTML = alerts.length
    ? `<div class="alert warn">${alerts.join('<br>')}　<button class="link" data-goto="accounts">残高照合へ</button></div>`
    : '<div class="alert okbox">すべての口座が照合済みで、ズレはありません。</div>';

  $('#dash-assets').innerHTML = val.html;
  $('#dash-accounts').innerHTML = `<table>${S.accounts.map(a => {
    const b = balanceOf(a.id);
    return `<tr><td>${esc(a.name)}<span class="badge">${TYPE_LABEL[a.type] || ''}</span></td><td class="num ${b < 0 ? 'exp' : ''}">${yen(b)}</td></tr>`;
  }).join('')}<tr><th>合計</th><th class="num">${yen(total)}</th></tr></table>`;

  const byCat = {};
  txs.filter(t => t.kind === 'expense' && !isAdj(t)).forEach(t => byCat[t.category] = (byCat[t.category] || 0) + t.amount);
  const ents = Object.entries(byCat).sort((a, b) => b[1] - a[1]);
  const max = ents[0]?.[1] || 1;
  $('#dash-cats').innerHTML = ents.length ? ents.map(([c, v]) =>
    `<div class="bar"><span>${esc(c)}</span><div class="track"><div class="fill" style="width:${(v / max * 100).toFixed(1)}%"></div></div><span class="num">${yen(v)}</span></div>`).join('')
    : `<p class="muted">${all ? '' : 'この月の'}支出はまだありません。</p>`;
  $('#dash-src').innerHTML = srcTable(txs, { link: true });
};
$('#dash-src').addEventListener('click', e => {
  const tr = e.target.closest('tr[data-src]'); if (!tr) return;
  const dm = $('#dash-month').value || thisMonth();
  $('#list-month').value = dm === 'all' ? '' : dm;
  $('#list-account').value = ''; $('#list-cat').value = ''; $('#list-q').value = '';
  show('list'); $('#list-src').value = tr.dataset.src; renderers.list();
});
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
// 請求の状況：ゲストページを作ったとき、含めた取引に billedAt（作成日）と billedTitle（ページの題名）を記録する
let listBill = ''; // '' 全取引 / 'unbilled' 未請求 / 'billed' 請求済
let listPage = ''; // 請求済タブで、1つのゲストページ（billedId）の取引だけを表示
// ゲストページ（＝一緒に請求した取引のまとまり）の一覧。取引の billedId でまとめる（同期した端末でも同じになる）
function billPages() {
  const m = new Map();
  for (const t of S.tx) if (t.billedAt) {
    const id = t.billedId || `old:${t.billedAt}:${t.billedTitle || ''}`;
    const p = m.get(id) || { id, at: t.billedAt, title: t.billedTitle || '', tx: [] };
    p.tx.push(t); m.set(id, p);
  }
  return [...m.values()].sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
}
const pageOf = t => t.billedId || `old:${t.billedAt}:${t.billedTitle || ''}`;
const billable = t => (t.kind === 'expense' || t.kind === 'income') && !isAdj(t);
// 自己負担：請求しないと決めた取引（取引の selfPay）。未請求からここへ移す
const billIs = (t, b) => !b || (billable(t) && (b === 'billed' ? !!t.billedAt : b === 'self' ? !t.billedAt && !!t.selfPay : !t.billedAt && !t.selfPay));
renderers.list = () => {
  drawMonths('list');
  const aSel = $('#list-account'), cSel = $('#list-cat'), sSel = $('#list-src');
  const aVal = aSel.value, cVal = cSel.value, sVal = sSel.value;
  sSel.innerHTML = '<option value="">（すべて）</option>' + [...Object.entries(SOURCE), ['receipt+pdf', 'レシート＋PDF']].map(([k, v]) => `<option value="${k}" ${k === sVal ? 'selected' : ''}>${esc(k === 'adjust' ? '照合（残高調整）' : v)}</option>`).join('');
  sSel.value = sVal;
  aSel.innerHTML = acctOptions(aVal, { blank: true });
  const cats = [...new Set([...S.cats.expense, ...S.cats.income, ADJUST_CAT])];
  cSel.innerHTML = '<option value="">（すべて）</option><option value="__transfer">（振替）</option>' + cats.map(c => `<option ${c === cVal ? 'selected' : ''}>${esc(c)}</option>`).join('');
  cSel.value = cVal;
  const inPeriod = listPeriod(), q = $('#list-q').value.trim().toLowerCase();
  $('#list-range').hidden = $('#list-month').value !== 'range';
  // 残高調整は一覧に出さない（入力元「照合（残高調整）」かカテゴリ「残高調整」を選んだときだけ表示）
  const showAdj = sVal === 'adjust' || cVal === ADJUST_CAT;
  const base = S.tx.filter(t =>
    (showAdj || !isAdj(t)) &&
    inPeriod(t.date) &&
    (!aVal || t.accountId === aVal || t.toAccountId === aVal) &&
    (!cVal || (cVal === '__transfer' ? t.kind === 'transfer' : t.category === cVal)) &&
    (!sVal || srcIs(t, sVal)) &&
    (!q || `${t.payee} ${t.memo} ${t.transit?.from ?? ''} ${t.transit?.to ?? ''}`.toLowerCase().includes(q))
  ).sort((a, b) => b.date.localeCompare(a.date) || normTime(b.time).localeCompare(normTime(a.time)) || b.createdAt - a.createdAt);
  const cnt = { ok: 0, edited: 0, tamper: 0, none: 0 }, merged = base.filter(t => t.source === 'paypay' && t.fileId).length;
  for (const t of base) cnt[sealState(t) || 'none']++;
  const chip = (k, txt) => `<button type="button" class="tsf ts-${TS_KIND[k].cls}${listTsFilter === k ? ' on' : ''}" data-tsf="${k}" ${cnt[k] ? '' : 'disabled'}>${txt} <b>${cnt[k]}</b></button>`;
  $('#list-ts').innerHTML = `<span class="tsbar-title">決済時刻の確定状況</span>`
    + chip('ok', '🔒 確定') + `<span class="muted small">（うちPayPay＋レシートを1件にまとめた支払い ${merged}件）</span>`
    + chip('edited', '✎ 修正あり') + chip('tamper', '⚠ 要確認') + chip('none', '未確定')
    + (listTsFilter ? '<button type="button" class="link" data-tsf="">絞り込みを解除</button>' : '');
  // 請求タブの件数（ほかの絞り込みを掛けた後）
  $$('#list-bill button').forEach(b => {
    b.classList.toggle('on', b.dataset.bill === listBill); b.setAttribute('aria-selected', b.dataset.bill === listBill);
    const n = b.dataset.bill ? base.filter(t => billIs(t, b.dataset.bill)).length : base.length;
    b.innerHTML = `${{ '': '全取引', unbilled: '未請求', self: '自己負担', billed: '請求済' }[b.dataset.bill]}<b>${n}</b>`;
  });
  if (listBill !== 'billed') listPage = '';
  const rows = (listTsFilter ? base.filter(t => (sealState(t) || 'none') === listTsFilter) : base).filter(t => billIs(t, listBill) && (!listPage || (t.billedAt && pageOf(t) === listPage)));
  drawBillPages();
  const inc = rows.filter(t => t.kind === 'income' && !isAdj(t)).reduce((s, t) => s + t.amount, 0);
  const exp = rows.filter(t => t.kind === 'expense' && !isAdj(t)).reduce((s, t) => s + t.amount, 0);
  const adj = rows.filter(isAdj).reduce((s, t) => s + (t.kind === 'income' ? t.amount : -t.amount), 0);
  $('#list-total').innerHTML = `${rows.length}件　収入 <span class="inc">${yen(inc)}</span>　支出 <span class="exp">${yen(exp)}</span>${adj ? `　<span class="muted">残高調整 ${adj > 0 ? '+' : ''}${yen(adj)}（収支に含めない）</span>` : ''}`;
  $('#list-src-sum .tablewrap').innerHTML = srcTable(rows);
  listRows = rows;
  const allOn = rows.length > 0 && rows.every(t => !listUnchecked.has(t.id));
  $('#list-table').innerHTML = `<tr><th class="c-chk"><input type="checkbox" id="list-chk-all" ${allOn ? 'checked' : ''} title="すべて選択・解除" aria-label="すべて選択"></th><th>日付</th><th>種別</th><th>口座</th><th>カテゴリ</th><th>内容</th><th class="num">金額</th><th></th><th></th></tr>` +
    rows.map(t => {
      const sign = t.kind === 'income' ? '+' : t.kind === 'expense' ? '-' : '';
      const cls = isAdj(t) || t.kind === 'transfer' ? 'muted' : t.kind === 'income' ? 'inc' : 'exp';
      const ac = t.kind === 'transfer' ? `${esc(acctName(t.accountId))} → ${esc(acctName(t.toAccountId))}` : esc(acctName(t.accountId));
      const desc = [t.payee, t.transit && (t.transit.from || t.transit.to) ? `${t.transit.from}→${t.transit.to}` : '', t.memo].filter(Boolean).map(esc).join(' / ');
      return `<tr class="txrow${listUnchecked.has(t.id) ? '' : ' on'}" data-id="${t.id}"><td class="c-chk"><input type="checkbox" class="txchk" data-id="${t.id}" ${listUnchecked.has(t.id) ? '' : 'checked'} aria-label="請求に含める"></td><td class="c-date">${t.date}${normTime(t.time) ? ` <span class="muted">${normTime(t.time)}</span>` : ''}<br>${tsInfo(t).html}</td><td class="c-kind" data-meta="　${esc(acctName(t.accountId))}${t.category ? ' / ' + esc(t.category) : ''}">${isAdj(t) ? '残高調整' : KIND[t.kind]}<span class="badge">${SOURCE[t.source] || ''}</span>${t.billedAt ? `<span class="badge billed" title="${esc(t.billedTitle || '')}">請求済 ${esc(t.billedAt.slice(5).replace('-', '/'))}</span>` : t.selfPay && billable(t) ? '<span class="badge self">自己負担</span>' : ''}</td>
        <td class="c-acct">${ac}</td><td class="c-cat">${esc(t.category || '')}</td><td class="c-desc">${desc || '<span class="muted">（内容なし）</span>'}</td><td class="num c-amt ${cls}">${sign}${yen(t.amount)}</td>
        <td class="c-file">${t.fileId ? `<button class="link" data-file="${t.fileId}" title="添付を表示">📎</button>` : ''}</td>
        <td class="c-ops"><button class="small secondary" data-edit="${t.id}">編集</button> <button class="small secondary" data-del="${t.id}">削除</button></td></tr>`;
    }).join('');
  updateListSel();
};
// チェックした取引の請求額：支出の合計 − 収入の合計（振替は含めない）
function billOf(list) {
  return list.reduce((s, t) => s + (isAdj(t) ? 0 : t.kind === 'expense' ? t.amount : t.kind === 'income' ? -t.amount : 0), 0);
}
function listSelected() { return listRows.filter(t => !listUnchecked.has(t.id)); }
// 食費（スターバックス以外）：カテゴリが食費の支出で、店名・メモ・支払い口座がスターバックスでないもの
const SBUX = /スターバックス|スタバ|starbucks/i;
const isFoodNotSbux = t => t.kind === 'expense' && !isAdj(t) && t.category === '食費'
  && !SBUX.test(`${t.payee || ''} ${t.memo || ''} ${acctName(t.accountId)}`);
// チェックの状態を画面に反映（行の色・チェックボックス）
function syncListChecks() {
  $$('#list-table tr.txrow').forEach(tr => { const on = !listUnchecked.has(tr.dataset.id); tr.classList.toggle('on', on); const c = $('.txchk', tr); if (c) c.checked = on; });
  updateListSel();
}
function updateListSel() {
  const sel = listSelected(), billable = sel.filter(t => t.kind !== 'transfer' && !isAdj(t));
  const bill = billOf(sel);
  $('#list-sel').innerHTML = `<span class="sel-t">チェック ${sel.length}件　請求対象 <b>${yen(bill)}</b> <span class="muted">（支出 − 収入。振替は含めません）</span></span>
    <button id="list-chk-food" class="small secondary" ${listRows.some(isFoodNotSbux) ? '' : 'disabled'} title="カテゴリが食費の支出のうち、スターバックス以外だけにチェックを付けます">食費だけ（スタバ以外）</button>
    <button id="guest-new" class="small" ${billable.length && bill > 0 ? '' : 'disabled'}>ゲストページを作成</button>
    ${listBill === 'unbilled' ? `<button id="list-mark-self" class="small secondary" ${billable.length ? '' : 'disabled'} title="請求しない取引を「自己負担」タブに移します">自己負担にする</button>` : ''}
    ${listBill === 'self' ? `<button id="list-unself" class="small secondary" ${billable.length ? '' : 'disabled'}>未請求に戻す</button>` : ''}
    ${listBill === 'unbilled' ? `<button id="list-mark-billed" class="small secondary" ${billable.length ? '' : 'disabled'} title="ゲストページを使わずに請求した分などを、請求済として記録します">請求済にする</button>` : ''}
    ${listBill === 'billed' ? `<button id="list-mark-unbilled" class="small secondary" ${sel.length ? '' : 'disabled'}>未請求に戻す</button>` : ''}`;
  const all = $('#list-chk-all');
  if (all) { const on = sel.length; all.checked = on === listRows.length && on > 0; all.indeterminate = on > 0 && on < listRows.length; }
}
$('#list-table').addEventListener('change', e => {
  if (e.target.classList.contains('txchk')) {
    if (e.target.checked) listUnchecked.delete(e.target.dataset.id); else listUnchecked.add(e.target.dataset.id);
    syncListChecks();
  }
  if (e.target.id === 'list-chk-all') {
    listRows.forEach(t => e.target.checked ? listUnchecked.delete(t.id) : listUnchecked.add(t.id));
    syncListChecks();
  }
});
// Gmailのように、行のどこをタップしてもチェックを切り替える（ボタン・リンク・チェックボックス自体は除く）
$('#list-table').addEventListener('click', e => {
  const tr = e.target.closest('tr.txrow');
  if (!tr || e.target.closest('button, a, input, select, label')) return;
  if (getSelection()?.toString()) return; // 文字を選択したときは切り替えない
  const id = tr.dataset.id;
  if (listUnchecked.has(id)) listUnchecked.delete(id); else listUnchecked.add(id);
  syncListChecks();
});
$('#list-bill').addEventListener('click', e => {
  const b = e.target.closest('button[data-bill]'); if (!b) return;
  listBill = b.dataset.bill; renderers.list();
});
// 請求済タブの上：作ったゲストページの一覧（作成日・題名・件数・金額、取引の表示、リンク、取り消し）
async function drawBillPages() {
  const box = $('#list-pages');
  if (listBill !== 'billed') { box.hidden = true; return; }
  const pages = billPages(), links = await DB.getMeta('guestPages', {});
  box.hidden = false;
  box.innerHTML = `<h3>作ったゲストページ（${pages.length}件）${listPage ? ' <button type="button" class="link" data-pg-all>すべての請求済を表示</button>' : ''}</h3>`
    + (pages.length ? pages.map(p => `<div class="pg${p.id === listPage ? ' on' : ''}">
      <span class="pg-t">${esc(p.at.replace(/-/g, '/'))}　${esc(p.title || '（題名なし）')}　<span class="muted">${p.tx.length}件 ${yen(billOf(p.tx))}${links[p.id]?.amount ? ` → 請求額 ${yen(links[p.id].amount)}` : ''}</span></span>
      <span class="pg-b"><button type="button" class="small secondary" data-pg-show="${esc(p.id)}">取引を表示</button>
      ${links[p.id]?.url ? `<a class="btn small secondary" href="${esc(links[p.id].url)}" target="_blank" rel="noopener">ページを開く</a>` : ''}
      <button type="button" class="small danger" data-pg-undo="${esc(p.id)}">取り消す</button></span></div>`).join('')
      : '<p class="muted small">まだありません。取引にチェックを付けて「ゲストページを作成」すると、ここに作った日ごとに記録されます。</p>');
}
$('#list-pages').addEventListener('click', async e => {
  const b = e.target.closest('button'); if (!b) return;
  if (b.dataset.pgShow !== undefined) { listPage = listPage === b.dataset.pgShow ? '' : b.dataset.pgShow; return renderers.list(); }
  if (b.dataset.pgAll !== undefined) { listPage = ''; return renderers.list(); }
  if (b.dataset.pgUndo !== undefined) {
    const p = billPages().find(x => x.id === b.dataset.pgUndo); if (!p) return;
    if (!confirm(`${p.at.replace(/-/g, '/')}「${p.title || '（題名なし）'}」を取り消し、含めた ${p.tx.length}件（${yen(billOf(p.tx))}）を未請求に戻しますか？\n\n※相手に送ったリンクはそのまま開けます（ページの中身はリンク自体に入っているため、こちらからは消せません）。`)) return;
    for (const t of p.tx) { delete t.billedAt; delete t.billedTitle; delete t.billedId; await saveTx(t); }
    const links = await DB.getMeta('guestPages', {}); links[p.id] = { del: true, at: Date.now() }; await DB.setMeta('guestPages', links); // 取り消しも同期で伝える
    if (listPage === p.id) listPage = '';
    toast(`取り消しました：${p.tx.length}件を未請求に戻しました`);
    renderers.list();
  }
});
// 未請求 ⇄ 自己負担
$('#list-sel').addEventListener('click', async e => {
  const on = e.target.id === 'list-mark-self', off = e.target.id === 'list-unself';
  if (!on && !off) return;
  const list = listSelected().filter(t => billIs(t, on ? 'unbilled' : 'self'));
  if (!list.length) return;
  if (!confirm(`チェックした ${list.length}件（${yen(billOf(list))}）を${on ? '自己負担' : '未請求'}にしますか？`)) return;
  for (const t of list) { if (on) t.selfPay = true; else delete t.selfPay; await saveTx(t); }
  toast(`${list.length}件を${on ? '自己負担' : '未請求'}にしました`);
  renderers.list();
});
// チェックした取引の請求済・未請求を手で切り替える（ゲストページを作る前に請求した分など）
$('#list-sel').addEventListener('click', async e => {
  const on = e.target.id === 'list-mark-billed', off = e.target.id === 'list-mark-unbilled';
  if (!on && !off) return;
  const list = listSelected().filter(t => billable(t) && (on ? !t.billedAt : t.billedAt));
  if (!list.length) return;
  if (!confirm(`チェックした ${list.length}件（${yen(billOf(list))}）を${on ? '請求済' : '未請求'}にしますか？`)) return;
  const pid = 'm' + uid();
  for (const t of list) {
    if (on) { t.billedAt = today(); t.billedTitle = '手動で請求済にした'; t.billedId = pid; delete t.selfPay; } else { delete t.billedAt; delete t.billedTitle; delete t.billedId; }
    await saveTx(t);
  }
  toast(`${list.length}件を${on ? '請求済' : '未請求'}にしました`);
  renderers.list();
});
$('#list-sel').addEventListener('click', e => {
  if (e.target.id !== 'list-chk-food') return;
  let n = 0;
  listRows.forEach(t => { if (isFoodNotSbux(t)) { listUnchecked.delete(t.id); n++; } else listUnchecked.add(t.id); });
  syncListChecks();
  toast(`食費（スターバックス以外）${n}件にチェックを付けました`);
});
['#list-month', '#list-from', '#list-to', '#list-account', '#list-cat', '#list-src'].forEach(s => $(s).addEventListener('change', renderers.list));
$('#list-q').addEventListener('input', renderers.list);
$('#list-add-manual').addEventListener('click', openManual);
$('#list-add-transfer').addEventListener('click', openTransfer);
$('#list-add-cardpay').addEventListener('click', openCardPay);
$('#list-add-charge').addEventListener('click', openCharge);
$('#list-ts').addEventListener('click', e => {
  const b = e.target.closest('[data-tsf]'); if (!b) return;
  listTsFilter = listTsFilter === b.dataset.tsf ? '' : b.dataset.tsf; renderers.list();
});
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
const PCT_OPTS = sel => [100, 90, 80, 70, 60, 50, 40, 30, 20, 10].map(v => `<option value="${v}"${v === sel ? ' selected' : ''}>${v === 100 ? '全額' : v + '%'}</option>`).join('');
// 買い物ごとの請求額：金額 × 割合（収入はマイナス）。1円未満は切り上げ
const lineBill = (t, pct) => { const a = t.kind === 'income' ? -t.amount : t.amount; return pct >= 100 ? a : Math.ceil(a * pct / 100); };
// 交通費の区間（「東京→千葉」）。駅名が無ければ空文字
const routeOf = t => [t.transit?.from, t.transit?.to].map(x => String(x || '').trim()).filter(Boolean).join('→');
const Guest = {
  items: [], total: 0, billed: 0, pcts: new Map(), touched: false,
  open() {
    this.items = listSelected().filter(t => t.kind !== 'transfer' && !isAdj(t))
      .sort((a, b) => a.date.localeCompare(b.date) || normTime(a.time).localeCompare(normTime(b.time)));
    this.total = billOf(this.items); this.touched = false;
    const f = $('#guest-form'), m = $('#list-month').value;
    f.reset();
    f.title.value = m === 'range' ? rangeTitle() : m ? `${m.slice(0, 4)}年${+m.slice(5)}月分のご請求` : 'ご請求';
    f.split.value = 1;
    this.pcts = new Map(this.items.map(t => [t.id, 100]));
    $('#guest-pct-all').innerHTML = '<option value="">—</option>' + PCT_OPTS(-1);
    $('#guest-lines').innerHTML = this.items.map(t => `<div class="gline" data-id="${t.id}">
      <span class="gl-d">${esc(t.date.slice(5).replace('-', '/'))}</span>
      <span class="gl-p">${esc([t.payee, routeOf(t)].filter(Boolean).join(' ') || '（内容なし）')}</span>
      <span class="num gl-a">${t.kind === 'income' ? '−' : ''}${yen(t.amount)}</span>
      <select class="gl-pct" aria-label="請求割合">${PCT_OPTS(100)}</select>
      <span class="num gl-b"></span></div>`).join('');
    this.recalc();
    $('#guest-result').hidden = true;
    // レシート画像はGoogleドライブ経由で見せるので、同期を設定している場合だけ選べる
    const withFile = this.items.some(t => t.fileId);
    f.showReceipt.disabled = true; f.showReceipt.checked = false;
    $('#guest-img-hint').textContent = withFile ? '確認中…' : '（レシートが添付された取引はありません）';
    if (withFile) Sync.enabled().then(async on => {
      const c = await Sync.cfg();
      if (on && c?.clientId) { Drive.setClient(c.clientId); Drive.preload(); }
      f.showReceipt.disabled = !on; f.showReceipt.checked = on;
      $('#guest-img-hint').textContent = on
        ? 'あなたのGoogleドライブの専用フォルダに保存し、リンクを知っている人が見られる形で共有します'
        : 'Googleドライブ同期を設定すると載せられます';
    });
    $('#guest-dlg').showModal();
  },
  // 共有用に画像を小さくする（PDFはそのまま）
  async shrinkForShare(file) {
    if (file.type === 'application/pdf' || !/^image\//.test(file.type || 'image/')) return file.blob;
    const img = await createImageBitmap(file.blob);
    const k = Math.min(1, 1600 / Math.max(img.width, img.height));
    const c = document.createElement('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
    c.getContext('2d').drawImage(img, 0, 0, c.width, c.height); img.close?.();
    return new Promise(r => c.toBlob(r, 'image/jpeg', 0.8));
  },
  // チェックした取引のレシート画像を共有フォルダに置く。戻り値：{ 端末内のファイルID: ドライブのファイルID }
  async shareReceipts(btn) {
    const targets = [...new Map(this.items.filter(t => t.fileId).map(t => [t.fileId, t])).values()];
    const map = await DB.getMeta('guestShared', {}), out = {};
    let folder = null;
    for (let i = 0; i < targets.length; i++) {
      const t = targets[i];
      btn.textContent = `レシート画像を準備中… ${i + 1}/${targets.length}`;
      if (map[t.fileId] && await Drive.sharedExists(map[t.fileId])) { out[t.fileId] = map[t.fileId]; continue; } // 共有済みなら使い回す
      const file = await DB.get('files', t.fileId) || await Sync.fetchAttachment(t.fileId);
      if (!file) continue;
      const blob = await this.shrinkForShare(file);
      folder ||= await Drive.guestFolder();
      const ext = blob.type === 'application/pdf' ? 'pdf' : 'jpg';
      map[t.fileId] = await Drive.shareFile(`レシート_${t.date}_${(t.payee || '').slice(0, 30)}.${ext}`, blob, folder);
      out[t.fileId] = map[t.fileId];
      await DB.setMeta('guestShared', map);
    }
    return out;
  },
  // 以前に解析した取引には「ざっくり品名」が無いので、自宅PCのAIが使えればまとめて作って保存する
  async fillGenres(btn) {
    const todo = this.items.filter(t => t.items?.some(i => i.name && !i.genre));
    if (!todo.length || !AI.configured()) return;
    // 品名だけだと紛らわしい（「ジャンプ」など）ので、買った店も添えて聞く
    const key = (t, i) => t.payee ? `${i.name}（${t.payee}）` : i.name;
    const names = [...new Set(todo.flatMap(t => t.items.filter(i => i.name && !i.genre).map(i => key(t, i))))];
    btn.textContent = `品名をまとめています…（${names.length}件）`;
    let map;
    try { const g = await AI.genres(names); map = new Map(names.map((n, k) => [n, g[k]])); }
    catch (err) { console.warn('genres', err); return; } // 使えなければ元の品名のまま載せる
    for (const t of todo) {
      t.items = t.items.map(i => (i.name && !i.genre && map.get(key(t, i)) ? { ...i, genre: map.get(key(t, i)) } : i));
      await saveTx(t);
    }
  },
  recalc() {
    const f = $('#guest-form'), n = Math.max(1, Math.min(99, parseInt(f.split.value, 10) || 1));
    this.billed = 0;
    for (const t of this.items) {
      const pct = this.pcts.get(t.id) ?? 100, b = lineBill(t, pct);
      this.billed += b;
      const row = $(`#guest-lines .gline[data-id="${t.id}"]`);
      if (row) { row.classList.toggle('part', pct < 100); $('.gl-b', row).textContent = pct < 100 ? '→ ' + yen(b) : ''; }
    }
    const part = this.items.some(t => (this.pcts.get(t.id) ?? 100) < 100);
    $('#guest-summary').innerHTML = `<span class="nowrap">チェックした ${this.items.length}件</span><span class="nowrap">（${esc(this.items[0]?.date)} 〜 ${esc(this.items.at(-1)?.date)}）</span>　<span class="nowrap">合計 ${yen(this.total)}</span>`
      + (part ? `　<span class="nowrap"><b>請求対象 ${yen(this.billed)}</b></span>` : '');
    if (!this.touched) f.amount.value = Math.ceil(this.billed / n).toLocaleString('ja-JP'); // 人数で割り切れない端数は切り上げ
  },
  async create() {
    const f = $('#guest-form');
    const amount = Parsers.parseYen(f.amount.value);
    if (amount == null || amount <= 0) return toast('請求金額を正しく入力してください');
    const n = Math.max(1, Math.min(99, parseInt(f.split.value, 10) || 1));
    let shared = {};
    const btn = $('#guest-form button[type=submit]'); btn.disabled = true;
    try {
      if (f.showItems.checked) await this.fillGenres(btn);
      if (f.showReceipt.checked && !f.showReceipt.disabled) shared = await this.shareReceipts(btn);
    } catch (err) { console.error(err); return toast(err.message); }
    finally { btn.disabled = false; btn.textContent = 'ページを作成'; }
    const data = {
      v: 1, title: f.title.value.trim() || 'ご請求', to: f.to.value.trim(), from: f.from.value.trim(), msg: f.msg.value.trim(),
      issued: today(), split: n, total: this.total, billed: this.billed, amount,
      items: this.items.map(t => ({
        d: t.date, t: normTime(t.time), p: t.payee || '',
        s: f.showRoute.checked && routeOf(t) || undefined, // 交通費の区間（駅名）
        c: f.showCat.checked ? (t.category || '') : '', m: f.showMemo.checked ? (t.memo || '') : '',
        a: t.kind === 'income' ? -t.amount : t.amount,
        n: f.showItems.checked && t.items?.some(i => i.name) ? [...new Set(t.items.filter(i => i.name).map(i => (i.genre || i.name).trim()))] : undefined, // ざっくり品名（重複なし）
        r: shared[t.fileId] || undefined,
        q: (this.pcts.get(t.id) ?? 100) < 100 ? this.pcts.get(t.id) : undefined, // 請求割合（一部だけ請求する買い物）
      })),
    };
    const url = new URL('guest.html', location.href).href.split('#')[0] + '#' + await packGuest(data);
    // 含めた取引を請求済として記録（取引一覧の「請求済」タブに出る）
    const pid = 'g' + uid();
    for (const t of this.items) { t.billedAt = data.issued; t.billedTitle = data.title; t.billedId = pid; delete t.selfPay; await saveTx(t); }
    // リンクと請求額を控える（「請求済」タブの「ページを開く」用。Googleドライブ同期でほかの端末にも届く）
    const links = await DB.getMeta('guestPages', {}); links[pid] = { url, amount, at: Date.now() }; await DB.setMeta('guestPages', links); // 同期でほかの端末にも届く
    renderers.list();
    $('#guest-url').value = url;
    $('#guest-open').href = url;
    $('#guest-share').hidden = !navigator.share;
    $('#guest-result').hidden = false;
    $('#guest-url').scrollIntoView({ block: 'nearest' });
  },
};
document.addEventListener('click', e => {
  if (e.target.id !== 'guest-new') return;
  const self = listSelected().filter(t => !t.billedAt && t.selfPay && billable(t));
  if (self.length && !confirm(`チェックした中に、自己負担にした取引が ${self.length}件（${yen(billOf(self))}）あります。\n外す場合は「キャンセル」を押して「未請求」タブから選んでください。\nこのまま含めますか？`)) return;
  const dup = listSelected().filter(t => t.billedAt && billable(t));
  if (dup.length && !confirm(`チェックした中に、請求済の取引が ${dup.length}件あります（${[...new Set(dup.map(t => `${t.billedAt.replace(/-/g, '/')}「${t.billedTitle || ''}」`))].join('、')}）。\n二重に請求しないよう、外す場合は「キャンセル」を押して「未請求」タブから選んでください。\nこのまま含めますか？（含めた取引は新しいページの請求済に移ります）`)) return;
  Guest.open();
});
$('#guest-form').addEventListener('submit', e => {
  e.preventDefault();
  const f = e.target;
  // 共有の許可がまだなら、押した直後にGoogleの許可画面を出す（待ち処理の後だとブラウザに止められる）
  if (f.showReceipt.checked && !f.showReceipt.disabled && !Drive.canShare()) {
    if (Drive.usesRedirect()) toast('Googleの許可画面に移動します。戻ったら、もう一度ゲストページを作成してください');
    Drive.signIn(false, true).then(() => Guest.create(), err => toast(err.message));
    return;
  }
  Guest.create();
});
// 共有したレシート画像をまとめて削除（作成済みのゲストページでは画像が表示されなくなる）
$('#guest-unshare').addEventListener('click', async () => {
  const c = await Sync.cfg();
  if (!c?.clientId) return toast('Googleドライブ同期が設定されていません');
  if (!confirm('ゲストページ用に共有したレシート画像を、Googleドライブからすべて削除します。\n作成済みのゲストページでは画像が表示されなくなります（品名・金額は残ります）。よろしいですか？')) return;
  Drive.setClient(c.clientId);
  try {
    if (!Drive.canShare()) await Drive.signIn(false, true);
    const n = await Drive.removeAllShared();
    await DB.setMeta('guestShared', {});
    toast(n ? '共有していたレシート画像を削除しました' : '共有中のレシート画像はありません');
  } catch (err) { toast(err.message); }
});
$('#guest-form').split.addEventListener('input', () => Guest.recalc());
$('#guest-form').addEventListener('change', e => {
  if (e.target.classList.contains('gl-pct')) {
    Guest.pcts.set(e.target.closest('.gline').dataset.id, +e.target.value);
    $('#guest-pct-all').value = '';
  } else if (e.target.id === 'guest-pct-all') {
    if (!e.target.value) return;
    $$('#guest-lines .gl-pct').forEach(s => { s.value = e.target.value; Guest.pcts.set(s.closest('.gline').dataset.id, +e.target.value); });
  } else return;
  Guest.touched = false; Guest.recalc();
});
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
// 取引一覧の「＋ 手入力」：支出・収入・振替を手で入力。前回手入力した口座を最初に選ぶ
function openManual() {
  const last = S.tx.filter(t => t.source === 'manual' && t.kind !== 'transfer' && acct(t.accountId)).sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))[0];
  openEntry({ kind: 'expense', date: today(), time: '', accountId: last?.accountId || 'a_cash', category: '未分類', source: 'manual' }, { manual: true });
}
// 資金の振替（口座間の移動）
function openTransfer() {
  openEntry({ kind: 'transfer', date: today(), time: '', accountId: firstOfType('bank', 'a_bank'), toAccountId: acct('a_paypay') ? 'a_paypay' : firstOfType('emoney'), source: 'manual' }, { transferOnly: true });
}
// 電子マネーへのチャージ＝銀行・カード・現金などから電子マネーへの振替。前回チャージした組み合わせを最初に選ぶ
const CHARGE = 'チャージ';
function openCharge() {
  const last = S.tx.filter(t => t.kind === 'transfer' && acct(t.toAccountId)?.type === 'emoney' && acct(t.accountId)).sort((a, b) => b.date.localeCompare(a.date) || (b.createdAt || 0) - (a.createdAt || 0))[0];
  openEntry({ kind: 'transfer', date: today(), time: '', accountId: last?.accountId || firstOfType('bank', 'a_cash'), toAccountId: last?.toAccountId || firstOfType('emoney'), payee: CHARGE, source: 'manual' }, { transferOnly: true, charge: true });
}
// クレジットカードの引き落とし＝銀行口座からカードへの振替（カードの支出は利用時に計上済みなので、二重に支出にしない）
const CARD_PAY = 'クレジットカード引き落とし';
function openCardPay() {
  const card = firstOfType('card');
  if (!acct(card) || acct(card).type !== 'card') return toast('「口座・照合」でクレジットカードの口座を追加してください');
  // 前回このカードを引き落とした銀行口座を最初に選ぶ
  const last = S.tx.filter(t => t.kind === 'transfer' && acct(t.toAccountId)?.type === 'card' && t.payee === CARD_PAY).sort((a, b) => b.date.localeCompare(a.date))[0];
  openEntry({ kind: 'transfer', date: today(), time: '', accountId: last?.accountId && acct(last.accountId) ? last.accountId : firstOfType('bank', 'a_cash'), toAccountId: last?.toAccountId && acct(last.toAccountId) ? last.toAccountId : card, payee: CARD_PAY, source: 'manual' }, { transferOnly: true, cardPay: true });
}
function openEntry(tx, { transferOnly = false, cardPay = false, charge = false, manual = false } = {}) {
  const editing = !!tx?.id, back = editing || transferOnly || manual; // 登録・キャンセル後に取引一覧へ戻る
  $('#entry-title').textContent = editing ? '取引を編集' : charge ? 'チャージを追加' : transferOnly ? '資金の振替を追加' : '取引を追加';
  const base = tx || { kind: 'expense', date: today(), accountId: 'a_cash', category: '未分類', source: 'manual' };
  const f = txForm(base, {
    submitLabel: editing ? '保存' : '登録', withFile: !transferOnly && (!editing || !tx.fileId),
    onCancel: back ? () => show('list') : null,
    onSubmit: async (t, file, form) => {
      if (transferOnly) t.kind = 'transfer';
      if (!editing && sameTx(t).length && !form.dataset.confirmed) {
        form.dataset.confirmed = '1';
        return form.setWarn(`同じ日付・金額の${KIND[t.kind]}が既に${sameTx(t).length}件あります（PayPay・Suicaの履歴で取り込み済みかもしれません）。二重登録でなければもう一度「登録」を押してください。`);
      }
      if (file) {
        const buf = await file.arrayBuffer();
        t.fileId = await storeFile(file, buf, await sha256(buf));
      }
      await saveTx(t); refreshPayeeList();
      toast(editing ? '保存しました' : charge ? `チャージを登録しました：${acctName(t.accountId)} → ${acctName(t.toAccountId)} ${yen(t.amount)}` : cardPay ? `引き落としを登録しました：${acctName(t.accountId)} → ${acctName(t.toAccountId)} ${yen(t.amount)}` : transferOnly ? `振替を登録しました：${acctName(t.accountId)} → ${acctName(t.toAccountId)} ${yen(t.amount)}` : `登録しました：${yen(t.amount)}`);
      if (back) { if ($('#list-month').value !== 'range' || !listPeriod()(t.date)) $('#list-month').value = t.date.slice(0, 7); show('list'); } else openEntry({ ...base, kind: t.kind, accountId: t.accountId, date: t.date, category: '未分類', source: 'manual' });
    },
  });
  $('#entry-form').replaceWith(f); f.id = 'entry-form';
  if (transferOnly) {
    $('.seg', f).closest('.row').hidden = true; // 種別は振替に固定
    f.elements.payee.placeholder = '例：PayPayへチャージ、生活費を移動（省略可）';
    f.elements.payee.closest('.row').firstElementChild.textContent = '内容';
    $('.lbl-acct', f).textContent = '移動元';
  }
  if (cardPay) {
    $('#entry-title').textContent = 'クレカの引き落としを登録';
    const to = f.elements.toAccountId, el = n => f.elements[n];
    [...to.options].forEach(o => { if (acct(o.value)?.type !== 'card') o.remove(); }); // 入金先はカードだけ
    to.closest('.row').firstElementChild.textContent = 'カード';
    $('.lbl-acct', f).textContent = '引き落とし口座';
    el('payee').closest('.row').firstElementChild.textContent = '内容';
    const row = document.createElement('div'); row.className = 'row';
    row.innerHTML = '<span></span><span class="hint card-due"></span>';
    el('amount').closest('.row').after(row);
    let due = 0;
    const upd = () => {
      const d = el('date').value || today();
      due = Math.max(0, -balanceOf(to.value, d)); // カードの残高はマイナス＝未払い
      $('.card-due', row).innerHTML = due
        ? `${esc(acctName(to.value))}の未払い残高（${esc(d.slice(5).replace('-', '/'))}までの利用分）：<b>${yen(due)}</b> <button type="button" class="link use-due">この金額を入れる</button><br><span class="small">※締め日以降の利用分は次回の引き落としになります。カード会社の明細の請求額を入れてください</span>`
        : `${esc(acctName(to.value))}の未払い残高はありません`;
    };
    f.addEventListener('change', e => { if (e.target === to || e.target.name === 'date') upd(); });
    row.addEventListener('click', e => { if (e.target.classList.contains('use-due')) el('amount').value = due.toLocaleString('ja-JP'); });
    upd();
  }
  if (charge) {
    const to = f.elements.toAccountId, from = f.elements.accountId;
    [...to.options].forEach(o => { if (acct(o.value)?.type !== 'emoney') o.remove(); }); // チャージ先は電子マネーだけ
    to.closest('.row').firstElementChild.textContent = 'チャージ先';
    $('.lbl-acct', f).textContent = 'チャージ元';
    // チャージ先を選び直したら、前回そこへチャージした元（銀行・カードなど）を選ぶ
    to.addEventListener('change', () => {
      const last = S.tx.filter(t => t.kind === 'transfer' && t.toAccountId === to.value && acct(t.accountId)).sort((a, b) => b.date.localeCompare(a.date))[0];
      if (last) from.value = last.accountId;
    });
  }
  if (back) { $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-entry')); $$('#tabs button').forEach(b => b.classList.toggle('active', b.dataset.view === 'list')); }
}

// ---------- レシート・PDF ----------
async function receiptAdd(files) {
  if (!files?.length) return;
  files = [...files];
  // レシートはすべて「未解析の箱」に溜めて、自宅PCのAIで読み取る
  return AIBox.add(files);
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
// 支払方法の印字（カードの下4桁・電子マネー名）で口座を特定。分からなければ支払方法の種類で決める
function payAccount(r) {
  const m = r.payment_method;
  // AIが支払方法の種類を取り違えても（AEON Pay→クレジットなど）、印字の表記で口座を決める
  if (m !== 'cash') { const id = acctFor(r.payment_text, ['card', 'emoney', 'bank']); if (id) return id; } // 銀行＝デビットカード
  return (PAY_ACCOUNT[m] || PAY_ACCOUNT.unknown)();
}
function payNote(r) {
  if (r.payment_method !== 'credit_card') return '';
  const cards = S.accounts.filter(a => a.type === 'card');
  if (cards.length < 2) return '';
  if (acctFor(r.payment_text, ['card', 'emoney', 'bank']) && !cardAmbiguous(r.payment_text)) return '';
  return `どのカードか特定できませんでした${r.payment_text ? `（印字：${r.payment_text}）` : ''}。口座を選んでください。「口座・照合」の「見分け方」にカード番号の下4桁を登録すると自動で選ばれます`;
}
const PAY_LABEL = { cash: '現金', credit_card: 'クレジットカード', paypay: 'PayPay', suica: 'Suica', other_emoney: '電子マネー', unknown: '不明' };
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
    const waiting = all.filter(p => p.status !== 'done');
    const n = waiting.filter(p => !this.analyzing.has(p.id)).length;
    const can = AI.configured();
    const synced = await Sync.enabled();
    const thumbs = await Promise.all(waiting.map(p => p.type === 'application/pdf' ? '' : this.url(p)));
    box.innerHTML = `<div class="panel">
      <h2>未解析の箱 <span class="badge">${waiting.length}枚</span></h2>
      <p class="hint">${can
        ? `「AI解析スタート」を押すと、${AI.remote() ? '自宅PC' : 'このPC'}のAI（${esc(AI.cfg().model)}）がまとめて読み取ります。${AI.remote() ? '終わるまでこの画面を開いたままにしてください。' : ''}レシート画像は外部のAIサービスには送られません。`
        : 'ここに溜めたレシートはGoogleドライブ経由で自宅PCに届きます。自宅PCでこの会計簿を開き「AI解析スタート」を押してください。結果はこの端末にも同期されます。「設定」の「AI読み取り」で準備すると、この端末からも解析できます。'}</p>
      ${!synced ? '<p class="ng">⚠ Googleドライブ同期が未設定のため、この箱は他の端末に届きません（設定画面で接続してください）。</p>' : ''}
      <div class="pgrid">${waiting.map((p, i) => `<div class="pitem" data-id="${p.id}">
        ${p.type === 'application/pdf' ? '<div class="pdfthumb">PDF</div>' : thumbs[i] ? `<img src="${thumbs[i]}" alt="">` : '<div class="pdfthumb" title="他の端末で撮影（ドライブに保存済み）">☁</div>'}
        <span class="pst ${this.analyzing.has(p.id) ? 'analyzing' : p.status}">${this.analyzing.has(p.id) ? '解析中…' : p.status === 'error' ? 'エラー' : '待機中'}</span>
        ${!this.analyzing.has(p.id) ? '<button class="small secondary pdel" title="箱から削除">×</button>' : ''}
        ${p.error ? `<div class="perr">${esc(p.error)}</div>` : ''}${p.dup ? `<div class="perr">${esc(p.dup)}</div>` : ''}
      </div>`).join('') || '<p class="muted">箱は空です。📷で撮影するか、ファイルを選んでください。</p>'}</div>
      ${can ? `<div class="toolbar"><button id="ai-start" ${n && !this.running ? '' : 'disabled'}>${this.running ? 'AI解析中…' : `AI解析スタート（${n}枚）`}</button></div>` : ''}
    </div>`;
    const done = all.filter(p => p.status === 'done' && p.kind !== 'stmt');
    for (const p of done) if (!this.cards.has(p.id)) this.card(p);
    for (const [id, el] of this.cards) if (!done.some(p => p.id === id)) { el.remove(); this.cards.delete(id); }
  },
  async start() {
    if (this.running || !AI.configured()) return;
    this.running = true;
    // スマホの画面が消えると通信が止まるので、解析中は画面をつけたままにする（対応していない端末では何もしない）
    const wake = await navigator.wakeLock?.request('screen').catch(() => null);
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
    wake?.release().catch(() => {});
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
      accountId: payAccount(r), category, payee,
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
    const warn = [!r.is_receipt && 'レシートではない可能性があります', !r.total && '合計金額を読み取れませんでした', this.dateWarn(r), payNote(r), r.note, p.dup].filter(Boolean);
    el.innerHTML = `<div class="thumb"><button type="button" class="small secondary pview">🧾 レシートを表示</button></div>
      <div><div class="status hint"><b>AI解析結果</b>${p.part ? `（1枚の写真に写った${esc(p.part.split('/')[1])}枚のうち${esc(p.part.split('/')[0])}枚目）` : ''}　支払方法：${PAY_LABEL[r.payment_method] || '不明'}${r.payment_text ? `（${esc(r.payment_text)}）` : ''}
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
        t.items ||= this.toTx(p).items; // 画面で直したざっくり品名を残す
        if (form.dataset.merge) { // 「このPayPay取引にまとめる」を押した
          const P = S.tx.find(x => x.id === form.dataset.merge);
          if (P) { await attachReceiptTo(P, t, p); toast(`${SOURCE[P.source] || 'PayPay'}の取引（${stampLabel(P)}）にレシートをまとめました`); return this.render(); }
        }
        if (!form.dataset.confirmed) {
          // 同じレシートの二重登録
          const dupR = S.tx.filter(x => x.fileId && x.kind === t.kind && x.amount === t.amount && x.date === t.date
            && (payMin(x) != null && payMin(t) != null ? Math.abs(payMin(x) - payMin(t)) <= 1 : (x.payee || '') === (t.payee || '')));
          // 決済時刻が近いPayPay履歴（まだレシートが付いていないもの）
          const pp = S.tx.filter(x => x.source === 'paypay' && !x.fileId).map(x => ({ x, m: payMatch(t, x) })).filter(c => c.m)
            .sort((a, b) => Math.abs((payMin(a.x) ?? 0) - (payMin(t) ?? 0)) - Math.abs((payMin(b.x) ?? 0) - (payMin(t) ?? 0)));
          // 先に取り込んだ銀行明細のデビット払い（レシートが付いていないもの）。明細は買った日から数日遅れて載る
          const bk = S.tx.filter(x => (x.source === 'bank' && debitNear(t.date, x.date) || x.source === 'mail' && dayDiff(t.date, x.date) <= 1) && x.kind === 'expense' && !x.fileId && !isAdj(x) && x.amount === t.amount)
            .sort((a, b) => (nameSim(b.payee, t.payee) - nameSim(a.payee, t.payee)) || (dayDiff(a.date, t.date) - dayDiff(b.date, t.date)));
          const bkSure = bk.filter(x => nameSim(x.payee, t.payee) || x.source === 'mail' && payMatch(t, x) === 'time');
          if (!dupR.length && !pp.length && bkSure.length === 1) {
            await attachReceiptTo(bkSure[0], t, p);
            toast(`${SOURCE[bkSure[0].source]}の支払い（${stampLabel(bkSure[0])} ${bkSure[0].memo?.match(/明細：([^/]+)/)?.[1]?.trim() || ''}）にレシートをまとめました`);
            return this.render();
          }
          const exact = pp.filter(c => c.m === 'time');
          if (!dupR.length && exact.length === 1) {
            await attachReceiptTo(exact[0].x, t, p);
            toast(`決済時刻が一致したPayPayの取引（${stampLabel(exact[0].x)}）にレシートをまとめました`);
            return this.render();
          }
          const msgs = [], btns = [];
          if (dupR.length) msgs.push(`同じレシートが既に登録されています（${dupR.map(x => esc(`${x.payee || ''} ${stampLabel(x)}`)).join('、')}）。二重登録を防ぐため、このまま登録しないでください。`);
          for (const c of pp.slice(0, 3)) {
            msgs.push(c.m === 'conflict'
              ? `ほぼ同じ時刻にPayPayで <b>${esc(stampLabel(c.x))}</b>（${esc(c.x.payee || '')}）の支払いがあります。金額の読み間違いではありませんか？`
              : `同じ${c.m === 'time' ? '決済時刻' : '日'}・同じ金額のPayPayの取引があります（${esc(`${c.x.payee || ''} ${stampLabel(c.x)}`)}）。`);
            btns.push(`<button type="button" class="small" data-merge="${c.x.id}">${esc(stampLabel(c.x))} のPayPay取引にまとめる</button>`);
          }
          for (const x of bk.slice(0, 3)) {
            const lag = Math.round(lagDays(t.date, x.date));
            msgs.push(`${esc(acctName(x.accountId))}の${x.source === 'mail' ? '利用通知' : '明細'}に同じ金額の支払いがあります（${esc(`${x.payee || ''} ${stampLabel(x)}`)}${lag > 0 ? `、${lag}日後に計上` : ''}）。同じ支払いなら、まとめると二重登録になりません。`);
            btns.push(`<button type="button" class="small" data-merge="${x.id}">${esc(stampLabel(x))} の${x.source === 'mail' ? '通知' : '明細'}にまとめる</button>`);
          }
          if (msgs.length) {
            form.dataset.confirmed = '1';
            return form.setWarn(msgs.join('<br>') + (btns.length ? `<div class="toolbar">${btns.join(' ')}</div>` : '') + '<span class="small">別の支払いとして登録する場合は、もう一度「登録」を押してください。</span>');
          }
        }
        sealTx(t, t.source, 'pend:' + p.id);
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
    form.addEventListener('click', e => {
      const id = e.target.dataset?.merge; if (!id) return;
      form.dataset.merge = id; form.requestSubmit();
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
// チェックボックスのある表（class="rowpick"）：Gmailのように、行のどこを押してもその行のチェックを切り替える
// （ボタン・リンク・入力欄・選択欄を押したとき、文字を選択したとき、見出しの行、押せないチェックボックスは除く）
document.addEventListener('click', e => {
  const tr = e.target.closest('table.rowpick tr');
  if (!tr || tr.querySelector('th') || e.target.closest('button, a, input, select, textarea, label')) return;
  if (getSelection()?.toString()) return;
  const c = tr.querySelector('input[type="checkbox"]');
  if (!c || c.disabled) return;
  c.checked = !c.checked;
  c.dispatchEvent(new Event('change', { bubbles: true }));
});
// スマホで表を1件ずつの縦並びにするとき（class="stack"）、各欄の見出しを付ける
function stackTable(table) {
  if (!table) return;
  const heads = $$('tr:first-child th', table).map(th => th.textContent.trim());
  if (!heads.length) return;
  $$('tr', table).forEach(tr => { if (!tr.querySelector('th')) [...tr.children].forEach((td, i) => { if (heads[i]) td.dataset.l = heads[i]; }); });
}
function importTable(container, rows, cols, onImport, { hideDup = false } = {}) {
  // rows: [{tx, dup, warn, cells:{...}}]
  // hideDup：登録済みの行は表に出さず、新規の行だけを表示する
  const hidden = hideDup ? rows.filter(r => r.dup).length : 0;
  if (hideDup) rows = rows.filter(r => !r.dup);
  if (hideDup && !rows.length) { container.innerHTML = `<div class="alert okbox">新しい履歴はありません（${hidden}件はすべて取り込み済みです）。</div>`; return; }
  const fresh = rows.filter(r => !r.dup).length;
  container.innerHTML = `<div class="panel">
    <div class="toolbar"><b>${hideDup ? `新規 ${fresh}件` : `${rows.length}件中 新規 ${fresh}件`}</b>${hideDup ? (hidden ? `（取り込み済みの ${hidden}件は表示していません）` : '') : `（登録済み ${rows.length - fresh}件は灰色・自動で除外）`}
      <button class="doimport">チェックした取引を登録</button></div>
    <div class="tablewrap"><table class="rowpick stack pickstack"><tr><th><input type="checkbox" class="all" checked></th>${cols.map(c => `<th class="${c.num ? 'num' : ''}">${c.label}</th>`).join('')}<th>区分</th><th>口座</th><th>カテゴリ</th></tr>
    ${rows.map((r, i) => `<tr class="${r.dup ? 'dup' : ''} ${r.warn ? 'warn' : ''}" data-i="${i}">
      <td><input type="checkbox" class="pick" ${r.dup ? 'disabled' : r.uncheck ? '' : 'checked'}></td>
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
  stackTable($('table.stack', container));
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
    const custom = pick.filter(t => t._apply);
    for (const t of custom) await t._apply();
    const rest = pick.filter(t => !t._apply);
    const merges = rest.filter(t => t._link && S.tx.some(x => x.id === t._link)), fresh = rest.filter(t => !merges.includes(t));
    for (const t of fresh) { delete t._link; sealTx(t, t.source, t.extId); }
    await saveManyTx(fresh);
    for (const t of merges) await mergePayPayInto(S.tx.find(x => x.id === t._link), t);
    refreshPayeeList();
    toast(`${pick.length}件を登録しました${merges.length ? `（うち${merges.length}件は登録済みのレシートと1件にまとめました）` : ''}${custom.length ? `（うち${custom.length}件は登録済みの取引を修正）` : ''}`);
    onImport?.(pick);
  });
}
const extIds = () => new Set(S.tx.flatMap(t => [t.extId, ...(t.refs || [])]).filter(Boolean));

// ---------- PayPay ----------
// PayPay残高から自分の銀行口座へ戻すもの（「出金」「口座送金」など）は支出ではなく振替
const PAYPAY_TO_BANK = /出金|引き出し|払出|口座送金|銀行口座への送金/;
// 以前の取り込みで「口座送金」を支出（送金）にしていたものを振替に直す（日時・金額の記録はそのまま）
async function fixPayPayBankSend() {
  if (await DB.getMeta('fixBankSendV1', false)) return 0;
  const PP = acct('a_paypay') ? 'a_paypay' : firstOfType('emoney');
  const list = S.tx.filter(t => t.source === 'paypay' && t.kind === 'expense' && /口座送金|銀行口座への送金/.test(t.memo || ''));
  for (const t of list) {
    Object.assign(t, { kind: 'transfer', accountId: t.accountId || PP, toAccountId: bankFor(`${t.payee} ${t.memo}`) || firstOfType('bank', 'a_bank'), payee: 'PayPay出金', memo: [t.payee, t.memo].filter(Boolean).join(' / ') });
    delete t.category;
    await saveTx(t);
  }
  await DB.setMeta('fixBankSendV1', true, 0);
  if (list.length) toast(`PayPayの「口座送金」${list.length}件を、支出から振替（PayPay残高 → 銀行口座）に直しました`);
  return list.length;
}
let lastPayPay = null;
function paypayBuild(parsed) {
  const ids = extIds();
  const from = $('#paypay-chargefrom').value;
  const PP = acct('a_paypay') ? 'a_paypay' : firstOfType('emoney');
  const PT = acct('a_ppoint') ? 'a_ppoint' : PP;
  const CARD = firstOfType('card', PP);
  const seen = new Map(), taken = new Set();
  const receipts = S.tx.filter(x => (x.source === 'receipt' || x.source === 'pdf') && !hasRef(x, 'paypay:'));
  return parsed.map(p => {
    let ext = p.no ? 'paypay:' + p.no : `paypay:${p.date}:${p.time}:${p.out}:${p.inn}:${p.partner}`;
    const n = seen.get(ext) || 0; seen.set(ext, n + 1); if (n) ext += '#' + n;
    const c = p.content, m = p.method;
    const viaAcct = /クレジット|カード/.test(m) && !/PayPayカード.*残高/.test(m) ? CARD : /ポイント/.test(m) && !/残高/.test(m) ? PT : PP;
    const tx = { date: p.date, time: normTime(p.time), source: 'paypay', extId: ext, payee: p.partner || c, memo: [c, m].filter(Boolean).join(' / ') };
    if (p.inn) {
      tx.amount = p.inn;
      if (/チャージ/.test(c)) Object.assign(tx, { kind: 'transfer', accountId: bankFor(`${p.partner} ${m}`) || from, toAccountId: PP, payee: 'PayPayチャージ', memo: [p.partner, c, m].filter(Boolean).join(' / ') });
      else if (/ポイント/.test(c) || /ポイント/.test(m)) Object.assign(tx, { kind: 'income', accountId: PT, category: 'ポイント' });
      else if (/返金|キャンセル|取消/.test(c)) Object.assign(tx, { kind: 'income', accountId: viaAcct, category: S.cats.income.includes('返金') ? '返金' : '未分類' });
      else Object.assign(tx, { kind: 'income', accountId: PP, category: S.cats.income.includes('受取') ? '受取' : '未分類' });
    } else {
      tx.amount = p.out;
      if (PAYPAY_TO_BANK.test(c)) Object.assign(tx, { kind: 'transfer', accountId: PP, toAccountId: bankFor(`${p.partner} ${m}`) || firstOfType('bank', from), payee: 'PayPay出金', memo: [p.partner, c, m].filter(Boolean).join(' / ') });
      else if (/送/.test(c)) Object.assign(tx, { kind: 'expense', accountId: viaAcct, category: S.cats.expense.includes('送金') ? '送金' : '未分類' });
      else Object.assign(tx, { kind: 'expense', accountId: viaAcct, category: guessCategory(p.partner) });
    }
    const dup = ids.has(ext);
    let note = '', warn = false;
    if (!dup && tx.kind === 'transfer') { // 銀行明細・通知メールで先に登録したチャージ・出金
      const b = S.tx.find(x => !taken.has(x.id) && (x.source === 'bank' || x.source === 'mail') && x.kind === 'transfer' && x.amount === tx.amount && !hasRef(x, 'paypay:')
        && (p.inn ? x.toAccountId === PP : x.accountId === PP) && dayDiff(x.date, tx.date) <= 1 && (payMin(x) == null || payMin(tx) == null || Math.abs(payMin(x) - payMin(tx)) <= 15));
      if (b) {
        taken.add(b.id); note = `🔗 ${SOURCE[b.source]}で登録済みの資金移動（${stampLabel(b)}）と同じ → 1件にまとめます`;
        Object.assign(tx, { accountId: b.accountId, toAccountId: b.toAccountId });
        tx._apply = async () => { b.refs = [...new Set([...(b.refs || []), ext])]; if (!normTime(b.time)) b.time = tx.time; await saveTx(b); };
      }
    }
    if (!dup && tx.kind === 'expense') {
      const cands = receipts.filter(x => !taken.has(x.id)).map(x => ({ x, m: payMatch(tx, x) })).filter(c => c.m);
      const exact = cands.filter(c => c.m === 'time');
      if (exact.length === 1) {
        tx._link = exact[0].x.id; taken.add(exact[0].x.id);
        note = `🔗 登録済みのレシート（${exact[0].x.payee || ''} ${stampLabel(exact[0].x)}）と決済時刻が一致 → 1件にまとめます`;
      } else if (cands.length) {
        warn = true;
        const c = cands[0];
        note = c.m === 'conflict' ? `⚠ ほぼ同時刻のレシート（${c.x.payee || ''} ${stampLabel(c.x)}）と金額が違います。レシートを確認してください`
          : `⚠ 同じ日・同じ金額のレシート（${c.x.payee || ''} ${stampLabel(c.x)}）があります（決済時刻で確認できないため別々に登録します）`;
      }
    }
    return { tx, dup, p, note, warn };
  });
}
function paypayRender() {
  if (!lastPayPay) return;
  const rows = paypayBuild(lastPayPay);
  importTable($('#paypay-preview'), rows, [
    { label: '日時', render: r => `${r.p.date}<br><span class="muted">${normTime(r.p.time)}</span>` },
    { label: '取引内容', render: r => esc(r.p.content) },
    { label: '取引先', render: r => esc(r.p.partner) + (r.note ? `<div class="small ${r.warn ? 'ng' : 'ok'}">${esc(r.note)}</div>` : '') },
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
  const v = $('#paypay-chargefrom').value || firstOfType('bank', 'a_cash');
  $('#paypay-chargefrom').innerHTML = acctOptions(v);
};

// ---------- 銀行明細（スクリーンショット） ----------
// 銀行アプリの入出金明細をAIで1行ずつ読み、帳簿と照らし合わせて「登録済み」「口座間の資金移動」「カードの引き落とし」「帳簿に無い入出金（漏れ）」に分ける
// 空白・長音・ハイフンを除いて比べる（「ジ エ-シ-ビ -」→「ジエシビ」）
const CARD_CO = /ジ[エェ]シビ|JCB|三井住友カ|ミツイスミトモカ|楽天カ|ラクテンカ|セゾン|イオンカ|ビ[ユュ]カ|エポス|オリコ|アプラス|ニコス|NICOS|アメ[ッツ]クス|AMEX|ダイナス/i;
const isCardCo = s => CARD_CO.test(s.replace(/[\s\-ー−ｰ‐]/g, ''));
const nk = s => Parsers.nfkc(s || '').replace(/\s+/g, ' ');
// 残高のつながりで1行ずつ確かめる。新しい行の残高 − 1つ古い行の残高 ＝ ±金額 になっていれば、その行は明細どおり
//  ok:   前後の残高と一致
//  flag: 合わない（CSVの途中が欠けている・期間の途中から始まっている）→ 最初はチェックを外す
function stmtCheck(rows) {
  const out = rows.map(r => ({ ...r, flag: '', ok: false }));
  const n = out.length;
  if (!n) return out;
  const newestFirst = out[0].date >= out.at(-1).date;
  const seq = newestFirst ? out : [...out].reverse(); // 新しい順に並べて確かめる
  for (let i = 0; i < n - 1; i++) {
    const a = seq[i], b = seq[i + 1];
    if (a.balance == null || b.balance == null) continue;
    const d = a.balance - b.balance;
    if (Math.abs(d) === a.amount && (d > 0) === (a.direction === 'in')) a.ok = true;
    else a.flag = `1つ前の行の残高（${yen(b.balance)}）から計算が合いません（差 ${yen(Math.abs(d))}）。この間の明細が欠けていないか確認してください`;
  }
  return out;
}
const dayDiff = (a, b) => Math.abs(Date.parse(a) - Date.parse(b)) / 864e5;
// 明細の摘要の読み替え：分かりにくい表記を、何の支払いか分かる名前とカテゴリにする（元の表記はメモに残す）
const STMT_NAMES = [
  { re: /JR\s*EAST\s*VIEW\s*PLAZA/i, payee: 'えきねっと（JR東日本）', category: '交通費' },
  { re: /(JR\s*ヒガシニホン|JR東日本)\s*エキネ[ツッ]?ト/i, payee: 'えきねっと（JR東日本）', category: '交通費' },
];
// 明細の摘要から「V123456」「Vデビット」や末尾の承認番号（PayPay銀行の「5A293002」）を外した店名
const stmtBase = desc => Parsers.nfkc(String(desc || '')).replace(/\s+/g, ' ').trim()
  .replace(/^(?:V\d+|V ?デビット|デビット)\s*/, '').replace(/\s*\d[A-Z]\d{6}$/, '') || String(desc || '');
const stmtName = desc => STMT_NAMES.find(x => x.re.test(stmtBase(desc)));
// 取り込み済みの銀行明細の取引にも読み替えを当てる（1回だけ）
async function fixStmtNames() {
  if (await DB.getMeta('stmtNamesV1', false)) return;
  const list = [];
  for (const t of S.tx) {
    const n = t.source === 'bank' && stmtName(t.payee); if (!n) continue;
    t.memo = [`明細：${t.payee}`, t.memo].filter(Boolean).join(' / ');
    t.payee = n.payee;
    if (t.kind === 'expense' && (!t.category || t.category === '未分類')) t.category = n.category;
    t.updatedAt = Date.now(); list.push(t);
  }
  if (list.length) { await DB.putMany('tx', list); toast(`銀行明細の取引${list.length}件の名前を「えきねっと」などに直しました`); }
  await DB.setMeta('stmtNamesV1', true, 0);
}
// デビットの利用番号（V123456）。払い戻しは買ったときと同じ番号で載る。V000000 は番号なし
const vnum = x => { const t = Parsers.nfkc(String(x || '')); const v = (t.match(/V(?:サガク|差額)?\s*(\d{5,})/) || t.match(/(?:^|[^0-9A-Z])(\d[A-Z]\d{6})(?![0-9A-Z])/) || [])[1] || ''; return /^0+$/.test(v) ? '' : v; };
const balIn = x => (String(x || '').match(/残高 ¥([\d,]+)/) || [])[1]?.replace(/,/g, '');
const FURIKOMI = /振込|フリコミ|ﾌﾘｺﾐ/;
const SAGAKU = /サガク|差額|デビットお支払い\s*\(\s*\d[A-Z]\d{6}\s*\)/;
// opt.used：照合に使わない取引（通知メールの取り込みで、別の通知と組になっているもの）
function bankBuild(acctId, rawRows, opt = {}) {
  const A = acctId, ids = extIds(), used = new Set(opt.used || []);
  const PP = acct('a_paypay') ? 'a_paypay' : firstOfType('emoney');
  const near = (t, r, days = 1) => dayDiff(t.date, r.date) <= days && (!normTime(t.time) || !r.time || dayDiff(t.date, r.date) > 0 || Math.abs(payMin(t) - payMin({ date: r.date, time: r.time })) <= 15);
  const rows = stmtCheck(rawRows);
  return rows.map(r => {
    const out = r.direction === 'out', desc = nk(r.description), rv = vnum(desc);
    const ext = r.ext || `bank:${A}:${r.date}:${r.time}:${r.direction}:${r.amount}:${r.balance ?? ''}:${compact(desc)}`;
    const alias = stmtName(desc);
    const tx = { date: r.date, time: r.time, amount: r.amount, source: 'bank', extId: ext, payee: alias?.payee || stmtBase(desc), memo: [alias ? `明細：${desc}` : '', `${acctName(A)}の明細${r.balance != null ? `（残高 ${yen(r.balance)}）` : ''}`].filter(Boolean).join(' / ') };
    const res = { tx, r, dup: ids.has(ext), note: '', warn: !!r.flag };
    if (res.dup) { res.note = '取り込み済み'; return res; }
    // 1) 帳簿にこの口座の同じ入出金がある → 登録済み
    const touches = t => out ? ((t.kind === 'expense' || t.kind === 'transfer') && t.accountId === A) : ((t.kind === 'income' && t.accountId === A) || (t.kind === 'transfer' && t.toAccountId === A));
    // 同じ口座の明細から取り込んだ取引は、同じ日・同じ利用番号・同じ残高のときだけ同じ行（同額の別の支払いと取り違えない）
    const sameStmtRow = t => {
      if (t.date !== r.date) return false;
      const tv = vnum(`${t.payee} ${t.memo}`), tb = balIn(t.memo);
      if (tv && rv && tv !== rv) return false;
      if (tb != null && r.balance != null && +tb !== r.balance) return false;
      return true;
    };
    // レシートなどで先に登録した支払いは、明細に数日遅れて載っても同じ支払い（デビット）。店名が似ているものを優先
    // 通知メールの取引と明細は、承認番号（明細の「V123456」）で確かめられる
    const byNo = t => { const tv = t.source === 'mail' && rv ? vnum(`${t.payee} ${t.memo}`) : ''; if (!tv) return null;
      if (tv === rv) return dayDiff(t.date, r.date) <= 60;
      return /[A-Z]/.test(tv) && !rows.some(x => vnum(x.description) === tv) ? null : false; }; // PayPay銀行：明細に同じ番号が無ければ、金額と日付で確かめる
    const nearOut = t => byNo(t) ?? nearOut0(t);
    // 通知メール（r.ext）と、手入力した同じ電子マネーへのチャージ：時刻がずれていても、同じ日・同じ金額なら同じもの
    const chargeTo = r.ext && out ? acctFor(desc, ['emoney']) || (/PAY ?PAY|ペイペイ/i.test(desc) ? PP : null) : null;
    const handCharge = t => chargeTo && t.kind === 'transfer' && t.toAccountId === chargeTo && (t.source || 'manual') === 'manual' && t.date === r.date;
    const nearOut0 = t => t.source === 'bank' && t.accountId === A ? sameStmtRow(t) : handCharge(t) ? true
      : out && t.kind === 'expense' && t.source !== 'bank' ? debitNear(t.date, r.date) : near(t, r);
    const sim = t => nameSim(t.payee, desc) || (alias && nameSim(t.payee, alias.payee));
    const rank = (a, b) => (sim(b) - sim(a)) || (dayDiff(a.date, r.date) - dayDiff(b.date, r.date));
    const same = S.tx.filter(t => !used.has(t.id) && !isAdj(t) && t.amount === r.amount && touches(t) && nearOut(t)).sort(rank)[0];
    if (same) {
      used.add(same.id); res.dup = true;
      const lag = Math.round(lagDays(same.date, r.date));
      res.note = `登録済み：${same.payee || KIND[same.kind]}（${SOURCE[same.source] || ''} ${stampLabel(same)}）${lag > 0 && same.kind === 'expense' ? `。明細には${lag}日後に計上` : ''}`;
      if (!hasRef(same, ext)) { same.refs = [...new Set([...(same.refs || []), ext])]; saveTx(same); } // 次回からはこの明細行を取り込み済みと判定
      return res;
    }
    // 証券口座（野村證券など）への入金・からの出金は、口座間の振替
    const inv = acctFor(desc, ['invest']);
    if (inv) {
      const it = S.tx.find(t => !used.has(t.id) && t.kind === 'transfer' && t.amount === r.amount && dayDiff(t.date, r.date) <= 3
        && (out ? t.toAccountId === inv && t.accountId !== A : t.accountId === inv && t.toAccountId !== A));
      if (it) {
        used.add(it.id);
        res.note = `🔁 登録済みの${acctName(inv)}との入出金（${stampLabel(it)}）。口座を「${acctName(out ? it.accountId : it.toAccountId)}」→「${acctName(A)}」に直します`;
        Object.assign(tx, { kind: 'transfer', accountId: out ? A : inv, toAccountId: out ? inv : A });
        tx._apply = async () => { if (out) it.accountId = A; else it.toAccountId = A; it.refs = [...new Set([...(it.refs || []), ext])]; await saveTx(it); };
        return res;
      }
      Object.assign(tx, { kind: 'transfer', accountId: out ? A : inv, toAccountId: out ? inv : A, payee: out ? `${acctName(inv)}へ入金` : `${acctName(inv)}から出金` });
      res.note = `📈 ${out ? `${acctName(inv)}への入金（${acctName(A)} → ${acctName(inv)}）` : `${acctName(inv)}からの出金（${acctName(inv)} → ${acctName(A)}）`}`;
      if (r.flag) { res.note = `⚠ ${r.flag}　/　${res.note}`; res.uncheck = res.warn = true; }
      return res;
    }
    // 2) 電子マネー（PayPay・Suicaなど）との資金移動が、その履歴の取り込みで別の口座から登録済み → 口座をこの銀行に直す
    const wallet = acctFor(desc, ['emoney']) || (/PAY ?PAY|ペイペイ/i.test(desc) ? PP : null)
      || (/スイカ|SUICA/i.test(desc) ? S.accounts.find(a => a.type === 'emoney' && /suica|スイカ/i.test(a.name))?.id : null);
    if (wallet) {
      const wt = S.tx.filter(t => !used.has(t.id) && t.kind === 'transfer' && t.amount === r.amount
        && (out ? t.toAccountId === wallet && t.accountId !== A : t.accountId === wallet && t.toAccountId !== A)
        && (byNo(t) ?? (rv ? debitNear(t.date, r.date) : near(t, r) || handCharge(t)))).sort(rank)[0];
      if (wt) {
        used.add(wt.id);
        res.note = `🔁 ${SOURCE[wt.source] || ''}で登録済みの${acctName(wallet)}との資金移動（${stampLabel(wt)}）。口座を「${acctName(out ? wt.accountId : wt.toAccountId)}」→「${acctName(A)}」に直します`;
        Object.assign(tx, { kind: 'transfer', accountId: out ? A : wallet, toAccountId: out ? wallet : A });
        tx._apply = async () => { if (out) wt.accountId = A; else wt.toAccountId = A; wt.refs = [...new Set([...(wt.refs || []), ext])]; await saveTx(wt); };
        return res;
      }
    }
    // 3) 別の銀行の明細で取り込んだ逆向きの入出金 → 自分の口座間の振替にまとめる
    const pair = S.tx.find(t => !used.has(t.id) && !isAdj(t) && (t.source === 'bank' && !r.ext || (t.source === 'mail' || r.ext && t.source === 'bank') && !rv && !vnum(`${t.payee} ${t.memo}`) && acct(t.accountId)?.type === 'bank') && t.amount === r.amount && t.accountId !== A && dayDiff(t.date, r.date) <= 2
      && (out ? t.kind === 'income' : t.kind === 'expense'));
    if (pair) {
      used.add(pair.id);
      res.note = `🔁 ${acctName(pair.accountId)}の${out ? '入金' : '出金'}（${stampLabel(pair)}）と対応 → 口座間の振替にまとめます`;
      Object.assign(tx, { kind: 'transfer', accountId: out ? A : pair.accountId, toAccountId: out ? pair.accountId : A });
      tx._apply = async () => {
        const from = out ? A : pair.accountId, to = out ? pair.accountId : A;
        Object.assign(pair, { kind: 'transfer', accountId: from, toAccountId: to, payee: '口座間の振替', memo: [pair.payee, desc].filter(Boolean).join(' ⇄ ') });
        delete pair.category; pair.refs = [...new Set([...(pair.refs || []), ext])];
        await saveTx(pair);
      };
      return res;
    }
    // 4) レシートで登録した支払い（支払元が銀行以外）と同じ → 支払元をこの銀行（デビット）に直す
    const rc = out && S.tx.filter(t => !used.has(t.id) && !isAdj(t) && t.kind === 'expense' && (t.source === 'receipt' || t.source === 'pdf' || t.source === 'manual') && t.amount === r.amount && !['bank', 'emoney'].includes(acct(t.accountId)?.type) && debitNear(t.date, r.date)).sort(rank)[0];
    if (rc) {
      used.add(rc.id);
      const lag = Math.round(lagDays(rc.date, r.date));
      res.note = `デビット払い：登録済みの支払い（${rc.payee || ''} ${stampLabel(rc)}、支払元「${acctName(rc.accountId)}」）と同じ${lag > 0 ? `（明細には${lag}日後に計上）` : ''} → 二重登録せず、支払元を「${acctName(A)}」に直します`;
      Object.assign(tx, { kind: 'expense', accountId: A, category: rc.category });
      tx._apply = async () => { rc.accountId = A; rc.refs = [...new Set([...(rc.refs || []), ext])]; await saveTx(rc); };
      return res;
    }
    // 5) 帳簿に無い入出金 → 内容から分類して登録候補にする
    if (out && wallet) {
      Object.assign(tx, { kind: 'transfer', accountId: A, toAccountId: wallet, payee: wallet === PP ? 'PayPayチャージ' : CHARGE });
      res.note = `🔁 ${acctName(wallet)}へのチャージ（${acctName(A)} → ${acctName(wallet)}）`;
    } else if (!out && wallet === PP) {
      Object.assign(tx, { kind: 'transfer', accountId: PP, toAccountId: A, payee: 'PayPay出金' });
      res.note = `🔁 PayPayからの出金（PayPay残高 → ${acctName(A)}）`;
    } else if (out && (isCardCo(desc) || acctFor(desc, ['card']))) {
      const { id: card, sure } = cardForDebit(desc, r.amount, r.date);
      if (!sure) tx.unsure = true;
      Object.assign(tx, { kind: 'transfer', accountId: A, toAccountId: card, payee: CARD_PAY });
      res.note = `💳 カードの引き落とし（${acctName(A)} → ${acctName(card)}）${sure ? '' : '。どのカードの分か確かめてください'}`;
    } else if (out) {
      const furi = FURIKOMI.test(desc);
      // 差額（「Vｻｶﾞｸ519777」など）：同じ利用番号の元の支払いと同じ名前・カテゴリにする
      const orig = rv && SAGAKU.test(desc) && (rows.filter(x => x !== r && vnum(x.description) === rv && !SAGAKU.test(nk(x.description))).sort((a, b) => (a.direction === 'in') - (b.direction === 'in'))[0]
        || S.tx.find(t => t.kind === 'expense' && vnum(`${t.payee} ${t.memo}`) === rv));
      if (orig) {
        const od = orig.description ? nk(orig.description) : orig.payee, oa = stmtName(od);
        tx.payee = `${oa?.payee || stmtBase(od)}（${/サガク|差額/.test(desc) ? '差額' : '確定'}）`;
        tx.category = orig.category || oa?.category || guessCategory(stmtBase(od).replace(/\s/g, ''));
      }
      Object.assign(tx, { kind: 'expense', accountId: A, category: tx.category || alias?.category || (furi ? (S.cats.expense.includes('送金') ? '送金' : '未分類') : guessCategory(stmtBase(desc).replace(/\s/g, ''))) });
      res.note = furi ? `⚠ 帳簿に無い振込。${/証券|シヨウケン|ショウケン/.test(desc) ? '証券口座への入金なら、「口座・照合」で証券口座を追加して振替に変えてください' : '自分の別口座への移動なら、その口座の明細も取り込むと振替にまとまります'}` : '⚠ 帳簿に無い支払い（登録漏れ）';
      res.warn = true;
    } else {
      // 払い戻し：同じ利用番号（V123456）・同じ金額の支払いが、この明細か帳簿にある
      const isSagaku = x => SAGAKU.test(nk(x.description));
      const bought = rv && (rows.filter(x => x !== r && x.direction === 'out' && x.amount === r.amount && vnum(x.description) === rv).sort((a, b) => isSagaku(a) - isSagaku(b))[0]
        || S.tx.find(t => t.kind === 'expense' && t.amount === r.amount && vnum(`${t.payee} ${t.memo}`) === rv));
      const refund = !!bought || rows.some(x => x !== r && x.direction === 'out' && x.amount === r.amount && dayDiff(x.date, r.date) <= 7 && stmtBase(x.description) === stmtBase(desc));
      const cat = refund ? '返金' : /給料|給与|キユウヨ|キュウヨ/.test(desc) ? '給与' : /賞与|ボーナス/.test(desc) ? '賞与' : /利息|リソク/.test(desc) ? '利息' : FURIKOMI.test(desc) ? '受取' : '未分類';
      Object.assign(tx, { kind: 'income', accountId: A, category: S.cats.income.includes(cat) ? cat : '未分類' });
      const what = alias?.payee || (bought ? (bought.description ? stmtBase(bought.description) : bought.payee) : '');
      res.note = refund ? `↩ 払い戻し${what ? `（${what}${bought?.date ? ` ${bought.date.slice(5).replace('-', '/')}` : ''}）` : ''}` : cat !== '未分類' ? `入金（${cat}）` : '⚠ 帳簿に無い入金';
      res.warn = !refund && cat === '未分類';
      if (refund) tx.payee = `${what || stmtBase(desc)}の払い戻し`;
    }
    if (r.flag) { res.note = `⚠ ${r.flag}　/　${res.note}`; res.uncheck = res.warn = true; } // 計算が合わない行は最初はチェックしない
    return res;
  });
}
// 銀行の入出金明細CSVを取り込む
const BANK_OF_CSV = { smbc: /三井住友|SMBC/i, ppbank: /PayPay銀行|ジャパンネット/i, yucho: /ゆうちょ|郵便貯金/ };
const Bank = {
  raw: null, name: '',
  render() {
    const sel = $('#bank-acct');
    const cur = sel.value || S.accounts.find(a => a.type === 'bank')?.id || S.accounts[0]?.id;
    sel.innerHTML = acctOptions(cur);
  },
  async load(file) {
    const buf = await file.arrayBuffer();
    const isPdf = /\.pdf$/i.test(file.name) || file.type === 'application/pdf';
    let res;
    try { res = isPdf ? Parsers.parseBankPdf(await pdfTextItems(buf)) : Parsers.parseBank(Parsers.decode(buf)); }
    catch (err) { console.error(err); res = { rows: [], error: `${isPdf ? 'PDF' : 'CSV'}を読み取れませんでした（${err.message}）` }; }
    if (!res.rows.length) { $('#bank-preview').innerHTML = `<div class="alert warn">${esc(res.error || '取り込める明細の行がありませんでした')}</div>`; return; }
    // CSVの形式から口座を選ぶ（違っていれば選び直せる）
    const re = BANK_OF_CSV[res.bank];
    const auto = re && S.accounts.find(a => a.type === 'bank' && re.test(a.name));
    if (auto) $('#bank-acct').value = auto.id;
    this.raw = res.rows; this.name = file.name; this.skipped = res.skipped || 0; this.fmt = res.bank;
    this.open();
  },
  open() {
    if (!this.raw) return;
    const acctId = $('#bank-acct').value, raw = this.raw;
    const box = $('#bank-preview');
    const chk = stmtCheck(raw);
    const nFlag = chk.filter(r => r.flag).length;
    const dates = raw.map(r => r.date).sort();
    const fmt = { smbc: '三井住友銀行', ppbank: 'PayPay銀行', yucho: 'ゆうちょ銀行' }[this.fmt];
    const kind = /\.pdf$/i.test(this.name) ? 'PDF' : 'CSV';
    box.innerHTML = `<div class="panel"><h2>${esc(acctName(acctId))}の明細と帳簿の照合</h2>
      <p class="hint">${esc(this.name)}（${fmt ? `${fmt}の${kind}・` : ''}${dates[0]}〜${dates.at(-1)}・${raw.length}行${this.skipped ? `・読めなかった行 ${this.skipped}` : ''}）。口座が違うときは上で選び直してください。</p>
      <p class="${nFlag ? 'alert warn' : 'alert okbox'}">${nFlag ? `残高の計算が合わない行が <b>${nFlag}</b> 行あります。${kind}の途中が欠けている可能性があります（最初はチェックを外しています）。` : '全行の残高の計算が合っています（明細の抜けはありません）。'}</p>
      <p class="hint">灰色＝帳簿に登録済み。🔁＝口座間・電子マネーとの資金移動、💳＝カードの引き落とし、↩＝払い戻し、⚠＝帳簿に無い入出金（登録漏れの可能性）。チェックした行を登録・修正します。</p>
      <div class="tbl"></div></div>`;
    importTable($('.tbl', box), bankBuild(acctId, raw), [
      { label: '日付', render: x => `${x.r.date}${x.r.time ? `<br><span class="muted">${x.r.time}</span>` : ''}` },
      { label: '明細の内容', render: x => esc(nk(x.r.description)) + (x.tx.payee !== nk(x.r.description) && !x.dup ? `<div class="small">→ ${esc(x.tx.payee)}</div>` : '') + (x.note ? `<div class="small ${x.dup ? 'muted' : x.warn ? 'ng' : 'ok'}">${esc(x.note)}</div>` : '') },
      { label: '入出金', num: true, render: x => x.r.direction === 'in' ? `<span class="inc">+${yen(x.r.amount)}</span>` : `<span class="exp">-${yen(x.r.amount)}</span>` },
      { label: '残高', num: true, render: x => x.r.balance != null ? yen(x.r.balance) : '—' },
    ], async () => {
      // 明細の残高を、その日の終わりの残高として記録（照合用）。計算が合う行だけ使う
      let rec = 0;
      if ($('#bank-bal').checked) {
        const fin = new Map(); const ok = stmtCheck(raw).filter(r => r.balance != null && !r.flag);
        const newestFirst = ok.length && ok[0].date >= ok.at(-1).date;
        for (const r of newestFirst ? [...ok].reverse() : ok) fin.set(r.date, r.balance); // 各日の最後の残高
        let at = Date.now();
        for (const [date, actual] of fin) {
          if (reconsOf(acctId).some(x => x.date === date && x.actual === actual)) continue;
          (S.recons[acctId] ||= []).push({ date, actual, book: balanceOf(acctId, date), at: at++, src: 'bank' }); rec++;
        }
        if (rec) await DB.setMeta('recons', S.recons);
      }
      this.raw = null;
      box.innerHTML = `<div class="alert okbox">取り込みが終わりました。${rec ? `明細の残高 ${rec}日分を「口座・照合」に記録しました。差額が0円なら漏れはありません。<button class="link" data-goto="accounts">残高の記録を見る</button>` : ''}</div>`;
    });
  },
};
// 以前のスクショ読み取り機能で箱に入れた明細の画像は片付ける（1回だけ）
async function dropStmtShots() {
  if (await DB.getMeta('stmtShotsGone', false)) return;
  for (const p of (await DB.all('pending')).filter(p => p.kind === 'stmt')) await AIBox.discard(p);
  await DB.setMeta('stmtShotsGone', true, 0);
}
renderers.bank = () => {
  Bank.render();
  Sync.cfg().then(c => { driveClient = c?.clientId || null; if (driveClient) { Drive.setClient(driveClient); Drive.preload(); } });
};
$('#bank-file').addEventListener('change', async e => {
  const f = e.target.files[0]; e.target.value = '';
  if (f) await Bank.load(f);
});
$('#bank-acct').addEventListener('change', () => Bank.open());

// ---------- Suica ----------
function suicaRun(text, parsed) {
  const year = +$('#suica-year').value || new Date().getFullYear();
  const { rows, gaps, sheet, excluded } = parsed || Parsers.parseSuicaSheet(text, year) || Parsers.parseSuica(text, year);
  const box = $('#suica-preview');
  if (!rows.length) { box.innerHTML = '<div class="alert warn">履歴を読み取れませんでした。「月日・種別・利用場所・残高・差額」の表をそのまま貼り付けてください。</div>'; return; }
  const SU = acct('a_suica') ? 'a_suica' : firstOfType('emoney');
  const from = $('#suica-chargefrom').value;
  const ids = extIds();
  const taken = new Set();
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
    // カードの通知・銀行明細で先に登録したチャージと同じなら、1件にまとめる
    const b = tx.kind === 'transfer' && !ids.has(ext) && S.tx.find(x => !taken.has(x.id) && (x.source === 'mail' || x.source === 'bank') && x.kind === 'transfer' && x.toAccountId === SU && x.amount === tx.amount && dayDiff(x.date, tx.date) <= 1 && !hasRef(x, 'suica:'));
    if (b) {
      taken.add(b.id); Object.assign(tx, { accountId: b.accountId });
      tx._apply = async () => { b.refs = [...new Set([...(b.refs || []), ext])]; b.suicaBalance = r.balance; await saveTx(b); };
    }
    return { tx, dup: ids.has(ext), warn: r.gap, r, type: TYPE[r.type], linked: !!b };
  });
  const last = rows.at(-1);
  const nBetween = rows.filter(r => r.between).length;
  const head = sheet
    ? `<div class="alert">鉄道・バスの一覧なので、チャージや物販は含まれません${nBetween ? `（残高の差から、その間にチャージ・物販などが <b>${nBetween}回</b> あったとわかります。チャージは銀行明細の取り込みで、物販はレシートなどで記録されます）` : ''}。${excluded ? `「請求対象外」にチェックのある <b>${excluded}行</b> は読み込んでいません。` : ''}</div>`
    : gaps
    ? `<div class="alert warn">残高が連続しない箇所が <b>${gaps}か所</b> あります（オレンジの行の直前）。履歴の抜けがないか確認し、抜けている期間の履歴も追加で貼り付けてください。</div>`
    : '<div class="alert okbox">残高はすべて連続しています（履歴の抜けなし）。</div>';
  box.innerHTML = head + '<div class="tbl"></div>';
  importTable($('.tbl', box), items, [
    { label: '日付', render: x => x.r.date },
    { label: '種別', render: x => x.type },
    { label: '内容', render: x => x.r.type === 'train' ? `${esc(x.r.from)} → ${esc(x.r.to)}` : esc(x.r.desc) + (x.linked ? '<div class="small ok">🔗 登録済みのチャージと1件にまとめます</div>' : '') },
    { label: '差額', num: true, render: x => `<span class="${x.r.amount > 0 ? 'inc' : 'exp'}">${x.r.amount > 0 ? '+' : ''}${x.r.amount.toLocaleString()}</span>${x.r.inferred ? '<span class="badge">推定</span>' : ''}` },
    { label: '残高', num: true, render: x => yen(x.r.balance) },
  ], () => {
    const book = balanceOf(SU);
    const ok = book === last.balance;
    box.innerHTML = `<div class="alert ${ok ? 'okbox' : 'warn'}">取り込み完了。履歴の最新残高 <b>${yen(last.balance)}</b>（${last.date}）／帳簿上のSuica残高 <b>${yen(book)}</b>
      ${ok ? '— 一致しています。' : `— 差額 ${yen(last.balance - book)}。開始残高の設定や、取り込み前の履歴・未登録の取引がないか確認してください。<button class="link" data-goto="accounts">残高照合へ</button>`}</div>`;
    $('#suica-text').value = '';
    drawMonths('transit'); renderTransit(); renderSuicaHist(); // 上の交通費とSuicaの履歴にすぐ反映
  }, { hideDup: true }); // 取り込み済みの行は出さず、新しい履歴だけを確認する
}
$('#suica-parse').addEventListener('click', () => suicaRun($('#suica-text').value));
$('#suica-file').addEventListener('change', async e => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  const text = Parsers.decode(await file.arrayBuffer());
  $('#suica-text').value = text; suicaRun(text);
});
// Googleドライブのスプレッドシート（鉄道・バスの一覧）を直接読む
const SUICA_SHEET_KEY = 'kakeibo-suica-sheet', SUICA_SHEET_DEFAULT = 'SF(電子マネー)利用履歴_鉄道・バス一覧';
let driveClient = null;
async function suicaSheetRead() {
  const box = $('#suica-preview'), name = $('#suica-sheet').value.trim() || SUICA_SHEET_DEFAULT;
  localStorage.setItem(SUICA_SHEET_KEY, name);
  box.innerHTML = '<div class="alert">Googleドライブでスプレッドシートを探しています…</div>';
  try {
    const files = await Drive.findSheets(name);
    if (!files.length) { box.innerHTML = `<div class="alert warn">「${esc(name)}」という名前のスプレッドシートが見つかりません。名前を確かめてください（名前の一部でも探せます）。</div>`; return; }
    const f = files.find(x => x.name === name) || files[0];
    const csvText = await Drive.sheetCsv(f.id);
    const res = Parsers.parseSuicaSheet(csvText, +$('#suica-year').value || new Date().getFullYear());
    if (!res?.rows.length) { box.innerHTML = `<div class="alert warn">「${esc(f.name)}」から履歴を読み取れませんでした。1枚目のシートに「乗車日・乗車駅・降車駅・運賃・残額」の見出しがあるか確かめてください。</div>`; return; }
    $('#suica-text').value = '';
    suicaRun('', res);
    box.insertAdjacentHTML('afterbegin', `<div class="alert okbox">Googleドライブの「${esc(f.name)}」（${esc(new Date(f.modifiedTime).toLocaleString('ja-JP'))} 更新）から ${res.rows.length}行を読み取りました。${files.length > 1 ? `同じ名前を含むスプレッドシートが ${files.length}件あったので、${f.name === name ? '名前が完全に一致する' : '更新が一番新しい'}ものを使いました。` : ''}</div>`);
  } catch (err) {
    console.error(err);
    box.innerHTML = `<div class="alert warn">${esc(err.auth ? 'Googleへのログインが切れました。もう一度「ドライブから読み取る」を押してください' : /\(403\)/.test(err.message) ? 'ドライブのファイルを読む許可がありません。もう一度「ドライブから読み取る」を押して、許可の画面でチェックを入れてください' : err.message)}</div>`;
  }
}
$('#suica-sheet-read').addEventListener('click', () => {
  if (!driveClient) return toast('先に「設定」でGoogleドライブ同期を設定してください（同じGoogleアカウントのドライブを読みます）');
  Drive.setClient(driveClient);
  // 読む許可がまだ（または切れた）なら、押した直後にGoogleの許可画面を出す（待ち処理の後だとブラウザに止められる）
  if (!Drive.canRead() || !Drive.tokenValid()) {
    if (Drive.usesRedirect()) toast('Googleの許可画面に移動します。戻ったら、もう一度「ドライブから読み取る」を押してください');
    Drive.signIn(false, 'read').then(suicaSheetRead, err => toast(err.message));
    return;
  }
  suicaSheetRead();
});
// ---------- えきねっと（メールをまとめたスプレッドシートから自動で取り込み）----------
const EKI_KEY = 'kakeibo-ekinet', EKI_SHEET_DEFAULT = 'えきねっと購入履歴', EKI_PAYEE = 'えきねっと（JR東日本）';
// 書き込み先：メインのアカウントの既存の表（Suicaの一覧）の「えきねっと」タブ。タブが空なら1枚目のシートを読む
const ekiCfg = () => {
  let c = {}; try { c = JSON.parse(localStorage.getItem(EKI_KEY)) || {}; } catch { }
  if (c.tab === undefined) { c.tab = 'えきねっと'; if (!c.sheet || c.sheet === EKI_SHEET_DEFAULT) c.sheet = SUICA_SHEET_DEFAULT; }
  return { sheet: SUICA_SHEET_DEFAULT, auto: false, ...c };
};
const ekiSetCfg = c => localStorage.setItem(EKI_KEY, JSON.stringify({ ...ekiCfg(), ...c }));
const ekiMemo = r => [r.ride ? `乗車 ${+r.ride.slice(5, 7)}/${+r.ride.slice(8, 10)}` : '', r.from || r.to ? `${r.from}${r.dep ? ' ' + r.dep : ''}→${r.to}${r.arr ? ' ' + r.arr : ''}` : '',
  r.train, [r.seat, r.disc].filter(Boolean).join('・'), r.rsv ? `予約番号${r.rsv}` : ''].filter(Boolean).join(' ');
// メールのカード（ブランド・下4桁）から口座を決める。見つからなければ最初のクレジットカード
// ekiPay：メールの下4桁で口座が確かめられた印（付いた取引の口座は、別のカードの通知では動かさない）
const ekiPayAcct = r => (r.last4 && acctFor(`末尾${r.last4}`, ['card', 'bank'])) || null;
const ekiAcct = r => ekiPayAcct(r) || acctFor(r.brand, ['card']) || firstOfType('card', 'a_cash');
// ekiAt：購入・変更した日時の記録。カードの利用通知は、この日時が合う切符にだけ付ける
// えきねっとの日時 at と通知 r の時刻の差（分）。12時間より離れていれば Infinity
const ekiGap = (at, r) => {
  if (at.length < 16 || !r.time) return dayDiff(at.slice(0, 10), r.date) <= 1 ? 720 : Infinity;
  const g = Math.abs(Date.parse(`${at.slice(0, 10)}T${at.slice(11, 16)}:00`) - Date.parse(`${r.date}T${r.time}:00`)) / 60000;
  return g <= 720 ? g : Infinity;
};
// 表の行 → 帳簿の変更（まだ保存しない）
function ekinetBuild(rows) {
  const done = extIds(), saves = new Map(), out = { add: 0, upd: 0, refund: 0, link: 0, skip: 0, fix: 0, pre: [], del: [] };
  const open = new Map(); // 予約番号 → いま有効な購入の取引（払戻で閉じる）
  for (const t of [...S.tx].filter(t => t.ekiRsv && !t.ekiClosed).sort((a, b) => a.date.localeCompare(b.date))) open.set(t.ekiRsv, t);
  const save = t => saves.set(t.id || t, t);
  const cat = c => S.cats.income.includes(c) ? c : '未分類';
  const mark = (t, r) => { t.refs = [...new Set([...(t.refs || []), `ekinet:${r.mail}`])]; };
  // 表に手で書いた行（メールIDが空だったもの）と、あとから届いたメールの行が同じ内容なら、二重に登録しない
  const byHand = k => /^ekinet:manual-/.test(k || '');
  const twin = (r, kind) => r.rsv && [...S.tx, ...saves.values()].find(t => t.ekiRsv === r.rsv && t.kind === kind && t.amount === r.amount && dayDiff(r.at.slice(0, 10), t.date) <= 3
    && (/^manual-/.test(r.mail) || [t.extId, ...(t.refs || [])].some(byHand)));
  // カードの利用通知から先に登録した、同じ購入・変更の支出
  const mailTx = (r, account) => S.tx.filter(t => t.source === 'mail' && t.kind === 'expense' && t.accountId === account && t.amount === r.amount && !t.ekiRsv && !out.del.includes(t.id)
    && ekiGap(r.at, { date: t.date, time: normTime(t.time) }) < Infinity && nameSim(t.payee, EKI_PAYEE)).sort((a, b) => ekiGap(r.at, a) - ekiGap(r.at, b))[0];
  const buy = (r, note) => {
    const date = r.at.slice(0, 10), time = r.at.slice(11, 16);
    let accountId = ekiAcct(r);
    if (/^manual-/.test(r.mail) && !r.last4 && !r.brand) {
      // カードを書いていない手入力の行：同じ金額のカード通知の口座、無ければ前回えきねっとで使った口座にする
      const hit = S.tx.find(t => t.source === 'mail' && t.kind === 'expense' && t.amount === r.amount && !t.ekiRsv && dayDiff(date, t.date) <= 1 && nameSim(t.payee, EKI_PAYEE));
      const last = S.tx.filter(t => t.source === 'ekinet' && t.kind === 'expense').sort((a, b) => b.date.localeCompare(a.date))[0];
      accountId = hit?.accountId || last?.accountId || accountId;
    }
    // デビット払い（銀行口座）で、銀行明細から先に登録済みなら、それに区間・列車を付け足す
    // カードの利用通知から先に登録済みなら、それをえきねっとの取引にする（変更・払戻もこの取引に反映される）
    const ml = S.tx.find(t => t.source === 'mail' && t.kind === 'expense' && t.accountId === accountId && t.amount === r.amount && !t.ekiRsv && dayDiff(date, t.date) <= 1 && nameSim(t.payee, EKI_PAYEE));
    if (ml) {
      ml.refs = [...new Set([...(ml.refs || []), ml.extId])];
      Object.assign(ml, { source: 'ekinet', extId: `ekinet:${r.mail}`, date, time, ekiRsv: r.rsv, ekiPay: !!ekiPayAcct(r), ekiAt: [r.at], ekiChk: 1, category: '交通費', transit: { from: r.from, to: r.to }, memo: ekiMemo(r) });
      save(ml); out.link++; return ml;
    }
    const bank = acct(accountId)?.type === 'bank' && S.tx.find(t => t.kind === 'expense' && t.accountId === accountId && t.amount === r.amount && !t.ekiRsv
      && t.source === 'bank' && debitNear(date, t.date) && nameSim(t.payee, EKI_PAYEE));
    if (bank) {
      Object.assign(bank, { ekiRsv: r.rsv, ekiAt: [r.at], transit: { from: r.from, to: r.to }, memo: [bank.memo, ekiMemo(r)].filter(Boolean).join(' / ') });
      mark(bank, r); save(bank); out.link++; return bank;
    }
    const tx = { kind: 'expense', date, time, amount: r.amount, accountId, category: '交通費', payee: EKI_PAYEE, transit: { from: r.from, to: r.to },
      memo: [ekiMemo(r), note].filter(Boolean).join(' '), source: 'ekinet', extId: `ekinet:${r.mail}`, ekiRsv: r.rsv, ekiPay: !!ekiPayAcct(r), ekiAt: [r.at], ekiChk: 1 };
    save(tx); out.add++; return tx;
  };
  // 前の版で取り込んだ取引（ekiPay がまだ無いもの）：最後の申込・変更のカードに口座を合わせる（1回だけ）
  for (const t of open.values()) {
    if (t.source !== 'ekinet' || t.ekiPay != null) continue;
    const ids = [t.extId, ...(t.refs || [])], r = rows.filter(r => r.kind !== '払戻' && ids.includes(`ekinet:${r.mail}`)).at(-1), a = r && ekiPayAcct(r);
    if (!a) continue;
    if (t.accountId !== a) { t.accountId = a; out.fix++; }
    t.ekiPay = true; save(t);
  }
  for (const t of S.tx) { // 前の版で取り込んだ取引に、購入・変更の日時を補う
    if (!t.ekiRsv || t.kind !== 'expense' || t.ekiAt) continue;
    const ids = [t.extId, ...(t.refs || [])], at = rows.filter(r => r.kind !== '払戻' && ids.includes(`ekinet:${r.mail}`)).map(r => r.at);
    if (at.length) { t.ekiAt = at; save(t); }
  }
  for (const r of rows) {
    if (done.has(`ekinet:${r.mail}`)) continue;
    const cur = r.rsv ? open.get(r.rsv) : null;
    const same = r.kind === '申込' ? twin(r, 'expense') : r.kind === '払戻' && r.amount > 0 ? twin(r, 'income') : null;
    if (same) { mark(same, r); save(same); continue; }
    if (r.kind === '申込') { if (r.amount > 0) { const t = buy(r); if (r.rsv) open.set(r.rsv, t); } else out.skip++; }
    else if (r.kind === '変更') {
      // 元の申込が取り込み前（開始日より前に購入）：変更メールには変更後の総額しか無く、実際に動いた差額が分からない。
      // 総額を支出にすると元の購入分を二重に数えるので登録しない（状況の欄に出すので、差額は必要なら手入力）
      // ただし、同じころに同じカード・同じ金額の利用通知があれば、変更後の代金が請求されているので、その支出をこの切符にする
      if (!cur) {
        const pay = ekiPayAcct(r);
        if (r.rsv && pay && mailTx(r, pay)) open.set(r.rsv, buy(r)); else out.pre.push(r);
        continue;
      }
      // もっと新しい変更まで反映済みなら、古い変更で書き戻さない
      if (cur.source === 'ekinet' && cur.ekiAt?.some(a => a > r.at)) { mark(cur, r); save(cur); continue; }
      const before = cur.amount, diff = r.amount - before, pay = ekiPayAcct(r);
      if (cur.source !== 'ekinet' && pay && pay !== cur.accountId && r.amount > 0) {
        // 銀行明細から登録した購入を、別のカードに変えた：元の代金は明細のとおり残し（戻ってきた分は明細か取消の通知で入る）、変更後の代金を新しいカードの支出にする
        cur.ekiClosed = true; save(cur);
        open.set(r.rsv, buy(r, '（支払いのカードを変更）')); continue;
      }
      Object.assign(cur, { transit: { from: r.from, to: r.to } });
      if (cur.source === 'ekinet') {
        // えきねっとから登録した購入（クレジットカードなど）は、元の取引を変更後の内容で上書きする（日時も変更した日にする）
        // ※取引を消して作り直すと、元の申込メールが未処理に戻って次の取り込みでまた登録されるので、同じ取引を書き換える
        cur.memo = [ekiMemo(r), diff ? `（変更 ${yen(before)}→${yen(r.amount)}）` : ''].filter(Boolean).join(' ');
        if (r.amount > 0) cur.amount = r.amount;
        if (pay) { cur.accountId = pay; cur.ekiPay = true; } // 支払いのカードを変えたときは、口座も変更後のカードにする
        cur.date = r.at.slice(0, 10); cur.time = r.at.slice(11, 16);
        cur.ekiAt = [...(cur.ekiAt || []), r.at];
        // 変更後の代金を、利用通知から別の支出として登録済みなら、1つにまとめる
        const ml = mailTx(r, cur.accountId);
        if (ml && !ml.billedAt && !ml.fileId) { cur.refs = [...new Set([...(cur.refs || []), ml.extId, ...(ml.refs || [])])]; out.del.push(ml.id); }
        mark(cur, r); save(cur); out.upd++;
      } else {
        // 銀行明細の取引は金額を変えず、差額を別に記録する
        cur.memo = [String(cur.memo || '').replace(/乗車 [\s\S]*$/, '').trim(), ekiMemo(r)].filter(Boolean).join(' / ');
        mark(cur, r); save(cur); out.upd++;
        if (diff) save({ kind: diff > 0 ? 'expense' : 'income', date: r.at.slice(0, 10), time: r.at.slice(11, 16), amount: Math.abs(diff), accountId: cur.accountId,
          category: diff > 0 ? '交通費' : cat('返金'), payee: `${EKI_PAYEE}（変更の差額）`, memo: ekiMemo(r), source: 'ekinet', extId: `ekinet:${r.mail}:diff`, ekiRsv: r.rsv });
      }
    } else if (r.kind === '払戻') {
      if (cur) { cur.ekiClosed = true; mark(cur, r); save(cur); open.delete(r.rsv); }
      if (r.amount > 0) {
        save({ kind: 'income', date: r.at.slice(0, 10), time: r.at.slice(11, 16), amount: r.amount, accountId: cur?.accountId || ekiAcct(r), category: cat('返金'),
          payee: `${EKI_PAYEE}の払い戻し`, memo: [ekiMemo(r), r.fee ? `払戻手数料 ${yen(r.fee)}` : ''].filter(Boolean).join(' '), source: 'ekinet', extId: `ekinet:${r.mail}`, ekiRsv: r.rsv, ekiClosed: true });
        out.refund++;
      } else if (!cur) out.skip++;
    }
  }
  out.pre = out.pre.filter(r => !open.has(r.rsv));
  // 申込の行が無い切符の変更：カードの通知と照合するときに使う
  const bought = new Set(rows.filter(r => r.kind === '申込').map(r => r.rsv));
  const chg = rows.filter(r => r.kind === '変更' && r.rsv && !bought.has(r.rsv)).map(r => ({ mail: r.mail, at: r.at, rsv: r.rsv, amount: r.amount, last4: r.last4, from: r.from, to: r.to, memo: ekiMemo(r) }));
  return { saves: [...saves.values()], chg, ...out };
}
async function ekinetSave(b) {
  for (const t of b.saves) await saveTx(t);
  for (const id of b.del) await deleteTx(id);
  await DB.setMeta('ekiChg', b.chg);
}
let ekiRunning = false;
// interactive=false：アプリを開いたとき・同期のたびの自動実行（ログインが切れていれば何もしない）
async function ekinetRun({ interactive = false } = {}) {
  if (ekiRunning) return; ekiRunning = true;
  const status = m => { const el = $('#eki-status'); if (el) el.innerHTML = m; };
  try {
    const c = ekiCfg();
    if (!interactive && (!c.auto || !driveClient || !Drive.canRead() || !Drive.tokenValid())) return;
    if (!interactive && Date.now() - (c.last || 0) < 10 * 60000) return; // 10分に1回まで
    status('えきねっと購入履歴を確認しています…');
    const files = await Drive.findSheets(c.sheet);
    const f = files.find(x => x.name === c.sheet) || files[0];
    if (!f) { status(`「${esc(c.sheet)}」というスプレッドシートが見つかりません。名前を確かめてください。`); return; }
    const rows = Parsers.parseEkinetSheet(c.tab ? await Drive.sheetValues(f.id, c.tab) : await Drive.sheetCsv(f.id));
    if (!rows) { status(`「${esc(f.name)}」の${c.tab ? `「${esc(c.tab)}」タブ` : '1枚目のシート'}の形が違います（「予約番号」「メールID」の見出しが必要です。メールIDの中身は空でもかまいません）。スクリプトの setup を実行したか確かめてください。`); return; }
    const b = ekinetBuild(rows);
    await ekinetSave(b);
    ekiSetCfg({ auto: true, last: Date.now() });
    const msg = [b.add && `購入 ${b.add}件`, b.link && `登録済みの取引に区間を追加 ${b.link}件`, b.upd && `変更 ${b.upd}件`, b.fix && `支払いのカードに口座を合わせた ${b.fix}件`, b.refund && `払い戻し ${b.refund}件`].filter(Boolean).join('・');
    const pre = [...new Map(b.pre.map(r => [r.rsv, r])).values()];
    status(`${new Date().toLocaleString('ja-JP')} に確認しました（表の行 ${rows.length}件）。${msg ? `登録：${msg}` : '新しいメールはありませんでした'}`
      + (pre.length ? `<br><span class="small">元の申込が取り込み前の変更は登録していません（${pre.map(r => esc(`予約番号${r.rsv} ${r.from}→${r.to} 変更後 ${yen(r.amount)}`)).join('、')}）。変更後の代金のカード利用通知が届いていれば、通知の取り込みで登録します。通知が無く差額の請求があれば「取引一覧」の「＋ 手入力」で入れてください。</span>` : '')
      + (rows.bad?.length ? `<div class="alert warn">表に読めない行が ${rows.bad.length}件あります。<ul>${rows.bad.slice(0, 20).map(x => `<li>${x.line}行目：${esc(x.why)}</li>`).join('')}</ul></div>` : ''));
    if (msg) { toast(`えきねっと：${msg}`); refreshPayeeList(); if (!($('#suica-preview')?.childElementCount)) renderers[currentView]?.(); }
  } catch (err) {
    console.error(err);
    status(esc(err.auth ? 'Googleへのログインが切れています。「今すぐ取り込む」を押してください' : /\(403\)/.test(err.message) ? 'ドライブのファイルを読む許可がありません。「今すぐ取り込む」を押して許可してください' : err.message));
    if (interactive) toast(err.message);
  } finally { ekiRunning = false; }
}
$('#eki-run').addEventListener('click', () => {
  if (!driveClient) return toast('先に「設定」でGoogleドライブ同期を設定してください');
  ekiSetCfg({ sheet: $('#eki-sheet').value.trim() || SUICA_SHEET_DEFAULT, tab: $('#eki-tab').value.trim() });
  Drive.setClient(driveClient);
  if (!Drive.canRead() || !Drive.tokenValid()) {
    if (Drive.usesRedirect()) toast('Googleの許可画面に移動します。戻ったら、もう一度「今すぐ取り込む」を押してください');
    Drive.signIn(false, 'read').then(() => ekinetRun({ interactive: true }), err => toast(err.message));
    return;
  }
  ekinetRun({ interactive: true });
});
$('#eki-copy').addEventListener('click', async () => {
  try {
    const code = await (await fetch('tools/ekinet-to-sheet.gs', { cache: 'no-cache' })).text();
    await navigator.clipboard.writeText(code);
    toast('スクリプトをコピーしました。Apps Scriptに貼り付けてください');
  } catch (err) { toast('コピーできませんでした：' + err.message); }
});
function suicaInit() {
  if (!$('#eki-sheet').value) { const c = ekiCfg(); $('#eki-sheet').value = c.sheet; $('#eki-tab').value = c.tab; }
  if (!$('#suica-year').value) $('#suica-year').value = new Date().getFullYear();
  if (!$('#suica-sheet').value) $('#suica-sheet').value = localStorage.getItem(SUICA_SHEET_KEY) || SUICA_SHEET_DEFAULT;
  Sync.cfg().then(c => { driveClient = c?.clientId || null; if (driveClient) { Drive.setClient(driveClient); Drive.preload(); } });
  $('#suica-chargefrom').innerHTML = acctOptions($('#suica-chargefrom').value || firstOfType('card', 'a_cash'));
}

// ---------- 交通費 ----------
function transitRows() {
  const m = $('#transit-month').value;
  return S.tx.filter(t => t.kind === 'expense' && t.category === '交通費' && (!m || t.date.startsWith(m)) && (!$('#transit-only-reimb').checked || t.reimburse))
    .sort((a, b) => a.date.localeCompare(b.date) || a.createdAt - b.createdAt);
}
let transitInit = false;
renderers.transit = () => {
  if (!transitInit) { transitInit = true; if (!$('#transit-month').value) $('#transit-month').value = thisMonth(); }
  drawMonths('transit');
  renderTransit(); renderSuicaHist(); suicaInit();
};
// 枠の中でスクロールする表：月などの条件を変えたときだけ先頭に戻す（メモの編集や削除では位置を保つ）
function boxTop(table, key) {
  const w = table.parentElement;
  if (w.dataset.key !== key) { w.dataset.key = key; w.scrollTop = 0; }
}
function renderTransit() {
  const rows = transitRows();
  const total = rows.reduce((s, t) => s + t.amount, 0);
  const reimb = rows.filter(t => t.reimburse).reduce((s, t) => s + t.amount, 0);
  $('#transit-summary').innerHTML = [['交通費合計', yen(total)], ['うち精算対象', yen(reimb)], ['件数', rows.length + ' 件']]
    .map(([l, v]) => `<div class="card"><div class="label">${l}</div><div class="value">${v}</div></div>`).join('');
  $('#transit-table').innerHTML = `<tr><th>精算</th><th>日付</th><th>区間</th><th>内容</th><th>支払元</th><th class="num">金額</th><th>メモ（用務先など）</th><th></th></tr>` +
    rows.map(t => `<tr data-id="${t.id}"><td><input type="checkbox" class="rb" ${t.reimburse ? 'checked' : ''}></td><td>${t.date}</td>
      <td>${esc(t.transit?.from || '')}${t.transit?.from || t.transit?.to ? ' → ' : ''}${esc(t.transit?.to || '')}</td>
      <td>${esc(t.payee || '')}</td><td>${esc(acctName(t.accountId))}</td><td class="num">${yen(t.amount)}</td>
      <td><input class="mm" value="${esc(t.memo || '')}" style="width:100%"></td>
      <td><button class="small secondary tdel" title="この交通費の取引を削除します">削除</button></td></tr>`).join('') +
    (rows.length ? '' : `<tr><td colspan="8" class="muted">${$('#transit-month').value ? 'この月の' : ''}交通費はありません（カテゴリ「交通費」の支出が表示されます）。</td></tr>`);
  boxTop($('#transit-table'), `${$('#transit-month').value}|${$('#transit-only-reimb').checked}`);
}
// モバイルSuicaの履歴：Suica口座に関わる取引を古い順に足し引きして、各取引の後の残高を出す（表示は新しい順）
function suicaAcct() { return acct('a_suica') ? 'a_suica' : S.accounts.find(a => a.type === 'emoney' && /suica|スイカ/i.test(a.name))?.id || null; }
function renderSuicaHist() {
  const SU = suicaAcct(), box = $('#suica-hist'), m = $('#transit-month').value;
  if (!SU) { box.innerHTML = '<tr><td class="muted">Suicaの口座がありません（「口座・照合」で電子マネーの口座「モバイルSuica」を追加してください）。</td></tr>'; $('#suica-hist-summary').innerHTML = ''; return; }
  const list = S.tx.filter(t => t.accountId === SU || t.toAccountId === SU)
    .sort((a, b) => a.date.localeCompare(b.date) || normTime(a.time).localeCompare(normTime(b.time)) || (a.createdAt || 0) - (b.createdAt || 0));
  let bal = acct(SU).initial || 0, lastOff = null, firstOff = null;
  const rows = list.map(t => {
    const d = t.kind === 'transfer' ? (t.toAccountId === SU ? t.amount : 0) - (t.accountId === SU ? t.amount : 0) : t.kind === 'income' ? t.amount : -t.amount;
    bal += d;
    const type = isAdj(t) ? '残高調整' : t.kind === 'transfer' ? (d > 0 ? 'チャージ' : '移動') : t.kind === 'income' ? '払い戻し'
      : t.transit?.from || t.transit?.to ? (t.payee === 'バス' ? 'バス' : '鉄道') : t.payee === 'バス' ? 'バス' : '物販';
    const what = t.transit?.from || t.transit?.to ? `${t.transit.from || ''} → ${t.transit.to || ''}`
      : t.kind === 'transfer' ? `${acctName(d > 0 ? t.accountId : t.toAccountId)}${d > 0 ? 'から' : 'へ'}` : t.payee || '';
    // 残高調整の分は、履歴とのずれが変わっても ⚠ にしない
    if (isAdj(t) && lastOff != null) { lastOff -= d; if (firstOff != null) firstOff -= d; }
    const sb = t.suicaBalance, off = sb != null ? sb - bal : null;
    let jump = false;
    if (off != null) { if (firstOff == null) firstOff = off; else jump = off !== lastOff; lastOff = off; }
    return { t, d, bal, type, what, jump, prevOff: jump ? off : null };
  });
  // 残高調整は表示しない（残高の計算には含める）
  const shown = rows.filter(r => !isAdj(r.t) && (!m || r.t.date.startsWith(m))).reverse();
  const use = shown.filter(r => r.d < 0 && r.type !== '移動' && r.type !== '残高調整').reduce((s, r) => s - r.d, 0);
  const chg = shown.filter(r => r.type === 'チャージ').reduce((s, r) => s + r.d, 0);
  const note = lastOff ? `<p class="alert warn small">帳簿の残高は、取り込んだSuicaの履歴の残高より <b>${yen(Math.abs(lastOff))}</b> ${lastOff > 0 ? '少なく' : '多く'}なっています。${lastOff === firstOff ? '取り込んだ履歴より前の残高が帳簿に入っていないためです。「口座・照合」でモバイルSuicaの開始残高を直すか、前の履歴も取り込むと合います。' : '⚠ の行の前に、帳簿に無いチャージや支払いがあります（物販は、レシートなど別の取り込みで登録されているか確認してください）。'}<button class="link" data-goto="accounts">口座・照合へ</button></p>` : '';
  $('#suica-hist-summary').innerHTML = [[m ? 'この月の利用' : '利用の合計', yen(use)], [m ? 'この月のチャージ' : 'チャージの合計', yen(chg)], ['現在の残高（帳簿）', yen(balanceOf(SU))]]
    .map(([l, v]) => `<div class="card"><div class="label">${l}</div><div class="value">${v}</div></div>`).join('') + (note ? `<div style="grid-column:1/-1">${note}</div>` : '');
  box.innerHTML = `<tr><th>日付</th><th>種別</th><th>内容</th><th class="num">入金・利用</th><th class="num">残高</th><th>入力元</th></tr>` +
    shown.map(r => {
      const sb = r.t.suicaBalance, off = r.jump;
      return `<tr data-id="${r.t.id}"><td class="nowrap">${r.t.date.slice(5).replace('-', '/')}${r.t.date.slice(0, 4) !== String(new Date().getFullYear()) ? `<div class="small muted">${r.t.date.slice(0, 4)}年</div>` : ''}</td>
        <td>${r.type}</td><td>${esc(r.what)}${r.t.memo && r.type !== '鉄道' ? `<div class="small muted">${esc(r.t.memo)}</div>` : ''}</td>
        <td class="num"><span class="${r.d > 0 ? 'inc' : 'exp'}">${r.d > 0 ? '+' : '−'}${yen(Math.abs(r.d))}</span></td>
        <td class="num">${yen(r.bal)}${off ? `<div class="small ng" title="この行の前に帳簿に無い取引があります">⚠ 履歴では ${yen(sb)}</div>` : ''}</td>
        <td class="small">${esc(SOURCE[r.t.source] || r.t.source || '')}</td></tr>`;
    }).join('') +
    (shown.length ? '' : `<tr><td colspan="6" class="muted">${m ? 'この月の' : ''}Suicaの取引はありません。下の「モバイルSuica 利用履歴の取り込み」から取り込めます。</td></tr>`);
  boxTop(box, m);
}
['#transit-month', '#transit-only-reimb'].forEach(s => $(s).addEventListener('change', renderers.transit));
$('#transit-table').addEventListener('click', async e => {
  if (!e.target.classList.contains('tdel')) return;
  const t = S.tx.find(x => x.id === e.target.closest('tr[data-id]')?.dataset.id); if (!t) return;
  const what = t.transit?.from || t.transit?.to ? `${t.transit.from || ''} → ${t.transit.to || ''}` : t.payee || '';
  if (!confirm(`${stamp(t.date, t.time)} ${what} ${yen(t.amount)} を削除しますか？（元に戻せません）`)) return;
  await deleteTx(t.id); toast('削除しました'); renderTransit(); renderSuicaHist();
});
$('#transit-table').addEventListener('change', async e => {
  const tr = e.target.closest('tr[data-id]'); if (!tr) return;
  const t = S.tx.find(x => x.id === tr.dataset.id);
  if (e.target.classList.contains('rb')) t.reimburse = e.target.checked;
  if (e.target.classList.contains('mm')) t.memo = e.target.value.trim();
  await saveTx(t); renderTransit(); renderSuicaHist();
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
  download(`交通費_${$('#transit-month').value || '全期間'}.csv`, '﻿' + lines.map(r => r.map(csvCell).join(',')).join('\r\n'), 'text/csv');
});

// ---------- 口座・照合 ----------
// ---------- 差異の記録 ----------
// 原因の分からない差額を、残高の記録（recons）に gap として残す。残高も取引も変えない
// gap = { st: 'open' 調査中 / 'done' 解決済み / 'off' 取り消し, d: 記録した時の差額, memo, mAt: 更新時刻, doneAt }
const signed = n => (n > 0 ? '+' : '') + yen(n);
const txEffect = (t, id) => t.kind === 'transfer' ? (t.toAccountId === id ? t.amount : 0) - (t.accountId === id ? t.amount : 0)
  : t.accountId !== id ? 0 : t.kind === 'income' ? t.amount : -t.amount;
// いま残っている差額。記録した後に足した残高調整（原因の解明ではない）と、同じ日の記録時刻より後の取引は数えない
function gapNow(id, r) {
  const w = new Date(r.at), p = n => String(n).padStart(2, '0');
  const sameDay = r.date === `${w.getFullYear()}-${p(w.getMonth() + 1)}-${p(w.getDate())}`, hm = `${p(w.getHours())}:${p(w.getMinutes())}`;
  let book = balanceOf(id, r.date);
  for (const t of S.tx) {
    if (t.date > r.date || !((t.createdAt || 0) > r.at)) continue;
    if (isAdj(t) || (sameDay && t.date === r.date && normTime(t.time) > hm)) book -= txEffect(t, id);
  }
  return r.actual - book;
}
const gapList = st => S.accounts.flatMap(a => reconsOf(a.id).filter(r => r.gap?.st === st).map(r => ({ id: a.id, r })))
  .sort((a, b) => b.r.date.localeCompare(a.r.date) || b.r.at - a.r.at);
async function setGap(id, at, patch) {
  const r = (S.recons[id] || []).find(x => x.at === at); if (!r) return;
  r.gap = { ...r.gap, ...patch, mAt: Date.now() };
  await DB.setMeta('recons', S.recons);
  renderers.accounts();
}
const askGapMemo = (id, d, memo = '') => prompt(`「${acctName(id)}」の差額 ${signed(d)} を「原因不明の差異」として記録します。\n残高や取引は変わりません。\n\nメモ（心当たりなど。空欄でも記録できます）`, memo);
// 差額と金額が合う取引を、記録日までの約2か月から探す
function gapClues(id, r, d) {
  if (!d) return '';
  const since = new Date(new Date(r.date + 'T00:00:00Z') - 62 * 86400000).toISOString().slice(0, 10), out = [];
  for (const t of S.tx) {
    if (isAdj(t) || t.date > r.date || t.date < since) continue;
    const e = txEffect(t, id);
    const why = e ? (e === -d ? 'この口座に余分に登録されているかも（二重登録・口座ちがい）' : e * 2 === -d ? '支出と収入が逆かも' : '')
      : t.kind !== 'transfer' && txEffect(t, t.accountId) === d ? 'この口座の取引かも（別の口座に登録されている）' : '';
    if (why) out.push({ t, why });
  }
  out.sort((a, b) => b.t.date.localeCompare(a.t.date));
  return `<details class="gap-clue"><summary>手がかり（金額が合う取引 ${out.length}件）</summary>${out.length
    ? `<ul>${out.slice(0, 8).map(({ t, why }) => `<li>${t.date}　${esc(t.payee || KIND[t.kind])}　${yen(t.amount)}（${esc(acctName(t.accountId))}）<div class="small muted">${why}</div></li>`).join('')}</ul>${out.length > 8 ? `<p class="small muted">ほか ${out.length - 8}件</p>` : ''}`
    : `<p class="small muted">金額が合う取引は見つかりませんでした。${d < 0 ? '登録していない支払いがないか' : '登録していない返金・入金がないか'}、明細と見比べてください。</p>`}</details>`;
}
function drawGaps() {
  const open = gapList('open'), done = gapList('done');
  const head = '<tr><th>記録した日</th><th>口座</th><th class="num">記録した時の差額</th><th class="num">いまの差額</th><th>メモ</th><th></th></tr>';
  const row = ({ id, r }, fin) => {
    const now = gapNow(id, r), adj = balanceOf(id, r.date) === r.actual && now !== 0;
    return `<tr data-id="${id}" data-at="${r.at}"><td class="nowrap">${r.date}</td><td>${esc(acctName(id))}</td><td class="num">${signed(r.gap.d)}</td>
      <td class="num">${now === 0 ? '<span class="ok">0円 ✓</span>' : `<span class="ng">${signed(now)}</span>`}${adj ? '<div class="small muted">残高調整で合わせ済み</div>' : ''}</td>
      <td><input class="gap-memo" value="${esc(r.gap.memo || '')}" placeholder="心当たり・調べたこと" aria-label="メモ">${fin ? `<div class="small muted">${r.gap.doneAt ? `${r.gap.doneAt} に解決済み` : '解決済み'}</div>` : now === 0 ? '<div class="small ok">差額がなくなりました。「解決済みにする」を押してください</div>' : gapClues(id, r, now)}</td>
      <td class="nowrap">${fin ? '<button class="small secondary gap-reopen">調査中に戻す</button>' : '<button class="small gap-done">解決済みにする</button> <button class="small secondary gap-off">記録を取り消す</button>'}</td></tr>`;
  };
  $('#gap-table').innerHTML = open.length ? head + open.map(g => row(g)).join('') : '<tr><td class="muted">調査中の差異はありません</td></tr>';
  $('#gap-done-box').hidden = !done.length;
  $('#gap-done-box summary').textContent = `解決済みの差異（${done.length}件）`;
  $('#gap-done-table').innerHTML = head + done.map(g => row(g, true)).join('');
  stackTable($('#gap-table')); stackTable($('#gap-done-table'));
}
$('#gap-panel').addEventListener('change', e => {
  const tr = e.target.closest('tr[data-at]');
  if (tr && e.target.classList.contains('gap-memo')) setGap(tr.dataset.id, +tr.dataset.at, { memo: e.target.value.trim() });
});
$('#gap-panel').addEventListener('click', async e => {
  const tr = e.target.closest('tr[data-at]'); if (!tr || !e.target.matches('button')) return;
  const id = tr.dataset.id, at = +tr.dataset.at, memo = $('.gap-memo', tr).value.trim();
  if (e.target.classList.contains('gap-done')) {
    const m = prompt('解決済みにします。分かった原因などがあれば、メモに残せます。', memo); if (m == null) return;
    await setGap(id, at, { st: 'done', memo: m.trim(), doneAt: today() }); toast('解決済みにしました');
  } else if (e.target.classList.contains('gap-reopen')) await setGap(id, at, { st: 'open', memo, doneAt: '' });
  else if (e.target.classList.contains('gap-off')) {
    if (!confirm('差異の記録を取り消しますか？\n残高の記録そのものは「日付を指定して残高を記録」の表に残ります。')) return;
    await setGap(id, at, { st: 'off' });
  }
});
renderers.accounts = () => {
  drawGaps();
  $('#recon-table').innerHTML = `<tr><th>口座</th><th class="num">帳簿残高</th><th>実際の残高</th><th class="num">差額</th><th>前回照合</th><th></th></tr>` +
    S.accounts.map(a => {
      const r = reconsOf(a.id).at(-1);
      const inv = a.type === 'invest';
      return `<tr data-id="${a.id}"><td>${esc(a.name)}${inv ? '<div class="small muted">帳簿残高＝入金額（元本）</div>' : ''}</td><td class="num">${yen(balanceOf(a.id))}</td>
        <td><input class="actual amt" inputmode="numeric" placeholder="${inv ? '評価額' : '実残高'}"></td><td class="num diff">—</td>
        <td>${r ? `${r.date}　${inv ? `<span class="${r.actual >= r.book ? 'inc' : 'exp'}">評価損益 ${r.actual >= r.book ? '+' : ''}${yen(r.actual - r.book)}</span>` : r.actual === r.book ? '<span class="ok">一致</span>' : `<span class="ng">${yen(r.actual - r.book)}</span>${{ open: '（調査中）', done: '（解決済み）' }[r.gap?.st] || ''}`}` : '<span class="muted">未照合</span>'}</td>
        <td class="recon-ops"><button class="small rec" disabled>${inv ? '評価額を記録' : '照合を記録'}</button>${inv ? '' : ' <button class="small secondary gap" disabled title="残高は直さず、原因不明の差額として記録に残します">差異として記録</button> <button class="small secondary adj" disabled>差額を調整</button>'}</td></tr>`;
    }).join('');
  // 日付を指定した残高の記録
  const bf = $('#bal-add');
  if (!bf.date.value) bf.date.value = today();
  bf.acct.innerHTML = acctOptions(bf.acct.value || S.accounts[0]?.id);
  const recs = S.accounts.flatMap(a => reconsOf(a.id).map(r => ({ ...r, id: a.id })))
    .sort((a, b) => b.date.localeCompare(a.date) || b.at - a.at);
  $('#bal-table').innerHTML = recs.length
    ? `<tr><th>日付</th><th>口座</th><th class="num">記録した残高</th><th class="num">その日の帳簿残高</th><th class="num">差額</th><th></th></tr>` + recs.map(r => {
        const book = balanceOf(r.id, r.date), d = r.actual - book;
        return `<tr data-id="${r.id}" data-at="${r.at}"><td class="nowrap">${r.date}</td><td>${esc(acctName(r.id))}</td><td class="num">${yen(r.actual)}</td><td class="num">${yen(book)}</td>
          <td class="num">${d === 0 ? '<span class="ok">一致 ✓</span>' : `<span class="ng">${d > 0 ? '+' : ''}${yen(d)}</span>`}</td>
          <td class="nowrap">${d && !['open', 'done'].includes(r.gap?.st) && acct(r.id)?.type !== 'invest' ? '<button class="small secondary bal-gap" title="残高は直さず、原因不明の差額として記録に残します">差異として記録</button> ' : ''}${d ? '<button class="small secondary bal-init" title="この日の帳簿残高が記録と一致するように、口座の開始残高を直します">開始残高で合わせる</button> ' : ''}<button class="small secondary bal-del">削除</button></td></tr>`;
      }).join('')
    : '<tr><td class="muted">まだ記録はありません</td></tr>';
  $('#acct-table').innerHTML = `<tr><th>口座名</th><th>種類</th><th title="レシートの支払方法や銀行明細でこの口座を見分ける手がかり。カンマ区切り">見分け方</th><th class="num">開始残高</th><th class="num">現在残高</th><th>取引数</th><th></th></tr>` +
    S.accounts.map(a => {
      const n = S.tx.filter(t => t.accountId === a.id || t.toAccountId === a.id).length;
      return `<tr data-id="${a.id}"><td><input class="nm" value="${esc(a.name)}"></td><td>${TYPE_LABEL[a.type] || a.type}</td>
        <td>${['card', 'emoney', 'bank', 'invest'].includes(a.type) ? `<input class="keys" value="${esc(a.keys || '')}" placeholder="${a.type === 'card' ? '下4桁・表記（例：1234, JCB）' : a.type === 'bank' ? 'デビットカードの下4桁' : a.type === 'invest' ? '明細での表記（例：ノムラシヨウケン）' : '表記（例：AEON Pay）'}">` : ''}</td>
        <td class="num"><input class="ini amt" value="${a.initial}" inputmode="numeric"></td><td class="num">${yen(balanceOf(a.id))}</td><td>${n}</td>
        <td>${a.type === 'card' ? '<button class="small secondary splitacct">2枚に分ける</button> ' : ''}${n ? '' : '<button class="small secondary delacct">削除</button>'}</td></tr>`;
    }).join('');
  stackTable($('#bal-table')); stackTable($('#acct-table'));
};
$('#recon-table').addEventListener('input', e => {
  const tr = e.target.closest('tr[data-id]'); if (!tr || !e.target.classList.contains('actual')) return;
  const v = Parsers.parseYen(e.target.value);
  const book = balanceOf(tr.dataset.id);
  const d = v == null ? null : v - book;
  $('.diff', tr).innerHTML = d == null ? '—' : d === 0 ? '<span class="ok">0円 ✓</span>' : `<span class="ng">${d > 0 ? '+' : ''}${yen(d)}</span>`;
  $('.rec', tr).disabled = v == null; for (const b of $$('.adj, .gap', tr)) b.disabled = !d;
});
$('#recon-table').addEventListener('click', async e => {
  const tr = e.target.closest('tr[data-id]'); if (!tr || !e.target.matches('button')) return;
  const id = tr.dataset.id, a = acct(id);
  const actual = Parsers.parseYen($('.actual', tr).value); if (actual == null) return;
  const book = balanceOf(id), diff = actual - book;
  let gap;
  if (e.target.classList.contains('gap')) {
    const memo = askGapMemo(id, diff); if (memo == null) return;
    gap = { st: 'open', d: diff, memo: memo.trim(), mAt: Date.now() };
  }
  if (e.target.classList.contains('adj')) {
    if (!confirm(`「${a.name}」に ${diff > 0 ? '+' : ''}${yen(diff)} の残高調整を記録します（口座残高には反映しますが、支出・収入には含めません）。\n原因が分かる場合は、調整ではなく漏れている取引を登録するのがおすすめです。続けますか？`)) return;
    await saveTx({ kind: diff > 0 ? 'income' : 'expense', date: today(), amount: Math.abs(diff), accountId: id, category: ADJUST_CAT, payee: '残高調整', memo: `帳簿 ${yen(book)} → 実残高 ${yen(actual)}`, source: 'adjust' });
  }
  (S.recons[id] ||= []).push({ date: today(), actual, book: e.target.classList.contains('adj') ? actual : book, at: Date.now(), ...(gap && { gap }) });
  await DB.setMeta('recons', S.recons);
  toast(a.type === 'invest' ? `「${a.name}」の評価額 ${yen(actual)} を記録しました（評価損益 ${diff >= 0 ? '+' : ''}${yen(diff)}）` : diff === 0 || e.target.classList.contains('adj') ? `「${a.name}」照合OK` : gap ? `「${a.name}」の差異 ${signed(diff)} を記録しました` : `「${a.name}」差額 ${yen(diff)} を記録しました`);
  renderers.accounts();
});
$('#bal-add').addEventListener('submit', async e => {
  e.preventDefault();
  const f = e.target, id = f.acct.value, date = f.date.value;
  const actual = Parsers.parseYen(f.actual.value);
  if (actual == null || !date || !acct(id)) return toast('日付・口座・残高を入力してください');
  const book = balanceOf(id, date), d = actual - book;
  (S.recons[id] ||= []).push({ date, actual, book, at: Date.now() });
  await DB.setMeta('recons', S.recons);
  f.actual.value = '';
  toast(`${date.slice(5).replace('-', '/')}時点の「${acctName(id)}」${yen(actual)} を記録しました${d ? `（帳簿との差額 ${d > 0 ? '+' : ''}${yen(d)}）` : '（帳簿と一致）'}`);
  renderers.accounts();
});
$('#bal-table').addEventListener('click', async e => {
  const tr = e.target.closest('tr[data-at]'); if (!tr) return;
  const id = tr.dataset.id, at = +tr.dataset.at, r = (S.recons[id] || []).find(x => x.at === at); if (!r) return;
  if (e.target.classList.contains('bal-del')) {
    if (!confirm(`${r.date} の「${acctName(id)}」${yen(r.actual)} の記録を削除しますか？${['open', 'done'].includes(r.gap?.st) ? '\n「原因不明の差異」の記録も一緒に消えます。' : ''}`)) return;
    r.del = true; // 同期しても復活しないよう、削除の印を付ける
  } else if (e.target.classList.contains('bal-gap')) {
    const d = gapNow(id, r); if (!d) return toast('記録した時点の差額は0円です（その後の取引で変わっています）');
    const memo = askGapMemo(id, d, r.gap?.memo); if (memo == null) return;
    await setGap(id, at, { st: 'open', d, memo: memo.trim() }); return toast('差異を記録しました');
  } else if (e.target.classList.contains('bal-init')) {
    const a = acct(id), d = r.actual - balanceOf(id, r.date);
    if (!confirm(`「${a.name}」の開始残高を ${yen(a.initial)} → ${yen(a.initial + d)} に直し、${r.date} の帳簿残高を ${yen(r.actual)} に合わせます。\nすべての日付の残高が ${d > 0 ? '+' : ''}${yen(d)} ずれます。この記録より前の取引を登録していない場合に使ってください。続けますか？`)) return;
    a.initial += d; a.updatedAt = Date.now();
    await DB.setMeta('accounts', S.accounts);
  } else return;
  await DB.setMeta('recons', S.recons);
  renderers.accounts();
});
$('#acct-table').addEventListener('change', async e => {
  const tr = e.target.closest('tr[data-id]'); if (!tr) return;
  const a = acct(tr.dataset.id);
  if (e.target.classList.contains('nm')) a.name = e.target.value.trim() || a.name;
  if (e.target.classList.contains('ini')) { const v = Parsers.parseYen(e.target.value); if (v != null) a.initial = v; }
  if (e.target.classList.contains('keys')) a.keys = e.target.value.trim();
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
renderers.receipt = () => AIBox.render();
renderers.ai = async () => {
  const c = AI.cfg();
  $('#ai-enabled').checked = AI.configured();
  $('#ai-url').value = c.url;
  $('#ai-model').value = c.model;
  $('#ai-status').innerHTML = AI.configured() ? `<span class="ok">${AI.remote() ? 'この端末から自宅PCのAIで解析します' : 'この端末でAI解析します'}</span>` : 'この端末では解析しません（レシートを溜めるだけ）';
};
const aiForm = () => ({ url: $('#ai-url').value.trim() || AI.DEFAULTS.url, model: $('#ai-model').value.trim() || AI.DEFAULTS.model, enabled: $('#ai-enabled').checked });
// URLの形を確かめてから保存する
const aiCheck = () => { const e = AI.urlError(aiForm().url); if (e) $('#ai-status').innerHTML = `<span class="ng">${esc(e)}</span>`; return !e; };
$('#ai-save').addEventListener('click', () => { if (!aiCheck()) return; AI.setCfg(aiForm()); renderers.ai(); toast('自宅PCのAI設定を保存しました'); });
$('#ai-test').addEventListener('click', async () => {
  if (!aiCheck()) return;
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
  { key: 'bank', label: '銀行明細', match: t => t.source === 'bank' },
  { key: 'mail', label: '通知メール', match: t => t.source === 'mail' },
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

$('#app-ver').textContent = APP_VERSION;
$('#app-ver-full').textContent = `${APP_VERSION}（${APP_DATE} 公開）`;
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
      const seen = new Map((S.recons[id] ||= []).map(r => [r.at, r]));
      for (const r of list) { const m = seen.get(r.at); if (m && (r.gap?.mAt || 0) > (m.gap?.mAt || 0)) m.gap = r.gap; }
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
    .concat(rows.map(t => [t.date, t.time, isAdj(t) ? ADJUST_CAT : KIND[t.kind], isAdj(t) && t.kind === 'expense' ? -t.amount : t.amount, acctName(t.accountId), t.toAccountId ? acctName(t.toAccountId) : '', t.category, t.payee, t.transit?.from, t.transit?.to, t.memo, SOURCE[t.source], t.reimburse ? '○' : '']));
  download(`取引一覧_${today()}.csv`, '﻿' + lines.map(r => r.map(csvCell).join(',')).join('\r\n'), 'text/csv');
});
$('#wipe').addEventListener('click', async () => {
  if (!confirm('この端末のすべての取引・添付・未解析の箱のレシート・口座設定を削除し、同期も停止します。元に戻せません（Googleドライブ上のデータは残ります）。本当に削除しますか？')) return;
  if (prompt('確認のため「削除」と入力してください') !== '削除') return;
  // 同期の途中なら終わるのを待ち、止めてから消す（消した後に、同期が書き戻さないように）
  if (Sync.status.state === 'syncing') await Sync.syncNow();
  await Sync.disconnect(); driveClient = null;
  for (const s of ['tx', 'pending', 'files', 'meta']) await DB.clear(s);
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
    const busy = ['entry', 'receipt', 'paypay'].includes(currentView) || (currentView === 'transit' && $('#suica-preview').childElementCount) ||
      (currentView === 'accounts' && $$('#recon-table .actual').some(i => i.value)) || document.activeElement?.matches('input,textarea,select');
    if (!busy) renderers[currentView]?.();
    else if (r.pendingChanged && currentView === 'receipt') renderers.receipt();
    if (interactive || r.received || r.removed) toast(`同期しました（受信 ${r.received}件・削除 ${r.removed}件）`);
  } else if (r && interactive) toast('同期しました（変更なし）');
  ekinetRun().then(() => mailRun()); // えきねっと → カード・銀行の通知の順に、新しいメールがあれば取り込む（10分に1回まで）
  return r;
}
$('#sync-chip').addEventListener('click', () => doSync(true));
DB.onChange(async () => { if (await Sync.enabled()) Sync.schedule(3000); });
// ---------- 開いたときの自動ログイン ----------
// Googleへ一瞬移動するので、書きかけの入力や作業中のものがあるときは移動しない
let pickingFile = 0; // 写真・ファイルを選んでいる間（カメラから戻ったときに移動すると、撮った写真が消えるため）
document.addEventListener('click', e => { if (e.target.matches?.('input[type="file"]')) pickingFile = Date.now(); }, true);
['change', 'cancel'].forEach(n => document.addEventListener(n, e => { if (e.target.matches?.('input[type="file"]')) pickingFile = Date.now() - 9.5 * 60000; }, true));
function canLeavePage() {
  return !document.hidden && Date.now() - pickingFile > 10 * 60000
    && !$('dialog[open]') && !AIBox.running && !AIBox.cards.size
    && !['entry', 'receipt', 'paypay', 'settings'].includes(currentView)
    && !document.activeElement?.matches('input:not([type=checkbox]),textarea,select')
    && !['#paypay-preview', '#bank-preview', '#suica-preview', '#card-split'].some(s => $(s)?.childElementCount)
    && !$('#suica-text').value.trim() && !$$('#recon-table .actual').some(i => i.value) && !$('#bal-add').actual.value && !$('#acct-add').name.value;
}
const KEEP_VIEW = ['#dash-month', '#list-month', '#list-from', '#list-to', '#transit-month', '#mail-month', '#list-q'];
const viewState = () => ({ view: currentView, y: scrollY, vals: Object.fromEntries(KEEP_VIEW.map(s => [s, $(s).value])), bill: listBill, off: [...listUnchecked] });
function restoreView(r) {
  if (!r || !$('#view-' + r.view)) return;
  for (const s of KEEP_VIEW) if (r.vals?.[s] != null) $(s).value = r.vals[s];
  listBill = r.bill || ''; (r.off || []).forEach(id => listUnchecked.add(id));
  show(r.view); scrollTo(0, r.y || 0);
}
// 開いたとき・アプリに戻ってきたときの同期。ログインが切れていたら自動で更新してから同期する
async function openSync(resume) {
  if (await Sync.enabled() && !Drive.tokenValid() && (!resume || canLeavePage())
    && await Drive.silentSignIn(resume ? viewState() : null, () => !resume || canLeavePage())) return 'moved';
  return doSync(false);
}
let autoSyncHooked = false;
function hookAutoSync() {
  if (autoSyncHooked) return; autoSyncHooked = true;
  // スマホでアプリに戻ってきたとき・オンライン復帰時・5分ごとに同期
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') openSync(true); });
  // 別のタブでログインが更新されたら、このタブも同期する
  window.addEventListener('storage', e => { if (e.key === 'kakeibo-gtoken' && e.newValue) doSync(false); });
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
    await sealMigrate();
    await setupBanks();
    await setupWallets();
    await setupInvest();
    await fixPayPayBankSend();
    await fixStmtNames();
    await dropStmtShots();
    $('#dash-month').value = thisMonth();
    $('#list-month').value = thisMonth();
    refreshPayeeList();
    openEntry(null);
    show('dashboard');
    // Googleのログイン画面から戻ってきた場合
    const back = Drive.handleRedirect();
    if (back?.ok) { await DB.setMeta('syncCfg', { clientId: back.clientId, enabled: true }); if (!back.silent) toast('Googleにログインしました。同期します…'); }
    else if (back?.error && !back.silent) toast(back.error);
    if (back?.resume) restoreView(back.resume);
    driveClient = (await Sync.cfg())?.clientId || null;
    if (driveClient) Drive.setClient(driveClient);
    if (await Sync.enabled()) {
      hookAutoSync();
      Drive.preload();
      const r = await (back ? doSync(false) : openSync(false));
      if (r === 'moved') return;
      if (back?.ok && !back.silent && r) toast(`同期しました（受信 ${r.received}件）`);
    }
    if ('serviceWorker' in navigator && location.protocol !== 'file:') navigator.serviceWorker.register('sw.js').catch(console.warn);
    // スマホのブラウザが容量不足時にデータを自動削除しないよう要求
    if (navigator.storage?.persist && !(await navigator.storage.persisted())) navigator.storage.persist();
  } catch (err) {
    document.body.insertAdjacentHTML('afterbegin', `<div class="alert warn">データベースを開けませんでした：${esc(err.message)}</div>`);
  }
})();
