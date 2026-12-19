/**
 * Unit, contract, proxy-parity, and static-security tests for modular adapters.
 * Zero external dependencies (Node 18+ built-in node:test and node:assert/strict).
 *
 *   node --test tests/adapters.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ALLOWED_SUFFIXES as serverAllowed, hostAllowed, server } from '../proxy/server.mjs';
import { ALLOWED_SUFFIXES as workerAllowed } from '../proxy/worker.js';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ADAPTERS_DIR = path.join(ROOT, 'adapters');

const ADAPTER_FILES = readdirSync(ADAPTERS_DIR)
  .filter((f) => f.endsWith('.js') && f !== 'shared.js')
  .sort();

const { createShared } = require(path.join(ADAPTERS_DIR, 'shared.js'));

function createMockCore(extra = {}) {
  const isHttpURL = (u) => {
    try { const p = new URL(u); return p.protocol === 'http:' || p.protocol === 'https:'; } catch { return false; }
  };
  const hostOf = (u) => { try { return new URL(u).hostname.toLowerCase(); } catch { return ''; } };
  const extFromURL = (u) => {
    try {
      const m = new URL(u).pathname.match(/\.([a-z0-9]{2,5})$/i);
      return m ? m[1].toLowerCase() : '';
    } catch { return ''; }
  };
  const uniqBy = (arr, fn) => {
    const seen = new Set();
    const key = typeof fn === 'function' ? fn : (x) => x?.[fn];
    return arr.filter((x) => { const k = key(x); if (seen.has(k)) return false; seen.add(k); return true; });
  };
  const firstLine = (s, n = 110) => {
    const t = String(s || '').split('\n').map((x) => x.trim()).find(Boolean) || '';
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
  };
  const parseMime = (m) => {
    const s = String(m || '');
    const container = (s.match(/\/([a-z0-9]+)/i)?.[1] || '').toLowerCase();
    const codecs = s.match(/codecs="([^"]+)"/i)?.[1]?.split(',').map((c) => c.trim()) || [];
    const vcodec = codecs.find((c) => /^(avc|av0?1|vp0?9|vp0?8|hev|hvc|h264|h265)/i.test(c)) || '';
    const acodec = codecs.find((c) => /^(mp4a|opus|vorbis|aac|mp3)/i.test(c)) || '';
    return { container: container === 'mp4' && !vcodec && acodec ? 'm4a' : container, vcodec, acodec };
  };
  function extractBalanced(text, start) {
    const open = text[start];
    const close = open === '{' ? '}' : open === '[' ? ']' : '';
    if (!close) return null;
    let depth = 0, str = false, esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (str) { if (esc) esc = false; else if (ch === '\\') esc = true; else if (ch === '"') str = false; continue; }
      if (ch === '"') str = true;
      else if (ch === open) depth++;
      else if (ch === close && --depth === 0) return text.slice(start, i + 1);
    }
    return null;
  }
  function jsonAfter(text, marker) {
    const i = text.indexOf(marker);
    if (i < 0) return null;
    const rel = text.slice(i + marker.length, i + marker.length + 4000).search(/[{[]/);
    if (rel < 0) return null;
    const raw = extractBalanced(text, i + marker.length + rel);
    if (!raw) return null;
    try { return JSON.parse(raw); } catch { return null; }
  }
  function scriptJSON(html) {
    const out = [];
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      const attrs = m[1]; const body = m[2].trim();
      if (!body || (body[0] !== '{' && body[0] !== '[')) continue;
      if (!/application\/(?:ld\+)?json|data-sjs/i.test(attrs)) continue;
      try { out.push({ attrs, data: JSON.parse(body) }); } catch { /* skip */ }
    }
    return out;
  }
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
  const deepFindIn = (blobs, pred) => {
    for (const b of blobs) { const r = deepFind(b.data ?? b, pred); if (r) return r; }
    return null;
  };
  const jsonStrings = (text, key) => {
    const re = new RegExp('"' + key + '"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")', 'g');
    const out = [];
    for (const m of text.matchAll(re)) { try { out.push({ value: JSON.parse(m[1]), index: m.index }); } catch { /* skip */ } }
    return out;
  };
  const nearest = (list, idx) => (!list.length ? null : (idx == null || idx < 0) ? list[0] : list.reduce((a, b) => (Math.abs(b.index - idx) < Math.abs(a.index - idx) ? b : a)));
  const cookieValue = (str, name) => (String(str || '').match(new RegExp('(?:^|;\\s*)' + name + '=([^;]*)')) || [])[1] || '';

  class ExtractError extends Error {
    constructor(code, message, opts = {}) { super(message); this.code = code; Object.assign(this, opts); }
  }
  const S = (o) => ({ kind: 'muxed', container: extFromURL(o.url) || 'mp4', ...o });
  const Item = (o) => ({ id: o.id || 'i0', type: 'video', streams: [], ...o });
  const Result = (o) => ({ items: [], notes: [], ...o });

  const core = {
    CONFIG: { desktopUA: 'Mozilla/5.0 Test', chunkBytes: 10 * 1024 * 1024 },
    NAV_HEADERS: { Accept: 'text/html' },
    Net: { proxy: { ok: false, base: '', template: '' } },
    ExtractError,
    HINTS: { proxy: 'Start proxy', login: 'Login required' },
    Strategies: { ytdlp: () => ({ label: 'yt-dlp', needs: 'ytdlp', run: async () => null }) },
    S, Item, Result,
    runStrategies: async () => { throw new ExtractError('MOCK', 'not implemented'); },
    mergeMeta: (p, e) => ({ ...p, ...e, items: p.items?.length ? p.items : (e.items || []) }),
    $: () => null,
    $$: () => [],
    parseDoc: () => ({ title: '', querySelector: () => null, querySelectorAll: () => [] }),
    metaOf: () => ({ title: '', description: '', image: '', video: '', width: 0, height: 0, url: '' }),
    scriptJSON, jsonAfter, jsonStrings, nearest, deepFindIn, cookieValue,
    uniqBy, firstLine, isHttpURL, extFromURL, parseMime, hostOf,
    ...extra,
  };
  const shared = createShared(core);
  core.resolveViaProxy = shared.resolveViaProxy;
  core.MetaMedia = shared.MetaMedia;
  return core;
}

