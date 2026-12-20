import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { S, Item, Result } from '../js/core.js';
import {
  planOptions,
  videoChoices,
  audioChoices,
  imageChoices,
  defaultSelection,
  fileBase,
  batchRecipe,
} from '../js/ui.js';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

test('planOptions handles multi-resolution video + DASH audio', () => {
  const item = Item({
    id: 'v1',
    type: 'video',
    duration: 120,
    thumbnail: 'https://i.ytimg.com/vi/abc123/maxresdefault.jpg',
    streams: [
      S({ kind: 'video', url: 'https://example.com/2160.webm', container: 'webm', vcodec: 'vp09', width: 3840, height: 2160, bitrate: 12000000 }),
      S({ kind: 'video', url: 'https://example.com/1080.mp4', container: 'mp4', vcodec: 'avc1', width: 1920, height: 1080, bitrate: 4500000 }),
      S({ kind: 'muxed', url: 'https://example.com/720.mp4', container: 'mp4', vcodec: 'avc1', acodec: 'mp4a', width: 1280, height: 720, bitrate: 2000000 }),
      S({ kind: 'video', url: 'https://example.com/720_v.mp4', container: 'mp4', vcodec: 'avc1', width: 1280, height: 720, bitrate: 1800000 }),
      S({ kind: 'muxed', url: 'https://example.com/360.mp4', container: 'mp4', vcodec: 'avc1', acodec: 'mp4a', width: 640, height: 360, bitrate: 700000 }),
      S({ kind: 'audio', url: 'https://example.com/a.m4a', container: 'm4a', acodec: 'mp4a', bitrate: 128000 }),
      S({ kind: 'audio', url: 'https://example.com/a.webm', container: 'webm', acodec: 'opus', bitrate: 160000 }),
    ],
  });
  const result = Result({ platform: 'youtube', id: 'abc123', author: '@creator', duration: 120, items: [item] });

  const groups = planOptions(result, item);
  assert.deepEqual(groups.map((g) => g.id), ['video', 'audio', 'image']);
  assert.deepEqual(groups.map((g) => g.label), ['Video', 'Audio', 'Cover']);

  const vChoices = videoChoices(item, result);
  const labels = [...new Set(vChoices.map((c) => c.primary.label))];
  assert.ok(labels.includes('2160p'));
  assert.ok(labels.includes('1080p'));
  assert.ok(labels.includes('720p'));
  assert.ok(labels.includes('360p'));

  // 720p MP4 has a clean muxed match, so its redundant merge choice must be dropped.
  const q720Mp4 = vChoices.filter((c) => c.primary.label === '720p' && c.secondary.label === 'MP4');
  assert.equal(q720Mp4.length, 1);
  assert.equal(q720Mp4[0].merge, false);

  // 1080p only has video-only stream, so it must require Merge.
  const q1080 = vChoices.find((c) => c.primary.label === '1080p');
  assert.equal(q1080.merge, true);
  assert.ok(q1080.badges.includes('Merge'));
  assert.equal(q1080.recipe.op, 'mux');

  // 2160p WebM pairs with Opus WebM audio into WebM container.
  const q2160 = vChoices.find((c) => c.primary.label === '2160p');
  assert.equal(q2160.recipe.ext, 'webm');

  // Default video selection caps at <=1080p.
  const def = defaultSelection(groups[0]);
  assert.equal(def.primary, 'q1080');

  // Audio choices include original M4A/WebM and converted MP3 320/192/128 kbps.
  const aChoices = audioChoices(item, result);
  assert.ok(aChoices.some((c) => c.primary.label === 'M4A' && c.recipe.op === 'download'));
  const mp3Kbps = aChoices.filter((c) => c.primary.label === 'MP3').map((c) => c.recipe.kbps);
  assert.deepEqual(mp3Kbps, [320, 192, 128]);
});

test('videoChoices pairs mismatched containers as MKV', () => {
  const item = Item({
    id: 'm1',
    type: 'video',
    streams: [
      S({ kind: 'video', url: 'https://example.com/1080.webm', container: 'webm', vcodec: 'vp09', width: 1920, height: 1080 }),
      S({ kind: 'audio', url: 'https://example.com/a.m4a', container: 'm4a', acodec: 'mp4a', bitrate: 128000 }),
    ],
  });
  const choices = videoChoices(item, Result({ platform: 'youtube', id: 'm1', items: [item] }));
  assert.equal(choices.length, 1);
  assert.equal(choices[0].secondary.label, 'MKV');
  assert.equal(choices[0].recipe.ext, 'mkv');
});

