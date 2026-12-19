/**
 * Threads Platform Adapter
 * ========================
 * Extraction Pattern:
 *   1. Fetch the public post page (`https://www.threads.com/@{user}/post/{id}` or
 *      `/t/{id}`; threads.net redirects to threads.com via proxy).
 *   2. Parse `<script type="application/json" data-sjs>` Relay blobs for the post
 *      object (`code === shortcode` or `thread_items[0].post`), reusing MetaMedia.fromV1.
 *   3. Fallback: `/@{user}/post/{id}/embed` HTML `<video>`/`<img>` tags.
 *   4. Fallback: OpenGraph `og:image` (excluding profile pictures).
 *   Note: yt-dlp has no Threads extractor, so no yt-dlp bridge fallback is wired.
 *
 * Token / Signature Handling:
 *   - No custom client token required for public post pages.
 *
 * CORS & Proxy Requirements:
 *   - No CORS headers on threads.net / threads.com.
 *   - Media resides on Meta's CDN (cdninstagram.com / fbcdn.net) with
 *     `Cross-Origin-Resource-Policy: same-origin`, so pages, media streams, and
 *     <img> thumbnails must travel through the proxy.
 *   - Zero-proxy fallback: paste `view-source:` or bookmarklet bundle via `parseSource`.
 *
 * Muxing Requirements:
 *   - None; `video_versions` are muxed MP4 streams.
 *
 * Maintenance:
 *   - Update `parsePage` or `parseEmbed` selectors if Threads changes its Relay
 *     blob structure or embed HTML classes.
 */
