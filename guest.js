// ===== ゲストページ（請求ページ） =====
// 会計簿で作成したリンクの「#」以降に入っている内容を表示するだけのページ。
// レシート画像は、作成者のGoogleドライブで共有された画像を表示する。データの書き込み・送信は行わない。
(async () => {
  const main = document.getElementById('g');
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const yen = n => (n < 0 ? '−' : '') + '¥' + Math.abs(Math.round(Number(n) || 0)).toLocaleString('ja-JP');
  const jpDate = d => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || ''); return m ? `${+m[1]}年${+m[2]}月${+m[3]}日` : esc(d); };
  const driveId = id => (/^[\w-]{10,200}$/.test(id || '') ? id : '');
  const imgUrl = id => `https://drive.google.com/thumbnail?id=${encodeURIComponent(id)}&sz=w1600`;
  const viewUrl = id => `https://drive.google.com/file/d/${encodeURIComponent(id)}/view`;

  async function unpack(s) {
    const m = /^([jz])\.([A-Za-z0-9_-]+)$/.exec(s || '');
    if (!m) throw new Error('bad');
    const b64 = m[2].replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '==='.slice((b64.length + 3) % 4));
    let bytes = Uint8Array.from(bin, c => c.charCodeAt(0));
    if (m[1] === 'z') {
      if (typeof DecompressionStream === 'undefined') throw new Error('old');
      bytes = new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    }
    return JSON.parse(new TextDecoder().decode(bytes));
  }

  let d;
  try { d = await unpack(location.hash.slice(1)); }
  catch (err) {
    main.innerHTML = err.message === 'old'
      ? '<p>お使いのブラウザが古いため表示できません。最新のブラウザで開いてください。</p>'
      : '<p>リンクが正しくないか、途中で切れています。送られてきたリンクを最後まで開いてください。</p>';
    return;
  }

  const items = Array.isArray(d.items) ? d.items : [];
  const PCTS = [10, 20, 30, 40, 50, 60, 70, 80, 90];
  const pct = PCTS.includes(Number(d.pct)) ? Number(d.pct) : 100; // 以前のリンク：請求全体の割合
  const q = i => (PCTS.includes(Number(i.q)) ? Number(i.q) : 100); // 買い物ごとの請求割合
  const lineBill = i => (q(i) >= 100 ? Number(i.a) || 0 : Math.ceil((Number(i.a) || 0) * q(i) / 100));
  const anyPart = items.some(i => q(i) < 100);
  const billed = anyPart ? items.reduce((s, i) => s + lineBill(i), 0) : d.total;
  const showCat = items.some(i => i.c), showMemo = items.some(i => i.m), showRoute = items.some(i => i.s);
  const cols = showCat ? 5 : 4;
  // 品名：新しいリンクは["お茶","本"]、以前のリンクは[["品名",金額]]
  const goods = i => [...new Set((Array.isArray(i.n) ? i.n : []).map(x => String(Array.isArray(x) ? x[0] ?? '' : x ?? '').trim()).filter(Boolean))];
  const anyDetail = items.some(i => driveId(i.r));
  document.title = d.title || 'ご請求';

  const detail = i => {
    const rid = driveId(i.r);
    if (!rid) return '';
    return `<div class="slide"><div class="inner"><div class="detail-box">
      ${rid ? `<figure class="receipt"><img data-src="${imgUrl(rid)}" data-view="${viewUrl(rid)}" alt="レシート画像" decoding="async">
        <figcaption>タップで拡大　<a href="${viewUrl(rid)}" target="_blank" rel="noopener noreferrer">Googleドライブで開く</a></figcaption></figure>` : ''}
    </div></div></div>`;
  };

  main.innerHTML = `
    <header>
      <h1>${esc(d.title || 'ご請求')}</h1>
      <p class="issued">発行日：${jpDate(d.issued)}</p>
    </header>
    ${d.to ? `<p class="to">${esc(d.to)} 様</p>` : ''}
    <section class="amount">
      <div class="label">ご請求金額</div>
      <div class="value">${yen(d.amount)}</div>
      ${anyPart
        ? `<div class="note">一部の買い物は割合で計算しています（内訳の「→」）。請求対象 ${yen(billed)}${d.split > 1 ? ` を ${esc(d.split)}人で割った金額です（端数切り上げ）` : ''}</div>`
        : pct < 100 || d.split > 1
        ? `<div class="note">合計 ${yen(d.total)} の${pct < 100 ? ` <b>${pct}%</b>` : ''}${d.split > 1 ? `を ${esc(d.split)}人で割った` : ''}金額です${Math.round(d.total * pct / 100 / (d.split || 1)) !== d.total * pct / 100 / (d.split || 1) ? '（端数切り上げ）' : ''}</div>`
        : d.amount !== d.total ? `<div class="note">内訳の合計：${yen(d.total)}</div>` : ''}
    </section>
    ${d.msg ? `<section class="msg">${esc(d.msg).replace(/\n/g, '<br>')}</section>` : ''}
    <section>
      <div class="list-head"><h2>内訳（${items.length}件）</h2>
        ${anyDetail ? '<button type="button" class="ghost" id="toggle-all">すべて開く</button>' : ''}</div>
      ${anyDetail ? '<p class="tip">🧾 の付いた行をタップすると、レシートが表示されます</p>' : ''}
      <table>
        <thead><tr><th>日付</th><th>内容</th>${showCat ? '<th>区分</th>' : ''}<th class="num">金額</th><th class="chev-col"></th></tr></thead>
        <tbody>${items.map((i, k) => {
          const det = detail(i);
          return `<tr class="row${det ? ' has' : ''}" ${det ? `data-k="${k}" tabindex="0" role="button" aria-expanded="false"` : ''}>
            <td class="date">${esc(i.d)}${i.t ? `<br><span class="muted">${esc(i.t)}</span>` : ''}</td>
            <td>${esc(i.p) || (i.s ? '' : '<span class="muted">—</span>')}${i.s ? `<div class="route-line">${esc(i.s)}</div>` : ''}${showMemo && i.m ? `<div class="muted small">${esc(i.m)}</div>` : ''}
              ${goods(i).length ? `<div class="goods-line">${goods(i).map(esc).join('・')}</div>` : ''}
              ${det ? '<div class="badges"><span class="b">🧾 レシートを見る</span></div>' : ''}</td>
            ${showCat ? `<td>${esc(i.c)}</td>` : ''}
            <td class="num">${yen(i.a)}${q(i) < 100 ? `<div class="part-line">${q(i)}% → ${yen(lineBill(i))}</div>` : ''}</td>
            <td class="chev-col">${det ? '<span class="chev" aria-hidden="true"></span>' : ''}</td></tr>
          ${det ? `<tr class="detail" id="det-${k}"><td colspan="${cols}">${det}</td></tr>` : ''}`;
        }).join('')}</tbody>
        <tfoot><tr><th colspan="${cols - 2}">合計</th><th class="num">${yen(d.total)}</th><th></th></tr>
          ${anyPart ? `<tr class="billed"><th colspan="${cols - 2}">請求対象（割合を反映）</th><th class="num">${yen(billed)}</th><th></th></tr>` : ''}</tfoot>
      </table>
    </section>
    ${d.from ? `<p class="from">${esc(d.from)}</p>` : ''}
    <p class="noprint actions"><button type="button" id="print">印刷・PDFで保存</button> <button type="button" id="csv">CSVで保存</button></p>
    <div id="lightbox" class="lightbox" hidden><img alt="レシート画像（拡大）"><button type="button" class="close" aria-label="閉じる">×</button></div>`;

  // 画像は開いたときに初めて読み込む。共有直後は画像の準備に数秒かかることがあるので少し待って読み直す
  const loadImg = img => {
    if (!img || img.src) return;
    let tries = 0;
    img.onerror = () => {
      if (++tries <= 3) return setTimeout(() => { img.src = img.dataset.src + '&r=' + tries; }, 1500 * tries);
      img.closest('figure').replaceWith(Object.assign(document.createElement('p'), { className: 'muted small', innerHTML: `画像を表示できませんでした。<a href="${img.dataset.view}" target="_blank" rel="noopener noreferrer">Googleドライブで開く</a>` }));
    };
    img.src = img.dataset.src;
  };
  const setOpen = (row, open) => {
    const det = document.getElementById('det-' + row.dataset.k);
    row.classList.toggle('open', open); det.classList.toggle('open', open);
    row.setAttribute('aria-expanded', open);
    if (open) loadImg(det.querySelector('img[data-src]'));
  };
  main.querySelectorAll('tr.row.has').forEach(row => {
    const toggle = () => setOpen(row, !row.classList.contains('open'));
    row.addEventListener('click', e => { if (!e.target.closest('a')) toggle(); });
    row.addEventListener('keydown', e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); } });
  });
  const all = document.getElementById('toggle-all');
  all?.addEventListener('click', () => {
    const rows = [...main.querySelectorAll('tr.row.has')], open = !rows.every(r => r.classList.contains('open'));
    rows.forEach(r => setOpen(r, open));
    all.textContent = open ? 'すべて閉じる' : 'すべて開く';
  });

  // レシートをタップすると全画面で拡大
  const lb = document.getElementById('lightbox'), lbImg = lb.querySelector('img');
  main.addEventListener('click', e => {
    const img = e.target.closest('figure.receipt img');
    if (!img || !img.src) return;
    lbImg.src = img.src; lb.hidden = false;
    requestAnimationFrame(() => lb.classList.add('show'));
  });
  const closeLb = () => { lb.classList.remove('show'); setTimeout(() => { lb.hidden = true; }, 200); };
  lb.addEventListener('click', closeLb);
  document.addEventListener('keydown', e => { if (e.key === 'Escape' && !lb.hidden) closeLb(); });
  document.getElementById('print').addEventListener('click', () => print());

  // 内訳をCSVで保存（Excelで文字化けしないようBOM付きUTF-8・CRLF）。端末内で作るだけで、どこにも送らない
  document.getElementById('csv').addEventListener('click', () => {
    const cell = v => { let x = String(v ?? ''); if (/^[=+\-@\t\r]/.test(x)) x = "'" + x; return /[",\r\n]/.test(x) ? `"${x.replace(/"/g, '""')}"` : x; }; // 数式として実行されないよう先頭に'
    const num = n => String(Math.round(Number(n) || 0)); // 金額は数値のまま（マイナスも計算できるように）
    const head = ['日付', '時刻', '内容', ...(showRoute ? ['区間'] : []), ...(showCat ? ['区分'] : []), ...(showMemo ? ['メモ'] : []), '品名', '金額', ...(anyPart ? ['請求割合', '請求額'] : [])];
    const rows = items.map(i => [i.d, i.t || '', i.p || '', ...(showRoute ? [i.s || ''] : []), ...(showCat ? [i.c || ''] : []), ...(showMemo ? [i.m || ''] : []), goods(i).join('・'),
      { n: i.a }, ...(anyPart ? [`${q(i)}%`, { n: lineBill(i) }] : [])]);
    const blank = head.length - (anyPart ? 3 : 1);
    const foot = [['合計', ...Array(blank - 1).fill(''), { n: d.total }, ...(anyPart ? ['', ''] : [])]];
    if (anyPart) foot.push(['請求対象（割合を反映）', ...Array(blank - 1).fill(''), '', '', { n: billed }]);
    foot.push(['ご請求金額', ...Array(head.length - 2).fill(''), { n: d.amount }]);
    const meta = [[d.title || 'ご請求'], ['発行日', d.issued || ''], ...(d.to ? [['宛先', `${d.to} 様`]] : []), ...(d.split > 1 ? [['人数で割る', d.split]] : []), []];
    const text = '\uFEFF' + [...meta, head, ...rows, ...foot].map(r => r.map(v => (v && typeof v === 'object' ? num(v.n) : cell(v))).join(',')).join('\r\n') + '\r\n';
    const name = `${(d.title || 'ご請求').replace(/[\\/:*?"<>|\r\n]+/g, '_').slice(0, 60)}_${d.issued || ''}.csv`;
    const url = URL.createObjectURL(new Blob([text], { type: 'text/csv;charset=utf-8' }));
    const a = Object.assign(document.createElement('a'), { href: url, download: name });
    document.body.append(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  });
})();
