// ===== カード・銀行の通知メールの取り込み =====
// tools/notify-to-sheet.gs がGmailの通知をまとめた表を読み、帳簿と照合する：
//  ・登録済みの取引（レシート・えきねっと・PayPay・Suica・銀行明細）と同じなら、口座と時刻を補うだけ（二重登録しない）
//  ・電子マネーへのチャージ・カードの引き落としは、口座間の振替（資金移動）として登録
//  ・どこにも無い利用は支出として登録。取消の通知が来た利用は打ち消す
const MAIL_KEY = 'kakeibo-mail', MAIL_SHEET = '会計簿_通知メール', MAIL_TAB = '通知メール';
const mailCfg = () => { let c = {}; try { c = JSON.parse(localStorage.getItem(MAIL_KEY)) || {}; } catch { } return { sheet: MAIL_SHEET, auto: false, ...c }; };
const mailSetCfg = c => localStorage.setItem(MAIL_KEY, JSON.stringify({ ...mailCfg(), ...c }));

function parseMailSheet(table) {
  const hi = table.findIndex(r => r.includes('発信元') && r.includes('メールID'));
  if (hi < 0) return null;
  const H = table[hi].map(c => String(c).trim());
  return table.slice(hi + 1).map(r => Object.fromEntries(H.map((h, i) => [h, String(r[i] ?? '').trim()])))
    .filter(r => r['メールID'] && /^\d{4}-\d{2}-\d{2}$/.test(r['日付']))
    .map(r => {
      const src = { 'JCB': 'jcb', '三井住友カード': 'debit', '三井住友銀行': 'smbc', 'PayPay銀行': 'ppbank' }[r['発信元']];
      return { src, kind: r['種別'], date: r['日付'], time: normTime(r['時刻']) || '', amount: Parsers.parseYen(r['金額']) || 0, desc: nk(r['内容']).trim(),
        card: nk(r['カード名称']).trim(), appr: r['承認番号'] || '', at: r['受信日時'], key: `mail:${src}:${r['メールID']}:${r['番号'] || 1}` };
    })
    .filter(r => r.src && (r.amount > 0 || /^(入金通知|振込受付)$/.test(r.kind)))
    .sort((a, b) => a.at.localeCompare(b.at) || (a.kind === '取消') - (b.kind === '取消'))
    // PayPay銀行：同じ取引明細番号の通知が2通あっても1件とする
    .filter((r, i, l) => r.src !== 'ppbank' || !r.appr || l.findIndex(x => x.src === r.src && x.appr === r.appr && x.kind === r.kind) === i);
}

// 利用先のカナ・英字表記 → 分かる名前とカテゴリ（compact した文字で比べる）
const SHOP_NAMES = [
  { re: /エキネツト|jreastviewplaza/, payee: EKI_PAYEE, category: '交通費' },
  { re: /ヨシノヤ/, payee: '吉野家', category: '外食' },
  { re: /スタバツクス/, payee: 'スターバックス', category: '外食' },
  { re: /マクドナルド/, payee: 'マクドナルド', category: '外食' },
  { re: /アマゾン|^amazon/, payee: 'Amazon' },
  { re: /ビツクカメラ/, payee: 'ビックカメラ' },
  { re: /セブンイレブン/, payee: 'セブン-イレブン', category: '食費' },
  { re: /^ロソン/, payee: 'ローソン', category: '食費' },
  { re: /フアミリマト/, payee: 'ファミリーマート', category: '食費' },
  { re: /キユウシユウエクスプレスヨヤク/, payee: 'JR九州 エクスプレス予約', category: '交通費' },
  { re: /subway$|tram|bus$|サイクル利用料金/, category: '交通費' },
  { re: /電話利用料|インタネットイニシ/, category: '通信費' },
];
// 利用先 → 名前とカテゴリ。前に同じ利用先を直していれば、その名前とカテゴリを使う
function shopOf(desc) {
  const past = S.tx.filter(t => t.kind === 'expense' && (t.memo || '').includes(`通知：${desc}`)).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))[0];
  if (past) return { payee: past.payee, category: past.category };
  const n = SHOP_NAMES.find(x => x.re.test(compact(desc))) || {};
  const payee = n.payee || desc;
  return { payee, category: n.category && S.cats.expense.includes(n.category) ? n.category : guessCategory(payee) };
}
const isEki = r => /エキネツト|jreastviewplaza/.test(compact(r.desc));
// 通知の「カード名称」→ 口座（口座名か「見分け方」が一致するもの）
const cardByName = name => { const c = compact(name); return S.accounts.find(a => a.type === 'card' && [a.name, ...keysOf(a)].some(x => compact(x) === c))?.id || null; };
// チャージ先の電子マネー
function walletOf(r) {
  const em = re => S.accounts.find(a => a.type === 'emoney' && re.test(a.name))?.id || null;
  if (/スイカ|suica/.test(compact(r.desc))) return em(/suica|スイカ/i);
  // スターバックスは、1,000円単位ちょうどの支払いをカードへの入金とみなす（通知では買い物と区別できない）
  if (/スタバツクス/.test(compact(r.desc)) && r.amount % 1000 === 0) return em(/スターバックス|スタバ|Starbucks/i);
  return null;
}

