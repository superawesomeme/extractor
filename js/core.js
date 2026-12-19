/**
 * Media Extractor — Shared Core Runtime (ES Module)
 * =================================================
 * Zero-dependency core shared by js/detector.js, js/processor.js, js/ui.js,
 * js/app.js, and js/adapters/*.js. Safe to import in Node.js (no top-level
 * DOM/window/location reads).
 */

const APP_VERSION = '1.0.0';
const CONFIG = {
  ffmpeg: {
    /* LIBRARY DECISION: ffmpeg.wasm comes from a CDN, loaded lazily (local copy optional).
       - Size: ffmpeg-core.wasm is ~32 MB. Inlining it as base64 would make this
         file ~43 MB and block first paint for a feature many sessions never use.
       - We load it only when a job needs muxing/conversion, keep it in Cache
         Storage, and look for ./vendor/ffmpeg/ first so offline/air-gapped use works.
       - Single-threaded core (@ffmpeg/core, not core-mt): it needs NO
         SharedArrayBuffer, so NO COOP/COEP headers. The jobs here are stream
         copies (-c copy) and LAME MP3 encoding, which are single-threaded anyway.
         core-mt would require cross-origin isolation, which breaks cross-origin
         thumbnails without CORP headers and the bookmarklet/popup flow.
       - We do NOT use the @ffmpeg/ffmpeg wrapper: it spawns an ES-module worker
         from its own URL, and browsers refuse cross-origin worker scripts. A
         ~55-line equivalent worker lives in js/processor.js and is started from
         a Blob URL, which is same-origin by construction.
       - Multi-CDN fallback: tries ./vendor/ffmpeg/ first, then jsDelivr, then unpkg. */
    version: '0.12.10',
    cdnBase: 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/',
    cdnFallbacks: ['https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd/'],
    localBase: './vendor/ffmpeg/',
    wasmBytes: 32232419,              // uncompressed size, for progress when the CDN gzips
    cacheName: 'mx-ffmpeg-core-0.12.10',
  },
  streamThresholdBytes: 512 * 1024 * 1024, // above this, plain downloads stream to disk through the proxy instead of RAM
  chunkBytes: 10 * 1024 * 1024,            // googlevideo throttles un-ranged reads; fetch in 10 MiB slices
  requestTimeoutMs: 25000,
  desktopUA: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
};
const NAV_HEADERS = {
  'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
  'Sec-Fetch-Dest': 'document',
  'Sec-Fetch-Mode': 'navigate',
  'Sec-Fetch-Site': 'none',
  'Sec-Fetch-User': '?1',
  'Upgrade-Insecure-Requests': '1',
};

/* ===========================================================================
   §1 UTILITIES
   =========================================================================== */
const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

/** Tiny DOM builder. Text is always set via textContent, never innerHTML. */
function h(tag, props, ...kids) {
  const el = document.createElement(tag);
  if (props) for (const [k, v] of Object.entries(props)) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'text') el.textContent = v;
    else if (k === 'style' && typeof v === 'object') { for (const [sk, sv] of Object.entries(v)) el.style.setProperty(sk, sv); }
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (typeof v === 'boolean' || (k in el && typeof v !== 'string')) el[k] = v;
    else el.setAttribute(k, v);
  }
  for (const kid of kids.flat(Infinity)) if (kid != null && kid !== false) el.append(kid instanceof Node ? kid : String(kid));
  return el;
}
/** Inline icon from our own constant markup (never from remote data). */
function icon(name) {
  const t = document.createElement('template');
  t.innerHTML = ICONS[name] || '';
  return t.content.firstElementChild || document.createTextNode('');
}
const ICONS = {
  check: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5 10 17l9-10"/></svg>',
  x: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M7 7l10 10M17 7 7 17"/></svg>',
  minus: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round"><path d="M7 12h10"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 4.5v15a1 1 0 0 0 1.5.86l12.5-7.5a1 1 0 0 0 0-1.72L8.5 3.64A1 1 0 0 0 7 4.5z"/></svg>',
  video: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="13" height="14" rx="2.5"/><path d="m16 10 5-3v10l-5-3"/></svg>',
  audio: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l11-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="17" cy="16" r="3"/></svg>',
  image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="3"/><circle cx="9" cy="9" r="2"/><path d="m21 15-5-5L5 21"/></svg>',
  download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5M5 20h14"/></svg>',
  merge: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M6 3v6a6 6 0 0 0 6 6h0a6 6 0 0 1 6 6M18 3v6a6 6 0 0 1-3 5.2"/><path d="M12 21v-6"/></svg>',
  warn: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3 2 20h20L12 3z"/><path d="M12 10v4M12 17h.01"/></svg>',
  info: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 11v5M12 8h.01"/></svg>',
  alert: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v6M12 16.5h.01"/></svg>',
  link: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/></svg>',
  external: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>',
  zip: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 3h10l4 4v14H5z"/><path d="M10 3v2h2v2h-2v2h2v2h-2v2"/></svg>',
  refresh: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/></svg>',
  back: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 6l-6 6 6 6"/></svg>',
  settings: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M12 2v3M12 19v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M2 12h3M19 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>',
  doc: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6H8z"/><path d="M14 3v6h6"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11m0 0-4.5-4.5M12 15l4.5-4.5"/></svg>',
};