function loadAdapter(id, core = createMockCore()) {
  const mod = require(path.join(ADAPTERS_DIR, `${id}.js`));
  return { mod, adapter: mod.createAdapter(core) };
}

test('every adapter satisfies the modular metadata and interface contract', () => {
  const validLevels = new Set(['direct', 'proxy', 'auto']);
  const ids = new Set();
  for (const file of ADAPTER_FILES) {
    const mod = require(path.join(ADAPTERS_DIR, file));
    assert.equal(typeof mod.id, 'string', `${file}: missing id`);
    assert.ok(!ids.has(mod.id), `${file}: duplicate id ${mod.id}`);
    ids.add(mod.id);
    assert.ok(Array.isArray(mod.bareHosts), `${file}: bareHosts must be array`);
    assert.ok(Array.isArray(mod.proxyHosts), `${file}: proxyHosts must be array`);
    assert.equal(typeof mod.cors, 'object', `${file}: cors must be object`);
    assert.ok(validLevels.has(mod.cors.metadata), `${file}: invalid cors.metadata`);
    assert.ok(validLevels.has(mod.cors.media), `${file}: invalid cors.media`);
    assert.ok(validLevels.has(mod.cors.thumbs), `${file}: invalid cors.thumbs`);
    assert.ok(mod.cors.noProxyLabel === null || typeof mod.cors.noProxyLabel === 'string', `${file}: invalid cors.noProxyLabel`);
    assert.equal(typeof mod.createAdapter, 'function', `${file}: missing createAdapter`);

    const a = mod.createAdapter(createMockCore());
    assert.equal(a.id, mod.id);
    assert.equal(typeof a.name, 'string', `${file}: missing name`);
    assert.equal(typeof a.mono, 'string', `${file}: missing mono`);
    assert.ok(a.hosts === null || a.hosts instanceof RegExp, `${file}: hosts must be RegExp or null`);
    assert.equal(typeof a.match, 'function', `${file}: missing match`);
    assert.equal(typeof a.describe, 'function', `${file}: missing describe`);
    assert.equal(typeof a.extract, 'function', `${file}: missing extract`);
  }
  assert.ok(ids.size >= 7, 'expected at least 7 platform adapters');
});

