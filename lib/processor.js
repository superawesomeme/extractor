/**
 * Client-Side Media Processing Module
 * ===================================
 * Dual-environment zero-build module:
 *   - Browser (<script src="lib/processor.js">): attaches window.ExtractorProcessor
 *   - Node.js (require('./lib/processor.js')):
 *       exports { createProcessor, LIBRARY_DECISIONS, detectCapabilities,
 *                 isMultiThreadedUrl, buildFFmpegArgs, buildFallbackPlan }
 *
 * Library Evaluation & Trade-offs:
 *   1. @ffmpeg/core 0.12.10 (single-threaded UMD, ~32 MB wasm) — HYBRID (local first, CDN fallback):
 *      - Why NOT bundled directly in git or inlined: 32 MB wasm (~43 MB base64)
 *        would bloat repository clones and block first paint for sessions that
 *        never mux or transcode.
 *      - Strategy: Probe ./vendor/ffmpeg/ first (populate via
 *        `node scripts/vendor-ffmpeg.mjs` for offline/air-gapped use), then fall
 *        back to jsDelivr CDN, then unpkg CDN, storing fetched assets in Cache Storage.
 *      - Headers: Needs NO SharedArrayBuffer and NO COOP/COEP headers. Stream
 *        copies (-c copy) and LAME MP3 encoding are single-threaded workloads.
 *   2. @ffmpeg/core-mt (multi-threaded pthread core) — REJECTED AS DEFAULT:
 *      - Requires SharedArrayBuffer, which browsers gate behind strict
 *        cross-origin isolation (COOP: same-origin + COEP: require-corp).
 *      - Enabling COEP breaks cross-origin thumbnails lacking CORP headers and
 *        breaks popup/bookmarklet workflows. Custom core-mt URLs are rejected
 *        with automatic downgrade to single-threaded core when !crossOriginIsolated.
 *      - Optional opt-in: `node proxy/server.mjs --coop-coep` sends both headers.
 *   3. @ffmpeg/ffmpeg wrapper — REPLACED WITH LOCAL INLINE BLOB WORKER (~55 lines):
 *      - The official wrapper spawns an ES-module worker from its own CDN URL,
 *        which browsers block cross-origin and under file://. An inlined Blob
 *        Worker is same-origin by construction and works over http:// and file://.
 *   4. Image conversion — NATIVE OffscreenCanvas / <canvas> (0 KB):
 *      - Replaces multi-MB WASM codecs (@jsquash/*). Requires CORS-readable bytes
 *        so the canvas is not tainted. Trade-off: codec support depends on browser
 *        (e.g., Safari may emit PNG when asked for WebP; callers check blob.type).
 *   5. ZIP packaging — LOCAL lib/zip.js (~2 KB STORE ZIP32):
 *      - Replaces JSZip (~98 KB) / fflate (~30 KB). Media files are already
 *        compressed so DEFLATE saves <2%. Trade-off: 4 GiB ZIP32 archive limit.
 *   6. DASH MPD parsing — NATIVE DOMParser (0 KB, in adapters/facebook.js):
 *      - Replaces dash.js (~450 KB) / mpd-parser (~40 KB). Facebook manifests
 *        only require <Representation>/<BaseURL> extraction; no MSE playback.
 *   7. Watermark handling — SOURCE-LEVEL FIRST, OPTIONAL FFmpeg filter fallback:
 *      - Platform adapters prefer clean un-watermarked playback streams (e.g.
 *        TikTok playAddr over downloadAddr). When only a watermarked source is
 *        available, buildFFmpegArgs supports explicit opt-in `clean` recipes
 *        (`crop` or `delogo`), re-encoding video with libx264 (-crf 20 -preset fast).
 *
 * Graceful Fallbacks (no special headers or missing/blocked ffmpeg.wasm):
 *   - mux   → `mux-fallback-zip`: STORE ZIP with separate video, audio, and
 *             README-merge.txt containing the exact local `ffmpeg -i ... -c copy` command.
 *   - audio → original audio stream (if available) or original video + local ffmpeg command.
 *   - gif   → original video + local ffmpeg palettegen command.
 *   - clean → original video + local ffmpeg filter command.
 *   - image → original unmodified image bytes (zero re-fetch via `prefetched`).
 */
