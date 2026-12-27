/**
 * dsh-pet HTTP インターフェーステストページのローカルプロキシー。
 *
 * 必要な理由：ホストのルート（src/host/index.ts）は **CORS ヘッダーを返しません**。ブラウザ側が
 * 使えるのは、DSH 自身の Web サービスと同じオリジンで配信されているからです。テストページは
 * file://（Origin: null）か別ポートのローカルサーバーなので、クロスオリジンのリクエストは
 * ブラウザに直接ブロックされます（404 ではなく、そもそも送信できません）。
 * そこで、ここで同じオリジンの小さなサーバーを立て、ホストへ転送しつつ CORS ヘッダーを補います。
 *
 * 使い方：
 *   node tools/api-tester.cjs                # 既定では 3080 を試し、ブラウザーを自動で開く
 *   node tools/api-tester.cjs --port 3080    # ホストのポートを指定
 *   node tools/api-tester.cjs --no-open      # ブラウザーを自動で開かない
 *
 * --dir で別の静的ディレクトリ（既定は tools/ 自身）を指定でき、別のページのデバッグにも使えます。
 * 127.0.0.1 のみで待ち受けます。このコマンドは本番コードに一切触れません。
 *
 * さらに、**第三者の素材ホスティング事業者**の役も担い、テストページが「自分でホストした url」の
 * 経路を通せるようにします：
 *   POST /__upload?name=<元のファイル名>   リクエストボディ = ファイルの生バイト → { ok, url, bytes }
 *   GET  /__uploads/<ファイル名>         アップロードされたファイルをそのまま返す（CORS 付き）
 * アップロードはシステムの一時ディレクトリ（`<tmp>/dsh-pet-tester-uploads`）に置かれ、**リポジトリを汚しません**。
 *
 * 注意：/__uploads のレスポンスには **必ず CORS を付ける**必要があります。テストページは 8741、
 * DSH ページは別ポートで、ブラウザー側の素材取得は `fetch` を使うため、クロスオリジンだと
 * ブロックされます。これは「外部サイトの url は相手側で CORS を設定する」というルールの実演です。
 * デスクトップ版（`el.src` で直接読み込み、メディア取得は CORS を通らない）では不要です。
 */
'use strict';

const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const i = argv.indexOf(name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const PROXY_PORT = Number(argOf('--proxy-port', '8741'));
const ROOT_DIR = path.resolve(argOf('--dir', __dirname));
const PAGE = argOf('--page', 'api-tester.html');
const NO_OPEN = argv.includes('--no-open');

/** 转发目标端口：测试页上的输入框可以改它（经 /__target），所以是可变状态 */
let hostPort = Number(argOf('--port', '3080'));

/** 路由前缀：与 src/host/index.ts 的 ROUTE_PREFIX 一致（7340 是名字，不是端口） */
const PREFIX = '/dsh-pet-7340';

/** 这一跳要补的 CORS 头。注意：**只给本机测试代理补**，不改宿主行为。 */
const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, OPTIONS',
  'access-control-allow-headers': 'content-type',
  'access-control-max-age': '600',
};

/** 需要转发的路径：接口前缀本身 + 代理自身的探测端点 */
const isApi = (url) => url === PREFIX || url.startsWith(PREFIX + '/') || url.startsWith(PREFIX + '?');

/** 上传落盘目录：系统临时目录，**不污染仓库**（测试页在这里扮演"第三方托管素材"） */
const UPLOAD_DIR = path.join(os.tmpdir(), 'dsh-pet-tester-uploads');
/** 单个上传上限：防手滑传个几 GB 把临时盘塞满 */
const UPLOAD_MAX = 512 * 1024 * 1024;
/** 上传/回读用的 MIME（`<video>` / `<img>` 靠它解码；认不出的按二进制流送） */
const UPLOAD_MIME = {
  '.webm': 'video/webm',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
  '.m4v': 'video/x-m4v',
  '.mkv': 'video/x-matroska',
  '.gif': 'image/gif',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
};

/** 转发一个请求到宿主，并把响应（含 CORS 头）回给浏览器 */
function forward(req, res) {
  const target = `http://127.0.0.1:${hostPort}${req.url}`;
  const headers = { ...req.headers, host: `127.0.0.1:${hostPort}` };

  const upstream = http.request(target, { method: req.method, headers }, (up) => {
    // 转发时保留上游的 content-type 等，再叠 CORS；源站没给 content-length 也不影响（chunked 照传）
    res.writeHead(up.statusCode || 502, { ...up.headers, ...CORS });
    up.pipe(res);
  });

  upstream.on('error', (err) => {
    const msg =
      err.code === 'ECONNREFUSED'
        ? `ホスト http://127.0.0.1:${hostPort} に接続できません——DSH が起動していないか、ポートが違います（ページ上でポートを変更するか、起動時に --port で指定してください）`
        : `転送に失敗しました：${err.message}`;
    res.writeHead(502, { 'content-type': 'application/json; charset=utf-8', ...CORS });
    res.end(JSON.stringify({ proxyError: msg, target }, null, 2));
  });

  req.pipe(upstream);
}

/**
 * 代理自己的小端点（**不是** dsh-pet 接口，所以放在前缀之外）：
 *   GET  /__target        → { port }        页面启动时问"现在转发到哪个端口"
 *   POST /__target?port=N → { port }        页面改了端口输入框，切换转发目标
 * 这样测试页不用重新启动代理就能换端口试。
 */
function handleTarget(req, res, url) {
  if (req.method === 'POST' || req.method === 'GET') {
    const p = Number(url.searchParams.get('port'));
    if (Number.isInteger(p) && p > 0 && p <= 65535) hostPort = p;
  }
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ...CORS });
  res.end(JSON.stringify({ port: hostPort }));
}

