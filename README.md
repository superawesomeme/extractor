# Media Extractor

Zero-build, modular browser media extractor supporting **YouTube**, **Instagram**, **TikTok**, **Facebook**, **X (Twitter)**, **Threads**, and **Direct File** URLs — with no paid or rate-limited third-party extractor APIs.

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for per-platform extraction patterns, token/signature handling, browser CORS analysis, the adapter contract, and the client-side processing design.

## Quick Start

### 1. Direct in the browser (no proxy)
Open [`index.html`](index.html) directly over `file://` or any static host.
- **X (Twitter)** and CORS-enabled **Direct File** URLs work completely client-side.
- **YouTube** and **TikTok** return metadata via public oEmbed.
- **Instagram**, **Facebook**, **Threads**, **TikTok**, and **YouTube** also support offline pasting of `view-source:` HTML or bookmarklet bundles.

### 2. Local CORS proxy (recommended)
```bash
node proxy/server.mjs
```
Then open `http://127.0.0.1:8787`. Zero npm dependencies (Node 18+).

Useful flags:
- `--port 9000 --host 0.0.0.0` — change listen port/interface
- `--allow example.com,cdn.example.net` — allow additional hosts for direct files
- `--allow-any` — open proxy for direct files (keep strictly private/local)
- `--no-ytdlp` — disable the optional `yt-dlp` fallback bridge
- `--coop-coep` — opt-in `Cross-Origin-Opener-Policy: same-origin` + `Cross-Origin-Embedder-Policy: require-corp` headers (for `SharedArrayBuffer` / custom `core-mt` builds). **OFF by default** because single-threaded `@ffmpeg/core` needs no special headers, and enabling COEP breaks cross-origin thumbnails without CORP headers as well as popup/bookmarklet flows.

The proxy derives its host allowlist automatically from `adapters/*.js` (`proxyHosts`), serves `index.html`, `lib/*.js`, `adapters/*.js`, and optional `vendor/`, and exposes `/proxy`, `/proxy/health`, and (if `yt-dlp` is on `PATH`) `/proxy/ytdlp`.

### 3. Optional Cloudflare Worker proxy
```bash
npx wrangler deploy proxy/worker.js --name media-extractor-proxy --compatibility-date 2026-01-01
```
Configure the deployed `/proxy` URL in Settings (optional env vars: `ALLOW_ORIGIN`, `EXTRA_ALLOW`). Note: YouTube `googlevideo.com` URLs are IP-bound, so [`proxy/server.mjs`](proxy/server.mjs) is recommended for YouTube.

### 4. Optional offline `ffmpeg.wasm` vendoring
Single-threaded `@ffmpeg/core` (`0.12.10`, ~32 MB wasm) loads lazily from CDN and caches in Cache Storage. To serve it locally for offline or air-gapped use, run:
```bash
node scripts/vendor-ffmpeg.mjs
```
(Or copy from an existing directory: `node scripts/vendor-ffmpeg.mjs --from /path/to/dist/umd --out ./vendor/ffmpeg`.)
`vendor/ffmpeg/` is gitignored so the 32 MB binary is not committed. The app automatically probes `./vendor/ffmpeg/` first before falling back to jsDelivr and unpkg.

## Client-Side Processing & Library Decisions

All browser post-processing lives in [`lib/processor.js`](lib/processor.js) and [`lib/zip.js`](lib/zip.js). Each library was evaluated on bundle size, offline reliability, `SharedArrayBuffer`/COOP/COEP header requirements, and graceful fallback behavior:

