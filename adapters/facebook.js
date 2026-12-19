/**
 * Facebook Platform Adapter
 * =========================
 * Extraction Pattern:
 *   1. Fetch the watch/reel/share/photo/post HTML page via proxy with navigation
 *      headers (fb.watch short links follow redirects automatically).
 *   2. Anchor near the requested numeric video ID (`video_id`/`videoId`/`id`/
 *      `top_level_post_id`) to avoid picking unrelated recommended videos.
 *   3. Extract JSON-escaped URLs directly from HTML:
 *      - `browser_native_hd_url` / `playable_url_quality_hd` / `hd_src` (muxed HD MP4)
 *      - `browser_native_sd_url` / `playable_url` / `sd_src` (muxed SD MP4)
 *      - `dash_manifest_xml_string` / `manifest_xml` / `dash_manifest` (DASH MPD XML)
 *   4. Fallback to OpenGraph `og:video` / `og:image` meta tags; detect login wall.
 *   5. Optional local yt-dlp bridge when installed alongside proxy/server.mjs.
 *
 * Token / Signature Handling:
 *   - fbcdn.net URLs are signed with expiry parameters; no custom client token is needed.
 *
 * CORS & Proxy Requirements:
 *   - facebook.com sends no CORS headers; fbcdn.net assets require proxy fetching.
 *   - Zero-proxy fallback: paste `view-source:` or bookmarklet bundle via `parseSource`.
 *
 * Muxing Requirements:
 *   - `browser_native_*_url` are muxed MP4. Higher-resolution DASH MPD representations
 *     contain separate video-only and audio-only `<BaseURL>` streams merged in-browser
 *     via ffmpeg.wasm (-c copy).
 *
 * Maintenance:
 *   - Update field names in `parsePage` or XML attribute names in `parseMPD` if
 *     Facebook changes its embedded Relay JSON or MPD schema.
 */
