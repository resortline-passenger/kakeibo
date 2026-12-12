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
    try { return new TextDecoder('utf-8', { fatal: true }).decode(buf).replace(/^﻿/, ''); }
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

  return { nfkc, parseYen, decode, csv, parsePayPay, parseSuica };
})();