test('watermarked vs clean TikTok streams prefer clean and exclude watermark from batch', () => {
  const cleanItem = Item({
    id: 'tt1',
    type: 'video',
    duration: 15,
    streams: [
      S({ kind: 'muxed', url: 'https://example.com/wm.mp4', container: 'mp4', vcodec: 'h264', acodec: 'aac', width: 1080, height: 1920, watermark: true }),
      S({ kind: 'muxed', url: 'https://example.com/clean.mp4', container: 'mp4', vcodec: 'h264', acodec: 'aac', width: 1080, height: 1920, watermark: false }),
    ],
  });
  const r = Result({ platform: 'tiktok', id: '7001', author: '@ttuser', items: [cleanItem] });
  const choices = videoChoices(cleanItem, r);
  const def = defaultSelection({ id: 'video', choices });
  const selected = choices.find((c) => c.primary.key === def.primary && c.secondary.key === def.secondary);
  assert.equal(selected.recipe.stream.url, 'https://example.com/clean.mp4');

  const wmOnlyItem = Item({
    id: 'tt2',
    type: 'video',
    streams: [
      S({ kind: 'muxed', url: 'https://example.com/wm.mp4', container: 'mp4', vcodec: 'h264', acodec: 'aac', width: 720, height: 1280, watermark: true }),
    ],
  });
  const wmRes = Result({ platform: 'tiktok', id: '7002', items: [wmOnlyItem] });
  assert.equal(batchRecipe(wmRes, wmOnlyItem, 0, { videoQuality: 'best', imageFormat: 'original' }), null);
  assert.deepEqual(audioChoices(wmOnlyItem, wmRes), []);
});

test('image-only and mixed carousel posts render Image options without Audio tab', () => {
  const imgJpg = Item({
    id: 'p1',
    type: 'image',
    streams: [S({ kind: 'image', url: 'https://scontent.cdninstagram.com/a.jpg', container: 'jpeg', width: 1080, height: 1350 })],
  });
  const imgWebp = Item({
    id: 'p2',
    type: 'image',
    streams: [S({ kind: 'image', url: 'https://scontent.cdninstagram.com/b.webp', container: 'webp', width: 1080, height: 1080 })],
  });
  const vid = Item({
    id: 'v1',
    type: 'video',
    streams: [
      S({ kind: 'muxed', url: 'https://scontent.cdninstagram.com/hi.mp4', container: 'mp4', vcodec: 'h264', acodec: 'aac', width: 1080, height: 1920 }),
      S({ kind: 'muxed', url: 'https://scontent.cdninstagram.com/lo.mp4', container: 'mp4', vcodec: 'h264', acodec: 'aac', width: 480, height: 854 }),
    ],
  });
  const r = Result({ platform: 'instagram', id: 'Cabc', author: 'user · @iguser', items: [imgJpg, vid, imgWebp] });

  const jpgGroups = planOptions(r, imgJpg);
  assert.deepEqual(jpgGroups.map((g) => g.id), ['image']);
  assert.equal(jpgGroups[0].label, 'Image');
  assert.deepEqual(imageChoices(imgJpg, r).map((c) => c.secondary.key), ['original', 'png', 'webp']);

  assert.deepEqual(imageChoices(imgWebp, r).map((c) => c.secondary.key), ['original', 'jpg', 'png']);

  const b1 = batchRecipe(r, imgJpg, 0, { imageFormat: 'png', videoQuality: 'smallest' });
  assert.equal(b1.op, 'image');
  assert.equal(b1.ext, 'png');
  assert.equal(b1.filename, 'instagram_iguser_Cabc_1');

  const b2 = batchRecipe(r, vid, 1, { imageFormat: 'original', videoQuality: 'smallest' });
  assert.equal(b2.op, 'download');
  assert.equal(b2.stream.height, 854);
  assert.equal(b2.filename, 'instagram_iguser_Cabc_2_480p');

  assert.equal(fileBase(Result({ platform: 'direct', id: 'clip.mp4', items: [vid] })), 'clip');
});

test('animated GIF items offer MP4 + GIF conversion and no Audio tab', () => {
  const gifItem = Item({
    id: 'g1',
    type: 'gif',
    streams: [
      S({ kind: 'muxed', url: 'https://video.twimg.com/tweet_video/x.mp4', container: 'mp4', vcodec: 'h264', acodec: '', width: 480, height: 480 }),
    ],
  });
  const r = Result({ platform: 'x', id: '999', items: [gifItem] });
  const groups = planOptions(r, gifItem);
  assert.deepEqual(groups.map((g) => g.id), ['video']);
  assert.equal(groups[0].label, 'Animation');
  const v = videoChoices(gifItem, r);
  assert.ok(v.some((c) => c.recipe.op === 'download' && c.secondary.label === 'MP4'));
  assert.ok(v.some((c) => c.recipe.op === 'gif' && c.secondary.label === 'GIF'));
  assert.deepEqual(audioChoices(gifItem, r), []);
});

test('theme.css and style.css define required palette, dark base, reduced motion, focus, and tactile states', () => {
  const theme = readFileSync(resolve(ROOT, 'css/theme.css'), 'utf8');
  const style = readFileSync(resolve(ROOT, 'css/style.css'), 'utf8');

  for (const hex of ['#FF6B6B', '#FFE66D', '#87CEEB', '#4ECDC4', '#FF9ECD', '#2508FF', '#0B0B10', '#12121A']) {
    assert.ok(theme.toLowerCase().includes(hex.toLowerCase()), `theme.css missing ${hex}`);
  }
  assert.ok(style.includes('@media (prefers-reduced-motion: reduce)'), 'style.css missing prefers-reduced-motion');
  assert.ok(style.includes(':focus-visible'), 'style.css missing :focus-visible');
  assert.ok(style.includes('.chip label:active'), 'style.css missing .chip label:active');
  assert.ok(style.includes('body[data-phase="identifying"]'), 'style.css missing identifying phase styling');
});
