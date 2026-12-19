#!/usr/bin/env node
/**
 * End-to-end tests: drive index.html in Chromium against the fake internet in
 * mocknet.cjs, run real ffmpeg.wasm merges/conversions, and check the files.
 *
 *   node tests/e2e.cjs            (needs: playwright + Chromium, ffmpeg/ffprobe on PATH, npm)
 *   node tests/e2e.cjs --only tiktok,x --headed --shots
 *
 * Media fixtures are generated with the local ffmpeg into tests/.cache/fx.
 * The ffmpeg.wasm core is taken from vendor/ffmpeg/ if present, otherwise
 * fetched once from the npm registry into tests/.cache/core.
 */
const { chromium } = require('playwright');
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const { create } = require('./mocknet.cjs');

const ROOT = path.resolve(__dirname, '..');
const CACHE = path.join(__dirname, '.cache');
const FX = path.join(CACHE, 'fx');
const OUT = path.join(CACHE, 'out');
const args = process.argv.slice(2);
const only = (args.find((a) => a.startsWith('--only=')) || '').slice(7).split(',').filter(Boolean);
const HEADED = args.includes('--headed');
const SHOTS = args.includes('--shots');
const PORT = 8700 + Math.floor(Math.random() * 80);
const ORIGIN = `http://127.0.0.1:${PORT}`;