| Library / Approach | Purpose | Choice (CDN vs. Local) | Bundle Size | Offline Reliability | COOP/COEP / `SharedArrayBuffer` | Graceful Fallback |
| --- | --- | --- | --- | --- | --- | --- |
| **`@ffmpeg/core` 0.12.10** (single-threaded UMD) | DASH muxing (`-c copy`), MP3/M4A audio, palette GIF, optional `clean` (`crop`/`delogo`) | **Hybrid:** local `./vendor/ffmpeg/` first, then jsDelivr → unpkg CDN + Cache Storage | ~32 MB wasm (lazy-loaded only when needed) | Full with `scripts/vendor-ffmpeg.mjs` or cached after first run | **None required** | `mux`: ZIP of unmerged video + audio + `README-merge.txt` with exact local `ffmpeg` command. `audio`/`gif`/`clean`: download original stream + command |
| **`@ffmpeg/core-mt`** (multi-threaded pthread core) | Parallel FFmpeg | **Rejected as default** (auto-downgraded when `!crossOriginIsolated`) | ~32 MB wasm + worker | Manual vendoring only | **Required** (`same-origin` + `require-corp`); breaks non-CORP thumbnails & popups | Automatically falls back to single-threaded `@ffmpeg/core` |
| **`@ffmpeg/ffmpeg` wrapper** | Worker RPC bridge | **Replaced with local inline Blob Worker** in `lib/processor.js` | ~2 KB inline (vs. ~15 KB wrapper) | 100% (`http://` and `file://`) | None required (Blob URL worker is same-origin) | Job-level fallback if CSP blocks Blob workers |
| **`lib/zip.js`** (STORE ZIP32) | Carousel batch ZIP & unmerged mux fallback | **Local module** (replaces `JSZip` / `fflate`) | ~2 KB (vs. ~98 KB `JSZip` / ~30 KB `fflate`) | 100% offline, zero external requests | None required | Explicit `RangeError` above 4 GiB ZIP32 limit |
| **Native `OffscreenCanvas` / `<canvas>`** | Image conversion (JPG / PNG / WebP) | **Browser built-in** (replaces `@jsquash/*` WASM) | 0 KB | 100% (needs CORS-readable bytes) | None required | `OffscreenCanvas` → `<canvas>`, `createImageBitmap` → `<img>` decode, or 1-click save original bytes |
| **Native `DOMParser`** | Facebook DASH MPD parsing | **Browser built-in** in `adapters/facebook.js` (replaces `dash.js` / `mpd-parser`) | 0 KB | 100% | None required | Returns `[]` if unavailable; progressive HD/SD URLs still work |
| **Watermark handling** | Clean media output | **Source-level first** (e.g., TikTok `playAddr`) + optional FFmpeg `clean` filter | 0 KB (or `@ffmpeg/core` for filter) | Source-level always; filter needs `ffmpeg.wasm` | None required | Original video download + local `ffmpeg` `crop`/`delogo` command |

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

## Repository Layout

```text
extractor/
├── index.html             # Zero-build UI, core utilities, options planner
├── lib/
│   ├── zip.js             # Zero-dependency STORE ZIP32 writer (crc32, makeZip, makeZipBytes)
│   └── processor.js       # Capability detection, FFmpeg Blob-worker engine, Canvas convert, Job runner, fallbacks
├── adapters/
│   ├── shared.js          # Registry + shared MetaMedia & resolveViaProxy helpers
│   ├── youtube.js         # YouTube (oEmbed, InnerTube VISIONOS, watch HTML)
│   ├── instagram.js       # Instagram (GraphQL, embed, data-sjs, igShortcodeToPk)
│   ├── tiktok.js          # TikTok (rehydration JSON, oEmbed, cookie/Referer hook)
│   ├── facebook.js        # Facebook (Relay JSON, DASH MPD parseMPD)
│   ├── x.js               # X/Twitter (syndication API + deterministic token)
│   ├── threads.js         # Threads (Relay JSON, embed, OpenGraph)
│   └── direct.js          # Catch-all direct media extension adapter
├── proxy/
│   ├── server.mjs         # Local static server + CORS proxy + optional yt-dlp / --coop-coep
│   └── worker.js          # Edge/Cloudflare Worker CORS proxy
├── scripts/
│   └── vendor-ffmpeg.mjs  # Optional helper to fetch/validate ./vendor/ffmpeg/ locally
├── tests/
│   ├── adapters.test.mjs  # Adapter contract, parser, proxy parity, traversal, and leak tests
│   ├── processor.test.mjs # ZIP, capability, FFmpeg args, fallback, vendor script, and COOP/COEP tests
│   ├── e2e.cjs            # Playwright end-to-end suite (requires playwright + ffmpeg)
│   └── mocknet.cjs        # Mock upstream internet for tests/e2e.cjs
└── ARCHITECTURE.md        # Detailed extraction patterns, CORS matrix, contract, and processing design
```

## Tests

Run the zero-dependency adapter, processing, proxy-parity, and static-security suites:
```bash
node --test tests/adapters.test.mjs tests/processor.test.mjs
```

Run the full browser end-to-end suite (requires Node `playwright` and `ffmpeg`/`ffprobe` on `PATH`):
```bash
node tests/e2e.cjs
```
