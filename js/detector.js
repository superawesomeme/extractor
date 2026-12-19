/**
 * URL Detection & Platform Adapter Registry (ES Module)
 * =====================================================
 * Loads every platform adapter in precedence order (`direct` must remain last
 * because it acts as the catch-all extension matcher) and exposes URL sniffing
 * and platform metadata lookup helpers.
 */
import youtube from './adapters/youtube.js';
import instagram from './adapters/instagram.js';
import tiktok from './adapters/tiktok.js';
import facebook from './adapters/facebook.js';
import x from './adapters/x.js';
import threads from './adapters/threads.js';
import direct from './adapters/direct.js';

export const ADAPTERS = [youtube, instagram, tiktok, facebook, x, threads, direct];
export const PLATFORM_BY_ID = Object.fromEntries(ADAPTERS.map((a) => [a.id, a]));
export const adapterProxiesThumbs = (id) => PLATFORM_BY_ID[id]?.cors?.thumbs === 'proxy';

const _bareHostsPattern = ADAPTERS.flatMap((a) => a.bareHosts || [])
  .map((host) => host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|');

export function findURL(text) {
  if (!text) return null;
  const t = String(text).trim();
  const m = t.match(/https?:\/\/[^\s<>"'`]+/i);
  if (m) return m[0].replace(/[),.;!?\]]+$/, '');
  if (_bareHostsPattern) {
    const b = t.match(new RegExp(`\\b((?:www\\.|m\\.|vm\\.|vt\\.|mobile\\.|web\\.)?(?:${_bareHostsPattern})\\/[^\\s<>"'\`]*)`, 'i'));
    if (b) return 'https://' + b[1].replace(/[),.;!?\]]+$/, '');
  }
  return null;
}

export function detect(text) {
  const raw = findURL(text);
  if (!raw) return { status: 'none' };
  let u;
  try { u = new URL(raw); } catch { return { status: 'invalid' }; }
  for (const a of ADAPTERS) {
    if (a.hosts && !a.hosts.test(u.hostname)) continue;
    const m = a.match(u);
    if (m && m.unsupported) return { status: 'unsupported', adapter: a, url: u.href, reason: m.unsupported };
    if (m) return { status: 'ok', adapter: a, match: { ...m, platform: a.id }, url: u.href };
    if (a.hosts) return { status: 'unsupported', adapter: a, url: u.href, reason: `This ${a.name} link type isn't supported. Paste a link to a single post, reel or video.` };
  }
  return { status: 'unknown', url: u.href };
}
