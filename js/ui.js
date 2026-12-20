/**
 * Options Planner & Dynamic UI Renderer (ES Module)
 * =================================================
 * Turns extracted media streams into selectable quality/format choices and
 * renders stage panels, progress rings, toasts, error recovery actions, and
 * Settings status indicators without importing js/app.js (no circular imports).
 */
import {
  $, $$, h, icon, fmt, uniqBy, sanitizeFilename, isHttpURL, hostOf,
  firstLine, codecName, CL, ERROR_TITLES, ExtractError, Settings, Net, S,
} from './core.js';
import { PLATFORM_BY_ID, adapterProxiesThumbs } from './detector.js';
import { Processor, FFmpeg } from './processor.js';

/* ===========================================================================
   OPTIONS PLANNER
   Turns an item's streams into choices. Each choice has a primary key (chip
   row 1) and a secondary key (chip row 2) plus the recipe to run:
     video: Quality → Format       audio: Format → Quality       image: Size → Format
   Only options that make sense for this item appear.
   Recipes: download | mux | audio | image | gif | zip
   =========================================================================== */
export const TYPE_LABEL = { video: 'Video', image: 'Photo', audio: 'Audio', gif: 'GIF' };
const qualityOf = (s) => (s.width && s.height ? Math.min(s.width, s.height) : s.height || 0);
function qualityKey(s) {
  const q = qualityOf(s);
  const hfr = s.fps > 32;
  if (q) return { key: `q${q}${hfr ? 'hfr' : ''}`, label: `${q}p${hfr ? Math.round(s.fps) : ''}`, rank: q + (hfr ? 0.5 : 0) };
  const lab = s.label || 'Default';
  return { key: 'l' + lab, label: lab, rank: /\bhd\b/i.test(lab) ? 720 : /\bsd\b/i.test(lab) ? 360 : 1 };
}
const estSize = (s, dur) => s.size || (s.bitrate && dur ? Math.round((s.bitrate * dur) / 8) : 0);
const famOf = (s) => (s.container === 'webm' ? 'webm' : ['m4a', 'mp4', 'aac', 'mov'].includes(s.container) ? 'mp4' : s.container);
function bestAudioFor(v, auds) {
  if (!auds.length) return null;
  const same = auds.filter((a) => famOf(a) === famOf(v));
  return (same.length ? same : auds).slice().sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0))[0];
}
function muxContainer(v, a) {
  if (famOf(v) === 'mp4' && famOf(a) === 'mp4') return 'mp4';
  if (famOf(v) === 'webm' && famOf(a) === 'webm') return 'webm';
  return 'mkv'; // Matroska accepts any codec pairing
}

export function videoChoices(item, result) {
  if (!item || !['video', 'gif'].includes(item.type)) return [];
  const dur = item.duration || result.duration || 0;
  const muxed = item.streams.filter((s) => s.kind === 'muxed');
  const vids = item.streams.filter((s) => s.kind === 'video');
  const auds = item.streams.filter((s) => s.kind === 'audio' && s.role !== 'music');
  const out = [];
  for (const s of muxed) {
    const vc = codecName(s.vcodec);
    const ac = codecName(s.acodec);
    const pref = (s.watermark ? 1 : 10) + (s.container === 'mp4' ? 4 : 0) + (vc === 'H.264' ? 2 : 0) + Math.min(1, (s.bitrate || 0) / 1e8);
    out.push({
      primary: qualityKey(s),
      secondary: { key: `d-${s.container}-${vc}-${s.watermark ? 'wm' : ''}`, label: CL(s.container), sub: [[vc, ac].filter(Boolean).join(' + '), s.watermark ? 'with watermark' : s.note || 'single file'].filter(Boolean).join(' · ') },
      badges: [s.watermark && 'Watermark', vc === 'HEVC' && 'HEVC'].filter(Boolean),
      pref,
      merge: false,
      size: estSize(s, dur),
      recipe: { op: 'download', stream: s, ext: s.container },
      codecs: [vc, ac].filter(Boolean).join(' + '),
    });
  }
  for (const v of vids) {
    const a = bestAudioFor(v, auds);
    const vc = codecName(v.vcodec);
    if (a) {
      const container = muxContainer(v, a);
      const ac = codecName(a.acodec) || 'audio';
      out.push({
        primary: qualityKey(v),
        secondary: { key: `m-${container}-${vc}`, label: CL(container), sub: `${vc} + ${ac} · merged` },
        badges: ['Merge'],
        pref: 5 + (container === 'mp4' ? 3 : container === 'webm' ? 1 : 0) + (vc === 'H.264' ? 1 : 0) + Math.min(1, (v.bitrate || 0) / 1e8),
        merge: true,
        size: estSize(v, dur) + estSize(a, dur),
        recipe: { op: 'mux', video: v, audio: a, ext: container },
        codecs: `${vc} + ${ac}`,
      });
    } else if (!muxed.length) {
      out.push({
        primary: qualityKey(v),
        secondary: { key: `v-${v.container}-${vc}`, label: CL(v.container), sub: `${vc} · no audio track` },
        badges: ['Silent'],
        pref: 2,
        merge: false,
        size: estSize(v, dur),
        recipe: { op: 'download', stream: v, ext: v.container },
        codecs: vc,
      });
    }
  }
  if (item.type === 'gif' && muxed.length) {
    const src = muxed.slice().sort((a, b) => qualityOf(a) - qualityOf(b)).find((s) => qualityOf(s) >= 360) || muxed[muxed.length - 1];
    out.push({
      primary: { key: 'gif', label: 'GIF', rank: -1 },
      secondary: { key: 'gif', label: 'GIF', sub: 'animated · 480 px wide' },
      badges: ['Convert'],
      pref: 0,
      merge: false,
      size: 0,
      recipe: { op: 'gif', source: src, ext: 'gif' },
      codecs: 'GIF',
    });
  }
  // One choice per (quality, format, codec): keep the best, and drop a merge when a single file already offers the same thing.
  const best = new Map();
  for (const c of out) {
    const k = `${c.primary.key}|${c.secondary.key}`;
    const prev = best.get(k);
    if (!prev || c.pref > prev.pref) best.set(k, c);
  }
  const list = [...best.values()];
  return list.filter((c) => !(c.merge && list.some((d) => !d.merge && d.primary.key === c.primary.key && d.secondary.label === c.secondary.label && !d.badges.includes('Watermark'))));
}