const fmt = {
  bytes(n) {
    if (!(n > 0)) return '';
    const u = ['B', 'KB', 'MB', 'GB']; let i = 0;
    while (n >= 1024 && i < u.length - 1) { n /= 1024; i++; }
    return `${n.toFixed(i && n < 10 ? 1 : 0)} ${u[i]}`;
  },
  duration(s) {
    if (!(s > 0)) return '';
    s = Math.round(s);
    const hh = Math.floor(s / 3600), mm = Math.floor((s % 3600) / 60), ss = s % 60;
    return (hh ? `${hh}:${String(mm).padStart(2, '0')}` : `${mm}`) + ':' + String(ss).padStart(2, '0');
  },
  kbps(bps) { return bps > 0 ? `${Math.round(bps / 1000)} kbps` : ''; },
  pct(p) { return `${Math.round(Math.max(0, Math.min(1, p)) * 100)}%`; },
};
const clamp01 = (x) => Math.max(0, Math.min(1, x || 0));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const uniqBy = (arr, key) => { const seen = new Set(); return arr.filter((x) => { const k = typeof key === 'function' ? key(x) : x[key]; if (seen.has(k)) return false; seen.add(k); return true; }); };

function sanitizeFilename(s, max = 90) {
  return String(s || '').normalize('NFKC')
    .replace(/[\u0000-\u001f\u007f<>:"/\\|?*#%{}^~[\]`]+/g, ' ')
    .replace(/https?\S+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max).replace(/[ .]+$/, '') || 'media';
}
function extFromURL(u) {
  try { const m = new URL(u).pathname.match(/\.([a-z0-9]{2,5})$/i); return m ? m[1].toLowerCase() : ''; } catch { return ''; }
}
function isHttpURL(u) { try { return /^https?:$/.test(new URL(u).protocol); } catch { return false; } }
function hostOf(u) { try { return new URL(u, typeof location !== 'undefined' ? location.href : 'http://localhost/').host; } catch { return ''; } }
function b64url(str) {
  const bytes = new TextEncoder().encode(str); let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function cookieValue(cookieHeader, name) {
  const m = String(cookieHeader || '').match(new RegExp('(?:^|;\\s*)' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '=([^;]*)'));
  return m ? m[1] : '';
}
function anySignal(signals) {
  const list = signals.filter(Boolean);
  if (AbortSignal.any) return AbortSignal.any(list);
  const c = new AbortController();
  for (const s of list) { if (s.aborted) { c.abort(s.reason); break; } s.addEventListener('abort', () => c.abort(s.reason), { once: true }); }
  return c.signal;
}
function timeoutSignal(ms) {
  if (AbortSignal.timeout) return AbortSignal.timeout(ms);
  const c = new AbortController(); setTimeout(() => c.abort(new DOMException('Timeout', 'TimeoutError')), ms); return c.signal;
}
function abortError() { return new DOMException('Cancelled', 'AbortError'); }
const isAbort = (e) => e && (e.name === 'AbortError');

/* ---- Scraping helpers: platforms embed their state as JSON inside HTML ---- */

/** Return the balanced {...} or [...] substring that starts at `start`. String-aware. */
function extractBalanced(text, start) {
  if (start < 0 || start >= text.length) return null;
  let depth = 0, inStr = false, esc = false;
  for (let i = start; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inStr) {
      if (esc) esc = false;
      else if (c === 92 /* \ */) esc = true;
      else if (c === 34 /* " */) inStr = false;
      continue;
    }
    if (c === 34) inStr = true;
    else if (c === 123 || c === 91) depth++;
    else if (c === 125 || c === 93) { depth--; if (depth === 0) return text.slice(start, i + 1); }
  }
  return null;
}
/** Parse the first JSON object/array that follows `marker`. */
function jsonAfter(text, marker, from = 0) {
  const i = text.indexOf(marker, from);
  if (i < 0) return null;
  const rel = text.slice(i + marker.length, i + marker.length + 4000).search(/[{[]/);
  if (rel < 0) return null;
  const raw = extractBalanced(text, i + marker.length + rel);
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}
/** Every JSON <script> body in a page (Meta's data-sjs blobs, TikTok/YouTube state, JSON-LD). */
function scriptJSON(html) {
  const out = [];
  for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const attrs = m[1]; const body = m[2].trim();
    if (!body || (body[0] !== '{' && body[0] !== '[')) continue;
    if (!/application\/(?:ld\+)?json|data-sjs/i.test(attrs)) continue;
    try { out.push({ attrs, data: JSON.parse(body) }); } catch { /* not JSON */ }
  }
  return out;
}
/** Depth-first search through parsed JSON for the first node matching `pred`. */
function deepFind(root, pred, limit = 600000) {
  const stack = [root]; let n = 0;
  while (stack.length && n++ < limit) {
    const v = stack.pop();
    if (!v || typeof v !== 'object') continue;
    try { if (pred(v)) return v; } catch { /* keep looking */ }
    if (Array.isArray(v)) { for (let i = v.length - 1; i >= 0; i--) stack.push(v[i]); }
    else { const ks = Object.keys(v); for (let i = ks.length - 1; i >= 0; i--) stack.push(v[ks[i]]); }
  }
  return null;
}
function deepFindIn(blobs, pred) {
  for (const b of blobs) { const r = deepFind(b.data ?? b, pred); if (r) return r; }
  return null;
}
/** All JSON-escaped string values of "key":"..." in raw text, with their offsets. */
function jsonStrings(text, key) {
  const re = new RegExp('"' + key + '"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")', 'g');
  const out = [];
  for (const m of text.matchAll(re)) { try { out.push({ value: JSON.parse(m[1]), index: m.index }); } catch { /* skip */ } }
  return out;
}
function nearest(list, idx) {
  if (!list.length) return null;
  if (idx == null || idx < 0) return list[0];
  return list.reduce((a, b) => (Math.abs(b.index - idx) < Math.abs(a.index - idx) ? b : a));
}
const parseDoc = (html) => (typeof DOMParser !== 'undefined' ? new DOMParser().parseFromString(html, 'text/html') : { title: '', querySelector: () => null, querySelectorAll: () => [] }); // inert: scripts never run
function metaOf(doc) {
  const g = (n) => doc.querySelector(`meta[property="${n}"],meta[name="${n}"]`)?.getAttribute('content') || '';
  return {
    title: g('og:title') || g('twitter:title') || doc.title || '',
    description: g('og:description') || g('twitter:description') || g('description'),
    image: g('og:image') || g('og:image:url') || g('twitter:image'),
    video: g('og:video:secure_url') || g('og:video:url') || g('og:video') || g('twitter:player:stream'),
    width: +g('og:video:width') || +g('og:image:width') || 0,
    height: +g('og:video:height') || +g('og:image:height') || 0,
    url: g('og:url'),
  };
}
const firstLine = (s, n = 110) => { const t = String(s || '').split('\n').map((x) => x.trim()).find(Boolean) || ''; return t.length > n ? t.slice(0, n - 1) + '…' : t; };

const MIME = {
  mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime', '3gp': 'video/3gpp',
  m4a: 'audio/mp4', mp3: 'audio/mpeg', opus: 'audio/ogg', ogg: 'audio/ogg', wav: 'audio/wav', aac: 'audio/aac', flac: 'audio/flac',
  jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', avif: 'image/avif', zip: 'application/zip',
};
function extFromMime(mime) {
  const m = String(mime || '').split(';')[0].trim().toLowerCase();
  if (!m || m === 'application/octet-stream') return '';
  if (m === 'image/jpeg') return 'jpg';
  if (m === 'audio/mpeg') return 'mp3';
  if (m === 'audio/mp4') return 'm4a';
  return Object.keys(MIME).find((k) => MIME[k] === m) || '';
}
function codecName(c) {
  c = String(c || '').toLowerCase();
  if (!c) return '';
  if (/^(avc|h264)/.test(c)) return 'H.264';
  if (/^(hev|hvc|h265|bytevc1)/.test(c)) return 'HEVC';
  if (/^(vp0?9)/.test(c)) return 'VP9';
  if (/^vp0?8/.test(c)) return 'VP8';
  if (/^av01|^av1/.test(c)) return 'AV1';
  if (/^(mp4a|aac)/.test(c)) return 'AAC';
  if (/^opus/.test(c)) return 'Opus';
  if (/^vorbis/.test(c)) return 'Vorbis';
  if (/^mp3/.test(c)) return 'MP3';
  if (c === '?') return '';
  return c.split('.')[0].toUpperCase();
}
function parseMime(mt = '') {
  const [type, rest = ''] = String(mt).split(';');
  const [major = '', minor = ''] = type.trim().toLowerCase().split('/');
  const codecs = (rest.match(/codecs="([^"]+)"/)?.[1] || '').split(',').map((s) => s.trim()).filter(Boolean);
  let vcodec = '', acodec = '';
  for (const c of codecs) { if (/^(mp4a|opus|vorbis|ac-3|ec-3|flac|mp3)/i.test(c)) acodec = c; else vcodec = c; }
  if (major === 'audio') vcodec = '';
  return { major, container: minor === '3gpp' ? '3gp' : minor, vcodec, acodec };
}

/* ===========================================================================
   §2 ERRORS: every failure carries a code, a human message and recovery hints
   =========================================================================== */
const ERROR_RANK = { PRIVATE: 9, AGE_RESTRICTED: 9, LOGIN_REQUIRED: 8, NOT_FOUND: 8, RATE_LIMITED: 7, NO_MEDIA: 6, UNSUPPORTED_URL: 6, CORS_BLOCKED: 5, HTTP: 4, PARSE_FAILED: 4, NETWORK: 2, PROXY_REQUIRED: 1 };
const ERROR_TITLES = {
  PROXY_REQUIRED: 'This platform needs the proxy', NOT_FOUND: 'Post not found', PRIVATE: 'This post is private',
  AGE_RESTRICTED: 'Age-restricted content', LOGIN_REQUIRED: 'Login required', RATE_LIMITED: 'The platform is limiting requests',
  NO_MEDIA: 'No downloadable media', UNSUPPORTED_URL: 'Link not supported', PARSE_FAILED: "Couldn't read the platform's response",
  NETWORK: 'Network problem', CORS_BLOCKED: 'The browser blocked the file', HTTP: 'The media server refused the request', FFMPEG: 'Processing failed',
};
class ExtractError extends Error {
  constructor(code, message, opts = {}) {
    super(message);
    this.name = 'ExtractError';
    this.code = code;
    this.hints = opts.hints || [];
    this.actions = opts.actions || [];
    this.openUrl = opts.openUrl || '';
    this.attempts = opts.attempts || [];
  }
  get rank() { return ERROR_RANK[this.code] ?? 3; }
}
const HINTS = {
  proxy: 'Start the bundled proxy with "node proxy/server.mjs" and open http://localhost:8787, or set a proxy URL in Settings.',
  paste: 'Without a proxy: open the post in your own browser, use the "Copy page data" bookmarklet (or view-source), and paste it into "Paste the page source" below.',
  ytdlp: 'For the hardest cases, install yt-dlp on the proxy machine. The proxy detects it and the app uses it as a last-resort extractor.',
  public: 'Check that the post opens in a private/incognito window. Logged-out extraction only works for public posts.',
  wait: 'Wait a few minutes before retrying. Platforms throttle many anonymous requests from one IP address.',
};

/* ===========================================================================
   §3 SETTINGS
   =========================================================================== */
const Settings = {
  key: 'mx.settings.v1',
  data: { proxy: '', ffmpegBase: '' },
  load() { try { Object.assign(this.data, JSON.parse(localStorage.getItem(this.key) || '{}')); } catch { /* private mode */ } return this.data; },
  save() { try { localStorage.setItem(this.key, JSON.stringify(this.data)); } catch { /* ignore */ } },
};

/* ===========================================================================
   §4 NET: one place that decides how a request travels.
     direct: browser fetch straight to the platform. Works only where the
             server sends Access-Control-Allow-Origin (X syndication, oEmbed,
             many CDNs). Forbidden headers (User-Agent, Cookie, Referer) are
             dropped by the browser.
     proxy:  GET|POST {proxy}?url=<target>&h=<base64url JSON headers>[&dl=<filename>]
             The proxy (proxy/server.mjs or proxy/worker.js) follows redirects,
             applies the headers, and returns the body with CORS headers plus:
               x-proxy-final-url   URL after redirects
               x-proxy-set-cookie  "name=value; ..." collected from Set-Cookie
               x-proxy-error       present when the proxy itself failed
             Headers travel in the query string so cross-origin GETs stay
             "simple" requests (no CORS preflight).
     auto:   try direct, fall back to proxy if the browser blocks it.
   =========================================================================== */
const Net = {
  proxy: { ok: false, base: '', template: false, ytdlp: false, sameOrigin: false, label: 'Direct mode', checked: false },

  async configure(setting) {
    const candidates = [];
    if (setting) candidates.push(setting.trim());
    else if (typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) candidates.push(new URL('proxy', location.href).href);
    let found = { ok: false, base: '', template: false, ytdlp: false, sameOrigin: false, label: 'Direct mode', checked: true };
    for (const c of candidates) {
      if (c.includes('{url}')) { found = { ...found, ok: true, base: c, template: true, label: `${hostOf(c)} (template)` }; break; }
      const base = c.replace(/\/+$/, '');
      try {
        const r = await fetch(base + '/health', { signal: timeoutSignal(4000), cache: 'no-store' });
        const j = r.ok ? await r.json() : null;
        if (j && j.ok) {
          const hasLoc = typeof location !== 'undefined';
          const sameOrigin = hasLoc && new URL(base, location.href).origin === location.origin;
          found = { ok: true, base, template: false, ytdlp: !!j.ytdlp, checked: true,
            sameOrigin,
            label: sameOrigin ? 'Proxy connected' : `Proxy: ${hostOf(base)}` };
          break;
        }
      } catch { /* not reachable */ }
      if (setting) found.label = 'Proxy unreachable';
    }
    this.proxy = found;
    return found;
  },

  proxify(url, { headers, download } = {}) {
    if (!this.proxy.ok) return null;
    if (this.proxy.template) return this.proxy.base.replace('{url}', encodeURIComponent(url));
    const p = new URLSearchParams({ url });
    if (headers && Object.keys(headers).length) p.set('h', b64url(JSON.stringify(headers)));
    if (download) p.set('dl', download);
    return `${this.proxy.base}?${p}`;
  },

  /** URL usable in <img>/<video> or a link. Proxied when needed and available. */
  mediaURL(stream, { download } = {}) {
    if (!stream?.url) return '';
    const needsProxy = stream.via === 'proxy' || (stream.headers && Object.keys(stream.headers).length);
    if (this.proxy.ok && (needsProxy || download)) return this.proxify(stream.url, { headers: stream.headers, download }) || stream.url;
    return stream.url;
  },

  /** Text/JSON request through the chosen transport. Never throws for HTTP status codes. */
  async request(url, opts = {}) {
    const { method = 'GET', headers = {}, body, via = 'auto', type = 'text', signal, timeout = CONFIG.requestTimeoutMs } = opts;
    const modes = via === 'direct' ? ['direct'] : via === 'proxy' ? ['proxy'] : ['direct', 'proxy'];
    let lastErr = null;
    for (const mode of modes) {
      if (mode === 'proxy' && !this.proxy.ok) {
        lastErr = lastErr || new ExtractError('PROXY_REQUIRED', 'This request needs the proxy (the platform sends no CORS headers).', { hints: [HINTS.proxy, HINTS.paste], actions: ['settings', 'paste'] });
        continue;
      }
      const sig = anySignal([signal, timeoutSignal(timeout)]);
      try {
        let res;
        if (mode === 'direct') {
          const safe = {}; // only CORS-safelisted request headers survive a "simple" request
          for (const [k, v] of Object.entries(headers)) if (/^(accept|accept-language|content-language)$/i.test(k)) safe[k] = v;
          res = await fetch(url, { method, headers: safe, body, signal: sig, credentials: 'omit', referrerPolicy: 'no-referrer', cache: 'no-store' });
        } else {
          const target = this.proxify(url, { headers });
          res = await fetch(target, { method, body, signal: sig, cache: 'no-store', headers: body != null ? { 'content-type': 'text/plain;charset=UTF-8' } : undefined });
          if (res.headers.get('x-proxy-error')) {
            const j = await res.json().catch(() => ({}));
            throw new ExtractError(res.status === 403 ? 'UNSUPPORTED_URL' : 'NETWORK', `Proxy: ${j.message || j.error || 'HTTP ' + res.status}`);
          }
        }
        const out = {
          mode, status: res.status, ok: res.ok, headers: res.headers,
          finalUrl: (mode === 'proxy' && res.headers.get('x-proxy-final-url')) || res.url || url,
          cookies: mode === 'proxy' ? (res.headers.get('x-proxy-set-cookie') || '') : '',
          data: null,
        };
        if (type === 'json') { const t = await res.text(); try { out.data = JSON.parse(t); } catch { out.data = null; out.text = t; } }
        else if (type !== 'none') out.data = await res.text();
        return out;
      } catch (e) {
        if (signal?.aborted) throw abortError();
        if (e instanceof ExtractError) lastErr = e;
        else if (e?.name === 'TimeoutError') lastErr = new ExtractError('NETWORK', `Request timed out (${mode})`);
        else lastErr = new ExtractError(mode === 'direct' ? 'PROXY_REQUIRED' : 'NETWORK',
          mode === 'direct' ? 'The browser blocked a direct request (no CORS headers) or the network is down.' : `Couldn't reach the proxy: ${e.message}`,
          mode === 'direct' ? { hints: [HINTS.proxy, HINTS.paste], actions: ['settings', 'paste'] } : { hints: ['Check that the proxy is still running.'], actions: ['settings'] });
      }
    }
    throw lastErr;
  },

  /** Download a media stream into memory with progress. Tries the transports the stream allows. */
  async fetchBinary(stream, { onProgress = () => {}, signal } = {}) {
    let modes = stream.via === 'direct' ? ['direct'] : stream.via === 'proxy' ? ['proxy'] : ['direct', 'proxy'];
    if (!this.proxy.ok) modes = ['direct']; // last resort: maybe the CDN allows CORS after all
    let lastErr = null;
    for (const mode of modes) {
      try {
        if (mode === 'proxy' && stream.chunked && !this.proxy.template) return await this._fetchChunked(stream, onProgress, signal);
        const url = mode === 'direct' ? stream.url : this.proxify(stream.url, { headers: stream.headers });
        const res = await fetch(url, { signal, credentials: 'omit', referrerPolicy: 'no-referrer' });
        if (res.headers.get('x-proxy-error')) throw await this._proxyError(res, stream);
        if (!res.ok) throw new ExtractError('HTTP', `The media server answered HTTP ${res.status}.`, { hints: res.status === 403 ? ['Media links expire after a while. Analyse the link again to get fresh ones.'] : [] });
        const total = +res.headers.get('content-length') || stream.size || 0;
        const data = await readAll(res, total, onProgress, signal);
        return { data, mime: res.headers.get('content-type') || '', mode };
      } catch (e) {
        if (signal?.aborted || isAbort(e)) throw abortError();
        lastErr = e instanceof ExtractError ? e : new ExtractError('CORS_BLOCKED',
          mode === 'direct' ? "This file's server doesn't allow the browser to read it directly." : `Download through the proxy failed: ${e.message}`,
          { hints: mode === 'direct' ? [HINTS.proxy, 'You can still open the file in a new tab and save it from there.'] : [], actions: ['open', 'settings'], openUrl: stream.url });
      }
    }
    throw lastErr;
  },

  /** Turn a proxy-side failure (x-proxy-error) into an actionable error. */
  async _proxyError(res, stream) {
    const j = await res.json().catch(() => ({}));
    if (j.error === 'host_not_allowed' || j.error === 'redirect_not_allowed') {
      const host = j.host || hostOf(j.location || stream.url);
      return new ExtractError('CORS_BLOCKED', `The proxy won't fetch from ${host}: it only contacts the supported platforms' hosts.`, {
        hints: [`To allow it, restart the proxy with: node proxy/server.mjs --allow ${host}`, 'Or open the file in a new tab and save it from there.'], actions: ['open'], openUrl: stream.url });
    }
    return new ExtractError('NETWORK', `Proxy: ${j.message || j.error || 'HTTP ' + res.status}`);
  },

  async _fetchChunked(stream, onProgress, signal) {
    const CH = CONFIG.chunkBytes; const parts = [];
    let total = stream.size || 0, got = 0, start = 0, mime = '';
    for (let guard = 0; guard < 20000; guard++) {
      const end = (total ? Math.min(start + CH, total) : start + CH) - 1;
      const url = this.proxify(stream.url, { headers: { ...(stream.headers || {}), Range: `bytes=${start}-${end}` } });
      const res = await fetch(url, { signal });
      if (res.headers.get('x-proxy-error')) throw await this._proxyError(res, stream);
      if (res.status === 416 && start > 0) break;
      if (!res.ok) throw new ExtractError('HTTP', `The media server answered HTTP ${res.status}.`, { hints: ['Media links expire after a while. Analyse the link again to get fresh ones.'] });
      mime ||= res.headers.get('content-type') || '';
      const cr = res.headers.get('content-range');
      if (cr) { const t = +cr.split('/')[1]; if (t > 0) total = t; }
      else if (res.status === 200) { // range ignored: this response is the whole file
        const data = await readAll(res, +res.headers.get('content-length') || total, onProgress, signal);
        return { data, mime, mode: 'proxy' };
      }
      const base = got;
      const buf = await readAll(res, 0, (_r, g) => onProgress(total ? clamp01((base + g) / total) : NaN, base + g, total), signal);
      parts.push(buf); got += buf.length; start += buf.length;
      if (!buf.length || (total && start >= total)) break;
    }
    return { data: concatBytes(parts, got), mime, mode: 'proxy' };
  },
};

async function readAll(res, total, onProgress = () => {}, signal) {
  if (!res.body || !res.body.getReader) {
    const b = new Uint8Array(await res.arrayBuffer()); onProgress(1, b.length, b.length); return b;
  }
  const reader = res.body.getReader(); const chunks = []; let got = 0;
  const onAbort = () => reader.cancel().catch(() => {});
  signal?.addEventListener('abort', onAbort, { once: true });
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      chunks.push(value); got += value.length;
      onProgress(total ? Math.min(got / total, 0.999) : NaN, got, total);
    }
  } finally { signal?.removeEventListener('abort', onAbort); }
  if (signal?.aborted) throw abortError();
  onProgress(1, got, got);
  return concatBytes(chunks, got);
}
function concatBytes(chunks, total) {
  if (chunks.length === 1) return chunks[0];
  const out = new Uint8Array(total); let o = 0;
  for (const c of chunks) { out.set(c, o); o += c.length; }
  return out;
}

/* ===========================================================================
   §5 PROCESSING — lives in lib/zip.js and js/processor.js.
   =========================================================================== */

/* ===========================================================================
   §6 MEDIA MODEL
   Result  { platform, id, url, title, author, caption, thumbnail, duration,
             items[], covers[], notes[], partial, strategy, source }
   Item    { type: video|image|audio|gif, thumbnail, width, height, duration, streams[] }
   Stream  { kind: muxed|video|audio|image, url, container, vcodec, acodec,
             width, height, fps, bitrate, size, label, note, headers,
             via: direct|proxy|auto, chunked, watermark }
   =========================================================================== */
let _uid = 0;
function S(o) {
  const s = { id: 's' + (++_uid), kind: 'muxed', via: 'auto', headers: null, label: '', note: '', ...o };
  s.container = String(s.container || extFromURL(s.url) || (s.kind === 'image' ? 'jpg' : s.kind === 'audio' ? 'm4a' : 'mp4')).toLowerCase();
  if (s.container === 'jpeg') s.container = 'jpg';
  if (s.container === 'quicktime') s.container = 'mov';
  return s;
}
const Item = (o) => ({ id: 'i' + (++_uid), type: 'video', streams: [], thumbnail: '', ...o });
const Result = (o) => ({ title: '', author: '', caption: '', thumbnail: '', duration: 0, items: [], covers: [], notes: [], partial: false, ...o });

/**
 * Run an adapter's strategies in order until one yields media.
 * strategy: { label, needs: 'none'|'proxy'|'ytdlp', run(match, ctx) → Result }
 * Metadata-only results (title/thumbnail, no items) are kept and merged in.
 */
async function runStrategies(adapter, strategies, match, ctx) {
  const attempts = []; const errors = []; let partial = null;
  for (const st of strategies) {
    if (st.needs === 'proxy' && !Net.proxy.ok) { attempts.push({ label: st.label, status: 'skip', detail: 'needs proxy' }); ctx.step(st.label, 'skip', 'needs the proxy'); errors.push(new ExtractError('PROXY_REQUIRED', `${st.label} needs the proxy.`)); continue; }
    if (st.needs === 'ytdlp' && !(Net.proxy.ok && Net.proxy.ytdlp)) continue;
    const handle = ctx.step(st.label, 'run');
    try {
      const r = await st.run(match, ctx);
      if (r && r.items && r.items.length) {
        const res = partial ? mergeMeta(r, partial) : r;
        res.strategy = st.label; res.attempts = [...attempts, { label: st.label, status: 'ok' }];
        handle('ok', `${r.items.length} item${r.items.length > 1 ? 's' : ''}`);
        return res;
      }
      if (r && (r.title || r.thumbnail)) partial = partial ? mergeMeta(partial, r) : r;
      attempts.push({ label: st.label, status: 'meta', detail: 'metadata only' });
      handle('ok', 'metadata only');
    } catch (e) {
      if (ctx.signal.aborted || isAbort(e)) throw abortError();
      const err = e instanceof ExtractError ? e : new ExtractError('PARSE_FAILED', e.message || String(e));
      errors.push(err); attempts.push({ label: st.label, status: 'fail', detail: `${err.code}: ${err.message}` });
      handle('fail', err.message);
      if (err.fatal) break;
    }
  }
  const best = errors.slice().sort((a, b) => b.rank - a.rank)[0];
  if (partial) {
    partial.partial = true; partial.attempts = attempts;
    partial.partialReason = best && best.code !== 'PROXY_REQUIRED' ? best : null;
    return partial;
  }
  const err = best || new ExtractError('NO_MEDIA', 'No strategy produced media.');
  if (err.code === 'PROXY_REQUIRED') { err.message = `${adapter.name} doesn't allow browsers to read its pages directly, so this link needs the proxy.`; err.hints = [HINTS.proxy, HINTS.paste]; err.actions = ['settings', 'paste']; }
  if (!err.actions.length) err.actions = Net.proxy.ok ? ['retry', 'paste'] : ['settings', 'paste'];
  if (err.code === 'PARSE_FAILED' && !err.hints.length) err.hints = [`${adapter.name} may have changed its page format. js/adapters/${adapter.id}.js is the only file to update.`, Net.proxy.ytdlp ? '' : HINTS.ytdlp].filter(Boolean);
  err.attempts = attempts;
  throw err;
}
function mergeMeta(primary, extra) {
  const out = { ...primary };
  for (const k of ['title', 'author', 'caption', 'thumbnail', 'duration']) if (!out[k] && extra[k]) out[k] = extra[k];
  out.covers = [...(primary.covers || []), ...(extra.covers || [])];
  out.notes = [...(primary.notes || []), ...(extra.notes || [])];
  return out;
}
/** Generic last-resort strategy: yt-dlp running next to the local proxy. */
const Strategies = {
  ytdlp() {
    return {
      label: 'yt-dlp bridge (on the proxy machine)', needs: 'ytdlp',
      async run(m, ctx) {
        const r = await fetch(`${Net.proxy.base}/ytdlp?url=${encodeURIComponent(m.url)}`, { signal: ctx.signal });
        const j = await r.json().catch(() => null);
        if (!r.ok || !j) throw new ExtractError('PARSE_FAILED', `yt-dlp: ${j?.message || 'HTTP ' + r.status}`);
        return mapYtdlp(j, m);
      },
    };
  },
};
function mapYtdlp(info, m) {
  const cookieHeader = (c) => String(c || '').split(/;\s*/).filter((p) => /^[^=]+=/.test(p) && !/^(domain|path|expires|max-age|samesite|secure|httponly)=/i.test(p)).join('; ');
  const entries = info._type === 'playlist' ? (info.entries || []) : [info];
  const items = entries.map((e) => {
    const fmts = e.formats || (e.url ? [e] : []);
    const streams = fmts.filter((f) => f.url && /^https?$/.test(f.protocol || 'https')).map((f) => {
      const hasV = f.vcodec && f.vcodec !== 'none'; const hasA = f.acodec && f.acodec !== 'none';
      const img = /^(jpe?g|png|webp)$/.test(f.ext || '');
      const kind = img ? 'image' : hasV && hasA ? 'muxed' : hasV ? 'video' : hasA ? 'audio' : f.vcodec === 'none' ? 'audio' : 'muxed';
      const headers = { ...(f.http_headers || {}) }; const ck = cookieHeader(f.cookies); if (ck) headers.Cookie = ck;
      return S({ kind, url: f.url, container: f.ext, vcodec: hasV ? f.vcodec : '', acodec: hasA ? f.acodec : '', width: f.width, height: f.height, fps: f.fps,
        bitrate: (f.tbr || f.abr || 0) * 1000, size: f.filesize || f.filesize_approx || 0, label: f.format_note || '', headers, via: 'proxy', chunked: /googlevideo\.com/.test(f.url) });
    });
    const type = streams.some((s) => s.kind === 'muxed' || s.kind === 'video') ? 'video' : streams.some((s) => s.kind === 'image') ? 'image' : 'audio';
    return Item({ type, streams, thumbnail: e.thumbnail, duration: e.duration, width: e.width, height: e.height });
  }).filter((it) => it.streams.length);
  return Result({ platform: m.platform, id: m.id, url: m.url, title: info.title || firstLine(info.description), author: info.uploader || info.channel || '',
    caption: info.description || '', thumbnail: info.thumbnail || items[0]?.thumbnail || '', duration: info.duration || 0, items, notes: ['Extracted by yt-dlp on the proxy machine.'] });
}

const CL = (ext) => ({ mp4: 'MP4', webm: 'WebM', mkv: 'MKV', m4a: 'M4A', mp3: 'MP3', opus: 'Opus', ogg: 'OGG', mov: 'MOV', '3gp': '3GP', jpg: 'JPG', png: 'PNG', webp: 'WebP', gif: 'GIF', heic: 'HEIC', avif: 'AVIF', wav: 'WAV', flac: 'FLAC', aac: 'AAC', m4v: 'M4V', zip: 'ZIP' }[ext] || String(ext || '').toUpperCase());
const withExt = (name, ext) => `${String(name).replace(/\.(mp4|webm|mkv|m4a|mp3|jpg|png|webp|gif|zip)$/i, '')}.${ext}`;
function triggerDownload(href, filename) {
  const a = h('a', { href, download: filename || '', rel: 'noopener', style: { display: 'none' } });
  document.body.append(a); a.click(); setTimeout(() => a.remove(), 1000);
}

export {
  APP_VERSION, CONFIG, NAV_HEADERS,
  $, $$, h, icon, ICONS,
  fmt, clamp01, sleep, uniqBy, sanitizeFilename, extFromURL, isHttpURL, hostOf,
  b64url, cookieValue, anySignal, timeoutSignal, abortError, isAbort,
  extractBalanced, jsonAfter, scriptJSON, deepFind, deepFindIn, jsonStrings, nearest,
  parseDoc, metaOf, firstLine,
  MIME, extFromMime, codecName, parseMime, CL, withExt, triggerDownload,
  ERROR_RANK, ERROR_TITLES, ExtractError, HINTS,
  Settings, Net, readAll, concatBytes,
  S, Item, Result, runStrategies, mergeMeta, Strategies, mapYtdlp,
};
