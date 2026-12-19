# Architecture & Extraction Reference

This document records the extraction patterns, CORS constraints, zero-third-party-API rationale, and modular adapter contract implemented in this repository.

## 1. Zero Third-Party APIs & Architectural Rationale

Static analysis of six reference downloader web apps revealed a uniform server-side architecture:

| Reference Site | Platform | Client Pattern | Anti-Bot / Gating | Backend Coupling |
| --- | --- | --- | --- | --- |
| `snapinsta.to/en46` | Instagram | jQuery 3.4.1 + string-array obfuscated `app.min.js?v=7` (`_0x6d83`, 159 strings) | Cloudflare Turnstile + `POST /api/userverify` fallback | `POST <k_url_search>` returning HTML or executable JS (`insertAndExecute`), WebSocket progress (`wss://<host>/sub/<id>`), optional `/api/get-url` helper |
| `app.ytsave.to/en4/` | YouTube | Vanilla JS (`app.js`, `sensor.js`, `dl.js`, `ga.js`, `pwa.js`) | `POST /mint.php` (HMAC-SHA256 minting) + Turnstile `<dialog>` fallback on `403 STALE_PAGE` | `POST /proxy.php`, SSE (`EventSource /v6/events/...`) with polling backoff, R2 CDN hosts (`files.ytcontent.com`, `files.workercdn.com`, `files.glworker.com`), OPFS save |
| `fdown.net/` | Facebook | jQuery + Bootstrap 3 + `fbdown_home_cap.js?v=3` | Self-hosted Cap.js WASM PoW (`challenge.fdown.net/1b04fd1acf/`, `cap_wasm_bg.wasm`, `hashwx.wasm`) | Full-page `POST download.php` (`URLz`, `cap-token`) |
| `x-downloader.com/en/` | X | Babel ES5 `home.min.js` | No form challenge; push-ad hook | 2 s async polling on `api.x-downloader.com/{validate,request,bulk,download}` & `scrns.x-downloader.com/api/{request,state}` (exposes Python `urllib3` errors) |
| `www.threadsdownloader.com/` | Threads | Astro + jQuery 3.6.3 + Bootstrap 5.3.8 | Lazy Cloudflare Turnstile on submit | `GET api-tp.threadsdownloader.com/{threads,insta}/post/media?id=...&cap=...`, Canva CDN thumbnail blur, `StreamSaver.js` v2.0.5 MITM iframe |
| `snaptik.app/en3` | TikTok | Vanilla JS (`core.min.js`, `ui.min.js`, `ads.min.js`) | Hidden honeypot (`website`), Web Crypto `SHA-256` + `AES-CBC` arithmetic challenge (`POST /api/token` → `X-Verify` header) | `GET /api/extract`, rewarded-ad HD gate, direct TikTok `oembed` thumbnail upgrade, lazy `JSZip` carousel archive |

All six reference sites depend on opaque, proprietary server backends that impose rate limits, anti-bot challenges, ad gates, or obfuscated payloads.

### Design Choices Here

1. **No paid or rate-limited third-party extraction APIs.** Every adapter talks directly to the platform's own public endpoints, embed pages, or HTML SSR payloads (zero external SaaS keys, zero third-party downloader APIs).
2. **User-owned proxy only where browsers enforce origin restrictions.** [`proxy/server.mjs`](proxy/server.mjs) (zero-dependency Node 18+) and [`proxy/worker.js`](proxy/worker.js) (Cloudflare Worker / standard `fetch` runtime) are minimal pass-through CORS proxies with an explicit host allowlist.
3. **Optional local `yt-dlp` bridge.** When `yt-dlp` is installed on the same machine running `proxy/server.mjs`, `/proxy/ytdlp` serves as a final fallback strategy for supported platforms (disabled via `--no-ytdlp`, unavailable on `proxy/worker.js`).
4. **Offline paste-source and bookmarklet bundle fallback.** When no proxy is running, users can paste page HTML (`view-source:`) or a JSON bookmarklet bundle directly into the app (`parseSource`).
5. **Zero-build vanilla ES Modules.** Native `<script type="module">` modules under `js/` and `lib/` keep the repo bundler-free and cleanly navigable (`css/`, `js/core.js`, `js/detector.js`, `js/processor.js`, `js/ui.js`, `js/app.js`, `js/adapters/*.js`). Serving over HTTP is required (opening via `file://` shows a clear notice). Media muxing, audio extraction, and GIF rendering use single-threaded `@ffmpeg/core` (`ffmpeg.wasm`, loaded lazily without requiring COOP/COEP headers).