export function audioChoices(item, result) {
  if (!item || item.type === 'image' || item.type === 'gif') return [];
  const dur = item.duration || result.duration || 0;
  const auds = item.streams.filter((s) => s.kind === 'audio');
  const muxedA = item.streams.filter((s) => s.kind === 'muxed' && s.acodec !== '' && !s.watermark);
  if (!auds.length && !muxedA.length) return [];
  const out = [];
  const RANK = { mp3: 90, m4a: 80, webm: 60, opus: 55, ogg: 50 };
  for (const a of uniqBy(auds.slice().sort((x, y) => (y.bitrate || 0) - (x.bitrate || 0)), (s) => s.container + (s.role || ''))) {
    out.push({
      primary: { key: 'a-' + a.container, label: CL(a.container), rank: RANK[a.container] || 40 },
      secondary: { key: 'o-' + (a.role || '') + a.container, label: a.role === 'music' ? 'Original sound' : fmt.kbps(a.bitrate) || 'Original', sub: [codecName(a.acodec), a.role === 'music' ? a.note : 'as served'].filter(Boolean).join(' · ') },
      badges: [],
      pref: 9,
      size: estSize(a, dur),
      recipe: { op: 'download', stream: a, ext: a.container },
      codecs: codecName(a.acodec),
    });
  }
  const own = auds.filter((a) => a.role !== 'music').sort((a, b) => (b.bitrate || 0) - (a.bitrate || 0));
  const src = own[0] || muxedA.slice().sort((a, b) => (estSize(a, dur) || 9e15) - (estSize(b, dur) || 9e15))[0];
  if (src) {
    const ac = codecName(src.acodec);
    const isAAC = ac === 'AAC' || (!ac && famOf(src) === 'mp4');
    if (!out.some((c) => c.primary.key === 'a-m4a')) {
      out.push({
        primary: { key: 'a-m4a', label: 'M4A', rank: RANK.m4a },
        secondary: { key: 'c-m4a', label: isAAC ? 'Copy audio' : 'AAC 192 kbps', sub: isAAC ? 'lossless stream copy' : 're-encoded' },
        badges: ['ffmpeg'],
        pref: 5,
        size: isAAC ? (src.kind === 'audio' ? estSize(src, dur) : 0) : (192000 * dur) / 8,
        recipe: { op: 'audio', source: src, codec: isAAC ? 'copy' : 'aac', ext: 'm4a' },
        codecs: 'AAC',
      });
    }
    for (const kbps of [320, 192, 128]) {
      out.push({
        primary: { key: 'a-mp3', label: 'MP3', rank: RANK.mp3 },
        secondary: { key: 'c-mp3-' + kbps, label: `${kbps} kbps`, sub: 'converted' },
        badges: ['ffmpeg'],
        pref: kbps === 192 ? 4 : 3,
        size: (kbps * 1000 * dur) / 8,
        recipe: { op: 'audio', source: src, codec: 'mp3', kbps, ext: 'mp3' },
        codecs: 'MP3',
      });
    }
  }
  return out;
}

export function imageChoices(item, result) {
  let sources;
  if (item && item.type === 'image') sources = item.streams.filter((s) => s.kind === 'image');
  else {
    const covers = [...(result.covers || [])];
    if (item?.thumbnail) covers.push({ url: item.thumbnail, label: 'Cover' });
    else if (result.thumbnail) covers.push({ url: result.thumbnail, label: 'Cover' });
    const headers = item?.streams?.find((s) => s.headers)?.headers || null;
    sources = uniqBy(covers.filter((c) => isHttpURL(c.url)), 'url').map((c) =>
      S({ kind: 'image', url: c.url, width: c.width, height: c.height, label: c.label, headers, via: adapterProxiesThumbs(result.platform) ? 'proxy' : 'auto' })
    );
  }
  sources = uniqBy(sources, (s) => (s.width && s.height ? `${s.width}x${s.height}` : s.url));
  const out = [];
  sources.forEach((s, i) => {
    const dims = s.width && s.height ? `${s.width}×${s.height}` : '';
    const primary = { key: 'img-' + i, label: dims || s.label || (i === 0 ? 'Largest' : `Size ${i + 1}`), sub: dims && s.label ? s.label : '', rank: 1000 - i };
    const orig = s.container === 'jpeg' ? 'jpg' : s.container;
    for (const f of ['original', 'jpg', 'png', 'webp']) {
      if (f !== 'original' && f === orig) continue;
      out.push({
        primary,
        secondary: { key: f, label: f === 'original' ? 'Original' : CL(f), sub: f === 'original' ? `${CL(orig)} · as served` : 'converted' },
        badges: f === 'original' ? [] : ['Convert'],
        pref: f === 'original' ? 2 : 0,
        size: 0,
        recipe: { op: 'image', stream: s, format: f, ext: f === 'original' ? orig : f },
        codecs: '',
      });
    }
  });
  return out;
}

export function planOptions(result, item) {
  const groups = [];
  const v = videoChoices(item, result);
  if (v.length) groups.push({ id: 'video', label: item.type === 'gif' ? 'Animation' : 'Video', icon: 'video', choices: v });
  const a = audioChoices(item, result);
  if (a.length) groups.push({ id: 'audio', label: 'Audio', icon: 'audio', choices: a });
  const im = imageChoices(item, result);
  if (im.length) groups.push({ id: 'image', label: item?.type === 'image' ? 'Image' : 'Cover', icon: 'image', choices: im });
  return groups;
}

export function defaultSelection(g) {
  const prims = uniqBy(g.choices.map((c) => c.primary), 'key').sort((a, b) => b.rank - a.rank);
  let primary = prims[0];
  if (g.id === 'video') primary = prims.find((p) => p.rank > 1 && p.rank <= 1080.5) || prims[0];
  const pool = g.choices.filter((c) => c.primary.key === primary.key);
  const best = pool.reduce((a, b) => (b.pref > a.pref ? b : a));
  return { primary: primary.key, secondary: best.secondary.key };
}

export function fileBase(r, idx) {
  const handle = String(r.author || '').split(' · ').pop().replace(/^@/, '');
  const parts = r.platform === 'direct' ? [String(r.id).replace(/\.\w+$/, '')] : [r.platform, handle, r.id];
  if (r.items.length > 1 && idx != null) parts.push(String(idx + 1));
  return sanitizeFilename(parts.filter(Boolean).join('_'), 100).replace(/\s+/g, '_');
}

