// ===== 自宅PCのLLM（Ollama）によるレシート解析 =====
// レシート画像は自宅PCで動くAIモデルが読み取るため、外部のAIサービスには送信しません。
// 接続先の設定はこの端末のブラウザ内だけに保存します（解析するPCで設定）。
const AI = (() => {
  const CFG_KEY = 'kakeibo-ollama';
  const DEFAULTS = { url: 'http://localhost:11434', model: 'qwen2.5vl:7b' };

  const cfg = () => { try { return { ...DEFAULTS, ...(JSON.parse(localStorage.getItem(CFG_KEY)) || {}) }; } catch { return { ...DEFAULTS }; } };
  const setCfg = c => localStorage.setItem(CFG_KEY, JSON.stringify({ url: c.url.replace(/\/+$/, ''), model: c.model, enabled: !!c.enabled }));
  const configured = () => !!(JSON.parse(localStorage.getItem(CFG_KEY) || 'null')?.enabled);

  function schema(categories) {
    return {
      type: 'object',
      required: ['is_receipt', 'store_name', 'date', 'time', 'total', 'payment_method', 'payment_text', 'category', 'items', 'note'],
      properties: {
        is_receipt: { type: 'boolean' },
        store_name: { type: 'string' },
        date: { type: 'string' },
        time: { type: 'string' },
        total: { type: 'integer' },
        payment_method: { type: 'string', enum: ['cash', 'credit_card', 'paypay', 'suica', 'other_emoney', 'unknown'] },
        payment_text: { type: 'string' },
        category: { type: 'string', enum: categories },
        items: { type: 'array', items: { type: 'object', required: ['name', 'price', 'genre'], properties: { name: { type: 'string' }, price: { type: 'integer' }, genre: { type: 'string' } } } },
        note: { type: 'string' },
      },
    };
  }

  const SYSTEM = `あなたは日本のレシート・領収書を読み取るアシスタントです。画像から次の項目をJSONで答えてください。
- is_receipt: レシート・領収書ならtrue
- store_name: 店名（チェーン店は支店名まで。例「セブン-イレブン 渋谷店」）。読めなければ空文字
- date: 利用日 YYYY-MM-DD。和暦（令和n年）は西暦に直す。年が印字されていない場合だけ、今日以前で最も近い日付にする。読めなければ空文字
- time: 利用時刻 HH:MM（24時間表記。午後3時5分→15:05）。読めなければ空文字
- total: 実際に支払った税込の合計金額（円・整数）。「合計」「お会計」「ご請求額」「お支払金額」の金額。「小計」「お預り」「お釣り」「(内)消費税」「対象額」は合計ではない。読めなければ0
- payment_method: クレジット/VISA/カード→credit_card、PayPay→paypay、Suica/交通系IC→suica、その他の電子マネー・QR決済→other_emoney、「お預り」「お釣り」がある→cash、不明→unknown。AEON Pay・スターバックスカード・WAON・iD・QUICPayなどは other_emoney
- payment_text: 支払方法の印字をそのまま（例「VISA ************1234」「JCB 末尾5678」「AEON Pay」「スターバックスカード」）。カード番号の下4桁が印字されていれば必ず含める。なければ空文字
- category: 候補から最も適切なもの
- items: 品目名(name)と税込金額(price)（最大20件）。genreには、その品物が何かを人に伝えるときのざっくりした一般的な呼び名（2〜6文字程度）を書く。ブランド名から品物の種類を考え、用途や効果ではなく品物そのものの種類を書く。食べ物は「パン」「アイス」「お菓子」「カップ麺」「惣菜」「野菜」のような種類で書く。商品名・ブランド名・容量・味は書かない。例：「伊右衛門 特茶 500ml」→お茶、「紅しゃけおにぎり」→おにぎり、「ボクサーパンツ」→下着、「週刊文春」→本、「アタック詰替」→洗剤、「エリエール」→ティッシュ、「パピコ」→アイス、「超熟 6枚」→パン、「バファリン」→薬
- note: 画像がかすれて読めない・一部が写っていないなど、人が確認すべき問題があるときだけ短く書く。問題がなければ必ず空文字`;

  async function toBase64Jpeg(canvas) {
    const blob = await new Promise(r => canvas.toBlob(r, 'image/jpeg', 0.85));
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(',')[1]);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  async function call(path, body) {
    const { url } = cfg();
    let res;
    for (let attempt = 1; ; attempt++) {
      try {
        res = await fetch(url + path, body ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) } : {});
        break;
      } catch (err) {
        console.warn('Ollama fetch failed', path, attempt, err);
        // Ollamaにはつながるのに途中で切れた場合（モデル読み込み中など）は、少し待ってやり直す
        const alive = body && await fetch(url + '/api/version').then(r => r.ok, () => false);
        if (alive && attempt < 3) { await new Promise(r => setTimeout(r, 2000)); continue; }
        if (alive) throw new Error('解析の途中でOllamaとの通信が切れました（Ollamaには接続できています）。もう一度「AI解析スタート」を押してください');
        throw new Error(`自宅PCのOllama（${url}）に接続できません。Ollamaが起動しているか、接続を許可する設定（OLLAMA_ORIGINS）がされているか、ブラウザで「ローカルネットワークへのアクセス」を許可しているか（アドレスバー左のアイコン → サイトの設定）確認してください`);
      }
    }
    if (!res.ok) {
      const t = await res.text().catch(() => '');
      if (res.status === 404 && /model/i.test(t)) throw new Error(`モデル「${cfg().model}」がPCに入っていません（ollama pull ${cfg().model}）`);
      throw new Error(`Ollamaでエラーが発生しました（${res.status}）${t.slice(0, 120)}`);
    }
    return res.json();
  }

  // 接続テスト：Ollamaにつながるか、モデルが入っているか
  async function test() {
    const j = await call('/api/tags');
    const names = (j.models || []).map(m => m.name);
    const m = cfg().model;
    if (!names.some(n => n === m || n === m + ':latest')) throw new Error(`Ollamaには接続できましたが、モデル「${m}」が入っていません（入っているモデル：${names.join(', ') || 'なし'}）`);
    return `接続OK（モデル ${m}）`;
  }

  // ===== 1枚の写真に写った複数のレシートを切り分ける =====
  // まず画像処理で「背景の上の白い紙」を探し、うまくいかないときだけAIに位置を聞く。
  // 切り分けたレシートは1枚ずつ解析する（まとめて読ませるより正確なため）

  // 画像処理：明るく色の薄い領域（紙）を塊ごとに見つける。座標は元画像のピクセル
  function findPapers(img) {
    const S = 480 / Math.max(img.width, img.height);
    const w = Math.max(1, Math.round(img.width * S)), h = Math.max(1, Math.round(img.height * S)), N = w * h;
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    const g = c.getContext('2d', { willReadFrequently: true }); g.drawImage(img, 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    const lum = new Uint8Array(N), hist = new Float64Array(256);
    for (let i = 0; i < N; i++) {
      const r = d[i * 4], gg = d[i * 4 + 1], b = d[i * 4 + 2];
      const sat = Math.max(r, gg, b) - Math.min(r, gg, b);
      lum[i] = sat > 60 ? 0 : (r * 299 + gg * 587 + b * 114) / 1000 | 0; // 色の濃いもの（木目の机など）は紙ではない
      hist[lum[i]]++;
    }
    // 大津の方法で「紙」と「背景」の境目の明るさを決める
    let sum = 0; for (let t = 0; t < 256; t++) sum += t * hist[t];
    let sB = 0, wB = 0, best = -1, th = 128;
    for (let t = 0; t < 256; t++) {
      wB += hist[t]; if (!wB) continue; const wF = N - wB; if (!wF) break;
      sB += t * hist[t]; const v = wB * wF * (sB / wB - (sum - sB) / wF) ** 2;
      if (v > best) { best = v; th = t; }
    }
    let m = new Uint8Array(N); for (let i = 0; i < N; i++) m[i] = lum[i] > th ? 1 : 0;
    const morph = (src, r, dilate) => { // 縦横に分けた最大値／最小値フィルタ
      const tmp = new Uint8Array(N), out = new Uint8Array(N), edge = dilate ? 0 : 1;
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let acc = dilate ? 0 : 1; for (let k = -r; k <= r; k++) { const xx = x + k; const s = xx < 0 || xx >= w ? edge : src[y * w + xx]; acc = dilate ? (acc | s) : (acc & s); }
        tmp[y * w + x] = acc;
      }
      for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
        let acc = dilate ? 0 : 1; for (let k = -r; k <= r; k++) { const yy = y + k; const s = yy < 0 || yy >= h ? edge : tmp[yy * w + x]; acc = dilate ? (acc | s) : (acc & s); }
        out[y * w + x] = acc;
      }
      return out;
    };
    m = morph(morph(m, 3, true), 3, false); // 文字のすき間を埋める
    m = morph(morph(m, 2, false), 2, true); // 接している紙を少し離す
    const lab = new Int32Array(N), boxes = []; let n = 0;
    for (let i = 0; i < N; i++) {
      if (!m[i] || lab[i]) continue;
      n++; let x0 = w, y0 = h, x1 = 0, y1 = 0, area = 0; const st = [i]; lab[i] = n;
      while (st.length) {
        const p = st.pop(), x = p % w, y = (p / w) | 0; area++;
        if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
        if (x > 0 && m[p - 1] && !lab[p - 1]) { lab[p - 1] = n; st.push(p - 1); }
        if (x < w - 1 && m[p + 1] && !lab[p + 1]) { lab[p + 1] = n; st.push(p + 1); }
        if (y > 0 && m[p - w] && !lab[p - w]) { lab[p - w] = n; st.push(p - w); }
        if (y < h - 1 && m[p + w] && !lab[p + w]) { lab[p + w] = n; st.push(p + w); }
      }
      const bw = x1 - x0 + 1, bh = y1 - y0 + 1;
      if (area < N * 0.015 || area / (bw * bh) < 0.45) continue; // 小さすぎる・形がいびつなものは除く
      boxes.push({ x0: x0 / S, y0: y0 / S, x1: (x1 + 1) / S, y1: (y1 + 1) / S, touches: (x0 <= 1) + (y0 <= 1) + (x1 >= w - 2) + (y1 >= h - 2) });
    }
    return boxes;
  }

  // 28の倍数の大きさに揃える（AIが返す座標をそのまま使えるように）
  function fit28(img, maxLong) {
    const k = Math.min(1, maxLong / Math.max(img.width, img.height));
    const w = Math.max(28, Math.round(img.width * k / 28) * 28), h = Math.max(28, Math.round(img.height * k / 28) * 28);
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(img, 0, 0, w, h);
    return c;
  }

  // AIにレシートの位置を聞く（画像処理でうまく分けられなかったとき）
  async function aiLocate(img) {
    const c = fit28(img, 1176);
    const j = await call('/api/chat', {
      model: cfg().model, stream: false, keep_alive: '15m', options: { temperature: 0 },
      messages: [{ role: 'user', content: 'Outline the position of each receipt and output all the coordinates in JSON format.', images: [await toBase64Jpeg(c)] }],
    });
    const kx = img.width / c.width, ky = img.height / c.height;
    return [...(j.message?.content || '').matchAll(/\[\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*\]/g)]
      .map(m => m.slice(1).map(Number)).filter(([a, b, c2, d2]) => c2 > a && d2 > b)
      .map(([a, b, c2, d2]) => ({ x0: a * kx, y0: b * ky, x1: c2 * kx, y1: d2 * ky, ai: true }))
      .filter(b => (b.x1 - b.x0) * (b.y1 - b.y0) > img.width * img.height * 0.015);
  }

  // 左上から読む順に並べる
  function readingOrder(boxes) {
    const hMed = boxes.map(b => b.y1 - b.y0).sort((a, b) => a - b)[boxes.length >> 1];
    return boxes.sort((a, b) => (Math.abs(a.y0 - b.y0) > hMed / 2 ? a.y0 - b.y0 : a.x0 - b.x0));
  }

  // 戻り値：レシートが2枚以上なら切り抜いた画像（Blob）の配列、1枚なら空配列
  async function split(blob) {
    const img = await createImageBitmap(blob);
    try {
      const all = findPapers(img);
      const clean = all.filter(b => b.touches <= 1);
      const tall = b => { const r = (b.y1 - b.y0) / (b.x1 - b.x0); return r > 1.1 && r < 8; };
      let boxes;
      if (clean.length >= 2 && clean.every(tall)) boxes = clean;
      else if (clean.length === 1 && all.length === 1 && tall(clean[0])) return [];
      else boxes = await aiLocate(img);
      if (boxes.length < 2) return [];
      const out = [];
      for (const b of readingOrder(boxes)) {
        const mx = (b.x1 - b.x0) * (b.ai ? 0.08 : 0.03), my = (b.y1 - b.y0) * (b.ai ? 0.06 : 0.03); // AIの範囲は狭めに出がちなので余白を多めに
        const x0 = Math.max(0, Math.round(b.x0 - mx)), y0 = Math.max(0, Math.round(b.y0 - my));
        const x1 = Math.min(img.width, Math.round(b.x1 + mx)), y1 = Math.min(img.height, Math.round(b.y1 + my));
        const k = Math.min(1, 2000 / Math.max(x1 - x0, y1 - y0));
        const c = document.createElement('canvas'); c.width = Math.round((x1 - x0) * k); c.height = Math.round((y1 - y0) * k);
        c.getContext('2d').drawImage(img, x0, y0, x1 - x0, y1 - y0, 0, 0, c.width, c.height);
        out.push(await new Promise(r => c.toBlob(r, 'image/jpeg', 0.85)));
      }
      return out;
    } finally { img.close?.(); }
  }

  // 解析の前にモデルをGPUに読み込んでおく（初回は20秒ほどかかる）
  async function warm() { await call('/api/generate', { model: cfg().model, keep_alive: '15m' }); }

  // blob: 画像またはPDF
  async function analyze(blob, type, categories) {
    let canvas;
    if (type === 'application/pdf') canvas = await pdfPageCanvas(await pdfOpen(await blob.arrayBuffer()), 2);
    else canvas = await imageToCanvas(blob, 1600);
    const j = await call('/api/chat', {
      model: cfg().model, stream: false, keep_alive: '15m',
      format: schema(categories), options: { temperature: 0 },
      messages: [
        { role: 'system', content: SYSTEM },
        { role: 'user', content: `このレシートを読み取ってください。（参考：今日は ${today()}）`, images: [await toBase64Jpeg(canvas)] },
      ],
    });
    let out;
    try { out = JSON.parse(j.message?.content || ''); } catch { throw new Error('AIの回答を読み取れませんでした。もう一度解析してください'); }
    out.model = cfg().model;
    return out;
  }

  // 細かい品名を、人に伝えるときのざっくりした呼び名にまとめる（以前に解析したレシート用。文字だけなのですぐ終わる）
  async function genres(names) {
    if (!names.length) return [];
    const j = await call('/api/chat', {
      model: cfg().model, stream: false, keep_alive: '15m', options: { temperature: 0 },
      format: { type: 'object', required: ['genres'], properties: { genres: { type: 'array', items: { type: 'string' } } } },
      messages: [
        { role: 'system', content: 'レシートの品名の一覧を受け取り、それぞれの品物が何かを、人に伝えるときのざっくりした一般的な呼び名（2〜6文字程度の日本語）で答えてください。同じ順番・同じ個数のgenres配列にします。品名の後ろのかっこ内は買った店（品物の種類を考える参考）。ブランド名から品物の種類を考え、用途や効果ではなく品物そのものの種類を書く。食べ物は「パン」「アイス」「お菓子」「カップ麺」「惣菜」「野菜」のような種類で書く。商品名・ブランド名・容量・味は書かない。例：「伊右衛門 特茶 500ml」→お茶、「紅しゃけおにぎり」→おにぎり、「ボクサーパンツ」→下着、「週刊文春」→本、「アタック詰替」→洗剤、「エリエール」→ティッシュ、「パピコ」→アイス、「超熟 6枚」→パン、「バファリン」→薬' },
        { role: 'user', content: JSON.stringify(names) },
      ],
    });
    const out = JSON.parse(j.message?.content || '{}').genres;
    if (!Array.isArray(out) || out.length !== names.length) throw new Error('AIの回答の形が違います');
    return out.map(g => String(g || '').trim().slice(0, 20));
  }

  // ===== モバイルSuicaの利用履歴（スクリーンショット）を1行ずつ読み取る =====
  const SUICA_SCHEMA = {
    type: 'object', required: ['rows'],
    properties: {
      rows: { type: 'array', items: { type: 'object', required: ['date', 'type', 'from', 'to', 'place', 'amount', 'balance'], properties: {
        date: { type: 'string' }, type: { type: 'string', enum: ['train', 'bus', 'charge', 'shop', 'other'] },
        from: { type: 'string' }, to: { type: 'string' }, place: { type: 'string' },
        amount: { type: 'integer' }, balance: { type: 'integer' },
      } } },
    },
  };
  const SUICA_SYSTEM = `あなたはモバイルSuica（Suicaアプリ・Apple Pay・Googleウォレット）の利用履歴の画面を読み取るアシスタントです。画面に写っている履歴を上から順に、1行も漏らさずJSONで答えてください。
- date: 利用日。画面に年があれば YYYY-MM-DD、月日だけなら MM-DD
- type: 電車（「入」「出」の駅名がある、または鉄道の利用）は train、バスは bus、チャージ（「カード」「現金」「チャージ」「オートチャージ」「入金」「ポイント」）は charge、買い物（「物販」、店名）は shop、それ以外は other
- from / to: 電車の乗った駅（入）と降りた駅（出）を画面の表記のまま。電車以外は空文字
- place: 電車以外の内容（店名・バス会社・チャージの種類など）を画面の表記のまま。電車なら空文字
- amount: 利用金額（円・整数）。支払い（運賃・買い物）はマイナス、チャージ・払い戻しはプラス。「−170」「-170円」は -170、「+2,000」は 2000
- balance: その利用の後の残高（円・整数）。「残高」「¥3,820」などの数字。「差額」や利用金額と取り違えない。書かれていなければ -1
- 画面の上端・下端で切れていて金額や日付の一部しか見えない行は含めない（推測しない）`;
  async function readSuicaTile(canvas) {
    const j = await call('/api/chat', {
      model: cfg().model, stream: false, keep_alive: '15m', format: SUICA_SCHEMA, options: { temperature: 0 },
      messages: [
        { role: 'system', content: SUICA_SYSTEM },
        { role: 'user', content: `この利用履歴を読み取ってください。（参考：今日は ${today()}）`, images: [await toBase64Jpeg(canvas)] },
      ],
    });
    let out; try { out = JSON.parse(j.message?.content || ''); } catch { throw new Error('AIの回答を読み取れませんでした。もう一度読み取ってください'); }
    return (out.rows || []).map(r => {
      const dm = String(r.date || '').match(/(?:(\d{4})\D)?(\d{1,2})\D(\d{1,2})/);
      return dm && {
        y: dm[1] ? +dm[1] : null, m: +dm[2], d: +dm[3], type: r.type,
        from: String(r.from || '').trim(), to: String(r.to || '').trim(), place: String(r.place || '').trim(),
        amount: Math.round(Number(r.amount) || 0), balance: Number.isFinite(r.balance) && r.balance >= 0 ? r.balance : null,
      };
    }).filter(r => r && r.m >= 1 && r.m <= 12 && r.d >= 1 && r.d <= 31 && r.balance != null);
  }
  // ===== 罫線のある履歴表（モバイルSuicaの「SF（電子マネー）利用履歴」）：罫線で1行ずつ切り出して読む =====
  // 灰色の横線・縦線を探す。見つからなければ null（下の分割読み取りを使う）
  function findGrid(c) {
    const W = c.width, H = c.height, d = c.getContext('2d').getImageData(0, 0, W, H).data;
    const gray = i => { const r = d[i], g = d[i + 1], b = d[i + 2], l = (r + g + b) / 3; return l < 238 && l > 110 && Math.max(r, g, b) - Math.min(r, g, b) < 25; };
    const group = xs => { const out = []; for (const v of xs) { if (out.length && v - out.at(-1).b <= 3) out.at(-1).b = v; else out.push({ a: v, b: v }); } return out; };
    const hy = [];
    for (let y = 0; y < H; y++) { let n = 0; for (let x = 0; x < W; x++) if (gray((y * W + x) * 4)) n++; if (n > W * 0.85) hy.push(y); }
    const seps = group(hy);
    if (seps.length < 3) return null;
    const top = seps[0].b, bot = seps.at(-1).a, vx = [];
    for (let x = 0; x < W; x++) { let n = 0; for (let y = top; y < bot; y++) if (gray((y * W + x) * 4)) n++; if (n > (bot - top) * 0.85) vx.push(x); }
    const cols = group(vx).filter(v => v.a > W * 0.05 && v.b < W * 0.95).map(v => Math.round((v.a + v.b) / 2));
    const rows = [];
    for (let i = 0; i < seps.length - 1; i++) rows.push({ y: seps[i].b + 1, h: seps[i + 1].a - seps[i].b - 1 });
    const hs = rows.map(r => r.h).filter(h => h > 30).sort((x, y) => x - y), med = hs[hs.length >> 1] || 0;
    const ok = rows.filter(r => r.h > med * 0.6);
    // 一番下の行（罫線の下）：ほぼ全部見えていれば読む
    if (H - seps.at(-1).b > med * 0.8) ok.push({ y: seps.at(-1).b + 1, h: Math.min(H - seps.at(-1).b - 1, Math.round(med * 1.2)) });
    return ok.length >= 2 ? { rows: ok, cols } : null;
  }
  const cellSchema = keys => ({ type: 'object', required: keys, properties: Object.fromEntries(keys.map(k => [k, { type: 'string' }])) });
  async function readCells(src, x, y, w, h, keys, system) {
    const c = document.createElement('canvas'); c.width = w; c.height = h;
    c.getContext('2d').drawImage(src, x, y, w, h, 0, 0, w, h);
    const j = await call('/api/chat', {
      model: cfg().model, stream: false, keep_alive: '15m', format: cellSchema(keys), options: { temperature: 0 },
      messages: [{ role: 'system', content: system }, { role: 'user', content: '書き写してください', images: [await toBase64Jpeg(c)] }],
    });
    try { return JSON.parse(j.message?.content || '{}'); } catch { return {}; }
  }
  const ROW_SYS = '交通系ICカードの利用履歴の表の1行の画像です。左から「日付」「種別（上段・下段）」「場所（上段・下段）」の欄があります。各欄の文字を見えるとおりに書き写してください。空欄は空文字。記号（＊など）もそのまま書く。';
  const NUM_SYS = '利用履歴の表の金額の欄の画像です。上段（残高。「¥」が付いている）と下段（利用額。「-」が付くことがある）の数字を、見えるとおりに記号も含めて書き写してください。空欄は空文字。';
  const num = s => { const t = String(s || '').normalize('NFKC').replace(/[−ー–]/g, '-').replace(/[^\d,+\-]/g, ''); const m = t.match(/([+\-]?)([\d,]*\d)/); return m ? { sign: m[1], v: +m[2].replace(/,/g, '') } : null; };
  async function readSuicaGrid(img, grid, onRow) {
    const W = img.width, split = grid.cols.length ? grid.cols.at(-1) : Math.round(W * 0.72);
    const out = [];
    for (const [i, r] of grid.rows.entries()) {
      onRow?.(i + 1, grid.rows.length);
      const a = await readCells(img, 0, r.y, split, r.h, ['date', 'kind_top', 'kind_bottom', 'place_top', 'place_bottom'], ROW_SYS);
      const n = await readCells(img, split, r.y, W - split, r.h, ['number_top', 'number_bottom'], NUM_SYS);
      const dm = String(a.date || '').normalize('NFKC').match(/(?:(\d{4})\D)?(\d{1,2})\/(\d{1,2})/);
      const k1 = String(a.kind_top || '').normalize('NFKC').replace(/\s/g, ''), k2 = String(a.kind_bottom || '').normalize('NFKC').replace(/\s/g, '');
      const bal = num(n.number_top), amt = num(n.number_bottom);
      if (!bal && !amt) continue; // 見出しなど
      const place = String(a.place_top || '').normalize('NFKC').replace(/\s+/g, ''), place2 = String(a.place_bottom || '').normalize('NFKC').replace(/\s+/g, '');
      // 種別が読めず場所も空欄の支払いは、物販（店での買い物）のことがほとんど
      const type = /入|出|精算/.test(k1 + k2) ? 'train' : /バス/.test(k1) ? 'bus' : /カード|現金|チャージ|入金|ポイント|オート/.test(k1) ? 'charge'
        : /物販/.test(k1) || (!place && !place2 && amt?.sign === '-') ? 'shop' : 'other';
      // 符号のない利用額：チャージ・払い戻しは入金、それ以外は支払い
      const amount = !amt ? null : amt.sign === '-' ? -amt.v : amt.sign === '+' || type === 'charge' ? amt.v : -amt.v;
      out.push({ y: dm?.[1] ? +dm[1] : null, m: dm ? +dm[2] : null, d: dm ? +dm[3] : null, type,
        from: type === 'train' ? place : '', to: type === 'train' ? place2 : '', place: type === 'train' ? '' : [place, place2].filter(Boolean).join(' '),
        amount, balance: bal && !bal.sign ? bal.v : null });
    }
    // 日付が読めない行は上の行と同じ日。残高が読めない行は前後の行の残高と利用額から計算する（画面は新しい順）
    for (let i = 0; i < out.length; i++) if (out[i].m == null && i) Object.assign(out[i], { y: out[i - 1].y, m: out[i - 1].m, d: out[i - 1].d });
    for (let pass = 0; pass < 2; pass++) for (let i = 0; i < out.length; i++) {
      const r = out[i], older = out[i + 1], newer = out[i - 1];
      if (r.balance == null && older?.balance != null && r.amount != null) r.balance = older.balance + r.amount;
      if (r.balance == null && newer?.balance != null && newer.amount != null) r.balance = newer.balance - newer.amount;
      if (r.amount == null && r.balance != null && older?.balance != null) r.amount = r.balance - older.balance;
    }
    return out.filter(r => r.m >= 1 && r.m <= 12 && r.d >= 1 && r.d <= 31 && r.balance != null && r.balance >= 0).map(r => ({ ...r, amount: r.amount ?? 0 }));
  }
  // 縦に長いスクショは重なりを持たせて分割して読み、重なった行は1つにまとめる
  async function readSuica(blob, { tile = 1.9, overlap = 0.2, maxPx = 1600, onRow } = {}) {
    {
      const full = await createImageBitmap(blob);
      const k = Math.min(1, maxPx / full.width);
      const c = document.createElement('canvas'); c.width = Math.round(full.width * k); c.height = Math.round(full.height * k);
      c.getContext('2d').drawImage(full, 0, 0, c.width, c.height); full.close?.();
      const grid = findGrid(c);
      if (grid) return readSuicaGrid(c, grid, onRow);
    }
    const img = await createImageBitmap(blob);
    const W = img.width, H = img.height, tileH = Math.round(W * tile), step = Math.round(tileH * (1 - overlap));
    const rows = [], seen = new Set();
    for (let y = 0; ; y += step) {
      const h = Math.min(tileH, H - y);
      const k = Math.min(1, maxPx / Math.max(W, h));
      const c = document.createElement('canvas'); c.width = Math.round(W * k); c.height = Math.round(h * k);
      c.getContext('2d').drawImage(img, 0, y, W, h, 0, 0, c.width, c.height);
      for (const r of await readSuicaTile(c)) {
        const key = [r.m, r.d, r.amount, r.balance].join('|');
        if (!seen.has(key)) { seen.add(key); rows.push(r); }
      }
      if (y + h >= H) break;
    }
    img.close?.();
    return rows;
  }

  return { DEFAULTS, cfg, setCfg, configured, test, warm, analyze, genres, split, findPapers, readSuica };
})();
