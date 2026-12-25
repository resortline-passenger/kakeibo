/**
 * カード・銀行の通知メール → Googleスプレッドシート（マイ会計簿の取り込み用）
 *
 * JCBカードのご利用・取消、三井住友カード（デビット）のご利用、三井住友銀行の出金・引き落とし予定・振込、PayPay銀行（Visaデビット）のご利用の通知を読み、
 * 1件を1行として「会計簿_通知メール」というスプレッドシートに書き足します。
 * マイ会計簿の「銀行明細」タブが、この表を読んで帳簿と照合・登録します。
 *
 * 使い方（通知メールが届くGoogleアカウントで行います）
 *  1. https://script.google.com を開き「新しいプロジェクト」
 *  2. 最初からある文字をすべて消して、このファイルの中身を貼り付けて保存（書き換えるところはありません）
 *  3. 上の関数の選択で「setup」を選んで「実行」→ 許可の画面で許可する
 *  4. これで1時間ごとに自動で実行されます。止めたいときは左の「トリガー」から削除
 *  5. 表に何も書かれないときは、関数の選択で「check」を選んで実行し、下の「実行ログ」を見てください（表には書きません）
 *
 * 通知が2つのGoogleアカウントに分かれて届くとき（例：PayPay銀行だけ別のアドレス）
 *  - もう一方のアカウントでも 1〜3 を行い、できた「会計簿_通知メール」を、マイ会計簿で使うアカウントに「閲覧者」で共有する
 *
 * 読むのは下の NOTIFY_FROM の差出人のメールだけです。氏名・メールの本文は保存しません。
 */

// この日（日本時間の0時）以降に受信したメールだけを読みます
const NOTIFY_AFTER = '2026/11/29';
const NOTIFY_SHEET = '会計簿_通知メール';
// 既にあるスプレッドシートに書きたいときだけ、URLの「/d/」と「/edit」の間の文字を入れる（空なら上の名前で新しく作る）
const NOTIFY_SPREADSHEET_ID = '';
const NOTIFY_TAB = '通知メール';
const NOTIFY_FROM = [
  { re: /@qa\.jcb\.co\.jp/i, q: 'from:qa.jcb.co.jp', parse: b => parseJcb_(b) },
  { re: /smbc-debit@smbc-card\.com/i, q: 'from:smbc-debit@smbc-card.com', parse: b => parseDebit_(b) },
  { re: /@dn\.smbc\.co\.jp/i, q: 'from:dn.smbc.co.jp', parse: (b, d) => parseSmbc_(b, d) },
  { re: /@(?:[\w-]+\.)*paypay-bank\.co\.jp/i, q: 'from:paypay-bank.co.jp', parse: b => parsePayPayBank_(b) },
];
const NOTIFY_HEAD = ['受信日時', '発信元', '種別', '日付', '時刻', '金額', '内容', 'カード名称', '承認番号', 'メールID', '番号'];

const nAfter_ = () => new Date(NOTIFY_AFTER.replace(/\//g, '-') + 'T00:00:00+09:00');
const nQuery_ = () => `{${NOTIFY_FROM.map(f => f.q).join(' ')}} after:` + Utilities.formatDate(new Date(nAfter_().getTime() - 86400000), 'Asia/Tokyo', 'yyyy/MM/dd');
const nFmt_ = (d, f) => Utilities.formatDate(d, 'Asia/Tokyo', f);

function setup() {
  for (const t of ScriptApp.getProjectTriggers()) if (t.getHandlerFunction() === 'run') ScriptApp.deleteTrigger(t);
  ScriptApp.newTrigger('run').timeBased().everyHours(1).create();
  run();
}

function nSheet_() {
  let sh;
  if (NOTIFY_SPREADSHEET_ID) {
    const ss = SpreadsheetApp.openById(NOTIFY_SPREADSHEET_ID.trim());
    sh = ss.getSheetByName(NOTIFY_TAB) || ss.insertSheet(NOTIFY_TAB, ss.getSheets().length);
  } else {
    const props = PropertiesService.getScriptProperties();
    let ss = null;
    const id = props.getProperty('sheetId');
    if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
    if (!ss) { ss = SpreadsheetApp.create(NOTIFY_SHEET); props.setProperty('sheetId', ss.getId()); }
    sh = ss.getSheets()[0];
  }
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1000, NOTIFY_HEAD.length).setNumberFormat('@');
    sh.appendRow(NOTIFY_HEAD);
    sh.setFrozenRows(1);
  }
  return sh;
}

