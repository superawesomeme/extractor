/**
 * Unit and integration tests for lib/zip.js, lib/processor.js,
 * scripts/vendor-ffmpeg.mjs, and proxy/server.mjs /lib/ + --coop-coep support.
 * Zero external dependencies (Node 18+ built-in node:test and node:assert/strict).
 *
 *   node --test tests/processor.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { server } from '../proxy/server.mjs';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const zipLib = require(path.join(ROOT, 'lib', 'zip.js'));
const procMod = require(path.join(ROOT, 'lib', 'processor.js'));

const { crc32, makeZip, makeZipBytes, ZIP32_MAX_BYTES } = zipLib;
const {
  createProcessor,
  LIBRARY_DECISIONS,
  detectCapabilities,
  isMultiThreadedUrl,
  buildFFmpegArgs,
  buildFallbackPlan,
} = procMod;

function tmpDir(t, prefix = 'mx-proc-') {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
    s.on('error', reject);
  });
}

test('lib/zip.js matches IEEE 802.3 CRC-32, deduplicates names, and passes unzip -t', (t) => {
  const vec = new TextEncoder().encode('123456789');
  assert.equal(crc32(vec), 0xcbf43926);

  const bytes = makeZipBytes([
    { name: 'photo.jpg', data: new TextEncoder().encode('first-image') },
    { name: 'photo.jpg', data: new TextEncoder().encode('second-image') },
    { name: 'README.txt', data: new TextEncoder().encode('hello zip') },
  ]);

  const dir = tmpDir(t);
  const zipPath = path.join(dir, 'test.zip');
  writeFileSync(zipPath, bytes);

  const integrity = execFileSync('unzip', ['-t', zipPath], { encoding: 'utf8' });
  assert.match(integrity, /No errors detected/);
  const list = execFileSync('unzip', ['-l', zipPath], { encoding: 'utf8' });
  assert.match(list, /photo\.jpg/);
  assert.match(list, /photo \(2\)\.jpg/);
  assert.match(list, /README\.txt/);

  // Verify ZIP32 limit guard without allocating 4 GiB
  assert.equal(ZIP32_MAX_BYTES, 0xFFFFFFFF);
  const hugeStub = {
    name: 'huge.bin',
    data: Object.defineProperty(new Uint8Array(0), 'length', { value: ZIP32_MAX_BYTES }),
  };
  assert.throws(() => makeZipBytes([hugeStub]), RangeError);
});

test('LIBRARY_DECISIONS documents every required processing library category', () => {
  assert.ok(Array.isArray(LIBRARY_DECISIONS) && LIBRARY_DECISIONS.length >= 6);
  const names = LIBRARY_DECISIONS.map((d) => d.name.toLowerCase()).join(' | ');
  for (const expected of ['@ffmpeg/core', 'core-mt', '@ffmpeg/ffmpeg', 'lib/zip.js', 'canvas', 'domparser', 'watermark']) {
    assert.ok(names.includes(expected), `missing LIBRARY_DECISIONS entry for ${expected}`);
  }
  for (const entry of LIBRARY_DECISIONS) {
    assert.ok(entry.strategy && entry.size && entry.offline && entry.headers && entry.fallback);
  }
});

test('detectCapabilities accurately classifies browser environments', () => {
  const mkBase = (extra = {}) => ({
    WebAssembly: {},
    Worker: function Worker() {},
    Blob: function Blob() {},
    URL: { createObjectURL: () => 'blob:x' },
    crossOriginIsolated: false,
    SharedArrayBuffer: function SharedArrayBuffer() {},
    OffscreenCanvas: function OffscreenCanvas() {},
    createImageBitmap: () => {},
    caches: {},
    isSecureContext: true,
    location: { protocol: 'http:' },
    ...extra,
  });

  const standard = detectCapabilities(mkBase());
  assert.equal(standard.ffmpegSingleThread, true);
  assert.equal(standard.ffmpegMultiThread, false);
  assert.equal(standard.ffmpegUnavailableReason, null);
  assert.equal(standard.imageCanvas, 'offscreen');

  const isolated = detectCapabilities(mkBase({ crossOriginIsolated: true }));
  assert.equal(isolated.ffmpegSingleThread, true);
  assert.equal(isolated.ffmpegMultiThread, true);

  const noWasm = detectCapabilities(mkBase({ WebAssembly: undefined }));
  assert.equal(noWasm.ffmpegSingleThread, false);
  assert.match(noWasm.ffmpegUnavailableReason, /WebAssembly/i);

  const noWorker = detectCapabilities(mkBase({ Worker: undefined }));
  assert.equal(noWorker.ffmpegSingleThread, false);
  assert.match(noWorker.ffmpegUnavailableReason, /Worker/i);

  const domOnly = detectCapabilities(mkBase({ OffscreenCanvas: undefined, document: { createElement: () => ({}) } }));
  assert.equal(domOnly.imageCanvas, 'dom');

  const noCanvas = detectCapabilities(mkBase({ OffscreenCanvas: undefined, document: undefined }));
  assert.equal(noCanvas.imageCanvas, 'none');
});

test('buildFFmpegArgs generates valid commands for mux, audio, gif, and clean', () => {
  // mux
  assert.deepEqual(
    buildFFmpegArgs({ op: 'mux', ext: 'mp4', video: { container: 'mp4' }, audio: { container: 'm4a' } }),
    ['-hide_banner', '-i', 'v.mp4', '-i', 'a.m4a', '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', '-movflags', '+faststart', 'out.mp4'],
  );
  assert.deepEqual(
    buildFFmpegArgs({ op: 'mux', ext: 'webm', video: { container: 'webm' }, audio: { container: 'webm' } }),
    ['-hide_banner', '-i', 'v.webm', '-i', 'a.webm', '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', 'out.webm'],
  );
  assert.deepEqual(
    buildFFmpegArgs({ op: 'mux', ext: 'mkv', video: { container: 'mp4' }, audio: { container: 'webm' } }),
    ['-hide_banner', '-i', 'v.mp4', '-i', 'a.webm', '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy', 'out.mkv'],
  );

  // audio
  assert.deepEqual(
    buildFFmpegArgs({ op: 'audio', ext: 'm4a', codec: 'copy', source: { container: 'm4a' } }),
    ['-hide_banner', '-i', 'in.m4a', '-vn', '-map', '0:a:0', '-c:a', 'copy', '-movflags', '+faststart', 'out.m4a'],
  );
  assert.deepEqual(
    buildFFmpegArgs({ op: 'audio', ext: 'm4a', codec: 'aac', source: { container: 'webm' } }),
    ['-hide_banner', '-i', 'in.webm', '-vn', '-map', '0:a:0', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', 'out.m4a'],
  );
  for (const kbps of [320, 192, 128]) {
    assert.deepEqual(
      buildFFmpegArgs({ op: 'audio', ext: 'mp3', codec: 'mp3', kbps, source: { container: 'mp4' } }),
      ['-hide_banner', '-i', 'in.mp4', '-vn', '-map', '0:a:0', '-c:a', 'libmp3lame', '-b:a', `${kbps}k`, 'out.mp3'],
    );
  }

  // gif
  const gifArgs = buildFFmpegArgs({ op: 'gif', ext: 'gif', source: { container: 'mp4' } });
  assert.ok(gifArgs.includes('palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=4') === false);
  assert.match(gifArgs.join(' '), /palettegen=stats_mode=diff/);
  assert.match(gifArgs.join(' '), /paletteuse=dither=bayer:bayer_scale=4/);

  // clean: crop & delogo
  const cropArgs = buildFFmpegArgs({ op: 'clean', mode: 'crop', top: 0, bottom: 80, left: 0, right: 0, ext: 'mp4', source: { container: 'mp4' } });
  assert.ok(cropArgs.includes('crop=iw-0:ih-80:0:0'));
  assert.ok(cropArgs.includes('libx264'));

  const delogoArgs = buildFFmpegArgs({ op: 'clean', mode: 'delogo', x: 10, y: 20, w: 120, h: 40, ext: 'mp4', source: { container: 'mp4' } });
  assert.ok(delogoArgs.includes('delogo=x=10:y=20:w=120:h=40'));

  // invalid bounds
  assert.throws(() => buildFFmpegArgs({ op: 'clean', mode: 'crop', top: 0, bottom: 0, left: 0, right: 0 }), /crop/i);
  assert.throws(() => buildFFmpegArgs({ op: 'clean', mode: 'delogo', x: 10, y: 20, w: 0, h: 40 }), /delogo\.w/i);
  assert.throws(() => buildFFmpegArgs({ op: 'clean', mode: 'delogo', x: -1, y: 20, w: 10, h: 10 }), /delogo\.x/i);
});

test('isMultiThreadedUrl detects core-mt and resolveCandidates downgrades when !crossOriginIsolated', async () => {
  assert.equal(isMultiThreadedUrl('https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.10/dist/umd/'), true);
  assert.equal(isMultiThreadedUrl('https://example.com/ffmpeg-core.worker.js'), true);
  assert.equal(isMultiThreadedUrl('https://cdn.jsdelivr.net/npm/@ffmpeg/core@0.12.10/dist/umd/'), false);

  const proc = createProcessor({
    Settings: { data: { ffmpegBase: 'https://cdn.jsdelivr.net/npm/@ffmpeg/core-mt@0.12.10/dist/umd/' } },
  }, zipLib);
  proc.FFmpeg.capabilities = () => ({ ffmpegSingleThread: true, ffmpegMultiThread: false, protocol: '' });
  const cands = await proc.FFmpeg.resolveCandidates();
  assert.ok(cands.every((c) => !isMultiThreadedUrl(c.base)), 'core-mt URL must be skipped');
  assert.equal(cands[0].downgradedFromMT, true);
  assert.match(proc.FFmpeg.lastNotice, /not cross-origin isolated/i);
});

test('graceful fallbacks reuse prefetched bytes when FFmpeg.load fails', async (t) => {
  const fetchCounts = { v: 0, a: 0, src: 0 };
  const netStub = {
    proxy: { ok: false, template: '' },
    async fetchBinary(stream) {
      if (stream.id === 'v') { fetchCounts.v++; return { data: new TextEncoder().encode('VIDEO_BYTES'), mime: 'video/mp4', mode: 'direct' }; }
      if (stream.id === 'a') { fetchCounts.a++; return { data: new TextEncoder().encode('AUDIO_BYTES'), mime: 'audio/mp4', mode: 'direct' }; }
      fetchCounts.src++;
      return { data: new TextEncoder().encode('SRC_BYTES'), mime: stream.kind === 'audio' ? 'audio/mp4' : 'video/mp4', mode: 'direct' };
    },
  };
  const proc = createProcessor({ Net: netStub }, zipLib);
  proc.FFmpeg.load = async () => { throw new Error('CDN blocked'); };

  const muxRecipe = {
    op: 'mux',
    video: { id: 'v', kind: 'video', container: 'mp4', url: 'https://example.com/v.mp4' },
    audio: { id: 'a', kind: 'audio', container: 'm4a', url: 'https://example.com/a.m4a' },
    ext: 'mp4',
    filename: 'clip_720p',
  };

  // Manual 1-click fallback via err.fallback
  const job1 = new proc.Job('Mux', '', proc.stagesFor(muxRecipe));
  let caught = null;
  try { await proc.runRecipe(muxRecipe, job1); } catch (e) { caught = e; }
  assert.ok(caught, 'expected mux failure');
  assert.ok(caught.actions.includes('fallback') && caught.actions.includes('settings'));
  assert.equal(caught.fallback.recipe.op, 'mux-fallback-zip');
  assert.ok(caught.fallback.recipe.prefetched.video);
  assert.ok(caught.fallback.recipe.prefetched.audio);
  assert.equal(fetchCounts.v, 1);
  assert.equal(fetchCounts.a, 1);

  const fbJob = new proc.Job('Fallback', '', proc.stagesFor(caught.fallback.recipe));
  const fbOut = await proc.runRecipe(caught.fallback.recipe, fbJob);
  assert.equal(fetchCounts.v, 1, 'video must not be re-fetched');
  assert.equal(fetchCounts.a, 1, 'audio must not be re-fetched');
  assert.equal(fbOut.filename, 'clip_720p_unmerged.zip');

  const dir = tmpDir(t);
  const zipPath = path.join(dir, fbOut.filename);
  writeFileSync(zipPath, new Uint8Array(await fbOut.blob.arrayBuffer()));
  assert.match(execFileSync('unzip', ['-t', zipPath], { encoding: 'utf8' }), /No errors detected/);
  const readme = execFileSync('unzip', ['-p', zipPath, 'README-merge.txt'], { encoding: 'utf8' });
  assert.match(readme, /ffmpeg -i /);
  assert.match(readme, /clip_720p_video\.mp4/);
  assert.match(readme, /clip_720p_audio\.m4a/);

  // autoFallback: true
  const autoJob = new proc.Job('Auto', '', proc.stagesFor(muxRecipe));
  const autoOut = await proc.runRecipe(muxRecipe, autoJob, { autoFallback: true });
  assert.equal(autoOut.fallbackUsed, true);
  assert.equal(autoOut.filename, 'clip_720p_unmerged.zip');

  // audio (audio-only source), audio (muxed source), gif, clean
  const cases = [
    { op: 'audio', source: { id: 'a1', kind: 'audio', container: 'm4a' }, codec: 'mp3', kbps: 192, ext: 'mp3', filename: 'track', wantLabel: /original audio/i },
    { op: 'audio', source: { id: 'v1', kind: 'muxed', container: 'mp4' }, codec: 'mp3', kbps: 192, ext: 'mp3', filename: 'vid', wantLabel: /original video/i },
    { op: 'gif', source: { id: 'v2', kind: 'muxed', container: 'mp4' }, ext: 'gif', filename: 'anim', wantLabel: /original MP4/i },
    { op: 'clean', mode: 'crop', bottom: 40, source: { id: 'v3', kind: 'muxed', container: 'mp4' }, ext: 'mp4', filename: 'wm', wantLabel: /original video/i },
  ];
  for (const r of cases) {
    const before = fetchCounts.src;
    const j = new proc.Job('Test', '', proc.stagesFor(r));
    let err = null;
    try { await proc.runRecipe(r, j); } catch (e) { err = e; }
    assert.ok(err && err.fallback, `missing fallback for ${r.op}`);
    assert.equal(err.fallback.recipe.op, 'download');
    assert.match(err.fallback.label, r.wantLabel);
    assert.ok(err.fallback.recipe.prefetched, `missing prefetched bytes for ${r.op}`);
    const out = await proc.runRecipe(err.fallback.recipe, new proc.Job('FB', '', proc.stagesFor(err.fallback.recipe)));
    assert.equal(fetchCounts.src, before + 1, `${r.op} fallback must not re-fetch`);
    assert.ok(out.blob.size > 0);
  }

  // buildFallbackPlan for image conversion
  const imgPlan = buildFallbackPlan({ op: 'image', stream: { container: 'webp' }, format: 'png', filename: 'pic' }, { prefetched: { image: { data: new Uint8Array([1, 2, 3]) } } });
  assert.equal(imgPlan.recipe.op, 'image');
  assert.equal(imgPlan.recipe.format, 'original');
});

test('scripts/vendor-ffmpeg.mjs copies valid assets and rejects corrupt wasm', (t) => {
  const srcGood = tmpDir(t, 'ff-src-good-');
  const destGood = tmpDir(t, 'ff-dest-good-');
  writeFileSync(path.join(srcGood, 'ffmpeg-core.js'), '/* core */');
  writeFileSync(path.join(srcGood, 'ffmpeg-core.wasm'), Buffer.from([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00]));

  execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'vendor-ffmpeg.mjs'), '--from', srcGood, '--out', destGood], { encoding: 'utf8' });
  assert.equal(readFileSync(path.join(destGood, 'ffmpeg-core.js'), 'utf8'), '/* core */');
  assert.equal(readFileSync(path.join(destGood, 'ffmpeg-core.wasm')).subarray(0, 4).toString('binary'), '\0asm');

  const srcBad = tmpDir(t, 'ff-src-bad-');
  const destBad = tmpDir(t, 'ff-dest-bad-');
  writeFileSync(path.join(srcBad, 'ffmpeg-core.js'), '/* core */');
  writeFileSync(path.join(srcBad, 'ffmpeg-core.wasm'), 'not-wasm');

  assert.throws(() => {
    execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'vendor-ffmpeg.mjs'), '--from', srcBad, '--out', destBad], { stdio: 'pipe' });
  });
});

