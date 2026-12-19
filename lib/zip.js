/**
 * Client-Side STORE ZIP32 Writer
 * ==============================
 * Dual-environment zero-build module:
 *   - Browser (<script src="lib/zip.js">): attaches window.ExtractorZip
 *   - Node.js (require('./lib/zip.js')):   exports { crc32, makeZip, makeZipBytes, ZIP32_MAX_BYTES }
 *
 * Library Evaluation & Trade-offs:
 *   - Choice: Local ~2 KB STORE-only ZIP32 writer instead of CDN JSZip (~98 KB)
 *     or fflate (~30 KB).
 *   - Why local STORE: Target media payloads (MP4, WebM, M4A, MP3, JPG, PNG,
 *     WebP) are already entropy-compressed. Running DEFLATE saves under 2% on
 *     typical downloads while adding bundle weight, memory copies, and CPU time.
 *   - Offline & Headers: Works 100% offline over both http:// and file:// with
 *     zero external requests and requires NO SharedArrayBuffer / COOP / COEP.
 *   - Trade-off: ZIP32 uses 32-bit offsets and sizes, limiting total archive
 *     size to 4 GiB (0xFFFFFFFF bytes). buildZipParts() throws RangeError if
 *     that limit is exceeded.
 */
(function (root, factory) {
  'use strict';
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  } else {
    root.ExtractorZip = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const ZIP32_MAX_BYTES = 0xFFFFFFFF;

  const CRC_TABLE = (() => {
    const t = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
      t[n] = c >>> 0;
    }
    return t;
  })();

  /** Standard IEEE 802.3 CRC-32 checksum over a Uint8Array. */
  function crc32(u8) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < u8.length; i++) c = CRC_TABLE[(c ^ u8[i]) & 0xFF] ^ (c >>> 8);
    return (c ^ 0xFFFFFFFF) >>> 0;
  }

  /**
   * Build local file records, central directory, and EOCD buffers without
   * copying file payload bytes. Deduplicates colliding filenames as "name (2).ext".
   */
  function buildZipParts(files) {
    const list = Array.isArray(files) ? files : [];
    const enc = new TextEncoder();
    const parts = [];
    const central = [];
    let offset = 0;

    const now = new Date();
    const dosTime = (now.getHours() << 11) | (now.getMinutes() << 5) | (now.getSeconds() >> 1);
    const dosDate = ((now.getFullYear() - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate();
    const used = new Set();

    for (const f of list) {
      let name = String(f.name || 'file');
      let i = 2;
      while (used.has(name)) {
        name = String(f.name || 'file').replace(/(\.[^.]+)?$/, ` (${i++})$1`);
      }
      used.add(name);

      const data = f.data instanceof Uint8Array ? f.data : new Uint8Array(f.data);
      const nameBytes = enc.encode(name);

      if (offset + 30 + nameBytes.length + data.length > ZIP32_MAX_BYTES) {
        throw new RangeError(`ZIP32 archive exceeds the 4 GiB (${ZIP32_MAX_BYTES} byte) limit.`);
      }

      const crc = crc32(data);

      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); // Local file header signature
      lh.setUint16(4, 20, true);         // Version needed (2.0)
      lh.setUint16(6, 0x0800, true);     // UTF-8 filename flag
      lh.setUint16(8, 0, true);          // Compression method: STORE
      lh.setUint16(10, dosTime, true);
      lh.setUint16(12, dosDate, true);
      lh.setUint32(14, crc, true);
      lh.setUint32(18, data.length, true);
      lh.setUint32(22, data.length, true);
      lh.setUint16(26, nameBytes.length, true);
      lh.setUint16(28, 0, true);         // Extra field length
      parts.push(lh.buffer, nameBytes, data);

      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); // Central directory signature
      ch.setUint16(4, 20, true);         // Version made by
      ch.setUint16(6, 20, true);         // Version needed
      ch.setUint16(8, 0x0800, true);     // UTF-8 filename flag
      ch.setUint16(10, 0, true);         // Compression method: STORE
      ch.setUint16(12, dosTime, true);
      ch.setUint16(14, dosDate, true);
      ch.setUint32(16, crc, true);
      ch.setUint32(20, data.length, true);
      ch.setUint32(24, data.length, true);
      ch.setUint16(28, nameBytes.length, true);
      ch.setUint32(42, offset, true);    // Relative offset of local header
      central.push(ch.buffer, nameBytes);

      offset += 30 + nameBytes.length + data.length;
    }

    const cdSize = central.reduce((n, b) => n + (b.byteLength ?? b.length), 0);
    if (offset + cdSize + 22 > ZIP32_MAX_BYTES) {
      throw new RangeError(`ZIP32 archive exceeds the 4 GiB (${ZIP32_MAX_BYTES} byte) limit.`);
    }

    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true);  // End of central directory signature
    end.setUint16(8, list.length, true);
    end.setUint16(10, list.length, true);
    end.setUint32(12, cdSize, true);
    end.setUint32(16, offset, true);

    return [...parts, ...central, end.buffer];
  }

  /** Package files into a ZIP Blob without duplicating payload bytes in RAM. */
  function makeZip(files) {
    return new Blob(buildZipParts(files), { type: 'application/zip' });
  }

  /** Package files into a single contiguous Uint8Array (useful in Node tests). */
  function makeZipBytes(files) {
    const parts = buildZipParts(files).map((p) => (p instanceof Uint8Array ? p : new Uint8Array(p)));
    const total = parts.reduce((n, p) => n + p.byteLength, 0);
    const out = new Uint8Array(total);
    let pos = 0;
    for (const p of parts) {
      out.set(p, pos);
      pos += p.byteLength;
    }
    return out;
  }

  return { crc32, makeZip, makeZipBytes, ZIP32_MAX_BYTES };
});