// 対象のメールを1通ずつ fn(メール, 読み取った行の配列) に渡す
function nEach_(fn) {
  for (let start = 0; ; start += 50) {
    const threads = GmailApp.search(nQuery_(), start, 50);
    for (const th of threads) for (const m of th.getMessages()) {
      const f = NOTIFY_FROM.find(x => x.re.test(m.getFrom()));
      if (!f || m.getDate() < nAfter_()) continue;
      fn(m, () => f.parse(String(m.getPlainBody() || '').normalize('NFKC').replace(/\r/g, ''), m.getDate()));
    }
    if (threads.length < 50) break;
  }
}

function run() {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) return 0; // 前の実行がまだ動いている
  try {
    const sh = nSheet_(), last = sh.getLastRow(), idCol = NOTIFY_HEAD.indexOf('メールID') + 1;
    const done = new Set(last > 1 ? sh.getRange(2, idCol, last - 1, 1).getValues().map(r => String(r[0])) : []);
    const rows = [];
    nEach_((m, parse) => {
      if (done.has(m.getId())) return;
      done.add(m.getId());
      parse().forEach((r, i) => rows.push(NOTIFY_HEAD.map(h => h === '受信日時' ? nFmt_(m.getDate(), 'yyyy-MM-dd HH:mm') : h === 'メールID' ? m.getId() : h === '番号' ? String(i + 1) : String(r[h] ?? ''))));
    });
    rows.sort((a, b) => a[0].localeCompare(b[0]));
    if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, NOTIFY_HEAD.length).setNumberFormat('@').setValues(rows);
    Logger.log(`書き込み先：「${sh.getParent().getName()}」の「${sh.getName()}」。新しく書き込んだ行：${rows.length}件`);
    return rows.length;
  } finally { lock.releaseLock(); }
}

// 調べるだけ（表には書きません）
function check() {
  Logger.log(`検索「${nQuery_()}」`);
  let n = 0;
  nEach_((m, parse) => {
    if (n++ >= 60) return;
    const rows = parse();
    Logger.log(`${nFmt_(m.getDate(), 'yyyy-MM-dd HH:mm')}｜${m.getSubject()}｜${rows.length ? rows.map(r => `${r.種別} ${r.日付} ${r.金額 ? r.金額 + '円' : '金額の記載なし'} ${r.内容}`).join(' ／ ') : '入出金の内容が無いので読まない'}`);
  });
  Logger.log(`対象の差出人からのメール：${n}通`);
}

// PayPay銀行の、まだ読み取りに対応していないメール（返金・入出金など）の書式を調べる（表には書きません）。PayPay銀行のメールが届くアカウントで実行し、実行ログの内容を確認してください
// 件名の種類ごとに1通だけ、宛名・メールアドレス・URL・7桁以上の番号を伏せて表示します
function samplePayPayBank() {
  const seen = new Set();
  for (const th of GmailApp.search('from:paypay-bank.co.jp newer_than:180d', 0, 100)) for (const m of th.getMessages()) {
    const key = m.getSubject().replace(/\d+/g, '#');
    if (!/@(?:[\w-]+\.)*paypay-bank\.co\.jp/i.test(m.getFrom()) || seen.has(key) || seen.size >= 12) continue;
    seen.add(key);
    const body = String(m.getPlainBody() || '').normalize('NFKC').replace(/\r/g, '')
      .replace(/^.*(?:様|さま).*$/gm, '（宛名）').replace(/https?:\S+/g, '（URL）').replace(/[\w.+-]+@[\w.-]+/g, '（メールアドレス）').replace(/\d{7,}/g, '*******');
    Logger.log(`【件名】${m.getSubject()}\n【差出人】${m.getFrom().replace(/^.*</, '<')}\n${body.slice(0, 900)}\n----------`);
  }
  Logger.log(`PayPay銀行のメール：${seen.size}種類`);
}

// ---- 以下、本文（全角の英数字・記号を半角にそろえたもの）から読み取る。読めないメールは [] ----
const nGet_ = (t, re) => ((t.match(re) || [])[1] || '').trim();
const nYen_ = s => s ? String(Number(s.replace(/,/g, ''))) : '';
const nDate_ = s => { const m = String(s || '').match(/(\d{4})[\/年](\d{1,2})[\/月](\d{1,2})/); return m ? `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}` : ''; };

