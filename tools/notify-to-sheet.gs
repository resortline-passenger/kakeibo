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
 *  5. 表に何も書かれないときは、関数の選択で「check」を選んで実行し、下の「実行ログ」を見てください（直近7日分を調べます。表には書きません）
 *  6. 1時間ごとの実行では、新しく届いたメールだけを読みます。最初からすべて読み直したいときだけ「rescan」を実行してください
 *
 * 通知が2つのGoogleアカウントに分かれて届くとき（例：PayPay銀行だけ別のアドレス）
 *  - もう一方のアカウントでも 1〜3 を行い、できた「会計簿_通知メール」を、マイ会計簿で使うアカウントに「閲覧者」で共有する
 *
 * iCloudの「メールを非公開」を通して届くメールも、直接届くメールも、どちらも読みます（途中で届き方を変えても、そのままで大丈夫です）。
 *
 * 読むのは下の NOTIFY_FROM の差出人のメールだけです。氏名・メールの本文は保存しません。
 */

// この日（日本時間の0時）以降に受信したメールだけを読みます
const NOTIFY_AFTER = '2026/11/29';
const NOTIFY_SHEET = '会計簿_通知メール';
// 既にあるスプレッドシートに書きたいときだけ、URLの「/d/」と「/edit」の間の文字を入れる（空なら上の名前で新しく作る）
const NOTIFY_SPREADSHEET_ID = '';
const NOTIFY_TAB = '通知メール';
// 差出人の見分け方。直接届いたメール（mail@qa.jcb.co.jp）と、iCloudを通って mail_at_qa_jcb_co_jp_…@icloud.com の形になったメールの両方に合う
// user：@の前（'' なら何でもよい）　domain：@の後（paypay-bank.co.jp は前に cc. などが付いてもよい）
const nRe_ = (user, domain, sub) => {
  const d = x => x.replace(/\./g, '\\.'), r = x => x.replace(/[._-]/g, '[._-]');
  return new RegExp(`^(?:${user ? d(user) : '[^@]+'}@${sub ? '(?:[^@]+\\.)?' : ''}${d(domain)}`
    + `|${user ? r(user) : '[^@]+'}_at_${sub ? '(?:[^@]+[._-])?' : ''}${r(domain)}(?:[._-][^@]*)?@(?:icloud|privaterelay\\.appleid)\\.com)$`, 'i');
};
const NOTIFY_FROM = [
  { name: 'JCB', re: nRe_('', 'qa.jcb.co.jp'), q: 'from:qa.jcb.co.jp', parse: b => parseJcb_(b) },
  { name: '三井住友カード（デビット）', re: nRe_('smbc-debit', 'smbc-card.com'), q: 'from:smbc-debit@smbc-card.com', parse: b => parseDebit_(b) },
  { name: '三井住友銀行', re: nRe_('', 'dn.smbc.co.jp'), q: 'from:dn.smbc.co.jp', parse: (b, d) => parseSmbc_(b, d) },
  { name: 'PayPay銀行', re: nRe_('', 'paypay-bank.co.jp', true), q: 'from:paypay-bank.co.jp', parse: b => parsePayPayBank_(b) },
];
const nAddr_ = from => (String(from).match(/<([^<>]+)>\s*$/) || [null, String(from)])[1].trim();
const nFrom_ = m => { const a = nAddr_(m.getFrom()); return NOTIFY_FROM.find(f => f.re.test(a)); };
const NOTIFY_HEAD = ['受信日時', '発信元', '種別', '日付', '時刻', '金額', '内容', 'カード名称', '承認番号', 'メールID', '番号'];