// 取消を、元の利用と組にする（三井住友は承認番号、JCBは同じカード・利用先・金額で一番近い前の利用）
function pairCancels(rows) {
  const uses = rows.filter(r => r.kind === '利用');
  for (const c of rows.filter(r => r.kind === '取消')) {
    const u = uses.filter(u => !u.off && u.src === c.src && u.amount === c.amount && `${u.date} ${u.time}` <= `${c.date} ${c.time || '99'}`
      && (c.appr ? u.appr === c.appr : u.card === c.card && u.desc === c.desc)).at(-1);
    if (u) { u.off = c; c.off = u; }
  }
}

// 複数のアカウントの表を1つにまとめる。同じ通知が両方の表にあれば（転送・メールの引っ越し）1件とする
// 1つの表の中の同じ内容の行は、別々の利用なのでそのまま残す
async function mergeMailLists(lists) {
  const known = extIds(), tomb = (await DB.getMeta('tombstones', {})).tx || {}, out = [], groups = new Map();
  for (const l of lists) {
    const nth = new Map();
    for (const r of l) {
      const same = [r.src, r.kind, r.date, r.time, r.amount, r.desc, r.card, r.appr].join('|'), n = nth.get(same) || 0;
      nth.set(same, n + 1);
      const k = `${same}#${n}`, g = groups.get(k);
      if (!g) { groups.set(k, r); out.push(r); }
      else if (known.has(r.key) || tomb[r.key.replace(/:/g, '_')]) g.key = r.key; // 登録に使った方のメールを、この通知の番号にする
    }
  }
  return out.sort((a, b) => a.at.localeCompare(b.at) || (a.kind === '取消') - (b.kind === '取消'));
}

// 金額の書かれていない振込の通知のうち、同じ日の三井住友銀行の入金・振込が帳簿に見つからないもの
// tomb：削除の記録。「記帳済み」を押した通知もここに残す（ほかの端末にも同期される）
function openNotices(rows, tomb = {}) {
  const B = bankFor('三井住友銀行'), left = new Map(), ask = [];
  // カテゴリが「送金」でなくても、同じころに手入力した支払いなら振込とみなす
  const handNear = (t, r) => (t.source || 'manual') === 'manual' && payMin(t) != null && r.time && Math.abs(payMin(t) - payMin(r)) <= 60;
  for (const r of rows.filter(r => /^(入金通知|振込受付)$/.test(r.kind) && !tomb[r.key.replace(/:/g, '_')])) {
    const k = `${r.kind}|${r.date}`;
    if (!left.has(k)) left.set(k, S.tx.filter(t => t.date === r.date && !isAdj(t) && (r.kind === '入金通知'
      ? t.kind === 'income' && t.accountId === B && t.category !== '返金' || t.kind === 'transfer' && t.toAccountId === B
      : t.accountId === B && (t.kind === 'expense' && (t.category === '送金' || FURIKOMI.test(`${t.payee} ${t.memo}`) || handNear(t, r)) || t.kind === 'transfer' && ['bank', 'invest', 'other'].includes(acct(t.toAccountId)?.type)))).length);
    if (left.get(k) > 0) left.set(k, left.get(k) - 1); else ask.push(r);
  }
  return ask;
}

