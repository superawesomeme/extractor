/**
 * TikTok Platform Adapter
 * =======================
 * Extraction Pattern:
 *   1. Resolve short links (vm.tiktok.com, vt.tiktok.com, tiktok.com/t/...) via proxy
 *      redirect, or via public oEmbed when no proxy is configured.
 *   2. Fetch GET https://www.tiktok.com/@{user|i}/video/{id} (works for photo posts
 *      too) and parse <script id="__UNIVERSAL_DATA_FOR_REHYDRATION__"> ->
 *      __DEFAULT_SCOPE__['webapp.video-detail'].itemInfo.itemStruct (fallback:
 *      legacy SIGI_STATE.ItemModule or matching JSON script blob).
 *   3. Fallback metadata-only strategy: public oEmbed API (https://www.tiktok.com/oembed).
 *   4. Optional local yt-dlp bridge when installed alongside proxy/server.mjs.
 *
 * Token / Signature / Cookie Handling:
 *   - CDN stream and image URLs require the `tt_chain_token` cookie captured from
 *     the page response (`x-proxy-set-cookie`) plus `Referer: https://www.tiktok.com/`.
 *   - `video.playAddr` is TikTok's clean playback stream (no burned-in watermark);
 *     `bitrateInfo` lists alternate qualities/codecs; `downloadAddr` is flagged
 *     `watermark: true` when present.
 *
 * CORS & Proxy Requirements:
 *   - oEmbed is readable directly from the browser (metadata only).
 *   - Page HTML and CDN streams send no CORS headers and require forbidden browser
 *     headers (`Cookie`, `Referer`), so they must travel through the proxy.
 *   - Zero-proxy fallback: paste `view-source:` or bookmarklet bundle via `parseSource`.
 *
 * Muxing Requirements:
 *   - None; video streams are muxed MP4. Original audio (`music.playUrl`) is offered
 *     separately or attached alongside photo posts.
 *
 * Maintenance:
 *   - Update the rehydration JSON paths in `parsePage` or stream mappings in
 *     `fromItem` if TikTok alters its SSR schema or CDN header requirements.
 */
import * as defaultCore from '../core.js';
import { resolveViaProxy as defaultResolveViaProxy, MetaMedia as defaultMetaMedia } from './shared.js';

export const META = {
  id: 'tiktok',
  bareHosts: ['tiktok.com'],
  proxyHosts: ['tiktok.com', 'tiktokcdn.com', 'tiktokcdn-us.com', 'tiktokcdn-eu.com', 'tiktokv.com', 'tiktokv.us', 'tiktokv.eu', 'ibyteimg.com', 'byteoversea.com', 'muscdn.com', 'ttwstatic.com'],
  cors: { metadata: 'direct', media: 'proxy', thumbs: 'proxy', noProxyLabel: 'needs proxy' },
  defaultAspect: '9/16',
};

export const proxyHosts = META.proxyHosts;