/**
 * 收一个上传：请求体就是文件的**原始字节**（不走 multipart——省掉一个解析器，而
 * `fetch(url, { body: file })` 本来就能直接发 File/Blob）。流式落盘，不把整个文件读进内存。
 *
 * 返回的 url 指向本代理自己的端口 —— 对 DSH 页面来说是**跨源**地址，正是要测的那条路。
 */
function handleUpload(req, res, url) {
  const json = (status, obj) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', ...CORS });
    res.end(JSON.stringify(obj));
  };
  if (req.method !== 'POST') return json(405, { ok: false, error: 'use POST' });

  // 只取原文件的**基名**（剥掉任何路径成分，防穿越）；扩展名保留——回读时靠它定 MIME
  const raw = path.basename(String(url.searchParams.get('name') || 'upload'));
  const ext = (path.extname(raw) || '.bin').toLowerCase();
  const name = Date.now().toString(36) + '-' + crypto.randomBytes(4).toString('hex') + ext;
  const file = path.join(UPLOAD_DIR, name);

  try {
    fs.mkdirSync(UPLOAD_DIR, { recursive: true });
  } catch (e) {
    return json(500, { ok: false, error: 'アップロード用ディレクトリの作成に失敗しました：' + e.message });
  }

  const out = fs.createWriteStream(file);
  let bytes = 0;
  let done = false;

  const fail = (status, msg) => {
    if (done) return;
    done = true;
    req.unpipe(out);
    out.destroy();
    fs.rm(file, { force: true }, () => {});
    // 不 destroy(req)：把剩下的请求体排掉，让客户端看到明确的状态码，而不是连接被掐
    req.resume();
    json(status, { ok: false, error: msg });
  };

  req.on('data', (chunk) => {
    bytes += chunk.length;
    if (bytes > UPLOAD_MAX) fail(413, `ファイルが大きすぎます（上限 ${Math.round(UPLOAD_MAX / 1024 / 1024)}MB）`);
  });
  req.on('error', (e) => fail(400, '受信に失敗しました：' + e.message));
  out.on('error', (e) => fail(500, 'ディスクへの書き込みに失敗しました：' + e.message));
  out.on('finish', () => {
    if (done) return;
    if (!bytes) return fail(400, '空のファイルです');
    done = true;
    json(200, { ok: true, url: `http://127.0.0.1:${PROXY_PORT}/__uploads/${name}`, bytes, name });
  });
  req.pipe(out);
}

/** 把刚上传的文件原样送回。**CORS 必须给**：浏览器端素材走 fetch，跨源就靠它。 */
function serveUpload(req, res, name) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'content-type': 'text/plain; charset=utf-8', ...CORS });
    return res.end('use GET');
  }
  // path.basename 再兜一道：`/__uploads/..%2f..%2fsecret` 这类穿越在拼路径前就被削平
  const file = path.join(UPLOAD_DIR, path.basename(decodeURIComponent(name)));
  fs.stat(file, (err, st) => {
    if (err || !st.isFile()) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8', ...CORS });
      return res.end('no such upload');
    }
    res.writeHead(200, {
      'content-type': UPLOAD_MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'content-length': st.size,
      // 文件名每次上传都不同，但测试页会反复重传 —— no-store 保证永远拿到刚传的那一份
      'cache-control': 'no-store',
      ...CORS,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file).pipe(res);
  });
}

/** 静态文件（测试页本身）；做了防穿越校验 */
function serveStatic(req, res) {
  let rel = decodeURIComponent(req.url.split('?')[0]);
  if (rel === '/' || rel === '') rel = '/' + PAGE;
  const file = path.resolve(ROOT_DIR, '.' + rel);
  if (!file.startsWith(ROOT_DIR)) {
    res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8' });
    return res.end('forbidden');
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found: ' + rel);
    }
    res.writeHead(200, { 'content-type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream' });
    res.end(buf);
  });
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }
  if (url.pathname === '/__target') return handleTarget(req, res, url);
  // 代理自己扮演"第三方素材托管方"：上传 + 回读（都在前缀之外，不会被当成 dsh-pet 接口转发）
  if (url.pathname === '/__upload') return handleUpload(req, res, url);
  if (url.pathname.startsWith('/__uploads/')) {
    return serveUpload(req, res, url.pathname.slice('/__uploads/'.length));
  }
  if (isApi(req.url || '')) return forward(req, res);
  serveStatic(req, res);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\nポート ${PROXY_PORT} はすでに使用されています。別のポートを指定してください：node tools/api-tester.cjs --proxy-port 8742\n`);
  } else {
    console.error('\nプロキシーの起動に失敗しました：' + err.message + '\n');
  }
  process.exit(1);
});

server.listen(PROXY_PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${PROXY_PORT}/${PAGE}`;
  console.log('');
  console.log('  dsh-pet インターフェーステストページ');
  console.log('  ─────────────────────────────────────────────');
  console.log(`  テストページ   ${url}`);
  console.log(`  転送先       http://127.0.0.1:${hostPort}${PREFIX}`);
  console.log(`  アップロード素材 ${UPLOAD_DIR}`);
  console.log('           （テストページの「動画をアップロード」で置いたファイルを /__uploads/ が配信し、');
  console.log('             「第三者が自分で素材をホストし url だけ渡す」形を再現します）');
  console.log('');
  console.log('  Ctrl+C で終了');
  console.log('');

  if (NO_OPEN) return;
  // Windows 用 start（注意第一个空参数是窗口标题占位），macOS 用 open，其余 xdg-open
  const [cmd, args] =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]];
  try {
    spawn(cmd, args, { stdio: 'ignore', detached: true }).unref();
  } catch {
    /* 打不开就算了，地址已经打印在上面 */
  }
});
