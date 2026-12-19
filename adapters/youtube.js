/**
 * YouTube Platform Adapter
 * ========================
 * Extraction Pattern:
 *   1. Thumbnails derived deterministically from the 11-char video ID (no network).
 *   2. Public oEmbed API (https://www.youtube.com/oembed) for title/author metadata.
 *   3. Innertube /youtubei/v1/player using the VISIONOS client profile to obtain
 *      unsigned streamingData URLs without executing YouTube's player JavaScript.
 *   4. Watch page HTML fallback parsing ytInitialPlayerResponse.
 *   5. Optional local yt-dlp bridge when installed alongside proxy/server.mjs.
 *
 * Token / Signature Handling:
 *   - Plain `f.url` streams are used directly.
 *   - `signatureCipher` / `cipher` and DRM / OTF streams are skipped (no player JS
 *     evaluation in browser); dubbed alternate audio tracks are skipped when a
 *     default track (`audioIsDefault`) is present.
 *
 * CORS & Proxy Requirements:
 *   - Metadata / thumbnails: direct CORS works for oEmbed and i.ytimg.com.
 *   - Player / watch page / media streams: youtube.com sends no CORS headers and
 *     googlevideo.com stream URLs are IP-bound to the requesting IP, so both metadata
 *     extraction and media downloads must travel through the same proxy (in 10 MiB
 *     Range slices to avoid throttling).
 *
 * Muxing Requirements:
 *   - 360p is typically muxed MP4. Higher resolutions are separate video-only and
 *     audio-only DASH streams merged in-browser via ffmpeg.wasm (-c copy).
 *
 * Maintenance:
 *   - If YouTube rotates client constants, update `C` below (mirroring yt-dlp's
 *     INNERTUBE_CLIENTS['visionos'] in yt_dlp/extractor/youtube/_base.py).
 */