test('instagram.shortcodeToPk converts shortcodes using base64 BigInt formula', () => {
  const { adapter: ig } = loadAdapter('instagram');
  const alpha = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  const expectedPk = (code) => {
    let n = 0n;
    for (const ch of code.slice(0, 11)) n = n * 64n + BigInt(alpha.indexOf(ch));
    return n.toString();
  };
  assert.equal(ig.shortcodeToPk('Cx12345'), expectedPk('Cx12345'));
  assert.equal(ig.shortcodeToPk('C1234567890'), expectedPk('C1234567890'));
  assert.equal(ig.shortcodeToPk('C1234567890' + 'a'.repeat(28)), expectedPk('C1234567890'));
  assert.equal(ig.shortcodeToPk('Cx12!45'), '');
  assert.match(ig.shortcodeToPk('Cx12345'), /^\d+$/);
});

test('all 7 adapters match supported URLs and reject unsupported URLs', () => {
  const { adapter: yt } = loadAdapter('youtube');
  assert.equal(yt.match(new URL('https://www.youtube.com/watch?v=dQw4w9WgXcQ')).id, 'dQw4w9WgXcQ');
  assert.equal(yt.match(new URL('https://youtu.be/dQw4w9WgXcQ')).id, 'dQw4w9WgXcQ');
  assert.equal(yt.match(new URL('https://www.youtube.com/shorts/dQw4w9WgXcQ')).id, 'dQw4w9WgXcQ');
  assert.equal(yt.match(new URL('https://www.youtube.com/live/dQw4w9WgXcQ')).id, 'dQw4w9WgXcQ');
  assert.ok(yt.match(new URL('https://www.youtube.com/@example'))?.unsupported);

  const { adapter: ig } = loadAdapter('instagram');
  assert.equal(ig.match(new URL('https://www.instagram.com/p/Cx12345abc/')).id, 'Cx12345abc');
  assert.equal(ig.match(new URL('https://www.instagram.com/reel/Cx12345abc/')).id, 'Cx12345abc');
  assert.equal(ig.match(new URL('https://www.instagram.com/share/reel/AbCdEf/')).needsResolve, true);
  assert.equal(ig.match(new URL('https://www.instagram.com/someuser/')), null);

  const { adapter: tt } = loadAdapter('tiktok');
  assert.equal(tt.match(new URL('https://www.tiktok.com/@user/video/7123456789012345678')).id, '7123456789012345678');
  assert.equal(tt.match(new URL('https://www.tiktok.com/@user/photo/7123456789012345678')).id, '7123456789012345678');
  assert.equal(tt.match(new URL('https://vm.tiktok.com/ZM123456/')).needsResolve, true);
  assert.equal(tt.match(new URL('https://www.tiktok.com/@user')), null);

  const { adapter: fb } = loadAdapter('facebook');
  assert.equal(fb.match(new URL('https://www.facebook.com/watch/?v=123456789012')).id, '123456789012');
  assert.equal(fb.match(new URL('https://www.facebook.com/reel/123456789012')).id, '123456789012');
  assert.equal(fb.match(new URL('https://fb.watch/abcd1234/')).needsResolve, true);
  assert.equal(fb.match(new URL('https://www.facebook.com/somepage')), null);

  const { adapter: x } = loadAdapter('x');
  assert.equal(x.match(new URL('https://x.com/user/status/1800000000000000000')).id, '1800000000000000000');
  assert.equal(x.match(new URL('https://fxtwitter.com/user/status/1800000000000000000')).id, '1800000000000000000');
  assert.equal(x.match(new URL('https://x.com/user')), null);

  const { adapter: th } = loadAdapter('threads');
  assert.equal(th.match(new URL('https://www.threads.net/@alice/post/C9abcDEF')).id, 'C9abcDEF');
  assert.equal(th.match(new URL('https://www.threads.com/@alice/post/C9abcDEF')).id, 'C9abcDEF');
  assert.equal(th.match(new URL('https://www.threads.com/@alice')), null);

  const { adapter: direct } = loadAdapter('direct');
  assert.equal(direct.match(new URL('https://cdn.example.com/clip.mp4')).ext, 'mp4');
  assert.equal(direct.match(new URL('https://cdn.example.com/photo.jpg')).ext, 'jpg');
  assert.equal(direct.match(new URL('https://cdn.example.com/page.html')), null);
});