let mailBusy = false, mailRows = null;
async function mailApply(rows) {
  const out = { add: [], move: [], link: 0, cancel: 0, hold: [], plan: [], ask: [], cards: new Map() };
  rows.forEach(r => { delete r.off; });
  pairCancels(rows);
  const tomb = (await DB.getMeta('tombstones', {})).tx || {};
  const offKeys = new Set(rows.filter(r => r.off && r.kind === '利用').map(r => r.key));
  const cancelKeys = new Set(rows.filter(r => r.kind === '取消').map(r => r.key));
  const idOf = r => r.key.replace(/:/g, '_');
  const refsOf = t => [t.extId, ...(t.refs || [])].filter(Boolean);
  // えきねっとの切符と通知の時刻の差（分）。購入・変更のどれとも合わなければ Infinity
  const gapOf = (t, r) => Math.min(...t.ekiAt.map(a => ekiGap(a, r)));
  // 払戻手数料・変更の差額だけの請求は、えきねっとの取引に含まれている
  const isPart = (t, r) => {
    const fee = (t.memo || '').match(/払戻手数料 ¥([\d,]+)/), chg = (t.memo || '').match(/（変更 ¥([\d,]+)→¥([\d,]+)）/), n = s => +s.replace(/,/g, '');
    return !!(fee && n(fee[1]) === r.amount || chg && n(chg[2]) - n(chg[1]) === r.amount);
  };
  // 前の版で、日時の合わない別の切符に付けてしまった通知を外す（取引ごとに1回だけ）。外した通知は、下で照合し直す
  for (const t of S.tx.filter(t => t.source === 'ekinet' && t.kind === 'expense' && t.ekiAt && !t.ekiChk)) {
    const off = rows.filter(r => (t.refs || []).includes(r.key) && isEki(r) && gapOf(t, r) === Infinity && !(isPart(t, r) && dayDiff(t.date, r.date) <= 3)).map(r => r.key);
    if (off.length) t.refs = t.refs.filter(k => !off.includes(k));
    t.ekiChk = 1; await saveTx(t);
  }
  const seen = extIds();
  // 申込の行が無い切符の変更（えきねっとの取り込みで読んだもの）のうち、通知と日時が合う一番近いもの
  const ekiChg = await DB.getMeta('ekiChg', []), later = [];
  const chgNear = (r, f) => ekiChg.filter(c => ekiGap(c.at, r) < Infinity && f(c)).sort((a, b) => ekiGap(a.at, r) - ekiGap(b.at, r))[0];
  const chgPrev = c => ekiChg.filter(x => x.rsv === c.rsv && x.at < c.at).at(-1);
  // 同じ発信元の別の通知と、すでに組になっている取引（取り消された利用の分は除く）
  const claimed = (t, r) => refsOf(t).some(k => k.startsWith(`mail:${r.src}:`) && !offKeys.has(k) && !(t.kind === 'expense' && cancelKeys.has(k)));
  const minOf = r => payMin({ date: r.date, time: r.time });
  const near = (t, r, tol = 20) => payMin(t) != null && minOf(r) != null ? Math.abs(payMin(t) - minOf(r)) <= tol : t.date === r.date;
  const byNear = r => (a, b) => (nameSim(b.payee, shopOf(r.desc).payee) - nameSim(a.payee, shopOf(r.desc).payee)) || (dayDiff(a.date, r.date) - dayDiff(b.date, r.date));
  const note = r => `通知：${r.desc}${r.appr ? `（${r.src === 'debit' ? 'V' : ''}${r.appr}）` : ''}`;
  const link = async (t, r, chg = {}) => {
    const moved = chg.accountId && chg.accountId !== t.accountId;
    if (moved) out.move.push(`${t.payee || ''} ${stampLabel(t)}：${acctName(t.accountId)} → ${acctName(chg.accountId)}`);
    Object.assign(t, chg);
    t.refs = [...new Set([...(t.refs || []), r.key])];
    seen.add(r.key); out.link++;
    await saveTx(t);
  };
  const create = async (r, tx) => {
    const t = { id: idOf(r), createdAt: Date.now(), date: r.date, time: r.time, amount: r.amount, source: 'mail', extId: r.key, memo: note(r), ...tx };
    seen.add(r.key); out.add.push(t);
    await saveTx(t);
  };
  const ekiAuto = ekiCfg().auto;
  const oldest = new Date(Date.now() - 150 * 864e5).toISOString().slice(0, 10); // 削除の記録が残る期間（180日）より短くする
  const age = r => Date.now() - Date.parse(`${r.date}T${r.time || '00:00'}:00+09:00`);

  for (const r of rows) {
    if (r.date < oldest) continue;
    if (r.kind === '入金通知' || r.kind === '振込受付') continue; // 金額が無い。最後にまとめて確かめる
    // ---- 組になった利用と取消 ----
    if (r.off) {
      if (r.kind === '利用') continue;
      const u = S.tx.find(t => refsOf(t).includes(r.off.key));
      if (!u || seen.has(r.key)) continue; // まだ登録していない利用なら、どちらも登録しない
      if (u.ekiRsv || isEki(r) && u.source !== 'mail') continue; // えきねっとの変更・払戻のメールで処理する
      if (u.source === 'mail' && u.extId === r.off.key && !u.refs?.length && !u.billedAt && !u.fileId) {
        await deleteTx(u.id); out.cancel++; continue;
      }
      const same = S.tx.find(t => t !== u && t.kind === 'income' && t.accountId === u.accountId && t.amount === r.amount && dayDiff(t.date, r.date) <= 14 && !claimed(t, r));
      if (same) { await link(same, r); continue; }
      if (tomb[idOf(r)]) continue;
      await create(r, u.kind === 'transfer' ? { kind: 'transfer', accountId: u.toAccountId, toAccountId: u.accountId, payee: `${u.payee || CHARGE}の取消` }
        : { kind: 'income', accountId: u.accountId, category: S.cats.income.includes('返金') ? '返金' : '未分類', payee: `${u.payee || r.desc}の取消` });
      out.cancel++; continue;
    }
    if (seen.has(r.key) || tomb[idOf(r)]) continue; // 登録済み、または自分で削除したもの

    // ---- 銀行口座の出金・引き落とし：銀行明細と同じ照合を使う ----
    if (r.src === 'smbc') {
      const A = bankFor('三井住友銀行'); if (!A) continue;
      if (r.date > today()) { out.plan.push(r); continue; } // 引き落とし日が来たら登録する
      const used = new Set(S.tx.filter(t => claimed(t, r)).map(t => t.id));
      const [res] = bankBuild(A, [{ date: r.date, time: r.time, amount: r.amount, direction: 'out', balance: null, description: r.desc, ext: r.key }], { used });
      seen.add(r.key);
      if (res.dup) { out.link++; continue; }
      if (res.tx._apply) { await res.tx._apply(); out.link++; out.move.push(`${res.tx.payee || ''} ${stampLabel(res.tx)}：${res.note.replace(/^[^\s]+ /, '')}`); continue; }
      const { kind, accountId, toAccountId, category, payee, unsure } = res.tx;
      await create(r, { kind, accountId, payee, ...(toAccountId ? { toAccountId } : { category }), memo: note(r) + (unsure ? '（どのカードの引き落としか要確認）' : '') });
      continue;
    }

    // ---- カード・デビットの利用 ----
    const A = r.src === 'jcb' ? cardByName(r.card) : bankFor(r.src === 'ppbank' ? 'PayPay銀行' : '三井住友銀行');
    if (!A) { if (r.src === 'jcb') out.cards.set(r.card, (out.cards.get(r.card) || 0) + 1); continue; }
    const cancel = r.kind === '取消';
    const free = S.tx.filter(t => t.amount === r.amount && !isAdj(t) && !claimed(t, r));
    // 銀行明細から取り込み済み：利用番号（承認番号）が同じ
    const byNo = r.appr && free.find(t => t.accountId === A && t.kind !== (cancel ? 'expense' : 'income') && vnum(`${t.payee} ${t.memo}`) === r.appr && dayDiff(t.date, r.date) <= 60);
    if (byNo) { await link(byNo, r, normTime(byNo.time) ? {} : { time: r.time, date: r.date }); continue; }
    if (cancel) { // 元の利用が表に無い取消（開始日より前の利用など）→ 返金
      const inc = free.filter(t => t.kind === 'income' && t.accountId === A && dayDiff(t.date, r.date) <= 14).sort(byNear(r))[0];
      if (inc) { await link(inc, r); continue; }
      // えきねっとの変更：変更前の代金の取消。帳簿は元の取引を変更後の金額に書き換えてあるので、返金として足さない
      const chgd = isEki(r) && S.tx.filter(t => {
        if (t.kind !== 'expense' || !t.ekiRsv || t.source !== 'ekinet' || dayDiff(t.date, r.date) > 3 || (t.refs || []).some(k => cancelKeys.has(k))) return false;
        if (t.ekiAt && gapOf(t, r) === Infinity) return false;
        const c = (t.memo || '').match(/（変更 ¥([\d,]+)→/);
        return c ? +c[1].replace(/,/g, '') === r.amount : t.amount === r.amount && (t.refs || []).some(k => k.startsWith('ekinet:'));
      }).sort((a, b) => dayDiff(a.date, r.date) - dayDiff(b.date, r.date))[0];
      // 申込の行が無い切符の変更に伴う取消：元の支出が帳簿にあれば返金にし、無ければ（取り込み前の購入なので）返金として足さない
      const pc = isEki(r) && chgNear(r, c => { const p = chgPrev(c); return p ? p.amount === r.amount && (ekiPayAcct(p) || A) === A : ekiGap(c.at, r) <= 30; });
      if (pc && !(chgd && (chgd.ekiAt ? gapOf(chgd, r) : 720) <= ekiGap(pc.at, r))) {
        const p = chgPrev(pc), org = free.filter(t => t.kind === 'expense' && t.accountId === A && !t.ekiRsv && !hasRef(t, 'cancel:') && `${t.date} ${normTime(t.time) || ''}` < `${r.date} ${r.time}`
          && (p ? dayDiff(t.date, p.at.slice(0, 10)) <= 3 && (nameSim(t.payee, EKI_PAYEE) || t.category === '交通費') : dayDiff(t.date, r.date) <= 60 && nameSim(t.payee, EKI_PAYEE))).sort((a, b) => b.date.localeCompare(a.date))[0];
        if (!org) { later.push([pc.rsv, r]); continue; }
        org.refs = [...(org.refs || []), `cancel:${r.key}`]; await saveTx(org);
        await create(r, { kind: 'income', accountId: A, category: S.cats.income.includes('返金') ? '返金' : '未分類', payee: `${EKI_PAYEE}の取消` });
        continue;
      }
      if (chgd) { await link(chgd, r); continue; }
      if (isEki(r) && ekiAuto && age(r) < 864e5) { out.hold.push(r); continue; }
      await create(r, { kind: 'income', accountId: A, category: S.cats.income.includes('返金') ? '返金' : '未分類', payee: `${shopOf(r.desc).payee}の取消` });
      continue;
    }
    if (isEki(r)) {
      const eki = t => t.ekiRsv || nameSim(t.payee, EKI_PAYEE);
      const e = free.filter(t => t.kind === 'expense' && eki(t) && !t.ekiClosed && ['card', 'bank'].includes(acct(t.accountId)?.type)
        && (t.ekiAt ? gapOf(t, r) < Infinity : t.ekiRsv ? dayDiff(t.date, r.date) <= 45 && dayDiff(r.date, t.date) * (r.date > t.date) <= 1 : dayDiff(t.date, r.date) <= 3)
        && !(t.source === 'bank' && (t.accountId !== A || r.appr && vnum(`${t.payee} ${t.memo}`))))
        .sort((a, b) => (b.accountId === A) - (a.accountId === A) || (a.ekiAt ? gapOf(a, r) : 1e4) - (b.ekiAt ? gapOf(b, r) : 1e4) || dayDiff(a.date, r.date) - dayDiff(b.date, r.date))[0];
      // 申込の行が無い切符の変更：変更後の代金がこのカードに請求されているので、その切符の支出として登録する
      const c = chgNear(r, c => c.amount === r.amount && ekiPayAcct(c) === A && !seen.has(`ekinet:${c.mail}`) && !S.tx.some(t => t.kind === 'expense' && t.ekiRsv === c.rsv && !t.ekiClosed));
      if (c && !(e && e.accountId === A && (e.ekiAt ? gapOf(e, r) : 720) <= ekiGap(c.at, r))) {
        await create(r, { date: c.at.slice(0, 10), time: c.at.slice(11, 16) || r.time, kind: 'expense', accountId: A, category: '交通費', payee: EKI_PAYEE, source: 'ekinet', extId: `ekinet:${c.mail}`, refs: [r.key],
          ekiRsv: c.rsv, ekiPay: true, ekiAt: [c.at], ekiChk: 1, transit: { from: c.from, to: c.to }, memo: c.memo });
        seen.add(`ekinet:${c.mail}`); continue;
      }
      // 別のカードの予約しか無いとき：カードを変えた直後かもしれないので、えきねっとの変更メールが表に載るのを1日待つ
      if (e && e.accountId !== A && e.ekiPay && ekiAuto && age(r) < 864e5) { out.hold.push(r); continue; }
      if (e) { await link(e, r, { accountId: A }); continue; }
      const part = S.tx.find(t => t.ekiRsv && !claimed(t, r) && dayDiff(t.date, r.date) <= 3 && isPart(t, r));
      if (part) { await link(part, r); continue; }
      if (ekiAuto && age(r) < 864e5) { out.hold.push(r); continue; } // えきねっとのメールが表に載るのを1日待つ
    }
    const W = walletOf(r);
    if (W) { // チャージ：PayPay・Suicaの履歴や手入力で登録済みなら口座を直す
      // 手入力のチャージは時刻がおおよそのことが多いので、同じ日・同じ金額なら同じものとみなす
      const ch = free.filter(t => t.kind === 'transfer' && t.toAccountId === W);
      const c = ch.filter(t => dayDiff(t.date, r.date) <= 1 && (payMin(t) == null || near(t, r))).sort(byNear(r))[0]
        || ch.find(t => (t.source || 'manual') === 'manual' && t.date === r.date);
      if (c) { await link(c, r, { accountId: A }); continue; }
    }
    const x = free.filter(t => t.kind === 'expense' && !t.ekiRsv && (
      t.source === 'bank' ? t.accountId === A && debitNear(r.date, t.date) && !(r.appr && vnum(`${t.payee} ${t.memo}`))
        : near(t, r) && (t.accountId === A || ['receipt', 'pdf', 'manual', 'paypay'].includes(t.source || 'manual') && acct(t.accountId)?.type !== 'emoney'))).sort(byNear(r))[0];
    if (x) { await link(x, r, { accountId: A, ...(normTime(x.time) || !r.time ? {} : { time: r.time }) }); continue; }
    if (W) { await create(r, { kind: 'transfer', accountId: A, toAccountId: W, payee: CHARGE }); continue; }
    await create(r, { kind: 'expense', accountId: A, ...shopOf(r.desc) });
  }

  // 取り込み前に買った切符の取消：切符が登録できていれば、その取引に付けておく（金額は動かさない）
  for (const [rsv, r] of later) {
    const t = S.tx.find(t => t.kind === 'expense' && t.source === 'ekinet' && t.ekiRsv === rsv);
    if (t) await link(t, r); else if (age(r) < 864e5) out.hold.push(r);
  }
  out.ask = openNotices(rows.filter(r => r.date >= oldest), tomb);
  return out;
}

