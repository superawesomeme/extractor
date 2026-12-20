/**
 * Media Extractor — Main Controller & State Machine (ES Module)
 * =============================================================
 * Wires core networking, URL detection, modular platform adapters, client-side
 * processing, and dynamic UI rendering together. Exposes window.MediaExtractor
 * as a non-side-effect debugging/testing handle.
 */
import {
  APP_VERSION, CONFIG, $, h, fmt, isAbort, triggerDownload,
  ExtractError, Settings, Net,
} from './core.js';
import { ADAPTERS, PLATFORM_BY_ID, findURL, detect } from './detector.js';
import { Processor, FFmpeg, convertImage, Job, stagesFor, runRecipe } from './processor.js';
import {
  planOptions, videoChoices, audioChoices, imageChoices, createUI,
} from './ui.js';
import { crc32, makeZip } from '../lib/zip.js';
import { MetaMedia } from './adapters/shared.js';

const BOOKMARKLET = `javascript:(async()=>{let h;try{h=await(await fetch(location.href,{credentials:'include'})).text()}catch(e){h=document.documentElement.outerHTML}const p=JSON.stringify({mx:1,url:location.href,html:h});try{await navigator.clipboard.writeText(p);alert('Page data copied ('+Math.round(p.length/1024)+' KB). Paste it into Media Extractor.')}catch(e){const t=document.createElement('textarea');t.value=p;t.style='position:fixed;inset:10%;z-index:2147483647';document.body.append(t);t.select();alert('Press Ctrl/Cmd+C to copy the selected text, then paste it into Media Extractor.')}})()`;

const ui = {};
const state = {
  phase: 'idle',
  det: null,
  result: null,
  focus: 0,
  selected: new Set(),
  tab: null,
  sel: {},
  batch: { imageFormat: 'original', videoQuality: 'best' },
  groups: [],
  analysis: null,
  job: null,
  output: null,
  urls: [],
  view: {},
  errorAt: null,
  lastRecipe: null,
};

const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
let identifyTimer = 0;

function revokeURLs() {
  for (const u of state.urls) URL.revokeObjectURL(u);
  state.urls = [];
  state.output = null;
}

const view = createUI({
  ui,
  state,
  actions: {
    analyse: (opts) => analyse(opts),
    startJob: (recipe, meta) => startJob(recipe, meta),
    openSettings: () => openSettings(),
    openPaste: () => openPaste(),
    backToOptions: () => backToOptions(),
    newLink: () => newLink(),
  },
});

