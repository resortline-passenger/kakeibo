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
      required: ['is_receipt', 'store_name', 'date', 'total', 'payment_method', 'category', 'items', 'note'],
      properties: {
        is_receipt: { type: 'boolean' },
        store_name: { type: 'string' },
        date: { type: 'string' },
        total: { type: 'integer' },
        payment_method: { type: 'string', enum: ['cash', 'credit_card', 'paypay', 'suica', 'other_emoney', 'unknown'] },
        category: { type: 'string', enum: categories },
        items: { type: 'array', items: { type: 'object', required: ['name', 'price'], properties: { name: { type: 'string' }, price: { type: 'integer' } } } },
        note: { type: 'string' },
      },
    };
  }

  const SYSTEM = `あなたは日本のレシート・領収書を読み取るアシスタントです。画像から次の項目をJSONで答えてください。
- is_receipt: レシート・領収書ならtrue
- store_name: 店名（チェーン店は支店名まで。例「セブン-イレブン 渋谷店」）。読めなければ空文字
- date: 利用日 YYYY-MM-DD。和暦（令和n年）は西暦に直す。年が印字されていない場合だけ、今日以前で最も近い日付にする。読めなければ空文字
- total: 実際に支払った税込の合計金額（円・整数）。「合計」「お会計」「ご請求額」「お支払金額」の金額。「小計」「お預り」「お釣り」「(内)消費税」「対象額」は合計ではない。読めなければ0
- payment_method: クレジット/VISA/カード→credit_card、PayPay→paypay、Suica/交通系IC→suica、その他の電子マネー・QR決済→other_emoney、「お預り」「お釣り」がある→cash、不明→unknown
- category: 候補から最も適切なもの
- items: 品目名と税込金額（最大20件）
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

  return { DEFAULTS, cfg, setCfg, configured, test, warm, analyze };
})();