(function (root, factory) {
  'use strict';
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = factory();
  } else {
    const api = factory();
    root.ExtractorProcessor = api.createProcessor(root.ExtractorCore || {}, root.ExtractorZip);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_CONFIG = {
    ffmpeg: {
      version: '0.12.10',
      cdnBase: 'https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/',
      cdnFallbacks: ['https://unpkg.com/@ffmpeg/core@0.12.10/dist/umd/'],
      localBase: './vendor/ffmpeg/',
      wasmBytes: 32232419,
      cacheName: 'mx-ffmpeg-core-0.12.10',
    },
    streamThresholdBytes: 512 * 1024 * 1024,
  };

  const DEFAULT_MIME = {
    mp4: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime', '3gp': 'video/3gpp',
    m4a: 'audio/mp4', mp3: 'audio/mpeg', opus: 'audio/ogg', ogg: 'audio/ogg', wav: 'audio/wav', aac: 'audio/aac', flac: 'audio/flac',
    jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp', gif: 'image/gif', heic: 'image/heic', avif: 'image/avif', zip: 'application/zip',
  };

  const LIBRARY_DECISIONS = Object.freeze([
    {
      name: '@ffmpeg/core (single-threaded)',
      category: 'muxing / transcoding / audio / GIF / clean',
      strategy: 'hybrid (local ./vendor/ffmpeg/ first, multi-CDN fallback + Cache Storage)',
      size: '~32 MB wasm (lazy-loaded)',
      offline: 'Yes (via node scripts/vendor-ffmpeg.mjs or Cache Storage)',
      headers: 'None required (no SharedArrayBuffer / COOP / COEP)',
      fallback: 'Unmerged ZIP + README-merge.txt (mux), or original stream download + local ffmpeg command',
    },
    {
      name: '@ffmpeg/core-mt (multi-threaded)',
      category: 'parallel FFmpeg (optional / rejected as default)',
      strategy: 'not used by default; auto-downgraded when !crossOriginIsolated',
      size: '~32 MB wasm + worker',
      offline: 'Requires manual vendoring',
      headers: 'Requires COOP: same-origin + COEP: require-corp (opt-in via --coop-coep)',
      fallback: 'Automatically falls back to single-threaded @ffmpeg/core',
    },
    {
      name: '@ffmpeg/ffmpeg wrapper',
      category: 'FFmpeg worker bridge',
      strategy: 'replaced with local ~55-line inline Blob Worker',
      size: '~2 KB inline (vs ~15 KB wrapper)',
      offline: 'Yes (works over http:// and file://)',
      headers: 'None required (Blob URL worker is same-origin)',
      fallback: 'Graceful job fallback if CSP/environment blocks Blob workers',
    },
    {
      name: 'lib/zip.js (STORE ZIP32)',
      category: 'carousel batch ZIP & unmerged mux fallback',
      strategy: 'local vendored module (replaces JSZip / fflate)',
      size: '~2 KB (vs ~98 KB JSZip / ~30 KB fflate)',
      offline: 'Yes (100% offline, zero external requests)',
      headers: 'None required',
      fallback: 'Throws RangeError above 4 GiB ZIP32 limit',
    },
    {
      name: 'Native OffscreenCanvas / <canvas>',
      category: 'image format conversion (JPG / PNG / WebP)',
      strategy: 'browser built-in (replaces @jsquash/* WASM)',
      size: '0 KB',
      offline: 'Yes (requires CORS-readable bytes)',
      headers: 'None required',
      fallback: 'Falls back from OffscreenCanvas to <canvas>, <img> decode, or saves original bytes',
    },
    {
      name: 'Native DOMParser',
      category: 'Facebook DASH MPD XML manifest parsing',
      strategy: 'browser built-in (in adapters/facebook.js; replaces dash.js / mpd-parser)',
      size: '0 KB',
      offline: 'Yes',
      headers: 'None required',
      fallback: 'Returns [] if DOMParser unavailable; progressive HD/SD URLs still work',
    },
    {
      name: 'Watermark avoidance / clean filter',
      category: 'clean media output',
      strategy: 'source-level preference (e.g. TikTok playAddr) + optional FFmpeg crop/delogo',
      size: '0 KB (or @ffmpeg/core when filter is used)',
      offline: 'Source-level always; filter needs ffmpeg.wasm',
      headers: 'None required',
      fallback: 'Original video download + local ffmpeg filter command',
    },
  ]);

  const KIND_LABEL = { muxed: 'video', video: 'video stream', audio: 'audio', image: 'image' };

  const defaultCL = (ext) => ({
    mp4: 'MP4', webm: 'WebM', mkv: 'MKV', m4a: 'M4A', mp3: 'MP3', opus: 'Opus', ogg: 'OGG',
    mov: 'MOV', '3gp': '3GP', jpg: 'JPG', png: 'PNG', webp: 'WebP', gif: 'GIF', heic: 'HEIC',
    avif: 'AVIF', wav: 'WAV', flac: 'FLAC', aac: 'AAC', m4v: 'M4V', zip: 'ZIP',
  }[ext] || String(ext || '').toUpperCase());

  const defaultWithExt = (name, ext) => `${String(name || 'download').replace(/\.(mp4|webm|mkv|m4a|mp3|jpg|png|webp|gif|zip)$/i, '')}.${ext}`;
  const defaultClamp01 = (x) => Math.max(0, Math.min(1, Number(x) || 0));
  const defaultAbortError = () => new DOMException('Cancelled', 'AbortError');
  const defaultIsAbort = (e) => e?.name === 'AbortError' || e?.code === 'ABORT';

  function defaultExtractError(code, message, opts = {}) {
    const err = new Error(message);
    err.name = 'ExtractError';
    err.code = code;
    err.hints = opts.hints || [];
    err.actions = opts.actions || [];
    if (opts.fallback) err.fallback = opts.fallback;
    return err;
  }

  function defaultFmt() {
    return {
      bytes(n) {
        if (!n || n < 0) return '0 B';
        const u = ['B', 'KB', 'MB', 'GB'];
        let i = 0; let v = n;
        while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
        return `${v < 10 && i ? v.toFixed(1) : Math.round(v)} ${u[i]}`;
      },
      pct: (p) => `${Math.round(defaultClamp01(p) * 100)}%`,
    };
  }

  function defaultExtFromMime(mime) {
    const m = String(mime || '').split(';')[0].trim().toLowerCase();
    if (!m || m === 'application/octet-stream') return '';
    if (m === 'image/jpeg') return 'jpg';
    if (m === 'audio/mpeg') return 'mp3';
    if (m === 'audio/mp4') return 'm4a';
    return Object.keys(DEFAULT_MIME).find((k) => DEFAULT_MIME[k] === m) || '';
  }

  async function defaultReadAll(res, total, onProgress = () => {}, signal) {
    if (!res.body?.getReader) {
      const buf = new Uint8Array(await res.arrayBuffer());
      onProgress(1, buf.length, buf.length);
      return buf;
    }
    const reader = res.body.getReader();
    const chunks = [];
    let got = 0;
    const onAbort = () => reader.cancel().catch(() => {});
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(value);
        got += value.length;
        onProgress(total ? Math.min(got / total, 0.999) : NaN, got, total);
      }
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
    if (signal?.aborted) throw defaultAbortError();
    onProgress(1, got, got);
    if (chunks.length === 1) return chunks[0];
    const out = new Uint8Array(got);
    let o = 0;
    for (const c of chunks) { out.set(c, o); o += c.length; }
    return out;
  }

  /** Detect whether a URL points at the multi-threaded (@ffmpeg/core-mt) build. */
  function isMultiThreadedUrl(url) {
    return /core-mt|ffmpeg-core\.worker\.js/i.test(String(url || ''));
  }

  /**
   * Probe runtime capabilities without throwing in restricted tabs or Node.
   */
  function detectCapabilities(env = globalThis) {
    const webAssembly = typeof env.WebAssembly === 'object' && env.WebAssembly !== null;
    const worker = typeof env.Worker === 'function';
    const blobUrl = typeof env.Blob === 'function' && typeof env.URL?.createObjectURL === 'function';
    const crossOriginIsolated = Boolean(env.crossOriginIsolated);
    const sharedArrayBuffer = typeof env.SharedArrayBuffer === 'function';
    const ffmpegSingleThread = webAssembly && worker && blobUrl;
    const ffmpegMultiThread = ffmpegSingleThread && crossOriginIsolated && sharedArrayBuffer;

    let ffmpegUnavailableReason = null;
    if (!webAssembly) ffmpegUnavailableReason = 'WebAssembly is disabled or unavailable in this browser.';
    else if (!worker) ffmpegUnavailableReason = 'Web Workers are unavailable in this environment.';
    else if (!blobUrl) ffmpegUnavailableReason = 'Blob URLs are unavailable in this environment.';

    const imageCanvas = typeof env.OffscreenCanvas === 'function'
      ? 'offscreen'
      : (env.document && typeof env.document.createElement === 'function')
        ? 'dom'
        : 'none';

    return {
      webAssembly,
      worker,
      blobUrl,
      crossOriginIsolated,
      sharedArrayBuffer,
      ffmpegSingleThread,
      ffmpegMultiThread,
      ffmpegUnavailableReason,
      imageCanvas,
      createImageBitmap: typeof env.createImageBitmap === 'function',
      cacheStorage: Boolean(env.caches && env.isSecureContext),
      zip: true,
      protocol: env.location?.protocol || '',
    };
  }

  function validateNonNegInt(val, label) {
    if (!Number.isInteger(val) || val < 0) {
      throw defaultExtractError('FFMPEG', `Invalid ${label}: expected a non-negative integer.`);
    }
    return val;
  }

  function validatePosInt(val, label) {
    if (!Number.isInteger(val) || val <= 0) {
      throw defaultExtractError('FFMPEG', `Invalid ${label}: expected a positive integer.`);
    }
    return val;
  }

  /** Build exact FFmpeg CLI argument arrays for each supported processing recipe. */
  function buildFFmpegArgs(recipe, paths = {}) {
    const ext = recipe.ext || 'mp4';
    const out = paths.out || `out.${ext}`;
    switch (recipe.op) {
      case 'mux': {
        const vin = paths.vin || `v.${recipe.video?.container || 'mp4'}`;
        const ain = paths.ain || `a.${recipe.audio?.container || 'm4a'}`;
        return [
          '-hide_banner', '-i', vin, '-i', ain,
          '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy',
          ...(ext === 'mp4' ? ['-movflags', '+faststart'] : []),
          out,
        ];
      }
      case 'audio': {
        const inp = paths.inp || `in.${recipe.source?.container || 'mp4'}`;
        const codec = recipe.codec === 'mp3'
          ? ['-c:a', 'libmp3lame', '-b:a', `${recipe.kbps || 192}k`]
          : recipe.codec === 'copy'
            ? ['-c:a', 'copy']
            : ['-c:a', 'aac', '-b:a', '192k'];
        return [
          '-hide_banner', '-i', inp, '-vn', '-map', '0:a:0',
          ...codec,
          ...(ext === 'm4a' ? ['-movflags', '+faststart'] : []),
          out,
        ];
      }
      case 'gif': {
        const inp = paths.inp || 'in.mp4';
        return [
          '-hide_banner', '-i', inp,
          '-vf', 'fps=15,scale=480:-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4',
          '-loop', '0',
          out,
        ];
      }
      case 'clean': {
        const inp = paths.inp || `in.${recipe.source?.container || 'mp4'}`;
        let vf;
        if (recipe.mode === 'crop') {
          const top = validateNonNegInt(recipe.top ?? 0, 'crop.top');
          const bottom = validateNonNegInt(recipe.bottom ?? 0, 'crop.bottom');
          const left = validateNonNegInt(recipe.left ?? 0, 'crop.left');
          const right = validateNonNegInt(recipe.right ?? 0, 'crop.right');
          if (top === 0 && bottom === 0 && left === 0 && right === 0) {
            throw defaultExtractError('FFMPEG', 'Invalid crop bounds: at least one edge must be greater than 0.');
          }
          vf = `crop=iw-${left + right}:ih-${top + bottom}:${left}:${top}`;
        } else if (recipe.mode === 'delogo') {
          const x = validateNonNegInt(recipe.x, 'delogo.x');
          const y = validateNonNegInt(recipe.y, 'delogo.y');
          const w = validatePosInt(recipe.w, 'delogo.w');
          const h = validatePosInt(recipe.h, 'delogo.h');
          vf = `delogo=x=${x}:y=${y}:w=${w}:h=${h}`;
        } else {
          throw defaultExtractError('FFMPEG', `Unsupported clean mode: ${recipe.mode}`);
        }
        return [
          '-hide_banner', '-i', inp,
          '-vf', vf,
          '-c:v', 'libx264', '-crf', '20', '-preset', 'fast',
          '-c:a', 'copy',
          ...(ext === 'mp4' ? ['-movflags', '+faststart'] : []),
          out,
        ];
      }
      default:
        throw new Error(`Unsupported FFmpeg recipe op: ${recipe.op}`);
    }
  }

  function quoteCmdArg(s) {
    return `"${String(s).replace(/"/g, '\\"')}"`;
  }

  /**
   * Construct a 1-click graceful fallback plan when in-browser processing fails
   * or is unavailable (e.g., blocked CDN, missing WebAssembly/Worker, decode error).
   */
  function buildFallbackPlan(recipe, { prefetched = null, reason = '' } = {}) {
    const baseName = recipe.filename || 'download';
    const why = reason ? ` (${reason})` : '';
    switch (recipe.op) {
      case 'mux': {
        const vExt = recipe.video?.container || 'mp4';
        const aExt = recipe.audio?.container || 'm4a';
        const outExt = recipe.ext || 'mp4';
        const vFile = defaultWithExt(`${baseName}_video`, vExt);
        const aFile = defaultWithExt(`${baseName}_audio`, aExt);
        const outFile = defaultWithExt(baseName, outExt);
        const faststart = outExt === 'mp4' ? ' -movflags +faststart' : '';
        const command = `ffmpeg -i ${quoteCmdArg(vFile)} -i ${quoteCmdArg(aFile)} -map 0:v:0 -map 1:a:0 -c copy${faststart} ${quoteCmdArg(outFile)}`;
        return {
          label: 'Download separate video + audio (ZIP)',
          title: 'Packaging unmerged streams',
          command,
          note: `In-browser merging wasn't available${why}. Both streams were saved unmerged inside a ZIP with merge instructions.`,
          recipe: {
            op: 'mux-fallback-zip',
            video: recipe.video,
            audio: recipe.audio,
            ext: outExt,
            filename: `${baseName}_unmerged`,
            command,
            reason,
            prefetched: prefetched && (prefetched.video || prefetched.audio)
              ? { video: prefetched.video || null, audio: prefetched.audio || null }
              : null,
          },
        };
      }
      case 'audio': {
        const src = recipe.source;
        const srcExt = src?.container || (src?.kind === 'audio' ? 'm4a' : 'mp4');
        const inpFile = defaultWithExt(baseName, srcExt);
        const outFile = defaultWithExt(baseName, recipe.ext || 'mp3');
        const codec = recipe.codec === 'mp3'
          ? `-c:a libmp3lame -b:a ${recipe.kbps || 192}k`
          : recipe.codec === 'copy'
            ? '-c:a copy'
            : '-c:a aac -b:a 192k';
        const command = `ffmpeg -i ${quoteCmdArg(inpFile)} -vn -map 0:a:0 ${codec} ${quoteCmdArg(outFile)}`;
        const isAudio = src?.kind === 'audio';
        return {
          label: isAudio ? 'Download original audio stream' : 'Download original video instead',
          title: isAudio ? 'Saving original audio' : 'Saving original video',
          command,
          note: `In-browser audio conversion wasn't available${why}. Saved the original ${isAudio ? 'audio' : 'video'} stream instead.`,
          recipe: {
            op: 'download',
            stream: src,
            ext: srcExt,
            filename: baseName,
            prefetched: prefetched?.source || null,
          },
        };
      }
      case 'gif': {
        const src = recipe.source;
        const srcExt = src?.container || 'mp4';
        const inpFile = defaultWithExt(baseName, srcExt);
        const outFile = defaultWithExt(baseName, 'gif');
        const command = `ffmpeg -i ${quoteCmdArg(inpFile)} -vf "fps=15,scale=480:-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4" -loop 0 ${quoteCmdArg(outFile)}`;
        return {
          label: 'Download original MP4 instead',
          title: 'Saving original video',
          command,
          note: `In-browser GIF rendering wasn't available${why}. Saved the original video instead.`,
          recipe: {
            op: 'download',
            stream: src,
            ext: srcExt,
            filename: baseName,
            prefetched: prefetched?.source || null,
          },
        };
      }
      case 'clean': {
        const src = recipe.source;
        const srcExt = src?.container || 'mp4';
        const inpFile = defaultWithExt(baseName, srcExt);
        const outFile = defaultWithExt(`${baseName}_clean`, recipe.ext || srcExt);
        let filterHint = '<crop or delogo filter>';
        try {
          const args = buildFFmpegArgs(recipe, { inp: inpFile, out: outFile });
          const idx = args.indexOf('-vf');
          if (idx >= 0) filterHint = args[idx + 1];
        } catch { /* keep generic hint */ }
        const command = `ffmpeg -i ${quoteCmdArg(inpFile)} -vf ${quoteCmdArg(filterHint)} -c:v libx264 -crf 20 -preset fast -c:a copy ${quoteCmdArg(outFile)}`;
        return {
          label: 'Download original video instead',
          title: 'Saving original video',
          command,
          note: `In-browser watermark filtering wasn't available${why}. Saved the original video instead.`,
          recipe: {
            op: 'download',
            stream: src,
            ext: srcExt,
            filename: baseName,
            prefetched: prefetched?.source || null,
          },
        };
      }
      case 'image': {
        const srcExt = recipe.stream?.container || 'jpg';
        return {
          label: 'Save original image',
          title: 'Saving original image',
          command: '',
          note: `In-browser image conversion wasn't available${why}. Saved the original image as served.`,
          recipe: {
            op: 'image',
            stream: recipe.stream,
            format: 'original',
            ext: srcExt,
            filename: baseName,
            prefetched: prefetched?.image || null,
          },
        };
      }
      default:
        return null;
    }
  }

  /**
   * Classic Worker entrypoint for single-threaded @ffmpeg/core UMD builds.
   * Inlined as a Blob URL so it stays same-origin under both http:// and file://.
   */
  function ffWorkerMain() {
    let core = null;
    self.onmessage = async ({ data: { id, type, payload } }) => {
      try {
        let result = true;
        const transfer = [];
        switch (type) {
          case 'load':
            importScripts(payload.coreURL);
            core = await self.createFFmpegCore({
              mainScriptUrlOrBlob: payload.coreURL + '#' + btoa(JSON.stringify({ wasmURL: payload.wasmURL, workerURL: '' })),
            });
            core.setLogger((d) => self.postMessage({ type: 'log', payload: d }));
            core.setProgress((d) => self.postMessage({ type: 'progress', payload: d }));
            break;
          case 'exec':
            core.setTimeout(-1);
            core.exec(...payload.args);
            result = core.ret;
            core.reset();
            break;
          case 'write':
            core.FS.writeFile(payload.path, payload.data);
            break;
          case 'read':
            result = core.FS.readFile(payload.path);
            transfer.push(result.buffer);
            break;
          case 'unlink':
            try { core.FS.unlink(payload.path); } catch (e) { /* already gone */ }
            break;
          default:
            throw new Error('unknown message ' + type);
        }
        self.postMessage({ id, type: 'result', payload: result }, transfer);
      } catch (e) {
        self.postMessage({ id, type: 'error', payload: String((e && e.message) || e) });
      }
    };
  }

  function createProcessor(core = {}, zipLib = null) {
    const CONFIG = core.CONFIG?.ffmpeg ? core.CONFIG : { ...DEFAULT_CONFIG, ...(core.CONFIG || {}), ffmpeg: { ...DEFAULT_CONFIG.ffmpeg, ...(core.CONFIG?.ffmpeg || {}) } };
    const Settings = core.Settings || { data: { ffmpegBase: '' } };
    const Net = core.Net || { proxy: { ok: false, template: '' }, fetchBinary: async () => { throw new Error('Net.fetchBinary not configured'); } };
    const ExtractError = core.ExtractError || class FallbackExtractError extends Error {
      constructor(code, message, opts = {}) {
        super(message);
        this.name = 'ExtractError';
        this.code = code;
        this.hints = opts.hints || [];
        this.actions = opts.actions || [];
        if (opts.fallback) this.fallback = opts.fallback;
      }
    };
    const HINTS = core.HINTS || { proxy: 'Start the local proxy with "node proxy/server.mjs".' };
    const MIME = core.MIME || DEFAULT_MIME;
    const extFromMime = core.extFromMime || defaultExtFromMime;
    const CL = core.CL || defaultCL;
    const withExt = core.withExt || defaultWithExt;
    const clamp01 = core.clamp01 || defaultClamp01;
    const abortError = core.abortError || defaultAbortError;
    const isAbort = core.isAbort || defaultIsAbort;
    const fmt = core.fmt || defaultFmt();
    const readAll = core.readAll || defaultReadAll;
    const triggerDownload = core.triggerDownload || (() => {});

    const ensureSlash = (u) => (u.endsWith('/') ? u : u + '/');

    const FFmpeg = {
      worker: null,
      ready: false,
      loading: null,
      seq: 0,
      pending: new Map(),
      assets: null,
      lastNotice: '',
      onLog: null,
      onProgress: null,

      capabilities() {
        return detectCapabilities();
      },

      async resolveCandidates() {
        const caps = this.capabilities();
        const candidates = [];
        let downgradedFromMT = false;
        const custom = Settings.data?.ffmpegBase?.trim();
        if (custom) {
          if (isMultiThreadedUrl(custom) && !caps.ffmpegMultiThread) {
            downgradedFromMT = true;
            this.lastNotice = 'Custom core-mt URL skipped because this tab is not cross-origin isolated (no SharedArrayBuffer / COOP / COEP). Falling back to single-threaded core.';
          } else {
            candidates.push({ base: ensureSlash(custom), source: 'custom', downgradedFromMT: false });
          }
        }
        if (/^https?:$/.test(caps.protocol) && typeof fetch === 'function') {
          try {
            const r = await fetch(CONFIG.ffmpeg.localBase + 'ffmpeg-core.js', { method: 'HEAD', cache: 'no-store' });
            if (r.ok) candidates.push({ base: CONFIG.ffmpeg.localBase, source: 'local', downgradedFromMT });
          } catch { /* no local copy */ }
        }
        candidates.push({ base: ensureSlash(CONFIG.ffmpeg.cdnBase), source: 'cdn', downgradedFromMT });
        for (const fb of CONFIG.ffmpeg.cdnFallbacks || []) {
          const norm = ensureSlash(fb);
          if (!candidates.some((c) => c.base === norm)) {
            candidates.push({ base: norm, source: 'cdn-fallback', downgradedFromMT });
          }
        }
        return candidates;
      },

      async resolveBase() {
        const list = await this.resolveCandidates();
        return list[0].base;
      },

      async fetchAsset(url, type, onProgress, expected = 0) {
        let cache = null;
        try {
          if (typeof caches !== 'undefined' && typeof isSecureContext !== 'undefined' && isSecureContext) {
            cache = await caches.open(CONFIG.ffmpeg.cacheName);
          }
        } catch { /* unavailable */ }
        const abs = new URL(url, typeof location !== 'undefined' ? location.href : 'http://localhost/').href;
        const hit = cache && await cache.match(abs).catch(() => null);
        if (hit) {
          const b = await hit.blob();
          onProgress(1);
          return URL.createObjectURL(new Blob([b], { type }));
        }
        const res = await fetch(abs);
        if (!res.ok) throw new Error(`HTTP ${res.status} while downloading ${abs}`);
        const total = Math.max(expected, +res.headers.get('content-length') || 0);
        const data = await readAll(res, total, (p) => onProgress(isNaN(p) ? 0 : p));
        const blob = new Blob([data], { type });
        if (cache) cache.put(abs, new Response(blob, { headers: { 'content-type': type } })).catch(() => {});
        return URL.createObjectURL(blob);
      },

      async load(onProgress = () => {}) {
        if (this.ready) { onProgress(1); return; }
        if (this.loading) return this.loading;
        this.loading = (async () => {
          const caps = this.capabilities();
          if (!caps.ffmpegSingleThread) {
            throw new Error(caps.ffmpegUnavailableReason || 'ffmpeg.wasm is not supported in this browser tab.');
          }
          if (!this.assets) {
            const candidates = await this.resolveCandidates();
            let lastErr = null;
            for (const cand of candidates) {
              let coreURL = null;
              let wasmURL = null;
              try {
                let pj = 0; let pw = 0;
                const report = () => onProgress(0.02 * pj + 0.98 * pw);
                [coreURL, wasmURL] = await Promise.all([
                  this.fetchAsset(cand.base + 'ffmpeg-core.js', 'text/javascript', (p) => { pj = p; report(); }),
                  this.fetchAsset(cand.base + 'ffmpeg-core.wasm', 'application/wasm', (p) => { pw = p; report(); }, CONFIG.ffmpeg.wasmBytes),
                ]);
                this.assets = { coreURL, wasmURL, base: cand.base, source: cand.source, downgradedFromMT: cand.downgradedFromMT };
                lastErr = null;
                break;
              } catch (e) {
                if (coreURL) URL.revokeObjectURL(coreURL);
                if (wasmURL) URL.revokeObjectURL(wasmURL);
                lastErr = e;
              }
            }
            if (!this.assets) throw lastErr || new Error('Could not download ffmpeg.wasm from any source.');
          }
          const src = `(${ffWorkerMain.toString()})()`;
          const workerBlobUrl = URL.createObjectURL(new Blob([src], { type: 'text/javascript' }));
          try {
            this.worker = new Worker(workerBlobUrl);
          } finally {
            URL.revokeObjectURL(workerBlobUrl);
          }
          this.worker.onmessage = (e) => this._onMessage(e.data);
          this.worker.onerror = (e) => {
            const err = new Error(e.message || 'ffmpeg worker crashed');
            for (const p of this.pending.values()) p.reject(err);
            this.pending.clear();
          };
          await this._call('load', { coreURL: this.assets.coreURL, wasmURL: this.assets.wasmURL });
          this.ready = true;
          onProgress(1);
        })();
        try {
          await this.loading;
        } catch (e) {
          this.terminate();
          throw new ExtractError('FFMPEG', `Couldn't start ffmpeg.wasm: ${e.message}`, {
            hints: [
              'Check your connection to cdn.jsdelivr.net / unpkg.com, or run "node scripts/vendor-ffmpeg.mjs" to place the core files in ./vendor/ffmpeg/.',
            ],
            actions: ['settings'],
          });
        } finally {
          this.loading = null;
        }
      },

      _call(type, payload, transfer = []) {
        return new Promise((resolve, reject) => {
          if (!this.worker) return reject(abortError());
          const id = ++this.seq;
          this.pending.set(id, { resolve, reject });
          this.worker.postMessage({ id, type, payload }, transfer);
        });
      },

      _onMessage({ id, type, payload }) {
        if (type === 'log') return this.onLog?.(payload);
        if (type === 'progress') return this.onProgress?.(payload);
        const p = this.pending.get(id);
        if (!p) return;
        this.pending.delete(id);
        if (type === 'error') p.reject(new Error(payload));
        else p.resolve(payload);
      },

      terminate() {
        this.worker?.terminate();
        this.worker = null;
        this.ready = false;
        for (const p of this.pending.values()) p.reject(abortError());
        this.pending.clear();
      },

      /** Write inputs, run ffmpeg, read the output. Cancelling terminates the worker (assets stay cached). */
      async run({ inputs, args, output, duration = 0, onProgress = () => {}, signal }) {
        const abort = () => this.terminate();
        signal?.addEventListener('abort', abort, { once: true });
        const logs = [];
        let dur = duration;
        const toSec = (a, b, c) => (+a) * 3600 + (+b) * 60 + (+c);
        this.onLog = ({ message = '' }) => {
          logs.push(message);
          if (logs.length > 80) logs.shift();
          if (!dur) {
            const m = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(message);
            if (m) dur = toSec(m[1], m[2], m[3]);
          }
          const t = /time=(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(message);
          if (t && dur) onProgress(clamp01(toSec(t[1], t[2], t[3]) / dur));
        };
        this.onProgress = ({ progress }) => { if (progress > 0 && progress <= 1) onProgress(progress); };
        try {
          for (const f of inputs) await this._call('write', { path: f.name, data: f.data });
          const code = await this._call('exec', { args });
          if (code !== 0) {
            throw new ExtractError('FFMPEG', `ffmpeg exited with code ${code}.`, {
              hints: [logs.slice(-4).join(' · ').slice(0, 400)],
            });
          }
          const data = await this._call('read', { path: output });
          for (const f of inputs) this._call('unlink', { path: f.name }).catch(() => {});
          this._call('unlink', { path: output }).catch(() => {});
          onProgress(1);
          return data;
        } catch (e) {
          if (signal?.aborted) throw abortError();
          throw e instanceof ExtractError ? e : new ExtractError('FFMPEG', e.message);
        } finally {
          signal?.removeEventListener('abort', abort);
          this.onLog = this.onProgress = null;
        }
      },

      async clearCache() {
        try { await caches.delete(CONFIG.ffmpeg.cacheName); } catch { /* ignore */ }
        if (this.assets) {
          URL.revokeObjectURL(this.assets.coreURL);
          URL.revokeObjectURL(this.assets.wasmURL);
        }
        this.assets = null;
        this.lastNotice = '';
        this.terminate();
      },
    };

    /**
     * Native Canvas image conversion (no WASM dependency).
     * Tries createImageBitmap → <img> decode fallback, and OffscreenCanvas → <canvas>.
     */
    async function convertImage(bytes, mime, format, quality = 0.92) {
      const type = { jpg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }[format];
      if (!type) throw new ExtractError('FFMPEG', `Unsupported target image format: ${format}`);
      const srcBlob = new Blob([bytes], { type: mime || 'image/jpeg' });
      let img = null;
      let width = 0;
      let height = 0;

      if (typeof createImageBitmap === 'function') {
        try {
          img = await createImageBitmap(srcBlob);
          width = img.width;
          height = img.height;
        } catch {
          img = null;
        }
      }
      if (!img && typeof Image !== 'undefined') {
        const tmpUrl = URL.createObjectURL(srcBlob);
        try {
          img = await new Promise((resolve, reject) => {
            const el = new Image();
            el.onload = () => resolve(el);
            el.onerror = () => reject(new Error('Image decode failed'));
            el.src = tmpUrl;
          });
          width = img.naturalWidth || img.width;
          height = img.naturalHeight || img.height;
        } catch {
          img = null;
        } finally {
          URL.revokeObjectURL(tmpUrl);
        }
      }
      if (!img || !width || !height) {
        throw new ExtractError('FFMPEG', `This browser can't decode the ${extFromMime(mime) || 'source'} image for conversion.`, {
          hints: ['Choose "Original" to save the file as served.'],
          actions: ['fallback'],
        });
      }

      const useOff = typeof OffscreenCanvas !== 'undefined';
      const canvas = useOff
        ? new OffscreenCanvas(width, height)
        : Object.assign(document.createElement('canvas'), { width, height });
      const ctx = canvas.getContext('2d');
      if (format === 'jpg') {
        ctx.fillStyle = '#fff';
        ctx.fillRect(0, 0, width, height); // JPEG has no alpha channel
      }
      ctx.drawImage(img, 0, 0);
      img.close?.();
      // Safari may return PNG when asked for WebP; callers inspect blob.type.
      return useOff
        ? await canvas.convertToBlob({ type, quality })
        : await new Promise((resolve) => canvas.toBlob(resolve, type, quality));
    }

    class Job {
      constructor(title, subtitle, stages) {
        this.title = title;
        this.subtitle = subtitle || '';
        this.controller = new AbortController();
        this.stages = stages.map((s) => ({ weight: 1, ...s, p: 0, status: 'pending', detail: '' }));
        this.listeners = new Set();
        this._raf = 0;
      }
      get signal() { return this.controller.signal; }
      cancel() { this.controller.abort(); }
      stage(id) {
        const s = this.stages.find((x) => x.id === id) || { id, weight: 0, p: 0, status: 'pending', detail: '' };
        const emit = () => this.emit();
        return {
          start: (d = '') => { s.status = 'active'; s.detail = d; emit(); },
          progress: (p, d) => { s.status = 'active'; s.p = Number.isNaN(p) ? NaN : clamp01(p); if (d != null) s.detail = d; emit(); },
          done: (d) => { s.status = 'done'; s.p = 1; if (d != null) s.detail = d; emit(); },
          fail: (d) => { s.status = 'fail'; if (d != null) s.detail = d; emit(); },
        };
      }
      get overall() {
        const tw = this.stages.reduce((a, s) => a + s.weight, 0) || 1;
        return this.stages.reduce((a, s) => a + s.weight * (s.status === 'done' ? 1 : Number.isNaN(s.p) ? 0 : s.p), 0) / tw;
      }
      get indeterminate() { return this.stages.some((s) => s.status === 'active' && Number.isNaN(s.p)); }
      emit() {
        if (this._raf) return;
        const run = () => { this._raf = 0; for (const l of this.listeners) l(this); };
        const hidden = typeof document !== 'undefined' && document.hidden;
        if (hidden || typeof requestAnimationFrame !== 'function') this._raf = setTimeout(run, 16);
        else this._raf = requestAnimationFrame(run);
      }
    }

    function ffStage() {
      return {
        id: 'ff',
        label: FFmpeg.ready ? 'ffmpeg.wasm ready' : 'Load ffmpeg.wasm (one-time ~32 MB)',
        weight: FFmpeg.ready ? 0.1 : 4,
      };
    }

    function stagesFor(recipe) {
      switch (recipe.op) {
        case 'download': return [{ id: 'dl', label: `Download ${KIND_LABEL[recipe.stream?.kind] || 'file'}`, weight: 10 }];
        case 'mux': return [{ id: 'v', label: 'Download video stream', weight: 8 }, { id: 'a', label: 'Download audio stream', weight: 3 }, ffStage(), { id: 'run', label: 'Merge video + audio (stream copy)', weight: 1 }];
        case 'mux-fallback-zip': return [{ id: 'v', label: 'Prepare video stream', weight: 5 }, { id: 'a', label: 'Prepare audio stream', weight: 2 }, { id: 'zip', label: 'Package unmerged streams (ZIP)', weight: 1 }];
        case 'audio': return [{ id: 'src', label: `Download ${recipe.source?.kind === 'audio' ? 'audio stream' : 'video'}`, weight: 6 }, ffStage(),
          { id: 'run', label: recipe.codec === 'mp3' ? `Encode MP3 · ${recipe.kbps || 192} kbps` : recipe.codec === 'copy' ? 'Extract audio (stream copy)' : 'Encode AAC · 192 kbps', weight: recipe.codec === 'copy' ? 0.5 : 4 }];
        case 'gif': return [{ id: 'src', label: 'Download video', weight: 4 }, ffStage(), { id: 'run', label: 'Render GIF (two-pass palette)', weight: 4 }];
        case 'clean': return [{ id: 'src', label: 'Download video', weight: 5 }, ffStage(), { id: 'run', label: `Apply ${recipe.mode === 'delogo' ? 'delogo' : 'crop'} filter`, weight: 4 }];
        case 'image': return [{ id: 'dl', label: 'Download image', weight: 4 }, ...(recipe.format !== 'original' ? [{ id: 'cv', label: `Convert to ${CL(recipe.format)}`, weight: 1 }] : [])];
        case 'zip': return [...recipe.entries.map((e, i) => ({ id: 'e' + i, label: e.label, weight: 3 })), { id: 'zip', label: 'Package ZIP', weight: 0.5 }];
        default: return [];
      }
    }

    async function runRecipe(recipe, job, opts = {}) {
      const signal = job.signal;
      const fetchTo = async (stream, stageId, prefetchedData = null) => {
        const st = job.stage(stageId);
        if (prefetchedData && prefetchedData.data) {
          st.done(`${fmt.bytes(prefetchedData.data.length)} · cached`);
          return prefetchedData;
        }
        st.start(Net.proxy.ok && stream.via !== 'direct' ? 'via proxy' : 'direct');
        const r = await Net.fetchBinary(stream, {
          signal,
          onProgress: (p, got, total) => st.progress(p, total ? `${fmt.bytes(got)} / ${fmt.bytes(total)}` : fmt.bytes(got)),
        });
        st.done(`${fmt.bytes(r.data.length)} · ${r.mode === 'proxy' ? 'via proxy' : 'direct'}`);
        return r;
      };
      const ffLoad = async () => {
        const st = job.stage('ff');
        st.start(FFmpeg.ready ? 'ready' : 'starting');
        await FFmpeg.load((p) => st.progress(p, FFmpeg.assets ? 'starting worker' : `${fmt.pct(p)} of ~32 MB`));
        st.done(FFmpeg.assets?.source === 'local' ? 'local copy' : FFmpeg.assets?.source === 'cdn-fallback' ? 'fallback CDN, cached' : 'cached for next time');
      };
      const runFF = async (inputs, args, output, dur) => {
        const st = job.stage('run');
        st.start();
        const data = await FFmpeg.run({ inputs, args, output, duration: dur, signal, onProgress: (p) => st.progress(p) });
        st.done(fmt.bytes(data.length));
        return data;
      };
      const handleProcessingFailure = async (err, prefetched) => {
        if (signal?.aborted || isAbort(err)) throw abortError();
        const fallback = buildFallbackPlan(recipe, { prefetched, reason: err.message });
        if (!fallback) throw err;
        if (opts.autoFallback) {
          const out = await runRecipe(fallback.recipe, job, { ...opts, autoFallback: false });
          return { ...out, fallbackUsed: true, fallbackNote: fallback.note, fallbackCommand: fallback.command };
        }
        const wrapped = err instanceof ExtractError ? err : new ExtractError('FFMPEG', err.message);
        wrapped.fallback = fallback;
        wrapped.actions = [...new Set([...(wrapped.actions || []), 'fallback', 'settings'])];
        const extraHints = [
          fallback.command ? `Local fallback: ${fallback.command}` : '',
          'Offline option: run "node scripts/vendor-ffmpeg.mjs" to populate ./vendor/ffmpeg/.',
        ].filter(Boolean);
        wrapped.hints = [...new Set([...(wrapped.hints || []), ...extraHints])];
        throw wrapped;
      };

      const dur = recipe.duration || 0;

      switch (recipe.op) {
        case 'download': {
          const s = recipe.stream;
          if (!recipe.prefetched && Net.proxy.ok && !Net.proxy.template && s.via !== 'direct' && (s.size || 0) > CONFIG.streamThresholdBytes) {
            const st = job.stage('dl');
            st.start();
            const filename = withExt(recipe.filename, recipe.ext);
            const streamUrl = Net.proxify(s.url, { headers: s.headers, download: filename });
            triggerDownload(streamUrl, filename);
            st.done('streaming to disk');
            return { streamed: true, streamUrl, filename };
          }
          const r = await fetchTo(s, 'dl', recipe.prefetched);
          const ext = (s.kind === 'image' && extFromMime(r.mime)) || recipe.ext;
          return { blob: new Blob([r.data], { type: MIME[ext] || r.mime || 'application/octet-stream' }), filename: withExt(recipe.filename, ext) };
        }
        case 'mux': {
          const [v, a] = await Promise.all([fetchTo(recipe.video, 'v'), fetchTo(recipe.audio, 'a')]);
          try {
            await ffLoad();
            const vin = `v.${recipe.video.container || 'mp4'}`;
            const ain = `a.${recipe.audio.container || 'm4a'}`;
            const out = `out.${recipe.ext}`;
            const args = buildFFmpegArgs(recipe, { vin, ain, out });
            const data = await runFF([{ name: vin, data: v.data }, { name: ain, data: a.data }], args, out, dur);
            return { blob: new Blob([data], { type: MIME[recipe.ext] }), filename: withExt(recipe.filename, recipe.ext) };
          } catch (e) {
            return await handleProcessingFailure(e, { video: v, audio: a });
          }
        }
        case 'mux-fallback-zip': {
          if (!zipLib?.makeZip) throw new Error('ZIP library (lib/zip.js) is not loaded.');
          const [v, a] = await Promise.all([
            fetchTo(recipe.video, 'v', recipe.prefetched?.video || null),
            fetchTo(recipe.audio, 'a', recipe.prefetched?.audio || null),
          ]);
          const st = job.stage('zip');
          st.start();
          const vExt = recipe.video.container || 'mp4';
          const aExt = recipe.audio.container || 'm4a';
          const base = String(recipe.filename || 'download').replace(/_unmerged$/, '');
          const vName = withExt(`${base}_video`, vExt);
          const aName = withExt(`${base}_audio`, aExt);
          const outName = withExt(base, recipe.ext || 'mp4');
          const cmd = recipe.command || `ffmpeg -i "${vName}" -i "${aName}" -map 0:v:0 -map 1:a:0 -c copy "${outName}"`;
          const readme = [
            'Media Extractor — Unmerged Streams Package',
            '==========================================',
            '',
            `Reason: ${recipe.reason || 'In-browser ffmpeg.wasm merging was unavailable.'}`,
            '',
            'Contents:',
            `  - ${vName} (video stream)`,
            `  - ${aName} (audio stream)`,
            '',
            'To merge losslessly on your machine with FFmpeg installed, run:',
            `  ${cmd}`,
            '',
          ].join('\n');
          const blob = zipLib.makeZip([
            { name: vName, data: v.data },
            { name: aName, data: a.data },
            { name: 'README-merge.txt', data: new TextEncoder().encode(readme) },
          ]);
          st.done(fmt.bytes(blob.size));
          return { blob, filename: withExt(recipe.filename, 'zip') };
        }
        case 'audio': {
          const src = await fetchTo(recipe.source, 'src');
          try {
            await ffLoad();
            const inp = `in.${recipe.source.container === 'm4a' ? 'm4a' : recipe.source.container || 'mp4'}`;
            const out = `out.${recipe.ext}`;
            const args = buildFFmpegArgs(recipe, { inp, out });
            const data = await runFF([{ name: inp, data: src.data }], args, out, dur);
            return { blob: new Blob([data], { type: MIME[recipe.ext] }), filename: withExt(recipe.filename, recipe.ext) };
          } catch (e) {
            return await handleProcessingFailure(e, { source: src });
          }
        }
        case 'gif': {
          const src = await fetchTo(recipe.source, 'src');
          try {
            await ffLoad();
            const args = buildFFmpegArgs(recipe, { inp: 'in.mp4', out: 'out.gif' });
            const data = await runFF([{ name: 'in.mp4', data: src.data }], args, 'out.gif', dur);
            return { blob: new Blob([data], { type: 'image/gif' }), filename: withExt(recipe.filename, 'gif') };
          } catch (e) {
            return await handleProcessingFailure(e, { source: src });
          }
        }
        case 'clean': {
          const src = await fetchTo(recipe.source, 'src');
          try {
            const inp = `in.${recipe.source.container || 'mp4'}`;
            const out = `out.${recipe.ext || recipe.source.container || 'mp4'}`;
            const args = buildFFmpegArgs(recipe, { inp, out });
            await ffLoad();
            const data = await runFF([{ name: inp, data: src.data }], args, out, dur);
            return { blob: new Blob([data], { type: MIME[recipe.ext || recipe.source.container || 'mp4'] }), filename: withExt(recipe.filename, recipe.ext || recipe.source.container || 'mp4') };
          } catch (e) {
            return await handleProcessingFailure(e, { source: src });
          }
        }
        case 'image': {
          const r = await fetchTo(recipe.stream, 'dl', recipe.prefetched);
          const srcExt = extFromMime(r.mime) || recipe.stream.container;
          if (recipe.format === 'original' || recipe.format === srcExt) {
            if (recipe.format !== 'original') job.stage('cv').done(`already ${CL(srcExt)}`);
            return { blob: new Blob([r.data], { type: MIME[srcExt] || r.mime }), filename: withExt(recipe.filename, srcExt) };
          }
          const st = job.stage('cv');
          st.start();
          try {
            const blob = await convertImage(r.data, r.mime || MIME[srcExt], recipe.format);
            const outExt = extFromMime(blob.type) || recipe.format;
            st.done(outExt !== recipe.format ? `${CL(outExt)}: this browser can't encode ${CL(recipe.format)}` : fmt.bytes(blob.size));
            return { blob, filename: withExt(recipe.filename, outExt) };
          } catch (e) {
            return await handleProcessingFailure(e, { image: r });
          }
        }
        case 'zip': {
          if (!zipLib?.makeZip) throw new Error('ZIP library (lib/zip.js) is not loaded.');
          const files = [];
          const failed = [];
          for (let i = 0; i < recipe.entries.length; i++) {
            const e = recipe.entries[i];
            const st = job.stage('e' + i);
            st.start();
            const sub = { signal, stage: () => ({ start() {}, progress: (p, d) => st.progress(p, d), done() {}, fail() {} }) };
            try {
              const res = await runRecipe(e, sub, opts);
              files.push({ name: res.filename, data: new Uint8Array(await res.blob.arrayBuffer()) });
              st.done(fmt.bytes(res.blob.size));
            } catch (err) {
              if (signal.aborted) throw abortError();
              failed.push(e.label);
              st.fail(err.message);
            }
          }
          if (!files.length) {
            throw new ExtractError('HTTP', 'None of the selected items could be downloaded.', {
              hints: [Net.proxy.ok ? 'Analyse the link again to refresh expired media URLs.' : HINTS.proxy],
              actions: ['settings'],
            });
          }
          const st = job.stage('zip');
          st.start();
          const blob = zipLib.makeZip(files);
          st.done(fmt.bytes(blob.size));
          return { blob, filename: withExt(recipe.filename, 'zip'), failed };
        }
        default:
          throw new Error('Unknown recipe ' + recipe.op);
      }
    }

    return {
      LIBRARY_DECISIONS,
      capabilities: () => detectCapabilities(),
      detectCapabilities,
      isMultiThreadedUrl,
      buildFFmpegArgs,
      buildFallbackPlan,
      FFmpeg,
      convertImage,
      Job,
      ffStage,
      stagesFor,
      runRecipe,
    };
  }

  return {
    createProcessor,
    LIBRARY_DECISIONS,
    detectCapabilities,
    isMultiThreadedUrl,
    buildFFmpegArgs,
    buildFallbackPlan,
  };
});