(function (root, factory) {
  'use strict';
  const META = {
    id: 'threads',
    bareHosts: ['threads.net', 'threads.com'],
    proxyHosts: ['threads.net', 'threads.com', 'cdninstagram.com', 'fbcdn.net'],
    cors: { metadata: 'proxy', media: 'proxy', thumbs: 'proxy', noProxyLabel: 'needs proxy' },
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { ...META, createAdapter: (core) => factory(core, META) };
  } else {
    root.ExtractorAdapters.register(factory(root.ExtractorCore, META));
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core, META) {
  'use strict';
  const { CONFIG, NAV_HEADERS, Net, ExtractError, S, Item, Result, runStrategies, $$, parseDoc, metaOf, scriptJSON, deepFindIn, uniqBy, firstLine, MetaMedia } = core;

  const Threads = {
    ...META,
    name: 'Threads',
    mono: '@',
    hosts: /(^|\.)threads\.(net|com)$/i,
    match(u) {
      let mm = u.pathname.match(/^\/@([\w.]+)\/post\/([\w-]+)/);
      if (mm) return { kind: 'post', user: mm[1], id: mm[2], url: `https://www.threads.com/@${mm[1]}/post/${mm[2]}` };
      mm = u.pathname.match(/^\/t\/([\w-]+)/);
      if (mm) return { kind: 'post', user: '', id: mm[1], url: `https://www.threads.com/t/${mm[1]}` };
      return null;
    },
    describe(m) { return `Post · ${m.id}`; },
    async extract(m, ctx) {
      return runStrategies(this, [
        { label: 'Post page (data-sjs Relay JSON)', needs: 'proxy', run: () => this.viaPage(m, ctx) },
        { label: 'Embed page (/embed)', needs: 'proxy', run: () => this.viaEmbed(m, ctx) },
      ], m, ctx);
    },
    async viaPage(m, ctx) {
      const r = await Net.request(m.url, { via: 'proxy', signal: ctx.signal, headers: { ...NAV_HEADERS, 'User-Agent': CONFIG.desktopUA } });
      if (r.status === 404) throw new ExtractError('NOT_FOUND', 'Threads says this post does not exist.');
      const um = (r.finalUrl || '').match(/\/@([\w.]+)\/post\//); if (um && !m.user) m.user = um[1];
      const res = this.parsePage(r.data || '', m);
      if (!res) throw new ExtractError('PARSE_FAILED', 'No post data in the page.');
      return res;
    },
    async viaEmbed(m, ctx) {
      if (!m.user) throw new ExtractError('PARSE_FAILED', 'The embed page needs the username, which this link does not include.');
      const r = await Net.request(`https://www.threads.com/@${m.user}/post/${m.id}/embed`, { via: 'proxy', signal: ctx.signal, headers: { ...NAV_HEADERS, 'User-Agent': CONFIG.desktopUA } });
      const res = this.parseEmbed(r.data || '', m);
      if (!res) throw new ExtractError('PARSE_FAILED', 'No media tags in the embed page.');
      return res;
    },
    parsePage(html, m) {
      const blobs = scriptJSON(html);
      let post = deepFindIn(blobs, (o) => o.code === m.id && (o.image_versions2 || o.video_versions || o.carousel_media || o.media_type != null));
      if (!post) { const ti = deepFindIn(blobs, (o) => Array.isArray(o.thread_items) && o.thread_items[0]?.post); post = ti?.thread_items[0]?.post || null; }
      if (post) {
        const items = MetaMedia.fromV1(post);
        const caption = post.caption?.text || post.text_post_app_info?.text_fragments?.fragments?.map((f) => f.plaintext).join('') || '';
        const user = post.user?.username || m.user || '';
        if (!items.length) throw new ExtractError('NO_MEDIA', 'This thread is text-only. It has no photos or videos.');
        return Result({ platform: 'threads', id: m.id, url: m.url, title: firstLine(caption) || `Thread by @${user}`, author: user ? '@' + user : '', caption, thumbnail: items[0].thumbnail, duration: items[0].duration || 0, items });
      }
      const embed = this.parseEmbed(html, m);
      if (embed) return embed;
      const meta = metaOf(parseDoc(html));
      if (meta.image && !/profile_pic|t51\.2885-19/.test(meta.image)) {
        return Result({ platform: 'threads', id: m.id, url: m.url, title: firstLine(meta.description || meta.title), caption: meta.description, thumbnail: meta.image,
          items: [Item({ type: 'image', thumbnail: meta.image, streams: [S({ kind: 'image', url: meta.image, via: 'proxy' })] })], notes: ['Only the OpenGraph preview image was available.'] });
      }
      return null;
    },
    parseEmbed(html, m) {
      if (!/<video|<img/i.test(html)) return null;
      const doc = parseDoc(html);
      const isMedia = (src) => src && /cdninstagram|fbcdn/.test(src) && !/t51\.2885-19|profile_pic|s150x150/.test(src);
      const videos = uniqBy($$('video', doc).map((v) => ({ src: v.getAttribute('src') || v.querySelector('source')?.getAttribute('src'), poster: v.getAttribute('poster') })).filter((v) => isMedia(v.src)), 'src');
      const imgs = uniqBy($$('img', doc).map((i) => i.getAttribute('src')).filter(isMedia), (x) => x);
      if (!videos.length && !imgs.length) return null;
      const items = [
        ...videos.map((v) => Item({ type: 'video', thumbnail: v.poster || '', streams: [S({ kind: 'muxed', url: v.src, container: 'mp4', via: 'proxy' })] })),
        ...imgs.filter((src) => !videos.some((v) => v.poster === src)).map((src) => Item({ type: 'image', thumbnail: src, streams: [S({ kind: 'image', url: src, via: 'proxy' })] })),
      ];
      const caption = doc.querySelector('.BodyTextContainer, [class*="BodyText"]')?.textContent?.trim() || '';
      return Result({ platform: 'threads', id: m.id, url: m.url, title: firstLine(caption) || 'Threads post', author: m.user ? '@' + m.user : '', caption, thumbnail: items[0].thumbnail, items, notes: ['Parsed from embed HTML.'] });
    },
    parseSource(html, m) { try { return this.parsePage(html, m); } catch { return null; } },
  };

  return Threads;
});
