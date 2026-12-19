/**
 * A small fake internet for the browser tests. It intercepts:
 *   - {app}/proxy?url=&h=...  emulates proxy/server.mjs (allowlist, headers, cookies, redirects)
 *   - direct cross-origin requests (syndication, oEmbed, CDNs) with realistic CORS behaviour
 *   - the ffmpeg.wasm CDN, served from a local copy of @ffmpeg/core
 * Fixture payloads mirror the shapes the real platforms returned when the
 * adapters were written; update them together with an adapter.
 */
const fs = require('fs');
const path = require('path');

const YT_ID = 'aBcDeFgHiJk';
const IG_CODE = 'C9x1yZ2abcd';        // carousel via GraphQL
const IG_REEL = 'DAbCdEfGhIj';        // GraphQL gated → embed fallback
const TT_ID = '7400000000000000001';
const TT_PHOTO = '7400000000000000002';
const FB_ID = '1234567890123';
const X_ID = '1800000000000000001';
const TH_CODE = 'DFixtureAbC';

function xToken(id) { return ((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, ''); }
function igPk(code) { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'; let n = 0n; for (const c of code) n = n * 64n + BigInt(A.indexOf(c)); return n.toString(); }

function create(fxDir, { ffmpegDir } = {}) {
  const file = (n) => fs.readFileSync(path.join(fxDir, n));
  const size = (n) => fs.statSync(path.join(fxDir, n)).size;
  const log = [];

  /* ---- media on fake CDNs: URL (without query) → [file, mime, rules] ---- */
  const media = new Map();
  const add = (url, f, mime, rules = {}) => media.set(url.split('?')[0], { f, mime, ...rules });
  // YouTube (googlevideo needs the proxy; IP-bound in reality)
  const gv = (itag) => `https://rr3---sn-fixture.googlevideo.com/videoplayback?expire=1999999999&itag=${itag}&id=o-fixture&source=youtube`;
  add(`https://rr3---sn-fixture.googlevideo.com/videoplayback`, null, null, { yt: true });
  add(`https://i.ytimg.com/vi/${YT_ID}/hqdefault.jpg`, 'thumb.jpg', 'image/jpeg', { cors: true });
  add(`https://i.ytimg.com/vi/${YT_ID}/maxresdefault.jpg`, 'cover720.jpg', 'image/jpeg', { cors: true });
  add(`https://i.ytimg.com/vi/${YT_ID}/sddefault.jpg`, 'thumb.jpg', 'image/jpeg', { cors: true });
  // Instagram / Threads CDN (CORP same-origin → proxy only)
  const ig = (n) => `https://scontent-lhr8-1.cdninstagram.com/v/t51.29350-15/${n}?stp=dst-jpg_e35&_nc_ht=scontent-lhr8-1.cdninstagram.com&oh=00_fixture&oe=67000000`;
  add(ig('img1_1080.jpg'), 'img1.jpg', 'image/jpeg', { corp: true });
  add(ig('img1_640.jpg'), 'img1.jpg', 'image/jpeg', { corp: true });
  add(ig('img2_1080.jpg'), 'img2.jpg', 'image/jpeg', { corp: true });
  add(ig('vthumb.jpg'), 'thumb.jpg', 'image/jpeg', { corp: true });
  add(`https://scontent-lhr8-1.cdninstagram.com/o1/v/t16/f2/m86/clip.mp4`, 'muxed360.mp4', 'video/mp4', { corp: true });
  add(`https://scontent-lhr8-1.cdninstagram.com/o1/v/t16/f2/m86/reel.mp4`, 'muxed360.mp4', 'video/mp4', { corp: true });
  // TikTok CDN: needs tt_chain_token cookie + tiktok Referer
  const tt = { tiktok: true };
  add(`https://v16-webapp-prime.tiktok.com/video/tos/useast2a/play.mp4`, 'muxed360.mp4', 'video/mp4', tt);
  add(`https://v16-webapp-prime.tiktok.com/video/tos/useast2a/540.mp4`, 'muxed360.mp4', 'video/mp4', tt);
  add(`https://v16-webapp-prime.tiktok.com/video/tos/useast2a/download.mp4`, 'muxed360.mp4', 'video/mp4', { ...tt, watermark: true });
  add(`https://p16-sign.tiktokcdn-us.com/obj/cover.jpeg`, 'thumb.jpg', 'image/jpeg', tt);
  add(`https://p16-sign.tiktokcdn-us.com/obj/photo1.jpeg`, 'img1.jpg', 'image/jpeg', tt);
  add(`https://p16-sign.tiktokcdn-us.com/obj/photo1.webp`, 'img1.jpg', 'image/webp', tt);
  add(`https://p16-sign.tiktokcdn-us.com/obj/photo2.jpeg`, 'img2.jpg', 'image/jpeg', tt);
  add(`https://sf16-ies-music.tiktokcdn.com/obj/ies-music/sound.m4a`, 'aonly.m4a', 'audio/mp4', tt);
  // Facebook CDN
  const fb = (n) => `https://video-lhr8-1.xx.fbcdn.net/o1/v/t2/f2/m69/${n}`;
  add(fb('hd.mp4'), 'muxed360.mp4', 'video/mp4');
  add(fb('sd.mp4'), 'muxed360.mp4', 'video/mp4');
  add(fb('dash_v720.mp4'), 'vonly720.mp4', 'video/mp4');
  add(fb('dash_a.mp4'), 'aonly.m4a', 'audio/mp4');
  add(fb('other_hd.mp4'), 'img2.jpg', 'video/mp4'); // wrong video: must never be picked
  add(`https://scontent-lhr8-1.xx.fbcdn.net/v/t15.5256-10/fb_thumb.jpg`, 'thumb.jpg', 'image/jpeg');
  // X (CORS-enabled CDNs)
  add(`https://video.twimg.com/ext_tw_video/1800/pu/vid/avc1/640x360/low.mp4`, 'muxed360.mp4', 'video/mp4', { cors: true });
  add(`https://video.twimg.com/ext_tw_video/1800/pu/vid/avc1/1280x720/high.mp4`, 'muxed360.mp4', 'video/mp4', { cors: true });
  add(`https://pbs.twimg.com/ext_tw_video_thumb/1800/pu/img/thumb.jpg`, 'thumb.jpg', 'image/jpeg', { cors: true });
  add(`https://pbs.twimg.com/media/GFixturePhoto`, 'img1.jpg', 'image/jpeg', { cors: true });
  // Direct file test (no CORS, not on the proxy allowlist)
  add(`https://files.example.org/clip.mp4`, 'muxed360.mp4', 'video/mp4');
  add(`https://cors.example.org/song.m4a`, 'aonly.m4a', 'audio/mp4', { cors: true });

  /* ---- pages / API payloads ---- */
  const ytPlayer = {
    playabilityStatus: { status: 'OK' },
    videoDetails: { videoId: YT_ID, title: 'Fixture: Test Pattern Session', author: 'Fixture Channel', lengthSeconds: '3', shortDescription: 'A three second test pattern.\nSecond line.',
      thumbnail: { thumbnails: [{ url: `https://i.ytimg.com/vi/${YT_ID}/hqdefault.jpg`, width: 480, height: 360 }] } },
    streamingData: {
      formats: [{ itag: 18, url: gv(18), mimeType: 'video/mp4; codecs="avc1.42001E, mp4a.40.2"', width: 640, height: 360, qualityLabel: '360p', bitrate: 870000, contentLength: String(size('muxed360.mp4')) }],
      adaptiveFormats: [
        { itag: 137, signatureCipher: 's=AOq0QJ8w&sp=sig&url=https%3A%2F%2Frr3---sn-fixture.googlevideo.com%2Fvideoplayback%3Fitag%3D137', mimeType: 'video/mp4; codecs="avc1.640028"', width: 1920, height: 1080, qualityLabel: '1080p' },
        { itag: 136, url: gv(136), mimeType: 'video/mp4; codecs="avc1.4d401f"', width: 1280, height: 720, fps: 25, qualityLabel: '720p', bitrate: 2600000, averageBitrate: 2500000, contentLength: String(size('vonly720.mp4')) },
        { itag: 244, url: gv(244), mimeType: 'video/webm; codecs="vp9"', width: 854, height: 480, fps: 25, qualityLabel: '480p', bitrate: 300000, contentLength: String(size('vonly480.webm')) },
        { itag: 140, url: gv(140), mimeType: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 130000, averageBitrate: 128000, contentLength: String(size('aonly.m4a')), audioTrack: { displayName: 'English original', audioIsDefault: true } },
        { itag: 251, url: gv(251), mimeType: 'audio/webm; codecs="opus"', bitrate: 70000, averageBitrate: 64000, contentLength: String(size('aonly.webm')), audioTrack: { displayName: 'English original', audioIsDefault: true } },
        { itag: 139, url: gv(139) + '&xtags=dub', mimeType: 'audio/mp4; codecs="mp4a.40.5"', bitrate: 50000, contentLength: '1000', audioTrack: { displayName: 'Spanish (dubbed)', audioIsDefault: false } },
      ],
    },
  };
  const ytFiles = { 18: ['muxed360.mp4', 'video/mp4'], 136: ['vonly720.mp4', 'video/mp4'], 244: ['vonly480.webm', 'video/webm'], 140: ['aonly.m4a', 'audio/mp4'], 251: ['aonly.webm', 'audio/webm'] };

  const igCarousel = {
    code: IG_CODE, pk: igPk(IG_CODE), media_type: 8,
    caption: { text: 'Fixture carousel: two photos and a clip ✨\n#fixture' },
    user: { username: 'fixture.user' },
    carousel_media: [
      { media_type: 1, original_width: 1080, original_height: 1350, image_versions2: { candidates: [{ url: ig('img1_640.jpg'), width: 640, height: 800 }, { url: ig('img1_1080.jpg'), width: 1080, height: 1350 }] } },
      { media_type: 2, original_width: 640, original_height: 360, video_duration: 3.0, has_audio: true, image_versions2: { candidates: [{ url: ig('vthumb.jpg'), width: 480, height: 360 }] },
        video_versions: [{ type: 101, url: 'https://scontent-lhr8-1.cdninstagram.com/o1/v/t16/f2/m86/clip.mp4?efg=fixture', width: 640, height: 360 }] },
      { media_type: 1, original_width: 1080, original_height: 1080, image_versions2: { candidates: [{ url: ig('img2_1080.jpg'), width: 1080, height: 1080 }] } },
    ],
  };
  const igEmbedCtx = { context: {}, gql_data: { shortcode_media: { __typename: 'GraphVideo', shortcode: IG_REEL, is_video: true, video_url: 'https://scontent-lhr8-1.cdninstagram.com/o1/v/t16/f2/m86/reel.mp4?efg=x', display_url: ig('vthumb.jpg'),
    dimensions: { width: 640, height: 360 }, video_duration: 3.0, owner: { username: 'fixture.reels' }, edge_media_to_caption: { edges: [{ node: { text: 'Fixture reel from the embed page' } }] } } } };
  const igEmbedHTML = `<!DOCTYPE html><html><head><title>Instagram</title></head><body class="embed"><div class="EmbeddedMedia"></div>
<script>requireLazy(["ServerJS"],function(s){(new s()).handle({"require":[["PolarisEmbedSimple","init",[],[${JSON.stringify({ contextJSON: JSON.stringify(igEmbedCtx), embedOptions: {} })}]],["Other","x",[],[]]]});});</script></body></html>`;

  const ttItem = {
    id: TT_ID, desc: 'Fixture dance with a test pattern #fixture', createTime: '1700000000',
    author: { uniqueId: 'fixture.dancer', nickname: 'Fixture Dancer' },
    video: { width: 640, height: 360, duration: 3, ratio: '360p', codecType: 'h264', bitrate: 870000,
      playAddr: 'https://v16-webapp-prime.tiktok.com/video/tos/useast2a/play.mp4?a=1988&bti=fixture&mime_type=video_mp4',
      downloadAddr: 'https://v16-webapp-prime.tiktok.com/video/tos/useast2a/download.mp4?a=1988&watermark=1',
      cover: 'https://p16-sign.tiktokcdn-us.com/obj/cover.jpeg?x-expires=1999999999',
      bitrateInfo: [{ GearName: 'normal_540_0', Bitrate: 800000, QualityType: 20, CodecType: 'h264', PlayAddr: { Width: 640, Height: 360, DataSize: String(size('muxed360.mp4')), UrlList: ['https://v16-webapp-prime.tiktok.com/video/tos/useast2a/540.mp4?a=1988'] } }] },
    music: { id: '1', title: 'original sound - fixture.dancer', authorName: 'Fixture Dancer', duration: 3, playUrl: 'https://sf16-ies-music.tiktokcdn.com/obj/ies-music/sound.m4a', coverLarge: 'https://p16-sign.tiktokcdn-us.com/obj/cover.jpeg' },
  };
  const ttPhoto = {
    id: TT_PHOTO, desc: 'Fixture photo mode post', author: { uniqueId: 'fixture.dancer' }, video: { duration: 0 },
    imagePost: { images: [
      { imageWidth: 1080, imageHeight: 1350, imageURL: { urlList: ['https://p16-sign.tiktokcdn-us.com/obj/photo1.webp?x=1', 'https://p16-sign.tiktokcdn-us.com/obj/photo1.jpeg?x=1'] } },
      { imageWidth: 1080, imageHeight: 1080, imageURL: { urlList: ['https://p16-sign.tiktokcdn-us.com/obj/photo2.jpeg?x=1'] } },
    ] },
    music: { title: 'Fixture tune', authorName: 'Someone', duration: 3, playUrl: 'https://sf16-ies-music.tiktokcdn.com/obj/ies-music/sound.m4a' },
  };
  const ttPage = (item) => `<!DOCTYPE html><html><head><title>TikTok</title></head><body><div id="app"></div>
<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__" type="application/json">${JSON.stringify({ __DEFAULT_SCOPE__: { 'webapp.app-context': { language: 'en' }, 'webapp.video-detail': { statusCode: 0, statusMsg: '', itemInfo: { itemStruct: item } } } })}</script></body></html>`;

  const mpd = `<?xml version="1.0"?>\n<MPD xmlns="urn:mpeg:dash:schema:mpd:2011" minBufferTime="PT1.500S" type="static" mediaPresentationDuration="PT3.0S" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011"><Period duration="PT3.0S"><AdaptationSet segmentAlignment="true" maxWidth="1280" maxHeight="720" maxFrameRate="25" par="16:9" lang="und" subsegmentAlignment="true" subsegmentStartsWithSAP="1"><Representation id="v1" mimeType="video/mp4" codecs="avc1.64001F" width="1280" height="720" frameRate="25" sar="1:1" startWithSAP="1" bandwidth="1500000" FBQualityClass="hd" FBQualityLabel="720p"><BaseURL>${fb('dash_v720.mp4')}?_nc_cat=1&amp;efg=fixture</BaseURL><SegmentBase indexRange="808-875"><Initialization range="0-807"/></SegmentBase></Representation></AdaptationSet><AdaptationSet lang="und" segmentAlignment="true" subsegmentAlignment="true" subsegmentStartsWithSAP="1"><Representation id="a1" mimeType="audio/mp4" codecs="mp4a.40.5" audioSamplingRate="44100" startWithSAP="1" bandwidth="64000"><AudioChannelConfiguration schemeIdUri="urn:mpeg:dash:23003:3:audio_channel_configuration:2011" value="2"/><BaseURL>${fb('dash_a.mp4')}?_nc_cat=1&amp;efg=fixture</BaseURL><SegmentBase indexRange="824-891"><Initialization range="0-823"/></SegmentBase></Representation></AdaptationSet></Period></MPD>`;
  const fbVideoBlob = { videoId: FB_ID, id: FB_ID, playable_duration_in_ms: 3000, browser_native_hd_url: fb('hd.mp4') + '?_nc_cat=1&efg=hd', browser_native_sd_url: fb('sd.mp4') + '?_nc_cat=1&efg=sd',
    dash_manifest_xml_string: mpd, preferred_thumbnail: { image: { uri: 'https://scontent-lhr8-1.xx.fbcdn.net/v/t15.5256-10/fb_thumb.jpg?stp=dst-jpg' } } };
  const fbOther = { videoId: '999999999999', id: '999999999999', playable_duration_in_ms: 60000, browser_native_hd_url: fb('other_hd.mp4') + '?x=1' };
  const fbPage = `<!DOCTYPE html><html><head><title>Fixture river timelapse | Facebook</title>
<meta property="og:title" content="Fixture river timelapse | Facebook"><meta property="og:description" content="Three seconds of test pattern by the river."><meta property="og:image" content="https://scontent-lhr8-1.xx.fbcdn.net/v/t15.5256-10/fb_thumb.jpg?stp=dst-jpg">
</head><body><script type="application/json" data-content-len="10" data-sjs>${JSON.stringify({ require: [['ScheduledServerJS', 'handle', null, [{ __bbox: { require: [['RelayPrefetchedStreamCache', 'next', [], ['adp_x', { __bbox: { result: { data: { video: fbVideoBlob } } } }]]] } }]]] })}</script>
${'<div>padding</div>'.repeat(200)}<script type="application/json" data-sjs>${JSON.stringify({ recs: [fbOther] })}</script></body></html>`;

  const xSyndication = {
    __typename: 'Tweet', id_str: X_ID, lang: 'en', text: 'Fixture post with a clip and a photo https://t.co/abc123',
    user: { name: 'Fixture Dev', screen_name: 'fixture_dev' },
    mediaDetails: [
      { type: 'video', media_url_https: 'https://pbs.twimg.com/ext_tw_video_thumb/1800/pu/img/thumb.jpg', original_info: { width: 1280, height: 720 },
        video_info: { aspect_ratio: [16, 9], duration_millis: 3000, variants: [
          { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/ext_tw_video/1800/pu/pl/playlist.m3u8?tag=12' },
          { bitrate: 832000, content_type: 'video/mp4', url: 'https://video.twimg.com/ext_tw_video/1800/pu/vid/avc1/640x360/low.mp4?tag=12' },
          { bitrate: 2176000, content_type: 'video/mp4', url: 'https://video.twimg.com/ext_tw_video/1800/pu/vid/avc1/1280x720/high.mp4?tag=12' },
        ] } },
      { type: 'photo', media_url_https: 'https://pbs.twimg.com/media/GFixturePhoto.jpg', original_info: { width: 1080, height: 1350 }, sizes: { large: { w: 1080, h: 1350 }, medium: { w: 960, h: 1200 }, small: { w: 544, h: 680 } } },
    ],
  };

  const thPost = {
    pk: '3500000000000000001', code: TH_CODE, media_type: 8, user: { username: 'fixture.writer', profile_pic_url: 'https://scontent.cdninstagram.com/v/t51.2885-19/pic.jpg' },
    caption: { text: 'Fixture thread: a photo and a clip' },
    carousel_media: [
      { media_type: 1, original_width: 1080, original_height: 1350, image_versions2: { candidates: [{ url: ig('img1_1080.jpg'), width: 1080, height: 1350 }] } },
      { media_type: 2, original_width: 640, original_height: 360, video_versions: [{ type: 101, url: 'https://scontent-lhr8-1.cdninstagram.com/o1/v/t16/f2/m86/clip.mp4?efg=th', width: 640, height: 360 }], image_versions2: { candidates: [{ url: ig('vthumb.jpg'), width: 480, height: 360 }] } },
    ],
  };
  const thPage = `<!DOCTYPE html><html><head><meta property="og:image" content="https://scontent.cdninstagram.com/v/t51.2885-19/pic.jpg"></head><body>
<script type="application/json" data-content-len="1" data-sjs>${JSON.stringify({ require: [['ScheduledServerJS', 'handle', null, [{ __bbox: { require: [['RelayPrefetchedStreamCache', 'next', [], ['adp_BarcelonaPostPageQueryRelayPreloader', { __bbox: { complete: true, result: { data: { data: { edges: [{ node: { thread_items: [{ post: thPost }] } }] } } } } }]]] } }]]] })}</script></body></html>`;

  /* ---- request handler: returns {status, headers, body, finalUrl, cookies} ---- */
  function handle(target, { method = 'GET', headers = {}, body = null, via }) {
    const u = new URL(target);
    const key = u.origin + u.pathname;
    const H = Object.fromEntries(Object.entries(headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
    log.push({ via, method, url: target, headers: H, body: body ? String(body).slice(0, 400) : null });
    const json = (o, extra = {}) => ({ status: 200, headers: { 'content-type': 'application/json; charset=utf-8', ...extra }, body: Buffer.from(JSON.stringify(o)) });
    const html = (s, extra = {}) => ({ status: 200, headers: { 'content-type': 'text/html; charset=utf-8', ...extra }, body: Buffer.from(s) });

    // ---- YouTube
    if (key === 'https://www.youtube.com/oembed') {
      return json({ title: 'Fixture: Test Pattern Session', author_name: 'Fixture Channel', thumbnail_url: `https://i.ytimg.com/vi/${YT_ID}/hqdefault.jpg`, type: 'video' }, { cors: '1' });
    }
    if (key === 'https://www.youtube.com/youtubei/v1/player') {
      const b = JSON.parse(body || '{}');
      if (b.context?.client?.clientName !== 'VISIONOS' || H['x-youtube-client-name'] !== '101' || b.videoId !== YT_ID) return json({ playabilityStatus: { status: 'ERROR', reason: 'Fixture: wrong client' } });
      return json(ytPlayer);
    }
    if (key === 'https://rr3---sn-fixture.googlevideo.com/videoplayback') {
      if (via !== 'proxy') return { status: 403, headers: {}, body: Buffer.from('') };
      const itag = u.searchParams.get('itag'); const f = ytFiles[itag];
      if (!f) return { status: 404, headers: {}, body: Buffer.from('') };
      return ranged(file(f[0]), f[1], H.range);
    }
    // ---- Instagram
    if (key === 'https://www.instagram.com/') {
      return html(`<html><head></head><body><script>requireLazy([],function(){});</script><script type="application/json" data-sjs>{"require":[["ServerJS","define",null,[["LSD",[],{"token":"AVqFixtureLSD"},323]]]]}</script></body></html>`, { cookies: 'csrftoken=FixtureCSRF; mid=Zfixture; ig_did=ABC' });
    }
    if (key === 'https://www.instagram.com/api/graphql') {
      const p = new URLSearchParams(String(body || ''));
      const vars = JSON.parse(p.get('variables') || '{}');
      if (p.get('lsd') !== 'AVqFixtureLSD' || H['x-csrftoken'] !== 'FixtureCSRF' || H['x-ig-app-id'] !== '936619743392459' || !p.get('doc_id')) return { status: 400, headers: { 'content-type': 'application/json' }, body: Buffer.from('{"message":"fixture: bad request","status":"fail"}') };
      if (vars.media_id === igPk(IG_CODE)) return json({ data: { xig_polaris_media: { if_not_gated_logged_out: igCarousel } }, extensions: { is_final: true } });
      return json({ data: { xig_polaris_media: null }, extensions: { is_final: true } });
    }
    if (key === `https://www.instagram.com/p/${IG_REEL}/embed/captioned/`) return html(igEmbedHTML);
    if (key.startsWith('https://www.instagram.com/p/') && key.endsWith('/embed/captioned/')) return { status: 404, headers: { 'content-type': 'text/html' }, body: Buffer.from('<html>Not found</html>') };
    if (key === 'https://www.instagram.com/share/reel/BAfixtureShare/') return { redirect: `https://www.instagram.com/reel/${IG_REEL}/?igsh=fixture`, status: 301 };
    if (key === `https://www.instagram.com/reel/${IG_REEL}/`) return html('<html>reel</html>');
    // ---- TikTok
    if (key === `https://www.tiktok.com/@fixture.dancer/video/${TT_ID}` || key === `https://www.tiktok.com/@i/video/${TT_ID}`) return html(ttPage(ttItem), { cookies: 'tt_chain_token=FixtureChain==; ttwid=1%7Cfixture; tt_csrf_token=x' });
    if (key === `https://www.tiktok.com/@fixture.dancer/photo/${TT_PHOTO}` || key === `https://www.tiktok.com/@i/video/${TT_PHOTO}` || key === `https://www.tiktok.com/@fixture.dancer/video/${TT_PHOTO}`) return html(ttPage(ttPhoto), { cookies: 'tt_chain_token=FixtureChain==' });
    if (key === 'https://vm.tiktok.com/ZMfixture1/') return { redirect: `https://www.tiktok.com/@fixture.dancer/video/${TT_ID}?_r=1&u_code=x`, status: 301 };
    if (key === 'https://www.tiktok.com/oembed') {
      return json({ version: '1.0', type: 'video', title: ttItem.desc, author_unique_id: 'fixture.dancer', author_name: 'Fixture Dancer', thumbnail_url: 'https://p16-sign.tiktokcdn-us.com/obj/cover.jpeg', embed_product_id: TT_ID }, { cors: '1' });
    }
    // ---- Facebook
    if (key === 'https://www.facebook.com/watch/' && u.searchParams.get('v') === FB_ID) return html(fbPage);
    if (key === 'https://fb.watch/fixture1/') return { redirect: `https://www.facebook.com/watch/?v=${FB_ID}`, status: 302 };
    if (key === 'https://www.facebook.com/watch/' && u.searchParams.get('v') === '1111111111111') {
      return html('<html><head><title>Log in to Facebook</title></head><body><form id="login_form" action="/login/?next=x"></form></body></html>');
    }
    // ---- X
    if (key === 'https://cdn.syndication.twimg.com/tweet-result') {
      const id = u.searchParams.get('id');
      if (u.searchParams.get('token') !== xToken(id)) return { status: 400, headers: { cors: '1' }, body: Buffer.from('bad token') };
      if (id === X_ID) return json(xSyndication, { cors: '1' });
      return { status: 404, headers: { 'content-type': 'application/json', cors: '1' }, body: Buffer.from('') };
    }
    // ---- Threads
    if (key === `https://www.threads.com/@fixture.writer/post/${TH_CODE}`) return html(thPage);
    if (key === `https://www.threads.net/@fixture.writer/post/${TH_CODE}`) return { redirect: `https://www.threads.com/@fixture.writer/post/${TH_CODE}`, status: 301 };

    // ---- CDN media
    const m = media.get(key);
    if (m && m.f) {
      if (m.tiktok && via === 'proxy') {
        if (!/tt_chain_token=FixtureChain==/.test(H.cookie || '') || !/tiktok\.com/.test(H.referer || '')) return { status: 403, headers: { 'content-type': 'text/plain' }, body: Buffer.from('fixture: missing tt_chain_token cookie or Referer') };
      }
      if (via === 'direct' && !m.cors) return { status: 200, headers: { 'content-type': m.mime, ...(m.corp ? { 'cross-origin-resource-policy': 'same-origin' } : {}) }, body: file(m.f) }; // no ACAO → blocked for fetch
      const r = ranged(file(m.f), m.mime, H.range);
      if (m.cors) r.headers.cors = '1';
      return r;
    }
    return { status: 404, headers: { 'content-type': 'text/plain' }, body: Buffer.from('fixture: no route for ' + target) };
  }

  function ranged(buf, mime, range) {
    const mm = /bytes=(\d+)-(\d*)/.exec(range || '');
    if (!mm) return { status: 200, headers: { 'content-type': mime, 'content-length': String(buf.length), 'accept-ranges': 'bytes' }, body: buf };
    const s = +mm[1]; const e = Math.min(mm[2] ? +mm[2] : buf.length - 1, buf.length - 1);
    if (s >= buf.length) return { status: 416, headers: { 'content-range': `bytes */${buf.length}` }, body: Buffer.alloc(0) };
    return { status: 206, headers: { 'content-type': mime, 'content-range': `bytes ${s}-${e}/${buf.length}`, 'content-length': String(e - s + 1), 'accept-ranges': 'bytes' }, body: buf.subarray(s, e + 1) };
  }

  const ALLOW = /(^|\.)(instagram\.com|cdninstagram\.com|threads\.net|threads\.com|facebook\.com|fb\.watch|fbcdn\.net|tiktok\.com|tiktokcdn\.com|tiktokcdn-us\.com|x\.com|twitter\.com|twimg\.com|youtube\.com|youtu\.be|ytimg\.com|googlevideo\.com)$/;

  /** Emulates proxy/server.mjs: allowlist, redirects (re-checked), cookie jar, CORS. */
  function viaProxy(target, h, method, body) {
    let url = target; const jar = new Map();
    const addCookies = (s) => { for (const p of String(s || '').split(/;\s*/)) { const i = p.indexOf('='); if (i > 0) jar.set(p.slice(0, i), p.slice(i + 1)); } };
    addCookies(h.Cookie || h.cookie);
    for (let hop = 0; hop < 10; hop++) {
      const host = new URL(url).hostname;
      if (!ALLOW.test(host)) return { status: 403, headers: { 'content-type': 'application/json', 'x-proxy-error': 'host_not_allowed' }, body: Buffer.from(JSON.stringify({ error: 'host_not_allowed', message: `Host ${host} is not on the proxy allowlist` })) };
      const hh = { ...h }; if (jar.size) hh.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join('; ');
      const r = handle(url, { method, headers: hh, body, via: 'proxy' });
      if (r.headers?.cookies) { addCookies(r.headers.cookies); delete r.headers.cookies; }
      if (r.redirect) { url = new URL(r.redirect, url).href; continue; }
      delete r.headers.cors;
      return { ...r, headers: { ...r.headers, 'x-proxy-final-url': url, 'x-proxy-set-cookie': [...jar].map(([k, v]) => `${k}=${v}`).join('; ') } };
    }
    return { status: 502, headers: { 'x-proxy-error': 'too_many_redirects' }, body: Buffer.from('{}') };
  }

  const CORS = { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'x-proxy-final-url, x-proxy-set-cookie, x-proxy-error, content-length, content-range, content-type' };

  async function install(context, { appOrigin, proxy = true, ffmpeg = true, delay = null } = {}) {
    await context.route((url) => url.origin === appOrigin && url.pathname.startsWith('/proxy'), async (route) => {
      const req = route.request(); const u = new URL(req.url());
      if (!proxy) return route.fulfill({ status: 404, body: 'no proxy' });
      if (u.pathname === '/proxy/health') return route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify({ ok: true, ytdlp: false }) });
      if (u.pathname === '/proxy/ytdlp') return route.fulfill({ status: 501, headers: { ...CORS, 'x-proxy-error': 'ytdlp_unavailable' }, body: '{"error":"ytdlp_unavailable"}' });
      const target = u.searchParams.get('url');
      const wait = delay && delay(target); if (wait) await new Promise((r) => setTimeout(r, wait));
      const hp = u.searchParams.get('h');
      const h = hp ? JSON.parse(Buffer.from(hp, 'base64url').toString('utf8')) : {};
      if (req.headers().range && !h.Range && !h.range) h.Range = req.headers().range;
      const r = viaProxy(target, h, req.method(), req.postData());
      const dl = u.searchParams.get('dl');
      return route.fulfill({ status: r.status, headers: { ...CORS, ...r.headers, ...(dl ? { 'content-disposition': `attachment; filename="${dl}"` } : {}) }, body: r.body });
    });
    if (ffmpeg && ffmpegDir) {
      await context.route(/cdn\.jsdelivr\.net\/npm\/@ffmpeg\/core@[\d.]+\/dist\/umd\/ffmpeg-core\.(js|wasm)$/, (route) => {
        const name = route.request().url().split('/').pop();
        return route.fulfill({ status: 200, headers: { 'access-control-allow-origin': '*', 'content-type': name.endsWith('.wasm') ? 'application/wasm' : 'text/javascript' }, body: fs.readFileSync(path.join(ffmpegDir, name)) });
      });
    }
    await context.route((url) => url.origin !== appOrigin && /^https?:$/.test(url.protocol) && !/cdn\.jsdelivr\.net/.test(url.host), async (route) => {
      const req = route.request();
      if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' } });
      const r = handle(req.url(), { method: req.method(), headers: req.headers(), body: req.postData(), via: 'direct' });
      if (r.redirect) return route.fulfill({ status: r.status, headers: { location: r.redirect } });
      const cors = r.headers?.cors; const hdrs = { ...r.headers }; delete hdrs.cors; delete hdrs.cookies;
      // route.fulfill bypasses Chromium's CORS check, so emulate it: a fetch() of a
      // response without Access-Control-Allow-Origin fails like a real CORS error.
      // <img>/<video> loads don't need CORS and still succeed.
      if (!cors && ['fetch', 'xhr'].includes(req.resourceType())) return route.abort('failed');
      return route.fulfill({ status: r.status, headers: { ...hdrs, ...(cors ? { 'access-control-allow-origin': '*', 'access-control-expose-headers': 'content-length, content-range' } : {}) }, body: r.body });
    });
  }

  return { install, handle, log, ids: { YT_ID, IG_CODE, IG_REEL, TT_ID, TT_PHOTO, FB_ID, X_ID, TH_CODE }, pages: { ttPage: ttPage(ttItem), fbPage, thPage, igEmbedHTML, ytWatch: `<html><script>var ytInitialPlayerResponse = ${JSON.stringify(ytPlayer)};var meta = {};</script></html>`, xJSON: JSON.stringify(xSyndication) } };
}

module.exports = { create, xToken, igPk };