test('parseSource parses realistic fixtures across platforms', () => {
  // YouTube
  const { adapter: yt } = loadAdapter('youtube');
  const ytMatch = yt.match(new URL('https://www.youtube.com/watch?v=dQw4w9WgXcQ'));
  const ytHtml = `<script>var ytInitialPlayerResponse = ${JSON.stringify({
    videoDetails: { videoId: 'dQw4w9WgXcQ', title: 'Sample Video', author: 'Test Channel', lengthSeconds: '42', thumbnail: { thumbnails: [{ url: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg', width: 480, height: 360 }] } },
    streamingData: { formats: [{ itag: 18, url: 'https://rr1---sn.googlevideo.com/videoplayback?id=1', mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', width: 640, height: 360 }] },
  })};</script>`;
  const ytRes = yt.parseSource(ytHtml, ytMatch);
  assert.equal(ytRes.title, 'Sample Video');
  assert.equal(ytRes.items[0].streams[0].kind, 'muxed');

  // Instagram data-sjs v1 JSON
  const { adapter: ig } = loadAdapter('instagram');
  const igMatch = ig.match(new URL('https://www.instagram.com/p/Cx12345abc/'));
  const igV1Html = `<script type="application/json" data-sjs>${JSON.stringify({
    data: { xig_polaris_media: { if_not_gated_logged_out: { code: 'Cx12345abc', original_width: 1080, original_height: 1080, video_versions: [{ url: 'https://scontent.cdninstagram.com/v/reel.mp4', width: 1080, height: 1080 }], image_versions2: { candidates: [{ url: 'https://scontent.cdninstagram.com/v/cover.jpg', width: 640, height: 640 }] }, caption: { text: 'IG V1 caption' }, user: { username: 'tester' } } } },
  })}</script>`;
  const igV1Res = ig.parseSource(igV1Html, igMatch);
  assert.equal(igV1Res.author, '@tester');
  assert.equal(igV1Res.items[0].type, 'video');

  // Instagram legacy GraphQL JSON
  const igGraphHtml = `<script>window._sharedData = ${JSON.stringify({
    entry_data: { PostPage: [{ graphql: { shortcode_media: { shortcode: 'Cx12345abc', is_video: false, display_url: 'https://scontent.cdninstagram.com/v/photo.jpg', dimensions: { width: 1080, height: 1350 }, edge_media_to_caption: { edges: [{ node: { text: 'Legacy caption' } }] }, owner: { username: 'legacy' } } } }] },
  })};</script>`;
  const igGraphRes = ig.parseSource(igGraphHtml, igMatch);
  assert.equal(igGraphRes.items[0].type, 'image');
  assert.equal(igGraphRes.caption, 'Legacy caption');

  // TikTok __UNIVERSAL_DATA_FOR_REHYDRATION__
  const { adapter: tt } = loadAdapter('tiktok');
  const ttMatch = tt.match(new URL('https://www.tiktok.com/@creator/video/7123456789012345678'));
  const ttHtml = `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({
    __DEFAULT_SCOPE__: { 'webapp.video-detail': { itemInfo: { itemStruct: { id: '7123456789012345678', desc: 'TT clip', author: { uniqueId: 'creator' }, video: { playAddr: 'https://v16.tiktokcdn.com/clean.mp4', width: 720, height: 1280, duration: 15, cover: 'https://p16.tiktokcdn.com/cover.jpg' } } } } },
  })}</script>`;
  const ttRes = tt.parseSource(ttHtml, ttMatch);
  assert.equal(ttRes.author, '@creator');
  assert.equal(ttRes.items[0].streams[0].url, 'https://v16.tiktokcdn.com/clean.mp4');

  // Facebook HD/SD JSON + parseMPD behavior with and without DOMParser
  const { adapter: fbNoDom } = loadAdapter('facebook');
  assert.deepEqual(fbNoDom.parseMPD('<MPD></MPD>'), []);
  const fbMatch = fbNoDom.match(new URL('https://www.facebook.com/watch/?v=123456789012'));
  const fbHtml = JSON.stringify({
    video_id: '123456789012',
    browser_native_hd_url: 'https://video.xx.fbcdn.net/hd.mp4?oh=1',
    browser_native_sd_url: 'https://video.xx.fbcdn.net/sd.mp4?oh=2',
  });
  const fbRes = fbNoDom.parseSource(fbHtml, fbMatch);
  assert.equal(fbRes.items[0].streams.length, 2);

  class StubDOMParser {
    parseFromString() {
      const makeRep = (contentType, mime, width, height, bw, url) => ({
        parentElement: { getAttribute: (k) => (k === 'contentType' ? contentType : '') },
        getAttribute: (k) => ({ mimeType: mime, width: String(width), height: String(height), bandwidth: String(bw), codecs: contentType === 'video' ? 'avc1.4d401f' : 'mp4a.40.2' }[k] || ''),
        getElementsByTagName: (tag) => (tag === 'BaseURL' ? [{ textContent: url }] : []),
      });
      const reps = [
        makeRep('video', 'video/mp4', 1280, 720, 2000000, 'https://video.xx.fbcdn.net/v720.mp4'),
        makeRep('audio', 'audio/mp4', 0, 0, 128000, 'https://video.xx.fbcdn.net/a128.m4a'),
      ];
      return { getElementsByTagName: (tag) => (tag === 'Representation' ? reps : []) };
    }
  }
  const { adapter: fbWithDom } = loadAdapter('facebook', createMockCore({ DOMParser: StubDOMParser }));
  const mpdStreams = fbWithDom.parseMPD('<MPD/>');
  assert.equal(mpdStreams.length, 2);
  assert.equal(mpdStreams[0].kind, 'video');
  assert.equal(mpdStreams[1].kind, 'audio');

  // Threads data-sjs v1 JSON
  const { adapter: th } = loadAdapter('threads');
  const thMatch = th.match(new URL('https://www.threads.com/@alice/post/C9abcDEF'));
  const thHtml = `<script type="application/json" data-sjs>${JSON.stringify({
    data: { mediaData: { thread_items: [{ post: { code: 'C9abcDEF', user: { username: 'alice' }, caption: { text: 'Threads hello' }, image_versions2: { candidates: [{ url: 'https://scontent.cdninstagram.com/t/img.jpg', width: 1080, height: 1080 }] } } }] } },
  })}</script>`;
  const thRes = th.parseSource(thHtml, thMatch);
  assert.equal(thRes.author, '@alice');
  assert.equal(thRes.items[0].type, 'image');
});

