#!/usr/bin/env node
/**
 * Media Extractor: local server + CORS proxy. Zero dependencies, Node 18+.
 *
 *   node proxy/server.mjs                 → http://127.0.0.1:8787  (serves index.html + /proxy)
 *   node proxy/server.mjs --port 9000 --host 0.0.0.0
 *   node proxy/server.mjs --allow example.com,cdn.example.net   (extra allowed hosts)
 *   node proxy/server.mjs --allow-any     (DANGER: open proxy; for the "Direct file" adapter)
 *   node proxy/server.mjs --no-ytdlp      (don't offer the yt-dlp bridge even if installed)
 *   node proxy/server.mjs --coop-coep     (opt-in COOP/COEP headers for SharedArrayBuffer / core-mt;
 *                                          OFF by default because single-threaded @ffmpeg/core needs
 *                                          no special headers and COEP breaks cross-origin thumbnails
 *                                          without CORP plus bookmarklet/popup flows)
 *
 * Why it exists: browsers only let a page read cross-origin responses that carry
 * CORS headers. Instagram, Threads, Facebook, TikTok and YouTube send none, some
 * CDNs want cookies/Referer, and YouTube stream URLs are bound to the requesting
 * IP. This proxy fetches on the page's behalf and adds CORS headers.
 *
 * Contract (shared with proxy/worker.js and §4 of index.html):
 *   GET|POST|HEAD /proxy?url=<target>[&h=<base64url(JSON headers)>][&dl=<filename>]
 *     - follows redirects (each hop re-checked against the allowlist)
 *     - request body (POST) is forwarded as-is; set its Content-Type inside `h`
 *     - Range from the browser is forwarded (seeking in <video> works)
 *     - response headers added:
 *         access-control-allow-origin: *
 *         x-proxy-final-url    final URL after redirects
 *         x-proxy-set-cookie   "a=1; b=2": the cookie jar after the request (cookies
 *                              sent in `h` plus every Set-Cookie seen on the way)
 *         x-proxy-error        only on proxy-side failures (JSON body explains)
 *     - dl=<name> adds Content-Disposition: attachment (streams big files to disk)
 *   GET /proxy/health        → { ok, name, version, ytdlp }
 *   GET /proxy/ytdlp?url=... → `yt-dlp -J` output, if yt-dlp is on PATH
 */
import http from 'node:http';
import { createReadStream, readdirSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { Readable } from 'node:stream';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const VERSION = 1;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = parseArgs(process.argv.slice(2));
const PORT = Number(args.port ?? process.env.PORT ?? 8787);
const HOST = String(args.host ?? process.env.HOST ?? '127.0.0.1');
const ALLOW_ANY = Boolean(args['allow-any']);
const COOP_COEP = Boolean(args['coop-coep']);

async function loadAdapterProxyHosts() {
  const adaptersDir = path.join(ROOT, 'js', 'adapters');
  const hosts = [];
  for (const file of readdirSync(adaptersDir).filter((f) => f.endsWith('.js') && f !== 'shared.js').sort()) {
    const mod = await import(pathToFileURL(path.join(adaptersDir, file)).href);
    for (const host of mod?.proxyHosts || []) {
      const normalized = String(host).trim().toLowerCase();
      if (normalized) hosts.push(normalized);
    }
  }
  return [...new Set(hosts)];
}

const cliExtraHosts = String(args.allow || process.env.PROXY_ALLOW || '')
  .split(',')
  .map((s) => s.trim().toLowerCase())
  .filter(Boolean);

/* Hosts the proxy may contact (suffix match), derived from js/adapters/*.js plus --allow / PROXY_ALLOW. */
export const ALLOWED_SUFFIXES = [...new Set([...(await loadAdapterProxyHosts()), ...cliExtraHosts])];
const EXPLICIT = new Set(ALLOWED_SUFFIXES);
/* Loopback, private, link-local and cloud-metadata hosts. Refused even with
   --allow-any unless named explicitly with --allow (e.g. for local testing). */
const PRIVATE_HOST = /^(localhost|.*\.localhost|.*\.local|.*\.internal|0\.0\.0\.0|127\.\d+\.\d+\.\d+|10\.\d+\.\d+\.\d+|192\.168\.\d+\.\d+|172\.(1[6-9]|2\d|3[01])\.\d+\.\d+|169\.254\.\d+\.\d+|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d+\.\d+|\[?::1?\]?|\[?f[cd][0-9a-f:]*\]?|\[?fe80:[0-9a-f:]*\]?|metadata\.google\.internal)$/i;
export function hostAllowed(hostname) {
  const h = String(hostname).toLowerCase().replace(/\.$/, '');
  if (EXPLICIT.has(h)) return true;
  if (PRIVATE_HOST.test(h)) return false;
  if (ALLOW_ANY) return true;
  return ALLOWED_SUFFIXES.some((s) => h === s || h.endsWith('.' + s));
}

const DEFAULT_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'accept': '*/*',
  'accept-language': 'en-US,en;q=0.9',
};
const DROP_REQUEST = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'content-length', 'accept-encoding', 'te', 'trailer', 'proxy-authorization', 'proxy-connection']);
const PASS_RESPONSE = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag', 'cache-control', 'expires'];
const EXPOSE = 'x-proxy-final-url, x-proxy-set-cookie, x-proxy-error, content-length, content-range, content-type, accept-ranges';
const CORS = { 'access-control-allow-origin': '*', 'access-control-expose-headers': EXPOSE, 'vary': 'origin' };

