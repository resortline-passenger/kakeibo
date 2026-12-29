// 各種取り込みデータの解析
const Parsers = (() => {
  const nfkc = s => (s || '').normalize('NFKC');

  // 金額文字列 → 整数円（解析できなければ null）
  function parseYen(s) {
    if (s == null) return null;
    let t = nfkc(String(s)).replace(/[¥\\円,\s]/g, '');
    if (t === '' || t === '-') return null;
    const neg = /^[-−▲△]/.test(t);
    t = t.replace(/^[+\-−▲△]/, '');
    if (!/^\d+$/.test(t)) return null;
    const n = parseInt(t, 10);
    return neg ? -n : n;
  }

  // 文字コード自動判定（UTF-8 → だめなら Shift_JIS）
  function decode(buf) {
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^\uFEFF/, ''); }
    catch { return new TextDecoder('shift_jis').decode(buf); }
  }

  // RFC4180 準拠の CSV パーサ
  function csv(text) {
    const rows = []; let row = [], f = '', q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; }
        else f += c;
      } else if (c === '"') q = true;
      else if (c === ',') { row.push(f); f = ''; }
      else if (c === '\n' || c === '\r') {
        if (c === '\r' && text[i + 1] === '\n') i++;
        row.push(f); rows.push(row); row = []; f = '';
      } else f += c;
    }
    if (f !== '' || row.length) { row.push(f); rows.push(row); }
    return rows.filter(r => r.some(x => x.trim() !== ''));
  }

  const pad = n => String(n).padStart(2, '0');
  const ymd = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;

  function parsePayPay(text) {
    const rows = csv(text);
    if (!rows.length) throw new Error('CSVが空です');
    const hi = rows.findIndex(r => r.some(c => c.includes('取引日')));
    if (hi < 0) throw new Error('PayPayのCSV形式ではありません（「取引日」列が見つかりません）');
    const head = rows[hi].map(h => nfkc(h).trim());
    const col = (...names) => head.findIndex(h => names.some(n => h.includes(n)));
    const c = {
      date: col('取引日'), out: col('出金金額'), inn: col('入金金額'),
      content: col('取引内容'), partner: col('取引先'), method: col('取引方法'),
      no: col('取引番号'), kubun: col('支払い区分'),
    };
    if (c.out < 0 && c.inn < 0) throw new Error('出金金額／入金金額の列が見つかりません');
    const get = (r, i) => (i >= 0 && r[i] != null ? nfkc(r[i]).trim() : '');
    return rows.slice(hi + 1).map((r, idx) => {
      const dm = get(r, c.date).match(/(\d{4})[\/\-年](\d{1,2})[\/\-月](\d{1,2})日?\s*(\d{1,2}:\d{2}(?::\d{2})?)?/);
      const out = parseYen(get(r, c.out)) || 0, inn = parseYen(get(r, c.inn)) || 0;
      return {
        idx,
        date: dm ? ymd(+dm[1], +dm[2], +dm[3]) : null,
        time: dm && dm[4] ? dm[4] : '',
        out: Math.abs(out), inn: Math.abs(inn),
        content: get(r, c.content), partner: get(r, c.partner),
        method: get(r, c.method), kubun: get(r, c.kubun), no: get(r, c.no),
      };
    }).filter(r => r.date && (r.out || r.inn));
  }

  // ---------- モバイルSuica 利用履歴 ----------
  // 1行: 月日 種別 利用場所 種別 利用場所 残高 差額
  function parseSuica(text, latestYear) {
    let lines;
    const t = nfkc(text);
    if (t.includes(',') && !t.includes('\t')) lines = csv(t).map(r => r.join('\t'));
    else lines = t.split(/\r?\n/);
    const rows = [];
    for (const line of lines) {
      const l = line.trim();
      const dm = l.match(/^(?:(\d{4})[\/\-年])?(\d{1,2})[\/\-月](\d{1,2})日?/);
      if (!dm) continue;
      let rest = l.slice(dm[0].length);
      // 末尾の「残高 差額」
      let mm = rest.match(/[¥\\]\s*([\d,]+)\s*([+\-−]\s*[\d,]+)?\s*$/) ||
               rest.match(/(?:^|\s)([\d,]+)\s+([+\-−]\s*[\d,]+)\s*$/);
      if (!mm) continue;
      const balance = parseYen(mm[1]);
      const amount = mm[2] ? parseYen(mm[2].replace(/\s/g, '')) : null;
      rest = rest.slice(0, mm.index).replace(/\t+/g, '\t').trim();
      const desc = rest.replace(/\s+/g, ' ').trim();
      let type = 'other', from = '', to = '';
      const tm = rest.match(/^入\s*(.*?)\s*出\s*(.*)$/s);
      if (tm) { type = 'train'; from = tm[1].replace(/\s+/g, ' ').trim(); to = tm[2].replace(/\s+/g, ' ').trim(); }
      else if (/^(バス|ﾊﾞｽ)/.test(rest)) type = 'bus';
      else if (/^(カード|現金|チャージ|オート|入金|ポイント|窓入)/.test(rest)) type = 'charge';
      else if (/^物販/.test(rest)) type = 'shop';
      else if (/^繰/.test(rest)) type = 'carry';
      else if (/^(精算|窓出|出)/.test(rest)) type = 'train';
      rows.push({ y: dm[1] ? +dm[1] : null, m: +dm[2], d: +dm[3], desc, type, from, to, balance, amount });
    }
    if (!rows.length) return { rows: [], gaps: 0 };

    // 並び順の判定（古い順 or 新しい順）
    let asc = 0, desc = 0;
    for (let i = 1; i < rows.length; i++) {
      if (rows[i].amount != null && rows[i - 1].balance + rows[i].amount === rows[i].balance) asc++;
      if (rows[i - 1].amount != null && rows[i].balance + rows[i - 1].amount === rows[i - 1].balance) desc++;
    }
    if (desc > asc) rows.reverse();

    // 年の付与（最新行=latestYear、月が戻ったら前年）
    let y = latestYear;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].y) y = rows[i].y;
      else if (i < rows.length - 1 && rows[i].m > rows[i + 1].m) y--;
      rows[i].y = y;
      rows[i].date = ymd(y, rows[i].m, rows[i].d);
    }
    // 差額の補完と残高連続性チェック
    let gaps = 0;
    rows.forEach((r, i) => {
      r.gap = false; r.inferred = false;
      if (i === 0) return;
      const expect = rows[i - 1].balance + (r.amount ?? 0);
      if (r.amount == null) { r.amount = r.balance - rows[i - 1].balance; r.inferred = true; }
      else if (expect !== r.balance) { r.gap = true; gaps++; }
    });
    return { rows: rows.filter(r => r.amount != null && r.amount !== 0), gaps };
  }

  // ===== モバイルSuicaの鉄道・バスの一覧（Googleスプレッドシートなど）=====
  // 見出し：乗車日・乗車駅・降車駅・運賃・残額（・請求対象外）。古い順。チャージ・物販は載っていない
  function parseSuicaSheet(text, latestYear) {
    const t = nfkc(text).replace(/^\uFEFF/, '');
    const table = t.includes('\t') ? t.split(/\r?\n/).map(l => l.split('\t')) : csv(t);
    const hi = table.findIndex(r => r.some(c => /乗車日|利用日/.test(c)) && r.some(c => /残額|残高/.test(c)));
    if (hi < 0) return null;
    const H = table[hi].map(c => c.replace(/\s/g, ''));
    const col = re => H.findIndex(c => re.test(c));
    const C = { date: col(/乗車日|利用日/), from: col(/^(乗車駅|入場駅|入場|乗車)$/), to: col(/^(降車駅|出場駅|出場|降車)$/), fare: col(/運賃|金額|利用額/), bal: col(/残額|残高/), ex: col(/対象外/) };
    if (C.fare < 0 || C.bal < 0) return null;
    const rows = [];
    for (const r of table.slice(hi + 1)) {
      const dm = String(r[C.date] || '').match(/(?:(\d{4})[\/\-年])?(\d{1,2})[\/\-月](\d{1,2})/);
      const fare = parseYen(String(r[C.fare] || '').replace(/[^\d,\-]/g, '')), balance = parseYen(String(r[C.bal] || '').replace(/[^\d,]/g, ''));
      if (!dm || !Number.isFinite(fare) || !Number.isFinite(balance) || String(r[C.bal] || '').trim() === '') continue;
      const from = String(r[C.from] ?? '').trim(), to = String(r[C.to] ?? '').trim();
      const bus = from.match(/^バス等?\s*(?:\((.*)\))?/);
      rows.push({
        y: dm[1] ? +dm[1] : null, m: +dm[2], d: +dm[3], balance, amount: -Math.abs(fare),
        type: bus ? 'bus' : 'train', from: bus ? '' : from, to: bus || /^-?$/.test(to) ? '' : to,
        desc: bus ? (bus[1] || 'バス') : `${from} → ${to}`,
        excluded: C.ex >= 0 && /^(true|1|はい|済|✓|☑)$/i.test(String(r[C.ex] || '').trim()),
      });
    }
    if (!rows.length) return { rows: [], gaps: 0 };
    // 新しい順なら古い順に並べ替える（乗車日の並びで判断）
    const key = r => r.m * 100 + r.d;
    if (rows.length > 1 && key(rows[0]) > key(rows.at(-1)) && !(rows[0].m === 12 && rows.at(-1).m === 1)) rows.reverse();
    let y = latestYear;
    for (let i = rows.length - 1; i >= 0; i--) {
      if (rows[i].y) y = rows[i].y;
      else if (i < rows.length - 1 && rows[i].m > rows[i + 1].m) y--;
      rows[i].y = y; rows[i].date = ymd(y, rows[i].m, rows[i].d);
    }
    // 一覧に載らないチャージ・物販の分：前の行の残高 − 運賃 と、この行の残高の差
    rows.forEach((r, i) => { r.gap = false; r.inferred = false; r.between = i ? r.balance - (rows[i - 1].balance + r.amount) : 0; });
    // 「請求対象外」にチェックのある行は読み込まない
    return { rows: rows.filter(r => r.amount !== 0 && !r.excluded), gaps: 0, sheet: true, excluded: rows.filter(r => r.excluded).length };
  }

  // ===== えきねっとのメールをまとめた表（tools/ekinet-to-sheet.gs が作るスプレッドシート）=====
  // text：CSVの文字、またはスプレッドシートの値（行の配列）
  // 手で書き足した行も読む：日付は 2026/12/28 9:16 などでもよく、メールIDは空でよい（予約番号・種別・日時から作る）
  // 読めなかった行は、戻り値の配列の bad に { line: 表の行番号, why: 理由 } で入れる
  const EKI_KIND = { 申込: '申込', 申し込み: '申込', 申込み: '申込', 購入: '申込', 変更: '変更', 払戻: '払戻', 払戻し: '払戻', 払い戻し: '払戻', 返金: '払戻' };
  const ekiDate = s => {
    const m = nfkc(s).trim().match(/^(\d{4})[-\/.年](\d{1,2})[-\/.月](\d{1,2})日?(?:\s*(\d{1,2})[:時](\d{1,2}))?/);
    return m && +m[2] >= 1 && +m[2] <= 12 && +m[3] >= 1 && +m[3] <= 31 ? { d: `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`, t: m[4] ? `${m[4].padStart(2, '0')}:${m[5].padStart(2, '0')}` : '' } : null;
  };
  function parseEkinetSheet(text) {
    const table = Array.isArray(text) ? text.map(r => r.map(c => String(c ?? ''))) : csv(String(text || '').replace(/^\uFEFF/, ''));
    const hi = table.findIndex(r => r.includes('予約番号') && r.includes('メールID'));
    if (hi < 0) return null;
    const H = table[hi].map(c => c.trim());
    const bad = [], seen = new Map();
    const out = table.slice(hi + 1).map((r, i) => ({ line: hi + 2 + i, ...Object.fromEntries(H.map((h, j) => [h, String(r[j] ?? '').trim()])) }))
      .filter(r => H.some(h => h && r[h]))
      .map(r => {
        const at = ekiDate(r['受信日時'] || ''), kind = EKI_KIND[nfkc(r['種別'] || '').trim()], rsv = nfkc(r['予約番号'] || '').trim(), amt = parseYen(r['金額']);
        const why = [!at && '「受信日時」が空か、年月日として読めません（例：2026-12-28 09:16）', !kind && '「種別」は 申込・変更・払戻 のどれかにしてください',
          !r['メールID'] && amt == null && '「金額」が空か、数字として読めません', !r['メールID'] && kind === '変更' && !rsv && '「変更」には「予約番号」が必要です'].filter(Boolean);
        if (why.length) { bad.push({ line: r.line, why: why.join('。') }); return null; }
        let mail = r['メールID'];
        if (!mail) {
          mail = `manual-${[rsv || `${nfkc(r['出発駅'] || '')}_${nfkc(r['到着駅'] || '')}_${amt}`, kind, at.d, at.t].join('-')}`;
          const n = (seen.get(mail) || 0) + 1; seen.set(mail, n); if (n > 1) mail += `-${n}`;
        }
        return { ...r, メールID: mail, 種別: kind, 予約番号: rsv, 受信日時: `${at.d} ${at.t}`.trim(), 乗車日: ekiDate(r['乗車日'] || '')?.d || '' };
      }).filter(Boolean)
      .map(r => ({
        mail: r['メールID'], at: r['受信日時'], kind: r['種別'], rsv: r['予約番号'], ride: r['乗車日'],
        from: nfkc(r['出発駅']), dep: r['出発時刻'], to: nfkc(r['到着駅']), arr: r['到着時刻'],
        train: nfkc(r['列車']).replace(/\s+/g, ' '), seat: nfkc(r['設備']), disc: nfkc(r['割引']),
        amount: parseYen(r['金額']) ?? 0, fee: parseYen(r['払戻手数料']) ?? 0,
        brand: nfkc(r['ブランド']), last4: r['カード下4桁'], pay: r['支払方法'],
      }))
      .sort((a, b) => a.at.localeCompare(b.at));
    out.bad = bad;
    return out;
  }

  // ===== 銀行の入出金明細CSV =====
  // 三井住友銀行：年月日,お引出し,お預入れ,お取り扱い内容,残高,メモ,ラベル（新しい順）
  // PayPay銀行：操作日(年),操作日(月),操作日(日),操作時刻(時),操作時刻(分),操作時刻(秒),取引順番号,摘要,お支払金額,お預り金額,残高,メモ
  // そのほかの銀行も、見出しの言葉（日付・出金・入金・内容・残高）から列を見分ける
  function bankDate(s) {
    const t = nfkc(String(s || '')).trim();
    let m = t.match(/^(\d{4})[\/\-.年](\d{1,2})[\/\-.月](\d{1,2})/) || t.match(/^(\d{4})(\d{2})(\d{2})$/);
    if (m) return `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
    return '';
  }
  function parseBank(text) {
    const rows = csv(text);
    const hi = rows.findIndex(r => r.some(c => /残高|現在高/.test(nfkc(c))) && r.some(c => /日/.test(nfkc(c))));
    if (hi < 0) return { bank: '', rows: [], error: '見出し（年月日・残高など）が見つかりません。銀行の入出金明細のCSVか確認してください' };
    const head = rows[hi].map(c => nfkc(c).replace(/\s/g, ''));
    const col = re => head.findIndex(h => re.test(h));
    const cols = re => head.map((h, i) => re.test(h) ? i : -1).filter(i => i >= 0);
    const bank = head.includes('お取り扱い内容') ? 'smbc' : head.some(h => /^操作日/.test(h)) ? 'ppbank' : head.some(h => /現在\(貸付\)高|受入金額|払出金額/.test(h)) ? 'yucho' : '';
    const iY = col(/操作日\(年\)|^年$/), iM = col(/操作日\(月\)|^月$/), iD = col(/操作日\(日\)|^日$/);
    const iDate = col(/年月日|取引日|日付|お取引日|操作日$/);
    const iHH = col(/時刻\(時\)/), iMM = col(/時刻\(分\)/), iTime = col(/^(時刻|取引時刻|操作時刻)$/);
    const iOut = col(/引出|出金|支払|払出|払戻/), iIn = col(/預入|入金|預り|受入/);
    const iAmt = col(/^(金額|取引金額)$/), iBal = col(/残高|現在高|現在\(貸付\)高/);
    const iDesc = cols(/取り扱い内容|摘要|内容|詳細|取引名|お取引内容|取引区分/);
    if (iBal < 0 || (iOut < 0 && iIn < 0 && iAmt < 0) || (iDate < 0 && iY < 0)) return { bank, rows: [], error: '入出金・残高の列が見つかりません。対応していない形式のCSVです' };
    const out = []; let skipped = 0;
    for (const r of rows.slice(hi + 1)) {
      const date = iY >= 0 ? bankDate(`${r[iY]}/${r[iM]}/${r[iD]}`) : bankDate(r[iDate]);
      const o = iOut >= 0 ? parseYen(r[iOut]) : null, n = iIn >= 0 ? parseYen(r[iIn]) : null, a = iAmt >= 0 ? parseYen(r[iAmt]) : null;
      const amount = o || n || (a != null ? Math.abs(a) : null);
      if (!date || !amount) { skipped++; continue; }
      const direction = o ? 'out' : n ? 'in' : a < 0 ? 'out' : 'in';
      const hh = iHH >= 0 ? r[iHH] : '', mm = iMM >= 0 ? r[iMM] : '';
      const time = hh !== '' && mm !== '' && hh != null ? `${String(hh).padStart(2, '0')}:${String(mm).padStart(2, '0')}` : iTime >= 0 ? (nfkc(r[iTime]).match(/^\d{1,2}:\d{2}/)?.[0]?.padStart(5, '0') || '') : '';
      const description = iDesc.map(i => nfkc(r[i] || '').trim()).filter(Boolean).join(' ');
      const bal = parseYen(r[iBal]);
      out.push({ date, time, description, direction, amount, balance: bal == null ? null : bal });
    }
    return { bank, rows: out, skipped };
  }

  // ===== 銀行の取引明細PDF（PayPay銀行「取引明細照会」など） =====
  // pages: ページごとの文字の並び [{x, y, w, s}]（pdf.jsの座標。yは下から上）
  // 金額は列の位置（右端のx）で「お引き出し」か「お預け入れ」かを見分ける（文字だけでは区別できない）
  function parseBankPdf(pages) {
    const rows = [];
    let bank = '', cols = null;
    const clean = s => nfkc(s).replace(/\s+/g, '');
    for (const items of pages) {
      // 同じ高さの文字を1行にまとめる
      const lines = [];
      for (const it of [...items].filter(i => i.s.trim()).sort((a, b) => b.y - a.y || a.x - b.x)) {
        const l = lines.find(l => Math.abs(l.y - it.y) <= 3);
        if (l) l.items.push(it); else lines.push({ y: it.y, items: [it] });
      }
      for (const l of lines) l.items.sort((a, b) => a.x - b.x);
      // 見出しの行から列の位置を決める
      for (const l of lines) {
        const txt = clean(l.items.map(i => i.s).join(''));
        if (!/お引き?出し|出金/.test(txt) || !/お預け?入れ|入金/.test(txt) || !/残高/.test(txt)) continue;
        const R = i => i.x + i.w;
        const both = l.items.find(i => /お引き?出し/.test(clean(i.s)) && /お預け?入れ/.test(clean(i.s)));
        const wd = l.items.find(i => /お引き?出し|出金/.test(clean(i.s))), dp = l.items.find(i => /お預け?入れ|入金/.test(clean(i.s)));
        const outR = both ? both.x + both.w / 2 : R(wd), inR = both ? R(both) : R(dp);
        // 「残高」「摘要」は1文字ずつのこともある
        const zan = l.items.find(i => /^残/.test(clean(i.s))), teki = l.items.find(i => /^摘/.test(clean(i.s)));
        const balL = zan ? zan.x - 10 : inR + 10;
        cols = { amtL: (both || wd).x - 20, mid: (outR + inR) / 2, balL, descL: null, tekiX: teki?.x };
        if (/取引明細照会/.test(clean(lines.map(x => x.items.map(i => i.s).join('')).join('')))) bank = 'ppbank';
        break;
      }
      if (!cols) continue;
      for (const l of lines) {
        const its = l.items;
        const time = its.find(i => /^\d{1,2}:\d{2}(:\d{2})?$/.test(clean(i.s)));
        if (!time) continue;
        const dateTxt = clean(its.filter(i => i.x + i.w <= time.x + 1).map(i => i.s).join(''));
        const dm = dateTxt.match(/(\d{4})\/?(\d{1,2})\/(\d{1,2})/);
        if (!dm) continue;
        const date = `${dm[1]}-${dm[2].padStart(2, '0')}-${dm[3].padStart(2, '0')}`;
        const nums = its.filter(i => i.x >= cols.amtL && /^[\d,]+$/.test(clean(i.s)) && /,|\d/.test(i.s));
        // 残高＝残高の列にある数字、金額＝その左の数字
        const balItem = nums.filter(i => i.x + i.w >= cols.balL).sort((a, b) => a.x - b.x)[0];
        const amtItem = nums.filter(i => i !== balItem && i.x + i.w < cols.balL).at(-1);
        if (!amtItem) continue;
        const descL = balItem ? balItem.x + balItem.w + 2 : cols.balL + 60;
        // 文字の間隔が狭いものはつなげる（1文字ずつ置かれていることがある）
        let description = '', prevR = null;
        for (const i of its.filter(i => i.x >= descL)) {
          if (prevR != null && i.x - prevR > 1.5) description += ' ';
          description += i.s; prevR = i.x + i.w;
        }
        // 「5 A 2 9 3 0 0 2」「P a y P a y」のように1文字ずつ空いた英数字をつなげる
        description = nfkc(description).replace(/\s+/g, ' ').trim()
          .replace(/(?<=^| )(?:[!-~] )+[!-~](?= |$)/g, m => m.replace(/ /g, ''));
        rows.push({
          date, time: clean(time.s).slice(0, 5).padStart(5, '0'), description,
          direction: amtItem.x + amtItem.w > cols.mid ? 'in' : 'out',
          amount: parseYen(clean(amtItem.s)), balance: balItem ? parseYen(clean(balItem.s)) : null,
        });
      }
    }
    if (!cols) return { bank, rows: [], error: '明細の見出し（お引き出し・お預け入れ・残高）が見つかりません。銀行の取引明細のPDFか確認してください' };
    return { bank, rows };
  }

  return { nfkc, parseYen, decode, csv, parsePayPay, parseSuica, parseSuicaSheet, parseEkinetSheet, parseBank, parseBankPdf };
})();
