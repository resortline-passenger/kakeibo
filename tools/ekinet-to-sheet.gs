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
 *  5. 表に何も書かれないときは、関数の選択で「check」を選んで実行し、下の「実行ログ」を見てください
 *     （直近7日に届いたメールの受信日時・件名と、読み取れたかどうかを表示します。表には書きません）
 *  6. 1時間ごとの実行では、新しく届いたメールだけを読みます。最初からすべて読み直したいときだけ「rescan」を実行してください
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

// この日（日本時間の0時）以降に受信したメールだけを読みます（取り込みの開始日）
const EKINET_AFTER = '2026/11/29';
// Gmailの after: は日本時間とずれるので、1日前から探して、受信日時でもう一度確かめる
const afterDate_ = () => new Date(EKINET_AFTER.replace(/\//g, '-') + 'T00:00:00+09:00');
const afterQuery_ = () => 'after:' + Utilities.formatDate(new Date(afterDate_().getTime() - 86400000), 'Asia/Tokyo', 'yyyy/MM/dd');
const EKINET_SHEET = 'えきねっと購入履歴';
// 書き込み先のスプレッドシートのID（空なら上の名前で新しく作る）と、書き込むタブの名前
const EKINET_SPREADSHEET_ID = '';
const EKINET_TAB = 'えきねっと';
// 件名での絞り込みはせず、えきねっとからのメールをすべて見て、本文で申込・変更・払戻を判断する
// iCloudの「メールを非公開」を通して届くと、送信元が reservation_at_eki-net_com_…@icloud.com のようになるので、それも読む
const EKINET_QUERY = '{from:eki-net.com from:icloud.com}';
const EKINET_FROM = /eki-net[._]com/i;
const EKINET_HEAD = ['受信日時', '種別', '予約番号', '乗車日', '出発駅', '出発時刻', '到着駅', '到着時刻', '列車', '設備', '割引', '金額', '払戻手数料', '支払方法', 'ブランド', 'カード下4桁', 'メールID'];

// どこまで調べたかの記録。1回の実行はGoogleの制限で6分までなので、4分で区切って続きは次の実行で読む
const SCAN_KEY = 'scan';
const LIMIT_MS = 4 * 60000;

// 一度調べたメールは、番号を覚えておいて二度と開かない（直近2日分だけ残す。それより前のメールは、検索の時刻で外れる）
const eSEEN = 'seen';
const eDAY = 86400000;
const eloadSeen_ = props => new Map((props.getProperty(eSEEN) || '').split(',').filter(Boolean).map(x => x.split(':')).map(([id, h]) => [id, Number(h)]));
const esaveSeen_ = (props, seen) => props.setProperty(eSEEN, [...seen].filter(x => x[1] * 3600000 > Date.now() - 2 * eDAY).sort((a, b) => b[1] - a[1]).slice(0, 350).map(x => x.join(':')).join(','));
// どこまで調べたか。書き込み先の表を変えたとき・表が空のときは、最初から読み直す
const eloadScan_ = (props, sh) => {
  let st = {};
  try { st = JSON.parse(props.getProperty(SCAN_KEY)) || {}; } catch (e) { st = {}; }
  const to = `${sh.getParent().getId()}/${sh.getName()}`;
  if (st.to ? st.to !== to || sh.getLastRow() < 2 && !st.now : sh.getLastRow() < 2) { props.deleteProperty(eSEEN); st = {}; }
  return { ...st, to };
};

// 最初からすべて読み直す（届き方を直したときや、迷惑メールから戻したときに、手で実行する）。書き込み済みのメールは二重に書かない
function rescan() {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty(SCAN_KEY); props.deleteProperty(eSEEN);
  run();
}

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

// 検索に合うメールのうち、まだ調べていない（known(番号) が false の）、from 以降に届いたものを読む。fn([{ m, id, at, eki }]) を1まとまり（50スレッド）ごとに呼ぶ
// 戻り値：最後まで読めたら -1、時間切れなら次に読む位置
function scan_(query, start, began, from, known, fn) {
  const sec = () => Math.round((Date.now() - began) / 1000);
  for (;; start += 50) {
    if (Date.now() - began > LIMIT_MS) return start;
    const threads = GmailApp.search(query, start, 50);
    const all = threads.length ? GmailApp.getMessagesForThreads(threads).flat() : [];
    const mails = [];
    for (const m of all) {
      const id = m.getId();
      if (known(id)) continue; // 調べ済み。差出人も本文も開かない
      const at = m.getDate();
      if (at >= from) mails.push({ m, id, at, eki: EKINET_FROM.test(m.getFrom()) });
    }
    Logger.log(`${start + 1}〜${start + threads.length}スレッド目：メール${all.length}通のうち、新しく調べた${mails.length}通、えきねっと${mails.filter(x => x.eki).length}通（${sec()}秒）`);
    fn(mails);
    if (threads.length < 50) return -1;
  }
}

function run() {
  const began = Date.now();
  Logger.log('開始しました。書き込み先の表を開いています…');
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) { Logger.log('前の実行がまだ動いているので、今回は何もしません。数分待ってからもう一度実行してください'); return 0; }
  try {
    const sh = sheet_();
    const name = `「${sh.getParent().getName()}」の「${sh.getName()}」タブ`;
    Logger.log(`書き込み先：${name}`);
    const last = sh.getLastRow();
    const idCol = EKINET_HEAD.indexOf('メールID') + 1;
    const done = new Set(last > 1 ? sh.getRange(2, idCol, last - 1, 1).getValues().map(r => String(r[0])) : []);
    const props = PropertiesService.getScriptProperties();
    // since：前回までに調べ終えた時刻　now/at：時間切れで区切ったときの、調べ始めた時刻と続きの位置
    const st = eloadScan_(props, sh), seen = eloadSeen_(props);
    const now = st.now || began;
    // 2回目からは、前回調べた時刻の1日前以降に届いたメールだけを探し、その中の調べ済みのものは開かない
    const from = new Date(st.since ? Math.max(st.since - eDAY, afterDate_().getTime()) : afterDate_().getTime());
    const query = `${EKINET_QUERY} ${st.since ? 'after:' + Math.floor(from.getTime() / 1000) : afterQuery_()}`;
    Logger.log(`メールを探しています：${query}`);
    let count = 0, unread = 0;
    const next = scan_(query, st.at || 0, began, from, id => done.has(id) || seen.has(id), mails => {
      const rows = [];
      for (const { m, id, at, eki } of mails) {
        if (done.has(id) || seen.has(id)) continue;
        const r = eki ? parseEkinet_(m.getPlainBody(), at) : null;
        seen.set(id, Math.floor(at.getTime() / 3600000));
        if (!r) { if (eki) unread++; continue; }
        rows.push([...EKINET_HEAD.slice(0, -1).map(k => r[k] ?? ''), id]);
      }
      if (!rows.length) return;
      rows.sort((a, b) => String(a[0]).localeCompare(String(b[0])));
      sh.getRange(sh.getLastRow() + 1, 1, rows.length, EKINET_HEAD.length).setNumberFormat('@').setValues(rows);
      count += rows.length;
    });
    esaveSeen_(props, seen);
    props.setProperty(SCAN_KEY, JSON.stringify(next < 0 ? { to: st.to, since: now } : { to: st.to, since: st.since, now, at: next }));
    if (next >= 0) Logger.log('時間が長くなったので、ここで区切りました。もう一度「run」を実行するか、1時間後の自動実行で続きを読みます');
    Logger.log(`終わりました。新しく書き込んだ行：${count}件${unread ? `（申込・変更・払戻ではないメール：${unread}通）` : ''}`);
    return count;
  } finally { lock.releaseLock(); }
}

// 調べるだけ（表には書きません）：見つかったメールと、読み取れたかを実行ログに出す
function check() {
  const began = Date.now(), tz = Session.getScriptTimeZone(), from = new Date(Math.max(began - 7 * eDAY, afterDate_().getTime())), query = `${EKINET_QUERY} after:${Math.floor(from.getTime() / 1000)}`;
  Logger.log(`開始しました。直近7日分を調べます：${query}`);
  let n = 0;
  const next = scan_(query, 0, began, from, () => false, mails => {
    for (const { m, at, eki } of mails) {
      if (!eki || n++ >= 60) continue;
      const body = m.getPlainBody() || '';
      const r = parseEkinet_(body, at);
      const why = !r ? `種別を判断できない（本文${body.length}文字${body.length ? '' : '：テキストの本文が無い'}）`
        : !r.金額 ? `${r.種別}／金額を読めない` : `${r.種別}／${r.乗車日} ${r.出発駅}→${r.到着駅} ${r.金額}円`;
      Logger.log(`${Utilities.formatDate(at, tz, 'yyyy-MM-dd HH:mm')}｜${m.getSubject()}｜${why}`);
    }
  });
  Logger.log(`直近7日のえきねっとからのメール：${n}通${next < 0 ? '' : '（時間切れのため途中まで）'}`);
  if (EKINET_SPREADSHEET_ID) {
    try {
      const ss = SpreadsheetApp.openById(EKINET_SPREADSHEET_ID.trim());
      const sh = ss.getSheetByName(EKINET_TAB);
      Logger.log(`書き込み先：「${ss.getName()}」／「${EKINET_TAB}」タブ：${sh ? `あり（${sh.getLastRow()}行）` : 'まだ無い'}`);
    } catch (e) { Logger.log('書き込み先の表を開けません：' + e.message); }
  } else Logger.log('EKINET_SPREADSHEET_ID が空です（このアカウントに「えきねっと購入履歴」を作って書きます）');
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
