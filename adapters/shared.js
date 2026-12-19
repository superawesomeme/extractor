/**
 * Shared adapter registry and cross-platform helper utilities.
 *
 * Dual-environment zero-build script:
 * - Browser (<script src="adapters/shared.js">): initializes window.ExtractorAdapters
 *   and attaches resolveViaProxy / MetaMedia onto window.ExtractorCore.
 * - Node.js (require('./adapters/shared.js')): exports { createShared }.
 */
(function (root, factory) {
  'use strict';
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createShared: factory };
  } else {
    const core = root.ExtractorCore || {};
    const shared = factory(core);
    core.resolveViaProxy = shared.resolveViaProxy;
    core.MetaMedia = shared.MetaMedia;
    root.ExtractorCore = core;
    root.ExtractorAdapters = {
      list: [],
      register(adapter) {
        if (!adapter || !adapter.id) return adapter;
        const idx = this.list.findIndex((a) => a.id === adapter.id);
        if (idx >= 0) this.list[idx] = adapter;
        else this.list.push(adapter);
        return adapter;
      },
    };
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core) {
  'use strict';
  const { NAV_HEADERS, Net, ExtractError, S, Item, uniqBy, hostOf } = core;

  /** Follow a short/share link through the proxy and re-match the final URL. */
  async function resolveViaProxy(adapter, m, ctx, headers = NAV_HEADERS) {
    const done = ctx.step('Resolving short link', 'run');
    if (!Net.proxy.ok) { done('skip', 'needs the proxy'); return null; }
    const r = await Net.request(m.url, { via: 'proxy', headers, signal: ctx.signal });
    let next = null;
    try { next = adapter.match(new URL(r.finalUrl)); } catch { /* bad URL */ }
    if (!next || next.needsResolve) {
      done('fail', 'no canonical link');
      throw new ExtractError('UNSUPPORTED_URL', `Couldn't resolve this short link to a ${adapter.name} post (ended at ${hostOf(r.finalUrl) || 'nowhere'}).`, { hints: ['Open the link in your browser and paste the full address instead.'] });
    }
    done('ok', next.url.replace(/^https?:\/\/(www\.)?/, ''));
    return { ...next, platform: adapter.id, resolvedFrom: m.url, prefetched: r };
  }

  /** Meta (Instagram + Threads) share one media schema in two dialects. */
  const MetaMedia = {
    /* "v1"/xdt dialect: image_versions2.candidates, video_versions, carousel_media */
    fromV1(node) {
      if (!node || typeof node !== 'object') return [];
      if (Array.isArray(node.carousel_media) && node.carousel_media.length) return node.carousel_media.flatMap((c) => MetaMedia.fromV1(c));
      const cands = (node.image_versions2?.candidates || []).filter((c) => c && c.url).sort((a, b) => (b.width || 0) - (a.width || 0));
      const W = node.original_width || cands[0]?.width, H = node.original_height || cands[0]?.height;
      const thumb = (cands.find((c) => (c.width || 0) <= 720) || cands[0])?.url || '';
      if (Array.isArray(node.video_versions) && node.video_versions.length) {
        const streams = uniqBy(node.video_versions.filter((v) => v && v.url), 'url')
          .map((v) => S({ kind: 'muxed', url: v.url, container: 'mp4', width: v.width || W, height: v.height || H, vcodec: 'h264', acodec: node.has_audio === false ? '' : 'aac', via: 'proxy' }));
        return [Item({ type: 'video', streams, thumbnail: thumb, width: W, height: H, duration: node.video_duration || 0 })];
      }
      if (cands.length) {
        const streams = uniqBy(cands, (c) => c.width || c.url).map((c) => S({ kind: 'image', url: c.url, width: c.width, height: c.height, via: 'proxy' }));
        return [Item({ type: 'image', streams, thumbnail: thumb, width: W, height: H })];
      }
      return [];
    },
    /* Older GraphQL dialect: display_url, video_url, edge_sidecar_to_children */
    fromGraph(node) {
      if (!node || typeof node !== 'object') return [];
      const kids = node.edge_sidecar_to_children?.edges?.map((e) => e.node).filter(Boolean);
      if (kids && kids.length) return kids.flatMap((k) => MetaMedia.fromGraph(k));
      const W = node.dimensions?.width, H = node.dimensions?.height;
      if (node.is_video && node.video_url) {
        return [Item({ type: 'video', thumbnail: node.display_url || '', width: W, height: H, duration: node.video_duration || 0,
          streams: [S({ kind: 'muxed', url: node.video_url, container: 'mp4', width: W, height: H, vcodec: 'h264', acodec: node.has_audio === false ? '' : 'aac', via: 'proxy' })] })];
      }
      if (node.display_url) {
        const res = (node.display_resources || []).map((r) => ({ url: r.src, width: r.config_width, height: r.config_height }));
        const all = uniqBy([{ url: node.display_url, width: W, height: H }, ...res.sort((a, b) => (b.width || 0) - (a.width || 0))], 'url');
        return [Item({ type: 'image', thumbnail: (res.find((r) => r.width <= 750) || all[0]).url, width: W, height: H,
          streams: uniqBy(all, (c) => c.width || c.url).map((c) => S({ kind: 'image', url: c.url, width: c.width, height: c.height, via: 'proxy' })) })];
      }
      return [];
    },
    captionGraph(node) { return node?.edge_media_to_caption?.edges?.[0]?.node?.text || ''; },
  };

  return { resolveViaProxy, MetaMedia };
});
