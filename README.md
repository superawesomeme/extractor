# Media Extractor

Zero-build, modular vanilla ES Modules web app for extracting and saving public media from **Instagram**, **YouTube**, **Facebook**, **X (Twitter)**, **Threads**, **TikTok**, and **Direct File** URLs — with no bundlers, no npm dependencies, and no paid or rate-limited third-party extractor APIs.

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for full per-platform extraction strategies, token/cookie mechanics, browser CORS analysis, the ES Module graph, and processing fallbacks.

## Reference Site Investigation (REA Findings)

Static inspection of six reference downloader sites showed every one running extraction server-side behind proprietary APIs, anti-bot gates, or ad-monetized backends:

| Reference Site | Platform | Client / Transport Pattern | Anti-Bot / Gating |
| --- | --- | --- | --- |
| `snapinsta.to/en46` | Instagram | jQuery + obfuscated `app.min.js?v=7` (`_0x6d83`), `POST <k_url_search>`, WebSocket progress | Cloudflare Turnstile + `/api/userverify` fallback |
| `app.ytsave.to/en4/` | YouTube | Vanilla JS, `POST /mint.php`, `POST /proxy.php`, SSE + polling backoff, R2 CDNs | HMAC-SHA256 minting + Turnstile on `403 STALE_PAGE` |
| `fdown.net/` | Facebook | jQuery + Bootstrap 3, full-page `POST download.php` | Self-hosted Cap.js WASM PoW (`challenge.fdown.net`) |
| `x-downloader.com/en/` | X | ES5 `home.min.js`, 2 s polling on `api.x-downloader.com` | Push-ad hook; exposes Python `urllib3` errors |
| `www.threadsdownloader.com/` | Threads | Astro + jQuery, `GET api-tp.threadsdownloader.com/...`, `StreamSaver.js` | Lazy Cloudflare Turnstile on submit |
| `snaptik.app/en3` | TikTok | Vanilla JS, `POST /api/token` → `X-Verify` on `GET /api/extract`, lazy `JSZip` | Honeypot field + Web Crypto SHA-256/AES-CBC challenge + rewarded-ad HD gate |

Instead of depending on opaque third-party downloader APIs, this app talks directly to each platform's own public endpoints, embed views, or SSR HTML payloads, using an optional user-owned CORS proxy only where browsers enforce origin restrictions.

## How to Run

Because the app uses native vanilla **ES Modules** (`<script type="module">`), browsers require serving it over `http://` rather than opening `index.html` via `file://` (opening `file://` renders a notice explaining this).

### 1. Local server + CORS proxy (recommended)
```bash
node proxy/server.mjs
# or: npm start
```
Then open `http://127.0.0.1:8787`. Zero npm dependencies (Node 18+).

Useful flags:
- `--port 9000 --host 0.0.0.0` — change listen port/interface
- `--allow example.com,cdn.example.net` — allow additional hosts for direct files
- `--allow-any` — open proxy for direct files (keep strictly private/local)
- `--no-ytdlp` — disable the optional `yt-dlp` fallback bridge
- `--coop-coep` — opt-in `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp` headers (for `SharedArrayBuffer` / custom `core-mt` builds). **OFF by default** because single-threaded `@ffmpeg/core` needs no special headers, and enabling COEP breaks cross-origin thumbnails without CORP headers as well as popup/bookmarklet flows.

The proxy derives its host allowlist automatically from `js/adapters/*.js` (`proxyHosts`), serves `/`, `/index.html`, `/css/*.css`, `/js/**/*.js`, `/lib/*.js`, and optional `/vendor/*`, and exposes `/proxy`, `/proxy/health`, and (if `yt-dlp` is on `PATH`) `/proxy/ytdlp`.

### 2. Any static HTTP server (direct / no-proxy mode)
```bash
python3 -m http.server 8000
```
Then open `http://127.0.0.1:8000`.
- **X (Twitter)** and CORS-enabled **Direct File** URLs work completely client-side.
- **YouTube** and **TikTok** return metadata via public oEmbed.
- **Instagram**, **Facebook**, **Threads**, **TikTok**, and **YouTube** also support offline pasting of `view-source:` HTML or bookmarklet bundles.