---

## 2. Per-Platform Extraction Patterns

Each platform is isolated in its own file under `js/adapters/`. Updating markup, tokens, or endpoints for a platform requires editing only that file.

### YouTube — [`js/adapters/youtube.js`](js/adapters/youtube.js)

- **URL schemes & short links:** `youtube.com` (`/watch?v=`, `/shorts/`, `/embed/`, `/live/`), `youtu.be/<id>`, `youtube-nocookie.com`.
- **Strategy ladder:**
  1. Derive thumbnails deterministically from the 11-character video ID (no network request).
  2. Query public oEmbed (`https://www.youtube.com/oembed`) for title and author metadata.
  3. Call InnerTube `/youtubei/v1/player` with the `VISIONOS` client profile (`clientVersion: '1.02'`, `RealityDevice17,1`) to obtain unsigned `streamingData` URLs without executing player JavaScript.
  4. Fallback to watch-page HTML parsing for `ytInitialPlayerResponse`.
  5. Fallback to the local `yt-dlp` bridge when available on `proxy/server.mjs`.
- **Token / signature handling:** Uses plain `f.url` streams only; skips `signatureCipher`, `cipher`, DRM, and OTF streams (no JS deciphering in the browser). Skips dubbed alternate audio tracks when a default track (`audioIsDefault`) exists.
- **Muxing requirements:** 360p is typically muxed MP4. Higher resolutions return separate video-only and audio-only DASH streams, fetched in 10 MiB `Range` slices (to avoid throttling) and merged in-browser via `ffmpeg.wasm` (`-c copy`).
- **Update location:** Edit client constants `C` at the top of `js/adapters/youtube.js`.

### Instagram — [`js/adapters/instagram.js`](js/adapters/instagram.js)

- **URL schemes & short links:** `instagram.com`, `instagr.am`, and `ddinstagram.com` (`/p/`, `/reel/`, `/reels/`, `/tv/`, `/share/...`). Opaque `/share/...` links resolve via proxy redirect using a `curl`-like `User-Agent`.
- **Strategy ladder:**
  1. Convert the shortcode to a numeric `media_id` via `igShortcodeToPk` (Instagram base64 alphabet → `BigInt`, trimming any 28-character private suffix).
  2. Primary: logged-out GraphQL query (`PolarisLoggedOutDesktopWWWPostRootContentQuery`, `doc_id: '27130156389949648'`) using scraped `LSD` token and `csrftoken` cookie.
  3. Fallback: `/p/{code}/embed/captioned/` HTML (`contextJSON` payload, then `<video>`/`<img>` DOM tags).
  4. Fallback: post-page HTML (`data-sjs` JSON blobs, legacy `_sharedData` / `__additionalDataLoaded`, then OpenGraph meta tags).
  5. Fallback: local `yt-dlp` bridge when available.
- **Token / signature handling:** Scrapes `LSD` and `csrftoken` from `https://www.instagram.com/`; sends `X-IG-App-ID`, `X-ASBD-ID`, `X-FB-LSD`, `X-CSRFToken`, and `doc_id`. Shares v1/GraphQL media normalization with Threads via `MetaMedia` in [`js/adapters/shared.js`](js/adapters/shared.js).
- **Muxing requirements:** None; `video_versions` provide muxed MP4 streams. Carousels mix images and videos and can be packaged into a store-only ZIP.
- **Update location:** Edit `C` (`appId`, `asbdId`, `docIdLoggedOut`) or parsers in `js/adapters/instagram.js`.

