/**
 * Direct Media File Adapter
 * =========================
 * Extraction Pattern:
 *   - Pure URL-extension match (`MEDIA_EXT`) against any http(s) URL pointing
 *     directly at a video, audio, or image file (registered last as catch-all).
 *
 * Token / Signature Handling:
 *   - None; passes the URL through verbatim.
 *
 * CORS & Proxy Requirements:
 *   - Fetches directly first (`via: 'auto'`). If the origin sends no CORS headers
 *     and is not on the proxy allowlist, the user can pass `--allow <host>` (or
 *     `--allow-any` on a private local proxy) or open the file directly in a new tab.
 *
 * Muxing Requirements:
 *   - Optional conversion only (e.g., audio -> MP3 via ffmpeg.wasm, image -> PNG/JPG/WebP).
 *
 * Maintenance:
 *   - Add or remove extensions in `MEDIA_EXT` below.
 */
(function (root, factory) {
  'use strict';
  const META = {
    id: 'direct',
    bareHosts: [],
    proxyHosts: [],
    cors: { metadata: 'direct', media: 'auto', thumbs: 'direct', noProxyLabel: null },
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { ...META, createAdapter: (core) => factory(core, META) };
  } else {
    root.ExtractorAdapters.register(factory(root.ExtractorCore, META));
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core, META) {
  'use strict';
  const { S, Item, Result, extFromURL } = core;

  const MEDIA_EXT = { mp4: 'video', webm: 'video', mov: 'video', m4v: 'video', mkv: 'video', m4a: 'audio', mp3: 'audio', ogg: 'audio', opus: 'audio', wav: 'audio', flac: 'audio', aac: 'audio', jpg: 'image', jpeg: 'image', png: 'image', webp: 'image', gif: 'image', avif: 'image' };

  const Direct = {
    ...META,
    name: 'Direct file',
    mono: '↓',
    hosts: null,
    match(u) {
      const ext = extFromURL(u.href);
      if (!MEDIA_EXT[ext] || !/^https?:$/.test(u.protocol)) return null;
      return { kind: MEDIA_EXT[ext], id: decodeURIComponent(u.pathname.split('/').pop() || 'file'), url: u.href, ext };
    },
    describe(m) { return `${m.kind[0].toUpperCase() + m.kind.slice(1)} file · .${m.ext}`; },
    async extract(m) {
      const kind = m.kind === 'image' ? 'image' : m.kind === 'audio' ? 'audio' : 'muxed';
      const s = S({ kind, url: m.url, container: m.ext, vcodec: kind === 'muxed' ? '?' : '', acodec: kind === 'image' ? '' : '?', via: 'auto' });
      return Result({ platform: 'direct', id: m.id, url: m.url, title: m.id, thumbnail: kind === 'image' ? m.url : '', items: [Item({ type: m.kind, thumbnail: kind === 'image' ? m.url : '', streams: [s] })], strategy: 'Direct link' });
    },
    parseSource: null,
  };

  return Direct;
});
