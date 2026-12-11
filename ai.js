// ===== AIによるレシート解析（Claude API） =====
// レシート画像・PDFを Anthropic の Claude に送り、日付・合計・店名・支払方法・品目を読み取ります。
// APIキーはこの端末のブラウザ内だけに保存し、同期はしません。
const AI = (() => {
  const SDK_URL = 'https://cdn.jsdelivr.net/npm/@anthropic-ai/sdk@1.20.0/+esm';
  const CFG_KEY = 'kakeibo-ai';
  const MODELS = {
    'claude-opus-5-5': 'Claude Opus 5.5（高精度・推奨）',
    'claude-haiku-5-5': 'Claude Haiku 5.5（低コスト）',
  };
  const DEFAULT_MODEL = 'claude-opus-5-5';
  // 拒否時に別モデルで自動再実行する機能（サーバー側フォールバック）に対応するモデル
  const FALLBACK_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5'];

  let sdk = null, client = null, clientKey = null;

  const cfg = () => { try { return JSON.parse(localStorage.getItem(CFG_KEY)) || {}; } catch { return {}; } };
  const setCfg = c => localStorage.setItem(CFG_KEY, JSON.stringify(c));
  const enabled = () => !!cfg().apiKey;
  const model = () => (MODELS[cfg().model] ? cfg().model : DEFAULT_MODEL);

  async function getClient() {
    const { apiKey } = cfg();
    if (!apiKey) throw new Error('AI読み取りのAPIキーが設定されていません（設定画面）');
    if (!sdk) sdk = await import(SDK_URL);
    if (!client || clientKey !== apiKey) {
      const Anthropic = sdk.default;
      // このアプリは自分専用で、キーは自分の端末内にしか保存しないためブラウザから直接呼び出す
      client = new Anthropic({ apiKey, dangerouslyAllowBrowser: true, maxRetries: 3, timeout: 120000 });
      clientKey = apiKey;
    }
    return client;
  }

  function schema(categories) {
    return {
      type: 'object',
      additionalProperties: false,
      required: ['is_receipt', 'store_name', 'date', 'total', 'payment_method', 'category', 'items', 'note'],
      properties: {
        is_receipt: { type: 'boolean', description: 'レシート・領収書・請求書の画像ならtrue' },
        store_name: { type: 'string', description: '店名（支店名を含む）。読めなければ空文字' },
        date: { type: 'string', description: '利用日 YYYY-MM-DD。読めなければ空文字' },
        total: { type: 'integer', description: '実際に支払った税込の合計金額（円）。読めなければ0' },
        payment_method: { type: 'string', enum: ['cash', 'credit_card', 'paypay', 'suica', 'other_emoney', 'unknown'] },
        category: { type: 'string', enum: categories },
        items: {
          type: 'array',
          items: {
            type: 'object', additionalProperties: false, required: ['name', 'price'],
            properties: { name: { type: 'string' }, price: { type: 'integer' } },
          },
        },
        note: { type: 'string', description: '読み取りが不確かな点や注意点があれば短く日本語で。なければ空文字' },
      },
    };
  }

  const SYSTEM = `あなたは日本のレシート・領収書を読み取って家計簿に記録するアシスタントです。画像（またはPDF）から次を抽出してください。
- total: 実際に支払った税込の合計金額。「合計」「お会計」「ご請求額」「お支払金額」などの金額を使う。「小計」「お預り」「お釣り」「(内)消費税」「対象額」は合計ではない。値引き後の最終金額にする。
- date: 利用日。和暦（令和n年）は西暦に直す。年が書かれていなければ、今日の日付を基準に直近の過去の日付とする。
- store_name: 店名。チェーン店は支店名まで（例：「セブン-イレブン 渋谷店」）。会社名しかなければ会社名。
- payment_method: 支払方法の記載から判断する。クレジット/VISA/Master/JCB/カード払い→credit_card、PayPay→paypay、Suica/交通系IC→suica、その他の電子マネー・QR決済→other_emoney、「お預り」「お釣り」や現金の記載→cash、判断できなければunknown。
- category: 指定された候補から最も適切なものを1つ選ぶ。
- items: 品目と金額（税込・円）。最大30件。値引き行は負の金額にしてよい。
- note: 文字がかすれている、一部が写っていない、複数のレシートが写っているなど、確認が必要な点があれば書く。
レシートでない画像なら is_receipt を false にし、他の項目は空文字・0・空配列・unknown・「未分類」にする。`;

  // rec: { blob, type, name }
  async function analyze(rec, categories) {
    const c = await getClient();
    const isPdf = rec.type === 'application/pdf';
    const data = await blobToBase64(rec.blob);
    const media = isPdf
      ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
      : { type: 'image', source: { type: 'base64', media_type: rec.type || 'image/jpeg', data } };
    const params = {
      model: model(),
      max_tokens: 8000,
      system: SYSTEM,
      output_config: { effort: 'low', format: { type: 'json_schema', schema: schema(categories) } },
      messages: [{ role: 'user', content: [media, { type: 'text', text: `今日の日付は ${today()} です。このレシートを読み取ってください。` }] }],
    };
    let res;
    try {
      res = FALLBACK_MODELS.includes(params.model)
        ? await c.beta.messages.create({ ...params, betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' })
        : await c.messages.create(params);
    } catch (err) { throw friendlyError(err); }

    if (res.stop_reason === 'refusal') throw new Error('AIがこの画像の解析を断りました。手入力で登録してください');
    if (res.stop_reason === 'max_tokens') throw new Error('AIの回答が途中で切れました。もう一度解析してください');
    const text = res.content.filter(b => b.type === 'text').map(b => b.text).join('');
    let out;
    try { out = JSON.parse(text); } catch { throw new Error('AIの回答を読み取れませんでした。もう一度解析してください'); }
    out.usage = { input: res.usage?.input_tokens || 0, output: res.usage?.output_tokens || 0, model: res.model };
    return out;
  }

  function friendlyError(err) {
    const A = sdk?.default;
    if (A && err instanceof A.AuthenticationError) return new Error('APIキーが正しくありません（設定画面で確認してください）');
    if (A && err instanceof A.PermissionDeniedError) return new Error('このAPIキーではこのモデルを使えません');
    if (A && err instanceof A.RateLimitError) return new Error('混み合っています。少し待ってからもう一度解析してください');
    if (A && err instanceof A.BadRequestError) {
      if (/credit balance/i.test(err.message)) return new Error('APIのクレジット残高が不足しています（Claude Console で追加してください）');
      return new Error('解析できない画像でした：' + err.message);
    }
    if (A && err instanceof A.APIConnectionError) return new Error('通信できませんでした。ネット接続を確認してください');
    if (A && err instanceof A.APIError) return new Error(`AIの呼び出しに失敗しました（${err.status ?? ''}）`);
    return err;
  }

  function blobToBase64(blob) {
    return new Promise((resolve, reject) => {
      const fr = new FileReader();
      fr.onload = () => resolve(String(fr.result).split(',')[1]);
      fr.onerror = () => reject(fr.error);
      fr.readAsDataURL(blob);
    });
  }

  return { MODELS, DEFAULT_MODEL, cfg, setCfg, enabled, model, analyze };
})();