### TikTok — [`js/adapters/tiktok.js`](js/adapters/tiktok.js)

- **URL schemes & short links:** `tiktok.com` (`/@user/video/{id}`, `/@user/photo/{id}`), short links (`vm.tiktok.com`, `vt.tiktok.com`, `tiktok.com/t/...`) resolved via proxy redirect or public oEmbed when no proxy is configured.
- **Strategy ladder:**
  1. Fetch `GET https://www.tiktok.com/@{user|i}/video/{id}` (also handles photo posts) and parse `<script id="__UNIVERSAL_DATA_FOR_REHYDRATION__">` (`__DEFAULT_SCOPE__['webapp.video-detail'].itemInfo.itemStruct`), falling back to legacy `SIGI_STATE.ItemModule` or matching JSON script blobs.
  2. Fallback metadata-only strategy: public oEmbed (`https://www.tiktok.com/oembed`).
  3. Fallback: local `yt-dlp` bridge when available.
- **Token / signature / cookie handling:** Captures `tt_chain_token` from `x-proxy-set-cookie` returned by the proxy and forwards both `Cookie` and `Referer: https://www.tiktok.com/` on media and thumbnail requests (`thumbHeaders(result)`). `video.playAddr` is clean (no burned-in watermark); `bitrateInfo` supplies alternate qualities/codecs; `downloadAddr` is flagged `watermark: true`.
- **Muxing requirements:** None; video streams are muxed MP4. Original audio (`music.playUrl`) is offered separately or alongside photo posts.
- **Update location:** Edit `parsePage` or `fromItem` in `js/adapters/tiktok.js`.

### Facebook — [`js/adapters/facebook.js`](js/adapters/facebook.js)

- **URL schemes & short links:** `facebook.com` (`watch`, `reel`, `share`, `photo`, `posts`, `videos`), `fb.com`, and `fb.watch` (redirects followed through proxy).
- **Strategy ladder:**
  1. Fetch page HTML via proxy with navigation headers.
  2. Anchor near the requested numeric video ID (`video_id` / `videoId` / `id` / `top_level_post_id`) to avoid selecting unrelated recommended videos.
  3. Extract JSON-escaped URLs (`browser_native_hd_url` / `playable_url_quality_hd` / `hd_src`, `browser_native_sd_url` / `playable_url` / `sd_src`, and `dash_manifest_xml_string` / `manifest_xml` / `dash_manifest`).
  4. Fallback to OpenGraph `og:video` / `og:image` tags (with login-wall detection).
  5. Fallback: local `yt-dlp` bridge when available.
- **Token / signature handling:** `fbcdn.net` URLs carry signed expiry query parameters; no custom client token is required.
- **Muxing requirements:** `browser_native_*_url` streams are muxed MP4. Higher-resolution DASH MPD manifests parsed by `Facebook.parseMPD(xml)` (using browser `DOMParser`, or `core.DOMParser` in Node tests) yield separate video-only and audio-only `<BaseURL>` streams merged in-browser via `ffmpeg.wasm` (`-c copy`).
- **Update location:** Edit field names in `parsePage` or XML handling in `parseMPD` inside `js/adapters/facebook.js`.

### X (Twitter) — [`js/adapters/x.js`](js/adapters/x.js)

- **URL schemes & short links:** `x.com`, `twitter.com`, plus URL-normalization aliases in `bareHosts`/`hosts` (`fxtwitter.com`, `vxtwitter.com`, `fixupx.com`, `fixvx.com`, `twittpr.com`).
- **Strategy ladder:**
  1. Public first-party embed syndication endpoint: `https://cdn.syndication.twimg.com/tweet-result?id={id}&token={token}&lang=en`.
  2. Parses `mediaDetails[]` (falling back to `card.unified_card` or `quoted_tweet`).
  3. Fallback: local `yt-dlp` bridge when available.