### 3. Optional Cloudflare Worker proxy
```bash
npx wrangler deploy proxy/worker.js --name media-extractor-proxy --compatibility-date 2026-01-01
```
Configure the deployed `/proxy` URL in Settings (optional env vars: `ALLOW_ORIGIN`, `EXTRA_ALLOW`). Note: YouTube `googlevideo.com` URLs are IP-bound, so [`proxy/server.mjs`](proxy/server.mjs) is recommended for YouTube.

### 4. Optional offline `ffmpeg.wasm` vendoring
```bash
node scripts/vendor-ffmpeg.mjs
# or: npm run vendor:ffmpeg
```
`vendor/ffmpeg/` is gitignored so the ~32 MB wasm binary is not committed. The app automatically probes `./vendor/ffmpeg/` first before falling back to jsDelivr and unpkg.

## CORS & Proxy Support Summary

| Platform | Direct (No Proxy) | With Proxy | Fallback |
| --- | --- | --- | --- |
| **X (Twitter)** | Full (metadata + media + thumbs) | Optional fallback | Paste source |
| **Direct File** | Works if origin sends CORS | `--allow <host>` | Open link directly |
| **YouTube** | Metadata only (oEmbed + thumbs) | Full (incl. 10 MiB DASH muxing) | Optional local `yt-dlp` |
| **TikTok** | Metadata only (oEmbed) | Full (`tt_chain_token` + `Referer`) | Paste source / `yt-dlp` |
| **Instagram** | Needs proxy | Full (GraphQL + embed + CORP thumbs) | Paste source / `yt-dlp` |
| **Facebook** | Needs proxy | Full (HD/SD + DASH MPD muxing) | Paste source / `yt-dlp` |
| **Threads** | Needs proxy | Full (Relay JSON + embed + CORP thumbs) | Paste source |

## Client-Side Processing & Library Decisions

All browser post-processing lives in [`js/processor.js`](js/processor.js) and [`lib/zip.js`](lib/zip.js). Each library was evaluated on bundle size, offline reliability, `SharedArrayBuffer`/COOP/COEP header requirements, and graceful fallback behavior:

| Library / Approach | Purpose | Choice (CDN vs. Local) | Bundle Size | Offline Reliability | COOP/COEP / `SharedArrayBuffer` | Graceful Fallback |
| --- | --- | --- | --- | --- | --- | --- |
| **`@ffmpeg/core` 0.12.10** (single-threaded UMD) | DASH muxing (`-c copy`), MP3/M4A audio, palette GIF, optional `clean` (`crop`/`delogo`) | **Hybrid:** local `./vendor/ffmpeg/` first, then jsDelivr → unpkg CDN + Cache Storage | ~32 MB wasm (lazy-loaded only when needed) | Full with `scripts/vendor-ffmpeg.mjs` or cached after first run | **None required** | `mux`: ZIP of unmerged video + audio + `README-merge.txt` with exact local `ffmpeg` command. `audio`/`gif`/`clean`: download original stream + command |
| **`@ffmpeg/core-mt`** (multi-threaded pthread core) | Parallel FFmpeg | **Rejected as default** (auto-downgraded when `!crossOriginIsolated`) | ~32 MB wasm + worker | Manual vendoring only | **Required** (`same-origin` + `require-corp`); breaks non-CORP thumbnails & popups | Automatically falls back to single-threaded `@ffmpeg/core` |
| **`@ffmpeg/ffmpeg` wrapper** | Worker RPC bridge | **Replaced with local inline Blob Worker** in `js/processor.js` | ~2 KB inline (vs. ~15 KB wrapper) | 100% | None required (Blob URL worker is same-origin) | Job-level fallback if CSP blocks Blob workers |
| **`lib/zip.js`** (STORE ZIP32) | Carousel batch ZIP & unmerged mux fallback | **Local module** (replaces `JSZip` / `fflate`) | ~2 KB (vs. ~98 KB `JSZip` / ~30 KB `fflate`) | 100% offline, zero external requests | None required | Explicit `RangeError` above 4 GiB ZIP32 limit |
| **Native `OffscreenCanvas` / `<canvas>`** | Image conversion (JPG / PNG / WebP) | **Browser built-in** (replaces `@jsquash/*` WASM) | 0 KB | 100% (needs CORS-readable bytes) | None required | `OffscreenCanvas` → `<canvas>`, `createImageBitmap` → `<img>` decode, or 1-click save original bytes |
| **Native `DOMParser`** | Facebook DASH MPD parsing | **Browser built-in** in `js/adapters/facebook.js` (replaces `dash.js` / `mpd-parser`) | 0 KB | 100% | None required | Returns `[]` if unavailable; progressive HD/SD URLs still work |
| **Watermark handling** | Clean media output | **Source-level first** (e.g., TikTok `playAddr`) + optional FFmpeg `clean` filter | 0 KB (or `@ffmpeg/core` for filter) | Source-level always; filter needs `ffmpeg.wasm` | None required | Original video download + local `ffmpeg` `crop`/`delogo` command |

