/**
 * Media Extractor: CORS proxy as a Cloudflare Worker (or any runtime with
 * standard fetch/Request/Response: Deno Deploy, Bun, Vercel Edge...).
 *
 * Deploy:  npx wrangler deploy proxy/worker.js --name media-extractor-proxy --compatibility-date 2026-01-01
 * Then set the app's proxy to  https://media-extractor-proxy.<you>.workers.dev/proxy
 *
 * Same contract as proxy/server.mjs (see that file), minus the yt-dlp bridge:
 *   GET|POST|HEAD /proxy?url=<target>[&h=<base64url JSON headers>][&dl=<filename>]
 *   GET /proxy/health
 *
 * Caveats compared with running server.mjs locally:
 *   - YouTube stream URLs (googlevideo.com) are bound to the IP that requested
 *     the player response. Worker egress IPs can change between requests, so
 *     YouTube downloads may 403. Run server.mjs locally for YouTube.
 *   - Instagram and TikTok rate-limit datacenter IPs more aggressively than
 *     home connections.
 *   - Optional: set ALLOW_ORIGIN (e.g. "https://you.github.io") as a Worker
 *     variable so other sites can't use your proxy, and EXTRA_ALLOW
 *     ("example.com,cdn.example.net") for more hosts.
 */
// x-proxy-set-cookie carries the cookie jar after the request: cookies sent in `h`
// plus every Set-Cookie seen while following redirects.
// Mirrors the union of proxyHosts in js/adapters/*.js; parity is verified by tests/adapters.test.mjs.
export const ALLOWED_SUFFIXES = [
  'instagram.com', 'cdninstagram.com', 'instagr.am', 'ddinstagram.com', 'threads.net', 'threads.com', 'facebook.com', 'fb.watch', 'fb.com', 'fbcdn.net', 'fbsbx.com',
  'tiktok.com', 'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokcdn-eu.com', 'tiktokv.com', 'tiktokv.us', 'tiktokv.eu', 'ibyteimg.com', 'byteoversea.com', 'muscdn.com', 'ttwstatic.com',
  'x.com', 'twitter.com', 'twimg.com', 't.co',
  'youtube.com', 'youtu.be', 'youtube-nocookie.com', 'ytimg.com', 'googlevideo.com', 'ggpht.com', 'googleusercontent.com',
];
const DEFAULT_HEADERS = {
  'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
  'accept': '*/*',
  'accept-language': 'en-US,en;q=0.9',
};
const DROP_REQUEST = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'upgrade', 'content-length', 'accept-encoding', 'te', 'trailer', 'proxy-authorization', 'proxy-connection', 'cf-connecting-ip', 'x-forwarded-for', 'x-real-ip']);
const PASS_RESPONSE = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag', 'cache-control', 'expires'];
const EXPOSE = 'x-proxy-final-url, x-proxy-set-cookie, x-proxy-error, content-length, content-range, content-type, accept-ranges';

