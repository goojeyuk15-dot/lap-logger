/* zip.js — 외부 라이브러리 없는 ZIP 만들기.
 * 파일 이름은 UTF-8(플래그 비트 11)이라 한글이 깨지지 않는다.
 * 압축: CompressionStream('deflate-raw') 가 되면 deflate, 안 되거나 오히려 커지면 무압축(stored).
 */
const Zip = (() => {
  const TABLE = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; TABLE[n] = c >>> 0; }
  function crcUpdate(c, bytes) { for (let i = 0; i < bytes.length; i++) c = TABLE[(c ^ bytes[i]) & 255] ^ (c >>> 8); return c; }

  async function crcOf(blob) {
    let c = 0xffffffff;
    const r = blob.stream().getReader();
    for (;;) { const { done, value } = await r.read(); if (done) break; c = crcUpdate(c, value); }
    return (c ^ 0xffffffff) >>> 0;
  }
  async function deflate(blob) {
    if (typeof CompressionStream === 'undefined') return null;
    try { return await new Response(blob.stream().pipeThrough(new CompressionStream('deflate-raw'))).blob(); } catch (e) { return null; }
  }
  function dosDateTime(d) {
    return {
      time: (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1),
      date: (Math.max(0, d.getFullYear() - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(),
    };
  }

  // entries: [{ name: 'a/b.csv', blob: Blob }, { name: 'a/', dir: true }]  → Blob(zip)
  async function build(entries, opts) {
    opts = opts || {};
    const enc = new TextEncoder();
    const when = dosDateTime(opts.date || new Date());
    const parts = [], central = [];
    let offset = 0;
    for (const e of entries) {
      const name = enc.encode(e.name);
      let method = 0, crc = 0, usize = 0, data = null;
      if (!e.dir) {
        usize = e.blob.size;
        crc = await crcOf(e.blob);
        data = e.blob;
        if (opts.compress !== false && usize > 64) {
          const z = await deflate(e.blob);
          if (z && z.size < usize) { data = z; method = 8; }
        }
      }
      const csize = data ? data.size : 0;
      if (csize > 0xfffffffe || usize > 0xfffffffe || offset > 0xfffffffe) throw new Error('ZIP이 4 GB를 넘습니다');
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, method, true);
      lh.setUint16(10, when.time, true); lh.setUint16(12, when.date, true); lh.setUint32(14, crc, true);
      lh.setUint32(18, csize, true); lh.setUint32(22, usize, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
      parts.push(lh.buffer, name); if (data) parts.push(data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true); ch.setUint16(10, method, true);
      ch.setUint16(12, when.time, true); ch.setUint16(14, when.date, true); ch.setUint32(16, crc, true);
      ch.setUint32(20, csize, true); ch.setUint32(24, usize, true); ch.setUint16(28, name.length, true);
      ch.setUint32(38, e.dir ? 0x10 : 0, true); ch.setUint32(42, offset, true);
      central.push(ch.buffer, name);
      offset += 30 + name.length + csize;
    }
    let csz = 0; for (const p of central) csz += p.byteLength != null ? p.byteLength : p.length;
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, entries.length, true); end.setUint16(10, entries.length, true);
    end.setUint32(12, csz, true); end.setUint32(16, offset, true);
    return new Blob([...parts, ...central, end.buffer], { type: 'application/zip' });
  }

  return { build, crcOf };
})();
if (typeof globalThis !== 'undefined') globalThis.Zip = Zip;