export function batchRecipe(r, item, idx, opts) {
  const base = fileBase(r, idx);
  if (item.type === 'image') {
    const s = item.streams[0];
    const f = opts.imageFormat;
    return { op: 'image', stream: s, format: f, ext: f === 'original' ? s.container : f, filename: base, label: `Photo ${idx + 1}` };
  }
  if (item.type === 'audio') {
    const s = item.streams[0];
    return { op: 'download', stream: s, ext: s.container, filename: base + '_audio', label: `Audio ${idx + 1}` };
  }
  const choices = videoChoices(item, r).filter((c) => c.recipe.op !== 'gif' && !c.badges.includes('Watermark'));
  if (!choices.length) return null;
  const direct = choices.filter((c) => !c.merge);
  const pool = (direct.length ? direct : choices).sort((a, b) => b.primary.rank - a.primary.rank || b.pref - a.pref);
  const pick = opts.videoQuality === 'smallest' ? pool[pool.length - 1] : pool[0];
  return { ...pick.recipe, filename: `${base}_${pick.primary.label}`, label: `${TYPE_LABEL[item.type]} ${idx + 1} · ${pick.primary.label}` };
}

/* ===========================================================================
   DYNAMIC UI RENDERING, PROGRESS & FEEDBACK
   =========================================================================== */
const STEPS = ['identify', 'analyse', 'choose', 'process', 'save'];
const LEGENDS = { video: ['Quality', 'Format'], audio: ['Format', 'Quality'], image: ['Size', 'Format'] };
const reducedMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