export function createAdapter(core = defaultCore) {
  const { CONFIG, NAV_HEADERS, Net, ExtractError, HINTS, Strategies, S, Item, Result, runStrategies, scriptJSON, jsonAfter, deepFindIn, uniqBy, firstLine } = core;
  const resolveViaProxy = core.resolveViaProxy || defaultResolveViaProxy;

  const TikTok = {
    ...META,
    name: 'TikTok',
    mono: 'TT',
    hosts: /(^|\.)tiktok\.com$/i,
    thumbHeaders(result) {
      return result.items.flatMap((i) => i.streams).find((s) => s.headers)?.headers || { Referer: 'https://www.tiktok.com/' };
    },
    match(u) {
      const host = u.hostname.toLowerCase(); const p = u.pathname;
      let mm = p.match(/^\/@([\w.-]*)\/(video|photo)\/(\d{6,})/);
      if (mm) return { kind: mm[2], user: mm[1], id: mm[3], url: `https://www.tiktok.com/@${mm[1] || 'i'}/${mm[2]}/${mm[3]}` };
      mm = p.match(/^\/(?:embed(?:\/v2)?|v|share\/video|player\/v1)\/(\d{6,})/);
      if (mm) return { kind: 'video', id: mm[1], url: `https://www.tiktok.com/@i/video/${mm[1]}` };
      if (/^(vm|vt)\.tiktok\.com$/.test(host) || /^\/t\//.test(p)) {
        const code = p.replace(/^\/(t\/)?/, '').split('/')[0];
        if (code) return { kind: 'short', id: code, needsResolve: true, url: /^(vm|vt)\./.test(host) ? `https://${host}/${code}/` : `https://www.tiktok.com/t/${code}/` };
      }
      return null;
    },
    describe(m) { return m.kind === 'short' ? 'Short link (resolved on analyse)' : `${m.kind === 'photo' ? 'Photo post' : 'Video'} · ${m.id}`; },
    async extract(m, ctx) {
      if (m.needsResolve) {
        if (Net.proxy.ok) m = (await resolveViaProxy(this, m, ctx, { ...NAV_HEADERS, 'User-Agent': CONFIG.desktopUA })) || m;
        else { const o = await this.viaOEmbed(m, ctx).catch(() => null); if (o?.id && /^\d+$/.test(o.id)) m = { ...m, kind: 'video', id: o.id, needsResolve: false, url: `https://www.tiktok.com/@i/video/${o.id}`, oembed: o }; }
      }
      return runStrategies(this, [
        { label: 'Video page rehydration JSON', needs: 'proxy', run: () => this.viaPage(m, ctx) },
        { label: 'oEmbed metadata (no streams)', needs: 'none', run: () => m.oembed || this.viaOEmbed(m, ctx) },
        Strategies.ytdlp(),
      ], m, ctx);
    },
    async viaPage(m, ctx) {
      if (m.needsResolve) throw new ExtractError('UNSUPPORTED_URL', 'Short link was not resolved.');
      let r = m.prefetched;
      if (!r || !/__UNIVERSAL_DATA_FOR_REHYDRATION__|SIGI_STATE/.test(r.data || '')) {
        r = await Net.request(`https://www.tiktok.com/@${m.user || 'i'}/video/${m.id}`, { via: 'proxy', signal: ctx.signal, headers: { ...NAV_HEADERS, 'User-Agent': CONFIG.desktopUA } });
      }
      if (r.status === 404) throw new ExtractError('NOT_FOUND', 'TikTok says this video does not exist.');
      return this.parsePage(r.data || '', m, r.cookies || '');
    },
    async viaOEmbed(m, ctx) {
      const target = m.needsResolve ? m.url : `https://www.tiktok.com/@${m.user || 'i'}/video/${m.id}`;
      const r = await Net.request(`https://www.tiktok.com/oembed?url=${encodeURIComponent(target)}`, { via: 'auto', type: 'json', signal: ctx.signal });
      if (!r.ok || !r.data || r.data.status_msg) throw new ExtractError(r.status === 400 || r.status === 404 ? 'NOT_FOUND' : 'HTTP', `oEmbed: ${r.data?.status_msg || 'HTTP ' + r.status}`);
      const d = r.data;
      return Result({ platform: 'tiktok', id: d.embed_product_id || m.id, url: m.url, title: d.title || '', author: d.author_unique_id ? '@' + d.author_unique_id : d.author_name || '', thumbnail: d.thumbnail_url || '' });
    },
    parsePage(html, m, cookies) {
      let item = null;
      const uni = jsonAfter(html, 'id="__UNIVERSAL_DATA_FOR_REHYDRATION__"');
      const detail = uni?.__DEFAULT_SCOPE__?.['webapp.video-detail'];
      if (detail) {
        if (detail.statusCode && !detail.itemInfo) throw this.statusError(detail);
        item = detail.itemInfo?.itemStruct || null;
      }
      if (!item) { const sigi = jsonAfter(html, 'id="SIGI_STATE"'); const mod = sigi?.ItemModule || {}; item = mod[m.id] || Object.values(mod)[0] || null; }
      if (!item) item = deepFindIn(scriptJSON(html), (o) => o.id === m.id && o.author && (o.video || o.imagePost));
      if (!item) throw new ExtractError('PARSE_FAILED', 'No video data in the TikTok page (TikTok may have served a captcha).', { hints: [HINTS.wait] });
      if (item.isContentClassified) throw new ExtractError('AGE_RESTRICTED', 'TikTok marks this post as age-restricted.');
      return this.fromItem(item, m, cookies);
    },
    statusError(d) {
      const code = d.statusCode; const msg = d.statusMsg || '';
      if (/private/i.test(msg) || code === 10216 || code === 10222) return new ExtractError('PRIVATE', 'This TikTok is private.');
      if (/not exist|deleted|removed|unavailable/i.test(msg) || code === 10204 || code === 10217) return new ExtractError('NOT_FOUND', 'TikTok says this video is unavailable.');
      return new ExtractError('PARSE_FAILED', `TikTok returned status ${code}${msg ? ': ' + msg : ''}.`);
    },
    fromItem(it, m, cookies) {
      const headers = { 'Referer': 'https://www.tiktok.com/', ...(cookies ? { 'Cookie': cookies } : {}) };
      const v = it.video || {}; const user = it.author?.uniqueId || (typeof it.author === 'string' ? it.author : '') || m.user || '';
      const items = []; const images = it.imagePost?.images;
      if (images && images.length) {
        for (const im of images) {
          const urls = uniqBy((im.imageURL?.urlList || []).filter(Boolean), (u) => u);
          if (!urls.length) continue;
          const pick = urls.find((u) => /\.jpe?g(\?|$)|format=jpe?g|-jpeg/i.test(u)) || urls[0];
          const streams = urls.map((u) => S({ kind: 'image', url: u, width: im.imageWidth, height: im.imageHeight, container: /webp/i.test(u) ? 'webp' : /heic/i.test(u) ? 'heic' : 'jpg', headers, via: 'proxy' }));
          streams.sort((a, b) => (b.url === pick) - (a.url === pick));
          items.push(Item({ type: 'image', thumbnail: pick, width: im.imageWidth, height: im.imageHeight, streams }));
        }
      } else {
        const streams = []; const W = v.width, H = v.height;
        if (v.playAddr) streams.push(S({ kind: 'muxed', url: v.playAddr, container: 'mp4', width: W, height: H, vcodec: /265|hev|bytevc/i.test(v.codecType || '') ? 'h265' : 'h264', acodec: 'aac', bitrate: v.bitrate, label: 'Original stream', note: 'No burned-in watermark', headers, via: 'proxy' }));
        for (const b of v.bitrateInfo || []) {
          const pa = b.PlayAddr || {}; const url = (pa.UrlList || [])[0];
          if (!url) continue;
          const hevc = /265|hvc|hev|bytevc/i.test(b.CodecType || '');
          streams.push(S({ kind: 'muxed', url, container: 'mp4', width: pa.Width || W, height: pa.Height || H, vcodec: hevc ? 'h265' : 'h264', acodec: 'aac', bitrate: b.Bitrate, size: +pa.DataSize || 0, label: b.GearName || '', headers, via: 'proxy' }));
        }
        if (v.downloadAddr && v.downloadAddr !== v.playAddr) streams.push(S({ kind: 'muxed', url: v.downloadAddr, container: 'mp4', width: W, height: H, vcodec: 'h264', acodec: 'aac', label: 'TikTok "save" file', note: 'Includes TikTok watermark', watermark: true, headers, via: 'proxy' }));
        if (streams.length) items.push(Item({ type: 'video', thumbnail: v.cover || v.originCover || v.dynamicCover || '', width: W, height: H, duration: v.duration || 0, streams }));
      }
      const mu = it.music;
      if (mu && mu.playUrl) {
        const audio = S({ kind: 'audio', url: mu.playUrl, container: /audio_mpeg|\.mp3/i.test(mu.playUrl) ? 'mp3' : 'm4a', acodec: /audio_mpeg|\.mp3/i.test(mu.playUrl) ? 'mp3' : 'aac', label: 'Original sound', note: [mu.title, mu.authorName].filter(Boolean).join(' · '), role: 'music', headers, via: 'proxy' });
        if (images && images.length) items.push(Item({ type: 'audio', thumbnail: mu.coverLarge || mu.coverMedium || mu.coverThumb || '', duration: mu.duration || 0, streams: [audio], label: mu.title }));
        else if (items[0]) items[0].streams.push(audio);
      }
      if (!items.length) throw new ExtractError('NO_MEDIA', 'This TikTok has no downloadable media in the page data.');
      return Result({ platform: 'tiktok', id: m.id, url: m.url, title: firstLine(it.desc) || `TikTok by @${user}`, author: user ? '@' + user : '', caption: it.desc || '',
        thumbnail: items[0].thumbnail, duration: v.duration || 0, items, notes: cookies ? [] : ['No TikTok cookie was captured; media requests may be refused.'] });
    },
    parseSource(html, m) { if (m.needsResolve) return null; try { return this.parsePage(html, m, ''); } catch { return null; } },
  };

  return TikTok;
}

const defaultAdapter = createAdapter();

export default defaultAdapter;