test('proxy server and worker ALLOWED_SUFFIXES stay in parity with adapters/*.js', () => {
  const union = new Set();
  for (const file of ADAPTER_FILES) {
    const mod = require(path.join(ADAPTERS_DIR, file));
    for (const h of mod.proxyHosts) union.add(h.toLowerCase());
  }
  const serverSet = new Set(serverAllowed.map((h) => h.toLowerCase()));
  const workerSet = new Set(workerAllowed.map((h) => h.toLowerCase()));

  for (const h of union) {
    assert.ok(serverSet.has(h), `proxy/server.mjs missing ${h}`);
    assert.ok(workerSet.has(h), `proxy/worker.js missing ${h}`);
    assert.equal(hostAllowed(h), true, `hostAllowed(${h}) should be true`);
  }
  assert.deepEqual([...workerSet].sort(), [...union].sort(), 'worker ALLOWED_SUFFIXES must equal union of adapter proxyHosts');
});

test('proxy/server.mjs serves index.html and adapters/*.js and blocks path traversal', async (t) => {
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  const health = await fetch(`${base}/proxy/health`);
  assert.equal(health.status, 200);
  const hj = await health.json();
  assert.equal(hj.ok, true);

  for (const p of ['/', '/index.html']) {
    const r = await fetch(`${base}${p}`);
    assert.equal(r.status, 200, p);
    assert.match(r.headers.get('content-type') || '', /text\/html/);
    assert.equal(r.headers.get('cache-control'), 'no-cache');
  }

  for (const f of readdirSync(ADAPTERS_DIR).filter((x) => x.endsWith('.js'))) {
    const r = await fetch(`${base}/adapters/${f}`);
    assert.equal(r.status, 200, `/adapters/${f}`);
    assert.match(r.headers.get('content-type') || '', /javascript/);
    assert.equal(r.headers.get('cache-control'), 'no-cache');
  }

  for (const bad of ['/../proxy/server.mjs', '/proxy/server.mjs', '/adapters/%2e%2e/proxy/worker.js', '/vendor/%2e%2e/proxy/server.mjs']) {
    const r = await fetch(`${base}${bad}`);
    assert.ok(r.status === 403 || r.status === 404, `${bad} returned unexpected ${r.status}`);
  }
});

test('index.html has no hardcoded platform adapter leaks or inlined processing code', () => {
  const html = readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  for (const forbidden of [
    'PROXY_THUMBS',
    "a.id === 'youtube'",
    "r.platform === 'tiktok'",
    'const YouTube =',
    'const Instagram =',
    'const TikTok =',
    'const Facebook =',
    'const Twitter =',
    'const Threads =',
    'const Direct =',
    'function ffWorkerMain',
    'const FFmpeg =',
    'function makeZip',
    'async function convertImage',
  ]) {
    assert.ok(!html.includes(forbidden), `index.html still contains ${forbidden}`);
  }
});