(function (root, factory) {
  'use strict';
  const META = {
    id: 'youtube',
    bareHosts: ['youtube.com', 'youtu.be', 'youtube-nocookie.com'],
    proxyHosts: ['youtube.com', 'youtu.be', 'youtube-nocookie.com', 'ytimg.com', 'googlevideo.com', 'ggpht.com', 'googleusercontent.com'],
    cors: { metadata: 'direct', media: 'proxy', thumbs: 'direct', noProxyLabel: 'metadata only without proxy' },
  };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { ...META, createAdapter: (core) => factory(core, META) };
  } else {
    root.ExtractorAdapters.register(factory(root.ExtractorCore, META));
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (core, META) {
  'use strict';
  const { CONFIG, NAV_HEADERS, Net, ExtractError, HINTS, Strategies, S, Item, Result, runStrategies, mergeMeta, jsonAfter, parseMime } = core;

  const YouTube = {
    ...META,
    name: 'YouTube',
    mono: 'YT',
    hosts: /(^|\.)(youtube\.com|youtu\.be|youtube-nocookie\.com)$/i,
    /* UPDATE HERE: mirror INNERTUBE_CLIENTS['visionos'] from yt-dlp
       (yt_dlp/extractor/youtube/_base.py) if the player request starts failing. */
    C: {
      player: 'https://www.youtube.com/youtubei/v1/player?prettyPrint=false',
      clientId: 101,
      client: {
        clientName: 'VISIONOS', clientVersion: '1.02', deviceMake: 'Apple', deviceModel: 'RealityDevice17,1',
        osName: 'visionOS', osVersion: '26.5.23O471',
        userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 15_7_3) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.0 Safari/605.1.15',
      },
    },
    match(u) {
      const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
      let id = null, kind = 'video';
      if (host === 'youtu.be') id = u.pathname.split('/')[1];
      else if (u.pathname === '/watch' || u.pathname === '/watch/') id = u.searchParams.get('v');
      else {
        const mm = u.pathname.match(/^\/(shorts|live|embed|v|e)\/([\w-]{11})/);
        if (mm) { id = mm[2]; kind = mm[1] === 'shorts' ? 'short' : mm[1] === 'live' ? 'live' : 'video'; }
      }
      if (id && /^[\w-]{11}$/.test(id)) return { kind, id, url: `https://www.youtube.com/watch?v=${id}` };
      if (/^\/(playlist|@|channel\/|c\/|user\/|results|feed)/.test(u.pathname)) return { kind: 'channel', unsupported: "Playlists, channels and search pages aren't supported. Paste a single video link." };
      return null;
    },
    describe(m) { return `${{ video: 'Video', short: 'Short', live: 'Live / premiere' }[m.kind] || 'Video'} · ${m.id}`; },
    covers(id) {
      return [
        { url: `https://i.ytimg.com/vi/${id}/maxresdefault.jpg`, width: 1280, height: 720, label: 'Max' },
        { url: `https://i.ytimg.com/vi/${id}/sddefault.jpg`, width: 640, height: 480, label: 'SD' },
        { url: `https://i.ytimg.com/vi/${id}/hqdefault.jpg`, width: 480, height: 360, label: 'HQ' },
      ];
    },
    async extract(m, ctx) {
      return runStrategies(this, [
        { label: 'Thumbnails from video ID', needs: 'none', run: async () => Result({ platform: 'youtube', id: m.id, url: m.url, thumbnail: `https://i.ytimg.com/vi/${m.id}/hqdefault.jpg`, covers: this.covers(m.id) }) },
        { label: 'oEmbed metadata', needs: 'none', run: () => this.viaOEmbed(m, ctx) },
        { label: 'Innertube player (VISIONOS client, no player JS)', needs: 'proxy', run: () => this.viaInnertube(m, ctx) },
        { label: 'Watch page (ytInitialPlayerResponse)', needs: 'proxy', run: () => this.viaWatchPage(m, ctx) },
        Strategies.ytdlp(),
      ], m, ctx);
    },
    async viaOEmbed(m, ctx) {
      const r = await Net.request(`https://www.youtube.com/oembed?format=json&url=${encodeURIComponent(m.url)}`, { via: 'auto', type: 'json', signal: ctx.signal });
      if (!r.ok || !r.data) throw new ExtractError(r.status === 404 ? 'NOT_FOUND' : r.status === 401 ? 'PRIVATE' : 'HTTP', `oEmbed answered HTTP ${r.status}.`);
      return Result({ platform: 'youtube', id: m.id, url: m.url, title: r.data.title || '', author: r.data.author_name || '', thumbnail: r.data.thumbnail_url || '' });
    },
    async viaInnertube(m, ctx) {
      const C = this.C;
      const body = JSON.stringify({
        context: { client: { ...C.client, hl: 'en', gl: 'US', timeZone: 'UTC', utcOffsetMinutes: 0 } },
        videoId: m.id,
        playbackContext: { contentPlaybackContext: { html5Preference: 'HTML5_PREF_WANTS' } },
        contentCheckOk: true, racyCheckOk: true,
      });
      const r = await Net.request(C.player, {
        method: 'POST', via: 'proxy', type: 'json', body, signal: ctx.signal,
        headers: { 'Content-Type': 'application/json', 'User-Agent': C.client.userAgent, 'X-YouTube-Client-Name': String(C.clientId), 'X-YouTube-Client-Version': C.client.clientVersion, 'Origin': 'https://www.youtube.com' },
      });
      if (!r.data) throw new ExtractError(r.status === 429 ? 'RATE_LIMITED' : 'PARSE_FAILED', `Player endpoint answered HTTP ${r.status} without JSON.`);
      return this.fromPlayerResponse(r.data, m, { 'User-Agent': C.client.userAgent });
    },
    async viaWatchPage(m, ctx) {
      const r = await Net.request(`https://www.youtube.com/watch?v=${m.id}&hl=en&has_verified=1&bpctr=9999999999`, {
        via: 'proxy', signal: ctx.signal, headers: { ...NAV_HEADERS, 'User-Agent': CONFIG.desktopUA, 'Cookie': 'SOCS=CAI; PREF=hl=en&tz=UTC' },
      });
      const pr = jsonAfter(r.data || '', 'ytInitialPlayerResponse = ') || jsonAfter(r.data || '', 'ytInitialPlayerResponse');
      if (!pr) throw new ExtractError('PARSE_FAILED', 'No ytInitialPlayerResponse on the watch page.');
      try { return this.fromPlayerResponse(pr, m, { 'User-Agent': CONFIG.desktopUA }); }
      catch (e) {
        const vd = pr.videoDetails;
        if (vd && (e.code === 'PARSE_FAILED' || e.code === 'NO_MEDIA')) {
          return Result({ platform: 'youtube', id: m.id, url: m.url, title: vd.title || '', author: vd.author || '', duration: +vd.lengthSeconds || 0, caption: vd.shortDescription || '', notes: [e.message] });
        }
        throw e;
      }
    },
    fromPlayerResponse(pr, m, headers) {
      const ps = pr.playabilityStatus || {};
      if (ps.status && ps.status !== 'OK') throw this.playabilityError(ps);
      const vd = pr.videoDetails || {}; const sd = pr.streamingData || {};
      const list = [...(sd.formats || []).map((f) => [f, 'muxed']), ...(sd.adaptiveFormats || []).map((f) => [f, null])];
      let ciphered = 0;
      const hasDefaultTrack = list.some(([f]) => f.audioTrack?.audioIsDefault);
      const streams = [];
      for (const [f, forced] of list) {
        if (!f.url) { if (f.signatureCipher || f.cipher) ciphered++; continue; }
        if (f.drmFamilies || f.type === 'FORMAT_STREAM_TYPE_OTF') continue;
        if (hasDefaultTrack && f.audioTrack && !f.audioTrack.audioIsDefault) continue; // skip dubbed / alternate-language audio
        const { container, vcodec, acodec } = parseMime(f.mimeType);
        const kind = forced || (vcodec && acodec ? 'muxed' : vcodec ? 'video' : 'audio');
        streams.push(S({
          kind, url: f.url, container: kind === 'audio' && container === 'mp4' ? 'm4a' : container, vcodec, acodec,
          width: f.width, height: f.height, fps: f.fps, bitrate: f.averageBitrate || f.bitrate, size: +f.contentLength || 0,
          label: f.qualityLabel || '', headers, via: 'proxy', chunked: true, itag: f.itag,
        }));
      }
      if (!streams.length) {
        const live = !!sd.hlsManifestUrl;
        throw new ExtractError(ciphered ? 'PARSE_FAILED' : 'NO_MEDIA',
          ciphered ? `All ${ciphered} formats are signature-protected. Deciphering them requires running YouTube's player JavaScript.` : live ? 'Only a live HLS stream is offered, which this app does not record.' : 'YouTube returned no downloadable formats.',
          { hints: [HINTS.ytdlp] });
      }
      const thumbs = vd.thumbnail?.thumbnails || [];
      return Result({
        platform: 'youtube', id: m.id, url: m.url, title: vd.title || '', author: vd.author || '', caption: vd.shortDescription || '',
        duration: +vd.lengthSeconds || 0, thumbnail: thumbs[thumbs.length - 1]?.url || '',
        items: [Item({ type: 'video', streams, duration: +vd.lengthSeconds || 0 })],
        notes: ciphered ? [`${ciphered} signature-protected formats were skipped.`] : [],
      });
    },
    playabilityError(ps) {
      const reason = [ps.reason, (ps.messages || []).join(' '), ps.errorScreen?.playerErrorMessageRenderer?.subreason?.simpleText].filter(Boolean).join(' · ') || ps.status;
      const r = reason.toLowerCase();
      let code = 'PARSE_FAILED';
      if (/not a bot|unusual traffic|confirm you/.test(r)) code = 'RATE_LIMITED';
      else if (/age|inappropriate/.test(r)) code = 'AGE_RESTRICTED';
      else if (/private/.test(r)) code = 'PRIVATE';
      else if (/unavailable|removed|does not exist|terminated|no longer/.test(r)) code = 'NOT_FOUND';
      else if (ps.status === 'LOGIN_REQUIRED') code = 'LOGIN_REQUIRED';
      else if (ps.status === 'LIVE_STREAM_OFFLINE') code = 'NO_MEDIA';
      return new ExtractError(code, `YouTube: ${reason}`, {
        hints: code === 'RATE_LIMITED' ? [HINTS.wait, HINTS.ytdlp] : code === 'AGE_RESTRICTED' || code === 'LOGIN_REQUIRED' ? ['This video needs a signed-in session, which this tool does not use.'] : [],
      });
    },
    parseSource(html, m) {
      const pr = jsonAfter(html, 'ytInitialPlayerResponse = ') || jsonAfter(html, 'ytInitialPlayerResponse');
      if (!pr) return null;
      const meta = Result({ platform: 'youtube', id: m.id, url: m.url, title: pr.videoDetails?.title || '', author: pr.videoDetails?.author || '', thumbnail: `https://i.ytimg.com/vi/${m.id}/hqdefault.jpg`, covers: this.covers(m.id) });
      try { return mergeMeta(this.fromPlayerResponse(pr, m, null), meta); }
      catch (e) { meta.partial = true; meta.partialReason = e; return meta; }
    },
  };

  return YouTube;
});