- **Token / signature handling:** Deterministic embed token derived from the tweet ID: `((Number(id) / 1e15) * Math.PI).toString(36).replace(/(0+|\.)/g, '')`.
- **Muxing requirements:** None; `video_info.variants` supply muxed MP4 files at multiple bitrates (dimensions parsed from URL paths), `animated_gif` items are silent muxed MP4s, and photos use `?format={ext}&name=orig|large|medium|small`.
- **Update location:** Edit `token()`, the syndication URL, or `fromSyndication()` in `js/adapters/x.js`.

### Threads — [`js/adapters/threads.js`](js/adapters/threads.js)

- **URL schemes & short links:** `threads.net` and `threads.com` (`/@{user}/post/{id}`, `/t/{id}`; `threads.net` redirects to `threads.com` through the proxy).
- **Strategy ladder:**
  1. Fetch the public post page and scan `<script type="application/json" data-sjs>` Relay blobs for `code === shortcode` or `thread_items[0].post`, normalizing via `MetaMedia.fromV1`.
  2. Fallback: `/@{user}/post/{id}/embed` HTML `<video>`/`<img>` tags.
  3. Fallback: OpenGraph `og:image` (excluding profile pictures).
  - Note: `yt-dlp` does not have a Threads extractor, so no `yt-dlp` bridge fallback is wired.
- **Token / signature handling:** No custom client token required for public posts.
- **Muxing requirements:** None; `video_versions` are muxed MP4 streams.
- **Update location:** Edit `parsePage` or `parseEmbed` selectors in `js/adapters/threads.js`.

### Direct File — [`js/adapters/direct.js`](js/adapters/direct.js)

- **URL schemes:** Registered last as a catch-all matching any `http(s)` URL whose extension appears in `MEDIA_EXT` (video, audio, or image).
- **Token / signature handling:** None; passes the URL through verbatim.
- **Muxing requirements:** Optional user-requested conversion only (e.g., audio to MP3 via `ffmpeg.wasm`, image format conversion via Canvas).
- **Update location:** Edit `MEDIA_EXT` in `js/adapters/direct.js`.

---

## 3. Browser CORS, CORP, Forbidden Headers & Fallback Matrix

| Platform | Metadata | Media Download | Thumbnails | Direct-Only Behavior (No Proxy) | Proxy Mode Benefit | Offline Fallback |
| --- | --- | --- | --- | --- | --- | --- |
| **X (Twitter)** | Direct | Direct | Direct | Fully functional (100% client-side) | Fallback only if blocked (`via: 'auto'`) | Paste source |
| **Direct File** | Direct | Auto | Direct | Works whenever target host sends CORS | Use `--allow <host>` (or private `--allow-any`) for non-CORS hosts | Open URL in new tab |
| **YouTube** | Direct (oEmbed) | Proxy | Direct (`i.ytimg.com`) | `metadata only without proxy` | Fetches InnerTube/watch page and IP-bound `googlevideo.com` 10 MiB slices | Local `yt-dlp` bridge |
| **TikTok** | Direct (oEmbed) | Proxy | Proxy (`Referer` + cookie) | `needs proxy` (metadata only via oEmbed) | Captures `tt_chain_token` via `x-proxy-set-cookie` and forwards `Referer` | Paste `view-source:` / bookmarklet |
| **Instagram** | Proxy | Proxy | Proxy (`CORP: same-origin`) | `needs proxy` | Scrapes `LSD`/`csrftoken`, calls GraphQL, bypasses CORS & CORP on `cdninstagram.com` | Paste `view-source:` / bookmarklet |
| **Facebook** | Proxy | Proxy | Proxy | `needs proxy` | Fetches HTML with nav headers, follows `fb.watch`, downloads `fbcdn.net` / DASH segments | Paste `view-source:` / bookmarklet |
| **Threads** | Proxy | Proxy | Proxy (`CORP: same-origin`) | `needs proxy` | Follows `threads.net` → `threads.com`, bypasses CORS & CORP on Meta CDNs | Paste `view-source:` / bookmarklet |

