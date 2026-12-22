// スマホの会計簿 → (Tailscale) → この中継 → このPCのOllama
//
// Ollamaはこのパソコンの中からの接続しか受け付けないため、必要な通信だけを代わりに渡す。
//  ・待ち受けは 127.0.0.1 だけ（外からは Tailscale の serve を通ったものだけが届く）
//  ・会計簿アプリのページから来た、解析に使う通信だけを通す（モデルの追加・削除などはできない）
//  ・画像も結果も保存しない。記録するのは時刻・種類・結果の番号だけで、中身は書かない
// 使い方：tools/llm-relay-setup.ps1 を1回実行する（自動起動の登録まで行う）
import http from 'node:http';

const PORT = Number(process.env.RELAY_PORT || 11435);
const OLLAMA_PORT = Number(process.env.RELAY_OLLAMA_PORT || 11434);
const ORIGINS = (process.env.RELAY_ORIGINS || 'https://resortline-passenger.github.io').split(',');
const ALLOW = new Set(['GET /api/version', 'GET /api/tags', 'POST /api/chat', 'POST /api/generate']);
const MAX_BODY = 30 * 1024 * 1024;
const BEAT_MS = Number(process.env.RELAY_BEAT_MS || 10000);

const log = (...a) => console.log(new Date().toLocaleString('ja-JP'), ...a);

const server = http.createServer((req, res) => {
  const origin = req.headers.origin || '', path = (req.url || '').split('?')[0], key = `${req.method} ${path}`;
  const fail = (code, msg) => {
    if (res.headersSent) { res.end(JSON.stringify({ error: msg })); return; } // 待ち時間の空白を送り始めた後
    res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(JSON.stringify({ error: msg }));
  };
  if (!ORIGINS.includes(origin)) { log('拒否', key); req.resume(); return fail(403, '会計簿アプリ以外からは使えません'); }
  res.setHeader('Access-Control-Allow-Origin', origin);
  res.setHeader('Vary', 'Origin');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Access-Control-Allow-Methods': 'GET, POST', 'Access-Control-Allow-Headers': 'Content-Type',
      'Access-Control-Allow-Private-Network': 'true', 'Access-Control-Max-Age': '600' });
    return res.end();
  }
  if (!ALLOW.has(key)) { req.resume(); return fail(404, 'この操作は使えません'); }

  const chunks = []; let size = 0;
  req.on('data', c => {
    size += c.length;
    if (size > MAX_BODY) { chunks.length = 0; if (!res.writableEnded) fail(413, '画像が大きすぎます'); return; }
    chunks.push(c);
  });
  req.on('end', () => {
    if (res.writableEnded) return;
    const body = Buffer.concat(chunks), t0 = Date.now();
    // 解析に時間がかかるとスマホ側が通信を切るので、結果が出るまで空白を送り続ける（JSONの先頭の空白は無視される）
    const beat = setInterval(() => {
      if (!res.headersSent) res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.write(' ');
    }, BEAT_MS);
    const up = http.request({ host: '127.0.0.1', port: OLLAMA_PORT, method: req.method, path,
      headers: { 'Content-Type': 'application/json', 'Content-Length': body.length } }, r => {
      const out = [];
      r.on('data', c => out.push(c));
      r.on('error', () => {});
      r.on('end', () => {
        clearInterval(beat);
        log(key, r.statusCode, `${((Date.now() - t0) / 1000).toFixed(1)}秒`);
        if (!res.headersSent) res.writeHead(r.statusCode, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(Buffer.concat(out));
      });
    });
    up.on('error', err => {
      clearInterval(beat);
      if (res.destroyed) return;
      log(key, 'Ollamaにつながりません', err.code || '');
      fail(502, 'PCのOllamaが起動していません');
    });
    res.on('close', () => { clearInterval(beat); if (!res.writableFinished) up.destroy(); }); // スマホ側がやめたら解析も止める
    up.end(body);
  });
});
server.requestTimeout = 120000;
server.on('error', err => {
  log(err.code === 'EADDRINUSE' ? `ポート ${PORT} は使用中です（中継はすでに動いている可能性があります）` : err.message);
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => log(`中継を開始しました（127.0.0.1:${PORT} → Ollama ${OLLAMA_PORT}）`));
