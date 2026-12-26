// .mpd decoder — SOLVED 2026-12-21 by pair analysis (see docs/MPD_RESEARCH.md).
// An .mpd file is a WAV file with the first byte ('R') dropped and every
// remaining byte transformed as:  mpd = nibbleSwap(wav) XOR 0x55.
// Decode: wav = 'R' + nibbleSwap(mpd XOR 0x55), then parse RIFF normally
// (tolerant parser: the reconstructed file may be missing trailing chunks).

export function decodeMPDToWavBytes(buf) {
  const src = new Uint8Array(buf);
  const out = new Uint8Array(src.length + 1);
  out[0] = 0x52; // 'R'
  for (let i = 0; i < src.length; i++) {
    const x = src[i] ^ 0x55;
    out[i + 1] = ((x & 0x0F) << 4) | ((x >> 4) & 0x0F);
  }
  return out;
}

// Minimal tolerant RIFF/WAVE PCM parser -> { ch0, ch1, rate, loop }
// Supports PCM (fmt 1) 8/16/24/32-bit and float (fmt 3), mono/stereo.
// loop is the first smpl-chunk loop {start, end} in sample frames, or
// null. The original SPPCM driver (chipdrv/mdldrvSPPCM.cpp
// setPcmData) loops exactly this region: playback size = loop END
// (data past it never sounds) and the loop point = loop START; a
// sample without an smpl loop is a pure one-shot. Only 3 samples in
// the two test songs carry an smpl loop (sbhho_32k_loop [1810,4579],
// str01_32k [1424,16735], choir_ah_c4 [59,22009]).
export function parseWavBytes(bytes) {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  const tag = (o) => String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
  if (tag(0) !== 'RIFF' || tag(8) !== 'WAVE') throw new Error('not a WAV file');
  let fmt = null, dataOff = -1, dataLen = 0, loop = null;
  let pos = 12;
  while (pos + 8 <= u8.length) {
    const id = tag(pos), sz = dv.getUint32(pos + 4, true);
    if (id === 'fmt ') {
      fmt = {
        format: dv.getUint16(pos + 8, true), channels: dv.getUint16(pos + 10, true),
        rate: dv.getUint32(pos + 12, true), bits: dv.getUint16(pos + 22, true),
      };
    } else if (id === 'smpl') {
      const nLoops = dv.getUint32(pos + 8 + 28, true);
      if (nLoops > 0 && pos + 8 + 36 + 24 <= u8.length) {
        loop = { start: dv.getUint32(pos + 8 + 36 + 8, true), end: dv.getUint32(pos + 8 + 36 + 12, true) };
      }
    } else if (id === 'data') { dataOff = pos + 8; dataLen = Math.min(sz, u8.length - dataOff); }
    if (sz <= 0) break;
    pos += 8 + sz + (sz & 1);
    if (dataOff >= 0 && fmt && loop) break;
  }
  if (!fmt || dataOff < 0) throw new Error('WAV fmt/data chunk not found');
  const bytesPerSample = fmt.bits / 8;
  const frameLen = bytesPerSample * fmt.channels;
  const frames = Math.floor(dataLen / frameLen);
  const ch0 = new Float32Array(frames);
  const ch1 = new Float32Array(frames);
  const readSample = (off) => {
    if (fmt.format === 3) return dv.getFloat32(off, true);
    switch (fmt.bits) {
      case 8: return (u8[off] - 128) / 128;
      case 16: return dv.getInt16(off, true) / 32768;
      case 24: { let v = u8[off] | (u8[off + 1] << 8) | (u8[off + 2] << 16); if (v & 0x800000) v -= 0x1000000; return v / 8388608; }
      case 32: return dv.getInt32(off, true) / 2147483648;
      default: return 0;
    }
  };
  for (let f = 0; f < frames; f++) {
    ch0[f] = readSample(dataOff + f * frameLen);
    ch1[f] = fmt.channels > 1 ? readSample(dataOff + f * frameLen + bytesPerSample) : ch0[f];
  }
  // bits/chs are additive (v30): the SPPCM device and the YM2610
  // ADPCM conversion need the source format (the genuine device
  // plays 16-bit data only; the ADPCM converter rejects non-16-bit
  // input). Existing consumers ignore the extra fields.
  return { ch0, ch1, rate: fmt.rate, loop, bits: fmt.bits, chs: fmt.channels };
}

export function decodeSampleFile(arrayBuffer, filename) {
  if (/\.mpd$/i.test(filename)) return parseWavBytes(decodeMPDToWavBytes(arrayBuffer));
  return parseWavBytes(new Uint8Array(arrayBuffer));
}