### Four Browser Security Constraints Accounted For

1. **Missing `Access-Control-Allow-Origin`:** `youtube.com`, `instagram.com`, `threads.com`, `facebook.com`, and `tiktok.com` HTML/API endpoints reject cross-origin `fetch()` reads from browser pages.
2. **`Cross-Origin-Resource-Policy: same-origin` (CORP):** Meta CDNs (`cdninstagram.com`, `fbcdn.net`) block even plain `<img>` thumbnails unless routed through a proxy that serves them same-origin or with permissive CORS.
3. **Forbidden `fetch()` headers:** Browsers prohibit page JS from setting `Cookie`, `Referer`, `User-Agent`, or `Sec-Fetch-*`. The proxy contract accepts base64url-encoded JSON headers in `?h=` and returns cookies via `x-proxy-set-cookie`.
4. **IP-bound stream URLs (`googlevideo.com`):** YouTube media URLs are signed for the IP that requested the player response. Because `proxy/server.mjs` runs from a single local IP, it handles YouTube downloads reliably; Cloudflare Worker (`proxy/worker.js`) egress IPs can change between requests and trigger HTTP `403`.

### Supported Proxy & Fallback Modes

- **Local proxy ([`proxy/server.mjs`](proxy/server.mjs)):** Zero-dependency Node 18+ server serving `index.html`, `css/*.css`, `js/**/*.js`, `lib/*.js`, optional `vendor/`, `/proxy`, `/proxy/health`, and optional `/proxy/ytdlp`. Best option for YouTube and home-IP reliability.
- **Edge Worker ([`proxy/worker.js`](proxy/worker.js)):** Deployable to Cloudflare Workers (or Deno Deploy / Bun / Vercel Edge) with `ALLOW_ORIGIN` and `EXTRA_ALLOW` environment variables. Implements the same `/proxy` and `/proxy/health` contract minus `/proxy/ytdlp`.
- **User-configurable `{url}` template:** Supported in Settings for custom pass-through proxies (note: custom templates do not forward custom `?h=` header bundles or `dl=` streaming hints).
- **Zero-proxy paste mode:** `parseSource` accepts `view-source:` HTML or bookmarklet JSON bundles for HTML-based adapters (`youtube`, `instagram`, `tiktok`, `facebook`, `threads`).

---

## 4. Strict Modular Adapter Contract & Extensibility

### Vanilla ES Module Graph & File Layout

```text
index.html (semantic shell, links css/theme.css + css/style.css + js/app.js)
  └── js/app.js             (controller, state machine, UI wiring, window.MediaExtractor)
        ├── js/core.js      (CONFIG, DOM/scrape utils, ExtractError, Settings, Net, media model)
        ├── js/detector.js  (ADAPTERS registry, PLATFORM_BY_ID, findURL, detect)
        │     └── js/adapters/{youtube,instagram,tiktok,facebook,x,threads,direct}.js
        │           └── js/adapters/shared.js (resolveViaProxy, MetaMedia)
        ├── js/processor.js (capability probing, Blob-worker FFmpeg, Canvas convert, Job runner)
        │     └── lib/zip.js (local ~2 KB STORE ZIP32 writer)
        └── js/ui.js        (options planner, dynamic rendering, progress & toast feedback)
```

Every module is a zero-build native ES module (`"type": "module"` in [`package.json`](package.json)):
- **No bundler or build step:** Browsers load `js/app.js` directly over HTTP (`node proxy/server.mjs` or any static HTTP server). Opening `index.html` over `file://` triggers a clear inline notice in `#stage` explaining that an HTTP server is required.
- **Node.js compatibility:** `js/core.js` avoids top-level `window`/`document`/`location`/`DOMParser` reads, so [`proxy/server.mjs`](proxy/server.mjs) dynamically `import()`s `js/adapters/*.js` to build `ALLOWED_SUFFIXES` automatically and `npm test` imports modules directly without `createRequire`.
- **Clean DAG (no circular imports):** `js/ui.js` communicates back to `js/app.js` exclusively via injected `actions` callbacks.

