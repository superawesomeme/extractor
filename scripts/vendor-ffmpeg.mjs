#!/usr/bin/env node
/**
 * Vendor single-threaded @ffmpeg/core UMD assets locally into ./vendor/ffmpeg/
 * for offline or air-gapped use (zero external dependencies, Node 18+).
 *
 *   node scripts/vendor-ffmpeg.mjs
 *   node scripts/vendor-ffmpeg.mjs --out ./vendor/ffmpeg --version 0.12.10
 *   node scripts/vendor-ffmpeg.mjs --from /path/to/local/core/dist/umd --out ./vendor/ffmpeg
 *
 * Validates that ffmpeg-core.js is non-empty and ffmpeg-core.wasm starts with
 * the WebAssembly magic header (0x00 0x61 0x73 0x6d), then writes atomically.
 * Note: vendor/ffmpeg/ is gitignored so the ~32 MB wasm binary is not committed.
 */
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FILES = ['ffmpeg-core.js', 'ffmpeg-core.wasm'];
const WASM_MAGIC = new Uint8Array([0x00, 0x61, 0x73, 0x6d]);

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) continue;
    const eq = a.indexOf('=');
    if (eq >= 0) out[a.slice(2, eq)] = a.slice(eq + 1);
    else if (argv[i + 1] && !argv[i + 1].startsWith('--')) out[a.slice(2)] = argv[++i];
    else out[a.slice(2)] = true;
  }
  return out;
}

function validateAsset(name, data) {
  if (!data || data.byteLength === 0) {
    throw new Error(`${name} is empty.`);
  }
  if (name.endsWith('.wasm')) {
    if (data.byteLength < 4 || !WASM_MAGIC.every((b, i) => data[i] === b)) {
      throw new Error(`${name} does not start with valid WebAssembly magic bytes (\\0asm).`);
    }
  }
}

async function fetchFromCdns(name, version) {
  const bases = [
    `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${version}/dist/umd/`,
    `https://unpkg.com/@ffmpeg/core@${version}/dist/umd/`,
  ];
  let lastErr = null;
  for (const base of bases) {
    const url = base + name;
    try {
      console.log(`Downloading ${url} ...`);
      const res = await fetch(url);
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      validateAsset(name, buf);
      return buf;
    } catch (e) {
      console.warn(`  failed from ${base}: ${e.message}`);
      lastErr = e;
    }
  }
  throw new Error(`Failed to fetch ${name} from all CDNs: ${lastErr?.message || 'unknown error'}`);
}

async function writeAtomic(dest, data) {
  const tmp = `${dest}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, data);
  try {
    await rename(tmp, dest);
  } catch (e) {
    await rm(tmp, { force: true }).catch(() => {});
    throw e;
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const version = String(args.version || '0.12.10');
  const outDir = path.resolve(String(args.out || path.join(ROOT, 'vendor', 'ffmpeg')));
  const fromDir = args.from ? path.resolve(String(args.from)) : null;

  await mkdir(outDir, { recursive: true });

  for (const name of FILES) {
    let data;
    if (fromDir) {
      const src = path.join(fromDir, name);
      data = new Uint8Array(await readFile(src));
      validateAsset(name, data);
    } else {
      data = await fetchFromCdns(name, version);
    }
    const dest = path.join(outDir, name);
    await writeAtomic(dest, data);
    console.log(`Wrote ${dest} (${data.byteLength} bytes)`);
  }
}

main().catch((err) => {
  console.error(`Error: ${err.message}`);
  process.exit(1);
});