export default {
  async fetch(request, env = {}) {
    const u = new URL(request.url);
    const cors = {
      'access-control-allow-origin': env.ALLOW_ORIGIN || '*',
      'access-control-expose-headers': EXPOSE,
      'vary': 'origin',
    };
    const json = (status, obj, extra = {}) => new Response(JSON.stringify(obj), { status, headers: { ...cors, 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store', ...extra } });
    const fail = (status, error, message, extra = {}) => json(status, { error, message, ...extra }, { 'x-proxy-error': error });

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: { ...cors, 'access-control-allow-methods': 'GET, HEAD, POST, OPTIONS', 'access-control-allow-headers': '*', 'access-control-max-age': '86400' } });
    }
    if (env.ALLOW_ORIGIN) {
      const origin = request.headers.get('origin');
      if (origin && origin !== env.ALLOW_ORIGIN) return fail(403, 'origin_not_allowed', 'This proxy only serves its configured origin');
    }
    const p = u.pathname.replace(/\/+$/, '');
    if (p.endsWith('/proxy/health') || p === '/health') return json(200, { ok: true, name: 'media-extractor-proxy-worker', version: 1, ytdlp: false });
    if (p.endsWith('/proxy/ytdlp')) return fail(501, 'ytdlp_unavailable', 'yt-dlp is only available with proxy/server.mjs');
    if (!(p.endsWith('/proxy') || p === '')) return json(404, { error: 'not_found' });

    const extraAllow = String(env.EXTRA_ALLOW || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
    const allowed = (host) => {
      const h = String(host).toLowerCase().replace(/\.$/, '');
      return [...ALLOWED_SUFFIXES, ...extraAllow].some((s) => h === s || h.endsWith('.' + s));
    };

    let url;
    try { url = new URL(u.searchParams.get('url')); } catch { return fail(400, 'bad_url', 'Missing or invalid ?url='); }
    if (!/^https?:$/.test(url.protocol)) return fail(400, 'bad_url', 'Only http(s) URLs can be proxied');
    if (!allowed(url.hostname)) return fail(403, 'host_not_allowed', `Host ${url.hostname} is not on the proxy allowlist`, { host: url.hostname });

    const headers = { ...DEFAULT_HEADERS };
    const h = u.searchParams.get('h');
    if (h) {
      try {
        const obj = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(h.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0))));
        for (const [k, v] of Object.entries(obj || {})) {
          const key = k.toLowerCase();
          if (!DROP_REQUEST.has(key) && v != null && v !== '') headers[key] = String(v).replace(/[\r\n]+/g, ' ');
        }
      } catch { return fail(400, 'bad_headers', 'The h parameter must be base64url-encoded JSON'); }
    }
    const range = request.headers.get('range');
    if (range && !headers.range) headers.range = range;

    let method = request.method === 'HEAD' ? 'HEAD' : request.method === 'POST' ? 'POST' : 'GET';
    let body = method === 'POST' ? await request.arrayBuffer() : undefined;

    const jar = new Map();
    const addCookies = (str) => { for (const part of String(str || '').split(/;\s*/)) { const i = part.indexOf('='); if (i > 0) jar.set(part.slice(0, i).trim(), part.slice(i + 1).trim()); } };
    const jarStr = () => [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
    addCookies(headers.cookie);

    let upstream;
    try {
      for (let hop = 0; ; hop++) {
        const hh = { ...headers }; if (jar.size) hh.cookie = jarStr();
        upstream = await fetch(url.href, { method, headers: hh, body, redirect: 'manual' });
        const setCookies = upstream.headers.getSetCookie ? upstream.headers.getSetCookie() : (upstream.headers.getAll ? upstream.headers.getAll('set-cookie') : []);
        for (const c of setCookies) addCookies(c.split(';')[0]);
        const loc = upstream.headers.get('location');
        if (upstream.status >= 300 && upstream.status < 400 && loc && hop < 10) {
          const next = new URL(loc, url);
          if (!allowed(next.hostname)) return fail(502, 'redirect_not_allowed', `Redirected to ${next.hostname}, which is not on the allowlist`, { location: next.href });
          if (upstream.status === 303 || ((upstream.status === 301 || upstream.status === 302) && method === 'POST')) { method = 'GET'; body = undefined; }
          url = next;
          continue;
        }
        break;
      }
    } catch (e) {
      return fail(502, 'upstream_failed', `${url.hostname}: ${e.message}`);
    }

    const out = new Headers({ ...cors, 'x-proxy-final-url': url.href, 'x-proxy-set-cookie': jarStr(), 'cache-control': 'no-store' });
    for (const k of PASS_RESPONSE) { const v = upstream.headers.get(k); if (v) out.set(k, v); }
    if (upstream.headers.get('content-encoding')) out.delete('content-length');
    const dl = u.searchParams.get('dl');
    if (dl) {
      const safe = dl.replace(/[\r\n"\\/]+/g, '_').slice(0, 180) || 'download';
      out.set('content-disposition', `attachment; filename="${safe.replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(safe)}`);
    }
    return new Response(method === 'HEAD' ? null : upstream.body, { status: upstream.status, headers: out });
  },
};
