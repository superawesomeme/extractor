/**
 * X (Twitter) Platform Adapter
 * ============================
 * Extraction Pattern:
 *   1. Public embed syndication endpoint:
 *      https://cdn.syndication.twimg.com/tweet-result?id={id}&token={token}&lang=en
 *   2. Parses `mediaDetails[]` (falls back to `card.unified_card` or `quoted_tweet`).
 *   3. Optional local yt-dlp bridge when installed alongside proxy/server.mjs.
 *
 * Token / Signature Handling:
 *   - Deterministic embed token derived from tweet ID:
 *     `((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '')`
 *     (matches react-tweet, yt-dlp, and cobalt).
 *
 * CORS & Proxy Requirements:
 *   - cdn.syndication.twimg.com, video.twimg.com, and pbs.twimg.com send CORS
 *     headers, so **X works 100% directly in the browser with no proxy**.
 *   - Proxy is used only as fallback if a request is blocked (`via: 'auto'`).
 *
 * Muxing Requirements:
 *   - None; `video_info.variants` provide muxed MP4 files at multiple bitrates
 *     (resolution parsed from URL path). Photos use `?format={ext}&name=orig|large|medium|small`.
 *     `animated_gif` items are silent muxed MP4 files.
 *
 * Maintenance:
 *   - Update `token()` or the syndication URL / `fromSyndication()` schema if X
 *     changes its embed API.
 */
(function (root, factory) {
  'use strict';
  const META = {
    id: 'x',
    bareHosts: ['x.com', 'twitter.com', 'fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'fixvx.com', 'twittpr.com'],
    proxyHosts: ['x.com', 'twitter.com', 'twimg.com', 't.co'],
    cors: { metadata: 'direct', media: 'direct', thumbs: 'direct', noProxyLabel: null },
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { ...META, createAdapter: (core) => factory(core, META) };
  } else {
    root.ExtractorAdapters.register(factory(root.ExtractorCore, META));
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core, META) {
  'use strict';
  const { Net, ExtractError, HINTS, Strategies, S, Item, Result, runStrategies, uniqBy, firstLine, extFromURL } = core;

  const X = {
    ...META,
    name: 'X',
    mono: 'X',
    hosts: /(^|\.)(x\.com|twitter\.com|fxtwitter\.com|vxtwitter\.com|fixupx\.com|fixvx\.com|twittpr\.com)$/i,
    match(u) {
      const mm = u.pathname.match(/^\/(?:i\/web\/|i\/|(\w{1,20})\/)status(?:es)?\/(\d{5,25})(?:\/(?:photo|video)\/(\d))?/);
      if (mm) return { kind: 'post', user: mm[1] || '', id: mm[2], index: mm[3] ? +mm[3] - 1 : null, url: `https://x.com/${mm[1] || 'i'}/status/${mm[2]}` };
      return null;
    },
    describe(m) { return `Post · ${m.id}${m.index != null ? ` · item ${m.index + 1}` : ''}`; },
    token(id) { return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, ''); },
    async extract(m, ctx) {
      return runStrategies(this, [
        { label: 'Syndication embed JSON (tweet-result)', needs: 'none', run: () => this.viaSyndication(m, ctx) },
        Strategies.ytdlp(),
      ], m, ctx);
    },
    async viaSyndication(m, ctx) {
      const url = `https://cdn.syndication.twimg.com/tweet-result?id=${m.id}&token=${this.token(m.id)}&lang=en`;
      const r = await Net.request(url, { via: 'auto', type: 'json', signal: ctx.signal, headers: { 'Accept': 'application/json' } });
      if (r.status === 404 || (r.ok && !r.data && !r.text)) throw new ExtractError('NOT_FOUND', 'Post not found. It may be deleted, from a protected account, or age-restricted.', { hints: [HINTS.public] });
      if (!r.data) throw new ExtractError(r.status === 429 ? 'RATE_LIMITED' : 'PARSE_FAILED', `Syndication answered HTTP ${r.status}.`);
      return this.fromSyndication(r.data, m);
    },
    fromSyndication(d, m) {
      if (d.__typename === 'TweetTombstone') throw new ExtractError('NOT_FOUND', d.tombstone?.text?.text || 'This post is unavailable.');
      let media = d.mediaDetails || []; const notes = [];
      if (!media.length && d.card) media = this.parseCard(d.card);
      if (!media.length && d.quoted_tweet?.mediaDetails?.length) { media = d.quoted_tweet.mediaDetails; notes.push('Media comes from the quoted post.'); }
      if (!media.length) throw new ExtractError('NO_MEDIA', 'This post has no photos or videos.');
      const items = media.map((md) => this.item(md)).filter(Boolean);
      const text = String(d.text || '').replace(/\s*https:\/\/t\.co\/\w+\s*$/g, '').trim();
      const user = d.user?.screen_name || m.user;
      return Result({ platform: 'x', id: m.id, url: `https://x.com/${user || 'i'}/status/${m.id}`, title: firstLine(text) || `Post by @${user}`, author: user ? `${d.user?.name ? d.user.name + ' · ' : ''}@${user}` : '',
        caption: text, thumbnail: items[0]?.thumbnail || '', duration: items[0]?.duration || 0, items, notes, focus: m.index });
    },
    item(md) {
      const W = md.original_info?.width, H = md.original_info?.height;
      if (md.type === 'photo') {
        const base = md.media_url_https; if (!base) return null;
        const ext = extFromURL(base) || 'jpg'; const stem = base.replace(/\.\w+$/, '');
        const dims = md.sizes || {};
        const sizes = [['orig', W, H], ['large', dims.large?.w, dims.large?.h], ['medium', dims.medium?.w, dims.medium?.h], ['small', dims.small?.w, dims.small?.h]];
        const streams = uniqBy(sizes, (s) => s[1] ? `${s[1]}x${s[2]}` : s[0]).map(([name, w, h]) => S({ kind: 'image', url: `${stem}?format=${ext}&name=${name}`, container: ext, width: w, height: h, label: name, via: 'auto' }));
        return Item({ type: 'image', thumbnail: `${stem}?format=${ext}&name=small`, width: W, height: H, streams });
      }
      const vi = md.video_info || {};
      const streams = (vi.variants || []).filter((v) => v.content_type === 'video/mp4' && v.url).map((v) => {
        const dim = v.url.match(/\/(\d{2,5})x(\d{2,5})\//); const u = new URL(v.url); u.searchParams.delete('tag');
        return S({ kind: 'muxed', url: u.href, container: 'mp4', width: dim ? +dim[1] : W, height: dim ? +dim[2] : H, bitrate: v.bitrate || 0, vcodec: 'h264', acodec: md.type === 'animated_gif' ? '' : 'aac', via: 'auto' });
      });
      if (!streams.length) return null;
      return Item({ type: md.type === 'animated_gif' ? 'gif' : 'video', thumbnail: md.media_url_https || '', width: W, height: H, duration: (vi.duration_millis || 0) / 1000, streams });
    },
    parseCard(card) {
      try {
        const raw = card?.binding_values?.unified_card?.string_value || card?.legacy?.binding_values?.find?.((b) => b.key === 'unified_card')?.value?.string_value;
        const uc = raw ? JSON.parse(raw) : null;
        const mid = uc?.component_objects?.media_1?.data?.id;
        return mid && uc.media_entities?.[mid] ? [uc.media_entities[mid]] : [];
      } catch { return []; }
    },
    parseSource(html, m) {
      const t = html.trim();
      if (t.startsWith('{')) { try { return this.fromSyndication(JSON.parse(t), m); } catch { return null; } }
      return null;
    },
  };

  return X;
});