## Project Structure

```text
extractor/
├── index.html              # Semantic app shell & layout (links css/* and js/app.js)
├── package.json            # Minimal { "type": "module" } + npm scripts (0 dependencies)
├── README.md               # REA findings, CORS notes, library decisions, usage
├── ARCHITECTURE.md         # Extraction strategies, ESM graph, adapter contract, fallbacks
├── css/
│   ├── theme.css           # Colour tokens, dark theme, gradients, motion curves, accents
│   └── style.css           # Mobile-first layout, components, tactile states, reduced-motion
├── js/
│   ├── app.js              # Main controller, state machine & UI wiring
│   ├── core.js             # Config, DOM/format/scrape utils, errors, Settings, Net, media model
│   ├── detector.js         # URL identification & platform adapter routing
│   ├── processor.js        # Capability detection, FFmpeg Blob-worker engine, Canvas convert, jobs
│   ├── ui.js               # Options planner, dynamic rendering, progress & toast feedback
│   └── adapters/           # One self-contained ES module per platform
│       ├── shared.js       # Shared MetaMedia & resolveViaProxy helpers
│       ├── youtube.js
│       ├── instagram.js
│       ├── tiktok.js
│       ├── facebook.js
│       ├── x.js
│       ├── threads.js
│       └── direct.js       # Catch-all extension matcher (registered last)
├── lib/
│   └── zip.js              # Local STORE ZIP32 ES module (chosen over CDN JSZip/fflate)
├── proxy/
│   ├── server.mjs          # Local static server + CORS proxy + optional yt-dlp / --coop-coep
│   └── worker.js           # Cloudflare Worker CORS proxy
├── scripts/
│   └── vendor-ffmpeg.mjs   # Optional helper to fetch/validate ./vendor/ffmpeg/ locally
└── tests/
    ├── adapters.test.mjs   # Adapter, detector, proxy parity, traversal & shell tests
    ├── processor.test.mjs  # ZIP, capability, FFmpeg args, fallback, vendor & COOP/COEP tests
    ├── e2e.cjs             # Playwright E2E suite (requires Node playwright + ffmpeg)
    └── mocknet.cjs         # Mock upstream internet for tests/e2e.cjs
```

## How to Update or Add an Adapter

- **Update an existing platform:** Edit only `js/adapters/<platform>.js` (e.g., rotated `doc_id`, client profile constants, JSON paths, or CSS selectors). If `proxyHosts` changes, mirror it in [`proxy/worker.js`](proxy/worker.js) (`proxy/server.mjs` imports it automatically).
- **Add a new platform:**
  1. Create `js/adapters/<id>.js` exporting `META`, `proxyHosts`, `createAdapter(core)`, and `export default createAdapter()`.
  2. Register it in [`js/detector.js`](js/detector.js) **before** `direct`.
  3. Add its `proxyHosts` to `ALLOWED_SUFFIXES` in [`proxy/worker.js`](proxy/worker.js) (`proxy/server.mjs` picks it up automatically on startup).
  4. Add unit/fixture assertions to [`tests/adapters.test.mjs`](tests/adapters.test.mjs) and run `npm test`.

## Tests

Run the zero-dependency adapter, detector, processing, proxy-parity, and static-security suites:
```bash
npm test
# or: node --test tests/adapters.test.mjs tests/processor.test.mjs
```

Run the full browser end-to-end suite (requires Node `playwright` and `ffmpeg`/`ffprobe` on `PATH`):
```bash
node tests/e2e.cjs
```