test('proxy/server.mjs serves /lib/*.js, blocks traversal, and gates COOP/COEP behind --coop-coep', async (t) => {
  // Default server (no --coop-coep)
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => {
    server.closeAllConnections?.();
    server.close(resolve);
  }));
  const { port } = server.address();
  const base = `http://127.0.0.1:${port}`;

  for (const lib of ['/lib/zip.js', '/lib/processor.js']) {
    const r = await fetch(`${base}${lib}`);
    assert.equal(r.status, 200, lib);
    assert.match(r.headers.get('content-type') || '', /javascript/);
    assert.equal(r.headers.get('cache-control'), 'no-cache');
    assert.equal(r.headers.get('cross-origin-embedder-policy'), null);
    assert.equal(r.headers.get('cross-origin-opener-policy'), null);
  }

  const bad = await fetch(`${base}/lib/%2e%2e/proxy/server.mjs`);
  assert.ok(bad.status === 403 || bad.status === 404, `traversal returned ${bad.status}`);

  // Spawn server with --coop-coep
  const isoPort = await freePort();
  const child = spawn(process.execPath, [path.join(ROOT, 'proxy', 'server.mjs'), '--port', String(isoPort), '--no-ytdlp', '--coop-coep'], { stdio: 'ignore' });
  t.after(() => new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) return resolve();
    child.once('exit', resolve);
    child.kill();
  }));
  const isoBase = `http://127.0.0.1:${isoPort}`;
  let ready = false;
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`${isoBase}/proxy/health`);
      if (r.ok) { ready = true; break; }
    } catch { /* retrying */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  assert.equal(ready, true, '--coop-coep server did not start');
  const idx = await fetch(`${isoBase}/index.html`);
  assert.equal(idx.status, 200);
  assert.equal(idx.headers.get('cross-origin-opener-policy'), 'same-origin');
  assert.equal(idx.headers.get('cross-origin-embedder-policy'), 'require-corp');
});