const mailDay = r => `${+r.date.slice(5, 7)}/${+r.date.slice(8, 10)}${r.time ? ' ' + r.time : ''}`;
function mailShow(o, n) {
  const el = $('#mail-status'); if (!el) return;
  const list = (h, a) => a.length ? `<details ${a.length <= 8 ? 'open' : ''}><summary>${h}（${a.length}件）</summary><ul>${a.map(x => `<li>${x}</li>`).join('')}</ul></details>` : '';
  const moves = o.add.filter(t => t.kind === 'transfer'), others = o.add.filter(t => t.kind !== 'transfer');
  el.innerHTML = `<p>${esc(new Date().toLocaleString('ja-JP'))} に確認しました（通知 ${n}件）。${o.add.length || o.link || o.cancel ? `新しく登録 ${o.add.length}件・登録済みの取引と照合 ${o.link}件${o.cancel ? `・取消 ${o.cancel}件` : ''}` : '新しい通知はありませんでした'}</p>`
    + [...o.cards].map(([name, c]) => `<div class="alert warn" data-card="${esc(name)}">「<b>${esc(name)}</b>」の利用通知が ${c}件あります。どの口座に記録しますか？
        <div class="toolbar"><select class="mail-acct"><option value="">新しいカード口座を作る</option>${S.accounts.filter(a => a.type === 'card').map(a => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}</select><button class="mail-card">この口座に記録する</button></div></div>`).join('')
    + (o.ask.length ? `<div class="alert warn">三井住友銀行の振込の通知には金額が書かれていません。次の <span class="ask-n">${o.ask.length}</span>件は帳簿にまだ無いので、銀行明細を取り込むか、金額を入力してください。もう記帳してあるものは「記帳済み」を押すと、次から出ません。
        <ul>${o.ask.map(r => `<li>${mailDay(r)} ${r.kind === '入金通知' ? '振込の入金' : '振込（送金）'} <button class="small secondary mail-amt" data-kind="${r.kind === '入金通知' ? 'income' : 'expense'}" data-date="${r.date}" data-time="${r.time}">金額を入力</button> <button class="small secondary mail-done" data-key="${esc(r.key)}">記帳済み</button></li>`).join('')}</ul></div>` : '')
    + list('🔁 資金移動として登録', moves.map(t => `${esc(stampLabel(t))} ${esc(acctName(t.accountId))} → ${esc(acctName(t.toAccountId))}（${esc(t.payee)}）${/要確認/.test(t.memo) ? ' ⚠ どのカードの引き落としか確認してください' : ''}`))
    + list('支出・返金として登録', others.map(t => `${esc(stampLabel(t))} ${esc(t.payee)}（${esc(acctName(t.accountId))}・${esc(t.category)}）`))
    + list('口座を直した取引', o.move.map(esc))
    + list('これからの引き落とし（当日に登録します）', o.plan.map(r => `${mailDay(r)} ${yen(r.amount)} ${esc(r.desc)}`))
    + list('えきねっとのメールを待っている利用（1日待って無ければ登録します）', o.hold.map(r => `${mailDay(r)} ${yen(r.amount)}`));
}
async function mailProcess(rows) {
  mailRows = rows;
  const o = await mailApply(rows);
  const sum = [o.add.length && `登録 ${o.add.length}件`, o.link && `照合 ${o.link}件`, o.cancel && `取消 ${o.cancel}件`].filter(Boolean).join('・');
  if (sum) { toast(`通知メール：${sum}`); refreshPayeeList(); if (['dashboard', 'list'].includes(currentView)) renderers[currentView]?.(); }
  mailShow(o, rows.length);
  // 読んだ通知をこの端末に残し、いつでも履歴として見られるようにする（同期はしない。ほかの端末も同じ表を読む）
  await DB.setMeta('mailLog', { at: Date.now(), rows: rows.map(({ off, ...r }) => r) });
  await renderMailHist();
  return o;
}

