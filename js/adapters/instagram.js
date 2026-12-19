/**
 * Instagram Platform Adapter
 * ==========================
 * Extraction Pattern:
 *   1. Resolve /share/... opaque links via proxy redirect (curl-like UA).
 *   2. Convert shortcode to numeric media_id using Instagram's base64 alphabet.
 *   3. Primary: logged-out GraphQL query (`PolarisLoggedOutDesktopWWWPostRootContentQuery`)
 *      using LSD token and `csrftoken` cookie scraped from https://www.instagram.com/.
 *   4. Fallback: /p/{code}/embed/captioned/ HTML page (`contextJSON` payload, or
 *      fallback <video>/<img> DOM elements).
 *   5. Fallback: post page HTML (`data-sjs` JSON blobs, legacy `_sharedData` /
 *      `__additionalDataLoaded`, then OpenGraph meta tags).
 *   6. Optional local yt-dlp bridge when installed alongside proxy/server.mjs.
 *
 * Token / Signature Handling:
 *   - Base64 shortcode -> BigInt media_id (trims 28-char private suffix if present).
 *   - Scrapes `LSD` token and `csrftoken` cookie from the homepage; sends
 *     X-IG-App-ID, X-ASBD-ID, X-FB-LSD, X-CSRFToken, and doc_id headers.
 *
 * CORS & Proxy Requirements:
 *   - No CORS headers on instagram.com.
 *   - cdninstagram.com sends `Cross-Origin-Resource-Policy: same-origin`, so even
 *     <img> thumbnails must travel through the proxy.
 *   - Zero-proxy fallback: paste `view-source:` or bookmarklet bundle via `parseSource`.
 *
 * Muxing Requirements:
 *   - None; `video_versions` are muxed MP4 streams. Carousels mix images and videos.
 *
 * Maintenance:
 *   - Update `C` (`appId`, `asbdId`, `docIdLoggedOut`) when Instagram rotates its web
 *     constants (compare yt-dlp instagram.py and cobalt services/instagram.js).
 */
import * as defaultCore from '../core.js';
import { resolveViaProxy as defaultResolveViaProxy, MetaMedia as defaultMetaMedia } from './shared.js';

export const META = {
  id: 'instagram',
  bareHosts: ['instagram.com', 'instagr.am', 'ddinstagram.com'],
  proxyHosts: ['instagram.com', 'cdninstagram.com', 'instagr.am', 'ddinstagram.com'],
  cors: { metadata: 'proxy', media: 'proxy', thumbs: 'proxy', noProxyLabel: 'needs proxy' },
};

export const proxyHosts = META.proxyHosts;