(function (root, factory) {
  'use strict';
  const META = {
    id: 'facebook',
    bareHosts: ['facebook.com', 'fb.watch', 'fb.com'],
    proxyHosts: ['facebook.com', 'fb.watch', 'fb.com', 'fbcdn.net', 'fbsbx.com'],
    cors: { metadata: 'proxy', media: 'proxy', thumbs: 'proxy', noProxyLabel: 'needs proxy' },
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { ...META, createAdapter: (core) => factory(core, META) };
  } else {
    root.ExtractorAdapters.register(factory(root.ExtractorCore, META));
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core, META) {
  'use strict';
  const { CONFIG, NAV_HEADERS, Net, ExtractError, HINTS, Strategies, S, Item, Result, runStrategies, parseDoc, metaOf, jsonStrings, nearest, firstLine, isHttpURL } = core;

  /** DASH MPD (single-file representations with absolute BaseURL) -> streams. */
  function parseMPD(xml) {
    const Parser = typeof DOMParser !== 'undefined' ? DOMParser : core.DOMParser;
    if (!Parser) return [];
    let doc;
    try { doc = new Parser().parseFromString(xml, 'application/xml'); } catch { return []; }
    if (doc.getElementsByTagName('parsererror').length) return [];
    const out = [];
    for (const rep of Array.from(doc.getElementsByTagName('Representation'))) {
      const set = rep.parentElement;
      const attr = (n) => rep.getAttribute(n) || set?.getAttribute(n) || '';
      const base = rep.getElementsByTagName('BaseURL')[0]?.textContent?.trim();
      if (!base || !isHttpURL(base)) continue;
      const mime = attr('mimeType'); const codecs = attr('codecs');
      const isAudio = /^audio/.test(mime) || attr('contentType') === 'audio';
      out.push(S({
        kind: isAudio ? 'audio' : 'video', url: base, container: isAudio ? (/webm/.test(mime) ? 'webm' : 'm4a') : (/webm/.test(mime) ? 'webm' : 'mp4'),
        vcodec: isAudio ? '' : codecs, acodec: isAudio ? codecs : '', width: +attr('width') || undefined, height: +attr('height') || undefined,
        bitrate: +attr('bandwidth') || 0, fps: parseFloat(attr('frameRate')) || undefined, label: attr('FBQualityLabel') || '', via: 'proxy',
      }));
    }
    return out;
  }

  const Facebook = {
    ...META,
    name: 'Facebook',
    mono: 'f',
    hosts: /(^|\.)(facebook\.com|fb\.watch|fb\.com)$/i,
    parseMPD,
    match(u) {
      const host = u.hostname.toLowerCase(); const p = u.pathname; let mm;
      const www = (path) => `https://www.facebook.com${path}`;
      if (host.endsWith('fb.watch')) { const code = p.split('/').filter(Boolean)[0]; return code ? { kind: 'short', id: code, needsResolve: true, url: `https://fb.watch/${code}/` } : null; }
      if ((mm = p.match(/^\/reel\/(\d+)/))) return { kind: 'reel', id: mm[1], url: www(`/reel/${mm[1]}`) };
      if ((mm = p.match(/\/videos\/(?:[^/]+\/)?(\d{5,})/))) return { kind: 'video', id: mm[1], url: www(`/watch/?v=${mm[1]}`) };
      if (/^\/watch\/?$/.test(p) && u.searchParams.get('v')) return { kind: 'video', id: u.searchParams.get('v'), url: www(`/watch/?v=${u.searchParams.get('v')}`) };
      if ((mm = p.match(/^\/share\/(v|r|p)\/([\w-]+)/))) return { kind: { v: 'video', r: 'reel', p: 'post' }[mm[1]], id: mm[2], share: true, url: www(`/share/${mm[1]}/${mm[2]}/`) };
      if ((mm = p.match(/^\/(?:photo(?:\.php)?|[^/]+\/photos\/[^/]+)\/?(\d+)?/)) && (u.searchParams.get('fbid') || mm[1])) { const id = u.searchParams.get('fbid') || mm[1]; return { kind: 'photo', id, url: www(`/photo/?fbid=${id}`) }; }
      if (/\/posts\/|\/permalink\.php|story\.php|\/groups\/[^/]+\/(?:posts|permalink)\//.test(p)) {
        return { kind: 'post', id: u.searchParams.get('story_fbid') || p.split('/').filter(Boolean).pop(), url: www(p + u.search) };
      }
      return null;
    },
    describe(m) { return { reel: 'Reel', video: 'Video', post: 'Post', photo: 'Photo', short: 'fb.watch link (resolved on analyse)' }[m.kind] + (m.share ? ' share link' : m.needsResolve ? '' : ` · ${m.id}`); },
    async extract(m, ctx) {
      return runStrategies(this, [
        { label: 'Page HTML (browser_native_*_url, DASH manifest)', needs: 'proxy', run: () => this.viaPage(m, ctx) },
        Strategies.ytdlp(),
      ], m, ctx);
    },
    async viaPage(m, ctx) {
      const r = await Net.request(m.url, { via: 'proxy', signal: ctx.signal, headers: { ...NAV_HEADERS, 'User-Agent': CONFIG.desktopUA } });
      if (r.status === 404) throw new ExtractError('NOT_FOUND', 'Facebook says this content does not exist.');
      const res = this.parsePage(r.data || '', m, r.finalUrl);
      if (!res) throw new ExtractError('PARSE_FAILED', 'No video URLs in the page.');
      return res;
    },
    parsePage(html, m, finalUrl) {
      let id = /^\d+$/.test(m.id || '') ? m.id : null;
      if (!id && finalUrl) { try { const fm = this.match(new URL(finalUrl)); if (fm && /^\d+$/.test(fm.id || '')) id = fm.id; } catch { /* ignore */ } }
      const anchor = id ? html.search(new RegExp(`"(?:video_id|videoId|id|top_level_post_id)":"${id}"`)) : -1;
      const pick = (...keys) => { for (const k of keys) { const list = jsonStrings(html, k).filter((x) => isHttpURL(x.value)); if (list.length) return nearest(list, anchor).value; } return null; };
      const streams = [];
      const hd = pick('browser_native_hd_url', 'playable_url_quality_hd', 'hd_src');
      const sd = pick('browser_native_sd_url', 'playable_url', 'sd_src');
      if (hd) streams.push(S({ kind: 'muxed', url: hd, container: 'mp4', label: 'HD', vcodec: 'h264', acodec: 'aac', via: 'proxy' }));
      if (sd && sd !== hd) streams.push(S({ kind: 'muxed', url: sd, container: 'mp4', label: 'SD', vcodec: 'h264', acodec: 'aac', via: 'proxy' }));
      const mpds = [...jsonStrings(html, 'dash_manifest_xml_string'), ...jsonStrings(html, 'manifest_xml'), ...jsonStrings(html, 'dash_manifest')].filter((x) => /<MPD/i.test(x.value));
      if (mpds.length) streams.push(...parseMPD(nearest(mpds, anchor).value));
      const near = (re) => { const all = [...html.matchAll(re)]; if (!all.length) return null; const best = anchor < 0 ? all[0] : all.reduce((a, b) => (Math.abs(b.index - anchor) < Math.abs(a.index - anchor) ? b : a)); return best[1]; };
      const durMs = near(/"playable_duration_in_ms":(\d+)/g); const durS = near(/"length_in_second":([\d.]+)/g);
      const duration = durMs ? +durMs / 1000 : durS ? +durS : 0;
      const doc = parseDoc(html); const meta = metaOf(doc);
      const thumb = (jsonStrings(html, 'uri').filter((x) => /scontent|fbcdn/.test(x.value) && /preferred_thumbnail|thumbnailImage|first_frame_thumbnail/.test(html.slice(Math.max(0, x.index - 120), x.index))).map((x) => x.value)[0]) || meta.image;
      const title = (meta.title || '').replace(/\s*\|\s*Facebook\s*$/i, '').replace(/^Facebook$/i, '');
      if (!streams.length && meta.video) streams.push(S({ kind: 'muxed', url: meta.video, container: 'mp4', label: 'OpenGraph', via: 'proxy' }));
      const items = [];
      if (streams.length) items.push(Item({ type: 'video', thumbnail: thumb || '', duration, streams }));
      else if ((m.kind === 'photo' || m.kind === 'post') && meta.image) items.push(Item({ type: 'image', thumbnail: meta.image, streams: [S({ kind: 'image', url: meta.image, via: 'proxy' })] }));
      if (!items.length) {
        if (/id="login_form"|\/login\/\?next=|"loginForm"/.test(html)) throw new ExtractError('LOGIN_REQUIRED', 'Facebook showed a login wall instead of the video.', { hints: [HINTS.public, HINTS.paste] });
        return null;
      }
      return Result({ platform: 'facebook', id: id || m.id, url: m.url, title: firstLine(title || meta.description) || `Facebook ${m.kind}`, caption: meta.description || '', thumbnail: thumb || '', duration, items });
    },
    parseSource(html, m) { try { return this.parsePage(html, m, ''); } catch { return null; } },
  };

  return Facebook;
});