let ytdlpAvailable = false;
if (!args['no-ytdlp']) {
  execFile('yt-dlp', ['--version'], { timeout: 10000 }, (err, out) => {
    ytdlpAvailable = !err;
    if (!err) console.log(`  yt-dlp ${String(out).trim()} found: bridge enabled at /proxy/ytdlp`);
  });
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const [k, v] = a.slice(2).split('=');
    if (v !== undefined) out[k] = v;
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) out[k] = argv[++i];
    else out[k] = true;
  }
  return out;
}
function sendJSON(res, status, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, { ...CORS, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store', ...extra });
  res.end(body);
}
function proxyError(res, status, error, message, extra = {}) {
  sendJSON(res, status, { error, message, ...extra }, { 'x-proxy-error': error });
}
function decodeHeaderParam(h) {
  if (!h) return {};
  try {
    const json = Buffer.from(h.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const obj = JSON.parse(json);
    const out = {};
    for (const [k, v] of Object.entries(obj || {})) {
      const key = String(k).toLowerCase();
      if (!DROP_REQUEST.has(key) && v != null && v !== '') out[key] = String(v).replace(/[\r\n]+/g, ' ');
    }
    return out;
  } catch { return null; }
}
function readBody(req, limit = 2 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => { size += c.length; if (size > limit) { reject(new Error('body too large')); req.destroy(); } else chunks.push(c); });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}
function mergeCookies(jar, header) {
  if (!header) return;
  for (const part of String(header).split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0) jar.set(part.slice(0, i).trim(), part.slice(i + 1).trim());
  }
}
const jarHeader = (jar) => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
function contentDisposition(name) {
  const safe = String(name).replace(/[\r\n"\\/]+/g, '_').slice(0, 180) || 'download';
  const ascii = safe.replace(/[^\x20-\x7e]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(safe)}`;
}

async function handleProxy(req, res, u) {
  const target = u.searchParams.get('url');
  let url;
  try { url = new URL(target); } catch { return proxyError(res, 400, 'bad_url', 'Missing or invalid ?url='); }
  if (!/^https?:$/.test(url.protocol)) return proxyError(res, 400, 'bad_url', 'Only http(s) URLs can be proxied');
  if (!hostAllowed(url.hostname)) return proxyError(res, 403, 'host_not_allowed', `Host ${url.hostname} is not on the proxy allowlist`, { host: url.hostname });
  const extra = decodeHeaderParam(u.searchParams.get('h'));
  if (extra === null) return proxyError(res, 400, 'bad_headers', 'The h parameter must be base64url-encoded JSON');

  const headers = { ...DEFAULT_HEADERS, ...extra };
  if (req.headers.range && !headers.range) headers.range = req.headers.range;
  let method = req.method === 'HEAD' ? 'HEAD' : req.method === 'POST' ? 'POST' : 'GET';
  let body;
  if (method === 'POST') {
    try { body = await readBody(req); } catch (e) { return proxyError(res, 413, 'body_too_large', e.message); }
  }

  const jar = new Map();
  mergeCookies(jar, headers.cookie);
  const controller = new AbortController();
  res.on('close', () => { if (!res.writableFinished) controller.abort(); });

  let upstream;
  try {
    for (let hop = 0; ; hop++) {
      const h = { ...headers }; if (jar.size) h.cookie = jarHeader(jar);
      upstream = await fetch(url, { method, headers: h, body, redirect: 'manual', signal: controller.signal });
      for (const c of upstream.headers.getSetCookie?.() || []) mergeCookies(jar, c.split(';')[0]);
      const loc = upstream.headers.get('location');
      if (upstream.status >= 300 && upstream.status < 400 && loc && hop < 10) {
        const next = new URL(loc, url);
        if (!hostAllowed(next.hostname)) {
          return proxyError(res, 502, 'redirect_not_allowed', `Redirected to ${next.hostname}, which is not on the allowlist`, { location: next.href, 'x-proxy-final-url': next.href });
        }
        if (upstream.status === 303 || ((upstream.status === 301 || upstream.status === 302) && method === 'POST')) { method = 'GET'; body = undefined; }
        upstream.body?.cancel().catch(() => {});
        url = next;
        continue;
      }
      break;
    }
  } catch (e) {
    if (controller.signal.aborted) return;
    return proxyError(res, 502, 'upstream_failed', `${url.hostname}: ${e.cause?.code || e.message}`);
  }

  const out = { ...CORS, 'x-proxy-final-url': url.href, 'x-proxy-set-cookie': jarHeader(jar), 'cache-control': 'no-store' };
  for (const k of PASS_RESPONSE) { const v = upstream.headers.get(k); if (v) out[k] = v; }
  if (upstream.headers.get('content-encoding')) delete out['content-length']; // fetch already decompressed the body
  const dl = u.searchParams.get('dl');
  if (dl) out['content-disposition'] = contentDisposition(dl);
  res.writeHead(upstream.status, out);
  if (method === 'HEAD' || !upstream.body) return res.end();
  const stream = Readable.fromWeb(upstream.body);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

function handleYtdlp(res, u) {
  if (!ytdlpAvailable) return proxyError(res, 501, 'ytdlp_unavailable', 'yt-dlp is not installed on the proxy machine');
  let url;
  try { url = new URL(u.searchParams.get('url')); } catch { return proxyError(res, 400, 'bad_url', 'Missing or invalid ?url='); }
  if (!/^https?:$/.test(url.protocol) || !hostAllowed(url.hostname)) return proxyError(res, 403, 'host_not_allowed', 'URL not allowed');
  // execFile with an argument array: no shell, so the URL can't inject commands.
  execFile('yt-dlp', ['-J', '--no-warnings', '--no-playlist', '--', url.href], { timeout: 120000, maxBuffer: 64 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (err) return proxyError(res, 502, 'ytdlp_failed', String(stderr || err.message).trim().split('\n').pop().slice(0, 500));
    res.writeHead(200, { ...CORS, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(stdout);
  });
}

const STATIC_TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.json': 'application/json', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.md': 'text/markdown; charset=utf-8' };
const INDEX_FILE = path.join(ROOT, 'index.html');
const CSS_DIR = path.join(ROOT, 'css') + path.sep;
const JS_DIR = path.join(ROOT, 'js') + path.sep;
const LIB_DIR = path.join(ROOT, 'lib') + path.sep;
const VENDOR_DIR = path.join(ROOT, 'vendor') + path.sep;
async function handleStatic(req, res, u) {
  let rel;
  try { rel = decodeURIComponent(u.pathname); } catch { return sendJSON(res, 400, { error: 'bad_request' }); }
  if (rel === '/' || rel === '') rel = '/index.html';
  const file = path.resolve(ROOT, '.' + rel);
  if (!file.startsWith(path.join(ROOT, path.sep)) || file.includes('\0')) return sendJSON(res, 403, { error: 'forbidden' });
  // Only the app shell, css/, js/ (incl. js/adapters/), lib/, and optional vendor/ are served; nothing else in the repo.
  const isCss = file.startsWith(CSS_DIR) && file.endsWith('.css');
  const isJs = file.startsWith(JS_DIR) && file.endsWith('.js');
  const isLib = file.startsWith(LIB_DIR) && file.endsWith('.js');
  const allowed = file === INDEX_FILE || isCss || isJs || isLib || file.startsWith(VENDOR_DIR);
  if (!allowed) return sendJSON(res, 404, { error: 'not_found' });
  let st;
  try { st = await stat(file); } catch { return sendJSON(res, 404, { error: 'not_found' }); }
  if (!st.isFile()) return sendJSON(res, 404, { error: 'not_found' });
  const headers = {
    'content-type': STATIC_TYPES[path.extname(file)] || 'application/octet-stream',
    'content-length': st.size,
    'cache-control': (file === INDEX_FILE || isCss || isJs || isLib) ? 'no-cache' : 'public, max-age=86400',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'no-referrer',
  };
  if (COOP_COEP) {
    headers['cross-origin-opener-policy'] = 'same-origin';
    headers['cross-origin-embedder-policy'] = 'require-corp';
  }
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  createReadStream(file).pipe(res);
}

export const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, { ...CORS, 'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS', 'access-control-allow-headers': '*', 'access-control-max-age': '86400' });
      return res.end();
    }
    if (u.pathname === '/proxy/health') return sendJSON(res, 200, { ok: true, name: 'media-extractor-proxy', version: VERSION, ytdlp: ytdlpAvailable });
    if (u.pathname === '/proxy/ytdlp') return handleYtdlp(res, u);
    if (u.pathname === '/proxy' || u.pathname === '/proxy/') return await handleProxy(req, res, u);
    if (req.method === 'GET' || req.method === 'HEAD') return await handleStatic(req, res, u);
    sendJSON(res, 405, { error: 'method_not_allowed' });
  } catch (e) {
    if (!res.headersSent) proxyError(res, 500, 'internal', e.message); else res.destroy();
  }
});

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  server.listen(PORT, HOST, () => {
    const shown = HOST === '0.0.0.0' || HOST === '::' ? 'localhost' : HOST;
    console.log(`\n  Media Extractor running at http://${shown}:${PORT}`);
    console.log(`  Proxy endpoint:            http://${shown}:${PORT}/proxy${ALLOW_ANY ? '   (allow-any: OPEN PROXY, keep it private)' : ''}`);
    if (COOP_COEP) console.log('  Cross-origin isolation:    COOP/COEP enabled (SharedArrayBuffer available; non-CORP thumbnails may be blocked)');
    if (HOST !== '127.0.0.1' && HOST !== 'localhost' && HOST !== '::1') console.log('  Warning: listening beyond localhost. Anyone who can reach this port can use the proxy.');
  });
}
