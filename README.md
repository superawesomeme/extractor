# Media Extractor

Zero-build, modular browser media extractor supporting **YouTube**, **Instagram**, **TikTok**, **Facebook**, **X (Twitter)**, **Threads**, and **Direct File** URLs — with no paid or rate-limited third-party extractor APIs.

See [`ARCHITECTURE.md`](ARCHITECTURE.md) for per-platform extraction patterns, token/signature handling, browser CORS analysis, and the adapter contract.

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

The proxy derives its host allowlist automatically from `adapters/*.js` (`proxyHosts`), serves `index.html` and `adapters/*.js`, and exposes `/proxy`, `/proxy/health`, and (if `yt-dlp` is on `PATH`) `/proxy/ytdlp`.

### 3. Optional Cloudflare Worker proxy
```bash
npx wrangler deploy proxy/worker.js --name media-extractor-proxy --compatibility-date 2026-01-01
```
Configure the deployed `/proxy` URL in Settings (optional env vars: `ALLOW_ORIGIN`, `EXTRA_ALLOW`). Note: YouTube `googlevideo.com` URLs are IP-bound, so [`proxy/server.mjs`](proxy/server.mjs) is recommended for YouTube.

### 4. Optional offline `ffmpeg.wasm`
Place single-threaded `@ffmpeg/core` files (`ffmpeg-core.js`, `ffmpeg-core.wasm`) in `./vendor/ffmpeg/` to avoid fetching from CDN when muxing DASH streams, converting audio/MP3, or rendering GIFs.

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
├── index.html             # Zero-build UI, core utilities, options planner, job runner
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
│   ├── server.mjs         # Local static server + CORS proxy + optional yt-dlp bridge
│   └── worker.js          # Edge/Cloudflare Worker CORS proxy
├── tests/
│   ├── adapters.test.mjs  # Contract, parser, proxy parity, traversal, and leak tests
│   ├── e2e.cjs            # Playwright end-to-end suite (requires playwright + ffmpeg)
│   └── mocknet.cjs        # Mock upstream internet for tests/e2e.cjs
└── ARCHITECTURE.md        # Detailed extraction patterns, CORS matrix, and contract
```

## Tests

Run the zero-dependency adapter, proxy-parity, and static-security test suite:
```bash
node --test tests/adapters.test.mjs
```

Run the full browser end-to-end suite (requires Node `playwright` and `ffmpeg`/`ffprobe` on `PATH`):
```bash
node tests/e2e.cjs
```
