// ===== ゲストページ（請求ページ） =====
// 会計簿で作成したリンクの「#」以降に入っている内容を表示するだけのページ。
// データの読み書き・外部への通信は行わない。
(async () => {
  const main = document.getElementById('g');
  const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const yen = n => (n < 0 ? '−' : '') + '¥' + Math.abs(Math.round(Number(n) || 0)).toLocaleString('ja-JP');
  const jpDate = d => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(d || ''); return m ? `${+m[1]}年${+m[2]}月${+m[3]}日` : esc(d); };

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
  const showCat = items.some(i => i.c), showMemo = items.some(i => i.m);
  document.title = d.title || 'ご請求';
  main.innerHTML = `
    <header>
      <h1>${esc(d.title || 'ご請求')}</h1>
      <p class="issued">発行日：${jpDate(d.issued)}</p>
    </header>
    ${d.to ? `<p class="to">${esc(d.to)} 様</p>` : ''}
    <section class="amount">
      <div class="label">ご請求金額</div>
      <div class="value">${yen(d.amount)}</div>
      ${d.split > 1 ? `<div class="note">合計 ${yen(d.total)} を ${esc(d.split)}人で割った金額です（端数切り上げ）</div>`
        : d.amount !== d.total ? `<div class="note">内訳の合計：${yen(d.total)}</div>` : ''}
    </section>
    ${d.msg ? `<section class="msg">${esc(d.msg).replace(/\n/g, '<br>')}</section>` : ''}
    <section>
      <h2>内訳（${items.length}件）</h2>
      <table>
        <thead><tr><th>日付</th><th>内容</th>${showCat ? '<th>区分</th>' : ''}<th class="num">金額</th></tr></thead>
        <tbody>${items.map(i => `<tr>
          <td class="date">${esc(i.d)}${i.t ? `<br><span class="muted">${esc(i.t)}</span>` : ''}</td>
          <td>${esc(i.p) || '<span class="muted">—</span>'}${showMemo && i.m ? `<div class="muted small">${esc(i.m)}</div>` : ''}</td>
          ${showCat ? `<td>${esc(i.c)}</td>` : ''}
          <td class="num">${yen(i.a)}</td></tr>`).join('')}</tbody>
        <tfoot><tr><th colspan="${showCat ? 3 : 2}">合計</th><th class="num">${yen(d.total)}</th></tr></tfoot>
      </table>
    </section>
    ${d.from ? `<p class="from">${esc(d.from)}</p>` : ''}
    <p class="noprint"><button type="button" id="print">印刷・PDFで保存</button></p>`;
  document.getElementById('print').addEventListener('click', () => print());
})();