// ---------- 取り込んだ通知の履歴 ----------
const MAIL_SRC = { jcb: 'JCB', debit: '三井住友カード（デビット）', smbc: '三井住友銀行', ppbank: 'PayPay銀行' };
MONTH_PICKERS.mail = { box: '#mail-months', input: '#mail-month', all: '', render: () => renderMailHist() };
$('#mail-months').addEventListener('click', e => { const b = e.target.closest('button[data-m]'); if (b) { $('#mail-month').value = b.dataset.m; renderMailHist(); } });
$('#mail-src').addEventListener('change', () => renderMailHist());
async function renderMailHist() {
  const log = await DB.getMeta('mailLog', null), tomb = (await DB.getMeta('tombstones', {})).tx || {};
  const byKey = new Map();
  for (const t of S.tx) for (const k of [t.extId, ...(t.refs || [])]) if (k?.startsWith('mail:')) byKey.set(k, t);
  // この端末でまだ表を読んでいなければ、同期で届いた取引から組み立てる
  const rows = log ? log.rows.map(r => ({ ...r })) : [...byKey].map(([key, t]) => ({ key, src: key.split(':')[1], kind: t.kind === 'income' ? '取消' : '利用', date: t.date, time: normTime(t.time) || '', amount: t.amount, desc: (t.memo || '').match(/通知：([^（]+)/)?.[1] || t.payee || '', card: '' }));
  pairCancels(rows);
  const ask = new Set(openNotices(rows, tomb).map(r => r.key));
  const state = r => {
    const t = byKey.get(r.key), b = (c, x) => `<span class="badge ${c}" style="margin-left:0">${x}</span>`;
    if (t) return b(t.id === r.key.replace(/:/g, '_') ? 'blue' : 'billed', t.id === r.key.replace(/:/g, '_') ? '新しく登録' : '登録済みと照合')
      + `<div class="small">${esc(t.payee || '')}（${esc(acctName(t.accountId))}${t.toAccountId ? ` → ${esc(acctName(t.toAccountId))}` : t.category ? `・${esc(t.category)}` : ''}）</div><button class="link small" data-edit="${esc(t.id)}">取引を開く</button>`;
    if (r.off) return b('', '取消と相殺');
    if (/^(入金通知|振込受付)$/.test(r.kind)) return ask.has(r.key)
      ? b('red', '未登録') + `<div class="small">通知に金額がありません <button class="small secondary mail-amt" data-kind="${r.kind === '入金通知' ? 'income' : 'expense'}" data-date="${r.date}" data-time="${r.time}">金額を入力</button> <button class="small secondary mail-done" data-key="${esc(r.key)}">記帳済み</button></div>` : b('billed', '帳簿にあり');
    if (tomb[r.key.replace(/:/g, '_')]) return b('', '削除した取引');
    if (r.date > today()) return b('', '引き落とし予定');
    if (r.src === 'jcb' && !cardByName(r.card)) return b('red', '未登録') + '<div class="small">カードの記録先が決まっていません。「今すぐ取り込む」で選べます</div>';
    return b('red', '未登録') + (isEki(r) ? '<div class="small">えきねっとのメールを待っています</div>' : '');
  };
  drawMonths('mail');
  const m = $('#mail-month').value, src = $('#mail-src').value;
  const list = rows.filter(r => (!m || r.date.startsWith(m)) && (!src || r.src === src)).sort((a, b) => `${b.date} ${b.time}`.localeCompare(`${a.date} ${a.time}`));
  $('#mail-hist-info').textContent = `${list.length}件${log ? `（${new Date(log.at).toLocaleString('ja-JP')} に読んだ内容）` : ''}`;
  $('#mail-hist').innerHTML = list.length ? '<tr><th>日時</th><th>通知の内容と、帳簿での扱い</th><th class="num">金額</th></tr>' + list.map(r => `<tr>
      <td class="nowrap">${r.date.slice(0, 4) === today().slice(0, 4) ? '' : `<div class="small muted">${r.date.slice(0, 4)}年</div>`}${+r.date.slice(5, 7)}/${+r.date.slice(8, 10)}${r.time ? `<div class="small muted">${r.time}</div>` : ''}</td>
      <td style="overflow-wrap:anywhere;white-space:normal">${esc(r.desc)}<div class="small muted">${esc(r.card || MAIL_SRC[r.src] || '')}・${esc(r.kind)}</div>${state(r)}</td>
      <td class="num">${r.amount ? `<span class="${r.kind === '取消' ? 'inc' : 'exp'}">${r.kind === '取消' ? '+' : '−'}${yen(r.amount)}</span>` : '—'}</td></tr>`).join('') : `<tr><td class="muted">${rows.length ? 'この期間の通知はありません' : 'まだ取り込んだ通知はありません'}</td></tr>`;
}
const bankView = renderers.bank;
renderers.bank = () => { bankView(); renderMailHist(); };
const mailAmount = d => openEntry({ kind: d.kind, date: d.date, time: d.time, accountId: bankFor('三井住友銀行'), category: d.kind === 'income' ? '受取' : '送金', payee: d.kind === 'income' ? '振込入金' : '振込', source: 'manual' }, { manual: true });
$('#mail-hist').addEventListener('click', e => {
  if (e.target.classList.contains('mail-done')) return mailDone(e.target.dataset.key);
  if (e.target.classList.contains('mail-amt')) return mailAmount(e.target.dataset);
  const t = e.target.dataset.edit && S.tx.find(x => x.id === e.target.dataset.edit);
  if (t) openEntry(t);
});
// interactive=false：アプリを開いたとき・同期のたびの自動実行（ログインが切れていれば何もしない。10分に1回まで）
async function mailRun({ interactive = false } = {}) {
  if (mailBusy) return; mailBusy = true;
  const status = m => { const el = $('#mail-status'); if (el) el.innerHTML = m; };
  try {
    const c = mailCfg();
    if (!interactive && (!c.auto || !driveClient || !Drive.canRead() || !Drive.tokenValid() || Date.now() - (c.last || 0) < 10 * 60000)) return;
    status('通知メールの表を確認しています…');
    // 名前の検索・共有された表の一覧・URLで指定した表 を合わせる（同じ表は1つに）
    const [byName, shared, byUrl] = await Promise.all([Drive.findSheets(c.sheet), Drive.sharedSheets(),
      Promise.all((c.ids || []).map(id => Drive.sheetInfo(id).then(x => ({ ...x, picked: true }), err => { if (err.auth) throw err; return null; })))]);
    const f = [...new Map([...byName, ...shared, ...byUrl.filter(Boolean)].filter(x => x.picked || x.name === c.sheet).map(x => [x.id, x])).values()];
    // 別のアカウントから共有された表は、中身を帳簿に入れてよいか1回だけ確かめる（知らない人が同じ名前の表を共有してきても読まない）
    const mine = f.filter(x => x.ownedByMe || (c.trust || []).includes(x.id)), others = f.filter(x => !mine.includes(x));
    const askShare = () => others.length && $('#mail-status')?.insertAdjacentHTML('beforeend', others.map(x => `<div class="alert warn">別のアカウント（${esc(x.owners?.[0]?.emailAddress || '不明')}）から「${esc(x.name)}」が共有されています。自分のもう1つのアカウントなら、読み込みを許可してください。 <button class="small mail-trust" data-id="${esc(x.id)}">この表も読む</button></div>`).join(''));
    if (!mine.length && others.length) { status(''); askShare(); return; }
    if (!f.length) { status(`「${esc(c.sheet)}」というスプレッドシートが見つかりません。別のアカウントで作った表は、このアプリの同期で使うアカウントに共有してください。共有済みなら、表のURLを貼ると直接読みます。
        <div class="toolbar"><input id="mail-url" placeholder="https://docs.google.com/spreadsheets/d/…" style="width:22em;max-width:100%"><button class="mail-url">この表を読む</button></div>`); return; }
    // 1枚目のシートと、スクリプトに書き込み先の表を指定したときにできる「通知メール」タブの両方を読む（同じ通知は1件にまとまる）
    const tables = (await Promise.all(mine.map(x => Promise.all([
      Drive.sheetCsv(x.id).then(t => Parsers.csv(String(t).replace(/^\uFEFF/, ''))),
      Drive.sheetValues(x.id, MAIL_TAB).catch(err => { if (err.noTab) return []; throw err; }),
    ])))).flat();
    const lists = tables.map(parseMailSheet).filter(Boolean);
    const rows = lists.length ? await mergeMailLists(lists) : null;
    if (!rows) { status(`「${esc(c.sheet)}」の1枚目のシートの形が違います（「発信元」「メールID」の見出しが必要です）。`); return; }
    await mailProcess(rows);
    askShare();
    mailSetCfg({ auto: true, last: Date.now() });
  } catch (err) {
    console.error(err);
    status(esc(err.auth ? 'Googleへのログインが切れています。「今すぐ取り込む」を押してください' : /\(403\)/.test(err.message) ? 'ドライブのファイルを読む許可がありません。「今すぐ取り込む」を押して許可してください' : err.message));
    if (interactive) toast(err.message);
  } finally { mailBusy = false; }
}
$('#mail-run').addEventListener('click', () => {
  if (!driveClient) return toast('先に「設定」でGoogleドライブ同期を設定してください');
  Drive.setClient(driveClient);
  if (!Drive.canRead() || !Drive.tokenValid()) {
    if (Drive.usesRedirect()) toast('Googleの許可画面に移動します。戻ったら、もう一度「今すぐ取り込む」を押してください');
    Drive.signIn(false, 'read').then(() => mailRun({ interactive: true }), err => toast(err.message));
    return;
  }
  mailRun({ interactive: true });
});
$('#mail-copy').addEventListener('click', async () => {
  try {
    await navigator.clipboard.writeText(await (await fetch('tools/notify-to-sheet.gs', { cache: 'no-cache' })).text());
    toast('スクリプトをコピーしました。Apps Scriptに貼り付けてください');
  } catch (err) { toast('コピーできませんでした：' + err.message); }
});
// 「記帳済み」：この通知の注意を、これからは出さない
async function mailDone(key) {
  await addTombstone('tx', key.replace(/:/g, '_'));
  const li = $$('#mail-status .mail-done').find(b => b.dataset.key === key)?.closest('li'), box = li?.closest('.alert');
  li?.remove();
  if (box) { const n = $$('li', box).length; if (n) $('.ask-n', box).textContent = n; else box.remove(); }
  await renderMailHist(); toast('記帳済みにしました');
}
$('#mail-status').addEventListener('click', async e => {
  if (e.target.classList.contains('mail-done')) return mailDone(e.target.dataset.key);
  if (e.target.classList.contains('mail-amt')) return mailAmount(e.target.dataset);
  if (e.target.classList.contains('mail-url')) {
    const id = ($('#mail-url').value.match(/\/d\/([\w-]{20,})/) || [])[1];
    if (!id) return toast('スプレッドシートのURL（/d/ を含むもの）を貼ってください');
    const c = mailCfg(); // 自分でURLを貼った表は、読み込みを許可したものとする
    mailSetCfg({ ids: [...new Set([...(c.ids || []), id])], trust: [...new Set([...(c.trust || []), id])] });
    return mailRun({ interactive: true });
  }
  if (e.target.classList.contains('mail-trust')) {
    mailSetCfg({ trust: [...new Set([...(mailCfg().trust || []), e.target.dataset.id])] });
    return mailRun({ interactive: true });
  }
  if (!e.target.classList.contains('mail-card') || mailBusy) return;
  const box = e.target.closest('[data-card]'), name = box.dataset.card, id = $('.mail-acct', box).value, a = acct(id);
  if (a) { a.keys = [a.keys, name].filter(Boolean).join(', '); a.updatedAt = Date.now(); }
  else S.accounts.push({ id: 'a_' + uid().slice(0, 8), name, type: 'card', initial: 0, updatedAt: Date.now() });
  await DB.setMeta('accounts', S.accounts);
  mailBusy = true;
  try { await mailProcess(mailRows); } finally { mailBusy = false; }
});