export function createAdapter(core = defaultCore) {
  const { NAV_HEADERS, Net, ExtractError, HINTS, Strategies, S, Item, Result, runStrategies, parseDoc, metaOf, scriptJSON, jsonAfter, deepFindIn, cookieValue, firstLine } = core;
  const resolveViaProxy = core.resolveViaProxy || defaultResolveViaProxy;
  const MetaMedia = core.MetaMedia || defaultMetaMedia;

  const IG_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
  function igShortcodeToPk(code) {
    if (code.length > 28) code = code.slice(0, -28); // private-post shortcodes carry a 28-char suffix
    let n = 0n;
    for (const ch of code) { const i = IG_ALPHABET.indexOf(ch); if (i < 0) return ''; n = n * 64n + BigInt(i); }
    return n.toString();
  }

  const Instagram = {
    ...META,
    name: 'Instagram',
    mono: 'IG',
    hosts: /(^|\.)(instagram\.com|instagr\.am|ddinstagram\.com)$/i,
    shortcodeToPk: igShortcodeToPk,
    /* UPDATE HERE when Instagram rotates its web constants (compare yt-dlp's
       instagram.py and cobalt's services/instagram.js). */
    C: {
      appId: '936619743392459',
      asbdId: '359341',
      docIdLoggedOut: '27130156389949648', // PolarisLoggedOutDesktopWWWPostRootContentQuery
    },
    match(u) {
      const p = u.pathname;
      // /share/... links carry an opaque code, not a shortcode: check them before
      // the /{username}/p/{code} form, which would otherwise read "share" as a username.
      let mm = p.match(/^\/share\/(?:(?:p|reels?|tv)\/)?([\w-]+)/i);
      if (mm) return { kind: 'share', id: mm[1], needsResolve: true, url: `https://www.instagram.com${p.replace(/\/?$/, '/')}` };
      mm = p.match(/^\/(?:[\w.]+\/)?(p|reels?|tv)\/([\w-]{5,})/i);
      if (mm) return { kind: /^reel/i.test(mm[1]) ? 'reel' : mm[1] === 'tv' ? 'igtv' : 'post', id: mm[2], url: `https://www.instagram.com/p/${mm[2]}/` };
      if (/^\/stories\//.test(p)) return { kind: 'story', unsupported: 'Stories need a logged-in session, so they are not supported.' };
      return null;
    },
    describe(m) { return { post: 'Post', reel: 'Reel', igtv: 'IGTV video', share: 'Share link (resolved on analyse)' }[m.kind] + (m.needsResolve ? '' : ` · ${m.id}`); },
    async extract(m, ctx) {
      if (m.needsResolve) m = (await resolveViaProxy(this, m, ctx, { 'User-Agent': 'curl/8.4.0', 'Accept': '*/*' })) || m;
      if (m.needsResolve) throw new ExtractError('PROXY_REQUIRED', 'Instagram share links can only be resolved through the proxy.', { hints: [HINTS.proxy, 'Or open the link in your browser and paste the final /p/ or /reel/ address.'], actions: ['settings'] });
      return runStrategies(this, [
        { label: 'Logged-out GraphQL (media_id)', needs: 'proxy', run: () => this.viaGraphQL(m, ctx) },
        { label: 'Embed page (/embed/captioned/)', needs: 'proxy', run: () => this.viaEmbed(m, ctx) },
        { label: 'Post page (embedded JSON, OpenGraph)', needs: 'proxy', run: () => this.viaPostPage(m, ctx) },
        Strategies.ytdlp(),
      ], m, ctx);
    },
    classify(r) {
      if (/\/accounts\/login|\/challenge\//.test(r.finalUrl || '')) return new ExtractError('RATE_LIMITED', 'Instagram redirected the proxy to its login page.', { hints: [HINTS.wait, HINTS.paste] });
      if (r.status === 404) return new ExtractError('NOT_FOUND', 'Instagram says this post does not exist.', { hints: [HINTS.public] });
      if (r.status === 429) return new ExtractError('RATE_LIMITED', 'Instagram is rate-limiting the proxy (HTTP 429).', { hints: [HINTS.wait] });
      return null;
    },
    async viaGraphQL(m, ctx) {
      const home = await Net.request('https://www.instagram.com/', { via: 'proxy', headers: NAV_HEADERS, signal: ctx.signal });
      const lsd = (home.data || '').match(/"LSD",\[\],\{"token":"([^"]+)"/)?.[1] || jsonAfter(home.data || '', 'id="__eqmc"')?.l || '';
      const csrf = cookieValue(home.cookies, 'csrftoken');
      const mediaId = igShortcodeToPk(m.id);
      if (!mediaId) throw new ExtractError('UNSUPPORTED_URL', 'Unrecognised Instagram shortcode.');
      const body = new URLSearchParams({
        lsd, fb_api_caller_class: 'RelayModern', fb_api_req_friendly_name: 'PolarisLoggedOutDesktopWWWPostRootContentQuery',
        server_timestamps: 'true', variables: JSON.stringify({ media_id: mediaId }), doc_id: this.C.docIdLoggedOut,
      }).toString();
      const r = await Net.request('https://www.instagram.com/api/graphql', {
        method: 'POST', via: 'proxy', type: 'json', body, signal: ctx.signal,
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded', 'X-IG-App-ID': this.C.appId, 'X-ASBD-ID': this.C.asbdId, 'X-IG-WWW-Claim': '0',
          'X-FB-Friendly-Name': 'PolarisLoggedOutDesktopWWWPostRootContentQuery', 'X-FB-LSD': lsd, 'X-CSRFToken': csrf, 'X-Requested-With': 'XMLHttpRequest',
          'Origin': 'https://www.instagram.com', 'Referer': m.url, 'Accept': '*/*', ...(home.cookies ? { 'Cookie': home.cookies } : {}),
        },
      });
      const known = this.classify(r); if (known) throw known;
      const media = r.data?.data?.xig_polaris_media;
      const product = media?.if_not_gated_logged_out;
      if (!product) {
        if (media) throw new ExtractError('LOGIN_REQUIRED', 'Instagram only shows this post to logged-in users.', { hints: [HINTS.public, HINTS.paste] });
        throw new ExtractError('PARSE_FAILED', 'GraphQL returned no media (doc_id may have rotated).');
      }
      return this.fromV1(product, m);
    },
    async viaEmbed(m, ctx) {
      const r = await Net.request(`https://www.instagram.com/p/${m.id}/embed/captioned/`, { via: 'proxy', headers: NAV_HEADERS, signal: ctx.signal });
      const known = this.classify(r); if (known) throw known;
      const res = this.parseEmbed(r.data || '', m);
      if (!res) throw new ExtractError('PARSE_FAILED', 'The embed page had no media data.');
      return res;
    },
    async viaPostPage(m, ctx) {
      const r = await Net.request(m.url, { via: 'proxy', headers: NAV_HEADERS, signal: ctx.signal });
      const known = this.classify(r); if (known) throw known;
      const res = this.parseAny(r.data || '', m);
      if (!res) throw new ExtractError('PARSE_FAILED', 'No media data in the post page.');
      return res;
    },
    parseEmbed(html, m) {
      const i = html.indexOf('"init",[],[');
      if (i >= 0) {
        const outer = jsonAfter(html, '"init",[],[', i - 1);
        try {
          const ctxJSON = outer?.contextJSON ? JSON.parse(outer.contextJSON) : null;
          const node = ctxJSON?.gql_data?.shortcode_media || ctxJSON?.gql_data?.xdt_shortcode_media || ctxJSON?.context?.media;
          if (node) return this.fromGraph(node, m);
        } catch { /* fall through */ }
      }
      if (!/EmbeddedMedia|embed/i.test(html)) return null;
      const doc = parseDoc(html);
      const video = doc.querySelector('video[src]')?.getAttribute('src');
      const img = doc.querySelector('img.EmbeddedMediaImage, .EmbeddedMedia img')?.getAttribute('src');
      if (!video && !img) return null;
      const caption = doc.querySelector('.Caption')?.textContent?.trim() || '';
      const user = doc.querySelector('.UsernameText, .Username')?.textContent?.trim() || '';
      const items = video
        ? [Item({ type: 'video', thumbnail: img || '', streams: [S({ kind: 'muxed', url: video, container: 'mp4', via: 'proxy' })] })]
        : [Item({ type: 'image', thumbnail: img, streams: [S({ kind: 'image', url: img, via: 'proxy' })] })];
      return Result({ platform: 'instagram', id: m.id, url: m.url, title: firstLine(caption) || 'Instagram post', author: user ? '@' + user : '', caption, thumbnail: img || '', items, notes: ['Parsed from embed HTML (first item only).'] });
    },
    parseAny(html, m) {
      const fromEmbed = this.parseEmbed(html, m);
      if (fromEmbed) return fromEmbed;
      const blobs = scriptJSON(html);
      const legacy = jsonAfter(html, "window.__additionalDataLoaded('extra',") || jsonAfter(html, 'window._sharedData = ');
      if (legacy) blobs.push({ data: legacy });
      let node = deepFindIn(blobs, (o) => o.xig_polaris_media && o.xig_polaris_media.if_not_gated_logged_out);
      if (node) return this.fromV1(node.xig_polaris_media.if_not_gated_logged_out, m);
      node = deepFindIn(blobs, (o) => o.xdt_shortcode_media || o.shortcode_media);
      if (node) return this.fromGraph(node.xdt_shortcode_media || node.shortcode_media, m);
      node = deepFindIn(blobs, (o) => o.code === m.id && (o.video_versions || o.image_versions2 || o.carousel_media));
      if (node) return this.fromV1(node, m);
      const meta = metaOf(parseDoc(html));
      if (meta.video || meta.image) {
        const items = meta.video
          ? [Item({ type: 'video', thumbnail: meta.image, streams: [S({ kind: 'muxed', url: meta.video, container: 'mp4', width: meta.width, height: meta.height, via: 'proxy' })] })]
          : [Item({ type: 'image', thumbnail: meta.image, streams: [S({ kind: 'image', url: meta.image, via: 'proxy' })] })];
        return Result({ platform: 'instagram', id: m.id, url: m.url, title: firstLine(meta.description || meta.title), caption: meta.description, thumbnail: meta.image, items, notes: ['Only OpenGraph preview tags were available (may be a reduced-size image).'] });
      }
      return null;
    },
    fromV1(node, m) {
      const items = MetaMedia.fromV1(node);
      if (!items.length) throw new ExtractError('NO_MEDIA', 'This post has no photos or videos.');
      const caption = node.caption?.text || '';
      const user = node.user?.username || node.owner?.username || '';
      return Result({ platform: 'instagram', id: m.id, url: m.url, title: firstLine(caption) || `Instagram ${m.kind || 'post'}`, author: user ? '@' + user : '', caption,
        thumbnail: items[0].thumbnail, duration: node.video_duration || items[0].duration || 0, items });
    },
    fromGraph(node, m) {
      const items = MetaMedia.fromGraph(node);
      if (!items.length) throw new ExtractError('NO_MEDIA', 'This post has no photos or videos.');
      const caption = MetaMedia.captionGraph(node);
      const user = node.owner?.username || '';
      return Result({ platform: 'instagram', id: m.id, url: m.url, title: firstLine(caption) || `Instagram ${m.kind || 'post'}`, author: user ? '@' + user : '', caption,
        thumbnail: items[0].thumbnail, duration: node.video_duration || 0, items });
    },
    parseSource(html, m) { return this.parseAny(html, m); },
  };

  return Instagram;
}

const defaultAdapter = createAdapter();

export const igShortcodeToPk = defaultAdapter.shortcodeToPk;
export default defaultAdapter;