const nAfter_ = () => new Date(NOTIFY_AFTER.replace(/\//g, '-') + 'T00:00:00+09:00');
const nWho_ = () => `{${NOTIFY_FROM.map(f => f.q).join(' ')} from:icloud.com from:privaterelay.appleid.com}`;
const nQuery_ = () => `${nWho_()} after:` + Utilities.formatDate(new Date(nAfter_().getTime() - 86400000), 'Asia/Tokyo', 'yyyy/MM/dd');
const nFmt_ = (d, f) => Utilities.formatDate(d, 'Asia/Tokyo', f);

// どこまで調べたかの記録。1回の実行はGoogleの制限で6分までなので、4分で区切って続きは次の実行で読む
const NOTIFY_SCAN = 'scan2';
const NOTIFY_LIMIT = 4 * 60000;

// 一度調べたメールは、番号を覚えておいて二度と開かない（直近2日分だけ残す。それより前のメールは、検索の時刻で外れる）
const nSEEN = 'seen';
const nDAY = 86400000;
const nloadSeen_ = props => new Map((props.getProperty(nSEEN) || '').split(',').filter(Boolean).map(x => x.split(':')).map(([id, h]) => [id, Number(h)]));
const nsaveSeen_ = (props, seen) => props.setProperty(nSEEN, [...seen].filter(x => x[1] * 3600000 > Date.now() - 2 * nDAY).sort((a, b) => b[1] - a[1]).slice(0, 350).map(x => x.join(':')).join(','));
// どこまで調べたか。書き込み先の表を変えたとき・表が空のときは、最初から読み直す
const nloadScan_ = (props, sh) => {
  let st = {};
  try { st = JSON.parse(props.getProperty(NOTIFY_SCAN)) || {}; } catch (e) { st = {}; }
  const to = `${sh.getParent().getId()}/${sh.getName()}`;
  if (st.to ? st.to !== to || sh.getLastRow() < 2 && !st.now : sh.getLastRow() < 2) { props.deleteProperty(nSEEN); st = {}; }
  return { ...st, to };
};

// 最初からすべて読み直す（届き方を直したときや、迷惑メールから戻したときに、手で実行する）。書き込み済みのメールは二重に書かない
function rescan() {
  const props = PropertiesService.getScriptProperties();
  props.deleteProperty(NOTIFY_SCAN); props.deleteProperty(nSEEN);
  run();
}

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

// 検索に合うメールのうち、まだ調べていない（known(番号) が false の）、from 以降に届いたものを読む。fn([{ m, id, at, f:差出人 }]) を1まとまり（50スレッド）ごとに呼ぶ
// 戻り値：最後まで読めたら -1、時間切れなら次に読む位置
function nScan_(query, start, began, from, known, fn) {
  for (;; start += 50) {
    if (Date.now() - began > NOTIFY_LIMIT) return start;
    const threads = GmailApp.search(query, start, 50);
    const all = threads.length ? GmailApp.getMessagesForThreads(threads).flat() : [];
    const mails = [];
    for (const m of all) {
      const id = m.getId();
      if (known(id)) continue; // 調べ済み。差出人も本文も開かない
      const at = m.getDate();
      if (at >= from) mails.push({ m, id, at, f: nFrom_(m) });
    }
    Logger.log(`${start + 1}〜${start + threads.length}スレッド目：メール${all.length}通のうち、新しく調べた${mails.length}通、対象の差出人${mails.filter(x => x.f).length}通（${Math.round((Date.now() - began) / 1000)}秒）`);
    fn(mails);
    if (threads.length < 50) return -1;
  }
}
const nParse_ = ({ m, at, f }) => f.parse(String(m.getPlainBody() || '').normalize('NFKC').replace(/\r/g, ''), at);

function run() {
  const began = Date.now();
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(1000)) { Logger.log('前の実行がまだ動いているので、今回は何もしません。数分待ってからもう一度実行してください'); return 0; }
  try {
    const sh = nSheet_(), last = sh.getLastRow(), idCol = NOTIFY_HEAD.indexOf('メールID') + 1;
    const done = new Set(last > 1 ? sh.getRange(2, idCol, last - 1, 1).getValues().map(r => String(r[0])) : []);
    const props = PropertiesService.getScriptProperties();
    // since：前回までに調べ終えた時刻　now/at：時間切れで区切ったときの、調べ始めた時刻と続きの位置
    const st = nloadScan_(props, sh), seen = nloadSeen_(props);
    const now = st.now || began;
    // 2回目からは、前回調べた時刻の1日前以降に届いたメールだけを探し、その中の調べ済みのものは開かない
    const from = new Date(st.since ? Math.max(st.since - nDAY, nAfter_().getTime()) : nAfter_().getTime());
    const query = st.since ? `${nWho_()} after:${Math.floor(from.getTime() / 1000)}` : nQuery_();
    const count = {};
    let total = 0;
    const next = nScan_(query, st.at || 0, began, from, id => done.has(id) || seen.has(id), mails => {
      const rows = [];
      for (const x of mails) {
        const { id, at, f } = x;
        if (done.has(id) || seen.has(id)) continue;
        if (!f) { seen.set(id, Math.floor(at.getTime() / 3600000)); continue; }
        const got = nParse_(x);
        seen.set(id, Math.floor(at.getTime() / 3600000));
        count[f.name] = (count[f.name] || 0) + got.length;
        got.forEach((r, i) => rows.push(NOTIFY_HEAD.map(h => h === '受信日時' ? nFmt_(at, 'yyyy-MM-dd HH:mm') : h === 'メールID' ? id : h === '番号' ? String(i + 1) : String(r[h] ?? ''))));
      }
      rows.sort((a, b) => a[0].localeCompare(b[0]));
      if (rows.length) sh.getRange(sh.getLastRow() + 1, 1, rows.length, NOTIFY_HEAD.length).setNumberFormat('@').setValues(rows);
      total += rows.length;
    });
    nsaveSeen_(props, seen);
    props.setProperty(NOTIFY_SCAN, JSON.stringify(next < 0 ? { to: st.to, since: now } : { to: st.to, since: st.since, now, at: next }));
    if (next >= 0) Logger.log('時間が長くなったので、ここで区切りました。もう一度「run」を実行するか、1時間後の自動実行で続きを読みます');
    Logger.log(`書き込み先：「${sh.getParent().getName()}」の「${sh.getName()}」。新しく書き込んだ行：${total}件${total ? `（${Object.entries(count).filter(x => x[1]).map(([k, n]) => `${k} ${n}件`).join('、')}）` : ''}`);
    return total;
  } finally { lock.releaseLock(); }
}

// 調べるだけ（表には書きません）
function check() {
  const from = new Date(Math.max(Date.now() - 7 * nDAY, nAfter_().getTime())), query = `${nWho_()} after:${Math.floor(from.getTime() / 1000)}`;
  Logger.log(`直近7日分を調べます。検索「${query}」`);
  const n = {}, other = new Set();
  let shown = 0;
  nScan_(query, 0, Date.now(), from, () => false, mails => {
    for (const x of mails) {
      const { m, at, f } = x;
      if (!f) { // 銀行・カードらしい件名なのに、差出人の形が違うもの（アドレスは一部を伏せる）
        if (/JCB|三井住友|SMBC|PayPay銀行/i.test(m.getSubject().normalize('NFKC'))) { const a = nAddr_(m.getFrom()); other.add(/_at_/.test(a) ? a.replace(/_[^_@]*@/, '_***@') : a.replace(/^.*@/, '***@')); }
        continue;
      }
      n[f.name] = (n[f.name] || 0) + 1;
      if (shown++ >= 60) continue;
      const rows = nParse_(x);
      Logger.log(`${nFmt_(at, 'yyyy-MM-dd HH:mm')}｜${/(?:icloud|appleid)\.com$/i.test(nAddr_(m.getFrom())) ? 'iCloud経由' : '直接'}｜${m.getSubject()}｜${rows.length ? rows.map(r => `${r.種別} ${r.日付} ${r.金額 ? r.金額 + '円' : '金額の記載なし'} ${r.内容}`).join(' ／ ') : '入出金の内容が無いので読まない'}`);
    }
  });
  Logger.log(`直近7日に届いたメール：${NOTIFY_FROM.map(f => `${f.name} ${n[f.name] || 0}通`).join('、')}`);
  if (other.size) Logger.log(`差出人の形が違うため読んでいないメール：${[...other].slice(0, 10).join('、')}`);
  // 迷惑メールに入ったものは読まないので、あれば知らせる
  const spam = GmailApp.search(`in:spam ${query}`, 0, 50), bad = spam.length ? GmailApp.getMessagesForThreads(spam).flat().filter(nFrom_).length : 0;
  if (bad) Logger.log(`迷惑メールに ${bad}通あります。Gmailで「迷惑メールではない」にしてから「rescan」を実行すると読みます`);
}

// PayPay銀行の、まだ読み取りに対応していないメール（返金・入出金など）の書式を調べる（表には書きません）。PayPay銀行のメールが届くアカウントで実行し、実行ログの内容を確認してください
// 件名の種類ごとに1通だけ、宛名・メールアドレス・URL・7桁以上の番号を伏せて表示します
function samplePayPayBank() {
  const seen = new Set();
  for (const th of GmailApp.search('{from:paypay-bank.co.jp from:icloud.com from:privaterelay.appleid.com} newer_than:180d', 0, 100)) for (const m of th.getMessages()) {
    const key = m.getSubject().replace(/\d+/g, '#');
    if (nFrom_(m)?.name !== 'PayPay銀行' || seen.has(key) || seen.size >= 12) continue;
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