// ---------- 1つのカード口座を2枚に分ける（口座・照合） ----------
function openCardSplit(a) {
  const nums = keysOf(a).filter(k => /^\d{4}$/.test(k));
  const rows = [nums[0] || '', nums[1] || ''];
  const box = $('#card-split');
  box.innerHTML = `<form class="alert"><b>「${esc(a.name)}」を2枚のカードに分ける</b>
    ${rows.map((n, i) => `<div class="toolbar"><label>カード名 <input name="name${i}" value="${i ? '' : esc(a.name)}" required></label><label>下4桁 <input name="num${i}" value="${n}" inputmode="numeric" pattern="\\d{4}" maxlength="4" required style="width:5em"></label>
      <label class="inline"><input type="radio" name="main" value="${i}" ${i ? '' : 'checked'}> 今までの取引（${S.tx.filter(t => t.accountId === a.id || t.toAccountId === a.id).length}件）はこのカード</label></div>`).join('')}
    <div class="toolbar"><button>分ける</button> <button type="button" class="secondary cancel">やめる</button></div></form>`;
  $('.cancel', box).addEventListener('click', () => { box.innerHTML = ''; });
  $('form', box).addEventListener('submit', async e => {
    e.preventDefault();
    const f = e.target.elements, m = +f.main.value, o = 1 - m;
    const v = i => ({ name: f['name' + i].value.trim(), num: f['num' + i].value });
    if (v(0).num === v(1).num || v(0).name === v(1).name) return toast('2枚のカード名と下4桁は、別のものにしてください');
    // 「JCB」のようなブランド名だけの見分け方は、2枚を区別できないので外す
    const rest = keysOf(a).filter(k => !/^\d{4}$/.test(k) && !/^(JCB|VISA|Master ?Card|AMEX)$/i.test(k)), extra = nums.filter(n => n !== v(o).num && n !== v(m).num);
    const now = Date.now();
    Object.assign(a, { name: v(m).name, keys: [v(m).num, ...extra, ...rest].join(', '), updatedAt: now });
    S.accounts.splice(S.accounts.indexOf(a) + 1, 0, { id: 'a_' + uid().slice(0, 8), name: v(o).name, type: 'card', initial: 0, keys: v(o).num, updatedAt: now });
    await DB.setMeta('accounts', S.accounts);
    box.innerHTML = ''; renderers.accounts(); toast(`「${v(m).name}」と「${v(o).name}」に分けました`);
  });
  box.scrollIntoView({ block: 'center' });
}
$('#acct-table').addEventListener('click', e => { if (e.target.classList.contains('splitacct')) openCardSplit(acct(e.target.closest('tr[data-id]').dataset.id)); });
