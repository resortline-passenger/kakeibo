/**
 * えきねっとのメール → Googleスプレッドシート（マイ会計簿の取り込み用）
 *
 * えきねっとの「申込完了」「変更完了」「払戻完了」のメールを読み、
 * 1通を1行として「えきねっと購入履歴」というスプレッドシートに書き足します。
 * マイ会計簿の「交通費・Suica」タブが、この表を読んで帳簿に登録します。
 *
 * 使い方（えきねっとのメールが届くGoogleアカウントで行います）
 *  1. https://script.google.com を開き「新しいプロジェクト」
 *  2. 最初からある文字をすべて消して、このファイルの中身を貼り付けて保存
 *  3. 上の関数の選択で「setup」を選んで「実行」→ 許可の画面で許可する
 *     （Gmailを読む・スプレッドシートを作る許可。読むのはえきねっとのメールだけです）
 *  4. これで1時間ごとに自動で実行されます。止めたいときは左の「トリガー」から削除
 *
 * 書き込み先
 *  - EKINET_SPREADSHEET_ID を空のままにすると、このアカウントのドライブに「えきねっと購入履歴」を新しく作ります
 *  - 別のアカウント（マイ会計簿で使っているメインのアカウント）の既存のスプレッドシートに書きたいときは、
 *    a) その表をメインのアカウントで開き、「共有」でこのアカウント（えきねっとのメールが届くアドレス）を「編集者」に追加
 *    b) その表のURLの「/d/」と「/edit」の間の文字を EKINET_SPREADSHEET_ID に貼り付けて保存し、もう一度 setup を実行
 *    → 表の最後に「えきねっと」タブを作って書き込みます（ほかのタブは変更しません）
 *
 * メールの本文・カード番号の全桁などは保存しません（カードは下4桁とブランドだけ）。
 */

// ここより後に受信したメールだけを読みます（最初の取り込み範囲）
const EKINET_AFTER = '2026/11/01';
const EKINET_SHEET = 'えきねっと購入履歴';
// 書き込み先のスプレッドシートのID（空なら上の名前で新しく作る）と、書き込むタブの名前
const EKINET_SPREADSHEET_ID = '';
const EKINET_TAB = 'えきねっと';
const EKINET_QUERY = 'from:reservation@eki-net.com (subject:申込完了 OR subject:変更完了 OR subject:払戻完了)';
const EKINET_HEAD = ['受信日時', '種別', '予約番号', '乗車日', '出発駅', '出発時刻', '到着駅', '到着時刻', '列車', '設備', '割引', '金額', '払戻手数料', '支払方法', 'ブランド', 'カード下4桁', 'メールID'];

function setup() {
  for (const t of ScriptApp.getProjectTriggers()) if (t.getHandlerFunction() === 'run') ScriptApp.deleteTrigger(t);
  ScriptApp.newTrigger('run').timeBased().everyHours(1).create();
  run();
}

function sheet_() {
  let sh;
  if (EKINET_SPREADSHEET_ID) {
    // 指定した表の「えきねっと」タブ（無ければ最後に作る）
    const ss = SpreadsheetApp.openById(EKINET_SPREADSHEET_ID.trim());
    sh = ss.getSheetByName(EKINET_TAB) || ss.insertSheet(EKINET_TAB, ss.getSheets().length);
  } else {
    const props = PropertiesService.getScriptProperties();
    let ss = null;
    const id = props.getProperty('sheetId');
    if (id) { try { ss = SpreadsheetApp.openById(id); } catch (e) { ss = null; } }
    if (!ss) {
      ss = SpreadsheetApp.create(EKINET_SHEET);
      props.setProperty('sheetId', ss.getId());
    }
    sh = ss.getSheets()[0];
  }
  if (sh.getLastRow() === 0) {
    sh.getRange(1, 1, 1000, EKINET_HEAD.length).setNumberFormat('@'); // 日付や番号が勝手に変換されないよう文字として保存
    sh.appendRow(EKINET_HEAD);
    sh.setFrozenRows(1);
  }
  return sh;
}

function run() {
  const sh = sheet_();
  const last = sh.getLastRow();
  const idCol = EKINET_HEAD.indexOf('メールID') + 1;
  const done = new Set(last > 1 ? sh.getRange(2, idCol, last - 1, 1).getValues().map(r => String(r[0])) : []);
  const rows = [];
  for (let start = 0; ; start += 50) {
    const threads = GmailApp.search(`${EKINET_QUERY} after:${EKINET_AFTER}`, start, 50);
    for (const th of threads) for (const m of th.getMessages()) {
      if (done.has(m.getId()) || !/eki-net\.com/.test(m.getFrom())) continue;
      const r = parseEkinet_(m.getPlainBody(), m.getDate());
      if (!r) continue;
      rows.push([...EKINET_HEAD.slice(0, -1).map(k => r[k] ?? ''), m.getId()]);
      done.add(m.getId());
    }
    if (threads.length < 50) break;
  }
  rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  if (rows.length) {
    sh.getRange(sh.getLastRow() + 1, 1, rows.length, EKINET_HEAD.length).setNumberFormat('@').setValues(rows);
  }
  return rows.length;
}

function parseEkinet_(body, date) {
  const t = String(body || '').replace(/\r/g, '');
  const kind = /払戻が完了/.test(t) ? '払戻' : /変更が完了/.test(t) ? '変更' : /ご用意ができました|申込が完了/.test(t) ? '申込' : '';
  if (!kind) return null;
  const get = re => ((t.match(re) || [])[1] || '').trim();
  const yen = s => s ? String(Number(s.replace(/[,，]/g, ''))) : '';
  const d = t.match(/乗車日：(\d{4})年(\d{1,2})月(\d{1,2})日/);
  const sec = get(/==基本情報==[\s\S]*?区\s*間：(.+)/).match(/^(.+?)\((\d{1,2})時(\d{2})分\)→(.+?)\((\d{1,2})時(\d{2})分\)/);
  const trains = [...t.matchAll(/列車名：(.+)/g)].map(m => m[1].trim());
  const z = n => String(n).padStart(2, '0');
  const tz = Session.getScriptTimeZone();
  return {
    受信日時: Utilities.formatDate(date, tz, 'yyyy-MM-dd HH:mm'),
    種別: kind,
    予約番号: get(/■予約番号\s*\n\s*(\S+)/),
    乗車日: d ? `${d[1]}-${z(d[2])}-${z(d[3])}` : '',
    出発駅: sec ? sec[1].trim() : '', 出発時刻: sec ? `${z(sec[2])}:${sec[3]}` : '',
    到着駅: sec ? sec[4].trim() : '', 到着時刻: sec ? `${z(sec[5])}:${sec[6]}` : '',
    列車: trains.join(' / '),
    設備: get(/設\s*備：(.+)/),
    割引: get(/割引等：(.+)/),
    金額: yen(kind === '払戻' ? get(/■払戻額\s*\n\s*([\d,]+)円/) : get(/■お支払い総額\s*\n\s*([\d,]+)円/)),
    払戻手数料: yen(get(/■払戻手数料\s*\n\s*([\d,]+)円/)),
    支払方法: get(/■お支払い方法\s*\n\s*(.+)/),
    ブランド: get(/ブランド\s*：(.+)/),
    カード下4桁: get(/カード番号：(\d{4})/),
  };
}