### Adapter Metadata & Interface Contract

| Field | Type | Required | Purpose |
| --- | --- | --- | --- |
| `id` | `string` | Yes | Unique platform identifier (`'youtube'`, `'instagram'`, ...) |
| `name` | `string` | Yes | Display name used in UI badges and error messages |
| `mono` | `string` | Yes | Short monogram glyph rendered in the input badge |
| `hosts` | `RegExp \| null` | Yes | Hostname matcher (`null` only for the `direct` catch-all) |
| `bareHosts` | `string[]` | Yes | Bare domains matched without `https://` in `findURL` |
| `proxyHosts` | `string[]` | Yes | Suffix allowlist exported directly and consumed automatically by `proxy/server.mjs` |
| `cors` | `{ metadata, media, thumbs, noProxyLabel }` | Yes | Drives thumbnail proxying (`thumbs === 'proxy'`) and UI warning badge text (`noProxyLabel`) when no proxy is active |
| `match(url)` | `function` | Yes | Returns match object, `{ unsupported: string }`, or `null` |
| `describe(match)` | `function` | Yes | Short human-readable label for the detected link type |
| `extract(match, ctx)` | `async function` | Yes | Runs the adapter's strategy ladder and returns a `Result` |
| `parseSource(html, match)` | `function` | Optional | Offline parser for pasted `view-source:` HTML or bookmarklet bundles |
| `defaultAspect` | `string` | Optional | CSS aspect ratio for preview frame (defaults to `'16/10'`; TikTok uses `'9/16'`) |
| `thumbHeaders(result)` | `function` | Optional | Returns extra proxy request headers required for thumbnails (used by TikTok) |

Each adapter module exports `META`, `proxyHosts`, `createAdapter(core = defaultCore)`, and `export default createAdapter()` (with `instagram.js` additionally exporting `igShortcodeToPk` and `facebook.js` exporting `parseMPD`). `index.html`, `js/ui.js`, and `js/app.js` contain no platform-specific parsing logic, allowlists, or thumbnail/badge conditionals.

### Updating an Existing Platform

1. Edit only `js/adapters/<platform>.js` (e.g., rotated `doc_id`, client version, JSON key, or CSS selector).
2. If you changed `proxyHosts`, mirror the change in [`proxy/worker.js`](proxy/worker.js) (`proxy/server.mjs` picks it up automatically).
3. Run `npm test` to verify contract compliance, parsing fixtures, and proxy allowlist parity.

### Adding a New Platform

1. Create `js/adapters/<id>.js` exporting `META`, `proxyHosts`, `createAdapter(core)`, and `export default createAdapter()`.
2. Import and register it in [`js/detector.js`](js/detector.js) **before** `direct`.
3. Add its `proxyHosts` to `ALLOWED_SUFFIXES` in [`proxy/worker.js`](proxy/worker.js) (`proxy/server.mjs` auto-discovers it on startup).
4. Add unit/fixture cases to `tests/adapters.test.mjs` and run `npm test`.

---

## 5. Client-Side Processing Module & Graceful Fallbacks

All post-processing lives outside `index.html` in two zero-build vanilla ES modules:

- [`lib/zip.js`](lib/zip.js): ~2 KB STORE-only ZIP32 writer (`crc32`, `makeZip`, `makeZipBytes`, `ZIP32_MAX_BYTES`). Avoids `JSZip`/`fflate` because media formats are already compressed. Deduplicates colliding names and checks `ZIP32_MAX_BYTES` before computing CRC-32 (throwing `RangeError` above 4 GiB).
- [`js/processor.js`](js/processor.js): exports `LIBRARY_DECISIONS`, `detectCapabilities`, `isMultiThreadedUrl`, `buildFFmpegArgs`, `buildFallbackPlan`, `createProcessor`, `Processor`, `FFmpeg`, `convertImage`, `Job`, `ffStage`, `stagesFor`, and `runRecipe`.

