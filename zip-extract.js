// Minimal ZIP reader for SPW sample archives (2026-12-22).
//
// No external libraries: the archive structure (End of Central
// Directory + central directory + local headers) is parsed by hand,
// stored entries are sliced out directly, and deflated entries are
// inflated through an injected function -- the browser passes
// inflateRawViaDecompressionStream (the platform DecompressionStream,
// 'deflate-raw'); Node verification passes the same adapter or a
// zlib-based one. Only methods 0 (store) and 8 (deflate) are
// supported; anything else is reported per-entry in `failures`
// instead of aborting the whole archive.
//
// Returns { entries: [{ name, data: ArrayBuffer }], failures:
// [{ name, error }] }. Whole-archive problems (not a ZIP, truncated
// central directory, ZIP64) throw.

// Decode an entry name: UTF-8 when the UTF-8 flag (bit 11) is set or
// the bytes are valid UTF-8; otherwise Shift_JIS (the usual encoding
// in ZIPs produced by Japanese Windows tools without the flag).
function decodeName(bytes, utf8Flag) {
  if (utf8Flag) return new TextDecoder('utf-8').decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder('shift_jis').decode(bytes); }
}

export async function extractZipEntries(buf, inflateRaw) {
  const u8 = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const len = u8.length;

  // --- find the End of Central Directory record (scan the tail) ---
  let eocd = -1;
  const scanStart = Math.max(0, len - 22 - 0xFFFF);
  for (let p = len - 22; p >= scanStart; p--) {
    if (dv.getUint32(p, true) === 0x06054b50) { eocd = p; break; }
  }
  if (eocd < 0) throw new Error('ZIP形式ではありません（EOCDが見つかりません）');
  const count = dv.getUint16(eocd + 10, true);
  const cdSize = dv.getUint32(eocd + 12, true);
  const cdOff = dv.getUint32(eocd + 16, true);
  if (cdSize === 0xFFFFFFFF || cdOff === 0xFFFFFFFF) throw new Error('ZIP64形式には未対応です');
  if (cdOff + cdSize > len) throw new Error('ZIPが途中で切れています（中央ディレクトリ）');

  const entries = [];
  const failures = [];
  let p = cdOff;
  for (let n = 0; n < count; n++) {
    if (p + 46 > len || dv.getUint32(p, true) !== 0x02014b50) {
      throw new Error('ZIPが途中で切れています（中央ディレクトリ）');
    }
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    const compSize = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    const localOff = dv.getUint32(p + 42, true);
    const name = decodeName(u8.subarray(p + 46, p + 46 + nameLen), !!(flags & 0x800));
    p += 46 + nameLen + extraLen + commentLen;
    if (name.endsWith('/')) continue; // directory entry
    try {
      if (flags & 0x1) throw new Error('暗号化されたエントリは読めません');
      if (compSize === 0xFFFFFFFF || localOff === 0xFFFFFFFF) throw new Error('ZIP64形式には未対応です');
      if (localOff + 30 > len || dv.getUint32(localOff, true) !== 0x04034b50) {
        throw new Error('ローカルヘッダが見つかりません');
      }
      const lNameLen = dv.getUint16(localOff + 26, true);
      const lExtraLen = dv.getUint16(localOff + 28, true);
      const dataStart = localOff + 30 + lNameLen + lExtraLen;
      if (dataStart + compSize > len) throw new Error('データが途中で切れています');
      const raw = u8.subarray(dataStart, dataStart + compSize);
      let out;
      if (method === 0) {
        out = new Uint8Array(raw.length); out.set(raw);
      } else if (method === 8) {
        if (!inflateRaw) throw new Error('deflate展開手段がありません');
        out = await inflateRaw(raw);
        if (!(out instanceof Uint8Array)) out = new Uint8Array(out);
      } else {
        throw new Error(`未対応の圧縮形式です（method ${method}）`);
      }
      entries.push({ name, data: out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) });
    } catch (e) {
      failures.push({ name, error: e.message || String(e) });
    }
  }
  return { entries, failures };
}

// Browser / platform inflate for method 8 (raw deflate), via the
// standard DecompressionStream. Also available in Node >= 18, which
// the verification tools rely on.
export async function inflateRawViaDecompressionStream(bytes) {
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}