function sh(cmd, a, opts = {}) { return execFileSync(cmd, a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }); }
function makeFixtures() {
  fs.mkdirSync(FX, { recursive: true });
  const ff = (name, a) => { if (!fs.existsSync(path.join(FX, name))) sh('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...a, path.join(FX, name)]); };
  ff('muxed360.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '96k', '-shortest', '-movflags', '+faststart']);
  ff('vonly720.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25:duration=3', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-an', '-movflags', '+faststart']);
  ff('aonly.m4a', ['-f', 'lavfi', '-i', 'sine=frequency=660:duration=3', '-c:a', 'aac', '-b:a', '128k']);
  ff('vonly480.webm', ['-f', 'lavfi', '-i', 'testsrc2=size=854x480:rate=25:duration=3', '-c:v', 'libvpx-vp9', '-b:v', '300k', '-an']);
  ff('aonly.webm', ['-f', 'lavfi', '-i', 'sine=frequency=550:duration=3', '-c:a', 'libopus', '-b:a', '64k']);
  ff('img1.jpg', ['-f', 'lavfi', '-i', 'testsrc2=size=1080x1350', '-frames:v', '1', '-q:v', '3']);
  ff('img2.jpg', ['-f', 'lavfi', '-i', 'smptebars=size=1080x1080', '-frames:v', '1', '-q:v', '3']);
  ff('thumb.jpg', ['-f', 'lavfi', '-i', 'testsrc=size=480x360', '-frames:v', '1', '-q:v', '5']);
  ff('cover720.jpg', ['-f', 'lavfi', '-i', 'rgbtestsrc=size=1280x720', '-frames:v', '1', '-q:v', '4']);
}
function coreDir() {
  const vendored = path.join(ROOT, 'vendor', 'ffmpeg');
  if (fs.existsSync(path.join(vendored, 'ffmpeg-core.wasm'))) return vendored;
  if (process.env.FFMPEG_CORE_DIR) return process.env.FFMPEG_CORE_DIR;
  const dir = path.join(CACHE, 'core', 'package', 'dist', 'umd');
  if (!fs.existsSync(path.join(dir, 'ffmpeg-core.wasm'))) {
    fs.mkdirSync(path.join(CACHE, 'core'), { recursive: true });
    const tgz = sh('npm', ['pack', '@ffmpeg/core@0.12.10', '--silent'], { cwd: path.join(CACHE, 'core') }).trim().split('\n').pop();
    sh('tar', ['-xzf', tgz], { cwd: path.join(CACHE, 'core') });
  }
  return dir;
}
const probe = (f) => JSON.parse(sh('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type,codec_name,width,height:format=format_name,duration', '-of', 'json', f]));

/* ---- tiny test framework ---- */
const results = []; let current = null;
function check(cond, msg) { current.checks.push({ ok: !!cond, msg }); if (!cond) current.failed = true; }
async function test(name, tags, fn) {
  if (only.length && !tags.some((t) => only.includes(t))) return;
  current = { name, checks: [], failed: false };
  const t0 = Date.now();
  try { await fn(); } catch (e) { current.failed = true; current.checks.push({ ok: false, msg: 'threw: ' + (e.stack || e.message).split('\n').slice(0, 3).join(' | ') }); }
  current.ms = Date.now() - t0;
  results.push(current);
  console.log(`${current.failed ? '✕' : '✓'} ${name} (${current.ms} ms)`);
  for (const c of current.checks) if (!c.ok || process.env.VERBOSE) console.log(`    ${c.ok ? 'ok ' : 'FAIL'} ${c.msg}`);
}

(async () => {
  makeFixtures();
  const CORE = coreDir();
  fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
  const server = spawn(process.execPath, [path.join(ROOT, 'proxy', 'server.mjs'), '--port', String(PORT), '--no-ytdlp'], { stdio: 'ignore' });
  for (let i = 0; i < 50; i++) { try { await fetch(ORIGIN + '/proxy/health'); break; } catch { await new Promise((r) => setTimeout(r, 100)); } }
  const net = create(FX, { ffmpegDir: CORE });
  const browser = await chromium.launch({ headless: !HEADED });

  async function open({ proxy = true, viewport = { width: 1280, height: 900 }, reducedMotion = 'reduce', delay = null } = {}) {
    const context = await browser.newContext({ viewport, deviceScaleFactor: 1, acceptDownloads: true, reducedMotion });
    await net.install(context, { appOrigin: ORIGIN, proxy, delay });
    const page = await context.newPage();
    page.errors = [];
    page.on('pageerror', (e) => page.errors.push(e.message));
    page.on('console', (m) => { if (m.type() === 'error' && !/Failed to load resource|CORS policy|ERR_FAILED/.test(m.text())) page.errors.push(m.text()); });
    await page.goto(ORIGIN + '/');
    await page.waitForFunction(() => window.MediaExtractor && window.MediaExtractor.Net.proxy.checked);
    return { context, page };
  }
  async function analyse(page, url) {
    await page.fill('#url', url);
    await page.click('#analyseBtn');
    await page.waitForSelector('#stage .card.result, #stage .error-panel', { timeout: 20000 });
    return page.$('#stage .error-panel').then((e) => !e);
  }
  const resultText = (page) => page.textContent('#stage');
  const state = (page, fn) => page.evaluate(fn);
  async function pick(page, group, label) {
    const lab = page.locator(`input[name="${group}"] + label`, { hasText: label }).first();
    await lab.click();
  }
  async function runAction(page, { timeout = 120000 } = {}) {
    const dl = page.waitForEvent('download', { timeout });
    await page.locator('.opt-panel .btn.primary').first().click();
    const d = await dl;
    const file = path.join(OUT, d.suggestedFilename());
    await d.saveAs(file);
    await page.waitForSelector('.panel.complete', { timeout: 10000 });
    return { file, name: d.suggestedFilename() };
  }
  const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: path.join(OUT, `shot-${name}.png`), fullPage: true }); };

  /* ======================= YouTube ======================= */
  await test('YouTube: innertube → qualities, skip ciphered/dubbed, 720p merge (h264+aac)', ['youtube', 'ffmpeg'], async () => {
    const { page, context } = await open();
    check(await analyse(page, `https://youtu.be/${net.ids.YT_ID}?si=share`), 'analysis succeeded');
    const txt = await resultText(page);
    check(txt.includes('Fixture: Test Pattern Session'), 'title shown');
    check(txt.includes('Fixture Channel'), 'author shown');
    const labels = await page.$$eval('input[name="p-video"] + label', (els) => els.map((e) => e.textContent));
    check(labels.some((l) => l.includes('720p')) && labels.some((l) => l.includes('480p')) && labels.some((l) => l.includes('360p')), 'qualities 720/480/360: ' + labels.join(' | '));
    check(!labels.some((l) => l.includes('1080')), 'ciphered 1080p skipped');
    const sel = await page.$eval('input[name="p-video"]:checked + label', (e) => e.textContent);
    check(sel.includes('720p'), 'default quality is best ≤1080: ' + sel);
    const streams = await state(page, () => MediaExtractor.state.result.items[0].streams.map((s) => `${s.kind}:${s.itag}`));
    check(!streams.includes('audio:139'), 'dubbed audio track skipped');
    await shot(page, 'yt-options');
    const { file, name } = await runAction(page);
    const p = probe(file);
    const v = p.streams.find((s) => s.codec_type === 'video'); const a = p.streams.find((s) => s.codec_type === 'audio');
    check(/\.mp4$/.test(name), 'filename ' + name);
    check(v && v.codec_name === 'h264' && v.width === 1280 && v.height === 720, 'video h264 1280x720');
    check(a && a.codec_name === 'aac', 'audio aac');
    check(Math.abs(+p.format.duration - 3) < 0.3, 'duration ~3s: ' + p.format.duration);
    const chunked = net.log.filter((l) => /googlevideo/.test(l.url) && l.via === 'proxy');
    check(chunked.length >= 2 && chunked.every((l) => /^bytes=\d+-\d+$/.test(l.headers.range || '')), 'googlevideo fetched via proxy in byte ranges');
    await shot(page, 'yt-complete');
    check(page.errors.length === 0, 'no page errors: ' + page.errors.join(' | '));
    await context.close();
  });

  await test('YouTube: audio tab → MP3 conversion', ['youtube', 'ffmpeg'], async () => {
    const { page, context } = await open();
    await analyse(page, `https://www.youtube.com/watch?v=${net.ids.YT_ID}&t=1`);
    await page.click('#tab-audio');
    await pick(page, 'p-audio', 'MP3');
    const { file, name } = await runAction(page);
    const p = probe(file);
    check(/\.mp3$/.test(name), 'filename ' + name);
    check(p.streams.length === 1 && p.streams[0].codec_name === 'mp3', 'mp3 stream: ' + JSON.stringify(p.streams));
    await context.close();
  });

  await test('YouTube: 480p WebM merge (vp9+opus)', ['youtube', 'ffmpeg'], async () => {
    const { page, context } = await open();
    await analyse(page, `https://www.youtube.com/shorts/${net.ids.YT_ID}`);
    await pick(page, 'p-video', '480p');
    const secs = await page.$$eval('input[name="s-video"] + label', (els) => els.map((e) => e.textContent));
    check(secs.some((s) => /WebM/i.test(s)), 'WebM offered for 480p: ' + secs.join(' | '));
    await pick(page, 's-video', 'WebM');
    const { file, name } = await runAction(page);
    const p = probe(file);
    check(/\.webm$/.test(name), 'filename ' + name);
    check(p.streams.some((s) => s.codec_name === 'vp9') && p.streams.some((s) => s.codec_name === 'opus'), 'vp9 + opus');
    await context.close();
  });

  await test('YouTube without proxy → partial result with covers + oEmbed', ['youtube', 'noproxy'], async () => {
    const { page, context } = await open({ proxy: false });
    check(await analyse(page, `https://youtu.be/${net.ids.YT_ID}`), 'shows a result, not an error');
    const txt = await resultText(page);
    check(txt.includes('Fixture: Test Pattern Session'), 'oEmbed title read directly');
    check(/proxy/i.test(txt) && /Paste page source/.test(txt), 'explains proxy + paste options');
    const covers = await page.$$eval('input[name="p-image"] + label', (els) => els.map((e) => e.textContent));
    check(covers.length >= 1, 'cover sizes offered: ' + covers.join(' | '));
    await shot(page, 'yt-partial');
    await context.close();
  });

  /* ======================= Instagram ======================= */
  await test('Instagram: GraphQL carousel → 3 items, ZIP of all', ['instagram', 'zip'], async () => {
    const { page, context } = await open();
    check(await analyse(page, `https://www.instagram.com/p/${net.ids.IG_CODE}/?img_index=1`), 'analysis succeeded');
    const r = await state(page, () => ({ n: MediaExtractor.state.result.items.length, types: MediaExtractor.state.result.items.map((i) => i.type), author: MediaExtractor.state.result.author }));
    check(r.n === 3 && r.types.join() === 'image,video,image', 'items: ' + r.types.join());
    check(r.author === '@fixture.user', 'author ' + r.author);
    const gql = net.log.find((l) => /api\/graphql/.test(l.url));
    check(gql && /doc_id=/.test(gql.body) && gql.headers['x-csrftoken'] === 'FixtureCSRF', 'GraphQL got LSD/CSRF from the homepage');
    const tiles = await page.$$('.carousel .tile');
    check(tiles.length === 3, 'carousel tiles');
    const imgs = await page.$$eval('.media-col img', (els) => els.map((e) => e.getAttribute('src')));
    check(imgs.length && imgs.every((s) => s.includes('/proxy?')), 'IG thumbnails go through the proxy (CORP)');
    await shot(page, 'ig-carousel');
    const dl = page.waitForEvent('download', { timeout: 60000 });
    await page.click('.batch .btn.accent, button:has-text("selected (ZIP)")');
    const d = await dl; const file = path.join(OUT, d.suggestedFilename()); await d.saveAs(file);
    const list = sh('unzip', ['-l', file]);
    check(/\.zip$/.test(file), 'zip filename ' + path.basename(file));
    check((list.match(/\.jpg/g) || []).length === 2 && (list.match(/\.mp4/g) || []).length === 1, 'zip has 2 jpg + 1 mp4');
    sh('unzip', ['-t', file]);
    check(true, 'zip passes integrity test');
    await context.close();
  });

  await test('Instagram: item 2 (video) focused → MP4 download is byte-identical', ['instagram'], async () => {
    const { page, context } = await open();
    await analyse(page, `https://www.instagram.com/p/${net.ids.IG_CODE}/`);
    await page.click('.carousel .tile >> nth=1');
    const tags = await page.textContent('.info-col');
    check(/Video/.test(tags), 'focused item is the video');
    const { file } = await runAction(page);
    check(Buffer.compare(fs.readFileSync(file), fs.readFileSync(path.join(FX, 'muxed360.mp4'))) === 0, 'bytes match source');
    await context.close();
  });

  await test('Instagram: reel with gated GraphQL → embed fallback; share link resolves', ['instagram'], async () => {
    const { page, context } = await open();
    check(await analyse(page, `https://www.instagram.com/share/reel/BAfixtureShare/`), 'share link analysed');
    const r = await state(page, () => ({ id: MediaExtractor.state.result.id, type: MediaExtractor.state.result.items[0].type, attempts: MediaExtractor.state.result.attempts.map((a) => a.status + ':' + a.label), title: MediaExtractor.state.result.title }));
    check(r.id === net.ids.IG_REEL, 'resolved to ' + r.id);
    check(r.type === 'video', 'video item');
    check(r.attempts.some((a) => a.startsWith('fail:Logged-out GraphQL')) && r.attempts.some((a) => a.startsWith('ok:Embed page')), 'attempts: ' + r.attempts.join(' | '));
    check(r.title === 'Fixture reel from the embed page', 'caption from embed');
    await context.close();
  });

  await test('Instagram without proxy → clear PROXY_REQUIRED error with recovery actions', ['instagram', 'noproxy'], async () => {
    const { page, context } = await open({ proxy: false });
    check(!(await analyse(page, `https://www.instagram.com/reel/${net.ids.IG_REEL}/`)), 'error panel shown');
    const txt = await page.textContent('.error-panel');
    check(/proxy/i.test(txt), 'mentions proxy: ' + txt.slice(0, 160));
    check(await page.$('.error-panel button:has-text("Proxy settings")') && await page.$('.error-panel button:has-text("Paste page source")'), 'Settings + Paste actions');
    await shot(page, 'ig-noproxy-error');
    await page.click('.error-panel button:has-text("Proxy settings")');
    check(await page.isVisible('#settingsDlg'), 'settings dialog opens');
    await context.close();
  });

  /* ======================= TikTok ======================= */
  await test('TikTok: page JSON → no-watermark stream by default, cookie relayed to CDN', ['tiktok'], async () => {
    const { page, context } = await open({ viewport: { width: 390, height: 844 } });
    check(await analyse(page, `https://www.tiktok.com/@fixture.dancer/video/${net.ids.TT_ID}?is_from_webapp=1`), 'analysis succeeded');
    const r = await state(page, () => { const s = MediaExtractor.state.result; return { n: s.items[0].streams.length, wm: s.items[0].streams.filter((x) => x.watermark).length, author: s.author, audio: s.items[0].streams.some((x) => x.kind === 'audio') }; });
    check(r.wm === 1, 'watermarked "save" file listed separately');
    check(r.audio, 'original sound attached');
    const secs = await page.$$eval('input[name="s-video"] + label', (els) => els.map((e) => e.textContent));
    const chosen = await page.$eval('input[name="s-video"]:checked + label', (e) => e.textContent);
    check(/no burned-in watermark/i.test(chosen) && !/with watermark/i.test(chosen), 'default is the clean stream: ' + chosen + ' of ' + secs.join(' | '));
    await shot(page, 'tt-mobile');
    const { file } = await runAction(page);
    const req = net.log.filter((l) => /v16-webapp-prime/.test(l.url) && l.via === 'proxy').pop();
    check(req && /play\.mp4|540\.mp4/.test(req.url), 'downloaded playAddr/bitrate stream: ' + (req && req.url));
    check(req && /tt_chain_token=FixtureChain==/.test(req.headers.cookie || '') && /tiktok\.com/.test(req.headers.referer || ''), 'cookie + referer sent to CDN');
    check(fs.statSync(file).size === fs.statSync(path.join(FX, 'muxed360.mp4')).size, 'full file');
    await context.close();
  });

  await test('TikTok: vm.tiktok.com short link resolves; audio-only M4A extract', ['tiktok', 'ffmpeg'], async () => {
    const { page, context } = await open();
    check(await analyse(page, 'https://vm.tiktok.com/ZMfixture1/'), 'short link analysed');
    check(await state(page, () => MediaExtractor.state.result.id) === net.ids.TT_ID, 'resolved id');
    await page.click('#tab-audio');
    const prims = await page.$$eval('input[name="p-audio"] + label', (els) => els.map((e) => e.textContent));
    check(prims.some((p) => /M4A/.test(p)) && prims.some((p) => /MP3/.test(p)), 'audio formats: ' + prims.join(' | '));
    await pick(page, 'p-audio', 'M4A');
    const { file, name } = await runAction(page);
    const p = probe(file);
    check(/\.m4a$/.test(name) && p.streams.length === 1 && p.streams[0].codec_name === 'aac', 'm4a aac: ' + name);
    await context.close();
  });

  await test('TikTok: photo post → images + sound item; convert photo to PNG', ['tiktok', 'image'], async () => {
    const { page, context } = await open();
    check(await analyse(page, `https://www.tiktok.com/@fixture.dancer/photo/${net.ids.TT_PHOTO}`), 'analysis succeeded');
    const types = await state(page, () => MediaExtractor.state.result.items.map((i) => i.type).join());
    check(types === 'image,image,audio', 'items ' + types);
    const fmts = await page.$$eval('input[name="s-image"] + label', (els) => els.map((e) => e.textContent));
    check(fmts.some((f) => /PNG/.test(f)), 'PNG offered: ' + fmts.join(' | '));
    await pick(page, 's-image', 'PNG');
    const { file, name } = await runAction(page);
    const head = fs.readFileSync(file).subarray(0, 8).toString('hex');
    check(/\.png$/.test(name) && head === '89504e470d0a1a0a', 'PNG magic: ' + name);
    const p = probe(file); check(p.streams[0].width === 1080 && p.streams[0].height === 1350, 'dimensions kept');
    await context.close();
  });

  /* ======================= Facebook ======================= */
  await test('Facebook: picks the right video on a page with recommendations; DASH 720p merge', ['facebook', 'ffmpeg'], async () => {
    const { page, context } = await open();
    check(await analyse(page, `https://www.facebook.com/watch/?v=${net.ids.FB_ID}`), 'analysis succeeded');
    const r = await state(page, () => { const s = MediaExtractor.state.result; return { urls: s.items[0].streams.map((x) => x.url), title: s.title, dur: s.duration }; });
    check(!r.urls.some((u) => /other_hd/.test(u)), 'recommendation video not picked');
    check(r.urls.some((u) => /dash_v720\.mp4\?_nc_cat=1&efg=fixture$/.test(u)), 'MPD BaseURL decoded (&amp;)');
    check(r.title === 'Fixture river timelapse', 'title cleaned: ' + r.title);
    check(r.dur === 3, 'duration from playable_duration_in_ms');
    await pick(page, 'p-video', '720p');
    const { file } = await runAction(page);
    const p = probe(file);
    check(p.streams.some((s) => s.codec_name === 'h264' && s.width === 1280) && p.streams.some((s) => s.codec_name === 'aac'), 'merged 720p h264 + aac');
    await context.close();
  });

  await test('Facebook: fb.watch resolves; login wall → LOGIN_REQUIRED', ['facebook'], async () => {
    let { page, context } = await open();
    check(await analyse(page, 'https://fb.watch/fixture1/'), 'fb.watch analysed');
    await context.close();
    ({ page, context } = await open());
    check(!(await analyse(page, 'https://www.facebook.com/watch/?v=1111111111111')), 'error shown');
    const h2 = await page.textContent('.error-panel h2');
    check(/log/i.test(h2), 'login-required title: ' + h2);
    await context.close();
  });

  /* ======================= X ======================= */
  await test('X: syndication works without a proxy; best variant + photo sizes', ['x', 'noproxy'], async () => {
    const { page, context } = await open({ proxy: false });
    check(await analyse(page, `https://twitter.com/fixture_dev/status/${net.ids.X_ID}?s=20`), 'analysis succeeded without proxy');
    const r = await state(page, () => { const s = MediaExtractor.state.result; return { types: s.items.map((i) => i.type).join(), v: s.items[0].streams.map((x) => x.height), title: s.title, author: s.author }; });
    check(r.types === 'video,image', 'items ' + r.types);
    check(r.v.includes(720) && r.v.includes(360), 'variants by resolution');
    check(r.title === 'Fixture post with a clip and a photo', 'trailing t.co removed: ' + r.title);
    const { file } = await runAction(page);
    check(fs.statSync(file).size > 1000, 'video downloaded directly');
    const direct = net.log.filter((l) => /video\.twimg\.com/.test(l.url));
    check(direct.length && direct.every((l) => l.via === 'direct'), 'video.twimg.com fetched directly (CORS)');
    await context.close();
  });

  await test('X: /photo/2 focuses the photo; orig JPG download', ['x', 'image'], async () => {
    const { page, context } = await open();
    await analyse(page, `https://x.com/fixture_dev/status/${net.ids.X_ID}/photo/2`);
    check(await state(page, () => MediaExtractor.state.focus) === 1, 'focus on item 2');
    const { file, name } = await runAction(page);
    check(/\.jpg$/.test(name) && fs.readFileSync(file).subarray(0, 2).toString('hex') === 'ffd8', 'jpeg ' + name);
    check(net.log.some((l) => /name=orig/.test(l.url)), 'orig size requested');
    await context.close();
  });

  await test('X: unknown post → NOT_FOUND', ['x'], async () => {
    const { page, context } = await open();
    check(!(await analyse(page, 'https://x.com/someone/status/1800000000000000999')), 'error panel');
    check(/not found|unavailable|deleted/i.test(await page.textContent('.error-panel')), 'not-found message');
    await context.close();
  });

  /* ======================= Threads ======================= */
  await test('Threads: threads.net → data-sjs post with carousel', ['threads'], async () => {
    const { page, context } = await open();
    check(await analyse(page, `https://www.threads.net/@fixture.writer/post/${net.ids.TH_CODE}?xmt=abc`), 'analysis succeeded');
    const r = await state(page, () => { const s = MediaExtractor.state.result; return { types: s.items.map((i) => i.type).join(), title: s.title, author: s.author }; });
    check(r.types === 'image,video', 'items ' + r.types);
    check(r.author === '@fixture.writer' && r.title === 'Fixture thread: a photo and a clip', 'meta');
    await context.close();
  });

  /* ======================= Paste source / misc ======================= */
  await test('Paste-source mode (no proxy): TikTok HTML parsed locally', ['paste', 'noproxy'], async () => {
    const { page, context } = await open({ proxy: false });
    await page.fill('#url', `https://www.tiktok.com/@fixture.dancer/video/${net.ids.TT_ID}`);
    await page.click('#pastePanel summary');
    await page.fill('#sourceInput', net.pages.ttPage);
    await page.click('#parseSourceBtn');
    await page.waitForSelector('#stage .card.result, #stage .error-panel');
    const r = await state(page, () => MediaExtractor.state.result && { src: MediaExtractor.state.result.source, n: MediaExtractor.state.result.items[0].streams.length });
    check(r && r.src === 'paste' && r.n >= 3, 'parsed from paste: ' + JSON.stringify(r));
    check(/needs proxy|without the proxy/i.test(await page.textContent('#stage')), 'warns that media download needs the proxy');
    await context.close();
  });

  await test('Bookmarklet bundle pasted into the URL box', ['paste'], async () => {
    const { page, context } = await open({ proxy: false });
    const bundle = JSON.stringify({ mx: 1, url: `https://x.com/fixture_dev/status/${net.ids.X_ID}`, html: net.pages.xJSON });
    await page.fill('#url', bundle);
    await page.waitForSelector('#stage .card.result, #stage .error-panel');
    check(await page.inputValue('#url') === `https://x.com/fixture_dev/status/${net.ids.X_ID}`, 'URL box replaced with the post URL');
    check(await state(page, () => MediaExtractor.state.result?.items.length) === 2, 'parsed 2 items');
    await context.close();
  });

  await test('Direct file on a host outside the proxy allowlist → recoverable error', ['direct'], async () => {
    const { page, context } = await open();
    check(await analyse(page, 'https://files.example.org/clip.mp4'), 'direct link analysed');
    await page.locator('.opt-panel .btn.primary').first().click();
    await page.waitForSelector('.error-panel', { timeout: 15000 });
    const txt = await page.textContent('.error-panel');
    check(/--allow files\.example\.org/.test(txt), 'explains how to allow the host: ' + txt.slice(0, 240));
    check(await page.$('.error-panel a:has-text("Open file in new tab"), .error-panel button:has-text("Back to options")'), 'offers a way forward');
    await context.close();
  });

  await test('Direct CORS-enabled audio file → MP3 conversion', ['direct', 'ffmpeg'], async () => {
    const { page, context } = await open({ proxy: false });
    check(await analyse(page, 'https://cors.example.org/song.m4a'), 'analysed');
    await pick(page, 'p-audio', 'MP3');
    const { file } = await runAction(page);
    check(probe(file).streams[0].codec_name === 'mp3', 'mp3');
    await context.close();
  });

  await test('Keyboard: tabs move with arrow keys; cancel during processing returns to options', ['a11y'], async () => {
    const { page, context } = await open({ delay: (u) => (/googlevideo/.test(u) ? 4000 : 0) });
    await analyse(page, `https://youtu.be/${net.ids.YT_ID}`);
    await page.focus('#tab-video');
    await page.keyboard.press('ArrowRight');
    check(await page.evaluate(() => document.activeElement.id) === 'tab-audio' && await page.getAttribute('#tab-audio', 'aria-selected') === 'true', 'ArrowRight selects next tab');
    await page.keyboard.press('End');
    const last = await page.evaluate(() => document.activeElement.id);
    check(/^tab-/.test(last), 'End → last tab ' + last);
    await page.click('#tab-video');
    await page.locator('.opt-panel .btn.primary').first().click();
    await page.waitForSelector('.panel .stages');
    await page.click('.panel button:has-text("Cancel")');
    await page.waitForSelector('#stage .card.result');
    check(true, 'cancel returns to result');
    await context.close();
  });

  await test('Detection: badge and hint update while typing; unsupported URLs explained', ['detect'], async () => {
    const { page, context } = await open();
    const cases = [
      ['https://www.youtube.com/playlist?list=PL123', 'unsupported'],
      ['https://www.instagram.com/stories/someone/123/', 'unsupported'],
      ['check this out https://vt.tiktok.com/ZSabc/ !!', 'ok'],
      ['youtube.com/watch?v=' + net.ids.YT_ID, 'ok'],
      ['https://example.com/page', 'unknown'],
      ['', 'none'],
    ];
    for (const [text, want] of cases) {
      await page.fill('#url', text); await page.waitForTimeout(250);
      const got = await state(page, () => MediaExtractor.state.det?.status);
      const disabled = await page.isDisabled('#analyseBtn');
      check(got === want && disabled === (want !== 'ok'), `${text} → ${got}`);
    }
    await context.close();
  });

  await browser.close();
  server.kill();
  const failed = results.filter((r) => r.failed);
  console.log(`\n${results.length - failed.length}/${results.length} passed${failed.length ? ' · FAILED: ' + failed.map((f) => f.name).join('; ') : ''}`);
  process.exit(failed.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