### Capability Probing & Core Resolution

1. **`detectCapabilities(env)`** probes `WebAssembly`, `Worker`, `Blob`/`URL.createObjectURL`, `crossOriginIsolated`, `SharedArrayBuffer`, `OffscreenCanvas`, `document`, `createImageBitmap`, `caches`, and `isSecureContext` without throwing in restricted tabs or Node.
2. **Header-free default:** `ffmpegSingleThread` requires only `WebAssembly && Worker && Blob`. Multi-threaded `@ffmpeg/core-mt` (`ffmpegMultiThread`) additionally requires `crossOriginIsolated && SharedArrayBuffer` (`COOP: same-origin` + `COEP: require-corp`). Those headers are intentionally **off by default** in [`proxy/server.mjs`](proxy/server.mjs) because COEP breaks non-CORP thumbnails and popup/bookmarklet flows; opt in via `node proxy/server.mjs --coop-coep`.
3. **Auto-downgrade of `core-mt` URLs:** If a user sets a custom `core-mt` / `ffmpeg-core.worker.js` URL in Settings when `!crossOriginIsolated`, `FFmpeg.resolveCandidates()` skips it, records a notice in `FFmpeg.lastNotice`, and falls through to single-threaded candidates.
4. **Candidate order (hybrid local + multi-CDN):**
   1. Custom URL from Settings (if compatible with current isolation state).
   2. Local `./vendor/ffmpeg/` (via `HEAD` on `http://`/`https://`; populated with `node scripts/vendor-ffmpeg.mjs`, gitignored).
   3. Primary CDN `https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/`.
   4. Fallback CDN `https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd/`.
   Assets are cached in Cache Storage (`mx-ffmpeg-core-0.12.10`) and run inside an inline same-origin Blob Worker (`ffWorkerMain`), replacing `@ffmpeg/ffmpeg`'s cross-origin ES-module worker.

### Watermark Handling

- **Source-level first (0 KB, lossless):** Adapters prefer un-watermarked playback streams (e.g., TikTok `playAddr` over `downloadAddr`, flagging watermarked alternates with `watermark: true`).
- **Optional `clean` recipe:** When only a watermarked source exists, `buildFFmpegArgs` supports explicit opt-in `mode: 'crop'` (`top`/`bottom`/`left`/`right` non-negative integers) or `mode: 'delogo'` (`x`/`y`/`w`/`h` with positive `w`/`h`), validating bounds and re-encoding video with `libx264 -crf 20 -preset fast` while stream-copying audio (`-c:a copy`).

### Graceful Fallback Matrix

When `FFmpeg.load()`, `FFmpeg.run()`, or `convertImage()` fails (missing WebAssembly/Worker, CSP-blocked Blob worker, unreachable CDNs, or undecodable image), `runRecipe` reuses already-fetched bytes (`prefetched`) so the user never re-downloads media. Callers can either pass `{ autoFallback: true }` or display the 1-click accent action button in `showError` (`err.fallback` + `actions: ['fallback', 'settings']`):

| Failed Recipe | Fallback Action (`err.fallback.recipe`) | Output & Local Command |
| --- | --- | --- |
| `mux` | `op: 'mux-fallback-zip'` | STORE ZIP containing separate video, audio, and `README-merge.txt` with exact `ffmpeg -i ... -c copy` command |
| `audio` | `op: 'download'` | Original audio stream (if `source.kind === 'audio'`) or original video + local `ffmpeg -vn` command |
| `gif` | `op: 'download'` | Original video + local `ffmpeg` two-pass palettegen command |
| `clean` | `op: 'download'` | Original video + local `ffmpeg` `crop`/`delogo` command |
| `image` (convert) | `op: 'image'` (`format: 'original'`) | Original unmodified image bytes (zero re-fetch) |

Image conversion also degrades internally across browser APIs: `createImageBitmap` → `<img>` Blob URL decode, and `OffscreenCanvas` → `<canvas>`.