export function createUI({ ui, state, actions }) {
  let announceTimer = 0;

  function announce(msg) {
    clearTimeout(announceTimer);
    announceTimer = setTimeout(() => {
      ui.status.textContent = '';
      requestAnimationFrame(() => { ui.status.textContent = msg; });
    }, 120);
  }

  function toast(msg, ms = 3200) {
    const t = h('div', { class: 'toast', role: 'status', text: msg });
    ui.toasts.append(t);
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 300);
    }, ms);
  }

  function setPhase(phase) {
    state.phase = phase;
    document.body.dataset.phase = phase;
    const idx = {
      idle: 0,
      identifying: 0,
      identified: 1,
      analysing: 1,
      ready: 2,
      processing: 3,
      complete: 5,
      error: STEPS.indexOf(state.errorAt === 'process' ? 'process' : 'analyse'),
    }[phase] ?? 0;
    $$('#stepper li').forEach((li, i) => {
      li.classList.toggle('done', i < idx);
      li.classList.toggle('active', i === idx && phase !== 'error' && phase !== 'complete');
      li.classList.toggle('failed', phase === 'error' && i === idx);
      if (i === idx && phase !== 'complete') li.setAttribute('aria-current', 'step');
      else li.removeAttribute('aria-current');
    });
  }

  function setPlatform(id) {
    document.body.dataset.platform = id || 'none';
    $$('#platformRow li').forEach((li) => li.classList.toggle('hit', li.dataset.p === id));
  }

  function swapStage(node) {
    state.view.processing = null;
    ui.stage.replaceChildren(node);
    // Bring the new panel into view if it starts low on screen, or if scroll
    // anchoring pushed its top under the sticky header (taller panel replaced a shorter one).
    const top = ui.stage.getBoundingClientRect().top;
    const bottom = top + node.offsetHeight;
    const header = $('.topbar')?.offsetHeight || 0;
    if (top < header + 12 || top > innerHeight * 0.75 || (bottom > innerHeight && top > innerHeight * 0.3)) {
      ui.stage.scrollIntoView({ behavior: reducedMotion() ? 'auto' : 'smooth', block: 'start' });
    }
  }

  function renderDetection(det) {
    const prev = state.det;
    state.det = det;
    const b = ui.badge;
    b.classList.remove('is-busy');
    ui.hint.className = 'detect-hint';
    const ok = det.status === 'ok';
    ui.analyse.disabled = !ok;
    if (ok || det.status === 'unsupported') {
      const a = det.adapter;
      const changed = prev?.adapter !== a || prev?.status !== det.status;
      setPlatform(a.id);
      if (changed) { b.classList.remove('is-on', 'is-warn'); void b.offsetWidth; }
      b.classList.toggle('is-on', ok);
      b.classList.toggle('is-warn', !ok);
      b.textContent = a.mono;
      b.setAttribute('aria-hidden', 'true');
      ui.hint.replaceChildren();
      if (ok) {
        const noProxyLabel = !Net.proxy.ok ? a.cors?.noProxyLabel : null;
        ui.hint.append(
          h('strong', { text: a.name }),
          ` · ${a.describe(det.match)}`,
          noProxyLabel ? h('span', { class: 'tag warn', text: noProxyLabel, style: { 'margin-left': '4px' } }) : ''
        );
        if (state.phase === 'idle' || state.phase === 'identifying' || state.phase === 'identified') setPhase('identified');
      } else {
        ui.hint.classList.add('warn');
        ui.hint.textContent = det.reason;
        if (state.phase === 'identified' || state.phase === 'identifying') setPhase('idle');
      }
    } else {
      setPlatform(null);
      b.classList.remove('is-on', 'is-warn');
      b.replaceChildren(icon('link'));
      if (det.status === 'none') {
        ui.hint.textContent = 'Instagram, YouTube, Facebook, X, Threads or TikTok link';
      } else {
        ui.hint.classList.add('warn');
        ui.hint.textContent = det.status === 'unknown'
          ? `${hostOf(det.url) || 'This site'} isn't supported. Try a post, reel or video link from a listed platform.`
          : "That doesn't look like a link.";
        b.classList.add('is-warn');
      }
      if (state.phase === 'identified' || state.phase === 'identifying') setPhase('idle');
    }
  }

  function renderSkeleton(det, { onCancel } = {}) {
    const steps = h('ul', { class: 'steps', 'aria-label': 'Extraction steps' });
    const cancelBtn = onCancel
      ? h('div', { class: 'row', style: { 'margin-top': '4px' } }, h('button', { type: 'button', class: 'btn ghost small', onclick: onCancel }, icon('x'), 'Cancel'))
      : null;
    const card = h(
      'div',
      { class: 'card skeleton enter', 'aria-busy': 'true', 'aria-label': `Analysing ${det.adapter.name} link` },
      h('div', { class: 'shimmer sk-thumb' }),
      h(
        'div',
        { style: { display: 'grid', gap: '12px', 'align-content': 'start' } },
        h('div', { class: 'shimmer sk-line w35' }),
        h('div', { class: 'shimmer sk-line w80' }),
        h('div', { class: 'shimmer sk-line w55' }),
        steps,
        cancelBtn
      )
    );
    swapStage(card);
    const step = (label, status = 'run', detail = '') => {
      const ic = h('span', { class: 'st-icon' });
      const dt = h('span', { class: 'st-detail' });
      const li = h('li', null, ic, h('span', null, label, dt));
      const set = (s, d = '') => {
        li.className = s;
        ic.replaceChildren(s === 'run' ? h('span', { class: 'spinner' }) : icon(s === 'ok' ? 'check' : s === 'fail' ? 'x' : 'minus'));
        dt.textContent = d;
      };
      set(status, detail);
      steps.append(li);
      return set;
    };
    return { step };
  }

  function thumbURL(url, r) {
    if (!url || !isHttpURL(url)) return '';
    const adapter = PLATFORM_BY_ID[r.platform];
    if (adapter?.cors?.thumbs === 'proxy' && Net.proxy.ok && !Net.proxy.template) {
      const headers = adapter.thumbHeaders ? adapter.thumbHeaders(r) : null;
      return Net.proxify(url, { headers });
    }
    return url;
  }

  function placeholder(type) {
    return h('div', { class: 'ph' }, icon(type === 'image' ? 'image' : type === 'audio' ? 'audio' : 'video'));
  }

  function previewStream(item) {
    if (!item) return null;
    if (item.type === 'audio') return item.streams.find((s) => s.kind === 'audio') || null;
    const muxed = item.streams.filter((s) => s.kind === 'muxed' && !s.watermark && codecName(s.vcodec) !== 'HEVC');
    if (!muxed.length) return null;
    const s = muxed.slice().sort((a, b) => (qualityOf(a) || 9999) - (qualityOf(b) || 9999)).find((x) => qualityOf(x) >= 360) || muxed[0];
    const needsProxy = s.via === 'proxy' || (s.headers && Object.keys(s.headers).length);
    return needsProxy && !(Net.proxy.ok && !Net.proxy.template) ? null : s;
  }

  function renderResult() {
    const r = state.result;
    setPlatform(r.platform);
    const mediaHost = h('div', { class: 'media-col' });
    const infoHost = h('div', { class: 'info-col enter-stagger' });
    state.view = { media: mediaHost, info: infoHost };
    const card = h('article', { class: 'card result enter', 'aria-label': 'Analysis result' }, mediaHost, infoHost);
    fillMedia();
    fillInfo();
    swapStage(card); // after filling, so swapStage sees the real height
    requestAnimationFrame(positionInk);
  }

  function fillMedia() {
    const r = state.result;
    const item = r.items[state.focus];
    const frame = h('div', { class: 'media-frame' });
    const w = item?.width || item?.streams?.find((s) => s.width)?.width;
    const hgt = item?.height || item?.streams?.find((s) => s.height)?.height;
    frame.style.setProperty('--ar', w && hgt ? `${w}/${hgt}` : (PLATFORM_BY_ID[r.platform]?.defaultAspect || '16/10'));
    const thumb = thumbURL(item?.thumbnail || r.thumbnail, r);
    if (thumb) {
      const img = h('img', { src: thumb, alt: item ? `${TYPE_LABEL[item.type]} preview` : 'Thumbnail', decoding: 'async', referrerpolicy: 'no-referrer' });
      img.addEventListener('error', () => img.replaceWith(placeholder(item?.type)), { once: true });
      frame.append(img);
    } else {
      frame.append(placeholder(item?.type));
    }
    const dur = item?.duration || (r.items.length <= 1 ? r.duration : 0);
    if (dur) frame.append(h('span', { class: 'media-chip br', text: fmt.duration(dur) }));
    if (item && r.items.length > 1) frame.append(h('span', { class: 'media-chip tl', text: `${state.focus + 1} / ${r.items.length}` }));
    const pv = previewStream(item);
    if (pv) {
      frame.append(h('button', {
        type: 'button',
        class: 'play-btn',
        'aria-label': 'Play preview',
        onclick: (e) => {
          const src = Net.mediaURL(pv);
          const el = pv.kind === 'audio'
            ? h('audio', { src, controls: true, autoplay: true })
            : h('video', { src, controls: true, autoplay: true, playsInline: true, poster: thumb || '' });
          el.addEventListener('error', () => toast("The preview couldn't load. Downloading may still work."), { once: true });
          frame.replaceChildren(el);
          el.focus?.();
          e.stopPropagation();
        },
      }, icon('play')));
    }
    const nodes = [frame];
    if (r.items.length > 1) nodes.push(renderCarousel(r));
    state.view.media.replaceChildren(...nodes);
  }

  function renderCarousel(r) {
    return h('div', { class: 'carousel', role: 'group', 'aria-label': `${r.items.length} items in this post` }, r.items.map((it, i) => {
      const cb = h('input', {
        type: 'checkbox',
        checked: state.selected.has(it.id),
        'aria-label': `Include item ${i + 1} in ZIP`,
        onchange: (e) => {
          if (e.target.checked) state.selected.add(it.id);
          else state.selected.delete(it.id);
          fillBatch();
        },
      });
      const t = thumbURL(it.thumbnail, r);
      const img = t ? h('img', { src: t, alt: '', loading: 'lazy', decoding: 'async', referrerpolicy: 'no-referrer' }) : placeholder(it.type);
      if (t) img.addEventListener('error', () => img.replaceWith(placeholder(it.type)), { once: true });
      const tile = h('button', {
        type: 'button',
        class: 'tile' + (i === state.focus ? ' focused' : ''),
        'aria-pressed': String(i === state.focus),
        'aria-label': `Show options for item ${i + 1}, ${TYPE_LABEL[it.type]}`,
        onclick: () => focusItem(i),
        onkeydown: (e) => {
          let j = null;
          if (e.key === 'ArrowRight') j = (i + 1) % r.items.length;
          else if (e.key === 'ArrowLeft') j = (i - 1 + r.items.length) % r.items.length;
          else if (e.key === 'Home') j = 0;
          else if (e.key === 'End') j = r.items.length - 1;
          if (j != null) { e.preventDefault(); focusItem(j); }
        },
      }, img, h('span', { class: 'tile-type', text: TYPE_LABEL[it.type] }), h('span', { class: 'tile-num', text: String(i + 1) }));
      return h('div', { class: 'tile-wrap' }, tile, h('label', { class: 'tile-check' }, cb));
    }));
  }

  function focusItem(i) {
    if (i === state.focus) return;
    state.focus = i;
    state.tab = null;
    state.sel = {};
    fillMedia();
    fillInfo(false);
    state.view.media.querySelector('.tile.focused')?.focus();
  }

  function fillInfo(animate = true) {
    const r = state.result;
    const item = r.items[state.focus];
    const host = state.view.info;
    host.classList.toggle('enter-stagger', animate);
    const tags = [h('span', { class: 'tag platform', text: PLATFORM_BY_ID[r.platform]?.name || r.platform })];
    if (item) tags.push(h('span', { class: 'tag' }, icon(item.type === 'image' ? 'image' : item.type === 'audio' ? 'audio' : 'video'), TYPE_LABEL[item.type]));
    if (r.items.length > 1) tags.push(h('span', { class: 'tag', text: `${r.items.length} items` }));
    tags.push(h('span', { class: 'tag', text: r.source === 'paste' ? 'from pasted source' : r.source === 'proxy' ? 'via proxy' : 'direct' }));
    const nodes = [h('div', { class: 'meta-row' }, tags)];
    if (r.title) nodes.push(h('h2', { class: 'title', text: r.title }));
    if (r.author) nodes.push(h('p', { class: 'author', text: r.author }));
    if (r.caption && firstLine(r.caption, 400) !== r.title && r.caption.trim() !== r.title.replace(/…$/, '')) {
      const cap = h('p', { class: 'caption', text: r.caption });
      nodes.push(cap);
      if (r.caption.length > 160) {
        nodes.push(h('button', {
          type: 'button',
          class: 'linkish',
          'aria-expanded': 'false',
          text: 'Show full caption',
          onclick: (e) => {
            const open = cap.classList.toggle('open');
            e.target.textContent = open ? 'Show less' : 'Show full caption';
            e.target.setAttribute('aria-expanded', String(open));
          },
        }));
      }
    }
    if (r.partial) nodes.push(renderPartial(r));
    for (const n of r.notes || []) {
      if (/watermark|quoted|expire|cookie|OpenGraph|first item|yt-dlp/i.test(n)) {
        nodes.push(h('div', { class: 'callout info' }, icon('info'), h('div', null, h('p', { text: n }))));
      }
    }
    const opts = h('section', { class: 'options', 'aria-label': 'Download options' });
    state.view.options = opts;
    nodes.push(opts);
    if (r.items.length > 1) {
      const b = h('section', { class: 'batch', 'aria-label': 'Download several items' });
      state.view.batch = b;
      nodes.push(b);
    }
    nodes.push(renderTech(r));
    host.replaceChildren(...nodes);
    fillOptions();
    if (r.items.length > 1) fillBatch();
  }

  function renderPartial(r) {
    const reason = r.partialReason;
    const body = h('div', null);
    if (!Net.proxy.ok) {
      body.append(
        h('p', { text: `Showing what's readable without a proxy: title and thumbnail. ${PLATFORM_BY_ID[r.platform]?.name || 'This platform'} sends no CORS headers, so a browser page can't read its streams.` }),
        h('div', { class: 'row' },
          h('button', { type: 'button', class: 'btn small', onclick: actions.openSettings }, icon('settings'), 'Set up proxy'),
          h('button', { type: 'button', class: 'btn small', onclick: actions.openPaste }, icon('doc'), 'Paste page source')
        )
      );
    } else {
      body.append(h('p', { text: `Couldn't get the streams: ${reason?.message || 'every strategy failed'}` }));
      for (const hint of reason?.hints || []) body.append(h('p', { text: hint }));
    }
    return h('div', { class: 'callout', role: 'note' }, icon('warn'), body);
  }

  function renderTech(r) {
    const list = h('ul');
    for (const a of r.attempts || []) {
      list.append(h('li', null, `${a.status === 'ok' ? '✓' : a.status === 'fail' ? '✕' : a.status === 'meta' ? '◐' : '–'} ${a.label}`, a.detail ? h('code', { text: ` (${a.detail})` }) : ''));
    }
    if (!(r.attempts || []).length && r.strategy) list.append(h('li', { text: `✓ ${r.strategy}` }));
    for (const n of r.notes || []) list.append(h('li', { text: n }));
    const streams = r.items.reduce((n, it) => n + it.streams.length, 0);
    list.append(h('li', { text: `${streams} stream${streams === 1 ? '' : 's'} across ${r.items.length} item${r.items.length === 1 ? '' : 's'}${Net.proxy.ok ? ` · proxy: ${Net.proxy.label}` : ' · no proxy'}` }));
    return h('details', { class: 'tech' }, h('summary', { text: 'How this was extracted' }), list);
  }

  function fillOptions(focusName, focusKey) {
    const r = state.result;
    const item = r.items[state.focus];
    const groups = planOptions(r, item);
    state.groups = groups;
    const host = state.view.options;
    host.replaceChildren();
    if (!groups.length) {
      host.append(h('p', { style: { margin: 0, color: 'var(--text-3)' }, text: 'Nothing to download for this item.' }));
      return;
    }
    if (!groups.some((g) => g.id === state.tab)) state.tab = groups[0].id;
    if (groups.length > 1) host.append(renderTabs(groups));
    host.append(renderGroup(groups.find((g) => g.id === state.tab), item, r, groups.length > 1));
    requestAnimationFrame(positionInk);
    if (focusName) host.querySelector(`input[name="${focusName}"][value="${CSS.escape(focusKey)}"]`)?.focus();
  }

  function renderTabs(groups) {
    const ink = h('span', { class: 'tab-ink', 'aria-hidden': 'true' });
    const select = (id, focus) => {
      state.tab = id;
      fillOptions();
      if (focus) state.view.options.querySelector(`#tab-${id}`)?.focus();
    };
    const tabs = groups.map((g) => h('button', {
      type: 'button',
      role: 'tab',
      id: `tab-${g.id}`,
      class: 'tab',
      'aria-selected': String(g.id === state.tab),
      'aria-controls': `panel-${g.id}`,
      tabIndex: g.id === state.tab ? 0 : -1,
      onclick: () => select(g.id),
      onkeydown: (e) => {
        const i = groups.findIndex((x) => x.id === g.id);
        let j = null;
        if (e.key === 'ArrowRight') j = (i + 1) % groups.length;
        else if (e.key === 'ArrowLeft') j = (i - 1 + groups.length) % groups.length;
        else if (e.key === 'Home') j = 0;
        else if (e.key === 'End') j = groups.length - 1;
        if (j != null) { e.preventDefault(); select(groups[j].id, true); }
      },
    }, icon(g.icon), g.label));
    return h('div', { class: 'tabs', role: 'tablist', 'aria-label': 'Download type' }, ink, tabs);
  }

  function positionInk() {
    const host = state.view.options;
    if (!host) return;
    const ink = host.querySelector('.tab-ink');
    const sel = host.querySelector('.tab[aria-selected="true"]');
    if (ink && sel) {
      ink.style.width = sel.offsetWidth + 'px';
      ink.style.transform = `translateX(${sel.offsetLeft}px)`;
    }
  }

  function chipGroup(legend, name, opts, selected, onChange) {
    return h('fieldset', { class: 'opt-group' }, h('legend', { text: legend }),
      h('div', { class: 'chips' }, opts.map((o, i) => {
        const id = `${name}-${i}`;
        return h('div', { class: 'chip' },
          h('input', { type: 'radio', name, id, value: o.key, checked: o.key === selected, onchange: () => onChange(o.key) }),
          h('label', { for: id }, h('span', { class: 'c-main' }, o.label, (o.badges || []).map((b) => h('span', { class: 'mini', text: b }))), o.sub ? h('span', { class: 'c-sub', text: o.sub }) : null));
      })));
  }

  function renderGroup(g, item, r, tabbed) {
    let sel = state.sel[g.id];
    const prims = uniqBy(g.choices.map((c) => c.primary), 'key').sort((a, b) => b.rank - a.rank);
    if (!sel || !prims.some((p) => p.key === sel.primary)) sel = state.sel[g.id] = defaultSelection(g);
    const secs = g.choices.filter((c) => c.primary.key === sel.primary);
    if (!secs.some((c) => c.secondary.key === sel.secondary)) sel.secondary = secs.reduce((a, b) => (b.pref > a.pref ? b : a)).secondary.key;
    const choice = secs.find((c) => c.secondary.key === sel.secondary);
    const [l1, l2] = LEGENDS[g.id];
    const pName = `p-${g.id}`;
    const sName = `s-${g.id}`;
    return h(
      'div',
      { class: 'opt-panel', style: { display: 'grid', gap: '14px' }, ...(tabbed ? { role: 'tabpanel', id: `panel-${g.id}`, 'aria-labelledby': `tab-${g.id}` } : {}) },
      chipGroup(l1, pName, prims.map((p) => ({ key: p.key, label: p.label, sub: p.sub })), sel.primary, (k) => { sel.primary = k; sel.secondary = null; fillOptions(pName, k); }),
      chipGroup(l2, sName, secs.map((c) => ({ key: c.secondary.key, label: c.secondary.label, sub: c.secondary.sub, badges: c.badges })), sel.secondary, (k) => { sel.secondary = k; fillOptions(sName, k); }),
      renderSummary(g, choice),
      renderAction(g, choice, item, r)
    );
  }

  function renderSummary(g, c) {
    const bits = [];
    bits.push(h('strong', { text: `${c.primary.label} · ${c.secondary.label === 'Original' ? c.secondary.sub.split(' · ')[0] : c.secondary.label}` }));
    if (c.codecs && g.id !== 'image') bits.push(c.codecs);
    if (c.size) bits.push(`~${fmt.bytes(c.size)}`);
    const op = c.recipe.op;
    if (op === 'mux' || op === 'audio' || op === 'gif' || op === 'clean') {
      const caps = Processor.capabilities();
      bits.push(FFmpeg.ready ? 'ffmpeg ready' : caps.ffmpegSingleThread ? 'uses ffmpeg.wasm (one-time ~32 MB)' : 'ffmpeg.wasm unavailable (fallback available)');
    }
    if (op === 'image' && c.recipe.format !== 'original') bits.push('converted in your browser');
    const s = c.recipe.stream || c.recipe.video || c.recipe.source;
    const proxied = s && (s.via === 'proxy' || (s.headers && Object.keys(s.headers).length));
    if (proxied) bits.push(Net.proxy.ok ? 'via proxy' : 'needs proxy');
    const nodes = [];
    bits.forEach((b, i) => {
      if (i) nodes.push(h('span', { class: 'sep', 'aria-hidden': 'true' }));
      nodes.push(typeof b === 'string' ? h('span', { text: b }) : b);
    });
    return h('div', { class: 'summary', 'aria-live': 'polite' }, nodes);
  }

  function actionLabel(c) {
    const op = c.recipe.op;
    if (op === 'mux') return ['merge', 'Merge & download'];
    if (op === 'gif') return ['merge', 'Create GIF'];
    if (op === 'audio') return ['audio', c.recipe.codec === 'copy' ? 'Extract & download' : 'Convert & download'];
    if (op === 'image' && c.recipe.format !== 'original') return ['image', 'Convert & download'];
    return ['download', 'Download'];
  }

  function renderAction(g, c, item, r) {
    const [ic, label] = actionLabel(c);
    const s = c.recipe.stream || c.recipe.video || c.recipe.source;
    const blocked = s && !Net.proxy.ok && (s.via === 'proxy' || (s.headers && Object.keys(s.headers).length));
    const suffix = g.id === 'video' ? (c.primary.label === 'Default' ? '' : `_${c.primary.label}`) : g.id === 'audio' ? '_audio' : item?.type === 'image' ? (c.primary.rank === 1000 ? '' : `_${c.primary.label.replace('×', 'x')}`) : '_cover';
    const recipe = { ...c.recipe, filename: fileBase(r, r.items.length > 1 ? state.focus : null) + suffix, duration: item?.duration || r.duration || 0 };
    const title = `${label.replace(' & download', '').replace('Download', 'Downloading')} ${c.primary.label}${g.id === 'audio' ? '' : ' ' + c.secondary.label}`.replace('Merge', 'Merging').replace('Convert', 'Converting').replace('Extract', 'Extracting');
    const btn = h('button', { type: 'button', class: 'btn primary block', onclick: () => actions.startJob(recipe, { title, subtitle: r.title }) }, icon(ic), label);
    const row = [btn];
    if (c.recipe.op === 'download' || c.recipe.op === 'image') {
      const href = Net.mediaURL(s);
      if (href) row.push(h('a', { class: 'btn ghost small', href, target: '_blank', rel: 'noopener noreferrer' }, icon('external'), 'Open original'));
    }
    const nodes = [h('div', { class: 'row' }, row)];
    if (blocked) {
      nodes.unshift(h('div', { class: 'callout' }, icon('warn'), h('div', null, h('p', {
        text: c.recipe.op === 'download' || c.recipe.op === 'image'
          ? "Without the proxy, the app tries a direct download. If the server blocks it, you'll get a link to open the file in a new tab."
          : 'Merging and converting need to read the file, which this server only allows through the proxy.',
      }))));
    }
    return h('div', { style: { display: 'grid', gap: '10px' } }, nodes);
  }

  function fillBatch() {
    const r = state.result;
    const host = state.view.batch;
    if (!host) return;
    const chosen = r.items.filter((it) => state.selected.has(it.id));
    const hasImg = chosen.some((it) => it.type === 'image');
    const hasVid = chosen.some((it) => it.type === 'video' || it.type === 'gif');
    const nodes = [h('h3', { text: 'Download several items as one ZIP' })];
    nodes.push(h('div', { class: 'row' },
      h('button', { type: 'button', class: 'btn small ghost', onclick: () => { state.selected = new Set(r.items.map((i) => i.id)); fillMedia(); fillBatch(); } }, 'Select all'),
      h('button', { type: 'button', class: 'btn small ghost', onclick: () => { state.selected.clear(); fillMedia(); fillBatch(); } }, 'Select none')));
    if (hasImg) {
      nodes.push(chipGroup('Photo format', 'b-img', ['original', 'jpg', 'png', 'webp'].map((f) => ({ key: f, label: f === 'original' ? 'Original' : CL(f) })), state.batch.imageFormat, (k) => {
        state.batch.imageFormat = k;
        fillBatch();
        state.view.batch.querySelector(`input[name="b-img"][value="${k}"]`)?.focus();
      }));
    }
    if (hasVid) {
      nodes.push(chipGroup('Video quality', 'b-vid', [{ key: 'best', label: 'Best' }, { key: 'smallest', label: 'Smallest' }], state.batch.videoQuality, (k) => {
        state.batch.videoQuality = k;
        fillBatch();
        state.view.batch.querySelector(`input[name="b-vid"][value="${k}"]`)?.focus();
      }));
    }
    const entries = chosen.map((it) => batchRecipe(r, it, r.items.indexOf(it), state.batch)).filter(Boolean);
    const btn = h('button', {
      type: 'button',
      class: 'btn accent block',
      disabled: entries.length === 0,
      onclick: () => actions.startJob({ op: 'zip', entries, filename: fileBase(r, null) + '_all' }, { title: `Packing ${entries.length} items`, subtitle: r.title }),
    }, icon('zip'), entries.length ? `Download ${entries.length} selected (ZIP)` : 'Select items above');
    nodes.push(btn);
    host.replaceChildren(...nodes);
  }

  function renderProcessing(job) {
    const ringLabel = h('span', { text: '0%' });
    const ring = h('div', { class: 'ring', role: 'progressbar', 'aria-valuemin': '0', 'aria-valuemax': '100', 'aria-valuenow': '0', 'aria-label': 'Overall progress' }, ringLabel);
    const rows = job.stages.map((s) => {
      const ic = h('span', { class: 'st-icon' });
      const val = h('span', { class: 'st-val' });
      const fill = h('i');
      const bar = h('div', { class: 'bar', 'aria-hidden': 'true' }, fill);
      const li = h('li', { class: 'stg' }, ic, h('span', { class: 'st-label', text: s.label }), val, bar);
      return { s, li, ic, val, bar, fill, last: '' };
    });
    const sub = h('p', { text: job.subtitle });
    const panel = h('section', { class: 'card panel enter', 'aria-label': 'Processing' },
      h('div', { class: 'proc-head' }, ring, h('div', { style: { 'min-width': 0 } }, h('h2', { text: job.title }), sub)),
      h('ol', { class: 'stages' }, rows.map((x) => x.li)),
      h('div', { class: 'row' }, h('button', { type: 'button', class: 'btn ghost small', onclick: () => job.cancel() }, icon('x'), 'Cancel')));
    swapStage(panel);
    let lastQ = -1;
    const update = () => {
      const p = job.overall;
      const ind = job.indeterminate && p < 0.03;
      ring.style.setProperty('--p', p.toFixed(4));
      ring.classList.toggle('indeterminate', ind);
      ringLabel.textContent = ind ? '' : fmt.pct(p);
      ring.setAttribute('aria-valuenow', String(Math.round(p * 100)));
      for (const x of rows) {
        const st = x.s.status;
        if (x.last !== st) {
          x.li.className = `stg ${st}`;
          x.ic.replaceChildren(st === 'done' ? icon('check') : st === 'fail' ? icon('x') : '');
          x.last = st;
        }
        x.val.textContent = x.s.detail || (st === 'active' && !Number.isNaN(x.s.p) ? fmt.pct(x.s.p) : '');
        x.bar.classList.toggle('indeterminate', st === 'active' && Number.isNaN(x.s.p));
        x.fill.style.setProperty('--v', String(st === 'done' ? 1 : Number.isNaN(x.s.p) ? 0 : x.s.p));
      }
      const active = job.stages.find((s) => s.status === 'active');
      sub.textContent = active ? `${active.label}…` : job.subtitle;
      const q = Math.floor(p * 4);
      if (q !== lastQ) { lastQ = q; announce(`${job.title}: ${fmt.pct(p)}`); }
    };
    job.listeners.add(update);
    update();
  }

  function renderComplete(out) {
    const colors = ['var(--coral)', 'var(--yellow)', 'var(--sky)', 'var(--teal)', 'var(--pink)', '#7c5cff'];
    const burst = h('span', { class: 'burst', 'aria-hidden': 'true' }, Array.from({ length: 12 }, (_, i) => h('i', { style: { '--a': `${i * 30}deg`, background: colors[i % 6] } })));
    const mark = h('div', { class: 'done-mark', 'aria-hidden': 'true' }, h('span', { class: 'disc' }), burst, icon('check'));
    let preview = null;
    if (out.blob) {
      const t = out.blob.type || '';
      if (t.startsWith('video/') && t !== 'video/x-matroska') preview = h('div', { class: 'preview' }, h('video', { src: out.url, controls: true, playsInline: true, preload: 'metadata' }));
      else if (t.startsWith('audio/')) preview = h('div', { class: 'preview audio' }, h('audio', { src: out.url, controls: true, preload: 'metadata' }));
      else if (t.startsWith('image/') && t !== 'image/heic') preview = h('div', { class: 'preview' }, h('img', { src: out.url, alt: 'Downloaded image' }));
    }
    const save = out.blob ? h('a', { class: 'btn primary', href: out.url, download: out.filename }, icon('download'), 'Save file') : null;
    const fallbackMsg = out.fallbackNote || (/_unmerged\.zip$/i.test(out.filename || '') ? 'Saved separate video and audio streams with README-merge.txt containing the exact local ffmpeg command.' : '');
    const fallbackInfo = fallbackMsg ? h('div', { class: 'callout info', role: 'note' }, icon('info'), h('div', null, h('p', { text: fallbackMsg }))) : null;
    const failedNote = out.failed?.length
      ? h('div', { class: 'callout' }, icon('warn'), h('div', null, h('p', { text: `${out.failed.length} item${out.failed.length > 1 ? 's' : ''} couldn't be downloaded and ${out.failed.length > 1 ? 'were' : 'was'} left out: ${out.failed.join(', ')}.` })))
      : null;
    const panel = h('section', { class: 'card panel complete enter', 'aria-label': 'Download ready' },
      mark,
      h('h2', { text: out.streamed ? 'Download started' : 'Your file is ready' }),
      h('p', { class: 'file-line' }, h('strong', { text: out.filename }), out.blob ? ` · ${fmt.bytes(out.blob.size)}` : ''),
      h('p', { class: 'file-line', text: out.streamed ? "It's large, so your browser is saving it straight to disk through the proxy. Check your downloads." : "The download should start on its own. If it doesn't, use Save file." }),
      h('div', { class: 'row', style: { 'justify-content': 'center' } }, save,
        h('button', { type: 'button', class: 'btn', onclick: actions.backToOptions }, icon('back'), 'Choose another format'),
        h('button', { type: 'button', class: 'btn ghost', onclick: actions.newLink }, icon('refresh'), 'New link')),
      fallbackInfo, failedNote, preview);
    swapStage(panel);
    announce(`Done. ${out.filename} is ready.`);
    if (!reducedMotion()) navigator.vibrate?.(12);
  }

  function showError(e, at) {
    const err = e instanceof ExtractError ? e : new ExtractError(e?.code || 'PARSE_FAILED', e?.message || String(e));
    state.errorAt = at;
    setPhase('error');
    const actionBtns = [];
    const retry = at === 'process' && state.lastRecipe ? () => actions.startJob(state.lastRecipe.recipe, state.lastRecipe) : () => actions.analyse();
    for (const a of [...new Set(err.actions)]) {
      if (a === 'settings') actionBtns.push(h('button', { type: 'button', class: 'btn small', onclick: actions.openSettings }, icon('settings'), 'Proxy settings'));
      if (a === 'paste' && state.det?.adapter?.parseSource) actionBtns.push(h('button', { type: 'button', class: 'btn small', onclick: actions.openPaste }, icon('doc'), 'Paste page source'));
      if (a === 'open' && err.openUrl && isHttpURL(err.openUrl)) actionBtns.push(h('a', { class: 'btn small accent', href: err.openUrl, target: '_blank', rel: 'noopener noreferrer' }, icon('external'), 'Open file in new tab'));
      if (a === 'fallback' && err.fallback?.recipe) actionBtns.push(h('button', { type: 'button', class: 'btn small accent', onclick: () => actions.startJob(err.fallback.recipe, { title: err.fallback.title || err.fallback.label, subtitle: state.lastRecipe?.subtitle || '' }) }, icon('download'), err.fallback.label));
    }
    actionBtns.push(h('button', { type: 'button', class: 'btn small', onclick: retry }, icon('refresh'), 'Try again'));
    if (at === 'process' && state.result) actionBtns.push(h('button', { type: 'button', class: 'btn small ghost', onclick: actions.backToOptions }, icon('back'), 'Back to options'));
    if (state.det?.url && at === 'analyse') actionBtns.push(h('a', { class: 'btn small ghost', href: state.det.url, target: '_blank', rel: 'noopener noreferrer' }, icon('external'), 'Open post'));
    const hints = (err.hints || []).filter(Boolean);
    const attempts = err.attempts || [];
    const panel = h('section', { class: 'card panel error-panel enter', role: 'alert' },
      h('div', { class: 'err-head' }, h('span', { class: 'err-icon' }, icon('alert')), h('div', { style: { 'min-width': 0 } }, h('h2', { text: ERROR_TITLES[err.code] || 'Something went wrong' }), h('p', { text: err.message }))),
      hints.length ? h('ul', { class: 'hints' }, hints.map((t) => h('li', { text: t }))) : null,
      h('div', { class: 'row' }, actionBtns),
      attempts.length ? h('details', { class: 'tech' }, h('summary', { text: 'What was tried' }), h('ul', null, attempts.map((a) => h('li', null, `${a.status === 'ok' ? '✓' : a.status === 'fail' ? '✕' : a.status === 'meta' ? '◐' : '–'} ${a.label}`, a.detail ? h('code', { text: ` (${a.detail})` }) : '')))) : null);
    swapStage(panel);
    if (!reducedMotion()) panel.classList.add('shake');
    announce(`${ERROR_TITLES[err.code] || 'Error'}. ${err.message}`);
  }

  function refreshProxyUI() {
    const p = Net.proxy;
    ui.proxyDot.className = 'dot ' + (p.ok ? 'on' : p.checked ? 'warn' : '');
    ui.proxyLabel.textContent = p.checked ? p.label + (p.ytdlp ? ' · yt-dlp' : '') : 'Checking proxy…';
    ui.proxyPill.setAttribute('aria-label', `${ui.proxyLabel.textContent}. Open settings`);
    ui.proxyPill.dataset.short = !p.checked ? '…' : p.ok ? 'Proxy' : 'Direct';
    if (ui.proxyStatus) {
      ui.proxyStatus.replaceChildren(
        h('span', { class: 'dot ' + (p.ok ? 'on' : 'warn') }),
        p.ok
          ? `Connected to ${p.template ? 'template proxy' : hostOf(p.base) + new URL(p.base, location.href).pathname}${p.ytdlp ? ' · yt-dlp available' : ''}`
          : Settings.data.proxy ? 'Not reachable' : 'No proxy found. Direct mode.'
      );
    }
  }

  function syncSettingsDialog() {
    ui.proxyInput.value = Settings.data.proxy || '';
    ui.ffmpegInput.value = Settings.data.ffmpegBase || '';
    const caps = Processor.capabilities();
    ui.ffmpegStatus.textContent = FFmpeg.ready
      ? 'Loaded in this session.'
      : caps.ffmpegSingleThread
        ? 'Not loaded yet · single-threaded core (no COOP/COEP needed).'
        : `Unavailable in this tab: ${caps.ffmpegUnavailableReason}`;
    refreshProxyUI();
  }

  return {
    announce,
    toast,
    setPhase,
    setPlatform,
    swapStage,
    renderDetection,
    renderSkeleton,
    renderResult,
    fillMedia,
    fillInfo,
    fillOptions,
    fillBatch,
    positionInk,
    renderProcessing,
    renderComplete,
    showError,
    refreshProxyUI,
    syncSettingsDialog,
  };
}