function parseJcb_(t) {
  const card = nGet_(t, /カード名称 *: *(.+)/);
  const base = { 発信元: 'JCB', カード名称: card };
  if (!card || /利用できませんでした/.test(t)) return [];
  // 売上到着分：利用日だけ（時刻なし）。1通に複数件のことがある
  if (/◆ご利用\d+/.test(t)) {
    return t.split(/◆ご利用\d+/).slice(1).map(s => ({
      ...base, 種別: '利用', 日付: nDate_(nGet_(s, /【ご利用日】 *(.+)/)), 時刻: '', 金額: nYen_(nGet_(s, /【ご利用金額】 *([\d,]+) *円/)), 内容: nGet_(s, /【ご利用先】 *(.+)/),
    })).filter(r => r.日付 && r.金額);
  }
  const cancel = /ショッピングの取消/.test(t);
  const at = nGet_(t, cancel ? /【日時[^】]*】 *(.+)/ : /【ご利用日時[^】]*】 *(.+)/);
  const yen = nYen_(nGet_(t, cancel ? /【金額】 *-? *([\d,]+) *円/ : /【ご利用金額】 *([\d,]+) *円/));
  if (!nDate_(at) || !yen) return [];
  return [{ ...base, 種別: cancel ? '取消' : '利用', 日付: nDate_(at), 時刻: nGet_(at, /(\d{1,2}:\d{2})/), 金額: yen, 内容: nGet_(t, /【ご利用先】 *(.+)/) }];
}

function parseDebit_(t) {
  if (/ご利用(?:頂|いただ)けなかった/.test(t)) return [];
  const at = nGet_(t, /◇利用日 *: *(.+)/), m = t.match(/◇利用金額 *: *(-?) *([\d,]+) *円/);
  if (!nDate_(at) || !m) return [];
  return [{ 発信元: '三井住友カード', 種別: m[1] ? '取消' : '利用', 日付: nDate_(at), 時刻: nGet_(at, /(\d{1,2}:\d{2})/), 金額: nYen_(m[2]), 内容: nGet_(t, /◇利用先 *: *(.+)/), 承認番号: nGet_(t, /◇承認番号 *: *(\d+)/) }];
}

// 引き落としの通知だけを読む（同じ取引について後から届く「確定」などのお知らせは、二重になるので読まない）
function parsePayPayBank_(t) {
  if (!/Visaデビットのご利用代金を.*引き落としいたしました/.test(t)) return [];
  const at = nGet_(t, /引落日時 *: *(.+)/), yen = nYen_(nGet_(t, /ご利用金額 *: *([\d,]+) *円/));
  if (!nDate_(at) || !yen) return [];
  return [{ 発信元: 'PayPay銀行', 種別: '利用', 日付: nDate_(at), 時刻: nGet_(at, /(\d{1,2}:\d{2})/), 金額: yen, 内容: nGet_(t, /ご利用のショップ名 *: *(.+)/), 承認番号: nGet_(t, /取引明細番号 *: *(\w+)/) }];
}

function parseSmbc_(t, date) {
  const base = { 発信元: '三井住友銀行' };
  if (/口座引落予定日/.test(t)) {
    const day = nDate_(nGet_(t, /口座引落予定日 *: *(.+)/));
    return t.split(/◆明細\d+/).slice(1).map(s => ({ ...base, 種別: '引落予定', 日付: day, 金額: nYen_(nGet_(s, /引落金額 *: *([\d,]+) *円/)), 内容: nGet_(s, /内容 *: *(.+)/) })).filter(r => r.日付 && r.金額);
  }
  const yen = nYen_(nGet_(t, /出金額 *: *([\d,]+) *円/));
  if (yen) {
    const now = t.match(/日(\d{1,2})時(\d{2})分現在/);
    return [{ ...base, 種別: '出金', 日付: nDate_(nGet_(t, /出金日 *: *(.+)/)), 時刻: now ? `${now[1].padStart(2, '0')}:${now[2]}` : '', 金額: yen, 内容: nGet_(t, /内容 *: *(.+)/) }].filter(r => r.日付);
  }
  // 振込の入金・受付のメールには金額が書かれていない。「あった」ことだけを残す
  if (/ご指定口座への振込入金について/.test(t)) return [{ ...base, 種別: '入金通知', 日付: nFmt_(date, 'yyyy-MM-dd'), 時刻: nFmt_(date, 'HH:mm'), 内容: '振込入金' }];
  if (/取引種類 *: *振込/.test(t)) { const at = nGet_(t, /受付日時 *: *(.+)/), h = at.match(/(\d{1,2})時(\d{2})分/); return [{ ...base, 種別: '振込受付', 日付: nDate_(at), 時刻: h ? `${h[1].padStart(2, '0')}:${h[2]}` : '', 内容: '振込' }]; }
  return [];
}