function onInput({ immediate = false } = {}) {
  const text = ui.url.value;
  ui.clear.hidden = !text;
  if (/^\s*\{\s*"mx"\s*:/.test(text)) { handleBundle(text); return; }
  clearTimeout(identifyTimer);
  if (!text.trim()) { view.renderDetection({ status: 'none' }); return; }
  if (immediate) { view.renderDetection(detect(text)); return; }
  if (state.phase === 'idle' || state.phase === 'identified') view.setPhase('identifying');
  ui.badge.classList.add('is-busy');
  ui.hint.className = 'detect-hint';
  ui.hint.textContent = 'Identifying…';
  identifyTimer = setTimeout(() => view.renderDetection(detect(ui.url.value)), 100);
}

async function analyse({ html = null } = {}) {
  clearTimeout(identifyTimer);
  if (!state.det || state.det.url !== findURL(ui.url.value)) view.renderDetection(detect(ui.url.value));
  const det = state.det;
  if (!det || det.status !== 'ok') {
    ui.form.classList.remove('shake');
    void ui.form.offsetWidth;
    ui.form.classList.add('shake');
    ui.url.focus();
    return;
  }
  if (state.job) { view.toast('Finish or cancel the current download first.'); return; }
  state.analysis?.abort();
  const ctrl = new AbortController();
  let userCancelled = false;
  const cancelAnalysis = () => { userCancelled = true; ctrl.abort(); };
  state.analysis = ctrl;
  state.analysisCancel = cancelAnalysis;
  revokeURLs();
  state.result = null;
  state.errorAt = null;
  view.setPhase('analysing');
  view.announce(`Analysing ${det.adapter.name} link`);
  ui.badge.classList.add('is-busy');
  const skeleton = view.renderSkeleton(det, { onCancel: cancelAnalysis });
  try {
    let result;
    if (html != null) {
      skeleton.step('Parsing pasted page source', 'run');
      result = det.adapter.parseSource ? det.adapter.parseSource(html, det.match) : null;
      if (!result) {
        throw new ExtractError('PARSE_FAILED', `No ${det.adapter.name} media data found in the pasted source.`, {
          hints: [
            'Copy the source of the post page itself (view-source:) or use the bookmarklet while the post is open.',
            'Check that the link in the box is the same post.',
          ],
          actions: ['paste'],
        });
      }
      result.source = 'paste';
      result.strategy = result.strategy || 'Pasted page source';
    } else {
      result = await det.adapter.extract({ ...det.match }, { signal: ctrl.signal, step: skeleton.step });
    }
    if (ctrl.signal.aborted) {
      if (userCancelled && state.analysis === ctrl) {
        ui.stage.replaceChildren();
        view.setPhase(state.det?.status === 'ok' ? 'identified' : 'idle');
        view.toast('Cancelled.');
      }
      return;
    }
    result.platform = result.platform || det.adapter.id;
    result.items = (result.items || []).filter((it) => it.streams && it.streams.length);
    result.source = result.source || (Net.proxy.ok ? 'proxy' : 'direct');
    state.result = result;
    state.focus = Math.max(0, Math.min(result.items.length - 1, result.focus ?? 0));
    state.selected = new Set(result.items.map((i) => i.id));
    state.sel = {};
    state.tab = null;
    view.setPhase('ready');
    view.renderResult();
    view.announce(result.items.length ? `${result.items.length} item${result.items.length > 1 ? 's' : ''} found. Choose a format.` : 'Metadata found, but no streams.');
  } catch (e) {
    if (isAbort(e) || ctrl.signal.aborted) {
      if (userCancelled && state.analysis === ctrl) {
        ui.stage.replaceChildren();
        view.setPhase(state.det?.status === 'ok' ? 'identified' : 'idle');
        view.toast('Cancelled.');
      }
      return;
    }
    view.showError(e, 'analyse');
  } finally {
    ui.badge.classList.remove('is-busy');
    if (state.analysis === ctrl) {
      state.analysis = null;
      state.analysisCancel = null;
    }
  }
}

async function startJob(recipe, { title, subtitle } = {}) {
  if (state.job) return;
  revokeURLs();
  state.lastRecipe = { recipe, title, subtitle };
  const job = new Job(title || 'Processing', subtitle, stagesFor(recipe));
  state.job = job;
  state.errorAt = null;
  view.setPhase('processing');
  view.renderProcessing(job);
  try {
    const out = await runRecipe(recipe, job);
    state.job = null;
    if (out.streamed) { view.setPhase('complete'); view.renderComplete(out); return; }
    const url = URL.createObjectURL(out.blob);
    state.urls.push(url);
    state.output = { ...out, url };
    view.setPhase('complete');
    view.renderComplete(state.output);
    triggerDownload(url, out.filename);
  } catch (e) {
    state.job = null;
    if (isAbort(e) || job.signal.aborted) { view.setPhase('ready'); view.renderResult(); view.toast('Cancelled.'); return; }
    view.showError(e, 'process');
  }
}

function backToOptions() {
  revokeURLs();
  if (!state.result) return newLink();
  view.setPhase('ready');
  view.renderResult();
}

function newLink() {
  state.analysis?.abort();
  revokeURLs();
  state.result = null;
  state.errorAt = null;
  ui.url.value = '';
  ui.stage.replaceChildren();
  view.renderDetection({ status: 'none' });
  ui.clear.hidden = true;
  view.setPhase('idle');
  ui.url.focus();
  scrollTo({ top: 0, behavior: reducedMotion() ? 'auto' : 'smooth' });
}

async function reconfigureProxy() {
  Net.proxy.checked = false;
  view.refreshProxyUI();
  await Net.configure(Settings.data.proxy);
  view.refreshProxyUI();
  if (state.det) view.renderDetection(state.det);
  if (state.phase === 'ready' && state.result) {
    view.fillMedia();
    view.fillInfo(false);
  }
}

function openSettings() {
  view.syncSettingsDialog();
  ui.settings.showModal();
}

function openPaste() {
  ui.paste.open = true;
  ui.paste.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
  setTimeout(() => ui.source.focus({ preventScroll: true }), 300);
}

function handleBundle(text) {
  let b;
  try { b = JSON.parse(text.trim()); } catch { view.toast("That bookmarklet data couldn't be read."); return; }
  if (!b || !b.url || typeof b.html !== 'string') { view.toast('Bookmarklet data is incomplete.'); return; }
  ui.url.value = b.url;
  ui.clear.hidden = false;
  view.renderDetection(detect(b.url));
  analyse({ html: b.html });
}

function parseSourceClick() {
  const text = ui.source.value;
  if (!text.trim()) { view.toast('Paste the page source first.'); ui.source.focus(); return; }
  if (/^\s*\{\s*"mx"\s*:/.test(text)) { handleBundle(text); return; }
  view.renderDetection(detect(ui.url.value));
  if (state.det?.status !== 'ok') { view.toast("Put the post's link in the box at the top too, so the right adapter reads the source."); ui.url.focus(); return; }
  analyse({ html: text });
}

function init() {
  Object.assign(ui, {
    form: $('#form'), url: $('#url'), badge: $('#badge'), hint: $('#detectHint'), analyse: $('#analyseBtn'), clear: $('#clearBtn'), pasteBtn: $('#pasteBtn'),
    stage: $('#stage'), status: $('#status'), toasts: $('#toasts'), proxyPill: $('#proxyPill'), proxyDot: $('#proxyDot'), proxyLabel: $('#proxyLabel'),
    settings: $('#settingsDlg'), proxyInput: $('#proxyInput'), proxyStatus: $('#proxyStatus'), ffmpegInput: $('#ffmpegInput'), ffmpegStatus: $('#ffmpegStatus'),
    paste: $('#pastePanel'), source: $('#sourceInput'),
  });
  Settings.load();
  view.setPhase('idle');
  ui.url.addEventListener('input', () => onInput());
  ui.url.addEventListener('paste', () => setTimeout(() => { onInput({ immediate: true }); if (state.det?.status === 'ok') analyse(); }, 0));
  ui.form.addEventListener('submit', (e) => { e.preventDefault(); analyse(); });
  // Enter right after typing: the Analyse button may still be disabled while detection
  // debounces, and browsers skip implicit submission then. analyse() re-detects itself.
  ui.url.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); analyse(); } });
  ui.clear.addEventListener('click', newLink);
  ui.pasteBtn.addEventListener('click', async () => {
    try {
      const t = await navigator.clipboard.readText();
      if (!t) return view.toast('The clipboard is empty.');
      ui.url.value = t.trim();
      onInput({ immediate: true });
      if (state.det?.status === 'ok') analyse();
    } catch {
      view.toast("Clipboard access isn't available here. Paste with Ctrl/Cmd+V instead.");
      ui.url.focus();
    }
  });
  $('#settingsBtn').addEventListener('click', openSettings);
  ui.proxyPill.addEventListener('click', openSettings);
  $('#proxyTestBtn').addEventListener('click', async () => {
    Settings.data.proxy = ui.proxyInput.value.trim();
    Settings.save();
    ui.proxyStatus.replaceChildren(h('span', { class: 'spinner' }), 'Testing…');
    await reconfigureProxy();
  });
  ui.ffmpegInput.addEventListener('change', () => {
    Settings.data.ffmpegBase = ui.ffmpegInput.value.trim();
    Settings.save();
    FFmpeg.assets = null;
    FFmpeg.terminate();
    ui.ffmpegStatus.textContent = 'Saved. Used on the next conversion.';
  });
  $('#ffmpegPreloadBtn').addEventListener('click', async () => {
    ui.ffmpegStatus.textContent = 'Starting…';
    try {
      await FFmpeg.load((p) => { ui.ffmpegStatus.textContent = `Downloading ${fmt.pct(p)}`; });
      ui.ffmpegStatus.textContent = `Ready (${FFmpeg.assets.base === CONFIG.ffmpeg.localBase ? 'local copy' : 'from CDN, cached'})`;
    } catch (e) {
      ui.ffmpegStatus.textContent = e.message;
    }
  });
  $('#ffmpegClearBtn').addEventListener('click', async () => {
    await FFmpeg.clearCache();
    ui.ffmpegStatus.textContent = 'Cache cleared.';
  });
  $('#parseSourceBtn').addEventListener('click', parseSourceClick);
  $('#bookmarklet').setAttribute('href', BOOKMARKLET);
  $('#bookmarklet').addEventListener('click', (e) => {
    e.preventDefault();
    view.toast('Drag this button to your bookmarks bar, then click it on a post page.');
  });
  const syncTopbarHeight = () => {
    const hgt = $('.topbar')?.offsetHeight;
    if (hgt) document.documentElement.style.setProperty('--topbar-h', `${hgt}px`);
  };
  addEventListener('resize', () => requestAnimationFrame(() => { syncTopbarHeight(); view.positionInk(); }), { passive: true });
  document.addEventListener('pointermove', (e) => {
    const b = e.target.closest?.('.btn');
    if (!b) return;
    const r = b.getBoundingClientRect();
    b.style.setProperty('--mx', `${e.clientX - r.left}px`);
    b.style.setProperty('--my', `${e.clientY - r.top}px`);
  }, { passive: true });
  addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      if (state.job) state.job.cancel();
      else if (state.analysisCancel) state.analysisCancel();
    }
  });

  syncTopbarHeight();
  view.refreshProxyUI();
  const params = new URLSearchParams(location.search);
  const shared = params.get('url') || params.get('text');
  if (shared) { ui.url.value = shared; onInput({ immediate: true }); }
  reconfigureProxy().then(() => { if (shared && state.det?.status === 'ok') analyse(); });
  if (location.hash === '#paste') openPaste();
  if (matchMedia('(pointer: fine)').matches && !shared) ui.url.focus({ preventScroll: true });
}

/* Test / debugging handle (no side effects) */
window.MediaExtractor = {
  version: APP_VERSION,
  ADAPTERS,
  detect,
  findURL,
  planOptions,
  videoChoices,
  audioChoices,
  imageChoices,
  Net,
  Processor,
  FFmpeg,
  runRecipe,
  Job,
  makeZip,
  crc32,
  parseMPD: PLATFORM_BY_ID.facebook?.parseMPD,
  igShortcodeToPk: PLATFORM_BY_ID.instagram?.shortcodeToPk,
  convertImage,
  MetaMedia,
  ExtractError,
  state,
};

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
else init();
